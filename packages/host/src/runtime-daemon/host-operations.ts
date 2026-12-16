/**
 * Host engine operations and per-connection lifecycle state shared by v2 RPC
 * handlers and the Host core.
 */
import type { AgentDispatchContext } from '@kodax-ai/agent';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getActiveExtensionRuntime, listTools } from '@kodax-ai/coding';
import type {
  CapabilitySearchSnapshot,
  CodingActorCredentialAccessFactory,
  ExtensionRuntimeContract,
  KodaXExtensionRuntime,
} from '@kodax-ai/coding';
import type { ClientSessionLeases, ClientSessionPolicy } from '@kodax-ai/coding/client-contract';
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
} from '@kodax-ai/llm';

import type {
  KodaXRuntime,
  RuntimeAgentFollowupOptions,
  RuntimeAgentOperationOptions,
  RuntimeCompactSessionInput,
  RuntimeDaemonClientSnapshot,
  RuntimeDaemonClientType,
  RuntimeDaemonPreflight,
  RuntimeRunResult,
  RuntimeScopedCredentialTarget,
  RuntimeStartRunInput,
  RuntimeWorkflowStartInput,
} from '../runtime/types.js';
import type { RuntimeExecutionProfile } from '../client-host-authorization.js';
import { parseExecutionBindingSnapshot } from '../execution-binding-snapshot.js';
import { createExecutionToolPolicy, executionProfileAllowsTool, hostToolMetadata, intersectExecutionToolCeilings } from '../execution-profile.js';
import { currentProductExecution, withProductExecution, type ProductExecutionContext } from '../product-execution-authorization.js';
import { sameRequester, type RuntimeRequester } from '../requester-identity.js';
import { runtimeAuthorizationSubject, type RuntimeConnectionRole } from './access.js';
import { runtimeClientPrincipal, type RuntimeClientLifecycleController } from './client-lifecycle.js';
import { attachHostClient, type HostCallContext } from './connection-steps.js';
import { daemonError } from './host-errors.js';
import type { RuntimeDaemonManagementController } from './management.js';
import {
  createRuntimeDaemonReverseBridge,
  type RuntimeDaemonReverseBridge,
  type RuntimeDaemonReverseBridgeHub,
  type RuntimeDaemonReverseBridgeHubAttachment,
  type RuntimeDaemonReverseCallSink,
} from './reverse-bridge.js';

const RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS = {
  name: 128,
  title: 256,
  version: 64,
} as const;

const UNSAFE_RUNTIME_DAEMON_CLIENT_DISPLAY_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const MAX_DAEMON_RUN_RESULT_RECORDS = 1_000;

export interface RuntimeHostConnectionOptions {
  /**
   * Who this connection speaks for, decided by the transport that accepted it.
   */
  readonly role: RuntimeConnectionRole;
  /**
   * The verified subject of a network credential: a service's token subject, which names whom it acts
   * for, or the login or device of a person, which only the security log reads. A service without one is refused.
   */
  readonly tokenSubject?: string;
  readonly clientLifecycle?: RuntimeClientLifecycleController;
  readonly runtime: KodaXRuntime;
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
  /** Host authorization; client capability negotiation alone never grants registration admin. */
  readonly allowAgentRegistrationAdmin?: boolean;
  /** Trusted host fact; arbitrary capability overrides cannot assert config ownership. */
  readonly ownsA2AConfigReconciler?: boolean;
  /** Trusted host fact; true only when this daemon was started with orphan idle-exit enabled. */
  readonly orphanExitEnabled?: boolean;
  readonly reverseBridgeHub?: RuntimeDaemonReverseBridgeHub;
  /** False for a connection that cannot carry calls from the Host, so no lease bridge is attached to it. */
  readonly reverseCalls?: boolean;
  /** Takes the Host's calls to this client in protocol v2's shape. */
  readonly reverseCallSink?: RuntimeDaemonReverseCallSink;
  readonly durableHostToolInvocations?: boolean;
  readonly management?: RuntimeDaemonManagementController;
}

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

/** What a connection the Host admitted tells of its client. */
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

export interface RuntimeHostConnection {
  callContext(): RuntimeDaemonConnectionState;
  open(opening: RuntimeDaemonConnectionOpening): RuntimeDaemonManagedLifecycle;
  close(): void;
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

export function createHostConnection(
  options: RuntimeHostConnectionOptions,
): RuntimeHostConnection {
  const runResults = options.runResults ?? createRuntimeDaemonRunResultStore();
  const connectionId = `connection_${randomUUID().replace(/-/g, '')}`;
  const reverseCallSink = options.reverseCallSink;
  const privateReverseBridge = createRuntimeDaemonReverseBridge(reverseCallSink);
  let reverseBridge = privateReverseBridge;
  let reverseBridgeAttachment: RuntimeDaemonReverseBridgeHubAttachment | undefined;
  let initialized = false;
  let closed = false;
  let logicalClientAttached = false;
  const subject = runtimeAuthorizationSubject(options.role, options.tokenSubject);
  let principalId = `client_${randomUUID().replace(/-/g, '')}`;
  let clientName: string | undefined;
  let clientVersion: string | undefined;

  const callContext = (): RuntimeDaemonConnectionState => ({
    principalId,
    subject,
    management: options.management,
    clientLifecycle: options.clientLifecycle,
    ...(clientName !== undefined ? { clientName } : {}),
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    reverseBridge,
    ...(reverseBridgeAttachment?.holder !== undefined ? { leaseHolder: reverseBridgeAttachment.holder } : {}),
    runResults,
  });

  const identify = (clientInfo: unknown): void => {
    principalId = parseRuntimeClientPrincipal(clientInfo, principalId);
    clientName = parseRuntimeClientName(clientInfo);
    clientVersion = parseRuntimeClientVersion(clientInfo);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reverseBridgeAttachment !== undefined) reverseBridgeAttachment.close();
    else reverseBridge.close();
    if (logicalClientAttached) {
      options.management?.detachClient(connectionId);
      logicalClientAttached = false;
    }
  };

