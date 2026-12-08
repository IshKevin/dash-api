/**
 * Drone aircraft and pilots — admin CRUD (admin acts as dispatcher until a
 * role system exists). Pilot licence references are write-only (encrypted).
 * DELETE only when the record was never used by a mission or flight log;
 * otherwise retire it (status).
 */
import { Router, Response } from 'express';
import { DroneAircraft, DronePilot } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../../utils/responses';
import { Errors, SERIAL, isUniqueViolation, optionalDate, optionalText, requiredText } from '../iot/common';
import { encryptSecret } from '../../services/secretBox';

const router = Router();
const admins = authorize('admin');

function stringList(body: any, field: string, errors: Errors, max = 20): string[] | undefined {
  if (body[field] === undefined) return undefined;
  if (!Array.isArray(body[field]) || body[field].length > max || body[field].some((s: unknown) => typeof s !== 'string' || !s.trim() || s.length > 64)) {
    errors.push({ field, message: `${field} must be a list of at most ${max} ids` });
    return undefined;
  }
  return body[field].map((s: string) => s.trim());
}

// ── Aircraft ────────────────────────────────────────────────────────────────

const AIRCRAFT_STATUS = ['active', 'maintenance', 'retired'];

function aircraftFields(body: any, errors: Errors, creating: boolean) {
  const data: Record<string, unknown> = {};
  if (creating || body.serial !== undefined) {
    if (typeof body.serial !== 'string' || !SERIAL.test(body.serial.trim())) errors.push({ field: 'serial', message: 'serial must be 3-64 letters, digits, . _ -' });
    else data.serial = body.serial.trim();
  }
  if (creating || body.name !== undefined) data.name = requiredText(body, 'name', 120, errors);
  for (const [f, max] of [['manufacturer', 80], ['model', 80], ['regulatory_identifier', 80], ['firmware_version', 60], ['notes', 2000]] as const) {
    const v = optionalText(body, f, max, errors);
    if (v !== undefined) data[f] = v;
  }
  const batteries = stringList(body, 'battery_ids', errors);
  if (batteries) data.battery_ids = batteries;
  if (body.status !== undefined) {
    if (!AIRCRAFT_STATUS.includes(body.status)) errors.push({ field: 'status', message: `status must be one of ${AIRCRAFT_STATUS.join(', ')}` });
    else data.status = body.status;
  }
  const due = optionalDate(body, 'maintenance_due_at', errors, true);
  if (due !== undefined) data.maintenance_due_at = due;
  return data;
}

router.get('/aircraft', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where = req.query.status ? { status: String(req.query.status) as any } : {};
  sendSuccess(res, await prisma.droneAircraft.findMany({ where, orderBy: { name: 'asc' } }));
}));

router.get('/aircraft/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const a = await prisma.droneAircraft.findUnique({ where: { id: req.params.id } });
  if (!a) { sendNotFound(res, 'Aircraft not found'); return; }
  sendSuccess(res, a);
}));

router.post('/aircraft', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const data = aircraftFields(req.body ?? {}, errors, true);
  if (errors.length) { sendValidationError(res, errors); return; }
  try {
    sendCreated(res, await prisma.droneAircraft.create({ data: { ...(data as any), created_by: req.user!.id } }), 'Aircraft registered');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'An aircraft with this serial already exists', 409); return; }
    throw error;
  }
}));

router.patch('/aircraft/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const data = aircraftFields(req.body ?? {}, errors, false);
  if (errors.length) { sendValidationError(res, errors); return; }
  const a = await prisma.droneAircraft.findUnique({ where: { id: req.params.id } });
  if (!a) { sendNotFound(res, 'Aircraft not found'); return; }
  try {
    sendSuccess(res, await prisma.droneAircraft.update({ where: { id: a.id }, data: data as any }), 'Aircraft updated');
  } catch (error) {
    if (isUniqueViolation(error, 'serial')) { sendError(res, 'An aircraft with this serial already exists', 409); return; }
    throw error;
  }
}));

router.delete('/aircraft/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const a = await prisma.droneAircraft.findUnique({ where: { id: req.params.id }, include: { _count: { select: { missions: true, flight_logs: true } } } });
  if (!a) { sendNotFound(res, 'Aircraft not found'); return; }
  if (a._count.missions || a._count.flight_logs) { sendError(res, 'Aircraft has missions or flight logs; set status retired instead', 409); return; }
  await prisma.droneAircraft.delete({ where: { id: a.id } });
  sendSuccess(res, { id: a.id }, 'Aircraft deleted');
}));

