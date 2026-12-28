# NexusAI Knowledge Hub

**Turn Enterprise Knowledge Into Intelligence.**

NexusAI Knowledge Hub is an enterprise AI knowledge intelligence platform built with React, TypeScript, Tailwind CSS, Express.js, Zod, Recharts, `node-postgres` (`pg` + `pgvector`), and the server-side `@google/genai` SDK.

## Operating Modes & Security Posture
- **Immutable Runtime Mode:** `APP_MODE` (`DEMO` or `LIVE`) is locked at server startup. Runtime mode changes via `PUT /api/settings` are always rejected with `403 RUNTIME_MODE_IMMUTABLE`, and the selector is disabled in Settings UI.
- **DEMO Mode (default):** Uses in-memory `DemoRepository` with fictional Apex Global Technologies seed data, deterministic 64-dim hash vectors (`deterministic-demo-hash`), and a **DEMO-only** simulated identity switcher (`X-Nexus-User-Id`). Missing or unknown identities return `401` and never default to Platform Administrator.
- **LIVE Mode (fail-closed):** Strictly rejects `X-Nexus-User-Id`, requires verified asymmetric OIDC/JWT authentication (`OidcJwtAuthProvider`), requires a healthy PostgreSQL + `pgvector` database (`PostgresRepository` — never falls back to in-memory or returns empty arrays on DB errors), requires `GEMINI_API_KEY`, and enforces `vector(EMBEDDING_DIMENSIONS)` alignment (default `768`) with `gemini-embedding-2`.

## Key Features
- **Overview Dashboard**: Dual Knowledge Base + Document authorization-filtered KPIs, Recharts analytics (demo baselines only in DEMO mode), and recent activity.
- **Knowledge Base**: Create/update/delete knowledge bases with policy enforcement (`403 KB_POLICY_VIOLATION` on out-of-policy uploads; `409 KB_POLICY_CONFLICT` when downgrading a KB below existing child docs), server-side upload validation (actual UTF-8 byte size, MIME `contentType` allowlist, binary null-byte rejection, honest `.pdf`/`.docx` rejection), 9-stage ingestion pipeline, and atomic mode-aware re-indexing.
- **AI Assistant (RAG)**: 3-pane workspace with owner-scoped conversations, grounded Markdown answers, citations restricted strictly to retrieved authorized chunks, transparent `retrievalBackend` trace metadata, and prompt-injection screening.
- **Semantic Search**: Centralized hybrid, keyword (`ts_rank_cd`/`plainto_tsquery` in PG; BM25 in DEMO), and vector (`pgvector` `<=>` cosine in PG) search with model/dimension compatibility enforcement and explicit opt-in lexical fallback.
- **AI Agents**: Bounded agent orchestrator with dual KB+Document authorization on target documents, atomic approval state machine (`Pending → Running → Waiting for approval → Completed / Cancelled`), duplicate-approval protection (`409 APPROVAL_ALREADY_DECIDED`), and cancel/terminal transition guards.
- **Model Evaluation, Observability, Governance, Audit Logs & Settings**: Role-restricted access (`Platform Administrator`, `Security Auditor`, `AI Operator`), sanitized traces/logs without raw prompts or documents, and global settings writes restricted to `Platform Administrator`.

## Quick Start
```bash
npm install
npm test          # Run unit, mocked PostgreSQL/pgvector, and real HTTP API integration tests
npm run lint      # TypeScript type-check
npm run build     # Build Vite frontend + bundled Express server
npm run dev       # Start dev server on http://localhost:3000
```

### Live PostgreSQL + pgvector Setup
1. Provision PostgreSQL 15+ with the `pgvector` extension enabled.
2. Apply the canonical fresh-database migration:
   ```bash
   psql "$DATABASE_URL" -f database/migrations/002_full_enterprise_schema.sql
   ```
   See [`database/migrations/README.md`](database/migrations/README.md) for ordering, embedding dimension alignment, and rollback instructions.
3. Run live database verification (skipped automatically if `TEST_DATABASE_URL` is unset):
   ```bash
   TEST_DATABASE_URL="postgres://..." npm test
   ```

## Environment Variables
Copy `.env.example` to `.env` for local runs. Never commit secrets.
- `GEMINI_API_KEY`: Server-side key for live Gemini calls (never exposed to browser).
- `APP_MODE`: `DEMO` (default) or `LIVE` (immutable at runtime).
- `ENABLE_DEMO_IDENTITY`: Enables DEMO-only `X-Nexus-User-Id` switcher in `DEMO` mode (rejected in `LIVE` mode).
- `ALLOW_LEXICAL_FALLBACK_IN_LIVE`: Permits explicit opt-in lexical fallback when LIVE embeddings are unavailable (default `false`).
- `LIVE_FAIL_CLOSED_STARTUP`: Refuses server boot in `LIVE` mode if requirements are missing (default `true`).
- `DATABASE_URL`: PostgreSQL + `pgvector` connection string (verified via `SELECT 1`, `pg_extension`, tables, migration version, and `vector(N)` dimension).
- `EMBEDDING_DIMENSIONS`: Fixed vector dimension matching `document_chunks.embedding` and Gemini `outputDimensionality` (default `768`).
- `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`, `OIDC_ROLE_CLAIM`, `OIDC_ROLE_MAPPINGS_JSON`: OIDC / Microsoft Entra ID JWT verification settings for `LIVE` mode.
- `TEST_DATABASE_URL`: Optional real PostgreSQL + `pgvector` database for live integration testing.
- `ALLOWED_ORIGINS`: Optional comma-separated CORS origin allowlist.

## Production Verification Status
Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the honest **Implemented vs Mocked vs Pending Live Verification** matrix and remaining production blockers (this build environment does not include a running PostgreSQL server or live enterprise IdP tenant).
