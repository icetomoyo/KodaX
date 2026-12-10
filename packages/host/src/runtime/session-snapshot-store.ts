import {
  createRuntimeSnapshotCapacityError,
  createRuntimeSnapshotIoCapacityError,
  isExpectedRuntimeReadTermination,
  isRuntimeTranscriptSnapshotInvalidError,
  normalizeError,
} from './errors.js';
import type {
  RuntimeConversationSnapshotMetadata,
  RuntimeHistorySnapshotViewKind,
  RuntimeReadBudget,
  RuntimeTranscriptSnapshotEntryDescriptor,
  RuntimeTranscriptSnapshotView,
} from './internal-types.js';
import {
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES,
  RUNTIME_TRANSCRIPT_SNAPSHOT_CLOSE_DRAIN_MS,
  RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX,
  RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES,
  RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS,
} from './limits.js';
import { awaitRuntimeReadOperation, sessionReadOptionsFromBudget } from './session-admission.js';
import { isRecord } from './validation.js';
import { createSessionLineage } from '@kodax-ai/agent';
import * as hostInfrastructure from '../headless.js';
import type { SessionConversationHistoryData, SessionReadCapture, SessionTranscriptEntry } from '../headless.js';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createSessionSnapshotStore() {

  const transcriptSnapshots = new Map<
    string,
    {
      readonly sessionId: string;
      readonly view: RuntimeHistorySnapshotViewKind;
      readonly revision: string;
      readonly sourceRevision: string;
      readonly filePath: string;
      readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
      readonly conversation?: RuntimeConversationSnapshotMetadata;
      readonly expiresAt: number;
    }
  >();
  const transcriptRevisionBySource = new Map<string, string>();
  // Retain only the latest bounded source; validate the existing storage witness
  // before reuse. The resolver's turn index is weakly held with this source.
  let historyTurnSource: { readonly sessionId: string; readonly history: SessionConversationHistoryData;
    readonly boundaryRevision: string; readonly expectedHead: string | null; revision?: string } | undefined;
  let historyTurnSourceTimer: ReturnType<typeof setTimeout> | undefined;
  const sessionCaptureFlights = new Map<string, {
    readonly controller: AbortController;
    readonly promise: Promise<SessionReadCapture>;
    waiters: number;
    settled: boolean;
  }>();
  const transcriptMaterializationFlights = new Map<string, {
    readonly controller: AbortController;
    readonly promise: Promise<string>;
    waiters: number;
    settled: boolean;
  }>();
  const materializedSessionCaptureFlights = new Map<string, {
    readonly controller: AbortController;
    readonly sessionSeq: number;
    readonly sourceGeneration: number;
    readonly promise: Promise<{
      readonly capture: SessionReadCapture;
      readonly revision: string;
      readonly lineage: ReturnType<typeof createSessionLineage>;
      readonly transcriptEntries: readonly SessionTranscriptEntry[];
    }>;
    waiters: number;
    settled: boolean;
  }>();
  const materializedSessionSourceGenerations = new Map<string, number>();
  let transcriptSnapshotDiskBytes = 0;
  const transcriptSnapshotFileBytes = new Map<string, number>();
  const transcriptSnapshotMaterializingFiles = new Set<string>();
  const transcriptSnapshotOperations = new Set<Promise<unknown>>();
  let transcriptSnapshotIoCount = 0;
  let transcriptSnapshotDir: string | undefined;
  let transcriptSnapshotGeneration = 0;
  let transcriptSnapshotsClosing = false;
  let transcriptSnapshotsDisposed = false;
  const deferredTranscriptSnapshotCleanup = new Set<string>();
  const transcriptSnapshotReaders = new Map<string, number>();
  let transcriptSnapshotLeaseTimer: ReturnType<typeof setInterval> | undefined;
  const clearTranscriptSnapshotLease = (): void => {
    if (transcriptSnapshotLeaseTimer === undefined) return;
    clearInterval(transcriptSnapshotLeaseTimer);
    transcriptSnapshotLeaseTimer = undefined;
  };
  const refreshTranscriptSnapshotLease = (): void => {
    if (transcriptSnapshotDir === undefined) return;
    try {
      retryDeferredTranscriptSnapshotCleanup();
      pruneExpiredTranscriptSnapshots();
      const now = new Date();
      fs.utimesSync(transcriptSnapshotDir, now, now);
    } catch (error: unknown) {
      process.emitWarning(
        `Unable to refresh transcript snapshot lease: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_LEASE_FAILED" },
      );
    }
  };
  const pruneStaleTranscriptSnapshotDirs = async (budget: RuntimeReadBudget): Promise<void> => {
    const tempDir = os.tmpdir();
    const staleBefore = Date.now() - RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS;
    try {
      for (const entry of await fs.promises.readdir(tempDir, { withFileTypes: true })) {
        sessionReadOptionsFromBudget(budget);
        if (
          !entry.isDirectory()
          || !entry.name.startsWith(RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX)
        ) {
          continue;
        }
        const candidate = path.join(tempDir, entry.name);
        const metadata = await fs.promises.stat(candidate);
        sessionReadOptionsFromBudget(budget);
        if (metadata.mtimeMs > staleBefore) continue;
        await fs.promises.rm(candidate, { recursive: true, force: true });
      }
    } catch (error: unknown) {
      if (isExpectedRuntimeReadTermination(error)) throw error;
      process.emitWarning(
        `Unable to prune expired transcript snapshots: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
    }
  };
  const releaseTranscriptSnapshotBytes = (filePath: string): void => {
    const byteSize = transcriptSnapshotFileBytes.get(filePath);
    if (byteSize === undefined) return;
    transcriptSnapshotFileBytes.delete(filePath);
    transcriptSnapshotDiskBytes -= byteSize;
  };
  const trackTranscriptSnapshotOperation = <T>(
    operation: Promise<T>,
  ): Promise<T> => {
    transcriptSnapshotOperations.add(operation);
    void operation.then(
      () => transcriptSnapshotOperations.delete(operation),
      () => transcriptSnapshotOperations.delete(operation),
    );
    return operation;
  };
  const acquireTranscriptSnapshotIo = (): (() => void) => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    if (
      transcriptSnapshotIoCount >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES
    ) {
      throw createRuntimeSnapshotIoCapacityError();
    }
    transcriptSnapshotIoCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      transcriptSnapshotIoCount -= 1;
    };
  };
  const ensureTranscriptSnapshotDir = async (budget: RuntimeReadBudget): Promise<string> => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    let retainedDirAvailable = transcriptSnapshotDir === undefined;
    if (transcriptSnapshotDir !== undefined) {
      try {
        retainedDirAvailable = fs.statSync(transcriptSnapshotDir).isDirectory();
      } catch (error: unknown) {
        if (
          !isRecord(error)
          || (error.code !== "ENOENT" && error.code !== "ENOTDIR")
        ) {
          process.emitWarning(
            `Unable to inspect transcript snapshot directory: ${normalizeError(error).message}`,
            { code: "KODAX_TRANSCRIPT_SNAPSHOT_DIRECTORY_FAILED" },
          );
        }
        retainedDirAvailable = false;
      }
    }
    if (!retainedDirAvailable) {
      clearTranscriptSnapshotLease();
      transcriptSnapshots.clear();
      transcriptRevisionBySource.clear();
      for (const filePath of [...transcriptSnapshotFileBytes.keys()]) {
        if (transcriptSnapshotMaterializingFiles.has(filePath)) continue;
        if ((transcriptSnapshotReaders.get(filePath) ?? 0) > 0) {
          deferredTranscriptSnapshotCleanup.add(filePath);
          continue;
        }
        releaseTranscriptSnapshotBytes(filePath);
        deferredTranscriptSnapshotCleanup.delete(filePath);
      }
      transcriptSnapshotDir = undefined;
    }
    if (transcriptSnapshotDir === undefined) {
      // Publish one directory before yielding so concurrent readers reuse it.
      transcriptSnapshotDir = fs.mkdtempSync(
        path.join(os.tmpdir(), RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX),
      );
      transcriptSnapshotGeneration += 1;
      transcriptSnapshotLeaseTimer = setInterval(
        refreshTranscriptSnapshotLease,
        Math.floor(RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS / 2),
      );
      transcriptSnapshotLeaseTimer.unref?.();
      await pruneStaleTranscriptSnapshotDirs(budget);
    }
    sessionReadOptionsFromBudget(budget);
    return transcriptSnapshotDir;
  };
  const transcriptSnapshotKey = (
    sessionId: string,
    revision: string,
    view: RuntimeHistorySnapshotViewKind,
  ): string => `${view}\0${sessionId}\0${revision}`;
  const transcriptSourceKey = (
    sessionId: string,
    sourceRevision: string,
    view: RuntimeHistorySnapshotViewKind,
  ): string => `${view}\0${sessionId}\0${sourceRevision}`;
  const removeTranscriptSnapshotFile = (filePath: string): void => {
    if ((transcriptSnapshotReaders.get(filePath) ?? 0) > 0) {
      deferredTranscriptSnapshotCleanup.add(filePath);
      return;
    }
    try {
      fs.rmSync(filePath, { force: true });
      deferredTranscriptSnapshotCleanup.delete(filePath);
      releaseTranscriptSnapshotBytes(filePath);
    } catch (error: unknown) {
      deferredTranscriptSnapshotCleanup.add(filePath);
      process.emitWarning(
        `Unable to remove transcript snapshot: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
    }
  };
  const reserveTranscriptSnapshotBytes = (
    filePath: string,
    byteSize: number,
  ): void => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    const currentFileBytes = transcriptSnapshotFileBytes.get(filePath) ?? 0;
    if (
      currentFileBytes + byteSize
        > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES
    ) {
      throw createRuntimeSnapshotCapacityError();
    }
    while (
      transcriptSnapshotDiskBytes + byteSize
        > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES
    ) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) {
        throw createRuntimeSnapshotCapacityError();
      }
      removeTranscriptSnapshot(oldest);
    }
    transcriptSnapshotFileBytes.set(
      filePath,
      currentFileBytes + byteSize,
    );
    transcriptSnapshotDiskBytes += byteSize;
  };
  const reserveTranscriptSnapshotFile = (filePath: string): void => {
    while (
      transcriptSnapshotFileBytes.size
        >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES
    ) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) throw createRuntimeSnapshotCapacityError();
      removeTranscriptSnapshot(oldest);
    }
    transcriptSnapshotFileBytes.set(filePath, 0);
    try {
      reserveTranscriptSnapshotBytes(
        filePath,
        RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES,
      );
    } catch (error: unknown) {
      releaseTranscriptSnapshotBytes(filePath);
      throw error;
    }
  };
  const removeTranscriptSnapshot = (key: string): void => {
    const snapshot = transcriptSnapshots.get(key);
    if (snapshot === undefined) return;
    transcriptSnapshots.delete(key);
    const sourceKey = transcriptSourceKey(
      snapshot.sessionId,
      snapshot.sourceRevision,
      snapshot.view,
    );
    if (transcriptRevisionBySource.get(sourceKey) === snapshot.revision) {
      transcriptRevisionBySource.delete(sourceKey);
    }
    removeTranscriptSnapshotFile(snapshot.filePath);
  };
  const pruneExpiredTranscriptSnapshots = (): void => {
    const now = Date.now();
    for (const [key, snapshot] of transcriptSnapshots) {
      if (snapshot.expiresAt <= now) removeTranscriptSnapshot(key);
    }
  };
  const retryDeferredTranscriptSnapshotCleanup = (): void => {
    for (const filePath of deferredTranscriptSnapshotCleanup) {
      removeTranscriptSnapshotFile(filePath);
    }
  };
  const acquireTranscriptSnapshotReader = (
    filePath: string,
  ): (() => void) => {
    transcriptSnapshotReaders.set(
      filePath,
      (transcriptSnapshotReaders.get(filePath) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (transcriptSnapshotReaders.get(filePath) ?? 1) - 1;
      if (remaining > 0) {
        transcriptSnapshotReaders.set(filePath, remaining);
        return;
      }
      transcriptSnapshotReaders.delete(filePath);
      if (deferredTranscriptSnapshotCleanup.has(filePath)) {
        removeTranscriptSnapshotFile(filePath);
      }
    };
  };
  const readTranscriptSnapshot = async <T>(
    snapshot: RuntimeTranscriptSnapshotView,
    budget: RuntimeReadBudget,
    read: () => Promise<T>,
  ): Promise<T> => {
    const release = acquireTranscriptSnapshotReader(snapshot.filePath);
    let releaseIo: (() => void) | undefined;
    try {
      releaseIo = acquireTranscriptSnapshotIo();
    } catch (error: unknown) {
      release();
      throw error;
    }
    const operation = trackTranscriptSnapshotOperation(
      Promise.resolve().then(read),
    );
    const releaseResources = (): void => {
      release();
      releaseIo?.();
    };
    void operation.then(releaseResources, releaseResources);
    try {
      return await awaitRuntimeReadOperation(() => operation, budget);
    } catch (error: unknown) {
      if (isRuntimeTranscriptSnapshotInvalidError(error)) {
        const invalid = [...transcriptSnapshots.entries()].find(
          ([, candidate]) => candidate.filePath === snapshot.filePath,
        );
        if (invalid !== undefined) removeTranscriptSnapshot(invalid[0]);
      }
      throw error;
    }
  };
  const finalizeTranscriptSnapshots = (): void => {
    if (transcriptSnapshotsDisposed) return;
    for (const key of [...transcriptSnapshots.keys()]) {
      removeTranscriptSnapshot(key);
    }
    if (transcriptSnapshotDir !== undefined) {
      fs.rmSync(transcriptSnapshotDir, { recursive: true, force: true });
      transcriptSnapshotDir = undefined;
    }
    transcriptSnapshotDiskBytes = 0;
    transcriptSnapshotFileBytes.clear();
    transcriptRevisionBySource.clear();
    transcriptSnapshotMaterializingFiles.clear();
    transcriptSnapshotIoCount = 0;
    transcriptSnapshotReaders.clear();
    deferredTranscriptSnapshotCleanup.clear();
    transcriptSnapshotsDisposed = true;
  };
  const retryDeferredTranscriptSnapshotFinalization = (
    attempt = 1,
  ): void => {
    try {
      finalizeTranscriptSnapshots();
    } catch (error: unknown) {
      process.emitWarning(
        `Deferred transcript snapshot cleanup failed: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
      if (attempt >= 3) return;
      const timer = setTimeout(
        () => retryDeferredTranscriptSnapshotFinalization(attempt + 1),
        attempt * 100,
      );
      timer.unref?.();
    }
  };
  const beginCloseTranscriptSnapshots = (): void => {
    transcriptSnapshotsClosing = true;
    clearTranscriptSnapshotLease();
    for (const flight of sessionCaptureFlights.values()) {
      flight.controller.abort();
    }
    sessionCaptureFlights.clear();
    historyTurnSource = undefined;
    clearTimeout(historyTurnSourceTimer);
    for (const flight of transcriptMaterializationFlights.values()) {
      flight.controller.abort();
    }
    transcriptMaterializationFlights.clear();
    for (const flight of materializedSessionCaptureFlights.values()) {
      flight.controller.abort();
    }
    materializedSessionCaptureFlights.clear();
    materializedSessionSourceGenerations.clear();
  };
  const disposeTranscriptSnapshots = async (): Promise<void> => {
    beginCloseTranscriptSnapshots();
    const operations = Promise.allSettled([...transcriptSnapshotOperations]);
    let drained = false;
    await Promise.race([
      operations.then(() => {
        drained = true;
      }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(
          resolve,
          RUNTIME_TRANSCRIPT_SNAPSHOT_CLOSE_DRAIN_MS,
        );
        timer.unref?.();
      }),
    ]);
    if (drained) {
      finalizeTranscriptSnapshots();
      return;
    }
    process.emitWarning(
      "Runtime closed while transcript snapshot I/O was still pending; temporary files will be cleaned after the I/O settles.",
      { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLOSE_DEFERRED" },
    );
    void operations.then(() => retryDeferredTranscriptSnapshotFinalization());
  };
  return {
    removeTranscriptSnapshot,
    transcriptSnapshotKey,
    sessionCaptureFlights,
    trackTranscriptSnapshotOperation,
    get transcriptSnapshotsClosing() { return transcriptSnapshotsClosing; },
    pruneExpiredTranscriptSnapshots,
    ensureTranscriptSnapshotDir,
    get transcriptSnapshotGeneration() { return transcriptSnapshotGeneration; },
    acquireTranscriptSnapshotIo,
    reserveTranscriptSnapshotFile,
    reserveTranscriptSnapshotBytes,
    releaseTranscriptSnapshotBytes,
    transcriptSnapshotMaterializingFiles,
    removeTranscriptSnapshotFile,
    transcriptSnapshots,
    transcriptRevisionBySource,
    transcriptSourceKey,
    refreshTranscriptSnapshotLease,
    transcriptMaterializationFlights,
    materializedSessionSourceGenerations,
    materializedSessionCaptureFlights,
    beginCloseTranscriptSnapshots,
    disposeTranscriptSnapshots,
    readTranscriptSnapshot,
    get historyTurnSource() { return historyTurnSource; },
    rememberHistoryTurnSource(source: NonNullable<typeof historyTurnSource>) {
      historyTurnSource = source;
      historyTurnSourceTimer = setTimeout(() => { historyTurnSource = undefined; }, RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS);
      historyTurnSourceTimer.unref?.();
    },
    clearHistoryTurnSource() {
      historyTurnSource = undefined;
      clearTimeout(historyTurnSourceTimer);
    },
  };
}
