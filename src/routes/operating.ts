import { Router, Response, Request, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authenticate, authorize, adminOnly } from '../middleware/auth';
import { AuthenticatedRequest } from '../types/auth';
import { sendSuccess, sendCreated, sendError, sendNotFound } from '../utils/responses';
import crypto from 'crypto';
import { encryptSecret } from '../services/secretBox';
import { getPrivateObjectStream, putObject } from '../config/storage';

const router = Router();
const wrap = (fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req as AuthenticatedRequest, res).catch(next);

type FarmGrantRole = 'owner' | 'manager' | 'finance' | 'agronomist' | 'dispatcher' | 'drone_pilot' | 'worker' | 'supervisor' | 'vba' | 'support' | 'iot_engineer';
const syncRoleLock = 1_369_905_221;

async function nextSyncRevision(tx: Prisma.TransactionClient): Promise<bigint> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(${syncRoleLock})`;
  await tx.$queryRaw`
    SELECT setval(
      '"FieldSyncRevision"',
      GREATEST((SELECT last_value FROM "FieldSyncRevision"), ${BigInt(Date.now())}),
      true
    )
  `;
  const [row] = await tx.$queryRaw<Array<{ revision: bigint }>>`
    SELECT nextval('"FieldSyncRevision"') AS revision
  `;
  return row.revision;
}

async function mayWriteFarm(
  req: AuthenticatedRequest,
  farmId: string,
  allowedRoles: FarmGrantRole[] = ['owner', 'manager', 'vba'],
) {
  if (req.user!.role === 'admin') return true;
  const grant = await prisma.roleGrant.findFirst({
    where: {
      user_id: req.user!.id, farm_id: farmId, status: 'active',
      OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      role: { in: allowedRoles },
    },
  });
  if (grant) return true;
  return Boolean(await prisma.farm.findFirst({ where: { id: farmId, farmer_id: req.user!.id } }));
}

async function hasEntitlement(farmId: string, feature: 'software_only' | 'iot' | 'cameras' | 'drone' | 'agronomy' | 'finance' | 'institution' | 'offline_sync' | 'reports' | 'workforce') {
  return Boolean(await prisma.featureEntitlement.findFirst({
    where: { farm_id: farmId, feature, status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
  }));
}

function monthlyDueDate(firstDue: Date, monthOffset: number): Date {
  const due = new Date(firstDue);
  const preferredDay = due.getUTCDate();
  due.setUTCDate(1);
  due.setUTCMonth(due.getUTCMonth() + monthOffset);
  const lastDay = new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 0)).getUTCDate();
  due.setUTCDate(Math.min(preferredDay, lastDay));
  return due;
}

router.get('/grants/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, {
    role_grants: await prisma.roleGrant.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }),
    entitlements: await prisma.featureEntitlement.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }),
    institution_grants: await prisma.institutionGrant.findMany({
      where: { farm_id: req.params.farmId },
      select: { id: true, institution_id: true, purpose: true, fields: true, status: true, expires_at: true, revoked_at: true },
      orderBy: { created_at: 'desc' },
    }),
  });
}));

router.post('/grants', authenticate, adminOnly, wrap(async (req, res) => {
  const { user_id, farm_id, role, expires_at } = req.body ?? {};
  if (!user_id || !role) { sendError(res, 'user_id and role are required', 400); return; }
  if (farm_id) {
    const farm = await prisma.farm.findUnique({ where: { id: farm_id } });
    if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  }
  const grant = await prisma.roleGrant.upsert({
    where: { user_id_farm_id_role: { user_id, farm_id: farm_id ?? null, role } },
    create: { user_id, farm_id: farm_id ?? null, role, granted_by: req.user!.id, expires_at: expires_at ? new Date(expires_at) : null },
    update: { status: 'active', expires_at: expires_at ? new Date(expires_at) : null, revoked_at: null, revoked_by: null, revoke_reason: null },
  });
  sendCreated(res, grant, 'Role grant created');
}));

router.post('/entitlements', authenticate, adminOnly, wrap(async (req, res) => {
  const { farm_id, feature, expires_at } = req.body ?? {};
  if (!farm_id || !feature) { sendError(res, 'farm_id and feature are required', 400); return; }
  const entitlement = await prisma.featureEntitlement.upsert({
    where: { farm_id_feature: { farm_id, feature } },
    create: { farm_id, feature, granted_by: req.user!.id, expires_at: expires_at ? new Date(expires_at) : null },
    update: { status: 'active', expires_at: expires_at ? new Date(expires_at) : null },
  });
  sendCreated(res, entitlement, 'Entitlement updated');
}));

router.post('/institution-grants', authenticate, adminOnly, wrap(async (req, res) => {
  const { institution_id, farm_id, purpose, fields, expires_at } = req.body ?? {};
  if (!institution_id || !farm_id || !purpose) { sendError(res, 'institution_id, farm_id and purpose are required', 400); return; }
  if (!Array.isArray(fields) || fields.length === 0) { sendError(res, 'fields must be a non-empty array', 400); return; }
  const allowedFields = new Set(['farmName', 'location', 'farm_size', 'crop_type', 'status', 'updated_at']);
  if (fields.some((field: unknown) => typeof field !== 'string' || !allowedFields.has(field))) {
    sendError(res, 'fields contains an unsupported field', 400); return;
  }
  const [farm, institution] = await Promise.all([
    prisma.farm.findUnique({ where: { id: farm_id }, select: { id: true } }),
    prisma.user.findUnique({ where: { id: institution_id }, select: { id: true, role: true } }),
  ]);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  if (!institution || institution.role !== 'institution') { sendError(res, 'A valid institution user is required', 400); return; }
  const expiry = expires_at ? new Date(expires_at) : null;
  if (expiry && (!Number.isFinite(expiry.getTime()) || expiry <= new Date())) { sendError(res, 'expires_at must be a future date', 400); return; }
  const grant = await prisma.institutionGrant.create({
    data: { institution_id, farm_id, purpose: String(purpose).trim(), fields, status: 'active', expires_at: expiry, approved_by: req.user!.id },
  });
  sendCreated(res, grant, 'Institution grant created');
}));

router.post('/institution-grants/:id/revoke', authenticate, adminOnly, wrap(async (req, res) => {
  const grant = await prisma.institutionGrant.update({
    where: { id: req.params.id },
    data: { status: 'revoked', revoked_at: new Date(), revoked_by: req.user!.id, revoke_reason: String(req.body?.reason || 'Revoked by administrator') },
  });
  sendSuccess(res, grant, 'Institution grant revoked');
}));

router.get('/institutions/:farmId/summary', authenticate, authorize('admin', 'institution'), wrap(async (req, res) => {
  const now = new Date();
  let grant: { fields: string[]; purpose: string; expires_at: Date | null } | null = null;
  if (req.user!.role !== 'admin') {
    grant = await prisma.institutionGrant.findFirst({
      where: { institution_id: req.user!.id, farm_id: req.params.farmId, status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
      select: { fields: true, purpose: true, expires_at: true },
      orderBy: { created_at: 'desc' },
    });
    if (!grant) { sendError(res, 'Access denied', 403); return; }
  }
  const farm = await prisma.farm.findUnique({ where: { id: req.params.farmId }, select: { id: true, farmName: true, location: true, farm_size: true, crop_type: true, status: true, updated_at: true } });
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  const allowed = req.user!.role === 'admin'
    ? ['farmName', 'location', 'farm_size', 'crop_type', 'status', 'updated_at']
    : grant!.fields;
  const filteredFarm = Object.fromEntries(Object.entries(farm).filter(([key]) => allowed.includes(key)));
  sendSuccess(res, {
    purpose_limited: true, purpose: grant?.purpose ?? 'administrative review', fields: allowed,
    grant_expires_at: grant?.expires_at ?? null, farm: filteredFarm,
    source_freshness: allowed.includes('updated_at') ? farm.updated_at : null, evidence_status: 'operator_review_required',
  });
}));

router.post('/workers', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor'), wrap(async (req, res) => {
  const { farm_id, full_name, phone, national_id } = req.body ?? {};
  if (!farm_id || !full_name) { sendError(res, 'farm_id and full_name are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'workforce')) && req.user!.role !== 'admin') { sendError(res, 'Workforce entitlement is not active', 403); return; }
  const idValue = national_id == null ? '' : String(national_id).trim();
  if (idValue.length > 100) { sendError(res, 'national_id is too long', 400); return; }
  const worker = await prisma.worker.create({
    data: { farm_id, full_name: String(full_name).trim(), phone: phone ? String(phone).trim() : null, national_id_encrypted: idValue ? encryptSecret(idValue) : null, created_by: req.user!.id },
    select: { id: true, farm_id: true, full_name: true, phone: true, status: true, created_at: true, national_id_encrypted: true },
  });
  const { national_id_encrypted, ...safeWorker } = worker;
  sendCreated(res, { ...safeWorker, has_national_id: Boolean(national_id_encrypted) }, 'Worker created');
}));

router.get('/workers/:farmId', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId, ['owner', 'manager', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  const workers = await prisma.worker.findMany({ where: { farm_id: req.params.farmId, status: 'active' }, select: { id: true, full_name: true, phone: true, status: true, created_at: true } });
  sendSuccess(res, workers);
}));

router.post('/attendance', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor'), wrap(async (req, res) => {
  const { worker_id, farm_id, department_id, checked_in_at, quantity, unit, notes } = req.body ?? {};
  if (!worker_id || !farm_id) { sendError(res, 'worker_id and farm_id are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  const worker = await prisma.worker.findFirst({ where: { id: worker_id, farm_id, status: 'active' }, select: { id: true } });
  if (!worker) { sendError(res, 'Worker does not belong to this farm or is inactive', 400); return; }
  if (!(await hasEntitlement(farm_id, 'workforce')) && req.user!.role !== 'admin') { sendError(res, 'Workforce entitlement is not active', 403); return; }
  if (department_id) {
    const department = await prisma.department.findFirst({ where: { id: department_id, farm_id }, select: { id: true } });
    if (!department) { sendError(res, 'Department does not belong to this farm', 400); return; }
  }
  const checkedInAt = checked_in_at ? new Date(checked_in_at) : new Date();
  const quantityValue = quantity == null ? null : Number(quantity);
  if (!Number.isFinite(checkedInAt.getTime()) || (quantityValue != null && (!Number.isFinite(quantityValue) || quantityValue < 0))) {
    sendError(res, 'checked_in_at and quantity must be valid nonnegative values', 400); return;
  }
  const attendance = await prisma.workerAttendance.create({
    data: { worker_id, farm_id, department_id: department_id || null, checked_in_at: checkedInAt, quantity: quantityValue, unit: unit || null, notes: notes || null },
  });
  sendCreated(res, attendance, 'Attendance recorded');
}));

router.post('/work-plans', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor'), wrap(async (req, res) => {
  const { farm_id, department_id, title, planned_for, notes, assignments } = req.body ?? {};
  if (!farm_id || !title || !planned_for) { sendError(res, 'farm_id, title and planned_for are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'workforce')) && req.user!.role !== 'admin') { sendError(res, 'Workforce entitlement is not active', 403); return; }
  const plannedDate = new Date(planned_for);
  if (!Number.isFinite(plannedDate.getTime()) || typeof title !== 'string' || title.trim().length > 240) {
    sendError(res, 'title and planned_for must be valid', 400); return;
  }
  if (department_id) {
    const department = await prisma.department.findFirst({ where: { id: department_id, farm_id }, select: { id: true } });
    if (!department) { sendError(res, 'Department does not belong to this farm', 400); return; }
  }
  if (assignments != null && !Array.isArray(assignments)) { sendError(res, 'assignments must be an array', 400); return; }
  const assignmentRows = Array.isArray(assignments) ? assignments : [];
  if (assignmentRows.some((assignment: any) => !assignment?.worker_id || typeof assignment.task !== 'string' || !assignment.task.trim() ||
      (assignment.quantity_target != null && (!Number.isFinite(Number(assignment.quantity_target)) || Number(assignment.quantity_target) < 0)))) {
    sendError(res, 'Each assignment requires a worker, task and optional nonnegative quantity_target', 400); return;
  }
  const workerIds = [...new Set(assignmentRows.map((assignment: any) => assignment.worker_id))];
  if (workerIds.length !== assignmentRows.length) { sendError(res, 'A worker may only be assigned once per work plan', 400); return; }
  if (workerIds.length) {
    const workers = await prisma.worker.findMany({ where: { id: { in: workerIds }, farm_id, status: 'active' }, select: { id: true } });
    if (workers.length !== workerIds.length) { sendError(res, 'All assigned workers must be active members of this farm', 400); return; }
  }
  const plan = await prisma.workPlan.create({
    data: {
      farm_id, department_id: department_id || null, title: title.trim(), planned_for: plannedDate, notes: notes || null, created_by: req.user!.id,
      assignments: { create: assignmentRows.map((a: any) => ({ worker_id: a.worker_id, task: a.task.trim(), quantity_target: a.quantity_target == null ? null : Number(a.quantity_target), unit: a.unit || null })) },
    },
    include: { assignments: true },
  });
  sendCreated(res, plan, 'Work plan created');
}));

router.post('/journals', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const { farm_id, reference, description, journal_date, currency, lines } = req.body ?? {};
  if (!farm_id || !reference || !description || !Array.isArray(lines) || lines.length < 2) { sendError(res, 'farm_id, reference, description and at least two lines are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  const amountsValid = lines.every((l: any) =>
    Number.isSafeInteger(l.debit_minor) && Number.isSafeInteger(l.credit_minor) &&
    l.debit_minor >= 0 && l.credit_minor >= 0 &&
    ((l.debit_minor > 0) !== (l.credit_minor > 0)) && Boolean(l.account_id));
  if (!amountsValid) { sendError(res, 'Each journal line must have a nonnegative amount on exactly one side', 400); return; }
  const debit = lines.reduce((sum: number, l: any) => sum + l.debit_minor, 0);
  const credit = lines.reduce((sum: number, l: any) => sum + l.credit_minor, 0);
  if (debit <= 0 || debit !== credit) { sendError(res, 'Journal is not balanced', 400); return; }
  const accountIds = [...new Set(lines.map((l: any) => l.account_id))];
  const accounts = await prisma.ledgerAccount.findMany({ where: { id: { in: accountIds }, farm_id, active: true }, select: { id: true, currency: true } });
  if (accounts.length !== accountIds.length || accounts.some((account) => account.currency !== (currency || 'RWF'))) {
    sendError(res, 'All journal accounts must be active farm accounts in the journal currency', 400); return;
  }
  if (!(await hasEntitlement(farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  const journal = await prisma.farmJournal.create({
    data: {
      farm_id, reference: String(reference), description: String(description), journal_date: journal_date ? new Date(journal_date) : new Date(),
      currency: currency || 'RWF', created_by: req.user!.id,
      lines: { create: lines.map((l: any) => ({ account_id: l.account_id, debit_minor: Number(l.debit_minor) || 0, credit_minor: Number(l.credit_minor) || 0, memo: l.memo || null })) },
    },
    include: { lines: true },
  });
  sendCreated(res, journal, 'Journal created');
}));

router.post('/journals/:id/post', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const journal = await prisma.farmJournal.findUnique({ where: { id: req.params.id } });
  if (!journal) { sendNotFound(res, 'Journal not found'); return; }
  if (!(await mayWriteFarm(req, journal.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(journal.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  if (journal.status !== 'draft') { sendError(res, 'Only draft journals can be posted', 409); return; }
  const result = await prisma.farmJournal.updateMany({
    where: { id: journal.id, status: 'draft' },
    data: { status: 'posted', posted_at: new Date(), posted_by: req.user!.id },
  });
  if (!result.count) { sendError(res, 'Journal was already changed', 409); return; }
  sendSuccess(res, await prisma.farmJournal.findUnique({ where: { id: journal.id }, include: { lines: true } }), 'Journal posted');
}));

router.post('/journals/:id/reverse', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const journal = await prisma.farmJournal.findUnique({ where: { id: req.params.id }, include: { lines: true } });
  if (!journal) { sendNotFound(res, 'Journal not found'); return; }
  if (!(await mayWriteFarm(req, journal.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(journal.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  if (journal.status !== 'posted') { sendError(res, 'Only posted journals can be reversed', 409); return; }
  try {
    const reversed = await prisma.$transaction(async (tx) => {
      const changed = await tx.farmJournal.updateMany({
        where: { id: journal.id, status: 'posted' },
        data: { status: 'reversed', reversed_at: new Date(), reversed_by: req.user!.id, reversed_reason: String(req.body?.reason || 'Corrective reversal') },
      });
      if (!changed.count) throw Object.assign(new Error('Journal was already changed'), { statusCode: 409 });
      const reference = `${journal.reference}-REV`;
      return tx.farmJournal.create({
        data: {
          farm_id: journal.farm_id, reference, description: `Reversal of ${journal.reference}`, status: 'posted',
          currency: journal.currency, journal_date: new Date(), posted_at: new Date(), posted_by: req.user!.id, created_by: req.user!.id,
          lines: { create: journal.lines.map((l) => ({ account_id: l.account_id, debit_minor: l.credit_minor, credit_minor: l.debit_minor, memo: 'Reversal' })) },
        },
        include: { lines: true },
      });
    });
    sendSuccess(res, reversed, 'Journal reversed');
  } catch (error: any) {
    if (error?.code === 'P2002') { sendError(res, 'A reversal already exists for this journal', 409); return; }
    throw error;
  }
}));

router.post('/loans', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const { farm_id, lender, principal_minor, annual_rate_bps, disbursed_at, first_due_at, schedule, notes } = req.body ?? {};
  if (!farm_id || typeof lender !== 'string' || !lender.trim() || !Number.isSafeInteger(principal_minor) ||
      principal_minor <= 0 || principal_minor > 2_147_483_647) { sendError(res, 'farm_id, lender and positive principal_minor are required', 400); return; }
  if (!Number.isInteger(Number(annual_rate_bps ?? 0)) || Number(annual_rate_bps ?? 0) < 0 || Number(annual_rate_bps ?? 0) > 100_000) {
    sendError(res, 'annual_rate_bps must be an integer from 0 to 100000', 400); return;
  }
  if (schedule != null && !Array.isArray(schedule)) { sendError(res, 'schedule must be an array', 400); return; }
  if (Array.isArray(schedule) && (schedule.length > 120 || schedule.some((item: any, index: number) =>
    !Number.isInteger(Number(item.installment ?? index + 1)) || Number(item.installment ?? index + 1) < 1 ||
    !Number.isFinite(new Date(item.due_at).getTime()) ||
    !Number.isSafeInteger(item.principal_minor) || item.principal_minor < 0 || item.principal_minor > 2_147_483_647 ||
    !Number.isSafeInteger(item.interest_minor) || item.interest_minor < 0 || item.interest_minor > 2_147_483_647))) {
    sendError(res, 'Schedule must contain at most 120 valid dated installments with nonnegative minor-unit amounts', 400); return;
  }
  if (Array.isArray(schedule) && schedule.length > 0) {
    const installments = schedule.map((item: any, index: number) => Number(item.installment ?? index + 1));
    if (new Set(installments).size !== installments.length ||
        schedule.reduce((sum: number, item: any) => sum + item.principal_minor, 0) !== principal_minor) {
      sendError(res, 'Schedule installments must be unique and principal must equal the loan principal', 400); return;
    }
  }
  const disbursedDate = disbursed_at ? new Date(disbursed_at) : null;
  const firstDueDate = first_due_at ? new Date(first_due_at) : null;
  if ((disbursedDate && !Number.isFinite(disbursedDate.getTime())) ||
      (firstDueDate && (!Number.isFinite(firstDueDate.getTime()) || firstDueDate <= new Date()))) {
    sendError(res, 'Loan dates must be valid and first_due_at must be in the future', 400); return;
  }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  const loan = await prisma.farmLoan.create({
    data: {
      farm_id, lender: lender.trim(), principal_minor, annual_rate_bps: Number(annual_rate_bps) || 0,
      disbursed_at: disbursedDate, first_due_at: firstDueDate,
      notes: notes || null, created_by: req.user!.id,
      schedules: { create: Array.isArray(schedule) ? schedule.map((s: any, i: number) => ({
        installment: Number(s.installment ?? i + 1), due_at: new Date(s.due_at),
        principal_minor: s.principal_minor, interest_minor: s.interest_minor,
      })) : [] },
    },
    include: { schedules: true },
  });
  sendCreated(res, loan, 'Loan created');
}));

router.post('/loans/:id/activate', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const { installments, first_due_at } = req.body ?? {};
  const firstDue = new Date(first_due_at);
  if (!Number.isInteger(installments) || installments < 1 || installments > 120 || !Number.isFinite(firstDue.getTime()) || firstDue <= new Date()) {
    sendError(res, '1-120 installments and a future first_due_at are required', 400); return;
  }
  const loan = await prisma.farmLoan.findUnique({ where: { id: req.params.id }, include: { schedules: true } });
  if (!loan) { sendNotFound(res, 'Loan not found'); return; }
  if (!(await mayWriteFarm(req, loan.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(loan.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  if (loan.status !== 'proposed') { sendError(res, 'Only proposed loans can be activated', 409); return; }
  if (loan.schedules.length && (loan.schedules.length !== installments ||
      loan.schedules.reduce((sum, item) => sum + item.principal_minor, 0) !== loan.principal_minor)) {
    sendError(res, 'Existing schedule must match the installment count and loan principal', 400); return;
  }
  let balance = loan.principal_minor;
  const schedule = loan.schedules.length ? [] : Array.from({ length: installments }, (_, index) => {
    const dueAt = monthlyDueDate(firstDue, index);
    const principal = index === installments - 1 ? balance : Math.floor(loan.principal_minor / installments);
    const interest = Math.round(balance * loan.annual_rate_bps / 120_000);
    balance -= principal;
    return { installment: index + 1, due_at: dueAt, principal_minor: principal, interest_minor: interest };
  });
  try {
    const activated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FarmLoan" WHERE id = ${loan.id} FOR UPDATE`;
      const latest = await tx.farmLoan.findUnique({ where: { id: loan.id }, select: { status: true } });
      if (latest?.status !== 'proposed') throw Object.assign(new Error('Loan was already activated'), { statusCode: 409 });
      if (schedule.length) await tx.loanRepayment.createMany({ data: schedule.map((item) => ({ loan_id: loan.id, ...item })) });
      const changed = await tx.farmLoan.updateMany({
        where: { id: loan.id, status: 'proposed' },
        data: {
          status: 'active', disbursed_at: new Date(),
          first_due_at: loan.schedules.length
            ? [...loan.schedules].sort((a, b) => a.installment - b.installment)[0].due_at
            : firstDue,
        },
      });
      if (!changed.count) throw Object.assign(new Error('Loan was already activated'), { statusCode: 409 });
      return tx.farmLoan.findUnique({
        where: { id: loan.id }, include: { schedules: { orderBy: { installment: 'asc' } } },
      });
    });
    sendSuccess(res, activated, 'Loan activated with repayment schedule');
  } catch (error: any) {
    if (error?.statusCode === 409) { sendError(res, error.message, 409); return; }
    throw error;
  }
}));