  const attach = (clientInfo: unknown, purpose: 'client' | 'probe' | 'startup', persistent: boolean): void => {
    if (closed) throw daemonError('read_cancelled', 'Runtime daemon connection closed during initialization.');
    const instanceSecret = parseRuntimeClientInstanceSecret(clientInfo);
    if (
      purpose === 'client' &&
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
    if (initialized) throw daemonError('conflict', 'Runtime daemon connection is already initialized.');
    identify(opening.clientInfo);
    attach(opening.clientInfo, opening.purpose, opening.persistent);
    return managedLifecycle(options.management, opening.persistent);
  };

  return { open, callContext, close };
}

function managedLifecycle(
  management: RuntimeHostConnectionOptions['management'],
  persistent: boolean,
): RuntimeDaemonManagedLifecycle {
  if (management === undefined) return {};
  const retention = persistent ? 'explicit' : management.retention;
  return {
    daemonLifecycle: retention !== undefined || management.lifecycle === 'persistent' ? 'persistent' : 'interactive',
    daemonRetention: retention,
  };
}

/** The Host-wide parts a Product execution needs. */
export type ProductExecutionHost = Pick<RuntimeHostConnectionOptions, 'runtime' | 'clientLifecycle' | 'reverseBridgeHub'>;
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
  host: ProductExecutionHost,
  client: ProductExecutionClient,
  method: string,
  rawParams: unknown,
  dispatch: () => Promise<T>,
): Promise<T> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const authorization = isRecord(rawParams) ? optionalRecord(rawParams.authorization) : undefined;
  if (method === 'agents.spawn' || method === 'agents.followup') {
    if (authorization?.binding !== undefined || authorization?.businessBinding !== undefined) {
      throw daemonError('invalid_params', 'Independent Actors require their own declarations.');
    }
    if (authorization?.profile !== undefined) {
      throw daemonError('invalid_params', 'Root profiles do not replace independent Actor declarations.');
    }
    if (authorization?.workflowHostPolicy !== undefined) {
      throw daemonError('invalid_params', 'Workflow ceilings bind to Product Runs, not independent Actor admissions.');
    }
    host.clientLifecycle?.assertAdmission(principalId);
    const params = requireRecord(rawParams);
    if (authorization !== undefined && params.credential !== undefined) {
      throw daemonError('invalid_params', 'Use one Actor authorization binding.');
    }
    return dispatch();
  }
  const productExecution = [
    'input.submit', 'input.withdraw', 'invocations.executeCommand', 'invocations.startReview',
    'invocations.startAgentsLean', 'workflow.start', 'run.recover',
  ].includes(method);
  if (authorization === undefined && !productExecution) return dispatch();
  host.clientLifecycle?.assertAdmission(principalId);
  const params = requireRecord(rawParams);
  if (authorization !== undefined && (params.credential !== undefined || params.hostTools !== undefined)) {
    throw daemonError('invalid_params', 'Use one execution authorization binding.');
  }
  const requestSessionId = method === 'run.recover'
    ? (await runtime.runs.get(requireStringField(params, 'runId'))).sessionId
    : optionalStringField(params, 'sessionId');
  const assertAdmission = (): void => host.clientLifecycle?.assertAdmission(principalId);
  const ownLeases = params.credential !== undefined || params.hostTools !== undefined
    || authorization?.credential !== undefined || authorization?.hostTools !== undefined || authorization?.binding !== undefined;
  const sessionBinding = method === 'input.withdraw' || !requestSessionId ? undefined
    : sessionExecution((await runtime.sessions.load(requestSessionId)).policy, host.reverseBridgeHub, ownLeases);
  const createContext = (
    approved: Record<string, unknown> | undefined,
    intentKey?: string,
    sessionId = requestSessionId,
    bound = sessionBinding,
  ): ProductExecutionContext => {
    const boundLeases = bound?.leases;
    const credential = optionalRecord(approved?.credential ?? (method === 'run.recover' ? params.credential : undefined));
    const hostTools = optionalRecord(approved?.hostTools ?? (method === 'run.recover' ? params.hostTools : undefined));
    const workflowHostPolicy = optionalRecord(approved?.workflowHostPolicy);
    const requestedProfile = approved?.profile as RuntimeExecutionProfile | undefined;
    const explicitTools = approved?.tools === undefined ? undefined : requireStringArrayField(approved, 'tools');
    const profile = explicitTools === undefined ? requestedProfile : {
      ...requestedProfile,
      tools: explicitTools.filter(name => requestedProfile?.tools === undefined || requestedProfile.tools.includes(name)),
    };
    if ((credential !== undefined || hostTools !== undefined) && !sessionId) {
      throw daemonError('invalid_params', 'Execution leases require a Session identity.');
    }
    if (approved !== undefined && credential === undefined && hostTools === undefined && workflowHostPolicy === undefined && profile === undefined) {
      throw daemonError('invalid_params', 'Execution authorization requires a lease or Workflow policy.');
    }
    const bindingSnapshot = approved?.businessBinding === undefined ? undefined
      : parseExecutionBindingSnapshot({
        businessBinding: approved.businessBinding,
        ...(profile?.defaultSkill === undefined ? {} : { defaultSkill: profile.defaultSkill }),
      });
    if (approved?.businessBinding !== undefined && !bindingSnapshot) {
      throw daemonError('execution_binding_rejected', 'Invalid committed business binding snapshot.');
    }
    const holder = authorization === undefined && boundLeases !== undefined ? subject ?? principalId : principalId;
    const key = approved === undefined ? undefined : JSON.stringify([
      holder, sessionId,
      credential === undefined ? null : [
        credential.leaseId,
        credential.mode === 'scoped'
          ? [...requireStringArrayField(credential, 'providers')].sort()
          : credential.provider,
      ],
      hostTools?.leaseId ?? null,
      ...(workflowHostPolicy === undefined ? [] : [[workflowHostPolicy.maxAgents ?? null, workflowHostPolicy.tokenBudget ?? null]]),
      ...(profile === undefined ? [] : [profile]),
      ...(bindingSnapshot === undefined ? [] : [bindingSnapshot]),
    ]);
    const credentialId = credential && requireStringField(credential, 'leaseId');
    const hostToolId = hostTools && requireStringField(hostTools, 'leaseId');
    const bindingAvailable = ownLeases
      ? reverseBridge.captureBindingAvailability(credentialId, hostToolId)
      : reverseBridge.captureBindingAvailability();
    const assertPrivateLeases = (): void => {
      if (ownLeases && !bindingAvailable()) {
        throw daemonError('execution_binding_unavailable', 'The original private lease or its connection is no longer available.');
      }
    };
    return {
      key,
      intentKey,
      ...(credential || hostTools ? {
        leaseRegistrationKey: (boundLeases?.bridge ?? reverseBridge).leaseRegistrationKey(credentialId, hostToolId),
      } : {}),
      principalId,
      subject,
      sessionId,
      profile,
      bindingSnapshot,
      bindingAvailable,
      authorization: approved as import('../client-host-authorization.js').RuntimeExecutionAuthorization | undefined,
      ...(!approved && !credential && !hostTools ? { defaultForSession: (target: string) => createContext(undefined, undefined, target, {}) } : {}),
      ...(!sessionId || method !== 'input.submit' ? {} : {
        refresh(policy) {
          const now = refreshSessionExecution(policy, host.reverseBridgeHub, ownLeases);
          assertPrivateLeases();
          return createContext(now.leases === undefined ? authorization : { ...authorization, ...now.leases.approved }, intentKey ?? key, sessionId, now);
        },
      }),
      defaultSkill: bound?.defaultSkill ?? profile?.defaultSkill,
      assertAdmission,
      async bindRun(runInput, runId, baseExtensionRuntime) {
        assertAdmission();
        // Skill preparation can yield after refresh. Lease changes do not take the Session lock.
        assertPrivateLeases();
        const boundRun = await bindTrustedRunInput({
          params: {
            ...runInput,
            ...(credential !== undefined ? { credential } : {}),
            ...(hostTools !== undefined ? { hostTools } : {}),
            ...(workflowHostPolicy !== undefined ? { options: { ...runInput.options, workflowHostPolicy } } : {}),
          },
          profile,
          sessionId: runInput.sessionId,
          trustedRunId: runId,
          principalId,
          subject,
          clientName,
          clientVersion,
          reverseBridge: boundLeases?.bridge ?? reverseBridge,
          ...(boundLeases !== undefined ? { leasesBoundBySession: true as const } : {}),
          baseExtensionRuntime,
          trustedProductPreparation: true,
        }) as unknown as RuntimeStartRunInput;
        return bindingSnapshot === undefined ? boundRun : { ...boundRun, options: { ...boundRun.options, executionBinding: bindingSnapshot } };
      },
    };
  };
  let context = createContext(sessionBinding?.leases === undefined ? authorization : { ...authorization, ...sessionBinding.leases.approved });
  if (method === 'run.recover' && context.resolve !== undefined) {
    const status = await runtime.runs.get(requireStringField(params, 'runId'));
    const original = status.executionBinding;
    context = await context.resolve({
      phase: 'recovery',
      sessionId: status.sessionId,
      recovery: {
        runId: status.runId,
        ...(original === undefined ? {} : { snapshot: original }),
        profile: {
          agentProfile: status.effectiveConfig?.agentProfile,
          taskVerification: status.effectiveConfig?.verification,
          defaultSkill: original?.defaultSkill,
          requiredWorkMode: status.requiredWorkMode,
        },
      },
    });
    if (original !== undefined && !isDeepStrictEqual(context.bindingSnapshot?.businessBinding, original.businessBinding)) {
      throw daemonError('execution_binding_changed', 'Recovery must retain the originally admitted business identity.');
    }
  }
  return withProductExecution(context, dispatch);
}

