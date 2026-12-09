import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import type { KodaXMessage, KodaXToolResultVideoItem, KodaXVideoBlock } from '../types.js';

export type KodaXVideoItem = KodaXVideoBlock | KodaXToolResultVideoItem;

export const DEFAULT_MAX_VIDEO_BYTES = 20 * 1024 * 1024;
export const MAX_ALLOWED_VIDEO_BYTES = 2_147_483_647;
const HEADER_READ_BYTES = 4096;
const MIN_VIDEO_TOKENS = 1500;
const VIDEO_BYTES_PER_TOKEN = 375;
const UNKNOWN_VIDEO_TOKENS = 4000;

/** Shared validation for catalog JSON and custom provider `maxVideoBytes`. */
export function validateMaxVideoBytes(
  value: unknown,
  contextLabel: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number'
    || !Number.isInteger(value)
    || value <= 0
    || value > MAX_ALLOWED_VIDEO_BYTES
  ) {
    throw new Error(
      `${contextLabel} must be a positive integer no greater than ${MAX_ALLOWED_VIDEO_BYTES}.`,
    );
  }
  return value;
}

export const UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER =
  '[Video content omitted: the selected model does not support native video input. Use artifact_open and artifact_capture to inspect frames instead.]';
export const MISSING_VIDEO_PLACEHOLDER =
  '[Historical video unavailable: the local video file is missing.]';
export const INVALID_VIDEO_PLACEHOLDER =
  '[Video unavailable: the attachment is not a valid supported video container.]';

export function OVERSIZED_VIDEO_PLACEHOLDER(
  sizeBytes: number,
  maxBytes: number,
  filePath?: string,
): string {
  const name = filePath ? ` (${path.basename(filePath)})` : '';
  const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(1);
  const limitMiB = (maxBytes / (1024 * 1024)).toFixed(1);
  return `[Video content omitted${name}: file size ${sizeMiB} MiB exceeds the ${limitMiB} MiB inline limit. Use artifact_open and artifact_capture to sample frames instead.]`;
}

export type PreparedVideoData = {
  readonly data: string;
  readonly mediaType: string;
  readonly rawBytes: number;
  readonly sha256: string;
};

export type PreparedVideo = PreparedVideoData | { readonly placeholder: string };

export type PreparedVideoDiagnostic =
  | { readonly dataHash: string; readonly mediaType: string; readonly rawBytes: number }
  | { readonly placeholder: string };

type VideoPreparationResult = { readonly video: PreparedVideo } | { readonly error: unknown };

interface PreparedVideoEntry {
  readonly path: string;
  readonly mediaType: string | undefined;
  readonly maxVideoBytes: number;
  readonly value: Promise<VideoPreparationResult>;
  result?: VideoPreparationResult;
}

const preparedVideoHistory = new AsyncLocalStorage<{
  readonly videos: WeakMap<KodaXVideoItem, PreparedVideoEntry>;
  readonly signal?: AbortSignal;
}>();

/**
 * `target\0sha256` of video payloads a provider/model has answered successfully, across runs of this
 * process. Bounded and in memory only: losing it costs at most one rejected request.
 */
const acceptedVideos = new Set<string>();
const ACCEPTED_VIDEOS_LIMIT = 4096;

/** Per-block stat fallback cache so repeated token/budget checks do not hammer disk. */
const videoStatSizeCache = new WeakMap<KodaXVideoItem, { readonly path: string; readonly size: number | undefined }>();

const ASF_HEADER_GUID: readonly number[] = [
  0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
  0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
];

const ISO_IMAGE_BRANDS = new Set([
  'avif', 'avis', 'mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx',
  'heim', 'heis', 'hevm', 'hevs', 'jpeg', 'jp2 ',
]);

const ISO_AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'mp4a']);

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, Math.min(end, bytes.length)));
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
}

/**
 * Sniff a supported video container MIME type strictly from leading magic bytes.
 * Never sniffs MPEG-TS (`0x47`) so `.ts`/`.mts`/`.cts` TypeScript files cannot be misclassified.
 */
