import { createHash } from 'node:crypto';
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
import { MAX_AUTOMATIC_WAKES, type SessionWake } from './session-wake.js';

class WakeProvider extends KodaXBaseProvider {
  readonly name = 'session-wake-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_SESSION_WAKE_TEST_KEY', model: 'session-wake-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const messages = args[0];
    requests.push(structuredClone(messages));
    await hold;
    if (messages.at(-1)?.content === 'Read the probe') {
      return { thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use',
        toolBlocks: [{ type: 'tool_use', id: 'read-1', name: 'read', input: { path: path.join(homeDir, 'probe.txt') } }] };
    }
    return { thinkingBlocks: [], toolBlocks: [], textBlocks: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
let hold: Promise<void> | undefined;
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-session-wake-'));
  await fs.writeFile(path.join(homeDir, 'probe.txt'), 'probe');
  requests = [];
  hold = undefined;
  registerModelProvider('session-wake-test', () => new WakeProvider());
  vi.stubEnv('KODAX_SESSION_WAKE_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-wake-test' });
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

const wake = (id: string, source: SessionWake['source'], text: string): SessionWake => ({ id, source, text, createdAt: Date.now() });
const wakeRunId = (sessionId: string, id: string) =>
  'run_' + createHash('sha256').update(`session-wake:${sessionId}:${id}`).digest('hex');
const wakes = () => runtime.runs.wakes!;
const asked = (text: string) => requests.some(frame => frame.at(-1)?.content === text);
const sent = (text: string) => requests.some(frame => frame.some(message =>
  message._source === 'session-wake' && typeof message.content === 'string' && message.content.includes(text)));

async function session(): Promise<string> {
  const created = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(created.id, { agentMode: 'sa', permissionMode: 'full-access' });
  return created.id;
}

/** Waits for the turn a wake starts; it starts a moment after the wake arrives. */
async function awaitWake(sessionId: string, id: string) {
  await expect.poll(() => runtime.runs.get(wakeRunId(sessionId, id)).then(() => true, () => false)).toBe(true);
  return runtime.runs.await(wakeRunId(sessionId, id));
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

it('starts a turn for a wake while the Session is idle, once per event', async () => {
  const sessionId = await session();
  await ask(sessionId, 'first', 'hello');
  expect(wakes().add(sessionId, wake('shell-1', 'background_shell', 'Shell job 1 finished.'))).toBe(true);
  expect((await awaitWake(sessionId, 'shell-1')).phase).toBe('completed');
  expect(sent('Shell job 1 finished.')).toBe(true);
  expect(wakes().add(sessionId, wake('shell-1', 'background_shell', 'Shell job 1 finished.'))).toBe(false);
  expect(await wakeView(sessionId)).toBeUndefined();
}, 60_000);

it('lets a running turn take a wake at its next step instead of starting another turn', async () => {
  const sessionId = await session();
  await ask(sessionId, 'first', 'hello');
  let release!: () => void;
  hold = new Promise(resolve => { release = resolve; });
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId: 'probe', text: 'Read the probe' });
  await expect.poll(() => asked('Read the probe')).toBe(true);
  wakes().add(sessionId, wake('agent-1', 'agent', 'Child agent finished.'));
  release();
  expect((await runtime.runs.await(accepted.runId!)).phase).toBe('completed');
  expect(sent('Child agent finished.')).toBe(true);
  await expect(runtime.runs.get(wakeRunId(sessionId, 'agent-1'))).rejects.toThrow();
}, 60_000);

it('holds own background work after a Stop, lets a schedule through, and hands the rest to the next input', async () => {
  const sessionId = await session();
  await ask(sessionId, 'first', 'hello');
  let release!: () => void;
  hold = new Promise(resolve => { release = resolve; });
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId: 'long', text: 'work for a while' });
  await expect.poll(() => asked('work for a while')).toBe(true);
  await runtime.runs.abort(accepted.runId!);
  release();
  await runtime.runs.await(accepted.runId!);
  hold = undefined;
  wakes().add(sessionId, wake('shell-1', 'background_shell', 'Shell job 1 finished.'));
  await expect.poll(() => wakeView(sessionId)).toEqual({ pending: 1, held: { reason: 'stop' } });
  wakes().add(sessionId, wake('tick-1', 'schedule', 'Scheduled check is due.'));
  expect((await awaitWake(sessionId, 'tick-1')).phase).toBe('completed');
  expect(sent('Scheduled check is due.')).toBe(true);
  expect(sent('Shell job 1 finished.')).toBe(false);
  await ask(sessionId, 'next', 'what happened?');
  expect(sent('Shell job 1 finished.')).toBe(true);
  expect(await wakeView(sessionId)).toBeUndefined();
}, 60_000);

it('stops starting turns after the automatic limit until the user speaks', async () => {
  const sessionId = await session();
  await ask(sessionId, 'first', 'hello');
  for (let index = 0; index < MAX_AUTOMATIC_WAKES; index += 1) {
    wakes().add(sessionId, wake(`w${index}`, 'monitor', `Monitor line ${index}.`));
    await awaitWake(sessionId, `w${index}`);
  }
  wakes().add(sessionId, wake('over', 'monitor', 'Monitor line over.'));
  await expect.poll(() => wakeView(sessionId)).toEqual({ pending: 1, held: { reason: 'limit' } });
  expect(sent('Monitor line over.')).toBe(false);
  await ask(sessionId, 'next', 'continue');
  expect(sent('Monitor line over.')).toBe(true);
}, 120_000);

it('waits for the first input of a Session that has never run, and that input carries the wake', async () => {
  const sessionId = await session();
  wakes().add(sessionId, wake('msg-1', 'session_message', 'A message from another Session.'));
  await expect.poll(() => wakeView(sessionId)).toEqual({ pending: 1,
    held: { reason: 'client', waitingFor: 'the first input in this Session' } });
  await ask(sessionId, 'first', 'hello');
  expect(sent('A message from another Session.')).toBe(true);
  expect(await wakeView(sessionId)).toBeUndefined();
}, 60_000);

it('does not deliver a wake again after a restart when its turn already holds it', async () => {
  const sessionId = await session();
  await ask(sessionId, 'first', 'hello');
  const event = wake('shell-1', 'background_shell', 'Shell job 1 finished.');
  wakes().add(sessionId, event);
  await awaitWake(sessionId, 'shell-1');
  await runtime.close();
  const file = (await fs.readdir(homeDir, { recursive: true }))
    .find(name => name.replaceAll('\\', '/').includes('pending-wakes/'));
  expect(file).toBeDefined();
  // As if the Host stopped after the turn saved the wake but before the inbox recorded it.
  await fs.writeFile(path.join(homeDir, file!), JSON.stringify({ wakes: [event], delivered: [], automaticRuns: 0 }));
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-wake-test' });
  const before = requests.length;
  wakes().retry();
  expect(await wakeView(sessionId)).toBeUndefined();
  expect(requests.length).toBe(before);
}, 60_000);
