/**
 * /api/cameras and /api/nvrs — camera/NVR registry (§2.3, §17.5).
 *
 * Writes: admin. Reads: admin (all) and the farm owner (own farm). Cameras
 * are security equipment: VBAs get 403 on lists and 404 on single records.
 * stream_url and username/password are write-only (AES-256-GCM,
 * src/services/secretBox.ts); DTOs expose has_stream_url / has_credentials.
 */
import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authenticate, authorize } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { AuthenticatedRequest } from '../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../utils/responses';
import { Errors, SERIAL, isUniqueViolation, optionalCoord, optionalInt, optionalText, requiredText } from './iot/common';
import { encryptSecret } from '../services/secretBox';
import { PROTOCOLS, PURPOSE_ZONES, RECORDING_MODES, presentCamera, presentNvr } from '../services/cameras';

const ownerOrAdmin = authorize('admin', 'farmer');
const admins = authorize('admin');
const isAdmin = (req: AuthenticatedRequest) => req.user!.role === 'admin';

/** Farm filter for camera/NVR reads: admins all, farmers own, everyone else nothing. */
function securityFarmWhere(req: AuthenticatedRequest): Prisma.FarmWhereInput | null {
  if (req.user!.role === 'admin') return null;
  if (req.user!.role === 'farmer') return { farmer_id: req.user!.id };
  return { id: { in: [] } };
}

function oneOf(body: any, field: string, values: string[], errors: Errors): string | undefined {
  if (body[field] === undefined) return undefined;
  if (!values.includes(body[field])) {
    errors.push({ field, message: `${field} must be one of ${values.join(', ')}` });
    return undefined;
  }
  return body[field];
}

/** stream_url: string sets, null/'' clears, undefined keeps. */
function streamUrl(body: any, errors: Errors): string | null | undefined {
  if (body.stream_url === undefined) return undefined;
  if (body.stream_url === null || body.stream_url === '') return null;
  if (typeof body.stream_url !== 'string' || body.stream_url.length > 1000 || !/^[a-z][a-z0-9+.-]*:\/\//i.test(body.stream_url.trim())) {
    errors.push({ field: 'stream_url', message: 'stream_url must be a URL such as rtsp://192.168.1.20:554/stream1' });
    return undefined;
  }
  return encryptSecret(body.stream_url.trim());
}

/** username+password together set; both null clears; absent keeps. */
function credentials(body: any, errors: Errors): string | null | undefined {
  const u = body.username;
  const p = body.password;
  if (u === undefined && p === undefined) return undefined;
  if (u === null && p === null) return null;
  if (typeof u !== 'string' || typeof p !== 'string' || !u || u.length > 200 || p.length > 200) {
    errors.push({ field: 'username', message: 'username and password must be given together (max 200 characters each), or both null to clear' });
    return undefined;
  }
  return encryptSecret(JSON.stringify({ username: u, password: p }));
}

async function checkGatewayAndNvr(body: any, farmId: string, errors: Errors) {
  if (body.gateway_id) {
    const gw = await prisma.iotGateway.findUnique({ where: { id: String(body.gateway_id) }, select: { farm_id: true, status: true } });
    if (!gw || gw.farm_id !== farmId || gw.status === 'revoked') errors.push({ field: 'gateway_id', message: 'gateway not found on this farm (or revoked)' });
  }
  if (body.nvr_id) {
    const nvr = await prisma.nvr.findUnique({ where: { id: String(body.nvr_id) }, select: { farm_id: true, status: true } });
    if (!nvr || nvr.farm_id !== farmId || nvr.status === 'revoked') errors.push({ field: 'nvr_id', message: 'NVR not found on this farm (or revoked)' });
  }
}

// ── Cameras ─────────────────────────────────────────────────────────────────

export const cameraRouter = Router();
const cameraInclude = { farm: { select: { farmName: true } }, gateway: { select: { name: true, serial: true } }, nvr: { select: { name: true } } } as const;

