/**
 * KodaX Core Types
 *
 * 核心类型定义 - 重新导出 @kodax-ai/agent 类型 + Coding 特定类型
 */

// ============== Import from @kodax-ai/agent ==============
// 通用 Agent 类型从 @kodax-ai/agent 导入

// FEATURE_221: SDK consumers inject their own product manual topics.
import type { KodaXManualTopicId, KodaXManualTopicInput } from './self-knowledge/types.js';
import type { CacheWarmingMode, KodaXModelTiersConfig, KodaXReasoningResolution, ProviderCredentialLeaseAccess } from '@kodax-ai/llm';
import type { KodaXTimeoutConfig } from './timeouts.js';
import type { ExtensionExecutionScope, ExtensionToolResult } from './extensions/execution-contract.js';
import type { RuntimeContextBudgetSnapshot } from './agent-runtime/context-budget.js';
import type { RuntimeToolExposurePlan } from './agent-runtime/tool-exposure-types.js';
import type { ManagedRunContextRetentionRecord } from './task-engine/_internal/managed-task/managed-run-context-retention-types.js';
import type { KodaXOutputSegmentStarted } from './output-segments.js';
import type {
  CompactionSkipReason,
  RuntimeCompactionSkippedEvent,
} from './agent-runtime/middleware/compaction-pressure.js';
import type { ManagedRunChildProcessReference, QueuedMessage } from '@kodax-ai/agent';

import type {
  GuardrailContext,
  KodaXImageBlock,
  KodaXTextBlock,
  KodaXToolUseBlock,
  KodaXToolResultBlock,
  KodaXThinkingBlock,
  KodaXRedactedThinkingBlock,
  KodaXContentBlock,
  KodaXMessage,
  KodaXTaskResultMetadata,
  KodaXTaskResultSource,
  KodaXTokenUsage,
  KodaXStreamResult,
  KodaXToolDefinition,
  KodaXProviderConfig,
  KodaXProviderStreamOptions,
  KodaXReasoningCapability,
  KodaXReasoningMode,
  KodaXThinkingDepth,
  KodaXTaskType,
  KodaXExecutionMode,
  KodaXRiskLevel,
  KodaXTaskComplexity,
  KodaXTaskWorkIntent,
  KodaXTaskFamily,
  KodaXTaskActionability,
  KodaXExecutionPattern,
  KodaXMutationSurface,
  KodaXAssuranceIntent,
  KodaXTaskRoutingDecision,
  KodaXThinkingBudgetMap,
  KodaXTaskBudgetOverrides,
  KodaXReasoningRequest,
  KodaXJsonValue,
  KodaXExtensionSessionRecord,
  KodaXExtensionSessionState,
  KodaXExtensionStoreEntry,
  KodaXExtensionStore,
  KodaXFileInputArtifact,
  KodaXImageInputArtifact,
  KodaXImageMediaType,
  KodaXInputArtifact,
  KodaXInputArtifactSource,
  KodaXVideoInputArtifact,
  KodaXVideoMediaType,
  KodaXCompactMemoryProgress,
  KodaXCompactMemorySeed,
  KodaXSessionBranchSummaryEntry,
  KodaXSessionCompactionEntry,
  KodaXSessionData,
  KodaXSessionEntry,
  KodaXSessionEntryBase,
  KodaXSessionArtifactLedgerEntry,
  KodaXSessionLabelEntry,
  KodaXSessionLineage,
  KodaXSessionMessageEntry,
  KodaXSessionNavigationOptions,
  KodaXSessionScope,
  KodaXSessionMeta,
  KodaXSessionRuntimeInfo,
  KodaXSessionStorage,
  KodaXSessionTreeNode,
  KodaXSessionUiHistoryItem,
  KodaXSessionUiHistoryItemType,
  KodaXSessionUiTextHistoryItem,
  KodaXSessionUiTextHistoryItemType,
  KodaXSessionUiToolCall,
  KodaXSessionUiToolCallStatus,
  KodaXSessionUiToolGroupHistoryItem,
  KodaXSessionWorkspaceKind,
  MemoryContextIdentity,
  SessionErrorMetadata,
  WorkflowIsolation,
  WorkflowEvent,
  WorkflowEventCorrelation,
  WorkflowProcessEvent,
  SkillDynamicContextExecutor,
  ISkillRegistry,
  AgentExecutorPlaneBinding,
  AgentActorClient,
  AgentControllerHealth,
  AgentExecutionInput,
  AgentMutationOptions,
  AgentSpawnInput,
  AgentTurnRef,
  AgentFollowupResult,
  AgentExecutionResult,
  AgentTurnExecutor,
} from '@kodax-ai/agent';
// v0.7.35.1 FEATURE_142 (A-R4): AMA / harness types live in @kodax-ai/llm
// (coding-AMA vocabulary; see ADR-021). Imported directly here instead of
// going through @kodax-ai/agent's re-export, which has been removed.
import type {
  KodaXHarnessProfile,
  KodaXChildFanoutClass,
  KodaXReviewScale,
  KodaXStableEffortIntent,
  KodaXWireReasoningEffort,
  KodaXReasoningEffortRequest,
  KodaXReasoningEffortPreset,
  KodaXReasoningEffortWireStrategy,
  KodaXThinkingWireStrategy,
  KodaXReasoningProfile,
  KodaXNormalizedReasoningRequest,
} from '@kodax-ai/llm';
import type { CompactionUpdate } from '@kodax-ai/agent';
// FEATURE_093 (v0.7.24): use the narrow runtime contract from
// `./extensions/runtime-contract.ts` to avoid `types.ts ↔ extensions/runtime.ts`
// circular imports. The concrete `KodaXExtensionRuntime` class implements
// this contract plus ~40 internal methods that consumers do not reach
// through Options / ToolExecutionContext fields.
import type {
  CapabilityRuntimeContract,
  ExtensionRuntimeContract,
} from './extensions/runtime-contract.js';
import type {
  FailureStage,
  ResilienceErrorClass,
  RecoveryAction,
  RecoveryLadderStep,
} from './resilience/types.js';
// FEATURE_247 (R2): the tool-visibility policy predicates on the stable
// `sideEffect` contract. Imported from the leaf `./tools/side-effect.js` (not
// `./tools/types.js`) so there is no import cycle — `tools/types.ts` imports
// `KodaXToolExecutionContext` back from here.
import type { KodaXEffectiveTaskConfig, KodaXAgentProfile, KodaXPromptSpec, KodaXTaskVerificationContract, KodaXToolVisibilityPolicy } from './execution-profile-contract.js';
export type { KodaXEffectiveTaskConfig, KodaXAgentProfile, KodaXEphemeralContextEntry, KodaXEphemeralImage, KodaXEphemeralImageMediaType, KodaXPromptSpec, KodaXPromptContextEntry, KodaXTaskCapabilityHint, KodaXTaskVerificationCriterion, KodaXRuntimeVerificationContract, KodaXTaskVerificationContract, KodaXToolVisibilityMeta, KodaXToolVisibilityPolicy } from './execution-profile-contract.js';
import type { KodaXAgentScope } from './construction/agent-scope-types.js';

export interface ToolResultRecovery {
  capture(path: string, original: KodaXToolResultBlock['content'], preview: KodaXToolResultBlock['content']): void;
  denyRead(name: string, input: Record<string, unknown>): void;
  observeResult(call: { id: string; name: string; input?: Record<string, unknown> }, failed: boolean): void;
  project(messages: readonly KodaXMessage[]): KodaXMessage[];
  available(): boolean;
  clear(): void;
}

/** Human takeover requested by a tool or policy hook after the atomic tool batch. */
export interface KodaXHandoffRequest {
  readonly reason: string;
  readonly instructions?: string;
  readonly category?: string;
  readonly target?: string;
}

// Re-export all types from @kodax-ai/agent
export type {
  KodaXImageBlock,
  KodaXTextBlock,
  KodaXToolUseBlock,
  KodaXToolResultBlock,
  KodaXThinkingBlock,
  KodaXRedactedThinkingBlock,
  KodaXContentBlock,
  KodaXMessage,
  KodaXTaskResultMetadata,
  KodaXTaskResultSource,
  KodaXTokenUsage,
  KodaXStreamResult,
  KodaXToolDefinition,
  KodaXProviderConfig,
  KodaXProviderStreamOptions,
  KodaXReasoningCapability,
  KodaXStableEffortIntent,
  KodaXWireReasoningEffort,
  KodaXReasoningEffortRequest,
  KodaXReasoningEffortPreset,
  KodaXReasoningEffortWireStrategy,
  KodaXThinkingWireStrategy,
  KodaXReasoningProfile,
  KodaXReasoningMode,
  KodaXThinkingDepth,
  KodaXTaskType,
  KodaXExecutionMode,
  KodaXRiskLevel,
  KodaXTaskComplexity,
  KodaXTaskWorkIntent,
  KodaXTaskFamily,
  KodaXTaskActionability,
  KodaXExecutionPattern,
  KodaXMutationSurface,
  KodaXAssuranceIntent,
  KodaXHarnessProfile,
  KodaXChildFanoutClass,
  KodaXReviewScale,
  KodaXTaskRoutingDecision,
  KodaXThinkingBudgetMap,
  KodaXTaskBudgetOverrides,
  KodaXReasoningRequest,
  KodaXNormalizedReasoningRequest,
  KodaXJsonValue,
  KodaXExtensionSessionRecord,
  KodaXExtensionSessionState,
  KodaXExtensionStoreEntry,
  KodaXExtensionStore,
  KodaXFileInputArtifact,
  KodaXImageInputArtifact,
  KodaXImageMediaType,
  KodaXInputArtifact,
  KodaXInputArtifactSource,
  KodaXVideoInputArtifact,
  KodaXVideoMediaType,
  KodaXCompactMemoryProgress,
  KodaXCompactMemorySeed,
  KodaXSessionBranchSummaryEntry,
  KodaXSessionCompactionEntry,
  KodaXSessionData,
  KodaXSessionEntry,
  KodaXSessionEntryBase,
  KodaXSessionArtifactLedgerEntry,
  KodaXSessionLabelEntry,
  KodaXSessionLineage,
  KodaXSessionMessageEntry,
  KodaXSessionNavigationOptions,
  KodaXSessionScope,
  KodaXSessionMeta,
  KodaXSessionRuntimeInfo,
  KodaXSessionStorage,
  KodaXSessionTreeNode,
  KodaXSessionUiHistoryItem,
  KodaXSessionUiHistoryItemType,
  KodaXSessionUiTextHistoryItem,
  KodaXSessionUiTextHistoryItemType,
  KodaXSessionUiToolCall,
  KodaXSessionUiToolCallStatus,
  KodaXSessionUiToolGroupHistoryItem,
  KodaXSessionWorkspaceKind,
  SessionErrorMetadata,
  WorkflowEventCorrelation,
  WorkflowProcessEvent,
};

// ============== 事件接口 ==============

export interface KodaXWorkflowEventMeta {
  readonly workflowCorrelation?: WorkflowEventCorrelation;
}

export type KodaXTurnDeliveryKind = 'initial' | 'queued' | 'interrupt' | 'resume';

export interface KodaXContextIdentity {
  readonly contextId: string;
  readonly contextKind: 'root' | 'child';
  readonly parentContextId?: string;
  readonly agentId?: string;
  readonly contextRevision: number;
}

export interface KodaXLiveEventMeta extends Partial<KodaXContextIdentity> {
  readonly sessionId: string;
  readonly seq: number;
  readonly turnId: string;
  readonly deliveryId?: string;
  readonly timestamp?: string;
}

export interface KodaXTurnStartedEvent extends KodaXLiveEventMeta {
  readonly promptId?: string;
  readonly deliveryKind: KodaXTurnDeliveryKind;
}

export interface KodaXTurnCompletedEvent extends KodaXLiveEventMeta {
  readonly status: 'completed' | 'cancelled' | 'interrupted';
}

export interface KodaXTurnFailedEvent extends KodaXLiveEventMeta {
  readonly error: {
    readonly name: string;
    readonly message: string;
    readonly stack?: string;
  };
}

export interface KodaXActivityEventMeta extends KodaXWorkflowEventMeta, Partial<KodaXLiveEventMeta> {
  /** Output recovery state for onRetry, independent of the human-readable reason. */
  readonly outputLimitCode?: 'output_limit_continuing' | 'output_limit_exhausted';
  /** Physical provider request currently producing this live output. */
  readonly providerRequestId?: string;
  readonly childAgentId?: string;
  readonly childAgentName?: string;
  readonly parentToolId?: string;
  readonly liveOnly?: boolean;
  /**
   * FEATURE_247 (R8) — session id this event belongs to. Lets a host that runs
   * concurrent Partner/Coder sessions attribute a streamed event to the right
   * session. Absent on paths that do not yet thread the resolved session id.
   */
  readonly sessionId?: string;
  /** Exact queue identities consumed by a mid-turn user-message boundary. */
  readonly queuedMessageIds?: readonly string[];
  /** Exact durable lineage entry created for each consumed queue identity. */
  readonly queuedMessageEntryIds?: Readonly<Record<string, string>>;
  /**
   * FEATURE_247 (R8) — SDK-consumer agent profile that produced this event.
   * Absent ⇒ default Coding Agent (or an event emitted before a profile is known).
   */
  readonly agentProfile?: KodaXAgentProfile;
}

/**
 * ADR-049: a single workflow child agent reached a terminal/summary state during
 * an inline `run_workflow` run. The raw `WorkflowEvent` is forwarded (not a
 * pre-formatted string) so the REPL renders it with its own
 * `formatWorkflowAgentDigest` — keeping digest formatting in the UI layer and the
 * coding layer free of presentation logic.
 */
export interface KodaXWorkflowAgentDigestEvent {
  readonly runId: string;
  readonly event: WorkflowEvent;
}

export interface KodaXToolEventMeta extends KodaXActivityEventMeta {
  readonly toolId?: string;
  /** Present on approval callbacks when extension policies asked about this call. */
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  /** One SDK invocation; Provider tool IDs can repeat, including within a batch. */
  readonly executionId?: string;
}

export type KodaXShellSandboxBackend =
  | 'windows-restricted-user'
  | 'macos-seatbelt'
  | 'linux-bubblewrap'
  | 'unsupported';

export type KodaXShellSandboxObservation =
  | {
      readonly version: 1;
      readonly state: 'applied';
      readonly backend: KodaXShellSandboxBackend;
      readonly policyId: 'kodax-workspace-shell-v1';
      /**
       * Windows setup read roots whose setup ACLs disappeared. The command
       * stayed sandboxed but could not read them; `kodax sandbox setup`
       * restores them.
       */
      readonly degradedReadRoots?: readonly string[];
    }
  | {
      readonly version: 1;
      readonly state: 'fallback';
      readonly reason:
        | 'not_ready'
        | 'prepare_failed'
        | 'backend_failed'
        | 'session_reset_pending'
        | 'acl_transition_pending';
      readonly execution: 'normal_permission_policy';
    }
  | {
      readonly version: 1;
      readonly state: 'not_selected';
    };

export interface KodaXToolSandboxObservationUpdate {
  readonly id: string;
  readonly observation: KodaXShellSandboxObservation;
}

export interface KodaXContextCompactionFinishedEvent
  extends Partial<KodaXLiveEventMeta> {
  readonly source: 'manual' | 'automatic_threshold' | 'physical_capacity';
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly committed: boolean;
  readonly elapsedMs: number;
  readonly strategy?: 'full_prefix' | 'map_reduce';
  readonly effectiveTriggerTokens?: number;
  readonly protectedBudgetTokens?: number;
  readonly fixedInputTokens?: number;
  readonly eligibleTokens?: number;
  readonly rawTailTokens?: number;
  readonly summaryTokens?: number;
  readonly queryLedgerTokens?: number;
  readonly summaryRequests?: import('@kodax-ai/agent').CompactionReport['summaryRequests'];
  readonly memorySeed?: import('@kodax-ai/agent').KodaXCompactMemorySeed;
  readonly commitMs?: number;
}

export type KodaXCompactionFailureReason =
  | 'summary_generation_failed'
  | 'persistence_failed'
  | 'context_capacity_exceeded'
  | 'post_processing_failed';

export interface KodaXCompactionEndState {
  readonly currentTokens: number;
  readonly compactableTokens: number;
  readonly consecutiveFailures: number;
  readonly circuitBreakerLimit: number;
  readonly circuitBreakerState: 'closed' | 'open' | 'half_open';
  readonly cooldownTurnsRemaining: number;
}

/** Structured outcome attached to the existing compaction-ended lifecycle event. */
export type KodaXCompactionEndResult = KodaXCompactionEndState & (
  | {
      readonly outcome: 'compacted';
      readonly reason?: never;
      readonly failurePhase?: never;
      /**
       * FEATURE_296 (ADR-067): the compacted transcript still exceeds the
       * physical next-request budget; it was committed best-effort and the
       * recovery ladder owns the next request.
       */
      readonly stillOverCapacity?: boolean;
    }
  | {
      readonly outcome: 'skipped';
      readonly reason: CompactionSkipReason;
      readonly failurePhase?: never;
    }
  | {
      readonly outcome: 'failed';
      readonly reason: 'summary_generation_failed';
      readonly failurePhase: 'summary_generation';
    }
  | {
      readonly outcome: 'failed';
      readonly reason: 'persistence_failed';
      readonly failurePhase: 'persistence';
    }
  | {
      readonly outcome: 'failed';
      readonly reason: 'post_processing_failed';
      readonly failurePhase: 'post_processing';
    }
  | {
      readonly outcome: 'failed';
      readonly reason: 'context_capacity_exceeded';
      readonly failurePhase?: never;
    }
);

export interface KodaXTodoDriftWarningEvent {
  readonly kind: 'work_started_without_claimed_todo';
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly count: number;
  readonly pendingCount: number;
  readonly openCount: number;
  readonly firstPendingTodoId?: string;
  readonly firstPendingTodoSubject?: string;
}

