-- =============================================================================
-- NexusAI Knowledge Hub — Migration 002: Full Enterprise PostgreSQL + pgvector Schema
-- Order: Run after pgvector & pgcrypto extensions are available (idempotent).
-- Note: Uses TEXT primary keys so both UUID strings and prefixed application IDs work cleanly.
-- Embedding dimension: 768 (adjust vector(768) if EMBEDDING_DIMENSIONS env var differs, then rebuild HNSW index).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 0. Migration tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Users and external identity references
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  external_subject TEXT UNIQUE,
  issuer TEXT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (
    role IN (
      'Platform Administrator',
      'Knowledge Manager',
      'Department User',
      'Security Auditor',
      'AI Operator'
    )
  ),
  department TEXT NOT NULL,
  allowed_departments TEXT[] NOT NULL DEFAULT '{}',
  max_classification TEXT NOT NULL CHECK (
    max_classification IN ('Public', 'Internal', 'Confidential', 'Restricted')
  ),
  is_simulated_identity BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_issuer_subject
  ON users (issuer, external_subject)
  WHERE external_subject IS NOT NULL;

-- 2. Knowledge bases
CREATE TABLE IF NOT EXISTS knowledge_bases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (
    classification IN ('Public', 'Internal', 'Confidential', 'Restricted')
  ),
  owner TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  embedding_model TEXT NOT NULL DEFAULT 'gemini-embedding-2',
  embedding_dimensions INTEGER NOT NULL DEFAULT 768 CHECK (embedding_dimensions > 0),
  vector_backend TEXT NOT NULL DEFAULT 'pgvector',
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kb_auth
  ON knowledge_bases (department, classification, is_demo_data);

-- 3. Documents
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  tags TEXT[] NOT NULL DEFAULT '{}',
  owner TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  classification TEXT NOT NULL CHECK (
    classification IN ('Public', 'Internal', 'Confidential', 'Restricted')
  ),
  file_type TEXT NOT NULL CHECK (file_type IN ('txt', 'md', 'csv', 'json', 'pdf', 'docx')),
  file_name TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes >= 0),
  version TEXT NOT NULL DEFAULT 'v1.0',
  source_reference TEXT NOT NULL,
  processing_status TEXT NOT NULL CHECK (
    processing_status IN ('Uploaded', 'Validating', 'Extracting', 'Chunking', 'Embedding', 'Indexed', 'Failed')
  ),
  processing_progress INTEGER NOT NULL DEFAULT 0 CHECK (processing_progress BETWEEN 0 AND 100),
  error_message TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  embedding_model TEXT,
  embedding_dimensions INTEGER CHECK (embedding_dimensions IS NULL OR embedding_dimensions > 0),
  content_preview TEXT NOT NULL DEFAULT '',
  raw_text TEXT,
  pipeline JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_documents_kb_status
  ON documents (knowledge_base_id, processing_status);
CREATE INDEX IF NOT EXISTS idx_documents_auth
  ON documents (department, classification, is_demo_data);

-- 4. Document chunks & pgvector embeddings
CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  document_title TEXT NOT NULL,
  department TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (
    classification IN ('Public', 'Internal', 'Confidential', 'Restricted')
  ),
  file_type TEXT NOT NULL,
  source_reference TEXT NOT NULL,
  section TEXT,
  page_number INTEGER,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  content TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0 CHECK (token_estimate >= 0),
  -- Fixed vector dimensionality matching EMBEDDING_DIMENSIONS (default 768 for gemini-embedding-2)
  embedding vector(768) NOT NULL,
  embedding_source TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_dimensions INTEGER NOT NULL CHECK (embedding_dimensions = 768),
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(document_title, '') || ' ' || coalesce(section, '') || ' ' || coalesce(content, ''))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (document_id, chunk_index)
);

-- HNSW cosine similarity index for fast authorized vector retrieval
CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON document_chunks USING hnsw (embedding vector_cosine_ops);

-- GIN full-text index for hybrid keyword/vector retrieval
CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin
  ON document_chunks USING gin (tsv);

-- Composite authorization & model separation index
CREATE INDEX IF NOT EXISTS idx_chunks_auth_model
  ON document_chunks (is_demo_data, embedding_model, department, classification, knowledge_base_id);

