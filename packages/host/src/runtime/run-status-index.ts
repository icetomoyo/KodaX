import { normalizeError, runtimeErrorCode } from './errors.js';
import {
  withRuntimeStatusFileLock,
  withRuntimeStatusFileLockAsync,
  writeRuntimeJsonAtomic,
  writeRuntimeJsonAtomicAsync,
} from './file-locks.js';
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

const RUN_STATUS_CACHE_LIMIT = 512;
const RUN_STATUS_ASYNC_BATCH_SIZE = 16;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createRunStatusIndexStore(runtimeDir: string, runsDir: string, statusFile: (runId: string) => string) {
  const runStatusIndexFile = path.join(runtimeDir, "run-status-index.json");
  const statusCache = new Map<string, {
    readonly identity: RuntimePathIdentity;
    readonly persisted: PersistedRuntimeRunStatus;
  }>();
  let cachedIndex: {
    readonly index: RuntimeRunStatusIndex;
    readonly indexFileIdentity: RuntimePathIdentity | null;
    readonly runsDirIdentity: RuntimePathIdentity | null;
  } | undefined;

  const rememberStatusCache = (
    runId: string,
    identity: RuntimePathIdentity,
    persisted: PersistedRuntimeRunStatus,
  ): void => {
    statusCache.delete(runId);
    statusCache.set(runId, { identity, persisted });
    if (statusCache.size > RUN_STATUS_CACHE_LIMIT) {
      const oldest = statusCache.keys().next().value;
      if (oldest !== undefined) statusCache.delete(oldest);
    }
  };

  const readRuntimePathIdentityAsync = async (file: string): Promise<RuntimePathIdentity | null> => {
    try {
      const stat = await fs.promises.stat(file, { bigint: true });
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

  const readIndexedRunStatusAsync = async (
    runId: string,
  ): Promise<PersistedRuntimeRunStatus | undefined> => {
    const file = statusFile(runId);
    const identity = await readRuntimePathIdentityAsync(file);
    if (identity === null) {
      statusCache.delete(runId);
      return undefined;
    }
    const cached = statusCache.get(runId);
    if (cached !== undefined && sameRuntimePathIdentity(cached.identity, identity)) {
      return cached.persisted;
    }
    try {
      // On Windows, fs.promises.readFile keeps an OS file handle open across
      // event-loop turns between open, read, and close; a same-process
      // synchronous renameSync (saveRunStatus / requestRunStop) then fails
      // with EPERM and cannot yield to let the handle close. Read the small
      // status JSON synchronously on win32 after the async stat cache check.
      const raw = process.platform === "win32"
        ? fs.readFileSync(file, "utf-8")
        : await fs.promises.readFile(file, "utf-8");
      const persisted = parsePersistedRuntimeRunStatus(JSON.parse(raw));
      if (persisted) {
        rememberStatusCache(runId, identity, persisted);
        return persisted;
      }
      statusCache.delete(runId);
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: `Skipped malformed runtime status record at ${path.basename(file)}`,
        detail: { runId, file },
      });
    } catch (error: unknown) {
      statusCache.delete(runId);
      if (runtimeErrorCode(error) !== "ENOENT") {
        emitKodaXDiagnostic({
          source: "runtime.persistence",
          level: "warn",
          message: `Skipped malformed runtime status record at ${path.basename(file)}: ${normalizeError(error).message}`,
          detail: { runId, file },
        });
      }
    }
    return undefined;
  };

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

  const readRunStatusIndexAsync = async (): Promise<RuntimeRunStatusIndex | undefined> => {
    // Avoid keeping a FileHandle open across event-loop turns on Windows where
    // same-process synchronous renameSync cannot yield to close it.
    if (process.platform === "win32") return readRunStatusIndex();
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(runStatusIndexFile, "r");
      const size = (await handle.stat()).size;
      if (size > MAX_RUNTIME_RUN_STATUS_INDEX_BYTES) return undefined;
      const encoded = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(encoded, offset, size - offset, offset);
        if (bytesRead === 0) return undefined;
        offset += bytesRead;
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
      await handle?.close();
    }
  };

  const pendingRunStatusesUnchanged = (
    pending: readonly RuntimePendingRunStatus[],
  ): boolean => pending.every((candidate) => sameRuntimePathIdentity(
    candidate.identity,
    readRuntimePathIdentity(statusFile(candidate.runId)),
  ));

  const pendingRunStatusesUnchangedAsync = async (
    pending: readonly RuntimePendingRunStatus[],
  ): Promise<boolean> => {
    for (let offset = 0; offset < pending.length; offset += RUN_STATUS_ASYNC_BATCH_SIZE) {
      const batch = pending.slice(offset, offset + RUN_STATUS_ASYNC_BATCH_SIZE);
      const current = await Promise.all(
        batch.map((candidate) => readRuntimePathIdentityAsync(statusFile(candidate.runId))),
      );
      for (let i = 0; i < batch.length; i += 1) {
        if (!sameRuntimePathIdentity(batch[i]!.identity, current[i]!)) return false;
      }
      if (offset + RUN_STATUS_ASYNC_BATCH_SIZE < pending.length) await yieldToEventLoop();
    }
    return true;
  };

  const runStatusIndexIsCurrent = (index: RuntimeRunStatusIndex): boolean =>
    !index.requiresRescan
    && sameRuntimePathIdentity(
      index.runsDirectory,
      readRuntimePathIdentity(runsDir),
    )
    && pendingRunStatusesUnchanged(index.pendingRunStatuses);

  const runStatusIndexIsCurrentAsync = async (index: RuntimeRunStatusIndex): Promise<boolean> =>
    !index.requiresRescan
    && sameRuntimePathIdentity(
      index.runsDirectory,
      await readRuntimePathIdentityAsync(runsDir),
    )
    && await pendingRunStatusesUnchangedAsync(index.pendingRunStatuses);

  const scanAllRunStatusesAsync = async (): Promise<RuntimeRunStatusScan> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
    } catch (error: unknown) {
      if (runtimeErrorCode(error) === "ENOENT") {
        return { statuses: [], pendingRunStatuses: [], pendingOverflow: false };
      }
      throw error;
    }
    const runIds: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        runIds.push(decodeURIComponent(entry.name));
      } catch {
        continue;
      }
    }
    const statuses: PersistedRuntimeRunStatus[] = [];
    const pendingRunStatuses: RuntimePendingRunStatus[] = [];
    let pendingOverflow = false;
    for (let offset = 0; offset < runIds.length; offset += RUN_STATUS_ASYNC_BATCH_SIZE) {
      const batch = runIds.slice(offset, offset + RUN_STATUS_ASYNC_BATCH_SIZE);
      const scanned = await Promise.all(batch.map(async (runId) => {
        const persisted = await readIndexedRunStatusAsync(runId);
        if (persisted !== undefined) return { runId, persisted } as const;
        return { runId, identity: await readRuntimePathIdentityAsync(statusFile(runId)) } as const;
      }));
      for (const item of scanned) {
        if ('persisted' in item && item.persisted !== undefined) {
          statuses.push(item.persisted);
          continue;
        }
        if (pendingRunStatuses.length >= MAX_RUNTIME_PENDING_RUN_STATUSES) {
          pendingOverflow = true;
          continue;
        }
        pendingRunStatuses.push({ runId: item.runId, identity: item.identity ?? null });
      }
      if (offset + RUN_STATUS_ASYNC_BATCH_SIZE < runIds.length) await yieldToEventLoop();
    }
    return { statuses, pendingRunStatuses, pendingOverflow };
  };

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

  const rebuildRunStatusIndexLockedAsync = async (): Promise<RuntimeRunStatusIndex> => {
    let latest: RuntimeRunStatusIndex | undefined;
    let pendingOverflowObserved = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await readRuntimePathIdentityAsync(runsDir);
      const scan = await scanAllRunStatusesAsync();
      pendingOverflowObserved ||= scan.pendingOverflow;
      const after = await readRuntimePathIdentityAsync(runsDir);
      const stable = sameRuntimePathIdentity(before, after)
        && await pendingRunStatusesUnchangedAsync(scan.pendingRunStatuses);
      latest = createRunStatusIndex(scan, after, !stable || scan.pendingOverflow);
      if (stable) break;
    }
    if (latest === undefined) {
      latest = createRunStatusIndex(
        { statuses: [], pendingRunStatuses: [], pendingOverflow: true },
        await readRuntimePathIdentityAsync(runsDir),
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
    await writeRuntimeJsonAtomicAsync(runStatusIndexFile, latest);
    return latest;
  };

  const ensureRunStatusIndexLocked = (): RuntimeRunStatusIndex => {
    const existing = readRunStatusIndex();
    return existing !== undefined && runStatusIndexIsCurrent(existing)
      ? existing
      : rebuildRunStatusIndexLocked();
  };

  const ensureRunStatusIndexLockedAsync = async (): Promise<RuntimeRunStatusIndex> => {
    const existing = await readRunStatusIndexAsync();
    return existing !== undefined && await runStatusIndexIsCurrentAsync(existing)
      ? existing
      : rebuildRunStatusIndexLockedAsync();
  };

  const pendingTerminalRunStatuses = new Map<string, RuntimeRunStatus>();

  const rememberRunStatusIndexState = (
    index: RuntimeRunStatusIndex,
    indexFileIdentity = readRuntimePathIdentity(runStatusIndexFile),
    runsDirIdentity = readRuntimePathIdentity(runsDir),
  ): void => {
    cachedIndex = { index, indexFileIdentity, runsDirIdentity };
  };

  const rememberRunStatusIndexStateAsync = async (
    index: RuntimeRunStatusIndex,
  ): Promise<void> => {
    const [indexFileIdentity, runsDirIdentity] = await Promise.all([
      readRuntimePathIdentityAsync(runStatusIndexFile),
      readRuntimePathIdentityAsync(runsDir),
    ]);
    cachedIndex = { index, indexFileIdentity, runsDirIdentity };
  };

  const buildPendingDirectoryIndex = (
    current: RuntimeRunStatusIndex,
    runId: string,
    before: RuntimePathIdentity | null,
    after: RuntimePathIdentity | null,
  ): RuntimeRunStatusIndex => {
    const canAdvance = !current.requiresRescan && sameRuntimePathIdentity(before, current.runsDirectory);
    const alreadyTracked = current.pendingRunStatuses.some((pending) => pending.runId === runId);
    const pendingOverflow = !alreadyTracked && current.pendingRunStatuses.length >= MAX_RUNTIME_PENDING_RUN_STATUSES;
    const pendingRunStatuses = alreadyTracked || pendingOverflow
      ? current.pendingRunStatuses
      : [...current.pendingRunStatuses, { runId, identity: null }];
    return {
      ...current,
      runsDirectory: after,
      pendingRunStatuses,
      requiresRescan: !canAdvance || pendingOverflow,
    };
  };

  const prepareRunDirectory = (runId: string, dir: string): void => {
    if (fs.existsSync(dir)) return;
    fs.mkdirSync(runtimeDir, { recursive: true });
    withRuntimeStatusFileLock(runStatusIndexFile, () => {
      if (fs.existsSync(dir)) return;
      const current = readRunStatusIndex();
      const before = readRuntimePathIdentity(runsDir);
      fs.mkdirSync(dir, { recursive: true });
      if (current === undefined) {
        cachedIndex = undefined;
        return;
      }
      const after = readRuntimePathIdentity(runsDir);
      const next = buildPendingDirectoryIndex(current, runId, before, after);
      writeRuntimeJsonAtomic(runStatusIndexFile, next);
      rememberRunStatusIndexState(next);
    });
  };

  const prepareRunDirectoryAsync = async (runId: string, dir: string): Promise<void> => {
    if (await readRuntimePathIdentityAsync(dir) !== null) return;
    await fs.promises.mkdir(runtimeDir, { recursive: true });
    await withRuntimeStatusFileLockAsync(runStatusIndexFile, async () => {
      if (await readRuntimePathIdentityAsync(dir) !== null) return;
      const current = await readRunStatusIndexAsync();
      const before = await readRuntimePathIdentityAsync(runsDir);
      await fs.promises.mkdir(dir, { recursive: true });
      if (current === undefined) {
        cachedIndex = undefined;
        return;
      }
      const after = await readRuntimePathIdentityAsync(runsDir);
      const next = buildPendingDirectoryIndex(current, runId, before, after);
      await writeRuntimeJsonAtomicAsync(runStatusIndexFile, next);
      await rememberRunStatusIndexStateAsync(next);
    });
  };

  const computeUpdatedIndex = (
    current: RuntimeRunStatusIndex,
    status: RuntimeRunStatus,
    terminalCommitted: boolean,
    runsDirectory: RuntimePathIdentity | null,
  ): { readonly next: RuntimeRunStatusIndex; readonly unchanged: boolean; readonly terminalStatuses: readonly RuntimeRunStatus[] } => {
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
    const requiresRescan = current.requiresRescan
      || !sameRuntimePathIdentity(runsDirectory, current.runsDirectory);
    const unchanged =
      activeRunIds.length === current.activeRunIds.length
      && recentRunIds.length === current.recentRunIds.length
      && pendingRunStatuses.length === current.pendingRunStatuses.length
      && requiresRescan === current.requiresRescan
      && sameRuntimePathIdentity(runsDirectory, current.runsDirectory)
      && activeRunIds.every((runId, index) => runId === current.activeRunIds[index])
      && recentRunIds.every((runId, index) => runId === current.recentRunIds[index]);
    return {
      next: {
        version: 2,
        activeRunIds,
        recentRunIds,
        runsDirectory,
        pendingRunStatuses,
        requiresRescan,
      },
      unchanged,
      terminalStatuses,
    };
  };

  const updateRunStatusIndex = (
    status: RuntimeRunStatus,
    terminalCommitted: boolean,
  ): void => {
    statusCache.delete(status.runId);
    fs.mkdirSync(runtimeDir, { recursive: true });
    withRuntimeStatusFileLock(runStatusIndexFile, () => {
      const current = readRunStatusIndex() ?? rebuildRunStatusIndexLocked();
      const persistedOnDisk = terminalCommitted ? undefined : readIndexedRunStatus(status.runId);
      const effectiveTerminal = terminalCommitted
        || (persistedOnDisk !== undefined && isTerminalRunPhase(persistedOnDisk.status.phase));
      const runsDirectory = readRuntimePathIdentity(runsDir);
      const { next, unchanged, terminalStatuses } = computeUpdatedIndex(
        current,
        status,
        effectiveTerminal,
        runsDirectory,
      );
      if (unchanged) {
        rememberRunStatusIndexState(current);
        for (const terminalStatus of terminalStatuses) {
          pendingTerminalRunStatuses.delete(terminalStatus.runId);
        }
        return;
      }
      writeRuntimeJsonAtomic(runStatusIndexFile, next);
      rememberRunStatusIndexState(next);
      for (const terminalStatus of terminalStatuses) {
        pendingTerminalRunStatuses.delete(terminalStatus.runId);
      }
    });
  };

  const updateRunStatusIndexAsync = async (
    status: RuntimeRunStatus,
    terminalCommitted: boolean,
  ): Promise<void> => {
    statusCache.delete(status.runId);
    await fs.promises.mkdir(runtimeDir, { recursive: true });
    await withRuntimeStatusFileLockAsync(runStatusIndexFile, async () => {
      const current = await readRunStatusIndexAsync() ?? await rebuildRunStatusIndexLockedAsync();
      const persistedOnDisk = terminalCommitted ? undefined : await readIndexedRunStatusAsync(status.runId);
      const effectiveTerminal = terminalCommitted
        || (persistedOnDisk !== undefined && isTerminalRunPhase(persistedOnDisk.status.phase));
      const runsDirectory = await readRuntimePathIdentityAsync(runsDir);
      const { next, unchanged, terminalStatuses } = computeUpdatedIndex(
        current,
        status,
        effectiveTerminal,
        runsDirectory,
      );
      if (unchanged) {
        await rememberRunStatusIndexStateAsync(current);
        for (const terminalStatus of terminalStatuses) {
          pendingTerminalRunStatuses.delete(terminalStatus.runId);
        }
        return;
      }
      await writeRuntimeJsonAtomicAsync(runStatusIndexFile, next);
      await rememberRunStatusIndexStateAsync(next);
      for (const terminalStatus of terminalStatuses) {
        pendingTerminalRunStatuses.delete(terminalStatus.runId);
      }
    });
  };

  const finalizeRunStatusIndex = (status: RuntimeRunStatus): void => {
    if (!isTerminalRunPhase(status.phase)) return;
    statusCache.delete(status.runId);
    pendingTerminalRunStatuses.delete(status.runId);
    pendingTerminalRunStatuses.set(status.runId, status);
    try {
      updateRunStatusIndex(status, true);
      pendingTerminalRunStatuses.delete(status.runId);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: "Runtime terminal status committed, but its derived run-status index could not be updated",
        detail: { runId: status.runId, error },
      });
    }
  };

  const finalizeRunStatusIndexAsync = async (status: RuntimeRunStatus): Promise<void> => {
    if (!isTerminalRunPhase(status.phase)) return;
    statusCache.delete(status.runId);
    pendingTerminalRunStatuses.delete(status.runId);
    pendingTerminalRunStatuses.set(status.runId, status);
    try {
      await updateRunStatusIndexAsync(status, true);
      pendingTerminalRunStatuses.delete(status.runId);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.persistence",
        level: "warn",
        message: "Runtime terminal status committed, but its derived run-status index could not be updated",
        detail: { runId: status.runId, error },
      });
    }
  };

  const readRunStatusesInBatchesAsync = async (
    runIds: readonly string[],
  ): Promise<PersistedRuntimeRunStatus[]> => {
    const statuses: PersistedRuntimeRunStatus[] = [];
    for (let offset = 0; offset < runIds.length; offset += RUN_STATUS_ASYNC_BATCH_SIZE) {
      const batch = runIds.slice(offset, offset + RUN_STATUS_ASYNC_BATCH_SIZE);
      const loaded = await Promise.all(batch.map((runId) => readIndexedRunStatusAsync(runId)));
      for (const persisted of loaded) {
        if (persisted !== undefined) statuses.push(persisted);
      }
      if (offset + RUN_STATUS_ASYNC_BATCH_SIZE < runIds.length) await yieldToEventLoop();
    }
    return statuses;
  };

  const reconcileLoadedIndex = (
    index: RuntimeRunStatusIndex,
    statuses: readonly PersistedRuntimeRunStatus[],
  ): RuntimeRunStatusIndex | undefined => {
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
        !terminalizedIds.has(runId)
      )),
      ...terminalizedActive.map((persisted) => persisted.status.runId),
    ], MAX_RUNTIME_RECENT_PERSISTED_RUNS);
    const changed =
      activeRunIds.length !== index.activeRunIds.length
      || recentRunIds.length !== index.recentRunIds.length
      || activeRunIds.some((runId, position) => runId !== index.activeRunIds[position])
      || recentRunIds.some((runId, position) => runId !== index.recentRunIds[position]);
    return changed ? { ...index, activeRunIds, recentRunIds } : undefined;
  };

  const reader: Pick<RuntimePersistence, 'close' | 'loadRunStatus' | 'loadRunStatuses' | 'loadRunStatusesAsync'> = {
    close() {
      fs.mkdirSync(runtimeDir, { recursive: true });
      withRuntimeStatusFileLock(runStatusIndexFile, () => {
        rememberRunStatusIndexState(rebuildRunStatusIndexLocked());
      });
      pendingTerminalRunStatuses.clear();
      statusCache.clear();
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
    async loadRunStatusesAsync(options) {
      const activeOnly = options?.activeOnly === true;
      if (
        cachedIndex !== undefined
        && !cachedIndex.index.requiresRescan
        && cachedIndex.index.pendingRunStatuses.length === 0
      ) {
        const [indexFileIdentity, runsDirIdentity] = await Promise.all([
          readRuntimePathIdentityAsync(runStatusIndexFile),
          readRuntimePathIdentityAsync(runsDir),
        ]);
        if (
          sameRuntimePathIdentity(indexFileIdentity, cachedIndex.indexFileIdentity)
          && sameRuntimePathIdentity(runsDirIdentity, cachedIndex.runsDirIdentity)
        ) {
          const targetRunIds = activeOnly
            ? cachedIndex.index.activeRunIds
            : [...new Set([
                ...cachedIndex.index.activeRunIds,
                ...cachedIndex.index.recentRunIds,
              ])];
          const statuses = await readRunStatusesInBatchesAsync(targetRunIds);
          const activeSet = new Set(cachedIndex.index.activeRunIds);
          const needsReconcile = activeOnly
            ? statuses.length !== cachedIndex.index.activeRunIds.length
              || statuses.some((persisted) => isTerminalRunPhase(persisted.status.phase))
            : statuses.some((persisted) => activeSet.has(persisted.status.runId) && isTerminalRunPhase(persisted.status.phase));
          if (!needsReconcile) return statuses;
        }
      }
      await fs.promises.mkdir(runtimeDir, { recursive: true });
      return withRuntimeStatusFileLockAsync(runStatusIndexFile, async () => {
        const index = await ensureRunStatusIndexLockedAsync();
        const runIds = activeOnly
          ? index.activeRunIds
          : [...new Set([
              ...index.activeRunIds,
              ...index.recentRunIds,
            ])];
        const statuses = await readRunStatusesInBatchesAsync(runIds);
        const reconciled = reconcileLoadedIndex(index, statuses);
        if (reconciled !== undefined) {
          await writeRuntimeJsonAtomicAsync(runStatusIndexFile, reconciled);
          await rememberRunStatusIndexStateAsync(reconciled);
        } else {
          await rememberRunStatusIndexStateAsync(index);
        }
        return activeOnly
          ? statuses.filter((persisted) => !isTerminalRunPhase(persisted.status.phase))
          : statuses;
      });
    },
  };
  return {
    reader,
    prepareRunDirectory,
    prepareRunDirectoryAsync,
    finalizeRunStatusIndex,
    finalizeRunStatusIndexAsync,
    updateRunStatusIndex,
    updateRunStatusIndexAsync,
  };
}
