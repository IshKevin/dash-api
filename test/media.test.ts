import { expect } from 'chai';
import { describe, it, before, after } from 'mocha';
import crypto from 'crypto';
import request from 'supertest';
import app from '../src/server';
import { prisma } from '../src/lib/prisma';
import { env } from '../src/config/environment';
import { putObject, headObject } from '../src/config/storage';
import { consumeEngineEvents } from '../src/jobs/engineEventsJob';
import { runCameraOfflineJob } from '../src/jobs/cameraOfflineJob';
import { ensureEngineSchema } from './helpers/engineSchema';
import { cleanupFarms, cleanupUsers, gatewayKeys, makeFarm, makeUser, sha256, signHeaders } from './helpers/mediaFixtures';

const PART = env.MEDIA_PART_SIZE;

describe('Media plane: uploads, edge API, playback, cameras, security events', function () {
  this.timeout(60000);

  const stamp = Date.now();
  const userIds: string[] = [];
  const farmIds: string[] = [];
  let adminToken: string;
  let owner: { id: string; token: string };
  let other: { id: string; token: string };
  let agent: { id: string; token: string };
  let farmId: string;
  let gatewayId: string;
  let revokedGatewayId: string;
  let cameraId: string;
  let strayCameraId: string;
  const keys = gatewayKeys();
  const revokedKeys = gatewayKeys();
  const wrongKeys = gatewayKeys();
  let cameraAssetId: string;
  let manualAssetId: string;
  let securityEventId: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  function edge(method: 'get' | 'post' | 'put', path: string, body?: Buffer | object, opts: { key?: crypto.KeyObject; gw?: string; ts?: number } = {}) {
    const raw = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const headers = signHeaders(opts.gw ?? gatewayId, opts.key ?? keys.privateKey, method, path, raw, opts.ts);
    let r = request(app)[method](path).set(headers);
    // JSON goes as a string: superagent would re-serialize a Buffer sent as application/json.
    if (body !== undefined) r = Buffer.isBuffer(body) ? r.set('Content-Type', 'application/octet-stream').send(raw) : r.set('Content-Type', 'application/json').send(raw.toString('utf8'));
    return r;
  }

  async function addOutbox(type: string, assetId: string, payload: object) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO processing.outbox_event (event_type, aggregate_type, aggregate_id, farm_id, priority, payload_json)
       VALUES ($1, 'media_asset', $2, $3, 'P4', $4::jsonb)`, type, assetId, farmId, JSON.stringify(payload));
    await consumeEngineEvents();
  }

  /** Upload a small file through the user routes; returns the completed asset body. */
  async function userUpload(token: string, body: Record<string, unknown>, data: Buffer) {
    const s = await request(app).post('/api/media/upload-sessions').set(auth(token))
      .send({ farm_id: farmId, filename: 'photo.jpg', mimetype: 'image/jpeg', kind: 'image', size_bytes: data.length, sha256: sha256(data), capture_start: new Date().toISOString(), ...body });
    expect(s.status, JSON.stringify(s.body)).to.equal(201);
    const p = await request(app).put(`/api/media/upload-sessions/${s.body.data.session_id}/parts/1`).set(auth(token)).set('Content-Type', 'application/octet-stream').send(data);
    expect(p.status, JSON.stringify(p.body)).to.equal(200);
    const c = await request(app).post(`/api/media/upload-sessions/${s.body.data.session_id}/complete`).set(auth(token));
    expect(c.status, JSON.stringify(c.body)).to.equal(200);
    return c.body.data;
  }

  before(async () => {
    await ensureEngineSchema();
    const admin = await request(app).post('/api/auth/login').send({ email: 'admin@dashboardavocado.com', password: 'admin123456' });
    adminToken = admin.body.data.token;
    owner = await makeUser('media-owner', 'farmer', stamp);
    other = await makeUser('media-other', 'farmer', stamp);
    agent = await makeUser('media-vba', 'agent', stamp, [{ province: 'Eastern Province', district: 'Gatsibo' }]);
    userIds.push(owner.id, other.id, agent.id);
    const farm = await makeFarm(owner.id, `Media Farm ${stamp}`);
    farmId = farm.id;
    farmIds.push(farmId);
    const gw = await prisma.iotGateway.create({ data: { serial: `MGW-${stamp}`, name: 'Media gateway', farm_id: farmId, public_key: keys.publicKeyB64, status: 'active', created_by: 'test' } });
    gatewayId = gw.id;
    const rgw = await prisma.iotGateway.create({ data: { serial: `MGWR-${stamp}`, name: 'Old gateway', farm_id: farmId, public_key: revokedKeys.publicKeyB64, status: 'revoked', created_by: 'test' } });
    revokedGatewayId = rgw.id;
  });

  after(async () => {
    await cleanupFarms(farmIds);
    await cleanupUsers(userIds);
  });

  describe('cameras and write-only credentials', () => {
    it('registers a camera; stream URL and credentials are never returned', async () => {
      const res = await request(app).post('/api/cameras').set(auth(adminToken)).send({
        serial: `CAM-${stamp}`, name: 'Gate camera', farm_id: farmId, gateway_id: gatewayId, purpose_zone: 'entrance',
        recording_mode: 'motion', snapshot_interval_s: 600, retention_days: 14,
        stream_url: 'rtsp://192.168.1.20:554/secret-stream', username: 'camadmin', password: 'S3cretPass!',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      cameraId = res.body.data.id;
      expect(res.body.data.has_stream_url).to.equal(true);
      expect(res.body.data.has_credentials).to.equal(true);
      const act = await request(app).post(`/api/cameras/${cameraId}/activate`).set(auth(adminToken));
      expect(act.status).to.equal(200);
      for (const r of [res, act, await request(app).get(`/api/cameras/${cameraId}`).set(auth(adminToken)), await request(app).get('/api/cameras').set(auth(owner.token))]) {
        const text = JSON.stringify(r.body);
        expect(text).not.to.include('secret-stream');
        expect(text).not.to.include('S3cretPass');
        expect(text).not.to.include('camadmin');
        expect(text).not.to.include('_encrypted');
      }
      const row = await prisma.camera.findUniqueOrThrow({ where: { id: cameraId } });
      expect(row.stream_url_encrypted).to.match(/^v1:/);
      expect(row.credentials_encrypted).not.to.include('S3cret');

      const stray = await request(app).post('/api/cameras').set(auth(adminToken)).send({ serial: `CAMX-${stamp}`, name: 'Unlinked', farm_id: farmId });
      expect(stray.status).to.equal(201);
      strayCameraId = stray.body.data.id;
    });

    it('hides cameras from VBAs and other farmers', async () => {
      expect((await request(app).get('/api/cameras').set(auth(agent.token))).status).to.equal(403);
      expect((await request(app).get(`/api/cameras/${cameraId}`).set(auth(agent.token))).status).to.equal(404);
      expect((await request(app).get(`/api/cameras/${cameraId}`).set(auth(other.token))).status).to.equal(404);
      const own = await request(app).get(`/api/cameras/${cameraId}`).set(auth(owner.token));
      expect(own.status).to.equal(200);
      expect(own.body.data.created_by).to.equal(undefined);
      expect((await request(app).post('/api/cameras').set(auth(owner.token)).send({})).status).to.equal(403);
    });
  });

  describe('edge authentication', () => {
    it('accepts a correctly signed request (query string not signed)', async () => {
      const res = await edge('get', '/api/edge/config');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.gateway_id).to.equal(gatewayId);
      expect(res.body.part_size).to.equal(PART);
      expect(res.body.server_time).to.be.a('string');
      const cam = res.body.cameras.find((c: any) => c.camera_id === cameraId);
      expect(cam).to.include({ name: 'Gate camera', purpose_zone: 'entrance', snapshot_interval_s: 600, recording_mode: 'motion' });
      expect(res.body.cameras.some((c: any) => c.camera_id === strayCameraId)).to.equal(false);
      const headers = signHeaders(gatewayId, keys.privateKey, 'GET', '/api/edge/config');
      expect((await request(app).get('/api/edge/config?v=1').set(headers)).status).to.equal(200);
    });

    it('rejects missing headers, a bad signature, a stale timestamp and a tampered body', async () => {
      const missing = await request(app).get('/api/edge/config');
      expect(missing.status).to.equal(401);
      expect(missing.body.error.code).to.equal('SIGNATURE_MISSING');
      const bad = await edge('get', '/api/edge/config', undefined, { key: wrongKeys.privateKey });
      expect(bad.status).to.equal(401);
      expect(bad.body.error.code).to.equal('SIGNATURE_INVALID');
      expect(bad.body.server_time).to.be.a('string');
      const stale = await edge('get', '/api/edge/config', undefined, { ts: Math.floor(Date.now() / 1000) - 1000 });
      expect(stale.status).to.equal(401);
      expect(stale.body.error.code).to.equal('CLOCK_SKEW');
      const body = Buffer.from(JSON.stringify({ cameras: [] }));
      const headers = signHeaders(gatewayId, keys.privateKey, 'POST', '/api/edge/cameras/heartbeat', body);
      const tampered = await request(app).post('/api/edge/cameras/heartbeat').set(headers).set('Content-Type', 'application/json').send(JSON.stringify({ cameras: [{}] }));
      expect(tampered.status).to.equal(401);
      const unknown = await edge('get', '/api/edge/config', undefined, { gw: crypto.randomUUID() });
      expect(unknown.status).to.equal(401);
    });

    it('rejects a revoked gateway with 403 once its signature checks out', async () => {
      const res = await edge('get', '/api/edge/config', undefined, { gw: revokedGatewayId, key: revokedKeys.privateKey });
      expect(res.status).to.equal(403);
      expect(res.body.error.code).to.equal('GATEWAY_REVOKED');
    });
  });

  describe('resumable edge upload', () => {
    const data = crypto.randomBytes(PART + 1000);
    const base = '/api/edge/media/upload-sessions';
    let sessionId: string;

    it('refuses a camera that is not behind this gateway', async () => {
      const res = await edge('post', base, { camera_id: strayCameraId, kind: 'video', mimetype: 'video/mp4', filename: 'a.mp4', size_bytes: 10, sha256: sha256(Buffer.alloc(10)), capture_start: new Date().toISOString() });
      expect(res.status).to.equal(403);
      expect(res.body.error.code).to.equal('CAMERA_NOT_BEHIND_GATEWAY');
      const invalid = await edge('post', base, { camera_id: cameraId, kind: 'video', mimetype: 'image/jpeg', filename: 'a.mp4', size_bytes: 10, sha256: 'x', capture_start: 'yesterday' });
      expect(invalid.status).to.equal(422);
      expect(invalid.body.error.code).to.equal('VALIDATION');
    });

    it('creates a session, takes parts out of order and retried, completes once all are there', async () => {
      const s = await edge('post', base, {
        camera_id: cameraId, kind: 'video', mimetype: 'video/mp4', filename: '../../gate clip.mp4', size_bytes: data.length,
        sha256: sha256(data), capture_start: new Date(Date.now() - 60000).toISOString(),
      });
      expect(s.status, JSON.stringify(s.body)).to.equal(201);
      expect(s.body).to.include({ part_size: PART, part_count: 2 });
      sessionId = s.body.session_id;
      cameraAssetId = s.body.asset_id;

      const p2 = await edge('put', `${base}/${sessionId}/parts/2`, data.subarray(PART));
      expect(p2.status, JSON.stringify(p2.body)).to.equal(200);
      let st = await edge('get', `${base}/${sessionId}`);
      expect(st.status).to.equal(200);
      expect(st.body).to.include({ status: 'uploading', part_size: PART, part_count: 2 });
      expect(st.body.received_parts).to.deep.equal([2]);

      const early = await edge('post', `${base}/${sessionId}/complete`, {});
      expect(early.status).to.equal(409);
      expect(early.body.error.code).to.equal('PARTS_MISSING');
      expect(early.body.error.details.missing_parts).to.deep.equal([1]);

      expect((await edge('put', `${base}/${sessionId}/parts/3`, Buffer.alloc(5))).status).to.equal(422);
      expect((await edge('put', `${base}/${sessionId}/parts/1`, crypto.randomBytes(PART + 1))).status).to.equal(413);
      expect((await edge('put', `${base}/${sessionId}/parts/1`, data.subarray(0, 100))).status).to.equal(422);
      // A corrupted first attempt, then the retry with the right bytes replaces it.
      expect((await edge('put', `${base}/${sessionId}/parts/1`, crypto.randomBytes(PART))).status).to.equal(200);
      expect((await edge('put', `${base}/${sessionId}/parts/1`, data.subarray(0, PART))).status).to.equal(200);
      st = await edge('get', `${base}/${sessionId}`);
      expect(st.body.received_parts).to.deep.equal([1, 2]);
      expect(st.body.bytes_received).to.equal(data.length);

      const done = await edge('post', `${base}/${sessionId}/complete`, {});
      expect(done.status, JSON.stringify(done.body)).to.equal(200);
      expect(done.body.id).to.equal(cameraAssetId);
      expect(done.body.processing_status).to.equal('processing');
      expect(done.body.source_type).to.equal('camera');
      expect(done.body.checksum_verified).to.equal(true);
      expect(JSON.stringify(done.body)).not.to.include('private/farms');

      const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: cameraAssetId } });
      expect(asset.original_key).to.equal(`private/farms/${farmId}/media/${cameraAssetId}/original/gate_clip.mp4`);
      expect(asset.expires_at!.getTime()).to.equal(asset.capture_start.getTime() + 14 * 86400_000);
      expect((await headObject(asset.original_key))!.size).to.equal(data.length);
      const jobs = await prisma.$queryRawUnsafe<any[]>(`SELECT queue, job_type, payload_json FROM processing.job WHERE idempotency_key = $1`, `media.process:${cameraAssetId}`);
      expect(jobs).to.have.length(1);
      expect(jobs[0]).to.deep.include({ queue: 'media', job_type: 'media.process' });
      expect(jobs[0].payload_json).to.deep.equal({ asset_id: cameraAssetId });

      const again = await edge('post', `${base}/${sessionId}/complete`, {});
      expect(again.status).to.equal(200);
      expect(again.body.id).to.equal(cameraAssetId);
      st = await edge('get', `${base}/${sessionId}`);
      expect(st.body.status).to.equal('completed');
      expect(st.body.asset_id).to.equal(cameraAssetId);
      expect((await edge('put', `${base}/${sessionId}/parts/1`, data.subarray(0, PART))).status).to.equal(409);
    });

    it('rejects a checksum mismatch at completion and quarantines the asset', async () => {
      const small = crypto.randomBytes(2048);
      const s = await edge('post', base, { camera_id: cameraId, kind: 'image', mimetype: 'image/jpeg', filename: 'snap.jpg', size_bytes: small.length, sha256: sha256(Buffer.from('other')), capture_start: new Date().toISOString() });
      expect(s.status).to.equal(201);
      expect((await edge('put', `${base}/${s.body.session_id}/parts/1`, small)).status).to.equal(200);
      const c = await edge('post', `${base}/${s.body.session_id}/complete`, {});
      expect(c.status).to.equal(422);
      expect(c.body.error.code).to.equal('CHECKSUM_MISMATCH');
      const a = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: s.body.asset_id } });
      expect(a.processing_status).to.equal('quarantined');
      expect((a.processing_error as any).reason).to.equal('checksum_mismatch');
      expect(await headObject(a.original_key)).to.equal(null);
    });

    it('does not let another gateway or a user read the session', async () => {
      expect((await edge('get', `${base}/${sessionId}`, undefined, { gw: revokedGatewayId, key: revokedKeys.privateKey })).status).to.equal(403);
      expect((await request(app).get(`/api/media/upload-sessions/${sessionId}`).set(auth(owner.token))).status).to.equal(404);
      expect((await edge('get', `${base}/${crypto.randomUUID()}`)).status).to.equal(404);
    });
  });

  describe('user uploads and visibility', () => {
    it('lets the farm owner upload manual media, but not camera footage', async () => {
      const img = crypto.randomBytes(4096);
      const asset = await userUpload(owner.token, { source_type: 'manual' }, img);
      manualAssetId = asset.id;
      expect(asset.processing_status).to.equal('processing');
      expect(asset.expires_at).to.equal(null);
      const cam = await request(app).post('/api/media/upload-sessions').set(auth(owner.token))
        .send({ farm_id: farmId, source_type: 'camera', camera_id: cameraId, filename: 'x.jpg', mimetype: 'image/jpeg', kind: 'image', size_bytes: 10, sha256: sha256(Buffer.alloc(10)), capture_start: new Date().toISOString() });
      expect(cam.status).to.equal(403);
      const notMine = await request(app).post('/api/media/upload-sessions').set(auth(other.token))
        .send({ farm_id: farmId, source_type: 'manual', filename: 'x.jpg', mimetype: 'image/jpeg', kind: 'image', size_bytes: 10, sha256: sha256(Buffer.alloc(10)), capture_start: new Date().toISOString() });
      expect(notMine.status).to.equal(404);
    });

    it('aborts an upload session', async () => {
      const s = await request(app).post('/api/media/upload-sessions').set(auth(owner.token))
        .send({ farm_id: farmId, source_type: 'manual', filename: 'x.jpg', mimetype: 'image/jpeg', kind: 'image', size_bytes: 10, sha256: sha256(Buffer.alloc(10)), capture_start: new Date().toISOString() });
      expect(s.status).to.equal(201);
      expect((await request(app).delete(`/api/media/upload-sessions/${s.body.data.session_id}`).set(auth(owner.token))).status).to.equal(200);
      expect((await request(app).get(`/api/media/upload-sessions/${s.body.data.session_id}`).set(auth(owner.token))).status).to.equal(404);
    });

    it('shows camera footage to admin and the farm owner only', async () => {
      expect((await request(app).get(`/api/media/${cameraAssetId}`).set(auth(adminToken))).status).to.equal(200);
      const own = await request(app).get(`/api/media/${cameraAssetId}`).set(auth(owner.token));
      expect(own.status).to.equal(200);
      expect(own.body.data.security_footage).to.equal(true);
      expect((await request(app).get(`/api/media/${cameraAssetId}`).set(auth(other.token))).status).to.equal(404);
      expect((await request(app).get(`/api/media/${cameraAssetId}`).set(auth(agent.token))).status).to.equal(404);
      expect((await request(app).get(`/api/media/${cameraAssetId}/url`).set(auth(agent.token))).status).to.equal(404);
      // The VBA serving the farm sees the farmer's own (non-security) media.
      expect((await request(app).get(`/api/media/${manualAssetId}`).set(auth(agent.token))).status).to.equal(200);
      expect((await request(app).get(`/api/media/${manualAssetId}`).set(auth(other.token))).status).to.equal(404);
      const list = await request(app).get(`/api/media?farm_id=${farmId}`).set(auth(agent.token));
      expect(list.status).to.equal(200);
      const ids = list.body.data.map((a: any) => a.id);
      expect(ids).to.include(manualAssetId);
      expect(ids).not.to.include(cameraAssetId);
      const ownerList = await request(app).get(`/api/media?farm_id=${farmId}&source_type=camera`).set(auth(owner.token));
      expect(ownerList.body.data.map((a: any) => a.id)).to.include(cameraAssetId);
      expect((await request(app).get(`/api/media?farm_id=${farmId}`).set(auth(other.token))).body.data).to.have.length(0);
    });
  });

  describe('engine events, signed playback and retention', () => {
    const thumb = crypto.randomBytes(3000);

    it('applies media.ready.v1: derivatives, probe fields, geotag; no object keys exposed', async () => {
      const key = `private/farms/${farmId}/media/${cameraAssetId}/derivatives/thumbnail.jpg`;
      await putObject(key, thumb, 'image/jpeg');
      await addOutbox('media.ready.v1', cameraAssetId, {
        asset_id: cameraAssetId, checksum_verified: true,
        probe: { container: 'mp4', codec: 'h264', duration_seconds: 12.5, width: 1280, height: 720 },
        geotag: { latitude: -1.6, longitude: 30.4, altitude_m: null }, exif_captured_at: null,
        derivatives: [
          { type: 'thumbnail', object_key: key, mimetype: 'image/jpeg', size_bytes: thumb.length, width: 480, height: 270, checksum_sha256: sha256(thumb) },
          { type: 'playback', object_key: `private/farms/other/media/x/derivatives/playback.mp4`, mimetype: 'video/mp4', size_bytes: 1, width: 1, height: 1, checksum_sha256: 'x' },
        ],
        evaluated_at: new Date().toISOString(),
      });
      const res = await request(app).get(`/api/media/${cameraAssetId}`).set(auth(owner.token));
      expect(res.body.data.processing_status).to.equal('ready');
      expect(res.body.data).to.include({ codec: 'h264', duration_seconds: 12.5, width: 1280, height: 720 });
      expect(res.body.data.geotag).to.deep.equal({ latitude: -1.6, longitude: 30.4, altitude_m: null });
      // A derivative key outside this asset's prefix is ignored.
      expect(res.body.data.derivatives.map((d: any) => d.type)).to.deep.equal(['thumbnail']);
      expect(res.body.data.available_variants).to.have.members(['thumbnail', 'original']);
      expect(JSON.stringify(res.body)).not.to.include('object_key');
      expect(JSON.stringify(res.body)).not.to.include('private/farms');
    });

    it('issues a short-lived signed URL that supports Range requests', async () => {
      const notReady = await request(app).get(`/api/media/${cameraAssetId}/url?variant=playback`).set(auth(owner.token));
      expect(notReady.status).to.equal(409);
      const res = await request(app).get(`/api/media/${cameraAssetId}/url?variant=thumbnail`).set(auth(owner.token));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(new Date(res.body.data.expires_at).getTime() - Date.now()).to.be.at.most(300_000);
      const path = new URL(res.body.data.url).pathname;
      expect(path).to.match(/^\/api\/media\/stream\//);

      const full = await request(app).get(path).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
      expect(full.status).to.equal(200);
      expect(full.headers['accept-ranges']).to.equal('bytes');
      expect(full.headers['content-type']).to.equal('image/jpeg');
      expect(Buffer.compare(full.body, thumb)).to.equal(0);

      const part = await request(app).get(path).set('Range', 'bytes=10-19').buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
      expect(part.status).to.equal(206);
      expect(part.headers['content-range']).to.equal(`bytes 10-19/${thumb.length}`);
      expect(Buffer.compare(part.body, thumb.subarray(10, 20))).to.equal(0);

      const suffix = await request(app).get(path).set('Range', 'bytes=-5');
      expect(suffix.status).to.equal(206);
      expect(suffix.headers['content-range']).to.equal(`bytes ${thumb.length - 5}-${thumb.length - 1}/${thumb.length}`);
      const bad = await request(app).get(path).set('Range', `bytes=${thumb.length + 10}-`);
      expect(bad.status).to.equal(416);
      expect(bad.headers['content-range']).to.equal(`bytes */${thumb.length}`);

      const tampered = path.slice(0, -2) + (path.endsWith('AA') ? 'BB' : 'AA');
      expect((await request(app).get(tampered)).status).to.equal(403);
      const log = await prisma.mediaAccessLog.findFirst({ where: { asset_id: cameraAssetId, action: 'url_issued', variant: 'thumbnail' } });
      expect(log?.user_id).to.equal(owner.id);

      const orig = await request(app).get(`/api/media/${cameraAssetId}/url?variant=original`).set(auth(adminToken));
      const range = await request(app).get(new URL(orig.body.data.url).pathname).set('Range', `bytes=${PART}-${PART + 9}`);
      expect(range.status).to.equal(206);
      expect(range.headers['content-length']).to.equal('10');
    });

    it('applies media.quarantined.v1 and tells the farm', async () => {
      await addOutbox('media.quarantined.v1', manualAssetId, { asset_id: manualAssetId, reason: 'unreadable_media', detail: { step: 'ffprobe' }, evaluated_at: new Date().toISOString() });
      const res = await request(app).get(`/api/media/${manualAssetId}`).set(auth(owner.token));
      expect(res.body.data.processing_status).to.equal('quarantined');
      expect(res.body.data.processing_error).to.deep.equal({ reason: 'unreadable_media', detail: { step: 'ffprobe' } });
      expect((await request(app).get(`/api/media/${manualAssetId}/url?variant=original`).set(auth(owner.token))).status).to.equal(409);
      const n = await prisma.notification.findFirst({ where: { recipient_id: owner.id, related_entity_id: manualAssetId, related_entity_type: 'media_asset' } });
      expect(n).to.not.equal(null);
    });

    it('reprocesses with a new idempotency key (admin only)', async () => {
      expect((await request(app).post(`/api/media/${manualAssetId}/reprocess`).set(auth(owner.token))).status).to.equal(403);
      const res = await request(app).post(`/api/media/${manualAssetId}/reprocess`).set(auth(adminToken));
      expect(res.status).to.equal(200);
      expect(res.body.data.queued).to.equal(true);
      expect(res.body.data.asset.processing_status).to.equal('processing');
      const jobs = await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM processing.job WHERE idempotency_key = $1`, `media.process:${manualAssetId}:1`);
      expect(jobs).to.have.length(1);
    });

    it('changes retention (admin, with a reason) and applies media.retention_deleted.v1', async () => {
      expect((await request(app).post(`/api/media/${manualAssetId}/retention`).set(auth(owner.token)).send({ retention_class: 'archive', reason: 'x' })).status).to.equal(403);
      expect((await request(app).post(`/api/media/${manualAssetId}/retention`).set(auth(adminToken)).send({ retention_class: 'forever' })).status).to.equal(400);
      const res = await request(app).post(`/api/media/${manualAssetId}/retention`).set(auth(adminToken))
        .send({ retention_class: 'standard', expires_at: new Date(Date.now() - 1000).toISOString(), reason: 'Test expiry' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.data.retention_class).to.equal('standard');
      const log = await prisma.mediaAccessLog.findFirst({ where: { asset_id: manualAssetId, action: 'retention_changed' } });
      expect((log!.detail as any).reason).to.equal('Test expiry');

      await addOutbox('media.retention_deleted.v1', manualAssetId, { asset_id: manualAssetId, deleted_keys: ['k'], evaluated_at: new Date().toISOString() });
      const after = await request(app).get(`/api/media/${manualAssetId}`).set(auth(owner.token));
      expect(after.body.data.processing_status).to.equal('retention_deleted');
      expect(after.body.data.deleted_at).to.be.a('string');
      expect(after.body.data.derivatives).to.deep.equal([]);
      expect((await request(app).get(`/api/media/${manualAssetId}/url`).set(auth(owner.token))).status).to.equal(410);
      expect((await request(app).post(`/api/media/${manualAssetId}/retention`).set(auth(adminToken)).send({ retention_class: 'archive', reason: 'late' })).status).to.equal(409);
    });
  });

  describe('security events', () => {
    it('records an edge detection idempotently as a suggested event', async () => {
      const body = { camera_id: cameraId, event_type: 'person', observed_at: new Date().toISOString(), confidence: 0.82, media_asset_id: cameraAssetId, idempotency_key: `${cameraId}:abc:person` };
      const first = await edge('post', '/api/edge/security-events', body);
      expect(first.status, JSON.stringify(first.body)).to.equal(201);
      securityEventId = first.body.id;
      expect(first.body.review_status).to.equal('suggested');
      const repeat = await edge('post', '/api/edge/security-events', body);
      expect(repeat.status).to.equal(200);
      expect(repeat.body.id).to.equal(securityEventId);
      const n = await prisma.notification.findFirst({ where: { recipient_id: owner.id, related_entity_id: securityEventId } });
      expect(n?.title).to.match(/^Suggested event/);
      expect((await edge('post', '/api/edge/security-events', { ...body, camera_id: strayCameraId })).status).to.equal(403);
      expect((await edge('post', '/api/edge/security-events', { ...body, event_type: 'burglar', idempotency_key: 'k2' })).status).to.equal(422);
    });

    it('shows events to admin and the farm owner only', async () => {
      const list = await request(app).get(`/api/security-events?farm_id=${farmId}&status=suggested`).set(auth(owner.token));
      expect(list.status).to.equal(200);
      expect(list.body.data.map((e: any) => e.id)).to.include(securityEventId);
      expect(list.body.data[0].label).to.equal('Suggested event');
      expect((await request(app).get('/api/security-events?from=not-a-date').set(auth(owner.token))).status).to.equal(400);
      expect((await request(app).get('/api/security-events').set(auth(agent.token))).status).to.equal(403);
      expect((await request(app).get(`/api/security-events/${securityEventId}`).set(auth(agent.token))).status).to.equal(404);
      expect((await request(app).get(`/api/security-events/${securityEventId}`).set(auth(other.token))).status).to.equal(404);
      expect((await request(app).get('/api/security-events').set(auth(other.token))).body.data).to.have.length(0);
    });

    it('lets the owner review: confirmed keeps the footage as incident evidence and opens a work order', async () => {
      expect((await request(app).post(`/api/security-events/${securityEventId}/review`).set(auth(other.token)).send({ decision: 'confirmed', resolution: 'x' })).status).to.equal(404);
      expect((await request(app).post(`/api/security-events/${securityEventId}/review`).set(auth(owner.token)).send({ decision: 'guilty', resolution: 'x' })).status).to.equal(400);
      const res = await request(app).post(`/api/security-events/${securityEventId}/review`).set(auth(owner.token))
        .send({ decision: 'confirmed', resolution: 'Unknown person at the gate at night', create_work_order: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.data.review_status).to.equal('confirmed');
      expect(res.body.data.service_request_id).to.be.a('string');
      const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: cameraAssetId } });
      expect(asset.retention_class).to.equal('incident');
      expect(asset.expires_at).to.equal(null);
      expect((await request(app).post(`/api/security-events/${securityEventId}/review`).set(auth(adminToken)).send({ decision: 'dismissed', resolution: 'x' })).status).to.equal(409);
    });

    it('lets an admin record a manual event', async () => {
      const res = await request(app).post('/api/security-events').set(auth(adminToken))
        .send({ farm_id: farmId, camera_id: cameraId, event_type: 'tamper', observed_at: new Date().toISOString(), description: 'Lens covered' });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.data.source).to.equal('manual');
      expect((await request(app).post('/api/security-events').set(auth(owner.token)).send({})).status).to.equal(403);
    });
  });

  describe('camera heartbeat and offline job', () => {
    it('marks a camera offline when the gateway reports it unreachable, and back online', async () => {
      const off = await edge('post', '/api/edge/cameras/heartbeat', { cameras: [{ camera_id: cameraId, online: false, observed_at: new Date().toISOString() }, { camera_id: strayCameraId, online: true, observed_at: new Date().toISOString() }] });
      expect(off.status, JSON.stringify(off.body)).to.equal(200);
      expect(off.body.ignored).to.deep.equal([strayCameraId]);
      expect((await prisma.camera.findUniqueOrThrow({ where: { id: cameraId } })).status).to.equal('offline');
      const n = await prisma.notification.findFirst({ where: { recipient_id: owner.id, related_entity_id: cameraId, related_entity_type: 'camera' }, orderBy: { created_at: 'desc' } });
      expect(n?.title).to.match(/^P1: Camera offline/);
      const on = await edge('post', '/api/edge/cameras/heartbeat', { cameras: [{ camera_id: cameraId, online: true, recording: true, storage_free_gb: 12.5, observed_at: new Date().toISOString() }] });
      expect(on.status).to.equal(200);
      const cam = await prisma.camera.findUniqueOrThrow({ where: { id: cameraId } });
      expect(cam.status).to.equal('active');
      expect(cam.storage_free_gb).to.equal(12.5);
      expect(cam.last_seen_at).to.not.equal(null);
    });

    it('marks a silent active camera offline after CAMERA_OFFLINE_AFTER_S', async () => {
      await prisma.camera.update({ where: { id: cameraId }, data: { last_seen_at: new Date(Date.now() - (env.CAMERA_OFFLINE_AFTER_S + 60) * 1000) } });
      const r = await runCameraOfflineJob();
      expect(r.offline).to.be.at.least(1);
      expect((await prisma.camera.findUniqueOrThrow({ where: { id: cameraId } })).status).to.equal('offline');
      expect((await runCameraOfflineJob()).offline).to.equal(0);
    });

    it('expires abandoned upload sessions (404 afterwards, so the gateway starts over)', async () => {
      const s = await edge('post', '/api/edge/media/upload-sessions', { camera_id: cameraId, kind: 'image', mimetype: 'image/jpeg', filename: 's.jpg', size_bytes: 10, sha256: sha256(Buffer.alloc(10)), capture_start: new Date().toISOString() });
      expect(s.status).to.equal(201);
      await prisma.mediaUploadSession.update({ where: { id: s.body.session_id }, data: { expires_at: new Date(Date.now() - 1000) } });
      expect((await edge('get', `/api/edge/media/upload-sessions/${s.body.session_id}`)).status).to.equal(404);
      expect((await runCameraOfflineJob()).expired_sessions).to.be.at.least(1);
      expect((await prisma.mediaUploadSession.findUniqueOrThrow({ where: { id: s.body.session_id } })).status).to.equal('expired');
    });
  });
});
