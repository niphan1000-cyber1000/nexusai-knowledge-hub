/**
 * Typed async Repository interface, DemoRepository (DEMO mode only), and
 * repository factory selecting PostgresRepository strictly in LIVE mode.
 */
import crypto from 'node:crypto';
import type {
  AIRequestTrace,
  AgentExecution,
  AppMode,
  ApplicationSettings,
  AuditEvent,
  AuditLogQueryResult,
  Conversation,
  DocumentChunk,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  GovernanceFinding,
  IntegrationCheck,
  KnowledgeBase,
  RetentionPurgePreview,
  RetrievalMetadata,
  RetrievalParams,
  RetrievalResult,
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
  SEED_TRACES,
  SEED_USERS,
  buildSeedDocumentsAndChunks,
} from '../data/seed';
import { sanitizeMetadataForLog } from '../core/security';
import { applyAgentCancellation, applyApprovalDecision, isTerminalAgentStatus } from '../core/agentStateMachine';
import { PostgresRepository, type PostgresRepositoryOptions } from './postgresRepository';

export interface AuditEventInput extends Omit<AuditEvent, 'id' | 'timestamp' | 'correlationId' | 'sanitizedMetadata' | 'isDemoData'> {
  timestamp?: string;
  correlationId?: string;
  metadata?: Record<string, unknown>;
}

export interface AuditLogQuery {
  actor?: string;
  action?: string;
  resourceType?: string;
  severity?: string;
  outcome?: string;
  q?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface HybridDbSearchResult {
  results: RetrievalResult[];
  incompatibleChunksSkipped: number;
  chunksConsidered: number;
  authorizedChunks: number;
  retrievalBackend: NonNullable<RetrievalMetadata['retrievalBackend']>;
}

export interface RetentionPolicyDays {
  auditRetentionDays: number;
  chatRetentionDays: number;
}

export interface RetentionPurgeResult {
  deletedAuditLogs: number;
  deletedTraces: number;
  deletedConversations: number;
  auditCutoffAt: string;
  chatCutoffAt: string;
}

export interface OidcSessionRecord {
  sessionIdHash: string;
  userId: string | null;
  tokenCiphertext: string;
  createdAt: string;
  lastActiveAt: string;
  maxExpiresAt: string;
}

export interface OAuthPendingStateRecord {
  stateHash: string;
  nonceHash: string;
  codeVerifierCiphertext: string;
  oidcNonce: string;
  redirectUri: string;
  expiresAt: string;
  createdAt: string;
}

export function normalizeRetentionPolicy(
  policy: RetentionPolicyDays | number,
): {
  auditRetentionDays: number;
  chatRetentionDays: number;
  auditCutoffAt: string;
  chatCutoffAt: string;
  auditCutoffMs: number;
  chatCutoffMs: number;
} {
  const clamp = (d: number) => Math.max(7, Math.min(3650, Math.floor(d)));
  const rawAudit = typeof policy === 'number' ? policy : policy.auditRetentionDays;
  const rawChat = typeof policy === 'number' ? policy : policy.chatRetentionDays;
  const auditRetentionDays = clamp(rawAudit);
  const chatRetentionDays = clamp(rawChat);
  const now = Date.now();
  const auditCutoffMs = now - auditRetentionDays * 86_400_000;
  const chatCutoffMs = now - chatRetentionDays * 86_400_000;
  return {
    auditRetentionDays,
    chatRetentionDays,
    auditCutoffAt: new Date(auditCutoffMs).toISOString(),
    chatCutoffAt: new Date(chatCutoffMs).toISOString(),
    auditCutoffMs,
    chatCutoffMs,
  };
}

export interface KnowledgeRepository {
  readonly backendName: 'demo-local' | 'pgvector';
  readonly containsDemoSeedData: boolean;

  checkHealth(): Promise<IntegrationCheck>;
  isConnected(): boolean;
  close(): Promise<void>;

  // Identity
  listDemoUsers(): Promise<User[]>;
  getUserById(id?: string): Promise<User | null>;
  resolveUserByExternalIdentity?(issuer: string, subject: string): Promise<User | null>;
  upsertUser?(user: User, externalSubject?: string, issuer?: string): Promise<User>;

