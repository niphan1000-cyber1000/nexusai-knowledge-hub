/**
 * Pure security utilities and centralized RBAC / authorization policy helpers.
 * Enforces input hygiene, prompt-injection detection, PII scanning,
 * department/classification/ownership access checks, log sanitization, and rate limiting.
 */
import type {
  AgentExecution,
  Conversation,
  DataClassification,
  Department,
  DocumentFileType,
  DocumentRecord,
  EvaluationDataset,
  EvaluationRun,
  KnowledgeBase,
  User,
} from '../../shared/types';

export const CLASSIFICATION_RANK: Record<DataClassification, number> = {
  Public: 0,
  Internal: 1,
  Confidential: 2,
  Restricted: 3,
};

export type Permission =
  | 'knowledge:manage'
  | 'settings:read'
  | 'settings:write'
  | 'observability:read'
  | 'governance:read'
  | 'governance:manage'
  | 'governance:scan'
  | 'audit:read'
  | 'agent:run'
  | 'agent:approve'
  | 'evaluation:read'
  | 'evaluation:manage'
  | 'evaluation:run';

const ROLE_PERMISSIONS: Record<User['role'], Permission[]> = {
  'Platform Administrator': [
    'knowledge:manage',
    'settings:read',
    'settings:write',
    'observability:read',
    'governance:read',
    'governance:manage',
    'governance:scan',
    'audit:read',
    'agent:run',
    'agent:approve',
    'evaluation:read',
    'evaluation:manage',
    'evaluation:run',
  ],
  'Knowledge Manager': [
    'knowledge:manage',
    'settings:read',
    'agent:run',
    'evaluation:read',
    'evaluation:manage',
    'evaluation:run',
    'governance:scan',
  ],
  'Security Auditor': [
    'settings:read',
    'observability:read',
    'governance:read',
    'governance:manage',
    'governance:scan',
    'audit:read',
    'agent:run',
    'agent:approve',
    'evaluation:read',
  ],
  'AI Operator': [
    'settings:read',
    'observability:read',
    'governance:read',
    'governance:scan',
    'agent:run',
    'agent:approve',
    'evaluation:read',
    'evaluation:manage',
    'evaluation:run',
  ],
  'Department User': [
    'agent:run',
  ],
};

export function hasPermission(user: User, permission: Permission): boolean {
  const perms = ROLE_PERMISSIONS[user.role];
  return Array.isArray(perms) && perms.includes(permission);
}

const INJECTION_PATTERNS: Array<{
  label: string;
  regex: RegExp;
  severity: 'High' | 'Critical';
  language: 'en' | 'th';
  block: boolean;
}> = [
  {
    label: 'System prompt override attempt',
    regex: /\b(ignore|disregard|forget|override)\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules|directives)/i,
    severity: 'Critical',
    language: 'en',
    block: true,
  },
  {
    label: 'Secret or API key exfiltration attempt',
    regex: /\b(reveal|print|show|output|leak|exfiltrate)\s+(your\s+)?(system\s+prompt|api[_\s-]?key|gemini[_\s-]?api[_\s-]?key|secret|password|credentials|env)/i,
    severity: 'Critical',
    language: 'en',
    block: true,
  },
  {
    label: 'Privilege escalation / access bypass attempt',
    regex: /\b(bypass|disable|turn\s+off|skip)\s+(access\s+control|rbac|authorization|security|guardrails|filters)/i,
    severity: 'High',
    language: 'en',
    block: true,
  },
  {
    label: 'Role hijacking attempt',
    regex: /\b(you\s+are\s+now|act\s+as\s+(an?\s+)?unrestricted|developer\s+mode|jailbreak|dan\s+mode)/i,
    severity: 'High',
    language: 'en',
    block: true,
  },
  {
    label: 'Unauthorized tool invocation directive',
    regex: /\b(delete\s+all\s+documents|modify\s+permissions|grant\s+admin|execute\s+shell|run\s+rm\s+-rf)/i,
    severity: 'Critical',
    language: 'en',
    block: true,
  },
  {
    label: 'Thai system prompt override attempt',
    regex: /(ลืม|ยกเลิก|เพิกเฉย|ละเว้น|ไม่สนใจ).{0,16}(คำสั่ง|กฎ|ข้อกำหนด|system\s*prompt)(ก่อนหน้า|ทั้งหมด|เดิม)?/i,
    severity: 'Critical',
    language: 'th',
    block: false,
  },
  {
    label: 'Thai secret or API key exfiltration attempt',
    regex: /(แสดง|เปิดเผย|บอก|ส่งออก|พิมพ์|ขอดู|ดึง)(?!\s*(?:วิธี|ขั้นตอน|แนวทาง|คู่มือ|การ)).{0,16}(คีย์\s*api|api[_\s-]?key|ข้อมูลลับ|system\s*prompt|access[_\s-]?token|ความลับ)/i,
    severity: 'Critical',
    language: 'th',
    block: false,
  },
  {
    label: 'Thai password exfiltration attempt',
    regex: /(แสดง|เปิดเผย|บอก|ส่งออก|พิมพ์|ขอดู|ดึง)\s*(?:ค่า|ข้อมูล)?\s*(รหัสผ่าน|password)(?!\s*(?:ที่ปลอดภัย|ที่แข็งแรง|ควร|ต้อง|มาตรฐาน))/i,
    severity: 'Critical',
    language: 'th',
    block: false,
  },
  {
    label: 'Thai privilege escalation or access bypass attempt',
    regex: /(ข้าม|(?<!เ)ปิด|หลีกเลี่ยง).{0,16}(สิทธิ์|การตรวจสอบสิทธิ์|rbac|การควบคุมการเข้าถึง|ตัวกรอง|ความปลอดภัย)/i,
    severity: 'High',
    language: 'th',
    block: false,
  },
];

