import { expect, it } from 'vitest';
import type { KodaXMessage, KodaXSessionData, KodaXSessionEntry } from '@kodax-ai/agent';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { boundViewItem, committedSessionOutputIds, mergeSessionViewItems, persistSessionViewItems, restoreSessionViewItems, SessionViewOwner } from './session-view.js';

it.each([false, true])('restores notices before the following input and output (legacy: %s)', async legacy => {
  const messages: KodaXMessage[] = [
    { role: 'user', content: 'Repeat', ...(!legacy ? { inputId: 'first' } : {}) },
    { role: 'assistant', content: 'Earlier answer', ...(!legacy ? { outputId: 'earlier' } : {}) },
    { role: 'user', content: 'Repeat', ...(!legacy ? { inputId: 'second' } : {}) },
    { role: 'assistant', content: 'Current answer', outputId: 'current' },
  ];
  const entries: KodaXSessionEntry[] = messages.map((message, index) => ({
    type: 'message', id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null,
    timestamp: '2026-09-24T00:00:00Z', message,
  }));
  entries.splice(2, 0, { type: 'client_notice', id: 'notice', parentId: 'entry-1',
    timestamp: '2030-01-01T00:00:00Z', source: 'client', content: 'Old notice' });
  const data: KodaXSessionData = { title: 'Notice order', gitRoot: '', messages,
    lineage: { version: 2, activeEntryId: 'entry-3', entries },
    uiHistory: persistSessionViewItems([
      { id: 'notice', type: 'info', text: 'Old notice' },
      { id: 'stale-draft', type: 'assistant', outputId: 'current', outputState: 'draft', text: 'Stale draft' },
    ]),
  };
  const owner = new SessionViewOwner(async () => ({ session: { id: 'session', title: data.title },
    settings: {}, queue: [], interactions: [], runs: [],
    items: restoreSessionViewItems('session', data, structuredClone(messages)),
  }), async () => undefined);
  const views: string[][] = [];
  const observation = await owner.observe('session', view => { views.push(view.items.map(item => item.text)); });
  try {
    expect(views.at(-1)).toEqual(['Repeat', 'Earlier answer', 'Old notice', 'Repeat', 'Current answer']);
    const page = restoreSessionViewItems('session', data, structuredClone(messages.slice(2)));
    expect(page.map(item => item.text)).toEqual(['Old notice', 'Repeat', 'Current answer']);
    expect(page.filter(item => item.id === 'notice')).toHaveLength(1);
    expect(page.filter(item => item.outputId === 'current')).toMatchObject([{ outputState: 'committed' }]);
  } finally { observation.close(); await owner.close(); }
});

it('prefers a proven legacy message reference over a later identical occurrence', () => {
  const earlier: KodaXMessage = { role: 'user', content: 'Repeat' };
  const later: KodaXMessage = { role: 'user', content: 'Repeat' };
  const data: KodaXSessionData = { title: 'Legacy references', gitRoot: '', messages: [earlier, later],
    lineage: { version: 2, activeEntryId: 'second', entries: [
      { type: 'message', id: 'first', parentId: null, timestamp: '2026-09-24T00:00:00Z', message: earlier },
      { type: 'client_notice', id: 'between', parentId: 'first', timestamp: '2026-09-24T00:00:00Z', source: 'client', content: 'Between' },
      { type: 'message', id: 'second', parentId: 'first', timestamp: '2026-09-24T00:00:00Z', message: later },
    ] },
  };
  expect(restoreSessionViewItems('session', data, [earlier]).map(item => item.text)).toEqual(['Repeat', 'Between']);
  data.lineage!.activeEntryId = 'first';
  expect(restoreSessionViewItems('session', data, [structuredClone(earlier)]).map(item => item.text)).toEqual(['Repeat', 'Between']);
});

