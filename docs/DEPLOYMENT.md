# Production Deployment & Operations Runbook

## 1. Prerequisites for `APP_MODE=LIVE`

The production container starts with `NODE_ENV=production` and defaults to `APP_MODE=LIVE`. Startup refuses to boot (`LIVE_FAIL_CLOSED_STARTUP=true`) unless the following are provided and verified:

| Requirement | Environment Variables / Preconditions | Notes |
| --- | --- | --- |
| Fixed HTTPS Origin & CSRF Trust | `APP_URL=https://your-host.example.com` | **Mandatory in `production`.** Cookie-authenticated CSRF origin checks (`POST`, `PUT`, `PATCH`, `DELETE`, `/api/auth/logout`) compare `Origin` **exclusively** against `APP_URL`. Requests without a matching `APP_URL` fail closed (`403 CSRF_ORIGIN_REJECTED`). Forged `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto` headers are never trusted for CSRF or OIDC redirects. |
| Reverse Proxy & `TRUST_PROXY` | `TRUST_PROXY=1` (or exact hop count `N`) | **Defaults to `false`** to prevent `X-Forwarded-For` spoofing when no proxy is present. Production logs a startup warning if unset. Cloud Run or single load balancer deployments **must** set `TRUST_PROXY=1`, otherwise all users share one IP quota. Never set `TRUST_PROXY=true` in direct internet-facing deployments without an upstream proxy stripping untrusted headers. |
| PostgreSQL 16 + `pgvector` + `pg_trgm` | `DATABASE_URL`, migrations `002`–`006` applied (`004`/`005` enforced by readiness; `006` optional indexes), `EMBEDDING_DIMENSIONS=768` | `/api/health/ready` returns `200`/`503` with minimal `{ status, mode, timestamp }` to anonymous callers and detailed diagnostics only to authenticated users with `settings:read`. |
| OIDC / Entra ID Verification | `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`, `OIDC_ROLE_MAPPINGS_JSON` | Invalid `OIDC_ROLE_MAPPINGS_JSON` fails startup in `LIVE` mode. Unmapped role claims fail closed (`401`). Duplicate email with new `sub` fails closed (`409 OIDC_EMAIL_CONFLICT`). |
| OIDC SSO Session Encryption | `OIDC_CLIENT_ID`, `OIDC_SESSION_SECRET` (32+ chars) | Required when SSO is enabled in `LIVE` mode. Stores encrypted PKCE pending states (`oauth_pending_states`) and encrypted tokens (`oidc_sessions`) in PostgreSQL. |
| Gemini API & Vector Compatibility | `GEMINI_API_KEY`, `GEMINI_DEFAULT_MODEL`, `GEMINI_ALLOWED_MODELS`, `GEMINI_EMBEDDING_MODEL=gemini-embedding-2` | Startup and API routes validate configured models against the explicit supported generation/embedding model allowlists (`SUPPORTED_GEMINI_GENERATION_MODELS` and `SUPPORTED_GEMINI_EMBEDDING_MODELS`), block deprecated/placeholder IDs, and restrict requests to `GEMINI_ALLOWED_MODELS` (`400 UNSUPPORTED_MODEL`). Verify live model access and `vector(768)` compatibility via `npm run smoke:gemini`. |
| Distributed Rate Limiting & Gateway | `RATE_LIMIT_BACKEND=redis` + `REDIS_URL` (or `RATE_LIMIT_BACKEND=gateway` + `GATEWAY_SHARED_SECRET` / `REDIS_URL`) | Atomic quotas separate `preauth_ip` (applied before auth to every `/api` route except `/api/health/live`, plus `/auth/callback`) from authenticated per-`user` quotas. Client-sent `X-RateLimit-Remaining` and `RateLimit-Remaining` headers are never trusted. `LIVE`/production fails closed (`503`) on Redis failures or unauthenticated gateway requests. |

---

## 2. Reverse Proxy, `TRUST_PROXY`, & Browser Security Headers

### Exact Reverse Proxy Configuration Rules

