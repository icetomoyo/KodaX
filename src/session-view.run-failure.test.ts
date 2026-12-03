import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, type KodaXStreamResult } from '@kodax-ai/llm';
import { LEARNING_REVIEW_TOOL, awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createRequestId, type HostSessionView, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';

type View = HostSessionView<'local'>;

it('records a provider failure as a retained error item after its input, without the CLI continue prompt', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kodax-run-failure-view-')));
  let rejectKey = true;
  class Provider extends KodaXBaseProvider {
    readonly name = 'failure-view'; readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_FAILURE_VIEW_KEY', model: 'fixture', supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      if (rejectKey && !args[1].some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) {
        // Through withRateLimit, as built-in HTTP providers do, so the SDK error gains its HTTP facts.
        return this.withRateLimit(async () => {
          throw Object.assign(new Error('401 invalid x-api-key sk-secret-value'), { status: 401 });
        });
      }
      return { textBlocks: [{ type: 'text', text: 'Answered.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  const unregister = registerModelProvider('failure-view', () => new Provider());
  vi.stubEnv('KODAX_FAILURE_VIEW_KEY', 'fixture');
  const options = { home: join(root, 'home'), defaultProvider: 'failure-view' };
  const connect = async (host: KodaXHost): Promise<KodaXHostClient<'local'>> =>
    host.connect({ client: { name: 'run-failure-test', version: '1.0.0' } });
  let host = await createKodaXHost(options);
  try {
    let client = await connect(host);
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
    const views: View[] = [];
    let observation = await client.observeSession(session.id, { onView: view => { views.push(view); } });
    const ask = async (text: string) => {
      const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text });
      return (await client.call('run.wait', { runId: input.runId! })).run;
    };
    const failed = await ask('First question.');
    expect(failed.outcome).toMatchObject({ status: 'failed', failure: { kind: 'auth', httpStatus: 401 } });
    const safeMessage = failed.outcome!.failure!.safeMessage;
    expect(safeMessage).not.toContain('sk-secret-value');
    const failure = (items: View['items']) => items.filter(item => item.type === 'error');
    await expect.poll(() => failure(views.at(-1)!.items)).toMatchObject([
      { type: 'error', text: safeMessage, runId: failed.id },
    ]);
    expect(views.at(-1)!.items.some(item => item.text.includes('continue'))).toBe(false);

    rejectKey = false;
    expect((await ask('Second question.')).outcome?.status).toBe('completed');
    // The error stays where it happened: after its input, before the next one.
    await expect.poll(() => views.at(-1)!.items.map(item => item.type === 'error' ? 'error' : item.text)).toEqual([
      'First question.', 'error', 'Second question.', 'Answered.',
    ]);
    observation.close();

    await host.close();
    host = await createKodaXHost(options);
    client = await connect(host);
    const reopened: View[] = [];
    observation = await client.observeSession(session.id, { onView: view => { reopened.push(view); } });
    expect(reopened[0]!.items.map(item => item.type === 'error' ? `error:${item.text}:${item.runId}` : item.text)).toEqual([
      'First question.', `error:${safeMessage}:${failed.id}`, 'Second question.', 'Answered.',
    ]);
    expect(JSON.stringify(reopened[0]!.items)).not.toContain('sk-secret-value');
    const history = await client.call('history.read', { sessionId: session.id });
    expect(JSON.stringify(history.items)).not.toContain('sk-secret-value');
    observation.close();
  } finally {
    await host.close(); await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