  // Settings
  getSettings(): Promise<ApplicationSettings>;
  updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings>;

  // Knowledge bases
  listKnowledgeBases(): Promise<KnowledgeBase[]>;
  getKnowledgeBaseById(id: string): Promise<KnowledgeBase | null>;
  saveKnowledgeBase(kb: KnowledgeBase): Promise<KnowledgeBase>;
  deleteKnowledgeBase(id: string): Promise<{ deleted: boolean; removedDocumentIds: string[] }>;

  // Documents & chunks
  listDocuments(): Promise<DocumentRecord[]>;
  getDocumentById(id: string): Promise<DocumentRecord | null>;
  saveDocument(doc: DocumentRecord): Promise<DocumentRecord>;
  saveDocumentAndChunks(doc: DocumentRecord, chunks: DocumentChunk[]): Promise<DocumentRecord>;
  replaceDocumentChunks(docId: string, chunks: DocumentChunk[]): Promise<void>;
  deleteDocument(id: string): Promise<boolean>;
  listChunks(): Promise<DocumentChunk[]>;
  listChunksByDocumentId(docId: string): Promise<DocumentChunk[]>;

  // Optional database-native pgvector hybrid retrieval
  searchChunksHybrid?(params: {
    query: string;
    queryVector: number[] | null;
    retrievalParams: RetrievalParams;
    user: User;
    expectedEmbeddingModel: string;
    expectedEmbeddingDimensions: number;
  }): Promise<HybridDbSearchResult>;

  // Conversations
  listConversations(): Promise<Conversation[]>;
  getConversationById(id: string): Promise<Conversation | null>;
  saveConversation(conv: Conversation): Promise<Conversation>;
  deleteConversation(id: string): Promise<boolean>;

  // Agents (atomic approval/cancellation state machine)
  listAgentExecutions(): Promise<AgentExecution[]>;
  getAgentExecutionById(id: string): Promise<AgentExecution | null>;
  saveAgentExecution(execution: AgentExecution): Promise<AgentExecution>;
  decideAgentApproval(id: string, decision: 'Approved' | 'Rejected', decider: User, note: string): Promise<AgentExecution>;
  cancelAgentExecution(id: string): Promise<AgentExecution>;

  // Evaluations
  listEvaluationDatasets(): Promise<EvaluationDataset[]>;
  getEvaluationDatasetById(id: string): Promise<EvaluationDataset | null>;
  saveEvaluationDataset(dataset: EvaluationDataset): Promise<EvaluationDataset>;
  listEvaluationRuns(): Promise<EvaluationRun[]>;
  saveEvaluationRun(run: EvaluationRun): Promise<EvaluationRun>;

  // Governance
  listGovernanceFindings(): Promise<GovernanceFinding[]>;
  getGovernanceFindingById(id: string): Promise<GovernanceFinding | null>;
  saveGovernanceFinding(finding: GovernanceFinding): Promise<GovernanceFinding>;

  // Telemetry & audit
  listTraces(limit?: number): Promise<AIRequestTrace[]>;
  recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): Promise<AIRequestTrace>;
  listAuditLogs(limit?: number): Promise<AuditEvent[]>;
  queryAuditLogs(query: AuditLogQuery): Promise<AuditLogQueryResult>;
  recordAudit(event: AuditEventInput): Promise<AuditEvent>;
  previewExpiredRecords(policy: RetentionPolicyDays | number): Promise<RetentionPurgePreview>;
  purgeExpiredRecords(policy: RetentionPolicyDays | number): Promise<RetentionPurgeResult>;

  // Persistent OIDC sessions & distributed PKCE OAuth state (PostgreSQL encrypted storage)
  saveOidcSessionRecord?(record: OidcSessionRecord): Promise<void>;
  getOidcSessionRecord?(sessionIdHash: string): Promise<OidcSessionRecord | null>;
  touchOidcSessionRecord?(sessionIdHash: string, lastActiveAt: string): Promise<void>;
  deleteOidcSessionRecord?(sessionIdHash: string): Promise<void>;
  purgeExpiredOidcSessions?(idleCutoffIso: string): Promise<number>;

