/**
 * Server-side Google Gemini integration via @google/genai Interactions API.
 * Strictly reads process.env.GEMINI_API_KEY on the server only.
 * Enforces explicit model allowlist validation (no silent substitution),
 * AbortController cancellation, bounded retries & timeouts, and
 * separation of provider-reported vs estimated token usage.
 */
import { GoogleGenAI } from '@google/genai';

export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2';
export const DEFAULT_GEMINI_MODEL = 'gemini-helium';
export const REQUIRED_PGVECTOR_DIMENSIONS = 768;

/**
 * Default operator allowlist matching officially documented models in this runtime.
 * NOTE: A static list never proves upstream availability on a given API key/region —
 * always verify configured models against the live Gemini API via `npm run smoke:gemini`
 * (`verifyGeminiModelsWithProvider`).
 */
export const SUPPORTED_GEMINI_GENERATION_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
] as const;

export const SUPPORTED_GEMINI_EMBEDDING_MODELS = [GEMINI_EMBEDDING_MODEL] as const;

export const DEFAULT_ALLOWLIST_GENERATION_MODELS = [
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-neon',
] as const;

const GEMINI_MODEL_ID_FORMAT = /^[a-z0-9][a-z0-9._-]{2,127}$/i;

const DEPRECATED_OR_PLACEHOLDER_MODEL_PATTERNS = [
  /^gemini-1\./i,
  /^gemini-pro$/i,
  /^gemini-pro-vision$/i,
  /^gemini-2\.0(?:$|-)/i,
  /^gemini-4-argon(?:$|-)/i,
  /^gemini-pending$/i,
  /^gemini-test(?:$|-)/i,
  /^custom-gemini/i,
] as const;

export function getDeprecatedGeminiModelGuidance(model: string): string | null {
  const clean = normalizeGeminiModelId(model);
  if (/^gemini-4-argon(?:$|-)/i.test(clean)) {
    return `Model "${clean}" was deprecated on 2026-12-15 (routed to gemini-4-carbon). Switch to gemini-4-carbon or gemini-4-neon in Settings (aiModel.defaultModel) or GEMINI_DEFAULT_MODEL/GEMINI_ALLOWED_MODELS.`;
  }
  return null;
}

export function normalizeGeminiModelId(model: string): string {
  return (model ?? '').trim().replace(/^models\//i, '');
}

export function isDeprecatedOrPlaceholderGeminiModel(model: string): boolean {
  const clean = normalizeGeminiModelId(model);
  if (!clean) return true;
  return DEPRECATED_OR_PLACEHOLDER_MODEL_PATTERNS.some((re) => re.test(clean));
}

/**
 * Syntax + deprecation/placeholder guard ONLY. Does NOT prove the model exists upstream.
 * Use `verifyGeminiModelsWithProvider()` (or `npm run smoke:gemini`) for live confirmation.
 */
export function isValidGeminiModelId(model: string): boolean {
  const clean = normalizeGeminiModelId(model);
  if (!clean || !GEMINI_MODEL_ID_FORMAT.test(clean)) return false;
  if (isDeprecatedOrPlaceholderGeminiModel(clean)) return false;
  return clean.toLowerCase().startsWith('gemini-');
}

export function isKnownSupportedGeminiGenerationModel(model: string): boolean {
  const clean = normalizeGeminiModelId(model);
  if (!clean || isDeprecatedOrPlaceholderGeminiModel(clean)) return false;
  return (SUPPORTED_GEMINI_GENERATION_MODELS as readonly string[]).includes(clean);
}

export function isKnownSupportedGeminiEmbeddingModel(model: string): boolean {
  const clean = normalizeGeminiModelId(model);
  if (!clean || isDeprecatedOrPlaceholderGeminiModel(clean)) return false;
  return (SUPPORTED_GEMINI_EMBEDDING_MODELS as readonly string[]).includes(clean);
}

export function getDefaultGeminiModel(): string {
  return normalizeGeminiModelId(process.env.GEMINI_DEFAULT_MODEL ?? '') || DEFAULT_GEMINI_MODEL;
}

export function getAllowedGeminiModels(): string[] {
  const defaultModel = getDefaultGeminiModel();
  const configured = (process.env.GEMINI_ALLOWED_MODELS ?? '')
    .split(',')
    .map((s) => normalizeGeminiModelId(s))
    .filter(Boolean);
  const base =
    configured.length > 0
      ? configured
      : [...DEFAULT_ALLOWLIST_GENERATION_MODELS];
  return Array.from(new Set([defaultModel, ...base]));
}

export function getConfiguredEmbeddingModel(): string {
  return normalizeGeminiModelId(process.env.GEMINI_EMBEDDING_MODEL ?? '') || GEMINI_EMBEDDING_MODEL;
}

export function getConfiguredEmbeddingDimensions(): number {
  const raw = Number(process.env.EMBEDDING_DIMENSIONS ?? REQUIRED_PGVECTOR_DIMENSIONS);
  return Number.isInteger(raw) && raw > 0 ? raw : REQUIRED_PGVECTOR_DIMENSIONS;
}

let cachedClient: GoogleGenAI | null = null;
let cachedKey: string | undefined;

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 10 && key !== 'MY_GEMINI_API_KEY');
}

