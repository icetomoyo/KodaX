import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';
import { FileSessionStorage } from '@kodax-ai/repl';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type HostCallParams } from '@kodax-ai/host/host-client';
import type { LocalSessionView } from '@kodax-ai/host/internal/host-protocol/view';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

it('names turns of a legacy conversation over v2 and keeps hidden tool results in a fork', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-history-turn-'));
  let providerCalls = 0;
  class FixtureProvider extends KodaXBaseProvider {
    readonly name = 'history-turn-fixture';
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { model: 'fixture', apiKeyEnv: 'KODAX_HISTORY_TURN_FIXTURE_KEY', supportsThinking: false };
    async stream(): Promise<KodaXStreamResult> {
      providerCalls += 1;
      return { textBlocks: [{ type: 'text', text: 'new saved answer' }], toolBlocks: [], thinkingBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_HISTORY_TURN_FIXTURE_KEY', 'offline-fixture');
  const unregister = registerModelProvider('history-turn-fixture', () => new FixtureProvider());
  const runtime = await createKodaXRuntime({ homeDir: root, sharedDaemonHost: true, defaultProvider: 'history-turn-fixture' });
  const paths = resolveRuntimeDaemonPaths(root);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Expected isolated Host lock.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-turn-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(root, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const client = await connectTestHost(host, paths);
  const resolveTurn = (sessionId: string, turn?: HostCallParams<'history.resolveTurn'>['turn']) =>
    client.call('history.resolveTurn', { sessionId, ...(turn !== undefined ? { turn } : {}) });
  const fork = (sessionId: string, params: { readonly turn?: string; readonly before?: boolean } = {}) =>
    client.call('session.fork', { requestId: createRequestId(), sessionId, ...params });
  const rewind = (sessionId: string, turn: string) => client.call('session.rewind', { requestId: createRequestId(), sessionId, turn });
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
    const storage = new FileSessionStorage({ sessionsDir: path.join(root, '.kodax/sessions'), configHome: path.join(root, '.kodax') });
    const data = (await storage.load(session.id))!;
    data.messages = [
      { role: 'user', content: 'same prompt' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'read', input: { path: 'fixture' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'saved result' }] },
      { role: 'user', content: 'same prompt' }, { role: 'assistant', content: 'last answer' },
    ];
    // A conversation saved before lineage existed.
    delete data.lineage;
    await storage.save(session.id, data);
    const { turn: target } = await resolveTurn(session.id, { kind: 'previous' });
    expect(target).toMatchObject({ index: 0, hasLaterTurn: true, excerpt: 'same prompt' });
    if (target === undefined) throw new Error('Expected complete first turn.');

    // The tool result the user message carries is no prompt of its own, so the fork keeps it.
    const { session: forked } = await fork(session.id, { turn: target.ref });
    const forkedMessages = (await storage.load(forked.id))!.messages;
    expect(forkedMessages).toHaveLength(3);
    expect(forkedMessages[2]?.content).toEqual([{ type: 'tool_result', tool_use_id: 'call', content: 'saved result' }]);
    const { session: retry } = await fork(session.id, { turn: target.ref, before: true });
    expect((await storage.load(retry.id))!.messages).toHaveLength(0);
    await expect(fork(forked.id, { turn: target.ref })).rejects.toMatchObject({ kodaxCode: 'resync_required' });
    expect((await resolveTurn(session.id, { kind: 'latest' })).turn).toMatchObject({ index: 1, hasLaterTurn: false });
    expect(await resolveTurn(session.id, { kind: 'index', index: 99 })).toEqual({ unavailable: expect.any(String) });

    let view: LocalSessionView | undefined;
    const observation = await client.observeSession(session.id, { onView: (next) => { view = next; } });
    try {
      // A legacy message carries no input or answer id; the boundary the Host keeps for the item it shows names its turn.
      const shown = view!.items.find(item => item.type === 'user')!;
      expect((await resolveTurn(session.id, { kind: 'item', itemId: shown.id })).turn)
        .toMatchObject({ index: 0, excerpt: 'same prompt' });
      const page = await client.call('history.read', { sessionId: session.id });
      const selectedHistory = page.items.find(item => item.type === 'tool')!;
      expect((await resolveTurn(session.id, { kind: 'item', itemId: selectedHistory.id })).turn).toEqual(target);
      const search = await client.call('history.search', { sessionId: session.id, query: 'saved result' });
      expect(search.items).toHaveLength(1);
      const resultPage = await client.call('history.read', { sessionId: session.id, around: { itemId: search.items[0]!.itemId } });
      expect(resultPage.items.some(item => item.type === 'tool')).toBe(true);
      expect((await resolveTurn(session.id, { kind: 'item', itemId: search.items[0]!.itemId })).turn)
        .toMatchObject({ index: 0 });

      await storage.mutateUiHistory(session.id, () => [{ type: 'info', text: 'new metadata' }]);
      // A metadata-only save keeps saved messages, so an item of the earlier page still names its turn.
      expect((await resolveTurn(session.id, { kind: 'item', itemId: selectedHistory.id })).turn)
        .toMatchObject({ index: 0, excerpt: 'same prompt' });
      const rewritten = (await storage.load(session.id))!;
      rewritten.messages[4] = { role: 'assistant', content: 'rewritten answer' };
      delete rewritten.lineage;
      await storage.save(session.id, rewritten);
      await expect(resolveTurn(session.id, { kind: 'item', itemId: selectedHistory.id }))
        .rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'source_changed' });

      const { turn: current } = await resolveTurn(session.id, { kind: 'previous' });
      if (current === undefined) throw new Error('Expected refreshed first turn.');
      // A cold mutation may claim the Actor and invalidate the previously read
      // source. Never silently retry a mutation against a new target.
      await expect(rewind(session.id, current.ref)).rejects.toMatchObject({ kodaxCode: 'resync_required' });
      expect((await storage.load(session.id))!.messages).toHaveLength(5);
      const { turn: reconfirmed } = await resolveTurn(session.id, { kind: 'previous' });
      if (reconfirmed === undefined) throw new Error('Expected same turn after cold admission.');
      expect(reconfirmed).toMatchObject({ index: current.index, excerpt: current.excerpt });
      await expect(rewind(session.id, reconfirmed.ref)).resolves.toMatchObject({ session: { id: session.id } });
      expect((await storage.load(session.id))!.messages).toHaveLength(3);

      const { session: fresh } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
      await client.call('session.settings.update', { requestId: createRequestId(), sessionId: fresh.id, patch: { permissionMode: 'full-access' } });
      let freshView: LocalSessionView | undefined;
      const freshObservation = await client.observeSession(fresh.id, { onView: (next) => { freshView = next; } });
      try {
        const { input } = await client.call('input.submit', { requestId: 'newly-accepted', sessionId: fresh.id, text: 'newly saved query' });
        expect((await client.call('run.wait', { runId: input.runId! })).run.phase).toBe('completed');
        await expect.poll(() => freshView?.items.find(item => item.type === 'user' && item.text === 'newly saved query')).toBeTruthy();
        const newUser = freshView!.items.find(item => item.type === 'user' && item.text === 'newly saved query')!;
        expect((await resolveTurn(fresh.id, { kind: 'item', itemId: newUser.id })).turn)
          .toMatchObject({ excerpt: 'newly saved query' });
        expect(providerCalls, 'read-only history resolution must not invoke the Provider').toBe(1);
      } finally { freshObservation.close(); }
    } finally { observation.close(); }
  } finally {
    await client.close();
    await host.close();
    await runtime.close();
    unregister();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
