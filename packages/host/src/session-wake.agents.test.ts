import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { createKodaXRuntime } from '../../../tests/runtime-fixture.js';

const CHILD_OBJECTIVE = 'CHILD_OBJECTIVE: report one fact.';
const hasToolResult = (message: KodaXMessage | undefined) => Array.isArray(message?.content)
  && message.content.some(block => block.type === 'tool_result');

/** The root spawns one child, then answers; the child answers once `childHold` settles. */
class SpawnProvider extends KodaXBaseProvider {
  readonly name = 'session-wake-agents-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_SESSION_WAKE_AGENTS_KEY', model: 'session-wake-agents-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const messages = args[0];
    const text = (value: string): KodaXStreamResult =>
      ({ thinkingBlocks: [], toolBlocks: [], textBlocks: [{ type: 'text', text: value }], stopReason: 'end_turn' });
    if (JSON.stringify(messages.find(message => message.role === 'user')?.content).includes('CHILD_OBJECTIVE')) {
      // Like a real Provider, the child's request ends when its signal aborts.
      const signal = args[5];
      await new Promise<void>((resolve, reject) => {
        void childHold?.then(resolve);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return text('child result 42');
    }
    requests.push(structuredClone(messages));
    if (messages.some(message => message.content === 'Start a worker') && !messages.some(hasToolResult)) {
      return { thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id: 'spawn-1',
        name: 'spawn_agent', input: { task_name: 'worker', objective: CHILD_OBJECTIVE } }] };
    }
    if (hasToolResult(messages.filter(message => message._source === undefined).at(-1))) await rootHold;
    return text('ok');
  }
}

let requests: KodaXMessage[][] = [];
let childHold: Promise<void> | undefined;
let rootHold: Promise<void> | undefined;
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-session-wake-agents-'));
  requests = [];
  childHold = undefined;
  rootHold = undefined;
  registerModelProvider('session-wake-agents-test', () => new SpawnProvider());
  vi.stubEnv('KODAX_SESSION_WAKE_AGENTS_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-wake-agents-test' });
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

const sent = (text: string) => requests.some(frame => frame.some(message =>
  message._source === 'session-wake' && typeof message.content === 'string' && message.content.includes(text)));

async function session(): Promise<string> {
  const created = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(created.id, { agentMode: 'ama', permissionMode: 'full-access' });
  return created.id;
}

async function ask(sessionId: string, inputId: string, text: string) {
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId, text });
  return runtime.runs.await(accepted.runId!);
}

async function wakeView(sessionId: string): Promise<ClientSessionView['wake']> {
  let seen: ClientSessionView | undefined;
  const observation = await runtime.sessions.observeView(sessionId, view => { seen = view; });
  observation.close();
  return seen?.wake;
}

const pendingChildren = async (sessionId: string) => (await runtime.agents.tree(sessionId)).activeNonRootTurns;

it('ends the turn without waiting for its child, then starts a turn with the child result', async () => {
  const sessionId = await session();
  let releaseChild!: () => void;
  childHold = new Promise(resolve => { releaseChild = resolve; });
  expect((await ask(sessionId, 'spawn', 'Start a worker')).phase).toBe('completed');
  expect(await pendingChildren(sessionId)).toBe(1);
  releaseChild();
  await expect.poll(() => sent('child result 42'), { timeout: 20_000 }).toBe(true);
  await expect.poll(() => wakeView(sessionId)).toBeUndefined();
  const turns = requests.length;
  // The result was acknowledged: a restart does not deliver it again.
  await runtime.close();
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-wake-agents-test' });
  await runtime.sessions.load(sessionId);
  runtime.runs.wakes!.retry();
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(requests.length).toBe(turns);
  expect(await wakeView(sessionId)).toBeUndefined();
}, 60_000);

it('keeps the child working through a Stop and hands its result to the next input', async () => {
  const sessionId = await session();
  let releaseChild!: () => void;
  let releaseRoot!: () => void;
  childHold = new Promise(resolve => { releaseChild = resolve; });
  rootHold = new Promise(resolve => { releaseRoot = resolve; });
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId: 'spawn', text: 'Start a worker' });
  await expect.poll(() => requests.some(frame => frame.some(hasToolResult)), { timeout: 20_000 }).toBe(true);
  await runtime.runs.abort(accepted.runId!);
  releaseRoot();
  await runtime.runs.await(accepted.runId!);
  expect(await pendingChildren(sessionId)).toBe(1);
  releaseChild();
  await expect.poll(() => wakeView(sessionId), { timeout: 20_000 }).toEqual({ pending: 1, held: { reason: 'stop' } });
  expect(sent('child result 42')).toBe(false);
  await ask(sessionId, 'next', 'what happened?');
  expect(sent('child result 42')).toBe(true);
}, 60_000);
