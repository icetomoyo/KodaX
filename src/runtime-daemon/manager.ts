import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { setKodaXDiagnosticSink } from '@kodax-ai/agent';
import { readWindowsSandboxBootIdentity } from '../sandbox-runtime.js';

import type {
  KodaXRuntime,
  RuntimeIntegrationDomainStatus,
} from '../sdk-runtime.js';
import type { RuntimeDaemonClientTransport } from './client.js';
import {
  privateHostHoldsHomeMessage,
  readLivePrivateHostOwner,
  resolveRuntimeDaemonOwnership,
  runtimeDaemonEndpointFromState,
  type RuntimeDaemonHealthCheckOptions,
} from './lifecycle.js';
import type { HostA2AMount } from '../host-server/serve.js';
import type { HostProviderKeys } from './host-provider-keys.js';
import { appendRuntimeDiagnostic, loadHostRpcProtocol } from './host-core.js';
import { startRuntimeDaemonHost, type RuntimeDaemonHost } from './host.js';
import {
  prepareRuntimeDaemonOwner,
  readRuntimeOwnerPidNamespace,
  readRuntimeOwnerProcessStartIdentities,
  readRuntimeDaemonWindowsJobIdentity,
  releaseRuntimeDaemonLock,
  resolveRuntimeDaemonEndpointScope,
  resolveRuntimeDaemonPathsFromConfigHome,
  RUNTIME_HOST_SLOT,
  type RuntimeDaemonLockHandle,
  type RuntimeDaemonPaths,
} from './state.js';
import {
  createRuntimeDaemonSocketClientTransport,
  defaultRuntimeDaemonEndpoint,
  type RuntimeDaemonEndpoint,
} from './transport.js';

export interface RuntimeDaemonLeaseOptions {
  readonly homeDir?: string;
  readonly configHome?: string;
  readonly profile?: string;
  readonly sessionsDir?: string;
  readonly endpoint?: RuntimeDaemonEndpoint;
  readonly connectTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly healthCheck?: RuntimeDaemonHealthCheckOptions;
  readonly orphanExitMs?: number;
  readonly keepAlive?: () => boolean;
  /** True only when this host owns the live A2A config reconciler. */
  readonly ownsA2AConfigReconciler?: boolean;
  readonly integrationStatuses?: () => readonly RuntimeIntegrationDomainStatus[];
  /** Where a Host started here reads `integrations/host.json` to serve v2 over the network. */
  readonly networkConfigHome?: string;
  /** A2A, while the Host serves it at `/a2a` on its network port. */
  readonly a2a?: () => HostA2AMount | undefined;
  /** The provider keys a Host started here keeps, asked for once its runtime exists. Without them the Host keeps none. */
  readonly providerKeys?: () => HostProviderKeys | undefined;
  /** @internal Commit shared ownership before the first hosted A2A or daemon RPC publication. */
  readonly commitStartup?: () => void;
  createRuntime(runtimeId: string, host: RuntimeDaemonHostRuntimeOptions): Promise<KodaXRuntime>;
}

/** What the Host's own config fixes for the runtime it serves. */
export interface RuntimeDaemonHostRuntimeOptions {
  /** The tools `integrations/host.json` limits every Run to, read again for each Run. */
  readonly hostToolCeiling?: () => readonly string[] | undefined;
}

export interface RuntimeDaemonLease {
  readonly transport: RuntimeDaemonClientTransport;
  readonly endpoint: RuntimeDaemonEndpoint;
  readonly paths: RuntimeDaemonPaths;
  readonly ownsHost: boolean;
  readonly hostClosed?: Promise<void>;
  close(): Promise<void>;
  shutdown(): Promise<void>;
}

