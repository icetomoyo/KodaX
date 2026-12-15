import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { validSessionTimestamp } from './session-recency.js';
import { type AgentActorSaveAttempt, type AgentActorSaveDiagnostics, type AgentActorSavePhase, type AgentActorSaveTiming, getSessionLineagePath, type KodaXExtensionSessionRecord, type KodaXMessage, type KodaXSessionArtifactLedgerEntry, type KodaXSessionEntry, type KodaXSessionLineage, type KodaXSessionMeta, type KodaXSessionScope, type KodaXSessionUiHistoryItem } from '@kodax-ai/agent';
import type { SessionData } from './memory-storage.js';
import type { ConversationPageCacheAdmission, ConversationPageCacheChunk, ConversationPageCacheChunkInput, ConversationPageCacheInput, ConversationPageCachePage, ConversationPageCacheRevision, ConversationPageCacheRevisionKey } from './conversation-page-cache.js';
import type { SessionSourceRevisionState } from './source-revision.js';
import {
  isKodaXExtensionSessionRecord,
  isKodaXExtensionSessionState,
  isKodaXJsonValue,
  isKodaXMessage,
  isKodaXSessionUiHistoryItem,
  isRecord,
  isSessionErrorMetadata,
} from './json-guards.js';

/**
 * Opaque process-local boundary for a prepared, append-only Session write.
 * Obtain a fresh value from {@link FileSessionStorage.prepareSessionAppend};
 * a committed append consumes the boundary. It returns a reusable successor
 * when that successor can be witnessed safely, or `null` when the caller must
 * reload before another append.
 */
export interface PreparedSessionAppendBaseline {
  readonly sessionId: string;
  readonly revision: string;
  readonly lineageCount: number;
  readonly artifactCount: number;
  readonly extensionCount: number;
  readonly activeEntryId: string | null;
  readonly tag?: string;
}

/**
 * An explicit append-only delta. Historical arrays are intentionally absent:
 * callers that need to rewrite existing Session data must use
 * {@link FileSessionStorage.appendSessionDelta}, which performs an exact merge.
 */
export interface PreparedSessionTailDelta {
  readonly baseline: PreparedSessionAppendBaseline;
  readonly title: string;
  readonly activeEntryId: string | null;
  readonly lineageEntries: readonly KodaXSessionEntry[];
  readonly artifactEntries?: readonly KodaXSessionArtifactLedgerEntry[];
  readonly extensionRecords?: readonly KodaXExtensionSessionRecord[];
  readonly uiHistory?: readonly KodaXSessionUiHistoryItem[];
  readonly scope?: KodaXSessionScope;
}

export interface PersistedExtensionRecordLine extends KodaXExtensionSessionRecord {
  _type: 'extension_record';
}

export interface PersistedLineageEntryLine {
  pendingSnapshot?: true;
  _type: 'lineage_entry';
  entry: KodaXSessionEntry;
}

export interface PersistedArtifactLedgerLine {
  _type: 'artifact_ledger_entry';
  entry: KodaXSessionArtifactLedgerEntry;
}

export interface PersistedMetaUpdateLine {
  _type: 'meta_update';
  title?: string;
  tag?: string;
  activeEntryId?: string | null;
  activeMessageCount?: number;
  uiHistory?: unknown[];
  /**
   * Display-history delta written during a Run: keep `uiHistoryKeep` items
   * of the current history starting at `uiHistorySkip`, then add the tail.
   */
  uiHistorySkip?: number;
  uiHistoryKeep?: number;
  uiHistoryTail?: unknown[];
  /** Effective count of `presentationOnly: true` items after folding UI updates. */
  presentationOnlyHistoryCount?: number;
  /** Cumulative UTF-8 bytes of appended display-history updates since the last full rewrite. */
  uiHistoryAppendBytes?: number;
  scope?: string;
  lineageIdentityFilterHash?: string;
  lastMessageAt?: string;
}

export interface PersistedSessionMeta extends KodaXSessionMeta {
  lineageIdentityFilterHash?: string;
}

export interface PersistedArchivedEntryCore {
  _type: 'archived_entry';
  archiveBatchId: string;
  entry: KodaXSessionEntry;
}

interface PersistedArchivedEntryLine extends PersistedArchivedEntryCore {
  previousEntryId?: string | null;
  nextEntryId?: string | null;
}

export interface ArchivedLineageRecord extends PersistedArchivedEntryLine {
  readonly streamId: number;
}

export const SESSION_WRITE_LOCK_TIMEOUT_MS = 60_000;

export const ACTOR_SAVE_ELIGIBILITY_TIMEOUT_MS = SESSION_WRITE_LOCK_TIMEOUT_MS + 5_000;

