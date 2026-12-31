import { actorQueueId, getMessageQueue, setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunSessionWakes } from './run-session-wakes.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';

function createTestWakes(options: {
  readonly isClosed: () => boolean;
  readonly loadRunStatusesAsync: () => Promise<readonly []>;
}) {
  const addedWakes: unknown[] = [];
  const rootSpy = vi.fn();
  const wakes = createRunSessionWakes(
    {
      actorRegistry: { ownsAdmittedSession: () => true, root: rootSpy } as unknown as RuntimeRunServiceDeps['actorRegistry'],
      isClosed: options.isClosed,
      persistence: {
        loadRunStatus: () => undefined,
        loadRunStatusesAsync: options.loadRunStatusesAsync,
      } as unknown as RuntimeRunServiceDeps['persistence'],
      runs: new Map(),
      sessionAdmission: {} as RuntimeRunServiceDeps['sessionAdmission'],
      sessionManager: {} as RuntimeRunServiceDeps['sessionManager'],
      sessionOperations: { run: async (_id, fn) => fn(), close: async () => undefined },
      sessionViews: {} as RuntimeRunServiceDeps['sessionViews'],
    },
    {
      inputState: {
        activeRunBySession: new Map(),
        productQueue: { list: () => [] },
        sessionSchedules: {},
        wakeInbox: { add: (_id: string, item: unknown) => { addedWakes.push(item); } },
      } as unknown as Parameters<typeof createRunSessionWakes>[1]['inputState'],
      admission: { startRun: vi.fn() } as unknown as Parameters<typeof createRunSessionWakes>[1]['admission'],
    },
  );
  return { wakes, addedWakes, rootSpy };
}

describe('run-session-wakes moveRootMailToWakes async requester safety', () => {
  afterEach(() => {
    getMessageQueue().clear();
    vi.restoreAllMocks();
  });

  it('retains queued root mail without losing it when async requester lookup fails', async () => {
    const sessionId = 'session-wake-err';
    const queue = getMessageQueue();
    queue.enqueue({
      agentId: actorQueueId(sessionId, '/root'),
      priority: 'background',
      mode: 'agent-message',
      content: 'Child message that must not be dropped.',
    });
    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiag = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      const { wakes, addedWakes } = createTestWakes({
        isClosed: () => false,
        loadRunStatusesAsync: vi.fn().mockRejectedValue(new Error('transient index error')),
      });
      wakes.moveRootMailToWakes(sessionId);
      await expect.poll(() => diagnostics.length, { timeout: 2_000 }).toBeGreaterThan(0);
      expect(addedWakes).toEqual([]);
      expect(queue.size()).toBe(1);
    } finally {
      restoreDiag();
    }
  });

  it('does not write wakes or touch actorRegistry if Runtime closes while requester lookup is in-flight', async () => {
    const sessionId = 'session-wake-close';
    const queue = getMessageQueue();
    queue.enqueue({
      agentId: actorQueueId(sessionId, '/root'),
      priority: 'background',
      mode: 'task-notification',
      content: 'Child finished.',
      taskResult: { type: 'task_result', source: 'child_task', taskId: 'turn-close', title: 'worker', status: 'completed', summary: 'done' },
    });
    let closed = false;
    let resolveLookup: () => void = () => undefined;
    const lookupGate = new Promise<void>((resolve) => { resolveLookup = resolve; });
    const { wakes, addedWakes, rootSpy } = createTestWakes({
      isClosed: () => closed,
      loadRunStatusesAsync: vi.fn(async () => {
        await lookupGate;
        return [] as const;
      }),
    });

    wakes.moveRootMailToWakes(sessionId);
    closed = true;
    resolveLookup();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(addedWakes).toEqual([]);
    expect(rootSpy).not.toHaveBeenCalled();
    expect(queue.size()).toBe(1);
  });
});
