/**
 * Shared TypeScript domain models for NexusAI Knowledge Hub.
 * Kept strictly free of Node-only or browser-only imports.
 */

export type AppMode = 'DEMO' | 'LIVE';

export type AuthMode = 'demo-simulated' | 'live-verified';

export type UserRole =
  | 'Platform Administrator'
  | 'Knowledge Manager'
  | 'Department User'
  | 'Security Auditor'
  | 'AI Operator';

export type Department =
  | 'Information Technology'
  | 'Cybersecurity'
  | 'Human Resources'
  | 'Finance'
  | 'Legal and Compliance'
  | 'Operations'
  | 'Engineering'
  | 'Procurement'
  | 'Customer Support';

export const DEPARTMENTS: Department[] = [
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

export const USER_ROLES: UserRole[] = [
  'Platform Administrator',
  'Knowledge Manager',
  'Department User',
  'Security Auditor',
  'AI Operator',
];

export type DataClassification = 'Public' | 'Internal' | 'Confidential' | 'Restricted';

export type DocumentFileType = 'txt' | 'md' | 'csv' | 'json' | 'pdf' | 'docx';

export type DocumentStatus =
  | 'Uploaded'
  | 'Validating'
  | 'Extracting'
  | 'Chunking'
  | 'Embedding'
  | 'Indexed'
  | 'Failed';

export type RiskLevel = 'Informational' | 'Low' | 'Medium' | 'High' | 'Critical';

export type SearchMode = 'hybrid' | 'keyword' | 'vector';

export type AgentStatus =
  | 'Pending'
  | 'Running'
  | 'Waiting for approval'
  | 'Completed'
  | 'Failed'
  | 'Cancelled';

export type AuditOutcome = 'Success' | 'Denied' | 'Failed' | 'Pending';

export type EmbeddingSource = 'gemini-embedding-2' | 'deterministic-demo-hash';

export type IntegrationState =
  | 'connected'
  | 'configured'
  | 'degraded'
  | 'unavailable'
  | 'demo-local'
  | 'unconfigured';

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  department: Department;
  allowedDepartments: Department[];
  maxClassification: DataClassification;
  isSimulatedIdentity: boolean;
  tenantId?: string;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  department: Department;
  classification: DataClassification;
  owner: string;
  ownerId?: string;
  documentCount: number;
  chunkCount: number;
  embeddingModel: string;
  embeddingDimensions?: number;
  vectorBackend: 'demo-local' | 'pgvector';
  createdAt: string;
  updatedAt: string;
  isDemoData: boolean;
}

export interface IngestionStageRecord {
  stage:
    | 'Upload'
    | 'File validation'
    | 'Text extraction'
    | 'Normalization'
    | 'Chunking'
    | 'Embedding generation'
    | 'Vector indexing'
    | 'Metadata storage'
    | 'Retrieval readiness';
  status: 'completed' | 'active' | 'pending' | 'failed' | 'skipped';
  detail: string;
  timestamp?: string;
}

export interface DocumentRecord {
  id: string;
  knowledgeBaseId: string;
  title: string;
  description: string;
  department: Department;
  category: string;
  tags: string[];
  owner: string;
  ownerId?: string;
  classification: DataClassification;
  fileType: DocumentFileType;
  fileName: string;
  fileSizeBytes: number;
  version: string;
  uploadTimestamp: string;
  updatedAt: string;
  processingStatus: DocumentStatus;
  processingProgress: number;
  errorMessage?: string;
  chunkCount: number;
  embeddingModel?: string;
  embeddingDimensions?: number;
  sourceReference: string;
  contentPreview: string;
  rawText?: string;
  pipeline: IngestionStageRecord[];
  isDemoData: boolean;
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  knowledgeBaseId: string;
  documentTitle: string;
  department: Department;
  classification: DataClassification;
  fileType: DocumentFileType;
  sourceReference: string;
  section?: string;
  pageNumber?: number;
  chunkIndex: number;
  text: string;
  tokenEstimate: number;
  embedding?: number[];
  embeddingSource: EmbeddingSource;
  embeddingModel?: string;
  embeddingDimensions?: number;
  isDemoData?: boolean;
  updatedAt: string;
}

export interface RetrievalParams {
  mode: SearchMode;
  topK: number;
  similarityThreshold: number;
  hybridWeight: number; // 0 = keyword only, 1 = vector only
  maxContextChars: number;
  rerankEnabled: boolean;
  knowledgeBaseIds?: string[];
  departments?: Department[];
  fileTypes?: DocumentFileType[];
  classifications?: DataClassification[];
  updatedAfter?: string;
  allowLexicalFallback?: boolean;
}

