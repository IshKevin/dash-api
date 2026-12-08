import { Router, Response, Request, NextFunction } from 'express';
import { prisma } from '../lib/prisma';
import { authenticate, authorize, adminOnly } from '../middleware/auth';
import { AuthenticatedRequest } from '../types/auth';
import { sendSuccess, sendCreated, sendError, sendNotFound } from '../utils/responses';
import crypto from 'crypto';

const router = Router();
const wrap = (fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req as AuthenticatedRequest, res).catch(next);

async function mayWriteFarm(req: AuthenticatedRequest, farmId: string) {
  if (req.user!.role === 'admin') return true;
  const grant = await prisma.roleGrant.findFirst({
    where: {
      user_id: req.user!.id, farm_id: farmId, status: 'active',
      OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      role: { in: ['owner', 'manager', 'finance', 'agronomist', 'iot_engineer', 'dispatcher', 'worker', 'supervisor'] },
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

router.get('/grants/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, {
    role_grants: await prisma.roleGrant.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }),
    entitlements: await prisma.featureEntitlement.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }),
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
  const grant = await prisma.institutionGrant.create({
    data: { institution_id, farm_id, purpose, fields, status: 'active', expires_at: expires_at ? new Date(expires_at) : null, approved_by: req.user!.id },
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
  if (req.user!.role !== 'admin') {
    const grant = await prisma.institutionGrant.findFirst({
      where: { institution_id: req.user!.id, farm_id: req.params.farmId, status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
    });
    if (!grant) { sendError(res, 'Access denied', 403); return; }
  }
  const farm = await prisma.farm.findUnique({ where: { id: req.params.farmId }, select: { id: true, farmName: true, location: true, farm_size: true, crop_type: true, status: true, updated_at: true } });
  if (!farm) { sendNotFound(res, 'Farm not found'); return; }
  sendSuccess(res, { purpose_limited: true, farm, source_freshness: farm.updated_at, evidence_status: 'operator_review_required' });
}));

router.post('/workers', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, full_name, phone, national_id } = req.body ?? {};
  if (!farm_id || !full_name) { sendError(res, 'farm_id and full_name are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (!(await hasEntitlement(farm_id, 'workforce')) && req.user!.role !== 'admin') { sendError(res, 'Workforce entitlement is not active', 403); return; }
  const worker = await prisma.worker.create({ data: { farm_id, full_name: String(full_name).trim(), phone: phone ? String(phone).trim() : null, national_id_encrypted: national_id ? String(national_id) : null, created_by: req.user!.id } });
  sendCreated(res, worker, 'Worker created');
}));

router.get('/workers/:farmId', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  const workers = await prisma.worker.findMany({ where: { farm_id: req.params.farmId, status: 'active' }, select: { id: true, full_name: true, phone: true, status: true, created_at: true } });
  sendSuccess(res, workers);
}));

router.post('/attendance', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { worker_id, farm_id, department_id, checked_in_at, quantity, unit, notes } = req.body ?? {};
  if (!worker_id || !farm_id) { sendError(res, 'worker_id and farm_id are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  const attendance = await prisma.workerAttendance.create({
    data: { worker_id, farm_id, department_id: department_id || null, checked_in_at: checked_in_at ? new Date(checked_in_at) : new Date(), quantity: quantity == null ? null : Number(quantity), unit: unit || null, notes: notes || null },
  });
  sendCreated(res, attendance, 'Attendance recorded');
}));

router.post('/work-plans', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, department_id, title, planned_for, notes, assignments } = req.body ?? {};
  if (!farm_id || !title || !planned_for) { sendError(res, 'farm_id, title and planned_for are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  const plan = await prisma.workPlan.create({
    data: {
      farm_id, department_id: department_id || null, title: String(title), planned_for: new Date(planned_for), notes: notes || null, created_by: req.user!.id,
      assignments: { create: Array.isArray(assignments) ? assignments.map((a: any) => ({ worker_id: a.worker_id, task: String(a.task), quantity_target: a.quantity_target == null ? null : Number(a.quantity_target), unit: a.unit || null })) : [] },
    },
    include: { assignments: true },
  });
  sendCreated(res, plan, 'Work plan created');
}));

