/**
 * Pure document normalization, chunking, embedding fallback (DEMO only),
 * compatibility-checked vector scoring, and hybrid retrieval engine.
 */
import type {
  AppMode,
  DocumentChunk,
  RetrievalMetadata,
  RetrievalParams,
  RetrievalResult,
  User,
} from '../../shared/types';
import { isAuthorizedForDocument } from './security';

export const DEMO_EMBEDDING_MODEL = 'deterministic-demo-hash';
export const DEMO_EMBEDDING_DIMENSIONS = 64;
export const LIVE_EMBEDDING_MODEL = 'gemini-embedding-2';

export interface KeywordRetriever {
  retrieve(query: string, chunks: DocumentChunk[], topK: number): RetrievalResult[];
}

export interface VectorRetrievalOptions {
  expectedEmbeddingModel?: string;
  expectedDimensions?: number;
  method?: RetrievalResult['scoreMethod'];
}

export interface VectorRetrievalOutput {
  results: RetrievalResult[];
  incompatibleChunksSkipped: number;
}

export interface VectorRetriever {
  retrieve(
    queryVector: number[],
    chunks: DocumentChunk[],
    topK: number,
    options?: VectorRetrievalOptions,
  ): VectorRetrievalOutput;
}

export interface Reranker {
  rerank(query: string, results: RetrievalResult[], topK: number): RetrievalResult[];
}

export interface HybridRetrieveOptions {
  mode?: AppMode;
  allowDemoEmbeddings?: boolean;
  expectedEmbeddingModel?: string;
  expectedDimensions?: number;
}

export interface HybridRetrieveOutput {
  results: RetrievalResult[];
  meta: RetrievalMetadata;
}

export interface HybridRetriever {
  retrieve(
    query: string,
    queryVector: number[] | null,
    chunks: DocumentChunk[],
    params: RetrievalParams,
    user: User,
    options?: HybridRetrieveOptions,
  ): RetrievalResult[];
  retrieveWithMeta(
    query: string,
    queryVector: number[] | null,
    chunks: DocumentChunk[],
    params: RetrievalParams,
    user: User,
    options?: HybridRetrieveOptions,
  ): HybridRetrieveOutput;
}

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'for', 'with',
  'by', 'from', 'as', 'that', 'this', 'are', 'be', 'it', 'can', 'how', 'what', 'when', 'where',
  'who', 'why', 'do', 'does', 'should', 'we', 'our', 'their', 'my', 'your', 'if', 'not', 'have',
]);

export function normalizeText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const thaiWordSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('th', { granularity: 'word' })
    : null;

export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const rawParts = normalized
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const tokens: string[] = [];
  for (const part of rawParts) {
    if (THAI_SCRIPT_RE.test(part) && thaiWordSegmenter) {
      for (const seg of thaiWordSegmenter.segment(part)) {
        if (seg.isWordLike) {
          const w = seg.segment.trim();
          if (w.length >= 2 && !STOP_WORDS.has(w)) {
            tokens.push(w);
          }
        }
      }
    } else if (part.length > 1 && !STOP_WORDS.has(part)) {
      tokens.push(part);
    }
  }
  return tokens;
}

const THAI_STOP_WORDS = new Set([
  'ได้', 'กี่', 'ไหม', 'มั้ย', 'หรือ', 'อย่างไร', 'ยังไง', 'อะไร', 'บ้าง',
  'หน่อย', 'ครับ', 'ค่ะ', 'คะ', 'นะ', 'จ๊ะ', 'ไม่', 'คือ', 'เป็น', 'มี',
  'ที่', 'ใน', 'ของ', 'และ', 'กับ', 'จะ', 'ให้', 'มา', 'ไป', 'เอา',
  'ขอ', 'ช่วย', 'บอก', 'ทำ', 'ต้อง', 'ควร', 'เท่าไร', 'เท่าไหร่', 'ไหน', 'ใคร',
]);

export interface ThaiSearchTerms {
  coreTerms: string[];
  phrases: string[];
  allTerms: string[];
}

/**
 * Segments a Thai (or mixed Thai/English) query using Intl.Segmenter before querying PostgreSQL pg_trgm
 * so natural-language questions like "ลาพักร้อนได้กี่วัน" extract meaningful tokens ("ลา", "พัก", "ร้อน", "วัน")
 * and adjacent compound phrases ("ลาพักร้อน", "พักร้อน", "ลาพัก").
 */
