/** Product data shared by SDK clients and UIs; independent of Host implementation. */
import type {
  AgentDataClassification,
  AgentDetail,
  AgentEvent,
  AgentFollowupResult,
  AgentOutput,
  AgentRegistrationEnabledMutationOptions,
  AgentRegistrationMutationOptions,
  AgentSpawnInput,
  AgentTreeSnapshot,
  AgentTurnRef,
  AskUserAnswer,
  AskUserMultiOptions,
  AskUserQuestionOptions,
  ExternalAgentRegistration,
  ExternalAgentRegistrationSummary,
  KodaXGoalState,
  KodaXInputArtifact,
  KodaXSessionEntry,
  KodaXTaskResultReport,
} from '@kodax-ai/agent';
import type { KodaXResult, KodaXToolMode, KodaXWorkMode } from './types.js';
import type { ProposedFileChange } from './tools/proposed-change.js';
import type { KodaXShellSandboxObservation } from './types.js';
import type { RuntimeContextBudgetSnapshot } from './agent-runtime/context-budget.js';
import type { ProviderRequestObservation } from '@kodax-ai/llm';
import type {
  ClientCompactSessionResult,
  ClientCommandService,
  ClientReviewService,
  ClientReviewInput,
  ClientCommandResult,
} from './client-domains.js';
export type * from './client-domains.js';
export type * from './execution-profile-contract.js';
import type { KodaXAgentProfile, KodaXPromptSpec, KodaXTaskVerificationContract } from './execution-profile-contract.js';

/** Actual execution Host cache facts; inspection never initializes a project. */
export interface ClientRepoIntelligenceStatus {
  readonly configuredMode: 'auto' | 'off' | 'light' | 'full';
  readonly requestedMode: 'off' | 'light' | 'full';
  readonly effectiveEngine: 'off' | 'light' | 'full';
  readonly status: 'disabled' | 'ok' | 'limited' | 'unavailable' | 'warming';
  readonly initialized: boolean;
  readonly warnings: readonly string[];
}
export interface ClientRepoIntelligenceHostStatus extends ClientRepoIntelligenceStatus {
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

export type ClientHostStartupPhase =
  | 'modules' | 'extensions' | 'runtime' | 'recovery' | 'mcp' | 'sessions' | 'a2a' | 'listener';

/** Local launcher facts. `ready` means the Client is usable, not that a UI has rendered. */
export type ClientStartupProgress =
  | { readonly stage: 'checking' | 'starting' | 'upgrading' | 'connecting' | 'ready' }
  | { readonly stage: 'initializing'; readonly phase: ClientHostStartupPhase }
  | { readonly stage: 'waiting'; readonly reason: 'connected_clients' | 'host_starting' | 'host_stopping' };

/** Display facts only; extension handlers and Host execution types stay private. */
export interface ClientLoadedExtension {
  readonly path: string;
  readonly label: string;
  readonly loadSource: string;
}

export interface ClientExtensionSource {
  readonly kind: string;
  readonly id?: string;
  readonly label?: string;
}

export interface ClientExtensionDiagnostics {
  readonly loadedExtensions: readonly ClientLoadedExtension[];
  readonly capabilityProviders: readonly {
    readonly id: string;
    readonly kinds: readonly string[];
    readonly metadata?: Record<string, unknown>;
  }[];
  readonly commands: readonly { readonly name: string; readonly aliases?: readonly string[]; readonly description: string }[];
  readonly tools: readonly { readonly name: string; readonly source: ClientExtensionSource; readonly shadowedSources: readonly ClientExtensionSource[] }[];
  readonly hooks: readonly { readonly hook: string; readonly order: number; readonly source: ClientExtensionSource }[];
  readonly failures: readonly { readonly stage: string; readonly target: string; readonly message: string; readonly source: ClientExtensionSource }[];
  readonly defaults: {
    readonly activeTools?: readonly string[];
    readonly modelSelection: { readonly provider?: string; readonly model?: string };
    readonly thinkingLevel?: string;
  };
}

export type ClientSessionTitleSource = 'first_input' | 'generated' | 'custom';

export interface ClientSession {
  readonly sideChat?: { readonly parentSessionId: string; readonly boundary: string | null };
  /** Opaque metadata CAS revision; independent of conversation and settings revisions. */
  readonly metadataRevision?: string;
  readonly executionCwd?: string;
  /** Active conversation messages, when supplied by a Host read. */
  readonly msgCount?: number;
  readonly id: string;
  readonly archived?: boolean;
  readonly title: string;
  /** How the Session's title was chosen. Absent reads as `first_input`. */
  readonly titleSource?: ClientSessionTitleSource;
  readonly tag?: string;
  readonly gitRoot?: string;
  readonly workspaceRoot?: string;
  readonly branch?: string;
  readonly workspaceKind?: 'detected' | 'managed';
  readonly surface?: string;
  readonly profileId?: string;
  readonly createdAt?: string;
  /** Latest genuine conversation message time; falls back to createdAt for legacy lists. */
  readonly lastMessageAt?: string;
  /** Present on a read of a Session whose creator set one. */
  readonly policy?: ClientSessionPolicy;
  /** Present only while the Session is quarantined and refuses new Runs. */
  readonly recovery?: ClientSessionRecovery;
  /** The newest Run of the Session that has ended, among the Runs the Host still keeps. */
  readonly lastRun?: ClientSessionLastRun;
}

export interface ClientSessionLastRun {
  readonly runId: string;
  /** `unknown`: the Host lost track of the Run and cannot tell how it ended. */
  readonly status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown';
  /** Absent when the Host does not know when the Run ended. */
  readonly endedAt?: string;
  /** Single-line summary of the Run's final assistant reply (<=160 chars), for idle session previews. */
  readonly summary?: string;
}

/**
 * A quarantined Session heals in the background and leaves quarantine by
 * itself. `stalled` means the repair has run past its time limit; it still
 * retries, but a person may need to look at the Session's storage.
 */
export interface ClientSessionRecovery {
  readonly state: 'recovering' | 'stalled';
  /** When the Session entered quarantine. */
  readonly since: string;
  /** Why it entered quarantine. */
  readonly code: 'actor_settlement_not_persisted';
}

export interface ClientSessionSummary extends ClientSession {
  /** Opaque continuation token for list pagination. */
  readonly cursor?: string;
  readonly msgCount: number;
  readonly tag?: string;
  readonly projectKey?: string;
  readonly archived?: boolean;
}

export interface ClientSessionFilter {
  readonly projectRoot?: string;
  readonly scope?: 'user' | 'managed-task-worker' | 'all';
  readonly includeArchived?: boolean;
  readonly includeTemporary?: boolean;
  readonly limit?: number;
  readonly before?: string;
  readonly tag?: string;
  readonly surface?: string;
  readonly cursor?: string;
}

export interface ClientPromoteSessionInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly expectedRevision: string;
  readonly tag: string;
}

export interface ClientSessionPromotionResult {
  readonly requestId: string;
  readonly session: ClientSession;
}

