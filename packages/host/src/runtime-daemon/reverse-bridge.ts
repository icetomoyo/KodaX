import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

import { emitKodaXDiagnostic, type CapabilityResult } from '@kodax-ai/agent';
import { getTool } from '@kodax-ai/coding';
import type {
  ExtensionRuntimeContract,
  RunScopedToolControl,
  RunScopedToolDefinition,
} from '@kodax-ai/coding';
import type {
  RuntimeCredentialLease,
  RuntimeHostToolDescriptor,
  RuntimeHostToolLease,
  RuntimeHostToolResult,
  RuntimeHostToolInvocationStatus,
  RuntimeRunRequirements,
  RuntimeScopedCredentialPurpose,
  RuntimeScopedCredentialTarget,
  RuntimeSubscription,
} from '../runtime/types.js';
import {
  HOST_TOOL_SERIAL_SCOPE_PATTERN,
  MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
  MAX_HOST_TOOL_TIMEOUT_MS,
  MIN_HOST_TOOL_TIMEOUT_MS,
} from '../host-protocol/codec.js';
import type { HostLeaseCancel, HostLeaseCancelReason, HostLeaseRequest, HostToolResult } from '../host-protocol/lease.js';
import type { RuntimeDaemonErrorCode } from './host-errors.js';

/**
 * What the Host asks of the client that holds a lease.
 */
export type RuntimeDaemonReverseCall =
  | { readonly method: 'lease.request'; readonly params: HostLeaseRequest }
  | { readonly method: 'lease.cancel'; readonly params: HostLeaseCancel };

export type RuntimeDaemonReverseCallSink = (call: RuntimeDaemonReverseCall) => void;

export const DEFAULT_REVERSE_CALL_TIMEOUT_MS = 60_000;
export const DEFAULT_HOST_TOOL_MAX_RESULT_BYTES = 1_048_576;
const MAX_HOST_TOOLS_PER_LEASE = 64;
const MAX_HOST_TOOL_TEXT_LENGTH = 4_096;
export const MAX_HOST_TOOL_INVOCATION_STATES = 1_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const HOST_TOOL_LEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
interface CredentialLeaseRecord extends RuntimeCredentialLease {
  readonly registrationId: string;
  readonly providerSet: ReadonlySet<string>;
  readonly brokerVersion: 1 | 2;
  readonly controller: AbortController;
}

interface HostToolLeaseRecord extends RuntimeHostToolLease {
  readonly registrationId: string;
  readonly byName: ReadonlyMap<string, RuntimeHostToolDescriptor>;
}

