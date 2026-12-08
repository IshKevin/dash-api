/**
 * Drone missions (§3): request, read, and the state-machine transitions in
 * ./stateMachine. admin acts as engineer, dispatcher and pilot.
 *
 * Reads follow farm access (admin all, farmer own farms, VBA farms in
 * territory; others 404). Create: farmer (own farm), agent (farms in
 * territory), admin. Farm owner (or admin) authorizes the flight and accepts
 * delivery. Pre-flight checks and flight logs are append-only.
 */
import { Router, Response, Request, NextFunction } from 'express';
import { DroneMission, DroneMissionStatus, Prisma, ServiceType } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/environment';
import { authenticate } from '../../middleware/auth';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError, sendPaginatedResponse } from '../../utils/responses';
import { Errors, accessibleFarm, farmWhere, isUniqueViolation, optionalCoord, optionalDate, optionalText, readers, requiredText } from '../iot/common';
import { TRANSITIONS, TransitionError, recordEvent, transition } from './stateMachine';
import { presentPilot } from './fleet';
import { notifyFarmOwnerAndAdmins } from '../../services/farmNotify';

const router = Router();

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req as AuthenticatedRequest, res).catch((error) => {
    if (error instanceof TransitionError) {
      res.status(error.status).json({
        success: false, message: error.message,
        code: error.current ? 'ILLEGAL_TRANSITION' : error.status === 404 ? 'NOT_FOUND' : error.status === 403 ? 'FORBIDDEN' : 'CONFLICT',
        current_status: error.current, allowed: error.allowed,
        meta: { timestamp: new Date().toISOString(), version: env.APP_VERSION },
      });
      return;
    }
    next(error);
  });

const REQUEST_TYPES = ['survey', 'inspection', 'mapping', 'crop_health', 'irrigation', 'other'];
const FINDING_TYPES = ['pest', 'disease', 'water_stress', 'nutrient', 'damage', 'infrastructure', 'boundary', 'other'];
const FOLLOW_UPS = ['visit', 'repair', 'pest_case', 'observation', 'none'];
const WORK_ORDER_TYPE: Record<string, ServiceType> = { visit: 'consultation', repair: 'maintenance', pest_case: 'pest_control' };
const AFTER_START: DroneMissionStatus[] = ['in_progress', 'media_uploaded', 'processing', 'reviewed', 'delivered', 'accepted', 'reflight_required'];
const CONSENT_STATES: DroneMissionStatus[] = ['requested', 'technically_reviewed', 'quoted', 'deposit_paid', 'scheduled'];
const OWNER_CANCEL_STATES: DroneMissionStatus[] = ['requested', 'technically_reviewed', 'quoted'];

/** The mission with its farm if the caller may see it; else null (404). */
async function visibleMission(req: AuthenticatedRequest, id: string) {
  const m = await prisma.droneMission.findUnique({ where: { id }, include: { farm: { select: { id: true, farmName: true, farmer_id: true } } } });
  if (!m) return null;
  return (await accessibleFarm(req, m.farm_id)) ? m : null;
}
type MissionWithFarm = NonNullable<Awaited<ReturnType<typeof visibleMission>>>;

const isOwner = (req: AuthenticatedRequest, m: MissionWithFarm) => req.user!.role === 'farmer' && m.farm.farmer_id === req.user!.id;

function geojson(body: any, field: string, types: string[], errors: Errors): Prisma.InputJsonValue | null | undefined {
  if (body[field] === undefined) return undefined;
  if (body[field] === null) return null;
  const g = body[field];
  if (!g || typeof g !== 'object' || !types.includes(g.type) || !Array.isArray(g.coordinates) || JSON.stringify(g).length > 200_000) {
    errors.push({ field, message: `${field} must be a GeoJSON ${types.join(' or ')}` });
    return undefined;
  }
  return g;
}

function jsonObject(body: any, field: string, errors: Errors): Prisma.InputJsonValue | undefined {
  if (body[field] === undefined || body[field] === null) return undefined;
  if (typeof body[field] !== 'object' || Array.isArray(body[field]) || JSON.stringify(body[field]).length > 20_000) {
    errors.push({ field, message: `${field} must be an object` });
    return undefined;
  }
  return body[field];
}

function nonNegInt(body: any, field: string, errors: Errors, required = true): number | undefined {
  const v = body[field];
  if (v === undefined && !required) return undefined;
  if (!Number.isSafeInteger(v) || v < 0 || v > 2_000_000_000) {
    errors.push({ field, message: `${field} must be a whole number of minor units (RWF) from 0` });
    return undefined;
  }
  return v;
}

