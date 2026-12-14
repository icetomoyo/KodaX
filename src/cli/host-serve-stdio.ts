import path from 'node:path';

import chalk from 'chalk';
import { getAgentConfigHome } from '@kodax-ai/agent';
import { KODAX_DIR, prepareRuntimeConfig } from '@kodax-ai/host/headless';

import { openKodaXHost, type CreateKodaXHostOptions } from '@kodax-ai/host';
import { attachHostStdio, type HostStdioConnection } from '@kodax-ai/host/internal/runtime-daemon/host-stdio';
import { assertHostDataRoot } from './host-data-root.js';
import { createDaemonHostCloseDeadline, waitForShutdownSignal } from './host-serve.js';
import { cleanupDaemonServeProcessResources } from './process-cleanup.js';
import { normalizeCliError } from './util.js';

/**
 * `kodax host serve --stdio`: a Host that serves the one program that started
 * it, on stdin and stdout. No endpoint, token or A2A listener; the end of stdin
 * is the end of the Host, so no orphan or idle exit is needed.
 */
export async function serveHostOverStdio(input: {
  readonly configHome: string;
  readonly host: Omit<CreateKodaXHostOptions, 'home' | 'extensions'>;
  /** The program the home's lock names as the one this Host serves. */
  readonly holder?: string;
  /** `serve` options given with `--stdio` that it cannot honour. */
  readonly unsupported: readonly string[];
}): Promise<void> {
  // Before anything else runs: stdout carries only frames, so stray output from KodaX or an extension goes to stderr.
  sendStdoutToStderr();
  let failure: Error | undefined;
  try {
    if (input.unsupported.length > 0) {
      throw new Error(`${input.unsupported.join(', ')} cannot be used with --stdio, which serves one client in its own home.`);
    }
    const configHome = path.resolve(input.configHome);
    assertHostDataRoot(configHome, [getAgentConfigHome(), KODAX_DIR]);
    prepareRuntimeConfig();
    let connection: HostStdioConnection | undefined;
    const host = await openKodaXHost({ ...input.host, home: configHome }, {
      ...(input.holder !== undefined ? { holder: input.holder } : {}),
      serve: (core) => {
        connection = attachHostStdio(core, process.stdin, process.stdout);
        core.addListener(connection.listener);
      },
    });
    const withinHostClose = createDaemonHostCloseDeadline();
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= withinHostClose(host.close());
      return closing;
    };
    const linkEnded = connection?.ended.then(close) ?? close();
    await waitForShutdownSignal(close, Promise.race([host.closed, linkEnded]));
    await close();
  } catch (error: unknown) {
    failure = normalizeCliError(error);
  }
  try {
    await cleanupDaemonServeProcessResources({ closeA2A: () => undefined, closeHostIntegrations: async () => undefined });
  } catch (error: unknown) {
    failure = failure === undefined ? normalizeCliError(error) : new AggregateError([failure, error], failure.message);
  }
  if (failure !== undefined) {
    process.stderr.write(`${chalk.red(`[Error] ${failure.message}`)}\n`);
    process.exit(1);
  }
  process.exit(process.exitCode ?? 0);
}

export function sendStdoutToStderr(): void {
  const toStderr = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  process.stdout.write = toStderr;
}
