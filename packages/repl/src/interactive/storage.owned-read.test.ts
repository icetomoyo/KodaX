import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { FileSessionStorage, type SessionReadOptions } from './storage.js';

it.each(['read', 'readFullSnapshot', 'readActorSnapshot'] as const)('rejects invalid %s budgets without an orphaned rejection', async method => {
  const storage = new FileSessionStorage({ sessionsDir: path.join(os.tmpdir(), 'kodax-invalid-read') });
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await expect(storage[method]('invalid', { timeoutMs: 0 })).rejects.toThrow('positive safe integer');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off('unhandledRejection', unhandled); }
});

async function heldWrite() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-owned-read-'));
  const sessionsDir = path.join(root, 'sessions');
  const storage = new FileSessionStorage({ sessionsDir });
  const data = { messages: [{ role: 'user' as const, content: 'saved' }], title: 'before', gitRoot: root };
  await storage.save('owned-read', data);
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const rename = fs.rename.bind(fs);
  const probe = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith(`${path.sep}owned-read.jsonl`)) {
      enter();
      await gate;
    }
    return rename(from, to);
  });
  const writing = storage.save('owned-read', { ...data, title: 'after' });
  await entered;
  return { storage, sessionsDir, release, writing, async close() {
    release();
    try { await writing; }
    finally {
      probe.mockRestore();
      expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
      await fs.rm(root, { recursive: true, force: true });
    }
  } };
}

