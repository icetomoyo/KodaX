import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { type AgentActorSnapshot, emitKodaXDiagnostic, type KodaXExtensionSessionRecord, type KodaXSessionEntry, type KodaXSessionRuntimeInfo, readProcessStartIdentity, reclaimStaleKodaXFileLock } from '@kodax-ai/agent';
import { createSessionSourceRevision, createSessionSourceRevisionState, type SessionSourceRevisionState } from './source-revision.js';
import { isRecord } from './json-guards.js';
import { CoreConfigReadError, CoreConfigWriteConflictError, readCoreConfig, withConfigWriteLock } from '../common/core-config-lock.js';
import {
  MAX_SESSION_LOCATION_HINT_BYTES,
  type PersistedExtensionRecordLine,
  type PersistedLineageEntryLine,
  SESSION_LOCATION_INDEX_DIR,
  SESSION_LOCATION_TOPOLOGY_EPOCH,
  SESSION_LOCATION_TOPOLOGY_LOCK,
  SessionReadError,
  type StableFileIdentity,
  type StableSessionBundleFile,
  type StableSessionBundleSnapshot,
  throwIfSessionReadAborted,
  writerActiveReadError,
} from './storage-types.js';

export type SessionTopologyIdentity = {
  readonly root: StableFileIdentity;
  readonly epoch: string | null;
  readonly writerScope: 'session' | 'global';
  readonly writerIdentity: StableFileIdentity | null;
  readonly activeWriterIdentity: StableFileIdentity | null;
};

interface PersistedStableFileIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface PersistedSessionLocationHint {
  readonly version: 1;
  readonly id: string;
  readonly filePaths: readonly string[];
  readonly topology: {
    readonly root: PersistedStableFileIdentity;
    readonly epoch: string | null;
    readonly writerIdentity: PersistedStableFileIdentity | null;
  };
}

export type SessionLocationTraversalBoundary = {
  readonly topologyBefore?: SessionTopologyIdentity;
  readonly writerTopologyDigestBefore?: string;
  readonly topologyMutationBefore: boolean;
};

type StableBundleRead = {
  readonly file: StableSessionBundleFile;
  readonly identity: StableFileIdentity;
};

export function sessionWriteLockPath(sessionsDir: string, id: string): string {
  const key = createHash('sha256').update(id, 'utf8').digest('hex');
  return path.join(sessionsDir, '.write-locks', `${key}.lock`);
}

export function sessionLocationTopologyLockPath(sessionsDir: string): string {
  return path.join(sessionsDir, SESSION_LOCATION_TOPOLOGY_LOCK);
}

export function sessionLocationHintPath(sessionsDir: string, id: string): string {
  const key = createHash('sha256').update(id, 'utf8').digest('hex');
  return path.join(sessionsDir, SESSION_LOCATION_INDEX_DIR, `${key}.json`);
}

export function sessionWriteQueuePath(sessionsDir: string, id: string): string {
  return `${sessionWriteLockPath(sessionsDir, id)}.queue`;
}

export function sessionGlobalWriteBoundaryPath(sessionsDir: string): string {
  return path.join(sessionsDir, '.write-locks');
}

export interface SessionWriterTopologySnapshot {
  readonly digest: string;
  readonly queueIdentities: ReadonlyMap<string, StableFileIdentity>;
  readonly activeLockNames: ReadonlySet<string>;
}

const WRITER_TOPOLOGY_STAT_CONCURRENCY = 64;

/**
 * Async, event-loop-yielding equivalent of `sessionWriterTopologyDigestSync`.
 * Also retains the per-queue `StableFileIdentity` map and active `.lock` names
 * so `completeSessionLocationTraversalAsync` can build per-session topology
 * witnesses without re-statting thousands of historical empty `.lock.queue`
 * directories synchronously on the main thread.
 */
