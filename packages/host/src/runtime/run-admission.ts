import { discoverSessionSkills } from '../runtime-invocations.js';
import { toClientConfig } from '../client-settings.js';
import { resolveExecutionConfig } from '../execution-config.js';
import { assertExecutionWorkMode, createExecutionToolPolicy } from '../execution-profile.js';
import { currentProductExecution, productExecutionIntentKey, productExecutionRunKey, withProductExecution } from '../product-execution-authorization.js';
import { sameRequester } from '../requester-identity.js';
import { prepareRuntimeVisualInput } from '../runtime-visual-input.js';
import { collectEphemeralBlobIds, inputIntentDigest } from '../session-input-queue.js';
import { applySessionPolicy, parseRunOptions, parseSessionPolicy, sessionPolicyLimits } from '../session-policy.js';
import { SESSION_WAKE_SOURCE } from '../session-wake.js';
import { usableSessionRoots } from '../session-writable-roots.js';
import { isSideId, SIDE_INSTRUCTIONS, sideCanDeliver, sideLetterRejection, sideRequester, sideToolRuntime } from '../side-chat.js';
import { createRuntimeSessionAutoModeGuardrail } from './auto-mode.js';
import { readRuntimeConfig } from './config-values.js';
import { buildEffectiveRuntimeOptions } from './effective-options.js';
import {
  createRuntimeConflictError,
  createRuntimeCredentialUnavailableError,
  normalizeError,
  RuntimeContinuationStaleError,
} from './errors.js';
import type {
  PersistedRuntimeRunStatus,
  RuntimeGenerationRecovery,
  RuntimeRunInputOperation,
  RuntimeRunRecord,
  RuntimeTrustedStartRunInput,
} from './internal-types.js';
import { normalizeRuntimeRunInput, previewQueuedInput, retiredRunInputWarnings } from './run-input.js';
import { createRunId, isActiveRunPhase, resultFromStatus, statusFromRecord } from './run-state.js';
import { fullSideLineage } from './session-admission.js';
import {
  assertSessionSettingsAllowed,
  assertWorkModeUnchanged,
  canonicalizeRuntimeSessionSettingsPatch,
  capturedSessionDefaults,
  resolveEffectiveRuntimeSessionSettings,
  sessionHasWorkModeHistory,
} from './session-settings.js';
import { withoutRuntimeSessionSnapshot } from './session-summary.js';
import { loadRunExecPolicy, runtimeAutoReviewPolicy } from './shell-policy.js';
import type { RuntimeKodaXOptions, RuntimeRunHandle, RuntimeRunResult, RuntimeStartRunInput } from './types.js';
import { isRecord } from './validation.js';
import { protectRuntimeWorkflowProject, withConfiguredWorkflowLimits, workflowRunsProjectKey } from './workflow-service.js';
import { migrateLegacyWorkspaceSandboxRoots } from './workspace-sandbox-roots.js';
import { emitKodaXDiagnostic, enqueueWithArtifacts } from '@kodax-ai/agent';
import {
  assertKodaXPromptSpec,
  assertScriptExecutorAvailable,
  assertWorkModeAvailable,
  buildPromptMessageContent,
  buildSessionGoalRuntimeBinding,
  getAllRegisteredTools,
  KODAX_DEFAULT_PROVIDER,
  type KodaXMessage,
  type KodaXSessionData,
  listRunScopedTools,
  parseScriptInvocationInput,
  resolveProviderModelDescriptors,
  resolveToolMode,
  resolveWorkMode,
} from '@kodax-ai/coding';
import { createProviderCredentialLeaseScope } from '@kodax-ai/llm';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunSuggestions } from './run-suggestions.js';
import type { createRunAccess } from './run-access.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunQueue } from './run-queue.js';
import { messageConsumesInput } from './consumed-input.js';

/** Read before the opening input is saved: an empty, user-facing Session still on its first-input title. */
function isUntitledUserSession(session: KodaXSessionData, sessionId: string): boolean {
  return !isSideId(sessionId)
    && session.messages.length === 0
    && session.scope !== 'managed-task-worker'
    && session.runtimeInfo?.temporary !== true
    && (session.runtimeInfo?.titleSource ?? 'first_input') === 'first_input';
}

interface AdmissionDependencies {
  readonly suggestions: ReturnType<typeof createRunSuggestions>;
  readonly access: ReturnType<typeof createRunAccess>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly queue: ReturnType<typeof createRunQueue>;
}

