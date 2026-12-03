import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import { createKodaXHost } from './kodax-host.js';

it('exposes the same recent-message facts and pagination through the shared Host Client', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-client-recency-')));
  const home = path.join(root, 'home');
  const storage = new FileSessionStorage({ sessionsDir: path.join(home, 'sessions'), configHome: home });
  const oldMessages = [{ role: 'user' as const, content: 'earlier input', timestamp: '2026-10-01T00:00:00.000Z' }];
  await storage.save('old', { title: 'old', gitRoot: root, messages: oldMessages });
  await storage.save('new', { title: 'new', gitRoot: root, messages: [{ role: 'user', content: 'yesterday', timestamp: '2026-10-14T00:00:00.000Z' }] });
  await storage.save('old', { title: 'old', gitRoot: root, messages: [...oldMessages, { role: 'assistant', content: 'today', timestamp: '2026-10-15T00:00:00.000Z' }] });
  await storage.save('custom', { title: 'excluded', gitRoot: root,
    runtimeInfo: { surface: 'custom-unadmitted', profileId: 'custom' },
    messages: [{ role: 'user', content: 'other profile', timestamp: '2026-10-16T00:00:00.000Z' }],
  });
  const host = await createKodaXHost({ home });
  try {
    const client = await host.connect({ client: { name: 'recency-test', version: '1.0.0' } });
    try {
      // Ordered by the last message, not by when the Session was saved; a later reply moves `old` ahead of `new`.
      const first = await client.call('session.list', { limit: 1 });
      expect(first.items).toMatchObject([{ id: 'old', lastMessageAt: Date.parse('2026-10-15T00:00:00.000Z') }]);
      const second = await client.call('session.list', { limit: 1, cursor: first.nextCursor! });
      expect(second.items).toMatchObject([{ id: 'new', lastMessageAt: Date.parse('2026-10-14T00:00:00.000Z') }]);
      expect(second.nextCursor).toBeUndefined();
      // The Session of a surface this Host does not admit is left out, though its message is the newest.
      expect((await client.call('session.list', {})).items.map(session => session.id)).toEqual(['old', 'new']);
    } finally { await client.close(); }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
