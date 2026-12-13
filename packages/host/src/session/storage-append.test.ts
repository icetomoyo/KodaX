import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createSessionLineage } from '@kodax-ai/agent';
import { FileSessionStorage } from './storage.js';
import { deriveProjectKeyFromRoot } from './project-key.js';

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
