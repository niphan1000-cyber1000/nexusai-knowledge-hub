# NexusAI Knowledge Hub — Architecture & Readiness

## System Overview

```mermaid
flowchart LR
  UI[React + TypeScript + Vite SPA] -->|REST JSON| API[Express App Factory: server/app.ts]
  API --> AUTH[Auth Middleware: DEMO Identity vs Fail-Closed LIVE AuthProvider]
  AUTH --> AUTHZ[Centralized RBAC & Ownership Policies: server/core/security.ts]
  AUTHZ --> RET[CentralizedRetrievalService]
  RET --> REPO[(KnowledgeRepository: DemoRepository / PostgresRepository boundary)]
  AUTHZ --> ING[Mode-Aware Atomic Ingestion Pipeline]
  ING --> REPO
  AUTHZ --> AG[Bounded AI Agent Orchestrator]
  AG --> RET
  AG --> HITL[Human Approval Gate]
  RET --> GEM[Server-Side @google/genai Client]
  API --> OBS[Sanitized Traces & Audit Log]
```

## Implemented vs Simulated vs Planned

| Capability | Current Status | Notes |
| --- | --- | --- |
| 10-page Dark Enterprise UI & `HashRouter` | **Implemented** | Responsive layout, honest 5-item health popover, DEMO-only identity switcher banner, crisp 403 banners for restricted pages |
| Express REST API + Zod validation + Rate limit | **Implemented** | Decoupled `createApp()` factory tested via real HTTP integration tests (`server/tests/integration.test.ts`) |
| Centralized RBAC & Ownership Enforcement | **Implemented** | Permission matrix across all KB, document, conversation, agent, evaluation, governance, observability, audit, and settings endpoints |
| Missing/Unknown Identity Fail-Closed | **Implemented** | Missing/unknown `X-Nexus-User-Id` returns `401` in DEMO; LIVE ignores `X-Nexus-User-Id` and fails closed (`401`/`503`) |
| Verified Enterprise SSO / OIDC / Firebase Auth | **Planned (Interface Ready)** | `AuthProvider` interface implemented with `UnconfiguredLiveAuthProvider` failing closed in LIVE mode |
| Centralized RAG Retrieval & Model Compatibility | **Implemented** | Shared across Assistant, Search, Agents, and Evaluation; skips mixed embedding models/dimensions; explicit `allowLexicalFallback` flag |
| Vector Embeddings (`gemini-embedding-2`) | **Server-Side Wired (LIVE) / Simulated (DEMO)** | LIVE enforces real Gemini embeddings with shape/dimension checks; DEMO uses deterministic 64-dim hash vectors |
| Document Ingestion (`.txt`, `.md`, `.csv`, `.json`) | **Implemented** | Real text extraction, chunking, atomic mode-aware re-indexing; `rawText` stripped from list responses |
| Document Ingestion (`.pdf`, `.docx`) | **Not Implemented** | Honestly rejected with `Failed` status and explanation |
| Gemini RAG Chat (`gemini-helium`) | **Server-Side Wired** | Uses `@google/genai` when `GEMINI_API_KEY` is present; DEMO mode may synthesize deterministically |
| PostgreSQL + `pgvector` Persistence | **Planned (Boundary Ready)** | `KnowledgeRepository` interface + fail-closed `PostgresRepository` stub; SQL schema in `database/migrations/001_init_pgvector.sql` |
| Honest Readiness & Health Checks | **Implemented** | Distinguishes `connected`, `configured`, `degraded`, `unavailable`, `demo-local`, `unconfigured`; never reports `DATABASE_URL` as `connected` |
| Governance & Compliance | **Advisory Tools Only** | Risk visibility and heuristic PII/injection screening; does not certify SOC 2, ISO 27001, GDPR, or PDPA compliance |

## DEMO Security Limitations
- DEMO mode uses a header-based simulated identity switcher (`X-Nexus-User-Id`) for interactive RBAC exploration. It provides **no cryptographic authentication** and must never be exposed as a production auth mechanism.
- DEMO seed records, metrics, and deterministic 64-dim embeddings are fictional and stored in memory (reset on server restart).

## LIVE Deployment Requirements
When `APP_MODE=LIVE`, `server.ts` refuses to start (and `/api/health/ready` returns HTTP `503`) unless all three dependencies are satisfied:
1. **Verified `AuthProvider`** — Replace `UnconfiguredLiveAuthProvider` with a real OIDC/JWT/Firebase Auth token verifier (`isConfigured() === true`).
2. **Connected `KnowledgeRepository`** — Implement live `pg` + `pgvector` queries inside `PostgresRepository` so `isConnected()` reflects an actual validated connection pool (and never auto-seeds demo data).
3. **`GEMINI_API_KEY`** — Configure via server-side secret storage (never exposed to the browser) to power real `gemini-embedding-2` embeddings and generation.

## RAG & Embedding Behavior
- **Shared service:** Assistant (`/api/chat/query`), Semantic Search (`/api/search`), AI Agents (`/api/agents/run`), and Evaluations (`/api/evaluations/run`) all call `CentralizedRetrievalService`.
- **Compatibility guard:** `CosineVectorRetriever` validates both `embeddingModel` and `embeddingDimensions` before scoring and counts skipped mismatches in `incompatibleChunksSkipped`.
- **No silent fallback:** In LIVE mode, missing/failed Gemini embeddings throw HTTP `503`/`502` unless the caller explicitly requests `allowLexicalFallback: true` *and* the server sets `ALLOW_LEXICAL_FALLBACK_IN_LIVE=true`.
- **Atomic re-indexing:** `reindexDocument` generates new embeddings before swapping stored chunks, preserving existing vectors if embedding fails.
- **Citation integrity:** Citations are constructed exclusively from authorized retrieved chunks returned for the current request.

## Known Unresolved Limitations
- No live `pg` driver/pool is currently installed or attached to `PostgresRepository`.
- No live OIDC / Firebase Auth JWT verifier is currently attached to `AuthProvider`.
- Binary `.pdf` and `.docx` parsing is not implemented.
- `/api/health/ready` checks `GEMINI_API_KEY` presence rather than executing a billed upstream ping.
- DEMO repository state is in-memory and resets on restart.
- `audit-logs` and `observability` traces are stored in memory in DEMO mode without an external SIEM/OpenTelemetry exporter.
