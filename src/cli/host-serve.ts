import { createHostOwnedExtensionRuntime } from "../host-integrations.js";
import { reportDaemonStartupPhase } from '../runtime-daemon/startup-progress.js';
import chalk from 'chalk';
import path from 'path';
import {
  createKodaXHostRuntime,
  resolveHostRuntimeConfigFile,
  type KodaXRuntime,
  type RuntimeIntegrationDomainStatus,
} from '../sdk-runtime.js';
import { createHostProviderKeys, hostProviderKeyFile, useHostStoredProviderKeys } from '../runtime-daemon/host-provider-keys.js';
import { isRuntimeDaemonPidAlive, observeRuntimeDaemonHealth } from '../runtime-daemon/lifecycle.js';
import {
  appendRuntimeDaemonLog,
  isSameRuntimeDaemonPath,
  mirrorRuntimeDaemonLog,
  resolveRuntimeDaemonPathsFromConfigHome,
  writeRuntimeDaemonShutdownOutcome,
} from '../runtime-daemon/state.js';
import { acquireRuntimeDaemonLease } from '../runtime-daemon/manager.js';
import { captureRuntimeDaemonStartupHandoff } from '../runtime-daemon/startup-handoff.js';
import {
  consumeRuntimeDaemonOwnerBootstrap,
  detachRuntimeDaemonBootstrapOutput,
  RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
} from '../runtime-daemon/process.js';
import { createExtensionRuntime } from '@kodax-ai/coding';
import { emitKodaXDiagnostic, getAgentConfigHome, tryAcquireStorageFileLock } from '@kodax-ai/agent';
import { KODAX_DIR, prepareRuntimeConfig, IntegrationConfigController } from '@kodax-ai/repl';
import { type IntegrationHotReloadHandle } from '../integration-hot-reload.js';
import {
  createConfiguredA2ARuntimeIntegration,
  type ConfiguredA2ARuntimeHandle,
} from '../a2a/runtime-config.js';
import {
  classifyA2AServerChange,
  type A2AIntegrationDocument,
  parseA2AIntegrationDocument,
  readA2AIntegration,
} from '../a2a/config.js';
import {
  createA2AServerHotOptions,
  createA2AServerOptionsFromConfig,
} from '../a2a/product.js';
import { createHostA2AMount, type HostA2AMount, type HostA2AMountFactory } from '../a2a/host-mount.js';
import type { prepareKodaXA2AServer } from '../a2a/server.js';
import {
  describeA2AServingFailure,
  settleWithin,
  superviseA2AServing,
  type A2AServingAttemptResult,
  type A2AServingSupervisor,
} from '../a2a/serving-supervisor.js';
import { loadA2AServer } from '../cli-lazy-components.js';
import { delay, normalizeCliError } from './util.js';
import { assertHostDataRoot } from './host-data-root.js';
import { cleanupDaemonServeProcessResources } from './process-cleanup.js';

/** How long Host startup waits for the first A2A serving attempt before continuing without it. */
const HOSTED_A2A_STARTUP_WAIT_MS = 3_000;

/**
 * The a2a domain as status surfaces see it. A configuration diagnostic
 * outranks a serving failure, which shows only when the config is fine.
 */
function a2aIntegrationStatus(
  status: RuntimeIntegrationDomainStatus | undefined,
  serving: RuntimeIntegrationDomainStatus['diagnostic'],
): RuntimeIntegrationDomainStatus[] {
  if (!status) return [];
  return [status.diagnostic || !serving ? status : { ...status, diagnostic: serving }];
}