function scrubCredentialText(text: string): string {
  let out = text.replace(/AIza[0-9A-Za-z\-_]{12,}/g, '[redacted-key]');
  const activeKey = process.env.GEMINI_API_KEY?.trim();
  if (activeKey && activeKey.length > 6) {
    out = out.split(activeKey).join('[redacted-key]');
  }
  return out;
}

function makeGeminiError(message: string, code: string, status: number): Error & { code: string; status: number } {
  const err = new Error(scrubCredentialText(message)) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
}

export function assertSupportedGenerationModel(model: string, allowedOverride?: string[]): string {
  const clean = normalizeGeminiModelId(model);
  const deprecatedGuidance = getDeprecatedGeminiModelGuidance(clean);
  if (deprecatedGuidance) {
    throw makeGeminiError(deprecatedGuidance, 'UNSUPPORTED_MODEL', 400);
  }
  const allowed = (allowedOverride?.length ? allowedOverride : getAllowedGeminiModels())
    .map((m) => normalizeGeminiModelId(m))
    .filter((m) => isKnownSupportedGeminiGenerationModel(m));
  if (!clean || !isKnownSupportedGeminiGenerationModel(clean) || !allowed.includes(clean)) {
    throw makeGeminiError(
      `Unsupported Gemini model "${clean || '(empty)'}". Allowed operator-configured models: ${allowed.join(', ')}.`,
      'UNSUPPORTED_MODEL',
      400,
    );
  }
  return clean;
}

export function assertCompatibleEmbeddingModel(model?: string): string {
  const configured = getConfiguredEmbeddingModel();
  if (!isKnownSupportedGeminiEmbeddingModel(configured)) {
    throw makeGeminiError(
      `Invalid or deprecated configured Gemini embedding model "${configured}". Expected an active embedding model such as "${GEMINI_EMBEDDING_MODEL}".`,
      'UNSUPPORTED_EMBEDDING_MODEL',
      400,
    );
  }
  const requested = model ? normalizeGeminiModelId(model) : '';
  if (requested && requested !== configured) {
    throw makeGeminiError(
      `Incompatible embedding model "${requested}". Server requires "${configured}".`,
      'EMBEDDING_MODEL_MISMATCH',
      400,
    );
  }
  return configured;
}

export interface ProviderModelVerificationResult {
  verified: boolean;
  checkedModels: string[];
  missingModels: string[];
  availableCount: number;
  availableModels: string[];
}

/**
 * Queries the live Gemini API (`ai.models.list()`) to verify that configured generation
 * and embedding models actually exist and are accessible to this server's API key.
 */