export function detectVideoMediaType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;

  // ISO-BMFF container (`ftyp` box at offset 4..8): mp4 / mov / 3gp, excluding image & audio brands.
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (ISO_IMAGE_BRANDS.has(brand) || ISO_AUDIO_BRANDS.has(brand)) return undefined;
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    return 'video/mp4';
  }

  // EBML container: DocType element 0x42 0x82 distinguishes WebM vs Matroska.
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const header = ascii(bytes, 4, Math.min(bytes.length, 128));
    if (header.includes('\x42\x82\x88matroska')) return 'video/x-matroska';
    if (header.includes('\x42\x82\x84webm')) return 'video/webm';
    return undefined;
  }

  // RIFF AVI (`RIFF....AVI `) — excludes WEBP / WAVE.
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'AVI ') {
    return 'video/x-msvideo';
  }

  // FLV (`FLV\x01`, minimum 9-byte header).
  if (bytes.length >= 9 && startsWith(bytes, [0x46, 0x4c, 0x56, 0x01])) {
    return 'video/x-flv';
  }

  // MPEG-1/2 Program Stream Pack Header (0x000001BA) or Video Sequence Header (0x000001B3).
  if (
    startsWith(bytes, [0x00, 0x00, 0x01, 0xba])
    || startsWith(bytes, [0x00, 0x00, 0x01, 0xb3])
  ) {
    return 'video/mpeg';
  }

  // ASF / WMV Header Object GUID.
  if (startsWith(bytes, ASF_HEADER_GUID)) {
    return 'video/x-ms-wmv';
  }

  return undefined;
}

/** Each run owns its prepared video snapshots so mid-run file changes stay consistent. */
export function withPreparedVideoHistory<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return preparedVideoHistory.run({ videos: new WeakMap(), signal }, run);
}

/** Estimate video tokens from raw file bytes (1 Mbps ~ 300 tok/s, floor 1500). */
export function estimateVideoTokensForBytes(rawBytes: number): number {
  if (!Number.isFinite(rawBytes) || rawBytes <= 0) return UNKNOWN_VIDEO_TOKENS;
  return Math.max(MIN_VIDEO_TOKENS, Math.ceil(rawBytes / VIDEO_BYTES_PER_TOKEN));
}

/** Collect all video blocks from both top-level message content and tool_result content arrays. */
export function collectVideoBlocks(messages: readonly KodaXMessage[]): KodaXVideoItem[] {
  const blocks: KodaXVideoItem[] = [];
  for (const message of messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if (block.type === 'video') {
        blocks.push(block);
      } else if (block.type === 'tool_result' && typeof block.content !== 'string') {
        for (const item of block.content) {
          if (item.type === 'video') blocks.push(item);
        }
      }
    }
  }
  return blocks;
}

const EXPECTED_VIDEO_STAT_ERROR_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'EINVAL',
  'ENAMETOOLONG',
]);

/**
 * Resolve raw byte size for a video block:
 * 1. Prefer the run-scoped admitted byte length when already prepared in this run.
 * 2. Fall back to a WeakMap-cached synchronous statSync for regular non-empty files.
 * Returns undefined when the file is unavailable or already prepared as a placeholder.
 */
export function estimateVideoBytes(block: KodaXVideoItem): number | undefined {
  const entry = preparedVideoHistory.getStore()?.videos.get(block);
  if (
    entry
    && entry.path === block.path
    && entry.mediaType === block.mediaType
    && entry.result
    && 'video' in entry.result
  ) {
    const video = entry.result.video;
    return 'rawBytes' in video ? video.rawBytes : undefined;
  }

  const cached = videoStatSizeCache.get(block);
  if (cached && cached.path === block.path) return cached.size;

  let size: number | undefined;
  try {
    const fileStat = fs.statSync(block.path);
    size = fileStat.isFile() && fileStat.size > 0 ? fileStat.size : undefined;
  } catch (error) {
    // Expected for missing/inaccessible local paths: token and budget estimators
    // fall back to UNKNOWN_VIDEO_TOKENS without throwing. Unexpected I/O errors
    // are surfaced via console.warn and left uncached so transient failures recover.
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !EXPECTED_VIDEO_STAT_ERROR_CODES.has(code)) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(
        `[kodax] Failed to stat video "${block.path}" for size estimation (${code ?? 'unknown'}): ${detail}`,
      );
      return undefined;
    }
  }
  videoStatSizeCache.set(block, { path: block.path, size });
  return size;
}

