import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createSessionLineage, type KodaXMessage } from '@kodax-ai/agent';
import { saveRequiredSessionSnapshot } from '../../../coding/src/agent-runtime/middleware/session-snapshot.js';
import { FileSessionStorage } from './storage.js';
import { deriveProjectKeyFromRoot } from './project-key.js';
import { CACHE_MANIFEST_SUFFIX } from './conversation-page-cache-files.js';
import { readEffectiveSessionMetadata } from './resume-discovery.js';
import { readPersistedSessionFile } from './lineage-merge.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function setup(id: string): Promise<{ storage: FileSessionStorage; sessionsDir: string; mainPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-ui-history-append-'));
  roots.push(root);
  const sessionsDir = path.join(root, 'sessions');
  const storage = new FileSessionStorage({ sessionsDir });
  const messages = [{ role: 'user' as const, content: 'hello' }];
  await storage.save(id, { gitRoot: root, title: 'Display', messages, lineage: createSessionLineage(messages) });
  const mainPath = path.join(sessionsDir, deriveProjectKeyFromRoot(root).key, `${id}.jsonl`);
  return { storage, sessionsDir, mainPath };
}

function spyMainFileSyncs(
  mainPath: string,
  onSync?: (sync: () => Promise<void>, attempt: number) => Promise<void>,
): { get count(): number } {
  const open = fs.open;
  let count = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (file === mainPath && flags === 'r+') {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        count += 1;
        return onSync ? onSync(sync, count) : sync();
      });
    }
    return handle;
  });
  return { get count() { return count; } };
}

function spyMainFileReads(mainPath: string): {
  get readFileCount(): number;
  get handleReadFileCount(): number;
  get total(): number;
} {
  const readFile = fs.readFile;
  const open = fs.open;
  let readFileCount = 0;
  let handleReadFileCount = 0;
  vi.spyOn(fs, 'readFile').mockImplementation(((file: Parameters<typeof fs.readFile>[0], options?: Parameters<typeof fs.readFile>[1]) => {
    if (file === mainPath) readFileCount += 1;
    return readFile(file, options as never);
  }) as typeof fs.readFile);
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (file === mainPath) {
      const handleReadFile = handle.readFile.bind(handle);
      vi.spyOn(handle, 'readFile').mockImplementation(((options?: Parameters<typeof handle.readFile>[0]) => {
        handleReadFileCount += 1;
        return handleReadFile(options as never);
      }) as typeof handle.readFile);
    }
    return handle;
  });
  return {
    get readFileCount() { return readFileCount; },
    get handleReadFileCount() { return handleReadFileCount; },
    get total() { return readFileCount + handleReadFileCount; },
  };
}

it('grows a linear Host snapshot by its new messages and restores the entire conversation', async () => {
  const { storage, sessionsDir, mainPath } = await setup('linear');
  const messages = [
    { role: 'user' as const, content: 'hello' },
    { role: 'assistant' as const, content: 'x'.repeat(128 * 1024) },
  ];
  const snapshot = { gitRoot: path.dirname(sessionsDir), title: 'Display', messages };
  await storage.save('linear', snapshot);
  const before = await fs.readFile(mainPath);
  for (let i = 0; i < 6; i++) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', content: '消息 ' + i });
    await storage.save('linear', snapshot);
  }
  const after = await fs.readFile(mainPath);
  expect(after.subarray(0, before.length).equals(before)).toBe(true);
  expect(after.length - before.length).toBeLessThan(8192);
  expect((await new FileSessionStorage({ sessionsDir }).load('linear'))?.messages).toMatchObject(messages);
});

it('keeps the latest title visible to resume discovery after appending a Host message', async () => {
  const { storage, sessionsDir, mainPath } = await setup('resume-title');
  const baseline = await storage.prepareSessionAppend('resume-title');
  if (!baseline) throw new Error('Missing Session append boundary');
  await storage.appendPreparedSessionTail('resume-title', {
    baseline, title: 'Renamed', activeEntryId: baseline.activeEntryId, lineageEntries: [],
  });
  await storage.save('resume-title', {
    title: 'Renamed', gitRoot: path.dirname(sessionsDir),
    messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'reply' }],
  });
  expect(await readEffectiveSessionMetadata(mainPath)).toMatchObject({ title: 'Renamed', activeMessageCount: 2 });
});

it('saves the canonical snapshot even when the cache manifest is temporarily unreadable', async () => {
  const { storage, sessionsDir } = await setup('cache-read');
  const open = fs.open;
  let failed = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    if (!failed && String(file).endsWith(CACHE_MANIFEST_SUFFIX) && flags === 'r') {
      failed = true;
      throw Object.assign(new Error('Cache busy'), { code: 'EBUSY' });
    }
    return open(file, flags, mode);
  });
  const messages = [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: 'saved' }];
  await storage.save('cache-read', { title: 'Display', gitRoot: path.dirname(sessionsDir), messages });
  expect(failed).toBe(true);
  expect((await new FileSessionStorage({ sessionsDir }).load('cache-read'))?.messages).toMatchObject(messages);
});

