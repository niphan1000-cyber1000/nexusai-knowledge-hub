/**
 * Pure document normalization, chunking, embedding fallback, and hybrid retrieval engine.
 * Implements typed KeywordRetriever, VectorRetriever, HybridRetriever, and Reranker interfaces.
 */
import type {
  DocumentChunk,
  RetrievalParams,
  RetrievalResult,
  User,
} from '../../shared/types';
import { isAuthorizedForDocument } from './security';

export interface KeywordRetriever {
  retrieve(query: string, chunks: DocumentChunk[], topK: number): RetrievalResult[];
}

export interface VectorRetriever {
  retrieve(queryVector: number[], chunks: DocumentChunk[], topK: number, method: 'gemini-embedding-cosine' | 'bm25-lexical' | 'hybrid-demo-tfidf-hash' | 'hybrid-gemini-bm25'): RetrievalResult[];
}

export interface Reranker {
  rerank(query: string, results: RetrievalResult[], topK: number): RetrievalResult[];
}

export interface HybridRetriever {
  retrieve(
    query: string,
    queryVector: number[] | null,
    chunks: DocumentChunk[],
    params: RetrievalParams,
    user: User,
  ): RetrievalResult[];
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

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length > 1 && !STOP_WORDS.has(tok));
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

export function chunkText(
  rawText: string,
  chunkSize = 700,
  chunkOverlap = 120,
): TextChunkDraft[] {
  const normalized = normalizeText(rawText);
  if (!normalized) return [];

  const safeSize = Math.max(180, Math.min(chunkSize, 3000));
  const safeOverlap = Math.max(0, Math.min(chunkOverlap, Math.floor(safeSize * 0.45)));
  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: TextChunkDraft[] = [];

  let current = '';
  let currentSection = 'Overview';
  let chunkIndex = 0;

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
      // Flush small current heading/prefix alongside start of long paragraph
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
            pageNumber: Math.floor(chunkIndex / 2) + 1,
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
          pageNumber: Math.floor(chunkIndex / 2) + 1,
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
      pageNumber: Math.floor(chunkIndex / 2) + 1,
      tokenEstimate: estimateTokens(current.trim()),
    });
  }

  return chunks;
}

/**
 * Deterministic hashed bag-of-n-grams embedding strictly for DEMO mode
 * when Gemini Embedding API is unavailable. Always labeled as simulated.
 */
export function buildDemoEmbeddingVector(text: string, dims = 64): number[] {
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

    // Bigram char feature for partial typo/stem tolerance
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

      // Bonus for exact title match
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
    method: RetrievalResult['scoreMethod'] = 'hybrid-demo-tfidf-hash',
  ): RetrievalResult[] {
    if (queryVector.length === 0 || chunks.length === 0) return [];
    const results: RetrievalResult[] = [];
    for (const chunk of chunks) {
      if (!chunk.embedding || chunk.embedding.length !== queryVector.length) continue;
      const sim = cosineSimilarity(queryVector, chunk.embedding);
      const isSimulated = chunk.embeddingSource !== 'gemini-embedding-2';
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
        scoreMethod: isSimulated ? 'hybrid-demo-tfidf-hash' : method,
        isSimulatedVector: isSimulated,
      });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, topK);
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
  ): RetrievalResult[] {
    // Enforce server-side authorization & metadata filters before scoring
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

    if (authorized.length === 0) return [];

    const candidateK = Math.max(params.topK * 3, 15);
    if (params.mode === 'keyword') {
      const kw = this.keyword.retrieve(query, authorized, candidateK);
      const filtered = kw.filter((r) => r.score >= params.similarityThreshold);
      return params.rerankEnabled
        ? this.reranker.rerank(query, filtered, params.topK)
        : filtered.slice(0, params.topK);
    }

    const qVec = queryVector ?? buildDemoEmbeddingVector(query);
    const usesGeminiVectors = authorized.some((c) => c.embeddingSource === 'gemini-embedding-2');
    const vecResults = this.vector.retrieve(
      qVec,
      authorized,
      candidateK,
      usesGeminiVectors ? 'gemini-embedding-cosine' : 'hybrid-demo-tfidf-hash',
    );

    if (params.mode === 'vector') {
      const enriched = vecResults
        .map((r) => ({ ...r, snippet: extractSnippet(r.fullText, query) }))
        .filter((r) => r.score >= params.similarityThreshold);
      return params.rerankEnabled
        ? this.reranker.rerank(query, enriched, params.topK)
        : enriched.slice(0, params.topK);
    }

    // Hybrid fusion combining BM25 lexical and vector similarity
    const kwResults = this.keyword.retrieve(query, authorized, candidateK);
    const byId = new Map<string, RetrievalResult>();
    const wVec = Math.max(0, Math.min(1, params.hybridWeight));
    const wKw = 1 - wVec;

    for (const kw of kwResults) {
      byId.set(kw.chunkId, {
        ...kw,
        keywordScore: kw.score,
        vectorScore: 0,
        score: Number((kw.score * wKw).toFixed(3)),
        scoreMethod: usesGeminiVectors ? 'hybrid-gemini-bm25' : 'hybrid-demo-tfidf-hash',
        isSimulatedVector: !usesGeminiVectors,
      });
    }

    for (const vr of vecResults) {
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
          scoreMethod: usesGeminiVectors ? 'hybrid-gemini-bm25' : 'hybrid-demo-tfidf-hash',
          isSimulatedVector: vr.isSimulatedVector,
        });
      }
    }

    const merged = Array.from(byId.values())
      .filter((r) => r.score >= params.similarityThreshold)
      .sort((a, b) => b.score - a.score);

    // Enforce maxContextChars budget cleanly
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
    return bounded;
  }
}
