import { monitorHostDelay } from '../runtime/loop-delay.js';
import path from 'node:path';
import {
  addKodaXDiagnosticSink,
  emitKodaXDiagnostic,
  type KodaXDiagnostic,
} from '@kodax-ai/agent';
import type { KodaXRuntime, RuntimeIntegrationDomainStatus } from '../runtime/types.js';
import type { HostBlobStore } from './host-blobs.js';
import type { HostProviderKeys } from './host-provider-keys.js';
import {
  createRuntimeDaemonHostRpcPeer,
  type HostRpcProtocol,
  type RuntimeDaemonHostRpcPeerOptions,
} from './host-rpc.js';
import {
  createRuntimeDaemonRunResultStore,
  sessionWakeExecution,
  type RuntimeHostConnectionOptions,
} from './host-operations.js';
import { describeProxyEnvironmentGap } from '../proxy-environment.js';
import {
  appendRuntimeDaemonLog,
  readRuntimeDaemonLog,
  readRuntimeDaemonLockOwner,
  releaseRuntimeDaemonOwnership,
  type RuntimeDaemonLockHandle,
  type RuntimeDaemonPaths,
} from './state.js';
import { RUNTIME_DAEMON_MAX_FRAME_BYTES } from './transport.js';
import { createRuntimeDaemonReverseBridgeHub } from './reverse-bridge.js';
import { createRuntimeDaemonManagementController } from './management.js';
import { createRuntimeClientLifecycleController } from './client-lifecycle.js';
import { quiesceRuntimeForHostClose } from '../runtime-host-close.js';

/**
 * How long a closing Host keeps its transport open so clients can see how their
 * Runs ended. It adds the two bounds the Runtime already puts on that path: up
 * to 5 seconds for a Run to reach its generation checkpoint, then up to 5
 * seconds for a cancelled Run to confirm its Actors finished.
 */
const HOST_CLOSE_RUN_QUIESCE_MS = 10_000;

declare const KODAX_CLI_LAZY_COMPONENTS: boolean | undefined;
function loadHostMaintenance(): Promise<typeof import('./maintenance-scheduler.js')> {
  if (typeof KODAX_CLI_LAZY_COMPONENTS !== 'undefined' && KODAX_CLI_LAZY_COMPONENTS && !('Bun' in globalThis)) {
    const directory = new URL('.', import.meta.url);
    const component = directory.pathname.endsWith('/chunks/')
      ? '../maintenance-scheduler.js' : './maintenance-scheduler.js';
    return import(new URL(component, directory).href) as Promise<typeof import('./maintenance-scheduler.js')>;
  }
  return import('./maintenance-scheduler.js');
}
/** The v2 protocol definitions. Loaded on demand like the maintenance scheduler, so a CLI that only connects never imports zod. */
export function loadHostRpcProtocol(): Promise<HostRpcProtocol> {
  if (typeof KODAX_CLI_LAZY_COMPONENTS !== 'undefined' && KODAX_CLI_LAZY_COMPONENTS && !('Bun' in globalThis)) {
    const directory = new URL('.', import.meta.url);
    const component = directory.pathname.endsWith('/chunks/')
      ? '../host-rpc-protocol.js' : './host-rpc-protocol.js';
    return import(new URL(component, directory).href) as Promise<HostRpcProtocol>;
  }
  return import('./host-rpc-protocol.js');
}

export interface RuntimeHostCoreOptions {
  readonly runtime: KodaXRuntime;
  readonly paths: RuntimeDaemonPaths;
  /** The home's data-root lock. The core releases it when it closes cleanly. */
  readonly lock: RuntimeDaemonLockHandle;
  /** Opt-in detached daemons self-stop after their final client leaves and work is idle. */
  readonly orphanExitMs?: number;
  readonly keepAlive?: () => boolean;
  /** Trusted owner fact; never derived from caller-advertised capabilities. */
  readonly ownsA2AConfigReconciler?: boolean;
  readonly integrationStatuses?: () => readonly RuntimeIntegrationDomainStatus[];
  /** The provider keys the Host keeps, for the `provider.key.*` methods. Without it the Host keeps none. */
  readonly providerKeys?: HostProviderKeys;
  /** Where the runtime keeps its Sessions. The blobs clients upload live with them; without it the Host takes none. */
  readonly sessionsDir?: string;
  /** @internal Tests shorten the Run quiesce bound of a closing Host. */
  readonly runQuiesceMs?: number;
}