router.get('/finance/:farmId/accounts', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.ledgerAccount.findMany({ where: { farm_id: req.params.farmId, active: true }, orderBy: { code: 'asc' } }));
}));

router.post('/finance/:farmId/accounts', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farmId, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  if (!req.body?.code || !req.body?.name || !req.body?.type) { sendError(res, 'code, name and type are required', 400); return; }
  if (!['asset', 'liability', 'income', 'expense', 'equity'].includes(req.body.type) ||
      typeof req.body.code !== 'string' || typeof req.body.name !== 'string') {
    sendError(res, 'Account type, code and name are invalid', 400); return;
  }
  const account = await prisma.ledgerAccount.create({
    data: { farm_id: farmId, code: String(req.body.code), name: String(req.body.name), type: req.body.type, currency: req.body.currency || 'RWF' },
  });
  sendCreated(res, account, 'Ledger account created');
}));

router.get('/finance/:farmId/journals', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmJournal.findMany({ where: { farm_id: farmId }, include: { lines: true }, orderBy: { journal_date: 'desc' } }));
}));

router.get('/finance/:farmId/loans', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmLoan.findMany({
    where: { farm_id: farmId }, include: { schedules: { orderBy: { installment: 'asc' } }, payments: { orderBy: { paid_at: 'desc' } } },
    orderBy: { created_at: 'desc' },
  }));
}));