export function extractThaiSearchTerms(query: string): ThaiSearchTerms {
  const normalized = query.toLowerCase();
  const rawParts = normalized
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const runs: string[][] = [];
  const allSegmented: string[] = [];

  for (const part of rawParts) {
    if (THAI_SCRIPT_RE.test(part) && thaiWordSegmenter) {
      let currentRun: string[] = [];
      for (const seg of thaiWordSegmenter.segment(part)) {
        if (!seg.isWordLike) continue;
        const w = seg.segment.trim();
        if (w.length < 2) continue;
        allSegmented.push(w);
        if (THAI_STOP_WORDS.has(w)) {
          if (currentRun.length > 0) {
            runs.push(currentRun);
            currentRun = [];
          }
        } else {
          currentRun.push(w);
        }
      }
      if (currentRun.length > 0) runs.push(currentRun);
    } else if (part.length > 1 && !STOP_WORDS.has(part)) {
      allSegmented.push(part);
    }
  }

  const phrases: string[] = [];
  const coreTerms: string[] = [];
  for (const run of runs) {
    for (let i = 0; i < run.length; i += 1) {
      coreTerms.push(run[i]);
      if (i + 1 < run.length) {
        phrases.push(`${run[i]}${run[i + 1]}`);
      }
      if (i + 2 < run.length) {
        phrases.push(`${run[i]}${run[i + 1]}${run[i + 2]}`);
      }
    }
  }

  // Fallback if every token in the query was filtered out as a stop word.
  if (coreTerms.length === 0) {
    for (const tok of allSegmented) {
      if (THAI_SCRIPT_RE.test(tok)) coreTerms.push(tok);
    }
  }

  const uniqueCore = Array.from(new Set(coreTerms)).slice(0, 10);
  const uniquePhrases = Array.from(new Set(phrases))
    .sort((a, b) => b.length - a.length)
    .slice(0, 8);
  const allTerms = Array.from(new Set([...uniquePhrases, ...uniqueCore])).slice(0, 14);

  return {
    coreTerms: uniqueCore,
    phrases: uniquePhrases,
    allTerms,
  };
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export interface TextChunkDraft {
  chunkIndex: number;
  text: string;
  section?: string;
  pageNumber?: number;
  tokenEstimate: number;
}

function chunkSingleSegment(
  rawSegment: string,
  chunkSize: number,
  chunkOverlap: number,
  startChunkIndex: number,
  initialSection: string,
  pageNumber?: number,
): { chunks: TextChunkDraft[]; nextChunkIndex: number; lastSection: string } {
  const normalized = normalizeText(rawSegment);
  if (!normalized) {
    return { chunks: [], nextChunkIndex: startChunkIndex, lastSection: initialSection };
  }

  const safeSize = Math.max(180, Math.min(chunkSize, 3000));
  const safeOverlap = Math.max(0, Math.min(chunkOverlap, Math.floor(safeSize * 0.45)));
  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: TextChunkDraft[] = [];

  let current = '';
  let currentSection = initialSection;
  let chunkIndex = startChunkIndex;

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('#')) {
      const heading = trimmed.replace(/^#+\s*/, '').split('\n')[0].trim();
      if (heading) currentSection = heading.slice(0, 80);
    }

    if ((current + '\n\n' + trimmed).length <= safeSize) {
      current = current ? `${current}\n\n${trimmed}` : trimmed;
    } else if (trimmed.length > safeSize) {
      const prefix = current ? `${current}\n\n` : '';
      const combined = `${prefix}${trimmed}`;
      let offset = 0;
      while (offset < combined.length) {
        const piece = combined.slice(offset, offset + safeSize).trim();
        if (piece) {
          chunks.push({
            chunkIndex,
            text: piece,
            section: currentSection,
            ...(pageNumber !== undefined ? { pageNumber } : {}),
            tokenEstimate: estimateTokens(piece),
          });
          chunkIndex += 1;
        }
        if (offset + safeSize >= combined.length) break;
        offset += Math.max(1, safeSize - safeOverlap);
      }
      current = '';
    } else {
      if (current) {
        chunks.push({
          chunkIndex,
          text: current,
          section: currentSection,
          ...(pageNumber !== undefined ? { pageNumber } : {}),
          tokenEstimate: estimateTokens(current),
        });
        chunkIndex += 1;
        const overlapSlice = safeOverlap > 0 ? current.slice(-safeOverlap).trim() : '';
        current = overlapSlice ? `${overlapSlice}\n\n${trimmed}` : trimmed;
      } else {
        current = trimmed;
      }
    }
  }

  if (current.trim()) {
    chunks.push({
      chunkIndex,
      text: current.trim(),
      section: currentSection,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      tokenEstimate: estimateTokens(current.trim()),
    });
    chunkIndex += 1;
  }

  return { chunks, nextChunkIndex: chunkIndex, lastSection: currentSection };
}

