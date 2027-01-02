# NexusAI Knowledge Hub

**Turn Enterprise Knowledge Into Intelligence.**

NexusAI Knowledge Hub is an enterprise AI knowledge intelligence platform built with React, TypeScript, Tailwind CSS, Express.js, Zod, Recharts, `node-postgres` (`pg` + `pgvector` + `pg_trgm`), MuPDF + `mammoth` inside isolated `worker_threads`, and the server-side `@google/genai` SDK.

## Operating Modes & Security Posture
- **Immutable Runtime Mode:** `APP_MODE` (`DEMO` or `LIVE`) is locked at server startup. Runtime mode changes via `PUT /api/settings` fail with `403 RUNTIME_MODE_IMMUTABLE`.
- **Fail-Closed Production Default:** `npm start` runs with `NODE_ENV=production` and defaults `APP_MODE` to `LIVE`.
- **DEMO Mode (dev default):** Uses in-memory `DemoRepository` with fictional Apex Global Technologies seed data, deterministic 64-dim hash vectors, and the simulated identity switcher (`X-Nexus-User-Id`).
- **LIVE Mode (fail-closed):** Rejects simulated identity headers, enforces verified OIDC/JWT auth (`OidcJwtAuthProvider` + strict ID token `aud`/`azp`/`iat` validation + encrypted PostgreSQL `oidc_sessions` + distributed single-use `oauth_pending_states`), requires `OIDC_SESSION_SECRET` (32+ chars) and fixed trusted HTTPS `APP_URL` in production when SSO is active, bypasses rate limiting only on `/api/health/live` (protecting `/api/health/ready` under `preauth_ip`), verifies PostgreSQL readiness (`SELECT 1`, `vector` + `pg_trgm`, 17 tables, required indexes, migrations `004`/`005` enforced by `REQUIRED_SCHEMA_VERSIONS`, matching `vector(N)` — migration `006` adds optional pagination/authorization indexes), and enforces explicit Gemini model allowlists (`UNSUPPORTED_MODEL` 400 on mismatch).

## Key Features
- **Authorization-Filtered Overview & Evaluation:** Enforces dual Knowledge Base + Document RBAC consistently across `/api/dashboard/overview` and `/api/evaluations`, using `listDocumentAuthSummaries()` (no `raw_text` fetch) for non-privileged evaluation authorization.
- **Knowledge Base & Worker-Isolated Parsing:** Supports TXT/MD/JSON/CSV plus server-side PDF (MuPDF preserving 1-based page numbers and validating Thai Unicode / rejecting control/PUA corruption) and DOCX (`mammoth` after pre-ZIP Central Directory + inflate budget inspection and traversal checks) executed in bounded `worker_threads`. Scanned/image-only PDFs without text streams are rejected cleanly (no OCR).
- **AI Assistant with Evidence Reauthorization:** Reauthorizes every retrieved citation against current KB + Document permissions on conversation lists, message details, server exports, follow-up prompts, and query rewriting; excludes revoked/deleted evidence from prompts and displays `[Redacted: ...]`.
- **Semantic Search:** Hybrid pgvector `<=>` + `pg_trgm` Thai segmentation + English FTS in PostgreSQL, and BM25 + `Intl.Segmenter('th')` in DEMO mode.
- **Bounded Agent Lifecycle:** Persists `Pending` -> `Running` -> step snapshots -> `Waiting for approval` / `Completed` / `Cancelled` / `Failed`, propagates `AbortController` into retrieval & Gemini, caps concurrency (`429`) & `maxSteps`, records sanitized `failureReason`, keeps all undecided approvals alongside the latest 100 decided records in `listPendingAgentApprovals`, provides debounced target-document search with `Load more` pagination in `AgentsPage`, and preserves atomic separation-of-duties approval transitions.

## Quick Start
```bash
npm install
npm run test:unit     # Core unit, mocked PG, and HTTP integration tests
npm test              # Includes conditional live PG and live Redis tests
npm run test:e2e      # Browser E2E suite across all 10 routes (requires playwright package)
npm run test:pg-live  # Live PostgreSQL + pgvector + pg_trgm suite (requires TEST_DATABASE_URL)
npm run test:redis-live # Live Redis RESP2/TLS suite (requires TEST_REDIS_URL)
npm run lint          # TypeScript check
npm run build         # Build Vite frontend + server.js bundle
npm run dev           # Start dev server on http://localhost:3000
```

### Live PostgreSQL + pgvector Setup
1. Provision PostgreSQL 16+ with `pgvector` and `pg_trgm`.
2. Apply ordered migrations `002` through `006` (see [`database/migrations/README.md`](database/migrations/README.md)):
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/003_thai_pg_trgm_and_english_fts.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/004_oidc_sessions_and_retention.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/006_auth_pagination_indexes.sql
   ```
3. Run live PG verification (`REQUIRE_LIVE_PG_TESTS=true` fails if skipped):
   ```bash
   TEST_DATABASE_URL="postgres://..." REQUIRE_LIVE_PG_TESTS=true npm run test:pg-live
   ```

## Documentation
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): System diagram, honest Verification Matrix, JWKS rotation, and external blockers.
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md): Multi-stage Docker build, production env vars, health probes, and graceful shutdown.
- [`database/migrations/README.md`](database/migrations/README.md): Ordered schema migrations `002`–`006` and rollback instructions.