/** Something that brings connections to the core: an IPC endpoint, a network port, an in-memory link. */
export interface RuntimeHostListener {
  /** The Host is going away: stop taking connections and tell the ones there. */
  drain?(): void;
  /** The Runs settle next. */
  stopping?(): void;
  /** Ends every connection this listener brought. */
  close(): Promise<void>;
  /** The Host could not close cleanly and keeps its home. */
  failed?(failures: readonly string[]): void;
}

/** One connection, as a transport gives it to the core. */
export type RuntimeHostLink = Pick<RuntimeDaemonHostRpcPeerOptions,
  'send' | 'disconnect' | 'congested' | 'authenticate' | 'transportProvesOwner' | 'workspace' | 'devices' | 'userLocks'>
  & Partial<Pick<RuntimeDaemonHostRpcPeerOptions, 'limits'>>
  & {
    /** What this listener changes in the options every connection gets. */
    readonly dispatcher?: (options: RuntimeHostDispatcherOptions) => RuntimeHostDispatcherOptions;
  };

export type RuntimeHostDispatcherOptions = Omit<RuntimeHostConnectionOptions, 'disconnect'>;
export type RuntimeHostPeer = ReturnType<typeof createRuntimeDaemonHostRpcPeer>;

export interface RuntimeHostCore {
  readonly runtime: KodaXRuntime;
  readonly paths: RuntimeDaemonPaths;
  readonly lock: RuntimeDaemonLockHandle;
  readonly management: ReturnType<typeof createRuntimeDaemonManagementController>;
  /** What every connection is served with, before a listener adds its own credential check. */
  readonly dispatcher: RuntimeHostDispatcherOptions;
  /** Loads the protocol. Connections can attach after it. */
  start(): Promise<HostRpcProtocol>;
  /** Begins serving: arms orphan exit and starts temporary-file maintenance. */
  ready(): void;
  /** Serves one v2 connection. */
  attach(link: RuntimeHostLink): RuntimeHostPeer;
  addListener(listener: RuntimeHostListener): void;
  /** Undoes a start that did not reach ready. Releases the home only when told the transports are gone. */
  discard(options: { readonly release: boolean }): Promise<void>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/** The Host itself: what all its connections share, its home's lock, and how it closes. */
export function createRuntimeHostCore(options: RuntimeHostCoreOptions): RuntimeHostCore {
  // On top of any sink the process already has, which keeps receiving everything.
  const restoreDiagnostics = addKodaXDiagnosticSink((diagnostic) => {
    appendRuntimeDiagnostic(options.paths, diagnostic);
  });
  const proxyGap = describeProxyEnvironmentGap();
  if (proxyGap !== undefined) emitKodaXDiagnostic({ source: 'runtime:network', level: 'warn', message: proxyGap });

  const listeners: RuntimeHostListener[] = [];
  let protocol: HostRpcProtocol | undefined;
  let blobs: HostBlobStore | undefined;
  let scheduleStop: (() => void) | undefined;
  let stopPending = false;
  const requestStop = (): void => {
    if (scheduleStop === undefined) {
      stopPending = true;
      return;
    }
    scheduleStop();
  };
  const runResults = createRuntimeDaemonRunResultStore();
  const reverseBridgeHub = createRuntimeDaemonReverseBridgeHub({
    invocationStateFile: path.join(options.paths.rootDir, 'host-tool-invocations.json'),
    // A wake that waited for the client lending its Session's leases may go on.
    onLeasesAvailable: () => options.runtime.runs.wakes?.retry(),
  });
  const management = createRuntimeDaemonManagementController({
    runtime: options.runtime,
    paths: options.paths,
    requestStop,
    ...(options.orphanExitMs !== undefined ? { orphanExitMs: options.orphanExitMs } : {}),
    keepAlive: () => options.keepAlive?.() === true,
    ...(options.integrationStatuses ? { integrationStatuses: options.integrationStatuses } : {}),
  });
  const clientLifecycle = createRuntimeClientLifecycleController({ runtime: options.runtime, paths: options.paths, management,
    retireClientLeases: principalId => reverseBridgeHub.retireClient(principalId) });
  options.runtime.runs.wakes?.useExecution((sessionId, requester) =>
    sessionWakeExecution({ runtime: options.runtime, clientLifecycle, reverseBridgeHub }, sessionId, requester));
  // Wakes the last Host left undelivered; a Session whose leases' holder has not come back waits for it.
  options.runtime.runs.wakes?.retry();
  const dispatcher = {
    role: 'owner',
    clientLifecycle,
    runtime: options.runtime,
    ...(options.ownsA2AConfigReconciler === true ? { ownsA2AConfigReconciler: true } : {}),
    ...(options.orphanExitMs !== undefined ? { orphanExitEnabled: true } : {}),
    allowAgentRegistrationAdmin: true,
    runResults,
    reverseBridgeHub,
    management,
    durableHostToolInvocations: true,
    logs: () => ({
      logFile: options.paths.logFile,
      entries: readRuntimeDaemonLog(options.paths),
    }),
  } satisfies RuntimeHostDispatcherOptions;

  const closeLocalServices = (): void => {
    management.close();
    reverseBridgeHub.close();
    runResults.clear();
  };

  let maintenanceStopping = false;
  let maintenanceReady: Promise<{ close(): Promise<void> } | undefined> = Promise.resolve(undefined);
  const reportMaintenanceError = (error: unknown): void => emitKodaXDiagnostic({
    source: 'runtime.daemon.maintenance', level: 'warn',
    message: 'Runtime daemon temporary-file maintenance failed.', detail: normalizeHostError(error),
  });

  let closed = false;
  let closeAttempt: Promise<void> | undefined;
  let runsQuiesced = false;
  let transportClosed = false;
  let localServicesClosed = false;
  let runtimeClosed = false;
  let ownershipReleased = false;
  let signalClosed: (() => void) | undefined;
  let signalCloseFailed: ((error: unknown) => void) | undefined;
  const closedPromise = new Promise<void>((resolve, reject) => {
    signalClosed = resolve;
    signalCloseFailed = reject;
  });
  // Preserve the rejected lifecycle for callers while preventing embedded
  // hosts that do not observe `closed` from emitting an unhandled rejection.
  void closedPromise.catch(() => undefined);

  const stopMonitoring = monitorHostDelay(options.runtime, detail => {
    try { appendRuntimeDaemonLog(options.paths, 'warn', 'Host event loop delayed', detail); }
    catch (error) { emitKodaXDiagnostic({ source: 'runtime.daemon.host', level: 'warn',
      message: 'Could not log event loop delay', detail: normalizeHostError(error) }); }
  });

  const closeHost = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (closeAttempt) return closeAttempt;
    stopMonitoring();
    maintenanceStopping = true;
    // Probes and new connections see the Host going away while its Runs settle.
    for (const listener of listeners) listener.drain?.();
    const attempt = (async (): Promise<void> => {
      const failures: string[] = [];
      try {
        const maintenance = await maintenanceReady;
        await maintenance?.close();
      } catch (error: unknown) {
        failures.push(`maintenance close: ${normalizeHostError(error).message}`);
      }
      if (!ownershipReleased) {
        for (const listener of listeners) {
          try {
            listener.stopping?.();
          } catch (error: unknown) {
            failures.push(`state transition: ${normalizeHostError(error).message}`);
          }
        }
      }
      // Once only: the first attempt stopped the Runs, so a retry has nothing left to deliver.
      if (!runsQuiesced) {
        runsQuiesced = true;
        await quiesceRunsBeforeTransportClose(options, failures);
      }
      if (!transportClosed) {
        try {
          for (const listener of listeners) await listener.close();
          transportClosed = true;
        } catch (error: unknown) {
          failures.push(`transport close: ${normalizeHostError(error).message}`);
        }
      }
      if (!localServicesClosed) {
        closeLocalServices();
        localServicesClosed = true;
      }
      if (!runtimeClosed) {
        try {
          // Test-only fault injection; NODE_ENV prevents an accidentally
          // inherited internal variable from hanging a production host close.
          if (
            process.env.NODE_ENV === 'test'
            && process.env.KODAX_INTERNAL_DAEMON_TEST_HOST_CLOSE_HANG === '1'
          ) {
            await new Promise<void>(() => undefined);
          }
          if (
            process.env.NODE_ENV === 'test'
            && process.env.KODAX_INTERNAL_DAEMON_TEST_HOST_CLOSE_ERROR === '1'
          ) {
            throw new Error('Injected Runtime host close failure.');
          }
          await options.runtime.close();
          runtimeClosed = true;
        } catch (error: unknown) {
          if (leavesOnlyActorTreesForRecovery(error)) {
            // The rest of the Runtime closed. Once this process exits its Actor
            // owner stops answering liveness and the next claim reclaims the tree.
            runtimeClosed = true;
            try {
              appendRuntimeDaemonLog(options.paths, 'warn',
                'Runtime daemon left unconfirmed Actor trees to restart recovery.',
                { error: normalizeHostError(error).message });
            } catch (logError: unknown) {
              failures.push(`recovery log: ${normalizeHostError(logError).message}`);
            }
          } else {
            failures.push(`Runtime close: ${normalizeHostError(error).message}`);
          }
        }
      }
      try {
        await blobs?.purgeAllEphemeral();
      } catch (error: unknown) {
        failures.push(`ephemeral blob cleanup: ${normalizeHostError(error).message}`);
      }
      try {
        appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon host stopped.');
      } catch (error: unknown) {
        failures.push(`stop log: ${normalizeHostError(error).message}`);
      }
      restoreDiagnostics();
      if (transportClosed && runtimeClosed && !ownershipReleased) {
        const released = await releaseHostOwnership(options.paths, options.lock);
        const current = readRuntimeDaemonLockOwner(options.lock.file);
        const stillOwned = (
          current?.runtimeId === options.lock.owner.runtimeId
          && current.pid === options.lock.owner.pid
          && current.createdAt === options.lock.owner.createdAt
        );
        if (!released && stillOwned) {
          failures.push('owner release: the daemon still owns its profile lock');
        } else {
          ownershipReleased = true;
        }
      } else if (!transportClosed || !runtimeClosed) {
        for (const listener of listeners) {
          try {
            listener.failed?.(failures);
          } catch (error: unknown) {
            failures.push(`unhealthy state: ${normalizeHostError(error).message}`);
          }
        }
      }
      if (failures.length > 0) {
        clientLifecycle.hostCleanup('failed', failures.join('; '));
        try {
          appendRuntimeDaemonLog(options.paths, 'error', 'Runtime daemon host stopped with cleanup failures.', {
            failures,
          });
        } catch (error: unknown) {
          failures.push(`failure log: ${normalizeHostError(error).message}`);
        }
        throw new Error(`Runtime daemon cleanup failed: ${failures.join('; ')}`);
      }
      closed = true;
      clientLifecycle.hostCleanup('succeeded');
      signalClosed?.();
    })();
    closeAttempt = attempt;
    void attempt.finally(() => {
      if (closeAttempt === attempt) closeAttempt = undefined;
      restoreDiagnostics();
    }).catch(() => undefined);
    return attempt;
  };

