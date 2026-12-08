/**
 * Media plane core: resumable uploads (S3 multipart), presentation,
 * visibility and signed playback tokens. Shared by /api/media (users) and
 * /api/edge (gateway-signed camera uploads).
 *
 * Upload design (docs/HARDWARE_READINESS_BUILD.md §2.3):
 *   - create: the asset row (status 'uploading', server-generated key) and an
 *     S3 multipart upload are created together; parts are MEDIA_PART_SIZE
 *     (8 MiB) except the last.
 *   - part n: stored as S3 part n (a repeat replaces it: idempotent); every
 *     part must have its exact expected size (413 when larger than part_size).
 *   - complete: every part must be recorded and S3 ListParts must hold that
 *     recorded upload (ETag, size) — else 409 with the missing list;
 *     CompleteMultipartUpload composes the object from those ETags.
 *     Files up to MEDIA_SYNC_VERIFY_MAX_BYTES (64 MiB) are re-read and their
 *     SHA-256 checked right away (mismatch: 422, object deleted, asset
 *     quarantined); larger files are verified by the engine (media.process),
 *     which quarantines checksum_mismatch. Then the asset goes to 'processing'
 *     and the media.process job is queued in the same transaction.
 *   - Completing twice returns the same asset. Sessions expire after
 *     MEDIA_UPLOAD_SESSION_TTL_H (sweep in cameraOfflineJob): the multipart
 *     upload is aborted, the session answers 404 and the asset is marked deleted.
 */
import crypto from 'crypto';
import path from 'path';
import { Prisma, MediaAsset, MediaDerivative, MediaUploadSession, MediaKind, MediaSourceType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../config/environment';
import logger from '../config/logger';
import {
  abortMultipartUpload, completeMultipartUpload, createMultipartUpload, deleteObject, getObjectRangeStream, listParts, uploadPart,
} from '../config/storage';
import { enqueueEngineJob } from './engineData';
import { AuthenticatedRequest } from '../types/auth';
import { canAccessFarmer } from '../utils/agentScope';

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const PART_SIZE = env.MEDIA_PART_SIZE;
export const SECURITY_SOURCES: MediaSourceType[] = ['camera', 'nvr'];
export const VARIANTS = ['thumbnail', 'playback', 'low', 'original'] as const;
export type Variant = (typeof VARIANTS)[number];

// ── Validation ──────────────────────────────────────────────────────────────

export interface SessionInput {
  kind: MediaKind;
  mimetype: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  capture_start: Date;
  capture_end: Date | null;
  camera_id: string | null;
  mission_id: string | null;
}

type Errs = { field: string; message: string }[];

const isoDate = (v: unknown): Date | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Validates the common upload-session body. Throws 413 when the file is too large. */
export function parseSessionBody(body: any): { value?: SessionInput; errors: Errs } {
  const errors: Errs = [];
  const b = body && typeof body === 'object' ? body : {};
  if (!['video', 'image'].includes(b.kind)) errors.push({ field: 'kind', message: 'kind must be video or image' });
  const mimetype = typeof b.mimetype === 'string' ? b.mimetype.trim().toLowerCase() : '';
  if (!/^(video|image)\/[a-z0-9.+-]{1,60}$/.test(mimetype)) errors.push({ field: 'mimetype', message: 'mimetype must be a video/* or image/* type' });
  else if (['video', 'image'].includes(b.kind) && !mimetype.startsWith(`${b.kind}/`)) errors.push({ field: 'mimetype', message: `mimetype must be ${b.kind}/* for kind ${b.kind}` });
  if (typeof b.filename !== 'string' || !b.filename.trim() || b.filename.length > 255) errors.push({ field: 'filename', message: 'filename is required (max 255 characters)' });
  const size = Number(b.size_bytes);
  if (!Number.isSafeInteger(size) || size < 1) errors.push({ field: 'size_bytes', message: 'size_bytes must be a positive whole number' });
  else if (size > env.MEDIA_MAX_BYTES) throw new HttpError(413, 'MEDIA_TOO_LARGE', `Files larger than ${env.MEDIA_MAX_BYTES} bytes are not accepted`);
  if (typeof b.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(b.sha256)) errors.push({ field: 'sha256', message: 'sha256 must be 64 hex characters' });
  const start = isoDate(b.capture_start);
  if (!start) errors.push({ field: 'capture_start', message: 'capture_start must be an ISO date' });
  let end: Date | null = null;
  if (b.capture_end !== undefined && b.capture_end !== null) {
    end = isoDate(b.capture_end);
    if (!end) errors.push({ field: 'capture_end', message: 'capture_end must be an ISO date' });
    else if (start && end < start) errors.push({ field: 'capture_end', message: 'capture_end must not be before capture_start' });
  }
  for (const f of ['camera_id', 'mission_id']) {
    if (b[f] !== undefined && b[f] !== null && (typeof b[f] !== 'string' || !b[f] || b[f].length > 64)) errors.push({ field: f, message: `${f} must be an id` });
  }
  if (errors.length) return { errors };
  return {
    errors,
    value: {
      kind: b.kind, mimetype, filename: b.filename.trim(), size_bytes: size, sha256: b.sha256.toLowerCase(),
      capture_start: start!, capture_end: end, camera_id: b.camera_id ?? null, mission_id: b.mission_id ?? null,
    },
  };
}

/** Object-key-safe file name (the original name is kept in original_filename). */
export function safeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const ext = path.extname(base).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 9);
  const stem = base.slice(0, base.length - path.extname(base).length).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 100);
  return `${stem || 'original'}${ext}`;
}

