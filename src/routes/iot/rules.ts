/**
 * Alert rules (iot_alert_rule), evaluated by the engine's rules pass.
 *
 * A rule family shares a rule_key; each edit of an active rule is a new draft
 * version, so the rule that raised an alert is always known exactly. Activating
 * a version retires the family's previous active version. Only `active` rules
 * are evaluated. Reads: admins and VBAs (VBAs see all-farm rules and rules of
 * farms in their territory). Writes: admins.
 */
import { Router, Response } from 'express';
import crypto from 'crypto';
import { IotAlertRule, IotAlertRuleType, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { authenticate, authorize } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import { AuthenticatedRequest } from '../../types/auth';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendValidationError } from '../../utils/responses';
import {
  DEVICE_TYPES,
  Errors,
  HEALTH_METRICS,
  METRICS,
  admins,
  decimalString,
  farmWhere,
  isUniqueViolation,
  optionalDecimal,
  optionalInt,
  optionalText,
} from './common';

const router = Router();
const ruleReaders = authorize('admin', 'agent');

export const RULE_TYPES: IotAlertRuleType[] = ['below', 'above', 'flatline', 'battery_runout'];
const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const RULE_KEY = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const PROBE = /^[A-Za-z0-9._-]{1,32}$/;

type RuleRow = IotAlertRule & { farm?: { farmName: string } | null };

function presentRule(r: RuleRow) {
  const { farm, ...rest } = r;
  return { ...rest, threshold: decimalString(r.threshold), farm_name: farm?.farmName ?? null };
}

const ruleInclude = { farm: { select: { farmName: true } } } as const;

/** Fields a rule may set; used for create and edit. */
interface RuleFields {
  farm_id: string | null;
  device_type: string | null;
  metric: string;
  probe: string | null;
  rule_type: IotAlertRuleType;
  threshold: number | null;
  consecutive: number;
  window_hours: number | null;
  priority: string;
  title: string;
  description: string | null;
}

/**
 * Read the body over `base` (the current rule when editing) and validate the
 * combined result, including the parameters each rule_type needs.
 */
function ruleFields(b: any, base: RuleFields | null, errors: Errors): RuleFields | null {
  const f: Partial<RuleFields> = base ? { ...base } : { farm_id: null, device_type: null, probe: null, threshold: null, consecutive: 2, window_hours: null, priority: 'P2', description: null };
  if (b.farm_id !== undefined) {
    if (b.farm_id !== null && (typeof b.farm_id !== 'string' || !b.farm_id)) errors.push({ field: 'farm_id', message: 'farm_id must be a farm id or null (all farms)' });
    else f.farm_id = b.farm_id;
  }
  if (b.device_type !== undefined) {
    if (b.device_type !== null && !DEVICE_TYPES.includes(b.device_type)) errors.push({ field: 'device_type', message: `device_type must be null (all) or one of ${DEVICE_TYPES.join(', ')}` });
    else f.device_type = b.device_type;
  }
  if (b.metric !== undefined || !base) {
    if (typeof b.metric !== 'string' || !METRICS.includes(b.metric)) errors.push({ field: 'metric', message: `metric must be one of ${METRICS.join(', ')}` });
    else f.metric = b.metric;
  }
  if (b.probe !== undefined) {
    if (b.probe !== null && b.probe !== '' && (typeof b.probe !== 'string' || !PROBE.test(b.probe))) errors.push({ field: 'probe', message: 'probe must be up to 32 letters, digits, dot, dash or underscore, or null (every probe)' });
    else f.probe = b.probe || null;
  }
  if (b.rule_type !== undefined || !base) {
    if (!RULE_TYPES.includes(b.rule_type)) errors.push({ field: 'rule_type', message: `rule_type must be one of ${RULE_TYPES.join(', ')}` });
    else f.rule_type = b.rule_type;
  }
  const threshold = optionalDecimal(b, 'threshold', errors, true);
  if (threshold !== undefined) f.threshold = threshold;
  const consecutive = optionalInt(b, 'consecutive', 1, 100, errors);
  if (consecutive !== undefined && consecutive !== null) f.consecutive = consecutive;
  const windowHours = optionalInt(b, 'window_hours', 1, 720, errors, true);
  if (windowHours !== undefined) f.window_hours = windowHours;
  if (b.priority !== undefined) {
    if (!PRIORITIES.includes(b.priority)) errors.push({ field: 'priority', message: 'priority must be P1, P2, P3 or P4' });
    else f.priority = b.priority;
  }
  if (b.title !== undefined || !base) {
    if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 150) errors.push({ field: 'title', message: 'title is required (max 150 characters)' });
    else f.title = b.title.trim();
  }
  const description = optionalText(b, 'description', 1000, errors);
  if (description !== undefined) f.description = description;
  if (errors.length) return null;

  // Parameters by rule type.
  switch (f.rule_type) {
    case 'below':
    case 'above':
      if (f.threshold === null || f.threshold === undefined) errors.push({ field: 'threshold', message: `threshold is required for ${f.rule_type} rules` });
      if (HEALTH_METRICS.includes(f.metric!)) errors.push({ field: 'metric', message: `${f.rule_type} rules use calibrated values; ${f.metric} is a device-health metric (use battery_runout for batteries)` });
      break;
    case 'flatline':
      if (f.threshold !== null) errors.push({ field: 'threshold', message: 'flatline rules take no threshold (use window_hours)' });
      break;
    case 'battery_runout':
      if (f.metric !== 'battery_mv') errors.push({ field: 'metric', message: 'battery_runout rules use metric battery_mv' });
      if (f.threshold !== null && (f.threshold! <= 0 || f.threshold! > 20000)) errors.push({ field: 'threshold', message: 'threshold is the battery floor in mV (1–20000), or null for the device setting' });
      break;
  }
  return errors.length ? null : (f as RuleFields);
}