export async function collectSessionWriterTopologyAsync(
  sessionsDir: string,
): Promise<SessionWriterTopologySnapshot | undefined> {
  const root = sessionGlobalWriteBoundaryPath(sessionsDir);
  let rawEntries: fsSync.Dirent[];
  try {
    rawEntries = await fs.readdir(root, { withFileTypes: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        digest: createHash('sha256').digest('hex'),
        queueIdentities: new Map(),
        activeLockNames: new Set(),
      };
    }
    return undefined;
  }
  const queueNames: string[] = [];
  const activeLockNames = new Set<string>();
  for (const entry of rawEntries) {
    if (entry.isDirectory() && entry.name.endsWith('.lock.queue')) {
      queueNames.push(entry.name);
    } else if (entry.isFile() && entry.name.endsWith('.lock')) {
      activeLockNames.add(entry.name);
    }
  }
  queueNames.sort((left, right) => left.localeCompare(right));
  const queueIdentities = new Map<string, StableFileIdentity>();
  const digest = createHash('sha256');
  try {
    for (let offset = 0; offset < queueNames.length; offset += WRITER_TOPOLOGY_STAT_CONCURRENCY) {
      const slice = queueNames.slice(offset, offset + WRITER_TOPOLOGY_STAT_CONCURRENCY);
      const identities = await Promise.all(
        slice.map(async (name) => ({
          name,
          identity: stableFileIdentity(await fs.stat(path.join(root, name), { bigint: true })),
        })),
      );
      for (const { name, identity } of identities) {
        queueIdentities.set(name, identity);
        digest.update(name);
        digest.update('\0');
        digest.update(identity.dev.toString());
        digest.update('\0');
        digest.update(identity.ino.toString());
        digest.update('\0');
        digest.update(identity.size.toString());
        digest.update('\0');
        digest.update(identity.mtimeNs.toString());
        digest.update('\0');
        digest.update(identity.ctimeNs.toString());
        digest.update('\n');
      }
      if (offset + WRITER_TOPOLOGY_STAT_CONCURRENCY < queueNames.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return {
      digest: digest.digest('hex'),
      queueIdentities,
      activeLockNames,
    };
  } catch {
    return undefined;
  }
}

export function sessionWriterTopologyDigestSync(sessionsDir: string): string | undefined {
  const root = sessionGlobalWriteBoundaryPath(sessionsDir);
  try {
    const digest = createHash('sha256');
    const entries = fsSync.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith('.lock.queue'))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const identity = stableFileIdentity(fsSync.statSync(
        path.join(root, entry.name),
        { bigint: true },
      ));
      digest.update(entry.name);
      digest.update('\0');
      digest.update(identity.dev.toString());
      digest.update('\0');
      digest.update(identity.ino.toString());
      digest.update('\0');
      digest.update(identity.size.toString());
      digest.update('\0');
      digest.update(identity.mtimeNs.toString());
      digest.update('\0');
      digest.update(identity.ctimeNs.toString());
      digest.update('\n');
    }
    return digest.digest('hex');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return createHash('sha256').digest('hex');
    }
    return undefined;
  }
}

export function assertStableSessionReadBoundary(sessionsDir: string, id: string): void {
  const activePath = [
    sessionWriteLockPath(sessionsDir, id),
    sessionLocationTopologyLockPath(sessionsDir),
  ].find((candidate) => fsSync.existsSync(candidate));
  if (activePath !== undefined) {
    throw writerActiveReadError(`Session data changed during the read boundary: ${activePath}`);
  }
  assertSessionMigrationInactive(sessionsDir);
}

export async function prepareStableSessionReadBoundary(
  sessionsDir: string,
  id: string,
): Promise<void> {
  const writerPath = sessionWriteLockPath(sessionsDir, id);
  if (fsSync.existsSync(writerPath)) {
    await reclaimStaleKodaXFileLock(writerPath);
  }
  const topologyPath = sessionLocationTopologyLockPath(sessionsDir);
  if (fsSync.existsSync(topologyPath)) {
    await reclaimStaleKodaXFileLock(topologyPath, { requireKnownOwner: true });
  }
  assertStableSessionReadBoundary(sessionsDir, id);
}

export function assertSessionMigrationInactive(sessionsDir: string): void {
  const lock = path.join(sessionsDir, '.migration-lock');
  const journal = path.join(sessionsDir, '.migration-journal.jsonl');
  if (!fsSync.existsSync(lock) && !fsSync.existsSync(journal)) return;
  const marker = path.join(sessionsDir, '.layout.json');
  const conflict = () => writerActiveReadError(`Session layout migration is active or incomplete: ${sessionsDir}`);
  try {
    // v0.7.97 committed all moves before publishing the v3 marker. Only its
    // journal and lock can still need cleanup; never replay a partial layout.
    if (readCoreConfig(marker).version !== 3) throw conflict();
    withConfigWriteLock(marker, lock, () => {
      if (readCoreConfig(marker).version !== 3) throw conflict();
      fsSync.rmSync(journal, { force: true });
    }, { kind: 'owner-record', readProcessStartIdentity }); // v0.7.97 hashes the entire migration owner.
  } catch (error) {
    if (error instanceof CoreConfigWriteConflictError || error instanceof CoreConfigReadError) throw conflict();
    throw error;
  }
}

