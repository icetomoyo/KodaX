/**
 * Where a Host keeps the blobs clients upload. Each Session's durable upload
 * blobs live in `blobs/` inside its visual media directory (24h unused TTL);
 * run-scoped ephemeral blobs (`blob.begin({ ephemeral: true })`, `kodax/2`
 * revision 12) live in an isolated `ephemeral/` sibling directory with a
 * distinct `be_<sha256>` ID prefix, a short bounded TTL (15 min) for abandoned
 * or unsubmitted uploads, and immediate cleanup once no live Run or queued
 * input references them.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';

import { HOST_TOOL_IMAGE_TYPES, HostProtocolError, MAX_HOST_TOOL_IMAGE_BYTES } from '../host-protocol/codec.js';

export interface HostBlobLimits {
  readonly blobChunkBytes: number;
  readonly maxBlobBytes: number;
  readonly blobQuotaBytes: number;
}

/** 512 KiB chunks, as v1 reads attachments; a chunk in base64 stays well inside the frame limit. */
export const HOST_BLOB_LIMITS: HostBlobLimits = {
  blobChunkBytes: 512 * 1024,
  maxBlobBytes: 32 * 1024 * 1024,
  blobQuotaBytes: 1024 * 1024 * 1024,
};

/** An upload nobody wrote to, or a blob nobody used, for this long was given up on. */
export const UNUSED_BLOB_MS = 24 * 60 * 60 * 1000;
/** Bounded TTL for abandoned, unsubmitted, or rejected ephemeral blobs without requiring a Host restart. */
export const UNUSED_EPHEMERAL_BLOB_MS = 15 * 60 * 1000;
const EPHEMERAL_SWEEP_THROTTLE_MS = 60 * 1000;
const DURABLE_BLOB_ID = /^b_([a-f0-9]{64})$/;
const EPHEMERAL_BLOB_ID = /^be_([a-f0-9]{64})$/;
const BLOB_FILE = /^([a-f0-9]{64})(?:\.part)?$/;

export function isEphemeralBlobId(blobId: string): boolean {
  return EPHEMERAL_BLOB_ID.test(blobId);
}

export function extractEphemeralBlobSha256(blobId: string): string | undefined {
  return EPHEMERAL_BLOB_ID.exec(blobId)?.[1];
}

export function ephemeralBlobIdForSha256(sha256: string): string {
  return `be_${sha256}`;
}

export interface HostBlobRef {
  readonly blobId: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface HostBlobSweepOptions {
  /** Returns true when a live Run or queued input still references this ephemeral blob. */
  readonly isEphemeralReferenced?: (sessionId: string, blobId: string) => boolean;
}

export interface HostBlobStore {
  readonly limits: HostBlobLimits;
  begin(
    sessionId: string,
    blob: Omit<HostBlobRef, 'blobId'> & { readonly ephemeral?: boolean },
  ): Promise<{ blobId: string; received: number }>;
  write(sessionId: string, blobId: string, offset: number, data: Buffer): Promise<{ received: number }>;
  commit(sessionId: string, blobId: string): Promise<HostBlobRef>;
  read(sessionId: string, blobId: string, offset: number): Promise<{ data: Buffer; ref: HostBlobRef }>;
  /** Where a committed blob is, for handing it to a Run. */
  file(sessionId: string, blobId: string): Promise<{
    path: string; mediaType: string; byteLength: number; sha256: string; ephemeral: boolean;
  }>;
  /** Removes one ephemeral blob (and any partial upload metadata) immediately. Answers true if removed. */
  removeEphemeral(sessionId: string, blobId: string): Promise<boolean>;
  /** Removes every ephemeral blob across all Sessions (Host startup recovery & clean shutdown). */
  purgeAllEphemeral(signal?: AbortSignal): Promise<number>;
  /** Removes expired unreferenced ephemeral blobs only (safe to run while Host is busy). */
  sweepEphemeral(signal?: AbortSignal, options?: HostBlobSweepOptions): Promise<number>;
  /** Removes uploads nobody finished and unused blobs past their TTL. Answers how many. */
  sweep(signal?: AbortSignal, options?: HostBlobSweepOptions): Promise<number>;
}

interface Declared {
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sessionId?: string;
}

export function createHostBlobStore(options: {
  sessionsDir: string;
  limits?: HostBlobLimits;
  isEphemeralReferenced?: (sessionId: string, blobId: string) => boolean;
  unusedEphemeralBlobMs?: number;
}): HostBlobStore {
  const limits = options.limits ?? HOST_BLOB_LIMITS;
  const unusedEphemeralMs = options.unusedEphemeralBlobMs ?? UNUSED_EPHEMERAL_BLOB_MS;
  const mediaRoot = path.join(options.sessionsDir, '.media');
  // Writes to one blob of one Session go one at a time.
  const queues = new Map<string, Promise<unknown>>();
  let lastOpportunisticEphemeralSweepAt = 0;

  const locate = (sessionId: string, sha256: string, ephemeral: boolean) => {
    const directory = path.join(
      sessionVisualMediaDirectory(options.sessionsDir, sessionId),
      ephemeral ? 'ephemeral' : 'blobs',
    );
    const base = path.join(directory, sha256);
    return { directory, file: base, part: `${base}.part`, meta: `${base}.json` };
  };

  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return run;
  };