export interface KodaXPromptCacheDiagnosticEvent {
  readonly projection?: 'estimated' | 'native';
  readonly nativeProjectionStage?: 'protocol-input';
  readonly nativeRequestHash?: string;
  readonly nativeSystemHash?: string;
  readonly nativeToolsHash?: string;
  readonly nativeMessagesHash?: string;
  readonly nativeCachePolicyHash?: string;
  readonly phase: 'request' | 'response';
  /** Provider API path used for this physical request. */
  readonly transport?: 'stream' | 'complete';
  readonly requestId: string;
  readonly requestedAt: string;
  readonly completedAt?: string;
  readonly provider: string;
  /** Stable logical Runtime context. Prompt/message text is never included. */
  readonly contextId?: string;
  readonly contextKind?: 'root' | 'child';
  readonly parentContextId?: string;
  readonly agentId?: string;
  /** Caller-facing model id selected for this request. */
  readonly model: string;
  /** Exact provider wire model after alias resolution. */
  readonly wireModel?: string;
  /** Hash of the caller-level reasoning controls; never contains prompt text. */
  readonly reasoningHash?: string;
  /** Effective output reservation sent for this adapter request. */
  readonly maxOutputTokens?: number;
  /** Whether KodaX explicit prompt-cache controls are enabled. */
  readonly kodaxPromptCacheEnabled?: boolean;
  /** Credential-free provider origin. */
  readonly endpoint?: string;
  /** Hash of the endpoint path, which may itself contain tenant credentials. */
  readonly endpointPathHash?: string;
  readonly attempt: number;
  readonly systemPromptHash: string;
  readonly toolSchemaHash: string;
  /** Hash of provider-visible messages before the current turn starts. */
  readonly messagePrefixHash: string;
  readonly messagePrefixCount: number;
  /** Hash of persistent provider-visible messages, excluding any ephemeral suffix. */
  readonly requestMessagesHash: string;
  /** Composite hash of system, tools, persistent messages, and ephemeral suffix. */
  readonly requestEnvelopeHash: string;
  /** Hash of provider-visible ephemeral request suffixes, when present. */
  readonly ephemeralSuffixHash?: string;
  /** Hash of the opaque affinity key when this Provider applies it on wire. */
  readonly promptCacheAffinityHash?: string;
  readonly messageCount: number;
  readonly toolCount: number;
  /** Provider-reported usage only. Missing fields remain undefined. */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly cachedWriteTokensByTtl?: import('@kodax-ai/llm').KodaXTokenUsage['cachedWriteTokensByTtl'];
}

export interface KodaXUserInputPromptContext {
  /** Aborted when the Runtime resolves, expires, or dismisses the interaction. */
  readonly signal: AbortSignal;
}

export interface KodaXEvents {
  /** FEATURE_229: correlates child-agent SDK callbacks back to a workflow run/item. */
  workflowCorrelation?: WorkflowEventCorrelation;
  // 流式输出
  onOutputSegmentStart?: (
    segment: KodaXOutputSegmentStarted,
    meta?: KodaXActivityEventMeta,
  ) => void;
  onTextDelta?: (text: string, meta?: KodaXActivityEventMeta) => void;
  /** A provider declined this output; this fact is not assistant-authored text. */
  onOutputNotice?: (notice: { code: 'model_refused' }, meta?: KodaXActivityEventMeta) => void;
  onThinkingDelta?: (text: string, meta?: KodaXActivityEventMeta) => void;
  onThinkingEnd?: (thinking: string, meta?: KodaXActivityEventMeta) => void;
  onToolUseStart?: (
    tool: { name: string; id: string; input?: Record<string, unknown> },
    meta?: KodaXToolEventMeta,
  ) => void;
  onToolResult?: (
    result: {
      id: string; name: string; content: string;
      /** Canonical typed output; is_error and metadata.cancelled take precedence over display text. */
      toolResult?: KodaXToolResultBlock;
    },
    meta?: KodaXToolEventMeta,
  ) => void;
  /** Internal execution lease boundary; fires immediately around tool.execute. */
  onToolExecutionStart?: (
    tool: { id: string; name: string },
    meta?: KodaXToolEventMeta,
  ) => void;
  /** Pairs with onToolExecutionStart in a finally block. */
  onToolExecutionEnd?: (
    tool: { id: string; name: string },
    meta?: KodaXToolEventMeta,
  ) => void;
  /** Track cleanup separately from execution. Deferred cleanup must not block the conversation. */
  registerShellCleanup?: (
    reference: ManagedRunChildProcessReference,
    retry: () => Promise<void>,
  ) => (outcome?: 'deferred') => void;
  /** Internal host ownership: optional terminal projections must drain on Runtime close. */
  scheduleManagedTaskMaintenance?: (maintenance: () => Promise<void>) => void;
  /** Internal host ownership: settle memory IO and cancel background review before close. */
  runMemoryWork?: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  /** FEATURE_067 v2: Real-time tool execution progress update. Updates the tool's display in the REPL transcript. */
  onToolProgress?: (
    update: { id: string; message: string; readonly progress?: number; readonly total?: number; extension?: {
      version: 1; sessionId: string; runId: string; invocationId: string; extensionId: string; data?: KodaXJsonValue;
    } },
    meta?: KodaXToolEventMeta,
  ) => void;
  /**
   * Execution metadata for professional hosts. REPL history intentionally does
   * not render this internal containment state.
   */
  onToolSandboxObservation?: (
    update: KodaXToolSandboxObservationUpdate,
    meta?: KodaXToolEventMeta,
  ) => void;
  onToolInputDelta?: (
    toolName: string,
    partialJson: string,
    meta?: KodaXToolEventMeta,
  ) => void;
  onStreamEnd?: (meta?: KodaXActivityEventMeta) => void;
  /** Fired once when a child-agent run fully leaves the child executor. */
  onChildActivityEnd?: (meta?: KodaXActivityEventMeta) => void;

  // 状态通知
  onSessionStart?: (info: { provider: string; sessionId: string } & Partial<KodaXLiveEventMeta>) => void;
  onTurnStarted?: (event: KodaXTurnStartedEvent) => void;
  onTurnCompleted?: (event: KodaXTurnCompletedEvent) => void;
  onTurnFailed?: (event: KodaXTurnFailedEvent) => void;
  /** `maxIter` is the active Runner invocation's fuse, not a task-wide budget. */
  onIterationStart?: (iter: number, maxIter: number, meta?: KodaXActivityEventMeta) => void;
  /** Called after each iteration with current token count for UI updates */
  onIterationEnd?: (info: {
    iter: number;
    /** Active Runner invocation fuse; zero is reserved for unbounded callers. */
    maxIter: number;
    tokenCount: number;
    tokenSource: 'api' | 'estimate';
    usage?: KodaXTokenUsage;
    contextTokenSnapshot?: KodaXContextTokenSnapshot;
    /**
     * FEATURE_072: identifies whether this event originates from the parent
     * REPL's agent loop or from a worker (Scout / role worker / evaluator)
     * spawned by the task engine. The REPL uses this to avoid mutating the
     * parent's `contextTokenSnapshot` with worker-derived values — workers
     * still fire `onIterationEnd` for live-token-count UX, but they must not
     * overwrite the parent's context state. Absence is treated as 'parent'
     * for backward compatibility.
     */
    scope?: 'parent' | 'worker';
  } & Partial<KodaXLiveEventMeta>) => void;
  onCompactStart?: (meta?: KodaXActivityEventMeta) => void;
  /** Emitted when compaction finishes and actually changed the context */
  onCompact?: (estimatedTokens: number, meta?: KodaXActivityEventMeta) => void;
  /** Emitted when compaction changes the context so UI can refresh token usage immediately */
  onCompactStats?: (info: { tokensBefore: number; tokensAfter: number } & Partial<KodaXLiveEventMeta>) => void;
  /** Emitted with the rewritten message history when automatic compaction changes the context. */
  onCompactedMessages?: (
    messages: KodaXMessage[],
    update?: CompactionUpdate,
    meta?: KodaXActivityEventMeta,
  ) => void | Promise<void>;
  /**
   * Called at a durable generation boundary after capacity recovery is exhausted.
   * Resolve only when recovery conditions change (for example a model change).
   * The executor retains the committed transcript and retries no completed tools.
   * Hosts must honor cancellation; without this callback the typed error is returned.
   */
  onContextCapacityBlocked?: (state: {
    readonly remainingIterations?: number;
    readonly remainingContinuationIterations?: number;
    readonly checkpoint?: KodaXGenerationCheckpoint;
    readonly requiredTokens?: number;
    readonly availableTokens?: number;
    readonly reason?: string;
    readonly detail?: string;
    readonly configurationRevision?: number;
  }, signal?: AbortSignal, meta?: KodaXActivityEventMeta) => Promise<void | {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoning?: KodaXReasoningMode;
  }>;
  /** Capture before generation so settings changed in flight cannot lose a wake. */
  getContextRecoveryRevision?: () => number;
  /** Host shutdown wakes pure waits, then checkpoints before the next generation. */
  registerGenerationWait?: (wake: () => void) => () => void;
  isGenerationSuspensionRequested?: () => boolean;
  /** Declarative human takeover requested by a tool result or `tool:before` policy hook (FEATURE_326). */
  onHandoffRequested?: (request: KodaXHandoffRequest) => void;
  /** Canonical, post-commit compaction fact. Legacy callbacks are projections. */
  onContextCompactionFinished?: (
    event: KodaXContextCompactionFinishedEvent,
  ) => void;
  /** Ends a started compaction attempt; the optional result preserves legacy one-argument handlers. */
  onCompactEnd?: (
    meta?: KodaXActivityEventMeta,
    result?: KodaXCompactionEndResult,
  ) => void;
  /** Whether the caller has queued follow-up input waiting for the next round */
  hasPendingInputs?: () => boolean;
  /**
   * FEATURE_164 (v0.7.41) — mid-turn user message injection.
   *
   * Fired by the Runner-driven path's `beforeNextTurn` hook AFTER it
   * drains queued user prompts (mode:'prompt') from the canonical
   * MessageQueue and splices them into the transcript before the next
   * LLM call. Replaces the legacy v0.7.26 "mid-iteration yield" path
   * that returned an empty `{text:'', toolCalls:[]}` to force the round
   * to terminate — that path polluted the transcript with an empty
   * assistant turn and confused the model when the next round picked
   * up the same prompts.
   *
   * REPL implementations use this hook to render the injected
   * prompts as user-role history items immediately, so the user sees
   * their typed query as part of the conversation without waiting for
   * the round to end. SDK consumers that don't care about UI visibility
   * can omit this hook — the messages still reach the LLM via the
   * transcript injection.
   *
   * Fires once per Runner iteration boundary, with the array of
   * prompt contents in queue order. Empty arrays are not surfaced.
   */
  onMidTurnUserMessages?: (contents: readonly string[], meta?: KodaXActivityEventMeta) => void;
  onRetry?: (
    reason: string,
    attempt: number,
    maxAttempts: number,
    meta?: KodaXActivityEventMeta,
  ) => void;
  onProviderRateLimit?: (
    attempt: number,
    maxRetries: number,
    delayMs: number,
    meta?: KodaXActivityEventMeta,
  ) => void;
  /**
   * FEATURE_130 (v0.7.36) — structured retry-after notification.
   *
   * Fires whenever a provider's `withRateLimit` loop catches a 429 /
   * 503 / 529 (overloaded) response and decides to wait before
   * retrying. Supersedes the legacy `onProviderRateLimit` (kept for
   * back-compat) by carrying the parsed source of the wait duration —   * UI layers (InkREPL spinner, cost tracker) can surface the
   * difference between "provider told us to wait 45s" and "no header,
   * we're guessing 4s exp-backoff".
   *
   * Pattern B (FEATURE_119) interaction: each in-flight child agent
   * fires its own `onRetryAfter` independently. Multiple children
   * sharing a quota (e.g. 5 coding-plan providers under one tier)
   * surface concurrent waits — the UI deduplicates by provider, not
   * by call site.
   */
  onRetryAfter?: (
    payload: {
      provider: string;
      waitMs: number;
      reason: 'rate-limit' | 'overloaded';
      source:
        | 'retry-after-seconds'
        | 'retry-after-date'
        | 'retry-after-ms'
        | 'exponential-backoff';
      attempt: number;
      maxAttempts: number;
    },
    meta?: KodaXActivityEventMeta,
  ) => void;
  /**
   * Passive capability learning: fired when a provider HARD-rejects a
   * reasoning-effort value. Hosts can record it via the agent-layer capability
   * cache so the rung is narrowed out of the ladder and never offered/sent
   * again.
   */
  onReasoningEffortRejected?: (event: {
    provider: string;
    model: string;
    effort: string;
    cacheScope?: string;
  } & KodaXActivityEventMeta) => void;
  onReasoningResolved?: (event: KodaXReasoningResolution & KodaXActivityEventMeta) => void;
  onRepoIntelligenceTrace?: (event: KodaXRepoIntelligenceTraceEvent & Partial<KodaXLiveEventMeta>) => void;
  /** Bounded request context and the execution owner's resolved compaction capacity. */
  onContextBudgetSnapshot?: (
    event: RuntimeContextBudgetSnapshot & Partial<KodaXLiveEventMeta>,
  ) => void;
  /**
   * Hash-only prompt-cache diagnostics; never contains prompt or message text.
   * Emitted only when context.contextDiagnostics is true.
   */
  onPromptCacheDiagnostics?: (
    event: KodaXPromptCacheDiagnosticEvent & Partial<KodaXLiveEventMeta>,
  ) => void;
  /** Optional bounded tool-exposure diagnostics. Emitted only when context.contextDiagnostics is true. */
  onToolExposurePlanned?: (
    event: RuntimeToolExposurePlan & Partial<KodaXLiveEventMeta>,
  ) => void;
  /** Bounded operational reason whenever a compaction gate skips work. */
  onContextCompactionSkipped?: (
    event: RuntimeCompactionSkippedEvent & Partial<KodaXLiveEventMeta>,
  ) => void;
  /**
   * FEATURE_097 (v0.7.34): emitted whenever the Scout-seeded todo list
   * changes — initial seed at `emit_scout_verdict`, per-item updates from
   * `todo_update` tool calls, and Evaluator-verdict auto-handling
   * (accept/revise/replan). Single-rail (no `KodaXManagedTaskStatusEvent`
   * snapshot fallback): KodaX is a single-process CLI, all consumers live
   * in one event loop, so subscriber lag is not a real failure mode
   * (FEATURE_086 onRepoIntelligenceTrace single-rail precedent).
   */
  onTodoUpdate?: (items: TodoList, meta?: KodaXActivityEventMeta) => void;
  /**
   * Warn-only telemetry: a successful real work tool completed while the
   * visible todo list had pending items but no item marked in_progress.
   * The runner does not mutate the todo list for this signal; it only
   * nudges the next model turn to call todo_update explicitly.
   */
  onTodoDriftWarning?: (event: KodaXTodoDriftWarningEvent & Partial<KodaXLiveEventMeta>) => void;
  /** Structured provider recovery event (Feature 045) */
  onProviderRecovery?: (
    event: ProviderRecoveryEvent,
    meta?: KodaXActivityEventMeta,
  ) => void;
  /** Post-finalization notification. Observer failures cannot rewrite the terminal result. */
  onComplete?: (meta?: KodaXActivityEventMeta) => void;
  onError?: (error: Error, meta?: KodaXActivityEventMeta) => void;
  onManagedTaskStatus?: (status: KodaXManagedTaskStatusEvent & Partial<KodaXLiveEventMeta>) => void;
  /**
   * FEATURE_247 (R4) — emitted at actual tool assembly/model request boundaries with the effective
   * profile / tool scope / verification snapshot. Lets an SDK embedder confirm
   * the intended profile (e.g. Partner) actually entered the SDK managed task
   * and diagnose the tools + verification constraints it was given.
   */
  onEffectiveConfig?: (config: KodaXEffectiveTaskConfig & Partial<KodaXLiveEventMeta>) => void;
  /** FEATURE_229: workflow process snapshot stream for SDK/host panels. */
  onWorkflowProcessEvent?: (event: WorkflowProcessEvent & Partial<KodaXLiveEventMeta>) => void;
  /**
   * ADR-049: per-agent digest stream for the inline `run_workflow` path. Fires
   * once per workflow child agent reaching a terminal/summary state
   * (`agent_completed` / `agent_unverified` / `agent_failed` /
   * `agent_summary_updated`). The REPL formats each via `formatWorkflowAgentDigest`
   * and writes it to the transcript — matching the slash `/workflow` path and
   * Actor children, whose summaries persist in scrollback.
   */
  onWorkflowAgentDigest?: (event: KodaXWorkflowAgentDigestEvent & Partial<KodaXLiveEventMeta>) => void;
  /**
   * Fired when Scout's managed-task completion is inferred but the harness
   * detected suspicious signals (mutation expected but none happened, budget
   * exhausted, tool calls followed by text-only exit without explicit
   * completion, etc.). The task still completes — this is an observability
   * signal, not a retry trigger. UI layers can surface a warning so users
   * know to verify the result.
   */
  onScoutSuspiciousCompletion?: (payload: {
    confidence: 'uncertain';
    signals: KodaXScoutSuspiciousSignal[];
    sessionId?: string;
    lastTextPreview: string;
  } & Partial<KodaXLiveEventMeta>) => void;
  /**
   * FEATURE_167 (v0.7.41) — Evaluator terminal-verdict fallback.
   *
   * Fires when the runner-driven outer loop detects that the Evaluator
   * exited a turn without `emit_verdict` AND the B1 retry exhausted its
   * cap. The runner THEN writes a synthesized terminal verdict into
   * `recorder.verdict` (B2) and fires this event so SDK consumers
   * (REPL status line, telemetry sinks, dashboards) can surface the
   * fallback rather than mistake it for a real `accept`. The verdict
   * carries a stable `reason` so post-hoc filtering can isolate
   * synthesized terminations.
   *
   * Fires AFTER `recorder.verdict` is committed but BEFORE
   * `formatDeterministicEvaluatorResult` builds the final `KodaXResult`
   * — consumers see the synth signal in causal order before the result
   * surfaces.
   */
  /** Returns a formatted cost report for the current session. Set by agent at session start. */
  getCostReport?: { current: (() => string) | null };