router.post('/journals', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, reference, description, journal_date, currency, lines } = req.body ?? {};
  if (!farm_id || !reference || !description || !Array.isArray(lines) || lines.length < 2) { sendError(res, 'farm_id, reference, description and at least two lines are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  const debit = lines.reduce((sum: number, l: any) => sum + (Number(l.debit_minor) || 0), 0);
  const credit = lines.reduce((sum: number, l: any) => sum + (Number(l.credit_minor) || 0), 0);
  if (debit !== credit) { sendError(res, 'Journal is not balanced', 400); return; }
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

router.post('/journals/:id/post', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const journal = await prisma.farmJournal.findUnique({ where: { id: req.params.id } });
  if (!journal) { sendNotFound(res, 'Journal not found'); return; }
  if (!(await mayWriteFarm(req, journal.farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (journal.status !== 'draft') { sendError(res, 'Only draft journals can be posted', 409); return; }
  const posted = await prisma.farmJournal.update({ where: { id: journal.id }, data: { status: 'posted', posted_at: new Date(), posted_by: req.user!.id } });
  sendSuccess(res, posted, 'Journal posted');
}));

router.post('/journals/:id/reverse', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const journal = await prisma.farmJournal.findUnique({ where: { id: req.params.id }, include: { lines: true } });
  if (!journal) { sendNotFound(res, 'Journal not found'); return; }
  if (!(await mayWriteFarm(req, journal.farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (journal.status !== 'posted') { sendError(res, 'Only posted journals can be reversed', 409); return; }
  const reversed = await prisma.$transaction(async (tx) => {
    await tx.farmJournal.update({ where: { id: journal.id }, data: { status: 'reversed', reversed_at: new Date(), reversed_by: req.user!.id, reversed_reason: String(req.body?.reason || 'Corrective reversal') } });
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
}));

router.post('/loans', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, lender, principal_minor, annual_rate_bps, disbursed_at, first_due_at, schedule, notes } = req.body ?? {};
  if (!farm_id || !lender || !Number.isSafeInteger(principal_minor) || principal_minor <= 0) { sendError(res, 'farm_id, lender and positive principal_minor are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  const loan = await prisma.farmLoan.create({
    data: {
      farm_id, lender: String(lender), principal_minor, annual_rate_bps: Number(annual_rate_bps) || 0,
      disbursed_at: disbursed_at ? new Date(disbursed_at) : null, first_due_at: first_due_at ? new Date(first_due_at) : null,
      notes: notes || null, created_by: req.user!.id,
      schedules: { create: Array.isArray(schedule) ? schedule.map((s: any, i: number) => ({
        installment: Number(s.installment) || i + 1, due_at: new Date(s.due_at),
        principal_minor: Number(s.principal_minor) || 0, interest_minor: Number(s.interest_minor) || 0,
      })) : [] },
    },
    include: { schedules: true },
  });
  sendCreated(res, loan, 'Loan created');
}));

router.get('/finance/:farmId/accounts', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.ledgerAccount.findMany({ where: { farm_id: req.params.farmId, active: true }, orderBy: { code: 'asc' } }));
}));

router.post('/finance/:farmId/accounts', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  if (!req.body?.code || !req.body?.name || !req.body?.type) { sendError(res, 'code, name and type are required', 400); return; }
  const account = await prisma.ledgerAccount.create({
    data: { farm_id: farmId, code: String(req.body.code), name: String(req.body.name), type: req.body.type, currency: req.body.currency || 'RWF' },
  });
  sendCreated(res, account, 'Ledger account created');
}));

router.get('/finance/:farmId/journals', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmJournal.findMany({ where: { farm_id: farmId }, include: { lines: true }, orderBy: { journal_date: 'desc' } }));
}));

