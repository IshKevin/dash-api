-- Media plane: cameras, NVRs, media assets/derivatives, resumable uploads, security events.
-- docs/HARDWARE_READINESS_BUILD.md §2.1 / §2.3 (media_asset and media_derivative are CONTRACT tables read by pwallet-engine).

-- CreateEnum
CREATE TYPE "MediaKind" AS ENUM ('video', 'image');

-- CreateEnum
CREATE TYPE "MediaSourceType" AS ENUM ('camera', 'nvr', 'drone', 'manual');

-- CreateEnum
CREATE TYPE "MediaProcessingStatus" AS ENUM ('uploading', 'stored', 'processing', 'ready', 'quarantined', 'retention_deleted');

-- CreateEnum
CREATE TYPE "MediaRetentionClass" AS ENUM ('standard', 'incident', 'archive');

-- CreateEnum
CREATE TYPE "MediaUploadStatus" AS ENUM ('uploading', 'completed', 'aborted', 'expired', 'failed');

-- CreateEnum
CREATE TYPE "CameraStatus" AS ENUM ('commissioning', 'active', 'offline', 'revoked');

-- CreateEnum
CREATE TYPE "SecurityEventType" AS ENUM ('motion', 'person', 'vehicle', 'animal', 'tamper', 'offline', 'other');

-- CreateEnum
CREATE TYPE "SecurityEventStatus" AS ENUM ('suggested', 'confirmed', 'dismissed', 'escalated');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "RelatedEntityType" ADD VALUE 'camera';
ALTER TYPE "RelatedEntityType" ADD VALUE 'nvr';
ALTER TYPE "RelatedEntityType" ADD VALUE 'media_asset';
ALTER TYPE "RelatedEntityType" ADD VALUE 'security_event';
ALTER TYPE "RelatedEntityType" ADD VALUE 'drone_mission';

-- CreateTable
CREATE TABLE "nvr" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "vendor" TEXT,
    "model" TEXT,
    "farm_id" TEXT NOT NULL,
    "gateway_id" TEXT,
    "endpoint_encrypted" TEXT,
    "credentials_encrypted" TEXT,
    "storage_capacity_gb" DOUBLE PRECISION,
    "status" "CameraStatus" NOT NULL DEFAULT 'commissioning',
    "last_seen_at" TIMESTAMP(3),
    "notes" TEXT,
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoked_reason" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "nvr_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "camera" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "vendor" TEXT,
    "model" TEXT,
    "protocol" TEXT NOT NULL DEFAULT 'onvif',
    "onvif_profile" TEXT,
    "farm_id" TEXT NOT NULL,
    "gateway_id" TEXT,
    "nvr_id" TEXT,
    "purpose_zone" TEXT NOT NULL DEFAULT 'other',
    "zone_label" TEXT,
    "recording_mode" TEXT NOT NULL DEFAULT 'motion',
    "snapshot_interval_s" INTEGER,
    "retention_days" INTEGER NOT NULL DEFAULT 30,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "stream_url_encrypted" TEXT,
    "credentials_encrypted" TEXT,
    "status" "CameraStatus" NOT NULL DEFAULT 'commissioning',
    "last_seen_at" TIMESTAMP(3),
    "recording" BOOLEAN,
    "storage_free_gb" DOUBLE PRECISION,
    "offline_since" TIMESTAMP(3),
    "notes" TEXT,
    "activated_at" TIMESTAMP(3),
    "activated_by" TEXT,
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoked_reason" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "camera_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_asset" (
    "id" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "kind" "MediaKind" NOT NULL,
    "source_type" "MediaSourceType" NOT NULL,
    "camera_id" TEXT,
    "mission_id" TEXT,
    "original_key" TEXT NOT NULL,
    "original_filename" TEXT NOT NULL,
    "mimetype" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "checksum_sha256" TEXT NOT NULL,
    "processing_status" "MediaProcessingStatus" NOT NULL DEFAULT 'uploading',
    "processing_error" JSONB,
    "retention_class" "MediaRetentionClass" NOT NULL DEFAULT 'standard',
    "expires_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "capture_start" TIMESTAMP(3) NOT NULL,
    "capture_end" TIMESTAMP(3),
    "upload_started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "upload_completed_at" TIMESTAMP(3),
    "uploaded_by" TEXT,
    "gateway_id" TEXT,
    "checksum_verified" BOOLEAN NOT NULL DEFAULT false,
    "container" TEXT,
    "codec" TEXT,
    "duration_seconds" DOUBLE PRECISION,
    "width" INTEGER,
    "height" INTEGER,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "altitude_m" DOUBLE PRECISION,
    "exif_captured_at" TEXT,
    "processed_at" TIMESTAMP(3),
    "reprocess_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "media_asset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_derivative" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    "mimetype" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "checksum_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_derivative_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_upload_session" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "uploader_id" TEXT,
    "gateway_id" TEXT,
    "status" "MediaUploadStatus" NOT NULL DEFAULT 'uploading',
    "s3_upload_id" TEXT NOT NULL,
    "part_size" INTEGER NOT NULL,
    "part_count" INTEGER NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "media_upload_session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_upload_part" (
    "session_id" TEXT NOT NULL,
    "part_number" INTEGER NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "etag" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_upload_part_pkey" PRIMARY KEY ("session_id","part_number")
);