export interface KodaXProductClient {
  readonly lifecycle: ClientLifecycleService;
  readonly statistics: ClientStatisticsService;
  readonly commands: ClientCommandService;
  readonly review: ClientReviewService;
  readonly host: {
    /** Request an idle Host to shut down. Acceptance does not prove cleanup has completed. */
    shutdown(): Promise<{ readonly accepted: true }>;
  };
  readonly sessions: {
    cancel(input: ClientSessionCancelInput): Promise<ClientSessionCancelReceipt>;
    compact(sessionId: string, input?: { readonly customInstructions?: string }): Promise<ClientCompactSessionResult>;
    create(input?: ClientCreateSessionInput): Promise<ClientSession>;
    /** Promote once, preserving identity and canonical data. Retry only with the original request. */
    promote(input: ClientPromoteSessionInput): Promise<ClientSessionPromotionResult>;
    readPromotion(sessionId: string, requestId: string): Promise<ClientSessionPromotionResult | null>;
    list(filter?: ClientSessionFilter): Promise<readonly ClientSessionSummary[]>;
    read(sessionId: string): Promise<ClientSession>;
    delete(sessionId: string): Promise<void>;
    archive(sessionId: string): Promise<void>;
    unarchive(sessionId: string): Promise<void>;
    getSettings(sessionId: string): Promise<ClientSessionSettings>;
    /** Read the Host's existing settings revision for a conditional edit or restoration. */
    getSettingsVersioned(sessionId: string): Promise<ClientSessionSettingsSnapshot>;
    /** Reject with conflict if another settings edit has occurred since expectedRevision. */
    updateSettingsVersioned(sessionId: string, patch: ClientSessionSettingsPatch,
      options: { readonly expectedRevision: number }): Promise<ClientSessionSettingsSnapshot>;
    /** Existing Host Auto reviewer diagnostics; undefined when Auto mode is not selected. */
    getAutoModeStats(sessionId: string): Promise<ClientAutoModeStats | undefined>;
    /** Change this Session only. The next physical request uses the updated selection. */
    updateSettings(sessionId: string, patch: ClientSessionSettingsPatch): Promise<ClientSessionSettings>;
    /** Delivers the current view first, then replacements; no event cursor is needed. */
    observe(sessionId: string, onView: (view: ClientSessionView) => void, options?: ClientObserveOptions): Promise<ClientObservation>;
    /** Read the original content behind a bounded display item. Offsets are UTF-16 characters. */
    readItem(sessionId: string, itemId: string, options?: ClientItemReadOptions): Promise<ClientItemContent | null>;
    /** Newest page of the canonical conversation first; older pages via nextCursor. */
    readHistory(sessionId: string, options?: ClientHistoryReadOptions): Promise<ClientHistoryPage>;
    /** Resolve a complete saved conversational turn on demand; never runs a model. */
    resolveHistoryTurn(sessionId: string, selector: ClientHistoryTurnSelector, options?: ClientReadOptions): Promise<ClientHistoryTurnResolution>;
    /** Full body behind one oversized history entry, chunked like readItem. */
    readHistoryEntry(sessionId: string, itemId: string, options?: ClientItemReadOptions): Promise<ClientItemContent | null>;
    /** Search the whole Session history; entryIndex values are stable within the returned revision. */
    searchHistory(sessionId: string, input: ClientHistorySearchInput): Promise<ClientHistorySearchResult>;
    /** Persistent session goal owned by the Host; every client reads the same state. */
    readGoal(sessionId: string): Promise<ClientSessionGoal | null>;
    /** Create a goal; conflicts while a non-complete goal is active. Budget rules are the domain's. */
    createGoal(sessionId: string, input: ClientGoalCreateInput): Promise<ClientSessionGoal>;
    /** Pause an active goal; conflicts from any other status. */
    pauseGoal(sessionId: string): Promise<ClientSessionGoal>;
    /** Resume a paused goal; conflicts from any other status. */
    resumeGoal(sessionId: string): Promise<ClientSessionGoal>;
    /** Clear the current goal; conflicts when no goal exists. */
    clearGoal(sessionId: string): Promise<void>;
    /** Host-owned notice append; UIs never write lineage or session files directly. */
    appendNotice(sessionId: string, input: { readonly content: string; readonly source?: string }): Promise<void>;
    /** Branch structure owned by the Host; both clients see the same head. Null when the session predates lineage. */
    readLineage(sessionId: string): Promise<ClientLineageSummary | null>;
    /** Label (or unlabel when `label` is omitted) one entry by id or existing label; unknown selectors conflict. */
    labelEntry(sessionId: string, input: ClientLineageLabelInput): Promise<ClientLineageSummary>;
    /** Move the active head to an entry by id or label; stale selectors conflict, never silently no-op. */
    selectBranch(sessionId: string, selector: string, options?: { readonly summarizeCurrentBranch?: boolean }): Promise<ClientSession>;
    /** Move the head back to an entry; idle sessions only, and file effects are never rolled back. */
    rewindSession(sessionId: string, input: ClientSessionRewindInput): Promise<ClientSession>;
    /** Derive a new Session from this idle session's history; the source stays unchanged. */
    openSide(sessionId: string): Promise<ClientSession>;
    forkSession(sessionId: string, input?: ClientSessionForkInput): Promise<ClientSession>;
    /** Derive a new Session from a deterministic recovery seed (no LLM call); continue with a normal input submit. */
    recoverSession(sessionId: string, input?: ClientSessionRecoverInput): Promise<ClientSession>;
  };
  readonly inputs: {
    submit(input: ClientSubmitInput): Promise<ClientInputAcceptance>;
    read(sessionId: string, inputId: string): Promise<ClientInputAcceptance | null>;
    withdraw(sessionId: string, inputId: string): Promise<ClientSubmitInput>;
  };
  readonly runs: {
    /** Resume the same saved generation after Host restart, using fresh Main authority and current Session model settings. */
    recover(input: { readonly sessionId: string; readonly runId: string }): Promise<{ readonly runId: string; readonly sessionId: string }>;
    /** Explicit tool execution through the Host's ordinary tool gates, without a model prompt. */
    startTool(input: ClientToolInvocationInput): Promise<{ readonly runId: string; readonly sessionId: string }>;
    /** Current lifecycle facts of one Run; internal stages stay internal. */
    read(runId: string): Promise<ClientRunStatus>;
    /** Request a stop; accepted only means the durable Stop request was created. */
    stop(runId: string): Promise<ClientRunStopReceipt>;
    /** Resolve at a terminal phase; `unknown` means the outcome could not be confirmed, never success. */
    await(runId: string): Promise<ClientRunOutcome>;
  };
  /**
   * FEATURE_298 T22 — Host-owned workflow control. `start` takes a declarative
   * source (validated/resolved inside the Host, never a prepared module), so
   * every client of the same Host observes and controls the same work.
   */
  readonly workflows: {
    start(input: ClientWorkflowStartInput): Promise<ClientWorkflowStartResult>;
    list(filter?: { readonly runId?: string; readonly limit?: number }): Promise<readonly ClientWorkflowRun[]>;
    get(runId: string): Promise<ClientWorkflowProcess | undefined>;
    /** Existing Host process events; subscriptions carry facts, never executable workflow modules. */
    /** Terminates on transport failure; rebuild, await ready, then read a snapshot. */
    subscribe(filter: { readonly runId?: string }, listener: (event: ClientWorkflowEvent) => void, onError?: (error: unknown) => void): { readonly ready: Promise<void>; close(): void };
    pause(runId: string): Promise<boolean>;
    resume(runId: string): Promise<boolean>;
    stop(runId: string, options?: { readonly sessionId: string }): Promise<boolean>;
  };
  readonly interactions: {
    /** Answers the Host is currently waiting for. */
    list(filter?: { readonly sessionId?: string }): Promise<readonly ClientInteraction[]>;
    /** Precise request ID + typed response; only the first valid answer counts. */
    respond(requestId: string, response: ClientInteractionResponse): Promise<ClientInteractionResult>;
  };
  readonly permissions: {
    /** Effective explicit grants; every client sees the same revision. */
    listGrants(): Promise<ClientPermissionGrants>;
    /** Revoke exactly one grant by its domain identity; the revision must match. */
    revokeGrant(grantId: string, expectedRevision: number): Promise<boolean>;
  };
  /**
   * FEATURE_298 T30 — Host-owned external Agent registry. Mutations use the
   * registry's own domain identity (configuration revision CAS, management
   * ownership), never a generic operation envelope.
   */
  readonly registrations: {
    list(): Promise<readonly ExternalAgentRegistrationSummary[]>;
    upsert(registration: ExternalAgentRegistration, options?: AgentRegistrationMutationOptions): Promise<ExternalAgentRegistrationSummary>;
    setEnabled(agentId: string, enabled: boolean, options?: AgentRegistrationEnabledMutationOptions): Promise<ExternalAgentRegistrationSummary | undefined>;
    remove(agentId: string, options?: AgentRegistrationMutationOptions): Promise<boolean>;
  };
  /**
   * FEATURE_298 T30 — collaboration control over the Host's Session Actors.
   * Reads return the actual domain objects; `wait` resolves one Agent event.
   */
  readonly agents: {
    reviewLean(input: Omit<ClientReviewInput, 'args'>): Promise<ClientCommandResult>;
    tree(sessionId: string): Promise<AgentTreeSnapshot>;
    detail(sessionId: string, actorPath: string): Promise<AgentDetail>;
    spawn(sessionId: string, input: AgentSpawnInput): Promise<AgentTurnRef>;
    send(sessionId: string, actorPath: string, content: string, classification?: AgentDataClassification): Promise<void>;
    followup(sessionId: string, actorPath: string, objective: string, options?: { readonly expectedRevision?: number }): Promise<AgentFollowupResult>;
    interrupt(sessionId: string, actorPath: string, reason?: string): Promise<void>;
    output(sessionId: string, actorPath: string, turnId?: string): Promise<AgentOutput>;
    wait(sessionId: string, afterSequence?: number, timeoutMs?: number, options?: { readonly signal?: AbortSignal }): Promise<AgentEvent | undefined>;
  };
  readonly config: {
    /** Saved user defaults. Session overrides remain independent. */
    read(): Promise<ClientConfig>;
    /** Live execution controls only; never exposes credentials or arbitrary environment. */
    readEffective(): Promise<ClientEffectiveExecutionConfig>;
    /** Omitted keys stay unchanged; null clears a saved default. */
    patch(patch: { [K in keyof ClientConfig]?: ClientConfig[K] | null }): Promise<ClientConfig>;
    reload(): Promise<{ readonly ok: true; readonly config: ClientConfig }>;
  };
  readonly catalog: {
    inspectRepoIntelligence(sessionId: string): Promise<ClientRepoIntelligenceHostStatus>;
    prewarmRepoIntelligence(sessionId: string): Promise<ClientRepoIntelligenceHostStatus>;
    extensions(): Promise<{
      readonly active: boolean;
      readonly extensions: readonly ClientLoadedExtension[];
      readonly diagnostics?: ClientExtensionDiagnostics;
    }>;
    providers(): Promise<readonly ClientProviderInfo[]>;
    models(filter?: { readonly provider?: string }): Promise<readonly ClientModelCatalog[]>;
    reasoningEfforts(input: ClientModelSelection): Promise<readonly string[]>;
    /** Explicitly sends minimal Provider requests; never runs during connect or discovery. */
    probeReasoningEfforts(input: ClientModelSelection & { readonly efforts: readonly string[] }): Promise<readonly ClientCapabilityProbeResult[]>;
    forgetCapabilities(input?: { readonly provider?: string; readonly model?: string }): Promise<void>;
    /**
     * Slash commands visible for a workspace. `source` is where the Host
     * resolved the command from — one of the registry origins ("builtin",
     * "user", "project", "learned", "extension") — reported as a string so
     * the contract stays forward-compatible with new origins.
     */
    commands(workspaceRoot: string): Promise<readonly ClientCommandInfo[]>;
    /**
     * Skills the Host can invoke. `source` uses the same registry-origin
     * vocabulary as `commands`; see {@link ClientSkillInfo}.
     */
    skills(input?: { readonly userInvocableOnly?: boolean }): Promise<readonly ClientSkillInfo[]>;
  };
  readonly mcp: {
    /** Current Host diagnostics; never connects or refreshes a server. */
    status(): Promise<readonly ClientMcpServerStatus[]>;
    listServers(): Promise<Readonly<Record<string, ClientMcpServerConfig>>>;
    getServer(name: string): Promise<ClientMcpServerConfig | undefined>;
    validateServer(name: string, config: unknown): Promise<{ readonly ok: true; readonly config: ClientMcpServerConfig } | { readonly ok: false; readonly error: string }>;
    upsertServer(name: string, config: ClientMcpServerConfig): Promise<ClientMcpServerConfig>;
    deleteServer(name: string): Promise<boolean>;
    reloadServers(): Promise<{ readonly ok: true; readonly servers: readonly ClientMcpServerStatus[] }>;
    listTools(filter?: { readonly server?: string; readonly forceRefresh?: boolean }): Promise<readonly { readonly serverId: string; readonly tools: readonly ClientMcpTool[]; readonly cachedAt?: string }[]>;
  };
  /** Release this connection. The Host and its work retain their own lifetime. */
  disconnect(): Promise<void>;
}