  return {
    runtime: options.runtime,
    paths: options.paths,
    lock: options.lock,
    management,
    dispatcher,
    async start() {
      protocol = await loadHostRpcProtocol();
      blobs = options.sessionsDir === undefined ? undefined : protocol.createHostBlobStore({
        sessionsDir: options.sessionsDir,
        isEphemeralReferenced: (sessionId, blobId) =>
          options.runtime.runs.isEphemeralBlobReferenced?.(sessionId, blobId) === true,
      });
      if (blobs !== undefined) {
        options.runtime.runs.setEphemeralBlobRemover?.((sessionId, blobId) =>
          blobs!.removeEphemeral(sessionId, blobId));
        await blobs.purgeAllEphemeral();
      }
      return protocol;
    },
    ready() {
      // A detached daemon can outlive its launcher between ready-state
      // publication and the first SDK initialize. Arm bootstrap recovery at the
      // same synchronous boundary; a real attach cancels the timer.
      management.armOrphanExitAfterReady();
      // Load only after successful readiness; maintenance must not delay client attach.
      maintenanceReady = loadHostMaintenance().then(({ startRuntimeDaemonHostMaintenance }) => {
        if (maintenanceStopping || stopPending) return undefined;
        return startRuntimeDaemonHostMaintenance(
          options.paths,
          options.lock.owner,
          management,
          reportMaintenanceError,
          blobs,
          (signal) => options.runtime.sessions.sweepTemporary?.({ signal }) ?? Promise.resolve(0),
        );
      }).catch((error: unknown) => { reportMaintenanceError(error); return undefined; });
      scheduleStop = () => {
        try {
          appendRuntimeDaemonLog(options.paths, 'info', 'Runtime daemon stop requested.');
        } catch (error: unknown) {
          emitKodaXDiagnostic({
            source: 'runtime.daemon.host',
            level: 'warn',
            message: 'Runtime daemon stop request could not be logged.',
            detail: normalizeHostError(error),
          });
        }
        const timer = setTimeout(() => {
          void closeHost().catch((error: unknown) => {
            signalCloseFailed?.(error);
            emitKodaXDiagnostic({
              source: 'runtime.daemon.host',
              level: 'error',
              message: 'Runtime daemon shutdown failed.',
              detail: normalizeHostError(error),
            });
          });
        }, 0);
        timer.unref?.();
      };
      if (stopPending) scheduleStop();
    },
    attach(link) {
      if (protocol === undefined) throw new Error('The Host has not started, so it cannot take a connection.');
      const { dispatcher: adjust, limits, ...connection } = link;
      return createRuntimeDaemonHostRpcPeer({
        protocol,
        dispatcher: adjust === undefined ? dispatcher : adjust(dispatcher),
        ...connection,
        ...(blobs !== undefined ? { blobs } : {}),
        ...(options.providerKeys !== undefined ? { providerKeys: options.providerKeys } : {}),
        limits: { ...(limits ?? { maxFrameBytes: RUNTIME_DAEMON_MAX_FRAME_BYTES }), ...blobs?.limits },
      });
    },
    addListener(listener) {
      listeners.push(listener);
    },
    async discard({ release }) {
      closeLocalServices();
      restoreDiagnostics();
      if (release) await releaseHostOwnership(options.paths, options.lock);
    },
    closed: closedPromise,
    close: closeHost,
  };
}