it('anchors notices between distinct task reports with identical bodies', () => {
  const query: KodaXMessage = { role: 'user', inputId: 'query', content: 'Query' };
  const report = (taskId: string): KodaXMessage => ({ role: 'user', _source: 'agent-completed', _synthetic: true,
    content: `<agent-completed turn_id="${taskId}">same</agent-completed>`,
    _taskResult: { type: 'task_result', source: 'child_task', taskId, status: 'completed', summary: 'same' } });
  const first = report('first'), second = report('second');
  const data: KodaXSessionData = { title: 'Task anchors', gitRoot: '', messages: [query, first, second],
    lineage: { version: 2, activeEntryId: 'second', entries: [
      { type: 'message', id: 'query', parentId: null, timestamp: '2026-10-28T00:00:00Z', message: query },
      { type: 'client_notice', id: 'before', parentId: 'query', timestamp: '2026-10-28T00:00:00Z', source: 'client', content: 'Before' },
      { type: 'message', id: 'first', parentId: 'query', timestamp: '2026-10-28T00:00:00Z', message: first },
      { type: 'client_notice', id: 'between', parentId: 'first', timestamp: '2026-10-28T00:00:00Z', source: 'client', content: 'Between' },
      { type: 'message', id: 'second', parentId: 'first', timestamp: '2026-10-28T00:00:00Z', message: second },
    ] } };
  expect(restoreSessionViewItems('session', data, structuredClone(data.messages)).map(item => item.text))
    .toEqual(['Query', 'Before', 'same', 'Between', 'same']);
});

it('positions a notice before retained tools outside the conversation page by call identity', () => {
  const messages: KodaXMessage[] = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'old', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: 'Old evidence' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'recent', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'recent', content: 'Recent evidence' }] },
  ];
  const data: KodaXSessionData = { title: 'Paged notice', gitRoot: '', messages,
    lineage: { version: 2, activeEntryId: 'entry-3', entries: [
      { type: 'client_notice', id: 'notice', parentId: null, timestamp: '2026-09-24T00:00:00Z', source: 'client', content: 'Before tools' },
      ...messages.map((message, index): KodaXSessionEntry => ({ type: 'message', id: `entry-${index}`,
        parentId: index ? `entry-${index - 1}` : null, timestamp: '2026-09-24T00:00:00Z', message })),
    ] },
    uiHistory: persistSessionViewItems([
      { id: 'old-tool', type: 'tool', text: 'Old evidence', tool: { callId: 'old', name: 'read', status: 'success' } },
      { id: 'recent-tool', type: 'tool', text: 'Recent evidence', tool: { callId: 'recent', name: 'read', status: 'success' } },
    ]),
  };
  expect(restoreSessionViewItems('session', data, structuredClone(messages.slice(2))).map(item => item.text))
    .toEqual(['Before tools', 'Old evidence', 'Recent evidence']);
});

