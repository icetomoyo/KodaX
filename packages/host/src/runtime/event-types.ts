import type { RuntimeEventFilterFields, RuntimeEventPayloadDefaults } from './internal-types.js';
import type { KodaXCompactMemorySeed, WorkflowProcessEvent } from '@kodax-ai/agent';
import type {
  KodaXActivityEventMeta,
  KodaXCompactionEndResult,
  KodaXContextCompactionFinishedEvent,
  KodaXContextIdentity,
  KodaXEvents,
  KodaXLiveEventMeta,
  KodaXManagedTaskStatusEvent,
  KodaXOutputSegmentStarted,
  KodaXPromptCacheDiagnosticEvent,
  KodaXToolEventMeta,
  KodaXToolSandboxObservationUpdate,
  KodaXTurnCompletedEvent,
  KodaXTurnFailedEvent,
  KodaXTurnStartedEvent,
  RuntimeCompactionSkippedEvent,
  RuntimeContextBudgetSnapshot,
  RuntimeToolExposurePlan,
} from '@kodax-ai/coding';
import type { RuntimeInput, RuntimeInterruptInputStatus, RuntimeRunStatus } from './run-types.js';
import type { RuntimePermissionDecision, RuntimePermissionGrant, RuntimePermissionRequest, RuntimeUserInputKind, RuntimeUserInputRequest } from './interaction-types.js';
import type { RuntimeSession, RuntimeSessionLoadedEventPayload, RuntimeSessionSettings, RuntimeSessionSettingsPatch } from './session-types.js';

export type RuntimeEventType =
  | "session.created"
  | "session.loaded"
  | "session.settings.updated"
  | "session.notice.appended"
  | "session.rewound"
  | "session.active_entry.updated"
  | "session.compacted"
  | "run.queued"
  | "run.started"
  | "run.updated"
  | "run.progress"
  | "run.input.queued"
  | "run.input.delivered"
  | "turn.started"
  | "turn.completed"
  | "turn.failed"
  | "output.segment.started"
  | "assistant.delta"
  | "thinking.delta"
  | "thinking.finished"
  | "tool.started"
  | "tool.progress"
  | "tool.sandbox"
  | "tool.finished"
  | "user_input.requested"
  | "user_input.resolved"
  | "permission.requested"
  | "permission.resolved"
  | "permission.grant.changed"
  | "workflow.started"
  | "workflow.updated"
  | "workflow.finished"
  | "context.compaction.started"
  | "context.compaction.stats"
  | "context.compaction.finished"
  | "context.compaction.messages"
  | "context.compaction.ended"
  | "context.compaction.skipped"
  | "context.budget.snapshot"
  | "tool.exposure.planned"
  | "child_activity.finished"
  | "provider.retry"
  | "provider.recovery"
  | "provider.cache.diagnostics"
  | "repo_intelligence.trace"
  | "todo.updated"
  | "todo.warning"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.interrupted"
  | "artifact.created"
  | "config.effective"
  | "runtime.warning";

export interface RuntimeTextDeltaEventPayload {
  readonly text: string;
  /** Absent only in events emitted before liveOutputSegments:1. */
  readonly providerRequestId?: string;
  readonly meta?: KodaXActivityEventMeta;
}

export interface RuntimeOutputSegmentStartedEventPayload
  extends KodaXOutputSegmentStarted {
  readonly meta?: KodaXActivityEventMeta;
}

export interface RuntimeThinkingFinishedEventPayload {
  readonly thinking: string;
  readonly meta?: KodaXActivityEventMeta;
}

export interface RuntimeToolStartedEventPayload {
  readonly tool: {
    readonly name: string;
    readonly id: string;
    readonly input?: Readonly<Record<string, unknown>>;
  };
  readonly meta?: KodaXToolEventMeta;
}

export type RuntimeToolProgressEventPayload =
  | {
      readonly update: Parameters<NonNullable<KodaXEvents['onToolProgress']>>[0];
      readonly meta?: KodaXToolEventMeta;
    }
  | {
      readonly toolName: string;
      readonly partialJson: string;
      readonly meta?: KodaXToolEventMeta;
    };

export interface RuntimeToolSandboxEventPayload {
  readonly update: KodaXToolSandboxObservationUpdate;
  readonly meta?: KodaXToolEventMeta;
}

export interface RuntimeToolFinishedEventPayload {
  readonly result: {
    readonly id: string;
    readonly name: string;
    readonly content: string;
  };
  readonly meta?: KodaXToolEventMeta;
}

export type RuntimeRunProgressEventPayload =
  | {
      readonly kind: "managed_task_status";
      readonly status: KodaXManagedTaskStatusEvent;
    }
  | {
      readonly kind: "stream_end" | "complete";
      readonly meta?: KodaXActivityEventMeta;
    }
  | {
      readonly kind: "iteration_start";
      readonly iter: number;
      readonly maxIter: number;
      readonly meta?: KodaXActivityEventMeta;
    }
  | {
      readonly kind: "iteration_end";
      readonly info: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "mid_turn_user_messages";
      readonly contents: readonly string[];
      readonly meta?: KodaXActivityEventMeta;
    };