export interface RetrievalResult {
  chunkId: string;
  documentId: string;
  knowledgeBaseId: string;
  documentTitle: string;
  department: Department;
  classification: DataClassification;
  fileType: DocumentFileType;
  section?: string;
  pageNumber?: number;
  sourceReference: string;
  snippet: string;
  fullText: string;
  updatedAt: string;
  score: number;
  keywordScore?: number;
  vectorScore?: number;
  rerankScore?: number;
  scoreMethod: 'gemini-embedding-cosine' | 'bm25-lexical' | 'hybrid-demo-tfidf-hash' | 'hybrid-gemini-bm25';
  embeddingModel?: string;
  embeddingDimensions?: number;
  isSimulatedVector: boolean;
}

export interface RetrievalMetadata {
  modeRequested: SearchMode;
  modeExecuted: SearchMode;
  retrievalBackend?: 'postgres-pgvector-hybrid' | 'postgres-pgvector-cosine' | 'postgres-fts-lexical' | 'in-memory-demo' | 'in-memory-live-fallback' | 'in-memory-keyword';
  embeddingModelUsed: string | null;
  embeddingDimensions: number | null;
  isSimulatedVector: boolean;
  lexicalFallbackUsed: boolean;
  fallbackReason?: string;
  chunksConsidered: number;
  authorizedChunks: number;
  incompatibleChunksSkipped: number;
}

export interface Citation {
  id: string;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  department: Department;
  section?: string;
  pageNumber?: number;
  sourceReference: string;
  snippet: string;
  score?: number;
  scoreMethod?: RetrievalResult['scoreMethod'];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  citations?: Citation[];
  evidenceRedacted?: boolean;
  retrievalDetails?: {
    mode: SearchMode;
    modeExecuted?: SearchMode;
    chunksConsidered: number;
    chunksUsed: number;
    incompatibleChunksSkipped?: number;
    retrievalLatencyMs: number;
    generationLatencyMs: number;
    modelUsed: string;
    embeddingModelUsed?: string | null;
    lexicalFallbackUsed?: boolean;
    fallbackReason?: string;
    groundingStatus: 'grounded-live' | 'grounded-demo' | 'insufficient-evidence' | 'injection-blocked';
    securityFlags: string[];
    inputTokensEstimated: number;
    outputTokensEstimated: number;
    usageType?: 'actual-recorded' | 'estimated' | 'demo-metric';
    estimatedCostUsd: number;
    isSimulatedResponse: boolean;
    pipelineStages: Array<{ name: string; durationMs: number; status: 'ok' | 'warn' | 'blocked' }>;
  };
  feedback?: 'up' | 'down' | null;
}

export interface Conversation {
  id: string;
  title: string;
  ownerId: string;
  knowledgeBaseId: string;
  departmentFilter: Department | 'All';
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  isDemoData: boolean;
}

export interface ConversationSummary {
  id: string;
  title: string;
  ownerId: string;
  knowledgeBaseId: string;
  departmentFilter: Department | 'All';
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  hasRedactedEvidence?: boolean;
  isDemoData: boolean;
}

export type AgentId =
  | 'knowledge-research'
  | 'document-analysis'
  | 'it-support'
  | 'policy-compliance';

export interface AgentDefinition {
  id: AgentId;
  name: string;
  description: string;
  category: string;
  allowedTools: string[];
  maxSteps: number;
  maxDurationSeconds: number;
  requiresApprovalFor: string[];
  safetyNotice: string;
}

export interface AgentStepRecord {
  id: string;
  stepNumber: number;
  stage: 'Objective' | 'Planning' | 'Tool selection' | 'Knowledge retrieval' | 'Analysis' | 'Review' | 'Final output';
  title: string;
  detail: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutputSummary?: string;
  durationMs: number;
  status: 'completed' | 'waiting' | 'failed' | 'skipped';
  timestamp: string;
}

export interface AgentPendingApproval {
  id: string;
  actionTitle: string;
  actionDescription: string;
  riskLevel: RiskLevel;
  proposedPayload: Record<string, unknown>;
  decision?: 'Approved' | 'Rejected';
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
}