const DEFAULT_SESSION_READ_TIMEOUT_MS = 15_000;

export const SESSION_LOCATION_TOPOLOGY_EPOCH = '.location-topology';

export const SESSION_LOCATION_TOPOLOGY_LOCK = '.location-topology.lock';

export const SESSION_LOCATION_INDEX_DIR = '.location-index';

export const MAX_SESSION_LOCATION_HINT_BYTES = 64 * 1024;

export const SESSION_CONVERSATION_CACHE_CHUNK_BYTES = 256 * 1024;

// Keep prepared artifact appends aligned with mergeArtifactLedger's bounded,
// first-position-preserving canonical ledger semantics.
export const SESSION_ARTIFACT_LEDGER_MAX_ENTRIES = 256;

export interface SerializedWriteObserver {
  onDequeued(): void;
  beforeFileLock(): void;
  onFileLockAcquired(): void;
  onFileLockSettled(): void;
}

export interface CanonicalWriteObserver {
  beforeCommit(): void;
  afterCommit(): void;
  beginTiming(stage: AgentActorSaveTiming): void;
  recordTiming(stage: AgentActorSaveTiming, durationMs: number): void;
}

interface ActorSaveLifecycle {
  readonly attempt: AgentActorSaveAttempt;
  readonly queueObserver: SerializedWriteObserver;
  readonly canonicalObserver: CanonicalWriteObserver;
  markCommitObservedByReadback(): void;
  markCommitNotObserved(error: unknown): void;
  settleCompletion(completion: Promise<void>): void;
}

interface DeferredValue<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(error: unknown): void;
}

class ActorSnapshotSaveCancelledError extends Error {
  readonly code = 'actor_snapshot_save_cancelled' as const;

  constructor(readonly attemptId: string) {
    super(`Actor snapshot save ${attemptId} was cancelled before canonical commit.`);
    this.name = 'ActorSnapshotSaveCancelledError';
  }
}

function deferredValue<T>(): DeferredValue<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, performance.now() - startedAt);
}

