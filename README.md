# NexusAI Knowledge Hub

**Turn Enterprise Knowledge Into Intelligence.**

NexusAI Knowledge Hub is an enterprise AI knowledge intelligence platform built with React, TypeScript, Tailwind CSS, Express.js, Zod, Recharts, and the server-side `@google/genai` SDK.

## Operating Modes & Security Posture
- **DEMO Mode (default):** Uses in-memory `DemoRepository` with fictional Apex Global Technologies seed data, deterministic 64-dim hash vectors (`deterministic-demo-hash`), and a **DEMO-only** simulated identity switcher (`X-Nexus-User-Id`). Missing or unknown identities return `401` and never default to Platform Administrator.
- **LIVE Mode (fail-closed):** Strictly rejects `X-Nexus-User-Id`, refuses startup (or returns HTTP `503`) unless a verified `AuthProvider`, connected PostgreSQL repository, and `GEMINI_API_KEY` are configured, never seeds demo data, and requires real Gemini query/document embeddings (`gemini-embedding-2`) with model/dimension compatibility checks.

## Features
- **Overview Dashboard**: Authorization-filtered KPIs, Recharts analytics (demo baselines only in DEMO mode), and recent activity.
- **Knowledge Base**: Create/delete knowledge bases (RBAC + department/classification scoped), upload (`.txt`, `.md`, `.csv`, `.json`), honest rejection of binary `.pdf`/`.docx`, 9-stage ingestion pipeline inspector, atomic mode-aware re-indexing, and metadata views (list endpoints omit `rawText`).
- **AI Assistant (RAG)**: 3-pane workspace with owner-scoped conversations, grounded Markdown answers, citations restricted strictly to retrieved authorized chunks, retrieval trace metadata, and prompt-injection screening.
- **Semantic Search**: Centralized hybrid, keyword (BM25), and vector search with model/dimension compatibility enforcement, transparent optional lexical fallback flag, and snippet highlighting.
- **AI Agents**: Bounded agent orchestrator with pre-read authorization checks on target documents, centralized retrieval, tool allowlists, ownership checks, and human approval gates.
- **Model Evaluation**: Dataset management and benchmark runner executed strictly in the authenticated caller's authorization scope.
- **AI Observability**: Role-restricted (`Platform Administrator`, `Security Auditor`, `AI Operator`) traces, latencies, and cost estimates excluding raw prompts/documents.
- **AI Governance**: Role-restricted risk findings register, approval log, and interactive PII/prompt-injection scanner (advisory only; does not certify regulatory compliance).
- **Audit Logs & Settings**: Role-restricted audit trail (`Platform Administrator`, `Security Auditor`) with CSV export; global settings writes restricted strictly to `Platform Administrator` with safe mode-transition checks (no browser API key storage).

## Quick Start
```bash
npm install
npm test          # Run unit + real HTTP API integration tests
npm run lint      # TypeScript type-check
npm run build     # Build Vite frontend + bundled Express server
npm run dev       # Start dev server on http://localhost:3000
```

## Architecture & Deployment
See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the architecture diagram, Implemented vs Simulated vs Planned matrix, LIVE deployment requirements, RAG embedding behavior, and known limitations.

- **Database Blueprint**: `database/migrations/001_init_pgvector.sql`
- **Backend Host**: Google Cloud Run (`npm run build && npm start`)
- **Static Frontend Demo**: GitHub Pages compatible via `HashRouter`

## Environment Variables
Copy `.env.example` to `.env` for local runs. Never commit secrets.
- `GEMINI_API_KEY`: Server-side key for live Gemini calls (never exposed to browser).
- `APP_MODE`: `DEMO` (default) or `LIVE`.
- `ENABLE_DEMO_IDENTITY`: Enables DEMO-only `X-Nexus-User-Id` switcher in `DEMO` mode (ignored in `LIVE` mode).
- `ALLOW_RUNTIME_MODE_SWITCH`: Controls whether `PUT /api/settings` may switch modes when requirements are met (default `false`).
- `ALLOW_LEXICAL_FALLBACK_IN_LIVE`: Permits explicit opt-in BM25 fallback when LIVE embeddings are unavailable (default `false`).
- `LIVE_FAIL_CLOSED_STARTUP`: Refuses server boot in `LIVE` mode if requirements are missing (default `true`).
- `DATABASE_URL`: Optional PostgreSQL + `pgvector` connection string (reported honestly as `configured`, not `connected`, until a live `pg` driver adapter is bound).
- `ALLOWED_ORIGINS`: Optional comma-separated CORS origin allowlist.