export interface AgentExecution {
  id: string;
  agentId: AgentId;
  agentName: string;
  ownerId: string;
  department?: Department;
  objective: string;
  targetDocumentId?: string;
  status: AgentStatus;
  mode: AppMode;
  isSimulated: boolean;
  startedAt: string;
  completedAt?: string;
  durationMs: number;
  stepsUsed: number;
  maxSteps: number;
  steps: AgentStepRecord[];
  citations: Citation[];
  finalOutput: string;
  failureReason?: string;
  severityEstimate?: RiskLevel;
  pendingApproval?: AgentPendingApproval;
  isDemoData: boolean;
}

export interface AgentExecutionSummary {
  id: string;
  agentId: AgentId;
  agentName: string;
  ownerId: string;
  department?: Department;
  objective: string;
  targetDocumentId?: string;
  status: AgentStatus;
  mode: AppMode;
  isSimulated: boolean;
  startedAt: string;
  completedAt?: string;
  durationMs: number;
  stepsUsed: number;
  maxSteps: number;
  failureReason?: string;
  severityEstimate?: RiskLevel;
  hasRedactedEvidence?: boolean;
  pendingApprovalStatus?: 'Pending' | 'Approved' | 'Rejected' | 'None';
  isDemoData: boolean;
}

export interface EvaluationTestCase {
  id: string;
  question: string;
  expectedAnswer: string;
  expectedSourceTitles: string[];
  department: Department;
  category: string;
}

export interface EvaluationDataset {
  id: string;
  name: string;
  description: string;
  ownerId?: string;
  knowledgeBaseId: string;
  testCases: EvaluationTestCase[];
  createdAt: string;
  updatedAt: string;
  isDemoData: boolean;
}

export interface EvaluationCaseResult {
  testCaseId: string;
  question: string;
  expectedAnswer: string;
  generatedAnswer: string;
  expectedSourceTitles: string[];
  retrievedSourceTitles: string[];
  retrievedContextPreview: string;
  retrievalRelevance: number;
  contextRelevance: number;
  groundedness: number;
  citationAccuracy: number;
  answerCompleteness: number;
  answerRelevance: number;
  unsupportedClaimRate: number;
  latencyMs: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
  passed: boolean;
  failureReasons: string[];
}

export interface EvaluationRun {
  id: string;
  datasetId: string;
  datasetName: string;
  ownerId?: string;
  model: string;
  evaluationMethod: 'heuristic-lexical-overlap' | 'gemini-assisted-with-heuristics';
  passThreshold: number;
  startedAt: string;
  completedAt: string;
  totalCases: number;
  passedCases: number;
  passRate: number;
  aggregate: {
    retrievalRelevance: number;
    contextRelevance: number;
    groundedness: number;
    citationAccuracy: number;
    answerCompleteness: number;
    answerRelevance: number;
    unsupportedClaimRate: number;
    avgLatencyMs: number;
    totalTokens: number;
    totalEstimatedCostUsd: number;
  };
  results: EvaluationCaseResult[];
  isDemoData: boolean;
}

export interface AIRequestTrace {
  id: string;
  timestamp: string;
  operationType: 'rag-chat' | 'semantic-search' | 'embedding' | 'agent-run' | 'evaluation' | 'governance-check';
  modelName: string;
  status: 'Success' | 'Blocked' | 'Failed';
  totalLatencyMs: number;
  retrievalDurationMs: number;
  generationDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  usageType: 'actual-recorded' | 'estimated' | 'demo-metric';
  stages: Array<{ name: string; durationMs: number; status: 'ok' | 'warn' | 'error' }>;
  errorSummary?: string;
  isDemoData: boolean;
}

export type GovernanceArea =
  | 'Prompt injection'
  | 'Sensitive information exposure'
  | 'Personally identifiable information'
  | 'Hallucination'
  | 'Unauthorized retrieval'
  | 'Unsafe agent tool usage'
  | 'Data privacy'
  | 'Model misuse'
  | 'Human oversight'
  | 'Access control violations';

export interface GovernanceFinding {
  id: string;
  title: string;
  area: GovernanceArea;
  riskLevel: RiskLevel;
  status: 'Open' | 'In Remediation' | 'Mitigated' | 'Accepted Risk';
  description: string;
  recommendation: string;
  resourceRef: string;
  owner: string;
  detectedAt: string;
  updatedAt: string;
  isDemoData: boolean;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  actor: string;
  actorRole: UserRole;
  action: string;
  resourceType:
    | 'KnowledgeBase'
    | 'Document'
    | 'Conversation'
    | 'AgentExecution'
    | 'GovernanceFinding'
    | 'EvaluationRun'
    | 'Settings'
    | 'Auth'
    | 'Search';
  resourceId: string;
  severity: RiskLevel;
  outcome: AuditOutcome;
  correlationId: string;
  sanitizedMetadata: Record<string, string | number | boolean>;
  isDemoData: boolean;
}

