import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRequestId } from '@kodax-ai/host/host-client';
import { ensureKodaXHostClient } from '@kodax-ai/host/internal/local-host-client';
import { getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '../src/sdk-runtime.js';

it('inspects and prewarms the executing Host project shared by two clients without Provider requests', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-project-status-'));
  await writeFile(path.join(homeDir, 'fixture.ts'), 'export const answer = 42;\n');
  const client = await ensureKodaXHostClient({ client: { name: 'repo-intelligence', version: '1.0.0' }, homeDir });
  const peer = await ensureKodaXHostClient({ client: { name: 'repo-intelligence-peer', version: '1.0.0' }, homeDir });
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const sessionId = session.id;
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { repoIntelligenceMode: 'off' } });
    expect(await client.call('repo.intelligence.inspect', { sessionId })).toMatchObject({ initialized: false, status: 'disabled' });
    expect(await peer.call('repo.intelligence.prewarm', { requestId: createRequestId(), sessionId }))
      .toMatchObject({ initialized: false, status: 'disabled' });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { repoIntelligenceMode: 'light' } });
    expect(await client.call('repo.intelligence.inspect', { sessionId })).toMatchObject({ initialized: false });
    const [first, second] = await Promise.all([
      client.call('repo.intelligence.prewarm', { requestId: createRequestId(), sessionId }),
      peer.call('repo.intelligence.prewarm', { requestId: createRequestId(), sessionId }),
    ]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ initialized: true, workspaceRoot: homeDir });
    expect(await peer.call('repo.intelligence.inspect', { sessionId })).toEqual(first);
    expect((await client.call('stats.requests', { sessionId })).items).toEqual([]);
  } finally {
    peer.close();
    const owner = getKodaXRuntimeOwnerState({ homeDir }).owner;
    await client.call('host.stop', { requestId: createRequestId() }); client.close();
    if (owner) expect(await waitForRuntimeDaemonShutdown({ configHome: path.join(homeDir, '.kodax'), owner })).toMatchObject({ status: 'succeeded' });
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