export function jsonPersistedValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class ActorSaveLifecycleState implements ActorSaveLifecycle {
  readonly attempt: AgentActorSaveAttempt;
  readonly queueObserver: SerializedWriteObserver;
  readonly canonicalObserver: CanonicalWriteObserver;
  private readonly attemptId: string;
  private readonly startedAt = performance.now();
  private readonly dequeued = deferredValue<void>();
  private readonly eligible = deferredValue<void>();
  private readonly canonical = deferredValue<void>();
  private readonly completion = deferredValue<void>();
  private readonly timings: Partial<Record<AgentActorSaveTiming, number>> = {};
  private readonly cancelled: ActorSnapshotSaveCancelledError;
  private phaseValue: AgentActorSavePhase = 'queued';
  private activeStage: AgentActorSaveTiming | undefined = 'storageQueue';
  private activeStageStartedAt = this.startedAt;
  private failedStage: AgentActorSaveTiming | undefined;
  private fileLockStartedAt = this.startedAt;
  private committedAt: number | undefined;
  private canonicalOutcome: AgentActorSaveDiagnostics['canonicalOutcome'] = 'pending';
  private completionOutcome: AgentActorSaveDiagnostics['completionOutcome'] = 'pending';

  constructor(sessionId: string, targetRevision: number) {
    this.attemptId = `${sessionId}:${targetRevision}:${randomUUID()}`;
    this.cancelled = new ActorSnapshotSaveCancelledError(this.attemptId);
    this.attempt = this.createAttempt();
    this.queueObserver = {
      onDequeued: () => this.onDequeued(),
      beforeFileLock: () => this.beforeFileLock(),
      onFileLockAcquired: () => this.onFileLockAcquired(),
      onFileLockSettled: () => this.onFileLockSettled(),
    };
    this.canonicalObserver = {
      beforeCommit: () => this.beforeCommit(),
      afterCommit: () => this.afterCommit(),
      beginTiming: (stage) => this.beginTiming(stage),
      recordTiming: (stage, durationMs) => this.recordTiming(stage, durationMs),
    };
    void this.dequeued.promise.catch(() => undefined);
    void this.eligible.promise.catch(() => undefined);
    void this.canonical.promise.catch(() => undefined);
    void this.completion.promise.catch(() => undefined);
  }

  settleCompletion(write: Promise<void>): void {
    void write.then(
      () => {
        this.completionOutcome = 'succeeded';
        this.recordCompletionTimings();
        this.completion.resolve(undefined);
      },
      (error: unknown) => {
        this.completionOutcome = 'failed';
        if (
          this.activeStage !== undefined
          && this.timings[this.activeStage] === undefined
        ) {
          this.recordTiming(
            this.activeStage,
            elapsedMs(this.activeStageStartedAt),
          );
        }
        if (this.phaseValue === 'committed') {
          this.failedStage ??= this.activeStage ?? 'postCommit';
        } else {
          this.rejectBeforeCommit(error);
        }
        this.recordCompletionTimings();
        this.completion.reject(error);
      },
    );
  }

  private createAttempt(): AgentActorSaveAttempt {
    return {
      dequeued: this.dequeued.promise,
      eligible: this.eligible.promise,
      canonical: this.canonical.promise,
      completion: this.completion.promise,
      phase: () => this.phaseValue,
      cancelBeforeCommit: () => this.cancelBeforeCommit(),
      diagnostics: () => this.diagnostics(),
    };
  }

  markCommitNotObserved(error: unknown): void {
    if (this.phaseValue !== 'commit_inflight') return;
    this.phaseValue = 'not_committed';
    this.canonicalOutcome = 'not_committed';
    this.rejectBeforeCommit(error);
  }

  markCommitObservedByReadback(): void {
    if (this.phaseValue !== 'commit_inflight') return;
    this.failedStage ??= 'rename';
    this.afterCommit('committed_by_readback');
  }

  private cancelBeforeCommit(): boolean {
    if (this.phaseValue !== 'queued' && this.phaseValue !== 'precommit') return false;
    this.failedStage ??= this.activeStage;
    this.phaseValue = 'not_committed';
    this.canonicalOutcome = 'not_committed';
    this.rejectBeforeCommit(this.cancelled);
    return true;
  }

  private onDequeued(): void {
    this.recordTiming('storageQueue', elapsedMs(this.startedAt));
    this.dequeued.resolve(undefined);
  }

  private beforeFileLock(): void {
    if (this.phaseValue === 'not_committed') throw this.cancelled;
    this.beginTiming('fileLock');
    this.fileLockStartedAt = performance.now();
  }

  private onFileLockAcquired(): void {
    this.recordTiming('fileLock', elapsedMs(this.fileLockStartedAt));
    if (this.phaseValue === 'not_committed') throw this.cancelled;
    this.phaseValue = 'precommit';
    this.eligible.resolve(undefined);
  }

  private onFileLockSettled(): void {
    if (this.timings.fileLock === undefined) {
      this.recordTiming('fileLock', elapsedMs(this.fileLockStartedAt));
    }
  }

  private beforeCommit(): void {
    if (this.phaseValue !== 'precommit') throw this.cancelled;
    this.phaseValue = 'commit_inflight';
    this.canonicalOutcome = 'ambiguous';
  }

  private afterCommit(
    outcome: Extract<
      NonNullable<AgentActorSaveDiagnostics['canonicalOutcome']>,
      'committed' | 'committed_by_readback'
    > = 'committed',
  ): void {
    if (this.phaseValue === 'committed') return;
    this.phaseValue = 'committed';
    this.canonicalOutcome = outcome;
    this.beginTiming('postCommit');
    this.committedAt = performance.now();
    this.canonical.resolve(undefined);
  }

  private recordCompletionTimings(): void {
    if (this.committedAt !== undefined) {
      this.recordTiming('postCommit', elapsedMs(this.committedAt));
    }
    this.recordTiming('total', elapsedMs(this.startedAt));
    this.activeStage = undefined;
  }

  private rejectBeforeCommit(error: unknown): void {
    this.failedStage ??= this.activeStage;
    if (this.phaseValue !== 'commit_inflight') {
      this.phaseValue = 'not_committed';
      this.canonicalOutcome = 'not_committed';
    }
    this.dequeued.reject(error);
    this.eligible.reject(error);
    this.canonical.reject(error);
  }

  private beginTiming(stage: AgentActorSaveTiming): void {
    this.activeStage = stage;
    this.activeStageStartedAt = performance.now();
  }

  private recordTiming(stage: AgentActorSaveTiming, durationMs: number): void {
    this.timings[stage] = durationMs;
  }

  private diagnostics(): AgentActorSaveDiagnostics {
    return {
      attemptId: this.attemptId,
      phase: this.phaseValue,
      ...(this.activeStage !== undefined ? { activeStage: this.activeStage } : {}),
      ...(this.activeStage !== undefined
        ? { activeStageElapsedMs: elapsedMs(this.activeStageStartedAt) }
        : {}),
      ...(this.failedStage !== undefined ? { failedStage: this.failedStage } : {}),
      canonicalOutcome: this.canonicalOutcome,
      completionOutcome: this.completionOutcome,
      timingsMs: { ...this.timings },
    };
  }
}

