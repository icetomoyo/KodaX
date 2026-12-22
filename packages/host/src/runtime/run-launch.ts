import { assertExecutionWorkMode } from '../execution-profile.js';
import { productExecutionRunKey, resolveQueuedExecution } from '../product-execution-authorization.js';
import { sameRequester } from '../requester-identity.js';
import { runtimeVisualDeliveryRecords } from '../runtime-visual-input.js';
import { parseSessionPolicy } from '../session-policy.js';
import { sideCanDeliver, sideMessage } from '../side-chat.js';
import { persistGenerationRecovery } from './actor-generation.js';
import { createRuntimeConflictError } from './errors.js';
import { wrapKodaXEvents } from './event-wrapper.js';
import type { RuntimeRunRecord } from './internal-types.js';
import { runtimeRunAnswer } from './run-failure.js';
import { buildRunOptions } from './run-options.js';
import {
  applyAuthoritativeRunStatus,
  createRuntimePublicError,
  isActiveRunPhase,
  isManagedRunShellReference,
  markRunTerminal,
  resultFromStatus,
  statusFromRecord,
} from './run-state.js';
import { fullSideLineage } from './session-admission.js';
import { assertSessionSettingsAllowed, canonicalizeRuntimeSessionSettingsPatch } from './session-settings.js';
import type { RuntimeRunResult } from './types.js';
import { executeRuntimeWorkflow } from './workflow-service.js';
import { cleanupManagedRunChildProcess, runWithMcpCallContext } from '@kodax-ai/agent';
import {
  createAutoModeDenialTracker,
  createSessionControl,
  getDefaultWorkflowRunManager,
  type KodaXInterruptedRunEvidence,
  type KodaXResult,
  type KodaXSessionData,
  resolveSkillModelOverride,
  resolveWorkMode,
  runManagedTask,
  runToolInvocation,
  shellExecutionContractFingerprint,
  withExtensionRuntimeContext,
} from '@kodax-ai/coding';
import {
  runWithProviderCredential,
  runWithProviderCredentialLeaseScope,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
} from '@kodax-ai/llm';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunCancellation } from './run-cancellation.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunSessionWakes } from './run-session-wakes.js';
import type { createRunProductInput } from './run-product-input.js';
import type { createRunStop } from './run-stop.js';
import type { createRunTerminalResult } from './run-terminal-result.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';

interface LaunchDependencies {
  readonly cancellation: ReturnType<typeof createRunCancellation>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly wakes: ReturnType<typeof createRunSessionWakes>;
  readonly productInputs: ReturnType<typeof createRunProductInput>;
  readonly stop: ReturnType<typeof createRunStop>;
  readonly terminal: ReturnType<typeof createRunTerminalResult>;
  readonly actors: ReturnType<typeof createRunActorFinalization>;
}

