import { expect } from 'chai';
import { describe, it, before, after } from 'mocha';
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/server';
import { prisma } from '../src/lib/prisma';
import { ensureEngineSchema } from './helpers/engineSchema';
import { cleanupFarms, cleanupUsers, makeFarm, makeUser, sha256 } from './helpers/mediaFixtures';

describe('Drone operations: fleet, mission state machine, append-only logs', function () {
  this.timeout(60000);

  const stamp = Date.now();
  const userIds: string[] = [];
  const farmIds: string[] = [];
  const aircraftIds: string[] = [];
  let adminToken: string;
  let owner: { id: string; token: string };
  let other: { id: string; token: string };
  let agent: { id: string; token: string };
  let farmId: string;
  let aircraftId: string;
  let pilotId: string;
  let missionId: string;
  let logId: string;
  let findingId: string;
  let finding2Id: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const post = (path: string, token: string, body: object = {}) => request(app).post(`/api/drone/missions/${missionId}${path}`).set(auth(token)).send(body);
  const statusOf = async () => (await prisma.droneMission.findUniqueOrThrow({ where: { id: missionId } })).status;
  const goodPreflight = { owner_authorization_confirmed: true, privacy_check: true, airspace_check: true, weather_ok: true, equipment_ok: true, battery_ids: ['B1', 'B2'], weather_snapshot: { wind_ms: 3 } };

  before(async () => {
    await ensureEngineSchema();
    const admin = await request(app).post('/api/auth/login').send({ email: 'admin@dashboardavocado.com', password: 'admin123456' });
    adminToken = admin.body.data.token;
    owner = await makeUser('drone-owner', 'farmer', stamp);
    other = await makeUser('drone-other', 'farmer', stamp);
    agent = await makeUser('drone-vba', 'agent', stamp, [{ province: 'Eastern Province', district: 'Gatsibo' }]);
    userIds.push(owner.id, other.id, agent.id);
    farmId = (await makeFarm(owner.id, `Drone Farm ${stamp}`)).id;
    farmIds.push(farmId);
  });

  after(async () => {
    await cleanupFarms(farmIds);
    await prisma.droneAircraft.deleteMany({ where: { id: { in: aircraftIds } } });
    await cleanupUsers(userIds);
  });

  it('registers aircraft and a pilot (admin only; licence reference write-only)', async () => {
    expect((await request(app).post('/api/drone/aircraft').set(auth(owner.token)).send({})).status).to.equal(403);
    const a = await request(app).post('/api/drone/aircraft').set(auth(adminToken)).send({ serial: `DJI-${stamp}`, name: 'Mavic 3M', model: 'Mavic 3 Multispectral', battery_ids: ['B1', 'B2', 'B3'] });
    expect(a.status, JSON.stringify(a.body)).to.equal(201);
    aircraftId = a.body.data.id;
    aircraftIds.push(aircraftId);
    const p = await request(app).post('/api/drone/pilots').set(auth(adminToken)).send({ user_id: agent.id, licence_reference: 'RCAA-LIC-99881', licence_expires_at: new Date(Date.now() + 365 * 86400_000).toISOString(), qualification: 'RCAA Part 107 equiv.' });
    expect(p.status, JSON.stringify(p.body)).to.equal(201);
    pilotId = p.body.data.id;
    expect(p.body.data.has_licence_reference).to.equal(true);
    expect(JSON.stringify(p.body)).not.to.include('RCAA-LIC');
    expect(JSON.stringify((await request(app).get('/api/drone/pilots').set(auth(adminToken))).body)).not.to.include('RCAA-LIC');
    expect((await request(app).post('/api/drone/pilots').set(auth(adminToken)).send({ user_id: owner.id })).status).to.equal(400);
  });

  it('lets the farm owner request a mission; reads are farm-scoped (404 otherwise)', async () => {
    const res = await request(app).post('/api/drone/missions').set(auth(owner.token)).send({ farm_id: farmId, request_type: 'crop_health', purpose: 'Check canopy stress in block A' });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    missionId = res.body.data.id;
    expect(res.body.data.status).to.equal('requested');
    expect(res.body.data.mission_number).to.match(/^DM-\d{8}-/);
    expect(res.body.data.events[0]).to.include({ action: 'request', from_status: null, to_status: 'requested' });
    expect((await request(app).post('/api/drone/missions').set(auth(other.token)).send({ farm_id: farmId, request_type: 'survey', purpose: 'x' })).status).to.equal(404);
    expect((await request(app).get(`/api/drone/missions/${missionId}`).set(auth(other.token))).status).to.equal(404);
    expect((await request(app).get(`/api/drone/missions/${missionId}`).set(auth(agent.token))).status).to.equal(200);
    const list = await request(app).get('/api/drone/missions').set(auth(other.token));
    expect(list.body.data.map((m: any) => m.id)).not.to.include(missionId);
  });

  it('refuses illegal transitions with 409 and non-staff actions with 403', async () => {
    const res = await post('/quote', adminToken, { amount_minor: 100000, deposit_minor: 30000, currency: 'RWF' });
    expect(res.status).to.equal(409);
    expect(res.body.code).to.equal('ILLEGAL_TRANSITION');
    expect(res.body.current_status).to.equal('requested');
    expect(res.body.allowed).to.deep.equal(['technically_reviewed', 'cancelled']);
    expect((await post('/review', owner.token)).status).to.equal(403);
    expect((await post('/start', adminToken)).status).to.equal(409);
    expect((await post('/deliver', adminToken)).status).to.equal(409);
  });

  it('walks review → quote → deposit → schedule', async () => {
    expect((await post('/review', adminToken, { notes: 'Fly at 60 m, multispectral', planned_altitude_m: 60, sensor_package: 'multispectral' })).status).to.equal(200);
    expect((await post('/quote', adminToken, { amount_minor: 100000, deposit_minor: 200000, currency: 'RWF' })).status).to.equal(400);
    expect((await post('/quote', adminToken, { amount_minor: 100000, deposit_minor: 30000, currency: 'USD' })).status).to.equal(400);
    expect((await post('/quote', adminToken, { amount_minor: 100.5, deposit_minor: 30000, currency: 'RWF' })).status).to.equal(400);
    const q = await post('/quote', adminToken, { amount_minor: 100000, deposit_minor: 30000, currency: 'RWF' });
    expect(q.status).to.equal(200);
    expect(q.body.data).to.include({ status: 'quoted', quote_amount_minor: 100000, deposit_minor: 30000, currency: 'RWF' });
    expect((await post('/deposit', adminToken, { reference: 'MOMO-123' })).status).to.equal(200);
    expect((await post('/schedule', adminToken, { pilot_id: pilotId, aircraft_id: aircraftId })).status).to.equal(400);
    const s = await post('/schedule', adminToken, { pilot_id: pilotId, aircraft_id: aircraftId, scheduled_at: new Date(Date.now() + 86400_000).toISOString() });
    expect(s.status, JSON.stringify(s.body)).to.equal(200);
    expect(s.body.data.status).to.equal('scheduled');
    expect(s.body.data.pilot.full_name).to.be.a('string');
    expect(s.body.data.pilot.email).to.be.a('string');
    const asOwner = await request(app).get(`/api/drone/missions/${s.body.data.id}`).set(auth(owner.token));
    expect(asOwner.status).to.equal(200);
    expect(asOwner.body.data.pilot.full_name).to.be.a('string');
    expect(asOwner.body.data.pilot.licence_valid).to.equal(true);
    expect(asOwner.body.data.pilot).to.not.have.any.keys('email', 'phone', 'has_licence_reference', 'licence_expires_at', 'user_id');
  });

  it('requires owner consent and a passed pre-flight check before launch', async () => {
    expect((await post('/start', adminToken)).status).to.equal(409);
    const noConsent = await post('/preflight', adminToken, goodPreflight);
    expect(noConsent.status).to.equal(201);
    expect(noConsent.body.data.status).to.equal('scheduled');
    expect(noConsent.body.message).to.include('owner_consent_not_recorded');
    expect((await post('/authorize', other.token)).status).to.equal(404);
    expect((await post('/authorize', agent.token)).status).to.equal(403);
    const consent = await post('/authorize', owner.token, { note: 'OK to fly over my farm' });
    expect(consent.status, JSON.stringify(consent.body)).to.equal(200);
    expect(consent.body.data.owner_consent_by).to.equal(owner.id);
    expect((await post('/authorize', owner.token)).status).to.equal(409);
    const windy = await post('/preflight', adminToken, { ...goodPreflight, weather_ok: false });
    expect(windy.status).to.equal(201);
    expect(windy.body.data.status).to.equal('scheduled');
    expect((await post('/preflight', adminToken, { ...goodPreflight, privacy_check: 'yes' })).status).to.equal(400);
    expect((await post('/start', adminToken)).status).to.equal(409);
    const ok = await post('/preflight', adminToken, goodPreflight);
    expect(ok.status).to.equal(201);
    expect(ok.body.data.status).to.equal('pre_flight_approved');
    expect(ok.body.data.preflight_checks.map((c: any) => c.passed)).to.deep.equal([false, false, true]);
    expect((await post('/start', adminToken)).body.data.status).to.equal('in_progress');
  });

  it('keeps flight logs append-only: corrections are new rows', async () => {
    expect((await post('/media-uploaded', adminToken)).status).to.equal(409);
    const takeoff = new Date(Date.now() - 3600_000);
    const log = await post('/flight-logs', adminToken, { takeoff_at: takeoff.toISOString(), landing_at: new Date(takeoff.getTime() + 1200_000).toISOString(), takeoff_latitude: -1.6, takeoff_longitude: 30.4, battery_ids: ['B1'] });
    expect(log.status, JSON.stringify(log.body)).to.equal(201);
    logId = log.body.data.flight_logs[0].id;
    expect((await post('/flight-logs', adminToken, { takeoff_at: takeoff.toISOString(), corrects_log_id: logId })).status).to.equal(400);
    const fix = await post('/flight-logs', adminToken, { takeoff_at: takeoff.toISOString(), landing_at: new Date(takeoff.getTime() + 1500_000).toISOString(), corrects_log_id: logId, correction_reason: 'Landing time misread', incident_notes: 'none' });
    expect(fix.status).to.equal(201);
    const logs = fix.body.data.flight_logs;
    expect(logs).to.have.length(2);
    expect(logs[0]).to.include({ id: logId, is_current: false });
    expect(logs[0].superseded_by_id).to.equal(logs[1].id);
    expect(logs[1]).to.include({ corrects_log_id: logId, is_current: true, correction_reason: 'Landing time misread' });
    expect((await post('/flight-logs', adminToken, { takeoff_at: takeoff.toISOString(), corrects_log_id: logId, correction_reason: 'again' })).status).to.equal(409);
    // No route edits or deletes a log…
    for (const m of ['put', 'patch', 'delete'] as const) {
      expect((await request(app)[m](`/api/drone/missions/${missionId}/flight-logs/${logId}`).set(auth(adminToken)).send({})).status).to.equal(404);
    }
    // …and the database refuses an UPDATE.
    let refused = false;
    try {
      await prisma.droneFlightLog.update({ where: { id: logId }, data: { incident_notes: 'rewritten' } });
    } catch {
      refused = true;
    }
    expect(refused).to.equal(true);
    const check = await prisma.dronePreflightCheck.findFirstOrThrow({ where: { mission_id: missionId } });
    await prisma.dronePreflightCheck.update({ where: { id: check.id }, data: { notes: 'x' } }).then(() => { throw new Error('updated'); }, () => undefined);
  });

  it('needs uploaded media before media-uploaded, then moves to processing', async () => {
    expect((await post('/media-uploaded', adminToken)).status).to.equal(409);
    const data = crypto.randomBytes(5000);
    const s = await request(app).post('/api/media/upload-sessions').set(auth(adminToken)).send({
      farm_id: farmId, source_type: 'drone', mission_id: missionId, kind: 'image', mimetype: 'image/jpeg', filename: 'DJI_0001.JPG',
      size_bytes: data.length, sha256: sha256(data), capture_start: new Date().toISOString(),
    });
    expect(s.status, JSON.stringify(s.body)).to.equal(201);
    await request(app).put(`/api/media/upload-sessions/${s.body.data.session_id}/parts/1`).set(auth(adminToken)).set('Content-Type', 'application/octet-stream').send(data);
    const c = await request(app).post(`/api/media/upload-sessions/${s.body.data.session_id}/complete`).set(auth(adminToken));
    expect(c.status).to.equal(200);
    expect(c.body.data.mission_id).to.equal(missionId);
    // Drone media is visible to the VBA serving the farm.
    expect((await request(app).get(`/api/media/${c.body.data.id}`).set(auth(agent.token))).status).to.equal(200);
    const res = await post('/media-uploaded', adminToken);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.data.status).to.equal('processing');
    expect(res.body.data.media_summary.total).to.equal(1);
    const actions = res.body.data.events.map((e: any) => `${e.action}:${e.from_status}->${e.to_status}`);
    expect(actions).to.include.members(['media_uploaded:in_progress->media_uploaded', 'processing:media_uploaded->processing']);
    // Media processing is still running: the review cannot complete yet.
    expect((await post('/review-complete', adminToken)).status).to.equal(409);
    await prisma.mediaAsset.update({ where: { id: c.body.data.id }, data: { processing_status: 'ready' } });
  });

  it('records findings as evidence; an approved finding may open a work order', async () => {
    const f1 = await post('/findings', adminToken, { finding_type: 'water_stress', description: 'Low NDVI patch, NE corner', confidence: 0.7, latitude: -1.6, longitude: 30.4 });
    expect(f1.status, JSON.stringify(f1.body)).to.equal(201);
    findingId = f1.body.data.findings[0].id;
    const f2 = await post('/findings', adminToken, { finding_type: 'pest', description: 'Possible thrips damage' });
    finding2Id = f2.body.data.findings[1].id;
    expect((await post('/review-complete', adminToken)).status).to.equal(409);
    expect((await post(`/findings/${findingId}/review`, adminToken, { decision: 'approved', follow_up_type: 'observation', create_work_order: true })).status).to.equal(400);
    const ok = await post(`/findings/${findingId}/review`, adminToken, { decision: 'approved', follow_up_type: 'repair', create_work_order: true, note: 'Check drip line' });
    expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
    const f = ok.body.data.findings.find((x: any) => x.id === findingId);
    expect(f.review_status).to.equal('approved');
    const sr = await prisma.serviceRequest.findUniqueOrThrow({ where: { id: f.service_request_id } });
    expect(sr.service_type).to.equal('maintenance');
    expect(sr.farm_id).to.equal(farmId);
    expect((await post(`/findings/${findingId}/review`, adminToken, { decision: 'rejected' })).status).to.equal(409);
    expect((await post(`/findings/${finding2Id}/review`, adminToken, { decision: 'rejected', note: 'Shadow, not damage' })).status).to.equal(200);
  });

  it('completes review, delivers, and the owner accepts; nothing moves after acceptance', async () => {
    expect((await post('/review-complete', adminToken)).body.data.status).to.equal('reviewed');
    expect((await post('/accept', owner.token)).status).to.equal(409);
    expect((await post('/deliver', adminToken)).body.data.status).to.equal('delivered');
    expect((await post('/accept', other.token)).status).to.equal(404);
    const acc = await post('/accept', owner.token, { note: 'Thanks' });
    expect(acc.status).to.equal(200);
    expect(acc.body.data.status).to.equal('accepted');
    expect(acc.body.data.allowed_transitions).to.deep.equal([]);
    expect((await post('/cancel', adminToken, { reason: 'late' })).status).to.equal(409);
    expect((await post('/reflight', adminToken, { reason: 'late' })).status).to.equal(409);
  });

  it('supports reflight back to scheduling (new pre-flight needed) and cancellation rules', async () => {
    const m = await request(app).post('/api/drone/missions').set(auth(agent.token)).send({ farm_id: farmId, request_type: 'inspection', purpose: 'Fence line' });
    expect(m.status).to.equal(201);
    missionId = m.body.data.id;
    for (const [path, body] of [['/review', {}], ['/quote', { amount_minor: 50000, deposit_minor: 0, currency: 'RWF' }], ['/deposit', { reference: 'CASH-1' }],
      ['/schedule', { pilot_id: pilotId, aircraft_id: aircraftId, scheduled_at: new Date(Date.now() + 3600_000).toISOString() }], ['/authorize', {}]] as const) {
      const r = await post(path, adminToken, body);
      expect(r.status, `${path} ${JSON.stringify(r.body)}`).to.equal(200);
    }
    expect((await post('/preflight', adminToken, goodPreflight)).body.data.status).to.equal('pre_flight_approved');
    await post('/start', adminToken);
    await post('/flight-logs', adminToken, { takeoff_at: new Date().toISOString() });
    await prisma.droneMission.update({ where: { id: missionId }, data: { status: 'processing' } }); // shortcut past media
    const rf = await post('/reflight', adminToken, { reason: 'Images blurred by wind' });
    expect(rf.status).to.equal(200);
    expect(rf.body.data.status).to.equal('reflight_required');
    expect((await post('/start', adminToken)).status).to.equal(409);
    expect((await post('/schedule', adminToken, { pilot_id: pilotId, aircraft_id: aircraftId, scheduled_at: new Date(Date.now() + 7200_000).toISOString() })).body.data.status).to.equal('scheduled');
    expect((await post('/start', adminToken)).status).to.equal(409);
    // The farm owner may only cancel before payment; an admin may cancel before delivery.
    expect((await post('/cancel', owner.token, { reason: 'Changed my mind' })).status).to.equal(409);
    const c = await post('/cancel', adminToken, { reason: 'Weather season' });
    expect(c.status).to.equal(200);
    expect(c.body.data.status).to.equal('cancelled');
    expect(await statusOf()).to.equal('cancelled');

    const early = await request(app).post('/api/drone/missions').set(auth(owner.token)).send({ farm_id: farmId, request_type: 'survey', purpose: 'Boundary' });
    missionId = early.body.data.id;
    expect((await post('/cancel', other.token, { reason: 'x' })).status).to.equal(404);
    expect((await post('/cancel', owner.token, {})).status).to.equal(400);
    expect((await post('/cancel', owner.token, { reason: 'Not needed' })).body.data.status).to.equal('cancelled');
  });

  it('refuses to delete an aircraft that has flown', async () => {
    expect((await request(app).delete(`/api/drone/aircraft/${aircraftId}`).set(auth(adminToken))).status).to.equal(409);
  });
});
