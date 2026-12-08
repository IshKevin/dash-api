/**
 * Shared helpers for the /api/iot routes: validation, farm access and
 * presentation. See ./index.ts for the access model.
 */
import crypto from 'crypto';
import { IotCalibration, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authorize } from '../../middleware/auth';
import { AuthenticatedRequest } from '../../types/auth';
import { canAccessFarmer, farmerScope } from '../../utils/agentScope';
import { DeviceState, GatewayState, LatestReading, deviceStates, gatewayStates, latestReadings } from '../../services/engineData';

export const readers = authorize('admin', 'agent', 'farmer');
export const admins = authorize('admin');

// ── Validation ──────────────────────────────────────────────────────────────

export type Errors = { field: string; message: string }[];

export const SERIAL = /^[A-Za-z0-9._-]{3,64}$/;
export const MESH_NODE = /^[!A-Za-z0-9_-]{1,32}$/;
export const DEVICE_TYPES = ['soil_station', 'weather_station', 'other'];
export const METRICS = [
  'soil_vwc', 'soil_temp', 'soil_ec', 'soil_ph', 'air_temp', 'air_humidity', 'rainfall',
  'solar_radiation', 'wind_speed', 'leaf_wetness', 'battery_mv', 'battery_pct', 'rssi_dbm', 'snr_db',
];
/** Device-health metrics: about the device, not the farm; never calibrated (engine marks them not_required). */
export const HEALTH_METRICS = ['battery_mv', 'battery_pct', 'rssi_dbm', 'snr_db'];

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

export function optionalText(body: any, field: string, max: number, errors: Errors): string | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null || body[field] === '') return null;
  if (typeof body[field] !== 'string' || body[field].trim().length > max) {
    errors.push({ field, message: `${field} must be text of at most ${max} characters` });
    return undefined;
  }
  return body[field].trim();
}

export function optionalInt(body: any, field: string, min: number, max: number, errors: Errors, nullable = false): number | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null && nullable) return null;
  const n = Number(body[field]);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push({ field, message: `${field} must be a whole number from ${min} to ${max}` });
    return undefined;
  }
  return n;
}

export function optionalCoord(body: any, field: string, limit: number, errors: Errors): number | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null) return null;
  const n = Number(body[field]);
  if (!Number.isFinite(n) || Math.abs(n) > limit) {
    errors.push({ field, message: `${field} must be a number between -${limit} and ${limit}` });
    return undefined;
  }
  return n;
}

export function isUniqueViolation(error: unknown, field?: string): boolean {
  const e = error as Prisma.PrismaClientKnownRequestError;
  if (e?.code !== 'P2002') return false;
  if (!field) return true;
  const target = (e.meta?.target as string[] | string | undefined) ?? [];
  return Array.isArray(target) ? target.includes(field) : String(target).includes(field);
}

export function requiredText(body: any, field: string, max: number, errors: Errors): string | undefined {
  if (typeof body[field] !== 'string' || !body[field].trim() || body[field].trim().length > max) {
    errors.push({ field, message: `${field} is required (max ${max} characters)` });
    return undefined;
  }
  return body[field].trim();
}

/** ISO date, or undefined when absent; null when explicitly null and nullable. */
export function optionalDate(body: any, field: string, errors: Errors, nullable = false): Date | null | undefined {
  if (body[field] === undefined) return undefined;
  if ((body[field] === null || body[field] === '') && nullable) return null;
  const d = typeof body[field] === 'string' || typeof body[field] === 'number' ? new Date(body[field]) : new Date(NaN);
  if (Number.isNaN(d.getTime())) {
    errors.push({ field, message: `${field} must be an ISO date` });
    return undefined;
  }
  return d;
}

/** Largest magnitude a numeric(14,6) column holds. */
const DECIMAL_LIMIT = 1e8;

/** A finite number that fits numeric(14,6), rounded to 6 decimals; undefined when absent. */
export function optionalDecimal(body: any, field: string, errors: Errors, nullable = false): number | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null && nullable) return null;
  const n = typeof body[field] === 'string' && body[field].trim() !== '' ? Number(body[field]) : typeof body[field] === 'number' ? body[field] : NaN;
  if (!Number.isFinite(n) || Math.abs(n) >= DECIMAL_LIMIT) {
    errors.push({ field, message: `${field} must be a number smaller than ${DECIMAL_LIMIT} in magnitude` });
    return undefined;
  }
  return roundDecimal(n);
}

