/**
 * Read-only access to data owned by the data engine (pwallet-engine).
 *
 * The engine owns the "telemetry" and "processing" schemas in the same
 * PostgreSQL database; dash-api never writes readings or device state. Callers
 * must check farm access first: these helpers take already-authorized ids.
 *
 * If the engine has not been deployed/migrated yet the tables do not exist;
 * reads then return "no data" instead of failing, so the registry still works.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import logger from '../config/logger';

export type Freshness = 'NO_DATA' | 'FRESH' | 'DELAYED' | 'STALE' | 'OFFLINE';

export interface DeviceState {
  device_id: string;
  last_observed_at: Date | null;
  last_received_at: Date | null;
  last_sequence: number | null;
  freshness: Freshness;
  freshness_changed_at: Date | null;
  battery_mv: string | null;
  battery_pct: string | null;
  rssi_dbm: string | null;
  snr_db: string | null;
  health_observed_at: Date | null;
  battery_state: 'UNKNOWN' | 'OK' | 'LOW';
  /** Over readings observed in the last 24 h (engine sequence-gap pass); null when unknown. */
  seq_expected_24h: number | null;
  seq_received_24h: number | null;
  /** Share of expected packets that never arrived (0–100, one decimal); null when unknown. */
  packet_loss_pct: number | null;
}

export interface GatewayState {
  gateway_id: string;
  last_batch_at: Date | null;
  last_firmware_version: string | null;
  health: Record<string, unknown> | null;
  status: 'NO_DATA' | 'ONLINE' | 'OFFLINE';
  status_changed_at: Date | null;
}

export type CalibrationStatus = 'pending' | 'applied' | 'missing' | 'expired' | 'not_required';

export interface LatestReading {
  device_id: string;
  metric: string;
  probe: string;
  /** Calibrated value when calibration_status = 'applied', else the raw value. */
  value: string;
  raw_value: string;
  calibration_status: CalibrationStatus;
  unit: string;
  observed_at: Date;
  received_at: Date;
  quality_flags: string[];
}

const UNCALIBRATED = ['pending', 'missing', 'expired'];

export type Bucket = 'raw' | '15m' | '1h' | '1d';
const BUCKET_INTERVAL: Record<Exclude<Bucket, 'raw'>, string> = { '15m': '15 minutes', '1h': '1 hour', '1d': '1 day' };

let warnedMissing = false;

/** True when a raw query failed because the engine's tables do not exist yet. */
export function isEngineSchemaMissing(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string }; message?: string };
  return e?.meta?.code === '42P01' || e?.code === '42P01' || /relation "(telemetry|processing)\.[a-z_]+" does not exist/.test(e?.message ?? '');
}

