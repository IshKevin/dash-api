/**
 * Gateway/device registry, commissioning (activation, calibration, replacement)
 * and telemetry reads. Mounted under /api/iot by ./index.ts.
 */
import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authenticate } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../../utils/responses';
import { Bucket, deviceStates, enqueueEngineJob, readingSeries } from '../../services/engineData';
import {
  DEVICE_TYPES,
  Errors,
  HEALTH_METRICS,
  MESH_NODE,
  METRICS,
  SERIAL,
  accessibleFarm,
  admins,
  deviceInclude,
  farmWhere,
  fitsDecimal,
  gatewayInclude,
  isUniqueViolation,
  normalizePublicKey,
  optionalCoord,
  optionalDate,
  optionalDecimal,
  optionalInt,
  optionalText,
  presentCalibration,
  presentDevice,
  presentGateway,
  readers,
  roundDecimal,
  withDeviceState,
  withGatewayState,
} from './common';

const router = Router();

// ── Farm overview ───────────────────────────────────────────────────────────

/**
 * GET /api/iot/farms/:farmId/overview
 * Everything a farm dashboard needs: gateways and devices with freshness,
 * battery and latest reading per metric.
 */
router.get('/farms/:farmId/overview', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const farm = await accessibleFarm(req, req.params.farmId);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  const isAdmin = req.user!.role === 'admin';
  const [gateways, devices] = await Promise.all([
    prisma.iotGateway.findMany({ where: { farm_id: farm.id, status: { not: 'revoked' } }, include: gatewayInclude, orderBy: { name: 'asc' } }),
    prisma.iotDevice.findMany({ where: { farm_id: farm.id, status: { not: 'revoked' } }, include: deviceInclude, orderBy: { name: 'asc' } }),
  ]);
  const presentedDevices = await withDeviceState(devices, isAdmin);
  const count = (f: string) => presentedDevices.filter((d) => (d.state?.freshness ?? 'NO_DATA') === f).length;
  sendSuccess(res, {
    farm: { id: farm.id, name: farm.farmName },
    summary: {
      devices: presentedDevices.length,
      fresh: count('FRESH'),
      delayed: count('DELAYED'),
      stale: count('STALE'),
      offline: count('OFFLINE'),
      no_data: count('NO_DATA'),
      low_battery: presentedDevices.filter((d) => d.state?.battery_state === 'LOW').length,
    },
    gateways: await withGatewayState(gateways, isAdmin),
    devices: presentedDevices,
    server_time: new Date().toISOString(),
  });
}));

// ── Gateways ────────────────────────────────────────────────────────────────

/** GET /api/iot/gateways?farm_id=&status= */
router.get('/gateways', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.IotGatewayWhereInput = {};
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.status && ['pending', 'active', 'revoked'].includes(String(req.query.status))) where.status = req.query.status as any;
  const scope = await farmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.iotGateway.findMany({ where, include: gatewayInclude, orderBy: { created_at: 'desc' }, take: 500 });
  sendSuccess(res, await withGatewayState(rows, req.user!.role === 'admin'));
}));

/** GET /api/iot/gateways/:id */
router.get('/gateways/:id', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const g = await prisma.iotGateway.findUnique({ where: { id: req.params.id }, include: gatewayInclude });
  if (!g || !(await accessibleFarm(req, g.farm_id))) { sendNotFound(res, 'Gateway not found'); return; }
  const [presented] = await withGatewayState([g], req.user!.role === 'admin');
  sendSuccess(res, presented);
}));

/**
 * POST /api/iot/gateways  { serial, name, farm_id, public_key?, firmware_version?, notes? }
 * With a public key the gateway is active at once; without, it stays pending
 * (cannot send data) until the key is added.
 */
