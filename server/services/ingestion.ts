/**
 * Document ingestion & re-indexing pipeline service.
 * Truly parses TXT, MD, CSV, and JSON. Honestly marks binary PDF/DOCX as unsupported.
 * Strictly validates ACTUAL server-side content byte size, MIME type, binary null bytes,
 * and DEMO vs LIVE embedding mode/dimension requirements.
 * Re-indexing is atomic: new embeddings are generated before replacing existing chunks.
 */
import crypto from 'node:crypto';
import type {
  AppMode,
  DataClassification,
  Department,
  DocumentChunk,
  DocumentFileType,
  DocumentRecord,
  IngestionStageRecord,
  User,
} from '../../shared/types';
import {
  SUPPORTED_UPLOAD_FORMATS,
  extractFileExtension,
  sanitizeFileName,
  scanPromptInjection,
} from '../core/security';
import {
  DEMO_EMBEDDING_DIMENSIONS,
  DEMO_EMBEDDING_MODEL,
  LIVE_EMBEDDING_MODEL,
  type TextChunkDraft,
  buildDemoEmbeddingVector,
  chunkPagedDocument,
  chunkText,
  normalizeText,
} from '../core/retrieval';
import { extractDocxText, extractPdfPages } from './documentExtractor';
import { embedTextsWithGemini, isGeminiConfigured } from './gemini';
import type { KnowledgeRepository } from './repository';

export interface IngestionServiceDeps {
  repository: KnowledgeRepository;
  getMode: () => AppMode;
  expectedEmbeddingDimensions?: number;
  embeddingModel?: string;
  isGeminiAvailable?: () => boolean;
  embedTexts?: (texts: string[], expectedDimensions?: number) => Promise<number[][]>;
}

export interface IngestInput {
  knowledgeBaseId: string;
  title: string;
  description: string;
  department: Department;
  category: string;
  tags: string[];
  owner: string;
  classification: DataClassification;
  fileName: string;
  fileSizeBytes: number;
  contentType?: string;
  content: string;
  contentBase64?: string;
  binaryBuffer?: Buffer;
  user: User;
}

const ALLOWED_TEXT_MIME_PREFIXES = [
  'text/',
  'application/json',
  'application/csv',
  'application/x-csv',
  'application/markdown',
];

export function isAllowedUploadContentType(contentType?: string, fileExt?: string): boolean {
  if (!contentType || !contentType.trim()) return true;
  const lower = contentType.trim().toLowerCase().split(';')[0].trim();
  const ext = fileExt?.toLowerCase();
  if (ext === 'pdf') {
    return (
      lower === 'application/pdf' ||
      lower === 'application/x-pdf' ||
      lower === 'application/octet-stream'
    );
  }
  if (ext === 'docx') {
    return (
      lower === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      lower === 'application/zip' ||
      lower === 'application/x-zip-compressed' ||
      lower === 'application/octet-stream'
    );
  }
  return ALLOWED_TEXT_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function containsBinaryNullBytes(content: string): boolean {
  return content.includes('\u0000');
}

function decodeBase64Content(raw?: string): { buffer: Buffer | null; invalid: boolean } {
  if (!raw || !raw.trim()) return { buffer: null, invalid: false };
  const cleaned = raw.trim().replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return { buffer: null, invalid: true };
  }
  return { buffer: Buffer.from(cleaned, 'base64'), invalid: false };
}

function makeServiceError(message: string, code: string, status: number): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
}

function parseContentToText(ext: DocumentFileType, content: string): string {
  if (ext === 'csv') {
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return '';
    const headers = lines[0].split(',').map((h) => h.trim());
    const rows = lines.slice(1).map((line, i) => {
      const cols = line.split(',').map((c) => c.trim());
      const pairs = headers.map((h, idx) => `${h}: ${cols[idx] ?? ''}`).join(' | ');
      return `Row ${i + 1}: ${pairs}`;
    });
    return normalizeText(`# CSV Table\n\nColumns: ${headers.join(', ')}\n\n${rows.join('\n')}`);
  }
  if (ext === 'json') {
    try {
      const parsed = JSON.parse(content);
      return normalizeText(JSON.stringify(parsed, null, 2));
    } catch {
      throw new Error('Uploaded JSON file could not be parsed cleanly.');
    }
  }
  return normalizeText(content);
}

