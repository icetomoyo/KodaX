import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/kodax_cli.js', import.meta.url));

function stopHost(configHome) {
  const env = { ...process.env, KODAX_HOME: configHome };
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'host', 'stop', '--timeout-ms', '5000', '--json'],
    { env, windowsHide: true, timeout: 20_000, encoding: 'utf8' }));
  if (result.stopped || result.health === 'stopped') return;
  const status = JSON.parse(execFileSync(process.execPath, [cli, 'host', 'status', '--json'],
    { env, windowsHide: true, timeout: 10_000, encoding: 'utf8' }));
  assert.equal(status.pidAlive, false, 'Unable to clean up the isolated Host');
}

test('the launcher reports the packaged Host startup and a second launch reuses the idle Host', { timeout: 60_000 }, async (context) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-shared-host-launch-'));
  const configHome = path.join(homeDir, '.kodax');
  const { ensureKodaXHostClient } = await import('../dist/sdk-client.js');
  const trace = [];
  let attempt = 'initial';
  let startedAt = performance.now();
  const launch = options => ensureKodaXHostClient({
    client: { name: 'bundled-shared-profile-recovery', version: '1.0.0' }, homeDir, daemonStartupTimeoutMs: 15_000,
    onStartupProgress: event => { trace.push({ attempt, ms: Math.round(performance.now() - startedAt), ...event }); },
    ...options,
  });
  let client;
  try {
    client = await launch();
    context.diagnostic(`Initial launch: ${Math.round(performance.now() - startedAt)}ms`);
    assert.ok(trace.some(event => event.stage === 'initializing'), 'Packaged Host must forward its actual initialization phase');
    assert.equal(trace.at(-1).stage, 'ready');
    assert.ok(trace.findIndex(event => event.stage === 'connecting') > trace.findLastIndex(event => event.stage === 'initializing'));
    const hostId = client.handshake.host.id;
    client.close();
    client = undefined;
    attempt = 'reuse';
    startedAt = performance.now();
    client = await launch({ exitWhenIdle: true });
    context.diagnostic(`Second launch: ${Math.round(performance.now() - startedAt)}ms`);
    assert.equal(client.handshake.host.id, hostId, 'An idle Host of the same build is reused, not replaced');
    assert.equal(client.handshake.lifecycle, 'persistent', 'A running Host keeps its own idle policy');
    assert.equal((await client.call('host.get')).host.profile, 'default');
    assert.equal(trace.some(event => event.attempt === 'reuse' && event.stage === 'initializing'), false);
  } catch (error) {
    context.diagnostic(`Launcher startup stages: ${JSON.stringify(trace)}`);
    throw error;
  } finally {
    client?.close();
    stopHost(configHome);
    assert.equal(path.dirname(homeDir), path.resolve(os.tmpdir()));
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// V1_WIRE: deleted with v1 at T15 (FEATURE_314). Space starts its Host through ensureKodaXClient until then.
test('ensure recovers a shared Session directory from an idle default-profile Host', { timeout: 60_000 }, async (context) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-shared-host-recovery-'));
  const configHome = path.join(homeDir, '.kodax');
  const previousHome = process.env.KODAX_HOME;
  process.env.KODAX_HOME = configHome;
  const sdk = await import('../dist/sdk-runtime.js');
  const trace = [];
  let attempt = 'initial';
  let startedAt = performance.now();
  const onStartupProgress = event => { trace.push({ attempt, ms: Math.round(performance.now() - startedAt), ...event }); };
  let runtime;
  try {
    runtime = await sdk.ensureKodaXRuntime({ homeDir, daemonStartupTimeoutMs: 15_000, onStartupProgress });
    context.diagnostic(`Initial SDK attachment: ${Math.round(performance.now() - startedAt)}ms`);
    assert.ok(trace.some(event => event.stage === 'initializing'), 'Packaged Host must forward its actual initialization phase');
    assert.equal(trace.at(-1).stage, 'ready');
    assert.ok(trace.findIndex(event => event.stage === 'connecting') > trace.findLastIndex(event => event.stage === 'initializing'));
    await runtime.close();
    runtime = undefined;
    attempt = 'refresh';
    startedAt = performance.now();
    runtime = await sdk.ensureKodaXRuntime({
      homeDir,
      daemonOrphanExitMs: 30_000,
      daemonStartupTimeoutMs: 10_000,
      requirements: { daemonOrphanExit: 1, productClient: 1 },
      onStartupProgress,
    });
    context.diagnostic(`SDK Host refresh and attachment: ${Math.round(performance.now() - startedAt)}ms`);
    assert.equal(runtime.identity.profile, 'default');
    assert.equal(runtime.capabilities.daemonOrphanExit.version, 1);
  } catch (error) {
    context.diagnostic(`SDK startup stages: ${JSON.stringify(trace)}`);
    const evidence = fileURLToPath(new URL(`../.tmp/sdk-startup-failures/${path.basename(homeDir)}/`, import.meta.url));
    try {
      await fs.mkdir(evidence, { recursive: true });
      await fs.writeFile(path.join(evidence, 'startup.json'), JSON.stringify({ node: process.version, trace }, null, 2));
      for (const file of ['bootstrap.log', 'daemon.log']) {
        try {
          await fs.copyFile(path.join(configHome, 'runtime', 'daemon', 'default', file), path.join(evidence, file));
        } catch (captureError) {
          context.diagnostic(`Startup evidence ${file}: ${captureError.code ?? 'capture_failed'}`);
        }
      }
      context.diagnostic(`SDK startup evidence: ${evidence}`);
    } catch (captureError) {
      context.diagnostic(`Startup evidence could not be saved: ${captureError.code ?? 'capture_failed'}`);
    }
    throw error;
  } finally {
    await runtime?.close();
    stopHost(configHome);
    if (previousHome === undefined) delete process.env.KODAX_HOME;
    else process.env.KODAX_HOME = previousHome;
    assert.equal(path.dirname(homeDir), path.resolve(os.tmpdir()));
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});