async function missionNumber(): Promise<string> {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `DM-${d}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

/** Pilot contact and licence details are for admins only; farmers and VBAs see the pilot's name and status. */
function pilotForRole(pilot: Parameters<typeof presentPilot>[0], role: string) {
  const full = presentPilot(pilot);
  if (role === 'admin') return full;
  return { id: full.id, full_name: full.full_name, status: full.status, qualification: full.qualification ?? null, licence_valid: full.licence_valid };
}

async function detail(id: string, role: string) {
  const m = await prisma.droneMission.findUniqueOrThrow({
    where: { id },
    include: {
      farm: { select: { farmName: true } },
      pilot: { include: { user: { select: { full_name: true, email: true, phone: true, role: true } } } },
      aircraft: true,
      events: { orderBy: { created_at: 'asc' } },
      preflight_checks: { orderBy: { created_at: 'asc' } },
      flight_logs: { orderBy: { created_at: 'asc' }, include: { corrected_by: { select: { id: true } } } },
      findings: { orderBy: { created_at: 'asc' } },
    },
  });
  const media = await prisma.mediaAsset.groupBy({
    by: ['processing_status', 'kind'],
    where: { mission_id: id, processing_status: { not: 'uploading' } },
    _count: { _all: true },
  });
  const byStatus: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  let total = 0;
  for (const g of media) {
    byStatus[g.processing_status] = (byStatus[g.processing_status] ?? 0) + g._count._all;
    byKind[g.kind] = (byKind[g.kind] ?? 0) + g._count._all;
    total += g._count._all;
  }
  const { farm, pilot, aircraft, flight_logs, ...rest } = m;
  return {
    ...rest,
    farm_name: farm.farmName,
    pilot: pilot ? pilotForRole(pilot, role) : null,
    aircraft,
    flight_logs: flight_logs.map(({ corrected_by, ...l }) => ({ ...l, superseded_by_id: corrected_by?.id ?? null, is_current: !corrected_by })),
    allowed_transitions: TRANSITIONS[m.status],
    media_summary: { total, by_status: byStatus, by_kind: byKind },
  };
}

function presentListItem(m: DroneMission & { farm?: { farmName: string } }) {
  const { farm, ...rest } = m;
  return { ...rest, farm_name: farm?.farmName, allowed_transitions: TRANSITIONS[m.status] };
}

// ── Create and read ─────────────────────────────────────────────────────────

/** POST /api/drone/missions { farm_id, request_type, purpose, requested_outcome?, area_description?, flight_boundary?, planned_altitude_m?, sensor_package? } */
router.post('/missions', authenticate, readers, wrap(async (req, res) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  if (!REQUEST_TYPES.includes(b.request_type)) errors.push({ field: 'request_type', message: `request_type must be one of ${REQUEST_TYPES.join(', ')}` });
  const purpose = requiredText(b, 'purpose', 2000, errors);
  const outcome = optionalText(b, 'requested_outcome', 2000, errors);
  const area = optionalText(b, 'area_description', 1000, errors);
  const sensor = optionalText(b, 'sensor_package', 200, errors);
  const boundary = geojson(b, 'flight_boundary', ['Polygon', 'MultiPolygon'], errors);
  let altitude: number | undefined;
  if (b.planned_altitude_m !== undefined && b.planned_altitude_m !== null) {
    altitude = Number(b.planned_altitude_m);
    if (!Number.isFinite(altitude) || altitude <= 0 || altitude > 500) errors.push({ field: 'planned_altitude_m', message: 'planned_altitude_m must be 0-500' });
  }
  if (typeof b.farm_id !== 'string' || !b.farm_id) errors.push({ field: 'farm_id', message: 'farm_id is required' });
  if (errors.length) { sendValidationError(res, errors); return; }
  const farm = await accessibleFarm(req, b.farm_id);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  if (farm.archived_at) { sendError(res, 'Farm is archived', 409); return; }

  let mission: DroneMission | null = null;
  for (let i = 0; i < 5 && !mission; i++) {
    try {
      mission = await prisma.$transaction(async (tx) => {
        const m = await tx.droneMission.create({
          data: {
            mission_number: await missionNumber(), farm_id: farm.id, requested_by: req.user!.id, request_type: b.request_type, purpose: purpose!,
            requested_outcome: outcome ?? null, area_description: area ?? null, sensor_package: sensor ?? null,
            flight_boundary: boundary ?? undefined, planned_altitude_m: altitude ?? null,
          },
        });
        await tx.droneMissionEvent.create({ data: { mission_id: m.id, action: 'request', from_status: null, to_status: 'requested', actor_id: req.user!.id } });
        return m;
      });
    } catch (error) {
      if (!isUniqueViolation(error, 'mission_number')) throw error;
    }
  }
  await notifyFarmOwnerAndAdmins(null, {
    type: 'info', entity: 'drone_mission', related_id: mission!.id,
    title: `Drone mission requested — ${farm.farmName}`,
    message: `${mission!.mission_number}: ${b.request_type} for ${farm.farmName}. Technical review needed.`,
  }, { owner: false });
  sendCreated(res, await detail(mission!.id, req.user!.role), 'Mission requested');
}));

/** GET /api/drone/missions?farm_id&status&page&limit */
router.get('/missions', authenticate, readers, wrap(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const where: Prisma.DroneMissionWhereInput = {};
  if (q.farm_id) where.farm_id = q.farm_id;
  if (q.status) {
    if (!(q.status in TRANSITIONS)) { sendValidationError(res, [{ field: 'status', message: 'unknown status' }]); return; }
    where.status = q.status as DroneMissionStatus;
  }
  const scope = await farmWhere(req);
  if (scope) where.farm = scope;
  const page = Math.max(1, parseInt(q.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit ?? '20', 10) || 20));
  const [rows, total] = await Promise.all([
    prisma.droneMission.findMany({ where, include: { farm: { select: { farmName: true } } }, orderBy: { created_at: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.droneMission.count({ where }),
  ]);
  sendPaginatedResponse(res, rows.map(presentListItem), total, page, limit);
}));

/** GET /api/drone/missions/:id → mission + events + preflight + flight logs + findings + media summary */
router.get('/missions/:id', authenticate, readers, wrap(async (req, res) => {
  const m = await visibleMission(req, req.params.id);
  if (!m) { sendNotFound(res, 'Mission not found'); return; }
  sendSuccess(res, await detail(m.id, req.user!.role));
}));

// ── Transitions ─────────────────────────────────────────────────────────────

/** Load (404), check role, run fn in a transaction, answer the mission detail. */
function action(
  roles: ('admin' | 'agent' | 'farmer')[],
  fn: (tx: Prisma.TransactionClient, m: MissionWithFarm, req: AuthenticatedRequest, errors: Errors) => Promise<string | void>,
  opts: { ownerAllowed?: boolean; status?: number } = {}
) {
  return [authenticate, readers, wrap(async (req, res) => {
    const m = await visibleMission(req, req.params.id);
    if (!m) { sendNotFound(res, 'Mission not found'); return; }
    const role = req.user!.role as 'admin' | 'agent' | 'farmer';
    if (!roles.includes(role) && !(opts.ownerAllowed && isOwner(req, m))) { sendError(res, 'You may not perform this action on the mission', 403); return; }
    const errors: Errors = [];
    let message: string | void = undefined;
    let invalid = false;
    await prisma.$transaction(async (tx) => {
      message = await fn(tx, m, req, errors);
      if (errors.length) { invalid = true; throw new Error('__validation__'); }
    }).catch((e) => { if (!(invalid && e?.message === '__validation__')) throw e; });
    if (invalid) { sendValidationError(res, errors); return; }
    sendSuccess(res, await detail(m.id, req.user!.role), (message as string | undefined) ?? 'Mission updated', opts.status ?? 200);
  })];
}

const conflict = (msg: string) => new TransitionError(409, msg);

/** POST /missions/:id/review { notes?, planned_altitude_m?, sensor_package?, flight_boundary?, expected_deliverables? } — admin (engineer). */
router.post('/missions/:id/review', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  const notes = optionalText(b, 'notes', 4000, errors);
  const deliverables = optionalText(b, 'expected_deliverables', 2000, errors);
  const sensor = optionalText(b, 'sensor_package', 200, errors);
  const boundary = geojson(b, 'flight_boundary', ['Polygon', 'MultiPolygon'], errors);
  let altitude: number | undefined;
  if (b.planned_altitude_m !== undefined && b.planned_altitude_m !== null) {
    altitude = Number(b.planned_altitude_m);
    if (!Number.isFinite(altitude) || altitude <= 0 || altitude > 500) errors.push({ field: 'planned_altitude_m', message: 'planned_altitude_m must be 0-500' });
  }
  if (errors.length) return;
  await transition(tx, m, 'technically_reviewed', 'review', req.user!.id, notes ?? null, undefined, {
    technical_notes: notes ?? undefined, expected_deliverables: deliverables ?? undefined, sensor_package: sensor ?? undefined,
    planned_altitude_m: altitude, ...(boundary !== undefined ? { flight_boundary: boundary ?? Prisma.DbNull } : {}),
  });
  return 'Technical review recorded';
}));

/** POST /missions/:id/quote { amount_minor, deposit_minor, currency: 'RWF' } — admin. */
router.post('/missions/:id/quote', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  const amount = nonNegInt(b, 'amount_minor', errors);
  const deposit = nonNegInt(b, 'deposit_minor', errors);
  if (b.currency !== 'RWF') errors.push({ field: 'currency', message: "currency must be 'RWF'" });
  if (amount !== undefined && deposit !== undefined && deposit > amount) errors.push({ field: 'deposit_minor', message: 'deposit cannot exceed the amount' });
  if (errors.length) return;
  await transition(tx, m, 'quoted', 'quote', req.user!.id, null, { amount_minor: amount!, deposit_minor: deposit!, currency: 'RWF' },
    { quote_amount_minor: amount, deposit_minor: deposit, currency: 'RWF' });
  await notifyFarmOwnerAndAdmins(m.farm, {
    type: 'info', entity: 'drone_mission', related_id: m.id,
    title: `Drone mission quote — ${m.mission_number}`,
    message: `Quote for ${m.farm.farmName}: ${amount} RWF (deposit ${deposit} RWF).`,
  }, { admins: false });
  return 'Quote recorded';
}));

/** POST /missions/:id/deposit { reference } — admin records the payment. */
router.post('/missions/:id/deposit', ...action(['admin'], async (tx, m, req, errors) => {
  const reference = requiredText(req.body ?? {}, 'reference', 200, errors);
  if (errors.length) return;
  await transition(tx, m, 'deposit_paid', 'deposit', req.user!.id, null, { reference: reference! }, { deposit_reference: reference, deposit_paid_at: new Date() });
  return 'Deposit recorded';
}));

/** POST /missions/:id/schedule { pilot_id, aircraft_id, scheduled_at } — admin (dispatcher). From deposit_paid or reflight_required. */
router.post('/missions/:id/schedule', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  const when = optionalDate(b, 'scheduled_at', errors);
  if (!when && !errors.some((e) => e.field === 'scheduled_at')) errors.push({ field: 'scheduled_at', message: 'scheduled_at is required' });
  const pilot = typeof b.pilot_id === 'string' ? await tx.dronePilot.findUnique({ where: { id: b.pilot_id } }) : null;
  if (!pilot) errors.push({ field: 'pilot_id', message: 'pilot not found' });
  else if (pilot.status !== 'active' || (pilot.licence_expires_at && pilot.licence_expires_at <= (when ?? new Date()))) {
    errors.push({ field: 'pilot_id', message: 'pilot is not active or the licence expires before the flight' });
  }
  const aircraft = typeof b.aircraft_id === 'string' ? await tx.droneAircraft.findUnique({ where: { id: b.aircraft_id } }) : null;
  if (!aircraft) errors.push({ field: 'aircraft_id', message: 'aircraft not found' });
  else if (aircraft.status !== 'active') errors.push({ field: 'aircraft_id', message: `aircraft is ${aircraft.status}` });
  if (errors.length) return;
  await transition(tx, m, 'scheduled', 'schedule', req.user!.id, null, { pilot_id: pilot!.id, aircraft_id: aircraft!.id, scheduled_at: when!.toISOString() },
    { pilot_id: pilot!.id, aircraft_id: aircraft!.id, scheduled_at: when! });
  await notifyFarmOwnerAndAdmins(m.farm, {
    type: 'info', entity: 'drone_mission', related_id: m.id,
    title: `Drone flight scheduled — ${m.mission_number}`,
    message: `The drone flight over ${m.farm.farmName} is scheduled for ${when!.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', dateStyle: 'medium', timeStyle: 'short' })}.${m.owner_consent_at ? '' : ' Please authorize the flight in the app.'}`,
  }, { admins: false });
  return 'Mission scheduled';
}));