router.post('/gateways', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (typeof b.serial !== 'string' || !SERIAL.test(b.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3–64 letters, digits, dot, dash or underscore' });
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 100) errors.push({ field: 'name', message: 'name is required (max 100 characters)' });
  if (typeof b.farm_id !== 'string' || !b.farm_id) errors.push({ field: 'farm_id', message: 'farm_id is required' });
  let publicKey: string | null = null;
  if (b.public_key !== undefined && b.public_key !== null && b.public_key !== '') {
    publicKey = normalizePublicKey(b.public_key);
    if (!publicKey) errors.push({ field: 'public_key', message: 'public_key must be a base64 Ed25519 public key (32 bytes)' });
  }
  const firmware = optionalText(b, 'firmware_version', 40, errors);
  const notes = optionalText(b, 'notes', 1000, errors);
  if (errors.length) { sendValidationError(res, errors); return; }

  const farm = await prisma.farm.findUnique({ where: { id: b.farm_id }, select: { id: true, archived_at: true } });
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  if (farm.archived_at) { sendError(res, 'Farm is archived', 409); return; }

  try {
    const g = await prisma.iotGateway.create({
      data: {
        serial: b.serial.trim(),
        name: b.name.trim(),
        farm_id: farm.id,
        public_key: publicKey,
        status: publicKey ? 'active' : 'pending',
        firmware_version: firmware ?? null,
        notes: notes ?? null,
        created_by: req.user!.id,
      },
      include: gatewayInclude,
    });
    sendCreated(res, presentGateway(g, undefined, true), 'Gateway registered');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'A gateway with this serial already exists', 409); return; }
    throw error;
  }
}));

/**
 * PATCH /api/iot/gateways/:id  { name?, notes?, firmware_version?, public_key? }
 * Adding a key to a pending gateway activates it. Replacing the key of an
 * active gateway rotates it: the old key stops working on the next request.
 */
router.patch('/gateways/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const g = await prisma.iotGateway.findUnique({ where: { id: req.params.id } });
  if (!g) { sendNotFound(res, 'Gateway not found'); return; }
  if (g.status === 'revoked') { sendError(res, 'A revoked gateway cannot be changed; register a new one', 409); return; }
  const b = req.body ?? {};
  const errors: Errors = [];
  const data: Prisma.IotGatewayUpdateInput = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 100) errors.push({ field: 'name', message: 'name must be 1–100 characters' });
    else data.name = b.name.trim();
  }
  const notes = optionalText(b, 'notes', 1000, errors);
  if (notes !== undefined) data.notes = notes;
  const firmware = optionalText(b, 'firmware_version', 40, errors);
  if (firmware !== undefined) data.firmware_version = firmware;
  if (b.public_key !== undefined) {
    const key = normalizePublicKey(b.public_key);
    if (!key) errors.push({ field: 'public_key', message: 'public_key must be a base64 Ed25519 public key (32 bytes)' });
    else { data.public_key = key; data.status = 'active'; }
  }
  if (errors.length) { sendValidationError(res, errors); return; }
  const updated = await prisma.iotGateway.update({ where: { id: g.id }, data, include: gatewayInclude });
  const [presented] = await withGatewayState([updated], true);
  sendSuccess(res, presented, 'Gateway updated');
}));

/**
 * POST /api/iot/gateways/:id/revoke  { reason }
 * The engine refuses the gateway's next request. Stored readings are kept.
 */
router.post('/gateways/:id/revoke', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 500) { sendValidationError(res, [{ field: 'reason', message: 'reason is required (max 500 characters)' }]); return; }
  const g = await prisma.iotGateway.findUnique({ where: { id: req.params.id } });
  if (!g) { sendNotFound(res, 'Gateway not found'); return; }
  if (g.status === 'revoked') { sendError(res, 'Gateway is already revoked', 409); return; }
  const updated = await prisma.iotGateway.update({
    where: { id: g.id },
    data: { status: 'revoked', revoked_at: new Date(), revoked_by: req.user!.id, revoked_reason: reason },
    include: gatewayInclude,
  });
  sendSuccess(res, presentGateway(updated, undefined, true), 'Gateway revoked');
}));

// ── Devices ─────────────────────────────────────────────────────────────────

/** GET /api/iot/devices?farm_id=&gateway_id=&status= */
router.get('/devices', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.IotDeviceWhereInput = {};
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.gateway_id) where.gateway_id = String(req.query.gateway_id);
  if (req.query.status && ['commissioning', 'active', 'revoked'].includes(String(req.query.status))) where.status = req.query.status as any;
  const scope = await farmWhere(req);
  if (scope) where.farm = scope;
  const rows = await prisma.iotDevice.findMany({ where, include: deviceInclude, orderBy: { created_at: 'desc' }, take: 1000 });
  sendSuccess(res, await withDeviceState(rows, req.user!.role === 'admin'));
}));

