# Production Deployment & Operations Runbook

## 1. Prerequisites for `APP_MODE=LIVE`

The production container starts with `NODE_ENV=production` and defaults to `APP_MODE=LIVE`. Startup refuses to boot (`LIVE_FAIL_CLOSED_STARTUP=true`) unless the following are provided and verified:

| Requirement | Environment Variables / Preconditions | Notes |
| --- | --- | --- |
| Fixed HTTPS Origin | `APP_URL=https://your-host.example.com` | Required in `production` `LIVE` deployments with SSO (`OIDC_CLIENT_ID`). Rejects spoofed `X-Forwarded-Host` redirect URIs. |
| PostgreSQL 16 + `pgvector` + `pg_trgm` | `DATABASE_URL`, migrations `002`–`005` applied, `EMBEDDING_DIMENSIONS=768` | `/api/health/ready` reports `degraded` unless `SELECT 1`, extensions (`vector`, `pg_trgm`), all 17 schema tables, required indexes (`pg_indexes`), migrations `004`/`005`, and matching `vector(768)` all pass. |
| OIDC / Entra ID Verification | `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`, `OIDC_ROLE_MAPPINGS_JSON` | Unmapped role claims fail closed (`401`). Duplicate email with new `sub` fails closed (`409 OIDC_EMAIL_CONFLICT`). |
| OIDC SSO Session Encryption | `OIDC_CLIENT_ID`, `OIDC_SESSION_SECRET` (32+ chars) | Required when SSO is enabled in `LIVE` mode. Stores encrypted PKCE pending states (`oauth_pending_states`) and encrypted tokens (`oidc_sessions`) in PostgreSQL. |
| Gemini AI Integration | `GEMINI_API_KEY` | Server-side `@google/genai` SDK only. Optional model configuration: `GEMINI_DEFAULT_MODEL`, `GEMINI_ALLOWED_MODELS`, `GEMINI_EMBEDDING_MODEL`. |

## 2. Database Migration & Dimension Verification

Apply ordered schema migrations on PostgreSQL 16+ before starting the app containers (or via an init job):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/002_full_enterprise_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/003_thai_pg_trgm_and_english_fts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/004_oidc_sessions_and_retention.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql
```

## 3. Container Build & Runtime (`Dockerfile`)

Build and run the multi-stage non-root image (`node:22-slim`):

```bash
docker build -t nexusai-knowledge-hub:latest .
docker run -d \
  -p 3000:3000 \
  -e NODE_ENV=production \
  -e APP_MODE=LIVE \
  -e APP_URL=https://nexus.example.com \
  -e DATABASE_URL="postgres://..." \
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
- **Readiness probe:** `GET /api/health/ready` returns `200 OK` only when OIDC configuration, OIDC session secret/origin (if SSO enabled), PostgreSQL (`002`–`005` + extensions + indexes + `vector(N)`), and `GEMINI_API_KEY` are satisfied; otherwise returns `503`.
- **Graceful shutdown:** Sending `SIGTERM` or `SIGINT` aborts in-flight AI agent `AbortController` runs, terminates active document parser `worker_threads`, closes the HTTP listener, and drains the `pg.Pool` cleanly within a 10-second force-exit guard.