it('keeps the old conversation on sync failure and retries the message exactly once', async () => {
  const { storage, sessionsDir, mainPath } = await setup('retry');
  const original = await fs.readFile(mainPath);
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (file === mainPath && flags === 'r+') {
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('sync failed'));
    }
    return handle;
  });
  const messages = [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: 'retry' }];
  const data = { title: 'Display', gitRoot: path.dirname(sessionsDir), messages };
  await expect(storage.save('retry', data)).rejects.toThrow('sync failed');
  vi.restoreAllMocks();
  expect(await fs.readFile(mainPath)).toEqual(original);
  await storage.save('retry', data);
  expect((await new FileSessionStorage({ sessionsDir }).load('retry'))?.messages).toMatchObject(messages);
});

it('preserves prepared display history in discovery after subsequent snapshot saves', async () => {
  const { storage, sessionsDir, mainPath } = await setup('resume-ui');
  const baseline = await storage.prepareSessionAppend('resume-ui');
  if (!baseline) throw new Error('Missing Session append boundary');
  const uiHistory = [{ type: 'info' as const, text: 'progress' }];
  await storage.appendPreparedSessionTail('resume-ui', {
    baseline, title: 'Display', activeEntryId: baseline.activeEntryId, lineageEntries: [], uiHistory,
  });
  const messages = [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: 'reply' }];
  const data = { gitRoot: path.dirname(sessionsDir), title: 'Display', messages };
  await storage.save('resume-ui', data);
  expect((await readEffectiveSessionMetadata(mainPath))?.uiHistory).toMatchObject(uiHistory);
  const repaired = await fs.readFile(mainPath, 'utf8');
  messages.push({ role: 'user', content: 'next' });
  await storage.save('resume-ui', data);
  expect((await fs.readFile(mainPath, 'utf8')).startsWith(repaired)).toBe(true);
  expect((await readEffectiveSessionMetadata(mainPath))?.uiHistory).toMatchObject(uiHistory);
});

it('ignores a pending timestamp on a legacy snapshot without an active id', async () => {
  const { mainPath } = await setup('legacy-time');
  const pending = { _type: 'lineage_entry', entry: { type: 'message', id: 'pending',
    message: { role: 'assistant', timestamp: '2026-01-01T00:00:00Z' } }, pendingSnapshot: true };
  await fs.writeFile(mainPath, '{"_type":"meta"}\n' + JSON.stringify(pending));
  expect((await readEffectiveSessionMetadata(mainPath))?.lastMessageAt).toBeUndefined();
});

it.each([0, 7])('handles a short write of %i bytes without partial messages', async limit => {
  const { storage, sessionsDir, mainPath } = await setup('short');
  const original = await fs.readFile(mainPath);
  const open = fs.open;
  let shortened = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (file === mainPath && flags === 'r+') {
      const write = handle.write.bind(handle);
      const writer: {
        write(buffer: Buffer, offset: number, length: number, position: number):
          Promise<{ bytesWritten: number; buffer: Buffer }>;
      } = handle;
      vi.spyOn(writer, 'write').mockImplementationOnce((buffer, offset, length, position) => {
        shortened = true;
        return write(buffer, offset, Math.min(limit, length), position);
      });
    }
    return handle;
  });
  const messages = [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: '答复' }];
  const saving = storage.save('short', { gitRoot: path.dirname(sessionsDir), title: 'Display', messages });
  if (limit === 0) {
    await expect(saving).rejects.toThrow('no progress');
    expect(await fs.readFile(mainPath)).toEqual(original);
    return;
  }
  await saving;
  expect(shortened).toBe(true);
  expect((await new FileSessionStorage({ sessionsDir }).readFullSnapshot('short'))?.data.messages).toMatchObject(messages);
});