export function chunkPagedDocument(
  pages: Array<{ pageNumber: number; text: string }>,
  chunkSize = 700,
  chunkOverlap = 120,
): TextChunkDraft[] {
  const all: TextChunkDraft[] = [];
  let nextIdx = 0;
  let section = 'Overview';

  for (const page of pages) {
    const res = chunkSingleSegment(page.text, chunkSize, chunkOverlap, nextIdx, section, page.pageNumber);
    all.push(...res.chunks);
    nextIdx = res.nextChunkIndex;
    section = res.lastSection;
  }
  return all;
}

export function chunkText(
  rawText: string,
  chunkSize = 700,
  chunkOverlap = 120,
): TextChunkDraft[] {
  if (rawText.includes('\f')) {
    const rawPages = rawText.split('\f');
    const pages = rawPages.map((text, idx) => ({ pageNumber: idx + 1, text }));
    return chunkPagedDocument(pages, chunkSize, chunkOverlap);
  }
  return chunkSingleSegment(rawText, chunkSize, chunkOverlap, 0, 'Overview').chunks;
}

/**
 * Deterministic hashed bag-of-n-grams embedding strictly for DEMO mode.
 * Never invoked in LIVE mode.
 */
export function buildDemoEmbeddingVector(text: string, dims = DEMO_EMBEDDING_DIMENSIONS): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = tokenize(text);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i += 1) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % dims;
    const sign = (h & 1) === 0 ? 1 : -1;
    vec[idx] += sign * (1 + Math.min(tok.length, 10) / 10);

    if (tok.length >= 4) {
      const stem = tok.slice(0, 4);
      let hs = 5381;
      for (let i = 0; i < stem.length; i += 1) {
        hs = ((hs << 5) + hs) ^ stem.charCodeAt(i);
      }
      vec[Math.abs(hs) % dims] += 0.45;
    }
  }

  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return Math.max(0, Math.min(1, (dot / denom + 1) / 2));
}

export function getChunkEmbeddingModel(chunk: Pick<DocumentChunk, 'embeddingModel' | 'embeddingSource'>): string {
  return chunk.embeddingModel || chunk.embeddingSource;
}

export function isChunkEmbeddingCompatible(
  chunk: Pick<DocumentChunk, 'embedding' | 'embeddingModel' | 'embeddingSource' | 'embeddingDimensions'>,
  expectedModel: string,
  expectedDimensions: number,
): boolean {
  if (!chunk.embedding || chunk.embedding.length === 0) return false;
  const dims = chunk.embeddingDimensions ?? chunk.embedding.length;
  if (dims !== expectedDimensions || chunk.embedding.length !== expectedDimensions) return false;
  const chunkModel = getChunkEmbeddingModel(chunk);
  return chunkModel === expectedModel;
}

