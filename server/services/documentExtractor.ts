/**
 * Server-side binary document text extractors for PDF (preserving real per-page numbers)
 * and DOCX (via mammoth raw text extraction).
 */
import mammoth from 'mammoth';
import { extractText } from 'unpdf';
import { normalizeText } from '../core/retrieval';

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
}

export interface PdfExtractionResult {
  totalPages: number;
  pages: ExtractedPdfPage[];
  combinedTextWithPageBreaks: string;
  previewText: string;
}

const MAX_EXTRACTED_CHARS = 4_000_000;

export async function extractPdfPages(buffer: Buffer): Promise<PdfExtractionResult> {
  if (!buffer || buffer.length < 8 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Invalid PDF file: missing %PDF- header signature.');
  }

  const result = await extractText(new Uint8Array(buffer), { mergePages: false });
  const rawPages = Array.isArray(result.text)
    ? result.text
    : typeof result.text === 'string'
      ? [result.text]
      : [];
  const totalPages = Math.max(result.totalPages ?? rawPages.length, rawPages.length);

  const pages: ExtractedPdfPage[] = [];
  let totalChars = 0;

  for (let i = 0; i < rawPages.length; i += 1) {
    const cleaned = normalizeText(rawPages[i] ?? '');
    if (!cleaned) continue;
    totalChars += cleaned.length;
    if (totalChars > MAX_EXTRACTED_CHARS) {
      throw new Error('Extracted PDF text exceeds maximum processing character limit.');
    }
    pages.push({
      pageNumber: i + 1,
      text: cleaned,
    });
  }

  const combinedText = pages.map((p) => p.text).join('\n\n').trim();
  if (combinedText.length < 8) {
    throw new Error(
      'PDF contains no extractable text (scanned/image-only PDFs require OCR before indexing).',
    );
  }

  return {
    totalPages,
    pages,
    combinedTextWithPageBreaks: pages.map((p) => p.text).join('\n\f\n'),
    previewText: combinedText.slice(0, 420),
  };
}

export async function extractDocxText(buffer: Buffer): Promise<string> {
  if (
    !buffer ||
    buffer.length < 4 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b
  ) {
    throw new Error('Invalid DOCX file: missing ZIP/OOXML container signature.');
  }

  const result = await mammoth.extractRawText({ buffer });
  const normalized = normalizeText(result.value ?? '');
  if (normalized.length > MAX_EXTRACTED_CHARS) {
    throw new Error('Extracted DOCX text exceeds maximum processing character limit.');
  }
  if (normalized.length < 8) {
    throw new Error('DOCX file contains no extractable text (minimum 8 characters required).');
  }
  return normalized;
}
