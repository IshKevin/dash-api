/**
 * Turns events raised by the data engine (processing.outbox_event) into
 * in-app notifications for the farm owner and admins.
 *
 * Each event is handled in its own transaction: the notifications and the
 * "consumed" mark commit together, so an event is never notified twice or lost.
 * Rows are claimed with SKIP LOCKED, so running several API instances is safe.
 * P1 events (gateway offline) also go to admins by email/SMS when configured.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import logger from '../config/logger';
import { notifyAllAdminsUrgent } from '../utils/notificationService';
import { isEngineSchemaMissing } from '../services/engineData';

const CONSUMER = 'dash-api';
const MAX_ATTEMPTS = 10;

interface EngineEvent {
  id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  farm_id: string | null;
  priority: string;
  payload_json: Record<string, any>;
  occurred_at: Date;
}

type NotificationType = 'info' | 'success' | 'warning' | 'error';
interface Message {
  type: NotificationType;
  title: string;
  message: string;
  entity: 'iot_device' | 'iot_gateway';
}

const kigali = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Africa/Kigali', dateStyle: 'medium', timeStyle: 'short' }) : 'an unknown time';

/** The notification text for an engine event, or null for event types dash-api ignores. */
export function describeEvent(ev: EngineEvent, farmName: string): Message | null {
  const p = ev.payload_json ?? {};
  const label = p.name ? `${p.name} (${p.serial})` : p.serial ?? ev.aggregate_id;
  switch (ev.event_type) {
    case 'device.offline.v1':
      return {
        type: 'error', entity: 'iot_device',
        title: `Sensor offline: ${p.name ?? p.serial}`,
        message: `${label} on ${farmName} has sent no data since ${kigali(p.last_observed_at)}. Its readings show as offline, not as zero, until it reports again. Check its power and radio.`,
      };
    case 'telemetry.stale.v1':
      return {
        type: 'warning', entity: 'iot_device',
        title: `Sensor data delayed: ${p.name ?? p.serial}`,
        message: `${label} on ${farmName} last reported at ${kigali(p.last_observed_at)}. Recent readings are missing.`,
      };
    case 'device.recovered.v1':
      return {
        type: 'success', entity: 'iot_device',
        title: `Sensor reporting again: ${p.name ?? p.serial}`,
        message: `${label} on ${farmName} is sending data again.`,
      };
    case 'device.battery_low.v1':
      return {
        type: 'warning', entity: 'iot_device',
        title: `Low battery: ${p.name ?? p.serial}`,
        message: `${label} on ${farmName} reports ${p.battery_mv} mV (alert level ${p.low_battery_mv} mV). Plan a battery or solar check.`,
      };
    case 'gateway.offline.v1':
      return {
        type: 'error', entity: 'iot_gateway',
        title: `Gateway offline: ${p.name ?? p.serial}`,
        message: `Gateway ${label} on ${farmName} has not uploaded since ${kigali(p.last_batch_at)}. Sensor data is held on the gateway and will arrive when it reconnects. Check its power and internet.`,
      };
    case 'gateway.recovered.v1':
      return {
        type: 'success', entity: 'iot_gateway',
        title: `Gateway back online: ${p.name ?? p.serial}`,
        message: `Gateway ${label} on ${farmName} is uploading again.`,
      };
    default:
      return null;
  }
}

/** Handle at most one pending event. Returns false when none is left. */
async function consumeOne(): Promise<boolean> {
  let claimed: EngineEvent | undefined;
  let urgent: Message | null = null;
  try {
    const done = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<EngineEvent[]>(Prisma.sql`
        SELECT id::text, event_type, aggregate_type, aggregate_id, farm_id, priority, payload_json, occurred_at
          FROM processing.outbox_event
         WHERE consumed_at IS NULL AND attempts < ${MAX_ATTEMPTS}
         ORDER BY occurred_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED`);
      claimed = rows[0];
      if (!claimed) return false;

      const farm = claimed.farm_id
        ? await tx.farm.findUnique({ where: { id: claimed.farm_id }, select: { farmName: true, farmer_id: true } })
        : null;
      const msg = describeEvent(claimed, farm?.farmName ?? 'the farm');
      let consumer = CONSUMER;
      if (!msg) {
        consumer = `${CONSUMER}:ignored`;
      } else {
        const recipients = new Set<string>();
        if (farm) recipients.add(farm.farmer_id);
        if (claimed.priority === 'P1') {
          urgent = msg; // admins are told after commit, by email/SMS as well
        } else {
          const adminUsers = await tx.user.findMany({ where: { role: 'admin', status: 'active' }, select: { id: true } });
          adminUsers.forEach((a) => recipients.add(a.id));
        }
        for (const recipient_id of recipients) {
          await tx.notification.create({
            data: {
              recipient_id,
              type: msg.type,
              title: msg.title,
              message: msg.message,
              related_entity_id: claimed.aggregate_id,
              related_entity_type: msg.entity,
            },
          });
        }
      }
      await tx.$executeRaw(Prisma.sql`
        UPDATE processing.outbox_event SET consumed_at = now(), consumed_by = ${consumer}
         WHERE id = ${claimed.id}::uuid`);
      return true;
    });
    if (done && urgent && claimed) {
      const u = urgent as Message;
      await notifyAllAdminsUrgent(u.title, u.message, claimed.aggregate_id);
    }
    return done;
  } catch (error) {
    if (isEngineSchemaMissing(error)) return false;
    if (claimed) {
      logger.error(`Engine event ${claimed.id} (${claimed.event_type}) failed: ${error}`);
      await prisma.$executeRaw(Prisma.sql`
        UPDATE processing.outbox_event SET attempts = attempts + 1, last_error = ${String(error).slice(0, 2000)}
         WHERE id = ${claimed.id}::uuid`).catch(() => undefined);
      return true; // move on to the next event
    }
    throw error;
  }
}

/** Drain up to `limit` pending events. Returns how many were handled. */
export async function consumeEngineEvents(limit = 100): Promise<number> {
  let handled = 0;
  while (handled < limit && (await consumeOne())) handled++;
  if (handled) logger.info(`Engine events: handled ${handled}`);
  return handled;
}

let running = false;
export function startEngineEventsJob(everyMs = 30_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    consumeEngineEvents()
      .catch((error) => logger.error(`Engine events job failed: ${error}`))
      .finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
