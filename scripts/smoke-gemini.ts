/**
 * Live Gemini API Staging Smoke Test for NexusAI Knowledge Hub.
 *
 * Exercises the exact production code paths in `server/services/gemini.ts`:
 *  1. Lists accessible models via `ai.models.list()` and verifies configured
 *     GEMINI_DEFAULT_MODEL, GEMINI_ALLOWED_MODELS, and GEMINI_EMBEDDING_MODEL exist.
 *  2. Runs a live generation request via `generateGroundedResponse`.
 *  3. Runs a live embedding request via `embedTextsWithGemini` and confirms
 *     exact `outputDimensionality` matches PostgreSQL `vector(768)` with finite values
 *     and non-zero vector norm.
 *  4. When DATABASE_URL or TEST_DATABASE_URL is provided (or --check-pg is passed),
 *     queries PostgreSQL `pg_attribute` to prove `document_chunks.embedding` matches
 *     the returned embedding length exactly.
 *
 * Usage:
 *   npm run smoke:gemini
 *   npm run smoke:gemini -- --all-models
 *   npm run smoke:gemini -- --check-pg
 */
import 'dotenv/config';
import { Pool } from 'pg';
import {
  embedTextsWithGemini,
  generateGroundedResponse,
  getAllowedGeminiModels,
  getConfiguredEmbeddingDimensions,
  getConfiguredEmbeddingModel,
  getDefaultGeminiModel,
  isGeminiConfigured,
  REQUIRED_PGVECTOR_DIMENSIONS,
  verifyGeminiModelsWithProvider,
} from '../server/services/gemini';

function computeL2Norm(vec: number[]): number {
  let sum = 0;
  for (const v of vec) sum += v * v;
  return Math.sqrt(sum);
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const checkAllModels = args.has('--all-models');
  const checkPg = args.has('--check-pg') || Boolean(process.env.DATABASE_URL?.trim() || process.env.TEST_DATABASE_URL?.trim());

  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is missing or placeholder. Set GEMINI_API_KEY in the server environment.');
  }

  const defaultModel = getDefaultGeminiModel();
  const allowedModels = getAllowedGeminiModels();
  const embeddingModel = getConfiguredEmbeddingModel();
  const targetDimensions = getConfiguredEmbeddingDimensions();

  console.log(`[smoke:gemini] Verifying models against live Gemini API...`);
  const catalog = await verifyGeminiModelsWithProvider({
    generationModels: allowedModels,
    embeddingModel,
  });
  console.log(
    `[smoke:gemini] Catalog returned ${catalog.availableCount} models; checked: ${catalog.checkedModels.join(', ')}`,
  );
  if (!catalog.verified) {
    throw new Error(
      `Configured models not found in live Gemini API catalog: ${catalog.missingModels.join(', ')}`,
    );
  }

  const genModelsToTest = checkAllModels ? allowedModels : [defaultModel];
  for (const model of genModelsToTest) {
    console.log(`[smoke:gemini] Running generation probe on "${model}"...`);
    const gen = await generateGroundedResponse({
      model,
      systemInstruction: 'You are a staging health probe. Respond strictly with OK.',
      prompt: 'Health check ping.',
      thinkingLevel: model === 'gemini-4-neon' ? 'low' : 'minimal',
      maxOutputTokens: 64,
      timeoutMs: 25_000,
      noRetry: true,
      allowedModels,
    });
    if (!gen.text.trim()) {
      throw new Error(`Generation probe returned empty output for model "${model}".`);
    }
    console.log(
      `[smoke:gemini] Generation OK (${model}): output=${JSON.stringify(gen.text.trim().slice(0, 60))}, latencyMs=${gen.latencyMs}, usageType=${gen.usageType}, tokens=${gen.inputTokens}/${gen.outputTokens}`,
    );
  }

  console.log(
    `[smoke:gemini] Running embedding probe on "${embeddingModel}" expecting vector(${targetDimensions})...`,
  );
  const vectors = await embedTextsWithGemini(
    ['NexusAI Knowledge Hub staging embedding dimension verification.'],
    targetDimensions,
    {
      embeddingModel,
      timeoutMs: 25_000,
      maxRetries: 0,
    },
  );
  if (vectors.length !== 1) {
    throw new Error(`Expected 1 embedding vector, received ${vectors.length}.`);
  }
  const vec = vectors[0];
  if (vec.length !== targetDimensions) {
    throw new Error(`Embedding dimension mismatch: expected ${targetDimensions}, received ${vec.length}.`);
  }
  if (targetDimensions !== REQUIRED_PGVECTOR_DIMENSIONS) {
    console.warn(
      `[smoke:gemini] WARN: Configured EMBEDDING_DIMENSIONS (${targetDimensions}) differs from baseline pgvector schema vector(${REQUIRED_PGVECTOR_DIMENSIONS}).`,
    );
  }
  const norm = computeL2Norm(vec);
  if (!Number.isFinite(norm) || norm <= 0) {
    throw new Error(`Embedding returned invalid zero or non-finite L2 norm (${norm}).`);
  }
  console.log(
    `[smoke:gemini] Embedding OK (${embeddingModel}): dims=${vec.length}, norm=${norm.toFixed(4)}`,
  );

  const dbUrl = process.env.DATABASE_URL?.trim() || process.env.TEST_DATABASE_URL?.trim();
  if (checkPg) {
    if (!dbUrl) {
      throw new Error('--check-pg specified but neither DATABASE_URL nor TEST_DATABASE_URL is configured.');
    }
    const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
    try {
      const res = await pool.query<{ col_type: string }>(
        `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'document_chunks'
           AND a.attname = 'embedding'
           AND NOT a.attisdropped`,
      );
      const colType = res.rows[0]?.col_type;
      const expectedColType = `vector(${vec.length})`;
      if (colType !== expectedColType) {
        throw new Error(
          `PostgreSQL schema mismatch: document_chunks.embedding is "${colType ?? 'missing'}", expected "${expectedColType}".`,
        );
      }
      console.log(`[smoke:gemini] PostgreSQL pgvector column OK: document_chunks.embedding = ${colType}`);
    } finally {
      await pool.end();
    }
  } else {
    console.log('[smoke:gemini] PostgreSQL column check skipped (no DATABASE_URL / TEST_DATABASE_URL set).');
  }

  console.log('[smoke:gemini] All requested live Gemini smoke checks passed.');
}

main().catch((err) => {
  console.error('[smoke:gemini] FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
