import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { LEARNING_REVIEW_TOOL, awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type HostSessionView, type KodaXHostClient } from './host-protocol/host-client.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';

class QueueProvider extends KodaXBaseProvider {
  readonly name = 'product-queue-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_QUEUE_TEST_KEY', model: 'product-queue-test', supportsThinking: false,
  };
  constructor(private readonly request: (messages: KodaXMessage[]) => Promise<void>) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    // Background Memory review is a separate request, not a queued input.
    if (args[1].some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return {
      textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: LEARNING_REVIEW_TOOL.name,
        input: { memoryPlan: { actions: [], warnings: [] } },
      }],
    };
    requestModels.push(args[4]?.modelOverride);
    // AMA may carry prepared Skill context in messages instead of the system prompt.
    requestSystems.push(`${args[2]}\n${JSON.stringify(args[0])}`);
    await this.request(args[0]);
    return {
      textBlocks: [{ type: 'text', text: 'This batch completed.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
    };
  }
}

let homeDir: string;
let release: () => void = () => undefined;
let requests: KodaXMessage[][] = [];
let requestModels: (string | undefined)[] = [];
let requestSystems: string[] = [];
let onRequest: () => void = () => undefined;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
let clients: KodaXHostClient<'local'>[] = [];

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-queue-'));
  const firstRequest = new Promise<void>((resolve) => { release = resolve; });
  requests = [];
  requestModels = [];
  requestSystems = [];
  onRequest = () => undefined;
  registerModelProvider('product-queue-test', () => new QueueProvider(async (messages) => {
    requests.push(structuredClone(messages));
    if (requests.length === 1) await firstRequest;
    await onRequest();
  }));
  vi.stubEnv('KODAX_PRODUCT_QUEUE_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'product-queue-test' });
});