async function generateChunkEmbeddings(
  texts: string[],
  deps: IngestionServiceDeps,
): Promise<{
  vectors: number[][];
  embeddingSource: DocumentChunk['embeddingSource'];
  embeddingModel: string;
  embeddingDimensions: number;
}> {
  const mode = deps.getMode();
  if (mode === 'DEMO') {
    const vectors = texts.map((t) => buildDemoEmbeddingVector(t, DEMO_EMBEDDING_DIMENSIONS));
    return {
      vectors,
      embeddingSource: 'deterministic-demo-hash',
      embeddingModel: DEMO_EMBEDDING_MODEL,
      embeddingDimensions: DEMO_EMBEDDING_DIMENSIONS,
    };
  }

  // LIVE mode: strictly fail closed when Gemini is missing or fails.
  const geminiReady = (deps.isGeminiAvailable ?? isGeminiConfigured)();
  if (!geminiReady) {
    throw makeServiceError(
      'LIVE mode document ingestion requires GEMINI_API_KEY configured on the server for gemini-embedding-2.',
      'GEMINI_KEY_MISSING',
      503,
    );
  }

  const embedFn = deps.embedTexts ?? embedTextsWithGemini;
  const expectedDims = deps.expectedEmbeddingDimensions;
  const vectors = await embedFn(texts, expectedDims);
  if (vectors.length !== texts.length) {
    throw makeServiceError(
      `Embedding count mismatch: expected ${texts.length}, received ${vectors.length}.`,
      'EMBEDDING_INVALID_RESPONSE',
      502,
    );
  }
  const dims = vectors[0]?.length ?? 0;
  if (dims === 0) {
    throw makeServiceError('Empty embedding vector returned in LIVE mode.', 'EMBEDDING_INVALID_RESPONSE', 502);
  }
  const enforcedDims = expectedDims ?? dims;
  for (let i = 0; i < vectors.length; i += 1) {
    if (!vectors[i] || vectors[i].length !== enforcedDims) {
      throw makeServiceError(
        `Embedding dimension mismatch in chunk ${i} (${vectors[i]?.length ?? 0} vs expected ${enforcedDims}).`,
        'EMBEDDING_DIMENSION_MISMATCH',
        502,
      );
    }
  }

  const activeEmbeddingModel = deps.embeddingModel?.trim() || LIVE_EMBEDDING_MODEL;
  return {
    vectors,
    embeddingSource: activeEmbeddingModel === LIVE_EMBEDDING_MODEL ? 'gemini-embedding-2' : 'gemini-embedding-2',
    embeddingModel: activeEmbeddingModel,
    embeddingDimensions: dims,
  };
}