export interface RuntimeTodoUpdatedEventPayload {
  readonly items: readonly unknown[];
  readonly meta?: KodaXActivityEventMeta;
}

export interface RuntimeRunInputQueuedEventPayload {
  readonly input: RuntimeInterruptInputStatus;
}

export interface RuntimeDeliveredInterruptInput {
  readonly inputId: string;
  readonly afterRunId: string;
  readonly input: RuntimeInput | readonly RuntimeInput[];
  readonly queuedAt: string;
  readonly deliveredAt: string;
  /**
   * Canonical user-entry reference created by durable input persistence.
   * Optional only because legacy persisted events may not contain it.
   */
  readonly entryId?: string;
  readonly origin?: RuntimeRunStatus["origin"];
}

export interface RuntimeRunInputDeliveredEventPayload {
  readonly inputs: readonly RuntimeDeliveredInterruptInput[];
}

export interface RuntimeInteractionResolvedEventPayload {
  readonly requestId: string;
  readonly status?: string;
  readonly decision?: RuntimePermissionDecision;
  readonly kind?: RuntimeUserInputKind;
}

export interface RuntimePermissionGrantChangedEventPayload {
  readonly action: "created" | "revoked" | "expired";
  readonly grant: RuntimePermissionGrant;
  readonly revision: number;
}

export interface RuntimeWarningEventPayload {
  readonly message: string;
  readonly source?: string;
  readonly severity?: string;
  readonly sourceEventId?: string;
}

export interface RuntimeContextCompactionStartedEventPayload {
  readonly meta?: KodaXActivityEventMeta;
}

export type RuntimeContextCompactionStatsEventPayload = {
  readonly tokensBefore: number;
  readonly tokensAfter: number;
} & Partial<KodaXLiveEventMeta>;

/** Legacy events and non-managed compaction paths may omit the structured outcome. */
export type RuntimeContextCompactionEndedEventPayload =
  | ({ readonly meta?: KodaXActivityEventMeta } & KodaXCompactionEndResult)
  | {
      readonly meta?: KodaXActivityEventMeta;
      readonly outcome?: undefined;
    };

export type RuntimeContextCompactionSkippedEventPayload =
  RuntimeCompactionSkippedEvent & Partial<KodaXLiveEventMeta>;

export type RuntimeContextCompactionFinishedEventPayload =
  KodaXContextCompactionFinishedEvent &
    KodaXContextIdentity & {
      readonly beforeRevision: number;
      readonly afterRevision: number;
      readonly reason?: string;
    };

export interface RuntimeContextCompactionMessagesEventPayload {
  readonly messageCount: number;
  readonly update?: {
    readonly hasAnchor: boolean;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
    readonly entriesRemoved?: number;
    readonly reason?: string;
    readonly artifactLedgerEntryCount: number;
    readonly postCompactAttachmentCount: number;
    readonly exactSnapshotAvailable: boolean;
    readonly memorySeed?: KodaXCompactMemorySeed;
  };
  readonly meta?: KodaXActivityEventMeta;
}

export interface RuntimeSessionSettingsUpdatedEventPayload {
  readonly sessionId: string;
  readonly revision: number;
  readonly settings: RuntimeSessionSettings;
  readonly patch: RuntimeSessionSettingsPatch;
}

export type RuntimeUserInputRequestedEventPayload =
  | RuntimeUserInputRequest
  | {
      readonly requestId: string;
      readonly kind: RuntimeUserInputKind;
      readonly options: unknown;
    };

export type RuntimeEventPayloadMap = Omit<
  RuntimeEventPayloadDefaults,
  | "session.created"
  | "session.loaded"
  | "run.queued"
  | "run.started"
  | "run.updated"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.interrupted"
  | "output.segment.started"
  | "assistant.delta"
  | "thinking.delta"
  | "thinking.finished"
  | "tool.started"
  | "tool.progress"
  | "tool.sandbox"
  | "tool.finished"
  | "run.progress"
  | "run.input.queued"
  | "run.input.delivered"
  | "todo.updated"
  | "user_input.requested"
  | "user_input.resolved"
  | "permission.requested"
  | "permission.resolved"
  | "permission.grant.changed"
  | "session.settings.updated"
  | "turn.started"
  | "turn.completed"
  | "turn.failed"
  | "workflow.started"
  | "workflow.updated"
  | "workflow.finished"
  | "context.budget.snapshot"
  | "provider.cache.diagnostics"
  | "tool.exposure.planned"
  | "context.compaction.started"
  | "context.compaction.stats"
  | "context.compaction.ended"
  | "context.compaction.skipped"
  | "context.compaction.messages"
  | "context.compaction.finished"
  | "runtime.warning"