  // 用户交互（可选，由 REPL 层实现）
  /** Tool execution hook - called before tool execution, return false to block - 工具执行前回调 */
  beforeToolExecute?: (
    tool: string,
    input: Record<string, unknown>,
    meta?: KodaXToolEventMeta
  ) => Promise<boolean | string>;
  /**
   * Asks a person to approve one call that an extension `tool:before` policy
   * flagged. Only `true` runs the call; a string blocks it with that text. If a
   * host omits this, the call is blocked.
   */
  requestToolApproval?: (
    tool: string,
    input: Record<string, unknown>,
    reason: string,
    meta?: KodaXToolEventMeta
  ) => Promise<boolean | string>;
  /** Ask user a question interactively - Issue 069. Select answers may be
   *  strings, arrays, or structured custom-input answers. */
  askUser?: (
    options: AskUserQuestionOptions,
    meta?: KodaXToolEventMeta,
    context?: KodaXUserInputPromptContext,
  ) => Promise<AskUserAnswer | AskUserUnanswered>;
  /** Ask user multiple independent questions sequentially. Answers are keyed by
   *  question text; a partial map is valid and a missing question was skipped. */
  askUserMulti?: (
    options: AskUserMultiOptions,
    meta?: KodaXToolEventMeta,
    context?: KodaXUserInputPromptContext,
  ) => Promise<Record<string, AskUserAnswer> | AskUserUnanswered | undefined>;
  /** Ask user for free-text input - 自由文本输入 (Issue 112) */
  askUserInput?: (
    options: { question: string; default?: string },
    meta?: KodaXToolEventMeta,
    context?: KodaXUserInputPromptContext,
  ) => Promise<string | AskUserUnanswered | undefined>;
  /**
   * FEATURE_074: Exit plan mode with user approval. Called by the `exit_plan_mode` tool.
   * Returns:
   *   - `true` when the user approved the plan (mode flipped to accept-edits).
   *   - `false` when the user rejected the plan (mode stays plan).
   *   - `'not-in-plan-mode'` when the session is not currently in plan mode, so
   *     the tool is being called out-of-context. The tool turns this into an
   *     explicit error instead of a silent no-op.
   */
  exitPlanMode?: (plan: string) => Promise<boolean | 'not-in-plan-mode'>;

}

// ============== Provider Recovery Event (Feature 045) ==============

/**
 * Structured event emitted during provider recovery.
 * Provides fine-grained information about the failure, recovery strategy,
 * and current state of the retry ladder.
 */
export interface ProviderRecoveryEvent {
  /** HTTP status code returned by the provider, when available. */
  httpStatus?: number;
  /** The failure stage when the error occurred. */
  stage: FailureStage;
  /** The classified error class. */
  errorClass: ResilienceErrorClass;
  /** Current attempt number (1-based). */
  attempt: number;
  /** Maximum automatic retry attempts. */
  maxAttempts: number;
  /** Delay before next attempt (ms). */
  delayMs: number;
  /** The recovery action being taken. */
  recoveryAction: RecoveryAction;
  /** Step in the recovery ladder (1-4). */
  ladderStep: RecoveryLadderStep;
  /** Whether non-streaming fallback has been used. */
  fallbackUsed: boolean;
  /** Server-provided Retry-After value (ms), if available. */
  serverRetryAfterMs?: number;
}

// ============== Agent 选项 ==============

export interface KodaXSessionOptions {
  /** Continue a committed generation boundary without appending or replaying the original input. */
  generationCheckpoint?: KodaXGenerationCheckpoint;
  id?: string;
  /** Identity of the Host-accepted user input already present in the transcript. */
  inputId?: string;
  resume?: boolean;
  autoResume?: boolean;
  scope?: KodaXSessionScope;
  /** Consumer-owned private string persisted with the session. */
  tag?: string;
  storage?: KodaXSessionStorage;
  initialMessages?: KodaXMessage[];
  /** Host-provided extension state paired with initialMessages, avoiding a full storage load. */
  initialExtensionState?: KodaXExtensionSessionState;
  /** Host-provided extension records paired with initialMessages, avoiding a full storage load. */
  initialExtensionRecords?: KodaXExtensionSessionRecord[];
  /**
   * Persistence ownership signal (FEATURE_173 dual-writer fix).
   *
   * When `true`, a higher-level host (the interactive REPL) owns writing
   * this session to `storage` — it persists the full lineage / uiHistory /
   * artifactLedger incrementally via `appendSessionDelta`. The runner MUST
   * NOT also snapshot the session: `saveSessionSnapshot` early-returns so
   * the runner's flat full-rewrite `storage.save` can never race / clobber
   * the host's richer incremental writes (which regressed `activeEntryId`
   * to the first round on resume). Context-silent protocol facts may use the
   * host's optional atomic `storage.mutateLineage`; this never writes a stale
   * full session snapshot.
   *
   * `storage` is still consulted for LOAD (resume / `resolveInitialMessages`
   * tier 2). When absent (print CLI, ACP, SDK headless), the runner remains
   * the sole writer — unchanged behaviour, fail-safe default.
   */
  persistedByHost?: boolean;
  /**
   * Long-lived host slot (one per Session) in which managed Runs leave their
   * hidden Managed Run Context. The next Run keeps those envelopes in place
   * and appends only changed context, so the provider prompt cache survives
   * the Run boundary. Contents are runner-owned and kept in memory only; a
   * missing slot or a history that no longer matches installs a full
   * envelope instead.
   */
  managedContextRetention?: KodaXManagedContextRetention;
}

export interface KodaXManagedContextRetention {
  current?: ManagedRunContextRetentionRecord;
}

/** A verified durable transcript at the boundary before another generation. */
export interface KodaXGenerationCheckpoint {
  readonly isolation?: { readonly worktreePath: string; readonly gitRoot: string };
  readonly remainingIterations?: number;
  readonly remainingContinuationIterations?: number;
  readonly version: 1;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly activeEntryId: string | null;
  readonly messagesDigest: string;
}

export interface KodaXContextTokenSnapshot {
  /** Request-local ceiling learned from rejection; cleared by new usage. */
  capacityWindow?: number;
  /** Current best-known token count for the full conversation context. */
  currentTokens: number;
  /** Local estimate for the same message set, used to adjust later message deltas. */
  baselineEstimatedTokens: number;
  /** Observed API-to-local wire token calibration ratio clamped to [1.0, 2.0]. */
  wireCalibrationRatio?: number;
  /** Whether historical thinking blocks were included when computing `baselineEstimatedTokens`. */
  includeThinking?: boolean;
  /** Whether the snapshot is based on provider/API usage or local estimation. */
  source: 'api' | 'estimate';
  /** Optional turn usage from the latest provider response. */
  usage?: KodaXTokenUsage;
}

export interface KodaXProviderPolicyHints {
  longRunning?: boolean;
  harnessProfile?: KodaXHarnessProfile;
  evidenceHeavy?: boolean;
  multimodal?: boolean;
  capabilityRuntime?: boolean;
  mcpRequired?: boolean;
  brainstorm?: boolean;
  workIntent?: KodaXTaskWorkIntent;
}

// FEATURE_082 / FEATURE_200 Phase F: MCP types live in @kodax-ai/agent; KodaX
// aliases extracted to ./types/mcp.ts and re-exported for backward compat.
export * from './types/mcp.js';

// ============== Todo Plan Surface (FEATURE_097, v0.7.34) ==============

import type { TodoList } from './types/todo.js';
export * from './types/todo.js';

export interface KodaXRepoRoutingSignals {
  workspaceRoot?: string;
  changedFileCount: number;
  changedLineCount: number;
  addedLineCount: number;
  deletedLineCount: number;
  touchedModuleCount: number;
  changedModules: string[];
  crossModule: boolean;
  reviewScale?: KodaXReviewScale;
  riskHints: string[];
  activeModuleId?: string;
  activeModuleConfidence?: number;
  activeImpactConfidence?: number;
  impactedModuleCount?: number;
  impactedSymbolCount?: number;
  predominantCapabilityTier?: 'high' | 'medium' | 'low';
  suggestedComplexity?: KodaXTaskComplexity;
  plannerBias: boolean;
  investigationBias: boolean;
  lowConfidence: boolean;
  capability?: KodaXRepoIntelligenceCapability;
  trace?: KodaXRepoIntelligenceTrace;
}

export type KodaXSkillProjectionConfidence = 'high' | 'medium' | 'low';

export interface KodaXSkillInvocationRuntimePolicy {
  readonly enforceAtRuntime?: boolean;
  /** Host-owned completed admission; checkpoint recovery validates policy before reusing it. */
  readonly admission?: { readonly policyFingerprint: string; readonly additionalContext: string };
}

export interface KodaXSkillInvocationExactBinding {
  readonly target: {
    readonly kind: 'skill';
    readonly origin: import('@kodax-ai/agent').SkillOrigin;
    readonly provider?: string;
    readonly key: string;
  };
  readonly expectedRevision: string;
  readonly canonicalRoot: string;
}

export interface KodaXSkillInvocationContext {
  name: string;
  path: string;
  description?: string;
  arguments?: string;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
  hookEvents?: string[];
  /** Marker requesting trusted policy rehydration inside daemon/worker transports. */
  runtimePolicy?: KodaXSkillInvocationRuntimePolicy;
  /**
   * Durable exact-resolution identity for `input.submit({ skill })` (FEATURE_344).
   * When present, checkpoint recovery re-verifies the full length-prefixed
   * `computeSkillRevision()`. Absent on normal/legacy invocations so historical
   * checkpoints keep their existing `policyFingerprint` contract.
   */
  exactBinding?: KodaXSkillInvocationExactBinding;
  expandedContent: string;
}

/** Host-only trusted descriptor for a registered prompt or extension invocation. */
export interface KodaXCommandInvocationContext {
  readonly name: string;
  readonly source: 'prompt' | 'extension';
  readonly path?: string;
  readonly allowedTools?: string;
  readonly context?: 'fork';
  readonly agent?: string;
  readonly model?: string;
  readonly hooks?: import('@kodax-ai/agent').SkillHooks;
  readonly runtimePolicy?: KodaXSkillInvocationRuntimePolicy;
}

export interface KodaXSkillMap {
  skillSummary: string;
  executionObligations: string[];
  verificationObligations: string[];
  requiredEvidence: string[];
  ambiguities: string[];
  projectionConfidence: KodaXSkillProjectionConfidence;
  rawSkillFallbackAllowed: boolean;
  allowedTools?: string;
  preferredAgent?: string;
  preferredModel?: string;
  invocationContext?: 'fork';
  hookEvents?: string[];
}

export interface KodaXTaskToolPolicy {
  summary: string;
  allowedTools?: string[];
  blockedTools?: string[];
  allowedShellPatterns?: string[];
  allowedWritePathPatterns?: string[];
}

export interface KodaXChildContextBundle {
  id: string;
  fanoutClass: KodaXChildFanoutClass;
  objective: string;
  scopeSummary?: string;
  evidenceRefs: string[];
  constraints: string[];
  readOnly: boolean;
  /**
   * FEATURE_102 / FEATURE_259 — semantic model tier intent. The runtime maps
   * configured `fast`/`deep` tiers to concrete routes and safely inherits the
   * parent when a tier is unavailable or ineligible.
   */
  modelHint?: KodaXChildModelHint;
  /**
   * FEATURE_217 (v0.7.49): workflow-level child isolation hint. Default is
   * shared parent cwd; `worktree` is opt-in and parent-managed.
   */
  isolation?: WorkflowIsolation;
  /**
   * FEATURE_191 — optional registered specialist agent name. When set,
   * the child is dispatched with that agent's `instructions` /
   * `tools` / `reasoning` / `guardrails` instead of the stock Worker
   * bundle. Resolved via `resolveConstructedAgent(name)` at dispatch
   * time; unknown names are rejected by `toolDispatchChildTask` with
   * a tool-result error (not throw) before the bundle reaches
   * `executeReadChild` / `executeWriteChild`. Optional — omitting
   * preserves byte-identical v0.7.42 baseline dispatch behavior.
   */
  specialistName?: string;
  /**
   * FEATURE_102 Phase 2 (v0.7.45) — explicit per-dispatch provider/model the
   * dispatching agent chose for this child (e.g. a cross-family second review).
   * Priority in child-executor: `bundle.provider/model` > specialist's declared
   * model > parent default. Omitting both inherits the parent (byte-identical).
   */
  provider?: string;
  model?: string;
  /** Optional per-dispatch reasoning effort. Omit to inherit the parent effort. */
  effort?: KodaXWireReasoningEffort;
  /**
   * FEATURE_246 Part B — optional JSON Schema (opaque) for the child's
   * structured output. When set, the child briefing asks for a fenced JSON
   * block matching it; the child executor parses + validates the result (with
   * one bounded repair turn) and surfaces it on `KodaXChildAgentResult.structured`.
   */
  outputSchema?: unknown;
  /**
   * Runtime-only fixed AMA result contract. Unlike Workflow outputSchema,
   * invalid output is parse-only and never starts a repair model turn.
   */
  structuredOutputContract?: 'pattern-disposition-parse-only';
  /** Trusted host provenance plus the generated script's terse-result declaration. */
  workflowOutputContract?: {
    readonly kodaxAuthored: boolean;
    readonly terseResult: boolean;
  };
}

/**
 * FEATURE_120 v0.7.39 Phase 4 — model tier hint. Tier semantics:
 *   - `'fast'` — short lookups (read 1-2 files, simple grep).
 *   - `'balanced'` — normal subtasks (default behavior; same as omit).
 *   - `'deep'` — heavy reasoning (multi-file analysis, complex audit).
 *
 * `omit` ≡ `'balanced'` so the absent case maps to "default routing".
 * Validators MUST reject other strings (the dispatch tool drops
 * unknown values silently with a tolerant fallback to `undefined`).
 */
export type KodaXChildModelHint = 'fast' | 'balanced' | 'deep';

export type KodaXChildTierOutcome =
  | 'applied'
  | 'balanced-parent'
  | 'fast-write-ineligible'
  | 'unconfigured'
  | 'shadowed-by-selector'
  | 'inherited';

export type KodaXChildRouteSource = 'explicit' | 'specialist' | 'tier' | 'parent' | 'default';

export interface KodaXChildRouteFacts {
  readonly requestedTier: KodaXChildModelHint | 'inherited';
  readonly tierOutcome: KodaXChildTierOutcome;
  readonly providerSource: KodaXChildRouteSource;
  readonly modelSource?: Exclude<KodaXChildRouteSource, 'default'>;
  readonly initialProvider?: string;
  readonly initialModel?: string;
  readonly finalProvider?: string;
  readonly finalModel?: string;
  readonly resolvedEffort?: string;
  readonly fallbackReason?: string;
  readonly iterations?: number;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly outputTokens?: number;
  readonly digestTokens?: number;
  readonly durationMs?: number;
}

/**
 * Bounded terminal execution failure facts. Provider failures use only safe
 * structured facts, never raw upstream messages or bodies. Local exceptions
 * retain a bounded diagnostic with scoped Provider credentials redacted.
 */
export interface KodaXExecutionFailure {
  readonly source?: 'provider' | 'local';
  /** Summary, safe facts and the underlying reason, independent of any assistant reply. */
  readonly message: string;
  /** Fixed KodaX summary of the failure category; never contains upstream text. */
  readonly safeMessage: string;
  /** Underlying reason (Provider response text or exception message): credential-redacted and bounded. */
  readonly detail?: string;
  readonly errorName?: string;
  readonly errorClass: ResilienceErrorClass | 'local_execution_error';
  /** Most specific safe upstream or KodaX failure code available. */
  readonly code?: string;
  readonly failureCode?:
    | 'provider_not_registered'
    | 'request_build_failed'
    | 'protocol_mismatch'
    | 'response_stream_error';
  readonly provider?: string;
  readonly model?: string;
  readonly requestPhase: FailureStage | 'local_execution';
  readonly providerStage?: 'catalog' | 'request_build' | 'transport' | 'response_stream';
  readonly httpStatus?: number;
  /** Explicit upstream retry/fallback veto, preserved through returned failures. */
  readonly retryable?: boolean;
  readonly upstreamCode?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly elapsedMs?: number;
  /**
   * The same Provider content rejection ended this session's previous Run too, so
   * something in the history is the likely cause. Clients may offer session recovery.
   */
  readonly historyRejected?: boolean;
}

export interface KodaXChildAgentResult {
  readonly iteration?: { readonly current: number; readonly max: number };
  childId: string;
  fanoutClass: KodaXChildFanoutClass;
  status: 'completed' | 'blocked' | 'failed';
  disposition: 'candidate' | 'valid' | 'false-positive' | 'needs-more-evidence';
  summary: string;
  evidenceRefs: string[];
  contradictions: string[];
  artifactPaths?: string[];
  sessionId?: string;
  /** Bounded workflow transcript digest. Full `summary` remains the synthesis/audit source. */
  digest?: string;
  /** True when a workflow child digest was attempted but failed (error/timeout/empty distillation). */
  digestFailed?: boolean;
  /** True when a workflow child digest is running asynchronously and may arrive later. */
  digestPending?: boolean;
  /** Actual provider/model selected for this child run, when known. */
  provider?: string;
  model?: string;
  /** Terminal execution failure, independent of assistant text. */
  failure?: KodaXExecutionFailure;
  /** Actual iterations consumed by this child agent. */
  actualIterations?: number;
  /** Best-known token usage for this child run. Used by workflow budget accounting. */
  totalTokensUsed?: number;
  /** Token usage attributable only to the optional presentation digest call. */
  digestTokensUsed?: number;
  /** Provider-reported usage for the optional digest call (diagnostic subset of totalTokensUsed). */
  digestUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly cacheReadTokens?: number;
  };
  /** Correlated model-tier and fallback facts for cost/quality reporting. */
  routeFacts?: KodaXChildRouteFacts;
  /** True when the child exhausted its iteration budget before completing. */
  limitReached?: boolean;
  /**
   * True when the child's `runKodaX` exited via CAP-083 AbortError silent
   * terminal (`KodaXResult.interrupted === true`). Surfaces the
   * "success but empty lastText" path that produces empty
   * `<task-completed task_id="X"></task-completed>` banners.
   * Diagnostic field — populated by child-executor on the success branch
   * and consumed by dispatch-child-tasks' empty-summary fallback.
   */
  interrupted?: boolean;
  /**
   * FEATURE_246 Part B — schema-validated structured output parsed from the
   * child's final text (present only when the bundle carried `outputSchema`
   * and a JSON value was parseable). Surfaced to the workflow runtime as
   * `WorkflowTaskResult.structured`.
   */
  structured?: unknown;
}

export interface KodaXParentReductionContract {
  owner: 'parent';
  strategy: 'direct-parent' | 'evaluator-assisted' | 'reducer-child';
  collapseChildTranscripts: boolean;
  summary: string;
  requiredArtifacts: string[];
}

