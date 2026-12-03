import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

test('the bundled ready Host removes only abandoned publications through its lazy maintenance entry', { timeout: 60_000 }, async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-bundled-maintenance-'));
  const configHome = path.join(homeDir, '.kodax');
  const root = path.join(configHome, 'runtime/daemon', 'default');
  await fs.mkdir(root, { recursive: true });
  const record = { runtimeId: 'retired-publication', pid: 2_147_483_647,
    processStartIdentity: 'retired', createdAt: new Date().toISOString(), kind: 'daemon' };
  const abandoned = path.join(root, `daemon.lock.${randomUUID()}.tmp`);
  const active = path.join(root, `daemon.lock.${randomUUID()}.tmp`);
  await fs.writeFile(abandoned, JSON.stringify(record));
  const activeBytes = JSON.stringify({ ...record, pid: process.pid });
  await fs.writeFile(active, activeBytes);
  let client;
  try {
    client = await ensureKodaXHostClient({ client: { name: 'bundled-maintenance', version: '1.0.0' }, homeDir, daemonStartupTimeoutMs: 30_000 });
    const deadline = Date.now() + 15_000;
    while (true) {
      try { await fs.access(abandoned); }
      catch (error) { if (error.code === 'ENOENT') break; throw error; }
      assert.ok(Date.now() < deadline, 'The ready Host did not perform its idle maintenance round');
      await delay(50);
    }
    assert.equal(await fs.readFile(active, 'utf8'), activeBytes);
    assert.equal((await client.call('host.get')).host.id, client.handshake.host.id);
  } finally {
    if (client) {
      const owner = JSON.parse(await fs.readFile(path.join(root, 'daemon.lock'), 'utf8'));
      try { await client.call('host.stop', { requestId: randomUUID() }); }
      finally { client.close(); }
      assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
    }
    await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
