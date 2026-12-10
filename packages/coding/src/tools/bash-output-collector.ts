import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import iconv from 'iconv-lite';
import { BASH_CAPTURE_SUBDIR, resolveBashCaptureDir } from './truncate.js';

export const BASH_CAPTURE_SPOOL_THRESHOLD_BYTES = 512 * 1024;
export const BASH_CAPTURE_INCOMPLETE_MARKER = 'KODAX_CAPTURE_INCOMPLETE';
export const BASH_CAPTURE_COMPLETE_MARKER = 'KODAX_CAPTURE_COMPLETE';

const BASH_CAPTURE_COMPLETE_SEAL_BYTES = Buffer.from(
  `\n[${BASH_CAPTURE_COMPLETE_MARKER}]\n`,
  'utf-8',
);
const STREAM_TRANSCODE_CHUNK_BYTES = 64 * 1024;

export interface BashOutputDecodeResult {
  readonly text: string;
  /** True when Windows UTF-8 decode produced replacement chars and GBK fallback was used. */
  readonly encodingFallback: boolean;
}

export interface BashCaptureArtifactReadResult {
  readonly content: string;
  readonly complete: boolean;
}

export function decodeBashOutputBuffer(buffer: Buffer): BashOutputDecodeResult {
  if (buffer.length === 0) {
    return { text: '', encodingFallback: false };
  }

  if (process.platform === 'win32') {
    const text = buffer.toString('utf-8');
    if (!text.includes('\uFFFD')) {
      return { text, encodingFallback: false };
    }
    return { text: iconv.decode(buffer, 'gbk'), encodingFallback: true };
  }

  return { text: buffer.toString('utf-8'), encodingFallback: false };
}

const BASH_CAPTURE_FILENAME_PATTERN = /^kodax-bash-[^/\\]+\.txt$/;
const BASH_RECOVERY_MANIFEST_FILENAME_PATTERN = /(?:^|-)bash-recovery-manifest-[^/\\]+\.txt$/;