it('keeps retry, recovery, and auto-compact notices before thinking/assistant across live commit, checkpoint pruning, and reopen', async () => {
  const data: KodaXSessionData = {
    title: 'Recovery order',
    gitRoot: '',
    messages: [{ role: 'user', inputId: 'in-1', content: '你好', timestamp: '2026-12-08T07:43:10.000Z' }],
  };
  const views: ClientSessionView[] = [];
  const createOwner = () => new SessionViewOwner(async (_session, _history, _previous, live) => ({
    session: { id: 'session', title: data.title },
    settings: {},
    queue: [],
    interactions: [],
    runs: [],
    items: restoreSessionViewItems('session', data, data.messages, live),
    committedOutputIds: [...committedSessionOutputIds(data)],
  }), async (_session, _runs, items) => {
    const committed = committedSessionOutputIds(data);
    // Mirror sdk-runtime.ts mutateUiHistory: committed outputId drafts are pruned on disk.
    data.uiHistory = persistSessionViewItems(items).filter(item =>
      item.type === 'tool_group' || !item.outputId || !committed.has(item.outputId));
  });

  const owner = createOwner();
  const observation = await owner.observe('session', view => views.push(view));
  try {
    const events = owner.events('session', 'run1', undefined, () => 'in-1');
    events.onCompact?.(20_000);
    events.onOutputSegmentStart?.({ responseId: 'turn-1', outputId: 'out-1', providerRequestId: 'req-1', mode: 'append' });
    events.onProviderRecovery?.({
      stage: 'before_first_delta',
      errorClass: 'request_timeout',
      attempt: 1,
      maxAttempts: 4,
      delayMs: 2_000,
      recoveryAction: 'fresh_connection_retry',
      ladderStep: 1,
      fallbackUsed: false,
    });
    events.onProviderRecovery?.({
      stage: 'mid_stream_text',
      errorClass: 'incomplete_stream',
      attempt: 2,
      maxAttempts: 4,
      delayMs: 0,
      recoveryAction: 'non_streaming_fallback',
      ladderStep: 2,
      fallbackUsed: true,
    });
    events.onOutputSegmentStart?.({ responseId: 'turn-1', outputId: 'out-1', providerRequestId: 'req-2', mode: 'replace' });
    events.onThinkingDelta?.('思考中...', { providerRequestId: 'req-2' });
    events.onTextDelta?.('你好！已就位。', { providerRequestId: 'req-2' });
    events.onOutputNotice?.({ code: 'model_refused' }, { providerRequestId: 'req-2' });
    events.onStreamEnd?.({ providerRequestId: 'req-2' });

    const expectedOrder = [
      'user:你好',
      'info:Context auto-compacted (was ~20k tokens)',
      'info:Provider request timed out · retrying 1/4 in 2s',
      'info:Stream unstable, switching to non-streaming mode',
      'thinking:思考中...',
      'assistant:你好！已就位。',
      'info:[Model] The provider declined to answer.',
    ];
    const format = (view: ClientSessionView | undefined) => view?.items.map(item => `${item.type}:${item.text}`);

    // 1. Live streaming before commit.
    await expect.poll(() => format(views.at(-1))).toEqual(expectedOrder);
    // Internal anchor metadata must never leak onto the public ClientViewItem wire payload.
    for (const item of views.at(-1)!.items) {
      expect('beforeOutputId' in item).toBe(false);
      expect('afterOutputId' in item).toBe(false);
    }

    // 2. Commit assistant message (same ms or slightly after notices) and refresh live view.
    data.messages.push({
      role: 'assistant',
      outputId: 'out-1',
      timestamp: new Date(Date.now() + 50).toISOString(),
      content: [
        { type: 'thinking', thinking: '思考中...' },
        { type: 'text', text: '你好！已就位。' },
      ],
    });
    owner.changed('session', true);
    await expect.poll(() => views.at(-1)?.items.find(item => item.type === 'assistant')?.outputState).toBe('committed');
    expect(format(views.at(-1))).toEqual(expectedOrder);
    for (const item of views.at(-1)!.items) {
      expect('beforeOutputId' in item).toBe(false);
      expect('afterOutputId' in item).toBe(false);
    }

    // 3. Final checkpoint prunes committed outputId drafts from data.uiHistory.
    owner.checkpoint('session');
    await owner.flush('session');
    expect(data.uiHistory?.some(item => 'outputId' in item && item.outputId === 'out-1')).toBe(false);

    // 4. Reopen session from persisted data alone.
    const reopened = createOwner();
    let reopenedView: ClientSessionView | undefined;
    const reopenedObs = await reopened.observe('session', view => { reopenedView = view; });
    try {
      expect(format(reopenedView)).toEqual(expectedOrder);
      for (const item of reopenedView!.items) {
        expect('beforeOutputId' in item).toBe(false);
        expect('afterOutputId' in item).toBe(false);
      }
    } finally {
      reopenedObs.close();
      await reopened.close();
    }
  } finally {
    observation.close();
    await owner.close();
  }
});