NexusAI relies on `APP_URL` as the **sole** authoritative origin in `production` for both CSRF checks and OIDC redirect URI resolution, and uses Express `trust proxy` solely for client IP rate-limit attribution (`req.ip`) and TLS termination detection (`req.secure`):

1. **Overwrite/strip untrusted client headers at the edge proxy:** Configure NGINX / Envoy / ALB / Cloud Armor to **overwrite** (not append) `X-Forwarded-Proto`, `X-Forwarded-Host`, and set a canonical `X-Forwarded-For` containing only the true client IP + proxy chain.
2. **Set `TRUST_PROXY` explicitly (defaults to `false`):**
   - Direct/no proxy: leave unset or `TRUST_PROXY=false`
   - Single ingress / Cloud Run / direct ALB: **must set `TRUST_PROXY=1`** (otherwise all users share one IP quota)
   - CDN (Cloudflare/CloudFront) -> L7 Load Balancer -> App: `TRUST_PROXY=2`
   - Do **not** set `TRUST_PROXY=true` unless an upstream WAF/proxy network enforces spoofing-proof header replacement; otherwise attackers can spoof `X-Forwarded-For` rate-limit keys.
3. **Never rely on `Host` or `X-Forwarded-Host` for CSRF:** Even if an attacker sends `X-Forwarded-Host: attacker.example` or `X-Forwarded-Proto: https`, cookie-authenticated mutations compare `Origin` exclusively against configured `APP_URL`.

Example NGINX ingress snippet:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host $host;
proxy_buffering off; # Required for POST /api/chat/stream SSE
proxy_read_timeout 120s;
```

### Browser Security Headers (Production)

When `NODE_ENV=production`, the server emits:

- `Content-Security-Policy`:
  `default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self' (or CSP_FRAME_ANCESTORS); object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'`
  (plus `upgrade-insecure-requests` when served via HTTPS / `APP_URL=https://...`).
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `Cross-Origin-Opener-Policy: same-origin-allow-popups` (required so `/auth/callback` popup windows can post `OAUTH_AUTH_SUCCESS` back to `window.opener`)
- `Cross-Origin-Resource-Policy: same-origin`
- `X-Permitted-Cross-Domain-Policies: none`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`

If embedding NexusAI inside an authorized enterprise portal iframe, set `CSP_FRAME_ANCESTORS="https://portal.example.com"` (space-separated origins). The app intentionally omits legacy `X-Frame-Options` in favor of CSP `frame-ancestors`.

---

## 3. Distributed Rate Limiting, Trusted Gateway & Fail-Closed Policy

Multi-replica production deployments must choose one of two authoritative enforcement paths:

1. **Redis enforcement (`RATE_LIMIT_BACKEND=redis`, recommended):**
   - Configure `REDIS_URL=rediss://:<password>@redis-host:6379/0` with TLS enabled and ACL credentials (`AUTH` + `EVAL` only on `nexusai:rl:*`).
   - Optional custom CA bundle: `REDIS_TLS_CA_PATH=/etc/ssl/certs/redis-ca.pem` (`rejectUnauthorized: true` is always enforced).
   - Bound command latency with `REDIS_TIMEOUT_MS` (default `450`). Error messages scrub Redis credentials before logging or returning readiness diagnostics.
   - **Production fail-closed policy:** When `APP_MODE=LIVE` or `NODE_ENV=production`, Redis outages, timeouts, TLS failures, or `WRONGPASS` auth errors return `503 RATE_LIMITER_UNAVAILABLE` on protected endpoints (including `chat`, `embeddings`, `upload`, and `agent`). In-memory fallback is permitted **strictly** when `APP_MODE=DEMO`, `NODE_ENV !== 'production'`, and `RATE_LIMIT_ALLOW_MEMORY_FALLBACK_IN_DEMO=true`.

