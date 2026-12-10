import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import * as fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readKodaXClientExits } from '@kodax-ai/kodax/client';
import type { ClientExitReceipt } from '@kodax-ai/coding/client-contract';
import { createHash } from 'node:crypto';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';
import { createRequestId, type HostSessionView, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { ensureKodaXHostClient } from '@kodax-ai/host/internal/local-host-client';
import { runtimeClientPrincipal } from '@kodax-ai/host/internal/runtime-daemon/client-lifecycle';
import { readRuntimeDaemonLockOwner, resolveRuntimeDaemonPaths, type RuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';
import { waitForRuntimeDaemonOwnerExit } from '@kodax-ai/host/internal/runtime-daemon/process';

let homeDir: string;
let configHome: string;
let providerServer: Server;
let providerRequests = 0;
const providerToolResults: string[] = [];
let providerMode: 'hold-all' | 'tool-call-then-hold' = 'hold-all';
const providerSockets = new Set<Socket>();
// The daemon is spawned detached; any early test failure must still be
// followed by an owner kill in afterEach, or the child outlives vitest.
const liveScenarioPaths: RuntimeDaemonPaths[] = [];
// A v2 client starts its Host again when it goes away, so each one is closed before the owner is killed.
const liveClients: KodaXHostClient<'local'>[] = [];

function writeSseToolCallResponse(response: ServerResponse): void {
  const chunk = (delta: unknown, finishReason: string | null): string => JSON.stringify({
    id: 'chatcmpl-crash', object: 'chat.completion.chunk', created: 1, model: 'crash-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const command = JSON.stringify({ command: 'echo tool-ran >> crash-marker.txt && echo tool-ran' });
  const frames = [
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-crash', type: 'function', function: { name: 'bash', arguments: '' } }] }, null),
    chunk({ tool_calls: [{ index: 0, function: { arguments: command } }] }, null),
    chunk({}, 'tool_calls'),
  ].map((frame) => `data: ${frame}\n\n`).join('') + 'data: [DONE]\n\n';
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(frames);
}

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-crash-'));
  configHome = path.join(homeDir, '.kodax');
  providerRequests = 0;
  providerToolResults.length = 0;
  providerMode = 'hold-all';
  providerServer = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      if (body.length === 0) return;
      const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
      for (const message of parsed.messages ?? []) {
        if (message.role === 'tool') providerToolResults.push(JSON.stringify(message.content));
      }
    });
    if (request.url?.includes('/chat/completions')) providerRequests += 1;
    response.socket?.on('error', () => undefined);
    // The first request may script a tool call; later requests hang forever
    // so the crashed Host keeps them pending.
    if (providerMode === 'tool-call-then-hold' && providerRequests === 1) {
      writeSseToolCallResponse(response);
    }
  });
  providerServer.on('connection', (socket) => {
    providerSockets.add(socket);
    socket.on('close', () => providerSockets.delete(socket));
  });
  await new Promise<void>((resolve) => { providerServer.listen(0, '127.0.0.1', resolve); });
  const port = (providerServer.address() as { port: number }).port;
  fs.mkdirSync(configHome, { recursive: true });
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({
    provider: 'crash-mock',
    model: 'crash-model',
    customProviders: [{
      name: 'crash-mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: 'KODAX_CRASH_MOCK_KEY',
      model: 'crash-model',
    }],
  }), 'utf8');
  vi.stubEnv('KODAX_CRASH_MOCK_KEY', 'test-only');
}, 120_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const client of liveClients.splice(0)) client.close();
  for (const paths of liveScenarioPaths) killRemainingOwner(paths);
  liveScenarioPaths.length = 0;
  for (const socket of providerSockets) socket.destroy();
  providerSockets.clear();
  await new Promise<void>((resolve) => { providerServer.close(() => resolve()); });
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
}, 120_000);

type HostClient = KodaXHostClient<'local'>;

