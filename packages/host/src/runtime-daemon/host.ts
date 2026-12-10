import type {
  KodaXRuntime,
  RuntimeIntegrationDomainStatus,
} from '../runtime/types.js';
import type { HostHealth } from '../host-server/listener.js';
import type { HostA2AMount, HostNetworkServer } from '../host-server/serve.js';
import type { HostProviderKeys } from './host-provider-keys.js';
import { createRuntimeHostCore, normalizeHostError, type RuntimeHostCore } from './host-core.js';
import {
  appendRuntimeDaemonLog,
  createRuntimeDaemonToken,
  ensureRuntimeDaemonDirectories,
  writeRuntimeDaemonToken,
  writeRuntimeDaemonState,
  type RuntimeDaemonLockHandle,
  type RuntimeDaemonPaths,
  type RuntimeDaemonState,
} from './state.js';
import {
  RUNTIME_DAEMON_MAX_FRAME_BYTES,
  createRuntimeDaemonSocketServer,
  type RuntimeDaemonEndpoint,
  type RuntimeDaemonSocketServer,
} from './transport.js';

export interface RuntimeDaemonHostOptions {
  readonly runtime: KodaXRuntime;
  readonly paths: RuntimeDaemonPaths;
  readonly endpoint: RuntimeDaemonEndpoint;
  readonly lock: RuntimeDaemonLockHandle;
  /** Opt-in detached daemons self-stop after their final client leaves and work is idle. */
  readonly orphanExitMs?: number;
  readonly keepAlive?: () => boolean;
  /** Trusted owner fact; never derived from caller-advertised capabilities. */
  readonly ownsA2AConfigReconciler?: boolean;
  readonly integrationStatuses?: () => readonly RuntimeIntegrationDomainStatus[];
  /**
   * The config home whose `integrations/host.json` may ask the Host to serve v2
   * over the network as well. A Host that listens stays up without clients.
   */
  readonly networkConfigHome?: string;
  /** A2A, while this Host serves it at `/a2a` on its network port. */
  readonly a2a?: () => HostA2AMount | undefined;
  /** The provider keys the Host keeps, for the `provider.key.*` methods. Without it the Host keeps none. */
  readonly providerKeys?: HostProviderKeys;
  /** Where the runtime keeps its Sessions. The blobs clients upload live with them; without it the Host takes none. */
  readonly sessionsDir?: string;
  /** @internal Commit shared ownership before this endpoint admits clients. */
  readonly commitStartup?: () => void;
  /** @internal Tests shorten the Run quiesce bound of a closing Host. */
  readonly runQuiesceMs?: number;
}

export interface RuntimeDaemonHost {
  readonly endpoint: RuntimeDaemonEndpoint;
  readonly state: RuntimeDaemonState;
  readonly closed: Promise<void>;
  /** @internal The Host behind the endpoint, for transports that do not go through it. */
  readonly core: RuntimeHostCore;
  unref(): void;
  close(): Promise<void>;
}

/**
 * The shared Host: the Host core plus its IPC endpoint, which owns the token
 * and the state file other processes find it by, and its network port when
 * `host.json` names one.
 */
