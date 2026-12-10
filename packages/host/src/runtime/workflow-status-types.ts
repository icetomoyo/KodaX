import type { RuntimeCredentialBinding, RuntimeExecutionAuthorization } from '../client-host-authorization.js';
import type { AgentExecutionKind, WorkflowProcessEvent, WorkflowProcessSnapshot } from '@kodax-ai/agent';
import type { ManagedWorkflowSnapshot, WorkflowRunProcessMetadata } from '@kodax-ai/coding';
import type { RuntimeSubscription } from './event-types.js';
import type { KodaXRuntimeMode, RuntimeDaemonClientSnapshot, RuntimeOwnerIdentity, RuntimeOwnerPolicyState } from './types.js';
import type { RuntimeSessionSummary } from './session-types.js';
import type { RuntimeRunStatus } from './run-types.js';
import type { RuntimePermissionRequest, RuntimeUserInputRequest } from './interaction-types.js';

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