router.post('/ph-rounds', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const { farm_id, round_number, sites } = req.body ?? {};
  if (!farm_id || !round_number || !Array.isArray(sites)) { sendError(res, 'farm_id, round_number and sites are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'agronomist', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'agronomy')) && req.user!.role !== 'admin') { sendError(res, 'Agronomy entitlement is not active', 403); return; }
  if (sites.length !== 24 || new Set(sites.map((site: any) => Number(site.site_number))).size !== 24 ||
      sites.some((site: any) => !Number.isInteger(Number(site.site_number)) || Number(site.site_number) < 1 || Number(site.site_number) > 24)) {
    sendError(res, 'A pH round requires each of the 24 numbered sites exactly once', 400); return;
  }
  if (sites.some((site: any) => {
    const hasLat = site.latitude != null;
    const hasLon = site.longitude != null;
    return hasLat !== hasLon || (hasLat && (!Number.isFinite(Number(site.latitude)) || Number(site.latitude) < -90 || Number(site.latitude) > 90 ||
      !Number.isFinite(Number(site.longitude)) || Number(site.longitude) < -180 || Number(site.longitude) > 180));
  })) { sendError(res, 'Each site must have either no coordinates or a valid latitude/longitude pair', 400); return; }
  const round = await prisma.phRound.create({
    data: {
      farm_id, round_number: String(round_number), status: 'in_progress', started_at: new Date(), created_by: req.user!.id,
      sites: { create: sites.map((site: any) => ({
        site_number: Number(site.site_number),
        latitude: site.latitude == null ? null : Number(site.latitude),
        longitude: site.longitude == null ? null : Number(site.longitude),
        geometry: site.geometry || null,
      })) },
    },
    include: { sites: true },
  });
  sendCreated(res, round, 'pH round started');
}));

router.post('/ph-rounds/:id/samples', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const round = await prisma.phRound.findUnique({ where: { id: req.params.id } });
  if (!round) { sendNotFound(res, 'pH round not found'); return; }
  if (!(await mayWriteFarm(req, round.farm_id, ['owner', 'manager', 'agronomist', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(round.farm_id, 'agronomy')) && req.user!.role !== 'admin') { sendError(res, 'Agronomy entitlement is not active', 403); return; }
  const { site_number, ph_value, observed_at, instrument, evidence_asset_id } = req.body ?? {};
  if (!Number.isInteger(Number(site_number)) || !Number.isFinite(Number(ph_value)) || Number(ph_value) < 0 || Number(ph_value) > 14) {
    sendError(res, 'site_number and pH value from 0 to 14 are required', 400); return;
  }
  if (round.status === 'completed' || round.status === 'rejected') { sendError(res, 'This pH round is no longer editable', 409); return; }
  const observedAt = observed_at ? new Date(observed_at) : new Date();
  if (!Number.isFinite(observedAt.getTime())) { sendError(res, 'observed_at must be a valid date', 400); return; }
  try {
    const sample = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PhRound" WHERE id = ${round.id} FOR UPDATE`;
      const currentRound = await tx.phRound.findUnique({ where: { id: round.id }, select: { status: true } });
      if (!currentRound || currentRound.status === 'completed' || currentRound.status === 'rejected') {
        throw Object.assign(new Error('This pH round is no longer editable'), { statusCode: 409 });
      }
      const site = await tx.phSite.findUnique({
        where: { round_id_site_number: { round_id: round.id, site_number: Number(site_number) } },
      });
      if (!site) throw Object.assign(new Error('pH site not found'), { statusCode: 404 });
      if (evidence_asset_id) {
        const asset = await tx.mediaAsset.findFirst({
          where: { id: evidence_asset_id, farm_id: round.farm_id, deleted_at: null }, select: { id: true },
        });
        if (!asset) throw Object.assign(new Error('Evidence asset does not belong to this farm'), { statusCode: 400 });
      }
      return tx.phSample.create({
        data: {
          site_id: site.id, ph_value: Number(ph_value), observed_at: observedAt,
          instrument: instrument == null ? null : String(instrument).slice(0, 120),
          evidence_asset_id: evidence_asset_id || null, recorded_by: req.user!.id,
        },
      });
    });
    sendCreated(res, sample, 'pH sample recorded');
  } catch (error: any) {
    if ([400, 404, 409].includes(error?.statusCode)) { sendError(res, error.message, error.statusCode); return; }
    throw error;
  }
}));

router.post('/ph-rounds/:id/complete', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const round = await prisma.phRound.findUnique({ where: { id: req.params.id }, include: { sites: { include: { samples: true } } } });
  if (!round) { sendNotFound(res, 'pH round not found'); return; }
  if (!(await mayWriteFarm(req, round.farm_id, ['owner', 'manager', 'agronomist', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (round.status === 'completed' || round.status === 'rejected') { sendError(res, 'This pH round is no longer editable', 409); return; }
  if (!(await hasEntitlement(round.farm_id, 'agronomy')) && req.user!.role !== 'admin') { sendError(res, 'Agronomy entitlement is not active', 403); return; }
  try {
    const completed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PhRound" WHERE id = ${round.id} FOR UPDATE`;
      const current = await tx.phRound.findUnique({
        where: { id: round.id }, include: { sites: { include: { samples: true } } },
      });
      if (!current || current.status === 'completed' || current.status === 'rejected') {
        throw Object.assign(new Error('This pH round is no longer editable'), { statusCode: 409 });
      }
      if (current.sites.length !== 24) throw Object.assign(new Error('A pH round requires exactly 24 sites'), { statusCode: 400 });
      const valid = current.sites.filter((site) => site.samples.some((sample) =>
        sample.quality_status !== 'rejected' && Number.isFinite(sample.ph_value))).length;
      if (valid !== 24) throw Object.assign(new Error(`Only ${valid} of 24 sites have valid samples`), { statusCode: 400 });
      await tx.phRound.update({ where: { id: current.id }, data: { status: 'completed', completed_at: new Date() } });
      return tx.phRound.findUnique({ where: { id: current.id } });
    });
    sendSuccess(res, completed, 'pH round completed');
  } catch (error: any) {
    if ([400, 409].includes(error?.statusCode)) { sendError(res, error.message, error.statusCode); return; }
    throw error;
  }
}));