export async function acquireRuntimeDaemonLease(
  options: RuntimeDaemonLeaseOptions,
): Promise<RuntimeDaemonLease> {
  if (
    options.orphanExitMs !== undefined
    && (!Number.isSafeInteger(options.orphanExitMs) || options.orphanExitMs <= 0)
  ) {
    throw new Error('orphanExitMs must be a positive safe integer.');
  }
  const profile = options.profile ?? 'default';
  const homeDir = resolveRuntimeDaemonHomeDir(options.homeDir);
  const configHome = path.resolve(options.configHome ?? path.join(homeDir, '.kodax'));
  const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, profile);
  prepareRuntimeDaemonOwner(paths, options.sessionsDir ?? path.join(configHome, 'sessions'));
  const endpoint = options.endpoint ?? defaultRuntimeDaemonEndpoint(
    profile,
    resolveRuntimeDaemonEndpointScope(homeDir, configHome),
  );
  const supervisorPid = Number.parseInt(
    process.env.KODAX_DAEMON_JOB_SUPERVISOR_PID ?? '',
    10,
  );
  const { jobContained, processStartIdentity, supervisorProcessStartIdentity } =
    readOwnerIdentityWithDiagnostics(paths, supervisorPid);
  if (process.platform === 'win32' && process.env.KODAX_DAEMON_JOB_CONTAINED === '1' && !jobContained) {
    throw new Error('Could not verify the Windows Job containment; refusing to publish an unverified Host.');
  }
  if (jobContained && supervisorProcessStartIdentity === undefined) {
    throw new Error(
      'Could not read the Windows Job supervisor process identity; refusing PID-only ownership.',
    );
  }
  const configuredJobName = process.env.KODAX_DAEMON_JOB_NAME;
  const windowsJobName = jobContained && configuredJobName !== undefined
    && /^Global\\KodaXDaemonJob-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(configuredJobName)
    ? configuredJobName : undefined;
  const windowsBootIdentity = jobContained ? readWindowsSandboxBootIdentity() : undefined;
  const pidNamespace = readRuntimeOwnerPidNamespace();
  const owner = {
    runtimeId: `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    kind: 'daemon' as const,
    ...(processStartIdentity === undefined ? {} : { processStartIdentity }),
    ...(pidNamespace === undefined ? {} : { pidNamespace }),
    ...(windowsJobName === undefined ? {} : { windowsJobName }),
    ...(windowsBootIdentity === undefined ? {} : { windowsBootIdentity }),
    ...(jobContained ? {
      processContainment: 'windows-job' as const,
      supervisorPid,
      supervisorProcessStartIdentity: supervisorProcessStartIdentity!,
    } : {}),
  };

  const decision = await resolveRuntimeDaemonOwnership(paths, owner, options.healthCheck);
  if (decision.kind === 'attach') {
    const attachedEndpoint = runtimeDaemonEndpointFromState(decision.state);
    return createAttachedLease(paths, attachedEndpoint, options.connectTimeoutMs);
  }

  if (decision.kind === 'wait') {
    // A private Host never publishes an endpoint, so waiting for it only ends in a timeout.
    const privateOwner = readLivePrivateHostOwner(paths);
    if (privateOwner !== undefined) throw new Error(privateHostHoldsHomeMessage(configHome, privateOwner));
    return waitForDaemonLease(paths, endpoint, owner, {
      ...options,
      profile,
    });
  }

  if (decision.kind === 'unhealthy') {
    throw new Error(`Runtime daemon is ${decision.health}; refusing to take ownership.`);
  }

  return createClaimedDaemonLease(paths, endpoint, owner, decision.lock, options);
}

/**
 * Takes a home for a Host that serves only the process that made it. Unlike a
 * shared Host it never attaches or waits: whoever holds the home is named and
 * this Host does not start. `holder` is the program a person would close to
 * free the home; it defaults to this process's own.
 */
export async function claimRuntimePrivateHostHome(configHome: string, holder = currentProgramName()): Promise<{
  readonly paths: RuntimeDaemonPaths;
  readonly lock: RuntimeDaemonLockHandle;
}> {
  const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, RUNTIME_HOST_SLOT);
  prepareRuntimeDaemonOwner(paths, path.join(configHome, 'sessions'));
  const processStartIdentity = readRuntimeOwnerProcessStartIdentities([process.pid]).get(process.pid);
  const pidNamespace = readRuntimeOwnerPidNamespace();
  const owner = {
    runtimeId: `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    kind: 'daemon' as const,
    privateTo: holder,
    ...(processStartIdentity === undefined ? {} : { processStartIdentity }),
    ...(pidNamespace === undefined ? {} : { pidNamespace }),
  };
  const decision = await resolveRuntimeDaemonOwnership(paths, owner);
  if (decision.kind === 'claim') return { paths, lock: decision.lock };
  const privateOwner = readLivePrivateHostOwner(paths);
  if (privateOwner !== undefined) throw new Error(privateHostHoldsHomeMessage(configHome, privateOwner));
  const holderPid = decision.state?.pid ?? (decision.kind === 'attach' ? undefined : decision.lockOwner?.pid);
  throw new Error(
    `The KodaX home ${configHome} is in use by another Host${holderPid !== undefined ? ` (PID ${holderPid})` : ''}. `
    + 'A home has one Host at a time; give this Host a home of its own.',
  );
}

