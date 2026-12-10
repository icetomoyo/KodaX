import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureKodaXHostClient } from '@kodax-ai/kodax/client';
import { getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '@kodax-ai/kodax/runtime';

const [homeDir, barrier, role] = process.argv.slice(2);
if (role !== 'verify') {
  // Both independent callers load the installed SDK before the parent releases
  // them together. Neither can acquire a Host before this explicit barrier.
  await writeFile(path.join(barrier, `${role}.ready`), String(process.pid));
  const deadline = Date.now() + 30_000;
  while (!existsSync(path.join(barrier, 'go'))) {
    assert.ok(Date.now() < deadline, 'Concurrent launcher barrier timed out');
    await delay(20);
  }
}
const client = await ensureKodaXHostClient({
  homeDir,
  daemonStartupTimeoutMs: 60_000,
  client: { name: `concurrent-${role}`, version: '1.0.0' },
});
let owner;
try {
  if (role === 'verify') {
    owner = getKodaXRuntimeOwnerState({ homeDir }).owner;
    const sessions = (await client.call('session.list', {})).items;
    assert.ok(sessions.some(session => session.title === 'concurrent-first'));
    assert.ok(sessions.some(session => session.title === 'concurrent-second'));
    process.stdout.write(JSON.stringify({ runtimeId: client.handshake.host.id, pid: owner.pid,
      sessionIds: sessions.map(session => session.id) }) + '\n');
  } else {
    const { session } = await client.call('session.create', { requestId: randomUUID(), title: `concurrent-${role}` });
    const descriptor = JSON.parse(await readFile(path.join(homeDir, '.kodax/runtime/daemon/default/daemon.json'), 'utf8'));
    assert.equal(descriptor.status, 'ready');
    assert.equal(descriptor.runtimeId, client.handshake.host.id);
    assert.notEqual(descriptor.pid, process.pid);
    process.stdout.write(JSON.stringify({ runtimeId: client.handshake.host.id, pid: descriptor.pid, sessionId: session.id }) + '\n');
  }
} finally {
  if (owner) {
    try { await client.call('host.stop', { requestId: randomUUID() }); } finally { client.close(); }
    const stopped = await waitForRuntimeDaemonShutdown({ configHome: path.join(homeDir, '.kodax'), owner });
    assert.equal(stopped.status, 'succeeded', JSON.stringify(stopped));
  } else client.close();
}