2. **Trusted API Gateway (`RATE_LIMIT_BACKEND=gateway`):**
   - The backend **never** trusts client-controlled `X-RateLimit-Remaining` or `RateLimit-Remaining` headers.
   - If `REDIS_URL` is configured alongside `RATE_LIMIT_BACKEND=gateway`, the backend performs defense-in-depth Redis enforcement itself.
   - Otherwise, the edge gateway (Cloud Armor, Kong, Envoy) must enforce quotas itself **and** inject `GATEWAY_SHARED_SECRET` on the configured header (`GATEWAY_SECRET_HEADER`, default `x-nexus-gateway-secret`). Missing or invalid gateway secret headers fail closed with `503 GATEWAY_AUTH_REQUIRED`. If neither `REDIS_URL` nor `GATEWAY_SHARED_SECRET` is set in `LIVE`/production, requests fail closed with `503 RATE_LIMITER_UNAVAILABLE`.
   - Strip any incoming client copy of `x-nexus-gateway-secret` at the edge gateway before forwarding upstream.

### Scope Separation (`preauth_ip`, `user`) & Health Probe Exclusion

- **Liveness probe excluded:** Only `GET /api/health/live` is excluded from rate limiting.
- **Pre-auth IP quota (all other `/api/*` routes including `/api/health/ready`, plus `/auth/callback`):** Applied **before** `authMiddleware` under the `preauth_ip` scope (`RATE_LIMIT_PREAUTH_IP_MAX`, default `300` / window to accommodate multiple users behind a shared NAT) keyed by `req.ip` using `TRUST_PROXY`. On `/api/health/ready`, if the backing store itself is unreachable (`RATE_LIMITER_UNAVAILABLE`), the readiness endpoint still responds with its `503 not-ready` status payload.
- **Authenticated API endpoints:** Protected by independent per-`user` quotas after authentication.

All scopes share `RATE_LIMIT_WINDOW_MS` (`60000` default):

| Workload Bucket | Endpoints Covered | Scope | Default Env Var | Default Limit |
| --- | --- | --- | --- | --- |
| `preauth_ip` | All `/api/*` except `/api/health/live` (including `/api/health/ready`), plus `/auth/callback` | `ip` | `RATE_LIMIT_PREAUTH_IP_MAX` | `300` / window |
| `general` | Authenticated `/api/*` requests | `user` | `RATE_LIMIT_MAX` | `180` / window |
| `chat` | `POST /api/chat/query`, `POST /api/chat/stream` | `user` | `RATE_LIMIT_CHAT_MAX` | `30` / window |
| `embeddings` | `POST /api/search`, `POST /api/evaluations/run` | `user` | `RATE_LIMIT_EMBEDDINGS_MAX` | `40` / window |
| `upload` | `POST /api/documents/upload`, `POST /api/documents/:id/reindex` | `user` | `RATE_LIMIT_UPLOAD_MAX` | `15` / window |
| `agent` | `POST /api/agents/run` | `user` | `RATE_LIMIT_AGENT_MAX` | `10` / window |

Exceeding any bucket returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After`, `X-RateLimit-Bucket`, `X-RateLimit-Scope`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Backend`. Unknown authenticated `/api`, `/api/`, and `/api/*` routes always return JSON `404 ENDPOINT_NOT_FOUND` (never the SPA `index.html` fallback).

---

## 4. Database Migration & Dimension Verification