/** How a person recognizes this process: the app, or the script a JavaScript runtime runs. */
function currentProgramName(): string {
  const executable = path.basename(process.execPath);
  const script = process.argv[1];
  return /^(node|bun|deno)(\.exe)?$/i.test(executable) && script !== undefined
    ? `${executable} ${path.basename(script)}`
    : executable;
}

function resolveRuntimeDaemonHomeDir(homeDir: string | undefined): string {
  return path.resolve(homeDir ?? os.homedir());
}

function readOwnerIdentityWithDiagnostics(paths: RuntimeDaemonPaths, supervisorPid: number) {
  // These existing synchronous probes precede the host's diagnostic sink.
  const restore = setKodaXDiagnosticSink((diagnostic) => {
    if (diagnostic.source === 'runtime:windows') appendRuntimeDiagnostic(paths, diagnostic);
  });
  try {
    const jobIdentity = readRuntimeDaemonWindowsJobIdentity();
    const jobContained = jobIdentity !== undefined
      && Number.isSafeInteger(supervisorPid)
      && supervisorPid > 0;
    const processStartIdentity = jobContained ? jobIdentity.processStartIdentity
      : readRuntimeOwnerProcessStartIdentities([process.pid]).get(process.pid);
    const supervisorProcessStartIdentity = jobContained ? jobIdentity.supervisorProcessStartIdentity : undefined;
    return { jobContained, processStartIdentity, supervisorProcessStartIdentity };
  } finally {
    restore();
  }
}

async function waitForDaemonLease(
  paths: RuntimeDaemonPaths,
  endpoint: RuntimeDaemonEndpoint,
  owner: { readonly runtimeId: string; readonly pid: number; readonly createdAt: string },
  options: RuntimeDaemonLeaseOptions & { readonly profile: string },
): Promise<RuntimeDaemonLease> {
  const deadline = Date.now() + (options.startupTimeoutMs ?? 5_000);
  while (Date.now() <= deadline) {
    const decision = await resolveRuntimeDaemonOwnership(paths, owner, options.healthCheck);
    if (decision.kind === 'attach') {
      return createAttachedLease(
        paths,
        runtimeDaemonEndpointFromState(decision.state),
        options.connectTimeoutMs,
      );
    }
    if (decision.kind === 'claim') {
      return createClaimedDaemonLease(paths, endpoint, owner, decision.lock, options);
    }
    if (decision.kind === 'unhealthy') {
      throw new Error(`Runtime daemon is ${decision.health}; refusing to take ownership.`);
    }
    await delay(options.pollIntervalMs ?? 100);
  }
  throw new Error(`Timed out waiting for runtime daemon profile "${options.profile}" to become ready.`);
}