-- 5. Conversations
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  knowledge_base_id TEXT NOT NULL DEFAULT 'all',
  department_filter TEXT NOT NULL DEFAULT 'All',
  model TEXT NOT NULL,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_owner_updated
  ON conversations (owner_id, updated_at DESC);

-- 6. Messages
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  retrieval_details JSONB,
  feedback TEXT CHECK (feedback IS NULL OR feedback IN ('up', 'down')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at ASC);

-- 7. Citations
CREATE TABLE IF NOT EXISTS citations (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  chunk_id TEXT,
  document_id TEXT,
  document_title TEXT NOT NULL,
  department TEXT NOT NULL,
  section TEXT,
  page_number INTEGER,
  source_reference TEXT NOT NULL,
  snippet TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  score_method TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_citations_message
  ON citations (message_id);

-- 8. Agent executions (with conditional atomic approval fields)
CREATE TABLE IF NOT EXISTS agent_executions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  department TEXT,
  objective TEXT NOT NULL,
  target_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (
    status IN ('Pending', 'Running', 'Waiting for approval', 'Completed', 'Failed', 'Cancelled')
  ),
  mode TEXT NOT NULL CHECK (mode IN ('DEMO', 'LIVE')),
  is_simulated BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  steps_used INTEGER NOT NULL DEFAULT 0,
  max_steps INTEGER NOT NULL DEFAULT 8,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  final_output TEXT NOT NULL DEFAULT '',
  severity_estimate TEXT,
  pending_approval JSONB,
  approval_decision TEXT CHECK (approval_decision IS NULL OR approval_decision IN ('Approved', 'Rejected')),
  approval_decided_by TEXT,
  approval_decided_at TIMESTAMPTZ,
  approval_decision_note TEXT,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_owner_started
  ON agent_executions (owner_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status
  ON agent_executions (status);

-- 9. Evaluation datasets
CREATE TABLE IF NOT EXISTS evaluation_datasets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  knowledge_base_id TEXT NOT NULL DEFAULT 'all',
  test_cases JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Evaluation runs
CREATE TABLE IF NOT EXISTS evaluation_runs (
  id TEXT PRIMARY KEY,
  dataset_id TEXT REFERENCES evaluation_datasets(id) ON DELETE SET NULL,
  dataset_name TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  model TEXT NOT NULL,
  evaluation_method TEXT NOT NULL,
  pass_threshold DOUBLE PRECISION NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  total_cases INTEGER NOT NULL DEFAULT 0,
  passed_cases INTEGER NOT NULL DEFAULT 0,
  pass_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
  aggregate JSONB NOT NULL DEFAULT '{}'::jsonb,
  results JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_completed
  ON evaluation_runs (completed_at DESC);

-- 11. Governance findings
CREATE TABLE IF NOT EXISTS governance_findings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  area TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('Informational', 'Low', 'Medium', 'High', 'Critical')),
  status TEXT NOT NULL CHECK (status IN ('Open', 'In Remediation', 'Mitigated', 'Accepted Risk')),
  description TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  resource_ref TEXT,
  owner TEXT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. AI request traces (no raw prompt or document body columns)
CREATE TABLE IF NOT EXISTS ai_traces (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  operation_type TEXT NOT NULL,
  model_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Success', 'Blocked', 'Error')),
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  retrieval_duration_ms INTEGER NOT NULL DEFAULT 0,
  generation_duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  usage_type TEXT NOT NULL,
  stages JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_summary TEXT,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_ai_traces_timestamp
  ON ai_traces (timestamp DESC);

-- 13. Audit events (sanitized metadata only)
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('Informational', 'Low', 'Medium', 'High', 'Critical')),
  outcome TEXT NOT NULL CHECK (outcome IN ('Success', 'Denied', 'Failed', 'Pending')),
  correlation_id TEXT NOT NULL,
  sanitized_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_demo_data BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp
  ON audit_events (timestamp DESC);

-- 14. Application settings (single row 'workspace')
CREATE TABLE IF NOT EXISTS application_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schema_migrations (version, name)
VALUES ('002', '002_full_enterprise_schema')
ON CONFLICT (version) DO NOTHING;
