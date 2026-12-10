import type { KodaXMessage } from '@kodax-ai/coding';
import type {
  RuntimeCredentialBinding,
  RuntimeCredentialService,
  RuntimeExecutionAuthorization,
  RuntimeExecutionBindingService,
  RuntimeExecutionBindingSnapshot,
  RuntimeExecutionProfile,
  RuntimeHostToolService,
} from '../client-host-authorization.js';
import type { ProductExecutionContext } from '../product-execution-authorization.js';
import type { RuntimeRequester } from '../requester-identity.js';
import type { RuntimeAgentBindingService } from '../runtime-agent-binding.js';
import type { RuntimeBuildIdentity } from '../runtime-build-identity.js';
import type { RuntimeClientInfo, RuntimeDaemonClientType } from '../runtime-client-info.js';
import type { RuntimeInvocationService } from '../runtime-invocations.js';
import type { RuntimeMemoryService } from '../runtime-memory.js';
import type { RuntimePermissionMatcher } from '../runtime-permission-scope.js';
import type { RuntimeProductCommandService } from '../runtime-product-commands.js';
import type { InstalledAgent } from '../session-agent.js';
import type { SessionViewObserveOptions } from '../session-view.js';
import type { SessionWake } from '../session-wake.js';
import type {
  ReplRuntimeConfigPatch,
  RuntimeConfigPatchKey,
  RuntimeEventFilterFields,
  RuntimeEventPayloadDefaults,
} from './internal-types.js';
import type {
  AgentArtifactPolicy,
  AgentCredentialBroker,
  AgentDataClassification,
  AgentDetail,
  AgentDispatchContext,
  AgentDispatchPolicy,
  AgentEvent,
  AgentExecutionKind,
  AgentExecutorFactory,
  AgentFollowupResult,
  AgentOutput,
  AgentPreflightInput,
  AgentPreflightResult,
  AgentRegistrationService,
  AgentSpawnInput,
  AgentTreeSnapshot,
  AgentTurnRef,
  DispatchableAgentListing,
  DispatchableAgentListOptions,
  DispatchableAgentQuery,
  KodaXCompactMemorySeed,
  KodaXExtensionSessionRecord,
  KodaXGoalState,
  KodaXSessionHistoryHit,
  McpServerConfig,
  McpServerStatus,
  McpServerToolList,
  SkillMetadata,
  WorkflowProcessEvent,
  WorkflowProcessSnapshot,
} from '@kodax-ai/agent';
import type {
  AutoModeDecisionDiagnostics,
  AutoModeStats,
  ExecPolicyRuleInput,
  ExtensionRuntimeDiagnostics,
  KodaXActivityEventMeta,
  KodaXCompactionEndResult,
  KodaXContextCompactionFinishedEvent,
  KodaXContextIdentity,
  KodaXContextOptions,
  KodaXCustomProviderConfig,
  KodaXEvents,
  KodaXExecutionFailure,
  KodaXImageInputArtifact,
  KodaXInputArtifact,
  KodaXInputArtifactSource,
  KodaXLiveEventMeta,
  KodaXManagedTaskStatusEvent,
  KodaXOptions,
  KodaXOutputSegmentProjection,
  KodaXOutputSegmentStarted,
  KodaXPromptCacheDiagnosticEvent,
  KodaXReasoningMode,
  KodaXResult,
  KodaXSessionScheduleInfo,
  KodaXShellExecutionContract,
  KodaXSkillInvocationErrorCode,
  KodaXToolEventMeta,
  KodaXToolSandboxObservationUpdate,
  KodaXTurnCompletedEvent,
  KodaXTurnFailedEvent,
  KodaXTurnStartedEvent,
  KodaXVideoInputArtifact,
  LoadedExtensionDiagnostic,
  ManagedWorkflowSnapshot,
  ProposedFileChange,
  RuntimeCompactionSkippedEvent,
  RuntimeContextBudgetSnapshot,
  RuntimeToolExposurePlan,
  WorkflowRunProcessMetadata,
} from '@kodax-ai/coding';
import type {
  ClientCapabilityProbeResult,
  ClientCreateSessionInput,
  ClientHandoffInteractionOptions,
  ClientHistoryPage,
  ClientHistoryReadOptions,
  ClientHistorySearchInput,
  ClientHistorySearchResult,
  ClientHistoryTurnResolution,
  ClientHistoryTurnSelector,
  ClientHistoryTurnTarget,
  ClientInputAcceptance,
  ClientInteraction,
  ClientInteractionResponse,
  ClientInteractionResult,
  ClientItemContent,
  ClientItemReadOptions,
  ClientLineageSummary,
  ClientModelSelection,
  ClientObservation,
  ClientPromoteSessionInput,
  ClientProviderInfo,
  ClientReadOptions,
  ClientSession,
  ClientSessionFilter,
  ClientSessionPolicy,
  ClientSessionPromotionResult,
  ClientSessionSummary,
  ClientSessionView,
  ClientStartupProgress,
  ClientSubmitInput,
} from '@kodax-ai/coding/client-contract';
import type {
  CompactSessionResult,
  FullTranscriptSessionData,
  CommandInfo as ReplCommandInfo,
  SessionConversationHistoryData,
  SessionConversationHistoryEntry,
  SessionConversationHistoryIssue,
  SessionConversationHistoryStatus,
  SessionTranscriptEntry,
} from '@kodax-ai/host/headless';
import type { KodaXContextOverflowFacts } from '@kodax-ai/llm';

