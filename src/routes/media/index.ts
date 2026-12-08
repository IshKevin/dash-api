/**
 * /api/media — resumable uploads, media assets, signed playback, retention.
 * Contract: docs/HARDWARE_READINESS_BUILD.md §2.3; core logic in
 * src/services/media.ts. Camera footage arrives through /api/edge (§2.4).
 *
 * Visibility: security footage (source_type camera/nvr) → admin and the farm
 * owner only; other media → admin, farm owner, VBAs serving the farm. Assets
 * the caller may not see answer 404.
 */
import express, { Router, Response, Request, NextFunction } from 'express';
import { MediaRetentionClass, MediaSourceType, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/environment';
import { getObjectRangeStream, headObject } from '../../config/storage';
import { authenticate, authorize } from '../../middleware/auth';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError, sendPaginatedResponse } from '../../utils/responses';
import { accessibleFarm, farmWhere, readers } from '../iot/common';
import {
  HttpError, VARIANTS, Variant, abortSession, assetInclude, assetScope, canSeeAsset, completeSession, createUploadSession, findSession,
  parseRange, parseSessionBody, presentAsset, receivePart, sessionStatus, signStreamToken, verifyStreamToken, visibleAsset,
} from '../../services/media';
import { enqueueEngineJob } from '../../services/engineData';

const router = Router();

/** HttpError → standard API error body; anything else → error handler. */
function fail(res: Response, error: unknown, next?: NextFunction) {
  if (error instanceof HttpError) {
    const errors = Array.isArray(error.details) ? (error.details as any) : undefined;
    res.status(error.status).json({
      success: false, message: error.message, code: error.code, errors, details: errors ? undefined : error.details,
      meta: { timestamp: new Date().toISOString(), version: env.APP_VERSION },
    });
    return;
  }
  if (next) next(error);
  else throw error;
}

const wrap = (fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req as AuthenticatedRequest, res).catch((e) => fail(res, e, next));

export const DRONE_UPLOAD_STATUSES = ['in_progress', 'media_uploaded', 'processing', 'reviewed'];

// ── Upload sessions ─────────────────────────────────────────────────────────

/**
 * POST /api/media/upload-sessions
 * { farm_id, kind, mimetype, filename, size_bytes, sha256, capture_start, capture_end?, source_type, camera_id?, mission_id? }
 * admin: any farm/source; agent: farms in territory, manual|drone; farmer: own farm, manual.
 */
router.post('/upload-sessions', authenticate, readers, wrap(async (req, res) => {
  const body = req.body ?? {};
  const { value, errors } = parseSessionBody(body);
  const source = body.source_type as MediaSourceType;
  if (!['camera', 'nvr', 'drone', 'manual'].includes(source)) errors.push({ field: 'source_type', message: 'source_type must be camera, nvr, drone or manual' });
  if (typeof body.farm_id !== 'string' || !body.farm_id) errors.push({ field: 'farm_id', message: 'farm_id is required' });
  if (errors.length || !value) { sendValidationError(res, errors); return; }

  const role = req.user!.role;
  const allowed: Record<string, MediaSourceType[]> = { admin: ['camera', 'nvr', 'drone', 'manual'], agent: ['manual', 'drone'], farmer: ['manual'] };
  if (!allowed[role]?.includes(source)) { sendError(res, `A ${role} may not upload ${source} media`, 403); return; }
  const farm = await accessibleFarm(req, body.farm_id);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  if (farm.archived_at) { sendError(res, 'Farm is archived', 409); return; }

  let retentionDays: number | null = null;
  if (source === 'camera' && !value.camera_id) { sendValidationError(res, [{ field: 'camera_id', message: 'camera_id is required for camera footage' }]); return; }
  if (value.camera_id) {
    if (!['camera', 'nvr'].includes(source)) { sendValidationError(res, [{ field: 'camera_id', message: 'camera_id is only for camera/nvr footage' }]); return; }
    const cam = await prisma.camera.findUnique({ where: { id: value.camera_id }, select: { farm_id: true, retention_days: true } });
    if (!cam || cam.farm_id !== farm.id) { sendValidationError(res, [{ field: 'camera_id', message: 'camera not found on this farm' }]); return; }
    retentionDays = cam.retention_days;
  } else if (source === 'nvr') {
    retentionDays = 30;
  }
  if (source === 'drone') {
    if (!value.mission_id) { sendValidationError(res, [{ field: 'mission_id', message: 'mission_id is required for drone media' }]); return; }
    const mission = await prisma.droneMission.findUnique({ where: { id: value.mission_id }, select: { farm_id: true, status: true } });
    if (!mission || mission.farm_id !== farm.id) { sendValidationError(res, [{ field: 'mission_id', message: 'mission not found on this farm' }]); return; }
    if (!DRONE_UPLOAD_STATUSES.includes(mission.status)) { sendError(res, `Media cannot be added to a mission that is ${mission.status}`, 409); return; }
  } else if (value.mission_id) {
    sendValidationError(res, [{ field: 'mission_id', message: 'mission_id is only for drone media' }]); return;
  }

  const created = await createUploadSession({
    ...value, farm_id: farm.id, source_type: source, uploader_id: req.user!.id, gateway_id: null, retention_days: retentionDays,
  });
  sendCreated(res, created, 'Upload session created');
}));