router.post('/recommendations', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'agronomist'), wrap(async (req, res) => {
  const { farm_id, title, recommendation, rule_version, evidence_event_ids, finding_id } = req.body ?? {};
  if (!farm_id || !title || !recommendation || !rule_version) { sendError(res, 'farm_id, title, recommendation and rule_version are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id, ['owner', 'manager', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  const item = await prisma.agronomyRecommendation.create({
    data: { farm_id, title: String(title), recommendation: String(recommendation), rule_version: String(rule_version),
      evidence_event_ids: Array.isArray(evidence_event_ids) ? evidence_event_ids.map(String) : [], finding_id: finding_id || null, created_by: req.user!.id },
  });
  sendCreated(res, item, 'Recommendation proposed');
}));

router.post('/recommendations/:id/decision', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'agronomist'), wrap(async (req, res) => {
  const item = await prisma.agronomyRecommendation.findUnique({ where: { id: req.params.id } });
  if (!item) { sendNotFound(res, 'Recommendation not found'); return; }
  if (!(await mayWriteFarm(req, item.farm_id, ['owner', 'manager', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!['approved', 'rejected'].includes(req.body?.status)) { sendError(res, 'status must be approved or rejected', 400); return; }
  if (item.status !== 'proposed') { sendError(res, 'Only proposed recommendations can be decided', 409); return; }
  const result = await prisma.agronomyRecommendation.updateMany({
    where: { id: item.id, status: 'proposed' },
    data: { status: req.body.status, decided_by: req.user!.id, decided_at: new Date(), decision_note: req.body.note || null },
  });
  if (!result.count) { sendError(res, 'Recommendation was already decided', 409); return; }
  const decision = await prisma.agronomyRecommendation.findUnique({ where: { id: item.id } });
  sendSuccess(res, decision, 'Recommendation decision recorded');
}));

const workflowKinds = new Set([
  'standard', 'corrective_action', 'insurance_policy', 'farm_incident', 'crop_cycle',
  'sampling_site', 'agronomy_followup', 'worker_wage',
]);

function workflowGrantRoles(kind: string, action: 'read' | 'create' | 'transition' = 'read'): FarmGrantRole[] {
  if (kind === 'worker_wage') {
    return action === 'create'
      ? ['owner', 'manager', 'supervisor', 'vba']
      : ['owner', 'manager', 'finance'];
  }
  return ['owner', 'manager', 'agronomist', 'supervisor', 'vba'];
}

router.get('/workflows/:farmId/:kind', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager', 'supervisor', 'agronomist', 'institution'), wrap(async (req, res) => {
  const { farmId, kind } = req.params;
  if (!workflowKinds.has(kind)) { sendError(res, 'Unsupported workflow kind', 400); return; }
  if (!(await mayWriteFarm(req, farmId, workflowGrantRoles(kind))) && req.user!.role !== 'institution') { sendError(res, 'Access denied', 403); return; }
  if (req.user!.role === 'institution') { sendError(res, 'Institution access is limited to the purpose-filtered farm summary', 403); return; }
  sendSuccess(res, await prisma.farmWorkflowRecord.findMany({
    where: { farm_id: farmId, kind }, orderBy: [{ due_at: 'asc' }, { created_at: 'desc' }], take: 500,
  }));
}));

router.post('/workflows/:farmId/:kind', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const { farmId, kind } = req.params;
  const { title, payload = {}, due_at } = req.body ?? {};
  if (!workflowKinds.has(kind)) { sendError(res, 'Unsupported workflow kind', 400); return; }
  if (!(await mayWriteFarm(req, farmId, workflowGrantRoles(kind, 'create')))) { sendError(res, 'Access denied', 403); return; }
  if (!title || typeof title !== 'string' || title.trim().length > 240) { sendError(res, 'A title up to 240 characters is required', 400); return; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { sendError(res, 'payload must be an object', 400); return; }
  if (due_at && !Number.isFinite(new Date(due_at).getTime())) { sendError(res, 'due_at must be a valid date', 400); return; }
  if (kind === 'worker_wage') {
    if (!payload.worker_id || !Number.isSafeInteger(payload.amount_minor) || payload.amount_minor <= 0 || payload.amount_minor > 2_147_483_647) {
      sendError(res, 'worker wages require worker_id and a positive amount_minor', 400); return;
    }
    if (!(await hasEntitlement(farmId, 'workforce')) && req.user!.role !== 'admin') { sendError(res, 'Workforce entitlement is not active', 403); return; }
    const worker = await prisma.worker.findFirst({ where: { id: payload.worker_id, farm_id: farmId, status: 'active' }, select: { id: true } });
    if (!worker) { sendError(res, 'Worker does not belong to this farm or is inactive', 400); return; }
  }
  if (kind === 'crop_cycle' && (!payload.crop_type || !payload.planting_date)) {
    sendError(res, 'Crop cycles require crop_type and planting_date', 400); return;
  }
  if (kind === 'crop_cycle' && !Number.isFinite(new Date(payload.planting_date).getTime())) {
    sendError(res, 'planting_date must be a valid date', 400); return;
  }
  if (kind === 'sampling_site') {
    const latitude = Number(payload.latitude);
    const longitude = Number(payload.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      sendError(res, 'Sampling sites require valid latitude and longitude coordinates', 400); return;
    }
    if (payload.crop_cycle_id) {
      const cycle = await prisma.farmWorkflowRecord.findFirst({
        where: { id: String(payload.crop_cycle_id), farm_id: farmId, kind: 'crop_cycle' }, select: { id: true },
      });
      if (!cycle) { sendError(res, 'Crop cycle does not belong to this farm', 400); return; }
    }
  }
  const record = await prisma.farmWorkflowRecord.create({
    data: {
      farm_id: farmId, kind, title: title.trim(), status: kind === 'worker_wage' ? 'pending_approval' : 'open',
      payload, due_at: due_at ? new Date(due_at) : null, created_by: req.user!.id,
    },
  });
  sendCreated(res, record, `${kind.split('_').join(' ')} created`);
}));

router.post('/workflows/:id/transition', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const record = await prisma.farmWorkflowRecord.findUnique({ where: { id: req.params.id } });
  if (!record) { sendNotFound(res, 'Workflow record not found'); return; }
  if (!(await mayWriteFarm(req, record.farm_id, workflowGrantRoles(record.kind, 'transition')))) { sendError(res, 'Access denied', 403); return; }
  if (record.kind === 'worker_wage' && !(await hasEntitlement(record.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  const nextStatus = req.body?.status;
  const allowed: Record<string, string[]> = {
    open: ['in_progress', 'approved', 'rejected', 'completed', 'closed'],
    in_progress: ['approved', 'rejected', 'rework', 'completed', 'closed'],
    rework: ['in_progress', 'completed'],
    pending_approval: ['approved', 'rejected'],
    approved: ['paid', 'in_progress', 'completed', 'closed'],
    rejected: ['open', 'in_progress'],
  };
  const allowedWageTransitions: Record<string, string[]> = {
    pending_approval: ['approved', 'rejected'],
    approved: ['paid'],
  };
  const permittedStatuses = record.kind === 'worker_wage' ? allowedWageTransitions : allowed;
  if (!permittedStatuses[record.status]?.includes(nextStatus)) {
    sendError(res, `Cannot transition ${record.kind} from ${record.status} to ${String(nextStatus)}`, 409); return;
  }
  const incomingPayload = req.body?.payload ?? {};
  if (!incomingPayload || typeof incomingPayload !== 'object' || Array.isArray(incomingPayload)) {
    sendError(res, 'payload must be an object', 400); return;
  }
  if (record.kind === 'worker_wage' && nextStatus === 'paid' &&
      (typeof incomingPayload.payment_reference !== 'string' || !incomingPayload.payment_reference.trim() ||
       !incomingPayload.expense_account_id || !incomingPayload.cash_account_id)) {
    sendError(res, 'Payment reference, expense account and cash account are required to pay a wage', 400); return;
  }
  if (record.kind === 'worker_wage' && ('worker_id' in incomingPayload || 'amount_minor' in incomingPayload)) {
    sendError(res, 'Worker and wage amount cannot be changed during status transitions', 400); return;
  }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const mergedPayload = { ...(record.payload as Record<string, unknown>), ...incomingPayload };
      const terminal = ['completed', 'closed', 'paid', 'rejected'].includes(nextStatus);
      const changed = await tx.farmWorkflowRecord.updateMany({
        where: { id: record.id, status: record.status },
        data: {
          status: nextStatus, payload: mergedPayload,
          closed_at: terminal ? new Date() : null, closed_by: terminal ? req.user!.id : null,
        },
      });
      if (!changed.count) throw Object.assign(new Error('Workflow was already changed'), { statusCode: 409 });

      if (record.kind === 'worker_wage' && nextStatus === 'paid') {
        const amountMinor = Number((record.payload as Record<string, unknown>).amount_minor);
        const accounts = await tx.ledgerAccount.findMany({
          where: { id: { in: [incomingPayload.expense_account_id, incomingPayload.cash_account_id] }, farm_id: record.farm_id, active: true },
        });
        const expense = accounts.find((account) => account.id === incomingPayload.expense_account_id);
        const cash = accounts.find((account) => account.id === incomingPayload.cash_account_id);
        if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 2_147_483_647 ||
            !expense || expense.type !== 'expense' || !cash || cash.type !== 'asset' || expense.currency !== cash.currency) {
          throw Object.assign(new Error('Wage payment requires a farm expense account and a same-currency asset account'), { statusCode: 400 });
        }
        const journalRef = `WAGE-${record.id.slice(0, 8)}-${String(incomingPayload.payment_reference).trim()}`;
        await tx.farmJournal.create({
          data: {
            farm_id: record.farm_id, reference: journalRef, description: `Worker wage: ${record.title}`,
            status: 'posted', currency: expense.currency, journal_date: new Date(), posted_at: new Date(), posted_by: req.user!.id,
            created_by: req.user!.id,
            lines: { create: [
              { account_id: expense.id, debit_minor: amountMinor, credit_minor: 0, memo: 'Wage expense' },
              { account_id: cash.id, debit_minor: 0, credit_minor: amountMinor, memo: `Payment ${String(incomingPayload.payment_reference).trim()}` },
            ] },
          },
        });
      }
      return tx.farmWorkflowRecord.findUnique({ where: { id: record.id } });
    });
    sendSuccess(res, updated, 'Workflow updated');
  } catch (error: any) {
    if (error?.code === 'P2002') { sendError(res, 'A payment with that reference already exists', 409); return; }
    if (error?.statusCode === 400 || error?.statusCode === 409) { sendError(res, error.message, error.statusCode); return; }
    throw error;
  }
}));