export async function startRuntimeDaemonHost(
  options: RuntimeDaemonHostOptions,
): Promise<RuntimeDaemonHost> {
  ensureRuntimeDaemonDirectories(options.paths);
  const token = createRuntimeDaemonToken();
  writeRuntimeDaemonToken(options.paths, token);
  const starting = createHostState(options, 'starting');
  writeRuntimeDaemonState(options.paths, starting);
  appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon starting.', {
    runtimeId: options.runtime.identity.runtimeId,
    endpoint: options.endpoint.path,
  });

  let server: RuntimeDaemonSocketServer | undefined;
  let network: HostNetworkServer | undefined;
  const ipcPeers = new Set<ReturnType<RuntimeHostCore['attach']>>();
  let hostState: HostHealth['state'] = 'starting';
  const core = createRuntimeHostCore({
    runtime: options.runtime,
    paths: options.paths,
    lock: options.lock,
    ...(options.orphanExitMs !== undefined ? { orphanExitMs: options.orphanExitMs } : {}),
    // Network clients come and go, so a Host that listens stays up between them.
    keepAlive: () => network !== undefined || options.keepAlive?.() === true,
    ...(options.integrationStatuses || options.networkConfigHome !== undefined
      ? { integrationStatuses: () => [...options.integrationStatuses?.() ?? [], ...network ? [network.status()] : []] }
      : {}),
    ...(options.ownsA2AConfigReconciler === true ? { ownsA2AConfigReconciler: true } : {}),
    ...(options.providerKeys !== undefined ? { providerKeys: options.providerKeys } : {}),
    ...(options.sessionsDir !== undefined ? { sessionsDir: options.sessionsDir } : {}),
    ...(options.runQuiesceMs !== undefined ? { runQuiesceMs: options.runQuiesceMs } : {}),
  });
  // Whoever reaches the local endpoint is the owner; the token proves it.
  const ipcDispatcher = { ...core.dispatcher, authToken: token };
  let ready: RuntimeDaemonState;
  try {
    options.commitStartup?.();
    const protocol = await core.start();
    server = await createRuntimeDaemonSocketServer({
      endpoint: options.endpoint,
      createHostRpcPeer: (send, disconnect, congested) => {
        const peer = core.attach({
          dispatcher: () => ipcDispatcher,
          devices: () => network?.devices,
          send,
          disconnect,
          congested,
        });
        ipcPeers.add(peer);
        return {
          receive: peer.receive,
          ...(peer.drained ? { drained: peer.drained } : {}),
          close() {
            ipcPeers.delete(peer);
            peer.close();
          },
        };
      },
    });
    if (options.networkConfigHome !== undefined) {
      network = await protocol.startHostNetworkServer({
        configHome: options.networkConfigHome,
        maxFrameBytes: RUNTIME_DAEMON_MAX_FRAME_BYTES,
        health: createHostHealth(core.management, () => hostState),
        ...(options.a2a !== undefined ? { a2a: options.a2a } : {}),
        // A network client proves itself with its own credential, and agent registrations stay a local matter.
        createPeer: (transport, connection) => core.attach({
          ...connection,
          dispatcher: ({ allowAgentRegistrationAdmin: _admin, ...shared }) => shared,
          send: transport.send,
          disconnect: transport.disconnect,
          congested: transport.congested,
        }),
      });
      if (network !== undefined) {
        appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon listening on the network.', {
          ...(network.port !== undefined ? { port: network.port } : {}),
        });
      }
    }
    if (network === undefined && options.a2a?.() !== undefined) {
      appendRuntimeDaemonLog(options.paths, 'warn', 'A2A is set to be served on the Host\'s network port, but host.json names no listen address, so nobody can reach it.');
    }
    const internalReadyDelayMs = process.env.KODAX_INTERNAL_DAEMON_TEST_READY_DELAY_MS;
    if (internalReadyDelayMs !== undefined) {
      await delayInternalDaemonReadyForTest(internalReadyDelayMs);
    }
    ready = createHostState(options, 'ready');
    writeRuntimeDaemonState(options.paths, ready);
    hostState = 'ready';
    core.ready();
    appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon ready.', {
      runtimeId: ready.runtimeId,
      endpoint: ready.endpoint,
    });
  } catch (error: unknown) {
    appendRuntimeDaemonLog(options.paths, 'error', 'Runtime daemon failed to start.', {
      error: normalizeHostError(error).message,
    });
    let transportClosed = true;
    try {
      await network?.close();
      await server?.close();
    } catch (closeError: unknown) {
      transportClosed = false;
      appendRuntimeDaemonLog(options.paths, 'error', 'Runtime daemon transport cleanup failed.', {
        error: normalizeHostError(closeError).message,
      });
    }
    await core.discard({ release: transportClosed });
    if (!transportClosed) {
      writeRuntimeDaemonState(options.paths, {
        ...starting,
        status: 'unhealthy',
        lastError: 'Runtime daemon transport cleanup failed.',
      });
    }
    throw error;
  }
  core.addListener({
    drain() {
      hostState = 'draining';
      for (const peer of ipcPeers) peer.draining();
      network?.drain();
    },
    stopping() {
      writeRuntimeDaemonState(options.paths, createHostState(options, 'stopping'));
      appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon stopping.');
    },
    async close() {
      await network?.close();
      network = undefined;
      await server?.close();
    },
    failed(failures) {
      writeRuntimeDaemonState(options.paths, {
        ...createHostState(options, 'unhealthy'),
        lastError: failures.join('; '),
      });
    },
  });

  return {
    endpoint: options.endpoint,
    state: ready,
    closed: core.closed,
    core,
    unref() {
      server?.unref();
    },
    close: core.close,
  };
}

/** What a platform probe of `/healthz` sees: the stop preflight, and when the Host was last seen busy. */
function createHostHealth(
  management: RuntimeHostCore['management'],
  state: () => HostHealth['state'],
): () => Promise<HostHealth> {
  let lastActivityAt = Date.now();
  return async () => {
    let blockers: readonly string[];
    try {
      blockers = (await management.preflight()).blockers;
    } catch (error: unknown) {
      // A change in flight is work, not a fault.
      if (!(error instanceof Error && 'code' in error && error.code === 'conflict')) throw error;
      blockers = ['active_mutations'];
    }
    if (blockers.length > 0) lastActivityAt = Date.now();
    return { state: state(), canStop: blockers.length === 0, blockers, lastActivityAt };
  };
}

function createHostState(
  options: RuntimeDaemonHostOptions,
  status: RuntimeDaemonState['status'],
): RuntimeDaemonState {
  return {
    runtimeId: options.runtime.identity.runtimeId,
    profile: options.paths.profile,
    pid: process.pid,
    startedAt: options.runtime.identity.startedAt,
    endpoint: options.endpoint.path,
    version: options.runtime.identity.version,
    status,
    configHome: options.paths.configHome,
  };
}

async function delayInternalDaemonReadyForTest(rawDelayMs: string | undefined): Promise<void> {
  if (rawDelayMs === undefined) return;
  const delayMs = Number(rawDelayMs);
  if (!Number.isFinite(delayMs) || delayMs <= 0) return;
  await new Promise<void>((resolve) => {
    setTimeout(resolve, Math.min(delayMs, 30_000));
  });
}