export interface KodaXChildExecutionResult {
  readonly results: readonly KodaXChildAgentResult[];
  readonly mergedFindings: readonly KodaXChildFinding[];
  readonly mergedArtifacts: readonly string[];
  readonly totalTokensUsed: number;
  readonly cancelledChildren: readonly string[];
}

export interface KodaXChildFinding {
  readonly childId: string;
  readonly objective: string;
  readonly evidence: readonly string[];
  readonly artifacts: readonly string[];
}

export type KodaXAgentMode =
  | 'ama'
  /** @deprecated SA was retired; accepted as input only and carries no behavior. */
  | 'sa'
  /** @deprecated AMAW was merged into AMA in v0.7.72; accepted as an input alias only. */
  | 'amaw';
export type KodaXCanonicalAgentMode = 'ama';

/**
 * Normalize retired spellings at every public SDK entry boundary. `amaw` is
 * AMA. `sa` becomes unlabeled: managed entries then default to AMA, and the
 * direct `runKodaX` engine keeps the unlabeled behavior `sa` always had there.
 */
export function normalizeKodaXAgentMode(
  mode: KodaXAgentMode | undefined,
): KodaXCanonicalAgentMode | undefined {
  return mode === 'sa' || mode === undefined ? undefined : 'ama';
}
export type KodaXMemoryStrategy = 'continuous' | 'compact' | 'reset-handoff';
export type KodaXBudgetDisclosureZone = 'green' | 'yellow' | 'orange' | 'red';

export interface KodaXManagedTaskHarnessTransition {
  from: KodaXHarnessProfile;
  to: KodaXHarnessProfile;
  round: number;
  source: 'scout' | 'evaluator';
  reason?: string;
  approved: boolean;
  denialReason?: string;
}

export type KodaXManagedTaskPhase =
  | 'starting'
  | 'routing'
  | 'preflight'
  | 'round'
  | 'worker'
  | 'upgrade'
  | 'verifying'
  | 'completed';

export type KodaXManagedLiveEventPresentation =
  | 'status'
  | 'assistant'
  | 'thinking';

export interface KodaXManagedLiveEvent {
  key: string;
  kind: 'progress' | 'completed' | 'notification' | 'warning';
  presentation?: KodaXManagedLiveEventPresentation;
  phase?: KodaXManagedTaskPhase;
  workerId?: string;
  workerTitle?: string;
  summary: string;
  detail?: string;
  persistToHistory?: boolean;
}

export interface KodaXManagedTaskStatusEvent {
  agentMode: KodaXAgentMode;
  harnessProfile: KodaXHarnessProfile;
  /**
   * FEATURE_247 — SDK-consumer agent profile driving this managed task, echoed
   * from `options.context.agentProfile`. Absent ⇒ default Coding Agent.
   */
  agentProfile?: KodaXAgentProfile;
  activeWorkerId?: string;
  activeWorkerTitle?: string;
  childFanoutClass?: KodaXChildFanoutClass;
  childFanoutCount?: number;
  currentRound?: number;
  maxRounds?: number;
  phase?: KodaXManagedTaskPhase;
  note?: string;
  detailNote?: string;
  events?: KodaXManagedLiveEvent[];
  persistToHistory?: boolean;
  upgradeCeiling?: KodaXHarnessProfile;
  globalWorkBudget?: number;
  budgetUsage?: number;
  budgetApprovalRequired?: boolean;
}

export interface KodaXVerificationScorecardCriterion {
  id: string;
  label: string;
  threshold: number;
  score: number;
  passed: boolean;
  weight: number;
  requiredEvidence?: string[];
  evidence?: string[];
  reason?: string;
}

export interface KodaXVerificationScorecard {
  rubricFamily?: KodaXTaskVerificationContract['rubricFamily'];
  overallScore: number;
  verdict: 'accept' | 'revise' | 'blocked';
  criteria: KodaXVerificationScorecardCriterion[];
  trend?: 'improving' | 'flat' | 'regressing';
  summary?: string;
}

export interface KodaXRoleRoundSummary {
  role: KodaXTaskRole;
  round: number;
  objective: string;
  confirmedConclusions: string[];
  unresolvedQuestions: string[];
  nextFocus: string[];
  summary: string;
  sourceWorkerId?: string;
  updatedAt: string;
}

export interface KodaXBudgetExtensionRequest {
  requestedIters: 1 | 2 | 3;
  reason: string;
  completionExpectation: string;
  confidenceToFinish: number;
  fallbackIfDenied: string;
}

export interface KodaXManagedBudgetSnapshot {
  totalBudget: number;
  reserveBudget: number;
  reserveRemaining: number;
  upgradeReserveBudget?: number;
  upgradeReserveRemaining?: number;
  plannedRounds: number;
  currentRound: number;
  spentBudget: number;
  remainingBudget: number;
  workerId?: string;
  role?: KodaXTaskRole;
  currentHarness?: KodaXHarnessProfile;
  upgradeCeiling?: KodaXHarnessProfile;
  zone?: KodaXBudgetDisclosureZone;
  showExactRoundCounter?: boolean;
  allowExtensionRequest?: boolean;
  mustConverge?: boolean;
  softMaxIter?: number;
  hardMaxIter?: number;
  extensionGrantedIters?: number;
  extensionDenied?: boolean;
  extensionReason?: string;
}

/** Mutable tracker for filesystem/shell mutations observed during managed Worker execution. */
export interface ManagedMutationTracker {
  readonly files: Map<string, number>;
  totalOps: number;
  /**
   * Count of high-risk shell mutations (git push/commit/rm, npm install/publish,
   * rm/mv/cp, etc.) the Worker ran via `bash`. Tracked separately from `totalOps`
   * because bash writes are a blind spot — we cannot know which file / how many
   * lines a shell command touched — so the Verifier gate fires conservatively on
   * any risky shell op rather than inferring risk back out of `totalOps`.
   * Optional: defaults to 0 when absent (read as `riskyShellOps ?? 0`).
   */
  riskyShellOps?: number;
  /**
   * Count of filesystem mutations whose touched file could NOT be attributed
   * from the tool input (the path is computed inside the handler): `undo`,
   * `worktree_create` / `worktree_remove`, `stage_construction` /
   * `stage_agent_construction`, or `stage_self_modify`. These bump `totalOps`
   * but leave `files` empty,
   * so without a separate count they would look like trivial no-op work to the
   * Verifier gate. Like `riskyShellOps`, an unattributable write is a blind spot
   * the gate fires on conservatively. Optional: read as `unattributedWriteOps ?? 0`.
   */
  unattributedWriteOps?: number;
  /** Set to true after scope reflection has been injected once. Prevents repeated injection. */
  reflectionInjected?: boolean;
  /** Paths newly created during this run (recorded on successful `write` to a missing file). */
  createdFiles?: Set<string>;
  /** True once any tracked mutation executed inside a `script_exec` cell. */
  viaScript?: boolean;
}

export interface ResearchEvidenceTracker {
  /** Successful `web_search` calls (secondary snippet leads). */
  webSearchCount: number;
  /** Successful `web_fetch` calls with non-error 2xx/provider status and no `[SOURCE_INCOMPLETE` truncation. */
  webFetchFullCount: number;
  /** Successful `read` calls observed in this run. */
  totalReads: number;
  /**
   * URLs or data/log/doc file paths whose latest `web_fetch` or `read` returned
   * truncated/incomplete content. Cleared for a target when a subsequent full
   * fetch or full/EOF read completes it.
   */
  incompleteSources: Set<string>;
  /**
   * Subset of `incompleteSources` originating from truncated `web_fetch` calls
   * (triggers even on a single call, unlike routine single-file reads).
   */
  incompleteWebFetches?: Set<string>;
  /** Set to true after research evidence-gap reflection has been injected once. */
  reflectionInjected?: boolean;
}

export interface KodaXSkillScriptInputFile {
  /** Workspace-relative source path copied into the isolated staging directory. */
  readonly path: string;
  /** Optional staging-relative name; defaults to the source basename. */
  readonly as?: string;
}

export interface KodaXSkillScriptOutputFile {
  /** Staging-relative path produced by the script. */
  readonly path: string;
  /** Workspace-relative destination populated after a successful run. */
  readonly target: string;
}

export interface KodaXSkillScriptRunInput {
  readonly skill: string;
  readonly script: string;
  readonly args: readonly string[];
  readonly inputs: readonly KodaXSkillScriptInputFile[];
  readonly outputs: readonly KodaXSkillScriptOutputFile[];
}

/** Run-scoped, fail-closed broker used by the remote-only Skill script tool. */
export interface KodaXSkillScriptRunner {
  run(input: KodaXSkillScriptRunInput, context: {
    readonly workspaceRoot: string;
    readonly signal?: AbortSignal;
  }): Promise<string>;
  dispose(): Promise<void>;
}

/** Trusted coding host bridge; lifecycle state remains owned by the Agent controller. */
export interface KodaXActorHost {
  /**
   * Whether a child Agent keeps working after the Run that spawned it ends.
   * A Host keeps it and delivers its result as a Session wake; without a
   * Host nothing would deliver it, so spawn_agent waits for the child.
   */
  readonly childrenOutliveRun: boolean;
  createWorkflowOwner(parentPath: string, runId: string): Promise<AgentActorClient>;
  workflowOwnerSignal(ownerPath: string): AbortSignal;
  settleWorkflowOwner(
    ownerPath: string,
    state: 'completed' | 'failed' | 'interrupted',
    result: AgentExecutionResult & { readonly error?: string },
  ): Promise<void>;
  bindActor(actorPath: string): AgentActorClient;
  closeActor(targetPath: string, reason?: string): Promise<void>;
  registerTurnExecutor(key: string, executor: AgentTurnExecutor): () => void;
  waitForAgentCapacity(signal?: AbortSignal): Promise<boolean>;
}

export interface CodingActorEnvironment {
  readonly parentCtx: KodaXToolExecutionContext;
  readonly options: KodaXOptions;
  readonly signal?: AbortSignal;
  readonly tools?: readonly string[];
  readonly release?: (result?: AgentExecutionResult, error?: unknown) => void;
  readonly run?: <T>(operation: () => Promise<T>) => Promise<T>;
}
export type CodingActorEnvironmentFactory = (input: AgentExecutionInput) => Promise<CodingActorEnvironment>;

export interface CodingActorCredentialTarget {
  readonly actorPath: string;
  readonly turnId: string;
  readonly providers: readonly string[];
}

export type CodingActorCredentialAccessFactory = (
  target: CodingActorCredentialTarget,
) => ProviderCredentialLeaseAccess;

export type ClientActorMutationOptions = AgentMutationOptions & {
  readonly executionPrincipalId?: string;
  readonly requestId?: string;
  /** The credential is lent by the Session, not chosen by the caller: a child at work takes a follow-up without it. */
  readonly credentialLent?: boolean;
};

/** Actor Session operations exposed through the Runtime context and its public constructor. */
export interface KodaXActorSession extends KodaXActorHost {
  initialize(): Promise<void>;
  attach(parentCtx: KodaXToolExecutionContext, options: KodaXOptions, callerPath?: string): AgentActorClient;
  rootControl(): AgentActorClient;
  resumeCheckpointTurn(actorPath: string, turnId: string): Promise<AgentTurnRef>;
  resumeGenerationChildren(runId: string, parentPath?: string): Promise<void>;
  spawnRoot(input: AgentSpawnInput, options?: ClientActorMutationOptions,
    credentialAccess?: CodingActorCredentialAccessFactory, environment?: CodingActorEnvironmentFactory): Promise<AgentTurnRef>;
  followupRoot(actorPath: string, objective: string, options?: ClientActorMutationOptions,
    credentialAccess?: CodingActorCredentialAccessFactory, environment?: CodingActorEnvironmentFactory): Promise<AgentFollowupResult>;
  health(): AgentControllerHealth;
  independentTurnIds(): ReadonlySet<string>;
  quiesceClient(principalId: string): Promise<{
    readonly turns: readonly Pick<AgentTurnRef, 'actorPath' | 'turnId'>[];
    readonly unsettledTurnIds: readonly string[];
  }>;
  ownerId(): string | undefined;
  ownsDurableFence(): boolean;
  waitForWorkflowExecutors(runId: string, signal: AbortSignal): Promise<void>;
  close(reason?: string): Promise<void>;
  quiesceTurn(turnId: string, reason?: string): Promise<void>;
  quiesce(reason?: string, preservedTurnIds?: ReadonlySet<string>): Promise<void>;
  disposeAfterStoreRemoval(reason?: string): void;
}

export interface KodaXManagedWorkBudget {
  totalBudget: number;
  spentBudget: number;
  currentHarness: KodaXHarnessProfile;
  upgradeCeiling?: KodaXHarnessProfile;
  lastApprovalBudgetTotal?: number;
}

export type KodaXShellKind =
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'bash'
  | 'zsh';

export type KodaXShellProfileMode =
  | 'default'
  | 'none'
  | 'login'
  | 'interactive'
  | 'login-interactive';

/**
 * Host-owned, JSON-serializable shell execution policy.
 *
 * The contract is opt-in. When absent, command execution keeps the legacy
 * platform-shell/process.env behavior. When present, KodaX resolves a
 * host-inherited environment through this shell in the effective cwd,
 * then executes the command with the same explicit interpreter.
 */
export interface KodaXShellExecutionContract {
  readonly version: 1;
  readonly shell: {
    readonly kind: KodaXShellKind;
    /** Absolute path is recommended; a bare name is resolved from sanitized PATH. */
    readonly executable?: string;
    /** Trusted fixed arguments inserted before KodaX's generated command flag. */
    readonly args?: readonly string[];
    readonly profile?: KodaXShellProfileMode;
  };
  readonly environment?: {
    /** Legacy `filtered` spelling keeps host variables; `none` keeps only OS bootstrap variables. */
    readonly inherit?: 'filtered' | 'none';
    /** Trusted variables added before profile resolution. */
    readonly set?: Readonly<Record<string, string>>;
    /** Additional glob-style variable-name denies. */
    readonly denyPatterns?: readonly string[];
    /**
     * Trusted shell code run after profile loading and before environment
     * capture. Directory-aware version-manager activation belongs here.
     */
    readonly setup?: string;
    /** Windows-only PATH source. `registry` re-reads current Machine/User PATH. */
    readonly windowsPath?: 'process' | 'registry';
  };
  readonly cache?: {
    /** Strict environment-cache lifetime. Zero disables caching. */
    readonly ttlMs?: number;
    /** Changing this JSON scalar explicitly invalidates an existing cache entry. */
    readonly refreshToken?: string | number;
  };
  readonly probeTimeoutMs?: number;
}

export interface KodaXShellSandboxPrepareInput {
  readonly toolCallId?: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly command: string;
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
  /** Host-selected existing project Exec Policy snapshot that this attempt must not modify. */
  readonly trustedProjectExecPolicyPath?: string;
  /** @deprecated Brokers never perform host fallback; retained for source compatibility. */
  readonly fallbackToNormalExecution?: boolean;
  /** Caller cancellation while waiting for sandbox admission/preparation. */
  readonly signal?: AbortSignal;
  /** Absolute wall-clock deadline shared with the command timeout. */
  readonly deadlineAt?: number;
  readonly reportObservation?: (observation: KodaXShellSandboxObservation) => void;
}

export interface KodaXPreparedShellSandboxInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
  /** Private bootstrap bytes consumed by the native host before target stdin. */
  readonly stdinPrefix?: Uint8Array;
  /** Broker-only framed output. The requested descriptor is never inherited by the target. */
  readonly controlChannel?: {
    readonly fd: 3;
    readonly maxOutputBytes: number;
  };
  /** The authenticated native runner owns a per-command kill-on-close Job. */
  readonly processTreeContainment?: 'native-job';
  readonly processControl?: KodaXShellSandboxProcessControl;
  cleanup(input?: {
    readonly execution: 'not_started' | 'started_or_unknown';
    readonly controlOutput?: Uint8Array;
  }): Promise<KodaXShellSandboxCleanupResult | undefined>;
}

/** Exact target lifecycle proved by a prepared sandbox invocation at cleanup. */
export type KodaXShellSandboxCleanupResult =
  | KodaXShellSandboxObservation
  | {
      readonly version: 1;
      readonly state: 'pre_start_unavailable';
      readonly diagnostic?: string;
    }
  | {
      readonly version: 1;
      readonly state: 'execution_uncertain';
      readonly diagnostic: string;
    };

/** Runtime-owned OS sandbox broker for selected concrete shell calls. */
export interface KodaXShellSandboxProcessControl {
  /** Revalidate the prepared sandbox generation immediately before host spawn. */
  validateStart?(): void | Promise<void>;
  /** Deliver target stdin and keep the native command channel alive. */
  closeInput(
    child: import('node:child_process').ChildProcess,
    signal: AbortSignal | undefined,
    deadlineAt: number,
  ): Promise<void>;
  /** Wait until the sandbox proves that the requested target itself started. */
  attestStart?(
    child: import('node:child_process').ChildProcess,
    signal: AbortSignal | undefined,
    deadlineAt: number,
  ): Promise<
    | { readonly state: 'started' }
    | { readonly state: 'pre_start_unavailable'; readonly diagnostic: string }
  >;
  /** Request native Job termination and wait for its drain attestation. */
  terminate(child: import('node:child_process').ChildProcess): Promise<void>;
}

export interface KodaXShellSandbox {
  /**
   * Host-trusted proof that the prepared root cannot settle while one of its
   * descendants remains alive. Omitted adapters remain source-compatible but
   * cannot authorize opaque process-launching shell calls.
   */
  readonly processTreeContainment?: 'root-exit-drains';
  prepare(
    input: KodaXShellSandboxPrepareInput,
  ): Promise<KodaXPreparedShellSandboxInvocation | undefined>;
}

export interface KodaXShellHostExecutionRequest {
  readonly toolCallId?: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly command: string;
  readonly cwd: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly reason: 'direct-host' | 'sandbox_unavailable' | 'sandbox_denied';
  readonly permissionMode?: KodaXShellPermissionMode;
  readonly diagnostic?: string;
}

export type KodaXShellHostExecutionAuthorizer = (
  request: KodaXShellHostExecutionRequest,
  /** Trusted in-process dispatch context; absent for direct tool callers. */
  context?: GuardrailContext,
) => Promise<boolean | string>;

export type KodaXShellPermissionMode = 'plan' | 'accept-edits' | 'auto' | 'full-access';

