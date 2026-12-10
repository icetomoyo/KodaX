import type {
  RuntimeCredentialBinding,
  RuntimeCredentialService,
  RuntimeExecutionAuthorization,
  RuntimeExecutionBindingService,
  RuntimeHostToolService,
} from '../client-host-authorization.js';
import type { RuntimeAgentBindingService } from '../runtime-agent-binding.js';
import type { RuntimeBuildIdentity } from '../runtime-build-identity.js';
import type { RuntimeClientInfo, RuntimeDaemonClientType } from '../runtime-client-info.js';
import type { RuntimeInvocationService } from '../runtime-invocations.js';
import type { RuntimeMemoryService } from '../runtime-memory.js';
import type { RuntimePermissionMatcher } from '../runtime-permission-scope.js';
import type { RuntimeProductCommandService } from '../runtime-product-commands.js';
import type {
  AgentArtifactPolicy,
  AgentCredentialBroker,
  AgentDataClassification,
  AgentDetail,
  AgentDispatchContext,
  AgentDispatchPolicy,
  AgentEvent,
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
} from '@kodax-ai/agent';
import type {
  ExecPolicyRuleInput,
  KodaXEvents,
  KodaXMessage,
  KodaXPromptCacheDiagnosticEvent,
  KodaXResult,
  RuntimeContextBudgetSnapshot,
  RuntimeToolExposurePlan,
} from '@kodax-ai/coding';
import type { ClientHistoryTurnResolution, ClientHistoryTurnSelector, ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import type { SessionTranscriptEntry } from '../headless.js';
import type { RuntimeEventService, RuntimeSubscription } from './event-types.js';
import type { RuntimeAgentFollowupOptions, RuntimeAgentOperationOptions, RuntimeReadOptions, RuntimeSessionService } from './session-types.js';
import type { RuntimeRunService } from './run-types.js';
import type { RuntimeInteractionService, RuntimePermissionService, RuntimeUserInputService } from './interaction-types.js';
import type { RuntimeDaemonManagementService, RuntimeStatusService, RuntimeWorkflowService } from './workflow-status-types.js';
import type { RuntimeArtifactService, RuntimeCatalogService, RuntimeConfigService, RuntimeMcpService } from './catalog-types.js';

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
export type * from './catalog-types.js';

export type * from './session-types.js';

export type * from './run-types.js';

export type * from './event-types.js';

export type * from './interaction-types.js';

export type * from './workflow-status-types.js';
