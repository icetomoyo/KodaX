import { randomBytes, randomUUID } from 'node:crypto';

import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';

import { launchLocalHost } from './host-launcher.js';
import type { HostRpcClient, HostRpcClientOptions } from './host-protocol/client.js';
import { createKodaXHostClient, type KodaXHostClient, type KodaXHostClientOptions } from './host-protocol/host-client.js';

export interface EnsureKodaXHostClientOptions {
  readonly client: {
    readonly name: string;
    readonly version: string;
    /** Stable for one installed client, so its work is still its own after a restart. Without it each launch is a new client. */
    readonly instanceId?: string;
    /** Proves a returning client is the same instance. Give it together with `instanceId`. */
    readonly instanceSecret?: string;
  };
  /** Base directory containing .kodax, matching CLI --home. */
  readonly homeDir?: string;
  readonly daemonStartupTimeoutMs?: number;
  /** How long a question to the person waits on a Host this client starts; 0 (default) waits indefinitely. A Host that already runs keeps its own. */
  readonly userInputTimeoutMs?: number;
  /**
   * A Host this client starts stops about 30 seconds after its last client
   * leaves, unless it still has work. Without it that Host keeps running. A
   * Host that is already running keeps its own policy.
   */
  readonly exitWhenIdle?: boolean;
  /** Local launcher stage changes. Work is not awaited; observer failures do not change the result. */
  readonly onStartupProgress?: (progress: ClientStartupProgress) => void | Promise<void>;
  /** Receives what no caller is otherwise told, such as a failed attempt to reconnect. */
  readonly onError?: (error: unknown) => void;
  /** See `KodaXHostClientOptions.recoveryLeases`. */
  readonly recoveryLeases?: KodaXHostClientOptions['recoveryLeases'];
}

/**
 * Starts the Host of this home when none runs, or replaces an idle older one,
 * and connects to it over the v2 protocol. The client starts the Host again
 * when it goes away.
 */
export async function ensureKodaXHostClient(options: EnsureKodaXHostClientOptions): Promise<KodaXHostClient<'local'>> {
  const client = {
    name: options.client.name,
    version: options.client.version,
    instanceId: options.client.instanceId ?? randomUUID(),
    instanceSecret: options.client.instanceSecret ?? randomBytes(32).toString('hex'),
  };
  return createKodaXHostClient<'local'>({
    open: signal => openLocalHost(options, client, signal),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.recoveryLeases !== undefined ? { recoveryLeases: options.recoveryLeases } : {}),
  });
}

/** Each open runs the launcher, so a Host that went away is started again. */
function openLocalHost(
  options: EnsureKodaXHostClientOptions,
  client: HostRpcClientOptions['client'],
  signal: AbortSignal,
): Promise<HostRpcClient> {
  return launchLocalHost({
    client,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.daemonStartupTimeoutMs !== undefined ? { startupTimeoutMs: options.daemonStartupTimeoutMs } : {}),
    ...(options.exitWhenIdle === true ? { exitWhenIdle: true } : {}),
    ...(options.userInputTimeoutMs !== undefined ? { userInputTimeoutMs: options.userInputTimeoutMs } : {}),
    ...(options.onStartupProgress !== undefined ? { onStartupProgress: options.onStartupProgress } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    signal,
  }).then(launched => launched.rpc);
}
