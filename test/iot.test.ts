import { expect } from 'chai';
import { describe, it, before, after } from 'mocha';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../src/server';
import { prisma } from '../src/lib/prisma';
import { consumeEngineEvents } from '../src/jobs/engineEventsJob';
import { normalizePublicKey, keyFingerprint } from '../src/routes/iot';

// 32-byte Ed25519 public key (any 32 bytes are accepted by the registry).
const PUBLIC_KEY = Buffer.alloc(32, 7).toString('base64');

async function ensureEngineSchema() {
  const [{ exists }] = await prisma.$queryRawUnsafe<{ exists: boolean }[]>(
    "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'telemetry') AS exists"
  );
  if (exists) return;
  const sql = fs.readFileSync(path.join(__dirname, 'fixtures', 'engine_schema.sql'), 'utf8');
  // Strip comments, then run statement by statement (Prisma runs one per call).
  const statements = sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of statements) await prisma.$executeRawUnsafe(s);
}

describe('Smart Farm IoT registry, telemetry reads and engine events', function () {
  this.timeout(30000);

  const stamp = Date.now();
  const userIds: string[] = [];
  let adminToken: string;
  let adminId: string;
  let ownerToken: string;
  let ownerId: string;
  let otherToken: string;
  let farmId: string;
  let gatewayId: string;
  let deviceId: string;
  let batchId: string;

  async function registerFarmer(tag: string, phone: string) {
    const res = await request(app).post('/api/auth/register').send({
      email: `iot-${tag}-${stamp}@example.com`,
      password: 'TestPass123!',
      full_name: `IoT ${tag}`,
      phone,
      role: 'farmer',
      gender: 'Female',
      province: 'Eastern Province',
      district: 'Gatsibo',
      farm_size: 2,
      avocado_type: 'Hass',
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    userIds.push(res.body.data.user.id);
    return { token: res.body.data.token as string, id: res.body.data.user.id as string };
  }

  before(async () => {
    await ensureEngineSchema();
    const admin = await request(app).post('/api/auth/login').send({ email: 'admin@dashboardavocado.com', password: 'admin123456' });
    adminToken = admin.body.data.token;
    adminId = admin.body.data.user.id;
    const suffix = String(stamp).slice(-6);
    ({ token: ownerToken, id: ownerId } = await registerFarmer('owner', `+250787${suffix}`));
    ({ token: otherToken } = await registerFarmer('other', `+250786${suffix}`));
    const farm = await prisma.farm.create({
      data: {
        farmName: `IoT Test Farm ${stamp}`,
        farmerName: 'IoT owner',
        farmer_id: ownerId,
        location: { province: 'Eastern Province', district: 'Gatsibo' },
        farm_size: 2,
        tree_count: 100,
        varieties: ['Hass'],
        planting_date: new Date('2022-01-01'),
      },
    });
    farmId = farm.id;
  });

  after(async () => {
    const devices = await prisma.iotDevice.findMany({ where: { farm_id: farmId }, select: { id: true } });
    const gateways = await prisma.iotGateway.findMany({ where: { farm_id: farmId }, select: { id: true } });
    const ids = [...devices.map((d) => d.id), ...gateways.map((g) => g.id)];
    if (ids.length) {
      await prisma.$executeRawUnsafe('DELETE FROM telemetry.reading WHERE device_id = ANY($1)', ids);
      await prisma.$executeRawUnsafe('DELETE FROM telemetry.device_state WHERE device_id = ANY($1)', ids);
      await prisma.$executeRawUnsafe('DELETE FROM processing.outbox_event WHERE aggregate_id = ANY($1)', ids);
      if (batchId) await prisma.$executeRawUnsafe('DELETE FROM telemetry.batch WHERE id = $1::uuid', batchId);
      await prisma.notification.deleteMany({ where: { related_entity_id: { in: ids } } });
    }
    await prisma.iotDevice.deleteMany({ where: { farm_id: farmId } });
    await prisma.iotGateway.deleteMany({ where: { farm_id: farmId } });
    await prisma.notification.deleteMany({ where: { recipient_id: { in: userIds } } });
    await prisma.signature.deleteMany({ where: { signer_id: { in: userIds } } });
    await prisma.document.deleteMany({ where: { owner_id: { in: userIds } } });
    await prisma.farm.deleteMany({ where: { farmer_id: { in: userIds } } });
    await prisma.farmerProfile.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('validates public keys and shows a fingerprint', () => {
    expect(normalizePublicKey(PUBLIC_KEY)).to.equal(PUBLIC_KEY);
    expect(normalizePublicKey('not a key')).to.equal(null);
    expect(normalizePublicKey(Buffer.alloc(31).toString('base64'))).to.equal(null);
    expect(keyFingerprint(PUBLIC_KEY)).to.match(/^[0-9a-f]{4}(:[0-9a-f]{4}){3}$/);
  });

  it('registers a gateway as pending without a key, and refuses bad input', async () => {
    const bad = await request(app).post('/api/iot/gateways').set(auth(adminToken))
      .send({ serial: 'x', name: '', farm_id: farmId, public_key: 'abc' });
    expect(bad.status).to.equal(400);
    expect(bad.body.errors.map((e: any) => e.field)).to.include.members(['serial', 'name', 'public_key']);

    const res = await request(app).post('/api/iot/gateways').set(auth(adminToken))
      .send({ serial: `GW-${stamp}`, name: 'North gateway', farm_id: farmId });
    expect(res.status).to.equal(201);
    expect(res.body.data.status).to.equal('pending');
    expect(res.body.data.has_public_key).to.equal(false);
    expect(res.body.data).to.not.have.property('public_key');
    gatewayId = res.body.data.id;

    const dup = await request(app).post('/api/iot/gateways').set(auth(adminToken))
      .send({ serial: `GW-${stamp}`, name: 'Again', farm_id: farmId });
    expect(dup.status).to.equal(409);
  });

  it('only admins register hardware', async () => {
    const res = await request(app).post('/api/iot/gateways').set(auth(ownerToken))
      .send({ serial: `GW2-${stamp}`, name: 'Mine', farm_id: farmId });
    expect(res.status).to.equal(403);
  });

  it('activates the gateway when its public key is added', async () => {
    const res = await request(app).patch(`/api/iot/gateways/${gatewayId}`).set(auth(adminToken)).send({ public_key: PUBLIC_KEY });
    expect(res.status).to.equal(200);
    expect(res.body.data.status).to.equal('active');
    expect(res.body.data.public_key_fingerprint).to.equal(keyFingerprint(PUBLIC_KEY));
  });

  it('registers a device behind the gateway in commissioning', async () => {
    const res = await request(app).post('/api/iot/devices').set(auth(adminToken)).send({
      serial: `ST-${stamp}`, name: 'Block A station', gateway_id: gatewayId, mesh_node_id: '!a1b2c3d4',
      report_interval_seconds: 900, zone_label: 'Block A',
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    expect(res.body.data.status).to.equal('commissioning');
    expect(res.body.data.farm_id).to.equal(farmId);
    deviceId = res.body.data.id;

    const sameNode = await request(app).post('/api/iot/devices').set(auth(adminToken))
      .send({ serial: `ST2-${stamp}`, name: 'Clash', gateway_id: gatewayId, mesh_node_id: '!a1b2c3d4' });
    expect(sameNode.status).to.equal(409);
  });

  it('refuses to accept an installation before the device has reported', async () => {
    const res = await request(app).post(`/api/iot/devices/${deviceId}/activate`).set(auth(adminToken));
    expect(res.status).to.equal(409);
  });

  it('shows NO_DATA, not zero, before the engine has heard from the device', async () => {
    const res = await request(app).get(`/api/iot/farms/${farmId}/overview`).set(auth(ownerToken));
    expect(res.status).to.equal(200);
    expect(res.body.data.summary).to.include({ devices: 1, no_data: 1, fresh: 0 });
    expect(res.body.data.devices[0].state).to.equal(null);
    expect(res.body.data.devices[0].latest).to.deep.equal([]);
  });

  it('shows engine state and latest readings once data has arrived', async () => {
    const now = Date.now();
    const [batch] = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO telemetry.batch (gateway_id, batch_uuid, schema_version, record_count)
       VALUES ($1, gen_random_uuid(), 1, 3) RETURNING id::text`, gatewayId);
    batchId = batch.id;
    const insert = (seq: number, minutesAgo: number, metric: string, value: string, unit: string, kind = 'environment') =>
      prisma.$executeRawUnsafe(
        `INSERT INTO telemetry.reading (event_id, batch_id, gateway_id, device_id, farm_id, sequence, metric, kind, raw_value, unit, observed_at, schema_version)
         VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, $6, $7, $8::numeric, $9, $10, 1)`,
        batchId, gatewayId, deviceId, farmId, seq, metric, kind, value, unit, new Date(now - minutesAgo * 60000));
    await insert(1, 125, 'soil_vwc', '0.30', 'm3/m3');
    await insert(2, 65, 'soil_vwc', '0.26', 'm3/m3');
    await insert(3, 5, 'soil_vwc', '0.24', 'm3/m3');
    await insert(3, 5, 'battery_mv', '3900', 'mV', 'health');
    await prisma.$executeRawUnsafe(
      `INSERT INTO telemetry.device_state (device_id, farm_id, gateway_id, last_observed_at, last_received_at, last_sequence, freshness, battery_mv, battery_state)
       VALUES ($1, $2, $3, $4, now(), 3, 'FRESH', 3900, 'OK')`, deviceId, farmId, gatewayId, new Date(now - 5 * 60000));

    const res = await request(app).get(`/api/iot/farms/${farmId}/overview`).set(auth(ownerToken));
    expect(res.body.data.summary).to.include({ devices: 1, fresh: 1, no_data: 0 });
    const dev = res.body.data.devices[0];
    expect(dev.state.freshness).to.equal('FRESH');
    expect(dev.state.battery_mv).to.equal('3900');
    const vwc = dev.latest.find((r: any) => r.metric === 'soil_vwc');
    expect(vwc.value).to.equal('0.24');
  });

  it('accepts the installation after the commissioning sample', async () => {
    const res = await request(app).post(`/api/iot/devices/${deviceId}/activate`).set(auth(adminToken));
    expect(res.status).to.equal(200);
    expect(res.body.data.status).to.equal('active');
    expect(res.body.data.activated_by).to.equal(adminId);
  });

  it('returns raw and bucketed series without inventing points', async () => {
    const raw = await request(app).get(`/api/iot/devices/${deviceId}/readings?metric=soil_vwc&bucket=raw`).set(auth(ownerToken));
    expect(raw.status).to.equal(200);
    expect(raw.body.data.points.map((p: any) => p.value)).to.deep.equal(['0.3', '0.26', '0.24']);

    const hourly = await request(app).get(`/api/iot/devices/${deviceId}/readings?metric=soil_vwc&bucket=1h`).set(auth(ownerToken));
    expect(hourly.status).to.equal(200);
    const counts = hourly.body.data.points.map((p: any) => p.count);
    expect(counts.reduce((a: number, b: number) => a + b, 0)).to.equal(3);
    expect(hourly.body.data.points.length).to.be.at.most(3);

    const bad = await request(app).get(`/api/iot/devices/${deviceId}/readings?metric=gold&bucket=week`).set(auth(ownerToken));
    expect(bad.status).to.equal(400);
    const tooLong = await request(app)
      .get(`/api/iot/devices/${deviceId}/readings?metric=soil_vwc&bucket=raw&from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z`)
      .set(auth(ownerToken));
    expect(tooLong.status).to.equal(400);
  });

  it('hides another farm\'s hardware and data behind 404', async () => {
    for (const url of [
      `/api/iot/farms/${farmId}/overview`,
      `/api/iot/devices/${deviceId}`,
      `/api/iot/gateways/${gatewayId}`,
      `/api/iot/devices/${deviceId}/readings?metric=soil_vwc`,
    ]) {
      const res = await request(app).get(url).set(auth(otherToken));
      expect(res.status, url).to.equal(404);
    }
    const list = await request(app).get(`/api/iot/devices?farm_id=${farmId}`).set(auth(otherToken));
    expect(list.status).to.equal(200);
    expect(list.body.data).to.deep.equal([]);
    const own = await request(app).get('/api/iot/devices').set(auth(ownerToken));
    expect(own.body.data.map((d: any) => d.id)).to.include(deviceId);
    expect(own.body.data[0]).to.not.have.property('created_by');
  });

  it('turns engine events into notifications exactly once', async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO processing.outbox_event (event_type, aggregate_type, aggregate_id, farm_id, priority, payload_json)
       VALUES ('device.offline.v1', 'iot_device', $1, $2, 'P2', $3::jsonb),
              ('something.unknown.v1', 'iot_device', $1, $2, 'P4', '{}'::jsonb)`,
      deviceId, farmId, JSON.stringify({ device_id: deviceId, serial: `ST-${stamp}`, name: 'Block A station', last_observed_at: new Date().toISOString() }));

    const handled = await consumeEngineEvents();
    expect(handled).to.be.at.least(2);
    expect(await consumeEngineEvents()).to.equal(0);

    const ownerNotes = await prisma.notification.findMany({ where: { recipient_id: ownerId, related_entity_id: deviceId } });
    expect(ownerNotes).to.have.length(1);
    expect(ownerNotes[0].title).to.equal('Sensor offline: Block A station');
    expect(ownerNotes[0].related_entity_type).to.equal('iot_device');
    const adminNotes = await prisma.notification.count({ where: { recipient_id: adminId, related_entity_id: deviceId } });
    expect(adminNotes).to.equal(1);

    const consumed = await prisma.$queryRawUnsafe<{ event_type: string; consumed_by: string }[]>(
      'SELECT event_type, consumed_by FROM processing.outbox_event WHERE aggregate_id = $1 ORDER BY event_type', deviceId);
    expect(consumed).to.deep.equal([
      { event_type: 'device.offline.v1', consumed_by: 'dash-api' },
      { event_type: 'something.unknown.v1', consumed_by: 'dash-api:ignored' },
    ]);
  });

  it('blocks deleting a farm that has hardware', async () => {
    const res = await request(app).delete(`/api/farms/${farmId}`).set(auth(adminToken));
    expect(res.status).to.equal(409);
    expect(res.body.message).to.match(/iot/);
  });

  it('revokes a device with a reason, and a revoked device cannot change', async () => {
    const noReason = await request(app).post(`/api/iot/devices/${deviceId}/revoke`).set(auth(adminToken)).send({});
    expect(noReason.status).to.equal(400);
    const res = await request(app).post(`/api/iot/devices/${deviceId}/revoke`).set(auth(adminToken)).send({ reason: 'Stolen' });
    expect(res.status).to.equal(200);
    expect(res.body.data.status).to.equal('revoked');
    const patch = await request(app).patch(`/api/iot/devices/${deviceId}`).set(auth(adminToken)).send({ name: 'x' });
    expect(patch.status).to.equal(409);
    const overview = await request(app).get(`/api/iot/farms/${farmId}/overview`).set(auth(ownerToken));
    expect(overview.body.data.summary.devices).to.equal(0);
  });
});