  /** A committed blob, which counts as used now. */
  const committed = async (sessionId: string, blobId: string): Promise<HostBlobRef & { path: string; ephemeral: boolean }> => {
    const { sha256, ephemeral } = parseBlobId(blobId);
    const where = locate(sessionId, sha256, ephemeral);
    if (!await touch(where.file)) throw blobNotFound();
    const [size, declared] = await Promise.all([sizeOf(where.file), readDeclared(where.meta)]);
    if (size === undefined || declared === undefined) throw blobNotFound();
    return { blobId, mediaType: declared.mediaType, byteLength: size, sha256, path: where.file, ephemeral };
  };

  const sweepDirectory = async (
    subdir: 'blobs' | 'ephemeral',
    before: number,
    signal?: AbortSignal,
    isReferenced?: (sessionId: string, blobId: string) => boolean,
  ): Promise<number> => {
    let removed = 0;
    const operation = subdir === 'ephemeral' ? 'sweep_ephemeral' : 'sweep_blobs';
    for (const { directory } of await sessionSubdirectories(mediaRoot, subdir)) {
      for (const name of await namesIn(directory)) {
        signal?.throwIfAborted();
        const sha256 = BLOB_FILE.exec(name)?.[1];
        if (sha256 === undefined) continue;
        const base = path.join(directory, sha256);
        try {
          if (subdir === 'ephemeral' && isReferenced !== undefined) {
            const declared = await readDeclared(`${base}.json`);
            if (declared?.sessionId !== undefined
              && isReferenced(declared.sessionId, ephemeralBlobIdForSha256(sha256)) === true) {
              continue;
            }
          }
          // In the blob's queue, so a write, commit or use that is under way finishes first.
          if (await serial(base, () => removeUnusedSince(path.join(directory, name), `${base}.json`, before))) removed += 1;
        } catch (error: unknown) {
          if (signal?.aborted) throw error;
          emitKodaXDiagnostic({
            source: 'runtime.ephemeral-blobs',
            level: 'warn',
            message: 'Failed to sweep an expired blob; continuing with remaining files.',
            detail: sanitizedFsErrorDetail(operation, error),
          });
        }
      }
    }
    return removed;
  };

  const maybeOpportunisticEphemeralSweep = (): void => {
    const now = Date.now();
    if (now - lastOpportunisticEphemeralSweepAt < EPHEMERAL_SWEEP_THROTTLE_MS) return;
    lastOpportunisticEphemeralSweepAt = now;
    void sweepDirectory('ephemeral', now - unusedEphemeralMs, undefined, options.isEphemeralReferenced)
      .catch((error: unknown) => {
        emitKodaXDiagnostic({
          source: 'runtime.ephemeral-blobs',
          level: 'warn',
          message: 'Opportunistic ephemeral blob sweep failed; will retry on next sweep.',
          detail: sanitizedFsErrorDetail('opportunistic_sweep_ephemeral', error),
        });
      });
  };

