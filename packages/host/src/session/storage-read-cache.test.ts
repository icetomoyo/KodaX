import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { applySessionCompaction, createSessionLineage } from '@kodax-ai/agent';

import { FileSessionStorage } from './storage.js';

async function findSessionFile(sessionsDir: string, suffix: string): Promise<string | undefined> {
  for (const entry of await readdir(sessionsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      return path.join(sessionsDir, entry.name);
    }
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const found = await findSessionFile(path.join(sessionsDir, entry.name), suffix);
      if (found) return found;
    }
  }
  return undefined;
}

async function seedCompactedSession(storage: FileSessionStorage, sessionsDir: string, sessionId: string) {
  const initialMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = 0; i < 6; i += 1) {
    initialMessages.push({ role: 'user', content: `old user ${i}` });
    initialMessages.push({ role: 'assistant', content: `old assistant ${i} ` + 'x'.repeat(2048) });
  }
  await storage.save(sessionId, {
    title: 'Compacted Session',
    gitRoot: sessionsDir,
    messages: initialMessages,
    lineage: createSessionLineage(initialMessages),
    runtimeInfo: { workModeLocked: true },
  });
  const preCompact = await storage.load(sessionId);
  const retainedRecent = initialMessages.slice(-2);
  const compactedLineage = applySessionCompaction(
    preCompact!.lineage!,
    retainedRecent,
    { summary: 'Summary of earlier turns' },
  );
  await storage.save(sessionId, {
    ...preCompact!,
    messages: retainedRecent,
    lineage: compactedLineage,
  });
  const islandsPath = await findSessionFile(sessionsDir, `${sessionId}.islands.jsonl`);
  return { islandsPath };
}

