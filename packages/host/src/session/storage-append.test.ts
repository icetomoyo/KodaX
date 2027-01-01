import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER } from '@kodax-ai/llm';
import { appendGoalEntry, applySessionCompaction, createSessionLineage, persistCompactedSessionHistory, type KodaXGoalState, type KodaXMessage } from '@kodax-ai/agent';
import { visualObservationRecord, visibleVisualObservations } from '@kodax-ai/agent/media';
import { saveRequiredSessionSnapshot } from '../../../coding/src/agent-runtime/middleware/session-snapshot.js';
import { FileSessionStorage } from './storage.js';
import { deriveProjectKeyFromRoot } from './project-key.js';
import { conversationPageIdentityFilterContains, readConversationPageCacheManifest } from './conversation-page-cache.js';
import { CACHE_MANIFEST_SUFFIX } from './conversation-page-cache-files.js';
import { listCliResumeSessions, readEffectiveSessionMetadata } from './resume-discovery.js';
import {
  conversationIdentityFilterHash,
  readPersistedSessionFile,
} from './lineage-merge.js';
import {
  createConversationPageIdentityFilter,
  writeConversationPageCache,
} from './conversation-page-cache.js';
import { readStableSessionBundleAtPath } from './bundle-io.js';
import { buildSessionConversationHistory } from './conversation-history.js';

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

it('rejects with data_changed when main.jsonl is appended in place during a no-op fsync', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-sync-inplace-append');
  const root = path.dirname(sessionsDir);
  const receipt = { id: 'rcpt-inplace', extensionId: 'kodax.script', type: 'call.settled', ts: 4, data: 'race' };
  expect(await storage.appendSessionRecords('noop-sync-inplace-append', [receipt])).toBe(true);

  spyMainFileSyncs(mainPath, async (sync) => {
    await sync();
    await fs.appendFile(mainPath, '\n{"_type":"meta_update","title":"Display","activeMessageCount":1}', 'utf8');
  });

  const options = {
    provider: 'anthropic',
    session: { id: 'noop-sync-inplace-append', persistedByHost: false, storage },
    context: { gitRoot: root, executionCwd: root },
  };
  await expect(saveRequiredSessionSnapshot(options, 'noop-sync-inplace-append', {
    messages: [{ role: 'user', content: 'hello' }],
    title: 'Display',
    gitRoot: root,
  })).rejects.toMatchObject({ code: 'data_changed' });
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
  expect(reloaded?.messages).toMatchObject([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'read', input: { path: 'a.ts' } }] },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tu-1',
        content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
        is_error: true,
        metadata: { syntheticInterrupted: true, outcomeUnknown: true },
      }],
    },
  ]);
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
      revision: 1,
      maxConcurrentThreads: 4,
      actors: [],
      turns: [],
      mailboxes: {},
      events: [],
      owner: { ownerId: 'owner-1', runtimeId: 'rt-1', pid: process.pid, startedAt: '2026-12-15T00:00:00.000Z' },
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

it('keeps load(), readEffectiveSessionMetadata(), storage.list(), and listCliResumeSessions() consistent across unfolded UI deltas and subsequent appends', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-list-consistency');
  const root = path.dirname(sessionsDir);

  // First-time UI delta write when original uiHistory is undefined.
  let sawInitialUndefinedOnSession = false;
  await storage.mutateUiHistory('ui-delta-list-consistency', (history, session) => {
    sawInitialUndefinedOnSession = history.length === 0 && session.uiHistory === undefined;
    return [{ id: 'p-1', type: 'info', text: 'notice 1', presentationOnly: true }];
  }, { append: true });
  expect(sawInitialUndefinedOnSession).toBe(true);

  await storage.mutateUiHistory('ui-delta-list-consistency', (history) => [
    ...history,
    { id: 'p-2', type: 'info', text: 'notice 2', presentationOnly: true },
  ], { append: true });

  expect(await fs.readFile(mainPath, 'utf8')).toContain('uiHistoryTail');
  expect((await new FileSessionStorage({ sessionsDir }).load('ui-delta-list-consistency'))?.uiHistory).toHaveLength(2);
  expect((await readEffectiveSessionMetadata(mainPath))?.presentationOnlyHistoryCount).toBe(2);

  // 1. Cold storage.list() (with resume-index) reports 1 + 2 = 3.
  const listedWithIndex = await new FileSessionStorage({ sessionsDir }).list(root);
  expect(listedWithIndex.find((item) => item.id === 'ui-delta-list-consistency')?.msgCount).toBe(3);

  // 2. Cold listCliResumeSessions() (after removing resume-index so it scans head+tail) reports 3.
  const projectDir = path.dirname(mainPath);
  for (const entry of await fs.readdir(projectDir)) {
    if (entry.includes('resume-index')) await fs.rm(path.join(projectDir, entry), { recursive: true, force: true });
  }
  const listedWithoutIndex = await new FileSessionStorage({ sessionsDir }).list(root);
  expect(listedWithoutIndex.find((item) => item.id === 'ui-delta-list-consistency')?.msgCount).toBe(3);
  const cliResume = await listCliResumeSessions({ sessionsDir, projectRoot: root });
  expect(cliResume.find((item) => item.id === 'ui-delta-list-consistency')?.msgCount).toBe(3);

  // 3. Subsequent linear message append + script receipt preserve presentationOnlyHistoryCount = 2 (total 4).
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'ui-delta-list-consistency', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'ui-delta-list-consistency',
    {
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'reply after ui delta' },
      ],
      title: 'Display',
    },
  );
  await storage.appendSessionRecords('ui-delta-list-consistency', [
    { id: 'rcpt-after-ui', extensionId: 'kodax.script', type: 'call.settled', ts: 1, data: 'ok' },
  ]);
  expect((await readEffectiveSessionMetadata(mainPath))?.presentationOnlyHistoryCount).toBe(2);
  expect((await new FileSessionStorage({ sessionsDir }).list(root)).find((item) => item.id === 'ui-delta-list-consistency')?.msgCount).toBe(4);
});

it('chains linear message appends after mid-Run UI deltas without rewriting main.jsonl or rebuilding cache data, and recovers from a torn appended message', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-linear-chain');
  const root = path.dirname(sessionsDir);
  await storage.mutateUiHistory('ui-delta-linear-chain', () => [
    { id: 'ui-1', type: 'info', text: 'mid-run progress' },
  ], { append: true });

  const beforeBytes = await fs.readFile(mainPath);
  const beforeStat = await fs.stat(mainPath, { bigint: true });
  const cacheDir = path.dirname(mainPath);
  const cacheDataBefore = (await fs.readdir(cacheDir)).filter((f) => f.startsWith('ui-delta-linear-chain.') && f.endsWith('.data'));
  const renameSpy = vi.spyOn(fs, 'rename');

  const messages: KodaXMessage[] = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'streamed answer after ui checkpoint' },
  ];
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'ui-delta-linear-chain', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'ui-delta-linear-chain',
    { messages, title: 'Display' },
  );

  const afterBytes = await fs.readFile(mainPath);
  const afterStat = await fs.stat(mainPath, { bigint: true });
  const cacheDataAfter = (await fs.readdir(cacheDir)).filter((f) => f.startsWith('ui-delta-linear-chain.') && f.endsWith('.data'));
  expect(afterStat.ino).toBe(beforeStat.ino);
  expect(afterBytes.subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  expect(cacheDataAfter).toEqual(cacheDataBefore);
  vi.restoreAllMocks();

  // Cold read + conversation page cache both stay consistent.
  const cold = new FileSessionStorage({ sessionsDir });
  const loaded = await cold.load('ui-delta-linear-chain');
  expect(loaded?.messages).toMatchObject(messages);
  expect(loaded?.uiHistory).toMatchObject([{ id: 'ui-1', type: 'info', text: 'mid-run progress' }]);
  const page = await cold.readConversationPageCache('ui-delta-linear-chain', {
    limit: 10,
    maxPageBytes: 256 * 1024,
    maxInlineEntryBytes: 64 * 1024,
    reservedBytes: 0,
  });
  expect(page?.entries.map((entry) => entry.entry?.message.content)).toEqual(['hello', 'streamed answer after ui checkpoint']);

  // Simulate a torn message append right after the unfolded UI delta and verify recovery.
  const committedSize = afterBytes.length;
  messages.push({ role: 'user', content: 'torn follow up '.repeat(40) });
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'ui-delta-linear-chain', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'ui-delta-linear-chain',
    { messages, title: 'Display' },
  );
  await fs.truncate(mainPath, committedSize + 40);
  const recovered = await new FileSessionStorage({ sessionsDir }).load('ui-delta-linear-chain');
  expect(recovered?.messages).toHaveLength(2);
  expect(recovered?.uiHistory).toMatchObject([{ id: 'ui-1', type: 'info', text: 'mid-run progress' }]);
});

it('enforces the 1 MiB UI delta compaction threshold across linear message appends and cold storage instances', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-cross-instance-limit');
  const root = path.dirname(sessionsDir);
  const chunk = 'u'.repeat(600 * 1024);

  await storage.mutateUiHistory('ui-delta-cross-instance-limit', () => [
    { id: 'big-1', type: 'assistant', text: chunk },
  ], { append: true });
  expect(await fs.readFile(mainPath, 'utf8')).toContain('uiHistoryTail');

  // Interleaved linear message append must NOT lose the accumulated UI delta budget.
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'ui-delta-cross-instance-limit', persistedByHost: false, storage },
      context: { executionCwd: root },
    },
    'ui-delta-cross-instance-limit',
    {
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'mid' }],
      title: 'Display',
    },
  );
  expect(await fs.readFile(mainPath, 'utf8')).toContain('uiHistoryTail');

  // A brand-new cold storage instance loading the Session must inherit the ~600 KiB budget
  // and compact via full rewrite once the next 600 KiB delta pushes total past 1 MiB.
  const cold = new FileSessionStorage({ sessionsDir });
  expect(await cold.load('ui-delta-cross-instance-limit')).not.toBeNull();
  await cold.mutateUiHistory('ui-delta-cross-instance-limit', (history) => [
    ...history,
    { id: 'big-2', type: 'assistant', text: chunk },
  ], { append: true });

  expect(await fs.readFile(mainPath, 'utf8')).not.toContain('uiHistoryTail');
  const reloaded = await new FileSessionStorage({ sessionsDir }).load('ui-delta-cross-instance-limit');
  expect(reloaded?.uiHistory?.map((item) => item.id)).toEqual(['big-1', 'big-2']);
});

