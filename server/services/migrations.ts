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
] as const;

export const CURRENT_SCHEMA_VERSION = '002';

export async function runEnterpriseMigrations(
  pool: PoolLike,
  migrationPath = path.resolve(process.cwd(), 'database/migrations/002_full_enterprise_schema.sql'),
): Promise<{ applied: boolean; version: string }> {
  const sql = await fs.readFile(migrationPath, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query(
      'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
      [CURRENT_SCHEMA_VERSION, '002_full_enterprise_schema'],
    );
    await client.query('COMMIT');
    return { applied: true, version: CURRENT_SCHEMA_VERSION };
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
  missingTables: string[];
  embeddingColumnDimension: number | null;
  migrationVersionPresent: boolean;
}

export async function verifyDatabaseSchema(pool: PoolLike): Promise<SchemaVerificationResult> {
  const extRes = await pool.query<{ extversion: string }>(
    `SELECT extversion FROM pg_extension WHERE extname = 'vector' LIMIT 1`,
  );
  const pgvectorInstalled = extRes.rows.length > 0;
  const pgvectorVersion = extRes.rows[0]?.extversion ?? null;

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
    missingTables,
    embeddingColumnDimension,
    migrationVersionPresent,
  };
}
