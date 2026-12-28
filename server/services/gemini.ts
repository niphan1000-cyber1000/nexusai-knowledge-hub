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

export async function generateGroundedResponse(params: {
  model: string;
  systemInstruction: string;
  prompt: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
}): Promise<GeminiGenerationResult> {
  const ai = getClient();
  const started = Date.now();
  const allowedModels = new Set(['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-neon']);
  const model = allowedModels.has(params.model) ? params.model : 'gemini-helium';

  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const interaction = await ai.interactions.create({
    model,
    input: params.prompt,
    system_instruction: params.systemInstruction,
    generation_config: {
      thinking_level: thinkingLevel,
      ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}),
    },
    store: false,
  });

  const text = interaction.output_text?.trim() ?? '';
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

