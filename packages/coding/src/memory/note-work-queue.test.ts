import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { awaitNoteWork, enqueueNoteWork } from './note-work-queue.js';

it('waits for queued note work until the shutdown deadline', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let finished = false;
  const work = enqueueNoteWork(['user-store'], async () => { await gate; finished = true; });
  try {
    await awaitNoteWork(10);
    expect(finished).toBe(false);
    const settled = awaitNoteWork(2_000);
    release();
    await settled;
    expect(finished).toBe(true);
  } finally {
    release();
    await work;
  }
});

it.each(['project', 'user'])('serializes Hosts that reach the same %s store through different paths', async scope => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'note-queue-'));
  const real = path.join(home, 'store');
  await mkdir(real);
  const alias = path.join(home, 'alias');
  await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const roots = (dir: string, id: string) => ['project', 'user'].map(name =>
    path.join(dir, name === scope ? name : `${name}-${id}`));
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const first = enqueueNoteWork(roots(real, 'a'), () => blocked);
  let started = false;
  const later = enqueueNoteWork(roots(alias, 'b'), async () => { started = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(started).toBe(false);
    release();
    await later;
    expect(started).toBe(true);
  } finally {
    release();
    await Promise.all([first, later]);
    await rm(home, { recursive: true, force: true });
  }
});