afterEach(async () => {
  release();
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  await host?.close();
  host = undefined;
  await runtime.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Two v2 clients of one Host serving `runtime`: what each client sees of the shared queue is the subject. */
async function connectTwoClients(): Promise<[KodaXHostClient<'local'>, KodaXHostClient<'local'>]> {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated queue Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-queue-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const first = await connectTestHost(host, paths);
  clients.push(first);
  const second = await connectTestHost(host, paths);
  clients.push(second);
  return [first, second];
}

it('shares queued input, atomically withdraws exact input, and delivers the remaining batch in the next request', async () => {
  const [first, second] = await connectTwoClients();
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', model: 'queue-model-a' });
  const views: HostSessionView<'local'>[] = [];
  const observation = await second.observeSession(session.id, { onView: (view) => views.push(view) });
  const readInput = async (inputId: string) => (await second.call('input.get', { sessionId: session.id, inputId })).input;
  const withdraw = (client: KodaXHostClient<'local'>, inputId: string) =>
    client.call('input.withdraw', { requestId: createRequestId(), sessionId: session.id, inputId });
  try {
    const active = (await first.call('input.submit', { requestId: 'initial', sessionId: session.id, text: 'Start.' })).input;
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
    const removed = { sessionId: session.id, requestId: 'withdraw-me', text: 'Never deliver this.', delivery: 'after_turn' as const };
    const queued = (await first.call('input.submit', removed)).input;
    expect(queued.state).toBe('queued');
    expect((await second.call('input.submit', removed)).input).toEqual(queued);
    await first.call('input.submit', { ...removed, requestId: 'second', text: 'Second instruction.' });
    await second.call('input.submit', { ...removed, requestId: 'third', text: 'Third instruction.' });
    await expect.poll(() => views.at(-1)?.queue.map((item) => item.id))
      .toEqual(['withdraw-me', 'second', 'third']);
    // Both local clients act for the person this Host belongs to, so either may take the input back.
    const withdrawn = (await withdraw(second, removed.requestId)).input;
    expect(withdrawn).toMatchObject({ id: removed.requestId, text: removed.text });
    expect((await withdraw(first, removed.requestId)).input).toEqual(withdrawn);
    expect((await first.call('input.submit', removed)).input).toMatchObject({ state: 'withdrawn' });
    await first.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { model: 'queue-model-b' } });
    expect(requestModels).toEqual(['queue-model-a']);
    release();
    await runtime.runs.await(active.runId!);
    // The other principal starts a separate Run after the current one settles.
    // Wait for that Run's identity and outcome, not a one-second scheduling race.
    await expect.poll(async () => (await readInput('third')).runId, { timeout: 15_000 }).toBeTruthy();
    const third = await readInput('third');
    expect((await second.call('run.wait', { runId: third.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(requests).toHaveLength(3);
    expect(requestModels).toEqual(['queue-model-a', 'queue-model-b', 'queue-model-b']);
    await expect.poll(() => views.at(-1)?.queue.length).toBe(0);
    const delivered = requests[1]!.filter(message => message.role === 'user'
      && (message.inputId === 'second' || message.inputId === 'third'));
    expect(delivered.map(message => ({ inputId: message.inputId, content: message.content }))).toEqual([
      { inputId: 'second', content: 'Second instruction.' },
    ]);
    expect(requests[2]!.filter(message => message.inputId === 'third').map(message => message.content)).toEqual(['Third instruction.']);
    expect(JSON.stringify(requests)).not.toContain(removed.text);
    const consumed = (await first.call('input.get', { sessionId: session.id, inputId: 'second' })).input;
    expect(consumed).toMatchObject({ state: 'submitted', runId: active.runId });
    const foreign = await readInput('third');
    expect(foreign).toMatchObject({ state: 'submitted' });
    expect(foreign.runId).not.toBe(active.runId);
    await runtime.runs.await(consumed.runId!);
    await expect(withdraw(second, 'third')).rejects.toMatchObject({ kodaxCode: 'conflict' });
  } finally {
    release();
    observation.close();
  }
});

it.each(['after_turn', 'redirect'] as const)('prepares a mid-text Skill on %s consumption, just like idle input', async (delivery) => {
  const skillDir = path.join(homeDir, '.kodax', 'skills', 'probecontext');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), [
    '---', 'name: probecontext', 'description: Report current context', 'model: skill-model',
    'hooks:', '  SessionStart:', '    - command: echo started>> skill-hooks.txt',
    '---', 'Trusted Skill context:', 'Arguments: $ARGUMENTS', process.platform === 'win32' ? '!`type skill-state.txt`' : '!`cat skill-state.txt`',
  ].join('\n'));
  await writeFile(path.join(homeDir, 'skill-state.txt'), 'BEFORE-QUEUE');
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', model: 'plain-model' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const text = 'Please /not-a-skill then use /probecontext now /unknown-argument and keep this.';
  await expect(runtime.runs.acceptInput({ sessionId: session.id, inputId: 'multiple-skills',
    text: 'Use /probecontext and /probecontext again.', delivery,
    ...(delivery === 'redirect' ? { targetRunId: active.runId } : {}) }))
    .rejects.toMatchObject({ code: 'conflict' });
  expect(await runtime.runs.getInput(session.id, 'multiple-skills')).toBeNull();
  expect((await runtime.runs.get(active.runId!)).stop).toBeUndefined();
  expect(await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'queued-skill', text, delivery,
    ...(delivery === 'redirect' ? { targetRunId: active.runId } : {}) }))
    .toMatchObject({ state: 'queued' });
  await expect(readFile(path.join(homeDir, 'skill-hooks.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(path.join(homeDir, 'skill-state.txt'), 'AT-CONSUMPTION');
  release();
  await runtime.runs.await(active.runId!);
  await expect.poll(async () => (await runtime.runs.getInput(session.id, 'queued-skill'))?.state,
    { timeout: 15_000 }).toBe('submitted');
  const queued = await runtime.runs.getInput(session.id, 'queued-skill');
  await runtime.runs.await(queued!.runId!);
  expect(queued!.runId).not.toBe(active.runId);
  expect(requestModels.at(-1)).toBe('skill-model');
  expect(requestSystems.at(-1)).toContain('AT-CONSUMPTION');
  expect(requestSystems.at(-1)).toContain('Arguments: now /unknown-argument and keep this.');
  expect(requestSystems.at(-1)).not.toContain('BEFORE-QUEUE');
  expect((await readFile(path.join(homeDir, 'skill-hooks.txt'), 'utf8')).trim()).toBe('started');
  const direct = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'idle-skill', text });
  await runtime.runs.await(direct.runId!);
  expect(requestModels.at(-1)).toBe('skill-model');
  expect(requestSystems.at(-1)).toContain('AT-CONSUMPTION');
  expect(requestSystems.at(-1)).toContain('Arguments: now /unknown-argument and keep this.');
  expect((await readFile(path.join(homeDir, 'skill-hooks.txt'), 'utf8')).trim().split(/\r?\n/)).toEqual(['started', 'started']);
}, 60_000);

it('keeps unknown slash tokens, paths and URLs in the ordinary text batch', async () => {
  // Input of another principal waits for the active Run and then starts its
  // own batch; only a client connection carries a principal, so the inputs go
  // through two Host clients and the result is read from the engine.
  const [first, second] = await connectTwoClients();
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = (await first.call('input.submit', { requestId: 'initial', sessionId: session.id, text: 'Start.' })).input;
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const text = 'Inspect /src/file.ts and https://example.com/a/b with /not-a-skill.';
  for (const [inputId, content] of [['slash', text], ['plain', 'Continue normally.']] as const) {
    await second.call('input.submit', { requestId: inputId, sessionId: session.id, text: content, delivery: 'after_turn' });
  }
  release();
  await runtime.runs.await(active.runId!);
  await expect.poll(async () => (await runtime.runs.getInput(session.id, 'slash'))?.runId).toBeTruthy();
  const consumed = await runtime.runs.getInput(session.id, 'slash');
  expect(consumed!.runId).not.toBe(active.runId);
  await runtime.runs.await(consumed!.runId!);
  expect(await runtime.runs.getInput(session.id, 'plain')).toMatchObject({ state: 'submitted', runId: consumed!.runId });
  expect(requests[1]?.filter(message => message.inputId === 'slash' || message.inputId === 'plain')
    .map(message => message.content)).toEqual([`${text}\n\n---\n\nContinue normally.`]);
  // The merged message names every input it consumed, so a client can retire each one.
  let view: ClientSessionView | undefined;
  const observation = await runtime.sessions.observeView(session.id, (next) => { view = next; });
  try {
    expect(view?.items.filter(item => item.type === 'user').map(item => [item.inputId, item.inputIds]))
      .toEqual([['initial', undefined], ['slash', ['slash', 'plain']]]);
  } finally { observation.close(); }
});

it('bounds queue previews and capacity while each client of the same person retrieves the complete withdrawal', async () => {
  const [first, second] = await connectTwoClients();
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = (await first.call('input.submit', { requestId: 'initial', sessionId: session.id, text: 'Start.' })).input;
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const fullText = 'Large pasted instruction. '.repeat(40_000);
  const input = { sessionId: session.id, requestId: 'large', text: fullText, delivery: 'after_turn' as const };
  const withdraw = (client: KodaXHostClient<'local'>, inputId: string) =>
    client.call('input.withdraw', { requestId: createRequestId(), sessionId: session.id, inputId });
  await first.call('input.submit', input);
  for (let i = 1; i < 5; i += 1) await first.call('input.submit', { ...input, requestId: `queued-${i}`, text: `Instruction ${i}.` });
  await expect(second.call('input.submit', { ...input, requestId: 'overflow' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
  await expect(first.call('input.get', { sessionId: session.id, inputId: 'overflow' })).rejects.toMatchObject({ kodaxCode: 'not_found' });
  const views: HostSessionView<'local'>[] = [];
  const observation = await second.observeSession(session.id, { onView: (view) => views.push(view) });
  try {
    expect(views[0]!.queue[0]!.text.length).toBeLessThan(100);
    await expect(second.call('input.submit', { ...input, delivery: 'immediate' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    const attempts = await Promise.allSettled([withdraw(first, 'large'), withdraw(second, 'large')]);
    expect(attempts.map((result) => result.status === 'fulfilled' ? result.value.input.text : result.reason)).toEqual([fullText, fullText]);
    for (let i = 1; i < 5; i += 1) await withdraw(first, `queued-${i}`);
    release();
    await runtime.runs.await(active.runId!);
    expect(requests).toHaveLength(1);
  } finally { observation.close(); }
});

it.each(['stop', 'failure'] as const)('retains undelivered text and starts no remaining work after %s', async (ending) => {
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const queued = { sessionId: session.id, inputId: 'not-delivered', text: 'Keep this for editing.', delivery: 'after_turn' as const };
  await runtime.runs.acceptInput(queued);
  if (ending === 'stop') await runtime.runs.abort(active.runId!);
  else onRequest = () => { throw new Error('Injected terminal Provider failure.'); };
  release();
  const result = await runtime.runs.await(active.runId!);
  if (ending === 'stop') expect(result.stop?.requestedAt).toEqual(expect.any(String));
  else expect(result.phase).not.toBe('completed');
  expect(await runtime.runs.getInput(session.id, queued.inputId)).toMatchObject({ state: 'queued' });
  expect(await runtime.runs.withdrawInput(session.id, queued.inputId)).toMatchObject({ text: queued.text });
  expect(requests).toHaveLength(1);
});

it('keeps queued Skill raw text as its own batch and merges only the plain text around it', async () => {
  const skillDir = path.join(homeDir, '.kodax', 'skills', 'review');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: review\ndescription: Review changes\n---\nReview the requested diff.');
  // Another principal's inputs wait for the active Run and then form batches,
  // which is where a merge could span the Skill; see the slash-token test.
  const [first, second] = await connectTwoClients();
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = (await first.call('input.submit', { requestId: 'initial', sessionId: session.id, text: 'Start.' })).input;
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const queued = { sessionId: session.id, delivery: 'after_turn' as const };
  await second.call('input.submit', { ...queued, requestId: 'plain-a', text: 'Plain A.' });
  await second.call('input.submit', { ...queued, requestId: 'skill-run', text: '/review Check this diff.' });
  await second.call('input.submit', { ...queued, requestId: 'plain-b', text: 'Plain B.' });
  release();
  await runtime.runs.await(active.runId!);
  const awaitSubmittedRun = async (inputId: string): Promise<string> => {
    let runId: string | undefined;
    await expect.poll(async () => {
      const accepted = await runtime.runs.getInput(session.id, inputId);
      runId = accepted?.runId;
      return accepted?.state ?? 'missing';
    }).toBe('submitted');
    return runId!;
  };
  for (const inputId of ['plain-a', 'skill-run', 'plain-b']) {
    await runtime.runs.await(await awaitSubmittedRun(inputId));
  }
  // Learning review may issue its own Provider call; identify each queued
  // input by its canonical inputId instead of request positions.
  const ownPromptOf = (inputId: string): KodaXMessage | undefined => {
    const request = requests.find((messages) => messages
      .some((message) => message.role === 'user' && message.inputId === inputId));
    return request
      ?.filter((message) => message.role === 'user' && message.inputId !== undefined)
      .at(-1);
  };
  expect(ownPromptOf('plain-a')?.content).toBe('Plain A.');
  expect(ownPromptOf('skill-run')?.content).toBe('/review Check this diff.');
  expect(ownPromptOf('plain-b')?.content).toBe('Plain B.');
  // No text-merged batch ever spans the Skill boundary.
  for (const message of requests.flat().filter((item) => item.role === 'user' && item.inputIds)) {
    expect(message.inputIds!.includes('skill-run') && message.inputIds!.length > 1).toBe(false);
  }
});
