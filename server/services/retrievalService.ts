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
  LexicalOverlapReranker,
  buildDemoEmbeddingVector,
} from '../core/retrieval';
import { embedTextsWithGemini, getConfiguredEmbeddingModel, isGeminiConfigured, raceWithAbortSignal } from './gemini';
import type { KnowledgeRepository } from './repository';

export interface RetrievalServiceDeps {
  getMode: () => AppMode;
  repository?: KnowledgeRepository;
  expectedEmbeddingDimensions?: number;
  embeddingModel?: string;
  isGeminiAvailable?: () => boolean;
  embedQuery?: (text: string, expectedDimensions?: number, signal?: AbortSignal) => Promise<number[]>;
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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeRetrievalError('Retrieval operation was cancelled.', 'ABORT_ERR', 499);
  }
}

export class CentralizedRetrievalService {
  private readonly retriever = new EnterpriseHybridRetriever();
  private readonly reranker = new LexicalOverlapReranker();
  private readonly getMode: () => AppMode;
  private readonly repository?: KnowledgeRepository;
  private readonly expectedEmbeddingDimensions: number;
  private readonly embeddingModel: string;
  private readonly isGeminiAvailable: () => boolean;
  private readonly embedQuery: (text: string, expectedDimensions?: number, signal?: AbortSignal) => Promise<number[]>;
  private readonly allowLexicalFallbackInLive: boolean;

  constructor(deps: RetrievalServiceDeps) {
    this.getMode = deps.getMode;
    this.repository = deps.repository;
    this.expectedEmbeddingDimensions = deps.expectedEmbeddingDimensions ?? 768;
    this.embeddingModel = deps.embeddingModel ?? getConfiguredEmbeddingModel();
    this.isGeminiAvailable = deps.isGeminiAvailable ?? isGeminiConfigured;
    this.embedQuery =
      deps.embedQuery ??
      (async (text: string, expectedDims?: number, signal?: AbortSignal) => {
        const [vec] = await embedTextsWithGemini([text], expectedDims, {
          embeddingModel: this.embeddingModel,
          signal,
        });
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
    signal?: AbortSignal;
  }): Promise<RetrieveResponse> {
    throwIfAborted(params.signal);
    const mode = this.getMode();
    const { query, retrievalParams, user, signal } = params;
    const usePgVector =
      mode === 'LIVE' &&
      this.repository?.backendName === 'pgvector' &&
      typeof this.repository.searchChunksHybrid === 'function';

    // Pure lexical keyword search (no embeddings required)
    if (retrievalParams.mode === 'keyword') {
      if (usePgVector && this.repository?.searchChunksHybrid) {
        const dbRes = await raceWithAbortSignal(
          this.repository.searchChunksHybrid({
            query,
            queryVector: null,
            retrievalParams,
            user,
            expectedEmbeddingModel: this.embeddingModel,
            expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
          }),
          signal,
        );
        throwIfAborted(signal);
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
      throwIfAborted(signal);
      if (usePgVector && this.repository?.searchChunksHybrid) {
        const dbRes = await raceWithAbortSignal(
          this.repository.searchChunksHybrid({
            query,
            queryVector: null,
            retrievalParams: { ...retrievalParams, mode: 'keyword' },
            user,
            expectedEmbeddingModel: this.embeddingModel,
            expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
          }),
          signal,
        );
        throwIfAborted(signal);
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
      throwIfAborted(signal);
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
        `LIVE mode vector retrieval requires GEMINI_API_KEY for ${this.embeddingModel}. Demo embedding fallback is disabled.`,
        'EMBEDDING_UNAVAILABLE',
        503,
      );
    }

    let queryVector: number[];
    try {
      queryVector = await raceWithAbortSignal(
        this.embedQuery(query, usePgVector ? this.expectedEmbeddingDimensions : undefined, signal),
        signal,
      );
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'EMBEDDING_ERROR';
      if (signal?.aborted || code === 'ABORT_ERR') {
        throw makeRetrievalError('Retrieval operation was cancelled.', 'ABORT_ERR', 499);
      }
      const message = err instanceof Error ? err.message : 'Gemini embedding request failed.';
      if (explicitLexicalAllowed) {
        return runLexicalFallback(`Gemini embedding failed (${message}); executed explicit lexical fallback.`);
      }
      const status = (err as { status?: number }).status ?? 502;
      throw makeRetrievalError(message, code, status);
    }

    throwIfAborted(signal);

    if (!queryVector || queryVector.length === 0) {
      throw makeRetrievalError('Empty query embedding vector returned in LIVE mode.', 'EMBEDDING_INVALID_RESPONSE', 502);
    }

    // Native PostgreSQL + pgvector hybrid/cosine retrieval
    if (usePgVector && this.repository?.searchChunksHybrid) {
      const dbRes = await raceWithAbortSignal(
        this.repository.searchChunksHybrid({
          query,
          queryVector,
          retrievalParams,
          user,
          expectedEmbeddingModel: this.embeddingModel,
          expectedEmbeddingDimensions: this.expectedEmbeddingDimensions,
        }),
        signal,
      );
      throwIfAborted(signal);
      const results = retrievalParams.rerankEnabled
        ? this.reranker.rerank(query, dbRes.results, retrievalParams.topK)
        : dbRes.results;
      return {
        results,
        meta: {
          modeRequested: retrievalParams.mode,
          modeExecuted: retrievalParams.mode,
          retrievalBackend: dbRes.retrievalBackend,
          embeddingModelUsed: this.embeddingModel,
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
    throwIfAborted(signal);
    const out = this.retriever.retrieveWithMeta(query, queryVector, chunks, retrievalParams, user, {
      mode: 'LIVE',
      allowDemoEmbeddings: false,
      expectedEmbeddingModel: this.embeddingModel,
      expectedDimensions: queryVector.length,
    });
    return {
      results: out.results,
      meta: { ...out.meta, retrievalBackend: 'in-memory-live-fallback' },
    };
  }
}
