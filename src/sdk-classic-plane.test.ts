/**
 * The classic console display over the REPL's v2 plane, against a real Host
 * with a scripted model. The classic REPL reaches the Host only through this plane.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { attachClassicPlaneDisplay, runClientPlaneRound } from '@kodax-ai/repl';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { disposeReplHosts, LONG_REPLY, replHost, viewWhere } from '../tests/repl-v2-host.js';
import { createRequestId } from './host-protocol/host-client.js';

afterEach(disposeReplHosts, 60_000);

function assistantText(lines: readonly string[]): string {
  return lines.filter(line => line.startsWith('assistant:')).map(line => line.slice('assistant:'.length)).join('');
}

it('prints a reply longer than the view carries by reading the rest from the Host', async () => {
  const { plane: base, sessionId } = await replHost('answer');
  const plane = { ...base, readItem: vi.fn(base.readItem) };
  const lines: string[] = [];
  const detach = await attachClassicPlaneDisplay(plane, sessionId, { write: line => lines.push(line) });
  try {
    const result = await runClientPlaneRound({ plane, sessionId, prompt: 'Summarize for the console.' });
    expect(result.success).toBe(true);
    await expect.poll(() => assistantText(lines), { timeout: 15_000 }).toBe(LONG_REPLY);
    // The view sends only the end of the reply; the console read the start by its id.
    expect(plane.readItem).toHaveBeenCalled();
    const history = await plane.readHistory!(sessionId);
    const answer = history.items.find(item => item.type === 'assistant')!;
    expect(answer.totalTextLength).toBe(LONG_REPLY.length);
    expect((await plane.readHistoryEntry!(sessionId, answer.id))?.text).toBe(LONG_REPLY);
    // The readline echo shows the user's input; the display never prints it again.
    expect(lines.every(line => !line.startsWith('user:'))).toBe(true);
  } finally {
    detach();
  }
}, 60_000);

it('does not reprint the conversation a display attaches to, and prints only what comes after', async () => {
  const { plane, sessionId } = await replHost('answer');
  const first = await plane.submit({ sessionId, text: 'earlier', inputId: createRequestId() });
  await plane.awaitRun(sessionId, first.runId!);
  await viewWhere(plane, sessionId, view => view.items.some(item => item.type === 'assistant'));

  const lines: string[] = [];
  const views: ClientSessionView[] = [];
  const detach = await attachClassicPlaneDisplay(plane, sessionId, {
    write: line => lines.push(line), onView: view => views.push(view),
  });
  try {
    await expect.poll(() => views.length).toBeGreaterThan(0);
    expect(lines).toEqual([]);
    const result = await runClientPlaneRound({ plane, sessionId, prompt: 'later' });
    expect(result.success).toBe(true);
    await expect.poll(() => assistantText(lines), { timeout: 15_000 }).toBe(LONG_REPLY);
    expect(lines.filter(line => line.startsWith('assistant:'))).toHaveLength(1);
  } finally {
    detach();
  }
}, 60_000);

it('leaves a question to other clients when no dialogs are given', async () => {
  const { plane: base, sessionId } = await replHost('ask');
  const plane = { ...base, respondInteraction: vi.fn(base.respondInteraction) };
  const detach = await attachClassicPlaneDisplay(plane, sessionId, { write: () => undefined });
  try {
    const accepted = await plane.submit({ sessionId, text: 'pick', inputId: createRequestId() });
    const view = await viewWhere(plane, sessionId, current => current.interactions.length > 0);
    // Give the display the same view, then check it answered nothing.
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    expect(plane.respondInteraction).not.toHaveBeenCalled();
    expect(await base.respondInteraction(view.interactions[0]!.requestId, { kind: 'question', answer: 'red' })).toBe(true);
    expect(await plane.awaitRun(sessionId, accepted.runId!)).toMatchObject({ phase: 'completed' });
  } finally {
    detach();
  }
}, 60_000);
