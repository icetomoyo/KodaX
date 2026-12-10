import { normalizeError } from './errors.js';
import type { RuntimeRunFailureFact, RuntimeRunRecord } from './internal-types.js';
import {
  RUNTIME_ACTOR_CANCELLATION_FINALIZATION_MS,
  RUNTIME_ACTOR_FINALIZATION_MS,
  RUNTIME_ACTOR_REPAIR_BUDGET_MS,
  RUNTIME_ACTOR_REPAIR_INITIAL_RETRY_MS,
  RUNTIME_ACTOR_REPAIR_MAX_RETRY_MS,
} from './limits.js';
import { captureRuntimeFailureDetail } from './run-failure.js';
import { createRuntimePublicError, terminalizeQueuedInterruptInputs } from './run-state.js';
import type { RuntimeRunResult } from './types.js';
import { type AgentControllerHealth, type AgentTreeSnapshot, emitKodaXDiagnostic } from '@kodax-ai/agent';
import { type KodaXResult } from '@kodax-ai/coding';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunTerminalResult } from './run-terminal-result.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunCancellation } from './run-cancellation.js';
import type { createRunQueue } from './run-queue.js';

interface ActorsDependencies {
  readonly terminal: ReturnType<typeof createRunTerminalResult>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly cancellation: ReturnType<typeof createRunCancellation>;
  readonly queue: ReturnType<typeof createRunQueue>;
}

