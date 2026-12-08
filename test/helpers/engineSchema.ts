import fs from 'fs';
import path from 'path';
import { prisma } from '../../src/lib/prisma';

const MARKER_0002 = '-- ── COPY of 0002_calibration_rules_media.sql';

async function runSql(sql: string) {
  // Strip comments, then run statement by statement (Prisma runs one per call).
  const statements = sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of statements) await prisma.$executeRawUnsafe(s);
}

/**
 * Create the engine's telemetry/processing tables in the test database from
 * test/fixtures/engine_schema.sql (copies of the engine migrations). When the
 * 0001 tables already exist but 0002 is missing, only 0002 is applied.
 */
export async function ensureEngineSchema() {
  const [{ telemetry, alert }] = await prisma.$queryRawUnsafe<{ telemetry: boolean; alert: boolean }[]>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'telemetry') AS telemetry,
            to_regclass('processing.alert') IS NOT NULL AS alert`
  );
  if (telemetry && alert) return;
  const sql = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'engine_schema.sql'), 'utf8');
  const i = sql.indexOf(MARKER_0002);
  if (i < 0) throw new Error('engine_schema.sql has no 0002 section');
  await runSql(telemetry ? sql.slice(i) : sql);
}
