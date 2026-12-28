-- Rollback Migration 003: remove trigram index and migration record.
-- Keeps document_chunks.tsv intact with the 'english' FTS configuration.
DROP INDEX IF EXISTS idx_chunks_trgm_gin;
DELETE FROM schema_migrations WHERE version = '003';
