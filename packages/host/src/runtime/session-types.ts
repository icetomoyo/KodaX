import type { RuntimeCredentialBinding, RuntimeExecutionAuthorization } from '../client-host-authorization.js';
import type { SessionViewObserveOptions } from '../session-view.js';
import type { KodaXExtensionSessionRecord, KodaXGoalState, KodaXSessionHistoryHit } from '@kodax-ai/agent';
import type {
  AutoModeStats,
  KodaXManagedTaskStatusEvent,
  KodaXOptions,
  KodaXOutputSegmentProjection,
  KodaXReasoningMode,
  KodaXShellExecutionContract,
} from '@kodax-ai/coding';
import type {
  ClientCreateSessionInput,
  ClientHistoryPage,
  ClientHistoryReadOptions,
  ClientHistorySearchInput,
  ClientHistorySearchResult,
  ClientHistoryTurnResolution,
  ClientHistoryTurnSelector,
  ClientHistoryTurnTarget,
  ClientItemContent,
  ClientItemReadOptions,
  ClientLineageSummary,
  ClientObservation,
  ClientPromoteSessionInput,
  ClientReadOptions,
  ClientSession,
  ClientSessionFilter,
  ClientSessionPolicy,
  ClientSessionPromotionResult,
  ClientSessionSummary,
  ClientSessionView,
} from '@kodax-ai/coding/client-contract';
import type {
  CompactSessionResult,
  FullTranscriptSessionData,
  SessionConversationHistoryData,
  SessionConversationHistoryEntry,
  SessionConversationHistoryIssue,
  SessionConversationHistoryStatus,
  SessionTranscriptEntry,
} from '../headless.js';
import type { RuntimeFailureDetail, RuntimeInterruptInputStatus, RuntimeRunPhase, RuntimeRunStage, RuntimeRunStatus, RuntimeRunStopStatus, RuntimeSessionCancelInput, RuntimeSessionCancelReceipt, RuntimeSessionSchedules, RuntimeSessionStatus, RuntimeTerminalFact } from './run-types.js';
import type { KodaXRuntimeMode } from './types.js';
import type { RuntimeEventListener, RuntimeSubscription, RuntimeToolSandboxEventPayload } from './event-types.js';
import type { RuntimePermissionRequest } from './interaction-types.js';

export interface RuntimeCreateSessionInput extends ClientCreateSessionInput {}

export type RuntimeSession = ClientSession;

export type RuntimePromoteSessionInput = ClientPromoteSessionInput;

export type RuntimeSessionPromotionResult = ClientSessionPromotionResult;

/** Payload emitted when an executing run binds its provider session. */
export interface RuntimeRunSessionLoadedEventPayload {
  readonly provider: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly iteration?: number;
}

/** Durable compatibility event emitted when a run binds its provider session. */
export type RuntimeSessionLoadedEventPayload =
  RuntimeSession | RuntimeRunSessionLoadedEventPayload;

export type RuntimeSessionSummary = ClientSessionSummary;

export type RuntimeTranscript = FullTranscriptSessionData;

export interface RuntimeConversationHistory extends SessionConversationHistoryData {
  /** Content-derived identity shared by direct and paged conversation reads. */
  readonly revision: string;
}

export interface RuntimeConversationHistorySliceEntry {
  readonly index: number;
  readonly boundaryId?: string;
  readonly byteLength: number;
  readonly oversized: boolean;
  readonly entry?: SessionConversationHistoryEntry;
}