function isSameDirectory(leftDir: string, rightDir: string): boolean {
  const left = resolve(leftDir);
  const right = resolve(rightDir);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function resolveManifestCapturePath(manifestPath: string, candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  const manifestDir = dirname(manifestPath);
  const candidateDir = dirname(trimmed);
  const candidateName = basename(trimmed);
  if (!BASH_CAPTURE_FILENAME_PATTERN.test(candidateName)) return undefined;
  const captureSubdir = join(manifestDir, BASH_CAPTURE_SUBDIR);
  if (isSameDirectory(candidateDir, captureSubdir)) {
    return join(captureSubdir, candidateName);
  }
  if (isSameDirectory(candidateDir, manifestDir)) {
    return join(manifestDir, candidateName);
  }
  return undefined;
}

async function readSingleBashCaptureArtifact(
  artifactPath: string,
): Promise<BashCaptureArtifactReadResult> {
  const raw = await readFile(artifactPath);
  const sealLength = BASH_CAPTURE_COMPLETE_SEAL_BYTES.length;
  const complete = raw.length >= sealLength
    && raw.subarray(raw.length - sealLength).equals(BASH_CAPTURE_COMPLETE_SEAL_BYTES);
  const body = complete ? raw.subarray(0, raw.length - sealLength) : raw;
  // The seal is written only after the body is UTF-8 (raw or transcoded), so
  // guessing again would turn a stray U+FFFD into whole-file mojibake.
  const content = complete ? body.toString('utf-8') : decodeBashOutputBuffer(body).text;
  return { content, complete };
}

export async function readBashCaptureArtifact(
  artifactPath: string,
): Promise<BashCaptureArtifactReadResult> {
  const single = await readSingleBashCaptureArtifact(artifactPath);
  if (single.complete || !BASH_RECOVERY_MANIFEST_FILENAME_PATTERN.test(basename(artifactPath))) {
    return single;
  }
  const stdoutMatch = /^stdout recovery:\s+(.+)$/m.exec(single.content);
  const stderrMatch = /^stderr recovery:\s+(.+)$/m.exec(single.content);
  const stdoutPath = stdoutMatch?.[1]
    ? resolveManifestCapturePath(artifactPath, stdoutMatch[1])
    : undefined;
  const stderrPath = stderrMatch?.[1]
    ? resolveManifestCapturePath(artifactPath, stderrMatch[1])
    : undefined;
  if (!stdoutPath && !stderrPath) {
    return single;
  }
  const stdout = stdoutPath ? await readSingleBashCaptureArtifact(stdoutPath) : { content: '', complete: true };
  const stderr = stderrPath ? await readSingleBashCaptureArtifact(stderrPath) : { content: '', complete: true };
  const content = stderr.content
    ? `${stdout.content}${stdout.content ? '\n' : ''}[stderr]\n${stderr.content}`
    : stdout.content;
  return {
    content,
    complete: stdout.complete && stderr.complete,
  };
}

export interface BashOutputCollector {
  chunks: Buffer[];
  memoryBytes: number;
  totalBytes: number;
  totalLines: number;
  spoolThresholdBytes: number;
  spoolThresholdLines: number;
  configHome?: string;
  sessionId?: string;
  spoolPath?: string;
  spoolFd?: number;
  spoolDisabled: boolean;
  preserveSpoolOnDispose: boolean;
  closed: boolean;
  finalBuffer?: Buffer;
  detectWindowsGbkFallback: boolean;
  detectedInvalidUtf8: boolean;
  utf8Probe?: StringDecoder;
}

export interface BashOutputCollectorOptions {
  readonly spoolThresholdBytes?: number;
  readonly spoolThresholdLines?: number;
  readonly configHome?: string;
  readonly sessionId?: string;
}

export function createBashOutputCollector(
  options: BashOutputCollectorOptions = {},
): BashOutputCollector {
  return {
    chunks: [],
    memoryBytes: 0,
    totalBytes: 0,
    totalLines: 0,
    spoolThresholdBytes:
      options.spoolThresholdBytes ?? BASH_CAPTURE_SPOOL_THRESHOLD_BYTES,
    spoolThresholdLines: options.spoolThresholdLines ?? Number.MAX_SAFE_INTEGER,
    configHome: options.configHome,
    sessionId: options.sessionId,
    spoolDisabled: false,
    preserveSpoolOnDispose: false,
    closed: false,
    detectWindowsGbkFallback: process.platform === 'win32',
    detectedInvalidUtf8: false,
  };
}

function createSpoolPath(configHome?: string, sessionId?: string): string {
  const suffix = Math.random().toString(36).slice(2, 10);
  const outputDir = resolveBashCaptureDir(configHome, sessionId);
  mkdirSync(outputDir, { recursive: true });
  return join(outputDir, `kodax-bash-${process.pid}-${Date.now()}-${suffix}.txt`);
}

function writeBuffer(fd: number, buffer: Buffer): number {
  let offset = 0;
  try {
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written === 0) break;
      offset += written;
    }
  } catch {
    // The unwritten suffix remains in memory, so a spool failure never drops output.
  }
  return offset;
}

function probeUtf8Chunk(collector: BashOutputCollector, chunk: Buffer): void {
  if (!collector.detectWindowsGbkFallback || collector.detectedInvalidUtf8 || chunk.length === 0) {
    return;
  }
  const decoder = collector.utf8Probe ?? (collector.utf8Probe = new StringDecoder('utf8'));
  for (let offset = 0; offset < chunk.length; offset += STREAM_TRANSCODE_CHUNK_BYTES) {
    const slice = chunk.subarray(offset, Math.min(offset + STREAM_TRANSCODE_CHUNK_BYTES, chunk.length));
    if (decoder.write(slice).includes('\uFFFD')) {
      collector.detectedInvalidUtf8 = true;
      collector.utf8Probe = undefined;
      return;
    }
  }
}

function finalizeUtf8Probe(collector: BashOutputCollector): boolean {
  if (!collector.detectWindowsGbkFallback) {
    return false;
  }
  if (!collector.detectedInvalidUtf8 && collector.utf8Probe) {
    if (collector.utf8Probe.end().includes('\uFFFD')) {
      collector.detectedInvalidUtf8 = true;
    }
    collector.utf8Probe = undefined;
  }
  return collector.detectedInvalidUtf8;
}

function writeAllSync(fd: number, buffer: Buffer): boolean {
  return writeBuffer(fd, buffer) === buffer.length;
}

function copyFileSyncBounded(srcPath: string, dstPath: string): boolean {
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    srcFd = openSync(srcPath, 'r');
    dstFd = openSync(dstPath, 'w', 0o600);
    const chunk = Buffer.allocUnsafe(STREAM_TRANSCODE_CHUNK_BYTES);
    while (true) {
      const bytesRead = readSync(srcFd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      if (!writeAllSync(dstFd, chunk.subarray(0, bytesRead))) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (srcFd !== undefined) {
      try { closeSync(srcFd); } catch { /* Best-effort cleanup. */ }
    }
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* Best-effort cleanup. */ }
    }
  }
}

