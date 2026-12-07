/**
 * Smart Farm IoT: gateway/device registry and telemetry reads.
 *
 * dash-api owns who may send data (this registry). The data engine
 * (pwallet-engine) receives gateway batches, stores readings and tracks
 * freshness; these routes read its tables after checking farm access.
 *
 * Writes (register, commission, revoke) are admin-only until a dedicated
 * engineer role exists. Reads follow farm access: admins all farms, farmers
 * their own, VBAs farms of farmers in their territory. A farm, gateway or
 * device the caller may not see answers 404, never 403, so ids cannot be probed.
 */
import { Router, Response } from 'express';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authenticate, authorize } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { AuthenticatedRequest } from '../types/auth';
import { canAccessFarmer, farmerScope } from '../utils/agentScope';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../utils/responses';
import {
  Bucket,
  DeviceState,
  GatewayState,
  LatestReading,
  deviceStates,
  gatewayStates,
  latestReadings,
  readingSeries,
} from '../services/engineData';

const router = Router();
const readers = authorize('admin', 'agent', 'farmer');
const admins = authorize('admin');

// ── Validation ──────────────────────────────────────────────────────────────

type Errors = { field: string; message: string }[];

const SERIAL = /^[A-Za-z0-9._-]{3,64}$/;
const MESH_NODE = /^[!A-Za-z0-9_-]{1,32}$/;
const DEVICE_TYPES = ['soil_station', 'weather_station', 'other'];
export const METRICS = [
  'soil_vwc', 'soil_temp', 'soil_ec', 'soil_ph', 'air_temp', 'air_humidity', 'rainfall',
  'solar_radiation', 'wind_speed', 'leaf_wetness', 'battery_mv', 'battery_pct', 'rssi_dbm', 'snr_db',
];

/** Ed25519 public keys are 32 bytes; dash-api stores them base64-encoded. */
export function normalizePublicKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^[A-Za-z0-9+/]{42,44}={0,2}$/.test(s)) return null;
  const bytes = Buffer.from(s, 'base64');
  return bytes.length === 32 ? bytes.toString('base64') : null;
}

/** Short fingerprint an engineer can compare with the gateway's display. */
export function keyFingerprint(publicKey: string | null): string | null {
  if (!publicKey) return null;
  const hex = crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16);
  return hex.match(/.{4}/g)!.join(':');
}

function optionalText(body: any, field: string, max: number, errors: Errors): string | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null || body[field] === '') return null;
  if (typeof body[field] !== 'string' || body[field].trim().length > max) {
    errors.push({ field, message: `${field} must be text of at most ${max} characters` });
    return undefined;
  }
  return body[field].trim();
}

function optionalInt(body: any, field: string, min: number, max: number, errors: Errors, nullable = false): number | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null && nullable) return null;
  const n = Number(body[field]);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push({ field, message: `${field} must be a whole number from ${min} to ${max}` });
    return undefined;
  }
  return n;
}

function optionalCoord(body: any, field: string, limit: number, errors: Errors): number | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null) return null;
  const n = Number(body[field]);
  if (!Number.isFinite(n) || Math.abs(n) > limit) {
    errors.push({ field, message: `${field} must be a number between -${limit} and ${limit}` });
    return undefined;
  }
  return n;
}

function isUniqueViolation(error: unknown, field?: string): boolean {
  const e = error as Prisma.PrismaClientKnownRequestError;
  if (e?.code !== 'P2002') return false;
  if (!field) return true;
  const target = (e.meta?.target as string[] | string | undefined) ?? [];
  return Array.isArray(target) ? target.includes(field) : String(target).includes(field);
}

// ── Access ──────────────────────────────────────────────────────────────────

/** The farm if the caller may see it, else null (answer 404). */
async function accessibleFarm(req: AuthenticatedRequest, farmId: string) {
  const farm = await prisma.farm.findUnique({ where: { id: farmId }, select: { id: true, farmName: true, farmer_id: true, archived_at: true } });
  if (!farm) return null;
  return (await canAccessFarmer(req, farm.farmer_id)) ? farm : null;
}