export interface ClientObservation {
  close(): void;
}

export type ClientObservationStatus =
  | { readonly state: 'live' }
  | { readonly state: 'interrupted'; readonly message?: string }
  | { readonly state: 'closed'; readonly reason: 'client' | 'unavailable'; readonly message?: string };

export interface ClientObserveOptions {
  /** Live is emitted only after delivery of a complete current view. */
  readonly onStatus?: (status: ClientObservationStatus) => void;
}

export interface ClientModelSelection {
  readonly provider: string;
  readonly model?: string;
}

export interface ClientModelCatalog {
  readonly provider: string;
  readonly models: readonly string[];
}

/** `source`: registry origin — "builtin" | "user" | "project" | "learned" | "extension". */
export interface ClientCommandInfo {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description: string;
  /** Where the Host discovered the command (builtin/project/extension/...). */
  readonly source: string;
  readonly userInvocable?: boolean;
}

/** `source`: same registry-origin vocabulary as ClientCommandInfo. */
export interface ClientSkillInfo {
  readonly name: string;
  readonly description: string;
  readonly userInvocable: boolean;
  readonly path: string;
  /** Where the Host discovered the Skill (builtin/user/project/...). */
  readonly source: string;
}

export interface ClientProviderInfo {
  readonly name: string;
  readonly model: string;
  readonly models: readonly string[];
  readonly configured: boolean;
  readonly source: 'builtin' | 'config' | 'runtime';
  readonly protocol?: string;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  readonly reasoningCapability: string;
  readonly capabilityProfile: {
    readonly transport: 'native-api' | 'cli-bridge';
    readonly conversationSemantics: 'full-history' | 'last-user-message';
    readonly mcpSupport: 'native' | 'none';
    readonly contextFidelity?: 'full' | 'partial' | 'lossy';
    readonly toolCallingFidelity?: 'full' | 'limited' | 'none';
    readonly sessionSupport?: 'full' | 'limited' | 'stateless';
    readonly longRunningSupport?: 'full' | 'limited' | 'none';
    readonly multimodalSupport?: 'none' | 'image-input' | 'full';
    readonly evidenceSupport?: 'full' | 'limited' | 'none';
  };
}

export interface ClientMcpTool {
  readonly id: string;
  readonly serverId: string;
  readonly name: string;
  readonly title?: string;
  readonly summary: string;
  readonly cachedAt: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly risk?: 'read' | 'write' | 'network' | 'exec';
  readonly taskSupport?: 'forbidden' | 'optional' | 'required';
}

export interface ClientCapabilityProbeResult {
  readonly effort: string;
  readonly status: 'accepted' | 'rejected' | 'error';
  readonly error?: string;
}

export interface ClientItemReadOptions {
  readonly offset?: number;
  /** original reads a saved full tool result; text keeps display-preview offsets unchanged. */
  readonly part?: 'text' | 'input' | 'attachment' | 'original';
  /** Reads a supported image already attached to this Host item; never accepts a client file path. */
  readonly attachmentIndex?: number;
  readonly attachmentOffset?: number;
  readonly expectedImageSha256?: string;
}

/** Paging over a Session's canonical conversation history. */
export interface ClientReadOptions {
  /** One deadline for the complete read, including projection and body chunks. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type ClientHistoryReadOptions = ClientReadOptions & {
  readonly limit?: number;
} & (
  | { /** Opaque older/newer cursor; omit both position modes for the newest page. */
      readonly cursor?: string; readonly around?: never }
  | { readonly cursor?: never; readonly around: { readonly searchItemId: string; readonly historyBoundary?: never }
      | { readonly historyBoundary: ClientHistoryBoundary; readonly searchItemId?: never } }
);

export type ClientHistoryTurnSelector =
  | { readonly kind: 'latest' | 'previous' }
  | { readonly kind: 'index'; readonly index: number }
  | { readonly kind: 'item'; readonly itemId: string; readonly source: 'history';
      /** The original page/search revision, never a local UI generation. */
      readonly revision: string }
  | { readonly kind: 'item'; readonly itemId: string; readonly source: 'view';
      /** The item's historyBoundary.sourceRevision, when available. */
      readonly revision?: string;
      /** Exact identities copied from this observed SDK item, for a newly saved source. */
      readonly inputId?: string; readonly outputId?: string };

export interface ClientHistoryTurnBoundary extends ClientHistoryBoundary { readonly kind: 'turn_end' }
export interface ClientHistoryTurnTarget {
  readonly sessionId: string;
  readonly historyBoundary: ClientHistoryTurnBoundary;
  readonly startBoundary: ClientHistoryBoundary;
  readonly expectedHead: string | null;
}
export type ClientHistoryTurnUnavailableReason = 'unresolved_history' | 'no_turns' | 'no_previous_turn'
  | 'turn_not_found' | 'unproven_source' | 'item_not_found' | 'not_canonical' | 'incomplete_turn';
export type ClientHistoryResyncReason = 'revision_mismatch' | 'source_changed' | 'selection_expired' | 'head_changed'
  /** A writer held the Session while the read ran; retrying shortly usually succeeds. */
  | 'writer_active';
export type ClientHistoryTurnResolution =
  | (ClientHistoryTurnTarget & { readonly status: 'ready'; readonly turnIndex: number;
      readonly excerpt: string; readonly hasLaterTurn: boolean }
    )
  | { readonly status: 'unavailable'; readonly reason: ClientHistoryTurnUnavailableReason };

export interface ClientHistoryPage {
  readonly locatedBoundaryId?: string;
  /** Newer neighbor of this page; absent only when there is no newer page. */
  readonly newerCursor?: string;
  /** This page's entries projected like view items, oldest first. */
  readonly items: readonly ClientViewItem[];
  /** Conversation revision this page was read at. */
  readonly revision: string;
  /** Canonical storage revision used by operation boundaries; distinct from the page revision. */
  readonly sourceRevision: string;
  readonly status: 'resolved' | 'partial' | 'ambiguous';
  readonly issues: readonly ClientHistoryIssue[];
  /** Cursor of the next older page; absent when this is the oldest page. */
  readonly nextCursor?: string;
  /**
   * Entries too large to inline as items. Read the full body by itemId with
   * readHistoryEntry; the page never substitutes a truncated preview.
   */
  readonly oversized: readonly { readonly itemId: string; readonly byteLength: number }[];
}

