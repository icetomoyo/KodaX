import fs from 'fs/promises';
import path from 'path';

import { getAgentConfigPath } from '@kodax-ai/agent';

import type { KodaXToolExecutionContext } from '../types.js';
import { withFileMutation } from './_internal/file-mutation-queue.js';

export const DEFAULT_TOOL_OUTPUT_MAX_LINES = 2000;
export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 50 * 1024;
export const DEFAULT_GREP_LINE_MAX_CHARS = 500;
export const READ_DEFAULT_LIMIT = 2000;
export const READ_PREFLIGHT_SIZE_BYTES = 256 * 1024;
export const READ_MAX_LINE_CHARS = 2000;
export const TOOL_OUTPUT_DIR_ENV = 'KODAX_TOOL_OUTPUT_DIR';
export const BASH_CAPTURE_SUBDIR = 'bash-capture';

export interface TruncationOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: 'lines' | 'bytes' | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

export {
  formatDiffPreview,
  type DiffPreviewOptions,
} from './_internal/diff-preview.js';

function getLimits(options: TruncationOptions): { maxLines: number; maxBytes: number } {
  return {
    maxLines: options.maxLines ?? DEFAULT_TOOL_OUTPUT_MAX_LINES,
    maxBytes: options.maxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  };
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const { maxLines, maxBytes } = getLimits(options);
  const totalBytes = Buffer.byteLength(content, 'utf-8');
  const lines = content.split('\n');
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLine = lines[0] ?? '';
  if (Buffer.byteLength(firstLine, 'utf-8') > maxBytes) {
    // One oversized line used to leave no preview at all, so a single-line result —
    // a settled Script cell is one JSON line — reached the model as the marker alone
    // and read as "the tool returned nothing". Cut the line like the tail direction does.
    const preview = truncateStringToBytesFromStart(firstLine, maxBytes);
    const outputBytes = Buffer.byteLength(preview, 'utf-8');
    return {
      content: preview,
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: preview ? 1 : 0,
      outputBytes,
      lastLinePartial: preview.length > 0,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const outputLines: string[] = [];
  let outputBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';

  for (let index = 0; index < lines.length && index < maxLines; index++) {
    const line = lines[index] ?? '';
    const lineBytes = Buffer.byteLength(line, 'utf-8') + (index > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes';
      break;
    }
    outputLines.push(line);
    outputBytes += lineBytes;
  }

  if (outputLines.length >= maxLines && outputBytes <= maxBytes) {
    truncatedBy = 'lines';
  }

  const preview = outputLines.join('\n');
  return {
    content: preview,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLines.length,
    outputBytes: Buffer.byteLength(preview, 'utf-8'),
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
  const { maxLines, maxBytes } = getLimits(options);
  const totalBytes = Buffer.byteLength(content, 'utf-8');
  const lines = content.split('\n');
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const outputLines: string[] = [];
  let outputBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  let lastLinePartial = false;

  for (let index = lines.length - 1; index >= 0 && outputLines.length < maxLines; index--) {
    const line = lines[index] ?? '';
    const lineBytes = Buffer.byteLength(line, 'utf-8') + (outputLines.length > 0 ? 1 : 0);

    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes';
      if (outputLines.length === 0 && line.length > 0) {
        const truncatedLine = truncateStringToBytesFromEnd(line, maxBytes);
        outputLines.unshift(truncatedLine);
        outputBytes = Buffer.byteLength(truncatedLine, 'utf-8');
        lastLinePartial = true;
      }
      break;
    }

    outputLines.unshift(line);
    outputBytes += lineBytes;
  }

  if (outputLines.length >= maxLines && outputBytes <= maxBytes) {
    truncatedBy = 'lines';
  }

  const preview = outputLines.join('\n');
  return {
    content: preview,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLines.length,
    outputBytes: Buffer.byteLength(preview, 'utf-8'),
    lastLinePartial,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

export function trimBufferStartToUtf8Boundary(buffer: Buffer, start: number): Buffer {
  if (start <= 0) {
    return buffer;
  }

  let safeStart = Math.min(start, buffer.length);
  while (safeStart < buffer.length && (buffer[safeStart] & 0xc0) === 0x80) {
    safeStart++;
  }

  return buffer.subarray(safeStart);
}

/** Keep both ends of structured output, including partial long lines, within byte/line limits. */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
  const result = truncateHead(content, options);
  if (!result.truncated) return result;
  const gap = '\n[...]\n';
  const remainingBytes = Math.max(0, result.maxBytes - Buffer.byteLength(gap));
  if (remainingBytes < 2 || result.maxLines < 3) return { ...result, content: '', outputLines: 0, outputBytes: 0 };
  const bytes = Buffer.from(content, 'utf8');
  let headEnd = Math.floor(remainingBytes / 2);
  while (headEnd > 0 && (bytes[headEnd]! & 0xc0) === 0x80) headEnd--;
  const head = bytes.subarray(0, headEnd).toString('utf8')
    .split('\n').slice(0, Math.floor((result.maxLines - 1) / 2)).join('\n');
  const tail = trimBufferStartToUtf8Boundary(bytes, bytes.length - Math.ceil(remainingBytes / 2)).toString('utf8')
    .split('\n').slice(-Math.floor((result.maxLines - 1) / 2)).join('\n');
  const preview = `${head}${gap}${tail}`;
  return { ...result, content: preview, outputLines: preview.split('\n').length,
    outputBytes: Buffer.byteLength(preview, 'utf8'), firstLineExceedsLimit: false, lastLinePartial: true };
}

function truncateStringToBytesFromStart(content: string, maxBytes: number): string {
  const buffer = Buffer.from(content, 'utf-8');
  if (buffer.length <= maxBytes) {
    return content;
  }
  let end = Math.max(0, Math.min(maxBytes, buffer.length));
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf-8');
}

function truncateStringToBytesFromEnd(content: string, maxBytes: number): string {
  const buffer = Buffer.from(content, 'utf-8');
  if (buffer.length <= maxBytes) {
    return content;
  }

  return trimBufferStartToUtf8Boundary(buffer, buffer.length - maxBytes).toString('utf-8');
}

export function truncateLine(
  line: string,
  maxChars: number = DEFAULT_GREP_LINE_MAX_CHARS,
): { text: string; wasTruncated: boolean } {
  if (line.length <= maxChars) {
    return { text: line, wasTruncated: false };
  }

  return {
    text: `${line.slice(0, maxChars)}... [truncated]`,
    wasTruncated: true,
  };
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'tool';
}

function sanitizeSessionSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'session';
}

export function resolveToolOutputDir(configHome?: string, sessionId?: string): string {
  const envDir = process.env[TOOL_OUTPUT_DIR_ENV]?.trim();
  const explicitHome = configHome?.trim();
  const baseDir = envDir
    ? envDir
    : explicitHome
      ? path.join(explicitHome, 'tool-results')
      : getAgentConfigPath('tool-results');
  const trimmedSession = sessionId?.trim();
  return trimmedSession ? path.join(baseDir, sanitizeSessionSegment(trimmedSession)) : baseDir;
}

export function resolveBashCaptureDir(configHome?: string, sessionId?: string): string {
  return path.join(resolveToolOutputDir(configHome, sessionId), BASH_CAPTURE_SUBDIR);
}

export async function persistToolOutput(
  toolName: string,
  content: string,
  ctx?: Pick<KodaXToolExecutionContext, 'gitRoot' | 'executionCwd' | 'configHome' | 'sessionId' | 'contextIdentitySessionId'>,
  outputDirectory?: string,
): Promise<string> {
  const sessionId = ctx?.contextIdentitySessionId ?? ctx?.sessionId;
  const outputDir = outputDirectory ?? resolveToolOutputDir(ctx?.configHome, sessionId);
  const scope = sanitizePathSegment(
    path.basename(ctx?.gitRoot ?? ctx?.executionCwd ?? 'session'),
  );
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const fileName = `${timestamp}-${scope}-${sanitizePathSegment(toolName)}-${randomSuffix}.txt`;
  const filePath = path.join(outputDir, fileName);

  await withFileMutation(filePath, async () => {
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  });

  // Recovery artifacts are canonical evidence referenced by conversation
  // history. Age alone cannot prove that a live/resumable session no longer
  // needs them, so automatic TTL deletion is intentionally disabled. The
  // explicit cleanup helper remains available for operator-controlled sweeps.

  return filePath;
}