/** GET /api/iot/devices/:id */
router.get('/devices/:id', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, include: deviceInclude });
  if (!d || !(await accessibleFarm(req, d.farm_id))) { sendNotFound(res, 'Device not found'); return; }
  const [presented] = await withDeviceState([d], req.user!.role === 'admin');
  sendSuccess(res, presented);
}));

/**
 * POST /api/iot/devices
 * { serial, name, gateway_id, device_type?, mesh_node_id?, report_interval_seconds?,
 *   low_battery_mv?, zone_label?, latitude?, longitude? }
 * The device belongs to its gateway's farm and starts in "commissioning".
 */
router.post('/devices', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (typeof b.serial !== 'string' || !SERIAL.test(b.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3–64 letters, digits, dot, dash or underscore' });
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 100) errors.push({ field: 'name', message: 'name is required (max 100 characters)' });
  if (typeof b.gateway_id !== 'string' || !b.gateway_id) errors.push({ field: 'gateway_id', message: 'gateway_id is required' });
  if (b.device_type !== undefined && !DEVICE_TYPES.includes(b.device_type)) errors.push({ field: 'device_type', message: `device_type must be one of ${DEVICE_TYPES.join(', ')}` });
  if (b.mesh_node_id !== undefined && b.mesh_node_id !== null && (typeof b.mesh_node_id !== 'string' || !MESH_NODE.test(b.mesh_node_id))) {
    errors.push({ field: 'mesh_node_id', message: 'mesh_node_id must be the node id the gateway hears, e.g. !a1b2c3d4' });
  }
  const interval = optionalInt(b, 'report_interval_seconds', 60, 86400, errors);
  const lowBattery = optionalInt(b, 'low_battery_mv', 0, 20000, errors, true);
  const zone = optionalText(b, 'zone_label', 100, errors);
  const lat = optionalCoord(b, 'latitude', 90, errors);
  const lng = optionalCoord(b, 'longitude', 180, errors);
  if (errors.length) { sendValidationError(res, errors); return; }

  const gateway = await prisma.iotGateway.findUnique({ where: { id: b.gateway_id } });
  if (!gateway) { sendNotFound(res, 'Gateway not found'); return; }
  if (gateway.status === 'revoked') { sendError(res, 'Gateway is revoked', 409); return; }

  try {
    const d = await prisma.iotDevice.create({
      data: {
        serial: b.serial.trim(),
        name: b.name.trim(),
        device_type: b.device_type ?? 'soil_station',
        farm_id: gateway.farm_id,
        gateway_id: gateway.id,
        mesh_node_id: b.mesh_node_id ?? null,
        ...(interval !== undefined ? { report_interval_seconds: interval as number } : {}),
        ...(lowBattery !== undefined ? { low_battery_mv: lowBattery } : {}),
        zone_label: zone ?? null,
        latitude: lat ?? null,
        longitude: lng ?? null,
        created_by: req.user!.id,
      },
      include: deviceInclude,
    });
    sendCreated(res, presentDevice(d, undefined, [], true), 'Device registered for commissioning');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'A device with this serial already exists', 409); return; }
    if (isUniqueViolation(error, 'mesh_node_id')) { sendError(res, 'This gateway already has a device with that mesh node id', 409); return; }
    throw error;
  }
}));

