-- 006_auth_pagination_indexes.sql
-- Idempotent Phase 3 Part B performance & authorization indexes
-- NOTE: CREATE INDEX CONCURRENTLY cannot run inside a transaction block in PostgreSQL.
-- The migration runner executes statements outside transaction blocks when CONCURRENTLY is requested.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_live_updated
  ON documents (is_demo_data, updated_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_kb_dept_class_status
  ON documents (knowledge_base_id, department, classification, processing_status)
  WHERE is_demo_data = FALSE;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversations_live_updated
  ON conversations (is_demo_data, updated_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_runs_live_started
  ON agent_executions (is_demo_data, started_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_runs_pending_approval
  ON agent_executions (started_at DESC, id DESC)
  WHERE is_demo_data = FALSE AND pending_approval IS NOT NULL;

INSERT INTO schema_migrations (version, name)
VALUES ('006', '006_auth_pagination_indexes')
ON CONFLICT (version) DO NOTHING;
