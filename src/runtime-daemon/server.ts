import type { AgentControlErrorCode, AgentDispatchContext, MemoryRefFilter, MemoryRememberInput } from '@kodax-ai/agent';
import { RUNTIME_AUTO_MODE_GUARDRAIL_CAPABILITY } from '../runtime-capability-facts.js';
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { runtimeClientPrincipal, type RuntimeClientLifecycleController } from './client-lifecycle.js';
import { isSideId } from '../side-chat.js';
import { runtimeAccessDenial, runtimeAuthorizationSubject, runtimeRoleHasPlane, type RuntimeConnectionRole } from './access.js';
import { agentRegistrationAdmin } from './agent-registration-admin.js';
import { attachHostClient, raceCancellation, runHostCall, type HostCallContext } from './connection-steps.js';
import { reportHostSecurityEvent, type HostSecurityActor } from './security-log.js';
import { sameRequester, type RuntimeRequester } from '../requester-identity.js';
import { withProductExecution, currentProductExecution, type ProductExecutionContext } from '../product-execution-authorization.js';
import { parseExecutionBindingSnapshot } from '../execution-binding-snapshot.js';
import type { RuntimeExecutionProfile } from '../client-host-authorization.js';
import { createExecutionToolPolicy, executionProfileAllowsTool, hostToolMetadata, intersectExecutionToolCeilings } from '../execution-profile.js';
import {
  getActiveExtensionRuntime,
  listTools,
} from "@kodax-ai/coding";
import type {
  CapabilitySearchSnapshot,
  CodingActorCredentialAccessFactory,
  ExtensionRuntimeContract,
  KodaXExtensionRuntime,
} from "@kodax-ai/coding";
import type { ClientInteractionResponse, ClientSessionLeases, ClientSessionPolicy, ClientSessionView } from "@kodax-ai/coding/client-contract";
import {
  emitKodaXDiagnostic,
  ExternalAgentRegistrationConflictError,
  isCurrentProcessWindowsJobContained,
} from "@kodax-ai/agent";
import {
  createCustomProvider,
  createProviderCredentialLeaseScope,
  isKnownProvider,
  runWithProviderCredential,
  runWithProviderCredentialLeaseScope,
  validateCustomProviderConfig,
  verifyProviderCredential,
  type KodaXCustomProviderConfig,
  type KodaXVerifyCredentialResult,
  type ProviderCredentialAttribution,
  type ProviderCredentialLeaseAccess,
} from "@kodax-ai/llm";

import type {
  KodaXRuntime,
  RuntimeAppendNoticeInput,
  RuntimeClientCapabilities,
  RuntimeCompactSessionInput,
  RuntimeCreateSessionInput,
  RuntimeDaemonClientSnapshot,
  RuntimeDaemonClientType,
  RuntimeDaemonPreflight,
  RuntimeEvent,
  RuntimeEventFilter,
  RuntimeEventType,
  RuntimeForkSessionInput,
  RuntimeRecoverSessionInput,
  RuntimeGrantedScope,
  RuntimeHostToolDescriptor,
  RuntimeAgentFollowupOptions,
  RuntimeAgentOperationOptions,
  RuntimeReadOptions,
  RuntimeRewindSessionInput,
  RuntimeConfirmIdentityAliasInput,
  RuntimeRunFilter,
  RuntimeRunLifecycleError,
  RuntimeRunResult,
  RuntimeRunStatus,
  RuntimeSetActiveEntryInput,
  RuntimeSessionFilter,
  RuntimeSessionDiagnosticsInput,
  RuntimeSessionSettingsPatch,
  RuntimeSessionObservationSnapshot,
  RuntimeTranscriptEntryChunkInput,
  RuntimeTranscriptPageInput,
  RuntimeTranscriptSearchInput,
  RuntimeConversationHistoryEntryChunkInput,
  RuntimeConversationHistoryPageInput,
  RuntimeStartRunInput,
  RuntimeScopedCredentialTarget,
  RuntimeSubmitInput,
  RuntimeSubscription,
  RuntimeWorkflowFilter,
  RuntimeWorkflowStartInput,
} from "../sdk-runtime.js";
import { sandboxRuntimeCapability } from "../sandbox-runtime.js";
import {
  createRuntimeDaemonErrorResponse,
  createRuntimeDaemonNotification,
  createRuntimeDaemonSuccessResponse,
  type RuntimeDaemonErrorCode,
  type RuntimeDaemonErrorResponse,
  type RuntimeDaemonMethod,
  type RuntimeDaemonNotification,
  type RuntimeDaemonRequest,
  type RuntimeDaemonSuccessResponse,
  RUNTIME_DAEMON_METHODS,
  isRuntimeDaemonDrainingSensitiveMethod,
  isRuntimeDaemonRetiredMethod,
  isRetiredInteractionAliasMethod,
  type RuntimeDaemonWireMethod,
} from "./protocol.js";
import type { RuntimeDaemonManagementController } from "./management.js";
import {
  RUNTIME_DAEMON_METHOD_SCHEMAS,
  validateRuntimeDaemonJsonSchema,
} from "./schema.js";
import {
  createRuntimeDaemonReverseBridge,
  runtimeDaemonReverseBridgeLimits,
  type RuntimeDaemonReverseBridge,
  type RuntimeDaemonReverseBridgeHub,
  type RuntimeDaemonReverseBridgeHubAttachment,
  type RuntimeDaemonReverseCall,
  type RuntimeDaemonReverseCallSink,
} from "./reverse-bridge.js";

const RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS = {
  name: 128,
  title: 256,
  version: 64,
} as const;
const UNSAFE_RUNTIME_DAEMON_CLIENT_DISPLAY_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

export type RuntimeDaemonNotificationSink = (
  notification: RuntimeDaemonNotification,
) => void;

// Keep the compatibility endpoint comfortably below the 8 MiB transport
// ceiling. Larger histories must use the bounded page/chunk protocol.
const LEGACY_TRANSCRIPT_WIRE_BUDGET_BYTES = 512 * 1024;

export interface RuntimeDaemonDispatcherOptions {
  /**
   * Who this connection speaks for, decided by the transport that accepted it.
   * A dispatcher created without one refuses every method.
   */
  readonly role: RuntimeConnectionRole;
  /**
   * The verified subject of a network credential: a service's token subject, which names whom it acts
   * for, or the login or device of a person, which only the security log reads. A service without one is refused.
   */
  readonly tokenSubject?: string;
  readonly clientLifecycle?: RuntimeClientLifecycleController;
  readonly runtime: KodaXRuntime;
  readonly notify?: RuntimeDaemonNotificationSink;
  /** Close the physical transport after a stable identity takes over. */
  readonly disconnect?: () => void;
  readonly runResults?: RuntimeDaemonRunResultStore;
  readonly authToken?: string;
  readonly status?: () => Promise<unknown> | unknown;
  readonly stop?: () => Promise<unknown> | unknown;
  readonly preflight?: (signal?: AbortSignal) =>
    Promise<RuntimeDaemonPreflight> | RuntimeDaemonPreflight;
  readonly logs?: () => Promise<unknown> | unknown;
  readonly config?: () => Promise<unknown> | unknown;
  readonly providerList?: () => Promise<unknown> | unknown;
  readonly capabilities?: Readonly<Record<string, unknown>>;
  /** Host authorization; client capability negotiation alone never grants registration admin. */
  readonly allowAgentRegistrationAdmin?: boolean;
  /** Trusted host fact; arbitrary capability overrides cannot assert config ownership. */
  readonly ownsA2AConfigReconciler?: boolean;
  /** Trusted host fact; true only when this daemon was started with orphan idle-exit enabled. */
  readonly orphanExitEnabled?: boolean;
  readonly grantedScopes?: readonly RuntimeGrantedScope[];
  readonly reverseBridgeHub?: RuntimeDaemonReverseBridgeHub;
  /** False for a connection that cannot carry calls from the Host, so no lease bridge is attached to it. */
  readonly reverseCalls?: boolean;
  /**
   * Takes the Host's calls to this client in protocol v2's shape. Without it
   * they go out on `notify` as v1 notifications.
   */
  readonly reverseCallSink?: RuntimeDaemonReverseCallSink;
  readonly durableHostToolInvocations?: boolean;
  readonly management?: RuntimeDaemonManagementController;
  /**
   * Told once per connection when a v1 client first asks for product work. The
   * v2 peer runs v1 methods in-process and leaves this unset.
   */
  readonly onLegacyProductUse?: (client: RuntimeLegacyClient) => void;
}

export interface RuntimeLegacyClient {
  /** The client's instance id, or a per-connection id when it sent none. */
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
}

/**
 * KodaX's own launcher and health probe only check and manage a Host over v1,
 * and the transport acknowledges or cancels requests by itself. Anything else is product work.
 */
function isLegacyProductMethod(method: string): boolean {
  return method !== "ping" && !method.startsWith("request.")
    && !method.startsWith("runtime.") && !method.startsWith("daemon.");
}

export interface RuntimeDaemonDispatcher {
  handle(
    request: RuntimeDaemonRequest<RuntimeDaemonWireMethod>,
  ): Promise<RuntimeDaemonSuccessResponse | RuntimeDaemonErrorResponse>;
  close(): void;
}

/** The v1 dispatcher a v2 connection still holds while v1 remains (FEATURE_314). */
/** What a connection knows of its client once it is initialized, for the calls that start work as that client. */
export interface RuntimeDaemonConnectionState extends HostCallContext {
  readonly clientName?: string;
  readonly clientVersion?: string;
  /** How the Host reaches the leases this client lends. */
  readonly reverseBridge: RuntimeDaemonReverseBridge;
  /** The client instance its leases stay with across reconnects; undefined when it cannot come back for them. */
  readonly leaseHolder?: string;
  /** The ends of the Runs this connection started, for a client waiting on one. */
  readonly runResults: RuntimeDaemonRunResultStore;
}

/** What a v2 connection the Host admitted tells of its client. */
export interface RuntimeDaemonConnectionOpening {
  readonly clientInfo: unknown;
  readonly purpose: 'client' | 'probe' | 'startup';
  /** The client asks the Host to keep running after it leaves. */
  readonly persistent: boolean;
}

/** How a Host a launcher manages lives, as one connection sees it. */
export interface RuntimeDaemonManagedLifecycle {
  readonly daemonLifecycle?: 'persistent' | 'interactive';
  readonly daemonRetention?: 'explicit' | 'service';
}

export interface RuntimeDaemonConnectionDispatcher extends RuntimeDaemonDispatcher {
  /** Whom the connection's calls act for, once it is initialized. A v2 handler that calls the engine directly runs under it. */
  callContext(): RuntimeDaemonConnectionState;
  /**
   * Initializes the connection for a client the v2 peer admitted, as a v1
   * `initialize` does: its calls act for the instance it names, and it counts
   * toward the Host's lifetime unless it only probes.
   */
  open(opening: RuntimeDaemonConnectionOpening): RuntimeDaemonManagedLifecycle;
}

const MAX_DAEMON_RUN_RESULT_RECORDS = 1_000;
const DAEMON_SESSION_SURFACES = [
  "code",
  "cli",
  "repl",
  "acp",
  "a2a",
  "sdk",
  "ide",
  "space-desktop",
  "partner",
] as const;
const RUNTIME_PROBE_METHODS = new Set<RuntimeDaemonMethod>([
  "ping",
  "runtime.identity",
  "runtime.status",
  "runtime.capabilities",
  "daemon.status",
  "daemon.integrations.get",
  "daemon.management.get",
]);

const ALL_RUNTIME_GRANTED_SCOPES = [
  "session:observe",
  "session:write",
  "run:control",
  "interaction:respond",
  "permission:respond",
  "permission:grant-admin",
  "integration:admin",
  "workflow:control",
  "artifact:write",
  "agent:control",
  "credential:register",
  "host-tool:register",
  'execution:register',
  "owner:admin",
  "daemon:admin",
] as const satisfies readonly RuntimeGrantedScope[];

const RUNTIME_METHOD_SCOPES: ReadonlyMap<
  RuntimeDaemonMethod,
  RuntimeGrantedScope
> = new Map([
  ...scopeEntries("session:observe", [
    'tool.catalog',
    'repo.intelligence.inspect',
    'repo.intelligence.prewarm',
    'session.facts.read', 'session.facts.requests', 'session.facts.tools',
    "ping",
    "runtime.identity",
    "runtime.status",
    "runtime.capabilities",
    "daemon.status",
    "daemon.logs",
    "session.load",
    "session.promotion.read",
    "session.list",
    "session.status",
    "session.transcript",
    "session.transcript.page",
    "session.transcript.entryChunk",
    "session.observe",
    "session.view.observe",
    "session.view.close",
    "session.view.item",
    "session.history.resolveTurn",
    "session.diagnostics",
    "session.settings.get",
    "session.transcript.search",
    "session.conversation",
    "session.conversation.page",
    "session.conversation.entryChunk",
    "session.settings.getVersioned",
    "session.autoMode.getStats",
    "run.get",
    "input.read",
    "run.list",
    "run.await",
    "request.cancel",
    "request.ack",
    "subscription.close",
    "permission.grants.list",
    "interaction.list",
    "session.goal.get",
    "session.lineage.get",
    "workflow.list",
    "workflow.get",
    "workflow.subscribe",
    "workflow.unsubscribe",
    "config.read",
    "model.list",
    "provider.list",
    "provider.reasoning.efforts",
    "provider.custom.list",
    "mcp.server.list",
    "mcp.server.status",
    "mcp.server.get",
    "mcp.tool.list",
    "extension.list",
    "command.list",
    "command.resolve",
    "skill.list",
    "skill.describe",
    "skill.read",
    "agent.list",
    "memory.describe",
    "memory.listReviews",
    "memory.listInbox",
    "memory.showProposal",
    "memory.listRefs",
    "memory.readRef",

    // Review preparation can write workflow packets and requires session:write.
    "invocations.prepareCommand",
    "invocations.readCommandPrompt",
    "invocations.prepareAgentsLean",
    "artifact.get",
  ]),
  ...scopeEntries("session:write", [
    "memory.remember",
    "memory.forgetRef",
    "memory.approveProposal",
    "memory.rejectProposal",
    "memory.rebuild",
    "memory.ensureOpenTarget",
    "invocations.prepareReview",
    "session.create",
    "session.policy.update",
    "session.promote",
    "session.side.open",
    "session.fork",
    "session.recover",
    "session.notice.append",
    "session.rewind",
    "session.identityAlias.confirm",
    "session.active_entry.set",
    "session.activeEntry.set",
    "session.compact",
    "session.archive",
    "session.unarchive",
    "session.delete",
    "session.settings.update",
    "session.settings.updateVersioned",
    "session.goal.create",
    "session.goal.pause",
    "session.goal.resume",
    "session.goal.clear",
    "session.goal.charge",
    "session.lineage.label",
  ]),
  ...scopeEntries("run:control", [
    "invocations.executeCommand",
    "invocations.startReview",
    "invocations.startAgentsLean",
    "invocations.prepareSkill",
    "input.submit",
    "input.withdraw",
    "session.cancel",
    "run.start",
    "run.recover",
    "run.input.submit",
    "run.abort",
    "run.model.set",
    "run.provider.set",
    "run.reasoning.set",
    "run.setModel",
    "run.setProvider",
    "run.setReasoning",
  ]),
  ...scopeEntries("permission:grant-admin", ["permission.grants.revoke"]),
  ...scopeEntries("interaction:respond", ["interaction.respond"]),
  ...scopeEntries("credential:register", [
    "credential.register",
    "credential.get",
    "credential.revoke",
    "credential.supply",
  ]),
  ...scopeEntries('execution:register', ['execution.register', 'execution.revoke', 'execution.complete']),
  ...scopeEntries("host-tool:register", [
    "host_tool.register",
    "host_tool.get",
    "host_tool.invocation.get",
    "host_tool.revoke",
    "host_tool.complete",
  ]),
  ...scopeEntries("integration:admin", [
    "config.effective",
    "config.patch",
    "config.reload",
    "provider.reasoning.probe",
    "provider.capabilities.forget",
    "provider.custom.upsert",
    "provider.custom.remove",
    "mcp.server.validate",
    "mcp.server.upsert",
    "mcp.server.delete",
    "mcp.server.remove",
    "mcp.server.reload",
    "extension.reload",
  ]),
  ...scopeEntries("workflow:control", [
    "workflow.pause",
    "workflow.resume",
    "workflow.stop",
    "workflow.start",
  ]),
  ...scopeEntries("artifact:write", ["artifact.create", "artifact.delete"]),
  ...scopeEntries("agent:control", [
    "agentRegistrations.list",
    "agentRegistrations.upsert",
    "agentRegistrations.setEnabled",
    "agentRegistrations.remove",
    "agents.listDispatchable",
    "agents.describe",
    "agents.preflight",
    "agents.tree",
    "agents.detail",
    "agents.spawn",
    "agents.send",
    "agents.followup",
    "agents.interrupt",
    "agents.output",
    "agents.events",
    "agents.wait",
  ]),
  ...scopeEntries("daemon:admin", [
    'client.exit.request', 'client.exit.read', 'client.exit.pending',
    "runtime.shutdown",
    "daemon.stop",
    "daemon.preflight",
    "daemon.management.get",
    "daemon.integrations.get",
  ]),
]);

const UNSCOPED_RUNTIME_METHODS = RUNTIME_DAEMON_METHODS.filter(
  (method) =>
    method !== "initialize" &&
    method !== "runtime.initialize" &&
    !RUNTIME_METHOD_SCOPES.has(method),
);
if (UNSCOPED_RUNTIME_METHODS.length > 0) {
  throw new Error(
    `Runtime daemon methods are missing authorization scopes: ${UNSCOPED_RUNTIME_METHODS.join(", ")}`,
  );
}

function scopeEntries(
  scope: RuntimeGrantedScope,
  methods: readonly RuntimeDaemonMethod[],
): readonly [RuntimeDaemonMethod, RuntimeGrantedScope][] {
  return methods.map((method) => [method, scope]);
}

interface RuntimeDaemonRunResultEntry {
  readonly promise: Promise<RuntimeRunResult>;
  settled: boolean;
}

export interface RuntimeDaemonRunResultStore {
  remember(runId: string, result: Promise<RuntimeRunResult>): void;
  get(runId: string): Promise<RuntimeRunResult> | undefined;
  clear(): void;
}

export function createRuntimeDaemonRunResultStore(): RuntimeDaemonRunResultStore {
  const records = new Map<string, RuntimeDaemonRunResultEntry>();

  const pruneSettled = (): void => {
    if (records.size <= MAX_DAEMON_RUN_RESULT_RECORDS) return;
    for (const [runId, entry] of records) {
      if (records.size <= MAX_DAEMON_RUN_RESULT_RECORDS) break;
      if (entry.settled) records.delete(runId);
    }
  };

  const markSettled = (
    runId: string,
    entry: RuntimeDaemonRunResultEntry,
  ): void => {
    if (records.get(runId) !== entry) return;
    entry.settled = true;
    pruneSettled();
  };

  return {
    remember(runId, result) {
      let entry: RuntimeDaemonRunResultEntry | undefined;
      const promise = result.finally(() => {
        if (entry) markSettled(runId, entry);
      });
      promise.catch(() => undefined);
      entry = { promise, settled: false };
      records.set(runId, entry);
      pruneSettled();
    },
    get(runId) {
      return records.get(runId)?.promise;
    },
    clear() {
      records.clear();
    },
  };
}

function isInitializeMethod(method: RuntimeDaemonMethod): boolean {
  return method === "initialize" || method === "runtime.initialize";
}

