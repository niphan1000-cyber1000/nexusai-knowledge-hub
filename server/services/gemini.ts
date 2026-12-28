/**
 * Server-side Google Gemini integration via @google/genai Interactions API.
 * Strictly reads process.env.GEMINI_API_KEY on the server only.
 * Never fabricates live results if the upstream API fails or the key is missing.
 */
import { GoogleGenAI } from '@google/genai';

let cachedClient: GoogleGenAI | null = null;
let cachedKey: string | undefined;

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 10 && key !== 'MY_GEMINI_API_KEY');
}

function getClient(): GoogleGenAI {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    (err as Error & { code?: string; status?: number }).code = 'GEMINI_KEY_MISSING';
    (err as Error & { code?: string; status?: number }).status = 503;
    throw err;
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
}): Promise<GeminiGenerationResult> {
  const ai = getClient();
  const started = Date.now();
  const allowedModels = new Set(['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-neon']);
  const model = allowedModels.has(params.model) ? params.model : 'gemini-helium';

  // Ensure thinking_level compatibility per model guidelines
  let thinkingLevel = params.thinkingLevel ?? 'low';
  if (model === 'gemini-4-neon' && thinkingLevel === 'minimal') {
    thinkingLevel = 'low';
  }

  const interaction = await ai.interactions.create({
    model,
    input: params.prompt,
    system_instruction: params.systemInstruction,
    generation_config: { thinking_level: thinkingLevel },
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

export async function embedTextsWithGemini(texts: string[]): Promise<number[][]> {
  const ai = getClient();
  const result = await ai.models.embedContent({
    model: 'gemini-embedding-2',
    contents: texts,
  });
  const embeddings = result.embeddings ?? [];
  return embeddings.map((e) => e.values ?? []);
}
