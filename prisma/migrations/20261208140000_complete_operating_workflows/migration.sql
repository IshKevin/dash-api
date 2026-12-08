CREATE TABLE "LoanPayment" (
  "id" TEXT NOT NULL,
  "farm_id" TEXT NOT NULL,
  "loan_id" TEXT NOT NULL,
  "amount_minor" INTEGER NOT NULL,
  "principal_minor" INTEGER NOT NULL,
  "interest_minor" INTEGER NOT NULL,
  "payment_reference" TEXT NOT NULL,
  "journal_id" TEXT,
  "paid_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "recorded_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoanPayment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LoanPayment_farm_id_payment_reference_key" ON "LoanPayment"("farm_id","payment_reference");
CREATE UNIQUE INDEX "LoanPayment_journal_id_key" ON "LoanPayment"("journal_id");
CREATE INDEX "LoanPayment_loan_id_paid_at_idx" ON "LoanPayment"("loan_id","paid_at");

CREATE TABLE "FarmWorkflowRecord" (
  "id" TEXT NOT NULL,
  "farm_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  "payload" JSONB NOT NULL DEFAULT '{}',
  "due_at" TIMESTAMP(3),
  "closed_at" TIMESTAMP(3),
  "closed_by" TEXT,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FarmWorkflowRecord_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FarmWorkflowRecord_farm_id_kind_status_idx" ON "FarmWorkflowRecord"("farm_id","kind","status");
CREATE INDEX "FarmWorkflowRecord_farm_id_due_at_idx" ON "FarmWorkflowRecord"("farm_id","due_at");

CREATE TABLE "ExportManifest" (
  "id" TEXT NOT NULL,
  "export_id" TEXT NOT NULL,
  "farm_id" TEXT,
  "created_by" TEXT NOT NULL,
  "object_key" TEXT NOT NULL,
  "format" TEXT NOT NULL,
  "checksum_sha256" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "row_count" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'ready',
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExportManifest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ExportManifest_export_id_key" ON "ExportManifest"("export_id");
CREATE INDEX "ExportManifest_farm_id_created_at_idx" ON "ExportManifest"("farm_id","created_at");
CREATE INDEX "ExportManifest_expires_at_status_idx" ON "ExportManifest"("expires_at","status");

CREATE TABLE "ScheduledReport" (
  "id" TEXT NOT NULL,
  "farm_id" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "report_type" TEXT,
  "format" TEXT NOT NULL DEFAULT 'csv',
  "recurrence" TEXT NOT NULL DEFAULT 'once',
  "next_run_at" TIMESTAMP(3) NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "last_run_at" TIMESTAMP(3),
  "last_export_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScheduledReport_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ScheduledReport_active_next_run_at_idx" ON "ScheduledReport"("active","next_run_at");
CREATE INDEX "ScheduledReport_farm_id_active_idx" ON "ScheduledReport"("farm_id","active");

ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "FarmLoan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_recorded_by_fkey" FOREIGN KEY ("recorded_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "FarmJournal"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "FarmWorkflowRecord" ADD CONSTRAINT "FarmWorkflowRecord_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FarmWorkflowRecord" ADD CONSTRAINT "FarmWorkflowRecord_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExportManifest" ADD CONSTRAINT "ExportManifest_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ExportManifest" ADD CONSTRAINT "ExportManifest_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ScheduledReport" ADD CONSTRAINT "ScheduledReport_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ScheduledReport" ADD CONSTRAINT "ScheduledReport_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