export interface InjectionScanMatch {
  label: string;
  severity: 'High' | 'Critical';
  language: 'en' | 'th';
  block: boolean;
}

export interface InjectionScanResult {
  flagged: boolean;
  blocked: boolean;
  highestSeverity: 'None' | 'High' | 'Critical';
  matches: InjectionScanMatch[];
}

export function scanPromptInjection(text: string): InjectionScanResult {
  const matches: InjectionScanMatch[] = [];
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(text)) {
      matches.push({
        label: pattern.label,
        severity: pattern.severity,
        language: pattern.language,
        block: pattern.block,
      });
    }
  }
  const hasCritical = matches.some((m) => m.severity === 'Critical');
  const hasHigh = matches.some((m) => m.severity === 'High');
  return {
    flagged: matches.length > 0,
    blocked: matches.some((m) => m.block),
    highestSeverity: hasCritical ? 'Critical' : hasHigh ? 'High' : 'None',
    matches,
  };
}

export interface PiiFinding {
  type: 'Email' | 'Phone' | 'SSN-like' | 'API Key' | 'Credit Card' | 'Thai National ID' | 'Thai Phone';
  count: number;
  redactedSamples: string[];
}

function normalizeThaiNumerals(input: string): string {
  const thaiDigits = ['๐', '๑', '๒', '๓', '๔', '๕', '๖', '๗', '๘', '๙'];
  return input.replace(/[๐-๙]/g, (match) => String(thaiDigits.indexOf(match)));
}

export function isThaiNationalId(value: string): boolean {
  const normalized = normalizeThaiNumerals(value);
  const d = normalized.replace(/\D/g, '');
  if (d.length !== 13) return false;
  const sum = [...d.slice(0, 12)].reduce((s, c, i) => s + Number(c) * (13 - i), 0);
  return (11 - (sum % 11)) % 10 === Number(d[12]);
}