it('fsyncs durable turn-end UI deltas without rewriting, rolls back on sync failure, and flushes prior unsynced deltas when unchanged', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-durable-sync');

  // 1. Unsynced mid-run UI delta does not fsync.
  const midSyncs = spyMainFileSyncs(mainPath);
  await storage.mutateUiHistory('ui-delta-durable-sync', () => [
    { id: 'mid-1', type: 'info', text: 'mid-run' },
  ], { append: true });
  expect(midSyncs.count).toBe(0);
  vi.restoreAllMocks();

  // 2. Turn-end durable checkpoint with unchanged UI history fsyncs prior unsynced delta without rewriting.
  const beforeUnchangedStat = await fs.stat(mainPath, { bigint: true });
  const unchangedSyncs = spyMainFileSyncs(mainPath);
  const renameSpy = vi.spyOn(fs, 'rename');
  await storage.mutateUiHistory('ui-delta-durable-sync', (history) => [...history], { append: true, sync: true });
  expect(unchangedSyncs.count).toBe(1);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeUnchangedStat.ino);
  expect(renameSpy.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  vi.restoreAllMocks();

  // 3. Turn-end durable checkpoint with new UI delta fsyncs without rewriting main.jsonl.
  const beforeCleanStat = await fs.stat(mainPath, { bigint: true });
  const cleanSyncs = spyMainFileSyncs(mainPath);
  const renameSpyClean = vi.spyOn(fs, 'rename');
  await storage.mutateUiHistory('ui-delta-durable-sync', (history) => [
    ...history,
    { id: 'end-1', type: 'info', text: 'turn-end' },
  ], { append: true, sync: true });
  expect(cleanSyncs.count).toBe(1);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeCleanStat.ino);
  expect(renameSpyClean.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  vi.restoreAllMocks();

  // 4. Sync failure rolls back main.jsonl identically and retries cleanly.
  const beforeFail = await fs.readFile(mainPath);
  spyMainFileSyncs(mainPath, async (sync, attempt) => {
    if (attempt === 1) throw new Error('ui delta sync failed');
    return sync();
  });
  await expect(storage.mutateUiHistory('ui-delta-durable-sync', (history) => [
    ...history,
    { id: 'end-2', type: 'info', text: 'turn-end-retry' },
  ], { append: true, sync: true })).rejects.toThrow('ui delta sync failed');
  expect(await fs.readFile(mainPath)).toEqual(beforeFail);
  vi.restoreAllMocks();

  await storage.mutateUiHistory('ui-delta-durable-sync', (history) => [
    ...history,
    { id: 'end-2', type: 'info', text: 'turn-end-retry' },
  ], { append: true, sync: true });
  expect((await new FileSessionStorage({ sessionsDir }).load('ui-delta-durable-sync'))?.uiHistory?.map((i) => i.id))
    .toEqual(['mid-1', 'end-1', 'end-2']);
});

it('recovers a torn EOF UI delta at every byte cut under strict reads while still rejecting interior or non-UI corruption', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-torn-eof');
  await storage.mutateUiHistory('ui-delta-torn-eof', () => [
    { id: 'ui-1', type: 'info', text: 'committed first notice' },
  ], { append: true, sync: true });
  const committedSize = (await fs.stat(mainPath)).size;

  await storage.mutateUiHistory('ui-delta-torn-eof', (history) => [
    ...history,
    { id: 'ui-2', type: 'info', text: 'second notice 🎉 '.repeat(4) },
  ], { append: true, sync: true });
  const saved = await fs.readFile(mainPath);
  expect(saved.length).toBeGreaterThan(committedSize + 60);

  // Strict parser must recover every single byte cut of the torn UI delta line.
  for (let end = committedSize; end < saved.length; end += 1) {
    const parsed = await readPersistedSessionFile(mainPath, true, saved.toString('utf8', 0, end));
    expect(parsed?.meta?.uiHistory, `cut at byte ${end}`).toMatchObject([
      { id: 'ui-1', type: 'info', text: 'committed first notice' },
    ]);
  }

  // On-disk strict readFullSnapshot(), load(), and list() recover cleanly after a mid-record crash.
  await fs.truncate(mainPath, committedSize + 60);
  const cold = new FileSessionStorage({ sessionsDir });
  const strictSnapshot = await cold.readFullSnapshot('ui-delta-torn-eof');
  expect(strictSnapshot?.data.uiHistory).toMatchObject([{ id: 'ui-1', type: 'info', text: 'committed first notice' }]);
  expect((await cold.load('ui-delta-torn-eof'))?.uiHistory).toMatchObject([{ id: 'ui-1', type: 'info', text: 'committed first notice' }]);

  // Non-UI truncated meta_update and interior corruption still fail closed under strict reads.
  await fs.writeFile(mainPath, Buffer.concat([saved.subarray(0, committedSize), Buffer.from('\n{"_type":"meta_update","broken":')]));
  await expect(new FileSessionStorage({ sessionsDir }).readFullSnapshot('ui-delta-torn-eof')).rejects.toMatchObject({ code: 'data_corrupt' });
  await fs.writeFile(mainPath, Buffer.concat([
    saved.subarray(0, committedSize + 60),
    Buffer.from('\n{"_type":"meta_update","title":"Display","activeMessageCount":1}'),
  ]));
  await expect(new FileSessionStorage({ sessionsDir }).readFullSnapshot('ui-delta-torn-eof')).rejects.toMatchObject({ code: 'data_corrupt' });
});

it('tracks exact UTF-8 uiHistoryAppendBytes without digit-width undercount and enforces the 1 MiB cap across error-metadata load and prepared tails', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-exact-budget');
  const root = path.dirname(sessionsDir);
  await storage.save('ui-delta-exact-budget', {
    gitRoot: root,
    title: 'Display',
    messages: [{ role: 'user', content: 'hello' }],
    errorMetadata: { lastError: 'transient', lastErrorTime: 1, consecutiveErrors: 1 },
  });

  const beforeSize = (await fs.stat(mainPath)).size;
  const firstChunk = 'a'.repeat(600 * 1024);
  await storage.mutateUiHistory('ui-delta-exact-budget', () => [
    { id: 'u-1', type: 'assistant', text: firstChunk },
  ], { append: true });
  const afterFirst = await fs.readFile(mainPath, 'utf8');
  const firstDeltaBytes = Buffer.byteLength(afterFirst, 'utf8') - beforeSize;
  const lastLine = JSON.parse(afterFirst.trim().split('\n').at(-1)!) as { uiHistoryAppendBytes?: number };
  expect(lastLine.uiHistoryAppendBytes).toBe(firstDeltaBytes);

  // Cold load through the consecutiveErrors > 0 (no incomplete tools) branch must keep the ~600 KiB budget
  // and reject a single additional 600 KiB prepared tail uiHistory (total > 1 MiB) with data_changed.
  const cold = new FileSessionStorage({ sessionsDir });
  expect(await cold.load('ui-delta-exact-budget')).not.toBeNull();
  const baseline = await cold.prepareSessionAppend('ui-delta-exact-budget');
  if (!baseline) throw new Error('Missing prepared append baseline');
  await expect(cold.appendPreparedSessionTail('ui-delta-exact-budget', {
    baseline,
    title: 'Display',
    activeEntryId: baseline.activeEntryId,
    lineageEntries: [],
    uiHistory: [
      { id: 'u-2', type: 'assistant', text: firstChunk },
    ],
  })).rejects.toMatchObject({ code: 'data_changed' });
});

async function patchSessionHead(
  mainPath: string,
  mutate: (head: Record<string, unknown>) => void,
): Promise<void> {
  const lines = (await fs.readFile(mainPath, 'utf8')).trim().split('\n');
  const head = JSON.parse(lines[0]!) as Record<string, unknown>;
  mutate(head);
  lines[0] = JSON.stringify(head);
  await fs.writeFile(mainPath, lines.join('\n') + '\n', 'utf8');
}

it('upgrades legacy sessions without lineageIdentityFilterHash before appending UI deltas so strict torn recovery works', async () => {
  const { sessionsDir, mainPath } = await setup('ui-delta-legacy-upgrade');
  await patchSessionHead(mainPath, (head) => { delete head.lineageIdentityFilterHash; });

  const cold = new FileSessionStorage({ sessionsDir });
  expect(await cold.load('ui-delta-legacy-upgrade')).not.toBeNull();
  await cold.mutateUiHistory('ui-delta-legacy-upgrade', () => [
    { id: 'legacy-ui-1', type: 'info', text: 'first notice' },
  ], { append: true, sync: true });

  const upgradedHead = JSON.parse((await fs.readFile(mainPath, 'utf8')).split('\n')[0]!) as Record<string, unknown>;
  expect(typeof upgradedHead.lineageIdentityFilterHash).toBe('string');

  const committedSize = (await fs.stat(mainPath)).size;
  await cold.mutateUiHistory('ui-delta-legacy-upgrade', (history) => [
    ...history,
    { id: 'legacy-ui-2', type: 'info', text: 'second notice '.repeat(10) },
  ], { append: true, sync: true });
  await fs.truncate(mainPath, committedSize + 60);

  const recovered = await new FileSessionStorage({ sessionsDir }).readFullSnapshot('ui-delta-legacy-upgrade');
  expect(recovered?.data.uiHistory).toMatchObject([{ id: 'legacy-ui-1', type: 'info', text: 'first notice' }]);
});

it('rejects with data_changed when main.jsonl is appended in place during durable UI delta fsync', async () => {
  const { storage, mainPath } = await setup('ui-delta-sync-inplace-race');
  spyMainFileSyncs(mainPath, async (sync) => {
    await sync();
    await fs.appendFile(mainPath, '\n{"_type":"meta_update","title":"Display","activeMessageCount":1}', 'utf8');
  });

  await expect(storage.mutateUiHistory('ui-delta-sync-inplace-race', () => [
    { id: 'sync-race', type: 'info', text: 'race' },
  ], { append: true, sync: true })).rejects.toMatchObject({ code: 'data_changed' });
});

async function countJsonlOpensDuring<T>(fn: () => Promise<T>): Promise<{ result: T; openedJsonl: number }> {
  const open = fs.open;
  let openedJsonl = 0;
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    if (String(file).endsWith('.jsonl')) openedJsonl += 1;
    return open(file, flags, mode);
  });
  try {
    const result = await fn();
    return { result, openedJsonl };
  } finally {
    spy.mockRestore();
  }
}

