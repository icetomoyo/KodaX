import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';

/**
 * Review preparation refuses a Session it cannot review in. Skill, prompt
 * command, review and /agents lean preparation themselves are covered by
 * src/sdk-invocations.test.ts; the v2 product path (review.start,
 * agent.reviewLean) by src/repl-host/host-commands.test.ts.
 */
async function seedProject(): Promise<string> {
  const run = promisify(execFile);
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-t37-review-'));
  const git = (args: string[]) => run('git', args, { cwd: projectRoot, windowsHide: true });
  await git(['init', '-q']);
  await git(['config', 'user.email', 't37@test.local']);
  await git(['config', 'user.name', 't37']);
  await writeFile(path.join(projectRoot, 'a.txt'), 'one\n', 'utf8');
  await git(['add', 'a.txt']);
  await git(['commit', '-qm', 'base']);
  await writeFile(path.join(projectRoot, 'a.txt'), 'one\ntwo\n', 'utf8');
  return projectRoot;
}

it('refuses review preparation for a missing, foreign-workspace or archived Session', async () => {
  const projectRoot = await seedProject();
  const runtime = await createKodaXRuntime({ homeDir: projectRoot });
  try {
    await runtime.sessions.create({ sessionId: 'session-t37-review', projectPath: projectRoot });
    await expect(runtime.invocations.prepareReview({
      projectRoot, sessionId: 'missing-session', args: ['--workflow'],
    })).rejects.toThrow();
    await expect(runtime.invocations.prepareReview({
      projectRoot: path.dirname(projectRoot), sessionId: 'session-t37-review', args: ['--workflow'],
    })).rejects.toThrow(/workspace|project/i);
    const workflowReview = await runtime.invocations.prepareReview({
      projectRoot, sessionId: 'session-t37-review', args: ['--workflow'],
    });
    expect(workflowReview.kind).toBe('workflow');
    await runtime.sessions.archive('session-t37-review');
    await expect(runtime.invocations.prepareReview({
      projectRoot, sessionId: 'session-t37-review', args: ['--workflow'],
    })).rejects.toThrow(/archived/i);
  } finally {
    await runtime.close();
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);