export function createRuntimeDaemonDispatcher(
  options: RuntimeDaemonDispatcherOptions,
): RuntimeDaemonConnectionDispatcher {
  const subscriptions = new Map<string, RuntimeSubscription>();
  const inFlightRequests = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly subscriptionIds: Set<string>;
      readonly cancellable: boolean;
      completed: boolean;
    }
  >();
  type InFlightRequest = (typeof inFlightRequests) extends Map<string, infer T>
    ? T
    : never;
  const deleteInFlightRequest = (
    requestId: string,
    expected: InFlightRequest,
  ): void => {
    if (inFlightRequests.get(requestId) === expected) {
      inFlightRequests.delete(requestId);
    }
  };
  const subscriptionRequests = new Map<string, {
    readonly requestId: string;
    readonly inFlight: InFlightRequest;
  }>();
  const runResults = options.runResults ?? createRuntimeDaemonRunResultStore();
  const connectionId = `connection_${randomUUID().replace(/-/g, "")}`;
  const reverseCallSink = options.reverseCallSink
    ?? (options.notify === undefined ? undefined : v1ReverseCalls(options.notify, () => reverseBridge));
  const privateReverseBridge = createRuntimeDaemonReverseBridge(reverseCallSink);
  let reverseBridge = privateReverseBridge;
  let reverseBridgeAttachment:
    RuntimeDaemonReverseBridgeHubAttachment | undefined;
  let initialized = false;
  let closed = false;
  let logicalClientAttached = false;
  let connectionPurpose: "client" | "probe" | "startup" = "client";
  let clientCapabilities: RuntimeClientCapabilities = {};
  const subject = runtimeAuthorizationSubject(options.role, options.tokenSubject);
  let principalId = `client_${randomUUID().replace(/-/g, "")}`;
  let noticeIdentity = principalId;
  let clientName: string | undefined;
  let clientVersion: string | undefined;
  let legacyUseReported = false;
  const grantedScopes = new Set(
    options.grantedScopes ?? ALL_RUNTIME_GRANTED_SCOPES,
  );

  const closeSubscription = (subscriptionId: string): boolean => {
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) return false;
    subscriptions.delete(subscriptionId);
    const owner = subscriptionRequests.get(subscriptionId);
    subscriptionRequests.delete(subscriptionId);
    if (owner !== undefined) {
      const request = inFlightRequests.get(owner.requestId);
      if (request === owner.inFlight) {
        request.subscriptionIds.delete(subscriptionId);
      }
      if (request === owner.inFlight && request.completed && request.subscriptionIds.size === 0) {
        deleteInFlightRequest(owner.requestId, request);
      }
    }
    subscription.close();
    return true;
  };

  const rememberSubscription = (
    subscriptionId: string,
    subscription: RuntimeSubscription,
  ): void => {
    subscriptions.set(subscriptionId, subscription);
  };

  const callContext = (): RuntimeDaemonConnectionState => ({
    principalId, subject, management: options.management, clientLifecycle: options.clientLifecycle,
    ...(clientName !== undefined ? { clientName } : {}),
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    reverseBridge,
    ...(reverseBridgeAttachment?.holder !== undefined ? { leaseHolder: reverseBridgeAttachment.holder } : {}),
    runResults,
  });

  /** Names the client instance the connection's calls act for. */
  const identify = (clientInfo: unknown): void => {
    principalId = parseRuntimeClientPrincipal(clientInfo, principalId);
    noticeIdentity = parseRuntimeClientNoticeIdentity(clientInfo, principalId);
    clientName = parseRuntimeClientName(clientInfo);
    clientVersion = parseRuntimeClientVersion(clientInfo);
  };

  /** Takes over the leases the instance holds and counts it toward the Host's lifetime; then the connection is initialized. */
  const attach = (clientInfo: unknown, purpose: 'client' | 'probe' | 'startup', persistent: boolean): void => {
    if (closed) throw daemonError("read_cancelled", "Runtime daemon connection closed during initialization.");
    const instanceSecret = parseRuntimeClientInstanceSecret(clientInfo);
    if (
      purpose === "client" &&
      options.reverseCalls !== false &&
      options.reverseBridgeHub !== undefined &&
      reverseCallSink !== undefined
    ) {
      reverseBridgeAttachment = options.reverseBridgeHub.attach({
        principalId,
        connectionId,
        ...(instanceSecret !== undefined ? { instanceSecret } : {}),
        notify: reverseCallSink,
        onReplaced() {
          close();
          options.disconnect?.();
        },
      });
      reverseBridge = reverseBridgeAttachment.bridge;
      privateReverseBridge.close();
    }
    try {
      logicalClientAttached = attachHostClient(
        options.management,
        runtimeDaemonClientSnapshot(connectionId, principalId, clientInfo),
        purpose,
        persistent ? 'persistent' : undefined,
      );
    } catch (error: unknown) {
      reverseBridgeAttachment?.close();
      reverseBridgeAttachment = undefined;
      throw error;
    }
    initialized = true;
  };

  const open = (opening: RuntimeDaemonConnectionOpening): RuntimeDaemonManagedLifecycle => {
    if (initialized) throw daemonError("conflict", "Runtime daemon connection is already initialized.");
    connectionPurpose = opening.purpose;
    identify(opening.clientInfo);
    attach(opening.clientInfo, opening.purpose, opening.persistent);
    return managedLifecycle(options.management, opening.persistent);
  };

  const notify = (subscriptionId: string, event: unknown): void => {
    if (
      isContextDiagnosticRuntimeEvent(event) &&
      clientCapabilities.contextDiagnostics !== true
    ) {
      return;
    }
    options.notify?.(
      createRuntimeDaemonNotification("event", {
        subscriptionId,
        event,
      }),
    );
  };

  const handle = async (
    wireRequest: RuntimeDaemonRequest<RuntimeDaemonWireMethod>,
  ): Promise<RuntimeDaemonSuccessResponse | RuntimeDaemonErrorResponse> => {
    let requestToCleanup:
      | {
          readonly id: string;
          readonly subscriptionIds: Set<string>;
          readonly inFlight: InFlightRequest;
        }
      | undefined;
    try {
      if (closed) throw daemonError("read_cancelled", "Runtime daemon connection is closed; reconnect before sending requests.");
      if (isRuntimeDaemonRetiredMethod(wireRequest.method)) {
        throw daemonError(
          "client_upgrade_required",
          isRetiredInteractionAliasMethod(wireRequest.method)
            ? "The permission.*/user_input.* interaction aliases were retired. Use interaction.list and interaction.respond."
            : wireRequest.method === "permission.request"
              ? "Clients can no longer mint permission requests (FEATURE_298 T14); only Host execution creates them."
              : "The legacy agentTasks control plane was retired. Upgrade the KodaX SDK; if this daemon does not advertise actorControlPlane v1, restart it with the upgraded KodaX installation.",
        );
      }
      const request = wireRequest as RuntimeDaemonRequest;
      const denial = runtimeAccessDenial(subject === undefined ? undefined : options.role, request.method, request.params);
      if (denial !== undefined) throw daemonError("permission_denied", denial);
      validateDaemonMethodValue(
        request.method,
        "params",
        request.params === undefined ? {} : request.params,
        "invalid_params",
      );
      let initializeParams: Record<string, unknown> | undefined;
      if (!initialized && !isInitializeMethod(request.method)) {
        throw daemonError(
          "not_initialized",
          "Runtime daemon connection must initialize before runtime methods are accepted.",
        );
      }
      if (initialized && isInitializeMethod(request.method)) {
        throw daemonError(
          "conflict",
          "Runtime daemon connection is already initialized.",
        );
      }
      if (
        initialized &&
        connectionPurpose !== "client" &&
        !RUNTIME_PROBE_METHODS.has(request.method)
      ) {
        throw daemonError(
          "unauthorized",
          "Runtime daemon probe connections are read-only and method-limited.",
        );
      }
      if (isInitializeMethod(request.method)) {
        initializeParams = optionalRecord(request.params);
        connectionPurpose = initializeParams?.connectionPurpose === 'startup' ? 'startup'
          : initializeParams?.connectionPurpose === 'probe' ? 'probe' : 'client';
        const token =
          typeof initializeParams?.token === "string"
            ? initializeParams.token
            : undefined;
        if (options.authToken !== undefined && !sameSecret(token, options.authToken)) {
          throw daemonError(
            "unauthorized",
            "Runtime daemon initialize token is invalid.",
          );
        }
        const requestedProfile =
          typeof initializeParams?.profile === "string"
            ? initializeParams.profile
            : undefined;
        if (
          requestedProfile !== undefined &&
          requestedProfile !== options.runtime.identity.profile
        ) {
          throw daemonError(
            "conflict",
            `Runtime daemon profile mismatch: expected ${options.runtime.identity.profile}, got ${requestedProfile}.`,
          );
        }
        if (initializeParams?.daemonLifecycle === 'persistent'
          && (connectionPurpose !== 'client' || !grantedScopes.has('daemon:admin'))) {
          throw daemonError('unauthorized', 'Retaining a daemon requires a logical client with daemon:admin scope.');
        }
        identify(initializeParams?.clientInfo);
      }
      if (!isInitializeMethod(request.method)) {
        requireRuntimeMethodScope(request.method, grantedScopes, request);
        requirePersistentGrantScope(request, grantedScopes);
        if (!legacyUseReported && connectionPurpose === 'client' && isLegacyProductMethod(request.method)) {
          legacyUseReported = true;
          options.onLegacyProductUse?.({ id: noticeIdentity, ...(clientName !== undefined ? { name: clientName } : {}),
            ...(clientVersion !== undefined ? { version: clientVersion } : {}) });
        }
      }
      if (inFlightRequests.has(request.id)) {
        throw daemonError(
          "invalid_request",
          `Runtime daemon request id is already in flight: ${request.id}.`,
        );
      }
      if (request.method === "request.cancel") {
        const requestId = requireStringParam(request.params, "requestId");
        const inFlight = inFlightRequests.get(requestId);
        if (inFlight?.cancellable === true) {
          inFlight.controller.abort(
            Object.assign(new Error("Runtime daemon request cancelled."), {
              code: "read_cancelled" as const,
            }),
          );
          for (const subscriptionId of inFlight.subscriptionIds) {
            closeSubscription(subscriptionId);
          }
        }
        return createRuntimeDaemonSuccessResponse(request.id, {
          ok: inFlight?.cancellable === true,
        });
      }
      if (request.method === "request.ack") {
        const requestId = requireStringParam(request.params, "requestId");
        const inFlight = inFlightRequests.get(requestId);
        if (inFlight?.completed === true) {
          for (const subscriptionId of inFlight.subscriptionIds) {
            const owner = subscriptionRequests.get(subscriptionId);
            if (owner?.inFlight === inFlight) {
              subscriptionRequests.delete(subscriptionId);
            }
          }
          deleteInFlightRequest(requestId, inFlight);
        }
        return createRuntimeDaemonSuccessResponse(request.id, {
          ok: inFlight?.completed === true,
        });
      }
      const requestController = new AbortController();
      const inFlight = {
        controller: requestController,
        subscriptionIds: new Set<string>(),
        // Preparation is an executing mutation, but its shell work consumes
        // this signal. Unlike a read race, the request still awaits cleanup.
        cancellable: !isRuntimeDaemonDrainingSensitiveMethod(request.method)
          || request.method === 'invocations.prepareSkill',
        completed: false,
      };
      inFlightRequests.set(request.id, inFlight);
      requestToCleanup = {
        id: request.id,
        subscriptionIds: inFlight.subscriptionIds,
        inFlight,
      };
      const dispatch = () =>
        dispatchRuntimeDaemonRequest(
          request,
          options,
          runResults,
          (subscriptionId, subscription) => {
            if (
              requestController.signal.aborted
              || inFlightRequests.get(request.id) !== inFlight
            ) {
              subscription.close();
              return;
            }
            rememberSubscription(subscriptionId, subscription);
            inFlight.subscriptionIds.add(subscriptionId);
            subscriptionRequests.set(subscriptionId, {
              requestId: request.id,
              inFlight,
            });
          },
          closeSubscription,
          notify,
          () => clientCapabilities,
          principalId,
          clientName,
          clientVersion,
          reverseBridge,
          reverseBridgeAttachment?.holder,
          requestController.signal,
          noticeIdentity,
        );
      let dispatched: unknown;
      try {
        const mutation = runHostCall(callContext(), request.method, dispatch);
        dispatched = isRuntimeDaemonDrainingSensitiveMethod(request.method)
          ? await mutation
          : await raceCancellation(mutation, requestController.signal);
      } catch (error: unknown) {
        for (const subscriptionId of [...inFlight.subscriptionIds]) {
          closeSubscription(subscriptionId);
        }
        deleteInFlightRequest(request.id, inFlight);
        throw error;
      }
      const result = serializeRuntimeDaemonMethodResult(
        request.method,
        dispatched,
      );
      validateDaemonMethodValue(
        request.method,
        "result",
        result,
        "internal_error",
      );
      if (isInitializeMethod(request.method)) {
        attach(initializeParams?.clientInfo, connectionPurpose, initializeParams?.daemonLifecycle === 'persistent');
        clientCapabilities = parseRuntimeClientCapabilities(
          initializeParams?.capabilities,
        );
      }
      inFlight.completed = true;
      if (inFlight.subscriptionIds.size === 0) {
        deleteInFlightRequest(request.id, inFlight);
      }
      requestToCleanup = undefined;
      return createRuntimeDaemonSuccessResponse(request.id, result);
    } catch (error: unknown) {
      if (requestToCleanup !== undefined) {
        for (const subscriptionId of [...requestToCleanup.subscriptionIds]) {
          closeSubscription(subscriptionId);
        }
        deleteInFlightRequest(requestToCleanup.id, requestToCleanup.inFlight);
      }
      return createRuntimeDaemonErrorResponse(
        normalizeRuntimeDaemonError(error),
        wireRequest.id,
      );
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const request of inFlightRequests.values()) {
      request.controller.abort(
        Object.assign(new Error("Runtime daemon connection closed."), {
          code: "read_cancelled" as const,
        }),
      );
    }
    inFlightRequests.clear();
    for (const id of [...subscriptions.keys()]) closeSubscription(id);
    if (reverseBridgeAttachment !== undefined) reverseBridgeAttachment.close();
    else reverseBridge.close();
    if (logicalClientAttached) {
      options.management?.detachClient(connectionId);
      logicalClientAttached = false;
    }
  };
  return { handle, close, callContext, open };
}

/** How a managed Host lives: kept running when it retains itself or a client asked it to. */
function managedLifecycle(
  management: RuntimeDaemonDispatcherOptions['management'],
  persistent: boolean,
): RuntimeDaemonManagedLifecycle {
  if (management === undefined) return {};
  const retention = persistent ? 'explicit' : management.retention;
  return { daemonLifecycle: retention !== undefined || management.lifecycle === 'persistent' ? 'persistent' : 'interactive', daemonRetention: retention };
}

function requireRuntimeMethodScope(
  method: RuntimeDaemonMethod,
  grantedScopes: ReadonlySet<RuntimeGrantedScope>,
  request?: RuntimeDaemonRequest,
): void {
  const required = RUNTIME_METHOD_SCOPES.get(method);
  if (required === undefined) {
    throw daemonError(
      "internal_error",
      `Runtime daemon method has no authorization scope: ${method}.`,
    );
  }
  if (grantedScopes.has(required)) return;
  // Back-compat for the retired permission.respond alias: tokens granted only
  // permission:respond keep their exact old power — answering permission-kind
  // interactions, never questions (FEATURE_298 T05).
  if (
    method === "interaction.respond" &&
    grantedScopes.has("permission:respond") &&
    isRecord(request?.params) &&
    isRecord(request.params.response) &&
    request.params.response.kind === "permission"
  ) {
    return;
  }
  throw daemonError(
    "unauthorized",
    `Runtime daemon method requires scope ${required}.`,
  );
}

function requirePersistentGrantScope(
  request: RuntimeDaemonRequest,
  grantedScopes: ReadonlySet<RuntimeGrantedScope>,
): void {
  if (request.method !== "interaction.respond") return;
  const params = isRecord(request.params) ? request.params : undefined;
  const response =
    params && isRecord(params.response) ? params.response : undefined;
  const decision =
    response && isRecord(response.decision) ? response.decision : undefined;
  if (
    response?.kind !== "permission" ||
    decision?.type !== "allow_always" ||
    grantedScopes.has("permission:grant-admin")
  )
    return;
  throw daemonError(
    "unauthorized",
    "Persistent permission grants require scope permission:grant-admin.",
  );
}

/** Who a security event names: the role, the credential subject, and the client the connection said it was. */
function securityActor(options: Pick<RuntimeDaemonDispatcherOptions, 'role' | 'tokenSubject'>, clientName: string | undefined): HostSecurityActor {
  return {
    role: options.role,
    ...(options.tokenSubject !== undefined ? { subject: options.tokenSubject } : {}),
    ...(clientName !== undefined ? { client: clientName } : {}),
  };
}

function parseRuntimeClientPrincipal(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  const instanceId = value.instanceId;
  if (
    typeof instanceId !== "string" ||
    !/^[A-Za-z0-9_.:-]{4,160}$/.test(instanceId)
  ) {
    return fallback;
  }
  const secret = parseRuntimeClientInstanceSecret(value);
  return secret === undefined ? instanceId : runtimeClientPrincipal(instanceId, secret);
}

// Notice preferences keep their display identity; execution uses the secret fence.
function parseRuntimeClientNoticeIdentity(value: unknown, fallback: string): string {
  return isRecord(value) && typeof value.instanceId === 'string' && /^[A-Za-z0-9_.:-]{4,160}$/.test(value.instanceId)
    ? value.instanceId : fallback;
}

function parseRuntimeClientInstanceSecret(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const secret = value.instanceSecret;
  return typeof secret === "string" ? secret : undefined;
}

function reportSubscriptionFailure(
  options: RuntimeDaemonDispatcherOptions,
  params: Record<string, unknown>,
  subscriptionId: string,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  emitKodaXDiagnostic({ source: 'runtime.daemon.server', level: 'warn', message: 'Subscription stopped.', detail: message });
  if (params.reportErrors === true) {
    options.notify?.(createRuntimeDaemonNotification('subscription.error', { subscriptionId, message }));
  }
}

