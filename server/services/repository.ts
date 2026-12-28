/**
 * Typed Repository interface and local DEMO implementation.
 * Replace DemoRepository with a PostgreSQL + pgvector implementation for production.
 */
import crypto from 'node:crypto';
import type {
  AIRequestTrace,
  AgentExecution,
  ApplicationSettings,
  AuditEvent,
  Conversation,
  DocumentChunk,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  GovernanceFinding,
  KnowledgeBase,
  User,
} from '../../shared/types';
import {
  DEFAULT_SETTINGS,
  SEED_AGENT_EXECUTIONS,
  SEED_AUDIT_LOGS,
  SEED_CONVERSATIONS,
  SEED_EVAL_DATASETS,
  SEED_EVAL_RUNS,
  SEED_GOVERNANCE_FINDINGS,
  SEED_KNOWLEDGE_BASES,
  SEED_TRACES,
  SEED_USERS,
  buildSeedDocumentsAndChunks,
} from '../data/seed';
import { sanitizeMetadataForLog } from '../core/security';

export class DemoRepository {
  public readonly users: User[] = structuredClone(SEED_USERS);
  public knowledgeBases: KnowledgeBase[] = [];
  public documents: DocumentRecord[] = [];
  public chunks: DocumentChunk[] = [];
  public conversations: Conversation[] = structuredClone(SEED_CONVERSATIONS);
  public agentExecutions: AgentExecution[] = structuredClone(SEED_AGENT_EXECUTIONS);
  public evaluationDatasets: EvaluationDataset[] = structuredClone(SEED_EVAL_DATASETS);
  public evaluationRuns: EvaluationRun[] = structuredClone(SEED_EVAL_RUNS);
  public governanceFindings: GovernanceFinding[] = structuredClone(SEED_GOVERNANCE_FINDINGS);
  public traces: AIRequestTrace[] = structuredClone(SEED_TRACES);
  public auditLogs: AuditEvent[] = structuredClone(SEED_AUDIT_LOGS);
  public settings: ApplicationSettings = structuredClone(DEFAULT_SETTINGS);

  constructor() {
    const seeded = buildSeedDocumentsAndChunks();
    this.knowledgeBases = seeded.knowledgeBases;
    this.documents = seeded.documents;
    this.chunks = seeded.chunks;
    void SEED_KNOWLEDGE_BASES;
  }

  getUserById(id?: string): User {
    if (!id) return this.users[0];
    return this.users.find((u) => u.id === id) ?? this.users[0];
  }

  recomputeKbCounts(): void {
    this.knowledgeBases = this.knowledgeBases.map((kb) => {
      const kbDocs = this.documents.filter((d) => d.knowledgeBaseId === kb.id);
      const indexedChunks = kbDocs
        .filter((d) => d.processingStatus === 'Indexed')
        .reduce((sum, d) => sum + d.chunkCount, 0);
      return {
        ...kb,
        documentCount: kbDocs.length,
        chunkCount: indexedChunks,
      };
    });
  }

  recordAudit(event: Omit<AuditEvent, 'id' | 'timestamp' | 'correlationId' | 'sanitizedMetadata' | 'isDemoData'> & {
    correlationId?: string;
    metadata?: Record<string, unknown>;
  }): AuditEvent {
    const created: AuditEvent = {
      id: `aud-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      actor: event.actor,
      actorRole: event.actorRole,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      severity: event.severity,
      outcome: event.outcome,
      correlationId: event.correlationId ?? `corr-${crypto.randomUUID().slice(0, 6)}`,
      sanitizedMetadata: sanitizeMetadataForLog(event.metadata ?? {}),
      isDemoData: this.settings.general.appMode === 'DEMO',
    };
    this.auditLogs.unshift(created);
    if (this.auditLogs.length > 250) this.auditLogs.length = 250;
    return created;
  }

  recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): AIRequestTrace {
    const created: AIRequestTrace = {
      id: `tr-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      ...trace,
    };
    this.traces.unshift(created);
    if (this.traces.length > 200) this.traces.length = 200;
    return created;
  }
}

export const repo = new DemoRepository();