/** A Run started as this client, its end kept for the client to wait on. */
export async function startRun(
  host: ProductExecutionHost,
  client: ProductExecutionClient & Pick<RuntimeDaemonConnectionState, 'runResults'>,
  params: Record<string, unknown>,
): Promise<{ readonly runId: string; readonly sessionId: string; readonly turnId?: string; readonly warnings?: readonly string[] }> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge, runResults } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const sessionId = requireStringField(params, 'sessionId');
  const trustedRunId = `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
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
  host: ProductExecutionHost,
  client: ProductExecutionClient & Pick<RuntimeDaemonConnectionState, 'runResults'>,
  params: Record<string, unknown>,
): Promise<{ readonly runId: string; readonly sessionId: string; readonly turnId?: string }> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge, runResults } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const runId = requireStringField(params, 'runId');
  const status = await runtime.runs.get(runId);
  if (!sameRequester(status.origin, { principalId, subject })) {
    throw daemonError('permission_denied', 'Generation recovery requires the original principal.');
  }
  const execution = currentProductExecution();
  const authorization = execution?.authorization ?? optionalRecord(params.authorization);
  const bound = await bindTrustedRunInput({
    params: { ...params, ...authorization },
    profile: execution?.profile,
    sessionId: status.sessionId,
    trustedRunId: runId,
    principalId,
    subject,
    clientName,
    clientVersion,
    reverseBridge,
  });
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
  if (!sameRequester(status.origin, { principalId, subject })) {
    throw daemonError('permission_denied', 'Run resume requires the original principal.');
  }
  const execution = currentProductExecution();
  const authorization = execution?.authorization ?? optionalRecord(params.authorization);
  const bound = await bindTrustedRunInput({
    params: { ...params, ...authorization },
    profile: execution?.profile,
    sessionId: status.sessionId,
    trustedRunId: runId,
    principalId,
    subject,
    clientName,
    clientVersion,
    reverseBridge,
  });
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

/** Summarises a Session's conversation for this client, with the key a lease it holds lends when it names one. */
export async function compactSession(
  host: Pick<ProductExecutionHost, 'runtime' | 'clientLifecycle'>,
  client: ProductExecutionClient,
  params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['sessions']['compact']>>> {
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  host.clientLifecycle?.assertAdmission(principalId);
  const sessionId = requireStringField(params, 'sessionId');
  const operationId = `compact_${randomUUID().replace(/-/g, '')}`;
  const origin = { principalId, subject, clientName, clientVersion };
  const binding = optionalRecord(params.credential);
  if (binding === undefined) {
    return host.runtime.sessions.compact({ ...params, operationId, origin } as unknown as RuntimeCompactSessionInput);
  }
  if (binding.mode !== 'scoped') {
    throw daemonError('client_upgrade_required', 'Manual compaction requires a scoped v2 credential binding.');
  }
  const provider = optionalStringField(params, 'provider');
  if (provider !== undefined && !requireStringArrayField(binding, 'providers').includes(provider)) {
    throw daemonError('credential_unavailable', 'Manual compaction Provider is outside the scoped credential binding.');
  }
  const providerCredentialAccess = bindTrustedScopedCredentialAccess({
    binding,
    sessionId,
    target: { kind: 'operation', operation: 'session.compact', operationId },
    reverseBridge,
  });
  return host.runtime.sessions.compact({ ...params, sessionId, providerCredentialAccess, operationId, origin } as unknown as RuntimeCompactSessionInput);
}

/** Asks a provider which reasoning efforts a model takes, with the key a lease of this client lends when it names one. */
export function probeReasoningEfforts(
  runtime: KodaXRuntime,
  reverseBridge: RuntimeDaemonReverseBridge,
  params: Record<string, unknown>,
): ReturnType<KodaXRuntime['catalog']['probeReasoningEfforts']> {
  const binding = optionalRecord(params.credential);
  const provider = requireStringField(params, 'provider');
  const operationId = `probe_${randomUUID().replace(/-/g, '')}`;
  if (binding && binding.mode !== 'scoped') {
    throw daemonError('client_upgrade_required', 'Provider probing requires a scoped v2 credential binding.');
  }
  const access = binding ? bindTrustedScopedCredentialAccess({
    binding,
    sessionId: operationId,
    target: { kind: 'operation', operation: 'provider.reasoning.probe', operationId },
    reverseBridge,
  }) : undefined;
  if (access && !access.allowedProviders.includes(provider)) {
    throw daemonError('credential_unavailable', 'Probe provider is outside the credential binding.');
  }
  return runtime.catalog.probeReasoningEfforts({
    provider,
    model: optionalStringField(params, 'model'),
    efforts: requireStringArrayField(params, 'efforts'),
    ...(binding ? { credential: binding } : {}),
    ...(access ? { providerCredentialAccess: access } : {}),
  } as Parameters<KodaXRuntime['catalog']['probeReasoningEfforts']>[0]);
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

interface SessionExecution {
  readonly leases?: { readonly approved: Record<string, unknown>; readonly bridge: RuntimeDaemonReverseBridge };
  readonly defaultSkill?: NonNullable<ClientSessionPolicy['defaultSkill']>;
}

function sessionExecution(
  policy: ClientSessionPolicy | undefined,
  hub: RuntimeDaemonReverseBridgeHub | undefined,
  ownLeases: boolean,
): SessionExecution {
  const leases = sessionLeaseAuthorization(policy?.leases, hub, ownLeases);
  return {
    ...(leases === undefined ? {} : { leases }),
    ...(policy?.defaultSkill === undefined ? {} : { defaultSkill: policy.defaultSkill }),
  };
}

function refreshSessionExecution(
  policy: ClientSessionPolicy | undefined,
  hub: RuntimeDaemonReverseBridgeHub | undefined,
  ownLeases: boolean,
): SessionExecution {
  try {
    return sessionExecution(policy, hub, ownLeases);
  } catch (error: unknown) {
    if (isRecord(error) && isRecord(error.data) && error.data.reason === 'lease_bound_by_session') {
      throw daemonError('execution_binding_changed', 'The Session now binds leases and cannot accept private leases.');
    }
    if (isRecord(error) && error.code === 'host_tool_unavailable') {
      throw daemonError('execution_binding_unavailable', String(error.message), { reason: 'lease_holder_away' });
    }
    throw error;
  }
}

/**
 * How a Session wake's turn runs on this Host (FEATURE_323): on the leases the
 * Session binds, through the instance that holds them, as its requester; undefined
 * when the Session binds none. A holder that is away makes the wake wait for it.
 */
export async function sessionWakeExecution(
  host: ProductExecutionHost,
  sessionId: string,
  requester: RuntimeRequester | undefined,
): Promise<ProductExecutionContext | undefined> {
  const bound = refreshSessionExecution((await host.runtime.sessions.load(sessionId)).policy, host.reverseBridgeHub, false);
  if (bound.leases === undefined) return undefined;
  return runProductExecution(
    host,
    {
      principalId: requester?.principalId ?? 'session-wake',
      subject: requester?.subject,
      reverseBridge: bound.leases.bridge,
    },
    'input.submit',
    { sessionId },
    async () => currentProductExecution(),
  );
}

function sessionLeaseAuthorization(
  leases: ClientSessionLeases | undefined,
  hub: RuntimeDaemonReverseBridgeHub | undefined,
  ownLeases: boolean,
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
  return {
    bridge,
    approved: {
      ...(credential !== undefined ? { credential: { leaseId: credential.id, mode: 'scoped', providers: [...credential.providers] } } : {}),
      ...(leases.hostTools !== undefined ? { hostTools: { leaseId: leases.hostTools } } : {}),
    },
  };
}

/** Starts a child the client asks for, on the leases it sends or its Session binds. */
export async function spawnActor(
  host: ProductExecutionHost,
  client: ProductExecutionClient,
  params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['agents']['spawn']>>> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const sessionId = requireStringField(params, 'sessionId');
  const actorInput = requireRecord(params.input);
  const actorKind = optionalStringField(actorInput, 'kind') ?? 'native';
  if (actorKind !== 'native' && (optionalRecord(params.authorization)?.tools !== undefined
    || optionalRecord(params.authorization)?.hostTools !== undefined)) {
    throw daemonError('invalid_params', 'External Actors cannot bind native tools or a Host Tool runtime.');
  }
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
    actorInput as unknown as Parameters<KodaXRuntime['agents']['spawn']>[1],
    {
      ...(credentialAccessFactory === undefined ? {} : { providerCredentialAccessFactory: credentialAccessFactory }),
      assertAdmission: () => host.clientLifecycle?.assertAdmission(principalId),
      origin: { principalId, subject, clientName, clientVersion },
      tools: actorAuthorization?.tools,
      actorExtensionRuntime: actorToolRuntimeFactory(actorAuthorization, sessionId, bridge),
      requestId: optionalStringField(params, 'requestId'),
    } as RuntimeAgentOperationOptions & {
      readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
    },
  );
}

/** Gives a child a new objective, on the leases the client sends or its Session binds. */
export async function followupActor(
  host: ProductExecutionHost,
  client: ProductExecutionClient,
  params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['agents']['followup']>>> {
  const { runtime } = host;
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const expectedRevision = optionalIntegerField(params, 'expectedRevision');
  const sessionId = requireStringField(params, 'sessionId');
  const actorPath = requireStringField(params, 'actorPath');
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
    requireStringField(params, 'objective'),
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
      requestId: optionalStringField(params, 'requestId'),
    } as RuntimeAgentFollowupOptions & {
      readonly providerCredentialAccessFactory?: CodingActorCredentialAccessFactory;
    },
  );
}

/** Starts a workflow the client asks for, inside the Session it names. The source is declarative; the runtime resolves and checks it. */
export async function startWorkflow(
  runtime: KodaXRuntime,
  client: ProductExecutionClient,
  params: Record<string, unknown>,
): Promise<Awaited<ReturnType<KodaXRuntime['workflows']['start']>>> {
  const { principalId, subject, clientName, clientVersion, reverseBridge } = client;
  const workflowInput: RuntimeWorkflowStartInput = {
    ...(params.settingsDefaults === 'product' ? { settingsDefaults: 'product' as const } : {}),
    ...(optionalStringField(params, 'sessionId') !== undefined ? { sessionId: optionalStringField(params, 'sessionId')! } : {}),
    ...(optionalStringField(params, 'inputId') !== undefined ? { inputId: optionalStringField(params, 'inputId')! } : {}),
    projectRoot: requireStringField(params, 'projectRoot'),
    source: params.source as RuntimeWorkflowStartInput['source'],
    ...(params.args !== undefined ? { args: params.args } : {}),
    ...(optionalStringField(params, 'provider') !== undefined
      ? { provider: optionalStringField(params, 'provider')! }
      : {}),
    ...(optionalStringField(params, 'model') !== undefined
      ? { model: optionalStringField(params, 'model')! }
      : {}),
    ...(params.metadata !== undefined
      ? { metadata: params.metadata as RuntimeWorkflowStartInput['metadata'] }
      : {}),
  };
  if (workflowInput.sessionId === undefined) {
    if (params.credential !== undefined) {
      throw daemonError('invalid_params', 'Workflow credential binding requires an explicit sessionId.');
    }
    if (workflowInput.inputId !== undefined) {
      throw daemonError('invalid_params', 'A workflow inputId names an input of the explicit sessionId.');
    }
    return runtime.workflows.start(workflowInput);
  }
  const trusted = await bindTrustedRunInput({
    params: { ...workflowInput, ...(params.credential !== undefined ? { credential: params.credential } : {}) },
    sessionId: workflowInput.sessionId,
    trustedRunId: `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    principalId,
    subject,
    clientName,
    clientVersion,
    reverseBridge,
  });
  return runtime.workflows.start(trusted as unknown as RuntimeWorkflowStartInput);
}