it.each(['open brace', 'open quote', 'partial marker', 'partial entry', 'entry only', 'partial metadata'] as const)(
  'recovers the previous turn without an orphan on retry after a torn snapshot (%s)', async cut => {
    const { storage, sessionsDir, mainPath } = await setup('interrupted');
    const snapshot = { title: 'Display', gitRoot: path.dirname(sessionsDir),
      messages: [{ role: 'user' as const, content: 'hello' }, { role: 'assistant' as const, content: 'first' }] };
    await storage.save('interrupted', snapshot);
    const original = (await fs.stat(mainPath)).size;
    snapshot.messages.push({ role: 'user', content: 'retry'.repeat(200) });
    await storage.save('interrupted', snapshot);
    const appended = (await fs.readFile(mainPath)).subarray(original);
    const meta = appended.lastIndexOf(10);
    expect(meta).toBeGreaterThan(1000);
    const offsets = { 'open brace': 2, 'open quote': 3, 'partial marker': 12,
      'partial entry': 100, 'entry only': meta, 'partial metadata': meta + 80 };
    await fs.truncate(mainPath, original + offsets[cut]);
    const cold = new FileSessionStorage({ sessionsDir });
    const prior = await cold.readFullSnapshot('interrupted');
    expect(prior?.lineage?.entries).toHaveLength(2);
    expect(prior?.data.messages).toMatchObject(snapshot.messages.slice(0, 2));
    expect((await readEffectiveSessionMetadata(mainPath))?.activeMessageCount).toBe(2);
    await cold.save('interrupted', snapshot);
    const restored = await new FileSessionStorage({ sessionsDir }).readFullSnapshot('interrupted');
    expect(restored?.lineage?.entries).toHaveLength(3);
    expect(restored?.data.messages).toMatchObject(snapshot.messages);
  });

it('commits two new messages together and recovers neither from a torn batch', async () => {
  const { storage, sessionsDir, mainPath } = await setup('batch');
  const original = await fs.readFile(mainPath);
  const messages: KodaXMessage[] = [{ role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: { path: 'demo.ts' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '结果 🌳' }] }];
  const data = { title: 'Display', gitRoot: path.dirname(sessionsDir), messages };
  await storage.save('batch', data);
  const saved = await fs.readFile(mainPath);
  expect(saved.subarray(0, original.length).equals(original)).toBe(true);
  expect((await new FileSessionStorage({ sessionsDir }).load('batch'))?.messages).toMatchObject(messages);
  // Exercise the actual strict parser at every byte, including within UTF-8 sequences.
  for (let end = original.length; end < saved.length; end++) {
    const parsed = await readPersistedSessionFile(mainPath, true, saved.toString('utf8', 0, end));
    expect(parsed?.lineageEntries.length, `cut at byte ${end}`).toBe(1);
  }
  const second = saved.indexOf(10, original.length + 1);
  const commit = saved.lastIndexOf(10);
  expect(second).toBeLessThan(commit);
  const mismatch = saved.toString('utf8', 0, commit) + '\n{"_type":"meta_update","activeEntryId":"wrong"}';
  await expect(readPersistedSessionFile(mainPath, true, mismatch)).rejects.toMatchObject({ code: 'data_corrupt' });
  for (const end of [second, second + 2, second + 70, commit, commit + 2, saved.length - 1]) {
    await fs.writeFile(mainPath, saved.subarray(0, end));
    const cold = new FileSessionStorage({ sessionsDir });
    expect((await cold.readFullSnapshot('batch'))?.lineage?.entries).toHaveLength(1);
    expect((await readEffectiveSessionMetadata(mainPath))?.activeMessageCount).toBe(1);
  }
  await new FileSessionStorage({ sessionsDir }).save('batch', data);
  expect((await new FileSessionStorage({ sessionsDir }).readFullSnapshot('batch'))?.lineage?.entries).toHaveLength(3);
});

it('rejects unrelated corrupt records during strict reads', async () => {
  const { sessionsDir, mainPath } = await setup('invalid');
  await fs.appendFile(mainPath, '\n{"somethingElse":');
  await expect(new FileSessionStorage({ sessionsDir }).readFullSnapshot('invalid')).rejects.toThrow('Malformed');
});

it('skips rewriting the main file and keeps a prepared append baseline valid on an unchanged snapshot save', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-save');
  const baseline = await storage.prepareSessionAppend('noop-save');
  if (!baseline) throw new Error('Missing Session append boundary');
  const beforeStat = await fs.stat(mainPath, { bigint: true });
  const beforeBytes = await fs.readFile(mainPath);
  const renameSpy = vi.spyOn(fs, 'rename');
  const mainSyncs = spyMainFileSyncs(mainPath);

  await storage.save('noop-save', {
    gitRoot: path.dirname(sessionsDir),
    title: 'Display',
    messages: [{ role: 'user', content: 'hello' }],
  });

  const afterStat = await fs.stat(mainPath, { bigint: true });
  expect(afterStat.ino).toBe(beforeStat.ino);
  expect(afterStat.size).toBe(beforeStat.size);
  expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
  expect(afterStat.ctimeNs).toBe(beforeStat.ctimeNs);
  expect(await fs.readFile(mainPath)).toEqual(beforeBytes);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  expect(mainSyncs.count).toBe(0);

  const nextBaseline = await storage.appendPreparedSessionTail('noop-save', {
    baseline,
    title: 'Display',
    activeEntryId: baseline.activeEntryId,
    lineageEntries: [],
  });
  expect(nextBaseline).not.toBeNull();
});

