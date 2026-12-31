import { normalizeError } from './errors.js';
import type { RuntimeRunRecord } from './internal-types.js';
import { RUNTIME_REDIRECT_STOP_REASON } from './limits.js';
import { captureRuntimeFailureDetail } from './run-failure.js';
import { hasBlockingShellCleanups, isTerminalRunPhase, pruneTerminalRuns, statusFromRecord } from './run-state.js';
import type { RuntimeRunResult, RuntimeTerminalFact } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunProductInput } from './run-product-input.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunSessionWakes } from './run-session-wakes.js';
import type { createRunSuggestions } from './run-suggestions.js';

interface SettlementDependencies {
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly productInputs: ReturnType<typeof createRunProductInput>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly wakes: ReturnType<typeof createRunSessionWakes>;
  readonly suggestions: ReturnType<typeof createRunSuggestions>;
}

export function createRunSettlement(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'deleteTemporarySession' | 'isClosed' | 'permissions' | 'runs' | 'sessionViews'
  | 'userInputs'
>, owners: SettlementDependencies) {
  const {
    releaseAbortSignalSubscription,
    releaseActiveQueueRoute,
    releaseActiveRun,
    resolveRunStart,
  } = owners.ownership;
  const { maybeScheduleNextStepSuggestion } = owners.suggestions;
  const pendingTemporaryCleanups = new Set<Promise<void>>();
  const pendingObservedTemporarySessions = new Set<string>();
  const temporaryExecutorSettledWaiters = new Set<() => void>();

  const notifyTemporaryExecutorSettled = (): void => {
    for (const wake of [...temporaryExecutorSettledWaiters]) wake();
  };

  const hasUnwindingTemporaryRuns = (): boolean =>
    [...deps.runs.values()].some((run) =>
      run.ownedByRuntime
      && run.independentActorRef === undefined
      && run.admittedSessionContext?.runtimeInfo?.temporary === true
      && !run.generationSuspended
      && !owners.actors.executorPromiseSettled(run),
    );

  const scheduleObservedTemporaryDeletion = (sessionId: string): void => {
    if (pendingObservedTemporarySessions.has(sessionId)) return;
    pendingObservedTemporarySessions.add(sessionId);
    void deps.sessionViews.unobserved(sessionId).then(() => {
      if (!pendingObservedTemporarySessions.delete(sessionId)) return;
      return runTemporarySessionDeletion(sessionId);
    });
  };

  const runTemporarySessionDeletion = (
    sessionId: string,
    options?: { readonly ignoreObserved?: boolean },
    attempt = 0,
  ): Promise<void> => {
    pendingObservedTemporarySessions.delete(sessionId);
    const deletion = deps.deleteTemporarySession(sessionId, options)
      .then((outcome) => {
        if (outcome !== 'observed' || options?.ignoreObserved === true) return;
        // A new observer attached while deletion was queued: re-arm for when it
        // disconnects, or retry if it already disconnected before this turn.
        if (deps.sessionViews.isObserved(sessionId)) {
          scheduleObservedTemporaryDeletion(sessionId);
        } else if (attempt < 3) {
          return runTemporarySessionDeletion(sessionId, options, attempt + 1);
        }
      })
      .catch((error: unknown) => emitKodaXDiagnostic({
        source: "runtime.temporary-session",
        level: "error",
        message: `Temporary Session cleanup failed: ${sessionId}`,
        detail: normalizeError(error),
      }));
    pendingTemporaryCleanups.add(deletion);
    void deletion.finally(() => { pendingTemporaryCleanups.delete(deletion); });
    return deletion;
  };

  const drainTemporarySessionCleanups = async (timeoutMs = 5_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    // Give cancelled active temporary Runs a short bounded grace window to
    // unwind their executor and enqueue cleanup before sessionOperations closes.
    const unwindDeadline = Math.min(deadline, Date.now() + 500);
    while (hasUnwindingTemporaryRuns() && Date.now() < unwindDeadline) {
      const remaining = Math.max(1, unwindDeadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => {
        wake = resolve;
        temporaryExecutorSettledWaiters.add(resolve);
        timer = setTimeout(resolve, remaining);
      });
      try {
        await settled;
      } finally {
        temporaryExecutorSettledWaiters.delete(wake);
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    // Runtime is closing and client views will shut down immediately after;
    // loop so any in-flight deletion that re-armed into pendingObservedTemporarySessions
    // is also reclaimed with ignoreObserved before sessionOperations closes.
    while ((pendingTemporaryCleanups.size > 0 || pendingObservedTemporarySessions.size > 0) && Date.now() < deadline) {
      for (const sessionId of [...pendingObservedTemporarySessions]) {
        void runTemporarySessionDeletion(sessionId, { ignoreObserved: true });
      }
      if (pendingTemporaryCleanups.size === 0) break;
      const remaining = Math.max(1, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...pendingTemporaryCleanups]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  };

  const maybeDrainProductQueue = (record: RuntimeRunRecord): void => {
    const redirected = record.stop?.reason === RUNTIME_REDIRECT_STOP_REASON;
    const stopAllowsQueue = record.stop === undefined || redirected;
    const phaseContinuesQueue = record.phase === "completed"
      || (redirected && isTerminalRunPhase(record.phase));
    if (
      record.admittedSessionContext?.runtimeInfo?.temporary !== true
      && record.independentActorRef === undefined
      && stopAllowsQueue
      && owners.actors.executorPromiseSettled(record)
      && phaseContinuesQueue
      && !deps.isClosed()
    ) {
      void owners.productInputs.drainProductInputs(record.sessionId).catch((error: unknown) => emitKodaXDiagnostic({
        source: "runtime.input-queue", level: "error",
        message: `Queued input could not be submitted: ${record.sessionId}`, detail: normalizeError(error),
      }));
    }
  };

  const finishRun = (
    record: RuntimeRunRecord,
    result: RuntimeRunResult,
  ): RuntimeRunResult => {
    if (hasBlockingShellCleanups(record)) {
      record.unconfirmedResult = result;
      return result;
    }
    const temporary = record.independentActorRef === undefined
      && record.admittedSessionContext?.runtimeInfo?.temporary === true;
    if (temporary && !owners.actors.executorPromiseSettled(record)) return result;
    if (
      record.settlementFinished === true
      && record.unconfirmedResult === undefined
    ) {
      // The terminal-callback fallback may have settled this Run before the
      // executor Promise produced its authoritative fact; the late fact can
      // now confirm the queue drain that was correctly blocked back then.
      maybeDrainProductQueue(record);
      return result;
    }
    record.settlementFinished = true;
    delete record.unconfirmedResult;
    delete record.unconfirmedFailure;
    releaseAbortSignalSubscription(record);
    runSettlementCleanupStep(record, "permission cleanup", () => {
      deps.permissions.rejectForRun(record.runId, "runtime run ended");
    });
    runSettlementCleanupStep(record, "user-input cleanup", () => {
      deps.userInputs.rejectForRun(record.runId, "runtime run ended");
    });

    runSettlementCleanupStep(record, "queue-route cleanup", () => {
      releaseActiveQueueRoute(record);
    });
    runSettlementCleanupStep(record, "active-run cleanup", () => {
      releaseActiveRun(record);
    });
    resolveRunStart(record, result);
    if (temporary) {
      // Run settlement and temporary Session cleanup are decoupled: the Run
      // always settles with its committed terminal result, while deletion runs
      // asynchronously once unobserved and reports failures via diagnostics.
      if (deps.sessionViews.isObserved(record.sessionId)) {
        scheduleObservedTemporaryDeletion(record.sessionId);
      } else {
        void runTemporarySessionDeletion(record.sessionId);
      }
      notifyTemporaryExecutorSettled();
    }
    runSettlementCleanupStep(record, "terminal-record pruning", () => {
      pruneTerminalRuns(deps.runs);
    });
    runSettlementCleanupStep(record, "queued-Run admission", () => {
      if (record.independentActorRef === undefined) owners.queue.drainNext(record.sessionId);
    });
    if (!temporary) maybeDrainProductQueue(record);
    // After the user's queued input, which takes the Session first when it may continue.
    if (!temporary && record.independentActorRef === undefined && owners.actors.executorPromiseSettled(record)) {
      runSettlementCleanupStep(record, "child mail hand-off", () => owners.wakes.moveRootMailToWakes(record.sessionId));
      owners.wakes.wakeSessionSoon(record.sessionId);
      runSettlementCleanupStep(record, "next-step suggestion", () => maybeScheduleNextStepSuggestion(record));
    }
    return result;
  };

  const runSettlementCleanupStep = (
    record: RuntimeRunRecord,
    step: string,
    action: () => void,
  ): void => {
    try {
      action();
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.run-settlement",
        level: "error",
        message: `Runtime run ${record.runId} failed ${step}.`,
        detail: normalizeError(error),
      });
    }
  };

  const publishUnconfirmedRunUpdate = (record: RuntimeRunRecord): void => {
    let published = false;
    runSettlementCleanupStep(record, "unknown state publication", () => {
      if (owners.queue.publishRunUpdate(record)) {
        published = true;
        return;
      }
      deps.bus.emitCommitted("run.updated", statusFromRecord(record), {
        sessionId: record.sessionId,
        runId: record.runId,
        ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
      });
      published = true;
    });
    if (!published) {
      deps.bus.invalidateSessionObservations(
        record.sessionId,
        "Run settlement could not be persisted; discard local state and resync.",
      );
    }
  };

  const finishUnconfirmedRun = (
    record: RuntimeRunRecord,
    result: RuntimeRunResult,
  ): RuntimeRunResult => {
    if (hasBlockingShellCleanups(record)) {
      record.unconfirmedResult = result;
      return result;
    }
    if (record.settlementFinished === true && record.start === undefined) {
      // A terminal callback may have resolved the public Run result while the
      // executor Promise was still pending. Retain a later Promise payload as
      // the authoritative replay fact without resolving or publishing twice.
      if (result.phase === "unknown" && result.result !== undefined) {
        record.unconfirmedResult = result;
      }
      if (record.lifecycleError?.code === "run_settlement_not_persisted") {
        publishUnconfirmedRunUpdate(record);
      }
      return result;
    }
    record.settlementFinished = true;
    record.unconfirmedResult = result;
    // A Run already `unknown` (an unconfirmed Stop) still publishes a newly
    // lost terminal save; markRunTerminal() restores the phase it failed to save.
    if (
      result.phase === "unknown"
      && (record.phase !== "unknown" || record.lifecycleError?.code === "run_settlement_not_persisted")
    ) {
      record.phase = "unknown";
      record.stage = "unknown";
      record.stageChangedAt = new Date().toISOString();
      record.error = result.error?.message ?? "Actor settlement persistence is unknown.";
      publishUnconfirmedRunUpdate(record);
    }
    releaseAbortSignalSubscription(record);
    runSettlementCleanupStep(record, "unknown permission cleanup", () => {
      deps.permissions.rejectForRun(record.runId, "runtime run state is unknown");
    });
    runSettlementCleanupStep(record, "unknown user-input cleanup", () => {
      deps.userInputs.rejectForRun(record.runId, "runtime run state is unknown");
    });

    resolveRunStart(record, result);
    runSettlementCleanupStep(record, "unknown queue-route cleanup", () => {
      releaseActiveQueueRoute(record);
    });
    // Keep activeRunBySession fenced. No later Run may execute until the
    // uncertain Actor settlement is explicitly repaired or exported.
    return result;
  };

  const finishDurableRunAfterEventFailure = (
    record: RuntimeRunRecord,
    cause: Error,
    terminal: RuntimeTerminalFact,
  ): RuntimeRunResult => {
    emitKodaXDiagnostic({
      source: "runtime.run-settlement",
      level: "error",
      message: `Runtime run ${record.runId} retained its durable terminal status after event publication failed.`,
      detail: cause,
    });
    return finishRun(record, {
      runId: record.runId,
      sessionId: record.sessionId,
      phase: record.phase,
      ...(record.capturedExecutorResult !== undefined
        ? { result: record.capturedExecutorResult }
        : {}),
      ...(record.capturedExecutorFailure?.error !== undefined
        ? { error: record.capturedExecutorFailure.error }
        : {}),
      ...(record.failureDetail !== undefined
        ? { failureDetail: record.failureDetail }
        : {}),
      terminal,
      ...(record.stop !== undefined ? { stop: record.stop } : {}),
    });
  };

  const finishRunSettlementFailure = (
    record: RuntimeRunRecord,
    error: unknown,
  ): RuntimeRunResult => {
    const cause = normalizeError(error);
    if (record.terminalEmitted && record.terminal !== undefined) {
      return finishDurableRunAfterEventFailure(record, cause, record.terminal);
    }
    const rawSettlementError = Object.assign(
      new Error(`Run terminal settlement was not persisted: ${cause.message}`),
      {
        name: "RuntimeRunSettlementError",
        code: "run_settlement_not_persisted" as const,
        retryable: false as const,
      },
    );
    const failureDetail = captureRuntimeFailureDetail(
      rawSettlementError,
      record,
    );
    const settlementError = Object.assign(new Error(failureDetail.safeMessage), {
      name: "RuntimeRunSettlementError",
      code: "run_settlement_not_persisted" as const,
      retryable: false as const,
    });
    settlementError.stack = undefined;
    record.failureDetail = failureDetail;
    record.terminalEmitted = false;
    delete record.terminal;
    delete record.endedAt;
    record.lifecycleError = {
      code: "run_settlement_not_persisted",
      message: failureDetail.safeMessage,
      retryable: false,
    };
    emitKodaXDiagnostic({
      source: "runtime.run-settlement",
      level: "error",
      message: `Runtime run ${record.runId} entered an unknown settlement state.`,
      detail: settlementError,
    });
    return finishUnconfirmedRun(record, {
      runId: record.runId,
      sessionId: record.sessionId,
      phase: "unknown",
      error: settlementError,
      failureDetail,
      ...(record.stop !== undefined ? { stop: record.stop } : {}),
    });
  };
  return { finishRunSettlementFailure, finishUnconfirmedRun, finishRun, drainTemporarySessionCleanups };
}
