import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection, createServer as createSocketServer, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { PASTE_TMP_TTL_MS, persistImageAsBlock } from '@kodax-ai/agent';
import { registerCustomProviders } from '@kodax-ai/llm';
import { connectHostRpc, type HostRpcClient } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type HostCallParams, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { runtimeDaemonEndpointFromState } from '@kodax-ai/host/internal/runtime-daemon/lifecycle';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { createKodaXRuntime } from './runtime-fixture.js';

// Visual inputs are pinned when queued, so queued image paths must exist on disk.
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const FIXTURE_KEY_ENV = 'KODAX_UNUSED_INPUT_FIXTURE_KEY';

interface Identity { readonly name: string; readonly instanceId: string; readonly instanceSecret: string }
const ownerIdentity: Identity = { name: 'Input owner', instanceId: 'input-owner', instanceSecret: 'owner'.repeat(16) };
const peerIdentity: Identity = { name: 'Other input owner', instanceId: 'input-peer', instanceSecret: 'peer'.repeat(16) };

/** An input as a client sends it; its id is the requestId. Leases are added per client. */
type TestInput = Omit<HostCallParams<'input.submit'>, 'leases'> & { readonly requestId: string };

/** What a local client gets back when it withdraws the input. */
function withdrawn(input: TestInput) {
  return { id: input.requestId, text: input.text, delivery: input.delivery, localAttachments: input.localAttachments };
}

async function bounded<T>(promise: Promise<T>, message: string, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  })]); } finally { clearTimeout(timer); }
}

function openLink(homeDir: string, endpoint: string, identity: Identity): Promise<HostRpcClient> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The fixture Host published no token.');
  return connectHostRpc(dialRuntimeDaemonHostRpc(runtimeDaemonEndpointFromState({ endpoint })), {
    client: { ...identity, version: '1.0.0' }, auth: { scheme: 'ipc', token },
  });
}

async function connectClient(homeDir: string, endpoint: string, identity: Identity): Promise<KodaXHostClient<'local'>> {
  const client = await createKodaXHostClient<'local'>({ open: () => openLink(homeDir, endpoint, identity) });
  client.answerLeaseRequests(async () => 'fixture-only');
  return client;
}

/** A lease of the fixture provider's key held by this client's instance; a fresh one is fresh authority. */
async function credentialLease(client: KodaXHostClient<'local'>): Promise<string> {
  const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['input-fixture'] });
  return lease.id;
}

async function disconnect(client: KodaXHostClient<'local'>): Promise<void> {
  client.close();
  await bounded(client.closed, 'Client close timed out', 10_000);
}

async function startHost(homeDir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)));
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-contract-host.fixture.ts'), homeDir], {
    cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  let errors = '';
  child.stdout!.resume();
  child.stderr!.on('data', chunk => { errors = (errors + String(chunk)).slice(-16_000); });
  const ready = await bounded(Promise.race([
    once(child, 'message').then(([value]) => value as { endpoint: string; pid: number }),
    once(child, 'exit').then(([code]) => { throw new Error(`Fixture Host exited ${String(code)}: ${errors}`); }),
  ]), 'Input fixture Host readiness timed out');
  expect(ready.pid).not.toBe(process.pid);
  return { child, endpoint: ready.endpoint, async close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.send('close');
    try { await bounded(exited, 'Input fixture Host close timed out', 15_000); }
    catch { child.kill('SIGKILL'); await bounded(exited, 'Input fixture Host cleanup failed', 5_000); }
  } };
}

async function startMain(homeDir: string, endpoint: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-input-main.fixture.ts'), homeDir, endpoint], {
    cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  child.stdout!.resume();
  let errors = '';
  child.stderr!.on('data', chunk => { errors = (errors + String(chunk)).slice(-16_000); });
  const [ready] = await bounded(Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error(errors); })]), 'Main readiness timed out') as [{ lease?: unknown }];
  if (typeof ready?.lease !== 'string') throw new Error('Main readiness named no lease.');
  return { child,
    /** The lease this Main registered; the Host keeps it for the instance across its connections. */
    leaseId: ready.lease,
    async submit(input: TestInput) {
      const response = once(child, 'message');
      child.send({ input });
      const [value] = await bounded(response, 'Main submit timed out');
      const result = value as { result?: { state: string }; error?: string };
      if (result.error) throw new Error(result.error);
      return result.result;
    },
    async crash() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await bounded(exited, 'Main crash timed out');
    },
  };
}