export async function serveDaemonCommand(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly sessionsDir?: string;
  readonly permissionTimeoutMs?: number;
  readonly userInputTimeoutMs?: number;
  readonly orphanExitMs?: number;
}): Promise<void> {
  const daemonConfigHome = path.resolve(input.configHome);
  assertHostDataRoot(daemonConfigHome, [getAgentConfigHome(), KODAX_DIR]);
  const commitStartup = captureRuntimeDaemonStartupHandoff();
  const daemonPaths = resolveRuntimeDaemonPathsFromConfigHome(
    daemonConfigHome,
    input.profile,
  );
  const ownerBootstrap = process.env.KODAX_DAEMON_SERVE === '1'
    ? consumeRuntimeDaemonOwnerBootstrap({
        configHome: daemonConfigHome,
        profile: input.profile,
        environment: process.env,
      })
    : undefined;
  if (process.env.KODAX_DAEMON_SERVE === '1') {
    detachRuntimeDaemonBootstrapOutput(
      daemonPaths,
    );
    const internalBootstrapBytes = Number.parseInt(
      process.env.KODAX_INTERNAL_DAEMON_TEST_BOOTSTRAP_BYTES ?? '',
      10,
    );
    if (Number.isSafeInteger(internalBootstrapBytes) && internalBootstrapBytes > 0) {
      process.stderr.write(
        Buffer.alloc(
          Math.min(internalBootstrapBytes, RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES * 4),
          'x',
        ),
      );
    }
  }
  // Run by an operator rather than the SDK, stdout is the service log a container or service manager collects.
  const stopLogMirror = process.env.KODAX_DAEMON_SERVE === '1'
    ? undefined
    : mirrorRuntimeDaemonLog(daemonPaths, process.stdout);
  reportDaemonStartupPhase('extensions');
  const extensions = await createDaemonOwnedExtensionRuntime(daemonConfigHome);
  const a2aIntegration = createConfiguredA2ARuntimeIntegration({
    configHome: daemonConfigHome,
    onEvent: (message) => console.error(chalk.dim(`[integrations] ${message}`)),
  });
  let ownedRuntime: KodaXRuntime | undefined;
  let a2aHandle: ConfiguredA2ARuntimeHandle | undefined;
  let hostedA2AServer: Awaited<ReturnType<typeof prepareKodaXA2AServer>> | undefined;
  let hostedA2AConfigController: IntegrationConfigController<A2AIntegrationDocument> | undefined;
  /** Set while A2A is served on the Host's network port rather than a listener of its own. */
  let hostedA2AMount: HostA2AMount | undefined;
  let hostedA2AServing: A2AServingSupervisor | undefined;
  let hostedA2AStopped = false;
  let hostedA2ABaseUrl = '';
  let hostedA2AHostAuthentication: HostA2AMountFactory['authentication'] | undefined;
  let appliedA2AServer: A2AIntegrationDocument['server'];
  // One serving attempt from the current config. Any failure becomes a
  // user-facing reason for the supervisor, which keeps the Host usable and
  // retries; nothing here may fail the Host itself.
  const startHostedA2AServing = async (runtime: KodaXRuntime): Promise<A2AServingAttemptResult> => {
    let snapshot: ReturnType<typeof readA2AIntegration>;
    try {
      snapshot = readA2AIntegration(daemonConfigHome);
    } catch {
      // An invalid config is already reported as the a2a domain diagnostic.
      return 'not-configured';
    }
    const serverConfig = snapshot.document.server;
    // On the Host's port the Host checks callers with its own JWT; the config requires publicBaseUrl there.
    const onHostPort = serverConfig?.authentication.type === 'host' && serverConfig.publicBaseUrl !== undefined
      ? createHostA2AMount() : undefined;
    if (serverConfig === undefined || (!serverConfig.listen && !onHostPort)) return 'not-configured';
    const listen = serverConfig.listen;
    const listenBaseUrl = listen
      ? `http://${listen.hostname.includes(':') ? `[${listen.hostname}]` : listen.hostname}:${listen.port}`
      : serverConfig.publicBaseUrl ?? '';
    const hostAuthentication = onHostPort?.authentication;
    const { prepareKodaXA2AServer, findFreeA2AListenerPort } = await loadA2AServer();
    let server: Awaited<ReturnType<typeof prepareKodaXA2AServer>> | undefined;
    try {
      server = await prepareKodaXA2AServer(
        createA2AServerOptionsFromConfig({
          runtime,
          config: serverConfig,
          listenBaseUrl,
          ...(hostAuthentication ? { hostAuthentication } : {}),
        }),
        { emitDiagnostic: emitKodaXDiagnostic, acquireStorageLock: tryAcquireStorageFileLock },
      );
      commitStartup();
      const baseUrl = onHostPort || !listen ? listenBaseUrl : await server.listen({
        hostname: listen.hostname,
        port: listen.port,
        ...(serverConfig.publicBaseUrl ? { publicBaseUrl: serverConfig.publicBaseUrl } : {}),
      });
      if (hostedA2AStopped) {
        await server.close();
        return 'serving';
      }
      hostedA2AServer = server;
      hostedA2ABaseUrl = baseUrl;
      hostedA2AHostAuthentication = hostAuthentication;
      appliedA2AServer = serverConfig;
      if (onHostPort) {
        hostedA2AMount = onHostPort.mount(server);
        console.error(chalk.dim(`[integrations] A2A serving at /a2a on the Host's network port, published as ${baseUrl}`));
      } else {
        console.error(chalk.dim(`[integrations] A2A serving on ${baseUrl}`));
      }
      return 'serving';
    } catch (error: unknown) {
      await server?.close().catch((cleanupError: unknown) => {
        emitKodaXDiagnostic({
          source: 'a2a.serving',
          level: 'warn',
          message: 'A2A server cleanup after a failed listen did not complete.',
          detail: cleanupError,
        });
      });
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      const freePort = listen && (code === 'EADDRINUSE' || code === 'EACCES')
        ? await findFreeA2AListenerPort(listen.hostname, listen.port)
        : undefined;
      throw new Error(describeA2AServingFailure(error, {
        // Only a listener of its own can hit a port error, so the Host-port case never names these.
        hostname: listen?.hostname ?? '',
        port: listen?.port ?? 0,
        configPath: snapshot.path,
        dataDir: serverConfig.dataDir,
        ...(freePort !== undefined ? { freePort } : {}),
      }), { cause: error });
    }
  };
  // Hot fields (published/auth/limits) apply live while serving; binding,
  // store, and listen changes stay restart-required by classification.
  // While serving is not running, any change is a reason to retry at once.
  const onHostedA2AConfigChange = (snapshot: { readonly document: A2AIntegrationDocument }): void => {
    const next = snapshot.document.server;
    if (!hostedA2AServer || !appliedA2AServer) {
      hostedA2AServing?.retryNow();
      return;
    }
    if (!next) {
      console.error(chalk.yellow(
        '[integrations] A2A server block removed; serving continues until Host restart.',
      ));
      return;
    }
    const change = classifyA2AServerChange(appliedA2AServer, next);
    if (change.kind === 'restart-required') {
      console.error(chalk.yellow(
        `[integrations] A2A config change pending Host restart: ${change.fields.join(', ')}`,
      ));
      return;
    }
    if (change.kind === 'hot') {
      hostedA2AServer.updateHot(
        createA2AServerHotOptions({
          config: next,
          listenBaseUrl: hostedA2ABaseUrl,
          ...(hostedA2AHostAuthentication ? { hostAuthentication: hostedA2AHostAuthentication } : {}),
        }),
      );
      appliedA2AServer = next;
      console.error(chalk.dim(
        `[integrations] A2A serving hot-reloaded: ${change.fields.join(', ')}`,
      ));
    }
  };
  // Shared teardown for the hosted A2A serving pair; watcher close is best
  // effort so a failing close cannot skip the server and outbound cleanup.
  const closeHostedA2AServing = async (): Promise<void> => {
    hostedA2AStopped = true;
    hostedA2AServing?.close();
    try {
      hostedA2AConfigController?.close();
    } catch {
      // Watcher teardown is best effort before process-level cleanup.
    }
    hostedA2AConfigController = undefined;
    hostedA2AMount = undefined;
    await hostedA2AServer?.close().catch(() => undefined);
    hostedA2AServer = undefined;
    a2aHandle?.close();
    a2aHandle = undefined;
  };
  let completedNormally = false;
  let ownedRuntimeId: string | undefined;
  let primaryError: Error | undefined;
  const usesCanonicalHome = isSameRuntimeDaemonPath(
    daemonConfigHome,
    path.join(input.homeDir, '.kodax'),
  );
  // The Host's Runs use the keys saved in its own config home, after the environment's. Two Hosts
  // whose runtimes read one shared config still keep their keys apart.
  const hostKeyFiles = {
    configPath: resolveHostRuntimeConfigFile(usesCanonicalHome ? input.homeDir : undefined),
    keyFile: hostProviderKeyFile(daemonConfigHome),
  };
  const stopStoredProviderKeys = useHostStoredProviderKeys(hostKeyFiles.keyFile);
  try {
    const lease = await acquireRuntimeDaemonLease({
      profile: input.profile,
      homeDir: input.homeDir,
      configHome: daemonConfigHome,
      sessionsDir: input.sessionsDir,
      // The host is created only after createRuntime returns, so this trusted
      // fact is never observable until the initial outbound reconcile ends.
      ownsA2AConfigReconciler: true,
      // Configured serving keeps the Host resident while it runs and while
      // it waits to retry, so a freed port or fixed config can still heal it.
      keepAlive: () => hostedA2AServing?.active() === true,
      // `host.json` in the same config home may ask this Host to serve v2 over the network.
      networkConfigHome: daemonConfigHome,
      a2a: () => hostedA2AMount,
      providerKeys: createHostProviderKeys(hostKeyFiles),
      commitStartup,
      integrationStatuses: () => [
        ...extensions.hotReload.statuses(),
        ...a2aIntegrationStatus(
          a2aHandle?.status() ?? hostedA2AConfigController?.status(),
          hostedA2AServing?.diagnostic(),
        ),
      ],
      ...(input.orphanExitMs !== undefined ? { orphanExitMs: input.orphanExitMs } : {}),
      createRuntime: async (runtimeId, host) => {
        const runtime = await createKodaXHostRuntime({
          profile: input.profile,
          ...(usesCanonicalHome ? { homeDir: input.homeDir } : {}),
          sessionsDir:
            input.sessionsDir ?? path.join(daemonConfigHome, 'sessions'),
          defaultProvider: input.provider,
          defaultModel: input.model,
          permissionTimeoutMs: input.permissionTimeoutMs,
          userInputTimeoutMs: input.userInputTimeoutMs,
          sharedDaemonHost: true,
          daemonHostRuntimeId: runtimeId,
          onStartupProgress: progress => {
            if (progress.stage === 'initializing') reportDaemonStartupPhase(progress.phase);
          },
          externalAgents: a2aIntegration.runtimeOptions,
          execPolicy: ownerBootstrap?.execPolicy,
          autoReview: ownerBootstrap?.autoReview,
          ...host,
        });
        ownedRuntime = runtime;
        try {
          reportDaemonStartupPhase('a2a');
          // Readiness still means the initial outbound reconcile finished, so
          // clients see the configured Agents. Each Agent's discovery is
          // bounded by request timeouts and fails on its own; a failure of the
          // whole reconcile is reported and the Host starts without it.
          try {
            a2aHandle = await a2aIntegration.start(runtime);
          } catch (error: unknown) {
            emitKodaXDiagnostic({
              source: 'a2a.runtime-config',
              level: 'warn',
              message: 'Configured A2A outbound Agents could not start.',
              detail: error,
            });
            console.error(chalk.yellow(
              `[integrations] A2A outbound Agents could not start: ${error instanceof Error ? error.message : String(error)}. KodaX keeps working; restart KodaX to retry.`,
            ));
          }
          // FEATURE_298 T21 — restricted local-Agent preparation, workspace
          // binding, and A2A serving execute in this Host process when the
          // config names a listen address or the Host's own port. Serving
          // never decides whether the Host starts: a failure (busy port,
          // locked or unreadable task store, broken Agent binding) is
          // reported and retried while the Host stays usable, and a config
          // change retries at once.
          hostedA2AServing = superviseA2AServing({
            attempt: () => startHostedA2AServing(runtime),
            notify: (message) => console.error(chalk.yellow(`[integrations] ${message}`)),
          });
          hostedA2AConfigController = new IntegrationConfigController({
            domain: 'a2a',
            configHome: daemonConfigHome,
            validate: parseA2AIntegrationDocument,
            read: () => readA2AIntegration(daemonConfigHome),
            coldStartDefault: { version: 2, agents: {} },
          });
          // The baseline read keeps the first metadata poll from looking like a change.
          await hostedA2AConfigController.initialize();
          hostedA2AConfigController.subscribe((snapshot, previous) => {
            if (snapshot.revision !== previous?.revision) onHostedA2AConfigChange(snapshot);
          });
          hostedA2AConfigController.startWatching();
          // A short head start lets a fast failure reach the first client as
          // a notice; a slow attempt keeps going while the Host becomes ready.
          await settleWithin(hostedA2AServing.start(), HOSTED_A2A_STARTUP_WAIT_MS);
          reportDaemonStartupPhase('listener');
          return runtime;
        } catch (error: unknown) {
          await closeHostedA2AServing();
          try {
            await runtime.close();
          } catch (cleanupError: unknown) {
            throw new AggregateError(
              [error, cleanupError],
              'Runtime daemon A2A initialization failed and Runtime cleanup also failed.',
            );
          } finally {
            ownedRuntime = undefined;
          }
          throw error;
        }
      },
    });
    if (!lease.ownsHost) {
      await lease.close();
      const observation = await observeRuntimeDaemonHealth(lease.paths);
      const ownerPid = observation.state?.pid ?? 'unknown';
      if (process.env.KODAX_DAEMON_SERVE !== '1') {
        // Run by an operator (a shell, systemd, Kubernetes), a second Host on
        // one home is a misconfiguration; exit 0 would read as a finished service.
        throw new Error(
          `This home is already served by a Host (PID ${ownerPid}). `
          + 'One home can have only one Host, so this one did not start.',
        );
      }
      // An SDK auto-start child that lost the startup race must exit cleanly:
      // its spawner gives only a clean exit the grace to see the winner.
      console.log(
        chalk.yellow(
          `KodaX runtime daemon already owned by PID ${ownerPid}.`,
        ),
      );
      completedNormally = true;
      return;
    }
    if (!ownedRuntime) throw new Error('Runtime daemon owner was not created.');
    ownedRuntimeId = ownedRuntime.identity.runtimeId;
    const hostClosed = lease.hostClosed;
    if (!hostClosed) {
      await lease.shutdown();
      throw new Error(
        'Owned Runtime daemon lease did not expose its close signal.',
      );
    }
    const testParentWatch = watchRuntimeDaemonTestParent(
      process.env.KODAX_INTERNAL_DAEMON_TEST_PARENT_PID,
    );
    // Taken when the stop signal arrives: past it the Host is abandoned to the
    // bounded process cleanup below, so a stuck close cannot hold the process.
    const withinHostClose = createDaemonHostCloseDeadline();
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = (): Promise<void> => {
      shutdownPromise ??= withinHostClose(lease.shutdown());
      return shutdownPromise;
    };
    const externallyClosed =
      testParentWatch === undefined
        ? hostClosed
        : Promise.race([hostClosed, testParentWatch.exited.then(shutdown)]);
    try {
      await waitForShutdownSignal(shutdown, externallyClosed);
    } finally {
      testParentWatch?.close();
      try {
        await withinHostClose(closeHostedA2AServing());
      } finally {
        await shutdown();
      }
    }
    completedNormally = true;
  } catch (error: unknown) {
    primaryError = normalizeCliError(error);
  }

  await applyDaemonFinalCleanupTestPause();

  let cleanupError: Error | undefined;
  try {
    await cleanupDaemonServeProcessResources({
      closeA2A: () => {
        void closeHostedA2AServing();
      },
      closeHotReload: () => extensions.hotReload.close(),
      disposeExtensions: () => extensions.runtime.dispose(),
    });
  } catch (error: unknown) {
    cleanupError = normalizeCliError(error);
  }

  let finalError = combineDaemonShutdownErrors(primaryError, cleanupError);
  if (ownedRuntimeId !== undefined) {
    const succeeded = completedNormally && finalError === undefined;
    try {
      const pruneErrors = writeRuntimeDaemonShutdownOutcome(daemonPaths, {
        version: 1,
        runtimeId: ownedRuntimeId,
        pid: process.pid,
        status: succeeded ? 'succeeded' : 'failed',
        completedAt: new Date().toISOString(),
        ...(succeeded ? {} : {
          error: 'Runtime daemon shutdown did not complete successfully. See daemon.log.',
        }),
      });
      for (const error of pruneErrors) {
        emitKodaXDiagnostic({
          source: 'runtime.daemon',
          level: 'warn',
          message: 'Failed to prune an older daemon shutdown outcome.',
          detail: error.message,
        });
      }
    } catch (error: unknown) {
      finalError = combineDaemonShutdownErrors(
        finalError,
        new Error('Runtime daemon shutdown outcome could not be persisted.', { cause: error }),
      );
    }
    try {
      appendRuntimeDaemonLog(
        daemonPaths,
        finalError === undefined ? 'info' : 'error',
        finalError === undefined
          ? 'Runtime daemon stopped.'
          : 'Runtime daemon process cleanup failed.',
      );
    } catch {
      // The durable outcome is the stop success fence; logging is best-effort here.
    }
  }
  stopStoredProviderKeys();
  stopLogMirror?.();

  const ownsDaemonServeProcess =
    process.env.KODAX_DAEMON_SERVE === '1' || process.env.VITEST !== 'true';
  if (finalError !== undefined) {
    if (ownsDaemonServeProcess) {
      console.error(chalk.red(`[Error] ${finalError.message}`));
      process.exit(1);
    }
    throw finalError;
  }
  if (completedNormally && ownsDaemonServeProcess) {
    process.exit(process.exitCode ?? 0);
  }
}

