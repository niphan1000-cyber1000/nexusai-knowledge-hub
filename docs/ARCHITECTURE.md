# NexusAI Knowledge Hub — Architecture & Readiness

## System Overview

```mermaid
flowchart LR
  UI[React + TypeScript + Vite SPA] -->|REST JSON| API[Express API Server]
  API --> SEC[Zod + Rate Limit + Prompt Injection + PII Guard]
  SEC --> AUTH[Authorization Filter: Dept & Classification]
  AUTH --> RET[Hybrid Retriever: BM25 + Vector Cosine + Reranker]
  RET --> REPO[(DemoRepository / Planned PostgreSQL pgvector)]
  SEC --> ING[Ingestion Pipeline: TXT/MD/CSV/JSON]
  ING --> REPO
  AUTH --> AG[Bounded AI Agent Orchestrator]
  AG --> HITL[Human Approval Gate]
  API --> GEM[Server-Side @google/genai Client]
  API --> OBS[Sanitized Traces & Audit Log]
```

## Implemented vs Simulated vs Planned

| Capability | Current Status | Notes |
| --- | --- | --- |
| 10-page Dark Enterprise UI & HashRouter | **Implemented** | Responsive sidebar, drawer, Recharts, Markdown rendering |
| Express REST API + Zod validation + Rate limit | **Implemented** | Consistent `{ error: { code, message, requestId } }` schema |
| Document Ingestion (`.txt`, `.md`, `.csv`, `.json`) | **Implemented** | Real text extraction, normalization, chunking, metadata |
| Document Ingestion (`.pdf`, `.docx`) | **Not implemented** | Honestly rejected with `Failed` status and explanation |
| Hybrid Retrieval (BM25 + Reranker) | **Implemented** | Real lexical BM25 and overlap reranking with auth filtering |
| Vector Similarity Search | **Simulated (DEMO) / Interface Ready** | Uses deterministic hash vectors in DEMO; `gemini-embedding-2` wrapper ready for LIVE |
| Gemini RAG Chat (`gemini-helium`) | **Server-side Wired** | Uses `ai.interactions.create` when `GEMINI_API_KEY` is configured; deterministic demo synthesis otherwise |
| PostgreSQL + pgvector persistence | **Planned** | Preview uses in-memory `DemoRepository`; SQL migration provided in `database/migrations/001_init_pgvector.sql` |
| Enterprise SSO / OIDC Auth | **Simulated** | Header-based simulated user switcher for demo RBAC testing; do not rely on it in production |
| Governance & Compliance | **Advisory Tools Only** | Does not certify SOC 2, ISO 27001, GDPR, or PDPA compliance |

## Production Readiness Checklist
- Replace `DemoRepository` with PostgreSQL + `pgvector` repository adapter.
- Replace simulated identity header with verified OIDC / Firebase Auth JWT middleware.
- Add server-side PDF/DOCX extraction worker running in an isolated sandbox.
- Configure `ALLOWED_ORIGINS`, `DATABASE_URL`, and `GEMINI_API_KEY` in Cloud Run secret manager.
- Export structured OpenTelemetry traces with raw prompts redacted.
