-- CreateEnum
CREATE TYPE "IotAlertRuleStatus" AS ENUM ('draft', 'active', 'retired');

-- CreateEnum
CREATE TYPE "IotAlertRuleType" AS ENUM ('below', 'above', 'flatline', 'battery_runout');

-- CreateEnum
CREATE TYPE "IotAlertStatus" AS ENUM ('open', 'cleared');

-- CreateEnum
CREATE TYPE "IotMaintenanceType" AS ENUM ('inspection', 'repair', 'battery_replacement', 'calibration', 'firmware_update', 'relocation', 'replacement', 'decommission', 'other');

-- AlterEnum
ALTER TYPE "RelatedEntityType" ADD VALUE 'iot_alert';

-- AlterTable
ALTER TABLE "iot_device" ADD COLUMN     "calibration_waived_reason" TEXT,
ADD COLUMN     "replaces_device_id" TEXT;

-- CreateTable
CREATE TABLE "iot_calibration" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "probe" TEXT NOT NULL DEFAULT '',
    "metric" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "gain" DECIMAL(14,6) NOT NULL DEFAULT 1,
    "offset" DECIMAL(14,6) NOT NULL DEFAULT 0,
    "reference_method" TEXT NOT NULL,
    "reference_value" DECIMAL(14,6),
    "raw_at_reference" DECIMAL(14,6),
    "valid_from" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3),
    "notes" TEXT,
    "calibrated_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "iot_calibration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iot_alert_rule" (
    "id" TEXT NOT NULL,
    "rule_key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "IotAlertRuleStatus" NOT NULL DEFAULT 'draft',
    "farm_id" TEXT,
    "device_type" TEXT,
    "metric" TEXT NOT NULL,
    "probe" TEXT,
    "rule_type" "IotAlertRuleType" NOT NULL,
    "threshold" DECIMAL(14,6),
    "consecutive" INTEGER NOT NULL DEFAULT 2,
    "window_hours" INTEGER,
    "priority" TEXT NOT NULL DEFAULT 'P2',
    "title" TEXT NOT NULL,
    "description" TEXT,
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iot_alert_rule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iot_alert" (
    "id" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "rule_id" TEXT NOT NULL,
    "rule_key" TEXT NOT NULL,
    "rule_version" INTEGER NOT NULL,
    "rule_type" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "probe" TEXT NOT NULL DEFAULT '',
    "priority" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "status" "IotAlertStatus" NOT NULL DEFAULT 'open',
    "opened_at" TIMESTAMP(3) NOT NULL,
    "cleared_at" TIMESTAMP(3),
    "acknowledged_by" TEXT,
    "acknowledged_at" TIMESTAMP(3),
    "acknowledge_note" TEXT,
    "service_request_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iot_alert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iot_maintenance" (
    "id" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "device_id" TEXT,
    "gateway_id" TEXT,
    "type" "IotMaintenanceType" NOT NULL,
    "finding" TEXT NOT NULL,
    "action_taken" TEXT,
    "performed_at" TIMESTAMP(3) NOT NULL,
    "next_action_at" TIMESTAMP(3),
    "performed_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "iot_maintenance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "iot_calibration_device_id_probe_metric_version_key" ON "iot_calibration"("device_id", "probe", "metric", "version");

-- CreateIndex
CREATE INDEX "iot_alert_rule_status_idx" ON "iot_alert_rule"("status");

-- CreateIndex
CREATE UNIQUE INDEX "iot_alert_rule_rule_key_version_key" ON "iot_alert_rule"("rule_key", "version");

-- CreateIndex
CREATE INDEX "iot_alert_farm_id_status_opened_at_idx" ON "iot_alert"("farm_id", "status", "opened_at");

-- CreateIndex
CREATE INDEX "iot_alert_device_id_opened_at_idx" ON "iot_alert"("device_id", "opened_at");

-- CreateIndex
CREATE INDEX "iot_maintenance_farm_id_performed_at_idx" ON "iot_maintenance"("farm_id", "performed_at");

-- CreateIndex
CREATE INDEX "iot_maintenance_device_id_idx" ON "iot_maintenance"("device_id");

-- CreateIndex
CREATE INDEX "iot_maintenance_gateway_id_idx" ON "iot_maintenance"("gateway_id");

-- AddForeignKey
ALTER TABLE "iot_device" ADD CONSTRAINT "iot_device_replaces_device_id_fkey" FOREIGN KEY ("replaces_device_id") REFERENCES "iot_device"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_calibration" ADD CONSTRAINT "iot_calibration_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "iot_device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_alert_rule" ADD CONSTRAINT "iot_alert_rule_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_alert" ADD CONSTRAINT "iot_alert_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_alert" ADD CONSTRAINT "iot_alert_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "iot_device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_alert" ADD CONSTRAINT "iot_alert_service_request_id_fkey" FOREIGN KEY ("service_request_id") REFERENCES "ServiceRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_maintenance" ADD CONSTRAINT "iot_maintenance_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_maintenance" ADD CONSTRAINT "iot_maintenance_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "iot_device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_maintenance" ADD CONSTRAINT "iot_maintenance_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "iot_gateway"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one active version per rule family (not expressible in the Prisma schema).
CREATE UNIQUE INDEX "iot_alert_rule_one_active_idx" ON "iot_alert_rule"("rule_key") WHERE "status" = 'active';

-- A maintenance entry is about a device, a gateway, or both.
ALTER TABLE "iot_maintenance" ADD CONSTRAINT "iot_maintenance_target_check" CHECK ("device_id" IS NOT NULL OR "gateway_id" IS NOT NULL);