/** POST /missions/:id/authorize { note? } — farm owner, or admin on their behalf: records owner consent (no status change). */
router.post('/missions/:id/authorize', ...action(['admin'], async (tx, m, req, errors) => {
  const note = optionalText(req.body ?? {}, 'note', 1000, errors);
  if (errors.length) return;
  if (!CONSENT_STATES.includes(m.status)) throw conflict(`Consent cannot be recorded for a mission that is ${m.status}`);
  if (m.owner_consent_at) throw conflict('Owner consent is already recorded');
  const r = await tx.droneMission.updateMany({
    where: { id: m.id, owner_consent_at: null },
    data: { owner_consent_by: req.user!.id, owner_consent_at: new Date(), owner_consent_note: note ?? (req.user!.role === 'admin' ? 'Recorded by admin on behalf of the farm owner' : null) },
  });
  if (!r.count) throw conflict('Owner consent is already recorded');
  await recordEvent(tx, m, 'authorize', req.user!.id, note ?? null, { on_behalf: req.user!.role === 'admin' });
  return 'Owner authorization recorded';
}, { ownerAllowed: true }));

/**
 * POST /missions/:id/preflight — admin (pilot). Append-only check record.
 * { owner_authorization_confirmed, privacy_check, airspace_check, weather_ok, equipment_ok, battery_ids: [..], weather_snapshot?, notes? }
 * All true + owner consent recorded → pre_flight_approved. Otherwise the failed check is stored and the mission stays scheduled.
 */