async function visibleCamera(req: AuthenticatedRequest, id: string) {
  const c = await prisma.camera.findUnique({ where: { id }, include: { ...cameraInclude, farm: { select: { farmName: true, farmer_id: true } } } });
  if (!c) return null;
  if (isAdmin(req)) return c;
  return req.user!.role === 'farmer' && c.farm.farmer_id === req.user!.id ? c : null;
}

function cameraFields(body: any, errors: Errors, creating: boolean) {
  const data: Record<string, unknown> = {};
  if (creating || body.serial !== undefined) {
    if (typeof body.serial !== 'string' || !SERIAL.test(body.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3-64 letters, digits, . _ -' });
    else data.serial = body.serial.trim();
  }
  if (creating || body.name !== undefined) data.name = requiredText(body, 'name', 120, errors);
  for (const [f, max] of [['vendor', 80], ['model', 80], ['onvif_profile', 40], ['zone_label', 120], ['notes', 2000]] as const) {
    const v = optionalText(body, f, max, errors);
    if (v !== undefined) data[f] = v;
  }
  const protocol = oneOf(body, 'protocol', PROTOCOLS, errors);
  if (protocol) data.protocol = protocol;
  const zone = oneOf(body, 'purpose_zone', PURPOSE_ZONES, errors);
  if (zone) data.purpose_zone = zone;
  const mode = oneOf(body, 'recording_mode', RECORDING_MODES, errors);
  if (mode) data.recording_mode = mode;
  const snap = optionalInt(body, 'snapshot_interval_s', 0, 86400, errors, true);
  if (snap !== undefined) data.snapshot_interval_s = snap;
  const days = optionalInt(body, 'retention_days', 1, 3650, errors);
  if (days !== undefined) data.retention_days = days;
  const lat = optionalCoord(body, 'latitude', 90, errors);
  if (lat !== undefined) data.latitude = lat;
  const lng = optionalCoord(body, 'longitude', 180, errors);
  if (lng !== undefined) data.longitude = lng;
  const url = streamUrl(body, errors);
  if (url !== undefined) data.stream_url_encrypted = url;
  const creds = credentials(body, errors);
  if (creds !== undefined) data.credentials_encrypted = creds;
  if (body.gateway_id !== undefined) data.gateway_id = body.gateway_id || null;
  if (body.nvr_id !== undefined) data.nvr_id = body.nvr_id || null;
  return data;
}

/** GET /api/cameras?farm_id&status&gateway_id — admin all, farmer own farm; VBAs 403. */
cameraRouter.get('/', authenticate, ownerOrAdmin, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.CameraWhereInput = {};
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.gateway_id) where.gateway_id = String(req.query.gateway_id);
  if (req.query.status) where.status = String(req.query.status) as any;
  const scope = securityFarmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.camera.findMany({ where, include: cameraInclude, orderBy: [{ farm_id: 'asc' }, { name: 'asc' }], take: 500 });
  sendSuccess(res, rows.map((c) => presentCamera(c, isAdmin(req))));
}));

/** GET /api/cameras/:id */
cameraRouter.get('/:id', authenticate, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const c = await visibleCamera(req, req.params.id);
  if (!c) { sendNotFound(res, 'Camera not found'); return; }
  sendSuccess(res, presentCamera(c, isAdmin(req)));
}));

/** POST /api/cameras — admin. */
cameraRouter.post('/', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const body = req.body ?? {};
  const errors: Errors = [];
  const data = cameraFields(body, errors, true);
  const farm = typeof body.farm_id === 'string' ? await prisma.farm.findUnique({ where: { id: body.farm_id }, select: { id: true, archived_at: true } }) : null;
  if (!farm) errors.push({ field: 'farm_id', message: 'farm not found' });
  else await checkGatewayAndNvr(body, farm.id, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  if (farm!.archived_at) { sendError(res, 'Farm is archived', 409); return; }
  try {
    const c = await prisma.camera.create({ data: { ...(data as any), farm_id: farm!.id, created_by: req.user!.id }, include: cameraInclude });
    sendCreated(res, presentCamera(c, true), 'Camera registered');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'A camera with this serial already exists', 409); return; }
    throw error;
  }
}));