interface PendingCredential {
  readonly lease: CredentialLeaseRecord;
  readonly resolve: (credential: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly releaseAbort?: () => void;
}

interface PendingHostTool {
  readonly sessionId: string;
  readonly invocationId: string;
  readonly toolName: string;
  readonly resolve: (result: RuntimeHostToolResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly releaseAbort?: () => void;
  readonly call: RuntimeDaemonReverseCall;
  readonly leaseId: string;
  dispatched: boolean;
}

/** A review request is never queued or recorded: it settles on an answer, an abort or a lost connection. */
interface PendingHostToolReview {
  readonly resolve: (facts: string | undefined) => void;
  readonly reject: (error: Error) => void;
  readonly release: () => void;
}

export interface RuntimeDaemonReverseBridgeLimits {
  readonly callTimeoutMs: number;
  readonly maxResultBytes: number;
}

export function runtimeDaemonReverseBridgeLimits(): RuntimeDaemonReverseBridgeLimits {
  return {
    callTimeoutMs: positiveIntegerEnvironment(
      'KODAX_REVERSE_CALL_TIMEOUT_MS',
      DEFAULT_REVERSE_CALL_TIMEOUT_MS,
    ),
    maxResultBytes: positiveIntegerEnvironment(
      'KODAX_HOST_TOOL_MAX_RESULT_BYTES',
      DEFAULT_HOST_TOOL_MAX_RESULT_BYTES,
    ),
  };
}

export interface RuntimeDaemonReverseBridge {
  attachTransport(
    notify: RuntimeDaemonReverseCallSink,
  ): RuntimeSubscription;
  /** Whether a connection of the client is attached to send requests to. */
  isConnected(): boolean;
  /** Private leases follow their original registration on this client instance. Other bindings follow the connection. */
  captureBindingAvailability(credentialId?: string, hostToolId?: string): () => boolean;
  /** Process-local identity of the registrations, independent of the caller's lease IDs. */
  leaseRegistrationKey(credentialId?: string, hostToolId?: string): string;
  registerCredential(input: {
    readonly leaseId: string;
    readonly providers: readonly string[];
    readonly expiresAt?: string;
    readonly brokerVersion?: 1 | 2;
  }): RuntimeCredentialLease;
  getCredential(leaseId: string): RuntimeCredentialLease | undefined;
  revokeCredential(leaseId: string): boolean;
  supplyCredential(input: {
    readonly requestId: string;
    readonly credential?: string;
    readonly error?: string;
  }): boolean;
  acquireCredential(input: {
    readonly leaseId: string;
    readonly provider: string;
    readonly sessionId: string;
    readonly runId: string;
  }): Promise<string>;
  acquireScopedCredential(input: {
    readonly credentialContextVersion?: 1;
    readonly rejectedCredentialFingerprint?: string;
    readonly connectionFingerprint?: string;
    readonly leaseId: string;
    readonly provider: string;
    readonly sessionId: string;
    readonly target: RuntimeScopedCredentialTarget;
    readonly purpose: RuntimeScopedCredentialPurpose;
    readonly signal?: AbortSignal;
  }): Promise<string>;
  isCredentialActive(leaseId: string): boolean;
  credentialSignal(leaseId: string): AbortSignal | undefined;
  registerHostTools(input: {
    readonly leaseId: string;
    readonly tools: readonly RuntimeHostToolDescriptor[];
  }): RuntimeHostToolLease;
  /** The lease, and the calls that waited for its client go out: the client asking is back for them. */
  getHostTools(leaseId: string): RuntimeHostToolLease | undefined;
  /** The lease, leaving its waiting calls where they are. */
  peekHostTools(leaseId: string): RuntimeHostToolLease | undefined;
  revokeHostTools(leaseId: string): boolean;
  retireLeases(): void;
  peekPendingHostTool(invocationId: string): { readonly sessionId: string } | undefined;
  completeHostTool(input: {
    readonly invocationId: string;
    readonly result?: RuntimeHostToolResult;
    /** Charge the client's JSON before the Host expands blob references into local paths. */
    readonly wireResult?: HostToolResult;
    readonly error?: string;
  }): boolean;
  /** Answers one `host_tool_review` request; `false` when it had ended already. */
  completeHostToolReview(input: {
    readonly callId: string;
    readonly facts?: string;
    readonly error?: string;
  }): boolean;
  getHostToolInvocation(invocationId: string): RuntimeHostToolInvocationStatus | undefined;
  createHostToolRuntime(input: {
    readonly leaseId: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly allowedTools?: readonly string[];
  }): ExtensionRuntimeContract;
  getRunRequirements(runId: string): RuntimeRunRequirements | undefined;
  close(): void;
}

export interface RuntimeDaemonReverseBridgeHubAttachment {
  readonly bridge: RuntimeDaemonReverseBridge;
  /**
   * Names the client instance, for a client that can come back as the same
   * instance. A Session that binds leases records it, never the secret.
   */
  readonly holder?: string;
  close(): void;
}

export interface RuntimeDaemonReverseBridgeHub {
  retireClient(principalId: string): void;
  attach(input: {
    readonly principalId: string;
    readonly connectionId: string;
    readonly instanceSecret?: string;
    readonly notify: RuntimeDaemonReverseCallSink;
    /** Retire the previous RPC connection as well as its reverse transport. */
    readonly onReplaced?: () => void;
  }): RuntimeDaemonReverseBridgeHubAttachment;
  getRunRequirements(runId: string): RuntimeRunRequirements | undefined;
  /** The bridge of the instance a holder names, connected or not. Gone after a Host restart until it attaches again. */
  heldBy(holder: string): RuntimeDaemonReverseBridge | undefined;
  close(): void;
}

export interface RuntimeDaemonReverseBridgeHubOptions {
  /** Daemon-owned metadata only; arguments, results, and credentials are never stored. */
  readonly invocationStateFile?: string;
  /** A client attached or registered a lease, so work that waited for its leases may go on. */
  readonly onLeasesAvailable?: () => void;
}

interface RuntimeDaemonReverseBridgeOptions {
  readonly initialInvocations?: readonly RuntimeHostToolInvocationStatus[];
  readonly onInvocationsChanged?: (
    invocations: readonly RuntimeHostToolInvocationStatus[],
  ) => void;
  /** The client attached or registered a lease, so work that waited for it may go on. */
  readonly onLeasesAvailable?: () => void;
}

type CredentialRequestTarget =
  | { readonly version: 1; readonly runId: string }
  | {
      readonly version: 2;
      readonly credentialContextVersion?: 1;
      readonly rejectedCredentialFingerprint?: string;
      readonly connectionFingerprint?: string;
      readonly target: RuntimeScopedCredentialTarget;
      readonly purpose: RuntimeScopedCredentialPurpose;
      readonly signal?: AbortSignal;
    };

export function createRuntimeDaemonReverseBridge(
  initialNotify: RuntimeDaemonReverseCallSink | undefined,
  options: RuntimeDaemonReverseBridgeOptions = {},
): RuntimeDaemonReverseBridge {
  const limits = runtimeDaemonReverseBridgeLimits();
  const credentials = new Map<string, CredentialLeaseRecord>();
  const credentialExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const hostTools = new Map<string, HostToolLeaseRecord>();
  const pendingCredentials = new Map<string, PendingCredential>();
  const pendingHostTools = new Map<string, PendingHostTool>();
  const pendingHostToolReviews = new Map<string, PendingHostToolReview>();
  const hostToolInvocations = new Map(
    (options.initialInvocations ?? []).map((invocation) => [invocation.invocationId, invocation]),
  );
  const activeHostLeases = new Set<string>();
  const credentialRuns = new Map<string, { readonly leaseId: string; readonly provider: string }>();
  const hostToolRuns = new Map<string, string>();
  let activeTransport: {
    readonly id: string;
    readonly notify: RuntimeDaemonReverseCallSink;
  } | undefined;
  let closed = false;

  const requireOpen = (): void => {
    if (closed) throw bridgeError('host_tool_unavailable', 'Host bridge connection is closed.');
  };

  const clearCredentialRunsForLease = (leaseId: string): void => {
    for (const [runId, binding] of credentialRuns) {
      if (binding.leaseId === leaseId) credentialRuns.delete(runId);
    }
  };

  const rejectPendingCredentialsForLease = (
    lease: CredentialLeaseRecord,
    message: string,
  ): void => {
    for (const [requestId, pending] of pendingCredentials) {
      if (pending.lease !== lease) continue;
      pendingCredentials.delete(requestId);
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      pending.reject(bridgeError('credential_unavailable', message));
    }
  };

  const retireCredentialLease = (
    leaseId: string,
    lease: CredentialLeaseRecord,
    message: string,
  ): boolean => {
    if (credentials.get(leaseId) !== lease) return false;
    credentials.delete(leaseId);
    const expiryTimer = credentialExpiryTimers.get(leaseId);
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    credentialExpiryTimers.delete(leaseId);
    lease.controller.abort(new Error(message));
    rejectPendingCredentialsForLease(lease, message);
    clearCredentialRunsForLease(leaseId);
    return true;
  };

  const pruneExpiredCredentials = (): void => {
    const now = Date.now();
    for (const [leaseId, lease] of credentials) {
      if (lease.expiresAt !== undefined && Date.parse(lease.expiresAt) <= now) {
        retireCredentialLease(leaseId, lease, 'Credential lease expired.');
      }
    }
  };

  const scheduleCredentialExpiry = (lease: CredentialLeaseRecord): void => {
    if (lease.expiresAt === undefined) return;
    const expiresAt = Date.parse(lease.expiresAt);
    const expire = (): void => {
      if (credentials.get(lease.id) !== lease) return;
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) {
        retireCredentialLease(lease.id, lease, 'Credential lease expired.');
        return;
      }
      const timer = setTimeout(expire, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
      timer.unref?.();
      credentialExpiryTimers.set(lease.id, timer);
    };
    expire();
  };

  const rejectPendingCredentialRequests = (message: string): void => {
    for (const pending of pendingCredentials.values()) {
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      pending.reject(bridgeError('credential_unavailable', message));
    }
    pendingCredentials.clear();
  };

  const rejectDispatchedHostCalls = (): void => {
    for (const [invocationId, pending] of pendingHostTools) {
      if (!pending.dispatched) continue;
      pendingHostTools.delete(invocationId);
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      updateHostToolInvocation(invocationId, 'unknown');
      pending.reject(bridgeError(
        'host_tool_unknown',
        'Host tool client disconnected; the side-effect outcome is unknown.',
      ));
    }
  };

  const emitHostToolCancel = (
    invocationId: string,
    leaseId: string,
    reason: HostLeaseCancelReason,
  ): void => {
    const transport = activeTransport;
    if (closed || transport === undefined) return;
    try {
      transport.notify({
        method: 'lease.cancel',
        params: { callId: invocationId, leaseId, reason },
      });
    } catch (error) {
      // Best-effort one-way notification: transport send failures never abort settlement.
      emitKodaXDiagnostic({
        source: 'runtime.reverse-bridge',
        level: 'warn',
        message: `Failed to send lease.cancel for host tool invocation ${invocationId} (${reason}).`,
        detail: error,
      });
    }
  };

  const cancelPendingHostTool = (
    invocationId: string,
    reason: HostLeaseCancelReason,
    dispatchedMessage: string,
    undispatchedMessage: string,
  ): void => {
    const pending = pendingHostTools.get(invocationId);
    if (!pending) return;
    pendingHostTools.delete(invocationId);
    clearTimeout(pending.timer);
    pending.releaseAbort?.();
    updateHostToolInvocation(
      invocationId,
      pending.dispatched ? 'unknown' : 'not_dispatched',
    );
    if (pending.dispatched) {
      emitHostToolCancel(invocationId, pending.leaseId, reason);
    }
    pending.reject(bridgeError(
      pending.dispatched ? 'host_tool_unknown' : 'host_tool_unavailable',
      pending.dispatched ? dispatchedMessage : undispatchedMessage,
    ));
  };

  const takeHostToolReview = (callId: string): PendingHostToolReview | undefined => {
    const pending = pendingHostToolReviews.get(callId);
    if (pending === undefined) return undefined;
    pendingHostToolReviews.delete(callId);
    pending.release();
    return pending;
  };

  /** A review nobody can answer any more is judged from the call's input alone. */
  const dropHostToolReviews = (): void => {
    for (const callId of [...pendingHostToolReviews.keys()]) takeHostToolReview(callId)?.resolve(undefined);
  };

  const requestHostToolReview = (input: {
    readonly lease: HostToolLeaseRecord;
    readonly descriptor: RuntimeHostToolDescriptor;
    readonly sessionId: string;
    readonly runId: string;
    readonly toolInput: Record<string, unknown>;
    readonly signal: AbortSignal;
  }): Promise<string | undefined> => {
    const transport = activeTransport;
    if (
      closed || transport === undefined || input.signal.aborted
      || hostTools.get(input.lease.id) !== input.lease || !activeHostLeases.has(input.lease.id)
    ) return Promise.resolve(undefined);
    const callId = `hostreview_${randomUUID().replace(/-/g, '')}`;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => takeHostToolReview(callId)?.resolve(undefined);
      pendingHostToolReviews.set(callId, {
        resolve, reject, release: () => input.signal.removeEventListener('abort', onAbort),
      });
      input.signal.addEventListener('abort', onAbort, { once: true });
      try {
        transport.notify({ method: 'lease.request', params: {
          callId,
          kind: 'host_tool_review',
          leaseId: input.lease.id,
          tool: input.descriptor.name,
          sessionId: input.sessionId,
          runId: input.runId,
          input: input.toolInput,
        } });
      } catch (error: unknown) {
        takeHostToolReview(callId)?.reject(bridgeError(
          'host_tool_unavailable',
          `Host tool review request was not sent: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    });
  };

  const updateHostToolInvocation = (
    invocationId: string,
    state: RuntimeHostToolInvocationStatus['state'],
  ): void => {
    const current = hostToolInvocations.get(invocationId);
    if (current === undefined) return;
    const updated = {
      ...current,
      state,
      updatedAt: new Date().toISOString(),
    };
    const next = new Map(hostToolInvocations);
    next.delete(invocationId);
    next.set(invocationId, updated);
    while (next.size > MAX_HOST_TOOL_INVOCATION_STATES) {
      const oldest = next.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    options.onInvocationsChanged?.([...next.values()]);
    hostToolInvocations.clear();
    for (const [id, invocation] of next) hostToolInvocations.set(id, invocation);
  };

  const dispatchPendingHostCall = (invocationId: string, pending: PendingHostTool): void => {
    const transport = activeTransport;
    if (
      pending.dispatched
      || transport === undefined
      || !activeHostLeases.has(pending.leaseId)
    ) return;
    try {
      updateHostToolInvocation(invocationId, 'dispatched');
      pending.dispatched = true;
      transport.notify(pending.call);
    } catch {
      if (pendingHostTools.get(invocationId) !== pending) return;
      pendingHostTools.delete(invocationId);
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      updateHostToolInvocation(invocationId, 'unknown');
      pending.reject(bridgeError(
        'host_tool_unknown',
        'Host tool transport failed after durable dispatch; the side-effect outcome is unknown.',
      ));
    }
  };

  const invokeHostTool = async (input: {
    readonly lease: HostToolLeaseRecord;
    readonly descriptor: RuntimeHostToolDescriptor;
    readonly sessionId: string;
    readonly runId: string;
    readonly toolInput: Record<string, unknown>;
    readonly toolCallId?: string;
    readonly actorPath?: string;
    readonly actorTurnId?: string;
    readonly signal?: AbortSignal;
  }): Promise<RuntimeHostToolResult> => {
    requireOpen();
    if (hostTools.get(input.lease.id) !== input.lease) {
      throw bridgeError('host_tool_unavailable', 'Host tool lease was revoked.');
    }
    if (input.signal?.aborted) {
      throw bridgeError('host_tool_unavailable', `Host tool ${input.descriptor.name} was cancelled before dispatch.`);
    }
    const invocationId = `hostcall_${randomUUID().replace(/-/g, '')}`;
    const call: RuntimeDaemonReverseCall = { method: 'lease.request', params: {
      callId: invocationId,
      kind: 'host_tool',
      leaseId: input.lease.id,
      tool: input.descriptor.name,
      sessionId: input.sessionId,
      runId: input.runId,
      ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
      ...(input.actorPath !== undefined ? { actorPath: input.actorPath } : {}),
      ...(input.actorTurnId !== undefined ? { actorTurnId: input.actorTurnId } : {}),
      input: input.toolInput,
      sideEffect: input.descriptor.sideEffect,
    } };
    const invocation: RuntimeHostToolInvocationStatus = {
      invocationId,
      leaseId: input.lease.id,
      toolName: input.descriptor.name,
      sessionId: input.sessionId,
      runId: input.runId,
      state: 'prepared',
      updatedAt: new Date().toISOString(),
    };
    const nextInvocations = new Map(hostToolInvocations);
    nextInvocations.set(invocationId, invocation);
    while (nextInvocations.size > MAX_HOST_TOOL_INVOCATION_STATES) {
      const oldest = nextInvocations.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      nextInvocations.delete(oldest);
    }
    options.onInvocationsChanged?.([...nextInvocations.values()]);
    hostToolInvocations.clear();
    for (const [id, status] of nextInvocations) hostToolInvocations.set(id, status);
    const timeoutMs = input.descriptor.timeoutMs ?? limits.callTimeoutMs;
    const result = new Promise<RuntimeHostToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        cancelPendingHostTool(
          invocationId,
          'timeout',
          `Host tool ${input.descriptor.name} did not return a certain result before timeout.`,
          `Host tool ${input.descriptor.name} had no connected host before timeout.`,
        );
      }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => {
        cancelPendingHostTool(
          invocationId,
          'run_stopped',
          `Host tool ${input.descriptor.name} was cancelled while in flight; the side-effect outcome is unknown.`,
          `Host tool ${input.descriptor.name} was cancelled before dispatch.`,
        );
      };
      const releaseAbort = input.signal === undefined
        ? undefined
        : () => input.signal?.removeEventListener('abort', onAbort);
      pendingHostTools.set(invocationId, {
        sessionId: input.sessionId,
        invocationId,
        toolName: input.descriptor.name,
        resolve,
        reject,
        timer,
        releaseAbort,
        call,
        leaseId: input.lease.id,
        dispatched: false,
      });
      input.signal?.addEventListener('abort', onAbort, { once: true });
    });
    const pending = pendingHostTools.get(invocationId);
    if (pending) dispatchPendingHostCall(invocationId, pending);
    return result;
  };

  const acquireCredentialFromHost = async (input: {
    readonly leaseId: string;
    readonly provider: string;
    readonly sessionId: string;
    readonly request: CredentialRequestTarget;
  }): Promise<string> => {
    requireOpen();
    pruneExpiredCredentials();
    const lease = credentials.get(input.leaseId);
    if (
      !lease
      || lease.brokerVersion !== input.request.version
      || !lease.providerSet.has(input.provider)
    ) {
      throw bridgeError(
        'credential_unavailable',
        'Credential lease is missing, incompatible, or does not allow this provider.',
      );
    }
    const transport = activeTransport;
    if (!transport) {
      throw bridgeError('credential_unavailable', 'Credential broker transport is unavailable.');
    }
    const operationSignal = input.request.version === 2 ? input.request.signal : undefined;
    if (operationSignal?.aborted) {
      throw bridgeError('credential_unavailable', 'Credential operation was cancelled.');
    }
    const requestId = `credreq_${randomUUID().replace(/-/g, '')}`;
    const timeoutMs = lease.expiresAt === undefined
      ? limits.callTimeoutMs
      : Math.min(
          limits.callTimeoutMs,
          Math.max(1, Date.parse(lease.expiresAt) - Date.now()),
        );
    const result = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = pendingCredentials.get(requestId);
        if (pending === undefined) return;
        pendingCredentials.delete(requestId);
        pending.releaseAbort?.();
        reject(bridgeError('credential_unavailable', 'Credential lease expired or broker timed out.'));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => {
        const pending = pendingCredentials.get(requestId);
        if (pending === undefined) return;
        pendingCredentials.delete(requestId);
        clearTimeout(timer);
        pending.releaseAbort?.();
        reject(bridgeError('credential_unavailable', 'Credential operation was cancelled.'));
      };
      const releaseAbort = operationSignal === undefined
        ? undefined
        : () => operationSignal.removeEventListener('abort', onAbort);
      pendingCredentials.set(requestId, { lease, resolve, reject, timer, releaseAbort });
      if (operationSignal?.aborted) onAbort();
      else operationSignal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      if (!pendingCredentials.has(requestId)) return await result;
      transport.notify({ method: 'lease.request', params: {
        callId: requestId,
        kind: 'credential',
        leaseId: lease.id,
        provider: input.provider,
        sessionId: input.sessionId,
        // A version-1 lease is v1's: its connection sends v1's request, which names only the Run.
        ...(input.request.version === 1
          ? { target: { kind: 'run', runId: input.request.runId }, purpose: 'primary' }
          : {
              ...(input.request.credentialContextVersion ? { credentialContextVersion: input.request.credentialContextVersion } : {}),
              ...(input.request.rejectedCredentialFingerprint ? { rejectedCredentialFingerprint: input.request.rejectedCredentialFingerprint } : {}),
              ...(input.request.connectionFingerprint ? { connectionFingerprint: input.request.connectionFingerprint } : {}),
              target: input.request.target,
              purpose: input.request.purpose,
            }),
      } });
    } catch {
      const pending = pendingCredentials.get(requestId);
      if (pending) {
        pendingCredentials.delete(requestId);
        clearTimeout(pending.timer);
        pending.releaseAbort?.();
        pending.reject(bridgeError(
          'credential_unavailable',
          'Credential request was not dispatched.',
        ));
      }
    }
    const credential = await result;
    if (credentials.get(lease.id) !== lease) {
      throw bridgeError('credential_unavailable', 'Credential lease is no longer active.');
    }
    return credential;
  };

  if (initialNotify !== undefined) {
    activeTransport = { id: `bridge_${randomUUID().replace(/-/g, '')}`, notify: initialNotify };
  }

  return {
    isConnected: () => !closed && activeTransport !== undefined,
    leaseRegistrationKey(credentialId, hostToolId) {
      return JSON.stringify([
        credentialId === undefined ? null : credentials.get(credentialId)?.registrationId,
        hostToolId === undefined ? null : hostTools.get(hostToolId)?.registrationId,
      ]);
    },
    captureBindingAvailability(credentialId, hostToolId) {
      if (credentialId === undefined && hostToolId === undefined) {
        const captured = activeTransport;
        return () => !closed && captured !== undefined && activeTransport === captured;
      }
      // Only a stable client instance can reattach to this bridge. Its tools must be active again.
      const credential = credentialId === undefined ? undefined : credentials.get(credentialId);
      const tools = hostToolId === undefined ? undefined : hostTools.get(hostToolId);
      return () => {
        if (credentialId !== undefined) pruneExpiredCredentials();
        return !closed && activeTransport !== undefined
          && (credentialId === undefined || (credential !== undefined && credentials.get(credentialId) === credential))
          && (hostToolId === undefined || (tools !== undefined && hostTools.get(hostToolId) === tools && activeHostLeases.has(hostToolId)));
      };
    },
    attachTransport(notify) {
      requireOpen();
      if (activeTransport !== undefined) {
        rejectPendingCredentialRequests('Credential client connection was replaced.');
        rejectDispatchedHostCalls();
        dropHostToolReviews();
      }
      const id = `bridge_${randomUUID().replace(/-/g, '')}`;
      activeTransport = { id, notify };
      activeHostLeases.clear();
      options.onLeasesAvailable?.();
      return {
        close() {
          if (activeTransport?.id !== id) return;
          activeTransport = undefined;
          activeHostLeases.clear();
          rejectPendingCredentialRequests('Credential client disconnected.');
          rejectDispatchedHostCalls();
          dropHostToolReviews();
        },
      };
    },
    registerCredential(input) {
      requireOpen();
      pruneExpiredCredentials();
      if (
        input.providers.length === 0
        || input.providers.some((provider) => provider.trim().length === 0)
        || new Set(input.providers).size !== input.providers.length
      ) {
        throw bridgeError('invalid_params', 'Credential lease providers must be non-empty and unique.');
      }
      if (input.expiresAt !== undefined) {
        const expiresAt = Date.parse(input.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          throw bridgeError(
            'invalid_params',
            'Credential lease expiresAt must be a future ISO timestamp.',
          );
        }
      }
      if (credentials.has(input.leaseId)) {
        throw bridgeError('conflict', 'Credential lease ID is already registered on this connection.');
      }
      const lease: CredentialLeaseRecord = {
        registrationId: randomUUID(),
        id: input.leaseId,
        providers: [...input.providers],
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        brokerVersion: input.brokerVersion ?? 1,
        providerSet: new Set(input.providers),
        controller: new AbortController(),
      };
      credentials.set(input.leaseId, lease);
      scheduleCredentialExpiry(lease);
      if (!credentials.has(input.leaseId)) {
        throw bridgeError('credential_unavailable', 'Credential lease expired during registration.');
      }
      options.onLeasesAvailable?.();
      return publicCredentialLease(lease);
    },
    getCredential(leaseId) {
      pruneExpiredCredentials();
      const lease = credentials.get(leaseId);
      return lease === undefined ? undefined : publicCredentialLease(lease);
    },
    revokeCredential(leaseId) {
      const lease = credentials.get(leaseId);
      if (lease === undefined) return false;
      return retireCredentialLease(leaseId, lease, 'Credential lease was revoked.');
    },
    supplyCredential(input) {
      pruneExpiredCredentials();
      const pending = pendingCredentials.get(input.requestId);
      if (!pending) return false;
      pendingCredentials.delete(input.requestId);
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      if (credentials.get(pending.lease.id) !== pending.lease) {
        pending.reject(bridgeError('credential_unavailable', 'Credential lease is no longer active.'));
        return false;
      }
      if (input.credential !== undefined && input.credential.length > 0) {
        pending.resolve(input.credential);
      } else {
        pending.reject(bridgeError(
          'credential_unavailable',
          input.error ?? 'Credential broker returned no credential.',
        ));
      }
      return true;
    },
    async acquireCredential(input) {
      return acquireCredentialFromHost({
        leaseId: input.leaseId,
        provider: input.provider,
        sessionId: input.sessionId,
        request: { version: 1, runId: input.runId },
      }).then((credential) => {
        credentialRuns.set(input.runId, { leaseId: input.leaseId, provider: input.provider });
        return credential;
      });
    },
    acquireScopedCredential(input) {
      return acquireCredentialFromHost({
        leaseId: input.leaseId,
        provider: input.provider,
        sessionId: input.sessionId,
        request: {
          version: 2,
          ...(input.credentialContextVersion ? { credentialContextVersion: input.credentialContextVersion } : {}),
          ...(input.rejectedCredentialFingerprint ? { rejectedCredentialFingerprint: input.rejectedCredentialFingerprint } : {}),
          ...(input.connectionFingerprint ? { connectionFingerprint: input.connectionFingerprint } : {}),
          target: input.target,
          purpose: input.purpose,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        },
      });
    },
    isCredentialActive(leaseId) {
      pruneExpiredCredentials();
      return credentials.has(leaseId);
    },
    credentialSignal(leaseId) {
      pruneExpiredCredentials();
      return credentials.get(leaseId)?.controller.signal;
    },
    registerHostTools(input) {
      requireOpen();
      if (!HOST_TOOL_LEASE_ID_PATTERN.test(input.leaseId)) {
        throw bridgeError(
          'invalid_params',
          'Host tool lease ID characters are invalid (colon is reserved for capability ids).',
        );
      }
      const names = input.tools.map((tool) => tool.name);
      if (
        names.length === 0
        || names.length > MAX_HOST_TOOLS_PER_LEASE
        || new Set(names).size !== names.length
      ) {
        throw bridgeError('invalid_params', 'Host tool names must be non-empty and unique.');
      }
      if (hostTools.has(input.leaseId)) {
        throw bridgeError('conflict', 'Host tool lease ID is already registered on this connection.');
      }
      for (const tool of input.tools) validateHostToolDescriptor(tool);
      // A built-in or extension tool of the same name wins every call, so the lent one would never run.
      const shadowed = names.find((name) => getTool(name) !== undefined);
      if (shadowed !== undefined) {
        throw bridgeError('invalid_params', `Host tool name ${shadowed} is taken by a tool the Host has.`);
      }
      const lease: HostToolLeaseRecord = {
        registrationId: randomUUID(),
        id: input.leaseId,
        tools: input.tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema } })),
        byName: new Map(input.tools.map((tool) => [tool.name, tool])),
      };
      hostTools.set(input.leaseId, lease);
      activeHostLeases.add(input.leaseId);
      options.onLeasesAvailable?.();
      return { id: lease.id, tools: lease.tools };
    },
    getHostTools(leaseId) {
      const lease = hostTools.get(leaseId);
      if (lease !== undefined) {
        activeHostLeases.add(leaseId);
        for (const [invocationId, pending] of pendingHostTools) {
          if (pending.leaseId === leaseId) dispatchPendingHostCall(invocationId, pending);
        }
      }
      return lease === undefined ? undefined : { id: lease.id, tools: lease.tools };
    },
    peekHostTools(leaseId) {
      const lease = hostTools.get(leaseId);
      return lease === undefined ? undefined : { id: lease.id, tools: lease.tools };
    },
    revokeHostTools(leaseId) {
      const existed = hostTools.delete(leaseId);
      activeHostLeases.delete(leaseId);
      if (existed) {
        for (const [invocationId, pending] of [...pendingHostTools]) {
          if (pending.leaseId !== leaseId) continue;
          cancelPendingHostTool(
            invocationId,
            'lease_revoked',
            `Host tool ${pending.toolName} lease was revoked while in flight; the side-effect outcome is unknown.`,
            `Host tool ${pending.toolName} lease was revoked before dispatch.`,
          );
        }
      }
      return existed;
    },
    peekPendingHostTool(invocationId) {
      const pending = pendingHostTools.get(invocationId);
      return pending && { sessionId: pending.sessionId };
    },
    completeHostTool(input) {
      const pending = pendingHostTools.get(input.invocationId);
      if (!pending) return false;
      if (input.result !== undefined) {
        if (typeof input.result.content !== 'string' && !Array.isArray(input.result.content)) {
          throw bridgeError('invalid_params', 'Host tool result content must be a string or content blocks.');
        }
        if (input.result.isError !== undefined && typeof input.result.isError !== 'boolean') {
          throw bridgeError('invalid_params', 'Host tool result isError must be a boolean.');
        }
        assertHostToolRunControl(input.result);
        assertJsonByteLimit(input.wireResult ?? input.result, limits.maxResultBytes, 'Host tool result');
      }
      pendingHostTools.delete(input.invocationId);
      clearTimeout(pending.timer);
      pending.releaseAbort?.();
      if (input.result !== undefined) {
        updateHostToolInvocation(input.invocationId, 'completed');
        pending.resolve(input.result);
      } else {
        updateHostToolInvocation(input.invocationId, 'unknown');
        pending.reject(bridgeError('host_tool_unknown', input.error ?? 'Host tool result is unknown.'));
      }
      return true;
    },
    completeHostToolReview(input) {
      if (!pendingHostToolReviews.has(input.callId)) return false;
      if (input.facts !== undefined && (typeof input.facts !== 'string' || input.facts.trim() === '')) {
        throw bridgeError('invalid_params', 'Host tool review facts must be a non-blank string.');
      }
      if (input.facts !== undefined && input.facts.length > MAX_HOST_TOOL_REVIEW_FACTS_LENGTH) {
        throw bridgeError('invalid_params', `Host tool review facts exceed ${MAX_HOST_TOOL_REVIEW_FACTS_LENGTH} characters.`);
      }
      const pending = takeHostToolReview(input.callId);
      if (input.facts !== undefined) pending?.resolve(input.facts);
      else pending?.reject(bridgeError('host_tool_unavailable', input.error ?? 'Host tool review returned no facts.'));
      return true;
    },
    getHostToolInvocation(invocationId) {
      return hostToolInvocations.get(invocationId);
    },
    createHostToolRuntime(input) {
      requireOpen();
      const registered = hostTools.get(input.leaseId);
      if (!registered) throw bridgeError('host_tool_unavailable', 'Host tool lease is missing.');
      const tools = input.allowedTools === undefined ? registered.tools
        : registered.tools.filter(tool => input.allowedTools!.includes(tool.name));
      // A scoped catalog is a view of the lease, not a replacement lease identity.
      const lease = { ...registered, tools, byName: new Map(tools.map(tool => [tool.name, tool])) };
      hostToolRuns.set(input.runId, input.leaseId);
      const searchCapabilities: ExtensionRuntimeContract['searchCapabilities'] = async () => [];
      return {
        hasCapabilityProvider() { return false; },
        searchCapabilities,
        async searchCapabilitySnapshot() {
          return {
            items: [],
            complete: false,
            freshness: 'unknown',
          };
        },
        async describeCapability(providerId, capabilityId) {
          if (providerId !== 'mcp' || hostTools.get(lease.id) !== registered) return undefined;
          const descriptor = descriptorFromCapabilityId(lease, capabilityId);
          return descriptor ? { ...descriptor, id: capabilityId, kind: 'tool', server: 'host' } : undefined;
        },
        async executeCapability(providerId, capabilityId, toolInput, callOptions) {
          if (providerId !== 'mcp') throw bridgeError('host_tool_unavailable', 'Unsupported host capability provider.');
          const descriptor = descriptorFromCapabilityId(lease, capabilityId);
          if (!descriptor) throw bridgeError('host_tool_unavailable', 'Host tool is not bound to this run.');
          const result = await invokeHostTool({
            lease: registered,
            descriptor,
            sessionId: input.sessionId,
            runId: input.runId,
            toolInput,
            ...(callOptions?.toolCallId !== undefined ? { toolCallId: callOptions.toolCallId } : {}),
            ...(callOptions?.actorPath !== undefined ? { actorPath: callOptions.actorPath } : {}),
            ...(callOptions?.actorTurnId !== undefined ? { actorTurnId: callOptions.actorTurnId } : {}),
            ...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {}),
          });
          // The answer's endRun/handoff ride through to the Run (validated in completeHostTool).
          return result as unknown as CapabilityResult & RunScopedToolControl;
        },
        async readCapability() {
          throw bridgeError('host_tool_unavailable', 'Host tools do not expose resource reads.');
        },
        async getCapabilityPrompt() { return undefined; },
        async getCapabilityPromptContext() {
          return undefined;
        },
        listRunTools(providerId: string) {
          if (providerId !== 'mcp' || hostTools.get(lease.id) !== registered) return [];
          return lease.tools.map((tool) => hostToolToRunScopedDefinition(lease.id, tool));
        },
        async describeRunTool(providerId, capabilityId, toolInput, context) {
          if (providerId !== 'mcp') return undefined;
          const descriptor = descriptorFromCapabilityId(lease, capabilityId);
          if (descriptor?.reviewFacts !== true) return undefined;
          return requestHostToolReview({
            lease: registered, descriptor, sessionId: input.sessionId, runId: input.runId, toolInput, signal: context.signal,
          });
        },
      };
    },
    getRunRequirements(runId) {
      const credential = credentialRuns.get(runId);
      const hostLeaseId = hostToolRuns.get(runId);
      if (credential === undefined && hostLeaseId === undefined) return undefined;
      return {
        ...(credential !== undefined
          ? {
              credential: {
                ...credential,
                state: 'ready' as const,
              },
            }
          : {}),
        ...(hostLeaseId !== undefined
          ? {
              hostTools: {
                leaseId: hostLeaseId,
                state: !hostTools.has(hostLeaseId)
                  ? 'expired' as const
                  : activeHostLeases.has(hostLeaseId)
                    ? 'ready' as const
                    : 'waiting_host' as const,
              },
            }
          : {}),
      };
    },
    retireLeases() {
      for (const [id, lease] of [...credentials]) retireCredentialLease(id, lease, 'Client exited.');
      for (const id of [...hostTools.keys()]) this.revokeHostTools(id);
    },
    close() {
      if (closed) return;
      closed = true;
      activeTransport = undefined;
      activeHostLeases.clear();
      for (const lease of credentials.values()) {
        lease.controller.abort(new Error('Credential bridge closed.'));
      }
      for (const timer of credentialExpiryTimers.values()) clearTimeout(timer);
      credentialExpiryTimers.clear();
      credentials.clear();
      hostTools.clear();
      credentialRuns.clear();
      hostToolRuns.clear();
      rejectPendingCredentialRequests('Credential client disconnected.');
      for (const pending of pendingHostTools.values()) {
        clearTimeout(pending.timer);
        pending.releaseAbort?.();
        updateHostToolInvocation(
          pending.invocationId,
          pending.dispatched ? 'unknown' : 'not_dispatched',
        );
        pending.reject(bridgeError(
          pending.dispatched ? 'host_tool_unknown' : 'host_tool_unavailable',
          pending.dispatched
            ? 'Host tool client disconnected; the side-effect outcome is unknown.'
            : 'Host tool client disconnected before dispatch.',
        ));
      }
      pendingHostTools.clear();
      dropHostToolReviews();
      hostToolInvocations.clear();
    },
  };
}

export function createRuntimeDaemonReverseBridgeHub(
  options: RuntimeDaemonReverseBridgeHubOptions = {},
): RuntimeDaemonReverseBridgeHub {
  const bridges = new Map<string, RuntimeDaemonReverseBridge>();
  const owners = new Map<string, string>();
  /** Holder → bridge key, for the instances that can come back. */
  const holders = new Map<string, string>();
  const attachments = new Map<string, {
    readonly attachment: RuntimeDaemonReverseBridgeHubAttachment;
    readonly onReplaced?: () => void;
  }>();
  const persistedInvocations = loadHostToolInvocationStore(options.invocationStateFile);
  let closed = false;
  return {
    retireClient(principalId) {
      for (const [key, owner] of owners) if (owner === principalId) bridges.get(key)?.retireLeases();
    },
    attach(input) {
      if (closed) throw bridgeError('host_tool_unavailable', 'Host bridge hub is closed.');
      if (
        input.instanceSecret !== undefined
        && (input.instanceSecret.length < 32 || input.instanceSecret.length > 512)
      ) {
        throw bridgeError(
          'invalid_params',
          'Runtime client instanceSecret must contain between 32 and 512 characters.',
        );
      }
      const key = input.instanceSecret === undefined
        ? `ephemeral:${input.connectionId}`
        : `stable:${input.principalId}:${createHash('sha256').update(input.instanceSecret).digest('hex')}`;
      const stable = key.startsWith('stable:');
      const recovered = stable
        ? recoverHostToolInvocationStates(persistedInvocations.get(key) ?? [])
        : [];
      const bridge = bridges.get(key) ?? createRuntimeDaemonReverseBridge(undefined, {
        initialInvocations: recovered,
        ...(options.onLeasesAvailable === undefined ? {} : { onLeasesAvailable: options.onLeasesAvailable }),
        ...(key.startsWith('stable:')
          ? {
              onInvocationsChanged(invocations) {
                persistedInvocations.set(key, invocations);
                saveHostToolInvocationStore(options.invocationStateFile, persistedInvocations);
              },
            }
          : {}),
      });
      if (!bridges.has(key) && recovered.length > 0) {
        persistedInvocations.set(key, recovered);
        saveHostToolInvocationStore(options.invocationStateFile, persistedInvocations);
      }
      bridges.set(key, bridge);
      owners.set(key, input.principalId);
      const holder = stable ? createHash('sha256').update(key).digest('hex') : undefined;
      if (holder !== undefined) holders.set(holder, key);
      const previous = attachments.get(key);
      const transport = bridge.attachTransport(input.notify);
      const attachment: RuntimeDaemonReverseBridgeHubAttachment = {
        bridge,
        ...(holder !== undefined ? { holder } : {}),
        close() {
          transport.close();
          if (attachments.get(key)?.attachment === attachment) attachments.delete(key);
          if (!stable && bridges.get(key) === bridge) {
            bridges.delete(key);
            bridge.close();
          }
        },
      };
      attachments.set(key, { attachment, onReplaced: input.onReplaced });
      previous?.attachment.close();
      previous?.onReplaced?.();
      return attachment;
    },
    getRunRequirements(runId) {
      for (const bridge of bridges.values()) {
        const requirements = bridge.getRunRequirements(runId);
        if (requirements !== undefined) return requirements;
      }
      return undefined;
    },
    heldBy(holder) {
      const key = holders.get(holder);
      return key === undefined ? undefined : bridges.get(key);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const bridge of bridges.values()) bridge.close();
      bridges.clear();
      owners.clear();
      holders.clear();
      attachments.clear();
    },
  };
}

function recoverHostToolInvocationStates(
  invocations: readonly RuntimeHostToolInvocationStatus[],
): readonly RuntimeHostToolInvocationStatus[] {
  const recoveredAt = new Date().toISOString();
  return invocations.map((invocation) => {
    if (invocation.state === 'prepared') {
      return { ...invocation, state: 'not_dispatched', updatedAt: recoveredAt };
    }
    if (invocation.state === 'dispatched') {
      return { ...invocation, state: 'unknown', updatedAt: recoveredAt };
    }
    return invocation;
  });
}

function loadHostToolInvocationStore(
  file: string | undefined,
): Map<string, readonly RuntimeHostToolInvocationStatus[]> {
  if (file === undefined || !fs.existsSync(file)) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch (error: unknown) {
    throw new Error(`Host Tool invocation recovery store is untrusted: ${normalizeError(error).message}`);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.clients)) {
    throw new Error('Host Tool invocation recovery store is untrusted: invalid root shape.');
  }
  const result = new Map<string, readonly RuntimeHostToolInvocationStatus[]>();
  for (const item of parsed.clients) {
    if (!isRecord(item) || typeof item.key !== 'string' || !Array.isArray(item.invocations)) {
      throw new Error('Host Tool invocation recovery store is untrusted: invalid client entry.');
    }
    const invocations = item.invocations.map(parseHostToolInvocationStatus);
    result.set(item.key, invocations);
  }
  return result;
}

function saveHostToolInvocationStore(
  file: string | undefined,
  clients: ReadonlyMap<string, readonly RuntimeHostToolInvocationStatus[]>,
): void {
  if (file === undefined) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify({
      version: 1,
      clients: [...clients].map(([key, invocations]) => ({ key, invocations })),
    }, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

function parseHostToolInvocationStatus(value: unknown): RuntimeHostToolInvocationStatus {
  if (
    !isRecord(value)
    || typeof value.invocationId !== 'string'
    || typeof value.leaseId !== 'string'
    || typeof value.toolName !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.runId !== 'string'
    || !isHostToolInvocationState(value.state)
    || typeof value.updatedAt !== 'string'
  ) {
    throw new Error('Host Tool invocation recovery store is untrusted: invalid invocation entry.');
  }
  return {
    invocationId: value.invocationId,
    leaseId: value.leaseId,
    toolName: value.toolName,
    sessionId: value.sessionId,
    runId: value.runId,
    state: value.state,
    updatedAt: value.updatedAt,
  };
}

function isHostToolInvocationState(
  value: unknown,
): value is RuntimeHostToolInvocationStatus['state'] {
  return value === 'prepared'
    || value === 'dispatched'
    || value === 'completed'
    || value === 'unknown'
    || value === 'not_dispatched';
}

function publicCredentialLease(lease: CredentialLeaseRecord): RuntimeCredentialLease {
  return {
    id: lease.id,
    providers: lease.providers,
    ...(lease.brokerVersion === 2 ? { brokerVersion: 2 as const } : {}),
    ...(lease.expiresAt !== undefined ? { expiresAt: lease.expiresAt } : {}),
  };
}

function validateHostToolDescriptor(tool: RuntimeHostToolDescriptor): void {
  if (!tool.name || !tool.description || !tool.inputSchema) {
    throw bridgeError('invalid_params', 'Host tool descriptors require name, description, and inputSchema.');
  }
  // Minimal JSON-Schema shape gate (fail-closed): the descriptor's schema is
  // materialized straight into the model tool table, so it must at least be a
  // plain object; an optional `type` must be 'object' and an optional
  // `properties` must itself be an object.
  const schema = tool.inputSchema as Record<string, unknown> | null;
  if (
    typeof schema !== 'object'
    || schema === null
    || Array.isArray(schema)
    || (schema.type !== undefined && schema.type !== 'object')
    || (schema.properties !== undefined && typeof schema.properties !== 'object')
  ) {
    throw bridgeError('invalid_params', `Host tool inputSchema must be a JSON object schema: ${tool.name}.`);
  }
  if (!['none', 'idempotent', 'non_idempotent'].includes(tool.sideEffect)) {
    throw bridgeError('invalid_params', `Invalid host tool sideEffect for ${tool.name}.`);
  }
  if (tool.scriptCallable !== undefined && typeof tool.scriptCallable !== 'boolean') {
    throw bridgeError('invalid_params', `Host tool scriptCallable must be a boolean: ${tool.name}.`);
  }
  if (tool.reviewFacts !== undefined && typeof tool.reviewFacts !== 'boolean') {
    throw bridgeError('invalid_params', `Host tool reviewFacts must be a boolean: ${tool.name}.`);
  }
  if (tool.deferLoading !== undefined && typeof tool.deferLoading !== 'boolean') {
    throw bridgeError('invalid_params', `Host tool deferLoading must be a boolean: ${tool.name}.`);
  }
  if (
    tool.serialScope !== undefined
    && (typeof tool.serialScope !== 'string' || !HOST_TOOL_SERIAL_SCOPE_PATTERN.test(tool.serialScope))
  ) {
    throw bridgeError('invalid_params', `Host tool serialScope is invalid: ${tool.name}.`);
  }
  if (
    tool.timeoutMs !== undefined
    && (
      typeof tool.timeoutMs !== 'number'
      || !Number.isSafeInteger(tool.timeoutMs)
      || tool.timeoutMs < MIN_HOST_TOOL_TIMEOUT_MS
      || tool.timeoutMs > MAX_HOST_TOOL_TIMEOUT_MS
    )
  ) {
    throw bridgeError(
      'invalid_params',
      `Host tool timeoutMs must be an integer between ${MIN_HOST_TOOL_TIMEOUT_MS} and ${MAX_HOST_TOOL_TIMEOUT_MS}: ${tool.name}.`,
    );
  }
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(tool.name)) {
    throw bridgeError('invalid_params', 'Host tool name is invalid.');
  }
  if (tool.description.length > MAX_HOST_TOOL_TEXT_LENGTH) {
    throw bridgeError('invalid_params', `Host tool description is too long: ${tool.name}.`);
  }
}

function assertJsonByteLimit(value: unknown, maxBytes: number, label: string): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw bridgeError('invalid_params', `${label} must be JSON-serializable.`);
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw bridgeError('invalid_params', `${label} exceeds the ${maxBytes}-byte limit.`);
  }
}

function positiveIntegerEnvironment(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function hostToolCapabilityId(leaseId: string, toolName: string): string {
  return `host:${leaseId}:${toolName}`;
}

/**
 * Host descriptors declare `none | idempotent | non_idempotent`; map onto the
 * registry side-effect vocabulary conservatively: only `none` is read-only
 * (and therefore plan-mode eligible). A lent write acts in the client's world,
 * outside the workspace, so both write classes land on `mutates-network`: the
 * Auto reviewer judges them instead of allowing them as contained edits.
 */
function hostToolSideEffect(
  sideEffect: RuntimeHostToolDescriptor['sideEffect'],
): RunScopedToolDefinition['sideEffect'] {
  return sideEffect === 'none' ? 'readonly' : 'mutates-network';
}

/** A malformed `endRun` or `handoff` must fail the answer, not silently drop the Run control it asked for. */
function assertHostToolRunControl(result: RuntimeHostToolResult): void {
  const optionalString = (value: unknown): boolean => value === undefined || typeof value === 'string';
  const isRecord = (value: unknown): value is Record<string, unknown> => (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  );
  const { endRun, handoff, haltSerialScope } = result as {
    readonly endRun?: unknown;
    readonly handoff?: unknown;
    readonly haltSerialScope?: unknown;
  };
  if (haltSerialScope !== undefined && typeof haltSerialScope !== 'boolean') {
    throw bridgeError('invalid_params', 'Host tool result haltSerialScope must be a boolean.');
  }
  if (endRun !== undefined && !(isRecord(endRun) && optionalString(endRun.reason))) {
    throw bridgeError('invalid_params', 'Host tool result endRun must be an object with an optional string reason.');
  }
  if (handoff !== undefined && !(
    isRecord(handoff)
    && typeof handoff.reason === 'string' && handoff.reason.trim() !== ''
    && optionalString(handoff.instructions) && optionalString(handoff.category) && optionalString(handoff.target)
  )) {
    throw bridgeError('invalid_params', 'Host tool result handoff must name a reason.');
  }
}

function hostToolToRunScopedDefinition(
  leaseId: string,
  tool: RuntimeHostToolDescriptor,
): RunScopedToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    capabilityId: hostToolCapabilityId(leaseId, tool.name),
    origin: 'host',
    sideEffect: hostToolSideEffect(tool.sideEffect),
    planModeAllowed: tool.sideEffect === 'none',
    ...(tool.scriptCallable !== undefined ? { scriptCallable: tool.scriptCallable } : {}),
    ...(tool.reviewFacts === true ? { reviewFacts: true } : {}),
    ...(tool.deferLoading === true ? { deferLoading: true } : {}),
    ...(tool.outputSchema !== undefined ? { hasOutputSchema: true, outputSchema: tool.outputSchema } : {}),
    ...(tool.serialScope !== undefined ? { serialScope: tool.serialScope } : {}),
  };
}

function descriptorFromCapabilityId(
  lease: HostToolLeaseRecord,
  capabilityId: string,
): RuntimeHostToolDescriptor | undefined {
  const prefix = `host:${lease.id}:`;
  return capabilityId.startsWith(prefix)
    ? lease.byName.get(capabilityId.slice(prefix.length))
    : undefined;
}

function bridgeError(
  code: RuntimeDaemonErrorCode,
  message: string,
): Error & { readonly code: RuntimeDaemonErrorCode } {
  return Object.assign(new Error(message), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
