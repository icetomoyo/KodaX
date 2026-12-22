import { liveRuns } from './loop-delay.js';
import { toClientConfig } from '../client-settings.js';
import { resolveExecutionConfig } from '../execution-config.js';
import type { ExecutionFactsStore } from '../execution-facts.js';
import type { createHostIntegrations } from '../host-integrations.js';
import type { RuntimeAgentBindingService } from '../runtime-agent-binding.js';
import { registerClientWorkCleanup, settleClientWork } from '../runtime-client-work.js';
import { type HostCloseQuiesce, registerHostCloseQuiesce } from '../runtime-host-close.js';
import type { RuntimeInvocationService } from '../runtime-invocations.js';
import type { RuntimeMemoryService } from '../runtime-memory.js';
import type { RuntimeProductCommandService } from '../runtime-product-commands.js';
import { applySessionPolicy, parseSessionPolicy } from '../session-policy.js';
import type { SessionViewOwner } from '../session-view.js';
import { usableSessionRoots } from '../session-writable-roots.js';
import { sideRequester } from '../side-chat.js';
import { actorGenerationRunId } from './actor-generation.js';
import { createRuntimeAdminService } from './admin-service.js';
import { createRuntimeAgentService } from './agent-service.js';
import { createRuntimeSessionAutoModeGuardrail } from './auto-mode.js';
import type { createHostBackgroundWork } from './background-work.js';
import { createRuntimeCatalogService } from './catalog-service.js';
import { createRuntimeConfigService } from './config-service.js';
import { readRuntimeConfig } from './config-values.js';
import { buildEffectiveRuntimeOptions } from './effective-options.js';
import { wrapKodaXEvents } from './event-wrapper.js';
import type {
  RuntimeAgentActorRegistry,
  RuntimeArtifactStore,
  RuntimeCompactionControl,
  RuntimeEventBus,
  RuntimePermissionRegistry,
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import { createRuntimeMcpService } from './mcp-service.js';
import { captureRuntimeFailureDetail } from './run-failure.js';
import { buildRunOptions } from './run-options.js';
import {
  isManagedRunShellReference,
  recordFromPersistedStatus,
  resultFromStatus,
  saveRunStatusSafely,
  statusFromRecord,
} from './run-state.js';
import { resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import { withoutRuntimeSessionSnapshot } from './session-summary.js';
import { runtimeAutoReviewPolicy } from './shell-policy.js';
import type { SkillResolutionEvidenceStore } from './skill-resolution-evidence.js';
import { createRuntimeStatusService } from './status-service.js';
import type {
  CreateKodaXHostRuntimeOptions,
  KodaXRuntime,
  RuntimeIdentity,
  RuntimeInteractionService,
  RuntimeRunResult,
  RuntimeSessionService,
} from './types.js';
import { createUnsupportedCredentialService, createUnsupportedHostToolService } from './unsupported-services.js';
import { type createRuntimeWorkflowService, protectRuntimeWorkflowProject } from './workflow-service.js';
import { resolveSessionPreparationRoot } from './workspace-sandbox-roots.js';
import { type AgentActorOwner, type AgentExecutorPlane, cleanupManagedRunChildProcess } from '@kodax-ai/agent';
import {
  getAllRegisteredTools,
  inspectRepoIntelligenceProject,
  isSameFilesystemPath,
  KODAX_DEFAULT_PROVIDER,
  listRunScopedTools,
  loadExecPolicy,
  prepareRepoIntelligenceProject,
  type RepoIntelSupervisor,
  resolveWorkMode,
  withExtensionRuntimeContext,
} from '@kodax-ai/coding';
import type { SessionManager } from '../headless.js';
import { runWithProviderRequestAbortSignal, runWithProviderRequestObserver } from '@kodax-ai/llm';

export function createHostFacade({
  ensureOpen, sessionAdmission, configFile, settingsOwner, identity, executionFacts,
  embeddedCapabilities, sessionService, runService, persistence, bus, sessionListListeners,
  permissions, userInputs, interactions, workflows, memory, invocations, productCommands, options,
  sessionViews, configHome, integrations, artifacts, sessionManager, actorRegistry,
  pendingMemoryWork, pendingManagedTaskMaintenance, agentPlane, bindingService, sessionOperations,
  runMemoryWork, runOwner, repoIntelEngine, runs, closeRuntime, clientMemoryWork,
  compactionControls, quiesceForHostClose, skillResolutionEvidence,
}: {
  readonly ensureOpen: () => void;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly configFile: string | undefined;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly identity: RuntimeIdentity;
  readonly executionFacts: ExecutionFactsStore;
  readonly embeddedCapabilities: Record<string, unknown>;
  readonly sessionService: RuntimeSessionService;
  readonly runService: RuntimeRunServiceInternal;
  readonly persistence: RuntimePersistence;
  readonly bus: RuntimeEventBus;
  readonly sessionListListeners: Set<() => void>;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly interactions: RuntimeInteractionService;
  readonly workflows: ReturnType<typeof createRuntimeWorkflowService>;
  readonly memory: RuntimeMemoryService;
  readonly invocations: RuntimeInvocationService;
  readonly productCommands: RuntimeProductCommandService;
  readonly options: CreateKodaXHostRuntimeOptions;
  readonly sessionViews: SessionViewOwner;
  readonly configHome: string;
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly artifacts: RuntimeArtifactStore;
  readonly sessionManager: SessionManager;
  readonly actorRegistry: RuntimeAgentActorRegistry;
  readonly pendingMemoryWork: Set<Promise<void>>;
  readonly pendingManagedTaskMaintenance: Set<Promise<void>>;
  readonly agentPlane: AgentExecutorPlane | undefined;
  readonly bindingService: RuntimeAgentBindingService;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly runMemoryWork: ReturnType<typeof createHostBackgroundWork>['runMemoryWork'];
  readonly runOwner: AgentActorOwner;
  readonly repoIntelEngine: RepoIntelSupervisor | undefined;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly closeRuntime: () => Promise<void>;
  readonly clientMemoryWork: ReturnType<typeof createHostBackgroundWork>['clientMemoryWork'];
  readonly compactionControls: Map<string, RuntimeCompactionControl>;
  readonly quiesceForHostClose: (deadlineMs: number) => Promise<HostCloseQuiesce>;
  readonly skillResolutionEvidence: SkillResolutionEvidenceStore;
}): KodaXRuntime {
  const inspectProject = async (sessionId: string, prewarm: boolean) => {
    ensureOpen();
    const session = await sessionAdmission.loadRequired(sessionId);
    const config = readRuntimeConfig(configFile);
    const settings = resolveEffectiveRuntimeSessionSettings(config, (await settingsOwner.read(sessionId)).value, true);
    const workspaceRoot = resolveSessionPreparationRoot(session, settings);
    const context = { executionCwd: workspaceRoot, gitRoot: session.gitRoot };
    const status = prewarm ? await prepareRepoIntelligenceProject(context, { mode: settings.repoIntelligenceMode })
      : inspectRepoIntelligenceProject(context, { mode: settings.repoIntelligenceMode });
    return { ...status, sessionId, runtimeId: identity.runtimeId, workspaceRoot };
  };
  const runtime: KodaXRuntime = {
    statistics: {
      read: async sessionId => { ensureOpen(); await sessionAdmission.assertRunAccess(sessionId); return executionFacts.service.read(sessionId); },
      readRequests: async (sessionId, input) => { ensureOpen(); await sessionAdmission.assertRunAccess(sessionId); return executionFacts.service.readRequests(sessionId, input); },
      readTools: async (sessionId, input) => { ensureOpen(); await sessionAdmission.assertRunAccess(sessionId); return executionFacts.service.readTools(sessionId, input); },
    },
    identity,
    capabilities: embeddedCapabilities,
    sessions: sessionService,
    runs: runService,
    events: {
      subscribe(filter, listener) {
        const principal = sideRequester.getStore();
        if (!persistence.sideChats.admits(filter.sessionId, principal)) throw new Error('Side session is not admitted.');
        return bus.service.subscribe(filter, listener);
      },
      onSessionListChanged(listener) {
        sessionListListeners.add(listener);
        return { close: () => { sessionListListeners.delete(listener); } };
      },
    },
    permissions: permissions.service,
    userInputs: userInputs.service,
    interactions,
    credentials: createUnsupportedCredentialService(),
    executionBindings: {
      async register() { throw new Error('Execution bindings require a shared daemon client.'); },
      async revoke() { return false; },
    },
    hostTools: createUnsupportedHostToolService(),
    workflows,
    memory,
    invocations: { ...invocations, ...productCommands },
    config: createRuntimeConfigService(ensureOpen, {
      configFile,
      defaultProvider: options.defaultProvider,
      defaultModel: options.defaultModel,
      onChanged: () => sessionViews.configurationChanged(),
    }),
    catalog: {
      ...createRuntimeCatalogService(ensureOpen, configFile, configHome, integrations.global, async sessionId => {
        const session = await sessionAdmission.loadRequired(sessionId);
        const settings = (await settingsOwner.read(sessionId)).value;
        return { root: resolveSessionPreparationRoot(session, settings), dirs: settings.skillDirs, allowed: parseSessionPolicy(session.runtimeInfo?.policy)?.skills };
      }, skillResolutionEvidence),
      inspectRepoIntelligence: sessionId => inspectProject(sessionId, false),
      prewarmRepoIntelligence: sessionId => inspectProject(sessionId, true),
      async executionTools(sessionId) {
        ensureOpen();
        await sessionAdmission.loadRequired(sessionId);
        return withExtensionRuntimeContext(async () => {
          return getAllRegisteredTools().map(tool => ({ name: tool.name, sideEffect: tool.sideEffect,
            planModeAllowed: tool.planModeAllowed === true }));
        }, integrations.forSession(sessionId));
      },
    },
    mcp: createRuntimeMcpService(ensureOpen, configFile, integrations.global),
    artifacts: artifacts.service,
    status: createRuntimeStatusService({
      identity,
      permissions,
      userInputs,
      listRuns: (filter) => runService.list(filter),
      sessionManager,
      sessionAdmission,
      workflows,
      actors: actorRegistry,
      pendingBackgroundWork: () => pendingMemoryWork.size + pendingManagedTaskMaintenance.size + runService.runningBackgroundShells(),
    }),
    admin: createRuntimeAdminService(agentPlane),
    agents: createRuntimeAgentService(
      agentPlane,
      bindingService,
      actorRegistry,
      sessionAdmission,
      sessionOperations,
      ensureOpen,
      (sessionId, trusted) => async (execution) => {
        const session = await sessionAdmission.loadExecutable(sessionId);
        const settings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(configFile),
          (await settingsOwner.read(sessionId)).value, true);
        const runId = actorGenerationRunId(sessionId, execution.turn.turnId);
        // A turn a client starts is bound as a Run of the Session is: by its policy, then by the Host's tools.
        const hostTools = options.hostToolCeiling?.();
        const effective = applySessionPolicy(applySessionPolicy(buildEffectiveRuntimeOptions({
          ...resolveExecutionConfig(toClientConfig(readRuntimeConfig(configFile))),
          extensionRuntime: trusted.actorExtensionRuntime?.(runId, integrations.forSession(sessionId))
          ?? integrations.forSession(sessionId) }, settings, [], session),
        parseSessionPolicy(session.runtimeInfo?.policy)),
        hostTools === undefined ? undefined : { tools: hostTools });
        await protectRuntimeWorkflowProject(effective.context?.executionCwd);
        const provider = effective.provider ?? options.defaultProvider ?? KODAX_DEFAULT_PROVIDER;
        const startedAt = new Date().toISOString();
        const record = recordFromPersistedStatus({ runId, sessionId, phase: 'running', startedAt, provider,
          sessionOrder: await persistence.nextSessionOrder(sessionId), origin: trusted.origin }, true);
        Object.assign(record, { actorSession: await actorRegistry.forSession(sessionId) });
        Object.assign(record, { hadProviderCredential: trusted.providerCredentialAccessFactory !== undefined });
        record.recoveryRequiresExtensionRuntime = trusted.actorExtensionRuntime !== undefined;
        record.recoveryToolCeiling = [trusted.tools, effective.executionToolCeiling?.tools]
          .reduce<readonly string[] | undefined>((allowed, tools) => tools === undefined ? allowed
            : allowed === undefined ? tools : allowed.filter(tool => tools.includes(tool)), undefined);
        record.turnId = execution.turn.turnId;
        Object.assign(record, { independentActorRef: { actorPath: execution.actor.path, turnId: execution.turn.turnId, createdAt: execution.turn.createdAt },
          admittedSessionContext: { gitRoot: session.gitRoot, runtimeInfo: session.runtimeInfo } });
        record.permissionMode = settings.permissionMode;
        const actorWorkspaceRoot =
          effective.context?.gitRoot ??
          effective.context?.executionCwd ??
          session.runtimeInfo?.workspaceRoot ??
          session.gitRoot;
        const actorRoots = usableSessionRoots(settings, actorWorkspaceRoot);
        record.writableRoots = actorRoots.writableRoots;
        record.readOnlyRoots = actorRoots.readOnlyRoots;
        record.permissionBroker = 'runtime';
        record.abortController = new AbortController();
        const signal = AbortSignal.any([execution.signal, record.abortController.signal]);
        let resolveResult!: (result: RuntimeRunResult | PromiseLike<RuntimeRunResult>) => void;
        Object.assign(record, { result: new Promise<RuntimeRunResult>(resolve => { resolveResult = resolve; })
          .then(withoutRuntimeSessionSnapshot) });
        const execPolicy = await loadExecPolicy({ userConfigDir: configHome, projectRoot: session.gitRoot,
          trustProjectPolicy: options.execPolicy?.trustedProjectRoots?.some(root => isSameFilesystemPath(root, session.gitRoot)) === true,
          adminRules: options.execPolicy?.adminRules });
        record.execPolicyRules = execPolicy.rules;
        record.execPolicyErrors = execPolicy.errors;
        record.autoReviewPolicy = runtimeAutoReviewPolicy(readRuntimeConfig(configFile));
        const guardrail = createRuntimeSessionAutoModeGuardrail({ runId, sessionId, provider,
          model: effective.modelOverride ?? effective.model, autoReviewPolicy: record.autoReviewPolicy,
          administratorPolicy: options.autoReview?.administratorPolicy, modelGuidance: options.autoReview?.modelGuidance,
          options: effective, permissions, cache: new Map(), states: new Map(), settingsOwner, configHome,
          getRecord: () => record, onPhase: (active, phase) => { active.phase = phase; saveRunStatusSafely(bus, persistence, active, statusFromRecord(active)); } });
        await guardrail.prepare?.();
        const { events, authorizeForcedPermission } = wrapKodaXEvents({ record, bus, executionFacts,
          toolCeiling: record.recoveryToolCeiling,
          executionTarget: { kind: 'actor_turn', actorPath: execution.actor.path, turnId: execution.turn.turnId }, display: {}, permissions, userInputs,
          enableSharedInteractions: true, onPlanApproved: async () => false, onTurnStarted: () => {},
          onPhase: phase => { if (!record.generationSuspended) record.phase = phase; },
          // An independent Actor turn does not outlive its Host, so it saves no recovery instructions.
          onContextRecoveryPrepared: () => {},
          onContextRecoveryChanged: () => { saveRunStatusSafely(bus, persistence, record, statusFromRecord(record)); },
          onEffectiveConfigChanged: () => { saveRunStatusSafely(bus, persistence, record, statusFromRecord(record)); },
          onStage: () => {}, onMidTurnUserMessages: () => {} });
        events.runMemoryWork = work => runMemoryWork(work, record.origin?.principalId);
        events.registerShellCleanup = (reference, retry) => {
          if (!isManagedRunShellReference(reference, runId)) throw new Error('Invalid Actor Shell cleanup binding.');
          const entries = record.shellCleanups ??= new Map();
          if (entries.has(reference.registrationId)) throw new Error('Duplicate Actor Shell cleanup binding.');
          const save = () => {
            const persisted = persistence.loadRunStatus(runId);
            if (!persisted || persisted.owner?.ownerId !== runOwner.ownerId) throw new Error('Actor cleanup owner changed.');
            persistence.saveRunShellCleanups(runId, [...entries.values()].map(entry => entry.reference), persisted.revision);
          };
          const release = (outcome?: 'deferred') => {
            if (outcome === 'deferred') {
              const entry = entries.get(reference.registrationId);
              if (entry) entry.reference = { ...entry.reference, deferred: true };
            } else entries.delete(reference.registrationId);
            save();
            const turn = record.actorSession?.rootControl().get(execution.actor.path).turns
              .find(value => value.turnId === execution.turn.turnId);
            if (turn && turn.state !== 'accepted' && turn.state !== 'running') runService.settleIndependentActor(record, turn);
          };
          entries.set(reference.registrationId, { reference, retry: async () => {
            await retry();
            if (!entries.has(reference.registrationId)) return;
            const outcome = await cleanupManagedRunChildProcess(reference, { configHome });
            if (outcome.status === 'verified') { release(); outcome.release(); }
            else release('deferred');
          } });
          save(); return release;
        };
        const runOptions = buildRunOptions({ record, events, authorizeForcedPermission, repoIntelEngine,
          options: { ...effective, abortSignal: signal, guardrails: [...(effective.guardrails ?? []), guardrail] },
          defaultConfigHome: configHome, provider, model: effective.modelOverride ?? effective.model, sessionManager,
          hasPendingInputs: () => false, consumePendingInputs: async () => [] });
        record.start = { prompt: execution.turn.objective, inputArtifacts: [], options: effective, resolve: resolveResult };
        const allowed = record.recoveryToolCeiling;
        trusted.assertAdmission?.();
        runs.set(runId, record);
        if (!saveRunStatusSafely(bus, persistence, record, statusFromRecord(record))) {
          runs.delete(runId); throw new Error('Independent Actor execution could not be persisted.');
        }
        runService.stopAtTimeLimit(record, record.result!);
        return { signal, tools: allowed, options: runOptions,
          run: operation => runWithProviderRequestObserver(fact => executionFacts.provider(sessionId,
            { kind: 'actor_turn', actorPath: execution.actor.path, turnId: execution.turn.turnId }, fact),
            () => runWithProviderRequestAbortSignal(signal, operation)),
          parentCtx: {
          ...runOptions.context, workMode: resolveWorkMode(runOptions), gitRoot: runOptions.context?.gitRoot ?? session.gitRoot,
          executionCwd: runOptions.context?.executionCwd ?? session.gitRoot,
          backups: new Map<string, string>(), sessionId, parentEvents: events,
          parentAgentConfig: { provider, model: effective.modelOverride ?? effective.model,
            compaction: effective.compaction, contextDiagnostics: true },
          extensionRuntime: runOptions.extensionRuntime,
          ...(allowed === undefined ? {} : { excludeTools: [...new Set([
            ...(runOptions.context?.excludeTools ?? []), ...[...getAllRegisteredTools(), ...listRunScopedTools(runOptions.extensionRuntime)]
              .filter(tool => !allowed.includes(tool.name)).map(tool => tool.name),
          ])] }),
          guardrails: runOptions.guardrails,
        }, release: (_result, error) => {
          if (record.generationSuspended) { resolveResult(resultFromStatus(statusFromRecord(record))); return; }
          record.independentExecutorSettled = true;
          if (error !== undefined) {
            record.failureDetail = captureRuntimeFailureDetail(error, record);
            record.error = record.failureDetail.safeMessage;
          }
          if (record.actorSession?.health().state === 'unknown') runService.settleIndependentActor(record);
        } };
      },
      options.externalAgents?.defaultContext,
    ),
    close: closeRuntime,
  };

  liveRuns.set(runtime.runs, runs);
  registerClientWorkCleanup(runtime, async principalId => {
    const reviews = [...(clientMemoryWork.get(principalId) ?? [])];
    for (const review of reviews) review.controller.abort(new Error('Client exit requested'));
    const own = [...compactionControls.values()].filter(control => control.principalId === principalId);
    for (const control of own) control.controller.abort(new Error('Client exit requested'));
    const [result] = await Promise.all([runService.cleanupClientWork(principalId),
      settleClientWork([...reviews.map(review => review.settled), ...own.map(control => control.settled)])]);
    const memoryUnsettled = (clientMemoryWork.get(principalId)?.size ?? 0) > 0;
    const compactionUnsettled = own.some(control => [...compactionControls.values()].includes(control));
    const issues = [...result.issues, ...(memoryUnsettled ? ['Client memory work remains unconfirmed.'] : []),
      ...(compactionUnsettled ? ['Client compaction remains unconfirmed.'] : [])];
    return { ...result, operationIds: own.map(control => control.operationId),
      ...(issues.length > 0 ? { state: 'unknown' as const, issues } : {}) };
  });
  registerHostCloseQuiesce(runtime, ({ deadlineMs }) => quiesceForHostClose(deadlineMs));
  return runtime;
}