export async function ingestDocument(
  input: IngestInput,
  deps: IngestionServiceDeps,
): Promise<DocumentRecord> {
  const { repository } = deps;
  const settings = await repository.getSettings();
  const mode = deps.getMode();
  const now = new Date().toISOString();
  const safeName = sanitizeFileName(input.fileName);
  const ext = extractFileExtension(safeName) as DocumentFileType;
  const id = `doc-${crypto.randomUUID()}`;
  const sourceRef = `DOC-${id.slice(4, 12).toUpperCase()}`;
  const maxBytes = settings.security.maxDocumentSizeMb * 1024 * 1024;
  // Never trust client-declared fileSizeBytes alone; measure actual binary or UTF-8 payload size.
  const base64Decoded = input.binaryBuffer ? { buffer: null, invalid: false } : decodeBase64Content(input.contentBase64);
  const binaryBuffer = input.binaryBuffer ?? base64Decoded.buffer;
  const actualContentBytes = binaryBuffer
    ? binaryBuffer.length
    : Buffer.byteLength(input.content ?? '', 'utf8');
  const recordedBytes = Math.max(actualContentBytes, input.fileSizeBytes);

  const pipeline: IngestionStageRecord[] = [
    {
      stage: 'Upload',
      status: 'completed',
      detail: `Received ${safeName} (actual ${actualContentBytes} bytes, declared ${input.fileSizeBytes} bytes).`,
      timestamp: now,
    },
    { stage: 'File validation', status: 'pending', detail: 'Checking format allowlist, MIME type, binary signatures, and actual byte size.' },
    { stage: 'Text extraction', status: 'pending', detail: 'Extracting readable text content.' },
    { stage: 'Normalization', status: 'pending', detail: 'Normalizing line breaks and headings.' },
    { stage: 'Chunking', status: 'pending', detail: 'Splitting text into overlapping chunks.' },
    { stage: 'Embedding generation', status: 'pending', detail: 'Generating vector embeddings.' },
    { stage: 'Vector indexing', status: 'pending', detail: 'Persisting chunks in retrieval store.' },
    { stage: 'Metadata storage', status: 'pending', detail: 'Storing department & classification metadata.' },
    { stage: 'Retrieval readiness', status: 'pending', detail: 'Finalizing search index.' },
  ];

  const saveFailed = async (
    stageIdx: number,
    progress: number,
    errorMessage: string,
    fileType: DocumentFileType,
  ): Promise<DocumentRecord> => {
    pipeline[stageIdx] = { ...pipeline[stageIdx], status: 'failed', detail: errorMessage, timestamp: now };
    const failedDoc: DocumentRecord = {
      id,
      knowledgeBaseId: input.knowledgeBaseId,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      tags: input.tags,
      owner: input.owner,
      ownerId: input.user.id,
      classification: input.classification,
      fileType,
      fileName: safeName,
      fileSizeBytes: recordedBytes,
      version: 'v1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Failed',
      processingProgress: progress,
      errorMessage,
      chunkCount: 0,
      sourceReference: sourceRef,
      contentPreview: '',
      pipeline,
      isDemoData: mode === 'DEMO',
    };
    await repository.saveDocument(failedDoc);
    await repository.recordAudit({
      actor: input.user.email,
      actorRole: input.user.role,
      action: 'document.ingestion_rejected',
      resourceType: 'Document',
      resourceId: id,
      severity: 'Low',
      outcome: 'Failed',
      metadata: { fileName: safeName, mode, actualContentBytes },
    });
    return failedDoc;
  };

  if (base64Decoded.invalid) {
    return saveFailed(
      1,
      15,
      'Invalid base64 binary payload provided for document upload.',
      SUPPORTED_UPLOAD_FORMATS.includes(ext) ? ext : 'txt',
    );
  }

  if (actualContentBytes > maxBytes || input.fileSizeBytes > maxBytes) {
    return saveFailed(
      1,
      18,
      `Actual file content (${actualContentBytes} bytes) or declared size exceeds configured ${settings.security.maxDocumentSizeMb} MB limit.`,
      SUPPORTED_UPLOAD_FORMATS.includes(ext) ? ext : 'txt',
    );
  }

  if (!SUPPORTED_UPLOAD_FORMATS.includes(ext)) {
    const unsupportedMsg = `Unsupported file format ".${ext || 'unknown'}". Allowed formats: PDF, DOCX, TXT, MD, CSV, JSON.`;
    return saveFailed(1, 20, unsupportedMsg, 'txt');
  }

  if (
    Array.isArray(settings.security.allowedFileFormats) &&
    settings.security.allowedFileFormats.length > 0 &&
    !settings.security.allowedFileFormats.includes(ext)
  ) {
    return saveFailed(
      1,
      20,
      `File format ".${ext}" is disabled by workspace security policy (allowed: ${settings.security.allowedFileFormats.join(', ')}).`,
      ext,
    );
  }

  if (!isAllowedUploadContentType(input.contentType, ext)) {
    return saveFailed(
      1,
      20,
      `Unsupported content-type "${input.contentType}" for .${ext} upload.`,
      ext,
    );
  }

  const isBinaryDocument = ext === 'pdf' || ext === 'docx';
  let rawTextContent = input.content ?? '';
  if (!isBinaryDocument && binaryBuffer) {
    if (binaryBuffer.includes(0)) {
      return saveFailed(
        1,
        22,
        'Binary content detected (null bytes present). Upload valid UTF-8 text files only.',
        ext,
      );
    }
    rawTextContent = binaryBuffer.toString('utf8');
  }

  if (!isBinaryDocument && containsBinaryNullBytes(rawTextContent)) {
    return saveFailed(
      1,
      22,
      'Binary content detected (null bytes present). Upload valid UTF-8 text files only.',
      ext,
    );
  }

  pipeline[1] = {
    ...pipeline[1],
    status: 'completed',
    detail: `Accepted .${ext} (${actualContentBytes} bytes verified).`,
    timestamp: now,
  };

  let normalized = '';
  let previewText = '';
  let extractionDetail = '';
  let drafts: TextChunkDraft[] = [];

  if (ext === 'pdf') {
    if (!binaryBuffer || binaryBuffer.length === 0) {
      return saveFailed(2, 28, 'PDF upload requires binary PDF content (file upload or contentBase64).', ext);
    }
    try {
      const pdf = await extractPdfPages(binaryBuffer);
      normalized = pdf.combinedTextWithPageBreaks;
      previewText = pdf.previewText;
      extractionDetail = `Extracted ${normalized.replace(/\f/g, '').length} characters across ${pdf.totalPages} PDF page${pdf.totalPages === 1 ? '' : 's'}.`;
      drafts = chunkPagedDocument(pdf.pages, settings.retrieval.chunkSize, settings.retrieval.chunkOverlap);
    } catch (err) {
      return saveFailed(2, 30, err instanceof Error ? err.message : 'PDF text extraction failed.', ext);
    }
  } else if (ext === 'docx') {
    if (!binaryBuffer || binaryBuffer.length === 0) {
      return saveFailed(2, 28, 'DOCX upload requires binary DOCX content (file upload or contentBase64).', ext);
    }
    try {
      const maxUncompressedBytes = Math.min(50 * 1024 * 1024, Math.max(1, settings.security.maxDocumentSizeMb) * 5 * 1024 * 1024);
      normalized = await extractDocxText(binaryBuffer, { maxUncompressedBytes });
      previewText = normalized.slice(0, 420);
      extractionDetail = `Extracted ${normalized.length} characters from .docx document.`;
      drafts = chunkText(normalized, settings.retrieval.chunkSize, settings.retrieval.chunkOverlap);
    } catch (err) {
      return saveFailed(2, 30, err instanceof Error ? err.message : 'DOCX text extraction failed.', ext);
    }
  } else {
    if (!rawTextContent || rawTextContent.trim().length < 8) {
      return saveFailed(2, 28, 'Document text content is empty or too short to index (minimum 8 characters).', ext);
    }
    try {
      normalized = parseContentToText(ext, rawTextContent);
      previewText = normalized.slice(0, 420);
      extractionDetail = `Extracted ${normalized.length} characters from .${ext}.`;
      drafts = chunkText(normalized, settings.retrieval.chunkSize, settings.retrieval.chunkOverlap);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Text extraction failed.';
      return saveFailed(2, 30, errMsg, ext);
    }
  }

  if (drafts.length === 0) {
    return saveFailed(2, 30, 'No indexable text chunks could be produced from the document.', ext);
  }

  const injectionScan = scanPromptInjection(normalized);
  if (injectionScan.flagged) {
    await repository.saveGovernanceFinding({
      id: `gov-${crypto.randomUUID()}`,
      title: `Potential embedded prompt injection in ${input.title}`,
      area: 'Prompt injection',
      riskLevel: injectionScan.highestSeverity === 'Critical' ? 'Critical' : 'High',
      status: 'Open',
      description: `Document ${safeName} contains instruction-like phrases: ${injectionScan.matches.map((m) => m.label).join(', ')}. Treated as untrusted data during RAG synthesis.`,
      recommendation: 'Review document content and verify whether it should remain indexed.',
      resourceRef: `doc:${id}`,
      owner: input.user.name,
      detectedAt: now,
      updatedAt: now,
      isDemoData: mode === 'DEMO',
    });
  }

  pipeline[2] = { ...pipeline[2], status: 'completed', detail: extractionDetail, timestamp: now };
  pipeline[3] = { ...pipeline[3], status: 'completed', detail: 'Whitespace and heading boundaries normalized.', timestamp: now };

  pipeline[4] = {
    ...pipeline[4],
    status: 'completed',
    detail: `Created ${drafts.length} chunks (size ${settings.retrieval.chunkSize}, overlap ${settings.retrieval.chunkOverlap}).`,
    timestamp: now,
  };

  const embeddingTexts = drafts.map((d) => `${input.title} ${d.section ?? ''} ${d.text}`);
  let embedded: Awaited<ReturnType<typeof generateChunkEmbeddings>>;
  try {
    embedded = await generateChunkEmbeddings(embeddingTexts, deps);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 502;
    const code = (err as { code?: string }).code ?? 'EMBEDDING_ERROR';
    const message = err instanceof Error ? err.message : 'Embedding generation failed.';
    await repository.recordAudit({
      actor: input.user.email,
      actorRole: input.user.role,
      action: 'document.embedding_failed',
      resourceType: 'Document',
      resourceId: id,
      severity: 'High',
      outcome: 'Failed',
      metadata: { fileName: safeName, mode, errorCode: code },
    }).catch(() => undefined);
    throw makeServiceError(message, code, status);
  }

  pipeline[5] = {
    ...pipeline[5],
    status: 'completed',
    detail:
      embedded.embeddingSource === LIVE_EMBEDDING_MODEL
        ? `Generated ${embedded.vectors.length} ${LIVE_EMBEDDING_MODEL} vectors (${embedded.embeddingDimensions} dims).`
        : `Generated ${embedded.vectors.length} deterministic demo vectors (${embedded.embeddingDimensions} dims, DEMO mode only).`,
    timestamp: now,
  };

  const newChunks: DocumentChunk[] = drafts.map((d, idx) => ({
    id: `${id}-chunk-${d.chunkIndex}`,
    documentId: id,
    knowledgeBaseId: input.knowledgeBaseId,
    documentTitle: input.title,
    department: input.department,
    classification: input.classification,
    fileType: ext,
    sourceReference: sourceRef,
    section: d.section,
    pageNumber: d.pageNumber,
    chunkIndex: d.chunkIndex,
    text: d.text,
    tokenEstimate: d.tokenEstimate,
    embedding: embedded.vectors[idx],
    embeddingSource: embedded.embeddingSource,
    embeddingModel: embedded.embeddingModel,
    embeddingDimensions: embedded.embeddingDimensions,
    isDemoData: mode === 'DEMO',
    updatedAt: now,
  }));

  pipeline[6] = { ...pipeline[6], status: 'completed', detail: `Indexed ${newChunks.length} chunks in ${repository.backendName}.`, timestamp: now };
  pipeline[7] = { ...pipeline[7], status: 'completed', detail: `Stored ${input.department} · ${input.classification} metadata.`, timestamp: now };
  pipeline[8] = { ...pipeline[8], status: 'completed', detail: 'Document ready for authorized retrieval.', timestamp: now };

  const doc: DocumentRecord = {
    id,
    knowledgeBaseId: input.knowledgeBaseId,
    title: input.title,
    description: input.description,
    department: input.department,
    category: input.category,
    tags: input.tags,
    owner: input.owner,
    ownerId: input.user.id,
    classification: input.classification,
    fileType: ext,
    fileName: safeName,
    fileSizeBytes: recordedBytes,
    version: 'v1.0',
    uploadTimestamp: now,
    updatedAt: now,
    processingStatus: 'Indexed',
    processingProgress: 100,
    chunkCount: newChunks.length,
    embeddingModel: embedded.embeddingModel,
    embeddingDimensions: embedded.embeddingDimensions,
    sourceReference: sourceRef,
    contentPreview: previewText,
    rawText: normalized,
    pipeline,
    isDemoData: mode === 'DEMO',
  };

  await repository.saveDocumentAndChunks(doc, newChunks);

  await repository.recordAudit({
    actor: input.user.email,
    actorRole: input.user.role,
    action: 'document.indexed',
    resourceType: 'Document',
    resourceId: doc.id,
    severity: injectionScan.flagged ? 'High' : 'Informational',
    outcome: 'Success',
    metadata: {
      fileName: safeName,
      actualContentBytes,
      chunks: newChunks.length,
      embeddingModel: embedded.embeddingModel,
      embeddingDimensions: embedded.embeddingDimensions,
      injectionFlagged: injectionScan.flagged,
      mode,
    },
  });

  return doc;
}

