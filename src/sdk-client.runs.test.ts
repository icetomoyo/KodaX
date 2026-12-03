import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';

class RunsProvider extends KodaXBaseProvider {
  readonly name = 'product-runs-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_RUNS_TEST_KEY', model: 'product-runs-test', supportsThinking: false,
  };
  constructor(private readonly request: (messages: KodaXMessage[]) => Promise<void>) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    // The memory review after a Run is not a request of the conversation.
    if (!tools.some(tool => tool.name === 'commit_episode_learning_review')) await this.request(messages);
    return {
      textBlocks: [{ type: 'text', text: 'Done.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
    };
  }
}

let root: string;
let release: () => void = () => undefined;
let requests: KodaXMessage[][] = [];
let host: KodaXHost | undefined;
let first: KodaXHostClient<'local'>;
let second: KodaXHostClient<'local'>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-runs-')));
  const firstRequest = new Promise<void>((resolve) => { release = resolve; });
  requests = [];
  registerModelProvider('product-runs-test', () => new RunsProvider(async (messages) => {
    requests.push(structuredClone(messages));
    if (requests.length === 1) await firstRequest;
  }));
  vi.stubEnv('KODAX_PRODUCT_RUNS_TEST_KEY', 'test-only');
  host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: 'product-runs-test' });
  first = await host.connect({ client: { name: 'runs-first', version: '1.0.0' } });
  second = await host.connect({ client: { name: 'runs-second', version: '1.0.0' } });
});

afterEach(async () => {
  release();
  // beforeEach may fail partway; teardown stays safe on partial state.
  await host?.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('reads the same lifecycle facts from both clients and separates stop acceptance from the terminal state', async () => {
  const { session } = await first.call('session.create', { requestId: createRequestId(), projectRoot: root });
  await first.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access' } });
  const { input } = await first.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Start.' });
  const runId = input.runId!;
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);

  const running = (await second.call('run.get', { runId })).run;
  expect(running).toMatchObject({ id: runId, sessionId: session.id, phase: 'running' });
  expect(running.stop).toBeUndefined();
  expect(running.outcome).toBeUndefined();

  await first.call('run.stop', { requestId: createRequestId(), runId });
  // Acceptance is not the terminal fact: the executor still hangs here.
  const afterStop = (await second.call('run.get', { runId })).run;
  expect(afterStop.stop).toEqual({ requestedAt: expect.any(Number), confirmed: false });
  // Until the executor confirms it stopped, the Host cannot tell how the Run ended.
  expect(afterStop.outcome).toMatchObject({ status: 'unknown', effects: 'unknown' });

  release();
  const terminal = (await second.call('run.wait', { runId })).run;
  expect(terminal.stop).toEqual({ requestedAt: afterStop.stop!.requestedAt, confirmed: true });
  expect(terminal.outcome).toBeDefined();
  expect((await first.call('run.get', { runId })).run).toMatchObject({ stop: { confirmed: true }, outcome: terminal.outcome });

  // A repeated stop creates no new work; a missing Run is an explicit error.
  await expect(second.call('run.stop', { requestId: createRequestId(), runId })).resolves.toEqual({});
  await expect(first.call('run.get', { runId: 'run_nonexistent' })).rejects.toMatchObject({ kodaxCode: 'not_found' });
  expect(requests).toHaveLength(1);
});