/** Stops the Host: a managed one once no work would be lost, an embedded one by closing its runtime. */
export function stopHost(host: Pick<RuntimeHostConnectionOptions, 'management' | 'stop' | 'runtime'>): Promise<unknown> {
  if (host.management) return host.management.stop();
  if (host.stop) return Promise.resolve(host.stop());
  return host.runtime.close().then(() => ({ ok: true }));
}

/** With a `sessionId`, an Agent query is asked as that Session's children are checked when they start. */
export function sessionAgentContext(runtime: KodaXRuntime, sessionId: unknown): Partial<AgentDispatchContext> {
  if (sessionId === undefined) return {};
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw daemonError('invalid_params', 'sessionId must be a non-empty string.');
  }
  return runtime.agents.sessionContext?.(sessionId) ?? { actorId: `runtime:${sessionId}` };
}

/** Compares in time that does not depend on where the two values differ. */
export function sameSecret(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

async function actorLeases(
  runtime: KodaXRuntime,
  sessionId: string,
  params: Record<string, unknown>,
  hub: RuntimeDaemonReverseBridgeHub | undefined,
  own: RuntimeDaemonReverseBridge,
): Promise<{ readonly authorization: Record<string, unknown> | undefined; readonly bridge: RuntimeDaemonReverseBridge; readonly lent: boolean }> {
  const authorization = optionalRecord(params.authorization);
  const ownLeases = params.credential !== undefined || authorization?.credential !== undefined || authorization?.hostTools !== undefined;
  const session = sessionLeaseAuthorization((await runtime.sessions.load(sessionId)).policy?.leases, hub, ownLeases);
  return session === undefined
    ? { authorization, bridge: own, lent: false }
    : { authorization: { ...authorization, ...session.approved }, bridge: session.bridge, lent: true };
}

function actorToolRuntimeFactory(
  authorization: Record<string, unknown> | undefined,
  sessionId: string,
  bridge: RuntimeDaemonReverseBridge | undefined,
) {
  const hostTools = optionalRecord(authorization?.hostTools);
  if (hostTools === undefined) return undefined;
  if (!bridge) throw daemonError('host_tool_unavailable', 'Actor Host tools require a reverse bridge.');
  const leaseId = requireStringField(hostTools, 'leaseId');
  rejectHostToolNameCollisions(bridge, leaseId);
  return (runId: string, base: ReturnType<typeof getActiveExtensionRuntime>) => {
    const scoped = bridge.createHostToolRuntime({
      leaseId,
      sessionId,
      runId,
      allowedTools: authorization?.tools === undefined ? undefined : requireStringArrayField(authorization, 'tools'),
    });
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
  readonly leasesBoundBySession?: true;
}): Promise<Record<string, unknown>> {
  const credentialBinding = optionalRecord(input.params.credential);
  const hostToolBinding = optionalRecord(input.params.hostTools);
  const scopedCredentialAccess = credentialBinding?.mode === 'scoped'
    ? bindTrustedScopedCredentialAccess({
      binding: credentialBinding,
      sessionId: input.sessionId,
      target: {
        kind: 'run',
        runId: input.trustedRunId,
      },
      reverseBridge: input.reverseBridge,
    })
    : undefined;
  const providerCredential = credentialBinding === undefined || scopedCredentialAccess !== undefined
    ? undefined
    : await input.reverseBridge.acquireCredential({
      leaseId: requireStringField(credentialBinding, 'leaseId'),
      provider: requireStringField(credentialBinding, 'provider'),
      sessionId: input.sessionId,
      runId: input.trustedRunId,
    });
  const hostToolLeaseId =
    hostToolBinding === undefined
      ? undefined
      : requireStringField(hostToolBinding, 'leaseId');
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
        ...(input.profile === undefined ? {} : {
          allowedTools: input.reverseBridge.getHostTools(hostToolLeaseId)?.tools
            .filter(tool => executionProfileAllowsTool(input.profile, hostToolMetadata(tool)))
            .map(tool => tool.name) ?? [],
        }),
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
            ([key]) => key !== 'configHome' && key !== 'memoryIdentity' && key !== 'contextIdentitySessionId'
              && (key !== 'commandInvocation' || input.trustedProductPreparation === true),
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
      ...(input.clientName !== undefined ? { clientName: input.clientName } : {}),
      ...(input.clientVersion !== undefined ? { clientVersion: input.clientVersion } : {}),
    },
    ...(providerCredential !== undefined ? { providerCredential } : {}),
    ...(scopedCredentialAccess !== undefined ? { providerCredentialAccess: scopedCredentialAccess } : {}),
    ...(credentialBinding !== undefined && scopedCredentialAccess === undefined
      ? { providerCredentialProvider: requireStringField(credentialBinding, 'provider') }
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
              toolVisibilityPolicy: createExecutionToolPolicy(
                executionToolCeiling!,
                typeof previousPolicy === 'function'
                  ? previousPolicy as import('@kodax-ai/coding/client-contract').KodaXToolVisibilityPolicy
                  : undefined,
              ),
            },
          }),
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
  const lease = peek ? reverseBridge.peekHostTools(leaseId) : reverseBridge.getHostTools(leaseId);
  if (lease === undefined) return;
  const registered = new Set(listTools());
  const collisions = lease.tools
    .map((tool) => tool.name)
    .filter((name) => registered.has(name))
    .sort();
  if (collisions.length > 0) {
    throw daemonError(
      'invalid_params',
      `Host tool names collide with registered tools and the run binding is rejected: ${collisions.join(', ')}.`,
    );
  }
}

