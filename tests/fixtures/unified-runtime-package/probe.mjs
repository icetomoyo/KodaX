import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as runtimeSdk from '@kodax-ai/kodax/runtime';
import * as clientSdk from '@kodax-ai/kodax/client';
import * as rootSdk from '@kodax-ai/kodax';

const homeDir = process.argv[2];
for (const sdk of [runtimeSdk, rootSdk]) {
  for (const name of [
    'createKodaXRuntime', 'ensureKodaXRuntime', 'connectKodaXRuntime',
    'createKodaXHostRuntime', 'acquireKodaXInlineOwner', 'setKodaXRuntimeOwnerMode',
  ]) {
    assert.equal(name in sdk, false, `${name} must not be exported by a published SDK entry`);
  }
}
for (const name of ['ensureKodaXClient', 'connectKodaXClient']) {
  assert.equal(name in clientSdk, false, `${name} must not be exported by @kodax-ai/kodax/client`);
}

let host;
let peer;
let owner;
try {
  host = await clientSdk.ensureKodaXHostClient({
    homeDir,
    daemonStartupTimeoutMs: 60_000,
    client: { name: 'packed-unified-host', version: '1.0.0' },
  });
  owner = runtimeSdk.getKodaXRuntimeOwnerState({ homeDir }).owner;
  assert.ok(owner, 'Expected a published Host owner');
  assert.notEqual(owner.pid, process.pid, 'The SDK caller must not own the execution process');
  assert.equal(host.handshake.host.id, owner.runtimeId);
  const { session } = await host.call('session.create', { requestId: randomUUID(), title: 'Packed unified Host' });
  peer = await clientSdk.ensureKodaXHostClient({
    homeDir,
    daemonStartupTimeoutMs: 30_000,
    client: { name: 'packed-unified-peer', version: '1.0.0' },
  });
  assert.equal(peer.handshake.host.id, host.handshake.host.id);
  host.close();
  host = undefined;
  assert.ok((await peer.call('session.list', {})).items.some(item => item.id === session.id), 'Disconnect must retain the shared Session');
} finally {
  const shutdown = peer ?? host;
  if (shutdown) {
    try { await shutdown.call('host.stop', { requestId: randomUUID() }); }
    finally { peer?.close(); host?.close(); }
  }
  if (owner) {
    const stopped = await runtimeSdk.waitForRuntimeDaemonShutdown({ configHome: path.join(homeDir, '.kodax'), owner });
    assert.equal(stopped.status, 'succeeded', JSON.stringify(stopped));
  }
}
process.stdout.write('PACKED_UNIFIED_HOST_PASSED\n');