export async function verifyGeminiModelsWithProvider(opts: {
  generationModels?: string[];
  embeddingModel?: string;
  client?: GoogleGenAI;
} = {}): Promise<ProviderModelVerificationResult> {
  const ai = opts.client ?? getClient();
  const requested = Array.from(
    new Set([
      ...(opts.generationModels ?? getAllowedGeminiModels()).map((m) => normalizeGeminiModelId(m)),
      normalizeGeminiModelId(opts.embeddingModel ?? getConfiguredEmbeddingModel()),
    ]),
  ).filter(Boolean);

  const available = new Set<string>();
  const pager = await ai.models.list();
  for await (const item of pager) {
    if (item?.name) {
      available.add(normalizeGeminiModelId(item.name));
    }
  }

  const missingModels = requested.filter((m) => !available.has(m));
  return {
    verified: missingModels.length === 0,
    checkedModels: requested,
    missingModels,
    availableCount: available.size,
    availableModels: Array.from(available).sort(),
  };
}

function getClient(): GoogleGenAI {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    throw makeGeminiError('GEMINI_API_KEY is not configured on the server.', 'GEMINI_KEY_MISSING', 503);
  }
  if (!cachedClient || cachedKey !== key) {
    cachedClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = key;
  }
  return cachedClient;
}

export interface GeminiGenerationResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usageType?: 'actual-recorded' | 'estimated';
  latencyMs: number;
}

function extractTextFromInteractionSteps(steps: unknown): string {
  if (!Array.isArray(steps)) return '';
  const parts: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: string; content?: Array<{ type?: string; text?: string }>; text?: string };
    if (s.type === 'user_input' || s.type === 'thought') continue;
    if (typeof s.text === 'string' && s.text) {
      parts.push(s.text);
    } else if (Array.isArray(s.content)) {
      for (const block of s.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('').trim();
}

export function extractUsageFromProviderPayload(
  usage: unknown,
  fallbackInputTextLength: number,
  fallbackOutputTextLength: number,
): { inputTokens: number; outputTokens: number; usageType: 'actual-recorded' | 'estimated' } {
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>;
    const rawIn = u.total_input_tokens ?? u.input_tokens ?? u.prompt_token_count;
    const rawOut = u.total_output_tokens ?? u.output_tokens ?? u.candidates_token_count;
    const validIn = typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 ? Math.floor(rawIn) : null;
    const validOut = typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? Math.floor(rawOut) : null;
    if (validIn !== null && validOut !== null) {
      return {
        inputTokens: validIn,
        outputTokens: validOut,
        usageType: 'actual-recorded',
      };
    }
  }
  return {
    inputTokens: Math.ceil(fallbackInputTextLength / 4),
    outputTokens: Math.ceil(fallbackOutputTextLength / 4),
    usageType: 'estimated',
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeGeminiError('Gemini request was cancelled.', 'ABORT_ERR', 499);
  }
}

export async function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makeGeminiError('Gemini request was cancelled.', 'ABORT_ERR', 499));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function isTransientRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; code?: string; name?: string; message?: string };
  if (
    e.name === 'AbortError' ||
    e.code === 'ABORT_ERR' ||
    e.code === 'UNSUPPORTED_MODEL' ||
    e.code === 'GEMINI_KEY_MISSING' ||
    e.code === 'EMBEDDING_MODEL_MISMATCH' ||
    e.code === 'EMBEDDING_DIMENSION_MISMATCH'
  ) {
    return false;
  }
  if (typeof e.status === 'number') {
    return e.status === 429 || e.status === 500 || e.status === 502 || e.status === 503 || e.status === 504;
  }
  const msg = (e.message || '').toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('rate limit')
  );
}

