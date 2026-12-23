import { FileSessionStorage } from './storage.js';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';

async function seedSessionFile(
  sessionsDir: string,
  projectKey: string,
  id: string,
  options: {
    readonly title: string;
    readonly createdAt: string;
    readonly lastMessageAt: string;
    readonly msgCount?: number;
    readonly archived?: boolean;
    readonly scope?: 'user' | 'managed-task-worker';
  },
): Promise<string> {
  const dir = options.archived
    ? path.join(sessionsDir, projectKey, 'archived')
    : path.join(sessionsDir, projectKey);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${id}.jsonl`);
  const meta = {
    _type: 'meta',
    title: options.title,
    createdAt: options.createdAt,
    lastMessageAt: options.lastMessageAt,
    activeMessageCount: options.msgCount ?? 2,
    scope: options.scope ?? 'user',
    gitRoot: `/projects/${projectKey}`,
    runtimeInfo: {
      canonicalRepoRoot: `/projects/${projectKey}`,
      workspaceRoot: `/projects/${projectKey}`,
    },
  };
  await writeFile(filePath, `${JSON.stringify(meta)}\n`, 'utf8');
  return filePath;
}

describe('FileSessionStorage list summary cache', () => {
  it('immediately reflects external appends, additions, archives, and deletions across instances', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-list-cache-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const fileA = await seedSessionFile(sessionsDir, 'proj-a', 'sess-a', {
        title: 'Old A',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastMessageAt: '2026-01-01T00:00:00.000Z',
        msgCount: 2,
      });
      await seedSessionFile(sessionsDir, 'proj-b', 'sess-b', {
        title: 'Initial B',
        createdAt: '2026-01-02T00:00:00.000Z',
        lastMessageAt: '2026-01-02T00:00:00.000Z',
        msgCount: 2,
      });

      // Wait briefly so mtime is past the racy-file-identity window and cache populates
      await new Promise((resolve) => setTimeout(resolve, 30));
      const first = await storage.list(undefined, { limit: 50 });
      expect(first.map((s) => [s.id, s.title, s.msgCount])).toEqual([
        ['sess-b', 'Initial B', 2],
        ['sess-a', 'Old A', 2],
      ]);

      // External append to existing file A (does NOT change parent dir mtime on NTFS)
      await appendFile(
        fileA,
        `${JSON.stringify({
          _type: 'meta_update',
          title: 'Updated A',
          activeMessageCount: 6,
          lastMessageAt: '2026-01-05T00:00:00.000Z',
        })}\n`,
        'utf8',
      );
      const afterAppend = await storage.list(undefined, { limit: 50 });
      expect(afterAppend.map((s) => [s.id, s.title, s.msgCount])).toEqual([
        ['sess-a', 'Updated A', 6],
        ['sess-b', 'Initial B', 2],
      ]);

      // External creation of file C
      await seedSessionFile(sessionsDir, 'proj-c', 'sess-c', {
        title: 'New C',
        createdAt: '2026-01-06T00:00:00.000Z',
        lastMessageAt: '2026-01-06T00:00:00.000Z',
        msgCount: 1,
      });
      const afterAdd = await storage.list(undefined, { limit: 50 });
      expect(afterAdd.map((s) => s.id)).toEqual(['sess-c', 'sess-a', 'sess-b']);

      // External deletion via another storage instance
      const other = new FileSessionStorage({ sessionsDir });
      await other.delete('sess-b');
      const afterDelete = await storage.list(undefined, { limit: 50 });
      expect(afterDelete.map((s) => s.id)).toEqual(['sess-c', 'sess-a']);
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('skips reopening unchanged jsonl files on warm list() and deduplicates concurrent list() scans', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-list-cache-hit-'));
    try {
      for (let i = 0; i < 10; i += 1) {
        await seedSessionFile(sessionsDir, `proj-${i % 3}`, `sess-${i}`, {
          title: `Session ${i}`,
          createdAt: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
          lastMessageAt: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
        });
      }
      // Advance wall clock past the 2s racy-witness window so seeded files act as historical sessions.
      const futureNow = Date.now() + 5_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);

      const storage = new FileSessionStorage({ sessionsDir });
      const fsPromises = await import('node:fs/promises');
      const openSpy = vi.spyOn(fsPromises.default, 'open');
      try {
        const first = await storage.list(undefined, { limit: 50 });
        expect(first).toHaveLength(10);
        expect(openSpy.mock.calls.length).toBeGreaterThanOrEqual(10);

        openSpy.mockClear();
        const second = await storage.list(undefined, { limit: 50 });
        expect(second).toHaveLength(10);
        // Warm cache hit must not open any unchanged .jsonl files!
        expect(openSpy).not.toHaveBeenCalled();

        // Single-flight: concurrent calls share one scan
        const readdirSpy = vi.spyOn(fsPromises.default, 'readdir');
        readdirSpy.mockClear();
        const [a, b, c] = await Promise.all([
          storage.list(undefined, { limit: 5 }),
          storage.list(undefined, { limit: 10 }),
          storage.list(undefined, { limit: 3 }),
        ]);
        expect(a).toHaveLength(5);
        expect(b).toHaveLength(10);
        expect(c).toHaveLength(3);
        // Top-level readdir runs once (not 3x)
        expect(readdirSpy).toHaveBeenCalledTimes(1);
        readdirSpy.mockRestore();
      } finally {
        openSpy.mockRestore();
        nowSpy.mockRestore();
      }
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('readListEntry returns active user session summary and ignores archived or worker sessions', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-list-entry-'));
    try {
      await seedSessionFile(sessionsDir, 'proj-a', 'active-1', {
        title: 'Active One',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastMessageAt: '2026-01-02T00:00:00.000Z',
        msgCount: 4,
      });
      await seedSessionFile(sessionsDir, 'proj-a', 'archived-1', {
        title: 'Archived One',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastMessageAt: '2026-01-02T00:00:00.000Z',
        archived: true,
      });
      await seedSessionFile(sessionsDir, 'proj-a', 'worker-1', {
        title: 'Worker One',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastMessageAt: '2026-01-02T00:00:00.000Z',
        scope: 'managed-task-worker',
      });

      const storage = new FileSessionStorage({ sessionsDir });
      const active = await storage.readListEntry('active-1');
      expect(active).toMatchObject({
        id: 'active-1',
        title: 'Active One',
        msgCount: 4,
        lastMessageAt: '2026-01-02T00:00:00.000Z',
      });
      expect(await storage.readListEntry('archived-1')).toBeNull();
      expect(await storage.readListEntry('worker-1')).toBeNull();
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('stays fast and non-blocking on warm list() even with thousands of leftover .lock.queue dirs', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-list-lockqueue-'));
    const writeLocksDir = path.join(sessionsDir, '.write-locks');
    const monitor = monitorEventLoopDelay({ resolution: 1 });
    try {
      await mkdir(writeLocksDir, { recursive: true });
      const totalSessions = 350;
      const totalLockQueues = 300;
      const projectCount = 10;
      for (let p = 0; p < projectCount; p += 1) {
        await mkdir(path.join(sessionsDir, `proj-${p}`), { recursive: true });
      }
      const seedBatch = 50;
      for (let i = 0; i < totalSessions; i += seedBatch) {
        await Promise.all(
          Array.from({ length: Math.min(seedBatch, totalSessions - i) }, (_, k) => {
            const idx = i + k;
            const id = `sess-${String(idx).padStart(4, '0')}`;
            const proj = `proj-${idx % projectCount}`;
            const filePath = path.join(sessionsDir, proj, `${id}.jsonl`);
            const meta = {
              _type: 'meta',
              title: `Session ${idx}`,
              createdAt: '2026-01-01T00:00:00.000Z',
              lastMessageAt: `2026-01-${String((idx % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
              activeMessageCount: 2,
              scope: 'user',
              gitRoot: `/projects/${proj}`,
            };
            return writeFile(filePath, `${JSON.stringify(meta)}\n`, 'utf8');
          }),
        );
      }
      for (let i = 0; i < totalLockQueues; i += seedBatch) {
        await Promise.all(
          Array.from({ length: Math.min(seedBatch, totalLockQueues - i) }, (_, k) => {
            const idx = i + k;
            const id = `sess-${String(idx).padStart(4, '0')}`;
            const key = createHash('sha256').update(id, 'utf8').digest('hex');
            return mkdir(path.join(writeLocksDir, `${key}.lock.queue`), { recursive: true });
          }),
        );
      }

      const futureNow = Date.now() + 5_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
      const storage = new FileSessionStorage({ sessionsDir });
      try {
        // Cold list populates caches + global traversal witness asynchronously
        const first = await storage.list(undefined, { limit: 50 });
        expect(first).toHaveLength(50);

        // Warm list must NOT touch .write-locks at all and must keep event-loop delay low
        const fsSync = await import('node:fs');
        const readdirSyncSpy = vi.spyOn(fsSync.default, 'readdirSync');
        const statSyncSpy = vi.spyOn(fsSync.default, 'statSync');
        readdirSyncSpy.mockClear();
        statSyncSpy.mockClear();
        monitor.reset();
        monitor.enable();
        const t0 = performance.now();
        const second = await storage.list(undefined, { limit: 50 });
        const elapsedMs = performance.now() - t0;
        monitor.disable();
        const maxDelayMs = monitor.max / 1e6;

        expect(second).toHaveLength(50);
        // Zero sync readdirSync on .write-locks during warm list
        expect(readdirSyncSpy).not.toHaveBeenCalled();
        // Only the single global topology root statSync (not 300+ per-queue stats)
        expect(statSyncSpy.mock.calls.length).toBeLessThan(10);
        expect(elapsedMs).toBeLessThan(200);
        expect(maxDelayMs).toBeLessThan(50);

        // Strict read still works with verified topology (cross-process consistency preserved)
        const loaded = await storage.read('sess-0001');
        expect(loaded?.title).toBe('Session 1');

        readdirSyncSpy.mockRestore();
        statSyncSpy.mockRestore();
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      monitor.disable();
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });
});