export const originalKey = (farmId: string, assetId: string, filename: string) =>
  `private/farms/${farmId}/media/${assetId}/original/${safeFilename(filename)}`;

export const partCount = (size: number) => Math.max(1, Math.ceil(size / PART_SIZE));

export function expectedPartSize(session: { part_size: number; part_count: number; size_bytes: bigint }, n: number): number {
  return n < session.part_count ? session.part_size : Number(session.size_bytes) - (session.part_count - 1) * session.part_size;
}

// ── Sessions ────────────────────────────────────────────────────────────────

export interface CreateSessionArgs extends SessionInput {
  farm_id: string;
  source_type: MediaSourceType;
  uploader_id: string | null;
  gateway_id: string | null;
  /** Days to keep (camera/NVR footage); null = no automatic expiry. */
  retention_days: number | null;
}

export async function createUploadSession(a: CreateSessionArgs) {
  const assetId = crypto.randomUUID();
  const key = originalKey(a.farm_id, assetId, a.filename);
  const uploadId = await createMultipartUpload(key, a.mimetype);
  const count = partCount(a.size_bytes);
  const expiresAt = new Date(Date.now() + env.MEDIA_UPLOAD_SESSION_TTL_H * 3600_000);
  try {
    const session = await prisma.$transaction(async (tx) => {
      await tx.mediaAsset.create({
        data: {
          id: assetId,
          farm_id: a.farm_id,
          kind: a.kind,
          source_type: a.source_type,
          camera_id: a.camera_id,
          mission_id: a.mission_id,
          original_key: key,
          original_filename: a.filename.slice(0, 255),
          mimetype: a.mimetype,
          size_bytes: BigInt(a.size_bytes),
          checksum_sha256: a.sha256,
          processing_status: 'uploading',
          retention_class: 'standard',
          expires_at: a.retention_days ? new Date(a.capture_start.getTime() + a.retention_days * 86400_000) : null,
          capture_start: a.capture_start,
          capture_end: a.capture_end,
          uploaded_by: a.uploader_id,
          gateway_id: a.gateway_id,
        },
      });
      return tx.mediaUploadSession.create({
        data: {
          asset_id: assetId, uploader_id: a.uploader_id, gateway_id: a.gateway_id, s3_upload_id: uploadId,
          part_size: PART_SIZE, part_count: count, size_bytes: BigInt(a.size_bytes), expires_at: expiresAt,
        },
      });
    });
    return { session_id: session.id, asset_id: assetId, part_size: PART_SIZE, part_count: count, expires_at: expiresAt.toISOString() };
  } catch (error) {
    await abortMultipartUpload(key, uploadId).catch(() => undefined);
    throw error;
  }
}

export type SessionRow = MediaUploadSession & { asset: MediaAsset };

/**
 * The session if it exists, belongs to the caller and has not expired or been
 * aborted; else null (answer 404, so the uploader starts a new one).
 */