export async function runWithBoundedRetry<T>(
  operation: (signal?: AbortSignal) => Promise<T>,
  opts: {
    maxRetries?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(4, opts.maxRetries ?? 2));
  const baseDelayMs = Math.max(10, opts.baseDelayMs ?? 150);

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    throwIfAborted(opts.signal);
    try {
      return await raceWithAbortSignal(operation(opts.signal), opts.signal);
    } catch (err) {
      if (attempt >= maxRetries || !isTransientRetryableError(err)) {
        if (err instanceof Error) {
          err.message = scrubCredentialText(err.message);
        }
        throw err;
      }
      const backoffMs = baseDelayMs * Math.pow(2, attempt);
      attempt += 1;
      await raceWithAbortSignal(new Promise<void>((r) => setTimeout(r, backoffMs)), opts.signal);
    }
  }
}

export async function generateGroundedResponse(params: {
  model: string;
  systemInstruction: string;
  prompt: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
  timeoutMs?: number;
  noRetry?: boolean;
  maxRetries?: number;
  allowedModels?: string[];
  signal?: AbortSignal;
}): Promise<GeminiGenerationResult> {
  throwIfAborted(params.signal);
  const model = assertSupportedGenerationModel(params.model, params.allowedModels);
  const ai = getClient();
  const started = Date.now();

  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const timeoutMs = params.timeoutMs ?? 30_000;
  const maxRetries = params.noRetry ? 0 : (params.maxRetries ?? 2);

  const interaction = await runWithBoundedRetry(
    async (signal) => {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      return ai.interactions.create(
        {
          model,
          input: params.prompt,
          system_instruction: params.systemInstruction,
          generation_config: {
            thinking_level: thinkingLevel,
            ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}),
          },
          store: false,
        },
        {
          timeout_ms: timeoutMs,
          retries: { strategy: 'none' as const },
          fetchOptions: { signal: requestSignal },
        },
      );
    },
    { maxRetries, signal: params.signal },
  );

  const text = interaction.output_text?.trim() || extractTextFromInteractionSteps(interaction.steps);
  if (!text) {
    throw makeGeminiError('Gemini returned an empty response.', 'GEMINI_EMPTY_RESPONSE', 502);
  }
  const latencyMs = Date.now() - started;
  const usage = extractUsageFromProviderPayload(
    (interaction as { usage?: unknown }).usage,
    params.prompt.length + params.systemInstruction.length,
    text.length,
  );

  return {
    text,
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    usageType: usage.usageType,
    latencyMs,
  };
}

export async function streamGroundedResponse(
  params: {
    model: string;
    systemInstruction: string;
    prompt: string;
    thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
    maxOutputTokens?: number;
    timeoutMs?: number;
    noRetry?: boolean;
    maxRetries?: number;
    allowedModels?: string[];
    signal?: AbortSignal;
  },
  onChunk: (delta: string) => void,
): Promise<GeminiGenerationResult> {
  throwIfAborted(params.signal);
  const model = assertSupportedGenerationModel(params.model, params.allowedModels);
  const ai = getClient();
  const started = Date.now();

  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const timeoutMs = params.timeoutMs ?? 30_000;
  const maxRetries = params.noRetry ? 0 : (params.maxRetries ?? 1);

  const stream = await runWithBoundedRetry(
    async (signal) => {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      return ai.interactions.create(
        {
          model,
          input: params.prompt,
          system_instruction: params.systemInstruction,
          generation_config: {
            thinking_level: thinkingLevel,
            ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}),
          },
          store: false,
          stream: true,
        },
        {
          timeout_ms: timeoutMs,
          retries: { strategy: 'none' as const },
          fetchOptions: { signal: requestSignal },
        },
      );
    },
    { maxRetries, signal: params.signal },
  );

  let fullText = '';
  let recordedUsage: unknown = undefined;

  for await (const chunk of stream as AsyncIterable<{
    event_type?: string;
    error?: { message?: string; code?: string };
    delta?: { type?: string; text?: string };
    interaction?: { steps?: unknown; usage?: unknown };
    usage?: unknown;
    text?: string;
  }>) {
    throwIfAborted(params.signal);
    if (chunk.event_type === 'error') {
      throw makeGeminiError(
        chunk.error?.message || 'Gemini streaming service unavailable.',
        chunk.error?.code || 'GEMINI_STREAM_ERROR',
        503,
      );
    }

    if (chunk.interaction?.usage) {
      recordedUsage = chunk.interaction.usage;
    } else if (chunk.usage) {
      recordedUsage = chunk.usage;
    }

    const deltaText =
      (chunk.delta?.type === 'text' ? chunk.delta.text : undefined) ??
      (typeof chunk.text === 'string' ? chunk.text : undefined) ??
      '';
    if (deltaText) {
      fullText += deltaText;
      onChunk(deltaText);
      continue;
    }

    if (chunk.event_type === 'interaction.completed' && !fullText.trim()) {
      const completedText = extractTextFromInteractionSteps(chunk.interaction?.steps);
      if (completedText) {
        fullText = completedText;
        onChunk(completedText);
      }
    }
  }

  const text = fullText.trim();
  if (!text) {
    throw makeGeminiError('Gemini stream completed with empty text output.', 'GEMINI_EMPTY_RESPONSE', 502);
  }
  const latencyMs = Date.now() - started;
  const usage = extractUsageFromProviderPayload(
    recordedUsage,
    params.prompt.length + params.systemInstruction.length,
    text.length,
  );
  return {
    text,
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    usageType: usage.usageType,
    latencyMs,
  };
}