router.get('/ph-rounds/:id', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const round = await prisma.phRound.findUnique({ where: { id: req.params.id }, include: { sites: { include: { samples: true }, orderBy: { site_number: 'asc' } } } });
  if (!round) { sendNotFound(res, 'pH round not found'); return; }
  if (!(await mayWriteFarm(req, round.farm_id, ['owner', 'manager', 'agronomist', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, round);
}));

router.post('/loans/:id/repayments', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const { amount_minor, payment_reference, cash_account_id, principal_account_id, interest_account_id } = req.body ?? {};
  if (!Number.isSafeInteger(amount_minor) || amount_minor <= 0 || amount_minor > 2_147_483_647 ||
      typeof payment_reference !== 'string' || !payment_reference.trim() || payment_reference.trim().length > 160) {
    sendError(res, 'A positive amount_minor and payment_reference are required', 400); return;
  }
  if (!cash_account_id || !principal_account_id) {
    sendError(res, 'Cash and loan principal ledger account IDs are required for repayment accounting', 400); return;
  }
  const loan = await prisma.farmLoan.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true } });
  if (!loan) { sendNotFound(res, 'Loan not found'); return; }
  if (!(await mayWriteFarm(req, loan.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(loan.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  try {
    const payment = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FarmLoan" WHERE id = ${loan.id} FOR UPDATE`;
      const currentLoan = await tx.farmLoan.findUnique({
        where: { id: loan.id }, include: { schedules: { orderBy: [{ due_at: 'asc' }, { installment: 'asc' }] } },
      });
      if (!currentLoan || currentLoan.status !== 'active') {
        throw Object.assign(new Error('Only active loans can receive repayments'), { statusCode: 409 });
      }
      const remaining = currentLoan.schedules.reduce((sum, item) => sum + item.principal_minor + item.interest_minor - item.paid_minor, 0);
      if (!currentLoan.schedules.length || amount_minor > remaining) {
        throw Object.assign(new Error('Repayment exceeds scheduled outstanding balance'), { statusCode: 400 });
      }
      let unallocated = amount_minor;
      let interestPaid = 0;
      let principalPaid = 0;
      const allocations: Array<{ id: string; paid_minor: number; status: string }> = [];
      for (const installment of currentLoan.schedules) {
        if (unallocated <= 0) break;
        const due = installment.principal_minor + installment.interest_minor - installment.paid_minor;
        if (due <= 0) continue;
        const applied = Math.min(due, unallocated);
        const interestRemaining = Math.max(0, installment.interest_minor - installment.paid_minor);
        const interestPart = Math.min(applied, interestRemaining);
        interestPaid += interestPart;
        principalPaid += applied - interestPart;
        allocations.push({
          id: installment.id, paid_minor: installment.paid_minor + applied,
          status: installment.paid_minor + applied >= installment.principal_minor + installment.interest_minor ? 'paid' : 'partial',
        });
        unallocated -= applied;
      }
      if (cash_account_id === principal_account_id || (interestPaid > 0 &&
          (!interest_account_id || interest_account_id === cash_account_id || interest_account_id === principal_account_id))) {
        throw Object.assign(new Error('Cash, principal and interest accounts must be distinct when used'), { statusCode: 400 });
      }
      const accountIds = [cash_account_id, principal_account_id, ...(interestPaid > 0 ? [interest_account_id] : [])];
      const ledgerAccounts = await tx.ledgerAccount.findMany({
        where: { id: { in: accountIds }, farm_id: currentLoan.farm_id, active: true },
      });
      const cashAccount = ledgerAccounts.find((account) => account.id === cash_account_id);
      const principalAccount = ledgerAccounts.find((account) => account.id === principal_account_id);
      const interestAccount = interestPaid > 0 ? ledgerAccounts.find((account) => account.id === interest_account_id) : null;
      if (!cashAccount || cashAccount.type !== 'asset' || !principalAccount || principalAccount.type !== 'liability' ||
          (interestPaid > 0 && (!interestAccount || interestAccount.type !== 'expense')) ||
          ledgerAccounts.some((account) => account.currency !== currentLoan.currency)) {
        throw Object.assign(new Error('Repayment accounts must be same-currency farm accounts (cash asset, loan liability, interest expense)'), { statusCode: 400 });
      }
      for (const allocation of allocations) {
        await tx.loanRepayment.update({ where: { id: allocation.id }, data: { paid_minor: allocation.paid_minor, status: allocation.status, paid_at: allocation.status === 'paid' ? new Date() : null } });
      }
      const journalReference = `LOAN-PAY-${currentLoan.id.slice(0, 8)}-${payment_reference.trim()}`;
      const journalLines = [
        { account_id: cashAccount.id, debit_minor: 0, credit_minor: amount_minor, memo: `Loan payment ${payment_reference.trim()}` },
        ...(principalPaid > 0 ? [{ account_id: principalAccount.id, debit_minor: principalPaid, credit_minor: 0, memo: 'Principal repayment' }] : []),
        ...(interestPaid > 0 && interestAccount ? [{ account_id: interestAccount.id, debit_minor: interestPaid, credit_minor: 0, memo: 'Interest expense' }] : []),
      ];
      const journal = await tx.farmJournal.create({
        data: {
          farm_id: currentLoan.farm_id, reference: journalReference, description: `Repayment for ${currentLoan.lender}`,
          status: 'posted', currency: currentLoan.currency, journal_date: new Date(), posted_at: new Date(), posted_by: req.user!.id,
          created_by: req.user!.id, lines: { create: journalLines },
        },
      });
      const created = await tx.loanPayment.create({
        data: {
          farm_id: currentLoan.farm_id, loan_id: currentLoan.id, amount_minor, principal_minor: principalPaid,
          interest_minor: interestPaid, payment_reference: payment_reference.trim(), journal_id: journal.id, recorded_by: req.user!.id,
        },
      });
      const updatedSchedules = await tx.loanRepayment.findMany({ where: { loan_id: currentLoan.id } });
      if (updatedSchedules.every((item) => item.paid_minor >= item.principal_minor + item.interest_minor)) {
        await tx.farmLoan.update({ where: { id: currentLoan.id }, data: { status: 'settled' } });
      }
      return created;
    });
    sendCreated(res, payment, 'Repayment recorded');
  } catch (error: any) {
    if (error?.code === 'P2002') { sendError(res, 'Payment reference already exists for this farm', 409); return; }
    if (error?.statusCode === 400 || error?.statusCode === 409) { sendError(res, error.message, error.statusCode); return; }
    throw error;
  }
}));

router.get('/loans/:id/payments', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const loan = await prisma.farmLoan.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true } });
  if (!loan) { sendNotFound(res, 'Loan not found'); return; }
  if (!(await mayWriteFarm(req, loan.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.loanPayment.findMany({ where: { loan_id: loan.id }, orderBy: { paid_at: 'desc' } }));
}));

router.post('/loans/:id/default', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const loan = await prisma.farmLoan.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true } });
  if (!loan) { sendNotFound(res, 'Loan not found'); return; }
  if (!(await mayWriteFarm(req, loan.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(loan.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FarmLoan" WHERE id = ${loan.id} FOR UPDATE`;
      const current = await tx.farmLoan.findUnique({ where: { id: loan.id }, include: { schedules: true } });
      if (!current || current.status !== 'active' || !current.schedules.some((item) => item.status !== 'paid' && item.due_at < new Date())) {
        throw Object.assign(new Error('Only active loans with overdue installments can be defaulted'), { statusCode: 409 });
      }
      return tx.farmLoan.update({ where: { id: loan.id }, data: { status: 'defaulted' } });
    });
    sendSuccess(res, updated, 'Loan marked defaulted');
  } catch (error: any) {
    if (error?.statusCode === 409) { sendError(res, error.message, 409); return; }
    throw error;
  }
}));

router.post('/loans/:id/recalculate', authenticate, authorize('admin', 'agent', 'farmer', 'finance', 'manager'), wrap(async (req, res) => {
  const loan = await prisma.farmLoan.findUnique({ where: { id: req.params.id }, select: { id: true, farm_id: true } });
  if (!loan) { sendNotFound(res, 'Loan not found'); return; }
  if (!(await mayWriteFarm(req, loan.farm_id, ['owner', 'manager', 'finance']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(loan.farm_id, 'finance')) && req.user!.role !== 'admin') { sendError(res, 'Finance entitlement is not active', 403); return; }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FarmLoan" WHERE id = ${loan.id} FOR UPDATE`;
      const current = await tx.farmLoan.findUnique({
        where: { id: loan.id },
        include: { schedules: { orderBy: { due_at: 'asc' } }, payments: true },
      });
      if (!current || !['active', 'defaulted'].includes(current.status)) {
        throw Object.assign(new Error('Only active or defaulted loans can be recalculated'), { statusCode: 409 });
      }
      const future = current.schedules.filter((item) => item.due_at >= new Date() && item.paid_minor === 0);
      if (!future.length) throw Object.assign(new Error('No future unpaid installments to recalculate'), { statusCode: 409 });
      let balance = Math.max(0, current.principal_minor - current.payments.reduce((sum, payment) => sum + payment.principal_minor, 0));
      const rows = [];
      for (let i = 0; i < future.length; i++) {
        const row = future[i];
        const previousDue = i === 0 ? new Date() : future[i - 1].due_at;
        const days = Math.max(1, Math.ceil((row.due_at.getTime() - previousDue.getTime()) / 86_400_000));
        const principal = i === future.length - 1 ? balance : Math.min(balance, Math.floor(balance / (future.length - i)));
        const interest = Math.round(balance * current.annual_rate_bps * days / 3_650_000);
        balance -= principal;
        rows.push(await tx.loanRepayment.update({
          where: { id: row.id }, data: { principal_minor: principal, interest_minor: interest, status: 'scheduled' },
        }));
      }
      return rows;
    });
    sendSuccess(res, { installments: updated, recalculated_at: new Date().toISOString() }, 'Future installments recalculated');
  } catch (error: any) {
    if (error?.statusCode === 409) { sendError(res, error.message, 409); return; }
    throw error;
  }
}));