/** PATCH /api/iot/devices/:id  { name?, zone_label?, latitude?, longitude?, report_interval_seconds?, low_battery_mv?, mesh_node_id? } */
router.patch('/devices/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id } });
  if (!d) { sendNotFound(res, 'Device not found'); return; }
  if (d.status === 'revoked') { sendError(res, 'A revoked device cannot be changed; register its replacement', 409); return; }
  const b = req.body ?? {};
  const errors: Errors = [];
  const data: Prisma.IotDeviceUpdateInput = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 100) errors.push({ field: 'name', message: 'name must be 1–100 characters' });
    else data.name = b.name.trim();
  }
  if (b.mesh_node_id !== undefined) {
    if (b.mesh_node_id !== null && (typeof b.mesh_node_id !== 'string' || !MESH_NODE.test(b.mesh_node_id))) errors.push({ field: 'mesh_node_id', message: 'mesh_node_id must be the node id the gateway hears, e.g. !a1b2c3d4' });
    else data.mesh_node_id = b.mesh_node_id;
  }
  const zone = optionalText(b, 'zone_label', 100, errors);
  if (zone !== undefined) data.zone_label = zone;
  const interval = optionalInt(b, 'report_interval_seconds', 60, 86400, errors);
  if (interval !== undefined && interval !== null) data.report_interval_seconds = interval;
  const lowBattery = optionalInt(b, 'low_battery_mv', 0, 20000, errors, true);
  if (lowBattery !== undefined) data.low_battery_mv = lowBattery;
  const lat = optionalCoord(b, 'latitude', 90, errors);
  if (lat !== undefined) data.latitude = lat;
  const lng = optionalCoord(b, 'longitude', 180, errors);
  if (lng !== undefined) data.longitude = lng;
  if (errors.length) { sendValidationError(res, errors); return; }
  try {
    const updated = await prisma.iotDevice.update({ where: { id: d.id }, data, include: deviceInclude });
    const [presented] = await withDeviceState([updated], true);
    sendSuccess(res, presented, 'Device updated');
  } catch (error) {
    if (isUniqueViolation(error, 'mesh_node_id')) { sendError(res, 'This gateway already has a device with that mesh node id', 409); return; }
    throw error;
  }
}));

/**
 * POST /api/iot/devices/:id/activate  { calibration_waived_reason? }
 * Accept the installation. Only after the engine has received at least one
 * signed reading from the device (its commissioning sample), and only when the
 * device has at least one calibration or the admin states why none is needed.
 * From then on its readings count and it raises offline/battery alerts.
 */
router.post('/devices/:id/activate', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const waiver = optionalText(req.body ?? {}, 'calibration_waived_reason', 500, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, include: deviceInclude });
  if (!d) { sendNotFound(res, 'Device not found'); return; }
  if (d.status !== 'commissioning') { sendError(res, `Device is ${d.status}, not commissioning`, 409); return; }
  const calibrations = await prisma.iotCalibration.count({ where: { device_id: d.id } });
  if (!calibrations && !waiver) {
    sendError(res, 'This device has no calibration. Record a calibration first, or give calibration_waived_reason (for example: factory-calibrated sensor).', 409);
    return;
  }
  const state = (await deviceStates([d.id])).get(d.id);
  if (!state?.last_received_at) {
    sendError(res, 'No reading has been received from this device yet. Power it on and wait for its first upload before accepting the installation.', 409);
    return;
  }
  const updated = await prisma.iotDevice.update({
    where: { id: d.id },
    data: { status: 'active', activated_at: new Date(), activated_by: req.user!.id, ...(waiver ? { calibration_waived_reason: waiver } : {}) },
    include: deviceInclude,
  });
  const [presented] = await withDeviceState([updated], true);
  sendSuccess(res, presented, 'Device activated');
}));

/**
 * POST /api/iot/devices/:id/replace  { serial, mesh_node_id?, name?, reason }
 * Swap broken hardware in one transaction: the old device is revoked, a new one
 * is registered in commissioning with the same gateway, zone, position, type,
 * interval and battery threshold (replaces_device_id = old id), and a
 * "replacement" maintenance entry is logged. Calibrations are per device: the
 * new hardware needs its own (or a waiver) before activation.
 */