-- CreateTable
CREATE TABLE "media_access_log" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "user_id" TEXT,
    "action" TEXT NOT NULL,
    "variant" TEXT,
    "detail" JSONB,
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_access_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_event" (
    "id" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "camera_id" TEXT,
    "media_asset_id" TEXT,
    "event_type" "SecurityEventType" NOT NULL,
    "confidence" DOUBLE PRECISION,
    "observed_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL,
    "gateway_id" TEXT,
    "idempotency_key" TEXT,
    "description" TEXT,
    "review_status" "SecurityEventStatus" NOT NULL DEFAULT 'suggested',
    "reviewed_by" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "resolution" TEXT,
    "service_request_id" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "nvr_serial_key" ON "nvr"("serial");

-- CreateIndex
CREATE INDEX "nvr_farm_id_status_idx" ON "nvr"("farm_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "camera_serial_key" ON "camera"("serial");

-- CreateIndex
CREATE INDEX "camera_farm_id_status_idx" ON "camera"("farm_id", "status");

-- CreateIndex
CREATE INDEX "camera_gateway_id_idx" ON "camera"("gateway_id");

-- CreateIndex
CREATE INDEX "camera_status_last_seen_at_idx" ON "camera"("status", "last_seen_at");

-- CreateIndex
CREATE INDEX "media_asset_farm_id_capture_start_idx" ON "media_asset"("farm_id", "capture_start");

-- CreateIndex
CREATE INDEX "media_asset_camera_id_capture_start_idx" ON "media_asset"("camera_id", "capture_start");

-- CreateIndex
CREATE INDEX "media_asset_mission_id_idx" ON "media_asset"("mission_id");

-- CreateIndex
CREATE INDEX "media_asset_processing_status_idx" ON "media_asset"("processing_status");

-- CreateIndex
CREATE INDEX "media_asset_expires_at_idx" ON "media_asset"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "media_derivative_asset_id_type_key" ON "media_derivative"("asset_id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "media_upload_session_asset_id_key" ON "media_upload_session"("asset_id");

-- CreateIndex
CREATE INDEX "media_upload_session_status_expires_at_idx" ON "media_upload_session"("status", "expires_at");

-- CreateIndex
CREATE INDEX "media_access_log_asset_id_created_at_idx" ON "media_access_log"("asset_id", "created_at");

-- CreateIndex
CREATE INDEX "security_event_farm_id_review_status_observed_at_idx" ON "security_event"("farm_id", "review_status", "observed_at");

-- CreateIndex
CREATE UNIQUE INDEX "security_event_camera_id_idempotency_key_key" ON "security_event"("camera_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "nvr" ADD CONSTRAINT "nvr_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nvr" ADD CONSTRAINT "nvr_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "iot_gateway"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "camera" ADD CONSTRAINT "camera_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "camera" ADD CONSTRAINT "camera_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "iot_gateway"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "camera" ADD CONSTRAINT "camera_nvr_id_fkey" FOREIGN KEY ("nvr_id") REFERENCES "nvr"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_camera_id_fkey" FOREIGN KEY ("camera_id") REFERENCES "camera"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_derivative" ADD CONSTRAINT "media_derivative_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_upload_session" ADD CONSTRAINT "media_upload_session_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_upload_part" ADD CONSTRAINT "media_upload_part_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "media_upload_session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_access_log" ADD CONSTRAINT "media_access_log_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "media_asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_camera_id_fkey" FOREIGN KEY ("camera_id") REFERENCES "camera"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_media_asset_id_fkey" FOREIGN KEY ("media_asset_id") REFERENCES "media_asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_service_request_id_fkey" FOREIGN KEY ("service_request_id") REFERENCES "ServiceRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Hand-written constraints (not expressible in Prisma) ────────────────────
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_checksum_hex" CHECK ("checksum_sha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_size_nonneg" CHECK ("size_bytes" >= 0);
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_camera_source" CHECK ("source_type" NOT IN ('camera') OR "camera_id" IS NOT NULL);
ALTER TABLE "media_derivative" ADD CONSTRAINT "media_derivative_type" CHECK ("type" IN ('thumbnail', 'playback', 'low'));
ALTER TABLE "media_upload_session" ADD CONSTRAINT "media_upload_session_uploader" CHECK ("uploader_id" IS NOT NULL OR "gateway_id" IS NOT NULL);
ALTER TABLE "media_upload_part" ADD CONSTRAINT "media_upload_part_number" CHECK ("part_number" >= 1 AND "size_bytes" >= 0);
ALTER TABLE "camera" ADD CONSTRAINT "camera_purpose_zone" CHECK ("purpose_zone" IN ('entrance', 'store', 'perimeter', 'field', 'nursery', 'packhouse', 'office', 'other'));
ALTER TABLE "camera" ADD CONSTRAINT "camera_protocol" CHECK ("protocol" IN ('onvif', 'rtsp', 'vendor', 'other'));
ALTER TABLE "camera" ADD CONSTRAINT "camera_recording_mode" CHECK ("recording_mode" IN ('continuous', 'motion', 'scheduled', 'snapshot', 'off'));
ALTER TABLE "camera" ADD CONSTRAINT "camera_retention_days" CHECK ("retention_days" BETWEEN 1 AND 3650);
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_confidence" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1));
ALTER TABLE "security_event" ADD CONSTRAINT "security_event_source" CHECK ("source" IN ('edge', 'manual'));

-- Upload sessions still open, for the expiry sweep.
CREATE INDEX "media_upload_session_open_idx" ON "media_upload_session" ("expires_at") WHERE "status" = 'uploading';
