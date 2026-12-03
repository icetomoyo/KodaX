import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { prepareInternalNodeLaunch } from '@kodax-ai/agent';

import { connectHostRpc, type HostRpcClient } from './host-protocol/client.js';
import { HostProtocolError } from './host-protocol/codec.js';
import { createKodaXHostClient, type KodaXHostClient, type KodaXHostClientOptions } from './host-protocol/host-client.js';
import type { CreateKodaXHostOptions } from './kodax-host.js';
import { dialHostStdio } from './runtime-daemon/host-stdio.js';
import {
  assertRuntimeDaemonCliEntryAvailable, createRuntimeDaemonServeEnvironment, daemonServeExecArgv,
} from './runtime-daemon/process.js';
import { resolveDaemonCliEntry } from './runtime-build-identity.js';

/** A child Host runs in another process, so it takes only the extensions in its home. */
export interface SpawnKodaXHostClientOptions extends Omit<CreateKodaXHostOptions, 'extensions'> {
  readonly client: {
    readonly name: string;
    readonly version: string;
    /** Stable for one installed client, so its work is still its own after a restart. Without it each spawn is a new client. */
    readonly instanceId?: string;
  };
  /** Receives what no caller is otherwise told, such as why a child Host exited. */
  readonly onError?: (error: unknown) => void;
  /** See `KodaXHostClientOptions.recoveryLeases`. */
  readonly recoveryLeases?: KodaXHostClientOptions['recoveryLeases'];
}

/** How long a child Host may take to start and answer the handshake, as long as a launcher waits for a shared Host. */
const CHILD_HOST_STARTUP_MS = 60_000;
/** How much of a child Host's stderr a failure quotes. */
const STDERR_TAIL_CHARS = 4_000;

/**
 * Runs a Host for `home` in a child process of its own and connects to it
 * over stdio as its owner. The child serves only this client: closing the
 * client ends it, and when it dies the client starts another and recovers.
 */
export async function spawnKodaXHostClient(options: SpawnKodaXHostClientOptions): Promise<KodaXHostClient<'local'>> {
  if (!path.isAbsolute(options.home)) throw new Error(`The Host home must be an absolute path: ${options.home}`);
  const client = { name: options.client.name, version: options.client.version, instanceId: options.client.instanceId ?? randomUUID() };
  let served = false;
  return createKodaXHostClient<'local'>({
    open: async (signal) => {
      // A child that fails after an earlier one served this client is taken as passing; a first failure is the caller's.
      const connection = await openChildHost(options, client, signal, served);
      served = true;
      return connection;
    },
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.recoveryLeases !== undefined ? { recoveryLeases: options.recoveryLeases } : {}),
  });
}

async function openChildHost(
  options: SpawnKodaXHostClientOptions,
  client: Parameters<typeof connectHostRpc>[1]['client'],
  signal: AbortSignal,
  retryable: boolean,
): Promise<HostRpcClient> {
  signal.throwIfAborted();
  const home = path.resolve(options.home);
  const launch = prepareInternalNodeLaunch({
    args: childHostArgs(home, options),
    env: childHostEnvironment(home),
    isElectron: process.versions.electron !== undefined,
  });
  const child = spawn(process.execPath, launch.args, {
    env: launch.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Its own process group on POSIX, so a Ctrl+C meant for this program does not end the Host under it.
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-STDERR_TAIL_CHARS); });
  let connected = false;
  const exited = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      options.onError?.(error);
      resolve();
    });
    child.once('exit', (code, exitSignal) => {
      if (connected && code !== 0) {
        options.onError?.(new Error(`The KodaX Host process exited (${exitSignal ?? `code ${code}`}). ${stderr.trim()}`.trim()));
      }
      resolve();
    });
  });
  const abort = (): void => { child.stdin.end(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const connection = await connectHostRpc(dialHostStdio(child.stdout, child.stdin, exited), {
      client,
      handshakeTimeoutMs: CHILD_HOST_STARTUP_MS,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    connected = true;
    return connection;
  } catch (error: unknown) {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    const reason = stderr.trim();
    throw new HostProtocolError('unavailable', `The KodaX Host process did not start${reason ? `: ${reason}` : '.'}`, {
      reason: 'connect_failed', retryable, cause: error,
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function childHostArgs(home: string, options: SpawnKodaXHostClientOptions): string[] {
  const entry = resolveDaemonCliEntry();
  assertRuntimeDaemonCliEntryAvailable(entry);
  return [
    ...(entry !== undefined ? [...daemonServeExecArgv(process.execArgv, entry.endsWith('.ts')), entry] : []),
    'host', 'serve', '--stdio', '--config-home', home, '--held-for', options.client.name,
    ...(options.defaultProvider !== undefined ? ['--provider', options.defaultProvider] : []),
    ...(options.defaultModel !== undefined ? ['--model', options.defaultModel] : []),
    ...(options.permissionTimeoutMs !== undefined ? ['--permission-timeout-ms', String(options.permissionTimeoutMs)] : []),
    ...(options.userInputTimeoutMs !== undefined ? ['--user-input-timeout-ms', String(options.userInputTimeoutMs)] : []),
  ];
}

function childHostEnvironment(home: string): NodeJS.ProcessEnv {
  const env = createRuntimeDaemonServeEnvironment({ homeDir: path.dirname(home), configHome: home, parentEnv: process.env });
  // That marks a detached shared Host; this child is neither.
  delete env.KODAX_DAEMON_SERVE;
  return env;
}