export type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';

export type {
  RuntimeCredentialRequest,
  RuntimeCredentialBroker,
  RuntimeCredentialBinding,
  RuntimeScopedCredentialTarget,
  RuntimeScopedCredentialPurpose,
  RuntimeScopedCredentialRequest,
  RuntimeScopedCredentialBroker,
  RuntimeCredentialLease,
  RuntimeCredentialService,
  RuntimeHostToolDescriptor,
  RuntimeHostToolInvocation,
  RuntimeHostToolResult,
  RuntimeHostToolHandler,
  RuntimeHostToolLease,
  RuntimeHostToolInvocationStatus,
  RuntimeHostToolService,
} from '../client-host-authorization.js';

export type { RuntimeExecutionAuthorization } from '../client-host-authorization.js';

export type { RuntimeBuildIdentity } from '../runtime-build-identity.js';

export type { ClientHistoryTurnSelector, ClientHistoryTurnResolution } from '@kodax-ai/coding/client-contract';

export type {
  RuntimeExactCallPermissionMatcher,
  RuntimeExactCommandPermissionMatcher,
  RuntimeExactPathPermissionMatcher,
  RuntimePermissionHostPlatform,
  RuntimePermissionMatcher,
} from "../runtime-permission-scope.js";

export type { RuntimeInvocationService } from "../runtime-invocations.js";

export type {
  RuntimeMemoryService,
} from "../runtime-memory.js";

export type {
  RuntimeDaemonShutdownVerification,
  RuntimeDaemonShutdownVerificationInput,
  RuntimeDaemonShutdownVerificationOwner,
} from "../runtime-daemon/shutdown-verifier.js";

export type {
  RuntimeAgentBindingService,
  RuntimeAgentOwnerSession,
  RuntimeBoundDefaultAgent,
  RuntimeBoundLocalAgent,
  RuntimeDefaultAgentStartInput,
  RuntimeEffectiveSkillRef,
  RuntimeExecutionToolPolicy,
  RuntimeLocalAgentStartInput,
  RuntimeResolvedLocalAgent,
  RuntimeUserMarkdownAgentRef,
  RuntimeWorkspaceBinding,
} from "../runtime-agent-binding.js";

export type { RuntimeDaemonEndpoint } from "../runtime-daemon/transport.js";

export type {
  KodaXPromptCacheDiagnosticEvent,
  RuntimeContextBudgetSnapshot,
  RuntimeToolExposurePlan,
} from "@kodax-ai/coding";

export type { RuntimeClientInfo, RuntimeDaemonClientType } from '../runtime-client-info.js';

export type {
  KodaXMessage,
  KodaXResult,
  KodaXEvents,
  SessionTranscriptEntry,
};

export type KodaXRuntimeMode = "embedded" | "daemon";

export type KodaXRuntimeIsolation = "inline" | "process";

export interface RuntimeOwnerPolicyState {
  readonly mode: "daemon" | "inline";
  readonly revision: number;
  readonly updatedAt: string;
}

export interface RuntimeOwnerIdentity {
  readonly runtimeId: string;
  readonly pid: number;
  readonly createdAt: string;
  readonly kind?: "daemon" | "inline";
  /** OS-issued identity used to distinguish a live owner from PID reuse. */
  readonly processStartIdentity?: string;
  readonly processContainment?: "windows-job";
  readonly supervisorPid?: number;
  /** OS-issued identity used to distinguish the original supervisor from PID reuse. */
  readonly supervisorProcessStartIdentity?: string;
  readonly windowsJobName?: string;
  readonly windowsBootIdentity?: string;
}

export interface RuntimeOwnerState {
  readonly profile: string;
  readonly policy: RuntimeOwnerPolicyState;
  readonly ownerStatus: "unowned" | "owned" | "unreadable";
  readonly owner: RuntimeOwnerIdentity | null;
}

export interface RuntimeIdentity {
  readonly runtimeId: string;
  readonly mode: KodaXRuntimeMode;
  /**
   * @deprecated Host directory name kept on the wire because older clients check it on connect.
   * A current Host always reports `default`; a Host started by an older client may report its own
   * profile. One Host serves each KODAX_HOME (ADR-075), so this never selects or isolates a Host.
   */
  readonly profile: string;
  readonly startedAt: string;
  readonly version: string;
  /** Frozen installation identity for the local launcher; not a UI capability version. */
  readonly build?: RuntimeBuildIdentity;
  readonly isolation?: KodaXRuntimeIsolation;
}

/**
 * A read-only connection observation. Display metadata remains client-supplied
 * and must not authorize work ownership, destructive actions, or process control.
 */
