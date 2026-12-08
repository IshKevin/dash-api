/**
 * Every minute: marks active cameras with no edge heartbeat for
 * CAMERA_OFFLINE_AFTER_S (default 1800 s) offline and notifies the farm owner
 * and admins (P1/urgent for entrance and store cameras, else P2), and expires
 * abandoned upload sessions (aborts their S3 multipart uploads).
 */
import logger from '../config/logger';
import { checkOfflineCameras } from '../services/cameras';
import { expireUploadSessions } from '../services/media';

export async function runCameraOfflineJob(now = new Date()): Promise<{ offline: number; expired_sessions: number }> {
  const offline = await checkOfflineCameras(now);
  const expired = await expireUploadSessions(now);
  if (offline || expired) logger.info(`Camera job: ${offline} camera(s) offline, ${expired} upload session(s) expired`);
  return { offline, expired_sessions: expired };
}

let running = false;
export function startCameraOfflineJob(everyMs = 60_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runCameraOfflineJob()
      .catch((error) => logger.error(`Camera offline job failed: ${error}`))
      .finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
