# NexusAI Knowledge Hub

**Turn Enterprise Knowledge Into Intelligence.**

NexusAI Knowledge Hub is an enterprise AI knowledge intelligence platform built with React, TypeScript, Tailwind CSS, Express.js, Zod, Recharts, and the server-side `@google/genai` SDK.

## Features
- **Overview Dashboard**: 12 executive KPIs, 6 Recharts analytics views, and recent operational panels.
- **Knowledge Base**: Create/delete knowledge bases, drag-and-drop upload (`.txt`, `.md`, `.csv`, `.json`), honest rejection of unsupported binary formats (`.pdf`, `.docx`), 9-stage ingestion pipeline inspector, re-indexing, and metadata views.
- **AI Assistant (RAG)**: 3-pane workspace with conversation history, grounded Markdown answers, verifiable citations, retrieval pipeline trace, feedback, and prompt-injection protection.
- **Semantic Search**: Hybrid, Keyword (BM25), and Vector search modes with tunable Top-K, threshold, hybrid weight, reranking, and snippet highlighting.
- **AI Agents**: Bounded Knowledge Research, Document Analysis, IT Support, and Policy Compliance agents with tool allowlists, execution timelines, and human approval gates.
- **Model Evaluation**: Dataset management, benchmark runner, exportable JSON datasets, and transparent heuristic metric breakdowns.
- **AI Observability**: Request traces, stage waterfalls, token/cost estimates, and configurable pricing.
- **AI Governance**: Interactive PII & prompt-injection scanner, risk findings register, and human approval log (explicitly disclaims regulatory certification).
- **Audit Logs & Settings**: Filterable sanitized audit trail with CSV export and mode/model/retrieval/security configuration (no browser API key storage).

## Quick Start
```bash
npm install
npm test          # Run unit tests for security, retrieval, auth, and evaluation
npm run lint      # TypeScript type-check
npm run build     # Build Vite frontend + bundled Express server
npm run dev       # Start dev server on http://localhost:3000
```

## Architecture & Deployment
See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the Mermaid architecture diagram, honest Implemented vs Simulated matrix, and production readiness checklist.

- **Database Blueprint**: `database/migrations/001_init_pgvector.sql`
- **Backend Host**: Google Cloud Run (`npm run build && npm start`)
- **Static Frontend Demo**: GitHub Pages compatible via `HashRouter`

## Environment Variables
Copy `.env.example` to `.env` for local runs. Never commit secrets.
- `GEMINI_API_KEY`: Server-side key for live Gemini calls (never exposed to browser).
- `APP_MODE`: `DEMO` (default) or `LIVE`.
- `DATABASE_URL`: Optional PostgreSQL + pgvector connection string.
- `ALLOWED_ORIGINS`: Optional comma-separated CORS allowlist.