/** Prisma filter on farms the caller may see (null = no limit, for admins). */
async function farmWhere(req: AuthenticatedRequest): Promise<Prisma.FarmWhereInput | null> {
  const role = req.user!.role;
  if (role === 'admin') return null;
  if (role === 'farmer') return { farmer_id: req.user!.id };
  const scope = await farmerScope(req);
  return scope ? { farmer: scope } : null;
}

// ── Presentation ────────────────────────────────────────────────────────────

type GatewayRow = Prisma.IotGatewayGetPayload<{ include: { farm: { select: { farmName: true } } } }>;
type DeviceRow = Prisma.IotDeviceGetPayload<{ include: { gateway: { select: { name: true; serial: true } } } }>;

function presentGateway(g: GatewayRow, state: GatewayState | undefined, isAdmin: boolean) {
  const { public_key, revoked_by, created_by, farm, ...rest } = g;
  return {
    ...rest,
    farm_name: farm?.farmName,
    has_public_key: Boolean(public_key),
    public_key_fingerprint: keyFingerprint(public_key),
    ...(isAdmin ? { revoked_by, created_by } : {}),
    state: state ?? null,
  };
}

function presentDevice(d: DeviceRow, state: DeviceState | undefined, latest: LatestReading[] | undefined, isAdmin: boolean) {
  const { revoked_by, created_by, activated_by, gateway, ...rest } = d;
  return {
    ...rest,
    gateway_name: gateway?.name,
    gateway_serial: gateway?.serial,
    ...(isAdmin ? { revoked_by, created_by, activated_by } : {}),
    // NO_DATA until the engine has heard from the device. Never a zero reading.
    state: state ?? null,
    latest: latest?.map(({ device_id, ...r }) => r) ?? [],
  };
}

const gatewayInclude = { farm: { select: { farmName: true } } } as const;
const deviceInclude = { gateway: { select: { name: true, serial: true } } } as const;

async function withGatewayState(rows: GatewayRow[], isAdmin: boolean) {
  const states = await gatewayStates(rows.map((g) => g.id));
  return rows.map((g) => presentGateway(g, states.get(g.id), isAdmin));
}

async function withDeviceState(rows: DeviceRow[], isAdmin: boolean) {
  const ids = rows.map((d) => d.id);
  const [states, latest] = await Promise.all([deviceStates(ids), latestReadings(ids)]);
  const byDevice = new Map<string, LatestReading[]>();
  for (const r of latest) byDevice.set(r.device_id, [...(byDevice.get(r.device_id) ?? []), r]);
  return rows.map((d) => presentDevice(d, states.get(d.id), byDevice.get(d.id), isAdmin));
}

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
 * POST /api/iot/devices/:id/activate
 * Accept the installation. Only after the engine has received at least one
 * signed reading from the device (its commissioning sample). From then on its
 * readings count and it raises offline/battery alerts.
 */
router.post('/devices/:id/activate', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const d = await prisma.iotDevice.findUnique({ where: { id: req.params.id }, include: deviceInclude });
  if (!d) { sendNotFound(res, 'Device not found'); return; }
  if (d.status !== 'commissioning') { sendError(res, `Device is ${d.status}, not commissioning`, 409); return; }
  const state = (await deviceStates([d.id])).get(d.id);
  if (!state?.last_received_at) {
    sendError(res, 'No reading has been received from this device yet. Power it on and wait for its first upload before accepting the installation.', 409);
    return;
  }
  const updated = await prisma.iotDevice.update({
    where: { id: d.id },
    data: { status: 'active', activated_at: new Date(), activated_by: req.user!.id },
    include: deviceInclude,
  });
  const [presented] = await withDeviceState([updated], true);
  sendSuccess(res, presented, 'Device activated');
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
