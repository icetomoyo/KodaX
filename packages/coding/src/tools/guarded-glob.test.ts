import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { search } from './guarded-glob.js';

const deadline = vi.hoisted(() => ({ fire: undefined as undefined | (() => void) }));
vi.mock('node:timers', async importOriginal => {
  const original = await importOriginal<typeof import('node:timers')>();
  return { ...original, setTimeout(fn: () => void, ms: number) {
    if (ms === 25_000) deadline.fire = fn;
    return original.setTimeout(fn, ms);
  } };
});

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

it('cancels a live search and reaps the enumerator before returning', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kodax-search-stop-'));
  const controller = new AbortController();
  const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  let child: ChildProcess | undefined;
  try {
    await writeFile(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '', { mode: 0o700 });
    vi.stubEnv('PATH', dir + path.delimiter + process.env.PATH);
    const root = path.join(dir, 'source');
    await mkdir(root);
    vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => {
      child = original.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], options);
      child.once('spawn', () => controller.abort());
      return child;
    });
    await expect(search({ kind: 'glob', root, limit: 1, scanOffset: 0 },
      { backups: new Map(), abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['--no-config']), expect.anything());
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    child?.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 10_000);

it('returns partial matches on the hard deadline even when a path hook hangs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kodax-search-deadline-'));
  let checked = 0;
  try {
    for (const file of ['one.txt', 'two.txt']) await writeFile(path.join(root, file), 'needle');
    const result = await search({ kind: 'grep', regex: /needle/, root, limit: 10, scanOffset: 0 }, {
      backups: new Map(),
      assertReadablePathEntry: async (_file, kind) => {
        if (kind === 'file' && ++checked === 2) {
          deadline.fire!();
          await new Promise<void>(() => {});
        }
      },
    });
    expect(result.incomplete).toMatch(/timed out/);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toContain('needle');
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});
