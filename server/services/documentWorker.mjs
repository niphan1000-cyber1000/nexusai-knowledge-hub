/**
 * Isolated worker_threads entry point for untrusted PDF (MuPDF) and DOCX (ZIP-inspected + mammoth)
 * text extraction. Runs inside bounded V8 heap resource limits and enforces pre-extraction
 * container validation, ZIP bomb protection, Thai Unicode accuracy, and page limits.
 */
import zlib from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';

const MAX_EXTRACTED_CHARS = 4_000_000;
const DEFAULT_MAX_PAGES = 1_500;
const DEFAULT_DOCX_MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const DEFAULT_DOCX_MAX_ENTRIES = 2_000;

// eslint-disable-next-line no-control-regex
const ABNORMAL_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD\uF700-\uF71F]/g;

function normalizeExtractedText(input) {
  return String(input ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findAbnormalControlCharacters(text) {
  const matches = text.match(ABNORMAL_CONTROL_CHAR_RE);
  if (!matches) return [];
  const unique = new Set();
  for (const ch of matches) {
    unique.add(`U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    if (unique.size >= 6) break;
  }
  return Array.from(unique);
}

function assertNoAbnormalControlCharacters(text, sourceLabel) {
  const codes = findAbnormalControlCharacters(text);
  if (codes.length > 0) {
    throw new Error(
      `Extracted ${sourceLabel} text contains abnormal control or corrupted characters (${codes.join(', ')}) and cannot be indexed.`,
    );
  }
}

function inflateSliceWithBudget(compressed, maxRemainingBytes) {
  return new Promise((resolve, reject) => {
    const inflater = zlib.createInflateRaw();
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };

    inflater.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxRemainingBytes) {
        fail(
          new Error(
            `DOCX decompressed ZIP size exceeds allowed limit (${maxRemainingBytes} remaining bytes budget exceeded).`,
          ),
        );
      }
    });

    inflater.on('error', (err) => {
      fail(new Error(`Corrupted DOCX ZIP deflate stream: ${err.message}`));
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(total);
    });

    inflater.end(compressed);
  });
}

function locateEocdOffset(buffer) {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let pos = buffer.length - 22; pos >= minOffset; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        return pos;
      }
    }
  }
  return -1;
}

async function inspectDocxZipBeforeExtract(buffer, options = {}) {
  if (!buffer || buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('Invalid DOCX file: missing ZIP/OOXML container signature.');
  }

  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_DOCX_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_DOCX_MAX_ENTRIES;

  const eocdOffset = locateEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error('Invalid DOCX file: missing ZIP End-of-Central-Directory record.');
  }

  const diskNo = buffer.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = buffer.readUInt16LE(eocdOffset + 6);
  const diskEntries = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNo !== 0 || cdDiskNo !== 0 || diskEntries !== totalEntries) {
    throw new Error('Invalid DOCX file: multi-disk ZIP archives are not supported.');
  }
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new Error('Rejected DOCX file: ZIP64 archives exceed allowed container limits.');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`Rejected DOCX file: ZIP entry count (${totalEntries}) exceeds limit (${maxEntries}).`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('Invalid DOCX file: corrupt ZIP Central Directory bounds.');
  }

  let cursor = centralDirOffset;
  let declaredUncompressedBytes = 0;
  let actualUncompressedBytes = 0;
  let hasWordDocumentXml = false;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid DOCX file: malformed ZIP Central Directory entry.');
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > centralDirOffset + centralDirSize) {
      throw new Error('Invalid DOCX file: truncated ZIP entry metadata.');
    }
    if ((flags & 0x01) !== 0) {
      throw new Error('Rejected DOCX file: encrypted ZIP entries are not supported.');
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error('Rejected DOCX file: ZIP64 entry sizes are not allowed.');
    }

    const entryName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (entryName.includes('..') || entryName.startsWith('/')) {
      throw new Error('Rejected DOCX file: unsafe path traversal ZIP entry detected.');
    }
    if (entryName === 'word/document.xml') {
      hasWordDocumentXml = true;
    }

    declaredUncompressedBytes += uncompressedSize;
    if (declaredUncompressedBytes > maxUncompressedBytes) {
      throw new Error(
        `Rejected DOCX file: declared decompressed ZIP size (${declaredUncompressedBytes} bytes) exceeds ${maxUncompressedBytes} bytes limit.`,
      );
    }

    if (localHeaderOffset + 30 > centralDirOffset || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Invalid DOCX file: malformed ZIP local file header.');
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralDirOffset) {
      throw new Error('Invalid DOCX file: compressed entry extends beyond ZIP directory.');
    }

    const remainingBudget = maxUncompressedBytes - actualUncompressedBytes;
    if (method === 0) {
      if (compressedSize > remainingBudget) {
        throw new Error(
          `Rejected DOCX file: decompressed ZIP size exceeds ${maxUncompressedBytes} bytes limit.`,
        );
      }
      actualUncompressedBytes += compressedSize;
    } else if (method === 8) {
      const inflatedBytes = await inflateSliceWithBudget(
        buffer.subarray(dataStart, dataEnd),
        remainingBudget,
      );
      actualUncompressedBytes += inflatedBytes;
      if (actualUncompressedBytes > maxUncompressedBytes) {
        throw new Error(
          `Rejected DOCX file: total decompressed ZIP size (${actualUncompressedBytes} bytes) exceeds ${maxUncompressedBytes} bytes limit.`,
        );
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) inside DOCX file.`);
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  if (!hasWordDocumentXml) {
    throw new Error('Invalid DOCX file: missing required word/document.xml payload.');
  }

  return {
    entryCount: totalEntries,
    declaredUncompressedBytes,
    actualUncompressedBytes,
    hasWordDocumentXml,
  };
}

async function runPdfExtraction(buffer, options = {}) {
  if (!buffer || buffer.length < 8 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Invalid PDF file: missing %PDF- header signature.');
  }

  const mupdf = await import('mupdf');
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const maxChars = options.maxChars ?? MAX_EXTRACTED_CHARS;
  let doc = null;

  try {
    doc = mupdf.Document.openDocument(buffer, 'application/pdf');
    const totalPages = doc.countPages();
    if (totalPages <= 0) {
      throw new Error('PDF contains no pages.');
    }
    if (totalPages > maxPages) {
      throw new Error(`Rejected PDF file: page count (${totalPages}) exceeds limit (${maxPages}).`);
    }

    const pages = [];
    let totalChars = 0;

    for (let i = 0; i < totalPages; i += 1) {
      let page = null;
      let st = null;
      let rawText = '';
      try {
        page = doc.loadPage(i);
        st = page.toStructuredText('preserve-whitespace');
        rawText = st.asText().normalize('NFC');
      } finally {
        st?.destroy();
        page?.destroy();
      }

      assertNoAbnormalControlCharacters(rawText, `PDF page ${i + 1}`);

      const cleaned = normalizeExtractedText(rawText);
      if (!cleaned) continue;

      totalChars += cleaned.length;
      if (totalChars > maxChars) {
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
  } finally {
    doc?.destroy();
  }
}

async function runDocxExtraction(buffer, options = {}) {
  await inspectDocxZipBeforeExtract(buffer, options);

  const result = await mammoth.extractRawText({ buffer });
  const rawText = (result.value ?? '').normalize('NFC');
  assertNoAbnormalControlCharacters(rawText, 'DOCX');

  const normalized = normalizeExtractedText(rawText);
  const maxChars = options.maxChars ?? MAX_EXTRACTED_CHARS;
  if (normalized.length > maxChars) {
    throw new Error('Extracted DOCX text exceeds maximum processing character limit.');
  }
  if (normalized.length < 8) {
    throw new Error('DOCX file contains no extractable text (minimum 8 characters required).');
  }
  return normalized;
}

async function main() {
  try {
    const { task, bytes, options } = workerData;
    if (options?.simulateHangMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.simulateHangMs));
    }
    const buffer = Buffer.from(bytes);
    if (task === 'pdf') {
      const result = await runPdfExtraction(buffer, options);
      parentPort?.postMessage({ ok: true, result });
      return;
    }
    if (task === 'docx') {
      const result = await runDocxExtraction(buffer, options);
      parentPort?.postMessage({ ok: true, result });
      return;
    }
    throw new Error(`Unsupported document worker task: ${String(task)}`);
  } catch (err) {
    parentPort?.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : 'Document extraction worker failed.',
    });
  }
}

void main();
