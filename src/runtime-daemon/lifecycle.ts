import { randomUUID } from 'node:crypto';

import { KODAX_VERSION } from '@kodax-ai/repl/headless';

import { connectHostRpc, type HostRpcClient, type HostRpcDial } from '../host-protocol/client.js';
import { HostProtocolError } from '../host-protocol/codec.js';
import type { RuntimeDaemonClientTransport } from './client.js';
import {
  claimRuntimeDaemonOwnership,
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonState,
  readRuntimeDaemonToken,
  runtimeOwnerProcessState,
  type RuntimeDaemonHealthObservation,
  type RuntimeDaemonLockOwner,
  type RuntimeDaemonOwnershipDecision,
  type RuntimeDaemonPaths,
  type RuntimeDaemonProbedHost,
  type RuntimeDaemonState,
} from './state.js';
import {
  createRuntimeDaemonSocketClientTransport,
  dialRuntimeDaemonHostRpc,
  isRuntimeDaemonTransportError,
  type RuntimeDaemonEndpoint,
} from './transport.js';

export interface RuntimeDaemonHealthCheckOptions {
  /** Fresh startup candidates hold admission while their OS identity is checked. */
  readonly connectionPurpose?: 'probe' | 'client' | 'startup';
  readonly connectTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  /** Opens the v2 link. */
  readonly dial?: (endpoint: RuntimeDaemonEndpoint) => HostRpcDial;
  /** Opens the v1 transport a Host from before v2 is asked over. Removed with v1. */
  readonly createTransport?: (
    endpoint: RuntimeDaemonEndpoint,
  ) => Promise<RuntimeDaemonClientTransport>;
}

/** What one authenticated handshake learned of the Host. */
interface ProbeAnswer {
  readonly host: RuntimeDaemonProbedHost;
  readonly initialization?: unknown;
}

/** Runs `whileOpen` after the handshake, before the connection closes. */
type Probe = (
  endpoint: RuntimeDaemonEndpoint,
  token: string | undefined,
  state: RuntimeDaemonState,
  whileOpen: () => void,
) => Promise<ProbeAnswer>;

/** Observes the Host of a slot over v2. A Host from before v2 is asked over v1. */
export function observeRuntimeDaemonHealth(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonHealthCheckOptions = {},
): Promise<RuntimeDaemonHealthObservation> {
  return observeWith(paths, options, async (endpoint, token, state, whileOpen) => {
    let rpc: HostRpcClient;
    try {
      rpc = await connectV2(endpoint, token, options);
    } catch (error: unknown) {
      if (!mayAnswerV1(error)) throw error;
      return probeV1(endpoint, token, state, options, whileOpen);
    }
    // A Host that completed the v2 handshake speaks v2, whatever fails after it.
    return describeV2(rpc, options, whileOpen);
  });
}

/** Observes over v1 only, for the v1 launcher that gates on v1 capabilities. Removed with v1. */
export function observeRuntimeDaemonHealthV1(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonHealthCheckOptions = {},
): Promise<RuntimeDaemonHealthObservation> {
  return observeWith(paths, options, (endpoint, token, state, whileOpen) => probeV1(endpoint, token, state, options, whileOpen));
}

async function observeWith(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonHealthCheckOptions,
  probe: Probe,
): Promise<RuntimeDaemonHealthObservation> {
  const state = readRuntimeDaemonState(paths);
  if (!state) {
    return {
      pidAlive: false,
      endpointReachable: false,
      identityMatches: false,
    };
  }

  const lockOwner = readRuntimeDaemonLockOwner(paths.lockFile);
  const stateOwner = runtimeDaemonLockMatchesState(lockOwner, state) ? lockOwner : undefined;
  const readPidAlive = (): boolean => options.isPidAlive
    ? options.isPidAlive(state.pid)
    : isRuntimeDaemonOwnerPidAlive(state.pid, stateOwner?.processStartIdentity, stateOwner?.pidNamespace);
  const endpoint = runtimeDaemonEndpointFromState(state);
  const token = readRuntimeDaemonToken(paths);
  try {
    // The OS identity is read while the probe connection is still open: a
    // startup probe holds admission, so a fresh Host cannot exit meanwhile.
    let pidAlive = false;
    const answer = await probe(endpoint, token, state, () => { pidAlive = readPidAlive(); });
    let observedState = state;
    if (state.status === 'starting') {
      // The descriptor may become ready during authentication/OS inspection.
      // Refresh only readiness for the exact already-verified owner; a new
      // owner still needs its own authenticated probe and fresh OS inspection.
      const ready = readRuntimeDaemonState(paths);
      const readyOwner = readRuntimeDaemonLockOwner(paths.lockFile);
      if (ready?.status === 'ready' && ready.runtimeId === state.runtimeId
        && ready.pid === state.pid && ready.profile === state.profile && ready.endpoint === state.endpoint
        && runtimeDaemonLockMatchesState(readyOwner, ready)
        && readyOwner?.createdAt === lockOwner?.createdAt
        && readyOwner?.processStartIdentity === lockOwner?.processStartIdentity) observedState = ready;
    }
    return {
      state: observedState,
      host: answer.host,
      ...(answer.initialization !== undefined ? { initialization: answer.initialization } : {}),
      pidAlive,
      endpointReachable: true,
      identityMatches: answer.host.id === state.runtimeId && answer.host.profile === state.profile
        && runtimeDaemonLockMatchesState(lockOwner, state),
      ...(lockOwner !== undefined ? { observedLockOwner: lockOwner } : {}),
    };
  } catch (error: unknown) {
    return {
      state,
      pidAlive: readPidAlive(),
      endpointReachable: isUnauthorized(error),
      identityMatches: false,
      ...(lockOwner !== undefined ? { observedLockOwner: lockOwner } : {}),
    };
  }
}

