import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RuntimeRunRecord } from './internal-types.js';
import type { KodaXRuntime } from './types.js';

// Key by the local service shared by the public and wrapped Runtime. Sampling
// must never enumerate persisted Runs or cause a new Session read.
export const liveRuns = new WeakMap<KodaXRuntime['runs'], ReadonlyMap<string, RuntimeRunRecord>>();

export function monitorHostDelay(runtime: KodaXRuntime, warn: (detail: Record<string, unknown>) => void): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const tick = setInterval(() => {
    const maxMs = Math.round(delay.max / 1e6);
    delay.reset();
    if (maxMs < 500) return;
    const active = [];
    for (const run of liveRuns.get(runtime.runs)?.values() ?? []) {
      if (run.terminalEmitted) continue;
      active.push({ runId: run.runId, sessionId: run.sessionId, stage: run.stage,
        toolNames: [...new Set(run.activeTools?.values())] });
    }
    warn({ event: 'host.event_loop_delay', maxMs, active });
  }, 1000);
  tick.unref();
  return () => { clearInterval(tick); delay.disable(); };
}