router.post('/missions/:id/preflight', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  const flags = ['owner_authorization_confirmed', 'privacy_check', 'airspace_check', 'weather_ok', 'equipment_ok'] as const;
  for (const f of flags) if (typeof b[f] !== 'boolean') errors.push({ field: f, message: `${f} must be true or false` });
  if (!Array.isArray(b.battery_ids) || !b.battery_ids.length || b.battery_ids.length > 12 || b.battery_ids.some((x: unknown) => typeof x !== 'string' || !x || (x as string).length > 64)) {
    errors.push({ field: 'battery_ids', message: 'battery_ids must list 1-12 battery ids' });
  }
  const weather = jsonObject(b, 'weather_snapshot', errors);
  const notes = optionalText(b, 'notes', 2000, errors);
  if (errors.length) return;
  if (m.status !== 'scheduled') throw new TransitionError(409, `Pre-flight checks are done on a scheduled mission (this one is ${m.status})`, m.status, TRANSITIONS[m.status]);
  if (!m.pilot_id || !m.aircraft_id) throw conflict('Assign a pilot and aircraft first');
  const failed: string[] = flags.filter((f) => b[f] !== true);
  if (!m.owner_consent_at) failed.push('owner_consent_not_recorded');
  const passed = failed.length === 0;
  const check = await tx.dronePreflightCheck.create({
    data: {
      mission_id: m.id, pilot_id: m.pilot_id, owner_authorization_confirmed: b.owner_authorization_confirmed, privacy_check: b.privacy_check,
      airspace_check: b.airspace_check, weather_ok: b.weather_ok, equipment_ok: b.equipment_ok, battery_ids: b.battery_ids,
      weather_snapshot: weather, notes: notes ?? null, passed, checked_by: req.user!.id,
    },
  });
  if (passed) {
    await transition(tx, m, 'pre_flight_approved', 'preflight', req.user!.id, notes ?? null, { check_id: check.id });
    return 'Pre-flight approved';
  }
  await recordEvent(tx, m, 'preflight_failed', req.user!.id, notes ?? null, { check_id: check.id, failed });
  return `Pre-flight not approved: ${failed.join(', ')}`;
}, { status: 201 }));

