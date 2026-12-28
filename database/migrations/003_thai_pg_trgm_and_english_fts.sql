-- =============================================================================
-- NexusAI Knowledge Hub — Migration 003: Thai pg_trgm Search + English FTS
-- Safe, idempotent upgrade path for existing databases (preserves all rows).
-- - Enables pg_trgm and adds a GIN trigram index for Thai & substring search
-- - Keeps/restores English stemming FTS ('english') on document_chunks.tsv
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Ensure document_chunks.tsv uses the 'english' text search configuration.
-- Skips rebuilding if the generated column already uses 'english'.
DO $$
DECLARE
  current_expr TEXT;
BEGIN
  SELECT generation_expression
    INTO current_expr
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name = 'document_chunks'
     AND column_name = 'tsv';

  IF current_expr IS NULL OR lower(current_expr) NOT LIKE '%english%' THEN
    DROP INDEX IF EXISTS idx_chunks_tsv_gin;
    ALTER TABLE document_chunks DROP COLUMN IF EXISTS tsv;
    ALTER TABLE document_chunks
      ADD COLUMN tsv tsvector GENERATED ALWAYS AS (
        to_tsvector(
          'english',
          coalesce(document_title, '') || ' ' || coalesce(section, '') || ' ' || coalesce(content, '')
        )
      ) STORED;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin
  ON document_chunks USING gin (tsv);

-- GIN trigram index for indexed Thai and multilingual substring matching via pg_trgm.
CREATE INDEX IF NOT EXISTS idx_chunks_trgm_gin
  ON document_chunks
  USING gin (
    (coalesce(document_title, '') || ' ' || coalesce(section, '') || ' ' || coalesce(content, '')) gin_trgm_ops
  );

INSERT INTO schema_migrations (version, name)
VALUES ('003', '003_thai_pg_trgm_and_english_fts')
ON CONFLICT (version) DO NOTHING;