async function dispatchRuntimeDaemonRequest(
  request: RuntimeDaemonRequest,
  options: RuntimeDaemonDispatcherOptions,
  runResults: RuntimeDaemonRunResultStore,
  rememberSubscription: (
    subscriptionId: string,
    subscription: RuntimeSubscription,
  ) => void,
  closeSubscription: (subscriptionId: string) => boolean,
  notify: (subscriptionId: string, event: unknown) => void,
  getClientCapabilities: () => RuntimeClientCapabilities,
  principalId: string,
  clientName: string | undefined,
  clientVersion: string | undefined,
  reverseBridge: RuntimeDaemonReverseBridge,
  /** Names this connection's client instance when it can come back as the same one. */
  leaseHolder: string | undefined,
  requestSignal: AbortSignal,
  noticeIdentity: string,
): Promise<unknown> {
  const subject = runtimeAuthorizationSubject(options.role, options.tokenSubject);
  const runtime = options.runtime;
  const runRequirementSource = options.reverseBridgeHub ?? reverseBridge;
  const retention = isInitializeMethod(request.method) && optionalRecord(request.params)?.daemonLifecycle === 'persistent'
    ? 'explicit' : options.management?.retention;
  const persistentDaemon = retention !== undefined || options.management?.lifecycle === 'persistent';

  const dispatch = async (): Promise<unknown> => {
  const target = isRecord(request.params) ? request.params.sessionId : undefined;
  if (typeof target === 'string' && isSideId(target)) await runtime.sessions.load(target);
  switch (request.method) {
    case "initialize":
    case "runtime.initialize":
      return {
        identity: runtime.identity,
        ...(options.management ? { daemonLifecycle: persistentDaemon ? 'persistent' : 'interactive', daemonRetention: retention } : {}),
        capabilities: runtimeDaemonCapabilities(
          options.capabilities,
          runtime.agents.enabled,
          runtime.agents.enabled &&
            options.allowAgentRegistrationAdmin === true,
          options.ownsA2AConfigReconciler === true,
          options.reverseBridgeHub !== undefined,
          options.durableHostToolInvocations === true,
          options.management !== undefined,
          options.orphanExitEnabled === true && !persistentDaemon,
          runtimeImplementsEventCoalescing(runtime),
          runtime.capabilities,
          options.clientLifecycle !== undefined,
        ),
        principalId,
        grantedScopes: [
          ...(options.grantedScopes ?? ALL_RUNTIME_GRANTED_SCOPES),
        ],
      };
    case "ping":
      return { ok: true, runtimeId: runtime.identity.runtimeId };
    case 'client.exit.request':
      if (!options.clientLifecycle) throw daemonError('client_upgrade_required', 'Client exit control is unavailable.');
      return options.clientLifecycle.request(principalId, requireRecord(request.params) as unknown as { requestId: string; shutdownHost?: boolean });
    case 'client.exit.read':
      if (!options.clientLifecycle) throw daemonError('client_upgrade_required', 'Client exit control is unavailable.');
      return options.clientLifecycle.read(principalId, requireStringParam(request.params, 'requestId'));
    case 'client.exit.pending':
      if (!options.clientLifecycle) throw daemonError('client_upgrade_required', 'Client exit control is unavailable.');
      return options.clientLifecycle.pending(principalId);
    case 'session.facts.read':
      if (!runtime.statistics) throw daemonError('client_upgrade_required', 'Execution facts are unavailable.');
      return runtime.statistics.read(requireStringParam(request.params, 'sessionId'));
    case 'session.facts.requests':
    case 'session.facts.tools': {
      if (!runtime.statistics) throw daemonError('client_upgrade_required', 'Execution facts are unavailable.');
      const params = requireRecord(request.params);
      return runtime.statistics[request.method === 'session.facts.requests' ? 'readRequests' : 'readTools'](
        requireStringField(params, 'sessionId'), { cursor: optionalStringField(params, 'cursor'), limit: optionalIntegerField(params, 'limit') });
    }
    case "runtime.identity":
      return runtime.identity;
    case "daemon.status":
    case "runtime.status":
      return augmentStatusRunRequirements(
        await (options.status ? options.status() : runtime.status.snapshot()),
        runRequirementSource,
      );
    case "daemon.stop":
    case "runtime.shutdown":
      return stopHost(options);
    case "daemon.logs":
      return options.logs ? options.logs() : { entries: [] };
    case "daemon.preflight":
      return augmentPreflightRunRequirements(
        await (options.management
          ? options.management.preflight(requestSignal)
          : options.preflight
            ? options.preflight(requestSignal)
            : runtime.status.preflight({ signal: requestSignal })),
        runRequirementSource,
      );
    case "daemon.management.get":
      if (!options.management) {
        throw daemonError(
          "client_upgrade_required",
          "Runtime daemon management is unavailable.",
        );
      }
      return options.management.inspect();
    case "daemon.integrations.get":
      if (!options.management) {
        throw daemonError(
          "client_upgrade_required",
          "Runtime daemon management is unavailable.",
        );
      }
      return options.management.integrations();
    case "runtime.capabilities":
      return runtimeDaemonCapabilities(
        options.capabilities,
        runtime.agents.enabled,
        runtime.agents.enabled && options.allowAgentRegistrationAdmin === true,
        options.ownsA2AConfigReconciler === true,
        options.reverseBridgeHub !== undefined,
        options.durableHostToolInvocations === true,
        options.management !== undefined,
        options.orphanExitEnabled === true && !persistentDaemon,
        runtimeImplementsEventCoalescing(runtime),
        runtime.capabilities,
        options.clientLifecycle !== undefined,
      );
    case "config.read":
      return options.config
        ? redactRuntimeConfig(await options.config())
        : runtime.config.read();
    case "config.effective":
      return runtime.config.readEffective();
    case "config.patch": {
      const params = requireRecord(request.params);
      const expectedRevision = optionalStringField(params, "expectedRevision");
      return runtime.config.patch(requireRecordField(params, "patch"), expectedRevision === undefined ? undefined : { expectedRevision });
    }
    case "config.reload":
      return runtime.config.reload();
    case "provider.list":
      return providerListForRole(
        await (options.providerList ? options.providerList() : runtime.catalog.providers()),
        options.role,
      );
    case "provider.reasoning.efforts":
      return runtime.catalog.reasoningEfforts({
        provider: requireStringParam(request.params, "provider"),
        model: optionalStringField(requireRecord(request.params), "model"),
      });
    case "provider.reasoning.probe":
      return probeReasoningEfforts(runtime, reverseBridge, requireRecord(request.params));
    case "provider.capabilities.forget":
      await runtime.catalog.forgetCapabilities({
        provider: optionalStringField(requireRecord(request.params), "provider"),
        model: optionalStringField(requireRecord(request.params), "model"),
      });
      return { ok: true };
    case "model.list":
      return options.providerList
        ? listRuntimeModels(
            await options.providerList(),
            optionalRecord(request.params),
          )
        : runtime.catalog.models(parseModelListFilter(request.params));
    case "provider.custom.list":
      return runtime.catalog.customProviders();
    case "provider.custom.upsert": {
      const params = requireRecord(request.params);
      return runtime.catalog.upsertCustomProvider(
        requireRecord(params.config) as unknown as Parameters<
          KodaXRuntime["catalog"]["upsertCustomProvider"]
        >[0],
      );
    }
    case "provider.custom.remove":
      return runtime.catalog.deleteCustomProvider(
        requireStringParam(request.params, "name"),
      );
    case "mcp.server.list":
      return runtime.mcp.listServers();
    case "mcp.server.status":
      return runtime.mcp.status();
    case "mcp.server.get":
      return runtime.mcp.getServer(requireStringParam(request.params, "name"));
    case "mcp.server.validate": {
      const params = requireRecord(request.params);
      return runtime.mcp.validateServer(
        requireStringField(params, "name"),
        params.config,
      );
    }
    case "mcp.server.upsert": {
      const params = requireRecord(request.params);
      return runtime.mcp.upsertServer(
        requireStringField(params, "name"),
        requireRecord(params.config) as Parameters<
          KodaXRuntime["mcp"]["upsertServer"]
        >[1],
      );
    }
    case "mcp.server.delete":
    case "mcp.server.remove":
      return runtime.mcp.deleteServer(
        requireStringParam(request.params, "name"),
      );
    case "mcp.server.reload":
      return runtime.mcp.reloadServers();
    case "mcp.tool.list":
      return runtime.mcp.listTools(parseMcpToolListFilter(request.params));
    case 'tool.catalog':
      if (!runtime.catalog.executionTools) throw daemonError('method_not_found', 'Host tool catalog is unavailable.');
      return runtime.catalog.executionTools(requireStringParam(request.params, 'sessionId'));
    case 'repo.intelligence.inspect':
      if (!runtime.catalog.inspectRepoIntelligence) throw daemonError('method_not_found', 'Host repository diagnostics are unavailable.');
      return runtime.catalog.inspectRepoIntelligence(requireStringParam(request.params, 'sessionId'));
    case 'repo.intelligence.prewarm':
      if (!runtime.catalog.prewarmRepoIntelligence) throw daemonError('method_not_found', 'Host repository prewarm is unavailable.');
      return runtime.catalog.prewarmRepoIntelligence(requireStringParam(request.params, 'sessionId'));
    case "extension.list":
      return runtime.catalog.extensions();
    case "extension.reload":
      return runtime.catalog.reloadExtensions();
    case "command.list": {
      const params = optionalRecord(request.params);
      const projectRoot =
        typeof params?.projectRoot === "string"
          ? params.projectRoot
          : undefined;
      return runtime.catalog.commands(projectRoot);
    }
    case "command.resolve": {
      const params = requireRecord(request.params);
      return runtime.catalog.resolveCommand({
        name: requireStringField(params, "name"),
        ...(typeof params.projectRoot === "string"
          ? { projectRoot: params.projectRoot }
          : {}),
      });
    }
    case "skill.list":
      return runtime.catalog.skills(parseSkillListFilter(request.params));
    case "agent.list":
      return runtime.catalog.agents();
    case "skill.describe":
    case "skill.read": {
      const params = requireRecord(request.params);
      return runtime.catalog.describeSkill({
        name: requireStringField(params, "name"),
        ...(typeof params.projectRoot === "string"
          ? { projectRoot: params.projectRoot }
          : {}),
      });
    }
    case "memory.describe": {
      const plane = await runtime.memory.forProject(requireStringParam(request.params, "projectRoot"));
      return { memoryRoot: plane.memoryRoot, entrypointPath: plane.entrypointPath,
        reviewerProviderConfigured: plane.reviewerProviderConfigured() };
    }
    case "memory.listReviews":
      return (await runtime.memory.forProject(requireStringParam(request.params, "projectRoot"))).listReviews();
    case "memory.rebuild":
      return (await runtime.memory.forProject(requireStringParam(request.params, "projectRoot"))).rebuild();
    case "memory.ensureOpenTarget": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot")))
        .ensureOpenTarget(requireStringField(params, "targetPath"));
    }
    case "memory.listInbox":
      return (await runtime.memory.forProject(requireStringParam(request.params, "projectRoot"))).controller.listInbox();
    case "memory.showProposal": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.showProposal(requireStringField(params, "id"));
    }
    case "memory.listRefs": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.listRefs(params.filter as MemoryRefFilter | undefined);
    }
    case "memory.readRef": {
      const params = requireRecord(request.params);
      const controller = (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller;
      const refs = await controller.listRefs({ includePrivate: true, includeSensitive: true });
      const ref = refs.find((candidate) => candidate.id === requireStringField(params, "id"));
      if (ref === undefined) throw daemonError("not_found", "Memory reference is unavailable in this project.");
      return controller.readRef(ref);
    }
    case "memory.remember": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.remember(params.input as unknown as MemoryRememberInput);
    }
    case "memory.forgetRef": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.forgetRef(requireStringField(params, "id"), params.expectedBodyFingerprint as string | undefined);
    }
    case "memory.approveProposal": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.approveProposal(requireStringField(params, "id"), params.expectedFingerprints as Record<string, string>, params.expectedRevision as string | undefined);
    }
    case "memory.rejectProposal": {
      const params = requireRecord(request.params);
      return (await runtime.memory.forProject(requireStringField(params, "projectRoot"))).controller.rejectProposal(requireStringField(params, "id"), params.reason as string | undefined, params.expectedRevision as string | undefined);
    }
    case "invocations.prepareSkill": {
      const params = requireRecord(request.params);
      return runtime.invocations.prepareSkill({
        projectRoot: requireStringField(params, "projectRoot"),
        name: requireStringField(params, "name"),
        ...(typeof params.argumentsText === "string"
          ? { argumentsText: params.argumentsText }
          : {}),
        ...(typeof params.sessionId === "string"
          ? { sessionId: params.sessionId }
          : {}),
      }, { signal: requestSignal });
    }
    case "invocations.readCommandPrompt": {
      const params = requireRecord(request.params);
      return runtime.invocations.readCommandPrompt({ sessionId: requireStringField(params, 'sessionId'),
        name: requireStringField(params, 'name'),
        ...(params.args !== undefined ? { args: requireStringArrayField(params, 'args') } : {}) });
    }
    case "invocations.startReview": {
      const params = requireRecord(request.params);
      return runtime.invocations.startReview({ sessionId: requireStringField(params, 'sessionId'), inputId: requireStringField(params, 'inputId'),
        ...(params.args !== undefined ? { args: requireStringArrayField(params, 'args') } : {}) });
    }
    case "invocations.startAgentsLean": {
      const params = requireRecord(request.params);
      return runtime.invocations.startAgentsLean({ sessionId: requireStringField(params, 'sessionId'), inputId: requireStringField(params, 'inputId') });
    }
    case "invocations.executeCommand": {
      const params = requireRecord(request.params);
      return runtime.invocations.executeCommand({
        sessionId: requireStringField(params, 'sessionId'), inputId: requireStringField(params, 'inputId'),
        name: requireStringField(params, 'name'),
        ...(params.args !== undefined ? { args: requireStringArrayField(params, 'args') } : {}),
      });
    }
    case "invocations.prepareCommand": {
      const params = requireRecord(request.params);
      return runtime.invocations.prepareCommand({
        projectRoot: requireStringField(params, "projectRoot"),
        name: requireStringField(params, "name"),
      });
    }
    case "invocations.prepareReview": {
      const params = requireRecord(request.params);
      return runtime.invocations.prepareReview({
        projectRoot: requireStringField(params, "projectRoot"),
        sessionId: requireStringField(params, "sessionId"),
        args: requireStringArrayField(params, "args"),
      });
    }
    case "invocations.prepareAgentsLean": {
      const params = requireRecord(request.params);
      return runtime.invocations.prepareAgentsLean({
        projectRoot: requireStringField(params, "projectRoot"),
      });
    }
    case "artifact.create":
      return runtime.artifacts.create(parseArtifactCreateInput(request.params));
    case "artifact.get":
      return runtime.artifacts.get(
        requireStringParam(request.params, "artifactId"),
      );
    case "artifact.delete":
      return runtime.artifacts.delete(
        requireStringParam(request.params, "artifactId"),
      );

    case "agentRegistrations.list":
      return agentRegistrationAdmin(options).list();
    case "agentRegistrations.upsert": {
      const registrations = agentRegistrationAdmin(options);
      const params = requireRecord(request.params);
      return registrations.upsert(
        requireRecord(params.registration) as unknown as Parameters<
          KodaXRuntime["admin"]["agentRegistrations"]["upsert"]
        >[0],
        {
          expectedConfigurationRevision:
            optionalExpectedConfigurationRevision(params),
          expectedManagementOwner: optionalExpectedManagementOwner(params),
        },
      );
    }
    case "agentRegistrations.setEnabled": {
      const registrations = agentRegistrationAdmin(options);
      const params = requireRecord(request.params);
      const claimOwner = optionalStringField(params, "claimOwner");
      if (claimOwner !== undefined && claimOwner.length === 0) {
        throw daemonError(
          "invalid_request",
          "Expected non-empty optional string param: claimOwner",
        );
      }
      return registrations.setEnabled(
        requireStringField(params, "agentId"),
        requireBooleanField(params, "enabled"),
        {
          expectedConfigurationRevision:
            optionalExpectedConfigurationRevision(params),
          expectedManagementOwner: optionalExpectedManagementOwner(params),
          ...(claimOwner ? { claimOwner } : {}),
        },
      );
    }
    case "agentRegistrations.remove":
      {
        const registrations = agentRegistrationAdmin(options);
        const params = requireRecord(request.params);
        return registrations.remove(
          requireStringField(params, "agentId"),
          {
            expectedConfigurationRevision:
              optionalExpectedConfigurationRevision(params),
            expectedManagementOwner: optionalExpectedManagementOwner(params),
          },
        );
      }
    case "agents.listDispatchable": {
      const { includeUnavailable, sessionId, ...query } = requireRecord(request.params);
      return runtime.agents.listDispatchable(
        { ...query, ...sessionAgentContext(runtime, sessionId) } as unknown as Parameters<KodaXRuntime["agents"]["listDispatchable"]>[0],
        includeUnavailable === true ? { includeUnavailable: true } : undefined,
      );
    }
    case "agents.describe": {
      const params = requireRecord(request.params);
      return runtime.agents.describe(
        requireStringField(params, "agentId"),
        requireRecord(params.query) as unknown as Parameters<
          KodaXRuntime["agents"]["describe"]
        >[1],
      );
    }
    case "agents.preflight": {
      const { sessionId, ...input } = requireRecord(request.params);
      return runtime.agents.preflight(
        (sessionId === undefined ? input : { ...input, query: { ...optionalRecord(input.query), ...sessionAgentContext(runtime, sessionId) } }) as unknown as Parameters<
          KodaXRuntime["agents"]["preflight"]
        >[0],
      );
    }
    case "agents.tree":
      return runtime.agents.tree(
        requireStringParam(request.params, "sessionId"),
      );
    case "agents.detail": {
      const params = requireRecord(request.params);
      return runtime.agents.detail(
        requireStringField(params, "sessionId"),
        requireStringField(params, "actorPath"),
      );
    }
    case "agents.spawn":
      return spawnActor(options, { principalId, subject, clientName, clientVersion, reverseBridge }, requireRecord(request.params));
    case "agents.followup":
      return followupActor(options, { principalId, subject, clientName, clientVersion, reverseBridge }, requireRecord(request.params));
    case "agents.send": {
      const params = requireRecord(request.params);
      const classification = optionalStringField(params, "classification");
      if (
        classification !== undefined &&
        classification !== "public" &&
        classification !== "internal" &&
        classification !== "sensitive"
      )
        throw daemonError(
          "invalid_params",
          "Invalid Agent message classification.",
        );
      await runtime.agents.send(
        requireStringField(params, "sessionId"),
        requireStringField(params, "actorPath"),
        requireStringField(params, "content"),
        classification,
        optionalStringField(params, "requestId"),
      );
      return { ok: true };
    }
    case "agents.interrupt": {
      const params = requireRecord(request.params);
      await runtime.agents.interrupt(
        requireStringField(params, "sessionId"),
        requireStringField(params, "actorPath"),
        optionalStringField(params, "reason"),
        optionalStringField(params, "turnId"),
      );
      return { ok: true };
    }
    case "agents.output": {
      const params = requireRecord(request.params);
      return runtime.agents.output(
        requireStringField(params, "sessionId"),
        requireStringField(params, "actorPath"),
        optionalStringField(params, "turnId"),
      );
    }
    case "agents.events": {
      const params = requireRecord(request.params);
      return runtime.agents.events(
        requireStringField(params, "sessionId"),
        optionalIntegerField(params, "afterSequence"),
      );
    }
    case "agents.wait": {
      const params = requireRecord(request.params);
      return runtime.agents.wait(
        requireStringField(params, "sessionId"),
        optionalIntegerField(params, "afterSequence"),
        optionalIntegerField(params, "timeoutMs"),
        { signal: requestSignal },
      );
    }
    case "session.create": {
      const params = optionalRecord(request.params);
      return runtime.sessions.create((params?.policy === undefined ? params
        : { ...params, policy: bindSessionLeases(params.policy, reverseBridge, leaseHolder) }) as RuntimeCreateSessionInput | undefined);
    }
    case 'session.policy.update': {
      const params = requireRecord(request.params);
      return runtime.sessions.updatePolicy({ sessionId: requireStringField(params, 'sessionId'),
        policy: bindSessionLeases(params.policy, reverseBridge, leaseHolder) as ClientSessionPolicy });
    }
    case 'session.promote': {
      const params = requireRecord(request.params);
      return runtime.sessions.promote({ sessionId: requireStringField(params, 'sessionId'),
        requestId: requireStringField(params, 'requestId'), expectedRevision: requireStringField(params, 'expectedRevision'),
        tag: requireStringField(params, 'tag') });
    }
    case 'session.promotion.read': {
      const params = requireRecord(request.params);
      return runtime.sessions.readPromotion(requireStringField(params, 'sessionId'), requireStringField(params, 'requestId'));
    }
    case "session.load":
      return runtime.sessions.load(
        requireStringParam(request.params, "sessionId"),
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.list":
      return runtime.sessions.list(
        optionalRecord(request.params) as RuntimeSessionFilter | undefined,
      );
    case "session.status":
      return runtime.sessions.status(
        requireStringParam(request.params, "sessionId"),
      );
    case "session.transcript": {
      const transcript = await runtime.sessions.transcript(
        requireStringParam(request.params, "sessionId"),
        runtimeReadOptions(request.params, requestSignal),
      );
      if (
        transcript !== null &&
        Buffer.byteLength(JSON.stringify(transcript), "utf8") >
          LEGACY_TRANSCRIPT_WIRE_BUDGET_BYTES
      ) {
        throw daemonError(
          "invalid_request",
          "Transcript is too large for the legacy endpoint; use session.transcript.page and session.transcript.entryChunk.",
        );
      }
      return transcript;
    }
    case "session.transcript.page":
      return runtime.sessions.transcriptPage(
        requireRecord(request.params) as unknown as RuntimeTranscriptPageInput,
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.transcript.entryChunk":
      return runtime.sessions.transcriptEntryChunk(
        requireRecord(
          request.params,
        ) as unknown as RuntimeTranscriptEntryChunkInput,
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.transcript.search":
      return runtime.sessions.transcriptSearch(
        requireRecord(
          request.params,
        ) as unknown as RuntimeTranscriptSearchInput,
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.conversation": {
      const history = await runtime.sessions.conversation(
        requireStringParam(request.params, "sessionId"),
        runtimeReadOptions(request.params, requestSignal),
      );
      if (
        history !== null
        && Buffer.byteLength(JSON.stringify(history), "utf8")
          > LEGACY_TRANSCRIPT_WIRE_BUDGET_BYTES
      ) {
        throw daemonError(
          "invalid_request",
          "Conversation history is too large for the direct endpoint; use session.conversation.page and session.conversation.entryChunk.",
        );
      }
      return history;
    }
    case "session.conversation.page":
      return runtime.sessions.conversationPage(
        requireRecord(request.params) as unknown as RuntimeConversationHistoryPageInput,
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.conversation.entryChunk":
      return runtime.sessions.conversationEntryChunk(
        requireRecord(request.params) as unknown as RuntimeConversationHistoryEntryChunkInput,
        runtimeReadOptions(request.params, requestSignal),
      );
    case "session.view.observe": {
      const subscriptionId = requireStringParam(request.params, "subscriptionId");
      const sessionId = requireStringParam(request.params, "sessionId");
      let first: ClientSessionView | undefined;
      const observation = await runtime.sessions.observeView(sessionId, (view) => {
        if (first === undefined) first = view;
        else options.notify?.(createRuntimeDaemonNotification('session.view', { subscriptionId, view }));
      }, { onStatus: (status) => {
        options.notify?.(createRuntimeDaemonNotification('session.view', { subscriptionId, status }));
      }, ...(requireRecord(request.params).bounds === 'item' ? { bounds: 'item' as const } : {}) });
      if (requestSignal.aborted) {
        observation.close();
        throw daemonError('read_cancelled', 'Session observation was cancelled.');
      }
      closeSubscription(subscriptionId);
      rememberSubscription(subscriptionId, observation);
      return { view: first };
    }
    case "session.view.close":
      return { ok: closeSubscription(requireStringParam(request.params, 'subscriptionId')) };
    case "session.view.item":
      return runtime.sessions.readViewItem(requireStringParam(request.params, 'sessionId'),
        requireStringParam(request.params, 'itemId'), requireRecord(request.params));
    case "session.history.resolveTurn": {
      const params = requireRecord(request.params);
      try {
        const result = await runtime.sessions.resolveHistoryTurn(requireStringParam(params, 'sessionId'),
          params.selector as import('@kodax-ai/coding/client-contract').ClientHistoryTurnSelector,
          runtimeReadOptions(params, requestSignal));
        if (params.contractVersion === 2 || result.status !== 'ready') return result;
        // beta.3 clients validate exact result keys, including the nested boundary.
        return { status: 'ready', historyBoundary: { entryId: result.historyBoundary.entryId,
          sourceRevision: result.historyBoundary.sourceRevision }, expectedHead: result.expectedHead,
          turnIndex: result.turnIndex, excerpt: result.excerpt, hasLaterTurn: result.hasLaterTurn };
      } catch (error) {
        if (params.contractVersion !== 2 && isRecord(error) && error.code === 'resync_required') {
          return { status: 'stale', reason: isRecord(error.data) && typeof error.data.reason === 'string'
            ? error.data.reason : 'source_changed' };
        }
        throw error;
      }
    }
    case "session.observe": {
      const subscriptionId = createSubscriptionId();
      const sessionId = requireStringParam(request.params, "sessionId");
      const observation = await runtime.sessions.observe(
        sessionId,
        (event) =>
          notify(
            subscriptionId,
            augmentRuntimeEventRequirements(event, runRequirementSource),
          ),
        { ...runtimeReadOptions(request.params, requestSignal), deliverHandoffEvents: true },
      );
      if (requestSignal.aborted) {
        observation.close();
        throw daemonError(
          "read_cancelled",
          "Runtime Session observation was cancelled.",
        );
      }
      rememberSubscription(subscriptionId, observation);
      void observation.invalidated
        .then((invalidation) => {
          try {
            options.notify?.(
              createRuntimeDaemonNotification("observation.invalidated", {
                subscriptionId,
                sessionId,
                invalidation,
              }),
            );
          } finally {
            closeSubscription(subscriptionId);
          }
        })
        .catch((error: unknown) => {
          emitKodaXDiagnostic({
            source: "runtime.daemon.server",
            level: "error",
            message:
              `Failed to deliver Session observation invalidation for ${sessionId}.`,
            detail: error,
          });
        });
      return {
        subscriptionId,
        snapshot: augmentObservationRunRequirements(
          observation.snapshot,
          runRequirementSource,
        ),
      };
    }
    case "session.diagnostics":
      return runtime.sessions.diagnostics(
        requireRecord(
          request.params,
        ) as unknown as RuntimeSessionDiagnosticsInput,
      );
    case "session.side.open":
      await assertAdmittedSessionId(runtime, requireStringField(requireRecord(request.params), "sessionId"));
      return runtime.sessions.openSide(requireStringField(requireRecord(request.params), "sessionId"));
    case "session.fork": {
      const params = requireRecord(request.params);
      await assertAdmittedSessionId(
        runtime,
        requireStringField(params, "sessionId"),
      );
      return runtime.sessions.fork(params as unknown as RuntimeForkSessionInput);
    }
    case "session.recover": {
      const params = requireRecord(request.params);
      await assertAdmittedSessionId(
        runtime,
        requireStringField(params, "sessionId"),
      );
      return runtime.sessions.recover(
        params as unknown as RuntimeRecoverSessionInput,
      );
    }
    case "session.notice.append":
      return runtime.sessions.appendNotice(
        requireRecord(request.params) as unknown as RuntimeAppendNoticeInput,
      );
    case "session.goal.get": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      return runtime.sessions.readGoal(sessionId);
    }
    case "session.goal.create": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      const tokenBudget = optionalIntegerField(params, "tokenBudget");
      return runtime.sessions.createGoal({
        sessionId,
        objective: requireStringField(params, "objective"),
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
    }
    case "session.goal.pause": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      return runtime.sessions.pauseGoal(sessionId);
    }
    case "session.goal.resume": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      const tokenBudget = optionalIntegerField(params, "tokenBudget");
      return runtime.sessions.resumeGoal(sessionId, tokenBudget !== undefined ? { tokenBudget } : undefined);
    }
    case "session.goal.clear": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      await runtime.sessions.clearGoal(sessionId);
      return { ok: true };
    }
    case "session.goal.charge": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      const tokens = optionalIntegerField(params, "tokens");
      if (tokens === undefined) throw daemonError("invalid_params", "session.goal.charge requires tokens.");
      await runtime.sessions.chargeGoal({ sessionId, tokens });
      return { ok: true };
    }
    case "session.lineage.get": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      return runtime.sessions.readLineage(sessionId);
    }
    case "session.lineage.label": {
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      await assertAdmittedSessionId(runtime, sessionId);
      const label = optionalStringField(params, "label");
      return runtime.sessions.labelEntry({
        sessionId,
        selector: requireStringField(params, "selector"),
        ...(label !== undefined ? { label } : {}),
      });
    }
    case "session.rewind": {
      const params = requireRecord(request.params);
      try {
        return await runtime.sessions.rewind(params as unknown as RuntimeRewindSessionInput);
      } catch (error) {
        if (params.contractVersion !== 2 && isRecord(error) && error.code === 'resync_required'
          && isRecord(error.data) && error.data.reason === 'head_changed') {
          throw daemonError('conflict', error instanceof Error ? error.message : 'Session head changed.');
        }
        throw error;
      }
    }
    case "session.identityAlias.confirm":
      return runtime.sessions.confirmIdentityAlias(
        requireRecord(request.params) as unknown as RuntimeConfirmIdentityAliasInput,
      );
    case "session.active_entry.set":
    case "session.activeEntry.set":
      return runtime.sessions.setActiveEntry(
        requireRecord(request.params) as unknown as RuntimeSetActiveEntryInput,
      );
    case "session.compact":
      return compactSession(options, { principalId, subject, clientName, clientVersion, reverseBridge }, requireRecord(request.params));
    case "session.archive":
      await runtime.sessions.archive(
        requireStringParam(request.params, "sessionId"),
      );
      return { ok: true };
    case "session.unarchive":
      await runtime.sessions.unarchive(
        requireStringParam(request.params, "sessionId"),
      );
      return { ok: true };
    case "session.delete":
      await runtime.sessions.delete(
        requireStringParam(request.params, "sessionId"),
      );
      return { ok: true };
    case "session.settings.get":
      return runtime.sessions.getSettings(
        requireStringParam(request.params, "sessionId"),
      );
    case "session.settings.getVersioned":
      return runtime.sessions.getSettingsVersioned(
        requireStringParam(request.params, "sessionId"),
      );
    case "session.autoMode.getStats":
      return runtime.sessions.getAutoModeStats(
        requireStringParam(request.params, "sessionId"),
      );
    case "session.settings.update": {
      const params = requireRecord(request.params);
      return runtime.sessions.updateSettings(
        requireStringField(params, "sessionId"),
        requireRecord(params.patch) as unknown as RuntimeSessionSettingsPatch,
      );
    }
    case "session.settings.updateVersioned": {
      const params = requireRecord(request.params);
      return runtime.sessions.updateSettingsVersioned(
        requireStringField(params, "sessionId"),
        requireRecord(params.patch) as unknown as RuntimeSessionSettingsPatch,
        { expectedRevision: requireIntegerField(params, "expectedRevision") },
      );
    }

    case "input.submit": {
      const params = requireRecord(request.params);
      const rawDelivery = params.delivery;
      const delivery = rawDelivery === "immediate" || rawDelivery === "after_turn"
        || rawDelivery === "steer" || rawDelivery === "redirect"
        ? rawDelivery
        : undefined;
      return runtime.runs.acceptInput({
        sessionId: requireStringField(params, "sessionId"),
        inputId: requireStringField(params, "inputId"),
        text: requireStringField(params, "text"),
        ...(delivery !== undefined ? { delivery } : {}),
        ...(params.targetRunId !== undefined
          ? { targetRunId: requireStringField(params, "targetRunId") }
          : {}),
        ...(Array.isArray(params.inputArtifacts)
          ? { inputArtifacts: params.inputArtifacts }
          : {}),
        ...(params.runOptions !== undefined ? { runOptions: requireRecord(params.runOptions) } : {}),
      });
    }
    case "input.withdraw": {
      const params = requireRecord(request.params);
      return runtime.runs.withdrawInput(requireStringField(params, "sessionId"), requireStringField(params, "inputId"));
    }
    case "input.read": {
      const params = requireRecord(request.params);
      return runtime.runs.getInput(
        requireStringField(params, "sessionId"),
        requireStringField(params, "inputId"),
      );
    }
    case "run.recover":
      return recoverRun(options, { principalId, subject, clientName, clientVersion, reverseBridge, runResults }, requireRecord(request.params));
    case "run.start":
      return startRun(options, { principalId, subject, clientName, clientVersion, reverseBridge, runResults }, requireRecord(request.params));
    case "run.input.submit": {
      options.clientLifecycle?.assertAdmission(principalId);
      const params = requireRecord(request.params);
      const sessionId = requireStringField(params, "sessionId");
      const afterRunId = requireStringField(params, "afterRunId");
      const delivery = requireStringField(params, "delivery");
      const afterRun = await runtime.runs.get(afterRunId);
      if (afterRun.sessionId !== sessionId) {
        throw daemonError(
          "conflict",
          `Runtime continuation target ${afterRunId} does not belong to session ${sessionId}.`,
        );
      }
      const queuesBehindActorDurabilityRepair =
        delivery === "after_turn"
        && afterRun.phase === "unknown"
        && afterRun.lifecycleError?.code === "actor_settlement_not_persisted";
      if (
        !isActiveRuntimeRunPhase(afterRun.phase)
        && !queuesBehindActorDurabilityRepair
      ) {
        return {
          accepted: false,
          delivery,
          sessionId,
          afterRunId,
          reason: "stale_run",
        };
      }
      if (delivery === "interrupt") {
        if (afterRun.phase === "queued") {
          return {
            accepted: false,
            delivery,
            sessionId,
            afterRunId,
            reason: "stale_run",
          };
        }
        if (params.credential !== undefined || params.hostTools !== undefined) {
          throw daemonError(
            "invalid_params",
            "Interrupt input cannot replace active-run credential or host-tool bindings.",
          );
        }
        const trustedInputId = `input_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
        return runtime.runs.submitInput({
          ...params,
          sessionId,
          afterRunId,
          delivery: "interrupt",
          trustedInputId,
          assertAdmission: () => options.clientLifecycle?.assertAdmission(principalId),
          origin: {
            principalId,
            ...(subject !== undefined ? { subject } : {}),
            ...(clientName !== undefined ? { clientName } : {}),
            ...(clientVersion !== undefined ? { clientVersion } : {}),
          },
        } as unknown as RuntimeSubmitInput);
      }
      const trustedRunId = `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const trustedInput = (await bindTrustedRunInput({
        params,
        sessionId,
        trustedRunId,
        principalId,
        subject,
        clientName,
        clientVersion,
        reverseBridge,
      })) as unknown as RuntimeSubmitInput;
      const result = await runtime.runs.submitInput({ ...trustedInput,
        assertAdmission: () => options.clientLifecycle?.assertAdmission(principalId),
      } as RuntimeSubmitInput);
      if (result.accepted && result.delivery === "after_turn") {
        const pending = runtime.runs.await(result.runId);
        runResults.remember(result.runId, pending);
      }
      return result;
    }
    case "run.get":
      return augmentRunRequirements(
        await runtime.runs.get(requireStringParam(request.params, "runId")),
        runRequirementSource,
      );
    case "run.list":
      return (
        await runtime.runs.list(
          optionalRecord(request.params) as RuntimeRunFilter | undefined,
        )
      ).map((status) => augmentRunRequirements(status, runRequirementSource));
    case "run.await": {
      const runId = requireStringParam(request.params, "runId");
      const result = runResults.get(runId);
      if (!result) return runtime.runs.await(runId);
      const settled = await result;
      if (isSideId(settled.sessionId)) await runtime.sessions.load(settled.sessionId);
      return settled;
    }
    case "run.abort":
      return runtime.runs.abort(requireStringParam(request.params, "runId"));
    case "session.cancel":
      return runtime.sessions.cancel({
        sessionId: requireStringParam(request.params, "sessionId"),
        expectedRunId: requireStringParam(request.params, "expectedRunId"),
        requestId: requireStringParam(request.params, "requestId"),
      });
    case "run.model.set": {
      return setRunModel(runtime, request.params);
    }
    case "run.setModel": {
      return setRunModel(runtime, request.params);
    }
    case "run.provider.set": {
      const params = requireRecord(request.params);
      await runtime.runs.setProvider(
        requireStringField(params, "runId"),
        requireStringField(params, "provider"),
      );
      return { ok: true };
    }
    case "run.setProvider": {
      const params = requireRecord(request.params);
      await runtime.runs.setProvider(
        requireStringField(params, "runId"),
        requireStringField(params, "provider"),
      );
      return { ok: true };
    }
    case "run.reasoning.set": {
      return setRunReasoning(runtime, request.params);
    }
    case "run.setReasoning": {
      return setRunReasoning(runtime, request.params);
    }

    case "subscription.close":
      return {
        ok: closeSubscription(
          requireStringParam(request.params, "subscriptionId"),
        ),
      };
    case "permission.grants.list":
      return runtime.permissions.listGrants();
    case "permission.grants.revoke": {
      const params = requireRecord(request.params);
      return runtime.permissions.revokeGrant(
        requireStringField(params, "grantId"),
        optionalIntegerField(params, "expectedRevision"),
      );
    }
    case "interaction.list": {
      const filter = optionalRecord(request.params) as
        | { readonly sessionId?: string }
        | undefined;
      await assertAdmittedSessionId(runtime, filter?.sessionId);
      return runtime.interactions.list(filter);
    }
    case "interaction.respond": {
      const params = requireRecord(request.params);
      const requestId = requireStringField(params, "requestId");
      const response = requireRecord(params.response) as unknown as ClientInteractionResponse;
      // Only a question can be answered without a decision, so only those skip the lookup.
      const asked = response.kind.startsWith("question")
        ? undefined
        : (await runtime.interactions.list()).find(item => item.requestId === requestId);
      try {
        const result = await runtime.interactions.respond(requestId, response, optionalStringField(params, "answerId"));
        if (result.accepted && asked?.kind === "permission") {
          reportHostSecurityEvent({
            event: "permission_decided",
            actor: securityActor(options, clientName),
            sessionId: asked.sessionId,
            runId: asked.runId,
            tool: asked.options.toolName,
            // Cancelling or skipping an approval refuses the operation.
            decision: response.kind === "permission" ? response.decision.type : "reject",
          });
        }
        return result;
      } catch (error: unknown) {
        // Runtime input validation uses the runtime code; the wire contract
        // reports malformed or mismatched responses as invalid params.
        if (isRecord(error) && error.code === "invalid_input") {
          throw daemonError(
            "invalid_params",
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      }
    }
    case "credential.register": {
      const params = requireRecord(request.params);
      return reverseBridge.registerCredential({
        leaseId: requireStringField(params, "leaseId"),
        providers: requireStringArrayField(params, "providers"),
        ...(optionalIntegerField(params, "brokerVersion") !== undefined
          ? {
              brokerVersion: requireCredentialBrokerVersion(
                optionalIntegerField(params, "brokerVersion")!,
              ),
            }
          : {}),
        ...(optionalStringField(params, "expiresAt") !== undefined
          ? { expiresAt: optionalStringField(params, "expiresAt")! }
          : {}),
      });
    }
    case "credential.get":
      return reverseBridge.getCredential(
        requireStringParam(request.params, "leaseId"),
      );
    case "credential.revoke":
      return reverseBridge.revokeCredential(
        requireStringParam(request.params, "leaseId"),
      );
    case "credential.supply": {
      const params = requireRecord(request.params);
      const ok = reverseBridge.supplyCredential({
        requestId: requireStringField(params, "requestId"),
        ...(optionalStringField(params, "credential") !== undefined
          ? { credential: optionalStringField(params, "credential") }
          : {}),
        ...(optionalStringField(params, "error") !== undefined
          ? { error: optionalStringField(params, "error") }
          : {}),
      });
      return { ok };
    }
    case "host_tool.register": {
      const params = requireRecord(request.params);
      return reverseBridge.registerHostTools({
        leaseId: requireStringField(params, "leaseId"),
        tools: parseRuntimeHostToolDescriptors(params.tools),
      });
    }
    case "host_tool.get":
      return reverseBridge.getHostTools(
        requireStringParam(request.params, "leaseId"),
      );
    case "host_tool.invocation.get":
      return reverseBridge.getHostToolInvocation(
        requireStringParam(request.params, "invocationId"),
      );
    case "host_tool.revoke":
      return reverseBridge.revokeHostTools(
        requireStringParam(request.params, "leaseId"),
      );
    case "host_tool.complete": {
      const params = requireRecord(request.params);
      const ok = reverseBridge.completeHostTool({
        invocationId: requireStringField(params, "invocationId"),
        ...(params.result !== undefined
          ? {
              result: requireRecord(params.result) as unknown as {
                readonly content: string;
                readonly structuredContent?: unknown;
              },
            }
          : {}),
        ...(optionalStringField(params, "error") !== undefined
          ? { error: optionalStringField(params, "error") }
          : {}),
      });
      return { ok };
    }

    case 'execution.register':
      return reverseBridge.executionBindings.register(requireStringParam(request.params, 'leaseId'));
    case 'execution.revoke':
      return { revoked: reverseBridge.executionBindings.revoke(requireStringParam(request.params, 'leaseId')) };
    case 'execution.complete': {
      const params = requireRecord(request.params);
      return { ok: reverseBridge.executionBindings.complete({ requestId: requireStringField(params, 'requestId'),
        authorization: optionalRecord(params.resolution) as import('../client-host-authorization.js').RuntimeExecutionAuthorization | undefined,
        error: optionalStringField(params, 'error') }) };
    }
    case "workflow.list":
      return runtime.workflows.list(
        optionalRecord(request.params) as RuntimeWorkflowFilter | undefined,
      );
    case "workflow.get":
      return runtime.workflows.get(requireStringParam(request.params, "runId"));
    case "workflow.subscribe": {
      const params = optionalRecord(request.params) ?? {};
      const filter = optionalRecord(params.filter) as
        RuntimeWorkflowFilter | undefined;
      const subscriptionId = createSubscriptionId();
      const subscription = runtime.workflows.subscribe(
        filter ?? {},
        (event) => {
          notify(subscriptionId, event);
        },
        (error) => queueMicrotask(() => {
          closeSubscription(subscriptionId);
          reportSubscriptionFailure(options, params, subscriptionId, error);
        }),
      );
      rememberSubscription(subscriptionId, subscription);
      await subscription.ready;
      return { subscriptionId };
    }
    case "workflow.unsubscribe":
      return {
        ok: closeSubscription(
          requireStringParam(request.params, "subscriptionId"),
        ),
      };
    case "workflow.start":
      return startWorkflow(runtime, { principalId, subject, clientName, clientVersion, reverseBridge }, requireRecord(request.params));
    case "workflow.pause":
      return runtime.workflows.pause(
        requireStringParam(request.params, "runId"),
      );
    case "workflow.resume":
      return runtime.workflows.resume(
        requireStringParam(request.params, "runId"),
      );
    case "workflow.stop":
      return runtime.workflows.stop(
        requireStringParam(request.params, "runId"),
        optionalStringField(requireRecord(request.params), "sessionId") === undefined ? undefined
          : { sessionId: requireStringParam(request.params, "sessionId") },
      );

    default:
      throw daemonError(
        "method_not_found",
        `Runtime daemon method is not implemented: ${request.method}`,
      );
  }
  };
  return runProductExecution(options, { principalId, subject, clientName, clientVersion, reverseBridge }, request.method, request.params, dispatch);
}

