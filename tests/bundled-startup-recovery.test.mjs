import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequestId, ensureKodaXClient, ensureKodaXHostClient } from '../dist/sdk-client.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';
import { waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

// The CLI and REPL start the Host through the v2 launcher, so its timing is the one users see.
const LAUNCHERS = {
  v2: async options => {
    const client = await ensureKodaXHostClient({ client: { name: 'bundled-startup-recovery', version: '1.0.0' }, ...options });
    return {
      messageCount: async sessionId => (await client.call('session.get', { sessionId })).session.messageCount,
      historyTexts: async sessionId => (await client.call('history.read', { sessionId, limit: 10 })).items.map(item => item.text),
      disconnect: async () => client.close(),
      shutdown: async () => {
        // A peer that just closed may not have left the Host yet.
        const deadline = Date.now() + 5_000;
        while (!(await client.call('host.preflight')).canStop && Date.now() < deadline) await delay(50);
        await client.call('host.stop', { requestId: createRequestId() });
        // Closed at once, so the client does not start a new Host when this one goes away.
        client.close();
      },
    };
  },
  // V1_WIRE: deleted with v1 at T15 (FEATURE_314). Space starts its Host through ensureKodaXClient until then.
  v1: async options => {
    const client = await ensureKodaXClient(options);
    return {
      messageCount: async sessionId => (await client.sessions.read(sessionId)).msgCount,
      historyTexts: async sessionId => (await client.sessions.readHistory(sessionId, { limit: 10 })).items.map(item => item.text),
      disconnect: () => client.disconnect(),
      shutdown: () => client.host.shutdown(),
    };
  },
};

async function closeFixtureHost(clients, configHome) {
  const closing = clients.splice(0);
  if (!closing[0]) return;
  let owner;
  try {
    owner = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.lock'), 'utf8'));
    await Promise.all(closing.slice(1).map(client => client.disconnect()));
    await closing[0].shutdown();
  } finally {
    await Promise.all(closing.map(client => client.disconnect()));
  }
  const result = await waitForRuntimeDaemonShutdown({ configHome, owner });
  assert.equal(result.status, 'succeeded', 'The exact fixture Host and its process containment must exit');
  return owner.runtimeId;
}

async function resumeWithHistoricalRecords(t, launch) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-startup-reused-pids-'));
  const configHome = path.join(homeDir, '.kodax');
  const registry = path.join(configHome, 'runtime/processes/children');
  const clients = [];
  const records = [];
  let passed = false;
  try {
    await mkdir(registry, { recursive: true });
    const ownerPid = 2_146_999_999;
    assert.throws(() => process.kill(ownerPid, 0), { code: 'ESRCH' });
    // The live test process is an unrelated reused PID. A faulty cleanup must
    // never gain termination authority from these deliberately incomplete records.
    for (let index = 0; index < 512; index++) {
      const registrationId = randomUUID();
      const shape = index % 4;
      const hasIdentity = shape !== 0;
      const pid = shape === 2 ? 2_147_001_000 + index : process.pid;
      if (shape === 2) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      const file = `${pid}.${registrationId}.json`;
      const bytes = JSON.stringify({
        version: 4, registrationId, pid, ownerPid, registeredAtMs: 100,
        ownerProcessStartIdentity: 'windows:retired-owner',
        kind: 'startup-reused-pid-fixture', command: 'no-command-is-executed',
        ...(hasIdentity ? { processStartIdentity: '1' } : {}), processTreeComplete: false,
        ...(shape >= 2 ? { processTreeIdentities: [{ pid, creationTime: '1' }] } : {}),
      });
      records.push({ file, bytes, hasIdentity });
      await writeFile(path.join(registry, file), bytes);
    }
    const sessionId = '20261031_000001_371000000002';
    const messages = [{ role: 'user', content: 'Preserve this saved history while recovering.' }];
    await new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome })
      .save(sessionId, { title: 'Resume with historical records', gitRoot: homeDir, messages });
    for (let generation = 0; generation < 2; generation++) {
      const started = performance.now();
      const stages = [];
      const client = await launch({ homeDir, daemonStartupTimeoutMs: 12_000,
        onStartupProgress: progress => {
          if (stages.length < 24) stages.push({ ms: Math.round(performance.now() - started), stage: progress.stage,
            phase: progress.stage === 'initializing' ? progress.phase : undefined,
            reason: progress.stage === 'waiting' ? progress.reason : undefined });
        },
      });
      clients.push(client);
      const readyMs = Math.round(performance.now() - started);
      t.diagnostic(`512 mixed historical records: generation ${generation + 1} ready ${readyMs} ms; stages ${JSON.stringify(stages)}`);
      assert.ok(readyMs < 10_000, `Historical registry recovery took ${readyMs} ms`);
      assert.equal(await client.messageCount(sessionId), messages.length);
      assert.ok((await client.historyTexts(sessionId)).some(text => text.includes(messages[0].content)));
      for (const record of records) {
        const file = path.join(registry, ...(record.hasIdentity ? ['.unresolved'] : []), record.file);
        assert.equal(await readFile(file, 'utf8'), record.bytes, 'Recovery must retain the original evidence');
      }
      await closeFixtureHost(clients, configHome);
    }
    const saved = await new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome }).load(sessionId);
    assert.deepEqual(saved.messages, messages);
    passed = true;
  } finally {
    await closeFixtureHost(clients, configHome);
    if (passed) {
      assert.equal(path.dirname(homeDir), path.resolve(os.tmpdir()));
      await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } else t.diagnostic(`Retained isolated fixture: ${homeDir}`);
  }
}