// ── Pilots ──────────────────────────────────────────────────────────────────

const PILOT_STATUS = ['active', 'suspended', 'retired'];
type PilotRow = DronePilot & { user?: { full_name: string; email: string; phone: string | null; role: string } };

export function presentPilot(p: PilotRow) {
  const { licence_reference_encrypted, user, ...rest } = p;
  return {
    ...rest,
    full_name: user?.full_name,
    email: user?.email,
    phone: user?.phone ?? null,
    has_licence_reference: Boolean(licence_reference_encrypted),
    licence_valid: !p.licence_expires_at || p.licence_expires_at > new Date(),
  };
}

const pilotInclude = { user: { select: { full_name: true, email: true, phone: true, role: true } } } as const;

function pilotFields(body: any, errors: Errors) {
  const data: Record<string, unknown> = {};
  if (body.licence_reference !== undefined) {
    if (body.licence_reference === null || body.licence_reference === '') data.licence_reference_encrypted = null;
    else if (typeof body.licence_reference !== 'string' || body.licence_reference.length > 200) errors.push({ field: 'licence_reference', message: 'licence_reference must be text (max 200)' });
    else data.licence_reference_encrypted = encryptSecret(body.licence_reference.trim());
  }
  const exp = optionalDate(body, 'licence_expires_at', errors, true);
  if (exp !== undefined) data.licence_expires_at = exp;
  for (const [f, max] of [['qualification', 200], ['notes', 2000]] as const) {
    const v = optionalText(body, f, max, errors);
    if (v !== undefined) data[f] = v;
  }
  if (body.status !== undefined) {
    if (!PILOT_STATUS.includes(body.status)) errors.push({ field: 'status', message: `status must be one of ${PILOT_STATUS.join(', ')}` });
    else data.status = body.status;
  }
  return data;
}

router.get('/pilots', authenticate, admins, asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
  const rows = await prisma.dronePilot.findMany({ include: pilotInclude, orderBy: { created_at: 'asc' } });
  sendSuccess(res, rows.map(presentPilot));
}));

router.get('/pilots/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const p = await prisma.dronePilot.findUnique({ where: { id: req.params.id }, include: pilotInclude });
  if (!p) { sendNotFound(res, 'Pilot not found'); return; }
  sendSuccess(res, presentPilot(p));
}));

/** POST /api/drone/pilots { user_id (active admin or agent), licence_reference?, licence_expires_at?, qualification?, status?, notes? } */
router.post('/pilots', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const body = req.body ?? {};
  const errors: Errors = [];
  const data = pilotFields(body, errors);
  const user = typeof body.user_id === 'string' ? await prisma.user.findUnique({ where: { id: body.user_id }, select: { id: true, role: true, status: true } }) : null;
  if (!user || user.status !== 'active' || !['admin', 'agent'].includes(user.role)) errors.push({ field: 'user_id', message: 'user_id must be an active staff user (admin or agent)' });
  if (errors.length) { sendValidationError(res, errors); return; }
  try {
    const p = await prisma.dronePilot.create({ data: { ...(data as any), user_id: user!.id, created_by: req.user!.id }, include: pilotInclude });
    sendCreated(res, presentPilot(p), 'Pilot registered');
  } catch (error) {
    if (isUniqueViolation(error)) { sendError(res, 'This user is already a pilot', 409); return; }
    throw error;
  }
}));

router.patch('/pilots/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const errors: Errors = [];
  const data = pilotFields(req.body ?? {}, errors);
  if (errors.length) { sendValidationError(res, errors); return; }
  const p = await prisma.dronePilot.findUnique({ where: { id: req.params.id } });
  if (!p) { sendNotFound(res, 'Pilot not found'); return; }
  sendSuccess(res, presentPilot(await prisma.dronePilot.update({ where: { id: p.id }, data: data as any, include: pilotInclude })), 'Pilot updated');
}));

router.delete('/pilots/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const p = await prisma.dronePilot.findUnique({ where: { id: req.params.id }, include: { _count: { select: { missions: true, flight_logs: true } } } });
  if (!p) { sendNotFound(res, 'Pilot not found'); return; }
  if (p._count.missions || p._count.flight_logs) { sendError(res, 'Pilot has missions or flight logs; set status retired instead', 409); return; }
  await prisma.dronePilot.delete({ where: { id: p.id } });
  sendSuccess(res, { id: p.id }, 'Pilot deleted');
}));

export type { DroneAircraft };
export default router;