/** POST /missions/:id/start — admin (pilot). Only from pre_flight_approved. */
router.post('/missions/:id/start', ...action(['admin'], async (tx, m, req) => {
  if (m.status === 'scheduled') throw new TransitionError(409, 'A passed pre-flight check is required before launch', m.status, TRANSITIONS[m.status]);
  await transition(tx, m, 'in_progress', 'start', req.user!.id, null, undefined, { started_at: new Date() });
  return 'Mission started';
}));

/**
 * POST /missions/:id/flight-logs — admin (pilot). Append-only; a correction is a new row:
 * { takeoff_at, landing_at?, aircraft_id?, pilot_id?, takeoff_latitude?, takeoff_longitude?, landing_latitude?, landing_longitude?,
 *   flight_path?, weather_snapshot?, battery_ids?, incident_notes?, notes?, corrects_log_id?, correction_reason? }
 */
router.post('/missions/:id/flight-logs', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  const takeoff = optionalDate(b, 'takeoff_at', errors);
  if (!takeoff && !errors.some((e) => e.field === 'takeoff_at')) errors.push({ field: 'takeoff_at', message: 'takeoff_at is required' });
  const landing = optionalDate(b, 'landing_at', errors, true);
  if (takeoff && landing && landing < takeoff) errors.push({ field: 'landing_at', message: 'landing_at must not be before takeoff_at' });
  const coords: Record<string, number | null | undefined> = {};
  for (const [f, lim] of [['takeoff_latitude', 90], ['takeoff_longitude', 180], ['landing_latitude', 90], ['landing_longitude', 180]] as const) coords[f] = optionalCoord(b, f, lim, errors);
  const path = geojson(b, 'flight_path', ['LineString', 'MultiLineString'], errors);
  const weather = jsonObject(b, 'weather_snapshot', errors);
  const incident = optionalText(b, 'incident_notes', 4000, errors);
  const notes = optionalText(b, 'notes', 4000, errors);
  let batteries: string[] = [];
  if (b.battery_ids !== undefined) {
    if (!Array.isArray(b.battery_ids) || b.battery_ids.length > 12 || b.battery_ids.some((x: unknown) => typeof x !== 'string' || !x)) errors.push({ field: 'battery_ids', message: 'battery_ids must be a list of ids' });
    else batteries = b.battery_ids;
  }
  let correctionReason: string | undefined;
  if (b.corrects_log_id !== undefined && b.corrects_log_id !== null) {
    correctionReason = requiredText(b, 'correction_reason', 1000, errors);
    const orig = typeof b.corrects_log_id === 'string' ? await tx.droneFlightLog.findUnique({ where: { id: b.corrects_log_id }, include: { corrected_by: { select: { id: true } } } }) : null;
    if (!orig || orig.mission_id !== m.id) errors.push({ field: 'corrects_log_id', message: 'flight log not found on this mission' });
    else if (orig.corrected_by) throw conflict('That flight log was already corrected; correct the newest version');
  }
  const aircraftId = typeof b.aircraft_id === 'string' ? b.aircraft_id : m.aircraft_id;
  const pilotId = typeof b.pilot_id === 'string' ? b.pilot_id : m.pilot_id;
  if (!aircraftId || !(await tx.droneAircraft.findUnique({ where: { id: aircraftId }, select: { id: true } }))) errors.push({ field: 'aircraft_id', message: 'aircraft not found' });
  if (!pilotId || !(await tx.dronePilot.findUnique({ where: { id: pilotId }, select: { id: true } }))) errors.push({ field: 'pilot_id', message: 'pilot not found' });
  if (errors.length) return;
  if (!AFTER_START.includes(m.status)) throw new TransitionError(409, `Flight logs are recorded once the mission has started (this one is ${m.status})`, m.status, TRANSITIONS[m.status]);
  const log = await tx.droneFlightLog.create({
    data: {
      mission_id: m.id, aircraft_id: aircraftId!, pilot_id: pilotId!, takeoff_at: takeoff!, landing_at: landing ?? null,
      takeoff_latitude: coords.takeoff_latitude ?? null, takeoff_longitude: coords.takeoff_longitude ?? null,
      landing_latitude: coords.landing_latitude ?? null, landing_longitude: coords.landing_longitude ?? null,
      flight_path: path ?? undefined, weather_snapshot: weather, battery_ids: batteries, incident_notes: incident ?? null, notes: notes ?? null,
      corrects_log_id: b.corrects_log_id ?? null, correction_reason: correctionReason ?? null, recorded_by: req.user!.id,
    },
  }).catch((e) => { if (isUniqueViolation(e, 'corrects_log_id')) throw conflict('That flight log was already corrected'); throw e; });
  await recordEvent(tx, m, b.corrects_log_id ? 'flight_log_correction' : 'flight_log', req.user!.id, correctionReason ?? null, { flight_log_id: log.id, corrects_log_id: b.corrects_log_id ?? null });
  return b.corrects_log_id ? 'Flight log correction recorded' : 'Flight log recorded';
}, { status: 201 }));

