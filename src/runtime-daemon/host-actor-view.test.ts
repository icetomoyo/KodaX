import { describe, expect, it } from 'vitest';
import type { AgentDetail } from '@kodax-ai/agent';
import { ActorView } from '../host-protocol/view.js';
import { buildActorView, createHostActorViewStreams } from './host-actor-view.js';

function makeDetail(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    actor: {
      path: '/root/explorer-1',
      taskName: 'explorer',
      kind: 'native',
      state: 'running',
      parentPath: '/root',
      mailboxCursor: 0,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:10.000Z',
      revision: 2,
      capabilities: { tools: ['read'], filesystem: 'read', network: false, providers: ['mock'], canAskUser: false },
      turnIds: ['turn-1'],
    },
    turns: [
      {
        turnId: 'turn-1',
        actorPath: '/root/explorer-1',
        sequence: 1,
        state: 'running',
        objective: 'Find A* pathfinding helpers',
        forkTurns: 0,
        createdAt: '2026-12-05T00:00:01.000Z',
        startedAt: '2026-12-05T00:00:02.000Z',
        progress: [
          { sequence: 1, kind: 'tool', summary: 'Running rg "astar"', createdAt: '2026-12-05T00:00:03.000Z' },
        ],
        revision: 1,
      },
    ],
    mailbox: [],
    ...overrides,
  };
}

describe('buildActorView', () => {
  it('projects turns, live progress, output, and errors into ViewItem list', () => {
    const running = buildActorView(makeDetail());
    expect(running.status).toBe('running');
    expect(running.activeTurnId).toBe('turn-1');
    expect(running.items.map(i => `${i.type}:${i.state}:${i.text}`)).toEqual([
      'user:settled:Find A* pathfinding helpers',
      'info:live:Running rg "astar"',
    ]);

    const done = buildActorView(makeDetail({
      turns: [
        {
          turnId: 'turn-1',
          actorPath: '/root/explorer-1',
          sequence: 1,
          state: 'completed',
          objective: 'Find A* pathfinding helpers',
          forkTurns: 0,
          createdAt: '2026-12-05T00:00:01.000Z',
          completedAt: '2026-12-05T00:00:10.000Z',
          progress: [
            { sequence: 1, kind: 'tool', summary: 'Running rg "astar"', createdAt: '2026-12-05T00:00:03.000Z' },
          ],
          output: 'Found 2 grid A* implementations.',
          revision: 2,
        },
      ],
    }));
    expect(done.status).toBe('done');
    expect(done.activeTurnId).toBeUndefined();
    expect(done.items.map(i => `${i.type}:${i.state}`)).toEqual([
      'user:settled',
      'info:settled',
      'assistant:settled',
    ]);
    expect(done.items[2]?.text).toBe('Found 2 grid A* implementations.');
  });
});

describe('createHostActorViewStreams', () => {
  it('answers with initial snapshot and pushes patches when actor events arrive', async () => {
    const frames: string[] = [];
    const streams = createHostActorViewStreams({
      contract: ActorView,
      send: frame => frames.push(frame),
      congested: () => false,
      onInternalError: () => { throw new Error('unexpected internal error'); },
    });

    let current = makeDetail();
    let releaseWait: (() => void) | undefined;
    let waitCalls = 0;

    const sub = await streams.subscribe('sub-actor', '/root/explorer-1', {
      read: async () => current,
      waitEvent: async (_after, _timeout, signal) => {
        waitCalls += 1;
        if (waitCalls === 1) {
          await new Promise<void>(resolve => { releaseWait = resolve; });
          return {
            sequence: 5,
            kind: 'turn_completed',
            actorPath: '/root/explorer-1',
            turnId: 'turn-1',
            createdAt: '2026-12-05T00:00:12.000Z',
          };
        }
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return undefined;
      },
    });

    sub.answered();
    expect((sub.answer.snapshot as { status: string }).status).toBe('running');

    current = makeDetail({
      turns: [
        {
          ...makeDetail().turns[0]!,
          state: 'completed',
          output: 'Done!',
          completedAt: '2026-12-05T00:00:12.000Z',
        },
      ],
    });
    releaseWait?.();
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(frames.length).toBe(1);
    const patch = JSON.parse(frames[0]!) as { method: string; params: { ops: readonly { op: string }[] } };
    expect(patch.method).toBe('view.patch');
    expect(patch.params.ops.some(op => op.op === 'item.put')).toBe(true);

    streams.close();
  });
});