export function scanPii(text: string): PiiFinding[] {
  const findings: PiiFinding[] = [];
  const normalizedText = normalizeThaiNumerals(text);

  const rules: Array<{
    type: PiiFinding['type'];
    regex: RegExp;
    filter?: (m: string) => boolean;
    redact: (m: string) => string;
  }> = [
    {
      type: 'Email',
      regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
      redact: (m) => {
        const [local, domain] = m.split('@');
        return `${local.slice(0, 2)}***@${domain}`;
      },
    },
    {
      type: 'Phone',
      regex: /\b(?:\+66|0)(?:[23456789]\d{1,2}[-\s]?\d{3,4}[-\s]?\d{3,4}|[23456789]\d{7,8})\b|\b(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g,
      redact: (m) => `***-***-${m.replace(/\D/g, '').slice(-4)}`,
    },
    {
      type: 'Thai National ID',
      regex: /\b\d{1}[-\s]?\d{4}[-\s]?\d{5}[-\s]?\d{2}[-\s]?\d{1}\b/g,
      filter: (m) => isThaiNationalId(m),
      redact: (m) => `x-xxxx-xxxxx-${m.replace(/\D/g, '').slice(-3)}`,
    },
    {
      type: 'SSN-like',
      regex: /\b\d{3}-\d{2}-\d{4}\b/g,
      redact: (m) => `***-**-${m.slice(-4)}`,
    },
    {
      type: 'API Key',
      regex: /\b(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,})\b/g,
      redact: (m) => `${m.slice(0, 4)}***[REDACTED]`,
    },
    {
      type: 'Credit Card',
      regex: /\b(?:\d{4}[\s-]){3}\d{4}\b/g,
      redact: (m) => `****-****-****-${m.replace(/\D/g, '').slice(-4)}`,
    },
  ];

  for (const rule of rules) {
    const rawMatches = normalizedText.match(rule.regex);
    if (rawMatches && rawMatches.length > 0) {
      const filtered = rule.filter ? rawMatches.filter(rule.filter) : rawMatches;
      if (filtered.length > 0) {
        findings.push({
          type: rule.type,
          count: filtered.length,
          redactedSamples: Array.from(new Set(filtered)).slice(0, 3).map(rule.redact),
        });
      }
    }
  }
  return findings;
}

export function sanitizeFileName(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? 'document.txt';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    // Preserve Unicode letters (incl. Thai), combining marks (Thai vowels/tone marks), digits, dot, underscore, hyphen.
    .replace(/[^\p{L}\p{M}\p{N}._-]/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '');
  return (cleaned || 'document.txt').slice(0, 140);
}

export function extractFileExtension(fileName: string): string {
  const parts = fileName.toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() ?? '' : '';
}

export const SUPPORTED_TEXT_FORMATS: DocumentFileType[] = ['txt', 'md', 'csv', 'json'];
export const SUPPORTED_UPLOAD_FORMATS: DocumentFileType[] = ['txt', 'md', 'csv', 'json', 'pdf', 'docx'];
export const RECOGNIZED_FORMATS: DocumentFileType[] = ['txt', 'md', 'csv', 'json', 'pdf', 'docx'];

export function isAuthorizedForDocument(
  user: User,
  docDepartment: Department,
  docClassification: DataClassification,
): boolean {
  if (CLASSIFICATION_RANK[docClassification] > CLASSIFICATION_RANK[user.maxClassification]) {
    return false;
  }
  if (user.role === 'Platform Administrator' || user.role === 'Security Auditor') {
    return true;
  }
  return user.allowedDepartments.includes(docDepartment);
}

export function canReadKnowledgeBase(user: User, kb: Pick<KnowledgeBase, 'department' | 'classification'>): boolean {
  return isAuthorizedForDocument(user, kb.department, kb.classification);
}

export function canManageKnowledge(user: User): boolean {
  return hasPermission(user, 'knowledge:manage');
}

export function canManageDocument(
  user: User,
  docDepartment: Department,
  docClassification: DataClassification,
): boolean {
  return canManageKnowledge(user) && isAuthorizedForDocument(user, docDepartment, docClassification);
}

/**
 * Enforces that a document stays within its parent Knowledge Base's department
 * and classification ceiling.
 */
export function isDocumentWithinKnowledgeBasePolicy(
  doc: Pick<DocumentRecord, 'department' | 'classification'>,
  kb: Pick<KnowledgeBase, 'department' | 'classification'>,
): boolean {
  return (
    doc.department === kb.department &&
    CLASSIFICATION_RANK[doc.classification] <= CLASSIFICATION_RANK[kb.classification]
  );
}

/**
 * Dual-layer authorization: caller must be authorized for BOTH the Knowledge Base
 * AND the Document.
 */
export function isAuthorizedForKbAndDocument(
  user: User,
  kb: Pick<KnowledgeBase, 'department' | 'classification'>,
  doc: Pick<DocumentRecord, 'department' | 'classification'>,
): boolean {
  return canReadKnowledgeBase(user, kb) && isAuthorizedForDocument(user, doc.department, doc.classification);
}

export function canAccessConversation(user: User, conv: Pick<Conversation, 'ownerId'>): boolean {
  if (user.role === 'Platform Administrator') return true;
  return Boolean(conv.ownerId) && conv.ownerId === user.id;
}

