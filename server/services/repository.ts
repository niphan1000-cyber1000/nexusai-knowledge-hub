/**
 * Typed Repository interface, DemoRepository (DEMO mode only), and
 * PostgresRepository integration boundary (LIVE mode fail-closed adapter).
 * Route handlers interact through repository methods instead of mutating arrays directly.
 */
import crypto from 'node:crypto';
import type {
  AIRequestTrace,
  AgentExecution,
  AppMode,
  ApplicationSettings,
  AuditEvent,
  Conversation,
  DocumentChunk,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  GovernanceFinding,
  IntegrationCheck,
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
  SEED_TRACES,
  SEED_USERS,
  buildSeedDocumentsAndChunks,
} from '../data/seed';
import { sanitizeMetadataForLog } from '../core/security';

export interface AuditEventInput extends Omit<AuditEvent, 'id' | 'timestamp' | 'correlationId' | 'sanitizedMetadata' | 'isDemoData'> {
  correlationId?: string;
  metadata?: Record<string, unknown>;
}

export interface KnowledgeRepository {
  readonly backendName: 'demo-local' | 'pgvector';
  readonly containsDemoSeedData: boolean;

  checkHealth(): Promise<IntegrationCheck>;
  isConnected(): boolean;

  // Identity (DEMO simulated catalog; returns null for missing/unknown users)
  listDemoUsers(): User[];
  getUserById(id?: string): User | null;

  // Settings
  getSettings(): ApplicationSettings;
  updateSettings(patch: Partial<ApplicationSettings>): ApplicationSettings;

  // Knowledge bases
  listKnowledgeBases(): KnowledgeBase[];
  getKnowledgeBaseById(id: string): KnowledgeBase | null;
  saveKnowledgeBase(kb: KnowledgeBase): KnowledgeBase;
  deleteKnowledgeBase(id: string): { deleted: boolean; removedDocumentIds: string[] };
  recomputeKbCounts(): void;

  // Documents & chunks
  listDocuments(): DocumentRecord[];
  getDocumentById(id: string): DocumentRecord | null;
  saveDocument(doc: DocumentRecord): DocumentRecord;
  saveDocumentAndChunks(doc: DocumentRecord, chunks: DocumentChunk[]): DocumentRecord;
  replaceDocumentChunks(docId: string, chunks: DocumentChunk[]): void;
  deleteDocument(id: string): boolean;
  listChunks(): DocumentChunk[];
  listChunksByDocumentId(docId: string): DocumentChunk[];

  // Conversations
  listConversations(): Conversation[];
  getConversationById(id: string): Conversation | null;
  saveConversation(conv: Conversation): Conversation;
  deleteConversation(id: string): boolean;

  // Agents
  listAgentExecutions(): AgentExecution[];
  getAgentExecutionById(id: string): AgentExecution | null;
  saveAgentExecution(execution: AgentExecution): AgentExecution;

  // Evaluations
  listEvaluationDatasets(): EvaluationDataset[];
  getEvaluationDatasetById(id: string): EvaluationDataset | null;
  saveEvaluationDataset(dataset: EvaluationDataset): EvaluationDataset;
  listEvaluationRuns(): EvaluationRun[];
  saveEvaluationRun(run: EvaluationRun): EvaluationRun;

  // Governance
  listGovernanceFindings(): GovernanceFinding[];
  getGovernanceFindingById(id: string): GovernanceFinding | null;
  saveGovernanceFinding(finding: GovernanceFinding): GovernanceFinding;

