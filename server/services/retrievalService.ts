/**
 * Centralized Retrieval Service shared across AI Assistant, Semantic Search,
 * AI Agents, and Model Evaluation.
 *
 * - Uses PostgreSQL + pgvector + FTS (`repository.searchChunksHybrid`) when backed by pgvector.
 * - Uses deterministic demo hash embeddings ONLY in DEMO mode.
 * - Enforces KB + Document authorization filtering before scoring.
 * - Enforces embedding model & dimension compatibility.
 * - Transparently reports the actual `retrievalBackend` executed (never labels in-memory search as pgvector).
 */
import type {
  AppMode,
  DocumentChunk,
  RetrievalMetadata,
  RetrievalParams,
  RetrievalResult,
  User,
} from '../../shared/types';
import {
  DEMO_EMBEDDING_DIMENSIONS,
  DEMO_EMBEDDING_MODEL,
  EnterpriseHybridRetriever,
  LIVE_EMBEDDING_MODEL,
  LexicalOverlapReranker,
  buildDemoEmbeddingVector,
} from '../core/retrieval';
import { embedTextsWithGemini, isGeminiConfigured } from './gemini';
import type { KnowledgeRepository } from './repository';

export interface RetrievalServiceDeps {
  getMode: () => AppMode;
  repository?: KnowledgeRepository;
  expectedEmbeddingDimensions?: number;
  isGeminiAvailable?: () => boolean;
  embedQuery?: (text: string, expectedDimensions?: number) => Promise<number[]>;
  allowLexicalFallbackInLive?: boolean;
}

export interface RetrieveResponse {
  results: RetrievalResult[];
  meta: RetrievalMetadata;
}

function makeRetrievalError(message: string, code: string, status: number): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
}

export class CentralizedRetrievalService {
  private readonly retriever = new EnterpriseHybridRetriever();
  private readonly reranker = new LexicalOverlapReranker();
  private readonly getMode: () => AppMode;
  private readonly repository?: KnowledgeRepository;
  private readonly expectedEmbeddingDimensions: number;
  private readonly isGeminiAvailable: () => boolean;
  private readonly embedQuery: (text: string, expectedDimensions?: number) => Promise<number[]>;
  private readonly allowLexicalFallbackInLive: boolean;

  constructor(deps: RetrievalServiceDeps) {
    this.getMode = deps.getMode;
    this.repository = deps.repository;
    this.expectedEmbeddingDimensions = deps.expectedEmbeddingDimensions ?? 768;
    this.isGeminiAvailable = deps.isGeminiAvailable ?? isGeminiConfigured;
    this.embedQuery =
      deps.embedQuery ??
      (async (text: string, expectedDims?: number) => {
        const [vec] = await embedTextsWithGemini([text], expectedDims);
        if (!vec || vec.length === 0) {
          throw makeRetrievalError('Gemini returned an empty query embedding.', 'EMBEDDING_INVALID_RESPONSE', 502);
        }
        return vec;
      });
    this.allowLexicalFallbackInLive = deps.allowLexicalFallbackInLive ?? false;
  }