async function farmExists(farmId: string | null): Promise<boolean> {
  if (!farmId) return true;
  return Boolean(await prisma.farm.findUnique({ where: { id: farmId }, select: { id: true } }));
}

/** Rules the caller may see: admins all; VBAs all-farm rules and rules of farms in scope. */
async function ruleScope(req: AuthenticatedRequest): Promise<Prisma.IotAlertRuleWhereInput | null> {
  const scope = await farmWhere(req);
  return scope ? { OR: [{ farm_id: null }, { farm: scope }] } : null;
}

async function visibleRule(req: AuthenticatedRequest, id: string) {
  const scope = await ruleScope(req);
  return prisma.iotAlertRule.findFirst({ where: { AND: [{ id }, ...(scope ? [scope] : [])] }, include: ruleInclude });
}

/** GET /api/iot/rules?status=&rule_key=&farm_id=&metric= */
router.get('/rules', authenticate, ruleReaders, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const where: Prisma.IotAlertRuleWhereInput = {};
  if (req.query.status && ['draft', 'active', 'retired'].includes(String(req.query.status))) where.status = req.query.status as any;
  if (req.query.rule_key) where.rule_key = String(req.query.rule_key);
  if (req.query.farm_id) where.farm_id = String(req.query.farm_id);
  if (req.query.metric) where.metric = String(req.query.metric);
  const scope = await ruleScope(req);
  const rows = await prisma.iotAlertRule.findMany({
    where: scope ? { AND: [where, scope] } : where,
    include: ruleInclude,
    orderBy: [{ rule_key: 'asc' }, { version: 'desc' }],
    take: 1000,
  });
  sendSuccess(res, rows.map(presentRule));
}));

/** GET /api/iot/rules/:id */
router.get('/rules/:id', authenticate, ruleReaders, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const r = await visibleRule(req, req.params.id);
  if (!r) { sendNotFound(res, 'Rule not found'); return; }
  sendSuccess(res, presentRule(r));
}));

/**
 * POST /api/iot/rules
 * { rule_key?, farm_id?, device_type?, metric, probe?, rule_type, threshold?, consecutive?, window_hours?,
 *   priority?, title, description? }  → draft version 1. rule_key defaults to a generated one.
 */
router.post('/rules', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const b = req.body ?? {};
  const errors: Errors = [];
  let ruleKey: string;
  if (b.rule_key !== undefined) {
    if (typeof b.rule_key !== 'string' || !RULE_KEY.test(b.rule_key)) errors.push({ field: 'rule_key', message: 'rule_key must be 3–64 lowercase letters, digits, dot, dash or underscore' });
    ruleKey = b.rule_key;
  } else {
    ruleKey = `rule-${crypto.randomBytes(4).toString('hex')}`;
  }
  const f = ruleFields(b, null, errors);
  if (errors.length || !f) { sendValidationError(res, errors); return; }
  if (!(await farmExists(f.farm_id))) { sendNotFound(res, 'Farm not found'); return; }
  if (await prisma.iotAlertRule.findFirst({ where: { rule_key: ruleKey }, select: { id: true } })) {
    sendError(res, 'A rule with this rule_key already exists; edit it to create a new version', 409);
    return;
  }
  try {
    const r = await prisma.iotAlertRule.create({
      data: { ...f, rule_key: ruleKey, version: 1, status: 'draft', created_by: req.user!.id },
      include: ruleInclude,
    });
    sendCreated(res, presentRule(r), 'Rule created as draft');
  } catch (error) {
    if (isUniqueViolation(error)) { sendError(res, 'A rule with this rule_key already exists', 409); return; }
    throw error;
  }
}));

