-- 006_auth_pagination_indexes.down.sql
-- Rollback script for migration 006

DROP INDEX CONCURRENTLY IF EXISTS idx_documents_live_updated;
DROP INDEX CONCURRENTLY IF EXISTS idx_documents_kb_dept_class_status;
DROP INDEX CONCURRENTLY IF EXISTS idx_conversations_live_updated;
DROP INDEX CONCURRENTLY IF EXISTS idx_agent_runs_live_started;
DROP INDEX CONCURRENTLY IF EXISTS idx_agent_runs_pending_approval;

DELETE FROM schema_migrations WHERE version = '006';
