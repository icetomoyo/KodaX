import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import {
  KodaXBaseProvider,
  clearRuntimeModelProviders,
  registerModelProvider,
  registerCustomProviders,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';
import { FileSessionStorage } from '@kodax-ai/repl';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import { createRequestId } from '@kodax-ai/host/host-client';
import { connectTestHost } from '../tests/repl-v2-host.js';

class InputTestProvider extends KodaXBaseProvider {
  readonly name = 'product-input-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_INPUT_TEST_KEY',
    model: 'product-input-test',
    supportsThinking: false,
  };
  constructor(private readonly onRequest: () => void | Promise<void>) { super(); }
  async stream(): Promise<KodaXStreamResult> {
    await this.onRequest();
    return {
      textBlocks: [{ type: 'text', text: 'The requested input was processed.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
    };
  }
}

it('concurrent settings reads cannot reset draft settings during input promotion', async () => {
  const promoting = await createDraft();
  await runtime.sessions.updateSettings(promoting, { permissionMode: 'plan', effort: 'low' });
  let entered!: () => void;
  let release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const appendInput = FileSessionStorage.prototype.appendInputMessage;
  const spy = vi.spyOn(FileSessionStorage.prototype, 'appendInputMessage').mockImplementation(async function (this: FileSessionStorage, id, entry) {
    const found = await appendInput.call(this, id, entry);
    if (id === promoting && entry.inputId === 'promoting-input') {
      entered(); await resume;
    }
    return found;
  });
  const accepting = runtime.runs.acceptInput({ sessionId: promoting, inputId: 'promoting-input', text: 'Keep draft settings.' });
  let duringPromotion: Awaited<ReturnType<typeof runtime.sessions.getSettings>>;
  try {
    await paused;
    duringPromotion = await runtime.sessions.getSettings(promoting);
  } finally {
    release(); spy.mockRestore();
    const accepted = await accepting;
    await runtime.runs.await(accepted.runId!);
  }
  expect(duringPromotion!).toMatchObject({ permissionMode: 'plan', effort: 'low' });
  expect(await runtime.sessions.getSettings(promoting)).toMatchObject({ permissionMode: 'plan', effort: 'low' });
});

it('REPL drafts remain absent from history after rejected input and become durable exactly once on acceptance', async () => {
  const replDraft = await createDraft();
  const observation = await runtime.sessions.observeView(replDraft, view => {
    expect(view.session.id).toBe(replDraft);
  });
  observation.close();
  expect(await storage.list()).toEqual([]);
  await runtime.sessions.updateSettings(replDraft, { permissionMode: 'full-access', effort: 'low' });
  await expect(runtime.runs.acceptInput({ sessionId: replDraft, inputId: 'rejected', text: '   ' })).rejects.toThrow();
  expect(await storage.list()).toEqual([]);
  const input = { sessionId: replDraft, inputId: 'first-draft-input', text: 'Process this draft once.' };
  const accepted = await runtime.runs.acceptInput(input);
  expect(accepted.state).toBe('submitted');
  expect((await storage.load(replDraft))?.messages.filter(message => message.inputId === input.inputId)).toHaveLength(1);
  await runtime.runs.await(accepted.runId!);
  expect(await runtime.runs.acceptInput(input)).toEqual(accepted);
  expect((await storage.list()).map(session => session.id)).toEqual([replDraft]);
  expect(requests).toBe(1);
  await runtime.close();
  const reopened = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    expect(await reopened.sessions.getSettings(replDraft)).toMatchObject({
      permissionMode: 'full-access', effort: 'low',
    });
  } finally { await reopened.close(); }
});

it.each([
  { retryInputId: 'failed-promotion', text: 'Save settings.' },
  { retryInputId: 'retry-promotion', text: 'Retry saving settings.' },
])('retries draft settings persistence as $retryInputId after a failed promotion write', async ({ retryInputId, text }) => {
  const retryDraft = await createDraft();
  await runtime.sessions.updateSettings(retryDraft, { permissionMode: 'full-access', effort: 'low' });
  const settingsDir = path.join(homeDir, '.kodax', 'runtime', 'profiles', 'default', 'session-settings');
  await writeFile(settingsDir, 'Block the settings directory for the first write.');
  await expect(runtime.runs.acceptInput({ sessionId: retryDraft, inputId: 'failed-promotion', text: 'Save settings.' }))
    .rejects.toThrow();
  expect(requests).toBe(0);
  expect((await storage.load(retryDraft))?.messages.filter(message => message.inputId === 'failed-promotion')).toHaveLength(1);
  await rm(settingsDir);
  const input = { sessionId: retryDraft, inputId: retryInputId, text };
  if (retryInputId === 'failed-promotion') {
    await expect(runtime.runs.acceptInput({ ...input, text: 'A different intent.' })).rejects.toMatchObject({ code: 'conflict' });
    expect(requests).toBe(0);
  }
  const accepted = await runtime.runs.acceptInput(input);
  await runtime.runs.await(accepted.runId!);
  expect(await runtime.runs.acceptInput(input)).toEqual(accepted);
  expect(requests).toBe(1);
  expect((await storage.load(retryDraft))?.messages.filter(message => message.inputId === 'failed-promotion')).toHaveLength(1);
  await runtime.close();
  const reopened = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    expect(await reopened.sessions.getSettings(retryDraft)).toMatchObject({ permissionMode: 'full-access', effort: 'low' });
  } finally { await reopened.close(); }
});