/** Forwards JSON-RPC lines to the Host and loses the answer to the first `input.withdraw`, closing the link. */
async function dropWithdrawalResponse(target: string, homeDir: string) {
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\kodax-input-drop-${randomUUID()}` : join(homeDir, 'drop.sock');
  const sockets = new Set<Socket>();
  let dropped = false;
  const server = createSocketServer(downstream => {
    const upstream = createConnection(target);
    sockets.add(downstream); sockets.add(upstream);
    const inputDecoder = new StringDecoder('utf8'), outputDecoder = new StringDecoder('utf8');
    let input = '', output = '', withdrawalId: string | number | undefined;
    downstream.on('data', chunk => {
      input += inputDecoder.write(chunk);
      let newline: number;
      while ((newline = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, newline); input = input.slice(newline + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as { id?: string | number; method?: string };
        if (frame.method === 'input.withdraw') withdrawalId = frame.id;
      }
      upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      output += outputDecoder.write(chunk);
      let newline: number;
      while ((newline = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, newline); output = output.slice(newline + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as { id?: string | number; result?: unknown };
        if (withdrawalId !== undefined && frame.id === withdrawalId && frame.result !== undefined) {
          dropped = true; downstream.destroy(); upstream.destroy(); return;
        }
        downstream.write(line + '\n');
      }
    });
    downstream.on('error', () => upstream.destroy()); upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => { sockets.delete(downstream); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); downstream.destroy(); });
  });
  await new Promise<void>(done => server.listen(endpoint, done));
  return { endpoint, dropped: () => dropped, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  } };
}

/** A home whose provider answers only after `release`, recording each request body. */
async function providerHome(prefix: string) {
  const homeDir = await mkdtemp(join(tmpdir(), prefix));
  let release = () => {};
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const requests: string[] = [];
  const wire = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    requests.push(body);
    await gate;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'input-fixture', choices: [{ index: 0,
      delta: { content: 'Input fixture completed.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(done => wire.listen(0, '127.0.0.1', done));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
  await mkdir(join(homeDir, '.kodax'), { recursive: true });
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'input-fixture', model: 'fixture',
    customProviders: [{ name: 'input-fixture', protocol: 'openai', model: 'fixture',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: FIXTURE_KEY_ENV, imageInput: true }] }));
  return { homeDir, requests, release: () => release(), async close() {
    release();
    wire.closeAllConnections();
    await new Promise<void>((resolveClose, reject) => wire.close(error => error ? reject(error) : resolveClose()));
    const target = resolve(homeDir);
    if (!target.startsWith(resolve(tmpdir()) + '\\') && !target.startsWith(resolve(tmpdir()) + '/')) throw new Error('Unsafe fixture cleanup path.');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } };
}

/** An independent Host, its owner client with a key lease, and a peer, with a first input held by the provider. */
async function fixture() {
  const home = await providerHome('kodax-input-recovery-');
  const { homeDir, requests } = home;
  let host = await startHost(homeDir);
  let client = await connectClient(homeDir, host.endpoint, ownerIdentity);
  let peer = await connectClient(homeDir, host.endpoint, peerIdentity);
  let lease = await credentialLease(client);
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
    patch: { workMode: 'agent', permissionMode: 'full-access' } });
  const { input: active } = await client.call('input.submit', { requestId: 'initial', sessionId: session.id,
    text: 'Hold the first request.', leases: { credential: lease } });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  const reconnect = async () => {
    client = await connectClient(homeDir, host.endpoint, ownerIdentity);
    lease = await credentialLease(client);
  };
  return { homeDir, requests, session, active, release: home.release,
    get client() { return client; }, get peer() { return peer; }, get host() { return host; },
    /** The owner's current lease: a fresh one after a rotation or a reconnect. */
    get lease() { return lease; },
    /** Submits as the owner under its current lease, or as another client under that client's lease. */
    async submit(input: TestInput, from = client, credential = lease) {
      return (await from.call('input.submit', { ...input, leases: { credential } })).input;
    },
    async withdraw(input: TestInput, from = client) {
      return (await from.call('input.withdraw', { requestId: createRequestId(), sessionId: input.sessionId, inputId: input.requestId })).input;
    },
    /** `lease.resume`: the Host answers with the lease it still holds for this instance. */
    async resume(leaseId: string) {
      return (await client.call('lease.resume', { kind: 'credential', leaseId })).lease.id;
    },
    async revoke(leaseId: string) {
      await client.call('lease.revoke', { requestId: createRequestId(), kind: 'credential', leaseId });
    },
    async read(input: TestInput) {
      return (await client.call('input.get', { sessionId: input.sessionId, inputId: input.requestId })).input;
    },
    async awaitRun(runId: string) {
      return (await client.call('run.wait', { runId, timeoutMs: 60_000 })).run.outcome?.status;
    },
    async rotateLease() { lease = await credentialLease(client); },
    async restartMain() { await disconnect(client); await reconnect(); },
    async restartHost(crash = false) {
      if (crash) { const exited = once(host.child, 'exit'); host.child.kill('SIGKILL'); await bounded(exited, 'Host crash timed out'); }
      await disconnect(client); await disconnect(peer); await host.close();
      host = await startHost(homeDir);
      await reconnect();
      peer = await connectClient(homeDir, host.endpoint, peerIdentity);
    },
    async close() {
      home.release();
      client.close(); peer.close(); await host.close();
      await home.close();
    },
  };
}

/** The engine alone, for what the Host keeps on disk; the provider holds the first input. */
async function engineFixture() {
  const home = await providerHome('kodax-input-engine-');
  const { homeDir, requests } = home;
  vi.stubEnv(FIXTURE_KEY_ENV, 'fixture-only');
  let runtime = await createKodaXRuntime({ homeDir });
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { workMode: 'agent', permissionMode: 'full-access' });
  const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'Hold the first request.' });
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  return { homeDir, requests, session, active, release: home.release, get runtime() { return runtime; },
    // An engine of its own keeps its state outside the shared Host's profile directory.
    pendingFile: join(homeDir, '.kodax', 'runtime', 'pending-inputs', `${encodeURIComponent(session.id)}.json`),
    async stop() { await runtime.close(); },
    async start() { runtime = await createKodaXRuntime({ homeDir }); },
    async close() {
      home.release();
      try { await runtime.close(); } finally {
        registerCustomProviders([]);
        vi.unstubAllEnvs();
        await home.close();
      }
    },
  };
}

it('returns the original owner a durable idempotent withdrawal with full text, attachments and delivery', async () => {
  const state = await fixture();
  try {
    const original: TestInput = { sessionId: state.session.id, requestId: 'withdraw-original', delivery: 'after_turn',
      text: 'Preserve this exact input.\n'.repeat(100), localAttachments: [{ kind: 'image',
        path: join(state.homeDir, 'original.png'), mediaType: 'image/png' }] };
    await writeFile(original.localAttachments![0]!.path, ONE_PIXEL_PNG);
    expect(await state.submit(original)).toMatchObject({ state: 'queued' });
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    // Another client of the same person acts for the same subject, so it gets the same withdrawal (ADR-079 D4).
    expect(await state.withdraw(original, state.peer)).toEqual(withdrawn(original));
    state.release();
    expect(await state.awaitRun(state.active.runId!)).toBe('completed');
    await state.restartHost();
    expect((await state.client.call('input.get', { sessionId: original.sessionId, inputId: original.requestId })).input)
      .toMatchObject({ state: 'withdrawn' });
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    expect(await state.submit(original)).toMatchObject({ state: 'withdrawn' });
    expect(state.requests).toHaveLength(1);
  } finally { await state.close(); }
}, 120_000);

it('recovers an unconsumed original input after the actual Main process crashes without replacing its Host', async () => {
  const state = await fixture();
  let main: Awaited<ReturnType<typeof startMain>> | undefined;
  try {
    await disconnect(state.client);
    main = await startMain(state.homeDir, state.host.endpoint);
    const original: TestInput = { sessionId: state.session.id, requestId: 'main-crash', text: 'Original body\n'.repeat(100), delivery: 'after_turn' };
    expect(await main.submit(original)).toMatchObject({ state: 'queued' });
    const hostPid = state.host.child.pid;
    await main.crash();
    // The same Main instance comes back. The Host still holds the lease its input waits under.
    await state.restartMain();
    expect(state.host.child.pid).toBe(hostPid);
    expect(state.host.child.exitCode).toBeNull();
    expect(await state.resume(main.leaseId)).toBe(main.leaseId);
    expect((await state.read(original)).state).toBe('queued');
    // While that registration is held, a fresh lease is another intent.
    await expect(state.submit(original)).rejects.toMatchObject({ kodaxCode: 'conflict' });
    expect(await state.submit(original, state.client, main.leaseId)).toMatchObject({ state: 'queued' });
    // Once the original lease is gone, the fresh lease rebinds the input.
    await state.revoke(main.leaseId);
    expect(await state.submit(original)).toMatchObject({ state: 'queued' });
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    state.release();
    expect(await state.awaitRun(state.active.runId!)).toBe('completed');
    expect(state.requests).toHaveLength(1);
  } finally { await main?.crash(); await state.close(); }
}, 120_000);

it('retains a corrupt withdrawal record and blocks only its Session instead of returning malformed original input', async () => {
  const state = await engineFixture();
  try {
    const original = { sessionId: state.session.id, inputId: 'corrupt-receipt', text: 'Original retained input.', delivery: 'after_turn' as const };
    await state.runtime.runs.acceptInput(original);
    await state.runtime.runs.withdrawInput(original.sessionId, original.inputId);
    state.release(); await state.runtime.runs.await(state.active.runId!);
    await state.stop();
    const stored = JSON.parse(await readFile(state.pendingFile, 'utf8')) as { withdrawn: { input: { inputArtifacts?: unknown } }[] };
    stored.withdrawn[0]!.input.inputArtifacts = [{ kind: 'image', path: 123 }];
    const corrupt = JSON.stringify(stored);
    await writeFile(state.pendingFile, corrupt);
    await state.start();
    await expect(state.runtime.runs.withdrawInput(original.sessionId, original.inputId)).rejects.toBeDefined();
    expect(await readFile(state.pendingFile, 'utf8')).toBe(corrupt);
    expect(await state.runtime.sessions.create({ projectPath: state.homeDir })).toHaveProperty('id');
  } finally { await state.close(); }
}, 120_000);

it('recovers the committed withdrawal after its success frame is lost and the Host crashes', async () => {
  const state = await fixture();
  const proxy = await dropWithdrawalResponse(state.host.endpoint, state.homeDir);
  let lossy: HostRpcClient | undefined;
  try {
    const bytes = await readFile(resolve('tests/fixtures/images/valid-png.png'));
    const image = await persistImageAsBlock({ buffer: bytes, mediaType: 'image/png' },
      { directory: join(state.homeDir, 'paste'), fileNamePrefix: 'partner-clip' });
    if (!image.path) throw new Error('Missing persisted fixture image.');
    const olderThanPasteTtl = new Date(Date.now() - PASTE_TMP_TTL_MS * 2);
    await utimes(image.path, olderThanPasteTtl, olderThanPasteTtl);
    const original: TestInput = { sessionId: state.session.id, requestId: 'lost-withdrawal', text: 'Never lose this body\n'.repeat(100),
      delivery: 'after_turn', localAttachments: [{ kind: 'image', path: image.path, mediaType: 'image/png', source: 'clipboard' }] };
    await state.submit(original);
    const retained: TestInput = { ...original, requestId: 'retained-legacy', text: 'This later input stays pending.' };
    await state.submit(retained);
    await disconnect(state.client);
    // A bare link: the SDK client would send the withdrawal again on its next connection.
    lossy = await openLink(state.homeDir, proxy.endpoint, ownerIdentity);
    await expect(lossy.request('input.withdraw', { requestId: createRequestId(), sessionId: original.sessionId,
      inputId: original.requestId })).rejects.toThrow();
    expect(proxy.dropped()).toBe(true);
    await state.restartHost(true);
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    expect((await state.client.call('input.get', { sessionId: retained.sessionId, inputId: retained.requestId })).input)
      .toMatchObject({ state: 'queued' });
    expect(await state.withdraw(retained)).toEqual(withdrawn(retained));
    await state.restartHost();
    expect(await state.withdraw(original)).toEqual(withdrawn(original));
    expect(await state.withdraw(retained)).toEqual(withdrawn(retained));
    expect(state.requests).toHaveLength(1);
    const recalled = await state.withdraw(original);
    expect(await readFile(recalled.localAttachments![0]!.path)).toEqual(bytes);
    // The existing attachment contract is a retained local file reference. Exercise
    // the recalled bytes on the actual provider wire, without inventing an archive.
    state.release();
    const { session: recalledSession } = await state.client.call('session.create', { requestId: createRequestId(), projectRoot: state.homeDir });
    await state.client.call('session.settings.update', { requestId: createRequestId(), sessionId: recalledSession.id,
      patch: { workMode: 'agent', permissionMode: 'full-access' } });
    const submitted = await state.submit({ sessionId: recalledSession.id, requestId: 'recalled-image', text: recalled.text,
      delivery: 'immediate', localAttachments: recalled.localAttachments });
    expect(await state.awaitRun(submitted.runId!)).toBe('completed');
    expect(state.requests).toHaveLength(2);
    expect(state.requests[1]).toContain(bytes.toString('base64'));
  } finally { lossy?.close(); await proxy.close(); await state.close(); }
}, 120_000);

it('keeps only the original pending intent for the reconnecting Main while the Host remains live', async () => {
  const state = await fixture();
  try {
    const original: TestInput = { sessionId: state.session.id, requestId: 'rebind-original', delivery: 'after_turn',
      text: 'Keep every original requirement.\n'.repeat(80) };
    const later: TestInput = { ...original, requestId: 'rebind-later', text: 'This must remain the later input.' };
    const originalLease = state.lease;
    await state.submit(original);
    await state.submit(later);
    // While the lease it was queued under is still answered, another lease is another intent.
    await state.rotateLease();
    await expect(state.submit(original)).rejects.toMatchObject({ kodaxCode: 'conflict' });
    const hostPid = state.host.child.pid;
    await state.restartMain();
    expect(state.host.child.pid).toBe(hostPid);
    expect(state.host.child.exitCode).toBeNull();
    const peerLease = await credentialLease(state.peer);
    await expect(state.submit(original, state.peer, peerLease)).rejects.toMatchObject({ kodaxCode: 'conflict' });
    await expect(state.submit({ ...original, text: 'Changed intent' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    // The Host keeps the original registration for the instance, so a fresh lease is still another intent.
    await expect(state.submit(original)).rejects.toMatchObject({ kodaxCode: 'conflict' });
    expect(await state.resume(originalLease)).toBe(originalLease);
    expect(await state.submit(original, state.client, originalLease)).toMatchObject({ state: 'queued' });
    expect(await state.submit(later, state.client, originalLease)).toMatchObject({ state: 'queued' });
    const observed: string[][] = [];
    const observation = await state.peer.observeSession(state.session.id, { onView: view => observed.push(view.queue.map(item => item.id)) });
    try { expect(observed.at(-1)).toEqual([original.requestId, later.requestId]); }
    finally { observation.close(); }
    expect(state.requests).toHaveLength(1);
    state.release();
    expect(await state.awaitRun(state.active.runId!)).toBe('completed');
    // The original registration continues, so the active Run takes both waiting
    // inputs at its next safety point, in queue order.
    expect(await state.read(original)).toMatchObject({ state: 'submitted', runId: state.active.runId });
    expect(await state.read(later)).toMatchObject({ state: 'submitted', runId: state.active.runId });
    const history = await state.client.call('history.read', { sessionId: state.session.id, limit: 200 });
    expect(history.items.filter(item => item.type === 'user').map(item => item.text))
      .toEqual(['Hold the first request.', original.text, later.text]);
  } finally { await state.close(); }
}, 120_000);

it('preserves an old array queue through cold recovery and serializes rebind with idempotent withdrawals', async () => {
  const state = await engineFixture();
  try {
    const original = { sessionId: state.session.id, inputId: 'old-array', delivery: 'after_turn' as const,
      text: 'Legacy full input\n'.repeat(100), inputArtifacts: [{ kind: 'image' as const, path: join(state.homeDir, 'legacy.png'), mediaType: 'image/png' as const }] };
    await writeFile(original.inputArtifacts[0]!.path, ONE_PIXEL_PNG);
    await state.runtime.runs.acceptInput(original);
    await state.stop();
    // Until its first withdrawal, the persisted pending format is the pre-receipt array.
    expect(Array.isArray(JSON.parse(await readFile(state.pendingFile, 'utf8')))).toBe(true);
    await state.start();
    const results = await Promise.all([
      state.runtime.runs.acceptInput(original),
      state.runtime.runs.withdrawInput(original.sessionId, original.inputId),
      state.runtime.runs.withdrawInput(original.sessionId, original.inputId),
    ]);
    expect(results[0]).toMatchObject({ inputId: original.inputId });
    expect(results[1]).toEqual(original);
    expect(results[2]).toEqual(original);
    expect(await state.runtime.runs.getInput(original.sessionId, original.inputId)).toMatchObject({ state: 'withdrawn' });
    await state.stop();
    await state.start();
    expect(await state.runtime.runs.withdrawInput(original.sessionId, original.inputId)).toEqual(original);
    expect(state.requests).toHaveLength(1);
  } finally { await state.close(); }
}, 120_000);
