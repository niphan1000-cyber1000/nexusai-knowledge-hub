/**
 * Server-side Google Gemini integration via @google/genai Interactions API.
 * Strictly reads process.env.GEMINI_API_KEY on the server only.
 * Never fabricates live results if the upstream API fails or the key is missing.
 */
import { GoogleGenAI } from '@google/genai';

export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2';

let cachedClient: GoogleGenAI | null = null;
let cachedKey: string | undefined;

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 10 && key !== 'MY_GEMINI_API_KEY');
}

function makeGeminiError(message: string, code: string, status: number): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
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

export async function generateGroundedResponse(params: {
  model: string;
  systemInstruction: string;
  prompt: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
  timeoutMs?: number;
  noRetry?: boolean;
}): Promise<GeminiGenerationResult> {
  const ai = getClient();
  const started = Date.now();
  const allowedModels = new Set(['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-neon']);
  const model = allowedModels.has(params.model) ? params.model : 'gemini-helium';

  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const interaction = await ai.interactions.create(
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
      timeout_ms: params.timeoutMs ?? 30_000,
      ...(params.noRetry ? { retries: { strategy: 'none' as const } } : {}),
    },
  );

  const text = interaction.output_text?.trim() || extractTextFromInteractionSteps(interaction.steps);
  if (!text) {
    throw makeGeminiError('Gemini returned an empty response.', 'GEMINI_EMPTY_RESPONSE', 502);
  }
  const latencyMs = Date.now() - started;

  return {
    text,
    model,
    inputTokens: Math.ceil((params.prompt.length + params.systemInstruction.length) / 4),
    outputTokens: Math.ceil(text.length / 4),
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
  },
  onChunk: (delta: string) => void,
): Promise<GeminiGenerationResult> {
  const ai = getClient();
  const started = Date.now();
  const allowedModels = new Set(['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-neon']);
  const model = allowedModels.has(params.model) ? params.model : 'gemini-helium';

  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const stream = await ai.interactions.create(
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
      timeout_ms: params.timeoutMs ?? 30_000,
      ...(params.noRetry ? { retries: { strategy: 'none' as const } } : {}),
    },
  );

  let fullText = '';
  for await (const chunk of stream as AsyncIterable<{
    event_type?: string;
    error?: { message?: string; code?: string };
    delta?: { type?: string; text?: string };
    interaction?: { steps?: unknown };
    text?: string;
  }>) {
    if (chunk.event_type === 'error') {
      throw makeGeminiError(
        chunk.error?.message || 'Gemini streaming service unavailable.',
        chunk.error?.code || 'GEMINI_STREAM_ERROR',
        503,
      );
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
  return {
    text,
    model,
    inputTokens: Math.ceil((params.prompt.length + params.systemInstruction.length) / 4),
    outputTokens: Math.ceil(text.length / 4),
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
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const ai = getClient();
  const vectors: number[][] = new Array(texts.length);
  const concurrency = Math.min(4, texts.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < texts.length) {
      const idx = cursor;
      cursor += 1;
      const result = await ai.models.embedContent({
        model: GEMINI_EMBEDDING_MODEL,
        contents: texts[idx],
        ...(expectedDimensions ? { config: { outputDimensionality: expectedDimensions } } : {}),
      });
      const vals = result.embeddings?.[0]?.values ?? [];
      if (vals.length === 0) {
        throw makeGeminiError(
          `Gemini returned an empty embedding vector for item ${idx}.`,
          'EMBEDDING_INVALID_RESPONSE',
          502,
        );
      }
      vectors[idx] = vals;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const actualDim = expectedDimensions ?? vectors[0].length;
  for (let i = 0; i < vectors.length; i += 1) {
    if (!vectors[i] || vectors[i].length !== actualDim) {
      throw makeGeminiError(
        `Embedding dimension mismatch returned by Gemini for item ${i} (${vectors[i]?.length ?? 0} vs expected ${actualDim}).`,
        'EMBEDDING_DIMENSION_MISMATCH',
        502,
      );
    }
  }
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
  timeoutMs?: number;
}): Promise<QueryRewriteResult> {
  const cleanQuery = params.query.trim();
  const cleanHistory = params.conversationHistory.trim();
  if (!cleanHistory) {
    return { standaloneQuery: cleanQuery, isFollowUp: false, latencyMs: 0 };
  }

  const ai = getClient();
  const started = Date.now();
  const allowedRewriteModels = new Set(['gemini-helium', 'gemini-3.5-flash-lite']);
  const model = params.model && allowedRewriteModels.has(params.model) ? params.model : 'gemini-helium';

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

  const interaction = await ai.interactions.create(
    {
      model,
      input: prompt,
      system_instruction: systemInstruction,
      generation_config: {
        thinking_level: 'minimal',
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
      timeout_ms: params.timeoutMs ?? 8_000,
      retries: { strategy: 'none' as const },
    },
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

