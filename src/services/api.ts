/**
 * Typed frontend API client for NexusAI Knowledge Hub.
 * Never embeds API keys or credentials. Sends simulated demo identity header only for RBAC exploration.
 */
import type {
  AIRequestTrace,
  AgentDefinition,
  AgentExecution,
  AgentId,
  ApplicationSettings,
  AuditEvent,
  ChatMessage,
  Conversation,
  DataClassification,
  Department,
  DocumentChunk,
  DocumentFileType,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  GovernanceFinding,
  IntegrationStatus,
  KnowledgeBase,
  OverviewDashboardData,
  RetrievalResult,
  SearchMode,
  SessionContext,
  User,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const LIVE_TOKEN_STORAGE_KEY = 'nexus_live_access_token';
let activeDemoUserId = 'user-admin';
let demoIdentityHeaderEnabled = true;
let liveAccessToken: string | null = null;

function readStoredToken(): string | null {
  if (liveAccessToken) return liveAccessToken;
  try {
    const val = typeof window !== 'undefined' ? window.sessionStorage.getItem(LIVE_TOKEN_STORAGE_KEY) : null;
    if (val && val.trim()) {
      liveAccessToken = val.trim();
      return liveAccessToken;
    }
  } catch {
    // Ignore storage access errors in restricted iframes.
  }
  return null;
}

export function setAccessToken(token: string | null) {
  const cleaned = token?.trim() || null;
  liveAccessToken = cleaned;
  try {
    if (typeof window !== 'undefined') {
      if (cleaned) window.sessionStorage.setItem(LIVE_TOKEN_STORAGE_KEY, cleaned);
      else window.sessionStorage.removeItem(LIVE_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export function getAccessToken(): string | null {
  return readStoredToken();
}

export function clearAccessToken() {
  setAccessToken(null);
}

export function setActiveSimulatedUserId(id: string) {
  activeDemoUserId = id;
}

export function getActiveSimulatedUserId(): string {
  return activeDemoUserId;
}

export function setDemoIdentityHeaderEnabled(enabled: boolean) {
  demoIdentityHeaderEnabled = enabled;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  const token = readStoredToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else if (demoIdentityHeaderEnabled && activeDemoUserId) {
    // Simulated identity header is attached ONLY when operating in DEMO mode without a verified Bearer token.
    headers['X-Nexus-User-Id'] = activeDemoUserId;
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiError(`Invalid JSON response (${res.status}).`, res.status, 'INVALID_JSON');
    }
  }
  if (!res.ok) {
    const errObj = json.error as { message?: string; code?: string } | undefined;
    throw new ApiError(
      errObj?.message || `Request failed (${res.status}).`,
      res.status,
      errObj?.code || `HTTP_${res.status}`,
    );
  }
  return json as T;
}

export const api = {
  getLiveHealth: () => request<{ status: string; timestamp: string; mode: 'DEMO' | 'LIVE' }>('/api/health/live'),
  getUsers: () => request<{ users: User[]; note: string; isSimulatedCatalog?: boolean }>('/api/session/users'),
  getSessionMe: () => request<SessionContext>('/api/session/me'),
  getHealth: () => request<{ status: string; mode: string; missingRequirements?: string[]; integrations: IntegrationStatus }>('/api/health/ready'),
  getOverview: () => request<OverviewDashboardData>('/api/dashboard/overview'),

  getKnowledgeBases: () => request<{ knowledgeBases: KnowledgeBase[] }>('/api/knowledge-bases'),
  createKnowledgeBase: (body: {
    name: string;
    description: string;
    department: Department;
    classification: DataClassification;
    owner: string;
  }) => request<{ knowledgeBase: KnowledgeBase }>('/api/knowledge-bases', { method: 'POST', body: JSON.stringify(body) }),
  updateKnowledgeBase: (id: string, body: Partial<{ name: string; description: string; department: Department; classification: DataClassification }>) =>
    request<{ knowledgeBase: KnowledgeBase }>(`/api/knowledge-bases/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteKnowledgeBase: (id: string) =>
    request<{ deleted: boolean }>(`/api/knowledge-bases/${id}`, { method: 'DELETE' }),

  getDocuments: (params?: { knowledgeBaseId?: string; department?: string; status?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.knowledgeBaseId) qs.set('knowledgeBaseId', params.knowledgeBaseId);
    if (params?.department) qs.set('department', params.department);
    if (params?.status) qs.set('status', params.status);
    if (params?.q) qs.set('q', params.q);
    return request<{ documents: DocumentRecord[] }>(`/api/documents?${qs.toString()}`);
  },
  getDocumentDetail: (id: string) =>
    request<{ document: DocumentRecord; chunks: Array<Omit<DocumentChunk, 'embedding'>> }>(`/api/documents/${id}`),
  uploadDocument: (body: {
    knowledgeBaseId: string;
    title: string;
    description: string;
    department: Department;
    category: string;
    tags: string[];
    owner: string;
    classification: DataClassification;
    fileName: string;
    fileSizeBytes: number;
    content: string;
  }) => request<{ document: DocumentRecord }>('/api/documents/upload', { method: 'POST', body: JSON.stringify(body) }),
  updateDocument: (id: string, body: Partial<Pick<DocumentRecord, 'title' | 'description' | 'department' | 'category' | 'tags' | 'classification'>>) =>
    request<{ document: DocumentRecord }>(`/api/documents/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  reindexDocument: (id: string) =>
    request<{ document: DocumentRecord }>(`/api/documents/${id}/reindex`, { method: 'POST' }),
  deleteDocument: (id: string) =>
    request<{ deleted: boolean }>(`/api/documents/${id}`, { method: 'DELETE' }),

  search: (body: {
    query: string;
    mode: SearchMode;
    topK: number;
    similarityThreshold: number;
    hybridWeight: number;
    maxContextChars: number;
    rerankEnabled: boolean;
    knowledgeBaseIds?: string[];
    departments?: Department[];
    fileTypes?: DocumentFileType[];
    classifications?: DataClassification[];
    allowLexicalFallback?: boolean;
  }) =>
    request<{
      query: string;
      mode: SearchMode;
      modeRequested?: SearchMode;
      latencyMs: number;
      totalMatches: number;
      isSimulatedVector: boolean;
      embeddingModelUsed?: string | null;
      embeddingDimensions?: number | null;
      lexicalFallbackUsed?: boolean;
      fallbackReason?: string;
      incompatibleChunksSkipped?: number;
      results: RetrievalResult[];
    }>('/api/search', { method: 'POST', body: JSON.stringify(body) }),

  getConversations: () => request<{ conversations: Conversation[] }>('/api/conversations'),
  createConversation: (title?: string, knowledgeBaseId?: string) =>
    request<{ conversation: Conversation }>('/api/conversations', { method: 'POST', body: JSON.stringify({ title, knowledgeBaseId }) }),
  renameConversation: (id: string, title: string) =>
    request<{ conversation: Conversation }>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  deleteConversation: (id: string) =>
    request<{ deleted: boolean }>(`/api/conversations/${id}`, { method: 'DELETE' }),
  sendChatQuery: (body: {
    conversationId?: string;
    query: string;
    knowledgeBaseId: string;
    departmentFilter: Department | 'All';
    model: string;
    searchMode: SearchMode;
    topK: number;
  }) => request<{ conversation: Conversation; assistantMessage: ChatMessage }>('/api/chat/query', { method: 'POST', body: JSON.stringify(body) }),
  sendFeedback: (conversationId: string, messageId: string, feedback: 'up' | 'down' | null) =>
    request<{ message: ChatMessage }>(`/api/conversations/${conversationId}/messages/${messageId}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    }),

  getAgents: () => request<{ agents: AgentDefinition[]; executions: AgentExecution[] }>('/api/agents'),
  runAgent: (body: { agentId: AgentId; objective: string; targetDocumentId?: string; departmentFilter: Department | 'All' }) =>
    request<{ execution: AgentExecution }>('/api/agents/run', { method: 'POST', body: JSON.stringify(body) }),
  decideAgentApproval: (runId: string, decision: 'Approved' | 'Rejected', note: string) =>
    request<{ execution: AgentExecution }>(`/api/agents/runs/${runId}/decision`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
  cancelAgentRun: (runId: string) =>
    request<{ execution: AgentExecution }>(`/api/agents/runs/${runId}/cancel`, { method: 'POST' }),

  getEvaluations: () => request<{ datasets: EvaluationDataset[]; runs: EvaluationRun[] }>('/api/evaluations'),
  createEvaluationDataset: (body: {
    name: string;
    description: string;
    knowledgeBaseId: string;
    testCases: Array<{
      question: string;
      expectedAnswer: string;
      expectedSourceTitles: string[];
      department: Department;
      category: string;
    }>;
  }) => request<{ dataset: EvaluationDataset }>('/api/evaluations/datasets', { method: 'POST', body: JSON.stringify(body) }),
  runEvaluation: (body: { datasetId: string; model: string; passThreshold: number }) =>
    request<{ run: EvaluationRun }>('/api/evaluations/run', { method: 'POST', body: JSON.stringify(body) }),

  getObservabilityMetrics: () =>
    request<{
      totalRequests: number;
      successfulRequests: number;
      failedRequests: number;
      errorRate: number;
      avgLatencyMs: number;
      avgRetrievalLatencyMs: number;
      avgGenerationLatencyMs: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      estimatedCostUsd: number;
      modelDistribution: Array<{ model: string; count: number }>;
      pricing: ApplicationSettings['aiModel']['pricing'];
      telemetryNotice: string;
    }>('/api/observability/metrics'),
  getTraces: () => request<{ traces: AIRequestTrace[] }>('/api/observability/traces'),

  getGovernance: () =>
    request<{
      findings: GovernanceFinding[];
      approvals: Array<{
        executionId: string;
        agentName: string;
        status: string;
        id: string;
        actionTitle: string;
        actionDescription: string;
        riskLevel: string;
        decision?: string;
        decidedBy?: string;
        decidedAt?: string;
      }>;
      disclaimer: string;
    }>('/api/governance/findings'),
  updateGovernanceFinding: (id: string, body: { status: GovernanceFinding['status']; owner?: string }) =>
    request<{ finding: GovernanceFinding }>(`/api/governance/findings/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  scanTextGovernance: (text: string) =>
    request<{
      injection: { flagged: boolean; highestSeverity: string; matches: Array<{ label: string; severity: string }> };
      pii: Array<{ type: string; count: number; redactedSamples: string[] }>;
      overallRisk: string;
    }>('/api/governance/scan', { method: 'POST', body: JSON.stringify({ text }) }),

  getAuditLogs: (params?: { actor?: string; action?: string; resourceType?: string; severity?: string; outcome?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.actor) qs.set('actor', params.actor);
    if (params?.action) qs.set('action', params.action);
    if (params?.resourceType) qs.set('resourceType', params.resourceType);
    if (params?.severity) qs.set('severity', params.severity);
    if (params?.outcome) qs.set('outcome', params.outcome);
    if (params?.q) qs.set('q', params.q);
    return request<{ logs: AuditEvent[] }>(`/api/audit-logs?${qs.toString()}`);
  },

  getSettings: () => request<{ settings: ApplicationSettings; integrations: IntegrationStatus }>('/api/settings'),
  updateSettings: (body: Partial<ApplicationSettings>) =>
    request<{ settings: ApplicationSettings; integrations: IntegrationStatus }>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
};