interface CrashScenario {
  readonly client: HostClient;
  readonly hostId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly paths: RuntimeDaemonPaths;
  readonly homeDir: string;
}

/** Starts the Host of the home, or connects to the one running, as a real launcher does. */
async function launch(name: string): Promise<HostClient> {
  const client = await ensureKodaXHostClient({ client: { name, version: '1.0.0' }, homeDir, daemonStartupTimeoutMs: 60_000 });
  liveClients.push(client);
  return client;
}

async function startScenario(inputText: string): Promise<CrashScenario> {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  fs.mkdirSync(paths.configHome, { recursive: true });
  liveScenarioPaths.push(paths);
  const client = await launch('crash-first');
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await client.call('session.settings.update', {
    requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access' },
  });
  const { input } = await client.call('input.submit', { requestId: 'crash-input', sessionId: session.id, text: inputText });
  expect(input).toMatchObject({ state: 'submitted' });
  return { client, hostId: client.handshake.host.id, sessionId: session.id, runId: input.runId!, paths, homeDir };
}

/** The first client leaves before the kill, so it does not start the Host again itself; a new launch does. */
async function killHostAndRestart(scenario: CrashScenario): Promise<HostClient> {
  const owner = readRuntimeDaemonLockOwner(scenario.paths.lockFile);
  expect(owner?.pid).toBeDefined();
  scenario.client.close();
  process.kill(owner!.pid!, 'SIGKILL');
  await waitForRuntimeDaemonOwnerExit({ pid: owner!.pid!, processStartIdentity: owner!.processStartIdentity }, 30_000);
  let survivor: HostClient;
  try {
    survivor = await launch('crash-survivor');
  } catch (cause: unknown) {
    const log = path.join(scenario.paths.rootDir, 'bootstrap.log');
    const diagnostics = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-4000) : 'Bootstrap log absent.';
    throw new Error(`Crash restart failed. Bootstrap diagnostics: ${diagnostics}`, { cause });
  }
  expect(survivor.handshake.host.id).not.toBe(scenario.hostId);
  return survivor;
}

/** The first view of the Session, as a client that opens it sees it. */
async function firstView(client: HostClient, sessionId: string): Promise<HostSessionView<'local'>> {
  const views: Array<HostSessionView<'local'>> = [];
  const observation = await client.observeSession(sessionId, { onView: view => views.push(view) });
  observation.close();
  return views[0]!;
}

