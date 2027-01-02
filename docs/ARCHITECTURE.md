# NexusAI Knowledge Hub — Architecture & Verification Matrix

## System Overview

```mermaid
flowchart LR
  UI[React + TypeScript + Vite SPA] -->|REST JSON / SSE| API[Express App Factory: server/app.ts]
  API --> AUTH[Auth Middleware: DEMO Identity vs OIDC/Entra ID RS*/ES* JWKS + PostgreSQL Sessions]
  AUTH --> AUTHZ[Dual KB + Document Authorization & Per-Message Evidence Reauthorization]
  AUTHZ --> RET[CentralizedRetrievalService]
  RET --> REPO[(KnowledgeRepository: DemoRepository / PostgresRepository)]
  REPO --> PG[(PostgreSQL + pgvector HNSW + pg_trgm + FTS GIN)]
  AUTHZ --> ING[Upload Security + worker_threads MuPDF/mammoth Extractor]
  ING --> REPO
  AUTHZ --> AG[Bounded Agent Lifecycle Coordinator + AbortController + Atomic Approvals]
  AG --> RET
  RET --> GEM[Server-Side @google/genai SDK + Explicit Model Allowlist & Usage Accounting]
  API --> OBS[Sanitized Traces, Governance Findings & Audit Log]
```

## Verification Matrix (Implemented / Simulated / Mock-Tested / Live-Verified / Unsupported / Blockers)

| Capability | Classification | Evidence & Exact Verification Scope |
| --- | --- | --- |
| 10-page Dark Enterprise UI & `HashRouter` | **Implemented & Browser-Tested** | Preserved existing UI; Settings runtime mode toggle locked (`disabled`); `AgentsPage` uses debounced `/api/documents?q=` search with `Load more`. `server/tests/e2e/app.e2e.mjs` covers all 10 routes with Google Fonts stubbed (requires `playwright` npm package; run via CI `browser-e2e`). |
| Immutable Runtime Mode (`DEMO` / `LIVE`) | **Implemented & Unit/HTTP-Tested** | `Object.freeze` server config; `PUT /api/settings` rejects mode mutation with `403 RUNTIME_MODE_IMMUTABLE`. |
| Dual KB + Document Authorization & History Reauthorization | **Implemented & Unit/HTTP-Tested** | Reauthorizes retrieved evidence citations against current KB + Document permissions before conversation list, message detail, export, prompt formatting, and follow-up rewriting (`[Redacted: ...]`). Overview and non-privileged evaluation auth use `listDocumentAuthSummaries()` (omitting `raw_text`). Tested across all 7 revocation/escalation/deletion regressions. |
| Agent Execution Lifecycle (`Pending` -> `Running` -> `Waiting`/`Completed`/`Cancelled`/`Failed`) | **Implemented & Unit/HTTP-Tested** | Persists `Pending`, transitions to `Running` before retrieval/LLM calls, saves incremental steps, enforces `maxSteps` and concurrency limits (`429`), propagates `AbortController` across retrieval & Gemini, blocks `Cancelled` -> `Completed`, persists sanitized `failureReason`, and returns all undecided approvals plus only the latest 100 decided rows from `listPendingAgentApprovals`. |
| OIDC / Entra ID JWT Verification & Distributed State | **Implemented & Mock/Restart-Tested** | Verifies RS*/ES* JWKS signatures, `iss`, `aud`, `exp`, `nbf`, `sub`, PKCE + `nonce`, fixed trusted HTTPS `APP_URL` in production `LIVE` SSO, `OIDC_SESSION_SECRET` >= 32 chars, encrypted `oidc_sessions`, single-use PostgreSQL `oauth_pending_states`, and atomic replay protection across restarts. On the ID token path (`isIdToken: true`), requires `OIDC_CLIENT_ID` in `aud`, requires `azp` when `aud` has multiple entries, requires `azp === OIDC_CLIENT_ID` if present, rejects foreign audiences outside `[OIDC_CLIENT_ID, OIDC_AUDIENCE]`, and requires `iat` to be a finite number not later than `now + clockSkewSeconds`; access token validation is unchanged. Caches JWKS for 10 min and refreshes once on unknown `kid` rotation; **not yet exercised against a live enterprise IdP tenant.** |
| PostgreSQL + `pgvector` + `pg_trgm` Repository & Migrations (`002`–`006`) | **Implemented & Mock-Tested (CI Live Job Ready)** | 17 schema tables, `vector(768)` HNSW cosine index, `pg_trgm` GIN Thai substring + English FTS, dual KB+Document SQL authorization, strict `is_demo_data = FALSE` filtering, and fail-closed readiness checks (`REQUIRED_SCHEMA_VERSIONS = ['004', '005']`, `pg_indexes`, non-null `vector(N)`, `vector`, `pg_trgm`). Migration `006` adds pagination/authorization indexes (`CURRENT_SCHEMA_VERSION = '006'`) and is applied by `runEnterpriseMigrations` but not required by readiness checks. **Sandbox has no PostgreSQL daemon; CI runs `pgvector/pgvector:pg16` with `REQUIRE_LIVE_PG_TESTS=true`.** |
| Server-Side `@google/genai` Generation & Embeddings | **Implemented & Mock-Tested** | Configurable `GEMINI_DEFAULT_MODEL`, `GEMINI_ALLOWED_MODELS`, `GEMINI_EMBEDDING_MODEL`, explicit `400 UNSUPPORTED_MODEL` rejection (no silent fallback), bounded retries + timeouts, `AbortSignal`, credential scrubbing, and provider `usageType` separation (`actual-recorded` vs `estimated`). **Sandbox has no live Gemini API call.** |
| PDF & DOCX Upload Security (`worker_threads`) | **Implemented & Unit/HTTP-Tested** | Enforces MIME/extension match, file size cap, ZIP Central Directory & streaming inflate budget inspection (pre-`mammoth`), ZIP path-traversal rejection, and MuPDF 1-based PDF extraction + Thai Unicode / control-character (`U+FFFD` / `U+F700`–`U+F71F`) rejection inside bounded `worker_threads` (256 MB heap, wall-clock timeout termination). |
| Scanned / Image-Only PDF OCR | **Unsupported** | Scanned PDFs with no embedded text stream fail closed cleanly with `processingStatus: 'Failed'`. No OCR engine is integrated. |
| Automated CI / Docker Packaging & Supply Chain | **Implemented (Docker/Trivy/Gitleaks Run in CI)** | Multi-stage non-root `Dockerfile`, `.dockerignore`, graceful shutdown, and GitHub Actions jobs (`verify`, `postgres-integration`, `redis-integration`, `browser-e2e`, `security-and-docker` with Gitleaks, `npm audit`, Trivy image scan, and CycloneDX SBOM artifacts). |
| CSRF Trusted Origin, CSP & Security Headers | **Implemented & HTTP/Browser-Tested** | Production cookie mutations compare `Origin` exclusively against configured `APP_URL` (ignoring forged `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto`). Production emits CSP (`script-src 'self'`, configurable `CSP_FRAME_ANCESTORS`), HSTS, COOP (`same-origin-allow-popups`), CORP (`same-origin`), and `X-Permitted-Cross-Domain-Policies`. |
| Distributed Rate Limiting & Per-Route Quotas | **Implemented & Mock-Redis Tested** | Zero-dependency Redis RESP2 Lua atomic counter (`redis://` / `rediss://`) or `gateway` mode enforcing `preauth_ip` (all `/api/*` except `/api/health/live`, including `/api/health/ready`, plus `/auth/callback`) and per-`user` quotas for `general`, `chat`, `embeddings`, `upload`, and `agent` routes (`X-RateLimit-Bucket`, `Retry-After`, `429 RATE_LIMIT_EXCEEDED`). `/api/health/ready` still emits 503 diagnostics when the limiter store is unavailable. |

