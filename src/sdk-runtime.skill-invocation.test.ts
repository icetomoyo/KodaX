import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

it('loads a policy-bearing Skill through run.startTool and preserves Host authorization', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-host-skill-')));
  const home = path.join(root, '.kodax');
  const directory = path.join(home, 'skills', 'inspect');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'SKILL.md'), [
    '---', 'name: inspect', 'description: Inspect fixture evidence', 'allowed-tools: Read', '---', 'Inspect fixture evidence.',
  ].join('\n'));
  const host = await createKodaXHost({ home, defaultProvider: 'unconfigured-provider' });
  try {
    const client = await host.connect({ client: { name: 'skill-invocation-test', version: '1.0.0' } });
    const { session } = await client.call('session.create', { requestId: createRequestId(), surface: 'code', projectRoot: root });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
      patch: { workMode: 'agent', permissionMode: 'full-access' } });
    const loaded = await client.call('run.startTool', { requestId: createRequestId(), sessionId: session.id,
      text: 'Load inspect', tool: 'skill', input: { skill: 'inspect' } });
    expect((await client.call('run.wait', { runId: loaded.run.id })).run.outcome).toMatchObject({
      status: 'completed', finalText: expect.stringContaining('Inspect fixture evidence.'),
    });
    // Skill policies remain Run scoped; loading Read-only instructions never grants a later mutation.
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'plan' } });
    const denied = await client.call('run.startTool', { requestId: createRequestId(), sessionId: session.id,
      text: 'Undo a project edit', tool: 'undo', input: {} });
    expect((await client.call('run.wait', { runId: denied.run.id })).run.outcome).toMatchObject({ status: 'failed' });
    const history = await client.call('history.read', { sessionId: session.id });
    expect(JSON.stringify(history.items)).toContain('[Blocked]');
  } finally {
    try { await host.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
});