/** Canonical snapshot produced by the trusted main-process text authority. */
export interface KodaXTrustedTextFileSnapshot {
  readonly state: 'missing' | 'present';
  readonly content: string;
  readonly revision: string;
  /** Stable canonical namespace slot used by the cross-Runtime kernel lock. */
  readonly slot: string;
  readonly canonicalPath: string;
}

export interface KodaXTrustedTextCommitInput {
  readonly path: string;
  readonly expectedRevision: string;
  readonly content: string;
  readonly createParentDirectories: boolean;
  readonly signal?: AbortSignal;
  readonly toolCall?: KodaXTrustedTextToolCall;
}

/** Exact tool invocation identity; only host-issued approval can give it authority. */
export interface KodaXTrustedTextToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export type KodaXTrustedTextCommitOutcome =
  | {
      readonly status: 'written';
      readonly before: KodaXTrustedTextFileSnapshot;
      readonly after: KodaXTrustedTextFileSnapshot;
      /** True when Windows recovered a mutex abandoned by a dead peer. */
      readonly recoveredAbandonedLock: boolean;
    }
  | {
      readonly status: 'stale';
      readonly currentRevision: string;
    }
  | {
      /** The replacement linearized, but its durability or rollback could not be proven. */
      readonly status: 'committed_uncertain';
      readonly before: KodaXTrustedTextFileSnapshot;
      readonly after: KodaXTrustedTextFileSnapshot;
      readonly recoveredAbandonedLock: boolean;
      readonly reason: string;
    };

/**
 * Host-owned trusted text authority. It performs final canonical policy
 * validation, no-follow traversal, cross-Runtime locking, locked CAS, flush,
 * and atomic replacement without entering the shell sandbox graph.
 */
export interface KodaXTrustedTextMutationHost {
  snapshot(input: {
    readonly path: string;
    readonly createParentDirectories: boolean;
    readonly signal?: AbortSignal;
    readonly toolCall?: KodaXTrustedTextToolCall;
  }): Promise<KodaXTrustedTextFileSnapshot>;
  commit(input: KodaXTrustedTextCommitInput): Promise<KodaXTrustedTextCommitOutcome>;
}

/** Runtime-owned exact workspace roots shared by shell and direct text tools. */
export interface KodaXWorkspaceSandboxRootRegistry {
  list(): readonly string[];
  register(root: string): Promise<void>;
  unregister(root: string): Promise<void>;
}

/** One tool operation reconstructed from an interrupted Run's saved Host checkpoint. */
export interface KodaXInterruptedRunOperation {
  readonly assistantOutputId?: string;
  /** Provider call id; unique only within one turn, never across turns. */
  readonly toolUseId: string;
  /** Turn that owned the invocation; falls back to the Run's turn when absent. */
  readonly turnId?: string;
  readonly name: string;
  /** Short, already-bounded description of the tool input (path, command, url). */
  readonly target?: string;
  /** First line of the recorded result; absent when no result was recorded. */
  readonly result?: string;
}

/** Assistant text one provider call streamed before an interrupted Run stopped. */
export interface KodaXInterruptedRunReply {
  readonly turnId?: string;
  /** Canonical generated output identity; supplied by the Host checkpoint. */
  readonly outputId?: string;
  /** Effective streamed text (retries replaced); only its tail is kept when long. */
  readonly text: string;
  /** True when earlier text of the same reply was dropped by the bound. */
  readonly truncated: boolean;
}

/** Saved Host evidence for one earlier Run whose effects are not in formal history. */
export interface KodaXInterruptedRunEvidence {
  readonly runId: string;
  /** Turn of the user message that started the Run; anchors branch membership. */
  readonly turnId?: string;
  /** Accepted input identity anchors Runs interrupted before their first turn. */
  readonly inputId?: string;
  readonly terminalCode: string;
  /** Checkpoint order; operations without `result` have an unknown outcome. */
  readonly operations: readonly KodaXInterruptedRunOperation[];
  /** Checkpointed replies in output order; unconfirmed text, never formal history. */
  readonly replies?: readonly KodaXInterruptedRunReply[];
}

export interface KodaXContextOptions {
  /** Host-injected media owner; absent leaves the visual tools unavailable. */
  visualObservationOwner?: import('@kodax-ai/agent/media').VisualObservationOwner;
  /** Host-owned Run identity for extension effects; standalone runs mint their own. */
  runtimeRunId?: string;
  /**
   * Runtime-authenticated authority for permission review. Child runtimes must
   * preserve the root request and add delegation metadata instead of treating
   * their generated briefing as a new user authorization.
   */
  permissionIntent?: import('@kodax-ai/agent').GuardrailPermissionIntent;
  /** Runtime-owner config home for note stores and project data. */
  configHome?: string;
  /** Runtime-internal shared work ledger inherited by every descendant Agent run. */
  managedWorkBudget?: KodaXManagedWorkBudget;
  /**
   * Runtime-internal root `/goal` charge point inherited by every descendant
   * Agent run. A run without its own `goalRuntime` reports each provider call here.
   */
  goalUsageSink?: import('./goal/lifecycle.js').GoalUsageSink;
  /**
   * Runtime-internal per-Run cumulative token sink inherited by descendant Agent
   * runs so child token consumption counts toward `options.maxTokens`.
   */
  runTokenUsageSink?: (usage: KodaXTokenUsage) => void;
  /** FEATURE_260 runtime-owned identity used for scoped memory reads. */
  memoryIdentity?: MemoryContextIdentity;
  /**
   * `'off'` runs without the Host owner’s note stores, memory tool,
   * or note reflection. The Runtime sets it for
   * Runs driven by a remote principal (A2A), whose input is not the owner's.
   */
  hostMemory?: 'off';
  /** Runtime-minted collaboration principal for this actor execution. */
  actorControl?: AgentActorClient;
  /**
   * Exact MessageQueue route for the Actor execution. Actor children keep
   * independent transcript session ids, so their collaboration mailbox cannot
   * be derived from the child run's session id.
   *
   * @internal
   */
  actorQueueAgentId?: string;
  /**
   * Stable logical Session namespace used only for context identity. Child
   * transcripts remain isolated under their physical worker Session ids.
   *
   * @internal
   */
  contextIdentitySessionId?: string;
  /**
   * Whether compaction in this physical run owns the canonical context
   * revision. Synthetic digest/repair requests share attribution but not
   * canonical history ownership.
   *
   * @internal
   */
  ownsContextRevision?: boolean;
  /** Trusted host operations that are intentionally absent from model-facing clients. */
  actorHost?: KodaXActorHost;
  /** Runtime-owned session Actor tree; attached when a root run builds its tool context. */
  actorSession?: KodaXActorSession;
  /**
   * Runtime-owned admission window for interrupt input targeted at the active
   * run. Its presence opts the managed Runner into consuming already-accepted
   * input before a terminal candidate is allowed to complete.
   *
   * @internal
   */
  interruptInput?: {
    closeInputWindow(): void;
    reopenInputWindow(): void;
    /** Host retains the batch until the supplied canonical persistence succeeds. */
    /** Host-owned cross-session agent reports, committed at model boundaries. */
    consumeSideMessages?(history: readonly KodaXMessage[], persist: (messages: readonly KodaXMessage[]) => Promise<void>): Promise<boolean>;
    consumePendingInputs?(persist: (inputs: readonly QueuedMessage[]) => Promise<void>): Promise<readonly QueuedMessage[]>;
    /** Read-only Host queue fact for invalidating a recovery plan; does not request end-of-turn yielding. */
    hasPendingInputs?(): boolean;
  };
  /** Host attribution for an explicit Workflow command, SDK request, or natural-language product word. */
  workflowIntent?: 'explicit';
  /** Project root used for project-scoped prompts, permissions, and path policy. */
  gitRoot?: string | null;
  /** Host-owned origin of project Markdown rules across isolated worktrees. */
  projectRulesRoot?: string;
  /**
   * Explicit working directory used for prompt context, relative tool paths,
   * and shell execution. Defaults to `gitRoot`, then `process.cwd()`.
   */
  executionCwd?: string;
  /** Optional host-owned shell/environment resolution policy for command tools. */
  shellExecution?: KodaXShellExecutionContract;
  /** Runtime-owned OS sandbox broker; never accepted from serialized model input. */
  shellSandbox?: KodaXShellSandbox;
  /** Run-owned route sampled once when each shell call starts. */
  resolveShellPermissionMode?: () => KodaXShellPermissionMode | undefined;
  /** Runtime-owned decision at the exact unsandboxed shell boundary. */
  authorizeShellHostExecution?: KodaXShellHostExecutionAuthorizer;
  /** Runtime-owned trusted host transaction authority for direct text tools. */
  trustedTextMutationHost?: KodaXTrustedTextMutationHost;
  /** Runtime-owned linked-worktree roots; never accepted from model input. */
  workspaceSandboxRoots?: KodaXWorkspaceSandboxRootRegistry;
  /** Fail-closed host policy applied to every concrete file a read tool opens. */
  assertReadablePath?: (candidate: string) => void;
  /**
   * Best-known token snapshot for the current conversation history.
   * When present, the core will prefer it over local estimation and rebase it as
   * messages change.
   */
  contextTokenSnapshot?: KodaXContextTokenSnapshot;
  projectSnapshot?: string;
  longRunning?: {
    featuresFile?: string;
    progressFile?: string;
  };
  /** Optional semantic hints for provider-policy evaluation. */
  providerPolicyHints?: KodaXProviderPolicyHints;
  /** Optional repository routing signals that downstream planning layers can reuse. */
  repoRoutingSignals?: KodaXRepoRoutingSignals;
  /** Optional repo-intelligence mode override for this run. */
  repoIntelligenceMode?: KodaXRepoIntelligenceMode;
  /** Optional repo-intelligence trace toggle for this run. */
  repoIntelligenceTrace?: boolean;
  /**
   * Optional runtime-context diagnostics for SDK/daemon hosts. When false or
   * omitted, no extra budget/exposure calculation is performed.
   */
  contextDiagnostics?: boolean;
  disableAutoTaskReroute?: boolean;
  /**
   * FEATURE_087/088 (v0.7.28): when true, the prompt builder injects a
   * Tool Construction section that orients the LLM to the
   * scaffold_tool → validate_tool → stage_construction → test_tool →   * activate_tool staircase. Off by default; the surrounding agent (REPL
   * config or task router) flips this on when self-construction is
   * authorized for the session. The corresponding builtin tool handlers
   * are still gated independently by the active-tool set.
   */
  toolConstructionMode?: boolean;
  /** Skills system prompt snippet for progressive disclosure - Skills 系统提示词片段（渐进式披露） */
  skillsPrompt?: string;
  /** Optional run-scoped registry used to pin and restrict Skill invocation. */
  skillRegistry?: ISkillRegistry;
  /** Allowlist of MCP server names visible/callable in this Run. Absent leaves all configured servers visible; `[]` blocks all. */
  allowedMcpServers?: readonly string[];
  /** Allowlist of Skill names visible/invocable in this Run. Absent leaves all discovered Skills available; `[]` blocks all. */
  allowedSkills?: readonly string[];
  /** Skill dynamic execution controls (`dynamicContext`, `hooks`). `false` disables execution and cannot be widened. */
  skillExecution?: KodaXSkillExecutionPolicy;
  /** @internal Run-owned model activation; never accepted from the product wire. */
  activateModelSkill?: (skill: import('@kodax-ai/agent').Skill, args: string, registry: ISkillRegistry, provider?: string) => Promise<{
    readonly modelOverride?: string;
    readonly additionalContext?: string;
  }>;
  /** Remote-runtime broker for explicitly admitted, OS-sandboxed Skill scripts. */
  skillScriptRunner?: KodaXSkillScriptRunner;
  /** @internal Run-owned policy check; never executes hooks or grants read authority. */
  isPagedContentRecoveryAllowed?: () => boolean;
  /** @internal Run-owned authorized result snapshots; never accepted from the product wire. */
  toolResultRecovery?: ToolResultRecovery;
  rawUserInput?: string;
  skillInvocation?: KodaXSkillInvocationContext;
  /** Trusted Host execution only; never accepted from the product wire. */
  commandInvocation?: KodaXCommandInvocationContext;
  /** Optional repository-intelligence snapshot injected into the system prompt. */
  repoIntelligenceContext?: string;
  /** Optional user-supplied artifacts carried with the current prompt. */
  inputArtifacts?: KodaXInputArtifact[];
  /** Internal execution-mode overlay appended to the system prompt */
  promptOverlay?: string;
  /**
   * Runtime-owned journals of earlier Runs in this Session that stopped with
   * an unknown effect outcome. Both the managed and the direct coding path
   * render the ones whose turn is still on the active history path as a
   * transient recovery record; it is never written into formal history.
   *
   * @internal
   */
  interruptedRunEvidence?: readonly KodaXInterruptedRunEvidence[];
  /**
   * Scoped specialist-agent resolver for embedders that run multiple
   * projects/sessions in one process. When absent, constructed-agent
   * lookups use the legacy process-global registry.
   */
  agentScope?: KodaXAgentScope;
  /** FEATURE_258: host-bound external-agent plane and non-model dispatch context. */
  agentExecutorPlane?: AgentExecutorPlaneBinding;
  /** Optional task-engine surface label used to track managed tasks across UX entry points. */
  taskSurface?: KodaXTaskSurface;
  /**
   * Host-provided live-turn attribution for this invocation. Embedders that
   * resume, interrupt, or deliver queued prompts outside KodaX's own queue can
   * preserve the real delivery kind without the SDK guessing from event order.
   */
  liveTurn?: {
    deliveryKind?: KodaXTurnDeliveryKind;
    turnId?: string;
    deliveryId?: string;
    promptId?: string;
  };
  /** Optional directory where managed task artifacts should be written. */
  managedTaskWorkspaceDir?: string;
  /** Internal managed-worker protocol emission configuration. */
  managedProtocolEmission?: {
    enabled: boolean;
    role: Exclude<KodaXTaskRole, 'direct'>;
    /** When true, protocol emission is available but not required. Auto-continue won't fire for missing protocol. */
    optional?: boolean;
  };
  /** Mutable mutation tracker shared between worker events and the protocol tool handler. */
  mutationTracker?: ManagedMutationTracker;
  /** FEATURE_067 v3: Tool names to exclude from API-level tool list (child agents). */
  excludeTools?: readonly string[];
  /**
   * FEATURE_247 (R2) — profile-scoped tool visibility predicate applied when the
   * model-visible tool list is built (in addition to `excludeTools`). Tools for
   * which it returns `false` are hidden from the model. Absent ⇒ no policy (only
   * `excludeTools` applies) — the default Coding Agent path is unchanged.
   */
  toolVisibilityPolicy?: KodaXToolVisibilityPolicy;
  /**
   * Opt an explicit SDK profile/prompt/tool policy into the selected workMode.
   * Intersects the mode's tool surface with existing host restrictions; never
   * grants tools or permissions. Omitted preserves the legacy Coding path.
   * Specialist children (currentAgentId set) retain their declared scope.
   */
  workModePolicy?: 'intersect';
  /**
   * FEATURE_067 v3: On a root Run (managed Worker) it goes first and replaces
   * the KodaX identity and guidance; Environment, Memory and trust sections are
   * still appended. On the internal leaf executor (child Agents, digests and
   * repairs) it replaces the entire system prompt.
   */
  systemPromptOverride?: string;
  /** Application prompt customization; managed Runs only. See {@link KodaXPromptSpec}. */
  prompt?: KodaXPromptSpec;
  /** Optional structured metadata carried into the managed task contract. */
  taskMetadata?: Record<string, KodaXJsonValue>;
  /** Optional structured verification contract carried into managed tasks. */
  taskVerification?: KodaXTaskVerificationContract;
  /**
   * FEATURE_247 — SDK-consumer agent profile (KodaX-Space Partner et al).
   * Opaque identity + optional AMA-path instructions + task verification
   * requirements. Absent ⇒ the default Coding Agent (no behavioral change). See
   * {@link KodaXAgentProfile}.
   */
  agentProfile?: KodaXAgentProfile;
  /**
   * FEATURE_074: Plan-mode block predicate provided by the parent REPL. The predicate
   * closes over live parent state so mid-run mode toggles propagate to in-flight
   * children. Returns the block reason for currently-plan-mode-violating calls, or
   * `null` when the call is allowed right now. When absent, children run without
   * plan-mode enforcement.
   */
  planModeBlockCheck?: (tool: string, input: Record<string, unknown>) => string | null;
  /**
   * FEATURE_123 v0.7.44 — propagate the current agent's id into the
   * spawned runtime so its tools can self-identify (and so peer
   * `send_message` calls can stamp a `from=...` framing tag + reject
   * self-targeted sends).
   */
  currentAgentId?: string;
  /**
   * FEATURE_123 v0.7.44 — propagate the dispatching agent's id (the
   * parent of the soon-to-be-spawned runtime) so `send_message(to:
   * "worker")` from a grand-child routes to its direct parent rather
   * than the top-level Worker.
   */
  parentAgentId?: string;
  /**
   * FEATURE_192 v0.7.44 Phase F — `/goal` runtime binding.
   *
   * When set, the runner-driven adapter:
   *   1. Wires `binding.goalContext` onto the tool-execution context
   *      so the 3 goal tools (get_goal / create_goal / update_goal)
   *      read + mutate live state.
   *   2. Wraps the `beforeNextTurn` hook with `withGoalBeforeNextTurn`
   *      for turn-end token + wall-time accounting and budget-limit
   *      transitions.
   *   3. Wraps the `stopHook` with `withGoalStopHook` so a Worker
   *      text-only termination with an active goal returns a
   *      continuation prompt (auto-continue on goal).
   *
   * Constructed by the REPL via `buildGoalRuntimeBinding(deps)` from
   * `packages/coding/src/goal/runtime-wiring.ts`. When undefined, the
   * tool context falls back to `makeDisabledGoalToolsContext()` and
   * the lifecycle hooks pass through unmodified.
   */
  goalRuntime?: import('./goal/runtime-wiring.js').GoalRuntimeBinding;

  /**
   * FEATURE_132 (v0.7.47) — native LSP service for edit-time diagnostics
   * reflux. When omitted, `buildToolExecutionContext` falls back to the
   * process-wide default (`getDefaultLspService()`), so diagnostics work
   * out of the box; hosts/tests inject their own to control or disable it.
   *
   * See `packages/coding/src/lsp/service.ts`.
   */
  lspService?: import('./lsp/service.js').LspService;

