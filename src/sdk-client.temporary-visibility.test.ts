import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider,
  clearRuntimeModelProviders,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import { createRequestId, type HostDocumentView, type HostSessionView } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const PROVIDER_NAME = 'temporary-visibility-test';
const API_KEY_ENV = 'KODAX_TEMP_VISIBILITY_TEST_KEY';

class BlockingProvider extends KodaXBaseProvider {
  readonly name = PROVIDER_NAME;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: API_KEY_ENV,
    model: 'temp-visibility-model',
    supportsThinking: false,
  };

  constructor(private readonly onStream: (signal?: AbortSignal) => Promise<KodaXStreamResult>) {
    super();
  }

  async stream(
    _messages: Parameters<KodaXBaseProvider['stream']>[0],
    _tools: Parameters<KodaXBaseProvider['stream']>[1],
    _system: Parameters<KodaXBaseProvider['stream']>[2],
    _thinking?: Parameters<KodaXBaseProvider['stream']>[3],
    _onText?: Parameters<KodaXBaseProvider['stream']>[4],
    signal?: AbortSignal,
  ): Promise<KodaXStreamResult> {
    return this.onStream(signal);
  }
}

afterEach(() => {
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
});

describe('temporary Session visibility (FEATURE_327 R2)', () => {
  it('hides temporary Sessions from session.list and host.view by default and exposes them with includeTemporary', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-temp-visibility-')));
    const home = path.join(root, 'home');
    const host = await createKodaXHost({ home });
    try {
      const client = await host.connect({ client: { name: 'temp-visibility-test', version: '1.0.0' } });
      try {
        const { session: regular } = await client.call('session.create', {
          requestId: createRequestId(),
          projectRoot: root,
          title: 'Regular session',
        });
        const { session: temp1 } = await client.call('session.create', {
          requestId: createRequestId(),
          projectRoot: root,
          title: 'Temp 1',
          temporary: true,
        });

        const defaultList = await client.call('session.list', {});
        expect(defaultList.items.map(item => item.id)).toEqual([regular.id]);

        const explicitFalse = await client.call('session.list', { includeTemporary: false });
        expect(explicitFalse.items.map(item => item.id)).toEqual([regular.id]);

        const withTemporary = await client.call('session.list', { includeTemporary: true });
        expect(withTemporary.items.map(item => item.id).sort()).toEqual([regular.id, temp1.id].sort());

        const hostDocuments: HostDocumentView<'local'>[] = [];
        const observation = await client.observeHost({
          onView: document => { hostDocuments.push(document); },
        });
        try {
          expect(hostDocuments.at(-1)?.sessions.map(item => item.id)).toEqual([regular.id]);

          const { session: temp2 } = await client.call('session.create', {
            requestId: createRequestId(),
            projectRoot: root,
            title: 'Temp 2',
            temporary: true,
          });
          // Creating another regular session triggers a visible host.view update; temporary sessions must stay absent.
          const { session: regular2 } = await client.call('session.create', {
            requestId: createRequestId(),
            projectRoot: root,
            title: 'Regular 2',
          });

          await expect.poll(
            () => hostDocuments.at(-1)?.sessions.map(item => item.id).sort() ?? [],
            { timeout: 5_000 },
          ).toEqual([regular.id, regular2.id].sort());
          expect(hostDocuments.every(doc => !doc.sessions.some(item => item.id === temp1.id || item.id === temp2.id))).toBe(true);

          const allVisible = await client.call('session.list', { includeTemporary: true });
          expect(allVisible.items.map(item => item.id).sort()).toEqual(
            [regular.id, regular2.id, temp1.id, temp2.id].sort(),
          );
        } finally {
          observation.close();
        }
      } finally {
        client.close();
      }
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('keeps active temporary Sessions addressable by sessionId for get, view.subscribe, settings.update and run.stop', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-temp-addressing-')));
    const home = path.join(root, 'home');
    vi.stubEnv(API_KEY_ENV, 'test-only');
    let markEntered = () => {};
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    registerModelProvider(PROVIDER_NAME, () => new BlockingProvider((signal) => new Promise((_resolve, reject) => {
      markEntered();
      const abort = () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    })));

    const host = await createKodaXHost({ home, defaultProvider: PROVIDER_NAME });
    try {
      const client = await host.connect({ client: { name: 'temp-addressing-test', version: '1.0.0' } });
      try {
        const { session: temp } = await client.call('session.create', {
          requestId: createRequestId(),
          projectRoot: root,
          title: 'Active temp task',
          temporary: true,
        });
        await client.call('session.settings.update', {
          requestId: createRequestId(),
          sessionId: temp.id,
          patch: { permissionMode: 'full-access' },
        });

        const views: HostSessionView<'local'>[] = [];
        const sessionObs = await client.observeSession(temp.id, {
          onView: view => { views.push(view); },
        });
        try {
          const { input } = await client.call('input.submit', {
            requestId: createRequestId(),
            sessionId: temp.id,
            text: 'Run temporary background work',
          });
          await entered;
          expect(input.runId).toEqual(expect.any(String));

          // Still hidden from default session.list while running.
          expect((await client.call('session.list', {})).items).toEqual([]);
          expect((await client.call('session.list', { includeTemporary: true })).items.map(s => s.id)).toEqual([temp.id]);

          // Direct session.get works while active.
          const fetched = await client.call('session.get', { sessionId: temp.id });
          expect(fetched.session.id).toBe(temp.id);
          expect(fetched.runId).toBe(input.runId);
          expect(fetched.phase).not.toBe('idle');

          // Direct view.subscribe receives live state for the temporary session.
          await expect.poll(
            () => views.at(-1)?.runs.some(run => run.id === input.runId) ?? false,
            { timeout: 5_000 },
          ).toBe(true);
          expect(views.at(-1)?.session.id).toBe(temp.id);

          // Direct session.settings.update works while hidden.
          const updated = await client.call('session.settings.update', {
            requestId: createRequestId(),
            sessionId: temp.id,
            patch: { permissionMode: 'plan' },
          });
          expect(updated.settings.permissionMode).toBe('plan');

          // Direct run.stop cancels the active temporary Run.
          const stopped = await client.call('run.stop', {
            requestId: createRequestId(),
            runId: input.runId!,
          });
          expect(stopped).toEqual({});

          const waited = await client.call('run.wait', { runId: input.runId! });
          expect(['cancelled', 'interrupted']).toContain(waited.run.outcome?.status);
        } finally {
          sessionObs.close();
        }

        // Once unobserved after settlement, the temporary session is cleaned up.
        await expect.poll(
          async () => (await client.call('session.list', { includeTemporary: true })).items.length,
          { timeout: 5_000 },
        ).toBe(0);
        await expect(client.call('session.get', { sessionId: temp.id })).rejects.toMatchObject({ kodaxCode: 'not_found' });
      } finally {
        client.close();
      }
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('paginates accurately across fast and slow list paths when temporary Sessions sit between and after regular Sessions', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-temp-paging-')));
    const home = path.join(root, 'home');
    const storage = new FileSessionStorage({ sessionsDir: path.join(home, 'sessions'), configHome: home });

    // Recency order (newest first): reg-1 -> temp-mid -> reg-2 -> temp-tail
    await storage.save('reg-1', {
      title: 'Regular 1',
      gitRoot: root,
      tag: 'batch',
      messages: [{ role: 'user', content: 'm1', timestamp: '2026-10-14T00:00:00.000Z' }],
    });
    await storage.save('temp-mid', {
      title: 'Temp Mid',
      gitRoot: root,
      tag: 'batch',
      runtimeInfo: { temporary: true, canonicalRepoRoot: root, workspaceRoot: root },
      messages: [{ role: 'user', content: 'm2', timestamp: '2026-10-13T00:00:00.000Z' }],
    });
    await storage.save('reg-2', {
      title: 'Regular 2',
      gitRoot: root,
      tag: 'batch',
      messages: [{ role: 'user', content: 'm3', timestamp: '2026-10-12T00:00:00.000Z' }],
    });
    await storage.save('temp-tail', {
      title: 'Temp Tail',
      gitRoot: root,
      tag: 'batch',
      runtimeInfo: { temporary: true, canonicalRepoRoot: root, workspaceRoot: root },
      messages: [{ role: 'user', content: 'm4', timestamp: '2026-10-11T00:00:00.000Z' }],
    });

    const host = await createKodaXHost({ home });
    try {
      const client = await host.connect({ client: { name: 'temp-paging-test', version: '1.0.0' } });
      try {
        // Default fast path (page 1) -> cursor slow path (page 2): temp-mid skipped before limit, temp-tail leaves no empty next page.
        const page1 = await client.call('session.list', { limit: 1 });
        expect(page1.items.map(s => s.id)).toEqual(['reg-1']);
        expect(page1.nextCursor).toEqual(expect.any(String));

        const page2 = await client.call('session.list', { limit: 1, cursor: page1.nextCursor! });
        expect(page2.items.map(s => s.id)).toEqual(['reg-2']);
        expect(page2.nextCursor).toBeUndefined();

        // Single page with limit matching regular count must also omit nextCursor.
        const exactPage = await client.call('session.list', { limit: 2 });
        expect(exactPage.items.map(s => s.id)).toEqual(['reg-1', 'reg-2']);
        expect(exactPage.nextCursor).toBeUndefined();

        // Slow path with tag filter also hides temporary sessions by default and exposes them with includeTemporary: true.
        const taggedDefault = await client.call('session.list', { tag: 'batch', limit: 2 });
        expect(taggedDefault.items.map(s => s.id)).toEqual(['reg-1', 'reg-2']);
        expect(taggedDefault.nextCursor).toBeUndefined();

        // With includeTemporary: true, all 4 sessions paginate cleanly.
        const allPage1 = await client.call('session.list', { includeTemporary: true, limit: 2 });
        expect(allPage1.items.map(s => s.id)).toEqual(['reg-1', 'temp-mid']);
        expect(allPage1.nextCursor).toEqual(expect.any(String));

        const allPage2 = await client.call('session.list', {
          includeTemporary: true,
          limit: 2,
          cursor: allPage1.nextCursor!,
        });
        expect(allPage2.items.map(s => s.id)).toEqual(['reg-2', 'temp-tail']);
        expect(allPage2.nextCursor).toBeUndefined();
      } finally {
        client.close();
      }
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