/** Durable, client-scoped exit control; receipt acceptance is separate from verified outcomes. */
export interface ClientLifecycleService {
  requestExit(input: { readonly requestId: string; readonly shutdownHost?: boolean }): Promise<ClientExitReceipt>;
  readExit(requestId: string): Promise<ClientExitReceipt | null>;
  listPendingExits(): Promise<readonly ClientExitReceipt[]>;
}
export type ClientExecutionTarget =
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'actor_turn'; readonly actorPath: string; readonly turnId: string; readonly parentRunId?: string }
  | { readonly kind: 'operation'; readonly operationId: string; readonly operation: 'session.compact' | 'session.title' | 'session.rename' | 'session.suggestion' };
export interface ClientUsageTotals {
  readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number;
  readonly cacheReadTokens: number; readonly cacheWriteTokens: number; readonly thoughtTokens: number;
}
export interface ClientProviderRequestFact extends Omit<ProviderRequestObservation, 'state'> {
  readonly state: ProviderRequestObservation['state'] | 'unknown';
  readonly revision: number; readonly sessionId: string; readonly runtimeId: string;
  readonly target: ClientExecutionTarget;
  readonly previousRequestId?: string;
  readonly fallback: boolean;
  /** Restart recovery only marks an unfinished request unknown; it never invents usage. */
  readonly recovery?: 'outcome_unknown';
}
export interface ClientToolExecutionFact {
  readonly id: string; readonly revision: number; readonly toolId: string; readonly name: string;
  readonly sessionId: string; readonly runtimeId: string; readonly target: ClientExecutionTarget;
  readonly state: 'prepared' | 'executing' | 'completed' | 'not_executed' | 'unknown';
  readonly result?: 'succeeded' | 'failed' | 'cancelled';
  readonly updatedAt: string;
  /** Actual adapter observations, in order. Empty means the backend was not reported. */
  readonly sandbox: readonly KodaXShellSandboxObservation[];
}
export interface ClientExecutionFactsPage<T> {
  readonly revision: number; readonly items: readonly T[]; readonly nextCursor?: string;
}
/** Last request-preparation estimate for a context, retained across disconnect and restart. */
export interface ClientContextBudgetFact extends RuntimeContextBudgetSnapshot {
  readonly runtimeId: string;
  readonly revision: number;
  readonly target: ClientExecutionTarget;
  readonly contextRevision?: number;
}
export interface ClientStatisticsService {
  read(sessionId: string): Promise<{
    readonly sessionId: string; readonly revision: number; readonly coverage: 'complete' | 'partial';
    readonly issues: readonly string[]; readonly usage: ClientUsageTotals;
    readonly requestCount: number; readonly requestsWithoutUsage: number;
    readonly physicalRequestCount: number; readonly operationCount: number;
    readonly contexts: readonly ClientContextBudgetFact[];
  }>;
  readRequests(sessionId: string, options?: { readonly cursor?: string; readonly limit?: number }): Promise<ClientExecutionFactsPage<ClientProviderRequestFact>>;
  readTools(sessionId: string, options?: { readonly cursor?: string; readonly limit?: number }): Promise<ClientExecutionFactsPage<ClientToolExecutionFact>>;
}
/**
 * Fresh recovery assessment; historical cleanup results remain separate.
 * After the original Host process is gone, only still-running processes block.
 * A `ready` result may carry a gap reason (for example `outcome_missing`);
 * only `host_shutdown_verified` proves the old exit.
 */
export interface ClientExitRecovery {
  readonly state: 'ready' | 'pending' | 'blocked';
  readonly checkedAt: string;
  readonly reason: 'host_shutdown_verified' | 'host_generation_terminated' | 'client_cleanup_verified'
    | 'client_cleanup_pending' | 'client_cleanup_unknown' | 'cleanup_failed' | 'host_protected'
    | 'daemon_active' | 'containment_active' | 'containment_unavailable' | 'outcome_missing'
    | 'owner_identity_unverified' | 'owner_identity_mismatch';
  readonly nextAction: 'start_or_connect' | 'retry_exit' | 'retry_verification' | 'inspect_failure';
}

export interface ClientExitReceipt {
  readonly requestId: string;
  readonly clientId: string;
  readonly runtimeId: string;
  readonly accepted: true;
  readonly requestedAt: string;
  readonly updatedAt: string;
  /** Present on SDK recovery reads. Missing on legacy Hosts/initial acceptance; never implies readiness. */
  readonly recovery?: ClientExitRecovery;
  readonly cleanup: {
    readonly actorTurns: readonly { readonly actorPath: string; readonly turnId: string }[];
    readonly operationIds: readonly string[];
    readonly state: 'pending' | 'succeeded' | 'unknown' | 'failed';
    readonly runIds: readonly string[];
    readonly withdrawnInputs: readonly { readonly sessionId: string; readonly inputId: string }[];
    readonly issues: readonly string[];
  };
  readonly host: {
    readonly requested: boolean;
    readonly state: 'not_requested' | 'pending' | 'protected' | 'accepted' | 'succeeded' | 'failed' | 'unknown';
    readonly owner: {
      readonly runtimeId: string; readonly pid: number; readonly kind?: 'daemon' | 'inline';
      readonly processStartIdentity?: string; readonly processContainment?: 'windows-job';
      readonly supervisorPid?: number; readonly supervisorProcessStartIdentity?: string;
      /** Verified containment evidence for crash recovery, distinct from successful cleanup. */
      readonly windowsJobName?: string; readonly windowsBootIdentity?: string;
    };
    readonly cleanup?: 'succeeded' | 'failed';
    readonly message?: string;
    readonly replacementRunning?: boolean;
  };
}

/** Host-issued canonical boundary. Pass it back unchanged; never derive it from an item ID. */
export interface ClientHistoryBoundary {
  readonly entryId: string;
  /** Storage-bundle identity for source CAS; not a page or observation revision. */
  readonly sourceRevision: string;
}

export interface ClientHistoryIssue {
  readonly code: string;
  readonly message: string;
  readonly occurrenceCount: number;
  readonly entryCount: number;
  readonly entryIds: readonly string[];
}

export interface ClientHistorySearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly role?: 'user' | 'assistant';
  /** 'all' (default) searches active and compacted history; 'compacted' only the compacted tail. */
  readonly scope?: 'all' | 'compacted';
}

/** The domain's persistent goal state, written only by Host commands. */
export type ClientSessionGoal = KodaXGoalState;

export interface ClientGoalCreateInput {
  readonly objective: string;
  /** Optional hard token ceiling; the domain validates positive integers. */
  readonly tokenBudget?: number;
}

/** Lineage facts with a bounded text preview; raw messages stay in the Host. */
export interface ClientLineageEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: KodaXSessionEntry['type'];
  readonly timestamp: string;
  readonly role?: 'user' | 'assistant' | 'system' | 'tool';
  /** Bounded content hint, never a substitute for history/readItem. */
  readonly preview?: string;
  /** Present on label entries: the labeled target entry. */
  readonly targetId?: string;
  /** Present on label entries; absent means the label was removed. */
  readonly label?: string;
  /** Present on rewind markers: how many entries left the active branch. */
  readonly truncatedCount?: number;
}

export interface ClientLineageSummary {
  readonly activeEntryId: string | null;
  readonly entries: readonly ClientLineageEntry[];
}

export interface ClientLineageLabelInput {
  /** Entry id or an existing label name. */
  readonly selector: string;
  /** Omit to remove the target's label. */
  readonly label?: string;
}

export type ClientSessionForkInput = {
  /** Pass the ready resolveHistoryTurn result unchanged; before retries from its turn start. */
  readonly turn?: ClientHistoryTurnTarget;
  /** Exclude the boundary message when deriving Retry; requires historyBoundary. */
  readonly before?: boolean;
  /** Entry id or label naming the boundary; defaults to the active head. */
  readonly selector?: string;
  /** Explicit conversation-history boundary; stale revisions surface as resync_required. */
  readonly historyBoundary?: ClientHistoryTurnBoundary;
  readonly title?: string;
} | {
  /** Legacy Retry: the boundary must name a genuine user input. */
  readonly before: true; readonly historyBoundary: ClientHistoryBoundary;
  readonly selector?: never; readonly turn?: never; readonly title?: string;
};

export type ClientSessionRewindInput =
  | { readonly turn: ClientHistoryTurnTarget; readonly selector?: never; readonly historyBoundary?: never;
      readonly expectedHead?: string | null }
  | { readonly turn?: never; readonly selector?: string;
      /** @deprecated Pass the ready turn result in turn. */
      readonly historyBoundary?: ClientHistoryTurnBoundary; readonly expectedHead: string | null };

/** JSON-RPC preserves this data in both local and daemon reads/mutations. */
export interface ClientHistoryResyncError extends Error {
  readonly code: 'resync_required';
  readonly data: { readonly reason: ClientHistoryResyncReason };
}

export interface ClientSessionRecoverInput {
  readonly title?: string;
  /** Free-form reason recorded in the seed header. */
  readonly reason?: string;
}

