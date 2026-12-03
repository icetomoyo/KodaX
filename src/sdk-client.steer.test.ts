import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider, registerCustomProviders,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
  type KodaXProviderStreamOptions, type KodaXReasoningRequest,
} from '@kodax-ai/llm';
import { LEARNING_REVIEW_TOOL, awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createKodaXRuntime, RUNTIME_REDIRECT_STOP_REASON } from "../tests/runtime-fixture.js";
import { connectHostRpc } from './host-protocol/client.js';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { dialRuntimeDaemonHostRpc } from './runtime-daemon/transport.js';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';

class SteerProvider extends KodaXBaseProvider {
  readonly name = 'product-steer-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_STEER_TEST_KEY', model: 'product-steer-test', supportsThinking: false,
  };
  constructor(private readonly request: (messages: KodaXMessage[], options?: KodaXProviderStreamOptions, signal?: AbortSignal) => Promise<void>) { super(); }
  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], _system: string,
    _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
    // Episode reviews are real background requests, not redirected conversation turns.
    if (tools.some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return {
      textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: LEARNING_REVIEW_TOOL.name,
        input: { memoryPlan: { actions: [], warnings: [] } },
      }],
    };
    await this.request(messages, options, signal);
    return {
      textBlocks: [{ type: 'text', text: 'Acknowledged.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
    };
  }
}

let homeDir: string;
let release: () => void = () => undefined;
let interruptFirstRequest: () => void = () => undefined;
let requests: KodaXMessage[][] = [];
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
let clients: KodaXHostClient<'local'>[] = [];

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-steer-'));
  const firstRequest = new Promise<void>((resolve) => { release = resolve; });
  const cancellation = new Promise<void>((resolve) => { interruptFirstRequest = resolve; });
  requests = [];
  registerModelProvider('product-steer-test', () => new SteerProvider(async (messages) => {
    requests.push(structuredClone(messages));
    if (requests.length === 1) {
      await Promise.race([
        firstRequest,
        cancellation.then(() => Promise.reject(new Error('This provider observes the redirect cancellation.'))),
      ]);
    }
  }));
  vi.stubEnv('KODAX_PRODUCT_STEER_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'product-steer-test' });
  // Declare the fixture's media route; execution still uses the offline runtime provider.
  registerCustomProviders([{ name: 'product-steer-test', protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'KODAX_PRODUCT_STEER_TEST_KEY',
    model: 'product-steer-test', imageInput: true }]);
});

afterEach(async () => {
  release();
  for (const client of clients.splice(0)) client.close();
  await host?.close();
  host = undefined;
  await runtime.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  registerCustomProviders([]);
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Serves `runtime` from a Host, for the test about a client that leaves that Host. */
async function serveRuntime(): Promise<NonNullable<typeof host>> {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated steer Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-steer-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const served = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  host = served;
  return served;
}

/** A v2 client of `served` as one stable client instance: its exits are kept under that identity. */
async function connectAs(served: NonNullable<typeof host>, client: { readonly name: string; readonly instanceId: string; readonly instanceSecret?: string }): Promise<KodaXHostClient<'local'>> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The test Host published no token.');
  const connected = await createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(served.endpoint), {
      client: { ...client, version: '1.0.0' }, auth: { scheme: 'ipc', token },
    }),
  });
  clients.push(connected);
  return connected;
}