  /**
   * The Host's RepoIntel engine, bound to this Run's repository. Child agents working in the
   * same repository inherit it.
   */
  repoIntel?: import('./repo-intelligence/engine/supervisor.js').RepoIntelQuery;
  /**
   * The Session's background shell commands, owned by a Host that keeps them past this Run.
   * Child agents of the Session inherit it.
   */
  backgroundShells?: import('./tools/background-shells.js').SessionBackgroundShells;
  /**
   * When explicitly `false`, disables all background (`run_in_background`) and
   * `monitor` shell execution, hides `background_shells`, and folds `bash` into
   * `script_exec` in Script mode (inherited by child agents). Omitted/`true`
   * preserves the default behavior.
   */
  allowBackgroundShell?: boolean;
  /**
   * When explicitly `false`, `web_fetch` refuses direct loopback, private,
   * link-local, and CGNAT targets from hop 0 (inherited by child agents and
   * cannot be widened). Omitted/`true` preserves default local/intranet access.
   */
  allowPrivateNetwork?: boolean;
  /**
   * Maximum foreground `bash` timeout in seconds (integer `1..3600`; inherited
   * by child agents and cannot be widened). Omitted defaults to `300`s
   * (`KODAX_HARD_TIMEOUT`).
   */
  maxBashTimeoutSeconds?: number;
  /** True when the Session is temporary (one-off/stateless); omits random per-session scratch headers from messages[0]. */
  temporary?: boolean;
  /** Optional stable logical key hashed by the Host to derive provider promptCacheKey / metadata.user_id across temporary sessions. */
  cacheAffinityKey?: string;
  /** The Session's schedules, kept by its Host; without it `schedule` and `schedules` are not offered. */
  schedules?: import('./tools/schedules.js').KodaXSessionSchedules;
  /** Messages to the other Sessions of its Host; without it `list_sessions` and `send_session_message` are not offered. */
  sessionMessages?: import('./tools/sessions.js').KodaXSessionMessages;
}

/**
 * FEATURE_221 — an SDK consumer (a product built on KodaX, e.g. KodaX-Space)
 * injects its own product manual so that when ITS users ask "how do I use /
 * configure <product>?", the kodax_manual tool answers with the consumer's
 * topics. `topics` extend the seeded base (override by id, then append);
 * `productName` re-brands the routing rule + scope anchor. Exact topic bodies
 * remain complete; the shared tool-result admission layer owns capacity.
 *
 * `baseTopics` controls how much of KodaX's own manual is present underneath:
 * omit it for the default full base, `[]` for a full white-label replace, or a
 * curated subset (e.g. `KODAX_UNDERLYING_CAPABILITY_TOPICS`) to keep only the
 * mechanism topics a product built on KodaX inherits. For build-time docs, a
 * consumer can import `MANUAL_REGISTRY` to read the base topic bodies directly.
 */
export interface KodaXSelfManualConfig {
  readonly productName?: string;
  readonly topics?: readonly KodaXManualTopicInput[];
  /**
   * Which KodaX base topics to seed before `topics` is layered on. `undefined`
   * ⇒ all base topics (default). `[]` ⇒ none (full replace). A subset ⇒ exactly
   * those ids. See {@link ResolveKodaXManualOptions.baseTopics}.
   */
  readonly baseTopics?: readonly KodaXManualTopicId[];
}

/**
 * SDK-consumer auto-compaction override. When a field is provided it wins
 * over both the adaptive default and `~/.kodax/config.json`. Lets an
 * embedder that calls `runManagedTask` in-process pin the context window /
 * trigger for a model the built-in capability table doesn't cover (or that
 * it resolves through a custom provider), or tune the always-on compaction
 * policy for a run — without writing to the user's home-dir config file. Omitted fields
 * fall through to the normal resolution cascade.
 */
export interface KodaXCompactionOverride {
  /** Summary reasoning shared by manual/automatic compaction; defaults to false. */
  reasoning?: boolean | KodaXReasoningRequest;
  /** Override the resolved provider context window, in tokens. */
  contextWindow?: number;
  /** Override the auto-compaction trigger percentage (normalized to 15-90). */
  triggerPercent?: number;
  /** Optional absolute token threshold. Missing/zero is inactive. */
  triggerTokens?: number;
  /** @deprecated Automatic large compaction is always enabled. */
  enabled?: boolean;
}

/**
 * FEATURE_222 skill security — host policy for a skill's `!`cmd`` dynamic-context
 * tokens. By default (both fields unset) the LLM-triggered `skill` tool runs
 * those commands via the built-in allowlist + `execSync` — fine for the trusted
 * standalone CLI, but an embedder host (KodaX-Space) wants every shell touch to
 * go through its own permission broker. Set `execute` to route each `!`cmd``
 * through the host, or `disable: true` to refuse them outright.
 */
export interface KodaXSkillDynamicContextPolicy {
  /** Host hook run for each `!`cmd`` token (command, cwd) → stdout. Mediate via
   *  the host's permission broker; throw to refuse a command. */
  execute?: SkillDynamicContextExecutor;
  /** When true, every `!`cmd`` token is refused without executing anything. */
  disable?: boolean;
}

/** Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). */
export interface KodaXSkillExecutionPolicy {
  /** When `false`, Skill `!`cmd`` dynamic-context commands are disabled. */
  readonly dynamicContext?: boolean;
  /** When `false`, Skill frontmatter command hooks are disabled. */
  readonly hooks?: boolean;
}

const WORK_MODE_VALUES = ['agent', 'coding'] as const;
const TOOL_MODE_VALUES = ['direct', 'script'] as const;

/** Product work surface. Coding remains the default. */
export type KodaXWorkMode = (typeof WORK_MODE_VALUES)[number];
/** How the work surface is offered to the model: direct native calls, or composed through Script cells (default). */
export type KodaXToolMode = (typeof TOOL_MODE_VALUES)[number];

/** The one spelling of each mode list, so a validator and its message cannot drift from the type. */
export const KODAX_WORK_MODES: readonly string[] = WORK_MODE_VALUES;
export const KODAX_TOOL_MODES: readonly string[] = TOOL_MODE_VALUES;

export interface KodaXOptions {
  /** Root work surface; omitted means Coding. SDK profiles opt in via context.workModePolicy. */
  workMode?: KodaXWorkMode;
  /** Tool orchestration shape, independent of workMode; omitted means Script cells (`script`). */
  toolMode?: KodaXToolMode;
  /** Explicit host request; Runtime runs it through ordinary tool permissions without an LLM. */
  toolInvocation?: { readonly name: string; readonly input: Record<string, unknown> };
  provider: string;
  model?: string;
  modelOverride?: string;
  /** Selected root effort; legacy reasoningMode/thinking are fallback inputs only. */
  effort?: KodaXWireReasoningEffort;
  thinking?: boolean;
  reasoningMode?: KodaXReasoningMode;
  agentMode?: KodaXAgentMode;
  /** Total concurrent Agent turns for one session, including the root. Defaults to 4. */
  maxConcurrentThreadsPerSession?: number;
  maxIter?: number;
  /** Maximum physical provider generation requests per logical model turn (including the first attempt). */
  maxProviderAttempts?: number;
  /** Maximum cumulative tokens (`inputTokens + outputTokens`, including child Agents) for this Run. */
  maxTokens?: number;
  /** When `true`, if this Run already executed tool calls and reaches its final `maxIter` turn, run that turn without tools to produce a final synthesis. */
  wrapUpOnLastIter?: boolean;
  session?: KodaXSessionOptions;
  context?: KodaXContextOptions;
  events?: KodaXEvents;
  /** A host that handles reflection itself can disable the built-in note job. */
  noteReflection?: 'off';
  extensionRuntime?: ExtensionRuntimeContract;
  /** FEATURE_229: host-owned policy for workflow auto-start and ceilings. */
  workflowHostPolicy?: import('./workflows/invocation-policy.js').WorkflowHostPolicy;
  /**
   * FEATURE_246 Part A2 (ADR-046): durable run-graph base dir for workflow runs
   * the model launches via `run_workflow`. The host (REPL / SDK) resolves it
   * (e.g. `getAgentConfigPath('workflow-runs', projectKey)`); when set + the
   * agent mode is ama/amaw, the tool-execution context wires `ctx.workflowHost`.
   */
  workflowRunsBaseDir?: string;
  /**
   * M2 — per-agent model TIERS for the workflow / dispatch `model_hint`. An
   * embedder maps the semantic tiers to concrete models; a workflow script /
   * dispatch then expresses intent via `modelHint: 'fast' | 'deep'` (NOT a
   * concrete model name — the authoring model has no cognition of the
   * embedder's configured providers). 'fast' routes read-only children only
   * (write/codegen stays on the parent — a quality guard); 'deep' routes any
   * child; an unset tier inherits the parent provider/model. Carried run-scoped
   * (AsyncLocalStorage) by runManagedTask so concurrent SDK sessions never
   * clobber each other; KODAX_FAST/DEEP_PROVIDER/MODEL is the env fallback used
   * by the CLI / config.json path.
   */
  modelTiers?: KodaXModelTiersConfig;
  /**
   * Config-surface SDK peers for settings the llm layer otherwise reads via env.
   * Carried run-scoped (AsyncLocalStorage) by runManagedTask so concurrent SDK
   * sessions are isolated; the KODAX_* env vars are the CLI/config.json fallback.
   * `maxOutputTokens` caps every provider call; `disablePromptCache` turns off
   * Anthropic prompt caching; `lsp: false` disables LSP-assisted diagnostics.
   */
  maxOutputTokens?: number;
  disablePromptCache?: boolean;
  /**
   * When prompt cache entries are kept warm: `off`, `run` (while a Run is active)
   * or `idle` (also while a Session waits for its next Run). Defaults to
   * `KODAX_CACHE_WARMING`, then `idle`. Nested Runs inherit it.
   */
  cacheWarming?: CacheWarmingMode;
  lsp?: boolean;
  /**
   * Workflow engine run-scoped overrides. `maxConcurrency` caps how many child
   * agents a `run_workflow` fans out at once (default 8, clamped to [1, 32]); the
   * `KODAX_WORKFLOW_MAX_CONCURRENCY` env var (bridged from config.json) is the
   * CLI fallback. Carried run-scoped so concurrent SDK sessions stay isolated.
   */
  workflow?: {
    readonly maxConcurrency?: number;
  };
  /**
   * Shell sandbox options. Command targets inherit the host environment by
   * default; the legacy `envPass` field is accepted as inert compatibility
   * input and does not grant additional authority.
   */
  sandbox?: KodaXSandboxOptions;
  /** FEATURE_221: SDK-consumer self-manual injection (product name + topics). */
  selfManual?: KodaXSelfManualConfig;
  /**
   * FEATURE_222 skill security: host policy for skill `!`cmd`` dynamic-context.
   * Absent → built-in allowlist+execSync (trusted-CLI default). See
   * {@link KodaXSkillDynamicContextPolicy}.
   */
  skillDynamicContext?: KodaXSkillDynamicContextPolicy;
  /**
   * FEATURE_092 (v0.7.33): caller-supplied run-scoped guardrails forwarded
   * to `Runner.run` via `RunOptions.guardrails`. Merged with the START
   * agent's declared guardrails (agent-first, then opts). Runtime owns the
   * Auto[LLM] reviewer at the proven host boundary; callers may still inject
   * unrelated ToolGuardrail / InputGuardrail / OutputGuardrail instances.
   * Empty / undefined leaves the agent's own declaration unchanged.
   */
  guardrails?: readonly import('@kodax-ai/agent').Guardrail[];
  /** AbortSignal for cancelling the API request */
  abortSignal?: AbortSignal;
  /**
   * v0.7.42 — `RunningSession` plumbing (closes gap 6 reported by KodaX
   * Space). When provided, the substrate `_attach`es low-level mutators
   * onto this control object so the embedder can flip provider / model
   * / reasoning between turns without restarting the run. The mutations
   * land on the live `RuntimeSessionState` and are picked up by the
   * next-turn CAP-055 provider re-resolution. `startKodaX` (the
   * non-blocking entry) is the canonical producer of this field; direct
   * SDK callers can also instantiate one via {@link createSessionControl}.
   */
  sessionControl?: KodaXSessionControl;
  /**
   * SDK-consumer auto-compaction override. Wins over the adaptive default
   * and `~/.kodax/config.json`. See {@link KodaXCompactionOverride}.
   */
  compaction?: KodaXCompactionOverride;
  /**
   * SDK-consumer timeout budgets for user-facing waits. Values are seconds at
   * the public API boundary; KodaX converts them to milliseconds internally.
   * This does not control internal cleanup/resource-protection watchdogs.
   */
  timeouts?: KodaXTimeoutConfig;
}

export interface KodaXSandboxOptions {
  /** @deprecated Host variables inherit by default; retained for migration compatibility. */
  readonly envPass?: readonly string[];
}

/**
 * Low-level mutators handed to a `KodaXSessionControl` by the substrate.
 * Each setter writes directly into the live `RuntimeSessionState`. Called
 * exactly once per session (just after `buildRuntimeSessionState`).
 */
export interface KodaXSessionMutators {
  setProvider(name: string): void;
  setModel(model: string | undefined): void;
  setReasoning(
    mode: KodaXReasoningMode | undefined,
    options?: Pick<KodaXOptions, 'effort' | 'thinking'>,
  ): void;
}

/**
 * Embedder-facing control surface. Created by the embedder (or by
 * `startKodaX`), passed in via `KodaXOptions.sessionControl`. The
 * substrate calls `_attach` once, after which the control's setter
 * methods apply live to the in-flight run.
 */
export interface KodaXSessionControl {
  /** @internal — wired by `run-substrate`. Do not call from user code. */
  _attach(mutators: KodaXSessionMutators): void;
}

// ============== 结果类型 ==============

export type KodaXTaskSurface = 'cli' | 'repl' | 'plan';
export type KodaXTaskStatus = 'planned' | 'running' | 'blocked' | 'failed' | 'completed';
// FEATURE_114 v0.7.36: 'worker' is the AMA Harness V2 role that collapses
// scout/planner/generator into a single primary agent driving plan + exec
// behind the KODAX_HARNESS_V2 flag. Evaluator stays a separate role.
// Legacy roles (scout/planner/generator/evaluator) remain on the V1 path
// until v0.7.45 cleanup; both paths share the role-prompt switch.
export type KodaXTaskRole = 'direct' | 'scout' | 'planner' | 'generator' | 'evaluator' | 'worker';

export interface KodaXTaskContract {
  taskId: string;
  surface: KodaXTaskSurface;
  objective: string;
  createdAt: string;
  updatedAt: string;
  status: KodaXTaskStatus;
  primaryTask: KodaXTaskType;
  workIntent: KodaXTaskWorkIntent;
  complexity: KodaXTaskComplexity;
  riskLevel: KodaXRiskLevel;
  harnessProfile: KodaXHarnessProfile;
  recommendedMode: KodaXExecutionMode;
  requiresBrainstorm: boolean;
  reason: string;
  contractSummary?: string;
  successCriteria: string[];
  requiredEvidence: string[];
  constraints: string[];
  contractCreatedByAssignmentId?: string;
  contractUpdatedAt?: string;
  metadata?: Record<string, KodaXJsonValue>;
  verification?: KodaXTaskVerificationContract;
}

export interface KodaXTaskRoleAssignment {
  id: string;
  role: KodaXTaskRole;
  title: string;
  dependsOn: string[];
  status: KodaXTaskStatus;
  agent?: string;
  toolPolicy?: KodaXTaskToolPolicy;
  summary?: string;
  sessionId?: string;
}

export interface KodaXTaskWorkItem {
  id: string;
  assignmentId: string;
  description: string;
  execution: 'serial' | 'parallel';
}

export interface KodaXTaskEvidenceArtifact {
  kind: 'json' | 'text' | 'markdown' | 'image';
  path: string;
  description?: string;
}

export interface KodaXTaskEvidenceEntry {
  assignmentId: string;
  role: KodaXTaskRole;
  status: KodaXTaskStatus;
  title?: string;
  round?: number;
  summary?: string;
  output?: string;
  sessionId?: string;
  signal?: 'COMPLETE' | 'BLOCKED' | 'DECIDE';
  signalReason?: string;
}

export interface KodaXTaskEvidenceBundle {
  workspaceDir: string;
  runId?: string;
  artifacts: KodaXTaskEvidenceArtifact[];
  entries: KodaXTaskEvidenceEntry[];
  routingNotes: string[];
}

export interface KodaXOrchestrationVerdict {
  status: KodaXTaskStatus;
  decidedByAssignmentId: string;
  summary: string;
  signal?: 'COMPLETE' | 'BLOCKED' | 'DECIDE';
  signalReason?: string;
  signalDebugReason?: string;
  disposition?: 'complete' | 'blocked' | 'needs_continuation';
}

export interface KodaXManagedTaskRuntimeState {
  childContextBundles?: KodaXChildContextBundle[];
  childAgentResults?: KodaXChildAgentResult[];
  parentReductionContract?: KodaXParentReductionContract;
  budget?: KodaXManagedBudgetSnapshot;
  scorecard?: KodaXVerificationScorecard;
  qualityAssuranceMode?: 'required' | 'optional';
  memoryStrategies?: Record<string, KodaXMemoryStrategy>;
  memoryNotes?: Record<string, string>;
  roleRoundSummaries?: Partial<Record<KodaXTaskRole, KodaXRoleRoundSummary>>;
  routingAttempts?: number;
  routingSource?: KodaXTaskRoutingDecision['routingSource'];
  currentHarness?: KodaXHarnessProfile;
  upgradeCeiling?: KodaXHarnessProfile;
  harnessTransitions?: KodaXManagedTaskHarnessTransition[];
  // FEATURE_193 (v0.7.43) deep V1 cleanup: V1 Scout role retired. The
  // SDK fields `scoutDecision` (Scout's harness/scope decision) and
  // `skillMap` (Scout's skill-projection slot) have been removed
  // physically — V2 Worker reads skillMap / scope context via
  // `ctx.skillInvocation` and the routing-overlay system-prompt section
  // (FEATURE_143) instead.
  completionContractStatus?: Record<string, 'ready' | 'incomplete' | 'blocked' | 'missing'>;
  rawRoutingDecision?: KodaXTaskRoutingDecision;
  finalRoutingDecision?: KodaXTaskRoutingDecision;
  routingOverrideReason?: string;
  providerRuntimeBehavior?: {
    downgraded?: boolean;
    reasons: string[];
  };
  degradedVerification?: {
    fallbackWorkerId?: string;
    reason: string;
    debugReason?: string;
  };
  reviewFilesOrAreas?: string[];
  toolOutputTruncated?: boolean;
  toolOutputTruncationNotes?: string[];
  /**
   * Warn-only todo hygiene telemetry: successful real work started while
   * pending todos existed and no item was marked in_progress. The runner
   * never mutates todo state from this signal.
   */
  todoDriftWarnings?: KodaXTodoDriftWarningEvent[];
  managedTimeline?: KodaXManagedLiveEvent[];
  evidenceAcquisitionMode?: 'overview' | 'diff-bundle' | 'diff-slice' | 'file-read';
  consecutiveEvidenceOnlyIterations?: number;
  globalWorkBudget?: number;
  budgetUsage?: number;
  budgetApprovalRequired?: boolean;
  /** FEATURE_067: Evaluator review prompt for write fan-out diffs. */
  childWriteReviewPrompt?: string;
  /** FEATURE_067: Number of write child diffs pending evaluator review. */
  childWriteDiffCount?: number;
}

