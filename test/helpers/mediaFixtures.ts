import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../../src/lib/prisma';
import { generateToken } from '../../src/utils/jwt';

export const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** Ed25519 keypair as the gateway agent holds it: base64 raw 32-byte public key. */
export function gatewayKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12);
  return { publicKeyB64: raw.toString('base64'), privateKey };
}

/** Headers signing `${ts}\n${METHOD}\n${path}\n` + body, exactly like the gateway agent. */
export function signHeaders(gatewayId: string, key: crypto.KeyObject, method: string, path: string, body: Buffer = Buffer.alloc(0), ts = Math.floor(Date.now() / 1000)) {
  const msg = Buffer.concat([Buffer.from(`${ts}\n${method.toUpperCase()}\n${path.split('?')[0]}\n`), body]);
  return {
    'X-Gateway-Id': gatewayId,
    'X-Gateway-Timestamp': String(ts),
    'X-Gateway-Signature': crypto.sign(null, msg, key).toString('base64'),
  };
}

export async function makeUser(tag: string, role: 'farmer' | 'agent', stamp: number, territory?: unknown) {
  const email = `${tag}-${stamp}@example.com`;
  const u = await prisma.user.create({
    data: {
      email, password: await bcrypt.hash('TestPass123!', 4), full_name: `Media ${tag}`, role, status: 'active', credentials_claimed: true,
      ...(role === 'agent' ? { agent_profile: { create: { agentId: `VBA-${tag}-${stamp}`, territory: territory as any } } } : {}),
    },
  });
  return { id: u.id, token: generateToken({ id: u.id, email, role }) };
}

export async function makeFarm(farmerId: string, name: string) {
  return prisma.farm.create({
    data: {
      farmName: name, farmerName: name, farmer_id: farmerId, location: { province: 'Eastern Province', district: 'Gatsibo' },
      farm_size: 2, tree_count: 50, varieties: ['Hass'], planting_date: new Date('2022-01-01'),
    },
  });
}

export async function cleanupUsers(userIds: string[]) {
  await prisma.notification.deleteMany({ where: { recipient_id: { in: userIds } } });
  await prisma.dronePilot.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.farmerProfile.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.agentProfile.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

/** Delete every media/camera/security/drone row of the given farms. */
export async function cleanupFarms(farmIds: string[]) {
  const assets = await prisma.mediaAsset.findMany({ where: { farm_id: { in: farmIds } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  const srIds = [
    ...(await prisma.securityEvent.findMany({ where: { farm_id: { in: farmIds } }, select: { service_request_id: true } })).map((e) => e.service_request_id),
    ...(await prisma.droneFinding.findMany({ where: { mission: { farm_id: { in: farmIds } } }, select: { service_request_id: true } })).map((e) => e.service_request_id),
  ].filter((x): x is string => Boolean(x));
  const missionIds = (await prisma.droneMission.findMany({ where: { farm_id: { in: farmIds } }, select: { id: true } })).map((m) => m.id);
  const cameraIds = (await prisma.camera.findMany({ where: { farm_id: { in: farmIds } }, select: { id: true } })).map((c) => c.id);
  await prisma.$executeRawUnsafe(`DELETE FROM processing.job WHERE payload_json->>'asset_id' = ANY($1)`, assetIds).catch(() => undefined);
  await prisma.$executeRawUnsafe(`DELETE FROM processing.outbox_event WHERE aggregate_id = ANY($1)`, assetIds).catch(() => undefined);
  await prisma.notification.deleteMany({ where: { related_entity_id: { in: [...assetIds, ...missionIds, ...cameraIds, ...srIds] } } });
  await prisma.securityEvent.deleteMany({ where: { farm_id: { in: farmIds } } });
  await prisma.droneFinding.deleteMany({ where: { mission_id: { in: missionIds } } });
  // Corrections reference earlier logs: delete newest first.
  const logs = await prisma.droneFlightLog.findMany({ where: { mission_id: { in: missionIds } }, orderBy: { created_at: 'desc' }, select: { id: true } });
  for (const l of logs) await prisma.droneFlightLog.delete({ where: { id: l.id } });
  await prisma.droneMission.deleteMany({ where: { id: { in: missionIds } } });
  await prisma.mediaAsset.deleteMany({ where: { id: { in: assetIds } } });
  await prisma.serviceRequest.deleteMany({ where: { id: { in: srIds } } });
  await prisma.camera.deleteMany({ where: { farm_id: { in: farmIds } } });
  await prisma.nvr.deleteMany({ where: { farm_id: { in: farmIds } } });
  await prisma.iotGateway.deleteMany({ where: { farm_id: { in: farmIds } } });
  await prisma.farm.deleteMany({ where: { id: { in: farmIds } } });
}
