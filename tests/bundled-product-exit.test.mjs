import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureKodaXClient, connectKodaXClient, ensureKodaXHostClient, readKodaXClientExits } from '../dist/sdk-client.js';

async function verifiedExit(homeDir, clientInfo, requestId) {
  const deadline = Date.now() + 20_000;
  do {
    const receipt = (await readKodaXClientExits({ homeDir, clientInfo })).find(row => row.requestId === requestId);
    if (receipt?.host.state === 'failed') assert.fail(receipt.host.message);
    if (receipt?.host.state === 'succeeded' && receipt.recovery?.state === 'ready') return receipt;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Exact Host exit was not verified.');
}

// V1_WIRE: deleted with v1 at T15 (FEATURE_314). Space quits through `lifecycle.requestExit` until then.
test('Product quit protects an idle peer after the exiting client immediately disconnects', { timeout: 60_000 }, async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-product-exit-peer-'));
  const ownInfo = { name: 'exiting', instanceId: randomUUID(), instanceSecret: randomUUID() };
  const peerInfo = { name: 'idle-peer', instanceId: randomUUID(), instanceSecret: randomUUID() };
  const own = await ensureKodaXClient({ homeDir, clientInfo: ownInfo });
  const peer = await connectKodaXClient({ homeDir, clientInfo: peerInfo });
  try {
    await peer.sessions.create({ projectPath: homeDir });
    await own.lifecycle.requestExit({ requestId: 'quit-own', shutdownHost: true });
    await own.disconnect();
    let receipt;
    const deadline = Date.now() + 10_000;
    do {
      receipt = (await readKodaXClientExits({ homeDir, clientInfo: ownInfo })).find(row => row.requestId === 'quit-own');
      if (receipt?.host.state === 'protected' || receipt?.host.state === 'succeeded') break;
      await delay(25);
    } while (Date.now() < deadline);
    assert.equal(receipt?.host.state, 'protected');
    assert.ok((await peer.sessions.create({ projectPath: homeDir })).id);
  } finally {
    await own.disconnect();
    try { await peer.lifecycle.requestExit({ requestId: 'quit-peer', shutdownHost: true });
      await peer.disconnect(); await verifiedExit(homeDir, peerInfo, 'quit-peer'); }
    catch (error) { if (!/closed|disconnected|socket|connection|EOF|EPIPE/i.test(String(error))) throw error; }
    await peer.disconnect();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// V1_WIRE: deleted with v1 at T15 (FEATURE_314).
test('Product quit verifies exact process cleanup offline and never quits a replacement Host', { timeout: 90_000 }, async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-product-exit-'));
  const clientInfo = { name: 'Space-exit-test', instanceId: randomUUID(), instanceSecret: randomUUID() };
  let client;
  let ownerExitVerified = false;
  try {
    client = await ensureKodaXClient({ homeDir, clientInfo });
    const accepted = await client.lifecycle.requestExit({ requestId: 'quit-original', shutdownHost: true });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.host.state, 'pending');
    await client.disconnect();
    const completed = await verifiedExit(homeDir, clientInfo, 'quit-original');
    ownerExitVerified = true;
    assert.equal(completed.cleanup.state, 'succeeded', JSON.stringify(completed));
    assert.equal(completed.host.cleanup, 'succeeded');
    assert.equal(completed.host.owner.runtimeId, accepted.runtimeId);
    // Emulate the legacy client's lost acknowledgement after a real verified
    // process/Job shutdown. Keep the actual owner and shutdown evidence intact.
    const digest = value => createHash('sha256').update(value).digest('hex');
    const file = path.join(homeDir, '.kodax', 'runtime', 'daemon', 'default', 'client-exits',
      digest(accepted.clientId), `${digest(accepted.requestId)}.json`);
    const original = JSON.parse(await readFile(file, 'utf8'));
    const unconfirmed = JSON.stringify({ ...original, cleanup: { ...original.cleanup, state: 'unknown',
      issues: ['Client memory work remains unconfirmed.'] } });
    await writeFile(file, unconfirmed);
    const priorExits = new Map([[accepted.requestId, JSON.parse(unconfirmed)]]);
    for (let restart = 0; restart < 2; restart += 1) {
      const offline = await verifiedExit(homeDir, clientInfo, 'quit-original');
      assert.equal(offline.cleanup.state, 'unknown');
      assert.equal(offline.recovery.nextAction, 'start_or_connect');
      ownerExitVerified = false;
      client = await ensureKodaXClient({ homeDir, clientInfo });
      const recovered = await client.lifecycle.readExit('quit-original');
      assert.equal(recovered.cleanup.state, 'unknown');
      assert.equal(recovered.recovery.state, 'ready');
      assert.equal(recovered.host.replacementRunning, true);
      // Each read freshly verifies OS identity. A previous ready assessment is
      // not a cached proof for a later list call whose probe is unconfirmed.
      const pendingDeadline = Date.now() + 20_000;
      let pending = await client.lifecycle.listPendingExits();
      while (pending.length && Date.now() < pendingDeadline) {
        // Every historical generation is freshly checked. A prior replacement
        // can also be temporarily unconfirmed, but never identify the new Host.
        assert.equal(new Set(pending.map(row => row.requestId)).size, pending.length);
        for (const row of pending) {
          const prior = priorExits.get(row.requestId);
          assert.ok(prior, `Unexpected pending exit: ${JSON.stringify(row)}`);
          assert.equal(row.runtimeId, prior.runtimeId);
          assert.equal(row.clientId, prior.clientId);
          assert.deepEqual(row.host.owner, prior.host.owner);
          assert.equal(row.host.cleanup, 'succeeded');
          assert.deepEqual(row.cleanup, prior.cleanup);
          assert.equal(row.recovery.state, 'blocked');
          const retryReasons = ['daemon_active'];
          if (prior.host.owner.processContainment === 'windows-job') retryReasons.push('containment_active');
          assert.ok(retryReasons.includes(row.recovery.reason), JSON.stringify(row));
          assert.equal(row.recovery.nextAction, 'retry_verification');
        }
        await delay(50);
        pending = await client.lifecycle.listPendingExits();
      }
      assert.deepEqual(pending, []);
      const replayed = await client.lifecycle.requestExit({ requestId: 'quit-original', shutdownHost: true });
      assert.equal(replayed.runtimeId, accepted.runtimeId);
      assert.equal(replayed.recovery.state, 'ready');
      await delay(100);
      assert.ok((await client.sessions.create({ projectPath: homeDir })).id);
      assert.equal(await readFile(file, 'utf8'), unconfirmed);
      const requestId = `quit-replacement-${restart}`;
      const replacement = await client.lifecycle.requestExit({ requestId, shutdownHost: true });
      assert.notEqual(replacement.runtimeId, accepted.runtimeId);
      await client.disconnect();
      const replacementExit = await verifiedExit(homeDir, clientInfo, requestId);
      assert.equal(replacementExit.runtimeId, replacement.runtimeId);
      assert.deepEqual(replacementExit.host.owner, replacement.host.owner);
      priorExits.set(requestId, replacementExit);
      ownerExitVerified = true;
    }
  } finally {
    if (client) {
      let cleanupRequested = false;
      try {
        await client.lifecycle.requestExit({ requestId: 'test-cleanup', shutdownHost: true });
        cleanupRequested = true;
      } catch (error) {
        if (!ownerExitVerified || !/closed|disconnected|socket|connection|EOF/i.test(String(error))) throw error;
      } finally { await client.disconnect(); }
      if (cleanupRequested) {
        await verifiedExit(homeDir, clientInfo, 'test-cleanup');
        ownerExitVerified = true;
      }
    }
    assert.equal(ownerExitVerified, true, `Host exit remains unverified; preserving ${homeDir}`);
    // Never delete storage while this test's Host may still own it.
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// The same quits through `client.exit.request` of a v2 client, against a Host in its own process.
const v2Client = info => ({ client: { ...info, version: '1.0.0' }, daemonStartupTimeoutMs: 30_000 });

test('v2 client exit protects an idle peer after the exiting client immediately closes', { timeout: 60_000 }, async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-v2-exit-peer-'));
  const ownInfo = { name: 'exiting', instanceId: randomUUID(), instanceSecret: randomUUID() };
  const peerInfo = { name: 'idle-peer', instanceId: randomUUID(), instanceSecret: randomUUID() };
  const own = await ensureKodaXHostClient({ homeDir, ...v2Client(ownInfo) });
  const peer = await ensureKodaXHostClient({ homeDir, ...v2Client(peerInfo) });
  let peerExited = false;
  try {
    assert.equal(peer.handshake.host.id, own.handshake.host.id);
    await peer.call('session.create', { requestId: randomUUID(), projectRoot: homeDir });
    const { exit } = await own.call('client.exit.request', { requestId: 'quit-own', shutdownHost: true });
    assert.equal(exit.runtimeId, own.handshake.host.id);
    own.close();
    let receipt;
    const deadline = Date.now() + 10_000;
    do {
      receipt = (await readKodaXClientExits({ homeDir, clientInfo: ownInfo })).find(row => row.requestId === 'quit-own');
      if (receipt?.host.state === 'protected' || receipt?.host.state === 'succeeded') break;
      await delay(25);
    } while (Date.now() < deadline);
    assert.equal(receipt?.host.state, 'protected');
    assert.ok((await peer.call('session.create', { requestId: randomUUID(), projectRoot: homeDir })).session.id);
    await peer.call('client.exit.request', { requestId: 'quit-peer', shutdownHost: true });
    peer.close();
    await verifiedExit(homeDir, peerInfo, 'quit-peer');
    peerExited = true;
  } finally {
    own.close(); peer.close();
    // Never delete storage while this test's Host may still own it.
    assert.equal(peerExited, true, `Host exit remains unverified; preserving ${homeDir}`);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2 client exit is verified offline and its replay never quits a replacement Host', { timeout: 90_000 }, async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-v2-exit-'));
  const clientInfo = { name: 'v2-exit-test', instanceId: randomUUID(), instanceSecret: randomUUID() };
  let client;
  let ownerExitVerified = false;
  try {
    client = await ensureKodaXHostClient({ homeDir, ...v2Client(clientInfo) });
    const originalHost = client.handshake.host.id;
    const { exit: accepted } = await client.call('client.exit.request', { requestId: 'quit-original', shutdownHost: true });
    assert.equal(accepted.runtimeId, originalHost);
    client.close();
    const completed = await verifiedExit(homeDir, clientInfo, 'quit-original');
    ownerExitVerified = true;
    assert.equal(completed.cleanup.state, 'succeeded', JSON.stringify(completed));
    assert.equal(completed.host.cleanup, 'succeeded');
    assert.equal(completed.host.owner.runtimeId, originalHost);
    // As in the v1 test: the exit's acknowledgement was lost after a verified shutdown.
    const digest = value => createHash('sha256').update(value).digest('hex');
    const file = path.join(homeDir, '.kodax', 'runtime', 'daemon', 'default', 'client-exits',
      digest(completed.clientId), `${digest(completed.requestId)}.json`);
    const original = JSON.parse(await readFile(file, 'utf8'));
    const unconfirmed = JSON.stringify({ ...original, cleanup: { ...original.cleanup, state: 'unknown',
      issues: ['Client memory work remains unconfirmed.'] } });
    await writeFile(file, unconfirmed);
    const offline = await verifiedExit(homeDir, clientInfo, 'quit-original');
    assert.equal(offline.cleanup.state, 'unknown');
    assert.equal(offline.recovery.nextAction, 'start_or_connect');
    ownerExitVerified = false;
    client = await ensureKodaXHostClient({ homeDir, ...v2Client(clientInfo) });
    assert.notEqual(client.handshake.host.id, originalHost);
    const { exit: recovered } = await client.call('client.exit.get', { exitId: 'quit-original' });
    assert.equal(recovered.cleanup.state, 'unknown');
    assert.equal(recovered.recovery?.state, 'ready');
    assert.equal(recovered.host.replacementRunning, true);
    assert.deepEqual((await client.call('client.exit.list')).items, []);
    // Asking again for the old exit answers with it and stops nothing of the replacement Host.
    const { exit: replayed } = await client.call('client.exit.request', { requestId: 'quit-original', shutdownHost: true });
    assert.equal(replayed.runtimeId, originalHost);
    assert.equal(replayed.recovery?.state, 'ready');
    await delay(100);
    assert.ok((await client.call('session.create', { requestId: randomUUID(), projectRoot: homeDir })).session.id);
    assert.equal(await readFile(file, 'utf8'), unconfirmed);
    const replacementHost = client.handshake.host.id;
    const { exit: replacement } = await client.call('client.exit.request', { requestId: 'quit-replacement', shutdownHost: true });
    assert.equal(replacement.runtimeId, replacementHost);
    client.close();
    const replacementExit = await verifiedExit(homeDir, clientInfo, 'quit-replacement');
    assert.equal(replacementExit.host.owner.runtimeId, replacementHost);
    ownerExitVerified = true;
  } finally {
    client?.close();
    assert.equal(ownerExitVerified, true, `Host exit remains unverified; preserving ${homeDir}`);
    // Never delete storage while this test's Host may still own it.
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