Apply ordered schema migrations on PostgreSQL 16+ before starting app containers:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/003_thai_pg_trgm_and_english_fts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/004_oidc_sessions_and_retention.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/006_auth_pagination_indexes.sql
```

*(Note: Migrations `002` through `005` are mandatory for readiness and startup; migration `006` provides optional pagination and authorization performance indexes and is not mandatory for app startup).*

---

## 5. Backup & Restore Runbook

### Automated Backup Strategy

1. **Continuous WAL Archiving + Point-in-Time Recovery (PITR):**
   - Enable managed PostgreSQL PITR (e.g., AWS RDS / Cloud SQL / Azure Flexible Server) with automated daily base snapshots retained >= 35 days and transaction log archiving every <= 5 minutes.
2. **Encrypted Daily Logical Snapshot (`pg_dump`):**
   - Run off-primary (`--no-owner --no-acl -Fc`) into versioned, KMS-encrypted object storage with immutability/Object Lock:

```bash
BACKUP_FILE="nexusai-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump "$DATABASE_URL" -Fc --no-owner --no-acl -f "$BACKUP_FILE"
sha256sum "$BACKUP_FILE" > "${BACKUP_FILE}.sha256"
```

3. **Backup Scope Notes:**
   - PostgreSQL holds all enterprise records (`users`, `knowledge_bases`, `documents`, `document_chunks vector(768)`, `conversations`, `agent_executions`, `audit_events`, `oidc_sessions`, `oauth_pending_states`).
   - Redis rate-limit counters and `OIDC_SESSION_SECRET` / `GEMINI_API_KEY` are **ephemeral/externalized** and must be stored in your secrets manager (never backed up in plaintext dumps). If `OIDC_SESSION_SECRET` is rotated during disaster recovery, existing rows in `oidc_sessions` become invalid and users simply re-authenticate via SSO.

### Restore & Verification Procedure (Monthly Drill)

1. Provision an isolated staging restore database with PostgreSQL 16 + `pgvector` + `pg_trgm`:

```bash
sha256sum -c "${BACKUP_FILE}.sha256"
pg_restore --clean --if-exists --no-owner --no-acl -d "$RESTORE_DATABASE_URL" "$BACKUP_FILE"
```

2. Verify schema integrity, extensions, migrations, and `vector(768)` column metadata:

```bash
psql "$RESTORE_DATABASE_URL" -c "\dx" # Confirm vector and pg_trgm
psql "$RESTORE_DATABASE_URL" -c "SELECT version FROM schema_migrations ORDER BY version;"
psql "$RESTORE_DATABASE_URL" -c "SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid='document_chunks'::regclass AND attname='embedding';"
psql "$RESTORE_DATABASE_URL" -c "SELECT count(*) AS docs FROM documents; SELECT count(*) AS chunks FROM document_chunks;"
```

3. Point a staging app instance at `$RESTORE_DATABASE_URL` and confirm `GET /api/health/ready` returns `200 OK`, then run a hybrid RAG query (`POST /api/search`) and document authorization test.

---

## 6. Container Build & Runtime (`Dockerfile`)

```bash
docker build -t nexusai-knowledge-hub:latest .
docker run -d \
  -p 3000:3000 \
  -e NODE_ENV=production \
  -e APP_MODE=LIVE \
  -e APP_URL=https://nexus.example.com \
  -e TRUST_PROXY=1 \
  -e DATABASE_URL="postgres://..." \
  -e REDIS_URL="rediss://..." \
  -e RATE_LIMIT_BACKEND=redis \
  -e GEMINI_API_KEY="..." \
  -e OIDC_ISSUER="https://login.microsoftonline.com/<tenant>/v2.0" \
  -e OIDC_AUDIENCE="api://nexusai-knowledge-hub" \
  -e OIDC_JWKS_URI="https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys" \
  -e OIDC_CLIENT_ID="<client-id>" \
  -e OIDC_SESSION_SECRET="<32+ character random secret>" \
  -e OIDC_ROLE_MAPPINGS_JSON='[{"claimValue":"Nexus.Admin","role":"Platform Administrator","maxClassification":"Restricted"}]' \
  nexusai-knowledge-hub:latest