type SessionCandidatePresence = 'present' | 'missing' | 'unverifiable';

function inspectSessionCandidate(filePath: string): SessionCandidatePresence {
  try {
    return fsSync.statSync(filePath).isFile() ? 'present' : 'missing';
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'unverifiable';
  }
}

export async function inspectSessionCandidateAsync(filePath: string): Promise<SessionCandidatePresence> {
  try {
    return (await fs.stat(filePath)).isFile() ? 'present' : 'missing';
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'unverifiable';
  }
}

export function inaccessibleSessionCandidate(id: string, filePath: string): SessionReadError {
  return new SessionReadError('data_changed', `Session candidate could not be verified for ${id}: ${path.basename(filePath)}`);
}

async function findStableSessionCandidates(
  sessionsDir: string,
  id: string,
): Promise<string[]> {
  const candidates: string[] = [];
  const flat = path.join(sessionsDir, `${id}.jsonl`);
  const flatPresence = inspectSessionCandidate(flat);
  if (flatPresence === 'present') candidates.push(flat);
  if (flatPresence === 'unverifiable') throw inaccessibleSessionCandidate(id, flat);
  let entries: import('fs').Dirent[] = [];
  try {
    entries = await fs.readdir(sessionsDir, { withFileTypes: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw inaccessibleSessionCandidate(id, sessionsDir);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const projectDir = path.join(sessionsDir, entry.name);
    for (const candidate of [
      path.join(projectDir, `${id}.jsonl`),
      path.join(projectDir, 'archived', `${id}.jsonl`),
    ]) {
      const presence = inspectSessionCandidate(candidate);
      if (presence === 'present') candidates.push(candidate);
      if (presence === 'unverifiable') {
        throw inaccessibleSessionCandidate(id, candidate);
      }
    }
  }
  return candidates.sort();
}

async function readStableBundleFile(
  kind: StableSessionBundleFile['kind'],
  filePath: string,
): Promise<StableBundleRead | null> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const before = await handle.stat({ bigint: true });
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const beforeIdentity = stableFileIdentity(before);
    const afterIdentity = stableFileIdentity(after);
    if (
      !sameStableFileIdentity(beforeIdentity, afterIdentity)
      || BigInt(bytes.length) !== afterIdentity.size
    ) {
      throw new SessionReadError(
        'data_changed',
        `Session file changed while reading: ${path.basename(filePath)}`,
      );
    }
    return {
      file: {
        kind,
        path: filePath,
        bytes,
        modifiedAt: new Date(Number(afterIdentity.mtimeNs / 1_000_000n)).toISOString(),
      },
      identity: afterIdentity,
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionReadError(
        'data_changed',
        `Session file changed while reading: ${path.basename(filePath)}`,
      );
    }
    throw error;
  } finally {
    await handle.close();
  }
}

export function stableFileIdentity(
  snapshot: import('fs').BigIntStats,
): StableFileIdentity {
  return {
    dev: snapshot.dev,
    ino: snapshot.ino,
    size: snapshot.size,
    mtimeNs: snapshot.mtimeNs,
    ctimeNs: snapshot.ctimeNs,
  };
}

export function persistStableFileIdentity(identity: StableFileIdentity): PersistedStableFileIdentity {
  return {
    dev: identity.dev.toString(),
    ino: identity.ino.toString(),
    size: identity.size.toString(),
    mtimeNs: identity.mtimeNs.toString(),
    ctimeNs: identity.ctimeNs.toString(),
  };
}

function parsePersistedStableFileIdentity(value: unknown): StableFileIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
  if (!fields.every((field) => typeof value[field] === 'string' && /^\d+$/.test(value[field]))) {
    return undefined;
  }
  return {
    dev: BigInt(value.dev as string),
    ino: BigInt(value.ino as string),
    size: BigInt(value.size as string),
    mtimeNs: BigInt(value.mtimeNs as string),
    ctimeNs: BigInt(value.ctimeNs as string),
  };
}