/** The Host-wide parts a Product execution needs. */
export type ProductExecutionHost = Pick<RuntimeDaemonDispatcherOptions, 'runtime' | 'clientLifecycle' | 'reverseBridgeHub'>;
/** The client a Product execution acts for. */
export type ProductExecutionClient = Pick<RuntimeDaemonConnectionState,
  'principalId' | 'subject' | 'clientName' | 'clientVersion' | 'reverseBridge'>;

/**
 * Runs a request as the Product execution it asks for: a client that asked to
 * exit starts none, the leases it brings or its Session binds are checked, and
 * `dispatch` runs with the execution context its Runs bind to. A request that
 * starts no Product execution and brings no authorization just runs.
 */
export async function runProductExecution<T>(
  host: ProductExecutionHost, client: ProductExecutionClient, method: RuntimeDaemonMethod, rawParams: unknown, dispatch: () => Promise<T>,
): Promise<T> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const authorization = isRecord(rawParams) ? optionalRecord(rawParams.authorization) : undefined;
  if (method === 'agents.spawn' || method === 'agents.followup') {
    if (authorization?.binding !== undefined || authorization?.businessBinding !== undefined) throw daemonError('invalid_params', 'Independent Actors require their own declarations.');
    if (authorization?.profile !== undefined) throw daemonError('invalid_params', 'Root profiles do not replace independent Actor declarations.');
    if (authorization?.workflowHostPolicy !== undefined) throw daemonError('invalid_params', 'Workflow ceilings bind to Product Runs, not independent Actor admissions.');
    host.clientLifecycle?.assertAdmission(principalId);
    const params = requireRecord(rawParams);
    if (authorization !== undefined && params.credential !== undefined) throw daemonError('invalid_params', 'Use one Actor authorization binding.');
    return dispatch();
  }
  const productExecution = ['input.submit', 'input.withdraw', 'invocations.executeCommand', 'invocations.startReview',
    'invocations.startAgentsLean', 'workflow.start', 'run.recover'].includes(method);
  if (authorization === undefined && !productExecution) return dispatch();
  host.clientLifecycle?.assertAdmission(principalId);
  const params = requireRecord(rawParams);
  if (authorization !== undefined && (params.credential !== undefined || params.hostTools !== undefined)) {
    throw daemonError('invalid_params', 'Use one execution authorization binding.');
  }
  const requestSessionId = method === 'run.recover' ? (await runtime.runs.get(requireStringField(params, 'runId'))).sessionId
    : optionalStringField(params, 'sessionId');
  const assertAdmission = () => host.clientLifecycle?.assertAdmission(principalId);
  const ownLeases = params.credential !== undefined || params.hostTools !== undefined
    || authorization?.credential !== undefined || authorization?.hostTools !== undefined || authorization?.binding !== undefined;
  const sessionBinding = method === 'input.withdraw' || !requestSessionId ? undefined
    : await sessionExecution(runtime, requestSessionId, host.reverseBridgeHub, ownLeases);
  const createContext = (approved: Record<string, unknown> | undefined, intentKey?: string, sessionId = requestSessionId,
    bound = sessionBinding): ProductExecutionContext => {
    const boundLeases = bound?.leases;
    const deferred = optionalRecord(approved?.binding);
    if (deferred !== undefined) {
      if (!sessionId || !['input.submit', 'run.recover'].includes(method)
        || Object.keys(approved!).some(key => key !== 'binding')) throw daemonError('invalid_params', 'Use a standalone binding reference for Product input or recovery.');
      const leaseId = requireStringField(deferred, 'leaseId');
      const key = JSON.stringify([principalId, sessionId, 'binding', leaseId]);
      return { key, intentKey, principalId, subject, sessionId, assertAdmission,
        bindingAvailable: reverseBridge.executionBindings.captureAvailability(leaseId),
        async resolve(input, signal) {
          assertAdmission();
          if (input.sessionId !== sessionId) throw daemonError('permission_denied', 'Execution binding belongs to another Session.');
          const resolved = await reverseBridge.executionBindings.resolve(leaseId, input, signal);
          assertAdmission();
          if (resolved.businessBinding === undefined) throw daemonError('execution_binding_rejected', 'Main did not provide a committed business binding.');
          return createContext(resolved as Record<string, unknown>, intentKey ?? key);
        },
        async bindRun() { throw daemonError('execution_binding_unavailable', 'Execution binding has not been resolved.'); },
      };
    }
    const credential = optionalRecord(approved?.credential ?? (method === 'run.recover' ? params.credential : undefined));
    const hostTools = optionalRecord(approved?.hostTools ?? (method === 'run.recover' ? params.hostTools : undefined));
    const workflowHostPolicy = optionalRecord(approved?.workflowHostPolicy);
    const requestedProfile = approved?.profile as RuntimeExecutionProfile | undefined;
    const explicitTools = approved?.tools === undefined ? undefined : requireStringArrayField(approved, 'tools');
    const profile = explicitTools === undefined ? requestedProfile : { ...requestedProfile,
      tools: explicitTools.filter(name => requestedProfile?.tools === undefined || requestedProfile.tools.includes(name)) };
    if ((credential !== undefined || hostTools !== undefined) && !sessionId) throw daemonError('invalid_params', 'Execution leases require a Session identity.');
    if (approved !== undefined && credential === undefined && hostTools === undefined && workflowHostPolicy === undefined && profile === undefined) {
      throw daemonError('invalid_params', 'Execution authorization requires a lease or Workflow policy.');
    }
    const bindingSnapshot = approved?.businessBinding === undefined ? undefined
      : parseExecutionBindingSnapshot({ businessBinding: approved.businessBinding,
        ...(profile?.defaultSkill === undefined ? {} : { defaultSkill: profile.defaultSkill }) });
    if (approved?.businessBinding !== undefined && !bindingSnapshot) throw daemonError('execution_binding_rejected', 'Invalid committed business binding snapshot.');
    // A client's own leases are its instance's. The leases a Session binds serve whoever the Session
    // admits, so there the key names the person, and their other client holds the same authority.
    const holder = authorization === undefined && boundLeases !== undefined ? subject ?? principalId : principalId;
    const key = approved === undefined ? undefined : JSON.stringify([holder, sessionId,
      credential === undefined ? null : [credential.leaseId, credential.mode === 'scoped'
        ? [...requireStringArrayField(credential, 'providers')].sort() : credential.provider], hostTools?.leaseId ?? null,
      ...(workflowHostPolicy === undefined ? [] : [[workflowHostPolicy.maxAgents ?? null, workflowHostPolicy.tokenBudget ?? null]]),
      ...(profile === undefined ? [] : [profile]), ...(bindingSnapshot === undefined ? [] : [bindingSnapshot])]);
    return { key, intentKey, principalId, subject, sessionId, profile, bindingSnapshot,
      bindingAvailable: reverseBridge.executionBindings.captureAvailability(),
      authorization: approved as import('../client-host-authorization.js').RuntimeExecutionAuthorization | undefined,
      ...(!approved && !credential && !hostTools ? { defaultForSession: (target: string) => createContext(undefined, undefined, target, {}) } : {}),
      ...(ownLeases || !sessionId || method !== 'input.submit' ? {} : { async refresh() {
        // A queued input reports any lender that is away the same way, so it stays queued and says why.
        const now = await sessionExecution(runtime, sessionId, host.reverseBridgeHub, false).catch((error: unknown) => {
          if (isRecord(error) && error.code === 'host_tool_unavailable') {
            throw daemonError('execution_binding_unavailable', String(error.message), { reason: 'lease_holder_away' });
          }
          throw error;
        });
        return createContext(now.leases === undefined ? authorization : { ...authorization, ...now.leases.approved }, intentKey ?? key, sessionId, now);
      } }),
      // What the Session fixes holds over what a client brings for one input.
      defaultSkill: bound?.defaultSkill ?? profile?.defaultSkill, assertAdmission,
      async bindRun(runInput, runId, baseExtensionRuntime) {
        assertAdmission();
        const bound = await bindTrustedRunInput({ params: { ...runInput,
          ...(credential !== undefined ? { credential } : {}), ...(hostTools !== undefined ? { hostTools } : {}),
          ...(workflowHostPolicy !== undefined ? { options: { ...runInput.options, workflowHostPolicy } } : {}),
        }, profile, sessionId: runInput.sessionId, trustedRunId: runId, principalId, subject, clientName, clientVersion,
          reverseBridge: boundLeases?.bridge ?? reverseBridge, ...(boundLeases !== undefined ? { leasesBoundBySession: true as const } : {}),
          baseExtensionRuntime, trustedProductPreparation: true }) as unknown as RuntimeStartRunInput;
        return bindingSnapshot === undefined ? bound : { ...bound, options: { ...bound.options, executionBinding: bindingSnapshot } };
      },
    };
  };
  let context = createContext(sessionBinding?.leases === undefined ? authorization : { ...authorization, ...sessionBinding.leases.approved });
  if (method === 'run.recover' && context.resolve !== undefined) {
    const status = await runtime.runs.get(requireStringField(params, 'runId'));
    const original = status.executionBinding;
    context = await context.resolve({ phase: 'recovery', sessionId: status.sessionId, recovery: {
      runId: status.runId, ...(original === undefined ? {} : { snapshot: original }), profile: {
        agentProfile: status.effectiveConfig?.agentProfile, taskVerification: status.effectiveConfig?.verification,
        defaultSkill: original?.defaultSkill,
        requiredWorkMode: status.requiredWorkMode,
      },
    } });
    if (original !== undefined && !isDeepStrictEqual(context.bindingSnapshot?.businessBinding, original.businessBinding)) {
      throw daemonError('execution_binding_changed', 'Recovery must retain the originally admitted business identity.');
    }
  }
  return withProductExecution(context, dispatch);
}