it.each([false, true])('steers into the named active Run with image=%s at a safety point and rejects invalid or late targets', async (withImage) => {
  const imagePath = path.join(homeDir, 'steer.png');
  const imageBytes = withImage ? await new Jimp({ width: 1, height: 1, color: 0x00ff00ff }).getBuffer('image/png') : undefined;
  if (imageBytes) await writeFile(imagePath, imageBytes);
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const steer = {
    sessionId: session.id, inputId: 'steer-1', text: 'Steered guidance.',
    delivery: 'steer' as const, targetRunId: active.runId!,
    ...(withImage ? { inputArtifacts: [{ kind: 'image' as const, path: imagePath, mediaType: 'image/png' as const }] } : {}),
  };
  if (withImage) {
    const invalid = path.join(homeDir, 'invalid.png');
    await writeFile(invalid, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYz8AAAAASUVORK5CYII=', 'base64'));
    await expect(runtime.runs.acceptInput({ ...steer, inputId: 'invalid-steer', inputArtifacts: [{ kind: 'image', path: invalid, mediaType: 'image/png' }] }))
      .rejects.toMatchObject({ message: 'Visual input cannot be decoded.', code: 'invalid_params' });
    expect(await runtime.runs.getInput(session.id, 'invalid-steer')).toBeNull();
    expect(requests).toHaveLength(1);
  }
  const accepted = await runtime.runs.acceptInput(steer);
  expect(accepted).toMatchObject({ state: 'queued', runId: active.runId });
  if (withImage) await writeFile(imagePath, await new Jimp({ width: 1, height: 1, color: 0xff0000ff }).getBuffer('image/png'));
  expect(await runtime.runs.acceptInput(steer)).toEqual(accepted);
  await expect(runtime.runs.acceptInput({ ...steer, text: 'A different steer.' })).rejects.toMatchObject({ code: 'conflict' });
  await expect(runtime.runs.acceptInput({ ...steer, targetRunId: 'run_nonexistent' })).rejects.toMatchObject({ code: 'conflict' });
  await expect(runtime.runs.acceptInput({ sessionId: session.id, inputId: 'steer-no-target', text: 'No target.', delivery: 'steer' })).rejects.toMatchObject({ code: 'conflict' });
  release();
  await runtime.runs.await(active.runId!);
  await expect.poll(async () => (await runtime.runs.getInput(session.id, 'steer-1'))?.state).toBe('submitted');
  await expect.poll(() => requests.filter((messages) => messages
    .some((message) => message.role === 'user' && JSON.stringify(message.content).includes('Steered guidance.'))).length)
    .toBeGreaterThan(0);
  if (withImage) {
    const userMessages = requests.flat().filter(message => message.role === 'user');
    const retained = userMessages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : [])[0];
    expect(retained?.path).not.toBe(imagePath);
    expect(retained).toBeDefined(); expect(await readFile(retained!.path)).toEqual(imageBytes);
    const transcript = await runtime.sessions.transcript(session.id);
    expect(transcript?.messages.some(message => message.inputId === 'steer-1'
      && Array.isArray(message.content)
      && message.content.some(block => block.type === 'image' && block.path === retained!.path))).toBe(true);
    await expect(runtime.runs.acceptInput({ ...steer, inputArtifacts: [{ kind: 'image', path: 'changed.png' }] }))
      .rejects.toMatchObject({ code: 'conflict' });
  }
  // A late steer toward the finished Run is rejected without queueing new work.
  await expect(runtime.runs.acceptInput({ sessionId: session.id, inputId: 'steer-late', text: 'Too late.', delivery: 'steer', targetRunId: active.runId! })).rejects.toMatchObject({ code: 'conflict' });
  expect(await runtime.runs.getInput(session.id, 'steer-late')).toBeNull();
});