it('keeps resume-index valid after durable turn-end UI checkpoints even when presentationOnly count is unchanged or interleaved with a no-op save', async () => {
  const { storage, sessionsDir, mainPath } = await setup('ui-delta-resume-index-1');
  const root = path.dirname(sessionsDir);
  await storage.save('ui-delta-resume-index-2', {
    gitRoot: root,
    title: 'Second',
    messages: [{ role: 'user', content: 'two' }],
  });
  await storage.save('ui-delta-resume-index-3', {
    gitRoot: root,
    title: 'Third',
    messages: [{ role: 'user', content: 'three' }],
  });
  await storage.mutateUiHistory('ui-delta-resume-index-1', () => [
    { id: 'p-1', type: 'info', text: 'initial notice', presentationOnly: true },
  ], { append: true, sync: true });

  // Build valid resume-index via storage.list().
  const initialList = await storage.list(root);
  expect(initialList.find((item) => item.id === 'ui-delta-resume-index-1')?.msgCount).toBe(2);

  // 1. Modify presentationOnly content with count unchanged via durable turn-end checkpoint.
  await storage.mutateUiHistory('ui-delta-resume-index-1', () => [
    { id: 'p-1', type: 'info', text: 'updated notice text', presentationOnly: true },
  ], { append: true, sync: true });
  const afterUpdate = await countJsonlOpensDuring(() => listCliResumeSessions({ sessionsDir, projectRoot: root }));
  expect(afterUpdate.result.find((item) => item.id === 'ui-delta-resume-index-1')?.msgCount).toBe(2);
  expect(afterUpdate.openedJsonl).toBe(0);

  // 2. Unsynced mid-run UI update followed by unchanged durable turn-end checkpoint also refreshes marker.
  await storage.mutateUiHistory('ui-delta-resume-index-1', () => [
    { id: 'p-1', type: 'info', text: 'mid-run notice text', presentationOnly: true },
  ], { append: true });
  await storage.mutateUiHistory('ui-delta-resume-index-1', (history) => [...history], { append: true, sync: true });
  const afterNoopSync = await countJsonlOpensDuring(() => listCliResumeSessions({ sessionsDir, projectRoot: root }));
  expect(afterNoopSync.result.find((item) => item.id === 'ui-delta-resume-index-1')?.msgCount).toBe(2);
  expect(afterNoopSync.openedJsonl).toBe(0);

  // 3. Mid-run UI update -> unchanged save (fsyncs main.jsonl!) -> unchanged durable turn-end checkpoint still refreshes marker.
  await storage.mutateUiHistory('ui-delta-resume-index-1', () => [
    { id: 'p-1', type: 'info', text: 'mid-run before noop save', presentationOnly: true },
  ], { append: true });
  await storage.save('ui-delta-resume-index-1', {
    gitRoot: root,
    title: 'Display',
    messages: [{ role: 'user', content: 'hello' }],
  });
  await storage.mutateUiHistory('ui-delta-resume-index-1', (history) => [...history], { append: true, sync: true });
  const afterInterleaved = await countJsonlOpensDuring(() => listCliResumeSessions({ sessionsDir, projectRoot: root }));
  expect(afterInterleaved.result.find((item) => item.id === 'ui-delta-resume-index-1')?.msgCount).toBe(2);
  expect(afterInterleaved.openedJsonl).toBe(0);
  expect(mainPath.endsWith('.jsonl')).toBe(true);
});

async function createCompactedFixture(id: string): Promise<{
  storage: FileSessionStorage;
  sessionsDir: string;
  root: string;
  mainPath: string;
  islandsPath: string;
  initialMessages: KodaXMessage[];
  retainedRecent: KodaXMessage[];
}> {
  const { storage, sessionsDir, mainPath } = await setup(id);
  const root = path.dirname(sessionsDir);
  const initialMessages: KodaXMessage[] = [];
  for (let i = 0; i < 6; i += 1) {
    initialMessages.push({ role: 'user', content: `old user ${i}` });
    initialMessages.push({ role: 'assistant', content: `old assistant ${i} ` + 'x'.repeat(2048) });
  }
  await storage.save(id, {
    gitRoot: root,
    title: 'Compacted',
    messages: initialMessages,
    lineage: createSessionLineage(initialMessages),
  });
  const preCompact = await storage.load(id);
  const retainedRecent = initialMessages.slice(-2);
  const compactedLineage = applySessionCompaction(
    preCompact!.lineage!,
    retainedRecent,
    { summary: 'Summary of earlier turns' },
  );
  await storage.save(id, {
    gitRoot: root,
    title: 'Compacted',
    messages: retainedRecent,
    lineage: compactedLineage,
  });
  const islandsPath = mainPath.replace(/\.jsonl$/, '.islands.jsonl');
  return { storage, sessionsDir, root, mainPath, islandsPath, initialMessages, retainedRecent };
}

async function expectDuplicatePreparedIdRejected(
  storage: FileSessionStorage,
  id: string,
  collidingId: string,
  title: string,
): Promise<void> {
  const baseline = await storage.prepareSessionAppend(id);
  expect(baseline).not.toBeNull();
  await expect(storage.appendPreparedSessionTail(id, {
    baseline: baseline!,
    title,
    activeEntryId: collidingId,
    lineageEntries: [{
      type: 'message',
      id: collidingId,
      parentId: baseline!.activeEntryId,
      timestamp: '2026-12-15T00:00:00.000Z',
      message: { role: 'assistant', content: `colliding id ${collidingId}` },
    }],
  })).rejects.toMatchObject({ code: 'data_changed' });
}

it('unifies complete Bloom Filter hashes across archived islands + archive_marker on existing and first-save compacted sessions', async () => {
  // 1. Existing session compacted via save().
  const { storage, mainPath, islandsPath } = await createCompactedFixture('compacted-filter-parity');
  expect((await fs.stat(islandsPath)).size).toBeGreaterThan(0);
  const mainParsed = await readPersistedSessionFile(mainPath, true);
  const archiveMarker = mainParsed?.lineageEntries.find((entry) => entry.type === 'archive_marker');
  expect(archiveMarker).toBeDefined();
  const manifest = await readConversationPageCacheManifest(mainPath);
  expect(manifest).toBeDefined();
  expect(mainParsed?.meta?.lineageIdentityFilterHash)
    .toBe(conversationIdentityFilterHash(manifest!.identityFilter));

  await expectDuplicatePreparedIdRejected(storage, 'compacted-filter-parity', archiveMarker!.id, 'Compacted');

  // 2. First save of a brand-new already-compacted session via real persistCompactedSessionHistory
  // (no pre-existing main.jsonl on disk).
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-first-save-compacted-'));
  roots.push(root);
  const sessionsDir = path.join(root, 'sessions');
  const firstStorage = new FileSessionStorage({ sessionsDir });
  const msgs: KodaXMessage[] = [];
  for (let i = 0; i < 6; i += 1) {
    msgs.push({ role: 'user', content: `first-save user ${i}` });
    msgs.push({ role: 'assistant', content: `first-save assistant ${i} ` + 'y'.repeat(1024) });
  }
  const firstCompactedLineage = await persistCompactedSessionHistory({
    storage: firstStorage,
    sessionId: 'first-save-compacted',
    compactedMessages: [
      { role: 'system', content: '[对话历史摘要]\n\nFirst-save summary' },
      ...msgs.slice(-2),
    ],
    update: {
      preCompactionMessages: msgs,
      anchor: {
        summary: 'First-save summary',
        tokensBefore: 1000,
        tokensAfter: 200,
        entriesRemoved: 10,
        reason: 'manual',
      },
    },
    initialSessionData: {
      gitRoot: root,
      title: 'First Compacted',
    },
  });
  const archivedId = firstCompactedLineage.entries[0]!.id;

  const firstMainPath = path.join(sessionsDir, deriveProjectKeyFromRoot(root).key, 'first-save-compacted.jsonl');
  const firstManifest = await readConversationPageCacheManifest(firstMainPath);
  expect(firstManifest).toBeDefined();
  expect(firstManifest?.entryCount).toBe(msgs.length);
  expect(conversationPageIdentityFilterContains(firstManifest!.identityFilter, archivedId)).toBe(true);
  const firstPage = await new FileSessionStorage({ sessionsDir }).readConversationPageCache('first-save-compacted', {
    limit: 50,
    maxPageBytes: 256 * 1024,
    maxInlineEntryBytes: 64 * 1024,
    reservedBytes: 0,
  });
  expect(firstPage?.entries.length).toBe(msgs.length);
  expect(firstPage?.entries.some((e) => e.entry?.message.content === 'first-save user 0')).toBe(true);

  await expectDuplicatePreparedIdRejected(firstStorage, 'first-save-compacted', archivedId, 'First Compacted');
});

it('takes no-op and linear append on compacted sessions without rewriting main.jsonl or rebuilding cache data', async () => {
  const { storage, sessionsDir, root, mainPath } = await createCompactedFixture('compacted-append-fastpath');
  const loadedCompacted = await storage.load('compacted-append-fastpath');
  const beforeNoopStat = await fs.stat(mainPath, { bigint: true });
  const beforeNoopBytes = await fs.readFile(mainPath);
  const renameNoop = vi.spyOn(fs, 'rename');
  const hostOptions = {
    provider: 'anthropic',
    session: { id: 'compacted-append-fastpath', persistedByHost: false, storage },
    context: { executionCwd: root },
  };
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-append-fastpath', {
    messages: loadedCompacted!.messages,
    title: 'Compacted',
  });
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeNoopStat.ino);
  expect(await fs.readFile(mainPath)).toEqual(beforeNoopBytes);
  expect(renameNoop.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  vi.restoreAllMocks();

  const cacheDir = path.dirname(mainPath);
  const cacheDataBefore = (await fs.readdir(cacheDir)).filter((f) => f.startsWith('compacted-append-fastpath.') && f.endsWith('.data'));
  const renameAppend = vi.spyOn(fs, 'rename');
  const extendedMessages: KodaXMessage[] = [
    ...loadedCompacted!.messages,
    { role: 'user', content: 'post-compaction question' },
    { role: 'assistant', content: 'post-compaction answer' },
  ];
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-append-fastpath', {
    messages: extendedMessages,
    title: 'Compacted',
  });
  const afterAppendBytes = await fs.readFile(mainPath);
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeNoopStat.ino);
  expect(afterAppendBytes.subarray(0, beforeNoopBytes.length).equals(beforeNoopBytes)).toBe(true);
  expect(renameAppend.mock.calls.some(([, dst]) => dst === mainPath)).toBe(false);
  const cacheDataAfter = (await fs.readdir(cacheDir)).filter((f) => f.startsWith('compacted-append-fastpath.') && f.endsWith('.data'));
  expect(cacheDataAfter).toEqual(cacheDataBefore);
  vi.restoreAllMocks();

  const cold = new FileSessionStorage({ sessionsDir });
  expect((await cold.load('compacted-append-fastpath'))?.messages).toMatchObject(extendedMessages);
  const full = await cold.readFullSnapshot('compacted-append-fastpath');
  expect(full?.lineage?.entries.some((e) => e.type === 'message' && e.message.content === 'old user 0')).toBe(true);
  expect(full?.lineage?.entries.some((e) => e.type === 'message' && e.message.content === 'post-compaction answer')).toBe(true);
  const page = await cold.readConversationPageCache('compacted-append-fastpath', {
    limit: 20,
    maxPageBytes: 256 * 1024,
    maxInlineEntryBytes: 64 * 1024,
    reservedBytes: 0,
  });
  expect(page?.entries.some((e) => e.entry?.message.content === 'post-compaction answer')).toBe(true);
});