/** A Run started as this client, its end kept for the client to wait on. */
export async function startRun(
  host: ProductExecutionHost, client: ProductExecutionClient & Pick<RuntimeDaemonConnectionState, 'runResults'>, params: Record<string, unknown>,
): Promise<{ readonly runId: string; readonly sessionId: string; readonly turnId?: string; readonly warnings?: readonly string[] }> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge, runResults } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const sessionId = requireStringField(params, "sessionId");
  const trustedRunId = `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const trustedInput = (await bindTrustedRunInput({
    params,
    sessionId,
    trustedRunId,
    principalId,
    subject,
    clientName,
    clientVersion,
    reverseBridge,
  })) as unknown as RuntimeStartRunInput;
  const handle = await runtime.runs.start(trustedInput);
  runResults.remember(handle.runId, handle.result);
  return {
    runId: handle.runId,
    sessionId: handle.sessionId,
    ...(handle.turnId !== undefined ? { turnId: handle.turnId } : {}),
    ...(handle.warnings !== undefined ? { warnings: handle.warnings } : {}),
  };
}

/** Takes up a Run that stopped, for the client that started it. */
export async function recoverRun(
  host: ProductExecutionHost, client: ProductExecutionClient & Pick<RuntimeDaemonConnectionState, 'runResults'>, params: Record<string, unknown>,
): Promise<{ readonly runId: string; readonly sessionId: string; readonly turnId?: string }> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge, runResults } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const runId = requireStringField(params, 'runId');
  const status = await runtime.runs.get(runId);
  if (!sameRequester(status.origin, { principalId, subject })) throw daemonError('permission_denied', 'Generation recovery requires the original principal.');
  const execution = currentProductExecution();
  const authorization = execution?.authorization ?? optionalRecord(params.authorization);
  const bound = await bindTrustedRunInput({ params: { ...params, ...authorization }, profile: execution?.profile,
    sessionId: status.sessionId, trustedRunId: runId,
    principalId, subject, clientName, clientVersion, reverseBridge });
  const handle = await runtime.runs.recover({ ...bound, runId } as Parameters<typeof runtime.runs.recover>[0]);
  runResults.remember(handle.runId, handle.result);
  return { runId: handle.runId, sessionId: handle.sessionId, ...(handle.turnId ? { turnId: handle.turnId } : {}) };
}

export async function resumeRun(
  host: ProductExecutionHost,
  client: ProductExecutionClient & Pick<RuntimeDaemonConnectionState, 'runResults'>,
  params: Record<string, unknown>,
): Promise<{ readonly runId: string; readonly sessionId: string; readonly turnId?: string }> {
  const { runtime } = host;
  if (!runtime.runs.resume) throw daemonError('method_not_found', 'Run resume is unavailable.');
  const { principalId, subject, clientName, clientVersion, reverseBridge, runResults } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const runId = requireStringField(params, 'runId');
  const status = await runtime.runs.get(runId);
  if (!sameRequester(status.origin, { principalId, subject })) throw daemonError('permission_denied', 'Run resume requires the original principal.');
  const execution = currentProductExecution();
  const authorization = execution?.authorization ?? optionalRecord(params.authorization);
  const bound = await bindTrustedRunInput({ params: { ...params, ...authorization }, profile: execution?.profile,
    sessionId: status.sessionId, trustedRunId: runId,
    principalId, subject, clientName, clientVersion, reverseBridge });
  const handle = await runtime.runs.resume({
    ...bound,
    runId,
    ...(typeof params.requestId === 'string' ? { requestId: params.requestId } : {}),
    ...(typeof params.note === 'string' ? { note: params.note } : {}),
    ...(Array.isArray(params.inputArtifacts) ? { inputArtifacts: params.inputArtifacts } : {}),
  } as Parameters<NonNullable<typeof runtime.runs.resume>>[0]);
  runResults.remember(handle.runId, handle.result);
  return { runId: handle.runId, sessionId: handle.sessionId, ...(handle.turnId ? { turnId: handle.turnId } : {}) };
}

/** Sends the bridge's calls, which have protocol v2's shape, as the v1 notifications a v1 client takes. */
function v1ReverseCalls(
  notify: RuntimeDaemonNotificationSink, bridge: () => RuntimeDaemonReverseBridge,
): RuntimeDaemonReverseCallSink {
  return call => notify(v1ReverseNotification(call, bridge()));
}

function v1ReverseNotification(call: RuntimeDaemonReverseCall, bridge: RuntimeDaemonReverseBridge): RuntimeDaemonNotification {
  if (call.method === 'execution.resolve') return createRuntimeDaemonNotification(call.method, call.params);
  const { params } = call;
  if (params.kind === 'host_tool') {
    const { callId, leaseId, tool, sessionId, runId, input, sideEffect } = params;
    return createRuntimeDaemonNotification('host_tool.invoke', { invocationId: callId, leaseId, toolName: tool, sessionId, runId, input, sideEffect });
  }
  // v1 registration carries no reviewFacts, so the bridge never asks a v1 client; the review falls back to the input alone.
  if (params.kind === 'host_tool_review') throw new Error('A v1 connection takes no tool review request.');
  const { callId, leaseId, provider, sessionId, target, purpose } = params;
  // A version-1 lease takes a request that names only its Run.
  if (bridge.getCredential(leaseId)?.brokerVersion !== 2) {
    return createRuntimeDaemonNotification('credential.request', { requestId: callId, leaseId, provider, sessionId, runId: target.runId });
  }
  const { credentialContextVersion, rejectedCredentialFingerprint, connectionFingerprint } = params;
  return createRuntimeDaemonNotification('credential.request', {
    requestId: callId, leaseId, provider, sessionId, brokerVersion: 2,
    ...(credentialContextVersion !== undefined ? { credentialContextVersion } : {}),
    ...(rejectedCredentialFingerprint !== undefined ? { rejectedCredentialFingerprint } : {}),
    ...(connectionFingerprint !== undefined ? { connectionFingerprint } : {}),
    target, purpose,
  });
}

/** Summarises a Session's conversation for this client, with the key a lease it holds lends when it names one. */
export async function compactSession(
  host: Pick<ProductExecutionHost, 'runtime' | 'clientLifecycle'>, client: ProductExecutionClient, params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['sessions']['compact']>>> {
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const sessionId = requireStringField(params, 'sessionId');
  // The credential identity of a compaction is a short-lived id the Host mints, as a Run's id is, never one a client names.
  const operationId = `compact_${randomUUID().replace(/-/g, '')}`;
  const origin = { principalId, subject, clientName, clientVersion };
  const binding = optionalRecord(params.credential);
  if (binding === undefined) return host.runtime.sessions.compact({ ...params, operationId, origin } as unknown as RuntimeCompactSessionInput);
  if (binding.mode !== 'scoped') throw daemonError('client_upgrade_required', 'Manual compaction requires a scoped v2 credential binding.');
  const provider = optionalStringField(params, 'provider');
  if (provider !== undefined && !requireStringArrayField(binding, 'providers').includes(provider)) {
    throw daemonError('credential_unavailable', 'Manual compaction Provider is outside the scoped credential binding.');
  }
  const providerCredentialAccess = bindTrustedScopedCredentialAccess({
    binding, sessionId, target: { kind: 'operation', operation: 'session.compact', operationId }, reverseBridge,
  });
  return host.runtime.sessions.compact({ ...params, sessionId, providerCredentialAccess, operationId, origin } as unknown as RuntimeCompactSessionInput);
}

/** Asks a provider which reasoning efforts a model takes, with the key a lease of this client lends when it names one. */
export function probeReasoningEfforts(
  runtime: KodaXRuntime, reverseBridge: RuntimeDaemonReverseBridge, params: Record<string, unknown>,
): ReturnType<KodaXRuntime['catalog']['probeReasoningEfforts']> {
  const binding = optionalRecord(params.credential);
  const provider = requireStringField(params, 'provider');
  const operationId = `probe_${randomUUID().replace(/-/g, '')}`;
  if (binding && binding.mode !== 'scoped') throw daemonError('client_upgrade_required', 'Provider probing requires a scoped v2 credential binding.');
  const access = binding ? bindTrustedScopedCredentialAccess({ binding,
    // A catalog maintenance request has an operation-owned scope, not a persisted Session.
    sessionId: operationId, target: { kind: 'operation', operation: 'provider.reasoning.probe', operationId }, reverseBridge }) : undefined;
  if (access && !access.allowedProviders.includes(provider)) throw daemonError('credential_unavailable', 'Probe provider is outside the credential binding.');
  return runtime.catalog.probeReasoningEfforts({ provider, model: optionalStringField(params, 'model'), efforts: requireStringArrayField(params, 'efforts'),
    ...(binding ? { credential: binding } : {}), ...(access ? { providerCredentialAccess: access } : {}) } as Parameters<KodaXRuntime['catalog']['probeReasoningEfforts']>[0]);
}

export interface VerifyProviderParams {
  readonly provider?: string;
  readonly draft?: Readonly<Record<string, unknown>>;
  readonly model?: string;
  readonly apiKey?: string;
  readonly credential?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface VerifyProviderResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus?: number;
  };
}

function scrubVerifySecret(message: string, secret: string | undefined): string {
  if (!secret) return message;
  const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return message.replace(new RegExp(escaped, 'g'), '[REDACTED_CREDENTIAL]');
}

function toVerifyProviderResult(
  result: KodaXVerifyCredentialResult,
  apiKey: string | undefined,
): VerifyProviderResult {
  const latencyMs = Math.max(0, Math.round(result.durationMs));
  if (result.ok) return { ok: true, latencyMs };
  const message = scrubVerifySecret(result.message ?? 'Provider verification failed.', apiKey);
  return {
    ok: false,
    latencyMs,
    error: {
      code: result.error ?? 'unknown',
      message,
      ...(result.status !== undefined && Number.isInteger(result.status) ? { httpStatus: result.status } : {}),
    },
  };
}

interface ResolvedVerifyTarget {
  readonly targetName: string;
  readonly runVerify: (signal: AbortSignal | undefined) => Promise<KodaXVerifyCredentialResult>;
}

function buildUnconfiguredDraftResult(
  draftConfig: KodaXCustomProviderConfig,
  targetName: string,
): KodaXVerifyCredentialResult {
  const strategy = draftConfig.verifyStrategy
    ?? (draftConfig.protocol === 'anthropic'
      ? 'count-tokens'
      : draftConfig.protocol === 'openai'
        ? 'models-list'
        : 'minimal-message');
  return {
    ok: false,
    error: 'unconfigured',
    strategy,
    durationMs: 0,
    approxTokensSpent: 0,
    message: draftConfig.apiKeyEnv
      ? `Environment variable "${draftConfig.apiKeyEnv}" is not set for provider "${targetName}"`
      : `No API key is configured for provider "${targetName}"`,
  };
}

function resolveVerifyTarget(
  params: VerifyProviderParams,
  hasCredentialBinding: boolean,
): ResolvedVerifyTarget {
  if (params.draft !== undefined) {
    const draftConfig = params.draft as unknown as KodaXCustomProviderConfig;
    try {
      validateCustomProviderConfig(draftConfig);
    } catch (error: unknown) {
      throw daemonError('invalid_params', error instanceof Error ? error.message : String(error));
    }
    const ephemeral = createCustomProvider(draftConfig);
    const targetName = ephemeral.name;
    return {
      targetName,
      runVerify: async (signal) => {
        if (
          params.apiKey === undefined
          && !hasCredentialBinding
          && draftConfig.verifyStrategy !== 'unsupported'
          && !ephemeral.isConfigured()
        ) {
          return buildUnconfiguredDraftResult(draftConfig, targetName);
        }
        return ephemeral.verifyCredential({
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      },
    };
  }

  const targetName = params.provider!;
  if (!isKnownProvider(targetName)) {
    throw daemonError('not_found', `Unknown provider: "${targetName}".`, { reason: 'provider_not_found' });
  }
  return {
    targetName,
    runVerify: (signal) => verifyProviderCredential(targetName, {
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }),
  };
}

/**
 * Verifies a registered provider or an ephemeral custom provider draft without
 * persisting to disk or mutating global provider registries.
 */
export async function verifyProvider(
  reverseBridge: RuntimeDaemonReverseBridge,
  params: VerifyProviderParams,
): Promise<VerifyProviderResult> {
  if ((params.provider === undefined) === (params.draft === undefined)) {
    throw daemonError('invalid_params', 'Send either provider or draft, and not both.');
  }
  if (params.apiKey !== undefined && params.credential !== undefined) {
    throw daemonError('invalid_params', 'Send either apiKey or leases.credential, and not both.');
  }
  const binding = optionalRecord(params.credential);
  if (binding && binding.mode !== 'scoped') {
    throw daemonError('client_upgrade_required', 'Provider verification requires a scoped v2 credential binding.');
  }

  const { targetName, runVerify } = resolveVerifyTarget(params, binding !== undefined);
  const operationId = `verify_${randomUUID().replace(/-/g, '')}`;
  const access = binding ? bindTrustedScopedCredentialAccess({
    binding,
    sessionId: operationId,
    target: { kind: 'operation', operation: 'provider.verify', operationId },
    reverseBridge,
  }) : undefined;
  if (access && !access.allowedProviders.includes(targetName)) {
    throw daemonError('credential_unavailable', 'Verify provider is outside the credential binding.');
  }

  const combinedSignal = params.signal && access?.signal
    ? AbortSignal.any([params.signal, access.signal])
    : (params.signal ?? access?.signal);

  const scope = access ? createProviderCredentialLeaseScope(access) : undefined;
  try {
    const raw = params.apiKey !== undefined
      ? await runWithProviderCredential(targetName, params.apiKey, () => runVerify(combinedSignal))
      : scope !== undefined
        ? await runWithProviderCredentialLeaseScope(scope, () => runVerify(combinedSignal))
        : await runVerify(combinedSignal);
    return toVerifyProviderResult(raw, params.apiKey);
  } finally {
    scope?.close();
  }
}

/**
 * Checks that this connection holds the leases a policy binds, and records
 * which client instance that is. Only an instance that can come back may bind,
 * since the binding outlives the connection.
 */
export function bindSessionLeases(policy: unknown, bridge: RuntimeDaemonReverseBridge, holder: string | undefined): unknown {
  const leases = isRecord(policy) ? optionalRecord(policy.leases) : undefined;
  if (leases === undefined) return policy;
  if (leases.holder !== undefined) throw daemonError('invalid_params', 'The Host records who holds the leases of a Session.');
  const credential = optionalStringField(leases, 'credential');
  const hostTools = optionalStringField(leases, 'hostTools');
  if (credential === undefined && hostTools === undefined) return policy;
  if (holder === undefined) {
    throw daemonError('invalid_params', 'Binding leases to a Session needs a client that connects with an instanceSecret.',
      { reason: 'instance_identity_required' });
  }
  if ((credential !== undefined && bridge.getCredential(credential) === undefined)
    || (hostTools !== undefined && bridge.peekHostTools(hostTools) === undefined)) {
    throw daemonError('not_found', 'This client instance holds no such lease.', { reason: 'lease_not_found' });
  }
  return { ...policy as Record<string, unknown>, leases: { ...leases, holder } };
}

/** What the policy of a Session decides for a Run a request starts there: the leases it binds and its default Skill. */
interface SessionExecution {
  readonly leases?: { readonly approved: Record<string, unknown>; readonly bridge: RuntimeDaemonReverseBridge };
  readonly defaultSkill?: NonNullable<ClientSessionPolicy['defaultSkill']>;
}

async function sessionExecution(
  runtime: KodaXRuntime, sessionId: string, hub: RuntimeDaemonReverseBridgeHub | undefined, ownLeases: boolean,
): Promise<SessionExecution> {
  const { policy } = await runtime.sessions.load(sessionId);
  const leases = sessionLeaseAuthorization(policy?.leases, hub, ownLeases);
  return {
    ...(leases === undefined ? {} : { leases }),
    ...(policy?.defaultSkill === undefined ? {} : { defaultSkill: policy.defaultSkill }),
  };
}

/**
 * How a Session wake's turn runs on this Host (FEATURE_323): on the leases the
 * Session binds, through the instance that holds them, as its requester; undefined
 * when the Session binds none. A holder that is away makes the wake wait for it.
 */
export async function sessionWakeExecution(
  host: ProductExecutionHost, sessionId: string, requester: RuntimeRequester | undefined,
): Promise<ProductExecutionContext | undefined> {
  const bound = await sessionExecution(host.runtime, sessionId, host.reverseBridgeHub, false).catch((error: unknown) => {
    if (isRecord(error) && error.code === 'host_tool_unavailable') {
      throw daemonError('execution_binding_unavailable', String(error.message), { reason: 'lease_holder_away' });
    }
    throw error;
  });
  if (bound.leases === undefined) return undefined;
  // Every wake a Host produces names the turn it came from; one that names nobody acts for the Session.
  return runProductExecution(host, { principalId: requester?.principalId ?? 'session-wake', subject: requester?.subject,
    reverseBridge: bound.leases.bridge }, 'input.submit', { sessionId }, async () => currentProductExecution());
}

/**
 * The leases a Session binds, as the execution authorization of a Run there,
 * and the bridge of the instance that holds them. A Run there brings none of
 * its own. One that needs the key is refused while the holder is away; a tool
 * call waits for it instead.
 */
function sessionLeaseAuthorization(
  leases: ClientSessionLeases | undefined, hub: RuntimeDaemonReverseBridgeHub | undefined, ownLeases: boolean,
): { readonly approved: Record<string, unknown>; readonly bridge: RuntimeDaemonReverseBridge } | undefined {
  if (leases?.holder === undefined || (leases.credential === undefined && leases.hostTools === undefined)) return undefined;
  if (ownLeases) throw daemonError('invalid_params', 'This Session binds the leases its Runs use.', { reason: 'lease_bound_by_session' });
  const bridge = hub?.heldBy(leases.holder);
  const credential = leases.credential === undefined ? undefined : bridge?.getCredential(leases.credential);
  if (leases.credential !== undefined && (credential === undefined || !bridge!.isConnected())) {
    throw daemonError('execution_binding_unavailable', 'The client that lends this Session its key is away.', { reason: 'lease_holder_away' });
  }
  if (bridge === undefined || (leases.hostTools !== undefined && bridge.peekHostTools(leases.hostTools) === undefined)) {
    throw daemonError('host_tool_unavailable', 'The client that lends this Session its tools has not registered them since the Host started.',
      { reason: 'lease_holder_away' });
  }
  return { bridge, approved: {
    ...(credential !== undefined ? { credential: { leaseId: credential.id, mode: 'scoped', providers: [...credential.providers] } } : {}),
    ...(leases.hostTools !== undefined ? { hostTools: { leaseId: leases.hostTools } } : {}),
  } };
}

/** Starts a child the client asks for, on the leases it sends or its Session binds. */
export async function spawnActor(
  host: ProductExecutionHost, client: ProductExecutionClient, params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['agents']['spawn']>>> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const sessionId = requireStringField(params, "sessionId");
  const actorInput = requireRecord(params.input);
  const actorKind = optionalStringField(actorInput, "kind") ?? "native";
  if (actorKind !== 'native' && (optionalRecord(params.authorization)?.tools !== undefined
    || optionalRecord(params.authorization)?.hostTools !== undefined)) {
    throw daemonError('invalid_params', 'External Actors cannot bind native tools or a Host Tool runtime.');
  }
  // A Session lends its leases to native children only: the others bind no Host tools, and an external one runs on its own credentialRef.
  const { authorization: actorAuthorization, bridge } = actorKind === 'native'
    ? await actorLeases(runtime, sessionId, params, host.reverseBridgeHub, reverseBridge)
    : { authorization: optionalRecord(params.authorization), bridge: reverseBridge };
  const credentialBinding = optionalRecord(actorAuthorization?.credential ?? params.credential);
  assertDaemonAgentCredentialBinding(actorKind, credentialBinding);
  const credentialAccessFactory = bindTrustedAgentCredentialAccessFactory({
    binding: credentialBinding,
    sessionId,
    reverseBridge: bridge,
  });
  return runtime.agents.spawn(
    sessionId,
    actorInput as unknown as Parameters<KodaXRuntime["agents"]["spawn"]>[1],
    {
      ...(credentialAccessFactory === undefined ? {} : { providerCredentialAccessFactory: credentialAccessFactory }),
      assertAdmission: () => host.clientLifecycle?.assertAdmission(principalId),
      origin: { principalId, subject, clientName, clientVersion },
      tools: actorAuthorization?.tools,
      actorExtensionRuntime: actorToolRuntimeFactory(actorAuthorization, sessionId, bridge),
      requestId: optionalStringField(params, "requestId"),
    } as RuntimeAgentOperationOptions & {
      readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
    },
  );
}

/** Gives a child a new objective, on the leases the client sends or its Session binds. */
export async function followupActor(
  host: ProductExecutionHost, client: ProductExecutionClient, params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['agents']['followup']>>> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const expectedRevision = optionalIntegerField(params, "expectedRevision");
  const sessionId = requireStringField(params, "sessionId");
  const actorPath = requireStringField(params, "actorPath");
  const { authorization: actorAuthorization, bridge, lent } = await actorLeases(
    runtime, sessionId, params, host.reverseBridgeHub, reverseBridge);
  const credentialBinding = optionalRecord(actorAuthorization?.credential ?? params.credential);
  const credentialAccessFactory = bindTrustedAgentCredentialAccessFactory({
    binding: credentialBinding,
    sessionId,
    reverseBridge: bridge,
  });
  return runtime.agents.followup(
    sessionId,
    actorPath,
    requireStringField(params, "objective"),
    {
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(credentialAccessFactory === undefined
        ? {}
        : { providerCredentialAccessFactory: credentialAccessFactory }),
      ...(lent ? { credentialLent: true } : {}),
      assertAdmission: () => host.clientLifecycle?.assertAdmission(principalId),
      origin: { principalId, subject, clientName, clientVersion },
      tools: actorAuthorization?.tools,
      actorExtensionRuntime: actorToolRuntimeFactory(actorAuthorization, sessionId, bridge),
      requestId: optionalStringField(params, "requestId"),
    } as RuntimeAgentFollowupOptions & {
      readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
    },
  );
}

/** Starts a workflow the client asks for, inside the Session it names. The source is declarative; the runtime resolves and checks it. */
export async function startWorkflow(
  runtime: KodaXRuntime, client: ProductExecutionClient, params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['workflows']['start']>>> {
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const workflowInput: RuntimeWorkflowStartInput = {
    ...(params.settingsDefaults === 'product' ? { settingsDefaults: 'product' as const } : {}),
    ...(optionalStringField(params, "sessionId") !== undefined ? { sessionId: optionalStringField(params, "sessionId")! } : {}),
    ...(optionalStringField(params, "inputId") !== undefined ? { inputId: optionalStringField(params, "inputId")! } : {}),
    projectRoot: requireStringField(params, "projectRoot"),
    source: params.source as RuntimeWorkflowStartInput["source"],
    ...(params.args !== undefined ? { args: params.args } : {}),
    ...(optionalStringField(params, "provider") !== undefined
      ? { provider: optionalStringField(params, "provider")! }
      : {}),
    ...(optionalStringField(params, "model") !== undefined
      ? { model: optionalStringField(params, "model")! }
      : {}),
    ...(params.metadata !== undefined
      ? { metadata: params.metadata as RuntimeWorkflowStartInput["metadata"] }
      : {}),
  };
  if (workflowInput.sessionId === undefined) {
    if (params.credential !== undefined) throw daemonError('invalid_params', 'Workflow credential binding requires an explicit sessionId.');
    if (workflowInput.inputId !== undefined) throw daemonError('invalid_params', 'A workflow inputId names an input of the explicit sessionId.');
    return runtime.workflows.start(workflowInput);
  }
  const trusted = await bindTrustedRunInput({
    params: { ...workflowInput, ...(params.credential !== undefined ? { credential: params.credential } : {}) },
    sessionId: workflowInput.sessionId,
    trustedRunId: `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    principalId, subject, clientName, clientVersion, reverseBridge,
  });
  return runtime.workflows.start(trusted as unknown as RuntimeWorkflowStartInput);
}