it('fsyncs an unsynced script receipt on saveRequiredSessionSnapshot without rewriting, then skips repeat syncs', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-script-sync');
  const root = path.dirname(sessionsDir);
  const receipt = { id: 'rcpt-1', extensionId: 'kodax.script', type: 'call.settled', ts: 1, data: 'ok' };
  expect(await storage.appendSessionRecords('noop-script-sync', [receipt])).toBe(true);

  const beforeStat = await fs.stat(mainPath, { bigint: true });
  const beforeBytes = await fs.readFile(mainPath);
  const renameSpy = vi.spyOn(fs, 'rename');
  const mainSyncs = spyMainFileSyncs(mainPath);

  const options = {
    provider: 'anthropic',
    session: { id: 'noop-script-sync', persistedByHost: false, storage },
    context: { gitRoot: root, executionCwd: root },
  };
  const data = {
    messages: [{ role: 'user' as const, content: 'hello' }],
    title: 'Display',
    gitRoot: root,
  };

  await saveRequiredSessionSnapshot(options, 'noop-script-sync', data);
  expect(mainSyncs.count).toBe(1);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeStat.ino);
  expect(await fs.readFile(mainPath)).toEqual(beforeBytes);
  expect((await new FileSessionStorage({ sessionsDir }).load('noop-script-sync'))?.extensionRecords).toEqual([receipt]);

  await saveRequiredSessionSnapshot(options, 'noop-script-sync', data);
  expect(mainSyncs.count).toBe(1);
});

it('fsyncs an unsynced prepared tail on an unchanged save and preserves the successor baseline', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-prepared-sync');
  const root = path.dirname(sessionsDir);
  const baseline = await storage.prepareSessionAppend('noop-prepared-sync');
  if (!baseline) throw new Error('Missing Session append boundary');
  const appended = await storage.appendPreparedSessionTail('noop-prepared-sync', {
    baseline,
    title: 'Display',
    activeEntryId: 'entry-prepared-1',
    lineageEntries: [{
      type: 'message',
      id: 'entry-prepared-1',
      parentId: baseline.activeEntryId,
      timestamp: '2026-12-15T00:00:00.000Z',
      message: { role: 'assistant', content: 'prepared reply' },
    }],
  });
  if (!appended) throw new Error('Missing successor prepared baseline');

  const beforeStat = await fs.stat(mainPath, { bigint: true });
  const beforeBytes = await fs.readFile(mainPath);
  const renameSpy = vi.spyOn(fs, 'rename');
  const mainSyncs = spyMainFileSyncs(mainPath);

  await storage.save('noop-prepared-sync', {
    gitRoot: root,
    title: 'Display',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'prepared reply' },
    ],
  });

  expect(mainSyncs.count).toBe(1);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeStat.ino);
  expect(await fs.readFile(mainPath)).toEqual(beforeBytes);

  const followUp = await storage.appendPreparedSessionTail('noop-prepared-sync', {
    baseline: appended,
    title: 'Display',
    activeEntryId: appended.activeEntryId,
    lineageEntries: [],
  });
  expect(followUp).not.toBeNull();
});

it('fsyncs on a cold-instance unchanged save without rewriting, then skips repeat syncs', async () => {
  const { sessionsDir, mainPath } = await setup('noop-cold-sync');
  const root = path.dirname(sessionsDir);
  const cold = new FileSessionStorage({ sessionsDir });
  const beforeStat = await fs.stat(mainPath, { bigint: true });
  const beforeBytes = await fs.readFile(mainPath);
  const renameSpy = vi.spyOn(fs, 'rename');
  const mainSyncs = spyMainFileSyncs(mainPath);

  const snapshot = { gitRoot: root, title: 'Display', messages: [{ role: 'user' as const, content: 'hello' }] };
  await cold.save('noop-cold-sync', snapshot);
  expect(mainSyncs.count).toBe(1);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeStat.ino);
  expect(await fs.readFile(mainPath)).toEqual(beforeBytes);
  expect(await cold.prepareSessionAppend('noop-cold-sync')).not.toBeNull();

  await cold.save('noop-cold-sync', snapshot);
  expect(mainSyncs.count).toBe(1);
});

