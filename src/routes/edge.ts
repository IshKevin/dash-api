/**
 * /api/edge — gateway-signed edge API (docs/HARDWARE_READINESS_BUILD.md §2.4),
 * used by the farm gateway's media agent (gateway-agent/src/pwallet_gateway/media).
 *
 * Auth: src/middleware/gatewayAuth.ts (Ed25519, same as engine ingest).
 * Bodies arrive raw (express.raw in server.ts) so the signature covers the
 * exact bytes; JSON bodies are parsed here. Responses are plain JSON (no
 * {success,data} envelope); errors are { error: { code, message }, server_time }.
 *
 * Errors: 401 bad/missing signature, 403 revoked gateway / archived farm /
 * camera not behind this gateway, 404 unknown session, 409 conflict,
 * 413 part too large, 422 validation.
 */
import { Router, Response, NextFunction, Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../config/environment';
import logger from '../config/logger';
import { EdgeRequest, edgeError, gatewayAuth } from '../middleware/gatewayAuth';
import {
  HttpError, completeSession, createUploadSession, findSession, parseSessionBody, presentAsset, receivePart, sessionStatus,
} from '../services/media';
import { EVENT_TYPES, markCameraOffline, markCameraOnline, notifySecurityEvent } from '../services/cameras';

const router = Router();
router.use(gatewayAuth as any);

type Handler = (req: EdgeRequest, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, _next: NextFunction) =>
  fn(req as EdgeRequest, res).catch((error) => {
    if (error instanceof HttpError) {
      const validation = error.code === 'VALIDATION' ? 'VALIDATION' : error.code;
      edgeError(res, error.status, validation, error.message, error.details);
      return;
    }
    logger.error(`Edge ${req.method} ${req.originalUrl} failed: ${error?.stack ?? error}`);
    edgeError(res, 500, 'INTERNAL', 'Temporarily unavailable, retry later');
  });

function jsonBody(req: EdgeRequest): any {
  const raw = req.rawBody ?? Buffer.alloc(0);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(422, 'VALIDATION', 'Body must be JSON');
  }
}

/** The camera if it is behind this gateway (and not revoked); else 403. */
async function cameraBehind(req: EdgeRequest, cameraId: unknown) {
  if (typeof cameraId !== 'string' || !cameraId) throw new HttpError(422, 'VALIDATION', 'camera_id is required', [{ field: 'camera_id', message: 'camera_id is required' }]);
  const cam = await prisma.camera.findUnique({ where: { id: cameraId } });
  if (!cam || cam.gateway_id !== req.gateway!.id || cam.farm_id !== req.gateway!.farm_id || cam.status === 'revoked') {
    throw new HttpError(403, 'CAMERA_NOT_BEHIND_GATEWAY', 'Camera is not registered behind this gateway');
  }
  return cam;
}

const SESSIONS = '/media/upload-sessions';

/** POST /api/edge/media/upload-sessions  { camera_id, kind, mimetype, filename, size_bytes, sha256, capture_start, capture_end? } */
router.post(SESSIONS, wrap(async (req, res) => {
  const body = jsonBody(req);
  const { value, errors } = parseSessionBody(body);
  if (errors.length || !value) throw new HttpError(422, 'VALIDATION', 'Validation failed', errors);
  const cam = await cameraBehind(req, body.camera_id);
  const created = await createUploadSession({
    ...value, mission_id: null, camera_id: cam.id, farm_id: cam.farm_id, source_type: 'camera',
    uploader_id: null, gateway_id: req.gateway!.id, retention_days: cam.retention_days,
  });
  res.status(201).json(created);
}));

async function edgeSession(req: EdgeRequest) {
  const s = await findSession(req.params.id, { gateway_id: req.gateway!.id });
  if (!s) throw new HttpError(404, 'NOT_FOUND', 'Upload session not found');
  return s;
}

/** GET /api/edge/media/upload-sessions/:id */
router.get(`${SESSIONS}/:id`, wrap(async (req, res) => {
  res.json(await sessionStatus(await edgeSession(req)));
}));

/** PUT /api/edge/media/upload-sessions/:id/parts/:n  (raw bytes) */
router.put(`${SESSIONS}/:id/parts/:n`, wrap(async (req, res) => {
  const s = await edgeSession(req);
  res.json(await receivePart(s, Number(req.params.n), req.rawBody ?? Buffer.alloc(0)));
}));

/** POST /api/edge/media/upload-sessions/:id/complete → asset JSON ({ id, processing_status, ... }); idempotent. */
router.post(`${SESSIONS}/:id/complete`, wrap(async (req, res) => {
  const s = await edgeSession(req);
  const asset = await completeSession(s);
  res.json({ ...presentAsset(asset), asset_id: asset.id });
}));

/**
 * POST /api/edge/security-events
 * { camera_id, event_type, observed_at, confidence?, media_asset_id?, idempotency_key }
 * 201 new; 200 with the stored event for a repeated idempotency_key.
 */