it('skips repeated .islands.jsonl reads on hot compacted-session saves and re-reads on sidecar or full-write changes', async () => {
  const { storage, sessionsDir, root, mainPath, islandsPath } = await createCompactedFixture('compacted-zero-island-reads');
  const loaded = (await storage.load('compacted-zero-island-reads'))!;
  const origReadFile = fs.readFile.bind(fs);
  let islandReads = 0;
  vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]) === islandsPath) islandReads += 1;
    return origReadFile(...args);
  }) as typeof fs.readFile);

  // 1. Warm storage (just compacted): no-op save and consecutive linear appends read .islands.jsonl 0 times;
  // local UI delta cleanly invalidates the witness so the next save re-witnesses at most once and resumes 0 reads.
  const hostOptions = {
    provider: 'anthropic',
    session: { id: 'compacted-zero-island-reads', persistedByHost: false, storage },
    context: { executionCwd: root },
  };
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-zero-island-reads', {
    messages: loaded.messages,
    title: 'Compacted',
  });
  const m1: KodaXMessage[] = [...loaded.messages, { role: 'user', content: 'turn 1 q' }, { role: 'assistant', content: 'turn 1 a' }];
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-zero-island-reads', {
    messages: m1,
    title: 'Compacted',
  });
  expect(islandReads).toBe(0);
  await storage.mutateUiHistory('compacted-zero-island-reads', (h) => [
    ...h,
    { type: 'info', text: 'mid-run checkpoint', presentationOnly: true },
  ], { append: true });
  const m2: KodaXMessage[] = [...m1, { role: 'user', content: 'turn 2 q' }, { role: 'assistant', content: 'turn 2 a' }];
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-zero-island-reads', {
    messages: m2,
    title: 'Compacted',
  });
  expect(islandReads).toBeLessThanOrEqual(1);
  const readsAfterUiRewitness = islandReads;
  await saveRequiredSessionSnapshot(hostOptions, 'compacted-zero-island-reads', {
    messages: [...m2, { role: 'user', content: 'turn 2 follow-up' }],
    title: 'Compacted',
  });
  expect(islandReads).toBe(readsAfterUiRewitness);

  // 2. Cold storage instance: at most 1 .islands.jsonl read to certify the boundary, then 0 reads on subsequent appends/no-ops.
  const cold = new FileSessionStorage({ sessionsDir });
  const coldLoaded = (await cold.load('compacted-zero-island-reads'))!;
  const coldOptions = {
    provider: 'anthropic',
    session: { id: 'compacted-zero-island-reads', persistedByHost: false, storage: cold },
    context: { executionCwd: root },
  };
  const m3: KodaXMessage[] = [...coldLoaded.messages, { role: 'user', content: 'cold turn 3 q' }];
  await saveRequiredSessionSnapshot(coldOptions, 'compacted-zero-island-reads', {
    messages: m3,
    title: 'Compacted',
  });
  expect(islandReads - readsAfterUiRewitness).toBeLessThanOrEqual(1);
  const readsAfterWarmup = islandReads;

  const m4: KodaXMessage[] = [...m3, { role: 'assistant', content: 'cold turn 3 a' }];
  await saveRequiredSessionSnapshot(coldOptions, 'compacted-zero-island-reads', {
    messages: m4,
    title: 'Compacted',
  });
  await saveRequiredSessionSnapshot(coldOptions, 'compacted-zero-island-reads', {
    messages: m4,
    title: 'Compacted',
  });
  expect(islandReads).toBe(readsAfterWarmup);

  // 3. External mutation to .islands.jsonl invalidates the boundary witness and forces a fresh read + strict cache verification.
  await fs.appendFile(islandsPath, `${JSON.stringify({ _type: 'archive_batch', archiveBatchId: 'external', sessionId: 'compacted-zero-island-reads', archivedAt: '2026-12-15T00:00:00.000Z', entryCount: 0 })}\n`, 'utf8');
  const m5: KodaXMessage[] = [...m4, { role: 'user', content: 'after external island edit' }];
  await saveRequiredSessionSnapshot(coldOptions, 'compacted-zero-island-reads', {
    messages: m5,
    title: 'Compacted',
  });
  expect(islandReads).toBeGreaterThan(readsAfterWarmup);

  // 4. Full rewrite (title change) still validates .islands.jsonl strictly and preserves complete paged history.
  const readsBeforeTitle = islandReads;
  await cold.mutateTitle('compacted-zero-island-reads', () => ({ title: 'Compacted Renamed', titleSource: 'custom' }));
  expect(islandReads).toBeGreaterThan(readsBeforeTitle);
  vi.restoreAllMocks();

  const verify = new FileSessionStorage({ sessionsDir });
  const full = await verify.readFullSnapshot('compacted-zero-island-reads');
  expect(full?.lineage?.entries.some((e) => e.type === 'message' && e.message.content === 'old user 0')).toBe(true);
  expect(full?.lineage?.entries.some((e) => e.type === 'message' && e.message.content === 'after external island edit')).toBe(true);
  expect((await readConversationPageCacheManifest(mainPath))?.status).toBe('resolved');
});

it('serves readGoalState with zero main.jsonl reads across linear appends and UI deltas, and refreshes on external goal edits, rewind, or deletion', async () => {
  const { storage, sessionsDir, mainPath } = await setup('goal-projection-freshness');
  const root = path.dirname(sessionsDir);
  const initialMessages: KodaXMessage[] = [{ role: 'user', content: 'start' }, { role: 'assistant', content: 'ready' }];
  await storage.save('goal-projection-freshness', {
    gitRoot: root,
    title: 'Goal Session',
    messages: initialMessages,
  });

  // Draft projection works without touching disk.
  await storage.createDraft('goal-draft', { gitRoot: root, title: 'Draft', messages: [] });
  expect(await storage.readGoalState('goal-draft')).toEqual({ found: true, goal: null });

  // Warm storage already populated goalStateCache on save(): readGoalState reads main.jsonl 0 times across linear appends & UI deltas.
  const reads = spyMainFileReads(mainPath);
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: null });
  expect(reads.total).toBe(0);

  const hostOptions = {
    provider: 'anthropic',
    session: { id: 'goal-projection-freshness', persistedByHost: false, storage },
    context: { executionCwd: root },
  };
  await saveRequiredSessionSnapshot(hostOptions, 'goal-projection-freshness', {
    messages: [...initialMessages, { role: 'user', content: 'step 2' }],
    title: 'Goal Session',
  });
  const readsBeforeLinearGoal = reads.total;
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: null });
  expect(reads.total).toBe(readsBeforeLinearGoal);

  // Local partial UI delta invalidates goalStateCache so the next readGoalState refreshes once from disk, then caches again.
  await storage.mutateUiHistory('goal-projection-freshness', (h) => [
    ...h,
    { type: 'info', text: 'progress', presentationOnly: true },
  ], { append: true });
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: null });
  const readsAfterUiRefresh = reads.total;
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: null });
  expect(reads.total).toBe(readsAfterUiRefresh);

  // External storage instance creates a Goal -> mainIdentity changes -> readGoalState sees it immediately.
  const other = new FileSessionStorage({ sessionsDir });
  const goal1: KodaXGoalState = {
    version: 1,
    id: 'goal-1',
    objective: 'Complete external task',
    status: 'active',
    tokenBudget: 10_000,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    blockerTurnCount: 0,
    lastBlockerKind: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  await other.mutateLineage('goal-projection-freshness', (lineage) => appendGoalEntry(lineage, goal1, 'created'));
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: goal1 });
  const readsAfterExternalCreate = reads.total;
  // Subsequent refresh with no disk changes reads 0 times.
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: goal1 });
  expect(reads.total).toBe(readsAfterExternalCreate);

  // External rewind back to initial assistant leaf drops the goal attached to step 2 -> readGoalState sees null immediately.
  const loaded = (await other.load('goal-projection-freshness'))!;
  const assistantLeaf = loaded.lineage!.entries.filter((e) => e.type === 'message')[1]!;
  await other.rewind('goal-projection-freshness', assistantLeaf.id);
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: true, goal: null });

  // External deletion returns { found: false }.
  await other.delete('goal-projection-freshness');
  expect(await storage.readGoalState('goal-projection-freshness')).toEqual({ found: false });
  vi.restoreAllMocks();
});

it('does not bypass incomplete tool-call recovery on hot readGoalState when consecutiveErrors > 0', async () => {
  const { storage, sessionsDir, mainPath } = await setup('goal-hot-error-recovery');
  const root = path.dirname(sessionsDir);
  const brokenMessages: KodaXMessage[] = [
    { role: 'user', content: 'Run tool' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'dangling_call_1', name: 'read', input: { path: 'a.txt' } }] },
  ];
  await storage.save('goal-hot-error-recovery', {
    gitRoot: root,
    title: 'Broken Turn',
    messages: brokenMessages,
    errorMetadata: {
      consecutiveErrors: 1,
      lastError: 'transient',
      lastErrorTime: Date.now(),
    },
  });

  // Same warm storage instance must trigger recovery identically to cold load() rather than hitting a hot cache.
  expect(await storage.readGoalState('goal-hot-error-recovery')).toEqual({ found: true, goal: null });
  const rawAfter = await readPersistedSessionFile(mainPath, true);
  expect(rawAfter?.meta?.errorMetadata?.consecutiveErrors ?? 0).toBe(0);
  // Under 1A retain+synthesize: user + assistant(tool_use) + user(synthetic tool_result).
  expect(rawAfter?.meta?.activeMessageCount).toBe(3);
});