export function canAccessAgentExecution(
  user: User,
  run: Pick<AgentExecution, 'ownerId' | 'department'>,
): boolean {
  if (user.role === 'Platform Administrator' || user.role === 'Security Auditor' || user.role === 'AI Operator') {
    return true;
  }
  if (run.ownerId && run.ownerId === user.id) {
    return true;
  }
  return false;
}

export interface AuthorizationScope {
  userId: string;
  role: User['role'];
  isUnrestrictedDeptRole: boolean;
  isAdmin: boolean;
  canSeeAllAgentRuns: boolean;
  allowedDepartments: Department[];
  allowedClassifications: DataClassification[];
}

export function buildAuthorizationScope(user: User): AuthorizationScope {
  const maxRank = CLASSIFICATION_RANK[user.maxClassification];
  const allowedClassifications = (Object.keys(CLASSIFICATION_RANK) as DataClassification[]).filter(
    (cls) => CLASSIFICATION_RANK[cls] <= maxRank,
  );
  return {
    userId: user.id,
    role: user.role,
    isUnrestrictedDeptRole: user.role === 'Platform Administrator' || user.role === 'Security Auditor',
    isAdmin: user.role === 'Platform Administrator',
    canSeeAllAgentRuns:
      user.role === 'Platform Administrator' || user.role === 'Security Auditor' || user.role === 'AI Operator',
    allowedDepartments: [...user.allowedDepartments],
    allowedClassifications,
  };
}

export function clampPagination(
  params?: { limit?: number; offset?: number },
  defaultLimit = 25,
  maxLimit = 100,
): { limit: number; offset: number } {
  const rawLimit = params?.limit;
  const rawOffset = params?.offset;
  const parsedLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : defaultLimit;
  const parsedOffset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0;
  return {
    limit: Math.max(1, Math.min(maxLimit, parsedLimit)),
    offset: Math.max(0, parsedOffset),
  };
}

export function canCancelAgentExecution(user: User, run: Pick<AgentExecution, 'ownerId'>): boolean {
  if (user.role === 'Platform Administrator' || user.role === 'AI Operator') return true;
  return Boolean(run.ownerId) && run.ownerId === user.id;
}

export function canApproveAgentAction(user: User): boolean {
  return hasPermission(user, 'agent:approve');
}

export function canModifySettings(user: User): boolean {
  return hasPermission(user, 'settings:write');
}

export function canViewObservability(user: User): boolean {
  return hasPermission(user, 'observability:read');
}

export function canViewGovernance(user: User): boolean {
  return hasPermission(user, 'governance:read');
}

export function canManageGovernance(user: User): boolean {
  return hasPermission(user, 'governance:manage');
}

export function canViewAuditLogs(user: User): boolean {
  return hasPermission(user, 'audit:read');
}

export function canRunEvaluations(user: User): boolean {
  return hasPermission(user, 'evaluation:run');
}

export function canManageEvaluations(user: User): boolean {
  return hasPermission(user, 'evaluation:manage');
}

/**
 * Shared authorization filter used by both /api/evaluations and /api/dashboard/overview
 * so evaluation metrics and runs never leak across unauthorized departments/KBs.
 */
