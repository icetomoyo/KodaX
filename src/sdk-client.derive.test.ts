import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { createSessionLineage, withKodaXFileLock } from '@kodax-ai/agent';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import { SessionViewOwner } from '@kodax-ai/host/internal/session-view';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import type { ViewItem } from '@kodax-ai/host/internal/host-protocol/view';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

// Fork and rewind at turn boundaries, a fork that names a missing entry or a
// stale turn, and forking or recovering a running Session are covered by
// packages/host/src/runtime-daemon/host-rpc.test.ts "forks a Session once per request…",
// "goes back in the conversation…" and "starts a Session from what another learned…".

const REUSED_TOOL_CALL_ID = 'reused:tool:suffix';

class DeriveProvider extends KodaXBaseProvider {
  readonly name = 'product-derive-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_DERIVE_TEST_KEY', model: 'product-derive-test', supportsThinking: false,
  };
  async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
    requests.push(structuredClone(messages));
    systems.push(system);
    if (messages.some(message => message.role === 'user' && message.content === 'REUSED_TOOL_ID')) {
      const count = messages.reduce((total, message) => total + (Array.isArray(message.content)
        ? message.content.filter(block => block.type === 'tool_result').length : 0), 0);
      if (count < 2) return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: REUSED_TOOL_CALL_ID,
        name: 'read', input: { path: path.join(homeDir, count === 0 ? 'first.txt' : 'second.txt') } }], stopReason: 'tool_use' };
    }
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : '';
    return { textBlocks: [{ type: 'text', text: `REPLY ${userText.slice(-1)}` }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
let systems: string[] = [];
// Judge frames (learning review) are single-user JSON prompts; only rounds
// carrying the warm-up text are conversational.
function conversationalRequests(): number {
  return requests.filter((messages) =>
    messages.some((message) => typeof message.content === 'string' && message.content.startsWith('Ask round')),
  ).length;
}
// The recovered session has no warm-up text; its continuation rounds are
// recognized by their own prompt prefix.
function continuationRequests(): number {
  return requests.filter((messages) =>
    messages.some((message) => typeof message.content === 'string' && message.content.startsWith('Continue from')),
  ).length;
}
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
let client: KodaXHostClient<'local'>;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-derive-'));
  requests = [];
  systems = [];
  registerModelProvider('product-derive-test', () => new DeriveProvider());
  vi.stubEnv('KODAX_PRODUCT_DERIVE_TEST_KEY', 'test-only');
  await openHost();
});

/** The engine owns the Sessions; the v2 Host over it is what a client derives them through. */
async function openHost(): Promise<void> {
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-derive-test' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated derive Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-derive-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  client = await connectTestHost(host, paths);
}

async function closeHost(): Promise<void> {
  client.close();
  await host.close();
  await runtime.close();
}