export interface KodaXManagedTask {
  contract: KodaXTaskContract;
  roleAssignments: KodaXTaskRoleAssignment[];
  workItems: KodaXTaskWorkItem[];
  evidence: KodaXTaskEvidenceBundle;
  verdict: KodaXOrchestrationVerdict;
  runtime?: KodaXManagedTaskRuntimeState;
}

export interface KodaXManagedVerdictPayload {

  source: 'evaluator' | 'worker' | 'sidecar';
  status: 'accept' | 'revise' | 'blocked';
  reason?: string;
  debugReason?: string;
  followups: string[];
  userFacingText: string;
  userAnswer?: string;
  artifactPath?: string;
  rawArtifactPath?: string;
  rawResponseText?: string;
  nextHarness?: KodaXTaskRoutingDecision['harnessProfile'];
  protocolParseFailed?: boolean;
  verificationDegraded?: boolean;
  strategyReasonCode?:
    | 'missing_requirement'
    | 'contradicted_evidence'
    | 'unsupported_claim'
    | 'unresolved_high_risk'
    | 'verification_degraded';
  recommendedPattern?:
    | 'classify-and-act'
    | 'fan-out-and-synthesize'
    | 'adversarial-verification'
    | 'generate-and-filter'
    | 'tournament'
    | 'loop-until-done';
  targetEvidenceRefs?: string[];
  preferredFallbackWorkerId?: string;

  budgetRequest?: string;
}

/**
 * Signals surfaced by the harness (not the LLM) when V1 Scout's completion
 * looked suspicious.
 *
 * FEATURE_193 (v0.7.43) deep V1 cleanup: V1 Scout role is retired and the
 * Runner-driven path no longer fires `onScoutSuspiciousCompletion`. The
 * type is kept on the SDK surface so the `KodaXEvents.onScoutSuspiciousCompletion`
 * callback signature continues to compile for pre-1.0 SDK consumers (e.g.
 * the REPL renderers that still register a handler). New code MUST NOT
 * emit this signal.
 */
export type KodaXScoutSuspiciousSignal =
  | 'mutation-expected-but-none'
  | 'budget-exhausted'
  | 'no-formal-completion';

export interface KodaXManagedProtocolPayload {
  verdict?: KodaXManagedVerdictPayload;
}

export interface KodaXRuntimeSessionSnapshot {
  extensionState?: KodaXExtensionSessionState;
  extensionRecords?: KodaXExtensionSessionRecord[];
}

export interface KodaXWrittenFile {
  readonly path: string;
  /** Retains a successful Skill promotion even if a later edit changes the file. */
  readonly sourceTool: 'write' | 'edit' | 'multi_edit' | 'insert_after_anchor' | 'run_skill_script';
}

export interface KodaXResult {
  success: boolean;
  lastText: string;
  signal?: 'COMPLETE' | 'BLOCKED' | 'DECIDE';
  signalReason?: string;
  signalDebugReason?: string;
  messages: KodaXMessage[];
  sessionId: string;
  /**
   * FEATURE_247 — the agent profile this run executed under, echoed verbatim from
   * `options.context.agentProfile`. Lets an embedder confirm the running profile
   * was Partner (not the default Coding Agent). Absent ⇒ default Coding Agent.
   */
  agentProfile?: KodaXAgentProfile;
  /** Internal raw protocol output retained for artifact persistence after compacting visible failure text. */
  protocolRawText?: string;
  /** Structured managed-task protocol payload separated from visible text. */
  managedProtocolPayload?: KodaXManagedProtocolPayload;
  /** Final visible routing decision for this run, including harness and work intent. */
  routingDecision?: KodaXTaskRoutingDecision;
  /** Managed task summary produced by the task engine for this run. */
  managedTask?: KodaXManagedTask;
  /** Best-known token snapshot after the round completes. */
  contextTokenSnapshot?: KodaXContextTokenSnapshot;
  /** Latest provider usage when the caller has it directly. */
  usage?: KodaXTokenUsage;
  /** Best-known execution total across fallback attempts; component usage may be incomplete. */
  totalTokensUsed?: number;
  /**
   * Serializable runtime-owned session state for host-owned persistence. Returned by a direct
   * `runKodaX`; Runtime Run results (`runs.await`, Run handles) leave it out (ADR-089).
   */
  runtimeSessionSnapshot?: KodaXRuntimeSessionSnapshot;
  /**
   * FEATURE_076: artifact ledger pre-extracted before round-boundary reshape.
   * Populated when the reshape replaces `messages` with a clean {user, assistant}
   * dialog — tool_result blocks (the source of artifact ledger entries) no
   * longer live in `messages` after reshape. REPL consumers should read this
   * field first, falling back to `extractArtifactLedger(messages)` for
   * backward compatibility on code paths that have not yet been updated.
   */
  artifactLedger?: readonly KodaXSessionArtifactLedgerEntry[];
  /** Successful writes in this invocation; candidates, not permission to publish files.
   * Unlike the compaction ledger, this list is not truncated with conversation history.
   * An empty list is authoritative; undefined supports older/custom executors.
   */
  writtenFiles?: readonly KodaXWrittenFile[];
  /** 是否被用户中断 (Ctrl+C) */
  interrupted?: boolean;
  /** 是否达到迭代上限 */
  limitReached?: boolean;
  /** 是否达到 Run 累计 token 上限 (`budget.maxTokens`) */
  tokenLimitReached?: boolean;
  /** The provider cut the answer short and automatic continuation did not finish it. */
  outputLimitReached?: boolean;
  /** 是否在触及迭代上限的最后一轮完成了禁工具收尾 (`budget.wrapUpOnLastIter`) */
  wrappedUpAtIterationLimit?: boolean;
  /** 是否在触发停滞熔断后完成了收尾轮 (`stall_circuit_breaker`) */
  wrappedUpByCircuitBreaker?: boolean;
  /** Error metadata for recovery - 错误元数据用于恢复 */
  errorMetadata?: SessionErrorMetadata;
  /** Terminal execution failure, independent of assistant text. */
  failure?: KodaXExecutionFailure;
}

// ============== 工具执行上下文 ==============
// Simplified - no permission checks in core

// FEATURE_222 — the user-interaction types now live at the agent layer so the
// MCP elicitation reverse capability can share the same primitive. Re-exported
// here for backward compatibility (existing `../types.js` imports keep working).
import type {
  AskUserAnswer,
  AskUserUnanswered,
  AskUserCustomInputAnswer,
  AskUserQuestionItem,
  AskUserMultiOptions,
  AskUserQuestionOptions,
  AskUserSelectionAnswer,
} from '@kodax-ai/agent';
export type {
  AskUserAnswer,
  AskUserUnanswered,
  AskUserCustomInputAnswer,
  AskUserQuestionItem,
  AskUserMultiOptions,
  AskUserQuestionOptions,
  AskUserSelectionAnswer,
};

/** Program text from a read window, not byte-exact file content. Lines are joined
 * with LF; original line separators and a final newline are not preserved. */
export interface ToolResultTextData {
  readonly kind: 'text';
  readonly text: string;
  readonly normalized: true;
  readonly offset: number;
  readonly line_offset: number;
  /** Number of source lines represented in this window, not the file total. */
  readonly lineCount: number;
  /** True only when this window covers the entire source from its beginning. */
  readonly complete: boolean;
  readonly next?: { readonly offset: number; readonly limit: number; readonly line_offset?: number };
}

export type ToolResultData = ToolResultTextData | { readonly kind: 'json'; readonly value: KodaXJsonValue };

export interface ToolResultProjection {
  readonly content: KodaXToolResultBlock['content'];
  /** Original provider content, before display wrapping. Not parsed or classified. */
  readonly sourceContent?: KodaXToolResultBlock['content'];
  /** Only a trusted renderer may declare which model-visible notes replace a body. */
  readonly modelContent?: string;
  readonly data?: ToolResultData;
}