function connectV2(
  endpoint: RuntimeDaemonEndpoint,
  token: string | undefined,
  options: RuntimeDaemonHealthCheckOptions,
): Promise<HostRpcClient> {
  const dial = options.dial?.(endpoint) ?? dialRuntimeDaemonHostRpc(endpoint, { connectTimeoutMs: options.connectTimeoutMs ?? 1_000 });
  const purpose = options.connectionPurpose ?? 'probe';
  return connectHostRpc(dial, {
    client: { name: 'kodax-host-probe', version: KODAX_VERSION, instanceId: `probe_${randomUUID().replace(/-/g, '')}` },
    ...(token !== undefined ? { auth: { scheme: 'ipc' as const, token } } : {}),
    ...(purpose !== 'client' ? { purpose } : {}),
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? 1_000,
  });
}

type DescribedHost = Pick<RuntimeDaemonProbedHost, 'id' | 'profile' | 'version' | 'build'>;

/**
 * Who the Host is. A current Host says so in its handshake. An older v2 Host is
 * asked with `host.get`, which also counts its work and can be slow on a large home.
 */
async function describedHost(rpc: HostRpcClient, timeoutMs: number): Promise<DescribedHost> {
  const { id, version, profile, build } = rpc.handshake.host;
  if (profile !== undefined) return { id, version, profile, ...(build !== undefined ? { build } : {}) };
  const answer = await withTimeout(rpc.request('host.get'), timeoutMs, 'Timed out waiting for the Host to describe itself.');
  return (answer as { readonly host: DescribedHost }).host;
}

/** The probe stays open while the caller reads the OS identity, then closes. */
async function describeV2(
  rpc: HostRpcClient,
  options: RuntimeDaemonHealthCheckOptions,
  whileOpen: () => void,
): Promise<ProbeAnswer> {
  try {
    const host = await describedHost(rpc, options.handshakeTimeoutMs ?? 1_000);
    whileOpen();
    const { revision, retention } = rpc.handshake;
    return {
      host: {
        protocol: 'v2', revision, id: host.id, profile: host.profile, version: host.version,
        ...(host.build !== undefined ? { build: host.build } : {}),
        ...(retention !== undefined ? { retention } : {}),
      },
    };
  } finally {
    rpc.close();
  }
}

/**
 * Whether a failed v2 probe may still reach a v1 Host. A wrong credential or
 * a Host that stays silent would fail the same way over v1, so those end it.
 */
function mayAnswerV1(error: unknown): boolean {
  if (!(error instanceof HostProtocolError)) return true;
  if (error.kodaxCode === 'unauthorized' || error.kodaxCode === 'timeout') return false;
  const cause = (error as { readonly cause?: unknown }).cause;
  return !(isRecord(cause) && cause.code === 'ETIMEDOUT');
}

function isUnauthorized(error: unknown): boolean {
  return (error instanceof HostProtocolError && error.kodaxCode === 'unauthorized')
    || (isRuntimeDaemonTransportError(error) && error.code === 'unauthorized');
}

