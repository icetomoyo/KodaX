import { expect, it, vi } from 'vitest';
import type { KodaXToolExecutionContext } from '../types.js';
import { withToolBudget } from './tool-budget.js';

it.each([['grep', 2], ['extension', 8]] as const)('bounds %s and removes cancelled waiters', async (name, maximum) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = vi.fn(() => gate);
  const controllers = Array.from({ length: 12 }, () => new AbortController());
  const calls = controllers.map((controller, index) => withToolBudget({
    sessionId: name === 'grep' ? String(index) : 'shared',
  } as KodaXToolExecutionContext, name, controller.signal, false, start));
  await Promise.resolve();
  expect(start).toHaveBeenCalledTimes(maximum);
  controllers[maximum]!.abort();
  await expect(calls[maximum]).rejects.toThrow();
  release();
  await Promise.allSettled(calls);
  expect(start).toHaveBeenCalledTimes(11);
});
