import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';

/** "List" and "Send <id>: <text>" become tool calls; anything else ends the turn. */
class MessagingProvider extends KodaXBaseProvider {
  readonly name = 'session-message-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_SESSION_MESSAGE_TEST_KEY', model: 'session-message-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const messages = args[0];
    requests.push(structuredClone(messages));
    const last = messages.at(-1);
    const text = typeof last?.content === 'string' ? last.content : '';
    const call = (name: string, input: Record<string, unknown>): KodaXStreamResult => ({
      thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use',
      toolBlocks: [{ type: 'tool_use', id: `call-${requests.length}`, name, input }],
    });
    if (text === 'List') return call('list_sessions', {});
    const send = /^Send (\S+): (.*)$/s.exec(text);
    if (send) return call('send_session_message', { session_id: send[1], message: send[2] });
    return { thinkingBlocks: [], toolBlocks: [], textBlocks: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-session-message-'));
  requests = [];
  registerModelProvider('session-message-test', () => new MessagingProvider());
  vi.stubEnv('KODAX_SESSION_MESSAGE_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-message-test' });
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function session(title: string): Promise<string> {
  const created = await runtime.sessions.create({ title, projectPath: homeDir });
  await runtime.sessions.updateSettings(created.id, { agentMode: 'sa', permissionMode: 'full-access' });
  return created.id;
}

async function ask(sessionId: string, inputId: string, text: string) {
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId, text });
  return runtime.runs.await(accepted.runId!);
}

const toolResults = () => requests.flatMap(frame => frame.flatMap(message => Array.isArray(message.content)
  ? message.content.flatMap(block => block.type === 'tool_result' ? [String(block.content)] : []) : []));

async function view(sessionId: string): Promise<ClientSessionView | undefined> {
  let seen: ClientSessionView | undefined;
  const observation = await runtime.sessions.observeView(sessionId, next => { seen = next; });
  observation.close();
  return seen;
}

const wokenWith = (text: string) => requests.some(frame => frame.some(message =>
  message._source === 'session-wake' && typeof message.content === 'string' && message.content.includes(text)));

it('lists the other Sessions and delivers a message to one, starting a turn there once it has run', async () => {
  const sender = await session('Sender');
  const receiver = await session('Receiver');
  await ask(sender, 'list', 'List');
  expect(toolResults().at(-1)).toMatch(new RegExp(`^${receiver}  idle  "Receiver"`));
  expect(toolResults().at(-1)).not.toContain(sender);

  // A Session nobody has run yet has no way to run a turn, so the message waits for its first input.
  await ask(sender, 'send-1', `Send ${receiver}: the API moved to /v2`);
  expect(toolResults().at(-1)).toMatch(/^Sent msg_\w+ to /);
  await expect.poll(async () => (await view(receiver))?.wake, { timeout: 30_000 })
    .toEqual({ pending: 1, held: { reason: 'client', waitingFor: 'the first input in this Session' } });
  await ask(receiver, 'hello', 'hello');
  expect(wokenWith(`from_session="${sender}">\nthe API moved to /v2\n</session-message>`)).toBe(true);

  await ask(sender, 'send-2', `Send ${receiver}: tests pass on /v2`);
  await expect.poll(() => wokenWith('tests pass on /v2'), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await runtime.runs.list({ sessionId: receiver })).length, { timeout: 30_000 }).toBe(2);
}, 90_000);

it('says why a message cannot be sent', async () => {
  const sender = await session('Sender');
  await ask(sender, 'self', `Send ${sender}: hello`);
  expect(toolResults().at(-1)).toMatch(/^\[Tool Error\] This is the Session itself/);
  await ask(sender, 'missing', 'Send ses_missing: hello');
  expect(toolResults().at(-1)).toMatch(/^\[Tool Error\] There is no Session "ses_missing"/);
}, 90_000);
