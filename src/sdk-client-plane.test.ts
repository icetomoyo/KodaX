/**
 * The Ink client-plane round trip over the REPL's v2 plane: submit through the
 * Host, watch the Session view, await the outcome, stop and queue follow-ups.
 */
import { afterEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXProviderStreamOptions,
  type KodaXStreamResult,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { runClientPlaneRound } from '@kodax-ai/repl';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { disposeReplHosts, replHost } from '../tests/repl-v2-host.js';
import { changedClientSessionSettings, clientSessionSettings } from '../packages/repl/src/ui/client-session-settings.js';

const PROBE = 't17-probe';
let unregister: (() => void) | undefined;
afterEach(async () => {
  unregister?.();
  unregister = undefined;
  await disposeReplHosts();
}, 60_000);

class ProbeProvider extends KodaXBaseProvider {
  readonly name = PROBE;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_T17_KEY', model: PROBE, supportsThinking: false,
  };
  constructor(private readonly finish: (resolve: (result: KodaXStreamResult) => void) => void) {
    super();
  }
  async stream(
    _messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    _system: string,
    _reasoning?: boolean,
    streamOptions?: KodaXProviderStreamOptions,
  ): Promise<KodaXStreamResult> {
    // Episode learning is a separate background role, not another user round.
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'fixture-learning-review', name: 'commit_episode_learning_review',
        input: { memoryPlan: { actions: [], warnings: [] } },
      }] };
    }
    return new Promise<KodaXStreamResult>((resolve) => this.finish((result) => {
      // Real providers stream text through the callbacks before resolving; the view keys on these deltas.
      for (const block of result.textBlocks) {
        if (block.type === 'text') streamOptions?.onTextDelta?.(block.text);
      }
      resolve(result);
    }));
  }
}

