import { toClientConfig } from '../client-settings.js';
import type { ExecutionFactsStore } from '../execution-facts.js';
import type { createHostIntegrations } from '../host-integrations.js';
import { sameRequester } from '../requester-identity.js';
import { sessionAsInstalledAgent } from '../session-agent.js';
import { parseSessionPolicy } from '../session-policy.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import {
  buildConversationTitlePrompt,
  buildFirstTurnTitlePrompt,
  resolveTitleModelSelection,
  sanitizeSessionTitle,
  TITLE_TIMEOUT_MS,
} from '../session-title.js';
import type { SessionViewOwner } from '../session-view.js';
import { isSideId, type SideBinding, sideBranch, sideRequester } from '../side-chat.js';
import { readRuntimeConfig } from './config-values.js';
import { createRuntimeSessionDiagnosticsRecord } from './diagnostics.js';
import {
  branchSwitchApplies,
  createRuntimeCredentialUnavailableError,
  createRuntimeHistoryPageCapacityError,
  createRuntimeResyncError,
  createRuntimeSnapshotCapacityError,
  createRuntimeSnapshotIoCapacityError,
  createSessionArchivedError,
  createSessionReadResyncError,
  isExpectedRuntimeReadTermination,
  isRuntimeTranscriptSnapshotInvalidError,
  isTransientConversationBoundaryError,
  normalizeConversationBoundaryMutationError,
  normalizeError,
  normalizeRuntimeSnapshotMaterializationError,
  runtimeTurnBoundary,
} from './errors.js';
import type {
  RuntimeCompactionControl,
  RuntimeConversationSnapshotMetadata,
  RuntimeEventBus,
  RuntimeHistorySnapshotEntry,
  RuntimeHistorySnapshotViewKind,
  RuntimePersistence,
  RuntimeReadBudget,
  RuntimeSessionAdmission,
  RuntimeSessionDiagnosticBoundary,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
  RuntimeTranscriptSnapshotEntryDescriptor,
  RuntimeTranscriptSnapshotView,
  RuntimeTrustedCompactSessionInput,
} from './internal-types.js';
import { createDeterministicRuntimeLegacyLineage } from './legacy-lineage.js';
import {
  DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
  MAX_RUNTIME_OBSERVATION_HANDOFF_EVENTS,
  MAX_RUNTIME_SNAPSHOT_ATTEMPTS,
  MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
  MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOTS,
  RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS,
  RUNTIME_TRANSCRIPT_SNAPSHOT_CLOSE_DRAIN_MS,
  RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX,
  RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES,
  RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS,
} from './limits.js';
import { authoritativeSessionRun } from './run-state.js';
import {
  awaitRuntimeReadOperation,
  createRuntimeReadBudget,
  sessionReadOptionsFromBudget,
  yieldToRuntimeReadBudget,
} from './session-admission.js';
import {
  assertDeleteSucceeded,
  assertModePatchAllowed,
  assertSessionMutationAllowed,
  canonicalizeRuntimeSessionSettingsPatch,
  canonicalJson,
  resolveEffectiveRuntimeSessionSettings,
  sessionHasWorkModeHistory,
  settingsPatchInvalidatesPromptPrefix,
  validatePatchedSessionSettings,
} from './session-settings.js';
import { buildSessionRuntimeInfo, cloneMessage, toRuntimeSessionSummary } from './session-summary.js';
import {
  createRuntimeConversationEntryChunkFromSnapshot,
  createRuntimeConversationHistoryRevision,
  createRuntimeConversationHistorySlice,
  createRuntimeTranscriptEntryChunkFromSnapshot,
  createRuntimeTranscriptRevision,
  createRuntimeTranscriptSlice,
  decodeRuntimeTranscriptCursor,
  encodeRuntimeTranscriptCursor,
  runtimeConversationRevisionContext,
  runtimeHistoryEntryDescriptorIdentity,
  writeFileHandleFully,
} from './transcript.js';
import type {
  RuntimeCompactSessionResult,
  RuntimeConversationHistoryPageInput,
  RuntimeConversationHistorySlice,
  RuntimeCreateSessionInput,
  RuntimeEvent,
  RuntimeForkSessionInput,
  RuntimeIdentity,
  RuntimeObservationInvalidation,
  RuntimePermissionRequest,
  RuntimeReadOptions,
  RuntimeRecoverSessionInput,
  RuntimeRunStatus,
  RuntimeSession,
  RuntimeSessionDiagnosticsInput,
  RuntimeSessionObservation,
  RuntimeSessionObservationSnapshot,
  RuntimeSessionSchedules,
  RuntimeSessionService,
  RuntimeSubscription,
  RuntimeTranscriptSearchHit,
} from './types.js';
import { isRecord } from './validation.js';
import { protectRuntimeWorkflowProject } from './workflow-service.js';
import {
  appendGoalEntry,
  appendSessionLineageLabel,
  boundCompactMemorySeed,
  createSessionLineage,
  emitKodaXDiagnostic,
  type KodaXGoalEventType,
  type KodaXGoalState,
  type KodaXSessionLineage,
  type McpServerConfig,
  promoteSessionMetadata,
  readLatestGoalState,
  sessionMetadataRevision,
} from '@kodax-ai/agent';
import { buildRecoverySeed, searchSessionHistoryCooperatively, validateSessionHistorySearchQuery } from '@kodax-ai/agent/session-lineage';
import {
  type AutoModeStats,
  cancelPromptCacheWarming,
  createAutoModeDenialTracker,
  createCircuitBreaker,
  generateSessionId,
  isValidTokenBudget,
  KODAX_DEFAULT_PROVIDER,
  type KodaXSessionData,
  type KodaXSessionRuntimeInfo,
  planGoalCreate,
  planGoalTransition,
  SESSION_TITLE_SYSTEM_PROMPT,
  stopPromptCacheWarming,
} from '@kodax-ai/coding';
import type { ClientLineageSummary, ClientSession, ClientSessionPolicy } from '@kodax-ai/coding/client-contract';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import type {
  SessionConversationHistoryData,
  SessionConversationHistoryEntry,
  SessionManager,
  SessionReadCapture,
  SessionTranscriptEntry,
} from '@kodax-ai/host/headless';
import {
  createProviderCredentialLeaseScope,
  resolveDefaultSideQueryReasoning,
  resolveProvider,
  resolveSideQueryMaxOutputTokens,
  runWithProviderCredentialLeaseScope,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
  withProviderRequestCredential,
} from '@kodax-ai/llm';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface RuntimeSessionServiceDeps {
  readonly identity: RuntimeIdentity;
  readonly configHome: string;
  readonly manager: SessionManager;
  readonly bus: RuntimeEventBus;
  readonly persistence: RuntimePersistence;
  readonly ensureOpen: () => void;
  readonly activeRunOwner: (
    sessionId: string,
  ) => "local" | "foreign" | undefined;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly listRuns: (sessionId: string) => Promise<readonly RuntimeRunStatus[]>;
  readonly inspectRuns: (sessionId: string) => Promise<readonly RuntimeRunStatus[]>;
  readonly inspectRun: (runId: string) => Promise<RuntimeRunStatus | undefined>;
  readonly listPendingPermissions: (
    sessionId: string,
  ) => Promise<readonly RuntimePermissionRequest[]>;
  readonly readAutoModeStats: (sessionId: string) => AutoModeStats | undefined;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly withActorSessionFileMutation: <T>(
    sessionId: string,
    operation: "mutate" | "archive" | "unarchive" | "delete",
    mutation: (ownerId?: string) => Promise<T>,
  ) => Promise<T>;
  readonly onSessionDeleted: (sessionId: string) => void;
  readonly admission: RuntimeSessionAdmission;
  readonly registerTranscriptSnapshotCleanup: (
    beginClose: () => void,
    cleanup: () => Promise<void>,
  ) => void;
  readonly sessionViews: SessionViewOwner;
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly sessionMcpStore: {
    persist(
      sessionId: string,
      workspaceRoot: string,
      servers: Readonly<Record<string, McpServerConfig>>,
    ): void;
    remove(sessionId: string): void;
    rebuild(sessionId: string): Promise<void>;
  };
  /** FEATURE_298 T31 — shared manual-compaction occupancy (see factory). */
  readonly activeCompactions: Set<string>;
  readonly cancel: RuntimeSessionService["cancel"];
  readonly stopBackground: RuntimeSessionService["stopBackground"];
  readonly chargeGoal: RuntimeSessionService["chargeGoal"];
  readonly schedules: RuntimeSessionSchedules;
  readonly executionFacts: ExecutionFactsStore;
  readonly compactionControls: Map<string, RuntimeCompactionControl>;
  /** What a Session that chose no provider runs on. */
  readonly hostDefault: { readonly provider?: string; readonly model?: string };
  readonly recoveries: SessionRecoveryTracker;
  /** Tells those following the Session list that it may have changed. */
  readonly sessionListChanged: () => void;
  /** Adds how the Session's last Run ended. */
  readonly attachLastRun: <Session extends ClientSession>(session: Session) => Session;
}