export async function findSession(id: string, owner: { uploader_id?: string; gateway_id?: string; admin?: boolean }): Promise<SessionRow | null> {
  const s = await prisma.mediaUploadSession.findUnique({ where: { id }, include: { asset: true } });
  if (!s) return null;
  if (owner.gateway_id !== undefined) {
    if (s.gateway_id !== owner.gateway_id) return null;
  } else if (!owner.admin && s.uploader_id !== owner.uploader_id) {
    return null;
  }
  if (s.status === 'aborted' || s.status === 'expired') return null;
  if (s.status === 'uploading' && s.expires_at < new Date()) return null;
  return s;
}

export async function sessionStatus(s: SessionRow) {
  const parts = await prisma.mediaUploadPart.findMany({ where: { session_id: s.id }, select: { part_number: true, size_bytes: true }, orderBy: { part_number: 'asc' } });
  return {
    session_id: s.id,
    asset_id: s.asset_id,
    status: s.status,
    received_parts: parts.map((p) => p.part_number),
    bytes_received: parts.reduce((t, p) => t + p.size_bytes, 0),
    size_bytes: Number(s.size_bytes),
    part_size: s.part_size,
    part_count: s.part_count,
    expires_at: s.expires_at.toISOString(),
    completed_at: s.completed_at?.toISOString() ?? null,
    error: s.status === 'failed' ? s.asset.processing_error : null,
  };
}

export async function receivePart(s: SessionRow, n: number, body: Buffer) {
  if (s.status === 'completed') throw new HttpError(409, 'SESSION_COMPLETED', 'Upload is already complete');
  if (s.status !== 'uploading') throw new HttpError(409, 'SESSION_CLOSED', `Upload session is ${s.status}`);
  if (!Number.isInteger(n) || n < 1 || n > s.part_count) {
    throw new HttpError(422, 'VALIDATION', `Part number must be 1..${s.part_count}`, [{ field: 'n', message: `must be 1..${s.part_count}` }]);
  }
  if (body.length > s.part_size) throw new HttpError(413, 'PART_TOO_LARGE', `A part is at most ${s.part_size} bytes`);
  const expected = expectedPartSize(s, n);
  if (body.length !== expected) {
    throw new HttpError(422, 'PART_SIZE_MISMATCH', `Part ${n} must be exactly ${expected} bytes (got ${body.length})`, { expected, received: body.length });
  }
  const etag = await uploadPart(s.asset.original_key, s.s3_upload_id, n, body);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  await prisma.mediaUploadPart.upsert({
    where: { session_id_part_number: { session_id: s.id, part_number: n } },
    create: { session_id: s.id, part_number: n, size_bytes: body.length, etag, sha256 },
    update: { size_bytes: body.length, etag, sha256, received_at: new Date() },
  });
  return { part: n, size_bytes: body.length, sha256 };
}

async function sha256OfObject(key: string): Promise<string> {
  const stream = await getObjectRangeStream(key);
  const h = crypto.createHash('sha256');
  for await (const chunk of stream) h.update(chunk as Buffer);
  return h.digest('hex');
}

const assetInclude = { derivatives: true, farm: { select: { farmName: true, farmer_id: true } }, camera: { select: { name: true } } } as const;
export type AssetRow = MediaAsset & { derivatives: MediaDerivative[]; farm?: { farmName: string; farmer_id: string }; camera?: { name: string } | null };