const answer = (text: string): KodaXStreamResult => ({
  textBlocks: [{ type: 'text', text }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
});

/** A Host whose Session talks to the probe, which hands each request to `onRequest`. */
async function probeHost(onRequest: (resolve: (result: KodaXStreamResult) => void) => void) {
  vi.stubEnv('KODAX_T17_KEY', 'test-key');
  unregister = registerModelProvider(PROBE, () => new ProbeProvider(onRequest));
  const host = await replHost('answer');
  const settings = async () => (await host.client.call('session.settings.get', { sessionId: host.sessionId })).settings;
  return { ...host, settings };
}

it('runs one round over the client plane with view-driven display', async () => {
  let releaseStream: ((result: KodaXStreamResult) => void) | undefined;
  const { client, plane, sessionId, settings } = await probeHost((resolve) => { releaseStream = resolve; });
  // thinking, reasoningMode and agentMode are v1 settings v2 retired; the plane leaves them out.
  await plane.updateSettings?.(sessionId, clientSessionSettings({
    provider: PROBE, model: 't17-selected', agentMode: 'ama',
    permissionMode: 'accept-edits', thinking: false, reasoningMode: 'off',
  }, 7));
  expect(await settings()).toMatchObject({
    provider: PROBE, model: 't17-selected', permissionMode: 'accept-edits', maxIter: 7,
  });

  // The display subscription sees the live view before the run starts.
  const views: ClientSessionView[] = [];
  const close = await plane.observe(sessionId, (view) => views.push(view));
  try {
    let roundError: unknown;
    const roundPromise = runClientPlaneRound({ plane, sessionId, prompt: 'Summarize the repository.' })
      .catch((error: unknown) => { roundError = error; throw error; });

    // The user input and the live run appear in the view while the provider works.
    await expect.poll(() => views.some((view) =>
      view.items.some((item) => item.type === 'user' && item.text.includes('Summarize the repository.'))
      && view.runs.some((run) => run.phase === 'running')), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => releaseStream !== undefined || roundError !== undefined, { timeout: 15_000 }).toBe(true);
    if (roundError !== undefined) throw roundError instanceof Error ? roundError : new Error(String(roundError));
    releaseStream!(answer('Repository summary.'));
    const result = await roundPromise;
    // The v2 Host keeps the conversation; the REPL redraws the reply from the view.
    expect(result.success).toBe(true);

    // A second client changes the model. A local permission switch writes only
    // permissionMode, preserving that independent Host-owned model selection.
    await client.call('session.settings.update', { requestId: 'other-client-model', sessionId, patch: { model: 'external-model' } });
    await plane.updateSettings?.(sessionId, changedClientSessionSettings(
      { model: 't17-selected', permissionMode: 'accept-edits' },
      { model: 't17-selected', permissionMode: 'plan' },
    ));
    expect(await settings()).toMatchObject({ model: 'external-model', permissionMode: 'plan' });
    // An explicit selection of the locally displayed model still reaches the
    // Host when another client changed its value after the local snapshot.
    await plane.updateSettings?.(sessionId, changedClientSessionSettings(
      { model: 't17-selected', permissionMode: 'plan' },
      { model: 't17-selected', permissionMode: 'plan' },
      ['model'],
    ));
    expect(await settings()).toMatchObject({ model: 't17-selected', permissionMode: 'plan' });

    // The assistant answer lands in the view for every client.
    await expect.poll(() => views.some((view) =>
      view.items.some((item) => item.type === 'assistant' && item.text.includes('Repository summary.'))),
    { timeout: 15_000 }).toBe(true);
  } finally {
    close();
  }
}, 60_000);

it('stops a client-plane round with a receipt and maps it to the interrupted result', async () => {
  const { client, plane, sessionId } = await probeHost(() => undefined);
  await plane.updateSettings?.(sessionId, { provider: PROBE, permissionMode: 'full-access' });
  const controller = new AbortController();
  const stop = vi.spyOn(plane, 'stop');
  const roundPromise = runClientPlaneRound({ plane, sessionId, prompt: 'Long analysis.', abortSignal: controller.signal });
  // Esc: the abort signal must translate into a Host stop request.
  let runId: string | undefined;
  await expect.poll(async () => {
    runId = await plane.activeRun(sessionId);
    return runId;
  }, { timeout: 15_000 }).toBeDefined();
  controller.abort();
  expect(await roundPromise).toMatchObject({ success: false, interrupted: true, sessionId });
  expect(stop).toHaveBeenCalledWith(runId);
  const { run } = await client.call('run.get', { runId: runId! });
  expect(run.stop).toMatchObject({ confirmed: true });
  expect(['cancelled', 'interrupted']).toContain(run.outcome?.status);
}, 60_000);

it('queues a follow-up Host-side and rides the Run that takes it to its result', async () => {
  const resolvers: ((result: KodaXStreamResult) => void)[] = [];
  const { client, plane, sessionId } = await probeHost((resolve) => { resolvers.push(resolve); });
  await plane.updateSettings?.(sessionId, { provider: PROBE, permissionMode: 'full-access' });
  const views: ClientSessionView[] = [];
  const close = await plane.observe(sessionId, (view) => views.push(view));
  try {
    let settled = false;
    const roundPromise = runClientPlaneRound({ plane, sessionId, prompt: 'First.' })
      .finally(() => { settled = true; });
    // Wait until the run has reached the provider, then queue a follow-up.
    await expect.poll(() => resolvers.length, { timeout: 15_000 }).toBe(1);
    const runId = await plane.activeRun(sessionId);
    const queued = await plane.submit({ sessionId, text: 'Follow-up.', inputId: 'ink-followup', delivery: 'after_turn' });
    expect(queued).toEqual({ state: 'queued' });
    // The queued input is visible to every observer before delivery.
    await expect.poll(() => views.some((view) => view.queue.some((entry) => entry.inputId === 'ink-followup')),
      { timeout: 15_000 }).toBe(true);

    resolvers[0]!(answer('First answer.'));
    // The Host delivers the queued text as the next turn of the same Run, so the round is not over yet.
    await expect.poll(() => resolvers.length, { timeout: 15_000 }).toBe(2);
    expect(settled).toBe(false);
    expect((await client.call('input.get', { sessionId, inputId: 'ink-followup' })).input)
      .toMatchObject({ state: 'submitted', runId });
    resolvers[1]!(answer('Second answer.'));
    const result = await roundPromise;
    expect(result.success).toBe(true);
    expect((await client.call('run.get', { runId: runId! })).run.outcome?.status).toBe('completed');
    await expect.poll(() => views.some((view) =>
      view.items.some((item) => item.type === 'assistant' && item.text.includes('Second answer.'))),
    { timeout: 15_000 }).toBe(true);
  } finally {
    close();
  }
}, 90_000);