router.get('/finance/:farmId/loans', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmLoan.findMany({ where: { farm_id: farmId }, include: { schedules: true }, orderBy: { created_at: 'desc' } }));
}));

router.post('/ph-rounds', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const { farm_id, round_number, sites } = req.body ?? {};
  if (!farm_id || !round_number || !Array.isArray(sites)) { sendError(res, 'farm_id, round_number and sites are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (sites.length > 24) { sendError(res, 'A pH round supports at most 24 sites', 400); return; }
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

router.post('/ph-rounds/:id/samples', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const round = await prisma.phRound.findUnique({ where: { id: req.params.id } });
  if (!round) { sendNotFound(res, 'pH round not found'); return; }
  if (!(await mayWriteFarm(req, round.farm_id))) { sendError(res, 'Access denied', 403); return; }
  const { site_number, ph_value, observed_at, instrument, evidence_asset_id } = req.body ?? {};
  if (!Number.isInteger(Number(site_number)) || !Number.isFinite(Number(ph_value))) { sendError(res, 'site_number and ph_value are required', 400); return; }
  const site = await prisma.phSite.findUnique({ where: { round_id_site_number: { round_id: round.id, site_number: Number(site_number) } } });
  if (!site) { sendNotFound(res, 'pH site not found'); return; }
  const sample = await prisma.phSample.create({
    data: { site_id: site.id, ph_value: Number(ph_value), observed_at: observed_at ? new Date(observed_at) : new Date(), instrument: instrument || null, evidence_asset_id: evidence_asset_id || null, recorded_by: req.user!.id },
  });
  sendCreated(res, sample, 'pH sample recorded');
}));

router.post('/ph-rounds/:id/complete', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const round = await prisma.phRound.findUnique({ where: { id: req.params.id }, include: { sites: { include: { samples: true } } } });
  if (!round) { sendNotFound(res, 'pH round not found'); return; }
  if (!(await mayWriteFarm(req, round.farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (round.sites.length !== 24) { sendError(res, 'A pH round requires exactly 24 sites', 400); return; }
  const valid = round.sites.filter((s) => s.samples.some((p) => p.quality_status !== 'rejected' && Number.isFinite(p.ph_value))).length;
  if (valid !== 24) { sendError(res, `Only ${valid} of 24 sites have valid samples`, 400); return; }
  const completed = await prisma.phRound.update({ where: { id: round.id }, data: { status: 'completed', completed_at: new Date() } });
  sendSuccess(res, completed, 'pH round completed');
}));

router.post('/recommendations', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const { farm_id, title, recommendation, rule_version, evidence_event_ids, finding_id } = req.body ?? {};
  if (!farm_id || !title || !recommendation || !rule_version) { sendError(res, 'farm_id, title, recommendation and rule_version are required', 400); return; }
  if (!(await mayWriteFarm(req, farm_id))) { sendError(res, 'Access denied', 403); return; }
  const item = await prisma.agronomyRecommendation.create({
    data: { farm_id, title: String(title), recommendation: String(recommendation), rule_version: String(rule_version),
      evidence_event_ids: Array.isArray(evidence_event_ids) ? evidence_event_ids.map(String) : [], finding_id: finding_id || null, created_by: req.user!.id },
  });
  sendCreated(res, item, 'Recommendation proposed');
}));

router.post('/recommendations/:id/decision', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const item = await prisma.agronomyRecommendation.findUnique({ where: { id: req.params.id } });
  if (!item) { sendNotFound(res, 'Recommendation not found'); return; }
  if (!(await mayWriteFarm(req, item.farm_id))) { sendError(res, 'Access denied', 403); return; }
  if (!['approved', 'rejected'].includes(req.body?.status)) { sendError(res, 'status must be approved or rejected', 400); return; }
  const decision = await prisma.agronomyRecommendation.update({
    where: { id: item.id },
    data: { status: req.body.status, decided_by: req.user!.id, decided_at: new Date(), decision_note: req.body.note || null },
  });
  sendSuccess(res, decision, 'Recommendation decision recorded');
}));