> & {
  readonly "session.created": RuntimeSession;
  readonly "session.loaded": RuntimeSessionLoadedEventPayload;
  readonly "run.queued": RuntimeRunStatus;
  readonly "run.started": RuntimeRunStatus;
  readonly "run.updated": RuntimeRunStatus;
  readonly "run.completed": RuntimeRunStatus;
  readonly "run.failed": RuntimeRunStatus;
  readonly "run.cancelled": RuntimeRunStatus;
  readonly "run.interrupted": RuntimeRunStatus;
  readonly "output.segment.started": RuntimeOutputSegmentStartedEventPayload;
  readonly "assistant.delta": RuntimeTextDeltaEventPayload;
  readonly "thinking.delta": RuntimeTextDeltaEventPayload;
  readonly "thinking.finished": RuntimeThinkingFinishedEventPayload;
  readonly "tool.started": RuntimeToolStartedEventPayload;
  readonly "tool.progress": RuntimeToolProgressEventPayload;
  readonly "tool.sandbox": RuntimeToolSandboxEventPayload;
  readonly "tool.finished": RuntimeToolFinishedEventPayload;
  readonly "run.progress": RuntimeRunProgressEventPayload;
  readonly "run.input.queued": RuntimeRunInputQueuedEventPayload;
  readonly "run.input.delivered": RuntimeRunInputDeliveredEventPayload;
  readonly "todo.updated": RuntimeTodoUpdatedEventPayload;
  readonly "user_input.requested": RuntimeUserInputRequestedEventPayload;
  readonly "user_input.resolved": RuntimeInteractionResolvedEventPayload;
  readonly "permission.requested": RuntimePermissionRequest;
  readonly "permission.resolved": RuntimeInteractionResolvedEventPayload;
  readonly "permission.grant.changed": RuntimePermissionGrantChangedEventPayload;
  readonly "session.settings.updated": RuntimeSessionSettingsUpdatedEventPayload;
  readonly "turn.started": KodaXTurnStartedEvent;
  readonly "turn.completed": KodaXTurnCompletedEvent;
  readonly "turn.failed": KodaXTurnFailedEvent;
  readonly "workflow.started": WorkflowProcessEvent;
  readonly "workflow.updated": WorkflowProcessEvent;
  readonly "workflow.finished": WorkflowProcessEvent;
  readonly "context.budget.snapshot": RuntimeContextBudgetSnapshot;
  readonly "provider.cache.diagnostics": KodaXPromptCacheDiagnosticEvent;
  readonly "tool.exposure.planned": RuntimeToolExposurePlan;
  readonly "context.compaction.started": RuntimeContextCompactionStartedEventPayload;
  readonly "context.compaction.stats": RuntimeContextCompactionStatsEventPayload;
  readonly "context.compaction.ended": RuntimeContextCompactionEndedEventPayload;
  readonly "context.compaction.skipped": RuntimeContextCompactionSkippedEventPayload;
  readonly "context.compaction.messages": RuntimeContextCompactionMessagesEventPayload;
  readonly "context.compaction.finished": RuntimeContextCompactionFinishedEventPayload;
  readonly "runtime.warning": RuntimeWarningEventPayload;
};

export interface RuntimeEventEnvelope<TPayload = unknown> {
  readonly id: string;
  /** Live in-process ordering hint within one Session; not comparable across restarts or Sessions. */
  readonly seq: number;
  readonly time: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly type: RuntimeEventType;
  readonly payload: TPayload;
}

export type RuntimeTypedEvent<
  TType extends RuntimeEventType = RuntimeEventType,
> = {
  readonly [K in TType]: RuntimeEventEnvelope<RuntimeEventPayloadMap[K]> & {
    readonly type: K;
  };
}[TType];

/** Raw event envelope; use parseRuntimeEvent for payload narrowing. */
export type RuntimeEvent = RuntimeEventEnvelope;

export type RuntimeEventParseResult =
  | { readonly ok: true; readonly event: RuntimeTypedEvent }
  | { readonly ok: false; readonly error: string };

export type RuntimeEventFilter = RuntimeEventFilterFields & {
  readonly sessionId: string;
  readonly runId?: string;
};

export type RuntimeEventListener = (event: RuntimeEvent) => void;

export type RuntimeTypedEventListener = (event: RuntimeTypedEvent) => void;

export interface RuntimeSubscription {
  /** Resolves when a remote subscription handshake is complete; absent for synchronous local subscriptions. */
  readonly ready?: Promise<void>;
  close(): void;
}

export type RuntimeHostDocumentChange =
  | { readonly channel: 'sessions'; readonly sessionId?: string; readonly lastRunOnly?: true }
  | { readonly channel: 'runs' }
  | { readonly channel: 'interactions' };

export interface RuntimeEventService {
  subscribe(
    filter: RuntimeEventFilter,
    listener: RuntimeEventListener,
  ): RuntimeSubscription;
  /**
   * Calls the listener when the Session list may have changed: a Session was
   * created, archived, restored, deleted or promoted, entered or left recovery,
   * a Run started, changed phase or ended, or an interaction opened or settled.
   * An optional change hint names which channel (and optional Session) changed.
   * Absent on a runtime that reaches its Host as a client.
   */
  onSessionListChanged?(listener: (change?: RuntimeHostDocumentChange) => void): RuntimeSubscription;
}