it('isolates goalStateCache from caller mutations on saved and loaded Goal objects', async () => {
  const { storage, sessionsDir } = await setup('goal-cache-isolation');
  const root = path.dirname(sessionsDir);
  const baseLineage = createSessionLineage([{ role: 'user', content: 'Track goal' }]);
  const mutableGoal = {
    version: 1 as const,
    id: 'goal-iso-1',
    objective: 'Keep isolated',
    status: 'active' as const,
    tokenBudget: 10_000,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    blockerTurnCount: 0,
    lastBlockerKind: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  await storage.save('goal-cache-isolation', {
    gitRoot: root,
    title: 'Goal Isolation',
    messages: [{ role: 'user', content: 'Track goal' }],
    lineage: appendGoalEntry(baseLineage, mutableGoal, 'created'),
  });

  // Mutate the caller-owned object passed to save() without saving again.
  (mutableGoal as { status: string; tokensUsed: number }).status = 'complete';
  (mutableGoal as { status: string; tokensUsed: number }).tokensUsed = 99_999;
  expect(await storage.readGoalState('goal-cache-isolation')).toEqual({
    found: true,
    goal: expect.objectContaining({ status: 'active', tokensUsed: 0 }),
  });

  // Also mutate the object returned by load() without saving again.
  const loaded = (await storage.load('goal-cache-isolation'))!;
  const loadedGoalEntry = loaded.lineage!.entries.find((e) => e.type === 'goal');
  expect(loadedGoalEntry?.type).toBe('goal');
  if (loadedGoalEntry?.type === 'goal' && loadedGoalEntry.goal) {
    (loadedGoalEntry.goal as { status: string; tokensUsed: number }).status = 'blocked';
    (loadedGoalEntry.goal as { status: string; tokensUsed: number }).tokensUsed = 77_777;
  }
  expect(await storage.readGoalState('goal-cache-isolation')).toEqual({
    found: true,
    goal: expect.objectContaining({ status: 'active', tokensUsed: 0 }),
  });
});

async function appendExternalArchivedEntry(
  islandsPath: string,
  entryId: string,
  content: string,
): Promise<void> {
  const record = `${JSON.stringify({
    _type: 'archived_entry',
    archiveBatchId: `batch_${entryId}`,
    entry: {
      type: 'message',
      id: entryId,
      parentId: null,
      logicalId: entryId,
      timestamp: '2026-12-15T00:00:00.000Z',
      message: { role: 'user', content },
    },
  })}\n`;
  await fs.appendFile(islandsPath, record, 'utf8');
}

it('withholds cache certification when .islands.jsonl mutates during strict archive validation', async () => {
  const { storage, sessionsDir, mainPath, islandsPath } = await createCompactedFixture('compacted-sidecar-race');
  const origReadFile = fs.readFile.bind(fs);
  let islandReadCount = 0;
  let injected = false;
  const externalArchivedId = 'entry_external_race_999';

  // Inject right after the 2nd .islands.jsonl read (the strict archive read inside mergeAndWriteInternal).
  vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
    const result = await origReadFile(...args);
    if (String(args[0]) === islandsPath) {
      islandReadCount += 1;
      if (!injected && islandReadCount === 2) {
        injected = true;
        await appendExternalArchivedEntry(islandsPath, externalArchivedId, 'External concurrent archived fact');
      }
    }
    return result;
  }) as typeof fs.readFile);

  try {
    await storage.mutateTitle('compacted-sidecar-race', () => ({ title: 'Compacted Race', titleSource: 'custom' }));
  } finally {
    vi.restoreAllMocks();
  }

  expect(injected).toBe(true);
  expect(await readConversationPageCacheManifest(mainPath)).toBeUndefined();
  expect(await storage.prepareSessionAppend('compacted-sidecar-race')).toBeNull();

  const cold = new FileSessionStorage({ sessionsDir });
  expect(await cold.readConversationPageCache('compacted-sidecar-race', {
    limit: 50,
    maxPageBytes: 256 * 1024,
    maxInlineEntryBytes: 64 * 1024,
    reservedBytes: 0,
  })).toBeNull();
  const full = await cold.readFullSnapshot('compacted-sidecar-race');
  expect(full?.lineage?.entries.some((e) => e.id === externalArchivedId)).toBe(true);
});

it('withholds cache certification when .islands.jsonl mutates after main.jsonl commit on mutateTitle, setLabel, and rewind', async () => {
  const runPostCommitRace = async (
    id: string,
    externalId: string,
    mutate: (storage: FileSessionStorage, sessionId: string) => Promise<void>,
  ) => {
    const { storage, sessionsDir, mainPath, islandsPath } = await createCompactedFixture(id);
    const origRename = fs.rename.bind(fs);
    let injected = false;
    vi.spyOn(fs, 'rename').mockImplementation((async (oldPath, newPath) => {
      await origRename(oldPath, newPath);
      if (!injected && String(newPath) === mainPath) {
        injected = true;
        await appendExternalArchivedEntry(islandsPath, externalId, `External post-commit ${id}`);
      }
    }) as typeof fs.rename);

    try {
      await mutate(storage, id);
    } finally {
      vi.restoreAllMocks();
    }

    expect(injected).toBe(true);
    expect(await readConversationPageCacheManifest(mainPath)).toBeUndefined();
    expect(await storage.prepareSessionAppend(id)).toBeNull();
    const cold = new FileSessionStorage({ sessionsDir });
    expect((await cold.readFullSnapshot(id))?.lineage?.entries.some((e) => e.id === externalId)).toBe(true);
  };

  await runPostCommitRace('sidecar-race-title', 'entry_race_title_888', async (storage, id) => {
    await storage.mutateTitle(id, () => ({ title: 'Post Commit Race', titleSource: 'custom' }));
  });

  await runPostCommitRace('sidecar-race-label', 'entry_race_label_889', async (storage, id) => {
    const loaded = (await storage.load(id))!;
    const targetId = loaded.lineage!.activeEntryId!;
    await storage.setLabel(id, targetId, 'checkpoint-1');
  });

  await runPostCommitRace('sidecar-race-rewind', 'entry_race_rewind_890', async (storage, id) => {
    const loaded = (await storage.load(id))!;
    const firstActiveMessage = loaded.lineage!.entries.find((e) => e.type === 'message' && e.message.role === 'user' && e.message.content === 'old user 5')!;
    await storage.rewind(id, firstActiveMessage.id);
  });
});

function spySidecarEbusy(targetPath: string, failOnCall: number): { readonly injected: () => boolean } {
  const origStat = fs.stat.bind(fs);
  let statCalls = 0;
  let injectedEbusy = false;
  vi.spyOn(fs, 'stat').mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
    if (String(args[0]) === targetPath && ++statCalls === failOnCall) {
      injectedEbusy = true;
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return origStat(...args);
  }) as typeof fs.stat);
  return { injected: () => injectedEbusy };
}

function spyOnceAfterSync(
  matchOpen: (filePath: string, flags: unknown) => boolean,
  onAfterSync: () => Promise<void>,
): { readonly triggered: () => boolean } {
  const origOpen = fs.open.bind(fs);
  let triggered = false;
  vi.spyOn(fs, 'open').mockImplementation((async (filePath, flags, mode) => {
    const handle = await origOpen(filePath, flags, mode);
    if (!triggered && matchOpen(String(filePath), flags)) {
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        await origSync();
        if (!triggered) {
          triggered = true;
          await onAfterSync();
        }
      });
    }
    return handle;
  }) as typeof fs.open);
  return { triggered: () => triggered };
}

it.each([
  { mode: 'warm' as const, failOnCall: 1 },
  { mode: 'warm' as const, failOnCall: 2 },
  { mode: 'cold' as const, failOnCall: 1 },
  { mode: 'cold' as const, failOnCall: 2 },
  { mode: 'cold' as const, failOnCall: 3 },
])('completes $mode snapshot save gracefully when optimization sidecar stat() #$failOnCall throws EBUSY', async ({ mode, failOnCall }) => {
  const id = `compacted-stat-ebusy-${mode}-${failOnCall}`;
  const { storage: warmStorage, sessionsDir, root, islandsPath, retainedRecent } = await createCompactedFixture(id);
  const activeStorage = mode === 'warm' ? warmStorage : new FileSessionStorage({ sessionsDir });
  const ebusy = spySidecarEbusy(islandsPath, failOnCall);

  const nextMessages: KodaXMessage[] = [
    ...retainedRecent,
    { role: 'user', content: `saved despite ${mode} EBUSY #${failOnCall}` },
  ];
  try {
    await activeStorage.saveHostOwnedSnapshot(id, {
      gitRoot: root,
      title: 'Compacted',
      messages: nextMessages,
    });
  } finally {
    vi.restoreAllMocks();
  }

  expect(ebusy.injected()).toBe(true);
  const loaded = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(loaded.messages.at(-1)).toMatchObject({ role: 'user', content: `saved despite ${mode} EBUSY #${failOnCall}` });
});

it('saves main.jsonl and withholds cache certification when strict archive stat() throws EBUSY during full mutateTitle', async () => {
  const id = 'compacted-title-strict-ebusy';
  const { storage, sessionsDir, mainPath, islandsPath } = await createCompactedFixture(id);
  // 1st stat is preArchiveSidecars, 2nd stat is beforeStrictSidecars inside full write.
  const ebusy = spySidecarEbusy(islandsPath, 2);

  try {
    await storage.mutateTitle(id, () => ({ title: 'Renamed Under EBUSY', titleSource: 'custom' }));
  } finally {
    vi.restoreAllMocks();
  }

  expect(ebusy.injected()).toBe(true);
  expect((await new FileSessionStorage({ sessionsDir }).load(id))?.title).toBe('Renamed Under EBUSY');
  expect(await readConversationPageCacheManifest(mainPath)).toBeUndefined();
});

it.each([
  { mode: 'warm' as const, disruption: 'removed' as const },
  { mode: 'warm' as const, disruption: 'replaced' as const },
  { mode: 'cold' as const, disruption: 'removed' as const },
  { mode: 'cold' as const, disruption: 'replaced' as const },
])('propagates data_changed without recreating or overwriting main.jsonl when $mode save sees main file $disruption during boundary check', async ({ mode, disruption }) => {
  const id = `boundary-conflict-${mode}-${disruption}`;
  const { storage: warmStorage, sessionsDir, root, mainPath, retainedRecent } = await createCompactedFixture(id);
  const activeStorage = mode === 'warm' ? warmStorage : new FileSessionStorage({ sessionsDir });
  const origStat = fs.stat.bind(fs);
  let disrupted = false;
  let sawReadDone = false;
  const origReadFile = fs.readFile.bind(fs);

  vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
    const result = await origReadFile(...args);
    if (String(args[0]) === mainPath) sawReadDone = true;
    return result;
  }) as typeof fs.readFile);

  vi.spyOn(fs, 'stat').mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
    if (sawReadDone && !disrupted && String(args[0]) === mainPath) {
      disrupted = true;
      if (disruption === 'removed') {
        await fs.unlink(mainPath);
      } else {
        const tmp = `${mainPath}.ext-replace`;
        const current = await origReadFile(mainPath, 'utf8');
        await fs.writeFile(tmp, current.replace('old user 5', 'ext user 5'), 'utf8');
        await fs.rename(tmp, mainPath);
      }
    }
    return origStat(...args);
  }) as typeof fs.stat);

  const nextMessages: KodaXMessage[] = [
    ...retainedRecent,
    { role: 'user', content: `incoming ${mode} ${disruption}` },
  ];
  try {
    await expect(activeStorage.saveHostOwnedSnapshot(id, {
      gitRoot: root,
      title: 'Compacted',
      messages: nextMessages,
    })).rejects.toMatchObject({ code: 'data_changed' });
  } finally {
    vi.restoreAllMocks();
  }

  expect(disrupted).toBe(true);
  if (disruption === 'removed') {
    await expect(fs.stat(mainPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    const content = await fs.readFile(mainPath, 'utf8');
    expect(content).toContain('ext user 5');
    expect(content).not.toContain(`incoming ${mode} ${disruption}`);
  }
});