function bindTrustedScopedCredentialAccess(input: {
  readonly binding: Record<string, unknown>;
  readonly sessionId: string;
  readonly target: RuntimeScopedCredentialTarget;
  readonly reverseBridge: RuntimeDaemonReverseBridge;
}): ProviderCredentialLeaseAccess {
  const leaseId = requireStringField(input.binding, 'leaseId');
  const providers = requireStringArrayField(input.binding, 'providers');
  if (
    providers.length === 0
    || providers.some((provider) => provider.trim().length === 0)
    || new Set(providers).size !== providers.length
  ) {
    throw daemonError(
      'invalid_params',
      'Scoped credential binding Providers must be non-empty and unique.',
    );
  }
  const lease = input.reverseBridge.getCredential(leaseId);
  if (lease?.brokerVersion !== 2) {
    throw daemonError(
      'credential_unavailable',
      'Scoped credential binding requires an active v2 credential lease.',
    );
  }
  const leaseProviders = new Set(lease.providers);
  if (providers.some((provider) => !leaseProviders.has(provider))) {
    throw daemonError(
      'credential_unavailable',
      'Scoped credential binding exceeds the registered Provider allowlist.',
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
      purpose: purpose === 'cache_refresh' || purpose === 'next_step_suggestion' ? 'utility' : purpose,
      signal,
    }),
    recoverRejectedCredential: async (provider, rejectedCredentialFingerprint, signal, attribution, connectionFingerprint) => {
      await input.reverseBridge.acquireScopedCredential({
        credentialContextVersion: 1,
        rejectedCredentialFingerprint,
        ...(connectionFingerprint ? { connectionFingerprint } : {}),
        leaseId,
        provider,
        sessionId: input.sessionId,
        target: attributedCredentialTarget(input.target, attribution),
        purpose: 'utility',
        signal,
      });
    },
  };
}