router.post('/devices/:id/replace', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (typeof b.serial !== 'string' || !SERIAL.test(b.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3–64 letters, digits, dot, dash or underscore' });
  if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 100)) errors.push({ field: 'name', message: 'name must be 1–100 characters' });
  if (b.mesh_node_id !== undefined && b.mesh_node_id !== null && (typeof b.mesh_node_id !== 'string' || !MESH_NODE.test(b.mesh_node_id))) {
    errors.push({ field: 'mesh_node_id', message: 'mesh_node_id must be the node id the gateway hears, e.g. !a1b2c3d4' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (!reason || reason.length > 500) errors.push({ field: 'reason', message: 'reason is required (max 500 characters)' });
  if (errors.length) { sendValidationError(res, errors); return; }

  const old = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, include: { gateway: { select: { status: true } } } });
  if (!old) { sendNotFound(res, 'Device not found'); return; }
  if (old.status === 'revoked') { sendError(res, 'Device is already revoked', 409); return; }
  if (old.gateway.status === 'revoked') { sendError(res, 'The device\'s gateway is revoked; register the new device behind an active gateway', 409); return; }
  const serial = b.serial.trim();
  const now = new Date();

  try {
    const result = await prisma.$transaction(async (tx) => {
      const revoked = await tx.iotDevice.update({
        where: { id: old.id },
        data: { status: 'revoked', revoked_at: now, revoked_by: req.user!.id, revoked_reason: `Replaced by ${serial}: ${reason}`.slice(0, 1000) },
        include: deviceInclude,
      });
      const created = await tx.iotDevice.create({
        data: {
          serial,
          name: typeof b.name === 'string' ? b.name.trim() : old.name,
          device_type: old.device_type,
          farm_id: old.farm_id,
          gateway_id: old.gateway_id,
          mesh_node_id: b.mesh_node_id ?? null,
          report_interval_seconds: old.report_interval_seconds,
          low_battery_mv: old.low_battery_mv,
          zone_label: old.zone_label,
          latitude: old.latitude,
          longitude: old.longitude,
          replaces_device_id: old.id,
          created_by: req.user!.id,
        },
        include: deviceInclude,
      });
      const maintenance = await tx.iotMaintenance.create({
        data: {
          farm_id: old.farm_id,
          device_id: old.id,
          gateway_id: old.gateway_id,
          type: 'replacement',
          finding: reason,
          action_taken: `Replaced by ${serial} (device ${created.id})`,
          performed_at: now,
          performed_by: req.user!.id,
        },
      });
      return { revoked, created, maintenance };
    });
    sendCreated(res, {
      old_device: presentDevice(result.revoked, undefined, [], true),
      device: presentDevice(result.created, undefined, [], true),
      maintenance: result.maintenance,
    }, 'Device replaced; the new device is in commissioning');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'A device with this serial already exists', 409); return; }
    if (isUniqueViolation(error, 'mesh_node_id')) { sendError(res, 'This gateway already has a device with that mesh node id', 409); return; }
    throw error;
  }
}));

// ── Calibration ─────────────────────────────────────────────────────────────

/** GET /api/iot/devices/:id/calibrations — every version, newest first. */
router.get('/devices/:id/calibrations', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true } });
  if (!d || !(await accessibleFarm(req, d.farm_id))) { sendNotFound(res, 'Device not found'); return; }
  const where: Prisma.IotCalibrationWhereInput = { device_id: d.id };
  if (req.query.metric) where.metric = String(req.query.metric);
  const rows = await prisma.iotCalibration.findMany({ where, orderBy: [{ created_at: 'desc' }, { version: 'desc' }], take: 500 });
  sendSuccess(res, rows.map(presentCalibration));
}));

const PROBE = /^[A-Za-z0-9._-]{0,32}$/;

/**
 * Turn the three accepted input styles into gain/offset:
 *  - gain (+ offset, default 0)
 *  - reference_value + raw_at_reference: single-point offset, gain 1
 *  - points: [{reference, raw}, {reference, raw}]: two-point linear fit
 */