export interface ClientHistorySearchResult {
  /** Transcript-search snapshot, distinct from a conversation page's revision. */
  readonly revision: string;
  readonly hits: readonly {
    /** Opaque reference readable through readHistoryEntry; expired snapshots require a new search. */
    readonly itemId: string;
    /** Stable within this revision; indexes the transcript at that revision. */
    readonly entryIndex: number;
    readonly role: 'user' | 'assistant';
    readonly timestamp?: string;
    readonly snippet: string;
  }[];
}

export interface ClientItemContent {
  readonly image?: ClientImageAttachmentContent;
  readonly outputState?: 'draft' | 'committed';
  /** Same revision and outputState as the observed item, for frozen reads. */
  readonly textRevision?: number;
  readonly id: string;
  readonly text: string;
  readonly offset: number;
  readonly totalLength: number;
  readonly nextOffset?: number;
}

/** Bounded binary chunks, distinct from text projection and character offsets. */
export interface ClientImageAttachmentContent {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly dataBase64: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly offset: number;
  readonly totalLength: number;
  readonly nextOffset?: number;
}

export interface ClientSessionSuggestion {
  readonly text: string;
  readonly runId: string;
}

export interface ClientSessionView {
  /** Short next-prompt suggestion after a completed Run; cleared on next input or Run. */
  readonly suggestion?: ClientSessionSuggestion;
  /** Effective configuration for the current parent selection; not a physical request receipt. */
  readonly contextBudget?: ClientContextBudget;
  /** Host estimate of the saved parent context, available without a live Run. */
  readonly parentContextTokens?: number;
  readonly activity?: ClientSessionActivity;
  /** Latest shell sandbox health in this Session; it outlives Runs and ignores `not_selected`. */
  readonly sandbox?: KodaXShellSandboxObservation;
  readonly queue: readonly ClientQueuedInput[];
  /** Notices of background work, schedules or other Sessions that have not reached a turn yet. */
  readonly wake?: ClientSessionWake;
  /** Shell commands started in the background that are still running; they outlive the turn that started them. */
  readonly backgroundShells?: readonly ClientBackgroundShell[];
  readonly session: ClientSession;
  readonly items: readonly ClientViewItem[];
  /** Effective Host profile values plus Session overrides; getSettings/updateSettings retain raw overrides. */
  readonly settings: ClientSessionSettings;
  /** Pending answers in this Session; all observers see the same identities. */
  readonly interactions: readonly ClientInteraction[];
  readonly runs: readonly {
    readonly runId: string;
    readonly phase: string;
    readonly provider: string;
    readonly model?: string;
    readonly error?: string;
    readonly stage?: string;
    readonly stageChangedAt?: string;
    readonly waiting?: ClientRunWaiting;
  }[];
}

/**
 * Notices waiting to start or join a turn. `held` says why none starts now:
 * `stop` (the user stopped a turn; the Session's own work waits for their next
 * input), `limit` (too many turns started without the user; their next input
 * releases the rest) or `client` (the turn needs what a client lends;
 * `waitingFor` names it). A client that does not know a reason shows it as held.
 */
export type ClientBackgroundShellStatus = 'running' | 'done' | 'failed' | 'stopped';

/** A background shell command of the Session. `outputFile` is a Host path. */
export interface ClientBackgroundShell {
  readonly id: string;
  readonly command: string;
  readonly outputFile: string;
  /** Epoch milliseconds. */
  readonly startedAt: number;
  /** Lifecycle status; absent in older snapshots reads as `running`. */
  readonly status?: ClientBackgroundShellStatus;
  readonly exitCode?: number;
  /** Epoch milliseconds when the command ended; absent while running. */
  readonly endedAt?: number;
  /** A monitor: each line it prints reaches the Session as an event. */
  readonly monitor?: true;
}

export interface ClientSessionWake {
  readonly pending: number;
  readonly held?: { readonly reason: string; readonly waitingFor?: string };
}

/**
 * A Run in progress that cannot go on until its context has room. A larger
 * model for the Session wakes it, as does `runs.recover`, which continues it
 * with the model the Session has now.
 */
export interface ClientRunWaiting {
  readonly kind: 'context' | 'paused' | 'handoff';
  /** ISO time the Run began to wait. */
  readonly since: string;
  readonly reason?: string;
  /** Sanitized diagnostic summary (e.g. safe operation label for context waits). */
  readonly detail?: string;
  readonly interactionId?: string;
  readonly requiredTokens?: number;
  readonly availableTokens?: number;
}

export interface ClientContextBudget {
  readonly scope: 'parent' | 'worker';
  readonly provider: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly reservedResponseTokens: number;
  readonly reservedMemoryTokens?: number;
  readonly contextId?: string;
  readonly compaction: {
    readonly enabled: true;
    readonly triggerPercent: number;
    readonly absoluteTriggerTokens?: number;
    /** Present only when execution has supplied its Memory and provider-envelope capacity. */
    readonly triggerTokens?: number;
    readonly physicalCapacityTokens?: number;
  };
}

/** Display facts for the latest Run; worker context is distinct from parent context. */
export interface ClientSessionActivity {
  readonly state?: 'accepted' | 'queued' | 'preparing' | 'waiting_model' | 'generating' | 'tool_input' | 'executing_tools';
  /** Epoch milliseconds. Clients can render a countdown without polling. */
  readonly retryAt?: number;
  /** Present only while a provider retry is actively scheduled (`1 <= attempt < maxAttempts`). */
  readonly providerRetry?: {
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly delayMs: number;
    readonly errorClass: string;
    readonly httpStatus?: number;
    readonly retryAfterMs?: number;
  };
  readonly toolNames?: readonly string[];
  readonly parallelCount?: number;
  readonly startedAt?: number;
  readonly elapsedMs?: number;
  /** Latest primary request's wire result; distinct from the selected Session effort. */
  readonly reasoning?: {
    readonly providerRequestId?: string;
    readonly provider: string;
    readonly model: string;
    readonly requestedEffort: string;
    readonly sentEffort?: string;
    readonly verified: false;
    readonly fallbacks: readonly { readonly effort?: string;
      readonly reason: 'profile' | 'unsupported-effort' | 'unsupported-parameter' | 'cached-rejection' }[];
  };
  /** Transient request progress; never saved as conversation history or partial tool arguments. */
  readonly streaming?: {
    readonly kind: 'thinking'; readonly providerRequestId: string;
    readonly itemId: string; readonly charCount: number;
    /** Host estimate for the current request's visible thinking, not Provider usage. */
    readonly estimatedTokenCount?: number;
  } | {
    readonly kind: 'tool-input'; readonly providerRequestId: string;
    readonly toolName: string; readonly callId?: string;
    /** Cumulative characters for this call; absent when the Provider supplied no call identity. */
    readonly charCount?: number;
    /** Host estimate for this call's received arguments, not Provider usage. */
    readonly estimatedTokenCount?: number;
  };
  readonly workflow?: ClientWorkflowProcess;
  /** Latest execution budget, whose model and scope may differ from the current Session selection. */
  readonly contextBudget?: ClientContextBudget;
  readonly runId: string;
  readonly costReport?: string;
  readonly children?: readonly {
    readonly id: string; readonly label: string; readonly source: 'workflow' | 'normal';
    readonly kind: 'assistant' | 'thinking' | 'tool' | 'progress' | 'prompt' | 'stream';
    readonly detail: string; readonly status: 'running' | 'completed'; readonly startedAt: number;
  }[];
  readonly managedTask?: {
    readonly childFanoutClass?: 'finding-validation' | 'module-triage' | 'evidence-scan' | 'hypothesis-check';
    readonly harnessProfile?: string;
    readonly globalWorkBudget?: number; readonly budgetUsage?: number; readonly budgetApprovalRequired?: boolean;
    readonly phase?: string; readonly workerId?: string; readonly workerTitle?: string;
    readonly breadcrumb?: string; readonly expandedBreadcrumb?: string;
    readonly round?: number; readonly maximumRounds?: number;
    readonly fanoutCount?: number;
  };
  readonly compacting?: boolean;
  /** Latest root automatic compaction failure / circuit-breaker state; cleared on successful compaction or new session. */
  readonly compactionFailure?: {
    readonly count: number;
    readonly circuitOpen: boolean;
    readonly reason?: string;
  };
  readonly iteration?: { readonly current: number; readonly maximum: number };
  readonly context?: { readonly tokenCount: number; readonly tokenSource: 'api' | 'estimate'; readonly scope: 'parent' | 'worker' };
  /** Latest root iteration/compaction fact; child events never overwrite it. */
  readonly parentContextTokens?: number;
  readonly usage?: {
    readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number;
    readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number; readonly thoughtTokens?: number;
  };
  /** Output tokens the Run's model requests have returned so far, its workers' included. `usage` is the latest request's. */
  readonly receivedTokens?: number;
  readonly todos?: readonly {
    readonly id: string; readonly subject: string; readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped' | 'cancelled';
    readonly description?: string; readonly owner?: string; readonly note?: string; readonly activeForm?: string;
  }[];
}