export function createRuntimeSessionService(deps: RuntimeSessionServiceDeps): RuntimeSessionService & {
  deleteTemporary(sessionId: string): Promise<void>;
  scheduleAutoTitle(sessionId: string, userText: string): void;
} {
  const {
    identity,
    configHome,
    manager,
    bus,
    persistence,
    ensureOpen,
    activeRunOwner,
    settingsOwner,
    listRuns,
    inspectRuns,
    inspectRun,
    listPendingPermissions,
    readAutoModeStats,
    sessionOperations,
    withActorSessionFileMutation,
    onSessionDeleted,
    admission,
    registerTranscriptSnapshotCleanup,
    sessionViews,
    integrations,
    sessionMcpStore,
    activeCompactions,
    cancel,
    stopBackground,
    chargeGoal,
    schedules,
    executionFacts,
    compactionControls,
    hostDefault,
    recoveries,
    sessionListChanged,
    attachLastRun,
  } = deps;
  const creatingSessionIds = new Set<string>();
  const attemptedAutoTitles = new Set<string>();
  const activeTitleControllers = new Map<string, AbortController>();
  const activeTitleTasks = new Set<Promise<void>>();
  let closingTitles = false;

  const cancelSessionTitleGeneration = (sessionId: string): void => {
    const controller = activeTitleControllers.get(sessionId);
    if (controller !== undefined) {
      activeTitleControllers.delete(sessionId);
      controller.abort();
    }
  };

  const generateSessionTitleWithModel = async (
    sessionId: string,
    data: KodaXSessionData,
    promptText: string,
    signal: AbortSignal,
    operation: 'session.title' | 'session.rename',
  ): Promise<string> => {
    const settings = (await settingsOwner.read(sessionId)).value;
    const rawConfig = readRuntimeConfig(path.join(configHome, 'config.json'));
    const clientConfig = toClientConfig(rawConfig);
    const configProvider = typeof clientConfig.provider === 'string' ? clientConfig.provider : undefined;
    const configModel = typeof clientConfig.model === 'string' ? clientConfig.model : undefined;
    const currentProvider = settings.provider ?? data.runtimeInfo?.provider ?? configProvider ?? hostDefault.provider ?? KODAX_DEFAULT_PROVIDER;
    const currentModel = settings.model ?? (currentProvider === data.runtimeInfo?.provider
      ? data.runtimeInfo.model
      : currentProvider === configProvider
        ? configModel
        : currentProvider === hostDefault.provider ? hostDefault.model : undefined);
    const selection = resolveTitleModelSelection({
      currentProvider,
      currentModel,
      configFastProvider: typeof clientConfig.fastProvider === 'string' ? clientConfig.fastProvider : undefined,
      configFastModel: typeof clientConfig.fastModel === 'string' ? clientConfig.fastModel : undefined,
    });
    const provider = resolveProvider(selection.provider);
    const titleModel = selection.model ?? provider.getModel();
    const reasoningProfile = provider.getReasoningProfile?.(titleModel);
    const titleReasoning = resolveDefaultSideQueryReasoning(reasoningProfile) ?? false;
    const titleMaxOutputTokens = resolveSideQueryMaxOutputTokens(
      128,
      reasoningProfile,
      typeof titleReasoning === 'boolean' ? undefined : titleReasoning,
      true,
    ) ?? 128;
    const operationId = `${operation}_${randomUUID()}`;
    const result = await runWithProviderRequestObserver(
      (fact) => executionFacts.provider(sessionId, { kind: 'operation', operation, operationId }, fact),
      () => runWithProviderRequestAbortSignal(signal, () => withProviderRequestCredential(
        provider,
        'utility',
        signal,
        (activeSignal) => provider.stream(
          [{ role: 'user', content: promptText }],
          [],
          SESSION_TITLE_SYSTEM_PROMPT,
          titleReasoning,
          {
            ...(selection.model !== undefined ? { modelOverride: selection.model } : {}),
            maxOutputTokensOverride: titleMaxOutputTokens,
            cacheRetention: 'none',
            messageCacheBreakpoint: 'none',
            singleAttempt: true,
            ...(activeSignal !== undefined ? { signal: activeSignal } : {}),
          },
          activeSignal,
        ),
      )),
    );
    const rawText = result.textBlocks.map(block => block.text).join('\n');
    return sanitizeSessionTitle(rawText);
  };

  const scheduleAutoTitle = (sessionId: string, userText: string): void => {
    // The Vitest setup sets this so a scripted test Provider sees only the requests its test makes.
    if (process.env.KODAX_INTERNAL_TEST_AUTO_TITLE_OFF === '1') return;
    if (toClientConfig(readRuntimeConfig(path.join(configHome, 'config.json'))).autoTitle === false) return;
    if (closingTitles || isSideId(sessionId) || attemptedAutoTitles.has(sessionId)) return;
    if (!userText.trim()) return;
    attemptedAutoTitles.add(sessionId);
    const controller = new AbortController();
    activeTitleControllers.set(sessionId, controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, TITLE_TIMEOUT_MS);
    timeout.unref?.();
    const task = (async () => {
      try {
        const data = await manager.loadSession(sessionId);
        if (data === null) return;
        if (data.scope === 'managed-task-worker' || data.runtimeInfo?.temporary === true) return;
        if ((data.runtimeInfo?.titleSource ?? 'first_input') !== 'first_input') return;
        const promptText = buildFirstTurnTitlePrompt(userText);
        const generated = await generateSessionTitleWithModel(sessionId, data, promptText, controller.signal, 'session.title');
        if (!generated || controller.signal.aborted || closingTitles) return;
        const mutateTitle = manager.storage.mutateTitle;
        if (mutateTitle === undefined) return;
        const outcome = await mutateTitle.call(manager.storage, sessionId, (current) => (
          current.titleSource === 'first_input'
            ? { title: generated, titleSource: 'generated' }
            : undefined
        ));
        if (outcome.updated) {
          sessionViews.changed(sessionId, true);
          sessionListChanged();
        }
      } catch (error: unknown) {
        // Fail open: the first-input title stays. Closing the Host cancels on purpose.
        if (timedOut) return;
        const cancelled = controller.signal.aborted || closingTitles;
        emitKodaXDiagnostic({
          source: 'runtime.session-title',
          level: cancelled ? 'debug' : 'warn',
          message: cancelled ? 'Automatic session title was cancelled.' : 'Automatic session title generation failed; keeping first-input title.',
          detail: { sessionId, error: normalizeError(error).message },
        });
      } finally {
        clearTimeout(timeout);
        if (timedOut) {
          emitKodaXDiagnostic({
            source: 'runtime.session-title',
            level: 'warn',
            message: `Automatic session title timed out after ${TITLE_TIMEOUT_MS} ms; keeping first-input title.`,
            detail: { sessionId },
          });
        }
        if (activeTitleControllers.get(sessionId) === controller) {
          activeTitleControllers.delete(sessionId);
        }
      }
    })();
    activeTitleTasks.add(task);
    void task.finally(() => { activeTitleTasks.delete(task); });
  };
  // FEATURE_298 T31 — in-flight manual compactions register occupancy so
  // same-Session writers reject with the standard busy conflict instead of
  // interleaving with the ungated compaction model call.
  const sessionMutationOwner = (
    sessionId: string,
  ): "local" | "foreign" | undefined =>
    activeCompactions.has(sessionId) ? "local" : activeRunOwner(sessionId);
  // Runs after the Session file is gone: a failure only leaves the leftovers
  // every delete left before, so it is reported instead of failing the delete.
  const removeDeletedSessionRuntimeState = (sessionId: string): void => {
    const steps = [
      () => persistence.removeDeletedSessionState(sessionId),
      () => executionFacts.deleted(sessionId),
    ];
    for (const step of steps) {
      try { step(); } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.sessions",
          level: "warn",
          message: "Deleted Session runtime state was partly retained.",
          detail: { sessionId, error: normalizeError(error).message },
        });
      }
    }
  };
  const toRuntimeSession = (
    id: string,
    data: KodaXSessionData,
    createdAt = manager.storage.knownCreatedAt(id),
  ): RuntimeSession => ({
    id,
    ...persistence.sideChats.metadata(id),
    metadataRevision: sessionMetadataRevision(id, data),
    title: data.title,
    ...(data.runtimeInfo?.titleSource ? { titleSource: data.runtimeInfo.titleSource } : {}),
    msgCount: data.messages.length,
    ...(data.runtimeInfo?.executionCwd ? { executionCwd: data.runtimeInfo.executionCwd } : {}),
    ...(data.tag ? { tag: data.tag } : {}),
    ...(data.gitRoot ? { gitRoot: data.gitRoot } : {}),
    ...(data.runtimeInfo?.workspaceRoot
      ? { workspaceRoot: data.runtimeInfo.workspaceRoot }
      : {}),
    ...(data.runtimeInfo?.surface ? { surface: data.runtimeInfo.surface } : {}),
    ...(data.runtimeInfo?.branch ? { branch: data.runtimeInfo.branch } : {}),
    ...(data.runtimeInfo?.workspaceKind ? { workspaceKind: data.runtimeInfo.workspaceKind } : {}),
    ...(data.runtimeInfo?.profileId
      ? { profileId: data.runtimeInfo.profileId }
      : {}),
    // Shown as stored. Only a Run reads it strictly, so a Session stays readable whatever it holds.
    ...(data.runtimeInfo?.policy !== undefined
      ? { policy: structuredClone(data.runtimeInfo.policy) as ClientSessionPolicy } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(data.lastMessageAt !== undefined ? { lastMessageAt: data.lastMessageAt } : {}),
  });
  type PreparedConversationPage = NonNullable<Awaited<
    ReturnType<SessionManager["storage"]["readConversationPageCache"]>
  >>;
  const toRuntimeConversationPage = (
    prepared: PreparedConversationPage,
  ): RuntimeConversationHistorySlice => ({
    revision: prepared.revision,
    sourceRevision: prepared.sourceRevision,
    status: prepared.status,
    issues: prepared.issues,
    entries: prepared.entries,
    hasMore: prepared.hasMore,
    ...(prepared.newerStart !== undefined ? { newerCursor: 'newer.' + encodeRuntimeTranscriptCursor({
      kind: 'conversation_cache_page', view: 'conversation', revision: prepared.revision, end: prepared.newerStart,
    }) } : {}),
    ...(prepared.nextEnd !== undefined
      ? {
          nextCursor: encodeRuntimeTranscriptCursor({
            kind: "conversation_cache_page",
            view: "conversation",
            revision: prepared.revision,
            end: prepared.nextEnd,
          }),
        }
      : {}),
  });

  const transcriptSnapshots = new Map<
    string,
    {
      readonly sessionId: string;
      readonly view: RuntimeHistorySnapshotViewKind;
      readonly revision: string;
      readonly sourceRevision: string;
      readonly filePath: string;
      readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
      readonly conversation?: RuntimeConversationSnapshotMetadata;
      readonly expiresAt: number;
    }
  >();
  const transcriptRevisionBySource = new Map<string, string>();
  // Retain only the latest bounded source; validate the existing storage witness
  // before reuse. The resolver's turn index is weakly held with this source.
  let historyTurnSource: { readonly sessionId: string; readonly history: SessionConversationHistoryData;
    readonly boundaryRevision: string; readonly expectedHead: string | null; revision?: string } | undefined;
  let historyTurnSourceTimer: ReturnType<typeof setTimeout> | undefined;
  const sessionCaptureFlights = new Map<string, {
    readonly controller: AbortController;
    readonly promise: Promise<SessionReadCapture>;
    waiters: number;
    settled: boolean;
  }>();
  const transcriptMaterializationFlights = new Map<string, {
    readonly controller: AbortController;
    readonly promise: Promise<string>;
    waiters: number;
    settled: boolean;
  }>();
  const materializedSessionCaptureFlights = new Map<string, {
    readonly controller: AbortController;
    readonly sessionSeq: number;
    readonly sourceGeneration: number;
    readonly promise: Promise<{
      readonly capture: SessionReadCapture;
      readonly revision: string;
      readonly lineage: ReturnType<typeof createSessionLineage>;
      readonly transcriptEntries: readonly SessionTranscriptEntry[];
    }>;
    waiters: number;
    settled: boolean;
  }>();
  const materializedSessionSourceGenerations = new Map<string, number>();
  let transcriptSnapshotDiskBytes = 0;
  const transcriptSnapshotFileBytes = new Map<string, number>();
  const transcriptSnapshotMaterializingFiles = new Set<string>();
  const transcriptSnapshotOperations = new Set<Promise<unknown>>();
  let transcriptSnapshotIoCount = 0;
  let transcriptSnapshotDir: string | undefined;
  let transcriptSnapshotGeneration = 0;
  let transcriptSnapshotsClosing = false;
  let transcriptSnapshotsDisposed = false;
  const deferredTranscriptSnapshotCleanup = new Set<string>();
  const transcriptSnapshotReaders = new Map<string, number>();
  let transcriptSnapshotLeaseTimer: ReturnType<typeof setInterval> | undefined;
  const clearTranscriptSnapshotLease = (): void => {
    if (transcriptSnapshotLeaseTimer === undefined) return;
    clearInterval(transcriptSnapshotLeaseTimer);
    transcriptSnapshotLeaseTimer = undefined;
  };
  const refreshTranscriptSnapshotLease = (): void => {
    if (transcriptSnapshotDir === undefined) return;
    try {
      retryDeferredTranscriptSnapshotCleanup();
      pruneExpiredTranscriptSnapshots();
      const now = new Date();
      fs.utimesSync(transcriptSnapshotDir, now, now);
    } catch (error: unknown) {
      process.emitWarning(
        `Unable to refresh transcript snapshot lease: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_LEASE_FAILED" },
      );
    }
  };
  const pruneStaleTranscriptSnapshotDirs = async (budget: RuntimeReadBudget): Promise<void> => {
    const tempDir = os.tmpdir();
    const staleBefore = Date.now() - RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS;
    try {
      for (const entry of await fs.promises.readdir(tempDir, { withFileTypes: true })) {
        sessionReadOptionsFromBudget(budget);
        if (
          !entry.isDirectory()
          || !entry.name.startsWith(RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX)
        ) {
          continue;
        }
        const candidate = path.join(tempDir, entry.name);
        const metadata = await fs.promises.stat(candidate);
        sessionReadOptionsFromBudget(budget);
        if (metadata.mtimeMs > staleBefore) continue;
        await fs.promises.rm(candidate, { recursive: true, force: true });
      }
    } catch (error: unknown) {
      if (isExpectedRuntimeReadTermination(error)) throw error;
      process.emitWarning(
        `Unable to prune expired transcript snapshots: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
    }
  };
  const releaseTranscriptSnapshotBytes = (filePath: string): void => {
    const byteSize = transcriptSnapshotFileBytes.get(filePath);
    if (byteSize === undefined) return;
    transcriptSnapshotFileBytes.delete(filePath);
    transcriptSnapshotDiskBytes -= byteSize;
  };
  const trackTranscriptSnapshotOperation = <T>(
    operation: Promise<T>,
  ): Promise<T> => {
    transcriptSnapshotOperations.add(operation);
    void operation.then(
      () => transcriptSnapshotOperations.delete(operation),
      () => transcriptSnapshotOperations.delete(operation),
    );
    return operation;
  };
  const acquireTranscriptSnapshotIo = (): (() => void) => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    if (
      transcriptSnapshotIoCount >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES
    ) {
      throw createRuntimeSnapshotIoCapacityError();
    }
    transcriptSnapshotIoCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      transcriptSnapshotIoCount -= 1;
    };
  };
  const ensureTranscriptSnapshotDir = async (budget: RuntimeReadBudget): Promise<string> => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    let retainedDirAvailable = transcriptSnapshotDir === undefined;
    if (transcriptSnapshotDir !== undefined) {
      try {
        retainedDirAvailable = fs.statSync(transcriptSnapshotDir).isDirectory();
      } catch (error: unknown) {
        if (
          !isRecord(error)
          || (error.code !== "ENOENT" && error.code !== "ENOTDIR")
        ) {
          process.emitWarning(
            `Unable to inspect transcript snapshot directory: ${normalizeError(error).message}`,
            { code: "KODAX_TRANSCRIPT_SNAPSHOT_DIRECTORY_FAILED" },
          );
        }
        retainedDirAvailable = false;
      }
    }
    if (!retainedDirAvailable) {
      clearTranscriptSnapshotLease();
      transcriptSnapshots.clear();
      transcriptRevisionBySource.clear();
      for (const filePath of [...transcriptSnapshotFileBytes.keys()]) {
        if (transcriptSnapshotMaterializingFiles.has(filePath)) continue;
        if ((transcriptSnapshotReaders.get(filePath) ?? 0) > 0) {
          deferredTranscriptSnapshotCleanup.add(filePath);
          continue;
        }
        releaseTranscriptSnapshotBytes(filePath);
        deferredTranscriptSnapshotCleanup.delete(filePath);
      }
      transcriptSnapshotDir = undefined;
    }
    if (transcriptSnapshotDir === undefined) {
      // Publish one directory before yielding so concurrent readers reuse it.
      transcriptSnapshotDir = fs.mkdtempSync(
        path.join(os.tmpdir(), RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX),
      );
      transcriptSnapshotGeneration += 1;
      transcriptSnapshotLeaseTimer = setInterval(
        refreshTranscriptSnapshotLease,
        Math.floor(RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS / 2),
      );
      transcriptSnapshotLeaseTimer.unref?.();
      await pruneStaleTranscriptSnapshotDirs(budget);
    }
    sessionReadOptionsFromBudget(budget);
    return transcriptSnapshotDir;
  };
  const transcriptSnapshotKey = (
    sessionId: string,
    revision: string,
    view: RuntimeHistorySnapshotViewKind,
  ): string => `${view}\0${sessionId}\0${revision}`;
  const transcriptSourceKey = (
    sessionId: string,
    sourceRevision: string,
    view: RuntimeHistorySnapshotViewKind,
  ): string => `${view}\0${sessionId}\0${sourceRevision}`;
  const removeTranscriptSnapshotFile = (filePath: string): void => {
    if ((transcriptSnapshotReaders.get(filePath) ?? 0) > 0) {
      deferredTranscriptSnapshotCleanup.add(filePath);
      return;
    }
    try {
      fs.rmSync(filePath, { force: true });
      deferredTranscriptSnapshotCleanup.delete(filePath);
      releaseTranscriptSnapshotBytes(filePath);
    } catch (error: unknown) {
      deferredTranscriptSnapshotCleanup.add(filePath);
      process.emitWarning(
        `Unable to remove transcript snapshot: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
    }
  };
  const reserveTranscriptSnapshotBytes = (
    filePath: string,
    byteSize: number,
  ): void => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    const currentFileBytes = transcriptSnapshotFileBytes.get(filePath) ?? 0;
    if (
      currentFileBytes + byteSize
        > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES
    ) {
      throw createRuntimeSnapshotCapacityError();
    }
    while (
      transcriptSnapshotDiskBytes + byteSize
        > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES
    ) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) {
        throw createRuntimeSnapshotCapacityError();
      }
      removeTranscriptSnapshot(oldest);
    }
    transcriptSnapshotFileBytes.set(
      filePath,
      currentFileBytes + byteSize,
    );
    transcriptSnapshotDiskBytes += byteSize;
  };
  const reserveTranscriptSnapshotFile = (filePath: string): void => {
    while (
      transcriptSnapshotFileBytes.size
        >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES
    ) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) throw createRuntimeSnapshotCapacityError();
      removeTranscriptSnapshot(oldest);
    }
    transcriptSnapshotFileBytes.set(filePath, 0);
    try {
      reserveTranscriptSnapshotBytes(
        filePath,
        RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES,
      );
    } catch (error: unknown) {
      releaseTranscriptSnapshotBytes(filePath);
      throw error;
    }
  };
  const removeTranscriptSnapshot = (key: string): void => {
    const snapshot = transcriptSnapshots.get(key);
    if (snapshot === undefined) return;
    transcriptSnapshots.delete(key);
    const sourceKey = transcriptSourceKey(
      snapshot.sessionId,
      snapshot.sourceRevision,
      snapshot.view,
    );
    if (transcriptRevisionBySource.get(sourceKey) === snapshot.revision) {
      transcriptRevisionBySource.delete(sourceKey);
    }
    removeTranscriptSnapshotFile(snapshot.filePath);
  };
  const pruneExpiredTranscriptSnapshots = (): void => {
    const now = Date.now();
    for (const [key, snapshot] of transcriptSnapshots) {
      if (snapshot.expiresAt <= now) removeTranscriptSnapshot(key);
    }
  };
  const retryDeferredTranscriptSnapshotCleanup = (): void => {
    for (const filePath of deferredTranscriptSnapshotCleanup) {
      removeTranscriptSnapshotFile(filePath);
    }
  };
  const acquireTranscriptSnapshotReader = (
    filePath: string,
  ): (() => void) => {
    transcriptSnapshotReaders.set(
      filePath,
      (transcriptSnapshotReaders.get(filePath) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (transcriptSnapshotReaders.get(filePath) ?? 1) - 1;
      if (remaining > 0) {
        transcriptSnapshotReaders.set(filePath, remaining);
        return;
      }
      transcriptSnapshotReaders.delete(filePath);
      if (deferredTranscriptSnapshotCleanup.has(filePath)) {
        removeTranscriptSnapshotFile(filePath);
      }
    };
  };
  const readTranscriptSnapshot = async <T>(
    snapshot: RuntimeTranscriptSnapshotView,
    budget: RuntimeReadBudget,
    read: () => Promise<T>,
  ): Promise<T> => {
    const release = acquireTranscriptSnapshotReader(snapshot.filePath);
    let releaseIo: (() => void) | undefined;
    try {
      releaseIo = acquireTranscriptSnapshotIo();
    } catch (error: unknown) {
      release();
      throw error;
    }
    const operation = trackTranscriptSnapshotOperation(
      Promise.resolve().then(read),
    );
    const releaseResources = (): void => {
      release();
      releaseIo?.();
    };
    void operation.then(releaseResources, releaseResources);
    try {
      return await awaitRuntimeReadOperation(() => operation, budget);
    } catch (error: unknown) {
      if (isRuntimeTranscriptSnapshotInvalidError(error)) {
        const invalid = [...transcriptSnapshots.entries()].find(
          ([, candidate]) => candidate.filePath === snapshot.filePath,
        );
        if (invalid !== undefined) removeTranscriptSnapshot(invalid[0]);
      }
      throw error;
    }
  };
  const assertConversationSnapshotCurrent = async (
    sessionId: string,
    snapshot: RuntimeTranscriptSnapshotView,
    budget: RuntimeReadBudget,
  ): Promise<void> => {
    if (snapshot.conversation === undefined) {
      throw createRuntimeResyncError('Conversation snapshot metadata is unavailable');
    }
    let current: Awaited<ReturnType<
      SessionManager['storage']['readConversationPageBoundary']
    >>;
    try {
      current = await manager.storage.readConversationPageBoundary(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
    } catch (error: unknown) {
      if (error instanceof hostInfrastructure.SessionReadError && error.code === 'data_changed') {
        throw createSessionReadResyncError(error);
      }
      throw error;
    }
    if (current === null) {
      throw createRuntimeResyncError('Session moved or was removed; request a fresh boundary');
    }
    admission.assertCachedIdentity(sessionId, current.admission);
    if (current.boundaryRevision !== snapshot.conversation.boundaryRevision) {
      removeTranscriptSnapshot(transcriptSnapshotKey(
        sessionId,
        snapshot.revision,
        'conversation',
      ));
      throw createRuntimeResyncError('Conversation history changed; request a fresh boundary');
    }
  };
  const readSessionCaptureOnce = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<SessionReadCapture> => {
    sessionReadOptionsFromBudget(budget);
    // The Host's display checkpoint must settle before a new stable read
    // boundary. External writers still undergo the storage identity checks.
    await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
    let flight = sessionCaptureFlights.get(sessionId);
    if (flight === undefined) {
      const controller = new AbortController();
      const promise = trackTranscriptSnapshotOperation(
        admission.captureRequired(sessionId, {
          signal: controller.signal,
        }),
      );
      flight = {
        controller,
        promise,
        waiters: 0,
        settled: false,
      };
      sessionCaptureFlights.set(sessionId, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (sessionCaptureFlights.get(sessionId) === createdFlight) {
          sessionCaptureFlights.delete(sessionId);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (sessionCaptureFlights.get(sessionId) === flight) {
          sessionCaptureFlights.delete(sessionId);
        }
        flight.controller.abort();
      }
    }
  };
  const readSessionCapture = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<SessionReadCapture> => {
    for (
      let attempt = 0;
      attempt <= RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS.length;
      attempt += 1
    ) {
      try {
        return await readSessionCaptureOnce(sessionId, budget);
      } catch (error: unknown) {
        if (
          !(error instanceof hostInfrastructure.SessionReadError)
          || error.code !== "data_changed"
        ) throw error;
        const delayMs = RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) throw createSessionReadResyncError(error);
        await awaitRuntimeReadOperation(
          () => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
          budget,
        );
      }
    }
    throw new Error("unreachable session capture retry state");
  };
  const materializeTranscriptSnapshot = async (
    sessionId: string,
    historyEntries: readonly RuntimeHistorySnapshotEntry[],
    sourceRevision: string,
    budget: RuntimeReadBudget,
    view: RuntimeHistorySnapshotViewKind,
    revisionContext = "",
    conversation?: RuntimeConversationSnapshotMetadata,
  ): Promise<string> => {
    if (transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    pruneExpiredTranscriptSnapshots();
    const conversationMetadataBytes = conversation === undefined
      ? 0
      : Buffer.byteLength(JSON.stringify(conversation), "utf8");
    const snapshotDir = await ensureTranscriptSnapshotDir(budget);
    const snapshotGeneration = transcriptSnapshotGeneration;
    const filePath = path.join(
      snapshotDir,
      `${randomUUID()}.entries`,
    );
    const releaseIo = acquireTranscriptSnapshotIo();
    let snapshotByteSize =
      RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES
      + conversationMetadataBytes;
    try {
      for (
        let entryIndex = 0;
        entryIndex < historyEntries.length;
        entryIndex += 1
      ) {
        if (entryIndex > 0 && entryIndex % 256 === 0) {
          await yieldToRuntimeReadBudget(budget);
        }
        sessionReadOptionsFromBudget(budget);
        snapshotByteSize += Buffer.byteLength(
          JSON.stringify(historyEntries[entryIndex]!),
          "utf8",
        );
        if (snapshotByteSize > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES) {
          throw createRuntimeSnapshotCapacityError();
        }
      }
    } catch (error: unknown) {
      releaseIo();
      throw error;
    }
    try {
      reserveTranscriptSnapshotFile(filePath);
      const remainingSnapshotBytes = snapshotByteSize
        - RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES;
      if (remainingSnapshotBytes > 0) {
        reserveTranscriptSnapshotBytes(filePath, remainingSnapshotBytes);
      }
    } catch (error: unknown) {
      releaseTranscriptSnapshotBytes(filePath);
      releaseIo();
      throw error;
    }
    transcriptSnapshotMaterializingFiles.add(filePath);
    const materialization = trackTranscriptSnapshotOperation(
      (async (): Promise<{
        readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
        readonly revision: string;
      }> => {
        const entries: RuntimeTranscriptSnapshotEntryDescriptor[] = [];
        const revisionHash = createHash("sha256");
        revisionHash.update(view === "transcript"
          ? "kodax-transcript-entries-v1\0"
          : "kodax-conversation-history-v1\0");
        if (revisionContext.length > 0) {
          revisionHash.update(`${Buffer.byteLength(revisionContext, "utf8")}:`);
          revisionHash.update(revisionContext);
        }
        const handle = await fs.promises.open(filePath, "wx");
        let offset = 0;
        let pendingWrites: Buffer[] = [];
        let pendingWriteBytes = 0;
        const flushPendingWrites = async (): Promise<void> => {
          if (pendingWriteBytes === 0) return;
          const batch = pendingWrites.length === 1
            ? pendingWrites[0]!
            : Buffer.concat(pendingWrites, pendingWriteBytes);
          pendingWrites = [];
          pendingWriteBytes = 0;
          await writeFileHandleFully(handle, batch);
          sessionReadOptionsFromBudget(budget);
        };
        try {
          for (
            let entryIndex = 0;
            entryIndex < historyEntries.length;
            entryIndex += 1
          ) {
            if (entryIndex > 0 && entryIndex % 256 === 0) {
              await yieldToRuntimeReadBudget(budget);
            }
            sessionReadOptionsFromBudget(budget);
            const entry = historyEntries[entryIndex]!;
            const encoded = Buffer.from(JSON.stringify(entry), "utf8");
            revisionHash.update(`${encoded.length}:`);
            revisionHash.update(encoded);
            const chunkDigests: string[] = [];
            for (
              let chunkOffset = 0;
              chunkOffset < encoded.length;
              chunkOffset += MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES
            ) {
              chunkDigests.push(createHash("sha256")
                .update(encoded.subarray(
                  chunkOffset,
                  Math.min(
                    encoded.length,
                    chunkOffset + MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
                  ),
                ))
                .digest("hex"));
            }
            entries.push({
              offset,
              byteLength: encoded.length,
              chunkDigests,
              ...runtimeHistoryEntryDescriptorIdentity(entry),
            });
            offset += encoded.length;
            pendingWrites.push(encoded);
            pendingWriteBytes += encoded.length;
            if (
              pendingWrites.length
                >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES
              || pendingWriteBytes
                >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_BYTES
            ) {
              await flushPendingWrites();
            }
          }
          await flushPendingWrites();
        } finally {
          await handle.close();
        }
        sessionReadOptionsFromBudget(budget);
        const revision = view === "conversation" && conversation !== undefined
          ? hostInfrastructure.createSessionConversationHistoryRevision({
              sourceRevision: conversation.sourceRevision,
              status: conversation.status,
              issues: conversation.issues,
              entries: historyEntries as readonly SessionConversationHistoryEntry[],
            })
          : `sha256:${revisionHash.digest("hex")}`;
        return {
          entries,
          revision,
        };
      })(),
    );
    void materialization.then(
      () => {
        transcriptSnapshotMaterializingFiles.delete(filePath);
        releaseIo();
      },
      () => {
        transcriptSnapshotMaterializingFiles.delete(filePath);
        releaseIo();
      },
    );
    let materialized: {
      readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
      readonly revision: string;
    };
    try {
      materialized = await awaitRuntimeReadOperation(
        () => materialization,
        budget,
      );
      sessionReadOptionsFromBudget(budget);
    } catch (error: unknown) {
      void materialization.then(
        () => removeTranscriptSnapshotFile(filePath),
        (backgroundError: unknown) => {
          if (
            backgroundError !== error
            && !isExpectedRuntimeReadTermination(error)
            && !isExpectedRuntimeReadTermination(backgroundError)
          ) {
            process.emitWarning(
              `Transcript snapshot materialization failed after its caller stopped waiting: ${normalizeError(backgroundError).message}`,
              { code: "KODAX_TRANSCRIPT_SNAPSHOT_BACKGROUND_FAILED" },
            );
          }
          removeTranscriptSnapshotFile(filePath);
        },
      );
      throw normalizeRuntimeSnapshotMaterializationError(
        error,
        transcriptSnapshotsClosing,
      );
    }
    const { entries, revision } = materialized;
    if (transcriptSnapshotsClosing) {
      removeTranscriptSnapshotFile(filePath);
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    if (
      snapshotGeneration !== transcriptSnapshotGeneration
      || !fs.existsSync(filePath)
    ) {
      removeTranscriptSnapshotFile(filePath);
      throw createRuntimeResyncError(
        "Transcript snapshot directory changed; request a fresh boundary",
      );
    }
    const key = transcriptSnapshotKey(sessionId, revision, view);
    removeTranscriptSnapshot(key);
    transcriptSnapshots.set(key, {
      sessionId,
      view,
      revision,
      sourceRevision,
      filePath,
      entries,
      ...(conversation !== undefined ? { conversation } : {}),
      expiresAt: Date.now() + RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS,
    });
    transcriptRevisionBySource.set(
      transcriptSourceKey(sessionId, sourceRevision, view),
      revision,
    );
    refreshTranscriptSnapshotLease();
    while (transcriptSnapshots.size > MAX_RUNTIME_TRANSCRIPT_SNAPSHOTS) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      removeTranscriptSnapshot(oldest);
    }
    return revision;
  };
  const getTranscriptSnapshot = (
    sessionId: string,
    revision: string,
    view: RuntimeHistorySnapshotViewKind = "transcript",
  ): RuntimeTranscriptSnapshotView | undefined => {
    const key = transcriptSnapshotKey(sessionId, revision, view);
    const snapshot = transcriptSnapshots.get(key);
    if (snapshot === undefined) return undefined;
    if (snapshot.expiresAt <= Date.now()) {
      removeTranscriptSnapshot(key);
      return undefined;
    }
    if (!fs.existsSync(snapshot.filePath)) {
      removeTranscriptSnapshot(key);
      return undefined;
    }
    transcriptSnapshots.delete(key);
    transcriptSnapshots.set(key, snapshot);
    return {
      revision: snapshot.revision,
      view: snapshot.view,
      sourceRevision: snapshot.sourceRevision,
      filePath: snapshot.filePath,
      entries: snapshot.entries,
      ...(snapshot.conversation !== undefined
        ? { conversation: snapshot.conversation }
        : {}),
    };
  };
  const rememberTranscriptSnapshot = async (
    sessionId: string,
    historyEntries: readonly RuntimeHistorySnapshotEntry[],
    sourceRevision: string,
    budget: RuntimeReadBudget,
    view: RuntimeHistorySnapshotViewKind = "transcript",
    revisionContext = "",
    conversation?: RuntimeConversationSnapshotMetadata,
  ): Promise<string> => {
    sessionReadOptionsFromBudget(budget);
    pruneExpiredTranscriptSnapshots();
    const sourceKey = transcriptSourceKey(sessionId, sourceRevision, view);
    const retainedRevision = transcriptRevisionBySource.get(sourceKey);
    if (
      retainedRevision !== undefined
      && getTranscriptSnapshot(sessionId, retainedRevision, view) !== undefined
    ) {
      return retainedRevision;
    }
    let flight = transcriptMaterializationFlights.get(sourceKey);
    if (flight === undefined) {
      const controller = new AbortController();
      const materializationBudget = createRuntimeReadBudget({
        signal: controller.signal,
      });
      const promise = materializeTranscriptSnapshot(
        sessionId,
        historyEntries,
        sourceRevision,
        materializationBudget,
        view,
        revisionContext,
        conversation,
      );
      flight = {
        controller,
        promise,
        waiters: 0,
        settled: false,
      };
      transcriptMaterializationFlights.set(sourceKey, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (transcriptMaterializationFlights.get(sourceKey) === createdFlight) {
          transcriptMaterializationFlights.delete(sourceKey);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (transcriptMaterializationFlights.get(sourceKey) === flight) {
          transcriptMaterializationFlights.delete(sourceKey);
        }
        flight.controller.abort();
      }
    }
  };
  const readMaterializedSessionCapture = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<{
    readonly capture: SessionReadCapture;
    readonly revision: string;
    readonly lineage: ReturnType<typeof createSessionLineage>;
    readonly transcriptEntries: readonly SessionTranscriptEntry[];
  }> => {
    sessionReadOptionsFromBudget(budget);
    const sessionSeq = bus.currentSessionSeq(sessionId);
    const sourceGeneration =
      materializedSessionSourceGenerations.get(sessionId) ?? 0;
    let flight = materializedSessionCaptureFlights.get(sessionId);
    if (
      flight !== undefined
      && (
        flight.sessionSeq !== sessionSeq
        || flight.sourceGeneration !== sourceGeneration
      )
    ) {
      materializedSessionCaptureFlights.delete(sessionId);
      flight = undefined;
    }
    if (flight === undefined) {
      const controller = new AbortController();
      const sharedBudget = createRuntimeReadBudget({ signal: controller.signal });
      const promise = trackTranscriptSnapshotOperation((async () => {
        const capture = await readSessionCapture(sessionId, sharedBudget);
        const lineage = capture.transcript.lineage
          ?? createDeterministicRuntimeLegacyLineage(
            sessionId,
            capture.sourceRevision,
            capture.transcript.messages,
          );
        const transcriptEntries = capture.transcript.lineage === undefined
          ? lineage.entries.flatMap((entry): SessionTranscriptEntry[] => (
              entry.type === "message"
                ? [{
                    entryId: entry.id,
                    parentId: entry.parentId,
                    logicalId: entry.logicalId ?? entry.id,
                    ...(entry.sourceEntryId === undefined
                      ? {}
                      : { sourceEntryId: entry.sourceEntryId }),
                    timestamp: entry.timestamp,
                    type: "message",
                    message: entry.message,
                    active: true,
                  }]
                : []
            ))
          : capture.transcript.transcriptEntries;
        const revision = await rememberTranscriptSnapshot(
          sessionId,
          transcriptEntries,
          capture.sourceRevision,
          sharedBudget,
        );
        return { capture, revision, lineage, transcriptEntries };
      })());
      flight = {
        controller,
        sessionSeq,
        sourceGeneration,
        promise,
        waiters: 0,
        settled: false,
      };
      materializedSessionCaptureFlights.set(sessionId, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (materializedSessionCaptureFlights.get(sessionId) === createdFlight) {
          materializedSessionCaptureFlights.delete(sessionId);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (materializedSessionCaptureFlights.get(sessionId) === flight) {
          materializedSessionCaptureFlights.delete(sessionId);
        }
        flight.controller.abort();
      }
    }
  };
  const invalidateMaterializedSessionCapture = (sessionId: string): void => {
    materializedSessionSourceGenerations.set(
      sessionId,
      (materializedSessionSourceGenerations.get(sessionId) ?? 0) + 1,
    );
    materializedSessionCaptureFlights.delete(sessionId);
  };
  const finalizeTranscriptSnapshots = (): void => {
    if (transcriptSnapshotsDisposed) return;
    for (const key of [...transcriptSnapshots.keys()]) {
      removeTranscriptSnapshot(key);
    }
    if (transcriptSnapshotDir !== undefined) {
      fs.rmSync(transcriptSnapshotDir, { recursive: true, force: true });
      transcriptSnapshotDir = undefined;
    }
    transcriptSnapshotDiskBytes = 0;
    transcriptSnapshotFileBytes.clear();
    transcriptRevisionBySource.clear();
    transcriptSnapshotMaterializingFiles.clear();
    transcriptSnapshotIoCount = 0;
    transcriptSnapshotReaders.clear();
    deferredTranscriptSnapshotCleanup.clear();
    transcriptSnapshotsDisposed = true;
  };
  const retryDeferredTranscriptSnapshotFinalization = (
    attempt = 1,
  ): void => {
    try {
      finalizeTranscriptSnapshots();
    } catch (error: unknown) {
      process.emitWarning(
        `Deferred transcript snapshot cleanup failed: ${normalizeError(error).message}`,
        { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLEANUP_FAILED" },
      );
      if (attempt >= 3) return;
      const timer = setTimeout(
        () => retryDeferredTranscriptSnapshotFinalization(attempt + 1),
        attempt * 100,
      );
      timer.unref?.();
    }
  };
  const beginCloseTranscriptSnapshots = (): void => {
    transcriptSnapshotsClosing = true;
    clearTranscriptSnapshotLease();
    for (const flight of sessionCaptureFlights.values()) {
      flight.controller.abort();
    }
    sessionCaptureFlights.clear();
    historyTurnSource = undefined;
    clearTimeout(historyTurnSourceTimer);
    for (const flight of transcriptMaterializationFlights.values()) {
      flight.controller.abort();
    }
    transcriptMaterializationFlights.clear();
    for (const flight of materializedSessionCaptureFlights.values()) {
      flight.controller.abort();
    }
    materializedSessionCaptureFlights.clear();
    materializedSessionSourceGenerations.clear();
  };
  const disposeTranscriptSnapshots = async (): Promise<void> => {
    beginCloseTranscriptSnapshots();
    const operations = Promise.allSettled([...transcriptSnapshotOperations]);
    let drained = false;
    await Promise.race([
      operations.then(() => {
        drained = true;
      }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(
          resolve,
          RUNTIME_TRANSCRIPT_SNAPSHOT_CLOSE_DRAIN_MS,
        );
        timer.unref?.();
      }),
    ]);
    if (drained) {
      finalizeTranscriptSnapshots();
      return;
    }
    process.emitWarning(
      "Runtime closed while transcript snapshot I/O was still pending; temporary files will be cleaned after the I/O settles.",
      { code: "KODAX_TRANSCRIPT_SNAPSHOT_CLOSE_DEFERRED" },
    );
    void operations.then(() => retryDeferredTranscriptSnapshotFinalization());
  };
  registerTranscriptSnapshotCleanup(
    () => {
      closingTitles = true;
      for (const controller of activeTitleControllers.values()) controller.abort();
      activeTitleControllers.clear();
      beginCloseTranscriptSnapshots();
    },
    async () => {
      await Promise.allSettled([...activeTitleTasks]);
      await disposeTranscriptSnapshots();
    },
  );

  const captureObservationSnapshot = async (
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeSessionObservationSnapshot> => {
    const budget = createRuntimeReadBudget(options);
    for (
      let attempt = 0;
      attempt < MAX_RUNTIME_SNAPSHOT_ATTEMPTS;
      attempt += 1
    ) {
      const before = bus.currentSessionSeq(sessionId);
      const [materialized, runs, pendingPermissions] = await Promise.all([
        readMaterializedSessionCapture(sessionId, budget),
        awaitRuntimeReadOperation(() => listRuns(sessionId), budget),
        awaitRuntimeReadOperation(
          () => listPendingPermissions(sessionId),
          budget,
        ),
      ]);
      const settings = await awaitRuntimeReadOperation(
        () => settingsOwner.read(sessionId),
        budget,
      );
      const { capture, revision: transcriptRevision } = materialized;
      sessionReadOptionsFromBudget(budget);
      const after = bus.currentSessionSeq(sessionId);
      if (before !== after) continue;
      const retainedTranscript = getTranscriptSnapshot(
        sessionId,
        transcriptRevision,
      );
      if (retainedTranscript === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      const transcriptSlice = await readTranscriptSnapshot(
        retainedTranscript,
        budget,
        () => createRuntimeTranscriptSlice(retainedTranscript, budget),
      );
      return {
        runtimeId: identity.runtimeId,
        seq: after,
        transcriptRevision,
        session: toRuntimeSession(sessionId, capture.data),
        transcript: transcriptSlice,
        settings,
        runs,
        pendingPermissions,
        live: bus.projectSession(sessionId),
      };
    }
    throw createRuntimeResyncError(
      `Session ${sessionId} changed continuously while taking a snapshot`,
    );
  };

  const captureDiagnosticBoundary = async (
    input: RuntimeSessionDiagnosticsInput,
  ): Promise<RuntimeSessionDiagnosticBoundary> => {
    const budget = createRuntimeReadBudget(input);
    for (
      let attempt = 0;
      attempt < MAX_RUNTIME_SNAPSHOT_ATTEMPTS;
      attempt += 1
    ) {
      const before = bus.currentSessionSeq(input.sessionId);
      const [capture, inspectedRuns] = await Promise.all([
        readSessionCapture(input.sessionId, budget),
        awaitRuntimeReadOperation(
          () => input.runId === undefined
            ? inspectRuns(input.sessionId)
            : inspectRun(input.runId).then((run) => run === undefined ? [] : [run]),
          budget,
        ),
      ]);
      sessionReadOptionsFromBudget(budget);
      const after = bus.currentSessionSeq(input.sessionId);
      if (before !== after) continue;
      return {
        runtimeId: identity.runtimeId,
        seq: after,
        transcriptRevision: createRuntimeTranscriptRevision(capture.transcript),
        runs: inspectedRuns.filter((run) => run.sessionId === input.sessionId),
      };
    }
    throw createRuntimeResyncError(
      `Session ${input.sessionId} changed continuously while taking a diagnostic snapshot`,
    );
  };

  const mutateActiveSession = <T>(
    sessionId: string,
    mutation: (data: KodaXSessionData, ownerId?: string) => Promise<T>,
  ): Promise<T> =>
    sessionOperations.run(sessionId, async () => {
      ensureOpen();
      const data = await admission.loadExecutable(sessionId);
      try {
        return await withActorSessionFileMutation(
          sessionId,
          "mutate",
          (ownerId) => mutation(data, ownerId),
        );
      } finally {
        invalidateMaterializedSessionCapture(sessionId);
      }
    });

  function toClientLineageSummary(
    lineage: KodaXSessionLineage,
  ): ClientLineageSummary {
    return {
      activeEntryId: lineage.activeEntryId,
      entries: lineage.entries.map((entry) => ({
        id: entry.id,
        parentId: entry.parentId,
        type: entry.type,
        timestamp: entry.timestamp,
        ...(entry.type === 'message' ? { role: entry.message.role,
          preview: (typeof entry.message.content === 'string' ? entry.message.content : '[complex content]').replace(/\s+/g, ' ').slice(0, 160) }
          : 'summary' in entry && typeof entry.summary === 'string' ? { preview: entry.summary.slice(0, 160) } : {}),
        ...(entry.type === "label"
          ? {
              ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
              ...(entry.label !== undefined ? { label: entry.label } : {}),
            }
          : {}),
        ...(entry.type === "rewind_marker"
          ? {
              ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
              ...(entry.truncatedCount !== undefined ? { truncatedCount: entry.truncatedCount } : {}),
            }
          : {}),
      })),
    };
  }

  /**
   * FEATURE_298 T10: the shared derivation seam for both strategies (fork and
   * recovery seed) — the derived Session carries the source's effective
   * settings under its own id and records its provenance as a Host notice.
   */
  async function finalizeDerivedSession(
    sessionId: string,
    sourceSessionId: string,
    verb: "Forked" | "Recovered",
  ): Promise<void> {
    const settings = await settingsOwner.read(sourceSessionId);
    await protectRuntimeWorkflowProject(settings.value.executionCwd);
    persistence.saveSessionSettingsVersioned(sessionId, settings);
    const notice = await manager.appendClientNotice(sessionId, {
      content: `${verb} from session ${sourceSessionId}.`,
      source: "session-derivation",
    });
    if (notice === null) {
      throw sessionCommandError(
        "conflict",
        `Failed to record the derivation notice for ${sessionId}.`,
      );
    }
  }

  /** `conflict` names which conflict, so a client can tell it from the others under the same code. */
  function sessionCommandError<T extends "conflict" | "invalid_params">(
    code: T,
    message: string,
    conflict?: string,
  ): Error & { readonly code: T } {
    return Object.assign(new Error(message), { code, ...(conflict !== undefined ? { data: { conflict } } : {}) });
  }

  /**
   * A caller-chosen id becomes a file name and the provider-visible
   * X-Session-Id, so it must be a plain portable name. Existing ids are
   * read as stored; only new ones are checked.
   */
  function assertNewSessionId(sessionId: string): void {
    if (/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(sessionId)
      && !sessionId.startsWith("archived-")) return;
    throw sessionCommandError("invalid_params",
      'Session id must be 1-128 letters, digits, "_" or "-", not a reserved device name, and not start with "archived-".');
  }

  /**
   * Session goal commands (FEATURE_298 T32): the Host owns the lineage write,
   * serialized under the session gate so concurrent modifications keep an
   * explicit order. Goal commands never start or resurrect Runs.
   */
  const mutateGoal = <T extends KodaXGoalState | null>(
    sessionId: string,
    mutate: (lineage: KodaXSessionLineage) => {
      readonly goal: T;
      readonly lineage: KodaXSessionLineage;
    },
  ): Promise<T> =>
    mutateActiveSession(sessionId, async (data) => {
      assertSessionMutationAllowed(sessionId, sessionMutationOwner);
      if (data.lineage === undefined) {
        throw sessionCommandError(
          "conflict",
          "Session lineage is unavailable for goal commands.",
        );
      }
      const result = mutate(data.lineage);
      data.lineage = result.lineage;
      await manager.storage.save(sessionId, data);
      return result.goal;
    });

  const mutateGoalTransition = (
    sessionId: string,
    event: Extract<KodaXGoalEventType, "paused" | "resumed">,
    tokenBudget?: number,
  ): Promise<KodaXGoalState> =>
    mutateGoal(sessionId, (lineage) => {
      const plan = planGoalTransition(lineage, event, tokenBudget);
      if (!plan.ok) throw sessionCommandError("conflict", plan.message);
      return { goal: plan.goal, lineage: plan.lineage };
    });

  // An unreadable binding file must not make its parent undeletable: set it aside, report it, and remove the side Sessions it named.
  const readSideChildrenForDelete = async (parent: string) => {
    try {
      return persistence.sideChats.forParent(parent);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.sessions",
        level: "error",
        message: "Side chat bindings were unreadable and have been set aside.",
        detail: { sessionId: parent, evidence: persistence.sideChats.quarantine(parent), error },
      });
      const prefix = persistence.sideChats.idPrefix(parent);
      for (const orphan of (await manager.storage.list(undefined, { includeArchived: true })).filter(item => item.id.startsWith(prefix))) {
        await manager.storage.delete(orphan.id);
        settingsOwner.release(orphan.id);
        sessionMcpStore.remove(orphan.id);
        onSessionDeleted(orphan.id);
        removeDeletedSessionRuntimeState(orphan.id);
      }
      return [];
    }
  };

  // The binding goes even when the half-built Session cannot be removed, so the failure that led here is the one reported.
  const discardSide = async (binding: SideBinding): Promise<void> => {
    try {
      await manager.storage.delete(binding.id);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.sessions",
        level: "error",
        message: "A half-opened side chat could not be removed.",
        detail: { sessionId: binding.id, error },
      });
    }
    persistence.sideChats.remove(binding);
  };

  const deleteSession = async (sessionId: string, temporaryOnly: boolean): Promise<void> => {
    await sessionOperations.run(sessionId, async () => {
      if (!temporaryOnly) ensureOpen();
      const session = await admission.loadRequired(sessionId);
      if (temporaryOnly && session.runtimeInfo?.temporary !== true) return;
      assertSessionMutationAllowed(sessionId, sessionMutationOwner);
      const children = await readSideChildrenForDelete(sessionId);
      for (const child of children) assertSessionMutationAllowed(child.id, sessionMutationOwner);
      for (const child of children) {
        if (child.preparing) await manager.storage.delete(child.id);
        else await sideRequester.exit(() => deleteSession(child.id, false));
        persistence.sideChats.remove(child);
      }
      await sessionViews.flush(sessionId);
      await withActorSessionFileMutation(sessionId, "delete", async (ownerId) => {
        if (!ownerId) {
          throw new Error(`Actor owner is unavailable for Session deletion: ${sessionId}`);
        }
        const running = (await manager.listRunningSessions()).find(
          (instance) => instance.sessionId === sessionId,
        );
        if (running) {
          assertDeleteSucceeded(sessionId, {
            error: {
              code: "session_running",
              runningProcess: {
                pid: running.pid,
                startedAt: running.startedAt,
              },
            },
          });
        }
        await integrations.releaseSession(sessionId);
        bus.retireSessionEvents(sessionId);
        try {
          await manager.storage.deleteOwned(sessionId, ownerId);
        } catch (error: unknown) {
          if (
            isRecord(error)
            && (
              error.code === "actor_owner_conflict"
              || error.code === "actor_owner_unknown"
            )
          ) {
            throw error;
          }
          emitKodaXDiagnostic({
            source: "runtime.sessions",
            level: "error",
            message: "Owned Session deletion failed.",
            detail: { sessionId, error },
          });
          assertDeleteSucceeded(sessionId, {
            error: { code: "delete_failed" },
          });
        }
      });
      invalidateMaterializedSessionCapture(sessionId);
      settingsOwner.release(sessionId);
      sessionMcpStore.remove(sessionId);
      onSessionDeleted(sessionId);
      // After onSessionDeleted: releasing the input queue rewrites an empty pending file.
      removeDeletedSessionRuntimeState(sessionId);
    });
  };

  async function readLocatedConversationPage(
    input: RuntimeConversationHistoryPageInput, budget: RuntimeReadBudget,
  ): Promise<RuntimeConversationHistorySlice | null> {
    const { readLocatedHistoryPage } = await import('../history-turn.js');
    return readLocatedHistoryPage(input, {
      readPage: (cursor, limit) => service.conversationPage({ sessionId: input.sessionId, cursor, limit }, sessionReadOptionsFromBudget(budget)),
      readSource: async () => {
        const capture = await readSessionCapture(input.sessionId, budget);
        return hostInfrastructure.conversationHistoryFromCapture(capture, () => sessionReadOptionsFromBudget(budget));
      },
      transcriptSource: (revision, index) => {
        const snapshot = getTranscriptSnapshot(input.sessionId, revision, 'transcript');
        return snapshot ? { sourceRevision: snapshot.sourceRevision, entryId: snapshot.entries[index]?.entryId } : undefined;
      },
      readRevision: (key) => manager.storage.readConversationPageRevision(input.sessionId, key, sessionReadOptionsFromBudget(budget)),
      encode: encodeRuntimeTranscriptCursor, decode: decodeRuntimeTranscriptCursor,
      yieldControl: () => yieldToRuntimeReadBudget(budget),
      defaultLimit: DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT, maximumLimit: MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
    });
  }

  async function createSession(
    input: RuntimeCreateSessionInput,
    creationRequest?: KodaXSessionRuntimeInfo['creationRequest'],
  ): Promise<RuntimeSession> {
    if (input.sessionId !== undefined) assertNewSessionId(input.sessionId);
    if (input.agent !== undefined && typeof input.agent !== "string") {
      throw sessionCommandError("invalid_params", "agent must be the name of an installed Agent.");
    }
    const fixed = parseSessionPolicy(input.policy);
    const asAgent = input.agent === undefined ? undefined : await sessionAsInstalledAgent(configHome, input.agent, fixed);
    const policy = asAgent?.policy ?? fixed;
    const sessionId = input.sessionId ?? (await generateSessionId());
    if (creatingSessionIds.has(sessionId)) {
      throw Object.assign(new Error(`Session already exists: ${sessionId}`), {
        code: "conflict" as const,
      });
    }
    creatingSessionIds.add(sessionId);
    let ownsSessionResources = false;
    let ownsSessionMcpConfig = false;
    try {
      if (input.sessionId !== undefined && (await manager.loadSession(sessionId)) !== null) {
        throw Object.assign(
          new Error(`Session already exists: ${sessionId}`),
          {
            code: "conflict" as const,
          },
        );
      }
      const projectPath = path.resolve(input.projectPath || input.gitRoot || process.cwd());
      const gitRoot = input.gitRoot
        ? path.resolve(input.gitRoot)
        : projectPath;
      const runtimeInfo = buildSessionRuntimeInfo(
        input,
        projectPath,
        gitRoot,
      );
      const explicitTitle = input.title !== undefined && input.title.trim().length > 0;
      const data: KodaXSessionData = {
        messages: [],
        title: input.title ?? "",
        gitRoot: gitRoot ?? "",
        ...(input.tag !== undefined ? { tag: input.tag } : {}),
        runtimeInfo: {
          ...runtimeInfo,
          workModeLocked: false,
          ...(explicitTitle ? { titleSource: "custom" as const } : {}),
          ...(creationRequest !== undefined ? { creationRequest } : {}),
          ...(policy !== undefined ? { policy: { ...policy } } : {}),
        },
        scope: "user",
      };
      const sessionWorkspaceRoot = projectPath ?? gitRoot ?? process.cwd();
      await protectRuntimeWorkflowProject(sessionWorkspaceRoot);
      if (gitRoot !== sessionWorkspaceRoot) await protectRuntimeWorkflowProject(gitRoot);
      await integrations.createSession(sessionId, sessionWorkspaceRoot, input.mcpServers);
      ownsSessionResources = true;
      if (
        input.mcpServers !== undefined
        && Object.keys(input.mcpServers).length > 0
      ) {
        sessionMcpStore.persist(
          sessionId,
          sessionWorkspaceRoot,
          input.mcpServers,
        );
        ownsSessionMcpConfig = true;
      }
      bus.prepareSessionEvents(sessionId);
      if (input.draft === true) {
        await manager.storage.createDraft(sessionId, data);
      } else if (input.sessionId === undefined) {
        await manager.storage.createGenerated(sessionId, data);
      } else {
        await manager.storage.save(sessionId, data);
      }
      await settingsOwner.read(sessionId);
      // The Session starts on the model its Agent asks for. That is a setting, so a person may change it later.
      if (asAgent !== undefined && Object.keys(asAgent.settings).length > 0) {
        await settingsOwner.update(sessionId, canonicalizeRuntimeSessionSettingsPatch(asAgent.settings), undefined, () => undefined);
      }
      // A draft is not saved yet, so the storage knows no time for it.
      const session = toRuntimeSession(
        sessionId,
        data,
        manager.storage.knownCreatedAt(sessionId) ?? new Date().toISOString(),
      );
      bus.emit("session.created", session, { sessionId, runId: sessionId });
      return session;
    } catch (error: unknown) {
      const cleanupErrors: unknown[] = [];
      if (ownsSessionResources) {
        try { await integrations.releaseSession(sessionId); }
        catch (cleanupError: unknown) { cleanupErrors.push(cleanupError); }
      }
      if (ownsSessionMcpConfig) {
        try { sessionMcpStore.remove(sessionId); }
        catch (cleanupError: unknown) { cleanupErrors.push(cleanupError); }
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Session creation and cleanup failed.');
      throw error;
    } finally {
      creatingSessionIds.delete(sessionId);
    }
  }

  type SessionCreationRequest = NonNullable<KodaXSessionRuntimeInfo["creationRequest"]>;

  /**
   * The id of a Session a request makes follows from the requestId, so the
   * request sent again meets the Session it made the first time, in this Host
   * process or a later one.
   */
  async function sessionMadeOnce<Made extends RuntimeSession | null>(
    method: "session.create" | "session.fork" | "session.recover",
    requestId: string,
    content: unknown,
    make: (sessionId: string, creationRequest: SessionCreationRequest) => Promise<Made>,
  ): Promise<Made | RuntimeSession> {
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 512) {
      throw sessionCommandError("invalid_params", "requestId must be 1-512 characters.");
    }
    const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
    const creationRequest = { requestId, digest: digest(canonicalJson(content)) };
    const sessionId = digest(`${method}:${requestId}`).slice(0, 32);
    return sessionOperations.run(sessionId, async () => {
      const existing = await manager.loadSession(sessionId);
      if (existing === null) return make(sessionId, creationRequest);
      const made = existing.runtimeInfo?.creationRequest;
      if (made?.requestId !== requestId || made.digest !== creationRequest.digest) {
        throw sessionCommandError("conflict", "This requestId already created a Session from a different request.");
      }
      return service.load(sessionId);
    });
  }

  async function createRequestedSession(input: RuntimeCreateSessionInput, requestId: string): Promise<RuntimeSession> {
    if (input.sessionId !== undefined) {
      throw sessionCommandError("invalid_params", "A requestId chooses the Session id; send only one of them.");
    }
    const { requestId: _requestId, ...content } = input;
    return sessionMadeOnce("session.create", requestId, content,
      (sessionId, creationRequest) => createSession({ ...content, sessionId }, creationRequest));
  }

  /**
   * A Session made from another runs as its source does. The request that
   * made it is its own: the one that made its source stays with the source.
   */
  function inheritedRuntimeInfo(
    source: KodaXSessionRuntimeInfo | undefined,
    creationRequest: SessionCreationRequest | undefined,
  ): KodaXSessionRuntimeInfo | undefined {
    if (source === undefined && creationRequest === undefined) return undefined;
    const { creationRequest: _sourceRequest, ...inherited } = source ?? {};
    return { ...inherited, ...(creationRequest !== undefined ? { creationRequest } : {}) };
  }

  async function forkSession(
    input: RuntimeForkSessionInput,
    creationRequest?: SessionCreationRequest,
  ): Promise<RuntimeSession | null> {
    if (isSideId(input.sessionId)) throw sessionCommandError("conflict", "A side conversation cannot be forked.");
    if (input.newSessionId !== undefined) {
      assertNewSessionId(input.newSessionId);
      // A fork is written whole. Written over a Session that exists, it would replace that Session's conversation.
      if ((await manager.loadSession(input.newSessionId)) !== null) {
        throw sessionCommandError("conflict", `Session already exists: ${input.newSessionId}`);
      }
    }
    if (input.turn) {
      if (input.historyBoundary !== undefined || input.selector !== undefined) throw Object.assign(new Error('Conflicting turn selectors.'), { code: 'invalid_params' });
      input = { ...input, historyBoundary: runtimeTurnBoundary(input.sessionId, input.turn, input.before) };
    }
    if (input.before === true && input.historyBoundary === undefined) {
      throw Object.assign(new Error('Fork before requires a canonical history boundary.'), { code: 'invalid_params' as const });
    }
    // FEATURE_298 T10: derivation reads the source while it is idle, so an
    // active run is an explicit conflict instead of a torn history copy.
    assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
    if (input.selector !== undefined && input.historyBoundary !== undefined) {
      throw new Error("fork accepts either selector or historyBoundary, not both");
    }
    await sessionViews.flush(input.sessionId);
    const source = await admission.loadRequired(input.sessionId);
    let forked: Awaited<ReturnType<SessionManager["forkSession"]>>;
    try {
      forked = input.historyBoundary === undefined
        ? await manager.forkSession(input.sessionId, {
            ...(input.selector !== undefined ? { selector: input.selector } : {}),
            ...(input.newSessionId !== undefined
              ? { sessionId: input.newSessionId }
              : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(creationRequest !== undefined ? { creationRequest } : {}),
          })
        : await manager.storage.fork(
            input.sessionId,
            input.historyBoundary.entryId,
            {
              ...(input.newSessionId !== undefined
                ? { sessionId: input.newSessionId }
                : {}),
              ...(input.title !== undefined ? { title: input.title } : {}),
              historyBoundary: {
                sourceRevision: input.historyBoundary.sourceRevision,
                startEntryId: input.historyBoundary.startEntryId,
                kind: input.historyBoundary.kind,
              },
              ...(input.before === true ? { before: true } : {}),
              ...(creationRequest !== undefined ? { creationRequest } : {}),
            },
          );
    } catch (error: unknown) {
      throw normalizeConversationBoundaryMutationError(error);
    }
    if (!forked && input.historyBoundary !== undefined) return null;
    if (!forked && input.selector !== undefined) {
      throw sessionCommandError(
        "conflict",
        `No lineage entry matches '${input.selector}'.`,
        "entry_not_found",
      );
    }
    if (!forked) {
      const sessionId = input.newSessionId ?? (await generateSessionId());
      const data: KodaXSessionData = {
        ...source,
        title: input.title ?? source.title,
        messages: source.messages.map(cloneMessage),
        runtimeInfo: inheritedRuntimeInfo(source.runtimeInfo, creationRequest),
        actorSnapshot: undefined,
      };
      await manager.storage.save(sessionId, data);
      const session = toRuntimeSession(sessionId, data);
      bus.emit("session.created", session, { sessionId, runId: sessionId });
      await finalizeDerivedSession(sessionId, input.sessionId, "Forked");
      return session;
    }
    const session = toRuntimeSession(forked.sessionId, forked.data);
    bus.emit("session.created", session, {
      sessionId: forked.sessionId,
      runId: forked.sessionId,
    });
    await finalizeDerivedSession(forked.sessionId, input.sessionId, "Forked");
    return session;
  }

  async function recoverSession(
    input: RuntimeRecoverSessionInput,
    made?: { readonly sessionId: string; readonly creationRequest: SessionCreationRequest },
  ): Promise<RuntimeSession> {
    if (isSideId(input.sessionId)) throw sessionCommandError("conflict", "Side conversations resume through openSide.");
    assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
    await sessionViews.flush(input.sessionId);
    const source = await admission.loadRequired(input.sessionId);
    if (source.messages.length === 0) {
      throw sessionCommandError(
        "conflict",
        "Session has no conversation to recover from.",
      );
    }
    // Deterministic seed (no LLM call): prior summaries plus bounded recent
    // user/assistant/tool facts, as one synthetic system memory.
    const seed = buildRecoverySeed({
      sourceSessionId: input.sessionId,
      messages: source.messages,
      ...(source.lineage !== undefined ? { lineage: source.lineage } : {}),
      ...(source.artifactLedger !== undefined
        ? { artifactLedger: source.artifactLedger }
        : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    const sessionId = made?.sessionId ?? (await generateSessionId());
    const data: KodaXSessionData = {
      ...source,
      title: input.title ?? seed.title,
      messages: seed.messages,
      lineage: createSessionLineage(seed.messages),
      runtimeInfo: inheritedRuntimeInfo(source.runtimeInfo, made?.creationRequest),
      // The recovered session starts clean: no actor snapshot, UI log, or
      // extension/error state carried over from the source.
      actorSnapshot: undefined,
      uiHistory: undefined,
      extensionState: undefined,
      extensionRecords: undefined,
      errorMetadata: undefined,
    };
    await manager.storage.save(sessionId, data);
    const session = toRuntimeSession(sessionId, data);
    bus.emit("session.created", session, { sessionId, runId: sessionId });
    await finalizeDerivedSession(sessionId, input.sessionId, "Recovered");
    return session;
  }

  const service: RuntimeSessionService
    & {
      deleteTemporary(sessionId: string): Promise<void>;
      scheduleAutoTitle(sessionId: string, userText: string): void;
    } = {
    cancel,
    stopBackground,
    chargeGoal,
    schedules,
    async create(input = {}) {
      ensureOpen();
      admission.assertCreate(input);
      return input.requestId === undefined ? createSession(input) : createRequestedSession(input, input.requestId);
    },

    async promote(input) {
      const request = structuredClone(input);
      await sessionOperations.run(request.sessionId, async () => {
        ensureOpen();
        const current = await admission.loadRequired(request.sessionId);
        if (current.runtimeInfo?.sessionPromotion?.sessionId === request.sessionId) {
          promoteSessionMetadata(request.sessionId, current, request);
          return;
        }
        assertSessionMutationAllowed(request.sessionId, sessionMutationOwner);
        if (await manager.storage.isArchived(request.sessionId)) throw createSessionArchivedError(request.sessionId);
        await withActorSessionFileMutation(request.sessionId, 'mutate', async ownerId => {
          if (!await manager.storage.promoteOwned(request.sessionId, ownerId, request)) throw new Error('Session no longer exists.');
        });
        invalidateMaterializedSessionCapture(request.sessionId);
        cancelPromptCacheWarming(request.sessionId);
      });
      sessionViews.changed(request.sessionId, true);
      sessionListChanged();
      return { requestId: request.requestId, session: await service.load(request.sessionId) };
    },

    async updatePolicy(input) {
      const policy = parseSessionPolicy(input.policy);
      const mutate = manager.storage.mutateRuntimeInfo;
      if (mutate === undefined) throw new Error('Session storage cannot replace the Session policy.');
      await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(input.sessionId);
        // A Run already working keeps the policy it was admitted with; the next one reads this.
        const found = await mutate.call(manager.storage, input.sessionId, ({ policy: _replaced, ...rest } = {}) => (
          policy === undefined ? rest : { ...rest, policy: { ...policy } }
        ));
        if (!found) throw new Error(`Session not found while replacing its policy: ${input.sessionId}`);
      });
      sessionViews.changed(input.sessionId, true);
      return service.load(input.sessionId);
    },

    async readPromotion(sessionId, requestId) {
      ensureOpen();
      const data = await admission.loadRequired(sessionId);
      if (data.runtimeInfo?.sessionPromotion?.sessionId !== sessionId || data.runtimeInfo.sessionPromotion.requestId !== requestId) return null;
      return { requestId, session: await service.load(sessionId) };
    },

    async load(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
      const data = await admission.loadRequired(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
      return recoveries.attach(attachLastRun({ ...toRuntimeSession(sessionId, data),
        ...(await manager.storage.isArchived(sessionId) ? { archived: true } : {}) }));
    },

    async list(filter) {
      ensureOpen();
      admission.assertFilter(filter);
      const { includeTemporary, ...sessionFilter } = filter ?? {};
      const summaries = await manager.listSessions({ ...sessionFilter, limit: Number.MAX_SAFE_INTEGER });
      return summaries
        .filter(summary => admission.admitsSummary(summary)
          && !isSideId(summary.id)
          && (includeTemporary === true || summary.runtimeInfo?.temporary !== true))
        .slice(0, filter?.limit ?? 50)
        .map(summary => recoveries.attach(attachLastRun(toRuntimeSessionSummary(summary))));
    },

    async status(sessionId) {
      ensureOpen();
      await admission.loadRequired(sessionId);
      const runs = await listRuns(sessionId);
      const run = authoritativeSessionRun(runs);
      return {
        sessionId,
        runtimeId: identity.runtimeId,
        observedAt: new Date().toISOString(),
        phase: run?.phase ?? "idle",
        ...(run !== undefined ? { runId: run.runId } : {}),
      };
    },

    async transcript(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      return structuredClone(
        (await readSessionCapture(sessionId, budget)).transcript,
      );
    },

    async transcriptPage(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const cursorRevision =
        input.cursor === undefined
          ? undefined
          : decodeRuntimeTranscriptCursor(input.cursor).revision;
      if (cursorRevision !== undefined) {
        const snapshot = getTranscriptSnapshot(
          input.sessionId,
          cursorRevision,
        );
        if (snapshot === undefined) {
          throw createRuntimeResyncError(
            "Transcript snapshot is no longer retained; request a fresh boundary",
          );
        }
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeTranscriptSlice(
            snapshot,
            budget,
            input.cursor,
            input.limit,
          ),
        );
      }
      const materialized = await readMaterializedSessionCapture(
        input.sessionId,
        budget,
      );
      const capture = materialized.capture;
      const transcript = capture.transcript;
      const revision = materialized.revision;
      const retained = getTranscriptSnapshot(input.sessionId, revision);
      if (retained === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        retained,
        budget,
        () => createRuntimeTranscriptSlice(
          retained,
          budget,
          undefined,
          input.limit,
        ),
      );
    },

    async transcriptEntryChunk(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const transcript = getTranscriptSnapshot(
        input.sessionId,
        input.revision,
      );
      if (transcript === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        transcript,
        budget,
        () => createRuntimeTranscriptEntryChunkFromSnapshot(
          input,
          transcript,
          budget,
        ),
      );
    },

    async transcriptSearch(input, options) {
      ensureOpen();
      validateSessionHistorySearchQuery(input.query);
      const budget = createRuntimeReadBudget(options);
      const materialized = await readMaterializedSessionCapture(
        input.sessionId,
        budget,
      );
      const capture = materialized.capture;
      const transcript = capture.transcript;
      const revision = materialized.revision;
      await yieldToRuntimeReadBudget(budget);
      const lineage = materialized.lineage;
      const search = await searchSessionHistoryCooperatively(
        lineage,
        {
          query: input.query,
          limit: input.limit,
          role: input.role,
          scope: input.scope,
        },
        {
          revision,
          checkpoint() {
            sessionReadOptionsFromBudget(budget);
          },
          yieldControl() {
            return yieldToRuntimeReadBudget(budget);
          },
        },
      );
      sessionReadOptionsFromBudget(budget);
      const entryIndexById = new Map<string, number>();
      for (
        let entryIndex = 0;
        entryIndex < materialized.transcriptEntries.length;
        entryIndex += 1
      ) {
        if (entryIndex % 256 === 0) {
          await yieldToRuntimeReadBudget(budget);
        }
        const entryId = materialized.transcriptEntries[entryIndex]?.entryId;
        if (entryId !== undefined) entryIndexById.set(entryId, entryIndex);
      }
      sessionReadOptionsFromBudget(budget);
      const hits = search.hits.flatMap((hit): RuntimeTranscriptSearchHit[] => {
        const entryIndex = entryIndexById.get(hit.entryId);
        return entryIndex === undefined ? [] : [{ ...hit, entryIndex }];
      });
      sessionReadOptionsFromBudget(budget);
      return {
        revision,
        hits,
      };
    },

    async conversation(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      const capture = await readSessionCapture(sessionId, budget);
      sessionReadOptionsFromBudget(budget);
      const history = hostInfrastructure.conversationHistoryFromCapture(
        capture,
        () => sessionReadOptionsFromBudget(budget),
      );
      await yieldToRuntimeReadBudget(budget);
      const revision = createRuntimeConversationHistoryRevision(history);
      sessionReadOptionsFromBudget(budget);
      const result = structuredClone({ ...history, revision });
      sessionReadOptionsFromBudget(budget);
      return result;
    },

    async conversationPage(input, options) {
      ensureOpen();
      if (input.around !== undefined && input.cursor !== undefined) throw Object.assign(new Error('Use either around or cursor.'), { code: 'invalid_params' });
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      if (input.around || input.cursor?.startsWith("newer.")) {
        return readLocatedConversationPage(input, budget);
      }
      const limit = input.limit ?? DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT;
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new Error("transcript page limit must be a positive safe integer");
      }
      const normalizedLimit = Math.min(limit, MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT);
      const parsedCursor = input.cursor === undefined
        ? undefined
        : decodeRuntimeTranscriptCursor(input.cursor);
      // A newest page needs the same Host checkpoint boundary as a fresh capture;
      // an older cached page reads the immutable prefix its revision witnesses.
      if (parsedCursor?.kind !== "conversation_cache_page") {
        await awaitRuntimeReadOperation(() => sessionViews.flush(input.sessionId), budget);
      }
      if (
        parsedCursor === undefined
        || parsedCursor.kind === "conversation_cache_page"
      ) {
        try {
          const prepared = await manager.storage.readConversationPageCache(
            input.sessionId,
            {
              ...(parsedCursor?.kind === "conversation_cache_page"
                ? {
                    expectedRevision: parsedCursor.revision,
                    end: parsedCursor.end,
                  }
                : {}),
              limit: normalizedLimit,
              maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
              maxInlineEntryBytes: MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
              reservedBytes: 0,
              authorize: (identity) => admission.assertCachedIdentity(
                input.sessionId,
                identity,
              ),
            },
            sessionReadOptionsFromBudget(budget),
          );
          if (prepared !== null) {
            return toRuntimeConversationPage(prepared);
          }
        } catch (error: unknown) {
          if (error instanceof hostInfrastructure.ConversationPageCacheCapacityError) {
            throw createRuntimeHistoryPageCapacityError();
          }
          if (
            error instanceof hostInfrastructure.SessionReadError
            && error.code === "data_changed"
          ) {
            throw createSessionReadResyncError(error);
          }
          throw error;
        }
      }
      const cursorRevision = parsedCursor === undefined
        ? undefined
        : parsedCursor.revision;
      if (cursorRevision !== undefined) {
        const snapshot = getTranscriptSnapshot(
          input.sessionId,
          cursorRevision,
          "conversation",
        );
        if (snapshot === undefined) {
          throw createRuntimeResyncError(
            "Conversation snapshot is no longer retained; request a fresh boundary",
          );
        }
        await assertConversationSnapshotCurrent(input.sessionId, snapshot, budget);
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeConversationHistorySlice(
            snapshot,
            budget,
            input.cursor,
            input.limit,
          ),
        );
      }
      const capture = await readSessionCapture(input.sessionId, budget);
      sessionReadOptionsFromBudget(budget);
      const history = hostInfrastructure.conversationHistoryFromCapture(
        capture,
        () => sessionReadOptionsFromBudget(budget),
      );
      if (capture.transcript.lineage !== undefined) {
        try {
          await manager.storage.prepareConversationPageCache(
            input.sessionId,
            history,
            capture.transcript.lineage,
            capture.data.runtimeInfo,
            capture.boundaryRevision,
            capture.sourceRevisionState,
            sessionReadOptionsFromBudget(budget),
          );
          const prepared = await manager.storage.readConversationPageCache(
            input.sessionId,
            {
              limit: normalizedLimit,
              maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
              maxInlineEntryBytes: MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
              reservedBytes: 0,
              authorize: (identity) => admission.assertCachedIdentity(
                input.sessionId,
                identity,
              ),
            },
            sessionReadOptionsFromBudget(budget),
          );
          if (prepared !== null) return toRuntimeConversationPage(prepared);
        } catch (error: unknown) {
          if (error instanceof hostInfrastructure.ConversationPageCacheCapacityError) {
            throw createRuntimeHistoryPageCapacityError();
          }
          if (
            error instanceof hostInfrastructure.SessionReadError
            && error.code === "data_changed"
          ) {
            throw createSessionReadResyncError(error);
          }
          process.emitWarning(
            `Unable to prepare bounded Conversation pages: ${normalizeError(error).message}`,
            { code: "KODAX_CONVERSATION_PAGE_CACHE_FAILED" },
          );
        }
      }
      const metadata: RuntimeConversationSnapshotMetadata = {
        sourceRevision: history.sourceRevision,
        status: history.status,
        issues: history.issues,
        boundaryRevision: capture.boundaryRevision,
      };
      const revision = await rememberTranscriptSnapshot(
        input.sessionId,
        history.entries,
        history.sourceRevision,
        budget,
        "conversation",
        runtimeConversationRevisionContext(history),
        metadata,
      );
      const retained = getTranscriptSnapshot(
        input.sessionId,
        revision,
        "conversation",
      );
      if (retained === undefined) {
        throw createRuntimeResyncError(
          "Conversation snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        retained,
        budget,
        () => createRuntimeConversationHistorySlice(
          retained,
          budget,
          undefined,
          input.limit,
        ),
      );
    },

    async conversationEntryChunk(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      if (!Number.isSafeInteger(input.entryIndex) || input.entryIndex < 0) {
        throw new Error(`Transcript entry index is out of range: ${input.entryIndex}`);
      }
      const snapshot = getTranscriptSnapshot(
        input.sessionId,
        input.revision,
        "conversation",
      );
      if (snapshot !== undefined) {
        // A cached chunk reads its revision's immutable prefix; only a snapshot needs the checkpoint.
        await awaitRuntimeReadOperation(() => sessionViews.flush(input.sessionId), budget);
        await assertConversationSnapshotCurrent(input.sessionId, snapshot, budget);
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeConversationEntryChunkFromSnapshot(
            input,
            snapshot,
            budget,
          ),
        );
      }
      let offset = 0;
      if (input.cursor !== undefined) {
        const parsed = decodeRuntimeTranscriptCursor(input.cursor);
        if (
          parsed.kind !== "entry"
          || parsed.view !== "conversation"
          || parsed.revision !== input.revision
          || parsed.entryIndex !== input.entryIndex
        ) {
          throw createRuntimeResyncError("Conversation entry cursor is stale");
        }
        offset = parsed.offset;
      }
      try {
        const prepared = await manager.storage.readConversationPageCacheChunk(
          input.sessionId,
          {
            revision: input.revision,
            entryIndex: input.entryIndex,
            offset,
            authorize: (identity) => admission.assertCachedIdentity(
              input.sessionId,
              identity,
            ),
          },
          sessionReadOptionsFromBudget(budget),
        );
        if (prepared !== null) {
          const hasMore = prepared.nextOffset !== undefined;
          return {
            revision: prepared.revision,
            entryIndex: prepared.entryIndex,
            ...(prepared.boundaryId !== undefined
              ? { boundaryId: prepared.boundaryId }
              : {}),
            encoding: "base64-json",
            data: prepared.data.toString("base64"),
            hasMore,
            ...(prepared.nextOffset !== undefined
              ? {
                  nextCursor: encodeRuntimeTranscriptCursor({
                    kind: "entry",
                    view: "conversation",
                    revision: prepared.revision,
                    entryIndex: prepared.entryIndex,
                    offset: prepared.nextOffset,
                  }),
                }
              : {}),
          };
        }
      } catch (error: unknown) {
        if (
          error instanceof hostInfrastructure.SessionReadError
          && error.code === "data_changed"
        ) {
          throw createSessionReadResyncError(error);
        }
        throw error;
      }
      throw createRuntimeResyncError(
        "Conversation snapshot is no longer retained; request a fresh boundary",
      );
    },

    observeView(sessionId, listener, options) {
      ensureOpen();
      return sessionViews.observe(sessionId, listener, options);
    },
    async readViewItem(sessionId, itemId, options) {
      ensureOpen();
      if (itemId.startsWith(`${sessionId}:history:`) || itemId.startsWith(`${sessionId}:transcript:`)) {
        // Legacy view identities also use :history:. The view owner must get
        // the first chance before interpreting the ID as an opaque page reference.
        return await sessionViews.readItem(sessionId, itemId, options)
          ?? service.readHistoryEntry(sessionId, itemId, options);
      }
      return sessionViews.readItem(sessionId, itemId, options);
    },
    async readHistory(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const { readHistoryPageWithBoundaryRetry, projectConversationHistoryPage } = await import('../client-history.js');
      // Transient boundary misses retry once for fresh reads; stale cursors
      // reject with resync_required for the caller to restart (see helper).
      const page = await readHistoryPageWithBoundaryRetry(
        () => service.conversationPage({
          sessionId,
          ...(options?.around ? {around: options.around} : {}),
          ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        }, sessionReadOptionsFromBudget(budget)),
        { ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}), ...(options?.around ? { around: options.around } : {}) },
      );
      if (page === null) {
        throw Object.assign(
          new Error(`Conversation history is unavailable for Session ${sessionId}.`),
          { code: "not_found" as const },
        );
      }
      const result = await projectConversationHistoryPage(sessionId, page,
        (input) => service.conversationEntryChunk(input, sessionReadOptionsFromBudget(budget)), emitKodaXDiagnostic);
      sessionReadOptionsFromBudget(budget);
      return result;
    },
    async resolveHistoryTurn(sessionId, selector, options) {
      ensureOpen();
      try {
        const { resolveHistoryTurnAtSnapshot } = await import('../history-turn.js');
        const budget = createRuntimeReadBudget(options);
        await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
        let saved = historyTurnSource;
        if (saved?.sessionId === sessionId) {
          const boundary = await manager.storage.readConversationPageBoundary(sessionId, sessionReadOptionsFromBudget(budget));
          if (boundary) admission.assertCachedIdentity(sessionId, boundary.admission);
          if (!boundary || boundary.boundaryRevision !== saved.boundaryRevision) saved = undefined;
        } else saved = undefined;
        if (!saved) {
          historyTurnSource = undefined;
          clearTimeout(historyTurnSourceTimer);
          const capture = await readSessionCapture(sessionId, budget);
          const history = hostInfrastructure.conversationHistoryFromCapture(capture, () => sessionReadOptionsFromBudget(budget));
          saved = { sessionId, history, boundaryRevision: capture.boundaryRevision,
            expectedHead: capture.transcript.lineage?.activeEntryId ?? null };
          if (capture.sourceRevisionState.files.reduce((bytes, file) => bytes + file.byteLength, 0)
            <= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES) {
            historyTurnSource = saved;
            historyTurnSourceTimer = setTimeout(() => { historyTurnSource = undefined; }, RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS);
            historyTurnSourceTimer.unref?.();
          }
        }
        const source = saved;
        const { history, expectedHead } = source;
        return await resolveHistoryTurnAtSnapshot({ sessionId, history, selector,
          conversationRevision: async () => {
            if (source.revision !== undefined) return source.revision;
            let chain = hostInfrastructure.emptyConversationEntryChain();
            for (let start = 0; start < history.entries.length; start += MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES) {
              await yieldToRuntimeReadBudget(budget);
              chain = hostInfrastructure.extendConversationEntryChain(chain, history.entries.slice(start, start + MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES));
            }
            const revision = hostInfrastructure.createSessionConversationHistoryRevision(history, chain);
            await yieldToRuntimeReadBudget(budget);
            source.revision = revision;
            return revision;
          },
          expectedHead,
          ...(selector.kind === 'item' && selector.source === 'view'
            ? { viewItem: await sessionViews.committedItem(sessionId, selector.itemId) } : {}),
          transcriptSource: (revision, index) => {
            const snapshot = getTranscriptSnapshot(sessionId, revision, 'transcript');
            return snapshot ? { sourceRevision: snapshot.sourceRevision, entryId: snapshot.entries[index]?.entryId } : undefined;
          },
          readRevision: (key) => manager.storage.readConversationPageRevision(sessionId, key, sessionReadOptionsFromBudget(budget)),
          checkpoint: () => yieldToRuntimeReadBudget(budget) });
      } catch (error: unknown) {
        if (isTransientConversationBoundaryError(error)) {
          if (isRecord(error) && isRecord(error.data) && typeof error.data.reason === 'string') throw error;
          if (error instanceof hostInfrastructure.SessionReadError) throw createSessionReadResyncError(error);
          throw createRuntimeResyncError(normalizeError(error).message);
        }
        throw error;
      }
    },
    async readHistoryEntry(sessionId, itemId, options) {
      ensureOpen();
      const { readConversationHistoryEntry } = await import('../client-history.js');
      const transcript = itemId.startsWith(`${sessionId}:transcript:`);
      return readConversationHistoryEntry(
        sessionId,
        itemId,
        (input) => transcript ? service.transcriptEntryChunk(input) : service.conversationEntryChunk(input),
        options,
        transcript ? 'transcript' : 'history',
        emitKodaXDiagnostic,
      );
    },
    async searchHistory(sessionId, input) {
      ensureOpen();
      const result = await service.transcriptSearch({
        sessionId,
        query: input.query,
        scope: input.scope ?? 'all',
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
      });
      if (result === null) throw createRuntimeResyncError('Transcript search boundary is no longer retained; retry.');
      const { transcriptEntryItemId } = await import('../client-history.js');
      return {
        revision: result.revision,
        hits: result.hits.map((hit) => ({
          itemId: transcriptEntryItemId(sessionId, result.revision, hit.entryIndex),
          entryIndex: hit.entryIndex,
          role: hit.role === 'user' ? ('user' as const) : ('assistant' as const),
          ...(hit.timestamp !== undefined ? { timestamp: hit.timestamp } : {}),
          snippet: hit.snippet,
        })),
      };
    },
    async observe(sessionId, listener, options) {
      ensureOpen();
      const pending: RuntimeEvent[] = [];
      let lastSeq: number | undefined;
      let closed = false;
      let live = false;
      let overflowed = false;
      let invalidated = false;
      let resolveInvalidated:
        | ((value: RuntimeObservationInvalidation) => void)
        | undefined;
      let runtimeCloseSubscription: RuntimeSubscription | undefined;
      let runtimeInvalidationSubscription: RuntimeSubscription | undefined;
      const invalidation = new Promise<RuntimeObservationInvalidation>(
        (resolve) => {
          resolveInvalidated = resolve;
        },
      );
      const invalidate = (
        reason: RuntimeObservationInvalidation["reason"],
        message: string,
      ): void => {
        if (closed || invalidated) return;
        invalidated = true;
        subscription.close();
        runtimeCloseSubscription?.close();
        runtimeInvalidationSubscription?.close();
        resolveInvalidated?.({
          code: "observation_invalidated",
          reason,
          runtimeId: identity.runtimeId,
          message,
        });
      };
      const deliver = (event: RuntimeEvent): void => {
        if (closed || invalidated) return;
        if (lastSeq !== undefined) {
          if (event.seq < lastSeq) {
            if (!live) return;
            invalidate(
              "event_order",
              `Session observation event order regressed from ${lastSeq} to ${event.seq}.`,
            );
            return;
          }
          if (event.seq === lastSeq) return;
        }
        lastSeq = event.seq;
        emit(event);
      };
      // Handoff events were published while the snapshot materialized, so the
      // snapshot's seq may already be at or past them. Snapshot consumers keep
      // the dedupe (the snapshot already reflects those events); event-stream
      // observers never read the snapshot and receive every handoff event.
      const deliverHandoff = (event: RuntimeEvent): void => {
        if (closed || invalidated) return;
        if (options?.deliverHandoffEvents !== true) {
          deliver(event);
          return;
        }
        if (lastSeq === undefined || event.seq > lastSeq) lastSeq = event.seq;
        emit(event);
      };
      const emit = (event: RuntimeEvent): void => {
        try {
          listener(event);
        } catch (error: unknown) {
          emitKodaXDiagnostic({
            source: "runtime.sessions.observe",
            level: "error",
            message: `Session observation listener failed for ${event.type}`,
            detail: normalizeError(error),
          });
          invalidate(
            "delivery_failed",
            `Session observation listener failed while delivering ${event.type}; discard local state and resync.`,
          );
        }
      };
      const subscription = bus.service.subscribe({ sessionId }, (event) => {
        if (!live) {
          if (pending.length >= MAX_RUNTIME_OBSERVATION_HANDOFF_EVENTS) {
            overflowed = true;
            invalidate(
              "event_overflow",
              "Session observation handoff overflowed; acquire a fresh snapshot.",
            );
            return;
          }
          pending.push(event);
        } else {
          deliver(event);
        }
      });
      runtimeCloseSubscription = bus.subscribeClose(() => {
        invalidate(
          "runtime_changed",
          "Runtime closed; discard the observation and resync after reconnecting.",
        );
      });
      runtimeInvalidationSubscription = bus.subscribeSessionInvalidation(
        sessionId,
        (message, reason) => invalidate(reason, message),
      );
      try {
        const snapshot = await captureObservationSnapshot(sessionId, options);
        if (overflowed) {
          throw createRuntimeResyncError(
            "Session observation handoff overflowed; acquire a fresh snapshot",
          );
        }
        lastSeq = snapshot.seq;
        const observation: RuntimeSessionObservation = {
          snapshot,
          invalidated: invalidation,
          close() {
            if (closed) return;
            closed = true;
            pending.length = 0;
            subscription.close();
            runtimeCloseSubscription?.close();
            runtimeInvalidationSubscription?.close();
          },
        };
        queueMicrotask(() => queueMicrotask(() => {
          if (closed || invalidated) return;
          while (pending.length > 0) {
            const batch = pending
              .splice(0)
              .sort((left, right) => left.seq - right.seq);
            for (const event of batch) deliverHandoff(event);
          }
          live = true;
        }));
        return observation;
      } catch (error: unknown) {
        closed = true;
        subscription.close();
        runtimeCloseSubscription?.close();
        runtimeInvalidationSubscription?.close();
        throw error;
      }
    },

    async diagnostics(input) {
      ensureOpen();
      const captureStartedAt = new Date().toISOString();
      const boundary = await captureDiagnosticBoundary(input);
      return createRuntimeSessionDiagnosticsRecord(
        identity,
        input,
        boundary,
        captureStartedAt,
      );
    },

    async openSide(parent) {
      ensureOpen();
      return sessionOperations.run(parent, async () => {
        if (isSideId(parent)) throw sessionCommandError("conflict", "A side chat cannot open another side chat.");
        const capture = await readSessionCapture(parent, createRuntimeReadBudget(undefined));
        const source = { ...capture.data, lineage: capture.transcript.lineage };
        if (await manager.storage.isArchived(parent)) throw createSessionArchivedError(parent);
        const branch = sideBranch(source.lineage);
        // Opening is serialized by the parent's gate, so a preparing binding found here is a crash leftover of any owner or branch.
        for (const stale of persistence.sideChats.forParent(parent).filter(binding => binding.preparing)) await discardSide(stale);
        const existing = persistence.sideChats.forParent(parent).find(binding => binding.branch === branch
          && sameRequester({ principalId: binding.owner, subject: binding.ownerSubject }, sideRequester.getStore()));
        if (existing) return toRuntimeSession(existing.id, await admission.loadExecutable(existing.id));
        const side = persistence.sideChats.allocate(parent, branch, null);
        persistence.sideChats.save({ ...side, preparing: true });
        try {
          side.boundary = await manager.storage.saveSideSnapshot(parent, side.id, source);
          const settings = await settingsOwner.read(parent);
          const { agentMode: _parentMode, ...sideSettings } = settings.value;
          // A side chat answers one question on the coding surface and makes its own tool-mode choice.
          persistence.saveSessionSettingsVersioned(side.id, {
            ...settings, value: { ...sideSettings, workMode: "coding", toolMode: "direct" },
          });
          persistence.sideChats.save(side);
        } catch (error) {
          await discardSide(side);
          throw error;
        }
        const session = toRuntimeSession(side.id, await admission.loadRequired(side.id));
        bus.emit("session.created", session, { sessionId: side.id, runId: side.id });
        return session;
      });
    },

    async fork(input) {
      ensureOpen();
      const { requestId, ...content } = input;
      if (requestId === undefined) return forkSession(input);
      if (input.newSessionId !== undefined) {
        throw sessionCommandError("invalid_params", "A requestId chooses the Session id; send only one of them.");
      }
      return sessionMadeOnce("session.fork", requestId, content,
        (newSessionId, creationRequest) => forkSession({ ...content, newSessionId }, creationRequest));
    },

    async recover(input) {
      ensureOpen();
      const { requestId, ...content } = input;
      if (requestId === undefined) return recoverSession(input);
      return sessionMadeOnce("session.recover", requestId, content,
        (sessionId, creationRequest) => recoverSession(content, { sessionId, creationRequest }));
    },

    async getSettingsVersioned(sessionId) {
      ensureOpen();
      await sessionViews.flush(sessionId);
      const data = await admission.loadRequired(sessionId);
      return {
        ...await settingsOwner.read(sessionId),
        workModeLocked: sessionHasWorkModeHistory(data),
      };
    },

    async getSettings(sessionId) {
      return (await this.getSettingsVersioned(sessionId)).value;
    },

    async getAutoModeStats(sessionId) {
      ensureOpen();
      const rawSettings = (await this.getSettingsVersioned(sessionId)).value;
      const settings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(configHome, 'config.json')),
        rawSettings);
      if (hostInfrastructure.normalizePermissionMode(settings.permissionMode) !== "auto") {
        return undefined;
      }
      const live = readAutoModeStats(sessionId);
      return {
        ...(settings.autoModeClassifierModel !== undefined
          ? { classifierModel: settings.autoModeClassifierModel }
          : {}),
        classifierHealth: live?.classifierHealth ?? "healthy",
        denials: live?.denials ?? createAutoModeDenialTracker(),
        breaker: live?.breaker ?? createCircuitBreaker(),
      };
    },

    async updateSettings(sessionId, patch) {
      const canonicalPatch = canonicalizeRuntimeSessionSettingsPatch(patch);
      // Only discard the recorded last request when a prefix-affecting setting changed;
      // unrelated updates (e.g. compaction thresholds) must preserve warm-prefix reuse.
      if (settingsPatchInvalidatesPromptPrefix(canonicalPatch)) {
        cancelPromptCacheWarming(sessionId);
      } else {
        stopPromptCacheWarming(sessionId);
      }
      return mutateActiveSession(sessionId, async (sessionData) => {
        await assertModePatchAllowed(
          canonicalPatch,
          async () => (await settingsOwner.read(sessionId)).value,
          sessionHasWorkModeHistory(sessionData),
          () => assertSessionMutationAllowed(sessionId, activeRunOwner),
        );
        return (await settingsOwner.update(
          sessionId,
          canonicalPatch,
          undefined,
          (settings) => validatePatchedSessionSettings(sessionData, canonicalPatch, settings),
        )).value;
      });
    },

    async updateSettingsVersioned(sessionId, patch, options) {
      const canonicalPatch = canonicalizeRuntimeSessionSettingsPatch(patch);
      if (settingsPatchInvalidatesPromptPrefix(canonicalPatch)) {
        cancelPromptCacheWarming(sessionId);
      } else {
        stopPromptCacheWarming(sessionId);
      }
      return mutateActiveSession(
        sessionId,
        async (sessionData) => {
          const workModeLocked = sessionHasWorkModeHistory(sessionData);
          await assertModePatchAllowed(
            canonicalPatch,
            async () => (await settingsOwner.read(sessionId)).value,
            workModeLocked,
            () => assertSessionMutationAllowed(sessionId, activeRunOwner),
          );
          return { ...await settingsOwner.update(
            sessionId,
            canonicalPatch,
            options.expectedRevision,
            (settings) => validatePatchedSessionSettings(sessionData, canonicalPatch, settings),
          ), workModeLocked };
        },
      );
    },

    async readGoal(sessionId) {
      ensureOpen();
      const data = await admission.loadRequired(sessionId);
      return data.lineage === undefined ? null : readLatestGoalState(data.lineage);
    },

    async createGoal(input) {
      const objective = input.objective.trim();
      if (objective.length === 0) {
        throw sessionCommandError("invalid_params", "Goal objective must be a non-empty string.");
      }
      if (input.tokenBudget !== undefined && !isValidTokenBudget(input.tokenBudget)) {
        throw sessionCommandError("invalid_params", "Goal token budget must be a positive integer.");
      }
      return mutateGoal(input.sessionId, (lineage) => {
        const plan = planGoalCreate(lineage, objective, input.tokenBudget ?? null);
        if (!plan.ok) throw sessionCommandError("conflict", plan.message);
        return { goal: plan.goal, lineage: plan.lineage };
      });
    },

    async pauseGoal(sessionId) {
      return mutateGoalTransition(sessionId, "paused");
    },

    async resumeGoal(sessionId, options) {
      if (options?.tokenBudget !== undefined && !isValidTokenBudget(options.tokenBudget)) {
        throw sessionCommandError("invalid_params", "Goal token budget must be a positive integer.");
      }
      return mutateGoalTransition(sessionId, "resumed", options?.tokenBudget);
    },

    async clearGoal(sessionId) {
      await mutateGoal(sessionId, (lineage) => {
        if (readLatestGoalState(lineage) === null) {
          throw sessionCommandError("conflict", "No goal to clear.");
        }
        return { goal: null, lineage: appendGoalEntry(lineage, null, "cleared") };
      });
    },

    async readLineage(sessionId) {
      ensureOpen();
      await sessionViews.flush(sessionId);
      const data = await admission.loadRequired(sessionId);
      if (data.lineage === undefined) return null;
      return toClientLineageSummary(data.lineage);
    },

    async labelEntry(input) {
      const summary = await mutateActiveSession(input.sessionId, async (data) => {
        assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        if (data.lineage === undefined) {
          throw sessionCommandError("conflict", "Session lineage is unavailable for label commands.");
        }
        // The domain treats an empty label as "remove"; on the client surface
        // removal must be explicit (omit the field) so typos cannot unlabel.
        if (input.label !== undefined && input.label.trim() === "") {
          throw sessionCommandError(
            "invalid_params",
            "Label must be a non-empty string; omit it to remove the target's label.",
          );
        }
        const next = appendSessionLineageLabel(
          data.lineage,
          input.selector,
          input.label,
        );
        if (next === null) {
          throw sessionCommandError("conflict", `No lineage entry matches '${input.selector}'.`, "entry_not_found");
        }
        data.lineage = next;
        await manager.storage.save(input.sessionId, data);
        return toClientLineageSummary(next);
      });
      return summary;
    },

    async appendNotice(input) {
      return mutateActiveSession(input.sessionId, async () => {
        assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        const entry = await manager.appendClientNotice(input.sessionId, {
          content: input.content,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        });
        if (entry) {
          bus.emit(
            "session.notice.appended",
            {
              sessionId: input.sessionId,
              entry,
            },
            { sessionId: input.sessionId, runId: input.sessionId },
          );
        }
        return entry;
      });
    },

    async confirmIdentityAlias(input) {
      const confirmation = structuredClone(input);
      return mutateActiveSession(confirmation.sessionId, async (_data, ownerId) => {
        assertSessionMutationAllowed(confirmation.sessionId, activeRunOwner);
        const { delivery } = confirmation;
        // The durable event journal was retired (T26); the persisted Run
        // status projection is the delivery receipt. A delivered interrupt
        // names its canonical conversation entry and survives restart, so
        // confirmation is still bound to an exact durable receipt. The
        // caller-attested eventId is provenance only, not verification.
        const runStatus = persistence.loadRunStatus(delivery.runId);
        const receipts = runStatus?.status.interruptInputs?.filter(
          (candidate) => candidate.inputId === delivery.inputId,
        ) ?? [];
        const receipt = receipts.length === 1 ? receipts[0] : undefined;
        if (runStatus?.status.sessionId !== confirmation.sessionId
          || receipt === undefined
          || receipt.state !== "delivered"
          || receipt.afterRunId !== delivery.runId
          || receipt.entryId !== confirmation.sourceEntryId) {
          throw Object.assign(new Error("Identity confirmation requires its exact persisted interrupt delivery receipt"), {
            code: "conflict" as const,
          });
        }
        return manager.storage.confirmIdentityAlias(confirmation.sessionId, {
          sourceEntryId: confirmation.sourceEntryId,
          targetEntryId: confirmation.targetEntryId,
          expectedSourceRevision: confirmation.expectedSourceRevision,
          confirmationReference: confirmation.confirmationReference,
          deliveryWitness: {
            runId: delivery.runId,
            inputId: delivery.inputId,
            eventId: delivery.eventId,
            receiptDigest: `sha256:${createHash("sha256").update(JSON.stringify({
              runId: delivery.runId,
              sessionId: confirmation.sessionId,
              inputId: receipt.inputId,
              entryId: receipt.entryId,
              state: receipt.state,
              deliveredAt: receipt.deliveredAt ?? null,
            })).digest("hex")}` ,
          },
        }, ownerId);
      });
    },

    async rewind(input) {
      cancelPromptCacheWarming(input.sessionId);
      if (input.turn) {
        if (input.historyBoundary !== undefined || input.selector !== undefined
          || (input.expectedHead !== undefined && input.expectedHead !== input.turn.expectedHead)) throw Object.assign(new Error('Turn changed.'), { code: 'invalid_params' });
        input = { ...input, historyBoundary: runtimeTurnBoundary(input.sessionId, input.turn), expectedHead: input.turn.expectedHead };
      }
      return mutateActiveSession(input.sessionId, async (current) => {
        assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        await sessionViews.flush(input.sessionId);
        if (input.expectedHead !== undefined && input.expectedHead !== (current.lineage?.activeEntryId ?? null)) {
          throw createRuntimeResyncError('Session head changed; select again.', 'head_changed');
        }
        if (input.selector !== undefined && input.historyBoundary !== undefined) {
          throw new Error("rewind accepts either selector or historyBoundary, not both");
        }
        let data: KodaXSessionData | null;
        try {
          data = input.historyBoundary === undefined
            ? await manager.rewindSession(input.sessionId, {
                ...(input.selector !== undefined ? { selector: input.selector } : {}),
              })
            : await manager.storage.rewind(
                input.sessionId,
                input.historyBoundary.entryId,
                {
                  historyBoundary: {
                    sourceRevision: input.historyBoundary.sourceRevision,
                    startEntryId: input.historyBoundary.startEntryId,
                    kind: input.historyBoundary.kind,
                  },
                },
              );
        } catch (error: unknown) {
          throw normalizeConversationBoundaryMutationError(error);
        }
        if (!data) return null;
        const session = toRuntimeSession(input.sessionId, data);
        bus.emit(
          "session.rewound",
          {
            sessionId: input.sessionId,
            selector: input.selector,
            session,
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        return session;
      });
    },

    async setActiveEntry(input) {
      cancelPromptCacheWarming(input.sessionId);
      return mutateActiveSession(input.sessionId, async (current) => {
        assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        await sessionViews.flush(input.sessionId);
        if (current.lineage !== undefined && !branchSwitchApplies(current.lineage, input)) {
          throw createRuntimeResyncError('Session head changed; select again.', 'head_changed');
        }
        const data = await manager.setActiveEntry(
          input.sessionId,
          input.entryId,
          input.summarizeCurrentBranch === true
            ? { summarizeCurrentBranch: true }
            : undefined,
        );
        if (!data) {
          throw sessionCommandError("conflict", `No lineage entry matches '${input.entryId}'.`, "entry_not_found");
        }
        const session = toRuntimeSession(input.sessionId, data);
        bus.emit(
          "session.active_entry.updated",
          {
            sessionId: input.sessionId,
            entryId: input.entryId,
            session,
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        return session;
      });
    },

    async compact(input) {
      const { requestId } = input;
      if (requestId !== undefined) {
        if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 512) {
          throw sessionCommandError("invalid_params", "requestId must be 1-512 characters.");
        }
        // The same request is still at work: wait for it, then answer with what it did.
        const sameRequest = compactionControls.get(input.sessionId);
        if (sameRequest?.requestId === requestId) await sameRequest.settled;
      }
      // FEATURE_298 T31 — admission registers occupancy under the
      // per-Session gate and releases it; the compaction model call runs
      // outside the gate so same-Session commands observe the busy conflict
      // instead of queueing behind the Provider call. The occupancy set also
      // keeps other actors from mutating the Session mid-compaction.
      const admissionResult = await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        const data = await admission.loadExecutable(input.sessionId);
        // Answered before the busy check: a request that already compacted asks for nothing more.
        const made = requestId === undefined ? undefined : data.lineage?.entries.find(
          (entry) => entry.type === "compaction" && entry.requestId === requestId,
        );
        if (made?.type === "compaction") {
          const done: RuntimeCompactSessionResult = {
            compacted: true, tokensBefore: made.tokensBefore ?? 0, tokensAfter: made.tokensAfter ?? 0,
            messages: data.messages, session: toRuntimeSession(input.sessionId, data),
            ...(made.memorySeed !== undefined ? { memorySeed: boundCompactMemorySeed(made.memorySeed) } : {}),
          };
          return { done };
        }
        assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        const trustedInput = input as RuntimeTrustedCompactSessionInput;
        const settings = (await settingsOwner.read(input.sessionId)).value;
        // A Session that chose no provider and never ran is summarised by the one its Runs would use.
        const sessionProvider = settings.provider ?? data.runtimeInfo?.provider ?? hostDefault.provider;
        const compactProvider = input.provider ?? sessionProvider ?? "anthropic";
        const compactModel = input.model ?? (compactProvider === sessionProvider
          ? settings.model ?? (compactProvider === data.runtimeInfo?.provider
            ? data.runtimeInfo.model
            : compactProvider === hostDefault.provider ? hostDefault.model : undefined) : undefined);
        if (
          trustedInput.providerCredentialAccess !== undefined
          && !trustedInput.providerCredentialAccess.allowedProviders.includes(compactProvider)
        ) {
          throw createRuntimeCredentialUnavailableError(
            `Credential lease does not allow the compaction Provider ${compactProvider}.`,
          );
        }
        const providerCredentialScope = trustedInput.providerCredentialAccess === undefined
          ? undefined
          : createProviderCredentialLeaseScope(trustedInput.providerCredentialAccess);
        const beforeRevision =
          data.lineage?.entries.filter(
            (entry) => entry.type === "compaction",
          ).length ?? 0;
        activeCompactions.add(input.sessionId);
        let resolve!: () => void;
        const control: RuntimeCompactionControl = { principalId: trustedInput.origin?.principalId,
          operationId: trustedInput.operationId ?? `compact_${randomUUID()}`, controller: new AbortController(),
          settled: new Promise<void>(done => { resolve = done; }), resolve: () => resolve(),
          ...(requestId !== undefined ? { requestId } : {}) };
        compactionControls.set(input.sessionId, control);
        return { compactProvider, compactModel, settings, providerCredentialScope, beforeRevision, control };
      });
      if (admissionResult.done !== undefined) return admissionResult.done;
      const startedAt = Date.now();
      let finalRevision = admissionResult.beforeRevision;
      try {
        bus.emit(
          "context.compaction.started",
          {
            meta: {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: admissionResult.beforeRevision,
            },
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        const { settings, compactModel } = admissionResult;
        const compactOperation = () => runWithProviderRequestObserver(fact => executionFacts.provider(input.sessionId,
          { kind: 'operation', operation: 'session.compact', operationId: admissionResult.control.operationId }, fact),
          () => runWithProviderRequestAbortSignal(admissionResult.control.controller.signal, () => manager.compactSession(input.sessionId, {
          abortSignal: admissionResult.control.controller.signal,
          provider: admissionResult.compactProvider,
          ...(admissionResult.providerCredentialScope === undefined
            ? {}
            : { propagateErrors: true }),
          ...(compactModel !== undefined ? { model: compactModel } : {}),
          ...(settings.compactionReasoning !== undefined
            ? { reasoning: settings.compactionReasoning } : {}),
          ...(input.customInstructions !== undefined
            ? { customInstructions: input.customInstructions }
            : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...(input.contextWindow !== undefined
            ? { contextWindow: input.contextWindow }
            : {}),
          ...((input.triggerPercent ?? settings.compactionTriggerPercent) !== undefined
            ? {
                triggerPercent:
                  input.triggerPercent ?? settings.compactionTriggerPercent,
              }
            : {}),
          ...((input.triggerTokens ?? settings.compactionTriggerTokens) !== undefined
            ? {
                triggerTokens:
                  input.triggerTokens ?? settings.compactionTriggerTokens,
              }
            : {}),
        })));
        const result = admissionResult.providerCredentialScope === undefined
          ? await compactOperation()
          : await runWithProviderCredentialLeaseScope(
              admissionResult.providerCredentialScope,
              compactOperation,
            );
        const loaded = await manager.loadSession(input.sessionId);
        const session = loaded
          ? toRuntimeSession(input.sessionId, loaded)
          : undefined;
        finalRevision =
          loaded?.lineage?.entries.filter(
            (entry) => entry.type === "compaction",
          ).length ?? admissionResult.beforeRevision;
        const boundedSeed = result.memorySeed !== undefined
          ? boundCompactMemorySeed(result.memorySeed)
          : undefined;
        bus.emit(
            "context.compaction.finished",
            {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: finalRevision,
              source: "manual",
              tokensBefore: result.tokensBefore,
              tokensAfter: result.tokensAfter,
              committed: result.compacted,
              elapsedMs: Date.now() - startedAt,
              beforeRevision: admissionResult.beforeRevision,
              afterRevision: finalRevision,
              ...(result.report ?? {}),
              ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            },
            { sessionId: input.sessionId, runId: input.sessionId },
          );
          if (result.compacted) {
            bus.emit(
              "session.compacted",
              {
                sessionId: input.sessionId,
                result: {
                  compacted: result.compacted,
                  tokensBefore: result.tokensBefore,
                  tokensAfter: result.tokensAfter,
                  ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
                },
                ...(session !== undefined ? { session } : {}),
              },
              { sessionId: input.sessionId, runId: input.sessionId },
            );
          }
          return {
            ...result,
            ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
            ...(session !== undefined ? { session } : {}),
          };
      } finally {
        admissionResult.providerCredentialScope?.close("manual compaction settled");
        cancelPromptCacheWarming(input.sessionId);
        activeCompactions.delete(input.sessionId);
        compactionControls.delete(input.sessionId);
        admissionResult.control.resolve();
        invalidateMaterializedSessionCapture(input.sessionId);
        bus.emit(
          "context.compaction.ended",
          {
            meta: {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: finalRevision,
            },
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
      }
    },

    async rename(input) {
      ensureOpen();
      const mutateTitle = manager.storage.mutateTitle;
      if (mutateTitle === undefined) throw new Error('Session storage cannot rename a Session.');
      if (input.title !== undefined) {
        const cleaned = sanitizeSessionTitle(input.title);
        if (!cleaned) {
          throw sessionCommandError('invalid_params', 'Session title must not be empty.');
        }
        cancelSessionTitleGeneration(input.sessionId);
        await sessionOperations.run(input.sessionId, async () => {
          ensureOpen();
          await admission.loadRequired(input.sessionId);
          if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
          const outcome = await mutateTitle.call(manager.storage, input.sessionId, () => ({
            title: cleaned,
            titleSource: 'custom',
          }));
          if (!outcome.found) throw new Error(`Session not found while renaming: ${input.sessionId}`);
        });
        sessionViews.changed(input.sessionId, true);
        sessionListChanged();
        return service.load(input.sessionId);
      }

      if (isSideId(input.sessionId)) {
        throw sessionCommandError('conflict', 'A side conversation title cannot be regenerated automatically.');
      }
      const data = await admission.loadRequired(input.sessionId);
      if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
      if (data.messages.length === 0) {
        throw sessionCommandError('conflict', 'Session has no conversation to summarize yet.');
      }
      cancelSessionTitleGeneration(input.sessionId);
      const before = { title: data.title, titleSource: data.runtimeInfo?.titleSource ?? 'first_input' };
      const promptText = buildConversationTitlePrompt(data.messages);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
      timeout.unref?.();
      let generated = '';
      try {
        generated = await generateSessionTitleWithModel(input.sessionId, data, promptText, controller.signal, 'session.rename');
      } catch (error: unknown) {
        throw Object.assign(
          new Error(`Could not regenerate session title: ${normalizeError(error).message}`),
          { code: 'unavailable' as const },
        );
      } finally {
        clearTimeout(timeout);
      }
      if (!generated) {
        throw Object.assign(new Error('Model returned an empty session title.'), { code: 'unavailable' as const });
      }
      await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(input.sessionId);
        if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
        // A title the user typed while the model was working wins over the generated one.
        const outcome = await mutateTitle.call(manager.storage, input.sessionId, (current) => (
          current.titleSource === 'custom' && (current.title !== before.title || before.titleSource !== 'custom')
            ? undefined
            : { title: generated, titleSource: 'custom' }
        ));
        if (!outcome.found) throw new Error(`Session not found while renaming: ${input.sessionId}`);
      });
      sessionViews.changed(input.sessionId, true);
      sessionListChanged();
      return service.load(input.sessionId);
    },

    async archive(sessionId) {
      cancelSessionTitleGeneration(sessionId);
      await sessionOperations.run(sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(sessionId);
        // Archiving names a state, so a repeat finds it reached and changes nothing.
        if (await manager.storage.isArchived(sessionId)) return;
        assertSessionMutationAllowed(sessionId, sessionMutationOwner);
        // An archived Session cannot run a turn, so nothing would hear its background work end.
        await stopBackground({ sessionId });
        await withActorSessionFileMutation(
          sessionId,
          "archive",
          async (ownerId) => {
            if (!ownerId) {
              throw new Error(`Actor owner is unavailable for Session archive: ${sessionId}`);
            }
            const ok = await manager.storage.archiveOwned(sessionId, ownerId);
            if (!ok) {
              throw new Error(
                `Session not found or not archived: ${sessionId}`,
              );
            }
          },
        );
        // Archived Sessions release their live per-Session MCP resources;
        // the persisted record stays for the unarchive rebuild.
        await integrations.releaseSession(sessionId);
        cancelPromptCacheWarming(sessionId);
        invalidateMaterializedSessionCapture(sessionId);
      });
      sessionListChanged();
    },

    async unarchive(sessionId) {
      await sessionOperations.run(sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(sessionId);
        if (!(await manager.storage.isArchived(sessionId))) return;
        assertSessionMutationAllowed(sessionId, sessionMutationOwner);
        await withActorSessionFileMutation(
          sessionId,
          "unarchive",
          async (ownerId) => {
            if (!ownerId) {
              throw new Error(`Actor owner is unavailable for Session unarchive: ${sessionId}`);
            }
            const ok = await manager.storage.unarchiveOwned(sessionId, ownerId);
            if (!ok) {
              throw new Error(
                `Session not found or not unarchived: ${sessionId}`,
              );
            }
          },
        );
        await sessionMcpStore.rebuild(sessionId);
        invalidateMaterializedSessionCapture(sessionId);
      });
      sessionListChanged();
    },

    async delete(sessionId) {
      cancelSessionTitleGeneration(sessionId);
      attemptedAutoTitles.delete(sessionId);
      const side = persistence.sideChats.get(sessionId);
      if (!side) {
        await deleteSession(sessionId, false);
        sessionListChanged();
        return;
      }
      await sessionOperations.run(side.parent, async () => {
        await deleteSession(sessionId, false);
        persistence.sideChats.remove(side);
        sessionViews.changed(side.parent, true);
      });
    },
    deleteTemporary: (sessionId) => deleteSession(sessionId, true),
    scheduleAutoTitle,
  };
  return service;
}
