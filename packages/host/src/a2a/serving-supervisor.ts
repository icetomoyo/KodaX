/**
 * Keeps Host-owned A2A serving off the Host's critical path. A failed start
 * (busy port, locked or unreadable task store, broken Agent binding) leaves
 * the Host fully usable, records a diagnostic for status surfaces, and is
 * retried on a backoff or at once when the configuration changes.
 */

export type A2AServingAttemptResult = 'serving' | 'not-configured';

export interface A2AServingDiagnostic {
  readonly code: 'activation-failed';
  readonly message: string;
  readonly time: string;
}

export interface A2AServingSupervisor {
  /** Run the first attempt; settles with it and never rejects. */
  start(): Promise<void>;
  /** Retry now unless serving already runs; used after a configuration change. */
  retryNow(): void;
  /** The last failure while serving is not running. */
  diagnostic(): A2AServingDiagnostic | undefined;
  /** Serving is configured: running, starting, or waiting to retry. */
  active(): boolean;
  close(): void;
}

export const A2A_SERVING_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];

export interface A2AServingFailureContext {
  readonly hostname: string;
  readonly port: number;
  readonly configPath: string;
  readonly dataDir: string;
  /** A port that accepted a listener just now, offered as a replacement. */
  readonly freePort?: number;
}

const KEEPS_WORKING = 'KodaX keeps working and retries serving automatically.';

/** One user-facing sentence set: what failed, that KodaX still works, and the fix. */
export function describeA2AServingFailure(error: unknown, context: A2AServingFailureContext): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : undefined;
  const reason = error instanceof Error ? error.message : String(error);
  if (code === 'EADDRINUSE' || code === 'EACCES') {
    const problem = code === 'EADDRINUSE' ? 'is already in use by another program' : 'is not allowed on this computer';
    const suggestion = context.freePort === undefined ? '' : ` (port ${context.freePort} is free now)`;
    return `A2A serving could not start: port ${context.port} on ${context.hostname} ${problem}. ${KEEPS_WORKING} `
      + `To use another port, set server.listen.port in ${context.configPath}${suggestion}, or ask KodaX to change it; `
      + 'the new port applies without a restart.';
  }
  if (reason.includes('already owned by another server')) {
    return `A2A serving could not start: its task store ${context.dataDir} is in use by another KodaX A2A server `
      + `(for example \`kodax a2a serve\`). ${KEEPS_WORKING} Serving starts once that server stops.`;
  }
  if (reason.startsWith('Failed to read A2A task store')) {
    return `A2A serving could not start: tasks.json in ${context.dataDir} is unreadable. ${KEEPS_WORKING} `
      + 'Rename that file (for example to tasks.json.bak), or ask KodaX to do it; serving then starts with an empty task history.';
  }
  return `A2A serving could not start: ${reason} ${KEEPS_WORKING} Check the server settings in ${context.configPath}, `
    + 'or ask KodaX to fix them; changes apply without a restart.';
}

/** Wait for `work` at most `waitMs`; the work itself keeps running either way. */
export async function settleWithin(work: Promise<unknown>, waitMs: number): Promise<void> {
  let budget: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      budget = setTimeout(resolve, waitMs);
      budget.unref?.();
    }),
  ]);
  if (budget) clearTimeout(budget);
}

export function superviseA2AServing(input: {
  /** Throws an error whose message is the user-facing reason and remedy. */
  readonly attempt: () => Promise<A2AServingAttemptResult>;
  readonly notify: (message: string) => void;
  readonly delaysMs?: readonly number[];
  readonly now?: () => Date;
}): A2AServingSupervisor {
  const delays = input.delaysMs ?? A2A_SERVING_RETRY_DELAYS_MS;
  let state: 'idle' | 'starting' | 'waiting' | 'serving' | 'closed' = 'idle';
  let running: Promise<void> | undefined;
  let rerun = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let diagnostic: A2AServingDiagnostic | undefined;

  const clearTimer = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (delayMs: number): void => {
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    timer.unref?.();
  };
  const fail = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== diagnostic?.message) input.notify(message);
    diagnostic = { code: 'activation-failed', message, time: (input.now?.() ?? new Date()).toISOString() };
    failures += 1;
    state = 'waiting';
    schedule(rerun ? 0 : delays[Math.min(failures - 1, delays.length - 1)] ?? 0);
  };
  const run = (): Promise<void> => {
    if (state === 'closed' || state === 'serving') return Promise.resolve();
    if (running) {
      rerun = true;
      return running;
    }
    clearTimer();
    state = 'starting';
    rerun = false;
    running = input.attempt().then(
      (result) => {
        if (state === 'closed') return;
        diagnostic = undefined;
        failures = 0;
        state = result === 'serving' ? 'serving' : 'idle';
        if (state === 'idle' && rerun) schedule(0);
      },
      (error: unknown) => {
        if (state !== 'closed') fail(error);
      },
    ).finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    start() {
      return state === 'idle' && running === undefined ? run() : (running ?? Promise.resolve());
    },
    retryNow() {
      if (state === 'waiting' || state === 'idle' || state === 'starting') void run();
    },
    diagnostic: () => (state === 'serving' ? undefined : diagnostic),
    active: () => state === 'starting' || state === 'waiting' || state === 'serving',
    close() {
      state = 'closed';
      clearTimer();
    },
  };
}