async function runMoveSidecarRace(
  storage: FileSessionStorage,
  id: string,
  movedMainPath: string,
  movedIslandsPath: string,
  externalId: string,
  move: () => Promise<boolean>,
): Promise<void> {
  const origRename = fs.rename.bind(fs);
  let injected = false;
  vi.spyOn(fs, 'rename').mockImplementation((async (oldPath, newPath) => {
    await origRename(oldPath, newPath);
    if (!injected && String(newPath) === movedIslandsPath) {
      injected = true;
      await appendExternalArchivedEntry(movedIslandsPath, externalId, `External during move ${id}`);
    }
  }) as typeof fs.rename);

  try {
    expect(await move()).toBe(true);
  } finally {
    vi.restoreAllMocks();
  }

  expect(injected).toBe(true);
  expect(await readConversationPageCacheManifest(movedMainPath)).toBeUndefined();
  expect(await storage.prepareSessionAppend(id)).toBeNull();
}

it('clears stale appendState and Filter Hash after archive() and unarchive() so prepareSessionAppend never returns pre-move baselines', async () => {
  const id = 'archive-move-invalidation';
  const { storage, mainPath } = await createCompactedFixture(id);
  expect(await storage.prepareSessionAppend(id)).not.toBeNull();

  const archivedMainPath = path.join(path.dirname(mainPath), 'archived', `${id}.jsonl`);
  await runMoveSidecarRace(
    storage,
    id,
    archivedMainPath,
    archivedMainPath.replace(/\.jsonl$/, '.islands.jsonl'),
    'entry_archive_move_race',
    () => storage.archive(id),
  );

  // Heal via one save on the archived path so unarchive starts with a fresh prepared baseline.
  const loadedArchived = (await storage.load(id))!;
  await storage.mutateTitle(id, () => ({ title: `${loadedArchived.title} (Archived)`, titleSource: 'custom' }));
  expect(await storage.prepareSessionAppend(id)).not.toBeNull();

  await runMoveSidecarRace(
    storage,
    id,
    mainPath,
    mainPath.replace(/\.jsonl$/, '.islands.jsonl'),
    'entry_unarchive_move_race',
    () => storage.unarchive(id),
  );
});

it('builds post-move page cache from moved main.jsonl bytes so same-ID body edits after archive() or unarchive() never publish stale text', async () => {
  const id = 'archive-move-main-body-edit';
  const { storage, sessionsDir, mainPath } = await createCompactedFixture(id);
  const archivedMainPath = path.join(path.dirname(mainPath), 'archived', `${id}.jsonl`);

  const runMoveBodyEdit = async (
    movedMainPath: string,
    fromText: string,
    toText: string,
    move: () => Promise<boolean>,
  ) => {
    const origRename = fs.rename.bind(fs);
    let mutated = false;
    vi.spyOn(fs, 'rename').mockImplementation((async (oldPath, newPath) => {
      await origRename(oldPath, newPath);
      if (!mutated && String(newPath) === movedMainPath) {
        mutated = true;
        const raw = await fs.readFile(movedMainPath, 'utf8');
        expect(raw).toContain(fromText);
        await fs.writeFile(movedMainPath, raw.replaceAll(fromText, toText), 'utf8');
      }
    }) as typeof fs.rename);

    try {
      expect(await move()).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }

    expect(mutated).toBe(true);
    const cold = new FileSessionStorage({ sessionsDir });
    const loaded = (await cold.load(id))!;
    expect(JSON.stringify(loaded.messages)).toContain(toText);
    const page = await cold.readConversationPageCache(id, {
      limit: 50,
      maxPageBytes: 256 * 1024,
      maxInlineEntryBytes: 64 * 1024,
      reservedBytes: 0,
    });
    const pageJson = JSON.stringify(page?.entries ?? []);
    expect(pageJson).toContain(toText);
    expect(pageJson).not.toContain(fromText);
  };

  await runMoveBodyEdit(archivedMainPath, 'old user 5', 'chg user 5', () => storage.archive(id));
  await runMoveBodyEdit(mainPath, 'chg user 5', 'rev user 5', () => storage.unarchive(id));
});

it('heals legacy compacted sessions with mismatched filter hashes or matching hashes missing archive_marker', async () => {
  // 1. Mismatched main vs manifest filter hash heals once, then resumes linear appends.
  const { storage, sessionsDir, root, mainPath } = await createCompactedFixture('compacted-heal-mismatch');
  const loaded = await storage.load('compacted-heal-mismatch');
  await patchSessionHead(mainPath, (head) => { head.lineageIdentityFilterHash = '0'.repeat(64); });

  const healedStorage = new FileSessionStorage({ sessionsDir });
  const healedOptions = {
    provider: 'anthropic',
    session: { id: 'compacted-heal-mismatch', persistedByHost: false, storage: healedStorage },
    context: { executionCwd: root },
  };
  const extended: KodaXMessage[] = [...loaded!.messages, { role: 'user', content: 'heal turn' }];
  await saveRequiredSessionSnapshot(healedOptions, 'compacted-heal-mismatch', { messages: extended, title: 'Compacted' });
  const healedParsed = await readPersistedSessionFile(mainPath, true);
  const healedManifest = await readConversationPageCacheManifest(mainPath);
  expect(healedParsed?.meta?.lineageIdentityFilterHash)
    .toBe(conversationIdentityFilterHash(healedManifest!.identityFilter));
  const beforeFollowUpStat = await fs.stat(mainPath, { bigint: true });
  extended.push({ role: 'assistant', content: 'linear after heal' });
  await saveRequiredSessionSnapshot(healedOptions, 'compacted-heal-mismatch', { messages: extended, title: 'Compacted' });
  expect((await fs.stat(mainPath, { bigint: true })).ino).toBe(beforeFollowUpStat.ino);

  // 2. Legacy Batch 4.1 state where main & manifest hashes MATCH, yet BOTH omit archive_marker.id.
  const legacy = await createCompactedFixture('compacted-heal-missing-marker');
  const legacyFull = await legacy.storage.readFullSnapshot('compacted-heal-missing-marker');
  const legacyMarker = legacyFull!.lineage!.entries.find((e) => e.type === 'archive_marker')!;
  const lineageWithoutMarker = {
    ...legacyFull!.lineage!,
    entries: legacyFull!.lineage!.entries.filter((e) => e.id !== legacyMarker.id),
  };
  const incompleteFilterHash = conversationIdentityFilterHash(
    createConversationPageIdentityFilter(lineageWithoutMarker),
  );
  await patchSessionHead(legacy.mainPath, (head) => { head.lineageIdentityFilterHash = incompleteFilterHash; });
  const bundle = await readStableSessionBundleAtPath(legacy.sessionsDir, 'compacted-heal-missing-marker', legacy.mainPath, undefined, true);
  const history = buildSessionConversationHistory(lineageWithoutMarker, bundle.sourceRevision);
  await writeConversationPageCache(
    legacy.mainPath,
    bundle.boundaryRevision,
    bundle.sourceRevisionState,
    history,
    lineageWithoutMarker,
    legacyFull!.data.runtimeInfo,
    256 * 1024,
  );

  // prepareSessionAppend MUST refuse the incomplete legacy filter.
  const coldLegacy = new FileSessionStorage({ sessionsDir: legacy.sessionsDir });
  const coldLoaded = await coldLegacy.load('compacted-heal-missing-marker');
  expect(await coldLegacy.prepareSessionAppend('compacted-heal-missing-marker')).toBeNull();

  // Next Host snapshot save heals via full rewrite, restoring archive_marker coverage.
  const beforeHealIno = (await fs.stat(legacy.mainPath, { bigint: true })).ino;
  await saveRequiredSessionSnapshot(
    {
      provider: 'anthropic',
      session: { id: 'compacted-heal-missing-marker', persistedByHost: false, storage: coldLegacy },
      context: { executionCwd: legacy.root },
    },
    'compacted-heal-missing-marker',
    {
      messages: [...coldLoaded!.messages, { role: 'user', content: 'triggers marker heal' }],
      title: 'Compacted',
    },
  );
  expect((await fs.stat(legacy.mainPath, { bigint: true })).ino).not.toBe(beforeHealIno);
  const repairedBaseline = await coldLegacy.prepareSessionAppend('compacted-heal-missing-marker');
  expect(repairedBaseline).not.toBeNull();
  await expect(coldLegacy.appendPreparedSessionTail('compacted-heal-missing-marker', {
    baseline: repairedBaseline!,
    title: 'Compacted',
    activeEntryId: legacyMarker.id,
    lineageEntries: [{
      type: 'message',
      id: legacyMarker.id,
      parentId: repairedBaseline!.activeEntryId,
      timestamp: '2026-12-15T00:00:00.000Z',
      message: { role: 'assistant', content: 'colliding marker after heal' },
    }],
  })).rejects.toMatchObject({ code: 'data_changed' });
});