export interface ClientViewItem {
  /** Structured task delivery. Body is text/readItem, never model-facing XML. */
  readonly taskResult?: Omit<KodaXTaskResultReport, 'summary'>;
  /** Image references proven by canonical user/tool content; does not include file bytes. */
  readonly attachments?: readonly {
    readonly kind: 'image'; readonly path: string; readonly mediaType?: string;
    readonly observationId?: string; readonly width?: number; readonly height?: number; readonly sha256?: string;
  }[];
  /** Boundary after the complete canonical message, shared by all its display blocks. */
  readonly historyBoundary?: ClientHistoryBoundary;
  /** Host checkpoint provenance for retained output and tool evidence. */
  readonly sourceRunId?: string;
  readonly sourceTurnId?: string;
  /** One generated assistant message, shared by its draft and canonical items. */
  readonly outputId?: string;
  readonly outputState?: 'draft' | 'committed';
  /** Draft revision changes on replacement, never append; immutable committed output uses 0. Compare with outputState. */
  readonly textRevision?: number;
  /** Host recovery metadata; clients render the supplied item order. */
  readonly afterInputId?: string;
  readonly id: string;
  /** Accepted input identity of a canonical user message; absent on legacy history. */
  readonly inputId?: string;
  /** Every accepted input merged into this canonical user message, head (inputId) first; present only when merged. */
  readonly inputIds?: readonly string[];
  readonly type: 'user' | 'assistant' | 'thinking' | 'info' | 'error' | 'event' | 'hint' | 'sidecar' | 'system' | 'tool';
  readonly text: string;
  /** Present when text is a bounded suffix; readItem retains the complete original. */
  readonly textOffset?: number;
  readonly totalTextLength?: number;
  readonly timestamp?: number;
  /** Thinking only: when it ended, in epoch ms; `timestamp` is when it began. Absent while thinking, and on history saved without it. */
  readonly endedAt?: number;
  readonly icon?: string;
  readonly compactText?: string;
  /** Token counts of a compaction notice; `tokensBefore` is absent when the compaction did not report it. */
  readonly compaction?: { readonly tokensBefore?: number; readonly tokensAfter: number };
  /** Structured notice code, including `output_limit_continuing` and `output_limit_exhausted`. */
  readonly noticeCode?: string;
  /** Verifier facts, independent of the consumer's label, icon or color. */
  readonly sidecar?: {
    readonly verdict?: 'revise' | 'blocked';
    readonly delivery?: 'synthetic-user-message' | 'budget-exhausted' | 'terminal-block';
  };
  readonly tool?: {
    readonly assistantOutputId?: string;
    readonly executionBegan?: true;
    readonly resultRecorded?: true;
    readonly callId: string;
    readonly name: string;
    readonly status: 'running' | 'success' | 'error' | 'cancelled' | 'awaiting_approval';
    readonly inputText?: string;
    readonly totalInputLength?: number;
    /** Saved original text; read it through sessions.readItem with part: 'original'. */
    readonly outputPath?: string;
    /** What a file tool changed, once it ran. */
    readonly fileChange?: ProposedFileChange;
    readonly progress?: string;
    readonly progressValue?: number;
    readonly progressTotal?: number;
    readonly startedAt?: number;
    readonly endedAt?: number;
  };
}

export interface ClientSessionSkillExecutionPolicy {
  /** When `false`, Skill `!`cmd`` dynamic-context commands are disabled. */
  readonly dynamicContext?: boolean;
  /** When `false`, Skill frontmatter command hooks are disabled. */
  readonly hooks?: boolean;
}

/**
 * What the creator of a Session fixes for every Run of it, whoever submits the
 * Run. A Run can narrow each of these and widen none.
 */
export interface ClientSessionPolicy {
  /** The only tools a Run may use, by name. Absent leaves the Host's own limit. */
  readonly tools?: readonly string[];
  /** The only MCP servers a Run may see or call. Absent leaves all configured servers visible; `[]` blocks all MCP servers. */
  readonly mcpServers?: readonly string[];
  /** The only Skills a Run may see or invoke. Absent leaves all discovered Skills available; `[]` blocks all Skills. */
  readonly skills?: readonly string[];
  /** Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). `false` cannot be widened. */
  readonly skillExecution?: ClientSessionSkillExecutionPolicy;
  /**
   * When `false`, disables background (`run_in_background`) and `monitor` shell
   * execution, hides `background_shells`, and folds `bash` into `script_exec`
   * in Script mode. `false` cannot be widened by a child Run.
   */
  readonly allowBackgroundShell?: boolean;
  /**
   * When `false`, `web_fetch` refuses direct loopback, private, link-local,
   * and CGNAT targets from hop 0 (while keeping local HTTP proxy access to
   * public hostnames working). Omitted/`true` preserves default local and
   * intranet access; `false` cannot be widened by a child Run or child Actor.
   */
  readonly allowPrivateNetwork?: boolean;
  /**
   * Maximum foreground `bash` timeout in seconds (integer `1..3600`).
   * Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). Cannot be widened by a child Run or child Actor.
   */
  readonly maxBashTimeoutSeconds?: number;
  readonly budget?: {
    /** The most model turns one Run may take. */
    readonly maxIter?: number;
    /** The most physical provider generation requests per logical model turn (including the first attempt). */
    readonly maxProviderAttempts?: number;
    /** The longest one Run may work, in milliseconds. The Host stops a Run that reaches it. */
    readonly maxDurationMs?: number;
    /** The most cumulative tokens (`inputTokens + outputTokens`, including child Agents) one Run may use. */
    readonly maxTokens?: number;
    /** When `true`, runs the final iteration without tools after prior tool turns so the model outputs a final synthesis. */
    readonly wrapUpOnLastIter?: boolean;
  };
  /** Who the model is in this Session. Its verification contract is `verification` below. */
  readonly agentProfile?: Omit<KodaXAgentProfile, 'verification'>;
  /** Application rules and references every Run starts with. A Run adds its own after them. */
  readonly prompt?: Omit<KodaXPromptSpec, 'ephemeral'>;
  /**
   * Whether a Run puts its questions and approval requests to a person.
   * `reject` answers them at once: a question goes unanswered and a tool call
   * that needs approval is not run. Absent is `wait`.
   */
  readonly interactions?: 'wait' | 'reject';
  /**
   * The Skill each input runs through, with the input as its arguments, unless
   * the input names another. Read when its Run starts.
   */
  readonly defaultSkill?: { readonly name: string };
  /** Leases every Run of the Session uses, held by the client instance that bound them. */
  readonly leases?: ClientSessionLeases;
  /**
   * What every Run is checked against before it counts as done. A Run continued
   * after a restart keeps the one it started with. Not a place for secrets:
   * anyone who can reach the Session reads it.
   */
  readonly verification?: KodaXTaskVerificationContract;
}

export interface ClientSessionLeases {
  /** The model calls get their provider keys from this lease. */
  readonly credential?: string;
  /** Runs may call the tools of this lease. */
  readonly hostTools?: string;
  /** Which client instance holds the leases. Only the Host sets it, from the connection that bound them. */
  readonly holder?: string;
}

/**
 * What a submitter asks for one Run: limits of its own, and application prompt
 * entries added after those of the Session. It can only narrow what the
 * Session policy allows.
 */
export type ClientRunOptions = Pick<ClientSessionPolicy, 'budget'> & {
  /** Application rules, references, and per-Run ephemeral snapshots added after those of the Session. */
  readonly prompt?: KodaXPromptSpec;
};

export interface ClientCreateSessionInput {
  /** Fixed at creation and kept by a fork. Only a trusted creator may send it. */
  readonly policy?: ClientSessionPolicy;
  /**
   * The name of an Agent installed in the Host home. The Session is created
   * as that Agent: its instructions and tools are copied into the policy, and
   * the Session starts on its model. Not to be sent with `policy.agentProfile`.
   */
  readonly agent?: string;
  /** Keep a new Session in memory until its first accepted user input is saved. */
  readonly draft?: boolean;
  readonly mcpServers?: Readonly<Record<string, ClientMcpServerConfig>>;
  /** Delete this Session when its task ends, including after the client detaches. */
  readonly temporary?: boolean;
  /** Optional stable logical key hashed by the Host to derive provider promptCacheKey / metadata.user_id across temporary sessions. */
  readonly cacheAffinityKey?: string;
  /**
   * Makes creation safe to retry: sending the same request again returns the
   * Session the first one created, also after a Host restart. A different
   * request under the same requestId is a conflict. The Host picks the Session
   * id, so it cannot be combined with `sessionId`.
   */
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly projectPath?: string;
  readonly gitRoot?: string;
  readonly surface?: string;
  readonly profileId?: string;
  readonly tag?: string;
}

export interface ClientSubmitSkillTarget {
  readonly kind: 'skill';
  readonly origin: 'builtin' | 'extension' | 'user' | 'project' | 'session';
  readonly provider?: string;
  readonly key: string;
}

