import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { executeArtifactRequest } from '@kodax-ai/artifacts/runtime';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';
import { createKodaXRuntime } from './runtime-fixture.js';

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
type FixtureHost = { child: ChildProcess; endpoint: string; close(): Promise<void> };
async function startHost(homeDir: string, searchEndpoint?: string): Promise<FixtureHost> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)));
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/sdk-contract-host.fixture.ts'), homeDir], {
    cwd: process.cwd(), env: { ...env, ...(searchEndpoint ? { KODAX_WEB_SEARCH_ENDPOINT: searchEndpoint } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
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

interface Identity { readonly name: string; readonly instanceId: string; readonly instanceSecret: string }
/** A v2 client of the fixture Host, as the owner on this machine. Binding leases to a Session needs an instanceSecret. */
async function connectV2(homeDir: string, host: FixtureHost, identity: Identity): Promise<KodaXHostClient<'local'>> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The fixture Host published no token.');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const, path: host.endpoint };
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(endpoint), { client: { ...identity, version: '1.0.0' }, auth: { scheme: 'ipc', token } }),
  });
}

async function runStatus(client: KodaXHostClient<'local'>, runId: string): Promise<string> {
  for (;;) {
    const { run } = await client.call('run.wait', { runId, timeoutMs: 30_000 });
    if (run.outcome) return run.outcome.status;
  }
}