export function sameStableFileIdentity(
  left: StableFileIdentity,
  right: StableFileIdentity,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

/**
 * A change inside the same timestamp tick as the observation can leave the
 * identity unchanged, so a just-touched entry is never trusted as a witness.
 */
const RACY_WITNESS_WINDOW_NS = 2_000_000_000n;

/** Past this much appended display history, one rewrite is cheaper than every reader folding it. */
export const UI_HISTORY_APPEND_LIMIT_BYTES = 1024 * 1024;

export function isRacyStableFileIdentity(identity: StableFileIdentity, observedAtMs: number): boolean {
  const horizon = BigInt(observedAtMs) * 1_000_000n - RACY_WITNESS_WINDOW_NS;
  return identity.mtimeNs >= horizon || identity.ctimeNs >= horizon;
}

/** Directory identities that bound which active Session files exist. */
export type SessionInventoryCache = {
  readonly directories: ReadonlyMap<string, StableFileIdentity>;
  readonly ids: readonly string[];
};

/** Persisted Actor metadata is shared read-only, so a cache hit needs no copy. */
export function deepFreezeActorMetadata<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreezeActorMetadata(child);
  }
  return value;
}

/** Actor metadata keyed by the exact main file it was read from. */
export type ActorMetadataCacheEntry = {
  readonly filePath: string;
  readonly identity: StableFileIdentity;
  readonly metadata: SessionActorMetadata;
};

function sameOptionalStableFileIdentity(
  left: StableFileIdentity | null,
  right: StableFileIdentity | null,
): boolean {
  if (left === null || right === null) return left === right;
  return sameStableFileIdentity(left, right);
}

export function sameSessionTopologyIdentity(
  left: SessionTopologyIdentity,
  right: SessionTopologyIdentity,
): boolean {
  return sameStableFileIdentity(left.root, right.root)
    && left.epoch === right.epoch
    && left.writerScope === right.writerScope
    && sameOptionalStableFileIdentity(left.writerIdentity, right.writerIdentity)
    && sameOptionalStableFileIdentity(
      left.activeWriterIdentity,
      right.activeWriterIdentity,
    );
}

export function sameSessionTopologyWithoutActiveWriter(
  left: SessionTopologyIdentity,
  right: SessionTopologyIdentity,
): boolean {
  return sameStableFileIdentity(left.root, right.root)
    && left.epoch === right.epoch
    && left.writerScope === right.writerScope
    && sameOptionalStableFileIdentity(left.writerIdentity, right.writerIdentity);
}

export function sameOptionalSessionTopologyIdentity(
  left: SessionTopologyIdentity | null,
  right: SessionTopologyIdentity | null,
): boolean {
  if (left === null || right === null) return left === right;
  return sameSessionTopologyIdentity(left, right);
}

function resolvePersistedSessionLocationPath(
  sessionsDir: string,
  id: string,
  relativePath: string,
): string | undefined {
  if (path.isAbsolute(relativePath)) return undefined;
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const fileName = `${id}.jsonl`;
  const validShape = (
    segments.length === 1 && segments[0] === fileName
  ) || (
    segments.length === 2
    && !segments[0]!.startsWith('.')
    && segments[1] === fileName
  ) || (
    segments.length === 3
    && !segments[0]!.startsWith('.')
    && segments[1] === 'archived'
    && segments[2] === fileName
  );
  if (!validShape || segments.some((segment) => segment === '..' || segment === '')) {
    return undefined;
  }
  const root = path.resolve(sessionsDir);
  const resolved = path.resolve(sessionsDir, ...segments);
  return resolved.startsWith(`${root}${path.sep}`) ? resolved : undefined;
}