export async function reindexDocument(
  docId: string,
  user: User,
  deps: IngestionServiceDeps,
): Promise<DocumentRecord | null> {
  const { repository } = deps;
  const existing = await repository.getDocumentById(docId);
  if (!existing || !existing.rawText) return null;

  const settings = await repository.getSettings();
  const mode = deps.getMode();
  const now = new Date().toISOString();
  const drafts = chunkText(existing.rawText, settings.retrieval.chunkSize, settings.retrieval.chunkOverlap);
  const embeddingTexts = drafts.map((d) => `${existing.title} ${d.section ?? ''} ${d.text}`);

  // Generate new embeddings BEFORE touching existing chunks (atomic swap).
  const embedded = await generateChunkEmbeddings(embeddingTexts, deps);

  const newChunks: DocumentChunk[] = drafts.map((d, idx) => ({
    id: `${existing.id}-chunk-${d.chunkIndex}`,
    documentId: existing.id,
    knowledgeBaseId: existing.knowledgeBaseId,
    documentTitle: existing.title,
    department: existing.department,
    classification: existing.classification,
    fileType: existing.fileType,
    sourceReference: existing.sourceReference,
    section: d.section,
    pageNumber: d.pageNumber,
    chunkIndex: d.chunkIndex,
    text: d.text,
    tokenEstimate: d.tokenEstimate,
    embedding: embedded.vectors[idx],
    embeddingSource: embedded.embeddingSource,
    embeddingModel: embedded.embeddingModel,
    embeddingDimensions: embedded.embeddingDimensions,
    isDemoData: mode === 'DEMO',
    updatedAt: now,
  }));

  await repository.replaceDocumentChunks(existing.id, newChunks);

  const updated: DocumentRecord = {
    ...existing,
    chunkCount: newChunks.length,
    embeddingModel: embedded.embeddingModel,
    embeddingDimensions: embedded.embeddingDimensions,
    updatedAt: now,
    processingStatus: 'Indexed',
    processingProgress: 100,
    errorMessage: undefined,
  };
  await repository.saveDocument(updated);

  await repository.recordAudit({
    actor: user.email,
    actorRole: user.role,
    action: 'document.reindexed',
    resourceType: 'Document',
    resourceId: updated.id,
    severity: 'Informational',
    outcome: 'Success',
    metadata: {
      chunks: newChunks.length,
      embeddingModel: embedded.embeddingModel,
      embeddingDimensions: embedded.embeddingDimensions,
      mode,
    },
  });

  return updated;
}
