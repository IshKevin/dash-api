-- COPY of pwallet-engine src/pwallet_engine/migrations/0001_telemetry_and_processing.sql
-- followed by 0002_calibration_rules_media.sql (HARDWARE_READINESS_BUILD.md §1.2),
-- used by test/iot.test.ts to create the engine's tables in the dash-api test database.
-- Keep in sync when the engine schema changes.
-- pwallet-engine owns the "telemetry" and "processing" schemas.
-- dash-api (Prisma) owns "public" and only reads these tables.
-- IDs that point at dash-api rows (gateway, device, farm) are text, matching
-- Prisma's String @id columns. No foreign keys cross the schema boundary.

CREATE SCHEMA IF NOT EXISTS telemetry;
CREATE SCHEMA IF NOT EXISTS processing;

-- One row per signed batch a gateway delivered. result_json is the exact
-- per-record answer, so a replayed batch gets the same answer back.
CREATE TABLE telemetry.batch (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    gateway_id       text        NOT NULL,
    batch_uuid       uuid        NOT NULL,
    schema_version   int         NOT NULL,
    firmware_version text,
    sent_at          timestamptz,
    received_at      timestamptz NOT NULL DEFAULT now(),
    record_count     int         NOT NULL,
    accepted_count   int         NOT NULL DEFAULT 0,
    duplicate_count  int         NOT NULL DEFAULT 0,
    rejected_count   int         NOT NULL DEFAULT 0,
    result_json      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT batch_gateway_batch_uuid_key UNIQUE (gateway_id, batch_uuid)
);
CREATE INDEX batch_gateway_received_idx ON telemetry.batch (gateway_id, received_at DESC);

-- Accepted readings. raw_value is never overwritten; a calibrated value will
-- be added beside it with its calibration_version.
CREATE TABLE telemetry.reading (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id            uuid        NOT NULL,
    batch_id            uuid        NOT NULL REFERENCES telemetry.batch (id),
    gateway_id          text        NOT NULL,
    device_id           text        NOT NULL,
    farm_id             text        NOT NULL,
    probe               text        NOT NULL DEFAULT '',
    sequence            bigint      NOT NULL,
    metric              text        NOT NULL,
    kind                text        NOT NULL CHECK (kind IN ('environment', 'health')),
    raw_value           numeric     NOT NULL,
    unit                text        NOT NULL,
    observed_at         timestamptz NOT NULL,
    received_at         timestamptz NOT NULL DEFAULT now(),
    calibration_version text,
    quality_flags       text[]      NOT NULL DEFAULT '{}',
    verification_status text        NOT NULL DEFAULT 'PENDING',
    schema_version      int         NOT NULL,
    CONSTRAINT reading_event_id_key UNIQUE (event_id),
    CONSTRAINT reading_device_seq_key UNIQUE (device_id, probe, metric, sequence)
);
CREATE INDEX reading_device_metric_observed_idx ON telemetry.reading (device_id, metric, observed_at DESC);
CREATE INDEX reading_farm_observed_idx ON telemetry.reading (farm_id, observed_at DESC);