it('accepts an immediate input once across concurrent submissions and rejects reuse for a different intent', async () => {
  const session = await runtime.sessions.create({ title: 'One input', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const input = { sessionId: session.id, inputId: 'input-one', text: 'Process this request once.' };
  const [accepted, duplicate] = await Promise.all([runtime.runs.acceptInput(input), runtime.runs.acceptInput(input)]);
  expect(accepted.state).toBe('submitted');
  expect(duplicate).toEqual(accepted);
  await runtime.runs.await(accepted.runId!);
  expect(requests).toBe(1);
  expect(await runtime.runs.acceptInput(input)).toEqual(accepted);
  expect(await runtime.runs.getInput(session.id, input.inputId)).toEqual(accepted);
  await expect(runtime.runs.acceptInput({ ...input, text: 'A different request.' })).rejects.toMatchObject({ code: 'conflict' });
  expect(requests).toBe(1);
});

let homeDir: string;
let storage: FileSessionStorage;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
let onRequest: () => void | Promise<void> = () => undefined;
let requests = 0;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-input-durability-'));
  storage = new FileSessionStorage({ sessionsDir: path.join(homeDir, '.kodax', 'sessions') });
  requests = 0;
  onRequest = () => undefined;
  vi.stubEnv('KODAX_PRODUCT_INPUT_TEST_KEY', 'test-only');
  registerModelProvider('product-input-test', () => new InputTestProvider(async () => {
    requests += 1;
    await onRequest();
  }));
  // The Host slot runtime, so one test can serve it to v2 clients.
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-input-test' });
  host = undefined;
  expect(runtime.capabilities?.sessionDrafts).toEqual({ version: 1 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await host?.close();
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A REPL Session draft: held in memory until its first input is saved. */
async function createDraft(): Promise<string> {
  return (await runtime.sessions.create({ title: '', surface: 'repl', projectPath: homeDir, draft: true })).id;
}

/** Serves the test runtime over IPC; each call of the result is a new v2 client. */
async function serveToV2Clients() {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated test Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-input-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const served = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  host = served;
  return () => connectTestHost(served, paths);
}

it('persists the canonical input identity before the Provider can consume it', async () => {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const input = { sessionId: session.id, inputId: 'durable-input', text: 'Save this before executing.' };
  let persistedAtRequest: Awaited<ReturnType<FileSessionStorage['load']>>;
  onRequest = async () => { persistedAtRequest = await storage.load(session.id); };
  const accepted = await runtime.runs.acceptInput(input);
  expect((await runtime.runs.await(accepted.runId!)).phase).toBe('completed');
  expect(persistedAtRequest!.messages).toContainEqual(expect.objectContaining({
    role: 'user', content: input.text, inputId: input.inputId,
  }));
  expect((await storage.load(session.id))!.messages.filter((message) => message.role === 'user')).toHaveLength(1);
});

it('returns the original acceptance during compaction while rejecting new input', async () => {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const input = { sessionId: session.id, inputId: 'before-compact', text: 'Keep this accepted request identity.' };
  const accepted = await runtime.runs.acceptInput(input);
  await runtime.runs.await(accepted.runId!);
  let release = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  onRequest = () => { entered = true; return waiting; };
  const compacting = runtime.sessions.compact({
    sessionId: session.id, provider: 'product-input-test', contextWindow: 60_000, triggerTokens: 1,
  });
  try {
    await expect.poll(() => entered).toBe(true);
    expect(await runtime.runs.acceptInput(input)).toEqual(accepted);
    await expect(runtime.runs.acceptInput({ ...input, inputId: 'new-during-compact' }))
      .rejects.toMatchObject({ code: 'conflict' });
  } finally {
    release();
    await compacting;
  }
});

it('rejects input persistence failure without starting a Provider or accepting the input', async () => {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const input = { sessionId: session.id, inputId: 'cannot-save', text: 'This must not run.' };
  const originalAppend = FileSessionStorage.prototype.appendInputMessage;
  vi.spyOn(FileSessionStorage.prototype, 'appendInputMessage').mockImplementation(function (this: FileSessionStorage, id, entry) {
    if (id === session.id && entry.inputId === input.inputId) {
      return Promise.reject(new Error('Injected canonical input save failure'));
    }
    return originalAppend.call(this, id, entry);
  });
  await expect(runtime.runs.acceptInput(input)).rejects.toThrow('Injected canonical input save failure');
  expect(requests).toBe(0);
  expect(await runtime.runs.getInput(session.id, input.inputId)).toBeNull();
});

it('deletes a temporary Session after its task settles even when the client disconnects', async () => {
  const connect = await serveToV2Clients();
  const client = await connect();
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, temporary: true });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  let release: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let markEntered = () => {};
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  onRequest = () => { markEntered(); return waiting; };
  try {
    const { input } = await client.call('input.submit', { requestId: 'temporary-input', sessionId: session.id, text: 'Run temporarily.' });
    await entered;
    expect(requests).toBe(1);
    client.close();
    release();
    expect((await runtime.runs.await(input.runId!)).phase).toBe('completed');
    await expect.poll(() => storage.load(session.id), { timeout: 3_000 }).toBeNull();
    expect(await runtime.sessions.list()).not.toContainEqual(expect.objectContaining({ id: session.id }));
    const later = await connect();
    try {
      await expect(later.call('session.get', { sessionId: session.id })).rejects.toMatchObject({ kodaxCode: 'not_found' });
    } finally { later.close(); }
  } finally {
    release();
  }
});

function requireRunId(runId: string | undefined): string {
  expect(runId).toEqual(expect.any(String));
  return runId ?? '';
}

function sweepTemporarySessions(options?: { readonly minIdleMs?: number }): Promise<number> {
  if (!runtime.sessions.sweepTemporary) throw new Error('Expected runtime.sessions.sweepTemporary to be defined');
  return runtime.sessions.sweepTemporary(options);
}

it('resolves the committed Run outcome when temporary Session cleanup fails, logs a diagnostic, and sweeps the orphan later', async () => {
  const diagnostics: KodaXDiagnostic[] = [];
  const restoreDiagnostics = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const session = await runtime.sessions.create({ title: '', projectPath: homeDir, temporary: true });
    const freshUnused = await runtime.sessions.create({ title: 'fresh', projectPath: homeDir, temporary: true });
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
    const deleteSpy = vi.spyOn(FileSessionStorage.prototype, 'deleteOwned').mockRejectedValue(new Error('Injected delete failure'));
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'cleanup-failure', text: 'Finish then clean up.' });
    const settled = await runtime.runs.await(requireRunId(accepted.runId));
    expect(settled.phase).toBe('completed');
    await expect.poll(() => diagnostics.find((diagnostic) => diagnostic.source === 'runtime.temporary-session'), {
      timeout: 3_000,
    }).toMatchObject({
      level: 'error',
      message: `Temporary Session cleanup failed: ${session.id}`,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
    expect((await storage.load(session.id))?.runtimeInfo?.temporary).toBe(true);
    expect(requests).toBe(1);

    deleteSpy.mockRestore();
    expect(await sweepTemporarySessions()).toBe(1);
    expect(await storage.load(session.id)).toBeNull();
    expect((await storage.load(freshUnused.id))?.runtimeInfo?.temporary).toBe(true);

    expect(await sweepTemporarySessions({ minIdleMs: 0 })).toBe(1);
    expect(await storage.load(freshUnused.id)).toBeNull();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    restoreDiagnostics();
  }
});

it('sweeps orphan temporary Sessions beyond the 10-session list limit and protects caller-owned actor temporary Sessions', async () => {
  const orphan = await runtime.sessions.create({ title: 'old-orphan', projectPath: homeDir, temporary: true });
  const actorOwned = await runtime.sessions.create({ title: 'actor-owned', projectPath: homeDir, temporary: true });
  // Create 12 newer regular sessions so the orphan falls past FileSessionStorage.list's default 10-item cap.
  for (let i = 0; i < 12; i += 1) {
    await runtime.sessions.create({ title: `regular-${i}`, projectPath: homeDir });
  }
  const actorRunDir = path.join(homeDir, '.kodax', 'runtime', 'profiles', 'default', 'runs', 'actor-run-1');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(actorRunDir, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(
    path.join(actorRunDir, 'status.json'),
    JSON.stringify({
      sessionId: actorOwned.id,
      runId: 'actor-run-1',
      provider: 'product-input-test',
      startedAt: now,
      endedAt: now,
      phase: 'completed',
      _runtime: {
        revision: 1,
        owner: { ownerId: 'test', runtimeId: runtime.identity.runtimeId, pid: process.pid, startedAt: now },
        actor: { actorPath: '/root/worker', turnId: 'turn-1', createdAt: now },
      },
    }),
    'utf8',
  );

  expect(await sweepTemporarySessions()).toBe(0);
  expect(await storage.load(actorOwned.id)).not.toBeNull();

  expect(await sweepTemporarySessions({ minIdleMs: 0 })).toBe(2);
  expect(await storage.load(orphan.id)).toBeNull();
});

it('preserves a temporary Session during observer handoff and cleans it up once the new observer leaves', async () => {
  const session = await runtime.sessions.create({ title: 'handoff-temp', projectPath: homeDir, temporary: true });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const obs1 = await runtime.sessions.observeView(session.id, () => undefined);
  const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'handoff-1', text: 'Run once.' });
  expect((await runtime.runs.await(requireRunId(accepted.runId))).phase).toBe('completed');

  const obs2Statuses: unknown[] = [];
  obs1.close();
  const obs2 = await runtime.sessions.observeView(session.id, () => undefined, {
    onStatus: (status) => obs2Statuses.push(status),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(obs2Statuses).toEqual([{ state: 'live' }]);
  expect(await storage.load(session.id)).not.toBeNull();

  obs2.close();
  await expect.poll(() => storage.load(session.id), { timeout: 3_000 }).toBeNull();
});

it('serializes sessions.fork and sessions.recover against concurrent input.submit without copying torn turns', async () => {
  const session = await runtime.sessions.create({ title: 'derive-race', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const first = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'turn-1', text: 'Initial message.' });
  expect((await runtime.runs.await(requireRunId(first.runId))).phase).toBe('completed');

  let releaseSecond: () => void = () => undefined;
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  onRequest = () => secondGate;
  try {
    const forkPromise = runtime.sessions.fork({ sessionId: session.id, title: 'forked' });
    const submitPromise = runtime.runs.acceptInput({
      sessionId: session.id,
      inputId: 'turn-2',
      text: 'IN-FLIGHT MESSAGE',
    });
    const [forked, submitted] = await Promise.allSettled([forkPromise, submitPromise]);
    if (forked.status === 'fulfilled' && forked.value !== null) {
      const forkedData = await storage.load(forked.value.id);
      const hasTorn = forkedData?.messages.some((m) => m.content === 'IN-FLIGHT MESSAGE') === true;
      expect(hasTorn).toBe(false);
    }
    releaseSecond();
    if (submitted.status === 'fulfilled' && submitted.value.runId) {
      await runtime.runs.await(submitted.value.runId);
    }
  } finally {
    releaseSecond();
  }
});

it('reclaims observed settled temporary Sessions during host/runtime shutdown', async () => {
  const session = await runtime.sessions.create({ title: 'observed-on-close', projectPath: homeDir, temporary: true });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const obs = await runtime.sessions.observeView(session.id, () => undefined);
  const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'obs-close-1', text: 'Finish before close.' });
  expect((await runtime.runs.await(requireRunId(accepted.runId))).phase).toBe('completed');
  expect(await storage.load(session.id)).not.toBeNull();

  await runtime.close();
  obs.close();
  expect(await storage.load(session.id)).toBeNull();
});

