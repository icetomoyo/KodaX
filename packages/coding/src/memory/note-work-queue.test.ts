import { expect, it } from 'vitest';
import { awaitNoteWork, enqueueNoteWork } from './note-work-queue.js';

it('waits for queued note work until the shutdown deadline', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let finished = false;
  const work = enqueueNoteWork(async () => { await gate; finished = true; });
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