```

### Health Probes & Graceful Shutdown

- **Liveness probe:** `GET /api/health/live` returns `200 OK` when the Express process is responsive (also wired to Docker `HEALTHCHECK`).
- **Readiness probe:** `GET /api/health/ready` returns `200 OK` only when OIDC configuration, OIDC session secret/origin (if SSO enabled), PostgreSQL (`REQUIRED_SCHEMA_VERSIONS` `004`/`005` + extensions + required indexes + `vector(768)`; apply `002`–`006` for full index coverage), Gemini API + model allowlist validation, and configured rate limiter (`redis` PING if `RATE_LIMIT_BACKEND=redis`) all pass; otherwise returns `503`.
- **Graceful shutdown:** Sending `SIGTERM` or `SIGINT` aborts in-flight AI agent `AbortController` runs, terminates active document parser `worker_threads`, closes the HTTP listener, and drains the `pg.Pool` cleanly within a 10-second force-exit guard.

---

## 7. Staging Deployment Checklist

Complete every item below on Staging before promoting an image digest to Production:

### Pre-Deploy & CI Artifacts
- [ ] CI `verify`, `postgres-integration` (`REQUIRE_LIVE_PG_TESTS=true`), `redis-integration` (`REQUIRE_LIVE_REDIS_TESTS=true`), `browser-e2e`, and `security-and-docker` jobs all passed.
- [ ] Reviewed CI `gitleaks`, `npm audit --omit=dev --audit-level=high`, Trivy `CRITICAL,HIGH` container scan (`0` unmitigated findings), and downloaded `sbom-npm.cdx.json` + `sbom-container.cdx.json` release artifacts.
- [ ] `APP_MODE=LIVE`, `NODE_ENV=production`, `APP_URL=https://staging.example.com`, and exact `TRUST_PROXY` hop count verified in staging secret/env config.
- [ ] Run live Gemini verification (`npm run smoke:gemini`) with `DATABASE_URL` and `GEMINI_API_KEY` set to prove configured models appear in `models.list()`, generation succeeds, and embeddings match PostgreSQL `vector(768)`.

### Database, Redis, Gateway & Auth Rollout
- [ ] Migrations `002`–`006` applied cleanly with `ON_ERROR_STOP=1` (`004`/`005` required by readiness; `006` adds pagination/authorization indexes).
- [ ] Staging Redis reachable via TLS (`rediss://`, with `REDIS_TLS_CA_PATH` if private CA) and verified via `TEST_REDIS_URL="$REDIS_URL" TEST_REDIS_TLS_URL="$REDIS_URL" REQUIRE_LIVE_REDIS_TESTS=true npm run test:redis-live`.
- [ ] If using `RATE_LIMIT_BACKEND=gateway` without Redis, verify edge gateway strips client `x-nexus-gateway-secret` and injects `GATEWAY_SHARED_SECRET`.
- [ ] `OIDC_SESSION_SECRET` >= 32 random chars provisioned in secrets manager; Entra ID / OIDC app registration includes exact `${APP_URL}/auth/callback` redirect URI and emits `tid` claim for tenant quota isolation.

### Post-Deploy Staging Smoke Verification
- [ ] Run `STAGING_BASE_URL=https://staging.example.com npm run smoke:staging` (and with `STAGING_BEARER_TOKEN=... -- --exercise-ai` when verifying authenticated RAG + JSON `404` on `/api`, `/api/`, `/api/*`).
- [ ] `GET /api/health/live` omits `X-RateLimit-Bucket`, and `GET /api/health/ready` returns HTTP `200` with `X-RateLimit-Bucket: preauth_ip`, `database.status = connected`, `embeddings.status = configured`, `rateLimiter.status = connected`, and `auth.status = connected/configured`.
- [ ] Browser security headers verified on `GET /`: `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors`), `Strict-Transport-Security`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, with zero CSP violations in Chromium DevTools.
- [ ] CSRF smoke test: forged `X-Forwarded-Host: attacker.example` + cross-origin `Origin` on a cookie-authenticated `POST` returns `403 CSRF_ORIGIN_REJECTED`.
- [ ] End-to-end SSO login popup (`PKCE` + `nonce`), Thai/English PDF+DOCX upload, `gemini-embedding-2` (`768d`) vector search, multi-turn SSE streaming chat, human-approved AI agent execution, and mid-flight revocation redaction verified.
- [ ] Quota smoke test: rapid calls to `/api/chat/query`, `/api/search`, `/api/documents/upload`, `/api/agents/run` return `429 RATE_LIMIT_EXCEEDED` with `Retry-After`, `X-RateLimit-Scope`, and distinct `X-RateLimit-Bucket` headers (spoofed `X-RateLimit-Remaining: 99999` has zero effect).
- [ ] Monthly backup/restore drill executed on the latest migration baseline with verified `vector(768)` index health and rollback tag tested (`docker rollback` / previous immutable image digest).
