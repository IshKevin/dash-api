/**
 * /api/security-events — detections from farm cameras (edge) and manual
 * reports. A detection is a *suggested event* to review, never an accusation.
 *
 * Reads: admin (all) and the farm owner (own farm); VBAs 403 on the list and
 * 404 on single events (camera-derived data). Manual create: admin. Review:
 * admin or the farm owner. Confirmed/escalated events keep their footage
 * (retention_class 'incident', no expiry).
 */
import { Router, Response } from 'express';
import { Prisma, SecurityEventStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authenticate, authorize } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { AuthenticatedRequest } from '../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError, sendPaginatedResponse } from '../utils/responses';
import { Errors, optionalText, requiredText } from './iot/common';
import { EVENT_TYPES, notifySecurityEvent } from '../services/cameras';
import { notifyFarmOwnerAndAdmins } from '../services/farmNotify';

const router = Router();
const ownerOrAdmin = authorize('admin', 'farmer');

const include = {
  farm: { select: { farmName: true, farmer_id: true } },
  camera: { select: { name: true, purpose_zone: true, serial: true } },
  media_asset: { select: { id: true, kind: true, processing_status: true, retention_class: true } },
} as const;
type Row = Prisma.SecurityEventGetPayload<{ include: typeof include }>;

function present(e: Row) {
  const { farm, camera, idempotency_key, ...rest } = e;
  return {
    ...rest,
    farm_name: farm.farmName,
    camera_name: camera?.name ?? null,
    camera_serial: camera?.serial ?? null,
    purpose_zone: camera?.purpose_zone ?? null,
    /** UI wording: a detection is a suggested event until someone reviews it. */
    label: e.review_status === 'suggested' ? 'Suggested event' : e.review_status === 'confirmed' ? 'Confirmed event' : e.review_status === 'escalated' ? 'Escalated event' : 'Dismissed',
  };
}

async function visible(req: AuthenticatedRequest, id: string): Promise<Row | null> {
  const e = await prisma.securityEvent.findUnique({ where: { id }, include });
  if (!e) return null;
  if (req.user!.role === 'admin') return e;
  return req.user!.role === 'farmer' && e.farm.farmer_id === req.user!.id ? e : null;
}

const STATUSES = ['suggested', 'confirmed', 'dismissed', 'escalated'];

/** GET /api/security-events?farm_id&status=suggested|confirmed|dismissed|escalated|all&camera_id&event_type&from&to&page&limit */
router.get('/', authenticate, ownerOrAdmin, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const where: Prisma.SecurityEventWhereInput = {};
  if (q.status && q.status !== 'all') {
    if (!STATUSES.includes(q.status)) { sendValidationError(res, [{ field: 'status', message: `status must be one of ${STATUSES.join(', ')} or all` }]); return; }
    where.review_status = q.status as SecurityEventStatus;
  }
  if (q.farm_id) where.farm_id = q.farm_id;
  if (q.camera_id) where.camera_id = q.camera_id;
  if (q.event_type) where.event_type = q.event_type as any;
  for (const f of ['from', 'to'] as const) {
    if (q[f] && Number.isNaN(new Date(q[f]!).getTime())) { sendValidationError(res, [{ field: f, message: `${f} must be an ISO date` }]); return; }
  }
  if (q.from || q.to) where.observed_at = { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) };
  if (req.user!.role === 'farmer') where.farm = { farmer_id: req.user!.id };
  const page = Math.max(1, parseInt(q.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit ?? '50', 10) || 50));
  const [rows, total] = await Promise.all([
    prisma.securityEvent.findMany({ where, include, orderBy: { observed_at: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.securityEvent.count({ where }),
  ]);
  sendPaginatedResponse(res, rows.map(present), total, page, limit);
}));

/** GET /api/security-events/:id */
router.get('/:id', authenticate, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const e = await visible(req, req.params.id);
  if (!e) { sendNotFound(res, 'Security event not found'); return; }
  sendSuccess(res, present(e));
}));