it('waits for its own in-flight write before taking a strict read, retaining foreign-writer rejection', async () => {
  const f = await heldWrite();
  let settled = false;
  const result = f.storage.read('owned-read').then(
    data => { settled = true; return { data }; },
    error => { settled = true; return { error }; },
  );
  try {
    // This is a real held storage write. A separate reader has no ownership
    // evidence and must keep the existing strict boundary rejection.
    await expect(new FileSessionStorage({ sessionsDir: f.sessionsDir }).read('owned-read'))
      .rejects.toMatchObject({ code: 'data_changed', reason: 'writer_active' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    f.release();
    await f.writing;
    expect(await result).toMatchObject({ data: { title: 'after' } });
  } finally { await f.close(); }
});

it.each(['boundary', 'cache'] as const)('waits for its owned writer before the first conversation %s read', async kind => {
  const f = await heldWrite();
  const read = (storage: FileSessionStorage) => kind === 'boundary'
    ? storage.readConversationPageBoundary('owned-read')
    : storage.readConversationPageCache('owned-read', { limit: 10, maxPageBytes: 65_536,
      maxInlineEntryBytes: 32_768, reservedBytes: 0 });
  let settled = false;
  const reading = read(f.storage).then(value => { settled = true; return { value }; },
    (error: unknown) => { settled = true; return { error }; });
  try {
    await expect(read(new FileSessionStorage({ sessionsDir: f.sessionsDir }))).rejects.toMatchObject({ code: 'data_changed', reason: 'writer_active' });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    f.release(); await f.writing;
    expect(await reading).not.toHaveProperty('error');
  } finally { await f.close(); }
});

it('recovers a cold history read after its topology lock owner exited, retaining live and unknown owners', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-topology-recovery-'));
  const storage = new FileSessionStorage({ sessionsDir: root });
  await storage.save('cold', { title: '', gitRoot: '', messages: [{ role: 'user', content: 'Preserved history' }] });
  const lock = path.join(root, '.location-topology.lock');
  try {
    const owner = spawnSync(process.execPath, ['-e',
      'require("node:fs").writeFileSync(process.argv[1], `${process.pid} 1234abcd\\n`); process.exit(1);', lock],
    { windowsHide: true });
    expect(owner.status).toBe(1);
    await expect(new FileSessionStorage({ sessionsDir: root }).readConversationPageBoundary('cold')).resolves.toBeTruthy();
    for (const raw of [`${process.pid} 1234abcd\n`, 'unknown-owner\n']) {
      await fs.writeFile(lock, raw);
      await fs.utimes(lock, new Date(0), new Date(0));
      await expect(new FileSessionStorage({ sessionsDir: root }).readConversationPageBoundary('cold'))
        .rejects.toMatchObject({ code: 'data_changed' });
      expect(await fs.readFile(lock, 'utf8')).toBe(raw);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('waits for its own in-flight write before capturing a stable full snapshot', async () => {
  const f = await heldWrite();
  let settled = false;
  const result = f.storage.readFullSnapshot('owned-read').then(
    snapshot => { settled = true; return { snapshot }; },
    error => { settled = true; return { error }; },
  );
  try {
    await expect(new FileSessionStorage({ sessionsDir: f.sessionsDir }).readFullSnapshot('owned-read'))
      .rejects.toMatchObject({ code: 'data_changed', reason: 'writer_active' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    f.release();
    await f.writing;
    expect(await result).toMatchObject({ snapshot: { data: { title: 'after' } } });
  } finally { await f.close(); }
});

it('waits for an owned Actor write and rejects a foreign Actor read during replacement', async () => {
  const f = await heldWrite();
  let settled = false;
  const reading = f.storage.readActorSnapshot('owned-read').then(
    snapshot => { settled = true; return snapshot; },
  );
  try {
    await expect(new FileSessionStorage({ sessionsDir: f.sessionsDir }).readActorSnapshot('owned-read'))
      .rejects.toMatchObject({ code: 'data_changed', reason: 'writer_active' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    f.release();
    await f.writing;
    await expect(reading).resolves.toBeUndefined();
  } finally { await f.close(); }
});

it.each(['read', 'readFullSnapshot', 'readActorSnapshot'] as const)('honors timeout and cancellation while %s waits for its writer', async method => {
  const f = await heldWrite();
  const controller = new AbortController();
  const read = (options: SessionReadOptions) => f.storage[method]('owned-read', options);
  try {
    await expect(read({ timeoutMs: 20 })).rejects.toMatchObject({ code: 'read_timeout' });
    const cancelled = read({ signal: controller.signal });
    const rejected = expect(cancelled).rejects.toMatchObject({ code: 'read_cancelled' });
    controller.abort();
    await rejected;
    f.release();
    await f.writing;
    if (method === 'readActorSnapshot') await expect(read({})).resolves.toBeUndefined();
    else await expect(read({})).resolves.toBeTruthy();
  } finally { await f.close(); }
});

it('keeps the last committed data readable after an owned write fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-owned-read-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions') });
  const data = { messages: [], title: 'committed', gitRoot: root };
  await storage.save('failed-read', data);
  const failure = new Error('Controlled commit failure');
  const rename = fs.rename.bind(fs);
  const probe = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith(`${path.sep}failed-read.jsonl`)) throw failure;
    return rename(from, to);
  });
  try {
    await expect(storage.save('failed-read', { ...data, title: 'uncommitted' })).rejects.toBe(failure);
    probe.mockRestore();
    await expect(storage.read('failed-read')).resolves.toMatchObject({ title: 'committed' });
  } finally {
    probe.mockRestore();
    expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['read', 'readFullSnapshot'] as const)('returns before a second owned write queued after %s', async method => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-owned-read-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions') });
  const data = { messages: [], title: 'before', gitRoot: root };
  await storage.save('queued-read', data);
  const gates = Array.from({ length: 2 }, () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { entered, wait, enter, release };
  });
  const rename = fs.rename.bind(fs);
  let commit = 0;
  const probe = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith(`${path.sep}queued-read.jsonl`)) {
      const gate = gates[commit++];
      if (gate) { gate.enter(); await gate.wait; }
    }
    return rename(from, to);
  });
  const first = storage.save('queued-read', { ...data, title: 'first' });
  let second: Promise<void> | undefined;
  try {
    await gates[0]!.entered;
    let settled = false;
    const reading = (method === 'read' ? storage.read('queued-read')
      : storage.readFullSnapshot('queued-read').then(snapshot => snapshot?.data)).then(
      value => { settled = true; return { value }; },
      error => { settled = true; return { error }; },
    );
    second = storage.save('queued-read', { ...data, title: 'second' });
    gates[0]!.release();
    // The read waits only for the write queued before it; the later write
    // waits for the read instead of starving it.
    expect(await reading).toMatchObject({ value: { title: 'first' } });
    expect(settled).toBe(true);
    await gates[1]!.entered;
    gates[1]!.release();
    await second;
    await expect(storage.read('queued-read')).resolves.toMatchObject({ title: 'second' });
  } finally {
    for (const gate of gates) gate.release();
    try { await Promise.all([first, second]); }
    finally {
      probe.mockRestore();
      expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

it.each(['read', 'readFullSnapshot', 'readConversationPageCache', 'readConversationPageBoundary'] as const)(
  'keeps %s readable while the same instance writes back to back', async method => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-busy-read-'));
    const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions') });
    const data = { messages: [{ role: 'user' as const, content: 'saved' }], title: 'busy', gitRoot: root };
    await storage.save('busy-read', data);
    const read = () => method === 'readConversationPageCache'
      ? storage.readConversationPageCache('busy-read', { limit: 10, maxPageBytes: 65_536,
        maxInlineEntryBytes: 32_768, reservedBytes: 0 })
      : storage[method]('busy-read');
    let writing = true;
    const writer = (async () => {
      for (let index = 0; index < 40; index += 1) {
        await storage.mutateUiHistory('busy-read', () => [{ type: 'info', text: `step ${index}` }]);
      }
      writing = false;
    })();
    try {
      const failures: unknown[] = [];
      while (writing) {
        await read().catch((error: unknown) => { failures.push(error); });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(failures).toEqual([]);
    } finally {
      await writer;
      expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it('releases later writes once a stuck strict read exhausts its budget', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-stuck-read-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions') });
  const data = { messages: [{ role: 'user' as const, content: 'saved' }], title: 'before', gitRoot: root };
  await storage.save('stuck-read', data);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const readFile = fs.readFile.bind(fs);
  let stuck = false;
  const probe = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    // Only the strict read gets stuck; the save's own reads proceed.
    if (!stuck && String(args[0]).endsWith(`${path.sep}stuck-read.jsonl`)) { stuck = true; await gate; }
    return readFile(...args);
  });
  try {
    await expect(storage.read('stuck-read', { timeoutMs: 50 })).rejects.toMatchObject({ code: 'read_timeout' });
    expect(stuck).toBe(true);
    // The timed-out read is still stuck in the filesystem; the Run's next save must not wait for it.
    const saved = await Promise.race([
      storage.save('stuck-read', { ...data, title: 'after' }).then(() => 'saved'),
      new Promise(resolve => setTimeout(resolve, 2_000, 'blocked')),
    ]);
    expect(saved).toBe('saved');
  } finally {
    release();
    probe.mockRestore();
    expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
