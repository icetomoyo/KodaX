import { createRuntimePersistence } from './persistence.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withRuntimeStatusFileLockAsync } from './file-locks.js';

it('a contended status lock lets another timer release it and serializes async writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kodax-runtime-lock-'));
  const file = join(dir, 'status.json');
  try {
    await writeFile(file + '.lock', JSON.stringify({ pid: process.pid, token: 'busy', createdAt: Date.now() }));
    const order: number[] = [];
    const unlocked = new Promise<void>((resolve, reject) =>
      setTimeout(() => { void rm(file + '.lock').then(resolve, reject); }, 30));
    await Promise.all([unlocked, ...[1, 2].map(id => withRuntimeStatusFileLockAsync(file, async () => {
      order.push(id);
      await new Promise(resolve => setTimeout(resolve, 10));
      order.push(id);
    }))]);
    expect(order).toEqual([1, 1, 2, 2]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('never lets a delayed stage write replace a terminal status', async () => {
  const configHome = await mkdtemp(join(tmpdir(), 'kodax-runtime-progress-'));
  const startedAt = new Date().toISOString();
  const store = createRuntimePersistence({ configHome }, { ownerId: 'owner', runtimeId: 'runtime', pid: process.pid, startedAt });
  const run = { sessionId: 'session', runId: 'run', provider: 'test', startedAt, phase: 'running' as const };
  try {
    await store.admitRunStatus(run);
    const writing = store.saveRunProgress({ ...run, stage: 'executing' });
    store.saveRunStatus({ ...run, phase: 'completed', endedAt: new Date().toISOString() });
    await writing;
    expect(store.loadRunStatus('run')?.status.phase).toBe('completed');
  } finally { await rm(configHome, { recursive: true, force: true }); }
});