/** Stops the Host: a managed one once no work would be lost, an embedded one by closing its runtime. */
export function stopHost(host: Pick<RuntimeDaemonDispatcherOptions, 'management' | 'stop' | 'runtime'>): Promise<unknown> {
  if (host.management) return host.management.stop();
  if (host.stop) return Promise.resolve(host.stop());
  return host.runtime.close().then(() => ({ ok: true }));
}

/** With a `sessionId`, an Agent query is asked as that Session's children are checked when they start. */
export function sessionAgentContext(runtime: KodaXRuntime, sessionId: unknown): Partial<AgentDispatchContext> {
  if (sessionId === undefined) return {};
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw daemonError('invalid_params', 'sessionId must be a non-empty string.');
  return runtime.agents.sessionContext?.(sessionId) ?? { actorId: `runtime:${sessionId}` };
}

/**
 * The leases a child turn the client starts runs on: those the client sends,
 * or else those its Session binds, with the bridge of the instance that holds
 * them. `lent` says they are the Session's.
 */
async function actorLeases(
  runtime: KodaXRuntime, sessionId: string, params: Record<string, unknown>,
  hub: RuntimeDaemonReverseBridgeHub | undefined, own: RuntimeDaemonReverseBridge,
): Promise<{ readonly authorization: Record<string, unknown> | undefined; readonly bridge: RuntimeDaemonReverseBridge; readonly lent: boolean }> {
  const authorization = optionalRecord(params.authorization);
  const ownLeases = params.credential !== undefined || authorization?.credential !== undefined || authorization?.hostTools !== undefined;
  const session = sessionLeaseAuthorization((await runtime.sessions.load(sessionId)).policy?.leases, hub, ownLeases);
  return session === undefined
    ? { authorization, bridge: own, lent: false }
    : { authorization: { ...authorization, ...session.approved }, bridge: session.bridge, lent: true };
}

function actorToolRuntimeFactory(authorization: Record<string, unknown> | undefined, sessionId: string,
  bridge: RuntimeDaemonReverseBridge | undefined) {
  const hostTools = optionalRecord(authorization?.hostTools);
  if (hostTools === undefined) return undefined;
  if (!bridge) throw daemonError('host_tool_unavailable', 'Actor Host tools require a reverse bridge.');
  const leaseId = requireStringField(hostTools, 'leaseId');
  rejectHostToolNameCollisions(bridge, leaseId);
  return (runId: string, base: ReturnType<typeof getActiveExtensionRuntime>) => {
    const scoped = bridge.createHostToolRuntime({ leaseId, sessionId, runId,
      allowedTools: authorization?.tools === undefined ? undefined : requireStringArrayField(authorization, 'tools') });
    return base == null ? scoped : mergeExtensionRuntimeContracts(scoped, base);
  };
}

async function bindTrustedRunInput(input: {
  readonly profile?: RuntimeExecutionProfile;
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly trustedRunId: string;
  readonly principalId: string;
  readonly subject?: string;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly reverseBridge: RuntimeDaemonReverseBridge;
  readonly baseExtensionRuntime?: ExtensionRuntimeContract;
  readonly trustedProductPreparation?: true;
  /** The bridge is the Session lease holder's, so looking at its leases must not resume them for it. */
  readonly leasesBoundBySession?: true;
}): Promise<Record<string, unknown>> {
  const credentialBinding = optionalRecord(input.params.credential);
  const hostToolBinding = optionalRecord(input.params.hostTools);
  const scopedCredentialAccess = credentialBinding?.mode === "scoped"
    ? bindTrustedScopedCredentialAccess({
        binding: credentialBinding,
        sessionId: input.sessionId,
        target: {
          kind: "run",
          runId: input.trustedRunId,
        },
        reverseBridge: input.reverseBridge,
      })
    : undefined;
  const providerCredential = credentialBinding === undefined || scopedCredentialAccess !== undefined
    ? undefined
    : await input.reverseBridge.acquireCredential({
        leaseId: requireStringField(credentialBinding, "leaseId"),
        provider: requireStringField(credentialBinding, "provider"),
        sessionId: input.sessionId,
        runId: input.trustedRunId,
      });
  const hostToolLeaseId =
    hostToolBinding === undefined
      ? undefined
      : requireStringField(hostToolBinding, "leaseId");
  if (hostToolLeaseId !== undefined) {
    rejectHostToolNameCollisions(input.reverseBridge, hostToolLeaseId, input.leasesBoundBySession === true);
  }
  const hostToolRuntime =
    hostToolLeaseId === undefined
      ? undefined
      : input.reverseBridge.createHostToolRuntime({
          leaseId: hostToolLeaseId,
          sessionId: input.sessionId,
          runId: input.trustedRunId,
          ...(input.profile === undefined ? {} : { allowedTools: input.reverseBridge.getHostTools(hostToolLeaseId)?.tools
            .filter(tool => executionProfileAllowsTool(input.profile, hostToolMetadata(tool))).map(tool => tool.name) ?? [] }),
        });
  const activeRuntime = input.baseExtensionRuntime ?? getActiveExtensionRuntime();
  const extensionRuntime =
    hostToolRuntime === undefined
      ? undefined
      : activeRuntime === null
        ? hostToolRuntime
        : mergeExtensionRuntimeContracts(hostToolRuntime, activeRuntime);
  const transportOptions = optionalRecord(input.params.options) ?? {};
  const transportContext = optionalRecord(transportOptions.context);
  const safeTransportOptions =
    transportContext === undefined
      ? transportOptions
      : {
          ...transportOptions,
          context: Object.fromEntries(
            Object.entries(transportContext).filter(
              // contextIdentitySessionId names the conversation sent to gateways; only in-process child runs may set it.
              ([key]) => key !== "configHome" && key !== "memoryIdentity" && key !== "contextIdentitySessionId"
                && (key !== "commandInvocation" || input.trustedProductPreparation === true),
            ),
          ),
        };
  const executionToolCeiling = intersectExecutionToolCeilings(
    safeTransportOptions.executionToolCeiling as Pick<RuntimeExecutionProfile, 'tools' | 'toolMetadata'> | undefined,
    input.profile === undefined ? undefined
      : { tools: input.profile.tools, toolMetadata: input.profile.toolMetadata },
  );
  const previousPolicy = optionalRecord(safeTransportOptions.context)?.toolVisibilityPolicy;
  return {
    ...input.params,
    sessionId: input.sessionId,
    trustedRunId: input.trustedRunId,
    origin: {
      principalId: input.principalId,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.clientName !== undefined
        ? { clientName: input.clientName }
        : {}),
      ...(input.clientVersion !== undefined
        ? { clientVersion: input.clientVersion }
        : {}),
    },
    ...(providerCredential !== undefined ? { providerCredential } : {}),
    ...(scopedCredentialAccess !== undefined
      ? { providerCredentialAccess: scopedCredentialAccess }
      : {}),
    ...(credentialBinding !== undefined && scopedCredentialAccess === undefined
      ? {
          providerCredentialProvider: requireStringField(
            credentialBinding,
            "provider",
          ),
        }
      : {}),
    ...(input.params.options !== undefined || extensionRuntime !== undefined || input.profile !== undefined
      ? {
          options: {
            ...safeTransportOptions,
            ...(input.profile?.requiredWorkMode === undefined ? {} : { executionWorkMode: input.profile.requiredWorkMode }),
            ...(executionToolCeiling === undefined ? {} : { executionToolCeiling: structuredClone(executionToolCeiling) }),
            ...(input.profile === undefined ? {} : {
              context: {
              ...optionalRecord(safeTransportOptions.context),
              ...(input.profile.agentProfile === undefined ? {} : { agentProfile: structuredClone(input.profile.agentProfile) }),
              ...(input.profile.prompt === undefined ? {} : { prompt: structuredClone(input.profile.prompt) }),
              ...(input.profile.taskVerification === undefined ? {} : { taskVerification: structuredClone(input.profile.taskVerification) }),
              workModePolicy: 'intersect',
              toolVisibilityPolicy: createExecutionToolPolicy(executionToolCeiling!,
                typeof previousPolicy === 'function'
                  ? previousPolicy as import('@kodax-ai/coding/client-contract').KodaXToolVisibilityPolicy : undefined),
            } }),
            ...(extensionRuntime === undefined ? {} : { extensionRuntime }),
          },
        }
      : {}),
  };
}

function rejectHostToolNameCollisions(
  reverseBridge: RuntimeDaemonReverseBridge,
  leaseId: string,
  peek = false,
): void {
  // Looking up a lease of the submitter's own client also resumes it, as v1 always did.
  const lease = peek ? reverseBridge.peekHostTools(leaseId) : reverseBridge.getHostTools(leaseId);
  if (lease === undefined) return; // createHostToolRuntime reports the missing lease.
  const registered = new Set(listTools());
  const collisions = lease.tools
    .map((tool) => tool.name)
    .filter((name) => registered.has(name))
    .sort();
  if (collisions.length > 0) {
    throw daemonError(
      "invalid_params",
      `Host tool names collide with registered tools and the run binding is rejected: ${collisions.join(
        ", ",
      )}.`,
    );
  }
}

function isActiveRuntimeRunPhase(phase: string): boolean {
  return (
    phase === "queued" ||
    phase === "running" ||
    phase === "waiting_agent" ||
    phase === "recovering" ||
    phase === "waiting_permission" ||
    phase === "waiting_user_input"
  );
}

function parseRuntimeClientCapabilities(
  value: unknown,
): RuntimeClientCapabilities {
  if (!isRecord(value)) return {};
  return {
    ...(value.richEvents === true ? { richEvents: true } : {}),
    ...(value.permissionPrompts === true ? { permissionPrompts: true } : {}),
    ...(value.configAdmin === true ? { configAdmin: true } : {}),
    ...(value.commandCatalog === true ? { commandCatalog: true } : {}),
    ...(value.skillCatalog === true ? { skillCatalog: true } : {}),
    ...(value.artifactUpload === true ? { artifactUpload: true } : {}),
    ...(value.contextDiagnostics === true ? { contextDiagnostics: true } : {}),
  };
}