## JWKS Key Rotation Behavior

`OidcJwtAuthProvider` caches fetched JWKS keys in memory for 10 minutes (`jwksTtlMs`). When an incoming JWT specifies a `kid` not found in the current cached keyset, the provider forces one immediate out-of-band JWKS refresh (`fetchJwks(true)`) before rejecting the token with `401`. Duplicate email logins with a new `sub` always fail closed with `409 OIDC_EMAIL_CONFLICT` rather than linking accounts by email.

## PostgreSQL + `pgvector` Setup & Readiness Checks

1. Apply migrations `002` -> `003` -> `004` -> `005` -> `006` in strict numerical order (`database/migrations/README.md`).
2. Keep `EMBEDDING_DIMENSIONS` (default `768`) aligned with `document_chunks.embedding vector(N)`. `embedTextsWithGemini` passes `outputDimensionality` and validates finite `768d` vectors before PostgreSQL writes.
3. `/api/health/ready` treats missing `vector`/`pg_trgm` extensions, missing tables, missing migration `004` or `005` (`REQUIRED_SCHEMA_VERSIONS`), missing required indexes (`pg_indexes`), `null`/unreadable column dimension, dimension mismatch, invalid Gemini model IDs, or unreachable Redis (when `RATE_LIMIT_BACKEND=redis`) as `degraded` (`503`). Migration `006` (`CURRENT_SCHEMA_VERSION`) adds pagination and authorization indexes and is recommended for all rollouts but not enforced by `/api/health/ready`.

## Remaining External Verification Blockers

Before signing off for a production customer rollout:
1. Observe the GitHub Actions `postgres-integration` and `security-and-docker` jobs pass against live `pgvector/pgvector:pg16`, Docker buildx, Gitleaks, and Trivy (no Postgres, Redis, or Docker daemon exists in this sandbox).
2. Smoke-test `LIVE` mode against the customer OIDC/Entra ID tenant (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `APP_URL=https://...`), managed Redis instance (`REDIS_URL`), and `GEMINI_API_KEY` generation/embedding quota.
3. Execute the Staging Deployment Checklist and PostgreSQL Backup & Restore drill in `docs/DEPLOYMENT.md`, and configure external log shipping (`audit_events`) + retention purge schedules (`POST /api/retention/preview` & `/api/retention/purge`).
