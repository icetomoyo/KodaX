import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

import { createRequestId, type HostCallParams, type HostSessionView } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

it('reads actual Host sessions through the product SDK without owning their lifetime', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-client-')));
  const host = await createKodaXHost({ home: path.join(root, 'home') });
  try {
    const client = await host.connect({ client: { name: 'sessions-test', version: '1.0.0' } });
    let firstId: string;
    try {
      const { session: first } = await client.call('session.create', {
        requestId: createRequestId(), title: 'Fix login', surface: 'repl', projectRoot: root,
      });
      firstId = first.id;
      await client.call('session.create', { requestId: createRequestId(), title: 'Review parser', surface: 'sdk', projectRoot: root });
      const sessions = (await client.call('session.list', { surface: 'repl' })).items;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ id: first.id, title: 'Fix login', surface: 'repl' });
      expect((await client.call('session.get', { sessionId: first.id })).session).toMatchObject({ id: first.id, title: 'Fix login' });
      // One Session policy controls both manual and automatic summaries;
      // it must survive the settings read and the live view.
      const update = (patch: HostCallParams<'session.settings.update'>['patch']) =>
        client.call('session.settings.update', { requestId: createRequestId(), sessionId: first.id, patch });
      expect((await update({ effort: 'high', compactionReasoning: { effort: 'low' } })).settings)
        .toMatchObject({ effort: 'high', compactionReasoning: { effort: 'low' } });
      expect((await client.call('session.settings.get', { sessionId: first.id })).settings).toMatchObject({
        effort: 'high', compactionReasoning: { effort: 'low' },
      });
      const views: HostSessionView<'local'>[] = [];
      const observation = await client.observeSession(first.id, { onView: (view) => { views.push(view); } });
      try {
        await expect.poll(() => views.at(-1)?.settings.compactionReasoning).toEqual({ effort: 'low' });
        expect((await update({ compactionReasoning: false })).settings)
          .toMatchObject({ effort: 'high', compactionReasoning: false });
        await expect.poll(() => views.at(-1)?.settings.compactionReasoning).toBe(false);
        expect((await update({ compactionReasoning: null })).settings).not.toHaveProperty('compactionReasoning');
        // Cleared, the Session follows the Host again, which sets no summary reasoning of its own.
        await expect.poll(() => views.at(-1)?.settings.compactionReasoning).toBeUndefined();
        expect((await client.call('session.settings.get', { sessionId: first.id })).settings).toMatchObject({ effort: 'high' });
      } finally {
        observation.close();
      }
      // Returned data belongs to the caller; changing it must not change Host facts.
      Object.assign(sessions[0]!, { title: 'Local display change' });
      expect((await client.call('session.get', { sessionId: first.id })).session).toMatchObject({ title: 'Fix login' });
    } finally {
      await client.close();
    }
    // The Sessions outlive the client that created them.
    const reconnected = await host.connect({ client: { name: 'sessions-test', version: '1.0.0' } });
    try {
      const ids = (await reconnected.call('session.list', {})).items.map(session => session.id);
      expect(ids).toHaveLength(2);
      expect(ids).toContain(firstId!);
    } finally {
      await reconnected.close();
    }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
