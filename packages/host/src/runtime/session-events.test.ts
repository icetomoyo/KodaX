import { describe, expect, it, vi } from 'vitest';

import type { ExecutionFactsStore } from '../execution-facts.js';
import type { SessionViewOwner } from '../session-view.js';
import type { RuntimeHostDocumentChange } from './event-types.js';
import { createSessionEventBridge } from './session-events.js';

function makeBridge() {
  const executionFacts = { created: vi.fn() } as unknown as ExecutionFactsStore;
  const sessionViews = {
    changed: vi.fn(),
    resetHistory: vi.fn(),
    settleRun: vi.fn(),
    checkpoint: vi.fn(),
  } as unknown as SessionViewOwner;
  const bridge = createSessionEventBridge({
    configHome: process.cwd(),
    executionFacts,
    runs: new Map(),
    sessionViews,
  });
  const changes: Array<RuntimeHostDocumentChange | undefined> = [];
  bridge.sessionListListeners.add((change) => changes.push(change));
  return { bridge, changes };
}

describe('createSessionEventBridge host document channel routing', () => {
  it('routes run.queued and run.updated only to the runs channel without invalidating sessions', () => {
    const { bridge, changes } = makeBridge();
    bridge.bus.emit('run.queued', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('run.updated', {}, { sessionId: 's-1', runId: 'r-1' });
    expect(changes).toEqual([{ channel: 'runs' }, { channel: 'runs' }]);
    bridge.bus.close();
  });

  it('routes permission and user_input events only to the interactions channel', () => {
    const { bridge, changes } = makeBridge();
    bridge.bus.emit('permission.requested', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('permission.resolved', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('user_input.requested', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('user_input.resolved', {}, { sessionId: 's-1', runId: 'r-1' });
    expect(changes).toEqual([
      { channel: 'interactions' },
      { channel: 'interactions' },
      { channel: 'interactions' },
      { channel: 'interactions' },
    ]);
    bridge.bus.close();
  });

  it('routes run.started, turn.completed, and terminal run events to targeted session updates', () => {
    const { bridge, changes } = makeBridge();
    bridge.bus.emit('run.started', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('turn.completed', {}, { sessionId: 's-1', runId: 'r-1' });
    bridge.bus.emit('run.completed', {}, { sessionId: 's-1', runId: 'r-1' });
    expect(changes).toEqual([
      { channel: 'runs' },
      { channel: 'sessions', sessionId: 's-1' },
      { channel: 'sessions', sessionId: 's-1' },
      { channel: 'runs' },
      { channel: 'sessions', sessionId: 's-1', lastRunOnly: true },
    ]);
    bridge.bus.close();
  });

  it('keeps full session list invalidation for rewind and active entry changes', () => {
    const { bridge, changes } = makeBridge();
    bridge.bus.emit('session.rewound', {}, { sessionId: 's-1', runId: '' });
    bridge.bus.emit('session.active_entry.updated', {}, { sessionId: 's-1', runId: '' });
    expect(changes).toEqual([{ channel: 'sessions' }, { channel: 'sessions' }]);
    bridge.bus.close();
  });
});