export function calibrationFromBody(b: any, errors: Errors): {
  gain: number; offset: number; reference_value: number | null; raw_at_reference: number | null; points: { reference: number; raw: number }[] | null;
} | null {
  const hasGain = b.gain !== undefined || b.offset !== undefined;
  const hasSingle = b.reference_value !== undefined || b.raw_at_reference !== undefined;
  const hasPoints = b.points !== undefined;
  const styles = [hasGain, hasSingle, hasPoints].filter(Boolean).length;
  if (styles !== 1) {
    errors.push({ field: 'gain', message: 'give exactly one of: gain (+ offset), reference_value + raw_at_reference, or points (two reference/raw pairs)' });
    return null;
  }
  if (hasGain) {
    const gain = optionalDecimal(b, 'gain', errors);
    const offset = optionalDecimal(b, 'offset', errors);
    if (gain === undefined && b.gain === undefined) errors.push({ field: 'gain', message: 'gain is required with offset' });
    if (gain === 0) errors.push({ field: 'gain', message: 'gain cannot be 0' });
    if (errors.length) return null;
    return { gain: gain as number, offset: (offset as number | undefined) ?? 0, reference_value: null, raw_at_reference: null, points: null };
  }
  if (hasSingle) {
    const ref = optionalDecimal(b, 'reference_value', errors);
    const raw = optionalDecimal(b, 'raw_at_reference', errors);
    if (b.reference_value === undefined) errors.push({ field: 'reference_value', message: 'reference_value is required with raw_at_reference' });
    if (b.raw_at_reference === undefined) errors.push({ field: 'raw_at_reference', message: 'raw_at_reference is required with reference_value' });
    if (errors.length) return null;
    const offset = roundDecimal((ref as number) - (raw as number));
    if (!fitsDecimal(offset)) { errors.push({ field: 'reference_value', message: 'resulting offset is out of range' }); return null; }
    return { gain: 1, offset, reference_value: ref as number, raw_at_reference: raw as number, points: null };
  }
  if (!Array.isArray(b.points) || b.points.length !== 2) {
    errors.push({ field: 'points', message: 'points must be two {reference, raw} pairs' });
    return null;
  }
  const pts: { reference: number; raw: number }[] = [];
  b.points.forEach((p: any, i: number) => {
    const e: Errors = [];
    const reference = optionalDecimal(p ?? {}, 'reference', e);
    const raw = optionalDecimal(p ?? {}, 'raw', e);
    if (e.length || reference === undefined || raw === undefined) errors.push({ field: `points[${i}]`, message: 'each point needs numeric reference and raw values' });
    else pts.push({ reference: reference as number, raw: raw as number });
  });
  if (errors.length) return null;
  if (pts[0].raw === pts[1].raw) {
    errors.push({ field: 'points', message: 'the two points must have different raw values' });
    return null;
  }
  const gainExact = (pts[1].reference - pts[0].reference) / (pts[1].raw - pts[0].raw);
  const gain = roundDecimal(gainExact);
  const offset = roundDecimal(pts[0].reference - gainExact * pts[0].raw);
  if (gain === 0 || !fitsDecimal(gain) || !fitsDecimal(offset)) {
    errors.push({ field: 'points', message: 'these points give a gain/offset out of range (gain must not be 0)' });
    return null;
  }
  return { gain, offset, reference_value: null, raw_at_reference: null, points: pts };
}

/**
 * POST /api/iot/devices/:id/calibrations
 * { metric, probe?, reference_method, (gain, offset?) | (reference_value, raw_at_reference) | points: [{reference, raw} x2],
 *   valid_from?, expires_at?, notes? }
 * Records the next version for (device, probe, metric) and asks the engine to
 * recalibrate matching readings (job telemetry.recalibrate). Raw values are
 * never changed; the engine recomputes calibrated values beside them.
 */