function attributedCredentialTarget(
  base: RuntimeScopedCredentialTarget,
  attribution: ProviderCredentialAttribution | undefined,
): RuntimeScopedCredentialTarget {
  if (attribution === undefined) return base;
  const parentRunId = base.kind === 'run'
    ? base.runId
    : base.kind === 'actor_turn' || base.kind === 'workflow'
      ? base.parentRunId
      : undefined;
  if (attribution.kind === 'actor_turn') {
    return {
      kind: 'actor_turn',
      actorPath: attribution.actorPath,
      turnId: attribution.turnId,
      ...(parentRunId === undefined ? {} : { parentRunId }),
    };
  }
  return {
    kind: 'workflow',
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
  if (binding.mode !== 'scoped') {
    throw daemonError(
      'client_upgrade_required',
      'Agent credential binding requires a scoped v2 credential lease.',
    );
  }
  const boundProviders = requireStringArrayField(binding, 'providers');
  return ({ actorPath, turnId, providers }) => {
    if (
      !providers.includes('*')
      && boundProviders.some((provider) => !providers.includes(provider))
    ) {
      throw daemonError(
        'credential_unavailable',
        'Agent credential binding exceeds the admitted Actor Provider authority.',
      );
    }
    return bindTrustedScopedCredentialAccess({
      binding,
      sessionId: input.sessionId,
      target: { kind: 'actor_turn', actorPath, turnId },
      reverseBridge: input.reverseBridge,
    });
  };
}

function assertDaemonAgentCredentialBinding(
  actorKind: string,
  binding: Record<string, unknown> | undefined,
): void {
  if (actorKind === 'external' && binding !== undefined) {
    throw daemonError(
      'invalid_params',
      'External Agents use credentialRef and cannot bind Runtime Provider credentials.',
    );
  }
}

async function searchCapabilityRuntimeSnapshot(
  runtime: ExtensionRuntimeContract,
  providerId: string,
  query: string,
  options: Parameters<NonNullable<ExtensionRuntimeContract['searchCapabilitySnapshot']>>[2],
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
    freshness: 'unknown',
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
      return base.hasCapabilityProvider?.(providerId) === true;
    },
    async searchCapabilities(providerId, query, options) {
      if (providerId === 'mcp' && base.hasCapabilityProvider?.(providerId) === false) {
        return [];
      }
      return base.searchCapabilities(providerId, query, options);
    },
    async searchCapabilitySnapshot(providerId, query, options) {
      if (providerId === 'mcp' && base.hasCapabilityProvider?.(providerId) === false) {
        return {
          items: [],
          complete: false,
          freshness: 'unknown',
        };
      }
      return searchCapabilityRuntimeSnapshot(base, providerId, query, options);
    },
    async describeCapability(providerId, capabilityId) {
      if (capabilityId.startsWith('host:')) {
        return host.describeCapability(providerId, capabilityId);
      }
      return base.describeCapability(providerId, capabilityId);
    },
    executeCapability(providerId, capabilityId, input, options) {
      return capabilityId.startsWith('host:')
        ? host.executeCapability(providerId, capabilityId, input, options)
        : base.executeCapability(providerId, capabilityId, input, options);
    },
    readCapability(providerId, capabilityId, options, controls) {
      return base.readCapability(providerId, capabilityId, options, controls);
    },
    getCapabilityPrompt(providerId, capabilityId, args) {
      return base.getCapabilityPrompt(providerId, capabilityId, args);
    },
    getCapabilityPromptContext(providerId, options) {
      return base.getCapabilityPromptContext(providerId, options);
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
        describeRunTool(
          providerId: string,
          capabilityId: string,
          input: Record<string, unknown>,
          context: { readonly signal: AbortSignal; readonly toolCallId: string },
        ) {
          const owner = capabilityId.startsWith('host:') ? host : base;
          return owner.describeRunTool?.(providerId, capabilityId, input, context) ?? Promise.resolve(undefined);
        },
      }
      : {}),
    ...(base.getDefaults !== undefined ? { getDefaults: () => base.getDefaults!() } : {}),
    ...(base.bindController !== undefined ? { bindController: (controller) => base.bindController!(controller) } : {}),
    ...(base.hydrateSession !== undefined ? { hydrateSession: (sessionId) => base.hydrateSession!(sessionId) } : {}),
    ...(() => {
      const hookBase = base as Partial<Pick<
        KodaXExtensionRuntime,
        'emit' | 'runHook' | 'runPathReadHook' | 'hasPathReadHandlers' | 'runToolAfterHook'
      >>;
      return {
        ...(hookBase.emit !== undefined ? { emit: hookBase.emit.bind(base) } : {}),
        ...(hookBase.runHook !== undefined ? { runHook: hookBase.runHook.bind(base) } : {}),
        ...(hookBase.runPathReadHook !== undefined ? { runPathReadHook: hookBase.runPathReadHook.bind(base) } : {}),
        ...(hookBase.hasPathReadHandlers !== undefined ? { hasPathReadHandlers: hookBase.hasPathReadHandlers.bind(base) } : {}),
        ...(hookBase.runToolAfterHook !== undefined ? { runToolAfterHook: hookBase.runToolAfterHook.bind(base) } : {}),
      };
    })(),
  };
}

