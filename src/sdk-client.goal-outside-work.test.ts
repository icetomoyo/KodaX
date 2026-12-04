import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';

/** Asks to complete the goal once per input (`completeCallId`), then stops with text. */
class OrchestratorProvider extends KodaXBaseProvider {
  readonly name = 'goal-outside-work-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_GOAL_OUTSIDE_WORK_TEST_KEY', model: 'goal-outside-work-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } },
      }] };
    }
    requests.push(structuredClone(messages));
    const asked = messages.some(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool_result' && block.tool_use_id === completeCallId));
    return asked
      ? { textBlocks: [{ type: 'text', text: 'Waiting for the reports.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }
      : { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
          toolBlocks: [{ type: 'tool_use', id: completeCallId, name: 'update_goal', input: { status: 'complete' } }] };
  }
}

const HELD = 'update_goal: the work you handed out has not reported back.';
let root: string;
let requests: KodaXMessage[][] = [];
let completeCallId = '';
let host: KodaXHost | undefined;
let client: KodaXHostClient<'local'>;
/** The embedder's own record of work it handed out for each Session. */
const pending = new Set<string>();

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-goal-outside-work-')));
  await mkdir(path.join(root, 'project'), { recursive: true });
  requests = [];
  pending.clear();
  registerModelProvider('goal-outside-work-test', () => new OrchestratorProvider());
  vi.stubEnv('KODAX_GOAL_OUTSIDE_WORK_TEST_KEY', 'test-only');
  host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: 'goal-outside-work-test', extensions: [(api) => {
    api.hook('goal:before-continue', ({ sessionId }) => (pending.has(sessionId) ? false : undefined));
    api.hook('tool:before', ({ name, input, sessionId }) => {
      if (name !== 'update_goal' || input.status !== 'complete' || !sessionId || !pending.has(sessionId)) return undefined;
      return HELD;
    });
  }] });
  client = await host.connect({ client: { name: 'goal-outside-work', version: '1.0.0' } });
});

afterEach(async () => {
  await host?.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

const continued = (messages: readonly KodaXMessage[]): boolean => messages.some(message =>
  typeof message.content === 'string' && message.content.startsWith('Continue working toward the active session goal.'));

async function submit(sessionId: string, text: string): Promise<void> {
  const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId, text });
  await client.call('run.wait', { runId: input.runId! });
}

it('waits for work handed out of the Session, then completes the goal once it reported back', async () => {
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: path.join(root, 'project') });
  const sessionId = session.id;
  await client.call('session.goal.create', { requestId: createRequestId(), sessionId, objective: 'Ship the release with the specialists.' });

  // Work is out: completion is held, and the goal does not continue the Run.
  pending.add(sessionId);
  completeCallId = 'complete-1';
  await submit(sessionId, 'Hand the work out.');
  expect(JSON.stringify(requests)).toContain(HELD);
  expect(requests.some(continued)).toBe(false);
  expect((await client.call('session.goal.get', { sessionId })).goal).toMatchObject({ status: 'active' });

  // The reports came back: the next Run may complete the goal.
  pending.delete(sessionId);
  completeCallId = 'complete-2';
  await submit(sessionId, 'The specialists reported back.');
  expect((await client.call('session.goal.get', { sessionId })).goal).toMatchObject({ status: 'complete' });
}, 90_000);