export interface ClientSubmitSkillInput {
  readonly target: ClientSubmitSkillTarget;
  readonly evidence: string;
}

export interface ClientSubmitInput {
  /** 'steer' and 'redirect' additionally require targetRunId. */
  readonly delivery?: 'immediate' | 'after_turn' | 'steer' | 'redirect';
  readonly sessionId: string;
  readonly inputId: string;
  readonly text: string;
  /** The only Run a 'steer' or 'redirect' delivery may act on. */
  readonly targetRunId?: string;
  /**
   * Image/file/video references anchored by the prompt (@path syntax,
   * clipboard, drag-drop). Part of the input's intent: resubmitting the same
   * inputId with a different artifact set is a conflict.
   */
  readonly inputArtifacts?: readonly KodaXInputArtifact[];
  /**
   * An input that carries these starts a Run of its own: it is not merged with
   * other queued inputs, and it cannot steer a Run that already has its limits.
   * Part of the input's intent, as its artifacts are.
   */
  readonly runOptions?: ClientRunOptions;
  /**
   * Structured exact Skill invocation bound to short-lived `skill.resolve`
   * evidence (FEATURE_344). When present, `text` is pure-data arguments and
   * skips slash routing.
   */
  readonly skill?: ClientSubmitSkillInput;
}

/** Identity of an accepted input in the current Host, not a completion receipt. */
export interface ClientInputAcceptance {
  /** Retained queued intent whose consumption needs a fresh explicit Main binding. */
  readonly admissionError?: ClientInputAdmissionError;
  /**
   * 'submitted' is saved in the conversation context (does not prove the
   * Provider received it); 'queued' waits for its slot; 'withdrawn' was
   * taken back by the user; 'dropped' means the target Run settled before
   * delivery — the text never entered the context, so resubmit with a new ID.
   */
  readonly state: 'submitted' | 'queued' | 'withdrawn' | 'dropped';
  readonly sessionId: string;
  readonly inputId: string;
  readonly runId?: string;
}

export interface ClientQueuedInput {
  readonly admissionError?: ClientInputAdmissionError;
  readonly inputId: string;
  /** Bounded display preview; withdraw returns the complete original text. */
  readonly text: string;
  readonly enqueuedAt: number;
  /** As the input was submitted; `immediate` when it named none. */
  readonly delivery: NonNullable<ClientSubmitInput['delivery']>;
}

export interface ClientInputAdmissionError {
  readonly code:
    | 'execution_binding_unavailable'
    | 'execution_binding_rejected'
    | 'execution_binding_changed'
    | 'default_skill_unavailable'
    | 'execution_mode_mismatch'
    | 'ephemeral_context_unsupported'
    | 'ephemeral_media_unsupported';
  readonly message: string;
}

/** User-explainable lifecycle facts; accepting a Stop never implies them. */
export interface ClientRunTerminal {
  readonly revision: number;
  readonly kind: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly code: string;
  /** Execution settlement and confirmed tool effects are separate facts. */
  readonly effectOutcome: 'none' | 'known' | 'unknown';
  readonly message?: string;
  readonly failureKind?: string;
}

export interface ClientRunStatus {
  /** Last actual assembly; absent before execution and on older Hosts. */
  readonly effectiveConfig?: import('./execution-profile-contract.js').KodaXEffectiveTaskConfig;
  /** Actual Run work surface, distinct from the Session's selected value. */
  readonly workMode?: KodaXWorkMode;
  readonly failureDetail?: ClientRunFailureDetail;
  readonly terminal?: ClientRunTerminal;
  readonly runId: string;
  readonly sessionId: string;
  readonly phase: string;
  readonly startedAt?: string;
  readonly error?: string;
  readonly stop?: {
    readonly requestedAt: string;
    readonly state: string;
    readonly outcome: string;
    readonly reason: string;
    readonly resolvedAt?: string;
  };
}

/** Stop acceptance is distinct from the Run's real terminal outcome. */
export interface ClientRunStopReceipt {
  readonly runId: string;
  readonly sessionId: string;
  /** True only when this call durably created the Stop request. */
  readonly accepted: boolean;
  readonly state: string;
  readonly outcome: string;
  readonly phase: string;
}

export interface ClientSessionSettingsSnapshot {
  readonly revision: number;
  readonly value: ClientSessionSettings;
  /** Host fact: work mode is fixed after first admission or inherited conversation history. */
  readonly workModeLocked?: boolean;
}

export interface ClientSessionCancelInput {
  readonly sessionId: string;
  readonly expectedRunId: string;
  readonly requestId: string;
}

export interface ClientSessionCancelReceipt extends ClientSessionCancelInput {
  readonly frontier: number;
  readonly receipts: readonly ClientRunStopReceipt[];
}

export interface ClientToolInvocationInput {
  readonly sessionId: string;
  readonly inputId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly rawInput: string;
}

/** Safe execution failure facts shared by read and terminal outcomes. */
export interface ClientRunFailureDetail {
  readonly failureKind: string;
  readonly stage: string;
  /** Stable KodaX code, including local failures despite the historical field name. */
  readonly providerErrorCode: string;
  readonly safeMessage: string;
  readonly skillName?: string;
  /**
   * The same Provider content rejection also ended the previous Run of this Session, so its
   * history is the likely cause. Offer `sessions.recoverSession`; the Host changes nothing itself.
   */
  readonly historyRejected?: boolean;
}

/**
 * Terminal facts of one Run. `result` is present only for settled runs the
 * Host could observe; `phase: 'unknown'` means settlement could not be
 * confirmed, even on a healthy connection. Preserve error; transport failures
 * reject separately. Unknown is never success or cancellation.
 */
export interface ClientRunOutcome {
  readonly failureDetail?: ClientRunFailureDetail;
  readonly terminal?: ClientRunTerminal;
  readonly stop?: ClientRunStatus['stop'];
  readonly runId: string;
  readonly sessionId: string;
  readonly phase: string;
  readonly result?: KodaXResult;
  readonly error?: string;
}

/** Facts of one concrete operation awaiting an approval decision. */
export interface ClientPermissionInteractionOptions {
  /** Complete finalized plan for exit_plan_mode approval; never a truncated input preview. */
  readonly plan?: string;
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly reason?: string;
  /** Present when one or more extension `tool:before` handlers asked for this approval. */
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  readonly risk?: 'low' | 'medium' | 'high';
  readonly inputPreview?: string;
  /** What a file tool would change, worked out before asking. Absent when it changes no file or would refuse. */
  readonly diff?: ProposedFileChange;
  readonly executionCwd?: string;
  /** Opaque pending-request-local ids; return one unchanged to widen a decision. */
  readonly grantSuggestions?: readonly {
    readonly id: string;
    readonly kind: 'session' | 'persistent';
    readonly label: string;
  }[];
}

export interface ClientHandoffInteractionOptions {
  readonly reason: string;
  readonly instructions?: string;
  readonly category?: string;
  readonly target?: string;
}

/**
 * One pending answer the Host is waiting for. `kind` selects both the typed
 * payload and the typed response this request accepts.
 */
export type ClientInteraction =
  | ClientInteractionBase & { readonly kind: 'question'; readonly options: AskUserQuestionOptions; readonly expiresAt?: string }
  | ClientInteractionBase & { readonly kind: 'question_multi'; readonly options: AskUserMultiOptions; readonly expiresAt?: string }
  | ClientInteractionBase & { readonly kind: 'question_input'; readonly options: { readonly question: string; readonly default?: string }; readonly expiresAt?: string }
  | ClientInteractionBase & { readonly kind: 'permission'; readonly options: ClientPermissionInteractionOptions; readonly expiresAt?: string }
  | ClientInteractionBase & { readonly kind: 'handoff'; readonly options: ClientHandoffInteractionOptions; readonly expiresAt?: string };

interface ClientInteractionBase {
  readonly requestId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly createdAt: string;
}

/** Typed answer for one pending interaction; kinds must match the request. */
export type ClientInteractionResponse =
  | { readonly kind: 'question'; readonly answer: AskUserAnswer }
  | { readonly kind: 'question_multi'; readonly answers: Readonly<Record<string, AskUserAnswer>> }
  | { readonly kind: 'question_input'; readonly text: string }
  | { readonly kind: 'permission'; readonly decision: ClientPermissionDecision }
  | {
    readonly kind: 'handoff';
    readonly status: 'completed' | 'cancelled' | 'failed';
    readonly note?: string;
    readonly inputArtifacts?: readonly KodaXInputArtifact[];
  }
  | { readonly kind: 'skip'; readonly reason?: 'non_interactive' }
  /** Legacy question-dialog dismissal: treated as skip. Permission cancellation remains a rejection. */
  | { readonly kind: 'cancel'; readonly reason?: string };

export type ClientPermissionDecision =
  | { readonly type: 'allow_once' }
  | { readonly type: 'allow_session'; readonly suggestionId: string }
  | { readonly type: 'allow_always'; readonly suggestionId: string }
  | { readonly type: 'reject'; readonly reason?: string };

