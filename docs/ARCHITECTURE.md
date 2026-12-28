# NexusAI Knowledge Hub — Architecture & Readiness

## System Overview

```mermaid
flowchart LR
  UI[React + TypeScript + Vite SPA] -->|REST JSON| API[Express App Factory: server/app.ts]
  API --> AUTH[Auth Middleware: DEMO Identity vs OIDC/Entra ID RS*/ES* JWKS]
  AUTH --> AUTHZ[Dual KB + Document Authorization & RBAC: server/core/security.ts]
  AUTHZ --> RET[CentralizedRetrievalService]
  RET --> REPO[(KnowledgeRepository: DemoRepository / PostgresRepository)]
  REPO --> PG[(PostgreSQL + pgvector HNSW + FTS GIN)]
  AUTHZ --> ING[Strict Upload Validation & Atomic Ingestion Pipeline]
  ING --> REPO
  AUTHZ --> AG[Bounded AI Agent Orchestrator + Atomic Approval State Machine]
  AG --> RET
  RET --> GEM[Server-Side @google/genai Client]
  API --> OBS[Sanitized Traces & Audit Log]
```

## Implemented vs Mocked vs Pending Live Verification

| Capability | Status | Verification Scope & Limitations |
| --- | --- | --- |
| 10-page Dark Enterprise UI & `HashRouter` | **Implemented** | Existing UI preserved; Settings Application Mode selector locked (`disabled`) with immutable runtime notice |
| Immutable Runtime Mode (`DEMO` / `LIVE`) | **Implemented & Tested** | `Object.freeze` config; `PUT /api/settings` rejects mode changes with `403 RUNTIME_MODE_IMMUTABLE` |
| Express REST API + Zod validation + Rate limit | **Implemented & Tested** | Verified via real HTTP tests in `server/tests/integration.test.ts` |
| Dual KB + Document Authorization & RBAC | **Implemented & Tested** | Enforced in both API routes and PostgreSQL SQL (`c.*` AND `kb.*`), preventing policy bypass and count leakage |
| Configurable OIDC / Microsoft Entra ID `AuthProvider` | **Implemented (Locally Verified with Ephemeral RSA Key)** | `OidcJwtAuthProvider` verifies RS*/ES* JWKS signatures, `iss`, `aud`, `exp`, `nbf`, `sub`, rejects `alg: none`/`HS*`, maps trusted server-side roles (default `Department User`). **Pending live IdP tenant test.** |
| `PostgresRepository` (`node-postgres` + `pgvector`) | **Implemented (Mocked Driver Tested)** | Full async CRUD for 15 tables, parameterized SQL, explicit transactions, `is_demo_data = FALSE` isolation, real `<=>` cosine + `ts_rank_cd`/`plainto_tsquery` hybrid SQL, HNSW index, conditional atomic approvals. **No live PostgreSQL server in this build container — pending live DB test via `TEST_DATABASE_URL`.** |
| Database Migrations (`002_full_enterprise_schema.sql`) | **Implemented (Mocked Runner Tested)** | Canonical fresh-DB schema with `TEXT` PKs, `vector(768)`, HNSW cosine index, GIN `tsv`, rollback `.down.sql`, and `schema_migrations` tracking |
| Honest DB Readiness Checks | **Implemented & Tested** | Executes `SELECT 1`, checks `pg_extension` (`vector`), required tables, migration `002`, and `vector(N)` dimension compatibility |
| Agent Approval State Machine | **Implemented & Tested** | Atomic conditional `UPDATE` prevents duplicate approvals (`409 APPROVAL_ALREADY_DECIDED`), post-cancel approvals, and terminal cancellations |
| Strict Server-Side Upload Validation | **Implemented & Tested** | Measures real UTF-8 `Buffer.byteLength`, enforces MIME `contentType` allowlist, rejects null bytes, and rejects binary `.pdf`/`.docx` |
| Centralized RAG Retrieval & Model Compatibility | **Implemented & Tested** | Shared across Assistant, Search, Agents, and Evaluation; enforces `embedding_model` + `embedding_dimensions`; reports honest `retrievalBackend` (`postgres-pgvector-hybrid`, `postgres-pgvector-cosine`, `postgres-fts-lexical`, `in-memory-demo`, etc.) |
| Binary `.pdf` / `.docx` Extraction | **Not Implemented** | Honestly rejected with `Failed` status and explanation |
| Backup, Retention & Compliance Certification | **Operational / Advisory Only** | Requires customer-managed PG backups/PITR, retention policies, SIEM export, and formal compliance audits |