export interface ModelPricingEntry {
  model: string;
  inputPer1MTokensUsd: number;
  outputPer1MTokensUsd: number;
}

export interface ApplicationSettings {
  general: {
    workspaceName: string;
    workspaceDescription: string;
    defaultLanguage: string;
    theme: 'dark';
    timezone: string;
    appMode: AppMode;
  };
  aiModel: {
    defaultModel: string;
    thinkingLevel: 'minimal' | 'low' | 'medium' | 'high';
    maxOutputTokens: number;
    systemInstruction: string;
    streamingEnabled: boolean;
    pricing: ModelPricingEntry[];
  };
  retrieval: {
    chunkSize: number;
    chunkOverlap: number;
    topK: number;
    similarityThreshold: number;
    hybridWeight: number;
    maxContextChars: number;
    rerankingEnabled: boolean;
  };
  security: {
    sessionTimeoutMinutes: number;
    maxDocumentSizeMb: number;
    allowedFileFormats: DocumentFileType[];
    dataRetentionDays: number;
    chatRetentionDays: number;
    logSensitivePrompts: boolean;
    enforceServerSideRbac: boolean;
  };
}

export interface RetentionPurgePreview {
  auditRetentionDays: number;
  chatRetentionDays: number;
  auditCutoffAt: string;
  chatCutoffAt: string;
  counts: {
    auditLogs: number;
    traces: number;
    conversations: number;
    total: number;
  };
}

export interface IntegrationCheck {
  status: IntegrationState;
  label: string;
  detail: string;
}

export interface IntegrationStatus {
  backend: IntegrationCheck;
  auth: IntegrationCheck;
  database: IntegrationCheck;
  embeddings: IntegrationCheck;
  gemini: IntegrationCheck;
  rateLimiter?: IntegrationCheck;
}

export interface WorkspaceDefaults {
  defaultLanguage: string;
  timezone: string;
  defaultModel: string;
  streamingEnabled: boolean;
  topK: number;
  similarityThreshold: number;
  hybridWeight: number;
  maxContextChars: number;
  rerankingEnabled: boolean;
  sessionTimeoutMinutes: number;
  maxDocumentSizeMb?: number;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface AuditLogQueryResult {
  logs: AuditEvent[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface SessionContext {
  user: User;
  appMode: AppMode;
  authMode: AuthMode;
  workspaceName: string;
  workspaceDescription?: string;
  workspaceDefaults?: WorkspaceDefaults;
  allowDemoIdentitySwitch: boolean;
  integrations: IntegrationStatus;
}

export interface OverviewDashboardData {
  mode: AppMode;
  dataNotice: string;
  kpis: {
    totalDocuments: number;
    indexedChunks: number;
    knowledgeBases: number;
    totalAiQueries: number;
    activeAiAgents: number;
    avgRetrievalLatencyMs: number;
    avgResponseLatencyMs: number;
    estimatedTokenConsumption: number;
    estimatedApiCostUsd: number;
    evaluationSuccessRate: number;
    governanceAlerts: number;
  };
  queriesOverTime: Array<{ date: string; queries: number; grounded: number; blocked: number }>;
  ingestionTrends: Array<{ date: string; documents: number; chunks: number }>;
  tokenUsageByModel: Array<{ model: string; inputTokens: number; outputTokens: number }>;
  costByDepartment: Array<{ department: string; costUsd: number; queries: number }>;
  usageByCategory: Array<{ category: string; value: number }>;
  qualityTrends: Array<{ run: string; groundedness: number; citationAccuracy: number; relevance: number }>;
  recentDocuments: DocumentRecord[];
  recentConversations: Array<{
    id: string;
    title: string;
    updatedAt: string;
    messageCount: number;
    departmentFilter: string;
    hasRedactedEvidence?: boolean;
  }>;
  topTopics: Array<{ topic: string; queries: number; department: Department }>;
  recentAlerts: GovernanceFinding[];
  recentAgentExecutions: AgentExecutionSummary[];
  recommendedActions: Array<{ id: string; title: string; description: string; route: string; priority: RiskLevel }>;
  health: IntegrationStatus;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}
