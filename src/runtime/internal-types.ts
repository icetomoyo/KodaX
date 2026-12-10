import type { RuntimeExecutionBindingSnapshot, RuntimeExecutionProfile } from '../client-host-authorization.js';
import type { RuntimeHandoffService } from '../client-interactions.js';
import type { SessionSuggestion } from '../next-step-suggestion.js';
import type { ClientWorkCleanup } from '../runtime-client-work.js';
import type { RuntimeGenerationResume } from '../runtime-generation-recovery.js';
import type { RuntimeExactCommandPermissionMatcher } from '../runtime-permission-scope.js';
import type { RuntimeCommandInvocation } from '../runtime-product-commands.js';
import type { SessionSchedule } from '../session-schedules.js';
import type { SessionWakeState, wakeTaskResultFields } from '../session-wake.js';
import type { SideChats } from '../side-chat.js';
import type { createTrustedTextApprovals } from '../trusted-text-approvals.js';
import type { createRuntimeArtifactStore } from './artifact-store.js';
import type { RUNTIME_CONFIG_PATCH_KEYS } from './config-values.js';
import type { createRuntimeEventBus } from './events.js';
import type { createRuntimePermissionRegistry } from './permission-registry.js';
import type {
  RuntimeActiveAgentTurn,
  RuntimeActiveToolProjection,
  RuntimeAgentFollowupOptions,
  RuntimeAgentOperationOptions,
  RuntimeCompactSessionInput,
  RuntimeContextRecoveryWait,
  RuntimeContinuationStatus,
  RuntimeCreateSessionInput,
  RuntimeEventListener,
  RuntimeEventType,
  RuntimeFailureDetail,
  RuntimeFailureStage,
  RuntimeInput,
  RuntimeInterruptInputStatus,
  RuntimeKodaXOptions,
  RuntimeManagedTaskProjection,
  RuntimePauseRunInput,
  RuntimePendingUserInputProjection,
  RuntimePermissionBroker,
  RuntimePermissionDecision,
  RuntimePermissionGrant,
  RuntimePermissionGrantSuggestion,
  RuntimePermissionMode,
  RuntimePermissionRequest,
  RuntimePermissionScope,
  RuntimeProviderErrorCode,
  RuntimeReadOptions,
  RuntimeRecoverRunInput,
  RuntimeResumeRunInput,
  RuntimeRunAnswer,
  RuntimeRunFailureKind,
  RuntimeRunFilter,
  RuntimeRunHandle,
  RuntimeRunLifecycleError,
  RuntimeRunMode,
  RuntimeRunPhase,
  RuntimeRunResult,
  RuntimeRunService,
  RuntimeRunStage,
  RuntimeRunStatus,
  RuntimeRunStopStatus,
  RuntimeSessionCancelInput,
  RuntimeSessionCancelReceipt,
  RuntimeSessionFilter,
  RuntimeSessionSchedules,
  RuntimeSessionService,
  RuntimeSessionSettings,
  RuntimeSessionSettingsPatch,
  RuntimeSessionWakeService,
  RuntimeStartRunInput,
  RuntimeSubmitInput,
  RuntimeSubscription,
  RuntimeTerminalFact,
  RuntimeUserInputRequest,
  RuntimeVersionedValue,
  RuntimeWorkflowStartInput,
  RuntimeWorkflowStartResult,
} from './types.js';
import type { createRuntimeUserInputRegistry } from './user-input-registry.js';
import type {
  AgentActorClient,
  AgentActorOwner,
  AgentDispatchContext,
  AgentTurn,
  GuardrailVerdict,
  ManagedRunChildProcessReference,
  RunnerToolCall,
  ToolGuardrail,
} from '@kodax-ai/agent';
import type {
  AskUserUnanswered,
  AutoModeStats,
  classifyResilienceError,
  CodingActorCredentialAccessFactory,
  CodingActorSession,
  ExecPolicyRule,
  KodaXHandoffRequest,
  KodaXInputArtifact,
  KodaXMessage,
  KodaXOptions,
  KodaXOutputSegmentProjection,
  KodaXReasoningMode,
  KodaXResult,
  KodaXSessionData,
  KodaXSessionMutators,
  KodaXShellHostExecutionRequest,
  SessionBackgroundShells,
  startManagedWorkflow,
  ToolCallSignal,
} from '@kodax-ai/coding';
import type { ClientCommandInput, ClientInteractionResult, ClientSessionView, ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import type {
  saveConfig,
  SessionConversationHistoryEntry,
  SessionConversationHistoryIssue,
  SessionConversationHistoryStatus,
  SessionReadCapture,
  SessionSummary,
  SessionTranscriptEntry,
} from '@kodax-ai/host/headless';
import type { ProviderCredentialLeaseAccess, ProviderCredentialLeaseScope } from '@kodax-ai/llm';

export type ReplRuntimeConfigPatch = Parameters<typeof saveConfig>[0];

export type RuntimeConfigPatchKey = (typeof RUNTIME_CONFIG_PATCH_KEYS)[number];

export interface RuntimeReadBudget {
  readonly deadline?: number;
  readonly signal?: AbortSignal;
}

export interface RuntimeTrustedAgentOperationOptions extends RuntimeAgentOperationOptions {
  readonly assertAdmission?: () => void;
  readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
  readonly origin?: RuntimeRunStatus['origin'];
  readonly tools?: readonly string[];
  readonly actorExtensionRuntime?: (runId: string, base: KodaXOptions['extensionRuntime']) => KodaXOptions['extensionRuntime'];
  /** The client's name for this spawn or follow-up. A repeat answers with what the first one did. */
  readonly requestId?: string;
}

export interface RuntimeTrustedAgentFollowupOptions extends RuntimeAgentFollowupOptions, RuntimeTrustedAgentOperationOptions {
  readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
  /** The leases are the Session's, not the caller's: a child that needs no new turn takes the follow-up without them. */
  readonly credentialLent?: true;
}

export interface RuntimeTrustedCompactSessionInput extends RuntimeCompactSessionInput {
  readonly providerCredentialAccess?: ProviderCredentialLeaseAccess;
  readonly origin?: RuntimeRunStatus['origin'];
  readonly operationId?: string;
}

export interface RuntimeCompactionControl {
  readonly principalId?: string; readonly operationId: string; readonly controller: AbortController;
  readonly settled: Promise<void>; readonly resolve: () => void;
  readonly requestId?: string;
}

export interface RuntimeTrustedStartRunInput extends RuntimeStartRunInput {
  readonly assertAdmission?: () => void;
  readonly productSession?: boolean;
  readonly commandInput?: ClientCommandInput;
  /** Host-only deferred work, after the canonical input and Run have been saved. */
  readonly prepare?: (options: KodaXOptions, signal: AbortSignal) => Promise<void>;
  readonly workflow?: Pick<Parameters<typeof startManagedWorkflow>[0], 'source' | 'args' | 'runsBaseDir' | 'processMetadata'> & {
    readonly onStarted?: (result: RuntimeWorkflowStartResult) => void;
  };
  readonly productInput?: ClientSubmitInput;
  readonly productBatch?: readonly string[];
  /** The Session wakes this Run delivers; its own input is their notice. */
  readonly wake?: { readonly ids: readonly string[]; readonly fields?: ReturnType<typeof wakeTaskResultFields> };
  readonly providerCredential?: string;
  readonly providerCredentialProvider?: string;
  readonly providerCredentialAccess?: ProviderCredentialLeaseAccess;
  readonly origin?: RuntimeRunStatus["origin"];
  readonly trustedRunId?: string;
  readonly requiredAfterRunId?: string;
}

export interface RuntimeTrustedSubmitInput extends RuntimeSubmitInput {
  readonly assertAdmission?: () => void;
  readonly providerCredential?: string;
  readonly providerCredentialProvider?: string;
  readonly providerCredentialAccess?: ProviderCredentialLeaseAccess;
  readonly origin?: RuntimeRunStatus["origin"];
  readonly trustedRunId?: string;
  readonly trustedInputId?: string;
  readonly options?: RuntimeKodaXOptions;
}

export interface RuntimeSessionStopRecord extends RuntimeSessionCancelInput {
  readonly version: 1;
  readonly frontier: number;
  readonly runIds: readonly string[];
  readonly identity: { readonly surface?: string; readonly profileId?: string };
}

/** How a terminal is asked for: what is not given takes the default for its kind. */
export type RuntimeTerminalInput = Partial<Omit<RuntimeTerminalFact, "revision" | "kind">> & {
  readonly answer?: RuntimeRunAnswer;
};

export type RuntimeEventPayloadDefaults = {
  readonly [K in RuntimeEventType]: unknown;
};

export interface RuntimeEventFilterFields {
  readonly type?: RuntimeEventType | readonly RuntimeEventType[];
}

export type RuntimePermissionPromptOutcome =
  | {
      readonly source: "prompt" | "deadline";
      readonly decision: RuntimePermissionDecision;
    }
  | {
      readonly source: "runtime";
      readonly decision?: RuntimePermissionDecision;
    };

export type RuntimePermissionPromptGateOutcome =
  | RuntimePermissionPromptOutcome
  | { readonly source: "pending" };

export interface RuntimePermissionPromptObserver {
  readonly ready?: Promise<void>;
  readonly outcome: Promise<RuntimePermissionPromptOutcome>;
  readonly observedDecision: () => RuntimePermissionDecision | undefined;
  readonly close: () => void;
}

export type RuntimePermissionToolDecision = boolean | string;

export interface RuntimeTrustedWorkflowStartInput extends RuntimeWorkflowStartInput {
  readonly productInput?: RuntimeTrustedStartRunInput['productInput'];
  readonly providerCredential?: string;
  readonly providerCredentialProvider?: string;
  readonly providerCredentialAccess?: ProviderCredentialLeaseAccess;
  readonly origin?: RuntimeRunStatus['origin'];
  readonly trustedRunId?: string;
}

export interface RuntimeSessionDiagnosticBoundary {
  readonly runtimeId: string;
  readonly seq: number;
  readonly transcriptRevision: string;
  readonly runs: readonly RuntimeRunStatus[];
}

export interface RuntimeAdmittedSessionContext {
  readonly gitRoot: string;
  runtimeInfo?: KodaXSessionData["runtimeInfo"];
}

export interface RuntimeRunRecord {
  /** A schedule started this turn, so it may not create schedules. */
  readonly startedBySchedule?: true;
  /** A person typed the input this turn answers, so their next prompt may be guessed; wake, tool and SDK turns have none. */
  readonly typedByUser?: true;
  readonly requiredWorkMode?: RuntimeExecutionProfile['requiredWorkMode'];
  readonly executionBinding?: RuntimeExecutionBindingSnapshot;
  effectiveConfig?: import('@kodax-ai/coding').KodaXEffectiveTaskConfig;
  workMode?: KodaXOptions['workMode'];
  recoveryRequiresExtensionRuntime?: boolean;
  recoveryToolCeiling?: readonly string[];
  generationSuspended?: boolean;
  generationSuspensionRequested?: boolean;
  pauseSuspension?: { readonly reason?: string; readonly requestedAt: string; readonly requestId?: string };
  pendingHandoffRequest?: KodaXHandoffRequest;
  pendingSuspensionMessages?: KodaXMessage[];
  initialActiveElapsedMs?: number;
  timeLimitControl?: { pause(): number; resume(): void };
  generationWaiters?: Set<() => void>;
  generationSuspensionPrepared?: () => void;
  contextRecovery?: RuntimeRunStatus['contextRecovery'];
  resumeContextCapacity?: () => void;
  contextCapacityWaiters?: Map<string, { readonly state: RuntimeContextRecoveryWait; readonly resume: () => void }>;
  contextRecoveryRevision?: number;
  contextRecoverySelection?: { provider?: string; model?: string; reasoning?: KodaXReasoningMode };
  goalRuntime?: NonNullable<NonNullable<KodaXOptions['context']>['goalRuntime']>;
  readonly independentActorRef?: RuntimeIndependentActorRef;
  independentExecutorSettled?: boolean;
  readonly productExecutionKey?: string;
  readonly productSession?: boolean;
  readonly productInput?: { readonly inputId: string; readonly digest: string };
  /** Initial input already saved by admission, including a low-level draft Run. */
  canonicalInputId?: string;
  readonly runId: string;
  readonly sessionId: string;
  turnId?: string;
  phase: RuntimeRunPhase;
  stage?: RuntimeRunStage;
  stageChangedAt?: string;
  activeSubtaskCount?: number;
  readonly startedAt: string;
  readonly sessionOrder: number;
  queuedAt?: string;
  runningAt?: string;
  endedAt?: string;
  provider: string;
  model?: string;
  permissionBroker?: RuntimePermissionBroker;
  permissionMode?: RuntimePermissionMode;
  autoModeClassifierModel?: string;
  autoReviewPolicy?: string;
  execPolicyRules?: readonly ExecPolicyRule[];
  execPolicyErrors?: readonly { readonly path: string; readonly message: string }[];
  readonly trustedProjectExecPolicySnapshotPath?: string;
  forcedPermissionCalls?: Set<string>;
  trustedTextApprovals?: ReturnType<typeof createTrustedTextApprovals>;
  /** The Session's writable roots as they were when this Run started. */
  writableRoots?: readonly string[];
  /** The Session's read-only roots as they were when this Run started. */
  readOnlyRoots?: readonly string[];
  reasoning?: KodaXReasoningMode;
  error?: string;
  failureDetail?: RuntimeFailureDetail;
  lifecycleError?: RuntimeRunLifecycleError;
  terminal?: RuntimeTerminalFact;
  answer?: RuntimeRunAnswer;
  readonly result: Promise<RuntimeRunResult>;
  sessionControl?: KodaXSessionMutators;
  abortController?: AbortController;
  preparation?: Promise<unknown>;
  actorFinalizationAbortController?: AbortController;
  actorTurnBaseline?: ReadonlySet<string>;
  actorCancellation?: Promise<void>;
  actorDurabilityFailure?: RuntimeRunFailureFact;
  actorDurabilityRecovery?: Promise<void>;
  actorDurabilityPreservesExecutorFact?: boolean;
  activeEffectCount?: number;
  finishAfterEffectDrain?: () => void;
  shellCleanups?: Map<string, { reference: RuntimeShellCleanupReference; retry: () => Promise<void> }>;
  shellEffectDrain?: { count: number; promise: Promise<void>; resolve: () => void };
  capturedExecutorResult?: KodaXResult;
  capturedExecutorFailure?: RuntimeRunFailureFact;
  /**
   * Survives start-Promise release; Actor state alone cannot settle Workflow
   * resources. Cleared once the Workflow Promise settles without a confirmed
   * Actor tree: from then on the Run settles like any unconfirmed Run.
   */
  workflowOwned?: boolean;
  /** Actor repair gave up while the Workflow Promise still owned the Run. */
  unrepairedActorCause?: Error;
  mode: RuntimeRunMode;
  readonly origin?: RuntimeRunStatus["origin"];
  readonly continuation?: Omit<RuntimeContinuationStatus, "state">;
  readonly interruptInputs: RuntimeInterruptInputRecord[];
  /** Process-local: settles the client's steer fact when the Run ends an interrupt input it never delivered. */
  readonly onInterruptInputDropped?: (inputId: string) => void;
  stop?: RuntimeRunStopStatus;
  providerCredential?: string;
  readonly providerCredentialScope?: ProviderCredentialLeaseScope;
  readonly hadProviderCredential: boolean;
  readonly agentContext?: AgentDispatchContext;
  readonly actorSession?: CodingActorSession;
  readonly admittedSessionContext?: RuntimeAdmittedSessionContext;
  interruptInputOpen: boolean;
  pendingSideReport?: boolean;
  releaseAbortSignalSubscription?: () => void;
  start?: PendingRunStart;
  actorHealthBaseState?: RuntimeActorHealthBaseRunState;
  settlementFinished?: boolean;
  unconfirmedResult?: RuntimeRunResult;
  unconfirmedFailure?: RuntimeRunFailureFact;
  terminalEmitted: boolean;
  readonly ownedByRuntime: boolean;
  readonly observedOwner?: AgentActorOwner;
}

interface RuntimeActorHealthBaseRunState {
  phase: RuntimeRunPhase;
  stage?: RuntimeRunStage;
  error?: string;
  lifecycleError?: RuntimeRunLifecycleError;
}

export interface RuntimeRunFailureFact {
  readonly phase: "failed" | "interrupted";
  readonly error?: Error;
  readonly failureDetail?: RuntimeFailureDetail;
  readonly terminal: Omit<RuntimeTerminalFact, "revision" | "kind">;
}

export interface RuntimeInterruptInputRecord extends RuntimeInterruptInputStatus {
  state: RuntimeInterruptInputStatus["state"];
  deliveredAt?: string;
  entryId?: string;
  readonly input?: RuntimeInput | readonly RuntimeInput[];
  queueMessageId?: string;
}

export interface PendingPermission {
  readonly request: RuntimePermissionRequest;
  readonly waiters: Array<(decision: RuntimePermissionDecision) => void>;
  readonly grantCandidates: readonly RuntimePermissionGrantCandidate[];
  readonly timer?: ReturnType<typeof setTimeout>;
}

export interface RuntimePermissionGrantCandidate {
  readonly suggestion: RuntimePermissionGrantSuggestion;
  readonly scope: RuntimePermissionScope;
  readonly persistence: "session" | "persistent";
}

export interface RuntimePermissionGrantContext {
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly projectRoot?: string;
  readonly signals?: readonly ToolCallSignal[];
  readonly shell?: RuntimeExactCommandPermissionMatcher["shell"];
  readonly shellContractFingerprint?: string;
}

export interface PendingUserInput {
  readonly request: RuntimeUserInputRequest;
  readonly resolve: (resolution: RuntimePendingUserInputResolution) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export type RuntimePendingUserInputResolution =
  | { readonly status: "answered"; readonly answer: unknown }
  | { readonly status: "unanswered"; readonly reason: AskUserUnanswered['reason'] }
  | { readonly status: "dismissed" };

export type RuntimeEventBus = ReturnType<typeof createRuntimeEventBus>;

export type RuntimePermissionRegistry = ReturnType<
  typeof createRuntimePermissionRegistry
>;

export type RuntimeUserInputRegistry = ReturnType<
  typeof createRuntimeUserInputRegistry
>;

export type RuntimeArtifactStore = ReturnType<typeof createRuntimeArtifactStore>;

export interface RuntimeRunServiceInternal extends RuntimeRunService {
  pause(input: RuntimePauseRunInput): Promise<RuntimeRunStatus>;
  resume(input: RuntimeResumeRunInput): Promise<RuntimeRunHandle>;
  readonly handoffs: RuntimeHandoffService & {
    respondWithRecovery(
      requestId: string,
      response: Parameters<RuntimeHandoffService['respond']>[1],
      recovery?: Partial<RuntimeRecoverRunInput>,
    ): Promise<{ readonly result: ClientInteractionResult; readonly handle?: RuntimeRunHandle }>;
  };
  settleIndependentActor(record: RuntimeRunRecord, turn?: AgentTurn): void;
  /** Stops the execution of `record` when the time limit of its options passes. */
  stopAtTimeLimit(record: RuntimeRunRecord, execution: Promise<unknown>): void;
  cleanupClientWork(principalId: string): Promise<ClientWorkCleanup>;
  startAdmitted(input: RuntimeTrustedStartRunInput): Promise<RuntimeRunHandle>;
  startPreparedInvocation(input: ClientCommandInput, invocation: RuntimeCommandInvocation): Promise<RuntimeRunHandle>;
  /** The Run the Session started for this input, when `text` is what was typed for it; a conflict when it was something else. */
  acceptedRun(input: { readonly sessionId: string; readonly inputId: string; readonly text: string }): Promise<string | undefined>;
  queuedInputs(sessionId: string): ClientSessionView['queue'];
  wakeSummary(sessionId: string): ClientSessionView['wake'];
  suggestion(sessionId: string): SessionSuggestion | undefined;
  readonly wakes: RuntimeSessionWakeService;
  /** The background shell commands this Host keeps for the Session. */
  backgroundShells(sessionId: string): SessionBackgroundShells;
  /** Background shell commands running in all Sessions; an idle Host waits for them before it exits. */
  runningBackgroundShells(): number;
  cancelSession(input: RuntimeSessionCancelInput): Promise<RuntimeSessionCancelReceipt>;
  stopBackground: RuntimeSessionService['stopBackground'];
  chargeGoal: RuntimeSessionService['chargeGoal'];
  readonly schedules: RuntimeSessionSchedules;
  inspect(
    filter?: RuntimeRunFilter,
  ): Promise<readonly RuntimeRunStatus[]>;
  inspectOne(runId: string): Promise<RuntimeRunStatus | undefined>;
  closeAll(reason: string): Promise<void>;
  retryShellCleanups(): Promise<void>;
  releaseSession(sessionId: string): void;
  getAutoModeStats(sessionId: string): AutoModeStats | undefined;
}

interface PendingRunStart {
  readonly commandInput?: ClientCommandInput;
  readonly prepare?: RuntimeTrustedStartRunInput['prepare'];
  readonly workflow?: RuntimeTrustedStartRunInput['workflow'];
  readonly prompt: string;
  readonly inputArtifacts: readonly KodaXInputArtifact[];
  readonly options: RuntimeKodaXOptions;
  readonly resolve: (result: RuntimeRunResult | PromiseLike<RuntimeRunResult>) => void;
}

export interface RuntimeGenerationRecovery {
  readonly version: 1 | 2 | 3;
  readonly checkpoint: import('@kodax-ai/coding').KodaXGenerationCheckpoint;
  readonly start: RuntimeGenerationResume;
  readonly requiresCredential: boolean;
  readonly requiresHostTools: boolean;
  readonly actorTurnBaseline: readonly string[];
  readonly interruptInputs?: readonly RuntimeInterruptInputRecord[];
  readonly pendingInputs?: readonly import('../session-input-queue.js').PendingSessionInput[];
}

export interface RuntimeIndependentActorRef {
  readonly actorPath: string;
  readonly turnId: string;
  readonly createdAt: string;
}

export interface PersistedRuntimeRunStatus {
  readonly status: RuntimeRunStatus;
  readonly owner?: AgentActorOwner;
  readonly revision: number;
  readonly shellCleanups?: unknown;
  readonly actor?: RuntimeIndependentActorRef;
}

export interface PersistedRuntimeRunStop {
  readonly accepted: boolean;
  readonly effectDeliveryAllowed: boolean;
  readonly status: RuntimeRunStatus;
  readonly revision: number;
}

export interface RuntimePathIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface RuntimePendingRunStatus {
  readonly runId: string;
  readonly identity: RuntimePathIdentity | null;
}

export interface RuntimeRunStatusIndex {
  readonly version: 2;
  readonly activeRunIds: readonly string[];
  readonly recentRunIds: readonly string[];
  readonly runsDirectory: RuntimePathIdentity | null;
  readonly pendingRunStatuses: readonly RuntimePendingRunStatus[];
  readonly requiresRescan: boolean;
}

export interface RuntimeInternalEventFilter extends RuntimeEventFilterFields {
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface RuntimeInternalEventService {
  subscribe(
    filter: RuntimeInternalEventFilter,
    listener: RuntimeEventListener,
  ): RuntimeSubscription;
}

export interface RuntimePersistence {
  readonly sideChats: SideChats;
  readonly configHome: string;
  readonly runtimeDir: string;
  savePendingInputs(sessionId: string, inputs: readonly import('../session-input-queue.js').PendingSessionInput[],
    withdrawn: readonly import('../session-input-queue.js').WithdrawnSessionInput[]): void;
  loadInputState(): import('../session-input-queue.js').SessionInputState;
  hasPendingInputs(sessionId: string): boolean;
  assertPendingInputsReadable(sessionId: string): void;
  /** Undefined removes the Session's wake file. */
  saveWakes(sessionId: string, state: SessionWakeState | undefined): void;
  loadWakes(): ReadonlyMap<string, SessionWakeState>;
  /** An empty list removes the Session's schedule file. */
  saveSchedules(sessionId: string, schedules: readonly SessionSchedule[]): void;
  loadSchedules(): ReadonlyMap<string, readonly SessionSchedule[]>;
  removeDeletedSessionState(sessionId: string): void;
  close(): void;
  nextSessionOrder(sessionId: string): number;
  saveRunStatus(status: RuntimeRunStatus, actor?: RuntimeIndependentActorRef,
    expected?: PersistedRuntimeRunStatus): RuntimeRunStatus;
  saveGenerationRecovery(runId: string, recovery: RuntimeGenerationRecovery): void;
  loadGenerationRecovery(runId: string): RuntimeGenerationRecovery | undefined;
  claimGenerationRecovery(runId: string, expectedRevision: number, prepare?: () => void): void;
  saveRunShellCleanups(runId: string, references: readonly ManagedRunChildProcessReference[], expectedRevision: number): void;
  requestRunStop(
    runId: string,
    reason: string,
    ownedUnknownOwnerId?: string,
  ): PersistedRuntimeRunStop;
  loadRunStatus(runId: string): PersistedRuntimeRunStatus | undefined;
  loadRunStatuses(): readonly PersistedRuntimeRunStatus[];
  loadSessionSettings(sessionId: string): RuntimeSessionSettings;
  saveSessionSettings(
    sessionId: string,
    settings: RuntimeSessionSettings,
  ): void;
  loadSessionSettingsVersioned(
    sessionId: string,
  ): RuntimeVersionedValue<RuntimeSessionSettings>;
  saveSessionSettingsVersioned(
    sessionId: string,
    settings: RuntimeVersionedValue<RuntimeSessionSettings>,
  ): void;
  loadPermissionGrants(): RuntimeVersionedValue<
    readonly RuntimePermissionGrant[]
  >;
  savePermissionGrants(
    grants: RuntimeVersionedValue<readonly RuntimePermissionGrant[]>,
  ): void;
}

export interface RuntimeSessionAdmission {
  assertCreate(input: RuntimeCreateSessionInput): void;
  assertFilter(filter: RuntimeSessionFilter | undefined): void;
  admitsData(data: KodaXSessionData): boolean;
  admitsSummary(summary: Pick<SessionSummary, 'runtimeInfo'>): boolean;
  assertCachedIdentity(
    sessionId: string,
    identity: { readonly surface?: string; readonly profileId?: string },
  ): void;
  admitsSession(sessionId: string): Promise<boolean>;
  assertRunAccess(sessionId: string): Promise<void>;
  loadRequired(
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<KodaXSessionData>;
  captureRequired(
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<SessionReadCapture>;
  loadExecutable(sessionId: string): Promise<KodaXSessionData>;
}

export interface RuntimeSessionOperationGate {
  run<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type RuntimeSessionSettingsListener = (
  sessionId: string,
  current: RuntimeVersionedValue<RuntimeSessionSettings>,
  patch: RuntimeSessionSettingsPatch,
) => void;

export interface RuntimeSessionSettingsOwner {
  persistCurrent(sessionId: string): Promise<void>;
  read(
    sessionId: string,
  ): Promise<RuntimeVersionedValue<RuntimeSessionSettings>>;
  peek(
    sessionId: string,
  ): RuntimeVersionedValue<RuntimeSessionSettings> | undefined;
  /** `patch` must already be canonical; its caller validates once and reads the same shape. */
  update(
    sessionId: string,
    patch: RuntimeSessionSettingsPatch,
    expectedRevision: number | undefined,
    validate: (settings: RuntimeSessionSettings) => void,
  ): Promise<RuntimeVersionedValue<RuntimeSessionSettings>>;
  subscribe(listener: RuntimeSessionSettingsListener): RuntimeSubscription;
  release(sessionId: string): void;
}

export type WorkflowHostLimits = NonNullable<RuntimeKodaXOptions['workflowHostPolicy']>;

export interface LegacyWorktreeResult {
  readonly root: string;
}

export interface LegacyWorktreeEvidence {
  readonly createdRoots: readonly string[];
  readonly removedRoots: readonly string[];
  readonly witnessedCreate: boolean;
}

export type ManagedContextRetentionSlot = NonNullable<NonNullable<KodaXOptions['session']>['managedContextRetention']>;

export interface RuntimeAgentActorRegistry {
  ownsAdmittedSession(sessionId: string): boolean;
  quiesceClient(principalId: string): ReturnType<CodingActorSession['quiesceClient']>;
  forSession(
    sessionId: string,
    maxConcurrentThreads?: number,
  ): Promise<CodingActorSession>;
  root(sessionId: string): Promise<AgentActorClient>;
  activeTurns(
    admits: RuntimeSessionAdmission['admitsSummary'],
    signal?: AbortSignal,
  ): Promise<readonly RuntimeActiveAgentTurn[]>;
  mutateSessionFile<T>(
    sessionId: string,
    operation: "mutate" | "archive" | "unarchive" | "delete",
    mutation: (ownerId?: string) => Promise<T>,
  ): Promise<T>;
  /**
   * Replaces a fenced controller with a fresh one that reclaims the Actor tree
   * from disk, as restart recovery would. Returns the registered controller,
   * or undefined when the Session is no longer registered.
   */
  rebuild(sessionId: string, stale: CodingActorSession): Promise<CodingActorSession | undefined>;
  close(reason: string): Promise<void>;
}

export interface RuntimeEventEmissionScope {
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
}

export interface RuntimeEventMergePlan {
  readonly key: string;
  readonly mode: "append_text" | "append_tool_input" | "latest";
  readonly bytes: number;
  readonly preserveFirst?: boolean;
}

export interface PendingRuntimeEventEmission {
  readonly type: RuntimeEventType;
  readonly payload: unknown;
  readonly scope: RuntimeEventEmissionScope;
  readonly time: string;
  readonly merge?: RuntimeEventMergePlan;
}

export interface RuntimeSessionLiveProjectionState {
  readonly iterationsByRun: Record<string, { readonly current: number; readonly max: number }>;
  readonly assistantTextByRun: Record<string, string>;
  readonly thinkingTextByRun: Record<string, string>;
  readonly outputSegmentsByRun: Record<string, KodaXOutputSegmentProjection>;
  readonly activeTools: Map<string, RuntimeActiveToolProjection>;
  readonly pendingUserInputs: Map<string, RuntimePendingUserInputProjection>;
  readonly managedTasks: Map<string, RuntimeManagedTaskProjection>;
  todo: unknown;
}

export type RuntimeStatusLockOwnerState = "alive" | "gone" | "unknown";

export interface RuntimeStatusLockRecord {
  readonly pid: number;
  readonly createdAt: number;
  readonly token: string;
  readonly processStartIdentity?: string;
  readonly ticket?: number;
}

export interface AbandonedRuntimeLockFile {
  readonly family: string;
  readonly token: string;
  readonly kind: "blocking" | "candidate" | "unpublished";
  readonly fileIdentity?: RuntimeStatusLockFileIdentity;
}

export interface RuntimeStatusLockFileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export type RuntimeShellCleanupReference = ManagedRunChildProcessReference & { readonly deferred?: true };

export interface RuntimeDiagnosticIdentityPayload {
  readonly contextId?: string;
  readonly contextKind?: "root" | "child";
  readonly parentContextId?: string;
  readonly agentId?: string;
}

export interface NormalizedRuntimeRunInput {
  readonly prompt: string;
  readonly inputArtifacts: readonly KodaXInputArtifact[];
}

export type RuntimeRunInputOperation =
  "runtime.runs.start" | "runtime.runs.submitInput";

export type RuntimeHistorySnapshotViewKind = "transcript" | "conversation";

export type RuntimeHistorySnapshotEntry =
  | SessionTranscriptEntry
  | SessionConversationHistoryEntry;

export interface RuntimeConversationSnapshotMetadata {
  readonly sourceRevision: string;
  readonly status: SessionConversationHistoryStatus;
  readonly issues: readonly SessionConversationHistoryIssue[];
  readonly boundaryRevision: string;
}

export interface RuntimeTranscriptPageCursor {
  readonly kind: "page";
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly end: number;
}

export interface RuntimeConversationCachePageCursor {
  readonly kind: "conversation_cache_page";
  readonly view: "conversation";
  readonly revision: string;
  readonly end: number;
}

export interface RuntimeTranscriptChunkCursor {
  readonly kind: "entry";
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly entryIndex: number;
  readonly offset: number;
}

export interface RuntimeTranscriptSnapshotEntryDescriptor {
  readonly offset: number;
  readonly byteLength: number;
  readonly chunkDigests: readonly string[];
  readonly entryId?: string;
  readonly boundaryId?: string;
}

export interface RuntimeTranscriptSnapshotView {
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly sourceRevision: string;
  readonly filePath: string;
  readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
  readonly conversation?: RuntimeConversationSnapshotMetadata;
}

export interface RuntimeHistorySliceItem {
  readonly index: number;
  readonly entryId?: string;
  readonly boundaryId?: string;
  readonly byteLength: number;
  readonly oversized: boolean;
  readonly entry?: RuntimeHistorySnapshotEntry;
}

export interface RuntimeHistorySlice {
  readonly entries: readonly RuntimeHistorySliceItem[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeHistoryEntryChunkInput {
  readonly revision: string;
  readonly entryIndex: number;
  readonly cursor?: string;
}

export interface RuntimeHistoryEntryChunk {
  readonly revision: string;
  readonly entryIndex: number;
  readonly entryId?: string;
  readonly boundaryId?: string;
  readonly data: string;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export type RuntimeStringSettingKey =
  | "provider"
  | "model"
  | "permissionMode"
  | "executionCwd"
  | "autoModeClassifierModel";

export interface RuntimeFailureClassification {
  readonly failureKind: RuntimeRunFailureKind;
  readonly stage: RuntimeFailureStage;
  readonly providerErrorCode: RuntimeProviderErrorCode;
  readonly skillName?: string;
}

export interface RuntimeFailureFacts {
  readonly name: string;
  readonly status?: number;
  readonly code?: string;
  readonly stableHint?: string;
  readonly metadataStage?: string;
  readonly errorClass: ReturnType<typeof classifyResilienceError>["errorClass"];
}

export interface RuntimeAutoModeGuardrailCacheEntry {
  readonly runId: string;
  readonly projectRoot: string;
  readonly executionCwd: string;
  readonly classifierModel?: string;
  readonly guardrail: RuntimeOwnedAutoModeGuardrail;
}

/**
 * FEATURE_298 T14: the runtime-owned auto-mode guardrail. The engine-side
 * beforeTool verdict is authoritative for the current call; host-boundary
 * escalation reviews the current call against the dispatch-time context that
 * is held directly (single slot, matched by the runner's call id).
 */
export interface RuntimeOwnedAutoModeGuardrail extends ToolGuardrail {
  prepare?(): Promise<void>;
  consumeAllowedCall(call: RunnerToolCall): boolean;
  clearAllowedCalls(): void;
  reviewHostCall(
    call: RunnerToolCall,
    permissionMode?: KodaXShellHostExecutionRequest["permissionMode"],
  ): Promise<GuardrailVerdict>;
}

export interface RuntimePermissionPolicyFacts {
  /** The mcp_call target declares readOnlyHint without a destructive hint. */
  readonly mcpReadOnly?: boolean;
}