/** Uses the admitted byte length or cached file stat when available; otherwise flat conservative fallback. */
export function estimateVideoTokens(block: KodaXVideoItem): number {
  const rawBytes = estimateVideoBytes(block);
  return rawBytes !== undefined
    ? estimateVideoTokensForBytes(rawBytes)
    : UNKNOWN_VIDEO_TOKENS;
}

/** Synchronous diagnostic lookup for prepared video blocks without extra filesystem I/O. */
export function getPreparedVideoDiagnostic(block: KodaXVideoItem): PreparedVideoDiagnostic | undefined {
  const entry = preparedVideoHistory.getStore()?.videos.get(block);
  if (!entry || entry.path !== block.path || entry.mediaType !== block.mediaType) return undefined;
  if (!entry.result || !('video' in entry.result)) return undefined;
  const video = entry.result.video;
  return 'placeholder' in video
    ? video
    : { dataHash: video.sha256, mediaType: video.mediaType, rawBytes: video.rawBytes };
}

function sentVideoHash(block: KodaXVideoItem): string | undefined {
  const diagnostic = getPreparedVideoDiagnostic(block);
  return diagnostic && 'dataHash' in diagnostic ? diagnostic.dataHash : undefined;
}

/** Call after `target` (provider and model) answered a request carrying `messages`. */
export function markPreparedVideosAccepted(messages: readonly KodaXMessage[], target: string): void {
  for (const block of collectVideoBlocks(messages)) {
    const hash = sentVideoHash(block);
    if (hash === undefined) continue;
    const key = `${target}\0${hash}`;
    acceptedVideos.delete(key);
    acceptedVideos.add(key);
    if (acceptedVideos.size > ACCEPTED_VIDEOS_LIMIT) {
      acceptedVideos.delete(acceptedVideos.values().next().value!);
    }
  }
}

/** Videos of `messages` sent in this run whose exact payload `target` has never answered. */
export function unacceptedPreparedVideos(messages: readonly KodaXMessage[], target: string): KodaXVideoItem[] {
  return collectVideoBlocks(messages).filter((block) => {
    const hash = sentVideoHash(block);
    return hash !== undefined && !acceptedVideos.has(`${target}\0${hash}`);
  });
}