function runtimeDaemonCapabilities(
  overrides: Readonly<Record<string, unknown>> = {},
  externalAgents = false,
  externalAgentAdmin = false,
  ownsA2AConfigReconciler = false,
  reverseBridgeResume = false,
  durableHostToolInvocations = false,
  daemonManagement = false,
  orphanExitEnabled = false,
  runtimeEventCoalescing = false,
  ownerCapabilities: Readonly<Record<string, unknown>> = {},
  clientExitControl = false,
): Record<string, unknown> {
  const { productClient, productHistoryBoundaries, productHistoryTurnResolution, productExecutionAuthorization, toolInvocation, sessionCancellation, workflowSettingsDefaults } = ownerCapabilities;
  const safeOverrides = { ...overrides };
  delete safeOverrides.externalAgents;
  delete safeOverrides.externalAgentAdmin;
  delete safeOverrides.a2aConfigReconciler;
  delete safeOverrides.actorControlPlane;
  delete safeOverrides.integrationConfigResilience;
  delete safeOverrides.managedRunDurability;
  delete safeOverrides.actorSettlementConvergence;
  delete safeOverrides.daemonClientInventory;
  delete safeOverrides.daemonOrphanExit;
  delete safeOverrides.daemonShutdownVerification;
  delete safeOverrides.runtimeEventCoalescing;
  delete safeOverrides.liveOutputSegments;
  delete safeOverrides.runtimeAutoModeGuardrail;
  delete safeOverrides.sharedSessionSettings;
  delete safeOverrides.sandboxRuntime;
  delete safeOverrides.runLifecycleControl;
  delete safeOverrides.productClient;
  delete safeOverrides.productExecutionProfile;
  delete safeOverrides.repoIntelligenceDiagnostics;
  delete safeOverrides.sessionDrafts;
  delete safeOverrides.sessionPromotion;
  delete safeOverrides.productExecutionBinding;
  delete safeOverrides.productInputRecovery;
  delete safeOverrides.productExecutionModeConstraint;
  delete safeOverrides.sideChat;
  delete safeOverrides.promptSpec;
  delete safeOverrides.productHistoryBoundaries;
  delete safeOverrides.productHistoryTurnResolution;
  delete safeOverrides.productHistoryLocation;
  delete safeOverrides.productExecutionAuthorization;
  delete safeOverrides.productExitControl;
  delete safeOverrides.productExecutionFacts;
  delete safeOverrides.productActorAuthorization;
  delete safeOverrides.providerProbeAuthorization;
  delete safeOverrides.workflowSettingsDefaults;
  delete safeOverrides.subscriptionLifecycle;
  delete safeOverrides.sessionCancellation;
  delete safeOverrides.toolInvocation;
  delete safeOverrides.toolHookAsk;
  const reverseBridgeLimits = runtimeDaemonReverseBridgeLimits();
  return {
    events: true,
    productExecutionProfile: { version: 2 },
    ...(isRecord(ownerCapabilities.repoIntelligenceDiagnostics) && ownerCapabilities.repoIntelligenceDiagnostics.version === 1
      ? { repoIntelligenceDiagnostics: { version: 1 } } : {}),
    permissions: true,
    workflows: true,
    configAdmin: true,
    commandCatalog: true,
    skillCatalog: true,
    artifactUpload: true,
    contextDiagnostics: true,
    externalAgents,
    actorControlPlane: {
      version: 1,
      methodNamespace: "agents",
    },
    // FEATURE_298 T37 — the invocations.* preparation methods this daemon
    // dispatches; clients gate on this fact instead of RPC'ing methods an
    // older Host would reject with an unsettled id-less invalid_frame.
    invocationPreparation: { version: 1 },
    subscriptionLifecycle: { version: 1, errorNotifications: true },
    ...(isRecord(workflowSettingsDefaults) && workflowSettingsDefaults.version === 1
      ? { workflowSettingsDefaults: { version: 1 } } : {}),
    ...(isRecord(productClient) && productClient.version === 1
      ? { productClient: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.sideChat) && ownerCapabilities.sideChat.version === 1 ? { sideChat: { version: 1 } } : {}),
    ...(isRecord(productHistoryBoundaries) && productHistoryBoundaries.version === 1
      ? { productHistoryBoundaries: { version: 1 } } : {}),
    ...(isRecord(productHistoryTurnResolution) && (productHistoryTurnResolution.version === 1 || productHistoryTurnResolution.version === 2)
      ? { productHistoryTurnResolution: { version: productHistoryTurnResolution.version } } : {}),
    ...(isRecord(ownerCapabilities.productHistoryLocation) && (ownerCapabilities.productHistoryLocation.version === 1 || ownerCapabilities.productHistoryLocation.version === 2)
      ? { productHistoryLocation: { version: ownerCapabilities.productHistoryLocation.version } } : {}),
    ...(isRecord(productExecutionAuthorization) && (productExecutionAuthorization.version === 1 || productExecutionAuthorization.version === 2)
      ? { productExecutionAuthorization: { version: productExecutionAuthorization.version } } : {}),
    ...(daemonManagement && clientExitControl && isRecord(ownerCapabilities.productExitControl) && ownerCapabilities.productExitControl.version === 1
      ? { productExitControl: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.sessionDrafts) && ownerCapabilities.sessionDrafts.version === 1
      ? { sessionDrafts: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.sessionPromotion) && ownerCapabilities.sessionPromotion.version === 1
      ? { sessionPromotion: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.productExecutionBinding) && ownerCapabilities.productExecutionBinding.version === 1
      ? { productExecutionBinding: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.productInputRecovery) && ownerCapabilities.productInputRecovery.version === 1
      ? { productInputRecovery: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.productExecutionModeConstraint) && ownerCapabilities.productExecutionModeConstraint.version === 1
      ? { productExecutionModeConstraint: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.promptSpec) && ownerCapabilities.promptSpec.version === 1
      ? { promptSpec: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.productExecutionFacts) && ownerCapabilities.productExecutionFacts.version === 1
      ? { productExecutionFacts: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.providerProbeAuthorization) && ownerCapabilities.providerProbeAuthorization.version === 1
      ? { providerProbeAuthorization: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.productActorAuthorization) && ownerCapabilities.productActorAuthorization.version === 1
      ? { productActorAuthorization: { version: 1 } } : {}),
    ...(isRecord(ownerCapabilities.toolHookAsk) && ownerCapabilities.toolHookAsk.version === 1
      ? { toolHookAsk: { version: 1 } } : {}),
    ...(isRecord(toolInvocation) && toolInvocation.version === 1
      ? { toolInvocation: { version: 1 } } : {}),
    ...(isRecord(sessionCancellation) && sessionCancellation.version === 1 && sessionCancellation.durableFrontier === true
      ? { sessionCancellation: { version: 1, durableFrontier: true } } : {}),
    memoryManagement: { version: 1 },
    sandboxRuntime: sandboxRuntimeCapability(),
    managedRunDurability: {
      version: 1,
      initialInputBeforeExecution: true,
      completedTurnBeforeEvent: true,
      deliveredInputBeforeEvent: true,
      persistenceFailure: "fail_closed",
    },
    actorSettlementConvergence: {
      version: 3,
      rootFence: "fail_closed",
      sameOwnerRepair: "automatic",
      unknownAfterTurnQueue: true,
      terminal: "failed",
    },
    liveOutputSegments: {
      version: 1,
      segmentIdentity: "provider_request",
      replacement: "explicit",
    },
    ...(runtimeEventCoalescing
      ? { runtimeEventCoalescing: { version: 1 } }
      : {}),
    runtimeAutoModeGuardrail: { ...RUNTIME_AUTO_MODE_GUARDRAIL_CAPABILITY },
    ...(orphanExitEnabled
      ? {
          daemonOrphanExit: {
            version: 1,
            idleOnly: true,
            bootstrapGrace: true,
          },
        }
      : {}),
    ...(isCurrentProcessWindowsJobContained()
      ? {
          daemonShutdownVerification: {
            version: 1,
            durableOutcome: true,
            processContainment: "windows-job",
          },
        }
      : {}),
    ...(externalAgentAdmin
      ? {
          externalAgentAdmin: {
            version: 1,
            activation: true,
            conditionalMutations: true,
            managementOwner: true,
          },
        }
      : {}),
    ...(ownsA2AConfigReconciler
      ? {
          a2aConfigReconciler: { version: 1 },
        }
      : {}),
    sessionObservation: {
      version: 1,
      maxBufferedEvents: 256,
    },
    sessionAdmission: {
      version: 1,
      surfaces: DAEMON_SESSION_SURFACES,
      legacySurface: true,
      partnerDenied: false,
    },
    completeObservationSnapshot: {
      version: 1,
      transcriptRevision: true,
      managedTasks: true,
      queuedInputs: true,
    },
    connectionLifecycle: { version: 1 },
    runLifecycleControl: {
      version: 1,
      structuredStopReceipt: true,
      protocolCancellation: true,
      responseAcknowledgement: true,
    },
    ...(isRecord(sessionCancellation) && sessionCancellation.version === 1
      && sessionCancellation.durableFrontier === true
      ? { sessionCancellation: { version: 1, durableFrontier: true } }
      : {}),
    ...(isRecord(toolInvocation) && toolInvocation.version === 1
      ? { toolInvocation: { version: 1 } }
      : {}),
    typedRuntimeEvents: { version: 1 },
    daemonSafeRunInput: { version: 1 },
    integrationConfigResilience: {
      version: 1,
      isolatedFailure: true,
      legacySourceWatching: true,
      lastKnownGood: true,
      healthProjection: true,
      healthQuery: true,
    },
    ...(daemonManagement
      ? {
          daemonClientInventory: { version: 1 },
          daemonManagement: {
            version: 1,
            logicalClientCount: true,
            revisionedStop: true,
            ownerPolicy: true,
            ownerFenceState: true,
            reverseBridgeDrainingFence: true,
            backgroundWorkPreflight: true,
          },
        }
      : {}),
    sharedSessionSettings: {
      version: 2,
      permissionModes: ["plan", "accept-edits", "auto", "full-access"],
      legacyPermissionModeAliases: { "auto-in-project": "auto" },
      keys: [
        "provider",
        "model",
        "effort",
        "planModeEffort",
        "thinking",
        "reasoningMode",
        "permissionMode",
        "executionCwd",
        "agentMode",
        "workMode",
        "toolMode",
        "autoModeClassifierModel",
      ],
    },
    durableRecoveryQueries: {
      version: 1,
      hostToolInvocation: durableHostToolInvocations,
      permissionGrants: true,
      daemonPreflight: true,
      terminalAcknowledgement: false,
      terminalAcknowledgementOwner: "client",
    },
    afterTurnInput: { version: 1 },
    interruptInput: { version: 1, availability: "per_run" },
    contextCompaction: {
      version: 3,
      alwaysOn: true,
      absoluteThreshold: true,
      contextIdentity: true,
      canonicalFinishedEvent: true,
      durableBeforeEvict: true,
      exactHistoryRecovery: true,
    },
    transcriptPaging: { version: 1, maxPageBytes: 512 * 1024 },
    transcriptSearch: {
      version: 1,
      defaultScope: "compacted",
      citedEntries: true,
    },
    conversationHistory: {
      version: 2,
      immutablePaging: true,
      revisionedBoundaries: true,
      ambiguityReporting: true,
      topologyTransparentManagedContext: true,
      directCloneProvenance: true,
    },
    askUserTransport: { version: 1 },
    permissionCas: { version: 1 },
    providerCredentialConnectionBinding: { version: 1 },
    providerCredentialBroker: {
      version: 2,
      registrationConnectionBound: !reverseBridgeResume,
      stableClientResume: reverseBridgeResume,
      runtimeRestartExpiresLease: true,
      credentialLifetime: "provider_request",
      lazyProviderResolution: true,
      providerAllowlist: true,
      operationTargets: ["run", "session.compact", "provider.reasoning.probe", "provider.verify", "actor_turn", "workflow"],
      revocationAbortsPendingRequests: true,
      detachedWorkflowScope: "derived_revocable_lease",
      requestTimeoutMs: reverseBridgeLimits.callTimeoutMs,
    },
    effectiveConfig: {
      version: 1,
      credentialValues: false,
      sourceMetadata: true,
      scope: "integration:admin",
    },
    runBoundHostTools: {
      version: 2,
      materializedAgentTools: true,
      registrationConnectionBound: !reverseBridgeResume,
      stableClientResume: reverseBridgeResume,
      invocationStatusQuery: reverseBridgeResume,
      invocationReplay: false,
      invocationTimeoutMs: reverseBridgeLimits.callTimeoutMs,
      maxResultBytes: reverseBridgeLimits.maxResultBytes,
    },
    coderOwnerFencing: { version: 1 },
    crashOutcomeModel: { version: 2 },
    coderFeatureMatrix: {
      version: 1,
      managedRun: true,
      transcriptSessions: true,
      todoProjection: true,
      managedTasks: true,
      workflow: true,
      mcp: true,
      referenceExternalAgent: externalAgents,
      memory: true,
      runtimeArtifacts: true,
    },
    ...safeOverrides,
  };
}

function runtimeImplementsEventCoalescing(runtime: KodaXRuntime): boolean {
  const capability = runtime.capabilities?.runtimeEventCoalescing;
  return (
    isRecord(capability)
    && typeof capability.version === "number"
    && capability.version >= 1
  );
}


async function assertAdmittedSessionId(
  runtime: KodaXRuntime,
  sessionId: string | undefined,
): Promise<void> {
  if (sessionId !== undefined) await runtime.sessions.load(sessionId);
}


function augmentObservationRunRequirements(
  snapshot: RuntimeSessionObservationSnapshot,
  source: RuntimeRunRequirementSource | undefined,
): RuntimeSessionObservationSnapshot {
  return {
    ...snapshot,
    runs: snapshot.runs.map((status) => augmentRunRequirements(status, source)),
  };
}

function augmentStatusRunRequirements(
  value: unknown,
  source: RuntimeRunRequirementSource | undefined,
): unknown {
  if (!isRecord(value) || !Array.isArray(value.runs)) return value;
  return {
    ...value,
    runs: value.runs.map((status) =>
      isRuntimeRunStatus(status)
        ? augmentRunRequirements(status, source)
        : status,
    ),
  };
}

function augmentPreflightRunRequirements(
  value: RuntimeDaemonPreflight,
  source: RuntimeRunRequirementSource | undefined,
): RuntimeDaemonPreflight {
  return {
    ...value,
    activeRuns: value.activeRuns.map((status) =>
      augmentRunRequirements(status, source),
    ),
    queuedRuns: value.queuedRuns.map((status) =>
      augmentRunRequirements(status, source),
    ),
  };
}

function augmentRuntimeEventRequirements(
  event: RuntimeEvent,
  source: RuntimeRunRequirementSource | undefined,
): RuntimeEvent {
  if (!isRuntimeRunStatus(event.payload)) return event;
  return { ...event, payload: augmentRunRequirements(event.payload, source) };
}

type RuntimeRunRequirementSource = Pick<
  RuntimeDaemonReverseBridge,
  "getRunRequirements"
>;

function augmentRunRequirements(
  status: RuntimeRunStatus,
  source: RuntimeRunRequirementSource | undefined,
): RuntimeRunStatus {
  const requirements = source?.getRunRequirements(status.runId);
  if (requirements === undefined) return status;
  if (isTerminalRuntimeRunPhase(status.phase)) {
    return {
      ...status,
      requirements: {
        ...(requirements.credential !== undefined
          ? { credential: { ...requirements.credential, state: "terminal" } }
          : {}),
        ...(requirements.hostTools !== undefined
          ? { hostTools: { ...requirements.hostTools, state: "terminal" } }
          : {}),
      },
    };
  }
  return { ...status, requirements };
}

function isRuntimeRunStatus(value: unknown): value is RuntimeRunStatus {
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.phase === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.provider === "string"
  );
}

function isTerminalRuntimeRunPhase(phase: RuntimeRunStatus["phase"]): boolean {
  return (
    phase === "completed" ||
    phase === "failed" ||
    phase === "cancelled" ||
    phase === "interrupted"
  );
}

function isContextDiagnosticRuntimeEvent(
  value: unknown,
): value is RuntimeEvent {
  if (!isRecord(value)) return false;
  return (
    value.type === "context.budget.snapshot" ||
    value.type === "provider.cache.diagnostics" ||
    value.type === "tool.exposure.planned" ||
    value.type === "context.compaction.skipped"
  );
}

async function setRunModel(
  runtime: KodaXRuntime,
  paramsValue: unknown,
): Promise<{ readonly ok: true }> {
  const params = requireRecord(paramsValue);
  await runtime.runs.setModel(
    requireStringField(params, "runId"),
    optionalStringField(params, "model"),
  );
  return { ok: true };
}

async function setRunReasoning(
  runtime: KodaXRuntime,
  paramsValue: unknown,
): Promise<{ readonly ok: true }> {
  const params = requireRecord(paramsValue);
  await runtime.runs.setReasoning(
    requireStringField(params, "runId"),
    optionalStringField(params, "reasoning") as Parameters<
      typeof runtime.runs.setReasoning
    >[1],
  );
  return { ok: true };
}

/** Default connection metadata stays with the owner on the Host's machine, as in v2. */
function providerListForRole(list: unknown, role: RuntimeConnectionRole): unknown {
  if (runtimeRoleHasPlane(role, 'local') || !Array.isArray(list)) return list;
  return list.map((entry: unknown) => {
    if (!isRecord(entry)) return entry;
    const { baseUrl: _baseUrl, apiKeyEnv: _apiKeyEnv, ...shared } = entry;
    return shared;
  });
}

function listRuntimeModels(
  providerList: unknown,
  params: Record<string, unknown> | undefined,
): unknown {
  const providers = Array.isArray(providerList) ? providerList : [];
  const providerName =
    typeof params?.provider === "string" ? params.provider : undefined;
  if (providerName !== undefined) {
    const provider = providers.find(
      (item) => isRecord(item) && item.name === providerName,
    );
    if (!isRecord(provider)) {
      return { provider: providerName, models: [] };
    }
    return {
      provider: providerName,
      models: Array.isArray(provider.models) ? provider.models : [],
    };
  }
  return providers.flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== "string") return [];
    return [
      {
        provider: item.name,
        models: Array.isArray(item.models) ? item.models : [],
      },
    ];
  });
}

function redactRuntimeConfig(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactRuntimeConfig(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveConfigKey(key) ? "[redacted]" : redactRuntimeConfig(item),
    ]),
  );
}

function isSensitiveConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.includes("apikey") ||
    lower.includes("api_key") ||
    lower === "key" ||
    lower.endsWith("key") ||
    lower.includes("token") ||
    lower.includes("secret") ||
    lower.includes("password")
  );
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return requireRecord(value);
}

function requireRecordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return requireRecord(record[key]);
}

function parseModelListFilter(
  params: unknown,
): Parameters<KodaXRuntime["catalog"]["models"]>[0] {
  const record = optionalRecord(params);
  if (!record) return undefined;
  return typeof record.provider === "string"
    ? { provider: record.provider }
    : undefined;
}

function parseMcpToolListFilter(
  params: unknown,
): Parameters<KodaXRuntime["mcp"]["listTools"]>[0] {
  const record = optionalRecord(params);
  if (!record) return undefined;
  return {
    ...(typeof record.server === "string" ? { server: record.server } : {}),
    ...(typeof record.forceRefresh === "boolean"
      ? { forceRefresh: record.forceRefresh }
      : {}),
  };
}

function parseSkillListFilter(
  params: unknown,
): Parameters<KodaXRuntime["catalog"]["skills"]>[0] {
  const record = optionalRecord(params);
  if (!record) return undefined;
  return {
    ...(typeof record.projectRoot === "string"
      ? { projectRoot: record.projectRoot }
      : {}),
    ...(typeof record.userInvocableOnly === "boolean"
      ? { userInvocableOnly: record.userInvocableOnly }
      : {}),
  };
}

function parseArtifactCreateInput(
  params: unknown,
): Parameters<KodaXRuntime["artifacts"]["create"]>[0] {
  const record = requireRecord(params);
  const kind = record.kind;
  if (kind !== "image" && kind !== "file" && kind !== "video") {
    throw daemonError(
      "invalid_request",
      "Expected artifact kind: image | file | video",
    );
  }
  const artifactPath = requireStringField(record, "path");
  return {
    kind,
    path: artifactPath,
    ...(typeof record.mediaType === "string"
      ? { mediaType: record.mediaType }
      : {}),
    ...(typeof record.mimeType === "string"
      ? { mimeType: record.mimeType }
      : {}),
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(isRuntimeArtifactSource(record.source)
      ? { source: record.source }
      : {}),
    ...(typeof record.description === "string"
      ? { description: record.description }
      : {}),
  };
}

function isRuntimeArtifactSource(
  value: unknown,
): value is Parameters<KodaXRuntime["artifacts"]["create"]>[0]["source"] {
  return (
    value === "user-inline" ||
    value === "clipboard" ||
    value === "drag-drop" ||
    value === "file-picker"
  );
}

function parseRuntimeClientName(value: unknown): string | undefined {
  return isRecord(value) &&
    typeof value.name === "string" &&
    value.name.length > 0
    ? value.name
    : undefined;
}

function parseRuntimeClientVersion(value: unknown): string | undefined {
  return isRecord(value) &&
    typeof value.version === "string" &&
    value.version.length > 0
    ? value.version
    : undefined;
}

function requireCredentialBrokerVersion(value: number): 1 | 2 {
  if (value === 1 || value === 2) return value;
  throw daemonError("invalid_params", "Credential broker version must be 1 or 2.");
}

