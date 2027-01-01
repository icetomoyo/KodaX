import fs from 'fs/promises';
import { encodeSnapshotTail, encodeUiHistoryDeltaLine } from './snapshot-tail.js';
import fsSync from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { discardVisualSessionFork, prepareVisualSessionFork } from './visual-fork.js';
import { mergeVisualSessionRecords, readVisualObservationRecord, sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import chalk from 'chalk';
import { compareSessionRecency, latestSessionMessageAt, validSessionTimestamp } from './session-recency.js';
import { replaceFileWithRetry } from './replace-file.js';
import { type AgentActorSaveAttempt, type AgentActorSnapshot, AgentActorStoreConflictError, AgentOwnerConflictError, AgentOwnerUnknownError, appendSessionLineageLabel, archiveOldIslands, cleanupIncompleteToolCalls, countActiveLineageMessages, createSessionLineage, findPreviousUserEntryId, forkSessionLineage, generateSessionId, getSessionLineagePath, getSessionMessagesFromLineage, hasSyntheticInterruptedToolResult, type KodaXExtensionSessionRecord, type KodaXGoalState, type KodaXMessage, type KodaXSessionEntry, type KodaXSessionLineage, type KodaXSessionRuntimeInfo, type KodaXSessionScope, type KodaXSessionStorage, type KodaXSessionUiHistoryItem, promoteSessionMetadata, readLatestGoalState, rewindSessionLineage, setSessionLineageActiveEntry, withKodaXFileLock, wouldDowngradeRealToolResult } from '@kodax-ai/agent';
import type { SessionData } from './memory-storage.js';
import { getGitRoot, KODAX_SESSIONS_DIR } from '../common/utils.js';
import { inspectWorkspaceRuntime, isSameCanonicalRepo, resolveSessionRuntimeInfo } from './workspace-runtime.js';
import { deriveProjectKeyFromData, deriveProjectKeyFromRoot, type ProjectIdentity, sessionProjectMatchesAnyRoot } from './project-key.js';
import { projectManifestExists, publishProjectManifest } from './project-manifest.js';
import { assertConversationTurnBoundary, buildSessionConversationHistory, forkSessionConversationLineage, type SessionConversationHistoryData } from './conversation-history.js';
import { applyConfirmedIdentityRepairs, buildConfirmedIdentityRepairRecord, isConfirmedIdentityRepairRecord, mergeConfirmedIdentityRepairRecords, type SessionIdentityRepairInput } from './identity-repair.js';
import { appendConversationPageCache, canAppendConversationPageCache, type ConversationPageCacheAdmission, type ConversationPageCacheChunk, type ConversationPageCacheChunkInput, type ConversationPageCacheInput, type ConversationPageCachePage, type ConversationPageCacheRevision, type ConversationPageCacheRevisionKey, ConversationPageCacheStaleError, conversationPageIdentityFilterContains, createConversationPageIdentityFilter, extendConversationPageIdentityFilter, readConversationPageCacheManifest, readConversationPageCacheRevision, readConversationPageCacheChunk as readPreparedConversationChunk, readConversationPageCache as readPreparedConversationPage, refreshConversationPageCache, removeConversationPageCache, writeConversationPageCache } from './conversation-page-cache.js';
import { extendSessionMainSourceRevisionState, type SessionSourceRevisionState } from './source-revision.js';
import { commitResumeIndexEntry, prepareResumeIndexEntry, readResumeIndex, type ResumeIndexEntry, resumeIndexProjectDir } from './resume-index.js';
import { countEffectiveResumableSessionItems, countResumableSessionItems } from './resumable-session.js';
import { maintainProjectResumeIndex, readEffectiveSessionMetadata, resolveSessionDiscoveryRoots } from './resume-discovery.js';
import { isRecord } from './json-guards.js';
import {
  ACTOR_SAVE_ELIGIBILITY_TIMEOUT_MS,
  type ArchivedLineageRecord,
  assertSessionReadBudget,
  type CanonicalWriteObserver,
  completeLineageBoundaryPath,
  createActorSaveLifecycle,
  elapsedMs,
  jsonPersistedValue,
  normalizeSessionReadTimeout,
  type PersistedArchivedEntryCore,
  type PersistedMetaUpdateLine,
  type PreparedSessionAppendBaseline,
  type PreparedSessionTailDelta,
  raceSessionRead,
  type ResolvedSessionSnapshot,
  type SerializedWriteObserver,
  SESSION_ARTIFACT_LEDGER_MAX_ENTRIES,
  SESSION_CONVERSATION_CACHE_CHUNK_BYTES,
  SESSION_LOCATION_INDEX_DIR,
  SESSION_LOCATION_TOPOLOGY_EPOCH,
  SESSION_WRITE_LOCK_TIMEOUT_MS,
  type SessionHistoryBoundary,
  SessionReadError,
  type SessionReadOptions,
  type SessionReadSnapshot,
  type StableFileIdentity,
  throwIfSessionReadAborted,
  uiHistoryDelta,
  writerActiveReadError,
} from './storage-types.js';
import {
  type ActorMetadataCacheEntry,
  assertSessionMigrationInactive,
  assertStableSessionReadBoundary,
  deepFreezeActorMetadata,
  inaccessibleSessionCandidate,
  inspectSessionCandidateAsync,
  isExpectedAppendBoundaryTransition,
  isRacyStableFileIdentity,
  type PersistedSessionLocationHint,
  persistStableFileIdentity,
  prepareStableSessionReadBoundary,
  collectSessionWriterTopologyAsync,
  readSessionLocationHint,
  readStableSessionBundleAtPath,
  readStableSessionBundleBoundaryAtPath,
  readStableSessionBundleBoundarySnapshotAtPath,
  reportStorageDiagnostic,
  sameOptionalSessionTopologyIdentity,
  sameSessionTopologyIdentity,
  sameSessionTopologyWithoutActiveWriter,
  sameStableFileIdentity,
  type SessionActorMetadata,
  sessionGlobalWriteBoundaryPath,
  type SessionInventoryCache,
  sessionLocationHintPath,
  sessionLocationTopologyLockPath,
  type SessionLocationTraversalBoundary,
  type SessionTopologyIdentity,
  sessionWriteLockPath,
  sessionWriteQueuePath,
  sessionWriterTopologyDigestSync,
  stableFileIdentity,
  type StableSessionBundleBoundarySnapshot,
  statSessionTopologyIdentity,
  statStableFileIdentity,
  toExtensionRecordLine,
  toLineageEntryLine,
  UI_HISTORY_APPEND_LIMIT_BYTES,
  warnMalformedSessionData,
  withStableSessionBundleBoundaryAtPath,
  writeStorageNotice,
} from './bundle-io.js';
import {
  activeMessageCountAfterAppend,
  archivedEntryAnchor,
  artifactLedgerDedupKey,
  buildSessionData,
  clonePlainValue,
  cloneSessionDataForRead,
  conversationIdentityFilterHash,
  countSessionLines,
  createResumeIndexEntry,
  createSessionMeta,
  hasArtifactTailConflict,
  hasTailIdCollision,
  isCompactedPlaceholder,
  isKodaXSessionRuntimeInfo,
  isLinearPreparedMessageTail,
  isPersistedArchivedEntryLine,
  mergeConcurrentAppendData,
  mergeFullLineageEntries,
  processSessionLocationIndex,
  readConversationPageAdmission,
  readPersistedSessionFile,
  readSessionFirstLine,
  readSessionMetadata,
  reconcileCompactionLineage,
  resolveSnapshotLineage,
  type SessionLocationState,
  SIDE_BOUNDARY_TEXT,
  toArtifactLedgerLine,
} from './lineage-merge.js';

export { ConversationPageCacheCapacityError } from './conversation-page-cache.js';
export type {
  ConversationPageCacheAdmission,
  ConversationPageCacheChunk,
  ConversationPageCacheChunkInput,
  ConversationPageCacheInput,
  ConversationPageCachePage,
  ConversationPageCacheRevision,
  ConversationPageCacheRevisionKey,
} from './conversation-page-cache.js';
export {
  assertSessionReadBudget,
  SessionReadError,
} from './storage-types.js';
export type {
  PreparedSessionAppendBaseline,
  PreparedSessionTailDelta,
  SessionReadErrorCode,
  SessionReadConflictReason,
  SessionReadOptions,
  SessionHistoryBoundary,
  SessionReadSnapshot,
  StableSessionBundleFile,
  StableSessionBundleSnapshot,
} from './storage-types.js';
export {
  readStableSessionBundleFiles,
} from './bundle-io.js';
export type {
  SessionActorMetadata,
} from './bundle-io.js';
export {
  readSessionFirstLine,
  SIDE_BOUNDARY_TEXT,
} from './lineage-merge.js';

interface SnapshotAppend {
  readonly boundary: StableSessionBundleBoundarySnapshot;
  readonly tail: readonly KodaXSessionEntry[];
  readonly previousActive: string | null;
  readonly manifest: NonNullable<Awaited<ReturnType<typeof readConversationPageCacheManifest>>>;
  readonly identity: StableFileIdentity;
  readonly uiHistoryAppendBytes?: number;
}

interface SessionWriteOptions {
  readonly createdAt?: string;
  readonly exactTargetPath?: string;
  /** Expected pre-write main-file identity for existing non-draft sessions. */
  readonly expectedMainIdentity?: StableFileIdentity;
  readonly verifiedTopology?: SessionTopologyIdentity;
  readonly conversationLineage?: KodaXSessionLineage;
  /** Sidecar identities verified when `conversationLineage` already includes all archived entries and archive markers. */
  readonly verifiedArchiveSidecars?: ArchiveSidecarIdentities;
  readonly canonicalObserver?: CanonicalWriteObserver;
  readonly append?: SnapshotAppend;
}

function hasSameSnapshotMetadata(previous: SessionData, next: SessionData): boolean {
  return previous.gitRoot === next.gitRoot
    && previous.title === next.title
    && previous.scope === next.scope
    && previous.tag === next.tag
    && isDeepStrictEqual(previous.runtimeInfo, next.runtimeInfo)
    && isDeepStrictEqual(previous.errorMetadata, next.errorMetadata)
    && isDeepStrictEqual(previous.uiHistory, next.uiHistory)
    && isDeepStrictEqual(previous.extensionState, next.extensionState)
    && isDeepStrictEqual(previous.extensionRecords, next.extensionRecords)
    && isDeepStrictEqual(previous.artifactLedger, next.artifactLedger)
    && isDeepStrictEqual(previous.actorSnapshot, next.actorSnapshot);
}

function canSkipUnchangedSnapshot(
  prior: ResolvedSessionSnapshot,
  data: SessionData,
  hasExplicitLineage: boolean,
): boolean {
  const previous = prior.data;
  const before = previous.lineage;
  const next = data.lineage;
  const uiHistoryNeedsFold = Boolean(
    prior.hasUiHistoryUpdate && (
      hasExplicitLineage
      || prior.hasFullUiHistoryUpdate
      || (prior.uiHistoryAppendBytes ?? 0) > UI_HISTORY_APPEND_LIMIT_BYTES
    ),
  );
  return prior.mainIdentity !== undefined
    && prior.lineageIdentityFilterHash !== undefined
    && !uiHistoryNeedsFold
    && before !== undefined
    && next !== undefined
    && before.version === next.version
    && before.activeEntryId === next.activeEntryId
    && before.entries.length === next.entries.length
    && before.entries.every((entry, i) => entry === next.entries[i])
    && previous.lastMessageAt === data.lastMessageAt
    && hasSameSnapshotMetadata(previous, data);
}

async function writeSnapshotBytes(
  handle: fs.FileHandle, bytes: Buffer, offset: number,
): Promise<StableFileIdentity> {
  const expectedSize = BigInt(offset) + BigInt(bytes.length);
  let afterWriteIdentity: StableFileIdentity;
  try {
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written);
      if (!bytesWritten) throw new Error('Session snapshot append made no progress.');
      written += bytesWritten;
    }
    const afterWriteStat = await handle.stat({ bigint: true });
    if (afterWriteStat.size !== expectedSize) {
      throw new SessionReadError('data_changed', 'Session changed during snapshot write.');
    }
    afterWriteIdentity = stableFileIdentity(afterWriteStat);
    await handle.sync();
  } catch (error) {
    if (error instanceof SessionReadError) throw error;
    try {
      await handle.truncate(offset);
      await handle.sync();
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Session append and rollback failed.');
    }
    throw error;
  }
  const afterSyncStat = await handle.stat({ bigint: true });
  const afterSyncIdentity = stableFileIdentity(afterSyncStat);
  if (
    afterSyncStat.size !== expectedSize
    || !sameStableFileIdentity(afterWriteIdentity, afterSyncIdentity)
  ) {
    throw new SessionReadError('data_changed', 'Session changed during snapshot sync.');
  }
  return afterSyncIdentity;
}

async function lstatMainFileForSync(filePath: string, label: string): Promise<fsSync.BigIntStats> {
  try {
    return await fs.lstat(filePath, { bigint: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionReadError('data_changed', `Session disappeared before ${label}.`);
    }
    throw error;
  }
}

async function openMainFileForSync(filePath: string, label: string): Promise<fs.FileHandle> {
  try {
    return await fs.open(filePath, 'r+');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionReadError('data_changed', `Session disappeared before ${label}.`);
    }
    throw error;
  }
}

async function appendSnapshot(
  filePath: string, append: SnapshotAppend, meta: ReturnType<typeof createSessionMeta>,
): Promise<{ readonly content: string; readonly committedIdentity: StableFileIdentity } | undefined> {
  const file = await lstatMainFileForSync(filePath, 'snapshot append');
  if (!file.isFile() || file.nlink !== 1n) return;
  let content: string;
  let committedIdentity: StableFileIdentity;
  const handle = await openMainFileForSync(filePath, 'snapshot append');
  try {
    const stat = await handle.stat({ bigint: true });
    if (!sameStableFileIdentity(append.identity, stableFileIdentity(stat))) {
      throw new SessionReadError('data_changed', 'Session changed before snapshot append.');
    }
    if (stat.nlink !== 1n) return;
    content = encodeSnapshotTail(append.tail.map(toLineageEntryLine), {
      title: meta.title, scope: meta.scope,
      activeEntryId: meta.activeEntryId, activeMessageCount: meta.activeMessageCount,
      presentationOnlyHistoryCount: countResumableSessionItems(0, meta.uiHistory),
      ...(append.uiHistoryAppendBytes ? { uiHistoryAppendBytes: append.uiHistoryAppendBytes } : {}),
      lastMessageAt: meta.lastMessageAt, lineageIdentityFilterHash: meta.lineageIdentityFilterHash,
    });
    const bytes = Buffer.from(content, 'utf8');
    committedIdentity = await writeSnapshotBytes(handle, bytes, Number(stat.size));
  } finally {
    await handle.close();
  }
  await verifySyncedMainFilePath(filePath, committedIdentity, 'snapshot append');
  return { content, committedIdentity };
}

async function verifySyncedMainFilePath(
  filePath: string,
  expectedIdentity: StableFileIdentity,
  label: string,
): Promise<void> {
  let pathStat: fsSync.BigIntStats;
  try {
    pathStat = await fs.lstat(filePath, { bigint: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionReadError('data_changed', `Session changed during ${label} sync.`);
    }
    throw error;
  }
  if (
    !pathStat.isFile()
    || pathStat.nlink !== 1n
    || !sameStableFileIdentity(expectedIdentity, stableFileIdentity(pathStat))
  ) {
    throw new SessionReadError('data_changed', `Session changed during ${label} sync.`);
  }
}

async function syncExistingSessionFile(
  filePath: string,
  expectedIdentity: StableFileIdentity,
): Promise<StableFileIdentity | undefined> {
  const file = await lstatMainFileForSync(filePath, 'snapshot sync');
  if (!file.isFile() || file.nlink !== 1n) return undefined;
  let syncedIdentity: StableFileIdentity;
  const handle = await openMainFileForSync(filePath, 'snapshot sync');
  try {
    const stat = await handle.stat({ bigint: true });
    if (!sameStableFileIdentity(expectedIdentity, stableFileIdentity(stat))) {
      throw new SessionReadError('data_changed', 'Session changed before snapshot sync.');
    }
    if (stat.nlink !== 1n) return undefined;
    await handle.sync();
    syncedIdentity = stableFileIdentity(await handle.stat({ bigint: true }));
    if (!sameStableFileIdentity(expectedIdentity, syncedIdentity)) {
      throw new SessionReadError('data_changed', 'Session changed during snapshot sync.');
    }
  } finally {
    await handle.close();
  }
  await verifySyncedMainFilePath(filePath, syncedIdentity, 'snapshot');
  return syncedIdentity;
}

async function appendSyncedMainFile(
  filePath: string,
  expectedIdentity: StableFileIdentity,
  content: string,
): Promise<StableFileIdentity | undefined> {
  const file = await lstatMainFileForSync(filePath, 'display-history sync');
  if (!file.isFile() || file.nlink !== 1n) return undefined;
  const bytes = Buffer.from(content, 'utf8');
  let syncedIdentity: StableFileIdentity;
  const handle = await openMainFileForSync(filePath, 'display-history sync');
  try {
    const stat = await handle.stat({ bigint: true });
    if (!sameStableFileIdentity(expectedIdentity, stableFileIdentity(stat))) {
      throw new SessionReadError('data_changed', 'Session changed before display-history sync.');
    }
    if (stat.nlink !== 1n) return undefined;
    syncedIdentity = await writeSnapshotBytes(handle, bytes, Number(stat.size));
  } finally {
    await handle.close();
  }
  await verifySyncedMainFilePath(filePath, syncedIdentity, 'display-history');
  return syncedIdentity;
}

function serializeWithExactByteLength(
  baseBytes: number,
  render: (totalBytes: number) => string,
  extraNewlineBytes = 0,
): { readonly line: string; readonly totalBytes: number } {
  let totalBytes = baseBytes;
  let line = '';
  for (let pass = 0; pass < 3; pass += 1) {
    line = render(totalBytes);
    const exact = baseBytes + Buffer.byteLength(line, 'utf8') + extraNewlineBytes;
    if (exact === totalBytes) break;
    totalBytes = exact;
  }
  return { line, totalBytes };
}

function encodeStabilizedUiHistoryDelta(
  recordBase: Omit<PersistedMetaUpdateLine, '_type' | 'uiHistoryAppendBytes'>
    & Required<Pick<PersistedMetaUpdateLine, 'uiHistorySkip' | 'uiHistoryKeep' | 'uiHistoryTail'>>,
  baseAppendBytes: number,
): { readonly appended: string; readonly appendBytes: number } {
  const { line, totalBytes } = serializeWithExactByteLength(
    baseAppendBytes,
    (uiHistoryAppendBytes) => encodeUiHistoryDeltaLine({ ...recordBase, uiHistoryAppendBytes }),
  );
  return { appended: line, appendBytes: totalBytes };
}

function extractArchiveMarkerIds(lineage: KodaXSessionLineage | undefined): readonly string[] {
  if (lineage === undefined) return [];
  const ids: string[] = [];
  for (const entry of lineage.entries) {
    if (entry.type === 'archive_marker') ids.push(entry.id);
  }
  return ids;
}

function cloneGoalFromLineage(lineage: KodaXSessionLineage | undefined): KodaXGoalState | null {
  return lineage !== undefined ? structuredClone(readLatestGoalState(lineage)) : null;
}

function hasCompleteIdentityFilterWitness(
  identityFilter: string,
  expectedHash: string | undefined,
  archiveMarkerIds: readonly string[],
): boolean {
  return expectedHash !== undefined
    && conversationIdentityFilterHash(identityFilter) === expectedHash
    && archiveMarkerIds.every((markerId) => conversationPageIdentityFilterContains(identityFilter, markerId));
}

function isLinearLineageExtension(
  before: KodaXSessionLineage,
  next: KodaXSessionLineage,
): boolean {
  if (before.version !== next.version || next.entries.length < before.entries.length) return false;
  for (let i = 0; i < before.entries.length; i += 1) {
    if (before.entries[i] !== next.entries[i]) return false;
  }
  const tail = next.entries.slice(before.entries.length);
  if (tail.length === 0) return next.activeEntryId === before.activeEntryId;
  let parentId = before.activeEntryId;
  for (const entry of tail) {
    if (entry.type !== 'message' || entry.parentId !== parentId || isCompactedPlaceholder(entry)) {
      return false;
    }
    parentId = entry.id;
  }
  return parentId === next.activeEntryId;
}

type ArchiveSidecarIdentities = readonly [StableFileIdentity | null, StableFileIdentity | null];

function extractSidecarIdentities(
  boundary: StableSessionBundleBoundarySnapshot,
): ArchiveSidecarIdentities {
  return [boundary.identities[1] ?? null, boundary.identities[2] ?? null];
}

async function statArchiveSidecarIdentities(
  id: string,
  mainPath: string,
): Promise<ArchiveSidecarIdentities> {
  const dir = path.dirname(mainPath);
  return Promise.all([
    statStableFileIdentity(path.join(dir, `${id}.islands.jsonl`)),
    statStableFileIdentity(path.join(dir, `${id}.archive.jsonl`)),
  ]);
}

function sameArchiveSidecarIdentities(
  left: ArchiveSidecarIdentities,
  right: ArchiveSidecarIdentities,
): boolean {
  for (let i = 0; i < 2; i += 1) {
    const a = left[i] ?? null;
    const b = right[i] ?? null;
    if (a === null || b === null) {
      if (a !== b) return false;
    } else if (!sameStableFileIdentity(a, b)) {
      return false;
    }
  }
  return true;
}

const TRANSIENT_BOUNDARY_PROBE_CODES = new Set([
  'EBUSY',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'EPERM',
  'EACCES',
  'ETIMEDOUT',
]);

function isTransientBoundaryProbeError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_BOUNDARY_PROBE_CODES.has(code);
}

let sessionTempSequence = 0;

interface CachedSessionListEntry {
  readonly id: string;
  readonly title: string;
  readonly msgCount: number;
  readonly tag?: string;
  readonly createdAt?: string;
  readonly lastMessageAt?: string;
  readonly runtimeInfo?: KodaXSessionRuntimeInfo;
  readonly gitRoot?: string;
  readonly scope: KodaXSessionScope;
  readonly archived: boolean;
}

interface SessionListResultEntry {
  readonly id: string;
  readonly title: string;
  readonly msgCount: number;
  readonly tag?: string;
  readonly runtimeInfo?: KodaXSessionRuntimeInfo;
  readonly archived?: boolean;
  readonly createdAt?: string;
  readonly lastMessageAt?: string;
}

function yieldStorageEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class FileSessionStorage implements KodaXSessionStorage {
  readonly actorSnapshotEligibilityTimeoutMs = ACTOR_SAVE_ELIGIBILITY_TIMEOUT_MS;

  // v0.7.43 (FEATURE_173 Part B follow-up) — optional per-instance
  // override of the sessions directory. Defaults to the
  // module-load-time-frozen KODAX_SESSIONS_DIR so existing single-process
  // callers see no behavior change. Constructed by `createSessionManager`
  // to let SDK consumers point at an isolated sessions root without
  // mutating the agent-config-home singleton.
  private readonly sessionsDir: string;
  private readonly sessionLocations: Map<string, SessionLocationState>;
  private readonly verifiedLocationMisses = new Map<string, SessionTopologyIdentity>();
  private readonly drafts = new Map<string, SessionData>();
  private inventoryCache: SessionInventoryCache | undefined;
  private readonly actorMetadataCache = new Map<string, ActorMetadataCacheEntry>();
  private readonly listDirCache = new Map<string, {
    readonly identity: StableFileIdentity;
    readonly files: readonly string[];
  }>();
  private readonly listSummaryCache = new Map<string, {
    readonly identity: StableFileIdentity;
    readonly entry: CachedSessionListEntry | null;
  }>();
  private readonly listInFlight = new Map<string, Promise<readonly SessionListResultEntry[]>>();
  private lastGlobalLocationTraversalWitness: {
    readonly root: StableFileIdentity;
    readonly epoch: string | null;
    readonly projectDirNames: readonly string[];
    readonly topLevelSessionNamesDigest: string;
  } | undefined;
  /** Bounded StableFileIdentity-validated cache for parsed `.islands.jsonl` / `.archive.jsonl` sidecars. */
  private readonly archivedSidecarCache = new Map<string, {
    readonly identity: StableFileIdentity;
    readonly strictVerified: boolean;
    readonly records: readonly ArchivedLineageRecord[];
    readonly approxBytes: number;
  }>();
  private archivedSidecarCacheBytes = 0;
  /** Bounded StableFileIdentity-validated cache for parsed main `.jsonl` snapshots. */
  private readonly sessionReadCache = new Map<string, {
    readonly identity: StableFileIdentity;
    readonly strictVerified: boolean;
    readonly resolved: ResolvedSessionSnapshot;
    readonly approxBytes: number;
  }>();
  private sessionReadCacheBytes = 0;

  /**
   * v0.7.46 — optional explicit project cwd for in-process embedders
   * (KodaX Space) serving multiple projects from a single runtime.
   * Threaded through `getGitRoot(this.hostCwd)` and `inspectWorkspaceRuntime({cwd: this.hostCwd})`
   * so the workspace-mismatch check in `load()` compares against the
   * project the embedder opened, NOT the embedder's startup directory.
   * Unset → all paths behave identically to the pre-v0.7.46 form.
   */
  private readonly hostCwd?: string;

  /**
   * v0.7.46 F7 — explicit opt-in for the CLI-style "[Warning] Session
   * project mismatch" stderr notice emitted from `load()`. Pre-v0.7.46
   * the gate was `!this.hostCwd` which fired whenever the embedder
   * hadn't supplied a cwd — but that ALSO matched SDK consumers who
   * don't set cwd (e.g. KodaX Space), bleeding the yellow warning into
   * their stdout/stderr UI channels on every cross-project load. The
   * v0.7.46 default is `false` — silent. CLI surfaces that want the
   * old behavior (warn when user resumes a session from outside its
   * original project) can pass `emitMismatchWarnings: true`.
   */
  private readonly emitMismatchWarnings: boolean;

  constructor(opts?: {
    sessionsDir?: string;
    configHome?: string;
    cwd?: string;
    emitMismatchWarnings?: boolean;
  }) {
    this.sessionsDir = path.resolve(opts?.sessionsDir ?? KODAX_SESSIONS_DIR);
    this.sessionLocations = processSessionLocationIndex(this.sessionsDir);
    this.hostCwd = opts?.cwd;
    this.emitMismatchWarnings = opts?.emitMismatchWarnings ?? false;
  }

  /** Absolute session root used by this storage instance. */
  getSessionsDir(): string {
    return this.sessionsDir;
  }

  /**
   * Return the current one-shot boundary for an explicit tail-only append.
   * A full save/load initializes this boundary; every successful write rotates
   * it so stale or concurrent deltas fail with `data_changed`.
   */
  private currentPreparedSessionAppend(id: string): PreparedSessionAppendBaseline | null {
    const state = this.appendState.get(id);
    if (
      state === undefined
      || state.filePath === undefined
      || state.mainIdentity === undefined
      || state.lineageIdentityFilter === undefined
      || state.lineageIdentityFilterHash === undefined
      || state.bundleBoundaryRevision === undefined
      || state.artifactCount > SESSION_ARTIFACT_LEDGER_MAX_ENTRIES
      || state.artifactEntryIds.size !== state.artifactCount
      || state.artifactDedupKeys.size !== state.artifactCount
      || state.extensionRecordIds.size !== state.extensionCount
    ) return null;
    return {
      sessionId: id,
      revision: state.appendRevision,
      lineageCount: state.lineageCount,
      artifactCount: state.artifactCount,
      extensionCount: state.extensionCount,
      activeEntryId: state.activeEntryId ?? null,
      ...(state.tag !== undefined ? { tag: state.tag } : {}),
    };
  }

  /**
   * Prepare an authenticated one-shot boundary for a bounded tail append.
   * Returns `null` when no canonical cache witness is available; callers must
   * then load/rebuild or use the exact full-snapshot append path.
   */
  async prepareSessionAppend(id: string): Promise<PreparedSessionAppendBaseline | null> {
    const prepared = this.currentPreparedSessionAppend(id);
    if (prepared !== null) return prepared;
    const state = this.appendState.get(id);
    if (
      state?.filePath === undefined
      || state.mainIdentity === undefined
    ) return null;
    const appendRevision = state.appendRevision;
    try {
      const manifest = await readConversationPageCacheManifest(state.filePath);
      if (manifest === undefined) return null;
      const boundary = await readStableSessionBundleBoundarySnapshotAtPath(
        this.sessionsDir,
        id,
        state.filePath,
      );
      const current = this.appendState.get(id);
      const boundaryMainIdentity = boundary.identities[0];
      if (
        current === undefined
        || current.appendRevision !== appendRevision
        || current.mainIdentity === undefined
        || boundaryMainIdentity === null
        || boundaryMainIdentity === undefined
        || !sameStableFileIdentity(current.mainIdentity, boundaryMainIdentity)
        || manifest.boundaryRevision !== boundary.revision
      ) return null;
      if (!hasCompleteIdentityFilterWitness(
        manifest.identityFilter,
        current.lineageIdentityFilterHash,
        current.archiveMarkerIds,
      )) return null;
      current.lineageIdentityFilter = manifest.identityFilter;
      current.bundleBoundaryRevision = boundary.revision;
      return this.currentPreparedSessionAppend(id);
    } catch (error: unknown) {
      if (error instanceof SessionReadError && error.code === 'data_changed') return null;
      throw error;
    }
  }

  /** @internal Register main paths found by one list traversal. */
  indexSessionLocations(
    filePaths: readonly string[],
    globallyVerified: boolean,
    topologyIdentity?: SessionTopologyIdentity,
  ): void {
    const authoritative = globallyVerified && topologyIdentity !== undefined;
    const locationsById = new Map<string, string[]>();
    for (const filePath of filePaths) {
      const id = path.basename(filePath, '.jsonl');
      const locations = locationsById.get(id) ?? [];
      locations.push(filePath);
      locationsById.set(id, locations);
    }
    for (const [id, locations] of locationsById) {
      const unique = [...new Set(locations)].sort();
      if (authoritative) {
        this.sessionLocations.set(id, unique.length === 1
          ? {
              kind: 'located',
              filePath: unique[0]!,
              globallyVerified: true,
              topologyIdentity,
            }
          : { kind: 'ambiguous', filePaths: unique });
        continue;
      }
      const cached = this.sessionLocations.get(id);
      const known = [...new Set([
        ...unique,
        ...(cached?.kind === 'located'
          ? [cached.filePath]
          : cached?.filePaths ?? []),
      ])].filter((candidate) => fsSync.existsSync(candidate)).sort();
      if (known.length === 0) {
        this.sessionLocations.delete(id);
        continue;
      }
      const cachedAuthoritative = cached?.kind === 'located'
        && cached.filePath === known[0]
        && this.isLocationGloballyVerified(id);
      this.sessionLocations.set(id, known.length === 1
        ? {
            kind: 'located',
            filePath: known[0]!,
            globallyVerified: cachedAuthoritative,
            ...(cachedAuthoritative && cached?.kind === 'located'
              ? { topologyIdentity: cached.topologyIdentity }
              : {}),
          }
        : { kind: 'ambiguous', filePaths: known });
    }
  }

  /** @internal Start an authoritative all-project locator traversal asynchronously without blocking the event loop. */
  async beginSessionLocationTraversalAsync(): Promise<SessionLocationTraversalBoundary> {
    let locationIndexReady = true;
    try {
      await fs.mkdir(path.join(this.sessionsDir, SESSION_LOCATION_INDEX_DIR), {
        recursive: true,
      });
    } catch (error: unknown) {
      locationIndexReady = false;
      reportStorageDiagnostic(
        'warn',
        'Unable to prepare the durable Session location index.',
        error,
      );
    }
    const writerBefore = locationIndexReady
      ? await collectSessionWriterTopologyAsync(this.sessionsDir)
      : undefined;
    return {
      topologyBefore: locationIndexReady
        ? this.readSessionTopologyIdentitySync('', 'global')
        : undefined,
      writerTopologyDigestBefore: writerBefore?.digest,
      topologyMutationBefore: !locationIndexReady || fsSync.existsSync(
        sessionLocationTopologyLockPath(this.sessionsDir),
      ),
    };
  }

  /**
   * @internal Commit locator hints asynchronously using batched writer-queue
   * identities collected in `collectSessionWriterTopologyAsync`, avoiding O(N)
   * synchronous `statSync`/`readFileSync` loops when historical empty
   * `.lock.queue` directories exist.
   */
  async completeSessionLocationTraversalAsync(
    boundary: SessionLocationTraversalBoundary,
    filePaths: readonly string[],
    traversalComplete: boolean,
  ): Promise<boolean> {
    const writerAfter = await collectSessionWriterTopologyAsync(this.sessionsDir);
    const topologyAfterTraversal = this.readSessionTopologyIdentitySync('', 'global');
    const stableTraversal = traversalComplete
      && !boundary.topologyMutationBefore
      && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      && boundary.topologyBefore !== undefined
      && boundary.writerTopologyDigestBefore !== undefined
      && topologyAfterTraversal !== undefined
      && writerAfter !== undefined
      && sameSessionTopologyIdentity(boundary.topologyBefore, topologyAfterTraversal)
      && boundary.writerTopologyDigestBefore === writerAfter.digest;
    if (!stableTraversal) {
      this.indexSessionLocations(filePaths, false);
      return false;
    }

    const pathsById = new Map<string, string[]>();
    for (const filePath of filePaths) {
      const id = path.basename(filePath, '.jsonl');
      const paths = pathsById.get(id) ?? [];
      paths.push(filePath);
      pathsById.set(id, paths);
    }

    const emptySessionTopology: SessionTopologyIdentity = {
      root: topologyAfterTraversal.root,
      epoch: topologyAfterTraversal.epoch,
      writerScope: 'session',
      writerIdentity: null,
      activeWriterIdentity: null,
    };

    const topologyById = new Map<string, SessionTopologyIdentity>();
    let probedActiveLock = false;
    if (writerAfter.queueIdentities.size > 0 || writerAfter.activeLockNames.size > 0) {
      const idsWithActiveLock: Array<{ readonly id: string; readonly queueIdentity: StableFileIdentity | null }> = [];
      let processed = 0;
      for (const id of pathsById.keys()) {
        const key = createHash('sha256').update(id, 'utf8').digest('hex');
        const queueIdentity = writerAfter.queueIdentities.get(`${key}.lock.queue`) ?? null;
        const hasActiveLock = writerAfter.activeLockNames.has(`${key}.lock`);
        if (hasActiveLock) {
          idsWithActiveLock.push({ id, queueIdentity });
        } else if (queueIdentity === null) {
          topologyById.set(id, emptySessionTopology);
        } else {
          topologyById.set(id, {
            root: topologyAfterTraversal.root,
            epoch: topologyAfterTraversal.epoch,
            writerScope: 'session',
            writerIdentity: queueIdentity,
            activeWriterIdentity: null,
          });
        }
        processed += 1;
        if (processed % 512 === 0) {
          await yieldStorageEventLoop();
        }
      }

      if (idsWithActiveLock.length > 0) {
        probedActiveLock = true;
        const ACTIVE_LOCK_CONCURRENCY = 32;
        for (let offset = 0; offset < idsWithActiveLock.length; offset += ACTIVE_LOCK_CONCURRENCY) {
          const slice = idsWithActiveLock.slice(offset, offset + ACTIVE_LOCK_CONCURRENCY);
          const results = await Promise.all(slice.map(async ({ id, queueIdentity }) => {
            try {
              const activeWriterIdentity = await statStableFileIdentity(
                sessionWriteLockPath(this.sessionsDir, id),
              );
              return { id, queueIdentity, activeWriterIdentity, ok: true as const };
            } catch {
              return { id, queueIdentity, activeWriterIdentity: null, ok: false as const };
            }
          }));
          for (const item of results) {
            if (!item.ok) {
              this.indexSessionLocations(filePaths, false);
              return false;
            }
            topologyById.set(item.id, {
              root: topologyAfterTraversal.root,
              epoch: topologyAfterTraversal.epoch,
              writerScope: 'session',
              writerIdentity: item.queueIdentity,
              activeWriterIdentity: item.activeWriterIdentity,
            });
          }
          if (offset + ACTIVE_LOCK_CONCURRENCY < idsWithActiveLock.length) {
            await yieldStorageEventLoop();
          }
        }
      }
    }

    const topologyAfterWitnesses = this.readSessionTopologyIdentitySync('', 'global');
    const writerDigestAfterWitnesses = probedActiveLock
      ? (await collectSessionWriterTopologyAsync(this.sessionsDir))?.digest
      : writerAfter.digest;
    const stableWitnessCollection = topologyAfterWitnesses !== undefined
      && writerDigestAfterWitnesses === writerAfter.digest
      && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      && sameSessionTopologyIdentity(topologyAfterTraversal, topologyAfterWitnesses);
    if (!stableWitnessCollection) {
      this.indexSessionLocations(filePaths, false);
      return false;
    }

    const hasAnyLocks = writerAfter.queueIdentities.size > 0 || writerAfter.activeLockNames.size > 0;
    for (const [id, paths] of pathsById) {
      const unique = paths.length === 1 ? paths : [...new Set(paths)].sort();
      const topology = hasAnyLocks ? topologyById.get(id)! : emptySessionTopology;
      this.sessionLocations.set(id, unique.length === 1
        ? {
            kind: 'located',
            filePath: unique[0]!,
            globallyVerified: true,
            topologyIdentity: topology,
          }
        : { kind: 'ambiguous', filePaths: unique });
    }
    return true;
  }

  /** @internal Start an authoritative all-project locator traversal. */
  beginSessionLocationTraversal(): SessionLocationTraversalBoundary {
    let locationIndexReady = true;
    try {
      fsSync.mkdirSync(path.join(this.sessionsDir, SESSION_LOCATION_INDEX_DIR), {
        recursive: true,
      });
    } catch (error: unknown) {
      locationIndexReady = false;
      reportStorageDiagnostic(
        'warn',
        'Unable to prepare the durable Session location index.',
        error,
      );
    }
    return {
      topologyBefore: locationIndexReady
        ? this.readSessionTopologyIdentitySync('', 'global')
        : undefined,
      writerTopologyDigestBefore: locationIndexReady
        ? sessionWriterTopologyDigestSync(this.sessionsDir)
        : undefined,
      topologyMutationBefore: !locationIndexReady || fsSync.existsSync(
        sessionLocationTopologyLockPath(this.sessionsDir),
      ),
    };
  }

  /** @internal Commit locator hints only when the whole traversal was stable. */
  completeSessionLocationTraversal(
    boundary: SessionLocationTraversalBoundary,
    filePaths: readonly string[],
    traversalComplete: boolean,
  ): void {
    const topologyAfterTraversal = this.readSessionTopologyIdentitySync('', 'global');
    const writerTopologyDigestAfter = sessionWriterTopologyDigestSync(this.sessionsDir);
    const stableTraversal = traversalComplete
      && !boundary.topologyMutationBefore
      && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      && boundary.topologyBefore !== undefined
      && boundary.writerTopologyDigestBefore !== undefined
      && topologyAfterTraversal !== undefined
      && writerTopologyDigestAfter !== undefined
      && sameSessionTopologyIdentity(boundary.topologyBefore, topologyAfterTraversal)
      && boundary.writerTopologyDigestBefore === writerTopologyDigestAfter;
    if (!stableTraversal) {
      this.indexSessionLocations(filePaths, false);
      return;
    }

    const pathsById = new Map<string, string[]>();
    for (const filePath of filePaths) {
      const id = path.basename(filePath, '.jsonl');
      const paths = pathsById.get(id) ?? [];
      paths.push(filePath);
      pathsById.set(id, paths);
    }
    // Read `.write-locks` once instead of 4×N synchronous statSync/readFileSync
    // calls per session ID. Most sessions have no active write lock or queue.
    const writeLocksRoot = sessionGlobalWriteBoundaryPath(this.sessionsDir);
    let writeLockNames: Set<string>;
    try {
      writeLockNames = new Set(fsSync.readdirSync(writeLocksRoot));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.indexSessionLocations(filePaths, false);
        return;
      }
      writeLockNames = new Set();
    }
    const emptySessionTopology: SessionTopologyIdentity = {
      root: topologyAfterTraversal.root,
      epoch: topologyAfterTraversal.epoch,
      writerScope: 'session',
      writerIdentity: null,
      activeWriterIdentity: null,
    };
    const topologyById = new Map<string, SessionTopologyIdentity>();
    if (writeLockNames.size > 0) {
      for (const id of pathsById.keys()) {
        const key = createHash('sha256').update(id, 'utf8').digest('hex');
        const lockName = `${key}.lock`;
        const queueName = `${key}.lock.queue`;
        if (!writeLockNames.has(lockName) && !writeLockNames.has(queueName)) {
          topologyById.set(id, emptySessionTopology);
          continue;
        }
        const topology = this.readSessionTopologyIdentitySync(id);
        if (topology === undefined) {
          this.indexSessionLocations(filePaths, false);
          return;
        }
        topologyById.set(id, topology);
      }
    }
    const topologyAfterWitnesses = this.readSessionTopologyIdentitySync('', 'global');
    const writerDigestAfterWitnesses = sessionWriterTopologyDigestSync(this.sessionsDir);
    const stableWitnessCollection = topologyAfterWitnesses !== undefined
      && topologyAfterTraversal !== undefined
      && writerDigestAfterWitnesses === writerTopologyDigestAfter
      && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      && sameSessionTopologyIdentity(topologyAfterTraversal, topologyAfterWitnesses);
    if (!stableWitnessCollection) {
      this.indexSessionLocations(filePaths, false);
      return;
    }
    for (const [id, paths] of pathsById) {
      const unique = paths.length === 1 ? paths : [...new Set(paths)].sort();
      const topology = writeLockNames.size === 0 ? emptySessionTopology : topologyById.get(id)!;
      this.sessionLocations.set(id, unique.length === 1
        ? {
            kind: 'located',
            filePath: unique[0]!,
            globallyVerified: true,
            topologyIdentity: topology,
          }
        : { kind: 'ambiguous', filePaths: unique });
    }
  }

  // ── Session-level write serialization ──
  // All writes (append / cold save / maintenance) for the same session are
  // serialized through a per-session promise chain.  State reads, delta
  // computation, and writes all happen inside the queued callback.
  private writeQueues = new Map<string, Promise<void>>();

  private serializedWrite(
    id: string,
    fn: () => Promise<void>,
    observer?: SerializedWriteObserver,
  ): Promise<void> {
    return this.withSessionLock(id, () => {
      this.assertWritableSession(id);
      return fn();
    }, observer);
  }

  private withSessionLock(
    id: string,
    fn: () => Promise<void>,
    observer?: SerializedWriteObserver,
  ): Promise<void> {
    const prev = this.writeQueues.get(id) ?? Promise.resolve();
    const locked = async (): Promise<void> => {
      const previousLocation = this.sessionLocations.get(id);
      observer?.onDequeued();
      observer?.beforeFileLock();
      try {
        await withKodaXFileLock(
          this.sessionWriteLockPath(id),
          async () => {
            observer?.onFileLockAcquired();
            assertSessionMigrationInactive(this.sessionsDir);
            await fn();
          },
          SESSION_WRITE_LOCK_TIMEOUT_MS,
        );
      } finally {
        observer?.onFileLockSettled();
      }
      this.refreshSelfVerifiedLocationTopology(id);
      // An in-place append changes neither the location nor its topology.
      // Re-fsyncing an identical discovery hint on every receipt dominates short calls.
      if (!previousLocation || previousLocation !== this.sessionLocations.get(id)) {
        await this.persistSessionLocationHint(id);
      }
    };
    const next = prev.then(locked, locked);
    this.writeQueues.set(id, next);
    const retire = () => {
      if (this.writeQueues.get(id) === next) this.writeQueues.delete(id);
    };
    // The caller retains next's result; a settled failure cannot poison later reads.
    void next.then(retire, retire);
    return next;
  }

  /**
   * A strict read takes a turn in this instance's write chain without the
   * file lock. It waits only for writes queued before it, and a later owned
   * write cannot open the lock mid-read, so a busy Run cannot starve it. The
   * turn ends when the read settles or its budget is spent, rejecting first,
   * so a stuck filesystem read cannot hold the Run's later saves.
   */
  private serializedRead<T>(
    id: string,
    options: SessionReadOptions,
    startedAt: number,
    read: () => Promise<T>,
  ): Promise<T> {
    const prev = this.writeQueues.get(id) ?? Promise.resolve();
    const turn = (): Promise<T> => {
      assertSessionReadBudget(options, startedAt);
      return read();
    };
    const result = raceSessionRead(prev.then(turn, turn), options, startedAt);
    const next = result.then(() => undefined, () => undefined);
    this.writeQueues.set(id, next);
    void next.then(() => {
      if (this.writeQueues.get(id) === next) this.writeQueues.delete(id);
    });
    return result;
  }

  private refreshSelfVerifiedLocationTopology(id: string): void {
    const location = this.sessionLocations.get(id);
    if (
      location?.kind !== 'located'
      || !location.globallyVerified
      || location.topologyIdentity?.writerScope !== 'session'
      || location.topologyIdentity.activeWriterIdentity === null
    ) {
      return;
    }
    const observed = location.topologyIdentity;

    const stable = this.readSessionTopologyIdentitySync(id);
    if (
      stable === undefined
      || stable.activeWriterIdentity !== null
      || !sameSessionTopologyWithoutActiveWriter(observed, stable)
    ) {
      return;
    }
    this.sessionLocations.set(id, {
      kind: 'located',
      filePath: location.filePath,
      globallyVerified: true,
      topologyIdentity: stable,
    });
  }

  private sessionWriteLockPath(id: string): string {
    return sessionWriteLockPath(this.sessionsDir, id);
  }

  private async persistSessionLocationHint(id: string): Promise<void> {
    const target = sessionLocationHintPath(this.sessionsDir, id);
    try {
      const location = this.sessionLocations.get(id);
      if (location === undefined) {
        await fs.rm(target, { force: true });
        return;
      }
      if (location.kind !== 'located' || !location.globallyVerified) {
        await fs.rm(target, { force: true });
        return;
      }
      const filePaths = [location.filePath];
      const presences = await Promise.all(filePaths.map(inspectSessionCandidateAsync));
      if (presences.some((presence) => presence !== 'present')) return;
      await fs.mkdir(path.dirname(target), { recursive: true });
      const topology = await statSessionTopologyIdentity(this.sessionsDir, id);
      if (
        topology === null
        || topology.activeWriterIdentity !== null
        || fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
        || location.topologyIdentity === undefined
        || !sameSessionTopologyIdentity(location.topologyIdentity, topology)
      ) return;
      const relativePaths = filePaths.map((filePath) =>
        path.relative(this.sessionsDir, filePath).replace(/\\/g, '/'));
      const persisted: PersistedSessionLocationHint = {
        version: 1,
        id,
        filePaths: relativePaths,
        topology: {
          root: persistStableFileIdentity(topology.root),
          epoch: topology.epoch,
          writerIdentity: topology.writerIdentity === null
            ? null
            : persistStableFileIdentity(topology.writerIdentity),
        },
      };
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      let handle: fs.FileHandle | undefined;
      try {
        handle = await fs.open(temp, 'wx');
        await handle.writeFile(JSON.stringify(persisted), 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await replaceFileWithRetry(temp, target);
      } finally {
        await handle?.close().catch(() => undefined);
        await fs.rm(temp, { force: true });
      }
      this.sessionLocations.set(id, {
        kind: 'located',
        filePath: filePaths[0]!,
        globallyVerified: true,
        topologyIdentity: topology,
      });
    } catch (error: unknown) {
      reportStorageDiagnostic(
        'warn',
        `Unable to update the Session location hint for ${id}.`,
        error,
      );
    }
  }

  private async resolveSessionLocationHint(
    id: string,
    strict: boolean,
  ): Promise<string | undefined> {
    let hint: Awaited<ReturnType<typeof readSessionLocationHint>>;
    try {
      hint = await readSessionLocationHint(this.sessionsDir, id);
    } catch (error: unknown) {
      reportStorageDiagnostic('warn', `Unable to read the Session location hint for ${id}.`, error);
      return undefined;
    }
    if (hint === undefined || fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))) {
      return undefined;
    }
    const current = await statSessionTopologyIdentity(this.sessionsDir, id);
    if (
      current === null
      || current.activeWriterIdentity !== null
      || !sameSessionTopologyIdentity(hint.topology, current)
    ) return undefined;
    const presences = await Promise.all(hint.filePaths.map(inspectSessionCandidateAsync));
    const inaccessible = presences.findIndex((presence) => presence === 'unverifiable');
    if (inaccessible >= 0 && strict) {
      throw inaccessibleSessionCandidate(id, hint.filePaths[inaccessible]!);
    }
    if (presences.some((presence) => presence !== 'present')) return undefined;
    if (hint.filePaths.length === 1) {
      this.sessionLocations.set(id, {
        kind: 'located',
        filePath: hint.filePaths[0]!,
        globallyVerified: true,
        topologyIdentity: current,
      });
      return hint.filePaths[0]!;
    }
    const filePaths = [...hint.filePaths].sort();
    this.sessionLocations.set(id, { kind: 'ambiguous', filePaths });
    if (strict) {
      throw new SessionReadError(
        'data_changed',
        `Ambiguous Session id ${id} has multiple persisted main files`,
      );
    }
    return this.resolveAmbiguousSessionLocation(id, filePaths);
  }

  // ── Append watermarks ──
  // Tracks how many entries have been written to disk per session.
  // When the count matches the in-memory lineage, only new entries are appended.
  // On process restart the cache is empty → first save falls back to full write.
  // load() initializes the watermark so subsequent appends don't need fallback.
  private appendState = new Map<string, {
    appendRevision: string;
    lineageCount: number;
    artifactCount: number;
    extensionCount: number;
    activeEntryId?: string | null;
    activeMessageCount: number;
    presentationOnlyHistoryCount: number;
    lineageIdentityFilter?: string;
    lineageIdentityFilterHash?: string;
    archiveMarkerIds: readonly string[];
    bundleBoundaryRevision?: string;
    artifactEntryIds: Set<string>;
    artifactDedupKeys: Set<string>;
    extensionRecordIds: Set<string>;
    tag?: string;
    scope?: SessionData['scope'];
    surface?: string;
    lastMessageAt?: string;
    projectCanonicalRoot?: string;
    filePath?: string;
    mainIdentity?: StableFileIdentity;
    title?: string;
    scriptAppend?: boolean;
    /** Display-history bytes appended since the last full write. */
    uiHistoryAppendBytes?: number;
  }>();
  private lineageIdentityFilterHashes = new Map<string, string>();
  /**
   * Latest main-file identity this storage instance has durably fsynced.
   * Unsynced append paths clear this entry and cold instances start empty,
   * so unchanged snapshot saves must fsync before skipping a rewrite.
   */
  private readonly syncedMainIdentities = new Map<string, {
    readonly filePath: string;
    readonly identity: StableFileIdentity;
  }>();
  /**
   * Sessions whose `main.jsonl` changed via an unsynced append without updating
   * their `resume-index` marker; refreshed at the next durable checkpoint or write.
   */
  private readonly staleResumeIndexSessions = new Set<string>();
  /**
   * Bundle boundaries where this instance proved `main.jsonl` has zero non-active
   * entries overlapping `.islands.jsonl`/`.archive.jsonl` and zero unrestored
   * compacted placeholders. Any change to main or sidecars invalidates the revision.
   */
  private readonly cleanArchiveBoundaries = new Map<string, {
    readonly filePath: string;
    readonly boundaryRevision: string;
  }>();
  /**
   * File-identity-validated Goal projection cache. Any external write, rewind,
   * compaction, move, or deletion changes `mainIdentity`, forcing a full read.
   */
  private readonly goalStateCache = new Map<string, {
    readonly filePath: string;
    readonly mainIdentity: StableFileIdentity;
    readonly goal: KodaXGoalState | null;
  }>();
  /** When each Session this storage wrote or read was created. A Session's creation time never changes. */
  private readonly createdAts = new Map<string, string>();

  private projectJsonWritten = new Map<string, string>();

  /** Update watermarks without retaining or serializing the full Session graph. */
  private syncAppendState(
    id: string,
    data: SessionData,
    fileWitness?: {
      readonly filePath: string;
      readonly mainIdentity: StableFileIdentity | undefined;
    },
    activeMessageCount?: number,
    uiHistoryAppendBytes?: number,
    archiveMarkerIds?: readonly string[],
  ): void {
    const prev = this.appendState.get(id);
    this.appendState.set(id, {
      appendRevision: randomUUID(),
      title: data.title,
      lineageCount: data.lineage?.entries.length ?? prev?.lineageCount ?? 0,
      artifactCount: data.artifactLedger?.length ?? prev?.artifactCount ?? 0,
      extensionCount: data.extensionRecords?.length ?? prev?.extensionCount ?? 0,
      activeEntryId: data.lineage === undefined
        ? prev?.activeEntryId
        : data.lineage.activeEntryId,
      activeMessageCount: activeMessageCount
        ?? (data.lineage ? countActiveLineageMessages(data.lineage) : data.messages.length),
      presentationOnlyHistoryCount: data.uiHistory === undefined
        ? prev?.presentationOnlyHistoryCount ?? 0
        : countResumableSessionItems(0, data.uiHistory),
      // A full-lineage no-false-negative witness is admitted lazily from the
      // cache manifest by prepareSessionAppend(). Main-file entries alone are
      // insufficient because older ids may live in the islands sidecar.
      lineageIdentityFilter: undefined,
      lineageIdentityFilterHash: this.lineageIdentityFilterHashes.get(id),
      archiveMarkerIds: archiveMarkerIds
        ?? (data.lineage !== undefined ? extractArchiveMarkerIds(data.lineage) : prev?.archiveMarkerIds ?? []),
      bundleBoundaryRevision: undefined,
      artifactEntryIds: data.artifactLedger
        ? new Set(data.artifactLedger.map((entry) => entry.id))
        : prev?.artifactEntryIds ?? new Set(),
      artifactDedupKeys: data.artifactLedger
        ? new Set(data.artifactLedger.map(artifactLedgerDedupKey))
        : prev?.artifactDedupKeys ?? new Set(),
      extensionRecordIds: data.extensionRecords
        ? new Set(data.extensionRecords.map((record) => record.id))
        : prev?.extensionRecordIds ?? new Set(),
      tag: data.tag !== undefined ? data.tag : prev?.tag,
      scope: data.scope ?? prev?.scope,
      surface: data.runtimeInfo?.surface ?? prev?.surface,
      lastMessageAt: latestSessionMessageAt(data.lineage?.entries ?? [], data.lastMessageAt ?? prev?.lastMessageAt),
      projectCanonicalRoot: deriveProjectKeyFromData(data).canonicalRoot ?? prev?.projectCanonicalRoot,
      filePath: fileWitness?.filePath ?? prev?.filePath,
      // A write without a fresh post-write witness must not inherit an older
      // identity. The next append safely takes the cold merge path instead.
      mainIdentity: fileWitness?.mainIdentity,
      ...(uiHistoryAppendBytes !== undefined && uiHistoryAppendBytes > 0
        ? { uiHistoryAppendBytes }
        : {}),
    });
  }

  private async syncAppendStateFromFile(
    id: string,
    data: SessionData,
    filePath: string,
    activeMessageCount?: number,
    uiHistoryAppendBytes?: number,
  ): Promise<void> {
    this.syncAppendState(id, data, {
      filePath,
      mainIdentity: await statStableFileIdentity(filePath) ?? undefined,
    }, activeMessageCount, uiHistoryAppendBytes);
  }

  // ── FEATURE_219 path resolution ──
  // Legacy flat paths (pre-FEATURE_219 layout) are still read as a fallback
  // and stay read-only.
  private legacyFlatPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.jsonl`);
  }

  private assertWritableSession(id: string): void {
    if (fsSync.existsSync(this.legacyFlatPath(id))) {
      throw new SessionReadError('version_incompatible', `Legacy flat Session ${id} is read-only.`);
    }
  }

  private projectDir(key: string): string {
    return path.join(this.sessionsDir, key);
  }

  /** Resolve (and cache) the project directory a write for `id` should land in. */
  private resolveWriteDir(id: string, data: SessionData): string {
    const cached = this.sessionLocations.get(id);
    if (cached?.kind === 'located') {
      const locatedDir = path.dirname(cached.filePath);
      if (locatedDir !== this.sessionsDir) {
        return path.basename(locatedDir) === 'archived'
          ? path.dirname(locatedDir)
          : locatedDir;
      }
    }
    const identity = deriveProjectKeyFromData(data);
    return this.projectDir(identity.key);
  }

  private isLocationGloballyVerified(id: string): boolean {
    return this.verifiedLocationTopology(id) !== undefined;
  }

  private verifiedLocationTopology(id: string): SessionTopologyIdentity | undefined {
    const location = this.sessionLocations.get(id);
    if (
      location?.kind !== 'located'
      || !location.globallyVerified
      || location.topologyIdentity === undefined
    ) {
      return undefined;
    }
    const current = this.readSessionTopologyIdentitySync(
      id,
      location.topologyIdentity.writerScope,
    );
    return current !== undefined
      && sameSessionTopologyIdentity(location.topologyIdentity, current)
      ? location.topologyIdentity
      : undefined;
  }

  private verifiedMissingLocationTopology(id: string): SessionTopologyIdentity | undefined {
    const topologyIdentity = this.verifiedLocationMisses.get(id);
    if (topologyIdentity === undefined) return undefined;
    const current = this.readSessionTopologyIdentitySync(
      id,
      topologyIdentity.writerScope,
    );
    if (current !== undefined && sameSessionTopologyIdentity(topologyIdentity, current)) {
      return topologyIdentity;
    }
    this.verifiedLocationMisses.delete(id);
    return undefined;
  }

  private assertLocationTopologyUnchanged(
    id: string,
    expected: SessionTopologyIdentity | undefined,
  ): void {
    assertStableSessionReadBoundary(this.sessionsDir, id);
    const current = expected === undefined
      ? undefined
      : this.readSessionTopologyIdentitySync(id, expected.writerScope);
    if (
      expected === undefined
      || current === undefined
      || !sameSessionTopologyIdentity(expected, current)
    ) {
      throw writerActiveReadError(`Session location topology changed during the read boundary for ${id}`);
    }
  }

  private readSessionTopologyIdentitySync(
    id: string,
    writerScope: SessionTopologyIdentity['writerScope'] = 'session',
  ): SessionTopologyIdentity | undefined {
    try {
      const root = stableFileIdentity(fsSync.statSync(this.sessionsDir, { bigint: true }));
      let writerIdentity: StableFileIdentity | null;
      try {
        writerIdentity = stableFileIdentity(fsSync.statSync(
          writerScope === 'session'
            ? sessionWriteQueuePath(this.sessionsDir, id)
            : sessionGlobalWriteBoundaryPath(this.sessionsDir),
          { bigint: true },
        ));
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        writerIdentity = null;
      }
      let activeWriterIdentity: StableFileIdentity | null = null;
      if (writerScope === 'session') {
        try {
          activeWriterIdentity = stableFileIdentity(fsSync.statSync(
            sessionWriteLockPath(this.sessionsDir, id),
            { bigint: true },
          ));
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        }
      }
      try {
        return {
          root,
          epoch: fsSync.readFileSync(
            path.join(this.sessionsDir, SESSION_LOCATION_TOPOLOGY_EPOCH),
            'utf8',
          ).trim(),
          writerScope,
          writerIdentity,
          activeWriterIdentity,
        };
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return {
            root,
            epoch: null,
            writerScope,
            writerIdentity,
            activeWriterIdentity,
          };
        }
        return undefined;
      }
    } catch (error: unknown) {
      return undefined;
    }
  }

  private async advanceSessionLocationTopology(): Promise<void> {
    const targetPath = path.join(this.sessionsDir, SESSION_LOCATION_TOPOLOGY_EPOCH);
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${sessionTempSequence++}.tmp`;
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(tempPath, 'wx');
      await handle.writeFile(`${randomUUID()}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await replaceFileWithRetry(tempPath, targetPath);
    } finally {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tempPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
  }

  private withSessionLocationTopologyChange<T>(
    operation: () => Promise<T>,
    onTopologyReady?: () => void,
  ): Promise<T> {
    return withKodaXFileLock(
      sessionLocationTopologyLockPath(this.sessionsDir),
      async () => {
        await this.advanceSessionLocationTopology();
        onTopologyReady?.();
        return operation();
      },
      SESSION_WRITE_LOCK_TIMEOUT_MS,
    );
  }

  private writeFilePath(id: string, data: SessionData): string {
    return path.join(this.resolveWriteDir(id, data), `${id}.jsonl`);
  }

  /**
   * id-only locator (ADR-038 §7). Resolution order:
   *   1. cached project dir for this id
   *   2. bounded scan of project dirs:  <key>/<id>.jsonl
   *   3. bounded scan of archived:      <key>/archived/<id>.jsonl
   *   4. legacy flat:                   <sessionsDir>/<id>.jsonl
   * On multiple matches (only possible for pre-FEATURE_219 same-second
   * duplicate ids) it prefers the current process's project dir, else
   * returns null with a warning rather than guessing.
   */
  private async resolveSessionLocation(
    id: string,
    strict = false,
  ): Promise<string | null> {
    if (strict) await prepareStableSessionReadBoundary(this.sessionsDir, id);
    const cached = this.sessionLocations.get(id);
    if (
      cached?.kind === 'located'
      && fsSync.existsSync(cached.filePath)
      && (!strict || this.isLocationGloballyVerified(id))
    ) {
      return cached.filePath;
    }
    if (cached?.kind === 'ambiguous') {
      const stillPresent = cached.filePaths.filter((candidate) => fsSync.existsSync(candidate));
      if (stillPresent.length === cached.filePaths.length) {
        if (strict) {
          throw new SessionReadError(
            'data_changed',
            `Ambiguous Session id ${id} has multiple persisted main files`,
          );
        }
        return this.resolveAmbiguousSessionLocation(id, stillPresent);
      }
    }
    const hinted = await this.resolveSessionLocationHint(id, strict);
    if (hinted !== undefined) return hinted;

    let traversalComplete = true;
    try {
      await fs.mkdir(path.join(this.sessionsDir, SESSION_LOCATION_INDEX_DIR), {
        recursive: true,
      });
    } catch (error: unknown) {
      traversalComplete = false;
      reportStorageDiagnostic(
        'warn',
        `Unable to prepare the durable Session location index for ${id}.`,
        error,
      );
    }
    const flat = this.legacyFlatPath(id);
    let topologyBefore: SessionTopologyIdentity | null | undefined;
    try {
      topologyBefore = await statSessionTopologyIdentity(this.sessionsDir, id);
    } catch {
      traversalComplete = false;
    }
    let entries: import('fs').Dirent[] = [];
    try {
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        traversalComplete = false;
      }
      entries = [];
    }
    const candidates = [flat];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      candidates.push(
        path.join(this.sessionsDir, entry.name, `${id}.jsonl`),
        path.join(this.sessionsDir, entry.name, 'archived', `${id}.jsonl`),
      );
    }
    const matches: string[] = [];
    const LOCATOR_STAT_CONCURRENCY = 48;
    for (let offset = 0; offset < candidates.length; offset += LOCATOR_STAT_CONCURRENCY) {
      const batch = candidates.slice(offset, offset + LOCATOR_STAT_CONCURRENCY);
      const presences = await Promise.all(batch.map(inspectSessionCandidateAsync));
      for (const [index, presence] of presences.entries()) {
        const candidate = batch[index]!;
        if (presence === 'present') matches.push(candidate);
        if (presence === 'unverifiable') traversalComplete = false;
      }
    }
    matches.sort();
    let topologyAfter: SessionTopologyIdentity | null | undefined;
    try {
      topologyAfter = await statSessionTopologyIdentity(this.sessionsDir, id);
    } catch {
      traversalComplete = false;
    }
    traversalComplete = traversalComplete
      && topologyBefore !== undefined
      && topologyAfter !== undefined
      && sameOptionalSessionTopologyIdentity(topologyBefore, topologyAfter);
    if (strict && !traversalComplete) {
      throw writerActiveReadError(`Session location topology could not be verified for ${id}`);
    }
    if (strict) assertStableSessionReadBoundary(this.sessionsDir, id);
    if (matches.length === 0) {
      this.sessionLocations.delete(id);
      if (traversalComplete && topologyAfter !== null && topologyAfter !== undefined) {
        this.verifiedLocationMisses.set(id, topologyAfter);
      } else {
        this.verifiedLocationMisses.delete(id);
      }
      await this.persistSessionLocationHint(id);
      return null;
    }
    this.verifiedLocationMisses.delete(id);
    if (matches.length === 1) {
      this.sessionLocations.set(id, {
        kind: 'located',
        filePath: matches[0]!,
        globallyVerified: traversalComplete,
        ...(traversalComplete && topologyAfter !== null && topologyAfter !== undefined
          ? { topologyIdentity: topologyAfter }
          : {}),
      });
      await this.persistSessionLocationHint(id);
      return matches[0]!;
    }
    this.sessionLocations.set(id, { kind: 'ambiguous', filePaths: matches });
    await this.persistSessionLocationHint(id);
    if (strict) {
      throw new SessionReadError(
        'data_changed',
        `Ambiguous Session id ${id} has multiple persisted main files`,
      );
    }
    return this.resolveAmbiguousSessionLocation(id, matches);
  }

  private async resolveAmbiguousSessionLocation(
    id: string,
    matches: readonly string[],
  ): Promise<string> {
    // Ambiguous (legacy same-second duplicate ids across projects).
    // v0.7.46 F8 — only try cwd-based disambiguation when the caller has
    // signaled project intent via `this.hostCwd`. Pre-fix this fell
    // through to `process.cwd()`, which for SDK consumers without
    // `cwd` (e.g. KodaX Space) resolved to the embedder's startup
    // directory — neither candidate matched → `preferred = undefined`
    // → `null` returned → session load silently failed. Now: with no
    // hostCwd, take the first match (best-effort; FEATURE_219 added
    // an id uniqueness suffix so new sessions can't trigger this
    // path; only legacy same-second cross-project duplicates do).
    // The diagnostic notice still fires so the caller can debug.
    if (this.hostCwd) {
      const currentRuntime = await inspectWorkspaceRuntime({ cwd: this.hostCwd });
      const currentGitRoot = await getGitRoot(this.hostCwd);
      const currentDir = this.projectDir(deriveProjectKeyFromData({
        gitRoot: currentGitRoot ?? undefined,
        runtimeInfo: currentRuntime,
      }).key);
      const preferred = matches.find((candidate) => {
        const candidateDir = path.dirname(candidate);
        return candidateDir === currentDir
          || (path.basename(candidateDir) === 'archived'
            && path.dirname(candidateDir) === currentDir);
      });
      if (preferred) {
        return preferred;
      }
    }
    writeStorageNotice(
      `[KodaX] Ambiguous session id ${id} found in ${matches.length} projects; ` +
      `${this.hostCwd ? 'no current-project match — ' : ''}returning the first match. ` +
      `Specify projectKey to disambiguate.`,
    );
    return matches[0]!;
  }

  private static readonly MAX_ARCHIVED_SIDECAR_CACHE_ENTRIES = 2;
  private static readonly MAX_ARCHIVED_SIDECAR_CACHE_BYTES = 16 * 1024 * 1024;
  private static readonly MAX_SESSION_READ_CACHE_ENTRIES = 2;
  private static readonly MAX_SESSION_READ_CACHE_BYTES = 20 * 1024 * 1024;

  private deleteArchivedSidecarCacheEntry(sidecarPath: string): void {
    const existing = this.archivedSidecarCache.get(sidecarPath);
    if (existing !== undefined) {
      this.archivedSidecarCacheBytes = Math.max(0, this.archivedSidecarCacheBytes - existing.approxBytes);
      this.archivedSidecarCache.delete(sidecarPath);
    }
  }

  private setArchivedSidecarCacheEntry(
    sidecarPath: string,
    identity: StableFileIdentity,
    strictVerified: boolean,
    records: readonly ArchivedLineageRecord[],
    approxBytes: number,
  ): void {
    this.deleteArchivedSidecarCacheEntry(sidecarPath);
    if (approxBytes > FileSessionStorage.MAX_ARCHIVED_SIDECAR_CACHE_BYTES) {
      return;
    }
    this.archivedSidecarCache.set(sidecarPath, {
      identity,
      strictVerified,
      records: records.map((record) => clonePlainValue(record)),
      approxBytes,
    });
    this.archivedSidecarCacheBytes += approxBytes;
    while (
      this.archivedSidecarCache.size > FileSessionStorage.MAX_ARCHIVED_SIDECAR_CACHE_ENTRIES
      || this.archivedSidecarCacheBytes > FileSessionStorage.MAX_ARCHIVED_SIDECAR_CACHE_BYTES
    ) {
      const oldest = this.archivedSidecarCache.keys().next().value;
      if (oldest === undefined) break;
      this.deleteArchivedSidecarCacheEntry(oldest);
    }
  }

  private deleteSessionReadCacheEntry(filePath: string): void {
    const existing = this.sessionReadCache.get(filePath);
    if (existing !== undefined) {
      this.sessionReadCacheBytes = Math.max(0, this.sessionReadCacheBytes - existing.approxBytes);
      this.sessionReadCache.delete(filePath);
    }
  }

  private invalidateSessionCachesForId(id: string): void {
    for (const filePath of [...this.sessionReadCache.keys()]) {
      if (path.basename(filePath, '.jsonl') === id) {
        this.deleteSessionReadCacheEntry(filePath);
      }
    }
    for (const sidecarPath of [...this.archivedSidecarCache.keys()]) {
      if (
        path.basename(sidecarPath) === `${id}.islands.jsonl`
        || path.basename(sidecarPath) === `${id}.archive.jsonl`
      ) {
        this.deleteArchivedSidecarCacheEntry(sidecarPath);
      }
    }
  }

  private setSessionReadCacheEntry(
    filePath: string,
    identity: StableFileIdentity,
    strictVerified: boolean,
    resolved: ResolvedSessionSnapshot,
  ): void {
    this.deleteSessionReadCacheEntry(filePath);
    const approxBytes = Number(identity.size);
    if (!Number.isFinite(approxBytes) || approxBytes > FileSessionStorage.MAX_SESSION_READ_CACHE_BYTES) {
      return;
    }
    const stored: ResolvedSessionSnapshot = {
      ...resolved,
      mainIdentity: identity,
      data: cloneSessionDataForRead(resolved.data),
    };
    this.sessionReadCache.set(filePath, {
      identity,
      strictVerified,
      resolved: stored,
      approxBytes,
    });
    this.sessionReadCacheBytes += approxBytes;
    while (
      this.sessionReadCache.size > FileSessionStorage.MAX_SESSION_READ_CACHE_ENTRIES
      || this.sessionReadCacheBytes > FileSessionStorage.MAX_SESSION_READ_CACHE_BYTES
    ) {
      const oldest = this.sessionReadCache.keys().next().value;
      if (oldest === undefined) break;
      this.deleteSessionReadCacheEntry(oldest);
    }
  }

  private async readSession(
    id: string,
    options: { readonly migrate?: boolean; readonly strict?: boolean; readonly allowReadCache?: boolean } = {},
  ): Promise<ResolvedSessionSnapshot | null> {
    const draft = this.drafts.get(id);
    if (draft) return { data: cloneSessionDataForRead(draft), filePath: this.writeFilePath(id, draft),
      activeMessageCount: draft.messages.length };
    const strict = options.strict === true;
    const allowReadCache = options.allowReadCache === true;
    const filePath = await this.resolveSessionLocation(id, strict);
    if (!filePath) {
      return null;
    }
    const topologyIdentity = strict
      ? this.verifiedLocationTopology(id)
      : undefined;
    const cached = allowReadCache ? this.sessionReadCache.get(filePath) : undefined;
    if (cached !== undefined && (!strict || cached.strictVerified)) {
      const currentIdentity = await statStableFileIdentity(filePath);
      if (currentIdentity !== null && sameStableFileIdentity(currentIdentity, cached.identity)) {
        if (strict) {
          this.assertLocationTopologyUnchanged(id, topologyIdentity);
        }
        // Touch LRU order and always return an isolated copy so callers cannot mutate the cache.
        this.sessionReadCache.delete(filePath);
        this.sessionReadCache.set(filePath, cached);
        const resolved = cached.resolved;
        if (resolved.createdAt !== undefined) this.createdAts.set(id, resolved.createdAt);
        if (resolved.lineageIdentityFilterHash === undefined) {
          this.lineageIdentityFilterHashes.delete(id);
        } else {
          this.lineageIdentityFilterHashes.set(id, resolved.lineageIdentityFilterHash);
        }
        return {
          ...resolved,
          data: cloneSessionDataForRead(resolved.data),
        };
      }
      this.deleteSessionReadCacheEntry(filePath);
    }
    const snapshot = await readPersistedSessionFile(
      filePath,
      strict,
    );
    if (!snapshot) {
      this.deleteSessionReadCacheEntry(filePath);
      return null;
    }
    if (strict) {
      this.assertLocationTopologyUnchanged(id, topologyIdentity);
    }

    warnMalformedSessionData(filePath, snapshot.malformedCount);
    const resolved = buildSessionData(snapshot, filePath);
    if (resolved.createdAt !== undefined) this.createdAts.set(id, resolved.createdAt);
    if (resolved.lineageIdentityFilterHash === undefined) {
      this.lineageIdentityFilterHashes.delete(id);
    } else {
      this.lineageIdentityFilterHashes.set(id, resolved.lineageIdentityFilterHash);
    }
    if (
      resolved.mainIdentity !== undefined
      && resolved.fileChangedDuringRead !== true
      && snapshot.malformedCount === 0
    ) {
      this.setSessionReadCacheEntry(filePath, resolved.mainIdentity, strict, resolved);
    }
    return resolved;
  }

  private async readArchivedEntries(
    id: string,
    sessionPath?: string,
    strict = false,
    contentOverrides?: ReadonlyMap<string, string | null>,
    preStattedSidecars?: ArchiveSidecarIdentities | null,
  ): Promise<ArchivedLineageRecord[]> {
    const located = sessionPath ?? await this.resolveSessionLocation(id);
    if (!located) return [];
    const dir = path.dirname(located);
    const paths = [
      path.join(dir, `${id}.islands.jsonl`),
      path.join(dir, `${id}.archive.jsonl`),
    ];
    const entries: ArchivedLineageRecord[] = [];
    for (let streamId = 0; streamId < paths.length; streamId += 1) {
      const sidecarPath = paths[streamId]!;
      let content: string;
      let cacheBeforeIdentity: StableFileIdentity | undefined;
      // Strict archive validation (full rewrite / strict snapshot) always reads
      // fresh bytes from disk so concurrent sidecar mutations are caught by the
      // caller's before/after sidecar witness.
      const useCache = !strict && !contentOverrides?.has(sidecarPath) && preStattedSidecars !== null;
      if (contentOverrides?.has(sidecarPath)) {
        const contentOverride = contentOverrides.get(sidecarPath);
        if (contentOverride === null || contentOverride === undefined) continue;
        content = contentOverride;
      } else {
        if (useCache) {
          if (preStattedSidecars !== undefined) {
            const statted = preStattedSidecars[streamId];
            if (statted === null) {
              this.deleteArchivedSidecarCacheEntry(sidecarPath);
              continue;
            }
            cacheBeforeIdentity = statted;
          } else {
            try {
              const stats = await fs.stat(sidecarPath, { bigint: true });
              cacheBeforeIdentity = stableFileIdentity(stats);
            } catch (error: unknown) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                this.deleteArchivedSidecarCacheEntry(sidecarPath);
                continue;
              }
              // Transient stat failure (e.g. EBUSY) skips cache lookup without aborting readFile.
              cacheBeforeIdentity = undefined;
            }
          }
          if (cacheBeforeIdentity !== undefined) {
            const cached = this.archivedSidecarCache.get(sidecarPath);
            if (cached !== undefined && sameStableFileIdentity(cached.identity, cacheBeforeIdentity)) {
              this.archivedSidecarCache.delete(sidecarPath);
              this.archivedSidecarCache.set(sidecarPath, cached);
              for (const record of cached.records) {
                entries.push(clonePlainValue(record));
              }
              continue;
            }
          }
        }
        try {
          content = await fs.readFile(sidecarPath, 'utf-8');
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            this.deleteArchivedSidecarCacheEntry(sidecarPath);
            continue;
          }
          throw error;
        }
      }
      const streamEntries: ArchivedLineageRecord[] = [];
      let hadNonStrictSkip = false;
      const lines = content.split(/\r?\n/);
      let lastRecordIndex = -1;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if ((lines[index] ?? '').trim().length > 0) {
          lastRecordIndex = index;
          break;
        }
      }
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!line.trim()) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (isPersistedArchivedEntryLine(parsed)) {
            const record = parsed as PersistedArchivedEntryCore & Record<string, unknown>;
            streamEntries.push({
              ...parsed,
              previousEntryId: archivedEntryAnchor(record.previousEntryId),
              nextEntryId: archivedEntryAnchor(record.nextEntryId),
              streamId,
            });
          } else if (isRecord(parsed) && parsed._type === 'archive_batch') {
            continue;
          } else if (strict) {
            throw new SessionReadError(
              'version_incompatible',
              `Unsupported island sidecar record at ${path.basename(sidecarPath)}:${index + 1}`,
            );
          } else {
            hadNonStrictSkip = true;
          }
        } catch (error: unknown) {
          if (error instanceof SessionReadError) throw error;
          if (strict) {
            throw new SessionReadError(
              'data_corrupt',
              `Malformed island sidecar record at ${path.basename(sidecarPath)}:${index + 1}`,
            );
          }
          hadNonStrictSkip = true;
          // A crash can leave one partial tail record. Earlier flushed records
          // and the main session remain authoritative and readable.
          reportStorageDiagnostic(
            'warn',
            index === lastRecordIndex
              ? `Ignored incomplete island sidecar tail ${path.basename(sidecarPath)}:${index + 1}.`
              : `Skipped malformed island sidecar record ${path.basename(sidecarPath)}:${index + 1}.`,
            error,
          );
        }
      }
      for (const record of streamEntries) {
        entries.push(record);
      }
      if (
        useCache
        && cacheBeforeIdentity !== undefined
        && !hadNonStrictSkip
        && BigInt(Buffer.byteLength(content, 'utf8')) === cacheBeforeIdentity.size
      ) {
        this.setArchivedSidecarCacheEntry(
          sidecarPath,
          cacheBeforeIdentity,
          false,
          streamEntries,
          Number(cacheBeforeIdentity.size),
        );
      }
    }
    return entries;
  }

  private async completeConversationLineage(
    id: string,
    sessionPath: string,
    lineage: KodaXSessionLineage,
  ): Promise<KodaXSessionLineage> {
    const archivedEntries = await this.readArchivedEntries(id, sessionPath);
    if (archivedEntries.length === 0) return lineage;
    return {
      ...lineage,
      entries: mergeFullLineageEntries(archivedEntries, lineage.entries),
    };
  }

  private async appendIslandArchive(
    id: string,
    data: SessionData,
    entries: readonly KodaXSessionEntry[],
    archiveBatchId: string,
    sourceEntries: readonly KodaXSessionEntry[],
    exactSessionPath?: string,
  ): Promise<void> {
    if (entries.length === 0) return;
    const archiveDir = exactSessionPath
      ? path.dirname(exactSessionPath)
      : this.resolveWriteDir(id, data);
    await fs.mkdir(archiveDir, { recursive: true });
    const archivePath = path.join(archiveDir, `${id}.islands.jsonl`);
    const positionById = new Map(sourceEntries.map((entry, index) => [entry.id, index]));
    const handle = await fs.open(archivePath, 'a');
    try {
      await handle.write(JSON.stringify({
        _type: 'archive_batch',
        archiveBatchId,
        sessionId: id,
        archivedAt: new Date().toISOString(),
        entryCount: entries.length,
      }) + '\n');
      for (const entry of entries) {
        const index = positionById.get(entry.id);
        await handle.write(JSON.stringify({
          _type: 'archived_entry',
          archiveBatchId,
          ...(index === undefined
            ? {}
            : {
                previousEntryId: sourceEntries[index - 1]?.id ?? null,
                nextEntryId: sourceEntries[index + 1]?.id ?? null,
              }),
          entry,
        }) + '\n');
      }
      await handle.sync();
    } finally {
      await handle.close();
      this.deleteArchivedSidecarCacheEntry(archivePath);
    }
  }

  /** Create `<dir>/project.json` without ever writing through a conflicting identity. */
  private async ensureProjectJson(
    dir: string,
    identity: ProjectIdentity,
    replacementPath?: string,
  ): Promise<void> {
    if (identity.canonicalRoot === null) {
      return;
    }
    const cachedCanonicalRoot = this.projectJsonWritten.get(dir);
    if (cachedCanonicalRoot === identity.canonicalRoot) return;
    if (cachedCanonicalRoot !== undefined) {
      throw new SessionReadError(
        'data_changed',
        `Refusing to change the cached project identity for ${dir}`,
      );
    }
    const manifestPath = path.join(dir, 'project.json');
    let manifestExists: boolean;
    try {
      manifestExists = await projectManifestExists(dir);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionReadError('data_changed', `Unable to validate ${manifestPath}: ${reason}`);
    }
    if (!manifestExists) {
      const isMainSessionFile = (name: string): boolean => name.endsWith('.jsonl')
        && !name.endsWith('.archive.jsonl')
        && !name.endsWith('.islands.jsonl')
        && !name.startsWith('.');
      const activeEntries = await fs.readdir(dir, { withFileTypes: true });
      const hasActiveSessions = activeEntries.some((entry) => entry.isFile() && isMainSessionFile(entry.name));
      let hasArchivedSessions = false;
      try {
        hasArchivedSessions = (await fs.readdir(path.join(dir, 'archived'), { withFileTypes: true }))
          .some((entry) => entry.isFile() && isMainSessionFile(entry.name));
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          const reason = error instanceof Error ? error.message : String(error);
          throw new SessionReadError('data_changed', `Unable to inspect ${dir}: ${reason}`);
        }
      }
      if (hasActiveSessions || hasArchivedSessions) {
        const directories = [dir, path.join(dir, 'archived')];
        const sessionFiles: string[] = [];
        for (const directory of directories) {
          try {
            for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
              if (entry.isFile() && isMainSessionFile(entry.name)) {
                sessionFiles.push(path.join(directory, entry.name));
              }
            }
          } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        for (let offset = 0; offset < sessionFiles.length; offset += 48) {
          const batchMatches = await Promise.all(sessionFiles.slice(offset, offset + 48).map(async (filePath) => {
            const firstLine = await readSessionFirstLine(filePath);
            if (!firstLine) {
              return replacementPath !== undefined
                && path.basename(dir) === identity.key
                && path.resolve(filePath) === path.resolve(replacementPath);
            }
            try {
              const parsed: unknown = JSON.parse(firstLine);
              if (!isRecord(parsed) || parsed._type !== 'meta') return false;
              const persistedIdentity = deriveProjectKeyFromData({
                gitRoot: typeof parsed.gitRoot === 'string' ? parsed.gitRoot : undefined,
                runtimeInfo: isKodaXSessionRuntimeInfo(parsed.runtimeInfo) ? parsed.runtimeInfo : undefined,
              });
              return persistedIdentity.key === identity.key
                && persistedIdentity.canonicalRoot === identity.canonicalRoot;
            } catch {
              return false;
            }
          }));
          if (batchMatches.some((matches) => !matches)) {
            throw new SessionReadError(
              'data_changed',
              `Refusing to claim a mixed or unverifiable project bucket at ${manifestPath}`,
            );
          }
        }
      }
    }
    try {
      await publishProjectManifest(dir, identity);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionReadError('data_changed', `Unable to publish ${manifestPath}: ${reason}`);
    }
    this.projectJsonWritten.set(dir, identity.canonicalRoot);
  }

  // ── Phase 2: Streaming write (no join) ──
  // Writes one JSONL line at a time via file handle, eliminating the giant
  // concatenated string that the old join('\n') approach produced.
  private async rebuildConversationCache(
    id: string,
    mainPath: string,
    lineage?: KodaXSessionLineage,
    runtimeInfo?: KodaXSessionRuntimeInfo,
    records: readonly KodaXExtensionSessionRecord[] = [],
    verifiedArchiveSidecars?: ArchiveSidecarIdentities,
    expectedFilterHash?: string,
  ): Promise<boolean> {
    try {
      const bundle = await readStableSessionBundleAtPath(
        this.sessionsDir,
        id,
        mainPath,
        undefined,
        true,
      );
      let effectiveLineage = lineage;
      let effectiveRuntimeInfo = runtimeInfo;
      let effectiveRecords = records;
      let effectiveExpectedFilterHash = expectedFilterHash;
      if (effectiveLineage === undefined) {
        const mainFile = bundle.files.find((file) => file.kind === 'main');
        if (mainFile === undefined) {
          throw new SessionReadError('data_changed', `Session main file missing for ${id} during cache rebuild.`);
        }
        const parsedMain = await readPersistedSessionFile(mainPath, true, mainFile.bytes.toString('utf8'));
        if (parsedMain === null) {
          throw new SessionReadError('data_corrupt', `Session main file is empty for ${id} during cache rebuild.`);
        }
        const resolvedMain = buildSessionData(parsedMain, mainPath);
        effectiveLineage = resolvedMain.data.lineage ?? createSessionLineage(resolvedMain.data.messages);
        effectiveRuntimeInfo = resolvedMain.data.runtimeInfo;
        effectiveRecords = resolvedMain.data.extensionRecords ?? [];
        effectiveExpectedFilterHash = resolvedMain.lineageIdentityFilterHash;
      }
      let completeLineage: KodaXSessionLineage;
      if (verifiedArchiveSidecars !== undefined) {
        const postBundleBoundary = await readStableSessionBundleBoundarySnapshotAtPath(
          this.sessionsDir,
          id,
          mainPath,
          true,
        );
        if (
          !sameArchiveSidecarIdentities(verifiedArchiveSidecars, extractSidecarIdentities(postBundleBoundary))
          || postBundleBoundary.revision !== bundle.boundaryRevision
        ) {
          throw new SessionReadError(
            'data_changed',
            `Archived sidecar changed before Conversation page cache certification for ${id}.`,
          );
        }
        completeLineage = effectiveLineage;
      } else {
        const dir = path.dirname(mainPath);
        const contentOverrides = new Map<string, string | null>([
          [path.join(dir, `${id}.islands.jsonl`), null],
          [path.join(dir, `${id}.archive.jsonl`), null],
        ]);
        for (const file of bundle.files) {
          if (file.kind !== 'main') {
            contentOverrides.set(file.path, file.bytes.toString('utf8'));
          }
        }
        const archivedEntries = await this.readArchivedEntries(id, mainPath, true, contentOverrides);
        completeLineage = archivedEntries.length === 0
          ? effectiveLineage
          : {
              ...effectiveLineage,
              entries: mergeFullLineageEntries(archivedEntries, effectiveLineage.entries),
            };
        if (effectiveExpectedFilterHash !== undefined) {
          const actualFilterHash = conversationIdentityFilterHash(
            createConversationPageIdentityFilter(completeLineage),
          );
          if (actualFilterHash !== effectiveExpectedFilterHash) {
            throw new SessionReadError(
              'data_changed',
              `Archived sidecar changed between main write and Conversation page cache certification for ${id}.`,
            );
          }
        }
      }
      const history = applyConfirmedIdentityRepairs(
        buildSessionConversationHistory(completeLineage, bundle.sourceRevision),
        completeLineage, id, effectiveRecords,
      );
      if (await refreshConversationPageCache(
        mainPath,
        bundle.boundaryRevision,
        bundle.sourceRevisionState,
        history,
        completeLineage,
        effectiveRuntimeInfo,
      )) return true;
      await writeConversationPageCache(
        mainPath,
        bundle.boundaryRevision,
        bundle.sourceRevisionState,
        history,
        completeLineage,
        effectiveRuntimeInfo,
        SESSION_CONVERSATION_CACHE_CHUNK_BYTES,
      );
      return true;
    } catch (error: unknown) {
      try {
        await removeConversationPageCache(mainPath);
      } catch (cleanupError: unknown) {
        reportStorageDiagnostic(
          'warn',
          `Unable to invalidate Conversation page cache for ${id}.`,
          new AggregateError([error, cleanupError]),
        );
        return false;
      }
      reportStorageDiagnostic(
        'warn',
        `Unable to prepare Conversation pages for ${id}; reads will use the canonical fallback.`,
        error,
      );
      return false;
    }
  }

  private async updateConversationCacheAfterAppend(
    id: string,
    mainPath: string,
    priorBoundary: StableSessionBundleBoundarySnapshot,
    priorActiveEntryId: string | null | undefined,
    appendedLineageEntries: readonly KodaXSessionEntry[],
    activeEntryId: string | null,
    appendedContent: string,
    priorManifest?: Awaited<ReturnType<typeof readConversationPageCacheManifest>>,
  ): Promise<void> {
    try {
      const manifest = priorManifest ?? await readConversationPageCacheManifest(mainPath);
      const projected = manifest?.boundaryRevision === priorBoundary.revision
          ? canAppendConversationPageCache(
            manifest,
            priorActiveEntryId,
            appendedLineageEntries,
            activeEntryId,
          )
        : undefined;
      if (manifest === undefined || projected === undefined) {
        if (manifest !== undefined) await removeConversationPageCache(mainPath);
        return;
      }
      const sourceRevisionState = extendSessionMainSourceRevisionState(
        manifest.sourceRevisionState,
        path.relative(this.sessionsDir, mainPath).replace(/\\/g, '/'),
        Buffer.from(appendedContent, 'utf8'),
      );
      if (sourceRevisionState === undefined) {
        await removeConversationPageCache(mainPath);
        return;
      }
      const boundary = await readStableSessionBundleBoundarySnapshotAtPath(
        this.sessionsDir,
        id,
        mainPath,
        true,
      );
      if (!isExpectedAppendBoundaryTransition(
        priorBoundary,
        boundary,
        Buffer.byteLength(appendedContent, 'utf8'),
      )) {
        await removeConversationPageCache(mainPath);
        return;
      }
      await appendConversationPageCache(
        mainPath,
        manifest,
        boundary.revision,
        sourceRevisionState,
        projected,
        appendedLineageEntries,
        activeEntryId,
      );
    } catch (error: unknown) {
      reportStorageDiagnostic(
        'warn',
        `Unable to extend Conversation page cache for ${id}; invalidating it.`,
        error,
      );
      try {
        await removeConversationPageCache(mainPath);
      } catch (cleanupError: unknown) {
        reportStorageDiagnostic(
          'warn',
          `Unable to invalidate Conversation page cache for ${id}.`,
          new AggregateError([error, cleanupError]),
        );
      }
    }
  }

  private hasPendingErrorRecovery(
    id: string,
    filePath: string,
    errorMetadata: SessionData['errorMetadata'],
  ): boolean {
    return filePath !== this.legacyFlatPath(id)
      && (errorMetadata?.consecutiveErrors ?? 0) > 0;
  }

  private recordGoalStateCache(
    id: string,
    filePath: string,
    mainIdentity: StableFileIdentity | undefined,
    data: Pick<SessionData, 'lineage' | 'errorMetadata'>,
  ): void {
    if (mainIdentity === undefined || this.hasPendingErrorRecovery(id, filePath, data.errorMetadata)) {
      this.goalStateCache.delete(id);
      return;
    }
    this.goalStateCache.set(id, {
      filePath,
      mainIdentity,
      goal: cloneGoalFromLineage(data.lineage),
    });
  }

  private async tryStatArchiveSidecarIdentities(
    id: string,
    mainPath: string,
    context: string,
  ): Promise<ArchiveSidecarIdentities | undefined> {
    try {
      return await statArchiveSidecarIdentities(id, mainPath);
    } catch (error: unknown) {
      if (!isTransientBoundaryProbeError(error)) throw error;
      reportStorageDiagnostic(
        'warn',
        `Unable to stat archived sidecars for ${id} (${context}).`,
        error,
      );
      return undefined;
    }
  }

  private async readBundleBoundaryOrWarn(
    id: string,
    filePath: string,
    context: string,
    bestEffortPostWrite = false,
  ): Promise<StableSessionBundleBoundarySnapshot | undefined> {
    try {
      return await readStableSessionBundleBoundarySnapshotAtPath(
        this.sessionsDir,
        id,
        filePath,
        true,
      );
    } catch (error: unknown) {
      if (
        !bestEffortPostWrite
        && (error instanceof SessionReadError || !isTransientBoundaryProbeError(error))
      ) {
        throw error;
      }
      reportStorageDiagnostic(
        'warn',
        `Unable to witness Session bundle boundary for ${id} (${context}).`,
        error,
      );
      return undefined;
    }
  }

  private async captureCleanArchiveBoundary(
    id: string,
    filePath: string,
    lineage: KodaXSessionLineage | undefined,
    expectedSidecars?: ArchiveSidecarIdentities,
  ): Promise<void> {
    if (lineage === undefined || lineage.entries.some(isCompactedPlaceholder)) {
      this.cleanArchiveBoundaries.delete(id);
      return;
    }
    const boundary = await this.readBundleBoundaryOrWarn(id, filePath, 'clean archive witness', true);
    if (
      boundary === undefined
      || (expectedSidecars !== undefined
        && !sameArchiveSidecarIdentities(expectedSidecars, extractSidecarIdentities(boundary)))
    ) {
      this.cleanArchiveBoundaries.delete(id);
      return;
    }
    this.cleanArchiveBoundaries.set(id, { filePath, boundaryRevision: boundary.revision });
  }

  /**
   * Only reuse the actual prefix from the locked read, never caller-supplied ids.
   * Discovery reads head + last record, so fold prior UI updates into the head
   * once before resuming incremental saves.
   */
  private async prepareSnapshotAppend(
    id: string,
    prior: ResolvedSessionSnapshot,
    data: SessionData,
    precomputedBoundary?: StableSessionBundleBoundarySnapshot,
  ): Promise<SnapshotAppend | undefined> {
    const previous = prior.data;
    const before = previous.lineage;
    const next = data.lineage;
    const uiHistoryNeedsFold = Boolean(
      prior.hasFullUiHistoryUpdate
      || (prior.uiHistoryAppendBytes ?? 0) > UI_HISTORY_APPEND_LIMIT_BYTES,
    );
    if (!before || !next || !prior.mainIdentity || !prior.lineageIdentityFilterHash || uiHistoryNeedsFold
      || next.entries.length <= before.entries.length
      || before.version !== next.version
      || before.entries.some((entry, i) => entry !== next.entries[i])
      || !hasSameSnapshotMetadata(previous, data)) return;

    const tail = next.entries.slice(before.entries.length);
    const manifest = await readConversationPageCacheManifest(prior.filePath).catch((error: unknown) => {
      reportStorageDiagnostic('warn', `Unable to read Conversation cache for ${id}; saving full snapshot.`, error);
      return undefined;
    });
    if (!manifest || !hasCompleteIdentityFilterWitness(
      manifest.identityFilter,
      prior.lineageIdentityFilterHash,
      extractArchiveMarkerIds(before),
    )
      || manifest.status !== 'resolved' || manifest.activeEntryId !== before.activeEntryId
      || !isLinearPreparedMessageTail(before.activeEntryId, tail, next.activeEntryId, manifest.identityFilter)) return;
    const boundary = precomputedBoundary
      ?? await this.readBundleBoundaryOrWarn(id, prior.filePath, 'snapshot append boundary');
    if (boundary === undefined) return;
    const boundaryMain = boundary.identities[0];
    if (boundaryMain === null || boundaryMain === undefined || !sameStableFileIdentity(boundaryMain, prior.mainIdentity)) {
      throw new SessionReadError(
        'data_changed',
        `Session main file changed before snapshot append for ${id}.`,
      );
    }
    if (boundary.revision !== manifest.boundaryRevision) return;

    return {
      boundary,
      tail,
      previousActive: before.activeEntryId,
      manifest,
      identity: prior.mainIdentity,
      ...(prior.uiHistoryAppendBytes ? { uiHistoryAppendBytes: prior.uiHistoryAppendBytes } : {}),
    };
  }

  private async writeSessionInternal(
    id: string,
    data: SessionData,
    options: SessionWriteOptions,
  ): Promise<string> {
    const { createdAt, exactTargetPath, expectedMainIdentity, verifiedTopology = this.verifiedLocationTopology(id),
      conversationLineage, verifiedArchiveSidecars, canonicalObserver, append } = options;
    const dir = exactTargetPath
      ? path.dirname(exactTargetPath)
      : this.resolveWriteDir(id, data);
    const targetPath = exactTargetPath ?? path.join(dir, `${id}.jsonl`);
    const projectDir = path.basename(dir) === 'archived' ? path.dirname(dir) : dir;
    const nextProjectIdentity = deriveProjectKeyFromData(data);
    const cachedCanonicalRoot = this.appendState.get(id)?.projectCanonicalRoot;
    if (
      exactTargetPath !== undefined
      && cachedCanonicalRoot !== undefined
      && nextProjectIdentity.canonicalRoot !== null
      && cachedCanonicalRoot !== nextProjectIdentity.canonicalRoot
    ) {
      throw new SessionReadError(
        'data_changed',
        `Refusing to move Session ${id} across cached project identities`,
      );
    }
    await fs.mkdir(dir, { recursive: true });
    await this.ensureProjectJson(projectDir, nextProjectIdentity, targetPath);
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${sessionTempSequence++}.tmp`;
    const lineage = data.lineage ?? createSessionLineage(data.messages);
    const completeIdentityFilter = append
      ? extendConversationPageIdentityFilter(append.manifest.identityFilter, append.tail)
      : conversationLineage && createConversationPageIdentityFilter(conversationLineage);
    const completeIdentityFilterHash = completeIdentityFilter === undefined
      ? undefined
      : conversationIdentityFilterHash(completeIdentityFilter);
    const meta = createSessionMeta(
      id,
      data,
      lineage,
      createdAt,
      completeIdentityFilterHash,
    );
    const resumeProjectDir = resumeIndexProjectDir(targetPath);
    const targetsActiveSession = path.basename(path.dirname(targetPath)) !== 'archived';
    const resumeItemCount = countResumableSessionItems(
      meta.activeMessageCount ?? 0,
      meta.uiHistory,
    );
    const resumable = targetsActiveSession
      && meta.scope !== 'managed-task-worker'
      && resumeItemCount > 0;
    const resumeEntry = createResumeIndexEntry(
      id,
      meta.title,
      resumeItemCount,
      meta.createdAt,
      meta.runtimeInfo?.surface,
      meta.lastMessageAt,
    );
    if (resumable) {
      try {
        await prepareResumeIndexEntry(resumeProjectDir, resumeEntry);
      } catch (error: unknown) {
        reportStorageDiagnostic('warn', `Unable to prepare the resume index for ${id}.`, error);
      }
    }
    const changesLocation = !fsSync.existsSync(targetPath);
    if (changesLocation && expectedMainIdentity !== undefined) {
      throw new SessionReadError(
        'data_changed',
        `Session main file disappeared before write for ${id}.`,
      );
    }
    this.syncedMainIdentities.delete(id);
    const appendCommit = !changesLocation && append
      ? await appendSnapshot(targetPath, append, meta)
      : undefined;
    const appendedContent = appendCommit?.content;
    const verifyExpectedMainBeforeCommit = expectedMainIdentity === undefined
      ? undefined
      : async (): Promise<void> => {
          const currentMain = await statStableFileIdentity(targetPath);
          if (currentMain === null || !sameStableFileIdentity(currentMain, expectedMainIdentity)) {
            throw new SessionReadError(
              'data_changed',
              `Session main file changed before commit for ${id}.`,
            );
          }
        };
    let writtenTempIdentity: StableFileIdentity | undefined;
    const write = async (): Promise<void> => {
      try {
        canonicalObserver?.beginTiming('tempWrite');
        const tempWriteStartedAt = performance.now();
        const handle = await fs.open(tempPath, 'w');
        try {
          try {
            await handle.write(JSON.stringify(meta) + '\n');
            for (const entry of lineage.entries) {
              await handle.write(JSON.stringify(toLineageEntryLine(entry)) + '\n');
            }
            for (const entry of (data.artifactLedger ?? [])) {
              await handle.write(JSON.stringify(toArtifactLedgerLine(entry)) + '\n');
            }
            for (const record of (data.extensionRecords ?? [])) {
              await handle.write(JSON.stringify(toExtensionRecordLine(record)) + '\n');
            }
          } finally {
            canonicalObserver?.recordTiming('tempWrite', elapsedMs(tempWriteStartedAt));
          }
          canonicalObserver?.beginTiming('fsync');
          const fsyncStartedAt = performance.now();
          try {
            await handle.sync();
            writtenTempIdentity = stableFileIdentity(await handle.stat({ bigint: true }));
          } finally {
            canonicalObserver?.recordTiming('fsync', elapsedMs(fsyncStartedAt));
          }
        } finally {
          await handle.close();
        }
        if (verifyExpectedMainBeforeCommit !== undefined) {
          await verifyExpectedMainBeforeCommit();
        }
        canonicalObserver?.beginTiming('rename');
        canonicalObserver?.beforeCommit();
        const renameStartedAt = performance.now();
        try {
          await replaceFileWithRetry(tempPath, targetPath, verifyExpectedMainBeforeCommit);
        } finally {
          canonicalObserver?.recordTiming('rename', elapsedMs(renameStartedAt));
        }
        canonicalObserver?.afterCommit();
      } finally {
        if (fsSync.existsSync(tempPath)) {
          await fs.unlink(tempPath).catch(() => undefined);
        }
      }
    };
    if (changesLocation) {
      canonicalObserver?.beginTiming('topology');
      const topologyStartedAt = performance.now();
      let topologyRecorded = false;
      try {
        await this.withSessionLocationTopologyChange(write, () => {
          topologyRecorded = true;
          canonicalObserver?.recordTiming('topology', elapsedMs(topologyStartedAt));
        });
      } finally {
        if (!topologyRecorded) {
          canonicalObserver?.recordTiming('topology', elapsedMs(topologyStartedAt));
        }
      }
    } else if (appendedContent === undefined) {
      await write();
    }
    const postRenameIdentity = appendCommit !== undefined
      ? appendCommit.committedIdentity
      : await statStableFileIdentity(targetPath);
    const matchesWrittenTemp = writtenTempIdentity === undefined
      || (
        postRenameIdentity !== null
        && postRenameIdentity.dev === writtenTempIdentity.dev
        && postRenameIdentity.ino === writtenTempIdentity.ino
        && postRenameIdentity.size === writtenTempIdentity.size
        && postRenameIdentity.mtimeNs === writtenTempIdentity.mtimeNs
      );
    const syncedIdentity = postRenameIdentity !== null && matchesWrittenTemp
      ? postRenameIdentity
      : null;
    if (syncedIdentity !== null) {
      this.syncedMainIdentities.set(id, { filePath: targetPath, identity: syncedIdentity });
    } else {
      this.syncedMainIdentities.delete(id);
    }
    try {
      await commitResumeIndexEntry(
        resumeProjectDir,
        resumeEntry,
        resumable,
      );
      this.staleResumeIndexSessions.delete(id);
    } catch (error: unknown) {
      reportStorageDiagnostic('warn', `Unable to refresh the resume index for ${id}.`, error);
    }
    let cacheCertified = true;
    if (append && appendedContent !== undefined) {
      await this.updateConversationCacheAfterAppend(id, targetPath, append.boundary,
        append.previousActive, append.tail, lineage.activeEntryId, appendedContent, append.manifest);
    } else if (conversationLineage === undefined) {
      // Without an explicit complete lineage, rebuilding from the main file
      // alone could omit archived-sidecar identities and incorrectly authorize
      // a later prepared tail. The next exact full merge rebuilds the cache.
      cacheCertified = false;
      await removeConversationPageCache(targetPath);
    } else {
      cacheCertified = await this.rebuildConversationCache(
        id,
        targetPath,
        verifiedArchiveSidecars !== undefined ? conversationLineage : lineage,
        data.runtimeInfo,
        data.extensionRecords,
        verifiedArchiveSidecars,
        completeIdentityFilterHash,
      );
    }
    const knownMainPaths = [targetPath];
    const legacy = this.legacyFlatPath(id);
    if (legacy !== targetPath && fsSync.existsSync(legacy)) {
      knownMainPaths.push(legacy);
    }
    const currentTopology = this.readSessionTopologyIdentitySync(id);
    const globallyVerified = verifiedTopology !== undefined
      && currentTopology !== undefined;
    this.verifiedLocationMisses.delete(id);
    this.sessionLocations.set(id, knownMainPaths.length === 1
      ? {
          kind: 'located',
          filePath: targetPath,
          globallyVerified,
          ...(globallyVerified
            ? { topologyIdentity: currentTopology }
            : {}),
        }
      : { kind: 'ambiguous', filePaths: knownMainPaths.sort() });
    if (!cacheCertified || completeIdentityFilterHash === undefined) {
      this.lineageIdentityFilterHashes.delete(id);
    } else {
      this.lineageIdentityFilterHashes.set(id, completeIdentityFilterHash);
    }
    this.createdAts.set(id, meta.createdAt);
    return targetPath;
  }

  /**
   * When a Session was first saved, once this storage has written or read it.
   * Loaded Session data leaves the time out, so that a Session made from
   * another's data does not take the other's time.
   */
  knownCreatedAt(id: string): string | undefined {
    return this.createdAts.get(id);
  }

  private async appendUnsyncedMainFile(id: string, filePath: string, content: string): Promise<void> {
    this.syncedMainIdentities.delete(id);
    await fs.appendFile(filePath, content, 'utf-8');
  }

  /**
   * Recover interrupted tool calls inside an already-held `serializedWrite(id)`
   * lock when the persisted session recorded consecutive errors and has no
   * durable active Actor owner or in-flight turn.
   */
  private async recoverIncompleteToolCallsLocked(
    id: string,
    latest: ResolvedSessionSnapshot,
  ): Promise<{ readonly data: SessionData; readonly recovered: boolean }> {
    const actorSnapshot = latest.data.actorSnapshot;
    if (
      latest.filePath === this.legacyFlatPath(id)
      || (actorSnapshot?.schemaVersion === 2 && actorSnapshot.owner !== undefined)
      || actorSnapshot?.turns.some(
        (turn) => turn.state === 'accepted' || turn.state === 'running',
      )
      || !latest.data.errorMetadata?.consecutiveErrors
      || latest.data.errorMetadata.consecutiveErrors <= 0
    ) {
      return { data: latest.data, recovered: false };
    }
    const cleaned = cleanupIncompleteToolCalls(latest.data.messages);
    if (cleaned === latest.data.messages) {
      return { data: latest.data, recovered: false };
    }
    const next: SessionData = {
      ...latest.data,
      messages: cleaned,
      errorMetadata: {
        ...latest.data.errorMetadata,
        consecutiveErrors: 0,
      },
      lineage: createSessionLineage(cleaned, latest.data.lineage),
    };
    const priorPath = latest.data.lineage ? getSessionLineagePath(latest.data.lineage) : [];
    const priorVisible = new Set(priorPath.map(entry => entry.id));
    const cleanedVisible = new Set(getSessionLineagePath(next.lineage!).map(entry => entry.id));
    const priorActiveId = latest.data.lineage?.activeEntryId ?? null;
    const linearExtension = priorActiveId !== null && cleanedVisible.has(priorActiveId);
    let lastAssistantMessageIndex = -1;
    for (let i = cleaned.length - 1; i >= 0; i -= 1) {
      if (cleaned[i]?.role === 'assistant') {
        lastAssistantMessageIndex = i;
        break;
      }
    }
    const synthesizedInterruptedTail = lastAssistantMessageIndex !== -1
      && hasSyntheticInterruptedToolResult(cleaned.slice(lastAssistantMessageIndex + 1));
    const interruptedAssistantEntryId = synthesizedInterruptedTail
      ? [...priorPath].reverse().find(
          (entry) => entry.type === 'message' && entry.message.role === 'assistant',
        )?.id
      : undefined;
    const receipts = latest.data.extensionRecords ?? [];
    const recoveredImages = receipts.flatMap(record => {
      const observation = readVisualObservationRecord(record);
      const source = observation?.source;
      if (!observation || observation.ownerId !== id || !source?.cellId || !priorVisible.has(observation.originEntryId)) return [];
      const belongsToRecoveredCall =
        (interruptedAssistantEntryId !== undefined && observation.originEntryId === interruptedAssistantEntryId)
        || !cleanedVisible.has(observation.originEntryId);
      if (!belongsToRecoveredCall) return [];
      return receipts.some(candidate => {
        const value = candidate.data;
        return candidate.extensionId === 'kodax.script' && candidate.type === 'call.settled'
          && value && typeof value === 'object' && !Array.isArray(value) && value.cellId === source.cellId && value.runId === source.runId
          && value.data && typeof value.data === 'object' && !Array.isArray(value.data) && value.data.id === source.leafReceiptId;
      }) ? [observation.observationId] : [];
    });
    if (recoveredImages.length && next.lineage!.activeEntryId && priorActiveId) {
      const witnessSummary = 'Interrupted Script has committed historical image evidence. Use visual_history to recall it; do not replay settled leaves.';
      const witnessDetails = { visualRecoveryObservationIds: recoveredImages };
      const recoveredLineage = linearExtension
        ? null
        : setSessionLineageActiveEntry(
            { ...next.lineage!, activeEntryId: priorActiveId },
            next.lineage!.activeEntryId,
            { summarizeCurrentBranch: true },
          );
      const witness = recoveredLineage?.entries.find(entry => entry.id === recoveredLineage.activeEntryId);
      if (recoveredLineage && witness?.type === 'branch_summary') {
        witness.summary = witnessSummary;
        witness.details = witnessDetails;
        next.lineage = recoveredLineage;
      } else {
        // Under 1A retain+synthesize, next.lineage may extend linearly from
        // priorActiveId (or otherwise have no abandoned branch entries), so
        // append the canonical branch_summary witness directly onto the active path.
        const summaryEntryId = `entry_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const summaryEntry: KodaXSessionEntry = {
          type: 'branch_summary',
          id: summaryEntryId,
          parentId: next.lineage!.activeEntryId,
          timestamp: new Date().toISOString(),
          logicalId: summaryEntryId,
          fromId: priorActiveId,
          summary: witnessSummary,
          details: witnessDetails,
        };
        next.lineage = {
          version: 2,
          activeEntryId: summaryEntry.id,
          entries: [...next.lineage!.entries, summaryEntry],
        };
      }
      next.messages = getSessionMessagesFromLineage(next.lineage);
    }
    const completeLineage = await this.completeConversationLineage(
      id,
      latest.filePath,
      next.lineage!,
    );
    const targetPath = await this.writeSessionInternal(id, next, {
      createdAt: latest.createdAt,
      exactTargetPath: latest.filePath,
      expectedMainIdentity: latest.mainIdentity,
      conversationLineage: completeLineage,
    });
    await this.syncAppendStateFromFile(id, next, targetPath);
    return { data: next, recovered: true };
  }

  // ── Merge helper ──
  // Reads existing session, merges omitted fields (extensionState, runtimeInfo,
  // etc.), then appends a proven linear tail or streams a full snapshot. Used by save() and
  // appendSessionDelta fallback so that partially-populated data from
  // InkREPL.persistContextState never overwrites already-persisted fields.
  private async mergeAndWriteInternal(
    id: string,
    data: SessionData,
    options: {
      /** The runtimeInfo was read under the write lock and changed on purpose, so it may replace the Host-owned fields it names. */
      readonly authoritativeRuntimeInfo?: boolean;
      /** Locked read already completed by the caller inside the same serializedWrite(). */
      readonly preloadedExisting?: ResolvedSessionSnapshot;
    } = {},
  ): Promise<void> {
    const { authoritativeRuntimeInfo = false, preloadedExisting } = options;
    const existing = preloadedExisting ?? await this.readSession(id);
    if (existing?.fileChangedDuringRead) {
      throw new SessionReadError(
        'data_changed',
        `Session main file changed during locked read for ${id}.`,
      );
    }
    const verifiedTopology = existing === null
      ? this.verifiedMissingLocationTopology(id)
      : this.verifiedLocationTopology(id);
    const existingTitleSource = existing?.data.runtimeInfo?.titleSource;
    const preserveAuthoritativeTitle = !authoritativeRuntimeInfo
      && existing !== null
      && (existingTitleSource === 'generated' || existingTitleSource === 'custom');
    const merged: SessionData = {
      ...data,
      ...(preserveAuthoritativeTitle ? { title: existing.data.title } : {}),
      lastMessageAt: existing?.data.lastMessageAt ?? data.lastMessageAt,
      scope: data.scope ?? existing?.data.scope ?? 'user',
      uiHistory: data.uiHistory ?? existing?.data.uiHistory,
      extensionState: data.extensionState ?? existing?.data.extensionState,
      artifactLedger: data.artifactLedger ?? existing?.data.artifactLedger,
      // Actor state has one writer: saveActorSnapshot's revision CAS. A stale
      // full Session snapshot must never replace a newer owner/revision.
      actorSnapshot: existing?.data.actorSnapshot ?? data.actorSnapshot,
      extensionRecords: mergeVisualSessionRecords(existing?.data.extensionRecords,
        mergeConfirmedIdentityRepairRecords(id, existing?.data.extensionRecords, data.extensionRecords)),
      runtimeInfo: data.runtimeInfo === undefined
        ? existing?.data.runtimeInfo
        : {
            ...data.runtimeInfo,
            ...(existing?.data.runtimeInfo?.sessionPromotion?.sessionId !== id ? {} : {
              sessionPromotion: existing.data.runtimeInfo.sessionPromotion,
            }),
            // The creation receipt is written once; no later snapshot carries it.
            ...(existing?.data.runtimeInfo?.creationRequest !== undefined
              ? { creationRequest: existing.data.runtimeInfo.creationRequest } : {}),
            // The policy binds every later Run; a snapshot written by one of them cannot drop or replace it.
            ...(!authoritativeRuntimeInfo && existing?.data.runtimeInfo?.policy !== undefined
              ? { policy: existing.data.runtimeInfo.policy } : {}),
            // Generated and custom titles are Host-owned and survive stale Turn snapshots.
            ...(!authoritativeRuntimeInfo && existingTitleSource !== undefined
              ? { titleSource: existingTitleSource } : {}),
            // Execution snapshots cannot change the Host-owned Session lifetime or cache affinity.
            ...(existing?.data.runtimeInfo?.temporary === true ? { temporary: true } : {}),
            ...(existing?.data.runtimeInfo?.cacheAffinityKey !== undefined
              ? { cacheAffinityKey: existing.data.runtimeInfo.cacheAffinityKey } : {}),
            // First admission is permanent, including stale execution snapshots.
            ...(existing?.data.runtimeInfo?.workModeLocked === true ? { workModeLocked: true } : {}),
            ...(!authoritativeRuntimeInfo
              && existing?.data.runtimeInfo?.sandboxWorktreeRoots !== undefined
              ? {
                  sandboxWorktreeRoots:
                    existing.data.runtimeInfo.sandboxWorktreeRoots,
                }
              : {}),
          },
      // Full snapshots use own-property presence as a three-state contract:
      // omitted preserves a partial writer's value, an object records a
      // failure, and explicit undefined clears stale crash metadata after a
      // later successful Turn.
      errorMetadata: Object.prototype.hasOwnProperty.call(data, 'errorMetadata')
        ? data.errorMetadata
        : existing?.data.errorMetadata,
      tag: existing?.data.runtimeInfo?.sessionPromotion?.sessionId === id
        ? existing.data.runtimeInfo.sessionPromotion.tag : data.tag ?? existing?.data.tag,
      // FEATURE_173 no-regress guard — a lineage-less snapshot whose messages
      // are a prefix of the persisted active path reuses the existing lineage
      // instead of regressing `activeEntryId` (the dual-writer corruption).
      lineage: resolveSnapshotLineage(data, existing?.data.lineage),
    };
    if (this.isDraft(id) && !merged.messages.some(message => message.role === 'user'
      && (typeof message.content === 'string' ? message.content.trim().length > 0
        : message.content.some(block => block.type === 'image' || block.type === 'video' || (block.type === 'text' && block.text.trim().length > 0))))) {
      this.drafts.set(id, structuredClone(merged));
      return;
    }
    if (existing !== null) {
      const existingIdentity = deriveProjectKeyFromData(existing.data);
      const nextIdentity = deriveProjectKeyFromData(merged);
      if (
        existingIdentity.canonicalRoot !== null
        && nextIdentity.canonicalRoot !== null
        && existingIdentity.canonicalRoot !== nextIdentity.canonicalRoot
      ) {
        throw new SessionReadError(
          'data_changed',
          `Refusing to move Session ${id} across project identities during an in-place save`,
        );
      }
    }
    const cleanWitness = existing !== null && !this.isDraft(id)
      ? this.cleanArchiveBoundaries.get(id)
      : undefined;
    let verifiedCurrentBoundary: StableSessionBundleBoundarySnapshot | undefined;
    let preArchiveSidecars: ArchiveSidecarIdentities | undefined;
    let skippedArchiveRead = false;
    let reconciledLineage: KodaXSessionLineage;
    let archiveResult: ReturnType<typeof archiveOldIslands>;
    if (
      cleanWitness !== undefined
      && existing !== null
      && existing.data.lineage !== undefined
      && data.lineage === undefined
      && cleanWitness.filePath === existing.filePath
      && isLinearLineageExtension(existing.data.lineage, merged.lineage!)
      && !existing.data.lineage.entries.some(isCompactedPlaceholder)
    ) {
      const currentBoundary = await this.readBundleBoundaryOrWarn(
        id,
        existing.filePath,
        'clean archive skip',
      );
      if (
        currentBoundary !== undefined
        && existing.mainIdentity !== undefined
        && (
          currentBoundary.identities[0] === null
          || currentBoundary.identities[0] === undefined
          || !sameStableFileIdentity(currentBoundary.identities[0], existing.mainIdentity)
        )
      ) {
        throw new SessionReadError(
          'data_changed',
          `Session main file changed before snapshot save for ${id}.`,
        );
      }
      if (currentBoundary !== undefined && currentBoundary.revision === cleanWitness.boundaryRevision) {
        const fastArchiveResult = archiveOldIslands(merged.lineage!);
        if (fastArchiveResult.archivedEntries.length === 0) {
          verifiedCurrentBoundary = currentBoundary;
          reconciledLineage = merged.lineage!;
          archiveResult = fastArchiveResult;
          skippedArchiveRead = true;
        }
      }
    }
    if (!skippedArchiveRead) {
      preArchiveSidecars = existing !== null
        ? await this.tryStatArchiveSidecarIdentities(id, existing.filePath, 'pre-archive read')
        : undefined;
      const archivedRecords = await this.readArchivedEntries(
        id,
        existing?.filePath,
        false,
        undefined,
        existing !== null ? (preArchiveSidecars ?? null) : undefined,
      );
      reconciledLineage = reconcileCompactionLineage(
        merged.lineage!,
        existing?.data.lineage,
        archivedRecords,
      );
      archiveResult = archiveOldIslands(reconciledLineage);
      await this.appendIslandArchive(
        id,
        merged,
        archiveResult.archivedEntries,
        archiveResult.archiveBatchId,
        reconciledLineage.entries,
        existing?.filePath,
      );
    }
    const persisted: SessionData = { ...merged, lineage: archiveResult!.slimmedLineage,
      lastMessageAt: latestSessionMessageAt(reconciledLineage!.entries, merged.lastMessageAt) };
    if (
      existing !== null
      && !this.isDraft(id)
      && archiveResult!.archivedEntries.length === 0
      && canSkipUnchangedSnapshot(existing, persisted, data.lineage !== undefined)
    ) {
      const synced = this.syncedMainIdentities.get(id);
      const alreadySynced = synced !== undefined
        && synced.filePath === existing.filePath
        && sameStableFileIdentity(synced.identity, existing.mainIdentity!);
      const syncedIdentity = alreadySynced
        ? existing.mainIdentity!
        : await syncExistingSessionFile(existing.filePath, existing.mainIdentity!);
      if (syncedIdentity !== undefined) {
        if (!alreadySynced) {
          this.syncedMainIdentities.set(id, { filePath: existing.filePath, identity: syncedIdentity });
        }
        const cached = this.appendState.get(id);
        const hasMatchingWitness = cached?.filePath === existing.filePath
          && cached.mainIdentity !== undefined
          && sameStableFileIdentity(cached.mainIdentity, syncedIdentity);
        if (!hasMatchingWitness) {
          await this.syncAppendStateFromFile(
            id,
            { ...merged, lineage: reconciledLineage! },
            existing.filePath,
            undefined,
            existing.uiHistoryAppendBytes,
          );
        }
        if (
          !skippedArchiveRead
          && preArchiveSidecars !== undefined
          && existing.data.lineage !== undefined
          && reconciledLineage!.entries.length === existing.data.lineage.entries.length
        ) {
          await this.captureCleanArchiveBoundary(id, existing.filePath, persisted.lineage, preArchiveSidecars);
        }
        this.recordGoalStateCache(id, existing.filePath, syncedIdentity, persisted);
        return;
      }
    }
    const writeTargetPath = existing?.filePath ?? this.writeFilePath(id, persisted);
    const append = existing && !data.lineage && !authoritativeRuntimeInfo && !this.isDraft(id)
      && archiveResult!.archivedEntries.length === 0
      ? await this.prepareSnapshotAppend(id, existing, persisted, verifiedCurrentBoundary)
      : undefined;
    let conversationLineage: KodaXSessionLineage | undefined = reconciledLineage!;
    let verifiedArchiveSidecars: ArchiveSidecarIdentities | undefined;
    if (append === undefined) {
      // Build the canonical complete lineage strictly from archived sidecars +
      // main entries (including any newly generated archive_marker) so
      // main.lineageIdentityFilterHash and manifest.identityFilter always hash
      // the exact same verified identity set. If a sidecar has corrupt or
      // unsupported records, or changes / cannot be witnessed during validation,
      // withhold cache certification and filter authority while still saving main.
      try {
        const beforeStrictSidecars = await this.tryStatArchiveSidecarIdentities(
          id,
          writeTargetPath,
          'strict archive read',
        );
        const strictArchivedRecords = await this.readArchivedEntries(id, writeTargetPath, true);
        const afterStrictSidecars = beforeStrictSidecars === undefined
          ? undefined
          : await this.tryStatArchiveSidecarIdentities(id, writeTargetPath, 'post-strict archive read');
        if (
          beforeStrictSidecars === undefined
          || afterStrictSidecars === undefined
          || !sameArchiveSidecarIdentities(beforeStrictSidecars, afterStrictSidecars)
        ) {
          reportStorageDiagnostic(
            'warn',
            `Archived sidecar for ${id} could not be witnessed stably during strict validation; withholding Conversation cache certification.`,
          );
          conversationLineage = undefined;
          verifiedArchiveSidecars = undefined;
        } else {
          conversationLineage = strictArchivedRecords.length === 0
            ? archiveResult!.slimmedLineage
            : {
                ...archiveResult!.slimmedLineage,
                entries: mergeFullLineageEntries(strictArchivedRecords, archiveResult!.slimmedLineage.entries),
              };
          verifiedArchiveSidecars = beforeStrictSidecars;
        }
      } catch (error: unknown) {
        if (!(error instanceof SessionReadError)
          || (error.code !== 'version_incompatible' && error.code !== 'data_corrupt')) {
          throw error;
        }
        reportStorageDiagnostic(
          'warn',
          `Archived sidecar for ${id} failed strict validation; withholding Conversation cache certification.`,
          error,
        );
        conversationLineage = undefined;
        verifiedArchiveSidecars = undefined;
      }
      if (existing !== null && existing.mainIdentity !== undefined && !this.isDraft(id)) {
        const preWriteMain = await statStableFileIdentity(existing.filePath);
        if (preWriteMain === null || !sameStableFileIdentity(preWriteMain, existing.mainIdentity)) {
          throw new SessionReadError(
            'data_changed',
            `Session main file changed before full snapshot write for ${id}.`,
          );
        }
      }
    }
    const expectedMainIdentity = existing !== null && !this.isDraft(id) ? existing.mainIdentity : undefined;
    const targetPath = await this.writeSessionInternal(id, persisted, {
      createdAt: existing?.createdAt, exactTargetPath: existing?.filePath, expectedMainIdentity,
      verifiedTopology, conversationLineage, verifiedArchiveSidecars, append,
    });
    this.drafts.delete(id);
    const postWriteIdentity = await statStableFileIdentity(targetPath);
    const appendedInPlace = append !== undefined
      && postWriteIdentity !== null
      && postWriteIdentity.ino === append.identity.ino;
    const preservedUiHistoryAppendBytes = appendedInPlace
      ? append.uiHistoryAppendBytes
      : undefined;
    if (appendedInPlace) {
      await this.captureCleanArchiveBoundary(
        id,
        targetPath,
        persisted.lineage,
        extractSidecarIdentities(append.boundary),
      );
    } else if (verifiedArchiveSidecars !== undefined && this.lineageIdentityFilterHashes.has(id)) {
      await this.captureCleanArchiveBoundary(id, targetPath, persisted.lineage, verifiedArchiveSidecars);
    } else {
      this.cleanArchiveBoundaries.delete(id);
    }
    this.recordGoalStateCache(id, targetPath, postWriteIdentity ?? undefined, persisted);
    const verifiedSynced = this.syncedMainIdentities.get(id);
    const canCachePostWrite = postWriteIdentity !== null
      && verifiedSynced !== undefined
      && verifiedSynced.filePath === targetPath
      && sameStableFileIdentity(postWriteIdentity, verifiedSynced.identity);
    if (canCachePostWrite) {
      const persistedMessages = persisted.lineage
        ? getSessionMessagesFromLineage(persisted.lineage)
        : persisted.messages;
      this.setSessionReadCacheEntry(targetPath, postWriteIdentity, false, {
        createdAt: existing?.createdAt ?? this.createdAts.get(id),
        filePath: targetPath,
        ...(appendedInPlace && existing?.hasUiHistoryUpdate ? { hasUiHistoryUpdate: true as const } : {}),
        ...(appendedInPlace && existing?.hasFullUiHistoryUpdate ? { hasFullUiHistoryUpdate: true as const } : {}),
        ...(preservedUiHistoryAppendBytes !== undefined
          ? { uiHistoryAppendBytes: preservedUiHistoryAppendBytes }
          : {}),
        mainIdentity: postWriteIdentity,
        activeMessageCount: persistedMessages.length,
        ...(this.lineageIdentityFilterHashes.get(id) !== undefined
          ? { lineageIdentityFilterHash: this.lineageIdentityFilterHashes.get(id) }
          : {}),
        data: {
          ...persisted,
          messages: persistedMessages,
        },
      });
    } else {
      this.deleteSessionReadCacheEntry(targetPath);
    }
    // The caller continues with the unslimmed lineage. Keep its count as the
    // append watermark even though storage moved old entries to the sidecar.
    this.syncAppendState(
      id,
      { ...merged, lineage: reconciledLineage! },
      { filePath: targetPath, mainIdentity: postWriteIdentity ?? undefined },
      undefined,
      preservedUiHistoryAppendBytes,
      extractArchiveMarkerIds(persisted.lineage),
    );
  }

  // ── Phase 1: Append-only hot path ──
  // Full caller-owned snapshots take the exact canonical merge path. A
  // cross-process change is merged with the caller snapshot rather than
  // allowing either writer to silently discard the other's new branch.
  async appendSessionDelta(id: string, data: SessionData): Promise<void> {
    await this.serializedWrite(id, async () => {
      const cached = this.appendState.get(id);
      const latestMainIdentity = cached?.filePath === undefined
        ? null
        : await statStableFileIdentity(cached.filePath);
      const baselineChanged = cached !== undefined && (
        cached.mainIdentity === undefined
        || latestMainIdentity === null
        || !sameStableFileIdentity(cached.mainIdentity, latestMainIdentity)
      );
      if (!baselineChanged) {
        await this.mergeAndWriteInternal(id, data);
        return;
      }
      const latest = await this.readSession(id);
      await this.mergeAndWriteInternal(
        id,
        latest ? mergeConcurrentAppendData(data, latest.data) : data,
        { preloadedExisting: latest ?? undefined },
      );
    });
  }

  /** Register an operator-confirmed historical identity without rewriting audit entries. */
  async confirmIdentityAlias(
    id: string,
    input: SessionIdentityRepairInput,
    expectedOwnerId?: string,
  ): Promise<KodaXExtensionSessionRecord> {
    const request = structuredClone(input);
    const mainPath = await this.resolveSessionLocation(id, true);
    if (mainPath === null) throw new Error(`Session ${id} was not found.`);
    let result: KodaXExtensionSessionRecord | undefined;
    await this.serializedWrite(id, async () => {
      if (await this.resolveSessionLocation(id) !== mainPath) {
        throw new SessionReadError('data_changed', 'Session moved before identity confirmation.');
      }
      const snapshot = await this.readFullSnapshotAtPath(id, mainPath, undefined, true);
      if (snapshot?.lineage == null) throw new Error('Identity confirmation requires complete lineage.');
      this.assertActorFileOwner(snapshot.data.actorSnapshot, expectedOwnerId);
      if (snapshot.data.actorSnapshot?.turns.some((turn) => turn.state === 'accepted' || turn.state === 'running')) {
        throw new Error('Cannot confirm historical identity while a turn is active.');
      }
      const records = snapshot.data.extensionRecords ?? [];
      const record = buildConfirmedIdentityRepairRecord(id, request, snapshot.lineage, records);
      if (records.some((existing) => existing.id === record.id)) { result = record; return; }
      if (snapshot.sourceRevision !== request.expectedSourceRevision) {
        throw new SessionReadError('data_changed', 'Session changed before identity confirmation; reload before retrying.');
      }
      await this.appendIdentityRepairRecord(mainPath, record);
      result = record;
      this.appendState.delete(id);
      this.syncedMainIdentities.delete(id);
      // Never stamp an unchanged projection with the new source revision.
      try { await removeConversationPageCache(mainPath); }
      catch (error: unknown) { reportStorageDiagnostic('warn', `Unable to remove stale Conversation cache for ${id}.`, error); }
    });
    if (result === undefined) throw new Error('Identity confirmation did not commit.');
    return result;
  }

  private async appendIdentityRepairRecord(mainPath: string, record: KodaXExtensionSessionRecord): Promise<void> {
    const original = await fs.readFile(mainPath);
    const suffix = `${original.at(-1) === 10 ? '' : '\n'}${JSON.stringify(toExtensionRecordLine(record))}\n`;
    const temporary = `${mainPath}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, 'wx');
      try { await handle.writeFile(Buffer.concat([original, Buffer.from(suffix)])); await handle.sync(); }
      finally { await handle.close(); }
      await replaceFileWithRetry(temporary, mainPath);
    } finally { await fs.rm(temporary, { force: true }); }
  }

  /**
   * Append an explicit new tail without accepting any historical prefix.
   * A fulfilled non-null value means the append committed and its successor
   * boundary is reusable. A fulfilled `null` also means the append committed,
   * but the successor could not be witnessed: reload and do not retry the same
   * tail. Pre-commit validation conflicts reject with `data_changed`.
   */
  async appendPreparedSessionTail(
    id: string,
    delta: PreparedSessionTailDelta,
  ): Promise<PreparedSessionAppendBaseline | null> {
    // Snapshot the complete bounded delta before the first await. Public SDK
    // callers retain mutable object references; validation and serialization
    // must observe the same values.
    const preparedDelta = structuredClone(delta);
    let nextBaseline: PreparedSessionAppendBaseline | undefined;
    let committed = false;
    try {
      await this.serializedWrite(id, async () => {
      const cached = this.appendState.get(id);
      const expected = preparedDelta.baseline;
      if (
        cached === undefined
        || expected.sessionId !== id
        || cached.appendRevision !== expected.revision
        || cached.lineageCount !== expected.lineageCount
        || cached.artifactCount !== expected.artifactCount
        || cached.extensionCount !== expected.extensionCount
        || (cached.activeEntryId ?? null) !== expected.activeEntryId
        || cached.tag !== expected.tag
      ) {
        throw new SessionReadError(
          'data_changed',
          `Prepared Session append boundary changed for ${id}; reload before retrying`,
        );
      }

      const newLineage = preparedDelta.lineageEntries;
      const newArtifacts = preparedDelta.artifactEntries ?? [];
      const newExtensions = preparedDelta.extensionRecords ?? [];
      if (newExtensions.some(isConfirmedIdentityRepairRecord)) {
        throw new SessionReadError('data_changed', 'Identity repair records require a full projection rebuild.');
      }
      if (
        cached.lineageIdentityFilter === undefined
        || cached.lineageIdentityFilterHash === undefined
        || conversationIdentityFilterHash(cached.lineageIdentityFilter)
          !== cached.lineageIdentityFilterHash
        || cached.bundleBoundaryRevision === undefined
        || !isLinearPreparedMessageTail(
          cached.activeEntryId,
          newLineage,
          preparedDelta.activeEntryId,
          cached.lineageIdentityFilter,
        )
        || hasTailIdCollision(newArtifacts, cached.artifactEntryIds)
        || hasArtifactTailConflict(newArtifacts, cached.artifactDedupKeys)
        || hasTailIdCollision(newExtensions, cached.extensionRecordIds)
      ) {
        throw new SessionReadError(
          'data_changed',
          `Prepared Session tail for ${id} is not a new linear append; use appendSessionDelta()`,
        );
      }
      const nextActiveMessageCount = activeMessageCountAfterAppend(
        cached.activeEntryId,
        cached.activeMessageCount,
        newLineage,
        preparedDelta.activeEntryId,
      );
      if (nextActiveMessageCount === undefined) {
        throw new SessionReadError(
          'data_changed',
          `Prepared Session tail for ${id} is not a linear append; use appendSessionDelta()`,
        );
      }

      const latestMainIdentity = cached.filePath === undefined
        ? null
        : await statStableFileIdentity(cached.filePath);
      if (
        cached.filePath === undefined
        || cached.mainIdentity === undefined
        || latestMainIdentity === null
        || !sameStableFileIdentity(cached.mainIdentity, latestMainIdentity)
      ) {
        throw new SessionReadError(
          'data_changed',
          `Persisted Session changed after the prepared append boundary for ${id}`,
        );
      }

      const priorBoundary = await readStableSessionBundleBoundarySnapshotAtPath(
        this.sessionsDir,
        id,
        cached.filePath,
        true,
      );
      if (priorBoundary.revision !== cached.bundleBoundaryRevision) {
        throw new SessionReadError(
          'data_changed',
          `Persisted Session bundle changed after the prepared append boundary for ${id}`,
        );
      }
      const parts: string[] = [];
      for (const entry of newLineage) {
        parts.push(JSON.stringify(toLineageEntryLine(entry)));
      }
      for (const entry of newArtifacts) {
        parts.push(JSON.stringify(toArtifactLedgerLine(entry)));
      }
      for (const record of newExtensions) {
        parts.push(JSON.stringify(toExtensionRecordLine(record)));
      }
      const nextLineageIdentityFilter = extendConversationPageIdentityFilter(
        cached.lineageIdentityFilter,
        newLineage,
      );
      const nextLineageIdentityFilterHash = conversationIdentityFilterHash(
        nextLineageIdentityFilter,
      );
      const nextScope = preparedDelta.scope ?? cached.scope ?? 'user';
      const targetsActiveSession = path.basename(path.dirname(cached.filePath)) !== 'archived';
      const nextPresentationOnlyHistoryCount = preparedDelta.uiHistory === undefined
        ? cached.presentationOnlyHistoryCount
        : countResumableSessionItems(0, preparedDelta.uiHistory);
      const baseUiHistoryAppendBytes = cached.uiHistoryAppendBytes ?? 0;
      const metaUpdateBase: PersistedMetaUpdateLine = {
        _type: 'meta_update',
        lastMessageAt: latestSessionMessageAt(newLineage, cached.lastMessageAt),
        title: preparedDelta.title,
        activeEntryId: preparedDelta.activeEntryId,
        activeMessageCount: nextActiveMessageCount,
        presentationOnlyHistoryCount: nextPresentationOnlyHistoryCount,
        ...(preparedDelta.uiHistory !== undefined ? { uiHistory: [...preparedDelta.uiHistory] } : {}),
        ...(preparedDelta.scope !== undefined ? { scope: preparedDelta.scope } : {}),
        lineageIdentityFilterHash: nextLineageIdentityFilterHash,
      };
      let nextUiHistoryAppendBytes = baseUiHistoryAppendBytes;
      let metaUpdateLine = '';
      if (preparedDelta.uiHistory !== undefined) {
        const stabilized = serializeWithExactByteLength(
          baseUiHistoryAppendBytes,
          (uiHistoryAppendBytes) => JSON.stringify({ ...metaUpdateBase, uiHistoryAppendBytes }),
          1,
        );
        metaUpdateLine = stabilized.line;
        nextUiHistoryAppendBytes = stabilized.totalBytes;
        if (nextUiHistoryAppendBytes > UI_HISTORY_APPEND_LIMIT_BYTES) {
          throw new SessionReadError(
            'data_changed',
            `Prepared Session display-history tail for ${id} exceeds the append limit; use appendSessionDelta()`,
          );
        }
      } else {
        metaUpdateLine = JSON.stringify({
          ...metaUpdateBase,
          ...(nextUiHistoryAppendBytes > 0 ? { uiHistoryAppendBytes: nextUiHistoryAppendBytes } : {}),
        });
      }
      const metaUpdate = metaUpdateBase;
      parts.push(metaUpdateLine);

      const appendedContent = `\n${parts.join('\n')}`;
      const nextResumeItemCount = nextActiveMessageCount + nextPresentationOnlyHistoryCount;
      const resumable = targetsActiveSession
        && nextScope !== 'managed-task-worker'
        && nextResumeItemCount > 0;
      const resumeProjectDir = resumeIndexProjectDir(cached.filePath);
      const resumeEntry = createResumeIndexEntry(
        id,
        preparedDelta.title,
        nextResumeItemCount,
        undefined,
        cached.surface,
        metaUpdate.lastMessageAt,
      );
      if (resumable) {
        try {
          await prepareResumeIndexEntry(resumeProjectDir, resumeEntry);
        } catch (error: unknown) {
          reportStorageDiagnostic('warn', `Unable to prepare the resume index for ${id}.`, error);
        }
      }
      await this.appendUnsyncedMainFile(id, cached.filePath, appendedContent);
      committed = true;
      try {
        await commitResumeIndexEntry(
          resumeProjectDir,
          resumeEntry,
          resumable,
        );
        this.staleResumeIndexSessions.delete(id);
      } catch (error: unknown) {
        reportStorageDiagnostic('warn', `Unable to refresh the resume index for ${id}.`, error);
      }
      await this.updateConversationCacheAfterAppend(
        id,
        cached.filePath,
        priorBoundary,
        cached.activeEntryId,
        newLineage,
        preparedDelta.activeEntryId,
        appendedContent,
      );

      for (const entry of newArtifacts) cached.artifactEntryIds.add(entry.id);
      for (const entry of newArtifacts) cached.artifactDedupKeys.add(artifactLedgerDedupKey(entry));
      for (const record of newExtensions) cached.extensionRecordIds.add(record.id);

      const nextBoundary = await readStableSessionBundleBoundarySnapshotAtPath(
        this.sessionsDir,
        id,
        cached.filePath,
        true,
      );
      this.cleanArchiveBoundaries.delete(id);
      this.goalStateCache.delete(id);

      const nextMainIdentity = await statStableFileIdentity(cached.filePath) ?? undefined;
      this.appendState.set(id, {
        ...cached,
        appendRevision: randomUUID(),
        title: preparedDelta.title,
        lineageCount: cached.lineageCount + newLineage.length,
        artifactCount: cached.artifactCount + newArtifacts.length,
        extensionCount: cached.extensionCount + newExtensions.length,
        activeEntryId: preparedDelta.activeEntryId,
        activeMessageCount: nextActiveMessageCount,
        lastMessageAt: metaUpdate.lastMessageAt,
        presentationOnlyHistoryCount: nextPresentationOnlyHistoryCount,
        ...(nextUiHistoryAppendBytes ? { uiHistoryAppendBytes: nextUiHistoryAppendBytes } : {}),
        scope: nextScope,
        lineageIdentityFilter: nextLineageIdentityFilter,
        lineageIdentityFilterHash: nextLineageIdentityFilterHash,
        bundleBoundaryRevision: nextBoundary.revision,
        mainIdentity: nextMainIdentity,
      });
      this.lineageIdentityFilterHashes.set(id, nextLineageIdentityFilterHash);
      nextBaseline = this.currentPreparedSessionAppend(id) ?? undefined;
      });
    } catch (error: unknown) {
      if (!committed) throw error;
      this.appendState.delete(id);
      this.cleanArchiveBoundaries.delete(id);
      this.goalStateCache.delete(id);
      reportStorageDiagnostic(
        'error',
        `Prepared Session tail for ${id} committed, but its successor boundary could not be prepared; reload before the next append.`,
        error,
      );
      return null;
    }

    return nextBaseline ?? null;
  }

  // ── Public API ──

  isDraft(id: string): boolean { return this.drafts.has(id); }

  /** Host-local draft: ordinary SDK creation keeps its existing durable semantics. */
  async createDraft(id: string, data: SessionData): Promise<void> {
    await this.serializedWrite(id, async () => {
      if (this.drafts.has(id) || await this.readSession(id) !== null)
        throw Object.assign(new Error(`Session already exists: ${id}`), { code: 'conflict' });
      this.drafts.set(id, structuredClone({ ...data, lineage: createSessionLineage(data.messages, data.lineage) }));
    });
  }

  async save(id: string, data: SessionData): Promise<void> {
    await this.serializedWrite(id, async () => {
      await this.mergeAndWriteInternal(id, data);
    });
  }

  async saveHostOwnedSnapshot(
    id: string,
    data: SessionData,
    options?: { readonly preserveAuthoritativeHistory?: boolean },
  ): Promise<boolean> {
    let found = false;
    let recovered = false;
    await this.serializedWrite(id, async () => {
      const draft = this.drafts.get(id);
      let existing = draft ? null : await this.readSession(id);
      if (
        existing !== null
        && existing.data.errorMetadata?.consecutiveErrors
        && existing.data.errorMetadata.consecutiveErrors > 0
      ) {
        const recovery = await this.recoverIncompleteToolCallsLocked(id, existing);
        if (recovery.recovered) {
          recovered = true;
          existing = await this.readSession(id);
        }
      }
      const owner = draft ?? existing?.data;
      if (!owner) return;
      found = true;
      const preserveAuthoritativeHistory = options?.preserveAuthoritativeHistory === true
        || (
          data.errorMetadata !== undefined
          && hasSyntheticInterruptedToolResult(data.messages)
          && wouldDowngradeRealToolResult(data.messages, owner.messages)
        );
      const snapshotToPersist: SessionData = preserveAuthoritativeHistory
        ? {
            ...data,
            messages: owner.messages,
            title: owner.title || data.title,
            gitRoot: owner.gitRoot,
            runtimeInfo: owner.runtimeInfo,
            ...(owner.lineage !== undefined ? { lineage: owner.lineage } : {}),
            extensionState: owner.extensionState ? structuredClone(owner.extensionState) : undefined,
            extensionRecords: owner.extensionRecords?.map((record) => ({ ...record })),
          }
        : {
            ...data,
            title: owner.title || data.title,
            gitRoot: owner.gitRoot,
            runtimeInfo: owner.runtimeInfo,
          };
      await this.mergeAndWriteInternal(
        id,
        snapshotToPersist,
        { preloadedExisting: existing ?? undefined },
      );
    });
    if (recovered) {
      writeStorageNotice(chalk.cyan(
        '[Session Recovery] Attempted cleanup of incomplete tool calls from previous session',
      ));
    }
    return found;
  }

  /**
   * Append one canonical user input under the Session writer lock so concurrent
   * rewinds or same-content inputs from another instance are never overwritten
   * or skipped by a stale pre-lock message list.
   */
  async appendInputMessage(
    id: string,
    input: {
      readonly inputId: string;
      readonly message: KodaXMessage;
      readonly extensionRecords?: readonly KodaXExtensionSessionRecord[];
      readonly matchesInput: (message: KodaXMessage, inputId: string) => boolean;
      readonly onInputConflict: () => Error;
    },
  ): Promise<boolean> {
    let found = false;
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      found = true;
      const saved = existing.data.messages.find((message) => input.matchesInput(message, input.inputId));
      if (saved && JSON.stringify(saved.content) !== JSON.stringify(input.message.content)) {
        throw input.onInputConflict();
      }
      const messages: KodaXMessage[] = saved
        ? existing.data.messages
        : [...existing.data.messages, input.message];
      const records = input.extensionRecords;
      const mergedExtensionRecords = records && records.length > 0
        ? [
            ...(existing.data.extensionRecords ?? []).filter(
              (record) => !records.some((next) => next.id === record.id),
            ),
            ...records,
          ]
        : undefined;
      const { lineage: _staleLineage, ...currentWithoutLineage } = existing.data;
      await this.mergeAndWriteInternal(
        id,
        {
          ...currentWithoutLineage,
          messages,
          ...(mergedExtensionRecords !== undefined ? { extensionRecords: mergedExtensionRecords } : {}),
        },
        { preloadedExisting: existing },
      );
    });
    return found;
  }

  /**
   * Fast creation path for IDs produced by KodaX's timestamp + random-bit
   * generator. The per-ID cross-process lock and exact target check preserve
   * atomic creation without an all-project negative lookup. Caller-supplied
   * IDs must continue through the ordinary global conflict check.
  */
  async createGenerated(id: string, data: SessionData): Promise<void> {
    await this.serializedWrite(id, async () => {
      await fs.mkdir(path.join(this.sessionsDir, SESSION_LOCATION_INDEX_DIR), {
        recursive: true,
      });
      const targetPath = this.writeFilePath(id, data);
      if (fsSync.existsSync(targetPath) || fsSync.existsSync(this.legacyFlatPath(id))) {
        throw Object.assign(new Error(`Session already exists: ${id}`), {
          code: 'conflict' as const,
        });
      }
      await this.writeSessionInternal(id, data, {
        exactTargetPath: targetPath,
        conversationLineage: data.lineage ?? createSessionLineage(data.messages),
      });
      const topology = this.readSessionTopologyIdentitySync(id);
      if (topology !== undefined) {
        this.sessionLocations.set(id, {
          kind: 'located',
          filePath: targetPath,
          globallyVerified: true,
          topologyIdentity: topology,
        });
      }
      await this.syncAppendStateFromFile(id, data, targetPath);
    });
  }

  /**
   * Update display metadata under the same writer lock as canonical Session
   * saves. With `append`, the change is appended as a delta when the file is
   * still exactly what this process last wrote; otherwise the Session is
   * rewritten in full.
   */
  async mutateUiHistory(
    id: string,
    mutation: (history: readonly KodaXSessionUiHistoryItem[], session: Readonly<SessionData>) => KodaXSessionUiHistoryItem[],
    options: { readonly append?: boolean; readonly sync?: boolean } = {},
  ): Promise<boolean> {
    let found = false;
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      found = true;
      const callbackUiHistory = existing.data.uiHistory ? structuredClone(existing.data.uiHistory) : [];
      const callbackSession: Readonly<SessionData> = existing.data.uiHistory === undefined
        ? existing.data
        : { ...existing.data, uiHistory: callbackUiHistory };
      const uiHistory = mutation(callbackUiHistory, callbackSession);
      if (options.append === true && await this.appendUiHistoryDelta(id, existing, uiHistory, options.sync === true)) {
        return;
      }
      const normalizedUiHistory = uiHistory.length === 0 && existing.data.uiHistory === undefined
        ? undefined
        : uiHistory;
      await this.mergeAndWriteInternal(
        id,
        { ...existing.data, uiHistory: normalizedUiHistory },
        { preloadedExisting: existing },
      );
    });
    return found;
  }

  private async refreshUiDeltaResumeIndex(input: {
    readonly id: string;
    readonly filePath: string;
    readonly title: string;
    readonly createdAt: string | undefined;
    readonly scope: SessionData['scope'] | undefined;
    readonly surface: string | undefined;
    readonly lastMessageAt: string | undefined;
    readonly resumeItemCount: number;
    readonly phase: 'prepare' | 'commit';
  }): Promise<void> {
    const targetsActiveSession = path.basename(path.dirname(input.filePath)) !== 'archived';
    const resumable = targetsActiveSession && (input.scope ?? 'user') !== 'managed-task-worker' && input.resumeItemCount > 0;
    const resumeProjectDir = resumeIndexProjectDir(input.filePath);
    const resumeEntry = createResumeIndexEntry(
      input.id,
      input.title,
      input.resumeItemCount,
      input.createdAt,
      input.surface,
      input.lastMessageAt,
    );
    try {
      if (input.phase === 'prepare') {
        if (resumable) await prepareResumeIndexEntry(resumeProjectDir, resumeEntry);
      } else {
        await commitResumeIndexEntry(resumeProjectDir, resumeEntry, resumable);
        this.staleResumeIndexSessions.delete(input.id);
      }
    } catch (error: unknown) {
      reportStorageDiagnostic(
        'warn',
        `Unable to ${input.phase === 'prepare' ? 'prepare' : 'refresh'} the resume index for ${input.id}.`,
        error,
      );
    }
  }

  /**
   * Append the display-history change as one `meta_update`. Returns false
   * before writing anything when a full rewrite is needed instead.
   */
  private async appendUiHistoryDelta(
    id: string,
    existing: ResolvedSessionSnapshot,
    next: readonly KodaXSessionUiHistoryItem[],
    sync = false,
  ): Promise<boolean> {
    const cached = this.appendState.get(id);
    const filePath = cached?.filePath;
    if (cached === undefined || filePath === undefined || cached.mainIdentity === undefined
      || cached.lineageIdentityFilterHash === undefined
      || existing.filePath !== filePath || this.isDraft(id)) return false;
    const current = await statStableFileIdentity(filePath);
    if (current === null || !sameStableFileIdentity(current, cached.mainIdentity)) return false;
    const baseAppendBytes = cached.uiHistoryAppendBytes ?? existing.uiHistoryAppendBytes ?? 0;
    if (baseAppendBytes > UI_HISTORY_APPEND_LIMIT_BYTES) return false;
    const nextPresentationOnlyHistoryCount = countResumableSessionItems(0, next);
    const createdAt = existing.createdAt ?? this.createdAts.get(id);
    const nextResumeItemCount = cached.activeMessageCount + nextPresentationOnlyHistoryCount;
    const resumeIndexBase = {
      id,
      filePath,
      title: existing.data.title,
      createdAt,
      scope: cached.scope,
      surface: cached.surface,
      lastMessageAt: cached.lastMessageAt,
      resumeItemCount: nextResumeItemCount,
    };
    const { skip, keep, tail } = uiHistoryDelta(existing.data.uiHistory ?? [], next);
    if (tail.length === 0 && skip === 0 && keep === (existing.data.uiHistory ?? []).length) {
      if (sync) {
        const synced = this.syncedMainIdentities.get(id);
        const alreadySynced = synced !== undefined
          && synced.filePath === filePath
          && sameStableFileIdentity(synced.identity, current);
        if (!alreadySynced) {
          const syncedIdentity = await syncExistingSessionFile(filePath, current);
          if (syncedIdentity === undefined) return false;
          this.syncedMainIdentities.set(id, { filePath, identity: syncedIdentity });
        }
        if (!alreadySynced || this.staleResumeIndexSessions.has(id)) {
          await this.refreshUiDeltaResumeIndex({ ...resumeIndexBase, phase: 'commit' });
        }
      }
      return true;
    }
    const { appended, appendBytes } = encodeStabilizedUiHistoryDelta({
      title: existing.data.title,
      activeMessageCount: cached.activeMessageCount,
      presentationOnlyHistoryCount: nextPresentationOnlyHistoryCount,
      ...(cached.lastMessageAt !== undefined ? { lastMessageAt: cached.lastMessageAt } : {}),
      ...(cached.scope !== undefined ? { scope: cached.scope } : {}),
      lineageIdentityFilterHash: cached.lineageIdentityFilterHash,
      uiHistorySkip: skip,
      uiHistoryKeep: keep,
      uiHistoryTail: tail,
    }, baseAppendBytes);
    if (appendBytes > UI_HISTORY_APPEND_LIMIT_BYTES) return false;
    const priorBoundary = cached.bundleBoundaryRevision === undefined && cached.scriptAppend
      ? undefined : await readStableSessionBundleBoundarySnapshotAtPath(this.sessionsDir, id, filePath, true);
    if (cached.bundleBoundaryRevision !== undefined && priorBoundary?.revision !== cached.bundleBoundaryRevision) {
      return false;
    }
    const updateResumeIndex = sync || nextPresentationOnlyHistoryCount !== cached.presentationOnlyHistoryCount;
    if (updateResumeIndex) {
      await this.refreshUiDeltaResumeIndex({ ...resumeIndexBase, phase: 'prepare' });
    }
    let postAppendIdentity: StableFileIdentity | undefined;
    if (sync) {
      try {
        const syncedIdentity = await appendSyncedMainFile(filePath, current, appended);
        if (syncedIdentity === undefined) return false;
        this.syncedMainIdentities.set(id, { filePath, identity: syncedIdentity });
        postAppendIdentity = syncedIdentity;
      } catch (error: unknown) {
        this.syncedMainIdentities.delete(id);
        this.appendState.delete(id);
        this.cleanArchiveBoundaries.delete(id);
        this.goalStateCache.delete(id);
        throw error;
      }
    } else {
      await this.appendUnsyncedMainFile(id, filePath, appended);
    }
    if (updateResumeIndex) {
      await this.refreshUiDeltaResumeIndex({ ...resumeIndexBase, phase: 'commit' });
    } else {
      this.staleResumeIndexSessions.add(id);
    }
    this.cleanArchiveBoundaries.delete(id);
    this.goalStateCache.delete(id);
    try {
      if (priorBoundary) await this.updateConversationCacheAfterAppend(
        id, filePath, priorBoundary, cached.activeEntryId, [], cached.activeEntryId ?? null, appended);
      const nextBoundary = cached.bundleBoundaryRevision === undefined
        ? undefined
        : await readStableSessionBundleBoundarySnapshotAtPath(this.sessionsDir, id, filePath, true);
      const nextMainIdentity = postAppendIdentity ?? (await statStableFileIdentity(filePath) ?? undefined);
      // The canonical tail is unchanged, so prepared append baselines stay valid.
      this.appendState.set(id, {
        ...cached,
        presentationOnlyHistoryCount: nextPresentationOnlyHistoryCount,
        bundleBoundaryRevision: cached.bundleBoundaryRevision === undefined ? undefined : nextBoundary?.revision,
        mainIdentity: nextMainIdentity,
        uiHistoryAppendBytes: appendBytes,
      });
    } catch (error: unknown) {
      this.appendState.delete(id);
      this.cleanArchiveBoundaries.delete(id);
      this.goalStateCache.delete(id);
      reportStorageDiagnostic('warn', `Display history for ${id} was appended, but its successor boundary could not be witnessed; the next write rewrites the Session.`, error);
    }
    return true;
  }

  async appendSessionRecords(id: string, records: readonly KodaXExtensionSessionRecord[]): Promise<boolean> {
    const incoming = structuredClone(records);
    let found = false;
    await this.serializedWrite(id, async () => {
      const cached = this.appendState.get(id);
      if (cached?.filePath && cached.mainIdentity && !this.isDraft(id)
        && !hasTailIdCollision(incoming, cached.extensionRecordIds)
        && incoming.every(record => record.extensionId === 'kodax.script')) {
        const file = cached.filePath;
        const current = await statStableFileIdentity(file);
        if (current && sameStableFileIdentity(current, cached.mainIdentity)) {
          const meta: PersistedMetaUpdateLine = {
            _type: 'meta_update',
            title: cached.title,
            activeMessageCount: cached.activeMessageCount,
            presentationOnlyHistoryCount: cached.presentationOnlyHistoryCount,
            ...(cached.uiHistoryAppendBytes ? { uiHistoryAppendBytes: cached.uiHistoryAppendBytes } : {}),
            lastMessageAt: cached.lastMessageAt,
            scope: cached.scope,
            lineageIdentityFilterHash: cached.lineageIdentityFilterHash,
          };
          const lines = incoming.map(record => JSON.stringify(toExtensionRecordLine(record)));
          lines.push(JSON.stringify(meta));
          await this.appendUnsyncedMainFile(id, file, '\n' + lines.join('\n'));
          this.staleResumeIndexSessions.add(id);
          this.cleanArchiveBoundaries.delete(id);
          this.goalStateCache.delete(id);
          found = true;
          // The old conversation manifest no longer matches the file witness.
          // Readers rebuild it lazily. Never retry an already committed append.
          cached.bundleBoundaryRevision = undefined;
          cached.scriptAppend = true;
          cached.mainIdentity = undefined;
          cached.appendRevision = randomUUID();
          cached.extensionCount += incoming.length;
          for (const record of incoming) cached.extensionRecordIds.add(record.id);
          try {
            cached.mainIdentity = await statStableFileIdentity(file) ?? undefined;
          }
          catch (error) {
            this.appendState.delete(id);
            reportStorageDiagnostic('warn', `Unable to witness script append for ${id}.`, error);
          }
          return;
        }
      }
      const existing = await this.readSession(id);
      if (existing === null) return;
      found = true;
      const merged = new Map((existing.data.extensionRecords ?? []).map(record => [record.id, record]));
      for (const record of incoming) merged.set(record.id, record);
      await this.mergeAndWriteInternal(
        id,
        { ...existing.data, extensionRecords: [...merged.values()] },
        { preloadedExisting: existing },
      );
    });
    return found;
  }

  async mutateLineage(
    id: string,
    mutation: (lineage: KodaXSessionLineage) => KodaXSessionLineage,
  ): Promise<boolean> {
    let found = false;
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      found = true;
      const lineage = existing.data.lineage ?? createSessionLineage(existing.data.messages);
      const nextLineage = mutation(lineage);
      if (nextLineage === lineage) return;
      await this.mergeAndWriteInternal(id, {
        ...existing.data,
        lineage: nextLineage,
      });
    });
    return found;
  }

  async mutateRuntimeInfo(
    id: string,
    mutation: (
      runtimeInfo: KodaXSessionRuntimeInfo | undefined,
    ) => KodaXSessionRuntimeInfo | undefined,
  ): Promise<boolean> {
    let found = false;
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      found = true;
      const current = existing.data.runtimeInfo === undefined
        ? undefined
        : structuredClone(existing.data.runtimeInfo);
      const runtimeInfo = mutation(current);
      await this.mergeAndWriteInternal(
        id,
        {
          ...existing.data,
          runtimeInfo,
        },
        { authoritativeRuntimeInfo: true, preloadedExisting: existing },
      );
    });
    return found;
  }

  async mutateTitle(
    id: string,
    mutation: (current: {
      readonly title: string;
      readonly titleSource: import('@kodax-ai/agent').KodaXSessionTitleSource;
    }) => { readonly title: string; readonly titleSource: import('@kodax-ai/agent').KodaXSessionTitleSource } | undefined,
  ): Promise<{
    readonly found: boolean;
    readonly updated: boolean;
    readonly title?: string;
    readonly titleSource?: import('@kodax-ai/agent').KodaXSessionTitleSource;
  }> {
    let result: {
      readonly found: boolean;
      readonly updated: boolean;
      readonly title?: string;
      readonly titleSource?: import('@kodax-ai/agent').KodaXSessionTitleSource;
    } = { found: false, updated: false };
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      const currentTitle = existing.data.title;
      const currentSource = existing.data.runtimeInfo?.titleSource ?? 'first_input';
      const next = mutation({ title: currentTitle, titleSource: currentSource });
      if (next === undefined) {
        result = { found: true, updated: false, title: currentTitle, titleSource: currentSource };
        return;
      }
      if (next.title === currentTitle && existing.data.runtimeInfo?.titleSource === next.titleSource) {
        result = { found: true, updated: false, title: currentTitle, titleSource: currentSource };
        return;
      }
      await this.mergeAndWriteInternal(
        id,
        {
          ...existing.data,
          title: next.title,
          runtimeInfo: {
            ...existing.data.runtimeInfo,
            titleSource: next.titleSource,
          },
        },
        { authoritativeRuntimeInfo: true, preloadedExisting: existing },
      );
      result = { found: true, updated: true, title: next.title, titleSource: next.titleSource };
    });
    return result;
  }

  /** One Host-owned metadata transaction; never replace history from a caller snapshot. */
  async promoteOwned(id: string, ownerId: string | undefined,
    input: import('@kodax-ai/agent').KodaXSessionPromotionRecord): Promise<boolean> {
    const request = structuredClone(input);
    let found = false;
    await this.serializedWrite(id, async () => {
      const existing = await this.readSession(id);
      if (existing === null) return;
      this.assertActorFileOwner(existing.data.actorSnapshot, ownerId);
      const next = promoteSessionMetadata(id, existing.data, request);
      if (next !== existing.data) await this.mergeAndWriteInternal(id, next, { preloadedExisting: existing });
      found = true;
    });
    return found;
  }

  /** Phase-aware Actor CAS save; canonical success is observable before cache maintenance. */
  beginActorSnapshotSave(
    id: string,
    snapshot: AgentActorSnapshot,
    expectedRevision: number,
  ): AgentActorSaveAttempt {
    const lifecycle = createActorSaveLifecycle(id, snapshot.revision);
    const write = this.serializedWrite(
      id,
      async () => {
        lifecycle.canonicalObserver.beginTiming('readCas');
        const readStartedAt = performance.now();
        let resolved: ResolvedSessionSnapshot;
        try {
          const current = await this.readSession(id);
          if (!current) throw new Error(`Session not found: ${id}`);
          const actualRevision = current.data.actorSnapshot?.revision ?? 0;
          if (actualRevision !== expectedRevision) {
            throw new AgentActorStoreConflictError(expectedRevision, actualRevision, id);
          }
          resolved = current;
        } finally {
          lifecycle.canonicalObserver.recordTiming('readCas', elapsedMs(readStartedAt));
        }
        const updated: SessionData = {
          ...resolved.data,
          actorSnapshot: structuredClone(snapshot),
        };
        if (this.isDraft(id)) {
          lifecycle.canonicalObserver.beforeCommit();
          this.drafts.set(id, structuredClone(updated));
          lifecycle.canonicalObserver.afterCommit();
          return;
        }
        lifecycle.canonicalObserver.beginTiming('lineage');
        const lineageStartedAt = performance.now();
        let completeLineage: KodaXSessionLineage | undefined;
        try {
          completeLineage = updated.lineage === undefined
            ? undefined
            : await this.completeConversationLineage(id, resolved.filePath, updated.lineage);
        } finally {
          lifecycle.canonicalObserver.recordTiming('lineage', elapsedMs(lineageStartedAt));
        }
        let targetPath: string;
        try {
          targetPath = await this.writeSessionInternal(id, updated, {
            createdAt: resolved.createdAt,
            exactTargetPath: resolved.filePath,
            expectedMainIdentity: resolved.mainIdentity,
            conversationLineage: completeLineage,
            canonicalObserver: lifecycle.canonicalObserver,
          });
        } catch (error: unknown) {
          let persistenceError = error;
          if (lifecycle.attempt.phase() === 'commit_inflight') {
            try {
              const observed = await this.readSession(id);
              const observedSnapshot = observed?.data.actorSnapshot;
              const observedRevision = observed?.data.actorSnapshot?.revision ?? 0;
              if (isDeepStrictEqual(observedSnapshot, jsonPersistedValue(snapshot))) {
                lifecycle.markCommitObservedByReadback();
              } else if (observedRevision === expectedRevision) {
                lifecycle.markCommitNotObserved(error);
              } else {
                persistenceError = new AggregateError(
                  [
                    error,
                    new Error(
                      `Actor snapshot readback observed revision ${observedRevision}; `
                      + `expected prior ${expectedRevision} or exact target ${snapshot.revision}.`,
                    ),
                  ],
                  'Actor snapshot replacement result is ambiguous.',
                );
              }
            } catch (readbackError: unknown) {
              persistenceError = new AggregateError(
                [error, readbackError],
                'Actor snapshot replacement failed and canonical readback was unavailable.',
              );
            }
          }
          throw persistenceError;
        }
        await this.syncAppendStateFromFile(id, updated, targetPath);
      },
      lifecycle.queueObserver,
    );
    lifecycle.settleCompletion(write);
    return lifecycle.attempt;
  }

  /** F270/F269 owner mutation: CAS-update only the Actor section of a session snapshot. */
  async saveActorSnapshot(
    id: string,
    snapshot: AgentActorSnapshot,
    expectedRevision: number,
  ): Promise<void> {
    await this.beginActorSnapshotSave(id, snapshot, expectedRevision).completion;
  }

  /** Read Session data without recovery writes or append-watermark mutation. */
  async peek(id: string): Promise<SessionData | null> {
    const resolved = await this.readSession(id, { migrate: false, allowReadCache: true });
    return resolved ? resolved.data : null;
  }

  /** Runtime preflight projection. Actor snapshots are replaced only in canonical metadata. */
  async readActorSnapshot(
    id: string,
    options: SessionReadOptions = {},
  ): Promise<AgentActorSnapshot | undefined> {
    return (await this.readActorMetadata(id, options))?.actorSnapshot;
  }

  /** Strict inventory for control decisions, independent of presentation filtering and pagination. */
  async listActiveSessionIds(): Promise<readonly string[]> {
    assertSessionMigrationInactive(this.sessionsDir);
    const cached = this.inventoryCache;
    if (cached !== undefined && await this.inventoryCacheIsCurrent(cached)) {
      return [...new Set([...this.drafts.keys(), ...cached.ids])];
    }
    this.inventoryCache = undefined;
    return this.scanActiveSessionIds();
  }

  /**
   * Adding, removing or renaming a Session file changes its directory's
   * identity, so unchanged directories prove the cached membership. Content
   * writes do not matter here: membership is all the inventory reports.
   */
  private async inventoryCacheIsCurrent(cached: SessionInventoryCache): Promise<boolean> {
    if (fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))) return false;
    const current = await Promise.all([...cached.directories].map(async ([directory, expected]) => {
      const identity = await statStableFileIdentity(directory);
      return identity !== null && sameStableFileIdentity(identity, expected);
    }));
    assertSessionMigrationInactive(this.sessionsDir);
    return current.every(Boolean)
      && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir));
  }

  private async scanActiveSessionIds(): Promise<readonly string[]> {
    const observedAt = Date.now();
    const directories = new Map<string, StableFileIdentity | null>();
    const witness = async (directory: string): Promise<void> => {
      directories.set(directory, await statStableFileIdentity(directory));
    };
    const writerBefore = await collectSessionWriterTopologyAsync(this.sessionsDir);
    const boundary: SessionLocationTraversalBoundary = {
      topologyBefore: this.readSessionTopologyIdentitySync('', 'global'),
      writerTopologyDigestBefore: writerBefore?.digest,
      topologyMutationBefore: fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir)),
    };
    // Do not create/migrate the directory merely to inspect an empty Runtime.
    let rootEntries: fsSync.Dirent[];
    try {
      await witness(this.sessionsDir);
      rootEntries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [...this.drafts.keys()];
      throw error;
    }
    const paths: string[] = [];
    const active: string[] = [...this.drafts.keys()];
    const collect = (directory: string, names: readonly string[], archived: boolean): void => {
      for (const name of names) {
        if (!name.endsWith('.jsonl') || name.startsWith('.') || name.endsWith('.islands.jsonl') || name.endsWith('.archive.jsonl')) continue;
        paths.push(path.join(directory, name));
        if (!archived && !name.startsWith('archived-')) active.push(path.basename(name, '.jsonl'));
      }
    };
    collect(this.sessionsDir, rootEntries.filter(entry => entry.isFile()).map(entry => entry.name), false);
    const projectDirEntries = rootEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
    const SCAN_DIR_CONCURRENCY = 16;
    for (let offset = 0; offset < projectDirEntries.length; offset += SCAN_DIR_CONCURRENCY) {
      await Promise.all(projectDirEntries.slice(offset, offset + SCAN_DIR_CONCURRENCY).map(async entry => {
        const directory = path.join(this.sessionsDir, entry.name);
        const legacyArchive = entry.name === 'archived';
        if (!legacyArchive) await witness(directory);
        collect(directory, await fs.readdir(directory), legacyArchive);
        if (legacyArchive) return;
        const archived = path.join(directory, 'archived');
        try { collect(archived, await fs.readdir(archived), true); }
        catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }));
      if (offset + SCAN_DIR_CONCURRENCY < projectDirEntries.length) {
        await yieldStorageEventLoop();
      }
    }
    await this.completeSessionLocationTraversalAsync(boundary, paths, true);
    const after = this.readSessionTopologyIdentitySync('', 'global');
    assertSessionMigrationInactive(this.sessionsDir);
    // Content writes change writer queues and flat-directory timestamps without
    // changing membership. Keep the stronger witness for locator caching above;
    // inventory uses the directory instance and canonical topology mutation fence.
    if (boundary.topologyMutationBefore || boundary.topologyBefore === undefined || after === undefined
      || fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      || boundary.topologyBefore.root.dev !== after.root.dev
      || boundary.topologyBefore.root.ino !== after.root.ino
      || boundary.topologyBefore.epoch !== after.epoch) {
      throw new SessionReadError('data_changed', 'Session inventory changed during preflight');
    }
    const ids = [...new Set(active)];
    this.rememberInventory(directories, ids.filter(id => !this.drafts.has(id)), observedAt);
    return ids;
  }

  private rememberInventory(
    directories: ReadonlyMap<string, StableFileIdentity | null>,
    ids: readonly string[],
    observedAt: number,
  ): void {
    const known = new Set(ids);
    for (const id of this.actorMetadataCache.keys()) {
      if (!known.has(id)) this.actorMetadataCache.delete(id);
    }
    const stable = new Map<string, StableFileIdentity>();
    for (const [directory, identity] of directories) {
      if (identity === null || isRacyStableFileIdentity(identity, observedAt)) return;
      stable.set(directory, identity);
    }
    this.inventoryCache = { directories: stable, ids };
  }

  /**
   * Canonical Actor state plus the Runtime-owned admission identity, never a
   * resume cache. Persisted results are deeply frozen and may be shared.
   */
  async readActorMetadata(id: string, options: SessionReadOptions = {}): Promise<SessionActorMetadata | undefined> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    if (!this.writeQueues.has(id) && options.timeoutMs === undefined && !this.drafts.has(id)) {
      const cached = await this.cachedActorMetadata(id);
      throwIfSessionReadAborted(options.signal);
      if (cached !== undefined) return cached;
    }
    const startedAt = Date.now();
    return raceSessionRead(this.serializedRead(id, options, startedAt, async () => {
      throwIfSessionReadAborted(options.signal);
      const draft = this.drafts.get(id);
      if (draft) return { id, runtimeInfo: structuredClone(draft.runtimeInfo), actorSnapshot: structuredClone(draft.actorSnapshot) };
      const cached = await this.cachedActorMetadata(id);
      throwIfSessionReadAborted(options.signal);
      if (cached !== undefined) return cached;
      const mainPath = await this.resolveSessionLocation(id, true);
      throwIfSessionReadAborted(options.signal);
      if (mainPath === null) return undefined;
      const observedAt = Date.now();
      const before = await statStableFileIdentity(mainPath);
      const metadata = deepFreezeActorMetadata(await this.readActorMetadataAtPath(id, mainPath, options));
      const after = await statStableFileIdentity(mainPath);
      if (before !== null && after !== null && sameStableFileIdentity(before, after)
        && !isRacyStableFileIdentity(after, observedAt)) {
        this.actorMetadataCache.set(id, { filePath: mainPath, identity: after, metadata });
      }
      return metadata;
    }), options);
  }

  /**
   * An unchanged main file holds the same metadata line, so the strict read
   * and its writer fences only run again after the file is replaced or grows.
   */
  private async cachedActorMetadata(id: string): Promise<SessionActorMetadata | undefined> {
    const cached = this.actorMetadataCache.get(id);
    if (cached === undefined) return undefined;
    const location = this.sessionLocations.get(id);
    const identity = location?.kind === 'located' && location.filePath === cached.filePath
      ? await statStableFileIdentity(cached.filePath)
      : null;
    if (identity !== null && sameStableFileIdentity(identity, cached.identity)) {
      return cached.metadata;
    }
    this.actorMetadataCache.delete(id);
    return undefined;
  }

  private async readActorMetadataAtPath(
    id: string,
    mainPath: string,
    options: SessionReadOptions,
  ): Promise<SessionActorMetadata> {
    const topology = this.verifiedLocationTopology(id);
    // Capture and verify the bundle around the metadata read itself. Taking
    // two complete snapshots doubles the stats without strengthening this fence.
    const meta = await withStableSessionBundleBoundaryAtPath(
      this.sessionsDir, id, mainPath, false, () => readSessionMetadata(mainPath, options.signal),
    );
    throwIfSessionReadAborted(options.signal);
    this.assertLocationTopologyUnchanged(id, topology);
    if (meta._type !== 'meta') {
      throw new SessionReadError('data_corrupt', 'Session metadata is missing');
    }
    if (meta.lineageVersion !== undefined && meta.lineageVersion !== 2) {
      throw new SessionReadError('version_incompatible', 'Unsupported Session lineage version');
    }
    const snapshot = meta.actorSnapshot;
    const runtimeInfo = isKodaXSessionRuntimeInfo(meta.runtimeInfo) ? meta.runtimeInfo : undefined;
    if (snapshot === undefined) return { id, runtimeInfo };
    if (!isRecord(snapshot) || (snapshot.schemaVersion !== 1 && snapshot.schemaVersion !== 2)) {
      throw new SessionReadError('version_incompatible', 'Unsupported Actor snapshot schema');
    }
    if (!Array.isArray(snapshot.actors) || !snapshot.actors.every((actor: unknown) => (
      isRecord(actor) && typeof actor.path === 'string'
      && (actor.currentTurnId === undefined || typeof actor.currentTurnId === 'string')
    ))) {
      throw new SessionReadError('data_corrupt', 'Invalid Actor metadata');
    }
    if (snapshot.schemaVersion === 2 && snapshot.owner !== undefined) {
      const owner = snapshot.owner;
      if (!isRecord(owner) || typeof owner.ownerId !== 'string' || typeof owner.runtimeId !== 'string'
        || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0 || typeof owner.startedAt !== 'string') {
        throw new SessionReadError('data_corrupt', 'Invalid Actor owner metadata');
      }
    }
    return { id, runtimeInfo, actorSnapshot: structuredClone(snapshot) as unknown as AgentActorSnapshot };
  }

  /** Strict read-only Session load. It never migrates or repairs persisted data. */
  async read(
    id: string,
    options: SessionReadOptions = {},
  ): Promise<SessionData | null> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    const startedAt = Date.now();
    const resolved = await raceSessionRead(
      this.serializedRead(id, options, startedAt, () =>
        this.readSession(id, { migrate: false, strict: true })),
      options,
    );
    return resolved ? cloneSessionDataForRead(resolved.data) : null;
  }

  async readConversationPageCache(
    id: string,
    input: ConversationPageCacheInput,
    options: SessionReadOptions = {},
  ): Promise<ConversationPageCachePage | null> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    if (input.expectedRevision !== undefined) {
      return raceSessionRead(this.readConversationCachePrefix(id, (mainPath) =>
        readPreparedConversationPage(mainPath, undefined, { ...input, signal: options.signal })), options);
    }
    const startedAt = Date.now();
    const operation = this.serializedRead(id, options, startedAt, async (): Promise<ConversationPageCachePage | null> => {
      const mainPath = await this.resolveSessionLocation(id, true);
      if (mainPath === null) return null;
      const topologyIdentity = this.verifiedLocationTopology(id);
      try {
        const before = await readStableSessionBundleBoundaryAtPath(
          this.sessionsDir,
          id,
          mainPath,
        );
        const page = await readPreparedConversationPage(mainPath, before, {
          ...input,
          signal: options.signal,
        });
        const after = await readStableSessionBundleBoundaryAtPath(
          this.sessionsDir,
          id,
          mainPath,
        );
        this.assertLocationTopologyUnchanged(id, topologyIdentity);
        if (before !== after) {
          throw new ConversationPageCacheStaleError('Conversation history changed during paging');
        }
        return page;
      } catch (error: unknown) {
        if (error instanceof ConversationPageCacheStaleError) return null;
        throw error;
      }
    });
    return raceSessionRead(operation, options);
  }

  /**
   * Older pages and entry chunks come from the cache generation's immutable
   * prefix, witnessed by their page revision. They neither wait for the
   * writer nor need its boundary, so they stay readable during a Run.
   */
  private async readConversationCachePrefix<T>(
    id: string,
    read: (mainPath: string) => Promise<T | null>,
  ): Promise<T> {
    try {
      const mainPath = await this.resolveSessionLocation(id);
      const value = mainPath === null ? null : await read(mainPath);
      if (value === null) {
        throw new ConversationPageCacheStaleError('Conversation history changed; request a fresh page');
      }
      return value;
    } catch (error: unknown) {
      if (error instanceof ConversationPageCacheStaleError) {
        throw new SessionReadError('data_changed', error.message);
      }
      throw error;
    }
  }

  /**
   * A page or source revision a Run's later saves superseded stays usable while its entries
   * are a prefix of the current cache's. Like older pages, this needs no writer boundary.
   */
  async readConversationPageRevision(
    id: string,
    key: ConversationPageCacheRevisionKey,
    options: SessionReadOptions = {},
  ): Promise<(ConversationPageCacheRevision & { readonly currentRevision: string }) | undefined> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    return raceSessionRead((async () => {
      const mainPath = await this.resolveSessionLocation(id);
      return mainPath === null ? undefined : readConversationPageCacheRevision(mainPath, key);
    })(), options);
  }

  async readConversationPageBoundary(
    id: string,
    options: SessionReadOptions = {},
  ): Promise<{
    readonly boundaryRevision: string;
    readonly admission: ConversationPageCacheAdmission;
  } | null> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    const startedAt = Date.now();
    const operation = this.serializedRead(id, options, startedAt, async () => {
      const mainPath = await this.resolveSessionLocation(id, true);
      if (mainPath === null) return null;
      const topologyIdentity = this.verifiedLocationTopology(id);
      const before = await readStableSessionBundleBoundaryAtPath(
        this.sessionsDir,
        id,
        mainPath,
      );
      const admission = await readConversationPageAdmission(mainPath);
      const after = await readStableSessionBundleBoundaryAtPath(
        this.sessionsDir,
        id,
        mainPath,
      );
      this.assertLocationTopologyUnchanged(id, topologyIdentity);
      if (before !== after) {
        throw writerActiveReadError('Session changed while validating a Conversation page boundary');
      }
      return { boundaryRevision: after, admission };
    });
    return raceSessionRead(operation, options);
  }

  async prepareConversationPageCache(
    id: string,
    history: SessionConversationHistoryData,
    lineage: KodaXSessionLineage,
    runtimeInfo: KodaXSessionRuntimeInfo | undefined,
    boundaryRevision: string,
    sourceRevisionState: SessionSourceRevisionState,
    options: SessionReadOptions = {},
  ): Promise<void> {
    throwIfSessionReadAborted(options.signal);
    const mainPath = await raceSessionRead(this.serializedRead(id, options, Date.now(), () =>
      this.resolveSessionLocation(id, true)), options);
    if (mainPath === null) {
      throw new SessionReadError('data_changed', 'Session moved before page preparation');
    }
    if (mainPath === this.legacyFlatPath(id)) return;
    await raceSessionRead(this.serializedWrite(id, async () => {
      throwIfSessionReadAborted(options.signal);
      const currentBoundary = await readStableSessionBundleBoundaryAtPath(
        this.sessionsDir,
        id,
        mainPath,
        true,
      );
      if (currentBoundary !== boundaryRevision) {
        throw new SessionReadError('data_changed', 'Session changed before page preparation');
      }
      await writeConversationPageCache(
        mainPath,
        boundaryRevision,
        sourceRevisionState,
        history,
        lineage,
        runtimeInfo,
        SESSION_CONVERSATION_CACHE_CHUNK_BYTES,
      );
    }), options);
  }

  async readConversationPageCacheChunk(
    id: string,
    input: ConversationPageCacheChunkInput,
    options: SessionReadOptions = {},
  ): Promise<ConversationPageCacheChunk | null> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    const operation = (async (): Promise<ConversationPageCacheChunk> => {
      const chunk = await this.readConversationCachePrefix(id, (mainPath) =>
        readPreparedConversationChunk(mainPath, undefined, { ...input, signal: options.signal }));
      if (chunk === undefined) {
        throw new Error(`Transcript entry index is out of range: ${input.entryIndex}`);
      }
      return chunk;
    })();
    return raceSessionRead(operation, options);
  }

  /** Stable read-only main + sidecar snapshot with no lock or migration writes. */
  async readFullSnapshot(
    id: string,
    options: SessionReadOptions = {},
  ): Promise<SessionReadSnapshot | null> {
    throwIfSessionReadAborted(options.signal);
    normalizeSessionReadTimeout(options.timeoutMs);
    const startedAt = Date.now();
    const operation = this.serializedRead(id, options, startedAt, async (): Promise<SessionReadSnapshot | null> => {
      const draft = this.drafts.get(id);
      if (draft) {
        const revision = `draft:${id}:${createHash('sha256').update(JSON.stringify(draft)).digest('hex')}`;
        return { data: cloneSessionDataForRead(draft), lineage: structuredClone(draft.lineage ?? null),
          sourceRevision: revision, boundaryRevision: revision, sourceRevisionState: { version: 1, files: [] } };
      }
      const mainPath = await this.resolveSessionLocation(id, true);
      if (mainPath === null) return null;
      return this.readFullSnapshotAtPath(id, mainPath, options.signal, false);
    });
    return raceSessionRead(operation, options);
  }

  private async readFullSnapshotAtPath(
    id: string,
    mainPath: string,
    signal: AbortSignal | undefined,
    allowActiveWriter: boolean,
  ): Promise<SessionReadSnapshot | null> {
    const topologyIdentity = this.verifiedLocationTopology(id);
    const bundle = await readStableSessionBundleAtPath(
      this.sessionsDir,
      id,
      mainPath,
      signal,
      allowActiveWriter,
    );
      const main = bundle.files.find((file) => file.kind === 'main');
      if (main === undefined) {
        throw writerActiveReadError('Session main file moved during the read boundary');
      }
      const persisted = await readPersistedSessionFile(
        main.path,
        true,
        main.bytes.toString('utf8'),
      );
      if (persisted === null) return null;
      const resolved = buildSessionData(persisted, main.path);
      const directory = path.dirname(main.path);
      const sidecars = new Map<string, string | null>([
        [path.join(directory, `${id}.islands.jsonl`), null],
        [path.join(directory, `${id}.archive.jsonl`), null],
      ]);
      for (const file of bundle.files) {
        if (file.kind !== 'main') sidecars.set(file.path, file.bytes.toString('utf8'));
      }
      const archivedEntries = await this.readArchivedEntries(
        id,
        main.path,
        true,
        sidecars,
      );
      const completeEntries = mergeFullLineageEntries(
        archivedEntries,
        resolved.data.lineage?.entries ?? [],
      );
      const lineage: KodaXSessionLineage | null = resolved.data.lineage === undefined
        ? completeEntries.length === 0
          ? null
          : { version: 2, activeEntryId: null, entries: completeEntries }
        : { ...resolved.data.lineage, entries: completeEntries };
      if (!allowActiveWriter) {
        this.assertLocationTopologyUnchanged(id, topologyIdentity);
      }
    return {
      data: cloneSessionDataForRead(resolved.data),
      lineage,
      sourceRevision: bundle.sourceRevision,
      sourceRevisionState: bundle.sourceRevisionState,
      boundaryRevision: bundle.boundaryRevision,
    };
  }

  async readGoalState(id: string): Promise<
    | { readonly found: false }
    | { readonly found: true; readonly goal: KodaXGoalState | null }
  > {
    const draft = this.drafts.get(id);
    if (draft) {
      return { found: true, goal: cloneGoalFromLineage(draft.lineage) };
    }
    const cached = this.goalStateCache.get(id);
    if (cached !== undefined) {
      const currentIdentity = await statStableFileIdentity(cached.filePath);
      if (currentIdentity !== null && sameStableFileIdentity(currentIdentity, cached.mainIdentity)) {
        return { found: true, goal: structuredClone(cached.goal) };
      }
    }
    const resolved = await this.readSession(id, { allowReadCache: true });
    if (resolved === null) {
      this.goalStateCache.delete(id);
      return { found: false };
    }
    if (this.hasPendingErrorRecovery(id, resolved.filePath, resolved.data.errorMetadata)) {
      const recovered = await this.load(id);
      if (recovered === null) {
        this.goalStateCache.delete(id);
        return { found: false };
      }
      return { found: true, goal: cloneGoalFromLineage(recovered.lineage) };
    }
    this.recordGoalStateCache(id, resolved.filePath, resolved.mainIdentity, resolved.data);
    return { found: true, goal: cloneGoalFromLineage(resolved.data.lineage) };
  }

  async load(id: string): Promise<SessionData | null> {
    const draft = this.drafts.get(id);
    if (draft) return cloneSessionDataForRead(draft);
    const resolved = await this.readSession(id, { allowReadCache: true });
    if (!resolved) {
      this.goalStateCache.delete(id);
      return null;
    }

    // Initialize append watermark so subsequent appendSessionDelta calls
    // don't need to fallback to full rewrite.
    this.syncAppendState(
      id,
      resolved.data,
      {
        filePath: resolved.filePath,
        mainIdentity: resolved.mainIdentity,
      },
      resolved.activeMessageCount,
      resolved.uiHistoryAppendBytes,
    );
    this.recordGoalStateCache(id, resolved.filePath, resolved.mainIdentity, resolved.data);

    const { data } = resolved;
    // Label only — used by the no-op `warnMalformedSessionData(filePath, 0)`
    // call below (count 0 returns early). The actual file was already located
    // by `readSession` via the id-only locator.
    const filePath = this.legacyFlatPath(id);

    // v0.7.46 F7 — Workspace-mismatch warning is gated on the explicit
    // `emitMismatchWarnings` flag (default off) rather than the original
    // `!this.hostCwd` gate, which silently fired for any SDK consumer
    // that didn't set cwd (e.g. KodaX Space) — bleeding yellow stderr
    // noise into their UI output channel on every cross-project load.
    // When the flag is off, skip the runtime/git resolution entirely so
    // the common SDK case is also cheap. CLI surfaces that want the
    // legacy warning can opt-in via `new FileSessionStorage({ emitMismatchWarnings: true })`.
    if (this.emitMismatchWarnings) {
      const currentGitRoot = await getGitRoot(this.hostCwd);
      const currentRuntime = await inspectWorkspaceRuntime({ cwd: this.hostCwd });
      const sessionRuntime = resolveSessionRuntimeInfo(data);
      const canonicalMismatch =
        currentRuntime.canonicalRepoRoot
        && sessionRuntime?.canonicalRepoRoot
        && !isSameCanonicalRepo(currentRuntime, sessionRuntime);
      const shouldEmitMismatchWarning = Boolean(canonicalMismatch || (
        currentGitRoot && data.gitRoot && currentGitRoot !== data.gitRoot && !isSameCanonicalRepo(
          currentRuntime,
          { canonicalRepoRoot: data.gitRoot },
        )
      ));
      if (shouldEmitMismatchWarning) {
        writeStorageNotice(chalk.yellow('\n[Warning] Session project mismatch:'));
        if (currentRuntime.workspaceRoot) {
          writeStorageNotice(`  Current workspace:  ${currentRuntime.workspaceRoot}`);
        }
        if (sessionRuntime?.workspaceRoot) {
          writeStorageNotice(`  Session workspace:  ${sessionRuntime.workspaceRoot}`);
        }
        if (currentRuntime.canonicalRepoRoot) {
          writeStorageNotice(`  Current repo:      ${currentRuntime.canonicalRepoRoot}`);
        }
        if (sessionRuntime?.canonicalRepoRoot) {
          writeStorageNotice(`  Session repo:      ${sessionRuntime.canonicalRepoRoot}`);
        } else if (data.gitRoot) {
          writeStorageNotice(`  Session repo:      ${data.gitRoot}`);
        }
        writeStorageNotice('  Continuing anyway...\n');
      }
    }

    if (this.hasPendingErrorRecovery(id, resolved.filePath, data.errorMetadata)) {
      let current: SessionData | null = data;
      let recovered = false;
      await this.serializedWrite(id, async () => {
        const latest = await this.readSession(id);
        if (!latest) {
          current = null;
          return;
        }
        const recovery = await this.recoverIncompleteToolCallsLocked(id, latest);
        if (!recovery.recovered) {
          this.syncAppendState(id, latest.data, {
            filePath: latest.filePath,
            mainIdentity: latest.mainIdentity,
          }, latest.activeMessageCount, latest.uiHistoryAppendBytes);
          this.recordGoalStateCache(id, latest.filePath, latest.mainIdentity, latest.data);
          current = latest.data;
          return;
        }
        this.goalStateCache.delete(id);
        current = recovery.data;
        recovered = true;
      });
      if (recovered) {
        // Neutral wording: the recovery pass ran, but whether the next
        // request is actually wire-valid is decided by the serializer
        // (pairing/ordering repair), not by this cleanup pass.
        writeStorageNotice(chalk.cyan(
          '[Session Recovery] Attempted cleanup of incomplete tool calls from previous session',
        ));
      }
      return current;
    }

    warnMalformedSessionData(filePath, 0);
    return data;
  }

  async has(id: string): Promise<boolean> {
    try {
      return await this.resolveSessionLocation(id) !== null;
    } catch (error: unknown) {
      reportStorageDiagnostic('warn', `Unable to locate Session ${id}.`, error);
      return false;
    }
  }

  async isArchived(id: string): Promise<boolean> {
    const filePath = await this.resolveSessionLocation(id);
    return filePath !== null && path.basename(path.dirname(filePath)) === 'archived';
  }

  async getLineage(id: string): Promise<KodaXSessionLineage | null> {
    const resolved = await this.readSession(id);
    return resolved?.data.lineage ?? null;
  }

  async loadFullLineage(id: string): Promise<KodaXSessionLineage | null> {
    const draft = this.drafts.get(id);
    if (draft) return structuredClone(draft.lineage ?? null);
    return withKodaXFileLock(
      this.sessionWriteLockPath(id),
      async () => {
        const resolved = await this.readSession(id);
        if (!resolved?.data.lineage) return null;
        const archivedEntries = await this.readArchivedEntries(id, resolved.filePath);
        if (archivedEntries.length === 0) return resolved.data.lineage;
        return {
          ...resolved.data.lineage,
          entries: mergeFullLineageEntries(archivedEntries, resolved.data.lineage.entries),
        };
      },
      SESSION_WRITE_LOCK_TIMEOUT_MS,
    );
  }

  async setActiveEntry(
    id: string,
    selector: string,
    options?: { summarizeCurrentBranch?: boolean },
  ): Promise<SessionData | null> {
    let result: SessionData | null = null;
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved?.data.lineage) return;

      const lineage = setSessionLineageActiveEntry(
        resolved.data.lineage,
        selector,
        options,
      );
      if (!lineage) return;

      const nextData: SessionData = {
        ...resolved.data,
        messages: getSessionMessagesFromLineage(lineage),
        lineage,
        uiHistory: [],
      };
      const completeLineage = await this.completeConversationLineage(
        id,
        resolved.filePath,
        lineage,
      );
      const targetPath = await this.writeSessionInternal(id, nextData, {
        createdAt: resolved.createdAt,
        exactTargetPath: resolved.filePath,
        expectedMainIdentity: resolved.mainIdentity,
        conversationLineage: completeLineage,
      });
      await this.syncAppendStateFromFile(id, nextData, targetPath);
      result = nextData;
    });
    return result;
  }

  async rewind(
    id: string,
    selector?: string,
    options?: { historyBoundary?: SessionHistoryBoundary },
  ): Promise<SessionData | null> {
    let result: SessionData | null = null;
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved?.data.lineage) return;
      const historyBoundary = options?.historyBoundary;
      const captured = historyBoundary === undefined
        ? undefined
        : await this.readFullSnapshotAtPath(id, resolved.filePath, undefined, true);
      if (
        captured !== undefined
        && captured?.sourceRevision !== historyBoundary?.sourceRevision
      ) {
        throw new SessionReadError(
          'data_changed',
          `Conversation history boundary is stale for ${id}`,
        );
      }
      const sourceLineage = captured?.lineage ?? resolved.data.lineage;
      if (sourceLineage === null) return;
      const targetId = selector ?? findPreviousUserEntryId(sourceLineage);
      if (!targetId) return;
      const boundaryPath = captured === undefined
        ? undefined
        : completeLineageBoundaryPath(sourceLineage, targetId);
      if (captured !== undefined && boundaryPath === undefined) return;
      if (captured) assertConversationTurnBoundary(
        buildSessionConversationHistory(sourceLineage, captured.sourceRevision), targetId,
        { startEntryId: historyBoundary?.startEntryId, kind: historyBoundary?.kind },
      );
      const rewindSource = boundaryPath === undefined
        ? sourceLineage
        : {
            version: 2 as const,
            activeEntryId: targetId,
            entries: boundaryPath,
          };
      const rewound = rewindSessionLineage(rewindSource, targetId);
      if (!rewound) return;
      const rewindMarker = rewound.entries.at(-1);
      if (rewindMarker?.type !== 'rewind_marker') return;
      const sourceTargetIndex = sourceLineage.entries.findIndex(
        (entry) => entry.id === targetId,
      );
      if (sourceTargetIndex < 0) return;
      const { fromId: _syntheticFromId, ...rewindMarkerBase } = rewindMarker;
      const correctedRewindMarker = {
        ...rewindMarkerBase,
        ...(sourceLineage.activeEntryId !== null
          ? { fromId: sourceLineage.activeEntryId }
          : {}),
        truncatedCount: sourceLineage.entries.length - sourceTargetIndex - 1,
      };
      const lineage: KodaXSessionLineage = {
        ...rewound,
        entries: [...rewound.entries.slice(0, -1), correctedRewindMarker],
      };

      const archivedEntries = await this.readArchivedEntries(id, resolved.filePath);
      const fullEntriesBeforeRewind = captured?.lineage?.entries
        ?? (archivedEntries.length === 0
          ? resolved.data.lineage.entries
          : mergeFullLineageEntries(archivedEntries, resolved.data.lineage.entries));
      const retainedIds = new Set(lineage.entries.map((entry) => entry.id));
      const removedEntries = resolved.data.lineage.entries.filter(
        (entry) => !retainedIds.has(entry.id),
      );
      const nextData: SessionData = {
        ...resolved.data,
        messages: getSessionMessagesFromLineage(lineage),
        lineage,
        uiHistory: [],
      };
      await this.appendIslandArchive(
        id,
        nextData,
        removedEntries,
        correctedRewindMarker.id,
        [...fullEntriesBeforeRewind, correctedRewindMarker],
        resolved.filePath,
      );
      const completeLineage = await this.completeConversationLineage(
        id,
        resolved.filePath,
        lineage,
      );
      const targetPath = await this.writeSessionInternal(id, nextData, {
        createdAt: resolved.createdAt,
        exactTargetPath: resolved.filePath,
        expectedMainIdentity: resolved.mainIdentity,
        conversationLineage: completeLineage,
      });
      await this.syncAppendStateFromFile(id, nextData, targetPath);
      result = nextData;
    });
    return result;
  }

  async setLabel(id: string, selector: string, label?: string): Promise<SessionData | null> {
    let result: SessionData | null = null;
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved?.data.lineage) return;

      const lineage = appendSessionLineageLabel(resolved.data.lineage, selector, label);
      if (!lineage) return;

      const nextData: SessionData = {
        ...resolved.data,
        lineage,
      };
      const completeLineage = await this.completeConversationLineage(
        id,
        resolved.filePath,
        lineage,
      );
      const targetPath = await this.writeSessionInternal(id, nextData, {
        createdAt: resolved.createdAt,
        exactTargetPath: resolved.filePath,
        expectedMainIdentity: resolved.mainIdentity,
        conversationLineage: completeLineage,
      });
      await this.syncAppendStateFromFile(id, nextData, targetPath);
      result = nextData;
    });
    return result;
  }

  /** Seed only the committed model history. Never copy a parent's active task, approvals or Actor tree. */
  async saveSideSnapshot(parent: string, child: string, source: SessionData): Promise<string | null> {
    const lineage = source.lineage ?? createSessionLineage(source.messages);
    const pending = new Set<string>();
    let boundary: string | null = null;
    for (const entry of getSessionLineagePath(lineage)) {
      if (entry.type === 'message' && Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block.type === 'tool_use') {
            if (pending.has(block.id)) throw new Error('Side conversation contains a duplicate active tool call.');
            pending.add(block.id);
          }
          if (block.type === 'tool_result' && !pending.delete(block.tool_use_id)) {
            throw new Error('Side conversation history contains an unmatched tool result.');
          }
        }
      }
      if (pending.size === 0) boundary = entry.id;
    }
    const prefix = boundary === null ? createSessionLineage([]) : forkSessionLineage(lineage, boundary);
    if (!prefix) throw new Error('Side conversation history boundary is unavailable.');
    let visual: Awaited<ReturnType<typeof prepareVisualSessionFork>> | undefined;
    if (source.extensionRecords?.some(record => record.extensionId === 'kodax.visual')) {
      visual = await prepareVisualSessionFork({ sessionsDir: this.sessionsDir, parentId: parent, childId: child,
        records: source.extensionRecords, sourceLineage: lineage, lineage: prefix });
    }
    const history = visual?.lineage ?? prefix;
    history.entries = history.entries.filter(entry => entry.type !== 'goal' && entry.type !== 'label');
    const reference = (message: KodaXMessage): KodaXMessage => {
      const content = typeof message.content === 'string' ? message.content
        : message.content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking');
      return { role: message.role === 'system' ? 'user' : message.role,
        content: content.length > 0 ? content : '[Earlier reasoning omitted]' };
    };
    // Keep logical entry identities so fork-owned visual observations remain addressable.
    for (const entry of history.entries) {
      if (entry.type === 'message') entry.message = reference(entry.message);
      if (entry.type === 'compaction' && entry.postCompactAttachments) {
        entry.postCompactAttachments = entry.postCompactAttachments.map(reference);
      }
    }
    const messages = getSessionMessagesFromLineage(history);
    messages.push({ role: 'user', _synthetic: true, _source: 'side-boundary',
      content: SIDE_BOUNDARY_TEXT });
    const { temporary: _temporary, sessionPromotion: _promotion, workModeLocked: _locked, ...runtimeInfo } = source.runtimeInfo ?? {};
    try {
      await this.save(child, { title: 'Side chat', gitRoot: source.gitRoot, runtimeInfo, messages,
        lineage: createSessionLineage(messages, history),
        ...(visual ? { extensionRecords: visual.records.filter(record => record.extensionId === 'kodax.visual') } : {}) });
    } catch (error) {
      if (visual && !await this.readSession(child)) await discardVisualSessionFork(this.sessionsDir, child);
      throw error;
    }
    return boundary;
  }

  async fork(
    id: string,
    selector?: string,
    options?: {
      before?: boolean;
      sessionId?: string;
      title?: string;
      historyBoundary?: SessionHistoryBoundary;
      /** The request that asked for the fork, kept on it so the request sent again can find it. */
      creationRequest?: NonNullable<KodaXSessionRuntimeInfo['creationRequest']>;
    },
  ): Promise<{ sessionId: string; data: SessionData } | null> {
    let result: { sessionId: string; data: SessionData } | null = null;
    // Serialize on the SOURCE session (the one being read)
    await this.withSessionLock(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved?.data.lineage) return;
      const historyBoundary = options?.historyBoundary;
      const captured = historyBoundary === undefined
        ? undefined
        : await this.readFullSnapshotAtPath(id, resolved.filePath, undefined, true);
      if (
        captured !== undefined
        && captured?.sourceRevision !== historyBoundary?.sourceRevision
      ) {
        throw new SessionReadError(
          'data_changed',
          `Conversation history boundary is stale for ${id}`,
        );
      }
      if (historyBoundary !== undefined && captured === null) return;
      const hasVisualRecords = resolved.data.extensionRecords?.some(record => record.extensionId === 'kodax.visual') === true;
      const visualSnapshot = hasVisualRecords && captured === undefined
        ? await this.readFullSnapshotAtPath(id, resolved.filePath, undefined, true) : undefined;
      if (hasVisualRecords && !(captured ?? visualSnapshot)?.lineage) throw new Error('Visual fork requires complete source lineage.');
      const sourceLineage = captured?.lineage ?? visualSnapshot?.lineage ?? resolved.data.lineage;
      if (sourceLineage === null) return;
      const boundaryPath = captured !== undefined && selector !== undefined
        ? completeLineageBoundaryPath(sourceLineage, selector) : undefined;
      if (
        captured !== undefined
        && (
          selector === undefined
          || boundaryPath === undefined
        )
      ) {
        return;
      }
      if (captured && selector !== undefined) assertConversationTurnBoundary(
        buildSessionConversationHistory(sourceLineage, captured.sourceRevision), selector,
        { before: options?.before, startEntryId: historyBoundary?.startEntryId, kind: historyBoundary?.kind },
      );
      const projectionStartedAt = Date.now();
      if (options?.before === true && captured === undefined) throw new Error('Fork before requires a canonical history boundary.');
      const targetId = options?.before === true ? boundaryPath?.at(-2)?.id : selector;
      const lineage = captured === undefined
        ? forkSessionLineage(sourceLineage, selector)
        : captured === null
          ? null
          : targetId === undefined
            ? createSessionLineage([])
            : forkSessionConversationLineage(
                sourceLineage,
                targetId,
                captured.sourceRevision,
                () => assertSessionReadBudget({}, projectionStartedAt),
              );
      if (!lineage) return;

      const sessionId = options?.sessionId ?? await generateSessionId();
      this.assertWritableSession(sessionId);
      if (hasVisualRecords && sessionId === id) throw new Error('Visual fork target Session already exists.');
      if (hasVisualRecords && await this.readSession(sessionId)) throw new Error('Visual fork target Session already exists.');
      const persistFork = async (): Promise<void> => {
        if (hasVisualRecords && await this.readSession(sessionId)) throw new Error('Visual fork target Session already exists.');
        const visual = hasVisualRecords ? await prepareVisualSessionFork({ sessionsDir: this.sessionsDir, parentId: id, childId: sessionId,
          records: resolved.data.extensionRecords ?? [], sourceLineage, lineage }) : undefined;
        const forkedLineage = visual?.lineage ?? lineage;
        const { creationRequest: _sourceRequest, ...inheritedRuntimeInfo } = resolved.data.runtimeInfo ?? {};
        const forked: SessionData = {
          lastMessageAt: latestSessionMessageAt(forkedLineage.entries, undefined, sourceLineage.entries),
          messages: getSessionMessagesFromLineage(forkedLineage),
          title: options?.title ?? resolved.data.title,
          gitRoot: resolved.data.gitRoot,
          tag: resolved.data.tag,
          // FEATURE_247 (R5) — inherit runtime identity (workspace + profile /
          // provider / model / permission mode) so a forked Partner session stays
          // a Partner. Previously runtimeInfo was dropped entirely on fork.
          // The request that made the source stays with the source: the fork
          // carries the one that asked for the fork, when one did.
          runtimeInfo: resolved.data.runtimeInfo || options?.creationRequest
            ? { ...inheritedRuntimeInfo, ...(options?.creationRequest ? { creationRequest: options.creationRequest } : {}) }
            : undefined,
          uiHistory: resolved.data.uiHistory
            ? resolved.data.uiHistory.map((item) => ({ ...item }))
            : undefined,
          extensionState: resolved.data.extensionState
            ? structuredClone(resolved.data.extensionState)
            : undefined,
          artifactLedger: resolved.data.artifactLedger
            ? structuredClone(resolved.data.artifactLedger)
            : undefined,
          extensionRecords: visual?.records ?? (resolved.data.extensionRecords
            ? structuredClone(resolved.data.extensionRecords)
            : undefined),
          lineage: forkedLineage,
      };
      // Fork writes to a NEW session id — serialize on that id too
      try {
        await this.writeSessionInternal(sessionId, forked, { conversationLineage: forkedLineage });
      } catch (error) {
        // A late index failure can follow the canonical write. Keep media if commit is uncertain.
          try {
            if (visual && !await this.readSession(sessionId)) await discardVisualSessionFork(this.sessionsDir, sessionId);
          } catch (recoveryError) {
            throw new AggregateError([error, recoveryError], `Visual fork ${sessionId} write and recovery failed.`);
          }
        throw error;
      }
      result = { sessionId, data: forked };
      };
      if (hasVisualRecords) await this.serializedWrite(sessionId, persistFork);
      else await persistFork();
    });
    return result;
  }

  /**
   * v0.7.46 — `opts.limit` added so SDK consumers can request more than
   * the legacy 10-entry cap. Default stays at 10 to preserve the
   * interactive REPL picker's behavior. The `public-api.ts` fast path
   * forwards the caller's `limit`; `deleteAll()` passes a large value
   * so it can enumerate ALL sessions for the gitRoot.
   *
   * v0.7.46 — return now carries `createdAt` so the fast path in
   * `public-api.ts` no longer silently strips it. Pre-v0.7.46 callers
   * that only destructured `{id, title, msgCount, runtimeInfo}` are
   * unaffected (extra fields are ignored).
   */
  private async readDirectoryCached(directory: string): Promise<{
    readonly files: readonly string[];
    readonly complete: boolean;
    readonly cacheHit: boolean;
  }> {
    const observedAt = Date.now();
    const identity = await statStableFileIdentity(directory);
    if (identity === null) {
      const existedBefore = this.listDirCache.delete(directory);
      return { files: [], complete: true, cacheHit: !existedBefore };
    }
    const cached = this.listDirCache.get(directory);
    if (cached !== undefined && sameStableFileIdentity(cached.identity, identity)) {
      return { files: cached.files, complete: true, cacheHit: true };
    }
    try {
      const files = await fs.readdir(directory);
      const after = await statStableFileIdentity(directory);
      if (after !== null && sameStableFileIdentity(identity, after) && !isRacyStableFileIdentity(after, observedAt)) {
        this.listDirCache.set(directory, { identity: after, files });
      }
      return { files, complete: true, cacheHit: false };
    } catch (error: unknown) {
      this.listDirCache.delete(directory);
      return {
        files: [],
        complete: (error as NodeJS.ErrnoException).code === 'ENOENT',
        cacheHit: false,
      };
    }
  }

  private async areProjectDirsStillCached(
    expectedDirNames: readonly string[],
    concurrency: number,
  ): Promise<boolean> {
    const recheckTop = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    const recheckDirs = recheckTop
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    if (
      recheckDirs.length !== expectedDirNames.length
      || !recheckDirs.every((name, idx) => name === expectedDirNames[idx])
    ) {
      return false;
    }
    for (let offset = 0; offset < recheckDirs.length; offset += concurrency) {
      const checks = await Promise.all(
        recheckDirs.slice(offset, offset + concurrency).map(async (key) => {
          const projectDir = this.projectDir(key);
          const [active, archived] = await Promise.all([
            this.readDirectoryCached(projectDir),
            this.readDirectoryCached(path.join(projectDir, 'archived')),
          ]);
          return active.cacheHit && archived.cacheHit;
        }),
      );
      if (!checks.every(Boolean)) {
        return false;
      }
    }
    return true;
  }

  private async readCachedSessionListEntry(
    filePath: string,
    archived: boolean,
  ): Promise<CachedSessionListEntry | null> {
    const observedAt = Date.now();
    const before = await statStableFileIdentity(filePath);
    if (before === null) {
      this.listSummaryCache.delete(filePath);
      return null;
    }
    const cached = this.listSummaryCache.get(filePath);
    if (
      cached !== undefined
      && sameStableFileIdentity(cached.identity, before)
      && (cached.entry === null || cached.entry.archived === archived)
    ) {
      return cached.entry;
    }
    let entry: CachedSessionListEntry | null = null;
    try {
      const first = await readEffectiveSessionMetadata(filePath);
      if (first) {
        if (isRecord(first) && first._type === 'meta') {
          const sessionGitRoot = typeof first.gitRoot === 'string' ? first.gitRoot : '';
          const sessionRuntime = isKodaXSessionRuntimeInfo(first.runtimeInfo)
            ? first.runtimeInfo
            : undefined;
          const scope: KodaXSessionScope = first.scope === 'managed-task-worker'
            ? 'managed-task-worker'
            : 'user';
          const extensionRecordCount =
            typeof first.extensionRecordCount === 'number' && first.extensionRecordCount > 0
              ? first.extensionRecordCount
              : 0;
          const activeMessageCount =
            typeof first.activeMessageCount === 'number' && first.activeMessageCount >= 0
              ? first.activeMessageCount
              : Math.max(0, (await countSessionLines(filePath)) - 1 - extensionRecordCount);
          let resumeItemCount = countEffectiveResumableSessionItems(activeMessageCount, first);
          if (!archived && scope === 'user' && resumeItemCount === 0) {
            const latest = await readPersistedSessionFile(filePath);
            const latestActiveMessageCount = latest?.meta?.activeMessageCount;
            resumeItemCount = countResumableSessionItems(
              typeof latestActiveMessageCount === 'number' ? latestActiveMessageCount : 0,
              latest?.meta?.uiHistory,
            );
          }
          const runtimeInfo = sessionRuntime
            ? { ...sessionRuntime }
            : sessionGitRoot
              ? { canonicalRepoRoot: sessionGitRoot }
              : undefined;
          entry = {
            id: path.basename(filePath, '.jsonl'),
            title: typeof first.title === 'string' ? first.title : '',
            msgCount: resumeItemCount,
            ...(typeof first.tag === 'string' ? { tag: first.tag } : {}),
            ...(typeof first.createdAt === 'string' ? { createdAt: first.createdAt } : {}),
            ...(validSessionTimestamp(first.lastMessageAt) !== undefined
              ? { lastMessageAt: validSessionTimestamp(first.lastMessageAt) }
              : {}),
            ...(runtimeInfo ? { runtimeInfo } : {}),
            ...(sessionGitRoot ? { gitRoot: sessionGitRoot } : {}),
            scope,
            archived,
          };
        } else {
          const lineCount = await countSessionLines(filePath);
          entry = {
            id: path.basename(filePath, '.jsonl'),
            title: '',
            msgCount: lineCount,
            scope: 'user',
            archived,
          };
        }
      }
    } catch {
      return null;
    }
    const after = await statStableFileIdentity(filePath);
    if (after !== null && sameStableFileIdentity(before, after) && !isRacyStableFileIdentity(after, observedAt)) {
      this.listSummaryCache.set(filePath, { identity: after, entry });
    }
    return entry;
  }

  async list(
    gitRoot?: string,
    opts?: { limit?: number; includeArchived?: boolean },
  ): Promise<Array<{
    id: string;
    title: string;
    msgCount: number;
    tag?: string;
    runtimeInfo?: KodaXSessionRuntimeInfo;
    archived?: boolean;
    createdAt?: string;
    lastMessageAt?: string;
  }>> {
    const requestedGitRoot = gitRoot && gitRoot.trim() ? gitRoot : undefined;
    const includeArchived = opts?.includeArchived === true;
    const limit = opts?.limit ?? 10;
    const inFlightKey = `${requestedGitRoot ?? ''}\u0000${includeArchived ? '1' : '0'}`;
    let pending = this.listInFlight.get(inFlightKey);
    if (pending === undefined) {
      pending = this.listAllSorted(requestedGitRoot, includeArchived).finally(() => {
        if (this.listInFlight.get(inFlightKey) === pending) {
          this.listInFlight.delete(inFlightKey);
        }
      });
      this.listInFlight.set(inFlightKey, pending);
    }
    const sorted = await pending;
    return sorted.slice(0, limit).map((item) => ({
      id: item.id,
      title: item.title,
      msgCount: item.msgCount,
      ...(item.tag !== undefined ? { tag: item.tag } : {}),
      ...(item.runtimeInfo ? { runtimeInfo: { ...item.runtimeInfo } } : {}),
      ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
      ...(item.lastMessageAt !== undefined ? { lastMessageAt: item.lastMessageAt } : {}),
      ...(item.archived ? { archived: true } : {}),
    }));
  }

  private async listAllSorted(
    requestedGitRoot: string | undefined,
    includeArchived: boolean,
  ): Promise<readonly SessionListResultEntry[]> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    const hasProjectIntent = requestedGitRoot !== undefined || this.hostCwd !== undefined;
    const currentGitRoot =
      requestedGitRoot ?? (this.hostCwd ? await getGitRoot(this.hostCwd) : null);
    const currentRuntime = hasProjectIntent
      ? await inspectWorkspaceRuntime({
          cwd: currentGitRoot ?? this.hostCwd ?? process.cwd(),
        })
      : undefined;
    const indexRoot = currentRuntime?.canonicalRepoRoot ?? currentGitRoot ?? this.hostCwd;
    const discovery = indexRoot ? await resolveSessionDiscoveryRoots(indexRoot) : undefined;
    const discoveryRoots = discovery ? [discovery.canonicalProjectRoot, ...discovery.compatibleRoots] : [];
    const globalTopologyBefore = !hasProjectIntent && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))
      ? this.readSessionTopologyIdentitySync('', 'global')
      : undefined;
    const warmWitness = !hasProjectIntent && globalTopologyBefore !== undefined
      && this.lastGlobalLocationTraversalWitness !== undefined
      && sameStableFileIdentity(globalTopologyBefore.root, this.lastGlobalLocationTraversalWitness.root)
      && globalTopologyBefore.epoch === this.lastGlobalLocationTraversalWitness.epoch
      ? this.lastGlobalLocationTraversalWitness
      : undefined;
    let locationBoundary = hasProjectIntent || warmWitness !== undefined
      ? undefined
      : await this.beginSessionLocationTraversalAsync();
    const topEntries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    const candidatePaths: Array<{ path: string; archived: boolean }> = [];
    const indexedResumeEntries = new Map<string, ResumeIndexEntry>();
    const locatedPaths: string[] = [];
    const currentProjectIdentity = currentRuntime === undefined
      ? undefined
      : deriveProjectKeyFromData({
          gitRoot: currentGitRoot ?? undefined,
          runtimeInfo: currentRuntime,
        });
    const currentProjectKey = currentProjectIdentity?.key;
    const isSidecar = (f: string): boolean => f.endsWith('.archive.jsonl') || f.endsWith('.islands.jsonl');
    const projectDirNames = currentProjectKey !== undefined
      ? [...new Set([currentProjectKey, ...discoveryRoots.map(root => deriveProjectKeyFromRoot(root).key)])]
      : topEntries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
    let locationTraversalComplete = !hasProjectIntent;
    let allDirsCacheHit = true;
    const LIST_DIRECTORY_CONCURRENCY = 16;
    for (let offset = 0; offset < projectDirNames.length; offset += LIST_DIRECTORY_CONCURRENCY) {
      const projectFiles = await Promise.all(
        projectDirNames.slice(offset, offset + LIST_DIRECTORY_CONCURRENCY).map(async (key) => {
          const projectDir = this.projectDir(key);
          const shouldMaintainResumeIndex = hasProjectIntent && Boolean(indexRoot) && key === currentProjectKey;
          const [active, archived, existingResumeEntries] = await Promise.all([
            this.readDirectoryCached(projectDir),
            this.readDirectoryCached(path.join(projectDir, 'archived')),
            shouldMaintainResumeIndex
              ? readResumeIndex(projectDir).catch((error: unknown) => {
                  reportStorageDiagnostic('warn', `Unable to read the resume index in ${key}.`, error);
                  return undefined;
                })
              : Promise.resolve(undefined),
          ]);
          let resumeEntries = existingResumeEntries;
          if (resumeEntries === undefined && shouldMaintainResumeIndex && indexRoot) {
            await maintainProjectResumeIndex({ sessionsDir: this.sessionsDir, projectRoot: indexRoot });
            resumeEntries = await readResumeIndex(projectDir).catch((error: unknown) => {
              reportStorageDiagnostic('warn', `Unable to read the rebuilt resume index in ${key}.`, error);
              return undefined;
            });
          }
          return { projectDir, active, archived, resumeEntries };
        }),
      );
      for (const project of projectFiles) {
        const projectResumeById = new Map(
          project.resumeEntries?.map((entry) => [entry.id, entry] as const) ?? [],
        );
        if (!project.active.complete || !project.archived.complete) {
          locationTraversalComplete = false;
        }
        if (!project.active.cacheHit || !project.archived.cacheHit) {
          allDirsCacheHit = false;
        }
        for (const file of project.active.files) {
          if (!file.endsWith('.jsonl') || isSidecar(file)) continue;
          const filePath = path.join(project.projectDir, file);
          locatedPaths.push(filePath);
          candidatePaths.push({ path: filePath, archived: false });
          const indexed = projectResumeById.get(path.basename(file, '.jsonl'));
          if (indexed !== undefined) indexedResumeEntries.set(filePath, indexed);
        }
        for (const file of project.archived.files) {
          if (!file.endsWith('.jsonl') || isSidecar(file)) continue;
          const filePath = path.join(project.projectDir, 'archived', file);
          locatedPaths.push(filePath);
          if (includeArchived) {
            candidatePaths.push({ path: filePath, archived: true });
          }
        }
      }
      if (offset + LIST_DIRECTORY_CONCURRENCY < projectDirNames.length) {
        await yieldStorageEventLoop();
      }
    }
    const topLevelSessionNames: string[] = [];
    for (const e of topEntries) {
      if (
        e.isFile() &&
        e.name.endsWith('.jsonl') &&
        !isSidecar(e.name) &&
        !e.name.startsWith('archived-') &&
        !e.name.startsWith('.')
      ) {
        topLevelSessionNames.push(e.name);
        const filePath = path.join(this.sessionsDir, e.name);
        locatedPaths.push(filePath);
        candidatePaths.push({ path: filePath, archived: false });
      }
    }
    topLevelSessionNames.sort();
    const topLevelSessionNamesDigest = topLevelSessionNames.length === 0
      ? ''
      : createHash('sha256').update(topLevelSessionNames.join('\0')).digest('hex');

    if (hasProjectIntent) {
      this.indexSessionLocations(locatedPaths, false);
    } else {
      const warmWitnessHeld = warmWitness !== undefined
        && allDirsCacheHit
        && locationTraversalComplete
        && warmWitness.topLevelSessionNamesDigest === topLevelSessionNamesDigest
        && warmWitness.projectDirNames.length === projectDirNames.length
        && warmWitness.projectDirNames.every((name, idx) => name === projectDirNames[idx])
        && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir));
      if (!warmWitnessHeld) {
        this.lastGlobalLocationTraversalWitness = undefined;
        if (locationBoundary === undefined) {
          // A warm-witness miss means directories changed since the prior global
          // traversal; capture a fresh boundary and confirm directories stayed stable.
          locationBoundary = await this.beginSessionLocationTraversalAsync();
          if (!(await this.areProjectDirsStillCached(projectDirNames, LIST_DIRECTORY_CONCURRENCY))) {
            locationTraversalComplete = false;
          }
        }
        const committed = await this.completeSessionLocationTraversalAsync(
          locationBoundary,
          locatedPaths,
          locationTraversalComplete,
        );
        if (committed) {
          const afterGlobal = this.readSessionTopologyIdentitySync('', 'global');
          if (afterGlobal !== undefined && !fsSync.existsSync(sessionLocationTopologyLockPath(this.sessionsDir))) {
            this.lastGlobalLocationTraversalWitness = {
              root: afterGlobal.root,
              epoch: afterGlobal.epoch,
              projectDirNames,
              topLevelSessionNamesDigest,
            };
          }
        }
      }
    }

    if (!hasProjectIntent && locationTraversalComplete) {
      const livePaths = new Set(locatedPaths);
      for (const cachedPath of this.listSummaryCache.keys()) {
        if (!livePaths.has(cachedPath)) this.listSummaryCache.delete(cachedPath);
      }
    }

    const projectRootsFilter = currentRuntime !== undefined && currentProjectKey !== undefined
      ? [
          currentRuntime.canonicalRepoRoot,
          currentRuntime.workspaceRoot,
          currentRuntime.executionCwd,
          currentGitRoot,
          ...discoveryRoots,
        ].filter((root): root is string => typeof root === 'string' && root.length > 0)
      : undefined;

    const sessions: SessionListResultEntry[] = [];
    const LIST_READ_CONCURRENCY = 64;
    const seenIds = new Set<string>();
    for (let i = 0; i < candidatePaths.length; i += LIST_READ_CONCURRENCY) {
      const batch = await Promise.all(
        candidatePaths.slice(i, i + LIST_READ_CONCURRENCY).map(async (candidate) => {
          const entry = await this.readCachedSessionListEntry(candidate.path, candidate.archived);
          if (!entry || entry.scope !== 'user') return null;
          if (projectRootsFilter !== undefined) {
            const sameProject = sessionProjectMatchesAnyRoot({
              gitRoot: entry.gitRoot,
              runtimeInfo: entry.runtimeInfo,
            }, projectRootsFilter);
            if (!sameProject) return null;
          }
          const indexedResume = candidate.archived ? undefined : indexedResumeEntries.get(candidate.path);
          return {
            id: entry.id,
            title: indexedResume?.title ?? entry.title,
            msgCount: indexedResume?.msgCount ?? entry.msgCount,
            ...(entry.tag !== undefined ? { tag: entry.tag } : {}),
            ...(entry.runtimeInfo ? { runtimeInfo: entry.runtimeInfo } : {}),
            ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
            ...(indexedResume?.lastMessageAt ?? entry.lastMessageAt
              ? { lastMessageAt: indexedResume?.lastMessageAt ?? entry.lastMessageAt }
              : {}),
            ...(candidate.archived ? { archived: true } : {}),
          } satisfies SessionListResultEntry;
        }),
      );
      for (const entry of batch) {
        if (entry && !seenIds.has(entry.id)) {
          seenIds.add(entry.id);
          sessions.push(entry);
        }
      }
      if (i + LIST_READ_CONCURRENCY < candidatePaths.length) {
        await yieldStorageEventLoop();
      }
    }

    return sessions.sort(compareSessionRecency);
  }

  /**
   * Targeted single-session summary read used for incremental HostDocument updates.
   * Mirrors `list()` for one active user-scoped session without scanning all projects.
   */
  async readListEntry(id: string): Promise<{
    id: string;
    title: string;
    msgCount: number;
    tag?: string;
    runtimeInfo?: KodaXSessionRuntimeInfo;
    createdAt?: string;
    lastMessageAt?: string;
  } | null> {
    if (this.drafts.has(id)) return null;
    const filePath = await this.resolveSessionLocation(id, false);
    if (!filePath) return null;
    if (
      path.basename(path.dirname(filePath)) === 'archived'
      || path.basename(filePath).startsWith('archived-')
    ) {
      return null;
    }
    const entry = await this.readCachedSessionListEntry(filePath, false);
    if (!entry || entry.scope !== 'user') return null;
    return {
      id: entry.id,
      title: entry.title,
      msgCount: entry.msgCount,
      ...(entry.tag !== undefined ? { tag: entry.tag } : {}),
      ...(entry.runtimeInfo ? { runtimeInfo: { ...entry.runtimeInfo } } : {}),
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
      ...(entry.lastMessageAt !== undefined ? { lastMessageAt: entry.lastMessageAt } : {}),
    };
  }

  /**
   * FEATURE_219 Phase 4 — whole-session archive (ADR-038 §4). Moves the session
   * file together with its island sidecar into `<projectKey>/archived/`. Paired
   * (never orphans the sidecar). No-op + returns false for a missing session.
   */
  async archive(id: string): Promise<boolean> {
    return this.archiveWithActorOwner(id);
  }

  async archiveOwned(id: string, ownerId: string): Promise<boolean> {
    return this.archiveWithActorOwner(id, ownerId);
  }

  private sessionConversationCacheMainPaths(id: string, mainPath: string): readonly string[] {
    const directory = path.dirname(mainPath);
    const counterpart = path.basename(directory) === 'archived'
      ? path.join(path.dirname(directory), `${id}.jsonl`)
      : path.join(directory, 'archived', `${id}.jsonl`);
    return [mainPath, counterpart, this.legacyFlatPath(id)];
  }

  private async removeSessionConversationCaches(id: string, mainPath: string): Promise<void> {
    const seen = new Set<string>();
    for (const candidate of this.sessionConversationCacheMainPaths(id, mainPath)) {
      const normalized = path.resolve(candidate);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      await removeConversationPageCache(candidate);
    }
  }

  private async removeResumeMembership(id: string, mainPath: string): Promise<void> {
    try {
      await commitResumeIndexEntry(
        resumeIndexProjectDir(mainPath),
        createResumeIndexEntry(id, '', 0),
        false,
      );
    } catch (error: unknown) {
      reportStorageDiagnostic('warn', `Unable to remove ${id} from the resume index.`, error);
    }
  }

  private async archiveWithActorOwner(
    id: string,
    expectedOwnerId?: string,
  ): Promise<boolean> {
    // Serialized through the per-session write queue so a concurrent
    // appendSessionDelta / save can't write to a path we're moving.
    let result = false;
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved) return;
      this.assertActorFileOwner(resolved.data.actorSnapshot, expectedOwnerId);
      const dir = path.dirname(resolved.filePath);
      if (path.basename(dir) === 'archived') {
        for (const detached of this.sessionConversationCacheMainPaths(id, resolved.filePath).slice(1)) {
          await removeConversationPageCache(detached);
        }
        await this.removeResumeMembership(id, resolved.filePath);
        result = true; // already archived
        return;
      }
      const verifiedTopology = this.verifiedLocationTopology(id);
      const archivedDir = path.join(dir, 'archived');
      await this.removeSessionConversationCaches(id, resolved.filePath);
      await this.withSessionLocationTopologyChange(
        () => this.movePair(id, dir, archivedDir),
      );
      await this.removeResumeMembership(id, resolved.filePath);
      const currentTopology = this.readSessionTopologyIdentitySync(id);
      const globallyVerified = verifiedTopology !== undefined
        && currentTopology !== undefined;
      this.sessionLocations.set(id, {
        kind: 'located',
        filePath: path.join(archivedDir, `${id}.jsonl`),
        globallyVerified,
        ...(globallyVerified
          ? { topologyIdentity: currentTopology }
          : {}),
      });
      await this.finishMovedSessionPath(id, path.join(archivedDir, `${id}.jsonl`));
      result = true;
    });
    return result;
  }

  private async finishMovedSessionPath(
    id: string,
    movedPath: string,
  ): Promise<void> {
    this.appendState.delete(id);
    this.syncedMainIdentities.delete(id);
    this.staleResumeIndexSessions.delete(id);
    this.cleanArchiveBoundaries.delete(id);
    this.goalStateCache.delete(id);
    this.lineageIdentityFilterHashes.delete(id);
    this.invalidateSessionCachesForId(id);
    await this.rebuildConversationCache(id, movedPath);
  }

  /** Restore an archived session back into its project directory. */
  async unarchive(id: string): Promise<boolean> {
    return this.unarchiveWithActorOwner(id);
  }

  async unarchiveOwned(id: string, ownerId: string): Promise<boolean> {
    return this.unarchiveWithActorOwner(id, ownerId);
  }

  private async unarchiveWithActorOwner(
    id: string,
    expectedOwnerId?: string,
  ): Promise<boolean> {
    let result = false;
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved) return;
      this.assertActorFileOwner(resolved.data.actorSnapshot, expectedOwnerId);
      const dir = path.dirname(resolved.filePath);
      if (path.basename(dir) !== 'archived') {
        for (const detached of this.sessionConversationCacheMainPaths(id, resolved.filePath).slice(1)) {
          await removeConversationPageCache(detached);
        }
        result = true; // not archived
        return;
      }
      const verifiedTopology = this.verifiedLocationTopology(id);
      const activeDir = path.dirname(dir);
      const activeMessageCount = resolved.data.lineage
        ? countActiveLineageMessages(resolved.data.lineage)
        : resolved.data.messages.length;
      const resumeItemCount = countResumableSessionItems(
        activeMessageCount,
        resolved.data.uiHistory,
      );
      const resumable = resolved.data.scope !== 'managed-task-worker'
        && resumeItemCount > 0;
      const resumeEntry = createResumeIndexEntry(
        id,
        resolved.data.title,
        resumeItemCount,
        resolved.createdAt,
        resolved.data.runtimeInfo?.surface,
      );
      if (resumable) {
        try {
          await prepareResumeIndexEntry(activeDir, resumeEntry);
        } catch (error: unknown) {
          reportStorageDiagnostic('warn', `Unable to prepare the resume index for ${id}.`, error);
        }
      }
      await this.removeSessionConversationCaches(id, resolved.filePath);
      await this.withSessionLocationTopologyChange(
        () => this.movePair(id, dir, activeDir),
      );
      try {
        await commitResumeIndexEntry(
          activeDir,
          resumeEntry,
          resumable,
        );
      } catch (error: unknown) {
        reportStorageDiagnostic('warn', `Unable to refresh the resume index for ${id}.`, error);
      }
      const currentTopology = this.readSessionTopologyIdentitySync(id);
      const globallyVerified = verifiedTopology !== undefined
        && currentTopology !== undefined;
      this.sessionLocations.set(id, {
        kind: 'located',
        filePath: path.join(activeDir, `${id}.jsonl`),
        globallyVerified,
        ...(globallyVerified
          ? { topologyIdentity: currentTopology }
          : {}),
      });
      await this.finishMovedSessionPath(id, path.join(activeDir, `${id}.jsonl`));
      result = true;
    });
    return result;
  }

  /**
   * Move a session + modern and legacy island sidecars between two directories. Propagates a
   * non-ENOENT rename error (e.g. Windows file-in-use) so a partial move is
   * surfaced as a failure instead of silently splitting main + sidecar.
   */
  private async movePair(id: string, fromDir: string, toDir: string): Promise<void> {
    const reservedNames = [`${id}.jsonl`, `${id}.islands.jsonl`, `${id}.archive.jsonl`];
    for (const name of reservedNames) {
      if (fsSync.existsSync(path.join(toDir, name))) {
        throw new Error(`Refusing to overwrite existing Session archive file: ${name}`);
      }
    }
    await fs.mkdir(toDir, { recursive: true });
    const names = reservedNames.filter(
      (name) => fsSync.existsSync(path.join(fromDir, name)),
    );
    const moved: string[] = [];
    try {
      for (const name of names) {
        const src = path.join(fromDir, name);
        await fs.rename(src, path.join(toDir, name));
        moved.push(name);
      }
    } catch (error: unknown) {
      const rollbackErrors: unknown[] = [];
      for (const name of moved.reverse()) {
        try {
          await fs.rename(path.join(toDir, name), path.join(fromDir, name));
        } catch (rollbackError: unknown) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Session ${id} move failed and rollback was incomplete.`,
        );
      }
      throw error;
    }
  }

  /**
   * Remove a complete Session file set without exposing a partial failure.
   * Every canonical path is first renamed to an ignored tombstone. A staging
   * failure rolls all prior renames back; only after the full set is hidden do
   * we unlink tombstones. A locked tombstone is recoverable and no longer
   * represents a live Session, so cleanup failure is diagnostic rather than a
   * failed logical deletion.
   */
  private async removeFileSetAtomically(
    id: string,
    targets: readonly string[],
    directories: ReadonlySet<string> = new Set(),
  ): Promise<number> {
    const staged: Array<{ readonly source: string; readonly tombstone: string }> = [];
    try {
      for (const source of [...new Set(targets)]) {
        const tombstone = `${source}.${process.pid}.${Date.now()}.${sessionTempSequence++}.deleting.tmp`;
        try {
          await fs.rename(source, tombstone);
          staged.push({ source, tombstone });
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    } catch (error: unknown) {
      const rollbackErrors: unknown[] = [];
      for (const entry of staged.reverse()) {
        try {
          await fs.rename(entry.tombstone, entry.source);
        } catch (rollbackError: unknown) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Session ${id} deletion failed and rollback was incomplete.`,
        );
      }
      throw error;
    }

    for (const entry of staged) {
      try {
        if (directories.has(entry.source)) await fs.rm(entry.tombstone, { recursive: true });
        else await fs.unlink(entry.tombstone);
      } catch (error: unknown) {
        reportStorageDiagnostic(
          'warn',
          `Session ${id} was deleted, but a recoverable tombstone could not be removed.`,
          error,
        );
      }
    }
    return staged.filter(entry => !directories.has(entry.source)).length;
  }

  private assertActorFileOwner(
    snapshot: AgentActorSnapshot | undefined,
    expectedOwnerId?: string,
  ): void {
    if (expectedOwnerId !== undefined) {
      if (
        snapshot?.schemaVersion !== 2
        || snapshot.owner?.ownerId !== expectedOwnerId
      ) {
        throw new AgentOwnerConflictError(
          snapshot?.schemaVersion === 2 ? snapshot.owner?.runtimeId : undefined,
          snapshot?.revision ?? 0,
          false,
        );
      }
      return;
    }
    if (snapshot?.schemaVersion === 2 && snapshot.owner) {
      throw new AgentOwnerConflictError(
        snapshot.owner.runtimeId,
        snapshot.revision,
        false,
      );
    }
    if (snapshot?.turns.some(
      (turn) => turn.state === 'accepted' || turn.state === 'running',
    )) {
      throw new AgentOwnerUnknownError(snapshot.revision);
    }
  }

  async delete(id: string): Promise<void> {
    return this.deleteWithActorOwner(id);
  }

  /** Strict deletion path for the Runtime that already owns the Actor tree. */
  async deleteOwned(id: string, ownerId: string): Promise<void> {
    if (ownerId.trim().length === 0) {
      throw new Error('Actor owner ID is required for owned Session deletion.');
    }
    return this.deleteWithActorOwner(id, ownerId);
  }

  private async removeVisualMediaTombstones(id: string): Promise<void> {
    const directory = sessionVisualMediaDirectory(this.sessionsDir, id);
    const parent = path.dirname(directory);
    let names: string[];
    try { names = await fs.readdir(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const prefix = `${path.basename(directory)}.`;
    for (const name of names) {
      if (!name.startsWith(prefix) || !/^\d+\.\d+\.\d+\.deleting\.tmp$/.test(name.slice(prefix.length))) continue;
      const target = path.resolve(parent, name);
      if (path.dirname(target) !== path.resolve(parent)) throw new Error('Invalid visual tombstone cleanup path.');
      await fs.rm(target, { recursive: true, force: true });
    }
  }

  private async deleteWithActorOwner(
    id: string,
    expectedOwnerId?: string,
  ): Promise<void> {
    // Remove the project Session together with its island sidecar (ADR-038 §4).
    await this.serializedWrite(id, async () => {
      const resolved = await this.readSession(id);
      if (!resolved) {
        if (expectedOwnerId !== undefined) return;
        await this.removeVisualMediaTombstones(id);
        const mediaDirectory = sessionVisualMediaDirectory(this.sessionsDir, id);
        await this.removeFileSetAtomically(id, [mediaDirectory], new Set([mediaDirectory]));
        return;
      }
      this.assertActorFileOwner(resolved.data.actorSnapshot, expectedOwnerId);
      await this.removeVisualMediaTombstones(id);

      if (this.drafts.has(id)) {
        const mediaDirectory = sessionVisualMediaDirectory(this.sessionsDir, id);
        await this.removeFileSetAtomically(id, [mediaDirectory], new Set([mediaDirectory]));
        this.drafts.delete(id);
        return;
      }
      const located = resolved.filePath;
      const targets: string[] = [];
      const addTarget = (target: string): void => {
        if (!targets.includes(target)) targets.push(target);
      };
      addTarget(located.replace(/\.jsonl$/, '.archive.jsonl'));
      addTarget(located.replace(/\.jsonl$/, '.islands.jsonl'));
      const mediaDirectory = sessionVisualMediaDirectory(this.sessionsDir, id);
      addTarget(mediaDirectory);
      const earlierIndex = targets.indexOf(located);
      if (earlierIndex >= 0) targets.splice(earlierIndex, 1);
      targets.push(located);
      // Cache entries contain recoverable message bodies. Remove them before
      // hiding the canonical file set so a cleanup failure leaves the Session
      // attached and the whole operation safe to retry.
      await this.removeSessionConversationCaches(id, located);
      await this.withSessionLocationTopologyChange(
        () => this.removeFileSetAtomically(id, targets, new Set([mediaDirectory])),
      );
      await this.removeResumeMembership(id, located);
      this.sessionLocations.delete(id);
      this.syncedMainIdentities.delete(id);
      this.staleResumeIndexSessions.delete(id);
      this.cleanArchiveBoundaries.delete(id);
      this.goalStateCache.delete(id);
      this.invalidateSessionCachesForId(id);
    });
  }

  async deleteAll(gitRoot?: string): Promise<void> {
    // v0.7.46 fix — mirror list()'s revised gitRoot semantic. Only
    // auto-resolve when caller has signaled project intent (either
    // explicit gitRoot OR hostCwd on the storage instance). Otherwise
    // null → list() returns all projects' sessions → deleteAll wipes
    // everything. No production callers were found at v0.7.46; the
    // method is purely SDK surface.
    const currentGitRoot =
      gitRoot ?? (this.hostCwd ? await getGitRoot(this.hostCwd) : null);
    // v0.7.46 fix — bypass the legacy 10-entry cap so "delete all
    // sessions for this project" actually deletes ALL of them. Pre-fix
    // `deleteAll()` silently leaked any session beyond the 10 most
    // recent because it reused `list()`'s default cap.
    const sessions = await this.list(currentGitRoot ?? undefined, {
      limit: Number.MAX_SAFE_INTEGER,
    });
    for (const session of sessions) this.assertWritableSession(session.id);
    for (const session of sessions) {
      await this.delete(session.id);
    }
  }

  /**
   * Auto-retention: delete a complete Session file set when its main file
   * mtime is older than `retentionDays`. Modeled on claudecode's
   * `cleanup.ts` (`unlinkIfOld`). Bounds the sessions directory so it never
   * accumulates unboundedly — which is what keeps `list()`'s head-read pass
   * fast (its cost scales with file COUNT, not size). A non-positive /
   * non-finite `retentionDays` disables cleanup (no-op). The sweep continues
   * after individual failures, then reports them together so cleanup is
   * observable and retryable. Durable Actor owners and non-terminal turns are
   * never eligible.
   * Returns the number of files removed.
   */
  async cleanupOldSessions(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return 0;
    }
    let removed = 0;
    const failures: unknown[] = [];
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const unlinkSessionIfOld = async (filePath: string): Promise<void> => {
      const fileName = path.basename(filePath);
      if (
        !fileName.endsWith('.jsonl')
        || fileName.endsWith('.archive.jsonl')
        || fileName.endsWith('.islands.jsonl')
      ) {
        return;
      }
      const id = fileName.slice(0, -'.jsonl'.length);
      try {
        await this.serializedWrite(id, async () => {
          const stat = await fs.stat(filePath);
          if (stat.mtimeMs >= cutoffMs) return;
          const persisted = await readPersistedSessionFile(filePath);
          const actorSnapshot = persisted?.meta?.actorSnapshot;
          if (
            !persisted?.meta
            || (
              actorSnapshot !== undefined
              && (
                (actorSnapshot.schemaVersion === 2 && actorSnapshot.owner !== undefined)
                || actorSnapshot.turns.some(
                  (turn) => turn.state === 'accepted' || turn.state === 'running',
                )
              )
            )
          ) {
            return;
          }
          await this.removeSessionConversationCaches(id, filePath);
          removed += await this.withSessionLocationTopologyChange(
            () => this.removeFileSetAtomically(id, [
              filePath.replace(/\.jsonl$/, '.archive.jsonl'),
              filePath.replace(/\.jsonl$/, '.islands.jsonl'),
              sessionVisualMediaDirectory(this.sessionsDir, id),
              filePath,
            ], new Set([sessionVisualMediaDirectory(this.sessionsDir, id)])),
          );
          this.sessionLocations.delete(id);
          this.invalidateSessionCachesForId(id);
          this.syncedMainIdentities.delete(id);
          this.staleResumeIndexSessions.delete(id);
          this.cleanArchiveBoundaries.delete(id);
          this.goalStateCache.delete(id);
        });
      } catch (error: unknown) {
        failures.push(error);
      }
    };
    try {
      await fs.mkdir(this.sessionsDir, { recursive: true });
      // Sweep every project dir and its `archived/` subdir. The
      // layout is never deeper than `<key>/archived/<id>.jsonl`.
      const top = await fs.readdir(this.sessionsDir, { withFileTypes: true });
      for (const entry of top) {
        const entryPath = path.join(this.sessionsDir, entry.name);
        if (!entry.isDirectory() || entry.name.startsWith('.')) {
          continue;
        }
        let inner: import('fs').Dirent[] = [];
        try {
          inner = await fs.readdir(entryPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of inner) {
          const childPath = path.join(entryPath, child.name);
          if (child.isFile()) {
            await unlinkSessionIfOld(childPath);
          } else if (child.isDirectory() && child.name === 'archived') {
            let archived: string[] = [];
            try {
              archived = await fs.readdir(childPath);
            } catch {
              continue;
            }
            for (const f of archived) {
              await unlinkSessionIfOld(path.join(childPath, f));
            }
          }
        }
      }
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more Session retention cleanups failed.');
    }
    return removed;
  }
}