function markerLines(): number {
  try {
    return fs.readFileSync(path.join(homeDir, 'crash-marker.txt'), 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

// Host readiness permits connections, while a crashed owner's recent Session
// lock may still reject a read until the existing stale-lock boundary clears.
// Retry only public reads; never replay the accepted input or dispatched tool.
async function readAfterCrashBoundary<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      return await read();
    } catch (error: unknown) {
      if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'resync_required' || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

it('a Host crash after input acceptance preserves content, marks the Run interrupted, and redoes no work', async () => {
  const scenario = await startScenario('Work that never completes.');
  const survivor = await killHostAndRestart(scenario);
  try {
    await expect(readAfterCrashBoundary(() => survivor.call('session.get', { sessionId: scenario.sessionId })))
      .resolves.toMatchObject({ session: { id: scenario.sessionId } });

    const { run: status } = await readAfterCrashBoundary(() => survivor.call('run.get', { runId: scenario.runId }));
    expect(status.phase).not.toBe('completed');
    expect(['interrupted', 'unknown']).toContain(status.phase);

    const recovered = await readAfterCrashBoundary(() => firstView(survivor, scenario.sessionId));
    expect(recovered.items.filter((item) => item.type === 'user' && item.text.includes('Work that never completes.'))).toHaveLength(1);

    // The restarted Host redoes neither the Provider call nor the input:
    // it holds no queued work, so a redo would have to start immediately;
    // sample twice across the restart-settle bound to see none did.
    const requestsAfterRestart = providerRequests;
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(providerRequests).toBe(requestsAfterRestart);
    expect(providerRequests).toBeLessThanOrEqual(1);
    // The input is still known by the id it was accepted with, so a client
    // that asks or submits it again is given this Run instead of a second one.
    expect((await survivor.call('input.get', { sessionId: scenario.sessionId, inputId: 'crash-input' })).input)
      .toMatchObject({ id: 'crash-input', state: 'submitted', runId: scenario.runId });
  } finally {
    survivor.close();
    killRemainingOwner(scenario.paths);
  }
}, 180_000);

it.skipIf(process.platform !== 'win32')('recovers an interrupted exit on one Host when Space and CLI start concurrently, retaining the receipt and unknown Run outcome', async () => {
  const scenario = await startScenario('Retain this interrupted history without replaying it.');
  const owner = readRuntimeDaemonLockOwner(scenario.paths.lockFile)!;
  expect(owner.windowsJobName).toMatch(/^Global\\KodaXDaemonJob-/);
  const clientInfo = { name: 'Space recovery', instanceId: 'crash-reentry-space', instanceSecret: 'local-crash-reentry-space-secret-32' };
  const principal = runtimeClientPrincipal(clientInfo.instanceId, clientInfo.instanceSecret);
  const receipt: ClientExitReceipt = { requestId: 'power-loss-during-exit', clientId: principal,
    runtimeId: owner.runtimeId, accepted: true, requestedAt: owner.createdAt, updatedAt: owner.createdAt,
    cleanup: { state: 'pending', runIds: [scenario.runId], operationIds: ['unconfirmed-operation'],
      actorTurns: [], withdrawnInputs: [], issues: [] }, host: { requested: true, state: 'accepted', owner } };
  const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
  const directory = path.join(scenario.paths.rootDir, 'client-exits', digest(principal));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${digest(receipt.requestId)}.json`);
  const original = JSON.stringify(receipt);
  fs.writeFileSync(file, original);
  const clients: HostClient[] = [];
  try {
    await vi.waitFor(() => expect(providerRequests).toBe(1), { timeout: 20_000 });
    scenario.client.close();
    process.kill(owner.pid, 'SIGKILL');
    await waitForRuntimeDaemonOwnerExit(owner, 30_000);
    await vi.waitFor(async () => expect((await readKodaXClientExits({ homeDir, clientInfo }))[0])
      .toMatchObject({ cleanup: { state: 'unknown', runIds: [scenario.runId] }, host: { state: 'unknown' },
        recovery: { state: 'ready', reason: 'host_generation_terminated' } }), { timeout: 30_000 });
    // Space and the CLI launch at once; they must meet on one new Host.
    const launches = await Promise.allSettled(['Space', 'CLI'].map(async (name) => {
      const client = await launch(name);
      clients.push(client);
      return client;
    }));
    for (const launched of launches) if (launched.status === 'rejected') throw launched.reason;
    expect(clients).toHaveLength(2);
    expect(clients[0]!.handshake.host.id).toBe(clients[1]!.handshake.host.id);
    expect(clients[0]!.handshake.host.id).not.toBe(owner.runtimeId);
    const survivor = clients[0]!;
    expect(await readAfterCrashBoundary(() => survivor.call('session.get', { sessionId: scenario.sessionId })))
      .toMatchObject({ session: { id: scenario.sessionId } });
    const { run } = await readAfterCrashBoundary(() => survivor.call('run.get', { runId: scenario.runId }));
    expect(['interrupted', 'unknown']).toContain(run.phase);
    expect(run.outcome?.effects).toBe('unknown');
    expect(providerRequests).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  } finally {
    for (const client of clients) client.close();
    killRemainingOwner(scenario.paths);
  }
}, 180_000);

it('a Host crash after tool dispatch keeps the executed tool un-redone and the Run interrupted', async () => {
  providerMode = 'tool-call-then-hold';
  const scenario = await startScenario('Run the scripted tool.');
  try {
    await expect.poll(() => markerLines(), { timeout: 60_000 }).toBe(1);
  } catch (error) {
    throw new Error(`Tool marker was not produced. Tool results: ${providerToolResults.join('\n')}`, { cause: error });
  }
  const survivor = await killHostAndRestart(scenario);
  try {
    const { run: status } = await readAfterCrashBoundary(() => survivor.call('run.get', { runId: scenario.runId }));
    expect(status.phase).not.toBe('completed');
    expect(['interrupted', 'unknown']).toContain(status.phase);

    const sampledMarker = markerLines();
    const sampledRequests = providerRequests;
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(markerLines()).toBe(sampledMarker);
    expect(providerRequests).toBe(sampledRequests);
    expect(markerLines()).toBe(1);
    expect(providerRequests).toBeLessThanOrEqual(2);
  } finally {
    survivor.close();
    killRemainingOwner(scenario.paths);
  }
}, 180_000);

it('a Host crash after the tool result entered the context shows interrupted, not an inferred success', async () => {
  providerMode = 'tool-call-then-hold';
  const scenario = await startScenario('Run the scripted tool.');
  // Request 2 carries the committed tool result: that is the observable of
  // the result entering the follow-up model context.
  try {
    await expect.poll(() => providerRequests, { timeout: 60_000 }).toBe(2);
    await expect.poll(() => providerToolResults.some((result) => result.includes('tool-ran')),
      { timeout: 60_000 }).toBe(true);
  } catch (cause: unknown) {
    const atFailure = { providerRequests, markerLines: markerLines() };
    const describeError = (error: unknown) => error instanceof Error
      ? { name: error.name, message: error.message, ...('code' in error ? { code: String(error.code) } : {}) }
      : { message: String(error) };
    const sample = async (read: () => Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return { value: await Promise.race([Promise.resolve().then(read), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Failure diagnostic read exceeded 2000ms.')), 2_000);
        })]) };
      } catch (error: unknown) { return { error: describeError(error) }; }
      finally { clearTimeout(timer); }
    };
    const [run, input] = await Promise.all([
      sample(() => scenario.client.call('run.get', { runId: scenario.runId })),
      sample(() => scenario.client.call('input.get', { sessionId: scenario.sessionId, inputId: 'crash-input' })),
    ]);
    let bootstrap: { tail: string } | { error: ReturnType<typeof describeError> };
    try { bootstrap = { tail: fs.readFileSync(path.join(scenario.paths.rootDir, 'bootstrap.log'), 'utf8').slice(-4000) }; }
    catch (error: unknown) { bootstrap = { error: describeError(error) }; }
    throw new Error(`Crash context precondition failed. Diagnostics: ${JSON.stringify({ ...atFailure, run, input, bootstrap })}`, { cause });
  }
  const survivor = await killHostAndRestart(scenario);
  try {
    const { run: status } = await readAfterCrashBoundary(() => survivor.call('run.get', { runId: scenario.runId }));
    expect(status.phase).not.toBe('completed');
    expect(['interrupted', 'unknown']).toContain(status.phase);

    const recovered = await readAfterCrashBoundary(() => firstView(survivor, scenario.sessionId));
    expect(recovered.items.some((item) => item.text.includes('tool-ran'))).toBe(true);

    const sampledMarker = markerLines();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(markerLines()).toBe(sampledMarker);
    expect(markerLines()).toBe(1);
    expect(providerRequests).toBe(2);
  } finally {
    survivor.close();
    killRemainingOwner(scenario.paths);
  }
}, 180_000);

function killRemainingOwner(paths: RuntimeDaemonPaths): void {
  const owner = readRuntimeDaemonLockOwner(paths.lockFile);
  if (owner?.pid && owner.pid !== process.pid) {
    try { process.kill(owner.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}