/** Complete an upload. Returns the asset (idempotent for a completed session). */
export async function completeSession(s: SessionRow): Promise<AssetRow> {
  if (s.status === 'completed') return prisma.mediaAsset.findUniqueOrThrow({ where: { id: s.asset_id }, include: assetInclude });
  if (s.status === 'failed') {
    throw new HttpError(422, 'CHECKSUM_MISMATCH', 'The uploaded bytes did not match sha256; start a new upload', s.asset.processing_error ?? undefined);
  }
  if (s.status !== 'uploading') throw new HttpError(409, 'SESSION_CLOSED', `Upload session is ${s.status}`);

  const key = s.asset.original_key;
  let stored: Map<number, { etag: string; size: number }[]>;
  try {
    stored = await listParts(key, s.s3_upload_id);
  } catch (error: any) {
    if (error?.name === 'NoSuchUpload') return afterConcurrentComplete(s);
    throw error;
  }
  // The ETag of the latest accepted upload of each part (a retried part is
  // uploaded again; SeaweedFS may list every attempt).
  const rows = await prisma.mediaUploadPart.findMany({ where: { session_id: s.id } });
  const latest = new Map(rows.map((r) => [r.part_number, r]));
  const norm = (e: string) => e.replace(/"/g, '');
  const missing: number[] = [];
  const parts: { PartNumber: number; ETag: string }[] = [];
  for (let n = 1; n <= s.part_count; n++) {
    const row = latest.get(n);
    const held = row ? (stored.get(n) ?? []).find((p) => norm(p.etag) === norm(row.etag) && p.size === expectedPartSize(s, n)) : undefined;
    if (!row || !held) missing.push(n);
    else parts.push({ PartNumber: n, ETag: held.etag });
  }
  if (missing.length) {
    // Keep the session view honest: parts S3 does not hold are not "received".
    await prisma.mediaUploadPart.deleteMany({ where: { session_id: s.id, part_number: { in: missing } } });
    throw new HttpError(409, 'PARTS_MISSING', `Parts missing: ${missing.slice(0, 50).join(', ')}`, { missing_parts: missing });
  }
  try {
    await completeMultipartUpload(key, s.s3_upload_id, parts);
  } catch (error: any) {
    if (error?.name === 'NoSuchUpload') return afterConcurrentComplete(s);
    throw error;
  }

  let verified = false;
  if (Number(s.size_bytes) <= env.MEDIA_SYNC_VERIFY_MAX_BYTES) {
    const actual = await sha256OfObject(key);
    if (actual !== s.asset.checksum_sha256) {
      await deleteObject(key).catch((e) => logger.warn(`Could not delete mismatched upload ${key}: ${e}`));
      const detail = { reason: 'checksum_mismatch', detail: { expected: s.asset.checksum_sha256, actual, stage: 'upload' } };
      await prisma.$transaction([
        prisma.mediaUploadSession.update({ where: { id: s.id }, data: { status: 'failed' } }),
        prisma.mediaAsset.update({ where: { id: s.asset_id }, data: { processing_status: 'quarantined', processing_error: detail, upload_completed_at: new Date() } }),
      ]);
      throw new HttpError(422, 'CHECKSUM_MISMATCH', 'The uploaded bytes do not match the declared sha256', detail.detail);
    }
    verified = true;
  }

  return prisma.$transaction(async (tx) => {
    const done = await tx.mediaUploadSession.updateMany({ where: { id: s.id, status: 'uploading' }, data: { status: 'completed', completed_at: new Date() } });
    if (done.count) {
      const queued = await enqueueEngineJob(tx, {
        queue: 'media', job_type: 'media.process', idempotency_key: `media.process:${s.asset_id}`, farm_id: s.asset.farm_id, payload: { asset_id: s.asset_id },
      });
      await tx.mediaAsset.update({
        where: { id: s.asset_id },
        data: { processing_status: queued ? 'processing' : 'stored', upload_completed_at: new Date(), checksum_verified: verified },
      });
    }
    return tx.mediaAsset.findUniqueOrThrow({ where: { id: s.asset_id }, include: assetInclude });
  });
}

async function afterConcurrentComplete(s: SessionRow): Promise<AssetRow> {
  // Another request completed (or aborted) this upload in the meantime.
  for (let i = 0; i < 20; i++) {
    const again = await prisma.mediaUploadSession.findUnique({ where: { id: s.id } });
    if (again?.status === 'completed') return prisma.mediaAsset.findUniqueOrThrow({ where: { id: s.asset_id }, include: assetInclude });
    if (again && again.status !== 'uploading') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new HttpError(409, 'SESSION_CLOSED', 'Upload session is no longer open');
}

export async function abortSession(s: SessionRow, status: 'aborted' | 'expired' = 'aborted'): Promise<void> {
  if (s.status === 'completed') throw new HttpError(409, 'SESSION_COMPLETED', 'Upload is already complete');
  await abortMultipartUpload(s.asset.original_key, s.s3_upload_id);
  await prisma.$transaction([
    prisma.mediaUploadSession.update({ where: { id: s.id }, data: { status } }),
    prisma.mediaUploadPart.deleteMany({ where: { session_id: s.id } }),
    prisma.mediaAsset.update({ where: { id: s.asset_id }, data: { deleted_at: new Date() } }),
  ]);
}

/** Abort upload sessions past expires_at. Returns how many were expired. */
export async function expireUploadSessions(now = new Date()): Promise<number> {
  const rows = await prisma.mediaUploadSession.findMany({ where: { status: 'uploading', expires_at: { lt: now } }, include: { asset: true }, take: 200 });
  let n = 0;
  for (const s of rows) {
    try {
      await abortSession(s, 'expired');
      n++;
    } catch (error) {
      logger.warn(`Could not expire upload session ${s.id}: ${error}`);
    }
  }
  return n;
}

// ── Presentation and visibility ─────────────────────────────────────────────

export { assetInclude };

/** Variants that can be streamed now. */
export function availableVariants(a: AssetRow): Variant[] {
  if (a.deleted_at || a.processing_status === 'retention_deleted' || a.processing_status === 'uploading') return [];
  const out = a.derivatives.map((d) => d.type as Variant);
  if (a.processing_status !== 'quarantined') out.push('original');
  return out;
}

/** Asset DTO: never exposes object keys. */
export function presentAsset(a: AssetRow) {
  const { original_key, derivatives, farm, camera, size_bytes, latitude, longitude, altitude_m, ...rest } = a;
  return {
    ...rest,
    size_bytes: Number(size_bytes),
    farm_name: farm?.farmName,
    camera_name: camera?.name ?? null,
    security_footage: SECURITY_SOURCES.includes(a.source_type),
    geotag: latitude !== null && longitude !== null ? { latitude, longitude, altitude_m } : null,
    derivatives: derivatives.map(({ object_key, asset_id, size_bytes: sz, ...d }) => ({ ...d, size_bytes: Number(sz) })),
    available_variants: availableVariants(a),
  };
}

/**
 * May this user see the asset? Security footage (camera/NVR): admin and the
 * farm owner only. Other media: admin, farm owner, VBAs serving the farm.
 */
export async function canSeeAsset(req: AuthenticatedRequest, a: { source_type: MediaSourceType; farm_id: string; farm?: { farmer_id: string } }): Promise<boolean> {
  const user = req.user!;
  if (user.role === 'admin') return true;
  const farmerId = a.farm?.farmer_id ?? (await prisma.farm.findUnique({ where: { id: a.farm_id }, select: { farmer_id: true } }))?.farmer_id;
  if (!farmerId) return false;
  if (SECURITY_SOURCES.includes(a.source_type)) return user.role === 'farmer' && farmerId === user.id;
  return canAccessFarmer(req, farmerId);
}

export async function visibleAsset(req: AuthenticatedRequest, id: string): Promise<AssetRow | null> {
  const a = await prisma.mediaAsset.findUnique({ where: { id }, include: assetInclude });
  if (!a) return null;
  return (await canSeeAsset(req, a)) ? a : null;
}

/** Prisma filter for asset lists (null for admins). */
export async function assetScope(req: AuthenticatedRequest, farmScope: Prisma.FarmWhereInput | null): Promise<Prisma.MediaAssetWhereInput | null> {
  const role = req.user!.role;
  if (role === 'admin') return null;
  if (role === 'farmer') return { farm: { farmer_id: req.user!.id } };
  return { AND: [{ farm: farmScope ?? { id: { in: [] } } }, { source_type: { notIn: SECURITY_SOURCES } }] };
}

// ── Signed playback tokens ──────────────────────────────────────────────────

const streamKey = () => crypto.createHmac('sha256', env.JWT_SECRET).update('media-stream-token-v1').digest();
const b64url = (b: Buffer) => b.toString('base64url');

export interface StreamClaims { a: string; v: Variant; u: string; e: number }

export function signStreamToken(c: StreamClaims): string {
  const payload = b64url(Buffer.from(JSON.stringify(c)));
  const sig = b64url(crypto.createHmac('sha256', streamKey()).update(payload).digest());
  return `${payload}.${sig}`;
}

export function verifyStreamToken(token: string, now = Date.now()): StreamClaims | null {
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', streamKey()).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as StreamClaims;
    if (typeof c.a !== 'string' || typeof c.u !== 'string' || !VARIANTS.includes(c.v) || typeof c.e !== 'number') return null;
    return c.e * 1000 > now ? c : null;
  } catch {
    return null;
  }
}

/** Parse a single "bytes=" range against a size. null = no/ignored range; 'invalid' = 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return header.includes(',') || !header.startsWith('bytes=') ? null : 'invalid';
  let start: number;
  let end: number;
  if (m[1] === '' && m[2] === '') return 'invalid';
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}