router.post('/devices/:id/calibrations', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (typeof b.metric !== 'string' || !METRICS.includes(b.metric)) errors.push({ field: 'metric', message: `metric must be one of ${METRICS.join(', ')}` });
  else if (HEALTH_METRICS.includes(b.metric)) errors.push({ field: 'metric', message: `${b.metric} is a device-health metric and is not calibrated` });
  if (b.probe !== undefined && b.probe !== null && (typeof b.probe !== 'string' || !PROBE.test(b.probe.trim()))) {
    errors.push({ field: 'probe', message: 'probe must be up to 32 letters, digits, dot, dash or underscore ("" = every probe)' });
  }
  if (typeof b.reference_method !== 'string' || !b.reference_method.trim() || b.reference_method.trim().length > 60) {
    errors.push({ field: 'reference_method', message: 'reference_method is required, e.g. gravimetric_sample, reference_probe, lab, buffer_solution, factory (max 60 characters)' });
  }
  const validFrom = optionalDate(b, 'valid_from', errors);
  const expiresAt = optionalDate(b, 'expires_at', errors, true);
  const notes = optionalText(b, 'notes', 2000, errors);
  const cal = calibrationFromBody(b, errors);
  const from = (validFrom as Date | undefined) ?? new Date();
  if (expiresAt && expiresAt <= from) errors.push({ field: 'expires_at', message: 'expires_at must be after valid_from' });
  if (errors.length || !cal) { sendValidationError(res, errors); return; }

  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true, status: true } });
  if (!d) { sendNotFound(res, 'Device not found'); return; }
  if (d.status === 'revoked') { sendError(res, 'A revoked device cannot be calibrated', 409); return; }

  const probe = typeof b.probe === 'string' ? b.probe.trim() : '';
  const pointNote = cal.points
    ? `Two-point: raw ${cal.points[0].raw} → ${cal.points[0].reference}; raw ${cal.points[1].raw} → ${cal.points[1].reference}`
    : null;
  try {
    const { calibration, queued } = await prisma.$transaction(async (tx) => {
      const last = await tx.iotCalibration.aggregate({ where: { device_id: d.id, probe, metric: b.metric }, _max: { version: true } });
      const calibration = await tx.iotCalibration.create({
        data: {
          device_id: d.id,
          probe,
          metric: b.metric,
          version: (last._max.version ?? 0) + 1,
          gain: cal.gain,
          offset: cal.offset,
          reference_method: b.reference_method.trim(),
          reference_value: cal.reference_value,
          raw_at_reference: cal.raw_at_reference,
          valid_from: from,
          expires_at: expiresAt ?? null,
          notes: [notes, pointNote].filter(Boolean).join('\n') || null,
          calibrated_by: req.user!.id,
        },
      });
      const queued = await enqueueEngineJob(tx, {
        queue: 'telemetry',
        job_type: 'telemetry.recalibrate',
        idempotency_key: `recalibrate:${calibration.id}`,
        farm_id: d.farm_id,
        // probe '' applies to every probe of the device: recalibrate all of them (null)
        payload: { device_id: d.id, metric: b.metric, probe: probe || null },
      });
      return { calibration, queued };
    });
    sendCreated(res, { ...presentCalibration(calibration), recalibration_queued: queued }, `Calibration v${calibration.version} recorded`);
  } catch (error) {
    if (isUniqueViolation(error)) { sendError(res, 'Another calibration was recorded at the same moment; try again', 409); return; }
    throw error;
  }
}));

/** POST /api/iot/devices/:id/revoke  { reason } */
router.post('/devices/:id/revoke', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 500) { sendValidationError(res, [{ field: 'reason', message: 'reason is required (max 500 characters)' }]); return; }
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id } });
  if (!d) { sendNotFound(res, 'Device not found'); return; }
  if (d.status === 'revoked') { sendError(res, 'Device is already revoked', 409); return; }
  const updated = await prisma.iotDevice.update({
    where: { id: d.id },
    data: { status: 'revoked', revoked_at: new Date(), revoked_by: req.user!.id, revoked_reason: reason },
    include: deviceInclude,
  });
  sendSuccess(res, presentDevice(updated, undefined, [], true), 'Device revoked');
}));

/**
 * GET /api/iot/devices/:id/readings?metric=soil_vwc&from=ISO&to=ISO&bucket=raw|15m|1h|1d
 * Defaults: last 24 h, bucket 1h. Raw is limited to 7 days, buckets to 92 days.
 * Empty buckets are omitted: a gap in data is shown as a gap, never as zero.
 */
router.get('/devices/:id/readings', authenticate, readers, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true, report_interval_seconds: true } });
  if (!d || !(await accessibleFarm(req, d.farm_id))) { sendNotFound(res, 'Device not found'); return; }

  const errors: Errors = [];
  const metric = String(req.query.metric ?? '');
  if (!METRICS.includes(metric)) errors.push({ field: 'metric', message: `metric must be one of ${METRICS.join(', ')}` });
  const bucket = String(req.query.bucket ?? '1h') as Bucket;
  if (!['raw', '15m', '1h', '1d'].includes(bucket)) errors.push({ field: 'bucket', message: 'bucket must be raw, 15m, 1h or 1d' });
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 24 * 3600 * 1000);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime()) || from >= to) errors.push({ field: 'from', message: 'from and to must be ISO dates with from before to' });
  const maxDays = bucket === 'raw' ? 7 : 92;
  if (!errors.length && to.getTime() - from.getTime() > maxDays * 24 * 3600 * 1000) errors.push({ field: 'from', message: `at most ${maxDays} days for bucket ${bucket}` });
  if (errors.length) { sendValidationError(res, errors); return; }

  const points = await readingSeries(d.id, metric, from, to, bucket);
  sendSuccess(res, {
    device_id: d.id,
    metric,
    bucket,
    from: from.toISOString(),
    to: to.toISOString(),
    report_interval_seconds: d.report_interval_seconds,
    points,
  });
}));

export default router;
