/**
 * Production-oriented PostgreSQL + pgvector implementation of KnowledgeRepository.
 * Uses node-postgres (`pg`), connection pooling, strictly parameterized SQL,
 * explicit transactions, typed row mapping, conditional atomic approval updates,
 * and honest dependency health verification.
 *
 * Never silently falls back to in-memory storage or returns fabricated empty arrays
 * when the database cannot be reached or fails.
 */
import crypto from 'node:crypto';
import { Pool } from 'pg';
import type {
  AIRequestTrace,
  AgentExecution,
  AgentExecutionSummary,
  ApplicationSettings,
  AuditEvent,
  AuditLogQueryResult,
  Citation,
  Conversation,
  DataClassification,
  Department,
  DocumentChunk,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  GovernanceFinding,
  IntegrationCheck,
  KnowledgeBase,
  PagedResult,
  RetentionPurgePreview,
  RetrievalParams,
  RetrievalResult,
  User,
  UserRole,
} from '../../shared/types';
import { DEFAULT_SETTINGS } from '../data/seed';
import {
  type AuthorizationScope,
  CLASSIFICATION_RANK,
  clampPagination,
  sanitizeMetadataForLog,
} from '../core/security';
import { extractSnippet, extractThaiSearchTerms, LIVE_EMBEDDING_MODEL } from '../core/retrieval';
import {
  type PoolClientLike,
  type PoolLike,
  verifyDatabaseSchema,
} from './migrations';
import {
  hasAnyScopeAccess,
  normalizeRetentionPolicy,
  type AgentExecutionSummaryWithRefs,
  type AuditEventInput,
  type AuditLogQuery,
  type AuthorizationMaps,
  type AuthorizedDocumentStats,
  type ConversationSummaryWithRefs,
  type DocumentListFilters,
  type HybridDbSearchResult,
  type KnowledgeRepository,
  type OAuthPendingStateRecord,
  type OidcSessionRecord,
  type PaginationParams,
  type RetentionPolicyDays,
  type RetentionPurgeResult,
} from './repository';

export interface PostgresRepositoryOptions {
  databaseUrl?: string;
  pool?: PoolLike;
  expectedEmbeddingModel?: string;
  expectedEmbeddingDimensions?: number;
  connectionTimeoutMs?: number;
}

function makeDbError(message: string, code = 'DATABASE_UNAVAILABLE', status = 503): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
}

const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const CHUNK_TRGM_EXPR = "(coalesce(c.document_title, '') || ' ' || coalesce(c.section, '') || ' ' || coalesce(c.content, ''))";
const DOCUMENT_SUMMARY_COLUMNS =
  'd.id, d.knowledge_base_id, d.title, d.description, d.department, d.category, d.tags, d.owner, d.owner_id, d.classification, d.file_type, d.file_name, d.file_size_bytes, d.version, d.source_reference, d.processing_status, d.processing_progress, d.error_message, d.chunk_count, d.embedding_model, d.embedding_dimensions, d.content_preview, d.pipeline, d.is_demo_data, d.created_at, d.updated_at';

function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function formatPgVector(vector: number[]): string {
  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(vector[i])) {
      throw makeDbError(`Embedding vector contains non-finite value at index ${i}.`, 'EMBEDDING_INVALID_RESPONSE', 400);
    }
  }
  return `[${vector.join(',')}]`;
}

function allowedClassificationsFor(max: DataClassification): DataClassification[] {
  const rank = CLASSIFICATION_RANK[max];
  return (Object.keys(CLASSIFICATION_RANK) as DataClassification[]).filter(
    (c) => CLASSIFICATION_RANK[c] <= rank,
  );
}

function safeAllowedDepartments(user: User): Department[] {
  if (user.role === 'Platform Administrator' || user.role === 'Security Auditor') {
    return [
      'Information Technology',
      'Cybersecurity',
      'Human Resources',
      'Finance',
      'Legal and Compliance',
      'Operations',
      'Engineering',
      'Procurement',
      'Customer Support',
    ];
  }
  return user.allowedDepartments;
}

function mapUserRow(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    role: row.role as UserRole,
    department: row.department as Department,
    allowedDepartments: Array.isArray(row.allowed_departments) ? (row.allowed_departments as Department[]) : [],
    maxClassification: row.max_classification as DataClassification,
    isSimulatedIdentity: Boolean(row.is_simulated_identity),
  };
}

function mapKbRow(row: Record<string, unknown>): KnowledgeBase {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    department: row.department as Department,
    classification: row.classification as DataClassification,
    owner: String(row.owner),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    documentCount: Number(row.document_count ?? 0),
    chunkCount: Number(row.chunk_count ?? 0),
    embeddingModel: String(row.embedding_model ?? LIVE_EMBEDDING_MODEL),
    embeddingDimensions: row.embedding_dimensions ? Number(row.embedding_dimensions) : undefined,
    vectorBackend: 'pgvector',
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapDocumentRow(row: Record<string, unknown>): DocumentRecord {
  return {
    id: String(row.id),
    knowledgeBaseId: String(row.knowledge_base_id),
    title: String(row.title),
    description: String(row.description ?? ''),
    department: row.department as Department,
    category: String(row.category ?? 'General'),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    owner: String(row.owner),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    classification: row.classification as DataClassification,
    fileType: row.file_type as DocumentRecord['fileType'],
    fileName: String(row.file_name),
    fileSizeBytes: Number(row.file_size_bytes ?? 0),
    version: String(row.version ?? 'v1.0'),
    uploadTimestamp: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    processingStatus: row.processing_status as DocumentRecord['processingStatus'],
    processingProgress: Number(row.processing_progress ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    chunkCount: Number(row.chunk_count ?? 0),
    embeddingModel: row.embedding_model ? String(row.embedding_model) : undefined,
    embeddingDimensions: row.embedding_dimensions ? Number(row.embedding_dimensions) : undefined,
    sourceReference: String(row.source_reference),
    contentPreview: String(row.content_preview ?? ''),
    rawText: row.raw_text != null ? String(row.raw_text) : undefined,
    pipeline: Array.isArray(row.pipeline) ? (row.pipeline as DocumentRecord['pipeline']) : [],
    isDemoData: Boolean(row.is_demo_data),
  };
}

function parsePgVectorString(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw.map(Number);
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^\[|\]$/g, '');
    if (!trimmed) return [];
    return trimmed.split(',').map((n) => Number(n));
  }
  return [];
}

function mapChunkRow(row: Record<string, unknown>): DocumentChunk {
  const embedding = parsePgVectorString(row.embedding);
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    knowledgeBaseId: String(row.knowledge_base_id),
    documentTitle: String(row.document_title),
    department: row.department as Department,
    classification: row.classification as DataClassification,
    fileType: row.file_type as DocumentChunk['fileType'],
    sourceReference: String(row.source_reference),
    section: row.section ? String(row.section) : undefined,
    pageNumber: row.page_number != null ? Number(row.page_number) : undefined,
    chunkIndex: Number(row.chunk_index ?? 0),
    text: String(row.content),
    tokenEstimate: Number(row.token_estimate ?? 0),
    embedding,
    embeddingSource: row.embedding_source as DocumentChunk['embeddingSource'],
    embeddingModel: String(row.embedding_model),
    embeddingDimensions: Number(row.embedding_dimensions ?? embedding.length),
    isDemoData: Boolean(row.is_demo_data),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  };
}