router.post('/drone/:missionId/process', authenticate, authorize('admin', 'agent', 'manager', 'dispatcher', 'drone_pilot'), wrap(async (req, res) => {
  const mission = await prisma.droneMission.findUnique({ where: { id: req.params.missionId }, include: { farm: true } });
  if (!mission) { sendNotFound(res, 'Drone mission not found'); return; }
  if (!(await mayWriteFarm(req, mission.farm_id, ['owner', 'manager', 'dispatcher', 'drone_pilot', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  const kind = req.body?.kind === 'georeferenced_mosaic'
    ? 'georeferenced_mosaic'
    : req.body?.kind === 'orthomosaic'
      ? 'orthomosaic'
      : 'contact_sheet';
  const jobType = kind === 'georeferenced_mosaic'
    ? 'drone.georeferenced_mosaic'
    : kind === 'orthomosaic'
      ? 'drone.orthomosaic'
      : 'drone.contact_sheet';
  const idempotency = `drone:${mission.id}:${kind}`;
  const payload = JSON.stringify({ mission_id: mission.id, bounds: req.body?.bounds || null });
  await prisma.$executeRaw`
    INSERT INTO processing.job (queue, job_type, idempotency_key, farm_id, payload_json)
    VALUES ('drone', ${jobType}, ${idempotency}, ${mission.farm_id}, ${payload}::jsonb)
    ON CONFLICT (idempotency_key) DO NOTHING
  `;
  sendCreated(res, { mission_id: mission.id, kind, job_type: jobType, idempotency_key: idempotency }, 'Drone processing queued');
}));

router.post('/farms/:farmId/zones', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'agronomist'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  const { name, zone_type, crop_type, planting_date, geometry } = req.body ?? {};
  if (!name || !geometry || typeof geometry !== 'object') { sendError(res, 'name and geometry are required', 400); return; }
  const zone = await prisma.farmZone.create({
    data: {
      farm_id: farmId, name: String(name).trim(), zone_type: zone_type || 'crop_block',
      crop_type: crop_type || null, planting_date: planting_date ? new Date(planting_date) : null,
      geometry, created_by: req.user!.id,
    },
  });
  sendCreated(res, zone, 'Farm zone created');
}));

router.get('/farms/:farmId/zones', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'agronomist'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId, ['owner', 'manager', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmZone.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }));
}));

router.post('/farms/:farmId/boundary-revisions', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'agronomist'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!req.body?.geometry || typeof req.body.geometry !== 'object') { sendError(res, 'geometry is required', 400); return; }
  const latest = await prisma.farmBoundaryRevision.findFirst({ where: { farm_id: farmId }, orderBy: { revision: 'desc' }, select: { revision: true } });
  const revision = await prisma.farmBoundaryRevision.create({
    data: {
      farm_id: farmId, revision: (latest?.revision || 0) + 1, geometry: req.body.geometry,
      source: String(req.body.source || 'manual'), created_by: req.user!.id,
    },
  });
  sendCreated(res, revision, 'Boundary revision created');
}));

router.post('/sync/:farmId/push', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor', 'agronomist'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'supervisor', 'agronomist', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farmId, 'offline_sync')) && req.user!.role !== 'admin') { sendError(res, 'Offline sync entitlement is not active', 403); return; }
  const mutations = Array.isArray(req.body?.mutations) ? req.body.mutations : [];
  if (mutations.length > 500) { sendError(res, 'A sync batch is limited to 500 mutations', 400); return; }
  for (const mutation of mutations) {
    if (!mutation || typeof mutation.mutation_id !== 'string' || !mutation.mutation_id ||
        typeof mutation.entity_type !== 'string') continue;
    const roles: FarmGrantRole[] = mutation.entity_type === 'ph_sample'
      ? ['owner', 'manager', 'agronomist', 'supervisor', 'vba']
      : ['owner', 'manager', 'supervisor', 'vba'];
    if (!(await mayWriteFarm(req, farmId, roles))) { sendError(res, 'Access denied', 403); return; }
    if (['worker_attendance', 'work_assignment'].includes(mutation.entity_type) &&
        !(await hasEntitlement(farmId, 'workforce')) && req.user!.role !== 'admin') {
      sendError(res, 'Workforce entitlement is not active', 403); return;
    }
    if (mutation.entity_type === 'ph_sample' &&
        !(await hasEntitlement(farmId, 'agronomy')) && req.user!.role !== 'admin') {
      sendError(res, 'Agronomy entitlement is not active', 403); return;
    }
  }

  const results: any[] = [];
  for (const m of mutations) {
    if (!m || typeof m.mutation_id !== 'string' || !m.mutation_id || m.mutation_id.length > 200 ||
        typeof m.entity_type !== 'string' || m.entity_type.length > 80 || typeof m.operation !== 'string' ||
        !m.operation || m.operation.length > 80 || (m.payload != null && (typeof m.payload !== 'object' || Array.isArray(m.payload)))) {
      results.push({ status: 'rejected', reason: 'invalid_mutation' });
      continue;
    }
    try {
      const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.fieldSyncMutation.findUnique({
          where: { user_id_mutation_id: { user_id: req.user!.id, mutation_id: m.mutation_id } },
        });
        if (existing) {
          return {
            mutation_id: m.mutation_id, status: 'duplicate', server_revision: existing.server_revision.toString(),
            server_record_id: existing.server_record_id, result_id: existing.id,
          };
        }

        const p = m.payload ?? {};
        let serverRecordId: string | null = null;
        let status: 'accepted' | 'quarantined' = 'accepted';
        let reason: string | null = null;

        if (m.entity_type === 'worker_attendance' && m.operation === 'create') {
          if (!p.worker_id) throw new Error('worker_id is required');
          const worker = await tx.worker.findFirst({ where: { id: String(p.worker_id), farm_id: farmId, status: 'active' }, select: { id: true } });
          if (!worker) throw new Error('Worker does not belong to this farm or is inactive');
          if (p.department_id) {
            const department = await tx.department.findFirst({ where: { id: String(p.department_id), farm_id: farmId }, select: { id: true } });
            if (!department) throw new Error('Department does not belong to this farm');
          }
          const checkedInAt = p.checked_in_at ? new Date(p.checked_in_at) : new Date();
          const checkedOutAt = p.checked_out_at ? new Date(p.checked_out_at) : null;
          const quantity = p.quantity == null ? null : Number(p.quantity);
          if (!Number.isFinite(checkedInAt.getTime()) || (checkedOutAt && !Number.isFinite(checkedOutAt.getTime())) ||
              (checkedOutAt && checkedOutAt < checkedInAt) ||
              (quantity != null && (!Number.isFinite(quantity) || quantity < 0))) throw new Error('Attendance dates or quantity are invalid');
          const row = await tx.workerAttendance.create({
            data: {
              worker_id: worker.id, farm_id: farmId, department_id: p.department_id ? String(p.department_id) : null,
              checked_in_at: checkedInAt, checked_out_at: checkedOutAt, quantity,
              unit: p.unit == null ? null : String(p.unit).slice(0, 40),
              notes: p.notes == null ? null : String(p.notes).slice(0, 2000),
            },
          });
          serverRecordId = row.id;
        } else if (m.entity_type === 'work_assignment' && m.operation === 'update') {
          if (!p.assignment_id) throw new Error('assignment_id is required');
          const assignment = await tx.workAssignment.findFirst({
            where: { id: String(p.assignment_id), work_plan: { farm_id: farmId }, worker: { farm_id: farmId } },
            select: { id: true },
          });
          if (!assignment) throw new Error('Assignment does not belong to this farm');
          const quantityDone = p.quantity_done == null ? null : Number(p.quantity_done);
          if (quantityDone != null && (!Number.isFinite(quantityDone) || quantityDone < 0)) throw new Error('quantity_done must be nonnegative');
          if (p.status != null && (typeof p.status !== 'string' || p.status.length > 40)) throw new Error('status is invalid');
          const row = await tx.workAssignment.update({
            where: { id: assignment.id },
            data: { quantity_done: quantityDone, status: p.status || undefined },
          });
          serverRecordId = row.id;
        } else if (m.entity_type === 'ph_sample' && m.operation === 'create') {
          if (!p.site_id || p.ph_value == null) throw new Error('site_id and ph_value are required');
          const site = await tx.phSite.findFirst({
            where: { id: String(p.site_id), round: { farm_id: farmId, status: { in: ['draft', 'in_progress'] } } },
            select: { id: true, round_id: true },
          });
          if (!site) throw new Error('pH site does not belong to an editable round on this farm');
          await tx.$queryRaw`SELECT id FROM "PhRound" WHERE id = ${site.round_id} FOR UPDATE`;
          const round = await tx.phRound.findUnique({ where: { id: site.round_id }, select: { status: true } });
          if (!round || !['draft', 'in_progress'].includes(round.status)) throw new Error('pH round is no longer editable');
          const phValue = Number(p.ph_value);
          const observedAt = p.observed_at ? new Date(p.observed_at) : new Date();
          if (!Number.isFinite(phValue) || phValue < 0 || phValue > 14 || !Number.isFinite(observedAt.getTime())) {
            throw new Error('pH value or observation date is invalid');
          }
          if (p.evidence_asset_id) {
            const asset = await tx.mediaAsset.findFirst({
              where: { id: String(p.evidence_asset_id), farm_id: farmId, deleted_at: null }, select: { id: true },
            });
            if (!asset) throw new Error('Evidence asset does not belong to this farm');
          }
          const row = await tx.phSample.create({
            data: {
              site_id: site.id, ph_value: phValue, observed_at: observedAt,
              instrument: p.instrument == null ? null : String(p.instrument).slice(0, 120),
              evidence_asset_id: p.evidence_asset_id ? String(p.evidence_asset_id) : null,
              recorded_by: req.user!.id,
            },
          });
          serverRecordId = row.id;
        } else {
          status = 'quarantined';
          reason = 'unsupported_entity_or_operation';
        }

        const revision = await nextSyncRevision(tx);
        const mutation = await tx.fieldSyncMutation.create({
          data: {
            user_id: req.user!.id, farm_id: farmId, mutation_id: m.mutation_id,
            entity_type: m.entity_type, operation: m.operation,
            payload: p, status, reason, server_revision: revision, server_record_id: serverRecordId,
          },
        });
        return {
          mutation_id: m.mutation_id, status, reason, server_revision: revision.toString(),
          server_record_id: serverRecordId, result_id: mutation.id,
        };
      });
      results.push(result);
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const existing = await prisma.fieldSyncMutation.findUnique({
          where: { user_id_mutation_id: { user_id: req.user!.id, mutation_id: m.mutation_id } },
        });
        if (existing) {
          results.push({
            mutation_id: m.mutation_id, status: 'duplicate', server_revision: existing.server_revision.toString(),
            server_record_id: existing.server_record_id, result_id: existing.id,
          });
          continue;
        }
      }
      const reason = error?.message ? String(error.message).slice(0, 500) : 'validation_failed';
      const rejected = await prisma.$transaction(async (tx) => {
        const revision = await nextSyncRevision(tx);
        const mutation = await tx.fieldSyncMutation.create({
          data: {
            user_id: req.user!.id, farm_id: farmId, mutation_id: m.mutation_id,
            entity_type: m.entity_type, operation: m.operation, payload: m.payload ?? {},
            status: 'rejected', reason, server_revision: revision,
          },
        });
        return { mutation_id: m.mutation_id, status: 'rejected', reason, server_revision: revision.toString(), result_id: mutation.id };
      });
      results.push(rejected);
    }
  }
  sendSuccess(res, { server_time: new Date().toISOString(), results });
}));

