import { createRuntimePersistence } from './persistence.js';
import { runtimeSessionActiveRunOwner } from './run-state.js';
import type { RuntimeRunStatus } from './types.js';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function makeRun(
  runId: string,
  phase: RuntimeRunStatus['phase'],
  overrides: Partial<RuntimeRunStatus> = {},
): RuntimeRunStatus {
  const now = new Date().toISOString();
  return {
    sessionId: 'session-1',
    runId,
    provider: 'test',
    startedAt: now,
    phase,
    ...(phase === 'completed' || phase === 'failed' || phase === 'cancelled' || phase === 'interrupted'
      ? { endedAt: now }
      : {}),
    ...overrides,
  };
}

describe('run-status-index performance and consistency', () => {
  it('keeps requiresRescan false across admit and terminal lifecycle without full rescans', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-lifecycle-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      // Seed clean index
      expect(await store.loadRunStatusesAsync({ activeOnly: true })).toEqual([]);
      for (let i = 0; i < 15; i += 1) {
        const runId = `run-${i}`;
        await store.admitRunStatus(makeRun(runId, 'running', { sessionOrder: i + 1 }));
        const indexDuring = JSON.parse(
          await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8'),
        ) as { requiresRescan: boolean; activeRunIds: string[]; pendingRunStatuses: unknown[] };
        expect(indexDuring.requiresRescan).toBe(false);
        expect(indexDuring.activeRunIds).toContain(runId);
        expect(indexDuring.pendingRunStatuses).toEqual([]);

        store.saveRunStatus(makeRun(runId, 'completed', { sessionOrder: i + 1 }));
        await store.flushRunStatusIndex();
        const indexAfter = JSON.parse(
          await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8'),
        ) as { requiresRescan: boolean; activeRunIds: string[]; recentRunIds: string[] };
        expect(indexAfter.requiresRescan).toBe(false);
        expect(indexAfter.activeRunIds).not.toContain(runId);
        expect(indexAfter.recentRunIds).toContain(runId);
      }

      const active = await store.loadRunStatusesAsync({ activeOnly: true });
      expect(active).toEqual([]);
      const all = await store.loadRunStatusesAsync();
      expect(all).toHaveLength(15);
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('still discovers a foreign run created outside the index lock', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-foreign-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      await store.admitRunStatus(makeRun('run-local', 'running'));
      expect((await store.loadRunStatusesAsync({ activeOnly: true })).map((entry) => entry.status.runId)).toEqual(['run-local']);

      // Simulate an external process creating a new run directory without touching run-status-index.json
      const foreignDir = path.join(store.runtimeDir, 'runs', 'run-foreign');
      await mkdir(foreignDir, { recursive: true });
      await writeFile(
        path.join(foreignDir, 'status.json'),
        JSON.stringify({
          ...makeRun('run-foreign', 'running'),
          _runtime: { revision: 1, owner: { ...owner, ownerId: 'foreign-owner' } },
        }),
        'utf8',
      );

      const active = await store.loadRunStatusesAsync({ activeOnly: true });
      expect(active.map((entry) => entry.status.runId).sort()).toEqual(['run-foreign', 'run-local']);
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('serializes concurrent admitRunStatus calls without deadlocking or losing runs', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-concurrent-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      await store.loadRunStatusesAsync({ activeOnly: true });
      const ids = Array.from({ length: 12 }, (_, idx) => `run-concurrent-${idx}`);
      await Promise.all(ids.map((id, idx) => store.admitRunStatus(makeRun(id, 'running', { sessionOrder: idx + 1 }))));

      const index = JSON.parse(
        await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8'),
      ) as { requiresRescan: boolean; activeRunIds: string[]; pendingRunStatuses: unknown[] };
      expect(index.requiresRescan).toBe(false);
      expect(index.pendingRunStatuses).toEqual([]);
      expect([...index.activeRunIds].sort()).toEqual([...ids].sort());

      const active = await store.loadRunStatusesAsync({ activeOnly: true });
      expect(active.map((entry) => entry.status.runId).sort()).toEqual([...ids].sort());
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('activeOnly fast path returns only unsettled runs when many historical terminal runs exist', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-active-only-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      const runsDir = path.join(store.runtimeDir, 'runs');
      await mkdir(runsDir, { recursive: true });
      const startedAt = new Date().toISOString();
      await Promise.all(Array.from({ length: 120 }, async (_, idx) => {
        const runId = `hist-${idx}`;
        const dir = path.join(runsDir, runId);
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, 'status.json'),
          JSON.stringify({
            sessionId: 'session-1',
            runId,
            provider: 'test',
            startedAt,
            endedAt: startedAt,
            phase: 'completed',
            _runtime: { revision: 1, owner },
          }),
          'utf8',
        );
      }));

      // Initial reconciliation builds the index once
      const initialActive = await store.loadRunStatusesAsync({ activeOnly: true });
      expect(initialActive).toEqual([]);

      // Admit one active run; activeOnly must return only that active run and keep index clean
      await store.admitRunStatus(makeRun('live-run', 'running'));
      const live = await store.loadRunStatusesAsync({ activeOnly: true });
      expect(live.map((entry) => entry.status.runId)).toEqual(['live-run']);

      // Finalize it; activeOnly must drop to empty
      store.saveRunStatus(makeRun('live-run', 'completed'));
      expect(await store.loadRunStatusesAsync({ activeOnly: true })).toEqual([]);
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('invokes onCommitted synchronously once status.json is visible and skips it on conflict', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-oncommit-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      let committedVisibleOnDisk = false;
      let commitCalls = 0;
      await store.admitRunStatus(makeRun('run-atomic', 'running'), undefined, () => {
        commitCalls += 1;
        committedVisibleOnDisk = store.loadRunStatus('run-atomic')?.status.phase === 'running';
      });
      expect(commitCalls).toBe(1);
      expect(committedVisibleOnDisk).toBe(true);

      // Re-admitting an already-existing terminal run returns the existing status without calling onCommitted
      store.saveRunStatus(makeRun('run-atomic', 'completed'));
      let conflictCommits = 0;
      const authoritative = await store.admitRunStatus(makeRun('run-atomic', 'running'), undefined, () => {
        conflictCommits += 1;
      });
      expect(authoritative.phase).toBe('completed');
      expect(conflictCommits).toBe(0);
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('commits synchronous stop and terminal writes while async activeOnly scans run concurrently', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-win-race-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    try {
      for (let i = 0; i < 25; i += 1) {
        const runId = `run-race-${i}`;
        await store.admitRunStatus(makeRun(runId, 'running', { sessionOrder: i + 1 }));
        const reader = store.loadRunStatusesAsync({ activeOnly: true });
        store.requestRunStop(runId, 'cancelled by test', owner.ownerId);
        const reader2 = store.loadRunStatusesAsync({ activeOnly: true });
        const terminal = store.saveRunStatus(makeRun(runId, 'completed', { sessionOrder: i + 1 }));
        expect(terminal.phase).toBe('completed');
        await Promise.all([reader, reader2]);
      }
      expect(await store.loadRunStatusesAsync({ activeOnly: true })).toEqual([]);
    } finally {
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('never collides on run-status-index.json.lock when terminal writes, active-owner checks, and locked index reconciliation overlap', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-no-collision-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      const seedIds = Array.from({ length: 40 }, (_, idx) => `seed-${idx}`);
      for (const [i, runId] of seedIds.entries()) {
        await store.admitRunStatus(makeRun(runId, 'running', { sessionId: `s-${i}`, sessionOrder: i + 1 }));
      }
      // Remove index file so loadRunStatusesAsync enters the locked async rebuild path.
      await rm(path.join(store.runtimeDir, 'run-status-index.json'), { force: true });

      const rebuild1 = store.loadRunStatusesAsync({ activeOnly: true });
      const rebuild2 = store.loadRunStatusesAsync();
      const ownerChecks: Array<Promise<unknown>> = [];
      for (const [i, runId] of seedIds.entries()) {
        store.saveRunStatus(makeRun(runId, 'completed', { sessionId: `s-${i}`, sessionOrder: i + 1 }));
        ownerChecks.push(runtimeSessionActiveRunOwner(`s-${i}`, new Map(), store));
      }
      await Promise.all([rebuild1, rebuild2, ...ownerChecks]);
      await store.flushRunStatusIndex();

      expect(await store.loadRunStatusesAsync({ activeOnly: true })).toEqual([]);
      expect(await runtimeSessionActiveRunOwner('s-0', new Map(), store)).toBeUndefined();
      expect(diagnostics.filter((d) =>
        d.source === 'runtime.status.lock'
        || (d.source === 'runtime.persistence' && d.message.includes('run-status index could not be updated')),
      )).toEqual([]);
    } finally {
      restore();
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });

  it('keeps requiresRescan false on direct saveRunStatus dir creation, retries failed flushes, and emits no post-close writes', async () => {
    const configHome = await mkdtemp(path.join(tmpdir(), 'kodax-run-index-resilience-'));
    const owner = { ownerId: 'owner-1', runtimeId: 'runtime-1', pid: process.pid, startedAt: new Date().toISOString() };
    const store = createRuntimePersistence({ configHome }, owner);
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      expect(await store.loadRunStatusesAsync({ activeOnly: true })).toEqual([]);
      store.saveRunStatus(makeRun('sync-created', 'running', { sessionOrder: 1 }));
      await store.flushRunStatusIndex();
      const index1 = JSON.parse(
        await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8'),
      ) as { requiresRescan: boolean; activeRunIds: string[] };
      expect(index1.requiresRescan).toBe(false);
      expect(index1.activeRunIds).toEqual(['sync-created']);

      const lockPath = path.join(store.runtimeDir, 'run-status-index.json.lock');
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'external-busy', createdAt: Date.now() }), 'utf8');
      store.saveRunStatus(makeRun('sync-created', 'completed', { sessionOrder: 1 }));
      await store.flushRunStatusIndex();
      await rm(lockPath, { force: true });

      await store.flushRunStatusIndex();
      const index2 = JSON.parse(
        await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8'),
      ) as { activeRunIds: string[] };
      expect(index2.activeRunIds).toEqual([]);

      const closing = store.close();
      store.saveRunStatus(makeRun('late-after-close', 'completed', { sessionOrder: 2 }));
      await closing;
      const snapshotAfterClose = await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 60));
      const snapshotLater = await readFile(path.join(store.runtimeDir, 'run-status-index.json'), 'utf8');
      expect(snapshotLater).toBe(snapshotAfterClose);
    } finally {
      restore();
      await store.close();
      await rm(configHome, { recursive: true, force: true });
    }
  });
});
