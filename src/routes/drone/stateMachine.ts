/**
 * Drone mission state machine (SMART_FARM_TECHNICAL_OPERATING_MODEL.md §20.3,
 * HARDWARE_READINESS_BUILD.md §3). The single source of allowed transitions.
 *
 *   requested -> technically_reviewed -> quoted -> deposit_paid -> scheduled -> pre_flight_approved
 *     -> in_progress -> media_uploaded -> processing -> reviewed -> delivered -> accepted
 *   processing|reviewed|delivered -> reflight_required -> scheduled
 *   any state before delivered -> cancelled
 */
import { DroneMissionStatus, Prisma } from '@prisma/client';

export const TRANSITIONS: Record<DroneMissionStatus, DroneMissionStatus[]> = {
  requested: ['technically_reviewed', 'cancelled'],
  technically_reviewed: ['quoted', 'cancelled'],
  quoted: ['deposit_paid', 'cancelled'],
  deposit_paid: ['scheduled', 'cancelled'],
  scheduled: ['pre_flight_approved', 'cancelled'],
  pre_flight_approved: ['in_progress', 'cancelled'],
  in_progress: ['media_uploaded', 'cancelled'],
  media_uploaded: ['processing', 'cancelled'],
  processing: ['reviewed', 'reflight_required', 'cancelled'],
  reviewed: ['delivered', 'reflight_required', 'cancelled'],
  delivered: ['accepted', 'reflight_required'],
  accepted: [],
  reflight_required: ['scheduled', 'cancelled'],
  cancelled: [],
};

export const canTransition = (from: DroneMissionStatus, to: DroneMissionStatus) => TRANSITIONS[from].includes(to);

export class TransitionError extends Error {
  constructor(public status: number, message: string, public current?: DroneMissionStatus, public allowed?: DroneMissionStatus[]) {
    super(message);
  }
}

/**
 * Move a mission from its current status to `to` inside a transaction,
 * guarded against concurrent changes, and record the event.
 */
export async function transition(
  tx: Prisma.TransactionClient,
  mission: { id: string; status: DroneMissionStatus },
  to: DroneMissionStatus,
  action: string,
  actorId: string,
  note: string | null = null,
  detail: Prisma.InputJsonValue | undefined = undefined,
  data: Prisma.DroneMissionUncheckedUpdateManyInput = {}
): Promise<DroneMissionStatus> {
  if (!canTransition(mission.status, to)) {
    throw new TransitionError(409, `A mission that is ${mission.status} cannot move to ${to}`, mission.status, TRANSITIONS[mission.status]);
  }
  const r = await tx.droneMission.updateMany({ where: { id: mission.id, status: mission.status }, data: { ...data, status: to } });
  if (!r.count) throw new TransitionError(409, 'The mission changed in the meantime; reload and try again');
  await tx.droneMissionEvent.create({
    data: { mission_id: mission.id, action, from_status: mission.status, to_status: to, actor_id: actorId, note, detail },
  });
  return to;
}

/** Record a non-transition action (consent, flight log, finding…) on the timeline. */
export async function recordEvent(
  tx: Prisma.TransactionClient,
  mission: { id: string; status: DroneMissionStatus },
  action: string,
  actorId: string,
  note: string | null = null,
  detail?: Prisma.InputJsonValue
) {
  await tx.droneMissionEvent.create({
    data: { mission_id: mission.id, action, from_status: mission.status, to_status: mission.status, actor_id: actorId, note, detail },
  });
}
