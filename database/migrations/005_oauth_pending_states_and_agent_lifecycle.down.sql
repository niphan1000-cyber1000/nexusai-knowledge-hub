-- Rollback for Migration 005
DROP INDEX IF EXISTS idx_oauth_pending_states_expires;
DROP TABLE IF EXISTS oauth_pending_states;
ALTER TABLE agent_executions DROP COLUMN IF EXISTS failure_reason;
DELETE FROM schema_migrations WHERE version = '005';