/** First valid answer wins; every other case is explicitly not accepted. */
export interface ClientInteractionResult {
  readonly requestId: string;
  readonly accepted: boolean;
  /** 'already_resolved' covers late, duplicate, cancelled, expired and unknown targets. */
  readonly status: 'answered' | 'unanswered' | 'dismissed' | 'already_resolved';
}

export interface ClientPermissionGrant {
  readonly id: string;
  /** Host-recorded Session scope. Absence alone does not imply a global grant. */
  readonly sessionId?: string;
  readonly label?: string;
  readonly persistence?: 'session' | 'persistent';
}

export interface ClientPermissionGrants {
  readonly revision: number;
  readonly grants: readonly ClientPermissionGrant[];
}

export interface ClientSessionSettings {
  /** Host-owned plan-mode default; an explicit Session effort takes precedence. */
  readonly planModeEffort?: string;
  readonly repoIntelligenceMode?: 'auto' | 'off' | 'light' | 'full';
  readonly repoIntelligenceTrace?: boolean;
  /** Shared manual/automatic summary policy, independent of main-turn effort. */
  readonly compactionReasoning?: boolean | { readonly effort: string };
  readonly provider?: string;
  readonly model?: string;
  /** Selected effort inherited by the built-in root; wire aliases/rejections do not rewrite it. */
  readonly effort?: string;
  readonly thinking?: boolean;
  readonly reasoningMode?: 'off' | 'auto' | 'quick' | 'balanced' | 'deep';
  readonly permissionMode?: 'plan' | 'accept-edits' | 'auto' | 'full-access';
  /** `sa` and `amaw` are deprecated inputs; the Host runs AMA for both. */
  readonly agentMode?: 'ama' | 'sa' | 'amaw';
  /** The work surface. Fixed once the Session has history. */
  readonly workMode?: KodaXWorkMode;
  /** How that surface reaches tools: one call at a time, beside a script, or only through one. Selectable while idle. */
  readonly toolMode?: KodaXToolMode;
  readonly autoModeClassifierModel?: string;
  readonly compactionTriggerPercent?: number;
  readonly compactionTriggerTokens?: number;
  /** Per-run iteration fuse; unset falls back to the engine default. */
  readonly maxIter?: number;
}

export type ClientSessionSettingsPatch = {
  readonly [Key in keyof ClientSessionSettings]?: ClientSessionSettings[Key] | null;
};

export interface ClientConfig {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly planModeEffort?: string;
  readonly thinking?: boolean;
  readonly reasoningMode?: ClientSessionSettings['reasoningMode'];
  readonly permissionMode?: ClientSessionSettings['permissionMode'];
  readonly agentMode?: ClientSessionSettings['agentMode'];
  readonly locale?: string;
  readonly providerModels?: Record<string, string[]>;
  readonly providerModelTiers?: Record<string, { readonly fast?: string; readonly deep?: string }>;
  readonly extensions?: string[];
  readonly fallbackProviders?: string[];
  readonly repoIntelligenceMode?: 'auto' | 'off' | 'light' | 'full';
  readonly repoIntelligenceTrace?: boolean;
  readonly stallLog?: boolean;
  readonly fastProvider?: string;
  readonly fastModel?: string;
  readonly deepProvider?: string;
  readonly deepModel?: string;
  readonly maxOutputTokens?: number;
  readonly disablePromptCache?: boolean;
  readonly cacheWarming?: 'off' | 'run' | 'idle';
  readonly nextStepSuggestion?: boolean;
  readonly autoTitle?: boolean;
  readonly lsp?: boolean;
  readonly lspAutoDownload?: boolean;
  readonly acpLogLevel?: string;
  readonly sessionRetentionDays?: number;
  readonly repoIntelligence?: {
    readonly toolWaitMs?: number;
    readonly workerTimeoutMs?: number;
    readonly workerOldSpaceMb?: number;
    readonly storageDir?: string;
  };
  readonly workflow?: {
    readonly maxConcurrency?: number;
    readonly maxAgents?: number;
    /** Output tokens; 0 sets no limit. */
    readonly tokenBudget?: number;
  };
}

export interface ClientEffectiveConfigValue<T> {
  readonly value: T;
  readonly source: 'runtime_override' | 'environment' | 'persisted' | 'unset';
  readonly applied: boolean;
}

export interface ClientEffectiveExecutionConfig {
  readonly stallLog: ClientEffectiveConfigValue<boolean>;
  readonly fallbackProviders: ClientEffectiveConfigValue<readonly string[]>;
  readonly maxOutputTokens?: ClientEffectiveConfigValue<number | undefined>;
  readonly disablePromptCache?: ClientEffectiveConfigValue<boolean | undefined>;
  readonly cacheWarming?: ClientEffectiveConfigValue<'off' | 'run' | 'idle' | undefined>;
  readonly nextStepSuggestion?: ClientEffectiveConfigValue<boolean | undefined>;
  readonly autoTitle?: ClientEffectiveConfigValue<boolean | undefined>;
  readonly lsp?: ClientEffectiveConfigValue<boolean | undefined>;
  /** Saved defaults take effect at this boundary; Session overrides retain their own lifecycle. */
  readonly application?: Readonly<Partial<Record<keyof ClientConfig, 'immediate' | 'next_run' | 'restart' | 'extension_reload'>>>;
}

/** MCP configuration only; executable connections and callbacks stay in the Host. */
export interface ClientMcpServerConfig {
  readonly type?: 'stdio' | 'sse' | 'streamable-http' | 'http';
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly connect?: 'lazy' | 'prewarm' | 'disabled';
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Exact tool names to expose; omitted means every tool the server lists. */
  readonly enabledTools?: string[];
  /** Exact tool names to hide and refuse; applied after enabledTools. */
  readonly disabledTools?: string[];
  readonly auth?: {
    readonly type: 'oauth2';
    readonly clientId?: string;
    readonly authorizationUrl?: string;
    readonly tokenUrl?: string;
    readonly scopes?: readonly string[];
    readonly redirectPort?: number;
  };
}

export interface ClientMcpServerStatus {
  readonly serverId: string;
  readonly config: ClientMcpServerConfig;
  readonly connect: 'lazy' | 'prewarm' | 'disabled';
  readonly status: 'idle' | 'connecting' | 'ready' | 'error' | 'disabled';
  readonly tools: number;
  readonly resources: number;
  readonly prompts: number;
  readonly dirty: boolean;
  readonly resolvedTransport?: string;
  readonly cachedAt?: string;
  readonly lastError?: string;
}

export type ClientWorkflowStartSource =
  | { readonly kind: 'inline'; readonly manifest: unknown; readonly source: string }
  | { readonly kind: 'request'; readonly request: string }
  | { readonly kind: 'name'; readonly name: string };

/**
 * FEATURE_298 T22 — serializable process metadata for a declarative start.
 * Mirrors the run-graph WorkflowRunProcessMetadata the Host attaches to the
 * minted run, so saved/rerun lineage (savedWorkflowName, sourceRunId, …)
 * survives the client→Host boundary.
 */
export interface ClientWorkflowStartMetadata {
  readonly displayName?: string;
  readonly goal?: string;
  readonly source?: 'command' | 'review' | 'sdk' | 'capsule' | 'extension' | 'automation';
  readonly savedWorkflowName?: string;
  readonly sourceRunId?: string;
  readonly sourceWorkflowName?: string;
  readonly revisionOf?: string;
  readonly resumedFromRunId?: string;
  readonly hostMetadata?: Readonly<Record<string, string>>;
}

export interface ClientWorkflowStartInput {
  readonly sessionId?: string;
  readonly projectRoot: string;
  readonly source: ClientWorkflowStartSource;
  readonly args?: unknown;
  readonly provider?: string;
  readonly model?: string;
  readonly metadata?: ClientWorkflowStartMetadata;
}

export type ClientWorkflowStartResult =
  | { readonly kind: 'declined'; readonly reason: string }
  | { readonly kind: 'started'; readonly runId: string };

export type ClientWorkflowProcess = import('@kodax-ai/agent').WorkflowProcessSnapshot;
export type ClientWorkflowEvent = import('@kodax-ai/agent').WorkflowProcessEvent;

export interface ClientWorkflowRun {
  readonly runId: string;
  readonly workflowName: string;
  readonly status: import('@kodax-ai/agent').ManagedWorkflowStatus;
  readonly totalSpawned: number;
  readonly eventCount: number;
  readonly runDir: string;
  readonly endedAt?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly displayName?: string;
  readonly resultSummary?: string;
  readonly error?: string;
}

/** Read-only Auto review facts; changing permissions still uses Session settings. */
export interface ClientAutoModeStats {
  readonly classifierHealth: 'healthy' | 'degraded';
  readonly classifierModel?: string;
  readonly denials: import('./guardrails/auto-mode/denial-tracker.js').DenialTracker;
  readonly breaker: import('./guardrails/auto-mode/circuit-breaker.js').CircuitBreaker;
}