/** POST /missions/:id/media-uploaded — admin. in_progress → media_uploaded → processing. Needs a flight log and uploaded media. */
router.post('/missions/:id/media-uploaded', ...action(['admin'], async (tx, m, req) => {
  if (m.status !== 'in_progress') throw new TransitionError(409, `A mission that is ${m.status} cannot move to media_uploaded`, m.status, TRANSITIONS[m.status]);
  if (!(await tx.droneFlightLog.count({ where: { mission_id: m.id } }))) throw conflict('Record the flight log before marking media uploaded');
  const media = await tx.mediaAsset.count({ where: { mission_id: m.id, deleted_at: null, processing_status: { notIn: ['uploading', 'retention_deleted'] } } });
  if (!media) throw conflict('No completed media uploads for this mission yet');
  const s = await transition(tx, m, 'media_uploaded', 'media_uploaded', req.user!.id, null, { media_count: media });
  await transition(tx, { id: m.id, status: s }, 'processing', 'processing', req.user!.id, 'Media processing started');
  return 'Media uploaded; processing';
}));

/** POST /missions/:id/findings { finding_type, description, media_asset_id?, confidence?, model_version?, latitude?, longitude?, geometry? } — admin. */
router.post('/missions/:id/findings', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  if (!FINDING_TYPES.includes(b.finding_type)) errors.push({ field: 'finding_type', message: `finding_type must be one of ${FINDING_TYPES.join(', ')}` });
  const description = requiredText(b, 'description', 4000, errors);
  const modelVersion = optionalText(b, 'model_version', 100, errors);
  const lat = optionalCoord(b, 'latitude', 90, errors);
  const lng = optionalCoord(b, 'longitude', 180, errors);
  const geometry = geojson(b, 'geometry', ['Point', 'Polygon', 'MultiPolygon', 'LineString'], errors);
  if (b.confidence !== undefined && b.confidence !== null && (typeof b.confidence !== 'number' || b.confidence < 0 || b.confidence > 1)) errors.push({ field: 'confidence', message: 'confidence must be 0..1' });
  if (b.media_asset_id) {
    const a = await tx.mediaAsset.findUnique({ where: { id: String(b.media_asset_id) }, select: { mission_id: true } });
    if (!a || a.mission_id !== m.id) errors.push({ field: 'media_asset_id', message: 'media not found on this mission' });
  }
  if (errors.length) return;
  if (!['processing', 'reviewed'].includes(m.status)) throw new TransitionError(409, `Findings are added while the mission is processing or reviewed (this one is ${m.status})`, m.status, TRANSITIONS[m.status]);
  const f = await tx.droneFinding.create({
    data: {
      mission_id: m.id, finding_type: b.finding_type, description: description!, media_asset_id: b.media_asset_id ?? null,
      confidence: b.confidence ?? null, model_version: modelVersion ?? null, latitude: lat ?? null, longitude: lng ?? null,
      geometry: geometry ?? undefined, created_by: req.user!.id,
    },
  });
  await recordEvent(tx, m, 'finding', req.user!.id, null, { finding_id: f.id, finding_type: f.finding_type });
  return 'Finding recorded';
}, { status: 201 }));

