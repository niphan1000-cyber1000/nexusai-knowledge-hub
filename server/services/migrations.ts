/**
 * PostgreSQL migration runner and schema verification helpers.
 * Uses parameterized queries and explicit transactions.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface PoolClientLike {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
  release(): void;
}

export interface PoolLike {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
}

export const REQUIRED_SCHEMA_TABLES = [
  'schema_migrations',
  'users',
  'knowledge_bases',
  'documents',
  'document_chunks',
  'conversations',
  'messages',
  'citations',
  'agent_executions',
  'evaluation_datasets',
  'evaluation_runs',
  'governance_findings',
  'ai_traces',
  'audit_events',
  'application_settings',
  'oidc_sessions',
] as const;

export const CURRENT_SCHEMA_VERSION = '004';

export const MIGRATION_FILES = [
  {
    version: '002',
    name: '002_full_enterprise_schema',
    file: '002_full_enterprise_schema.sql',
  },
  {
    version: '003',
    name: '003_thai_pg_trgm_and_english_fts',
    file: '003_thai_pg_trgm_and_english_fts.sql',
  },
  {
    version: '004',
    name: '004_oidc_sessions_and_retention',
    file: '004_oidc_sessions_and_retention.sql',
  },
] as const;

export async function runEnterpriseMigrations(
  pool: PoolLike,
  migrationPath?: string,
): Promise<{ applied: boolean; version: string; versionsApplied: string[] }> {
  const migrationsToRun = migrationPath
    ? [
        {
          version: CURRENT_SCHEMA_VERSION,
          name: path.basename(migrationPath, '.sql'),
          fullPath: migrationPath,
        },
      ]
    : MIGRATION_FILES.map((m) => ({
        version: m.version,
        name: m.name,
        fullPath: path.resolve(process.cwd(), 'database/migrations', m.file),
      }));

  const sqlEntries = await Promise.all(
    migrationsToRun.map(async (m) => ({
      ...m,
      sql: await fs.readFile(m.fullPath, 'utf8'),
    })),
  );

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const entry of sqlEntries) {
      await client.query(entry.sql);
      await client.query(
        'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [entry.version, entry.name],
      );
    }
    await client.query('COMMIT');
    return {
      applied: true,
      version: CURRENT_SCHEMA_VERSION,
      versionsApplied: sqlEntries.map((e) => e.version),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface SchemaVerificationResult {
  pgvectorInstalled: boolean;
  pgvectorVersion: string | null;
  pgtrgmInstalled: boolean;
  pgtrgmVersion: string | null;
  missingTables: string[];
  embeddingColumnDimension: number | null;
  migrationVersionPresent: boolean;
}

export async function verifyDatabaseSchema(pool: PoolLike): Promise<SchemaVerificationResult> {
  const extRes = await pool.query<{ extname?: string; extversion: string }>(
    `SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm')`,
  );
  const vectorRow = extRes.rows.find((r) => !r.extname || r.extname === 'vector');
  const trgmRow = extRes.rows.find((r) => r.extname === 'pg_trgm');
  const pgvectorInstalled = Boolean(vectorRow);
  const pgvectorVersion = vectorRow?.extversion ?? null;
  const pgtrgmInstalled = Boolean(trgmRow);
  const pgtrgmVersion = trgmRow?.extversion ?? null;

  const tablesRes = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [REQUIRED_SCHEMA_TABLES as unknown as string[]],
  );
  const foundSet = new Set(tablesRes.rows.map((r) => r.table_name));
  const missingTables = REQUIRED_SCHEMA_TABLES.filter((t) => !foundSet.has(t));

  let migrationVersionPresent = false;
  if (foundSet.has('schema_migrations')) {
    const migRes = await pool.query<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = $1 LIMIT 1`,
      [CURRENT_SCHEMA_VERSION],
    );
    migrationVersionPresent = migRes.rows.length > 0;
  }

  let embeddingColumnDimension: number | null = null;
  if (foundSet.has('document_chunks') && pgvectorInstalled) {
    const dimRes = await pool.query<{ formatted: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS formatted
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'document_chunks'
          AND a.attname = 'embedding'
          AND NOT a.attisdropped
        LIMIT 1`,
    );
    const fmt = dimRes.rows[0]?.formatted ?? '';
    const match = /^vector\((\d+)\)$/.exec(fmt);
    if (match) {
      embeddingColumnDimension = Number(match[1]);
    }
  }

  return {
    pgvectorInstalled,
    pgvectorVersion,
    pgtrgmInstalled,
    pgtrgmVersion,
    missingTables,
    embeddingColumnDimension,
    migrationVersionPresent,
  };
}