async function applyDaemonFinalCleanupTestPause(): Promise<void> {
  const delayMs = parseInternalDaemonTestDuration(
    process.env.KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_DELAY_MS,
  );
  if (delayMs > 0) await delay(delayMs);
  const blockMs = parseInternalDaemonTestDuration(
    process.env.KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_BLOCK_MS,
  );
  if (blockMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
  }
}

function parseInternalDaemonTestDuration(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, 30_000)
    : 0;
}

function combineDaemonShutdownErrors(
  primary: Error | undefined,
  cleanup: Error | undefined,
): Error | undefined {
  if (primary === undefined) return cleanup;
  if (cleanup === undefined) return primary;
  return new AggregateError(
    [primary, cleanup],
    `Runtime daemon shutdown and process cleanup both failed: ${primary.message}; ${cleanup.message}`,
  );
}

// The Host-close slice of a daemon stop; process cleanup keeps its own window
// after it. A healthy close needs far less: its longest bounded steps are the
// 10-second Run quiesce and the 30-second Agent executor drain.
const DAEMON_HOST_CLOSE_TIMEOUT_MS = 90_000;

/** Bounds every Host-close step by one deadline, taken when the first step starts. */
function createDaemonHostCloseDeadline(): <T>(step: Promise<T>) => Promise<T> {
  let deadline: number | undefined;
  return async <T>(step: Promise<T>): Promise<T> => {
    deadline ??= Date.now() + DAEMON_HOST_CLOSE_TIMEOUT_MS;
    const remainingMs = Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        step,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(
            `Runtime daemon Host did not finish closing within ${DAEMON_HOST_CLOSE_TIMEOUT_MS / 1_000} seconds. `
            + 'Process cleanup continued without it.',
          )), remainingMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

async function createDaemonOwnedExtensionRuntime(configHome: string): Promise<{
  readonly runtime: ReturnType<typeof createExtensionRuntime>;
  readonly hotReload: IntegrationHotReloadHandle;
}> {
  const owned = await createHostOwnedExtensionRuntime(
    configHome,
    prepareRuntimeConfig(),
    (message) => console.error(chalk.dim(`[integrations] ${message}`)),
    progress => { if (progress.stage === 'initializing') reportDaemonStartupPhase(progress.phase); },
  );
  owned.runtime.activate();
  return owned;
}

function waitForShutdownSignal(
  onShutdown: () => Promise<void>,
  hostClosed?: Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let closing = false;
    const cleanup = (): void => {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
    };
    const finish = (): void => {
      cleanup();
      resolve();
    };
    const fail = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    const close = (): void => {
      if (closing) return;
      closing = true;
      void onShutdown().then(finish, fail);
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    void hostClosed?.then(finish, fail);
  });
}

function watchRuntimeDaemonTestParent(parentPidValue: string | undefined):
  | {
      readonly exited: Promise<void>;
      close(): void;
    }
  | undefined {
  const parentPid = Number(parentPidValue);
  if (
    !Number.isInteger(parentPid) ||
    parentPid <= 0 ||
    parentPid === process.pid
  )
    return undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const poll = (): void => {
    if (isRuntimeDaemonPidAlive(parentPid)) return;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    resolveExit?.();
    resolveExit = undefined;
  };
  poll();
  if (resolveExit !== undefined) {
    timer = setInterval(poll, 1_000);
    timer.unref?.();
  }
  return {
    exited,
    close() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      resolveExit = undefined;
    },
  };
}