## PostgreSQL + pgvector Setup & Dimension Alignment
1. Apply `database/migrations/002_full_enterprise_schema.sql` to a PostgreSQL 15+ database with `pgvector` installed. (Do **not** run legacy `001_init_pgvector.sql` on a fresh database — `002` supersedes it using `TEXT` primary keys compatible with app IDs.)
2. Keep `EMBEDDING_DIMENSIONS` (default `768`) strictly equal to the `embedding vector(N)` column definition and the Gemini `outputDimensionality` parameter. Health checks mark the database `degraded` if the column dimension does not match `EMBEDDING_DIMENSIONS`.
3. `PostgresRepository` enforces `is_demo_data = FALSE` on every query so DEMO data can never leak into LIVE reads, counts, or vector search results.

## OIDC / Microsoft Entra ID Configuration
Configure these server-side environment variables in `LIVE` mode:
- `OIDC_ISSUER` (exact issuer URL)
- `OIDC_AUDIENCE` (expected API audience / App ID URI)
- `OIDC_JWKS_URI` (HTTPS JWKS discovery endpoint)
- `OIDC_ROLE_CLAIM` (claim key, default `roles`)
- `OIDC_ROLE_MAPPINGS_JSON` (JSON array mapping trusted claim values to `UserRole`, `maxClassification`, and optional `allowedDepartments`)

Unmapped or unknown role claims are rejected with HTTP `401` (fail closed — no default role/department access is granted). Verified users are automatically provisioned/updated via `repository.upsertUser` so foreign keys succeed on first login. Any signature, algorithm (`alg: none`, `HS*`), issuer, audience, expiration, or `nbf` error fails closed (`401`).

## Operational Considerations (Backups, Retention, Recovery)
- **PostgreSQL Backups:** Enable automated daily snapshots and Point-in-Time Recovery (PITR) on managed PostgreSQL (e.g., Cloud SQL / RDS / Azure Database for PostgreSQL).
- **Retention:** Define retention schedules for `audit_events`, `ai_traces`, and `conversations` before production go-live. Export `audit_events` to an immutable SIEM / log sink if regulatory retention applies.
- **No Silent Fallback:** In `LIVE` mode, database outages return HTTP `503 DATABASE_UNAVAILABLE` / `DATABASE_ERROR`, and missing Gemini embeddings return `503`/`502` unless explicit lexical fallback is enabled by both server config and caller request.
- **Multilingual / Thai Support:** Uses `Intl.Segmenter('th', { granularity: 'word' })` in `tokenize()`, preserves Unicode filenames in `sanitizeFileName()`, includes Thai prompt-injection rules, and configures PostgreSQL FTS with `'simple'` instead of `'english'`.

## Remaining Production Blockers & Optional Refactors
Before declaring production readiness in a target environment, complete the following external checks:
1. Run `database/migrations/002_full_enterprise_schema.sql` and `TEST_DATABASE_URL=... npm test` against a real PostgreSQL + `pgvector` server to validate live SQL, HNSW indexing, `'simple'` FTS ranking, transaction rollback, and concurrent duplicate-approval/self-approval locking.
2. Validate `OidcJwtAuthProvider` + LIVE Bearer sign-in UI against a real Microsoft Entra ID / OIDC tenant (token issuance, key rotation via JWKS, claim mapping, and DB user upsert).
3. Verify live `GEMINI_API_KEY` calls with per-item `gemini-embedding-2` (`outputDimensionality=768`) and `gemini-helium` in the target deployment region.
4. Implement binary `.pdf`/`.docx` parsing if required for user uploads.
5. Configure automated backups, log retention, TLS termination, `TRUST_PROXY`, CORS allowlist (`ALLOWED_ORIGINS`), and external SIEM/APM export.
6. Optional non-blocking improvements: multi-turn chat history context, SQL-level pagination (replacing full-table reads for large corpora), Vite route-level code-splitting, and modularizing `server/app.ts`.
