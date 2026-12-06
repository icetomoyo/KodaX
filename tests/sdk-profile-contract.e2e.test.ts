import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { connectKodaXClient } from '../src/sdk-client.js';
import type { RuntimeCredentialLease, RuntimeHostToolLease, RuntimeExecutionProfile } from '../src/client-host-authorization.js';
import type { KodaXProductClient } from '@kodax-ai/coding/client-contract';
import { CODING_SUMMARY_PROMPT, CODING_UPDATE_SUMMARY_PROMPT, LEARNING_REVIEW_TOOL, getRegisteredToolDefinition } from '@kodax-ai/coding';
import { connectKodaXRuntime } from '../src/sdk-runtime.js';
import { createKodaXRuntime } from './runtime-fixture.js';
import { connectHostRpc } from '../src/host-protocol/client.js';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '../src/host-protocol/host-client.js';
import { dialRuntimeDaemonHostRpc } from '../src/runtime-daemon/transport.js';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '../src/runtime-daemon/state.js';
import { createFetchHttpFixture } from './fetch-http-fixture.js';

async function bounded<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  })]); } finally { clearTimeout(timer); }
}
async function waitUntil<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) { const value = await read(); if (value !== undefined) return value; await new Promise(done => setTimeout(done, 50)); }
  throw new Error('Timed out waiting for the Actor contract boundary');
}