  return {
    limits,
    async begin(sessionId, blob) {
      const ephemeral = blob.ephemeral === true;
      if (ephemeral) {
        if (!HOST_TOOL_IMAGE_TYPES.some((type) => type === blob.mediaType)) {
          throw new HostProtocolError(
            'invalid_params',
            `Ephemeral blobs support ${HOST_TOOL_IMAGE_TYPES.join(', ')} images only.`,
            { reason: 'attachment_not_image' },
          );
        }
        if (blob.byteLength > MAX_HOST_TOOL_IMAGE_BYTES) {
          throw new HostProtocolError(
            'limit_exceeded',
            `An ephemeral image blob may hold at most ${MAX_HOST_TOOL_IMAGE_BYTES} bytes.`,
            { reason: 'blob_too_large' },
          );
        }
        maybeOpportunisticEphemeralSweep();
      } else if (blob.byteLength > limits.maxBlobBytes) {
        throw new HostProtocolError('limit_exceeded', `A blob may hold at most ${limits.maxBlobBytes} bytes.`, { reason: 'blob_too_large' });
      }
      const blobId = ephemeral ? ephemeralBlobIdForSha256(blob.sha256) : `b_${blob.sha256}`;
      const where = locate(sessionId, blob.sha256, ephemeral);
      return serial(where.file, async () => {
        const held = await sizeOf(where.file);
        if (held !== undefined) {
          const existingMeta = await readDeclared(where.meta);
          if (existingMeta !== undefined && await touch(where.file)) {
            return { blobId, received: held };
          }
          // Self-heal an orphaned data file whose metadata was lost (e.g. crash or partial cleanup).
          if (held === blob.byteLength && await hashOf(where.file) === blob.sha256) {
            await writeFile(where.meta, JSON.stringify({
              mediaType: blob.mediaType,
              byteLength: blob.byteLength,
              ...(ephemeral ? { sessionId } : {}),
            } satisfies Declared));
            if (await touch(where.file)) return { blobId, received: held };
          }
          await removeBlobFiles([where.file], where.meta);
        }
        const received = await sizeOf(where.part);
        if (received === undefined && await usage(mediaRoot) + blob.byteLength > limits.blobQuotaBytes) {
          throw new HostProtocolError('limit_exceeded', 'The Host has no room for another blob.', { reason: 'blob_quota_exceeded' });
        }
        await mkdir(where.directory, { recursive: true });
        await writeFile(where.meta, JSON.stringify({
          mediaType: blob.mediaType,
          byteLength: blob.byteLength,
          ...(ephemeral ? { sessionId } : {}),
        } satisfies Declared));
        if (received === undefined) await writeFile(where.part, '');
        return { blobId, received: received ?? 0 };
      });
    },

    async write(sessionId, blobId, offset, data) {
      if (data.length > limits.blobChunkBytes) {
        throw new HostProtocolError('limit_exceeded', `A chunk may hold at most ${limits.blobChunkBytes} bytes.`, { reason: 'blob_chunk_too_large' });
      }
      const { sha256, ephemeral } = parseBlobId(blobId);
      const where = locate(sessionId, sha256, ephemeral);
      return serial(where.file, async () => {
        const held = await sizeOf(where.file);
        if (held !== undefined) return { received: held };
        const [received, declared] = await Promise.all([sizeOf(where.part), readDeclared(where.meta)]);
        if (received === undefined || declared === undefined) throw blobNotFound();
        if (offset > received) {
          throw new HostProtocolError('conflict', `The Host has ${received} bytes of this blob; write from there.`, { reason: 'blob_offset_mismatch' });
        }
        const end = offset + data.length;
        if (end > declared.byteLength) {
          throw new HostProtocolError('invalid_params', 'The chunk runs past the length the upload declared.', { reason: 'blob_too_long' });
        }
        // What overlaps bytes the Host has is taken to be them again; the commit checks the hash of all of it.
        if (end > received) await appendFile(where.part, data.subarray(received - offset));
        return { received: Math.max(received, end) };
      });
    },

    async commit(sessionId, blobId) {
      const { sha256, ephemeral } = parseBlobId(blobId);
      const where = locate(sessionId, sha256, ephemeral);
      return serial(where.file, async () => {
        if (await sizeOf(where.file) === undefined) {
          const [received, declared] = await Promise.all([sizeOf(where.part), readDeclared(where.meta)]);
          if (received === undefined || declared === undefined) throw blobNotFound();
          if (received !== declared.byteLength) {
            throw new HostProtocolError('invalid_state', `The Host has ${received} of ${declared.byteLength} bytes.`, { reason: 'blob_incomplete' });
          }
          if (await hashOf(where.part) !== sha256) {
            await removeBlobFiles([where.part], where.meta);
            throw new HostProtocolError('invalid_params', 'The bytes do not match the sha256 the upload began with.', {
              reason: 'blob_hash_mismatch',
            });
          }
          await rename(where.part, where.file);
        }
        const { path: _path, ephemeral: _ephemeral, ...ref } = await committed(sessionId, blobId);
        return ref;
      });
    },

    async read(sessionId, blobId, offset) {
      const { path: file, ephemeral: _ephemeral, ...ref } = await committed(sessionId, blobId);
      if (offset >= ref.byteLength) {
        throw new HostProtocolError('invalid_params', 'The cursor is past the end of the blob.', { reason: 'cursor_out_of_range' });
      }
      const data = Buffer.alloc(Math.min(limits.blobChunkBytes, ref.byteLength - offset));
      const handle = await open(file, 'r');
      try {
        await handle.read(data, 0, data.length, offset);
      } finally {
        await handle.close();
      }
      return { data, ref };
    },

    file: committed,

    async removeEphemeral(sessionId, blobId) {
      const sha256 = extractEphemeralBlobSha256(blobId);
      if (sha256 === undefined) return false;
      const where = locate(sessionId, sha256, true);
      return serial(where.file, async () => {
        const existed = await sizeOf(where.file) !== undefined || await sizeOf(where.part) !== undefined;
        await removeBlobFiles([where.file, where.part], where.meta);
        return existed;
      });
    },

    async purgeAllEphemeral(signal) {
      let removed = 0;
      for (const { directory } of await sessionSubdirectories(mediaRoot, 'ephemeral')) {
        for (const name of await namesIn(directory)) {
          signal?.throwIfAborted();
          const sha256 = BLOB_FILE.exec(name)?.[1];
          if (sha256 === undefined) continue;
          const base = path.join(directory, sha256);
          try {
            await serial(base, async () => {
              await removeBlobFiles([path.join(directory, name)], `${base}.json`);
            });
            removed += 1;
          } catch (error: unknown) {
            if (signal?.aborted) throw error;
            emitKodaXDiagnostic({
              source: 'runtime.ephemeral-blobs',
              level: 'warn',
              message: 'Failed to purge an ephemeral blob; continuing with remaining files.',
              detail: sanitizedFsErrorDetail('purge_ephemeral', error),
            });
          }
        }
        const remaining = new Set(await namesIn(directory));
        for (const name of remaining) {
          signal?.throwIfAborted();
          if (!name.endsWith('.json')) continue;
          const stem = name.slice(0, -5);
          // Preserve metadata whenever its data or .part file survived a failed purge (e.g. EBUSY)
          // so quota accounting and subsequent retry/recovery remain accurate.
          if (remaining.has(stem) || remaining.has(`${stem}.part`)) continue;
          try {
            await rm(path.join(directory, name), { force: true });
          } catch (error: unknown) {
            if (signal?.aborted) throw error;
            emitKodaXDiagnostic({
              source: 'runtime.ephemeral-blobs',
              level: 'warn',
              message: 'Failed to purge stray ephemeral blob metadata; continuing with remaining files.',
              detail: sanitizedFsErrorDetail('purge_ephemeral_meta', error),
            });
          }
        }
      }
      return removed;
    },

    async sweepEphemeral(signal, sweepOptions) {
      const isReferenced = sweepOptions?.isEphemeralReferenced ?? options.isEphemeralReferenced;
      return sweepDirectory('ephemeral', Date.now() - unusedEphemeralMs, signal, isReferenced);
    },

    async sweep(signal, sweepOptions) {
      const now = Date.now();
      const isReferenced = sweepOptions?.isEphemeralReferenced ?? options.isEphemeralReferenced;
      const durableRemoved = await sweepDirectory('blobs', now - UNUSED_BLOB_MS, signal);
      const ephemeralRemoved = await sweepDirectory('ephemeral', now - unusedEphemeralMs, signal, isReferenced);
      return durableRemoved + ephemeralRemoved;
    },
  };
}

