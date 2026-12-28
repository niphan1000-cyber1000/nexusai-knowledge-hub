/**
 * Centralized Retrieval Service shared across AI Assistant, Semantic Search,
 * AI Agents, and Model Evaluation.
 * Enforces:
 * - Authorization filtering before scoring
 * - Real Gemini query embeddings in LIVE mode (no silent demo fallback)
 * - Deterministic demo hash embeddings only in DEMO mode
 * - Model & dimension compatibility checks
 * - Explicit, transparent lexical fallback only when permitted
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
  buildDemoEmbeddingVector,
} from '../core/retrieval';
import { embedTextsWithGemini, isGeminiConfigured } from './gemini';

export interface RetrievalServiceDeps {
  getMode: () => AppMode;
  isGeminiAvailable?: () => boolean;
  embedQuery?: (text: string) => Promise<number[]>;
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
  private readonly getMode: () => AppMode;
  private readonly isGeminiAvailable: () => boolean;
  private readonly embedQuery: (text: string) => Promise<number[]>;
  private readonly allowLexicalFallbackInLive: boolean;

  constructor(deps: RetrievalServiceDeps) {
    this.getMode = deps.getMode;
    this.isGeminiAvailable = deps.isGeminiAvailable ?? isGeminiConfigured;
    this.embedQuery =
      deps.embedQuery ??
      (async (text: string) => {
        const [vec] = await embedTextsWithGemini([text]);
        if (!vec || vec.length === 0) {
          throw makeRetrievalError('Gemini returned an empty query embedding.', 'EMBEDDING_INVALID_RESPONSE', 502);
        }
        return vec;
      });
    this.allowLexicalFallbackInLive = deps.allowLexicalFallbackInLive ?? false;
  }

  async retrieve(params: {
    query: string;
    chunks: DocumentChunk[];
    retrievalParams: RetrievalParams;
    user: User;
  }): Promise<RetrieveResponse> {
    const mode = this.getMode();
    const { query, chunks, retrievalParams, user } = params;

    // Pure lexical BM25 mode never requires embeddings.
    if (retrievalParams.mode === 'keyword') {
      return this.retriever.retrieveWithMeta(query, null, chunks, retrievalParams, user, {
        mode,
        allowDemoEmbeddings: false,
      });
    }

    // DEMO mode: deterministic local hash embeddings, explicitly flagged.
    if (mode === 'DEMO') {
      const demoVec = buildDemoEmbeddingVector(query, DEMO_EMBEDDING_DIMENSIONS);
      return this.retriever.retrieveWithMeta(query, demoVec, chunks, retrievalParams, user, {
        mode: 'DEMO',
        allowDemoEmbeddings: true,
        expectedEmbeddingModel: DEMO_EMBEDDING_MODEL,
        expectedDimensions: DEMO_EMBEDDING_DIMENSIONS,
      });
    }

    // LIVE mode: strictly require Gemini embeddings; never fall back to demo vectors.
    const explicitLexicalAllowed =
      retrievalParams.mode === 'hybrid' &&
      retrievalParams.allowLexicalFallback === true &&
      this.allowLexicalFallbackInLive;

    if (!this.isGeminiAvailable()) {
      if (explicitLexicalAllowed) {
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
            lexicalFallbackUsed: true,
            fallbackReason: 'GEMINI_API_KEY is unavailable in LIVE mode; executed explicit BM25 lexical fallback.',
          },
        };
      }
      throw makeRetrievalError(
        'LIVE mode vector retrieval requires GEMINI_API_KEY for gemini-embedding-2. Demo embedding fallback is disabled.',
        'EMBEDDING_UNAVAILABLE',
        503,
      );
    }

    let queryVector: number[];
    try {
      queryVector = await this.embedQuery(query);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gemini embedding request failed.';
      if (explicitLexicalAllowed) {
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
            lexicalFallbackUsed: true,
            fallbackReason: `Gemini embedding failed (${message}); executed explicit BM25 lexical fallback.`,
          },
        };
      }
      const status = (err as { status?: number }).status ?? 502;
      const code = (err as { code?: string }).code ?? 'EMBEDDING_ERROR';
      throw makeRetrievalError(message, code, status);
    }

    if (!queryVector || queryVector.length === 0) {
      throw makeRetrievalError('Empty query embedding vector returned in LIVE mode.', 'EMBEDDING_INVALID_RESPONSE', 502);
    }

    return this.retriever.retrieveWithMeta(query, queryVector, chunks, retrievalParams, user, {
      mode: 'LIVE',
      allowDemoEmbeddings: false,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedDimensions: queryVector.length,
    });
  }
}