export function createActorSaveLifecycle(
  sessionId: string,
  targetRevision: number,
): ActorSaveLifecycle {
  return new ActorSaveLifecycleState(sessionId, targetRevision);
}

export function normalizeSessionReadTimeout(timeoutMs: number | undefined): number {
  const normalized = timeoutMs ?? DEFAULT_SESSION_READ_TIMEOUT_MS;
  if (!Number.isSafeInteger(normalized) || normalized <= 0) {
    throw new Error('Session read timeoutMs must be a positive safe integer');
  }
  return normalized;
}

export function throwIfSessionReadAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new SessionReadError('read_cancelled', 'Session history read cancelled');
}

/** Check synchronous projection work against the same budget as file reads. */
export function assertSessionReadBudget(
  options: SessionReadOptions,
  startedAt: number,
): void {
  throwIfSessionReadAborted(options.signal);
  const timeoutMs = normalizeSessionReadTimeout(options.timeoutMs);
  if (Date.now() - startedAt < timeoutMs) return;
  throw new SessionReadError(
    'read_timeout',
    `Session history read timed out after ${timeoutMs}ms`,
  );
}

export async function raceSessionRead<T>(
  operation: Promise<T>,
  options: SessionReadOptions,
  startedAt = Date.now(),
): Promise<T> {
  const timeoutMs = normalizeSessionReadTimeout(options.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SessionReadError(
            'read_timeout',
            `Session history read timed out after ${timeoutMs}ms`,
          )),
          Math.max(0, timeoutMs - (Date.now() - startedAt)),
        );
        if (options.signal !== undefined) {
          abort = () => reject(new SessionReadError(
            'read_cancelled',
            'Session history read cancelled',
          ));
          options.signal.addEventListener('abort', abort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort !== undefined) {
      options.signal?.removeEventListener('abort', abort);
    }
  }
}

export function isPersistedMetaUpdateLine(value: unknown): value is PersistedMetaUpdateLine {
  if (!isRecord(value) || value._type !== 'meta_update') {
    return false;
  }
  return (value.title === undefined || typeof value.title === 'string')
    && (value.tag === undefined || typeof value.tag === 'string')
    && (value.activeEntryId === undefined || typeof value.activeEntryId === 'string' || value.activeEntryId === null)
    && (value.activeMessageCount === undefined || typeof value.activeMessageCount === 'number')
    && (value.uiHistory === undefined || Array.isArray(value.uiHistory))
    && hasValidUiHistoryDelta(value)
    && (value.presentationOnlyHistoryCount === undefined
      || (Number.isSafeInteger(value.presentationOnlyHistoryCount)
        && (value.presentationOnlyHistoryCount as number) >= 0))
    && (value.uiHistoryAppendBytes === undefined
      || (Number.isSafeInteger(value.uiHistoryAppendBytes)
        && (value.uiHistoryAppendBytes as number) >= 0))
    && (value.scope === undefined || typeof value.scope === 'string')
    && (value.lastMessageAt === undefined || validSessionTimestamp(value.lastMessageAt) !== undefined)
    && (value.lineageIdentityFilterHash === undefined
      || (typeof value.lineageIdentityFilterHash === 'string'
        && /^[a-f0-9]{64}$/.test(value.lineageIdentityFilterHash)));
}

function hasValidUiHistoryDelta(value: Record<string, unknown>): boolean {
  const isCount = (count: unknown): boolean => Number.isSafeInteger(count) && (count as number) >= 0;
  return value.uiHistoryTail === undefined
    ? value.uiHistorySkip === undefined && value.uiHistoryKeep === undefined
    : Array.isArray(value.uiHistoryTail) && isCount(value.uiHistorySkip) && isCount(value.uiHistoryKeep);
}

/** Apply one appended display-history delta to the history folded so far. */
export function foldUiHistoryDelta(
  previous: readonly KodaXSessionUiHistoryItem[] | undefined,
  line: PersistedMetaUpdateLine,
): KodaXSessionUiHistoryItem[] | undefined {
  const skip = line.uiHistorySkip ?? 0;
  const kept = (previous ?? []).slice(skip, skip + (line.uiHistoryKeep ?? 0));
  const folded = [...kept, ...(normalizeKodaXSessionUiHistory(line.uiHistoryTail) ?? [])];
  return folded.length > 0 ? folded : undefined;
}

/**
 * Describe `next` as a run of `previous` items followed by new items. Items
 * match by their serialized form, so any match is safe to reuse.
 */