export function createRunLaunch(deps: Pick<RuntimeRunServiceDeps,
  'agentPlane' | 'bus' | 'defaultConfigHome' | 'enableSharedInteractions' | 'executionFacts'
  | 'isClosed' | 'permissions' | 'persistence' | 'repoIntelEngine' | 'runMemoryWork' | 'runOwner'
  | 'runs' | 'scheduleManagedTaskMaintenance' | 'sessionAdmission' | 'sessionManager' | 'sessionOperations'
  | 'sessionViews' | 'settingsOwner' | 'userInputs'
>, owners: LaunchDependencies) {
  const { cancelRun, finishRecoveredUnconfirmedRun } = owners.cancellation;
  const {
    activeRunBySession,
    autoModeStates,
    collectInterruptedRunEvidence,
    productQueue,
    stoppingSessions,
  } = owners.inputState;
  const { registerActiveQueueRoute, releaseActiveRun } = owners.ownership;
  const { finishRun, finishRunSettlementFailure, finishUnconfirmedRun } = owners.settlement;
  const {
    applyRunFailureFact,
    captureRunFailureFact,
    finishAccordingToTerminalFact,
    mergeForkSkillResult,
    persistWorkflowFinal,
    releaseFencedWorkflow,
    scheduleWorkflowCleanup,
    terminalFromExecutorResult,
  } = owners.terminal;
  const {
    actorDurabilityFailureApplies,
    awaitActorFinalization,
    finishUnrepairedActorRun,
    unknownActorSettlementResult,
  } = owners.actors;

  const launchRecord = async (record: RuntimeRunRecord): Promise<void> => {
    if (!record.start || deps.isClosed()) {
      cancelRun(record, "runtime closed", false, "runtime");
      return;
    }
    record.phase = "running";
    record.stage = "executing";
    record.stageChangedAt = new Date().toISOString();
    delete record.activeSubtaskCount;
    record.interruptInputOpen = record.actorSession !== undefined;
    record.queuedAt = undefined;
    record.runningAt = new Date().toISOString();
    if (record.actorSession !== undefined && record.actorTurnBaseline === undefined) {
      record.actorTurnBaseline = new Set(
        record.actorSession.rootControl().list().actors.flatMap((actor) =>
          actor.currentTurnId === undefined ? [] : [actor.currentTurnId]
        ),
      );
    }
    activeRunBySession.set(record.sessionId, record.runId);
    const startedStatus = statusFromRecord(record);
    let authoritative;
    try {
      authoritative = await deps.persistence.admitRunStatus(
        startedStatus,
        record.independentActorRef,
        () => {
          deps.runs.set(record.runId, record);
        },
      );
    } catch (error) { releaseActiveRun(record); throw error; }
    if (record.terminalEmitted) return;
    if (record.abortController?.signal.aborted || record.stop) {
      markRunTerminal(deps.bus, deps.persistence, record, 'cancelled', {
        code: 'cancelled', effectOutcome: 'none', message: 'Cancelled before execution.',
      });
      await finishRun(record, resultFromStatus(statusFromRecord(record)));
      return;
    }
    if (authoritative !== startedStatus) {
      applyAuthoritativeRunStatus(record, authoritative);
      releaseActiveRun(record);
      throw createRuntimeConflictError(
        `Runtime run already exists: ${record.runId}`,
        record.sessionOrder,
      );
    }
    deps.runs.set(record.runId, record);
    if (record.productBatch) {
      const batch = record.productBatch;
      record.productBatch = undefined;
      productQueue.submitBatch(record.sessionId, batch, record.runId);
    }
    deps.bus.emit("run.started", startedStatus, {
      sessionId: record.sessionId,
      runId: record.runId,
    });

    let outputInputId = record.productInput?.inputId;
    const { events, authorizeForcedPermission } = wrapKodaXEvents({
      executionFacts: deps.executionFacts,
      display: deps.sessionViews.events(record.sessionId, record.runId, record.start.options.events?.getCostReport,
        () => outputInputId),
      bus: deps.bus,
      original: record.start.options.events,
      permissions: deps.permissions,
      userInputs: deps.userInputs,
      enableSharedInteractions: deps.enableSharedInteractions,
      onPlanApproved: () => deps.sessionOperations.run(record.sessionId, async () => {
        const stillPlanning = () => record.stop === undefined && !record.abortController?.signal.aborted
          && record.actorDurabilityFailure === undefined && record.permissionMode === 'plan'
          && isActiveRunPhase(record.phase) && !stoppingSessions.has(record.sessionId);
        if (!stillPlanning()) return false;
        const session = await deps.sessionAdmission.loadExecutable(record.sessionId);
        if (!stillPlanning()) return false;
        await deps.settingsOwner.update(record.sessionId,
          canonicalizeRuntimeSessionSettingsPatch({ permissionMode: 'accept-edits' }), undefined,
          settings => {
            if (!stillPlanning()) throw new Error('Plan approval no longer applies to the active Run.');
            assertSessionSettingsAllowed(session, settings);
          });
        return true;
      }),
      record,
      onTurnStarted: () => {
        const state = autoModeStates.get(record.runId);
        if (state !== undefined) {
          state.denials = createAutoModeDenialTracker();
        }
      },
      onContextRecoveryPrepared: () => persistGenerationRecovery(record, deps.persistence, productQueue.snapshot(record.sessionId)),
      onContextRecoveryChanged: () => { owners.queue.publishRunUpdate(record); },
      onEffectiveConfigChanged: () => { owners.queue.publishRunUpdate(record); },
      onPhase: (phase) => {
        if (
          record.generationSuspended
          ||
          record.terminalEmitted
          || record.phase === "unknown"
          || record.stop?.state === "unknown"
        ) {
          return;
        }
        const stage =
          phase === "running"
            ? "executing"
            : phase === "waiting_agent"
              ? "waiting_agent"
              : phase === "recovering"
                ? "recovering"
                : undefined;
        const actorBase = record.actorHealthBaseState;
        if (actorBase !== undefined) {
          actorBase.phase = phase;
          if (stage !== undefined) actorBase.stage = stage;
          return;
        }
        if (record.phase === phase && (stage === undefined || record.stage === stage)
          && record.contextRecovery === undefined) {
          return;
        }
        record.phase = phase;
        if (stage !== undefined && record.stage !== stage) {
          record.stage = stage;
          record.stageChangedAt = new Date().toISOString();
        }
        owners.queue.publishProgress(record);
      },
      onStage: (stage, activeSubtaskCount) => {
        if (
          record.terminalEmitted
          || record.phase === "unknown"
          || record.stop?.state === "unknown"
        ) {
          return;
        }
        const actorBase = record.actorHealthBaseState;
        if (actorBase !== undefined) {
          actorBase.stage = stage;
          if (activeSubtaskCount === undefined) {
            delete record.activeSubtaskCount;
          } else {
            record.activeSubtaskCount = activeSubtaskCount;
          }
          return;
        }
        const countChanged = record.activeSubtaskCount !== activeSubtaskCount;
        if (record.stage === stage && !countChanged) return;
        if (record.stage !== stage) {
          record.stage = stage;
          record.stageChangedAt = new Date().toISOString();
        }
        if (activeSubtaskCount === undefined) {
          delete record.activeSubtaskCount;
        } else {
          record.activeSubtaskCount = activeSubtaskCount;
        }
        owners.queue.publishProgress(record);
      },
      onMidTurnUserMessages: (queuedMessageIds, queuedMessageEntryIds) => {
        outputInputId = owners.queue.deliverInterruptInputs(record, queuedMessageIds, queuedMessageEntryIds) ?? outputInputId;
      },
    });
    events.scheduleManagedTaskMaintenance = deps.scheduleManagedTaskMaintenance;
    events.runMemoryWork = work => deps.runMemoryWork(work, record.origin?.principalId);
    events.registerShellCleanup = (reference, retry) => {
      if (!isManagedRunShellReference(reference, record.runId) || record.terminalEmitted) {
        throw new Error("Invalid Runtime Shell cleanup binding");
      }
      const pending = record.shellCleanups ??= new Map();
      if (pending.has(reference.registrationId)) throw new Error("Duplicate Runtime Shell cleanup binding");
      pending.set(reference.registrationId, { reference, retry });
      const release = (outcome?: 'deferred') => {
        if (!pending.has(reference.registrationId)) return;
        const persisted = deps.persistence.loadRunStatus(record.runId);
        if (persisted?.owner?.ownerId !== deps.runOwner.ownerId) throw new Error("Runtime Shell cleanup owner changed");
        if (outcome === 'deferred') {
          const entry = pending.get(reference.registrationId)!;
          const deferred = { ...entry.reference, deferred: true as const };
          deps.persistence.saveRunShellCleanups(record.runId, [...pending.values()].map((item) =>
            item === entry ? deferred : item.reference), persisted.revision);
          entry.reference = deferred;
        } else {
          deps.persistence.saveRunShellCleanups(record.runId, [...pending.values()]
            .filter((entry) => entry.reference.registrationId !== reference.registrationId)
            .map((entry) => entry.reference), persisted.revision);
          pending.delete(reference.registrationId);
        }
        queueMicrotask(() => {
          try { finishRecoveredUnconfirmedRun(record); }
          catch (error: unknown) { finishRunSettlementFailure(record, error); }
        });
      };
      try {
        const persisted = deps.persistence.loadRunStatus(record.runId);
        if (persisted?.owner?.ownerId !== deps.runOwner.ownerId) throw new Error("Runtime Shell cleanup owner changed");
        deps.persistence.saveRunShellCleanups(record.runId, [...pending.values()].map((entry) => entry.reference), persisted.revision);
      } catch (error: unknown) {
        // Registration threw before Bash received its release callback. Retain
        // the exact local binding so a later Stop/close can still repair it.
        pending.set(reference.registrationId, { reference, retry: async () => {
          await retry();
          if (!pending.has(reference.registrationId)) return;
          const cleaned = await cleanupManagedRunChildProcess(reference, { configHome: deps.defaultConfigHome });
          if (cleaned.status === "unknown") return;
          release();
          cleaned.release();
        } });
        throw error;
      }
      return release;
    };
        const createRunOptions = () => buildRunOptions({
      agentPlane: deps.agentPlane,
      repoIntelEngine: deps.repoIntelEngine,
      backgroundShells: owners.wakes.backgroundShellsOf(record.sessionId),
      schedules: owners.wakes.schedulesFor(record),
      sessionMessages: owners.wakes.sessionMessagesFor(record),
      authorizeForcedPermission,
      defaultConfigHome: deps.defaultConfigHome,
      events,
      model: record.model,
      options: record.start!.options,
      provider: record.provider,
      record,
      sessionManager: deps.sessionManager,
      hasPendingInputs: () => record.pendingSideReport === true || productQueue.list(record.sessionId).length > 0,
      consumeSideMessages: async (history, persist) => {
        let resumed = false;
        if (record.pendingSuspensionMessages && record.pendingSuspensionMessages.length > 0) {
          const drained = record.pendingSuspensionMessages.splice(0, record.pendingSuspensionMessages.length);
          await persist(drained);
          deps.sessionViews.changed(record.sessionId, true);
          resumed = true;
        }
        const woken = await owners.wakes.joinSessionWakes(record, persist);
        const groups = deps.persistence.sideChats;
        const pending = () => groups.forParent(record.sessionId).filter(b => b.letters.some(l =>
          !l.deliveredRunId && sameRequester(l, record.origin)));
        if (!pending().length) return woken || resumed;
        return deps.sessionOperations.run(record.sessionId, async () => {
          if (activeRunBySession.get(record.sessionId) !== record.runId || record.stop || record.abortController?.signal.aborted) return woken || resumed;
          const parent = await deps.sessionAdmission.loadExecutable(record.sessionId);
          const lineage = await fullSideLineage(deps.sessionManager, record.sessionId, parent.lineage);
          groups.reconcile(pending(), lineage);
          let received = false;
          for (const binding of pending()) {
            if (!sideCanDeliver(binding, lineage)) continue;
            const letters = binding.letters.filter(l => !l.deliveredRunId && sameRequester(l, record.origin));
            const incoming = letters.map(l => sideMessage(binding, l, record.runId)).filter(m => !history.some(h =>
              h._source === 'side-chat' && h.content === m.content) && !lineage?.entries.some(e =>
              e.type === 'message' && e.message._source === 'side-chat' && e.message.content === m.content));
            if (incoming.length) await persist(incoming);
            groups.save({ ...binding, letters: binding.letters.map(l => letters.includes(l) ? { ...l, deliveredRunId: record.runId } : l) });
            deps.sessionViews.changed(binding.id, true);
            received ||= incoming.length > 0;
          }
          record.pendingSideReport = false;
          if (received) deps.sessionViews.changed(record.sessionId, true);
          return received || woken || resumed;
        });
      },
      consumePendingInputs: persist => deps.sessionOperations.run(record.sessionId, async () => {
        if (deps.isClosed() || activeRunBySession.get(record.sessionId) !== record.runId
          || !isActiveRunPhase(record.phase) || record.stop !== undefined || record.abortController?.signal.aborted) return [];
        // What was asked for this Run was asked for its own input, so a waiting input is not worked on under it.
        if (record.start?.options.soleInput) return [];
        // Policy writes take the same Session lock. Load lazily so empty safety points do no I/O.
        let saved: KodaXSessionData | undefined;
        let policy: ReturnType<typeof parseSessionPolicy>;
        let materialized: readonly import('@kodax-ai/agent').QueuedMessage[] | undefined;
        const consumed = await productQueue.consumePlainBatch(record.sessionId, record.runId, async inputs => {
          materialized = await owners.productInputs.materializeQueuedVisualInputs(record.sessionId, inputs);
          saved ??= await deps.sessionAdmission.loadExecutable(record.sessionId);
          const receipts = runtimeVisualDeliveryRecords(saved, record.sessionId, inputs.flatMap(input => input.inputId ? [input.inputId] : []), record.runId);
          if (receipts.length && !await deps.sessionManager.storage.appendSessionRecords?.(record.sessionId, receipts)) {
            throw new Error('Visual input delivery receipt could not be committed.');
          }
          await persist(materialized);
        }, record.productExecutionKey, record.origin?.principalId, async (input, execution) => {
          try {
            if (!saved) {
              saved = await deps.sessionAdmission.loadExecutable(record.sessionId);
              policy = parseSessionPolicy(saved.runtimeInfo?.policy);
            }
            const resolved = await resolveQueuedExecution(input, execution, policy, record.abortController?.signal);
            if (record.abortController?.signal.aborted) return false;
            assertExecutionWorkMode(resolved?.profile?.requiredWorkMode, record.workMode ?? 'coding');
            if (resolved?.defaultSkill !== undefined || productExecutionRunKey(resolved) !== record.productExecutionKey) {
              productQueue.deferToRunBoundary(record.sessionId, input.inputId);
              return false;
            }
            return true;
          } catch (error: unknown) {
            if (record.abortController?.signal.aborted) return false;
            if (owners.productInputs.blockQueuedInput(record.sessionId, input.inputId, error)) return false;
            throw error;
          }
        });
        outputInputId = consumed.at(-1)?.inputId ?? outputInputId;
        if (consumed.length > 0) deps.sessionViews.changed(record.sessionId, true);
        return materialized ?? consumed;
      }),
    });
    const runOptions = createRunOptions();
    assertExecutionWorkMode(record.start.options.executionWorkMode, resolveWorkMode(runOptions));
    deps.bus.emit(
      "config.effective",
      {
        sessionId: record.sessionId,
        runId: record.runId,
        provider: record.provider,
        ...(record.model !== undefined ? { model: record.model } : {}),
        ...(runOptions.effort !== undefined
          ? { effort: runOptions.effort }
          : {}),
        ...(runOptions.thinking !== undefined
          ? { thinking: runOptions.thinking }
          : {}),
        ...(runOptions.reasoningMode !== undefined
          ? { reasoningMode: runOptions.reasoningMode }
          : {}),
        ...(runOptions.agentMode !== undefined
          ? { agentMode: runOptions.agentMode }
          : {}),
        ...(record.permissionMode !== undefined
          ? { permissionMode: record.permissionMode }
          : {}),
        ...(record.autoModeClassifierModel !== undefined
          ? { autoModeClassifierModel: record.autoModeClassifierModel }
          : {}),
        ...(runOptions.compaction?.triggerPercent !== undefined
          ? { compactionTriggerPercent: runOptions.compaction.triggerPercent }
          : {}),
        ...(runOptions.compaction?.triggerTokens !== undefined
          ? { compactionTriggerTokens: runOptions.compaction.triggerTokens }
          : {}),
        ...(runOptions.context?.executionCwd !== undefined
          ? { executionCwd: runOptions.context.executionCwd }
          : {}),
        ...(runOptions.context?.shellExecution !== undefined
          ? {
              shellKind: runOptions.context.shellExecution.shell.kind,
              shellExecutionFingerprint: shellExecutionContractFingerprint(
                runOptions.context.shellExecution,
              ),
            }
          : {}),
      },
      {
        sessionId: record.sessionId,
        runId: record.runId,
        ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
      },
    );
    const executeUnobserved = (recoveryEvidence: readonly KodaXInterruptedRunEvidence[] = []): void => {
    const sessionControl = createSessionControl();
    record.sessionControl = sessionControl;
    const abortController = record.abortController ?? new AbortController();
    record.abortController = abortController;
    const upstreamSignal = runOptions.abortSignal;
    const handleUpstreamAbort = (): void => {
      record.releaseAbortSignalSubscription = undefined;
      record.interruptInputOpen = false;
      const upstreamReason = upstreamSignal?.reason;
      cancelRun(
        record,
        upstreamReason instanceof Error
          ? upstreamReason.message
          : typeof upstreamReason === "string" && upstreamReason.trim().length > 0
            ? upstreamReason
            : "external abort requested",
        true,
        "runtime",
      );
    };
    if (upstreamSignal?.aborted) {
      handleUpstreamAbort();
    }
    const executeCommandTool = (): Promise<KodaXResult> => withExtensionRuntimeContext(async () => {
      const value = await runToolInvocation({ ...runOptions, abortSignal: abortController.signal },
        runOptions.toolInvocation!, record.start!.prompt);
      const command = record.start?.commandInput;
      if (!command || !value.success || value.interrupted || abortController.signal.aborted || record.stop) return value;
      const result = JSON.parse(value.lastText) as import('@kodax-ai/coding').ExtensionCommandResult;
      if (result.success === false) return { ...value, success: false, lastText: result.message ?? value.lastText };
      if (!result.invocation) return { ...value, lastText: result.message ?? '' };
      const invocation = result.invocation;
      const start = record.start!;
      const model = resolveSkillModelOverride(record.provider, invocation.model);
      if (model !== undefined) record.model = model;
      start.options.context = { ...start.options.context, rawUserInput: start.prompt, promptOverlay: invocation.prompt,
        commandInvocation: { ...invocation, name: invocation.displayName ?? command.name, source: 'extension',
          runtimePolicy: { enforceAtRuntime: true } } };
      const continuation = { ...createRunOptions(), toolInvocation: undefined, abortSignal: abortController.signal, sessionControl };
      abortController.signal.throwIfAborted();
      return runManagedTask(continuation, start.prompt);
    }, runOptions.extensionRuntime, record.runId);
    const interruptedRunEvidence = runOptions.toolInvocation === undefined
      ? recoveryEvidence
      : [];
    record.workflowOwned = record.start?.workflow !== undefined;
    const managedOperation = () =>
      runOptions.toolInvocation !== undefined
      ? runWithMcpCallContext({ sessionId: record.sessionId, events }, executeCommandTool)
      : record.start?.workflow
      ? runWithMcpCallContext({ sessionId: record.sessionId, events }, () => executeRuntimeWorkflow(
        record.start!.workflow!, runOptions, record.runId, record.sessionId, abortController.signal,
      ))
      : runWithMcpCallContext({ sessionId: record.sessionId, events }, () => runManagedTask(
        {
          ...runOptions,
          sessionControl,
          ...(interruptedRunEvidence.length > 0
            ? { context: { ...runOptions.context, interruptedRunEvidence } }
            : {}),
          abortSignal: abortController.signal,
        },
        record.start!.prompt,
      ));
    const managedResult =
      record.providerCredentialScope !== undefined
        ? runWithProviderCredentialLeaseScope(
            record.providerCredentialScope,
            managedOperation,
          )
        : record.providerCredential !== undefined
        ? runWithProviderCredential(
            record.provider,
            record.providerCredential,
            managedOperation,
          )
        : managedOperation();
    if (upstreamSignal !== undefined && !upstreamSignal.aborted) {
      upstreamSignal.addEventListener("abort", handleUpstreamAbort, {
        once: true,
      });
      record.releaseAbortSignalSubscription = () => {
        upstreamSignal.removeEventListener("abort", handleUpstreamAbort);
      };
    } else if (upstreamSignal?.aborted && !abortController.signal.aborted) {
      handleUpstreamAbort();
    }
    registerActiveQueueRoute(record);
    owners.stop.stopAtTimeLimit(record, managedResult);
    void managedResult
      .then(async (value): Promise<RuntimeRunResult> => {
        if (record.generationSuspended) return resultFromStatus(statusFromRecord(record));
        record.capturedExecutorResult = value;
        value = await mergeForkSkillResult(record, value);
        record.capturedExecutorResult = value;
        const phase = record.terminalEmitted
          ? record.phase
          : value.interrupted
            ? "interrupted"
            : value.success
              ? "completed"
              : "failed";
        const actorHealth = await awaitActorFinalization(record);
        if (actorHealth.state === "unknown") {
          releaseFencedWorkflow(record);
          return unknownActorSettlementResult(record, value);
        }
        if (actorDurabilityFailureApplies(record)) {
          return applyRunFailureFact(record, record.actorDurabilityFailure);
        }
        await persistWorkflowFinal(record, value.lastText);
        scheduleWorkflowCleanup(record);
        markRunTerminal(
          deps.bus,
          deps.persistence,
          record,
          phase,
          { ...terminalFromExecutorResult(record, value, phase), answer: runtimeRunAnswer(value) },
        );
        return {
          runId: record.runId,
          sessionId: record.sessionId,
          phase: record.phase,
          result: value,
          ...(record.error !== undefined
            ? { error: createRuntimePublicError(record.error) }
            : {}),
          ...(record.terminal !== undefined
            ? { terminal: record.terminal }
            : {}),
          ...(record.failureDetail !== undefined
            ? { failureDetail: record.failureDetail }
            : {}),
          ...(record.stop !== undefined ? { stop: record.stop } : {}),
        };
      }, async (error: unknown) => {
        if (record.generationSuspended) return resultFromStatus(statusFromRecord(record));
        const failure = captureRunFailureFact(record, error);
        record.capturedExecutorFailure = failure;
        const actorHealth = await awaitActorFinalization(record);
        if (actorHealth.state === "unknown") {
          releaseFencedWorkflow(record);
          record.unconfirmedFailure = failure;
          return unknownActorSettlementResult(record);
        }
        await persistWorkflowFinal(record, getDefaultWorkflowRunManager().get(record.runId)?.error
          ?? failure.error?.message ?? 'Workflow failed.');
        scheduleWorkflowCleanup(record);
        return applyRunFailureFact(record, failure);
      })
      .then((result) => {
        const finished = finishAccordingToTerminalFact(record, result);
        const unrepaired = record.unrepairedActorCause;
        if (unrepaired !== undefined && !record.workflowOwned) finishUnrepairedActorRun(record, unrepaired);
        return finished;
      })
      .catch((error: unknown) => finishRunSettlementFailure(record, error));
  };

    const execute = (evidence: readonly KodaXInterruptedRunEvidence[] = []): void => {
      assertExecutionWorkMode(record.start!.options.executionWorkMode, resolveWorkMode(runOptions));
      const controller = record.abortController ??= new AbortController();
      runWithProviderRequestObserver(fact => deps.executionFacts.provider(record.sessionId, { kind: 'run', runId: record.runId }, fact),
        () => runWithProviderRequestAbortSignal(controller.signal, () => executeUnobserved(evidence)));
    };
    if (record.start.prepare === undefined && (runOptions.toolInvocation !== undefined
      || ![...deps.runs.values()].some(run => run.sessionId === record.sessionId
        && run.runId !== record.runId && run.phase !== 'completed'))) {
      execute();
      return;
    }
    const controller = new AbortController();
    record.abortController = controller;
    record.preparation = Promise.resolve().then(async () => {
      await record.start!.prepare?.(runOptions, controller.signal);
      controller.signal.throwIfAborted();
      const evidence = runOptions.toolInvocation === undefined ? await collectInterruptedRunEvidence(record) : [];
      controller.signal.throwIfAborted();
      execute(evidence);
    }).catch(async (error: unknown) => {
      const failure = captureRunFailureFact(record, error);
      record.capturedExecutorFailure = failure;
      const health = await awaitActorFinalization(record);
      if (health.state === 'unknown') {
        record.unconfirmedFailure = failure;
        finishUnconfirmedRun(record, unknownActorSettlementResult(record));
      } else {
        finishRun(record, applyRunFailureFact(record, failure));
      }
    }).catch((error: unknown) => finishRunSettlementFailure(record, error));
  };
  return { launchRecord };
}
