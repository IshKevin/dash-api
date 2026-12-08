-- Drone operations: aircraft, pilots, missions (state machine), events, append-only preflight checks and flight logs, findings.
-- docs/HARDWARE_READINESS_BUILD.md §3.

-- CreateEnum
CREATE TYPE "DroneAircraftStatus" AS ENUM ('active', 'maintenance', 'retired');

-- CreateEnum
CREATE TYPE "DronePilotStatus" AS ENUM ('active', 'suspended', 'retired');

-- CreateEnum
CREATE TYPE "DroneMissionStatus" AS ENUM ('requested', 'technically_reviewed', 'quoted', 'deposit_paid', 'scheduled', 'pre_flight_approved', 'in_progress', 'media_uploaded', 'processing', 'reviewed', 'delivered', 'accepted', 'reflight_required', 'cancelled');

-- CreateEnum
CREATE TYPE "DroneFindingStatus" AS ENUM ('pending', 'approved', 'rejected');

-- CreateTable
CREATE TABLE "drone_aircraft" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "manufacturer" TEXT,
    "model" TEXT,
    "regulatory_identifier" TEXT,
    "firmware_version" TEXT,
    "battery_ids" TEXT[],
    "status" "DroneAircraftStatus" NOT NULL DEFAULT 'active',
    "maintenance_due_at" TIMESTAMP(3),
    "notes" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "drone_aircraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_pilot" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "licence_reference_encrypted" TEXT,
    "licence_expires_at" TIMESTAMP(3),
    "qualification" TEXT,
    "status" "DronePilotStatus" NOT NULL DEFAULT 'active',
    "notes" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "drone_pilot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_mission" (
    "id" TEXT NOT NULL,
    "mission_number" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "requested_by" TEXT NOT NULL,
    "request_type" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "requested_outcome" TEXT,
    "area_description" TEXT,
    "flight_boundary" JSONB,
    "planned_altitude_m" DOUBLE PRECISION,
    "sensor_package" TEXT,
    "expected_deliverables" TEXT,
    "technical_notes" TEXT,
    "status" "DroneMissionStatus" NOT NULL DEFAULT 'requested',
    "quote_amount_minor" INTEGER,
    "deposit_minor" INTEGER,
    "currency" TEXT,
    "deposit_reference" TEXT,
    "deposit_paid_at" TIMESTAMP(3),
    "pilot_id" TEXT,
    "aircraft_id" TEXT,
    "scheduled_at" TIMESTAMP(3),
    "owner_consent_by" TEXT,
    "owner_consent_at" TIMESTAMP(3),
    "owner_consent_note" TEXT,
    "started_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "accepted_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "cancel_reason" TEXT,
    "reflight_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "drone_mission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_mission_event" (
    "id" TEXT NOT NULL,
    "mission_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "from_status" "DroneMissionStatus",
    "to_status" "DroneMissionStatus" NOT NULL,
    "actor_id" TEXT NOT NULL,
    "note" TEXT,
    "detail" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drone_mission_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_preflight_check" (
    "id" TEXT NOT NULL,
    "mission_id" TEXT NOT NULL,
    "pilot_id" TEXT,
    "owner_authorization_confirmed" BOOLEAN NOT NULL,
    "privacy_check" BOOLEAN NOT NULL,
    "airspace_check" BOOLEAN NOT NULL,
    "weather_ok" BOOLEAN NOT NULL,
    "equipment_ok" BOOLEAN NOT NULL,
    "battery_ids" TEXT[],
    "weather_snapshot" JSONB,
    "notes" TEXT,
    "passed" BOOLEAN NOT NULL,
    "checked_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drone_preflight_check_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_flight_log" (
    "id" TEXT NOT NULL,
    "mission_id" TEXT NOT NULL,
    "aircraft_id" TEXT NOT NULL,
    "pilot_id" TEXT NOT NULL,
    "takeoff_at" TIMESTAMP(3) NOT NULL,
    "landing_at" TIMESTAMP(3),
    "takeoff_latitude" DOUBLE PRECISION,
    "takeoff_longitude" DOUBLE PRECISION,
    "landing_latitude" DOUBLE PRECISION,
    "landing_longitude" DOUBLE PRECISION,
    "flight_path" JSONB,
    "weather_snapshot" JSONB,
    "battery_ids" TEXT[],
    "incident_notes" TEXT,
    "notes" TEXT,
    "corrects_log_id" TEXT,
    "correction_reason" TEXT,
    "recorded_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drone_flight_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drone_finding" (
    "id" TEXT NOT NULL,
    "mission_id" TEXT NOT NULL,
    "media_asset_id" TEXT,
    "finding_type" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION,
    "model_version" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "geometry" JSONB,
    "review_status" "DroneFindingStatus" NOT NULL DEFAULT 'pending',
    "reviewed_by" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "review_note" TEXT,
    "follow_up_type" TEXT,
    "service_request_id" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "drone_finding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "drone_aircraft_serial_key" ON "drone_aircraft"("serial");

-- CreateIndex
CREATE UNIQUE INDEX "drone_pilot_user_id_key" ON "drone_pilot"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "drone_mission_mission_number_key" ON "drone_mission"("mission_number");

-- CreateIndex
CREATE INDEX "drone_mission_farm_id_status_idx" ON "drone_mission"("farm_id", "status");

-- CreateIndex
CREATE INDEX "drone_mission_status_scheduled_at_idx" ON "drone_mission"("status", "scheduled_at");

-- CreateIndex
CREATE INDEX "drone_mission_event_mission_id_created_at_idx" ON "drone_mission_event"("mission_id", "created_at");

-- CreateIndex
CREATE INDEX "drone_preflight_check_mission_id_created_at_idx" ON "drone_preflight_check"("mission_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "drone_flight_log_corrects_log_id_key" ON "drone_flight_log"("corrects_log_id");

-- CreateIndex
CREATE INDEX "drone_flight_log_mission_id_created_at_idx" ON "drone_flight_log"("mission_id", "created_at");

-- CreateIndex
CREATE INDEX "drone_finding_mission_id_review_status_idx" ON "drone_finding"("mission_id", "review_status");

-- AddForeignKey
ALTER TABLE "media_asset" ADD CONSTRAINT "media_asset_mission_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "drone_mission"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_pilot" ADD CONSTRAINT "drone_pilot_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_mission" ADD CONSTRAINT "drone_mission_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_mission" ADD CONSTRAINT "drone_mission_pilot_id_fkey" FOREIGN KEY ("pilot_id") REFERENCES "drone_pilot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_mission" ADD CONSTRAINT "drone_mission_aircraft_id_fkey" FOREIGN KEY ("aircraft_id") REFERENCES "drone_aircraft"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_mission_event" ADD CONSTRAINT "drone_mission_event_mission_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "drone_mission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_preflight_check" ADD CONSTRAINT "drone_preflight_check_mission_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "drone_mission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_mission_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "drone_mission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_aircraft_id_fkey" FOREIGN KEY ("aircraft_id") REFERENCES "drone_aircraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_pilot_id_fkey" FOREIGN KEY ("pilot_id") REFERENCES "drone_pilot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_corrects_log_id_fkey" FOREIGN KEY ("corrects_log_id") REFERENCES "drone_flight_log"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "drone_finding" ADD CONSTRAINT "drone_finding_mission_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "drone_mission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_finding" ADD CONSTRAINT "drone_finding_media_asset_id_fkey" FOREIGN KEY ("media_asset_id") REFERENCES "media_asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drone_finding" ADD CONSTRAINT "drone_finding_service_request_id_fkey" FOREIGN KEY ("service_request_id") REFERENCES "ServiceRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Hand-written constraints (not expressible in Prisma) ────────────────────
ALTER TABLE "drone_mission" ADD CONSTRAINT "drone_mission_money" CHECK (
    ("quote_amount_minor" IS NULL OR "quote_amount_minor" >= 0)
    AND ("deposit_minor" IS NULL OR ("deposit_minor" >= 0 AND ("quote_amount_minor" IS NULL OR "deposit_minor" <= "quote_amount_minor")))
    AND ("currency" IS NULL OR "currency" = 'RWF'));
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_not_self" CHECK ("corrects_log_id" IS NULL OR "corrects_log_id" <> "id");
ALTER TABLE "drone_flight_log" ADD CONSTRAINT "drone_flight_log_landing" CHECK ("landing_at" IS NULL OR "landing_at" >= "takeoff_at");

-- Pre-flight checks and flight logs are append-only: a pilot cannot silently
-- overwrite a takeoff, landing, incident or safety record. Corrections are new
-- rows (drone_flight_log.corrects_log_id). Deletes are left to cascades from
-- the mission (and test cleanup); no route deletes them.
CREATE FUNCTION drone_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: add a new row (corrections use corrects_log_id)', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER drone_preflight_check_append_only BEFORE UPDATE ON "drone_preflight_check"
    FOR EACH ROW EXECUTE FUNCTION drone_append_only();
CREATE TRIGGER drone_flight_log_append_only BEFORE UPDATE ON "drone_flight_log"
    FOR EACH ROW EXECUTE FUNCTION drone_append_only();