function mapAgentExecutionRow(row: Record<string, unknown>): AgentExecution {
  const pendingRaw = row.pending_approval as AgentExecution['pendingApproval'] | null;
  const pendingApproval = pendingRaw
    ? {
        ...pendingRaw,
        ...(row.approval_decision ? { decision: row.approval_decision as 'Approved' | 'Rejected' } : {}),
        ...(row.approval_decided_by ? { decidedBy: String(row.approval_decided_by) } : {}),
        ...(row.approval_decided_at
          ? { decidedAt: new Date(row.approval_decided_at as string | Date).toISOString() }
          : {}),
        ...(row.approval_decision_note != null ? { decisionNote: String(row.approval_decision_note) } : {}),
      }
    : undefined;

  return {
    id: String(row.id),
    agentId: row.agent_id as AgentExecution['agentId'],
    agentName: String(row.agent_name),
    ownerId: row.owner_id ? String(row.owner_id) : '',
    department: row.department ? (row.department as Department) : undefined,
    objective: String(row.objective),
    targetDocumentId: row.target_document_id ? String(row.target_document_id) : undefined,
    status: row.status as AgentExecution['status'],
    mode: row.mode as AgentExecution['mode'],
    isSimulated: Boolean(row.is_simulated),
    startedAt: new Date(row.started_at as string | Date).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at as string | Date).toISOString() : undefined,
    durationMs: Number(row.duration_ms ?? 0),
    stepsUsed: Number(row.steps_used ?? 0),
    maxSteps: Number(row.max_steps ?? 8),
    steps: Array.isArray(row.steps) ? (row.steps as AgentExecution['steps']) : [],
    citations: Array.isArray(row.citations) ? (row.citations as Citation[]) : [],
    finalOutput: String(row.final_output ?? ''),
    failureReason: row.failure_reason ? String(row.failure_reason) : undefined,
    severityEstimate: row.severity_estimate ? (row.severity_estimate as AgentExecution['severityEstimate']) : undefined,
    pendingApproval,
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapGovernanceRow(row: Record<string, unknown>): GovernanceFinding {
  return {
    id: String(row.id),
    title: String(row.title),
    area: row.area as GovernanceFinding['area'],
    riskLevel: row.risk_level as GovernanceFinding['riskLevel'],
    status: row.status as GovernanceFinding['status'],
    description: String(row.description),
    recommendation: String(row.recommendation),
    resourceRef: String(row.resource_ref ?? ''),
    owner: String(row.owner),
    detectedAt: new Date(row.detected_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapEvalDatasetRow(row: Record<string, unknown>): EvaluationDataset {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    knowledgeBaseId: String(row.knowledge_base_id ?? 'all'),
    testCases: Array.isArray(row.test_cases) ? (row.test_cases as EvaluationDataset['testCases']) : [],
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapEvalRunRow(row: Record<string, unknown>): EvaluationRun {
  return {
    id: String(row.id),
    datasetId: String(row.dataset_id ?? ''),
    datasetName: String(row.dataset_name),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    model: String(row.model),
    evaluationMethod: row.evaluation_method as EvaluationRun['evaluationMethod'],
    passThreshold: Number(row.pass_threshold),
    startedAt: new Date(row.started_at as string | Date).toISOString(),
    completedAt: new Date(row.completed_at as string | Date).toISOString(),
    totalCases: Number(row.total_cases ?? 0),
    passedCases: Number(row.passed_cases ?? 0),
    passRate: Number(row.pass_rate ?? 0),
    aggregate: (row.aggregate ?? {}) as EvaluationRun['aggregate'],
    results: Array.isArray(row.results) ? (row.results as EvaluationRun['results']) : [],
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapTraceRow(row: Record<string, unknown>): AIRequestTrace {
  return {
    id: String(row.id),
    timestamp: new Date(row.timestamp as string | Date).toISOString(),
    operationType: row.operation_type as AIRequestTrace['operationType'],
    modelName: String(row.model_name),
    status: row.status as AIRequestTrace['status'],
    totalLatencyMs: Number(row.total_latency_ms ?? 0),
    retrievalDurationMs: Number(row.retrieval_duration_ms ?? 0),
    generationDurationMs: Number(row.generation_duration_ms ?? 0),
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    totalTokens: Number(row.total_tokens ?? 0),
    estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
    usageType: row.usage_type as AIRequestTrace['usageType'],
    stages: Array.isArray(row.stages) ? (row.stages as AIRequestTrace['stages']) : [],
    errorSummary: row.error_summary ? String(row.error_summary) : undefined,
    isDemoData: Boolean(row.is_demo_data),
  };
}

function mapAuditRow(row: Record<string, unknown>): AuditEvent {
  return {
    id: String(row.id),
    timestamp: new Date(row.timestamp as string | Date).toISOString(),
    actor: String(row.actor),
    actorRole: row.actor_role as AuditEvent['actorRole'],
    action: String(row.action),
    resourceType: row.resource_type as AuditEvent['resourceType'],
    resourceId: String(row.resource_id),
    severity: row.severity as AuditEvent['severity'],
    outcome: row.outcome as AuditEvent['outcome'],
    correlationId: String(row.correlation_id),
    sanitizedMetadata: (row.sanitized_metadata ?? {}) as Record<string, string | number | boolean>,
    isDemoData: Boolean(row.is_demo_data),
  };
}

export class PostgresRepository implements KnowledgeRepository {
  readonly backendName = 'pgvector' as const;
  readonly containsDemoSeedData = false;

  private readonly pool: PoolLike | null;
  private readonly databaseUrl: string | undefined;
  private readonly expectedEmbeddingModel: string;
  private readonly expectedEmbeddingDimensions: number;
  private lastVerifiedConnected = false;

  constructor(options: PostgresRepositoryOptions = {}) {
    this.databaseUrl = options.databaseUrl?.trim() || undefined;
    this.expectedEmbeddingModel = options.expectedEmbeddingModel ?? LIVE_EMBEDDING_MODEL;
    this.expectedEmbeddingDimensions = options.expectedEmbeddingDimensions ?? 768;

    if (options.pool) {
      this.pool = options.pool;
    } else if (this.databaseUrl) {
      this.pool = new Pool({
        connectionString: this.databaseUrl,
        max: 15,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
      }) as unknown as PoolLike;
    } else {
      this.pool = null;
    }
  }

  private requirePool(): PoolLike {
    if (!this.pool) {
      throw makeDbError(
        'PostgreSQL DATABASE_URL is not configured. LIVE persistence cannot execute without a database connection.',
        'DATABASE_UNCONFIGURED',
        503,
      );
    }
    return this.pool;
  }

  private async runQuery<T = Record<string, unknown>>(text: string, values?: unknown[]) {
    const pool = this.requirePool();
    try {
      return await pool.query<T>(text, values);
    } catch (err) {
      if ((err as { status?: number; code?: string }).status && (err as { code?: string }).code?.startsWith('EMBEDDING_')) {
        throw err;
      }
      this.lastVerifiedConnected = false;
      const msg = err instanceof Error ? err.message : 'Database query failed.';
      throw makeDbError(`PostgreSQL query failed: ${msg}`, 'DATABASE_ERROR', 503);
    }
  }

  async withTransaction<T>(fn: (client: PoolClientLike) => Promise<T>): Promise<T> {
    const pool = this.requirePool();
    const client = await pool.connect().catch((err) => {
      this.lastVerifiedConnected = false;
      throw makeDbError(
        `Failed to acquire PostgreSQL connection: ${err instanceof Error ? err.message : 'unknown error'}`,
        'DATABASE_UNAVAILABLE',
        503,
      );
    });
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Honest dependency readiness check:
   * Executes SELECT 1, checks pgvector extension, checks required tables & migration,
   * and verifies document_chunks.embedding dimension matches configured EMBEDDING_DIMENSIONS.
   */
  async checkHealth(): Promise<IntegrationCheck> {
    if (!this.pool) {
      this.lastVerifiedConnected = false;
      return {
        status: 'unconfigured',
        label: 'PostgreSQL Unconfigured',
        detail: 'DATABASE_URL is not configured. LIVE persistence is unavailable.',
      };
    }

    try {
      await this.pool.query('SELECT 1 AS ok');
    } catch (err) {
      this.lastVerifiedConnected = false;
      return {
        status: 'unavailable',
        label: 'Connection Failed',
        detail: `PostgreSQL connectivity check failed: ${err instanceof Error ? err.message : 'unreachable'}.`,
      };
    }

    try {
      const schema = await verifyDatabaseSchema(this.pool);
      if (!schema.pgvectorInstalled) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'pgvector Extension Missing',
          detail: 'Connected to PostgreSQL, but CREATE EXTENSION vector has not been applied.',
        };
      }
      if (!schema.pgtrgmInstalled) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'pg_trgm Extension Missing',
          detail: 'Connected to PostgreSQL, but pg_trgm has not been installed. Apply 003_thai_pg_trgm_and_english_fts.sql to enable Thai search.',
        };
      }
      if (schema.missingTables.length > 0) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'Schema Migration Required',
          detail: `Missing required tables: ${schema.missingTables.slice(0, 5).join(', ')}${schema.missingTables.length > 5 ? '...' : ''}. Apply migrations 002 through 005.`,
        };
      }
      if (!schema.migrationVersionPresent) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'Migration Version Missing',
          detail: `Missing required schema_migrations version(s): ${schema.missingMigrationVersions.join(', ')}. Apply migrations 002 through 005.`,
        };
      }
      if (schema.missingIndexes.length > 0) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'Required Indexes Missing',
          detail: `Missing required database index(es): ${schema.missingIndexes.slice(0, 5).join(', ')}${schema.missingIndexes.length > 5 ? '...' : ''}.`,
        };
      }
      if (schema.embeddingColumnDimension === null) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'Embedding Dimension Unreadable',
          detail: `Unable to determine vector dimension for document_chunks.embedding; expected vector(${this.expectedEmbeddingDimensions}).`,
        };
      }
      if (schema.embeddingColumnDimension !== this.expectedEmbeddingDimensions) {
        this.lastVerifiedConnected = false;
        return {
          status: 'degraded',
          label: 'Embedding Dimension Mismatch',
          detail: `document_chunks.embedding is vector(${schema.embeddingColumnDimension}), expected vector(${this.expectedEmbeddingDimensions}).`,
        };
      }
      this.lastVerifiedConnected = true;
      return {
        status: 'connected',
        label: `PostgreSQL + pgvector ${schema.pgvectorVersion ?? ''}`.trim(),
        detail: `Verified connectivity, pgvector + pg_trgm extensions, required tables & indexes, migrations 004/005, and vector(${this.expectedEmbeddingDimensions}) compatibility.`,
      };
    } catch (err) {
      this.lastVerifiedConnected = false;
      return {
        status: 'unavailable',
        label: 'Schema Check Failed',
        detail: err instanceof Error ? err.message : 'Unable to verify PostgreSQL schema.',
      };
    }
  }

  isConnected(): boolean {
    return this.lastVerifiedConnected;
  }

  async close(): Promise<void> {
    if (this.pool) {
      this.lastVerifiedConnected = false;
      await this.pool.end();
    }
  }

  // ---------------------------------------------------------------------------
  // Identity
  // ---------------------------------------------------------------------------
  async listDemoUsers(): Promise<User[]> {
    return [];
  }

  async getUserById(id?: string): Promise<User | null> {
    if (!id || !id.trim()) return null;
    const res = await this.runQuery('SELECT * FROM users WHERE id = $1 LIMIT 1', [id.trim()]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async resolveUserByExternalIdentity(issuer: string, subject: string): Promise<User | null> {
    const res = await this.runQuery(
      'SELECT * FROM users WHERE issuer = $1 AND external_subject = $2 LIMIT 1',
      [issuer, subject],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async upsertUser(user: User, externalSubject?: string, issuer?: string): Promise<User> {
    return this.withTransaction(async (client) => {
      const normalizedSubject = externalSubject?.trim() || null;
      const normalizedIssuer = issuer?.trim() || null;

      // 1. If external identity is present, resolve ONLY by (issuer, external_subject) — NEVER by email.
      if (normalizedIssuer && normalizedSubject) {
        const existingBySubject = await client.query(
          'SELECT * FROM users WHERE issuer = $1 AND external_subject = $2 LIMIT 1',
          [normalizedIssuer, normalizedSubject],
        );
        if (existingBySubject.rows[0]) {
          try {
            const updated = await client.query(
              `UPDATE users
                  SET name = $2,
                      email = $3,
                      role = $4,
                      department = $5,
                      allowed_departments = $6,
                      max_classification = $7,
                      is_simulated_identity = FALSE,
                      updated_at = NOW()
                WHERE id = $1
                RETURNING *`,
              [
                existingBySubject.rows[0].id,
                user.name,
                user.email,
                user.role,
                user.department,
                user.allowedDepartments,
                user.maxClassification,
              ],
            );
            return mapUserRow(updated.rows[0]);
          } catch (err) {
            const pgErr = err as { code?: string; constraint?: string };
            if (pgErr.code === '23505' && (pgErr.constraint ?? '').includes('email')) {
              throw makeDbError(
                'Email address is already bound to a different user identity. Automatic account linking by email is forbidden.',
                'OIDC_EMAIL_CONFLICT',
                409,
              );
            }
            throw err;
          }
        }
      }

      // 2. For a brand-new subject (or non-matched identity), strictly forbid automatic account linking by email.
      const existingByEmail = await client.query<{ id: string; issuer: string | null; external_subject: string | null }>(
        'SELECT id, issuer, external_subject FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [user.email],
      );
      if (existingByEmail.rows[0]) {
        const owner = existingByEmail.rows[0];
        const sameIdentity =
          (normalizedIssuer &&
            normalizedSubject &&
            owner.issuer === normalizedIssuer &&
            owner.external_subject === normalizedSubject) ||
          (!normalizedSubject && owner.id === user.id);

        if (!sameIdentity) {
          throw makeDbError(
            'Email address is already associated with a different identity subject. Automatic email-based account linking is forbidden.',
            'OIDC_EMAIL_CONFLICT',
            409,
          );
        }
      }

      // Guard against two different issuers generating the same prefixed user ID.
      let targetId = user.id;
      const existingById = await client.query<{ id: string; issuer: string | null; external_subject: string | null }>(
        'SELECT id, issuer, external_subject FROM users WHERE id = $1 LIMIT 1',
        [targetId],
      );
      if (existingById.rows[0] && normalizedSubject) {
        const row = existingById.rows[0];
        if (row.issuer !== normalizedIssuer || row.external_subject !== normalizedSubject) {
          targetId = `oidc-${crypto.randomUUID()}`;
        }
      }

      try {
        const res = await client.query(
          `INSERT INTO users (
             id, external_subject, issuer, name, email, role, department,
             allowed_departments, max_classification, is_simulated_identity, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
           ON CONFLICT (id) DO UPDATE SET
             external_subject = COALESCE(EXCLUDED.external_subject, users.external_subject),
             issuer = COALESCE(EXCLUDED.issuer, users.issuer),
             name = EXCLUDED.name,
             email = EXCLUDED.email,
             role = EXCLUDED.role,
             department = EXCLUDED.department,
             allowed_departments = EXCLUDED.allowed_departments,
             max_classification = EXCLUDED.max_classification,
             is_simulated_identity = FALSE,
             updated_at = NOW()
           RETURNING *`,
          [
            targetId,
            normalizedSubject,
            normalizedIssuer,
            user.name,
            user.email,
            user.role,
            user.department,
            user.allowedDepartments,
            user.maxClassification,
            false,
          ],
        );
        return mapUserRow(res.rows[0]);
      } catch (err) {
        const pgErr = err as { code?: string; constraint?: string };
        if (pgErr.code === '23505') {
          if ((pgErr.constraint ?? '').includes('email')) {
            throw makeDbError(
              'Email address is already associated with a different identity subject. Automatic email-based account linking is forbidden.',
              'OIDC_EMAIL_CONFLICT',
              409,
            );
          }
          throw makeDbError(
            'External subject conflicts with an existing identity record.',
            'OIDC_SUBJECT_CONFLICT',
            409,
          );
        }
        throw err;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  async getSettings(): Promise<ApplicationSettings> {
    const res = await this.runQuery<{ value: ApplicationSettings }>(
      'SELECT value FROM application_settings WHERE key = $1 LIMIT 1',
      ['workspace'],
    );
    if (!res.rows[0]) {
      const defaults = structuredClone(DEFAULT_SETTINGS);
      defaults.general.appMode = 'LIVE';
      return defaults;
    }
    return {
      ...res.rows[0].value,
      general: {
        ...res.rows[0].value.general,
        appMode: 'LIVE',
      },
      security: {
        ...DEFAULT_SETTINGS.security,
        ...(res.rows[0].value.security ?? {}),
        enforceServerSideRbac: true,
      },
    };
  }

  async updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings> {
    const current = await this.getSettings();
    const merged: ApplicationSettings = {
      general: { ...current.general, ...(patch.general ?? {}), appMode: 'LIVE' },
      aiModel: { ...current.aiModel, ...(patch.aiModel ?? {}) },
      retrieval: { ...current.retrieval, ...(patch.retrieval ?? {}) },
      security: { ...current.security, ...(patch.security ?? {}) },
    };
    await this.runQuery(
      `INSERT INTO application_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      ['workspace', JSON.stringify(merged)],
    );
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Knowledge Bases
  // ---------------------------------------------------------------------------
  async listKnowledgeBases(): Promise<KnowledgeBase[]> {
    const res = await this.runQuery(
      `SELECT kb.*,
              COALESCE(d.doc_count, 0) AS document_count,
              COALESCE(d.chunk_count, 0) AS chunk_count
         FROM knowledge_bases kb
         LEFT JOIN (
           SELECT knowledge_base_id,
                  COUNT(*)::int AS doc_count,
                  COALESCE(SUM(CASE WHEN processing_status = 'Indexed' THEN chunk_count ELSE 0 END), 0)::int AS chunk_count
             FROM documents
            WHERE is_demo_data = FALSE
            GROUP BY knowledge_base_id
         ) d ON d.knowledge_base_id = kb.id
        WHERE kb.is_demo_data = FALSE
        ORDER BY kb.updated_at DESC, kb.id DESC`,
    );
    return res.rows.map(mapKbRow);
  }

  async listAuthorizedKnowledgeBases(scope: AuthorizationScope): Promise<KnowledgeBase[]> {
    if (!hasAnyScopeAccess(scope)) return [];
    const res = await this.runQuery(
      `SELECT kb.*,
              COUNT(d.id)::int AS document_count,
              COALESCE(SUM(CASE WHEN d.processing_status = 'Indexed' THEN d.chunk_count ELSE 0 END), 0)::int AS chunk_count
         FROM knowledge_bases kb
         LEFT JOIN documents d
           ON d.knowledge_base_id = kb.id
          AND d.is_demo_data = FALSE
          AND d.classification = ANY($1::text[])
          AND ($2::boolean = TRUE OR d.department = ANY($3::text[]))
        WHERE kb.is_demo_data = FALSE
          AND kb.classification = ANY($1::text[])
          AND ($2::boolean = TRUE OR kb.department = ANY($3::text[]))
        GROUP BY kb.id
        ORDER BY kb.updated_at DESC, kb.id DESC`,
      [scope.allowedClassifications, scope.isUnrestrictedDeptRole, scope.allowedDepartments],
    );
    return res.rows.map(mapKbRow);
  }

  async countAuthorizedKnowledgeBases(scope: AuthorizationScope): Promise<number> {
    if (!hasAnyScopeAccess(scope)) return 0;
    const res = await this.runQuery<{ total: number }>(
      `SELECT COUNT(*)::int AS total
         FROM knowledge_bases kb
        WHERE kb.is_demo_data = FALSE
          AND kb.classification = ANY($1::text[])
          AND ($2::boolean = TRUE OR kb.department = ANY($3::text[]))`,
      [scope.allowedClassifications, scope.isUnrestrictedDeptRole, scope.allowedDepartments],
    );
    return Number(res.rows[0]?.total ?? 0);
  }

  async getKnowledgeBaseById(id: string): Promise<KnowledgeBase | null> {
    const res = await this.runQuery(
      `SELECT kb.*,
              COALESCE((SELECT COUNT(*)::int FROM documents d WHERE d.knowledge_base_id = kb.id AND d.is_demo_data = FALSE), 0) AS document_count,
              COALESCE((SELECT SUM(CASE WHEN d.processing_status = 'Indexed' THEN d.chunk_count ELSE 0 END)::int FROM documents d WHERE d.knowledge_base_id = kb.id AND d.is_demo_data = FALSE), 0) AS chunk_count
         FROM knowledge_bases kb
        WHERE kb.id = $1 AND kb.is_demo_data = FALSE
        LIMIT 1`,
      [id],
    );
    return res.rows[0] ? mapKbRow(res.rows[0]) : null;
  }

  async saveKnowledgeBase(kb: KnowledgeBase): Promise<KnowledgeBase> {
    const res = await this.runQuery(
      `INSERT INTO knowledge_bases (
         id, name, description, department, classification, owner, owner_id,
         embedding_model, embedding_dimensions, vector_backend, is_demo_data, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pgvector',FALSE,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         department = EXCLUDED.department,
         classification = EXCLUDED.classification,
         owner = EXCLUDED.owner,
         embedding_model = EXCLUDED.embedding_model,
         embedding_dimensions = EXCLUDED.embedding_dimensions,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        kb.id,
        kb.name,
        kb.description,
        kb.department,
        kb.classification,
        kb.owner,
        kb.ownerId ?? null,
        kb.embeddingModel || this.expectedEmbeddingModel,
        kb.embeddingDimensions ?? this.expectedEmbeddingDimensions,
        kb.createdAt,
        kb.updatedAt,
      ],
    );
    return mapKbRow(res.rows[0]);
  }

  async deleteKnowledgeBase(id: string): Promise<{ deleted: boolean; removedDocumentIds: string[] }> {
    return this.withTransaction(async (client) => {
      const docs = await client.query<{ id: string }>(
        'SELECT id FROM documents WHERE knowledge_base_id = $1 AND is_demo_data = FALSE',
        [id],
      );
      const removedDocumentIds = docs.rows.map((r) => r.id);
      const del = await client.query(
        'DELETE FROM knowledge_bases WHERE id = $1 AND is_demo_data = FALSE RETURNING id',
        [id],
      );
      return { deleted: (del.rowCount ?? 0) > 0, removedDocumentIds };
    });
  }

  // ---------------------------------------------------------------------------
  // Documents & Chunks
  // ---------------------------------------------------------------------------
  async listDocuments(): Promise<DocumentRecord[]> {
    const res = await this.runQuery(
      'SELECT * FROM documents WHERE is_demo_data = FALSE ORDER BY updated_at DESC, id DESC',
    );
    return res.rows.map(mapDocumentRow);
  }

  async listDocumentAuthSummaries(): Promise<
    Array<Pick<DocumentRecord, 'id' | 'knowledgeBaseId' | 'title' | 'department' | 'classification'>>
  > {
    const res = await this.runQuery(
      `SELECT id, knowledge_base_id, title, department, classification
         FROM documents
        WHERE is_demo_data = FALSE
        ORDER BY updated_at DESC, id DESC`,
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      knowledgeBaseId: String(row.knowledge_base_id),
      title: String(row.title),
      department: row.department as Department,
      classification: row.classification as DataClassification,
    }));
  }

  async listAuthorizedDocumentsPage(
    scope: AuthorizationScope,
    filters?: DocumentListFilters,
    pagination?: PaginationParams,
  ): Promise<PagedResult<Omit<DocumentRecord, 'rawText'>>> {
    const { limit, offset } = clampPagination(pagination);
    if (!hasAnyScopeAccess(scope)) {
      return { items: [], total: 0, limit, offset, hasMore: false };
    }

    const values: unknown[] = [];
    const bind = (val: unknown): string => {
      values.push(val);
      return `$${values.length}`;
    };

    const pClasses = bind(scope.allowedClassifications);
    const pUnrestricted = bind(scope.isUnrestrictedDeptRole);
    const pDepts = bind(scope.allowedDepartments);

    const whereClauses: string[] = [
      'd.is_demo_data = FALSE',
      `d.classification = ANY(${pClasses}::text[])`,
      `kb.classification = ANY(${pClasses}::text[])`,
      `(${pUnrestricted}::boolean = TRUE OR (d.department = ANY(${pDepts}::text[]) AND kb.department = ANY(${pDepts}::text[])))`,
    ];

    if (filters?.knowledgeBaseId && filters.knowledgeBaseId !== 'all') {
      whereClauses.push(`d.knowledge_base_id = ${bind(filters.knowledgeBaseId)}`);
    }
    if (filters?.department && filters.department !== 'All') {
      whereClauses.push(`d.department = ${bind(filters.department)}`);
    }
    if (filters?.classification && filters.classification !== 'All') {
      whereClauses.push(`d.classification = ${bind(filters.classification)}`);
    }
    if (filters?.status && filters.status !== 'All') {
      whereClauses.push(`d.processing_status = ${bind(filters.status)}`);
    }
    if (filters?.q?.trim()) {
      const pattern = `%${escapeLikePattern(filters.q.trim())}%`;
      const pPattern = bind(pattern);
      whereClauses.push(
        `(d.title ILIKE ${pPattern} ESCAPE '\\' OR d.description ILIKE ${pPattern} ESCAPE '\\' OR d.file_name ILIKE ${pPattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM unnest(d.tags) AS t WHERE t ILIKE ${pPattern} ESCAPE '\\'))`,
      );
    }

    const fromAndWhere = `
      FROM documents d
      INNER JOIN knowledge_bases kb
        ON kb.id = d.knowledge_base_id
       AND kb.is_demo_data = FALSE
     WHERE ${whereClauses.join(' AND ')}`;

    const countRes = await this.runQuery<{ total: number }>(
      `SELECT COUNT(*)::int AS total ${fromAndWhere}`,
      values,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    if (total === 0) {
      return { items: [], total: 0, limit, offset, hasMore: false };
    }

    const pLimit = bind(limit);
    const pOffset = bind(offset);
    const dataRes = await this.runQuery(
      `SELECT ${DOCUMENT_SUMMARY_COLUMNS}
         ${fromAndWhere}
        ORDER BY d.updated_at DESC, d.id DESC
        LIMIT ${pLimit} OFFSET ${pOffset}`,
      values,
    );
    const items = dataRes.rows.map((row) => {
      const mapped = mapDocumentRow(row);
      delete mapped.rawText;
      return mapped;
    });
    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  async getAuthorizedDocumentStats(scope: AuthorizationScope): Promise<AuthorizedDocumentStats> {
    if (!hasAnyScopeAccess(scope)) {
      return { totalDocuments: 0, indexedChunks: 0, failedDocuments: 0, byKnowledgeBase: {} };
    }
    const res = await this.runQuery<{
      knowledge_base_id: string;
      document_count: number;
      chunk_count: number;
      failed_documents: number;
    }>(
      `SELECT d.knowledge_base_id,
              COUNT(*)::int AS document_count,
              COALESCE(SUM(CASE WHEN d.processing_status = 'Indexed' THEN d.chunk_count ELSE 0 END), 0)::int AS chunk_count,
              COUNT(*) FILTER (WHERE d.processing_status = 'Failed')::int AS failed_documents
         FROM documents d
         INNER JOIN knowledge_bases kb
           ON kb.id = d.knowledge_base_id
          AND kb.is_demo_data = FALSE
        WHERE d.is_demo_data = FALSE
          AND d.classification = ANY($1::text[])
          AND kb.classification = ANY($1::text[])
          AND ($2::boolean = TRUE OR (d.department = ANY($3::text[]) AND kb.department = ANY($3::text[])))
        GROUP BY d.knowledge_base_id`,
      [scope.allowedClassifications, scope.isUnrestrictedDeptRole, scope.allowedDepartments],
    );

    let totalDocuments = 0;
    let indexedChunks = 0;
    let failedDocuments = 0;
    const byKnowledgeBase: Record<string, { documentCount: number; chunkCount: number }> = {};

    for (const row of res.rows) {
      const docCount = Number(row.document_count ?? 0);
      const chunkCount = Number(row.chunk_count ?? 0);
      const failedCount = Number(row.failed_documents ?? 0);
      totalDocuments += docCount;
      indexedChunks += chunkCount;
      failedDocuments += failedCount;
      byKnowledgeBase[String(row.knowledge_base_id)] = {
        documentCount: docCount,
        chunkCount,
      };
    }

    return { totalDocuments, indexedChunks, failedDocuments, byKnowledgeBase };
  }

  async listDocumentsByKnowledgeBaseId(kbId: string): Promise<Omit<DocumentRecord, 'rawText'>[]> {
    const res = await this.runQuery(
      `SELECT ${DOCUMENT_SUMMARY_COLUMNS}
         FROM documents d
        WHERE d.knowledge_base_id = $1 AND d.is_demo_data = FALSE
        ORDER BY d.updated_at DESC, d.id DESC`,
      [kbId],
    );
    return res.rows.map((row) => {
      const mapped = mapDocumentRow(row);
      delete mapped.rawText;
      return mapped;
    });
  }

  async getAuthorizationMapsByDocumentIds(docIds: readonly string[]): Promise<AuthorizationMaps> {
    const uniqueIds = Array.from(new Set(docIds.map((id) => id.trim()).filter(Boolean)));
    const docMap = new Map<string, DocumentRecord>();
    const kbMap = new Map<string, KnowledgeBase>();
    if (uniqueIds.length === 0) {
      return { kbMap, docMap };
    }

    const docRes = await this.runQuery(
      `SELECT ${DOCUMENT_SUMMARY_COLUMNS}
         FROM documents d
        WHERE d.is_demo_data = FALSE
          AND d.id = ANY($1::text[])`,
      [uniqueIds],
    );
    const kbIds = new Set<string>();
    for (const row of docRes.rows) {
      const mapped = mapDocumentRow(row);
      delete mapped.rawText;
      docMap.set(mapped.id, mapped);
      kbIds.add(mapped.knowledgeBaseId);
    }

    if (kbIds.size > 0) {
      const kbRes = await this.runQuery(
        `SELECT kb.*
           FROM knowledge_bases kb
          WHERE kb.is_demo_data = FALSE
            AND kb.id = ANY($1::text[])`,
        [Array.from(kbIds)],
      );
      for (const row of kbRes.rows) {
        const kb = mapKbRow(row);
        kbMap.set(kb.id, kb);
      }
    }

    return { kbMap, docMap };
  }

  async getDocumentById(id: string): Promise<DocumentRecord | null> {
    const res = await this.runQuery(
      'SELECT * FROM documents WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
      [id],
    );
    return res.rows[0] ? mapDocumentRow(res.rows[0]) : null;
  }

  private async upsertDocumentWithClient(client: PoolClientLike, doc: DocumentRecord): Promise<DocumentRecord> {
    const res = await client.query(
      `INSERT INTO documents (
         id, knowledge_base_id, title, description, department, category, tags, owner, owner_id,
         classification, file_type, file_name, file_size_bytes, version, source_reference,
         processing_status, processing_progress, error_message, chunk_count,
         embedding_model, embedding_dimensions, content_preview, raw_text, pipeline,
         is_demo_data, created_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,FALSE,$25,$26
       )
       ON CONFLICT (id) DO UPDATE SET
         knowledge_base_id = EXCLUDED.knowledge_base_id,
         title = EXCLUDED.title,
         description = EXCLUDED.description,
         department = EXCLUDED.department,
         category = EXCLUDED.category,
         tags = EXCLUDED.tags,
         owner = EXCLUDED.owner,
         classification = EXCLUDED.classification,
         processing_status = EXCLUDED.processing_status,
         processing_progress = EXCLUDED.processing_progress,
         error_message = EXCLUDED.error_message,
         chunk_count = EXCLUDED.chunk_count,
         embedding_model = EXCLUDED.embedding_model,
         embedding_dimensions = EXCLUDED.embedding_dimensions,
         content_preview = EXCLUDED.content_preview,
         raw_text = EXCLUDED.raw_text,
         pipeline = EXCLUDED.pipeline,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        doc.id,
        doc.knowledgeBaseId,
        doc.title,
        doc.description,
        doc.department,
        doc.category,
        doc.tags,
        doc.owner,
        doc.ownerId ?? null,
        doc.classification,
        doc.fileType,
        doc.fileName,
        doc.fileSizeBytes,
        doc.version,
        doc.sourceReference,
        doc.processingStatus,
        doc.processingProgress,
        doc.errorMessage ?? null,
        doc.chunkCount,
        doc.embeddingModel ?? null,
        doc.embeddingDimensions ?? null,
        doc.contentPreview,
        doc.rawText ?? null,
        JSON.stringify(doc.pipeline ?? []),
        doc.uploadTimestamp,
        doc.updatedAt,
      ],
    );
    return mapDocumentRow(res.rows[0]);
  }

  private async insertChunksWithClient(client: PoolClientLike, chunks: DocumentChunk[]): Promise<void> {
    for (const c of chunks) {
      if (!c.embedding || c.embedding.length !== this.expectedEmbeddingDimensions) {
        throw makeDbError(
          `Chunk "${c.id}" embedding dimension ${c.embedding?.length ?? 0} does not match PostgreSQL vector(${this.expectedEmbeddingDimensions}).`,
          'EMBEDDING_DIMENSION_MISMATCH',
          400,
        );
      }
      if ((c.embeddingModel || c.embeddingSource) !== this.expectedEmbeddingModel) {
        throw makeDbError(
          `Chunk "${c.id}" embedding model "${c.embeddingModel || c.embeddingSource}" is incompatible with LIVE model "${this.expectedEmbeddingModel}".`,
          'EMBEDDING_MODEL_MISMATCH',
          400,
        );
      }
      await client.query(
        `INSERT INTO document_chunks (
           id, document_id, knowledge_base_id, document_title, department, classification,
           file_type, source_reference, section, page_number, chunk_index, content,
           token_estimate, embedding, embedding_source, embedding_model, embedding_dimensions,
           is_demo_data, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::vector,$15,$16,$17,FALSE,$18
         )`,
        [
          c.id,
          c.documentId,
          c.knowledgeBaseId,
          c.documentTitle,
          c.department,
          c.classification,
          c.fileType,
          c.sourceReference,
          c.section ?? null,
          c.pageNumber ?? null,
          c.chunkIndex,
          c.text,
          c.tokenEstimate,
          formatPgVector(c.embedding),
          c.embeddingSource,
          c.embeddingModel || c.embeddingSource,
          c.embedding.length,
          c.updatedAt,
        ],
      );
    }
  }

  async saveDocument(doc: DocumentRecord): Promise<DocumentRecord> {
    return this.withTransaction(async (client) => {
      const saved = await this.upsertDocumentWithClient(client, doc);
      await client.query(
        `UPDATE document_chunks
            SET document_title = $2,
                department = $3,
                classification = $4,
                updated_at = $5
          WHERE document_id = $1 AND is_demo_data = FALSE`,
        [doc.id, doc.title, doc.department, doc.classification, doc.updatedAt],
      );
      return saved;
    });
  }

  async saveDocumentAndChunks(doc: DocumentRecord, chunks: DocumentChunk[]): Promise<DocumentRecord> {
    return this.withTransaction(async (client) => {
      const saved = await this.upsertDocumentWithClient(client, doc);
      await client.query('DELETE FROM document_chunks WHERE document_id = $1 AND is_demo_data = FALSE', [doc.id]);
      await this.insertChunksWithClient(client, chunks);
      return saved;
    });
  }

  async replaceDocumentChunks(docId: string, chunks: DocumentChunk[]): Promise<void> {
    await this.withTransaction(async (client) => {
      await client.query('DELETE FROM document_chunks WHERE document_id = $1 AND is_demo_data = FALSE', [docId]);
      await this.insertChunksWithClient(client, chunks);
    });
  }

  async deleteDocument(id: string): Promise<boolean> {
    const res = await this.runQuery(
      'DELETE FROM documents WHERE id = $1 AND is_demo_data = FALSE RETURNING id',
      [id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listChunks(): Promise<DocumentChunk[]> {
    const res = await this.runQuery(
      'SELECT * FROM document_chunks WHERE is_demo_data = FALSE ORDER BY updated_at DESC',
    );
    return res.rows.map(mapChunkRow);
  }

  async listChunksByDocumentId(docId: string): Promise<DocumentChunk[]> {
    const res = await this.runQuery(
      'SELECT * FROM document_chunks WHERE document_id = $1 AND is_demo_data = FALSE ORDER BY chunk_index ASC',
      [docId],
    );
    return res.rows.map(mapChunkRow);
  }

  // ---------------------------------------------------------------------------
  // Real PostgreSQL + pgvector Hybrid / Vector / FTS Retrieval
  // Enforces BOTH Knowledge Base AND Document authorization in SQL.
  // ---------------------------------------------------------------------------
  async searchChunksHybrid(params: {
    query: string;
    queryVector: number[] | null;
    retrievalParams: RetrievalParams;
    user: User;
    expectedEmbeddingModel: string;
    expectedEmbeddingDimensions: number;
  }): Promise<HybridDbSearchResult> {
    const { query, queryVector, retrievalParams, user, expectedEmbeddingModel, expectedEmbeddingDimensions } = params;

    if (retrievalParams.mode !== 'keyword') {
      if (!queryVector || queryVector.length !== expectedEmbeddingDimensions) {
        throw makeDbError(
          `Query embedding dimension (${queryVector?.length ?? 0}) does not match PostgreSQL vector(${expectedEmbeddingDimensions}).`,
          'EMBEDDING_DIMENSION_MISMATCH',
          400,
        );
      }
      if (expectedEmbeddingModel !== this.expectedEmbeddingModel) {
        throw makeDbError(
          `Embedding model "${expectedEmbeddingModel}" does not match configured LIVE model "${this.expectedEmbeddingModel}".`,
          'EMBEDDING_MODEL_MISMATCH',
          400,
        );
      }
    }

    const allowedDepts = safeAllowedDepartments(user);
    const allowedClasses = allowedClassificationsFor(user.maxClassification);
    if (allowedDepts.length === 0 || allowedClasses.length === 0) {
      return {
        results: [],
        incompatibleChunksSkipped: 0,
        chunksConsidered: 0,
        authorizedChunks: 0,
        retrievalBackend:
          retrievalParams.mode === 'keyword'
            ? 'postgres-fts-lexical'
            : retrievalParams.mode === 'vector'
              ? 'postgres-pgvector-cosine'
              : 'postgres-pgvector-hybrid',
      };
    }

    const values: unknown[] = [];
    const bind = (val: unknown): string => {
      values.push(val);
      return `$${values.length}`;
    };

    const whereClauses: string[] = [
      'c.is_demo_data = FALSE',
      'd.is_demo_data = FALSE',
      'kb.is_demo_data = FALSE',
      "d.processing_status = 'Indexed'",
    ];

    // Enforce BOTH Knowledge Base AND Document department + classification authorization
    const pDepts = bind(allowedDepts);
    const pClasses = bind(allowedClasses);
    whereClauses.push(`c.department = ANY(${pDepts}::text[])`);
    whereClauses.push(`kb.department = ANY(${pDepts}::text[])`);
    whereClauses.push(`c.classification = ANY(${pClasses}::text[])`);
    whereClauses.push(`kb.classification = ANY(${pClasses}::text[])`);

    if (retrievalParams.knowledgeBaseIds && retrievalParams.knowledgeBaseIds.length > 0 && !retrievalParams.knowledgeBaseIds.includes('all')) {
      whereClauses.push(`c.knowledge_base_id = ANY(${bind(retrievalParams.knowledgeBaseIds)}::text[])`);
    }
    if (retrievalParams.departments && retrievalParams.departments.length > 0) {
      whereClauses.push(`c.department = ANY(${bind(retrievalParams.departments)}::text[])`);
    }
    if (retrievalParams.fileTypes && retrievalParams.fileTypes.length > 0) {
      whereClauses.push(`c.file_type = ANY(${bind(retrievalParams.fileTypes)}::text[])`);
    }
    if (retrievalParams.classifications && retrievalParams.classifications.length > 0) {
      whereClauses.push(`c.classification = ANY(${bind(retrievalParams.classifications)}::text[])`);
    }
    if (retrievalParams.updatedAfter) {
      whereClauses.push(`c.updated_at >= ${bind(retrievalParams.updatedAfter)}::timestamptz`);
    }

    const topK = Math.max(1, Math.min(50, retrievalParams.topK));
    const threshold = Math.max(0, Math.min(1, retrievalParams.similarityThreshold));

    const hasThai = THAI_SCRIPT_RE.test(query);

    const buildThaiTrgmSql = (pQuery: string) => {
      const { coreTerms, phrases, allTerms } = extractThaiSearchTerms(query);
      const effectiveCore = coreTerms.length > 0 ? coreTerms : [query.trim()];
      const effectiveAll = allTerms.length > 0 ? allTerms : [query.trim()];
      const pCoreTerms = bind(effectiveCore);
      const pCoreLikes = bind(effectiveCore.map((t) => `%${escapeLikePattern(t)}%`));
      const pAllTerms = bind(effectiveAll);
      const pAllLikes = bind(effectiveAll.map((t) => `%${escapeLikePattern(t)}%`));
      const phraseBoostSql =
        phrases.length > 0
          ? `CASE WHEN ${CHUNK_TRGM_EXPR} ILIKE ANY(${bind(phrases.map((p) => `%${escapeLikePattern(p)}%`))}::text[]) THEN 0.15 ELSE 0.0 END`
          : '0.0';

      const trgmScoreSql = `LEAST(1.0, (SELECT COALESCE(AVG(GREATEST(word_similarity(u.term, ${CHUNK_TRGM_EXPR}), CASE WHEN ${CHUNK_TRGM_EXPR} ILIKE u.pat ESCAPE '\\' THEN 0.85 ELSE 0.0 END)), 0.0) FROM unnest(${pCoreTerms}::text[], ${pCoreLikes}::text[]) AS u(term, pat)) + ${phraseBoostSql})`;
      const matchClause = `(${CHUNK_TRGM_EXPR} ILIKE ANY(${pAllLikes}::text[]) OR EXISTS (SELECT 1 FROM unnest(${pAllTerms}::text[]) AS qt WHERE ${CHUNK_TRGM_EXPR} %> qt) OR c.tsv @@ plainto_tsquery('english', ${pQuery}))`;
      return { trgmScoreSql, matchClause };
    };

    if (retrievalParams.mode === 'keyword') {
      const pQuery = bind(query);
      const pThreshold = bind(threshold);
      const pLimit = bind(topK);
      let keywordScoreExpr = `LEAST(0.99, ts_rank_cd(c.tsv, plainto_tsquery('english', ${pQuery})))`;
      let keywordMatchClause = `c.tsv @@ plainto_tsquery('english', ${pQuery})`;

      if (hasThai) {
        const thaiSql = buildThaiTrgmSql(pQuery);
        keywordScoreExpr = `LEAST(0.99, GREATEST(ts_rank_cd(c.tsv, plainto_tsquery('english', ${pQuery})), ${thaiSql.trgmScoreSql}))`;
        keywordMatchClause = thaiSql.matchClause;
      }

      const sql = `
        SELECT c.id, c.document_id, c.knowledge_base_id, c.document_title,
               c.department, c.classification, c.file_type, c.source_reference,
               c.section, c.page_number, c.content, c.updated_at,
               c.embedding_model, c.embedding_dimensions,
               ${keywordScoreExpr} AS keyword_score,
               0::float8 AS vector_score,
               ${keywordScoreExpr} AS combined_score
          FROM document_chunks c
          JOIN documents d ON d.id = c.document_id
          JOIN knowledge_bases kb ON kb.id = c.knowledge_base_id
         WHERE ${whereClauses.join(' AND ')}
           AND ${keywordMatchClause}
           AND ${keywordScoreExpr} >= ${pThreshold}
         ORDER BY combined_score DESC
         LIMIT ${pLimit}
      `;
      const res = await this.runQuery(sql, values);
      return {
        results: res.rows.map((row) => this.mapSearchRow(row, query, 'bm25-lexical')),
        incompatibleChunksSkipped: 0,
        chunksConsidered: res.rows.length,
        authorizedChunks: res.rows.length,
        retrievalBackend: 'postgres-fts-lexical',
      };
    }

    const pModel = bind(expectedEmbeddingModel);
    const pDims = bind(expectedEmbeddingDimensions);
    const pVector = bind(formatPgVector(queryVector!));
    const pThreshold = bind(threshold);
    const pLimit = bind(topK);

    // Count incompatible rows inside the authorized scope transparently
    const mismatchRes = await this.runQuery<{ skipped: string }>(
      `SELECT COUNT(*)::text AS skipped
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         JOIN knowledge_bases kb ON kb.id = c.knowledge_base_id
        WHERE c.is_demo_data = FALSE
          AND c.department = ANY($1::text[])
          AND kb.department = ANY($1::text[])
          AND c.classification = ANY($2::text[])
          AND kb.classification = ANY($2::text[])
          AND (c.embedding_model <> $3 OR c.embedding_dimensions <> $4)`,
      [allowedDepts, allowedClasses, expectedEmbeddingModel, expectedEmbeddingDimensions],
    );
    const incompatibleChunksSkipped = Number(mismatchRes.rows[0]?.skipped ?? 0);

    whereClauses.push(`c.embedding_model = ${pModel}`);
    whereClauses.push(`c.embedding_dimensions = ${pDims}`);

    if (retrievalParams.mode === 'vector') {
      const sql = `
        SELECT c.id, c.document_id, c.knowledge_base_id, c.document_title,
               c.department, c.classification, c.file_type, c.source_reference,
               c.section, c.page_number, c.content, c.updated_at,
               c.embedding_model, c.embedding_dimensions,
               0::float8 AS keyword_score,
               GREATEST(0, LEAST(1, 1 - (c.embedding <=> ${pVector}::vector))) AS vector_score,
               GREATEST(0, LEAST(1, 1 - (c.embedding <=> ${pVector}::vector))) AS combined_score
          FROM document_chunks c
          JOIN documents d ON d.id = c.document_id
          JOIN knowledge_bases kb ON kb.id = c.knowledge_base_id
         WHERE ${whereClauses.join(' AND ')}
           AND (1 - (c.embedding <=> ${pVector}::vector)) >= ${pThreshold}
         ORDER BY c.embedding <=> ${pVector}::vector ASC
         LIMIT ${pLimit}
      `;
      const res = await this.runQuery(sql, values);
      return {
        results: res.rows.map((row) => this.mapSearchRow(row, query, 'gemini-embedding-cosine')),
        incompatibleChunksSkipped,
        chunksConsidered: res.rows.length + incompatibleChunksSkipped,
        authorizedChunks: res.rows.length,
        retrievalBackend: 'postgres-pgvector-cosine',
      };
    }

    // Hybrid: combine PostgreSQL English FTS (plus segmented Thai pg_trgm) and pgvector cosine similarity
    const wVec = Math.max(0, Math.min(1, retrievalParams.hybridWeight));
    const wKw = 1 - wVec;
    const pQuery = bind(query);
    const pWVec = bind(wVec);
    const pWKw = bind(wKw);
    let hybridKeywordExpr = `LEAST(1.0, ts_rank_cd(c.tsv, plainto_tsquery('english', ${pQuery})))`;
    if (hasThai) {
      const thaiSql = buildThaiTrgmSql(pQuery);
      hybridKeywordExpr = `LEAST(1.0, GREATEST(ts_rank_cd(c.tsv, plainto_tsquery('english', ${pQuery})), ${thaiSql.trgmScoreSql}))`;
    }

    const sql = `
      WITH scored AS (
        SELECT c.id, c.document_id, c.knowledge_base_id, c.document_title,
               c.department, c.classification, c.file_type, c.source_reference,
               c.section, c.page_number, c.content, c.updated_at,
               c.embedding_model, c.embedding_dimensions,
               ${hybridKeywordExpr} AS keyword_score,
               GREATEST(0.0, LEAST(1.0, 1 - (c.embedding <=> ${pVector}::vector))) AS vector_score
          FROM document_chunks c
          JOIN documents d ON d.id = c.document_id
          JOIN knowledge_bases kb ON kb.id = c.knowledge_base_id
         WHERE ${whereClauses.join(' AND ')}
      )
      SELECT *,
             (keyword_score * ${pWKw} + vector_score * ${pWVec}) AS combined_score
        FROM scored
       WHERE (keyword_score * ${pWKw} + vector_score * ${pWVec}) >= ${pThreshold}
       ORDER BY combined_score DESC
       LIMIT ${pLimit}
    `;
    const res = await this.runQuery(sql, values);
    return {
      results: res.rows.map((row) => this.mapSearchRow(row, query, 'hybrid-gemini-bm25')),
      incompatibleChunksSkipped,
      chunksConsidered: res.rows.length + incompatibleChunksSkipped,
      authorizedChunks: res.rows.length,
      retrievalBackend: 'postgres-pgvector-hybrid',
    };
  }

  private mapSearchRow(
    row: Record<string, unknown>,
    query: string,
    scoreMethod: RetrievalResult['scoreMethod'],
  ): RetrievalResult {
    const content = String(row.content);
    const combined = Number(Number(row.combined_score ?? 0).toFixed(3));
    return {
      chunkId: String(row.id),
      documentId: String(row.document_id),
      knowledgeBaseId: String(row.knowledge_base_id),
      documentTitle: String(row.document_title),
      department: row.department as Department,
      classification: row.classification as DataClassification,
      fileType: row.file_type as RetrievalResult['fileType'],
      section: row.section ? String(row.section) : undefined,
      pageNumber: row.page_number != null ? Number(row.page_number) : undefined,
      sourceReference: String(row.source_reference),
      snippet: extractSnippet(content, query),
      fullText: content,
      updatedAt: new Date(row.updated_at as string | Date).toISOString(),
      score: combined,
      keywordScore: Number(Number(row.keyword_score ?? 0).toFixed(3)),
      vectorScore: Number(Number(row.vector_score ?? 0).toFixed(3)),
      scoreMethod,
      embeddingModel: String(row.embedding_model),
      embeddingDimensions: Number(row.embedding_dimensions),
      isSimulatedVector: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Conversations, Messages & Citations
  // ---------------------------------------------------------------------------
  private async hydrateConversations(rows: Record<string, unknown>[]): Promise<Conversation[]> {
    if (rows.length === 0) return [];
    const convIds = rows.map((r) => String(r.id));
    const msgRes = await this.runQuery(
      'SELECT * FROM messages WHERE conversation_id = ANY($1::text[]) ORDER BY created_at ASC',
      [convIds],
    );
    const msgIds = msgRes.rows.map((m) => String(m.id));
    const citMap = new Map<string, Citation[]>();
    if (msgIds.length > 0) {
      const citRes = await this.runQuery(
        'SELECT * FROM citations WHERE message_id = ANY($1::text[]) ORDER BY created_at ASC',
        [msgIds],
      );
      for (const cr of citRes.rows) {
        const msgId = String(cr.message_id);
        const list = citMap.get(msgId) ?? [];
        list.push({
          id: String(cr.id),
          chunkId: String(cr.chunk_id ?? ''),
          documentId: String(cr.document_id ?? ''),
          documentTitle: String(cr.document_title),
          department: cr.department as Department,
          section: cr.section ? String(cr.section) : undefined,
          pageNumber: cr.page_number != null ? Number(cr.page_number) : undefined,
          sourceReference: String(cr.source_reference),
          snippet: String(cr.snippet),
          score: Number(cr.score ?? 0),
          scoreMethod: cr.score_method as Citation['scoreMethod'],
        });
        citMap.set(msgId, list);
      }
    }

    const msgMap = new Map<string, Conversation['messages']>();
    for (const mr of msgRes.rows) {
      const convId = String(mr.conversation_id);
      const list = msgMap.get(convId) ?? [];
      list.push({
        id: String(mr.id),
        role: (mr.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
        content: String(mr.content),
        timestamp: new Date(mr.created_at as string | Date).toISOString(),
        citations: citMap.get(String(mr.id)) ?? [],
        retrievalDetails: (mr.retrieval_details ?? undefined) as Conversation['messages'][number]['retrievalDetails'],
        feedback: (mr.feedback as 'up' | 'down' | null) ?? null,
      });
      msgMap.set(convId, list);
    }

    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      ownerId: r.owner_id ? String(r.owner_id) : '',
      knowledgeBaseId: String(r.knowledge_base_id ?? 'all'),
      departmentFilter: (r.department_filter ?? 'All') as Conversation['departmentFilter'],
      model: String(r.model),
      createdAt: new Date(r.created_at as string | Date).toISOString(),
      updatedAt: new Date(r.updated_at as string | Date).toISOString(),
      messages: msgMap.get(String(r.id)) ?? [],
      isDemoData: Boolean(r.is_demo_data),
    }));
  }

  async listConversations(): Promise<Conversation[]> {
    const res = await this.runQuery(
      'SELECT * FROM conversations WHERE is_demo_data = FALSE ORDER BY updated_at DESC, id DESC',
    );
    return this.hydrateConversations(res.rows);
  }

  async listAuthorizedConversationsPage(
    scope: AuthorizationScope,
    pagination?: PaginationParams,
  ): Promise<PagedResult<ConversationSummaryWithRefs>> {
    const { limit, offset } = clampPagination(pagination);
    const authParams = [scope.isAdmin, scope.userId];
    const countRes = await this.runQuery<{ total: number }>(
      `SELECT COUNT(*)::int AS total
         FROM conversations c
        WHERE c.is_demo_data = FALSE
          AND ($1::boolean = TRUE OR (c.owner_id IS NOT NULL AND c.owner_id = $2))`,
      authParams,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    if (total === 0) {
      return { items: [], total: 0, limit, offset, hasMore: false };
    }

    const pageRes = await this.runQuery(
      `SELECT c.id, c.title, c.owner_id, c.knowledge_base_id, c.department_filter,
              c.model, c.is_demo_data, c.created_at, c.updated_at,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
         FROM conversations c
        WHERE c.is_demo_data = FALSE
          AND ($1::boolean = TRUE OR (c.owner_id IS NOT NULL AND c.owner_id = $2))
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT $3 OFFSET $4`,
      [scope.isAdmin, scope.userId, limit, offset],
    );

    const convIds = pageRes.rows.map((r) => String(r.id));
    const refsByConv = new Map<string, { referencedDocumentIds: string[]; hasInvalidCitationDocId: boolean }>();
    if (convIds.length > 0) {
      // INNER JOIN citations ensures messages without any citation are never flagged as revoked.
      const refRes = await this.runQuery<{
        conversation_id: string;
        referenced_document_ids: string[] | null;
        has_invalid_citation_doc_id: boolean | null;
      }>(
        `SELECT m.conversation_id,
                ARRAY_REMOVE(ARRAY_AGG(DISTINCT NULLIF(ci.document_id, '')), NULL) AS referenced_document_ids,
                BOOL_OR(ci.document_id IS NULL OR ci.document_id = '') AS has_invalid_citation_doc_id
           FROM messages m
           INNER JOIN citations ci ON ci.message_id = m.id
          WHERE m.conversation_id = ANY($1::text[])
          GROUP BY m.conversation_id`,
        [convIds],
      );
      for (const rr of refRes.rows) {
        refsByConv.set(String(rr.conversation_id), {
          referencedDocumentIds: Array.isArray(rr.referenced_document_ids)
            ? rr.referenced_document_ids.map(String)
            : [],
          hasInvalidCitationDocId: Boolean(rr.has_invalid_citation_doc_id),
        });
      }
    }

    const items: ConversationSummaryWithRefs[] = pageRes.rows.map((r) => {
      const id = String(r.id);
      const refInfo = refsByConv.get(id) ?? { referencedDocumentIds: [], hasInvalidCitationDocId: false };
      return {
        summary: {
          id,
          title: String(r.title),
          ownerId: r.owner_id ? String(r.owner_id) : '',
          knowledgeBaseId: String(r.knowledge_base_id ?? 'all'),
          departmentFilter: (r.department_filter ?? 'All') as Conversation['departmentFilter'],
          model: String(r.model),
          createdAt: new Date(r.created_at as string | Date).toISOString(),
          updatedAt: new Date(r.updated_at as string | Date).toISOString(),
          messageCount: Number(r.message_count ?? 0),
          isDemoData: Boolean(r.is_demo_data),
        },
        referencedDocumentIds: refInfo.referencedDocumentIds,
        hasInvalidCitationDocId: refInfo.hasInvalidCitationDocId,
      };
    });

    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  async getConversationById(id: string): Promise<Conversation | null> {
    const res = await this.runQuery(
      'SELECT * FROM conversations WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
      [id],
    );
    const hydrated = await this.hydrateConversations(res.rows);
    return hydrated[0] ?? null;
  }

  async saveConversation(conv: Conversation): Promise<Conversation> {
    await this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO conversations (
           id, title, owner_id, knowledge_base_id, department_filter, model, is_demo_data, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7,$8)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           knowledge_base_id = EXCLUDED.knowledge_base_id,
           department_filter = EXCLUDED.department_filter,
           model = EXCLUDED.model,
           updated_at = EXCLUDED.updated_at`,
        [
          conv.id,
          conv.title,
          conv.ownerId || null,
          conv.knowledgeBaseId,
          conv.departmentFilter,
          conv.model,
          conv.createdAt,
          conv.updatedAt,
        ],
      );

      for (const m of conv.messages) {
        await client.query(
          `INSERT INTO messages (id, conversation_id, role, content, retrieval_details, feedback, created_at)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)
           ON CONFLICT (id) DO UPDATE SET
             feedback = EXCLUDED.feedback,
             retrieval_details = EXCLUDED.retrieval_details`,
          [
            m.id,
            conv.id,
            m.role,
            m.content,
            m.retrievalDetails ? JSON.stringify(m.retrievalDetails) : null,
            m.feedback ?? null,
            m.timestamp,
          ],
        );

        for (const cit of m.citations ?? []) {
          await client.query(
            `INSERT INTO citations (
               id, message_id, chunk_id, document_id, document_title, department,
               section, page_number, source_reference, snippet, score, score_method
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (id) DO NOTHING`,
            [
              cit.id,
              m.id,
              cit.chunkId || null,
              cit.documentId || null,
              cit.documentTitle,
              cit.department,
              cit.section ?? null,
              cit.pageNumber ?? null,
              cit.sourceReference,
              cit.snippet,
              cit.score,
              cit.scoreMethod,
            ],
          );
        }
      }
    });
    return conv;
  }

  async deleteConversation(id: string): Promise<boolean> {
    const res = await this.runQuery(
      'DELETE FROM conversations WHERE id = $1 AND is_demo_data = FALSE RETURNING id',
      [id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Agent Executions & Atomic Conditional Approval State Machine
  // ---------------------------------------------------------------------------
  async listAgentExecutions(): Promise<AgentExecution[]> {
    const res = await this.runQuery(
      'SELECT * FROM agent_executions WHERE is_demo_data = FALSE ORDER BY started_at DESC, id DESC',
    );
    return res.rows.map(mapAgentExecutionRow);
  }

  async listAuthorizedAgentExecutionsPage(
    scope: AuthorizationScope,
    pagination?: PaginationParams,
  ): Promise<PagedResult<AgentExecutionSummaryWithRefs>> {
    const { limit, offset } = clampPagination(pagination);
    const countRes = await this.runQuery<{ total: number }>(
      `SELECT COUNT(*)::int AS total
         FROM agent_executions a
        WHERE a.is_demo_data = FALSE
          AND ($1::boolean = TRUE OR (a.owner_id IS NOT NULL AND a.owner_id = $2))`,
      [scope.canSeeAllAgentRuns, scope.userId],
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    if (total === 0) {
      return { items: [], total: 0, limit, offset, hasMore: false };
    }

    const pageRes = await this.runQuery(
      `SELECT a.id, a.agent_id, a.agent_name, a.owner_id, a.department, a.objective,
              a.target_document_id, a.status, a.mode, a.is_simulated, a.started_at,
              a.completed_at, a.duration_ms, a.steps_used, a.max_steps, a.failure_reason,
              a.severity_estimate, a.is_demo_data,
              CASE
                WHEN a.pending_approval IS NULL THEN 'None'
                WHEN COALESCE(a.approval_decision, a.pending_approval->>'decision') IS NOT NULL
                  THEN COALESCE(a.approval_decision, a.pending_approval->>'decision')
                ELSE 'Pending'
              END AS pending_approval_status,
              ARRAY(
                SELECT DISTINCT COALESCE(NULLIF(elem->>'documentId', ''), '')
                  FROM jsonb_array_elements(COALESCE(a.citations, '[]'::jsonb)) AS elem
              ) AS referenced_document_ids
         FROM agent_executions a
        WHERE a.is_demo_data = FALSE
          AND ($1::boolean = TRUE OR (a.owner_id IS NOT NULL AND a.owner_id = $2))
        ORDER BY a.started_at DESC, a.id DESC
        LIMIT $3 OFFSET $4`,
      [scope.canSeeAllAgentRuns, scope.userId, limit, offset],
    );

    const items: AgentExecutionSummaryWithRefs[] = pageRes.rows.map((row) => ({
      summary: {
        id: String(row.id),
        agentId: row.agent_id as AgentExecutionSummary['agentId'],
        agentName: String(row.agent_name),
        ownerId: row.owner_id ? String(row.owner_id) : '',
        department: row.department ? (row.department as Department) : undefined,
        objective: String(row.objective),
        targetDocumentId: row.target_document_id ? String(row.target_document_id) : undefined,
        status: row.status as AgentExecutionSummary['status'],
        mode: row.mode as AgentExecutionSummary['mode'],
        isSimulated: Boolean(row.is_simulated),
        startedAt: new Date(row.started_at as string | Date).toISOString(),
        completedAt: row.completed_at ? new Date(row.completed_at as string | Date).toISOString() : undefined,
        durationMs: Number(row.duration_ms ?? 0),
        stepsUsed: Number(row.steps_used ?? 0),
        maxSteps: Number(row.max_steps ?? 8),
        failureReason: row.failure_reason ? String(row.failure_reason) : undefined,
        severityEstimate: row.severity_estimate ? (row.severity_estimate as AgentExecutionSummary['severityEstimate']) : undefined,
        pendingApprovalStatus: (row.pending_approval_status ?? 'None') as AgentExecutionSummary['pendingApprovalStatus'],
        isDemoData: Boolean(row.is_demo_data),
      },
      referencedDocumentIds: Array.isArray(row.referenced_document_ids)
        ? (row.referenced_document_ids as unknown[]).map((v) => (v == null ? '' : String(v)))
        : [],
    }));

    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  async countWaitingAgentApprovals(scope: AuthorizationScope): Promise<number> {
    const res = await this.runQuery<{ total: number }>(
      `SELECT COUNT(*)::int AS total
         FROM agent_executions a
        WHERE a.is_demo_data = FALSE
          AND a.status = 'Waiting for approval'
          AND ($1::boolean = TRUE OR (a.owner_id IS NOT NULL AND a.owner_id = $2))`,
      [scope.canSeeAllAgentRuns, scope.userId],
    );
    return Number(res.rows[0]?.total ?? 0);
  }

  async listPendingAgentApprovals(decidedLimit = 100): Promise<AgentExecution[]> {
    const safeLimit = clampPagination({ limit: decidedLimit, offset: 0 }, 100, 500).limit;
    const res = await this.runQuery(
      `(
         SELECT *
           FROM agent_executions
          WHERE is_demo_data = FALSE
            AND pending_approval IS NOT NULL
            AND approval_decision IS NULL
            AND pending_approval->>'decision' IS NULL
       )
       UNION ALL
       (
         SELECT *
           FROM agent_executions
          WHERE is_demo_data = FALSE
            AND pending_approval IS NOT NULL
            AND (approval_decision IS NOT NULL OR pending_approval->>'decision' IS NOT NULL)
          ORDER BY started_at DESC, id DESC
          LIMIT $1
       )
       ORDER BY started_at DESC, id DESC`,
      [safeLimit],
    );
    return res.rows.map(mapAgentExecutionRow);
  }

  async getAgentExecutionById(id: string): Promise<AgentExecution | null> {
    const res = await this.runQuery(
      'SELECT * FROM agent_executions WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
      [id],
    );
    return res.rows[0] ? mapAgentExecutionRow(res.rows[0]) : null;
  }

  async saveAgentExecution(execution: AgentExecution): Promise<AgentExecution> {
    const res = await this.runQuery(
      `INSERT INTO agent_executions (
         id, agent_id, agent_name, owner_id, department, objective, target_document_id,
         status, mode, is_simulated, started_at, completed_at, duration_ms, steps_used,
         max_steps, steps, citations, final_output, failure_reason, severity_estimate, pending_approval,
         approval_decision, approval_decided_by, approval_decided_at, approval_decision_note,
         is_demo_data, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18,$19,$20,$21::jsonb,$22,$23,$24,$25,FALSE,NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         completed_at = EXCLUDED.completed_at,
         duration_ms = EXCLUDED.duration_ms,
         steps_used = EXCLUDED.steps_used,
         steps = EXCLUDED.steps,
         citations = EXCLUDED.citations,
         final_output = EXCLUDED.final_output,
         failure_reason = EXCLUDED.failure_reason,
         severity_estimate = EXCLUDED.severity_estimate,
         pending_approval = EXCLUDED.pending_approval,
         approval_decision = COALESCE(agent_executions.approval_decision, EXCLUDED.approval_decision),
         approval_decided_by = COALESCE(agent_executions.approval_decided_by, EXCLUDED.approval_decided_by),
         approval_decided_at = COALESCE(agent_executions.approval_decided_at, EXCLUDED.approval_decided_at),
         approval_decision_note = COALESCE(agent_executions.approval_decision_note, EXCLUDED.approval_decision_note),
         updated_at = NOW()
       WHERE agent_executions.status NOT IN ('Cancelled', 'Failed', 'Completed')
       RETURNING *`,
      [
        execution.id,
        execution.agentId,
        execution.agentName,
        execution.ownerId || null,
        execution.department ?? null,
        execution.objective,
        execution.targetDocumentId ?? null,
        execution.status,
        execution.mode,
        execution.isSimulated,
        execution.startedAt,
        execution.completedAt ?? null,
        execution.durationMs,
        execution.stepsUsed,
        execution.maxSteps,
        JSON.stringify(execution.steps),
        JSON.stringify(execution.citations),
        execution.finalOutput,
        execution.failureReason ?? null,
        execution.severityEstimate ?? null,
        execution.pendingApproval ? JSON.stringify(execution.pendingApproval) : null,
        execution.pendingApproval?.decision ?? null,
        execution.pendingApproval?.decidedBy ?? null,
        execution.pendingApproval?.decidedAt ?? null,
        execution.pendingApproval?.decisionNote ?? null,
      ],
    );
    if (res.rows[0]) {
      return mapAgentExecutionRow(res.rows[0]);
    }
    const existing = await this.getAgentExecutionById(execution.id);
    if (existing) {
      return existing;
    }
    throw makeDbError('Failed to persist agent execution state.', 'DATABASE_ERROR', 503);
  }

  /**
   * Conditional atomic approval update: guarantees single-winner transition
   * even under concurrent HTTP requests.
   */
  async decideAgentApproval(
    id: string,
    decision: 'Approved' | 'Rejected',
    decider: User,
    note: string,
  ): Promise<AgentExecution> {
    const nextStatus = decision === 'Approved' ? 'Completed' : 'Cancelled';
    const nowIso = new Date().toISOString();

    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE agent_executions
            SET status = $2,
                completed_at = $3::timestamptz,
                approval_decision = $4,
                approval_decided_by = $5,
                approval_decided_at = $3::timestamptz,
                approval_decision_note = $6,
                updated_at = $3::timestamptz
          WHERE id = $1
            AND is_demo_data = FALSE
            AND status = 'Waiting for approval'
            AND pending_approval IS NOT NULL
            AND approval_decision IS NULL
            AND ($4 <> 'Approved' OR owner_id IS NULL OR owner_id <> $7)
          RETURNING *`,
        [id, nextStatus, nowIso, decision, decider.email, note, decider.id],
      );

      if (updated.rows[0]) {
        return mapAgentExecutionRow(updated.rows[0]);
      }

      const existing = await client.query(
        'SELECT owner_id, status, approval_decision, approval_decided_by, pending_approval FROM agent_executions WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
        [id],
      );
      if (!existing.rows[0]) {
        throw makeDbError('Agent execution record not found.', 'AGENT_RUN_NOT_FOUND', 404);
      }
      const row = existing.rows[0];
      if (!row.pending_approval) {
        throw makeDbError('No pending approval exists for this execution.', 'APPROVAL_NOT_FOUND', 404);
      }
      if (row.approval_decision) {
        throw makeDbError(
          `Approval was already ${String(row.approval_decision).toLowerCase()} by ${String(row.approval_decided_by ?? 'an operator')}.`,
          'APPROVAL_ALREADY_DECIDED',
          409,
        );
      }
      if (
        decision === 'Approved' &&
        row.status === 'Waiting for approval' &&
        row.owner_id &&
        String(row.owner_id) === decider.id
      ) {
        throw makeDbError(
          'Separation of duties violation: you cannot approve an agent execution that you initiated.',
          'SELF_APPROVAL_FORBIDDEN',
          403,
        );
      }
      throw makeDbError(
        `Cannot transition agent execution from "${String(row.status)}" to "${nextStatus}".`,
        'INVALID_STATE_TRANSITION',
        409,
      );
    });
  }

  async cancelAgentExecution(id: string): Promise<AgentExecution> {
    const nowIso = new Date().toISOString();
    const res = await this.runQuery(
      `UPDATE agent_executions
          SET status = 'Cancelled',
              completed_at = $2::timestamptz,
              updated_at = $2::timestamptz
        WHERE id = $1
          AND is_demo_data = FALSE
          AND status IN ('Pending', 'Running', 'Waiting for approval')
        RETURNING *`,
      [id, nowIso],
    );
    if (res.rows[0]) {
      return mapAgentExecutionRow(res.rows[0]);
    }
    const existing = await this.getAgentExecutionById(id);
    if (!existing) {
      throw makeDbError('Agent execution not found.', 'AGENT_RUN_NOT_FOUND', 404);
    }
    throw makeDbError(
      `Cannot cancel agent execution in terminal state "${existing.status}".`,
      'INVALID_STATE_TRANSITION',
      409,
    );
  }

  // ---------------------------------------------------------------------------
  // Evaluations
  // ---------------------------------------------------------------------------
  async listEvaluationDatasets(): Promise<EvaluationDataset[]> {
    const res = await this.runQuery(
      'SELECT * FROM evaluation_datasets WHERE is_demo_data = FALSE ORDER BY updated_at DESC',
    );
    return res.rows.map(mapEvalDatasetRow);
  }

  async getEvaluationDatasetById(id: string): Promise<EvaluationDataset | null> {
    const res = await this.runQuery(
      'SELECT * FROM evaluation_datasets WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
      [id],
    );
    return res.rows[0] ? mapEvalDatasetRow(res.rows[0]) : null;
  }

  async saveEvaluationDataset(dataset: EvaluationDataset): Promise<EvaluationDataset> {
    const res = await this.runQuery(
      `INSERT INTO evaluation_datasets (
         id, name, description, owner_id, knowledge_base_id, test_cases, is_demo_data, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,FALSE,$7,$8)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         knowledge_base_id = EXCLUDED.knowledge_base_id,
         test_cases = EXCLUDED.test_cases,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        dataset.id,
        dataset.name,
        dataset.description,
        dataset.ownerId ?? null,
        dataset.knowledgeBaseId,
        JSON.stringify(dataset.testCases),
        dataset.createdAt,
        dataset.updatedAt,
      ],
    );
    return mapEvalDatasetRow(res.rows[0]);
  }

  async listEvaluationRuns(): Promise<EvaluationRun[]> {
    const res = await this.runQuery(
      'SELECT * FROM evaluation_runs WHERE is_demo_data = FALSE ORDER BY completed_at DESC',
    );
    return res.rows.map(mapEvalRunRow);
  }

  async saveEvaluationRun(run: EvaluationRun): Promise<EvaluationRun> {
    const res = await this.runQuery(
      `INSERT INTO evaluation_runs (
         id, dataset_id, dataset_name, owner_id, model, evaluation_method, pass_threshold,
         started_at, completed_at, total_cases, passed_cases, pass_rate, aggregate, results, is_demo_data
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,FALSE)
       RETURNING *`,
      [
        run.id,
        run.datasetId || null,
        run.datasetName,
        run.ownerId ?? null,
        run.model,
        run.evaluationMethod,
        run.passThreshold,
        run.startedAt,
        run.completedAt,
        run.totalCases,
        run.passedCases,
        run.passRate,
        JSON.stringify(run.aggregate),
        JSON.stringify(run.results),
      ],
    );
    return mapEvalRunRow(res.rows[0]);
  }

  // ---------------------------------------------------------------------------
  // Governance
  // ---------------------------------------------------------------------------
  async listGovernanceFindings(): Promise<GovernanceFinding[]> {
    const res = await this.runQuery(
      'SELECT * FROM governance_findings WHERE is_demo_data = FALSE ORDER BY updated_at DESC',
    );
    return res.rows.map(mapGovernanceRow);
  }

  async getGovernanceFindingById(id: string): Promise<GovernanceFinding | null> {
    const res = await this.runQuery(
      'SELECT * FROM governance_findings WHERE id = $1 AND is_demo_data = FALSE LIMIT 1',
      [id],
    );
    return res.rows[0] ? mapGovernanceRow(res.rows[0]) : null;
  }

  async saveGovernanceFinding(finding: GovernanceFinding): Promise<GovernanceFinding> {
    const res = await this.runQuery(
      `INSERT INTO governance_findings (
         id, title, area, risk_level, status, description, recommendation,
         resource_ref, owner, detected_at, is_demo_data, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE,$11)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         owner = EXCLUDED.owner,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        finding.id,
        finding.title,
        finding.area,
        finding.riskLevel,
        finding.status,
        finding.description,
        finding.recommendation,
        finding.resourceRef ?? null,
        finding.owner,
        finding.detectedAt,
        finding.updatedAt,
      ],
    );
    return mapGovernanceRow(res.rows[0]);
  }

  // ---------------------------------------------------------------------------
  // Telemetry & Audit Logs
  // ---------------------------------------------------------------------------
  async listTraces(limit = 500): Promise<AIRequestTrace[]> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const res = await this.runQuery(
      'SELECT * FROM ai_traces WHERE is_demo_data = FALSE ORDER BY timestamp DESC LIMIT $1',
      [safeLimit],
    );
    return res.rows.map(mapTraceRow);
  }

  async recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): Promise<AIRequestTrace> {
    const id = `tr-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const res = await this.runQuery(
      `INSERT INTO ai_traces (
         id, timestamp, operation_type, model_name, status, total_latency_ms,
         retrieval_duration_ms, generation_duration_ms, input_tokens, output_tokens,
         total_tokens, estimated_cost_usd, usage_type, stages, error_summary, is_demo_data
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,FALSE)
       RETURNING *`,
      [
        id,
        nowIso,
        trace.operationType,
        trace.modelName,
        trace.status,
        trace.totalLatencyMs,
        trace.retrievalDurationMs,
        trace.generationDurationMs,
        trace.inputTokens,
        trace.outputTokens,
        trace.totalTokens,
        trace.estimatedCostUsd,
        trace.usageType,
        JSON.stringify(trace.stages ?? []),
        trace.errorSummary ?? null,
      ],
    );
    return mapTraceRow(res.rows[0]);
  }

  async listAuditLogs(limit = 500): Promise<AuditEvent[]> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const res = await this.runQuery(
      'SELECT * FROM audit_events WHERE is_demo_data = FALSE ORDER BY timestamp DESC LIMIT $1',
      [safeLimit],
    );
    return res.rows.map(mapAuditRow);
  }

  async queryAuditLogs(query: AuditLogQuery): Promise<AuditLogQueryResult> {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(query.limit ?? 100)));
    const safeOffset = Math.max(0, Math.floor(query.offset ?? 0));
    const where: string[] = ['is_demo_data = FALSE'];
    const values: unknown[] = [];
    const bind = (val: unknown) => {
      values.push(val);
      return `$${values.length}`;
    };

    if (query.actor?.trim()) {
      const pActor = bind(`%${escapeLikePattern(query.actor.trim())}%`);
      where.push(`actor ILIKE ${pActor} ESCAPE '\\'`);
    }
    if (query.action?.trim() && query.action !== 'All') {
      const pAction = bind(`%${escapeLikePattern(query.action.trim())}%`);
      where.push(`action ILIKE ${pAction} ESCAPE '\\'`);
    }
    if (query.resourceType && query.resourceType !== 'All') {
      where.push(`resource_type = ${bind(query.resourceType)}`);
    }
    if (query.severity && query.severity !== 'All') {
      where.push(`severity = ${bind(query.severity)}`);
    }
    if (query.outcome && query.outcome !== 'All') {
      where.push(`outcome = ${bind(query.outcome)}`);
    }
    if (query.from && !Number.isNaN(Date.parse(query.from))) {
      where.push(`timestamp >= ${bind(new Date(query.from).toISOString())}::timestamptz`);
    }
    if (query.to && !Number.isNaN(Date.parse(query.to))) {
      where.push(`timestamp <= ${bind(new Date(query.to).toISOString())}::timestamptz`);
    }
    if (query.q?.trim()) {
      const pSearch = bind(`%${escapeLikePattern(query.q.trim())}%`);
      where.push(
        `(action ILIKE ${pSearch} ESCAPE '\\' OR actor ILIKE ${pSearch} ESCAPE '\\' OR actor_role ILIKE ${pSearch} ESCAPE '\\' OR resource_type ILIKE ${pSearch} ESCAPE '\\' OR resource_id ILIKE ${pSearch} ESCAPE '\\' OR correlation_id ILIKE ${pSearch} ESCAPE '\\' OR sanitized_metadata::text ILIKE ${pSearch} ESCAPE '\\')`,
      );
    }

    const whereSql = where.join(' AND ');
    const countRes = await this.runQuery<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit_events WHERE ${whereSql}`,
      values,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const pLimit = bind(safeLimit);
    const pOffset = bind(safeOffset);
    const rowsRes = await this.runQuery(
      `SELECT * FROM audit_events WHERE ${whereSql} ORDER BY timestamp DESC LIMIT ${pLimit} OFFSET ${pOffset}`,
      values,
    );
    const logs = rowsRes.rows.map(mapAuditRow);
    return {
      logs,
      total,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + logs.length < total,
    };
  }

  async recordAudit(event: AuditEventInput): Promise<AuditEvent> {
    const id = `aud-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const correlationId = event.correlationId ?? `corr-${crypto.randomUUID()}`;
    const sanitized = sanitizeMetadataForLog(event.metadata ?? {});
    const res = await this.runQuery(
      `INSERT INTO audit_events (
         id, timestamp, actor, actor_role, action, resource_type, resource_id,
         severity, outcome, correlation_id, sanitized_metadata, is_demo_data
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,FALSE)
       RETURNING *`,
      [
        id,
        nowIso,
        event.actor,
        event.actorRole,
        event.action,
        event.resourceType,
        event.resourceId,
        event.severity,
        event.outcome,
        correlationId,
        JSON.stringify(sanitized),
      ],
    );
    return mapAuditRow(res.rows[0]);
  }

  async previewExpiredRecords(policy: RetentionPolicyDays | number): Promise<RetentionPurgePreview> {
    const resolved = normalizeRetentionPolicy(policy);
    const [aRes, tRes, cRes] = await Promise.all([
      this.runQuery<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM audit_events WHERE is_demo_data = FALSE AND timestamp < $1::timestamptz',
        [resolved.auditCutoffAt],
      ),
      this.runQuery<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM ai_traces WHERE is_demo_data = FALSE AND timestamp < $1::timestamptz',
        [resolved.auditCutoffAt],
      ),
      this.runQuery<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM conversations WHERE is_demo_data = FALSE AND updated_at < $1::timestamptz',
        [resolved.chatCutoffAt],
      ),
    ]);
    const auditLogs = Number(aRes.rows[0]?.cnt ?? 0);
    const traces = Number(tRes.rows[0]?.cnt ?? 0);
    const conversations = Number(cRes.rows[0]?.cnt ?? 0);
    return {
      auditRetentionDays: resolved.auditRetentionDays,
      chatRetentionDays: resolved.chatRetentionDays,
      auditCutoffAt: resolved.auditCutoffAt,
      chatCutoffAt: resolved.chatCutoffAt,
      counts: {
        auditLogs,
        traces,
        conversations,
        total: auditLogs + traces + conversations,
      },
    };
  }

  async purgeExpiredRecords(policy: RetentionPolicyDays | number): Promise<RetentionPurgeResult> {
    const resolved = normalizeRetentionPolicy(policy);
    return this.withTransaction(async (client) => {
      const aRes = await client.query(
        'DELETE FROM audit_events WHERE is_demo_data = FALSE AND timestamp < $1::timestamptz',
        [resolved.auditCutoffAt],
      );
      const tRes = await client.query(
        'DELETE FROM ai_traces WHERE is_demo_data = FALSE AND timestamp < $1::timestamptz',
        [resolved.auditCutoffAt],
      );
      const cRes = await client.query(
        'DELETE FROM conversations WHERE is_demo_data = FALSE AND updated_at < $1::timestamptz',
        [resolved.chatCutoffAt],
      );
      return {
        deletedAuditLogs: aRes.rowCount ?? 0,
        deletedTraces: tRes.rowCount ?? 0,
        deletedConversations: cRes.rowCount ?? 0,
        auditCutoffAt: resolved.auditCutoffAt,
        chatCutoffAt: resolved.chatCutoffAt,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Persistent Encrypted OIDC Sessions (PostgreSQL)
  // ---------------------------------------------------------------------------
  async saveOidcSessionRecord(record: OidcSessionRecord): Promise<void> {
    await this.runQuery(
      `INSERT INTO oidc_sessions (
         session_id_hash, user_id, token_ciphertext, created_at, last_active_at, max_expires_at, updated_at
       ) VALUES ($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::timestamptz,NOW())
       ON CONFLICT (session_id_hash) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         token_ciphertext = EXCLUDED.token_ciphertext,
         last_active_at = EXCLUDED.last_active_at,
         max_expires_at = EXCLUDED.max_expires_at,
         updated_at = NOW()`,
      [
        record.sessionIdHash,
        record.userId,
        record.tokenCiphertext,
        record.createdAt,
        record.lastActiveAt,
        record.maxExpiresAt,
      ],
    );
  }

  async getOidcSessionRecord(sessionIdHash: string): Promise<OidcSessionRecord | null> {
    const res = await this.runQuery(
      `SELECT session_id_hash, user_id, token_ciphertext, created_at, last_active_at, max_expires_at
         FROM oidc_sessions
        WHERE session_id_hash = $1
        LIMIT 1`,
      [sessionIdHash],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      sessionIdHash: String(row.session_id_hash),
      userId: row.user_id ? String(row.user_id) : null,
      tokenCiphertext: String(row.token_ciphertext),
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      lastActiveAt: new Date(row.last_active_at as string | Date).toISOString(),
      maxExpiresAt: new Date(row.max_expires_at as string | Date).toISOString(),
    };
  }

  async touchOidcSessionRecord(sessionIdHash: string, lastActiveAt: string): Promise<void> {
    await this.runQuery(
      `UPDATE oidc_sessions
          SET last_active_at = $2::timestamptz,
              updated_at = NOW()
        WHERE session_id_hash = $1`,
      [sessionIdHash, lastActiveAt],
    );
  }

  async deleteOidcSessionRecord(sessionIdHash: string): Promise<void> {
    await this.runQuery('DELETE FROM oidc_sessions WHERE session_id_hash = $1', [sessionIdHash]);
  }

  async purgeExpiredOidcSessions(idleCutoffIso: string): Promise<number> {
    const res = await this.runQuery(
      `DELETE FROM oidc_sessions
        WHERE max_expires_at <= NOW()
           OR last_active_at <= $1::timestamptz`,
      [idleCutoffIso],
    );
    return res.rowCount ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Distributed OAuth PKCE Pending States (PostgreSQL single-use atomic store)
  // ---------------------------------------------------------------------------
  async saveOAuthStateRecord(record: OAuthPendingStateRecord): Promise<void> {
    await this.runQuery(
      `INSERT INTO oauth_pending_states (
         state_hash, nonce_hash, code_verifier_ciphertext, oidc_nonce, redirect_uri, expires_at, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,COALESCE($7::timestamptz, NOW()))
       ON CONFLICT (state_hash) DO UPDATE SET
         nonce_hash = EXCLUDED.nonce_hash,
         code_verifier_ciphertext = EXCLUDED.code_verifier_ciphertext,
         oidc_nonce = EXCLUDED.oidc_nonce,
         redirect_uri = EXCLUDED.redirect_uri,
         expires_at = EXCLUDED.expires_at`,
      [
        record.stateHash,
        record.nonceHash,
        record.codeVerifierCiphertext,
        record.oidcNonce,
        record.redirectUri,
        record.expiresAt,
        record.createdAt ?? new Date().toISOString(),
      ],
    );
  }

  async consumeOAuthStateRecord(stateHash: string): Promise<OAuthPendingStateRecord | null> {
    const res = await this.runQuery(
      `DELETE FROM oauth_pending_states
        WHERE state_hash = $1
        RETURNING state_hash, nonce_hash, code_verifier_ciphertext, oidc_nonce, redirect_uri, expires_at, created_at`,
      [stateHash],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      stateHash: String(row.state_hash),
      nonceHash: String(row.nonce_hash),
      codeVerifierCiphertext: String(row.code_verifier_ciphertext),
      oidcNonce: String(row.oidc_nonce),
      redirectUri: String(row.redirect_uri),
      expiresAt: new Date(row.expires_at as string | Date).toISOString(),
      createdAt: row.created_at ? new Date(row.created_at as string | Date).toISOString() : new Date().toISOString(),
    };
  }

  async purgeExpiredOAuthStates(): Promise<number> {
    const res = await this.runQuery(
      'DELETE FROM oauth_pending_states WHERE expires_at <= NOW()',
    );
    return res.rowCount ?? 0;
  }
}
