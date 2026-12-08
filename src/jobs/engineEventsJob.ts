/**
 * Applies events raised by the data engine (processing.outbox_event): updates
 * dash-api rows (e.g. iot_alert) and sends in-app notifications to the farm
 * owner and admins.
 *
 * Each event is handled in its own transaction: the handler's writes, the
 * notifications and the "consumed" mark commit together, so an event is never
 * applied twice or lost. Rows are claimed with SKIP LOCKED, so running several
 * API instances is safe. P1 events also go to admins by email/SMS when configured.
 *
 * Dispatch is a handler map keyed by event_type: another module adds handlers
 * with registerEngineEventHandler() (e.g. media.* events). Unknown types are
 * marked consumed by "dash-api:ignored".
 */
import { Prisma, RelatedEntityType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import logger from '../config/logger';
import { notifyAllAdminsUrgent } from '../utils/notificationService';
import { isEngineSchemaMissing } from '../services/engineData';

const CONSUMER = 'dash-api';
const MAX_ATTEMPTS = 10;

export interface EngineEvent {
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
export interface Message {
  type: NotificationType;
  title: string;
  message: string;
  entity: RelatedEntityType;
  /** Notification related_entity_id; defaults to the event's aggregate_id. */
  related_id?: string;
}

export interface EventContext {
  /** The event's farm (null when the event has none or the farm is gone). */
  farm: { id: string; farmName: string; farmer_id: string } | null;
  farmName: string;
}

export interface HandlerResult {
  /** Sent in-app to the farm owner and admins (admins by email/SMS too when urgent). Null = no notification. */
  notification: Message | null;
  /** Default: the event's priority is P1. */
  urgent?: boolean;
}

/**
 * Applies one event inside the consuming transaction. Return null to mark the
 * event ignored. Throwing rolls back and counts a failed attempt.
 */
export type EngineEventHandler = (tx: Prisma.TransactionClient, ev: EngineEvent, ctx: EventContext) => Promise<HandlerResult | null>;

export const kigali = (iso?: string | null) =>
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

const RULE_TEXT: Record<string, string> = { below: 'below', above: 'above' };

/** Notification text for an alert raised by a rule. */
function alertRaisedMessage(p: Record<string, any>, farmName: string): Message {
  const label = p.name ? `${p.name} (${p.serial})` : p.serial ?? p.device_id;
  const where = `${p.metric}${p.probe ? ` (probe ${p.probe})` : ''}`;
  const values = Array.isArray(p.values) && p.values.length ? p.values.join(', ') : null;
  let detail: string;
  if (RULE_TEXT[p.rule_type]) {
    detail = `${where} has been ${RULE_TEXT[p.rule_type]} ${p.threshold} for ${p.values?.length ?? 'several'} readings in a row${values ? ` (${values})` : ''}.`;
  } else if (p.rule_type === 'flatline') {
    detail = `${where} has not changed${values ? ` from ${p.values[0]}` : ''} for hours. The sensor may be stuck or disconnected.`;
  } else if (p.rule_type === 'battery_runout') {
    detail = `The battery is draining and is expected to reach its floor${p.detail?.hours_to_floor != null ? ` in about ${Math.round(Number(p.detail.hours_to_floor))} h` : ' soon'}. Plan a battery or solar check.`;
  } else {
    detail = `${where}${values ? `: ${values}` : ''}.`;
  }
  return {
    type: p.priority === 'P1' ? 'error' : 'warning',
    entity: 'iot_alert',
    related_id: p.alert_id,
    title: `${p.priority ?? 'Alert'}: ${p.title} — ${p.name ?? p.serial}`,
    message: `${label} on ${farmName}: ${detail} Last reading ${kigali(p.observed_at)}.`,
  };
}

const iso = (v: unknown): Date | null => {
  if (typeof v !== 'string' && !(v instanceof Date)) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** alert.raised.v1: upsert iot_alert (id = engine alert_id) and notify. */
const onAlertRaised: EngineEventHandler = async (tx, ev, ctx) => {
  const p = ev.payload_json ?? {};
  const deviceId = p.device_id ?? ev.aggregate_id;
  const device = await tx.iotDevice.findUnique({ where: { id: deviceId }, select: { id: true, farm_id: true } });
  if (!device || !p.alert_id) return null; // not a device dash-api knows
  const detail = {
    threshold: p.threshold ?? null,
    values: p.values ?? [],
    input_event_ids: p.input_event_ids ?? [],
    observed_at: p.observed_at ?? null,
    evaluated_at: p.evaluated_at ?? null,
    rule_detail: p.detail ?? {},
  };
  const fields = {
    rule_id: String(p.rule_id),
    rule_key: String(p.rule_key),
    rule_version: Number(p.rule_version),
    rule_type: String(p.rule_type),
    metric: String(p.metric),
    probe: p.probe ?? '',
    priority: p.priority ?? ev.priority,
    title: String(p.title),
    detail,
  };
  const existing = await tx.iotAlert.findUnique({ where: { id: p.alert_id }, select: { id: true } });
  if (existing) {
    await tx.iotAlert.update({ where: { id: existing.id }, data: fields });
  } else {
    await tx.iotAlert.create({
      data: {
        id: p.alert_id,
        farm_id: device.farm_id,
        device_id: device.id,
        ...fields,
        status: 'open',
        opened_at: iso(p.evaluated_at) ?? ev.occurred_at,
      },
    });
  }
  return { notification: alertRaisedMessage(p, ctx.farmName), urgent: (p.priority ?? ev.priority) === 'P1' };
};

/** alert.cleared.v1: mark iot_alert cleared and tell the farm the condition has passed. */
const onAlertCleared: EngineEventHandler = async (tx, ev, ctx) => {
  const p = ev.payload_json ?? {};
  if (!p.alert_id) return null;
  const updated = await tx.iotAlert.updateMany({
    where: { id: p.alert_id, status: 'open' },
    data: { status: 'cleared', cleared_at: iso(p.cleared_at) ?? ev.occurred_at },
  });
  if (!updated.count) return { notification: null }; // unknown or already cleared
  return {
    urgent: false,
    notification: {
      type: 'success',
      entity: 'iot_alert',
      related_id: p.alert_id,
      title: `Alert cleared: ${p.title} — ${p.name ?? p.serial}`,
      message: `${p.name ? `${p.name} (${p.serial})` : p.serial} on ${ctx.farmName}: the condition "${p.title}" has passed (${kigali(p.cleared_at)}).`,
    },
  };
};

/** Device/gateway state events: notification only. */
const notifyOnly: EngineEventHandler = async (_tx, ev, ctx) => {
  const msg = describeEvent(ev, ctx.farmName);
  return msg ? { notification: msg } : null;
};

const handlers = new Map<string, EngineEventHandler>([
  ['device.offline.v1', notifyOnly],
  ['telemetry.stale.v1', notifyOnly],
  ['device.recovered.v1', notifyOnly],
  ['device.battery_low.v1', notifyOnly],
  ['gateway.offline.v1', notifyOnly],
  ['gateway.recovered.v1', notifyOnly],
  ['alert.raised.v1', onAlertRaised],
  ['alert.cleared.v1', onAlertCleared],
]);

/** Add or replace the handler for an engine event type (e.g. 'media.ready.v1'). */
export function registerEngineEventHandler(eventType: string, handler: EngineEventHandler): void {
  handlers.set(eventType, handler);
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
        ? await tx.farm.findUnique({ where: { id: claimed.farm_id }, select: { id: true, farmName: true, farmer_id: true } })
        : null;
      const handler = handlers.get(claimed.event_type);
      const result = handler ? await handler(tx, claimed, { farm, farmName: farm?.farmName ?? 'the farm' }) : null;
      const msg = result?.notification ?? null;
      let consumer = CONSUMER;
      if (!result) {
        consumer = `${CONSUMER}:ignored`;
      } else if (msg) {
        const recipients = new Set<string>();
        if (farm) recipients.add(farm.farmer_id);
        if (result.urgent ?? claimed.priority === 'P1') {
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
              related_entity_id: msg.related_id ?? claimed.aggregate_id,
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
      await notifyAllAdminsUrgent(u.title, u.message, u.related_id ?? claimed.aggregate_id);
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
