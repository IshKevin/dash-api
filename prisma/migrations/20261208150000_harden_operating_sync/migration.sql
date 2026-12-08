ALTER TABLE "FieldSyncMutation"
  ADD COLUMN "server_record_id" TEXT;

CREATE SEQUENCE "FieldSyncRevision" AS BIGINT START WITH 1;

ALTER TABLE "Report" ADD COLUMN "farm_id" TEXT;
CREATE INDEX "Report_farm_id_status_idx" ON "Report"("farm_id", "status");
ALTER TABLE "Report"
  ADD CONSTRAINT "Report_farm_id_fkey"
  FOREIGN KEY ("farm_id") REFERENCES "Farm"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