export async function readSessionLocationHint(
  sessionsDir: string,
  id: string,
): Promise<{
  readonly filePaths: readonly string[];
  readonly topology: SessionTopologyIdentity;
} | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(sessionLocationHintPath(sessionsDir, id), 'r');
    const size = (await handle.stat()).size;
    if (size > MAX_SESSION_LOCATION_HINT_BYTES) return undefined;
    const encoded = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(encoded, offset, size - offset, offset);
      if (bytesRead === 0) return undefined;
      offset += bytesRead;
    }
    const value: unknown = JSON.parse(encoded.toString('utf8'));
    if (
      !isRecord(value)
      || value.version !== 1
      || value.id !== id
      || !Array.isArray(value.filePaths)
      || value.filePaths.length === 0
      || value.filePaths.length > 16
      || !isRecord(value.topology)
      || (value.topology.epoch !== null && typeof value.topology.epoch !== 'string')
    ) return undefined;
    const root = parsePersistedStableFileIdentity(value.topology.root);
    const writerIdentity = value.topology.writerIdentity === null
      ? null
      : parsePersistedStableFileIdentity(value.topology.writerIdentity);
    if (root === undefined || writerIdentity === undefined) return undefined;
    const filePaths = value.filePaths.flatMap((candidate) => {
      if (typeof candidate !== 'string') return [];
      const resolved = resolvePersistedSessionLocationPath(sessionsDir, id, candidate);
      return resolved === undefined ? [] : [resolved];
    });
    if (filePaths.length !== value.filePaths.length || new Set(filePaths).size !== filePaths.length) {
      return undefined;
    }
    return {
      filePaths,
      topology: {
        root,
        epoch: value.topology.epoch,
        writerScope: 'session',
        writerIdentity,
        activeWriterIdentity: null,
      },
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function statSessionTopologyIdentity(
  sessionsDir: string,
  id: string,
  writerScope: SessionTopologyIdentity['writerScope'] = 'session',
): Promise<SessionTopologyIdentity | null> {
  const root = await statStableFileIdentity(sessionsDir);
  if (root === null) return null;
  const writerIdentity = await statStableFileIdentity(writerScope === 'session'
    ? sessionWriteQueuePath(sessionsDir, id)
    : sessionGlobalWriteBoundaryPath(sessionsDir));
  const activeWriterIdentity = writerScope === 'session'
    ? await statStableFileIdentity(sessionWriteLockPath(sessionsDir, id))
    : null;
  try {
    return {
      root,
      epoch: (await fs.readFile(
        path.join(sessionsDir, SESSION_LOCATION_TOPOLOGY_EPOCH),
        'utf8',
      )).trim(),
      writerScope,
      writerIdentity,
      activeWriterIdentity,
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { root, epoch: null, writerScope, writerIdentity, activeWriterIdentity };
    }
    throw error;
  }
}

export async function statStableFileIdentity(
  filePath: string,
): Promise<StableFileIdentity | null> {
  try {
    return stableFileIdentity(await fs.stat(filePath, { bigint: true }));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function createStableBundleSourceRevisionState(
  sessionsDir: string,
  files: readonly StableSessionBundleFile[],
): SessionSourceRevisionState {
  return createSessionSourceRevisionState(files.map((file) => ({
    kind: file.kind,
    relativePath: path.relative(sessionsDir, file.path).replace(/\\/g, '/'),
    bytes: file.bytes,
  })));
}

function createStableBundleBoundaryRevision(
  sessionsDir: string,
  reads: readonly (StableBundleRead | null)[],
): string {
  const hash = createHash('sha256');
  hash.update('kodax-session-bundle-boundary-v1\0');
  for (const read of reads) {
    if (read === null) continue;
    const relativePath = path.relative(sessionsDir, read.file.path).replace(/\\/g, '/');
    const identity = read.identity;
    hash.update(`${read.file.kind}:${relativePath}:`);
    hash.update([
      identity.dev,
      identity.ino,
      identity.size,
      identity.mtimeNs,
      identity.ctimeNs,
    ].map((value) => value.toString()).join(':'));
  }
  return `sha256:${hash.digest('hex')}`;
}

export async function readStableSessionBundleAtPath(
  sessionsDir: string,
  id: string,
  mainPath: string,
  signal?: AbortSignal,
  allowActiveWriter = false,
  mainBytesOverride?: Buffer,
): Promise<StableSessionBundleSnapshot> {
  throwIfSessionReadAborted(signal);
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  const directory = path.dirname(mainPath);
  const descriptors = [
    { kind: 'main' as const, filePath: mainPath },
    { kind: 'islands' as const, filePath: path.join(directory, `${id}.islands.jsonl`) },
    { kind: 'legacy_archive' as const, filePath: path.join(directory, `${id}.archive.jsonl`) },
  ];
  const reads: Array<StableBundleRead | null> = [];
  for (const descriptor of descriptors) {
    throwIfSessionReadAborted(signal);
    if (descriptor.kind === 'main' && mainBytesOverride !== undefined) {
      const identity = await statStableFileIdentity(descriptor.filePath);
      if (identity === null || identity.size !== BigInt(mainBytesOverride.length)) {
        throw new SessionReadError('data_changed', 'Session main file changed after append');
      }
      reads.push({
        identity,
        file: {
          kind: 'main',
          path: descriptor.filePath,
          bytes: mainBytesOverride,
          modifiedAt: new Date(Number(identity.mtimeNs / 1_000_000n)).toISOString(),
        },
      });
    } else {
      reads.push(await readStableBundleFile(descriptor.kind, descriptor.filePath));
    }
  }
  if (reads[0] === null) {
    throw writerActiveReadError('Session main file moved during the read boundary');
  }
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  for (let index = 0; index < descriptors.length; index += 1) {
    throwIfSessionReadAborted(signal);
    const finalIdentity = await statStableFileIdentity(descriptors[index]!.filePath);
    const captured = reads[index];
    if (
      (captured === null && finalIdentity !== null)
      || (captured !== null && (
        finalIdentity === null
        || !sameStableFileIdentity(captured.identity, finalIdentity)
      ))
    ) {
      throw writerActiveReadError(`Session file changed during the read boundary: ${path.basename(descriptors[index]!.filePath)}`);
    }
  }
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  const files = reads.flatMap((read) => read === null ? [] : [read.file]);
  const sourceRevisionState = createStableBundleSourceRevisionState(sessionsDir, files);
  return {
    candidates: [mainPath],
    files,
    sourceRevision: createSessionSourceRevision(sourceRevisionState),
    sourceRevisionState,
    boundaryRevision: createStableBundleBoundaryRevision(sessionsDir, reads),
  };
}

export async function readStableSessionBundleBoundaryAtPath(
  sessionsDir: string,
  id: string,
  mainPath: string,
  allowActiveWriter = false,
): Promise<string> {
  return (await readStableSessionBundleBoundarySnapshotAtPath(
    sessionsDir,
    id,
    mainPath,
    allowActiveWriter,
  )).revision;
}

export interface StableSessionBundleBoundarySnapshot {
  readonly revision: string;
  readonly identities: readonly (StableFileIdentity | null)[];
}

export async function readStableSessionBundleBoundarySnapshotAtPath(
  sessionsDir: string,
  id: string,
  mainPath: string,
  allowActiveWriter = false,
): Promise<StableSessionBundleBoundarySnapshot> {
  return withStableSessionBundleBoundaryAtPath(
    sessionsDir, id, mainPath, allowActiveWriter, async snapshot => snapshot,
  );
}

export async function withStableSessionBundleBoundaryAtPath<T>(
  sessionsDir: string,
  id: string,
  mainPath: string,
  allowActiveWriter: boolean,
  read: (snapshot: StableSessionBundleBoundarySnapshot) => Promise<T>,
): Promise<T> {
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  const directory = path.dirname(mainPath);
  const descriptors = [
    { kind: 'main' as const, filePath: mainPath },
    { kind: 'islands' as const, filePath: path.join(directory, `${id}.islands.jsonl`) },
    { kind: 'legacy_archive' as const, filePath: path.join(directory, `${id}.archive.jsonl`) },
  ];
  const reads: Array<StableBundleRead | null> = [];
  for (const descriptor of descriptors) {
    const identity = await statStableFileIdentity(descriptor.filePath);
    reads.push(identity === null ? null : {
      identity,
      file: {
        kind: descriptor.kind,
        path: descriptor.filePath,
        bytes: Buffer.alloc(0),
        modifiedAt: '',
      },
    });
  }
  if (reads[0] === null) {
    throw writerActiveReadError('Session main file moved during the read boundary');
  }
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  const result = await read({
    revision: createStableBundleBoundaryRevision(sessionsDir, reads),
    identities: reads.map((entry) => entry?.identity ?? null),
  });
  for (let index = 0; index < descriptors.length; index += 1) {
    const finalIdentity = await statStableFileIdentity(descriptors[index]!.filePath);
    const captured = reads[index];
    if (
      (captured === null && finalIdentity !== null)
      || (captured !== null && (
        finalIdentity === null || !sameStableFileIdentity(captured.identity, finalIdentity)
      ))
    ) {
      throw writerActiveReadError(`Session file changed during the read boundary: ${path.basename(descriptors[index]!.filePath)}`);
    }
  }
  if (!allowActiveWriter) assertStableSessionReadBoundary(sessionsDir, id);
  return result;
}

export function isExpectedAppendBoundaryTransition(
  before: StableSessionBundleBoundarySnapshot,
  after: StableSessionBundleBoundarySnapshot,
  appendedBytes: number,
): boolean {
  const previousMain = before.identities[0];
  const currentMain = after.identities[0];
  if (
    previousMain === null
    || previousMain === undefined
    || currentMain === null
    || currentMain === undefined
    || previousMain.dev !== currentMain.dev
    || previousMain.ino !== currentMain.ino
    || currentMain.size !== previousMain.size + BigInt(appendedBytes)
  ) return false;
  return [1, 2].every((index) => {
    const previous = before.identities[index] ?? null;
    const current = after.identities[index] ?? null;
    return previous === null
      ? current === null
      : current !== null && sameStableFileIdentity(previous, current);
  });
}

/**
 * Capture a read-only, cross-file Session snapshot. Each payload is read once;
 * descriptor identity and read-only writer/migrator checks fence the boundary.
 */
export async function readStableSessionBundleFiles(
  sessionsDirInput: string,
  id: string,
  signal?: AbortSignal,
): Promise<StableSessionBundleSnapshot> {
  const sessionsDir = path.resolve(sessionsDirInput);
  throwIfSessionReadAborted(signal);
  await prepareStableSessionReadBoundary(sessionsDir, id);
  const candidates = await findStableSessionCandidates(sessionsDir, id);
  if (candidates.length !== 1) {
    const sourceRevisionState = createStableBundleSourceRevisionState(sessionsDir, []);
    return {
      candidates,
      files: [],
      sourceRevision: createSessionSourceRevision(sourceRevisionState),
      sourceRevisionState,
      boundaryRevision: createStableBundleBoundaryRevision(sessionsDir, []),
    };
  }
  const snapshot = await readStableSessionBundleAtPath(
    sessionsDir,
    id,
    candidates[0]!,
    signal,
  );
  throwIfSessionReadAborted(signal);
  const finalCandidates = await findStableSessionCandidates(sessionsDir, id);
  if (
    finalCandidates.length !== candidates.length
    || finalCandidates.some((candidate, index) => candidate !== candidates[index])
  ) {
    throw writerActiveReadError('Session location changed during the read boundary');
  }
  return snapshot;
}

export function reportStorageDiagnostic(level: 'info' | 'warn' | 'error', message: string, detail?: unknown): void {
  emitKodaXDiagnostic({
    source: 'repl:session-storage',
    level,
    message,
    ...(detail !== undefined ? { detail } : {}),
  });
}

// Clients may poll a Session every few seconds, and each read re-counts the same
// bad records. Report a file again only when its count changes, so a long-lived
// Host does not fill its log with one repeated line.
const reportedMalformedCounts = new Map<string, number>();

export function warnMalformedSessionData(filePath: string, count: number): void {
  if (count === 0 || reportedMalformedCounts.get(filePath) === count) {
    return;
  }
  reportedMalformedCounts.set(filePath, count);

  reportStorageDiagnostic(
    'warn',
    `Skipped ${count} malformed session record(s) from ${path.basename(filePath)}.`,
  );
}

export function writeStorageNotice(message: string): void {
  reportStorageDiagnostic('info', message);
}

export function toExtensionRecordLine(
  record: KodaXExtensionSessionRecord,
): PersistedExtensionRecordLine {
  return {
    _type: 'extension_record',
    ...record,
  };
}

export function toLineageEntryLine(entry: KodaXSessionEntry): PersistedLineageEntryLine {
  return {
    _type: 'lineage_entry',
    entry,
  };
}

export interface SessionActorMetadata {
  readonly id: string;
  readonly runtimeInfo?: KodaXSessionRuntimeInfo;
  readonly actorSnapshot?: AgentActorSnapshot;
}