it('preserves Partner ceilings and Coder work modes across an independent Host process', async () => {
  // Five bridged calls are denied in a row on purpose. The loop circuit breaker
  // would warn the fixture provider about them and spend its scripted steps on
  // the stall sidecar, so the fixture Host runs with the detector off.
  vi.stubEnv('KODAX_STALL_DETECT', '0');
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-cross-process-sdk-'));
  const requests: WireRequest[] = [];
  const partnerSteps: Array<{ name: string; input: Record<string, unknown> }> = [
    { name: 'tool_call', input: { name: 'repo_overview', input: {} } },
    { name: 'tool_call', input: { name: 'bash', input: { command: 'must-not-run' } } },
    { name: 'tool_call', input: { name: 'write', input: { path: 'forbidden.txt', content: 'must-not-write' } } },
    { name: 'tool_call', input: { name: 'edit', input: { path: 'forbidden.txt', old_string: 'a', new_string: 'b' } } },
    { name: 'tool_call', input: { name: 'spawn_agent', input: { taskName: 'forbidden', objective: 'must-not-spawn' } } },
    { name: 'tool_search', input: { query: 'select:repo_overview,bash,write,edit,spawn_agent,skill,space_artifact' } },
    { name: 'tool_call', input: { name: 'skill', input: { skill: 'partner-research' } } },
    { name: 'tool_call', input: { name: 'space_artifact', input: {} } },
    { name: 'tool_call', input: { name: 'space_connector_search', input: {} } },
    { name: 'tool_call', input: { name: 'space_expert_verify', input: {} } },
  ];
  let step = 0;
  let partner = false;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(request.url?.startsWith('/search')
        ? '<a class="result__a" href="https://example.com/evidence">RESEARCH_SEARCH_EVIDENCE</a><a class="result__snippet">Primary fixture evidence.</a>'
        : '<html><title>Primary evidence</title><body>RESEARCH_FETCH_EVIDENCE</body></html>');
      return;
    }
    let body = ''; for await (const chunk of request) body += String(chunk);
    const parsed = JSON.parse(body) as WireRequest;
    if (parsed.tools?.some(tool => tool.function.name === 'memory_reflect')) { finish(response, { content: '{}' }); return; }
    requests.push(parsed);
    if (!partner && parsed.tools?.some(tool => tool.function.name === 'script_exec')
      && !parsed.messages.some(message => message.tool_call_id === 'coder-script-read')) {
      finish(response, { tool_calls: [{ index: 0, id: 'coder-script-read', type: 'function', function: {
        name: 'script_exec', arguments: JSON.stringify({ code: `const result = await tools.read({path: ${JSON.stringify(join(homeDir, 'evidence.txt'))}}); return result.content;` }),
      } }] }, 'tool_calls');
      return;
    }
    const call = partner ? partnerSteps[step++] : undefined;
    if (call) finish(response, { tool_calls: [{ index: 0, id: `step-${step}`, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.input) } }] }, 'tool_calls');
    else finish(response, { content: 'SDK contract verified.' });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  partnerSteps.push({ name: 'web_search', input: { query: 'contract evidence' } },
    { name: 'web_fetch', input: { url: `http://127.0.0.1:${address.port}/evidence` } });
  await mkdir(join(homeDir, '.kodax', 'skills', 'partner-research'), { recursive: true });
  await writeFile(join(homeDir, '.kodax', 'skills', 'partner-research', 'SKILL.md'),
    '---\nname: partner-research\ndescription: Partner research\n---\nUse primary evidence and expert review.');
  await writeFile(join(homeDir, 'evidence.txt'), 'SCRIPT_EVIDENCE_RETAINED');
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({
    provider: 'sdk-loopback', model: 'fixture', maxOutputTokens: 1234, disablePromptCache: true,
    customProviders: [{ name: 'sdk-loopback', protocol: 'openai', model: 'fixture',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_UNUSED_CROSS_PROCESS_KEY' }],
  }));
  let host: FixtureHost | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  const calls: string[] = [];
  const denied = ['bash', 'write', 'edit', 'spawn_agent', 'send_message', 'followup_task', 'wait_agent', 'list_agents', 'interrupt_agent', 'agent_output'];
  const spaceTools = ['space_artifact', 'space_connector_search', 'space_expert_verify'];
  const coderRuns: Array<{ workMode: 'agent' | 'coding'; script: boolean; runId: string; names: string[] }> = [];
  let partnerRunId = '';
  let partnerTools: string[] = [];
  try { try {
    host = await startHost(homeDir, `http://127.0.0.1:${address.port}/search`);
    client = await connectV2(homeDir, host, { name: 'sdk-contract-test', instanceId: 'sdk-cross-process', instanceSecret: 'fixture-only-cross-process-secret-1234567890' });
    client.answerLeaseRequests(async () => 'fixture-only');
    client.answerToolCalls(async call => {
      calls.push(call.tool);
      if (call.tool !== 'space_artifact') return { content: `Completed ${call.tool}` };
      const result = await executeArtifactRequest({ operation: 'create', input: { output: 'partner-report.pptx',
        slides: [{ elements: [{ type: 'text', text: 'Partner evidence', x: 1, y: 1, width: 6, height: 1 }] }] } }, { workspaceRoot: homeDir });
      return { content: JSON.stringify(result) };
    });
    const { lease: credential } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['sdk-loopback'] });
    const { lease: hostTools } = await client.call('lease.register', { requestId: createRequestId(), kind: 'host_tool',
      tools: spaceTools.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} },
        sideEffect: name === 'space_artifact' ? 'non_idempotent' as const : 'none' as const })) });
    const leases = { credential: credential.id, hostTools: hostTools.id };

    // The Partner Session allows the Host tools that neither write nor run commands, plus the lent tools.
    const { session: probe } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'partner' });
    const allowed = (await client.call('tool.list', { sessionId: probe.id })).items
      .filter(tool => !denied.includes(tool.name) && !['mutates-shell', 'mutates-fs'].includes(tool.sideEffect)).map(tool => tool.name);
    await client.call('session.delete', { requestId: createRequestId(), sessionId: probe.id });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'partner', profileId: 'space-partner',
      policy: { tools: [...allowed, ...spaceTools], leases, agentProfile: { id: 'space-partner', instructions: 'PARTNER_IDENTITY' },
        verification: { requiredChecks: ['EXPERT_VERIFICATION_REQUIRED'] } } });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { workMode: 'agent', toolMode: 'direct', permissionMode: 'full-access' } });
    partner = true;
    const { input: accepted } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'PARTNER_CONTRACT: research and produce an artifact.' });
    partnerRunId = accepted.runId!;
    expect(await runStatus(client, partnerRunId)).toBe('completed');
    const tools = requests[0]!.tools!.map(tool => tool.function.name);
    partnerTools = tools;
    for (const name of [...denied, 'repo_overview', 'lsp_definition', 'semantic_lookup']) expect(tools).not.toContain(name);
    expect(tools).toEqual(expect.arrayContaining(['skill', 'web_search', 'space_artifact', 'space_expert_verify']));
    const transcript = JSON.stringify(requests.at(-1)!.messages);
    expect(transcript).toContain('not active');
    expect(transcript).toContain('Use primary evidence and expert review');
    expect(transcript).toContain('PARTNER_IDENTITY');
    expect(transcript).toContain('EXPERT_VERIFICATION_REQUIRED');
    expect(transcript).toContain('RESEARCH_SEARCH_EVIDENCE');
    expect(transcript).toContain('RESEARCH_FETCH_EVIDENCE');
    for (let index = 1; index <= 5; index += 1) {
      const deniedResult = requests.flatMap(value => value.messages).find(message => message.role === 'tool' && message.tool_call_id === `step-${index}`);
      expect(deniedResult, `Missing bridge denial for step-${index}`).toBeDefined();
      expect(String(deniedResult!.content)).toContain('not active');
    }
    const discovery = requests.flatMap(value => value.messages).find(message => message.role === 'tool' && message.tool_call_id === 'step-6');
    expect(discovery).toBeDefined();
    const schemas = [...String(discovery!.content).matchAll(/<function>(.*?)<\/function>/gs)].map(match => JSON.parse(match[1]!) as { name: string });
    expect(schemas.map(schema => schema.name)).toEqual(['skill', 'space_artifact']);
    await expect(readFile(join(homeDir, 'forbidden.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await client.call('actor.tree', { sessionId: session.id })).items).toHaveLength(1);
    expect(calls).toEqual(spaceTools);
    expect((await readFile(join(homeDir, 'partner-report.pptx'))).subarray(0, 2).toString()).toBe('PK');
    expect(await client.call('config.get', {})).toMatchObject({ config: { maxOutputTokens: 1234 }, effective: {
      entries: { maxOutputTokens: { value: 1234, applied: true } }, application: { maxOutputTokens: 'next_run', extensions: 'extension_reload' } } });
    expect(requests[0]!.max_tokens ?? requests[0]!.max_completion_tokens).toBe(1234);
    partner = false;
    // The work surface and the tool mode are separate selections: the last pair is what `script` used to name.
    for (const { workMode, toolMode } of [{ workMode: 'agent', toolMode: 'direct' }, { workMode: 'coding', toolMode: 'direct' },
      { workMode: 'coding', toolMode: 'script' }] as const) {
      const script = toolMode === 'script';
      const { session: coder } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'code', policy: { leases } });
      await client.call('session.settings.update', { requestId: createRequestId(), sessionId: coder.id,
        patch: { workMode, ...(toolMode ? { toolMode } : {}), permissionMode: 'full-access' } });
      const before = requests.length;
      const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: coder.id, text: 'Reply briefly.' });
      expect(await runStatus(client, input.runId!)).toBe('completed');
      const names = requests[before]!.tools!.map(tool => tool.function.name);
      coderRuns.push({ workMode, script, runId: input.runId!, names });
      expect(names.includes('script_exec'), JSON.stringify({ workMode, toolMode, names })).toBe(script);
      expect(names.includes('repo_overview')).toBe(workMode === 'coding' && !script);
      expect(names).toContain('spawn_agent');
      if (script) {
        const cellResult = requests.slice(before).flatMap(value => value.messages)
          .find(message => message.role === 'tool' && message.tool_call_id === 'coder-script-read');
        expect(cellResult).toBeDefined();
        expect(String(cellResult!.content)).toContain('SCRIPT_EVIDENCE_RETAINED');
        expect(JSON.parse(String(cellResult!.content))).toMatchObject({ status: 'completed', hadToolErrors: false });
      }
    }
    const { session: coder } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'code' });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: coder.id, patch: { workMode: 'agent', permissionMode: 'full-access' } });
    const before = requests.length;
    const spawned = await client.call('actor.spawn', { requestId: createRequestId(), sessionId: coder.id, taskName: 'expert',
      objective: 'Verify the supplied document.', capabilities: { tools: ['read', 'lsp_definition'] }, leases: { credential: credential.id } });
    await waitUntil(async () => {
      const output = await client!.call('actor.output', { sessionId: coder.id, actorPath: spawned.actorPath, turnId: spawned.turnId });
      if (['failed', 'cancelled', 'unknown'].includes(output.state)) throw new Error(`Actor failed: ${output.state}`);
      return output.state === 'completed' ? output : undefined;
    });
    // FEATURE_337 K02 + LSP availability: on a workMode='agent' session without LSP,
    // coding-only `lsp_definition` is filtered out while explicit `read` stays exposed.
    expect(requests[before]!.tools!.map(tool => tool.function.name)).toEqual(['read']);
  } finally {
    client?.close(); await host?.close();
  }
  // A v2 Run carries no work mode or assembled configuration; the engine keeps both.
  vi.stubEnv('KODAX_UNUSED_CROSS_PROCESS_KEY', 'fixture-only');
  const engine = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const partnerRun = await engine.runs.get(partnerRunId);
    expect(partnerRun.workMode).toBe('agent');
    expect(partnerRun.effectiveConfig).toMatchObject({ workMode: 'agent', modelToolScope: partnerTools,
      agentProfile: { id: 'space-partner' }, verification: { requiredChecks: ['EXPERT_VERIFICATION_REQUIRED'] } });
    for (const { workMode, runId, names } of coderRuns) {
      const run = await engine.runs.get(runId);
      // The Run reports the work surface it ran on; the tool mode shaped the scope, not the surface.
      expect(run.workMode).toBe(workMode);
      expect(run.effectiveConfig).toMatchObject({ workMode, modelToolScope: names });
    }
  } finally { await engine.close(); }
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);