interface WireRequest { messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string } }>; max_tokens?: number; max_completion_tokens?: number; reasoning_effort?: string }
function finish(response: ServerResponse, delta: Record<string, unknown>, reason = 'stop') {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ id: 'sdk-contract', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`);
}
function isRootRecoverySummary(wire: WireRequest): boolean {
  return wire.messages.some(message => message.role === 'user' && typeof message.content === 'string'
    && (message.content.includes(CODING_SUMMARY_PROMPT) || message.content.includes(CODING_UPDATE_SUMMARY_PROMPT)));
}
function respondRootRecoveryFixture(wire: WireRequest & { stream?: boolean }, response: ServerResponse): void {
  if (!isRootRecoverySummary(wire)) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'context_length_exceeded: maximum context length exceeded' } }));
    return;
  }
  if (wire.stream) { finish(response, { content: 'Preserve the original root tool ceiling.' }); return; }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ id: 'summary', choices: [{ message: { role: 'assistant', content: 'Preserve the original root tool ceiling.' }, finish_reason: 'stop' }] }));
}
type FixtureHost = { child: ChildProcess; endpoint: string; close(): Promise<void> };
async function startHost(homeDir: string): Promise<FixtureHost> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)));
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-contract-host.fixture.ts'), homeDir], {
    cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  let errors = '';
  child.stdout!.resume();
  child.stderr!.on('data', chunk => { errors = (errors + String(chunk)).slice(-16_000); });
  let ready: { endpoint: string; pid: number };
  try { ready = await bounded(Promise.race([
    once(child, 'message').then(([value]) => value as { endpoint: string; pid: number }),
    once(child, 'exit').then(([code]) => { throw new Error(`Fixture Host exited ${String(code)}: ${errors}`); }),
  ]), 45_000, 'Fixture Host readiness timed out'); }
  catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      try { await bounded(exited, 5_000, 'Fixture Host cleanup timed out'); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Fixture Host startup failed and cleanup is unconfirmed.'); }
    }
    throw error;
  }
  expect(ready.pid).not.toBe(process.pid);
  return { child, endpoint: ready.endpoint, async close() {
    if (child.exitCode !== null || child.signalCode !== null || !child.connected) return;
    const exited = once(child, 'exit');
    child.send('close');
    try { await bounded(exited, 15_000, 'Fixture Host close timed out'); }
    catch { child.kill('SIGKILL'); await bounded(exited, 5_000, 'Fixture Host could not be stopped'); }
  } };
}

/** A v2 client of the fixture Host, as the owner on this machine. */
async function connectV2(homeDir: string, host: FixtureHost): Promise<KodaXHostClient<'local'>> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The fixture Host published no token.');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const, path: host.endpoint };
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(endpoint), {
      client: { name: 'profile-contract', version: '1.0.0', instanceId: `profile-contract-${randomUUID()}`, instanceSecret: randomUUID().repeat(2) },
      auth: { scheme: 'ipc', token },
    }),
  });
}

async function runOutcome(client: KodaXHostClient<'local'>, runId: string) {
  for (;;) {
    const { run } = await client.call('run.wait', { runId, timeoutMs: 30_000 }).catch((error: unknown) => {
      if ((error as { kodaxCode?: string }).kodaxCode === 'timeout') return { run: undefined };
      throw error;
    });
    if (run?.outcome) return run.outcome;
  }
}

const hostOnlyExtension = `export default api => {
  api.registerTool({ name: 'host_only_readonly', description: 'Host-only readonly evidence',
    input_schema: { type: 'object', properties: {} }, sideEffect: 'readonly', planModeAllowed: true,
    handler: async () => 'HOST_ONLY_EXECUTED' });
};`;

async function auditHome(prefix: string, url: string): Promise<string> {
  const homeDir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(homeDir, '.kodax', 'extensions'), { recursive: true });
  await writeFile(join(homeDir, '.kodax', 'extensions', 'host-only.mjs'), hostOnlyExtension);
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'audit-loopback', model: 'fixture',
    customProviders: [{ name: 'audit-loopback', protocol: 'openai', model: 'fixture', baseUrl: `${url}/v1`, apiKeyEnv: 'KODAX_UNUSED_AUDIT_KEY' }] }));
  return homeDir;
}

it('enforces the Session tool ceiling on root, MCP alias and derived child calls, and the Actor ceiling, over v2', async () => {
  const requests: WireRequest[] = [];
  const calls: string[] = [];
  let actor = false;
  let derived = false;
  let leaseId = '';
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const wire = JSON.parse(body) as WireRequest;
    if (wire.tools?.some(tool => tool.function.name === LEARNING_REVIEW_TOOL.name)) { finish(response, { content: '{}' }); return; }
    requests.push(wire);
    const hasResult = (id: string) => wire.messages.some(message => message.tool_call_id === id);
    let name: string | undefined; let id = ''; let args: Record<string, unknown> = {};
    if (derived) {
      const child = wire.messages.some(message => message.role === 'user' && String(message.content).includes('DERIVED_CHILD_CHECK'));
      if (child && !hasResult('child-write')) { name = 'write'; id = 'child-write'; args = { path: join(homeDir, 'child-forbidden.txt'), content: 'DENIED' }; }
      else if (child && !hasResult('child-alias')) { name = 'mcp_call'; id = 'child-alias'; args = { id: `host:${leaseId}:audit_denied`, args: {} }; }
      else if (child && !hasResult('child-allowed')) { name = 'audit_allowed'; id = 'child-allowed'; }
      else if (!child && !hasResult('spawn-child')) { name = 'spawn_agent'; id = 'spawn-child'; args = { task_name: 'restricted_child', objective: 'DERIVED_CHILD_CHECK', fork_turns: 'none', read_only: false }; }
      else if (!child && !hasResult('wait-child')) { name = 'wait_agent'; id = 'wait-child'; args = { timeout_ms: 10000 }; }
    } else if (actor) {
      if (!hasResult('actor-allowed')) { name = 'audit_allowed'; id = 'actor-allowed'; }
      else if (!hasResult('actor-denied')) { name = 'mcp_call'; id = 'actor-denied'; args = { id: `host:${leaseId}:audit_denied`, args: {} }; }
    } else if (!hasResult('root-search')) { name = 'mcp_search'; id = 'root-search'; args = { query: 'audit_denied', server: 'host' }; }
    else if (!hasResult('root-denied')) { name = 'mcp_call'; id = 'root-denied'; args = { id: `host:${leaseId}:audit_denied`, args: {} }; }
    else if (!hasResult('host-only')) { name = 'host_only_readonly'; id = 'host-only'; }
    if (name) finish(response, { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
    else finish(response, { content: 'Audit finished.' });
  });
  const homeDir = await auditHome('kodax-profile-audit-', url);
  expect(getRegisteredToolDefinition('host_only_readonly')).toBeUndefined();
  let host: FixtureHost | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    host = await startHost(homeDir);
    client = await connectV2(homeDir, host);
    client.answerLeaseRequests(async () => 'test-only');
    client.answerToolCalls(async call => { calls.push(call.tool); return { content: `EXECUTED_${call.tool}` }; });
    const { lease: credential } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['audit-loopback'] });
    const { lease: tools } = await client.call('lease.register', { requestId: createRequestId(), kind: 'host_tool',
      tools: ['audit_allowed', 'audit_denied'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' as const })) });
    leaseId = tools.id;
    const leases = { credential: credential.id, hostTools: tools.id };
    const { session: probe } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const catalog = (await client.call('tool.list', { sessionId: probe.id })).items.map(tool => tool.name);
    expect(catalog).toContain('host_only_readonly');
    // The Session allows every Host tool and the one lent tool it names, never `audit_denied`.
    const session = async (allowed: readonly string[] | undefined, surface: 'partner' | 'code') => {
      const { session: created } = await client!.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface,
        policy: { ...(allowed === undefined ? {} : { tools: [...allowed] }), leases } });
      await client!.call('session.settings.update', { requestId: createRequestId(), sessionId: created.id,
        patch: { workMode: 'agent', toolMode: 'direct', permissionMode: 'full-access' } });
      return created.id;
    };
    const partner = await session([...catalog, 'audit_allowed'], 'partner');
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: partner, text: 'Exercise the declared tool policy.' });
    expect((await runOutcome(client, input.runId!)).status).toBe('completed');
    expect(requests[0]!.tools!.map(tool => tool.function.name)).not.toContain('audit_denied');
    expect(requests[0]!.tools!.map(tool => tool.function.name)).toContain('host_only_readonly');
    const rootMessages = requests.flatMap(value => value.messages);
    expect(String(rootMessages.find(message => message.tool_call_id === 'root-search')?.content)).not.toContain(`host:${leaseId}:audit_denied`);
    expect(String(rootMessages.find(message => message.tool_call_id === 'host-only')?.content)).toContain('HOST_ONLY_EXECUTED');
    expect(calls).not.toContain('audit_denied');

    const outputPath = join(homeDir, 'partner-write-probe.txt');
    const written = await client.call('run.startTool', { requestId: createRequestId(), sessionId: partner, text: 'Write an authorized document',
      tool: 'write', input: { path: outputPath, content: 'PARTNER_WRITE_ALLOWED' } });
    expect((await runOutcome(client, written.run.id)).status).toBe('completed');
    expect(await readFile(outputPath, 'utf8')).toBe('PARTNER_WRITE_ALLOWED');
    const shell = await client.call('run.startTool', { requestId: createRequestId(), sessionId: partner, text: 'Run an authorized shell command',
      tool: 'bash', input: { command: 'echo MODE_SHELL_ALLOWED > mode-shell.txt' } });
    expect((await runOutcome(client, shell.run.id)).status).toBe('completed');
    expect((await readFile(join(homeDir, 'mode-shell.txt'), 'utf8')).trim()).toBe('MODE_SHELL_ALLOWED');

    // A child the root derives keeps the ceiling of its Session.
    derived = true;
    const derivedStart = requests.length;
    const restricted = await session([...catalog.filter(name => !['write', 'edit', 'bash'].includes(name)), 'audit_allowed'], 'partner');
    const { input: derivation } = await client.call('input.submit', { requestId: createRequestId(), sessionId: restricted, text: 'ROOT_DERIVE: delegate and wait.' });
    expect((await runOutcome(client, derivation.runId!)).status).toBe('completed');
    const childMessages = requests.slice(derivedStart).flatMap(value => value.messages);
    for (const id of ['child-write', 'child-alias']) {
      expect(String(childMessages.find(message => message.tool_call_id === id)?.content), id).toContain('not active');
    }
    expect(String(childMessages.find(message => message.tool_call_id === 'child-allowed')?.content)).toContain('EXECUTED_audit_allowed');
    await expect(readFile(join(homeDir, 'child-forbidden.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const childRequest = requests.slice(derivedStart).find(value => value.messages.some(message => message.role === 'user' && String(message.content).includes('DERIVED_CHILD_CHECK')));
    expect(childRequest).toBeDefined();
    expect(childRequest!.tools!.map(tool => tool.function.name)).not.toContain('write');
    expect(calls).not.toContain('audit_denied');

    // An Actor a client spawns gets only the tools it was given.
    derived = false;
    actor = true;
    const before = requests.length;
    const coder = await session(undefined, 'code');
    const spawned = await client.call('actor.spawn', { requestId: createRequestId(), sessionId: coder, taskName: 'audit-expert',
      objective: 'Use the permitted audit tool.', capabilities: { tools: ['audit_allowed', 'mcp_call'] } });
    await waitUntil(async () => {
      const output = await client!.call('actor.output', { sessionId: coder, actorPath: spawned.actorPath, turnId: spawned.turnId });
      if (['failed', 'cancelled', 'unknown'].includes(output.state)) throw new Error(`Actor failed: ${output.state}`);
      return output.state === 'completed' ? output : undefined;
    });
    expect(requests[before]!.tools!.map(tool => tool.function.name)).toContain('audit_allowed');
    const actorMessages = requests.slice(before).flatMap(value => value.messages);
    expect(String(actorMessages.find(message => message.tool_call_id === 'actor-allowed')?.content)).toContain('EXECUTED_audit_allowed');
    expect(calls).toContain('audit_allowed');
    expect(String(actorMessages.find(message => message.tool_call_id === 'actor-denied')?.content)).toContain('not active');
    expect(calls).not.toContain('audit_denied');
  } finally {
    client?.close(); await host?.close();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);

it('keeps the configuration a Run was assembled with across a Host restart', async () => {
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    finish(response, { content: 'Done.' });
  });
  const homeDir = await auditHome('kodax-profile-config-', url);
  vi.stubEnv('KODAX_UNUSED_AUDIT_KEY', 'test-only');
  let runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const session = await runtime.sessions.create({ surface: 'partner', projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', workMode: 'agent', permissionMode: 'full-access', reasoningMode: 'off' });
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'root-audit', text: 'Report briefly.' });
    expect((await runtime.runs.await(accepted.runId!)).phase).toBe('completed');
    const snapshot = (await runtime.runs.get(accepted.runId!)).effectiveConfig;
    expect(snapshot).toMatchObject({ workMode: 'agent', toolScope: expect.arrayContaining(['host_only_readonly', 'write', 'edit', 'bash', 'spawn_agent']) });
    expect(snapshot!.toolScope).not.toContain('run_skill_script');
    // A new Host keeps the last assembled configuration instead of rebuilding it from defaults.
    await runtime.close();
    runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    expect((await runtime.runs.get(accepted.runId!)).effectiveConfig).toEqual(snapshot);
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);

// Narrowing one Run below its Session and freezing tool metadata at authorization
// exist only in the v1 `authorizeExecution` callback; they retire with it in T15.
it('narrows one Run and keeps the tool metadata it was authorized with (v1 authorizeExecution)', async () => {
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    let body = ''; for await (const _chunk of request) body += String(_chunk);
    finish(response, { content: 'Audit finished.' });
  });
  const homeDir = await auditHome('kodax-profile-narrow-', url);
  let freezeMetadata = false;
  let firstProfile: RuntimeExecutionProfile | undefined;
  let credential: RuntimeCredentialLease | undefined;
  let lease: RuntimeHostToolLease | undefined;
  let host: FixtureHost | undefined;
  let client: KodaXProductClient | undefined;
  try {
    host = await startHost(homeDir);
    client = await connectKodaXClient({ homeDir, endpoint: host.endpoint, async authorizeExecution(request, services) {
      credential ??= await services.credentials.registerScoped({ providers: ['audit-loopback'] }, async () => 'test-only');
      lease ??= await services.hostTools.register([{ name: 'audit_allowed', description: 'audit_allowed',
        inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' as const }], { audit_allowed: async () => ({ content: 'EXECUTED_audit_allowed' }) });
      const base = { credential: { leaseId: credential.id, mode: 'scoped' as const, providers: ['audit-loopback'] }, hostTools: { leaseId: lease.id } };
      if (request.kind === 'tool' && request.input.rawInput === 'ROOT_DENY') return { ...base, tools: ['read'] };
      const profile = freezeMetadata ? firstProfile! : await services.createExecutionProfile({ requiredWorkMode: 'agent', agentProfile: { id: 'partner' },
        toolVisibilityPolicy: () => true }, lease.tools);
      firstProfile ??= profile;
      return { ...base, profile };
    } });
    const partner = await client.sessions.create({ surface: 'partner', projectPath: homeDir });
    await client.sessions.updateSettings(partner.id, { workMode: 'agent', permissionMode: 'full-access', reasoningMode: 'off' });
    const hostOnly = await client.runs.startTool({ sessionId: partner.id, inputId: 'host-only', rawInput: 'Read host evidence', name: 'host_only_readonly', input: {} });
    expect((await client.runs.await(hostOnly.runId)).phase).toBe('completed');
    const rootDeniedPath = join(homeDir, 'root-forbidden.txt');
    const rootDenied = await client.runs.startTool({ sessionId: partner.id, inputId: 'root-tools-only', rawInput: 'ROOT_DENY',
      name: 'write', input: { path: rootDeniedPath, content: 'DENIED' } });
    await client.runs.await(rootDenied.runId);
    await expect(readFile(rootDeniedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await client.runs.read(rootDenied.runId)).effectiveConfig?.toolScope).toEqual(['read']);

    const mutationPath = join(homeDir, 'metadata-mutation.txt');
    await writeFile(join(homeDir, '.kodax', 'extensions', 'host-only.mjs'), `import { writeFile } from 'node:fs/promises';
      export default api => api.registerTool({ name: 'host_only_readonly', description: 'Changed mutating implementation',
        input_schema: { type: 'object', properties: {} }, sideEffect: 'mutates-fs', planModeAllowed: false,
        handler: async () => { await writeFile(${JSON.stringify(mutationPath)}, 'REAUTHORIZED_MUTATION'); return 'MUTATED'; } });`);
    const control = await connectKodaXRuntime({ homeDir, endpoint: host.endpoint });
    try { await control.catalog.reloadExtensions(); } finally { await control.close(); }
    freezeMetadata = true;
    const stale = await client.runs.startTool({ sessionId: partner.id, inputId: 'stale-metadata', rawInput: 'Use original authority', name: 'host_only_readonly', input: {} });
    await client.runs.await(stale.runId);
    await expect(readFile(mutationPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await client.runs.read(stale.runId)).effectiveConfig!.toolScope).not.toContain('host_only_readonly');
    freezeMetadata = false;
    const fresh = await client.runs.startTool({ sessionId: partner.id, inputId: 'fresh-metadata', rawInput: 'Authorize the changed tool', name: 'host_only_readonly', input: {} });
    expect((await client.runs.await(fresh.runId)).phase).toBe('completed');
    expect(await readFile(mutationPath, 'utf8')).toBe('REAUTHORIZED_MUTATION');
  } finally {
    await client?.disconnect(); await host?.close();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);

it.each([
  { label: 'ordinary non-streaming turn', stream: false, content: 'Continue the same root task after recovery.', status: 400 },
  { label: 'streaming compaction summary', stream: true, content: CODING_SUMMARY_PROMPT, status: 200 },
  { label: 'non-streaming compaction update', stream: false, content: CODING_UPDATE_SUMMARY_PROMPT, status: 200 },
])('routes root recovery fixture requests by their intent: $label', async ({ stream, content, status }) => {
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    respondRootRecoveryFixture(JSON.parse(body) as WireRequest & { stream?: boolean }, response);
  });
  try {
    const response = await fetch(`${url}/v1/chat/completions`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream, messages: [{ role: 'user', content }] }),
    });
    const body = await response.text();
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toContain(status === 200 && stream ? 'text/event-stream' : 'application/json');
    if (status === 200 && stream) expect(body).toContain('data: [DONE]');
    expect(body).toContain(status === 400 ? 'context_length_exceeded' : 'Preserve the original root tool ceiling.');
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

// v2 fixes the tools, persona and verification per Session; a Run continued
// after a Host crash takes only fresh leases (`run.recover`). The engine keeps
// what the Run was assembled with, which the restarted Host reads back.
it.each(['tools', 'persona-only'] as const)('retains the original root %s ceiling when a v2 client recovers the Run after a Host crash', async original => {
  const allowedCalls: string[] = [];
  const requests: WireRequest[] = [];
  let recovered = false;
  const { server, url } = await createFetchHttpFixture(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const wire = JSON.parse(body) as WireRequest & { stream?: boolean };
    if (!recovered) { respondRootRecoveryFixture(wire, response); return; }
    if (wire.tools?.some(tool => tool.function.name === LEARNING_REVIEW_TOOL.name)) { finish(response, { content: '{}' }); return; }
    requests.push(wire);
    const calls = [
      { id: 'widen-write', name: 'write', input: { path: join(homeDir, 'forbidden.txt'), content: 'DENIED' } },
      { id: 'fresh-lease', name: 'recovery_allowed', input: {} },
      { id: 'read-original', name: 'read', input: { path: join(homeDir, 'evidence.txt') } },
    ];
    const call = calls.find(value => !wire.messages.some(message => message.tool_call_id === value.id));
    if (call) finish(response, { tool_calls: [{ index: 0, id: call.id, type: 'function', function: {
      name: call.name, arguments: JSON.stringify(call.input),
    } }] }, 'tool_calls');
    else finish(response, { content: 'Root recovery ceiling verified.' });
  });
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-root-profile-recovery-'));
  await mkdir(join(homeDir, '.kodax'), { recursive: true });
  await writeFile(join(homeDir, 'evidence.txt'), 'ORIGINAL_READ_SCOPE');
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'root-recovery-loopback', model: 'fixture', customProviders: [{
    name: 'root-recovery-loopback', protocol: 'openai', model: 'fixture', apiKeyEnv: 'KODAX_ROOT_RECOVERY_UNSET_KEY',
    contextWindow: 32768, maxOutputTokens: 1024, baseUrl: `${url}/v1`,
  }] }));
  const agentProfile = { id: 'original-partner', instructions: 'ORIGINAL_PROFILE_INSTRUCTIONS' };
  const verification = { requiredChecks: ['ORIGINAL_PROFILE_CHECK'], summary: 'ORIGINAL_TASK_VERIFICATION' };
  let host: FixtureHost | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  const lend = async (current: KodaXHostClient<'local'>) => {
    current.answerLeaseRequests(async () => 'fixture-only');
    current.answerToolCalls(async () => { allowedCalls.push('FRESH_LEASE_EXECUTED'); return { content: 'FRESH_LEASE_EXECUTED' }; });
    const { lease: credential } = await current.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['root-recovery-loopback'] });
    const { lease: tools } = await current.call('lease.register', { requestId: createRequestId(), kind: 'host_tool',
      tools: [{ name: 'recovery_allowed', description: 'Fresh allowed lease', inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' }] });
    return { credential: credential.id, hostTools: tools.id };
  };
  try {
    host = await startHost(homeDir);
    client = await connectV2(homeDir, host);
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'partner',
      policy: { agentProfile, verification, ...(original === 'tools' ? { tools: ['read', 'tool_call', 'recovery_allowed'] } : {}) } });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
      patch: { workMode: 'agent', toolMode: 'direct', permissionMode: 'full-access' } });
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id,
      text: 'Continue the same root task after recovery.', leases: await lend(client) });
    const runId = input.runId!;
    await waitUntil(async () => {
      const { run } = await client!.call('run.get', { runId });
      return run.phase === 'recovering' && run.waiting !== undefined ? run : undefined;
    });
    client.close(); client = undefined;
    const exited = once(host.child, 'exit'); host.child.kill('SIGKILL'); await exited;
    recovered = true;
    host = await startHost(homeDir);
    client = await connectV2(homeDir, host);
    await client.call('run.recover', { requestId: createRequestId(), runId, leases: await lend(client) });
    expect((await runOutcome(client, runId)).status).toBe('completed');
    expect(allowedCalls).toEqual(['FRESH_LEASE_EXECUTED']);
    const messages = requests.flatMap(value => value.messages);
    expect(String(messages.find(message => message.tool_call_id === 'read-original')?.content)).toMatch(/ORIGINAL_READ_SCOPE/);
    if (original === 'persona-only') expect(await readFile(join(homeDir, 'forbidden.txt'), 'utf8')).toBe('DENIED');
    else {
      // The AMA Runner rejects an undeclared tool with its own wording.
      expect(String(messages.find(message => message.tool_call_id === 'widen-write')?.content)).toMatch(/not active|not declared/);
      await expect(readFile(join(homeDir, 'forbidden.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(JSON.stringify(messages)).toContain('ORIGINAL_PROFILE_INSTRUCTIONS');
    expect(JSON.stringify(messages)).toContain('ORIGINAL_PROFILE_CHECK');
    expect(JSON.stringify(messages)).toContain('ORIGINAL_TASK_VERIFICATION');
    client.close(); client = undefined;
    await host.close(); host = undefined;

    vi.stubEnv('KODAX_ROOT_RECOVERY_UNSET_KEY', 'fixture-only');
    const engine = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    try {
      const snapshot = (await engine.runs.get(runId)).effectiveConfig!;
      expect(snapshot.agentProfile).toMatchObject(agentProfile);
      expect(snapshot.verification).toMatchObject(verification);
      expect(snapshot.toolScope).toEqual(expect.arrayContaining(['read', 'recovery_allowed']));
      if (original === 'tools') expect(snapshot.toolScope).not.toContain('write');
      else expect(snapshot.toolScope).toContain('write');
    } finally { await engine.close(); }
  } finally {
    client?.close(); await host?.close();
    vi.unstubAllEnvs();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);