/** Non-throwing read-only failure inspection using the admitted payload when available. */
export async function inspectPreparedVideo(
  block: KodaXVideoItem,
): Promise<PreparedVideoDiagnostic> {
  const existing = getPreparedVideoDiagnostic(block);
  if (existing) return existing;
  try {
    const prepared = await prepareVideoBlock(block);
    return 'placeholder' in prepared
      ? prepared
      : { dataHash: prepared.sha256, mediaType: prepared.mediaType, rawBytes: prepared.rawBytes };
  } catch (error) {
    if (preparedVideoHistory.getStore()?.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return { placeholder: `[Video unavailable: inspection failed (${detail}).]` };
  }
}

function waitForVideoPreparation<T>(value: Promise<T>): Promise<T> {
  const signal = preparedVideoHistory.getStore()?.signal;
  if (!signal) return value;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    void value.then(
      (result) => { signal.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

function isCurrentEntry(
  entry: PreparedVideoEntry,
  block: KodaXVideoItem,
  maxVideoBytes: number,
): boolean {
  return entry.path === block.path
    && entry.mediaType === block.mediaType
    && entry.maxVideoBytes === maxVideoBytes;
}

/**
 * Prepare a video block for wire serialization.
 * Inside a run scope (`withPreparedVideoHistory` / `withPreparedImageHistory`), reuses the
 * run-scoped snapshot; unmanaged SDK callers retain fresh-file semantics.
 */
export async function prepareVideoBlock(
  block: KodaXVideoItem,
  maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
): Promise<PreparedVideo> {
  const store = preparedVideoHistory.getStore();
  if (!store) return prepareVideoFile(block.path, block.mediaType, maxVideoBytes);

  store.signal?.throwIfAborted();
  const cached = store.videos.get(block);
  if (cached && isCurrentEntry(cached, block, maxVideoBytes)) {
    const result = await waitForVideoPreparation(cached.value);
    if ('video' in result) return result.video;
    if (store.videos.get(block) === cached) store.videos.delete(block);
    throw result.error;
  }

  // If the same block was already admitted under a different size cap, enforce the new cap
  // directly against the admitted snapshot without re-reading disk.
  if (
    cached
    && cached.path === block.path
    && cached.mediaType === block.mediaType
    && cached.result
    && 'video' in cached.result
    && 'rawBytes' in cached.result.video
  ) {
    const admitted = cached.result.video;
    return admitted.rawBytes <= maxVideoBytes
      ? admitted
      : { placeholder: OVERSIZED_VIDEO_PLACEHOLDER(admitted.rawBytes, maxVideoBytes, block.path) };
  }

  const entry: PreparedVideoEntry = {
    path: block.path,
    mediaType: block.mediaType,
    maxVideoBytes,
    value: prepareVideoFile(block.path, block.mediaType, maxVideoBytes).then(
      (video) => (entry.result = { video }),
      (error) => (entry.result = { error }),
    ),
  };
  store.videos.set(block, entry);

  const result = await waitForVideoPreparation(entry.value);
  if ('video' in result) return result.video;
  if (store.videos.get(block) === entry) store.videos.delete(block);
  throw result.error;
}

/**
 * Strictly stat-first, 4 KiB header magic-byte sniff second, full read last.
 * Never allocates or reads full contents for missing, empty, non-file, oversized, or invalid files.
 */
export async function prepareVideoFile(
  filePath: string,
  _mediaType?: string,
  maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
): Promise<PreparedVideo> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { placeholder: MISSING_VIDEO_PLACEHOLDER };
    }
    throw error;
  }

  if (!fileStat.isFile() || fileStat.size <= 0) {
    return { placeholder: INVALID_VIDEO_PLACEHOLDER };
  }
  if (fileStat.size > maxVideoBytes) {
    return { placeholder: OVERSIZED_VIDEO_PLACEHOLDER(fileStat.size, maxVideoBytes, filePath) };
  }

  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { placeholder: MISSING_VIDEO_PLACEHOLDER };
    }
    throw error;
  }

  try {
    const headerLen = Math.min(fileStat.size, HEADER_READ_BYTES);
    const headerBuf = Buffer.alloc(headerLen);
    const { bytesRead: headerRead } = await handle.read(headerBuf, 0, headerLen, 0);
    if (headerRead <= 0) {
      return { placeholder: INVALID_VIDEO_PLACEHOLDER };
    }

    const detected = detectVideoMediaType(headerBuf.subarray(0, headerRead));
    if (!detected) {
      return { placeholder: INVALID_VIDEO_PLACEHOLDER };
    }

    let bytes: Buffer;
    if (fileStat.size <= headerRead) {
      bytes = headerBuf.subarray(0, headerRead);
    } else {
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.size <= 0) {
        return { placeholder: INVALID_VIDEO_PLACEHOLDER };
      }
      if (fdStat.size > maxVideoBytes) {
        return { placeholder: OVERSIZED_VIDEO_PLACEHOLDER(fdStat.size, maxVideoBytes, filePath) };
      }
      const full = Buffer.alloc(fdStat.size);
      const copyLen = Math.min(headerRead, fdStat.size);
      headerBuf.copy(full, 0, 0, copyLen);
      let offset = copyLen;
      while (offset < fdStat.size) {
        const { bytesRead } = await handle.read(full, offset, fdStat.size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      bytes = offset === full.length ? full : full.subarray(0, offset);
    }

    return {
      data: bytes.toString('base64'),
      mediaType: detected,
      rawBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await handle.close();
  }
}
