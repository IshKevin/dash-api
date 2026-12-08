/**
 * Engine media events (docs/HARDWARE_READINESS_BUILD.md §2.2), applied by
 * engineEventsJob through registerEngineEventHandler:
 *
 *   media.ready.v1             derivatives, probe fields, geotag; status ready
 *   media.quarantined.v1       status quarantined, processing_error {reason, detail}
 *   media.retention_deleted.v1 status retention_deleted, deleted_at; derivative rows dropped
 *
 * Imported for its side effect by src/server.ts.
 */
import { Prisma } from '@prisma/client';
import { registerEngineEventHandler, EngineEventHandler } from './engineEventsJob';

const DERIVATIVE_TYPES = ['thumbnail', 'playback', 'low'];
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
const date = (v: unknown, fallback: Date): Date => {
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : fallback;
};

const onReady: EngineEventHandler = async (tx, ev) => {
  const p = ev.payload_json ?? {};
  const id = p.asset_id ?? ev.aggregate_id;
  const asset = await tx.mediaAsset.findUnique({ where: { id }, select: { id: true, processing_status: true, deleted_at: true, farm_id: true } });
  if (!asset) return null;
  // Retention already removed the files: a late ready event must not resurrect it.
  if (asset.processing_status === 'retention_deleted' || asset.deleted_at) return { notification: null };
  const probe = p.probe ?? {};
  const geo = p.geotag && typeof p.geotag === 'object' ? p.geotag : null;
  const prefix = `private/farms/${asset.farm_id}/media/${asset.id}/`;
  const derivatives = (Array.isArray(p.derivatives) ? p.derivatives : []).filter(
    (d: any) => d && DERIVATIVE_TYPES.includes(d.type) && typeof d.object_key === 'string' && d.object_key.startsWith(prefix)
  );
  await tx.mediaDerivative.deleteMany({ where: { asset_id: asset.id } });
  for (const d of derivatives) {
    await tx.mediaDerivative.create({
      data: {
        asset_id: asset.id, type: d.type, object_key: d.object_key, mimetype: String(d.mimetype ?? 'application/octet-stream'),
        size_bytes: BigInt(Math.max(0, Math.floor(Number(d.size_bytes) || 0))), width: int(d.width), height: int(d.height),
        checksum_sha256: String(d.checksum_sha256 ?? ''),
      },
    });
  }
  await tx.mediaAsset.update({
    where: { id: asset.id },
    data: {
      processing_status: 'ready',
      processing_error: Prisma.DbNull,
      checksum_verified: p.checksum_verified === true,
      container: probe.container ?? null,
      codec: probe.codec ?? null,
      duration_seconds: num(probe.duration_seconds),
      width: int(probe.width),
      height: int(probe.height),
      latitude: geo ? num(geo.latitude) : null,
      longitude: geo ? num(geo.longitude) : null,
      altitude_m: geo ? num(geo.altitude_m) : null,
      exif_captured_at: typeof p.exif_captured_at === 'string' ? p.exif_captured_at : null,
      processed_at: date(p.evaluated_at, ev.occurred_at),
    },
  });
  return { notification: null };
};

const REASONS: Record<string, string> = {
  checksum_mismatch: 'the file arrived damaged (checksum mismatch)',
  unreadable_media: 'the file could not be read as video or image',
  type_mismatch: 'the file type does not match what was declared',
  limits_exceeded: 'the file is too long or too large',
};

const onQuarantined: EngineEventHandler = async (tx, ev, ctx) => {
  const p = ev.payload_json ?? {};
  const id = p.asset_id ?? ev.aggregate_id;
  const asset = await tx.mediaAsset.findUnique({ where: { id }, select: { id: true, processing_status: true, original_filename: true, source_type: true } });
  if (!asset) return null;
  if (asset.processing_status === 'retention_deleted') return { notification: null };
  await tx.mediaAsset.update({
    where: { id: asset.id },
    data: { processing_status: 'quarantined', processing_error: { reason: p.reason ?? 'unknown', detail: p.detail ?? {} } },
  });
  return {
    urgent: false,
    notification: {
      type: 'warning',
      entity: 'media_asset',
      related_id: asset.id,
      title: `Media upload rejected: ${asset.original_filename}`,
      message: `${asset.original_filename} (${asset.source_type}) on ${ctx.farmName} was quarantined: ${REASONS[p.reason] ?? p.reason ?? 'it failed validation'}. Upload it again if it is still needed.`,
    },
  };
};

const onRetentionDeleted: EngineEventHandler = async (tx, ev) => {
  const p = ev.payload_json ?? {};
  const id = p.asset_id ?? ev.aggregate_id;
  const asset = await tx.mediaAsset.findUnique({ where: { id }, select: { id: true } });
  if (!asset) return null;
  await tx.mediaDerivative.deleteMany({ where: { asset_id: asset.id } });
  await tx.mediaAsset.update({
    where: { id: asset.id },
    data: { processing_status: 'retention_deleted', deleted_at: date(p.evaluated_at, ev.occurred_at) },
  });
  return { notification: null };
};

registerEngineEventHandler('media.ready.v1', onReady);
registerEngineEventHandler('media.quarantined.v1', onQuarantined);
registerEngineEventHandler('media.retention_deleted.v1', onRetentionDeleted);