export interface KodaXToolExecutionContext {
  visualModelSelection?: () => { provider: string; model?: string };
  visualSource?: import('@kodax-ai/agent/media').VisualObservationSource;
  visualObservationOwner?: import('@kodax-ai/agent/media').VisualObservationOwner;
  reserveVisualOutput?: (tokens: number) => import('@kodax-ai/agent/media').VisualOutputReservation;
  visualOutputReservations?: {
    reserve(transcript: readonly KodaXMessage[], capacity: number, tokens: number): import('@kodax-ai/agent/media').VisualOutputReservation;
    settle(transcript: readonly KodaXMessage[]): void;
  };
  admitVisualObservation?: (bytes: Buffer, input: {
    validation: import('@kodax-ai/llm').ImageValidation; sourceKey: string; mediaType: string;
    source?: import('@kodax-ai/agent/media').VisualObservationSource; sourceVersion?: string; sampledAt?: string; signal?: AbortSignal;
  }) => Promise<{ observation: import('@kodax-ai/agent/media').VisualObservation; content: readonly import('@kodax-ai/llm').KodaXToolResultContentItem[] }>;
  admitVisualImage?: (bytes: Buffer, image: import('@kodax-ai/llm').KodaXToolResultImageItem,
    validation: import('@kodax-ai/llm').ImageValidation, sourceKey: string, signal?: AbortSignal,
    source?: import('@kodax-ai/agent/media').VisualObservationSource) => Promise<readonly import('@kodax-ai/llm').KodaXToolResultContentItem[]>;
  /** Effective work surface; runtime-built contexts always set this. Absent means Coding for standalone tool callers. */
  workMode?: KodaXWorkMode;
  /** Internal run/role execution inventory, before model-only schema projection. */
  discoveryToolNames?: readonly string[];
  /** Trusted Runtime home for managed process registration; never model supplied. */
  configHome?: string;
  runtimeRunId?: string;
  /** Declarative human takeover sink forwarded from KodaXEvents (FEATURE_326). */
  onHandoffRequested?: (request: KodaXHandoffRequest) => void;
  extensionExecution?: ExtensionExecutionScope;
  /** Host callback re-entering the complete tool/guardrail dispatch route. */
  invokeCheckedTool?: (name: string, input: Record<string, unknown>, caller?: import('@kodax-ai/agent').RunnerToolContext) => Promise<ExtensionToolResult>;
  /** File backups for undo functionality - 文件备份用于撤销功能 */
  backups: Map<string, string>;
  /** Runtime-minted collaboration principal; model inputs cannot replace its caller path. */
  actorControl?: AgentActorClient;
  /** Runtime-minted MessageQueue route for this Actor's collaboration mailbox. */
  actorQueueAgentId?: string;
  /** Stable logical Session namespace used for child context identity. */
  contextIdentitySessionId?: string;
  /** Runtime-minted exact Actor/Turn owner for collaboration metadata. */
  actorTurnRef?: { readonly actorPath: string; readonly turnId: string };
  /** Shared root-run work ledger; descendant runtimes retain this exact object. */
  managedWorkBudget?: KodaXManagedWorkBudget;
  /** Root `/goal` charge point handed to every descendant Agent run. */
  goalUsageSink?: import('./goal/lifecycle.js').GoalUsageSink;
  /** Per-Run cumulative token sink handed to every descendant Agent run for `budget.maxTokens`. */
  runTokenUsageSink?: (usage: KodaXTokenUsage) => void;
  /** Trusted permission authority inherited independently of child transcripts. */
  permissionIntent?: import('@kodax-ai/agent').GuardrailPermissionIntent;
  /** Trusted host operations that are intentionally absent from model-facing clients. */
  actorHost?: KodaXActorHost;
  /** FEATURE_308: root-session note-store channel behind the `memory` tool; the host binds the current user message. */
  memoryNotes?: (input: import('@kodax-ai/agent').MemoryOpInput) => Promise<import('@kodax-ai/agent').MemoryOpResult>;
  /** Exact persisted history loader for the current root or isolated worker Session. */
  loadSessionHistory?: () => Promise<KodaXSessionLineage | null>;
  /** Git root directory - Git 鏍圭洰褰?*/
  gitRoot?: string;
  /** Host-owned origin of project Markdown rules across isolated worktrees. */
  projectRulesRoot?: string;
  /**
   * FEATURE_247 (R7) — runtime-resolved session id for the run that owns this
   * tool call. Lets host-registered tools (Space artifact/source/KB) attribute a
   * call to the right session when multiple Partner/Coder sessions run
   * concurrently, without AsyncLocalStorage. Absent on paths that do not resolve
   * a session id (e.g. isolated tool tests).
   */
  sessionId?: string;
  /**
   * FEATURE_247 (R7) — id of the LLM `tool_use` block this execution backs
   * (same value surfaced as `KodaXToolEventMeta.toolId`). Lets a host correlate a
   * tool handler invocation to its event stream and de-duplicate retries.
   */
  toolCallId?: string;
  /**
   * FEATURE_247 (R7) — task surface/profile label forwarded from
   * `options.context.taskSurface`, so a tool handler can tell a Partner call from
   * a Coder call. Absent ⇒ not set by the caller.
   */
  taskSurface?: KodaXTaskSurface;
  /**
   * FEATURE_247 (R7) — SDK-consumer agent profile owning this tool call, echoed
   * from `options.context.agentProfile`. Absent ⇒ default Coding Agent.
   */
  agentProfile?: KodaXAgentProfile;
  /** Scoped specialist-agent resolver inherited from KodaXOptions.context. */
  agentScope?: KodaXAgentScope;
  /** FEATURE_258: external dispatch capability; absent keeps the tool surface unchanged. */
  agentExecutorPlane?: AgentExecutorPlaneBinding;
  /** FEATURE_221: SDK-consumer self-manual injection, forwarded from KodaXOptions. */
  selfManual?: KodaXSelfManualConfig;
  /** FEATURE_222 skill security — host policy for skill `!`cmd`` dynamic-context,
   *  forwarded from `KodaXOptions.skillDynamicContext`. Consumed by the `skill` tool. */
  skillDynamicContext?: KodaXSkillDynamicContextPolicy;
  /** Allowlist of MCP server names visible/callable in this Run. Absent = unrestricted; `[]` = none. */
  allowedMcpServers?: readonly string[];
  /** Allowlist of Skill names visible/invocable in this Run. Absent = unrestricted; `[]` = none. */
  allowedSkills?: readonly string[];
  /** Whether the resolved model-visible Skill catalog has at least one entry (`false` hides builtin `skill`). */
  hasModelVisibleSkills?: boolean;
  /** Skill dynamic execution controls (`dynamicContext`, `hooks`). */
  skillExecution?: KodaXSkillExecutionPolicy;
  /** Runtime-bound Skill registry; avoids process-global cross-session drift. */
  skillRegistry?: ISkillRegistry;
  /** @internal Activates the same run policies used by explicit Skill invocation. */
  activateModelSkill?: KodaXContextOptions['activateModelSkill'];
  /** Present only when the host admitted exact Skill scripts for this run. */
  skillScriptRunner?: KodaXSkillScriptRunner;
  /** Working directory used to resolve relative paths and execute shell commands. */
  executionCwd?: string;
  /** Validated shell execution policy inherited by native child runtimes. */
  shellExecution?: KodaXShellExecutionContract;
  /** Run-scoped command-target environment policy supplied by the SDK host. */
  sandbox?: KodaXSandboxOptions;
  /** Runtime-owned OS sandbox broker for selected concrete shell calls. */
  shellSandbox?: KodaXShellSandbox;
  /** Run-owned route sampled once when each shell call starts. */
  resolveShellPermissionMode?: () => KodaXShellPermissionMode | undefined;
  /** Runtime-owned decision at the exact unsandboxed shell boundary. */
  authorizeShellHostExecution?: KodaXShellHostExecutionAuthorizer;
  /** Runtime-owned trusted host transaction authority for direct text tools. */
  trustedTextMutationHost?: KodaXTrustedTextMutationHost;
  /** Runtime-owned linked-worktree roots shared by shell and direct text tools. */
  workspaceSandboxRoots?: KodaXWorkspaceSandboxRootRegistry;
  /** Structured containment metadata; never model-visible or persisted as conversation text. */
  reportToolSandboxObservation?: (observation: KodaXShellSandboxObservation) => void;
  /** Structured Shell outcome for explicit host invocations; output text is not authority. */
  reportShellExecutionOutcome?: (outcome: { success: boolean }) => void;
  registerShellCleanup?: KodaXEvents['registerShellCleanup'];
  /** Fail-closed host policy applied to every concrete file a read tool opens. */
  assertReadablePath?: (candidate: string) => void;
  /** Internal read policy for scans without custom restrictions or hooks. */
  credentialOnlySearch?: () => boolean;
  /**
   * Fail-closed read-path guard (sync fast-path or async) composing
   * `assertReadablePath` with active extension `path:read` hooks for both
   * directory traversal (`kind: 'directory'`) and candidate admission/read
   * (`kind: 'file'`). Throws or rejects on denial.
   */
  assertReadablePathEntry?: (
    candidate: string,
    kind: 'file' | 'directory',
  ) => void | Promise<void>;
  /** Host tool visibility ceiling inherited by child agents. */
  toolVisibilityPolicy?: KodaXToolVisibilityPolicy;
  /** A Run without Host memory passes that on to its child agents. */
  hostMemory?: 'off';
  /** The Run's memory identity; a child agent keeps one its host named for a tenant. */
  memoryIdentity?: MemoryContextIdentity;
  /** Static caller exclusions applied before constructing a model-visible tool schema. */
  excludeTools?: readonly string[];
  /** Maximum physical input capacity of the active model request. */
  maximumInputTokens?: number;
  /** Remaining capacity for the complete tool-result batch in this request. */
  toolResultCapacityTokens?: number;
  /** @internal Derived from the active tool set; false forbids lossy delivery to unreadable artifacts. */
  canReadPagedContent?: boolean;
  /** @internal False retains complete results when Skill policy may deny their recovery read. */
  isPagedContentRecoveryAllowed?: () => boolean;
  /** @internal Shared with the owning Run's permission and request-projection paths. */
  toolResultRecovery?: ToolResultRecovery;
  /** Runner path resolver for the transcript that the current batch extends. */
  resolveToolResultCapacityTokens?: (messages: readonly KodaXMessage[]) => number;
  /** Trusted side-channel for a tool-owned recovery artifact. */
  recordToolResultArtifact?: (toolCallId: string, outputPath: string) => void;
  /** What a file tool changed once it wrote, for clients that show the change in the transcript. */
  recordToolFileChange?: (toolCallId: string, change: import('./tools/file-change.js').ProposedFileChange) => void;
  /** Trusted renderer separation of data from mandatory notes. Consumers must match the final content exactly. */
  recordToolResultProjection?: (toolCallId: string, projection: ToolResultProjection) => void;
  /** Optional Script durability fence, after permission hooks; execution uses this same input snapshot. */
  beforeToolInvoke?: (call: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> }) => Promise<void>;
  /** @internal Invocation-owned successful writes; reset by each execution path. */
  writtenFiles?: Map<string, KodaXWrittenFile>;
  /** Session-scoped directory for helper scripts and scratch outputs. */
  sessionScratchDir?: string;
  /**
   * Active skill invocation for the current managed run. Child dispatch uses
   * this to preserve the skill's support-file roots in sub-agent briefings.
   */
  skillInvocation?: KodaXSkillInvocationContext;
  /**
   * FEATURE_217 (v0.7.49): parent dir for `isolation:'worktree'` workflow child
   * worktrees. Workflow runs point this at `<runDir>/worktrees` so worktrees are
   * reclaimable (Layer 2/3 sweep) and never pollute the user's project tree.
   * Absent on non-workflow paths → worktrees fall back to the git root's parent.
   */
  workflowWorktreeBaseDir?: string;
  /** Shared extension capability runtime used by retrieval-family tools. */
  extensionRuntime?: CapabilityRuntimeContract;
  /** Ask user a question interactively (select mode) - Issue 069. Select
   *  answers may be strings, arrays, or structured custom-input answers. */
  askUser?: (options: AskUserQuestionOptions) => Promise<AskUserAnswer | AskUserUnanswered>;
  /** Ask user multiple independent questions sequentially - 澶氶棶棰橀『搴忔彁闂?*/
  askUserMulti?: (options: AskUserMultiOptions) => Promise<Record<string, AskUserAnswer> | AskUserUnanswered | undefined>;
  /** Ask user for free-text input - 自由文本输入 (Issue 112) */
  askUserInput?: (options: { question: string; default?: string }) => Promise<string | AskUserUnanswered | undefined>;
  /**
   * FEATURE_074: Exit plan mode with user approval. Called by the `exit_plan_mode` tool.
   * See KodaXEvents.exitPlanMode for the tri-state return contract.
   */
  exitPlanMode?: (plan: string) => Promise<boolean | 'not-in-plan-mode'>;
  /** Abort signal for cancelling in-flight tool operations (Issue 113) */
  abortSignal?: AbortSignal;
  /**
   * FEATURE_121 v0.7.40 — last-resort LLM blob summarizer.
   *
   * Injected by `runner-driven.ts` at task-engine init using the
   * Worker's own provider/model (same panel, same key). The dispatch
   * tool calls this only when `applyToolResultGuardrail` returned
   * `spillFailed: true` AND the raw content exceeds
   * `LARGE_CONTENT_THRESHOLD_BYTES` (100 KB) — i.e., spill is broken
   * AND inlining the full payload would risk blowing context. The
   * callback compresses to roughly 2-10 KB while preserving structural
   * tokens (paths / line-numbers / error codes). On failure the caller
   * falls back to the existing inline-full-content path; callees are
   * expected to throw `BlobSummarizerError` on empty / aborted /
   * upstream-error.
   *
   * See `packages/coding/src/tools/blob-summarizer.ts`.
   */
  summarizeBlob?: (
    content: string,
    options?: { readonly maxChars?: number; readonly abortSignal?: AbortSignal },
  ) => Promise<string>;
  managedProtocolRole?: Exclude<KodaXTaskRole, 'direct'>;
  emitManagedProtocol?: (payload: Partial<KodaXManagedProtocolPayload>) => void;
  /** FEATURE_067 v2: Parent agent's provider/model for child agent inheritance. */
  parentAgentConfig?: {
    readonly provider: string;
    readonly model?: string;
    readonly reasoningMode?: KodaXReasoningMode;
    readonly thinking?: boolean;
    readonly effort?: KodaXWireReasoningEffort;
    readonly repoIntelligenceMode?: KodaXRepoIntelligenceMode;
    readonly repoIntelligenceTrace?: boolean;
    readonly compaction?: Readonly<KodaXCompactionOverride>;
    readonly contextDiagnostics?: boolean;
    readonly disablePromptCache?: boolean;
    readonly shellExecution?: KodaXShellExecutionContract;
    readonly sandbox?: KodaXSandboxOptions;
    readonly permissionIntent?: import('@kodax-ai/agent').GuardrailPermissionIntent;
    /** Rendered `context.prompt` rule entries; write children append them after project rules. */
    readonly applicationRules?: string;
  };
  /** Parent SDK/REPL callback surface used to preserve nested Agent telemetry. */
  parentEvents?: KodaXEvents;
  /**
   * FEATURE_123 v0.7.44 — agentId of the agent whose tool call this
   * context backs. `undefined` for the top-level Worker (main runtime
   * loop); set to the child's `bundle.id` for sub-agent runtimes.
   *
   * Wired by `child-executor.executeReadChild` / `executeWriteChild`
   * via `options.context.currentAgentId`.
   */
  currentAgentId?: string;
  /** Active Actor turn id for child Actor runs; omitted on root Runs. */
  actorTurnId?: string;
  /**
   * FEATURE_123 v0.7.44 — agentId of the agent that dispatched the one
   * owning this context. `undefined` for the Worker (top of the tree)
   * and for first-tier children (parent == Worker; routing uses the
   * `'worker'` sentinel rather than an agentId). Set for grand-child
   * runtimes whose parent is itself a child.
   *
   */
  parentAgentId?: string;
  /**
   * FEATURE_123 v0.7.44 — per-turn `send_message` flood throttle counter.
   *
   * Legacy-compatible per-turn collaboration throttle counter. Actor controls
   * enforce their own topology and permission limits.
   */
  sendMessageTurnCounter?: { count: number };
  /**
   * @deprecated FEATURE_067: Removed — use reportToolProgress instead.
   * Previously fired onManagedTaskStatus with activeWorkerId='child',
   * triggering a foreground worker transition that cleared all live tool calls.
   */
  onChildProgress?: (note: string) => void;
  /** FEATURE_067 v2: Callback for long-running tools to report execution progress to the REPL transcript.
   *  The string will be displayed as the tool's "Running:" line in the transcript. */
  reportToolProgress?: (message: string, detail?: { progress?: number; total?: number }) => void;
  /** Mutation tracker for scope-aware protocol responses. Populated by createWorkerEvents. */
  mutationTracker?: ManagedMutationTracker;
  /** Per-run research evidence tracker feeding L1 Fact-First evidence-gap reflection (FEATURE_335 T05). */
  researchEvidenceTracker?: ResearchEvidenceTracker;
  /**
   * FEATURE_074: Predicate provided by the parent REPL that evaluates plan-mode
   * block reasons for child tool calls. Read lazily at each call — closes over
   * live parent state so mid-run mode toggles propagate into in-flight children.
   */
  planModeBlockCheck?: (tool: string, input: Record<string, unknown>) => string | null;

  /**
   * Parent-Runner guardrails surfaced into the tool-execution context so nested
   * Agent turns share the same mutable safety state. Sharing the SAME
   * guardrail instance means the Auto[LLM] review denial tracker and circuit
   * breaker state are observed across the parent/child boundary —
   * rate-limit by hitting the threshold from a fresh tracker).
   *
   * Single-process / single-thread execution makes the shared mutable state
   * safe under JS run-to-completion semantics — concurrent child tool calls
   * produce interleaved review-state updates with no tearing.
   */
  guardrails?: readonly import('@kodax-ai/agent').Guardrail[];
  /**
   * FEATURE_097 (v0.7.34): Scout-seeded todo plan store. Populated by
   * runner-driven setup whenever Scout's `executionObligations` reaches
   * the display threshold (≥2 entries); the `todo_update` tool reads
   * `has(id)` / `allIds()` for unknown-id error reasons and calls
   * `updateStatus(...)` for state transitions. The store emits its own
   * `onTodoUpdate` events via the `onChange` callback wired at creation
   * — tools do not have to forward events themselves.
   */
  todoStore?: import('./task-engine/todo-store.js').TodoStore;

  /**
   * FEATURE_125 v0.7.41 — Team Mode Layer 4 race-condition safety net.
   *
   * Cross-process content-hash cache. The Read tool records a sha256
   * of the file content at read time; Edit / MultiEdit / Write tools
   * check the recorded hash against the current on-disk hash before
   * mutating. A mismatch (peer or user-manual edit landed in the gap)
   * causes the tool to reject with a `{ok:false, reason:"...re-read first"}`
   * envelope rather than overwrite blindly.
   *
   * Created once per managed-task in `runner-driven.ts`, passed
   * through to every tool execution. When undefined (e.g., a tool is
   * called outside a managed task or `KODAX_DISABLE_MULTI_INSTANCE=1`
   * was set), the safety net is bypassed — tools fall back to the
   * single-process semantics.
   *
   * See `packages/coding/src/multi-instance/content-hash-cache.ts`.
   */
  contentHashCache?: import('./multi-instance/content-hash-cache.js').ContentHashCache;

  /**
   * FEATURE_132 (v0.7.47) — native LSP service. The write-family tools call
   * `getDiagnosticsBlock(filePath, …)` after a successful write to reflux any
   * type errors into the tool result. Forwarded by `buildToolExecutionContext`
   * from `options.context.lspService` or the process-wide default.
   */
  lspService?: import('./lsp/service.js').LspService;

  /** Resolved by context assembly when default LSP is disabled and no service
   * is bound. Omitted on raw SDK contexts; absence alone never disables tools.
   * A subsequently bound service takes precedence over this snapshot.
   */
  lspNavigationDisabled?: boolean;

  /** The repository index behind `find_symbol` and `file_outline`; without it they are not offered. */
  repoIntel?: import('./repo-intelligence/engine/supervisor.js').RepoIntelQuery;

  /** The Session's background shell commands; without it `background_shells` is not offered and they end with the Run. */
  backgroundShells?: import('./tools/background-shells.js').SessionBackgroundShells;

  /** When explicitly `false`, disables background/monitor shell commands and folds `bash` into `script_exec`. */
  allowBackgroundShell?: boolean;
  /** When explicitly `false`, `web_fetch` refuses direct private/loopback targets from hop 0. */
  allowPrivateNetwork?: boolean;
  /** Maximum foreground `bash` timeout in seconds (integer `1..3600`). Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). */
  maxBashTimeoutSeconds?: number;
  /** True when the Session is temporary (one-off/stateless); omits random per-session scratch headers from messages[0]. */
  temporary?: boolean;
  /** Optional stable logical key hashed by the Host to derive provider promptCacheKey / metadata.user_id across temporary sessions. */
  cacheAffinityKey?: string;

  /**
   * When true, `read` is exposed only as a Script leaf (`tools["read"]` inside `script_exec`),
   * so spilled tool-result recovery hints guide the model there rather than to hidden native `read`.
   */
  pagedContentUsesScriptRead?: boolean;

  /** The Session's schedules; without them `schedule` and `schedules` are not offered. */
  schedules?: import('./tools/schedules.js').KodaXSessionSchedules;

  /** Messages to the other Sessions of the Host; without them `list_sessions` and `send_session_message` are not offered. */
  sessionMessages?: import('./tools/sessions.js').KodaXSessionMessages;

  /**
   * FEATURE_177 v0.7.42 — per-task read-file-state cache (anti-loop).
   *
   * Tracks `(filePath, offset, limit)` tuples the LLM has already read
   * in this task. On a re-read with unchanged mtime, the Read tool
   * returns a short stub instead of the full content — breaking
   * `narrate-then-re-read` loops on models with structural decoder
   * floors (kimi-code 2026-05). Edit / Write / MultiEdit call `forget`
   * after a successful mutation; the compaction post-hook calls
   * `clear`. Disabled by `KODAX_READ_DEDUP_KILLSWITCH=1`.
   *
   * See `packages/coding/src/multi-instance/read-file-state-cache.ts`.
   */
  readFileStateCache?: import('./multi-instance/read-file-state-cache.js').ReadFileStateCache;

  /**
   * FEATURE_125 v0.7.41 — Team Mode Layer 3 input.
   *
   * Snapshot of sibling KodaX instances captured at the start of the
   * current LLM round by the runner-driven adapter. Mutation tools
   * (Edit / MultiEdit / Write) read this when present to detect
   * `activeFiles` overlap and prepend a soft warning to their tool
   * result. The snapshot is per-round (no automatic refresh during a
   * single tool execution) — slight staleness is acceptable; the
   * warning is informational, not a hard gate.
   *
   * When undefined (Team Mode disabled, solo session, or tool invoked
   * outside a managed task), the warning layer is bypassed silently.
   * The hard-block layer (`contentHashCache`) is independent and
   * still applies.
   *
   * See `packages/coding/src/multi-instance/active-file-warning.ts`.
   */
  siblingSnapshot?: readonly import('@kodax-ai/agent').DiscoveredInstance[];

  /**
   * FEATURE_192 v0.7.44 — `/goal` Persistent Goal runtime hook.
   *
   * Wired by the REPL adapter for every session with a lineage. When
   * undefined (sync-dispatch / isolated test harness), the 3 goal
   * tools (`get_goal` / `create_goal` / `update_goal`) fall back to a
   * uniform-error context (`makeDisabledGoalToolsContext`) so the
   * model gets a clear signal rather than a silent failure.
   *
   * See `packages/coding/src/goal/tools-context.ts`.
   */
  goalContext?: import('./goal/tools-context.js').GoalToolsContext;
  /**
   * FEATURE_246 Part A2 (ADR-046): narrow capability the `run_workflow` tool
   * uses to start a managed workflow run. Wired by tool-execution-context (via
   * a lazy import of the coding WorkflowHost) only when the session enables it;
   * absent on direct (non-AMA) runs, without explicit Workflow intent, or when
   * no runs dir is configured, so the tool fails closed.
   */
  workflowHost?: WorkflowToolHost;

}

/** Result of a model-launched workflow run (FEATURE_246 Part A2). */
export interface WorkflowToolHostResult {
  readonly kind: 'declined' | 'started';
  /** declined: why the host/generator declined to run. */
  readonly reason?: string;
  /** started: the minted run id. */
  readonly runId?: string;
  /** started: terminal status once the run settled. */
  readonly status?: string;
  /** started: the run's displayable result text, when completed. */
  readonly resultText?: string;
  /** started: terminal error message, when failed. */
  readonly error?: string;
  /** started: names of child agents that completed but FAILED their sidecar
   *  verification in warn-only mode (`agent_unverified`). The overall run still
   *  settles as `completed`, so without surfacing these the Worker would act on
   *  the result unaware that some verification failed. Empty/omitted = all
   *  completed children verified (or none were verified). */
  readonly verificationWarnings?: readonly string[];
  /** Diagnostic workflow-quality warnings found before the run started.
   *  These are non-blocking and are not rendered into model-visible
   *  `run_workflow` text by default; uncertain quality heuristics must not
   *  pressure the Worker into rewriting otherwise-valid workflows. */
  readonly workflowQualityWarnings?: readonly string[];
}

/**
 * Narrow ctx capability for launching workflows from a tool. Intentionally free
 * of any workflow-layer type import (keeps `types.ts` dependency-light); the
 * concrete implementation lives behind a lazy import in tool-execution-context.
 */
export interface WorkflowToolHostInlineInput {
  readonly manifest: unknown;
  readonly source: string;
  readonly args?: unknown;
  readonly resumeFromRunId?: string;
  /** Per-run abort signal, combined with the session signal. */
  readonly signal?: AbortSignal;
}

/** ADR-049: a started-but-not-awaited workflow handle. `done` resolves with the
 * terminal result when the run settles. The Workflow owner Actor exposes that
 * result without blocking the launching turn. */
export type WorkflowToolHostStartResult =
  | { readonly kind: 'declined'; readonly reason?: string }
  | {
      readonly kind: 'started';
      readonly runId: string;
      readonly done: Promise<WorkflowToolHostResult>;
      /** Non-blocking diagnostic preflight warnings available immediately at start. */
      readonly workflowQualityWarnings?: readonly string[];
    };

export interface WorkflowToolHost {
  /** Start an inline-authored workflow ({manifest, source}) and await its result.
   *  `resumeFromRunId` (FEATURE_246 Part D) seeds the result cache from a prior
   *  run so unchanged effects replay and only changed ones re-run live. */
  runInline(input: WorkflowToolHostInlineInput): Promise<WorkflowToolHostResult>;
  /** ADR-049: start the workflow and return immediately with a `done` promise,
   *  without blocking the calling turn. The async/idle-yield run_workflow path uses
   *  this; `runInline` is just `startInline` + `await done`. */
  startInline(input: WorkflowToolHostInlineInput): Promise<WorkflowToolHostStartResult>;
}

// FEATURE_200 Phase F: repo-intelligence domain extracted to ./types/repo-intelligence.ts.
import type {
  KodaXRepoIntelligenceMode,
  KodaXRepoIntelligenceTraceEvent,
  KodaXRepoIntelligenceCapability,
  KodaXRepoIntelligenceTrace,
} from './types/repo-intelligence.js';
export * from './types/repo-intelligence.js';
