import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/kodax_cli.js', import.meta.url));
const names = ['connect', 'start', 'stop', 'restart', 'logs', 'serve', 'status'];

// The shared Intel macOS runner starts the bundled CLI in 1 to 3 s and ran
// threefold slower in one Release run than in another, so each of these tests,
// which start it about twenty times, gets 120 s.
test('informational commands remain available with corrupt core config and preserve all files', { timeout: 120_000 }, async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-invalid-config-'));
  const configHome = path.join(homeDir, '.kodax');
  await mkdir(configHome);
  try {
    for (const raw of ['', '{"provider":', '{"apiKey":"NEVER_PRINT_CREDENTIAL",}']) {
      await writeFile(path.join(configHome, 'config.json'), raw);
      const before = await files(configHome);
      for (const args of [['--version'], ['--help'], ['doctor', '--help'], ['config', '--help'], ['auth', '--help'], ['auth', 'login', '--help'], ['doctor', '--json']]) {
        // doctor still reports everything, and exits 1 because the core config is broken.
        const { stdout, stderr } = await run(homeDir, args).then(
          result => { assert.ok(!args.includes('--json'), 'doctor must exit 1 for a broken core config'); return result; },
          error => { if (args.includes('--json') && error.code === 1) return error; throw error; },
        );
        assert.ok(stdout.trim(), `${args.join(' ')} must produce information`);
        assert.doesNotMatch(stdout + stderr, /NEVER_PRINT_CREDENTIAL/);
        if (args.includes('--json')) assert.equal(JSON.parse(stdout).coreConfig.state, 'invalid');
        if (args[0] === 'auth') assert.match(stdout, args.includes('login') ? /--client-id[\s\S]*--scope[\s\S]*--device[\s\S]*--redirect-uri/ : /set-key[\s\S]*remove-key[\s\S]*login[\s\S]*status[\s\S]*logout/);
        assert.deepEqual(await files(configHome), before, `${args.join(' ')} must not mutate retained files`);
      }
      await assert.rejects(run(homeDir, ['--print', 'do not execute']), /Core configuration is unreadable or invalid/);
      assert.deepEqual(await files(configHome), before);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(homeDir)), path.resolve(os.tmpdir()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function run(homeDir, args) {
  return execute(process.execPath, [cli, ...args], {
    cwd: homeDir, windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, KODAX_HOME: path.join(homeDir, '.kodax'), FORCE_COLOR: '0', KODAX_TRACING: '1' },
  });
}

async function files(directory) {
  const result = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push([`${entry.name}/`, null]);
      for (const [child, hash] of await files(file)) result.push([`${entry.name}/${child}`, hash]);
    }
    else result.push([entry.name, createHash('sha256').update(await readFile(file)).digest('hex')]);
  }
  return result;
}

async function cleanup(homeDir) {
  const configHome = path.join(homeDir, '.kodax');
  let owner;
  try { owner = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.lock'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { stdout } = await run(homeDir, ['host', 'stop', '--home', homeDir, '--json']);
  const result = JSON.parse(stdout);
  assert.ok(result.stopped || result.reason === 'stopped', 'The isolated fixture must stop safely');
  if (owner) assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
}

test('daemon group and every leaf help leave an absent Host and its files untouched', { timeout: 120_000 }, async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-help-absent-'));
  const configHome = path.join(homeDir, '.kodax');
  let passed = false;
  try {
    await mkdir(configHome);
    await writeFile(path.join(configHome, 'config.json'), '{"provider":"help-fixture-not-configured"}\n');
    const before = await files(configHome);
    for (const args of [[], ['--stdio', '--timeout-ms', '-1'], ['--stdio', '--user-input-timeout-ms', 'bad']]) {
      await assert.rejects(run(homeDir, ['host', 'connect', ...args]), { code: 2, stdout: '' });
      assert.deepEqual(await files(configHome), before);
    }
    for (const name of names) for (const flag of ['--help', '-h']) {
      const { stdout } = await run(homeDir, ['host', name, '--home', homeDir, flag]);
      assert.match(stdout, new RegExp(`Usage: kodax host ${name}`));
      assert.deepEqual(await files(configHome), before, `${name} ${flag} must not create a Host or modify configuration`);
    }
    for (const flag of ['--help', '-h']) {
      const { stdout } = await run(homeDir, ['host', flag]);
      assert.match(stdout, /Usage: kodax host \[options\] \[command\]/);
      assert.deepEqual(await files(configHome), before);
    }
    passed = true;
  } finally {
    await cleanup(homeDir);
    if (passed) {
      assert.equal(path.dirname(path.resolve(homeDir)), path.resolve(os.tmpdir()));
      await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } else t.diagnostic(`Retained isolated fixture: ${homeDir}`);
  }
});

test('daemon help leaves an existing independent Host and its ownership intact', { timeout: 120_000 }, async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundle-help-live-'));
  const configHome = path.join(homeDir, '.kodax');
  let client;
  let owner;
  let passed = false;
  const started = performance.now();
  const stages = [];
  try {
    // Host creation is fixture setup here. Startup performance retains its
    // separate 10-second gate; this test's 120-second and CLI budgets stay fixed.
    client = await ensureKodaXHostClient({ client: { name: 'bundle-help-fixture', version: '1.0.0' },
      homeDir, daemonStartupTimeoutMs: 30_000,
      onStartupProgress: progress => {
        if (stages.length < 24) stages.push({ ms: Math.round(performance.now() - started), stage: progress.stage,
          phase: progress.stage === 'initializing' ? progress.phase : undefined,
          reason: progress.stage === 'waiting' ? progress.reason : undefined });
      },
    });
    const directory = path.join(configHome, 'runtime/daemon/default');
    owner = JSON.parse(await readFile(path.join(directory, 'daemon.lock'), 'utf8'));
    assert.equal(owner.runtimeId, client.handshake.host.id);
    assert.equal((await client.call('host.preflight')).owner.pid, owner.pid);
    assert.notEqual(owner.pid, process.pid);
    const critical = ['daemon.lock', 'daemon.json', 'daemon.token'];
    const hashes = await Promise.all(critical.map(async file => createHash('sha256').update(await readFile(path.join(directory, file))).digest('hex')));
    for (const name of names) for (const flag of ['--help', '-h']) {
      const { stdout } = await run(homeDir, ['host', name, '--home', homeDir, flag]);
      assert.match(stdout, new RegExp(`Usage: kodax host ${name}`));
      assert.equal((await client.call('host.get')).host.id, owner.runtimeId);
      const after = await Promise.all(critical.map(async file => createHash('sha256').update(await readFile(path.join(directory, file))).digest('hex')));
      assert.deepEqual(after, hashes, `${name} ${flag} must not stop, restart or replace the fixture Host`);
    }
    passed = true;
  } finally {
    if (!passed) t.diagnostic(`Help fixture Host startup stages: ${JSON.stringify(stages)}`);
    const failures = [];
    if (client) {
      try { await client.call('host.stop', { requestId: randomUUID() }); } catch (error) { failures.push(error); }
      client.close();
      if (owner) {
        try { assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded'); }
        catch (error) { failures.push(error); }
      }
    }
    try { await cleanup(homeDir); } catch (error) { failures.push(error); }
    if (failures.length) {
      t.diagnostic(`Retained isolated fixture after cleanup failure: ${homeDir}`);
      throw new AggregateError(failures, 'Help fixture cleanup failed');
    }
    if (passed) {
      assert.equal(path.dirname(path.resolve(homeDir)), path.resolve(os.tmpdir()));
      await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } else t.diagnostic(`Retained isolated fixture: ${homeDir}`);
  }
});
