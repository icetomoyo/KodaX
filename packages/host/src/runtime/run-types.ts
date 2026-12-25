import type {
  RuntimeCredentialBinding,
  RuntimeExecutionAuthorization,
  RuntimeExecutionBindingSnapshot,
  RuntimeExecutionProfile,
} from '../client-host-authorization.js';
import type { ProductExecutionContext } from '../product-execution-authorization.js';
import type { RuntimeRequester } from '../requester-identity.js';
import type { SessionWake } from '../session-wake.js';
import type { AgentDispatchContext } from '@kodax-ai/agent';
import type {
  KodaXContextOptions,
  KodaXEvents,
  KodaXExecutionFailure,
  KodaXImageInputArtifact,
  KodaXInputArtifact,
  KodaXInputArtifactSource,
  KodaXOptions,
  KodaXReasoningMode,
  KodaXResult,
  KodaXSessionScheduleInfo,
  KodaXSkillInvocationErrorCode,
  KodaXVideoInputArtifact,
} from '@kodax-ai/coding';
import type { ClientHandoffInteractionOptions, ClientInputAcceptance, ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import type { KodaXContextOverflowFacts } from '@kodax-ai/llm';
import type { KodaXRuntime } from './types.js';
import type { RuntimeDaemonManagementService } from './workflow-status-types.js';

export type RuntimeRunPhase =
  | "queued"
  | "running"
  | "waiting_agent"
  | "recovering"
  | "waiting_permission"
  | "waiting_user_input"
  | "unknown"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type RuntimeRunStage =
  | "queued"
  | "executing"
  | "waiting_agent"
  | "recovering"
  | "finalizing"
  | "terminal"
  | "unknown"
  | "starting"
  | "routing"
  | "preflight"
  | "round"
  | "worker"
  | "upgrade"
  | "verifying";

export interface RuntimeSessionStatus {
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly phase: "idle" | RuntimeRunPhase;
  readonly observedAt: string;
  readonly runId?: string;
}

export type RuntimeRunMode =
  /** @deprecated Retired and ignored; the Run handle reports it in `warnings`. */
  | "coding"
  | "managed_task";

export interface RuntimeTextInput {
  readonly type: "text";
  readonly text: string;
}

export interface RuntimeImageInput {
  readonly type: "image";
  readonly path: string;
  readonly mediaType?: KodaXImageInputArtifact["mediaType"];
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
}

export interface RuntimeFileInput {
  readonly type: "file";
  readonly path: string;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
}

export interface RuntimeVideoInput {
  readonly type: "video";
  readonly path: string;
  readonly mediaType: KodaXVideoInputArtifact["mediaType"];
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
}

export interface RuntimeArtifactRefInput {
  readonly type: "artifact_ref";
  readonly artifactId: string;
  readonly description?: string;
}

export type RuntimeInput =
  | RuntimeTextInput
  | RuntimeImageInput
  | RuntimeFileInput
  | RuntimeVideoInput
  | RuntimeArtifactRefInput;

export type RuntimePermissionBroker = "runtime" | "client";

export interface RuntimeStartRunInput {
  readonly authorization?: RuntimeExecutionAuthorization;
  readonly sessionId: string;
  /** Stable product identity for an explicit tool invocation. */
  readonly inputId?: string;
  readonly prompt?: string;
  readonly input?: RuntimeInput | readonly RuntimeInput[];
  readonly mode?: RuntimeRunMode;
  readonly permissionBroker?: RuntimePermissionBroker;
  readonly options?: RuntimeKodaXOptions;
  /** Host-derived dispatch identity; never accepted from an LLM tool payload. */
  readonly agentContext?: AgentDispatchContext;
  /** Daemon-issued lease binding; contains no credential material. */
  readonly credential?: RuntimeCredentialBinding;
  /** Daemon-issued host capability binding. Unbound runs never inherit it. */
  readonly hostTools?: { readonly leaseId: string };
}

export interface RuntimeSubmitInput {
  readonly sessionId: string;
  readonly afterRunId: string;
  readonly delivery: "after_turn" | "interrupt";
  readonly input: RuntimeInput | readonly RuntimeInput[];
  /** Continuations receive only bindings explicitly supplied for this input. */
  readonly credential?: RuntimeCredentialBinding;
  readonly hostTools?: { readonly leaseId: string };
}

export type RuntimeSubmitInputResult =
  | {
      readonly accepted: true;
      readonly delivery: "after_turn";
      readonly runId: string;
      readonly sessionId: string;
      readonly afterRunId: string;
      readonly sessionOrder: number;
    }
  | {
      readonly accepted: true;
      readonly delivery: "interrupt";
      readonly inputId: string;
      /** The existing active Run that owns this input; no new Run is created. */
      readonly runId: string;
      readonly sessionId: string;
      readonly afterRunId: string;
      readonly sessionOrder: number;
    }
  | {
      readonly accepted: false;
      readonly delivery: "after_turn" | "interrupt";
      readonly sessionId: string;
      readonly afterRunId: string;
      readonly reason:
        "stale_run" | "unsupported_capability" | "interrupt_window_closed";
    };

export type RuntimeKodaXOptions = Omit<
  KodaXOptions,
  "provider" | "session" | "events"
> & {
  /** Internal non-secret admission evidence; not a public option or authority grant. */
  readonly executionToolCeiling?: Pick<RuntimeExecutionProfile, 'tools' | 'toolMetadata'>;
  readonly executionBinding?: RuntimeExecutionBindingSnapshot;
  readonly executionWorkMode?: RuntimeExecutionProfile['requiredWorkMode'];
  /** The longest this Run may work in one go, in milliseconds. The Host stops a Run that reaches it. */
  readonly maxDurationMs?: number;
  /** Set on a Run started for an input with Run options: it works on that input and takes in no waiting one. */
  readonly soleInput?: true;
  /** Set by the policy of the Session: the Run puts no question and no approval request to a person. */
  readonly interactions?: 'reject';
  readonly provider?: string;
  readonly session?: KodaXOptions["session"];
  readonly events?: KodaXEvents;
};

export type RuntimeDaemonContextOptions = Pick<
  KodaXContextOptions,
  | "gitRoot"
  | "executionCwd"
  | "shellExecution"
  | "contextTokenSnapshot"
  | "projectSnapshot"
  | "longRunning"
  | "providerPolicyHints"
  | "repoRoutingSignals"
  | "repoIntelligenceMode"
  | "repoIntelligenceTrace"
  | "contextDiagnostics"
  | "disableAutoTaskReroute"
  | "toolConstructionMode"
  | "skillsPrompt"
  | "rawUserInput"
  | "skillInvocation"
  | "repoIntelligenceContext"
  | "inputArtifacts"
  | "promptOverlay"
  | "taskSurface"
  | "liveTurn"
  | "managedTaskWorkspaceDir"
  | "managedProtocolEmission"
  | "excludeTools"
  | "systemPromptOverride"
  | "taskMetadata"
  | "taskVerification"
  | "agentProfile"
  | "prompt"
  | "workModePolicy"
  | "currentAgentId"
  | "parentAgentId"
>;

export type RuntimeDaemonKodaXOptions = Pick<
  RuntimeKodaXOptions,
  | "provider"
  | "model"
  | "modelOverride"
  | "effort"
  | "thinking"
  | "reasoningMode"
  | "agentMode"
  | "workMode"
  | "maxIter"
  | "maxProviderAttempts"
  | "maxTokens"
  | "wrapUpOnLastIter"
  | "toolInvocation"
  | "workflowHostPolicy"
  | "workflowRunsBaseDir"
  | "modelTiers"
  | "maxOutputTokens"
  | "disablePromptCache"
  | "cacheWarming"
  | "lsp"
  | "workflow"
  | "selfManual"
  | "compaction"
  | "timeouts"
  | "sandbox"
> & {
  readonly context?: RuntimeDaemonContextOptions;
};

export type RuntimeDaemonStartRunInput = Omit<
  RuntimeStartRunInput,
  "options" | "agentContext" | "permissionBroker"
> & {
  readonly options?: RuntimeDaemonKodaXOptions;
};

export interface RuntimeDaemonRunService extends Omit<
  RuntimeRunService,
  "start"
> {
  start(input: RuntimeDaemonStartRunInput): Promise<RuntimeRunHandle>;
}

export type KodaXDaemonRuntime = Omit<KodaXRuntime, "runs"> & {
  readonly runs: RuntimeDaemonRunService;
  readonly daemon: RuntimeDaemonManagementService;
};

export interface RuntimePersistedHandoff {
  readonly interactionId: string;
  readonly createdAt: string;
  readonly request: ClientHandoffInteractionOptions;
}

export interface RuntimeContextRecoveryWait {
  readonly checkpoint?: import('@kodax-ai/coding').KodaXGenerationCheckpoint;
  readonly waitingSince: string;
  readonly suspensionKind?: 'context' | 'paused' | 'handoff';
  readonly reason?: string;
  readonly detail?: string;
  readonly interactionId?: string;
  readonly activeElapsedMs?: number;
  readonly handoff?: RuntimePersistedHandoff;
  readonly requiredTokens?: number;
  readonly availableTokens?: number;
  readonly agentId?: string;
  readonly turnId?: string;
}

export interface RuntimeRunStatus {
  /** Present only for product Runs that did not require a caller-bound execution grant. */
  readonly sideWakeWithHostDefaults?: true;
  readonly requiredWorkMode?: RuntimeExecutionProfile['requiredWorkMode'];
  readonly executionBinding?: RuntimeExecutionBindingSnapshot;
  readonly effectiveConfig?: import('@kodax-ai/coding').KodaXEffectiveTaskConfig;
  readonly workMode?: KodaXOptions['workMode'];
  /** Durable evidence that execution stopped before the next generation. */
  readonly contextRecovery?: {
    readonly checkpoint?: import('@kodax-ai/coding').KodaXGenerationCheckpoint;
    readonly waitingSince: string;
    readonly suspensionKind?: 'context' | 'paused' | 'handoff';
    readonly reason?: string;
    readonly detail?: string;
    readonly interactionId?: string;
    readonly activeElapsedMs?: number;
    readonly handoff?: RuntimePersistedHandoff;
    readonly requiredTokens?: number;
    readonly availableTokens?: number;
    readonly children?: readonly RuntimeContextRecoveryWait[];
  };
  readonly productInput?: { readonly inputId: string; readonly digest: string };
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly phase: RuntimeRunPhase;
  /** Fine-grained executor stage within the coarse lifecycle phase. */
  readonly stage?: RuntimeRunStage;
  readonly stageChangedAt?: string;
  /** Present only when the managed executor reported an authoritative count. */
  readonly activeSubtaskCount?: number;
  readonly startedAt: string;
  /** Durable acceptance timestamp; equals startedAt for protocol v1. */
  readonly acceptedAt?: string;
  readonly sessionOrder?: number;
  readonly queuedAt?: string;
  readonly runningAt?: string;
  readonly executionStartedAt?: string;
  readonly endedAt?: string;
  readonly provider: string;
  readonly mode?: RuntimeRunMode;
  readonly origin?: {
    /** The client instance that started the Run. Cleanup and lease ownership follow it. */
    readonly principalId: string;
    /** Who the Run acts for: the person this Host belongs to, or a named backend service. Authorization compares it. */
    readonly subject?: string;
    readonly clientName?: string;
    readonly clientVersion?: string;
  };
  readonly model?: string;
  readonly reasoning?: KodaXReasoningMode;
  readonly error?: string;
  readonly failureDetail?: RuntimeFailureDetail;
  readonly lifecycleError?: RuntimeRunLifecycleError;
  readonly terminal?: RuntimeTerminalFact;
  readonly answer?: RuntimeRunAnswer;
  readonly continuation?: RuntimeContinuationStatus;
  readonly interruptInputs?: readonly RuntimeInterruptInputStatus[];
  /** Durable Stop request/result; distinct from chat interruptInputs. */
  readonly stop?: RuntimeRunStopStatus;
  readonly requirements?: RuntimeRunRequirements;
}

/** Durable lifecycle uncertainty reported without converting it into a successful terminal. */
export interface RuntimeRunLifecycleError {
  readonly code:
    | "actor_settlement_retrying"
    | "actor_settlement_not_persisted"
    | "run_settlement_not_persisted";
  readonly message: string;
  readonly retryable: boolean;
}

export interface RuntimeRunRequirements {
  readonly credential?: {
    readonly leaseId: string;
    readonly provider: string;
    readonly state: "ready" | "expired" | "terminal";
  };
  readonly hostTools?: {
    readonly leaseId: string;
    readonly state: "ready" | "waiting_host" | "expired" | "terminal";
  };
}

export interface RuntimeContinuationStatus {
  readonly inputId: string;
  readonly afterRunId: string;
  readonly delivery: "after_turn";
  readonly state: "queued" | "delivered" | "terminal";
  readonly contentPreview: string;
}

export interface RuntimeInterruptInputStatus {
  readonly inputId: string;
  readonly afterRunId: string;
  readonly delivery: "interrupt";
  readonly state: "queued" | "delivered" | "terminal";
  readonly contentPreview: string;
  readonly queuedAt: string;
  readonly deliveredAt?: string;
  /** Canonical user-entry reference; absent before delivery or in legacy records. */
  readonly entryId?: string;
  readonly origin?: RuntimeRunStatus["origin"];
}

export interface RuntimeRunStopStatus {
  readonly requestedAt: string;
  readonly state: "unknown" | "confirmed";
  readonly outcome:
    | "unknown"
    | "cancelled"
    | "interrupted"
    | "completed"
    | "failed";
  readonly reason: string;
  readonly resolvedAt?: string;
}

export interface RuntimeRunStopReceipt {
  readonly runId: string;
  readonly sessionId: string;
  /** True only when this invocation durably created the Stop request. */
  readonly accepted: boolean;
  readonly state: RuntimeRunStopStatus["state"];
  readonly outcome: RuntimeRunStopStatus["outcome"];
  readonly phase: RuntimeRunPhase;
  /** Durable Run control-record revision observed by this receipt. */
  readonly revision: number;
}

export interface RuntimeSessionCancelInput {
  readonly sessionId: string;
  /** Must be nonterminal for a first request; accepted requests remain replayable after settlement. */
  readonly expectedRunId: string;
  readonly requestId: string;
}

export interface RuntimeSessionCancelReceipt extends RuntimeSessionCancelInput {
  readonly frontier: number;
  readonly receipts: readonly RuntimeRunStopReceipt[];
}

export type RuntimeTerminalCode =
  | "completed"
  | "iteration_limit_wrapped_up"
  | "stall_wrapped_up"
  | "stall_circuit_breaker"
  | "run_failed"
  | "blocked"
  | "cancelled"
  | "interrupted"
  | "time_limit"
  | "token_limit"
  | "output_limit"
  | "runtime_restarted"
  | "daemon_crashed"
  | "credential_unavailable"
  | "host_not_dispatched"
  | "host_outcome_unknown"
  | "actor_settlement_not_persisted";

/** Credential-safe failure category; raw provider error text is never required. */
export type RuntimeRunFailureKind =
  | "auth"
  | "rate_limit"
  | "network"
  | "not_found"
  | "unknown_provider"
  | "request"
  | "upstream"
  | "cancelled"
  | "provider_aborted"
  | "invalid_response"
  | "runtime_cleanup"
  | "local_execution"
  | "context_capacity"
  | "provider";

export type RuntimeFailureStage =
  | "catalog"
  | "credential"
  | "request_build"
  | "transport"
  | "response_stream"
  | "runtime_control"
  | "local_execution"
  | "skill_load"
  | "skill_policy"
  | "runtime_settlement";

export type RuntimeProviderErrorCode =
  | KodaXSkillInvocationErrorCode
  | "credential_unavailable"
  | "authentication_failed"
  | "rate_limited"
  | "network_error"
  | "tls_error"
  | "request_timeout"
  | "provider_not_registered"
  | "catalog_error"
  | "model_not_found"
  | "endpoint_not_found"
  | "resource_not_found"
  | "request_build_failed"
  | "ephemeral_context_unsupported"
  | "ephemeral_media_unsupported"
  | "upstream_client_error"
  | "upstream_server_error"
  | "protocol_mismatch"
  | "response_stream_error"
  | "cancelled"
  | "runtime_settlement_failed"
  | "local_execution_error"
  | "context_capacity_exceeded"
  | "provider_error";

export interface RuntimeFailureDetail {
  readonly failureKind: RuntimeRunFailureKind;
  readonly stage: RuntimeFailureStage;
  /** Stable KodaX code suitable for programmatic handling. */
  readonly providerErrorCode: RuntimeProviderErrorCode;
  /** Bounded KodaX-owned summary; never derived from provider response bodies. */
  readonly safeMessage: string;
  /**
   * Underlying reason (Provider response text or exception message), shown
   * alongside `safeMessage` so users can act on it. Credentials are redacted
   * and the text is bounded; it is provider-controlled and not a stable code.
   */
  readonly detail?: string;
  /** Safe Skill identifier for local loading/policy failures; never a filesystem path. */
  readonly skillName?: string;
  readonly httpStatus?: number;
  /** Provider-controlled code; informative only and not part of KodaX compatibility. */
  readonly upstreamErrorCode?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  /** Actual Provider/model used by the failed child request, when safely representable. */
  readonly provider?: string;
  readonly model?: string;
  /** Fine-grained Provider request lifecycle phase from the coding executor. */
  readonly requestPhase?: KodaXExecutionFailure["requestPhase"];
  readonly elapsedMs?: number;
  /** Local context-capacity accounting (FEATURE_296); absent for non-capacity failures. */
  readonly contextTokens?: {
    readonly required: number;
    readonly available: number;
  };
  /** Upstream token evidence; bounds are never presented as exact required totals. */
  readonly contextOverflow?: KodaXContextOverflowFacts;
  /**
   * The same Provider content rejection also ended this Session's previous Run, so its
   * history is the likely cause. Clients may offer `recoverSession`; nothing is changed automatically.
   */
  readonly historyRejected?: true;
}

export interface RuntimeTerminalFact {
  readonly revision: number;
  readonly kind: "completed" | "failed" | "cancelled" | "interrupted";
  readonly code: RuntimeTerminalCode;
  readonly effectOutcome: "none" | "known" | "unknown";
  readonly message?: string;
  /** Safe diagnostic category for failed terminals, independent from display text. */
  readonly failureKind?: RuntimeRunFailureKind;
}

/** What a Run that ended answered and used, kept with its status so it outlives the Host. */
export interface RuntimeRunAnswer {
  /** The model's last text, cut at {@link RUNTIME_RUN_ANSWER_TEXT_LIMIT} characters. Absent for a Run that was stopped. */
  readonly finalText?: string;
  readonly finalTextTruncated?: true;
  readonly signal?: "COMPLETE" | "BLOCKED" | "DECIDE";
  readonly signalReason?: string;
  /** The Run ended because it used all its turns. */
  readonly limitReached?: true;
  /** What the whole Run used, present only when every model call reported it. */
  readonly usage?: RuntimeRunUsage;
}

export interface RuntimeRunUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
}

