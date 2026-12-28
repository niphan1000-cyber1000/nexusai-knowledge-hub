/**
 * Document ingestion pipeline service.
 * Truly parses TXT, MD, CSV, and JSON. Honestly marks binary PDF/DOCX as unsupported
 * instead of simulating successful ingestion.
 */
import crypto from 'node:crypto';
import type {
  DataClassification,
  Department,
  DocumentChunk,
  DocumentFileType,
  DocumentRecord,
  IngestionStageRecord,
  User,
} from '../../shared/types';
import {
  SUPPORTED_TEXT_FORMATS,
  extractFileExtension,
  sanitizeFileName,
  scanPromptInjection,
} from '../core/security';
import {
  buildDemoEmbeddingVector,
  chunkText,
  normalizeText,
} from '../core/retrieval';
import { embedTextsWithGemini, isGeminiConfigured } from './gemini';
import { repo } from './repository';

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
  content: string;
  user: User;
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

export async function ingestDocument(input: IngestInput): Promise<DocumentRecord> {
  const now = new Date().toISOString();
  const safeName = sanitizeFileName(input.fileName);
  const ext = extractFileExtension(safeName) as DocumentFileType;
  const id = `doc-${crypto.randomUUID().slice(0, 8)}`;
  const sourceRef = `DOC-${id.slice(-4).toUpperCase()}`;
  const maxBytes = repo.settings.security.maxDocumentSizeMb * 1024 * 1024;

  const pipeline: IngestionStageRecord[] = [
    { stage: 'Upload', status: 'completed', detail: `Received ${safeName} (${input.fileSizeBytes} bytes).`, timestamp: now },
    { stage: 'File validation', status: 'pending', detail: 'Checking format allowlist and size limit.' },
    { stage: 'Text extraction', status: 'pending', detail: 'Extracting readable text content.' },
    { stage: 'Normalization', status: 'pending', detail: 'Normalizing line breaks and headings.' },
    { stage: 'Chunking', status: 'pending', detail: 'Splitting text into overlapping chunks.' },
    { stage: 'Embedding generation', status: 'pending', detail: 'Generating vector embeddings.' },
    { stage: 'Vector indexing', status: 'pending', detail: 'Persisting chunks in retrieval store.' },
    { stage: 'Metadata storage', status: 'pending', detail: 'Storing department & classification metadata.' },
    { stage: 'Retrieval readiness', status: 'pending', detail: 'Finalizing search index.' },
  ];

  // Validate size & extension
  if (input.fileSizeBytes > maxBytes) {
    pipeline[1] = {
      ...pipeline[1],
      status: 'failed',
      detail: `File exceeds configured ${repo.settings.security.maxDocumentSizeMb} MB limit.`,
      timestamp: now,
    };
    const failedDoc: DocumentRecord = {
      id,
      knowledgeBaseId: input.knowledgeBaseId,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      tags: input.tags,
      owner: input.owner,
      classification: input.classification,
      fileType: (SUPPORTED_TEXT_FORMATS.includes(ext) ? ext : 'txt'),
      fileName: safeName,
      fileSizeBytes: input.fileSizeBytes,
      version: 'v1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Failed',
      processingProgress: 18,
      errorMessage: `File exceeds configured ${repo.settings.security.maxDocumentSizeMb} MB limit.`,
      chunkCount: 0,
      sourceReference: sourceRef,
      contentPreview: '',
      pipeline,
      isDemoData: repo.settings.general.appMode === 'DEMO',
    };
    repo.documents.unshift(failedDoc);
    repo.recomputeKbCounts();
    return failedDoc;
  }

  if (!SUPPORTED_TEXT_FORMATS.includes(ext)) {
    const unsupportedMsg =
      ext === 'pdf' || ext === 'docx'
        ? `Binary ${ext.toUpperCase()} extraction is not implemented in this preview runtime. Upload TXT, MD, CSV, or JSON files instead.`
        : `Unsupported file format ".${ext || 'unknown'}". Allowed formats: TXT, MD, CSV, JSON.`;
    pipeline[1] = { ...pipeline[1], status: 'failed', detail: unsupportedMsg, timestamp: now };
    const failedDoc: DocumentRecord = {
      id,
      knowledgeBaseId: input.knowledgeBaseId,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      tags: input.tags,
      owner: input.owner,
      classification: input.classification,
      fileType: ext === 'pdf' || ext === 'docx' ? ext : 'txt',
      fileName: safeName,
      fileSizeBytes: input.fileSizeBytes,
      version: 'v1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Failed',
      processingProgress: 20,
      errorMessage: unsupportedMsg,
      chunkCount: 0,
      sourceReference: sourceRef,
      contentPreview: '',
      pipeline,
      isDemoData: repo.settings.general.appMode === 'DEMO',
    };
    repo.documents.unshift(failedDoc);
    repo.recomputeKbCounts();
    repo.recordAudit({
      actor: input.user.email,
      actorRole: input.user.role,
      action: 'document.ingestion_rejected',
      resourceType: 'Document',
      resourceId: id,
      severity: 'Low',
      outcome: 'Failed',
      metadata: { fileName: safeName, reason: unsupportedMsg },
    });
    return failedDoc;
  }

  pipeline[1] = { ...pipeline[1], status: 'completed', detail: `Accepted .${ext} within size limit.`, timestamp: now };

  if (!input.content || input.content.trim().length < 8) {
    const errMsg = 'Document text content is empty or too short to index (minimum 8 characters).';
    pipeline[2] = { ...pipeline[2], status: 'failed', detail: errMsg, timestamp: now };
    const failedDoc: DocumentRecord = {
      id,
      knowledgeBaseId: input.knowledgeBaseId,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      tags: input.tags,
      owner: input.owner,
      classification: input.classification,
      fileType: ext,
      fileName: safeName,
      fileSizeBytes: input.fileSizeBytes,
      version: 'v1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Failed',
      processingProgress: 28,
      errorMessage: errMsg,
      chunkCount: 0,
      sourceReference: sourceRef,
      contentPreview: '',
      pipeline,
      isDemoData: repo.settings.general.appMode === 'DEMO',
    };
    repo.documents.unshift(failedDoc);
    repo.recomputeKbCounts();
    return failedDoc;
  }

  let normalized = '';
  try {
    normalized = parseContentToText(ext, input.content);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Text extraction failed.';
    pipeline[2] = { ...pipeline[2], status: 'failed', detail: errMsg, timestamp: now };
    const failedDoc: DocumentRecord = {
      id,
      knowledgeBaseId: input.knowledgeBaseId,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      tags: input.tags,
      owner: input.owner,
      classification: input.classification,
      fileType: ext,
      fileName: safeName,
      fileSizeBytes: input.fileSizeBytes,
      version: 'v1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Failed',
      processingProgress: 30,
      errorMessage: errMsg,
      chunkCount: 0,
      sourceReference: sourceRef,
      contentPreview: '',
      pipeline,
      isDemoData: repo.settings.general.appMode === 'DEMO',
    };
    repo.documents.unshift(failedDoc);
    repo.recomputeKbCounts();
    return failedDoc;
  }

  // Flag potential indirect prompt injection embedded inside document text
  const injectionScan = scanPromptInjection(normalized);
  if (injectionScan.flagged) {
    repo.governanceFindings.unshift({
      id: `gov-${crypto.randomUUID().slice(0, 6)}`,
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
      isDemoData: repo.settings.general.appMode === 'DEMO',
    });
  }

  pipeline[2] = { ...pipeline[2], status: 'completed', detail: `Extracted ${normalized.length} characters from .${ext}.`, timestamp: now };
  pipeline[3] = { ...pipeline[3], status: 'completed', detail: 'Whitespace and heading boundaries normalized.', timestamp: now };

  const drafts = chunkText(normalized, repo.settings.retrieval.chunkSize, repo.settings.retrieval.chunkOverlap);
  pipeline[4] = { ...pipeline[4], status: 'completed', detail: `Created ${drafts.length} chunks (size ${repo.settings.retrieval.chunkSize}, overlap ${repo.settings.retrieval.chunkOverlap}).`, timestamp: now };

  let embeddingSource: DocumentChunk['embeddingSource'] = 'deterministic-demo-hash';
  let vectors: number[][] = [];
  const shouldUseLiveEmbeddings = repo.settings.general.appMode === 'LIVE' && isGeminiConfigured();

  if (shouldUseLiveEmbeddings) {
    try {
      vectors = await embedTextsWithGemini(drafts.map((d) => `${input.title} ${d.section ?? ''} ${d.text}`));
      embeddingSource = 'gemini-embedding-2';
      pipeline[5] = { ...pipeline[5], status: 'completed', detail: `Generated ${vectors.length} Gemini Embedding 2 vectors.`, timestamp: now };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gemini embedding call failed';
      pipeline[5] = { ...pipeline[5], status: 'failed', detail: `LIVE mode embedding failed: ${msg}`, timestamp: now };
      const failedDoc: DocumentRecord = {
        id,
        knowledgeBaseId: input.knowledgeBaseId,
        title: input.title,
        description: input.description,
        department: input.department,
        category: input.category,
        tags: input.tags,
        owner: input.owner,
        classification: input.classification,
        fileType: ext,
        fileName: safeName,
        fileSizeBytes: input.fileSizeBytes,
        version: 'v1.0',
        uploadTimestamp: now,
        updatedAt: now,
        processingStatus: 'Failed',
        processingProgress: 65,
        errorMessage: `LIVE mode embedding failed: ${msg}`,
        chunkCount: 0,
        sourceReference: sourceRef,
        contentPreview: normalized.slice(0, 420),
        rawText: normalized,
        pipeline,
        isDemoData: false,
      };
      repo.documents.unshift(failedDoc);
      return failedDoc;
    }
  } else {
    vectors = drafts.map((d) => buildDemoEmbeddingVector(`${input.title} ${d.section ?? ''} ${d.text}`));
    pipeline[5] = { ...pipeline[5], status: 'completed', detail: 'Generated deterministic demo vectors (non-Gemini fallback).', timestamp: now };
  }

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
    embedding: vectors[idx] ?? buildDemoEmbeddingVector(d.text),
    embeddingSource,
    updatedAt: now,
  }));

  repo.chunks.push(...newChunks);
  pipeline[6] = { ...pipeline[6], status: 'completed', detail: `Indexed ${newChunks.length} chunks in repository.`, timestamp: now };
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
    classification: input.classification,
    fileType: ext,
    fileName: safeName,
    fileSizeBytes: input.fileSizeBytes,
    version: 'v1.0',
    uploadTimestamp: now,
    updatedAt: now,
    processingStatus: 'Indexed',
    processingProgress: 100,
    chunkCount: newChunks.length,
    sourceReference: sourceRef,
    contentPreview: normalized.slice(0, 420),
    rawText: normalized,
    pipeline,
    isDemoData: repo.settings.general.appMode === 'DEMO',
  };

  repo.documents.unshift(doc);
  repo.recomputeKbCounts();

  repo.recordAudit({
    actor: input.user.email,
    actorRole: input.user.role,
    action: 'document.indexed',
    resourceType: 'Document',
    resourceId: doc.id,
    severity: injectionScan.flagged ? 'High' : 'Informational',
    outcome: 'Success',
    metadata: {
      fileName: safeName,
      chunks: newChunks.length,
      embeddingSource,
      injectionFlagged: injectionScan.flagged,
    },
  });

  return doc;
}

export async function reindexDocument(docId: string, user: User): Promise<DocumentRecord | null> {
  const existing = repo.documents.find((d) => d.id === docId);
  if (!existing || !existing.rawText) return null;

  const now = new Date().toISOString();
  repo.chunks = repo.chunks.filter((c) => c.documentId !== docId);
  const drafts = chunkText(existing.rawText, repo.settings.retrieval.chunkSize, repo.settings.retrieval.chunkOverlap);
  const newChunks: DocumentChunk[] = drafts.map((d) => ({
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
    embedding: buildDemoEmbeddingVector(`${existing.title} ${d.section ?? ''} ${d.text}`),
    embeddingSource: 'deterministic-demo-hash',
    updatedAt: now,
  }));

  repo.chunks.push(...newChunks);
  existing.chunkCount = newChunks.length;
  existing.updatedAt = now;
  existing.processingStatus = 'Indexed';
  existing.processingProgress = 100;
  repo.recomputeKbCounts();

  repo.recordAudit({
    actor: user.email,
    actorRole: user.role,
    action: 'document.reindexed',
    resourceType: 'Document',
    resourceId: existing.id,
    severity: 'Informational',
    outcome: 'Success',
    metadata: { chunks: newChunks.length },
  });

  return existing;
}