export function uiHistoryDelta(
  previous: readonly KodaXSessionUiHistoryItem[],
  next: readonly KodaXSessionUiHistoryItem[],
): { skip: number; keep: number; tail: KodaXSessionUiHistoryItem[] } {
  const before = previous.map(item => JSON.stringify(item));
  const after = next.map(item => JSON.stringify(item));
  const skip = after.length === 0 ? -1 : before.indexOf(after[0]!);
  if (skip < 0) return { skip: 0, keep: 0, tail: [...next] };
  let keep = 0;
  while (keep < after.length && skip + keep < before.length && before[skip + keep] === after[keep]) keep += 1;
  return { skip, keep, tail: next.slice(keep) };
}

export function normalizeKodaXSessionUiHistory(value: unknown): KodaXSessionUiHistoryItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const items = value
    .filter(isKodaXSessionUiHistoryItem)
    .map((item): KodaXSessionUiHistoryItem => (
      item.type === 'tool_group'
        ? { ...item, tools: item.tools.map((tool) => ({ ...tool })) }
        : { ...item }
    ));
  return items.length > 0 ? items : undefined;
}

export interface PersistedSessionSnapshot {
  hasUiHistoryUpdate?: true;
  hasFullUiHistoryUpdate?: true;
  uiHistoryAppendBytes?: number;
  meta?: PersistedSessionMeta;
  legacyMessages: KodaXMessage[];
  lineageEntries: KodaXSessionEntry[];
  artifactLedger: KodaXSessionArtifactLedgerEntry[];
  extensionRecords: KodaXExtensionSessionRecord[];
  malformedCount: number;
  rawContent: string;
  mainIdentity?: StableFileIdentity;
  fileChangedDuringRead?: true;
}

export interface ResolvedSessionSnapshot {
  hasUiHistoryUpdate?: true;
  hasFullUiHistoryUpdate?: true;
  uiHistoryAppendBytes?: number;
  data: SessionData;
  createdAt?: string;
  filePath: string;
  mainIdentity?: StableFileIdentity;
  fileChangedDuringRead?: true;
  activeMessageCount: number;
  lineageIdentityFilterHash?: string;
}

export type SessionReadErrorCode =
  | 'data_corrupt'
  | 'data_changed'
  | 'version_incompatible'
  | 'read_timeout'
  | 'read_cancelled';

/** `writer_active`: a concurrent write crossed the read; a later retry can succeed. */
export type SessionReadConflictReason = 'writer_active';

export class SessionReadError extends Error {
  constructor(
    readonly code: SessionReadErrorCode,
    message: string,
    readonly reason?: SessionReadConflictReason,
  ) {
    super(message);
    this.name = 'SessionReadError';
  }
}

export function writerActiveReadError(message: string): SessionReadError {
  return new SessionReadError('data_changed', message, 'writer_active');
}

export interface SessionReadOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Immutable read boundary used by conversation-history fork/rewind. */
export interface SessionHistoryBoundary {
  readonly sourceRevision: string;
  readonly startEntryId?: string;
  readonly kind?: 'turn_end';
}

export interface SessionReadSnapshot {
  readonly data: SessionData;
  readonly lineage: KodaXSessionLineage | null;
  /** Exact identity of the immutable persisted bundle used for this capture. */
  readonly sourceRevision: string;
  /** Incrementally extendable witness for the exact persisted bundle revision. */
  readonly sourceRevisionState: SessionSourceRevisionState;
  /** Stat-derived witness for prepared-page validation at this exact capture. */
  readonly boundaryRevision: string;
}

export function completeLineageBoundaryPath(
  lineage: KodaXSessionLineage,
  targetId: string,
): ReturnType<typeof getSessionLineagePath> | undefined {
  const boundaryPath = getSessionLineagePath(lineage, targetId);
  if (
    boundaryPath.at(-1)?.id !== targetId
    || boundaryPath[0]?.parentId !== null
  ) {
    return undefined;
  }
  return boundaryPath.every((entry, index) =>
    index === 0 || entry.parentId === boundaryPath[index - 1]!.id)
    ? boundaryPath
    : undefined;
}

export interface StableSessionBundleFile {
  readonly kind: 'main' | 'islands' | 'legacy_archive';
  readonly path: string;
  readonly bytes: Buffer;
  readonly modifiedAt: string;
}

export interface StableSessionBundleSnapshot {
  readonly candidates: readonly string[];
  readonly files: readonly StableSessionBundleFile[];
  readonly sourceRevision: string;
  readonly sourceRevisionState: SessionSourceRevisionState;
  /** Bounded stat-derived witness used to validate prepared conversation pages. */
  readonly boundaryRevision: string;
}

export type StableFileIdentity = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
};
