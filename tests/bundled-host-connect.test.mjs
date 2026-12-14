import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    // A pending run.wait must leave the same stream available to answer lease requests.
    const notifications = new EventEmitter();
    const disconnected = new AbortController();
    lines.on('close', () => disconnected.abort());
    lines.on('line', line => {
      const frame = JSON.parse(line);
      assert.equal(frame.jsonrpc, '2.0');
      if (frame.method) notifications.emit(frame.method, frame.params);
      else notifications.emit(frame.id, frame);
    });
    async function call(method, params = {}) {
      const id = randomUUID();
      const reply = once(notifications, id, { signal: disconnected.signal });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const [frame] = await reply.catch(error => {
        throw new Error(`Bridge closed during ${method}: ${stderr}`, { cause: error });
      });
      assert.equal(frame.error, undefined);
      return frame.result;
    }
    const bridge = {
      call, notifications, closed, kill: signal => child.kill(signal),
      get stderr() { return stderr; },
      initialize: (revision = 7) => call('initialize', {
        protocol: 'kodax/2', revision,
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

async function lendRenderer(bridge, projectRoot) {
  const hello = await bridge.initialize(8);
  assert.equal(hello.revision, 8);
  const { lease } = await bridge.call('lease.register', {
    requestId: randomUUID(), kind: 'host_tool',
    tools: [{ name: 'render_frame', description: 'Render a preview', inputSchema: { type: 'object' }, sideEffect: 'none' }],
  });
  const { session } = await bridge.call('session.create', { requestId: randomUUID(), projectRoot });
  const sessionId = session.id;
  await bridge.call('session.settings.update', {
    requestId: randomUUID(), sessionId, patch: { workMode: 'coding', permissionMode: 'full-access', toolMode: 'direct' },
  });
  return { sessionId, hostTools: lease.id };
}

async function beginImage(bridge, sessionId, name) {
  const bytes = await readFile(new URL(`./fixtures/images/${name}`, import.meta.url));
  const params = { sessionId, mediaType: 'image/png', byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const { blobId, received } = await bridge.call('blob.begin', { requestId: randomUUID(), ...params });
  assert.equal(received, 0);
  return { bytes, params, blobId };
}

async function uploadImage(bridge, { bytes, blobId, params: { sessionId } },
  { signal, chunkSize = 512 * 1024, afterWrite } = {}) {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    signal?.throwIfAborted();
    const chunk = bytes.subarray(offset, offset + chunkSize);
    const { received } = await bridge.call('blob.write', {
      requestId: randomUUID(), sessionId, blobId, offset, data: chunk.toString('base64'),
    });
    assert.equal(received, offset + chunk.length);
    await afterWrite?.(received);
  }
  signal?.throwIfAborted();
  await bridge.call('blob.commit', { requestId: randomUUID(), sessionId, blobId });
  return blobId;
}

test('lease.cancel interrupts an upload after the first chunk over shared stdio', { timeout: 90_000 }, async t => {
  const { home, connect } = await fixture(t);
  const bridge = connect('-m', 'openai', '--model', 'gpt-4o');
  const { sessionId, hostTools } = await lendRenderer(bridge, home);
  const [[call], { run }] = await Promise.all([
    once(bridge.notifications, 'lease.request', { signal: AbortSignal.timeout(15_000) }),
    bridge.call('run.startTool', {
      requestId: randomUUID(), sessionId, tool: 'render_frame', input: {}, text: 'Render', leases: { hostTools },
    }),
  ]);
  assert.equal(call.kind, 'host_tool');
  assert.equal(call.runId, run.id);
  const image = await beginImage(bridge, sessionId, 'valid-png.png');
  const { blobId, params } = image;
  const upload = new AbortController();
  const firstChunk = Promise.withResolvers();
  const cancelled = once(bridge.notifications, 'lease.cancel', { signal: AbortSignal.timeout(5000) })
    .then(([notice]) => {
      assert.equal(notice.callId, call.callId);
      assert.equal(notice.leaseId, hostTools);
      assert.equal(notice.reason, 'run_stopped');
      upload.abort(notice);
    });
  const uploading = uploadImage(bridge, image, {
    signal: upload.signal, chunkSize: 32,
    afterWrite(received) {
      firstChunk.resolve(received);
      return cancelled;
    },
  });
  assert.equal(await Promise.race([firstChunk.promise, uploading]), 32);
  await Promise.all([
    assert.rejects(uploading, error => error === upload.signal.reason),
    bridge.call('run.stop', { requestId: randomUUID(), runId: run.id }),
  ]);
  assert.equal((await bridge.call('run.wait', { runId: run.id, timeoutMs: 10_000 })).run.stop.confirmed, true);
  assert.deepEqual(await bridge.call('blob.begin', { requestId: randomUUID(), ...params }), { blobId, received: 32 });
});

test('concurrent preview uploads fold and reopen over one shared stdio connection', { timeout: 90_000 }, async t => {
  const turns = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { tools, messages } = JSON.parse(body);
    let tool;
    if (tools?.some(entry => entry.function.name === 'render_frame')) {
      const turn = turns.push(messages);
      if (turn <= 3) tool = { name: 'render_frame', arguments: '{}' };
      if (turn === 4) {
        const folded = messages.find(m => m.role === 'tool' && m.content.includes('[Visual frame folded:'));
        const observationId = folded?.content.match(/\[Visual frame folded:[^\]]*?(obs_[a-f0-9-]{36})/)?.[1];
        if (observationId) tool = { name: 'visual_inspect', arguments: JSON.stringify({
          question: 'Inspect first preview', views: [{ label: 'first', observationId }],
        }) };
      }
    }
    const delta = tool
      ? { tool_calls: [{ index: 0, id: `step-${turns.length}`, type: 'function', function: tool }] }
      : { content: '{"isStuck":false}' };
    const choices = [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'preview', choices })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await promisify(server.close.bind(server))();
  });
  const { home, dataHome, connect } = await fixture(t);
  const config = path.join(dataHome, '.kodax');
  await mkdir(config, { recursive: true });
  const provider = 'preview-fixture';
  await writeFile(path.join(config, 'config.json'), JSON.stringify({
    provider, learning: { enabled: false },
    customProviders: [{ name: provider, protocol: 'openai', model: 'fixture', imageInput: true,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'KODAX_UNUSED_PREVIEW_FIXTURE_KEY' }],
  }));
  const bridge = connect('-m', provider, '--model', 'fixture');
  const { sessionId, hostTools } = await lendRenderer(bridge, home);
  const { lease } = await bridge.call('lease.register', { requestId: randomUUID(), kind: 'credential', providers: [provider] });
  const requests = on(bridge.notifications, 'lease.request');
  const { input } = await bridge.call('input.submit', {
    requestId: randomUUID(), sessionId, text: 'Render three previews and inspect the first.',
    leases: { hostTools, credential: lease.id },
  });

  async function upload(name) {
    return uploadImage(bridge, await beginImage(bridge, sessionId, name));
  }
  async function answerRequests() {
    let frames;
    let step = 0;
    for await (const [{ callId, kind, tool }] of requests) {
      const params = { requestId: randomUUID(), kind, callId };
      if (kind === 'credential') {
        await bridge.call('lease.complete', { ...params, credential: 'fixture-only' });
        continue;
      }
      assert.equal(tool, 'render_frame');
      frames ??= await Promise.all(['valid-png.png', 'alpha.png', 'wide.png'].map(upload));
      const blobId = frames[step++];
      const result = { content: [
        { type: 'text', text: `Preview ${step}` },
        { type: 'image', blobId, retention: { slot: 'preview', keepLatest: 2, evictAt: 2 } },
      ] };
      assert.deepEqual(await bridge.call('lease.complete', { ...params, result }), { status: 'accepted' });
    }
  }
  try {
    const { run } = await Promise.race([
      bridge.call('run.wait', { runId: input.runId, timeoutMs: 30_000 }), answerRequests(),
    ]);
    assert.equal(run.outcome?.status, 'completed', JSON.stringify(run.outcome));
  } catch (error) {
    await bridge.call('run.stop', { requestId: randomUUID(), runId: input.runId });
    throw error;
  } finally {
    await requests.return();
  }
  const images = turns.map(messages => messages.flatMap(message =>
    message.role === 'user' && Array.isArray(message.content)
      ? message.content.filter(item => item.type === 'image_url').map(item => item.image_url.url) : []));
  assert.deepEqual(images.map(items => items.length), [0, 1, 2, 2, 3]);
  const [[first, second], [kept, third]] = images.slice(2);
  assert.equal(first, images[1][0]);
  assert.equal(kept, second);
  assert.equal(new Set([first, second, third]).size, 3);
  assert.deepEqual(images[4], [second, third, first]);
  assert.match(turns[3].find(m => m.tool_call_id === 'step-1').content, /Preview 1/);
});
