/**
 * Maintenance log for IoT hardware (iot_maintenance). Append-only: a wrong
 * entry is corrected by a new entry. Reads follow farm access; writes are admin.
 */
import { Router, Response } from 'express';
import { IotMaintenanceType, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authenticate } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../../utils/responses';
import { Errors, admins, farmWhere, optionalDate, optionalText, readers, requiredText } from './common';

const router = Router();

export const MAINTENANCE_TYPES: IotMaintenanceType[] = [
  'inspection', 'repair', 'battery_replacement', 'calibration', 'firmware_update', 'relocation', 'replacement', 'decommission', 'other',
];

const maintenanceInclude = {
  device: { select: { name: true, serial: true } },
  gateway: { select: { name: true, serial: true } },
  farm: { select: { farmName: true } },
} as const;
type MaintenanceRow = Prisma.IotMaintenanceGetPayload<{ include: typeof maintenanceInclude }>;

function presentMaintenance(m: MaintenanceRow) {
  const { device, gateway, farm, ...rest } = m;
  return {
    ...rest,
    farm_name: farm?.farmName,
    device_name: device?.name ?? null,
    device_serial: device?.serial ?? null,
    gateway_name: gateway?.name ?? null,
    gateway_serial: gateway?.serial ?? null,
  };
}

/** GET /api/iot/maintenance?farm_id=&device_id=&gateway_id=  newest first */
router.get('/maintenance', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.IotMaintenanceWhereInput = {};
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.device_id) where.device_id = String(req.query.device_id);
  if (req.query.gateway_id) where.gateway_id = String(req.query.gateway_id);
  const scope = await farmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.iotMaintenance.findMany({ where, include: maintenanceInclude, orderBy: { performed_at: 'desc' }, take: 500 });
  sendSuccess(res, rows.map(presentMaintenance));
}));

/**
 * POST /api/iot/maintenance
 * { device_id? , gateway_id? (at least one), type, finding, action_taken?, performed_at, next_action_at? }
 * The farm comes from the device or gateway. performed_by is the caller.
 */
router.post('/maintenance', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  const deviceId = typeof b.device_id === 'string' && b.device_id ? b.device_id : null;
  const gatewayId = typeof b.gateway_id === 'string' && b.gateway_id ? b.gateway_id : null;
  if (!deviceId && !gatewayId) errors.push({ field: 'device_id', message: 'device_id or gateway_id is required' });
  if (!MAINTENANCE_TYPES.includes(b.type)) errors.push({ field: 'type', message: `type must be one of ${MAINTENANCE_TYPES.join(', ')}` });
  const finding = requiredText(b, 'finding', 2000, errors);
  const action = optionalText(b, 'action_taken', 2000, errors);
  const performedAt = optionalDate(b, 'performed_at', errors);
  if (b.performed_at === undefined) errors.push({ field: 'performed_at', message: 'performed_at is required (ISO date)' });
  else if (performedAt && performedAt.getTime() > Date.now() + 24 * 3600 * 1000) errors.push({ field: 'performed_at', message: 'performed_at cannot be in the future' });
  const nextAt = optionalDate(b, 'next_action_at', errors, true);
  if (errors.length) { sendValidationError(res, errors); return; }

  const device = deviceId ? await prisma.iotDevice.findUnique({ where: { id: deviceId }, select: { id: true, farm_id: true, gateway_id: true } }) : null;
  if (deviceId && !device) { sendNotFound(res, 'Device not found'); return; }
  const gateway = gatewayId ? await prisma.iotGateway.findUnique({ where: { id: gatewayId }, select: { id: true, farm_id: true } }) : null;
  if (gatewayId && !gateway) { sendNotFound(res, 'Gateway not found'); return; }
  if (device && gateway && device.farm_id !== gateway.farm_id) { sendError(res, 'The device and gateway are on different farms', 409); return; }

  const m = await prisma.iotMaintenance.create({
    data: {
      farm_id: (device?.farm_id ?? gateway?.farm_id)!,
      device_id: device?.id ?? null,
      gateway_id: gateway?.id ?? null,
      type: b.type,
      finding: finding!,
      action_taken: action ?? null,
      performed_at: performedAt as Date,
      next_action_at: nextAt ?? null,
      performed_by: req.user!.id,
    },
    include: maintenanceInclude,
  });
  sendCreated(res, presentMaintenance(m), 'Maintenance recorded');
}));

export default router;
