import { describe, expect, it, vi } from 'vitest';

const agentMocks = vi.hoisted(() => ({
  killChildProcessTree: vi.fn(() => Promise.reject(new Error('kill failed'))),
  killChildProcessTreeSync: vi.fn(),
  registerManagedChildProcess: vi.fn(() => () => undefined),
}));

vi.mock('@kodax-ai/agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kodax-ai/agent')>()),
  ...agentMocks,
}));

import { toolBash, toolBashStructured } from './bash.js';

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('toolBash cleanup rejection handling', () => {
  it('returns an unknown outcome when standalone foreground cleanup cannot be verified', async () => {
    const result = await toolBash({
      command: 'node -e "setTimeout(() => {}, 50)"',
    }, { backups: new Map(), executionCwd: process.cwd() });
    expect(result).toContain('[Unknown]');
    expect(result).not.toContain('[Cancelled]');
  }, 5_000);

  it('HC-05: sets outcomeUnknown without cancelled/stopTurn on non-abort cleanup rejection, and sets all three on user-abort cleanup rejection', async () => {
    const natural = await toolBashStructured({
      command: 'node -e "setTimeout(() => {}, 50)"',
    }, { backups: new Map(), executionCwd: process.cwd() });
    expect(String(natural.content)).toContain('[Unknown]');
    expect(String(natural.content)).not.toContain('[Cancelled]');
    expect(natural.isError).toBe(true);
    expect(natural.metadata?.outcomeUnknown).toBe(true);
    expect(natural.metadata?.cleanupUnverified).toBe(true);
    expect(typeof natural.metadata?.cleanupUnverifiedPid).toBe('number');
    expect(Number.isInteger(natural.metadata?.cleanupUnverifiedPid)).toBe(true);
    expect((natural.metadata?.cleanupUnverifiedPid as number)).toBeGreaterThan(0);
    expect(natural.metadata?.cancelled).toBeUndefined();
    expect(natural.stopTurn).toBeUndefined();

    const controller = new AbortController();
    const aborted = await toolBashStructured({
      command: 'node -e "process.stdout.write(\'READY\\n\'); setTimeout(() => {}, 300)"',
    }, {
      backups: new Map(),
      executionCwd: process.cwd(),
      abortSignal: controller.signal,
      reportToolProgress: (msg) => {
        if (msg.includes('READY') && !controller.signal.aborted) {
          controller.abort();
        }
      },
    });
    expect(String(aborted.content)).toContain('[Unknown]');
    expect(aborted.isError).toBe(true);
    expect(aborted.metadata?.outcomeUnknown).toBe(true);
    expect(aborted.metadata?.cleanupUnverified).toBe(true);
    expect(typeof aborted.metadata?.cleanupUnverifiedPid).toBe('number');
    expect(Number.isInteger(aborted.metadata?.cleanupUnverifiedPid)).toBe(true);
    expect((aborted.metadata?.cleanupUnverifiedPid as number)).toBeGreaterThan(0);
    expect(aborted.metadata?.cancelled).toBe(true);
    expect(aborted.stopTurn).toBe(true);
  }, 10_000);

  it('does not surface unhandled rejections when aborted background cleanup rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      agentMocks.killChildProcessTree.mockClear();
      const controller = new AbortController();

      const result = await toolBash({
        command: 'node -e "setTimeout(() => {}, 250)"',
        run_in_background: true,
      }, {
        backups: new Map(),
        executionCwd: process.cwd(),
        abortSignal: controller.signal,
      });
      controller.abort(new Error('stop'));

      await nextTurn();
      await nextTurn();

      expect(result).toContain('Command started in background');
      expect(agentMocks.killChildProcessTree).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