const owner = (req: AuthenticatedRequest) => ({ uploader_id: req.user!.id, admin: req.user!.role === 'admin' });

/** GET /api/media/upload-sessions/:id */
router.get('/upload-sessions/:id', authenticate, readers, wrap(async (req, res) => {
  const s = await findSession(req.params.id, owner(req));
  if (!s) { sendNotFound(res, 'Upload session not found'); return; }
  sendSuccess(res, await sessionStatus(s));
}));

const partBody = express.raw({ type: () => true, limit: env.MEDIA_PART_SIZE * 2 });

/** PUT /api/media/upload-sessions/:id/parts/:n — raw bytes (application/octet-stream). */
router.put('/upload-sessions/:id/parts/:n', authenticate, readers,
  (req: Request, res: Response, next: NextFunction) => partBody(req, res, (err?: any) => {
    if (err) { sendError(res, err.type === 'entity.too.large' ? 'Part too large' : 'Could not read the part', err.status ?? 400); return; }
    next();
  }),
  wrap(async (req, res) => {
    const s = await findSession(req.params.id, owner(req));
    if (!s) { sendNotFound(res, 'Upload session not found'); return; }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    sendSuccess(res, await receivePart(s, Number(req.params.n), body), 'Part stored');
  }));

/** POST /api/media/upload-sessions/:id/complete → asset (processing). 409 when parts are missing. */
router.post('/upload-sessions/:id/complete', authenticate, readers, wrap(async (req, res) => {
  const s = await findSession(req.params.id, owner(req));
  if (!s) { sendNotFound(res, 'Upload session not found'); return; }
  const asset = await completeSession(s);
  sendSuccess(res, presentAsset(asset), 'Upload complete');
}));

/** DELETE /api/media/upload-sessions/:id — abort. */
router.delete('/upload-sessions/:id', authenticate, readers, wrap(async (req, res) => {
  const s = await findSession(req.params.id, owner(req));
  if (!s) { sendNotFound(res, 'Upload session not found'); return; }
  await abortSession(s);
  sendSuccess(res, { session_id: s.id, status: 'aborted' }, 'Upload aborted');
}));

// ── Playback ────────────────────────────────────────────────────────────────