export function createRunActorFinalization(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'isClosed' | 'permissions' | 'runs' | 'setActorSettlementFenceHandler'
  | 'userInputs' | 'waitForActorHealthChange'
>, owners: ActorsDependencies) {
  const { finishRun, finishRunSettlementFailure, finishUnconfirmedRun } = owners.settlement;
  const { productQueue } = owners.inputState;
  const { releaseAbortSignalSubscription } = owners.ownership;

  const activeManagedActorTurnIds = (
    record: RuntimeRunRecord,
  ): readonly string[] => {
    const actorSession = record.actorSession;
    const baseline = record.actorTurnBaseline;
    if (actorSession === undefined || baseline === undefined) return [];
    return actorSession.rootControl().list().actors.flatMap((actor) =>
      actor.path !== "/root"
        && actor.currentTurnId !== undefined
        && !baseline.has(actor.currentTurnId) && !actorSession.independentTurnIds().has(actor.currentTurnId)
        ? [actor.currentTurnId]
        : []
    );
  };

  /**
   * A Workflow Run and an Actor-turn Run own the child Agents they start. A
   * Session's other children are background work: the Run that spawned them
   * neither waits for them nor stops them, and their results arrive as wakes.
   */
  const runOwnsChildren = (record: RuntimeRunRecord): boolean =>
    record.workflowOwned === true || record.independentActorRef !== undefined;

  /** Active children the Run still has to settle before it ends. */
  const ownedActiveChildren = (record: RuntimeRunRecord, tree: AgentTreeSnapshot): number =>
    !runOwnsChildren(record) ? 0
      : record.stop !== undefined && record.actorTurnBaseline !== undefined
        ? activeManagedActorTurnIds(record).length
        : tree.activeNonRootTurns;

  const stopOwnedChildren = (record: RuntimeRunRecord, reason: string): Promise<{ readonly error?: Error }> =>
    runOwnsChildren(record) ? requestManagedActorCancellation(record, reason) : Promise.resolve({});

  const requestManagedActorCancellation = (
    record: RuntimeRunRecord,
    reason: string,
  ): Promise<{ readonly error?: Error }> => {
    const actorSession = record.actorSession;
    const baseline = record.actorTurnBaseline;
    if (
      actorSession === undefined
      || (baseline === undefined && record.independentActorRef === undefined)
    ) {
      return Promise.resolve({});
    }
    return chainActorCancellation(record, () => record.independentActorRef
      ? actorSession.health().state === 'unknown'
        ? actorSession.quiesce(reason)
        : actorSession.quiesceTurn(record.independentActorRef.turnId, reason)
      : actorSession.quiesce(reason, new Set([...baseline!, ...actorSession.independentTurnIds()])));
  };

  /**
   * Runs one cancellation of the Run's Actor descendants after the ones before
   * it. A save that misses its deadline is reported here; the Run's settlement
   * then repairs or fences the Actor tree.
   */
  const chainActorCancellation = (
    record: RuntimeRunRecord,
    cancel: () => Promise<void>,
  ): Promise<{ readonly error?: Error }> => {
    const previous = record.actorCancellation ?? Promise.resolve();
    const cancellation = previous
      .then(cancel)
      .then(() => ({}))
      .catch((error: unknown) => {
        const normalized = normalizeError(error);
        emitKodaXDiagnostic({
          source: "runtime.run.actor-cancellation",
          level: "error",
          message: `Failed to cooperatively cancel Actor descendants for Runtime run ${record.runId}.`,
          detail: normalized,
        });
        return { error: normalized };
      });
    record.actorCancellation = cancellation.then(() => undefined);
    return cancellation;
  };

  /**
   * Interrupts every child Agent at work under the Run in one save and keeps
   * the Run's own turn. Resolves with how many children were asked to stop.
   */
  const stopChildrenOfRun = async (record: RuntimeRunRecord): Promise<number> => {
    const actorSession = record.actorSession!;
    const { actors } = actorSession.rootControl().list();
    const children = actors.filter(actor => actor.path !== '/root' && actor.currentTurnId !== undefined);
    if (children.length === 0) return 0;
    const rootTurns = new Set(actors.flatMap(actor => actor.path === '/root' && actor.currentTurnId !== undefined
      ? [actor.currentTurnId] : []));
    await chainActorCancellation(record, () => actorSession.quiesce('The user stopped the background work.', rootTurns));
    return children.length;
  };

  const actorDurabilityFailureApplies = (
    record: RuntimeRunRecord,
  ): record is RuntimeRunRecord & { actorDurabilityFailure: RuntimeRunFailureFact } =>
    record.actorDurabilityFailure !== undefined
    && record.actorDurabilityPreservesExecutorFact !== true;
  const executorPromiseSettled = (record: RuntimeRunRecord): boolean =>
    record.capturedExecutorResult !== undefined
    || record.capturedExecutorFailure !== undefined
    || record.independentExecutorSettled === true;
  // Same-owner repair failed deterministically or ran out of budget. The Run
  // gets its final failure, but activeRunBySession stays fenced: no successor
  // may overlap the unconfirmed Actor tree until a background repair or restart
  // recovery confirms it. Effects admitted before the fence are not awaited;
  // effectOutcome is unknown.
  const finishUnrepairedActorRun = (
    record: RuntimeRunRecord,
    cause: Error,
  ): void => {
    const failure = record.actorDurabilityFailure;
    if (record.terminalEmitted || failure === undefined) return;
    if (record.workflowOwned) {
      // The running Workflow Promise still owns final history and cleanup; it
      // applies this outcome once it settles without a confirmed Actor tree.
      record.unrepairedActorCause = cause;
      return;
    }
    emitKodaXDiagnostic({
      source: "runtime.actor-settlement",
      level: "error",
      message: `Runtime run ${record.runId} ended without a durable Actor repair; its Session stays fenced until the Actor tree is confirmed.`,
      detail: cause,
    });
    let result: RuntimeRunResult;
    try { result = owners.terminal.applyRunFailureFact(record, failure); }
    catch (error: unknown) {
      finishRunSettlementFailure(record, error);
      return;
    }
    finishUnconfirmedRun(record, result);
  };

  // Same-owner repair cannot succeed, so reclaim the Actor tree the way
  // restart recovery does: a fresh controller reads the durable snapshot and
  // interrupts unfinished turns. It waits until every effect admitted before
  // the fence has settled, so no old tool call overlaps the reclaimed tree.
  // A Workflow Run waits until its Promise releases the Run.
  const rebuildActorController = async (
    record: RuntimeRunRecord,
  ): Promise<{ readonly error?: Error }> => {
    const stale = record.actorSession;
    if (stale === undefined || record.workflowOwned || (record.activeEffectCount ?? 0) > 0) return {};
    try {
      const rebuilt = await deps.actorRegistry.rebuild(record.sessionId, stale);
      if (rebuilt === undefined) return {};
      // Runs queued behind the fence were bound to the old controller when
      // accepted; they execute on whichever controller their record holds.
      for (const run of deps.runs.values()) {
        if (run.sessionId === record.sessionId && run.actorSession === stale) {
          Object.assign(run, { actorSession: rebuilt });
        }
      }
      return {};
    } catch (error: unknown) {
      return { error: normalizeError(error) };
    }
  };

  const recoverActorDurability = async (
    record: RuntimeRunRecord,
    reason: string,
  ): Promise<void> => {
    const deadline = Date.now() + RUNTIME_ACTOR_REPAIR_BUDGET_MS;
    let retryMs = RUNTIME_ACTOR_REPAIR_INITIAL_RETRY_MS;
    // Once the Run has its final failure, repair keeps retrying in the
    // background so a recovered store lifts the Session fence in-process.
    let runFinished = false;
    // After a deterministic repair error the old controller is abandoned and
    // each attempt rebuilds the Actor tree instead.
    let reclaim = false;
    let reclaimFailureReported = false;
    for (;;) {
      // A repair whose store read or save never settles must not hold the
      // final outcome past the budget.
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const reclaiming = reclaim;
      const repair = reclaiming
        ? rebuildActorController(record)
        : requestManagedActorCancellation(record, reason);
      const attempt = runFinished ? await repair : await Promise.race([
        repair,
        new Promise<{ readonly error: Error }>((resolve) => {
          budgetTimer = setTimeout(() => resolve({
            error: new Error("Actor settlement repair did not finish within its budget."),
          }), Math.max(0, deadline - Date.now()));
          budgetTimer.unref?.();
        }),
      ]);
      clearTimeout(budgetTimer);
      if (
        deps.isClosed()
        || (record.terminalEmitted && !runFinished)
        || record.actorDurabilityFailure === undefined
        || record.actorSession?.health().state === "healthy"
      ) return;
      // A live foreign owner can block reclaim for a long time; report it
      // once rather than on every retry.
      if (reclaiming && attempt.error !== undefined && !reclaimFailureReported) {
        reclaimFailureReported = true;
        emitKodaXDiagnostic({
          source: "runtime.actor-settlement",
          level: "warn",
          message: `The Actor tree of Session ${record.sessionId} could not be reclaimed yet; retrying in the background.`,
          detail: attempt.error,
        });
      }
      // Retrying same-owner repair cannot change a deterministic error.
      if (
        attempt.error?.name === "AgentOwnerConflictError"
        || attempt.error?.name === "AgentSettlementPersistenceError"
      ) {
        if (!runFinished) finishUnrepairedActorRun(record, attempt.error);
        runFinished = true;
        reclaim = true;
      }
      if (!runFinished && Date.now() >= deadline) {
        finishUnrepairedActorRun(
          record,
          attempt.error ?? new Error("Actor settlement repair did not finish within its budget."),
        );
        runFinished = true;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          resolve,
          runFinished ? retryMs : Math.min(retryMs, deadline - Date.now()),
        );
        timer.unref?.();
      });
      // close() may have settled during the backoff; a closed Runtime starts no
      // new Session I/O, and restart recovery owns the still-fenced Actor tree.
      if (deps.isClosed()) return;
      retryMs = Math.min(retryMs * 2, RUNTIME_ACTOR_REPAIR_MAX_RETRY_MS);
    }
  };

  deps.setActorSettlementFenceHandler((
    record: RuntimeRunRecord,
    health: AgentControllerHealth,
  ): void => {
    if (
      record.phase === "queued"
      || record.actorDurabilityFailure !== undefined
      || record.terminalEmitted
    ) return;
    const message = health.message
      ?? "Actor settlement persistence is unknown; Runtime stopped the owning Run.";
    const rawError = Object.assign(new Error(message), {
      name: "AgentSettlementPersistenceError",
      code: "actor_settlement_not_persisted" as const,
    });
    const failureDetail = captureRuntimeFailureDetail(rawError, record);
    const error = new Error(failureDetail.safeMessage);
    error.name = rawError.name;
    error.stack = undefined;
    record.actorDurabilityFailure = {
      phase: "failed",
      error,
      failureDetail,
      terminal: {
        code: "actor_settlement_not_persisted",
        effectOutcome: "unknown",
        message: failureDetail.safeMessage,
        failureKind: failureDetail.failureKind,
      },
    };
    record.actorDurabilityPreservesExecutorFact = executorPromiseSettled(record);
    record.interruptInputOpen = false;
    terminalizeQueuedInterruptInputs(record, (inputId) =>
      productQueue.markDropped(record.sessionId, inputId),
    );
    releaseAbortSignalSubscription(record);
    record.abortController?.abort(error);
    deps.permissions.rejectForRun(record.runId, message);
    deps.userInputs.rejectForRun(record.runId, message);
    const recovery = recoverActorDurability(record, message);
    record.actorDurabilityRecovery = recovery;
    void recovery.then(() => {
      if (record.actorDurabilityRecovery === recovery) {
        record.actorDurabilityRecovery = undefined;
      }
      if (record.actorSession?.health().state !== "healthy") return;
      try {
        // The budget already gave this Run its failed outcome; a later repair
        // lifts the Session fence and settles it like any failed Run.
        if (record.terminalEmitted && record.unconfirmedResult !== undefined) {
          if (!deps.isClosed()) finishRun(record, record.unconfirmedResult);
        } else owners.cancellation.finishRecoveredUnconfirmedRun(record);
      } catch (error: unknown) { finishRunSettlementFailure(record, error); }
    });
  });

  const awaitActorFinalization = async (
    record: RuntimeRunRecord,
  ): Promise<AgentControllerHealth> => {
    // A synchronous SDK launch failure can queue an Actor settlement before
    // throwing. Let already-queued settlement reactions publish their health,
    // then confirm the health again without an interleaving JS turn before a
    // terminal status is allowed to persist.
    const cancellationController =
      record.actorFinalizationAbortController ??= new AbortController();
    const finalizationTimedOut = (): AgentControllerHealth => ({
      state: "unknown",
      code: "actor_settlement_not_persisted",
      message:
        "Actor finalization could not be confirmed within the bounded grace period.",
    });
    const finalizationAbort = new AbortController();
    let finalizationTimer: ReturnType<typeof setTimeout> | undefined;
    let finalizationDeadline = Number.POSITIVE_INFINITY;
    let resolveFinalizationTimeout:
      ((health: AgentControllerHealth) => void) | undefined;
    const finalizationTimeout = new Promise<AgentControllerHealth>((resolve) => {
      resolveFinalizationTimeout = resolve;
    });
    const scheduleFinalizationTimer = (delayMs: number): void => {
      const deadline = Date.now() + delayMs;
      if (deadline >= finalizationDeadline) return;
      if (finalizationTimer !== undefined) clearTimeout(finalizationTimer);
      finalizationDeadline = deadline;
      finalizationTimer = setTimeout(() => {
        finalizationAbort.abort(new Error("Actor finalization grace expired"));
        resolveFinalizationTimeout?.(finalizationTimedOut());
      }, delayMs);
      finalizationTimer.unref?.();
    };
    const startCancellationTimer = (): void => {
      scheduleFinalizationTimer(RUNTIME_ACTOR_CANCELLATION_FINALIZATION_MS);
    };
    scheduleFinalizationTimer(RUNTIME_ACTOR_FINALIZATION_MS);
    cancellationController.signal.addEventListener(
      "abort",
      startCancellationTimer,
      { once: true },
    );
    if (
      cancellationController.signal.aborted
      || record.stop !== undefined
      || deps.isClosed()
      || record.abortController?.signal.aborted === true
      || record.start?.options.abortSignal?.aborted === true
    ) {
      startCancellationTimer();
    }

    const finalize = async (): Promise<AgentControllerHealth> => {
      for (;;) {
        if (finalizationAbort.signal.aborted) return finalizationTimedOut();
        const actorSession = record.actorSession;
        if (actorSession === undefined) return { state: "healthy" };
        if (record.stop !== undefined && record.actorTurnBaseline !== undefined) {
          await stopOwnedChildren(record, record.stop.reason);
          if (finalizationAbort.signal.aborted) return finalizationTimedOut();
        }
        const observed = actorSession.health();
        if (observed.state === "recovering") {
          const healthChange = deps.waitForActorHealthChange(record.sessionId);
          let resolveAbort: (() => void) | undefined;
          const abortWait = new Promise<void>((resolve) => {
            resolveAbort = resolve;
          });
          const handleFinalizationAbort = (): void => resolveAbort?.();
          finalizationAbort.signal.addEventListener(
            "abort",
            handleFinalizationAbort,
            { once: true },
          );
          try {
            await Promise.race([
              healthChange.promise,
              abortWait,
            ]);
          } finally {
            finalizationAbort.signal.removeEventListener(
              "abort",
              handleFinalizationAbort,
            );
            resolveAbort = undefined;
            healthChange.close();
          }
          continue;
        }
        if (
          observed.state === "unknown"
          && record.actorDurabilityRecovery !== undefined
        ) {
          await record.actorDurabilityRecovery;
          continue;
        }
        if (observed.state === "unknown") return observed;
        const root = actorSession.rootControl();
        const tree = root.list();
        const activeSubtaskCount = ownedActiveChildren(record, tree);
        if (activeSubtaskCount > 0) {
          if (record.stop?.state !== "unknown") {
            const phaseChanged = record.phase !== "waiting_agent";
            const countChanged =
              record.activeSubtaskCount !== activeSubtaskCount;
            if (phaseChanged) {
              record.phase = "waiting_agent";
              record.stage = "waiting_agent";
              record.stageChangedAt = new Date().toISOString();
            }
            record.activeSubtaskCount = activeSubtaskCount;
            if (phaseChanged || countChanged) owners.queue.publishRunUpdate(record);
          }
          const cursor = root.eventSnapshot().at(-1)?.sequence ?? 0;
          if (ownedActiveChildren(record, root.list()) === 0) continue;
          const healthChange = deps.waitForActorHealthChange(record.sessionId);
          let resolveCancellation: (() => void) | undefined;
          const cancellationRequested = new Promise<void>((resolve) => {
            resolveCancellation = resolve;
          });
          const handleCancellation = (): void => resolveCancellation?.();
          if (cancellationController.signal.aborted) {
            handleCancellation();
          } else {
            cancellationController.signal.addEventListener(
              "abort",
              handleCancellation,
              { once: true },
            );
          }
          try {
            await Promise.race([
              root.wait(cursor, undefined, finalizationAbort.signal),
              healthChange.promise,
              cancellationRequested,
            ]);
          } finally {
            cancellationController.signal.removeEventListener(
              "abort",
              handleCancellation,
            );
            resolveCancellation = undefined;
            healthChange.close();
          }
          continue;
        }
        const admissionRevision = tree.admissionRevision;
        await Promise.resolve();
        const confirmed = actorSession.health();
        if (confirmed.state === "recovering") continue;
        const confirmedTree = root.list();
        const confirmedActiveSubtaskCount = ownedActiveChildren(record, confirmedTree);
        if (confirmedActiveSubtaskCount > 0) continue;
        if (
          admissionRevision !== undefined
          && confirmedTree.admissionRevision !== admissionRevision
        ) continue;
        if (record.workflowOwned) {
          try { await actorSession.waitForWorkflowExecutors(record.runId, finalizationAbort.signal); }
          catch (error: unknown) {
            if (finalizationAbort.signal.aborted) return finalizationTimedOut();
            throw error;
          }
          if (root.list().admissionRevision !== confirmedTree.admissionRevision) continue;
          return actorSession.health();
        }
        return confirmed;
      }
    };

    try {
      return await Promise.race([finalize(), finalizationTimeout]);
    } finally {
      cancellationController.signal.removeEventListener(
        "abort",
        startCancellationTimer,
      );
      if (finalizationTimer !== undefined) clearTimeout(finalizationTimer);
      finalizationAbort.abort();
    }
  };

  const unknownActorSettlementResult = (
    record: RuntimeRunRecord,
    result?: KodaXResult,
  ): RuntimeRunResult => ({
    runId: record.runId,
    sessionId: record.sessionId,
    phase: "unknown",
    ...(result !== undefined ? { result } : {}),
    error: createRuntimePublicError(
      record.lifecycleError?.message
      ?? record.error
      ?? "Actor settlement persistence is unknown.",
    ),
    ...(record.failureDetail !== undefined
      ? { failureDetail: record.failureDetail }
      : {}),
    ...(record.stop !== undefined ? { stop: record.stop } : {}),
  });
  return {
    executorPromiseSettled,
    actorDurabilityFailureApplies,
    ownedActiveChildren,
    stopOwnedChildren,
    awaitActorFinalization,
    unknownActorSettlementResult,
    finishUnrepairedActorRun,
    requestManagedActorCancellation,
    stopChildrenOfRun,
  };
}