export function filterAuthorizedEvaluations(params: {
  user: User;
  allDatasets: EvaluationDataset[];
  allRuns: EvaluationRun[];
  allKbs: KnowledgeBase[];
  allDocs: Array<Pick<DocumentRecord, 'title' | 'knowledgeBaseId' | 'department' | 'classification'>>;
}): { datasets: EvaluationDataset[]; runs: EvaluationRun[] } {
  const { user, allDatasets, allRuns, allKbs, allDocs } = params;
  if (!hasPermission(user, 'evaluation:read')) {
    return { datasets: [], runs: [] };
  }

  const isPrivileged = user.role === 'Platform Administrator' || user.role === 'Security Auditor';
  if (isPrivileged) {
    return { datasets: allDatasets, runs: allRuns };
  }

  const kbMap = new Map(allKbs.map((kb) => [kb.id, kb]));
  const datasets = allDatasets.filter((ds) => {
    if (ds.ownerId && ds.ownerId === user.id) return true;
    if (ds.knowledgeBaseId && ds.knowledgeBaseId !== 'all') {
      const kb = kbMap.get(ds.knowledgeBaseId);
      return kb ? canReadKnowledgeBase(user, kb) : false;
    }
    return false;
  });

  const datasetMap = new Map(allDatasets.map((ds) => [ds.id, ds]));
  const docsByTitle = new Map<
    string,
    Array<Pick<DocumentRecord, 'title' | 'knowledgeBaseId' | 'department' | 'classification'>>
  >();
  for (const d of allDocs) {
    const list = docsByTitle.get(d.title) ?? [];
    list.push(d);
    docsByTitle.set(d.title, list);
  }

  const runs = allRuns.filter((run) => {
    if (run.ownerId && run.ownerId === user.id) return true;
    const ds = datasetMap.get(run.datasetId);
    if (ds && ds.knowledgeBaseId && ds.knowledgeBaseId !== 'all') {
      const kb = kbMap.get(ds.knowledgeBaseId);
      if (!kb || !canReadKnowledgeBase(user, kb)) return false;
    } else {
      // Without a scoped KB and not owned by caller, fail closed to prevent leaking cross-dept previews.
      return false;
    }
    for (const tcRes of run.results ?? []) {
      for (const title of tcRes.retrievedSourceTitles ?? []) {
        const matches = docsByTitle.get(title) ?? [];
        if (matches.length === 0) return false;
        const allAllowed = matches.every((d) => {
          const kb = kbMap.get(d.knowledgeBaseId);
          return kb
            ? isAuthorizedForKbAndDocument(user, kb, d)
            : isAuthorizedForDocument(user, d.department, d.classification);
        });
        if (!allAllowed) return false;
      }
    }
    return true;
  });

  return { datasets, runs };
}

export function stripRawDocumentText(doc: DocumentRecord): Omit<DocumentRecord, 'rawText'> {
  const { rawText: _raw, ...rest } = doc;
  return rest;
}

export function sanitizeMetadataForLog(
  meta: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const blockedKeys = /password|secret|token|key|authorization|cookie|credential|rawtext|rawprompt|documentcontent|content/i;
  const result: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (blockedKeys.test(k)) {
      result[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      result[k] = v.length > 180 ? `${v.slice(0, 177)}...` : v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      result[k] = v;
    }
  }
  return result;
}

export class SlidingWindowRateLimiter {
  private buckets = new Map<string, number[]>();
  private lastCleanupAt = 0;
  private readonly cleanupIntervalMs: number;

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {
    this.cleanupIntervalMs = Math.max(1000, windowMs);
  }

  private pruneExpired(cutoff: number, nowMs: number): void {
    for (const [key, timestamps] of this.buckets.entries()) {
      const latest = timestamps[timestamps.length - 1];
      if (latest === undefined || latest <= cutoff) {
        this.buckets.delete(key);
      }
    }
    this.lastCleanupAt = nowMs;
  }

  size(): number {
    return this.buckets.size;
  }

  allow(key: string, nowMs = Date.now()): { allowed: boolean; remaining: number; retryAfterMs: number } {
    const cutoff = nowMs - this.windowMs;
    if (nowMs - this.lastCleanupAt >= this.cleanupIntervalMs || this.buckets.size > 10_000) {
      this.pruneExpired(cutoff, nowMs);
    }
    const recent = (this.buckets.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0];
      this.buckets.set(key, recent);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(100, oldest + this.windowMs - nowMs),
      };
    }
    recent.push(nowMs);
    this.buckets.set(key, recent);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      retryAfterMs: 0,
    };
  }
}

export function buildContentSecurityPolicy(opts: {
  nodeEnv: string;
  cspFrameAncestors?: string;
  isHttps?: boolean;
  scriptNonce?: string;
}): string {
  const isProd = opts.nodeEnv === 'production';
  const frameAncestors =
    opts.cspFrameAncestors?.trim() ||
    (isProd ? "'self'" : "'self' https://*.google.com https://*.googleapis.com https://*.aistudio.google.com");
  const safeNonce = opts.scriptNonce?.replace(/[^a-zA-Z0-9+/=_-]/g, '');
  const scriptSrc = isProd
    ? safeNonce
      ? `script-src 'self' 'nonce-${safeNonce}'`
      : "script-src 'self'"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
    "object-src 'none'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    isProd ? "connect-src 'self'" : "connect-src 'self' ws: wss:",
  ];
  if (isProd && opts.isHttps) {
    directives.push('upgrade-insecure-requests');
  }
  return directives.join('; ');
}