async function releaseHostOwnership(
  paths: RuntimeDaemonPaths,
  lock: RuntimeDaemonLockHandle,
): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if (releaseRuntimeDaemonOwnership(paths, lock)) return true;
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: 'runtime.daemon.host',
        level: 'warn',
        message: 'Runtime daemon ownership release attempt failed.',
        detail: normalizeHostError(error),
      });
    }
    const current = readRuntimeDaemonLockOwner(lock.file);
    if (
      current === undefined
      || current.runtimeId !== lock.owner.runtimeId
      || current.pid !== lock.owner.pid
      || current.createdAt !== lock.owner.createdAt
      || current.kind !== lock.owner.kind
    ) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  try {
    appendRuntimeDaemonLog(paths, 'error', 'Runtime daemon ownership release timed out.');
  } catch (error: unknown) {
    emitKodaXDiagnostic({
      source: 'runtime.daemon.host',
      level: 'error',
      message: 'Runtime daemon ownership release timed out and could not be logged.',
      detail: normalizeHostError(error),
    });
  }
  return false;
}

function normalizeDiagnosticDetail(detail: unknown, seen = new Set<unknown>()): unknown {
  // JSON.stringify(new Error(...)) collapses to {}; daemon.log diagnostics must
  // keep the message (and aggregate/cause chain) so cleanup failures stay
  // diagnosable as timeout vs attestation vs deletion errors. The seen-set
  // stops cyclic cause chains from overflowing the stack, which would lose the
  // whole diagnostic to the append catch handler.
  if (detail instanceof Error) {
    if (seen.has(detail)) return "[cyclic]";
    seen.add(detail);
    return {
      name: detail.name,
      message: detail.message,
      ...(detail instanceof AggregateError
        ? { errors: detail.errors.map((error) => normalizeDiagnosticDetail(error, seen)) }
        : {}),
      ...(detail.cause === undefined ? {} : { cause: normalizeDiagnosticDetail(detail.cause, seen) }),
    };
  }
  if (Array.isArray(detail)) return detail.map((entry) => normalizeDiagnosticDetail(entry, seen));
  return detail;
}