it('propagates fsync failures on an unchanged required snapshot save and retries cleanly', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-sync-fail');
  const root = path.dirname(sessionsDir);
  const receipt = { id: 'rcpt-fail', extensionId: 'kodax.script', type: 'call.settled', ts: 2, data: 'pending' };
  expect(await storage.appendSessionRecords('noop-sync-fail', [receipt])).toBe(true);

  const mainSyncs = spyMainFileSyncs(mainPath, async (sync, attempt) => {
    if (attempt === 1) throw new Error('no-op sync failed');
    return sync();
  });

  const options = {
    provider: 'anthropic',
    session: { id: 'noop-sync-fail', persistedByHost: false, storage },
    context: { gitRoot: root, executionCwd: root },
  };
  const data = {
    messages: [{ role: 'user' as const, content: 'hello' }],
    title: 'Display',
    gitRoot: root,
  };

  await expect(saveRequiredSessionSnapshot(options, 'noop-sync-fail', data)).rejects.toThrow('no-op sync failed');
  expect(mainSyncs.count).toBe(1);

  await saveRequiredSessionSnapshot(options, 'noop-sync-fail', data);
  expect(mainSyncs.count).toBe(2);

  await saveRequiredSessionSnapshot(options, 'noop-sync-fail', data);
  expect(mainSyncs.count).toBe(2);
});

it('rejects with data_changed when main.jsonl is replaced during a no-op fsync', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-sync-replaced');
  const root = path.dirname(sessionsDir);
  const receipt = { id: 'rcpt-race', extensionId: 'kodax.script', type: 'call.settled', ts: 3, data: 'race' };
  expect(await storage.appendSessionRecords('noop-sync-replaced', [receipt])).toBe(true);

  const replacementPath = `${mainPath}.external-replacement`;
  const replacementBytes = await fs.readFile(mainPath);
  const open = fs.open;
  let replaced = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (!replaced && file === mainPath && flags === 'r+') {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        if (!replaced) {
          replaced = true;
          await fs.writeFile(replacementPath, Buffer.concat([replacementBytes, Buffer.from('\n')]));
          await fs.rename(replacementPath, mainPath);
        }
      });
    }
    return handle;
  });

  const options = {
    provider: 'anthropic',
    session: { id: 'noop-sync-replaced', persistedByHost: false, storage },
    context: { gitRoot: root, executionCwd: root },
  };
  await expect(saveRequiredSessionSnapshot(options, 'noop-sync-replaced', {
    messages: [{ role: 'user', content: 'hello' }],
    title: 'Display',
    gitRoot: root,
  })).rejects.toMatchObject({ code: 'data_changed' });
  expect(replaced).toBe(true);
});

it('recovers incomplete tool calls on saveRequiredSessionSnapshot when consecutiveErrors > 0 without an active Actor', async () => {
  const { storage, sessionsDir } = await setup('host-recover-incomplete-tool');
  const root = path.dirname(sessionsDir);
  const messagesWithIncompleteTool: KodaXMessage[] = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'read', input: { path: 'a.ts' } }] },
  ];
  await storage.save('host-recover-incomplete-tool', {
    gitRoot: root,
    title: 'Display',
    messages: messagesWithIncompleteTool,
    errorMetadata: { lastError: 'interrupted', lastErrorTime: 1, consecutiveErrors: 1 },
  });

  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'host-recover-incomplete-tool', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'host-recover-incomplete-tool',
    {
      messages: [{ role: 'user', content: 'hello' }],
      title: 'Display',
      errorMetadata: undefined,
    },
  );

  const reloaded = await new FileSessionStorage({ sessionsDir }).load('host-recover-incomplete-tool');
  expect(reloaded?.messages).toMatchObject([{ role: 'user', content: 'hello' }]);
  expect(reloaded?.errorMetadata).toBeUndefined();

  // Active Actor owner still protects incomplete tool_use from premature cleanup.
  const activeActorId = 'host-recover-active-actor';
  await storage.save(activeActorId, {
    gitRoot: root,
    title: 'Display',
    messages: messagesWithIncompleteTool,
    errorMetadata: { lastError: 'interrupted', lastErrorTime: 1, consecutiveErrors: 1 },
    actorSnapshot: {
      schemaVersion: 2,
      sessionId: activeActorId,
      revision: 1,
      owner: { ownerId: 'owner-1', pid: process.pid, acquiredAt: '2026-12-15T00:00:00.000Z' },
      turns: [],
    },
  });
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: activeActorId, persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    activeActorId,
    {
      messages: [{ role: 'user', content: 'hello' }],
      title: 'Display',
      errorMetadata: undefined,
    },
  );
  const protectedSession = await new FileSessionStorage({ sessionsDir }).load(activeActorId);
  expect(protectedSession?.messages).toMatchObject(messagesWithIncompleteTool);
});