-- Records refused at ingest, kept for diagnosis. Never used as readings.
CREATE TABLE telemetry.quarantine (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id    uuid        REFERENCES telemetry.batch (id),
    gateway_id  text        NOT NULL,
    device_id   text,
    event_id    text,
    reason      text        NOT NULL,
    record_json jsonb       NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quarantine_gateway_received_idx ON telemetry.quarantine (gateway_id, received_at DESC);

-- Current state per device: last data seen, freshness and battery state.
-- Ingest updates the "last_*" columns; the worker owns freshness/battery_state.
CREATE TABLE telemetry.device_state (
    device_id            text PRIMARY KEY,
    farm_id              text        NOT NULL,
    gateway_id           text        NOT NULL,
    last_observed_at     timestamptz,
    last_received_at     timestamptz,
    last_sequence        bigint,
    freshness            text        NOT NULL DEFAULT 'NO_DATA'
                         CHECK (freshness IN ('NO_DATA', 'FRESH', 'DELAYED', 'STALE', 'OFFLINE')),
    freshness_changed_at timestamptz,
    battery_mv           numeric,
    battery_pct          numeric,
    rssi_dbm             numeric,
    snr_db               numeric,
    health_observed_at   timestamptz,
    battery_state        text        NOT NULL DEFAULT 'UNKNOWN'
                         CHECK (battery_state IN ('UNKNOWN', 'OK', 'LOW')),
    updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_state_farm_idx ON telemetry.device_state (farm_id);

-- Current state per gateway, including the health block it reports.
CREATE TABLE telemetry.gateway_state (
    gateway_id            text PRIMARY KEY,
    farm_id               text        NOT NULL,
    last_batch_at         timestamptz,
    last_firmware_version text,
    health_json           jsonb,
    status                text        NOT NULL DEFAULT 'NO_DATA'
                          CHECK (status IN ('NO_DATA', 'ONLINE', 'OFFLINE')),
    status_changed_at     timestamptz,
    updated_at            timestamptz NOT NULL DEFAULT now()
);

-- Work queue shared by dash-api (enqueues) and the engine (runs).
-- Claimed with SELECT ... FOR UPDATE SKIP LOCKED; works from any language.
CREATE TABLE processing.job (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    queue           text        NOT NULL,
    job_type        text        NOT NULL,
    idempotency_key text,
    farm_id         text,
    payload_json    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    status          text        NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead')),
    attempt         int         NOT NULL DEFAULT 0,
    max_attempts    int         NOT NULL DEFAULT 5,
    run_after       timestamptz NOT NULL DEFAULT now(),
    lease_until     timestamptz,
    locked_by       text,
    last_error      text,
    correlation_id  text,
    result_json     jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT job_idempotency_key_key UNIQUE (idempotency_key)
);
CREATE INDEX job_ready_idx ON processing.job (queue, run_after) WHERE status IN ('queued', 'running');

-- Events the engine raises for dash-api (alerts, state changes).
-- dash-api sets consumed_at once it has acted on the event.
CREATE TABLE processing.outbox_event (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id       uuid        NOT NULL DEFAULT gen_random_uuid(),
    event_type     text        NOT NULL,
    event_version  int         NOT NULL DEFAULT 1,
    aggregate_type text        NOT NULL,
    aggregate_id   text        NOT NULL,
    farm_id        text,
    priority       text        NOT NULL DEFAULT 'P4',
    payload_json   jsonb       NOT NULL DEFAULT '{}'::jsonb,
    occurred_at    timestamptz NOT NULL DEFAULT now(),
    consumed_at    timestamptz,
    consumed_by    text,
    attempts       int         NOT NULL DEFAULT 0,
    last_error     text,
    CONSTRAINT outbox_event_event_id_key UNIQUE (event_id)
);
CREATE INDEX outbox_event_pending_idx ON processing.outbox_event (occurred_at) WHERE consumed_at IS NULL;

-- ── COPY of 0002_calibration_rules_media.sql ─────────────────────────────────
-- Calibration, rules/alerts, sequence gaps and media retention bookkeeping.
-- Contract: docs/HARDWARE_READINESS_BUILD.md §1.2. Do not edit once applied.

-- Calibrated value beside the raw one; raw_value is never overwritten.
-- 'not_required' = health metric (about the device, not the farm).
ALTER TABLE telemetry.reading
    ADD COLUMN calibrated_value   numeric,
    ADD COLUMN calibration_status text NOT NULL DEFAULT 'pending'
        CHECK (calibration_status IN ('pending','applied','missing','expired','not_required')),
    ADD COLUMN calibration_id     text,
    ADD COLUMN calibrated_at      timestamptz;
UPDATE telemetry.reading SET calibration_status = 'not_required' WHERE kind = 'health';
CREATE INDEX reading_calibration_pending_idx ON telemetry.reading (received_at) WHERE calibration_status = 'pending';

-- Sequence-gap counters (packet loss), refreshed every 15 minutes.
ALTER TABLE telemetry.device_state
    ADD COLUMN seq_expected_24h int,
    ADD COLUMN seq_received_24h int,
    ADD COLUMN gaps_evaluated_at timestamptz;

-- Alerts raised by the rules pass. At most one open alert per (rule family, device, probe).
CREATE TABLE processing.alert (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_id           text NOT NULL,
    rule_key          text NOT NULL,
    rule_version      int  NOT NULL,
    rule_type         text NOT NULL,
    device_id         text NOT NULL,
    farm_id           text NOT NULL,
    metric            text NOT NULL,
    probe             text NOT NULL DEFAULT '',
    priority          text NOT NULL,
    status            text NOT NULL CHECK (status IN ('open','cleared')),
    opened_at         timestamptz NOT NULL,
    cleared_at        timestamptz,
    last_evaluated_at timestamptz NOT NULL,
    input_event_ids   uuid[] NOT NULL DEFAULT '{}',
    detail_json       jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX alert_one_open_idx ON processing.alert (rule_key, device_id, probe) WHERE status = 'open';
CREATE INDEX alert_farm_idx ON processing.alert (farm_id, opened_at DESC);

-- Assets whose objects the retention pass already deleted (so it never repeats before dash-api consumes the event).
CREATE TABLE processing.retention_done (
    asset_id   text PRIMARY KEY,
    deleted_at timestamptz NOT NULL DEFAULT now(),
    keys       text[] NOT NULL DEFAULT '{}'
);
