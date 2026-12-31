import { createRuntimePersistence } from './persistence.js';
import { RuntimeStatusLockTimeoutError } from './errors.js';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { withRuntimeStatusFileLock, withRuntimeStatusFileLockAsync } from './file-locks.js';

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

it('fails closed with a diagnostic when a sync lock collides with an in-process async lock holder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kodax-runtime-lock-guard-'));
  const file = join(dir, 'run-status-index.json');
  const diagnostics: KodaXDiagnostic[] = [];
  const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
  let releaseHolder: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => { releaseHolder = resolve; });
  let enteredHolder: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enteredHolder = resolve; });
  try {
    const asyncOp = withRuntimeStatusFileLockAsync(file, async () => {
      enteredHolder();
      await hold;
      return 'async-ok';
    });
    await entered;
    const unnormalized = join(dir, '..', basename(dir), 'run-status-index.json');
    expect(() => withRuntimeStatusFileLock(unnormalized, () => 'sync-should-fail'))
      .toThrow(RuntimeStatusLockTimeoutError);
    expect(diagnostics).toContainEqual(expect.objectContaining({
      source: 'runtime.status.lock',
      level: 'error',
    }));
    releaseHolder();
    await expect(asyncOp).resolves.toBe('async-ok');
    expect(withRuntimeStatusFileLock(file, () => 'sync-after-release')).toBe('sync-after-release');
  } finally {
    releaseHolder();
    restore();
    await rm(dir, { recursive: true, force: true });
  }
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
  } finally {
    await store.close();
    await rm(configHome, { recursive: true, force: true });
  }
});

it('admitRunStatus does not hold per-run status.json lock across await against sync terminal writes', async () => {
  const configHome = await mkdtemp(join(tmpdir(), 'kodax-runtime-admit-sync-race-'));
  const startedAt = new Date().toISOString();
  const owner = { ownerId: 'owner', runtimeId: 'runtime', pid: process.pid, startedAt };
  const store = createRuntimePersistence({ configHome }, owner);
  const diagnostics: KodaXDiagnostic[] = [];
  const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
  try {
    for (let i = 0; i < 15; i += 1) {
      const run = { sessionId: 'session', runId: `admit-race-${i}`, provider: 'test', startedAt, phase: 'running' as const };
      const admitting = store.admitRunStatus(run);
      const terminal = store.saveRunStatus({ ...run, phase: 'completed', endedAt: new Date().toISOString() });
      const admitted = await admitting;
      expect(['running', 'completed']).toContain(admitted.phase);
      expect(terminal.phase).toBe('completed');
      expect(store.loadRunStatus(run.runId)?.status.phase).toBe('completed');
    }
    expect(diagnostics.filter((d) => d.source === 'runtime.status.lock')).toEqual([]);
  } finally {
    restore();
    await store.close();
    await rm(configHome, { recursive: true, force: true });
  }
});
