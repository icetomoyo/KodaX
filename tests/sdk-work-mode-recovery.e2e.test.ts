import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createSessionLineage } from '@kodax-ai/agent';
import { FileSessionStorage } from '@kodax-ai/repl';
import { createKodaXHost } from '@kodax-ai/host';
import { runtimeClientPrincipal } from '@kodax-ai/host/internal/runtime-daemon/client-lifecycle';

// Legacy v1 records carrying `requiredWorkMode` remain readable after v1 removal;
// the retired constraint field is ignored and recovery runs under the Session's work mode.
it('reads legacy Run and pending-input records carrying requiredWorkMode without failing', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-mode-recovery-'));
  const configHome = join(homeDir, '.kodax');
  const clientInfo = { name: 'Partner', version: '1.0.0', instanceId: 'mode-recovery', instanceSecret: 'mode-recovery'.repeat(8) };
  const sessionId = 'original-session';
  const runId = 'original-run';
  const messages = [{ role: 'user' as const, content: 'Original question' }];
  const lineage = createSessionLineage(messages);
  await mkdir(configHome, { recursive: true });
  await new FileSessionStorage({ sessionsDir: join(configHome, 'sessions'), configHome }).save(sessionId, {
    title: 'Legacy constrained recovery',
    gitRoot: homeDir,
    messages,
    lineage,
    runtimeInfo: { surface: 'partner' },
  });
  const checkpoint = {
    version: 1,
    sessionId,
    turnId: 'original-turn',
    activeEntryId: lineage.activeEntryId,
    messagesDigest: createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
  };
  const principalId = runtimeClientPrincipal(clientInfo.instanceId, clientInfo.instanceSecret);
  const runDir = join(configHome, 'runtime', 'profiles', 'default', 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'status.json'), JSON.stringify({
    runId,
    sessionId,
    phase: 'recovering',
    provider: 'openai',
    model: 'fixture',
    workMode: 'coding',
    requiredWorkMode: 'agent',
    startedAt: '2026-11-01T00:00:00Z',
    origin: { principalId },
    contextRecovery: { waitingSince: '2026-11-01T00:00:00Z', checkpoint },
    _runtime: { revision: 1, owner: { ownerId: 'stopped-owner', runtimeId: 'stopped-runtime', pid: 2147483647, startedAt: '2026-11-01T00:00:00Z' } },
  }));
  const pendingDir = join(configHome, 'runtime', 'profiles', 'default', 'pending-inputs');
  await mkdir(pendingDir, { recursive: true });
  await writeFile(join(pendingDir, `${sessionId}.json`), JSON.stringify({
    version: 2,
    withdrawn: [],
    pending: [{
      input: { sessionId, inputId: 'pending-agent', text: 'Legacy queued input.', delivery: 'after_turn' },
      skill: false,
      requiredWorkMode: 'agent',
      principalId,
    }],
  }));

  const host = await createKodaXHost({ home: configHome });
  const client = await host.connect({ client: clientInfo });
  try {
    const { run } = await client.call('run.get', { runId });
    expect(run).toMatchObject({ id: runId, sessionId, phase: 'recovering' });
    const { input } = await client.call('input.get', { sessionId, inputId: 'pending-agent' });
    expect(input).toMatchObject({ id: 'pending-agent', state: 'queued' });
  } finally {
    client.close();
    await host.close();
    const target = resolve(homeDir);
    if (!target.startsWith(resolve(tmpdir()) + '\\') && !target.startsWith(resolve(tmpdir()) + '/')) {
      throw new Error('Unsafe fixture cleanup path.');
    }
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