async function createClaimedDaemonLease(
  paths: RuntimeDaemonPaths,
  endpoint: RuntimeDaemonEndpoint,
  owner: { readonly runtimeId: string },
  lock: Parameters<typeof startRuntimeDaemonHost>[0]['lock'],
  options: RuntimeDaemonLeaseOptions,
): Promise<RuntimeDaemonLease> {
  let runtime: KodaXRuntime | undefined;
  let hostStartAttempted = false;
  try {
    // A host.json that cannot be read stops the Host here, before anything starts.
    const hostToolCeiling = options.networkConfigHome === undefined ? undefined
      : (await loadHostRpcProtocol()).createHostToolCeiling(options.networkConfigHome);
    runtime = await options.createRuntime(owner.runtimeId, hostToolCeiling === undefined ? {} : { hostToolCeiling });
    if (runtime.identity.runtimeId !== owner.runtimeId) {
      throw new Error('Runtime factory returned an identity that does not match its owner fence.');
    }
    hostStartAttempted = true;
    const providerKeys = options.providerKeys?.();
    const host = await startRuntimeDaemonHost({
      runtime,
      paths,
      endpoint,
      lock,
      ...(options.commitStartup ? { commitStartup: options.commitStartup } : {}),
      ...(options.orphanExitMs !== undefined ? { orphanExitMs: options.orphanExitMs } : {}),
      keepAlive: options.keepAlive,
      ...(options.ownsA2AConfigReconciler === true
        ? { ownsA2AConfigReconciler: true }
        : {}),
      ...(options.integrationStatuses
        ? { integrationStatuses: options.integrationStatuses }
        : {}),
      ...(options.networkConfigHome !== undefined ? { networkConfigHome: options.networkConfigHome } : {}),
      ...(options.a2a !== undefined ? { a2a: options.a2a } : {}),
      ...(providerKeys !== undefined ? { providerKeys } : {}),
      sessionsDir: options.sessionsDir ?? path.join(paths.configHome, 'sessions'),
    });
    try {
      const transport = await createRuntimeDaemonSocketClientTransport(endpoint, {
        connectTimeoutMs: options.connectTimeoutMs,
      });
      return createOwnedLease(paths, endpoint, transport, host);
    } catch (error: unknown) {
      await host.close();
      throw error;
    }
  } catch (error: unknown) {
    if (!hostStartAttempted) releaseRuntimeDaemonLock(lock);
    await runtime?.close();
    throw error;
  }
}

async function createAttachedLease(
  paths: RuntimeDaemonPaths,
  endpoint: RuntimeDaemonEndpoint,
  connectTimeoutMs: number | undefined,
): Promise<RuntimeDaemonLease> {
  const transport = await createRuntimeDaemonSocketClientTransport(endpoint, {
    connectTimeoutMs,
  });
  let transportClosed = false;
  let closeAttempt: Promise<void> | undefined;
  let shutdownRequested = false;
  let shutdownAttempt: Promise<void> | undefined;
  const closeTransport = (): Promise<void> => {
    if (transportClosed) return Promise.resolve();
    if (closeAttempt) return closeAttempt;
    const attempt = Promise.resolve(transport.close?.()).then(() => {
      transportClosed = true;
    });
    closeAttempt = attempt;
    void attempt.finally(() => {
      if (closeAttempt === attempt) closeAttempt = undefined;
    }).catch(() => undefined);
    return attempt;
  };
  return {
    transport,
    endpoint,
    paths,
    ownsHost: false,
    close: closeTransport,
    shutdown() {
      if (shutdownAttempt) return shutdownAttempt;
      const attempt = (async () => {
        if (!shutdownRequested) {
          await transport.request('runtime.shutdown');
          shutdownRequested = true;
        }
        await closeTransport();
      })();
      shutdownAttempt = attempt;
      void attempt.finally(() => {
        if (shutdownAttempt === attempt) shutdownAttempt = undefined;
      }).catch(() => undefined);
      return attempt;
    },
  };
}

function createOwnedLease(
  paths: RuntimeDaemonPaths,
  endpoint: RuntimeDaemonEndpoint,
  transport: RuntimeDaemonClientTransport,
  host: RuntimeDaemonHost,
): RuntimeDaemonLease {
  host.unref();
  let transportClosed = false;
  let hostClosed = false;
  let transportCloseAttempt: Promise<void> | undefined;
  let hostCloseAttempt: Promise<void> | undefined;
  return {
    transport,
    endpoint,
    paths,
    ownsHost: true,
    hostClosed: host.closed,
    close() {
      if (transportClosed) return Promise.resolve();
      if (transportCloseAttempt) return transportCloseAttempt;
      const attempt = Promise.resolve(transport.close?.()).then(() => {
        transportClosed = true;
      });
      transportCloseAttempt = attempt;
      void attempt.finally(() => {
        if (transportCloseAttempt === attempt) {
          transportCloseAttempt = undefined;
        }
      }).catch(() => undefined);
      return attempt;
    },
    shutdown() {
      if (hostClosed) return Promise.resolve();
      if (hostCloseAttempt) return hostCloseAttempt;
      const attempt = host.close().then(() => {
        hostClosed = true;
      });
      hostCloseAttempt = attempt;
      void attempt.finally(() => {
        if (hostCloseAttempt === attempt) hostCloseAttempt = undefined;
      }).catch(() => undefined);
      return attempt;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
