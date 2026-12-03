import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { cleanupRegisteredManagedChildren, isCurrentProcessWindowsJobContained, setAgentConfigHome } from '@kodax-ai/agent';
import { awaitLatestCodingMemoryReviewDrain, shutdownDefaultLspService } from '@kodax-ai/coding';

import { connectHostRpc } from './host-protocol/client.js';
import { createKodaXHostClient, type KodaXHostClient, type KodaXHostClientOptions } from './host-protocol/host-client.js';
import { assembleHost, type KodaXHostExtension } from './host-assembly.js';
import { createRuntimeHostCore, type RuntimeHostCore } from './runtime-daemon/host-core.js';
import { createHostMemoryTransport } from './runtime-daemon/host-memory.js';
import { claimRuntimePrivateHostHome } from './runtime-daemon/manager.js';
import { releaseRuntimeDaemonOwnership } from './runtime-daemon/state.js';

export interface CreateKodaXHostOptions {
  /**
   * The KodaX data root this Host owns, as an absolute path. Give it a home of
   * its own: while it runs, no other Host, CLI or app can serve that home.
   */
  readonly home: string;
  /** The provider new Sessions use unless they name one. */
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  /** How long a tool approval waits for an answer; 0 waits indefinitely. Defaults to thirty minutes. */
  readonly permissionTimeoutMs?: number;
  /** How long a question to the person waits; 0 (default) waits indefinitely. */
  readonly userInputTimeoutMs?: number;
  /**
   * Extensions in this process, each the function an extension file exports as
   * its default, so a hook can use the application's own state. They run after
   * the home's extensions and survive their reloads. One that throws fails the
   * Host's start.
   */
  readonly extensions?: readonly KodaXHostExtension[];
}

export interface KodaXHostConnectOptions {
  readonly client: {
    readonly name: string;
    readonly version: string;
    /** Stable for one installed client, so its work is still its own after a restart. Without it each connect is a new client. */
    readonly instanceId?: string;
  };
  /** Receives what no caller is otherwise told, such as a listener that threw. */
  readonly onError?: (error: unknown) => void;
  /** See `KodaXHostClientOptions.recoveryLeases`. */
  readonly recoveryLeases?: KodaXHostClientOptions['recoveryLeases'];
}

export interface KodaXHost {
  /** A client of this Host as its owner. It stops when the Host closes. */
  connect(options: KodaXHostConnectOptions): Promise<KodaXHostClient<'local'>>;
  /** Lets Runs settle for a bounded time, then ends the clients and gives up the home. */
  close(): Promise<void>;
  /** Settles when the Host has closed, also when a client stopped it. */
  readonly closed: Promise<void>;
}

/** The home of the Host this process runs, while one runs. The data root and the provider-key source are process-wide. */
let runningHome: string | undefined;

/**
 * Runs a Host in this process: Sessions, recovery, approvals and views, over
 * the same v2 contract a shared Host serves. It takes the home's locks, and
 * installs no signal handler, never ends the process and leaves stdout and
 * stderr alone.
 */
export function createKodaXHost(options: CreateKodaXHostOptions): Promise<KodaXHost> {
  return openKodaXHost(options);
}

/** What `kodax host serve --stdio` adds to a library Host. Not part of the public API. */
export interface KodaXHostInternals {
  /** The program the home's lock names as the one this Host serves. Defaults to this process. */
  readonly holder?: string;
  /** Called once the Host can take connections and before it serves, to attach a transport of its own. */
  readonly serve?: (core: RuntimeHostCore) => void;
}