function parseBlobId(blobId: string): { readonly sha256: string; readonly ephemeral: boolean } {
  const durable = DURABLE_BLOB_ID.exec(blobId);
  if (durable !== null) return { sha256: durable[1]!, ephemeral: false };
  const ephemeral = EPHEMERAL_BLOB_ID.exec(blobId);
  if (ephemeral !== null) return { sha256: ephemeral[1]!, ephemeral: true };
  throw blobNotFound();
}

function blobNotFound(): HostProtocolError {
  return new HostProtocolError('not_found', 'The Session holds no such blob.', { reason: 'blob_not_found' });
}

async function sizeOf(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readDeclared(file: string): Promise<Declared | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Declared;
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function hashOf(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** The `blobs/` or `ephemeral/` directory of every Session. */
async function sessionSubdirectories(
  mediaRoot: string,
  subdir: 'blobs' | 'ephemeral',
): Promise<Array<{ readonly sessionId: string; readonly directory: string }>> {
  let owners: string[];
  try {
    owners = await readdir(mediaRoot);
  } catch (error: unknown) {
    if (isMissing(error)) return [];
    throw error;
  }
  return owners.map(owner => ({ sessionId: owner, directory: path.join(mediaRoot, owner, subdir) }));
}

async function namesIn(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error: unknown) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Bytes held by every Session: committed blobs as they are, open uploads at the length they declared. */
async function usage(mediaRoot: string): Promise<number> {
  let total = 0;
  const dirs = [
    ...await sessionSubdirectories(mediaRoot, 'blobs'),
    ...await sessionSubdirectories(mediaRoot, 'ephemeral'),
  ];
  for (const { directory } of dirs) {
    for (const name of await namesIn(directory)) {
      if (/^[a-f0-9]{64}$/.test(name)) total += await sizeOf(path.join(directory, name)) ?? 0;
      else if (name.endsWith('.part')) total += (await readDeclared(path.join(directory, `${name.slice(0, -5)}.json`)))?.byteLength ?? 0;
    }
  }
  return total;
}

/** Marks a file as used now. Answers false when it is not there. */
async function touch(file: string): Promise<boolean> {
  const now = new Date();
  try {
    await utimes(file, now, now);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Removes blob data file(s) FIRST and deletes metadata only after data removal succeeds.
 * Prevents Windows EBUSY partial-delete corruption where data survives without metadata.
 */
async function removeBlobFiles(dataFiles: readonly string[], meta: string): Promise<void> {
  for (const file of dataFiles) {
    await rm(file, { force: true });
  }
  await rm(meta, { force: true });
}

/** Removes a blob or an upload, with what was declared for it, when nothing touched it since `before`. */
async function removeUnusedSince(file: string, meta: string, before: number): Promise<boolean> {
  const modified = await stat(file).then(info => info.mtimeMs, (error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (modified === undefined || modified >= before) return false;
  await removeBlobFiles([file], meta);
  return true;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** Extracts safe diagnostic metadata without leaking filesystem paths or blob SHA-256 hashes from error.message. */
function sanitizedFsErrorDetail(operation: string, error: unknown): Record<string, string> {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
  const errorName = error instanceof Error ? error.name : typeof error;
  return {
    operation,
    ...(code !== undefined ? { code } : {}),
    errorName,
  };
}