export interface RuntimeDaemonClientSnapshot {
  /** Opaque daemon-generated identity for this connection; changes after reconnect. */
  readonly daemonConnectionId: string;
  /** Daemon-authenticated connection's claimed instance identity; not proof of destructive work ownership. */
  readonly principalId: string;
  readonly name?: string;
  readonly title?: string;
  readonly version?: string;
  readonly clientType: RuntimeDaemonClientType;
  readonly connectedAt: string;
}

export interface RuntimeClientCapabilities {
  readonly richEvents?: boolean;
  readonly permissionPrompts?: boolean;
  readonly configAdmin?: boolean;
  readonly commandCatalog?: boolean;
  readonly skillCatalog?: boolean;
  readonly artifactUpload?: boolean;
  readonly contextDiagnostics?: boolean;
}

export type RuntimeGrantedScope =
  | "session:observe"
  | "session:write"
  | "run:control"
  | "interaction:respond"
  | "permission:respond"
  | "permission:grant-admin"
  | "integration:admin"
  | "workflow:control"
  | "artifact:write"
  | "agent:control"
  | "credential:register"
  | "host-tool:register"
  | "execution:register"
  | "owner:admin"
  | "daemon:admin";

export interface RuntimeExternalAgentsOptions {
  readonly factories: readonly AgentExecutorFactory[];
  readonly policy: AgentDispatchPolicy;
  readonly credentialBroker?: AgentCredentialBroker;
  /** Authorizes an executor before it materializes any remote artifact. Defaults to deny. */
  readonly artifactPolicy?: AgentArtifactPolicy;
  /** Default host-derived context for Worker tools; run.start may override it. */
  readonly defaultContext?: AgentDispatchContext;
}

/** @internal Host assembly and isolated core fixtures; never exported by the SDK entry. */
export interface CreateKodaXHostRuntimeOptions {
  /** Local startup observations; callback work is not awaited and cannot change readiness. */
  readonly onStartupProgress?: (progress: ClientStartupProgress) => void | Promise<void>;
  /** Retained only for existing internal core fixtures. */
  readonly mode?: "embedded";
  /** Base directory that owns `.kodax`, matching CLI `--home`; not the `.kodax` directory used by `KODAX_HOME`. */
  readonly homeDir?: string;
  readonly sessionsDir?: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  /** Fail-closed permission deadline in milliseconds; 0 disables it. Defaults to thirty minutes. */
  readonly permissionTimeoutMs?: number;
  /** Ordinary-question deadline in milliseconds; 0 (default) waits indefinitely. Expiry returns unanswered. */
  readonly userInputTimeoutMs?: number;
  readonly clientInfo?: RuntimeClientInfo;
  readonly capabilities?: RuntimeClientCapabilities;
  /** Internal engine test hook for Exec Policy inputs. */
  readonly execPolicy?: RuntimeExecPolicyOptions;
  /** Internal engine test hook for Auto reviewer layers. */
  readonly autoReview?: RuntimeAutoReviewOptions;
  /** Daemon slot this Host serves; defaults to the canonical slot. Only test Hosts stand in for a legacy slot (ADR-075). */
  readonly profile?: string;
  readonly sharedDaemonHost?: boolean;
  readonly daemonHostRuntimeId?: string;
  /** The KodaX data root this runtime keeps its state in. Takes precedence over the `.kodax` of `homeDir`. */
  readonly configHome?: string;
  readonly externalAgents?: RuntimeExternalAgentsOptions;
  /** The only tools any Run on this Host may use, asked again for each Run. Undefined leaves them unlimited. */
  readonly hostToolCeiling?: () => readonly string[] | undefined;
}

export interface RuntimeExecPolicyOptions {
  readonly adminRules?: readonly ExecPolicyRuleInput[];
  /** Canonical project roots whose local `.kodax/exec-policy.jsonc` may load. */
  readonly trustedProjectRoots?: readonly string[];
}

export interface RuntimeAutoReviewOptions {
  /** Highest-priority reviewer policy; never accepted from config or conversation data. */
  readonly administratorPolicy?: string;
  /** Guidance supplied by the host's selected model/catalog. */
  readonly modelGuidance?: string;
}

export interface RuntimeConnectionState {
  readonly state: "connected" | "disconnected";
  readonly connectionId: string;
  readonly runtimeEpoch: string;
  readonly code?: string;
  readonly reason?: string;
  readonly reconnectable: boolean;
}

export interface RuntimeConnectionService {
  current(): RuntimeConnectionState;
  subscribe(
    listener: (state: RuntimeConnectionState) => void,
  ): RuntimeSubscription;
}

