-- CreateEnum
CREATE TYPE "IotGatewayStatus" AS ENUM ('pending', 'active', 'revoked');

-- CreateEnum
CREATE TYPE "IotDeviceStatus" AS ENUM ('commissioning', 'active', 'revoked');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "RelatedEntityType" ADD VALUE 'iot_device';
ALTER TYPE "RelatedEntityType" ADD VALUE 'iot_gateway';

-- CreateTable
CREATE TABLE "iot_gateway" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "farm_id" TEXT NOT NULL,
    "public_key" TEXT,
    "status" "IotGatewayStatus" NOT NULL DEFAULT 'pending',
    "firmware_version" TEXT,
    "notes" TEXT,
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoked_reason" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iot_gateway_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iot_device" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "device_type" TEXT NOT NULL DEFAULT 'soil_station',
    "farm_id" TEXT NOT NULL,
    "gateway_id" TEXT NOT NULL,
    "mesh_node_id" TEXT,
    "status" "IotDeviceStatus" NOT NULL DEFAULT 'commissioning',
    "report_interval_seconds" INTEGER NOT NULL DEFAULT 900,
    "low_battery_mv" INTEGER DEFAULT 3300,
    "zone_label" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "activated_at" TIMESTAMP(3),
    "activated_by" TEXT,
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoked_reason" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iot_device_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "iot_gateway_serial_key" ON "iot_gateway"("serial");

-- CreateIndex
CREATE INDEX "iot_gateway_farm_id_status_idx" ON "iot_gateway"("farm_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "iot_device_serial_key" ON "iot_device"("serial");

-- CreateIndex
CREATE INDEX "iot_device_farm_id_status_idx" ON "iot_device"("farm_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "iot_device_gateway_id_mesh_node_id_key" ON "iot_device"("gateway_id", "mesh_node_id");

-- AddForeignKey
ALTER TABLE "iot_gateway" ADD CONSTRAINT "iot_gateway_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_device" ADD CONSTRAINT "iot_device_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iot_device" ADD CONSTRAINT "iot_device_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "iot_gateway"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