/** GET /api/media/stream/:token — unauthenticated, HMAC token, Range supported. */
router.get('/stream/:token', wrap(async (req, res) => {
  const claims = verifyStreamToken(req.params.token);
  if (!claims) { sendError(res, 'Link expired or invalid', 403); return; }
  const user = await prisma.user.findUnique({ where: { id: claims.u }, select: { id: true, email: true, role: true, status: true } });
  const asset = await prisma.mediaAsset.findUnique({ where: { id: claims.a }, include: assetInclude });
  if (!user || user.status !== 'active' || !asset) { sendNotFound(res, 'Media not found'); return; }
  const fakeReq = { user: { id: user.id, email: user.email, role: user.role, status: user.status } } as AuthenticatedRequest;
  if (!(await canSeeAsset(fakeReq, asset))) { sendNotFound(res, 'Media not found'); return; }
  if (asset.deleted_at || asset.processing_status === 'retention_deleted') { sendError(res, 'Media was deleted', 410); return; }

  let key: string;
  let mimetype: string;
  if (claims.v === 'original') {
    key = asset.original_key;
    mimetype = asset.mimetype;
  } else {
    const d = asset.derivatives.find((x) => x.type === claims.v);
    if (!d) { sendNotFound(res, 'Variant not available'); return; }
    key = d.object_key;
    mimetype = d.mimetype;
  }
  const head = await headObject(key);
  if (!head) { sendNotFound(res, 'Media object missing'); return; }
  const range = parseRange(req.headers.range, head.size);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimetype);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (claims.v === 'original') res.setHeader('Content-Disposition', `inline; filename="${asset.original_filename.replace(/[^\w.\- ]+/g, '_')}"`);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${head.size}`);
    res.status(416).end();
    return;
  }
  let stream;
  if (range) {
    stream = await getObjectRangeStream(key, `bytes=${range.start}-${range.end}`);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else {
    stream = await getObjectRangeStream(key);
    res.status(200);
    res.setHeader('Content-Length', String(head.size));
  }
  if (req.method === 'HEAD') { stream.destroy(); res.end(); return; }
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}));

// ── Assets ──────────────────────────────────────────────────────────────────

/** GET /api/media?farm_id&camera_id&mission_id&kind&source_type&status&from&to&page&limit */
router.get('/', authenticate, readers, wrap(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const page = Math.max(1, parseInt(q.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit ?? '20', 10) || 20));
  const and: Prisma.MediaAssetWhereInput[] = [];
  if (q.farm_id) and.push({ farm_id: q.farm_id });
  if (q.camera_id) and.push({ camera_id: q.camera_id });
  if (q.mission_id) and.push({ mission_id: q.mission_id });
  if (q.kind) {
    if (!['video', 'image'].includes(q.kind)) { sendValidationError(res, [{ field: 'kind', message: 'kind must be video or image' }]); return; }
    and.push({ kind: q.kind as any });
  }
  if (q.source_type) {
    if (!['camera', 'nvr', 'drone', 'manual'].includes(q.source_type)) { sendValidationError(res, [{ field: 'source_type', message: 'invalid source_type' }]); return; }
    and.push({ source_type: q.source_type as any });
  }
  const statuses = ['stored', 'processing', 'ready', 'quarantined', 'retention_deleted'];
  if (q.status) {
    if (!statuses.includes(q.status)) { sendValidationError(res, [{ field: 'status', message: `status must be one of ${statuses.join(', ')}` }]); return; }
    and.push({ processing_status: q.status as any });
  } else {
    and.push({ processing_status: { not: 'uploading' } });
  }
  for (const [f, op] of [['from', 'gte'], ['to', 'lte']] as const) {
    if (q[f]) {
      const d = new Date(q[f]!);
      if (Number.isNaN(d.getTime())) { sendValidationError(res, [{ field: f, message: `${f} must be an ISO date` }]); return; }
      and.push({ capture_start: { [op]: d } });
    }
  }
  const scope = await assetScope(req, await farmWhere(req));
  if (scope) and.push(scope);
  const where: Prisma.MediaAssetWhereInput = { AND: and };
  const [rows, total] = await Promise.all([
    prisma.mediaAsset.findMany({ where, include: assetInclude, orderBy: { capture_start: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.mediaAsset.count({ where }),
  ]);
  sendPaginatedResponse(res, rows.map(presentAsset), total, page, limit);
}));

/** GET /api/media/:id → asset + derivatives (no object keys). */
router.get('/:id', authenticate, readers, wrap(async (req, res) => {
  const a = await visibleAsset(req, req.params.id);
  if (!a) { sendNotFound(res, 'Media not found'); return; }
  sendSuccess(res, presentAsset(a));
}));

/** GET /api/media/:id/url?variant=thumbnail|playback|low|original → { url, expires_at, variant } */
router.get('/:id/url', authenticate, readers, wrap(async (req, res) => {
  const a = await visibleAsset(req, req.params.id);
  if (!a) { sendNotFound(res, 'Media not found'); return; }
  const requested = req.query.variant as string | undefined;
  if (requested !== undefined && !VARIANTS.includes(requested as Variant)) {
    sendValidationError(res, [{ field: 'variant', message: `variant must be one of ${VARIANTS.join(', ')}` }]); return;
  }
  if (a.deleted_at || a.processing_status === 'retention_deleted') { sendError(res, 'Media was deleted', 410); return; }
  if (a.processing_status === 'uploading') { sendError(res, 'Media is still uploading', 409); return; }
  const has = (t: string) => a.derivatives.some((d) => d.type === t);
  const variant = (requested ?? (a.kind === 'video' ? (has('playback') ? 'playback' : 'original') : has('low') ? 'low' : 'original')) as Variant;
  if (variant === 'original') {
    if (a.processing_status === 'quarantined' && req.user!.role !== 'admin') { sendError(res, 'Media is quarantined', 409); return; }
  } else if (!has(variant)) {
    sendError(res, `The ${variant} version is not ready`, 409); return;
  }
  const exp = Math.floor(Date.now() / 1000) + env.MEDIA_STREAM_TOKEN_TTL_S;
  const token = signStreamToken({ a: a.id, v: variant, u: req.user!.id, e: exp });
  const base = (env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  await prisma.mediaAccessLog.create({ data: { asset_id: a.id, user_id: req.user!.id, action: 'url_issued', variant, ip: req.ip ?? null } });
  sendSuccess(res, { url: `${base}/api/media/stream/${token}`, variant, expires_at: new Date(exp * 1000).toISOString() });
}));

/** POST /api/media/:id/reprocess — admin. Queues media.process:<id>:<n>. */
router.post('/:id/reprocess', authenticate, authorize('admin'), wrap(async (req, res) => {
  const a = await prisma.mediaAsset.findUnique({ where: { id: req.params.id } });
  if (!a) { sendNotFound(res, 'Media not found'); return; }
  if (a.deleted_at || ['uploading', 'retention_deleted'].includes(a.processing_status)) {
    sendError(res, `Media that is ${a.deleted_at ? 'deleted' : a.processing_status} cannot be reprocessed`, 409); return;
  }
  const n = a.reprocess_count + 1;
  const result = await prisma.$transaction(async (tx) => {
    const queued = await enqueueEngineJob(tx, {
      queue: 'media', job_type: 'media.process', idempotency_key: `media.process:${a.id}:${n}`, farm_id: a.farm_id, payload: { asset_id: a.id },
    });
    await tx.mediaAsset.update({
      where: { id: a.id },
      data: { reprocess_count: n, processing_status: queued ? 'processing' : 'stored', processing_error: Prisma.DbNull },
    });
    await tx.mediaAccessLog.create({ data: { asset_id: a.id, user_id: req.user!.id, action: 'reprocess', detail: { n, queued } } });
    return { queued, asset: await tx.mediaAsset.findUniqueOrThrow({ where: { id: a.id }, include: assetInclude }) };
  });
  sendSuccess(res, { queued: result.queued, asset: presentAsset(result.asset) }, result.queued ? 'Reprocessing queued' : 'Engine not available: not queued');
}));

/** POST /api/media/:id/retention — admin. { retention_class, expires_at?, reason } */
router.post('/:id/retention', authenticate, authorize('admin'), wrap(async (req, res) => {
  const b = req.body ?? {};
  const errors: { field: string; message: string }[] = [];
  if (!['standard', 'incident', 'archive'].includes(b.retention_class)) errors.push({ field: 'retention_class', message: 'retention_class must be standard, incident or archive' });
  if (typeof b.reason !== 'string' || !b.reason.trim() || b.reason.length > 1000) errors.push({ field: 'reason', message: 'reason is required (max 1000 characters)' });
  let expires: Date | null | undefined;
  if (b.expires_at === null) expires = null;
  else if (b.expires_at !== undefined) {
    expires = new Date(b.expires_at);
    if (Number.isNaN(expires.getTime())) errors.push({ field: 'expires_at', message: 'expires_at must be an ISO date or null' });
  }
  if (errors.length) { sendValidationError(res, errors); return; }
  const a = await prisma.mediaAsset.findUnique({ where: { id: req.params.id } });
  if (!a) { sendNotFound(res, 'Media not found'); return; }
  if (a.deleted_at || a.processing_status === 'retention_deleted') { sendError(res, 'Media was already deleted', 409); return; }
  const updated = await prisma.$transaction(async (tx) => {
    await tx.mediaAsset.update({
      where: { id: a.id },
      data: { retention_class: b.retention_class as MediaRetentionClass, ...(expires !== undefined ? { expires_at: expires } : {}) },
    });
    await tx.mediaAccessLog.create({
      data: {
        asset_id: a.id, user_id: req.user!.id, action: 'retention_changed',
        detail: { from: { retention_class: a.retention_class, expires_at: a.expires_at }, to: { retention_class: b.retention_class, expires_at: expires === undefined ? a.expires_at : expires }, reason: b.reason.trim() },
      },
    });
    return tx.mediaAsset.findUniqueOrThrow({ where: { id: a.id }, include: assetInclude });
  });
  sendSuccess(res, presentAsset(updated), 'Retention updated');
}));

/** GET /api/media/:id/access-log — admin. */
router.get('/:id/access-log', authenticate, authorize('admin'), wrap(async (req, res) => {
  const rows = await prisma.mediaAccessLog.findMany({ where: { asset_id: req.params.id }, orderBy: { created_at: 'desc' }, take: 200 });
  sendSuccess(res, rows);
}));

export default router;