function transcodeSpoolGbkToUtf8AndSeal(spoolPath: string): boolean {
  const suffix = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${spoolPath}.${suffix}.utf8.tmp`;
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  let tmpCreated = false;
  try {
    srcFd = openSync(spoolPath, 'r');
    dstFd = openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;

    const decoder = iconv.getDecoder('gbk');
    const readBuf = Buffer.allocUnsafe(STREAM_TRANSCODE_CHUNK_BYTES);
    while (true) {
      const bytesRead = readSync(srcFd, readBuf, 0, readBuf.length, null);
      if (bytesRead === 0) break;
      const decoded = decoder.write(readBuf.subarray(0, bytesRead));
      if (decoded.length > 0 && !writeAllSync(dstFd, Buffer.from(decoded, 'utf-8'))) {
        return false;
      }
    }
    const trailing = decoder.end();
    if (trailing && trailing.length > 0 && !writeAllSync(dstFd, Buffer.from(trailing, 'utf-8'))) {
      return false;
    }
    if (!writeAllSync(dstFd, BASH_CAPTURE_COMPLETE_SEAL_BYTES)) {
      return false;
    }

    closeSync(srcFd);
    srcFd = undefined;
    closeSync(dstFd);
    dstFd = undefined;

    try {
      renameSync(tmpPath, spoolPath);
      tmpCreated = false;
      return true;
    } catch {
      // On Windows, a concurrent reader polling spoolPath can cause renameSync
      // to fail transiently. Fall back to bounded overwrite-in-place.
      return copyFileSyncBounded(tmpPath, spoolPath);
    }
  } catch {
    return false;
  } finally {
    if (srcFd !== undefined) {
      try { closeSync(srcFd); } catch { /* Best-effort cleanup. */ }
    }
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* Best-effort cleanup. */ }
    }
    if (tmpCreated) {
      try { unlinkSync(tmpPath); } catch { /* Best-effort cleanup. */ }
    }
  }
}

function closeSpool(collector: BashOutputCollector): void {
  if (collector.spoolFd === undefined) return;
  try {
    closeSync(collector.spoolFd);
  } catch {
    // Best-effort cleanup after all successfully written bytes are already on disk.
  }
  collector.spoolFd = undefined;
}

function tryStartSpool(collector: BashOutputCollector): void {
  let spoolPath: string | undefined;
  let fd: number | undefined;
  try {
    spoolPath = createSpoolPath(collector.configHome, collector.sessionId);
    fd = openSync(spoolPath, 'wx', 0o600);
    for (const chunk of collector.chunks) {
      if (writeBuffer(fd, chunk) !== chunk.length) {
        throw new Error('Could not write complete Bash output chunk to spool');
      }
    }
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort cleanup of an unusable spool.
      }
    }
    try {
      if (spoolPath) unlinkSync(spoolPath);
    } catch {
      // The file may not have been created; memory capture remains complete.
    }
    collector.spoolDisabled = true;
    return;
  }

  collector.spoolPath = spoolPath;
  collector.spoolFd = fd;
  collector.chunks = [];
  collector.memoryBytes = 0;
}

export function appendBashOutputChunk(collector: BashOutputCollector, chunk: Buffer): void {
  if (collector.closed) return;
  const copy = Buffer.from(chunk);
  if (copy.length > 0 && collector.totalBytes === 0) collector.totalLines = 1;
  collector.totalBytes += copy.length;
  for (let index = 0; index < copy.length; index += 1) {
    if (copy[index] === 10) collector.totalLines += 1;
  }
  probeUtf8Chunk(collector, copy);

  if (collector.spoolFd !== undefined) {
    const written = writeBuffer(collector.spoolFd, copy);
    if (written === copy.length) return;
    closeSpool(collector);
    collector.spoolDisabled = true;
    const suffix = copy.subarray(written);
    collector.chunks.push(suffix);
    collector.memoryBytes += suffix.length;
    return;
  }

  collector.chunks.push(copy);
  collector.memoryBytes += copy.length;
  if (
    !collector.spoolDisabled
    && (
      collector.memoryBytes > collector.spoolThresholdBytes
      || collector.totalLines > collector.spoolThresholdLines
    )
  ) {
    tryStartSpool(collector);
  }
}

/** Promote a live collector to a durable artifact without ending capture. */
export function startBashOutputRecovery(collector: BashOutputCollector): string {
  if (collector.closed) {
    throw new Error('Cannot recover a closed Bash output collector');
  }
  if (collector.spoolFd !== undefined && collector.spoolPath) {
    collector.preserveSpoolOnDispose = true;
    return collector.spoolPath;
  }

  const existingPath = collector.spoolPath;
  const spoolPath = existingPath ?? createSpoolPath(collector.configHome, collector.sessionId);
  const fd = openSync(spoolPath, existingPath ? 'a' : 'wx', 0o600);
  try {
    for (const chunk of collector.chunks) {
      if (writeBuffer(fd, chunk) !== chunk.length) {
        throw new Error('Could not persist complete Bash recovery output');
      }
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Preserve the primary persistence failure below.
    }
    if (!existingPath) {
      try {
        unlinkSync(spoolPath);
      } catch {
        // The incomplete artifact is not returned to the caller.
      }
    }
    throw error;
  }

  collector.spoolPath = spoolPath;
  collector.spoolFd = fd;
  collector.spoolDisabled = false;
  collector.preserveSpoolOnDispose = true;
  collector.chunks = [];
  collector.memoryBytes = 0;
  return spoolPath;
}

/** Seal a recovery artifact only after the child `close` event drains stdio. */
export function finishBashOutputRecovery(collector: BashOutputCollector): boolean {
  let complete = false;
  try {
    startBashOutputRecovery(collector);
    const shouldTranscodeGbk = finalizeUtf8Probe(collector);
    if (shouldTranscodeGbk && collector.spoolPath) {
      closeSpool(collector);
      complete = transcodeSpoolGbkToUtf8AndSeal(collector.spoolPath);
    } else {
      complete = collector.spoolFd !== undefined
        && writeBuffer(collector.spoolFd, BASH_CAPTURE_COMPLETE_SEAL_BYTES)
          === BASH_CAPTURE_COMPLETE_SEAL_BYTES.length;
    }
  } catch {
    complete = false;
  }
  collector.closed = true;
  closeSpool(collector);
  collector.chunks = [];
  collector.memoryBytes = 0;
  collector.utf8Probe = undefined;
  return complete;
}

function removeSpoolFile(collector: BashOutputCollector): void {
  if (!collector.spoolPath) return;
  try {
    unlinkSync(collector.spoolPath);
  } catch {
    // Best-effort temporary-file cleanup; captured bytes have already been read.
  }
  collector.spoolPath = undefined;
}

export function finishBashOutputCollector(collector: BashOutputCollector): Buffer {
  if (collector.finalBuffer) return collector.finalBuffer;
  collector.closed = true;
  closeSpool(collector);
  collector.utf8Probe = undefined;

  let spooled = Buffer.alloc(0);
  if (collector.spoolPath) {
    try {
      spooled = readFileSync(collector.spoolPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const suffix = Buffer.concat(collector.chunks);
      const notice = Buffer.from(
        `[${BASH_CAPTURE_INCOMPLETE_MARKER}] Bash output spool could not be read.\n`
        + `Spool recovery path (if still present): ${collector.spoolPath}\n`
        + `Read error: ${message}\n`
        + (suffix.length > 0 ? 'In-memory suffix follows:\n' : ''),
        'utf-8',
      );
      collector.preserveSpoolOnDispose = true;
      collector.chunks = [];
      collector.memoryBytes = 0;
      collector.finalBuffer = Buffer.concat([notice, suffix]);
      return collector.finalBuffer;
    }
  }
  const finalBuffer = collector.chunks.length === 0
    ? spooled
    : Buffer.concat([spooled, ...collector.chunks]);
  removeSpoolFile(collector);
  collector.chunks = [];
  collector.memoryBytes = 0;
  collector.finalBuffer = finalBuffer;
  return finalBuffer;
}

export function disposeBashOutputCollector(collector: BashOutputCollector): void {
  collector.closed = true;
  closeSpool(collector);
  if (collector.preserveSpoolOnDispose) {
    collector.spoolPath = undefined;
  } else {
    removeSpoolFile(collector);
  }
  collector.chunks = [];
  collector.memoryBytes = 0;
  collector.finalBuffer = undefined;
  collector.utf8Probe = undefined;
}
