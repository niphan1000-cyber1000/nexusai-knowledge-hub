-- =============================================================================
-- NexusAI Knowledge Hub — Migration 004: Encrypted OIDC Sessions & Retention
-- Safe, idempotent upgrade path for existing databases (preserves all rows).
-- - Adds oidc_sessions table storing HMAC-hashed session IDs and AES-256-GCM
--   encrypted OIDC bearer/access tokens (never plaintext).
-- =============================================================================

CREATE TABLE IF NOT EXISTS oidc_sessions (
  session_id_hash TEXT PRIMARY KEY,
  user_id TEXT,
  token_ciphertext TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  max_expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oidc_sessions_expiry
  ON oidc_sessions (max_expires_at, last_active_at);

CREATE INDEX IF NOT EXISTS idx_oidc_sessions_user_id
  ON oidc_sessions (user_id)
  WHERE user_id IS NOT NULL;

INSERT INTO schema_migrations (version, name)
VALUES ('004', '004_oidc_sessions_and_retention')
ON CONFLICT (version) DO NOTHING;