it.each([false, true])('withdraws an undelivered steer with image=%s before the safety point so the model never sees it', async (withImage) => {
  const imagePath = path.join(homeDir, 'withdrawn.png');
  if (withImage) await writeFile(imagePath, await new Jimp({ width: 1, height: 1, color: 0x0000ffff }).getBuffer('image/png'));
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const steer = {
    sessionId: session.id, inputId: 'steer-withdrawn', text: 'Withdrawn guidance.',
    delivery: 'steer' as const, targetRunId: active.runId!,
    ...(withImage ? { inputArtifacts: [{ kind: 'image' as const, path: imagePath, mediaType: 'image/png' as const }] } : {}),
  };
  expect(await runtime.runs.acceptInput(steer)).toMatchObject({ state: 'queued', runId: active.runId });
  // Withdrawing again answers the same withdrawn steer.
  expect(await runtime.runs.withdrawInput(session.id, steer.inputId)).toEqual(steer);
  expect(await runtime.runs.withdrawInput(session.id, steer.inputId)).toEqual(steer);
  expect(await runtime.runs.getInput(session.id, steer.inputId)).toMatchObject({ state: 'withdrawn' });
  expect((await runtime.runs.get(active.runId!)).interruptInputs).toMatchObject([{ inputId: steer.inputId, state: 'terminal' }]);
  const kept = { sessionId: session.id, inputId: 'steer-kept', text: 'Kept guidance.', delivery: 'steer' as const, targetRunId: active.runId! };
  // A later steer still reaches the Run after one was withdrawn.
  expect(await runtime.runs.acceptInput(kept)).toMatchObject({ state: 'queued', runId: active.runId });
  release();
  await runtime.runs.await(active.runId!);
  await expect.poll(async () => (await runtime.runs.getInput(session.id, kept.inputId))?.state).toBe('submitted');
  expect((await runtime.runs.getInput(session.id, steer.inputId))?.state).toBe('withdrawn');
  await expect(runtime.runs.withdrawInput(session.id, kept.inputId)).rejects.toMatchObject({ code: 'conflict' });
  const seen = JSON.stringify(requests);
  expect(seen).toContain('Kept guidance.');
  expect(seen).not.toContain('Withdrawn guidance.');
  const transcript = await runtime.sessions.transcript(session.id);
  expect(transcript?.messages.some(message => message.inputId === steer.inputId)).toBe(false);
});

it('drops an undelivered steer when its Run settles without a Stop', async () => {
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const steer = { sessionId: session.id, inputId: 'steer-dropped', text: 'Dropped guidance.',
    delivery: 'steer' as const, targetRunId: active.runId! };
  expect(await runtime.runs.acceptInput(steer)).toMatchObject({ state: 'queued', runId: active.runId });
  // The Provider fails the turn, so the Run settles before any safety point delivers the steer.
  interruptFirstRequest();
  const settled = await runtime.runs.await(active.runId!);
  expect(settled.stop).toBeUndefined();
  expect((await runtime.runs.get(active.runId!)).interruptInputs).toMatchObject([{ inputId: steer.inputId, state: 'terminal' }]);
  expect(await runtime.runs.getInput(session.id, steer.inputId)).toMatchObject({ state: 'dropped' });
  await expect(runtime.runs.withdrawInput(session.id, steer.inputId))
    .rejects.toThrow('Input has already been submitted or withdrawn.');
});

it('retains interrupted same-Run steer output after the delivered canonical input when reopened', async () => {
  registerCustomProviders([]);
  clearRuntimeModelProviders();
  let allowFirst: () => void = () => {};
  const gate = new Promise<void>(resolve => { allowFirst = resolve; });
  let markEntered = () => {};
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  registerModelProvider('product-steer-test', () => new SteerProvider(async (messages, options, signal) => {
    requests.push(structuredClone(messages));
    if (requests.length === 1) { markEntered(); await gate; return; }
    options?.onTextDelta?.('Partial after steer');
    await new Promise<void>((_resolve, reject) => {
      const abort = () => reject(new Error('Interrupted steered output'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }));
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
  const views: ClientSessionView[] = [];
  const observation = await runtime.sessions.observeView(session.id, view => views.push(view));
  try {
    const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
    await entered;
    expect(requests.length).toBe(1);
    await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'steered', text: 'Continue here.', delivery: 'steer', targetRunId: active.runId! });
    allowFirst();
    await expect.poll(() => views.at(-1)?.items.some(item => item.text === 'Partial after steer'), { timeout: 15_000 }).toBe(true);
    await runtime.runs.abort(active.runId!);
    await runtime.runs.await(active.runId!);
    await expect.poll(() => views.at(-1)?.items.find(item => item.text === 'Partial after steer')?.afterInputId).toBe('steered');
    const texts = views.at(-1)!.items.map(item => item.text);
    expect(texts.indexOf('Continue here.')).toBeLessThan(texts.indexOf('Partial after steer'));
    observation.close();
    await runtime.close();
    const reopened = await createKodaXRuntime({ homeDir, defaultProvider: 'product-steer-test' });
    try {
      const restored: ClientSessionView[] = [];
      const observing = await reopened.sessions.observeView(session.id, view => restored.push(view));
      const items = restored.at(-1)!.items;
      expect(items.find(item => item.text === 'Partial after steer')?.afterInputId).toBe('steered');
      expect(items.findIndex(item => item.inputId === 'steered')).toBeLessThan(items.findIndex(item => item.text === 'Partial after steer'));
      observing.close();
    } finally { await reopened.close(); }
  } finally { allowFirst(); observation.close(); }
});

it('redirect accepts the new input first, cancels the old Run, and keeps the requested follow-up', async () => {
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'plain-queued', text: 'Plain queued note.', delivery: 'after_turn' });
  const redirect = {
    sessionId: session.id, inputId: 'redirect-1', text: 'New direction.',
    delivery: 'redirect' as const, targetRunId: active.runId!,
  };
  const accepted = await runtime.runs.acceptInput(redirect);
  expect(accepted).toMatchObject({ state: 'queued' });
  expect(await runtime.runs.acceptInput(redirect)).toEqual(accepted);
  release();
  const stopped = await runtime.runs.await(active.runId!);
  expect(stopped.stop?.reason).toBe(RUNTIME_REDIRECT_STOP_REASON);
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(2);
  const merged = requests[1]!.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  expect(merged).toContain('Plain queued note.');
  expect(merged).toContain('New direction.');
  const consumed = await runtime.runs.getInput(session.id, 'redirect-1');
  expect(consumed).toMatchObject({ state: 'submitted' });
  await runtime.runs.await(consumed!.runId!);
  // A redirect toward the already-settled Run is an explicit conflict.
  await expect(runtime.runs.acceptInput({ sessionId: session.id, inputId: 'redirect-2', text: 'Again.', delivery: 'redirect', targetRunId: active.runId! })).rejects.toMatchObject({ code: 'conflict' });
});

