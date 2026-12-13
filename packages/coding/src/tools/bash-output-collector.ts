import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, copyFile, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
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
  // Decode in bounded chunks. Sealed captures are already UTF-8, even when
  // a replacement character survived the original transcode.
  let content = '';
  for await (const chunk of createReadStream(artifactPath, { encoding: 'utf8' })) content += chunk;
  const seal = BASH_CAPTURE_COMPLETE_SEAL_BYTES.toString('utf8');
  const complete = content.endsWith(seal);
  if (complete) content = content.slice(0, -seal.length);
  else if (process.platform === 'win32' && content.includes('\uFFFD')) {
    content = '';
    await pipeline(createReadStream(artifactPath), iconv.decodeStream('gbk'), async stream => {
      for await (const chunk of stream) content += chunk;
    });
  }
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
  spoolFd?: FileHandle;
  pending?: Promise<void>;
  spoolFailure?: unknown;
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
  return join(outputDir, `kodax-bash-${process.pid}-${Date.now()}-${suffix}.txt`);
}

function probeUtf8Chunk(collector: BashOutputCollector, chunk: Buffer, source?: Readable): void {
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

async function transcodeSpoolGbkToUtf8AndSeal(file: string): Promise<void> {
  const temporary = file + '.' + randomUUID() + '.utf8';
  try {
    await pipeline(createReadStream(file, { highWaterMark: STREAM_TRANSCODE_CHUNK_BYTES }),
      iconv.decodeStream('gbk'), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const handle = await open(temporary, 'a');
    try { await handle.writeFile(BASH_CAPTURE_COMPLETE_SEAL_BYTES); }
    finally { await handle.close(); }
    try { await rename(temporary, file); }
    catch (error) {
      if (process.platform !== 'win32') throw error;
      await copyFile(temporary, file);
    }
  } finally { await rm(temporary, { force: true }); }
}

// Keep one writer per stream. Retain the exact unwritten suffix on failure.
function drain(collector: BashOutputCollector): Promise<void> {
  if (collector.pending) return collector.pending;
  collector.pending = Promise.resolve().then(async () => {
    try {
      if (!collector.spoolFd) {
        const file = createSpoolPath(collector.configHome, collector.sessionId);
        await mkdir(dirname(file), { recursive: true });
        collector.spoolFd = await open(file, 'wx', 0o600);
        collector.spoolPath = file;
      }
      while (collector.chunks.length) {
        const chunk = collector.chunks[0]!;
        if (!chunk.length) { collector.chunks.shift(); continue; }
        const { bytesWritten } = await collector.spoolFd.write(chunk);
        if (!bytesWritten) throw new Error('Bash capture write made no progress');
        if (bytesWritten === chunk.length) collector.chunks.shift();
        else collector.chunks[0] = chunk.subarray(bytesWritten);
        collector.memoryBytes -= bytesWritten;
      }
    } catch (error) {
      collector.spoolDisabled = true;
      collector.spoolFailure = error;
    } finally { collector.pending = undefined; }
  });
  return collector.pending;
}

async function closeSpool(collector: BashOutputCollector): Promise<void> {
  await collector.pending;
  const handle = collector.spoolFd;
  collector.spoolFd = undefined;
  await handle?.close();
}

export function appendBashOutputChunk(collector: BashOutputCollector, chunk: Buffer, source?: Readable): void {
  if (collector.closed) return;
  const copy = Buffer.from(chunk);
  if (copy.length > 0 && collector.totalBytes === 0) collector.totalLines = 1;
  collector.totalBytes += copy.length;
  for (let index = 0; index < copy.length; index += 1) {
    if (copy[index] === 10) collector.totalLines += 1;
  }
  probeUtf8Chunk(collector, copy);

  collector.chunks.push(copy);
  collector.memoryBytes += copy.length;
  if (!collector.spoolDisabled && (collector.spoolFd || collector.pending
    || collector.memoryBytes > collector.spoolThresholdBytes || collector.totalLines > collector.spoolThresholdLines)) {
    const pending = drain(collector);
    if (source && collector.memoryBytes >= BASH_CAPTURE_SPOOL_THRESHOLD_BYTES) {
      source.pause();
      void pending.then(() => source.resume());
    }
  }
}

export async function startBashOutputRecovery(collector: BashOutputCollector): Promise<string> {
  if (collector.closed) throw new Error('Cannot recover a closed Bash output collector');
  await drain(collector);
  if (collector.spoolFailure || !collector.spoolPath) throw collector.spoolFailure ?? new Error('No Bash capture file');
  collector.preserveSpoolOnDispose = true;
  return collector.spoolPath;
}

export async function finishBashOutputRecovery(collector: BashOutputCollector): Promise<boolean> {
  try {
    const file = await startBashOutputRecovery(collector);
    collector.closed = true;
    if (finalizeUtf8Probe(collector)) {
      await closeSpool(collector);
      await transcodeSpoolGbkToUtf8AndSeal(file);
    } else {
      await collector.spoolFd!.writeFile(BASH_CAPTURE_COMPLETE_SEAL_BYTES);
      await closeSpool(collector);
    }
    return true;
  } catch (error) {
    collector.spoolFailure = error;
    collector.closed = true;
    await closeSpool(collector);
    return false;
  }
}

async function removeSpoolFile(collector: BashOutputCollector): Promise<void> {
  if (collector.spoolPath) await rm(collector.spoolPath, { force: true });
  collector.spoolPath = undefined;
}

export async function finishBashOutputCollector(collector: BashOutputCollector): Promise<Buffer> {
  if (collector.finalBuffer) return collector.finalBuffer;
  collector.closed = true;
  await closeSpool(collector);
  collector.utf8Probe = undefined;

  let spooled = Buffer.alloc(0);
  if (collector.spoolPath) {
    try {
      spooled = await readFile(collector.spoolPath);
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
  await removeSpoolFile(collector);
  collector.chunks = [];
  collector.memoryBytes = 0;
  collector.finalBuffer = finalBuffer;
  return finalBuffer;
}

export async function disposeBashOutputCollector(collector: BashOutputCollector): Promise<void> {
  collector.closed = true;
  await closeSpool(collector);
  if (collector.preserveSpoolOnDispose) {
    collector.spoolPath = undefined;
  } else {
    await removeSpoolFile(collector);
  }
  collector.chunks = [];
  collector.memoryBytes = 0;
  collector.finalBuffer = undefined;
  collector.utf8Probe = undefined;
}