export interface KodaXRuntime {
  readonly statistics?: import('@kodax-ai/coding/client-contract').ClientStatisticsService;
  readonly lifecycle?: import('@kodax-ai/coding/client-contract').ClientLifecycleService;
  readonly identity: RuntimeIdentity;
  /** Server-advertised facts. Authorization remains defined by grantedScopes. */
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly grantedScopes?: readonly RuntimeGrantedScope[];
  readonly sessions: RuntimeSessionService;
  readonly runs: RuntimeRunService;
  readonly events: RuntimeEventService;
  readonly permissions: RuntimePermissionService;
  readonly userInputs: RuntimeUserInputService;
  /** Typed Interaction surface: precise request ids, first valid answer wins. */
  readonly interactions: RuntimeInteractionService;
  readonly credentials: RuntimeCredentialService;
  readonly executionBindings: RuntimeExecutionBindingService;
  readonly hostTools: RuntimeHostToolService;
  readonly workflows: RuntimeWorkflowService;
  readonly memory: RuntimeMemoryService;
  /** FEATURE_298 T37 — trusted Skill/command preparation lives Host-side. */
  readonly invocations: RuntimeInvocationService & RuntimeProductCommandService;
  readonly config: RuntimeConfigService;
  readonly catalog: RuntimeCatalogService;
  readonly mcp: RuntimeMcpService;
  readonly artifacts: RuntimeArtifactService;
  readonly status: RuntimeStatusService;
  /** Present on daemon facades; emits disconnects without waiting for polling. */
  readonly connection?: RuntimeConnectionService;
  /** Present on daemon facades; the embedded Host's owner closes instead. */
  readonly daemon?: RuntimeDaemonManagementService;
  readonly admin: RuntimeAdminService;
  readonly agents: RuntimeAgentService;
  /**
   * Release this facade. Inline closes its private Runtime and daemon mode
   * only detaches this client.
   */
  close(): Promise<void>;
}

export interface RuntimeAdminService {
  readonly agentRegistrations: AgentRegistrationService;
}

export interface RuntimeAgentService {
  readonly enabled: boolean;
  /** Present when this facade owns an embedded execution substrate. */
  readonly execution?: RuntimeAgentBindingService;
  /**
   * Whom an external Agent checks the children of this Session as, both before
   * one starts and when its task does. Present on an embedded runtime.
   */
  readonly sessionContext?: (sessionId: string) => AgentDispatchContext;
  listDispatchable(
    query: DispatchableAgentQuery,
    options?: DispatchableAgentListOptions,
  ): Promise<readonly DispatchableAgentListing[]>;
  describe(
    agentId: string,
    query: DispatchableAgentQuery,
  ): Promise<DispatchableAgentListing | undefined>;
  preflight(input: AgentPreflightInput): Promise<AgentPreflightResult>;
  tree(sessionId: string): Promise<AgentTreeSnapshot>;
  detail(sessionId: string, actorPath: string): Promise<AgentDetail>;
  spawn(
    sessionId: string,
    input: AgentSpawnInput,
    options?: RuntimeAgentOperationOptions,
  ): Promise<AgentTurnRef>;
  send(
    sessionId: string,
    actorPath: string,
    content: string,
    classification?: AgentDataClassification,
    /** Names this delivery. Sending it again delivers nothing more. */
    requestId?: string,
  ): Promise<void>;
  followup(
    sessionId: string,
    actorPath: string,
    objective: string,
    options?: RuntimeAgentFollowupOptions,
  ): Promise<AgentFollowupResult>;
  interrupt(
    sessionId: string,
    actorPath: string,
    reason?: string,
    /** Interrupts only this turn. Once it has ended, nothing happens. */
    turnId?: string,
  ): Promise<void>;
  output(
    sessionId: string,
    actorPath: string,
    turnId?: string,
  ): Promise<AgentOutput>;
  events(
    sessionId: string,
    afterSequence?: number,
  ): Promise<readonly AgentEvent[]>;
  wait(
    sessionId: string,
    afterSequence?: number,
    timeoutMs?: number,
    options?: Readonly<Pick<RuntimeReadOptions, "signal">>,
  ): Promise<AgentEvent | undefined>;
}

export type RuntimeConfigPatch = {
  [K in RuntimeConfigPatchKey]?: ReplRuntimeConfigPatch[K] | null;
};

export interface RuntimeConfigReloadResult {
  readonly ok: true;
  readonly config: unknown;
}

export type RuntimeEffectiveConfigSource =
  | "runtime_override"
  | "environment"
  | "persisted"
  | "unset";

export interface RuntimeEffectiveConfigEntry {
  readonly present: boolean;
  readonly applied: boolean;
  readonly source: RuntimeEffectiveConfigSource;
  readonly priority: number;
  readonly value?: unknown;
}

export interface RuntimeEffectiveCredentialEntry {
  readonly present: boolean;
  readonly source: "environment" | "unset";
}

export interface RuntimeEffectiveConfigSnapshot {
  readonly application?: import('@kodax-ai/coding/client-contract').ClientEffectiveExecutionConfig['application'];
  readonly schemaVersion: 1;
  readonly capturedAt: string;
  readonly persistedConfig: {
    readonly state: "loaded" | "missing" | "invalid";
  };
  readonly entries: Readonly<Record<string, RuntimeEffectiveConfigEntry>>;
  /** Credential values are deliberately never included. */
  readonly credentials: Readonly<Record<string, RuntimeEffectiveCredentialEntry>>;
}

export interface RuntimeConfigService {
  read(): Promise<unknown>;
  readEffective(): Promise<RuntimeEffectiveConfigSnapshot>;
  /** With `expectedRevision`, fails with a stale-revision conflict unless the saved configuration still has it. */
  patch(patch: RuntimeConfigPatch, options?: { readonly expectedRevision?: string }): Promise<unknown>;
  reload(): Promise<RuntimeConfigReloadResult>;
}

