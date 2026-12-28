-- =============================================================================
-- NexusAI Knowledge Hub — Rollback for Migration 002
-- WARNING: Destructive! Drops all enterprise tables and data in reverse FK order.
-- Always capture a pg_dump backup before executing in any environment with data.
-- =============================================================================

DROP TABLE IF EXISTS application_settings;
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS ai_traces;
DROP TABLE IF EXISTS governance_findings;
DROP TABLE IF EXISTS evaluation_runs;
DROP TABLE IF EXISTS evaluation_datasets;
DROP TABLE IF EXISTS agent_executions;
DROP TABLE IF EXISTS citations;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS conversations;
DROP TABLE IF EXISTS document_chunks;
DROP TABLE IF EXISTS documents;
DROP TABLE IF EXISTS knowledge_bases;
DROP TABLE IF EXISTS users;

DELETE FROM schema_migrations WHERE version = '002';
