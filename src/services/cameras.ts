/**
 * Camera state (offline/online from edge heartbeats and the offline job),
 * security-event notifications and camera/NVR presentation.
 */
import { Camera, Nvr, SecurityEvent, SecurityEventType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../config/environment';
import { notifyFarmOwnerAndAdmins } from './farmNotify';

export const PURPOSE_ZONES = ['entrance', 'store', 'perimeter', 'field', 'nursery', 'packhouse', 'office', 'other'];
export const PROTOCOLS = ['onvif', 'rtsp', 'vendor', 'other'];
export const RECORDING_MODES = ['continuous', 'motion', 'scheduled', 'snapshot', 'off'];
export const EVENT_TYPES: SecurityEventType[] = ['motion', 'person', 'vehicle', 'animal', 'tamper', 'offline', 'other'];
/** Zones where an offline camera is P1 (urgent). */
export const CRITICAL_ZONES = ['entrance', 'store'];

const kigali = (d: Date | null | undefined) =>
  d ? d.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', dateStyle: 'medium', timeStyle: 'short' }) : 'never';

type CamForNotify = Pick<Camera, 'id' | 'name' | 'serial' | 'farm_id' | 'purpose_zone' | 'last_seen_at'>;

async function farmOf(farmId: string) {
  return prisma.farm.findUnique({ where: { id: farmId }, select: { farmName: true, farmer_id: true } });
}

/** Mark an active camera offline (guarded: only one caller wins) and notify. */
export async function markCameraOffline(cam: CamForNotify, reason: string, now = new Date()): Promise<boolean> {
  const r = await prisma.camera.updateMany({ where: { id: cam.id, status: 'active' }, data: { status: 'offline', offline_since: now } });
  if (!r.count) return false;
  const farm = await farmOf(cam.farm_id);
  const p1 = CRITICAL_ZONES.includes(cam.purpose_zone);
  await notifyFarmOwnerAndAdmins(farm, {
    type: p1 ? 'error' : 'warning',
    entity: 'camera',
    related_id: cam.id,
    title: `${p1 ? 'P1' : 'P2'}: Camera offline — ${cam.name}`,
    message: `Camera ${cam.name} (${cam.serial}, ${cam.purpose_zone}) on ${farm?.farmName ?? 'the farm'} ${reason}. Last seen ${kigali(cam.last_seen_at)}. Check its power, cable and the farm gateway.`,
  }, { urgent: p1 });
  return true;
}

export async function markCameraOnline(cam: CamForNotify): Promise<boolean> {
  const r = await prisma.camera.updateMany({ where: { id: cam.id, status: 'offline' }, data: { status: 'active', offline_since: null } });
  if (!r.count) return false;
  const farm = await farmOf(cam.farm_id);
  await notifyFarmOwnerAndAdmins(farm, {
    type: 'success', entity: 'camera', related_id: cam.id,
    title: `Camera back online — ${cam.name}`,
    message: `Camera ${cam.name} (${cam.serial}) on ${farm?.farmName ?? 'the farm'} is reporting again.`,
  });
  return true;
}

/** Active cameras silent for CAMERA_OFFLINE_AFTER_S are marked offline. Returns how many. */
export async function checkOfflineCameras(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - env.CAMERA_OFFLINE_AFTER_S * 1000);
  const stale = await prisma.camera.findMany({
    where: {
      status: 'active',
      OR: [{ last_seen_at: { lt: cutoff } }, { last_seen_at: null, activated_at: { lt: cutoff } }],
    },
    take: 500,
  });
  let n = 0;
  for (const cam of stale) {
    if (await markCameraOffline(cam, `has sent no heartbeat for more than ${Math.round(env.CAMERA_OFFLINE_AFTER_S / 60)} minutes`, now)) n++;
  }
  return n;
}

/** Event types worth telling people about immediately (others wait for review in the list). */
const NOTIFY_TYPES: SecurityEventType[] = ['person', 'vehicle', 'tamper', 'offline'];

export async function notifySecurityEvent(ev: SecurityEvent, camera: { name: string; purpose_zone: string } | null): Promise<void> {
  if (!NOTIFY_TYPES.includes(ev.event_type)) return;
  const farm = await farmOf(ev.farm_id);
  const where = camera ? `camera ${camera.name} (${camera.purpose_zone})` : 'a camera';
  await notifyFarmOwnerAndAdmins(farm, {
    type: 'warning',
    entity: 'security_event',
    related_id: ev.id,
    title: `Suggested event to review: ${ev.event_type} at ${camera?.name ?? farm?.farmName ?? 'the farm'}`,
    message: `${where} on ${farm?.farmName ?? 'the farm'} detected possible ${ev.event_type} activity at ${kigali(ev.observed_at)}. This is an automatic detection, not a confirmed incident: please review the footage and confirm or dismiss it.`,
  });
}

// ── Presentation (write-only secrets never leave) ──────────────────────────

export function presentCamera(c: Camera & { farm?: { farmName: string }; gateway?: { name: string; serial: string } | null; nvr?: { name: string } | null }, isAdmin: boolean) {
  const { stream_url_encrypted, credentials_encrypted, farm, gateway, nvr, created_by, activated_by, revoked_by, ...rest } = c;
  return {
    ...rest,
    farm_name: farm?.farmName,
    gateway_name: gateway?.name ?? null,
    gateway_serial: gateway?.serial ?? null,
    nvr_name: nvr?.name ?? null,
    has_stream_url: Boolean(stream_url_encrypted),
    has_credentials: Boolean(credentials_encrypted),
    ...(isAdmin ? { created_by, activated_by, revoked_by } : {}),
  };
}

export function presentNvr(n: Nvr & { farm?: { farmName: string }; gateway?: { name: string; serial: string } | null; _count?: { cameras: number } }, isAdmin: boolean) {
  const { endpoint_encrypted, credentials_encrypted, farm, gateway, _count, created_by, revoked_by, ...rest } = n;
  return {
    ...rest,
    farm_name: farm?.farmName,
    gateway_name: gateway?.name ?? null,
    gateway_serial: gateway?.serial ?? null,
    camera_count: _count?.cameras ?? undefined,
    has_stream_url: Boolean(endpoint_encrypted),
    has_credentials: Boolean(credentials_encrypted),
    ...(isAdmin ? { created_by, revoked_by } : {}),
  };
}