/**
 * PATCH /api/iot/rules/:id  (same fields as create, except rule_key)
 * Draft: edited in place. Active: a new draft version of the family is created
 * (the active version keeps running until the draft is activated). Retired: 409.
 */
router.patch('/rules/:id', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const r = await prisma.iotAlertRule.findUnique({ where: { id: req.params.id } });
  if (!r) { sendNotFound(res, 'Rule not found'); return; }
  if (r.status === 'retired') { sendError(res, 'A retired rule version cannot be changed; edit the active or draft version', 409); return; }
  const b = req.body ?? {};
  const errors: Errors = [];
  if (b.rule_key !== undefined && b.rule_key !== r.rule_key) errors.push({ field: 'rule_key', message: 'rule_key cannot be changed' });
  const base: RuleFields = {
    farm_id: r.farm_id, device_type: r.device_type, metric: r.metric, probe: r.probe, rule_type: r.rule_type,
    threshold: r.threshold === null ? null : Number(r.threshold), consecutive: r.consecutive, window_hours: r.window_hours,
    priority: r.priority, title: r.title, description: r.description,
  };
  const f = ruleFields(b, base, errors);
  if (errors.length || !f) { sendValidationError(res, errors); return; }
  if (f.farm_id !== r.farm_id && !(await farmExists(f.farm_id))) { sendNotFound(res, 'Farm not found'); return; }

  if (r.status === 'draft') {
    const updated = await prisma.iotAlertRule.update({ where: { id: r.id }, data: f, include: ruleInclude });
    sendSuccess(res, presentRule(updated), 'Draft rule updated');
    return;
  }
  // Active: new draft version.
  const draft = await prisma.iotAlertRule.findFirst({ where: { rule_key: r.rule_key, status: 'draft' }, select: { id: true, version: true } });
  if (draft) { sendError(res, `Version ${draft.version} of this rule is already a draft; edit or retire it first`, 409); return; }
  try {
    const created = await prisma.$transaction(async (tx) => {
      const last = await tx.iotAlertRule.aggregate({ where: { rule_key: r.rule_key }, _max: { version: true } });
      return tx.iotAlertRule.create({
        data: { ...f, rule_key: r.rule_key, version: (last._max.version ?? 0) + 1, status: 'draft', created_by: req.user!.id },
        include: ruleInclude,
      });
    });
    sendCreated(res, presentRule(created), `Draft version ${created.version} created; activate it to replace version ${r.version}`);
  } catch (error) {
    if (isUniqueViolation(error)) { sendError(res, 'Another version was created at the same moment; try again', 409); return; }
    throw error;
  }
}));

/**
 * POST /api/iot/rules/:id/activate
 * Approve a draft: it becomes the family's active version (approved_by/at set)
 * and the previous active version is retired, in one transaction.
 */
router.post('/rules/:id/activate', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const r = await prisma.iotAlertRule.findUnique({ where: { id: req.params.id } });
  if (!r) { sendNotFound(res, 'Rule not found'); return; }
  if (r.status !== 'draft') { sendError(res, `Rule version is ${r.status}; only a draft can be activated`, 409); return; }
  if (r.farm_id && !(await farmExists(r.farm_id))) { sendNotFound(res, 'Farm not found'); return; }
  try {
    const activated = await prisma.$transaction(async (tx) => {
      await tx.iotAlertRule.updateMany({ where: { rule_key: r.rule_key, status: 'active' }, data: { status: 'retired' } });
      const done = await tx.iotAlertRule.updateMany({
        where: { id: r.id, status: 'draft' },
        data: { status: 'active', approved_by: req.user!.id, approved_at: new Date() },
      });
      if (!done.count) throw Object.assign(new Error('rule changed'), { code: 'P2002' });
      return tx.iotAlertRule.findUniqueOrThrow({ where: { id: r.id }, include: ruleInclude });
    });
    sendSuccess(res, presentRule(activated), `Rule version ${activated.version} is active`);
  } catch (error) {
    if (isUniqueViolation(error) || /iot_alert_rule_one_active_idx/.test(String(error))) {
      sendError(res, 'The rule changed at the same moment; reload and try again', 409);
      return;
    }
    throw error;
  }
}));

/** POST /api/iot/rules/:id/retire — stop evaluating an active version, or drop a draft. */
router.post('/rules/:id/retire', authenticate, admins, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const r = await prisma.iotAlertRule.findUnique({ where: { id: req.params.id } });
  if (!r) { sendNotFound(res, 'Rule not found'); return; }
  if (r.status === 'retired') { sendError(res, 'Rule version is already retired', 409); return; }
  const updated = await prisma.iotAlertRule.update({ where: { id: r.id }, data: { status: 'retired' }, include: ruleInclude });
  sendSuccess(res, presentRule(updated), 'Rule retired');
}));

export default router;