  async retrieve(params: {
    query: string;
    chunks?: DocumentChunk[];
    retrievalParams: RetrievalParams;
    user: User;
  }): Promise<RetrieveResponse> {
    const mode = this.getMode();
    const { query, retrievalParams, user } = params;
    const usePgVector =
      mode === 'LIVE' &&
      this.repository?.backendName === 'pgvector' &&
      typeof this.repository.searchChunksHybrid === 'function';

    // Pure lexical keyword search (no embeddings required)
    if (retrievalParams.mode === 'keyword') {
      if (usePgVector && this.repository?.searchChunksHybrid) {
        const dbRes = await this.repository.searchChunksHybrid({
          query,
          queryVector: null,
          retrievalParams,
          user,
          expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
          expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
        });
        const results = retrievalParams.rerankEnabled
          ? this.reranker.rerank(query, dbRes.results, retrievalParams.topK)
          : dbRes.results;
        return {
          results,
          meta: {
            modeRequested: 'keyword',
            modeExecuted: 'keyword',
            retrievalBackend: 'postgres-fts-lexical',
            embeddingModelUsed: null,
            embeddingDimensions: null,
            isSimulatedVector: false,
            lexicalFallbackUsed: false,
            chunksConsidered: dbRes.chunksConsidered,
            authorizedChunks: dbRes.authorizedChunks,
            incompatibleChunksSkipped: 0,
          },
        };
      }

      const chunks = params.chunks ?? (this.repository ? await this.repository.listChunks() : []);
      const out = this.retriever.retrieveWithMeta(query, null, chunks, retrievalParams, user, {
        mode,
        allowDemoEmbeddings: false,
      });
      return {
        results: out.results,
        meta: { ...out.meta, retrievalBackend: 'in-memory-keyword' },
      };
    }

    // DEMO mode: deterministic local hash embeddings, explicitly flagged.
    if (mode === 'DEMO') {
      const chunks = params.chunks ?? (this.repository ? await this.repository.listChunks() : []);
      const demoVec = buildDemoEmbeddingVector(query, DEMO_EMBEDDING_DIMENSIONS);
      const out = this.retriever.retrieveWithMeta(query, demoVec, chunks, retrievalParams, user, {
        mode: 'DEMO',
        allowDemoEmbeddings: true,
        expectedEmbeddingModel: DEMO_EMBEDDING_MODEL,
        expectedDimensions: DEMO_EMBEDDING_DIMENSIONS,
      });
      return {
        results: out.results,
        meta: { ...out.meta, retrievalBackend: 'in-memory-demo' },
      };
    }

    // LIVE mode: strictly require Gemini embeddings; never fall back to demo vectors.
    const explicitLexicalAllowed =
      retrievalParams.mode === 'hybrid' &&
      retrievalParams.allowLexicalFallback === true &&
      this.allowLexicalFallbackInLive;

    const runLexicalFallback = async (reason: string): Promise<RetrieveResponse> => {
      if (usePgVector && this.repository?.searchChunksHybrid) {
        const dbRes = await this.repository.searchChunksHybrid({
          query,
          queryVector: null,
          retrievalParams: { ...retrievalParams, mode: 'keyword' },
          user,
          expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
          expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
        });
        return {
          results: retrievalParams.rerankEnabled
            ? this.reranker.rerank(query, dbRes.results, retrievalParams.topK)
            : dbRes.results,
          meta: {
            modeRequested: retrievalParams.mode,
            modeExecuted: 'keyword',
            retrievalBackend: 'postgres-fts-lexical',
            embeddingModelUsed: null,
            embeddingDimensions: null,
            isSimulatedVector: false,
            lexicalFallbackUsed: true,
            fallbackReason: reason,
            chunksConsidered: dbRes.chunksConsidered,
            authorizedChunks: dbRes.authorizedChunks,
            incompatibleChunksSkipped: 0,
          },
        };
      }
      const chunks = params.chunks ?? (this.repository ? await this.repository.listChunks() : []);
      const fallback = this.retriever.retrieveWithMeta(
        query,
        null,
        chunks,
        { ...retrievalParams, mode: 'keyword' },
        user,
        { mode: 'LIVE', allowDemoEmbeddings: false },
      );
      return {
        results: fallback.results,
        meta: {
          ...fallback.meta,
          modeRequested: retrievalParams.mode,
          modeExecuted: 'keyword',
          retrievalBackend: 'in-memory-live-fallback',
          lexicalFallbackUsed: true,
          fallbackReason: reason,
        },
      };
    };

    if (!this.isGeminiAvailable()) {
      if (explicitLexicalAllowed) {
        return runLexicalFallback('GEMINI_API_KEY is unavailable in LIVE mode; executed explicit lexical fallback.');
      }
      throw makeRetrievalError(
        'LIVE mode vector retrieval requires GEMINI_API_KEY for gemini-embedding-2. Demo embedding fallback is disabled.',
        'EMBEDDING_UNAVAILABLE',
        503,
      );
    }

    let queryVector: number[];
    try {
      queryVector = await this.embedQuery(query, usePgVector ? this.expectedEmbeddingDimensions : undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gemini embedding request failed.';
      if (explicitLexicalAllowed) {
        return runLexicalFallback(`Gemini embedding failed (${message}); executed explicit lexical fallback.`);
      }
      const status = (err as { status?: number }).status ?? 502;
      const code = (err as { code?: string }).code ?? 'EMBEDDING_ERROR';
      throw makeRetrievalError(message, code, status);
    }

    if (!queryVector || queryVector.length === 0) {
      throw makeRetrievalError('Empty query embedding vector returned in LIVE mode.', 'EMBEDDING_INVALID_RESPONSE', 502);
    }

    // Native PostgreSQL + pgvector hybrid/cosine retrieval
    if (usePgVector && this.repository?.searchChunksHybrid) {
      const dbRes = await this.repository.searchChunksHybrid({
        query,
        queryVector,
        retrievalParams,
        user,
        expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
        expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
      });
      const results = retrievalParams.rerankEnabled
        ? this.reranker.rerank(query, dbRes.results, retrievalParams.topK)
        : dbRes.results;
      return {
        results,
        meta: {
          modeRequested: retrievalParams.mode,
          modeExecuted: retrievalParams.mode,
          retrievalBackend: dbRes.retrievalBackend,
          embeddingModelUsed: LIVE_EMBEDDING_MODEL,
          embeddingDimensions: queryVector.length,
          isSimulatedVector: false,
          lexicalFallbackUsed: false,
          chunksConsidered: dbRes.chunksConsidered,
          authorizedChunks: dbRes.authorizedChunks,
          incompatibleChunksSkipped: dbRes.incompatibleChunksSkipped,
        },
      };
    }

    // Non-pgvector LIVE test/injected repository path (explicitly labeled in-memory)
    const chunks = params.chunks ?? (this.repository ? await this.repository.listChunks() : []);
    const out = this.retriever.retrieveWithMeta(query, queryVector, chunks, retrievalParams, user, {
      mode: 'LIVE',
      allowDemoEmbeddings: false,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedDimensions: queryVector.length,
    });
    return {
      results: out.results,
      meta: { ...out.meta, retrievalBackend: 'in-memory-live-fallback' },
    };
  }
}