  saveOAuthStateRecord?(record: OAuthPendingStateRecord): Promise<void>;
  consumeOAuthStateRecord?(stateHash: string): Promise<OAuthPendingStateRecord | null>;
  purgeExpiredOAuthStates?(): Promise<number>;
}

export class DemoRepository implements KnowledgeRepository {
  readonly backendName = 'demo-local' as const;
  readonly containsDemoSeedData = true;

  private users: User[] = structuredClone(SEED_USERS);
  private knowledgeBases: KnowledgeBase[] = [];
  private documents: DocumentRecord[] = [];
  private chunks: DocumentChunk[] = [];
  private conversations: Conversation[] = structuredClone(SEED_CONVERSATIONS);
  private agentExecutions: AgentExecution[] = structuredClone(SEED_AGENT_EXECUTIONS);
  private evaluationDatasets: EvaluationDataset[] = structuredClone(SEED_EVAL_DATASETS);
  private evaluationRuns: EvaluationRun[] = structuredClone(SEED_EVAL_RUNS);
  private governanceFindings: GovernanceFinding[] = structuredClone(SEED_GOVERNANCE_FINDINGS);
  private traces: AIRequestTrace[] = structuredClone(SEED_TRACES);
  private auditLogs: AuditEvent[] = structuredClone(SEED_AUDIT_LOGS);
  private settings: ApplicationSettings = structuredClone(DEFAULT_SETTINGS);

  constructor(options?: { seed?: boolean; initialMode?: AppMode }) {
    const shouldSeed = options?.seed ?? true;
    if (options?.initialMode) {
      this.settings.general.appMode = options.initialMode;
    }
    if (shouldSeed) {
      const seeded = buildSeedDocumentsAndChunks();
      this.knowledgeBases = seeded.knowledgeBases;
      this.documents = seeded.documents;
      this.chunks = seeded.chunks;
    } else {
      this.users = [];
      this.knowledgeBases = [];
      this.documents = [];
      this.chunks = [];
      this.conversations = [];
      this.agentExecutions = [];
      this.evaluationDatasets = [];
      this.evaluationRuns = [];
      this.governanceFindings = [];
      this.traces = [];
      this.auditLogs = [];
    }
  }

  async checkHealth(): Promise<IntegrationCheck> {
    return {
      status: 'demo-local',
      label: 'Demo Repository (In-Memory)',
      detail: 'Running local in-memory DemoRepository. Not connected to PostgreSQL + pgvector.',
    };
  }

  isConnected(): boolean {
    return false;
  }

  async close(): Promise<void> {
    // Nothing to close for in-memory demo store.
  }

  async listDemoUsers(): Promise<User[]> {
    return this.users.map((u) => ({ ...u }));
  }

  async getUserById(id?: string): Promise<User | null> {
    if (!id || !id.trim()) return null;
    const found = this.users.find((u) => u.id === id.trim());
    return found ? { ...found } : null;
  }

  async upsertUser(user: User): Promise<User> {
    const idx = this.users.findIndex((u) => u.id === user.id);
    const copy = { ...user, allowedDepartments: [...user.allowedDepartments] };
    if (idx === -1) {
      this.users.push(copy);
    } else {
      this.users[idx] = copy;
    }
    return { ...copy };
  }

  async getSettings(): Promise<ApplicationSettings> {
    return this.settings;
  }

  async updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings> {
    if (patch.general) this.settings.general = { ...this.settings.general, ...patch.general };
    if (patch.aiModel) this.settings.aiModel = { ...this.settings.aiModel, ...patch.aiModel };
    if (patch.retrieval) this.settings.retrieval = { ...this.settings.retrieval, ...patch.retrieval };
    if (patch.security) this.settings.security = { ...this.settings.security, ...patch.security };
    return this.settings;
  }