router.get('/sync/:farmId/pull', authenticate, authorize('admin', 'agent', 'farmer', 'manager', 'supervisor'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId, ['owner', 'manager', 'supervisor', 'vba']))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farmId, 'offline_sync')) && req.user!.role !== 'admin') { sendError(res, 'Offline sync entitlement is not active', 403); return; }
  const cursorParam = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  let cursor = 0n;
  if (cursorParam) {
    try { cursor = BigInt(cursorParam); } catch { sendError(res, 'cursor must be an integer revision', 400); return; }
  }
  if (cursor < 0n || cursor > BigInt(Date.now() + 60_000)) { sendError(res, 'cursor is outside the valid revision range', 400); return; }
  const fullResync = cursor === 0n || (Date.now() - Number(cursor) > 72 * 60 * 60 * 1000);
  const mutations = await prisma.fieldSyncMutation.findMany({
    where: { farm_id: farmId, status: 'accepted', server_revision: { gt: cursor } },
    orderBy: { server_revision: 'asc' },
    take: 1001,
  });
  const tombstones = await prisma.fieldSyncTombstone.findMany({
    where: { farm_id: farmId, server_revision: { gt: cursor } },
    orderBy: { server_revision: 'asc' },
    take: 1001,
  });
  const records = await Promise.all([
    prisma.worker.findMany({ where: { farm_id: farmId, status: 'active' }, select: { id: true, full_name: true, phone: true, status: true, updated_at: true } }),
    prisma.workPlan.findMany({ where: { farm_id: farmId }, include: { assignments: true }, orderBy: { updated_at: 'asc' } }),
    prisma.workerAttendance.findMany({ where: { farm_id: farmId }, orderBy: { updated_at: 'asc' } }),
    prisma.phRound.findMany({
      where: { farm_id: farmId }, include: { sites: { include: { samples: true }, orderBy: { site_number: 'asc' } } },
      orderBy: { updated_at: 'asc' },
    }),
  ]);
  const allChanges = [
    ...mutations.map((m) => ({
      entity_type: m.entity_type,
      entity_id: m.server_record_id ?? (m.entity_type === 'work_assignment'
        ? (m.payload as Record<string, unknown>).assignment_id ?? null
        : null),
      operation: m.operation,
      status: m.status, payload: m.payload, revision: m.server_revision.toString(),
    })),
    ...tombstones.map((t) => ({
      entity_type: t.entity_type, entity_id: t.entity_id, operation: 'delete', revision: t.server_revision.toString(),
    })),
  ].sort((a, b) => BigInt(a.revision) < BigInt(b.revision) ? -1 : 1);
  const hasMore = allChanges.length > 1000;
  const changes = allChanges.slice(0, 1000);
  const nextCursor = changes.length ? BigInt(changes[changes.length - 1].revision) : BigInt(Date.now());
  sendSuccess(res, {
    server_time: new Date().toISOString(),
    cursor: nextCursor.toString(),
    full_resync: fullResync,
    has_more: hasMore,
    changes,
    snapshot: fullResync ? { workers: records[0], work_plans: records[1], attendance: records[2], ph_rounds: records[3] } : null,
  });
}));

router.post('/exports/reports', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const exportId = crypto.randomUUID();
  const farmId = req.body?.farm_id || null;
  if (farmId && !(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  if (farmId && !(await hasEntitlement(farmId, 'reports')) && req.user!.role !== 'admin') { sendError(res, 'Reports entitlement is not active', 403); return; }
  const format = req.body?.format ?? 'csv';
  if (!['csv', 'json'].includes(format)) { sendError(res, 'format must be csv or json', 400); return; }
  const payload = JSON.stringify({
    export_id: exportId,
    farm_id: farmId,
    report_type: req.body?.report_type || null,
    format,
  });
  await prisma.$executeRaw`
    INSERT INTO processing.job (queue, job_type, idempotency_key, farm_id, payload_json)
    VALUES ('export', 'report.export', ${`report-export:${exportId}`}, ${req.body?.farm_id || null}, ${payload}::jsonb)
  `;
  sendCreated(res, { export_id: exportId, status: 'queued' }, 'Report export queued');
}));

router.get('/exports/reports/:exportId', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const rows = await prisma.$queryRaw<any[]>`
    SELECT id::text, farm_id, status, result_json, last_error, created_at, updated_at
      FROM processing.job
     WHERE idempotency_key = ${`report-export:${req.params.exportId}`}
     LIMIT 1
  `;
  if (!rows.length) { sendNotFound(res, 'Export not found'); return; }
  const job = rows[0];
  if (job.farm_id && !(await mayWriteFarm(req, job.farm_id))) { sendError(res, 'Access denied', 403); return; }
  let manifest = await prisma.exportManifest.findUnique({ where: { export_id: req.params.exportId } });
  if (job.status === 'succeeded' && !manifest) {
    const result = job.result_json as Record<string, unknown> | null;
    if (!result || typeof result.object_key !== 'string' || typeof result.checksum_sha256 !== 'string' ||
        typeof result.size_bytes !== 'number' || typeof result.format !== 'string') {
      sendError(res, 'Completed export is missing its integrity manifest', 500); return;
    }
    manifest = await prisma.exportManifest.upsert({
      where: { export_id: req.params.exportId },
      create: {
        export_id: req.params.exportId, farm_id: job.farm_id, created_by: req.user!.id,
        object_key: result.object_key, checksum_sha256: result.checksum_sha256, size_bytes: result.size_bytes,
        row_count: typeof result.row_count === 'number' ? result.row_count : 0, format: result.format,
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
      update: {},
    });
  }
  sendSuccess(res, { ...job, manifest, download_url: manifest ? `/api/operating/exports/reports/${req.params.exportId}/download` : null }, 'Export status');
}));

