# Database Migrations — NexusAI Knowledge Hub

## Ordering

1. `001_init_pgvector.sql` — Original minimal reference blueprint (kept for history; superseded by `002` for new databases).
2. `002_full_enterprise_schema.sql` — Complete idempotent enterprise schema (15 core tables including `users`, `knowledge_bases`, `documents`, `document_chunks` with `vector(768)` + HNSW + GIN `tsvector`, `conversations`, `messages`, `citations`, `agent_executions`, `evaluation_datasets`, `evaluation_runs`, `governance_findings`, `ai_traces`, `audit_events`, `application_settings`, and `schema_migrations`).
3. `003_thai_pg_trgm_and_english_fts.sql` — Idempotent upgrade enabling `pg_trgm`, adding `idx_chunks_trgm_gin` for Thai/multilingual substring search, and indexing `document_chunks.tsv` on `'english'`.
4. `004_oidc_sessions_and_retention.sql` — Adds `oidc_sessions` (encrypted OIDC access tokens keyed by HMAC-SHA256 session ID digest) and separates `audit_retention_days` vs `chat_retention_days` in `application_settings`.
5. `005_oauth_pending_states_and_agent_lifecycle.sql` — Adds `oauth_pending_states` (distributed single-use PKCE state/nonce store with TTL) and `agent_executions.failure_reason`.
6. `006_auth_pagination_indexes.sql` — Adds authorization and pagination performance indexes.

For a fresh PostgreSQL 16 + `pgvector` database, apply **`002` -> `003` -> `004` -> `005` -> `006`** in order (do **not** run legacy `001` first). Readiness checks require migrations `004` and `005`, extensions `vector` and `pg_trgm`, all 17 tables, and all required indexes (migration `006` indexes are optional performance enhancements and not strictly required for startup).

## Running Migrations

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/003_thai_pg_trgm_and_english_fts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/004_oidc_sessions_and_retention.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/006_auth_pagination_indexes.sql
```

Or run programmatically via `runEnterpriseMigrations(pool)` in `server/services/migrations.ts`, which applies `002`–`006` atomically inside a single transaction.

### Manual Concurrency Indexing for Large Production Tables
If `006_auth_pagination_indexes.sql` needs to be applied concurrently without locking writes on large production tables, execute each index creation statement manually outside a transaction block:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_live_updated ON documents (is_demo_data, updated_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_kb_dept_class_status ON documents (knowledge_base_id, department, classification, processing_status) WHERE is_demo_data = FALSE;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversations_live_updated ON conversations (is_demo_data, updated_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_runs_live_started ON agent_executions (is_demo_data, started_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_runs_pending_approval ON agent_executions (started_at DESC, id DESC) WHERE is_demo_data = FALSE AND pending_approval IS NOT NULL;
INSERT INTO schema_migrations (version, name) VALUES ('006', '006_auth_pagination_indexes') ON CONFLICT (version) DO NOTHING;
```

## Embedding Dimension Alignment

- Default dimension is **`768`** (`EMBEDDING_DIMENSIONS=768`), matching `gemini-embedding-2` with `outputDimensionality: 768`.
- Health checks report `degraded` if `format_type` for `document_chunks.embedding` is `null` or does not equal `vector(EMBEDDING_DIMENSIONS)`.
- Changing dimensions requires a schema migration altering `vector(<N>)`, rebuilding `idx_chunks_embedding_hnsw`, and re-indexing all `LIVE` documents.

## Rollback Strategy

1. Take a snapshot before rolling back: `pg_dump --format=custom "$DATABASE_URL" > backup.dump`.
2. Individual down scripts in reverse order:
   - `005_oauth_pending_states_and_agent_lifecycle.down.sql`
   - `004_oidc_sessions_and_retention.down.sql`
   - `003_thai_pg_trgm_and_english_fts.down.sql`
   - `002_full_enterprise_schema.down.sql` (destructive: drops all enterprise tables in reverse FK order).