/**
 * Embeds each text individually with bounded concurrency because
 * gemini-embedding-2 aggregates a multi-element `contents` array into a single
 * multimodal embedding rather than returning one vector per string.
 */
export async function embedTextsWithGemini(
  texts: string[],
  expectedDimensions?: number,
  opts?: {
    embeddingModel?: string;
    timeoutMs?: number;
    maxRetries?: number;
    signal?: AbortSignal;
    client?: GoogleGenAI;
  },
): Promise<number[][]> {
  if (texts.length === 0) return [];
  throwIfAborted(opts?.signal);
  const embeddingModel = assertCompatibleEmbeddingModel(opts?.embeddingModel);
  const targetDimensions = expectedDimensions ?? getConfiguredEmbeddingDimensions();
  if (!Number.isInteger(targetDimensions) || targetDimensions <= 0) {
    throw makeGeminiError(
      `Invalid target embedding dimensionality "${String(targetDimensions)}". Must match PostgreSQL vector(${REQUIRED_PGVECTOR_DIMENSIONS}).`,
      'EMBEDDING_DIMENSION_MISMATCH',
      400,
    );
  }
  const ai = opts?.client ?? getClient();
  const vectors: number[][] = new Array(texts.length);
  const concurrency = Math.min(4, texts.length);
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  let cursor = 0;

  const worker = async () => {
    while (cursor < texts.length) {
      throwIfAborted(opts?.signal);
      const idx = cursor;
      cursor += 1;
      const result = await runWithBoundedRetry(
        async (signal) => {
          const requestSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
          return ai.models.embedContent({
            model: embeddingModel,
            contents: texts[idx],
            config: {
              outputDimensionality: targetDimensions,
              httpOptions: {
                timeout: timeoutMs,
                fetchOptions: { signal: requestSignal },
              },
            } as Record<string, unknown>,
          });
        },
        { maxRetries: opts?.maxRetries ?? 2, signal: opts?.signal },
      );
      const vals = result.embeddings?.[0]?.values ?? [];
      if (vals.length === 0) {
        throw makeGeminiError(
          `Gemini returned an empty embedding vector for item ${idx}.`,
          'EMBEDDING_INVALID_RESPONSE',
          502,
        );
      }
      if (vals.length !== targetDimensions) {
        throw makeGeminiError(
          `Embedding dimension mismatch returned by Gemini for item ${idx} (${vals.length} vs expected vector(${targetDimensions})).`,
          'EMBEDDING_DIMENSION_MISMATCH',
          502,
        );
      }
      if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw makeGeminiError(
          `Gemini returned non-finite values in embedding vector for item ${idx}.`,
          'EMBEDDING_INVALID_RESPONSE',
          502,
        );
      }
      vectors[idx] = vals;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return vectors;
}

export interface QueryRewriteResult {
  standaloneQuery: string;
  isFollowUp: boolean;
  latencyMs: number;
}

/**
 * Rewrites a conversational user turn into a standalone retrieval query using Gemini
 * in LIVE mode. Only incorporates prior topic context when the new turn actually
 * depends on prior turns; preserves standalone topic switches untouched.
 */
export async function rewriteConversationalQueryWithGemini(params: {
  query: string;
  conversationHistory: string;
  model?: string;
  allowedModels?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<QueryRewriteResult> {
  throwIfAborted(params.signal);
  const cleanQuery = params.query.trim();
  const cleanHistory = params.conversationHistory.trim();
  if (!cleanHistory) {
    return { standaloneQuery: cleanQuery, isFollowUp: false, latencyMs: 0 };
  }

  const ai = getClient();
  const started = Date.now();
  const rewriteModelCandidate = params.model?.trim() || getDefaultGeminiModel();
  const model = assertSupportedGenerationModel(rewriteModelCandidate, params.allowedModels);
  const timeoutMs = params.timeoutMs ?? 8_000;

  const systemInstruction = `You are a bilingual (Thai and English) search query rewriter for an enterprise RAG knowledge base.
Given prior conversation turns and the user's latest message, rewrite the latest message into a concise standalone search query.

Rules:
1. ONLY include subject/topic context from prior conversation turns if the latest message actually follows up on or omits the subject of that prior topic (e.g., pronouns like it/that/those, Thai anaphora like "แล้ว...ล่ะ", or omitted-subject questions like "ต้องขออนุมัติใคร", "ใช้เวลากี่วัน", "มีข้อยกเว้นไหม", "ยื่นที่ไหน").
2. If the latest message introduces a NEW or independent topic (for example: prior turn asked about "ลาพักร้อน" and latest message asks "มีที่จอดรถไหม", OR prior turn asked about VPN and latest message asks "procurement approval limit"), set "isFollowUp" to false and set "standaloneQuery" strictly to the new topic/question WITHOUT borrowing words from the previous topic.
3. Preserve key domain nouns, codes, and the language of the latest message. Keep standaloneQuery under 240 characters.`;

  const prompt = `<conversation_history>
${cleanHistory}
</conversation_history>

Latest User Message: ${cleanQuery}`;

  const interaction = await runWithBoundedRetry(
    async (signal) => {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      return ai.interactions.create(
        {
          model,
          input: prompt,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: model === 'gemini-4-neon' ? 'low' : 'minimal',
            max_output_tokens: 180,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                standaloneQuery: { type: 'string' },
                isFollowUp: { type: 'boolean' },
              },
              required: ['standaloneQuery', 'isFollowUp'],
            },
          },
          store: false,
        },
        {
          timeout_ms: timeoutMs,
          retries: { strategy: 'none' as const },
          fetchOptions: { signal: requestSignal },
        },
      );
    },
    { maxRetries: 1, signal: params.signal },
  );

  const rawText = (interaction.output_text?.trim() || extractTextFromInteractionSteps(interaction.steps))
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const latencyMs = Date.now() - started;
  if (!rawText) {
    return { standaloneQuery: cleanQuery, isFollowUp: false, latencyMs };
  }

  try {
    const parsed = JSON.parse(rawText) as { standaloneQuery?: unknown; isFollowUp?: unknown };
    const rewritten =
      typeof parsed.standaloneQuery === 'string' && parsed.standaloneQuery.trim().length > 0
        ? parsed.standaloneQuery.trim().slice(0, 320)
        : cleanQuery;
    return {
      standaloneQuery: rewritten,
      isFollowUp: Boolean(parsed.isFollowUp),
      latencyMs,
    };
  } catch {
    return { standaloneQuery: cleanQuery, isFollowUp: false, latencyMs };
  }
}
