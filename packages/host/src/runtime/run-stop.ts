import { createRuntimeConflictError, runNotFoundError } from './errors.js';
import { withRuntimeStatusFileLock, writeRuntimeJsonAtomic } from './file-locks.js';
import type { RuntimeCancellationSource, RuntimeRunRecord, RuntimeSessionStopRecord } from './internal-types.js';
import { RUNTIME_TIME_LIMIT_STOP_REASON } from './limits.js';
import {
  applyAuthoritativeRunStatus,
  assertRuntimeOwnsRun,
  assertSessionStopBinding,
  isTerminalRunPhase,
  readRuntimeSessionStopRecord,
  removeQueuedRun,
  runtimeRunStopReceipt,
  sessionStopConflict,
  statusFromRecord,
  terminalizeQueuedInterruptInputs,
} from './run-state.js';
import type { RuntimeRunResult, RuntimeRunStopReceipt, RuntimeSessionCancelInput } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunAccess } from './run-access.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunCancellation } from './run-cancellation.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunQueue } from './run-queue.js';

interface StopDependencies {
  readonly access: ReturnType<typeof createRunAccess>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly cancellation: ReturnType<typeof createRunCancellation>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly queue: ReturnType<typeof createRunQueue>;
}

export function createRunStop(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'ensureOpen' | 'isClosed' | 'permissions' | 'persistence' | 'runOwner' | 'runs'
  | 'sessionAdmission' | 'sessionOperations' | 'userInputs'
>, owners: StopDependencies) {
  const { assertRunRecordAccess } = owners.access;
  const { productQueue, queueBySession } = owners.inputState;
  const {
    releaseAbortSignalSubscription,
    releaseActiveQueueRoute,
    releaseActiveRun,
    resolveRunStart,
  } = owners.ownership;
  const { stopOwnedChildren } = owners.actors;
  const { cancelRun, finishRecoveredUnconfirmedRun } = owners.cancellation;
  const { finishRunSettlementFailure } = owners.settlement;
  const { drainNext } = owners.queue;

  const requestStop = async (
    runId: string,
    reason: string,
    source: RuntimeCancellationSource,
  ): Promise<RuntimeRunStopReceipt> => {
    deps.ensureOpen();
    const run = deps.runs.get(runId);
    const persisted = deps.persistence.loadRunStatus(runId);
    const sessionId = run?.sessionId ?? persisted?.status.sessionId;
    if (sessionId === undefined) {
      throw runNotFoundError(runId);
    }
    // An observer can predate the Run and only have its durable control record.
    // Reject its foreign owner before falling back to Session admission reads.
    if (
      persisted?.owner !== undefined
      && persisted.owner.ownerId !== deps.runOwner.ownerId
      && !isTerminalRunPhase(persisted.status.phase)
    ) {
      throw createRuntimeConflictError(
        `Runtime ${deps.runOwner.runtimeId} does not own run ${runId}`,
        persisted.revision,
      );
    }
    if (run !== undefined) {
      // Stop controls an already admitted Run, including a terminal race.
      // Its authority must not depend on reading mutable Session history.
      assertRuntimeOwnsRun(run, deps.runOwner);
      await assertRunRecordAccess(run, true);
    } else {
      await deps.sessionAdmission.assertRunAccess(sessionId);
    }
    if (
      run?.terminalEmitted === true
      && persisted?.owner?.ownerId === deps.runOwner.ownerId
    ) {
      // A best-effort terminal status write may fail after the local terminal
      // fact and event were committed. Never let an older durable unknown
      // Stop regress that stronger in-process fact or redeliver effects.
      return runtimeRunStopReceipt({
        accepted: false,
        effectDeliveryAllowed: false,
        status: statusFromRecord(run),
        revision: persisted.revision,
      });
    }
    const stop = deps.persistence.requestRunStop(
      runId,
      reason,
      run?.ownedByRuntime === true ? deps.runOwner.ownerId : undefined,
      source,
    );
    if (run === undefined) return runtimeRunStopReceipt(stop);
    applyAuthoritativeRunStatus(run, stop.status);
    if (stop.status.stop !== undefined) {
      run.actorFinalizationAbortController?.abort(
        new DOMException(reason, "AbortError"),
      );
    }
    if (stop.status.stop?.state === "unknown") {
      delete run.actorHealthBaseState;
    }
    const deliverCancellationEffects =
      stop.accepted || stop.effectDeliveryAllowed;
    if (deliverCancellationEffects) {
      const wasQueued = stop.status.phase === "cancelled";
      if (wasQueued) {
        removeQueuedRun(queueBySession, run);
      }
      releaseAbortSignalSubscription(run);
      delete run.pauseSuspension;
      delete run.pendingHandoffRequest;
      delete run.pendingSuspensionMessages;
      if (!run.independentActorRef) run.abortController?.abort(new DOMException(reason, "AbortError"));
      const actorCancellation = stopOwnedChildren(run, reason);
      void actorCancellation.then((attempt) => {
        if (run.independentActorRef) run.abortController?.abort(new DOMException(reason, "AbortError"));
        if (attempt.error !== undefined) return;
        try { finishRecoveredUnconfirmedRun(run); }
        catch (error: unknown) { finishRunSettlementFailure(run, error); }
      });
      deps.permissions.rejectForRun(run.runId, reason);
      deps.userInputs.rejectForRun(run.runId, reason);
      run.interruptInputOpen = false;
      terminalizeQueuedInterruptInputs(run, (inputId) =>
      productQueue.markDropped(run.sessionId, inputId),
    );
      if (stop.accepted && wasQueued) {
        deps.bus.emit("run.cancelled", stop.status, {
          sessionId: run.sessionId,
          runId: run.runId,
          ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
        });
        const result: RuntimeRunResult = {
          runId: run.runId,
          sessionId: run.sessionId,
          phase: run.phase,
          ...(run.failureDetail !== undefined
            ? { failureDetail: run.failureDetail }
            : {}),
          ...(run.terminal !== undefined ? { terminal: run.terminal } : {}),
          ...(run.stop !== undefined ? { stop: run.stop } : {}),
        };
        resolveRunStart(run, result);
        releaseActiveQueueRoute(run);
        releaseActiveRun(run);
        if (!deps.isClosed()) drainNext(run.sessionId);
      } else if (stop.accepted) {
        deps.bus.emit("run.updated", stop.status, {
          sessionId: run.sessionId,
          runId: run.runId,
          ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
        });
      }
      // rc.3 fix: managed shell cleanups registered by this Run are retried
      // when its cancellation effects deliver, so a stopped Run cannot
      // strand native child processes.
      for (const entry of [...(run.shellCleanups?.values() ?? [])]) {
        void entry.retry().catch((error: unknown) => emitKodaXDiagnostic({
          source: "runtime.shell-cleanup", level: "error",
          message: `Shell cleanup remains unconfirmed for Run ${run.runId}.`, detail: error,
        }));
      }
    }
    return runtimeRunStopReceipt(stop);
  };

  const abortRun = (
    runId: string,
    reason = "runtime run aborted",
  ): Promise<RuntimeRunStopReceipt> => requestStop(runId, reason, "user");

  /**
   * Stops a Run that is still working when its time limit passes. The limit
   * covers one continuous execution: a Run continued after a restart starts a
   * new one, and time spent queued does not count.
   */
  function stopAtTimeLimit(record: RuntimeRunRecord, execution: Promise<unknown>): void {
    const limit = record.start?.options.maxDurationMs;
    if (limit === undefined) return;
    const reason = RUNTIME_TIME_LIMIT_STOP_REASON;
    const due = (): boolean => !record.terminalEmitted && record.stop === undefined && !deps.isClosed();
    let accumulatedMs = Math.max(0, record.initialActiveElapsedMs ?? 0);
    let startedAtMs: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const fire = (): void => {
      clearTimer();
      startedAtMs = undefined;
      if (!due()) return;
      // The same path as a Stop somebody asks for, so the request is durable.
      deps.sessionOperations.run(record.sessionId, () => requestStop(record.runId, reason, "runtime")).catch((error: unknown) => {
        emitKodaXDiagnostic({ source: "runtime.time-limit", level: "error",
          message: `Run ${record.runId} reached its time limit and its Stop could not be recorded.`, detail: error });
        // The limit still holds when the record of it cannot be written.
        if (due()) cancelRun(record, reason, true, "runtime");
      });
    };
    const scheduleTimer = (): void => {
      clearTimer();
      if (!due()) return;
      const remaining = Math.max(1, limit - accumulatedMs);
      startedAtMs = Date.now();
      timer = setTimeout(fire, remaining);
      timer.unref();
    };
    record.timeLimitControl = {
      pause() {
        if (startedAtMs !== undefined) {
          accumulatedMs += Math.max(0, Date.now() - startedAtMs);
          startedAtMs = undefined;
        }
        clearTimer();
        return accumulatedMs;
      },
      resume() {
        if (startedAtMs === undefined && due()) scheduleTimer();
      },
    };
    scheduleTimer();
    const clear = (): void => {
      clearTimer();
      startedAtMs = undefined;
      delete record.timeLimitControl;
    };
    void execution.then(clear, clear);
  }

  // In-flight Run stops registered before the Session gate so a concurrent
  // Session Stop publication can wait for them before deciding staleness.
  const pendingRunStops = new Map<string, Promise<unknown>>();

  const prepareSessionStop = async (
    input: RuntimeSessionCancelInput,
  ): Promise<RuntimeSessionStopRecord> => {
    if (!input.requestId.trim() || !input.sessionId.trim() || !input.expectedRunId.trim()) {
      throw new Error("Session Stop requires nonempty sessionId, expectedRunId and requestId");
    }
    const digest = createHash("sha256").update(JSON.stringify([input.sessionId, input.requestId])).digest("hex");
    const file = path.join(deps.persistence.runtimeDir, "session-stops", `${digest}.json`);
    const existing = readRuntimeSessionStopRecord(file);
    if (existing !== undefined) {
      assertSessionStopBinding(existing, input);
      deps.sessionAdmission.assertCachedIdentity(input.sessionId, existing.identity);
      return existing;
    }
    const expected = deps.runs.get(input.expectedRunId);
    const persisted = deps.persistence.loadRunStatus(input.expectedRunId);
    if ((expected?.sessionId ?? persisted?.status.sessionId) !== input.sessionId) {
      throw sessionStopConflict("Expected Run does not belong to the requested Session", "session_binding");
    }
    if (!expected?.ownedByRuntime || expected.admittedSessionContext === undefined) {
      throw sessionStopConflict("Session Stop requires the Runtime that admitted the Run", "run_ownership");
    }
    await assertRunRecordAccess(expected, true);
    const candidates = [...deps.runs.values()].filter((run) => run.sessionId === input.sessionId
      && (run.runId === expected.runId || !isTerminalRunPhase(run.phase)));
    for (const candidate of candidates) assertRuntimeOwnsRun(candidate, deps.runOwner);
    const runtimeInfo = expected.admittedSessionContext.runtimeInfo;
    const record: RuntimeSessionStopRecord = { ...input, version: 1,
      frontier: Math.max(...candidates.map((run) => run.sessionOrder)),
      runIds: candidates.sort((a, b) => Number(b.phase === "queued") - Number(a.phase === "queued")
        || b.sessionOrder - a.sessionOrder).map((run) => run.runId),
      identity: { surface: runtimeInfo?.surface, profileId: runtimeInfo?.profileId } };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // An in-flight stop of the expected Run must settle before this
    // first publication decides staleness; the lock section stays sync.
    const pendingStop = pendingRunStops.get(input.expectedRunId);
    if (pendingStop !== undefined) await pendingStop.catch(() => { /* settled either way */ });
    return withRuntimeStatusFileLock(file, () => {
      const raced = readRuntimeSessionStopRecord(file);
      if (raced !== undefined) { assertSessionStopBinding(raced, input); return raced; }
      // Check after admission's await, in the synchronous request publication
      // section. An old Run must not authorize a new frontier after settlement.
      if (isTerminalRunPhase(expected.phase)) {
        throw sessionStopConflict("Expected Run has already terminated", "stale_run");
      }
      writeRuntimeJsonAtomic(file, record);
      return record;
    });
  };
  return { stopAtTimeLimit, abortRun, prepareSessionStop, pendingRunStops };
}