export interface RuntimeModelListFilter {
  readonly provider?: string;
}

export interface RuntimeCommandResolveInput {
  readonly name: string;
  readonly projectRoot?: string;
}

export interface RuntimeCommandInfo {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly source: ReplCommandInfo["source"];
  readonly usage?: string;
  readonly argumentHint?: string;
  readonly location?: ReplCommandInfo["location"];
  readonly path?: string;
  readonly userInvocable?: boolean;
  readonly disableModelInvocation?: boolean;
  readonly allowedTools?: string;
  readonly context?: "fork";
  readonly agent?: string;
  readonly model?: string;
}

export interface RuntimeSkillListFilter {
  readonly projectRoot?: string;
  /** @deprecated Every enabled Skill is explicitly user-invocable. */
  readonly userInvocableOnly?: boolean;
}

export interface RuntimeSkillDescribeInput {
  readonly name: string;
  readonly projectRoot?: string;
}

export interface RuntimeSkillFileSummary {
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface RuntimeSkillSummary {
  readonly name: string;
  readonly description: string;
  /** Always true for enabled Skills; retained for wire compatibility. */
  readonly userInvocable: boolean;
  readonly argumentHint?: string;
  readonly path: string;
  readonly source: SkillMetadata["source"];
  /** True when the Skill is hidden from model discovery and the model tool. */
  readonly disableModelInvocation: boolean;
}

export interface RuntimeSkillDescription extends RuntimeSkillSummary {
  readonly content: string;
  readonly skillFilePath: string;
  readonly scripts?: readonly RuntimeSkillFileSummary[];
  readonly references?: readonly RuntimeSkillFileSummary[];
  readonly assets?: readonly RuntimeSkillFileSummary[];
  readonly templates?: readonly RuntimeSkillFileSummary[];
  readonly resources?: readonly RuntimeSkillFileSummary[];
}

export interface RuntimeExtensionReloadResult {
  readonly ok: true;
  readonly active: boolean;
  readonly diagnostics?: ExtensionRuntimeDiagnostics;
}

export interface RuntimeExtensionListResult {
  readonly active: boolean;
  readonly extensions: readonly LoadedExtensionDiagnostic[];
  readonly diagnostics?: ExtensionRuntimeDiagnostics;
}

export interface RuntimeCatalogService {
  inspectRepoIntelligence?(sessionId: string): Promise<import('@kodax-ai/coding/client-contract').ClientRepoIntelligenceHostStatus>;
  prewarmRepoIntelligence?(sessionId: string): Promise<import('@kodax-ai/coding/client-contract').ClientRepoIntelligenceHostStatus>;
  executionTools?(sessionId: string): Promise<readonly import('@kodax-ai/coding/client-contract').KodaXToolVisibilityMeta[]>;
  reasoningEfforts(input: ClientModelSelection): Promise<readonly string[]>;
  probeReasoningEfforts(input: ClientModelSelection & { readonly efforts: readonly string[]; readonly credential?: RuntimeCredentialBinding }): Promise<readonly ClientCapabilityProbeResult[]>;
  forgetCapabilities(input?: { readonly provider?: string; readonly model?: string }): Promise<void>;
  providers(): Promise<readonly ClientProviderInfo[]>;
  models(filter?: RuntimeModelListFilter): Promise<unknown>;
  commands(projectRoot?: string): Promise<readonly RuntimeCommandInfo[]>;
  resolveCommand(
    input: RuntimeCommandResolveInput,
  ): Promise<RuntimeCommandInfo | null>;
  skills(
    filter?: RuntimeSkillListFilter,
  ): Promise<readonly RuntimeSkillSummary[]>;
  describeSkill(
    input: RuntimeSkillDescribeInput,
  ): Promise<RuntimeSkillDescription | null>;
  /** The Agents installed in the Host home: each is one a Session can be created as. */
  agents(): Promise<readonly InstalledAgent[]>;
  customProviders(): Promise<readonly KodaXCustomProviderConfig[]>;
  upsertCustomProvider(
    config: KodaXCustomProviderConfig,
  ): Promise<KodaXCustomProviderConfig>;
  deleteCustomProvider(name: string): Promise<boolean>;
  extensions(): Promise<RuntimeExtensionListResult>;
  reloadExtensions(): Promise<RuntimeExtensionReloadResult>;
}

export interface RuntimeMcpToolListFilter {
  readonly server?: string;
  readonly forceRefresh?: boolean;
}

export interface RuntimeMcpReloadResult {
  readonly ok: true;
  readonly servers: readonly McpServerStatus[];
}

export type RuntimeMcpValidateResult =
  | {
      readonly ok: true;
      readonly config: McpServerConfig;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface RuntimeMcpService {
  status(): Promise<readonly McpServerStatus[]>;
  listServers(): Promise<Record<string, McpServerConfig>>;
  getServer(name: string): Promise<McpServerConfig | undefined>;
  validateServer(
    name: string,
    config: unknown,
  ): Promise<RuntimeMcpValidateResult>;
  upsertServer(name: string, config: McpServerConfig): Promise<McpServerConfig>;
  deleteServer(name: string): Promise<boolean>;
  reloadServers(): Promise<RuntimeMcpReloadResult>;
  listTools(
    filter?: RuntimeMcpToolListFilter,
  ): Promise<readonly McpServerToolList[]>;
}

export type RuntimeArtifactKind = "image" | "file" | "video";

export interface RuntimeCreateArtifactInput {
  readonly kind: RuntimeArtifactKind;
  readonly path: string;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
}

export interface RuntimeArtifact {
  readonly id: string;
  readonly kind: RuntimeArtifactKind;
  readonly path: string;
  readonly sizeBytes: number;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
  readonly createdAt: string;
}

export interface RuntimeArtifactService {
  create(input: RuntimeCreateArtifactInput): Promise<RuntimeArtifact>;
  get(artifactId: string): Promise<RuntimeArtifact | undefined>;
  delete(artifactId: string): Promise<boolean>;
}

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
  /** Replaces the whole policy, for the Runs that start from then on. Absent fields are gone afterwards. */
  updatePolicy(input: { readonly sessionId: string; readonly policy: ClientSessionPolicy }): Promise<RuntimeSession>;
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
  setActiveEntry(
    input: RuntimeSetActiveEntryInput,
  ): Promise<RuntimeSession | null>;
  compact(
    input: RuntimeCompactSessionInput,
  ): Promise<RuntimeCompactSessionResult>;
  archive(sessionId: string): Promise<void>;
  unarchive(sessionId: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
}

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
  | "run_failed"
  | "blocked"
  | "cancelled"
  | "interrupted"
  | "time_limit"
  | "token_limit"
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

export interface RuntimeRunService {
  recover(input: RuntimeRecoverRunInput): Promise<RuntimeRunHandle>;
  pause?(input: RuntimePauseRunInput): Promise<RuntimeRunStatus>;
  resume?(input: RuntimeResumeRunInput): Promise<RuntimeRunHandle>;
  acceptInput(input: ClientSubmitInput & { readonly authorization?: RuntimeExecutionAuthorization }): Promise<ClientInputAcceptance>;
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

export interface RuntimeEventService {
  subscribe(
    filter: RuntimeEventFilter,
    listener: RuntimeEventListener,
  ): RuntimeSubscription;
  /**
   * Calls the listener when the Session list may have changed: a Session was
   * created, archived, restored, deleted or promoted, entered or left recovery,
   * a Run started, changed phase or ended, or an interaction opened or settled.
   * It does not say which, so it tells a listener nothing it could not read.
   * Absent on a runtime that reaches its Host as a client.
   */
  onSessionListChanged?(listener: () => void): RuntimeSubscription;
}

export type RuntimePermissionRisk = "low" | "medium" | "high";

export interface RuntimePermissionScope {
  readonly toolName?: string;
  readonly sessionId?: string;
  /** Runtime-generated concrete matcher. Absent only on legacy 0.7.x grants. */
  readonly matcher?: RuntimePermissionMatcher;
}

export interface RuntimePermissionGrantSuggestion {
  /** Opaque pending-request-local identifier; clients must return it unchanged. */
  readonly id: string;
  readonly kind: "session" | "persistent";
  readonly label: string;
}

export interface RuntimePermissionRequest {
  /** Full finalized plan when the pending operation is exit_plan_mode. */
  readonly plan?: string;
  readonly id: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly reason?: string;
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  readonly risk?: RuntimePermissionRisk;
  readonly inputPreview?: string;
  /** What a file tool would change, worked out before asking. Absent when it changes no file or would refuse. */
  readonly diff?: ProposedFileChange;
  /** Effective directory used to resolve relative tool paths for this run. */
  readonly executionCwd?: string;
  /** Structured Auto[LLM] decision metadata; never includes prompt or response text. */
  readonly autoModeDiagnostics?: AutoModeDecisionDiagnostics;
  readonly grantSuggestions?: readonly RuntimePermissionGrantSuggestion[];
  readonly createdAt: string;
  readonly expiresAt?: string;
}

export interface RuntimePermissionRequestInput {
  readonly plan?: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly reason?: string;
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  readonly risk?: RuntimePermissionRisk;
  readonly inputPreview?: string;
  readonly executionCwd?: string;
  /** Structured Auto[LLM] decision metadata; never includes prompt or response text. */
  readonly autoModeDiagnostics?: AutoModeDecisionDiagnostics;
  readonly expiresAt?: string;
  readonly timeoutMs?: number;
  /**
   * Concrete JSON tool input used by the Runtime to derive an opaque grant
   * candidate. It is neither emitted on Runtime events nor persisted.
   */
  readonly toolInput?: Readonly<Record<string, unknown>>;
}

export type RuntimePermissionDecision =
  | { readonly type: "allow_once" }
  | { readonly type: "allow_session"; readonly suggestionId: string }
  | { readonly type: "allow_always"; readonly suggestionId: string }
  /**
   * @deprecated v2 compatibility input. The Runtime maps this selection to
   * its narrower concrete candidate and never persists the supplied scope.
   */
  | { readonly type: "allow_always"; readonly scope: RuntimePermissionScope }
  | {
      readonly type: "reject";
      readonly reason?: string;
      readonly cause?: "approval_timeout";
    };

export interface RuntimePermissionPromptContext {
  /** Aborted when the Runtime resolves, expires, or rejects the request first. */
  readonly signal: AbortSignal;
}

export type RuntimePermissionPrompt = (
  request: RuntimePermissionRequest,
  context: RuntimePermissionPromptContext,
) => Promise<RuntimePermissionDecision>;

export interface RuntimePermissionPromptResolution {
  readonly requestId: string;
  readonly status: "responded" | "already_resolved";
  readonly decision?: RuntimePermissionDecision;
}

export interface RuntimePermissionFilter {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly toolName?: string;
}

export interface RuntimePermissionRespondOptions {
  readonly runId?: string;
}

export interface RuntimePermissionGrant {
  readonly id: string;
  readonly scope: RuntimePermissionScope;
  readonly createdAt: string;
  readonly persistence?: "session" | "persistent";
  readonly label?: string;
  readonly sourcePermissionId?: string;
}

export interface RuntimePermissionService {
  request(
    input: RuntimePermissionRequestInput,
  ): Promise<RuntimePermissionDecision>;
  listPending(
    filter?: RuntimePermissionFilter,
  ): Promise<readonly RuntimePermissionRequest[]>;
  respond(
    requestId: string,
    decision: RuntimePermissionDecision,
    options?: RuntimePermissionRespondOptions,
  ): Promise<boolean>;
  listGrants(): Promise<
    RuntimeVersionedValue<readonly RuntimePermissionGrant[]>
  >;
  /** Without `expectedRevision` the grant is revoked whatever else changed. */
  revokeGrant(grantId: string, expectedRevision?: number): Promise<boolean>;
}

export type RuntimeUserInputKind = "askUser" | "askUserMulti" | "askUserInput";

export interface RuntimeUserInputRequest {
  readonly id: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly kind: RuntimeUserInputKind;
  readonly options: unknown;
  readonly createdAt: string;
  /** Absent when this request waits indefinitely under Host policy. */
  readonly expiresAt?: string;
}

export interface RuntimeUserInputFilter {
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface RuntimeUserInputResolution {
  readonly requestId: string;
  readonly accepted: boolean;
  readonly status: "answered" | "unanswered" | "dismissed" | "already_resolved";
}

export interface RuntimeUserInputService {
  listPending(
    filter?: RuntimeUserInputFilter,
  ): Promise<readonly RuntimeUserInputRequest[]>;
  respond(
    requestId: string,
    /** An answer, or `{ unanswered: true, reason: 'skipped' | 'non_interactive' }` to skip. */
    answer: unknown,
    options?: { readonly expectedRevision?: number; readonly runId?: string },
  ): Promise<RuntimeUserInputResolution>;
  /** Legacy question dismissal: settles as unanswered/skipped, never stops its Run. */
  dismiss(
    requestId: string,
    options?: { readonly expectedRevision?: number; readonly runId?: string },
  ): Promise<RuntimeUserInputResolution>;
}

/**
 * Typed Interaction surface over the user-input and permission registries
 * (FEATURE_298 T05). The client path works with precise request ids only; no
 * interaction revision or lease is required.
 */
export interface RuntimeInteractionService {
  list(filter?: { readonly sessionId?: string }): Promise<readonly ClientInteraction[]>;
  respond(
    requestId: string,
    response: ClientInteractionResponse,
    /** The client's id for this answer. The same answer sent again under it gets the first result. */
    answerId?: string,
  ): Promise<ClientInteractionResult>;
}

export interface RuntimeWorkflowFilter {
  readonly runId?: string;
  /** Only the workflows this Session started. */
  readonly sessionId?: string;
  readonly activeOnly?: boolean;
  readonly limit?: number;
}

export type RuntimeWorkflowSummary = ManagedWorkflowSnapshot & {
  /** Host process facts; absent on older daemons. */
  readonly updatedAt?: string;
  readonly displayName?: string;
};

export type RuntimeWorkflowSnapshot = WorkflowProcessSnapshot;

export type RuntimeWorkflowListener = (event: WorkflowProcessEvent) => void;

/**
 * FEATURE_298 T22 — serializable start sources. `inline`/`request` travel to
 * the Host verbatim and are validated Host-side (the same gate the run_workflow
 * tool uses); `name` resolves inside the Host against built-ins and the saved
 * workflow directories. Clients never send a prepared module.
 */
export type RuntimeWorkflowStartSource =
  | { readonly kind: "inline"; readonly manifest: unknown; readonly source: string }
  | { readonly kind: "request"; readonly request: string }
  | { readonly kind: "name"; readonly name: string };

export interface RuntimeWorkflowStartInput {
  readonly authorization?: RuntimeExecutionAuthorization;
  /** Select product defaults; omitted low-level calls retain their existing defaults. */
  readonly settingsDefaults?: 'product';
  readonly sessionId?: string;
  /**
   * Names this start in `sessionId`, as an input id does. Starting again under
   * it starts nothing more and answers with the Run the first start began, also
   * after a Host restart. A start of another workflow under it is refused.
   */
  readonly inputId?: string;
  readonly credential?: RuntimeCredentialBinding;
  readonly projectRoot: string;
  readonly source: RuntimeWorkflowStartSource;
  readonly args?: unknown;
  readonly provider?: string;
  readonly model?: string;
  /** FEATURE_298 T22 — serializable run lineage the Host attaches verbatim. */
  readonly metadata?: WorkflowRunProcessMetadata;
}

export type RuntimeWorkflowStartResult =
  | { readonly kind: "declined"; readonly reason: string }
  | { readonly kind: "started"; readonly runId: string };

export interface RuntimeWorkflowService {
  list(
    filter?: RuntimeWorkflowFilter,
  ): Promise<readonly RuntimeWorkflowSummary[]>;
  get(runId: string): Promise<RuntimeWorkflowSnapshot | undefined>;
  subscribe(
    filter: RuntimeWorkflowFilter,
    listener: RuntimeWorkflowListener,
    onError?: (error: unknown) => void,
  ): RuntimeSubscription;
  pause(runId: string): Promise<boolean>;
  resume(runId: string): Promise<boolean>;
  stop(runId: string, options?: { readonly sessionId: string }): Promise<boolean>;
  /** FEATURE_298 T22 — start a workflow on the Host manager. */
  start(input: RuntimeWorkflowStartInput): Promise<RuntimeWorkflowStartResult>;
}

export interface RuntimeStatusSnapshot {
  readonly runtimeId: string;
  readonly mode: KodaXRuntimeMode;
  readonly profile: string;
  readonly startedAt: string;
  readonly sessions: readonly RuntimeSessionSummary[];
  readonly runs: readonly RuntimeRunStatus[];
  readonly pendingPermissions: readonly RuntimePermissionRequest[];
  readonly workflows: readonly RuntimeWorkflowSummary[];
}

export interface RuntimeDaemonPreflight {
  readonly runtimeId: string;
  readonly clientCount: number;
  /** Present only when the daemon advertises daemonClientInventory v1. */
  readonly clients?: readonly RuntimeDaemonClientSnapshot[];
  readonly activeRuns: readonly RuntimeRunStatus[];
  readonly queuedRuns: readonly RuntimeRunStatus[];
  readonly activeWorkflows: readonly RuntimeWorkflowSummary[];
  readonly activeAgentTurns: readonly RuntimeActiveAgentTurn[];
  /** @deprecated Use activeAgentTurns. Alias retained through the 0.7.x line. */
  readonly activeAgentTasks: readonly RuntimeActiveAgentTurn[];
  readonly pendingPermissions: readonly RuntimePermissionRequest[];
  readonly pendingUserInputs: readonly RuntimeUserInputRequest[];
  /** Optional work preserved by idle exit; explicit shutdown cancels/settles it. */
  readonly pendingBackgroundWork?: number;
  readonly blockers: readonly (
    | "connected_clients"
    | "active_runs"
    | "queued_runs"
    | "active_workflows"
    | "active_agent_turns"
    | "active_agent_tasks"
    | "pending_interactions"
  )[];
  readonly canStop: boolean;
}

export interface RuntimeActiveAgentTurn {
  readonly sessionId: string;
  readonly actorPath: string;
  readonly turnId: string;
  readonly kind: AgentExecutionKind;
}

export interface RuntimeIntegrationDiagnostic {
  readonly code: "invalid-config" | "activation-failed" | "watcher-degraded";
  readonly message: string;
  readonly time: string;
}

export interface RuntimeIntegrationDomainStatus {
  readonly domain: "mcp" | "a2a" | "extensions" | "host";
  readonly path: string;
  readonly revision?: string;
  readonly source?: "user" | "legacy-user" | "default";
  readonly lastReloadAt?: string;
  readonly diagnostic?: RuntimeIntegrationDiagnostic;
  readonly watching: boolean;
}

export interface RuntimeIntegrationHealth {
  readonly state: "healthy" | "degraded";
  readonly domains: readonly RuntimeIntegrationDomainStatus[];
}

export interface RuntimeDaemonManagementState {
  readonly runtimeId: string;
  /** Monotonic for logical client, mutation, Runtime event, and preflight state changes. */
  readonly revision: number;
  readonly ownerPolicy: RuntimeOwnerPolicyState;
  readonly owner: RuntimeOwnerIdentity;
  readonly preflight: RuntimeDaemonPreflight;
  /** Optional integrations never make the core daemon unavailable. */
  readonly integrations?: RuntimeIntegrationHealth;
}

export interface RuntimeDaemonManagementService {
  shutdown(): Promise<{ readonly accepted: true }>;
  inspect(): Promise<RuntimeDaemonManagementState>;
  /**
   * Optional integration health without the daemon preflight, so a status
   * panel can poll it cheaply. Requires `integrationConfigResilience.healthQuery`.
   */
  integrations(): Promise<RuntimeIntegrationHealth>;
}

export interface RuntimeStatusService {
  snapshot(): Promise<RuntimeStatusSnapshot>;
  preflight(options?: { readonly signal?: AbortSignal }): Promise<RuntimeDaemonPreflight>;
}