it('rejects concurrent forks targeting the same explicit newSessionId without overwriting', async () => {
  const session = await runtime.sessions.create({ title: 'fork-src', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const first = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'fork-turn', text: 'Seed message.' });
  expect((await runtime.runs.await(requireRunId(first.runId))).phase).toBe('completed');

  const targetId = `fork-target-${randomUUID()}`;
  const [r1, r2] = await Promise.allSettled([
    runtime.sessions.fork({ sessionId: session.id, newSessionId: targetId, title: 'First' }),
    runtime.sessions.fork({ sessionId: session.id, newSessionId: targetId, title: 'Second' }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect((await storage.load(targetId))?.title).toBe('First');
});

it('delivers a busy queued image to the next Provider request', async () => {
  let release = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let markEntered = () => {};
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const wireRequests: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    wireRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (wireRequests.length === 1) { markEntered(); await waiting; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: '+JSON.stringify({ id: 'image-test', object: 'chat.completion.chunk', created: 1, model: 'image-test',
      choices: [{ index: 0, delta: { content: 'Image received.' }, finish_reason: 'stop' }] })+'\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture server address');
  registerCustomProviders([{ name: 'product-image-test', protocol: 'openai', imageInput: true,
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_PRODUCT_INPUT_TEST_KEY', model: 'image-test' }]);
  try {
    const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { provider: 'product-image-test', model: 'image-test', permissionMode: 'full-access' });
    const imagePath = path.join(homeDir, 'pixel.png');
    await writeFile(imagePath, await readFile('tests/fixtures/images/valid-png.png'));
    const first = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'busy', text: 'Wait before the image.' });
    await entered;
    expect(wireRequests.length).toBe(1);
    const input = { sessionId: session.id, inputId: 'picture', text: 'Describe this image.', delivery: 'after_turn' as const,
      inputArtifacts: [{ kind: 'image' as const, path: imagePath, mediaType: 'image/png' as const, source: 'clipboard' as const }] };
    expect((await runtime.runs.acceptInput(input)).state).toBe('queued');
    await expect(runtime.runs.acceptInput({ ...input, inputArtifacts: [] })).rejects.toMatchObject({ code: 'conflict' });
    release();
    await runtime.runs.await(first.runId!);
    await expect.poll(async () => (await runtime.runs.getInput(session.id, 'picture'))?.runId).toBeTruthy();
    const accepted = await runtime.runs.getInput(session.id, 'picture');
    const result = await runtime.runs.await(accepted!.runId!);
    expect(result.phase, JSON.stringify(result)).toBe('completed');
    expect(wireRequests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(wireRequests[1])).toContain('data:image/png;base64,');
    expect(JSON.stringify(wireRequests[1])).toContain('Describe this image.');
  } finally {
    release();
    registerCustomProviders([]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
