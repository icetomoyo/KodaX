import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('runtime.memory note stores', () => {
  let homeDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-runtime-memory-home-'));
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-runtime-memory-proj-'));
  });

  afterEach(async () => {
    fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('exposes the note stores and retires the governed project controller', async () => {
    const { createKodaXRuntime } = await import('../tests/runtime-fixture.js');
    const runtime = await createKodaXRuntime({ homeDir });
    try {
      expect(runtime.memory).not.toHaveProperty('forProject');
      const { project, user } = await runtime.memory.notes(projectRoot);
      await project.write({ id: 'build', type: 'project', description: 'Use make build', body: 'Run make build.' });
      expect((await project.list()).map(note => note.id)).toEqual(['build']);
      expect(await user.list()).toEqual([]);
    } finally {
      await runtime.close();
    }
    await expect(runtime.memory.notes(projectRoot)).rejects.toThrow(/closed/i);
  }, 60_000);
});