router.post('/security-events', wrap(async (req, res) => {
  const b = jsonBody(req);
  const cam = await cameraBehind(req, b.camera_id);
  const errors: { field: string; message: string }[] = [];
  if (!EVENT_TYPES.includes(b.event_type)) errors.push({ field: 'event_type', message: `event_type must be one of ${EVENT_TYPES.join(', ')}` });
  const observed = typeof b.observed_at === 'string' ? new Date(b.observed_at) : new Date(NaN);
  if (Number.isNaN(observed.getTime())) errors.push({ field: 'observed_at', message: 'observed_at must be an ISO date' });
  if (b.confidence !== undefined && b.confidence !== null && (typeof b.confidence !== 'number' || b.confidence < 0 || b.confidence > 1)) {
    errors.push({ field: 'confidence', message: 'confidence must be a number from 0 to 1' });
  }
  if (typeof b.idempotency_key !== 'string' || !b.idempotency_key || b.idempotency_key.length > 200) {
    errors.push({ field: 'idempotency_key', message: 'idempotency_key is required (max 200 characters)' });
  }
  if (b.media_asset_id !== undefined && b.media_asset_id !== null) {
    const asset = typeof b.media_asset_id === 'string' ? await prisma.mediaAsset.findUnique({ where: { id: b.media_asset_id }, select: { farm_id: true, camera_id: true } }) : null;
    if (!asset || asset.farm_id !== cam.farm_id || (asset.camera_id && asset.camera_id !== cam.id)) {
      errors.push({ field: 'media_asset_id', message: 'media asset not found for this camera' });
    }
  }
  if (errors.length) throw new HttpError(422, 'VALIDATION', 'Validation failed', errors);

  const existing = await prisma.securityEvent.findUnique({ where: { camera_id_idempotency_key: { camera_id: cam.id, idempotency_key: b.idempotency_key } } });
  if (existing) { res.status(200).json(existing); return; }
  let created;
  try {
    created = await prisma.securityEvent.create({
      data: {
        farm_id: cam.farm_id, camera_id: cam.id, media_asset_id: b.media_asset_id ?? null, event_type: b.event_type,
        confidence: b.confidence ?? null, observed_at: observed, source: 'edge', gateway_id: req.gateway!.id, idempotency_key: b.idempotency_key,
      },
    });
  } catch (error) {
    if ((error as Prisma.PrismaClientKnownRequestError)?.code === 'P2002') {
      const again = await prisma.securityEvent.findUnique({ where: { camera_id_idempotency_key: { camera_id: cam.id, idempotency_key: b.idempotency_key } } });
      res.status(200).json(again);
      return;
    }
    throw error;
  }
  await notifySecurityEvent(created, cam);
  res.status(201).json(created);
}));

/**
 * POST /api/edge/cameras/heartbeat
 * { cameras: [ { camera_id, online, recording?, storage_free_gb?, observed_at } ] }
 * Cameras not behind this gateway are ignored and listed in `ignored`.
 */
router.post('/cameras/heartbeat', wrap(async (req, res) => {
  const b = jsonBody(req);
  if (!Array.isArray(b.cameras) || b.cameras.length > 500) throw new HttpError(422, 'VALIDATION', 'cameras must be an array (at most 500)');
  const now = new Date();
  const ignored: string[] = [];
  let updated = 0;
  for (const item of b.cameras) {
    if (!item || typeof item.camera_id !== 'string' || typeof item.online !== 'boolean') {
      throw new HttpError(422, 'VALIDATION', 'each camera needs camera_id and online (boolean)');
    }
    const cam = await prisma.camera.findUnique({ where: { id: item.camera_id } });
    if (!cam || cam.gateway_id !== req.gateway!.id || cam.status === 'revoked') { ignored.push(item.camera_id); continue; }
    let observed = typeof item.observed_at === 'string' ? new Date(item.observed_at) : now;
    if (Number.isNaN(observed.getTime()) || observed > now) observed = now;
    const data: Prisma.CameraUpdateInput = {};
    if (typeof item.recording === 'boolean') data.recording = item.recording;
    if (typeof item.storage_free_gb === 'number' && Number.isFinite(item.storage_free_gb)) data.storage_free_gb = item.storage_free_gb;
    if (item.online && (!cam.last_seen_at || observed > cam.last_seen_at)) data.last_seen_at = observed;
    if (Object.keys(data).length) await prisma.camera.update({ where: { id: cam.id }, data });
    if (item.online) await markCameraOnline({ ...cam, last_seen_at: (data.last_seen_at as Date) ?? cam.last_seen_at });
    else await markCameraOffline(cam, 'is reported unreachable by the farm gateway', now);
    updated++;
  }
  res.json({ ok: true, updated, ignored, server_time: now.toISOString() });
}));

/** GET /api/edge/config → { gateway_id, farm_id, cameras: [...], part_size, server_time } */
router.get('/config', wrap(async (req, res) => {
  const cams = await prisma.camera.findMany({
    where: { gateway_id: req.gateway!.id, farm_id: req.gateway!.farm_id, status: { not: 'revoked' } },
    orderBy: { name: 'asc' },
  });
  res.json({
    gateway_id: req.gateway!.id,
    farm_id: req.gateway!.farm_id,
    cameras: cams.map((c) => ({
      camera_id: c.id, name: c.name, serial: c.serial, purpose_zone: c.purpose_zone, status: c.status,
      snapshot_interval_s: c.snapshot_interval_s ?? 0, recording_mode: c.recording_mode, retention_days: c.retention_days,
    })),
    part_size: env.MEDIA_PART_SIZE,
    server_time: new Date().toISOString(),
  });
}));

router.use((_req: Request, res: Response) => edgeError(res, 404, 'NOT_FOUND', 'Not found'));

export default router;