router.post('/drone/:missionId/process', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const mission = await prisma.droneMission.findUnique({ where: { id: req.params.missionId }, include: { farm: true } });
  if (!mission) { sendNotFound(res, 'Drone mission not found'); return; }
  if (!(await mayWriteFarm(req, mission.farm_id))) { sendError(res, 'Access denied', 403); return; }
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

router.post('/farms/:farmId/zones', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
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

router.get('/farms/:farmId/zones', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  if (!(await mayWriteFarm(req, req.params.farmId))) { sendError(res, 'Access denied', 403); return; }
  sendSuccess(res, await prisma.farmZone.findMany({ where: { farm_id: req.params.farmId }, orderBy: { created_at: 'desc' } }));
}));

router.post('/farms/:farmId/boundary-revisions', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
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

router.post('/sync/:farmId/push', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  const mutations = Array.isArray(req.body?.mutations) ? req.body.mutations : [];
  if (mutations.length > 500) { sendError(res, 'A sync batch is limited to 500 mutations', 400); return; }

  const results: any[] = [];
  for (const m of mutations) {
    if (!m || typeof m.mutation_id !== 'string' || !m.mutation_id || typeof m.entity_type !== 'string') {
      results.push({ status: 'rejected', reason: 'invalid_mutation' });
      continue;
    }
    const existing = await prisma.fieldSyncMutation.findUnique({
      where: { user_id_mutation_id: { user_id: req.user!.id, mutation_id: m.mutation_id } },
    });
    if (existing) {
      results.push({ mutation_id: m.mutation_id, status: 'duplicate', server_revision: existing.server_revision.toString(), server_record_id: existing.id });
      continue;
    }
    let status: 'accepted' | 'rejected' | 'quarantined' = 'accepted';
    let reason: string | null = null;
    let serverRecordId: string | null = null;
    try {
      if (m.entity_type === 'worker_attendance' && m.operation === 'create') {
        const p = m.payload || {};
        if (!p.worker_id) throw new Error('worker_id is required');
        const row = await prisma.workerAttendance.create({
          data: {
            worker_id: p.worker_id, farm_id: farmId, department_id: p.department_id || null,
            checked_in_at: p.checked_in_at ? new Date(p.checked_in_at) : new Date(),
            checked_out_at: p.checked_out_at ? new Date(p.checked_out_at) : null,
            quantity: p.quantity == null ? null : Number(p.quantity),
            unit: p.unit || null, notes: p.notes || null,
          },
        });
        serverRecordId = row.id;
      } else if (m.entity_type === 'work_assignment' && m.operation === 'update') {
        const p = m.payload || {};
        if (!p.assignment_id) throw new Error('assignment_id is required');
        const row = await prisma.workAssignment.update({ where: { id: p.assignment_id }, data: { quantity_done: p.quantity_done == null ? null : Number(p.quantity_done), status: p.status || undefined } });
        serverRecordId = row.id;
      } else if (m.entity_type === 'ph_sample' && m.operation === 'create') {
        const p = m.payload || {};
        if (!p.site_id || p.ph_value == null) throw new Error('site_id and ph_value are required');
        const row = await prisma.phSample.create({
          data: { site_id: p.site_id, ph_value: Number(p.ph_value), observed_at: p.observed_at ? new Date(p.observed_at) : new Date(), instrument: p.instrument || null, evidence_asset_id: p.evidence_asset_id || null, recorded_by: req.user!.id },
        });
        serverRecordId = row.id;
      } else {
        status = 'quarantined';
        reason = 'unsupported_entity_or_operation';
      }
    } catch (error: any) {
      status = 'rejected';
      reason = error?.message ? String(error.message).slice(0, 500) : 'validation_failed';
    }

    const revision = BigInt(Date.now());
    const mutation = await prisma.fieldSyncMutation.create({
      data: {
        user_id: req.user!.id, farm_id: farmId, mutation_id: m.mutation_id,
        entity_type: m.entity_type, operation: m.operation || 'unknown',
        payload: m.payload || {}, status, reason, server_revision: revision,
      },
    });
    results.push({ mutation_id: m.mutation_id, status, reason, server_revision: revision.toString(), server_record_id: serverRecordId, result_id: mutation.id });
  }
  sendSuccess(res, { server_time: new Date().toISOString(), results });
}));