async function concurrentResume(t, launch) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-startup-recovery-'));
  const configHome = path.join(homeDir, '.kodax');
  const registry = path.join(configHome, 'runtime/processes/children');
  const clients = [];
  let passed = false;
  try {
    await mkdir(registry, { recursive: true });
    const ownerPid = 2_146_999_999;
    assert.throws(() => process.kill(ownerPid, 0), { code: 'ESRCH' });
    for (let index = 0; index < 220; index++) {
      const pid = 2_147_000_000 + index;
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      const registrationId = randomUUID();
      await writeFile(path.join(registry, `${pid}.${registrationId}.json`), JSON.stringify({
        version: 4, registrationId, pid, ownerPid, registeredAtMs: Date.now(),
        kind: 'startup-recovery-fixture', command: 'no-command-is-executed',
        processStartIdentity: '1', processTreeIdentities: [{ pid, creationTime: '1' }],
        processTreeComplete: true,
      }));
    }
    const pendingPid = 2_147_000_220;
    assert.throws(() => process.kill(pendingPid, 0), { code: 'ESRCH' });
    const pendingRegistration = randomUUID();
    const pendingName = `${pendingPid}.${pendingRegistration}.json`;
    const pendingFile = path.join(registry, pendingName);
    // The owner and every recorded PID are gone, so recovery isolates the
    // unresolvable Run evidence instead of rereading it on each cold start.
    const isolatedPendingFile = path.join(registry, '.unresolved', pendingName);
    const pendingContents = JSON.stringify({
      version: 4, registrationId: pendingRegistration, pid: pendingPid, ownerPid,
      registeredAtMs: Date.now(), kind: 'bash', command: 'no-command-is-executed',
      runtimeRunId: 'startup-unresolved-run', runCleanupRequired: true,
      processStartIdentity: '1', processTreeIdentities: [{ pid: pendingPid, creationTime: '1' }],
      processTreeComplete: false,
    });
    await writeFile(pendingFile, pendingContents);
    const sessionId = '20261029_000001_371000000001';
    const messages = Array.from({ length: 400 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `resume fixture ${index}\n${'saved history '.repeat(80)}`,
    }));
    await new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome })
      .save(sessionId, { title: 'Cold resume history', gitRoot: homeDir, messages });

    const started = performance.now();
    const launches = await Promise.allSettled([0, 1].map(async () => {
      const client = await launch({ homeDir, daemonStartupTimeoutMs: 12_000 });
      clients.push(client);
      return client;
    }));
    for (const outcome of launches) if (outcome.status === 'rejected') throw outcome.reason;
    const readyMs = Math.round(performance.now() - started);
    t.diagnostic(`220 exited trees: ready ${readyMs} ms`);
    assert.ok(readyMs < 10_000, `Cold recovery took ${readyMs} ms for 220 exited trees`);
    assert.deepEqual((await readdir(registry)).filter(file => file.endsWith('.json')), []);
    assert.equal(await readFile(isolatedPendingFile, 'utf8'), pendingContents, 'Unresolved Run evidence must survive recovery');

    const readStarted = performance.now();
    await Promise.all(clients.map(async client => {
      assert.equal(await client.messageCount(sessionId), messages.length);
      assert.ok((await client.historyTexts(sessionId)).some(text => text.includes('resume fixture 399')));
    }));
    const readMs = Math.round(performance.now() - readStarted);
    assert.ok(readMs < 2_000, `First concurrent Session/history reads took ${readMs} ms`);
    const originalRuntimeId = await closeFixtureHost(clients, configHome);
    const restartedAt = performance.now();
    const restarted = await launch({ homeDir, daemonStartupTimeoutMs: 12_000 });
    clients.push(restarted);
    const replacement = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.lock'), 'utf8'));
    assert.notEqual(replacement.runtimeId, originalRuntimeId, 'Resume must start a new generation after verified shutdown');
    assert.equal(await restarted.messageCount(sessionId), messages.length);
    assert.ok((await restarted.historyTexts(sessionId)).some(text => text.includes('resume fixture 399')));
    assert.equal(await readFile(isolatedPendingFile, 'utf8'), pendingContents);
    const restartMs = Math.round(performance.now() - restartedAt);
    assert.ok(restartMs < 10_000, `Resume after verified shutdown took ${restartMs} ms`);
    const saved = await new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome }).load(sessionId);
    assert.equal(JSON.stringify(saved.messages), JSON.stringify(messages), 'Recovery and restart must preserve every saved message');
    t.diagnostic(`220 exited trees: ready ${readyMs} ms; first concurrent history reads ${readMs} ms; restart ${restartMs} ms`);
    passed = true;
  } finally {
    await closeFixtureHost(clients, configHome);
    // Failed fixtures remain available for diagnosis. Only remove this test's
    // freshly allocated isolated HOME after its exact Host and Job have exited.
    if (passed) {
      assert.equal(path.dirname(homeDir), path.resolve(os.tmpdir()));
      await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } else t.diagnostic(`Retained isolated fixture: ${homeDir}`);
  }
}

for (const [name, launch] of Object.entries(LAUNCHERS)) {
  const options = { skip: process.platform !== 'win32', timeout: 30_000 };
  test(`resume remains bounded with missing identities, reused PIDs and incomplete historical trees (${name} launcher)`,
    options, t => resumeWithHistoricalRecords(t, launch));
  test(`concurrent resume clients recover exited Windows trees without per-record helper startup (${name} launcher)`,
    options, t => concurrentResume(t, launch));
}
