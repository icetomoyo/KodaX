import type { RuntimeRunRecord } from './internal-types.js';
import {
  runtimeCancellationFailureDetail,
  runtimeRunAnswer,
  type RuntimeCancellationSource,
} from './run-failure.js';
import {
  createRuntimePublicError,
  hasBlockingShellCleanups,
  markRunTerminal,
  removeQueuedRun,
  resultFromStatus,
  statusFromRecord,
  terminalizeQueuedInterruptInputs,
} from './run-state.js';
import type { RuntimeRunResult } from './types.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunTerminalResult } from './run-terminal-result.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunSettlement } from './run-settlement.js';

interface CancellationDependencies {
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly terminal: ReturnType<typeof createRunTerminalResult>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
}

export function createRunCancellation(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'isClosed' | 'permissions' | 'persistence' | 'userInputs'
>, owners: CancellationDependencies) {
  const { actorDurabilityFailureApplies, executorPromiseSettled, stopOwnedChildren } = owners.actors;
  const { applyRunFailureFact, canApplyExecutorTerminalSignal, terminalFromExecutorResult } = owners.terminal;
  const { productQueue, queueBySession } = owners.inputState;
  const {
    releaseAbortSignalSubscription,
    releaseActiveQueueRoute,
    releaseActiveRun,
    resolveRunStart,
  } = owners.ownership;
  const { finishRun, finishRunSettlementFailure } = owners.settlement;

  const cancelRun = (
    record: RuntimeRunRecord,
    reason: string,
    drain: boolean,
    source: RuntimeCancellationSource = "user",
  ): RuntimeRunResult => {
    if (record.generationSuspended) return resultFromStatus(statusFromRecord(record));
    if (
      actorDurabilityFailureApplies(record)
      && executorPromiseSettled(record)
      && canApplyExecutorTerminalSignal(record)
    ) {
      return applyRunFailureFact(record, record.actorDurabilityFailure);
    }
    const wasQueued = record.phase === "queued";
    if (wasQueued) {
      removeQueuedRun(queueBySession, record);
    }
    delete record.actorHealthBaseState;
    const requestedAt = new Date().toISOString();
    const cancellationDetail = runtimeCancellationFailureDetail(source);
    record.failureDetail = cancellationDetail;
    record.stop ??= {
      requestedAt,
      state: wasQueued ? "confirmed" : "unknown",
      outcome: wasQueued ? "cancelled" : "unknown",
      reason,
      ...(wasQueued ? { resolvedAt: requestedAt } : {}),
    };
    releaseAbortSignalSubscription(record);
    record.providerCredentialScope?.close(reason);
    delete record.pauseSuspension;
    delete record.pendingHandoffRequest;
    delete record.pendingSuspensionMessages;
    const abortError = new DOMException(reason, "AbortError");
    if (!record.independentActorRef) record.abortController?.abort(abortError);
    record.resumeContextCapacity?.();
    const actorCancellation = stopOwnedChildren(record, reason);
    if (record.independentActorRef) void actorCancellation.then(() => record.abortController?.abort(abortError));
    record.actorFinalizationAbortController?.abort(abortError);
    deps.permissions.rejectForRun(record.runId, reason);
    record.trustedTextApprovals?.clear();
    deps.userInputs.rejectForRun(record.runId, reason);
    if (!wasQueued) {
      record.interruptInputOpen = false;
      terminalizeQueuedInterruptInputs(record, (inputId) =>
      productQueue.markDropped(record.sessionId, inputId),
    );
      record.phase = "unknown";
      record.stage = "unknown";
      record.stageChangedAt = requestedAt;
      record.error = "stop_outcome_unconfirmed";
      if (record.lifecycleError?.retryable !== false) {
        delete record.lifecycleError;
      }
      owners.queue.publishRunUpdate(record);
      const result: RuntimeRunResult = {
        runId: record.runId,
        sessionId: record.sessionId,
        phase: record.phase,
        failureDetail: cancellationDetail,
        ...(record.stop !== undefined ? { stop: record.stop } : {}),
      };
      const retainDurabilityFence =
        actorDurabilityFailureApplies(record)
        && !executorPromiseSettled(record);
      if (!drain && !retainDurabilityFence && !hasBlockingShellCleanups(record) && !record.workflowOwned) {
        resolveRunStart(record, result);
        releaseActiveQueueRoute(record);
        releaseActiveRun(record);
      }
      return result;
    }
    markRunTerminal(deps.bus, deps.persistence, record, "cancelled", {
      code: "cancelled",
      effectOutcome: "none",
      message: source === "runtime" && reason ? reason : cancellationDetail.safeMessage,
      failureKind: cancellationDetail.failureKind,
    });
    const result: RuntimeRunResult = {
      runId: record.runId,
      sessionId: record.sessionId,
      phase: record.phase,
      failureDetail: cancellationDetail,
      ...(record.stop !== undefined ? { stop: record.stop } : {}),
    };
    resolveRunStart(record, result);
    releaseActiveQueueRoute(record);
    releaseActiveRun(record);
    if (drain && !deps.isClosed()) {
      owners.queue.drainNext(record.sessionId);
    }
    return result;
  };

  const finishRecoveredUnconfirmedRun = (
    record: RuntimeRunRecord,
  ): void => {
    const unconfirmed = record.unconfirmedResult;
    if (
      record.terminalEmitted
      || !canApplyExecutorTerminalSignal(record)
    ) return;
    if (actorDurabilityFailureApplies(record)) {
      if ((record.activeEffectCount ?? 0) > 0) {
        record.finishAfterEffectDrain = () => finishRecoveredUnconfirmedRun(record);
        return;
      }
      record.finishAfterEffectDrain = undefined;
      // Same-owner repair durably closes the Actor tree. Runtime's abort and
      // post-fence admission suppression closes the root after every effect
      // admitted before the fence has settled. The provider Promise itself
      // may remain pending forever without overlapping the successor.
      finishRun(
        record,
        applyRunFailureFact(record, record.actorDurabilityFailure),
      );
      return;
    }
    const value = record.capturedExecutorResult ?? unconfirmed?.result;
    if (value !== undefined) {
      const phase = value.interrupted
        ? "interrupted"
        : value.success
          ? "completed"
          : "failed";
      const terminal = { ...terminalFromExecutorResult(record, value, phase), answer: runtimeRunAnswer(value) };
      try {
        markRunTerminal(
          deps.bus,
          deps.persistence,
          record,
          phase,
          terminal,
        );
      } catch (error: unknown) {
        finishRunSettlementFailure(record, error);
        return;
      }
      finishRun(record, {
        runId: record.runId,
        sessionId: record.sessionId,
        phase: record.phase,
        result: value,
        ...(record.error !== undefined
          ? { error: createRuntimePublicError(record.error) }
          : {}),
        ...(record.failureDetail !== undefined
          ? { failureDetail: record.failureDetail }
          : {}),
        ...(record.terminal !== undefined ? { terminal: record.terminal } : {}),
        ...(record.stop !== undefined ? { stop: record.stop } : {}),
      });
      return;
    }
    const failure = record.capturedExecutorFailure ?? record.unconfirmedFailure;
    if (failure !== undefined) {
      finishRun(record, applyRunFailureFact(record, failure));
      return;
    }
  };
  return { finishRecoveredUnconfirmedRun, cancelRun };
}
