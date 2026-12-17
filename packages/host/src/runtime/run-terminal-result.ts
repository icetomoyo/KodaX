import { normalizeError } from './errors.js';
import type { RuntimeRunFailureFact, RuntimeRunRecord } from './internal-types.js';
import { RUNTIME_TOKEN_LIMIT_STOP_REASON } from './limits.js';
import { captureRuntimeFailureDetail, classifyRuntimeRunFailure, runtimeCancellationFailureDetail } from './run-failure.js';
import { hasBlockingShellCleanups, markRunTerminal, resultFromStatus, statusFromRecord } from './run-state.js';
import type { RuntimeRunPhase, RuntimeRunResult, RuntimeTerminalFact } from './types.js';
import { isRecord } from './validation.js';
import { createSessionLineage, emitKodaXDiagnostic, extractAssistantTextFromMessage } from '@kodax-ai/agent';
import { completeWorkflowRunCleanup, getDefaultWorkflowRunManager, type KodaXMessage, type KodaXResult } from '@kodax-ai/coding';
import * as fs from 'node:fs';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';

interface TerminalDependencies {
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly actors: ReturnType<typeof createRunActorFinalization>;
}

export function createRunTerminalResult(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'defaultConfigHome' | 'persistence' | 'scheduleManagedTaskMaintenance' | 'sessionAdmission'
  | 'sessionManager' | 'sessionOperations' | 'sessionViews'
>, owners: TerminalDependencies) {
  const { releaseAbortSignalSubscription, releaseActiveQueueRoute, releaseActiveRun } = owners.ownership;
  const { finishRun, finishUnconfirmedRun } = owners.settlement;
  const { actorDurabilityFailureApplies, ownedActiveChildren } = owners.actors;

  // A Workflow Promise that settles behind the settlement fence gives up the
  // Run. It wrote no final history and scheduled no cleanup, because
  // resources-stopped cleanup is unsafe while the Actor tree is unconfirmed;
  // restart recovery keeps the run directory. Actor repair, or its give-up,
  // then finishes the Run like any other fenced Run.
  const releaseFencedWorkflow = (record: RuntimeRunRecord): void => {
    if (record.actorDurabilityFailure !== undefined) record.workflowOwned = false;
  };

  const finishAccordingToTerminalFact = (
    record: RuntimeRunRecord,
    result: RuntimeRunResult,
  ): RuntimeRunResult => {
    if (record.generationSuspended) {
      releaseAbortSignalSubscription(record);
      releaseActiveQueueRoute(record);
      releaseActiveRun(record);
      record.providerCredentialScope?.close('Host suspended at a generation checkpoint');
      delete record.providerCredential;
      const suspended = resultFromStatus(statusFromRecord(record));
      record.start?.resolve(suspended);
      return suspended;
    }
    return record.terminalEmitted
      ? finishRun(record, result)
      : finishUnconfirmedRun(record, result);
  };

  const mergeForkSkillResult = async (record: RuntimeRunRecord, value: KodaXResult): Promise<KodaXResult> => {
    if (record.start?.options.context?.skillInvocation?.context !== 'fork'
      && record.start?.options.context?.commandInvocation?.context !== 'fork') return value;
    return deps.sessionOperations.run(record.sessionId, async () => {
      const session = await deps.sessionAdmission.loadExecutable(record.sessionId);
      const lastMessage = value.messages.at(-1);
      const text = lastMessage?.role === 'assistant' ? extractAssistantTextFromMessage(lastMessage) : '';
      const messages: KodaXMessage[] = text.trim()
        ? [...session.messages, { role: 'assistant', content: text, timestamp: new Date().toISOString() }]
        : session.messages;
      if (messages !== session.messages) {
        await deps.sessionManager.storage.save(record.sessionId, {
          ...session, messages, lineage: createSessionLineage(messages, session.lineage),
        });
      }
      const { contextTokenSnapshot: _forkContextTokenSnapshot, ...parentResult } = value;
      return { ...parentResult, messages };
    });
  };

  const persistWorkflowFinal = async (record: RuntimeRunRecord, text: string): Promise<void> => {
    if (!record.workflowOwned) return;
    const snapshot = getDefaultWorkflowRunManager().get(record.runId);
    await deps.sessionOperations.run(record.sessionId, async () => {
      await deps.sessionViews.flush(record.sessionId);
      const session = await deps.sessionAdmission.loadExecutable(record.sessionId);
      const outputId = `workflow:${record.runId}:result`;
      if (session.messages.some(message => message.outputId === outputId)) return;
      const manifestPath = snapshot?.runDir ? path.join(snapshot.runDir, 'run.json') : undefined;
      const manifest: unknown = manifestPath && fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : undefined;
      let resultPath: string | undefined;
      if (snapshot?.runDir && isRecord(manifest) && manifest.resultPath === 'result.json') {
        resultPath = path.join(snapshot.runDir, 'result.json');
        const original: unknown = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        if (!isRecord(original) || original.version !== 1 || (!('value' in original) && original.kind !== 'undefined')) {
          throw new Error('Workflow final result is not durably readable.');
        }
      }
      const content = text || (record.abortController?.signal.aborted ? 'Workflow stopped.' : 'Workflow finished.');
      const artifactRefs = [...(resultPath ? [resultPath] : []), ...(manifestPath && manifest ? [manifestPath] : [])];
      const messages: KodaXMessage[] = [...session.messages, { role: 'assistant', outputId,
        content, timestamp: new Date().toISOString(), _taskResult: {
          type: 'task_result', source: 'workflow', taskId: record.runId, runId: record.runId,
          status: record.abortController?.signal.aborted ? 'cancelled' : snapshot?.status === 'completed' ? 'completed' : 'failed',
          summary: content, artifactRefs,
        } }];
      await deps.sessionManager.storage.save(record.sessionId, {
        ...session, messages, lineage: createSessionLineage(messages, session.lineage),
      });
      deps.sessionViews.changed(record.sessionId, true);
    });
  };

  const scheduleWorkflowCleanup = (record: RuntimeRunRecord): void => {
    if (record.workflowOwned && !hasBlockingShellCleanups(record)
      && (record.shellCleanups?.size ?? 0) === 0 && record.shellEffectDrain === undefined
      && (record.activeEffectCount ?? 0) === 0) {
      const snapshot = getDefaultWorkflowRunManager().get(record.runId);
      if (snapshot?.runDir) {
        const cleanup = completeWorkflowRunCleanup({ runId: record.runId, runDir: snapshot.runDir,
          ownerSessionId: record.sessionId, ownerRunId: record.runId,
          gitRoot: record.admittedSessionContext?.gitRoot ?? record.start?.options.context?.executionCwd ?? process.cwd(),
          resourcesStopped: true, configHome: deps.defaultConfigHome });
        deps.scheduleManagedTaskMaintenance(async () => {
          for (const message of (await cleanup).warnings) emitKodaXDiagnostic({ source: 'workflow.cleanup', level: 'warn', message });
        });
      }
    }
  };

  const captureRunFailureFact = (
    record: RuntimeRunRecord,
    error: unknown,
  ): RuntimeRunFailureFact => {
    if (actorDurabilityFailureApplies(record)) {
      return record.actorDurabilityFailure;
    }
    const stop = record.stop;
    const trustedExecutorAbort =
      stop !== undefined
      && record.abortController?.signal.aborted === true
      && error instanceof Error
      && error.name === "AbortError";
    if (trustedExecutorAbort) {
      const failureDetail = record.failureDetail ?? runtimeCancellationFailureDetail();
      return {
        phase: "interrupted",
        failureDetail,
        terminal: {
          code: "interrupted",
          effectOutcome: "unknown",
          message: stop.reason,
          failureKind: failureDetail.failureKind,
        },
      };
    }
    const failureDetail = captureRuntimeFailureDetail(error, record);
    const failure = classifyRuntimeRunFailure(error);
    const capturedError = new Error(failureDetail.safeMessage);
    // FEATURE_296 (ADR-067): a local capacity failure keeps its own identity
    // under a run-scoped credential; only provider-derived failures carry the
    // credential-safe provider name.
    capturedError.name = record.hadProviderCredential
      && failureDetail.failureKind !== "context_capacity"
      ? "KodaXProviderRunError"
      : normalizeError(error).name;
    capturedError.stack = undefined;
    return {
      phase: failure.phase,
      error: capturedError,
      failureDetail,
      terminal: {
        ...failure.terminal,
        failureKind: failureDetail.failureKind,
      },
    };
  };

  const applyRunFailureFact = (
    record: RuntimeRunRecord,
    failure: RuntimeRunFailureFact,
  ): RuntimeRunResult => {
    if (record.generationSuspended) return resultFromStatus(statusFromRecord(record));
    const phase = record.terminalEmitted ? record.phase : failure.phase;
    if (!record.terminalEmitted) {
      record.failureDetail = failure.failureDetail;
      if (failure.error === undefined) {
        delete record.error;
      } else {
        record.error = failure.error.message;
      }
    }
    markRunTerminal(
      deps.bus,
      deps.persistence,
      record,
      phase,
      failure.terminal,
    );
    if (
      record.phase !== failure.phase
      || record.failureDetail !== failure.failureDetail
    ) {
      return resultFromStatus(statusFromRecord(record));
    }
    return {
      runId: record.runId,
      sessionId: record.sessionId,
      phase: record.phase,
      ...(failure.error !== undefined ? { error: failure.error } : {}),
      ...(record.failureDetail !== undefined
        ? { failureDetail: record.failureDetail }
        : {}),
      ...(record.terminal !== undefined
        ? { terminal: record.terminal }
        : {}),
      ...(record.stop !== undefined ? { stop: record.stop } : {}),
    };
  };

  const failedRunResult = (
    record: RuntimeRunRecord,
    error: unknown,
  ): RuntimeRunResult =>
    applyRunFailureFact(record, captureRunFailureFact(record, error));

  const canApplyExecutorTerminalSignal = (
    record: RuntimeRunRecord,
  ): boolean => {
    // The Workflow managed Promise owns physical fences, final history and
    // cleanup eligibility. Actor interruption alone must not win that race.
    if (record.workflowOwned) return false;
    if (hasBlockingShellCleanups(record)) return false;
    const actorSession = record.actorSession;
    return (
      actorSession === undefined
      || (
        actorSession.health().state === "healthy"
        && ownedActiveChildren(record, actorSession.rootControl().list()) === 0
      )
    );
  };

  const terminalFromExecutorResult = (
    record: RuntimeRunRecord,
    value: KodaXResult,
    phase: RuntimeRunPhase,
  ): Omit<RuntimeTerminalFact, "revision" | "kind"> | undefined => {
    if (phase === "interrupted" && record.stop !== undefined) {
      const detail = record.failureDetail ?? runtimeCancellationFailureDetail();
      record.failureDetail = detail;
      return {
        code: "interrupted",
        effectOutcome: "unknown",
        message: detail.safeMessage,
        failureKind: detail.failureKind,
      };
    }
    if (!value.success && !value.interrupted && value.signal === "BLOCKED" && value.signalReason === "stall_circuit_breaker") {
      return {
        code: "stall_circuit_breaker",
        effectOutcome: "known",
        message: value.signalReason,
      };
    }
    if (phase === "completed" && value.wrappedUpByCircuitBreaker === true) {
      return {
        code: "stall_wrapped_up",
        effectOutcome: "known",
      };
    }
    if (value.tokenLimitReached === true) {
      return {
        code: "token_limit",
        effectOutcome: "known",
        message: RUNTIME_TOKEN_LIMIT_STOP_REASON,
      };
    }
    if (value.outputLimitReached) {
      return { code: "output_limit", effectOutcome: "known" };
    }
    if (phase === "completed" && value.wrappedUpAtIterationLimit === true) {
      return {
        code: "iteration_limit_wrapped_up",
        effectOutcome: "known",
      };
    }
    if (!value.success && !value.interrupted && value.signal === "BLOCKED") {
      return {
        code: "blocked",
        effectOutcome: "known",
        ...(value.signalReason !== undefined ? { message: value.signalReason } : {}),
      };
    }
    if (!value.success && !value.interrupted && value.failure !== undefined) {
      const detail = captureRuntimeFailureDetail(value.failure, record);
      record.failureDetail = detail;
      record.error = detail.safeMessage;
      return {
        code: "run_failed",
        effectOutcome: "known",
        message: detail.safeMessage,
        failureKind: detail.failureKind,
      };
    }
    return undefined;
  };
  return {
    applyRunFailureFact,
    canApplyExecutorTerminalSignal,
    terminalFromExecutorResult,
    mergeForkSkillResult,
    releaseFencedWorkflow,
    persistWorkflowFinal,
    scheduleWorkflowCleanup,
    captureRunFailureFact,
    finishAccordingToTerminalFact,
  };
}