/** PATCH /api/cameras/:id — admin. */
cameraRouter.patch('/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const cam = await prisma.camera.findUnique({ where: { id: req.params.id } });
  if (!cam) { sendNotFound(res, 'Camera not found'); return; }
  if (cam.status === 'revoked') { sendError(res, 'Camera is revoked', 409); return; }
  const errors: Errors = [];
  const data = cameraFields(req.body ?? {}, errors, false);
  await checkGatewayAndNvr(req.body ?? {}, cam.farm_id, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  try {
    const c = await prisma.camera.update({ where: { id: cam.id }, data: data as any, include: cameraInclude });
    sendSuccess(res, presentCamera(c, true), 'Camera updated');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'A camera with this serial already exists', 409); return; }
    throw error;
  }
}));

/** POST /api/cameras/:id/activate — admin; needs a gateway (the edge agent uploads and heartbeats). */
cameraRouter.post('/:id/activate', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const cam = await prisma.camera.findUnique({ where: { id: req.params.id } });
  if (!cam) { sendNotFound(res, 'Camera not found'); return; }
  if (cam.status === 'active') { sendError(res, 'Camera is already active', 409); return; }
  if (cam.status === 'revoked') { sendError(res, 'Camera is revoked', 409); return; }
  if (!cam.gateway_id) { sendError(res, 'Assign the farm gateway (gateway_id) before activating', 409); return; }
  const c = await prisma.camera.update({
    where: { id: cam.id },
    data: { status: 'active', activated_at: new Date(), activated_by: req.user!.id, offline_since: null },
    include: cameraInclude,
  });
  sendSuccess(res, presentCamera(c, true), 'Camera activated');
}));

/** POST /api/cameras/:id/revoke { reason } — admin. Stored secrets are wiped. */
cameraRouter.post('/:id/revoke', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const reason = requiredText(req.body ?? {}, 'reason', 500, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const cam = await prisma.camera.findUnique({ where: { id: req.params.id } });
  if (!cam) { sendNotFound(res, 'Camera not found'); return; }
  if (cam.status === 'revoked') { sendError(res, 'Camera is already revoked', 409); return; }
  const c = await prisma.camera.update({
    where: { id: cam.id },
    data: { status: 'revoked', revoked_at: new Date(), revoked_by: req.user!.id, revoked_reason: reason, stream_url_encrypted: null, credentials_encrypted: null },
    include: cameraInclude,
  });
  sendSuccess(res, presentCamera(c, true), 'Camera revoked');
}));

// ── NVRs ────────────────────────────────────────────────────────────────────

export const nvrRouter = Router();
const nvrInclude = { farm: { select: { farmName: true } }, gateway: { select: { name: true, serial: true } }, _count: { select: { cameras: true } } } as const;

function nvrFields(body: any, errors: Errors, creating: boolean) {
  const data: Record<string, unknown> = {};
  if (creating || body.serial !== undefined) {
    if (typeof body.serial !== 'string' || !SERIAL.test(body.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3-64 letters, digits, . _ -' });
    else data.serial = body.serial.trim();
  }
  if (creating || body.name !== undefined) data.name = requiredText(body, 'name', 120, errors);
  for (const [f, max] of [['vendor', 80], ['model', 80], ['notes', 2000]] as const) {
    const v = optionalText(body, f, max, errors);
    if (v !== undefined) data[f] = v;
  }
  if (body.storage_capacity_gb !== undefined) {
    const n = Number(body.storage_capacity_gb);
    if (body.storage_capacity_gb === null) data.storage_capacity_gb = null;
    else if (!Number.isFinite(n) || n < 0 || n > 1e6) errors.push({ field: 'storage_capacity_gb', message: 'storage_capacity_gb must be a positive number' });
    else data.storage_capacity_gb = n;
  }
  const url = streamUrl(body, errors);
  if (url !== undefined) data.endpoint_encrypted = url;
  const creds = credentials(body, errors);
  if (creds !== undefined) data.credentials_encrypted = creds;
  if (body.gateway_id !== undefined) data.gateway_id = body.gateway_id || null;
  return data;
}

nvrRouter.get('/', authenticate, ownerOrAdmin, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.NvrWhereInput = {};
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.status) where.status = String(req.query.status) as any;
  const scope = securityFarmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.nvr.findMany({ where, include: nvrInclude, orderBy: [{ farm_id: 'asc' }, { name: 'asc' }], take: 500 });
  sendSuccess(res, rows.map((n) => presentNvr(n, isAdmin(req))));
}));

