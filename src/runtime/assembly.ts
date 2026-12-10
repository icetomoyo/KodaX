import { createClientInteractionService, type RuntimeHandoffService } from '../client-interactions.js';
import { toClientConfig, toClientSessionSettings } from '../client-settings.js';
import { createClientStartupProgressReporter } from '../client-startup-progress.js';
import { assembleConversationHistoryEntry, readFollowingMessage } from '../conversation-entry-reader.js';
import { resolveExecutionConfig } from '../execution-config.js';
import { createExecutionFactsStore } from '../execution-facts.js';
import { createHostIntegrations } from '../host-integrations.js';
import { createRepoIntelEngineHost, relayRunEventToRepoIntel } from '../repo-intel-engine-host.js';
import { contextWaiting } from '../run-waiting.js';
import { createRuntimeActorOwnerLiveness, inspectRuntimeActorOwners } from '../runtime-actor-owner-liveness.js';
import { createRuntimeAgentBindingService } from '../runtime-agent-binding.js';
import { createRuntimeAgentExecutorPlaneStore } from '../runtime-agent-store.js';
import { LOCAL_RUNTIME_BUILD } from '../runtime-build-identity.js';
import { registerClientWorkCleanup, settleClientWork } from '../runtime-client-work.js';
import { mergeLegacyRuntimeProfileState } from '../runtime-daemon/profile-state-merge.js';
import { acquireRuntimeSessionStorageOwner, releaseRuntimeDaemonLock, RUNTIME_HOST_SLOT } from '../runtime-daemon/state.js';
import { type HostCloseQuiesce, registerHostCloseQuiesce } from '../runtime-host-close.js';
import { createRuntimeInvocationService, type RuntimeInvocationService } from '../runtime-invocations.js';
import { createRuntimeMemoryService } from '../runtime-memory.js';
import { createRuntimeProductCommandService } from '../runtime-product-commands.js';
import { createRuntimeReviewPreparationService } from '../runtime-review-preparation.js';
import { createAsrtShellSandbox, createAsrtSkillScriptRunner, sandboxRuntimeCapability } from '../sandbox-runtime.js';
import { applySessionPolicy, parseSessionPolicy } from '../session-policy.js';
import { createSessionRecoveryTracker } from '../session-recovery.js';
import {
  committedSessionOutputIds,
  persistSessionViewItems,
  restoreSessionContentItems,
  restoreSessionViewItems,
  SessionViewOwner,
} from '../session-view.js';
import { usableSessionRoots } from '../session-writable-roots.js';
import { sideRequester } from '../side-chat.js';
import { resolveWindowsSandboxV2Executable } from '../windows-sandbox-v2.js';
import { actorGenerationRunId } from './actor-generation.js';
import { createRuntimeAgentActorRegistry } from './actor-registry.js';
import { createRuntimeAdminService } from './admin-service.js';
import { createRuntimeAgentService } from './agent-service.js';
import { createRuntimeArtifactStore } from './artifact-store.js';
import { createRuntimeSessionAutoModeGuardrail } from './auto-mode.js';
import { listRuntimeCommands } from './catalog-discovery.js';
import { createRuntimeCatalogService } from './catalog-service.js';
import { createRuntimeConfigService } from './config-service.js';
import { readRuntimeConfig, registerRuntimeConfiguredCustomProviders, resolveRuntimeConfigFile } from './config-values.js';
import { resolveClientContextBudget } from './context-budget.js';
import { buildEffectiveRuntimeOptions } from './effective-options.js';
import {
  createRuntimeConflictError,
  createRuntimeResyncError,
  isTransientConversationBoundaryError,
  normalizeError,
  runtimeErrorCode,
} from './errors.js';
import { wrapKodaXEvents } from './event-wrapper.js';
import { createRuntimeEventBus, SESSION_LIST_EVENTS } from './events.js';
import { writeRuntimeTextAtomic } from './file-locks.js';
import type {
  PersistedRuntimeRunStatus,
  RuntimeCompactionControl,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeTrustedStartRunInput,
  RuntimeTrustedWorkflowStartInput,
} from './internal-types.js';
import {
  assertRuntimeTimeout,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  DEFAULT_USER_INPUT_TIMEOUT_MS,
  MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
} from './limits.js';
import { isTerminalRuntimeEvent } from './live-projection.js';
import { createRuntimeMcpService } from './mcp-service.js';
import { resolveRuntimeConfigHome, resolveRuntimeSessionsDir, resolveRuntimeStateHome } from './paths.js';
import { parseRuntimePermissionGrant } from './permission-grants.js';
import { createRuntimePermissionRegistry } from './permission-registry.js';
import { createRuntimePersistence } from './persistence.js';
import { captureRuntimeFailureDetail } from './run-failure.js';
import { backgroundShellsView, buildRunOptions } from './run-options.js';
import { interruptPersistedNonTerminalRun, recoverPersistedShellCleanups } from './run-recovery.js';
import { createRuntimeRunService } from './run-service.js';
import {
  applyAuthoritativeRunStatus,
  compareRunStatusRecency,
  hasPersistedBlockingShellCleanups,
  isManagedRunShellReference,
  isTerminalRunPhase,
  recentRunStatuses,
  reconcileIndependentActorRun,
  recordFromPersistedStatus,
  resultFromStatus,
  runtimeSessionActiveRunOwner,
  saveRunStatusSafely,
  statusFromRecord,
  withLastRun,
} from './run-state.js';
import { createRuntimeSessionAdmission, fullSideLineage } from './session-admission.js';
import { createRuntimeSessionOperationGate } from './session-operations.js';
import { createRuntimeSessionService } from './session-service.js';
import { createRuntimeSessionSettingsOwner } from './session-settings-owner.js';
import { assertSessionMutationAllowed, resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import { withoutRuntimeSessionSnapshot } from './session-summary.js';
import { runtimeAutoReviewPolicy } from './shell-policy.js';
import { createRuntimeStatusService } from './status-service.js';
import type {
  CreateKodaXHostRuntimeOptions,
  KodaXRuntime,
  RuntimeConversationHistorySliceEntry,
  RuntimeIdentity,
  RuntimeRunResult,
  RuntimeRunStatus,
} from './types.js';
import { createUnsupportedCredentialService, createUnsupportedHostToolService } from './unsupported-services.js';
import { createRuntimeUserInputRegistry } from './user-input-registry.js';
import { isRecord } from './validation.js';
import { createRuntimeWorkflowService, protectRuntimeWorkflowProject, workflowStartText } from './workflow-service.js';
import { resolveSessionPreparationRoot, sameHostPath } from './workspace-sandbox-roots.js';
import {
  type AgentActorOwner,
  type AgentControllerHealth,
  type AgentExecutorPlane,
  AgentExecutorPlaneInitializationError,
  cleanupManagedRunChildProcess,
  cleanupRegisteredManagedChildren,
  createAgentExecutorPlane,
  emitKodaXDiagnostic,
  getActiveMcpCallContext,
  getActiveUserInteraction,
  getAgentConfigPath,
  importApprovedLearnedSkills,
  installWindowsProcessHelper,
  type McpServerConfig,
  registerRuntimeAgentHome,
  setActiveUserInteraction,
  type UserInteraction,
  type UserInteractionPromptContext,
} from '@kodax-ai/agent';
import {
  estimateTokens,
  getAllRegisteredTools,
  isSameFilesystemPath,
  KODAX_DEFAULT_PROVIDER,
  type KodaXEvents,
  type KodaXMessage,
  listRunScopedTools,
  loadExecPolicy,
  recoverWorkflowRunCleanups,
  resolveWorkMode,
  toolBash,
  withExtensionRuntimeContext,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import { createSessionManager } from '@kodax-ai/host/headless';
import {
  installCliWindowsProcessHelper,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
} from '@kodax-ai/llm';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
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
  assertRuntimeTimeout(
    "permissionTimeoutMs",
    options.permissionTimeoutMs,
    0,
  );
  assertRuntimeTimeout(
    "userInputTimeoutMs",
    options.userInputTimeoutMs,
    0,
  );
  if (
    options.daemonHostRuntimeId !== undefined &&
    options.sharedDaemonHost !== true
  ) {
    throw new Error(
      "daemonHostRuntimeId is reserved for a claimed shared daemon owner.",
    );
  }
  if (
    options.daemonHostRuntimeId !== undefined &&
    !/^rt_[a-f0-9]{12}$/.test(options.daemonHostRuntimeId)
  ) {
    throw new Error("Invalid shared daemon Runtime owner identity.");
  }
  if (options.mode !== undefined && options.mode !== "embedded") {
    throw new Error(`Unsupported KodaX runtime mode: ${String(options.mode)}`);
  }
  const reportStartupProgress = createClientStartupProgressReporter(options.onStartupProgress);
  reportStartupProgress({ stage: 'initializing', phase: 'runtime' });
  // Single capability source for both the requirement gate and the public facade
  // metadata: what the embedded Runtime asserts it can satisfy is exactly what it
  // advertises on `runtime.capabilities`.
  const embeddedCapabilities: Record<string, unknown> = {
    productClient: { version: 1 },
    sessionPromotion: { version: 1 },
    productExecutionBinding: { version: 1 },
    productInputRecovery: { version: 1 },
    productExecutionModeConstraint: { version: 1 },
    promptSpec: { version: 1 },
    sessionDrafts: { version: 1 },
    productHistoryBoundaries: { version: 1 },
    sideChat: { version: 1 },
    productHistoryTurnResolution: { version: 2 },
    productHistoryLocation: { version: 2 },
    productExecutionAuthorization: { version: 2 },
    productExecutionProfile: { version: 2 },
    repoIntelligenceDiagnostics: { version: 1 },
    productExitControl: { version: 1 },
    productExecutionFacts: { version: 1 },
    productActorAuthorization: { version: 1 },
    providerProbeAuthorization: { version: 1 },
    providerCredentialConnectionBinding: { version: 1 },
    workflowSettingsDefaults: { version: 1 },
    externalAgents: options.externalAgents !== undefined,
    afterTurnInput: { version: 1 },
    interruptInput: { version: 1, availability: "per_run" },
    toolHookAsk: { version: 1 },
    contextCompaction: {
      version: 3,
      alwaysOn: true,
      absoluteThreshold: true,
      contextIdentity: true,
      canonicalFinishedEvent: true,
      durableBeforeEvict: true,
      exactHistoryRecovery: true,
    },
    transcriptPaging: {
      version: 1,
      maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
    },
    transcriptSearch: {
      version: 1,
      defaultScope: "compacted",
      citedEntries: true,
    },
    conversationHistory: {
      version: 2,
      immutablePaging: true,
      revisionedBoundaries: true,
      ambiguityReporting: true,
      topologyTransparentManagedContext: true,
      directCloneProvenance: true,
    },
    actorControlPlane: { version: 1, methodNamespace: "agents" },
    // FEATURE_298 T37 — trusted invocation preparation over the daemon face;
    // clients gate on this instead of RPC'ing methods an older Host lacks
    // (an unknown method's id-less invalid_frame would never settle).
    invocationPreparation: { version: 1 },
    sessionCancellation: { version: 1, durableFrontier: true },
    toolInvocation: { version: 1 },
    effectiveConfig: {
      version: 1,
      credentialValues: false,
      sourceMetadata: true,
    },
    sandboxRuntime: sandboxRuntimeCapability(),
    managedRunDurability: {
      version: 1,
      initialInputBeforeExecution: true,
      completedTurnBeforeEvent: true,
      deliveredInputBeforeEvent: true,
      persistenceFailure: "fail_closed",
    },
    actorSettlementConvergence: {
      version: 3,
      rootFence: "fail_closed",
      sameOwnerRepair: "automatic",
      unknownAfterTurnQueue: true,
      terminal: "failed",
    },
    liveOutputSegments: {
      version: 1,
      segmentIdentity: "provider_request",
      replacement: "explicit",
    },
    runtimeEventCoalescing: { version: 1 },
    sharedSessionSettings: {
      version: 2,
      permissionModes: ["plan", "accept-edits", "auto", "full-access"],
      legacyPermissionModeAliases: { "auto-in-project": "auto" },
      keys: [
        "provider",
        "model",
        "effort",
        "planModeEffort",
        "thinking",
        "reasoningMode",
        "permissionMode",
        "executionCwd",
        "agentMode",
        "workMode",
        "toolMode",
        "autoModeClassifierModel",
      ],
    },
    ...(options.externalAgents !== undefined
      ? { externalAgentAdmin: { version: 1 } }
      : {}),
  };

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

  // The view's history source is the canonical conversation (lineage-resolved,
  // so pre-compaction entries survive); the recent storage tail is only the
  // fallback when the conversation page cannot be served.
  const conversationHistoryFallbacks = new Set<string>();
  const locateConversationSources = async (sessionId: string, revision: string, sourceKeys: readonly string[]) => {
    const cached = await sessionManager.storage.readConversationPageCache(sessionId, {
      sourceKeys, limit: 80,
      maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES, maxInlineEntryBytes: 0, reservedBytes: 0,
      authorize: admission => sessionAdmission.assertCachedIdentity(sessionId, admission),
    });
    if (cached) {
      if (cached.revision !== revision) throw createRuntimeResyncError('Conversation changed during source lookup.');
      return cached;
    }
    // A legacy/read-only store may serve an immutable snapshot without a cache.
    // Keep that compatibility path readable; prepared caches never scan bodies.
    const pending = new Set(sourceKeys);
    const entries: RuntimeConversationHistorySliceEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await sessionService.conversationPage({ sessionId, limit: 80, ...(cursor ? { cursor } : {}) });
      if (!page || page.revision !== revision) throw createRuntimeResyncError('Conversation changed during source lookup.');
      for (const entry of page.entries) {
        const source = entry.entry ?? await assembleConversationHistoryEntry(
          input => sessionService.conversationEntryChunk(input), sessionId, revision, entry.index);
        if (!source) continue;
        const keys = [...(source.message.outputId ? [`output:${source.message.outputId}`] : []),
          ...[source.message.inputId, ...(source.message.inputIds ?? [])].flatMap(id => id ? [`input:${id}`] : []),
          ...(typeof source.message.content === 'string' ? [] : source.message.content.flatMap(block =>
            block.type === 'tool_use' ? [`tool-use:${block.id}`] : block.type === 'tool_result' ? [`tool-result:${block.tool_use_id}`] : []))];
        if (!keys.some(key => pending.has(key))) continue;
        for (const key of keys) pending.delete(key);
        entries.push(entry);
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (cursor && pending.size > 0);
    return { revision, entries: entries.sort((left, right) => left.index - right.index) };
  };
  type ViewConversation = {
    readonly messages: readonly KodaXMessage[];
    readonly boundaries: ReadonlyMap<KodaXMessage, { readonly entryId: string; readonly sourceRevision: string }>;
  };
  const readConversationHistory = async (
    sessionId: string,
    retainedSourceKeys: readonly string[],
  ): Promise<ViewConversation | null> => {
    const readOnce = (): Promise<ViewConversation | null> =>
      sessionService.conversationPage({ sessionId, limit: 80 }).then(async (page) => {
        if (!page) return null;
        const sources = retainedSourceKeys.length === 0 ? null : await locateConversationSources(sessionId, page.revision, retainedSourceKeys);
        // Positions come from this exact canonical revision, never physical lineage order.
        const entries = new Map(page.entries.map(entry => [entry.index, entry]));
        for (const entry of sources?.entries ?? []) if (!entries.has(entry.index)) entries.set(entry.index, entry);
        const messages: KodaXMessage[] = [];
        const boundaries = new Map<KodaXMessage, { entryId: string; sourceRevision: string }>();
        for (const entry of [...entries.values()].sort((left, right) => left.index - right.index)) {
          const source = entry.entry ?? await assembleConversationHistoryEntry(
            input => sessionService.conversationEntryChunk(input), sessionId, page.revision, entry.index);
          if (source) {
            messages.push(source.message);
            if (entry.boundaryId) boundaries.set(source.message, { entryId: entry.boundaryId, sourceRevision: page.sourceRevision });
            if (!entries.has(entry.index + 1) && source.message.role === 'assistant'
              && Array.isArray(source.message.content) && source.message.content.some(block => block.type === 'tool_use')) {
              const successor = await readFollowingMessage(input => sessionService.conversationEntryChunk(input),
                sessionId, page.revision, entry.index);
              if (successor?.role === 'user') messages.push(successor);
            }
          }
        }
        return messages.length > 0 ? { messages, boundaries } : null;
      });
    // One re-armed history reload per session so an idle view eventually
    // picks the conversation back up after a transient boundary miss;
    // repeated misses stay on the tail instead of looping refreshes.
    const armOneHistoryRetry = (): void => {
      if (conversationHistoryFallbacks.has(sessionId)) return;
      conversationHistoryFallbacks.add(sessionId);
      sessionViews.changed(sessionId, true);
    };
    try {
      let result: ViewConversation | null;
      try {
        // The page cache reads under a strict quiescent boundary; a session
        // lock released mid-read right after activity is a transient miss.
        result = await readOnce();
      } catch (error: unknown) {
        if (!isTransientConversationBoundaryError(error)) throw error;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50);
          timer.unref?.();
        });
        result = await readOnce();
      }
      if (result !== null) {
        conversationHistoryFallbacks.delete(sessionId);
        return result;
      }
      armOneHistoryRetry();
      return null;
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "session.view",
        level: "warn",
        message: `Conversation history was unavailable for the Session view: ${sessionId}`,
        detail: normalizeError(error),
      });
      armOneHistoryRetry();
      return null;
    }
  };
  const sessionViews = new SessionViewOwner(async (sessionId, includeHistory, previous, liveItems) => {
    const readingData = includeHistory ? sessionManager.storage.load(sessionId) : Promise.resolve(undefined);
    const [session, data, conversation] = await Promise.all([
      includeHistory || !previous ? sessionService.load(sessionId) : sessionRecoveries.attach(withLastRun(runs.values(), previous.session)),
      readingData,
      includeHistory && !sessionManager.storage.isDraft(sessionId) ? readingData.then(data => readConversationHistory(sessionId, [...new Set([
        ...(data?.uiHistory ?? []).flatMap(item => [
          ...(item.afterInputId ? [`input:${item.afterInputId}`] : []),
          ...(item.type === 'tool_group' ? item.tools.flatMap(tool => tool.assistantOutputId
            ? [`output:${tool.assistantOutputId}`] : [`tool-use:${tool.id}`, `tool-result:${tool.id}`])
            : item.inputId ? [`input:${item.inputId}`] : []),
        ]),
        ...liveItems.flatMap(item => [
          ...(item.afterInputId ? [`input:${item.afterInputId}`] : []),
          ...(item.inputId ? [`input:${item.inputId}`] : []),
          ...(item.tool ? item.tool.assistantOutputId ? [`output:${item.tool.assistantOutputId}`]
            : [`tool-use:${item.tool.callId}`, `tool-result:${item.tool.callId}`] : []),
        ]),
      ])])) : undefined,
    ]);
    const rawSettings = (settingsOwner.peek(sessionId) ?? await settingsOwner.read(sessionId)).value;
    const currentRuns = [...runs.values()].filter((run) => run.sessionId === sessionId).map(statusFromRecord);
    const latest = currentRuns.reduce<RuntimeRunStatus | undefined>((last, run) =>
      !last || run.startedAt > last.startedAt ? run : last, undefined);
    const config = readRuntimeConfig(configFile);
    const activeRun = [...runs.values()].find(run => run.sessionId === sessionId && !run.terminalEmitted);
    const effectiveSettings = resolveEffectiveRuntimeSessionSettings(config, rawSettings, true);
    const settings = { ...effectiveSettings,
      ...(activeRun ? { agentMode: 'ama' as const } : {}) };
    const contextBudget = resolveClientContextBudget(config, effectiveSettings, options.defaultProvider, options.defaultModel);
    const side = persistence.sideChats.get(sessionId);
    const receipts = side ? [side] : persistence.sideChats.visibleTo(sessionId);
    const sourceId = side?.parent ?? sessionId;
    const source = includeHistory && side?.letters.length ? await sessionManager.storage.load(sourceId) : data;
    const reportLineage = includeHistory && receipts.some(b => b.letters.length)
      ? await fullSideLineage(sessionManager, sourceId, source?.lineage) : undefined;
    persistence.sideChats.reconcile(receipts, reportLineage);
    const currentReceipts = receipts.flatMap(b => persistence.sideChats.get(b.id) ?? []);
    const sideReceipts = includeHistory ? persistence.sideChats.receipts(currentReceipts, reportLineage, !!side)
      : previous?.items.filter(item => item.id.startsWith('side-report:'));
    return { session, settings: toClientSessionSettings(settings), contextBudget, sideReceipts, items: restoreSessionViewItems(sessionId, data, conversation?.messages, liveItems, conversation?.boundaries),
      ...(data ? { committedOutputIds: [...committedSessionOutputIds(data, conversation?.messages ?? [])] } : {}),
      parentContextTokens: data ? estimateTokens(data.messages) : previous?.parentContextTokens,
      queue: runService.queuedInputs(sessionId),
      ...(runService.wakeSummary(sessionId) === undefined ? {} : { wake: runService.wakeSummary(sessionId) }),
      ...(runService.suggestion(sessionId) === undefined ? {} : { suggestion: runService.suggestion(sessionId) }),
      ...backgroundShellsView(runService.backgroundShells(sessionId).list()),
      interactions: await interactions.list({ sessionId }),
      runs: currentRuns.filter((run) => !isTerminalRunPhase(run.phase) || run.runId === latest?.runId)
        .map(({ runId, phase, provider, model, error, stop, contextRecovery }) => ({ runId, phase, provider, model, error,
          ...(isTerminalRunPhase(phase) || stop !== undefined ? {} : { waiting: contextWaiting(contextRecovery) }) })) };
  }, async (sessionId, runIds, items) => {
    // Mid-Run checkpoints append a delta; the checkpoint after the last Run
    // ends rewrites the file so Sessions at rest stay compact.
    const append = [...runs.values()].some(run => run.sessionId === sessionId && !run.terminalEmitted);
    const found = await sessionManager.storage.mutateUiHistory(sessionId, (history, data) => {
      const committed = committedSessionOutputIds(data);
      const currentIds = new Set(items.map(item => item.id));
      const older = history.filter((item) => !currentIds.has(item.id ?? '')
        && !runIds.some((runId) => item.id?.startsWith(`${runId}:`)));
      return [...older, ...persistSessionViewItems(items)].filter(item =>
        item.type === 'tool_group' || !item.outputId || !committed.has(item.outputId)).slice(-150);
    }, { append });
    if (!found) throw new Error(`Session ${sessionId} was removed before display history could be saved.`);
  }, async (sessionId, itemId) => {
    const prefix = `${sessionId}:output:`;
    const identity = itemId.startsWith(prefix) ? /^(.*):(assistant|thinking):\d+$/.exec(itemId.slice(prefix.length)) : null;
    // Native output IDs are output_<UUID>; provider call IDs remain opaque
    // and may themselves contain the tool delimiter.
    const toolIdentity = itemId.startsWith(prefix) ? /^([^:]+):tool:(.*):0$/.exec(itemId.slice(prefix.length)) : null;
    const toolId = toolIdentity ? toolIdentity[2] : itemId.startsWith('tool:') ? itemId.slice(5)
      : itemId.includes(':tool:') ? itemId.slice(itemId.indexOf(':tool:') + 6) : undefined;
    const inputPrefix = `${sessionId}:input:`;
    const inputId = itemId.startsWith(inputPrefix) ? itemId.slice(inputPrefix.length) : undefined;
    if (!identity && !toolId && inputId === undefined) return null;
    const boundary = await sessionService.conversationPage({ sessionId, limit: 1 });
    if (!boundary) return null;
    const sources = await locateConversationSources(sessionId, boundary.revision, identity
      ? [`output:${identity[1]}`] : inputId !== undefined ? [`input:${inputId}`]
        : toolIdentity ? [`output:${toolIdentity[1]}`] : [`tool-use:${toolId}`, `tool-result:${toolId}`]);
    const messages: KodaXMessage[] = [];
    for (const entry of sources.entries) {
      const source = entry.entry ?? await assembleConversationHistoryEntry(
        input => sessionService.conversationEntryChunk(input), sessionId, sources.revision, entry.index);
      if (source) {
        messages.push(source.message);
        if (toolIdentity && source.message.outputId === toolIdentity[1]) {
          const successor = await readFollowingMessage(input => sessionService.conversationEntryChunk(input),
            sessionId, sources.revision, entry.index);
          if (successor?.role === 'user') messages.push(successor);
        }
      }
    }
    const restored = restoreSessionContentItems(sessionId, { title: '', gitRoot: '', messages }, messages)
      .find(item => identity || toolIdentity || inputId !== undefined ? item.id === itemId : item.tool?.callId === toolId);
    return restored ? { ...restored, id: itemId } : null;
  });
  const sessionListListeners = new Set<() => void>();
  const sessionListChanged = (): void => {
    for (const listener of [...sessionListListeners]) listener();
  };
  // Lazy: no engine process starts until a Run opens a repository.
  const repoIntelEngine = createRepoIntelEngineHost({ configHome, env: process.env,
    onLog: (level, message) => emitKodaXDiagnostic({ source: "repo-intel", level, message }) });
  const bus = createRuntimeEventBus((sessionId, type, payload, scope) => {
    if (type === 'session.created') executionFacts.created(sessionId);
    if (repoIntelEngine && (type === 'run.started' || type === 'tool.finished')) {
      const record = runs.get(scope.runId);
      const root = record?.admittedSessionContext?.gitRoot ?? record?.start?.options.context?.executionCwd;
      if (root) relayRunEventToRepoIntel(repoIntelEngine, type, payload, root);
    }
    if (SESSION_LIST_EVENTS.has(type)) sessionListChanged();
    if (type === 'session.rewound' || type === 'session.active_entry.updated') {
      sessionViews.resetHistory(sessionId);
    }
    // The second argument is the history-reload flag, not a refresh gate:
    // every listed event refreshes the view; only settings updates skip the
    // history reload because they cannot change display items.
    sessionViews.changed(sessionId, (type.startsWith('session.') && type !== 'session.settings.updated')
      || type === 'run.started' || type === 'turn.started' || type === 'run.input.delivered' || isTerminalRuntimeEvent(type));
    if (isTerminalRuntimeEvent(type)) {
      // run.failed carries the terminal Run status; its safe failure joins the conversation.
      const failure = type === 'run.failed' ? (payload as Partial<RuntimeRunStatus>).failureDetail?.safeMessage : undefined;
      sessionViews.settleRun(sessionId, scope.runId, failure);
      sessionViews.checkpoint(sessionId);
    }
  });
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
  const workflows = createRuntimeWorkflowService({
    configHome,
    async startRun(input, workflow, admitted) {
      const sessionId = input.sessionId ?? (await sessionService.create({ projectPath: input.projectRoot, temporary: true })).id;
      const { providerCredential, providerCredentialProvider, providerCredentialAccess, origin, trustedRunId } = input as RuntimeTrustedWorkflowStartInput;
      const productInput = (input as RuntimeTrustedWorkflowStartInput).productInput
        ?? (input.inputId === undefined ? undefined : { sessionId, inputId: input.inputId, text: workflowStartText(input.source) });
      // An input the Session accepted before is answered with its Run, so this start began nothing.
      const repeated = productInput !== undefined && await runService.getInput(sessionId, productInput.inputId) !== null;
      const trusted: RuntimeTrustedStartRunInput = {
        ...(providerCredential !== undefined ? { providerCredential } : {}),
        ...(providerCredentialProvider !== undefined ? { providerCredentialProvider } : {}),
        ...(providerCredentialAccess !== undefined ? { providerCredentialAccess } : {}),
        ...(origin !== undefined ? { origin } : {}),
        ...(trustedRunId !== undefined ? { trustedRunId } : {}),
        sessionId,
        productSession: input.settingsDefaults === 'product',
        input: { type: 'text', text: productInput?.text ?? workflowStartText(input.source) },
        ...(productInput !== undefined ? { productInput } : {}),
        mode: 'managed_task',
        workflow,
        options: {
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          context: { gitRoot: input.projectRoot },
        },
      };
      try {
        const run = await (admitted ? runService.startAdmitted(trusted) : runService.start(trusted));
        return repeated ? { ...run, repeated } : run;
      } catch (error) {
        if (input.sessionId === undefined) {
          try { await sessionService.delete(sessionId); }
          catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workflow startup and temporary Session cleanup failed.'); }
        }
        throw error;
      }
    },
    async stopRun(runId) {
      if (!runs.has(runId)) return false;
      return (await runService.abort(runId)).accepted;
    },
  });
  const runs = new Map<string, RuntimeRunRecord>();
  const actorHealthBySession = new Map<string, AgentControllerHealth>();
  const sessionRecoveries = createSessionRecoveryTracker((sessionId) => {
    sessionViews.changed(sessionId);
    sessionListChanged();
  });
  const actorHealthWaiters = new Map<
    string,
    Set<(health: AgentControllerHealth) => void>
  >();
  const actorHealthChangeWaiters = new Map<
    string,
    Set<(health: AgentControllerHealth) => void>
  >();
  const waitForActorHealthResolution = (
    sessionId: string,
    observed: AgentControllerHealth,
  ): Promise<AgentControllerHealth> => {
    const current = actorHealthBySession.get(sessionId) ?? observed;
    if (current.state !== "recovering") return Promise.resolve(current);
    return new Promise<AgentControllerHealth>((resolve) => {
      const waiters = actorHealthWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      actorHealthWaiters.set(sessionId, waiters);
    });
  };
  const waitForActorHealthChange = (
    sessionId: string,
  ): {
    readonly promise: Promise<AgentControllerHealth>;
    close(): void;
  } => {
    let resolveChange: ((health: AgentControllerHealth) => void) | undefined;
    const promise = new Promise<AgentControllerHealth>((resolve) => {
      resolveChange = resolve;
    });
    const waiters = actorHealthChangeWaiters.get(sessionId) ?? new Set();
    waiters.add(resolveChange!);
    actorHealthChangeWaiters.set(sessionId, waiters);
    return {
      promise,
      close() {
        if (resolveChange === undefined) return;
        waiters.delete(resolveChange);
        if (waiters.size === 0) actorHealthChangeWaiters.delete(sessionId);
        resolveChange = undefined;
      },
    };
  };
  let fenceRunAfterActorSettlementUnknown: (
    record: RuntimeRunRecord,
    health: AgentControllerHealth,
  ) => void = () => undefined;
  const onActorHealthChanged = (
    sessionId: string,
    health: AgentControllerHealth,
  ): void => {
    actorHealthBySession.set(sessionId, health);
    sessionRecoveries.observe(sessionId, health);
    const changeWaiters = actorHealthChangeWaiters.get(sessionId);
    actorHealthChangeWaiters.delete(sessionId);
    for (const resolve of changeWaiters ?? []) resolve(health);
    for (const run of runs.values()) {
      if (
        run.sessionId !== sessionId
        || !run.ownedByRuntime
        || isTerminalRunPhase(run.phase)
      ) {
        continue;
      }
      try {
        if (health.state === "unknown") {
          fenceRunAfterActorSettlementUnknown(run, health);
        }
        if (run.stop?.state === "unknown") {
          delete run.actorHealthBaseState;
          if (health.state === "unknown") {
            run.lifecycleError = {
              code: health.code ?? "actor_settlement_not_persisted",
              message:
                health.message
                ?? "Actor executor settlement persistence is not confirmed.",
              retryable: false,
            };
            run.stageChangedAt = new Date().toISOString();
            const status = statusFromRecord(run);
            const authoritative = saveRunStatusSafely(
              bus,
              persistence,
              run,
              status,
            );
            if (authoritative === status) {
              bus.emit("run.updated", status, {
                sessionId: run.sessionId,
                runId: run.runId,
                ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
              });
            } else if (authoritative !== undefined) {
              applyAuthoritativeRunStatus(run, authoritative);
            }
          }
          continue;
        }
        if (health.state === "healthy") {
          if (run.actorDurabilityFailure !== undefined) {
            delete run.actorHealthBaseState;
            continue;
          }
          const prior = run.actorHealthBaseState;
          if (prior === undefined) continue;
          run.phase = prior.phase;
          run.stage = prior.stage;
          run.error = prior.error;
          run.lifecycleError = prior.lifecycleError;
          delete run.actorHealthBaseState;
        } else {
          if (run.actorHealthBaseState === undefined) {
            run.actorHealthBaseState = {
              phase: run.phase,
              stage: run.stage,
              error: run.error,
              lifecycleError: run.lifecycleError,
            };
          }
          if (run.phase !== "queued") {
            run.phase = health.state;
          }
          run.stage = health.state;
          run.error = health.message;
          run.lifecycleError = {
            code: health.code ?? "actor_settlement_retrying",
            message:
              health.message
              ?? "Actor executor settlement persistence is not confirmed.",
            retryable: health.state === "recovering",
          };
        }
        run.stageChangedAt = new Date().toISOString();
        const status = statusFromRecord(run);
        const authoritative = saveRunStatusSafely(
          bus,
          persistence,
          run,
          status,
        );
        if (authoritative === status) {
          bus.emit("run.updated", status, {
            sessionId: run.sessionId,
            runId: run.runId,
            ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
          });
        } else if (authoritative !== undefined) {
          applyAuthoritativeRunStatus(run, authoritative);
        }
      } catch (error: unknown) {
        if (!run.independentActorRef) throw error;
        emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
          message: `Independent Actor Run health publication failed: ${run.runId}.`, detail: normalizeError(error) });
      } finally {
        if (health.state === 'unknown' && run.independentActorRef) runService.settleIndependentActor(run);
      }
    }
    if (health.state !== "recovering") {
      const waiters = actorHealthWaiters.get(sessionId);
      actorHealthWaiters.delete(sessionId);
      for (const resolve of waiters ?? []) resolve(health);
    }
  };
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
  const recoveredSessionOrders = new Map<string, number>();
  const persistedStatuses = [
    ...recentRunStatuses(persistence.loadRunStatuses()),
  ].sort((left, right) =>
    compareRunStatusRecency(left.status, right.status)
  );
  const statusesToRecover: Array<{
    readonly persisted: PersistedRuntimeRunStatus;
    readonly normalizedStatus: RuntimeRunStatus;
  }> = [];
  for (const persisted of persistedStatuses) {
    const status = persisted.status;
    const sessionOrder =
      status.sessionOrder ??
      (recoveredSessionOrders.get(status.sessionId) ?? 0) + 1;
    recoveredSessionOrders.set(
      status.sessionId,
      Math.max(recoveredSessionOrders.get(status.sessionId) ?? 0, sessionOrder),
    );
    const normalizedStatus: RuntimeRunStatus = {
      ...status,
      acceptedAt: status.acceptedAt ?? status.startedAt,
      sessionOrder,
    };
    if (
      isTerminalRunPhase(status.phase)
      && !hasPersistedBlockingShellCleanups(persisted)
      && !status.interruptInputs?.some((input) => input.state === "queued")
    ) {
      // Deferred child identities remain reclaimable across Host restarts;
      // cleanup cannot revise an already authoritative terminal.
      if (Array.isArray(persisted.shellCleanups) && persisted.shellCleanups.length > 0) {
        try { await recoverPersistedShellCleanups(normalizedStatus, persistence); }
        catch (error: unknown) {
          emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "warn",
            message: `Deferred Shell cleanup remains unavailable for Run ${status.runId}.`, detail: error });
        }
      }
      runs.set(
        status.runId,
        recordFromPersistedStatus(
          normalizedStatus,
          false,
          persisted.owner,
          persisted.actor,
        ),
      );
      continue;
    }
    statusesToRecover.push({ persisted, normalizedStatus });
  }
  const ownersToInspect = statusesToRecover.flatMap(({ persisted }) => (
    !isTerminalRunPhase(persisted.status.phase) && persisted.owner !== undefined
      ? [persisted.owner]
      : []
  ));
  const ownerStates = await inspectRuntimeActorOwners(ownersToInspect);
  let ownerStateIndex = 0;
  for (const { persisted, normalizedStatus } of statusesToRecover) {
    const status = persisted.status;
    const ownerState = isTerminalRunPhase(status.phase)
      ? "dead"
      : persisted.owner === undefined
        ? "unknown"
        : ownerStates[ownerStateIndex++] ?? "unknown";
    if (!isTerminalRunPhase(status.phase) && ownerState === 'dead') {
      const reconciled = await reconcileIndependentActorRun(persisted, sessionManager, persistence, bus);
      if (reconciled) {
        runs.set(status.runId, recordFromPersistedStatus(reconciled.status, false, reconciled.owner, reconciled.actor));
        continue;
      }
    }
    // A Run waits at its checkpoint for run.recover. An independent Actor's Run has nothing to resume it, so it ends here.
    if (!isTerminalRunPhase(status.phase) && (ownerState !== "dead"
      || (status.phase === 'recovering' && status.contextRecovery?.checkpoint !== undefined && status.stop === undefined
        && persisted.actor === undefined))) {
      runs.set(
        status.runId,
        recordFromPersistedStatus(
          normalizedStatus,
          false,
          persisted.owner,
          persisted.actor,
        ),
      );
      continue;
    }
    const recovered = await interruptPersistedNonTerminalRun(
      normalizedStatus,
      bus,
      persistence,
    );
    runs.set(
      recovered.runId,
      recordFromPersistedStatus(recovered, false, persisted.owner, persisted.actor),
    );
  }
  let closed = false;
  // Set when the Host quiesces this Runtime ahead of close(): clients are still
  // connected, so a refused request names the shutdown instead of a dead Runtime.
  let hostClosing = false;
  let closeAttempt: Promise<void> | undefined;
  let shutdownStarted = false;
  let actorRegistryClosed = false;
  let agentPlaneClosed = agentPlane === undefined;
  let ownerLivenessClosed = false;
  let hostResourcesClosed = false;
  let busClosed = false;
  const pendingManagedTaskMaintenance = new Set<Promise<void>>();
  const noteWorkAbort = new AbortController();
  const pendingMemoryWork = new Set<Promise<void>>();
  const clientMemoryWork = new Map<string, Set<{ readonly controller: AbortController; readonly settled: Promise<void> }>>();
  const runMemoryWork = (work: Parameters<NonNullable<KodaXEvents['runMemoryWork']>>[0], principalId?: string): Promise<void> => {
    if (closed) return Promise.resolve();
    const controller = new AbortController();
    const signal = AbortSignal.any([noteWorkAbort.signal, controller.signal]);
    const pending = Promise.resolve().then(() => work(signal));
    const entry = { controller, settled: pending };
    const own = principalId === undefined ? undefined : clientMemoryWork.get(principalId) ?? new Set<typeof entry>();
    if (own && principalId !== undefined) { own.add(entry); clientMemoryWork.set(principalId, own); }
    pendingMemoryWork.add(pending);
    void pending.then(
      () => { pendingMemoryWork.delete(pending); own?.delete(entry); },
      (error: unknown) => {
        pendingMemoryWork.delete(pending);
        own?.delete(entry);
        emitKodaXDiagnostic({ source: "runtime.note-memory", level: "error",
          message: "Owned memory work failed.", detail: normalizeError(error) });
      },
    );
    return pending;
  };
  const scheduleManagedTaskMaintenance = (maintenance: () => Promise<void>): void => {
    if (closed) return;
    // Register before the microtask can run, independently of Run settlement.
    const pending = Promise.resolve().then(maintenance);
    pendingManagedTaskMaintenance.add(pending);
    void pending.then(
      () => { pendingManagedTaskMaintenance.delete(pending); },
      (error: unknown) => {
        pendingManagedTaskMaintenance.delete(pending);
        emitKodaXDiagnostic({ source: "runtime.maintenance", level: "error",
          message: "Managed task maintenance failed.", detail: normalizeError(error) });
      },
    );
  };
  scheduleManagedTaskMaintenance(async () => {
    const cleanup = await recoverWorkflowRunCleanups(configHome);
    for (const message of cleanup.warnings) emitKodaXDiagnostic({ source: 'workflow.cleanup', level: 'warn', message });
  });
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
  // FEATURE_298 T12: per-Session MCP resources persist Host-side so a restart
  // rebuilds them. A deleted Session drops its record; an archived Session
  // keeps it for the unarchive rebuild while its live resources are released.
  const sessionMcpDir = path.join(persistence.runtimeDir, "session-mcp");
  const sessionMcpFile = (sessionId: string): string =>
    path.join(sessionMcpDir, `${encodeURIComponent(sessionId)}.json`);
  const removeSessionMcpServers = (sessionId: string): void => {
    fs.rmSync(sessionMcpFile(sessionId), { force: true });
  };
  const persistSessionMcpServers = (
    sessionId: string,
    workspaceRoot: string,
    servers: Readonly<Record<string, McpServerConfig>>,
  ): void => {
    fs.mkdirSync(sessionMcpDir, { recursive: true });
    if (fs.existsSync(sessionMcpFile(sessionId))) {
      throw Object.assign(new Error(`Session MCP configuration already exists: ${sessionId}`), { code: 'conflict' });
    }
    writeRuntimeTextAtomic(sessionMcpFile(sessionId), JSON.stringify(
      { version: 1, workspaceRoot, servers },
      null,
      2,
    ));
  };
  const readSessionMcpRecord = (
    sessionId: string,
  ): { readonly workspaceRoot: string; readonly servers: Readonly<Record<string, McpServerConfig>> } | undefined => {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(sessionMcpFile(sessionId), "utf-8"),
      );
      if (
        !isRecord(parsed)
        || parsed.version !== 1
        || typeof parsed.workspaceRoot !== "string"
        || !isRecord(parsed.servers)
      ) {
        return undefined;
      }
      return {
        workspaceRoot: parsed.workspaceRoot,
        servers: parsed.servers as Readonly<Record<string, McpServerConfig>>,
      };
    } catch (error: unknown) {
      if (runtimeErrorCode(error) === "ENOENT") return undefined;
      if (error instanceof SyntaxError) return undefined;
      emitKodaXDiagnostic({
        source: "runtime.mcp",
        level: "warn",
        message: `Per-Session MCP record could not be read for ${sessionId}.`,
        detail: normalizeError(error),
      });
      return undefined;
    }
  };
  const rebuildSessionMcpResources = async (sessionId: string): Promise<void> => {
    const record = readSessionMcpRecord(sessionId);
    if (record === undefined) return;
    try {
      await integrations.createSession(
        sessionId,
        record.workspaceRoot,
        record.servers,
      );
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.mcp",
        level: "warn",
        message: `Per-Session MCP resources could not be rebuilt for ${sessionId}.`,
        detail: normalizeError(error),
      });
    }
  };
  const sessionMcpStore = {
    persist: persistSessionMcpServers,
    remove: removeSessionMcpServers,
    rebuild: rebuildSessionMcpResources,
  };
  // FEATURE_298 T12: shared MCP servers elicit through the process-wide live
  // surface; the MCP call-context binds each elicitation to the Session whose
  // Run triggered it, so the request surfaces as that Session's interaction
  // instead of an anonymous global prompt.
  const mcpCallScope = (): {
    readonly sessionId: string;
    readonly events: KodaXEvents;
  } | undefined =>
    getActiveMcpCallContext() as
      | { readonly sessionId: string; readonly events: KodaXEvents }
      | undefined;
  // The elicitation caller races a deadline and aborts its prompt-context
  // signal when it fires; resolving the dismissed value on abort lets the
  // MCP reply settle promptly. The tracked interaction still resolves through
  // its own phase timeout — the registry offers no external dismissal handle.
  const raceElicitAbort = async <T>(
    pending: Promise<T>,
    context: UserInteractionPromptContext | undefined,
    dismissed: T,
  ): Promise<T> => {
    const signal = context?.signal;
    if (signal === undefined) return pending;
    if (signal.aborted) {
      void pending.catch(() => {});
      return dismissed;
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => resolve(dismissed);
      signal.addEventListener("abort", onAbort, { once: true });
      void pending.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          // The MCP boundary converts the first UI failure to protocol cancel.
          reject(error);
        },
      );
    });
  };
  const sharedElicitSurface: UserInteraction = {
    // Un-attributable calls (no Session scope, or the Host wires no event
    // hook) answer with the "cancel"/undefined sentinel so the server sees a
    // three-state elicitation result instead of a hang or a global prompt.
    askUser: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUser) return "cancel";
      return raceElicitAbort(
        scope.events.askUser(options, { sessionId: scope.sessionId }),
        context,
        "cancel",
      );
    },
    askUserMulti: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUserMulti) return undefined;
      return raceElicitAbort(
        scope.events.askUserMulti(options, { sessionId: scope.sessionId }),
        context,
        undefined,
      );
    },
    askUserInput: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUserInput) return undefined;
      return raceElicitAbort(
        scope.events.askUserInput(options, { sessionId: scope.sessionId }),
        context,
        undefined,
      );
    },
  };
  setActiveUserInteraction(sharedElicitSurface);
  if (fs.existsSync(sessionMcpDir)) {
    reportStartupProgress({ stage: 'initializing', phase: 'sessions' });
    const summaries = await sessionManager.listSessions({ includeArchived: true });
    const knownSessions = new Set(summaries.map((summary) => summary.id));
    const archivedSessions = new Set(
      summaries
        .filter((summary) => summary.archived === true)
        .map((summary) => summary.id),
    );
    const removeJunk = (entry: string): void => {
      fs.rmSync(path.join(sessionMcpDir, entry), { force: true, recursive: true });
    };
    const decodeSessionId = (entry: string): string | undefined => {
      if (!entry.endsWith(".json")) return undefined;
      try {
        return decodeURIComponent(entry.slice(0, -".json".length));
      } catch {
        return undefined;
      }
    };
    const sessionIdsToRebuild: string[] = [];
    for (const entry of fs.readdirSync(sessionMcpDir)) {
      const sessionId = decodeSessionId(entry);
      if (
        sessionId === undefined
        || !knownSessions.has(sessionId)
        || readSessionMcpRecord(sessionId) === undefined
      ) {
        removeJunk(entry);
        continue;
      }
      if (archivedSessions.has(sessionId)) continue;
      sessionIdsToRebuild.push(sessionId);
    }
    if (sessionIdsToRebuild.length > 0) {
      await Promise.all(
        sessionIdsToRebuild.map((sessionId) => rebuildSessionMcpResources(sessionId)),
      );
    }
  }
  // FEATURE_298 T31 — shared manual-compaction occupancy: the Session
  // service registers it around the ungated model call; run admission and
  // Session mutations consult it so no writer interleaves with the
  // compaction's whole-lineage commit.
  const activeCompactions = new Set<string>();
  const compactionControls = new Map<string, RuntimeCompactionControl>();
  const reviewPreparation = createRuntimeReviewPreparationService(async (input) => {
      ensureOpen();
      const session = await sessionAdmission.loadExecutable(input.sessionId);
      const workspace = resolveSessionPreparationRoot(session, (await settingsOwner.read(input.sessionId)).value);
      if (!sameHostPath(fs.realpathSync.native(input.projectRoot), fs.realpathSync.native(workspace))) {
        throw Object.assign(new Error('Review project must match the Session workspace.'), { code: 'session_not_admitted' });
      }
      if (activeCompactions.has(input.sessionId)) {
        throw Object.assign(new Error('Session compaction is in progress.'), { code: 'conflict' });
      }
    });
  // Skill preparation uses the admitted Session and the existing shell policy.
  const preparationController = new AbortController();
  const preparations = new Set<Promise<unknown>>();
  const invocationService = createRuntimeInvocationService({
    configHome,
    listCommands: listRuntimeCommands,
    resolveSkillContext: async (input, preparationOptions) => {
      ensureOpen();
      if (input.sessionId === undefined) return { workingDirectory: input.projectRoot, disableDynamicContext: true };
      const session = await sessionAdmission.loadExecutable(input.sessionId);
      const sessionPolicy = parseSessionPolicy(session.runtimeInfo?.policy);
      if (sessionPolicy?.skills !== undefined && !sessionPolicy.skills.includes(input.name)) {
        throw Object.assign(
          new Error(`Skill "${input.name}" is not allowed by the current Session policy.`),
          { code: 'permission_denied' as const },
        );
      }
      const settings = (await settingsOwner.read(input.sessionId)).value;
      const workspace = resolveSessionPreparationRoot(session, settings);
      if (!sameHostPath(fs.realpathSync.native(workspace), fs.realpathSync.native(input.projectRoot))) {
        throw Object.assign(new Error('Skill project must match the Session workspace.'), { code: 'session_not_admitted' });
      }
      const cwd = settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? workspace;
      if (sessionPolicy?.skillExecution?.dynamicContext === false) {
        return { workingDirectory: cwd, projectRoot: workspace, sessionId: input.sessionId, disableDynamicContext: true };
      }
      const { readOnlyRoots: skillReadOnlyRoots } = usableSessionRoots(settings, workspace);
      const shellSandbox = createAsrtShellSandbox({
        workspaceRoot: workspace,
        readOnlyRoots: skillReadOnlyRoots,
        shouldSandbox: () => true,
      });
      return {
        workingDirectory: cwd, projectRoot: workspace, sessionId: input.sessionId,
        executeDynamicContext: async (command) => {
          preparationOptions?.signal?.throwIfAborted();
          ensureOpen();
          await sessionAdmission.loadExecutable(input.sessionId!);
          const liveSettings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(configHome, 'config.json')),
            (await settingsOwner.read(input.sessionId!)).value);
          const mode = hostInfrastructure.normalizePermissionMode(liveSettings.permissionMode);
          if (mode === 'plan') throw new Error('Dynamic context disabled by host. Skill `!`cmd`` blocks are not allowed in Plan mode.');
          if (!hostInfrastructure.isBashReadCommand(command)) throw new Error('Dynamic context permits only read-only commands.');
          const output = await toolBash({ command, timeout: 10 }, {
            configHome,
            backups: new Map(), executionCwd: cwd, gitRoot: workspace,
            abortSignal: preparationOptions?.signal,
            toolCallId: `skill-context-${randomUUID()}`,
            shellExecution: liveSettings.shellExecution,
            shellSandbox,
            resolveShellPermissionMode: () => mode,
            ...(mode === 'full-access' ? { authorizeShellHostExecution: async () => true as const } : {}),
          });
          const marker = /\nExit: (\d+)\n/.exec(output);
          if (marker === null || marker[1] !== '0') throw new Error(output);
          return output.slice(marker.index + marker[0].length).trimEnd();
        },
      };
    },
    reviewPreparation: {
      ...reviewPreparation,
      prepareReview: (input) => sessionOperations.run(input.sessionId, () => reviewPreparation.prepareReview(input)),
    },
  });
  const invocations: RuntimeInvocationService = {
    ...invocationService,
    prepareSkill(input, requestOptions) {
      ensureOpen();
      const signal = requestOptions?.signal
        ? AbortSignal.any([preparationController.signal, requestOptions.signal])
        : preparationController.signal;
      const pending = invocationService.prepareSkill(input, { signal });
      preparations.add(pending);
      void pending.then(() => preparations.delete(pending), () => preparations.delete(pending));
      return pending;
    },
  };
  const runService = await createRuntimeRunService({
    invocations,
    repoIntelEngine,
    activeCompactions,
    extensionRuntime: (sessionId) => integrations.forSession(sessionId),
    executionFacts,
    deleteTemporarySession: (sessionId) => sessionService.deleteTemporary(sessionId),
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
    setActorSettlementFenceHandler(handler) {
      fenceRunAfterActorSettlementUnknown = handler;
    },
    waitForActorHealthResolution,
    waitForActorHealthChange,
    sessionRecoveries,
    settingsOwner,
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

  const productCommands = createRuntimeProductCommandService({
    extensionRuntime: integrations.global,
    prepareCommand: invocations.prepareCommand,
    reviewPreparation,
    startReviewWorkflow: async (input, projectRoot, workflow) => {
      const started = await workflows.startAdmitted({ sessionId: input.sessionId, projectRoot,
        source: { kind: 'name', name: workflow.builtinName }, args: workflow.builtinArgs,
        metadata: { source: 'review' },
        productInput: { sessionId: input.sessionId, inputId: input.inputId,
          text: `/review${input.args?.length ? ` ${input.args.join(' ')}` : ''}` },
      } as RuntimeTrustedWorkflowStartInput);
      return started.kind === 'started' ? { kind: 'started', runId: started.runId }
        : { kind: 'completed', success: false, message: started.reason };
    },
    startInvocation: (input, invocation) => runService.startPreparedInvocation(input, invocation),
    startToolInvocation: (input, toolInvocation) => runService.startAdmitted({
      sessionId: input.sessionId, inputId: input.inputId,
      prompt: `/${input.name}${input.args?.length ? ` ${input.args.join(' ')}` : ''}`,
      commandInput: input, options: { toolInvocation }, permissionBroker: 'runtime',
    }),
    startedRun: async (sessionId, inputId) => (await runService.getInput(sessionId, inputId))?.runId,
    acceptedRun: (input) => runService.acceptedRun(input),
    withSession: async (sessionId, read) => {
      ensureOpen();
      const session = await sessionAdmission.loadRequired(sessionId);
      const settings = (await settingsOwner.read(sessionId)).value;
      const projectRoot = resolveSessionPreparationRoot(session, settings);
      return read({ projectRoot, workingDirectory: settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? projectRoot });
    },
    withIdleSession: (sessionId, execute) => sessionOperations.run(sessionId, async () => {
      ensureOpen();
      const session = await sessionAdmission.loadExecutable(sessionId);
      assertSessionMutationAllowed(sessionId, (id) => runtimeSessionActiveRunOwner(id, runs, persistence));
      if (activeCompactions.has(sessionId)) throw createRuntimeConflictError('Session is compacting.', 0);
      const settings = (await settingsOwner.read(sessionId)).value;
      const projectRoot = resolveSessionPreparationRoot(session, settings);
      return execute({ projectRoot, workingDirectory: settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? projectRoot });
    }),
  });

  // The first step of close(): stop or suspend every Run and reject what waits
  // on a user. A Host-close quiesce runs it early, so both callers share one
  // in-flight attempt, and a failed attempt is retried by the next caller.
  let shutdownStart: Promise<void> | undefined;
  const beginShutdown = (): Promise<void> => {
    if (shutdownStarted) return Promise.resolve();
    shutdownStart ??= (async (): Promise<void> => {
      for (const control of compactionControls.values()) control.controller.abort(new Error('Runtime closed'));
      preparationController.abort(new DOMException('runtime closed', 'AbortError'));
      await runService.closeAll("runtime closed");
      permissions.rejectAll("runtime closed");
      permissions.releaseAllSessionGrants();
      userInputs.rejectAll("runtime closed");
      shutdownStarted = true;
    })().finally(() => { shutdownStart = undefined; });
    return shutdownStart;
  };

  // A suspended Run is deliberately held for recovery; the others are at rest
  // once their terminal event is out or their settlement is known to be unconfirmed.
  const runAtRest = (run: RuntimeRunRecord): boolean =>
    run.generationSuspended === true || run.terminalEmitted || run.settlementFinished === true;
  const HOST_CLOSE_SETTLE_POLL_MS = 20;
  let hostCloseQuiesce: Promise<HostCloseQuiesce> | undefined;
  // close() without the teardown: admission stops now and Runs are stopped or
  // suspended the same way, while the bus, Session views and persistence stay
  // open so each Run's outcome still reaches its observers.
  const quiesceForHostClose = (deadlineMs: number): Promise<HostCloseQuiesce> => hostCloseQuiesce ??= (async () => {
    closed = true;
    hostClosing = true;
    const deadline = Date.now() + deadlineMs;
    const touched = [...runs.values()].filter(run => run.ownedByRuntime && !runAtRest(run));
    const shutdown: { done: boolean; failure?: { readonly error: unknown } } = { done: false };
    void beginShutdown().then(() => { shutdown.done = true; }, (error: unknown) => { shutdown.failure = { error }; });
    while (!shutdown.failure && !(shutdown.done && touched.every(runAtRest)) && Date.now() < deadline) {
      await new Promise<void>(resolve => { setTimeout(resolve, HOST_CLOSE_SETTLE_POLL_MS); });
    }
    if (shutdown.failure) throw shutdown.failure.error;
    // Terminal events are coalesced; push them to observers before the Host hangs up.
    for (const sessionId of new Set(touched.map(run => run.sessionId))) bus.currentSessionSeq(sessionId);
    return { unsettledRunIds: touched.filter(run => !runAtRest(run)).map(run => run.runId) };
  })();

  const closeRuntime = (): Promise<void> => {
    if (closeAttempt) return closeAttempt;
    closed = true;
    // The Host has hung up by now, so a late caller is told the Runtime is closed.
    hostClosing = false;
    noteWorkAbort.abort(new Error("runtime closed"));
    const attempt = (async (): Promise<void> => {
      await beginShutdown();
      await runService.retryShellCleanups();
      await Promise.all([...compactionControls.values()].map(control => control.settled));
      beginCloseTranscriptSnapshots?.();
      await sessionOperations.close();
      await Promise.allSettled([...preparations, ...[...runs.values()].flatMap(run => run.preparation ? [run.preparation] : [])]);
      await closeTranscriptSnapshots?.();
      beginCloseTranscriptSnapshots = undefined;
      closeTranscriptSnapshots = undefined;
      await Promise.all([...pendingManagedTaskMaintenance]);
      if (!await settleClientWork([...pendingMemoryWork])) {
        emitKodaXDiagnostic({ source: "runtime.note-memory", level: "warn",
          message: "Owned note work did not settle before the shutdown deadline." });
      }
      // A fenced Actor keeps its owner for restart recovery and fails every
      // close() the same way. The rest of the Runtime still closes, so a Host
      // can exit and let restart recovery reclaim the tree.
      let actorRegistryError: { readonly error: unknown } | undefined;
      if (!actorRegistryClosed) {
        try {
          await actorRegistry.close("runtime closed");
          actorRegistryClosed = true;
        } catch (error: unknown) {
          actorRegistryError = { error };
        }
      }
      const suspended = [...runs.values()].filter(run => run.generationSuspended);
      for (const run of suspended) {
        run.abortController?.abort(new DOMException('Host suspended at a generation checkpoint.', 'AbortError'));
      }
      await Promise.allSettled(suspended.map(run => run.result));
      if (!agentPlaneClosed) {
        await agentPlane!.close();
        agentPlaneClosed = true;
      }
      if (!hostResourcesClosed) {
        agentStore?.close();
        await repoIntelEngine?.close();
        await integrations.close();
        releaseRuntimeAgentHome?.();
        if (getActiveUserInteraction() === sharedElicitSurface) {
          setActiveUserInteraction(undefined);
        }
        hostResourcesClosed = true;
      }
      // Keep the liveness endpoint reachable until every executor has stopped
      // and the Actor owner has been durably released. A failed close can then
      // be retried without allowing another Runtime to take over prematurely.
      if (!ownerLivenessClosed && actorRegistryError === undefined) {
        await ownerLiveness.close();
        ownerLivenessClosed = true;
      }
      const failures: unknown[] = actorRegistryError === undefined ? [] : [actorRegistryError.error];
      if (!busClosed) {
        sessionRecoveries.close();
        const results = await Promise.allSettled([sessionViews.close()]);
        results.push(...await Promise.allSettled([
          Promise.resolve().then(() => bus.close()),
          // The run-status index rebuild used to ride on the event journal's
          // close hook; it is canonical Run durability and stays on close.
          Promise.resolve().then(() => persistence.close()),
        ]));
        busClosed = results.slice(1).every(result => result.status === 'fulfilled');
        failures.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []));
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Runtime cleanup failed.');
    })();
    closeAttempt = attempt;
    void attempt.then(
      () => {
        if (closeAttempt === attempt) closeAttempt = undefined;
      },
      () => {
        if (closeAttempt === attempt) closeAttempt = undefined;
      },
    );
    return attempt;
  };

  initializedClose = closeRuntime;
  const inspectProject = async (sessionId: string, prewarm: boolean) => {
    ensureOpen();
    const session = await sessionAdmission.loadRequired(sessionId);
    const config = readRuntimeConfig(configFile);
    const settings = resolveEffectiveRuntimeSessionSettings(config, (await settingsOwner.read(sessionId)).value, true);
    const workspaceRoot = resolveSessionPreparationRoot(session, settings);
    const context = { executionCwd: workspaceRoot, gitRoot: session.gitRoot };
    const repo = await import('@kodax-ai/coding');
    const status = prewarm ? await repo.prepareRepoIntelligenceProject(context, { mode: settings.repoIntelligenceMode })
      : repo.inspectRepoIntelligenceProject(context, { mode: settings.repoIntelligenceMode });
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
      ...createRuntimeCatalogService(ensureOpen, configFile, configHome, integrations.global),
      inspectRepoIntelligence: sessionId => inspectProject(sessionId, false),
      prewarmRepoIntelligence: sessionId => inspectProject(sessionId, true),
      async executionTools(sessionId) {
        ensureOpen();
        await sessionAdmission.loadRequired(sessionId);
        return withExtensionRuntimeContext(async () => {
          const { getAllRegisteredTools } = await import('@kodax-ai/coding');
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
      listRuns: () => runService.list(),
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
          sessionOrder: persistence.nextSessionOrder(sessionId), origin: trusted.origin }, true);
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
  } catch (error) {
    try { await cleanupInitialization(); }
    catch (cleanup) {
      pendingRuntimeInitializationCleanup.set(initializationKey, cleanupInitialization);
      throw new AggregateError([error, cleanup], 'Runtime initialization and ownership cleanup failed; retry the same storage scope.');
    }
    throw error;
  }
}
