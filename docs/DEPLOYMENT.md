# Production Deployment & Operations Runbook

## 1. Prerequisites for `APP_MODE=LIVE`

The production container starts with `NODE_ENV=production` and defaults to `APP_MODE=LIVE`. Startup refuses to boot (`LIVE_FAIL_CLOSED_STARTUP=true`) unless the following are provided and verified:

| Requirement | Environment Variables / Preconditions | Notes |
| --- | --- | --- |
| Fixed HTTPS Origin & CSRF Trust | `APP_URL=https://your-host.example.com` | **Mandatory in `production`.** Cookie-authenticated CSRF origin checks (`POST`, `PUT`, `PATCH`, `DELETE`, `/api/auth/logout`) compare `Origin` **exclusively** against `APP_URL`. Requests without a matching `APP_URL` fail closed (`403 CSRF_ORIGIN_REJECTED`). Forged `Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto` headers are never trusted for CSRF or OIDC redirects. |
| Reverse Proxy & `TRUST_PROXY` | `TRUST_PROXY=1` (or exact hop count `N`) | Must equal the exact number of trusted reverse-proxy hops in front of Express (e.g., `1` for Cloud Run / single AWS ALB, `2` for Cloudflare -> ALB). Never set `TRUST_PROXY=true` in direct internet-facing deployments without an upstream proxy stripping untrusted headers. |
| PostgreSQL 16 + `pgvector` + `pg_trgm` | `DATABASE_URL`, migrations `002`–`005` applied, `EMBEDDING_DIMENSIONS=768` | `/api/health/ready` reports `degraded` (`503`) unless `SELECT 1`, extensions (`vector`, `pg_trgm`), all 17 schema tables, required indexes (`pg_indexes`), migrations `004`/`005`, and matching `vector(768)` all pass. |
| OIDC / Entra ID Verification | `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`, `OIDC_ROLE_MAPPINGS_JSON` | Unmapped role claims fail closed (`401`). Duplicate email with new `sub` fails closed (`409 OIDC_EMAIL_CONFLICT`). |
| OIDC SSO Session Encryption | `OIDC_CLIENT_ID`, `OIDC_SESSION_SECRET` (32+ chars) | Required when SSO is enabled in `LIVE` mode. Stores encrypted PKCE pending states (`oauth_pending_states`) and encrypted tokens (`oidc_sessions`) in PostgreSQL. |
| Gemini API & Vector Compatibility | `GEMINI_API_KEY`, `GEMINI_DEFAULT_MODEL`, `GEMINI_ALLOWED_MODELS`, `GEMINI_EMBEDDING_MODEL=gemini-embedding-2` | Startup and API routes reject deprecated models (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-pro`) and unapproved IDs (`400 UNSUPPORTED_MODEL`). Supported generation models: `gemini-helium`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-4-neon`, `gemini-4-argon`, `gemini-4-carbon`. Embeddings enforce exact `outputDimensionality` matching `vector(768)`. |
| Distributed Rate Limiting | `RATE_LIMIT_BACKEND=redis` + `REDIS_URL` (or `RATE_LIMIT_BACKEND=gateway`) | Separate atomic quotas protect `general`, `chat`, `embeddings`, `upload`, and `agent` workloads across replicas (`RATE_LIMIT_*_MAX`). |

---

## 2. Reverse Proxy, `TRUST_PROXY`, & Browser Security Headers

### Exact Reverse Proxy Configuration Rules

NexusAI relies on `APP_URL` as the **sole** authoritative origin in `production` for both CSRF checks and OIDC redirect URI resolution, and uses Express `trust proxy` solely for client IP rate-limit attribution (`req.ip`) and TLS termination detection (`req.secure`):

1. **Overwrite/strip untrusted client headers at the edge proxy:** Configure NGINX / Envoy / ALB / Cloud Armor to **overwrite** (not append) `X-Forwarded-Proto`, `X-Forwarded-Host`, and set a canonical `X-Forwarded-For` containing only the true client IP + proxy chain.
2. **Set `TRUST_PROXY` to an exact hop integer:**
   - Single ingress / Cloud Run / direct ALB: `TRUST_PROXY=1`
   - CDN (Cloudflare/CloudFront) -> L7 Load Balancer -> App: `TRUST_PROXY=2`
   - Local loopback without proxy: `TRUST_PROXY=false`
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

## 3. Distributed Rate Limiting & Per-Workload Quotas

Multi-replica production deployments should set `RATE_LIMIT_BACKEND=redis` with `REDIS_URL=redis://...` (or `rediss://...` with TLS) — or set `RATE_LIMIT_BACKEND=gateway` when an API gateway (Cloud Armor, Kong, Envoy) enforces edge quotas.

Per-user (authenticated) / per-IP quotas share a configurable `RATE_LIMIT_WINDOW_MS` (`60000` default):

| Workload Bucket | Endpoints Covered | Default Env Var | Default Limit |
| --- | --- | --- | --- |
| `general` | All `/api/*` requests | `RATE_LIMIT_MAX` | `180` / window |
| `chat` | `POST /api/chat/query`, `POST /api/chat/stream` | `RATE_LIMIT_CHAT_MAX` | `30` / window |
| `embeddings` | `POST /api/search`, `POST /api/evaluations/run` | `RATE_LIMIT_EMBEDDINGS_MAX` | `40` / window |
| `upload` | `POST /api/documents/upload`, `POST /api/documents/:id/reindex` | `RATE_LIMIT_UPLOAD_MAX` | `15` / window |
| `agent` | `POST /api/agents/run` | `RATE_LIMIT_AGENT_MAX` | `10` / window |

Exceeding any bucket returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After`, `X-RateLimit-Bucket`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Backend`.

---

## 4. Database Migration & Dimension Verification

Apply ordered schema migrations on PostgreSQL 16+ before starting app containers:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/003_thai_pg_trgm_and_english_fts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/004_oidc_sessions_and_retention.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql
```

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
- **Readiness probe:** `GET /api/health/ready` returns `200 OK` only when OIDC configuration, OIDC session secret/origin (if SSO enabled), PostgreSQL (`002`–`005` + extensions + indexes + `vector(768)`), Gemini API + model allowlist validation, and configured rate limiter (`redis` PING if `RATE_LIMIT_BACKEND=redis`) all pass; otherwise returns `503`.
- **Graceful shutdown:** Sending `SIGTERM` or `SIGINT` aborts in-flight AI agent `AbortController` runs, terminates active document parser `worker_threads`, closes the HTTP listener, and drains the `pg.Pool` cleanly within a 10-second force-exit guard.

---

## 7. Staging Deployment Checklist

Complete every item below on Staging before promoting an image digest to Production:

### Pre-Deploy & CI Artifacts
- [ ] CI `verify`, `postgres-integration` (`REQUIRE_LIVE_PG_TESTS=true`), `browser-e2e`, and `security-and-docker` jobs all passed.
- [ ] Reviewed CI `gitleaks`, `npm audit --omit=dev --audit-level=high`, Trivy `CRITICAL,HIGH` container scan (`0` unmitigated findings), and downloaded `sbom-npm.cdx.json` + `sbom-container.cdx.json` release artifacts.
- [ ] `APP_MODE=LIVE`, `NODE_ENV=production`, `APP_URL=https://staging.example.com`, and exact `TRUST_PROXY` hop count verified in staging secret/env config.
- [ ] `GEMINI_DEFAULT_MODEL`, `GEMINI_ALLOWED_MODELS`, and `GEMINI_EMBEDDING_MODEL=gemini-embedding-2` contain only approved non-deprecated model IDs; `EMBEDDING_DIMENSIONS=768` matches `document_chunks.embedding vector(768)`.

### Database, Redis & Auth Rollout
- [ ] Migrations `002`–`005` applied cleanly with `ON_ERROR_STOP=1`.
- [ ] Staging Redis reachable via TLS (`rediss://`) or external gateway throttling verified (`RATE_LIMIT_BACKEND=redis` or `gateway`).
- [ ] `OIDC_SESSION_SECRET` >= 32 random chars provisioned in secrets manager; Entra ID / OIDC app registration includes exact `${APP_URL}/auth/callback` redirect URI.

### Post-Deploy Staging Smoke Verification
- [ ] `GET /api/health/ready` returns HTTP `200` with `database.status = connected`, `embeddings.status = configured`, `rateLimiter.status = connected`, and `auth.status = connected/configured`.
- [ ] Browser security headers verified on `GET /`: `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors`), `Strict-Transport-Security`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, with zero CSP violations in Chromium DevTools.
- [ ] CSRF smoke test: forged `X-Forwarded-Host: attacker.example` + cross-origin `Origin` on a cookie-authenticated `POST` returns `403 CSRF_ORIGIN_REJECTED`.
- [ ] End-to-end SSO login popup (`PKCE` + `nonce`), Thai/English PDF+DOCX upload, `gemini-embedding-2` (`768d`) vector search, multi-turn SSE streaming chat, human-approved AI agent execution, and mid-flight revocation redaction verified.
- [ ] Quota smoke test: rapid calls to `/api/chat/query`, `/api/search`, `/api/documents/upload`, `/api/agents/run` return `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and distinct `X-RateLimit-Bucket` headers.
- [ ] Monthly backup/restore drill executed on the latest migration baseline with verified `vector(768)` index health and rollback tag tested (`docker rollback` / previous immutable image digest).
