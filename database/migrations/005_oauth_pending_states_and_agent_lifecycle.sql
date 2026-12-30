-- =============================================================================
-- NexusAI Knowledge Hub — Migration 005: Distributed OAuth PKCE States & Agent Failure Reasons
-- Safe, idempotent upgrade path for existing databases (preserves all rows).
-- - Adds oauth_pending_states for multi-instance / restart-safe OIDC PKCE state
--   with hashed state keys, AES-256-GCM encrypted code_verifier, and TTL cleanup.
-- - Adds failure_reason column on agent_executions for sanitized failure reporting.
-- =============================================================================

CREATE TABLE IF NOT EXISTS oauth_pending_states (
  state_hash TEXT PRIMARY KEY,
  nonce_hash TEXT NOT NULL,
  code_verifier_ciphertext TEXT NOT NULL,
  oidc_nonce TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_pending_states_expires
  ON oauth_pending_states (expires_at);

ALTER TABLE agent_executions
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;

INSERT INTO schema_migrations (version, name)
VALUES ('005', '005_oauth_pending_states_and_agent_lifecycle')
ON CONFLICT (version) DO NOTHING;