it('preserves concurrent history appended before an unsafe Host error snapshot acquires the lock', async () => {
  const { storage, sessionsDir } = await setup('host-unsafe-error-concurrent');
  const root = path.dirname(sessionsDir);
  const other = new FileSessionStorage({ sessionsDir });
  await other.save('host-unsafe-error-concurrent', {
    gitRoot: root,
    title: 'Display',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'committed reply from peer' },
    ],
  });

  const loadSpy = vi.spyOn(storage, 'load');
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'host-unsafe-error-concurrent', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'host-unsafe-error-concurrent',
    {
      messages: [],
      title: 'Display',
      errorMetadata: { lastError: 'stream crashed', lastErrorTime: 2, consecutiveErrors: 1 },
    },
  );
  expect(loadSpy).not.toHaveBeenCalled();

  const reloaded = await new FileSessionStorage({ sessionsDir }).load('host-unsafe-error-concurrent');
  expect(reloaded?.messages).toMatchObject([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'committed reply from peer' },
  ]);
  expect(reloaded?.errorMetadata).toMatchObject({ lastError: 'stream crashed', consecutiveErrors: 1 });
});

it('performs a single main.jsonl read on linear saveRequiredSessionSnapshot and preserves Host identity, delete, and draft semantics', async () => {
  const { storage, sessionsDir, mainPath } = await setup('single-read-host-save');
  const root = path.dirname(sessionsDir);
  const hostRuntimeInfo = {
    canonicalRepoRoot: root,
    workspaceRoot: root,
    executionCwd: root,
    surface: 'cli' as const,
    profileId: 'default',
  };
  await storage.save('single-read-host-save', {
    gitRoot: root,
    title: 'Host Kept Title',
    runtimeInfo: hostRuntimeInfo,
    messages: [{ role: 'user', content: 'hello' }],
  });

  const beforeBytes = await fs.readFile(mainPath);
  const reads = spyMainFileReads(mainPath);

  const options = {
    provider: 'anthropic',
    session: { id: 'single-read-host-save', persistedByHost: false, storage },
    context: { executionCwd: path.join(root, 'other-subdir') },
  };
  await saveRequiredSessionSnapshot(options, 'single-read-host-save', {
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'reply' },
    ],
    title: 'Turn Prompt Should Not Replace Title',
    gitRoot: path.join(root, 'wrong-repo'),
    errorMetadata: undefined,
  });

  expect(reads.readFileCount).toBe(1);
  expect(reads.handleReadFileCount).toBe(0);
  expect(reads.total).toBe(1);
  vi.restoreAllMocks();

  const reloaded = await new FileSessionStorage({ sessionsDir }).load('single-read-host-save');
  expect(reloaded?.title).toBe('Host Kept Title');
  expect(reloaded?.gitRoot).toBe(root);
  expect(reloaded?.runtimeInfo).toMatchObject(hostRuntimeInfo);
  expect(reloaded?.errorMetadata).toBeUndefined();
  expect(reloaded?.messages).toHaveLength(2);
  expect((await fs.readFile(mainPath)).length).toBeGreaterThan(beforeBytes.length);

  // Refuses to recreate a deleted Session.
  await storage.delete('single-read-host-save');
  await expect(saveRequiredSessionSnapshot(options, 'single-read-host-save', {
    messages: [{ role: 'user', content: 'hello' }],
    title: 'Resurrected',
  })).rejects.toThrow('was removed');
  expect(await new FileSessionStorage({ sessionsDir }).load('single-read-host-save')).toBeNull();

  // Promotes an existing draft while preserving its Host-owned identity.
  await storage.createDraft('host-draft-save', {
    gitRoot: root,
    title: 'Draft Host Title',
    runtimeInfo: hostRuntimeInfo,
    messages: [],
  });
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'host-draft-save', persistedByHost: false, storage },
      context: { executionCwd: path.join(root, 'other-subdir') },
    },
    'host-draft-save',
    {
      messages: [{ role: 'user', content: 'first prompt' }],
      title: 'Overwritten Title',
    },
  );
  expect(storage.isDraft('host-draft-save')).toBe(false);
  const promoted = await new FileSessionStorage({ sessionsDir }).load('host-draft-save');
  expect(promoted?.title).toBe('Draft Host Title');
  expect(promoted?.gitRoot).toBe(root);
  expect(promoted?.runtimeInfo).toMatchObject(hostRuntimeInfo);
  expect(promoted?.messages).toMatchObject([{ role: 'user', content: 'first prompt' }]);
});