export interface RuntimeRunResult {
  readonly runId: string;
  readonly sessionId: string;
  readonly phase: RuntimeRunPhase;
  readonly result?: KodaXResult;
  readonly error?: Error;
  readonly failureDetail?: RuntimeFailureDetail;
  readonly terminal?: RuntimeTerminalFact;
  readonly stop?: RuntimeRunStopStatus;
}

export interface RuntimeRunHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  /** Retired inputs the Host accepted but ignored, e.g. `mode: 'coding'`. Absent when there are none. */
  readonly warnings?: readonly string[];
  readonly result: Promise<RuntimeRunResult>;
}

export interface RuntimeRunFilter {
  readonly sessionId?: string;
  readonly phase?: RuntimeRunPhase | readonly RuntimeRunPhase[];
}

export type RuntimeEphemeralBlobResolver = (blobId: string) => Promise<{
  readonly path: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly ephemeral: boolean;
}>;

export interface RuntimeRunService {
  recover(input: RuntimeRecoverRunInput): Promise<RuntimeRunHandle>;
  pause?(input: RuntimePauseRunInput): Promise<RuntimeRunStatus>;
  resume?(input: RuntimeResumeRunInput): Promise<RuntimeRunHandle>;
  acceptInput(
    input: ClientSubmitInput & {
      readonly authorization?: RuntimeExecutionAuthorization;
      readonly resolveEphemeralBlob?: RuntimeEphemeralBlobResolver;
    },
  ): Promise<ClientInputAcceptance>;
  getInput(sessionId: string, inputId: string): Promise<ClientInputAcceptance | null>;
  withdrawInput(sessionId: string, inputId: string): Promise<ClientSubmitInput>;
  start(input: RuntimeStartRunInput): Promise<RuntimeRunHandle>;
  submitInput(input: RuntimeSubmitInput): Promise<RuntimeSubmitInputResult>;
  await(runId: string): Promise<RuntimeRunResult>;
  get(runId: string): Promise<RuntimeRunStatus>;
  list(filter?: RuntimeRunFilter): Promise<readonly RuntimeRunStatus[]>;
  /**
   * Requests Stop for this Run and its owned work; successor Runs are retained.
   * accepted means the request was recorded, not that effects have stopped.
   * Observe state/outcome for confirmation; repeated requests are idempotent.
   */
  abort(runId: string): Promise<RuntimeRunStopReceipt>;
  setModel(runId: string, model: string | undefined): Promise<void>;
  setProvider(runId: string, provider: string): Promise<void>;
  setReasoning(
    runId: string,
    reasoning: KodaXReasoningMode | undefined,
  ): Promise<void>;
  /** Present on the runtime a Host runs, never on a client's facade. */
  readonly wakes?: RuntimeSessionWakeService;
  /** Host-internal: true when any active Run or queued input in `sessionId` still references `blobId`. */
  isEphemeralBlobReferenced?(sessionId: string, blobId: string): boolean;
  /** Host-internal: registers the blob store unlink hook invoked when ephemeral blobs become unreferenced. */
  setEphemeralBlobRemover?(remover: (sessionId: string, blobId: string) => Promise<boolean>): void;
}