nvrRouter.get('/:id', authenticate, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const n = await prisma.nvr.findUnique({ where: { id: req.params.id }, include: { ...nvrInclude, farm: { select: { farmName: true, farmer_id: true } } } });
  const ok = n && (isAdmin(req) || (req.user!.role === 'farmer' && n.farm.farmer_id === req.user!.id));
  if (!ok) { sendNotFound(res, 'NVR not found'); return; }
  sendSuccess(res, presentNvr(n!, isAdmin(req)));
}));

nvrRouter.post('/', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const body = req.body ?? {};
  const errors: Errors = [];
  const data = nvrFields(body, errors, true);
  const farm = typeof body.farm_id === 'string' ? await prisma.farm.findUnique({ where: { id: body.farm_id }, select: { id: true, archived_at: true } }) : null;
  if (!farm) errors.push({ field: 'farm_id', message: 'farm not found' });
  else await checkGatewayAndNvr({ gateway_id: body.gateway_id }, farm.id, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  if (farm!.archived_at) { sendError(res, 'Farm is archived', 409); return; }
  try {
    const n = await prisma.nvr.create({ data: { ...(data as any), farm_id: farm!.id, created_by: req.user!.id }, include: nvrInclude });
    sendCreated(res, presentNvr(n, true), 'NVR registered');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'An NVR with this serial already exists', 409); return; }
    throw error;
  }
}));

nvrRouter.patch('/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const nvr = await prisma.nvr.findUnique({ where: { id: req.params.id } });
  if (!nvr) { sendNotFound(res, 'NVR not found'); return; }
  if (nvr.status === 'revoked') { sendError(res, 'NVR is revoked', 409); return; }
  const errors: Errors = [];
  const data = nvrFields(req.body ?? {}, errors, false);
  await checkGatewayAndNvr({ gateway_id: req.body?.gateway_id }, nvr.farm_id, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  try {
    const n = await prisma.nvr.update({ where: { id: nvr.id }, data: data as any, include: nvrInclude });
    sendSuccess(res, presentNvr(n, true), 'NVR updated');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'An NVR with this serial already exists', 409); return; }
    throw error;
  }
}));

nvrRouter.post('/:id/activate', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const nvr = await prisma.nvr.findUnique({ where: { id: req.params.id } });
  if (!nvr) { sendNotFound(res, 'NVR not found'); return; }
  if (nvr.status === 'active' || nvr.status === 'revoked') { sendError(res, `NVR is ${nvr.status}`, 409); return; }
  const n = await prisma.nvr.update({ where: { id: nvr.id }, data: { status: 'active' }, include: nvrInclude });
  sendSuccess(res, presentNvr(n, true), 'NVR activated');
}));

nvrRouter.post('/:id/revoke', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const reason = requiredText(req.body ?? {}, 'reason', 500, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const nvr = await prisma.nvr.findUnique({ where: { id: req.params.id } });
  if (!nvr) { sendNotFound(res, 'NVR not found'); return; }
  if (nvr.status === 'revoked') { sendError(res, 'NVR is already revoked', 409); return; }
  const n = await prisma.nvr.update({
    where: { id: nvr.id },
    data: { status: 'revoked', revoked_at: new Date(), revoked_by: req.user!.id, revoked_reason: reason, endpoint_encrypted: null, credentials_encrypted: null },
    include: nvrInclude,
  });
  sendSuccess(res, presentNvr(n, true), 'NVR revoked');
}));
