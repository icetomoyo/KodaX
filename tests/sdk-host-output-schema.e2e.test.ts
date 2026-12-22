import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { runtimeDaemonEndpointFromState } from '@kodax-ai/host/internal/runtime-daemon/lifecycle';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { createFetchHttpFixture } from './fetch-http-fixture.js';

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

it('describes a leased Host output schema on demand through an independent Host without executing it', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-host-output-schema-'));
  const marker = 'schema-disclosed-on-demand';
  // Exceed ADR-113's 4,096-character inline outputSchema guardrail so script_exec degrades to
  // Promise<Leaf> and leaves the oversized output schema for on-demand mcp_describe inspection.
  const outputSchema = { type: 'object', properties: { payload: { type: 'object',
    description: marker.repeat(200), properties: { samples: { type: 'array', items: { type: 'number' } } } } } };
  const description = `Read a measurement grid. ${'Contract detail. '.repeat(20)}Full contract tail.`;
  let capabilityId = '';
  let requests = 0;
  let deliveredMenu = '';
  let modelReceipt = '';
  const handler = vi.fn(async () => ({ content: 'not executed', structuredContent: { payload: { samples: [2, 5] } } }));
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { tools: unknown[]; messages: { role: string; content?: string }[] };
    const step = requests++;
    if (step === 0) deliveredMenu = JSON.stringify(input.tools);
    else modelReceipt = input.messages.filter(message => message.role === 'tool').at(-1)?.content ?? '';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = step === 0 ? { tool_calls: [{ index: 0, id: 'describe-schema', type: 'function', function: { name: 'script_exec',
      arguments: JSON.stringify({ yield_time_ms: 10_000,
        code: `return (await tools.mcp_describe({id:${JSON.stringify(capabilityId)}})).content;` }) } }] }
      : { content: 'Contract inspected.' };
    response.end(`data: ${JSON.stringify({ id: 'schema-fixture', choices: [{ index: 0, delta, finish_reason: step === 0 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  let host: ChildProcess | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    await mkdir(join(homeDir, '.kodax'), { recursive: true });
    await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'schema-fixture', learning: { enabled: false },
      customProviders: [{ name: 'schema-fixture', protocol: 'openai', model: 'fixture',
        baseUrl: `${url}/v1`, apiKeyEnv: 'KODAX_UNUSED_SCHEMA_FIXTURE_KEY' }] }));
    host = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-contract-host.fixture.ts'), homeDir], {
      cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key))),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    host.stdout!.resume(); host.stderr!.resume();
    const ready = await Promise.race([
      once(host, 'message').then(([message]) => message as { pid: number; endpoint: string }),
      once(host, 'exit').then(([code]) => { throw new Error(`Schema fixture Host exited before ready: ${String(code)}`); }),
    ]);
    expect(ready.pid).not.toBe(process.pid);
    client = await connectFixtureHost(homeDir, ready.endpoint, 'schema-client');
    client.answerLeaseRequests(async () => 'fixture-only');
    client.answerToolCalls(handler);
    const { lease: credential } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['schema-fixture'] });
    const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'host_tool', tools: [{ name: 'geometry.read-grid', description,
      inputSchema: { type: 'object', properties: {} }, outputSchema, sideEffect: 'none' }] });
    if (lease.kind !== 'host_tool') throw new Error('Expected a Host Tool lease.');
    expect(lease.tools[0]?.outputSchema).toEqual(outputSchema);
    capabilityId = `host:${lease.id}:geometry.read-grid`;
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
      patch: { workMode: 'coding', toolMode: 'script', permissionMode: 'full-access' } });
    const { input } = await client.call('input.submit', { requestId: 'inspect-schema', sessionId: session.id,
      text: 'Inspect the selected Host contract without executing it.', leases: { credential: credential.id, hostTools: lease.id } });
    expect((await client.call('run.wait', { runId: input.runId! })).run.outcome?.status).toBe('completed');
    expect(deliveredMenu).toContain('geometry.read-grid');
    // The menu lists the Host tool with its full description; an oversized output schema degrades
    // to Promise<Leaf> in script_exec and waits for on-demand mcp_describe.
    expect(deliveredMenu).toContain('Full contract tail.');
    expect(deliveredMenu).not.toContain(marker);
    expect(modelReceipt).toContain(marker);
    expect(modelReceipt).toContain('Output Schema:');
    expect(modelReceipt).toContain('Full contract tail.');
    expect(modelReceipt).toContain('Server: host');
    expect(handler).not.toHaveBeenCalled();
    expect(requests).toBe(2);
  } finally {
    client?.close();
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, 'exit'); host.send('close'); await exited;
    }
    server.closeAllConnections();
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
    if (dirname(resolve(homeDir)) !== resolve(tmpdir())) throw new Error('Unsafe schema fixture cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