it('continues the redirect follow-up when cancellation actually interrupts the old Run', async () => {
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const accepted = await runtime.runs.acceptInput({
    sessionId: session.id, inputId: 'redirect-honored', text: 'Replacement direction.',
    delivery: 'redirect', targetRunId: active.runId!,
  });
  expect(accepted).toMatchObject({ state: 'queued' });
  // The Provider observes the redirect cancellation and settles the old Run
  // with a failure, not a completion.
  interruptFirstRequest();
  const stopped = await runtime.runs.await(active.runId!);
  expect(stopped.stop?.reason).toBe(RUNTIME_REDIRECT_STOP_REASON);
  expect(stopped.phase).not.toBe('completed');
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(2);
  expect(requests[1]!.filter((message) => message.role === 'user').at(-1)?.content).toBe('Replacement direction.');
  const consumed = await runtime.runs.getInput(session.id, 'redirect-honored');
  expect(consumed).toMatchObject({ state: 'submitted' });
  await runtime.runs.await(consumed!.runId!);
});

it('exits a client whose steer input is still queued without a failed cleanup (Issue 424)', async () => {
  const served = await serveRuntime();
  const leaving = await connectAs(served, { name: 'Space', instanceId: 'space-steer-exit', instanceSecret: 's'.repeat(32) });
  // Another connected client keeps the Host up, so the leaving client can still read its exit.
  await connectAs(served, { name: 'bystander', instanceId: `bystander-${randomUUID()}` });
  const { session } = await leaving.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
  const { input: active } = await leaving.call('input.submit', { requestId: 'initial', sessionId: session.id, text: 'Start.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  await leaving.call('input.submit', { requestId: 'queued-steer', sessionId: session.id, text: 'Guidance sent before quitting.',
    delivery: 'steer', targetRunId: active.runId! });
  await leaving.call('client.exit.request', { requestId: 'quit-while-steering', shutdownHost: true });
  interruptFirstRequest();
  const readExit = async () => (await leaving.call('client.exit.get', { exitId: 'quit-while-steering' })).exit;
  await expect.poll(async () => (await readExit()).cleanup.state, { timeout: 15_000 }).not.toBe('pending');
  const receipt = await readExit();
  expect(receipt.cleanup.state).not.toBe('failed');
  expect(receipt.cleanup.runIds).toContain(active.runId);
});