export function extractSnippet(text: string, query: string, maxLen = 260): string {
  const clean = normalizeText(text).replace(/^#+\s*/gm, '');
  if (clean.length <= maxLen) return clean;
  const terms = tokenize(query);
  const lower = clean.toLowerCase();
  let bestPos = 0;
  for (const t of terms) {
    const pos = lower.indexOf(t);
    if (pos !== -1) {
      bestPos = Math.max(0, pos - 60);
      break;
    }
  }
  const slice = clean.slice(bestPos, bestPos + maxLen);
  return `${bestPos > 0 ? '...' : ''}${slice.trim()}${bestPos + maxLen < clean.length ? '...' : ''}`;
}

export class Bm25KeywordRetriever implements KeywordRetriever {
  retrieve(query: string, chunks: DocumentChunk[], topK: number): RetrievalResult[] {
    const queryTerms = tokenize(query);
    if (queryTerms.length === 0 || chunks.length === 0) return [];

    const avgDocLen =
      chunks.reduce((sum, c) => sum + tokenize(c.text + ' ' + c.documentTitle).length, 0) /
      chunks.length;
    const k1 = 1.5;
    const b = 0.75;

    const docFreq = new Map<string, number>();
    const chunkTokens = chunks.map((c) => tokenize(c.text + ' ' + c.documentTitle + ' ' + (c.section ?? '')));
    for (const term of new Set(queryTerms)) {
      let count = 0;
      for (const toks of chunkTokens) {
        if (toks.includes(term)) count += 1;
      }
      docFreq.set(term, count);
    }

    const scored = chunks.map((chunk, idx) => {
      const toks = chunkTokens[idx];
      const freq = new Map<string, number>();
      for (const t of toks) freq.set(t, (freq.get(t) ?? 0) + 1);

      let score = 0;
      for (const term of queryTerms) {
        const df = docFreq.get(term) ?? 0;
        if (df === 0) continue;
        const tf = freq.get(term) ?? 0;
        if (tf === 0) continue;
        const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - b + b * (toks.length / Math.max(1, avgDocLen)));
        score += idf * ((tf * (k1 + 1)) / denom);
      }

      if (chunk.documentTitle.toLowerCase().includes(query.toLowerCase().trim())) {
        score += 1.4;
      }
      return { chunk, rawScore: score };
    });

    const maxRaw = Math.max(...scored.map((s) => s.rawScore), 0.0001);
    return scored
      .filter((s) => s.rawScore > 0)
      .sort((a, b) => b.rawScore - a.rawScore)
      .slice(0, topK)
      .map(({ chunk, rawScore }) => {
        const normalizedScore = Number(Math.min(0.99, rawScore / Math.max(maxRaw, 2.2)).toFixed(3));
        return {
          chunkId: chunk.id,
          documentId: chunk.documentId,
          knowledgeBaseId: chunk.knowledgeBaseId,
          documentTitle: chunk.documentTitle,
          department: chunk.department,
          classification: chunk.classification,
          fileType: chunk.fileType,
          section: chunk.section,
          pageNumber: chunk.pageNumber,
          sourceReference: chunk.sourceReference,
          snippet: extractSnippet(chunk.text, query),
          fullText: chunk.text,
          updatedAt: chunk.updatedAt,
          score: normalizedScore,
          keywordScore: normalizedScore,
          scoreMethod: 'bm25-lexical',
          isSimulatedVector: false,
        };
      });
  }
}

export class CosineVectorRetriever implements VectorRetriever {
  retrieve(
    queryVector: number[],
    chunks: DocumentChunk[],
    topK: number,
    options?: VectorRetrievalOptions,
  ): VectorRetrievalOutput {
    if (queryVector.length === 0 || chunks.length === 0) {
      return { results: [], incompatibleChunksSkipped: 0 };
    }
    const expectedDims = options?.expectedDimensions ?? queryVector.length;
    const expectedModel = options?.expectedEmbeddingModel;
    const results: RetrievalResult[] = [];
    let incompatibleChunksSkipped = 0;

    for (const chunk of chunks) {
      if (!chunk.embedding || chunk.embedding.length === 0) {
        incompatibleChunksSkipped += 1;
        continue;
      }
      const chunkModel = getChunkEmbeddingModel(chunk);
      const chunkDims = chunk.embeddingDimensions ?? chunk.embedding.length;
      if (
        chunkDims !== expectedDims ||
        chunk.embedding.length !== queryVector.length ||
        (expectedModel && chunkModel !== expectedModel)
      ) {
        incompatibleChunksSkipped += 1;
        continue;
      }

      const sim = cosineSimilarity(queryVector, chunk.embedding);
      const isSimulated = chunk.embeddingSource !== LIVE_EMBEDDING_MODEL;
      results.push({
        chunkId: chunk.id,
        documentId: chunk.documentId,
        knowledgeBaseId: chunk.knowledgeBaseId,
        documentTitle: chunk.documentTitle,
        department: chunk.department,
        classification: chunk.classification,
        fileType: chunk.fileType,
        section: chunk.section,
        pageNumber: chunk.pageNumber,
        sourceReference: chunk.sourceReference,
        snippet: chunk.text.slice(0, 260) + (chunk.text.length > 260 ? '...' : ''),
        fullText: chunk.text,
        updatedAt: chunk.updatedAt,
        score: Number(sim.toFixed(3)),
        vectorScore: Number(sim.toFixed(3)),
        scoreMethod: isSimulated ? 'hybrid-demo-tfidf-hash' : (options?.method ?? 'gemini-embedding-cosine'),
        embeddingModel: chunkModel,
        embeddingDimensions: chunkDims,
        isSimulatedVector: isSimulated,
      });
    }

    return {
      results: results.sort((a, b) => b.score - a.score).slice(0, topK),
      incompatibleChunksSkipped,
    };
  }
}