/** POST /api/security-events — admin manual report. { farm_id, event_type, observed_at, camera_id?, media_asset_id?, confidence?, description? } */
router.post('/', authenticate, authorize('admin'), asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  const farm = typeof b.farm_id === 'string' ? await prisma.farm.findUnique({ where: { id: b.farm_id }, select: { id: true } }) : null;
  if (!farm) errors.push({ field: 'farm_id', message: 'farm not found' });
  if (!EVENT_TYPES.includes(b.event_type)) errors.push({ field: 'event_type', message: `event_type must be one of ${EVENT_TYPES.join(', ')}` });
  const observed = new Date(b.observed_at ?? NaN);
  if (Number.isNaN(observed.getTime())) errors.push({ field: 'observed_at', message: 'observed_at must be an ISO date' });
  if (b.confidence !== undefined && b.confidence !== null && (typeof b.confidence !== 'number' || b.confidence < 0 || b.confidence > 1)) errors.push({ field: 'confidence', message: 'confidence must be 0..1' });
  const description = optionalText(b, 'description', 2000, errors);
  let camera = null;
  if (b.camera_id) {
    camera = await prisma.camera.findUnique({ where: { id: String(b.camera_id) }, select: { id: true, farm_id: true, name: true, purpose_zone: true } });
    if (!camera || camera.farm_id !== farm?.id) errors.push({ field: 'camera_id', message: 'camera not found on this farm' });
  }
  if (b.media_asset_id) {
    const a = await prisma.mediaAsset.findUnique({ where: { id: String(b.media_asset_id) }, select: { farm_id: true } });
    if (!a || a.farm_id !== farm?.id) errors.push({ field: 'media_asset_id', message: 'media not found on this farm' });
  }
  if (errors.length) { sendValidationError(res, errors); return; }
  const created = await prisma.securityEvent.create({
    data: {
      farm_id: farm!.id, camera_id: camera?.id ?? null, media_asset_id: b.media_asset_id ?? null, event_type: b.event_type,
      confidence: b.confidence ?? null, observed_at: observed, source: 'manual', description: description ?? null, created_by: req.user!.id,
    },
    include,
  });
  await notifySecurityEvent(created, camera);
  sendCreated(res, present(created), 'Security event recorded');
}));

/**
 * POST /api/security-events/:id/review — admin or the farm owner.
 * { decision: confirmed|dismissed|escalated, resolution, create_work_order? }
 */
router.post('/:id/review', authenticate, ownerOrAdmin, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (!['confirmed', 'dismissed', 'escalated'].includes(b.decision)) errors.push({ field: 'decision', message: 'decision must be confirmed, dismissed or escalated' });
  const resolution = requiredText(b, 'resolution', 2000, errors);
  if (b.create_work_order !== undefined && typeof b.create_work_order !== 'boolean') errors.push({ field: 'create_work_order', message: 'create_work_order must be true or false' });
  if (b.create_work_order && b.decision === 'dismissed') errors.push({ field: 'create_work_order', message: 'a dismissed event cannot open a work order' });
  if (errors.length) { sendValidationError(res, errors); return; }
  const ev = await visible(req, req.params.id);
  if (!ev) { sendNotFound(res, 'Security event not found'); return; }
  if (ev.review_status !== 'suggested') { sendError(res, `Event was already reviewed (${ev.review_status})`, 409); return; }

  const updated = await prisma.$transaction(async (tx) => {
    const r = await tx.securityEvent.updateMany({
      where: { id: ev.id, review_status: 'suggested' },
      data: { review_status: b.decision, reviewed_by: req.user!.id, reviewed_at: new Date(), resolution },
    });
    if (!r.count) return null;
    if (b.decision !== 'dismissed' && ev.media_asset_id) {
      // Evidence of a confirmed incident is kept until an admin changes it.
      await tx.mediaAsset.update({ where: { id: ev.media_asset_id }, data: { retention_class: 'incident', expires_at: null } });
      await tx.mediaAccessLog.create({
        data: { asset_id: ev.media_asset_id, user_id: req.user!.id, action: 'retention_changed', detail: { to: { retention_class: 'incident', expires_at: null }, reason: `Security event ${ev.id} ${b.decision}` } },
      });
    }
    if (b.create_work_order) {
      const farm = await tx.farm.findUniqueOrThrow({ where: { id: ev.farm_id }, select: { id: true, farmName: true, farmer_id: true, location: true } });
      const loc = (farm.location && typeof farm.location === 'object' ? farm.location : {}) as Record<string, unknown>;
      const sr = await tx.serviceRequest.create({
        data: {
          farmer_id: farm.farmer_id, farm_id: farm.id, requested_by: req.user!.id, service_type: 'other',
          title: `Security follow-up: ${ev.event_type}${ev.camera ? ` at ${ev.camera.name}` : ''}`.slice(0, 200),
          description: `Reviewed security event (${b.decision}) observed ${ev.observed_at.toISOString()} on ${farm.farmName}. Resolution: ${resolution}`,
          request_number: `SEC-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`,
          status: 'pending', priority: b.decision === 'escalated' ? 'urgent' : 'high',
          location: { ...loc, farm_name: farm.farmName } as Prisma.InputJsonValue, notes: '', attachments: [],
        },
      });
      await tx.securityEvent.update({ where: { id: ev.id }, data: { service_request_id: sr.id } });
    }
    return tx.securityEvent.findUniqueOrThrow({ where: { id: ev.id }, include });
  });
  if (!updated) { sendError(res, 'Event was already reviewed', 409); return; }
  if (b.decision === 'escalated') {
    await notifyFarmOwnerAndAdmins(null, {
      type: 'warning', entity: 'security_event', related_id: ev.id,
      title: `Security event escalated — ${ev.farm.farmName}`,
      message: `A ${ev.event_type} event${ev.camera ? ` at ${ev.camera.name}` : ''} on ${ev.farm.farmName} was escalated after review: ${resolution}`,
    }, { owner: false });
  }
  sendSuccess(res, present(updated), 'Review recorded');
}));

export default router;