/**
 * POST /missions/:id/findings/:fid/review { decision: approved|rejected, follow_up_type, note?, create_work_order? } — admin.
 * A finding is evidence, not a diagnosis: an approved one may open a ServiceRequest (visit → consultation, repair → maintenance, pest_case → pest_control).
 */
router.post('/missions/:id/findings/:fid/review', ...action(['admin'], async (tx, m, req, errors) => {
  const b = req.body ?? {};
  if (!['approved', 'rejected'].includes(b.decision)) errors.push({ field: 'decision', message: 'decision must be approved or rejected' });
  if (b.decision === 'approved' && !FOLLOW_UPS.includes(b.follow_up_type)) errors.push({ field: 'follow_up_type', message: `follow_up_type must be one of ${FOLLOW_UPS.join(', ')}` });
  if (b.follow_up_type !== undefined && b.follow_up_type !== null && !FOLLOW_UPS.includes(b.follow_up_type)) errors.push({ field: 'follow_up_type', message: `follow_up_type must be one of ${FOLLOW_UPS.join(', ')}` });
  const note = optionalText(b, 'note', 2000, errors);
  if (b.create_work_order && (b.decision !== 'approved' || !WORK_ORDER_TYPE[b.follow_up_type])) {
    errors.push({ field: 'create_work_order', message: 'a work order needs an approved finding with follow_up_type visit, repair or pest_case' });
  }
  const f = await tx.droneFinding.findUnique({ where: { id: req.params.fid } });
  if (!f || f.mission_id !== m.id) throw new TransitionError(404, 'Finding not found');
  if (errors.length) return;
  if (f.review_status !== 'pending') throw conflict(`Finding was already ${f.review_status}`);
  let srId: string | null = null;
  if (b.create_work_order) {
    const farm = await tx.farm.findUniqueOrThrow({ where: { id: m.farm_id }, select: { id: true, farmName: true, farmer_id: true, location: true } });
    const loc = (farm.location && typeof farm.location === 'object' ? farm.location : {}) as Record<string, unknown>;
    const sr = await tx.serviceRequest.create({
      data: {
        farmer_id: farm.farmer_id, farm_id: farm.id, requested_by: req.user!.id, service_type: WORK_ORDER_TYPE[b.follow_up_type],
        title: `Drone finding follow-up: ${f.finding_type} (${m.mission_number})`.slice(0, 200),
        description: `Approved drone finding on ${farm.farmName} (${m.mission_number}): ${f.description}. This is evidence for a field check, not a diagnosis.${note ? ` Reviewer note: ${note}` : ''}`,
        request_number: `DRN-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`,
        status: 'pending', priority: 'medium', location: { ...loc, farm_name: farm.farmName } as Prisma.InputJsonValue, notes: '', attachments: [],
      },
    });
    srId = sr.id;
  }
  await tx.droneFinding.update({
    where: { id: f.id },
    data: { review_status: b.decision, reviewed_by: req.user!.id, reviewed_at: new Date(), review_note: note ?? null, follow_up_type: b.follow_up_type ?? null, service_request_id: srId },
  });
  await recordEvent(tx, m, 'finding_review', req.user!.id, note ?? null, { finding_id: f.id, decision: b.decision, service_request_id: srId });
  return `Finding ${b.decision}`;
}));

