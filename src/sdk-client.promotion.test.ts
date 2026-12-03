import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { LEARNING_REVIEW_TOOL, awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { FileSessionStorage } from '@kodax-ai/repl';
import type { KodaXSessionData } from '@kodax-ai/agent';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import type { HostSessionView } from './host-protocol/host-client.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';

type Runtime = Awaited<ReturnType<typeof createKodaXRuntime>>;

/** Serves `runtime` from a Host, for the test about what v2 observers see of a promotion. */
async function serveRuntime(runtime: Runtime, homeDir: string) {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated promotion Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-promotion-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  return { host, paths };
}

it('refreshes existing, peer and new observers after promotion without replacing history', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-promotion-view-'));
  const runtime = await createKodaXRuntime({ homeDir });
  const { host, paths } = await serveRuntime(runtime, homeDir);
  const client = await connectTestHost(host, paths);
  const peer = await connectTestHost(host, paths);
  const observations: { close(): void }[] = [];
  try {
    const session = await runtime.sessions.create({ title: 'Original question', tag: 'quick-ask', projectPath: homeDir });
    const storage = new FileSessionStorage({ sessionsDir: path.join(homeDir, '.kodax', 'sessions'),
      configHome: path.join(homeDir, '.kodax') });
    const original = (await storage.load(session.id))!;
    original.messages = [{ role: 'user', inputId: 'original-input', content: 'Original retained question' },
      { role: 'assistant', outputId: 'original-output', content: 'Original retained answer' }];
    delete original.lineage;
    await storage.save(session.id, original);
    const { session: current } = await client.call('session.get', { sessionId: session.id });
    const history = await client.call('history.read', { sessionId: session.id, limit: 1 });
    expect(history.nextCursor).toBeDefined();
    const localViews: HostSessionView<'local'>[] = [];
    const peerViews: HostSessionView<'local'>[] = [];
    observations.push(await client.observeSession(session.id, { onView: view => { localViews.push(view); } }));
    observations.push(await peer.observeSession(session.id, { onView: view => { peerViews.push(view); } }));
    expect(localViews.at(-1)?.session.tag).toBe('quick-ask');
    const { session: promoted } = await client.call('session.promote', { requestId: 'observed-promotion',
      sessionId: session.id, ifRevision: current.revision!, tag: 'coder' });
    await expect.poll(() => localViews.at(-1)?.session.revision).toBe(promoted.revision);
    await expect.poll(() => peerViews.at(-1)?.session.revision).toBe(promoted.revision);
    const fresh: HostSessionView<'local'>[] = [];
    observations.push(await peer.observeSession(session.id, { onView: view => { fresh.push(view); } }));
    for (const view of [localViews.at(-1)!, peerViews.at(-1)!, fresh.at(-1)!]) {
      expect(view.session).toMatchObject({ id: session.id, title: 'Original question', tag: 'coder',
        revision: promoted.revision });
      expect(view.items.map(item => item.text)).toEqual(['Original retained question', 'Original retained answer']);
    }
    expect((await peer.call('session.get', { sessionId: session.id })).session).toEqual(promoted);
    expect((await peer.call('history.read', { sessionId: session.id })).items.map(item => item.text))
      .toEqual(['Original retained question', 'Original retained answer']);
    // Promotion keeps the entries, so an older cursor still reads its page.
    expect((await peer.call('history.read', { sessionId: session.id, cursor: history.nextCursor })).items
      .map(item => item.text)).toEqual(['Original retained question']);
  } finally {
    for (const observation of observations) observation.close();
    peer.close();
    client.close();
    await host.close();
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it('promotes a Quick Ask and keeps its receipt and Session identity across a restart', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-promotion-'));
  let runtime = await createKodaXRuntime({ homeDir });
  try {
    const session = await runtime.sessions.create({ title: 'Quick question', tag: 'quick-ask', projectPath: homeDir });
    await expect(runtime.sessions.promote({ sessionId: session.id, requestId: 'invalid',
      expectedRevision: 'not-a-revision', tag: 'coder' })).rejects.toMatchObject({ code: 'invalid_params' });
    const promoted = await runtime.sessions.promote({ sessionId: session.id, requestId: 'promote-first',
      expectedRevision: session.metadataRevision!, tag: 'coder' });
    expect(promoted).toMatchObject({ requestId: 'promote-first', session: {
      id: session.id, title: 'Quick question', tag: 'coder', msgCount: 0,
    } });
    expect(promoted.session.metadataRevision).not.toBe(session.metadataRevision);
    expect(await runtime.sessions.readPromotion(session.id, 'promote-first')).toEqual(promoted);
    expect(await runtime.sessions.load(session.id)).toMatchObject(promoted.session);
    expect(await runtime.sessions.promote({ sessionId: session.id, requestId: 'promote-first',
      expectedRevision: session.metadataRevision!, tag: 'coder' })).toEqual(promoted);
    await expect(runtime.sessions.promote({ sessionId: session.id, requestId: 'promote-other',
      expectedRevision: session.metadataRevision!, tag: 'partner' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await runtime.sessions.readPromotion(session.id, 'promote-other')).toBeNull();
    await runtime.close();
    runtime = await createKodaXRuntime({ homeDir });
    expect(await runtime.sessions.readPromotion(session.id, 'promote-first')).toEqual(promoted);
    expect(await runtime.sessions.list({ tag: 'coder' })).toMatchObject([{ id: session.id, tag: 'coder' }]);
  } finally {
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it('serializes concurrent promotion CAS so exactly one request commits', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-promotion-race-'));
  const runtime = await createKodaXRuntime({ homeDir });
  try {
    const race = await runtime.sessions.create({ tag: 'quick-ask', projectPath: homeDir });
    const results = await Promise.allSettled([runtime.sessions.promote({ sessionId: race.id, requestId: 'race-a',
      expectedRevision: race.metadataRevision!, tag: 'coder' }), runtime.sessions.promote({ sessionId: race.id, requestId: 'race-b',
      expectedRevision: race.metadataRevision!, tag: 'partner' })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { code: 'conflict' } }]);
    for (const requestId of ['race-a', 'race-b']) {
      const committed = results.find(result => result.status === 'fulfilled' && result.value.requestId === requestId);
      expect(await runtime.sessions.readPromotion(race.id, requestId)).toEqual(committed?.status === 'fulfilled' ? committed.value : null);
    }
  } finally {
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

class HoldingProvider extends KodaXBaseProvider {
  readonly name = 'promotion-hold-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PROMOTION_HOLD_TEST_KEY', model: 'fixture', supportsThinking: false,
  };
  constructor(private readonly hold: () => Promise<void>) { super(); }
  async stream(_messages: unknown, tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
    // Episode reviews are background requests after a Run, not the Run being held.
    if (tools.some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return {
      textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: LEARNING_REVIEW_TOOL.name,
        input: { memoryPlan: { actions: [], warnings: [] } },
      }],
    };
    await this.hold();
    return { textBlocks: [{ type: 'text', text: 'Fixture released.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

it('rejects a new promotion while busy but returns an already committed receipt without another write', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-promotion-busy-'));
  let holding = false;
  let release = () => {};
  const unregister = registerModelProvider('promotion-hold-test', () => new HoldingProvider(async () => {
    holding = true;
    await new Promise<void>(resolve => { release = resolve; });
    holding = false;
  }));
  vi.stubEnv('KODAX_PROMOTION_HOLD_TEST_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'promotion-hold-test' });
  const session = await runtime.sessions.create({ title: 'Busy question', tag: 'quick-ask', projectPath: homeDir });
  const runIds: string[] = [];
  const hold = async (inputId: string) => {
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId, text: 'Hold.' });
    if (!accepted.runId) throw new Error('Expected an immediate Run.');
    runIds.push(accepted.runId);
    await expect.poll(() => holding, { timeout: 10_000 }).toBe(true);
    return accepted.runId;
  };
  try {
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
    const request = { sessionId: session.id, requestId: 'promote-busy', expectedRevision: session.metadataRevision!, tag: 'coder' };
    const first = await hold('hold-first');
    await expect(runtime.sessions.promote(request)).rejects.toMatchObject({ code: 'conflict' });
    expect(await runtime.sessions.readPromotion(session.id, request.requestId)).toBeNull();
    expect(await runtime.sessions.load(session.id)).toMatchObject({ tag: 'quick-ask' });
    release();
    expect((await runtime.runs.await(first)).phase).toBe('completed');
    const committed = await runtime.sessions.promote(request);
    const second = await hold('hold-second');
    expect(await runtime.sessions.promote(request)).toMatchObject({ requestId: request.requestId, session: {
      id: session.id, tag: 'coder', metadataRevision: committed.session.metadataRevision,
    } });
    release();
    expect((await runtime.runs.await(second)).phase).toBe('completed');
  } finally {
    release();
    for (const runId of runIds) await runtime.runs.await(runId);
    await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it('keeps crashed canonical/native history and attachments intact and gives forks their own promotion identity', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-promotion-history-'));
  const configHome = path.join(homeDir, '.kodax');
  const storage = new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome });
  const id = 'promotion-history';
  const data: KodaXSessionData = { title: 'Retained answer', gitRoot: homeDir, tag: 'quick-ask',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Original question' },
      { type: 'image', path: path.join(homeDir, 'original.png'), mediaType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'unresolved-call', name: 'read', input: { path: 'original.txt' } }],
      nativeHistory: { version: 1, id: 'native-original', source: { provider: 'anthropic', api: 'anthropic-messages', model: 'fixture' },
        inputDigest: 'input', outputDigest: 'output', append: [{ role: 'user', content: 'Original question' }],
        output: [{ type: 'tool_use', id: 'unresolved-call', name: 'read', input: { path: 'original.txt' } }],
        requested: { system: 'system', tools: 'tools' } } }],
    artifactLedger: [{ id: 'attachment', kind: 'image_input', target: path.join(homeDir, 'original.png'), timestamp: '2026-11-02T00:00:00Z' }],
    errorMetadata: { consecutiveErrors: 1, lastError: 'Interrupted fixture' } };
  await storage.save(id, data);
  const runtime = await createKodaXRuntime({ homeDir });
  const statistics = () => {
    if (!runtime.statistics) throw new Error('The runtime exposes no execution facts.');
    return runtime.statistics;
  };
  try {
    const before = await storage.read(id);
    expect(before?.messages[1]?.nativeHistory).toEqual(data.messages[1]!.nativeHistory);
    const session = await runtime.sessions.load(id);
    const facts = await statistics().read(id);
    await runtime.sessions.promote({ sessionId: id, requestId: 'original-promotion', expectedRevision: session.metadataRevision!, tag: 'coder' });
    const after = await storage.read(id);
    for (const key of ['messages', 'lineage', 'artifactLedger', 'errorMetadata', 'lastMessageAt'] as const) {
      expect(after?.[key], key).toEqual(before?.[key]);
    }
    expect(await statistics().read(id)).toEqual(facts);
    const fork = await runtime.sessions.fork({ sessionId: id });
    if (!fork) throw new Error('Expected the fork to resolve.');
    expect(await runtime.sessions.readPromotion(fork.id, 'original-promotion')).toBeNull();
    await expect(runtime.sessions.promote({ sessionId: fork.id, requestId: 'fork-promotion',
      expectedRevision: fork.metadataRevision!, tag: 'partner' })).resolves.toMatchObject({ session: { id: fork.id, tag: 'partner' } });
  } finally {
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