export const roundDecimal = (n: number) => Math.round(n * 1e6) / 1e6;
export const fitsDecimal = (n: number) => Number.isFinite(n) && Math.abs(n) < DECIMAL_LIMIT;

/** Decimal columns are sent to clients as strings (no float rounding). */
export const decimalString = (v: Prisma.Decimal | null | undefined): string | null => (v === null || v === undefined ? null : v.toString());

// ── Access ──────────────────────────────────────────────────────────────────

/** The farm if the caller may see it, else null (answer 404). */
export async function accessibleFarm(req: AuthenticatedRequest, farmId: string) {
  const farm = await prisma.farm.findUnique({ where: { id: farmId }, select: { id: true, farmName: true, farmer_id: true, archived_at: true } });
  if (!farm) return null;
  return (await canAccessFarmer(req, farm.farmer_id)) ? farm : null;
}

/** Prisma filter on farms the caller may see (null = no limit, for admins). */
export async function farmWhere(req: AuthenticatedRequest): Promise<Prisma.FarmWhereInput | null> {
  const role = req.user!.role;
  if (role === 'admin') return null;
  if (role === 'farmer') return { farmer_id: req.user!.id };
  const scope = await farmerScope(req);
  return scope ? { farmer: scope } : null;
}

// ── Presentation ────────────────────────────────────────────────────────────

export type GatewayRow = Prisma.IotGatewayGetPayload<{ include: { farm: { select: { farmName: true } } } }>;
export type DeviceRow = Prisma.IotDeviceGetPayload<{ include: { gateway: { select: { name: true; serial: true } } } }>;
export type CalibrationRow = IotCalibration;

export function presentCalibration(c: CalibrationRow) {
  return {
    ...c,
    gain: decimalString(c.gain),
    offset: decimalString(c.offset),
    reference_value: decimalString(c.reference_value),
    raw_at_reference: decimalString(c.raw_at_reference),
  };
}

export function presentGateway(g: GatewayRow, state: GatewayState | undefined, isAdmin: boolean) {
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

export function presentDevice(
  d: DeviceRow,
  state: DeviceState | undefined,
  latest: LatestReading[] | undefined,
  isAdmin: boolean,
  calibrations: CalibrationRow[] = []
) {
  const { revoked_by, created_by, activated_by, gateway, ...rest } = d;
  return {
    ...rest,
    gateway_name: gateway?.name,
    gateway_serial: gateway?.serial,
    ...(isAdmin ? { revoked_by, created_by, activated_by } : {}),
    // NO_DATA until the engine has heard from the device. Never a zero reading.
    state: state ?? null,
    packet_loss_pct: state?.packet_loss_pct ?? null,
    latest: latest?.map(({ device_id, ...r }) => r) ?? [],
    // Latest calibration per (metric, probe); empty = readings stay uncalibrated.
    calibration: calibrations.map(presentCalibration),
  };
}

export const gatewayInclude = { farm: { select: { farmName: true } } } as const;
export const deviceInclude = { gateway: { select: { name: true, serial: true } } } as const;

export async function withGatewayState(rows: GatewayRow[], isAdmin: boolean) {
  const states = await gatewayStates(rows.map((g) => g.id));
  return rows.map((g) => presentGateway(g, states.get(g.id), isAdmin));
}

/** Latest calibration version per device/metric/probe. */
export async function latestCalibrations(deviceIds: string[]): Promise<Map<string, CalibrationRow[]>> {
  const byDevice = new Map<string, CalibrationRow[]>();
  if (!deviceIds.length) return byDevice;
  const rows = await prisma.iotCalibration.findMany({
    where: { device_id: { in: deviceIds } },
    orderBy: [{ device_id: 'asc' }, { metric: 'asc' }, { probe: 'asc' }, { version: 'desc' }],
    distinct: ['device_id', 'metric', 'probe'],
  });
  for (const c of rows) byDevice.set(c.device_id, [...(byDevice.get(c.device_id) ?? []), c]);
  return byDevice;
}

export async function withDeviceState(rows: DeviceRow[], isAdmin: boolean) {
  const ids = rows.map((d) => d.id);
  const [states, latest, calibrations] = await Promise.all([deviceStates(ids), latestReadings(ids), latestCalibrations(ids)]);
  const byDevice = new Map<string, LatestReading[]>();
  for (const r of latest) byDevice.set(r.device_id, [...(byDevice.get(r.device_id) ?? []), r]);
  return rows.map((d) => presentDevice(d, states.get(d.id), byDevice.get(d.id), isAdmin, calibrations.get(d.id)));
}