function runtimeDaemonClientSnapshot(
  daemonConnectionId: string,
  principalId: string,
  value: unknown,
): RuntimeDaemonClientSnapshot {
  const record = isRecord(value) ? value : {};
  const name = daemonClientDisplayField(
    record.name,
    RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.name,
  );
  const title = daemonClientDisplayField(
    record.title,
    RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.title,
  );
  const version = daemonClientDisplayField(
    record.version,
    RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.version,
  );
  return {
    daemonConnectionId,
    principalId,
    ...(name !== undefined ? { name } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(version !== undefined ? { version } : {}),
    clientType: runtimeDaemonClientType(record.clientType),
    connectedAt: new Date().toISOString(),
  };
}

function bindTrustedScopedCredentialAccess(input: {
  readonly binding: Record<string, unknown>;
  readonly sessionId: string;
  readonly target: RuntimeScopedCredentialTarget;
  readonly reverseBridge: RuntimeDaemonReverseBridge;
}): ProviderCredentialLeaseAccess {
  const leaseId = requireStringField(input.binding, "leaseId");
  const providers = requireStringArrayField(input.binding, "providers");
  if (
    providers.length === 0
    || providers.some((provider) => provider.trim().length === 0)
    || new Set(providers).size !== providers.length
  ) {
    throw daemonError(
      "invalid_params",
      "Scoped credential binding Providers must be non-empty and unique.",
    );
  }
  const lease = input.reverseBridge.getCredential(leaseId);
  if (lease?.brokerVersion !== 2) {
    throw daemonError(
      "credential_unavailable",
      "Scoped credential binding requires an active v2 credential lease.",
    );
  }
  const leaseProviders = new Set(lease.providers);
  if (providers.some((provider) => !leaseProviders.has(provider))) {
    throw daemonError(
      "credential_unavailable",
      "Scoped credential binding exceeds the registered Provider allowlist.",
    );
  }
  return {
    allowedProviders: providers,
    signal: input.reverseBridge.credentialSignal(leaseId),
    isActive: () => input.reverseBridge.isCredentialActive(leaseId),
    acquire: (provider, purpose, signal, attribution, connectionFingerprint) => input.reverseBridge.acquireScopedCredential({
      credentialContextVersion: 1,
      ...(connectionFingerprint ? { connectionFingerprint } : {}),
      leaseId,
      provider,
      sessionId: input.sessionId,
      target: attributedCredentialTarget(input.target, attribution),
      // Lenders' clients only know the purposes below; Session statistics keep cache_refresh and next_step_suggestion from the Host's own record.
      purpose: purpose === 'cache_refresh' || purpose === 'next_step_suggestion' ? 'utility' : purpose,
      signal,
    }),
    recoverRejectedCredential: async (provider, rejectedCredentialFingerprint, signal, attribution, connectionFingerprint) => {
      await input.reverseBridge.acquireScopedCredential({ credentialContextVersion: 1, rejectedCredentialFingerprint,
        ...(connectionFingerprint ? { connectionFingerprint } : {}), leaseId, provider, sessionId: input.sessionId,
        target: attributedCredentialTarget(input.target, attribution), purpose: 'utility', signal });
    },
  };
}

function attributedCredentialTarget(
  base: RuntimeScopedCredentialTarget,
  attribution: ProviderCredentialAttribution | undefined,
): RuntimeScopedCredentialTarget {
  if (attribution === undefined) return base;
  const parentRunId = base.kind === "run"
    ? base.runId
    : base.kind === "actor_turn" || base.kind === "workflow"
      ? base.parentRunId
      : undefined;
  if (attribution.kind === "actor_turn") {
    return {
      kind: "actor_turn",
      actorPath: attribution.actorPath,
      turnId: attribution.turnId,
      ...(parentRunId === undefined ? {} : { parentRunId }),
    };
  }
  return {
    kind: "workflow",
    workflowRunId: attribution.workflowRunId,
    ...(parentRunId === undefined ? {} : { parentRunId }),
  };
}

function bindTrustedAgentCredentialAccessFactory(input: {
  readonly binding: Record<string, unknown> | undefined;
  readonly sessionId: string;
  readonly reverseBridge: RuntimeDaemonReverseBridge;
}): CodingActorCredentialAccessFactory | undefined {
  if (input.binding === undefined) return undefined;
  const binding = input.binding;
  if (binding.mode !== "scoped") {
    throw daemonError(
      "client_upgrade_required",
      "Agent credential binding requires a scoped v2 credential lease.",
    );
  }
  const boundProviders = requireStringArrayField(binding, "providers");
  return ({ actorPath, turnId, providers }) => {
    if (
      !providers.includes("*")
      && boundProviders.some((provider) => !providers.includes(provider))
    ) {
      throw daemonError(
        "credential_unavailable",
        "Agent credential binding exceeds the admitted Actor Provider authority.",
      );
    }
    return bindTrustedScopedCredentialAccess({
      binding,
      sessionId: input.sessionId,
      target: { kind: "actor_turn", actorPath, turnId },
      reverseBridge: input.reverseBridge,
    });
  };
}

/**
 * An external Agent runs on its own credentialRef, so a lent key is refused.
 * Other turns with no lent key run on the Host's own keys, as a Run does.
 */
function assertDaemonAgentCredentialBinding(
  actorKind: string,
  binding: Record<string, unknown> | undefined,
): void {
  if (actorKind === "external" && binding !== undefined) {
    throw daemonError(
      "invalid_params",
      "External Agents use credentialRef and cannot bind Runtime Provider credentials.",
    );
  }
}

function daemonClientDisplayField(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length === 0 ||
    UNSAFE_RUNTIME_DAEMON_CLIENT_DISPLAY_PATTERN.test(normalized)
    ? undefined
    : normalized.slice(0, limit);
}

function runtimeDaemonClientType(value: unknown): RuntimeDaemonClientType {
  return value === "app" ||
    value === "cli" ||
    value === "diagnostic" ||
    value === "automation"
    ? value
    : "unknown";
}

function requireStringArrayField(
  record: Record<string, unknown>,
  key: string,
): readonly string[] {
  const value = record[key];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw daemonError("invalid_request", `Expected string array param: ${key}`);
  }
  return value as string[];
}

function parseRuntimeHostToolDescriptors(
  value: unknown,
): readonly RuntimeHostToolDescriptor[] {
  if (!Array.isArray(value)) {
    throw daemonError(
      "invalid_request",
      "Expected host tool descriptors array.",
    );
  }
  return value.map((item) => {
    const record = requireRecord(item);
    const sideEffect = requireStringField(record, "sideEffect");
    if (
      sideEffect !== "none" &&
      sideEffect !== "idempotent" &&
      sideEffect !== "non_idempotent"
    ) {
      throw daemonError(
        "invalid_request",
        `Invalid host tool sideEffect: ${sideEffect}`,
      );
    }
    return {
      name: requireStringField(record, "name"),
      description: requireStringField(record, "description"),
      inputSchema: requireRecordField(record, "inputSchema"),
      ...(record.outputSchema !== undefined ? { outputSchema: requireRecordField(record, "outputSchema") } : {}),
      sideEffect,
    };
  });
}

function selectCapabilityRuntimes(
  host: ExtensionRuntimeContract,
  base: ExtensionRuntimeContract,
  providerId: string,
  server?: string,
): readonly ExtensionRuntimeContract[] {
  if (providerId !== "mcp") return [base];
  if (server !== undefined) {
    const runtime = server === "host" ? host : base;
    return runtime.hasCapabilityProvider?.(providerId) === false ? [] : [runtime];
  }
  return [host, base].filter(
    (runtime) => runtime.hasCapabilityProvider?.(providerId) !== false,
  );
}

async function searchCapabilityRuntimeSnapshot(
  runtime: ExtensionRuntimeContract,
  providerId: string,
  query: string,
  options: Parameters<NonNullable<ExtensionRuntimeContract["searchCapabilitySnapshot"]>>[2],
): Promise<CapabilitySearchSnapshot> {
  if (runtime.searchCapabilitySnapshot !== undefined) {
    return runtime.searchCapabilitySnapshot(providerId, query, options);
  }
  return {
    items: await runtime.searchCapabilities(providerId, query, {
      ...options,
      limit: Number.MAX_SAFE_INTEGER,
    }),
    complete: false,
    freshness: "unknown",
  };
}

function mergeCapabilitySearchSnapshots(
  snapshots: readonly CapabilitySearchSnapshot[],
): CapabilitySearchSnapshot {
  const seenIds = new Set<string>();
  const items = snapshots.flatMap((snapshot) => snapshot.items).filter((item) => {
    const id = item && typeof item === "object" && !Array.isArray(item)
      ? (item as Record<string, unknown>).id
      : undefined;
    if (typeof id !== "string") return true;
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    return true;
  });
  const revisions = snapshots.map((snapshot) => snapshot.revision);
  const revision = snapshots.length === 1
    ? revisions[0]
    : revisions.every((value) => typeof value === "string")
      ? JSON.stringify(revisions)
      : undefined;
  const firstFreshness = snapshots[0]?.freshness;
  const freshness = firstFreshness === undefined
    ? "unknown"
    : snapshots.every((snapshot) => snapshot.freshness === firstFreshness)
      ? firstFreshness
      : "mixed";
  const failures = snapshots.flatMap((snapshot) => snapshot.failures ?? []);
  return {
    items,
    ...(revision !== undefined ? { revision } : {}),
    complete: snapshots.length > 0 && snapshots.every((snapshot) => snapshot.complete),
    freshness,
    ...(failures.length > 0 ? { failures } : {}),
  };
}

function mergeExtensionRuntimeContracts(
  host: ExtensionRuntimeContract,
  base: ExtensionRuntimeContract,
): ExtensionRuntimeContract {
  return {
    ...(base.getToolRegistrationOwners === undefined ? {} : { getToolRegistrationOwners: () => base.getToolRegistrationOwners!() }),
    ...(base.pinExecutionContributions === undefined ? {} : { pinExecutionContributions: () => base.pinExecutionContributions!() }),
    hasCapabilityProvider(providerId) {
      return (
        host.hasCapabilityProvider?.(providerId) === true ||
        base.hasCapabilityProvider?.(providerId) === true
      );
    },
    async searchCapabilities(providerId, query, options) {
      const runtimes = selectCapabilityRuntimes(host, base, providerId, options?.server);
      const results = await Promise.all(
        runtimes.map((runtime) => runtime.searchCapabilities(providerId, query, options)),
      );
      const merged = results.flat();
      return merged.slice(0, options?.limit ?? merged.length);
    },
    async searchCapabilitySnapshot(providerId, query, options) {
      const runtimes = selectCapabilityRuntimes(host, base, providerId, options?.server);
      const snapshots = await Promise.all(runtimes.map((runtime) => (
        searchCapabilityRuntimeSnapshot(runtime, providerId, query, options)
      )));
      return mergeCapabilitySearchSnapshots(snapshots);
    },
    async describeCapability(providerId, capabilityId) {
      if (capabilityId.startsWith("host:")) {
        return host.describeCapability(providerId, capabilityId);
      }
      return base.describeCapability(providerId, capabilityId);
    },
    executeCapability(providerId, capabilityId, input, options) {
      return capabilityId.startsWith("host:")
        ? host.executeCapability(providerId, capabilityId, input, options)
        : base.executeCapability(providerId, capabilityId, input, options);
    },
    readCapability(providerId, capabilityId, options) {
      return base.readCapability(providerId, capabilityId, options);
    },
    getCapabilityPrompt(providerId, capabilityId, args) {
      return base.getCapabilityPrompt(providerId, capabilityId, args);
    },
    getCapabilityPromptContext(providerId, options) {
      return Promise.all([
        base.getCapabilityPromptContext(providerId, options),
        // Lease-bound Host tools are not MCP servers, so a server policy leaves them visible.
        host.getCapabilityPromptContext(providerId),
      ]).then((contexts) => {
        const content = contexts
          .filter(
            (value): value is string =>
              typeof value === "string" && value.trim().length > 0,
          )
          .join("\n\n");
        return content.length > 0 ? content : undefined;
      });
    },
    ...(host.listRunTools !== undefined || base.listRunTools !== undefined
      ? {
          listRunTools(providerId: string) {
            const seen = new Set<string>();
            return [
              ...(host.listRunTools?.(providerId) ?? []),
              ...(base.listRunTools?.(providerId) ?? []),
            ].filter((definition) => {
              if (seen.has(definition.name)) return false;
              seen.add(definition.name);
              return true;
            });
          },
        }
      : {}),
    ...(host.describeRunTool !== undefined || base.describeRunTool !== undefined
      ? {
          describeRunTool(providerId: string, capabilityId: string, input: Record<string, unknown>,
            context: { readonly signal: AbortSignal; readonly toolCallId: string }) {
            const owner = capabilityId.startsWith("host:") ? host : base;
            return owner.describeRunTool?.(providerId, capabilityId, input, context) ?? Promise.resolve(undefined);
          },
        }
      : {}),
    ...(base.getDefaults !== undefined
      ? { getDefaults: () => base.getDefaults!() }
      : {}),
    ...(base.bindController !== undefined
      ? { bindController: (controller) => base.bindController!(controller) }
      : {}),
    ...(base.hydrateSession !== undefined
      ? { hydrateSession: (sessionId) => base.hydrateSession!(sessionId) }
      : {}),
    ...(() => {
      const hookBase = base as Partial<Pick<
        KodaXExtensionRuntime,
        'emit' | 'runHook' | 'runPathReadHook' | 'hasPathReadHandlers' | 'runToolAfterHook'
      >>;
      return {
        ...(hookBase.emit !== undefined
          ? { emit: hookBase.emit.bind(base) }
          : {}),
        ...(hookBase.runHook !== undefined
          ? { runHook: hookBase.runHook.bind(base) }
          : {}),
        ...(hookBase.runPathReadHook !== undefined
          ? { runPathReadHook: hookBase.runPathReadHook.bind(base) }
          : {}),
        ...(hookBase.hasPathReadHandlers !== undefined
          ? { hasPathReadHandlers: hookBase.hasPathReadHandlers.bind(base) }
          : {}),
        ...(hookBase.runToolAfterHook !== undefined
          ? { runToolAfterHook: hookBase.runToolAfterHook.bind(base) }
          : {}),
      };
    })(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw daemonError("invalid_request", "Expected params to be an object.");
  }
  return value as Record<string, unknown>;
}

function requireStringParam(params: unknown, key: string): string {
  return requireStringField(requireRecord(params), key);
}

function requireStringField(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw daemonError("invalid_request", `Expected string param: ${key}`);
  }
  return value;
}

function requireBooleanField(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw daemonError("invalid_request", `Expected boolean param: ${key}`);
  }
  return value;
}

function optionalStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw daemonError(
      "invalid_request",
      `Expected optional string param: ${key}`,
    );
  }
  return value;
}

function optionalExpectedConfigurationRevision(
  record: Record<string, unknown>,
): string | null | undefined {
  const value = record.expectedConfigurationRevision;
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.length === 0) {
    throw daemonError(
      "invalid_request",
      "Expected optional string or null param: expectedConfigurationRevision",
    );
  }
  return value;
}

function optionalExpectedManagementOwner(
  record: Record<string, unknown>,
): string | null | undefined {
  const value = record.expectedManagementOwner;
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.length === 0) {
    throw daemonError(
      "invalid_request",
      "Expected optional string or null param: expectedManagementOwner",
    );
  }
  return value;
}

function optionalIntegerField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw daemonError(
      "invalid_request",
      `Expected optional non-negative integer param: ${key}`,
    );
  }
  return value as number;
}

function runtimeReadOptions(
  value: unknown,
  signal: AbortSignal,
): RuntimeReadOptions {
  const timeoutMs = optionalIntegerField(requireRecord(value), "timeoutMs");
  return {
    signal,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function requireIntegerField(
  record: Record<string, unknown>,
  key: string,
): number {
  const value = optionalIntegerField(record, key);
  if (value === undefined) {
    throw daemonError(
      "invalid_request",
      `Expected non-negative integer param: ${key}`,
    );
  }
  return value;
}

/** Compares in time that does not depend on where the two values differ. */
export function sameSecret(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

function daemonError(
  code: RuntimeDaemonErrorCode,
  message: string,
  data?: unknown,
): Error & { readonly code: RuntimeDaemonErrorCode; readonly data?: unknown } {
  const error = new Error(message) as Error & {
    code: RuntimeDaemonErrorCode;
    data?: unknown;
  };
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

function createSubscriptionId(): string {
  return `sub_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function validateDaemonMethodValue(
  method: RuntimeDaemonMethod,
  kind: "params" | "result",
  value: unknown,
  code: "invalid_params" | "internal_error",
): void {
  const issues = validateRuntimeDaemonJsonSchema(
    RUNTIME_DAEMON_METHOD_SCHEMAS[method][kind],
    value,
    kind,
  );
  if (issues.length === 0) return;
  throw daemonError(
    code,
    kind === "params"
      ? `Invalid params for ${method}.`
      : `Runtime daemon produced an invalid result for ${method}.`,
    { issues },
  );
}

function serializeRuntimeDaemonMethodResult(
  method: RuntimeDaemonMethod,
  result: unknown,
): unknown {
  if (result === undefined) return null;
  if (
    method !== "run.await" ||
    !isRecord(result) ||
    !(result.error instanceof Error)
  ) {
    return result;
  }
  return {
    ...result,
    error: {
      name: result.error.name,
      message: result.error.message,
    },
  };
}

/**
 * Failures the Runtime names with codes of its own, as the code a client can act on.
 * The Runtime's code travels on in the data: under `conflict` for a conflict, under `reason` for the rest.
 */
// Exported for the FEATURE_314 test that the v2 mapping equals mapping through v1.
export const RUNTIME_FAILURE_CODES: Readonly<Record<
  | Exclude<AgentControlErrorCode, 'permission_denied'> | 'actor_owner_conflict' | 'actor_owner_unknown' | 'session_archived'
  | RuntimeRunLifecycleError['code'] | 'recovery_stalled',
  RuntimeDaemonErrorCode
>> = {
  actor_not_found: 'not_found',
  turn_not_found: 'not_found',
  actor_closed: 'conflict',
  actor_owner_conflict: 'conflict',
  actor_owner_unknown: 'conflict',
  name_collision: 'conflict',
  no_active_turn: 'conflict',
  session_archived: 'conflict',
  unsupported_operation: 'conflict',
  // The Session heals a settlement fence in the background; a retry after recovery is accepted.
  actor_settlement_retrying: 'conflict',
  actor_settlement_not_persisted: 'conflict',
  run_settlement_not_persisted: 'conflict',
  // The same quarantine past its time limit: repair still retries, but a person may need to look.
  recovery_stalled: 'conflict',
  invalid_actor_path: 'invalid_params',
  invalid_capabilities: 'invalid_params',
  invalid_fork_turns: 'invalid_params',
  invalid_forward_reference: 'invalid_params',
  invalid_message: 'invalid_params',
  invalid_task_name: 'invalid_params',
  message_cycle_detected: 'invalid_params',
};

/** Exported for the FEATURE_314 test that the v2 mapping equals mapping through v1. */
export function normalizeRuntimeDaemonError(error: unknown): {
  readonly code: RuntimeDaemonErrorCode;
  readonly message: string;
  readonly data?: unknown;
} {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "revision_conflict"
  ) {
    const conflict = error as Error & {
      readonly expectedRevision?: number;
      readonly currentRevision?: number;
    };
    return {
      code: "conflict",
      message: error.message,
      data: {
        conflict: "revision_conflict",
        expectedRevision: conflict.expectedRevision,
        currentRevision: conflict.currentRevision,
      },
    };
  }
  if (error instanceof ExternalAgentRegistrationConflictError) {
    return {
      code: "conflict",
      message: error.message,
      data: { agentId: error.agentId, conflict: error.code },
    };
  }
  if (error instanceof Error) {
    const maybe = error as Error & {
      readonly code?: unknown;
      readonly data?: unknown;
    };
    if (typeof maybe.code === "string" && Object.hasOwn(RUNTIME_FAILURE_CODES, maybe.code)) {
      const named = RUNTIME_FAILURE_CODES[maybe.code as keyof typeof RUNTIME_FAILURE_CODES];
      return {
        code: named,
        message: error.message,
        data: named === "conflict" ? { conflict: maybe.code } : { reason: maybe.code },
      };
    }
    const code =
      typeof maybe.code === "string" && isRuntimeDaemonErrorCode(maybe.code)
        ? maybe.code
        : "internal_error";
    return {
      code,
      message: error.message,
      ...(maybe.data !== undefined ? { data: maybe.data } : {}),
    };
  }
  return {
    code: "internal_error",
    message: String(error),
  };
}

function isRuntimeDaemonErrorCode(
  value: string,
): value is RuntimeDaemonErrorCode {
  return (
    value === "invalid_frame" ||
    value === "invalid_request" ||
    value === "invalid_params" ||
    value === "not_initialized" ||
    value === "method_not_found" ||
    value === "unauthorized" ||
    value === "permission_denied" ||
    value === "conflict" ||
    value === "not_found" ||
    value === "session_not_admitted" ||
    value === "cancelled" ||
    value === "overloaded" ||
    value === "client_upgrade_required" ||
    value === "resync_required" ||
    value === "response_too_large" ||
    value === "read_timeout" ||
    value === "read_cancelled" ||
    value === "data_changed" ||
    value === "observation_invalidated" ||
    value === "runtime_changed" ||
    value === "data_corrupt" ||
    value === "version_incompatible" ||
    value === "credential_unavailable" ||
    value === "host_tool_unavailable" ||
    value === "host_tool_unknown" ||
    value === 'execution_binding_unavailable' || value === 'execution_binding_rejected' || value === 'execution_binding_changed' ||
    value === 'default_skill_unavailable' || value === 'execution_mode_mismatch' || value === "internal_error"
  );
}