it('withholds conversation cache certification and prepared append authority when archived sidecar contains unsupported records', async () => {
  const { storage, sessionsDir, mainPath, islandsPath } = await createCompactedFixture('compacted-bad-archive');
  await fs.appendFile(islandsPath, '\n{"_type":"future_archive_record","v":99}\n', 'utf8');

  // Strict read rejects the unsupported archive record.
  await expect(new FileSessionStorage({ sessionsDir }).readFullSnapshot('compacted-bad-archive'))
    .rejects.toMatchObject({ code: 'version_incompatible' });

  // A title update (full write) succeeds leniently on main.jsonl, but MUST NOT certify a resolved cache or prepared baseline.
  const res = await storage.mutateTitle('compacted-bad-archive', () => ({ title: 'Renamed', titleSource: 'custom' }));
  expect(res.updated).toBe(true);
  expect(await readConversationPageCacheManifest(mainPath)).toBeUndefined();
  expect(await storage.prepareSessionAppend('compacted-bad-archive')).toBeNull();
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

it('skips rewriting on lineage-less unchanged saves after small UI deltas (fsyncing them) while folding on explicit-lineage full saves', async () => {
  const { storage, sessionsDir, mainPath } = await setup('noop-ui-fold');
  const root = path.dirname(sessionsDir);
  const msg = { role: 'user' as const, content: 'hello' };
  await storage.mutateUiHistory('noop-ui-fold', () => [{ type: 'info', text: 'checkpoint' }], { append: true });

  const beforeLineageless = await fs.stat(mainPath, { bigint: true });
  const syncs = spyMainFileSyncs(mainPath);
  await storage.save('noop-ui-fold', { gitRoot: root, title: 'Display', messages: [msg] });
  const afterLineageless = await fs.stat(mainPath, { bigint: true });
  expect(afterLineageless.ino).toBe(beforeLineageless.ino);
  expect(syncs.count).toBe(1);
  expect((await new FileSessionStorage({ sessionsDir }).load('noop-ui-fold'))?.uiHistory)
    .toMatchObject([{ type: 'info', text: 'checkpoint' }]);
  vi.restoreAllMocks();

  // Explicit-lineage full save still folds pending UI deltas into line 1.
  const loaded = await storage.load('noop-ui-fold');
  await storage.save('noop-ui-fold', { ...loaded!, uiHistory: undefined });
  const afterFold = await fs.stat(mainPath, { bigint: true });
  expect(afterFold.ino).not.toBe(beforeLineageless.ino);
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

it('never reuses a mutable WeakRef checkpoint across mutateUiHistory calls or folds callback mutations to disk', async () => {
  const id = 'no-weakref-checkpoint-poison';
  const { storage, sessionsDir } = await setup(id);
  const root = path.dirname(sessionsDir);
  const startMsg: KodaXMessage = { role: 'user', content: 'start' };
  await storage.save(id, {
    gitRoot: root,
    title: 'Display',
    messages: [startMsg],
    lineage: createSessionLineage([startMsg]),
  });

  // Retain callback session reference and poison its nested message after mutateUiHistory returns.
  let retainedSession: { messages: KodaXMessage[] } | undefined;
  expect(await storage.mutateUiHistory(id, (history, session) => {
    retainedSession = session as { messages: KodaXMessage[] };
    return [...history, { type: 'info', text: 'p'.repeat(600 * 1024) }];
  }, { append: true })).toBe(true);
  (retainedSession!.messages[0] as { content: string }).content = 'POISON';

  // Next mutateUiHistory exceeds the 1 MiB fold threshold -> must read fresh 'start' from disk, never 'POISON'.
  let observedInNextCallback: unknown;
  expect(await storage.mutateUiHistory(id, (history, session) => {
    observedInNextCallback = session.messages[0]?.content;
    return [...history, { type: 'info', text: 'q'.repeat(600 * 1024) }];
  }, { append: true })).toBe(true);

  expect(observedInNextCallback).toBe('start');
  const folded = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(folded.messages[0]?.content).toBe('start');
});

it.each([
  { pathKind: 'ui-delta' as const },
  { pathKind: 'script-receipt' as const },
  { pathKind: 'prepared-append' as const },
])('invalidates goalStateCache on $pathKind so external equal-length Goal edits are never stale', async ({ pathKind }) => {
  const id = `goal-fresh-after-${pathKind}`;
  const { storage, sessionsDir, mainPath } = await setup(id);
  const root = path.dirname(sessionsDir);
  const activeGoal: KodaXGoalState = {
    version: 1,
    id: 'goal-partial-check',
    objective: 'Track task status accurately',
    status: 'active',
    tokenBudget: 10_000,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    blockerTurnCount: 0,
    lastBlockerKind: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  await storage.mutateLineage(id, (lineage) => appendGoalEntry(lineage, activeGoal, 'created'));
  const initialGoal = await storage.readGoalState(id);
  expect(initialGoal).toMatchObject({ found: true, goal: { status: 'active' } });

  const origAppendFile = fs.appendFile.bind(fs);
  let mutated = false;
  vi.spyOn(fs, 'appendFile').mockImplementation((async (filePath, content, options) => {
    await origAppendFile(filePath, content, options as BufferEncoding);
    if (!mutated && String(filePath) === mainPath) {
      mutated = true;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const raw = await fs.readFile(mainPath, 'utf8');
      expect(raw).toContain('"status":"active"');
      await fs.writeFile(mainPath, raw.replace('"status":"active"', '"status":"paused"'), 'utf8');
    }
  }) as typeof fs.appendFile);

  try {
    if (pathKind === 'ui-delta') {
      expect(await storage.mutateUiHistory(
        id,
        (history) => [...history, { type: 'info', text: 'ui progress' }],
        { append: true, sync: false },
      )).toBe(true);
    } else if (pathKind === 'script-receipt') {
      expect(await storage.appendSessionRecords(id, [{
        id: 'script_goal_check_1',
        extensionId: 'kodax.script',
        type: 'call.settled',
        ts: 1,
        data: { ok: true },
      }])).toBe(true);
    } else {
      const baseline = (await storage.prepareSessionAppend(id))!;
      expect(baseline).not.toBeNull();
      const newEntry = {
        id: 'prepared_goal_check_msg',
        type: 'message' as const,
        parentId: baseline.activeEntryId,
        timestamp: '2026-12-16T00:00:00.000Z',
        message: { role: 'user' as const, content: 'next turn' },
      };
      await storage.appendPreparedSessionTail(id, {
        baseline,
        title: 'Display',
        activeEntryId: newEntry.id,
        lineageEntries: [newEntry],
      });
    }
  } finally {
    vi.restoreAllMocks();
  }

  expect(mutated).toBe(true);
  const hotGoal = await storage.readGoalState(id);
  const coldGoal = await new FileSessionStorage({ sessionsDir }).readGoalState(id);
  expect(coldGoal).toMatchObject({ found: true, goal: { status: 'paused' } });
  expect(hotGoal).toMatchObject({ found: true, goal: { status: 'paused' } });
  expect(root).toBeTruthy();
});

it.each([
  { stage: 'mutate-title-post-fsync' as const, disruption: 'removed' as const },
  { stage: 'mutate-title-post-fsync' as const, disruption: 'replaced' as const },
  { stage: 'rewind-post-fsync' as const, disruption: 'removed' as const },
  { stage: 'rewind-post-fsync' as const, disruption: 'replaced' as const },
  { stage: 'set-label-post-fsync' as const, disruption: 'removed' as const },
  { stage: 'set-label-post-fsync' as const, disruption: 'replaced' as const },
  { stage: 'rename-retry' as const, disruption: 'removed' as const },
  { stage: 'rename-retry' as const, disruption: 'replaced' as const },
  { stage: 'append-entry' as const, disruption: 'removed' as const },
  { stage: 'append-open-enoent' as const, disruption: 'removed' as const },
  { stage: 'append-fsync' as const, disruption: 'removed' as const },
  { stage: 'append-fsync' as const, disruption: 'replaced' as const },
])('rejects with data_changed without recreating or overwriting when main.jsonl is $disruption at $stage', async ({ stage, disruption }) => {
  const id = `commit-race-${stage}-${disruption}`;
  const { storage, sessionsDir, mainPath } = await setup(id);
  const root = path.dirname(sessionsDir);
  const u0: KodaXMessage = { role: 'user', content: 'hello' };
  const a1: KodaXMessage = { role: 'assistant', content: 'reply 1' };
  const u1: KodaXMessage = { role: 'user', content: 'turn 2' };
  await storage.saveHostOwnedSnapshot(id, { gitRoot: root, title: 'Display', messages: [u0, a1, u1] });
  const loadedBefore = (await storage.load(id))!;
  const firstUserEntry = loadedBefore.lineage!.entries.find(
    (entry) => entry.type === 'message' && entry.message.content === 'hello',
  )!;

  const externalBytes = (await fs.readFile(mainPath, 'utf8')).replaceAll('"title":"Display"', '"title":"External Winner"');
  const origRename = fs.rename.bind(fs);
  const applyDisruption = async (): Promise<void> => {
    if (disruption === 'removed') {
      await fs.unlink(mainPath);
      return;
    }
    const replacementPath = `${mainPath}.ext-replace`;
    await fs.writeFile(replacementPath, externalBytes, 'utf8');
    if (stage === 'append-fsync') {
      await origRename(mainPath, `${mainPath}.moved-aside`);
    }
    await origRename(replacementPath, mainPath);
  };

  let disrupted = false;
  if (stage === 'mutate-title-post-fsync' || stage === 'rewind-post-fsync' || stage === 'set-label-post-fsync') {
    const syncSpy = spyOnceAfterSync(
      (fp, flags) => fp.startsWith(`${mainPath}.`) && fp.endsWith('.tmp') && flags === 'w',
      async () => {
        disrupted = true;
        await applyDisruption();
      },
    );
    void syncSpy;
  } else if (stage === 'rename-retry') {
    vi.spyOn(fs, 'rename').mockImplementation((async (oldPath, newPath) => {
      if (!disrupted && String(newPath) === mainPath && String(oldPath).endsWith('.tmp')) {
        disrupted = true;
        await applyDisruption();
        throw Object.assign(new Error('EBUSY: target locked'), { code: 'EBUSY' });
      }
      return origRename(oldPath, newPath);
    }) as typeof fs.rename);
  } else if (stage === 'append-entry') {
    const origMkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, 'mkdir').mockImplementation((async (dirPath, options) => {
      const result = await origMkdir(dirPath, options as Parameters<typeof fs.mkdir>[1]);
      if (!disrupted && String(dirPath) === path.dirname(mainPath)) {
        disrupted = true;
        await applyDisruption();
      }
      return result;
    }) as typeof fs.mkdir);
  } else if (stage === 'append-open-enoent') {
    const origOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (filePath, flags, mode) => {
      if (!disrupted && String(filePath) === mainPath && flags === 'r+') {
        disrupted = true;
        await applyDisruption();
      }
      return origOpen(filePath, flags, mode);
    }) as typeof fs.open);
  } else {
    spyOnceAfterSync(
      (fp, flags) => fp === mainPath && flags === 'r+',
      async () => {
        disrupted = true;
        await applyDisruption();
      },
    );
  }

  const nextOp = stage === 'rewind-post-fsync'
    ? storage.rewind(id, firstUserEntry.id)
    : stage === 'set-label-post-fsync'
      ? storage.setLabel(id, firstUserEntry.id, 'label-1')
      : stage === 'mutate-title-post-fsync' || stage === 'rename-retry'
        ? storage.mutateTitle(id, () => ({ title: 'Competing Title', titleSource: 'custom' }))
        : storage.saveHostOwnedSnapshot(id, {
            gitRoot: root,
            title: 'Display',
            messages: [u0, a1, u1, { role: 'assistant', content: 'competing append' }],
          });

  try {
    await expect(nextOp).rejects.toMatchObject({ name: 'SessionReadError', code: 'data_changed' });
  } finally {
    vi.restoreAllMocks();
  }

  expect(disrupted).toBe(true);
  if (disruption === 'removed') {
    await expect(fs.stat(mainPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    const winner = (await new FileSessionStorage({ sessionsDir }).load(id))!;
    expect(winner.title).toBe('External Winner');
  }
});

it('rejects equal-length in-place body edits during synced snapshot fsync and preserves disk content on retry', async () => {
  const id = 'equal-len-synced-append';
  const { storage, sessionsDir, mainPath } = await setup(id);
  const root = path.dirname(sessionsDir);
  const startMsg: KodaXMessage = { role: 'user', content: 'start' };
  await storage.save(id, {
    gitRoot: root,
    title: 'Display',
    messages: [startMsg],
    lineage: createSessionLineage([startMsg]),
  });

  const origOpen = fs.open.bind(fs);
  const syncSpy = spyOnceAfterSync(
    (fp, flags) => fp === mainPath && flags === 'r+',
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const raw = await fs.readFile(mainPath, 'utf8');
      const idx = raw.indexOf('"start"');
      expect(idx).toBeGreaterThan(-1);
      const extHandle = await origOpen(mainPath, 'r+');
      try {
        await extHandle.write(Buffer.from('"other"'), 0, 7, Buffer.byteLength(raw.slice(0, idx), 'utf8'));
        await extHandle.sync();
      } finally {
        await extHandle.close();
      }
    },
  );

  try {
    await expect(storage.saveHostOwnedSnapshot(id, {
      gitRoot: root,
      title: 'Display',
      messages: [startMsg, { role: 'assistant', content: 'reply' }],
    })).rejects.toMatchObject({ name: 'SessionReadError', code: 'data_changed' });
  } finally {
    vi.restoreAllMocks();
  }
  expect(syncSpy.triggered()).toBe(true);
  await storage.saveHostOwnedSnapshot(
    id,
    { gitRoot: root, title: 'Display', messages: [], errorMetadata: { lastError: 'note', lastErrorTime: 2, consecutiveErrors: 0 } },
  );
  const loaded = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(loaded.messages[0]?.content).toBe('other');
});

it('HC-12d: recoverIncompleteToolCallsLocked appends a canonical linear branch_summary visual witness under 1A without throwing', async () => {
  const id = 'script-visual-linear-witness';
  const { storage, sessionsDir } = await setup(id);
  const root = path.dirname(sessionsDir);
  const messages: KodaXMessage[] = [
    { role: 'user', content: 'read image in script' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'cell-1', name: 'script_exec', input: { code: 'return await tools.read({path:"a.png"})' } }] },
  ];
  await storage.save(id, {
    gitRoot: root,
    title: 'Display',
    messages,
    errorMetadata: { lastError: 'interrupted', lastErrorTime: 1, consecutiveErrors: 1 },
  });
  const savedBefore = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  // Note: above load had no visual records yet; write a fresh session with visual records before recovery!
  const id2 = 'script-visual-linear-witness-2';
  await storage.save(id2, {
    gitRoot: root,
    title: 'Display',
    messages,
    lineage: createSessionLineage(messages),
  });
  const seeded = (await storage.load(id2))!;
  const assistantEntryId = seeded.lineage!.activeEntryId!;
  const observationId = 'obs_11111111-1111-4111-8111-111111111111';
  await storage.save(id2, {
    gitRoot: root,
    title: 'Display',
    messages,
    lineage: seeded.lineage,
    errorMetadata: { lastError: 'outer cell failed', lastErrorTime: 2, consecutiveErrors: 1 },
    extensionRecords: [
      {
        id: 'script-call-settled-1',
        extensionId: 'kodax.script',
        type: 'call.settled',
        ts: 1,
        data: { cellId: 'cell_a', runId: 'run_a', data: { id: 1 } },
      },
      visualObservationRecord({
        observationId,
        ownerId: id2,
        sourceKey: 'read',
        observedAt: '2027-01-01T00:00:00.000Z',
        originEntryId: assistantEntryId,
        sha256: 'a'.repeat(64),
        mediaType: 'image/png',
        source: { imageOrdinal: 0, cellId: 'cell_a', runId: 'run_a', leafReceiptId: 1 },
      }),
    ],
  });

  // Cold load triggers recoverIncompleteToolCallsLocked — must NOT throw and must append canonical witness.
  const recovered = (await new FileSessionStorage({ sessionsDir }).load(id2))!;
  expect(savedBefore.messages).toHaveLength(3);
  expect(recovered.errorMetadata?.consecutiveErrors).toBe(0);
  const activeEntry = recovered.lineage!.entries.find((e) => e.id === recovered.lineage!.activeEntryId);
  expect(activeEntry?.type).toBe('branch_summary');
  if (activeEntry?.type === 'branch_summary') {
    expect(activeEntry.summary).toContain('visual_history');
    expect(activeEntry.summary).toContain('do not replay settled leaves');
    expect(activeEntry.details).toEqual({ visualRecoveryObservationIds: [observationId] });
  }
  const visible = visibleVisualObservations(id2, recovered.extensionRecords ?? [], recovered.lineage!);
  expect(visible.map((o) => o.observationId)).toEqual([observationId]);
});

it('HC-12e: saveHostOwnedSnapshot never downgrades an existing real tool_result to a synthetic placeholder', async () => {
  const id = 'host-atomic-no-synthetic-downgrade';
  const { storage, sessionsDir } = await setup(id);
  const root = path.dirname(sessionsDir);
  const committedMessages: KodaXMessage[] = [
    { role: 'user', content: 'run bash', turnId: 'turn_1' },
    {
      role: 'assistant',
      turnId: 'turn_1',
      outputId: 'out_1',
      content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo ok' } }],
    },
    {
      role: 'user',
      turnId: 'turn_1',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'real stdout: ok', is_error: false }],
    },
  ];
  await storage.save(id, {
    gitRoot: root,
    title: 'Display',
    messages: committedMessages,
  });

  await storage.saveHostOwnedSnapshot(id, {
    gitRoot: root,
    title: 'Display',
    messages: [
      { role: 'user', content: 'run bash', turnId: 'turn_1' },
      {
        role: 'assistant',
        turnId: 'turn_1',
        outputId: 'out_1',
        content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo ok' } }],
      },
      {
        role: 'user',
        turnId: 'turn_1',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
          metadata: { syntheticInterrupted: true, outcomeUnknown: true },
        }],
      },
    ],
    errorMetadata: { lastError: 'interrupted', lastErrorTime: 5, consecutiveErrors: 1 },
  });

  const loaded = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(loaded.messages[2]).toMatchObject({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'real stdout: ok', is_error: false }],
  });
  expect(loaded.errorMetadata?.lastError).toBe('interrupted');
});