afterEach(async () => {
  await closeHost();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function createSession(): Promise<string> {
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access', toolMode: 'direct' } });
  return session.id;
}

async function say(sessionId: string, requestId: string, text: string): Promise<string> {
  const { input } = await client.call('input.submit', { requestId, sessionId, text });
  const { run } = await client.call('run.wait', { runId: input.runId! });
  expect(run.outcome?.status).toBe('completed');
  return input.runId!;
}

async function runRound(sessionId: string, index: number): Promise<void> {
  await say(sessionId, `round-${index}`, `Ask round ${index}`);
}

async function viewItems(sessionId: string): Promise<readonly ViewItem[]> {
  let items: readonly ViewItem[] | undefined;
  const observation = await client.observeSession(sessionId, { onView: (view) => { items = view.items; } });
  try {
    await expect.poll(() => items !== undefined).toBe(true);
    return items!;
  } finally { observation.close(); }
}

async function readItem(sessionId: string, itemId: string, part?: 'input'): Promise<string> {
  let text = '';
  let cursor: string | undefined;
  do {
    const page = await client.call('item.read', { sessionId, itemId, ...(part ? { part } : {}), ...(cursor ? { cursor } : {}) });
    text += page.text;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return text;
}

async function messageCount(sessionId: string): Promise<number> {
  return (await client.call('session.lineage.get', { sessionId, limit: 1000 })).items.filter(entry => entry.type === 'message').length;
}

async function workspaceOf(sessionId: string) {
  const { session } = await client.call('session.get', { sessionId });
  return { project: session.project, workspaceRoot: session.workspaceRoot, gitRoot: session.gitRoot };
}

it('keeps repeated provider call IDs separate in public views and full item reads after Host restart', async () => {
  await writeFile(path.join(homeDir, 'first.txt'), 'FIRST_TOOL_BODY');
  await writeFile(path.join(homeDir, 'second.txt'), 'SECOND_TOOL_BODY');
  const sessionId = await createSession();
  await say(sessionId, 'reused-tools', 'REUSED_TOOL_ID');
  const facts = await client.call('stats.tools', { sessionId });
  const repeated = facts.items.filter(tool => tool.toolId === REUSED_TOOL_CALL_ID);
  expect(repeated).toHaveLength(2);
  expect(new Set(repeated.map(tool => tool.id)).size).toBe(2);
  const check = async (): Promise<string[]> => {
    const tools = (await viewItems(sessionId)).filter(item => item.tool?.callId === REUSED_TOOL_CALL_ID);
    expect(tools).toHaveLength(2);
    expect(new Set(tools.map(item => item.id)).size).toBe(2);
    expect(tools.map(item => item.tool?.status)).toEqual(['success', 'success']);
    for (const [index, item] of tools.entries()) {
      expect(await readItem(sessionId, item.id)).toContain(index === 0 ? 'FIRST_TOOL_BODY' : 'SECOND_TOOL_BODY');
      expect(await readItem(sessionId, item.id, 'input')).toContain(index === 0 ? 'first.txt' : 'second.txt');
    }
    return tools.map(item => item.id);
  };
  const ids = await check();
  await closeHost();
  await openHost();
  expect((await client.call('stats.tools', { sessionId })).items).toEqual(facts.items);
  expect((await client.call('stats.requests', { sessionId })).items.every(row => row.state === 'succeeded')).toBe(true);
  expect(await check()).toEqual(ids);
  // Retire both the display window and its bounded checkpoints; old references
  // must still read the owning canonical output, even when call IDs repeat.
  await closeHost();
  const storage = new FileSessionStorage({ sessionsDir: path.join(homeDir, '.kodax', 'sessions') });
  const saved = await storage.load(sessionId);
  if (!saved) throw new Error('Expected real tool conversation');
  const messages: KodaXMessage[] = [...saved.messages, ...Array.from({ length: 80 }, (_, index): KodaXMessage[] => [
    { role: 'user', inputId: `tail-${index}`, content: `Recorded query ${index}` },
    { role: 'assistant', outputId: `tail-${index}`, content: `Recorded answer ${index}` },
  ]).flat()];
  await storage.save(sessionId, { ...saved, messages, lineage: createSessionLineage(messages, saved.lineage),
    uiHistory: saved.uiHistory?.filter(item => item.type !== 'tool_group' || item.tools.every(tool => tool.id !== REUSED_TOOL_CALL_ID)) });
  await openHost();
  expect((await viewItems(sessionId)).some(item => item.tool?.callId === REUSED_TOOL_CALL_ID)).toBe(false);
  for (const [index, id] of ids.entries()) {
    expect(await readItem(sessionId, id)).toContain(index === 0 ? 'FIRST_TOOL_BODY' : 'SECOND_TOOL_BODY');
    expect(await readItem(sessionId, id, 'input')).toContain(index === 0 ? 'first.txt' : 'second.txt');
  }
}, 30_000);

it('forks an idle session with settings and provenance intact, and retries before any query', async () => {
  const sessionId = await createSession();
  await runRound(sessionId, 1);
  await runRound(sessionId, 2);
  const sourceTree = await client.call('session.lineage.get', { sessionId, limit: 1000 });
  const sourceSettings = (await client.call('session.settings.get', { sessionId })).settings;

  const { session: forked } = await client.call('session.fork', { requestId: createRequestId(), sessionId });
  expect(forked.id).not.toBe(sessionId);
  expect(await workspaceOf(forked.id)).toEqual(await workspaceOf(sessionId));
  // The fork has the full source conversation and the same settings; the
  // source stays untouched. Provenance is the newest entry of the fork.
  expect(await messageCount(forked.id)).toBe(await messageCount(sessionId));
  expect((await client.call('session.lineage.get', { sessionId: forked.id, limit: 1000 })).items.at(-1)!.type).toBe('client_notice');
  expect((await client.call('session.settings.get', { sessionId: forked.id })).settings).toEqual(sourceSettings);
  expect(await client.call('session.lineage.get', { sessionId, limit: 1000 })).toEqual(sourceTree);
  expect((await viewItems(forked.id)).some(item => item.type === 'info' && item.text.includes(`Forked from session ${sessionId}`)))
    .toBe(true);

  // Retry before a query keeps what came before it, which for the first query is nothing.
  const turn = async (index: number) => (await client.call('history.resolveTurn', { sessionId, turn: { kind: 'index', index } })).turn!.ref;
  const { session: firstRetry } = await client.call('session.fork', { requestId: createRequestId(), sessionId, turn: await turn(0), before: true });
  expect((await client.call('history.read', { sessionId: firstRetry.id })).items.filter(item => item.type === 'user' || item.type === 'assistant'))
    .toEqual([]);
  const { session: secondRetry } = await client.call('session.fork', { requestId: createRequestId(), sessionId, turn: await turn(1), before: true });
  await say(secondRetry.id, 'retry-second', 'Ask round 2');
  expect((await client.call('history.read', { sessionId: secondRetry.id })).items.filter(item => item.type === 'user').map(item => item.text))
    .toEqual(['Ask round 1', 'Ask round 2']);
  // Deriving never talked to the Provider; only the retried query did.
  expect(conversationalRequests()).toBe(3);
}, 90_000);

it('recovers into a new session via a deterministic seed and continues with one input', async () => {
  const sessionId = await createSession();
  await runRound(sessionId, 1);
  await runRound(sessionId, 2);
  const sourceTree = await client.call('session.lineage.get', { sessionId, limit: 1000 });
  const sourceSettings = (await client.call('session.settings.get', { sessionId })).settings;

  const { session: recovered } = await client.call('session.recover', { requestId: createRequestId(), sessionId, reason: 'provider session recovery' });
  expect(recovered.id).not.toBe(sessionId);
  expect(recovered.title.startsWith('Recovered from ')).toBe(true);
  expect(await workspaceOf(recovered.id)).toEqual(await workspaceOf(sessionId));
  // The workspace and effective settings carry over, and the source stays
  // unchanged; raw tool/provider history is not replayed as conversation.
  expect((await client.call('history.read', { sessionId: recovered.id })).items.some(item => item.type === 'user')).toBe(false);
  expect((await client.call('session.settings.get', { sessionId: recovered.id })).settings).toEqual(sourceSettings);
  expect(await client.call('session.lineage.get', { sessionId, limit: 1000 })).toEqual(sourceTree);
  // The deterministic seed costs no Provider call, and provenance is recorded.
  expect(conversationalRequests()).toBe(2);
  expect((await client.call('session.lineage.get', { sessionId: recovered.id, limit: 1000 })).items.at(-1)!.type).toBe('client_notice');

  // Continuation is one normal input whose request carries the deterministic
  // seed as the leading system memory; resending it never duplicates it.
  const continuation = { requestId: 'recover-continue', sessionId: recovered.id, text: 'Continue from the recovered memory.' };
  const { input: accepted } = await client.call('input.submit', continuation);
  await client.call('run.wait', { runId: accepted.runId! });
  expect(continuationRequests()).toBe(1);
  const continuedIndex = requests.map((messages) =>
    messages.some((message) => typeof message.content === 'string' && message.content.startsWith('Continue from'))).lastIndexOf(true);
  // The AMA Worker lifts leading system messages into its system prompt.
  expect(systems[continuedIndex]).toContain('[Recovered session memory]');
  expect(systems[continuedIndex]).toContain(`Source session: ${sessionId}`);
  expect((await client.call('input.submit', continuation)).input).toMatchObject({ id: accepted.id, runId: accepted.runId });
  expect(continuationRequests()).toBe(1);

  // Recovery shares the idle gate: an active source refuses explicitly.
  const { input: active } = await client.call('input.submit', { requestId: 'active-recover', sessionId, text: 'Ask round 3' });
  try {
    await expect(client.call('session.recover', { requestId: createRequestId(), sessionId }))
      .rejects.toMatchObject({ kodaxCode: 'conflict' });
  } finally {
    await client.call('run.wait', { runId: active.runId! });
  }
}, 90_000);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function sessionWriteLock(sessionId: string): string {
  const key = createHash('sha256').update(sessionId, 'utf8').digest('hex');
  return path.join(homeDir, '.kodax', 'sessions', '.write-locks', `${key}.lock`);
}

async function createEngineSession(): Promise<string> {
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  return session.id;
}

async function engineRound(sessionId: string): Promise<void> {
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId: 'round-1', text: 'Ask round 1' });
  await runtime.runs.await(accepted.runId!);
}

const idleSourceReads = {
  session: (sessionId: string) => runtime.sessions.load(sessionId),
  settings: (sessionId: string) => runtime.sessions.getSettings(sessionId),
  stats: (sessionId: string) => runtime.sessions.getAutoModeStats(sessionId),
  lineage: (sessionId: string) => runtime.sessions.readLineage(sessionId),
  fork: (sessionId: string) => runtime.sessions.fork({ sessionId }),
  recover: (sessionId: string) => runtime.sessions.recover({ sessionId }),
};

it.each(Object.entries(idleSourceReads))(
  '%s waits for its Host display checkpoint before reading the idle source',
  async (_name, readSource) => {
    const sessionId = await createEngineSession();
    // Streaming completion now checkpoints before canonical commit. First
    // finish that real round; hold a separate idle checkpoint to test reads.
    let viewOwner: SessionViewOwner | undefined;
    const checkpoint = SessionViewOwner.prototype.checkpoint;
    const capture = vi.spyOn(SessionViewOwner.prototype, 'checkpoint').mockImplementation(function (this: SessionViewOwner, id) {
      if (id === sessionId) viewOwner = this;
      return checkpoint.call(this, id);
    });
    try { await engineRound(sessionId); await runtime.sessions.load(sessionId); }
    finally { capture.mockRestore(); }
    expect(viewOwner).toBeDefined();
    const held = deferred<void>();
    const release = deferred<void>();
    const flushed = deferred<'flush'>();
    const mutate = FileSessionStorage.prototype.mutateUiHistory;
    const writer = vi.spyOn(FileSessionStorage.prototype, 'mutateUiHistory')
      .mockImplementation(async function (this: FileSessionStorage, id, mutation) {
        // Hold the real Session write lock inside the Host checkpoint promise.
        // No fake read result or delay controls the reader's outcome.
        await withKodaXFileLock(sessionWriteLock(id), async () => {
          held.resolve();
          await release.promise;
        });
        return mutate.call(this, id, mutation);
      });
    let restoreFlush: (() => void) | undefined;
    let reading: Promise<unknown> | undefined;
    try {
      viewOwner!.checkpoint(sessionId);
      await held.promise;
      const flush = SessionViewOwner.prototype.flush;
      const flushSpy = vi.spyOn(SessionViewOwner.prototype, 'flush')
        .mockImplementation(function (this: SessionViewOwner, id) {
          if (id === sessionId) flushed.resolve('flush');
          return flush.call(this, id);
        });
      restoreFlush = () => flushSpy.mockRestore();
      reading = readSource(sessionId);
      const firstOutcome = await Promise.race([
        flushed.promise,
        reading.then(() => 'read' as const, () => 'failed' as const),
      ]);
      expect(firstOutcome).toBe('flush');
      release.resolve();
      expect(await reading).not.toBeNull();
    } finally {
      release.resolve();
      if (reading) await Promise.allSettled([reading]);
      restoreFlush?.();
      writer.mockRestore();
    }
  },
);

it('rejects an external writer instead of returning a partial lineage snapshot', async () => {
  const sessionId = await createEngineSession();
  await withKodaXFileLock(sessionWriteLock(sessionId), async () => {
    await expect(runtime.sessions.readLineage(sessionId)).rejects.toMatchObject({ code: 'data_changed' });
  });
  await expect(runtime.sessions.readLineage(sessionId)).resolves.toBeDefined();
});

it.each(Object.entries(idleSourceReads))(
  '%s propagates a failed Host checkpoint instead of reading an older source',
  async (_name, readSource) => {
    const sessionId = await createEngineSession();
    const held = deferred<void>();
    const release = deferred<void>();
    const flushed = deferred<void>();
    let restoreFlush: (() => void) | undefined;
    let reading: Promise<unknown> | undefined;
    const writer = vi.spyOn(FileSessionStorage.prototype, 'mutateUiHistory')
      .mockImplementation(async () => {
        held.resolve();
        await release.promise;
        throw new Error('checkpoint-save-failed');
      });
    try {
      await engineRound(sessionId);
      await held.promise;
      const flush = SessionViewOwner.prototype.flush;
      const flushSpy = vi.spyOn(SessionViewOwner.prototype, 'flush').mockImplementation(function (this: SessionViewOwner, id) {
        flushed.resolve();
        return flush.call(this, id);
      });
      restoreFlush = () => flushSpy.mockRestore();
      reading = readSource(sessionId);
      await Promise.race([flushed.promise, reading.catch(() => undefined)]);
      release.resolve();
      await expect(reading).rejects.toThrow('checkpoint-save-failed');
      await expect(runtime.close()).rejects.toThrow('checkpoint-save-failed');
    } finally {
      release.resolve();
      if (reading) await Promise.allSettled([reading]);
      restoreFlush?.();
      writer.mockRestore();
    }
  },
);

it.each(Object.entries(idleSourceReads))(
  '%s rejects a checkpoint failure that settled before the read',
  async (_name, readSource) => {
    const sessionId = await createEngineSession();
    const writer = vi.spyOn(FileSessionStorage.prototype, 'mutateUiHistory')
      .mockRejectedValue(new Error('late-checkpoint-save-failed'));
    try {
      await engineRound(sessionId);
      await new Promise<void>(resolve => setImmediate(resolve));
      await expect(readSource(sessionId)).rejects.toThrow('late-checkpoint-save-failed');
      await expect(readSource(sessionId)).rejects.toThrow('late-checkpoint-save-failed');
      await expect(runtime.close()).rejects.toThrow('late-checkpoint-save-failed');
      expect(() => runtime.events.subscribe({ sessionId }, () => undefined)).toThrow('event bus is closed');
    } finally {
      writer.mockRestore();
    }
  },
);