export interface RuntimeConversationHistorySlice {
  readonly locatedBoundaryId?: string;
  readonly newerCursor?: string;
  readonly revision: string;
  readonly sourceRevision: string;
  readonly status: SessionConversationHistoryStatus;
  readonly issues: readonly SessionConversationHistoryIssue[];
  readonly entries: readonly RuntimeConversationHistorySliceEntry[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeConversationHistoryPageInput {
  readonly around?: ClientHistoryReadOptions['around'];
  readonly sessionId: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RuntimeTranscriptSliceEntry {
  readonly index: number;
  readonly entryId?: string;
  readonly byteLength: number;
  readonly oversized: boolean;
  readonly entry?: SessionTranscriptEntry;
}

export interface RuntimeTranscriptSlice {
  readonly revision: string;
  readonly entries: readonly RuntimeTranscriptSliceEntry[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeTranscriptPageInput {
  readonly sessionId: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RuntimeReadOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RuntimeSessionObserveOptions extends RuntimeReadOptions {
  /**
   * Event-stream observers never read the snapshot, so handoff events the
   * snapshot already reflects are delivered instead of deduplicated against
   * the snapshot seq.
   */
  readonly deliverHandoffEvents?: boolean;
}

export interface RuntimeSessionDiagnosticsInput extends RuntimeReadOptions {
  readonly sessionId: string;
  /** Select one Run control record; otherwise the authoritative Session Run is used. */
  readonly runId?: string;
}

/** Bounded support classification; `unknown` settlement remains fail-closed. */
export type RuntimeSessionDiagnosticErrorCode =
  | "run_control_unknown"
  | "run_status_unknown"
  | "owner_liveness_unconfirmed"
  | "owner_recovery_required"
  | "stop_outcome_unconfirmed"
  | "actor_settlement_retrying"
  | "actor_settlement_not_persisted"
  | "run_settlement_not_persisted"
  | "run_failed"
  | "terminal_time_unknown";

export interface RuntimeSessionDiagnosticError {
  readonly code: RuntimeSessionDiagnosticErrorCode;
  readonly message: string;
}

export interface RuntimeSessionDiagnosticRun {
  readonly controlRecord: "present" | "unknown";
  readonly runId?: string;
  readonly turnId?: string;
  readonly state: "queued" | "active" | "terminal" | "unknown";
  readonly phase?: RuntimeRunPhase;
  readonly stage: RuntimeRunStage | "unknown";
  readonly stageChangedAt?: string;
  readonly terminalAt?: string;
  readonly terminalTimeKnown: boolean;
  readonly terminal?: RuntimeTerminalFact;
  readonly failureDetail?: RuntimeFailureDetail;
  readonly activeSubtaskCount: number | null;
  readonly activeSubtaskCountSource: "run_status" | "unknown";
  readonly stop?: RuntimeRunStopStatus;
  readonly interruptInputs?: readonly RuntimeInterruptInputStatus[];
  readonly errors: readonly RuntimeSessionDiagnosticError[];
}

export interface RuntimeSessionDiagnostics {
  readonly schemaVersion: 1;
  readonly captureStartedAt: string;
  readonly capturedAt: string;
  readonly sdkVersion: string;
  readonly runtimeVersion: string;
  readonly daemonVersion: string | null;
  readonly runtimeId: string;
  readonly runtimeMode: KodaXRuntimeMode;
  readonly sessionId: string;
  readonly observation: {
    readonly seq: number;
    readonly transcriptRevision: string;
  };
  readonly run: RuntimeSessionDiagnosticRun;
}

export interface RuntimeTranscriptEntryChunkInput {
  readonly sessionId: string;
  readonly revision: string;
  readonly entryIndex: number;
  readonly cursor?: string;
}

export interface RuntimeTranscriptEntryChunk {
  readonly revision: string;
  readonly entryIndex: number;
  readonly entryId?: string;
  readonly encoding: "base64-json";
  readonly data: string;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeConversationHistoryEntryChunk {
  readonly revision: string;
  readonly entryIndex: number;
  readonly boundaryId?: string;
  readonly encoding: "base64-json";
  readonly data: string;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeConversationHistoryEntryChunkInput {
  readonly sessionId: string;
  readonly revision: string;
  readonly entryIndex: number;
  readonly cursor?: string;
}

export interface RuntimeTranscriptSearchInput {
  readonly sessionId: string;
  readonly query: string;
  readonly limit?: number;
  readonly role?: "user" | "assistant";
  readonly scope?: "compacted" | "all";
}

export interface RuntimeTranscriptSearchHit extends KodaXSessionHistoryHit {
  /** Index accepted by transcriptEntryChunk for this exact transcript revision. */
  readonly entryIndex: number;
}

export interface RuntimeTranscriptSearchResult {
  readonly revision: string;
  readonly hits: readonly RuntimeTranscriptSearchHit[];
}

export type RuntimeSessionFilter = ClientSessionFilter;

export interface RuntimeForkSessionInput {
  readonly turn?: ClientHistoryTurnTarget;
  readonly before?: boolean;
  readonly sessionId: string;
  readonly selector?: string;
  readonly newSessionId?: string;
  readonly title?: string;
  readonly historyBoundary?: RuntimeConversationHistoryBoundary;
  /** Makes the fork once: the same request sent again answers with the Session it made. It chooses the id, so `newSessionId` cannot be sent with it. */
  readonly requestId?: string;
}

export interface RuntimeRecoverSessionInput {
  readonly sessionId: string;
  readonly title?: string;
  readonly reason?: string;
  /** Recovers once: the same request sent again answers with the Session it made. */
  readonly requestId?: string;
}

export interface RuntimeConversationHistoryBoundary {
  readonly entryId: string;
  readonly sourceRevision: string;
  readonly startEntryId?: string;
  readonly kind?: 'turn_end';
}

export type RuntimePermissionMode =
  | "plan"
  | "accept-edits"
  | "auto"
  | "full-access";

export type RuntimePermissionModeInput =
  | RuntimePermissionMode
  | "auto-in-project";

export type RuntimeCompactionReasoning = boolean | {
  readonly effort: NonNullable<KodaXOptions["effort"]>;
};

export interface RuntimeSessionSettings {
  readonly planModeEffort?: KodaXOptions["effort"];
  readonly repoIntelligenceMode?: NonNullable<KodaXOptions['context']>['repoIntelligenceMode'];
  readonly repoIntelligenceTrace?: boolean;
  /** Shared manual/automatic summary policy; independent of the main turn's effort. */
  readonly compactionReasoning?: RuntimeCompactionReasoning;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: KodaXOptions["effort"];
  readonly thinking?: boolean;
  readonly reasoningMode?: KodaXReasoningMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly executionCwd?: string;
  readonly shellExecution?: KodaXShellExecutionContract;
  /** Additional Skill discovery directories for this Session. */
  readonly skillDirs?: readonly string[];
  /** Directories outside the project this Session writes to as if they were in it. */
  readonly writableRoots?: readonly string[];
  /** Directories mounted read-only for this Session. */
  readonly readOnlyRoots?: readonly string[];
  readonly agentMode?: KodaXOptions["agentMode"];
  readonly workMode?: KodaXOptions["workMode"];
  /** Tool orchestration shape; absent means Script cells (`script`). Not fixed by the work-mode lock. */
  readonly toolMode?: KodaXOptions["toolMode"];
  readonly autoModeClassifierModel?: string;
  /** Auto-compaction percentage threshold, normalized to the inclusive 15-90 range. */
  readonly compactionTriggerPercent?: number;
  /** Optional absolute auto-compaction threshold. Missing or zero is inactive. */
  readonly compactionTriggerTokens?: number;
  /** Per-run iteration fuse; unset falls back to the engine default. */
  readonly maxIter?: number;
}

export interface RuntimeSessionSettingsPatch {
  readonly planModeEffort?: KodaXOptions["effort"] | null;
  readonly repoIntelligenceMode?: RuntimeSessionSettings['repoIntelligenceMode'] | null;
  readonly repoIntelligenceTrace?: boolean | null;
  readonly compactionReasoning?: RuntimeCompactionReasoning | null;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly effort?: KodaXOptions["effort"] | null;
  readonly thinking?: boolean | null;
  readonly reasoningMode?: KodaXReasoningMode | null;
  readonly permissionMode?: RuntimePermissionModeInput | null;
  readonly executionCwd?: string | null;
  readonly shellExecution?: KodaXShellExecutionContract | null;
  readonly skillDirs?: readonly string[] | null;
  readonly writableRoots?: readonly string[] | null;
  readonly readOnlyRoots?: readonly string[] | null;
  readonly agentMode?: KodaXOptions["agentMode"] | null;
  readonly workMode?: KodaXOptions["workMode"] | null;
  readonly toolMode?: KodaXOptions["toolMode"] | null;
  readonly autoModeClassifierModel?: string | null;
  readonly compactionTriggerPercent?: number | null;
  readonly compactionTriggerTokens?: number | null;
  readonly maxIter?: number | null;
}

export interface RuntimeAppendNoticeInput {
  readonly sessionId: string;
  readonly content: string;
  readonly source?: string;
  /** Names the request. Sent again, it is answered with the notice it added the first time. */
  readonly requestId?: string;
}

export interface RuntimeRewindSessionInput {
  readonly turn?: ClientHistoryTurnTarget;
  readonly sessionId: string;
  readonly selector?: string;
  readonly expectedHead?: string | null;
  readonly historyBoundary?: RuntimeConversationHistoryBoundary;
}

/** Host-confirmed alias backed by an existing interrupt delivery event. */
export interface RuntimeConfirmIdentityAliasInput {
  readonly sessionId: string;
  readonly sourceEntryId: string;
  readonly targetEntryId: string;
  /** Latest conversation source revision. On data_changed, reload and revalidate
   * before retrying; a cold Runtime's Actor claim can also change this revision. */
  readonly expectedSourceRevision: string;
  readonly confirmationReference: string;
  readonly delivery: {
    readonly runId: string;
    readonly inputId: string;
    readonly eventId: string;
  };
}

export interface RuntimeSetActiveEntryInput {
  readonly sessionId: string;
  readonly entryId: string;
  /** FEATURE_298 T34 — summarize the abandoned branch before switching (REPL /branch semantics). */
  readonly summarizeCurrentBranch?: boolean;
  /** The active entry the caller read. A switch already in place is answered whatever the head; any other needs this head. */
  readonly expectedHead?: string | null;
}

export interface RuntimeCompactSessionInput {
  readonly sessionId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly customInstructions?: string;
  readonly contextWindow?: number;
  /** Override the Session percentage threshold used to size the protected tail. */
  readonly triggerPercent?: number;
  /** Override the Session absolute threshold used to size the protected tail. */
  readonly triggerTokens?: number;
  /** Daemon-issued credential lease used only by this compaction operation. */
  readonly credential?: RuntimeCredentialBinding;
  /**
   * Names this request. Sent again under the same id, it is answered with the
   * compaction the first one made instead of compacting what is left a second time.
   */
  readonly requestId?: string;
}

/**
 * FEATURE_298 T30 — agent mutations carry their own domain identity
 * (followup expectedRevision, actor turn semantics); the generic operation
 * envelope is deliberately not part of this contract.
 */
export interface RuntimeAgentOperationOptions {
  readonly credential?: RuntimeCredentialBinding;
  readonly authorization?: RuntimeExecutionAuthorization;
}

export interface RuntimeAgentFollowupOptions extends RuntimeAgentOperationOptions {
  readonly expectedRevision?: number;
}

export interface RuntimeCompactSessionResult extends CompactSessionResult {
  readonly session?: RuntimeSession;
}

export interface RuntimeVersionedValue<T> {
  readonly revision: number;
  readonly value: T;
}

export interface RuntimeVersionedUpdateOptions {
  readonly expectedRevision: number;
}

export interface RuntimeActiveToolProjection {
  readonly key: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly started: unknown;
  readonly progress?: unknown;
  readonly sandbox?: RuntimeToolSandboxEventPayload;
}

export interface RuntimePendingUserInputProjection {
  readonly requestId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly detail: unknown;
}

export interface RuntimeManagedTaskProjection {
  readonly runId: string;
  readonly turnId?: string;
  readonly status: KodaXManagedTaskStatusEvent;
}

export interface RuntimeSessionLiveProjection {
  readonly iterationsByRun?: Readonly<Record<string, { readonly current: number; readonly max: number }>>;
  readonly assistantTextByRun: Readonly<Record<string, string>>;
  readonly thinkingTextByRun: Readonly<Record<string, string>>;
  readonly outputSegmentsByRun: Readonly<
    Record<string, KodaXOutputSegmentProjection>
  >;
  readonly activeTools: readonly RuntimeActiveToolProjection[];
  readonly todo?: unknown;
  readonly pendingUserInputs: readonly RuntimePendingUserInputProjection[];
  readonly managedTasks: readonly RuntimeManagedTaskProjection[];
}

export interface RuntimeSessionObservationSnapshot {
  readonly runtimeId: string;
  /** Live event ordering high-water at capture; events with seq <= this are already reflected in the snapshot. */
  readonly seq: number;
  /** Content-derived token for the transcript captured at this observation boundary. */
  readonly transcriptRevision: string;
  readonly session: RuntimeSession;
  readonly transcript: RuntimeTranscriptSlice | null;
  readonly settings: RuntimeVersionedValue<RuntimeSessionSettings>;
  readonly runs: readonly RuntimeRunStatus[];
  readonly pendingPermissions: readonly RuntimePermissionRequest[];
  readonly live: RuntimeSessionLiveProjection;
}

export interface RuntimeSessionObservation extends RuntimeSubscription {
  readonly snapshot: RuntimeSessionObservationSnapshot;
  readonly invalidated: Promise<RuntimeObservationInvalidation>;
}

export interface RuntimeObservationInvalidation {
  readonly code: "observation_invalidated";
  readonly reason:
    | "event_overflow"
    | "event_order"
    | "delivery_failed"
    | "runtime_changed"
    | "transport_disconnected";
  readonly runtimeId: string;
  readonly message: string;
}

export interface RuntimeSessionService {
  resolveHistoryTurn(sessionId: string, selector: ClientHistoryTurnSelector, options?: ClientReadOptions): Promise<ClientHistoryTurnResolution>;
  observeView(sessionId: string, listener: (view: ClientSessionView) => void, options?: SessionViewObserveOptions): Promise<ClientObservation>;
  readViewItem(sessionId: string, itemId: string, options?: ClientItemReadOptions): Promise<ClientItemContent | null>;
  readHistory(
    sessionId: string,
    options?: ClientHistoryReadOptions,
  ): Promise<ClientHistoryPage>;
  readHistoryEntry(
    sessionId: string,
    itemId: string,
    options?: ClientItemReadOptions,
  ): Promise<ClientItemContent | null>;
  searchHistory(
    sessionId: string,
    input: ClientHistorySearchInput,
  ): Promise<ClientHistorySearchResult>;
  readGoal(sessionId: string): Promise<KodaXGoalState | null>;
  createGoal(input: {
    readonly sessionId: string;
    readonly objective: string;
    readonly tokenBudget?: number;
  }): Promise<KodaXGoalState>;
  /** Revises an active/paused/blocked/budget_limited goal in place while preserving its id and usage ledger. */
  updateGoal(input: {
    readonly sessionId: string;
    readonly goalId?: string;
    readonly objective?: string;
    readonly tokenBudget?: number | null;
  }): Promise<KodaXGoalState>;
  pauseGoal(sessionId: string): Promise<KodaXGoalState>;
  /** With `tokenBudget`, the goal takes that limit, which also takes up a `budget_limited` goal. */
  resumeGoal(sessionId: string, options?: { readonly tokenBudget?: number }): Promise<KodaXGoalState>;
  clearGoal(sessionId: string): Promise<void>;
  /** Adds tokens spent for the goal outside the Session, as by work an embedder ran elsewhere. */
  chargeGoal(input: { readonly sessionId: string; readonly tokens: number }): Promise<void>;
  readLineage(sessionId: string): Promise<ClientLineageSummary | null>;
  labelEntry(input: {
    readonly sessionId: string;
    readonly selector: string;
    readonly label?: string;
  }): Promise<ClientLineageSummary>;
  cancel(input: RuntimeSessionCancelInput): Promise<RuntimeSessionCancelReceipt>;
  /**
   * Stops the Session's background work. With `shellId`, only that background
   * shell command; without, every background shell command and every child
   * Agent still at work. Stopping the Session's turn leaves this work running.
   * Notices from the stopped child Agents wait for the user's next input.
   * `stopped` counts what was asked to stop; work that already ended is not counted.
   */
  stopBackground(input: { readonly sessionId: string; readonly shellId?: string }): Promise<{ readonly stopped: number }>;
  /** Schedules that start a turn of a Session when they come due. */
  readonly schedules: RuntimeSessionSchedules;
  create(input?: RuntimeCreateSessionInput): Promise<RuntimeSession>;
  rename(input: { readonly sessionId: string; readonly title?: string }): Promise<RuntimeSession>;
  promote(input: RuntimePromoteSessionInput): Promise<RuntimeSessionPromotionResult>;
  /** Replaces the private MCP servers of an idle Session. */
  updateMcpServers(sessionId: string, servers: Readonly<Record<string, unknown>>): Promise<{ updated: boolean; servers: string[] }>;
  /** Replaces the policy for future Runs. With ifPrompt, updates only the matching prompt. */
  updatePolicy(input: {
    readonly sessionId: string;
    readonly policy: ClientSessionPolicy;
    readonly ifPrompt?: ClientSessionPolicy['prompt'] | null;
  }): Promise<RuntimeSession>;
  readPromotion(sessionId: string, requestId: string): Promise<RuntimeSessionPromotionResult | null>;
  load(
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeSession>;
  list(
    filter?: RuntimeSessionFilter,
  ): Promise<readonly RuntimeSessionSummary[]>;
  status(sessionId: string): Promise<RuntimeSessionStatus>;
  transcript(
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeTranscript | null>;
  transcriptPage(
    input: RuntimeTranscriptPageInput,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeTranscriptSlice | null>;
  transcriptEntryChunk(
    input: RuntimeTranscriptEntryChunkInput,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeTranscriptEntryChunk | null>;
  transcriptSearch(
    input: RuntimeTranscriptSearchInput,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeTranscriptSearchResult | null>;
  conversation(
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeConversationHistory | null>;
  conversationPage(
    input: RuntimeConversationHistoryPageInput,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeConversationHistorySlice | null>;
  conversationEntryChunk(
    input: RuntimeConversationHistoryEntryChunkInput,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeConversationHistoryEntryChunk | null>;
  observe(
    sessionId: string,
    listener: RuntimeEventListener,
    options?: RuntimeSessionObserveOptions,
  ): Promise<RuntimeSessionObservation>;
  /**
   * Captures a bounded, read-only diagnostic boundary without recovering,
   * taking over, or otherwise mutating Session or Run state.
   */
  diagnostics(
    input: RuntimeSessionDiagnosticsInput,
  ): Promise<RuntimeSessionDiagnostics>;
  openSide(sessionId: string): Promise<RuntimeSession>;
  fork(input: RuntimeForkSessionInput): Promise<RuntimeSession | null>;
  recover(input: RuntimeRecoverSessionInput): Promise<RuntimeSession>;
  getSettings(sessionId: string): Promise<RuntimeSessionSettings>;
  getSettingsVersioned(
    sessionId: string,
  ): Promise<RuntimeVersionedValue<RuntimeSessionSettings> & { readonly workModeLocked?: boolean }>;
  /** Runtime-owned Auto classifier state used by diagnostics and status UI. */
  getAutoModeStats(sessionId: string): Promise<AutoModeStats | undefined>;
  updateSettings(
    sessionId: string,
    patch: RuntimeSessionSettingsPatch,
  ): Promise<RuntimeSessionSettings>;
  updateSettingsVersioned(
    sessionId: string,
    patch: RuntimeSessionSettingsPatch,
    options: RuntimeVersionedUpdateOptions,
  ): Promise<RuntimeVersionedValue<RuntimeSessionSettings> & { readonly workModeLocked?: boolean }>;
  appendNotice(
    input: RuntimeAppendNoticeInput,
  ): Promise<SessionTranscriptEntry | null>;
  rewind(input: RuntimeRewindSessionInput): Promise<RuntimeSession | null>;
  confirmIdentityAlias(input: RuntimeConfirmIdentityAliasInput): Promise<KodaXExtensionSessionRecord>;
  /** Single-session summary read used for targeted HostDocument updates without full directory scans. */
  readSummary?(sessionId: string): Promise<RuntimeSession | null>;
  /** Pure in-memory update of a cached Session summary's `lastRun` field. */
  attachLastRun?<Session extends ClientSession>(session: Session): Session;
  setActiveEntry(
    input: RuntimeSetActiveEntryInput,
  ): Promise<RuntimeSession | null>;
  compact(
    input: RuntimeCompactSessionInput,
  ): Promise<RuntimeCompactSessionResult>;
  archive(sessionId: string): Promise<void>;
  unarchive(sessionId: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
  /** Sweeps unobserved orphan `temporary: true` Sessions with no active Runs. */
  sweepTemporary?(options?: { readonly minIdleMs?: number; readonly signal?: AbortSignal }): Promise<number>;
}