it('eliminates duplicate pre-save read in mutateUiHistory and isolates callback mutations on session.uiHistory', async () => {
  const { storage, sessionsDir, mainPath } = await setup('single-read-ui-history');
  await storage.mutateUiHistory(
    'single-read-ui-history',
    () => [{ type: 'info', text: 'initial' }],
    { append: false },
  );

  const reads = spyMainFileReads(mainPath);
  const found = await storage.mutateUiHistory(
    'single-read-ui-history',
    (_, session) => {
      const ui = session.uiHistory as Array<{ type: 'info'; text: string }>;
      ui.push({ type: 'info', text: 'mutated-via-session' });
      return [...ui];
    },
    { append: false },
  );
  expect(found).toBe(true);
  // 1 pre-save fs.readFile + 1 post-write handle.readFile in rebuildConversationCache.
  expect(reads.readFileCount).toBe(1);
  expect(reads.handleReadFileCount).toBe(1);
  vi.restoreAllMocks();

  expect((await new FileSessionStorage({ sessionsDir }).load('single-read-ui-history'))?.uiHistory)
    .toMatchObject([{ type: 'info', text: 'initial' }, { type: 'info', text: 'mutated-via-session' }]);
});

it('does not skip unchanged-message saves when errorMetadata is explicitly cleared', async () => {
  const { storage, sessionsDir } = await setup('noop-clear-error');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  await storage.save('noop-clear-error', {
    gitRoot: root,
    title: 'Display',
    messages: [msg],
    errorMetadata: { lastError: 'boom', lastErrorTime: 1, consecutiveErrors: 1 },
  });
  await storage.save('noop-clear-error', {
    gitRoot: root,
    title: 'Display',
    messages: [msg],
    errorMetadata: undefined,
  });
  expect((await new FileSessionStorage({ sessionsDir }).load('noop-clear-error'))?.errorMetadata).toBeUndefined();
});

it('does not skip unchanged-message saves when extensionRecords change', async () => {
  const { storage, sessionsDir } = await setup('noop-ext-record');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  const record = { id: 'ext-1', extensionId: 'kodax.script', type: 'call.settled', ts: 1, data: 'ok' };
  await storage.save('noop-ext-record', {
    gitRoot: root,
    title: 'Display',
    messages: [msg],
    extensionRecords: [record],
  });
  expect((await new FileSessionStorage({ sessionsDir }).load('noop-ext-record'))?.extensionRecords).toEqual([record]);
});

it('does not skip unchanged-message saves when a pending UI history delta needs folding', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-ui-fold');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  await storage.mutateUiHistory('noop-ui-fold', () => [{ type: 'info', text: 'checkpoint' }], { append: true });
  const beforeFold = await fs.stat(mainPath, { bigint: true });
  await storage.save('noop-ui-fold', { gitRoot: root, title: 'Display', messages: [msg] });
  const afterFold = await fs.stat(mainPath, { bigint: true });
  expect(afterFold.ino).not.toBe(beforeFold.ino);
  expect((await readEffectiveSessionMetadata(mainPath))?.uiHistory).toMatchObject([{ type: 'info', text: 'checkpoint' }]);
});

it('does not skip unchanged-message saves when a torn uncommitted EOF tail needs repair', async () => {
  const { sessionsDir, mainPath } = await setup('noop-torn-eof');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  await fs.appendFile(mainPath, '\n{"pendingSnapshot":true,"_type":"lineage_entry","entry":');
  const cold = new FileSessionStorage({ sessionsDir });
  await cold.save('noop-torn-eof', { gitRoot: root, title: 'Display', messages: [msg] });
  expect((await fs.readFile(mainPath, 'utf8')).includes('pendingSnapshot')).toBe(false);
  expect((await new FileSessionStorage({ sessionsDir }).readFullSnapshot('noop-torn-eof'))?.lineage?.entries).toHaveLength(1);
});

it('initializes appendState on a cold-instance unchanged save', async () => {
  const { sessionsDir } = await setup('noop-cold-init');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  const cold = new FileSessionStorage({ sessionsDir });
  await cold.save('noop-cold-init', { gitRoot: root, title: 'Display', messages: [msg] });
  expect(await cold.prepareSessionAppend('noop-cold-init')).not.toBeNull();
});

it('does not skip draft promotion on an unchanged user message', async () => {
  const { storage, sessionsDir } = await setup('noop-draft-seed');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  await storage.createDraft('draft-promote', { gitRoot: root, title: 'Draft', messages: [msg] });
  expect(storage.isDraft('draft-promote')).toBe(true);
  await storage.save('draft-promote', { gitRoot: root, title: 'Draft', messages: [msg] });
  expect(storage.isDraft('draft-promote')).toBe(false);
  expect((await new FileSessionStorage({ sessionsDir }).load('draft-promote'))?.messages).toMatchObject([msg]);
});