/** POST /missions/:id/review-complete { note? } — admin. processing → reviewed; no pending findings, no media still processing. */
router.post('/missions/:id/review-complete', ...action(['admin'], async (tx, m, req, errors) => {
  const note = optionalText(req.body ?? {}, 'note', 2000, errors);
  if (errors.length) return;
  if (m.status === 'processing') {
    const pending = await tx.droneFinding.count({ where: { mission_id: m.id, review_status: 'pending' } });
    if (pending) throw conflict(`${pending} finding(s) still need review`);
    const busy = await tx.mediaAsset.count({ where: { mission_id: m.id, processing_status: { in: ['stored', 'processing'] } } });
    if (busy) throw conflict(`${busy} media file(s) are still processing`);
  }
  await transition(tx, m, 'reviewed', 'review_complete', req.user!.id, note ?? null);
  return 'Mission reviewed';
}));

/** POST /missions/:id/deliver { note? } — admin. reviewed → delivered. */
router.post('/missions/:id/deliver', ...action(['admin'], async (tx, m, req, errors) => {
  const note = optionalText(req.body ?? {}, 'note', 2000, errors);
  if (errors.length) return;
  await transition(tx, m, 'delivered', 'deliver', req.user!.id, note ?? null, undefined, { delivered_at: new Date() });
  await notifyFarmOwnerAndAdmins(m.farm, {
    type: 'success', entity: 'drone_mission', related_id: m.id,
    title: `Drone mission results ready — ${m.mission_number}`,
    message: `The results for the drone mission over ${m.farm.farmName} are ready. Please review and accept them.`,
  }, { admins: false });
  return 'Mission delivered';
}));

/** POST /missions/:id/accept { note? } — farm owner or admin. delivered → accepted. */
router.post('/missions/:id/accept', ...action(['admin'], async (tx, m, req, errors) => {
  const note = optionalText(req.body ?? {}, 'note', 2000, errors);
  if (errors.length) return;
  await transition(tx, m, 'accepted', 'accept', req.user!.id, note ?? null, undefined, { accepted_at: new Date() });
  return 'Mission accepted';
}, { ownerAllowed: true }));

/** POST /missions/:id/reflight { reason } — admin. processing|reviewed|delivered → reflight_required. */
router.post('/missions/:id/reflight', ...action(['admin'], async (tx, m, req, errors) => {
  const reason = requiredText(req.body ?? {}, 'reason', 2000, errors);
  if (errors.length) return;
  await transition(tx, m, 'reflight_required', 'reflight', req.user!.id, reason!, undefined, { reflight_reason: reason });
  return 'Reflight required';
}));

/** POST /missions/:id/cancel { reason } — admin before delivery; farm owner or requesting VBA while requested/technically_reviewed/quoted. */
router.post('/missions/:id/cancel', ...action(['admin', 'agent', 'farmer'], async (tx, m, req, errors) => {
  const reason = requiredText(req.body ?? {}, 'reason', 2000, errors);
  if (errors.length) return;
  if (req.user!.role !== 'admin') {
    const mine = isOwner(req, m) || m.requested_by === req.user!.id;
    if (!mine) throw new TransitionError(403, 'Only the farm owner, the requester or an admin may cancel');
    if (!OWNER_CANCEL_STATES.includes(m.status)) throw new TransitionError(409, `The mission is ${m.status}; ask operations to cancel it`, m.status, TRANSITIONS[m.status]);
  }
  await transition(tx, m, 'cancelled', 'cancel', req.user!.id, reason!, undefined, { cancel_reason: reason, cancelled_at: new Date() });
  return 'Mission cancelled';
}));

export default router;