function parseRuntimeClientPrincipal(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  const instanceId = value.instanceId;
  if (
    typeof instanceId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{4,160}$/.test(instanceId)
  ) {
    return fallback;
  }
  const secret = parseRuntimeClientInstanceSecret(value);
  return secret === undefined ? instanceId : runtimeClientPrincipal(instanceId, secret);
}

function parseRuntimeClientInstanceSecret(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const secret = value.instanceSecret;
  return typeof secret === 'string' ? secret : undefined;
}

function parseRuntimeClientName(value: unknown): string | undefined {
  return isRecord(value) && typeof value.name === 'string' && value.name.length > 0
    ? value.name
    : undefined;
}

function parseRuntimeClientVersion(value: unknown): string | undefined {
  return isRecord(value) && typeof value.version === 'string' && value.version.length > 0
    ? value.version
    : undefined;
}

function runtimeDaemonClientSnapshot(
  daemonConnectionId: string,
  principalId: string,
  value: unknown,
): RuntimeDaemonClientSnapshot {
  const record = isRecord(value) ? value : {};
  const name = daemonClientDisplayField(record.name, RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.name);
  const title = daemonClientDisplayField(record.title, RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.title);
  const version = daemonClientDisplayField(record.version, RUNTIME_DAEMON_CLIENT_DISPLAY_LIMITS.version);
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

function daemonClientDisplayField(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length === 0 || UNSAFE_RUNTIME_DAEMON_CLIENT_DISPLAY_PATTERN.test(normalized)
    ? undefined
    : normalized.slice(0, limit);
}

function runtimeDaemonClientType(value: unknown): RuntimeDaemonClientType {
  return value === 'app' || value === 'cli' || value === 'diagnostic' || value === 'automation'
    ? value
    : 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw daemonError('invalid_request', 'Expected params to be an object.');
  }
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return requireRecord(value);
}

function requireStringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw daemonError('invalid_request', `Expected string param: ${key}`);
  }
  return value;
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw daemonError('invalid_request', `Expected optional string param: ${key}`);
  }
  return value;
}

function optionalIntegerField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw daemonError('invalid_request', `Expected optional non-negative integer param: ${key}`);
  }
  return value as number;
}

function requireStringArrayField(record: Record<string, unknown>, key: string): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw daemonError('invalid_request', `Expected string array param: ${key}`);
  }
  return value as string[];
}
