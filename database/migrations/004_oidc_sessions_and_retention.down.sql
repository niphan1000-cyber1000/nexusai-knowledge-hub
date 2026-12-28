-- Rollback Migration 004: Drop oidc_sessions table and remove version 004 record.
DROP INDEX IF EXISTS idx_oidc_sessions_user_id;
DROP INDEX IF EXISTS idx_oidc_sessions_expiry;
DROP TABLE IF EXISTS oidc_sessions;
DELETE FROM schema_migrations WHERE version = '004';
