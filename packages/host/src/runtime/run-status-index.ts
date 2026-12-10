import { normalizeError, runtimeErrorCode } from './errors.js';
import { withRuntimeStatusFileLock, writeRuntimeJsonAtomic } from './file-locks.js';
import type {
  PersistedRuntimeRunStatus,
  RuntimePathIdentity,
  RuntimePendingRunStatus,
  RuntimePersistence,
  RuntimeRunStatusIndex,
} from './internal-types.js';
import {
  MAX_RUNTIME_MEMORY_RUNS,
  MAX_RUNTIME_PENDING_RUN_STATUSES,
  MAX_RUNTIME_RECENT_PERSISTED_RUNS,
  MAX_RUNTIME_RUN_STATUS_INDEX_BYTES,
  MAX_RUNTIME_RUN_STATUS_INDEX_ID_BYTES,
} from './limits.js';
import { parsePersistedRuntimeRunStatus } from './persisted-run-status.js';
import { compareRunStatusRecency, isTerminalRunPhase } from './run-state.js';
import type { RuntimeRunStatus } from './types.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import * as fs from 'node:fs';
import path from 'node:path';

export function createRunStatusIndexStore(runtimeDir: string, runsDir: string, statusFile: (runId: string) => string) {
  const runStatusIndexFile = path.join(runtimeDir, "run-status-index.json");

  const readIndexedRunStatus = (
    runId: string,
  ): PersistedRuntimeRunStatus | undefined => {
    const file = statusFile(runId);
    if (!fs.existsSync(file)) return undefined;
    try {
      const persisted = parsePersistedRuntimeRunStatus(
        JSON.parse(fs.readFileSync(file, "utf-8")),
      );
      if (persisted) return persisted;
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: `Skipped malformed runtime status record at ${path.basename(file)}`,
        detail: { runId, file },
      });
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: `Skipped malformed runtime status record at ${path.basename(file)}: ${normalizeError(error).message}`,
        detail: { runId, file },
      });
    }
    return undefined;
  };

  const readRuntimePathIdentity = (file: string): RuntimePathIdentity | null => {
    try {
      const stat = fs.statSync(file, { bigint: true });
      return {
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
        size: stat.size.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
      };
    } catch (error: unknown) {
      if (runtimeErrorCode(error) === "ENOENT") return null;
      throw error;
    }
  };

  const sameRuntimePathIdentity = (
    left: RuntimePathIdentity | null,
    right: RuntimePathIdentity | null,
  ): boolean => left === null || right === null
    ? left === right
    : left.dev === right.dev
      && left.ino === right.ino
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs;

  interface RuntimeRunStatusScan {
    readonly statuses: readonly PersistedRuntimeRunStatus[];
    readonly pendingRunStatuses: readonly RuntimePendingRunStatus[];
    readonly pendingOverflow: boolean;
  }

  const scanAllRunStatuses = (): RuntimeRunStatusScan => {
    if (!fs.existsSync(runsDir)) {
      return { statuses: [], pendingRunStatuses: [], pendingOverflow: false };
    }
    const statuses: PersistedRuntimeRunStatus[] = [];
    const pendingRunStatuses: RuntimePendingRunStatus[] = [];
    let pendingOverflow = false;
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let runId: string;
      try {
        runId = decodeURIComponent(entry.name);
      } catch {
        continue;
      }
      const persisted = readIndexedRunStatus(runId);
      if (persisted !== undefined) {
        statuses.push(persisted);
        continue;
      }
      if (pendingRunStatuses.length >= MAX_RUNTIME_PENDING_RUN_STATUSES) {
        pendingOverflow = true;
        continue;
      }
      pendingRunStatuses.push({
        runId,
        identity: readRuntimePathIdentity(statusFile(runId)),
      });
    }
    return { statuses, pendingRunStatuses, pendingOverflow };
  };

  const boundedRunIds = (
    runIds: readonly string[],
    limit: number,
  ): readonly string[] =>
    [...new Set(runIds)]
      .filter((runId) =>
        Buffer.byteLength(runId, "utf-8") <= MAX_RUNTIME_RUN_STATUS_INDEX_ID_BYTES)
      .slice(-limit);

  const createRunStatusIndex = (
    scan: RuntimeRunStatusScan,
    runsDirectory: RuntimePathIdentity | null,
    requiresRescan = scan.pendingOverflow,
  ): RuntimeRunStatusIndex => {
    const sorted = [...scan.statuses].sort((left, right) =>
      compareRunStatusRecency(left.status, right.status));
    return {
      version: 2,
      activeRunIds: boundedRunIds(sorted
        .filter((persisted) => !isTerminalRunPhase(persisted.status.phase))
        .map((persisted) => persisted.status.runId), MAX_RUNTIME_MEMORY_RUNS),
      recentRunIds: boundedRunIds(
        sorted.map((persisted) => persisted.status.runId),
        MAX_RUNTIME_RECENT_PERSISTED_RUNS,
      ),
      runsDirectory,
      pendingRunStatuses: scan.pendingRunStatuses,
      requiresRescan,
    };
  };

  const parseRunStatusIndex = (value: unknown): RuntimeRunStatusIndex | undefined => {
    if (
      !isRecord(value)
      || value.version !== 2
      || !Array.isArray(value.activeRunIds)
      || !Array.isArray(value.recentRunIds)
      || !Array.isArray(value.pendingRunStatuses)
      || typeof value.requiresRescan !== "boolean"
    ) return undefined;
    const parseIds = (
      candidate: readonly unknown[],
      limit: number,
    ): readonly string[] | undefined => {
      if (
        candidate.length > limit
        || !candidate.every((runId) =>
          typeof runId === "string"
          && Buffer.byteLength(runId, "utf-8") <= MAX_RUNTIME_RUN_STATUS_INDEX_ID_BYTES)
      ) return undefined;
      const runIds = candidate as readonly string[];
      return new Set(runIds).size === runIds.length ? runIds : undefined;
    };
    const activeRunIds = parseIds(value.activeRunIds, MAX_RUNTIME_MEMORY_RUNS);
    const recentRunIds = parseIds(
      value.recentRunIds,
      MAX_RUNTIME_RECENT_PERSISTED_RUNS,
    );
    const parseIdentity = (candidate: unknown): RuntimePathIdentity | null | undefined => {
      if (candidate === null) return null;
      if (!isRecord(candidate)) return undefined;
      const fields = [
        candidate.dev,
        candidate.ino,
        candidate.size,
        candidate.mtimeNs,
        candidate.ctimeNs,
      ];
      if (!fields.every((field) =>
        typeof field === "string" && /^\d{1,32}$/.test(field)
      )) return undefined;
      return {
        dev: candidate.dev as string,
        ino: candidate.ino as string,
        size: candidate.size as string,
        mtimeNs: candidate.mtimeNs as string,
        ctimeNs: candidate.ctimeNs as string,
      };
    };
    const runsDirectory = parseIdentity(value.runsDirectory);
    if (runsDirectory === undefined) return undefined;
    if (value.pendingRunStatuses.length > MAX_RUNTIME_PENDING_RUN_STATUSES) {
      return undefined;
    }
    const pendingRunStatuses: RuntimePendingRunStatus[] = [];
    for (const candidate of value.pendingRunStatuses) {
      if (
        !isRecord(candidate)
        || typeof candidate.runId !== "string"
        || Buffer.byteLength(candidate.runId, "utf-8")
          > MAX_RUNTIME_RUN_STATUS_INDEX_ID_BYTES
      ) return undefined;
      const identity = parseIdentity(candidate.identity);
      if (identity === undefined) return undefined;
      pendingRunStatuses.push({ runId: candidate.runId, identity });
    }
    if (
      new Set(pendingRunStatuses.map((pending) => pending.runId)).size
        !== pendingRunStatuses.length
    ) return undefined;
    return activeRunIds === undefined || recentRunIds === undefined
      ? undefined
      : {
          version: 2,
          activeRunIds,
          recentRunIds,
          runsDirectory,
          pendingRunStatuses,
          requiresRescan: value.requiresRescan,
        };
  };

  const readRunStatusIndex = (): RuntimeRunStatusIndex | undefined => {
    if (!fs.existsSync(runStatusIndexFile)) return undefined;
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(runStatusIndexFile, "r");
      const size = fs.fstatSync(descriptor).size;
      if (size > MAX_RUNTIME_RUN_STATUS_INDEX_BYTES) return undefined;
      const encoded = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = fs.readSync(descriptor, encoded, offset, size - offset, offset);
        if (read === 0) return undefined;
        offset += read;
      }
      return parseRunStatusIndex(JSON.parse(encoded.toString("utf-8")));
    } catch (error: unknown) {
      if (runtimeErrorCode(error) !== "ENOENT") {
        emitKodaXDiagnostic({
          source: "runtime.persistence",
          level: "warn",
          message: "Runtime run-status index is invalid; rebuilding it once",
          detail: error,
        });
      }
      return undefined;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  };

  const pendingRunStatusesUnchanged = (
    pending: readonly RuntimePendingRunStatus[],
  ): boolean => pending.every((candidate) => sameRuntimePathIdentity(
    candidate.identity,
    readRuntimePathIdentity(statusFile(candidate.runId)),
  ));

  const runStatusIndexIsCurrent = (index: RuntimeRunStatusIndex): boolean =>
    !index.requiresRescan
    && sameRuntimePathIdentity(
      index.runsDirectory,
      readRuntimePathIdentity(runsDir),
    )
    && pendingRunStatusesUnchanged(index.pendingRunStatuses);

  const rebuildRunStatusIndexLocked = (): RuntimeRunStatusIndex => {
    let latest: RuntimeRunStatusIndex | undefined;
    let pendingOverflowObserved = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = readRuntimePathIdentity(runsDir);
      const scan = scanAllRunStatuses();
      pendingOverflowObserved ||= scan.pendingOverflow;
      const after = readRuntimePathIdentity(runsDir);
      const stable = sameRuntimePathIdentity(before, after)
        && pendingRunStatusesUnchanged(scan.pendingRunStatuses);
      latest = createRunStatusIndex(scan, after, !stable || scan.pendingOverflow);
      if (stable) break;
    }
    if (latest === undefined) {
      latest = createRunStatusIndex(
        { statuses: [], pendingRunStatuses: [], pendingOverflow: true },
        readRuntimePathIdentity(runsDir),
        true,
      );
    }
    if (pendingOverflowObserved) {
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: "Runtime run-status recovery found more than 1000 missing or malformed status files; startup performed one fail-closed compatibility scan",
        detail: { runsDir, trackedPendingLimit: MAX_RUNTIME_PENDING_RUN_STATUSES },
      });
    }
    writeRuntimeJsonAtomic(runStatusIndexFile, latest);
    return latest;
  };

  const ensureRunStatusIndexLocked = (): RuntimeRunStatusIndex => {
    const existing = readRunStatusIndex();
    return existing !== undefined && runStatusIndexIsCurrent(existing)
      ? existing
      : rebuildRunStatusIndexLocked();
  };

  const pendingTerminalRunStatuses = new Map<string, RuntimeRunStatus>();
  let durableDirtyRunStatusIndexIdentity: RuntimePathIdentity | undefined;

  const rememberRunStatusIndexState = (
    index: RuntimeRunStatusIndex,
  ): void => {
    durableDirtyRunStatusIndexIdentity = index.requiresRescan
      ? readRuntimePathIdentity(runStatusIndexFile) ?? undefined
      : undefined;
  };

  const updateRunStatusIndex = (
    status: RuntimeRunStatus,
    terminalCommitted: boolean,
  ): void => {
    fs.mkdirSync(runtimeDir, { recursive: true });
    withRuntimeStatusFileLock(runStatusIndexFile, () => {
      // A managed Run directory changes the runs/ identity before this call.
      // Merge it into the bounded index without rescanning 1..N status files,
      // but keep the durable index dirty. Another Runtime or a crash restart
      // therefore performs one authoritative reconciliation; normal close
      // clears the dirty bit after one stable scan.
      const current = readRunStatusIndex() ?? rebuildRunStatusIndexLocked();
      rememberRunStatusIndexState(current);
      const terminalStatuses = [...pendingTerminalRunStatuses.values()]
        .filter((pending) => pending.runId !== status.runId)
        .sort(compareRunStatusRecency);
      const terminalRunIds = new Set(
        terminalStatuses.map((pending) => pending.runId),
      );
      const recentRunIds = boundedRunIds([
        ...current.recentRunIds.filter((runId) => (
          runId !== status.runId && !terminalRunIds.has(runId)
        )),
        ...terminalStatuses.map((pending) => pending.runId),
        status.runId,
      ], MAX_RUNTIME_RECENT_PERSISTED_RUNS);
      const activeRunIds = terminalCommitted
        ? current.activeRunIds.filter((runId) => (
            runId !== status.runId && !terminalRunIds.has(runId)
          ))
        : boundedRunIds([
            ...current.activeRunIds.filter((runId) => (
              runId !== status.runId && !terminalRunIds.has(runId)
            )),
            status.runId,
          ], MAX_RUNTIME_MEMORY_RUNS);
      const pendingRunStatuses = current.pendingRunStatuses.filter(
        (pending) => (
          pending.runId !== status.runId && !terminalRunIds.has(pending.runId)
        ),
      );
      const runsDirectory = readRuntimePathIdentity(runsDir);
      const requiresRescan = current.requiresRescan
        || !sameRuntimePathIdentity(runsDirectory, current.runsDirectory);
      const unchanged =
        activeRunIds.length === current.activeRunIds.length
        && recentRunIds.length === current.recentRunIds.length
        && pendingRunStatuses.length === current.pendingRunStatuses.length
        && sameRuntimePathIdentity(runsDirectory, current.runsDirectory)
        && activeRunIds.every((runId, index) => runId === current.activeRunIds[index])
        && recentRunIds.every((runId, index) => runId === current.recentRunIds[index]);
      if (unchanged) {
        for (const terminalStatus of terminalStatuses) {
          pendingTerminalRunStatuses.delete(terminalStatus.runId);
        }
        return;
      }
      const next = {
        version: 2,
        activeRunIds,
        recentRunIds,
        runsDirectory,
        pendingRunStatuses,
        requiresRescan,
      } satisfies RuntimeRunStatusIndex;
      writeRuntimeJsonAtomic(runStatusIndexFile, next);
      rememberRunStatusIndexState(next);
      for (const terminalStatus of terminalStatuses) {
        pendingTerminalRunStatuses.delete(terminalStatus.runId);
      }
    });
  };

  const finalizeRunStatusIndex = (status: RuntimeRunStatus): void => {
    if (!isTerminalRunPhase(status.phase)) return;
    pendingTerminalRunStatuses.delete(status.runId);
    pendingTerminalRunStatuses.set(status.runId, status);
    fs.mkdirSync(runtimeDir, { recursive: true });
    try {
      withRuntimeStatusFileLock(runStatusIndexFile, () => {
        if (
          durableDirtyRunStatusIndexIdentity !== undefined
          && sameRuntimePathIdentity(
            durableDirtyRunStatusIndexIdentity,
            readRuntimePathIdentity(runStatusIndexFile),
          )
        ) return;
        const current = readRunStatusIndex() ?? rebuildRunStatusIndexLocked();
        if (!current.requiresRescan) {
          const next = {
            ...current,
            requiresRescan: true,
          } satisfies RuntimeRunStatusIndex;
          writeRuntimeJsonAtomic(runStatusIndexFile, next);
          rememberRunStatusIndexState(next);
        } else {
          rememberRunStatusIndexState(current);
        }
      });
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: "Runtime terminal status committed, but its derived run-status index could not be marked dirty",
        detail: { runId: status.runId, error },
      });
    }
  };
  const reader: Pick<RuntimePersistence, 'close' | 'loadRunStatus' | 'loadRunStatuses'> = {
    close() {
      fs.mkdirSync(runtimeDir, { recursive: true });
      withRuntimeStatusFileLock(runStatusIndexFile, () => {
        rememberRunStatusIndexState(rebuildRunStatusIndexLocked());
      });
      pendingTerminalRunStatuses.clear();
    },
    loadRunStatus(runId) {
      return readIndexedRunStatus(runId);
    },
    loadRunStatuses() {
      fs.mkdirSync(runtimeDir, { recursive: true });
      return withRuntimeStatusFileLock(runStatusIndexFile, () => {
        const index = ensureRunStatusIndexLocked();
        const runIds = [...new Set([
          ...index.activeRunIds,
          ...index.recentRunIds,
        ])];
        const statuses = runIds.flatMap((runId) => {
          const persisted = readIndexedRunStatus(runId);
          return persisted === undefined ? [] : [persisted];
        });
        const byRunId = new Map(statuses.map((persisted) => [
          persisted.status.runId,
          persisted,
        ]));
        const activeRunIds = index.activeRunIds.filter((runId) => {
          const persisted = byRunId.get(runId);
          return persisted !== undefined
            && !isTerminalRunPhase(persisted.status.phase);
        });
        const terminalizedActive = index.activeRunIds.flatMap((runId) => {
          const persisted = byRunId.get(runId);
          return persisted !== undefined
            && isTerminalRunPhase(persisted.status.phase)
            ? [persisted]
            : [];
        }).sort((left, right) => compareRunStatusRecency(
          left.status,
          right.status,
        ));
        const terminalizedIds = new Set(
          terminalizedActive.map((persisted) => persisted.status.runId),
        );
        const recentRunIds = boundedRunIds([
          ...index.recentRunIds.filter((runId) => (
            byRunId.has(runId) && !terminalizedIds.has(runId)
          )),
          ...terminalizedActive.map((persisted) => persisted.status.runId),
        ], MAX_RUNTIME_RECENT_PERSISTED_RUNS);
        if (
          activeRunIds.length !== index.activeRunIds.length
          || recentRunIds.length !== index.recentRunIds.length
          || activeRunIds.some((runId, position) => (
            runId !== index.activeRunIds[position]
          ))
          || recentRunIds.some((runId, position) => (
            runId !== index.recentRunIds[position]
          ))
        ) {
          const next = {
            ...index,
            activeRunIds,
            recentRunIds,
          } satisfies RuntimeRunStatusIndex;
          writeRuntimeJsonAtomic(runStatusIndexFile, next);
          rememberRunStatusIndexState(next);
        } else {
          rememberRunStatusIndexState(index);
        }
        return statuses;
      });
    },
  };
  return { reader, finalizeRunStatusIndex, updateRunStatusIndex };
}
