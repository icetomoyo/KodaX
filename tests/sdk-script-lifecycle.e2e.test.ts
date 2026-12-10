import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { runtimeDaemonEndpointFromState } from '@kodax-ai/host/internal/runtime-daemon/lifecycle';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';

/** A v2 client of the independent fixture Host, as the owner on this machine. */
function connectFixtureHost(homeDir: string, endpoint: string, name: string): Promise<KodaXHostClient<'local'>> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The fixture Host published no token.');
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(runtimeDaemonEndpointFromState({ endpoint })), {
      client: { name, version: '1.0.0', instanceId: `${name}-${randomUUID()}` }, auth: { scheme: 'ipc', token },
    }),
  });
}

it('stops a yielded Script on an independent Host and lets two clients immediately read fresh observed history', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-script-host-'));
  let requests = 0;
  let running: Record<string, unknown> | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const wire = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { messages: { role: string; content?: string }[] };
    const step = requests++;
    if (step > 0) {
      const result = input.messages.filter(message => message.role === 'tool').at(-1);
      if (result?.content) running = JSON.parse(result.content) as Record<string, unknown>;
      await gate;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = step === 0 ? { tool_calls: [{ index: 0, id: 'host-script', type: 'function', function: { name: 'script_exec',
      arguments: JSON.stringify({ yield_time_ms: 2000, code: "text('started'); yield_control(); await tools.bash({command:'node -e \"setTimeout(() => {}, 30000)\"'});" }) } }] }
      : { content: 'Stopped.' };
    response.end(`data: ${JSON.stringify({ id: 'script-fixture', choices: [{ index: 0, delta, finish_reason: step === 0 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(done => wire.listen(0, '127.0.0.1', done));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing local fixture address');
  await mkdir(join(homeDir, '.kodax'), { recursive: true });
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'script-fixture', learning: { enabled: false },
    customProviders: [{ name: 'script-fixture', protocol: 'openai', model: 'fixture',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_UNUSED_SCRIPT_FIXTURE_KEY' }] }));
  const host = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-contract-host.fixture.ts'), homeDir], {
    cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  host.stdout!.resume(); host.stderr!.resume();
  const [ready] = await once(host, 'message');
  expect((ready as { pid: number }).pid).not.toBe(process.pid);
  const endpoint = (ready as { endpoint: string }).endpoint;
  const client = await connectFixtureHost(homeDir, endpoint, 'script-client');
  const peer = await connectFixtureHost(homeDir, endpoint, 'script-peer');
  try {
    client.answerLeaseRequests(async () => 'fixture-only');
    const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['script-fixture'] });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const sessionId = session.id;
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId,
      patch: { workMode: 'coding', toolMode: 'script', permissionMode: 'full-access' } });
    const { input } = await client.call('input.submit', { requestId: 'script-stop', sessionId,
      text: 'Run the long Script and wait for Stop.', leases: { credential: lease.id } });
    const runId = input.runId!;
    await expect.poll(() => running, { timeout: 20_000 }).toMatchObject({ status: 'running', cleanupComplete: false });
    await client.call('run.stop', { requestId: createRequestId(), runId });
    release();
    expect((await client.call('run.wait', { runId })).run.outcome?.status).toBe('interrupted');
    const observation = await peer.observeSession(sessionId, { onView: () => undefined });
    try {
      const [a, b] = await Promise.all([client.call('history.read', { sessionId, limit: 100 }), peer.call('history.read', { sessionId, limit: 100 })]);
      expect(a).toEqual(b);
      expect(a.items.some(item => item.text.includes('Run the long Script'))).toBe(true);
    } finally { observation.close(); }
    expect(requests).toBe(2);
  } finally {
    release(); client.close(); peer.close();
    if (host.exitCode === null && host.signalCode === null) { const exited = once(host, 'exit'); host.send('close'); await exited; }
    wire.closeAllConnections(); await new Promise<void>((done, reject) => wire.close(error => error ? reject(error) : done()));
    if (dirname(resolve(homeDir)) !== resolve(tmpdir())) throw new Error('Unsafe fixture cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