/**
 * A Session's schedules (FEATURE_323). Each starts a turn of the Session when
 * it comes due: on a five-field cron in the Host's local time, or once after
 * `delaySeconds` (at least 60). They fire only while a Host runs; one that was
 * due while no Host ran fires once when a Host starts. The turn acts for
 * `requester`. `create` rejects with the reason a request cannot be kept.
 */
export interface RuntimeSessionSchedules {
  create(input: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly cron?: string;
    readonly delaySeconds?: number;
    readonly requester?: RuntimeRequester;
  }): Promise<KodaXSessionScheduleInfo>;
  list(sessionId: string): Promise<readonly KodaXSessionScheduleInfo[]>;
  delete(input: { readonly sessionId: string; readonly scheduleId: string }): Promise<{ readonly deleted: boolean }>;
}

/**
 * Starts a Session's turn when something it waits on happens and no user is
 * talking (FEATURE_323). A wake starts a turn when the Session is idle, joins a
 * running turn at its next step, and otherwise waits; a Stop holds the
 * Session's own work until the user speaks again.
 */
export interface RuntimeSessionWakeService {
  /** False when this event id is already pending or was delivered. */
  add(sessionId: string, wake: SessionWake): boolean;
  /**
   * How a Host runs a wake whose Session binds a client's leases. Undefined
   * means the Session binds none. Throwing `execution_binding_unavailable`
   * keeps the wake pending and the view says what it waits for.
   */
  useExecution(resolve: (sessionId: string, requester: RuntimeRequester | undefined) => Promise<ProductExecutionContext | undefined>): void;
  /** Tries every pending wake again: after the Host starts and when a client lends it leases. */
  retry(): void;
}

export type RuntimeRecoverRunInput = Pick<RuntimeStartRunInput, 'options' | 'credential' | 'hostTools' | 'authorization'> & {
  readonly runId: string;
};

export interface RuntimePauseRunInput {
  readonly runId: string;
  readonly requestId?: string;
  readonly reason?: string;
}

export type RuntimeResumeRunInput = Pick<RuntimeStartRunInput, 'options' | 'credential' | 'hostTools' | 'authorization'> & {
  readonly runId: string;
  readonly requestId?: string;
  readonly note?: string;
  readonly inputArtifacts?: readonly KodaXInputArtifact[];
};
