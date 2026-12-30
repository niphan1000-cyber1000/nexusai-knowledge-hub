/**
 * Server-side binary document text extractors for PDF (via MuPDF with real per-page numbers
 * and Thai Unicode accuracy) and DOCX (via pre-extraction ZIP decompressed size enforcement + mammoth).
 * Runs untrusted binary parsing inside an isolated bounded worker_threads pool with memory
 * and wall-clock execution limits. Scanned/image-only PDFs without text streams are rejected (no OCR).
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';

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

export interface PdfExtractionOptions {
  timeoutMs?: number;
  maxPages?: number;
  maxChars?: number;
  simulateHangMs?: number;
}

export interface DocxExtractionOptions {
  maxUncompressedBytes?: number;
  maxEntries?: number;
  timeoutMs?: number;
  maxChars?: number;
  simulateHangMs?: number;
}

export interface DocxZipInspectionResult {
  entryCount: number;
  declaredUncompressedBytes: number;
  actualUncompressedBytes: number;
  hasWordDocumentXml: boolean;
}

export const DEFAULT_DOCX_MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const DEFAULT_DOCX_MAX_ENTRIES = 2_000;
const DEFAULT_WORKER_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_CONCURRENT_WORKERS = 2;

/**
 * Matches abnormal C0/C1 control characters (excluding tab \t, LF \n, CR \r),
 * Unicode replacement character U+FFFD, and legacy Private Use Area Thai glyph codes (U+F700-U+F71F).
 */
// eslint-disable-next-line no-control-regex
const ABNORMAL_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD\uF700-\uF71F]/g;

export function findAbnormalControlCharacters(text: string): string[] {
  const matches = text.match(ABNORMAL_CONTROL_CHAR_RE);
  if (!matches) return [];
  const unique = new Set<string>();
  for (const ch of matches) {
    unique.add(`U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
    if (unique.size >= 6) break;
  }
  return Array.from(unique);
}

export function assertNoAbnormalControlCharacters(text: string, sourceLabel: string): void {
  const codes = findAbnormalControlCharacters(text);
  if (codes.length > 0) {
    throw new Error(
      `Extracted ${sourceLabel} text contains abnormal control or corrupted characters (${codes.join(', ')}) and cannot be indexed.`,
    );
  }
}

function inflateSliceWithBudget(compressed: Buffer, maxRemainingBytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const inflater = zlib.createInflateRaw();
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };

    inflater.on('data', (chunk: Buffer) => {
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

function locateEocdOffset(buffer: Buffer): number {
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

/**
 * Parses the ZIP Central Directory and stream-measures actual uncompressed entry sizes
 * BEFORE passing any buffer to mammoth, stopping ZIP bombs cleanly.
 */
export async function inspectDocxZipBeforeExtract(
  buffer: Buffer,
  options: DocxExtractionOptions = {},
): Promise<DocxZipInspectionResult> {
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

function resolveDocumentWorkerScriptPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'server/services/documentWorker.mjs'),
    path.resolve(process.cwd(), 'dist-server/documentWorker.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

class BoundedDocumentWorkerRunner {
  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];
  private readonly activeWorkers = new Set<Worker>();
  private readonly maxConcurrent: number;

  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT_WORKERS) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  private acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waitQueue.push(() => {
        this.activeCount += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  async runTask<T>(
    task: 'pdf' | 'docx',
    buffer: Buffer,
    options: PdfExtractionOptions | DocxExtractionOptions = {},
  ): Promise<T> {
    await this.acquireSlot();
    const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS);
    const workerPath = resolveDocumentWorkerScriptPath();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const copiedBytes = new Uint8Array(buffer);
      const worker = new Worker(workerPath, {
        workerData: {
          task,
          bytes: copiedBytes,
          options,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 256,
          maxYoungGenerationSizeMb: 64,
        },
      });
      this.activeWorkers.add(worker);

      const cleanup = () => {
        clearTimeout(timer);
        this.activeWorkers.delete(worker);
        this.releaseSlot();
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        void worker.terminate();
        fail(new Error(`${task.toUpperCase()} extraction worker timed out after ${timeoutMs}ms and was terminated.`));
      }, timeoutMs);
      timer.unref?.();

      worker.on('message', (msg: { ok: boolean; result?: T; error?: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.ok) {
          resolve(msg.result as T);
        } else {
          reject(new Error(msg.error || `${task.toUpperCase()} text extraction failed.`));
        }
      });

      worker.on('error', (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });

      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          fail(new Error(`${task.toUpperCase()} extraction worker terminated unexpectedly (exit code ${code}).`));
        }
      });
    });
  }

  async shutdown(): Promise<void> {
    const terminations = Array.from(this.activeWorkers).map((w) => w.terminate().catch(() => 0));
    this.activeWorkers.clear();
    await Promise.all(terminations);
  }
}

const sharedWorkerRunner = new BoundedDocumentWorkerRunner();

export async function shutdownDocumentWorkers(): Promise<void> {
  await sharedWorkerRunner.shutdown();
}

export async function extractPdfPages(
  buffer: Buffer,
  options: PdfExtractionOptions = {},
): Promise<PdfExtractionResult> {
  if (!buffer || buffer.length < 8 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Invalid PDF file: missing %PDF- header signature.');
  }
  return sharedWorkerRunner.runTask<PdfExtractionResult>('pdf', buffer, options);
}

export async function extractDocxText(
  buffer: Buffer,
  options: DocxExtractionOptions = {},
): Promise<string> {
  if (!buffer || buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('Invalid DOCX file: missing ZIP/OOXML container signature.');
  }
  return sharedWorkerRunner.runTask<string>('docx', buffer, options);
}