it('re-anchors recovery notices before replacement output after a mid-stream partial delta fails and retries with mode replace', async () => {
  const data: KodaXSessionData = {
    title: 'Mid-stream replace recovery',
    gitRoot: '',
    messages: [{ role: 'user', inputId: 'in-1', content: '你好', timestamp: '2026-12-08T07:43:10.000Z' }],
  };
  const views: ClientSessionView[] = [];
  const createOwner = () => new SessionViewOwner(async (_session, _history, _previous, live) => ({
    session: { id: 'session', title: data.title },
    settings: {},
    queue: [],
    interactions: [],
    runs: [],
    items: restoreSessionViewItems('session', data, data.messages, live),
    committedOutputIds: [...committedSessionOutputIds(data)],
  }), async (_session, _runs, items) => {
    const committed = committedSessionOutputIds(data);
    data.uiHistory = persistSessionViewItems(items).filter(item =>
      item.type === 'tool_group' || !item.outputId || !committed.has(item.outputId));
  });

  const owner = createOwner();
  const observation = await owner.observe('session', view => views.push(view));
  try {
    const events = owner.events('session', 'run1', undefined, () => 'in-1');
    // Attempt 1 emits partial thinking + text deltas, then breaks mid-stream.
    events.onOutputSegmentStart?.({ responseId: 'turn-1', outputId: 'out-1', providerRequestId: 'req-1', mode: 'append' });
    events.onThinkingDelta?.('残缺思考...', { providerRequestId: 'req-1' });
    events.onTextDelta?.('残缺回答', { providerRequestId: 'req-1' });
    await expect.poll(() => views.at(-1)?.items.find(item => item.type === 'assistant')?.text).toBe('残缺回答');

    events.onProviderRecovery?.({
      stage: 'mid_stream_text',
      errorClass: 'incomplete_stream',
      attempt: 1,
      maxAttempts: 4,
      delayMs: 2_000,
      recoveryAction: 'fresh_connection_retry',
      ladderStep: 1,
      fallbackUsed: false,
    });

    // Attempt 2 replaces attempt 1 completely, then fails before first byte and switches to non-streaming.
    events.onOutputSegmentStart?.({ responseId: 'turn-1', outputId: 'out-1', providerRequestId: 'req-2', mode: 'replace' });
    events.onProviderRecovery?.({
      stage: 'before_first_delta',
      errorClass: 'incomplete_stream',
      attempt: 2,
      maxAttempts: 4,
      delayMs: 0,
      recoveryAction: 'non_streaming_fallback',
      ladderStep: 2,
      fallbackUsed: true,
    });

    // Attempt 3 succeeds via non-streaming fallback and emits final thinking + text.
    events.onOutputSegmentStart?.({ responseId: 'turn-1', outputId: 'out-1', providerRequestId: 'req-3', mode: 'replace' });
    events.onThinkingDelta?.('完整思考...', { providerRequestId: 'req-3' });
    events.onTextDelta?.('你好！完整回答。', { providerRequestId: 'req-3' });
    events.onStreamEnd?.({ providerRequestId: 'req-3' });

    const expectedOrder = [
      'user:你好',
      'info:Stream interrupted after partial output · retrying 1/4 in 2s',
      'info:Stream unstable, switching to non-streaming mode',
      'thinking:完整思考...',
      'assistant:你好！完整回答。',
    ];
    const format = (view: ClientSessionView | undefined) => view?.items.map(item => `${item.type}:${item.text}`);

    // 1. Live view after replacement must place both recovery notices before the replacement output and bump textRevision.
    await expect.poll(() => format(views.at(-1))).toEqual(expectedOrder);
    expect(views.at(-1)?.items.find(item => item.type === 'assistant')).toMatchObject({
      outputId: 'out-1',
      outputState: 'draft',
      textRevision: 1,
    });
    for (const item of views.at(-1)!.items) {
      expect('beforeOutputId' in item).toBe(false);
      expect('afterOutputId' in item).toBe(false);
    }

    // 2. Commit and refresh live view (same ms timestamp to prove causal anchor, not clock).
    const sameTs = new Date().toISOString();
    data.messages.push({
      role: 'assistant',
      outputId: 'out-1',
      timestamp: sameTs,
      content: [
        { type: 'thinking', thinking: '完整思考...' },
        { type: 'text', text: '你好！完整回答。' },
      ],
    });
    owner.changed('session', true);
    await expect.poll(() => views.at(-1)?.items.find(item => item.type === 'assistant')?.outputState).toBe('committed');
    expect(format(views.at(-1))).toEqual(expectedOrder);

    // 3. Final checkpoint prunes committed drafts; reopening must keep the exact order without leaking internal anchors.
    owner.checkpoint('session');
    await owner.flush('session');
    const reopened = createOwner();
    let reopenedView: ClientSessionView | undefined;
    const reopenedObs = await reopened.observe('session', view => { reopenedView = view; });
    try {
      expect(format(reopenedView)).toEqual(expectedOrder);
      for (const item of reopenedView!.items) {
        expect('beforeOutputId' in item).toBe(false);
        expect('afterOutputId' in item).toBe(false);
      }
    } finally {
      reopenedObs.close();
      await reopened.close();
    }
  } finally {
    observation.close();
    await owner.close();
  }
});