async function probeV1(
  endpoint: RuntimeDaemonEndpoint,
  token: string | undefined,
  state: RuntimeDaemonState,
  options: RuntimeDaemonHealthCheckOptions,
  whileOpen: () => void,
): Promise<ProbeAnswer> {
  let transport: RuntimeDaemonClientTransport | undefined;
  try {
    transport = await (
      options.createTransport
        ? options.createTransport(endpoint)
        : createRuntimeDaemonSocketClientTransport(endpoint, {
            connectTimeoutMs: options.connectTimeoutMs ?? 1_000,
          })
    );
    const request = transport.request('initialize', {
      profile: state.profile,
      connectionPurpose: options.connectionPurpose ?? 'probe',
      ...(token !== undefined ? { token } : {}),
    });
    request.catch(() => undefined);
    const initialized = await withTimeout(
      request,
      options.handshakeTimeoutMs ?? 1_000,
      'Timed out waiting for runtime daemon handshake.',
    );
    whileOpen();
    return { host: v1ProbedHost(initialized), initialization: initialized };
  } finally {
    await transport?.close?.();
  }
}

function v1ProbedHost(initialized: unknown): RuntimeDaemonProbedHost {
  const record = asRecord(initialized);
  const identity = asRecord(record?.identity) ?? record;
  const build = asRecord(identity?.build);
  const retention = record?.daemonRetention;
  return {
    protocol: 'v1',
    id: typeof identity?.runtimeId === 'string' ? identity.runtimeId : '',
    profile: typeof identity?.profile === 'string' ? identity.profile : '',
    version: typeof identity?.version === 'string' ? identity.version : '',
    ...(typeof build?.origin === 'string' && typeof build.fingerprint === 'string'
      ? { build: { origin: build.origin, fingerprint: build.fingerprint } } : {}),
    ...(retention === 'explicit' || retention === 'service' ? { retention } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export async function resolveRuntimeDaemonOwnership(
  paths: RuntimeDaemonPaths,
  owner: RuntimeDaemonLockOwner,
  options: RuntimeDaemonHealthCheckOptions = {},
): Promise<RuntimeDaemonOwnershipDecision> {
  const observation = await observeRuntimeDaemonHealth(paths, options);
  const lockOwner = observation.state ? undefined : readRuntimeDaemonLockOwner(paths.lockFile);
  const enriched = lockOwner
    ? {
        ...observation,
        observedLockOwner: lockOwner,
        lockOwnerPidAlive: options.isPidAlive
          ? options.isPidAlive(lockOwner.pid)
          : isRuntimeDaemonOwnerPidAlive(lockOwner.pid, lockOwner.processStartIdentity, lockOwner.pidNamespace),
      }
    : observation;
  return claimRuntimeDaemonOwnership(paths, owner, enriched);
}

export function runtimeDaemonEndpointFromState(
  state: Pick<RuntimeDaemonState, 'endpoint'>,
): RuntimeDaemonEndpoint {
  return {
    kind: process.platform === 'win32' || state.endpoint.startsWith('\\\\.\\pipe\\')
      ? 'pipe'
      : 'unix',
    path: state.endpoint,
  };
}

export function isRuntimeDaemonPidAlive(pid: number): boolean {
  return runtimeOwnerProcessState({ pid }) !== 'gone';
}

// Linux PID reuse is established by the recorded OS start identity. A Host
// can be SDK-owned (including an inline owner), so argv is not owner identity.
// Missing identity evidence remains conservative; the authenticated endpoint
// and owner fence still decide whether the caller can attach or replace it.
// Pass the PID namespace only from the lock record of this exact owner.
export function isRuntimeDaemonOwnerPidAlive(
  pid: number,
  processStartIdentity?: string,
  pidNamespace?: string,
): boolean {
  return runtimeOwnerProcessState({ pid, processStartIdentity, pidNamespace }) !== 'gone';
}

/** The live Host that holds this home for its own process only, if one does. */
export function readLivePrivateHostOwner(
  paths: RuntimeDaemonPaths,
): (RuntimeDaemonLockOwner & { readonly privateTo: string }) | undefined {
  const owner = readRuntimeDaemonLockOwner(paths.lockFile);
  if (owner?.privateTo === undefined) return undefined;
  const alive = isRuntimeDaemonOwnerPidAlive(owner.pid, owner.processStartIdentity, owner.pidNamespace);
  return alive ? { ...owner, privateTo: owner.privateTo } : undefined;
}

/** Why no one else can use a home a private Host holds, and what the person can do. */
export function privateHostHoldsHomeMessage(
  configHome: string,
  owner: Pick<RuntimeDaemonLockOwner, 'pid'> & { readonly privateTo: string },
): string {
  return `The KodaX home ${configHome} is held by a Host that serves only ${owner.privateTo} (PID ${owner.pid}). `
    + 'Close that program, or use another home.';
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function runtimeDaemonLockMatchesState(
  lockOwner: RuntimeDaemonLockOwner | undefined,
  state: RuntimeDaemonState,
): boolean {
  return lockOwner?.runtimeId === state.runtimeId && lockOwner.pid === state.pid;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
