/**
 * Smart Farm IoT: gateway/device registry and telemetry reads.
 *
 * dash-api owns who may send data (this registry). The data engine
 * (pwallet-engine) receives gateway batches, stores readings and tracks
 * freshness; these routes read its tables after checking farm access.
 *
 * Writes (register, commission, revoke) are admin-only until a dedicated
 * engineer role exists. Reads follow farm access: admins all farms, farmers
 * their own, VBAs farms of farmers in their territory. A farm, gateway or
 * device the caller may not see answers 404, never 403, so ids cannot be probed.
 *
 * Modules: ./registry (gateways, devices, activation, replacement,
 * calibrations, readings), ./maintenance, ./rules, ./alerts; shared helpers in
 * ./common.
 */
import { Router } from 'express';
import registry from './registry';
import maintenance from './maintenance';
import rules from './rules';
import alerts from './alerts';

export { METRICS, normalizePublicKey, keyFingerprint } from './common';

const router = Router();
router.use(registry);
router.use(maintenance);
router.use(rules);
router.use(alerts);

export default router;
