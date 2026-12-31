import { createClientInteractionService, type RuntimeHandoffService } from '../client-interactions.js';
import { createClientStartupProgressReporter } from '../client-startup-progress.js';
import { createExecutionFactsStore } from '../execution-facts.js';
import { createHostIntegrations } from '../host-integrations.js';
import { createRuntimeActorOwnerLiveness } from '../runtime-actor-owner-liveness.js';
import { createRuntimeAgentBindingService } from '../runtime-agent-binding.js';
import { createRuntimeAgentExecutorPlaneStore } from '../runtime-agent-store.js';
import { LOCAL_RUNTIME_BUILD } from '../runtime-build-identity.js';
import { mergeLegacyRuntimeProfileState } from '../runtime-daemon/profile-state-merge.js';
import { acquireRuntimeSessionStorageOwner, releaseRuntimeDaemonLock, RUNTIME_HOST_SLOT } from '../runtime-daemon/state.js';
import { createRuntimeMemoryService } from '../runtime-memory.js';
import { createAsrtSkillScriptRunner } from '../sandbox-runtime.js';
import { createSessionRecoveryTracker } from '../session-recovery.js';
import { resolveWindowsSandboxV2Executable } from '../windows-sandbox-v2.js';
import { actorGenerationRunId } from './actor-generation.js';
import { observeActorHealth } from './actor-health.js';
import { createRuntimeAgentActorRegistry } from './actor-registry.js';
import { createRuntimeArtifactStore } from './artifact-store.js';
import { createHostBackgroundWork } from './background-work.js';
import { hostCapabilities } from './capabilities.js';
import { readRuntimeConfig, registerRuntimeConfiguredCustomProviders, resolveRuntimeConfigFile } from './config-values.js';
import { normalizeError } from './errors.js';
import { createHostFacade } from './host-facade.js';
import { validateHostOptions } from './host-options.js';
import type { RuntimeCompactionControl, RuntimeRunRecord, RuntimeRunServiceInternal } from './internal-types.js';
import { prepareHostInvocations } from './invocation-preparation.js';
import { DEFAULT_PERMISSION_TIMEOUT_MS, DEFAULT_USER_INPUT_TIMEOUT_MS } from './limits.js';
import { resolveRuntimeConfigHome, resolveRuntimeSessionsDir, resolveRuntimeStateHome } from './paths.js';
import { parseRuntimePermissionGrant } from './permission-grants.js';
import { createRuntimePermissionRegistry } from './permission-registry.js';
import { createRuntimePersistence } from './persistence.js';
import { createHostProductCommands } from './product-commands.js';
import { recoverPersistedRuns } from './run-recovery.js';
import { createRuntimeRunService } from './run-service.js';
import { isTerminalRunPhase, runtimeSessionActiveRunOwner, withLastRun } from './run-state.js';
import { createRuntimeSessionAdmission } from './session-admission.js';
import { createSessionEventBridge } from './session-events.js';
import { initializeSessionMcp } from './session-mcp.js';
import { createRuntimeSessionOperationGate } from './session-operations.js';
import { createRuntimeSessionService } from './session-service.js';
import { createRuntimeSessionSettingsOwner } from './session-settings-owner.js';
import { createHostSessionViews } from './session-views.js';
import { createHostShutdown } from './shutdown.js';
import { createSkillResolutionEvidenceStore } from './skill-resolution-evidence.js';
import type { CreateKodaXHostRuntimeOptions, KodaXRuntime, RuntimeIdentity } from './types.js';
import { createRuntimeUserInputRegistry } from './user-input-registry.js';
import { createHostWorkflows } from './workflow-service.js';
import {
  type AgentActorOwner,
  type AgentExecutorPlane,
  AgentExecutorPlaneInitializationError,
  cleanupRegisteredManagedChildren,
  createAgentExecutorPlane,
  emitKodaXDiagnostic,
  getAgentConfigPath,
  importApprovedLearnedSkills,
  installWindowsProcessHelper,
  registerRuntimeAgentHome,
} from '@kodax-ai/agent';
import * as hostInfrastructure from '../headless.js';
import { createSessionManager } from '../headless.js';
import { installCliWindowsProcessHelper } from '@kodax-ai/llm';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/** @internal The CLI Host and isolated core tests construct the execution owner here. */
export async function createKodaXHostRuntime(
  options: CreateKodaXHostRuntimeOptions = {},
): Promise<KodaXRuntime> {
  // Bash cleanup and CLI providers read process snapshots on the Host loop; the
  // native helper keeps each read to tens of milliseconds instead of a PowerShell second.
  if (process.platform === "win32") {
    let helperPath: string | undefined;
    const resolveHelper = () => (helperPath ??= resolveWindowsSandboxV2Executable().path);
    installWindowsProcessHelper(resolveHelper);
    installCliWindowsProcessHelper(resolveHelper);
  }
  if (options.sharedDaemonHost !== true) {
    return createKodaXRuntimeInternal(options);
  }
  const runtimeId = options.daemonHostRuntimeId ?? `rt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const sessionsDir = resolveRuntimeSessionsDir(options) ?? path.join(getAgentConfigPath(), "sessions");
  const owner = acquireRuntimeSessionStorageOwner(sessionsDir, runtimeId);
  let released = false;
  const releaseOwner = (): void => {
    if (released) return;
    if (!releaseRuntimeDaemonLock(owner)) {
      throw new Error("Unable to release the product Host Session storage owner; retry close.");
    }
    released = true;
  };
  try {
    createClientStartupProgressReporter(options.onStartupProgress)({ stage: 'initializing', phase: 'recovery' });
    if ((options.profile ?? RUNTIME_HOST_SLOT) === RUNTIME_HOST_SLOT) {
      mergeLegacyRuntimeProfileState(resolveRuntimeStateHome(options), parseRuntimePermissionGrant);
    }
    await cleanupRegisteredManagedChildren({
      configHome: resolveRuntimeConfigHome(options) ?? getAgentConfigPath(),
    });
    const runtime = await createKodaXRuntimeInternal({ ...options, daemonHostRuntimeId: runtimeId });
    return {
      ...runtime,
      async close() {
        await runtime.close();
        releaseOwner();
      },
    };
  } catch (error: unknown) {
    try {
      releaseOwner();
    } catch (cleanupError: unknown) {
      throw new AggregateError([error, cleanupError], "Product Host initialization and owner cleanup failed.");
    }
    throw error;
  }
}

const pendingRuntimeInitializationCleanup = new Map<string, () => Promise<void>>();

async function createKodaXRuntimeInternal(
  options: CreateKodaXHostRuntimeOptions,
): Promise<KodaXRuntime> {
  validateHostOptions(options);
  const reportStartupProgress = createClientStartupProgressReporter(options.onStartupProgress);
  reportStartupProgress({ stage: 'initializing', phase: 'runtime' });
  const embeddedCapabilities = hostCapabilities(options);

  const identity: RuntimeIdentity = {
    runtimeId:
      options.daemonHostRuntimeId ??
      `rt_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    mode: "embedded",
    profile: options.profile ?? "default",
    startedAt: new Date().toISOString(),
    version: process.env.KODAX_VERSION ?? hostInfrastructure.KODAX_VERSION,
    build: LOCAL_RUNTIME_BUILD,
    isolation: "inline",
  };
  const configHome = resolveRuntimeConfigHome(options) ?? getAgentConfigPath();
  // Learned Skills no longer load at runtime; every Host entry copies the approved
  // ones into user Skills once, before any Session discovers Skills. Never throws.
  await importApprovedLearnedSkills(configHome);
  const sessionsDir = resolveRuntimeSessionsDir(options);
  const initializationKey = JSON.stringify([configHome, path.resolve(sessionsDir ?? path.join(configHome, 'sessions'))]);
  const previousInitialization = pendingRuntimeInitializationCleanup.get(initializationKey);
  if (previousInitialization) { await previousInitialization(); pendingRuntimeInitializationCleanup.delete(initializationKey); }
  const sessionManager = createSessionManager(
    sessionsDir ? { sessionsDir, configHome } : { configHome },
  );
  const sessionOperations = createRuntimeSessionOperationGate();
  const configFile = resolveRuntimeConfigFile(options);
  registerRuntimeConfiguredCustomProviders(configFile);
  const ownerLiveness = await createRuntimeActorOwnerLiveness({
    onError(error) {
      emitKodaXDiagnostic({
        source: "runtime.owner",
        level: "error",
        message: `Runtime owner liveness endpoint failed for ${identity.runtimeId}.`,
        detail: normalizeError(error),
      });
    },
  });
  let agentPlane: AgentExecutorPlane | undefined;
  let agentStore: ReturnType<typeof createRuntimeAgentExecutorPlaneStore> | undefined;
  let startupIntegrations: Awaited<ReturnType<typeof createHostIntegrations>> | undefined;
  let failedPlaneCleanup: (() => Promise<void>) | undefined;
  let initializedClose: (() => Promise<void>) | undefined;
  let releaseRuntimeAgentHome: (() => void) | undefined;
  const cleanupInitialization = async (): Promise<void> => {
    if (initializedClose) { await initializedClose(); return; }
    await failedPlaneCleanup?.();
    await agentPlane?.close();
    agentStore?.close();
    await startupIntegrations?.close();
    releaseRuntimeAgentHome?.();
    await ownerLiveness.close();
  };
  try {
    const runOwner: AgentActorOwner = {
      ownerId: `runtime_${randomUUID().replace(/-/g, "")}`,
      runtimeId: identity.runtimeId,
      pid: process.pid,
      startedAt: identity.startedAt,
      livenessId: ownerLiveness.id,
      livenessPort: ownerLiveness.port,
    };
    const persistence = createRuntimePersistence(options, runOwner);
    const sessionAdmission = createRuntimeSessionAdmission(
      identity.profile,
      sessionManager,
      options.sharedDaemonHost === true,
      id => persistence.sideChats.admits(id),
    );
    const executionFacts = createExecutionFactsStore(configHome, runOwner, sessionsDir);
    if (options.externalAgents) agentStore = createRuntimeAgentExecutorPlaneStore(path.join(persistence.runtimeDir, "agents"), { exclusive: true });
    agentPlane = options.externalAgents
      ? await createAgentExecutorPlane({
          factories: options.externalAgents.factories,
          policy: options.externalAgents.policy,
          credentialBroker: options.externalAgents.credentialBroker,
          artifactPolicy: options.externalAgents.artifactPolicy,
          store: agentStore,
        }).catch((error: unknown) => {
          if (error instanceof AgentExecutorPlaneInitializationError) failedPlaneCleanup = error.retryCleanup;
          throw error;
        })
      : undefined;

    const runs = new Map<string, RuntimeRunRecord>();
    // Views call back into services assembled below once a Session is observed.
    const sessionViews = createHostSessionViews({
      sessionManager, sessionAdmission, get sessionService() { return sessionService; },
      get sessionRecoveries() { return sessionRecoveries; }, runs,
      get settingsOwner() { return settingsOwner; }, configFile, options, persistence,
      get runService() { return runService; }, get interactions() { return interactions; },
    });
    const { bus, sessionListChanged, repoIntelEngine, sessionListListeners } = createSessionEventBridge({ configHome, executionFacts, runs, sessionViews });
    const settingsOwner = createRuntimeSessionSettingsOwner(persistence, bus,
      sessionId => sessionManager.storage.isDraft(sessionId), () => ({
        ...(options.defaultProvider === undefined ? {} : { provider: options.defaultProvider }),
        ...(options.defaultModel === undefined ? {} : { model: options.defaultModel }),
        ...readRuntimeConfig(configFile),
      }));
    const permissions = createRuntimePermissionRegistry(
      bus,
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS,
      persistence,
    );
    const userInputs = createRuntimeUserInputRegistry(
      bus,
      options.userInputTimeoutMs ?? DEFAULT_USER_INPUT_TIMEOUT_MS,
      id => persistence.sideChats.admits(id),
    );
    let handoffsService: RuntimeRunServiceInternal['handoffs'] | undefined;
    const interactionRegistries = {
      userInputs: userInputs.service,
      permissions: permissions.service,
      handoffs: {
        listPending: (filter?: { readonly sessionId?: string }) =>
          handoffsService ? handoffsService.listPending(filter) : Promise.resolve([]),
        respond: (
          requestId: string,
          response: Parameters<RuntimeHandoffService['respond']>[1],
        ) =>
          handoffsService
            ? handoffsService.respond(requestId, response)
            : Promise.resolve({ requestId, accepted: false, status: 'already_resolved' as const }),
      },
    };
    const interactions = createClientInteractionService(interactionRegistries);
    const artifacts = createRuntimeArtifactStore();
    const workflows = createHostWorkflows({
      configHome, get sessionService() { return sessionService; },
      get runService() { return runService; }, runs,
    });
    const sessionRecoveries = createSessionRecoveryTracker((sessionId) => {
      sessionViews.changed(sessionId);
      sessionListChanged();
    });
    const {
      onActorHealthChanged,
      setActorSettlementFenceHandler,
      waitForActorHealthResolution,
      waitForActorHealthChange,
    } = observeActorHealth({
      sessionRecoveries, runs, bus, persistence,
      get runService() { return runService; },
    });
    const actorRegistry = createRuntimeAgentActorRegistry(
      sessionManager,
      identity,
      ownerLiveness,
      sessionAdmission,
      agentPlane,
      options.externalAgents?.defaultContext,
      onActorHealthChanged,
      (sessionId, root, event) => {
        if (!event.turnId || !['turn_completed', 'turn_failed', 'turn_interrupted'].includes(event.kind)) return;
        const record = runs.get(actorGenerationRunId(sessionId, event.turnId));
        if (!record?.ownedByRuntime || record.independentActorRef?.actorPath !== event.actorPath) return;
        const turn = root.get(event.actorPath).turns.find(value => value.turnId === event.turnId);
        if (turn) runService.settleIndependentActor(record, turn);
      },
      // Only a Run that run.recover can restart resumes the turns it checkpointed.
      ownerRunId => {
        const saved = persistence.loadRunStatus(ownerRunId);
        return saved !== undefined && saved.actor === undefined && !isTerminalRunPhase(saved.status.phase);
      },
    );
    reportStartupProgress({ stage: 'initializing', phase: 'recovery' });
    await recoverPersistedRuns({ persistence, runs, sessionManager, bus });
    let closed = false;
    // Set when the Host quiesces this Runtime ahead of close(): clients are still
    // connected, so a refused request names the shutdown instead of a dead Runtime.
    let hostClosing = false;
    const {
      scheduleManagedTaskMaintenance,
      runMemoryWork,
      noteWorkAbort,
      pendingManagedTaskMaintenance,
      pendingMemoryWork,
      clientMemoryWork,
    } = createHostBackgroundWork({ get closed() { return closed; }, configHome });
    const ensureOpen = (): void => {
      if (hostClosing) {
        throw Object.assign(new Error("KodaX runtime is shutting down and admits no new work."), { code: 'conflict' as const });
      }
      if (closed) {
        throw new Error("KodaX runtime is closed");
      }
    };

    reportStartupProgress({ stage: 'initializing', phase: 'mcp' });
    // This Runtime loads trusted code and grants from configHome, which can differ from the process agent home.
    releaseRuntimeAgentHome = registerRuntimeAgentHome(configHome);
    const integrations = await createHostIntegrations(configHome,
      readRuntimeConfig(path.join(configHome, "config.json")), reportStartupProgress);
    startupIntegrations = integrations;
    const { sessionMcpStore, sharedElicitSurface } = await initializeSessionMcp({ persistence, integrations, reportStartupProgress, sessionManager });
    // FEATURE_298 T31 — shared manual-compaction occupancy: the Session
    // service registers it around the ungated model call; run admission and
    // Session mutations consult it so no writer interleaves with the
    // compaction's whole-lineage commit.
    const activeCompactions = new Set<string>();
    const compactionControls = new Map<string, RuntimeCompactionControl>();
    const skillResolutionEvidence = createSkillResolutionEvidenceStore({ hostId: identity.runtimeId });
    const { invocations, reviewPreparation, preparationController, preparations } = prepareHostInvocations({
      ensureOpen,
      sessionAdmission,
      settingsOwner,
      activeCompactions,
      configHome,
      sessionOperations,
      extensionSkillEntries: (sessionId) => (
        sessionId ? integrations.forSession(sessionId) : integrations.global
      )?.listSkillPathRegistrations?.(),
    });
    const runService = await createRuntimeRunService({
      persistDraftMcp: sessionMcpStore.persistCurrent,
      invocations,
      repoIntelEngine,
      activeCompactions,
      extensionRuntime: (sessionId) => integrations.forSession(sessionId),
      executionFacts,
      deleteTemporarySession: (sessionId, options) => sessionService.deleteTemporary(sessionId, options),
      onFirstUserInputAccepted: (sessionId, text) => sessionService.scheduleAutoTitle(sessionId, text),
      sessionViews,
      bus,
      defaultModel: options.defaultModel,
      defaultProvider: options.defaultProvider,
      defaultConfigHome: configHome,
      execPolicy: options.execPolicy,
      autoReview: options.autoReview,
      hostToolCeiling: options.hostToolCeiling,
      ensureOpen,
      isClosed: () => closed,
      scheduleManagedTaskMaintenance,
      runMemoryWork,
      artifacts,
      permissions,
      userInputs,
      enableSharedInteractions: options.sharedDaemonHost === true,
      persistence,
      runOwner,
      runs,
      sessionManager,
      sessionAdmission,
      sessionOperations,
      agentPlane,
      defaultAgentContext: options.externalAgents?.defaultContext,
      actorRegistry,
      setActorSettlementFenceHandler,
      waitForActorHealthResolution,
      waitForActorHealthChange,
      sessionRecoveries,
      settingsOwner,
      skillResolutionEvidence,
    });
    handoffsService = runService.handoffs;
    let beginCloseTranscriptSnapshots: (() => void) | undefined;
    let closeTranscriptSnapshots: (() => Promise<void>) | undefined;
    const sessionService = createRuntimeSessionService({
      identity,
      configHome,
      manager: sessionManager,
      bus,
      persistence,
      ensureOpen,
      activeRunOwner: (sessionId) =>
        runtimeSessionActiveRunOwner(sessionId, runs, persistence),
      settingsOwner,
      listRuns: (sessionId) => runService.list({ sessionId }),
      inspectRuns: (sessionId) => runService.inspect({ sessionId }),
      inspectRun: (runId) => runService.inspectOne(runId),
      listPendingPermissions: (sessionId) => permissions.service.listPending({ sessionId }),
      readAutoModeStats: (sessionId) => runService.getAutoModeStats(sessionId),
      sessionOperations,
      withActorSessionFileMutation: (sessionId, operation, mutation) =>
        actorRegistry.mutateSessionFile(sessionId, operation, mutation),
      onSessionDeleted: (sessionId) => {
        sessionViews.release(sessionId);
        runService.releaseSession(sessionId);
        permissions.releaseSession(sessionId);
        skillResolutionEvidence.releaseSession(sessionId);
      },
      admission: sessionAdmission,
      registerTranscriptSnapshotCleanup: (beginClose, cleanup) => {
        beginCloseTranscriptSnapshots = beginClose;
        closeTranscriptSnapshots = cleanup;
      },
      sessionViews,
      integrations,
      sessionMcpStore,
      activeCompactions,
      cancel: (input) => runService.cancelSession(input),
      stopBackground: (input) => runService.stopBackground(input),
      chargeGoal: (input) => runService.chargeGoal(input),
      schedules: runService.schedules,
      executionFacts,
      compactionControls,
      hostDefault: { provider: options.defaultProvider, model: options.defaultModel },
      recoveries: sessionRecoveries,
      sessionListChanged,
      attachLastRun: (session) => withLastRun(runs.values(), session),
    });
    const managedWorkspaceRoot = path.join(
      options.homeDir ? path.resolve(options.homeDir) : os.homedir(),
      "kodax_a2a_server_workspace",
      encodeURIComponent(identity.profile),
    );
    const bindingService = createRuntimeAgentBindingService({
      configHome,
      managedWorkspaceRoot,
      defaultProvider: options.defaultProvider,
      defaultModel: options.defaultModel,
      runs: runService,
      sessions: sessionService,
      createSkillScriptRunner: (input) =>
        createAsrtSkillScriptRunner({
          ...input,
          snapshotRoot: path.join(managedWorkspaceRoot, "bindings"),
        }),
    });

    // FEATURE_298 T36 — Host-owned Memory management; identity derives from
    // (configHome, projectRoot), never from caller-supplied identity.
    const memory = createRuntimeMemoryService({
      configHome,
      ensureOpen,
    });

    const productCommands = createHostProductCommands({
      integrations, invocations, reviewPreparation, workflows, runService, ensureOpen,
      sessionAdmission, settingsOwner, sessionOperations, runs, persistence, activeCompactions,
    });

    const { closeRuntime, quiesceForHostClose } = createHostShutdown({
      compactionControls, preparationController, runService, permissions, userInputs, runs, bus,
      noteWorkAbort, beginCloseTranscriptSnapshots, sessionOperations, preparations,
      closeTranscriptSnapshots, pendingManagedTaskMaintenance, pendingMemoryWork, actorRegistry,
      agentPlane, agentStore, repoIntelEngine, integrations, releaseRuntimeAgentHome,
      sharedElicitSurface, ownerLiveness, sessionRecoveries, sessionViews, persistence,
      skillResolutionEvidence,
      setClosing(closing) { closed = true; hostClosing = closing; },
    });

    initializedClose = closeRuntime;
    return createHostFacade({
      ensureOpen, sessionAdmission, configFile, settingsOwner, identity, executionFacts,
      embeddedCapabilities, sessionService, runService, persistence, bus, sessionListListeners,
      permissions, userInputs, interactions, workflows, memory, invocations, productCommands,
      options, sessionViews, configHome, integrations, artifacts, sessionManager, actorRegistry,
      pendingMemoryWork, pendingManagedTaskMaintenance, agentPlane, bindingService,
      sessionOperations, runMemoryWork, runOwner, repoIntelEngine, runs, closeRuntime,
      clientMemoryWork, compactionControls, quiesceForHostClose, skillResolutionEvidence,
    });
  } catch (error) {
    try { await cleanupInitialization(); }
    catch (cleanup) {
      pendingRuntimeInitializationCleanup.set(initializationKey, cleanupInitialization);
      throw new AggregateError([error, cleanup], 'Runtime initialization and ownership cleanup failed; retry the same storage scope.');
    }
    throw error;
  }
}
