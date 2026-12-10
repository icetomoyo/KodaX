import { parseExecutionBindingSnapshot } from '../execution-binding-snapshot.js';
import { RUNTIME_HOST_SLOT } from '../runtime-daemon/state.js';
import { parseGenerationCheckpoint } from '../runtime-generation-recovery.js';
import { isStoredSubmitInput, SessionInputQueue } from '../session-input-queue.js';
import { parseSessionSchedules, type SessionSchedule } from '../session-schedules.js';
import { parseSessionWakeState, type SessionWakeState } from '../session-wake.js';
import { SideChats } from '../side-chat.js';
import { createRuntimeConflictError, normalizeError, runtimeErrorCode } from './errors.js';
import { withRuntimeStatusFileLock, writeRuntimeJsonAtomic } from './file-locks.js';
import type {
  PersistedRuntimeRunStatus,
  RuntimeGenerationRecovery,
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
import { resolveRuntimeConfigHome, resolveRuntimeStateHome } from './paths.js';
import { parseRuntimePermissionGrant } from './permission-grants.js';
import { parsePersistedRuntimeRunStatus, readPersistedRuntimeRunStatus } from './persisted-run-status.js';
import { runtimeCancellationFailureDetail } from './run-failure.js';
import {
  compareRunStatusRecency,
  hasPersistedBlockingShellCleanups,
  isActiveRunPhase,
  isTerminalRunPhase,
} from './run-state.js';
import {
  capturedSessionDefaults,
  parseRuntimeSessionSettings,
  serializeSessionSettings,
  SESSION_DEFAULTS_CAPTURED,
  withCapturedSessionDefaults,
} from './session-settings.js';
import type { CreateKodaXHostRuntimeOptions, RuntimeRunStatus } from './types.js';
import { isRecord } from './validation.js';
import { type AgentActorOwner, emitKodaXDiagnostic, getAgentConfigPath } from '@kodax-ai/agent';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function createRuntimePersistence(
  options: CreateKodaXHostRuntimeOptions,
  runOwner: AgentActorOwner,
): RuntimePersistence {
  const runtimeDir =
    options.sharedDaemonHost === true
      ? path.join(
          resolveRuntimeStateHome(options),
          "runtime",
          "profiles",
          encodeURIComponent(options.profile ?? RUNTIME_HOST_SLOT),
        )
      : path.join(resolveRuntimeStateHome(options), "runtime");
  const runsDir = path.join(runtimeDir, "runs");
  const sessionSettingsDir = path.join(runtimeDir, "session-settings");
  const sessionOrdersDir = path.join(runtimeDir, "session-orders");
  const pendingInputsDir = path.join(runtimeDir, 'pending-inputs');
  // Apart from pending-inputs, whose strict reader an older Host would trip on.
  const pendingWakesDir = path.join(runtimeDir, 'pending-wakes');
  const wakeFile = (sessionId: string) => path.join(pendingWakesDir, `${encodeURIComponent(sessionId)}.json`);
  const schedulesDir = path.join(runtimeDir, 'schedules');
  const scheduleFile = (sessionId: string) => path.join(schedulesDir, `${encodeURIComponent(sessionId)}.json`);
  const pendingInputDigests = new Map<string, string>();
  const unreadablePendingInputFiles = new Set<string>();
  const assertPendingInputsReadable = (sessionId: string): void => {
    if (unreadablePendingInputFiles.has(`${encodeURIComponent(sessionId)}.json`)) {
      throw createRuntimeConflictError('Pending Session inputs are unreadable and have been retained. Repair the original queue file and restart the Host before submitting work to this Session.', 0);
    }
  };
  const permissionGrantsFile = path.join(runtimeDir, "permission-grants.json");
  const runStatusIndexFile = path.join(runtimeDir, "run-status-index.json");

  const runDir = (runId: string): string =>
    path.join(runsDir, encodeURIComponent(runId));
  const statusFile = (runId: string): string =>
    path.join(runDir(runId), "status.json");
  const sessionSettingsFile = (sessionId: string): string =>
    path.join(sessionSettingsDir, `${encodeURIComponent(sessionId)}.json`);
  const sessionOrderFile = (sessionId: string): string =>
    path.join(sessionOrdersDir, `${encodeURIComponent(sessionId)}.json`);

  const findMaxPersistedSessionOrder = (sessionId: string): number => {
    if (!fs.existsSync(runsDir)) return 0;
    let maxOrder = 0;
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const persisted = readPersistedRuntimeRunStatus(
          path.join(runsDir, entry.name, "status.json"),
        );
        if (persisted?.status.sessionId !== sessionId) continue;
        maxOrder = Math.max(
          maxOrder,
          persisted.status.sessionOrder ?? 0,
        );
      } catch {
        // Malformed status records are reported by the normal status reader.
      }
    }
    return maxOrder;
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

  return {
    runtimeDir,
    sideChats: new SideChats(path.join(runtimeDir, "side-chats"), writeRuntimeJsonAtomic),
    configHome: resolveRuntimeConfigHome(options) ?? getAgentConfigPath(),
    close() {
      fs.mkdirSync(runtimeDir, { recursive: true });
      withRuntimeStatusFileLock(runStatusIndexFile, () => {
        rememberRunStatusIndexState(rebuildRunStatusIndexLocked());
      });
      pendingTerminalRunStatuses.clear();
    },
    savePendingInputs(sessionId, inputs, withdrawn) {
      assertPendingInputsReadable(sessionId);
      fs.mkdirSync(pendingInputsDir, { recursive: true });
      const file = path.join(pendingInputsDir, `${encodeURIComponent(sessionId)}.json`);
      withRuntimeStatusFileLock(file, () => {
        const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as unknown : undefined;
        const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const observed = current === undefined ? undefined : digest(current);
        // Legacy Hosts reject the envelope instead of replaying withdrawn inputs.
        const state = withdrawn.length === 0 && inputs.every(input => input.requiredWorkMode === undefined)
          ? inputs : { version: 2, pending: inputs, withdrawn };
        const next = digest(state);
        if (observed !== next && observed !== pendingInputDigests.get(sessionId)) {
          throw createRuntimeConflictError('Pending Session inputs changed in another Host; reconnect before retrying.', 0);
        }
        if (observed !== next) writeRuntimeJsonAtomic(file, state);
        pendingInputDigests.set(sessionId, next);
      });
    },
    hasPendingInputs(sessionId) { return fs.existsSync(path.join(pendingInputsDir, `${encodeURIComponent(sessionId)}.json`)); },
    assertPendingInputsReadable,
    saveWakes(sessionId, state) {
      if (state === undefined) { fs.rmSync(wakeFile(sessionId), { force: true }); return; }
      fs.mkdirSync(pendingWakesDir, { recursive: true });
      writeRuntimeJsonAtomic(wakeFile(sessionId), state);
    },
    loadWakes() {
      const states = new Map<string, SessionWakeState>();
      if (!fs.existsSync(pendingWakesDir)) return states;
      for (const name of fs.readdirSync(pendingWakesDir).filter(name => name.endsWith('.json'))) {
        let state: SessionWakeState | undefined;
        try { state = parseSessionWakeState(JSON.parse(fs.readFileSync(path.join(pendingWakesDir, name), 'utf8'))); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn', message: 'Pending wakes are unreadable.', detail: { file: name, error: normalizeError(error) } }); }
        // Wakes are notices, not user input: an unreadable file is reported and replaced by the next wake.
        if (state === undefined) continue;
        states.set(decodeURIComponent(name.slice(0, -5)), state);
      }
      return states;
    },
    saveSchedules(sessionId, schedules) {
      if (schedules.length === 0) { fs.rmSync(scheduleFile(sessionId), { force: true }); return; }
      fs.mkdirSync(schedulesDir, { recursive: true });
      writeRuntimeJsonAtomic(scheduleFile(sessionId), schedules);
    },
    loadSchedules() {
      const all = new Map<string, readonly SessionSchedule[]>();
      if (!fs.existsSync(schedulesDir)) return all;
      for (const name of fs.readdirSync(schedulesDir).filter(name => name.endsWith('.json'))) {
        let schedules: readonly SessionSchedule[] | undefined;
        try { schedules = parseSessionSchedules(JSON.parse(fs.readFileSync(path.join(schedulesDir, name), 'utf8'))); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn', message: 'Session schedules are unreadable.', detail: { file: name, error: normalizeError(error) } }); }
        // Kept as it is: the next change to the Session's schedules replaces it.
        if (schedules === undefined) continue;
        all.set(decodeURIComponent(name.slice(0, -5)), schedules);
      }
      return all;
    },
    removeDeletedSessionState(sessionId) {
      // Run records stay: they are addressable by runId and anchor the order
      // fallback scan, so a recreated Session id keeps numbering monotonic.
      fs.rmSync(sessionSettingsFile(sessionId), { force: true });
      fs.rmSync(sessionOrderFile(sessionId), { force: true });
      fs.rmSync(wakeFile(sessionId), { force: true });
      fs.rmSync(scheduleFile(sessionId), { force: true });
      const name = `${encodeURIComponent(sessionId)}.json`;
      const file = path.join(pendingInputsDir, name);
      if (unreadablePendingInputFiles.has(name) || !fs.existsSync(file)) return;
      withRuntimeStatusFileLock(file, () => {
        const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        const pending: unknown = Array.isArray(stored) ? stored : isRecord(stored) ? stored.pending : undefined;
        // Inputs another Host queued after the release are retained for it to report.
        if (!Array.isArray(pending) || pending.length > 0) return;
        fs.rmSync(file, { force: true });
        pendingInputDigests.delete(sessionId);
      });
    },
    loadInputState() {
      const pending: import('../session-input-queue.js').PendingSessionInput[] = [];
      const withdrawn: import('../session-input-queue.js').WithdrawnSessionInput[] = [];
      if (!fs.existsSync(pendingInputsDir)) return { pending, withdrawn };
      for (const name of fs.readdirSync(pendingInputsDir).filter(name => name.endsWith('.json'))) {
        try {
        const stored: unknown = JSON.parse(fs.readFileSync(path.join(pendingInputsDir, name), 'utf8'));
        const values: unknown = Array.isArray(stored) ? stored : isRecord(stored) && stored.version === 2 ? stored.pending : undefined;
        const receipts: unknown = Array.isArray(stored) ? [] : isRecord(stored) && stored.version === 2 ? stored.withdrawn : undefined;
        const validIdentity = (value: unknown) => isRecord(value)
          && (value.principalId === undefined || typeof value.principalId === 'string')
          && (value.subject === undefined || typeof value.subject === 'string') && isRecord(value.input)
          && typeof value.input.sessionId === 'string' && `${encodeURIComponent(value.input.sessionId)}.json` === name
          && isStoredSubmitInput(value.input);
        if (!Array.isArray(values) || !values.every(value => isRecord(value) && typeof value.skill === 'boolean'
          && validIdentity(value)) || !Array.isArray(receipts) || !receipts.every(validIdentity)) {
          throw new Error('Malformed pending Session input recovery.');
        }
        const validator = new SessionInputQueue(() => undefined);
        validator.restore(values as import('../session-input-queue.js').PendingSessionInput[], true);
        validator.restoreWithdrawn(receipts as import('../session-input-queue.js').WithdrawnSessionInput[]);
        pendingInputDigests.set(decodeURIComponent(name.slice(0, -5)), createHash('sha256').update(JSON.stringify(stored)).digest('hex'));
        pending.push(...values as import('../session-input-queue.js').PendingSessionInput[]);
        withdrawn.push(...receipts as import('../session-input-queue.js').WithdrawnSessionInput[]);
        } catch {
          unreadablePendingInputFiles.add(name);
          emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn',
            message: 'Pending inputs are unreadable; the original file is retained and only its Session is blocked.', detail: { file: name } });
        }
      }
      return { pending, withdrawn };
    },
    nextSessionOrder(sessionId) {
      fs.mkdirSync(sessionOrdersDir, { recursive: true });
      const file = sessionOrderFile(sessionId);
      return withRuntimeStatusFileLock(file, () => {
        let current: number | undefined;
        if (fs.existsSync(file)) {
          try {
            const parsed: unknown = JSON.parse(
              fs.readFileSync(file, "utf-8"),
            );
            if (
              typeof parsed === "number"
              && Number.isSafeInteger(parsed)
              && parsed >= 0
            ) {
              current = parsed;
            }
          } catch {
            current = undefined;
          }
        }
        const next =
          (current ?? findMaxPersistedSessionOrder(sessionId)) + 1;
        writeRuntimeJsonAtomic(file, next);
        return next;
      });
    },
    saveRunStatus(status, actor, expected) {
      const dir = runDir(status.runId);
      fs.mkdirSync(dir, { recursive: true });
      const file = statusFile(status.runId);
      return withRuntimeStatusFileLock(file, () => {
        const existing = readPersistedRuntimeRunStatus(file);
        if (expected && (!existing || existing.revision !== expected.revision
          || existing.owner?.ownerId !== expected.owner?.ownerId
          || existing.status.sessionId !== expected.status.sessionId
          || existing.status.runId !== expected.status.runId
          || !isDeepStrictEqual(existing.actor, expected.actor))) {
          if (!existing) throw createRuntimeConflictError('Actor Run disappeared before settlement.', 0);
          return existing.status;
        }
        if (actor && existing?.actor && !isDeepStrictEqual(actor, existing.actor)) {
          throw createRuntimeConflictError('Actor Run binding changed.', existing.revision);
        }
        if (hasPersistedBlockingShellCleanups(existing) && isTerminalRunPhase(status.phase)) {
          return existing!.status;
        }
        if (existing && isTerminalRunPhase(existing.status.phase)) {
          return existing.status;
        }
        if (
          existing?.owner !== undefined
          && existing.owner.ownerId !== runOwner.ownerId
          && !isTerminalRunPhase(status.phase)
        ) {
          return existing.status;
        }
        writeRuntimeJsonAtomic(file, {
          ...status,
          _runtime: {
            revision: (existing?.revision ?? 0) + 1,
            owner: runOwner,
            ...((actor ?? existing?.actor) ? { actor: actor ?? existing?.actor } : {}),
            ...(existing?.shellCleanups !== undefined ? { shellCleanups: existing.shellCleanups } : {}),
          },
        });
        // Commit the canonical status first. Publish a new active Run once;
        // nonterminal progress keeps the same index membership, and the first
        // terminal transition removes it with one index update.
        if (isTerminalRunPhase(status.phase)) {
          finalizeRunStatusIndex(status);
        } else if (existing === undefined) {
          updateRunStatusIndex(status, false);
        }
        return status;
      });
    },
    saveGenerationRecovery(runId, recovery) {
      withRuntimeStatusFileLock(statusFile(runId), () => {
        const current = readPersistedRuntimeRunStatus(statusFile(runId));
        if (!current || current.owner?.ownerId !== runOwner.ownerId || current.status.stop || isTerminalRunPhase(current.status.phase)) {
          throw createRuntimeConflictError('Generation checkpoint owner changed.', current?.revision ?? 0);
        }
        writeRuntimeJsonAtomic(path.join(runDir(runId), 'generation-recovery.json'), recovery);
      });
    },
    loadGenerationRecovery(runId) {
      const file = path.join(runDir(runId), 'generation-recovery.json');
      if (!fs.existsSync(file)) return undefined;
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isRecord(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3) || !parseGenerationCheckpoint(value.checkpoint)
        || !isRecord(value.start) || typeof value.start.prompt !== 'string' || !isRecord(value.start.options)
        || !Array.isArray(value.start.requiredBindings) || !value.start.requiredBindings.every(binding => isRecord(binding)
          && typeof binding.path === 'string' && typeof binding.type === 'string')
        || typeof value.requiresCredential !== 'boolean' || typeof value.requiresHostTools !== 'boolean'
        || !Array.isArray(value.actorTurnBaseline) || !value.actorTurnBaseline.every(id => typeof id === 'string')) {
        throw new Error('Malformed generation recovery checkpoint.');
      }
      const binding = parseExecutionBindingSnapshot(value.start.options.executionBinding);
      const context = isRecord(value.start.options.context) ? value.start.options.context : {};
      const admissions = [context.skillInvocation, context.commandInvocation].flatMap(invocation =>
        isRecord(invocation) && isRecord(invocation.runtimePolicy) && invocation.runtimePolicy.admission !== undefined
          ? [invocation.runtimePolicy.admission] : []);
      if ((value.version === 3) !== (value.start.options.executionWorkMode === 'agent')
        || (value.start.options.executionWorkMode !== undefined && value.start.options.executionWorkMode !== 'agent')
        || (value.version !== 3 && (value.version === 2) !== (binding !== undefined || admissions.length > 0))
        || (value.start.options.executionBinding !== undefined && binding === undefined)
        || admissions.some(admission => !isRecord(admission) || typeof admission.policyFingerprint !== 'string'
          || !/^[a-f0-9]{64}$/.test(admission.policyFingerprint) || typeof admission.additionalContext !== 'string')) {
        throw new Error('Generation recovery business binding is missing or corrupt.');
      }
      return value as unknown as RuntimeGenerationRecovery;
    },
    claimGenerationRecovery(runId, expectedRevision, prepare) {
      withRuntimeStatusFileLock(statusFile(runId), () => {
        const current = readPersistedRuntimeRunStatus(statusFile(runId));
        if (!current || current.revision !== expectedRevision || current.status.stop
          || current.status.phase !== 'recovering' || !current.status.contextRecovery?.checkpoint
          || hasPersistedBlockingShellCleanups(current)) {
          throw createRuntimeConflictError('Generation recovery checkpoint changed.', current?.revision ?? 0);
        }
        prepare?.();
        writeRuntimeJsonAtomic(statusFile(runId), { ...current.status,
          _runtime: { revision: current.revision + 1, owner: runOwner,
            ...(current.actor ? { actor: current.actor } : {}),
            ...(current.shellCleanups !== undefined ? { shellCleanups: current.shellCleanups } : {}) } });
      });
    },
    saveRunShellCleanups(runId, references, expectedRevision) {
      const file = statusFile(runId);
      withRuntimeStatusFileLock(file, () => {
        const existing = readPersistedRuntimeRunStatus(file);
        if (existing === undefined) throw new Error(`Runtime run not found: ${runId}`);
        if (existing.revision !== expectedRevision) {
          throw createRuntimeConflictError("Runtime Shell cleanup reference changed", existing.revision);
        }
        writeRuntimeJsonAtomic(file, { ...existing.status, _runtime: {
          revision: existing.revision + 1, owner: existing.owner,
          ...(existing.actor ? { actor: existing.actor } : {}),
          shellCleanups: references,
        } });
      });
    },
    requestRunStop(runId, reason, ownedUnknownOwnerId) {
      const file = statusFile(runId);
      return withRuntimeStatusFileLock(file, () => {
        const existing = readPersistedRuntimeRunStatus(file);
        if (existing === undefined) {
          throw new Error(`Runtime run not found: ${runId}`);
        }
        if (
          existing.owner !== undefined
          && existing.owner.ownerId !== runOwner.ownerId
          && !isTerminalRunPhase(existing.status.phase)
        ) {
          throw createRuntimeConflictError(
            `Runtime ${runOwner.runtimeId} does not own run ${runId}`,
            existing.revision,
          );
        }
        const current = existing.status;
        const exactLocalOwner =
          ownedUnknownOwnerId === runOwner.ownerId
          && existing.owner?.ownerId === runOwner.ownerId;
        // A live local executor still needs a first cancellation request even
        // when an earlier lifecycle fault already made its durable phase
        // unknown. Both the live record and durable owner must prove the exact
        // same Runtime owner before enabling this path.
        const canStopOwnedUnknown =
          exactLocalOwner
          && current.phase === "unknown"
          && current.stop === undefined;
        if (
          current.stop !== undefined
          || (current.phase === "unknown" && !canStopOwnedUnknown)
          || isTerminalRunPhase(current.phase)
          || (
            !canStopOwnedUnknown
            && current.phase !== "queued"
            && !isActiveRunPhase(current.phase)
          )
        ) {
          return {
            accepted: false,
            effectDeliveryAllowed:
              exactLocalOwner
              && current.phase === "unknown"
              && current.stop?.state === "unknown"
              && current.terminal === undefined,
            status: current,
            revision: existing.revision,
          };
        }
        const requestedAt = new Date().toISOString();
        const {
          lifecycleError: _discardedLifecycleError,
          ...currentWithoutLifecycleError
        } = current;
        const currentForStop = canStopOwnedUnknown
          ? current
          : currentWithoutLifecycleError;
        const next: RuntimeRunStatus = current.phase === "queued"
          ? {
              ...currentForStop,
              phase: "cancelled",
              stage: "terminal",
              stageChangedAt: requestedAt,
              activeSubtaskCount: 0,
              endedAt: requestedAt,
              failureDetail: runtimeCancellationFailureDetail(),
              stop: {
                requestedAt,
                state: "confirmed",
                outcome: "cancelled",
                reason,
                resolvedAt: requestedAt,
              },
              terminal: {
                revision: 1,
                kind: "cancelled",
                code: "cancelled",
                effectOutcome: "none",
                message: reason,
                failureKind: "cancelled",
              },
            }
          : {
              ...currentForStop,
              phase: "unknown",
              stage: "unknown",
              stageChangedAt: requestedAt,
              error: "stop_outcome_unconfirmed",
              failureDetail: runtimeCancellationFailureDetail(),
              stop: {
                requestedAt,
                state: "unknown",
                outcome: "unknown",
                reason,
              },
            };
        const revision = existing.revision + 1;
        writeRuntimeJsonAtomic(file, {
          ...next,
          _runtime: {
            revision,
            owner: runOwner,
            ...(existing.actor ? { actor: existing.actor } : {}),
              ...(existing.shellCleanups !== undefined ? { shellCleanups: existing.shellCleanups } : {}),
          },
        });
        finalizeRunStatusIndex(next);
        return {
          accepted: true,
          effectDeliveryAllowed: exactLocalOwner,
          status: next,
          revision,
        };
      });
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
    loadSessionSettingsVersioned(sessionId) {
      const file = sessionSettingsFile(sessionId);
      if (!fs.existsSync(file)) return { revision: 0, value: {} };
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (
          isRecord(parsed) &&
          Number.isSafeInteger(parsed.revision) &&
          typeof parsed.revision === "number" &&
          parsed.revision >= 0 &&
          isRecord(parsed.value)
        ) {
          return {
            revision: parsed.revision,
            value: isRecord(parsed.defaults)
              ? withCapturedSessionDefaults(parseRuntimeSessionSettings(parsed.value), parseRuntimeSessionSettings(parsed.defaults))
              : parseRuntimeSessionSettings(parsed.value),
          };
        }
        // v0.7.68 and earlier stored a plain settings object.
        return { revision: 0, value: parseRuntimeSessionSettings(parsed) };
      } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.persistence",
          level: "warn",
          message: `Skipped malformed runtime session settings at ${path.basename(file)}: ${normalizeError(error).message}`,
          detail: { sessionId, file },
        });
        return { revision: 0, value: {} };
      }
    },
    loadSessionSettings(sessionId) {
      return this.loadSessionSettingsVersioned(sessionId).value;
    },
    saveSessionSettingsVersioned(sessionId, settings) {
      fs.mkdirSync(sessionSettingsDir, { recursive: true });
      const file = sessionSettingsFile(sessionId);
      writeRuntimeJsonAtomic(file, {
        revision: settings.revision,
        value: serializeSessionSettings(settings.value),
        ...(SESSION_DEFAULTS_CAPTURED in settings.value ? { defaults: capturedSessionDefaults(settings.value) } : {}),
      });
    },
    saveSessionSettings(sessionId, settings) {
      const current = this.loadSessionSettingsVersioned(sessionId);
      this.saveSessionSettingsVersioned(sessionId, {
        revision: current.revision + 1,
        value: settings,
      });
    },
    loadPermissionGrants() {
      if (!fs.existsSync(permissionGrantsFile))
        return { revision: 0, value: [] };
      try {
        const parsed: unknown = JSON.parse(
          fs.readFileSync(permissionGrantsFile, "utf-8"),
        );
        if (
          !isRecord(parsed) ||
          !Number.isSafeInteger(parsed.revision) ||
          !Array.isArray(parsed.value)
        ) {
          throw new Error("invalid permission grant store shape");
        }
        return {
          revision: parsed.revision as number,
          value: parsed.value.map(parseRuntimePermissionGrant),
        };
      } catch (error: unknown) {
        throw new Error(
          `Permission grant store is untrusted: ${normalizeError(error).message}`,
        );
      }
    },
    savePermissionGrants(grants) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      writeRuntimeJsonAtomic(permissionGrantsFile, grants);
    },
  };
}