it('HC-12f: nonlinear partial-sibling Script recovery emits canonical branch_summary visual witness', async () => {
  const { storage, sessionsDir } = await setup('nonlinear-seed');
  const root = path.dirname(sessionsDir);
  const id = 'nonlinear-partial-sibling-visual-witness';
  const messages: KodaXMessage[] = [
    { role: 'user', content: 'run both tools' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'sib_ok', name: 'read', input: { path: 'a.ts' } },
        { type: 'tool_use', id: 'script_orphan', name: 'script', input: { code: 'return 1' } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'sib_ok', content: 'file contents' }],
    },
  ];
  await storage.save(id, {
    gitRoot: root,
    title: 'Nonlinear visual witness',
    messages,
    lineage: createSessionLineage(messages),
  });
  const savedBefore = (await storage.load(id))!;
  const assistantEntryId = [...savedBefore.lineage!.entries].reverse().find(
    (entry) => entry.type === 'message' && entry.message.role === 'assistant',
  )!.id;
  const observationId = 'obs_22222222-2222-4222-8222-222222222222';

  await storage.save(id, {
    gitRoot: root,
    title: 'Nonlinear visual witness',
    messages,
    lineage: savedBefore.lineage,
    errorMetadata: { lastError: 'crash mid-script', lastErrorTime: 2, consecutiveErrors: 1 },
    extensionRecords: [
      {
        id: 'receipt-nl-1',
        extensionId: 'kodax.script',
        type: 'call.settled',
        ts: 1,
        data: { cellId: 'cell_nl', runId: 'run_nl', data: { id: 1, ok: true } },
      },
      visualObservationRecord({
        observationId,
        ownerId: id,
        sourceKey: 'script:cell_nl',
        observedAt: '2027-01-01T00:00:00.000Z',
        originEntryId: assistantEntryId,
        sha256: 'b'.repeat(64),
        mediaType: 'image/png',
        source: { imageOrdinal: 0, cellId: 'cell_nl', runId: 'run_nl', leafReceiptId: 1 },
      }),
    ],
  });

  const recovered = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(recovered.errorMetadata?.consecutiveErrors).toBe(0);
  const branchSummaries = recovered.lineage!.entries.filter((entry) => entry.type === 'branch_summary');
  expect(branchSummaries).toHaveLength(1);
  const activeEntry = recovered.lineage!.entries.find((entry) => entry.id === recovered.lineage!.activeEntryId);
  expect(activeEntry?.type).toBe('branch_summary');
  if (activeEntry?.type === 'branch_summary') {
    expect(activeEntry.summary).toContain('visual_history');
    expect(activeEntry.details).toEqual({ visualRecoveryObservationIds: [observationId] });
  }
  const visible = visibleVisualObservations(id, recovered.extensionRecords ?? [], recovered.lineage!);
  expect(visible.map((o) => o.observationId)).toEqual([observationId]);
});

it('HC-12g: saveHostOwnedSnapshot blocks cross-tier downgrade when existing has outputId and incoming omits it', async () => {
  const id = 'host-atomic-cross-tier-no-downgrade';
  const { storage, sessionsDir } = await setup(id);
  const root = path.dirname(sessionsDir);
  await storage.save(id, {
    gitRoot: root,
    title: 'Cross tier',
    messages: [
      { role: 'user', content: 'run write', turnId: 'turn_1' },
      {
        role: 'assistant',
        turnId: 'turn_1',
        outputId: 'out_1',
        content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }],
      },
      {
        role: 'user',
        turnId: 'turn_1',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL WRITE OK', is_error: false }],
      },
    ],
  });

  await storage.saveHostOwnedSnapshot(id, {
    gitRoot: root,
    title: 'Cross tier',
    messages: [
      { role: 'user', content: 'run write', turnId: 'turn_1' },
      {
        role: 'assistant',
        turnId: 'turn_1',
        content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }],
      },
      {
        role: 'user',
        turnId: 'turn_1',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
          metadata: { syntheticInterrupted: true, outcomeUnknown: true },
        }],
      },
    ],
    errorMetadata: { lastError: 'abort', lastErrorTime: 5, consecutiveErrors: 1 },
  });

  const loaded = (await new FileSessionStorage({ sessionsDir }).load(id))!;
  expect(loaded.messages[2]).toMatchObject({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL WRITE OK', is_error: false }],
  });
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
  expect(metrics.p99).toBeLessThan(process.platform === 'win32' ? 25 : 10);
  expect(metrics.late).toBeLessThanOrEqual(Math.max(metrics.early * 3, 25));
  expect(metrics.bytes).toBeLessThan(600_000);
}, 30_000);
