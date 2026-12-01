import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeA2AServingFailure, settleWithin, superviseA2AServing } from './serving-supervisor.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('describeA2AServingFailure', () => {
  const context = {
    hostname: '127.0.0.1',
    port: 8893,
    configPath: '/home/user/.kodax/integrations/a2a.json',
    dataDir: '/home/user/.kodax/a2a/tasks',
  };

  it('asks the user to change a busy configured port and names a free one', () => {
    const busy = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const message = describeA2AServingFailure(busy, { ...context, freePort: 8894 });
    expect(message).toContain('port 8893');
    expect(message).toContain('server.listen.port');
    expect(message).toContain(context.configPath);
    expect(message).toContain('8894');
    expect(message).toContain('ask KodaX');
    expect(message).toContain('without a restart');
    expect(message).toContain('KodaX keeps working');
  });

  it('explains a task store held by another server and an unreadable task file', () => {
    expect(describeA2AServingFailure(
      new Error('A2A task store is already owned by another server or has unverified lock ownership.'),
      context,
    )).toContain('in use by another KodaX A2A server');
    expect(describeA2AServingFailure(new Error('Failed to read A2A task store: Unexpected token'), context))
      .toContain('tasks.json');
  });

  it('keeps any other reason and says KodaX keeps working', () => {
    const message = describeA2AServingFailure(new Error('Agent "another-test-a2a-dialog" was not found.'), context);
    expect(message).toContain('another-test-a2a-dialog');
    expect(message).toContain('KodaX keeps working');
  });
});

describe('superviseA2AServing', () => {
  it('reports a failed start without throwing and retries on its backoff until serving', async () => {
    vi.useFakeTimers();
    const notices: string[] = [];
    let failures = 2;
    const attempt = vi.fn(async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('port 8893 is in use');
      }
      return 'serving' as const;
    });
    const supervisor = superviseA2AServing({ attempt, notify: (message) => notices.push(message), delaysMs: [1_000, 5_000] });

    await supervisor.start();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(supervisor.diagnostic()).toMatchObject({ code: 'activation-failed', message: 'port 8893 is in use' });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(supervisor.diagnostic()).toBeUndefined();
    expect(supervisor.active()).toBe(true);
    // The same failure is announced once, not on every retry.
    expect(notices).toEqual(['port 8893 is in use']);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).toHaveBeenCalledTimes(3);
    supervisor.close();
  });

  it('retries at once when asked, for example after the configuration changes', async () => {
    vi.useFakeTimers();
    let port = 8893;
    const attempt = vi.fn(async () => {
      if (port === 8893) throw new Error('busy');
      return 'serving' as const;
    });
    const supervisor = superviseA2AServing({ attempt, notify: () => undefined, delaysMs: [60_000] });
    await supervisor.start();
    port = 8894;
    supervisor.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(supervisor.diagnostic()).toBeUndefined();
    supervisor.close();
  });

  it('stays idle without serving configured and starts when serving is configured later', async () => {
    let configured = false;
    const attempt = vi.fn(async () => (configured ? 'serving' as const : 'not-configured' as const));
    const supervisor = superviseA2AServing({ attempt, notify: () => undefined });
    await supervisor.start();
    expect(supervisor.active()).toBe(false);
    configured = true;
    supervisor.retryNow();
    await vi.waitFor(() => expect(supervisor.active()).toBe(true));
    supervisor.close();
  });

  it('does not hold Host startup longer than its wait budget', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const attempt = vi.fn(() => new Promise<'serving'>((resolve) => { release = () => resolve('serving'); }));
    const supervisor = superviseA2AServing({ attempt, notify: () => undefined });
    const started = settleWithin(supervisor.start(), 2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(started).resolves.toBeUndefined();
    expect(supervisor.active()).toBe(true);
    release?.();
    supervisor.close();
  });

  it('stops retrying after close', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn(async (): Promise<'serving'> => { throw new Error('busy'); });
    const supervisor = superviseA2AServing({ attempt, notify: () => undefined, delaysMs: [1_000] });
    await supervisor.start();
    supervisor.close();
    await vi.advanceTimersByTimeAsync(10_000);
    supervisor.retryNow();
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
