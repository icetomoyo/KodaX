import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { createProviderCredentialManager, getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const replUrl = new URL('../dist/sdk-repl.js', import.meta.url).href;
const configWorker = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const sdk = await import(${JSON.stringify(replUrl)});
const file = process.env.KODAX_HOME + '/config.json';
const mode = process.env.FIXTURE_MODE;
const provider = { name: 'new-provider', protocol: 'openai', baseUrl: 'https://fixture.local/v1', apiKeyEnv: 'FIXTURE_UNUSED_KEY', model: 'fixture' };
if (mode === 'pause') {
  const write = fs.writeFileSync;
  fs.writeFileSync = (target, data, options) => {
    if (typeof data !== 'string' || !data.includes('fixture-preserve-account')) return write(target, data, options);
    write(target, data.slice(0, 17), options);
    process.send('staged');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(process.env.FIXTURE_RELEASE)) {
      if (Date.now() > deadline) throw new Error('Fixture release was not received');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (typeof target === 'number') { fs.ftruncateSync(target, 0); fs.writeSync(target, data, 0, 'utf8'); }
    else write(target, data, options);
  };
  syncBuiltinESMExports();
  sdk.upsertCustomProvider(provider);
} else {
  for (let i = 0; i < 20; i++) {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        sdk.withCoreConfigWriteLock(file, () => {
          const config = sdk.readCoreConfig(file);
          if (mode === 'rename') config.customProviders = config.customProviders.map(p => p.name === 'old-provider' ? { ...p, name: 'renamed-provider' } : p);
          else config.fixtureCounter = i + 1;
          sdk.writeCoreConfigAtomically(file, JSON.stringify(config));
        });
        break;
      } catch (error) {
        if (!(error instanceof sdk.CoreConfigWriteConflictError) || Date.now() > deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    process.send('committed');
  }
}
process.disconnect();
`;

function startConfigWorker(home, mode, release) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', configWorker], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, KODAX_HOME: home, FIXTURE_MODE: mode, FIXTURE_RELEASE: release ?? '' },
  });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr = (stderr + String(bytes)).slice(-2000); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal, stderr })));
  return { child, exited };
}

test('core config readers see complete committed bytes during a paused write and after writer crash', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-config-publication-'));
  const file = path.join(home, 'config.json');
  const original = JSON.stringify({ apiKeys: { deepseek: 'fixture-preserve-account' }, unknown: { keep: true } });
  try {
    for (const crash of [false, true]) {
      await writeFile(file, original);
      const release = path.join(home, `release-${crash}`);
      const worker = startConfigWorker(home, 'pause', release);
      try {
        await Promise.race([
          new Promise(resolve => worker.child.once('message', resolve)),
          worker.exited.then(result => { throw new Error(`Writer exited before staging: ${JSON.stringify(result)}`); }),
        ]);
        assert.equal(await readFile(file, 'utf8'), original);
        if (crash) worker.child.kill();
        else await writeFile(release, 'release');
        const result = await worker.exited;
        if (crash) assert.equal(await readFile(file, 'utf8'), original);
        else {
          assert.equal(result.code, 0, result.stderr);
          const next = JSON.parse(await readFile(file, 'utf8'));
          assert.deepEqual(next.apiKeys, { deepseek: 'fixture-preserve-account' });
          assert.deepEqual(next.unknown, { keep: true });
          assert.equal(next.customProviders[0].name, 'new-provider');
        }
      } finally { if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill(); await worker.exited; }
    }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('independent rename and setting writers preserve credentials and unrelated fields for unlocked readers', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-config-concurrent-'));
  const file = path.join(home, 'config.json');
  const provider = { name: 'old-provider', protocol: 'openai', baseUrl: 'https://fixture.local/v1', apiKeyEnv: 'FIXTURE_UNUSED_KEY', model: 'fixture' };
  const preserved = 'fixture-preserve-account';
  await writeFile(file, JSON.stringify({ customProviders: [provider], apiKeys: { deepseek: preserved }, unknown: { keep: true }, padding: 'x'.repeat(128 * 1024) }));
  const credentials = createProviderCredentialManager({ configPath: file, environment: () => ({}) });
  const saved = await credentials.setApiKey(provider.name, preserved, await credentials.describe(provider.name));
  const authBefore = await readFile(credentials.filePath, 'utf8');
  const workers = ['rename', 'settings'].map(mode => startConfigWorker(home, mode));
  let done = false, reads = 0;
  const finished = Promise.all(workers.map(worker => worker.exited)).finally(() => { done = true; });
  try {
    do {
      const value = JSON.parse(await readFile(file, 'utf8'));
      assert.deepEqual(value.apiKeys, { deepseek: preserved });
      assert.deepEqual(value.unknown, { keep: true });
      assert.equal(value.customProviders.length, 1);
      assert.ok(['old-provider', 'renamed-provider'].includes(value.customProviders[0].name));
      reads++;
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (!done);
    for (const result of await finished) assert.equal(result.code, 0, result.stderr);
    const final = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(final.customProviders[0].name, 'renamed-provider');
    assert.equal(final.fixtureCounter, 20);
    assert.ok(reads > 1);
    await assert.rejects(credentials.setApiKey(provider.name, 'must-not-rebind', saved), /provider|configuration/i);
    assert.equal(await readFile(credentials.filePath, 'utf8'), authBefore);
    assert.equal((await credentials.describe('renamed-provider')).configured, false);
  } finally {
    for (const worker of workers) if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill();
    await finished;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function historyFacts(page) {
  return page.items.map(({ id: _id, ...item }) => item);
}

async function waitFor(condition, label) {
  const deadline = Date.now() + 15_000;
  while (!await condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('published-layout Host preserves policy controls, explicit methods and promotion after cold restart', { timeout: 60_000 }, async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-bundle-space-'));
  const configHome = path.join(homeDir, '.kodax');
  const requests = [];
  const gates = [0, 2, 3, 4].map(index => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { index, promise, release };
  });
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    requests.push(body);
    await gates.find(gate => gate.index === requests.length - 1)?.promise;
    if (response.destroyed) return;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: 'Bundled answer.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  assert.ok(address && typeof address !== 'string');
  const skillDir = path.join(configHome, 'skills', 'bundled-method');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: bundled-method\ndescription: Bundled method.\n---\nBUNDLED-EXPERT-METHOD $ARGUMENTS');
  const explicitDir = path.join(configHome, 'skills', 'explicit-method');
  await mkdir(explicitDir, { recursive: true });
  await writeFile(path.join(explicitDir, 'SKILL.md'), '---\nname: explicit-method\ndescription: Explicit fixture.\n---\nBUNDLED-EXPLICIT-METHOD $ARGUMENTS');
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{ name: 'bundle-space', protocol: 'openai',
    model: 'fixture', apiKeyEnv: 'UNUSED_BUNDLED_SPACE_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` }] }));
  const clientIdentity = {
    name: 'bundled-space-host',
    version: '1.0.0',
    instanceId: 'bundled-space-host',
    instanceSecret: randomUUID(),
  };
  const connect = async () => {
    const connected = await ensureKodaXHostClient({ homeDir, daemonStartupTimeoutMs: 30_000, client: clientIdentity });
    connected.answerLeaseRequests(async () => 'bundle-fixture-key');
    const { lease } = await connected.call('lease.register', {
      requestId: 'bundle-space-key',
      kind: 'credential',
      providers: ['bundle-space'],
    });
    return { client: connected, leaseId: lease.id };
  };
  let { client, leaseId } = await connect();
  const shutdown = async () => {
    if (!client) return;
    const owner = getKodaXRuntimeOwnerState({ homeDir }).owner;
    try {
      const preflight = await client.call('host.preflight');
      for (const runId of [...preflight.queuedRunIds, ...preflight.activeRunIds]) {
        await client.call('run.stop', { requestId: randomUUID(), runId });
      }
      await client.call('host.stop', { requestId: randomUUID() });
    } finally { client.close(); client = undefined; }
    if (owner) assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
  };
  try {
    const { session } = await client.call('session.create', {
      requestId: randomUUID(),
      projectRoot: homeDir,
      surface: 'partner',
      tag: 'quick-ask',
      policy: {
        defaultSkill: { name: 'bundled-method' },
        agentProfile: { id: 'expert', name: 'Expert', version: '1', surface: 'partner', instructions: 'BUNDLED-PERSONA' },
        leases: { credential: leaseId },
      },
    });
    await client.call('session.settings.update', {
      requestId: randomUUID(),
      sessionId: session.id,
      patch: { provider: 'bundle-space', model: 'fixture', permissionMode: 'full-access' },
    });
    const { input } = await client.call('input.submit', { requestId: 'original', sessionId: session.id, text: 'Original bundled question' });
    await waitFor(() => requests.length === 1, 'initial provider request');
    const steered = await client.call('input.submit', {
      requestId: 'steer',
      sessionId: session.id,
      text: 'BUNDLED-STEER-CONSTRAINT',
      delivery: 'steer',
      targetRunId: input.runId,
    });
    assert.equal(steered.input.runId, input.runId);
    gates[0].release();
    assert.equal((await client.call('run.wait', { runId: input.runId, timeoutMs: 30_000 })).run.outcome?.status, 'completed');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].includes('BUNDLED-STEER-CONSTRAINT'));
    assert.ok(requests[0].includes('BUNDLED-EXPERT-METHOD'));
    assert.ok(requests[0].includes('BUNDLED-PERSONA'));

    const { input: redirectSource } = await client.call('input.submit', {
      requestId: 'redirect-source',
      sessionId: session.id,
      text: 'Wait for a redirect',
    });
    await waitFor(() => requests.length === 3, 'redirect source request');
    await client.call('input.submit', {
      requestId: 'redirect',
      sessionId: session.id,
      text: '/explicit-method Preserve the selected method',
      delivery: 'redirect',
      targetRunId: redirectSource.runId,
    });
    await rm(explicitDir, { recursive: true });
    gates[1].release();
    assert.equal((await client.call('run.wait', { runId: redirectSource.runId, timeoutMs: 30_000 })).run.outcome?.status, 'interrupted');
    await waitFor(async () => (await client.call('input.get', { sessionId: session.id, inputId: 'redirect' })).input.admissionError?.code === 'default_skill_unavailable', 'missing explicit method rejection');
    assert.equal(requests.length, 3);
    assert.equal((await client.call('input.withdraw', { requestId: randomUUID(), sessionId: session.id, inputId: 'redirect' })).input.text, '/explicit-method Preserve the selected method');

    const { input: plainSource } = await client.call('input.submit', {
      requestId: 'plain-source',
      sessionId: session.id,
      text: 'Start the ordinary redirect source',
    });
    await waitFor(() => requests.length === 4, 'ordinary redirect source request');
    await client.call('input.submit', {
      requestId: 'plain-before',
      sessionId: session.id,
      text: 'Earlier ordinary input',
      delivery: 'after_turn',
    });
    await client.call('input.submit', {
      requestId: 'plain-redirect',
      sessionId: session.id,
      text: '/not-installed Preserve this raw question',
      delivery: 'redirect',
      targetRunId: plainSource.runId,
    });
    gates[2].release();
    assert.equal((await client.call('run.wait', { runId: plainSource.runId, timeoutMs: 30_000 })).run.outcome?.status, 'interrupted');
    await waitFor(() => requests.length === 5, 'earlier ordinary input request');
    gates[3].release();
    await waitFor(async () => {
      const { input: current } = await client.call('input.get', { sessionId: session.id, inputId: 'plain-redirect' });
      return current.state === 'submitted' || current.admissionError !== undefined;
    }, 'ordinary redirect consumption');
    const { input: plain } = await client.call('input.get', { sessionId: session.id, inputId: 'plain-redirect' });
    assert.equal(plain.state, 'submitted');
    assert.equal(plain.admissionError, undefined);
    assert.notEqual(plain.runId, (await client.call('input.get', { sessionId: session.id, inputId: 'plain-before' })).input.runId);
    assert.equal((await client.call('run.wait', { runId: plain.runId, timeoutMs: 30_000 })).run.outcome?.status, 'completed');
    assert.equal(requests.length, 6);
    assert.ok(requests[5].includes('BUNDLED-EXPERT-METHOD'));
    assert.ok(requests[5].includes('/not-installed Preserve this raw question'));

    const { session: before } = await client.call('session.get', { sessionId: session.id });
    const history = await client.call('history.read', { sessionId: session.id, limit: 200 });
    const promotion = { sessionId: session.id, requestId: 'bundle-promotion', ifRevision: before.revision, tag: 'partner' };
    const result = await client.call('session.promote', promotion);
    assert.equal(result.session.id, session.id);
    assert.equal(result.session.tag, 'partner');
    assert.deepEqual(historyFacts(await client.call('history.read', { sessionId: session.id, limit: 200 })), historyFacts(history));
    await shutdown();
    ({ client, leaseId } = await connect());
    assert.equal((await client.call('session.promotion.get', { sessionId: session.id, promotionId: promotion.requestId })).session.revision, result.session.revision);
    assert.deepEqual(await client.call('session.promote', promotion), result);
    assert.deepEqual(historyFacts(await client.call('history.read', { sessionId: session.id, limit: 200 })), historyFacts(history));
  } finally {
    for (const gate of gates) gate.release();
    await shutdown();
    wire.closeAllConnections();
    await new Promise((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