router.get('/sync/:farmId/pull', authenticate, authorize('admin', 'agent', 'farmer'), wrap(async (req, res) => {
  const farmId = req.params.farmId;
  if (!(await mayWriteFarm(req, farmId))) { sendError(res, 'Access denied', 403); return; }
  const cursorParam = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  let cursor = 0n;
  if (cursorParam) {
    try { cursor = BigInt(cursorParam); } catch { sendError(res, 'cursor must be an integer revision', 400); return; }
  }
  const fullResync = cursor === 0n || (Date.now() - Number(cursor) > 72 * 60 * 60 * 1000);
  const mutations = await prisma.fieldSyncMutation.findMany({
    where: { farm_id: farmId, server_revision: { gt: cursor } },
    orderBy: { server_revision: 'asc' },
    take: 1000,
  });
  const tombstones = await prisma.fieldSyncTombstone.findMany({
    where: { farm_id: farmId, server_revision: { gt: cursor } },
    orderBy: { server_revision: 'asc' },
    take: 1000,
  });
  const records = await Promise.all([
    prisma.worker.findMany({ where: { farm_id: farmId, status: 'active' }, select: { id: true, full_name: true, phone: true, status: true, updated_at: true } }),
    prisma.workPlan.findMany({ where: { farm_id: farmId }, include: { assignments: true }, orderBy: { updated_at: 'asc' } }),
    prisma.workerAttendance.findMany({ where: { farm_id: farmId }, orderBy: { updated_at: 'asc' } }),
  ]);
  const nextMutationRevision = mutations.length ? mutations[mutations.length - 1].server_revision : null;
  const nextTombstoneRevision = tombstones.length ? tombstones[tombstones.length - 1].server_revision : null;
  const nextCursor = nextMutationRevision ?? nextTombstoneRevision ?? BigInt(Date.now());
  sendSuccess(res, {
    server_time: new Date().toISOString(),
    cursor: nextCursor.toString(),
    full_resync: fullResync,
    changes: [
      ...mutations.map((m) => ({ entity_type: m.entity_type, entity_id: m.id, operation: m.operation, status: m.status, payload: m.payload, revision: m.server_revision.toString() })),
      ...tombstones.map((t) => ({ entity_type: t.entity_type, entity_id: t.entity_id, operation: 'delete', revision: t.server_revision.toString() })),
    ],
    snapshot: fullResync ? { workers: records[0], work_plans: records[1], attendance: records[2] } : null,
  });
}));

router.post('/exports/reports', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const exportId = crypto.randomUUID();
  const payload = JSON.stringify({
    export_id: exportId,
    farm_id: req.body?.farm_id || null,
    report_type: req.body?.report_type || null,
    format: req.body?.format === 'json' ? 'json' : 'csv',
  });
  await prisma.$executeRaw`
    INSERT INTO processing.job (queue, job_type, idempotency_key, farm_id, payload_json)
    VALUES ('export', 'report.export', ${`report-export:${exportId}`}, ${req.body?.farm_id || null}, ${payload}::jsonb)
  `;
  sendCreated(res, { export_id: exportId, status: 'queued' }, 'Report export queued');
}));

router.get('/exports/reports/:exportId', authenticate, authorize('admin', 'agent'), wrap(async (req, res) => {
  const rows = await prisma.$queryRaw<any[]>`
    SELECT id::text, status, result_json, last_error, created_at, updated_at
      FROM processing.job
     WHERE idempotency_key = ${`report-export:${req.params.exportId}`}
     LIMIT 1
  `;
  if (!rows.length) { sendNotFound(res, 'Export not found'); return; }
  sendSuccess(res, rows[0], 'Export status');
}));

export default router;
