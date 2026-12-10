import { afterEach, expect, it, vi } from 'vitest';
import type { KodaXSessionData } from '@kodax-ai/agent';
import type { ClientSessionView, ClientViewItem } from '@kodax-ai/coding/client-contract';
import { SessionViewOwner, persistSessionViewItems, restoreSessionViewItems } from './session-view.js';

afterEach(() => { vi.restoreAllMocks(); });

function clock(start: number): { set: (ms: number) => void } {
  let now = start;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return { set: (ms) => { now = ms; } };
}

const thinkingOf = (views: readonly ClientSessionView[]): ClientViewItem | undefined =>
  views.at(-1)?.items.find(item => item.type === 'thinking');

it('marks when thinking ends and keeps that span after the output is saved', async () => {
  const time = clock(10_000);
  const data: KodaXSessionData = { title: 'Thinking time', gitRoot: '', messages: [
    { role: 'user', inputId: 'input', content: 'query' },
  ] };
  const views: ClientSessionView[] = [];
  const owner = new SessionViewOwner(async (_session, _history, _previous, live) => ({
    session: { id: 'session', title: data.title }, settings: {}, queue: [], interactions: [], runs: [],
    items: restoreSessionViewItems('session', data, data.messages, live),
    committedOutputIds: data.messages.flatMap(message => message.outputId ? [message.outputId] : []),
  }), async (_session, _runs, items) => { data.uiHistory = persistSessionViewItems(items); });
  const observation = await owner.observe('session', view => views.push(view));
  try {
    const events = owner.events('session', 'run', undefined, () => 'input');
    events.onOutputSegmentStart?.({ responseId: 'turn', outputId: 'output', providerRequestId: 'request', mode: 'append' });
    events.onThinkingDelta?.('Plan', { providerRequestId: 'request' });
    time.set(11_000);
    events.onThinkingDelta?.(' the work', { providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.text).toBe('Plan the work');
    expect(thinkingOf(views)).toMatchObject({ timestamp: 10_000 });
    expect(thinkingOf(views)?.endedAt).toBeUndefined();

    time.set(12_100);
    events.onTextDelta?.('Answer', { providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.endedAt).toBe(12_100);

    time.set(20_000);
    data.messages.push({ role: 'assistant', outputId: 'output', timestamp: new Date(20_000).toISOString(),
      content: [{ type: 'thinking', thinking: 'Plan the work' }, { type: 'text', text: 'Answer' }] });
    owner.changed('session', true);
    await expect.poll(() => thinkingOf(views)?.outputState).toBe('committed');
    expect(thinkingOf(views)).toMatchObject({ timestamp: 10_000, endedAt: 12_100 });

    data.messages.push({ role: 'user', inputId: 'next', content: 'next query' });
    owner.changed('session', true);
    await expect.poll(() => views.at(-1)?.items.some(item => item.inputId === 'next')).toBe(true);
    expect(thinkingOf(views)).toMatchObject({ timestamp: 10_000, endedAt: 12_100 });
  } finally { observation.close(); await owner.close(); }
});

it('ends thinking on a tool call, and again when thinking resumes in the same output', async () => {
  const time = clock(1_000);
  const views: ClientSessionView[] = [];
  const owner = new SessionViewOwner(async () => ({ session: { id: 'session', title: 'Tools' },
    settings: {}, items: [], queue: [], interactions: [], runs: [{ runId: 'run', phase: 'running', provider: 'test' }] }),
  async () => undefined);
  const observation = await owner.observe('session', view => views.push(view));
  try {
    const events = owner.events('session', 'run');
    events.onOutputSegmentStart?.({ responseId: 'turn', outputId: 'output', providerRequestId: 'request', mode: 'append' });
    events.onThinkingDelta?.('Look first', { providerRequestId: 'request' });
    time.set(1_400);
    events.onToolUseStart?.({ id: 'call', name: 'read', input: { path: 'a.ts' } }, { providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.endedAt).toBe(1_400);

    time.set(2_000);
    events.onThinkingDelta?.(' then decide', { providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.endedAt).toBeUndefined();
    time.set(2_500);
    events.onStreamEnd?.({ providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.endedAt).toBe(2_500);
    expect(thinkingOf(views)?.timestamp).toBe(1_000);
  } finally { observation.close(); await owner.close(); }
});

it('marks the end of thinking that arrives without an output identity', async () => {
  const time = clock(5_000);
  const views: ClientSessionView[] = [];
  const owner = new SessionViewOwner(async () => ({ session: { id: 'session', title: 'Legacy' },
    settings: {}, items: [], queue: [], interactions: [], runs: [{ runId: 'run', phase: 'running', provider: 'test' }] }),
  async () => undefined);
  const observation = await owner.observe('session', view => views.push(view));
  try {
    const events = owner.events('session', 'run');
    events.onOutputSegmentStart?.({ responseId: 'turn', providerRequestId: 'request', mode: 'append' });
    events.onThinkingDelta?.('Reason', { providerRequestId: 'request' });
    time.set(5_800);
    events.onThinkingEnd?.('Reason', { providerRequestId: 'request' });
    await expect.poll(() => thinkingOf(views)?.endedAt).toBe(5_800);
    expect(thinkingOf(views)?.timestamp).toBe(5_000);
  } finally { observation.close(); await owner.close(); }
});
