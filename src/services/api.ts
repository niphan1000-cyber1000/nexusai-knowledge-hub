/**
 * Typed frontend API client for NexusAI Knowledge Hub.
 * Never embeds API keys or credentials. Sends simulated demo identity header only for RBAC exploration.
 */
import type {
  AIRequestTrace,
  AgentDefinition,
  AgentExecution,
  AgentExecutionSummary,
  AgentId,
  ApplicationSettings,
  AuditLogQueryResult,
  ChatMessage,
  Conversation,
  ConversationSummary,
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
  RetentionPurgePreview,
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

let activeDemoUserId = 'user-admin';
let demoIdentityHeaderEnabled = true;
// Optional developer/service Bearer token kept strictly in JS memory (never localStorage/sessionStorage).
let liveAccessToken: string | null = null;

export function setAccessToken(token: string | null) {
  liveAccessToken = token?.trim() || null;
}

export function getAccessToken(): string | null {
  return liveAccessToken;
}

export function clearAccessToken() {
  liveAccessToken = null;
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

function buildAuthHeaders(extra?: HeadersInit, includeJsonContentType = true): Record<string, string> {
  const headers: Record<string, string> = {
    ...(includeJsonContentType ? { 'Content-Type': 'application/json' } : {}),
    'X-Requested-With': 'NexusAI-Client',
    ...((extra as Record<string, string> | undefined) ?? {}),
  };
  if (liveAccessToken) {
    headers.Authorization = `Bearer ${liveAccessToken}`;
  } else if (demoIdentityHeaderEnabled && activeDemoUserId) {
    // Simulated identity header is attached ONLY when operating in DEMO mode without a verified Bearer token.
    headers['X-Nexus-User-Id'] = activeDemoUserId;
  }
  return headers;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildAuthHeaders(init?.headers);

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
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

export type ChatStreamEvent =
  | { type: 'meta'; conversationId: string; streaming: boolean }
  | { type: 'delta'; text: string }
  | { type: 'done'; conversation: Conversation; assistantMessage: ChatMessage };

export const api = {
  getLiveHealth: () => request<{ status: string; timestamp: string; mode: 'DEMO' | 'LIVE' }>('/api/health/live'),
  getAuthConfig: () => request<{ mode: 'DEMO' | 'LIVE'; ssoConfigured: boolean; providerName: string; redirectUri: string }>('/api/auth/config'),
  getAuthUrl: () => request<{ url: string }>('/api/auth/url'),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  getUsers: () => request<{ users: User[]; note: string; isSimulatedCatalog?: boolean }>('/api/session/users'),
  getSessionMe: () => request<SessionContext>('/api/session/me'),
  getHealth: () => request<{ status: string; mode: string; timestamp?: string; missingRequirements?: string[]; integrations?: IntegrationStatus }>('/api/health/ready'),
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

  getDocuments: (params?: {
    knowledgeBaseId?: string;
    department?: string;
    classification?: string;
    status?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.knowledgeBaseId) qs.set('knowledgeBaseId', params.knowledgeBaseId);
    if (params?.department) qs.set('department', params.department);
    if (params?.classification) qs.set('classification', params.classification);
    if (params?.status) qs.set('status', params.status);
    if (params?.q) qs.set('q', params.q);
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    return request<{
      documents: DocumentRecord[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    }>(`/api/documents?${qs.toString()}`);
  },
  getDocumentDetail: (id: string) =>
    request<{ document: DocumentRecord; chunks: Array<Omit<DocumentChunk, 'embedding'>> }>(`/api/documents/${id}`),
  uploadDocument: async (body: {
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
    file?: File | null;
  }): Promise<{ document: DocumentRecord }> => {
    if (body.file) {
      const formData = new FormData();
      formData.append('knowledgeBaseId', body.knowledgeBaseId);
      formData.append('title', body.title);
      formData.append('description', body.description);
      formData.append('department', body.department);
      formData.append('category', body.category);
      formData.append('tags', JSON.stringify(body.tags));
      formData.append('owner', body.owner);
      formData.append('classification', body.classification);
      formData.append('fileName', body.fileName);
      formData.append('file', body.file, body.fileName);

      const res = await fetch('/api/documents/upload', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(undefined, false),
        body: formData,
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
          errObj?.message || `Upload failed (${res.status}).`,
          res.status,
          errObj?.code || `HTTP_${res.status}`,
        );
      }
      return json as { document: DocumentRecord };
    }
    const { file: _ignored, ...jsonBody } = body;
    return request<{ document: DocumentRecord }>('/api/documents/upload', {
      method: 'POST',
      body: JSON.stringify(jsonBody),
    });
  },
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

  getConversations: (params?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    const queryStr = qs.toString();
    return request<{
      conversations: ConversationSummary[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    }>(`/api/conversations${queryStr ? `?${queryStr}` : ''}`);
  },
  getConversation: (id: string) => request<{ conversation: Conversation }>(`/api/conversations/${id}`),
  exportConversation: (id: string) =>
    request<{ exportedAt: string; conversation: Conversation }>(`/api/conversations/${id}/export`),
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
  sendChatQueryStream: async (
    body: {
      conversationId?: string;
      query: string;
      knowledgeBaseId: string;
      departmentFilter: Department | 'All';
      model: string;
      searchMode: SearchMode;
      topK: number;
    },
    onEvent: (event: ChatStreamEvent) => void,
  ): Promise<{ conversation: Conversation; assistantMessage: ChatMessage }> => {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      let errObj: { message?: string; code?: string } | undefined;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; code?: string } };
        errObj = parsed.error;
      } catch {
        // Ignore parse error
      }
      throw new ApiError(
        errObj?.message || `Streaming request failed (${res.status}).`,
        res.status,
        errObj?.code || `HTTP_${res.status}`,
      );
    }

    if (!res.body) {
      throw new ApiError('Response body stream unavailable.', 500, 'STREAM_UNAVAILABLE');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalPayload: { conversation: Conversation; assistantMessage: ChatMessage } | null = null;

    const processBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      if (eventName === 'error') {
        throw new ApiError(
          typeof parsed.message === 'string' ? parsed.message : 'Streaming failed.',
          500,
          typeof parsed.code === 'string' ? parsed.code : 'STREAM_ERROR',
        );
      }
      if (eventName === 'meta') {
        onEvent({
          type: 'meta',
          conversationId: String(parsed.conversationId ?? ''),
          streaming: Boolean(parsed.streaming),
        });
      } else if (eventName === 'delta') {
        onEvent({ type: 'delta', text: String(parsed.text ?? '') });
      } else if (eventName === 'done') {
        finalPayload = parsed as unknown as { conversation: Conversation; assistantMessage: ChatMessage };
        onEvent({ type: 'done', ...finalPayload });
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
      } else if (done) {
        buffer += decoder.decode();
      }
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const chunk = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (chunk) processBlock(chunk);
        boundary = buffer.indexOf('\n\n');
      }
      if (done) {
        if (buffer.trim()) processBlock(buffer.trim());
        break;
      }
    }

    if (!finalPayload) {
      throw new ApiError('Stream ended before completion payload arrived.', 500, 'STREAM_INCOMPLETE');
    }
    return finalPayload;
  },
  sendFeedback: (conversationId: string, messageId: string, feedback: 'up' | 'down' | null) =>
    request<{ message: ChatMessage }>(`/api/conversations/${conversationId}/messages/${messageId}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    }),

  getAgents: (params?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    const queryStr = qs.toString();
    return request<{
      agents: AgentDefinition[];
      executions: AgentExecutionSummary[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    }>(`/api/agents${queryStr ? `?${queryStr}` : ''}`);
  },
  getAgentRun: (id: string) => request<{ execution: AgentExecution }>(`/api/agents/runs/${id}`),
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

  getAuditLogs: (params?: {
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
  }) => {
    const qs = new URLSearchParams();
    if (params?.actor) qs.set('actor', params.actor);
    if (params?.action) qs.set('action', params.action);
    if (params?.resourceType) qs.set('resourceType', params.resourceType);
    if (params?.severity) qs.set('severity', params.severity);
    if (params?.outcome) qs.set('outcome', params.outcome);
    if (params?.q) qs.set('q', params.q);
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (typeof params?.limit === 'number') qs.set('limit', String(params.limit));
    if (typeof params?.offset === 'number') qs.set('offset', String(params.offset));
    return request<AuditLogQueryResult & { totalReturned?: number; possiblyTruncated?: boolean }>(
      `/api/audit-logs?${qs.toString()}`,
    );
  },

  getSettings: () => request<{ settings: ApplicationSettings; integrations: IntegrationStatus }>('/api/settings'),
  updateSettings: (body: Partial<ApplicationSettings>) =>
    request<{ settings: ApplicationSettings; integrations: IntegrationStatus }>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
  previewRetentionPurge: (body?: { auditRetentionDays?: number; chatRetentionDays?: number }) =>
    request<{ preview: RetentionPurgePreview }>('/api/retention/preview', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  executeRetentionPurge: (body: { confirm: true; auditRetentionDays?: number; chatRetentionDays?: number }) =>
    request<{
      purged: boolean;
      auditRetentionDays: number;
      chatRetentionDays: number;
      deletedAuditLogs: number;
      deletedTraces: number;
      deletedConversations: number;
      auditCutoffAt: string;
      chatCutoffAt: string;
    }>('/api/retention/purge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