it('ends a dedicated Actor turn paused at a checkpoint as interrupted after Host process death', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-cross-process-actor-recovery-'));
  let providerReady = false;
  let resumed = 0;
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { stream?: boolean };
    if (!providerReady && input.stream) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'context_length_exceeded: maximum context length exceeded' } }));
    } else if (!providerReady) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'summary', choices: [{ message: { role: 'assistant', content: 'Preserve the original Actor objective.' }, finish_reason: 'stop' }] }));
    } else { resumed += 1; finish(response, { content: 'Original Actor turn resumed.' }); }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture server');
  await mkdir(join(homeDir, '.kodax'), { recursive: true });
  await writeFile(join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'actor-loopback', model: 'fixture', customProviders: [{
    name: 'actor-loopback', protocol: 'openai', model: 'fixture', apiKeyEnv: 'KODAX_ACTOR_UNSET_KEY',
    contextWindow: 32768, maxOutputTokens: 1024, baseUrl: `http://127.0.0.1:${address.port}/v1`,
  }] }));
  const identity = { name: 'sdk-contract-test', instanceId: 'sdk-actor-recovery', instanceSecret: 'fixture-only-stable-client-secret-1234567890' };
  let host: FixtureHost | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    host = await startHost(homeDir);
    client = await connectV2(homeDir, host, identity);
    client.answerLeaseRequests(async () => 'fixture-only');
    const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['actor-loopback'] });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'code' });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access', workMode: 'agent' } });
    const turn = await client.call('actor.spawn', { requestId: createRequestId(), sessionId: session.id, taskName: 'expert',
      objective: 'Preserve this exact objective and continue after recovery.', capabilities: { tools: ['read'] }, leases: { credential: lease.id } });
    const paused = await waitUntil(async () => (await client!.call('run.list', { sessionId: session.id })).items
      .find(run => run.phase === 'recovering' && run.waiting !== undefined));
    const exited = once(host.child, 'exit'); host.child.kill('SIGKILL'); await exited;
    client.close(); client = undefined;
    providerReady = true;
    host = await startHost(homeDir);
    client = await connectV2(homeDir, host, identity);
    const detail = await client.call('actor.get', { sessionId: session.id, actorPath: turn.actorPath });
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]).toMatchObject({ turnId: turn.turnId, state: 'interrupted' });
    expect((await client.call('run.get', { runId: paused.id })).run).toMatchObject({ phase: 'interrupted', outcome: { status: 'interrupted' } });
    expect(resumed).toBe(0);
  } finally {
    client?.close(); await host?.close();
    await new Promise<void>(done => server.close(() => done()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);