  // Telemetry & audit
  listTraces(): AIRequestTrace[];
  recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): AIRequestTrace;
  listAuditLogs(): AuditEvent[];
  recordAudit(event: AuditEventInput): AuditEvent;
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

  listDemoUsers(): User[] {
    return this.users.map((u) => ({ ...u }));
  }

  /**
   * Never defaults missing or unknown user IDs to Platform Administrator.
   */
  getUserById(id?: string): User | null {
    if (!id || !id.trim()) return null;
    const found = this.users.find((u) => u.id === id.trim());
    return found ? { ...found } : null;
  }

  getSettings(): ApplicationSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<ApplicationSettings>): ApplicationSettings {
    if (patch.general) this.settings.general = { ...this.settings.general, ...patch.general };
    if (patch.aiModel) this.settings.aiModel = { ...this.settings.aiModel, ...patch.aiModel };
    if (patch.retrieval) this.settings.retrieval = { ...this.settings.retrieval, ...patch.retrieval };
    if (patch.security) this.settings.security = { ...this.settings.security, ...patch.security };
    return this.settings;
  }

  listKnowledgeBases(): KnowledgeBase[] {
    this.recomputeKbCounts();
    return this.knowledgeBases;
  }

  getKnowledgeBaseById(id: string): KnowledgeBase | null {
    return this.knowledgeBases.find((k) => k.id === id) ?? null;
  }

  saveKnowledgeBase(kb: KnowledgeBase): KnowledgeBase {
    const idx = this.knowledgeBases.findIndex((k) => k.id === kb.id);
    if (idx === -1) {
      this.knowledgeBases.unshift(kb);
    } else {
      this.knowledgeBases[idx] = kb;
    }
    return kb;
  }

  deleteKnowledgeBase(id: string): { deleted: boolean; removedDocumentIds: string[] } {
    const exists = this.knowledgeBases.some((k) => k.id === id);
    if (!exists) return { deleted: false, removedDocumentIds: [] };
    const removedIds = this.documents.filter((d) => d.knowledgeBaseId === id).map((d) => d.id);
    const removedSet = new Set(removedIds);
    this.documents = this.documents.filter((d) => d.knowledgeBaseId !== id);
    this.chunks = this.chunks.filter((c) => !removedSet.has(c.documentId));
    this.knowledgeBases = this.knowledgeBases.filter((k) => k.id !== id);
    return { deleted: true, removedDocumentIds: removedIds };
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

  listDocuments(): DocumentRecord[] {
    return this.documents;
  }

  getDocumentById(id: string): DocumentRecord | null {
    return this.documents.find((d) => d.id === id) ?? null;
  }

  saveDocument(doc: DocumentRecord): DocumentRecord {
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

  saveDocumentAndChunks(doc: DocumentRecord, chunks: DocumentChunk[]): DocumentRecord {
    this.chunks = this.chunks.filter((c) => c.documentId !== doc.id);
    this.chunks.push(...chunks);
    return this.saveDocument(doc);
  }

  replaceDocumentChunks(docId: string, chunks: DocumentChunk[]): void {
    this.chunks = this.chunks.filter((c) => c.documentId !== docId);
    this.chunks.push(...chunks);
    this.recomputeKbCounts();
  }

  deleteDocument(id: string): boolean {
    const before = this.documents.length;
    this.documents = this.documents.filter((d) => d.id !== id);
    this.chunks = this.chunks.filter((c) => c.documentId !== id);
    this.recomputeKbCounts();
    return this.documents.length < before;
  }

  listChunks(): DocumentChunk[] {
    return this.chunks;
  }

  listChunksByDocumentId(docId: string): DocumentChunk[] {
    return this.chunks.filter((c) => c.documentId === docId);
  }

  listConversations(): Conversation[] {
    return this.conversations;
  }

  getConversationById(id: string): Conversation | null {
    return this.conversations.find((c) => c.id === id) ?? null;
  }

  saveConversation(conv: Conversation): Conversation {
    const idx = this.conversations.findIndex((c) => c.id === conv.id);
    if (idx === -1) {
      this.conversations.unshift(conv);
    } else {
      this.conversations[idx] = conv;
    }
    return conv;
  }

  deleteConversation(id: string): boolean {
    const before = this.conversations.length;
    this.conversations = this.conversations.filter((c) => c.id !== id);
    return this.conversations.length < before;
  }

  listAgentExecutions(): AgentExecution[] {
    return this.agentExecutions;
  }

  getAgentExecutionById(id: string): AgentExecution | null {
    return this.agentExecutions.find((r) => r.id === id) ?? null;
  }

  saveAgentExecution(execution: AgentExecution): AgentExecution {
    const idx = this.agentExecutions.findIndex((r) => r.id === execution.id);
    if (idx === -1) {
      this.agentExecutions.unshift(execution);
    } else {
      this.agentExecutions[idx] = execution;
    }
    return execution;
  }

  listEvaluationDatasets(): EvaluationDataset[] {
    return this.evaluationDatasets;
  }

  getEvaluationDatasetById(id: string): EvaluationDataset | null {
    return this.evaluationDatasets.find((d) => d.id === id) ?? null;
  }

  saveEvaluationDataset(dataset: EvaluationDataset): EvaluationDataset {
    const idx = this.evaluationDatasets.findIndex((d) => d.id === dataset.id);
    if (idx === -1) {
      this.evaluationDatasets.unshift(dataset);
    } else {
      this.evaluationDatasets[idx] = dataset;
    }
    return dataset;
  }

  listEvaluationRuns(): EvaluationRun[] {
    return this.evaluationRuns;
  }

  saveEvaluationRun(run: EvaluationRun): EvaluationRun {
    this.evaluationRuns.unshift(run);
    return run;
  }

  listGovernanceFindings(): GovernanceFinding[] {
    return this.governanceFindings;
  }

  getGovernanceFindingById(id: string): GovernanceFinding | null {
    return this.governanceFindings.find((f) => f.id === id) ?? null;
  }

  saveGovernanceFinding(finding: GovernanceFinding): GovernanceFinding {
    const idx = this.governanceFindings.findIndex((f) => f.id === finding.id);
    if (idx === -1) {
      this.governanceFindings.unshift(finding);
    } else {
      this.governanceFindings[idx] = finding;
    }
    return finding;
  }

  listTraces(): AIRequestTrace[] {
    return this.traces;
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

  listAuditLogs(): AuditEvent[] {
    return this.auditLogs;
  }

  recordAudit(event: AuditEventInput): AuditEvent {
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
}

/**
 * PostgreSQL + pgvector integration boundary for LIVE mode.
 * Intentionally never seeds demo data and never reports 'connected'
 * merely because DATABASE_URL is present in the environment.
 * Attach a real `pg` Pool + parameterized SQL implementation (matching
 * `database/migrations/001_init_pgvector.sql`) to enable live persistence.
 */
export class PostgresRepository implements KnowledgeRepository {
  readonly backendName = 'pgvector' as const;
  readonly containsDemoSeedData = false;
  private readonly settings: ApplicationSettings;

  constructor(private readonly databaseUrl: string | undefined) {
    this.settings = structuredClone(DEFAULT_SETTINGS);
    this.settings.general.appMode = 'LIVE';
  }

  async checkHealth(): Promise<IntegrationCheck> {
    if (!this.databaseUrl) {
      return {
        status: 'unconfigured',
        label: 'PostgreSQL Unconfigured',
        detail: 'DATABASE_URL is not set. Live persistence is unavailable.',
      };
    }
    return {
      status: 'configured',
      label: 'Configured (Not Connected)',
      detail: 'DATABASE_URL is present, but no PostgreSQL pg driver/pool is connected in this runtime.',
    };
  }

  isConnected(): boolean {
    return false;
  }

  private unavailable(): never {
    const err = new Error(
      'PostgreSQL + pgvector adapter is not connected in this runtime. Configure a live pg pool before running LIVE persistence operations.',
    );
    (err as Error & { code?: string; status?: number }).code = 'DATABASE_UNAVAILABLE';
    (err as Error & { code?: string; status?: number }).status = 503;
    throw err;
  }

  listDemoUsers(): User[] {
    return [];
  }

  getUserById(_id?: string): User | null {
    return null;
  }

  getSettings(): ApplicationSettings {
    return this.settings;
  }

  updateSettings(_patch: Partial<ApplicationSettings>): ApplicationSettings {
    return this.unavailable();
  }

  listKnowledgeBases(): KnowledgeBase[] {
    return [];
  }

  getKnowledgeBaseById(_id: string): KnowledgeBase | null {
    return null;
  }

  saveKnowledgeBase(_kb: KnowledgeBase): KnowledgeBase {
    return this.unavailable();
  }

  deleteKnowledgeBase(_id: string): { deleted: boolean; removedDocumentIds: string[] } {
    return this.unavailable();
  }

  recomputeKbCounts(): void {
    // No-op until live PostgreSQL driver is connected
  }

  listDocuments(): DocumentRecord[] {
    return [];
  }

  getDocumentById(_id: string): DocumentRecord | null {
    return null;
  }

  saveDocument(_doc: DocumentRecord): DocumentRecord {
    return this.unavailable();
  }

  saveDocumentAndChunks(_doc: DocumentRecord, _chunks: DocumentChunk[]): DocumentRecord {
    return this.unavailable();
  }

  replaceDocumentChunks(_docId: string, _chunks: DocumentChunk[]): void {
    this.unavailable();
  }

  deleteDocument(_id: string): boolean {
    return this.unavailable();
  }

  listChunks(): DocumentChunk[] {
    return [];
  }

  listChunksByDocumentId(_docId: string): DocumentChunk[] {
    return [];
  }

  listConversations(): Conversation[] {
    return [];
  }

  getConversationById(_id: string): Conversation | null {
    return null;
  }

  saveConversation(_conv: Conversation): Conversation {
    return this.unavailable();
  }

  deleteConversation(_id: string): boolean {
    return this.unavailable();
  }

  listAgentExecutions(): AgentExecution[] {
    return [];
  }

  getAgentExecutionById(_id: string): AgentExecution | null {
    return null;
  }

  saveAgentExecution(_execution: AgentExecution): AgentExecution {
    return this.unavailable();
  }

  listEvaluationDatasets(): EvaluationDataset[] {
    return [];
  }

  getEvaluationDatasetById(_id: string): EvaluationDataset | null {
    return null;
  }

  saveEvaluationDataset(_dataset: EvaluationDataset): EvaluationDataset {
    return this.unavailable();
  }

  listEvaluationRuns(): EvaluationRun[] {
    return [];
  }

  saveEvaluationRun(_run: EvaluationRun): EvaluationRun {
    return this.unavailable();
  }

  listGovernanceFindings(): GovernanceFinding[] {
    return [];
  }

  getGovernanceFindingById(_id: string): GovernanceFinding | null {
    return null;
  }

  saveGovernanceFinding(_finding: GovernanceFinding): GovernanceFinding {
    return this.unavailable();
  }

  listTraces(): AIRequestTrace[] {
    return [];
  }

  recordTrace(trace: Omit<AIRequestTrace, 'id' | 'timestamp'>): AIRequestTrace {
    return {
      id: `tr-unpersisted-${crypto.randomUUID().slice(0, 6)}`,
      timestamp: new Date().toISOString(),
      ...trace,
    };
  }

  listAuditLogs(): AuditEvent[] {
    return [];
  }

  recordAudit(event: AuditEventInput): AuditEvent {
    return {
      id: `aud-unpersisted-${crypto.randomUUID().slice(0, 6)}`,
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
      isDemoData: false,
    };
  }
}

export function createRepository(mode: AppMode, databaseUrl?: string): KnowledgeRepository {
  if (mode === 'LIVE') {
    return new PostgresRepository(databaseUrl);
  }
  return new DemoRepository({ seed: true, initialMode: 'DEMO' });
}

export const repo: KnowledgeRepository = createRepository('DEMO');