it('skips physical rewrite on idempotent appendInputMessage retry and rejects conflicting content', async () => {
  const { storage, sessionsDir, mainPath } = await setup('input-retry');
  const msg: KodaXMessage = { role: 'user', content: 'run tests', inputId: 'inp-1', timestamp: new Date().toISOString() };
  const matchesInput = (m: KodaXMessage, id: string) => m.inputId === id;
  const onInputConflict = () => new Error('conflict');

  const beforeAppend = await fs.readFile(mainPath);
  expect(await storage.appendInputMessage('input-retry', {
    inputId: 'inp-1',
    message: msg,
    matchesInput,
    onInputConflict,
  })).toBe(true);
  const afterAppend = await fs.readFile(mainPath);
  expect(afterAppend.subarray(0, beforeAppend.length).equals(beforeAppend)).toBe(true);

  const statBeforeRetry = await fs.stat(mainPath, { bigint: true });
  expect(await storage.appendInputMessage('input-retry', {
    inputId: 'inp-1',
    message: msg,
    matchesInput,
    onInputConflict,
  })).toBe(true);
  const statAfterRetry = await fs.stat(mainPath, { bigint: true });
  expect(statAfterRetry.ino).toBe(statBeforeRetry.ino);
  expect(statAfterRetry.size).toBe(statBeforeRetry.size);

  await expect(storage.appendInputMessage('input-retry', {
    inputId: 'inp-1',
    message: { ...msg, content: 'different intent' },
    matchesInput,
    onInputConflict,
  })).rejects.toThrow('conflict');

  const loaded = await new FileSessionStorage({ sessionsDir }).load('input-retry');
  expect(loaded?.messages.filter((m) => m.inputId === 'inp-1')).toHaveLength(1);
});

it('merges new extension records and clears errors even with one new message', async () => {
  const { storage, sessionsDir } = await setup('metadata');
  const data = { gitRoot: path.dirname(sessionsDir), title: 'Display' };
  const first = { role: 'user' as const, content: 'hello' };
  await storage.save('metadata', { ...data, messages: [first],
    errorMetadata: { lastError: 'failed', lastErrorTime: 1, consecutiveErrors: 1 } });
  const messages = [first, { role: 'assistant' as const, content: 'success' }];
  const record = { id: 'receipt', extensionId: 'kodax.script', type: 'call.settled', ts: 1, data: 'ok' };
  await storage.save('metadata', { ...data, messages, errorMetadata: undefined, extensionRecords: [record] });
  const restored = await new FileSessionStorage({ sessionsDir }).load('metadata');
  expect(restored?.errorMetadata).toBeUndefined();
  expect(restored?.messages).toMatchObject(messages);
  expect(restored?.extensionRecords).toEqual([record]);
});

it('appends script evidence without replacing the main file and merges duplicate ids', async () => {
  const { storage, sessionsDir, mainPath } = await setup('script');
  const before = await fs.readFile(mainPath, 'utf8');
  const record = { id: 'a', extensionId: 'kodax.script', type: 'call.settled', ts: 1, data: 'a' };
  await storage.appendSessionRecords('script', [record]);
  expect((await fs.readFile(mainPath, 'utf8')).startsWith(before)).toBe(true);
  await storage.mutateUiHistory('script', () => [{ type: 'info', text: 'progress' }], { append: true });
  await storage.appendSessionRecords('script', [{ ...record, data: 'b' }]);
  const loaded = await new FileSessionStorage({ sessionsDir }).load('script');
  expect(loaded?.extensionRecords).toEqual([{ ...record, data: 'b' }]);
  expect(loaded?.uiHistory?.[0]).toMatchObject({ text: 'progress' });
});

it.runIf(process.env.KODAX_HOST_STRESS === '1')('keeps append cost bounded through 200 script receipts', async () => {
  const { storage, mainPath } = await setup('timed');
  const times: number[] = [];
  for (let i = 0; i < 200; i++) {
    const start = performance.now();
    await storage.appendSessionRecords('timed', [{ id: String(i), extensionId: 'kodax.script',
      type: 'call.settled', ts: i, data: { outputPath: 'fixture', preview: 'a'.repeat(2048) } }]);
    times.push(performance.now() - start);
  }
  const percentile = (sample: number[], p: number) => sample.sort((a, b) => a - b)[Math.ceil(p * sample.length) - 1]!;
  const metrics = { early: percentile(times.slice(0, 50), .5), late: percentile(times.slice(-50), .5),
    p99: percentile(times.slice(), .99), max: Math.max(...times), bytes: (await fs.stat(mainPath)).size };
  process.stdout.write(JSON.stringify(metrics) + '\n');
  expect((await storage.load('timed'))?.extensionRecords).toHaveLength(200);
  expect(metrics.p99).toBeLessThan(10);
  expect(metrics.bytes).toBeLessThan(600_000);
}, 30_000);
