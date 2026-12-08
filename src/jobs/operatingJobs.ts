import { prisma } from '../lib/prisma';
import logger from '../config/logger';
import { encryptSecret } from '../services/secretBox';

function nextRunDate(current: Date, recurrence: string): Date | null {
  const next = new Date(current);
  if (recurrence === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (recurrence === 'weekly') next.setUTCDate(next.getUTCDate() + 7);
  else if (recurrence === 'monthly') {
    const preferredDay = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(preferredDay, lastDay));
  }
  else return null;
  return next;
}

async function encryptLegacyWorkerIds(): Promise<void> {
  const legacyWorkers = await prisma.$queryRaw<Array<{ id: string; national_id_encrypted: string }>>`
    SELECT id, national_id_encrypted
      FROM "Worker"
     WHERE national_id_encrypted IS NOT NULL
       AND national_id_encrypted NOT LIKE 'v1:%'
  `;
  for (const worker of legacyWorkers) {
    await prisma.worker.update({
      where: { id: worker.id }, data: { national_id_encrypted: encryptSecret(worker.national_id_encrypted) },
    });
  }
  if (legacyWorkers.length) logger.info(`Encrypted ${legacyWorkers.length} legacy worker national ID value(s)`);
}

export async function runOperatingJobs(now = new Date()): Promise<{ expired_grants: number; scheduled_reports: number }> {
  const [roleGrants, institutionGrants, entitlements] = await Promise.all([
    prisma.roleGrant.updateMany({ where: { status: 'active', expires_at: { lte: now } }, data: { status: 'expired', revoked_at: now, revoke_reason: 'Grant expired' } }),
    prisma.institutionGrant.updateMany({ where: { status: 'active', expires_at: { lte: now } }, data: { status: 'expired', revoked_at: now, revoke_reason: 'Grant expired' } }),
    prisma.featureEntitlement.updateMany({ where: { status: 'active', expires_at: { lte: now } }, data: { status: 'expired' } }),
  ]);
  const schedules = await prisma.scheduledReport.findMany({
    where: { active: true, next_run_at: { lte: now } }, orderBy: { next_run_at: 'asc' }, take: 50,
  });
  let scheduledReports = 0;
  for (const schedule of schedules) {
    const exportId = `${schedule.id}-${schedule.next_run_at.getTime()}`;
    const next = nextRunDate(schedule.next_run_at, schedule.recurrence);
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.scheduledReport.updateMany({
        where: { id: schedule.id, active: true, next_run_at: schedule.next_run_at },
        data: { active: next !== null, next_run_at: next ?? schedule.next_run_at, last_run_at: now, last_export_id: exportId },
      });
      if (!claimed.count) return;
      const payload = JSON.stringify({ export_id: exportId, farm_id: schedule.farm_id, report_type: schedule.report_type, format: schedule.format });
      await tx.$executeRaw`
        INSERT INTO processing.job (queue, job_type, idempotency_key, farm_id, payload_json)
        VALUES ('export', 'report.export', ${`report-export:${exportId}`}, ${schedule.farm_id}, ${payload}::jsonb)
        ON CONFLICT (idempotency_key) DO NOTHING
      `;
      scheduledReports++;
    });
  }
  const expired = roleGrants.count + institutionGrants.count + entitlements.count;
  if (expired || scheduledReports) logger.info(`Operating jobs: expired ${expired} grant(s), queued ${scheduledReports} scheduled report(s)`);
  return { expired_grants: expired, scheduled_reports: scheduledReports };
}

let running = false;
export function startOperatingJobs(everyMs = 60_000): NodeJS.Timeout {
  running = true;
  Promise.all([runOperatingJobs(), encryptLegacyWorkerIds()])
    .catch((error) => logger.error(`Initial operating jobs failed: ${error}`))
    .finally(() => { running = false; });
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runOperatingJobs().catch((error) => logger.error(`Operating jobs failed: ${error}`)).finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