describe('FileSessionStorage StableFileIdentity read and sidecar caches', () => {
  it('reuses cached main.jsonl and .islands.jsonl across input.submit -> load -> saveHostOwnedSnapshot on a compacted session', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-read-cache-compacted-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const sessionId = 'compacted-1';
      const { islandsPath } = await seedCompactedSession(storage, sessionsDir, sessionId);
      expect(islandsPath).toBeDefined();

      // Warm up sidecar cache with one read pass (simulates steady-state session in Space).
      await storage.readFullSnapshot(sessionId);

      const fsPromises = await import('node:fs/promises');
      const readFileSpy = vi.spyOn(fsPromises.default, 'readFile');
      try {
        readFileSpy.mockClear();

        // Simulate one full turn pre-LLM sequence:
        // 1. loadExecutable (load)
        const loaded1 = await storage.load(sessionId);
        expect(loaded1).not.toBeNull();
        // 2. appendInputMessage
        const appended = await storage.appendInputMessage(sessionId, {
          inputId: 'in-warm-1',
          message: { role: 'user', content: 'warm follow-up', inputId: 'in-warm-1' },
          matchesInput: (msg, id) => msg.inputId === id,
          onInputConflict: () => new Error('conflict'),
        });
        expect(appended).toBe(true);
        // 3. readGoalState
        const goal = await storage.readGoalState(sessionId);
        expect(goal.found).toBe(true);
        // 4. resolveInitialMessages (load)
        const loaded2 = await storage.load(sessionId);
        expect(loaded2?.messages.at(-1)?.content).toBe('warm follow-up');
        // 5. persistManagedBoundary (saveHostOwnedSnapshot no-op boundary)
        const saved = await storage.saveHostOwnedSnapshot(sessionId, {
          ...loaded2!,
          lineage: undefined,
        });
        expect(saved).toBe(true);

        const mainReadCalls = readFileSpy.mock.calls.filter(([p]) => String(p).endsWith(`${sessionId}.jsonl`));
        const islandsReadCalls = readFileSpy.mock.calls.filter(([p]) => String(p).endsWith(`${sessionId}.islands.jsonl`));

        // Warm turn must do <= 2 reads of main.jsonl (locked writes only; load/goal/resolveInitialMessages hit cache)
        // and 0 reads of .islands.jsonl!
        expect(mainReadCalls.length).toBeLessThanOrEqual(2);
        expect(islandsReadCalls.length).toBe(0);
      } finally {
        readFileSpy.mockRestore();
      }
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('isolates cached snapshots against caller in-place mutations and detects cross-process writes', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-read-cache-isolation-'));
    try {
      const storageA = new FileSessionStorage({ sessionsDir });
      const storageB = new FileSessionStorage({ sessionsDir });
      const sessionId = 'iso-1';
      await storageA.save(sessionId, {
        title: 'Isolation',
        gitRoot: sessionsDir,
        messages: [{ role: 'user', content: 'original text' }],
      });

      const first = await storageA.load(sessionId);
      expect(first).not.toBeNull();
      // Mutate returned object aggressively in place (including nested content blocks & lineage entries)
      first!.messages[0]!.content = 'MUTATED IN PLACE';
      first!.messages.push({ role: 'assistant', content: 'INJECTED' });
      first!.title = 'MUTATED TITLE';
      if (first!.lineage?.entries[0] && first!.lineage.entries[0].type === 'message') {
        first!.lineage.entries[0].message.content = 'MUTATED LINEAGE';
      }

      const second = await storageA.load(sessionId);
      expect(second?.title).toBe('Isolation');
      expect(second?.messages).toHaveLength(1);
      expect(second?.messages[0]?.content).toBe('original text');
      if (second?.lineage?.entries[0] && second.lineage.entries[0].type === 'message') {
        expect(second.lineage.entries[0].message.content).toBe('original text');
      }

      // Cross-process write via storageB must immediately invalidate storageA's cache
      await storageB.appendInputMessage(sessionId, {
        inputId: 'in-b',
        message: { role: 'user', content: 'from sibling process', inputId: 'in-b' },
        matchesInput: (msg, id) => msg.inputId === id,
        onInputConflict: () => new Error('conflict'),
      });
      const third = await storageA.load(sessionId);
      expect(third?.messages).toHaveLength(2);
      expect(third?.messages[1]?.content).toBe('from sibling process');
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('does not let a non-strict sidecar read with a corrupt tail poison strict validation', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-sidecar-strict-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const sessionId = 'strict-sidecar-1';
      const { islandsPath } = await seedCompactedSession(storage, sessionsDir, sessionId);
      expect(islandsPath).toBeDefined();

      // Append a malformed tail line simulating a crash during sidecar write
      await appendFile(islandsPath!, '{corrupt-json-tail\n', 'utf8');

      // Non-strict write/reconcile succeeds by skipping corrupt tail
      const appended = await storage.appendInputMessage(sessionId, {
        inputId: 'in-corrupt-tail',
        message: { role: 'user', content: 'after corrupt tail', inputId: 'in-corrupt-tail' },
        matchesInput: (msg, id) => msg.inputId === id,
        onInputConflict: () => new Error('conflict'),
      });
      expect(appended).toBe(true);

      // Strict readFullSnapshot MUST still detect the corrupt sidecar and NOT reuse non-strict cache
      await expect(storage.readFullSnapshot(sessionId)).rejects.toThrow();
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('isolates archivedSidecarCache from in-place mutations on loadFullLineage()', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-sidecar-isolation-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const sessionId = 'sidecar-iso-1';
      await seedCompactedSession(storage, sessionsDir, sessionId);

      // Warm sidecar cache and read full lineage
      const first = await storage.loadFullLineage(sessionId);
      expect(first).not.toBeNull();
      const firstArchivedMsg = first!.entries.find(
        (entry) => entry.type === 'message' && typeof entry.message.content === 'string' && entry.message.content.startsWith('old user 0'),
      );
      expect(firstArchivedMsg).toBeDefined();
      if (firstArchivedMsg?.type === 'message') {
        firstArchivedMsg.message.content = 'MUTATED ARCHIVED ENTRY';
      }

      // Second read from same storage instance must NOT see the mutation
      const second = await storage.loadFullLineage(sessionId);
      const secondArchivedMsg = second?.entries.find(
        (entry) => entry.type === 'message' && entry.id === firstArchivedMsg?.id,
      );
      expect(secondArchivedMsg?.type === 'message' && secondArchivedMsg.message.content).toBe('old user 0');
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('drops post-write sessionReadCache instead of binding stale data when external writer replaces file before post-write stat', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-postwrite-race-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const sessionId = 'race-postwrite-1';
      await storage.save(sessionId, {
        title: 'Title A',
        gitRoot: sessionsDir,
        messages: [{ role: 'user', content: 'seed' }],
      });
      const mainPath = await findSessionFile(sessionsDir, `${sessionId}.jsonl`);
      expect(mainPath).toBeDefined();

      // Prepare an external replacement file representing another writer committing Title B
      const siblingDir = await mkdtemp(path.join(tmpdir(), 'kodax-postwrite-sibling-'));
      let replacementBytes: string;
      try {
        const other = new FileSessionStorage({ sessionsDir: siblingDir });
        await other.save(sessionId, {
          title: 'External Title B',
          gitRoot: sessionsDir,
          messages: [
            { role: 'user', content: 'seed' },
            { role: 'user', content: 'from external writer B' },
          ],
        });
        const otherMain = await findSessionFile(siblingDir, `${sessionId}.jsonl`);
        replacementBytes = await readFile(otherMain!, 'utf8');
      } finally {
        await rm(siblingDir, { recursive: true, force: true });
      }

      // Inject replacement right when post-write statStableFileIdentity(targetPath) runs after writeSessionInternal commits
      const fsPromises = await import('node:fs/promises');
      const origStat = fsPromises.default.stat.bind(fsPromises.default);
      let injected = false;
      const origRename = fsPromises.default.rename.bind(fsPromises.default);
      let sawCommitRename = false;
      const renameSpy = vi.spyOn(fsPromises.default, 'rename').mockImplementation(async (from, to) => {
        const res = await origRename(from, to);
        if (String(to) === mainPath) {
          sawCommitRename = true;
        }
        return res;
      });
      const statSpy = vi.spyOn(fsPromises.default, 'stat').mockImplementation((async (...args: Parameters<typeof origStat>) => {
        if (sawCommitRename && !injected && String(args[0]) === mainPath) {
          injected = true;
          const tmp = `${mainPath}.external-b.tmp`;
          await writeFile(tmp, replacementBytes, 'utf8');
          await origRename(tmp, mainPath!);
        }
        return origStat(...args);
      }) as typeof origStat);

      try {
        await storage.save(sessionId, {
          title: 'Title A Updated',
          gitRoot: sessionsDir,
          messages: [{ role: 'user', content: 'from writer A' }],
        });
      } finally {
        renameSpy.mockRestore();
        statSpy.mockRestore();
      }

      expect(injected).toBe(true);
      // Subsequent load MUST observe External Title B, NOT stale Writer A bound to B's identity!
      const loaded = await storage.load(sessionId);
      expect(loaded?.title).toBe('External Title B');
      expect(loaded?.messages.at(-1)?.content).toBe('from external writer B');
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });

  it('does not skip archive reconciliation on an unchanged save when main contains a compacted placeholder that sidecar can heal', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-placeholder-heal-'));
    try {
      const storage = new FileSessionStorage({ sessionsDir });
      const sessionId = 'placeholder-heal-1';
      const initialLineage = createSessionLineage([
        { role: 'user', content: '[compacted]' },
        { role: 'assistant', content: 'kept answer' },
      ]);
      const placeholderEntry = initialLineage.entries[0]!;
      await storage.save(sessionId, {
        title: 'Heal Test',
        gitRoot: sessionsDir,
        messages: [
          { role: 'user', content: '[compacted]' },
          { role: 'assistant', content: 'kept answer' },
        ],
        lineage: initialLineage,
      });

      const mainPath = await findSessionFile(sessionsDir, `${sessionId}.jsonl`);
      expect(mainPath).toBeDefined();
      const islandsPath = mainPath!.replace(/\.jsonl$/, '.islands.jsonl');
      // Externally supply the exact original entry in `.islands.jsonl`
      await writeFile(
        islandsPath,
        `${JSON.stringify({
          _type: 'archived_entry',
          archiveBatchId: 'batch-heal-1',
          entry: {
            ...placeholderEntry,
            message: { role: 'user', content: 'restored exact message from archive' },
          },
        })}\n`,
        'utf8',
      );

      // An unchanged-content save MUST still reconcile placeholders against `.islands.jsonl`
      const before = await storage.load(sessionId);
      expect(before?.messages[0]?.content).toBe('[compacted]');
      await storage.saveHostOwnedSnapshot(sessionId, {
        ...before!,
        lineage: undefined,
      });

      const healed = await new FileSessionStorage({ sessionsDir }).load(sessionId);
      expect(healed?.messages[0]?.content).toBe('restored exact message from archive');
    } finally {
      await rm(sessionsDir, { recursive: true, force: true });
    }
  });
});
