import { expect, it, vi } from 'vitest';
import { liveRuns, monitorHostDelay } from './loop-delay.js';
import type { RuntimeRunRecord } from './internal-types.js';
import type { KodaXRuntime } from './types.js';

const histogram = vi.hoisted(() => ({ enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), max: 0 }));
vi.mock('node:perf_hooks', () => ({ monitorEventLoopDelay: () => histogram }));

it('logs stalled runs with active tools and stops polling on close', () => {
  vi.useFakeTimers();
  const runtime = { runs: {} } as KodaXRuntime;
  const warn = vi.fn();
  liveRuns.set(runtime.runs, new Map([['run', { runId: 'run', sessionId: 'session',
    activeTools: new Map([['a', 'grep'], ['b', 'grep']]) } as RuntimeRunRecord]]));
  try {
    const close = monitorHostDelay(runtime, warn);
    vi.advanceTimersByTime(1000);
    expect(warn).not.toHaveBeenCalled();
    histogram.max = 650e6;
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledWith({ event: 'host.event_loop_delay', maxMs: 650,
      active: [{ runId: 'run', sessionId: 'session', stage: undefined, toolNames: ['grep'] }] });
    close();
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledOnce();
    expect(histogram.disable).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