router.get('/exports/reports/:exportId/download', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const manifest = await prisma.exportManifest.findUnique({ where: { export_id: req.params.exportId } });
  if (!manifest || manifest.status !== 'ready' || manifest.expires_at <= new Date()) { sendNotFound(res, 'Export has expired or is unavailable'); return; }
  if (manifest.farm_id && !(await mayWriteFarm(req, manifest.farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (!manifest.farm_id && req.user!.role !== 'admin') { sendError(res, 'Access denied', 403); return; }
  const object = await getPrivateObjectStream(manifest.object_key);
  res.setHeader('Content-Type', object.contentType || (manifest.format === 'json' ? 'application/json' : 'text/csv'));
  res.setHeader('Content-Length', String(object.contentLength ?? manifest.size_bytes));
  res.setHeader('Content-Disposition', `attachment; filename="farm-report-${manifest.export_id}.${manifest.format}"`);
  object.stream.on('error', (error) => res.destroy(error));
  object.stream.pipe(res);
}));

router.post('/evidence-packages/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  const farm = await prisma.farm.findUnique({
    where: { id: farmId }, select: { id: true, farmName: true, location: true, farm_size: true, crop_type: true, status: true, updated_at: true },
  });
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  const [records, rounds, recommendations, boundary, missions, mediaAssets] = await Promise.all([
    prisma.farmWorkflowRecord.findMany({
      where: { farm_id: farmId, kind: { in: ['standard', 'corrective_action', 'insurance_policy', 'farm_incident', 'crop_cycle', 'agronomy_followup'] } },
      orderBy: { created_at: 'asc' },
    }),
    prisma.phRound.findMany({ where: { farm_id: farmId }, include: { sites: { include: { samples: true }, orderBy: { site_number: 'asc' } } }, orderBy: { created_at: 'asc' } }),
    prisma.agronomyRecommendation.findMany({ where: { farm_id: farmId }, orderBy: { created_at: 'asc' } }),
    prisma.farmBoundaryRevision.findMany({ where: { farm_id: farmId }, orderBy: { revision: 'asc' } }),
    prisma.droneMission.findMany({
      where: { farm_id: farmId }, select: {
        id: true, mission_number: true, request_type: true, purpose: true, status: true, flight_boundary: true,
        scheduled_at: true, started_at: true, delivered_at: true, accepted_at: true,
        events: true, preflight_checks: true, flight_logs: true, findings: true,
      }, orderBy: { created_at: 'asc' },
    }),
    prisma.mediaAsset.findMany({
      where: { farm_id: farmId, deleted_at: null }, select: {
        id: true, kind: true, source_type: true, mission_id: true, original_filename: true, mimetype: true,
        size_bytes: true, checksum_sha256: true, checksum_verified: true, processing_status: true,
        capture_start: true, capture_end: true, latitude: true, longitude: true, altitude_m: true,
      }, orderBy: { capture_start: 'asc' }, take: 10000,
    }),
  ]);
  const packageId = crypto.randomUUID();
  const body = Buffer.from(JSON.stringify({
    schema_version: 1, package_id: packageId, generated_at: new Date().toISOString(),
    farm, compliance_and_crop_records: records, ph_rounds: rounds, recommendations, boundary_revisions: boundary,
    drone_missions: missions,
    media_assets: mediaAssets.map((asset) => ({ ...asset, size_bytes: Number(asset.size_bytes), media_access_endpoint: `/api/media/${asset.id}/url` })),
  }, null, 2));
  const checksum = crypto.createHash('sha256').update(body).digest('hex');
  const key = `private/evidence/${farmId}/${packageId}.json`;
  await putObject(key, body, 'application/json');
  const manifest = await prisma.exportManifest.create({
    data: {
      export_id: packageId, farm_id: farmId, created_by: req.user!.id, object_key: key,
      format: 'json', checksum_sha256: checksum, size_bytes: body.length, row_count: records.length + rounds.length + recommendations.length,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  sendCreated(res, { ...manifest, download_url: `/api/operating/evidence-packages/${packageId}/download` }, 'Evidence package generated');
}));

router.get('/evidence-packages/:packageId/download', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const manifest = await prisma.exportManifest.findUnique({ where: { export_id: req.params.packageId } });
  if (!manifest || manifest.status !== 'ready' || manifest.expires_at <= new Date()) { sendNotFound(res, 'Evidence package has expired or is unavailable'); return; }
  if (!manifest.farm_id || !(await mayWriteFarm(req, manifest.farm_id))) { sendError(res, 'Access denied', 403); return; }
  const object = await getPrivateObjectStream(manifest.object_key);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', String(object.contentLength ?? manifest.size_bytes));
  res.setHeader('Content-Disposition', `attachment; filename="evidence-${manifest.export_id}.json"`);
  object.stream.on('error', (error) => res.destroy(error));
  object.stream.pipe(res);
}));

router.post('/scheduled-reports', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, report_type, format = 'csv', recurrence = 'once', next_run_at } = req.body ?? {};
  const nextRun = new Date(next_run_at);
  if (!farm_id || !['csv', 'json'].includes(format) || !['once', 'daily', 'weekly', 'monthly'].includes(recurrence) || !Number.isFinite(nextRun.getTime())) {
    sendError(res, 'farm_id, valid format, recurrence and next_run_at are required', 400); return;
  }
  if (nextRun <= new Date()) { sendError(res, 'next_run_at must be in the future', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'reports')) && req.user!.role !== 'admin') { sendError(res, 'Reports entitlement is not active', 403); return; }
  const schedule = await prisma.scheduledReport.create({
    data: { farm_id, created_by: req.user!.id, report_type: report_type || null, format, recurrence, next_run_at: nextRun },
  });
  sendCreated(res, schedule, 'Scheduled report created');
}));

router.get('/scheduled-reports/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.scheduledReport.findMany({ where: { farm_id: req.params.farmId }, orderBy: { next_run_at: 'asc' } }));
}));

router.post('/scheduled-reports/:id/cancel', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const schedule = await prisma.scheduledReport.findUnique({ where: { id: req.params.id } });
  if (!schedule) { sendNotFound(res, 'Scheduled report not found'); return; }
  if (!(await mayWriteFarm(req, schedule.farm_id))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.scheduledReport.update({ where: { id: schedule.id }, data: { active: false } }), 'Scheduled report cancelled');
}));

router.get('/dashboards/:farmId', authenticate, authorize('admin', 'agent', 'farmer', 'institution'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  const isInstitution = req.user!.role === 'institution';
  if (!isInstitution && !(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  if (isInstitution) { sendError(res, 'Use the purpose-filtered institution summary', 403); return; }
  const now = new Date();
  const farm = await prisma.farm.findUnique({ where: { id: farmId }, select: { id: true } });
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  const [records, journals, grants, workerCount, reports, manifestCount, jobs, scheduledReports] = await Promise.all([
    prisma.farmWorkflowRecord.findMany({ where: { farm_id: farmId }, select: { kind: true, status: true, due_at: true, closed_at: true, created_at: true } }),
    prisma.farmJournal.findMany({ where: { farm_id: farmId, status: 'posted' }, include: { lines: { include: { account: { select: { type: true, code: true, name: true } } } } } }),
    prisma.institutionGrant.findMany({ where: { farm_id: farmId, status: 'active' }, select: { expires_at: true } }),
    prisma.worker.count({ where: { farm_id: farmId, status: 'active' } }),
    prisma.report.count({ where: { farm_id: farmId, status: 'completed' } }),
    prisma.exportManifest.count({ where: { farm_id: farmId, status: 'ready', expires_at: { gt: now } } }),
    prisma.$queryRaw<any[]>`SELECT status, COUNT(*)::int AS count FROM processing.job WHERE farm_id = ${farmId} GROUP BY status`,
    prisma.scheduledReport.count({ where: { farm_id: farmId, active: true } }),
  ]);
  const kindCounts: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};
  for (const record of records) {
    kindCounts[record.kind] = (kindCounts[record.kind] || 0) + 1;
    statusCounts[record.status] = (statusCounts[record.status] || 0) + 1;
  }
  const overdue = records.filter((r) => r.due_at && r.due_at < now && !['completed', 'closed', 'paid'].includes(r.status)).length;
  const lateCompletions = records.filter((r) => r.due_at && r.closed_at && r.closed_at > r.due_at).length;
  const ledger = { revenue_minor: 0, asset_balance_minor: 0, cash_balance_minor: 0, deposits_minor: 0 };
  for (const journal of journals) for (const line of journal.lines) {
    if (line.account.type === 'income') ledger.revenue_minor += line.credit_minor - line.debit_minor;
    if (line.account.type === 'asset') ledger.asset_balance_minor += line.debit_minor - line.credit_minor;
    if (line.account.type === 'asset' && /cash|bank/i.test(`${line.account.code} ${line.account.name}`)) ledger.cash_balance_minor += line.debit_minor - line.credit_minor;
    if (line.account.type === 'liability' && /deposit/i.test(`${line.account.code} ${line.account.name}`)) ledger.deposits_minor += line.credit_minor - line.debit_minor;
  }
  const result = {
    compliance: { by_kind: kindCounts, by_status: statusCounts, overdue_actions: overdue, late_completions: lateCompletions, rework_items: statusCounts.rework ?? 0 },
    workforce: { active_workers: workerCount },
    institution: { active_grants: grants.length, expiring_within_30_days: grants.filter((g) => g.expires_at && g.expires_at <= new Date(now.getTime() + 30 * 86_400_000)).length },
    finance: ledger, reports: { completed_reports: reports },
    exports: { active_manifests: manifestCount },
    processing: Object.fromEntries(jobs.map((j) => [j.status, j.count])),
    scheduled_reports: { active: scheduledReports },
  };
  sendSuccess(res, result);
}));

router.get('/privacy/:farmId', authenticate, adminOnly, wrap(async (req, res) => {
  const farmId = req.params.farmId;
  const [farm, workers, grants, mutationStatuses] = await Promise.all([
    prisma.farm.findUnique({ where: { id: farmId }, select: { id: true } }),
    prisma.worker.count({ where: { farm_id: farmId, national_id_encrypted: { startsWith: 'v1:' } } }),
    prisma.institutionGrant.findMany({
      where: { farm_id: farmId }, select: { id: true, institution_id: true, purpose: true, fields: true, status: true, expires_at: true, revoked_at: true },
      orderBy: { created_at: 'desc' },
    }),
    prisma.fieldSyncMutation.groupBy({ by: ['status'], where: { farm_id: farmId }, _count: true }),
  ]);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  sendSuccess(res, {
    worker_national_ids_encrypted: workers,
    institution_grants: grants,
    field_sync_mutations: Object.fromEntries(mutationStatuses.map((row) => [row.status, row._count])),
    raw_national_ids_exposed: false,
  });
}));

router.get('/security/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  const [farm, eventStatuses, recentEvents, jobStatuses, mutations] = await Promise.all([
    prisma.farm.findUnique({ where: { id: farmId }, select: { id: true } }),
    prisma.securityEvent.groupBy({ by: ['review_status'], where: { farm_id: farmId }, _count: true }),
    prisma.securityEvent.findMany({
      where: { farm_id: farmId }, select: { id: true, event_type: true, review_status: true, observed_at: true },
      orderBy: { observed_at: 'desc' }, take: 20,
    }),
    prisma.$queryRaw<any[]>`SELECT status, COUNT(*)::int AS count FROM processing.job WHERE farm_id = ${farmId} GROUP BY status`,
    prisma.fieldSyncMutation.groupBy({ by: ['status'], where: { farm_id: farmId }, _count: true }),
  ]);
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  sendSuccess(res, {
    security_events: Object.fromEntries(eventStatuses.map((row) => [row.review_status, row._count])),
    recent_events: recentEvents,
    processing_jobs: Object.fromEntries(jobStatuses.map((row) => [row.status, row.count])),
    field_sync: Object.fromEntries(mutations.map((row) => [row.status, row._count])),
  });
}));

export default router;
