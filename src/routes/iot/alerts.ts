/**
 * Alerts raised by the engine's rules pass (iot_alert, written by
 * src/jobs/engineEventsJob.ts from alert.raised.v1 / alert.cleared.v1).
 * Reads follow farm access (404 for farms the caller may not see). The farm
 * owner or an admin acknowledges; an admin or a VBA serving the farm turns an
 * alert into a maintenance work order (ServiceRequest).
 */
import { Router, Response } from 'express';
import { IotAlert, Prisma, ServicePriority } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../../utils/responses';
import { notifyAllAdmins, notifyFarmerServiceUpdate } from '../../utils/notificationService';
import { Errors, accessibleFarm, farmWhere, optionalText, readers } from './common';

const router = Router();

const alertInclude = {
  device: { select: { name: true, serial: true, zone_label: true } },
  farm: { select: { farmName: true } },
} as const;
type AlertRow = IotAlert & { device?: { name: string; serial: string; zone_label: string | null }; farm?: { farmName: string } };

export function presentAlert(a: AlertRow) {
  const { device, farm, ...rest } = a;
  return {
    ...rest,
    farm_name: farm?.farmName,
    device_name: device?.name,
    device_serial: device?.serial,
    zone_label: device?.zone_label ?? null,
  };
}

/** The alert if the caller may see its farm, else null (answer 404). */
async function visibleAlert(req: AuthenticatedRequest, id: string) {
  const a = await prisma.iotAlert.findUnique({ where: { id }, include: alertInclude });
  if (!a) return null;
  const farm = await accessibleFarm(req, a.farm_id);
  return farm ? { alert: a, farm } : null;
}

/** GET /api/iot/alerts?farm_id=&status=open|cleared|all (default open)&device_id= */
router.get('/alerts', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const status = String(req.query.status ?? 'open');
  if (!['open', 'cleared', 'all'].includes(status)) { sendValidationError(res, [{ field: 'status', message: 'status must be open, cleared or all' }]); return; }
  const where: Prisma.IotAlertWhereInput = {};
  if (status !== 'all') where.status = status as any;
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.device_id) where.device_id = String(req.query.device_id);
  const scope = await farmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.iotAlert.findMany({ where, include: alertInclude, orderBy: { opened_at: 'desc' }, take: 500 });
  sendSuccess(res, rows.map(presentAlert));
}));

/** GET /api/iot/alerts/:id */
router.get('/alerts/:id', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const found = await visibleAlert(req, req.params.id);
  if (!found) { sendNotFound(res, 'Alert not found'); return; }
  sendSuccess(res, presentAlert(found.alert));
}));

/** POST /api/iot/alerts/:id/acknowledge  { note? }  — admin or the farm owner. */
router.post('/alerts/:id/acknowledge', authenticate, authorize('admin', 'farmer'), asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const note = optionalText(req.body ?? {}, 'note', 1000, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const found = await visibleAlert(req, req.params.id);
  if (!found) { sendNotFound(res, 'Alert not found'); return; }
  if (found.alert.acknowledged_at) { sendError(res, 'Alert is already acknowledged', 409); return; }
  const updated = await prisma.iotAlert.update({
    where: { id: found.alert.id },
    data: { acknowledged_by: req.user!.id, acknowledged_at: new Date(), acknowledge_note: note ?? null },
    include: alertInclude,
  });
  sendSuccess(res, presentAlert(updated), 'Alert acknowledged');
}));

const PRIORITY: Record<string, ServicePriority> = { P1: 'urgent', P2: 'high', P3: 'medium', P4: 'low' };

/**
 * POST /api/iot/alerts/:id/work-order  { note? }
 * Admin, or a VBA serving the farm. Creates a maintenance ServiceRequest for the
 * farm and links it to the alert (one work order per alert).
 */
router.post('/alerts/:id/work-order', authenticate, authorize('admin', 'agent'), asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const note = optionalText(req.body ?? {}, 'note', 2000, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const found = await visibleAlert(req, req.params.id);
  if (!found) { sendNotFound(res, 'Alert not found'); return; }
  const { alert } = found;
  if (alert.service_request_id) { sendError(res, 'A work order already exists for this alert', 409); return; }
  const farm = await prisma.farm.findUnique({ where: { id: alert.farm_id }, select: { id: true, farmName: true, farmer_id: true, location: true } });
  if (!farm) { sendNotFound(res, 'Alert not found'); return; }
  const loc = (farm.location && typeof farm.location === 'object' ? farm.location : {}) as Record<string, unknown>;
  const detail = (alert.detail ?? {}) as Record<string, unknown>;
  const values = Array.isArray(detail.values) ? (detail.values as unknown[]).join(', ') : null;
  const description = [
    `Smart Farm alert "${alert.title}" (${alert.priority}) on ${alert.device?.name ?? 'a sensor'} (${alert.device?.serial ?? alert.device_id}), farm ${farm.farmName}.`,
    `Rule ${alert.rule_key} v${alert.rule_version} (${alert.rule_type}) on ${alert.metric}${alert.probe ? ` probe ${alert.probe}` : ''}.`,
    detail.threshold !== undefined && detail.threshold !== null ? `Threshold: ${detail.threshold}.` : null,
    values ? `Values: ${values}.` : null,
    `Opened ${alert.opened_at.toISOString()}${alert.status === 'cleared' && alert.cleared_at ? `, cleared ${alert.cleared_at.toISOString()}` : ''}.`,
  ].filter(Boolean).join(' ');

  const request = await prisma.$transaction(async (tx) => {
    const sr = await tx.serviceRequest.create({
      data: {
        farmer_id: farm.farmer_id,
        farm_id: farm.id,
        requested_by: req.user!.id,
        service_type: 'maintenance',
        title: `IoT alert: ${alert.title}`.slice(0, 200),
        description,
        request_number: `IOT-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`,
        status: 'pending',
        priority: PRIORITY[alert.priority] ?? 'medium',
        location: { ...loc, farm_name: farm.farmName } as Prisma.InputJsonValue,
        notes: note ?? '',
        attachments: [],
      },
    });
    const linked = await tx.iotAlert.updateMany({ where: { id: alert.id, service_request_id: null }, data: { service_request_id: sr.id } });
    if (!linked.count) throw Object.assign(new Error('already linked'), { status: 409 });
    return sr;
  }).catch((error) => {
    if (error?.status === 409) return null;
    throw error;
  });
  if (!request) { sendError(res, 'A work order already exists for this alert', 409); return; }

  await notifyFarmerServiceUpdate(farm.farmer_id, request.id, 'Maintenance work order created', `A maintenance work order (${request.request_number}) was opened for ${farm.farmName} after the alert "${alert.title}".`);
  await notifyAllAdmins('info', 'New Service Request', 'A new service request has been submitted: ' + request.title, request.id);
  const updated = await prisma.iotAlert.findUniqueOrThrow({ where: { id: alert.id }, include: alertInclude });
  sendCreated(res, { alert: presentAlert(updated), service_request: request }, 'Work order created');
}));

export default router;
