import type { RuntimeHandoffRequest } from '../client-interactions.js';
import { toClientConfig } from '../client-settings.js';
import { resolveExecutionConfig } from '../execution-config.js';
import type { ExecutionFactsStore } from '../execution-facts.js';
import { assertExecutionWorkMode, createExecutionToolPolicy, intersectExecutionToolCeilings } from '../execution-profile.js';
import {
  createSuggestionBackoffTracker,
  isSuggestionCacheHitSufficient,
  sanitizeNextStepSuggestion,
  SUGGESTION_TIMEOUT_MS,
} from '../next-step-suggestion.js';
import {
  currentProductExecution,
  type ProductExecutionContext,
  productExecutionIntentKey,
  resolveProductExecution,
  withProductExecution,
} from '../product-execution-authorization.js';
import { type RuntimeRequester, sameRequester } from '../requester-identity.js';
import { inspectRuntimeActorOwner } from '../runtime-actor-owner-liveness.js';
import { settleClientWork } from '../runtime-client-work.js';
import { rebindGenerationOptions, resolveGenerationRecoveryModes } from '../runtime-generation-recovery.js';
import { deriveInterruptedRunEvidence, selectInterruptedRunCandidates } from '../runtime-interrupted-run-recovery.js';
import { expandRuntimeSkill, loadRuntimeSkill, type RuntimeInvocationService } from '../runtime-invocations.js';
import {
  materializeRuntimeVisualArtifacts,
  prepareRuntimeVisualInput,
  readRuntimeVisualInputReceipt,
  runtimeVisualDeliveryRecords,
  runtimeVisualRebindingRecords,
  runtimeVisualWithdrawalRecords,
} from '../runtime-visual-input.js';
import { inputIntentDigest, SessionInputQueue } from '../session-input-queue.js';
import { applySessionPolicy, parseRunOptions, parseSessionPolicy, sessionPolicyLimits } from '../session-policy.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import { scheduleFiredText, ScheduleRequestError, SessionSchedules } from '../session-schedules.js';
import type { SessionViewOwner } from '../session-view.js';
import {
  MAX_SESSION_MESSAGE_CHARS,
  SESSION_WAKE_SOURCE,
  sessionMessageText,
  SessionWakeInbox,
  sessionWakeText,
  wakeTaskResultFields,
} from '../session-wake.js';
import { usableSessionRoots } from '../session-writable-roots.js';
import {
  isSideId,
  SIDE_INSTRUCTIONS,
  sideCanDeliver,
  sideLetterRejection,
  sideMessage,
  sideToolRuntime,
} from '../side-chat.js';
import { persistGenerationRecovery } from './actor-generation.js';
import { createRuntimeSessionAutoModeGuardrail } from './auto-mode.js';
import { readRuntimeConfig } from './config-values.js';
import { buildEffectiveRuntimeOptions } from './effective-options.js';
import {
  createRuntimeConflictError,
  createRuntimeCredentialUnavailableError,
  normalizeError,
  runNotFoundError,
  RuntimeContinuationStaleError,
} from './errors.js';
import { wrapKodaXEvents } from './event-wrapper.js';
import { withRuntimeStatusFileLock, writeRuntimeJsonAtomic } from './file-locks.js';
import type {
  PersistedRuntimeRunStatus,
  RuntimeAgentActorRegistry,
  RuntimeArtifactStore,
  RuntimeAutoModeGuardrailCacheEntry,
  RuntimeEventBus,
  RuntimeGenerationRecovery,
  RuntimeInterruptInputRecord,
  RuntimePermissionRegistry,
  RuntimePersistence,
  RuntimeRunFailureFact,
  RuntimeRunInputOperation,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
  RuntimeSessionStopRecord,
  RuntimeTrustedStartRunInput,
  RuntimeTrustedSubmitInput,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import {
  RUNTIME_ACTOR_CANCELLATION_FINALIZATION_MS,
  RUNTIME_ACTOR_FINALIZATION_MS,
  RUNTIME_ACTOR_REPAIR_BUDGET_MS,
  RUNTIME_ACTOR_REPAIR_INITIAL_RETRY_MS,
  RUNTIME_ACTOR_REPAIR_MAX_RETRY_MS,
  RUNTIME_REDIRECT_STOP_REASON,
  RUNTIME_TIME_LIMIT_STOP_REASON,
  RUNTIME_TOKEN_LIMIT_STOP_REASON,
} from './limits.js';
import {
  captureRuntimeFailureDetail,
  classifyRuntimeRunFailure,
  runtimeCancellationFailureDetail,
  runtimeRunAnswer,
} from './run-failure.js';
import { normalizeRuntimeRunInput, previewQueuedInput, retiredRunInputWarnings } from './run-input.js';
import { buildRunOptions } from './run-options.js';
import { interruptPersistedNonTerminalRun, recoverPersistedShellCleanups } from './run-recovery.js';
import {
  applyAuthoritativeRunStatus,
  assertGenerationOutsideSessionStops,
  assertRuntimeOwnsRun,
  assertSessionStopBinding,
  boundedRuntimeRunStatuses,
  canonicalRuntimeRunStatuses,
  createInputId,
  createRunId,
  createRuntimePublicError,
  hasBlockingShellCleanups,
  hasPersistedBlockingShellCleanups,
  isActiveRunPhase,
  isManagedRunShellReference,
  isTerminalRunPhase,
  markRunTerminal,
  projectIndependentActorTerminal,
  pruneTerminalRuns,
  readRuntimeSessionStopRecord,
  reconcileIndependentActorRun,
  recordFromPersistedStatus,
  removeQueuedRun,
  resultFromStatus,
  runStatusMatchesFilter,
  runtimeInterruptInputStatus,
  runtimeRunStopReceipt,
  saveRunStatusSafely,
  sessionStopConflict,
  statusFromRecord,
  terminalizeQueuedInterruptInputs,
} from './run-state.js';
import { filterAdmittedRunStatuses, fullSideLineage } from './session-admission.js';
import { createRuntimeSessionOperationGate } from './session-operations.js';
import { MAX_LISTED_PEERS, requesterOf, scheduleInfo, sessionPeer } from './session-peers.js';
import {
  assertSessionSettingsAllowed,
  assertWorkModeUnchanged,
  canonicalizeRuntimeSessionSettingsPatch,
  capturedSessionDefaults,
  resolveEffectiveRuntimeSessionSettings,
  sessionHasWorkModeHistory,
} from './session-settings.js';
import { withoutRuntimeSessionSnapshot } from './session-summary.js';
import { runtimeAutoReviewPolicy } from './shell-policy.js';
import type {
  RuntimeAutoReviewOptions,
  RuntimeDaemonContextOptions,
  RuntimeDeliveredInterruptInput,
  RuntimeExecPolicyOptions,
  RuntimeInput,
  RuntimeKodaXOptions,
  RuntimeRecoverRunInput,
  RuntimeRunHandle,
  RuntimeRunPhase,
  RuntimeRunResult,
  RuntimeRunStatus,
  RuntimeRunStopReceipt,
  RuntimeSessionCancelInput,
  RuntimeSessionSchedules,
  RuntimeSessionWakeService,
  RuntimeStartRunInput,
  RuntimeTerminalFact,
} from './types.js';
import { isRecord } from './validation.js';
import {
  executeRuntimeWorkflow,
  protectRuntimeWorkflowProject,
  withConfiguredWorkflowLimits,
  workflowRunsProjectKey,
} from './workflow-service.js';
import { migrateLegacyWorkspaceSandboxRoots, resolveSessionPreparationRoot } from './workspace-sandbox-roots.js';
import {
  actorQueueId,
  type AgentActorOwner,
  type AgentControllerHealth,
  type AgentDispatchContext,
  type AgentExecutorPlane,
  type AgentTreeSnapshot,
  type AgentTurnRef,
  appendGoalEntry,
  cleanupManagedRunChildProcess,
  createSessionLineage,
  emitKodaXDiagnostic,
  enqueueWithArtifacts,
  extractAssistantTextFromMessage,
  getMessageQueue,
  readLatestGoalState,
  registerActiveRootQueueRoute,
  runWithMcpCallContext,
} from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import {
  assertKodaXPromptSpec,
  assertScriptExecutorAvailable,
  assertWorkModeAvailable,
  type AutoModeSharedState,
  backgroundShellEndNotice,
  breakerShouldFallback,
  buildPromptMessageContent,
  buildSessionGoalRuntimeBinding,
  cancelPromptCacheWarming,
  chargeGoalTokens,
  completeWorkflowRunCleanup,
  createAutoModeDenialTracker,
  createSessionControl,
  createSessionVisualObservationOwner,
  getAllRegisteredTools,
  getDefaultWorkflowRunManager,
  isSameFilesystemPath,
  KODAX_DEFAULT_PROVIDER,
  type KodaXEvents,
  type KodaXInputArtifact,
  type KodaXInterruptedRunEvidence,
  type KodaXMessage,
  type KodaXOptions,
  type KodaXResult,
  type KodaXSessionData,
  type KodaXSessionMessages,
  type KodaXSessionSchedules,
  listRunScopedTools,
  loadExecPolicy,
  monitorLinesNotice,
  NEXT_STEP_SUGGESTION_PROMPT,
  parseBareInlineSlashReferences,
  parseInlineSkillReferences,
  parseScriptInvocationInput,
  peekLastSessionModelRequest,
  type RepoIntelSupervisor,
  resolveProviderModelDescriptors,
  resolveSkillModelOverride,
  resolveToolMode,
  resolveWorkMode,
  runManagedTask,
  runToolInvocation,
  SessionBackgroundShells,
  shellExecutionContractFingerprint,
  withExtensionRuntimeContext,
} from '@kodax-ai/coding';
import type { ClientInputAcceptance, ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import type { SessionManager } from '@kodax-ai/host/headless';
import {
  createProviderCredentialLeaseScope,
  type KodaXTaskResultMetadata,
  runWithProviderCredential,
  runWithProviderCredentialLeaseScope,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
  withProviderRequestCredential,
} from '@kodax-ai/llm';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** A canonical user message consumes its head input and every input merged into its batch. */
function messageConsumesInput(message: KodaXMessage, inputId: string): boolean {
  return message.role === 'user' && (message.inputId === inputId || message.inputIds?.includes(inputId) === true);
}

/** Read before the opening input is saved: an empty, user-facing Session still on its first-input title. */
function isUntitledUserSession(session: KodaXSessionData, sessionId: string): boolean {
  return !isSideId(sessionId)
    && session.messages.length === 0
    && session.scope !== 'managed-task-worker'
    && session.runtimeInfo?.temporary !== true
    && (session.runtimeInfo?.titleSource ?? 'first_input') === 'first_input';
}

export async function createRuntimeRunService(deps: {
  readonly executionFacts: ExecutionFactsStore;
  readonly deleteTemporarySession: (sessionId: string) => Promise<void>;
  readonly onFirstUserInputAccepted?: (sessionId: string, text: string) => void;
  /** FEATURE_298 T37 — trusted Skill preparation for queued inputs. */
  readonly invocations: RuntimeInvocationService;
  /** FEATURE_298 T31 — manual-compaction occupancy (shared with sessions). */
  readonly activeCompactions: ReadonlySet<string>;
  readonly sessionViews: SessionViewOwner;
  readonly actorRegistry: RuntimeAgentActorRegistry;
  readonly setActorSettlementFenceHandler: (
    handler: (record: RuntimeRunRecord, health: AgentControllerHealth) => void,
  ) => void;
  readonly waitForActorHealthResolution: (
    sessionId: string,
    observed: AgentControllerHealth,
  ) => Promise<AgentControllerHealth>;
  readonly sessionRecoveries: SessionRecoveryTracker;
  readonly waitForActorHealthChange: (
    sessionId: string,
  ) => {
    readonly promise: Promise<AgentControllerHealth>;
    close(): void;
  };
  readonly agentPlane?: AgentExecutorPlane;
  /** The Host's RepoIntel engine, when it runs one; each Run's tools ask it about their repository. */
  readonly repoIntelEngine?: RepoIntelSupervisor;
  readonly artifacts: RuntimeArtifactStore;
  readonly bus: RuntimeEventBus;
  readonly defaultModel?: string;
  readonly defaultConfigHome: string;
  readonly defaultProvider?: string;
  readonly execPolicy?: RuntimeExecPolicyOptions;
  readonly autoReview?: RuntimeAutoReviewOptions;
  readonly hostToolCeiling?: () => readonly string[] | undefined;
  readonly defaultAgentContext?: AgentDispatchContext;
  readonly ensureOpen: () => void;
  readonly isClosed: () => boolean;
  readonly scheduleManagedTaskMaintenance: NonNullable<KodaXEvents["scheduleManagedTaskMaintenance"]>;
  readonly runMemoryWork: (work: Parameters<NonNullable<KodaXEvents['runMemoryWork']>>[0], principalId?: string) => Promise<void>;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly enableSharedInteractions: boolean;
  readonly extensionRuntime: (sessionId: string) => KodaXOptions["extensionRuntime"];
  readonly persistence: RuntimePersistence;
  readonly runOwner: AgentActorOwner;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly sessionManager: SessionManager;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
}): Promise<RuntimeRunServiceInternal> {
  // The existing Session writer owns checkpoints; fresh reads retire evidence
  // once canonical history takes ownership. No event replay or recovery cache.
  const collectInterruptedRunEvidence = async (record: RuntimeRunRecord): Promise<KodaXInterruptedRunEvidence[]> => {
    await deps.sessionViews.flush(record.sessionId);
    const data = await deps.sessionManager.storage.load(record.sessionId);
    if (!data) throw new Error('Session unavailable while reading interrupted-run recovery facts.');
    const persisted = selectInterruptedRunCandidates([...deps.runs.values()].map(statusFromRecord), record)
      .flatMap(candidate => deps.persistence.loadRunStatus(candidate.runId) ?? []);
    const candidates = new Map((await Promise.all(persisted.map(entry => observePersistedRun(entry, deps.runs.get(entry.status.runId)))))
      .map(status => [status.runId, status]));
    for (const run of deps.runs.values()) if (run.sessionId === record.sessionId && run.ownedByRuntime) candidates.set(run.runId, statusFromRecord(run));
    return selectInterruptedRunCandidates(candidates.values(), record).flatMap(candidate =>
      deriveInterruptedRunEvidence(data, candidate) ?? []);
  };
  const activeRunBySession = new Map<string, string>();
  // Descendants may report after their parent Run ends. Only a later active root writes these totals.
  const pendingGoalUsageBySession = new Map<string, Map<string, number>>();
  // FEATURE_298 T31 — runs and queued inputs reject while the Session's
  // manual compaction holds occupancy, so no writer interleaves with the
  // compaction's whole-lineage commit.
  const assertSessionNotCompacting = (sessionId: string): void => {
    deps.persistence.assertPendingInputsReadable(sessionId);
    if (!deps.activeCompactions.has(sessionId)) return;
    const error = new Error(
      `Session compaction is in progress and cannot admit new work: ${sessionId}`,
    );
    Object.defineProperty(error, "code", {
      configurable: true,
      enumerable: true,
      value: "conflict",
    });
    throw error;
  };
  const productQueue = new SessionInputQueue((sessionId) => deps.sessionViews.changed(sessionId), (sessionId, pending, withdrawn) => {
    deps.persistence.savePendingInputs(sessionId, pending, withdrawn);
  });
  // Only canonical input IDs prove consumption; credentials are always rebound by the original submitter.
  const persistedInputState = deps.persistence.loadInputState();
  const persistedInputs = persistedInputState.pending;
  for (const sessionId of new Set(persistedInputs.map(value => value.input.sessionId))) {
    const saved = await deps.sessionManager.storage.load(sessionId);
    const pending = persistedInputs.filter(value => value.input.sessionId === sessionId
      && !saved?.messages.some(message => messageConsumesInput(message, value.input.inputId)));
    productQueue.restore(pending, true);
  }
  productQueue.restoreWithdrawn(persistedInputState.withdrawn);
  const wakeInbox = new SessionWakeInbox((sessionId, state) => deps.persistence.saveWakes(sessionId, state),
    sessionId => deps.sessionViews.changed(sessionId));
  for (const [sessionId, state] of deps.persistence.loadWakes()) {
    const saved = await deps.sessionManager.storage.load(sessionId);
    wakeInbox.restore(sessionId, state);
    if (!saved) { wakeInbox.release(sessionId); continue; }
    // A turn saved its notice before the Host stopped and could record the delivery.
    const consumed = state.wakes.filter(wake => saved.messages.some(message => messageConsumesInput(message, wake.id)));
    if (consumed.length > 0) wakeInbox.delivered(sessionId, consumed.map(wake => wake.id), false);
  }
  // A schedule that comes due wakes its Session; a firing's id names its due time, so it is delivered once.
  const sessionSchedules = new SessionSchedules({
    persist: (sessionId, schedules) => deps.persistence.saveSchedules(sessionId, schedules),
    fire: (sessionId, schedule) => {
      if (deps.isClosed()) return;
      wakeInbox.add(sessionId, { id: `schedule:${schedule.id}:${schedule.next}`, source: 'schedule',
        text: scheduleFiredText(schedule), createdAt: Date.now(), ...(schedule.requester ? { requester: schedule.requester } : {}) });
      wakeSessionSoon(sessionId);
    },
  });
  for (const [sessionId, schedules] of deps.persistence.loadSchedules()) {
    if (await deps.sessionManager.storage.load(sessionId)) sessionSchedules.restore(sessionId, schedules);
    else deps.persistence.saveSchedules(sessionId, []);
  }
  let wakeExecution: Parameters<RuntimeSessionWakeService['useExecution']>[0] | undefined;
  const releaseRootMailWatch = getMessageQueue().subscribe(event => {
    const agentId = event.kind === 'enqueued' ? event.message.agentId : undefined;
    if (agentId === undefined || !agentId.startsWith('actor:') || !agentId.endsWith(':/root')) return;
    // After the producer's tick: a Run starting in the same tick reads the mail itself.
    queueMicrotask(() => moveRootMailToWakes(agentId.slice('actor:'.length, -':/root'.length)));
  });
  const activeQueueRouteReleaseByRun = new Map<string, () => void>();
  const autoModeGuardrails = new Map<
    string,
    Map<string, RuntimeAutoModeGuardrailCacheEntry>
  >();
  const autoModeStates = new Map<string, AutoModeSharedState>();
  const queueBySession = new Map<string, string[]>();
  const sessionStopGate = createRuntimeSessionOperationGate();
  const stoppingSessions = new Map<string, Set<string>>();

  const getRecord = (runId: string): RuntimeRunRecord => {
    const run = deps.runs.get(runId);
    if (!run) {
      throw runNotFoundError(runId);
    }
    return run;
  };

  const observePersistedRun = async (
    persisted: PersistedRuntimeRunStatus,
    record?: RuntimeRunRecord,
  ): Promise<RuntimeRunStatus> => {
    if (
      isTerminalRunPhase(persisted.status.phase)
      || record?.ownedByRuntime === true
    ) {
      return persisted.status;
    }
    const owner = persisted.owner ?? record?.observedOwner;
    const observedStatus =
      record === undefined ? persisted.status : statusFromRecord(record);
    if (owner === undefined) {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    const ownerState = await inspectRuntimeActorOwner(owner);
    if (ownerState === "alive") return persisted.status;
    if (ownerState === "unknown") {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    return recoverDeadOwnerRun(persisted, owner);
  };

  // The same restart recovery startup applies to a Run whose owner is dead.
  const recoverDeadOwnerRun = async (
    persisted: PersistedRuntimeRunStatus,
    owner: AgentActorOwner,
  ): Promise<RuntimeRunStatus> => {
    const reconciled = await reconcileIndependentActorRun(persisted, deps.sessionManager, deps.persistence, deps.bus);
    if (reconciled) {
      deps.runs.set(reconciled.status.runId, recordFromPersistedStatus(reconciled.status, false, reconciled.owner, reconciled.actor));
      return reconciled.status;
    }
    if (persisted.status.phase === 'recovering' && persisted.status.contextRecovery?.checkpoint && !persisted.status.stop
      && persisted.actor === undefined) {
      return persisted.status;
    }
    const recovered = await interruptPersistedNonTerminalRun(
      persisted.status,
      deps.bus,
      deps.persistence,
    );
    deps.runs.set(
      recovered.runId,
      recordFromPersistedStatus(recovered, false, owner, persisted.actor),
    );
    return recovered;
  };

  const inspectPersistedRun = async (
    persisted: PersistedRuntimeRunStatus,
    record?: RuntimeRunRecord,
  ): Promise<RuntimeRunStatus> => {
    if (record?.ownedByRuntime === true) return statusFromRecord(record);
    if (isTerminalRunPhase(persisted.status.phase)) return persisted.status;
    const owner = persisted.owner ?? record?.observedOwner;
    const observedStatus =
      record === undefined ? persisted.status : statusFromRecord(record);
    if (owner === undefined) {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    const ownerState = await inspectRuntimeActorOwner(owner);
    if (ownerState === "alive") return persisted.status;
    return {
      ...observedStatus,
      phase: "unknown",
      stage: "unknown",
      error: ownerState === "dead"
        ? "owner_recovery_required"
        : "owner_liveness_unconfirmed",
    };
  };

  const releaseAutoModeRun = (record: RuntimeRunRecord): void => {
    autoModeStates.delete(record.runId);
    const sessionCache = autoModeGuardrails.get(record.sessionId);
    if (sessionCache === undefined) return;
    for (const [key, entry] of sessionCache) {
      if (entry.runId !== record.runId) continue;
      sessionCache.delete(key);
    }
    if (sessionCache.size === 0) autoModeGuardrails.delete(record.sessionId);
  };

  const releaseActiveRun = (record: RuntimeRunRecord): void => {
    releaseAutoModeRun(record);
    if (activeRunBySession.get(record.sessionId) === record.runId) {
      activeRunBySession.delete(record.sessionId);
    }
  };

  const releaseActiveQueueRoute = (record: RuntimeRunRecord): void => {
    activeQueueRouteReleaseByRun.get(record.runId)?.();
    activeQueueRouteReleaseByRun.delete(record.runId);
  };

  const releaseAbortSignalSubscription = (record: RuntimeRunRecord): void => {
    record.releaseAbortSignalSubscription?.();
    record.releaseAbortSignalSubscription = undefined;
  };

  const registerActiveQueueRoute = (record: RuntimeRunRecord): void => {
    if (
      record.actorSession === undefined ||
      activeQueueRouteReleaseByRun.has(record.runId)
    )
      return;
    activeQueueRouteReleaseByRun.set(
      record.runId,
      registerActiveRootQueueRoute(actorQueueId(record.sessionId, "/root")),
    );
  };

  const resolveRunStart = (
    record: RuntimeRunRecord,
    result: RuntimeRunResult | PromiseLike<RuntimeRunResult>,
  ): void => {
    record.providerCredentialScope?.close("Runtime Run settled");
    record.start?.resolve(result);
    record.start = undefined;
    delete record.providerCredential;
  };

  // Any completed Run frees the Session, so queued product inputs continue
  // even when the finished Run was started through a legacy entry. An
  // accepted stop is an explicit user intent: never auto-continue the queue,
  // even when the executor still reports a completed phase — except a stop
  // whose durable reason records a user redirect, which explicitly asked to
  // continue with the retained follow-up input once the old Run settles.
  // Redirect-style steering is T07; plain-stop continuation never happens.
  // The executor Promise fact must also exist: the terminal-callback
  // fallback can settle a Run whose Promise was lost, and starting the
  // next batch then would race the unconfirmed old execution.
  const activeSuggestionControllers = new Map<string, AbortController>();
  const suggestionTracker = createSuggestionBackoffTracker();

  const cancelSessionSuggestionRequest = (sessionId?: string): void => {
    if (sessionId === undefined) {
      for (const controller of activeSuggestionControllers.values()) controller.abort();
      activeSuggestionControllers.clear();
      return;
    }
    const controller = activeSuggestionControllers.get(sessionId);
    if (controller !== undefined) {
      activeSuggestionControllers.delete(sessionId);
      controller.abort();
    }
  };

  const clearSessionSuggestion = (sessionId: string, submittedUserText?: string): void => {
    cancelSessionSuggestionRequest(sessionId);
    const changed = submittedUserText !== undefined
      ? suggestionTracker.onUserInput(sessionId, submittedUserText)
      : suggestionTracker.clear(sessionId);
    if (changed) deps.sessionViews.changed(sessionId, true);
  };

  // Read on every settled Run, so a config.update reaches the next one.
  const isNextStepSuggestionEnabled = (): boolean =>
    toClientConfig(readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json'))).nextStepSuggestion !== false;

  const maybeScheduleNextStepSuggestion = (record: RuntimeRunRecord): void => {
    if (deps.isClosed() || record.independentActorRef !== undefined) return;
    // Read-only peek so a subsequent manual /compact can still reuse the warm prefix.
    const recorded = peekLastSessionModelRequest(record.sessionId);
    if (record.phase !== 'completed' || record.stop !== undefined) return;
    if (record.typedByUser !== true) return;
    if (isSideId(record.sessionId)) return;
    if (record.admittedSessionContext?.runtimeInfo?.temporary === true) return;
    if (!isNextStepSuggestionEnabled()) return;
    if (productQueue.list(record.sessionId).length > 0 || activeRunBySession.has(record.sessionId)) return;

    const runStartedAt = record.startedAt ? Date.parse(record.startedAt) : 0;
    if (!recorded || (Number.isFinite(runStartedAt) && recorded.completedAt < runStartedAt)) return;
    if (!isSuggestionCacheHitSufficient(recorded.usage)) return;

    const sessionId = record.sessionId;
    const runId = record.runId;
    cancelSessionSuggestionRequest(sessionId);
    const controller = new AbortController();
    activeSuggestionControllers.set(sessionId, controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, SUGGESTION_TIMEOUT_MS);
    timeout.unref?.();

    void (async () => {
      try {
        if (controller.signal.aborted || deps.isClosed()) return;
        const [pendingPerms, pendingInputs, settingsSnapshot] = await Promise.all([
          deps.permissions.service.listPending({ sessionId }),
          deps.userInputs.service.listPending({ sessionId }),
          deps.settingsOwner.read(sessionId),
        ]);
        if (controller.signal.aborted || deps.isClosed()) return;
        if (pendingPerms.length > 0 || pendingInputs.length > 0) return;
        const rawConfig = readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json'));
        const effectiveSettings = resolveEffectiveRuntimeSessionSettings(rawConfig, settingsSnapshot.value);
        if (effectiveSettings.permissionMode === 'plan') return;
        if (productQueue.list(sessionId).length > 0 || activeRunBySession.has(sessionId)) return;
        if (!suggestionTracker.shouldGenerate(sessionId)) return;

        const assistantMessage: KodaXMessage | undefined = recorded.assistantContent.length > 0
          ? { role: 'assistant', content: [...recorded.assistantContent] }
          : undefined;
        const suggestionMessages: KodaXMessage[] = [
          ...recorded.messages,
          ...(assistantMessage ? [assistantMessage] : []),
          { role: 'user', content: NEXT_STEP_SUGGESTION_PROMPT },
        ];
        const suggestionReasoning = recorded.reasoning;
        const suggestionModel = recorded.options.modelOverride ?? recorded.provider.getModel();
        const reasoningCapability = recorded.provider.getReasoningCapability?.(suggestionModel);
        const reasoningExplicitlyOff = suggestionReasoning === false
          || (typeof suggestionReasoning === 'object'
            && (suggestionReasoning.enabled === false || suggestionReasoning.effort === 'none'));
        const reasoningActive = !reasoningExplicitlyOff && (
          suggestionReasoning === true
          || typeof suggestionReasoning === 'object'
          || (reasoningCapability !== undefined && reasoningCapability !== 'none' && reasoningCapability !== 'prompt-only')
        );
        // Keep 160 output tokens when thinking is off; when thinking is active, avoid starving
        // text output or shrinking Anthropic native-budget thinking.budget_tokens (< 1024 -> 400).
        const suggestionMaxOutputTokens = !reasoningActive
          ? 160
          : reasoningCapability === 'native-budget'
            ? recorded.options.maxOutputTokensOverride
            : Math.max(2048, recorded.options.maxOutputTokensOverride ?? 0);
        const operationId = `suggestion_${randomUUID()}`;
        const result = await runWithProviderRequestObserver(
          (fact) => deps.executionFacts.provider(sessionId, { kind: 'operation', operation: 'session.suggestion', operationId }, fact),
          () => runWithProviderRequestAbortSignal(controller.signal, () => withProviderRequestCredential(
            recorded.provider,
            'next_step_suggestion',
            controller.signal,
            (activeSignal) => recorded.provider.stream(
              suggestionMessages,
              [...recorded.tools],
              recorded.system,
              suggestionReasoning,
              {
                ...recorded.options,
                ...(suggestionMaxOutputTokens !== undefined
                  ? { maxOutputTokensOverride: suggestionMaxOutputTokens }
                  : {}),
                messageCacheBreakpoint: recorded.messages.length > 0 ? recorded.messages.length : 'none',
                singleAttempt: true,
                ...(activeSignal !== undefined ? { signal: activeSignal } : {}),
              },
              activeSignal,
            ),
          )),
        );
        if (controller.signal.aborted || deps.isClosed()) return;
        if (productQueue.list(sessionId).length > 0 || activeRunBySession.has(sessionId)) return;
        const rawText = result.textBlocks.map(block => block.text).join('\n');
        const suggestionText = sanitizeNextStepSuggestion(rawText);
        if (!suggestionText) return;
        suggestionTracker.set(sessionId, { text: suggestionText, runId });
        deps.sessionViews.changed(sessionId, true);
      } catch (error: unknown) {
        // Fail open: the input box just stays empty. A newer input or closing cancels on purpose.
        if (timedOut) return;
        const cancelled = controller.signal.aborted || deps.isClosed();
        emitKodaXDiagnostic({
          source: 'runtime.next-step-suggestion',
          level: cancelled ? 'debug' : 'warn',
          message: cancelled ? 'Next-step suggestion was cancelled.' : 'Next-step suggestion generation failed.',
          detail: { sessionId, runId, error: normalizeError(error).message },
        });
      } finally {
        clearTimeout(timeout);
        if (timedOut) {
          emitKodaXDiagnostic({
            source: 'runtime.next-step-suggestion',
            level: 'warn',
            message: `Next-step suggestion timed out after ${SUGGESTION_TIMEOUT_MS} ms.`,
            detail: { sessionId, runId },
          });
        }
        if (activeSuggestionControllers.get(sessionId) === controller) {
          activeSuggestionControllers.delete(sessionId);
        }
      }
    })();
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
      && executorPromiseSettled(record)
      && phaseContinuesQueue
      && !deps.isClosed()
    ) {
      void drainProductInputs(record.sessionId).catch((error: unknown) => emitKodaXDiagnostic({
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
    if (temporary && !executorPromiseSettled(record)) return result;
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
    if (temporary) {
      // A client still watching the Session may still read its items, so it
      // goes when the last one stops watching. Without one, the Run's result
      // waits for the deletion and carries its failure.
      const watched = deps.sessionViews.isObserved(record.sessionId);
      const completion = deps.sessionViews.unobserved(record.sessionId)
        .then(() => deps.deleteTemporarySession(record.sessionId))
        .then(() => result);
      // Keep a failed deletion visible even when the submitting client detached.
      const observed = record.start === undefined || watched ? completion : record.result;
      void observed.catch((error: unknown) => emitKodaXDiagnostic({
        source: "runtime.temporary-session",
        level: "error",
        message: `Temporary Session cleanup failed: ${record.sessionId}`,
        detail: normalizeError(error),
      }));
      resolveRunStart(record, watched ? result : completion);
    } else {
      resolveRunStart(record, result);
    }
    runSettlementCleanupStep(record, "terminal-record pruning", () => {
      pruneTerminalRuns(deps.runs);
    });
    runSettlementCleanupStep(record, "queued-Run admission", () => {
      if (record.independentActorRef === undefined) drainNext(record.sessionId);
    });
    if (!temporary) maybeDrainProductQueue(record);
    // After the user's queued input, which takes the Session first when it may continue.
    if (!temporary && record.independentActorRef === undefined && executorPromiseSettled(record)) {
      runSettlementCleanupStep(record, "child mail hand-off", () => moveRootMailToWakes(record.sessionId));
      wakeSessionSoon(record.sessionId);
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
      if (publishRunUpdate(record)) {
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
    try { result = applyRunFailureFact(record, failure); }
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
        } else finishRecoveredUnconfirmedRun(record);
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
            if (phaseChanged || countChanged) publishRunUpdate(record);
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
      const failureDetail = runtimeCancellationFailureDetail();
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
    if (value.tokenLimitReached === true) {
      return {
        code: "token_limit",
        effectOutcome: "known",
        message: RUNTIME_TOKEN_LIMIT_STOP_REASON,
      };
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

  const cancelRun = (
    record: RuntimeRunRecord,
    reason: string,
    drain: boolean,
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
    const cancellationDetail = runtimeCancellationFailureDetail();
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
      publishRunUpdate(record);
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
      message: cancellationDetail.safeMessage,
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
      drainNext(record.sessionId);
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

  const launchRecord = (record: RuntimeRunRecord): void => {
    if (!record.start || deps.isClosed()) {
      cancelRun(record, "runtime closed", false);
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
    const authoritative = saveRunStatusSafely(
      deps.bus,
      deps.persistence,
      record,
      startedStatus,
    );
    if (authoritative === undefined) {
      releaseActiveRun(record);
      throw new Error(`Failed to persist running Runtime run: ${record.runId}`);
    }
    if (authoritative !== startedStatus) {
      applyAuthoritativeRunStatus(record, authoritative);
      releaseActiveRun(record);
      throw createRuntimeConflictError(
        `Runtime run already exists: ${record.runId}`,
        record.sessionOrder,
      );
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
      onContextRecoveryChanged: () => { publishRunUpdate(record); },
      onEffectiveConfigChanged: () => { publishRunUpdate(record); },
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
        publishRunUpdate(record);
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
        publishRunUpdate(record);
      },
      onMidTurnUserMessages: (queuedMessageIds, queuedMessageEntryIds) => {
        outputInputId = deliverInterruptInputs(record, queuedMessageIds, queuedMessageEntryIds) ?? outputInputId;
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
      backgroundShells: backgroundShellsOf(record.sessionId),
      schedules: schedulesFor(record),
      sessionMessages: sessionMessagesFor(record),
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
        const woken = await joinSessionWakes(record, persist);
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
        let materialized: readonly import('@kodax-ai/agent').QueuedMessage[] | undefined;
        const consumed = await productQueue.consumePlainBatch(record.sessionId, record.runId, async inputs => {
          materialized = await materializeQueuedVisualInputs(record.sessionId, inputs);
          const saved = await deps.sessionAdmission.loadExecutable(record.sessionId);
          const receipts = runtimeVisualDeliveryRecords(saved, record.sessionId, inputs.flatMap(input => input.inputId ? [input.inputId] : []), record.runId);
          if (receipts.length && !await deps.sessionManager.storage.appendSessionRecords?.(record.sessionId, receipts)) {
            throw new Error('Visual input delivery receipt could not be committed.');
          }
          await persist(materialized);
        }, record.productExecutionKey, record.origin?.principalId, async (input, execution) => {
          try {
            let resolved = await resolveProductExecution(input, execution, record.abortController?.signal);
            // What the Session binds now; with other leases or a default Skill, the input waits for a Run of its own.
            if (resolved?.refresh !== undefined) resolved = await resolved.refresh();
            if (record.abortController?.signal.aborted) return false;
            assertExecutionWorkMode(resolved?.profile?.requiredWorkMode, record.workMode ?? 'coding');
            if (resolved?.defaultSkill !== undefined || resolved?.key !== record.productExecutionKey) {
              productQueue.deferToRunBoundary(record.sessionId, input.inputId);
              return false;
            }
            return true;
          } catch (error: unknown) {
            if (record.abortController?.signal.aborted) return false;
            if (blockQueuedInput(record.sessionId, input.inputId, error)) return false;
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
    stopAtTimeLimit(record, managedResult);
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

  const startRecord = (
    record: RuntimeRunRecord,
  ): { readonly error: unknown } | undefined => {
    try {
      launchRecord(record);
      return undefined;
    } catch (error) {
      const failure = captureRunFailureFact(record, error);
      record.capturedExecutorFailure = failure;
      void awaitActorFinalization(record)
        .then((actorHealth) => {
          if (actorHealth.state === "unknown") {
            record.unconfirmedFailure = failure;
            finishUnconfirmedRun(record, unknownActorSettlementResult(record));
            return;
          }
          finishRun(record, applyRunFailureFact(record, failure));
        })
        .catch((settlementError: unknown) => {
          finishRunSettlementFailure(record, settlementError);
        });
      return { error };
    }
  };

  const drainNext = (sessionId: string): void => {
    if (stoppingSessions.has(sessionId)) return;
    const queue = queueBySession.get(sessionId);
    if (!queue || queue.length === 0 || activeRunBySession.has(sessionId))
      return;
    const nextRunId = queue.shift();
    if (queue.length === 0) queueBySession.delete(sessionId);
    if (!nextRunId) return;
    const next = deps.runs.get(nextRunId);
    if (!next || next.phase !== "queued") {
      drainNext(sessionId);
      return;
    }
    startRecord(next);
  };

  const enqueue = (record: RuntimeRunRecord): void => {
    const status = statusFromRecord(record);
    const authoritative = saveRunStatusSafely(
      deps.bus,
      deps.persistence,
      record,
      status,
    );
    if (authoritative === undefined) {
      throw new Error(`Failed to persist queued Runtime run: ${record.runId}`);
    }
    if (authoritative !== status) {
      applyAuthoritativeRunStatus(record, authoritative);
      throw createRuntimeConflictError(
        `Runtime run already exists: ${record.runId}`,
        record.sessionOrder,
      );
    }
    const queue = queueBySession.get(record.sessionId) ?? [];
    queue.push(record.runId);
    queueBySession.set(record.sessionId, queue);
    deps.bus.emit("run.queued", status, {
      sessionId: record.sessionId,
      runId: record.runId,
    });
    // The predecessor may finish while admission awaits storage or settings.
    drainNext(record.sessionId);
  };

  const publishRunUpdate = (record: RuntimeRunRecord): boolean => {
    const status = statusFromRecord(record);
    const authoritative = saveRunStatusSafely(
      deps.bus,
      deps.persistence,
      record,
      status,
    );
    if (authoritative === undefined) return false;
    if (authoritative !== status) {
      applyAuthoritativeRunStatus(record, authoritative);
      return false;
    }
    deps.bus.emit("run.updated", status, {
      sessionId: record.sessionId,
      runId: record.runId,
      ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    });
    return true;
  };

  const deliverInterruptInputs = (
    record: RuntimeRunRecord,
    queuedMessageIds: readonly string[],
    queuedMessageEntryIds: Readonly<Record<string, string>> | undefined,
  ): string | undefined => {
    const queuedByMessageId = new Map<string, RuntimeInterruptInputRecord>();
    for (const input of record.interruptInputs) {
      if (input.state === "queued" && input.queueMessageId !== undefined) {
        queuedByMessageId.set(input.queueMessageId, input);
      }
    }
    const delivered: RuntimeInterruptInputRecord[] = [];
    const seen = new Set<string>();
    for (const messageId of queuedMessageIds) {
      if (seen.has(messageId)) continue;
      seen.add(messageId);
      const input = queuedByMessageId.get(messageId);
      if (input !== undefined) delivered.push(input);
    }
    if (delivered.length === 0) return;
    const deliveredAt = new Date().toISOString();
    const deliveries = delivered.map((record) => {
      if (record.input === undefined) {
        throw new Error(
          `Runtime interrupt input is unavailable: ${record.inputId}`,
        );
      }
      const entryId = record.queueMessageId === undefined
        ? undefined
        : queuedMessageEntryIds?.[record.queueMessageId];
      if (typeof entryId !== "string" || entryId.length === 0) {
        throw new Error(
          `Runtime interrupt input is missing its canonical entry reference: ${record.inputId}`,
        );
      }
      const eventInput: RuntimeDeliveredInterruptInput = {
        inputId: record.inputId,
        afterRunId: record.afterRunId,
        input: record.input,
        queuedAt: record.queuedAt,
        deliveredAt,
        entryId,
        ...(record.origin !== undefined ? { origin: record.origin } : {}),
      };
      return { record, entryId, eventInput };
    });
    const scope = {
      sessionId: record.sessionId,
      runId: record.runId,
      ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    };
    deps.bus.emitCommitted(
      "run.input.delivered",
      { inputs: deliveries.map((delivery) => delivery.eventInput) },
      scope,
      () => {
        for (const delivery of deliveries) {
          delivery.record.state = "delivered";
          delivery.record.deliveredAt = deliveredAt;
          delivery.record.entryId = delivery.entryId;
          delete delivery.record.queueMessageId;
          productQueue.markSubmitted(record.sessionId, delivery.record.inputId);
        }
      },
    );
    publishRunUpdate(record);
    return delivered.at(-1)?.inputId;
  };

  const settingsSubscription = deps.settingsOwner.subscribe(
    (sessionId, current, patch) => {
      const config = readRuntimeConfig(path.join(deps.defaultConfigHome, "config.json"));
      for (const record of deps.runs.values()) {
        if (
          record.sessionId !== sessionId ||
          (record.phase !== "queued" && !isActiveRunPhase(record.phase))
        )
          continue;
        const settings = resolveEffectiveRuntimeSessionSettings(config, current.value, record.productSession === true);
        const priorSelection = JSON.stringify([record.provider, record.model, record.reasoning,
          record.start?.options.effort, record.start?.options.thinking]);
        // Low-level queued Runs have already captured model selection. Product
        // inputs do not create a Run until consumption, when settings are read.
        if (record.phase !== "queued" && "provider" in patch) {
          record.provider = settings.provider ?? deps.defaultProvider ?? record.provider;
          record.sessionControl?.setProvider(record.provider);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, provider: record.provider };
          if (record.start) record.start = { ...record.start, options: { ...record.start.options, provider: record.provider } };
        }
        if (record.phase !== "queued" && "model" in patch) {
          record.model = settings.model;
          record.sessionControl?.setModel(record.model);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, model: record.model };
          if (record.start) {
            record.start.options.model = record.model;
            record.start.options.modelOverride = record.model;
          }
        }
        if (record.phase !== "queued" && ("reasoningMode" in patch || "effort" in patch || "thinking" in patch
          || "permissionMode" in patch || "planModeEffort" in patch)) {
          record.reasoning = settings.reasoningMode;
          const reasoning = { effort: settings.effort, thinking: settings.thinking };
          record.sessionControl?.setReasoning(record.reasoning, reasoning);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, reasoning: record.reasoning };
          if (record.start) Object.assign(record.start.options, reasoning, { reasoningMode: record.reasoning });
        }
        // rc.1 fix: text-mutation approvals are keyed to the permission
        // mode that granted them; a mode change revokes them.
        if (record.permissionMode !== settings.permissionMode) record.trustedTextApprovals?.clear();
        record.permissionMode = settings.permissionMode;
        record.autoModeClassifierModel = settings.autoModeClassifierModel;
        publishRunUpdate(record);
        if (priorSelection !== JSON.stringify([record.provider, record.model, record.reasoning,
          record.start?.options.effort, record.start?.options.thinking])) {
          record.contextRecoveryRevision = (record.contextRecoveryRevision ?? 0) + 1;
          record.resumeContextCapacity?.();
        }
      }
    },
  );

  const assertRunRecordAccess = async (
    record: RuntimeRunRecord,
    useCachedTerminalAdmission = false,
  ): Promise<void> => {
    const admitted = record.admittedSessionContext;
    if (
      record.ownedByRuntime
      && admitted !== undefined
      && (useCachedTerminalAdmission || !isTerminalRunPhase(record.phase))
    ) {
      deps.sessionAdmission.assertCachedIdentity(record.sessionId, {
        surface: admitted.runtimeInfo?.surface,
        profileId: admitted.runtimeInfo?.profileId,
      });
      return;
    }
    await deps.sessionAdmission.assertRunAccess(record.sessionId);
  };

  const assertContinuationTarget = (
    record: RuntimeRunRecord,
    sessionId: string,
  ): void => {
    if (record.sessionId !== sessionId) {
      throw new Error(
        `Runtime continuation target ${record.runId} does not belong to session ${sessionId}`,
      );
    }
    const awaitingSettlement =
      record.phase === "unknown"
      && !record.terminalEmitted;
    if (
      !isActiveRunPhase(record.phase)
      && record.phase !== "queued"
      && !awaitingSettlement
    ) {
      throw new RuntimeContinuationStaleError(record.runId);
    }
  };

  const immediateInputRunId = (sessionId: string, inputId: string): string => {
    // The input's address in the Run store, which outlives a Host restart: the
    // same input submitted again finds its Run there instead of starting another.
    const key = JSON.stringify([sessionId, inputId]);
    return `run_${createHash("sha256").update(key).digest("hex")}`;
  };
  const findAcceptedInput = (sessionId: string, inputId: string): RuntimeRunStatus | undefined => {
    const runId = immediateInputRunId(sessionId, inputId);
    const record = deps.runs.get(runId);
    const status = record === undefined
      ? deps.persistence.loadRunStatus(runId)?.status
      : statusFromRecord(record);
    return status?.sessionId === sessionId && status.productInput?.inputId === inputId ? status : undefined;
  };

  const startRun = async (
    input: RuntimeStartRunInput,
    operation: RuntimeRunInputOperation,
    recovery?: { readonly persisted: PersistedRuntimeRunStatus; readonly data: RuntimeGenerationRecovery;
      readonly workMode: ReturnType<typeof resolveWorkMode>;
      readonly toolMode: ReturnType<typeof resolveToolMode>;
      readonly initialSuspensionMessages?: readonly KodaXMessage[] },
    sideWake = false,
  ): Promise<RuntimeRunHandle> => {
    deps.ensureOpen();
    clearSessionSuggestion(input.sessionId);
    let trustedInput = input as RuntimeTrustedStartRunInput;
    // Read before an execution binding rebuilds the input from the fields it knows.
    const wake = trustedInput.wake;
    const typedByUser = trustedInput.productInput !== undefined && input.options?.toolInvocation === undefined;
    const execution = currentProductExecution();
    if (input.inputId !== undefined && (!input.inputId.trim() || input.options?.toolInvocation === undefined || typeof input.prompt !== 'string' || !input.prompt.trim())) {
      throw new Error('A tool inputId requires a tool invocation and nonempty raw prompt.');
    }
    if (input.options?.context?.prompt !== undefined) assertKodaXPromptSpec(input.options.context.prompt);
    if (
      input.options?.maxDurationMs !== undefined
      || input.options?.maxTokens !== undefined
      || input.options?.wrapUpOnLastIter !== undefined
    ) {
      parseRunOptions({
        budget: {
          ...(input.options.maxDurationMs !== undefined ? { maxDurationMs: input.options.maxDurationMs } : {}),
          ...(input.options.maxTokens !== undefined ? { maxTokens: input.options.maxTokens } : {}),
          ...(input.options.wrapUpOnLastIter !== undefined ? { wrapUpOnLastIter: input.options.wrapUpOnLastIter } : {}),
        },
      });
    }
    const productInput = trustedInput.productInput ?? (input.inputId === undefined ? undefined : {
      sessionId: input.sessionId, inputId: input.inputId, text: input.prompt!,
    });
    const inputDigest = productInput === undefined
      ? undefined
      : input.options?.toolInvocation === undefined
        ? inputIntentDigest(productInput, productExecutionIntentKey(execution))
        : createHash('sha256').update(JSON.stringify([inputIntentDigest(productInput, productExecutionIntentKey(execution)), input.options.toolInvocation])).digest('hex');
    if (productInput !== undefined) {
      const accepted = findAcceptedInput(input.sessionId, productInput.inputId);
      if (accepted !== undefined) {
        if (accepted.productInput?.digest !== inputDigest) {
          throw createRuntimeConflictError("Input ID already belongs to a different intent.", 0);
        }
        return {
          sessionId: accepted.sessionId,
          runId: accepted.runId,
          result: deps.runs.get(accepted.runId)?.result ?? Promise.resolve(resultFromStatus(accepted)),
        };
      }
      if (activeRunBySession.has(input.sessionId)) {
        // Reached from a direct immediate submit and from the queue drain;
        // the wording must hold for both.
        throw createRuntimeConflictError(
          "Session is busy; the input was not accepted for immediate execution.",
          0,
        );
      }
    }
    const runId = recovery?.persisted.status.runId ?? (productInput === undefined
      ? trustedInput.trustedRunId ?? createRunId()
      : immediateInputRunId(input.sessionId, productInput.inputId));
    if (execution !== undefined) {
      if (execution.sessionId !== undefined && execution.sessionId !== input.sessionId) throw createRuntimeConflictError('Execution authorization belongs to another Session.', 0);
      input = await execution.bindRun(input, runId, deps.extensionRuntime(input.sessionId));
      trustedInput = input as RuntimeTrustedStartRunInput;
    }
    if (recovery) {
      const originalContext = recovery.data.start.options.context;
      input = { ...input, options: { ...input.options, executionBinding: recovery.data.start.options.executionBinding, context: { ...input.options?.context,
        agentProfile: originalContext?.agentProfile, taskVerification: originalContext?.taskVerification,
        prompt: originalContext?.prompt,
      } } };
      trustedInput = input as RuntimeTrustedStartRunInput;
    }
    const requiredAfterRunId = trustedInput.requiredAfterRunId;
    const requiredAfterRun =
      requiredAfterRunId === undefined
        ? undefined
        : getRecord(requiredAfterRunId);
    if (requiredAfterRun !== undefined) {
      assertContinuationTarget(requiredAfterRun, input.sessionId);
      await assertRunRecordAccess(requiredAfterRun);
    }
    const normalizedInput = normalizeRuntimeRunInput(
      input,
      deps.artifacts,
      operation,
    );
    deps.persistence.assertPendingInputsReadable(input.sessionId);
    let admittedSessionContext = requiredAfterRun?.admittedSessionContext;
    let hasWorkModeHistory = requiredAfterRun !== undefined;
    if (requiredAfterRun !== undefined && admittedSessionContext === undefined) {
      throw new RuntimeContinuationStaleError(requiredAfterRun.runId);
    }
    if (admittedSessionContext === undefined) {
      assertSessionNotCompacting(input.sessionId);
      const session = await deps.sessionAdmission.loadExecutable(
        input.sessionId,
      );
      hasWorkModeHistory = sessionHasWorkModeHistory(session);
      await migrateLegacyWorkspaceSandboxRoots({
        session,
        sessionId: input.sessionId,
        sessionManager: deps.sessionManager,
      });
      admittedSessionContext = {
        gitRoot: session.gitRoot,
        ...(session.runtimeInfo !== undefined
          ? { runtimeInfo: structuredClone(session.runtimeInfo) }
          : {}),
      };
    }
    const config = readRuntimeConfig(path.join(deps.defaultConfigHome, "config.json"));
    const settings = resolveEffectiveRuntimeSessionSettings(
      config, (await deps.settingsOwner.read(input.sessionId)).value,
      trustedInput.productSession === true || productInput !== undefined);
    assertSessionSettingsAllowed(admittedSessionContext, settings);
    // The tool mode is a Session selection, so a Run never carries one of its own: a second
    // override layer would let a Run disagree with the mode its Session shows and locks.
    // A generation recovery is not an override; it re-admits the mode its own Run ran with.
    const { toolMode: _perRunToolMode, ...startOptions } = input.options ?? {};
    let options = buildEffectiveRuntimeOptions(
      { ...resolveExecutionConfig(toClientConfig(config)), extensionRuntime: deps.extensionRuntime(input.sessionId),
        ...(recovery === undefined ? startOptions : input.options) },
      settings,
      normalizedInput.inputArtifacts,
      admittedSessionContext,
    );
    // What the submitter asked for this Run is bound first and the policy of the
    // Session after it, so the entries of the Session stay in front and each
    // limit can only get lower. A Run that is continued already carries both.
    const ownOptions = parseRunOptions(trustedInput.productInput?.runOptions);
    if (ownOptions !== undefined) options = { ...applySessionPolicy(options, ownOptions), soleInput: true };
    // A stored policy this Host cannot read refuses the Run: an unread limit is not a lifted one.
    // A Run that is continued keeps its persona and prompt and takes only the limits of now.
    const sessionPolicy = parseSessionPolicy(admittedSessionContext.runtimeInfo?.policy);
    options = applySessionPolicy(options, recovery === undefined ? sessionPolicy : sessionPolicyLimits(sessionPolicy));
    // The Host's limit is bound last, so neither the Run nor its Session can lift it.
    const hostTools = deps.hostToolCeiling?.();
    if (hostTools !== undefined) options = applySessionPolicy(options, { tools: hostTools });
    const side = deps.persistence.sideChats.get(input.sessionId);
    if (side) {
      const allowed = ['read', 'glob', 'grep', 'send_to_parent'];
      const excluded = [...getAllRegisteredTools(), ...listRunScopedTools(options.extensionRuntime)]
        .filter(tool => !allowed.includes(tool.name)).map(tool => tool.name);
      if ((!productInput && !recovery?.persisted.status.productInput) || options.toolInvocation || trustedInput.prepare ||
          trustedInput.workflow || trustedInput.commandInput) throw new Error('Side conversations accept chat input only.');
      const requester = trustedInput.origin;
      const extensionRuntime = sideToolRuntime((callId, content, wake) => deps.sessionOperations.run(side.parent, async () => {
        const sender = deps.runs.get(runId);
        if (!sender || !isActiveRunPhase(sender.phase) || sender.stop || sender.abortController?.signal.aborted) throw new Error('Side run has ended.');
        execution?.assertAdmission?.();
        const parent = await deps.sessionAdmission.loadExecutable(side.parent);
        const binding = deps.persistence.sideChats.get(side.id);
        if (!binding) throw new Error('This side chat no longer exists. Message was not sent.');
        if (!sideCanDeliver(binding, await fullSideLineage(deps.sessionManager, side.parent, parent.lineage))) throw new Error('Parent history has changed. Message was not sent.');
        const activeId = activeRunBySession.get(binding.parent);
        const active = activeId ? getRecord(activeId) : undefined;
        if (active && !sameRequester(active.origin, requester)) throw new Error('Parent run belongs to a different principal.');
        const id = JSON.stringify([runId, callId]);
        let letter = binding.letters.find(l => l.id === id);
        if (letter && (letter.content !== content || letter.wake !== wake)) throw new Error('Conflicting side message retry.');
        if (!letter) {
          const rejection = sideLetterRejection(binding, content);
          if (rejection) throw new Error(rejection);
          letter = { id, content, wake, principalId: requester?.principalId,
            ...(requester?.subject !== undefined ? { subject: requester.subject } : {}) };
          deps.persistence.sideChats.save({ ...binding, letters: [...binding.letters, letter] });
          if (active) active.pendingSideReport = true;
          deps.sessionViews.changed(binding.parent, true);
          deps.sessionViews.changed(binding.id, true);
        }
        const receipt = { messageId: id, text: content, state: letter.deliveredRunId ? 'delivered' : 'queued' };
        if (!wake || active || letter.deliveredRunId) return receipt;
        const wakeRunId = 'run_' + createHash('sha256').update('side-wake:' + id).digest('hex');
        if (deps.persistence.loadRunStatus(wakeRunId)) return { ...receipt, wakeRunId };
        // A scoped lease belongs to its original Session. A fresh binding
        // for such a parent must come from its own client on the next run.
        const previous = [...deps.runs.values()].filter(r => r.sessionId === binding.parent)
          .sort((a, b) => b.sessionOrder - a.sessionOrder)[0];
        const previousStatus = previous ? (deps.persistence.loadRunStatus(previous.runId)?.status ?? statusFromRecord(previous)) : deps.persistence.loadRunStatuses()
          .map(r => r.status).filter(r => r.sessionId === binding.parent)
          .sort((a, b) => (b.sessionOrder ?? 0) - (a.sessionOrder ?? 0))[0];
        const pending = await Promise.all([deps.permissions.service.listPending({ sessionId: binding.parent }),
          deps.userInputs.service.listPending({ sessionId: binding.parent })]);
        if (pending.some(items => items.length) || previousStatus?.stop ||
          !previousStatus || !previousStatus.sideWakeWithHostDefaults || !sameRequester(previousStatus.origin, requester) ||
          (execution && !execution.defaultForSession)) {
          return { ...receipt, reason: 'Waiting for the next authorized parent run.' };
        }
        try {
          const parentInput: RuntimeTrustedStartRunInput = { sessionId: binding.parent, trustedRunId: wakeRunId,
            prompt: 'The side agent asked this session to resume to consider its report.', productSession: true,
            origin: trustedInput.origin };
          const handle = await withProductExecution(execution?.defaultForSession?.(binding.parent),
            () => startRun(parentInput, 'runtime.runs.start', undefined, true));
          return { ...receipt, wakeRunId: handle.runId };
        } catch (error) {
          return { ...receipt, reason: normalizeError(error).message };
        }
      }), options.extensionRuntime);
      // A side chat runs without Actors: actor control and the workflow host attach only to 'ama' Run options.
      const { agentMode: _parentMode, ...sideOptions } = options;
      options = { ...sideOptions, extensionRuntime, workMode: 'coding', toolMode: 'direct', context: { ...options.context,
        systemPromptOverride: SIDE_INSTRUCTIONS,
        toolVisibilityPolicy: createExecutionToolPolicy({ tools: allowed }, options.context?.toolVisibilityPolicy),
        excludeTools: [...new Set([...(options.context?.excludeTools ?? []), ...excluded])],
      } };
    }
    if (recovery) options = { ...options, session: { ...options.session, generationCheckpoint: recovery.data.checkpoint } };
    await protectRuntimeWorkflowProject(options.context?.executionCwd);
    assertExecutionWorkMode(options.executionWorkMode, resolveWorkMode(options));
    const selectedWorkMode = resolveWorkMode(options);
    if (recovery && (selectedWorkMode !== recovery.workMode || resolveToolMode(options) !== recovery.toolMode)) {
      throw createRuntimeConflictError('Generation recovery must retain the admitted Run mode.', recovery.persisted.revision);
    }
    // Continuing a verified old Run does not select a mode for its Session.
    // Keep the missing legacy marker so another checkpoint can recover too.
    const legacyRecovery = recovery !== undefined && admittedSessionContext.runtimeInfo?.workModeLocked === undefined;
    if (!legacyRecovery && selectedWorkMode !== (settings.workMode ?? 'coding')) {
      assertWorkModeUnchanged(
        recovery !== undefined || hasWorkModeHistory,
        settings.workMode ?? 'coding', selectedWorkMode,
      );
    }
    await assertWorkModeAvailable(options);
    // A Host-started Script cell is refused before its Run exists, not failed after it starts.
    if (options.toolInvocation?.name === 'script_exec') {
      parseScriptInvocationInput(options.toolInvocation.input);
      await assertScriptExecutorAvailable();
    }
    if (trustedInput.productSession === true || productInput !== undefined) {
      // Product Runs use the same Host-owned directory as declarative starts.
      options.workflowRunsBaseDir = path.join(deps.defaultConfigHome, 'workflow-runs',
        workflowRunsProjectKey(options.context?.gitRoot ?? admittedSessionContext.gitRoot ?? process.cwd()));
      const concurrency = isRecord(config.workflow) ? config.workflow.maxConcurrency : undefined;
      if (typeof concurrency === 'number' && Number.isInteger(concurrency) && concurrency > 0) {
        options.workflow = { maxConcurrency: concurrency };
      }
      const workflowHostPolicy = withConfiguredWorkflowLimits(options.workflowHostPolicy, config.workflow);
      if (workflowHostPolicy !== undefined) options.workflowHostPolicy = workflowHostPolicy;
    }
    const actorSession = await deps.actorRegistry.forSession(
      input.sessionId,
      options.maxConcurrentThreadsPerSession,
    );
    const queuesBehindDurabilityRepair =
      requiredAfterRun?.phase === "unknown"
      && requiredAfterRun.actorDurabilityFailure !== undefined
      && !requiredAfterRun.terminalEmitted;
    const warnings = recovery ? [] : retiredRunInputWarnings(input);
    for (const message of warnings) emitKodaXDiagnostic({ source: "runtime.runs.start", level: "warn", message });
    if (actorSession !== undefined) {
      const observedHealth = actorSession.health();
      const health = observedHealth.state === "recovering"
        ? await deps.waitForActorHealthResolution(
            input.sessionId,
            observedHealth,
          )
        : observedHealth;
      if (health.state === "unknown" && !queuesBehindDurabilityRepair) {
        const stalled = deps.sessionRecoveries.get(input.sessionId)?.state === "stalled";
        throw Object.assign(
          new Error(stalled
            ? "The Session's Actor repair has run past its time limit; it keeps retrying, and the Session takes Runs again once it succeeds."
            : health.message
              ?? "Actor settlement persistence is unknown; the Session cannot start another Run.",
          ),
          {
            code: stalled ? "recovery_stalled" as const : health.code ?? "actor_settlement_not_persisted",
            retryable: false as const,
          },
        );
      }
    }
    const provider = options.provider ?? deps.defaultProvider ?? (trustedInput.workflow ? KODAX_DEFAULT_PROVIDER : undefined);
    if (!provider) {
      throw new Error(
        "runtime.runs.start requires input.options.provider or runtime defaultProvider",
      );
    }
    if (
      trustedInput.providerCredential !== undefined &&
      trustedInput.providerCredentialProvider !== undefined &&
      trustedInput.providerCredentialProvider !== provider
    ) {
      throw createRuntimeCredentialUnavailableError(
        `Credential lease is bound to ${trustedInput.providerCredentialProvider}, not ${provider}.`,
      );
    }
    const providerCredentialScope = trustedInput.providerCredentialAccess === undefined
      ? undefined
      : createProviderCredentialLeaseScope(trustedInput.providerCredentialAccess);
    if (
      providerCredentialScope !== undefined
      && !providerCredentialScope.allowedProviders.includes(provider)
    ) {
      providerCredentialScope.close("primary Provider is not authorized");
      throw createRuntimeCredentialUnavailableError(
        `Credential lease does not allow the selected Provider ${provider}.`,
      );
    }
    const model =
      options.modelOverride ??
      options.model ??
      (capturedSessionDefaults(settings) === undefined ? deps.defaultModel : undefined) ??
      resolveProviderModelDescriptors(provider)[0]?.id;
    const autoReviewPolicy = runtimeAutoReviewPolicy(
      readRuntimeConfig(path.join(deps.defaultConfigHome, "config.json")),
    );
    const execPolicyProjectRoot = path.resolve(
      options.context?.gitRoot ?? admittedSessionContext.gitRoot,
    );
    const trustProjectExecPolicy = deps.execPolicy?.trustedProjectRoots?.some((root) =>
      isSameFilesystemPath(root, execPolicyProjectRoot)
    ) === true;
    const projectExecPolicyPath = path.join(
      execPolicyProjectRoot,
      ".kodax",
      "exec-policy.jsonc",
    );
    const trustedProjectExecPolicySnapshotPath = trustProjectExecPolicy
      && fs.existsSync(projectExecPolicyPath)
      ? projectExecPolicyPath
      : undefined;
    const execPolicy = await loadExecPolicy({
      userConfigDir: deps.defaultConfigHome,
      projectRoot: execPolicyProjectRoot,
      trustProjectPolicy: trustProjectExecPolicy,
      adminRules: deps.execPolicy?.adminRules,
    });
    if (deps.runs.has(runId) && !recovery)
      throw createRuntimeConflictError(
        `Runtime run already exists: ${runId}`,
        0,
      );
    // Install the Runtime-owned Auto seam for every Run. Construction stays
    // lazy, so Full Access pays no reviewer cost, while a live Full -> Auto
    // profile change can still review the next proven host boundary.
    if (
      options.guardrails?.some(
        (guardrail) =>
          guardrail.kind === "tool" && guardrail.name === "auto-mode",
      )
    ) {
      throw new Error(
        "Runtime owns the auto-mode guardrail for shared Session permission state.",
      );
    }
    const autoModeGuardrail = createRuntimeSessionAutoModeGuardrail({
      runId,
      sessionId: input.sessionId,
      provider,
      model,
      autoReviewPolicy,
      administratorPolicy: deps.autoReview?.administratorPolicy,
      modelGuidance: deps.autoReview?.modelGuidance,
      options,
      permissions: deps.permissions,
      cache: autoModeGuardrails,
      states: autoModeStates,
      settingsOwner: deps.settingsOwner,
      configHome: deps.defaultConfigHome,
      getRecord: () => deps.runs.get(runId),
      onPhase: (record, phase) => {
        if (
          record.terminalEmitted
          || record.phase === "unknown"
          || record.stop?.state === "unknown"
          || record.phase === phase
        ) {
          return;
        }
        record.phase = phase;
        publishRunUpdate(record);
      },
    });
    await autoModeGuardrail.prepare?.();
    execution?.assertAdmission?.();
    trustedInput.assertAdmission?.();
    const effectiveOptions: RuntimeKodaXOptions = {
      ...options,
      guardrails: [...(options.guardrails ?? []), autoModeGuardrail],
    };
    const startedAt = recovery?.persisted.status.startedAt ?? new Date().toISOString();
    let resolveResult: (result: RuntimeRunResult | PromiseLike<RuntimeRunResult>) => void = () => undefined;
    const result = new Promise<RuntimeRunResult>((resolve) => {
      resolveResult = resolve;
    }).then(withoutRuntimeSessionSnapshot);
    if (requiredAfterRun !== undefined) {
      assertContinuationTarget(requiredAfterRun, input.sessionId);
    }
    const sessionOrder = recovery?.persisted.status.sessionOrder ?? deps.persistence.nextSessionOrder(input.sessionId);
    const isQueued =
      requiredAfterRun !== undefined || activeRunBySession.has(input.sessionId)
      || stoppingSessions.has(input.sessionId);
    const runWorkspaceRoot =
      options.context?.gitRoot ??
      options.context?.executionCwd ??
      admittedSessionContext?.runtimeInfo?.workspaceRoot ??
      admittedSessionContext?.gitRoot;
    const {
      writableRoots: runWritableRoots,
      readOnlyRoots: runReadOnlyRoots,
    } = usableSessionRoots(settings, runWorkspaceRoot);
    const record: RuntimeRunRecord = {
      ...(wake?.ids.some(id => id.startsWith('schedule:')) ? { startedBySchedule: true as const } : {}),
      ...(typedByUser && !recovery ? { typedByUser: true as const } : {}),
      ...(input.options?.executionWorkMode === undefined ? {} : { requiredWorkMode: input.options.executionWorkMode }),
      ...(input.options?.executionBinding === undefined ? {} : { executionBinding: structuredClone(input.options.executionBinding) }),
      recoveryRequiresExtensionRuntime: input.options?.extensionRuntime !== undefined,
      ...(recovery ? { turnId: recovery.data.checkpoint.turnId,
        actorTurnBaseline: new Set(recovery.data.actorTurnBaseline),
        ...(recovery.persisted.status.productInput ? { productInput: recovery.persisted.status.productInput,
          canonicalInputId: recovery.persisted.status.productInput.inputId } : {}),
        ...(recovery.persisted.status.contextRecovery?.activeElapsedMs !== undefined
          ? { initialActiveElapsedMs: recovery.persisted.status.contextRecovery.activeElapsedMs }
          : {}),
        ...(recovery.initialSuspensionMessages && recovery.initialSuspensionMessages.length > 0
          ? { pendingSuspensionMessages: [...recovery.initialSuspensionMessages] }
          : {}) } : {}),
      productSession: trustedInput.productSession === true || productInput !== undefined,
      runId,
      sessionId: input.sessionId,
      ...(productInput !== undefined && inputDigest !== undefined
        ? { productInput: { inputId: productInput.inputId, digest: inputDigest } }
        : {}),
      phase: isQueued ? "queued" : "running",
      ...((execution?.key !== undefined || input.credential !== undefined || input.hostTools !== undefined
        || trustedInput.providerCredentialAccess !== undefined)
        ? { productExecutionKey: execution?.key ?? `runtime-bound:${runId}` } : {}),
      stage: isQueued ? "queued" : "executing",
      stageChangedAt: startedAt,
      startedAt,
      sessionOrder,
      ...(isQueued ? { queuedAt: startedAt } : {}),
      provider,
      ...(model !== undefined ? { model } : {}),
      ...(input.permissionBroker !== undefined
        ? { permissionBroker: input.permissionBroker }
        : {}),
      ...(settings.permissionMode !== undefined
        ? { permissionMode: settings.permissionMode }
        : {}),
      writableRoots: runWritableRoots,
      readOnlyRoots: runReadOnlyRoots,
      ...(settings.autoModeClassifierModel !== undefined
        ? { autoModeClassifierModel: settings.autoModeClassifierModel }
        : {}),
      ...(autoReviewPolicy !== undefined ? { autoReviewPolicy } : {}),
      execPolicyRules: execPolicy.rules,
      ...(execPolicy.errors.length > 0
        ? { execPolicyErrors: execPolicy.errors }
        : {}),
      ...(trustedProjectExecPolicySnapshotPath === undefined
        ? {}
        : { trustedProjectExecPolicySnapshotPath }),
      forcedPermissionCalls: new Set(),
      ...(options.reasoningMode !== undefined
        ? { reasoning: options.reasoningMode }
        : {}),
      mode: "managed_task",
      workMode: resolveWorkMode(options),
      ...((input as RuntimeTrustedStartRunInput).providerCredential !==
      undefined
        ? {
            providerCredential: (input as RuntimeTrustedStartRunInput)
              .providerCredential,
          }
        : {}),
      ...(providerCredentialScope !== undefined
        ? { providerCredentialScope }
        : {}),
      hadProviderCredential:
        (input as RuntimeTrustedStartRunInput).providerCredential !== undefined
        || providerCredentialScope !== undefined,
      ...((input as RuntimeTrustedStartRunInput).origin !== undefined
        ? { origin: (input as RuntimeTrustedStartRunInput).origin }
        : {}),
      ...(requiredAfterRunId !== undefined
        ? {
            continuation: {
              inputId: runId,
              afterRunId: requiredAfterRunId,
              delivery: "after_turn" as const,
              contentPreview: previewQueuedInput(normalizedInput.prompt),
            },
          }
        : {}),
      interruptInputs: recovery?.data.interruptInputs?.map(value => ({ ...value })) ?? [],
      onInterruptInputDropped: (inputId: string) => productQueue.markDropped(input.sessionId, inputId),
      ...((input.agentContext ?? deps.defaultAgentContext)
        ? { agentContext: input.agentContext ?? deps.defaultAgentContext }
        : {}),
      ...(actorSession ? { actorSession } : {}),
      admittedSessionContext,
      interruptInputOpen: false,
      result,
      start: {
        ...(trustedInput.commandInput !== undefined ? { commandInput: trustedInput.commandInput } : {}),
        ...(trustedInput.prepare ? { prepare: trustedInput.prepare } : {}),
        ...(trustedInput.workflow !== undefined ? { workflow: trustedInput.workflow } : {}),
        prompt: normalizedInput.prompt,
        inputArtifacts: normalizedInput.inputArtifacts,
        options: effectiveOptions,
        resolve: resolveResult,
      },
      terminalEmitted: false,
      ownedByRuntime: true,
    };
    const canonicalInputId = productInput?.inputId
      ?? (sideWake || wake || deps.sessionManager.storage.isDraft(input.sessionId) ? runId : undefined);
    let firstUserInputText: string | undefined;
    if (canonicalInputId !== undefined && !recovery) {
      const session = await deps.sessionAdmission.loadExecutable(input.sessionId);
      if (typedByUser && productInput !== undefined && isUntitledUserSession(session, input.sessionId)) {
        firstUserInputText = productInput.text;
      }
      const originalContent = buildPromptMessageContent(normalizedInput.prompt, effectiveOptions.context?.inputArtifacts);
      const visualInput = await prepareRuntimeVisualInput({ sessionId: input.sessionId, inputId: canonicalInputId,
        sessionsDir: deps.sessionManager.storage.getSessionsDir(), content: originalContent, session, runId,
        productIntentDigest: record.productInput?.digest, inputIds: trustedInput.productBatch });
      const content = visualInput.content;
      const savedInput = session.messages.find(message => messageConsumesInput(message, canonicalInputId));
      if (savedInput && JSON.stringify(savedInput.content) !== JSON.stringify(content)) {
        throw createRuntimeConflictError('Input ID already belongs to a different intent.', 0);
      }
      // A promotion write can fail after the canonical input is saved, before
      // its Run is registered. Retry that save without appending another input.
      const messages: KodaXMessage[] = savedInput ? session.messages : [...session.messages, {
        role: "user",
        content,
        inputId: canonicalInputId,
        ...(sideWake ? { _synthetic: true, _source: 'side-wake' } : {}),
        ...(wake ? { _synthetic: true, _source: SESSION_WAKE_SOURCE, inputIds: wake.ids, ...wake.fields } : {}),
        ...(trustedInput.productBatch ? { inputIds: trustedInput.productBatch } : {}),
        timestamp: startedAt,
      }];
      await deps.sessionManager.storage.save(input.sessionId, {
        ...session,
        messages,
        ...(visualInput.records.length ? { extensionRecords: [
          ...(session.extensionRecords ?? []).filter(record => !visualInput.records.some(next => next.id === record.id)), ...visualInput.records,
        ] } : {}),
        lineage: createSessionLineage(messages, session.lineage),
      });
      record.canonicalInputId = canonicalInputId;
    }
    // Promotion can fail after saving the input. Complete its settings write
    // before dispatch, including a later low-level Run on that durable Session.
    if (!deps.sessionManager.storage.isDraft(input.sessionId)) {
      await deps.settingsOwner.persistCurrent(input.sessionId);
    }
    if (record.mode === 'managed_task' || record.mode === 'coding') {
      const assertWritable = (): void => {
        if (deps.isClosed() || activeRunBySession.get(record.sessionId) !== record.runId
          || !isActiveRunPhase(record.phase) || record.stop !== undefined || record.abortController?.signal.aborted) {
          throw new Error('Goal mutation requires the active Run owner.');
        }
      };
      const pendingDescendantUsage = pendingGoalUsageBySession.get(record.sessionId) ?? new Map<string, number>();
      pendingGoalUsageBySession.set(record.sessionId, pendingDescendantUsage);
      record.goalRuntime = await buildSessionGoalRuntimeBinding({
        sessionId: record.sessionId,
        pendingDescendantUsage,
        storage: {
          load: id => deps.sessionManager.storage.load(id),
          ...(deps.sessionManager.storage.mutateLineage ? {
            mutateLineage: (id, mutation) => deps.sessionOperations.run(id, async () => {
              assertWritable();
              const found = await deps.sessionManager.storage.mutateLineage!(id, mutation);
              if (found) deps.sessionViews.changed(id, true);
              return found;
            }),
          } : {}),
        },
        hasPendingUserInput: () => productQueue.list(record.sessionId).length > 0,
        getPermissionMode: () => record.permissionMode,
        assertWritable,
      });
    }
    execution?.assertAdmission?.();
    trustedInput.assertAdmission?.();
    if (!legacyRecovery && selectedWorkMode !== (settings.workMode ?? 'coding')) {
      await deps.settingsOwner.update(input.sessionId,
        canonicalizeRuntimeSessionSettingsPatch({ workMode: selectedWorkMode }), undefined,
        updated => assertSessionSettingsAllowed(admittedSessionContext!, updated));
    }
    if (!legacyRecovery && admittedSessionContext.runtimeInfo?.workModeLocked !== true) {
      const mutateRuntimeInfo = deps.sessionManager.storage.mutateRuntimeInfo;
      if (!mutateRuntimeInfo) throw new Error('Session storage cannot persist the work mode lock.');
      const found = await mutateRuntimeInfo.call(deps.sessionManager.storage, input.sessionId, current => {
        const locked = { ...current, workModeLocked: true };
        admittedSessionContext.runtimeInfo = locked;
        return locked;
      });
      if (!found) throw new Error(`Session not found while locking work mode: ${input.sessionId}`);
    }
    if (trustedInput.productBatch) productQueue.submitBatch(input.sessionId, trustedInput.productBatch, runId);
    if (wake) wakeInbox.delivered(input.sessionId, wake.ids, true);
    // The user spoke: what a Stop or the limit held joins this turn at its first step.
    else if (productInput !== undefined && !recovery) wakeInbox.userInput(input.sessionId);
    if (recovery) {
      const saved = await deps.sessionAdmission.loadExecutable(input.sessionId);
      const pendingInputs = (deps.persistence.hasPendingInputs(input.sessionId)
        ? productQueue.snapshot(input.sessionId) : recovery.data.pendingInputs ?? [])
        .filter(value => !saved.messages.some(message => messageConsumesInput(message, value.input.inputId)));
      productQueue.validateRestore(pendingInputs);
      const pendingInterrupts = record.interruptInputs.filter(pending => pending.state === 'queued').map(pending => {
        if (saved.messages.some(message => messageConsumesInput(message, pending.inputId))) return { pending, normalized: undefined };
        // The Host stopped after committing this steer's withdrawal receipt but before the
        // Run checkpoint recorded the release; the receipt is the user's decision.
        if (productQueue.read(record.sessionId, pending.inputId)?.state === 'withdrawn') return { pending, withdrawn: true };
        if (!pending.input) throw new Error('Recovery input body is unavailable.');
        return { pending, normalized: normalizeRuntimeRunInput({ sessionId: record.sessionId, input: pending.input }, deps.artifacts, 'runtime.runs.submitInput') };
      });
      let commitInputs: (() => void) | undefined;
      try {
        deps.persistence.claimGenerationRecovery(runId, recovery.persisted.revision, () => {
          // A recovered root's pinned expert is not authority for queued new
          // turns. The original Main must rebind each intent for consumption.
          commitInputs = productQueue.prepareRestore(pendingInputs, recovery.data.start.options.executionBinding !== undefined);
        });
      } catch (error) {
        // The queue file may have committed before the owner file failed.
        // Keep those exact bodies visible, but do not install the failed lease.
        if (commitInputs) productQueue.restore(pendingInputs, true);
        throw error;
      }
      commitInputs!();
      for (const { pending, normalized, withdrawn } of pendingInterrupts) {
        if (withdrawn) { pending.state = 'terminal'; continue; }
        if (!normalized) { pending.state = 'delivered'; continue; }
        pending.queueMessageId = enqueueWithArtifacts({ sessionId: record.sessionId, inputId: pending.inputId,
          content: normalized.prompt, inputArtifacts: normalized.inputArtifacts, provider: record.provider,
          ...(record.model ? { model: record.model } : {}) });
      }
    }
    deps.runs.set(runId, record);
    if (isQueued) {
      enqueue(record);
    } else {
      const launchFailure = startRecord(record);
      if (launchFailure !== undefined) throw launchFailure.error;
    }
    if (firstUserInputText !== undefined) deps.onFirstUserInputAccepted?.(input.sessionId, firstUserInputText);

    return {
      runId,
      sessionId: input.sessionId,
      get turnId() {
        return record.turnId;
      },
      ...(warnings.length > 0 ? { warnings } : {}),
      result,
    };
  };

  const start = (
    input: RuntimeStartRunInput,
    operation: RuntimeRunInputOperation = "runtime.runs.start",
  ): Promise<RuntimeRunHandle> => {
    return deps.sessionOperations.run(
      input.sessionId,
      () => startRun(input, operation),
    );
  };

  // FEATURE_298 T37 — a queued Skill input is prepared Host-side at actual
  // consumption: the trusted registry expands it and mints the runtime
  // policy; unknown references fall back to the raw user text.
  const resolveSkillInput = async (sessionId: string, text: string,
    defaultSkill?: import('../client-host-authorization.js').RuntimeDefaultSkill, expectedSkill?: string, legacyExplicit = false) => {
    if (isSideId(sessionId)) {
      if (defaultSkill || expectedSkill || legacyExplicit) throw new Error('Side chat does not execute skills.');
      return undefined;
    }
    const references = [
      ...parseInlineSkillReferences(text).map((reference) => ({ ...reference, explicitSkillSyntax: true as const })),
      ...parseBareInlineSlashReferences(text).map((reference) => ({ ...reference, explicitSkillSyntax: false as const })),
    ].sort((left, right) => left.start - right.start);
    if (legacyExplicit) {
      const names = [...new Set(references.map(reference => reference.name))];
      if (names.length !== 1) throw Object.assign(new Error('Legacy queued Skill identity requires explicit confirmation.'), { code: 'default_skill_unavailable' });
      expectedSkill = names[0];
    }
    if (references.length === 0 && defaultSkill === undefined && expectedSkill === undefined) return undefined;
    const session = await deps.sessionAdmission.loadRequired(sessionId);
    const sessionPolicy = parseSessionPolicy(session.runtimeInfo?.policy);
    const allowedSkills = sessionPolicy?.skills;
    const settings = (await deps.settingsOwner.read(sessionId)).value;
    const projectRoot = resolveSessionPreparationRoot(session, settings);
    // Registry reads only: unknown slash tokens never manufacture a Skill
    // boundary, and queued input cannot execute hooks or dynamic commands.
    const known = [];
    for (const reference of references) {
      if (reference.explicitSkillSyntax && allowedSkills !== undefined && !allowedSkills.includes(reference.name)) {
        throw Object.assign(
          new Error(`Skill "${reference.name}" is not allowed by the current Session policy.`),
          { code: 'permission_denied' as const },
        );
      }
      const skill = await loadRuntimeSkill(projectRoot, reference.name, deps.defaultConfigHome);
      if (skill) {
        if (allowedSkills !== undefined && !allowedSkills.includes(skill.name)) {
          throw Object.assign(
            new Error(`Skill "${skill.name}" is not allowed by the current Session policy.`),
            { code: 'permission_denied' as const },
          );
        }
        known.push({ skill, argumentsText: text.slice(reference.end).trim() });
      }
    }
    if (expectedSkill !== undefined && !known.some(item => item.skill.name === expectedSkill)) {
      throw Object.assign(new Error(`Queued Skill is no longer available: ${expectedSkill}`), { code: 'default_skill_unavailable' });
    }
    if (known.length === 0 && defaultSkill !== undefined) {
      const name = defaultSkill.name;
      if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f]/.test(name)) {
        throw Object.assign(new Error('Invalid default Skill reference.'), { code: 'invalid_params' });
      }
      if (allowedSkills !== undefined && !allowedSkills.includes(name)) {
        throw Object.assign(
          new Error(`Default Skill "${name}" is not allowed by the current Session policy.`),
          { code: 'permission_denied' as const },
        );
      }
      const skill = await loadRuntimeSkill(projectRoot, name, deps.defaultConfigHome);
      if (!skill) throw Object.assign(new Error(`Default Skill is unavailable: ${name}`), { code: 'default_skill_unavailable' });
      known.push({ skill, argumentsText: text });
    }
    if (known.length > 1) throw createRuntimeConflictError('Only one Skill may be invoked by one input.', 0);
    return known[0] === undefined ? undefined : { ...known[0], projectRoot, settings };
  };

  const prepareSkillInput = async (sessionId: string, text: string, expectedSkill?: string, legacyExplicit = false): Promise<{
    readonly prompt: string;
    readonly model?: string;
    readonly prepare: NonNullable<RuntimeTrustedStartRunInput['prepare']>;
    readonly skillInvocation: NonNullable<RuntimeDaemonContextOptions['skillInvocation']>;
  } | undefined> => {
    const resolved = await resolveSkillInput(sessionId, text, currentProductExecution()?.defaultSkill, expectedSkill, legacyExplicit);
    if (!resolved) return undefined;
    const { skill, argumentsText, projectRoot, settings } = resolved;
    const preparationInput = {
      projectRoot,
      name: skill.name,
      ...(argumentsText.length > 0 ? { argumentsText } : {}),
      sessionId,
    };
    const prepared = await expandRuntimeSkill(skill, preparationInput, {
      workingDirectory: projectRoot, projectRoot, sessionId, disableDynamicContext: true,
    });
    const model = resolveSkillModelOverride(settings.provider ?? deps.defaultProvider ?? '', prepared.invocation.model);
    return {
      prompt: text,
      ...(model !== undefined ? { model } : {}),
      skillInvocation: prepared.invocation.skillInvocation,
      async prepare(options, signal) {
        signal.throwIfAborted();
        const dynamicContextDisabled = options.skillDynamicContext?.disable === true
          || options.context?.skillExecution?.dynamicContext === false
          || options.skillDynamicContext?.execute === undefined;
        const expanded = await expandRuntimeSkill(skill, preparationInput, {
          workingDirectory: options.context?.executionCwd ?? projectRoot,
          projectRoot, sessionId,
          disableDynamicContext: dynamicContextDisabled,
          executeDynamicContext: dynamicContextDisabled ? undefined : options.skillDynamicContext?.execute,
        });
        signal.throwIfAborted();
        Object.assign(options.context!.skillInvocation!, expanded.invocation.skillInvocation);
      },
    };
  };

  const stagePendingVisualInput = async (input: ClientSubmitInput, runId?: string): Promise<void> => {
    if (!input.inputArtifacts?.some(artifact => artifact.kind === 'image')) return;
    const session = await deps.sessionAdmission.loadExecutable(input.sessionId);
    const prepared = await prepareRuntimeVisualInput({ sessionId: input.sessionId, inputId: input.inputId,
      sessionsDir: deps.sessionManager.storage.getSessionsDir(), content: buildPromptMessageContent(input.text, input.inputArtifacts),
      session, pending: true, runId, productIntentDigest: inputIntentDigest(input, currentProductExecution()?.key) });
    if (prepared.records.length && !await deps.sessionManager.storage.appendSessionRecords?.(input.sessionId, prepared.records)) {
      throw new Error('Visual pending input canonical receipt could not be committed.');
    }
  };

  const materializeQueuedVisualInputs = async (sessionId: string, inputs: readonly import('@kodax-ai/agent').QueuedMessage[]) => {
    if (!inputs.some(input => input.inputArtifacts?.some(artifact => artifact.kind === 'image'))) return inputs;
    const session = await deps.sessionAdmission.loadExecutable(sessionId);
    const materialized: import('@kodax-ai/agent').QueuedMessage[] = [];
    for (const input of inputs) {
      if (!input.inputArtifacts?.some(artifact => artifact.kind === 'image')) { materialized.push(input); continue; }
      if (!input.inputId) throw new Error('Visual pending input identity is unavailable.');
      let stable: Awaited<ReturnType<typeof materializeRuntimeVisualArtifacts>>;
      try {
        stable = await materializeRuntimeVisualArtifacts({ session, sessionId, inputId: input.inputId,
          sessionsDir: deps.sessionManager.storage.getSessionsDir(), artifacts: input.inputArtifacts });
      } catch (error) {
        emitKodaXDiagnostic({ source: 'runtime.input-queue', level: 'error',
          message: `Visual input ${input.inputId} could not be materialized: ${error instanceof Error ? error.message : String(error)}`, detail: normalizeError(error) });
        throw error;
      }
      materialized.push({ ...input, content: `${input.content}\n${stable.labels.join('\n')}`, inputArtifacts: stable.artifacts });
    }
    return materialized;
  };

  const commitVisualWithdrawal = async (sessionId: string, inputId: string, saved?: KodaXSessionData): Promise<void> => {
    saved ??= await deps.sessionAdmission.loadExecutable(sessionId);
    const records = runtimeVisualWithdrawalRecords(saved, sessionId, inputId);
    if (records.length && !await deps.sessionManager.storage.appendSessionRecords?.(sessionId, records)) {
      throw new Error('Visual input withdrawal could not be committed.');
    }
  };

  const withdrawPendingVisualInput = async (sessionId: string, inputId: string): Promise<void> => {
    const pending = productQueue.snapshot(sessionId).find(value => value.input.inputId === inputId);
    if (!pending?.input.inputArtifacts?.some(artifact => artifact.kind === 'image')) return;
    const saved = await deps.sessionAdmission.loadExecutable(sessionId);
    if (saved.messages.some(message => messageConsumesInput(message, inputId))) {
      throw createRuntimeConflictError('Visual input already entered canonical history; retry its acknowledgement.', 0);
    }
    await commitVisualWithdrawal(sessionId, inputId, saved);
  };

  /** Synchronously takes an undelivered steer input back out of its Run; false once delivery has claimed it. */
  const releaseSteerInput = (sessionId: string, runId: string, inputId: string): boolean => {
    const run = deps.runs.get(runId);
    const pending = run?.sessionId === sessionId
      ? run.interruptInputs.find(input => input.inputId === inputId) : undefined;
    if (!run || pending?.state !== 'queued' || pending.queueMessageId === undefined) return false;
    const queueMessageId = pending.queueMessageId;
    const filter = { agentId: actorQueueId(sessionId, '/root'), maxPriority: 'user', mode: 'prompt', id: queueMessageId } as const;
    if (getMessageQueue().peek(filter).length === 0) return false;
    // Record the release before taking the message, so a failed checkpoint write leaves the
    // input deliverable. Nothing here awaits, so no safety point can claim it in between.
    delete pending.queueMessageId;
    pending.state = 'terminal';
    try {
      if (run.contextRecovery?.checkpoint) persistGenerationRecovery(run, deps.persistence, productQueue.snapshot(sessionId));
    } catch (error: unknown) {
      pending.queueMessageId = queueMessageId;
      pending.state = 'queued';
      throw error;
    }
    getMessageQueue().dequeue(filter);
    publishRunUpdate(run);
    return true;
  };

  const assertProductExecutionMode = async (sessionId: string, execution: ReturnType<typeof currentProductExecution>): Promise<void> => {
    const required = execution?.profile?.requiredWorkMode;
    if (required === undefined) return;
    const settings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json')),
      (await deps.settingsOwner.read(sessionId)).value, true);
    assertExecutionWorkMode(required, settings.workMode ?? 'coding');
  };

  const blockQueuedInput = (sessionId: string, inputId: string, error: unknown): boolean => {
    const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code !== 'execution_binding_unavailable' && code !== 'execution_binding_rejected'
      && code !== 'execution_binding_changed' && code !== 'default_skill_unavailable' && code !== 'execution_mode_mismatch') return false;
    productQueue.block(sessionId, inputId, { code, message: error instanceof Error ? error.message : 'Execution binding is unavailable.' });
    return true;
  };

  const drainProductInputs = (sessionId: string): Promise<void> => deps.sessionOperations.run(sessionId, async () => {
    if (deps.isClosed() || activeRunBySession.has(sessionId)) return;
    let batch = productQueue.batch(sessionId);
    const first = batch[0];
    if (!first) return;
    const saved = await deps.sessionAdmission.loadExecutable(sessionId);
    const committed = saved.messages.find(message => messageConsumesInput(message, first.input.inputId));
    if (committed) {
      const committedIds = new Set([committed.inputId, ...(committed.inputIds ?? [])]);
      const next = batch.findIndex(value => !committedIds.has(value.input.inputId));
      if (next >= 0) batch = batch.slice(0, next);
    }
    let execution: Awaited<ReturnType<typeof resolveProductExecution>>;
    let preparedSkill: Awaited<ReturnType<typeof prepareSkillInput>>;
    try {
      execution = await resolveProductExecution(first.input, first.execution);
      if (execution?.refresh !== undefined) execution = await execution.refresh();
      await assertProductExecutionMode(sessionId, execution);
      // Earlier binding builds marked recognized redirects with null instead of
      // their method name. Newly deferred plain inputs carry their own marker;
      // old null redirects without a reference cannot identify an explicit Skill.
      const legacyExplicit = first.skill && (first.explicitSkill === undefined
        || (first.input.delivery === 'redirect' && first.explicitSkill === null && !first.plainRunBoundary
          && (parseInlineSkillReferences(first.input.text).length > 0 || parseBareInlineSlashReferences(first.input.text).length > 0)));
      preparedSkill = await withProductExecution(execution, () => prepareSkillInput(sessionId, first.input.text,
        first.explicitSkill ?? undefined, legacyExplicit));
      if (execution?.defaultSkill !== undefined) batch = batch.slice(0, 1);
      else if (first.execution?.resolve !== undefined) {
        let count = 1;
        for (const item of batch.slice(1)) {
          try {
            const next = await resolveProductExecution(item.input, item.execution);
            await assertProductExecutionMode(sessionId, next);
            if (next?.defaultSkill !== undefined || next?.key !== execution?.key) break;
          } catch (error: unknown) {
            if (blockQueuedInput(sessionId, item.input.inputId, error)) break;
            throw error;
          }
          count += 1;
        }
        batch = batch.slice(0, count);
      }
    } catch (error: unknown) {
      if (blockQueuedInput(sessionId, first.input.inputId, error)) return;
      throw error;
    }
    const batchArtifacts = batch.flatMap(({ input }) => input.inputArtifacts ?? []);
    await withProductExecution(execution, () => startRun({
      sessionId,
      prompt: preparedSkill !== undefined
        ? preparedSkill.prompt
        : batch.map(({ input }) => input.text).join("\n\n---\n\n"),
      ...(preparedSkill !== undefined || batchArtifacts.length > 0
        ? {
          options: {
            ...(preparedSkill?.model !== undefined ? { model: preparedSkill.model } : {}),
            context: {
              ...(preparedSkill !== undefined ? { rawUserInput: first.input.text } : {}),
              ...(preparedSkill !== undefined
                ? { skillInvocation: preparedSkill.skillInvocation }
                : {}),
              ...(batchArtifacts.length > 0
                ? { inputArtifacts: batchArtifacts }
                : {}),
            },
          } as RuntimeKodaXOptions,
        }
        : {}),
      productInput: first.input, productBatch: batch.map(({ input }) => input.inputId), permissionBroker: "runtime",
      ...(preparedSkill ? { prepare: preparedSkill.prepare } : {}),
    } as RuntimeTrustedStartRunInput, "runtime.runs.start"));
  });

  /** The newest Run a requester started in a Session, the evidence of how their turns there run. */
  /** The Session's newest Run for this requester, or for anyone when requester is 'any'. */
  const lastSessionRunStatus = (sessionId: string, requester: RuntimeRequester | undefined | 'any'): RuntimeRunStatus | undefined => {
    const matches = (origin: RuntimeRequester | undefined) => requester === 'any' || sameRequester(origin, requester);
    const newest = [...deps.runs.values()].filter(run => run.sessionId === sessionId && matches(run.origin))
      .sort((a, b) => b.sessionOrder - a.sessionOrder)[0];
    return newest ? (deps.persistence.loadRunStatus(newest.runId)?.status ?? statusFromRecord(newest)) : deps.persistence.loadRunStatuses()
      .map(run => run.status).filter(run => run.sessionId === sessionId && matches(run.origin))
      .sort((a, b) => (b.sessionOrder ?? 0) - (a.sessionOrder ?? 0))[0];
  };

  /**
   * How a wake's turn runs: on the leases the Session binds, or on the Host's
   * defaults when its turns ran on them. A Session whose turns ran on a key a
   * client lent per input waits for that client's next input.
   */
  const resolveWakeExecution = async (sessionId: string, requester: RuntimeRequester | undefined): Promise<ProductExecutionContext | undefined> => {
    const leased = await wakeExecution?.(sessionId, requester);
    if (leased !== undefined) return leased;
    const last = lastSessionRunStatus(sessionId, requester);
    if (last?.sideWakeWithHostDefaults === true) return undefined;
    throw Object.assign(new Error(last === undefined ? 'the first input in this Session'
      : 'the next input from the client that lends this Session its key'), { code: 'execution_binding_unavailable' });
  };

  /** Starts a turn for the wakes a Session may take now. Queued user input goes first and carries them. */
  const drainSessionWakes = (sessionId: string): Promise<void> => deps.sessionOperations.run(sessionId, async () => {
    if (deps.isClosed() || activeRunBySession.has(sessionId) || productQueue.list(sessionId).length > 0) return;
    const ready = wakeInbox.ready(sessionId);
    const first = ready[0];
    if (!first) return;
    if (!await deps.sessionManager.storage.load(sessionId)) { wakeInbox.release(sessionId); return; }
    // One requester per turn: the turn acts for whoever caused its wakes.
    const wakes = ready.filter(wake => sameRequester(wake.requester, first.requester));
    const ids = wakes.map(wake => wake.id);
    const runId = 'run_' + createHash('sha256').update(`session-wake:${sessionId}:${first.id}`).digest('hex');
    if (deps.persistence.loadRunStatus(runId)) { wakeInbox.delivered(sessionId, ids, true); return; }
    let execution: ProductExecutionContext | undefined;
    try { execution = await resolveWakeExecution(sessionId, first.requester); }
    catch (error: unknown) {
      if (!isRecord(error) || error.code !== 'execution_binding_unavailable') throw error;
      wakeInbox.hold(sessionId, { reason: 'client', waitingFor: normalizeError(error).message });
      return;
    }
    const principalId = first.requester?.principalId;
    await withProductExecution(execution, () => startRun({
      sessionId, trustedRunId: runId, productSession: true, wake: { ids, fields: wakeTaskResultFields(wakes) },
      prompt: sessionWakeText(wakes, wakeInbox.dropped(sessionId)),
      ...(principalId === undefined ? {} : { origin: { principalId,
        ...(first.requester?.subject === undefined ? {} : { subject: first.requester.subject }) } }),
    } as RuntimeTrustedStartRunInput, 'runtime.runs.start'));
  });

  const wakeSessionSoon = (sessionId: string): void => {
    void drainSessionWakes(sessionId).catch((error: unknown) => emitKodaXDiagnostic({
      source: 'runtime.session-wake', level: 'error',
      message: `Session wake could not start a turn: ${sessionId}`, detail: normalizeError(error),
    }));
  };

  /**
   * Child Agent mail to the Session root that no Run will read: it arrived
   * while the Session was idle, or the Run that could read it has ended. The
   * wake inbox owns its delivery from here, so a completion is acknowledged
   * now and a restart does not publish it again. The turn it starts acts for
   * whoever ran the Session last.
   */
  const moveRootMailToWakes = (sessionId: string): void => {
    if (deps.isClosed() || activeRunBySession.has(sessionId) || !deps.actorRegistry.ownsAdmittedSession(sessionId)) return;
    const mail = getMessageQueue().dequeue({ agentId: actorQueueId(sessionId, '/root'), maxPriority: 'background',
      predicate: message => message.mode === 'task-notification' || message.mode === 'agent-message' });
    if (mail.length === 0) return;
    const requester = lastRequester(sessionId);
    const completed: string[] = [];
    for (const message of mail) {
      const turnId = message.taskResult?.source === 'child_task' ? message.taskResult.taskId : undefined;
      if (turnId !== undefined) completed.push(turnId);
      if (isClientWorkflowEnd(message.taskResult)) continue;
      // Queue ids restart with the process, so a message is named by when it came and what it says.
      const id = turnId === undefined
        ? `agent-message:${message.enqueuedAt}:${createHash('sha256').update(message.content).digest('hex').slice(0, 16)}`
        : `agent:${turnId}`;
      wakeInbox.add(sessionId, { id, source: 'agent', text: message.content, createdAt: message.enqueuedAt,
        ...(message.taskResult === undefined ? {} : { taskResult: message.taskResult }),
        ...(requester === undefined ? {} : { requester }) });
    }
    if (completed.length > 0) {
      void deps.actorRegistry.root(sessionId).then(root => root.acknowledgeCompletions(completed)).catch((error: unknown) =>
        emitKodaXDiagnostic({ source: 'runtime.session-wake', level: 'warn',
          message: `Child results moved to the wake inbox of ${sessionId} but were not acknowledged; a restart publishes them again and the inbox drops the repeats.`,
          detail: normalizeError(error) }));
    }
    wakeSessionSoon(sessionId);
  };

  /**
   * The end of a Workflow a client started is the end of its own Run, whose
   * result history already shows, so it starts no turn. A Workflow the model
   * started with `run_workflow` has no Run of its own, and its end does.
   */
  const isClientWorkflowEnd = (result: KodaXTaskResultMetadata | undefined): boolean => {
    const runId = result?.source === 'child_task' ? /^\/root\/workflow:(.+)$/.exec(result.title ?? '')?.[1] : undefined;
    return runId !== undefined && (deps.runs.has(runId) || deps.persistence.loadRunStatus(runId) !== undefined);
  };

  /** Who ran the Session last; a turn a wake starts acts for them. */
  const lastRequester = (sessionId: string): RuntimeRequester | undefined => {
    const origin = lastSessionRunStatus(sessionId, 'any')?.origin;
    return origin === undefined ? undefined : {
      ...(origin.principalId === undefined ? {} : { principalId: origin.principalId }),
      ...(origin.subject === undefined ? {} : { subject: origin.subject }),
    };
  };

  /**
   * The background shell commands of each Session. A command outlives the Run
   * that started it; when it ends on its own the Session hears how. A command
   * someone stopped is not announced: whoever stopped it already knows.
   */
  const backgroundShells = new Map<string, SessionBackgroundShells>();
  const backgroundShellsOf = (sessionId: string): SessionBackgroundShells => {
    const existing = backgroundShells.get(sessionId);
    if (existing !== undefined) return existing;
    const wake = (id: string, source: 'background_shell' | 'monitor', text: string): void => {
      if (deps.isClosed()) return;
      const requester = lastRequester(sessionId);
      wakeInbox.add(sessionId, { id, source, text, createdAt: Date.now(), ...(requester === undefined ? {} : { requester }) });
      wakeSessionSoon(sessionId);
    };
    let monitorBatches = 0;
    const shells = new SessionBackgroundShells({
      onChange: () => deps.sessionViews.changed(sessionId, true),
      onMonitorLines: (batch) => {
        monitorBatches += 1;
        wake(`monitor:${batch.shell.id}:${monitorBatches}`, 'monitor', monitorLinesNotice(batch));
      },
      onEnd: (end) => {
        if (end.stopped || deps.isClosed()) return;
        const source = end.shell.monitor ? 'monitor' : 'background_shell';
        void backgroundShellEndNotice(end).then(text => wake(`${source}:${end.shell.id}`, source, text));
      },
    });
    backgroundShells.set(sessionId, shells);
    return shells;
  };

  /** The Session's schedules as the turn's tools see them: they act for the turn's requester. */
  const schedulesFor = (record: RuntimeRunRecord): KodaXSessionSchedules => ({
    create: (input) => {
      if (record.startedBySchedule) {
        throw new ScheduleRequestError('A turn a schedule started cannot create schedules, so schedules cannot multiply without the user. Tell the user instead.');
      }
      return scheduleInfo(sessionSchedules.create(record.sessionId, { ...input, ...requesterOf(record.origin) }));
    },
    list: () => sessionSchedules.list(record.sessionId).map(scheduleInfo),
    delete: id => sessionSchedules.delete(record.sessionId, id),
  });

  /**
   * Messages from this turn to the other Sessions of the Host. A message waits
   * in the target's wake inbox, which keeps it across a restart until a turn
   * there has it in its history, and the turn it starts acts for this turn's
   * requester. Two Sessions answering each other stop at the wake limit.
   */
  const sessionMessagesFor = (record: RuntimeRunRecord): KodaXSessionMessages => ({
    list: async () => {
      const summaries = await deps.sessionManager.listSessions({ limit: Number.MAX_SAFE_INTEGER });
      return summaries
        .filter(summary => summary.id !== record.sessionId
          && !isSideId(summary.id)
          && summary.runtimeInfo?.temporary !== true
          && deps.sessionAdmission.admitsSummary(summary))
        .slice(0, MAX_LISTED_PEERS)
        .map(summary => sessionPeer(summary, activeRunBySession.has(summary.id)));
    },
    send: async ({ sessionId, message }) => {
      const text = message.trim();
      if (sessionId === record.sessionId) throw new Error('This is the Session itself; a message goes to another Session.');
      if (isSideId(sessionId)) throw new Error('A side chat takes no messages from other Sessions.');
      if (text === '') throw new Error('The message is empty.');
      if (text.length > MAX_SESSION_MESSAGE_CHARS) throw new Error(`A message is at most ${MAX_SESSION_MESSAGE_CHARS} characters.`);
      if (deps.isClosed()) throw new Error('The Host is closing.');
      try { await deps.sessionAdmission.loadRequired(sessionId); }
      catch (error: unknown) {
        throw new Error(`There is no Session ${JSON.stringify(sessionId)} this Session can send to. Call list_sessions to find one.`, { cause: error });
      }
      const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      wakeInbox.add(sessionId, { id: `session_message:${messageId}`, source: 'session_message', createdAt: Date.now(),
        text: sessionMessageText({ messageId, fromSessionId: record.sessionId, text }), ...requesterOf(record.origin) });
      wakeSessionSoon(sessionId);
      return { messageId };
    },
  });

  /** A running turn takes the wakes of its requester at its next step. */
  const joinSessionWakes = (record: RuntimeRunRecord, persist: (messages: readonly KodaXMessage[]) => Promise<void>): Promise<boolean> => {
    const mine = () => record.independentActorRef === undefined
      ? wakeInbox.ready(record.sessionId, true).filter(wake => sameRequester(wake.requester, record.origin)) : [];
    if (mine().length === 0) return Promise.resolve(false);
    return deps.sessionOperations.run(record.sessionId, async () => {
      if (activeRunBySession.get(record.sessionId) !== record.runId || record.stop || record.abortController?.signal.aborted) return false;
      const wakes = mine();
      if (wakes.length === 0) return false;
      const ids = wakes.map(wake => wake.id);
      await persist([{ role: 'user', content: sessionWakeText(wakes, wakeInbox.dropped(record.sessionId)),
        _synthetic: true, _source: SESSION_WAKE_SOURCE, inputIds: ids, ...wakeTaskResultFields(wakes), timestamp: new Date().toISOString() }]);
      wakeInbox.delivered(record.sessionId, ids, false);
      deps.sessionViews.changed(record.sessionId, true);
      return true;
    });
  };

  const submitInterruptInput = (
    input: RuntimeTrustedSubmitInput,
    afterRun: RuntimeRunRecord,
  ) => {
    if (
      afterRun.actorSession === undefined
      && isActiveRunPhase(afterRun.phase)
      && activeRunBySession.get(input.sessionId) === afterRun.runId
    ) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "unsupported_capability",
      } as const);
    }
    if (!afterRun.interruptInputOpen) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "interrupt_window_closed",
      } as const);
    }
    if (
      !isActiveRunPhase(afterRun.phase) ||
      activeRunBySession.get(input.sessionId) !== afterRun.runId
    ) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "stale_run",
      } as const);
    }
    if (input.credential !== undefined || input.hostTools !== undefined) {
      return Promise.reject(new Error(
        "runtime.runs.submitInput interrupt delivery cannot replace active-run credential or host-tool bindings",
      ));
    }
    return (async () => {
      const normalized = normalizeRuntimeRunInput(
        { sessionId: input.sessionId, input: input.input },
        deps.artifacts,
        "runtime.runs.submitInput",
      );
      const persistedInput = structuredClone(input.input);
      const inputId = input.trustedInputId ?? createInputId();
      if (
        afterRun.interruptInputs.some(
          (candidate) => candidate.inputId === inputId,
        )
      ) {
        throw createRuntimeConflictError(
          `Runtime interrupt input already exists: ${inputId}`,
          0,
        );
      }
      input.assertAdmission?.();
      const queueMessageId = enqueueWithArtifacts({
        sessionId: input.sessionId,
        content: normalized.prompt,
        inputId,
        inputArtifacts: normalized.inputArtifacts,
        provider: afterRun.provider,
        ...(afterRun.model !== undefined ? { model: afterRun.model } : {}),
      });
      const queuedAt = new Date().toISOString();
      const interrupt: RuntimeInterruptInputRecord = {
        inputId,
        afterRunId: input.afterRunId,
        delivery: "interrupt",
        state: "queued",
        contentPreview: previewQueuedInput(normalized.prompt),
        queuedAt,
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        input: persistedInput,
        queueMessageId,
      };
      afterRun.interruptInputs.push(interrupt);
      if (afterRun.contextRecovery?.checkpoint) persistGenerationRecovery(afterRun, deps.persistence, productQueue.snapshot(afterRun.sessionId));
      publishRunUpdate(afterRun);
      afterRun.resumeContextCapacity?.();
      deps.bus.emit(
        "run.input.queued",
        {
          input: runtimeInterruptInputStatus(interrupt),
        },
        {
          sessionId: afterRun.sessionId,
          runId: afterRun.runId,
          ...(afterRun.turnId !== undefined
            ? { turnId: afterRun.turnId }
            : {}),
        },
      );
      return {
        accepted: true as const,
        delivery: "interrupt" as const,
        inputId,
        runId: afterRun.runId,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        sessionOrder: afterRun.sessionOrder,
      };
    })();
  };

  const requireActiveTargetRun = (input: ClientSubmitInput): RuntimeRunRecord => {
    const target = input.targetRunId === undefined
      ? undefined
      : deps.runs.get(input.targetRunId);
    if (target === undefined || target.sessionId !== input.sessionId) {
      throw createRuntimeConflictError(
        "Steer or redirect target does not belong to this Session.",
        0,
      );
    }
    if (
      !isActiveRunPhase(target.phase)
      || activeRunBySession.get(input.sessionId) !== target.runId
    ) {
      throw createRuntimeConflictError(
        "Steer or redirect target is no longer the active Run of this Session.",
        0,
      );
    }
    return target;
  };

  const acceptSteerInput = async (
    input: ClientSubmitInput,
  ): Promise<ClientInputAcceptance> => {
    const target = requireActiveTargetRun(input);
    if (
      target.contextRecovery?.suspensionKind === 'paused'
      || target.contextRecovery?.suspensionKind === 'handoff'
      || target.pauseSuspension !== undefined
      || target.pendingHandoffRequest !== undefined
    ) {
      throw createRuntimeConflictError(
        target.contextRecovery?.suspensionKind === 'handoff' || target.pendingHandoffRequest !== undefined
          ? 'Run is waiting for a human handoff response; answer the handoff interaction instead of steering.'
          : 'Run is paused; resume it with run.resume instead of steering.',
        0,
      );
    }
    const declared = currentProductExecution();
    if (!sameRequester(declared, target.origin)) {
      throw createRuntimeConflictError(declared?.key !== target.productExecutionKey
        ? 'Steer cannot replace active-run execution authorization.'
        : 'Steer cannot enter another client\'s Run.', 0);
    }
    const execution = await resolveProductExecution(input, declared, target.abortController?.signal);
    execution?.assertAdmission?.();
    assertExecutionWorkMode(execution?.profile?.requiredWorkMode, target.workMode ?? 'coding');
    // Resolving Main authority may outlive the target or its steer window.
    requireActiveTargetRun(input);
    if (execution?.key !== target.productExecutionKey) {
      throw createRuntimeConflictError('Steer cannot replace active-run execution authorization.', 0);
    }
    if (!sameRequester(execution, target.origin)) {
      throw createRuntimeConflictError('Steer cannot enter another client\'s Run.', 0);
    }
    if (target.actorSession === undefined) {
      throw createRuntimeConflictError(
        "Steer is not supported by this Run.",
        0,
      );
    }
    if (!target.interruptInputOpen) {
      throw createRuntimeConflictError(
        "Steer window is closed for this Run.",
        0,
      );
    }
    await stagePendingVisualInput(input, target.runId);
    const stable = (await materializeQueuedVisualInputs(input.sessionId, [{ id: input.inputId, agentId: input.sessionId,
      inputId: input.inputId, content: input.text, inputArtifacts: input.inputArtifacts, mode: 'prompt', priority: 'user', enqueuedAt: Date.now() }]))[0]!;
    const result = await submitInterruptInput({
      sessionId: input.sessionId,
      afterRunId: input.targetRunId!,
      delivery: "interrupt",
      input: [
        { type: "text", text: stable.content },
        ...(stable.inputArtifacts ?? []).map((artifact): RuntimeInput => {
          switch (artifact.kind) {
            case 'image': return { ...artifact, type: 'image' };
            case 'file': return { ...artifact, type: 'file' };
            case 'video': return { ...artifact, type: 'video' };
          }
        }),
      ],
      trustedInputId: input.inputId,
    }, target);
    if (!result.accepted) {
      throw createRuntimeConflictError(
        `Steer was not accepted (${result.reason}).`,
        0,
      );
    }
    productQueue.recordAccepted(input, target.runId, "queued");
    // The Run may have delivered or dropped the input while acceptance awaited; its
    // delivery and drop notices found no fact then, so settle the new fact now.
    const interrupt = target.interruptInputs.find(value => value.inputId === input.inputId);
    if (interrupt?.state === "delivered") productQueue.markSubmitted(input.sessionId, input.inputId);
    else if (interrupt?.state === "terminal") productQueue.markDropped(input.sessionId, input.inputId);
    return productQueue.read(input.sessionId, input.inputId)!;
  };

  const acceptRedirectInput = async (
    input: ClientSubmitInput,
  ): Promise<ClientInputAcceptance> => {
    const target = requireActiveTargetRun(input);
    await deps.sessionAdmission.loadExecutable(input.sessionId);
    await stagePendingVisualInput(input);
    // Receive the follow-up first, then cancel the old execution; the
    // redirect Stop reason lets the settled Run continue this queue.
    const explicit = await resolveSkillInput(input.sessionId, input.text);
    const queuedInput = productQueue.enqueue(input, explicit !== undefined, explicit?.skill.name);
    await abortRun(target.runId, RUNTIME_REDIRECT_STOP_REASON);
    return queuedInput;
  };

  const abortRun = async (
    runId: string,
    reason = "runtime run aborted",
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
      deps.sessionOperations.run(record.sessionId, () => abortRun(record.runId, reason)).catch((error: unknown) => {
        emitKodaXDiagnostic({ source: "runtime.time-limit", level: "error",
          message: `Run ${record.runId} reached its time limit and its Stop could not be recorded.`, detail: error });
        // The limit still holds when the record of it cannot be written.
        if (due()) cancelRun(record, reason, true);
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

  const schedules: RuntimeSessionSchedules = {
    async create({ sessionId, requester, ...request }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      if (!await deps.sessionManager.storage.load(sessionId)) throw new Error(`Session not found: ${sessionId}`);
      return scheduleInfo(sessionSchedules.create(sessionId, { ...request, ...(requester === undefined ? {} : { requester }) }));
    },
    async list(sessionId) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      return sessionSchedules.list(sessionId).map(scheduleInfo);
    },
    async delete({ sessionId, scheduleId }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      return { deleted: sessionSchedules.delete(sessionId, scheduleId) };
    },
  };
  // Due schedules fire now: those missed while no Host ran fire once.
  sessionSchedules.start();

  const completedResumeReceipts = new Map<string, { readonly digest: string; readonly handle: RuntimeRunHandle }>();

  const prepareSuspensionMessage = async (params: {
    readonly sessionId: string;
    readonly runId: string;
    readonly inputId: string;
    readonly text: string;
    readonly inputArtifacts?: readonly KodaXInputArtifact[];
    readonly source: 'run-resume' | 'handoff-response';
  }): Promise<KodaXMessage> => {
    const hasArtifacts = (params.inputArtifacts?.length ?? 0) > 0;
    let content: KodaXMessage['content'] = hasArtifacts
      ? buildPromptMessageContent(params.text, params.inputArtifacts)
      : params.text;
    if (params.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
      const session = await deps.sessionAdmission.loadExecutable(params.sessionId);
      const visualInput = await prepareRuntimeVisualInput({
        sessionId: params.sessionId,
        inputId: params.inputId,
        sessionsDir: deps.sessionManager.storage.getSessionsDir(),
        content,
        session,
        runId: params.runId,
      });
      if (visualInput.records.length > 0) {
        const appended = await deps.sessionManager.storage.appendSessionRecords?.(params.sessionId, visualInput.records);
        if (!appended) throw new Error('Visual observation records could not be committed.');
      }
      content = visualInput.content;
    }
    return {
      role: 'user',
      content,
      _synthetic: true,
      _source: params.source,
      timestamp: new Date().toISOString(),
    };
  };

  const recoverGenerationRun = async (
    input: RuntimeRecoverRunInput,
    options: {
      readonly expectedSuspensionKind: 'context' | 'paused' | 'handoff';
      readonly expectedInteractionId?: string;
      readonly prepareMessages?: (sessionId: string) => Promise<readonly KodaXMessage[]>;
    },
  ): Promise<RuntimeRunHandle> => {
    deps.ensureOpen();
    const record = getRecord(input.runId);
    return deps.sessionOperations.run(record.sessionId, async () => {
      await deps.sessionAdmission.assertRunAccess(record.sessionId);
      const persisted = deps.persistence.loadRunStatus(input.runId);
      const checkpoint = persisted?.status.contextRecovery?.checkpoint;
      if (!persisted || persisted.status.phase !== 'recovering' || !checkpoint || persisted.status.stop || persisted.actor !== undefined
        || activeRunBySession.has(record.sessionId) || hasPersistedBlockingShellCleanups(persisted)) {
        throw createRuntimeConflictError('Run is not at an available generation recovery boundary.', persisted?.revision ?? 0);
      }
      const actualKind = persisted.status.contextRecovery?.suspensionKind ?? 'context';
      if (actualKind !== options.expectedSuspensionKind) {
        throw createRuntimeConflictError(
          `Run is suspended with kind '${actualKind}', not '${options.expectedSuspensionKind}'.`,
          persisted.revision,
        );
      }
      if (
        options.expectedInteractionId !== undefined
        && persisted.status.contextRecovery?.handoff?.interactionId !== options.expectedInteractionId
      ) {
        throw createRuntimeConflictError('Handoff interaction is no longer pending on this Run.', persisted.revision);
      }
      assertGenerationOutsideSessionStops(deps.persistence.runtimeDir, record.sessionId, [input.runId]);
      if (!persisted.owner || await inspectRuntimeActorOwner(persisted.owner) !== 'dead') {
        throw createRuntimeConflictError('Generation recovery owner has not been confirmed stopped.', persisted.revision);
      }
      const recovery = deps.persistence.loadGenerationRecovery(input.runId);
      if (!recovery || !isDeepStrictEqual(recovery.checkpoint, checkpoint)
        || recovery.start.options.executionWorkMode !== persisted.status.requiredWorkMode
        || !isDeepStrictEqual(recovery.start.options.executionBinding, persisted.status.executionBinding)) {
        throw new Error('Generation recovery instructions do not match the checkpoint.');
      }
      const session = await deps.sessionAdmission.loadExecutable(record.sessionId);
      if (checkpoint.sessionId !== record.sessionId || session.lineage?.activeEntryId !== checkpoint.activeEntryId
        || createHash('sha256').update(JSON.stringify(session.messages)).digest('hex') !== checkpoint.messagesDigest) {
        throw createRuntimeConflictError('Generation recovery history changed.', persisted.revision);
      }
      const trusted = input as RuntimeRecoverRunInput & Partial<RuntimeTrustedStartRunInput>;
      if (!sameRequester(persisted.status.origin, trusted.origin ?? currentProductExecution())) {
        throw createRuntimeConflictError('Generation recovery requires the original principal.', persisted.revision);
      }
      if (recovery.requiresCredential && trusted.providerCredential === undefined && trusted.providerCredentialAccess === undefined) {
        throw createRuntimeCredentialUnavailableError('Generation recovery requires a newly bound credential lease.');
      }
      if (recovery.requiresHostTools && input.options?.extensionRuntime === undefined) {
        throw new Error('Generation recovery requires newly bound Host tools.');
      }
      const initialSuspensionMessages = options.prepareMessages
        ? await options.prepareMessages(record.sessionId)
        : undefined;
      const bindings = rebindGenerationOptions(recovery.start, input.options);
      const { workMode, toolMode } = resolveGenerationRecoveryModes(recovery.start, persisted.status.workMode);
      const selected = input.options;
      const executionToolCeiling = intersectExecutionToolCeilings(
        recovery.start.options.executionToolCeiling, selected?.executionToolCeiling,
      );
      const freshPolicy = bindings.context?.toolVisibilityPolicy;
      const runOptions: RuntimeKodaXOptions = { ...bindings, ...recovery.start.options,
        workMode, toolMode,
        ...(executionToolCeiling === undefined ? {} : { executionToolCeiling }),
        provider: selected?.provider ?? persisted.status.provider,
        model: selected?.model ?? persisted.status.model,
        modelOverride: selected?.modelOverride ?? selected?.model ?? persisted.status.model,
        reasoningMode: selected?.reasoningMode ?? persisted.status.reasoning,
        context: { ...bindings.context, ...recovery.start.options.context,
          ...(executionToolCeiling === undefined ? {} : { toolVisibilityPolicy: createExecutionToolPolicy(executionToolCeiling, freshPolicy) }),
        },
      };
      return startRun({ ...trusted, sessionId: record.sessionId, prompt: recovery.start.prompt,
        options: runOptions, permissionBroker: 'runtime' }, 'runtime.runs.start', {
        persisted, data: recovery, workMode, toolMode,
        ...(initialSuspensionMessages?.length ? { initialSuspensionMessages } : {}),
      });
    });
  };

  const handoffs: RuntimeRunServiceInternal['handoffs'] = {
    async listPending(filter) {
      deps.ensureOpen();
      const pending: RuntimeHandoffRequest[] = [];
      for (const run of deps.runs.values()) {
        if (isTerminalRunPhase(run.phase) || run.stop !== undefined) continue;
        const recovery = run.contextRecovery;
        if (recovery?.suspensionKind !== 'handoff' || recovery.handoff === undefined) continue;
        if (filter?.sessionId !== undefined && run.sessionId !== filter.sessionId) continue;
        pending.push({
          id: recovery.handoff.interactionId,
          sessionId: run.sessionId,
          runId: run.runId,
          createdAt: recovery.handoff.createdAt,
          options: recovery.handoff.request,
        });
      }
      return pending;
    },
    async respond(requestId, response) {
      return (await handoffs.respondWithRecovery(requestId, response)).result;
    },
    async respondWithRecovery(requestId, response, recovery) {
      deps.ensureOpen();
      const findMatchingRun = (): RuntimeRunRecord | undefined => {
        for (const candidate of deps.runs.values()) {
          if (isTerminalRunPhase(candidate.phase) || candidate.stop !== undefined) continue;
          if (
            candidate.contextRecovery?.suspensionKind === 'handoff'
            && candidate.contextRecovery.handoff?.interactionId === requestId
          ) {
            return candidate;
          }
        }
        return undefined;
      };
      const initial = findMatchingRun();
      if (initial === undefined) {
        return { result: { requestId, accepted: false, status: 'already_resolved' } };
      }
      const statusLine = `[Human handoff ${response.status}]`;
      const trimmedNote = response.note?.trim();
      const messageText = trimmedNote ? `${statusLine}\n${trimmedNote}` : statusLine;
      const resultStatus = response.dismissed ? 'dismissed' as const : 'answered' as const;

      if (initial.ownedByRuntime && initial.resumeContextCapacity !== undefined) {
        return deps.sessionOperations.run(initial.sessionId, async () => {
          await deps.sessionAdmission.assertRunAccess(initial.sessionId);
          const live = findMatchingRun();
          if (live === undefined || !live.ownedByRuntime || live.resumeContextCapacity === undefined) {
            return { result: { requestId, accepted: false, status: 'already_resolved' } };
          }
          const message = await prepareSuspensionMessage({
            sessionId: live.sessionId,
            runId: live.runId,
            inputId: `handoff:${requestId}`,
            text: messageText,
            inputArtifacts: response.inputArtifacts,
            source: 'handoff-response',
          });
          live.pendingSuspensionMessages ??= [];
          live.pendingSuspensionMessages.push(message);
          live.resumeContextCapacity();
          return { result: { requestId, accepted: true, status: resultStatus } };
        });
      }

      const handle = await recoverGenerationRun(
        { ...(recovery ?? {}), runId: initial.runId },
        {
          expectedSuspensionKind: 'handoff',
          expectedInteractionId: requestId,
          prepareMessages: async (sessionId) => [
            await prepareSuspensionMessage({
              sessionId,
              runId: initial.runId,
              inputId: `handoff:${requestId}`,
              text: messageText,
              inputArtifacts: response.inputArtifacts,
              source: 'handoff-response',
            }),
          ],
        },
      );
      return { result: { requestId, accepted: true, status: resultStatus }, handle };
    },
  };

  const service: RuntimeRunServiceInternal = {
    schedules,
    handoffs,
    stopAtTimeLimit,
    settleIndependentActor(record, turn) {
      if (!record.ownedByRuntime || !record.independentActorRef || record.generationSuspended || record.terminalEmitted) return;
      if (!turn) {
        if (record.actorSession?.health().state === 'unknown') {
          finishUnconfirmedRun(record, unknownActorSettlementResult(record));
        }
        return;
      }
      record.independentExecutorSettled = true;
      try {
        const expected = deps.persistence.loadRunStatus(record.runId);
        if (!expected || expected.owner?.ownerId !== deps.runOwner.ownerId
          || !isDeepStrictEqual(expected.actor, record.independentActorRef)) {
          throw createRuntimeConflictError('Independent Actor Run owner changed.', expected?.revision ?? 0);
        }
        projectIndependentActorTerminal(deps.bus, deps.persistence, record, turn, expected);
        const authoritative = deps.persistence.loadRunStatus(record.runId);
        if (authoritative && isTerminalRunPhase(authoritative.status.phase)
          && isDeepStrictEqual(authoritative.actor, record.independentActorRef)) {
          applyAuthoritativeRunStatus(record, authoritative.status);
          finishRun(record, resultFromStatus(authoritative.status));
        } else {
          finishRunSettlementFailure(record, new Error('Independent Actor Run terminal was not confirmed.'));
        }
      } catch (error: unknown) {
        try {
          const authoritative = deps.persistence.loadRunStatus(record.runId);
          if (authoritative && isTerminalRunPhase(authoritative.status.phase)
            && isDeepStrictEqual(authoritative.actor, record.independentActorRef)) {
            applyAuthoritativeRunStatus(record, authoritative.status);
          }
        } catch (readbackError: unknown) {
          emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
            message: `Could not read back independent Actor Run ${record.runId}.`, detail: normalizeError(readbackError) });
        }
        finishRunSettlementFailure(record, error);
      }
    },
    start,
    async recover(input) {
      return recoverGenerationRun(input, { expectedSuspensionKind: 'context' });
    },
    async pause(input) {
      deps.ensureOpen();
      const record = getRecord(input.runId);
      return deps.sessionOperations.run(record.sessionId, async () => {
        await deps.sessionAdmission.assertRunAccess(record.sessionId);
        if (isTerminalRunPhase(record.phase) || record.stop !== undefined) {
          throw createRuntimeConflictError('Cannot pause a Run that has already ended or is stopping.', 0);
        }
        if (record.contextRecovery?.suspensionKind === 'handoff' || record.pendingHandoffRequest !== undefined) {
          throw createRuntimeConflictError('Run is waiting for a human handoff response; answer the handoff interaction instead of pausing.', 0);
        }
        if (record.contextRecovery?.suspensionKind === 'paused') {
          return statusFromRecord(record);
        }
        assertRuntimeOwnsRun(record, deps.runOwner);
        if (record.pauseSuspension === undefined) {
          record.pauseSuspension = {
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            requestedAt: new Date().toISOString(),
            ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
          };
          for (const wake of [...(record.generationWaiters ?? [])]) wake();
        }
        return statusFromRecord(record);
      });
    },
    async resume(input) {
      deps.ensureOpen();
      const receiptKey = input.requestId !== undefined ? JSON.stringify([input.runId, input.requestId]) : undefined;
      const digest = receiptKey !== undefined
        ? createHash('sha256').update(JSON.stringify({ note: input.note ?? null, inputArtifacts: input.inputArtifacts ?? null })).digest('hex')
        : undefined;
      if (receiptKey !== undefined) {
        const prior = completedResumeReceipts.get(receiptKey);
        if (prior !== undefined) {
          if (prior.digest !== digest) {
            throw createRuntimeConflictError('Resume requestId already used with a different payload.', 0);
          }
          return prior.handle;
        }
      }
      const record = getRecord(input.runId);
      const hasNoteOrAttachments = Boolean(input.note?.trim()) || (input.inputArtifacts?.length ?? 0) > 0;
      const messageText = input.note?.trim()
        ? `[Run resumed by human]\n${input.note.trim()}`
        : '[Run resumed by human with updated observation]';
      const inputId = `resume:${input.requestId ?? randomUUID()}`;

      let handle: RuntimeRunHandle;
      if (record.ownedByRuntime && record.resumeContextCapacity !== undefined) {
        handle = await deps.sessionOperations.run(record.sessionId, async () => {
          await deps.sessionAdmission.assertRunAccess(record.sessionId);
          if (isTerminalRunPhase(record.phase) || record.stop !== undefined) {
            throw createRuntimeConflictError('Cannot resume a Run that has already ended or is stopping.', 0);
          }
          if (record.contextRecovery?.suspensionKind !== 'paused') {
            throw createRuntimeConflictError('Run is not paused at a suspension boundary.', 0);
          }
          if (hasNoteOrAttachments) {
            const message = await prepareSuspensionMessage({
              sessionId: record.sessionId,
              runId: record.runId,
              inputId,
              text: messageText,
              inputArtifacts: input.inputArtifacts,
              source: 'run-resume',
            });
            record.pendingSuspensionMessages ??= [];
            record.pendingSuspensionMessages.push(message);
          }
          record.resumeContextCapacity!();
          return {
            runId: record.runId,
            sessionId: record.sessionId,
            get turnId() { return record.turnId; },
            result: record.result,
          };
        });
      } else {
        handle = await recoverGenerationRun(input, {
          expectedSuspensionKind: 'paused',
          ...(hasNoteOrAttachments
            ? {
                prepareMessages: async (sessionId) => [
                  await prepareSuspensionMessage({
                    sessionId,
                    runId: input.runId,
                    inputId,
                    text: messageText,
                    inputArtifacts: input.inputArtifacts,
                    source: 'run-resume',
                  }),
                ],
              }
            : {}),
        });
      }
      if (receiptKey !== undefined && digest !== undefined) {
        completedResumeReceipts.set(receiptKey, { digest, handle });
        if (completedResumeReceipts.size > 256) {
          completedResumeReceipts.delete(completedResumeReceipts.keys().next().value!);
        }
      }
      return handle;
    },
    startAdmitted: (input) => startRun(input, 'runtime.runs.start'),
    // Called only inside the command service's existing Session admission.
    startPreparedInvocation: async (input, invocation) => {
      const settings = (await deps.settingsOwner.read(input.sessionId)).value;
      const provider = settings.provider ?? deps.defaultProvider ?? 'anthropic';
      const model = resolveSkillModelOverride(provider, invocation.model);
      const rawInput = `/${input.name}${input.args?.length ? ` ${input.args.join(' ')}` : ''}`;
      return startRun({
        sessionId: input.sessionId, prompt: rawInput, permissionBroker: 'runtime',
        productInput: { sessionId: input.sessionId, inputId: input.inputId, text: rawInput },
        options: { ...(model !== undefined ? { model } : {}), context: {
          rawUserInput: rawInput, promptOverlay: invocation.prompt,
          commandInvocation: { name: invocation.displayName, source: invocation.source, path: invocation.path,
            allowedTools: invocation.allowedTools, model: invocation.model, hooks: invocation.hooks,
            context: invocation.context, agent: invocation.agent, runtimePolicy: { enforceAtRuntime: true } },
        } },
      } as RuntimeTrustedStartRunInput, 'runtime.runs.start');
    },
    queuedInputs: (sessionId) => productQueue.list(sessionId),

    async acceptInput(input) {
      deps.ensureOpen();
      const deliveries = ["immediate", "after_turn", "steer", "redirect"] as const;
      if (
        typeof input.sessionId !== "string" || !input.sessionId.trim()
        || typeof input.inputId !== "string" || !input.inputId.trim()
        || typeof input.text !== "string" || !input.text.trim()
        || (input.delivery !== undefined && !deliveries.includes(input.delivery))
        || ((input.delivery === "steer" || input.delivery === "redirect")
          && (typeof input.targetRunId !== "string" || !input.targetRunId.trim()))
      ) {
        const needsTarget = input.delivery === "steer" || input.delivery === "redirect";
        throw createRuntimeConflictError(needsTarget
          ? "Steer or redirect input requires a session ID, input ID, non-empty text and a target Run."
          : "Input requires a session ID, input ID and non-empty text.",
          0,
        );
      }
      const runOptions = parseRunOptions(input.runOptions);
      if (runOptions !== undefined && input.delivery === "steer") {
        throw Object.assign(new Error("A steer input joins a Run that is already working, so it cannot carry Run options."),
          { code: "invalid_params" as const });
      }
      const productInput: ClientSubmitInput = {
        sessionId: input.sessionId, inputId: input.inputId, text: input.text,
        ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        ...(input.targetRunId !== undefined ? { targetRunId: input.targetRunId } : {}),
        ...(runOptions !== undefined ? { runOptions } : {}),
        ...(input.inputArtifacts !== undefined && input.inputArtifacts.length > 0
          ? { inputArtifacts: input.inputArtifacts }
          : {}),
      };
      return deps.sessionOperations.run(input.sessionId, async () => {
        deps.ensureOpen();
        const savedVisual = productInput.inputArtifacts?.some(artifact => artifact.kind === 'image')
          ? await deps.sessionAdmission.loadExecutable(input.sessionId) : undefined;
        const visualReceipt = savedVisual ? readRuntimeVisualInputReceipt(savedVisual, input.sessionId, input.inputId) : undefined;
        // The queue answers durable withdrawals itself (owner and intent checked); the receipt covers older withdrawals it no longer remembers.
        const duplicate = productQueue.rebind(productInput);
        if (!duplicate && visualReceipt?.data.withdrawn === true) {
          throw createRuntimeConflictError('Visual input was withdrawn.', 0);
        }
        if (duplicate) {
          if (savedVisual && duplicate.state === 'queued' && productQueue.snapshot(input.sessionId).some(value => value.input.inputId === input.inputId)) {
            const rebound = runtimeVisualRebindingRecords(savedVisual, input.sessionId, input.inputId, inputIntentDigest(productInput, currentProductExecution()?.key));
            if (rebound.length && !await deps.sessionManager.storage.appendSessionRecords?.(input.sessionId, rebound)) {
              throw new Error('Visual pending input authorization could not be rebound.');
            }
          }
          // Start outside the current Session operation; the queue preserves ordering and principal boundaries.
          void drainProductInputs(input.sessionId).catch(error => emitKodaXDiagnostic({ source: 'runtime.input-rebind', level: 'warn', message: String(error) }));
          return duplicate;
        }
        const accepted = findAcceptedInput(productInput.sessionId, productInput.inputId);
        if (accepted !== undefined) {
          if (accepted.productInput?.digest !== inputIntentDigest(productInput, productExecutionIntentKey(currentProductExecution()))) {
            throw createRuntimeConflictError("Input ID already belongs to a different intent.", 0);
          }
          return { sessionId: accepted.sessionId, inputId: productInput.inputId, runId: accepted.runId, state: "submitted" as const };
        }
        if (productInput.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
          const data = visualReceipt?.data;
          if (data && typeof data.runId === 'string') {
            if (data.productIntentDigest !== inputIntentDigest(productInput, currentProductExecution()?.key)) {
              throw createRuntimeConflictError('Input ID already belongs to a different intent.', 0);
            }
            const owner = createSessionVisualObservationOwner(deps.sessionManager.storage, input.sessionId,
              sessionVisualMediaDirectory(deps.sessionManager.storage.getSessionsDir(), input.sessionId));
            if (!(await owner.list()).some(observation => observation.originEntryId === `input:${productInput.inputId}`)) {
              throw createRuntimeConflictError('Visual input is unavailable in the active lineage.', 0);
            }
            if (deps.persistence.loadRunStatus(data.runId)?.status.sessionId === input.sessionId) {
              return { sessionId: input.sessionId, inputId: productInput.inputId, runId: data.runId, state: 'submitted' as const };
            }
          }
        }
        assertSessionNotCompacting(input.sessionId);
        await assertProductExecutionMode(input.sessionId, currentProductExecution());
        clearSessionSuggestion(input.sessionId, productInput.text);
        if (runOptions !== undefined) {
          // Refused now, not when a queued input reaches its turn: the policy of the Session does not change under it.
          const policy = (await deps.sessionAdmission.loadExecutable(input.sessionId)).runtimeInfo?.policy;
          applySessionPolicy(applySessionPolicy({}, runOptions), parseSessionPolicy(policy));
        }
        if (productInput.delivery === "steer") {
          return acceptSteerInput(productInput);
        }
        if (productInput.delivery === "redirect") {
          return acceptRedirectInput(productInput);
        }
        if ((productInput.delivery === "after_turn" && activeRunBySession.has(input.sessionId)) || productQueue.list(input.sessionId).length > 0) {
          await deps.sessionAdmission.loadExecutable(input.sessionId);
          await stagePendingVisualInput(productInput);
          const activeId = activeRunBySession.get(input.sessionId);
          const activeMethod = currentProductExecution()?.resolve !== undefined && activeId !== undefined
            && getRecord(activeId).executionBinding?.defaultSkill !== undefined;
          const explicit = await resolveSkillInput(input.sessionId, input.text);
          return productQueue.enqueue(productInput, activeMethod || currentProductExecution()?.defaultSkill !== undefined
            || explicit !== undefined, explicit?.skill.name);
        }
        const execution = await resolveProductExecution(productInput, currentProductExecution());
        return withProductExecution(execution, async () => {
          const preparedSkill = await prepareSkillInput(input.sessionId, productInput.text);
          const handle = await startRun({
          sessionId: productInput.sessionId, prompt: preparedSkill?.prompt ?? productInput.text,
          ...(preparedSkill !== undefined || productInput.inputArtifacts !== undefined
            ? { options: { ...(preparedSkill?.model !== undefined ? { model: preparedSkill.model } : {}), context: {
              inputArtifacts: productInput.inputArtifacts,
              rawUserInput: productInput.text,
              ...(preparedSkill ? { skillInvocation: preparedSkill.skillInvocation } : {}),
            } } as RuntimeKodaXOptions }
            : {}),
          productInput, permissionBroker: "runtime",
          ...(preparedSkill ? { prepare: preparedSkill.prepare } : {}),
        } as RuntimeTrustedStartRunInput, "runtime.runs.start");
          return { sessionId: handle.sessionId, inputId: productInput.inputId, runId: handle.runId, state: "submitted" as const };
        });
      });
    },

    async getInput(sessionId, inputId) {
      deps.ensureOpen();
      deps.persistence.assertPendingInputsReadable(sessionId);
      const queued = productQueue.read(sessionId, inputId);
      if (queued) return queued;
      const record = findAcceptedInput(sessionId, inputId);
      return record === undefined ? null : { sessionId, inputId, runId: record.runId, state: "submitted" };
    },

    async acceptedRun(input) {
      deps.ensureOpen();
      const record = findAcceptedInput(input.sessionId, input.inputId);
      if (record === undefined) return undefined;
      if (record.productInput?.digest !== inputIntentDigest(input, productExecutionIntentKey(currentProductExecution()))) {
        throw createRuntimeConflictError('Input ID already belongs to a different intent.', 0);
      }
      return record.runId;
    },

    async withdrawInput(sessionId, inputId) {
      deps.ensureOpen();
      deps.persistence.assertPendingInputsReadable(sessionId);
      return deps.sessionOperations.run(sessionId, async () => {
        await deps.sessionAdmission.assertRunAccess(sessionId);
        await withdrawPendingVisualInput(sessionId, inputId);
        const original = productQueue.withdraw(sessionId, inputId, undefined,
          runId => releaseSteerInput(sessionId, runId, inputId));
        // A steer image was staged for its Run; retrying withdrawal re-commits this idempotently.
        if (original.delivery === 'steer' && original.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
          await commitVisualWithdrawal(sessionId, inputId);
        }
        return original;
      });
    },

    cancelSession(input) {
      return sessionStopGate.run(input.sessionId, async () => {
        deps.ensureOpen();
        const requests = stoppingSessions.get(input.sessionId) ?? new Set<string>();
        const alreadyRequested = requests.has(input.requestId);
        let recorded = false;
        let completed = false;
        requests.add(input.requestId);
        stoppingSessions.set(input.sessionId, requests);
        try {
          const record = await prepareSessionStop(input);
          recorded = true;
          const targets = record.runIds.map((runId) => {
            const entry = deps.persistence.loadRunStatus(runId);
            if (entry === undefined || entry.status.sessionId !== input.sessionId || entry.status.sessionOrder === undefined
              || entry.status.sessionOrder > record.frontier) {
              throw sessionStopConflict("Session Stop control history is inconsistent", "control_record");
            }
            return entry;
          });
          const receipts: RuntimeRunStopReceipt[] = [];
          for (const entry of targets) {
            // abort owns the live/dead owner checks and verified checkpoint takeover.
            receipts.push(isTerminalRunPhase(entry.status.phase)
              ? runtimeRunStopReceipt({ ...entry, accepted: false, effectDeliveryAllowed: false })
              : await this.abort(entry.status.runId));
          }
          completed = true;
          return { ...input, frontier: record.frontier, receipts };
        } finally {
          // A partially delivered durable Stop must not launch its remaining
          // targets. Replaying the same request repairs it and releases the fence.
          if (completed || (!recorded && !alreadyRequested)) requests.delete(input.requestId);
          if (requests.size === 0) {
            stoppingSessions.delete(input.sessionId);
            if (!deps.isClosed()) drainNext(input.sessionId);
          }
        }
      });
    },

    async submitInput(input) {
      deps.ensureOpen();
      const trusted = input as RuntimeTrustedSubmitInput;
      trusted.assertAdmission?.();
      const afterRun = getRecord(input.afterRunId);
      if (afterRun.sessionId !== input.sessionId) {
        throw new Error(
          `Runtime continuation target ${input.afterRunId} does not belong to session ${input.sessionId}`,
        );
      }
      await assertRunRecordAccess(afterRun, true);
      if (input.delivery === "interrupt") {
        return submitInterruptInput(input, afterRun);
      }

      const queuesBehindSettlement =
        afterRun.phase === "unknown"
        && !afterRun.terminalEmitted;
      if (
        !isActiveRunPhase(afterRun.phase)
        && afterRun.phase !== "queued"
        && !queuesBehindSettlement
      ) {
        return {
          accepted: false,
          delivery: input.delivery,
          sessionId: input.sessionId,
          afterRunId: input.afterRunId,
          reason: "stale_run",
        };
      }

      let handle: RuntimeRunHandle;
      try {
        handle = await start(
          {
            sessionId: input.sessionId,
            input: input.input,
            ...(trusted.options !== undefined
              ? { options: trusted.options }
              : {}),
            ...(trusted.providerCredential !== undefined
              ? { providerCredential: trusted.providerCredential }
              : {}),
            ...(trusted.providerCredentialProvider !== undefined
              ? {
                  providerCredentialProvider:
                    trusted.providerCredentialProvider,
                }
              : {}),
            ...(trusted.providerCredentialAccess !== undefined
              ? { providerCredentialAccess: trusted.providerCredentialAccess }
              : {}),
            ...(trusted.origin !== undefined ? { origin: trusted.origin } : {}),
            ...(trusted.trustedRunId !== undefined
              ? { trustedRunId: trusted.trustedRunId }
              : {}),
            requiredAfterRunId: input.afterRunId,
            assertAdmission: trusted.assertAdmission,
          } as RuntimeTrustedStartRunInput,
          "runtime.runs.submitInput",
        );
      } catch (error: unknown) {
        if (!(error instanceof RuntimeContinuationStaleError)) throw error;
        return {
          accepted: false,
          delivery: input.delivery,
          sessionId: input.sessionId,
          afterRunId: input.afterRunId,
          reason: "stale_run",
        };
      }
      const sessionOrder = getRecord(handle.runId).sessionOrder;
      return {
        accepted: true,
        delivery: input.delivery,
        runId: handle.runId,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        sessionOrder,
      };
    },

    async await(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      if (run?.ownedByRuntime === true) {
        // Host settlement may already have deleted this temporary Session.
        // Its admitted identity still protects the owner-local result.
        await assertRunRecordAccess(run, run.admittedSessionContext?.runtimeInfo?.temporary === true);
        return run.result;
      }
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted) {
        await deps.sessionAdmission.assertRunAccess(persisted.status.sessionId);
        return resultFromStatus(
          await observePersistedRun(persisted, deps.runs.get(runId)),
        );
      }
      if (run) {
        await deps.sessionAdmission.assertRunAccess(run.sessionId);
        return run.result;
      }
      throw runNotFoundError(runId);
    },

    async get(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted) {
        if (run !== undefined) {
          await assertRunRecordAccess(run, true);
        } else {
          await deps.sessionAdmission.assertRunAccess(
            persisted.status.sessionId,
          );
        }
        if (
          run === undefined
          || !run.ownedByRuntime
          || isTerminalRunPhase(persisted.status.phase)
        ) {
          return observePersistedRun(persisted, run);
        }
      }
      if (run) {
        await assertRunRecordAccess(run, true);
        return statusFromRecord(run);
      }
      throw runNotFoundError(runId);
    },

    async list(filter) {
      deps.ensureOpen();
      if (filter?.sessionId !== undefined) {
        await deps.sessionAdmission.assertRunAccess(filter.sessionId);
      }
      const persistedEntries = deps.persistence.loadRunStatuses();
      const persistedStatuses = await Promise.all(
        persistedEntries.map((entry) =>
          observePersistedRun(entry, deps.runs.get(entry.status.runId))
        ),
      );
      const merged = new Map(
        persistedStatuses.map((status) => [status.runId, status]),
      );
      for (const run of deps.runs.values()) {
        const persisted = merged.get(run.runId);
        if (
          !run.ownedByRuntime
          || (persisted !== undefined && isTerminalRunPhase(persisted.phase))
        ) {
          continue;
        }
        merged.set(run.runId, statusFromRecord(run));
      }
      const matching = [...merged.values()].filter((status) =>
        runStatusMatchesFilter(status, filter)
      );
      return filterAdmittedRunStatuses(
        canonicalRuntimeRunStatuses(boundedRuntimeRunStatuses(matching)),
        deps.sessionAdmission,
        deps.actorRegistry,
      );
    },

    async inspect(filter) {
      deps.ensureOpen();
      if (filter?.sessionId !== undefined) {
        await deps.sessionAdmission.assertRunAccess(filter.sessionId);
      }
      const persistedEntries = deps.persistence.loadRunStatuses();
      const persistedStatuses = await Promise.all(
        persistedEntries.map((entry) =>
          inspectPersistedRun(entry, deps.runs.get(entry.status.runId))
        ),
      );
      const merged = new Map(
        persistedStatuses.map((status) => [status.runId, status]),
      );
      for (const run of deps.runs.values()) {
        if (!run.ownedByRuntime || isTerminalRunPhase(run.phase)) continue;
        merged.set(run.runId, statusFromRecord(run));
      }
      const matching = [...merged.values()].filter((status) =>
        runStatusMatchesFilter(status, filter)
      );
      return filterAdmittedRunStatuses(
        canonicalRuntimeRunStatuses(boundedRuntimeRunStatuses(matching)),
        deps.sessionAdmission,
        deps.actorRegistry,
      );
    },

    async inspectOne(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted !== undefined) {
        await deps.sessionAdmission.assertRunAccess(persisted.status.sessionId);
        return inspectPersistedRun(persisted, run);
      }
      if (run === undefined) return undefined;
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      return statusFromRecord(run);
    },

    async abort(runId) {
      deps.ensureOpen();
      // Serialize with input admission and queue drains on the same Session
      // gate so a plain stop cannot race a redirect's durable Stop write.
      const run = deps.runs.get(runId);
      const sessionId = run?.sessionId
        ?? deps.persistence.loadRunStatus(runId)?.status.sessionId;
      if (sessionId === undefined) {
        throw runNotFoundError(runId);
      }
      // rc.2 fix: an observer can predate the Run and only hold its durable
      // control record; reject the foreign owner before Session admission.
      const persisted = deps.persistence.loadRunStatus(runId);
      if (
        persisted?.owner !== undefined
        && persisted.owner.ownerId !== deps.runOwner.ownerId
        && !isTerminalRunPhase(persisted.status.phase)
      ) {
        // Startup may have left this Run alone because its owner did not
        // answer; Stop asks again so a since-dead owner does not pin it.
        const ownerState = await inspectRuntimeActorOwner(persisted.owner);
        if (persisted.status.phase === 'recovering' && persisted.status.contextRecovery?.checkpoint
          && !persisted.status.stop && !hasPersistedBlockingShellCleanups(persisted)
          && ownerState === 'dead' && persisted.actor === undefined) {
          return deps.sessionOperations.run(sessionId, async () => {
            await deps.sessionAdmission.assertRunAccess(sessionId);
            const reconciled = await reconcileIndependentActorRun(persisted, deps.sessionManager, deps.persistence, deps.bus);
            if (reconciled) {
              return runtimeRunStopReceipt({ accepted: false, effectDeliveryAllowed: false,
                status: reconciled.status, revision: reconciled.revision });
            }
            const actorSession = await deps.actorRegistry.forSession(sessionId);
            const recovery = deps.persistence.loadGenerationRecovery(runId);
            if (!recovery) throw new Error('Generation recovery instructions are unavailable.');
            deps.persistence.claimGenerationRecovery(runId, persisted.revision);
            const owned = recordFromPersistedStatus(persisted.status, true, undefined, persisted.actor);
            Object.assign(owned, { actorSession });
            owned.actorTurnBaseline = new Set(recovery.actorTurnBaseline);
            deps.runs.set(runId, owned);
            const stop = deps.persistence.requestRunStop(runId, 'runtime run aborted', deps.runOwner.ownerId);
            applyAuthoritativeRunStatus(owned, stop.status);
            const cancellation = await requestManagedActorCancellation(owned, 'runtime run aborted');
            if (cancellation.error) throw cancellation.error;
            markRunTerminal(deps.bus, deps.persistence, owned, 'cancelled', { code: 'cancelled', effectOutcome: 'known', message: 'runtime run aborted' });
            const final = deps.persistence.loadRunStatus(runId)!;
            return runtimeRunStopReceipt({ accepted: true, effectDeliveryAllowed: false, status: final.status, revision: final.revision });
          });
        }
        if (ownerState === 'alive') {
          throw createRuntimeConflictError(
            `Run ${runId} is owned by live Runtime ${persisted.owner.runtimeId}; stop it from that Runtime.`,
            persisted.revision,
          );
        }
        // Only a dead owner's restart terminal lets this Runtime settle the Stop.
        const recovered = ownerState === 'dead'
          ? await recoverDeadOwnerRun(persisted, persisted.owner)
          : undefined;
        if (recovered === undefined || !isTerminalRunPhase(recovered.phase)) {
          throw Object.assign(createRuntimeConflictError(
            recovered === undefined
              ? `Run ${runId} owner Runtime ${persisted.owner.runtimeId} could not be confirmed alive or dead; retry Stop.`
              : `Run ${runId} owner Runtime ${persisted.owner.runtimeId} is gone, but its recovery is not confirmed (${recovered.error ?? recovered.phase}); retry Stop.`,
            persisted.revision,
          ), { retryable: true });
        }
      }
      const stopOperation = deps.sessionOperations.run(sessionId, async () => {
        const receipt = await abortRun(runId);
        // The user stopped this Session's turn: its own background work keeps
        // running but starts no turn until the user speaks again.
        const run = deps.runs.get(runId);
        if (receipt.accepted && run?.independentActorRef === undefined
          && run?.admittedSessionContext?.runtimeInfo?.temporary !== true) wakeInbox.hold(sessionId, { reason: 'stop' });
        return receipt;
      });
      if (!pendingRunStops.has(runId)) {
        pendingRunStops.set(runId, stopOperation);
        void stopOperation.finally(() => {
          if (pendingRunStops.get(runId) === stopOperation) pendingRunStops.delete(runId);
        }).catch(() => { /* claim cleanup only */ });
      }
      return stopOperation;
    },

    async setModel(runId, model) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.model !== model;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, model };
      run.model = model;
      run.sessionControl?.setModel(model);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    async setProvider(runId, provider) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.provider !== provider;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, provider };
      run.provider = provider;
      run.sessionControl?.setProvider(provider);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    async setReasoning(runId, reasoning) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.reasoning !== reasoning;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, reasoning };
      run.reasoning = reasoning;
      run.sessionControl?.setReasoning(reasoning);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    wakes: {
      add(sessionId, wake) {
        deps.ensureOpen();
        if (!wakeInbox.add(sessionId, wake)) return false;
        wakeSessionSoon(sessionId);
        return true;
      },
      useExecution(resolve) { wakeExecution = resolve; },
      retry() { for (const sessionId of wakeInbox.sessions()) wakeSessionSoon(sessionId); },
    },
    wakeSummary: sessionId => wakeInbox.summary(sessionId),
    suggestion: sessionId => suggestionTracker.get(sessionId),
    backgroundShells: backgroundShellsOf,
    runningBackgroundShells: () => [...backgroundShells.values()].reduce((count, shells) => count + shells.listRunning().length, 0),

    /**
     * A Run that holds a goal binding folds the tokens in at its next step or
     * its end, so this write cannot race its own; otherwise they are recorded now.
     */
    async chargeGoal({ sessionId, tokens }) {
      deps.ensureOpen();
      if (!Number.isSafeInteger(tokens) || tokens < 1) {
        throw Object.assign(new Error('Goal tokens must be a positive integer.'), { code: 'invalid_params' });
      }
      await deps.sessionOperations.run(sessionId, async () => {
        const data = await deps.sessionAdmission.loadRequired(sessionId);
        const goal = data.lineage === undefined ? null : readLatestGoalState(data.lineage);
        if (goal === null) throw Object.assign(new Error('The Session has no goal to charge.'), { code: 'conflict' });
        const activeId = activeRunBySession.get(sessionId);
        if (activeId !== undefined && deps.runs.get(activeId)?.goalRuntime !== undefined) {
          const pending = pendingGoalUsageBySession.get(sessionId) ?? new Map<string, number>();
          pendingGoalUsageBySession.set(sessionId, pending);
          pending.set(goal.id, (pending.get(goal.id) ?? 0) + tokens);
          return;
        }
        const mutateLineage = deps.sessionManager.storage.mutateLineage;
        if (!mutateLineage) throw new Error('Session storage cannot record goal usage.');
        const { nextState, budgetLimited } = chargeGoalTokens(goal, tokens);
        const found = await mutateLineage.call(deps.sessionManager.storage, sessionId,
          current => appendGoalEntry(current, nextState, budgetLimited ? 'budget_limited' : 'updated'));
        if (!found) throw new Error(`Session not found while charging its goal: ${sessionId}`);
        deps.sessionViews.changed(sessionId, true);
      });
    },

    async stopBackground({ sessionId, shellId }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      const shells = backgroundShellsOf(sessionId);
      if (shellId !== undefined) return { stopped: shells.stop(shellId) ? 1 : 0 };
      // The user stopped this work, so what the stopped Agents report waits for them.
      wakeInbox.hold(sessionId, { reason: 'stop' });
      let stopped = shells.stopAll();
      const activeId = activeRunBySession.get(sessionId);
      const active = activeId === undefined ? undefined : deps.runs.get(activeId);
      if (active?.actorSession !== undefined) return { stopped: stopped + await stopChildrenOfRun(active) };
      if (!deps.actorRegistry.ownsAdmittedSession(sessionId)) return { stopped };
      const root = await deps.actorRegistry.root(sessionId);
      const { actors, rootPath } = await root.list();
      for (const actor of actors) {
        if (actor.path === rootPath || actor.state !== 'running' || actor.currentTurnId === undefined) continue;
        await root.interrupt(actor.path, 'The user stopped the background work.', undefined, actor.currentTurnId);
        stopped += 1;
      }
      return { stopped };
    },

    async closeAll(reason) {
      settingsSubscription.close();
      // Nothing is left to hear how a background command ends once this Host closes.
      for (const shells of backgroundShells.values()) shells.stopAll();
      sessionSchedules.close();
      releaseRootMailWatch();
      cancelSessionSuggestionRequest();
      cancelPromptCacheWarming();
      productQueue.close();
      const waitingForCheckpoint = [...deps.runs.values()].filter(run => run.ownedByRuntime
        && !run.stop && !hasBlockingShellCleanups(run)
        && run.contextRecovery?.children?.some(child => child.checkpoint)
        && run.generationWaiters?.size && run.activeEffectCount === run.generationWaiters.size);
      const closeOrSuspend = (run: RuntimeRunRecord): void => {
        if (run.ownedByRuntime && (run.contextRecovery?.checkpoint || run.contextRecovery?.children?.some(child => child.checkpoint))
          && !run.stop && !hasBlockingShellCleanups(run)
          && !run.activeEffectCount
          && (run.independentActorRef ? Boolean(run.contextRecovery?.checkpoint)
            : !run.actorSession?.rootControl().list().actors.some(actor => actor.path !== '/root'
            && actor.currentTurnId !== undefined && actor.state === 'running' && actor.kind !== 'workflow'
            && !run.actorSession!.rootControl().get(actor.path).turns.find(turn => turn.turnId === actor.currentTurnId)?.checkpoint))) {
          run.generationSuspended = true;
        }
        if (run.generationSuspended) {
          // Actor shutdown fences late settlements before closeRuntime aborts
          // these signals. Ordinary Run cancellation keeps its existing order.
          return;
        }
        if (
          run.ownedByRuntime
          && (
            run.phase === "queued"
            || isActiveRunPhase(run.phase)
            || run.phase === "unknown"
          )
        ) {
          cancelRun(run, reason, false);
        }
      };
      // Ordinary Runs must settle synchronously even when another Session
      // needs time to commit its interrupted wait receipt and checkpoint.
      for (const run of deps.runs.values()) {
        if (!waitingForCheckpoint.includes(run)) closeOrSuspend(run);
      }
      if (waitingForCheckpoint.length > 0) await Promise.all(waitingForCheckpoint.map(async run => {
        run.generationSuspensionRequested = true;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { run.generationSuspensionPrepared = undefined; resolve(); }, 5_000);
          run.generationSuspensionPrepared = () => { clearTimeout(timer); run.generationSuspensionPrepared = undefined; resolve(); };
          for (const wake of run.generationWaiters!) wake();
        });
        closeOrSuspend(run);
      }));
      await Promise.all([...deps.runs.values()].flatMap(run => run.independentActorRef && run.actorCancellation
        ? [run.actorCancellation] : []));
      activeRunBySession.clear();
      autoModeGuardrails.clear();
      autoModeStates.clear();
      queueBySession.clear();
    },
    async cleanupClientWork(principalId) {
      const withdrawnInputs: Array<{ sessionId: string; inputId: string }> = [];
      for (const sessionId of productQueue.clientSessions(principalId)) {
        withdrawnInputs.push(...await deps.sessionOperations.run(sessionId, async () => {
          for (const pending of productQueue.snapshot(sessionId).filter(value => value.principalId === principalId)) {
            await withdrawPendingVisualInput(sessionId, pending.input.inputId);
          }
          return productQueue.withdrawClient(principalId, sessionId);
        }));
      }
      const own = [...deps.runs.values()].filter(run => run.origin?.principalId === principalId);
      const active = own.filter(run => !isTerminalRunPhase(run.phase));
      const issues: string[] = [];
      let actorTurns: readonly Pick<AgentTurnRef, 'actorPath' | 'turnId'>[] = [];
      try {
        const actors = await deps.actorRegistry.quiesceClient(principalId);
        actorTurns = actors.turns;
        if (actors.unsettledTurnIds.length > 0) issues.push(`Actor executors remain unconfirmed: ${actors.unsettledTurnIds.join(', ')}`);
      }
      catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      await Promise.all(active.map(async run => {
        try {
          await deps.sessionOperations.run(run.sessionId, () => abortRun(run.runId));
          if (!await settleClientWork([run.result])) { issues.push(`Run ${run.runId} executor remains unconfirmed.`); return; }
          if (run.independentActorRef !== undefined) {
            const root = await deps.actorRegistry.root(run.sessionId);
            let cursor = root.eventSnapshot().at(-1)?.sequence ?? 0;
            while (['accepted', 'running'].includes(root.output(run.independentActorRef.actorPath, run.independentActorRef.turnId).state)) {
              const health = (await deps.actorRegistry.forSession(run.sessionId)).health();
              if (health.state === 'unknown') { issues.push(health.message ?? 'Actor settlement is unknown.'); break; }
              const event = await root.wait(cursor, 100);
              if (event) cursor = event.sequence;
            }
          }
        }
        catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      }));
      for (const run of own) {
        try { for (const entry of [...(run.shellCleanups?.values() ?? [])]) await entry.retry(); }
        catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
        if (!isTerminalRunPhase(run.phase) || (run.shellCleanups?.size ?? 0) > 0 || run.shellEffectDrain !== undefined) {
          issues.push(`Run ${run.runId} cleanup is unconfirmed.`);
        }
      }
      for (const sessionId of new Set(active.map(run => run.sessionId))) {
        try { await drainProductInputs(sessionId); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime.input-queue', level: 'error',
          message: `Another client's queued input could not be submitted after client exit: ${sessionId}`, detail: error }); }
      }
      for (const persisted of deps.persistence.loadRunStatuses()) {
        if (persisted.status.origin?.principalId !== principalId || !Array.isArray(persisted.shellCleanups)
          || persisted.shellCleanups.length === 0 || deps.runs.get(persisted.status.runId)?.ownedByRuntime) continue;
        try {
          if (!await recoverPersistedShellCleanups(persisted.status, deps.persistence)) issues.push(`Run ${persisted.status.runId} retained Shell cleanup is unconfirmed.`);
        } catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      }
      return { actorTurns, operationIds: [], runIds: active.map(run => run.runId), withdrawnInputs,
        state: issues.length === 0 ? 'succeeded' : 'unknown', issues };
    },
    async retryShellCleanups() {
      for (const run of deps.runs.values()) {
        if (!run.ownedByRuntime) {
          const persisted = deps.persistence.loadRunStatus(run.runId);
          if (isTerminalRunPhase(run.phase) && Array.isArray(persisted?.shellCleanups)
            && persisted.shellCleanups.length > 0
            && !hasPersistedBlockingShellCleanups(persisted)) {
            try { await recoverPersistedShellCleanups(statusFromRecord(run), deps.persistence); }
            catch (error: unknown) {
              emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "warn",
                message: `Deferred Shell cleanup remains unavailable during Host close for Run ${run.runId}.`, detail: error });
            }
          }
          continue;
        }
        for (const entry of [...(run.shellCleanups?.values() ?? [])]) {
          try { await entry.retry(); }
          catch (error: unknown) {
            emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "error",
              message: `Runtime close could not verify Shell cleanup for Run ${run.runId}.`, detail: error });
            if (entry.reference.deferred === true) continue;
            throw Object.assign(createRuntimeConflictError("Shell cleanup failed; retry Runtime close", 0),
              { retryable: true, denialSource: "shell_cleanup", cause: error });
          }
        }
        if (run.shellEffectDrain !== undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([run.shellEffectDrain.promise,
              new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
          } finally { if (timer !== undefined) clearTimeout(timer); }
        }
        if (hasBlockingShellCleanups(run) || run.shellEffectDrain !== undefined) {
          throw Object.assign(createRuntimeConflictError("Shell process cleanup is unconfirmed; retry Runtime close", 0),
            { retryable: true, denialSource: "shell_cleanup" });
        }
      }
    },
    releaseSession(sessionId) {
      cancelSessionSuggestionRequest(sessionId);
      suggestionTracker.delete(sessionId);
      cancelPromptCacheWarming(sessionId);
      backgroundShells.get(sessionId)?.stopAll();
      backgroundShells.delete(sessionId);
      sessionSchedules.release(sessionId);
      productQueue.releaseSession(sessionId);
      autoModeGuardrails.delete(sessionId);
      for (const run of deps.runs.values()) {
        if (run.sessionId === sessionId) autoModeStates.delete(run.runId);
      }
    },
    getAutoModeStats(sessionId) {
      const activeRunId = activeRunBySession.get(sessionId);
      const state = activeRunId === undefined
        ? undefined
        : autoModeStates.get(activeRunId);
      return state === undefined
        ? undefined
        : {
            classifierHealth: breakerShouldFallback(state.breaker, Date.now())
              ? "degraded"
              : "healthy",
            denials: state.denials,
            breaker: state.breaker,
          };
    },
  };
  return service;
}
