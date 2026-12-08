import { expect } from 'chai';
import { describe, it, before, after } from 'mocha';
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/server';
import { prisma } from '../src/lib/prisma';
import { consumeEngineEvents } from '../src/jobs/engineEventsJob';
import { ensureEngineSchema } from './helpers/engineSchema';

const PUBLIC_KEY = Buffer.alloc(32, 9).toString('base64');

describe('Smart Farm IoT calibration, maintenance, rules and alerts', function () {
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
  let device2Id: string;
  let batchId: string;
  const calibrationIds: string[] = [];
  const ruleKey = `vwc-low-${stamp}`;
  const alertId = crypto.randomUUID();

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function registerFarmer(tag: string, phone: string) {
    const res = await request(app).post('/api/auth/register').send({
      email: `iotcal-${tag}-${stamp}@example.com`,
      password: 'TestPass123!',
      full_name: `IoT cal ${tag}`,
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

  async function addDevice(serial: string, mesh: string) {
    const res = await request(app).post('/api/iot/devices').set(auth(adminToken)).send({
      serial, name: `Station ${serial}`, gateway_id: gatewayId, mesh_node_id: mesh, zone_label: 'Block B', latitude: -1.6, longitude: 30.4,
      report_interval_seconds: 600, low_battery_mv: 3400,
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    return res.body.data.id as string;
  }

  async function setState(id: string, extra = '') {
    await prisma.$executeRawUnsafe(
      `INSERT INTO telemetry.device_state (device_id, farm_id, gateway_id, last_observed_at, last_received_at, last_sequence, freshness, battery_state${extra ? ', seq_expected_24h, seq_received_24h' : ''})
       VALUES ($1, $2, $3, now(), now(), 1, 'FRESH', 'OK'${extra ? `, ${extra}` : ''})
       ON CONFLICT (device_id) DO NOTHING`, id, farmId, gatewayId);
  }

  before(async () => {
    await ensureEngineSchema();
    const admin = await request(app).post('/api/auth/login').send({ email: 'admin@dashboardavocado.com', password: 'admin123456' });
    adminToken = admin.body.data.token;
    adminId = admin.body.data.user.id;
    const suffix = String(stamp).slice(-6);
    ({ token: ownerToken, id: ownerId } = await registerFarmer('owner', `+250785${suffix}`));
    ({ token: otherToken } = await registerFarmer('other', `+250784${suffix}`));
    const farm = await prisma.farm.create({
      data: {
        farmName: `IoT Cal Farm ${stamp}`,
        farmerName: 'IoT cal owner',
        farmer_id: ownerId,
        location: { province: 'Eastern Province', district: 'Gatsibo' },
        farm_size: 2,
        tree_count: 100,
        varieties: ['Hass'],
        planting_date: new Date('2022-01-01'),
      },
    });
    farmId = farm.id;
    const gw = await request(app).post('/api/iot/gateways').set(auth(adminToken))
      .send({ serial: `CGW-${stamp}`, name: 'Cal gateway', farm_id: farmId, public_key: PUBLIC_KEY });
    expect(gw.status, JSON.stringify(gw.body)).to.equal(201);
    gatewayId = gw.body.data.id;
    deviceId = await addDevice(`CST-${stamp}`, '!c0ffee01');
    device2Id = await addDevice(`CST2-${stamp}`, '!c0ffee02');
  });

  after(async () => {
    const devices = await prisma.iotDevice.findMany({ where: { farm_id: farmId }, select: { id: true } });
    const ids = [...devices.map((d) => d.id), gatewayId].filter(Boolean);
    const alerts = await prisma.iotAlert.findMany({ where: { farm_id: farmId }, select: { id: true, service_request_id: true } });
    const srIds = alerts.map((a) => a.service_request_id).filter((x): x is string => Boolean(x));
    await prisma.$executeRawUnsafe('DELETE FROM telemetry.reading WHERE device_id = ANY($1)', ids);
    await prisma.$executeRawUnsafe('DELETE FROM telemetry.device_state WHERE device_id = ANY($1)', ids);
    await prisma.$executeRawUnsafe('DELETE FROM processing.outbox_event WHERE aggregate_id = ANY($1)', ids);
    await prisma.$executeRawUnsafe("DELETE FROM processing.job WHERE payload_json->>'device_id' = ANY($1)", ids);
    if (batchId) await prisma.$executeRawUnsafe('DELETE FROM telemetry.batch WHERE id = $1::uuid', batchId);
    await prisma.notification.deleteMany({ where: { related_entity_id: { in: [...ids, ...alerts.map((a) => a.id), ...srIds] } } });
    await prisma.iotAlert.deleteMany({ where: { farm_id: farmId } });
    await prisma.serviceRequest.deleteMany({ where: { id: { in: srIds } } });
    await prisma.iotAlertRule.deleteMany({ where: { rule_key: ruleKey } });
    await prisma.iotMaintenance.deleteMany({ where: { farm_id: farmId } });
    await prisma.iotCalibration.deleteMany({ where: { device_id: { in: ids } } });
    await prisma.iotDevice.updateMany({ where: { farm_id: farmId }, data: { replaces_device_id: null } });
    await prisma.iotDevice.deleteMany({ where: { farm_id: farmId } });
    await prisma.iotGateway.deleteMany({ where: { farm_id: farmId } });
    await prisma.notification.deleteMany({ where: { recipient_id: { in: userIds } } });
    await prisma.signature.deleteMany({ where: { signer_id: { in: userIds } } });
    await prisma.document.deleteMany({ where: { owner_id: { in: userIds } } });
    await prisma.farm.deleteMany({ where: { farmer_id: { in: userIds } } });
    await prisma.farmerProfile.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  // ── Calibration ────────────────────────────────────────────────────────────

  it('records calibrations in three input styles, versioned, and queues recalibration', async () => {
    const url = `/api/iot/devices/${deviceId}/calibrations`;
    const v1 = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', reference_method: 'gravimetric_sample', gain: 1.1, offset: '0.02', notes: 'Lab sample A' });
    expect(v1.status, JSON.stringify(v1.body)).to.equal(201);
    expect(v1.body.data).to.include({ version: 1, gain: '1.1', offset: '0.02', probe: '', metric: 'soil_vwc', calibrated_by: adminId, recalibration_queued: true });
    calibrationIds.push(v1.body.data.id);

    const v2 = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', reference_method: 'reference_probe', reference_value: 0.3, raw_at_reference: 0.25 });
    expect(v2.status, JSON.stringify(v2.body)).to.equal(201);
    expect(v2.body.data).to.include({ version: 2, gain: '1', offset: '0.05', reference_value: '0.3', raw_at_reference: '0.25' });
    calibrationIds.push(v2.body.data.id);

    const v3 = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', reference_method: 'lab', points: [{ reference: 0.15, raw: 0.2 }, { reference: 0.45, raw: 0.8 }] });
    expect(v3.status, JSON.stringify(v3.body)).to.equal(201);
    expect(v3.body.data).to.include({ version: 3, gain: '0.5', offset: '0.05' });
    calibrationIds.push(v3.body.data.id);

    const probe = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', probe: 'p30', reference_method: 'factory', gain: 1 });
    expect(probe.status).to.equal(201);
    expect(probe.body.data).to.include({ version: 1, probe: 'p30', offset: '0' });
    calibrationIds.push(probe.body.data.id);

    const jobs = await prisma.$queryRawUnsafe<{ queue: string; job_type: string; idempotency_key: string; payload_json: any; farm_id: string }[]>(
      `SELECT queue, job_type, idempotency_key, payload_json, farm_id FROM processing.job WHERE idempotency_key = ANY($1) ORDER BY created_at`,
      calibrationIds.map((id) => `recalibrate:${id}`));
    expect(jobs).to.have.length(4);
    expect(jobs[0]).to.deep.include({ queue: 'telemetry', job_type: 'telemetry.recalibrate', idempotency_key: `recalibrate:${calibrationIds[0]}`, farm_id: farmId });
    expect(jobs[0].payload_json).to.deep.equal({ device_id: deviceId, metric: 'soil_vwc', probe: null });
    expect(jobs[3].payload_json).to.deep.equal({ device_id: deviceId, metric: 'soil_vwc', probe: 'p30' });
  });

  it('refuses bad calibration input', async () => {
    const url = `/api/iot/devices/${deviceId}/calibrations`;
    const equal = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', reference_method: 'lab', points: [{ reference: 0.1, raw: 0.5 }, { reference: 0.4, raw: 0.5 }] });
    expect(equal.status).to.equal(400);
    expect(equal.body.errors.map((e: any) => e.field)).to.include('points');
    const mixed = await request(app).post(url).set(auth(adminToken))
      .send({ metric: 'soil_vwc', reference_method: 'lab', gain: 1, reference_value: 1, raw_at_reference: 1 });
    expect(mixed.status).to.equal(400);
    const health = await request(app).post(url).set(auth(adminToken)).send({ metric: 'battery_mv', reference_method: 'lab', gain: 1 });
    expect(health.status).to.equal(400);
    const noMethod = await request(app).post(url).set(auth(adminToken)).send({ metric: 'soil_vwc', gain: 1 });
    expect(noMethod.status).to.equal(400);
    const farmer = await request(app).post(url).set(auth(ownerToken)).send({ metric: 'soil_vwc', reference_method: 'lab', gain: 1 });
    expect(farmer.status).to.equal(403);
  });

  it('lists calibrations newest first for the farm, 404 for others, and shows the latest per metric on the device', async () => {
    const list = await request(app).get(`/api/iot/devices/${deviceId}/calibrations`).set(auth(ownerToken));
    expect(list.status).to.equal(200);
    expect(list.body.data).to.have.length(4);
    expect(list.body.data[0].id).to.equal(calibrationIds[3]);
    const other = await request(app).get(`/api/iot/devices/${deviceId}/calibrations`).set(auth(otherToken));
    expect(other.status).to.equal(404);

    const dev = await request(app).get(`/api/iot/devices/${deviceId}`).set(auth(ownerToken));
    expect(dev.status).to.equal(200);
    const cal = dev.body.data.calibration.map((c: any) => `${c.metric}/${c.probe}/v${c.version}`).sort();
    expect(cal).to.deep.equal(['soil_vwc//v3', 'soil_vwc/p30/v1']);
    expect(dev.body.data).to.include({ replaces_device_id: null, calibration_waived_reason: null, packet_loss_pct: null });
  });

  // ── Activation ─────────────────────────────────────────────────────────────

  it('blocks activation without calibration and allows it with a waiver', async () => {
    await setState(device2Id);
    const blocked = await request(app).post(`/api/iot/devices/${device2Id}/activate`).set(auth(adminToken));
    expect(blocked.status).to.equal(409);
    expect(blocked.body.message).to.match(/calibration/);
    const waived = await request(app).post(`/api/iot/devices/${device2Id}/activate`).set(auth(adminToken))
      .send({ calibration_waived_reason: 'Rain gauge: tipping bucket, factory volume' });
    expect(waived.status, JSON.stringify(waived.body)).to.equal(200);
    expect(waived.body.data).to.include({ status: 'active', calibration_waived_reason: 'Rain gauge: tipping bucket, factory volume' });

    await setState(deviceId, '100, 95');
    const calibrated = await request(app).post(`/api/iot/devices/${deviceId}/activate`).set(auth(adminToken));
    expect(calibrated.status, JSON.stringify(calibrated.body)).to.equal(200);
    expect(calibrated.body.data.status).to.equal('active');
    expect(calibrated.body.data.packet_loss_pct).to.equal(5);
    expect(calibrated.body.data.state).to.include({ seq_expected_24h: 100, seq_received_24h: 95, packet_loss_pct: 5 });
  });

  // ── Readings ───────────────────────────────────────────────────────────────

  it('shows calibrated values when the engine applied a calibration, raw otherwise', async () => {
    const now = Date.now();
    const [batch] = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO telemetry.batch (gateway_id, batch_uuid, schema_version, record_count)
       VALUES ($1, gen_random_uuid(), 1, 3) RETURNING id::text`, gatewayId);
    batchId = batch.id;
    const insert = (seq: number, minutesAgo: number, raw: string, status: string, calibrated: string | null) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO telemetry.reading (event_id, batch_id, gateway_id, device_id, farm_id, sequence, metric, kind, raw_value, unit, observed_at, schema_version,
                                        calibration_status, calibrated_value, calibration_id)
         VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, 'soil_vwc', 'environment', $6::numeric, 'm3/m3', $7, 1, $8, $9::numeric, $10)`,
        batchId, gatewayId, deviceId, farmId, seq, raw, new Date(now - minutesAgo * 60000), status, calibrated,
        calibrated ? calibrationIds[2] : null);
    await insert(1, 50, '0.20', 'missing', null);
    await insert(2, 30, '0.40', 'applied', '0.25');
    await insert(3, 10, '0.50', 'applied', '0.30');

    const dev = await request(app).get(`/api/iot/devices/${deviceId}`).set(auth(ownerToken));
    const vwc = dev.body.data.latest.find((r: any) => r.metric === 'soil_vwc');
    expect(vwc).to.include({ value: '0.3', raw_value: '0.5', calibration_status: 'applied' });

    const raw = await request(app).get(`/api/iot/devices/${deviceId}/readings?metric=soil_vwc&bucket=raw`).set(auth(ownerToken));
    expect(raw.status).to.equal(200);
    expect(raw.body.data.points.map((p: any) => [p.value, p.raw_value, p.calibration_status])).to.deep.equal([
      ['0.2', '0.2', 'missing'], ['0.25', '0.4', 'applied'], ['0.3', '0.5', 'applied'],
    ]);

    const daily = await request(app).get(`/api/iot/devices/${deviceId}/readings?metric=soil_vwc&bucket=1d`).set(auth(ownerToken));
    const points = daily.body.data.points;
    const total = (k: string) => points.reduce((a: number, p: any) => a + Number(p[k]), 0);
    expect(total('count')).to.equal(3);
    expect(total('uncalibrated_count')).to.equal(1);
    expect(points.map((p: any) => p.max).sort().pop()).to.equal('0.3');
  });

  // ── Maintenance ────────────────────────────────────────────────────────────

  it('logs maintenance against a gateway or device, farm-scoped', async () => {
    const none = await request(app).post('/api/iot/maintenance').set(auth(adminToken))
      .send({ type: 'inspection', finding: 'ok', performed_at: new Date().toISOString() });
    expect(none.status).to.equal(400);
    const badType = await request(app).post('/api/iot/maintenance').set(auth(adminToken))
      .send({ gateway_id: gatewayId, type: 'polish', finding: 'ok', performed_at: new Date().toISOString() });
    expect(badType.status).to.equal(400);
    const res = await request(app).post('/api/iot/maintenance').set(auth(adminToken)).send({
      gateway_id: gatewayId, type: 'inspection', finding: 'Antenna loose', action_taken: 'Tightened',
      performed_at: new Date().toISOString(), next_action_at: new Date(Date.now() + 30 * 86400000).toISOString(),
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    expect(res.body.data).to.include({ farm_id: farmId, gateway_id: gatewayId, device_id: null, type: 'inspection', performed_by: adminId });
    const farmer = await request(app).post('/api/iot/maintenance').set(auth(ownerToken))
      .send({ gateway_id: gatewayId, type: 'inspection', finding: 'x', performed_at: new Date().toISOString() });
    expect(farmer.status).to.equal(403);

    const own = await request(app).get(`/api/iot/maintenance?gateway_id=${gatewayId}`).set(auth(ownerToken));
    expect(own.body.data.map((m: any) => m.finding)).to.include('Antenna loose');
    const other = await request(app).get(`/api/iot/maintenance?farm_id=${farmId}`).set(auth(otherToken));
    expect(other.status).to.equal(200);
    expect(other.body.data).to.deep.equal([]);
  });

  // ── Rules ──────────────────────────────────────────────────────────────────

  it('runs the rule lifecycle: draft, edit, activate, new version, retire previous', async () => {
    const bad = await request(app).post('/api/iot/rules').set(auth(adminToken))
      .send({ rule_key: `${ruleKey}-x`, metric: 'soil_vwc', rule_type: 'below', title: 'No threshold' });
    expect(bad.status).to.equal(400);
    expect(bad.body.errors.map((e: any) => e.field)).to.include('threshold');
    const badBattery = await request(app).post('/api/iot/rules').set(auth(adminToken))
      .send({ metric: 'soil_vwc', rule_type: 'battery_runout', title: 'Wrong metric' });
    expect(badBattery.status).to.equal(400);
    const farmer = await request(app).post('/api/iot/rules').set(auth(ownerToken))
      .send({ rule_key: ruleKey, metric: 'soil_vwc', rule_type: 'below', threshold: 0.15, title: 'Dry soil' });
    expect(farmer.status).to.equal(403);

    const created = await request(app).post('/api/iot/rules').set(auth(adminToken))
      .send({ rule_key: ruleKey, farm_id: farmId, metric: 'soil_vwc', rule_type: 'below', threshold: 0.15, title: 'Dry soil', priority: 'P2' });
    expect(created.status, JSON.stringify(created.body)).to.equal(201);
    expect(created.body.data).to.include({ version: 1, status: 'draft', threshold: '0.15', consecutive: 2, farm_id: farmId });
    const v1 = created.body.data.id;
    const dup = await request(app).post('/api/iot/rules').set(auth(adminToken))
      .send({ rule_key: ruleKey, metric: 'soil_vwc', rule_type: 'below', threshold: 0.15, title: 'Again' });
    expect(dup.status).to.equal(409);

    const edited = await request(app).patch(`/api/iot/rules/${v1}`).set(auth(adminToken)).send({ threshold: 0.12, consecutive: 3 });
    expect(edited.status).to.equal(200);
    expect(edited.body.data).to.include({ id: v1, version: 1, status: 'draft', threshold: '0.12', consecutive: 3 });

    const activated = await request(app).post(`/api/iot/rules/${v1}/activate`).set(auth(adminToken));
    expect(activated.status).to.equal(200);
    expect(activated.body.data).to.include({ status: 'active', approved_by: adminId });
    expect(activated.body.data.approved_at).to.be.a('string');

    const v2res = await request(app).patch(`/api/iot/rules/${v1}`).set(auth(adminToken)).send({ threshold: 0.1 });
    expect(v2res.status, JSON.stringify(v2res.body)).to.equal(201);
    expect(v2res.body.data).to.include({ rule_key: ruleKey, version: 2, status: 'draft', threshold: '0.1', consecutive: 3 });
    const v2 = v2res.body.data.id;
    expect(v2).to.not.equal(v1);
    const second = await request(app).patch(`/api/iot/rules/${v1}`).set(auth(adminToken)).send({ threshold: 0.11 });
    expect(second.status).to.equal(409);

    const still = await request(app).get(`/api/iot/rules/${v1}`).set(auth(adminToken));
    expect(still.body.data).to.include({ status: 'active', threshold: '0.12' });

    const act2 = await request(app).post(`/api/iot/rules/${v2}/activate`).set(auth(adminToken));
    expect(act2.status).to.equal(200);
    const family = await request(app).get(`/api/iot/rules?rule_key=${ruleKey}`).set(auth(adminToken));
    expect(family.body.data.map((r: any) => [r.version, r.status])).to.deep.equal([[2, 'active'], [1, 'retired']]);

    const retiredEdit = await request(app).patch(`/api/iot/rules/${v1}`).set(auth(adminToken)).send({ threshold: 0.2 });
    expect(retiredEdit.status).to.equal(409);
    const farmerRead = await request(app).get('/api/iot/rules').set(auth(ownerToken));
    expect(farmerRead.status).to.equal(403);
  });

  // ── Alerts ─────────────────────────────────────────────────────────────────

  it('turns alert.raised.v1 into an open iot_alert and notifies the farm owner and admins', async () => {
    const rule = await prisma.iotAlertRule.findFirstOrThrow({ where: { rule_key: ruleKey, status: 'active' } });
    const evaluatedAt = new Date().toISOString();
    await prisma.$executeRawUnsafe(
      `INSERT INTO processing.outbox_event (event_type, aggregate_type, aggregate_id, farm_id, priority, payload_json, occurred_at)
       VALUES ('alert.raised.v1', 'iot_device', $1, $2, 'P2', $3::jsonb, now() - interval '1 minute')`,
      deviceId, farmId, JSON.stringify({
        alert_id: alertId, rule_id: rule.id, rule_key: ruleKey, rule_version: rule.version, rule_type: 'below', title: 'Dry soil',
        metric: 'soil_vwc', probe: '', priority: 'P2', device_id: deviceId, serial: `CST-${stamp}`, name: `Station CST-${stamp}`,
        threshold: '0.1', values: ['0.08', '0.07', '0.07'], input_event_ids: [crypto.randomUUID()],
        observed_at: evaluatedAt, detail: {}, evaluated_at: evaluatedAt,
      }));
    expect(await consumeEngineEvents()).to.be.at.least(1);

    const alert = await prisma.iotAlert.findUniqueOrThrow({ where: { id: alertId } });
    expect(alert).to.include({ status: 'open', farm_id: farmId, device_id: deviceId, rule_key: ruleKey, rule_version: 2, priority: 'P2', metric: 'soil_vwc' });
    expect((alert.detail as any).values).to.deep.equal(['0.08', '0.07', '0.07']);
    expect((alert.detail as any).threshold).to.equal('0.1');

    const ownerNotes = await prisma.notification.findMany({ where: { recipient_id: ownerId, related_entity_id: alertId } });
    expect(ownerNotes).to.have.length(1);
    expect(ownerNotes[0].related_entity_type).to.equal('iot_alert');
    expect(ownerNotes[0].title).to.match(/Dry soil/);
    expect(await prisma.notification.count({ where: { recipient_id: adminId, related_entity_id: alertId } })).to.equal(1);
  });

  it('lists alerts by farm access and lets only the owner or an admin acknowledge', async () => {
    const own = await request(app).get(`/api/iot/alerts?farm_id=${farmId}`).set(auth(ownerToken));
    expect(own.status).to.equal(200);
    expect(own.body.data.map((a: any) => a.id)).to.deep.equal([alertId]);
    expect(own.body.data[0]).to.include({ device_name: `Station CST-${stamp}`, status: 'open' });
    const other = await request(app).get(`/api/iot/alerts?farm_id=${farmId}&status=all`).set(auth(otherToken));
    expect(other.body.data).to.deep.equal([]);
    expect((await request(app).get(`/api/iot/alerts/${alertId}`).set(auth(otherToken))).status).to.equal(404);
    expect((await request(app).post(`/api/iot/alerts/${alertId}/acknowledge`).set(auth(otherToken)).send({})).status).to.equal(404);
    const bad = await request(app).get('/api/iot/alerts?status=maybe').set(auth(ownerToken));
    expect(bad.status).to.equal(400);

    const ack = await request(app).post(`/api/iot/alerts/${alertId}/acknowledge`).set(auth(ownerToken)).send({ note: 'Irrigating tonight' });
    expect(ack.status).to.equal(200);
    expect(ack.body.data).to.include({ acknowledged_by: ownerId, acknowledge_note: 'Irrigating tonight' });
    const again = await request(app).post(`/api/iot/alerts/${alertId}/acknowledge`).set(auth(adminToken)).send({});
    expect(again.status).to.equal(409);
  });

  it('creates one maintenance work order per alert', async () => {
    const farmer = await request(app).post(`/api/iot/alerts/${alertId}/work-order`).set(auth(ownerToken)).send({});
    expect(farmer.status).to.equal(403);
    const res = await request(app).post(`/api/iot/alerts/${alertId}/work-order`).set(auth(adminToken)).send({ note: 'Check the drip line' });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    const sr = res.body.data.service_request;
    expect(sr).to.include({ service_type: 'maintenance', farm_id: farmId, farmer_id: ownerId, priority: 'high', status: 'pending', notes: 'Check the drip line' });
    expect(res.body.data.alert.service_request_id).to.equal(sr.id);
    const twice = await request(app).post(`/api/iot/alerts/${alertId}/work-order`).set(auth(adminToken)).send({});
    expect(twice.status).to.equal(409);
  });

  it('applies alert.cleared.v1', async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO processing.outbox_event (event_type, aggregate_type, aggregate_id, farm_id, priority, payload_json)
       VALUES ('alert.cleared.v1', 'iot_device', $1, $2, 'P2', $3::jsonb)`,
      deviceId, farmId, JSON.stringify({
        alert_id: alertId, rule_key: ruleKey, rule_version: 2, device_id: deviceId, serial: `CST-${stamp}`, name: `Station CST-${stamp}`,
        title: 'Dry soil', cleared_at: new Date().toISOString(), evaluated_at: new Date().toISOString(),
      }));
    await consumeEngineEvents();
    const alert = await prisma.iotAlert.findUniqueOrThrow({ where: { id: alertId } });
    expect(alert.status).to.equal('cleared');
    expect(alert.cleared_at).to.be.instanceOf(Date);
    const notes = await prisma.notification.findMany({ where: { recipient_id: ownerId, related_entity_id: alertId }, orderBy: { created_at: 'asc' } });
    expect(notes.map((n) => n.type)).to.deep.equal(['warning', 'success']);
    const open = await request(app).get(`/api/iot/alerts?farm_id=${farmId}`).set(auth(ownerToken));
    expect(open.body.data).to.deep.equal([]);
    const all = await request(app).get(`/api/iot/alerts?farm_id=${farmId}&status=cleared`).set(auth(ownerToken));
    expect(all.body.data).to.have.length(1);
  });

  // ── Replacement ────────────────────────────────────────────────────────────

  it('replaces a device in one transaction', async () => {
    const missing = await request(app).post(`/api/iot/devices/${deviceId}/replace`).set(auth(adminToken)).send({ serial: `NEW-${stamp}` });
    expect(missing.status).to.equal(400);
    const res = await request(app).post(`/api/iot/devices/${deviceId}/replace`).set(auth(adminToken))
      .send({ serial: `NEW-${stamp}`, mesh_node_id: '!c0ffee99', reason: 'Water damage' });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    expect(res.body.data.old_device).to.include({ id: deviceId, status: 'revoked', revoked_reason: `Replaced by NEW-${stamp}: Water damage` });
    expect(res.body.data.device).to.include({
      serial: `NEW-${stamp}`, status: 'commissioning', replaces_device_id: deviceId, gateway_id: gatewayId, farm_id: farmId,
      zone_label: 'Block B', report_interval_seconds: 600, low_battery_mv: 3400, device_type: 'soil_station', name: `Station CST-${stamp}`,
    });
    expect(res.body.data.maintenance).to.include({ type: 'replacement', device_id: deviceId, finding: 'Water damage' });

    const dupSerial = await request(app).post(`/api/iot/devices/${device2Id}/replace`).set(auth(adminToken))
      .send({ serial: `NEW-${stamp}`, reason: 'Again' });
    expect(dupSerial.status).to.equal(409);
    const d2 = await prisma.iotDevice.findUniqueOrThrow({ where: { id: device2Id } });
    expect(d2.status).to.equal('active'); // rolled back
    const again = await request(app).post(`/api/iot/devices/${deviceId}/replace`).set(auth(adminToken)).send({ serial: `NEW2-${stamp}`, reason: 'x' });
    expect(again.status).to.equal(409);
  });
});
