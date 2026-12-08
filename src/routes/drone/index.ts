/**
 * /api/drone — drone operations (docs/HARDWARE_READINESS_BUILD.md §3).
 * ./fleet: aircraft and pilots (admin). ./missions: missions and the state
 * machine (./stateMachine). Mission media are media_asset rows with
 * mission_id and source_type 'drone' (uploaded through /api/media).
 */
import { Router } from 'express';
import fleet from './fleet';
import missions from './missions';

const router = Router();
router.use(fleet);
router.use(missions);

export default router;