export class LexicalOverlapReranker implements Reranker {
  rerank(query: string, results: RetrievalResult[], topK: number): RetrievalResult[] {
    const queryTerms = Array.from(new Set(tokenize(query)));
    if (queryTerms.length === 0) return results.slice(0, topK);

    return results
      .map((r) => {
        const hay = `${r.documentTitle} ${r.section ?? ''} ${r.fullText}`.toLowerCase();
        const covered = queryTerms.filter((t) => hay.includes(t)).length;
        const coverage = covered / queryTerms.length;
        const phraseBoost = hay.includes(query.toLowerCase().trim()) ? 0.14 : 0;
        const rerankScore = Number(
          Math.min(0.99, r.score * 0.65 + coverage * 0.35 + phraseBoost).toFixed(3),
        );
        return { ...r, rerankScore, score: rerankScore };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

export class EnterpriseHybridRetriever implements HybridRetriever {
  private readonly keyword = new Bm25KeywordRetriever();
  private readonly vector = new CosineVectorRetriever();
  private readonly reranker = new LexicalOverlapReranker();

  retrieve(
    query: string,
    queryVector: number[] | null,
    chunks: DocumentChunk[],
    params: RetrievalParams,
    user: User,
    options?: HybridRetrieveOptions,
  ): RetrievalResult[] {
    return this.retrieveWithMeta(query, queryVector, chunks, params, user, options).results;
  }

  retrieveWithMeta(
    query: string,
    queryVector: number[] | null,
    chunks: DocumentChunk[],
    params: RetrievalParams,
    user: User,
    options?: HybridRetrieveOptions,
  ): HybridRetrieveOutput {
    const mode = options?.mode ?? 'DEMO';
    const allowDemoEmbeddings = options?.allowDemoEmbeddings ?? mode === 'DEMO';

    // Enforce server-side authorization & metadata filters strictly before scoring.
    const authorized = chunks.filter((c) => {
      if (!isAuthorizedForDocument(user, c.department, c.classification)) return false;
      if (params.knowledgeBaseIds && params.knowledgeBaseIds.length > 0 && !params.knowledgeBaseIds.includes('all')) {
        if (!params.knowledgeBaseIds.includes(c.knowledgeBaseId)) return false;
      }
      if (params.departments && params.departments.length > 0 && !params.departments.includes(c.department)) {
        return false;
      }
      if (params.fileTypes && params.fileTypes.length > 0 && !params.fileTypes.includes(c.fileType)) {
        return false;
      }
      if (params.classifications && params.classifications.length > 0 && !params.classifications.includes(c.classification)) {
        return false;
      }
      if (params.updatedAfter && new Date(c.updatedAt).getTime() < new Date(params.updatedAfter).getTime()) {
        return false;
      }
      return true;
    });

    if (authorized.length === 0) {
      return {
        results: [],
        meta: {
          modeRequested: params.mode,
          modeExecuted: params.mode,
          embeddingModelUsed: null,
          embeddingDimensions: null,
          isSimulatedVector: false,
          lexicalFallbackUsed: false,
          chunksConsidered: chunks.length,
          authorizedChunks: 0,
          incompatibleChunksSkipped: 0,
        },
      };
    }

    const candidateK = Math.max(params.topK * 3, 15);
    if (params.mode === 'keyword') {
      const kw = this.keyword.retrieve(query, authorized, candidateK);
      const filtered = kw.filter((r) => r.score >= params.similarityThreshold);
      const finalResults = params.rerankEnabled
        ? this.reranker.rerank(query, filtered, params.topK)
        : filtered.slice(0, params.topK);
      return {
        results: finalResults,
        meta: {
          modeRequested: 'keyword',
          modeExecuted: 'keyword',
          embeddingModelUsed: null,
          embeddingDimensions: null,
          isSimulatedVector: false,
          lexicalFallbackUsed: false,
          chunksConsidered: chunks.length,
          authorizedChunks: authorized.length,
          incompatibleChunksSkipped: 0,
        },
      };
    }

    // Never silently generate demo embeddings in LIVE mode or when disabled.
    let qVec: number[] | null = queryVector;
    let isSimulatedVector = false;
    let expectedModel = options?.expectedEmbeddingModel;

    if (!qVec) {
      if (!allowDemoEmbeddings) {
        const err = new Error('Query vector embedding is required in LIVE mode; demo embedding fallback is disabled.');
        (err as Error & { code?: string; status?: number }).code = 'EMBEDDING_UNAVAILABLE';
        (err as Error & { code?: string; status?: number }).status = 503;
        throw err;
      }
      qVec = buildDemoEmbeddingVector(query);
      isSimulatedVector = true;
      expectedModel = DEMO_EMBEDDING_MODEL;
    } else if (!expectedModel) {
      expectedModel = mode === 'LIVE' ? LIVE_EMBEDDING_MODEL : DEMO_EMBEDDING_MODEL;
      isSimulatedVector = expectedModel !== LIVE_EMBEDDING_MODEL;
    } else {
      isSimulatedVector = expectedModel !== LIVE_EMBEDDING_MODEL;
    }

    const expectedDims = options?.expectedDimensions ?? qVec.length;
    const vectorOutput = this.vector.retrieve(qVec, authorized, candidateK, {
      expectedEmbeddingModel: expectedModel,
      expectedDimensions: expectedDims,
      method: isSimulatedVector ? 'hybrid-demo-tfidf-hash' : 'gemini-embedding-cosine',
    });

    if (params.mode === 'vector') {
      const enriched = vectorOutput.results
        .map((r) => ({ ...r, snippet: extractSnippet(r.fullText, query) }))
        .filter((r) => r.score >= params.similarityThreshold);
      const finalResults = params.rerankEnabled
        ? this.reranker.rerank(query, enriched, params.topK)
        : enriched.slice(0, params.topK);

      return {
        results: finalResults,
        meta: {
          modeRequested: 'vector',
          modeExecuted: 'vector',
          embeddingModelUsed: expectedModel,
          embeddingDimensions: expectedDims,
          isSimulatedVector,
          lexicalFallbackUsed: false,
          chunksConsidered: chunks.length,
          authorizedChunks: authorized.length,
          incompatibleChunksSkipped: vectorOutput.incompatibleChunksSkipped,
        },
      };
    }

    // Hybrid fusion combining BM25 lexical and compatible vector similarity
    const kwResults = this.keyword.retrieve(query, authorized, candidateK);
    const byId = new Map<string, RetrievalResult>();
    const wVec = Math.max(0, Math.min(1, params.hybridWeight));
    const wKw = 1 - wVec;
    const hybridMethod: RetrievalResult['scoreMethod'] = isSimulatedVector
      ? 'hybrid-demo-tfidf-hash'
      : 'hybrid-gemini-bm25';

    for (const kw of kwResults) {
      byId.set(kw.chunkId, {
        ...kw,
        keywordScore: kw.score,
        vectorScore: 0,
        score: Number((kw.score * wKw).toFixed(3)),
        scoreMethod: hybridMethod,
        embeddingModel: expectedModel,
        embeddingDimensions: expectedDims,
        isSimulatedVector,
      });
    }

    for (const vr of vectorOutput.results) {
      const existing = byId.get(vr.chunkId);
      if (existing) {
        existing.vectorScore = vr.score;
        existing.score = Number(((existing.keywordScore ?? 0) * wKw + vr.score * wVec).toFixed(3));
        existing.isSimulatedVector = vr.isSimulatedVector;
      } else {
        byId.set(vr.chunkId, {
          ...vr,
          snippet: extractSnippet(vr.fullText, query),
          keywordScore: 0,
          vectorScore: vr.score,
          score: Number((vr.score * wVec).toFixed(3)),
          scoreMethod: hybridMethod,
          embeddingModel: expectedModel,
          embeddingDimensions: expectedDims,
          isSimulatedVector: vr.isSimulatedVector,
        });
      }
    }

    const merged = Array.from(byId.values())
      .filter((r) => r.score >= params.similarityThreshold)
      .sort((a, b) => b.score - a.score);

    const reranked = params.rerankEnabled
      ? this.reranker.rerank(query, merged, params.topK)
      : merged.slice(0, params.topK);

    let budget = params.maxContextChars;
    const bounded: RetrievalResult[] = [];
    for (const item of reranked) {
      if (bounded.length > 0 && budget - item.fullText.length < 0) break;
      budget -= item.fullText.length;
      bounded.push(item);
    }

    return {
      results: bounded,
      meta: {
        modeRequested: 'hybrid',
        modeExecuted: 'hybrid',
        embeddingModelUsed: expectedModel,
        embeddingDimensions: expectedDims,
        isSimulatedVector,
        lexicalFallbackUsed: false,
        chunksConsidered: chunks.length,
        authorizedChunks: authorized.length,
        incompatibleChunksSkipped: vectorOutput.incompatibleChunksSkipped,
      },
    };
  }
}