export async function openKodaXHost(options: CreateKodaXHostOptions, internals: KodaXHostInternals = {}): Promise<KodaXHost> {
  if (!path.isAbsolute(options.home)) throw new Error(`The Host home must be an absolute path: ${options.home}`);
  const home = path.resolve(options.home);
  if (runningHome !== undefined) {
    throw new Error(`This process already runs a Host, for ${runningHome}. Run another Host in a child process.`);
  }
  runningHome = home;
  // Memory, permissions, MCP tokens and caches find the data root at the moment they use it, so the Host's home is the process's while it runs.
  const previousHome = setAgentConfigHome(home);
  const undo: Array<() => void | Promise<void>> = [
    () => { runningHome = undefined; },
    () => { setAgentConfigHome(previousHome); },
    // Before the home is given back, so nothing the Host started still writes to it.
    () => endHostWork(home),
  ];
  const unwind = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const step of undo.splice(0).reverse()) {
      try { await step(); } catch (error: unknown) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'The Host did not close cleanly.');
  };
  try {
    const { paths, lock } = await claimRuntimePrivateHostHome(home, internals.holder);
    // Until the core runs, giving the home back is this function's job; after, the core's.
    let coreOwnsHome = false;
    undo.push(() => { if (!coreOwnsHome) releaseRuntimeDaemonOwnership(paths, lock); });
    const assembly = await assembleHost({
      configHome: home,
      runtimeId: lock.owner.runtimeId,
      ...(options.extensions !== undefined ? { extensions: options.extensions } : {}),
      engine: {
        configHome: home,
        ...(options.defaultProvider !== undefined ? { defaultProvider: options.defaultProvider } : {}),
        ...(options.defaultModel !== undefined ? { defaultModel: options.defaultModel } : {}),
        ...(options.permissionTimeoutMs !== undefined ? { permissionTimeoutMs: options.permissionTimeoutMs } : {}),
        ...(options.userInputTimeoutMs !== undefined ? { userInputTimeoutMs: options.userInputTimeoutMs } : {}),
      },
    });
    undo.push(() => assembly.close());
    const { runtime } = assembly;
    const core = createRuntimeHostCore({
      runtime,
      paths,
      lock,
      providerKeys: assembly.providerKeys,
      ownsA2AConfigReconciler: true,
      integrationStatuses: assembly.integrationStatuses,
      sessionsDir: path.join(home, 'sessions'),
    });
    try {
      await core.start();
    } catch (error: unknown) {
      await core.discard({ release: true });
      await runtime.close();
      throw error;
    }
    const memory = createHostMemoryTransport(core);
    core.addListener(memory.listener);
    internals.serve?.(core);
    core.ready();
    coreOwnsHome = true;
    const closed = core.closed.then(unwind);
    // An embedder that never looks at `closed` still sees a failed close from `close()`.
    void closed.catch(() => undefined);
    return {
      connect: ({ client, onError, recoveryLeases }) => {
        const identity = { name: client.name, version: client.version, instanceId: client.instanceId ?? randomUUID() };
        return createKodaXHostClient<'local'>({
          open: () => connectHostRpc(memory.dial, { client: identity, ...(onError !== undefined ? { onError } : {}) }),
          ...(onError !== undefined ? { onError } : {}),
          ...(recoveryLeases !== undefined ? { recoveryLeases } : {}),
        });
      },
      close: async () => {
        await core.close();
        await closed;
      },
      closed,
    };
  } catch (error: unknown) {
    await unwind().catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], 'The Host did not start, and what it had set up did not close cleanly.');
    });
    throw error;
  }
}

/** How long close waits for the memory review a finished Run started. */
const MEMORY_REVIEW_DRAIN_MS = 15_000;

/**
 * Ends what the Host's Runs left running in this process: the memory review
 * still writing, language servers, and the child processes registered under
 * this home. Children the embedder registered under another home are left alone.
 */
async function endHostWork(home: string): Promise<void> {
  await awaitLatestCodingMemoryReviewDrain(MEMORY_REVIEW_DRAIN_MS);
  await shutdownDefaultLspService();
  // A child that cannot be confirmed gone fails the close, so the embedder hears of it.
  await cleanupRegisteredManagedChildren({
    scope: 'current-owner',
    configHome: home,
    includeCurrentOwner: true,
    requireCurrentOwnerCleanup: true,
    currentOwnerJobContained: isCurrentProcessWindowsJobContained(),
  });
}
