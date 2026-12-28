# NexusAI Knowledge Hub

**Turn Enterprise Knowledge Into Intelligence.**

NexusAI Knowledge Hub is an enterprise AI knowledge intelligence platform built with React, TypeScript, Tailwind CSS, Express.js, Zod, Recharts, `node-postgres` (`pg` + `pgvector`), and the server-side `@google/genai` SDK.

## Operating Modes & Security Posture
- **Immutable Runtime Mode:** `APP_MODE` (`DEMO` or `LIVE`) is locked at server startup. Runtime mode changes via `PUT /api/settings` are always rejected with `403 RUNTIME_MODE_IMMUTABLE`, and the selector is disabled in Settings UI.
- **Fail-Closed Production Default:** `npm start` runs with `NODE_ENV=production`. When `APP_MODE` is unset in `production`, the server defaults to `LIVE` (never silently exposing simulated DEMO Admin).
- **DEMO Mode (dev default):** Uses in-memory `DemoRepository` with fictional Apex Global Technologies seed data, deterministic 64-dim hash vectors (`deterministic-demo-hash`), and a **DEMO-only** simulated identity switcher (`X-Nexus-User-Id`). Missing or unknown identities return `401` and never default to Platform Administrator.
- **LIVE Mode (fail-closed):** Strictly rejects `X-Nexus-User-Id`, provides a LIVE Bearer token sign-in gate in the UI (stored in `sessionStorage`, never `localStorage`), requires verified asymmetric OIDC/JWT authentication (`OidcJwtAuthProvider` with automatic `upsertUser` provisioning and `401` rejection for unmapped role claims), requires a healthy PostgreSQL + `pgvector` database (`PostgresRepository`), requires `GEMINI_API_KEY` (per-item `gemini-embedding-2` requests with bounded concurrency), and enforces `vector(EMBEDDING_DIMENSIONS)` alignment (default `768`).

## Key Features
- **Overview Dashboard**: Dual Knowledge Base + Document authorization-filtered KPIs, Recharts analytics (demo baselines only in DEMO mode), and recent activity.
- **Knowledge Base**: Create/update/delete knowledge bases with policy enforcement (`403 KB_POLICY_VIOLATION` / `409 KB_POLICY_CONFLICT`), audited metadata updates (`document.metadata_updated`), server-side upload validation (`allowedFileFormats`, actual UTF-8 byte size, MIME `contentType` allowlist, binary null-byte rejection, honest `.pdf`/`.docx` rejection, Thai filename preservation), 9-stage ingestion pipeline, and atomic mode-aware re-indexing.
- **AI Assistant (RAG)**: 3-pane workspace with owner-scoped conversations, grounded Markdown answers respecting `maxOutputTokens`, citations restricted strictly to retrieved authorized chunks (full UUIDs), transparent `retrievalBackend` metadata, and bilingual English/Thai prompt-injection screening.
- **Semantic Search**: Centralized hybrid, keyword (`simple` FTS in PG for Thai/multilingual safety; BM25 + `Intl.Segmenter('th')` in DEMO), and vector (`pgvector` `<=>` cosine in PG) search with model/dimension compatibility enforcement and explicit opt-in lexical fallback.
- **AI Agents**: Bounded agent orchestrator with dual KB+Document authorization on target documents, real elapsed step timings, atomic approval state machine (`Pending → Running → Waiting for approval → Completed / Cancelled`), separation of duties (`403 SELF_APPROVAL_FORBIDDEN`), duplicate-approval protection (`409 APPROVAL_ALREADY_DECIDED`), and cancel/terminal transition guards.
- **Model Evaluation, Observability, Governance, Audit Logs & Settings**: Authorization-scoped evaluation runs (invoking the selected model when Gemini is available, filtering out unauthorized document titles/previews), configurable `limit` + truncation metadata on traces/audit logs (up to 2,000), role-restricted access (`Platform Administrator`, `Security Auditor`, `AI Operator`), and global settings writes restricted to `Platform Administrator`.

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
- `APP_MODE`: `LIVE` by default when `NODE_ENV=production`, `DEMO` in development/test (immutable at runtime).
- `TRUST_PROXY`: Express `trust proxy` setting for accurate rate-limiting IP behind reverse proxies (defaults to `1` in `production`, `false` otherwise).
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