async function engineQuery<T>(query: Prisma.Sql, fallback: T): Promise<T> {
  try {
    return (await prisma.$queryRaw(query)) as T;
  } catch (error) {
    if (isEngineSchemaMissing(error)) {
      if (!warnedMissing) {
        logger.warn('Engine tables not found (pwallet-engine not migrated yet); telemetry reads return no data');
        warnedMissing = true;
      }
      return fallback;
    }
    throw error;
  }
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Packet loss from the engine's sequence-gap counters; null when not evaluated or too few readings. */
export function packetLossPct(expected: number | null, received: number | null): number | null {
  if (expected === null || received === null || expected <= 0) return null;
  const lost = Math.max(0, expected - received);
  return Math.round((lost / expected) * 1000) / 10;
}

/** The value to show: calibrated when the engine applied a calibration, else raw. */
const shownValue = (r: { raw_value: unknown; calibrated_value: unknown; calibration_status: string }) =>
  String(r.calibration_status === 'applied' && r.calibrated_value !== null ? r.calibrated_value : r.raw_value);

/**
 * Enqueue an engine job (processing.job) inside the caller's transaction.
 * Idempotent on idempotency_key. Runs under a savepoint so that, when the
 * engine is not deployed (processing schema missing), the caller's own writes
 * still commit; returns false in that case.
 */
export async function enqueueEngineJob(
  tx: Prisma.TransactionClient,
  job: { queue: string; job_type: string; idempotency_key: string; farm_id?: string | null; payload: Record<string, unknown> }
): Promise<boolean> {
  await tx.$executeRawUnsafe('SAVEPOINT enqueue_engine_job');
  try {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO processing.job (queue, job_type, idempotency_key, farm_id, payload_json)
      VALUES (${job.queue}, ${job.job_type}, ${job.idempotency_key}, ${job.farm_id ?? null}, ${JSON.stringify(job.payload)}::jsonb)
      ON CONFLICT (idempotency_key) DO NOTHING`);
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT enqueue_engine_job');
    return true;
  } catch (error) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT enqueue_engine_job');
    if (isEngineSchemaMissing(error)) {
      logger.warn(`Engine job ${job.job_type} (${job.idempotency_key}) not queued: pwallet-engine tables not found`);
      return false;
    }
    throw error;
  }
}

export async function deviceStates(deviceIds: string[]): Promise<Map<string, DeviceState>> {
  if (!deviceIds.length) return new Map();
  const rows = await engineQuery<any[]>(
    Prisma.sql`SELECT device_id, last_observed_at, last_received_at, last_sequence, freshness, freshness_changed_at,
                      battery_mv, battery_pct, rssi_dbm, snr_db, health_observed_at, battery_state,
                      seq_expected_24h, seq_received_24h
                 FROM telemetry.device_state WHERE device_id = ANY(${deviceIds})`,
    []
  );
  return new Map(
    rows.map((r) => [
      r.device_id,
      {
        ...r,
        last_sequence: r.last_sequence === null ? null : Number(r.last_sequence),
        battery_mv: str(r.battery_mv),
        battery_pct: str(r.battery_pct),
        rssi_dbm: str(r.rssi_dbm),
        snr_db: str(r.snr_db),
        seq_expected_24h: num(r.seq_expected_24h),
        seq_received_24h: num(r.seq_received_24h),
        packet_loss_pct: packetLossPct(num(r.seq_expected_24h), num(r.seq_received_24h)),
      } as DeviceState,
    ])
  );
}

export async function gatewayStates(gatewayIds: string[]): Promise<Map<string, GatewayState>> {
  if (!gatewayIds.length) return new Map();
  const rows = await engineQuery<any[]>(
    Prisma.sql`SELECT gateway_id, last_batch_at, last_firmware_version, health_json, status, status_changed_at
                 FROM telemetry.gateway_state WHERE gateway_id = ANY(${gatewayIds})`,
    []
  );
  return new Map(
    rows.map((r) => [
      r.gateway_id,
      {
        gateway_id: r.gateway_id,
        last_batch_at: r.last_batch_at,
        last_firmware_version: r.last_firmware_version,
        health: r.health_json ?? null,
        status: r.status,
        status_changed_at: r.status_changed_at,
      },
    ])
  );
}

/** Newest accepted reading per device/probe/metric. */
export async function latestReadings(deviceIds: string[]): Promise<LatestReading[]> {
  if (!deviceIds.length) return [];
  const rows = await engineQuery<any[]>(
    Prisma.sql`SELECT DISTINCT ON (device_id, probe, metric)
                      device_id, metric, probe, raw_value, calibrated_value, calibration_status,
                      unit, observed_at, received_at, quality_flags
                 FROM telemetry.reading
                WHERE device_id = ANY(${deviceIds})
                ORDER BY device_id, probe, metric, observed_at DESC`,
    []
  );
  return rows.map((r) => ({
    device_id: r.device_id,
    metric: r.metric,
    probe: r.probe,
    value: shownValue(r),
    raw_value: String(r.raw_value),
    calibration_status: r.calibration_status,
    unit: r.unit,
    observed_at: r.observed_at,
    received_at: r.received_at,
    quality_flags: r.quality_flags ?? [],
  }));
}

export interface SeriesPoint {
  t: Date;
  probe: string;
  /** raw bucket: calibrated value when applied, else raw */
  value?: string;
  raw_value?: string;
  calibration_status?: CalibrationStatus;
  min?: string;
  avg?: string;
  max?: string;
  count?: number;
  /** readings in the bucket whose value is not calibrated (pending, missing or expired) */
  uncalibrated_count?: number;
  quality_flags?: string[];
}

/**
 * Readings for one device and metric. "raw" returns each reading; other
 * buckets return min/avg/max/count per time bucket. A bucket with no readings
 * is simply absent: gaps stay gaps and are never filled with zeros.
 */
export async function readingSeries(
  deviceId: string,
  metric: string,
  from: Date,
  to: Date,
  bucket: Bucket,
  limit = 5000
): Promise<SeriesPoint[]> {
  if (bucket === 'raw') {
    const rows = await engineQuery<any[]>(
      Prisma.sql`SELECT observed_at AS t, probe, raw_value, calibrated_value, calibration_status, quality_flags
                   FROM telemetry.reading
                  WHERE device_id = ${deviceId} AND metric = ${metric}
                    AND observed_at >= ${from} AND observed_at < ${to}
                  ORDER BY observed_at
                  LIMIT ${limit}`,
      []
    );
    return rows.map((r) => ({
      t: r.t,
      probe: r.probe,
      value: shownValue(r),
      raw_value: String(r.raw_value),
      calibration_status: r.calibration_status,
      uncalibrated_count: UNCALIBRATED.includes(r.calibration_status) ? 1 : 0,
      quality_flags: r.quality_flags ?? [],
    }));
  }
  const interval = BUCKET_INTERVAL[bucket];
  const rows = await engineQuery<any[]>(
    Prisma.sql`WITH r AS (
                 SELECT observed_at, probe, calibration_status,
                        COALESCE(CASE WHEN calibration_status = 'applied' THEN calibrated_value END, raw_value) AS v
                   FROM telemetry.reading
                  WHERE device_id = ${deviceId} AND metric = ${metric}
                    AND observed_at >= ${from} AND observed_at < ${to})
               SELECT date_bin(${interval}::interval, observed_at, TIMESTAMPTZ '2000-01-01 00:00:00+00') AS t,
                      probe, min(v) AS min, avg(v) AS avg, max(v) AS max, count(*)::int AS count,
                      (count(*) FILTER (WHERE calibration_status IN ('pending', 'missing', 'expired')))::int AS uncalibrated_count
                 FROM r
                GROUP BY 1, 2
                ORDER BY 1, 2
                LIMIT ${limit}`,
    []
  );
  return rows.map((r) => ({
    t: r.t,
    probe: r.probe,
    min: String(r.min),
    avg: Number(r.avg).toFixed(4).replace(/\.?0+$/, ''),
    max: String(r.max),
    count: Number(r.count),
    uncalibrated_count: Number(r.uncalibrated_count),
  }));
}