export function createRunAdmission(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'artifacts' | 'autoReview' | 'defaultAgentContext' | 'defaultConfigHome'
  | 'defaultModel' | 'defaultProvider' | 'ensureOpen' | 'execPolicy' | 'extensionRuntime'
  | 'hostToolCeiling' | 'isClosed' | 'onFirstUserInputAccepted' | 'permissions' | 'persistence'
  | 'runs' | 'sessionAdmission' | 'sessionManager' | 'sessionOperations' | 'sessionRecoveries'
  | 'sessionViews' | 'persistDraftMcp' | 'settingsOwner' | 'userInputs' | 'waitForActorHealthResolution'
>, owners: AdmissionDependencies) {
  const { clearSessionSuggestion } = owners.suggestions;
  const { assertContinuationTarget, assertRunRecordAccess, findAcceptedInput, immediateInputRunId } = owners.access;
  const {
    activeRunBySession,
    assertSessionNotCompacting,
    autoModeGuardrails,
    autoModeStates,
    pendingGoalUsageBySession,
    productQueue,
    stoppingSessions,
    wakeInbox,
  } = owners.inputState;
  const { getRecord } = owners.ownership;
  const { enqueue, publishRunUpdate, startRecord } = owners.queue;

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
      input.options?.maxProviderAttempts !== undefined
      || input.options?.maxDurationMs !== undefined
      || input.options?.maxTokens !== undefined
      || input.options?.wrapUpOnLastIter !== undefined
    ) {
      parseRunOptions({
        budget: {
          ...(input.options.maxProviderAttempts !== undefined ? { maxProviderAttempts: input.options.maxProviderAttempts } : {}),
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
        const requester = trustedInput.origin ?? execution ?? sideRequester.getStore();
        if (!sameRequester(accepted.origin, requester) || accepted.productInput?.digest !== inputDigest) {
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
    let loadedExecutable = trustedInput.preloadedExecutable;
    if (requiredAfterRun !== undefined && admittedSessionContext === undefined) {
      throw new RuntimeContinuationStaleError(requiredAfterRun.runId);
    }
    if (admittedSessionContext === undefined) {
      assertSessionNotCompacting(input.sessionId);
      const session = loadedExecutable ?? await deps.sessionAdmission.loadExecutable(
        input.sessionId,
      );
      loadedExecutable = session;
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
        const previousStatus = previous
          ? (deps.persistence.loadRunStatus(previous.runId)?.status ?? statusFromRecord(previous))
          : (await deps.persistence.loadRunStatusesAsync())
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
    const { execPolicy, trustedProjectExecPolicySnapshotPath } = await loadRunExecPolicy(
      options.context?.gitRoot ?? admittedSessionContext.gitRoot, deps.defaultConfigHome, deps.execPolicy,
    );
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
    const sessionOrder = recovery?.persisted.status.sessionOrder ?? await deps.persistence.nextSessionOrder(input.sessionId);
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
      ...(trustedInput.productBatch !== undefined ? { productBatch: trustedInput.productBatch } : {}),
      phase: isQueued ? "queued" : "running",
      ...((execution?.key !== undefined || input.credential !== undefined || input.hostTools !== undefined
        || trustedInput.providerCredentialAccess !== undefined)
        ? { productExecutionKey: productExecutionRunKey(execution) ?? `runtime-bound:${runId}` } : {}),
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
      ...(() => {
        const ephemeralBlobIds = collectEphemeralBlobIds(options.context?.prompt);
        return ephemeralBlobIds.length > 0 ? { ephemeralBlobIds } : {};
      })(),
      interruptInputOpen: false,
      result,
      start: {
        ...((settings.skillDirs?.length
          || (recovery !== undefined && options.context?.skillInvocation?.exactBinding !== undefined))
          && !options.context?.skillRegistry ? {
          skillRegistry: await discoverSessionSkills(
            runWorkspaceRoot ?? process.cwd(),
            deps.defaultConfigHome,
            settings.skillDirs,
            deps.extensionRuntime(input.sessionId)?.listSkillPathRegistrations?.(),
          ),
        } : {}),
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
      const session = loadedExecutable ?? await deps.sessionAdmission.loadExecutable(input.sessionId);
      if (typedByUser && productInput !== undefined && isUntitledUserSession(session, input.sessionId)) {
        firstUserInputText = productInput.text;
      }
      const originalContent = buildPromptMessageContent(normalizedInput.prompt, effectiveOptions.context?.inputArtifacts);
      const visualInput = await prepareRuntimeVisualInput({ sessionId: input.sessionId, inputId: canonicalInputId,
        sessionsDir: deps.sessionManager.storage.getSessionsDir(), content: originalContent, session, runId,
        productIntentDigest: record.productInput?.digest, inputIds: trustedInput.productBatch });
      const content = visualInput.content;
      // A promotion write can fail after the canonical input is saved, before
      // its Run is registered. Append under the Session write lock so retries
      // never duplicate an input and concurrent rewinds / same-content inputs
      // from another instance are preserved against the latest active path.
      const found = await deps.sessionManager.storage.appendInputMessage(input.sessionId, {
        inputId: canonicalInputId,
        message: {
          role: "user",
          content,
          inputId: canonicalInputId,
          ...(sideWake ? { _synthetic: true, _source: 'side-wake' } : {}),
          ...(wake ? { _synthetic: true, _source: SESSION_WAKE_SOURCE, inputIds: wake.ids, ...wake.fields } : {}),
          ...(trustedInput.productBatch ? { inputIds: trustedInput.productBatch } : {}),
          timestamp: startedAt,
        },
        ...(visualInput.records.length ? { extensionRecords: visualInput.records } : {}),
        matchesInput: messageConsumesInput,
        onInputConflict: () => createRuntimeConflictError('Input ID already belongs to a different intent.', 0),
      });
      loadedExecutable = undefined;
      if (!found) {
        throw new Error(`Session ${input.sessionId} was removed before user input could be saved.`);
      }
      record.canonicalInputId = canonicalInputId;
    }
    // Promotion can fail after saving the input. Complete its settings write
    // before dispatch, including a later low-level Run on that durable Session.
    if (!deps.sessionManager.storage.isDraft(input.sessionId)) {
      deps.persistDraftMcp(input.sessionId);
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
          ...(deps.sessionManager.storage.readGoalState ? {
            readGoalState: id => deps.sessionManager.storage.readGoalState!(id),
          } : {}),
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
    if (isQueued) {
      await enqueue(record);
    } else {
      const launchFailure = await startRecord(record);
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
  return { startRun, start };
}
