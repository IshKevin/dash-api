-- Scoped grants, entitlements and institution access
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'institution';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'manager';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'worker';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'supervisor';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'agronomist';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'finance';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'iot_engineer';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'drone_pilot';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'dispatcher';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'support';

CREATE TYPE "FarmRole" AS ENUM ('owner','manager','worker','supervisor','vba','agronomist','finance','iot_engineer','drone_pilot','dispatcher','support','institution');
CREATE TYPE "GrantStatus" AS ENUM ('active','suspended','revoked','expired');
CREATE TYPE "EntitlementKey" AS ENUM ('software_only','iot','cameras','drone','agronomy','finance','institution','offline_sync','reports','workforce');
CREATE TYPE "InstitutionGrantStatus" AS ENUM ('draft','active','revoked','expired');

CREATE TABLE "RoleGrant" (
  "id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "farm_id" TEXT, "role" "FarmRole" NOT NULL,
  "status" "GrantStatus" NOT NULL DEFAULT 'active', "granted_by" TEXT NOT NULL, "expires_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3), "revoked_by" TEXT, "revoke_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RoleGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RoleGrant_user_id_farm_id_role_key" ON "RoleGrant"("user_id","farm_id","role");
CREATE INDEX "RoleGrant_farm_id_role_status_idx" ON "RoleGrant"("farm_id","role","status");
CREATE INDEX "RoleGrant_user_id_status_idx" ON "RoleGrant"("user_id","status");

CREATE TABLE "FeatureEntitlement" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "feature" "EntitlementKey" NOT NULL,
  "status" "GrantStatus" NOT NULL DEFAULT 'active', "granted_by" TEXT NOT NULL, "expires_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FeatureEntitlement_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FeatureEntitlement_farm_id_feature_key" ON "FeatureEntitlement"("farm_id","feature");
CREATE INDEX "FeatureEntitlement_feature_status_idx" ON "FeatureEntitlement"("feature","status");

CREATE TABLE "InstitutionGrant" (
  "id" TEXT NOT NULL, "institution_id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "purpose" TEXT NOT NULL,
  "fields" TEXT[], "status" "InstitutionGrantStatus" NOT NULL DEFAULT 'draft', "expires_at" TIMESTAMP(3),
  "approved_by" TEXT NOT NULL, "revoked_at" TIMESTAMP(3), "revoked_by" TEXT, "revoke_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InstitutionGrant_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InstitutionGrant_institution_id_status_idx" ON "InstitutionGrant"("institution_id","status");
CREATE INDEX "InstitutionGrant_farm_id_status_idx" ON "InstitutionGrant"("farm_id","status");

-- Workforce
CREATE TYPE "EmploymentStatus" AS ENUM ('active','suspended','ended');
CREATE TYPE "AttendanceStatus" AS ENUM ('checked_in','checked_out','approved','rejected','missing');

CREATE TABLE "Worker" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "full_name" TEXT NOT NULL, "phone" TEXT,
  "national_id_encrypted" TEXT, "status" "EmploymentStatus" NOT NULL DEFAULT 'active',
  "created_by" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "Worker_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Worker_farm_id_phone_key" ON "Worker"("farm_id","phone");
CREATE INDEX "Worker_farm_id_status_idx" ON "Worker"("farm_id","status");

CREATE TABLE "Department" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "name" TEXT NOT NULL, "cost_center" TEXT,
  "manager_id" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Department_farm_id_name_key" ON "Department"("farm_id","name");
CREATE INDEX "Department_farm_id_idx" ON "Department"("farm_id");

CREATE TABLE "WorkerAttendance" (
  "id" TEXT NOT NULL, "worker_id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "department_id" TEXT,
  "status" "AttendanceStatus" NOT NULL DEFAULT 'checked_in', "checked_in_at" TIMESTAMP(3) NOT NULL,
  "checked_out_at" TIMESTAMP(3), "quantity" DOUBLE PRECISION, "unit" TEXT, "approved_by" TEXT,
  "approved_at" TIMESTAMP(3), "notes" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "WorkerAttendance_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "WorkerAttendance_farm_id_checked_in_at_idx" ON "WorkerAttendance"("farm_id","checked_in_at");
CREATE INDEX "WorkerAttendance_worker_id_checked_in_at_idx" ON "WorkerAttendance"("worker_id","checked_in_at");

CREATE TABLE "WorkPlan" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "department_id" TEXT, "title" TEXT NOT NULL,
  "planned_for" TIMESTAMP(3) NOT NULL, "status" TEXT NOT NULL DEFAULT 'planned', "notes" TEXT,
  "created_by" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "WorkPlan_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "WorkPlan_farm_id_planned_for_idx" ON "WorkPlan"("farm_id","planned_for");

CREATE TABLE "WorkAssignment" (
  "id" TEXT NOT NULL, "work_plan_id" TEXT NOT NULL, "worker_id" TEXT NOT NULL, "task" TEXT NOT NULL,
  "quantity_target" DOUBLE PRECISION, "unit" TEXT, "quantity_done" DOUBLE PRECISION,
  "status" TEXT NOT NULL DEFAULT 'assigned', "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "WorkAssignment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WorkAssignment_work_plan_id_worker_id_key" ON "WorkAssignment"("work_plan_id","worker_id");

-- Finance
CREATE TYPE "LedgerAccountType" AS ENUM ('asset','liability','income','expense','equity');
CREATE TYPE "JournalStatus" AS ENUM ('draft','posted','reversed');
CREATE TYPE "LoanStatus" AS ENUM ('proposed','active','settled','defaulted','cancelled');

CREATE TABLE "LedgerAccount" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "code" TEXT NOT NULL, "name" TEXT NOT NULL,
  "type" "LedgerAccountType" NOT NULL, "currency" TEXT NOT NULL DEFAULT 'RWF', "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "LedgerAccount_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LedgerAccount_farm_id_code_key" ON "LedgerAccount"("farm_id","code");
CREATE INDEX "LedgerAccount_farm_id_type_idx" ON "LedgerAccount"("farm_id","type");

CREATE TABLE "FarmJournal" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "reference" TEXT NOT NULL, "description" TEXT NOT NULL,
  "status" "JournalStatus" NOT NULL DEFAULT 'draft', "currency" TEXT NOT NULL DEFAULT 'RWF',
  "journal_date" TIMESTAMP(3) NOT NULL, "posted_at" TIMESTAMP(3), "posted_by" TEXT,
  "reversed_at" TIMESTAMP(3), "reversed_by" TEXT, "reversed_reason" TEXT, "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FarmJournal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FarmJournal_farm_id_reference_key" ON "FarmJournal"("farm_id","reference");
CREATE INDEX "FarmJournal_farm_id_journal_date_idx" ON "FarmJournal"("farm_id","journal_date");

CREATE TABLE "JournalLine" (
  "id" TEXT NOT NULL, "journal_id" TEXT NOT NULL, "account_id" TEXT NOT NULL,
  "debit_minor" INTEGER NOT NULL DEFAULT 0, "credit_minor" INTEGER NOT NULL DEFAULT 0, "memo" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "JournalLine_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "JournalLine_journal_id_idx" ON "JournalLine"("journal_id");
CREATE INDEX "JournalLine_account_id_idx" ON "JournalLine"("account_id");

CREATE TABLE "FarmLoan" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "lender" TEXT NOT NULL, "principal_minor" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'RWF', "annual_rate_bps" INTEGER NOT NULL DEFAULT 0,
  "disbursed_at" TIMESTAMP(3), "first_due_at" TIMESTAMP(3), "status" "LoanStatus" NOT NULL DEFAULT 'proposed',
  "notes" TEXT, "created_by" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "FarmLoan_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FarmLoan_farm_id_status_idx" ON "FarmLoan"("farm_id","status");

CREATE TABLE "LoanRepayment" (
  "id" TEXT NOT NULL, "loan_id" TEXT NOT NULL, "installment" INTEGER NOT NULL, "due_at" TIMESTAMP(3) NOT NULL,
  "principal_minor" INTEGER NOT NULL, "interest_minor" INTEGER NOT NULL, "paid_minor" INTEGER NOT NULL DEFAULT 0,
  "paid_at" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'scheduled',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "LoanRepayment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LoanRepayment_loan_id_installment_key" ON "LoanRepayment"("loan_id","installment");
CREATE INDEX "LoanRepayment_due_at_status_idx" ON "LoanRepayment"("due_at","status");

-- Agronomy
CREATE TYPE "PhRoundStatus" AS ENUM ('draft','in_progress','completed','rejected');
CREATE TYPE "RecommendationStatus" AS ENUM ('proposed','approved','rejected','superseded');

CREATE TABLE "PhRound" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "round_number" TEXT NOT NULL,
  "status" "PhRoundStatus" NOT NULL DEFAULT 'draft', "started_at" TIMESTAMP(3), "completed_at" TIMESTAMP(3),
  "created_by" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "PhRound_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PhRound_farm_id_round_number_key" ON "PhRound"("farm_id","round_number");
CREATE INDEX "PhRound_farm_id_status_idx" ON "PhRound"("farm_id","status");

CREATE TABLE "PhSite" (
  "id" TEXT NOT NULL, "round_id" TEXT NOT NULL, "site_number" INTEGER NOT NULL,
  "latitude" DOUBLE PRECISION, "longitude" DOUBLE PRECISION, "geometry" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PhSite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PhSite_round_id_site_number_key" ON "PhSite"("round_id","site_number");

CREATE TABLE "PhSample" (
  "id" TEXT NOT NULL, "site_id" TEXT NOT NULL, "ph_value" DOUBLE PRECISION NOT NULL,
  "observed_at" TIMESTAMP(3) NOT NULL, "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "instrument" TEXT, "calibration_id" TEXT, "quality_status" TEXT NOT NULL DEFAULT 'pending',
  "evidence_asset_id" TEXT, "recorded_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PhSample_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PhSample_site_id_observed_at_idx" ON "PhSample"("site_id","observed_at");

CREATE TABLE "AgronomyRecommendation" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "finding_id" TEXT, "title" TEXT NOT NULL,
  "recommendation" TEXT NOT NULL, "rule_version" TEXT NOT NULL, "evidence_event_ids" TEXT[],
  "status" "RecommendationStatus" NOT NULL DEFAULT 'proposed', "decided_by" TEXT,
  "decided_at" TIMESTAMP(3), "decision_note" TEXT, "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AgronomyRecommendation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AgronomyRecommendation_farm_id_status_idx" ON "AgronomyRecommendation"("farm_id","status");

-- Foreign keys
ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleGrant" ADD CONSTRAINT "RoleGrant_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FeatureEntitlement" ADD CONSTRAINT "FeatureEntitlement_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InstitutionGrant" ADD CONSTRAINT "InstitutionGrant_institution_id_fkey" FOREIGN KEY ("institution_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InstitutionGrant" ADD CONSTRAINT "InstitutionGrant_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Worker" ADD CONSTRAINT "Worker_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Department" ADD CONSTRAINT "Department_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkerAttendance" ADD CONSTRAINT "WorkerAttendance_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkerAttendance" ADD CONSTRAINT "WorkerAttendance_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkPlan" ADD CONSTRAINT "WorkPlan_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkPlan" ADD CONSTRAINT "WorkPlan_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "WorkAssignment" ADD CONSTRAINT "WorkAssignment_work_plan_id_fkey" FOREIGN KEY ("work_plan_id") REFERENCES "WorkPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkAssignment" ADD CONSTRAINT "WorkAssignment_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "Worker"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "LedgerAccount_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FarmJournal" ADD CONSTRAINT "FarmJournal_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "FarmJournal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "LedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FarmLoan" ADD CONSTRAINT "FarmLoan_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LoanRepayment" ADD CONSTRAINT "LoanRepayment_loan_id_fkey" FOREIGN KEY ("loan_id") REFERENCES "FarmLoan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PhRound" ADD CONSTRAINT "PhRound_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PhSite" ADD CONSTRAINT "PhSite_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "PhRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PhSample" ADD CONSTRAINT "PhSample_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "PhSite"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AgronomyRecommendation" ADD CONSTRAINT "AgronomyRecommendation_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- GIS compatibility foundation (PostGIS-ready GeoJSON; PostGIS can be enabled later)
CREATE TABLE "FarmZone" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "name" TEXT NOT NULL, "zone_type" TEXT NOT NULL DEFAULT 'crop_block',
  "crop_type" TEXT, "planting_date" TIMESTAMP(3), "geometry" JSONB NOT NULL, "verified_at" TIMESTAMP(3),
  "created_by" TEXT NOT NULL, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "FarmZone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FarmZone_farm_id_name_key" ON "FarmZone"("farm_id","name");
CREATE INDEX "FarmZone_farm_id_zone_type_idx" ON "FarmZone"("farm_id","zone_type");

CREATE TABLE "FarmBoundaryRevision" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "revision" INTEGER NOT NULL, "geometry" JSONB NOT NULL,
  "source" TEXT NOT NULL, "verification_status" TEXT NOT NULL DEFAULT 'pending', "verified_by" TEXT,
  "verified_at" TIMESTAMP(3), "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FarmBoundaryRevision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FarmBoundaryRevision_farm_id_revision_key" ON "FarmBoundaryRevision"("farm_id","revision");
CREATE INDEX "FarmBoundaryRevision_farm_id_created_at_idx" ON "FarmBoundaryRevision"("farm_id","created_at");
ALTER TABLE "FarmZone" ADD CONSTRAINT "FarmZone_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FarmBoundaryRevision" ADD CONSTRAINT "FarmBoundaryRevision_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Field and offline sync foundation
CREATE TYPE "SyncMutationStatus" AS ENUM ('accepted','duplicate','rejected','quarantined');
CREATE TABLE "FieldSyncMutation" (
  "id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "mutation_id" TEXT NOT NULL,
  "entity_type" TEXT NOT NULL, "operation" TEXT NOT NULL, "payload" JSONB NOT NULL,
  "status" "SyncMutationStatus" NOT NULL DEFAULT 'accepted', "reason" TEXT,
  "server_revision" BIGINT NOT NULL DEFAULT 0, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "FieldSyncMutation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FieldSyncMutation_user_id_mutation_id_key" ON "FieldSyncMutation"("user_id","mutation_id");
CREATE INDEX "FieldSyncMutation_farm_id_server_revision_idx" ON "FieldSyncMutation"("farm_id","server_revision");
CREATE INDEX "FieldSyncMutation_user_id_created_at_idx" ON "FieldSyncMutation"("user_id","created_at");

CREATE TABLE "FieldSyncTombstone" (
  "id" TEXT NOT NULL, "farm_id" TEXT NOT NULL, "entity_type" TEXT NOT NULL, "entity_id" TEXT NOT NULL,
  "server_revision" BIGINT NOT NULL, "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FieldSyncTombstone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FieldSyncTombstone_farm_id_entity_type_entity_id_key" ON "FieldSyncTombstone"("farm_id","entity_type","entity_id");
CREATE INDEX "FieldSyncTombstone_farm_id_server_revision_idx" ON "FieldSyncTombstone"("farm_id","server_revision");
ALTER TABLE "FieldSyncMutation" ADD CONSTRAINT "FieldSyncMutation_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FieldSyncMutation" ADD CONSTRAINT "FieldSyncMutation_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FieldSyncTombstone" ADD CONSTRAINT "FieldSyncTombstone_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- PostGIS-compatible spatial columns; GeoJSON remains the compatibility source.
CREATE EXTENSION IF NOT EXISTS postgis;
ALTER TABLE "Farm" ADD COLUMN IF NOT EXISTS "boundary_geometry" geometry(Polygon,4326);
ALTER TABLE "FarmZone" ADD COLUMN IF NOT EXISTS "spatial_geometry" geometry(Geometry,4326);
ALTER TABLE "FarmBoundaryRevision" ADD COLUMN IF NOT EXISTS "spatial_geometry" geometry(Polygon,4326);