/**
 * Stops the Runs while clients are still connected, so each Run's outcome is
 * delivered before the transport closes. Runs that outlive the bound are left
 * to Runtime close and restart recovery, as every Run was before this stage.
 */
async function quiesceRunsBeforeTransportClose(
  options: RuntimeHostCoreOptions,
  failures: string[],
): Promise<void> {
  try {
    const quiesced = await quiesceRuntimeForHostClose(options.runtime, {
      deadlineMs: options.runQuiesceMs ?? HOST_CLOSE_RUN_QUIESCE_MS,
    });
    if (quiesced === undefined || quiesced.unsettledRunIds.length === 0) return;
    appendRuntimeDaemonLog(options.paths, 'warn',
      'Runs had not settled when the Runtime daemon closed its transport.',
      { runIds: quiesced.unsettledRunIds });
  } catch (error: unknown) {
    failures.push(`run quiesce: ${normalizeHostError(error).message}`);
  }
}

/** True when Runtime close failed only on Actor trees it could not release, which restart recovery reclaims. */
function leavesOnlyActorTreesForRecovery(error: unknown): boolean {
  const errors = error instanceof AggregateError ? error.errors : [error];
  return errors.length > 0 && errors.every(item =>
    item instanceof Error && 'code' in item && item.code === 'actor_shutdown_not_persisted');
}

/** @internal Also used before host publication for the existing owner identity probes. */
export function appendRuntimeDiagnostic(paths: RuntimeDaemonPaths, diagnostic: KodaXDiagnostic): void {
  // Debug traces (e.g. every cached Job probe) dominated the persisted log;
  // KODAX_DIAGNOSTICS_STDERR=1 still shows them live.
  if (diagnostic.level === 'debug') return;
  try {
    appendRuntimeDaemonLog(
      paths,
      diagnostic.level === 'error' ? 'error' : diagnostic.level === 'warn' ? 'warn' : 'info',
      `[${diagnostic.source}] ${diagnostic.message}`,
      {
        level: diagnostic.level,
        source: diagnostic.source,
        ...(diagnostic.detail !== undefined
          ? { detail: normalizeDiagnosticDetail(diagnostic.detail) }
          : {}),
      },
    );
  } catch {
    // Diagnostic sinks must never affect the daemon runtime path.
  }
}

export function normalizeHostError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
