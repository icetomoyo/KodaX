import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../scripts/kodax-bin.cjs', import.meta.url));

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'kodax-connect-'));
  const dataHome = path.join(home, 'shared');
  const env = { ...process.env, HOME: home, USERPROFILE: home, KODAX_HOME: path.join(dataHome, '.kodax') };
  const options = { cwd: home, windowsHide: true, env, timeout: 45_000 };
  const children = [];
  async function host(command) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'host', command, '--json'], options);
    return JSON.parse(stdout);
  }
  t.after(async () => {
    await Promise.all(children.map(child => child.end()));
    const result = await host('stop');
    assert.ok(result.stopped || result.reason === 'stopped', `Unverified Host exit, retaining ${home}`);
    await rm(home, { recursive: true, force: true, maxRetries: 10 });
  });

  function connect(...args) {
    const child = spawn(process.execPath, [cli, 'host', 'connect', '--stdio', ...args], {
      ...options,
      env: args.includes('--home') ? { ...env, KODAX_HOME: undefined } : env,
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    // One outstanding request per window. Notifications can arrive between replies.
    async function call(method, params = {}) {
      const id = randomUUID();
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, `Bridge closed during ${method}: ${stderr}`);
        const frame = JSON.parse(line.value);
        assert.equal(frame.jsonrpc, '2.0');
        if (frame.method) continue;
        assert.equal(frame.id, id);
        assert.equal(frame.error, undefined);
        return frame.result;
      }
    }
    const bridge = {
      call, closed, kill: signal => child.kill(signal),
      get stderr() { return stderr; },
      initialize: () => call('initialize', {
        protocol: 'kodax/2', revision: 7,
        client: { name: 'window', version: '1', instanceId: randomUUID(), instanceSecret: randomUUID() },
      }),
      end() { child.stdin.end(); return closed; },
    };
    children.push(bridge);
    return bridge;
  }
  return { home, dataHome, host, connect };
}

test('shared stdio serves a session view and leaves the same Host ready after EOF', { timeout: 90_000 }, async t => {
  const { home, host, connect } = await fixture(t);
  const bridge = connect('--exit-when-idle', '-m', 'openai', '--model', 'gpt-4o', '--user-input-timeout-ms', '0');
  const hello = await bridge.initialize();
  assert.equal(hello.role, 'owner');
  assert.equal(hello.lifecycle, 'interactive');
  assert.deepEqual(await bridge.call('ping'), {});
  const { session } = await bridge.call('session.create', { requestId: randomUUID(), projectRoot: home });
  const subscriptionId = randomUUID();
  const view = await bridge.call('view.subscribe', { subscriptionId, target: { kind: 'session', sessionId: session.id } });
  assert.equal(view.subscriptionId, subscriptionId);
  assert.ok(view.snapshot);
  assert.deepEqual(await bridge.end(), [0, null]);
  const status = await host('status');
  assert.equal(status.state.runtimeId, hello.host.id);
  assert.equal(status.runtime.ok, true);
});

test('independent windows using --home and KODAX_HOME stay connected to one Host', { timeout: 90_000 }, async t => {
  const { dataHome, connect } = await fixture(t);
  const first = connect('--home', dataHome, '--timeout-ms', '30000');
  const second = connect();
  const [a, b] = await Promise.all([first.initialize(), second.initialize()]);
  assert.equal(a.host.id, b.host.id);
  assert.deepEqual(await Promise.all([first.call('ping'), second.call('ping')]), [{}, {}]);
  assert.deepEqual(await first.end(), [0, null]);
  assert.deepEqual(await second.call('ping'), {});
  assert.deepEqual(await second.end(), [0, null]);
});

test('an exhausted startup budget exits 1 with a diagnostic', { timeout: 60_000 }, async t => {
  const { connect } = await fixture(t);
  const bridge = connect('--timeout-ms', '0');
  assert.deepEqual(await bridge.closed, [1, null]);
  assert.match(bridge.stderr, /\[Error\].*startup_timeout/);
});

// On Windows child.kill force-terminates the process without delivering a signal.
test('signals close only the bridge', { skip: process.platform === 'win32', timeout: 90_000 }, async t => {
  const { host, connect } = await fixture(t);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const bridge = connect();
    const hello = await bridge.initialize();
    bridge.kill(signal);
    assert.deepEqual(await bridge.closed, [0, null]);
    assert.equal((await host('status')).state.runtimeId, hello.host.id);
  }
});
