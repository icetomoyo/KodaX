import {
  exitCodeForOneShotResult,
} from '../one-shot-exit-code.js';
import { type KodaXResult, type KodaXOptions } from '@kodax-ai/coding';
import type { KodaXHostClient } from '@kodax-ai/host/host-client';
import type { ReplLeases } from '../repl-host/leases.js';
import { loadOneShotTask } from '../cli-lazy-components.js';

/**
 * FEATURE_298 T35 / FEATURE_346 H06 — shared one-shot process ownership:
 * SIGINT (and POSIX SIGHUP) requests a durable Host stop (a second signal
 * forces the conventional 130 / 129 exit) and the settled result maps to the
 * process exit code.
 */
async function runOneShotOwnedProcess(
  execute: (abortSignal: AbortSignal) => Promise<KodaXResult>,
): Promise<KodaXResult> {
  const controller = new AbortController();
  const onSigint = (): void => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  };
  const onSighup = (): void => {
    if (controller.signal.aborted) process.exit(129);
    controller.abort();
  };
  const handleSighup = process.platform !== 'win32';
  process.on('SIGINT', onSigint);
  if (handleSighup) process.on('SIGHUP', onSighup);
  try {
    const result = await execute(controller.signal);
    process.exitCode = exitCodeForOneShotResult(result);
    return result;
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (handleSighup) process.removeListener('SIGHUP', onSighup);
  }
}

/** The CLI's one connection to the Host, over v2, and the keys it lends the Host's Runs. */
export interface CliHost {
  readonly client: KodaXHostClient<'local'>;
  readonly leases: ReplLeases;
}

/**
 * One-shot runs, including raw Skill invocations, run on the Host: it owns
 * the Session, the input and the Run; CLI flags become Session settings.
 */
export async function runCliTaskViaClient(
  host: CliHost,
  options: KodaXOptions,
  prompt: string,
): Promise<KodaXResult> {
  const { runOneShotClientTask } = await loadOneShotTask();
  return runOneShotOwnedProcess((abortSignal) => runOneShotClientTask({
    client: host.client,
    leases: host.leases,
    options,
    prompt,
    abortSignal,
  }));
}
