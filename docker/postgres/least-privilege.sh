#!/bin/sh
set -eu

PSQL="psql -v ON_ERROR_STOP=1 --username \"$POSTGRES_USER\" --dbname \"$POSTGRES_DB\""

create_role() {
  role="$1"
  password="$2"
  if [ -z "$password" ]; then
    echo "Skipping role $role: password not configured"
    return
  fi
  escaped_password=$(printf "%s" "$password" | sed "s/'/''/g")
  sh -c "$PSQL <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$role') THEN
    CREATE ROLE \"$role\" LOGIN PASSWORD '$escaped_password';
  ELSE
    ALTER ROLE \"$role\" LOGIN PASSWORD '$escaped_password';
  END IF;
END \$\$;
GRANT CONNECT ON DATABASE \"$POSTGRES_DB\" TO \"$role\";
GRANT USAGE ON SCHEMA public, telemetry, processing TO \"$role\";
SQL"
}

create_role "${ENGINE_INGEST_DB_ROLE:-pwallet_ingest}" "${ENGINE_INGEST_DB_PASSWORD:-}"
create_role "${ENGINE_WORKER_DB_ROLE:-pwallet_worker}" "${ENGINE_WORKER_DB_PASSWORD:-}"

# Service-specific grants are intentionally narrow. Dash-api remains the owner
# of public and Prisma migrations; engine services receive only engine schemas.
if [ -n "${ENGINE_INGEST_DB_PASSWORD:-}" ]; then
  sh -c "$PSQL <<SQL
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA telemetry, processing TO ${ENGINE_INGEST_DB_ROLE:-pwallet_ingest};
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA telemetry, processing TO ${ENGINE_INGEST_DB_ROLE:-pwallet_ingest};
GRANT SELECT ON TABLE public.\"iot_gateway\", public.\"iot_device\", public.\"Farm\" TO ${ENGINE_INGEST_DB_ROLE:-pwallet_ingest};
SQL"
fi
if [ -n "${ENGINE_WORKER_DB_PASSWORD:-}" ]; then
  sh -c "$PSQL <<SQL
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA telemetry, processing TO ${ENGINE_WORKER_DB_ROLE:-pwallet_worker};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA telemetry, processing TO ${ENGINE_WORKER_DB_ROLE:-pwallet_worker};
GRANT SELECT ON TABLE public.\"iot_gateway\", public.\"iot_device\", public.\"Farm\", public.\"iot_calibration\", public.\"iot_alert_rule\", public.\"media_asset\", public.\"media_derivative\" TO ${ENGINE_WORKER_DB_ROLE:-pwallet_worker};
SQL"
fi
