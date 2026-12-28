# Database Migrations — NexusAI Knowledge Hub

## Ordering
1. `001_init_pgvector.sql` — Original minimal reference blueprint (kept for history; superseded by `002` for new databases).
2. `002_full_enterprise_schema.sql` — Complete idempotent enterprise schema (15 tables including `users`, `knowledge_bases`, `documents`, `document_chunks` with `vector(768)` + HNSW + GIN `tsvector`, `conversations`, `messages`, `citations`, `agent_executions`, `evaluation_datasets`, `evaluation_runs`, `governance_findings`, `ai_traces`, `audit_events`, `application_settings`, and `schema_migrations`).

For a fresh PostgreSQL + `pgvector` database, apply **`002_full_enterprise_schema.sql`** directly (do **not** run `001` first, because `001` uses `UUID` keys while `002` uses `TEXT` keys compatible with both UUIDs and application-prefixed IDs).

## Running Migrations
```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
```
Or programmatically via `runEnterpriseMigrations(pool)` in `server/services/migrations.ts`.

## Embedding Dimension Alignment
- Default dimension is **`768`** (`EMBEDDING_DIMENSIONS=768`), matching `gemini-embedding-2` with `outputDimensionality: 768`.
- If you change `EMBEDDING_DIMENSIONS` (e.g., to `1536` or `3072`), you must update:
  1. `embedding vector(<N>)` and `CHECK (embedding_dimensions = <N>)` in a new migration.
  2. Rebuild `idx_chunks_embedding_hnsw`.
  3. Re-index all documents in LIVE mode.

## Rollback Strategy
1. Take a snapshot / backup: `pg_dump --format=custom "$DATABASE_URL" > backup.dump`.
2. Execute `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.down.sql`.
3. Note that `down.sql` is destructive and drops all tables in reverse foreign-key order. For zero-downtime production rollbacks, prefer additive expand-and-contract migrations instead of dropping tables.