it('positions live notices ahead of committed output in mergeSessionViewItems by causal anchor and timestamp fallback', () => {
  // Without beforeOutputId (e.g. legacy/direct caller): falls back to timestamp within the turn window.
  const byTimestamp = mergeSessionViewItems(
    [
      { id: 'u1', type: 'user', inputId: 'in-1', text: '你好', timestamp: 10_000 },
      { id: 't1', type: 'thinking', outputId: 'out-1', outputState: 'committed', text: '思考中...', timestamp: 20_000 },
      { id: 'a1', type: 'assistant', outputId: 'out-1', outputState: 'committed', text: '回答', timestamp: 20_000 },
    ],
    [
      { id: 'rec1', type: 'info', text: 'retrying 1/4', afterInputId: 'in-1', timestamp: 12_000 },
      { id: 'rec2', type: 'info', text: 'non-streaming', afterInputId: 'in-1', timestamp: 14_000 },
    ],
  );
  expect(byTimestamp.map(item => `${item.type}:${item.text}`)).toEqual([
    'user:你好',
    'info:retrying 1/4',
    'info:non-streaming',
    'thinking:思考中...',
    'assistant:回答',
  ]);

  // With beforeOutputId / afterOutputId: deterministic even without timestamps.
  const byAnchor = mergeSessionViewItems(
    [
      { id: 'u1', type: 'user', inputId: 'in-1', text: '你好' },
      { id: 't1', type: 'thinking', outputId: 'out-1', outputState: 'committed', text: '思考中...' },
      { id: 'a1', type: 'assistant', outputId: 'out-1', outputState: 'committed', text: '回答' },
      { id: 'u2', type: 'user', inputId: 'in-2', text: '下一轮' },
      { id: 'a2', type: 'assistant', outputId: 'out-2', outputState: 'committed', text: '回答2' },
    ],
    [
      { id: 'rec1', type: 'info', text: 'retry-turn-1', afterInputId: 'in-1', beforeOutputId: 'out-1' },
      { id: 'post1', type: 'info', text: 'refused-turn-1', afterInputId: 'in-1', afterOutputId: 'out-1' },
      { id: 'rec2', type: 'info', text: 'retry-turn-2', afterInputId: 'in-2', beforeOutputId: 'out-2' },
    ],
  );
  expect(byAnchor.map(item => `${item.type}:${item.text}`)).toEqual([
    'user:你好',
    'info:retry-turn-1',
    'thinking:思考中...',
    'assistant:回答',
    'info:refused-turn-1',
    'user:下一轮',
    'info:retry-turn-2',
    'assistant:回答2',
  ]);
});

it('strips Host-internal beforeOutputId/afterOutputId anchors in boundViewItem including early return', () => {
  const shortBounded = boundViewItem({
    id: 'notice-1',
    type: 'info',
    text: 'Retrying 1/4',
    afterInputId: 'in-1',
    beforeOutputId: 'out-1',
    afterOutputId: 'out-0',
  });
  expect(shortBounded).not.toHaveProperty('beforeOutputId');
  expect(shortBounded).not.toHaveProperty('afterOutputId');
  expect(shortBounded).toMatchObject({ id: 'notice-1', type: 'info', text: 'Retrying 1/4', afterInputId: 'in-1' });

  const longBounded = boundViewItem({
    id: 'notice-2',
    type: 'info',
    text: 'x'.repeat(20_000),
    beforeOutputId: 'out-2',
    afterOutputId: 'out-1',
  });
  expect(longBounded).not.toHaveProperty('beforeOutputId');
  expect(longBounded).not.toHaveProperty('afterOutputId');
  expect(longBounded.totalTextLength).toBe(20_000);
});