  private recomputeKbCounts(): void {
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

  async listKnowledgeBases(): Promise<KnowledgeBase[]> {
    this.recomputeKbCounts();
    return this.knowledgeBases;
  }

  async getKnowledgeBaseById(id: string): Promise<KnowledgeBase | null> {
    return this.knowledgeBases.find((k) => k.id === id) ?? null;
  }

  async saveKnowledgeBase(kb: KnowledgeBase): Promise<KnowledgeBase> {
    const idx = this.knowledgeBases.findIndex((k) => k.id === kb.id);
    if (idx === -1) {
      this.knowledgeBases.unshift(kb);
    } else {
      this.knowledgeBases[idx] = kb;
    }
    return kb;
  }

  async deleteKnowledgeBase(id: string): Promise<{ deleted: boolean; removedDocumentIds: string[] }> {
    const exists = this.knowledgeBases.some((k) => k.id === id);
    if (!exists) return { deleted: false, removedDocumentIds: [] };
    const removedIds = this.documents.filter((d) => d.knowledgeBaseId === id).map((d) => d.id);
    const removedSet = new Set(removedIds);
    this.documents = this.documents.filter((d) => d.knowledgeBaseId !== id);
    this.chunks = this.chunks.filter((c) => !removedSet.has(c.documentId));
    this.knowledgeBases = this.knowledgeBases.filter((k) => k.id !== id);
    return { deleted: true, removedDocumentIds: removedIds };
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return this.documents;
  }

  async getDocumentById(id: string): Promise<DocumentRecord | null> {
    return this.documents.find((d) => d.id === id) ?? null;
  }

  async saveDocument(doc: DocumentRecord): Promise<DocumentRecord> {
    const idx = this.documents.findIndex((d) => d.id === doc.id);
    if (idx === -1) {
      this.documents.unshift(doc);
    } else {
      this.documents[idx] = doc;
      for (const chunk of this.chunks) {
        if (chunk.documentId === doc.id) {
          chunk.documentTitle = doc.title;
          chunk.department = doc.department;
          chunk.classification = doc.classification;
          chunk.updatedAt = doc.updatedAt;
        }
      }
    }
    this.recomputeKbCounts();
    return doc;
  }

  async saveDocumentAndChunks(doc: DocumentRecord, chunks: DocumentChunk[]): Promise<DocumentRecord> {
    this.chunks = this.chunks.filter((c) => c.documentId !== doc.id);
    this.chunks.push(...chunks);
    return this.saveDocument(doc);
  }

  async replaceDocumentChunks(docId: string, chunks: DocumentChunk[]): Promise<void> {
    this.chunks = this.chunks.filter((c) => c.documentId !== docId);
    this.chunks.push(...chunks);
    this.recomputeKbCounts();
  }

  async deleteDocument(id: string): Promise<boolean> {
    const before = this.documents.length;
    this.documents = this.documents.filter((d) => d.id !== id);
    this.chunks = this.chunks.filter((c) => c.documentId !== id);
    this.recomputeKbCounts();
    return this.documents.length < before;
  }

  async listChunks(): Promise<DocumentChunk[]> {
    return this.chunks;
  }

  async listChunksByDocumentId(docId: string): Promise<DocumentChunk[]> {
    return this.chunks.filter((c) => c.documentId === docId);
  }

  async listConversations(): Promise<Conversation[]> {
    return this.conversations;
  }

  async getConversationById(id: string): Promise<Conversation | null> {
    return this.conversations.find((c) => c.id === id) ?? null;
  }

  async saveConversation(conv: Conversation): Promise<Conversation> {
    const idx = this.conversations.findIndex((c) => c.id === conv.id);
    if (idx === -1) {
      this.conversations.unshift(conv);
    } else {
      this.conversations[idx] = conv;
    }
    return conv;
  }

  async deleteConversation(id: string): Promise<boolean> {
    const before = this.conversations.length;
    this.conversations = this.conversations.filter((c) => c.id !== id);
    return this.conversations.length < before;
  }

  async listAgentExecutions(): Promise<AgentExecution[]> {
    return this.agentExecutions;
  }

  async getAgentExecutionById(id: string): Promise<AgentExecution | null> {
    return this.agentExecutions.find((r) => r.id === id) ?? null;
  }

  async saveAgentExecution(execution: AgentExecution): Promise<AgentExecution> {
    const idx = this.agentExecutions.findIndex((r) => r.id === execution.id);
    if (idx === -1) {
      const copy = structuredClone(execution);
      this.agentExecutions.unshift(copy);
      return copy;
    }
    const existing = this.agentExecutions[idx];
    if (isTerminalAgentStatus(existing.status)) {
      // Never allow an out-of-order completion/step save to overwrite a Cancelled, Failed, or Completed run.
      return existing;
    }
    const copy = structuredClone(execution);
    this.agentExecutions[idx] = copy;
    return copy;
  }

  async decideAgentApproval(
    id: string,
    decision: 'Approved' | 'Rejected',
    decider: User,
    note: string,
  ): Promise<AgentExecution> {
    const idx = this.agentExecutions.findIndex((r) => r.id === id);
    if (idx === -1) {
      const err = new Error('Agent execution record not found.') as Error & { code: string; status: number };
      err.code = 'AGENT_RUN_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    const next = applyApprovalDecision(this.agentExecutions[idx], decision, decider, note);
    this.agentExecutions[idx] = next;
    return next;
  }

  async cancelAgentExecution(id: string): Promise<AgentExecution> {
    const idx = this.agentExecutions.findIndex((r) => r.id === id);
    if (idx === -1) {
      const err = new Error('Agent execution not found.') as Error & { code: string; status: number };
      err.code = 'AGENT_RUN_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    const next = applyAgentCancellation(this.agentExecutions[idx]);
    this.agentExecutions[idx] = next;
    return next;
  }

  async listEvaluationDatasets(): Promise<EvaluationDataset[]> {
    return this.evaluationDatasets;
  }

  async getEvaluationDatasetById(id: string): Promise<EvaluationDataset | null> {
    return this.evaluationDatasets.find((d) => d.id === id) ?? null;
  }

  async saveEvaluationDataset(dataset: EvaluationDataset): Promise<EvaluationDataset> {
    const idx = this.evaluationDatasets.findIndex((d) => d.id === dataset.id);
    if (idx === -1) {
      this.evaluationDatasets.unshift(dataset);
    } else {
      this.evaluationDatasets[idx] = dataset;
    }
    return dataset;
  }

  async listEvaluationRuns(): Promise<EvaluationRun[]> {
    return this.evaluationRuns;
  }

  async saveEvaluationRun(run: EvaluationRun): Promise<EvaluationRun> {
    this.evaluationRuns.unshift(run);
    return run;
  }

  async listGovernanceFindings(): Promise<GovernanceFinding[]> {
    return this.governanceFindings;
  }

  async getGovernanceFindingById(id: string): Promise<GovernanceFinding | null> {
    return this.governanceFindings.find((f) => f.id === id) ?? null;
  }

  async saveGovernanceFinding(finding: GovernanceFinding): Promise<GovernanceFinding> {
    const idx = this.governanceFindings.findIndex((f) => f.id === finding.id);
    if (idx === -1) {
      this.governanceFindings.unshift(finding);
    } else {
      this.governanceFindings[idx] = finding;
    }
    return finding;
  }

  async listTraces(limit = 500): Promise<AIRequestTrace[]> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    return this.traces.slice(0, safeLimit);
  }

  async recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): Promise<AIRequestTrace> {
    const created: AIRequestTrace = {
      id: `tr-${crypto.randomUUID()}`,
      timestamp: new Date().toISOString(),
      ...trace,
    };
    this.traces.unshift(created);
    if (this.traces.length > 2000) this.traces.length = 2000;
    return created;
  }

  async listAuditLogs(limit = 500): Promise<AuditEvent[]> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    return this.auditLogs.slice(0, safeLimit);
  }

  async queryAuditLogs(query: AuditLogQuery): Promise<AuditLogQueryResult> {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(query.limit ?? 100)));
    const safeOffset = Math.max(0, Math.floor(query.offset ?? 0));
    let filtered = this.auditLogs;

    if (query.actor?.trim()) {
      const a = query.actor.trim().toLowerCase();
      filtered = filtered.filter((l) => l.actor.toLowerCase().includes(a));
    }
    if (query.action?.trim() && query.action !== 'All') {
      const act = query.action.trim().toLowerCase();
      filtered = filtered.filter((l) => l.action.toLowerCase().includes(act));
    }
    if (query.resourceType && query.resourceType !== 'All') {
      filtered = filtered.filter((l) => l.resourceType === query.resourceType);
    }
    if (query.severity && query.severity !== 'All') {
      filtered = filtered.filter((l) => l.severity === query.severity);
    }
    if (query.outcome && query.outcome !== 'All') {
      filtered = filtered.filter((l) => l.outcome === query.outcome);
    }
    if (query.from) {
      const fromMs = Date.parse(query.from);
      if (!Number.isNaN(fromMs)) {
        filtered = filtered.filter((l) => Date.parse(l.timestamp) >= fromMs);
      }
    }
    if (query.to) {
      const toMs = Date.parse(query.to);
      if (!Number.isNaN(toMs)) {
        filtered = filtered.filter((l) => Date.parse(l.timestamp) <= toMs);
      }
    }
    if (query.q?.trim()) {
      const needle = query.q.trim().toLowerCase();
      filtered = filtered.filter(
        (l) =>
          l.action.toLowerCase().includes(needle) ||
          l.actor.toLowerCase().includes(needle) ||
          l.actorRole.toLowerCase().includes(needle) ||
          l.resourceType.toLowerCase().includes(needle) ||
          l.resourceId.toLowerCase().includes(needle) ||
          l.correlationId.toLowerCase().includes(needle) ||
          JSON.stringify(l.sanitizedMetadata).toLowerCase().includes(needle),
      );
    }

    const total = filtered.length;
    const sorted = [...filtered].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    const logs = sorted.slice(safeOffset, safeOffset + safeLimit);
    return {
      logs,
      total,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + logs.length < total,
    };
  }

  async recordAudit(event: AuditEventInput): Promise<AuditEvent> {
    const created: AuditEvent = {
      id: `aud-${crypto.randomUUID()}`,
      timestamp: event.timestamp ?? new Date().toISOString(),
      actor: event.actor,
      actorRole: event.actorRole,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      severity: event.severity,
      outcome: event.outcome,
      correlationId: event.correlationId ?? `corr-${crypto.randomUUID()}`,
      sanitizedMetadata: sanitizeMetadataForLog(event.metadata ?? {}),
      isDemoData: this.settings.general.appMode === 'DEMO',
    };
    this.auditLogs.unshift(created);
    if (this.auditLogs.length > 10000) this.auditLogs.length = 10000;
    return created;
  }

  async previewExpiredRecords(policy: RetentionPolicyDays | number): Promise<RetentionPurgePreview> {
    const resolved = normalizeRetentionPolicy(policy);
    const auditLogs = this.auditLogs.filter((l) => Date.parse(l.timestamp) < resolved.auditCutoffMs).length;
    const traces = this.traces.filter((t) => Date.parse(t.timestamp) < resolved.auditCutoffMs).length;
    const conversations = this.conversations.filter((c) => Date.parse(c.updatedAt) < resolved.chatCutoffMs).length;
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
    const beforeAudits = this.auditLogs.length;
    this.auditLogs = this.auditLogs.filter((l) => Date.parse(l.timestamp) >= resolved.auditCutoffMs);
    const beforeTraces = this.traces.length;
    this.traces = this.traces.filter((t) => Date.parse(t.timestamp) >= resolved.auditCutoffMs);
    const beforeConvs = this.conversations.length;
    this.conversations = this.conversations.filter((c) => Date.parse(c.updatedAt) >= resolved.chatCutoffMs);
    return {
      deletedAuditLogs: beforeAudits - this.auditLogs.length,
      deletedTraces: beforeTraces - this.traces.length,
      deletedConversations: beforeConvs - this.conversations.length,
      auditCutoffAt: resolved.auditCutoffAt,
      chatCutoffAt: resolved.chatCutoffAt,
    };
  }
}

export { PostgresRepository };

export function createRepository(
  mode: AppMode,
  databaseUrl?: string,
  pgOptions?: Omit<PostgresRepositoryOptions, 'databaseUrl'>,
): KnowledgeRepository {
  if (mode === 'LIVE') {
    return new PostgresRepository({ databaseUrl, ...pgOptions });
  }
  return new DemoRepository({ seed: true, initialMode: 'DEMO' });
}
