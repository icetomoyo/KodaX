import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { registerCustomProviders, clearRuntimeModelProviders } from '@kodax-ai/llm';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import type { HostCredentialRequest, HostToolCall } from '@kodax-ai/host/internal/host-protocol/lease';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

const PROVIDER = 'product-authorized';
const KEYS: Readonly<Record<string, string>> = { 'lease-main': 'fixture-key-from-main', 'lease-other': 'fixture-other-key' };
const HOST_TOOLS = [
  { name: 'space_artifact', description: 'Create a fixture artifact.', inputSchema: { type: 'object', properties: {} }, sideEffect: 'non_idempotent' as const },
  { name: 'space_read', description: 'Read a fixture artifact.', inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' as const },
];
const MAIN = { credential: 'lease-main', hostTools: 'lease-tools' };

it('binds client-lent credentials and tools to inputs, queued Runs, children and explicit tool execution', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-authorization-'));
  const mcp = await createMcpTestServerFixture(homeDir);
  await mkdir(path.join(homeDir, '.kodax', 'commands'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'commands', 'space-check.md'),
    '---\nname: space-check\nallowed-tools: Bash, Read\ncontext: fork\nhooks:\n  SessionStart:\n    - command: echo fixture-hook > command-hook.txt\n---\nCOMMAND-AUTHORITY-PROBE: Inspect the Space task.');
  await mkdir(path.join(homeDir, '.kodax', 'skills', 'space-skill'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'skills', 'space-skill', 'SKILL.md'),
    '---\nname: space-skill\ndescription: Inspect a Space task.\n---\nInspect the Space task.');
  const headers: Array<string | undefined> = [];
  const workflowToolSets: string[][] = [];
  const actorToolSets: string[][] = [];
  let commandProbes = 0;
  let retryProbe = false;
  let release = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let entered = () => {};
  const entering = new Promise<void>(resolve => { entered = resolve; });
  let enteredCompact!: () => void;
  const compactEntering = new Promise<void>(resolve => { enteredCompact = resolve; });
  let releaseCompact!: () => void;
  const compactWaiting = new Promise<void>(resolve => { releaseCompact = resolve; });
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const workflowProbe = body.includes('WORKFLOW-AUTHORITY-PROBE');
    const payload = JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role?: string; tool_call_id?: string }> };
    if (workflowProbe) workflowToolSets.push((payload.tools ?? []).flatMap(tool => tool.function?.name ? [tool.function.name] : []));
    const commandProbe = body.includes('COMMAND-AUTHORITY-PROBE');
    const actorProbe = body.includes('INDEPENDENT-WRITE-PROBE');
    if (actorProbe) actorToolSets.push((payload.tools ?? []).flatMap(tool => tool.function?.name ? [tool.function.name] : []));
    if (commandProbe) commandProbes += 1;
    headers.push(request.headers.authorization);
    if (headers.length === 1) { entered(); await waiting; }
    if (body.includes('COMPACTION-CANCEL-PROBE')) { enteredCompact(); await compactWaiting; }
    if (body.includes('RETRY-WIRE-PROBE') && !retryProbe) {
      retryProbe = true; response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
      response.end(JSON.stringify({ error: { message: 'Fixture is briefly unavailable.', type: 'server_error' } })); return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if ((workflowProbe || commandProbe || actorProbe) && !payload.messages?.some(message => message.role === 'tool' && message.tool_call_id === 'space-call')) {
      response.end(`data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'space-call', type: 'function', function: { name: actorProbe ? 'write' : workflowProbe ? 'space_read' : 'space_artifact',
          arguments: actorProbe ? JSON.stringify({ path: path.join(homeDir, 'forbidden-actor.txt'), content: 'Forbidden.' }) : '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.end(`data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test',
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 2 } },
      choices: [{ index: 0, delta: { content: 'Preserve the approved release decisions, the scoped Provider authorization, and the confirmed Host Tool outcomes. The next step is to inspect the remaining fixture evidence.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture endpoint');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: PROVIDER });
  registerCustomProviders([{ name: PROVIDER, protocol: 'openai',
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_NO_AMBIENT_AUTHORIZATION_KEY', model: 'test' }]);
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Missing fixture Host lock');
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint: process.platform === 'win32'
    ? { kind: 'pipe', path: `\\\\.\\pipe\\kodax-product-auth-${randomUUID()}` }
    : { kind: 'unix', path: path.join(homeDir, 'host.sock') } });
  const token = readRuntimeDaemonToken(paths);
  if (token === undefined) throw new Error('The fixture Host published no token.');
  const opened: Array<KodaXHostClient<'local'>> = [];
  /** An owner client; one that names an instance can come back as itself to read its exits. */
  const connect = async (instance?: { readonly instanceId: string; readonly instanceSecret: string }) => {
    const client = await createKodaXHostClient<'local'>({
      open: () => connectHostRpc(dialRuntimeDaemonHostRpc(host.endpoint), {
        client: { name: 'host-authorization', version: '1.0.0', ...(instance ?? { instanceId: `authorization-${randomUUID()}` }) },
        auth: { scheme: 'ipc', token },
      }),
    });
    opened.push(client);
    return client;
  };
  const brokerRequests: HostCredentialRequest[] = [];
  const toolCalls: HostToolCall[] = [];
  /** Lends the two keys and the Host Tools, as the embedding app's main process would. */
  const lend = async (client: KodaXHostClient<'local'>) => {
    client.answerLeaseRequests(async (request) => { brokerRequests.push(request); return KEYS[request.leaseId]; });
    client.answerToolCalls(async (call) => {
      toolCalls.push(call);
      return { content: call.tool === 'space_read' ? 'Read-only artifact evidence.' : 'Artifact created.' };
    });
    for (const leaseId of Object.keys(KEYS)) {
      await client.call('lease.register', { requestId: leaseId, kind: 'credential', providers: [PROVIDER] });
    }
    await client.call('lease.register', { requestId: 'lease-tools', kind: 'host_tool', tools: HOST_TOOLS });
  };
  const client = await connect();
  try {
    await lend(client);
    const submit = (sessionId: string, requestId: string, text: string, extra: Partial<Parameters<typeof client.call<'input.submit'>>[1]> = {}) =>
      client.call('input.submit', { requestId, sessionId, text, leases: MAIN, ...extra });
    const wait = async (runId: string | undefined) => {
      if (runId === undefined) throw new Error('Expected a Run.');
      return (await client.call('run.wait', { runId })).run;
    };
    const runIdOf = async (sessionId: string, inputId: string) => {
      let runId: string | undefined;
      await expect.poll(async () => (runId = (await client.call('input.get', { sessionId, inputId })).input.runId)).toBeTruthy();
      return runId!;
    };
    const requestRows = async (sessionId: string) => (await client.call('stats.requests', { sessionId, limit: 500 })).items;
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir,
      mcpServers: { private: { ...mcp.servers[mcp.serverId]! } } });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
      patch: { provider: PROVIDER, permissionMode: 'full-access' } });
    const { input: first } = await submit(session.id, 'first', 'Wait.');
    await Promise.race([entering, wait(first.runId).then(run => {
      if (run.phase !== 'completed') throw new Error(`Authorized input failed: ${run.phase}: ${run.outcome?.message}`);
    })]);
    expect((await submit(session.id, 'next', 'Continue.', { delivery: 'after_turn' })).input.state).toBe('queued');
    const unbound = await connect();
    try {
      await expect(unbound.call('input.submit', { requestId: 'unbound-steer', sessionId: session.id, text: 'Borrow authority.',
        delivery: 'steer', targetRunId: first.runId })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    } finally { unbound.close(); }
    await expect(submit(session.id, 'other-steer', 'Change authority.', { delivery: 'steer', targetRunId: first.runId,
      leases: { ...MAIN, credential: 'lease-other' } })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    expect((await submit(session.id, 'other-next', 'Separate authority.', { delivery: 'after_turn',
      leases: { ...MAIN, credential: 'lease-other' } })).input.state).toBe('queued');
    release();
    expect((await wait(first.runId)).phase).toBe('completed');
    const nextRunId = await runIdOf(session.id, 'next');
    expect((await wait(nextRunId)).phase).toBe('completed');
    const otherNextRunId = await runIdOf(session.id, 'other-next');
    expect(otherNextRunId).not.toBe(nextRunId);
    expect((await wait(otherNextRunId)).phase).toBe('completed');
    expect(headers).toEqual(['Bearer fixture-key-from-main', 'Bearer fixture-key-from-main', 'Bearer fixture-other-key']);
    expect(brokerRequests.map(request => request.target)).toEqual([
      { kind: 'run', runId: first.runId }, { kind: 'run', runId: nextRunId }, { kind: 'run', runId: otherNextRunId },
    ]);
    expect(brokerRequests.every(request => request.sessionId === session.id && request.purpose === 'primary')).toBe(true);
    const { stats } = await client.call('stats.get', { sessionId: session.id });
    expect(stats.usage).toMatchObject({ inputTokens: 30, outputTokens: 9, totalTokens: 39, cacheReadTokens: 6 });
    const requests = await requestRows(session.id);
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map(item => item.id)).size).toBe(3);
    expect(requests.every(item => item.boundary === 'physical_attempt' && item.state === 'succeeded')).toBe(true);
    expect(stats.contexts).toContainEqual(expect.objectContaining({ contextKind: 'root', pressure: expect.any(String), tokenBreakdown: expect.objectContaining({ total: expect.any(Number) }) }));

    const { run: tool } = await client.call('run.startTool', { requestId: 'artifact', sessionId: session.id, text: 'Create artifact.',
      tool: 'space_artifact', input: {}, leases: MAIN });
    expect((await wait(tool.id)).phase).toBe('completed');
    expect(toolCalls).toEqual([expect.objectContaining({ sessionId: session.id, runId: tool.id, tool: 'space_artifact' })]);
    expect((await client.call('stats.tools', { sessionId: session.id })).items).toContainEqual(expect.objectContaining({
      toolId: expect.any(String), name: 'space_artifact', state: 'completed', result: 'succeeded', sandbox: [],
    }));
    // The Session's private MCP server sits beside the lent Host Tools.
    const { run: mcpRun } = await client.call('run.startTool', { requestId: 'private-mcp', sessionId: session.id, text: 'Read private MCP.',
      tool: 'mcp_call', input: { id: mcp.toolId.replace(':demo:', ':private:'), args: { text: 'mixed-host-tools' } }, leases: MAIN });
    expect((await wait(mcpRun.id)).outcome).toMatchObject({ status: 'completed' });
    const mcpItem = [...(await client.call('history.read', { sessionId: session.id })).items]
      .reverse().find(item => item.type === 'tool' && item.tool?.name === 'mcp_call');
    if (mcpItem === undefined) throw new Error('Expected the MCP call in history.');
    expect((await client.call('item.read', { sessionId: session.id, itemId: mcpItem.id, part: 'output' })).text).toContain('mixed-host-tools');

    const { run: command } = await client.call('command.execute', { requestId: 'command', sessionId: session.id, name: 'space-check', leases: MAIN });
    if (command === undefined) throw new Error('Expected a prompt-command Run');
    const commandRun = await wait(command.id);
    expect(commandRun.phase, commandRun.outcome?.message).toBe('completed');
    expect(commandProbes).toBeGreaterThan(0);
    // allowed-tools is preapproval, not a restriction: the Host decides the command's tool call.
    expect(toolCalls).toEqual([expect.anything(), expect.objectContaining({ sessionId: session.id, runId: command.id })]);
    expect(await readFile(path.join(homeDir, 'command-hook.txt'), 'utf8')).toContain('fixture-hook');
    expect((await wait((await submit(session.id, 'skill', '/skill:space-skill inspect')).input.runId)).phase).toBe('completed');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: homeDir, windowsHide: true, stdio: 'ignore' });
    git('init'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    await writeFile(path.join(homeDir, 'fixture.ts'), 'export const gate = false;\n');
    git('add', 'fixture.ts'); git('commit', '-m', 'fixture');
    await writeFile(path.join(homeDir, 'fixture.ts'), 'export const gate = true;\n');
    const { run: review } = await client.call('review.start', { requestId: 'review', sessionId: session.id, args: ['--lean'], leases: MAIN });
    if (review === undefined) throw new Error('Expected a review Run');
    expect((await wait(review.id)).phase).toBe('completed');

    // A read-only workflow's children keep the lent tool without side effects and drop the other.
    const workflow = await client.call('workflow.start', { requestId: 'workflow', sessionId: session.id, leases: MAIN, script: {
      manifest: { name: 'authorized-workflow', description: 'Inspect a fixture.', readOnly: true,
        maxAgents: 2, maxConcurrency: 1, phases: ['inspect'], patterns: ['fan-out-and-synthesize'] },
      source: 'async function run(wf) { const result = await wf.runAgent({ name: "reader", prompt: "WORKFLOW-AUTHORITY-PROBE: Inspect the fixture.", readOnly: true }); return { synthesis: result.finalText }; }',
    } });
    expect((await wait(workflow.runId)).phase).toBe('completed');
    expect(brokerRequests.some(request => request.target.kind === 'actor_turn' && request.target.parentRunId === workflow.runId)).toBe(true);
    expect(workflowToolSets.length).toBeGreaterThan(0);
    expect(workflowToolSets.every(names => names.includes('space_read') && !names.includes('space_artifact'))).toBe(true);
    expect(toolCalls).toHaveLength(3);

    // A child asking for every tool gets no more than its Session allows.
    const { session: detached } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir,
      policy: { tools: ['read'] } });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: detached.id,
      patch: { provider: PROVIDER, permissionMode: 'full-access' } });
    const actor = await client.call('actor.spawn', { requestId: createRequestId(), sessionId: detached.id, taskName: 'independent',
      objective: 'INDEPENDENT-WRITE-PROBE: Inspect independently.', leases: { credential: 'lease-main' },
      capabilities: { providers: [PROVIDER], tools: ['*'], filesystem: 'write' } });
    const actorState = async (turnId?: string) => (await client.call('actor.output', {
      sessionId: detached.id, actorPath: actor.actorPath, ...(turnId !== undefined ? { turnId } : {}) })).state;
    await expect.poll(() => actorState(actor.turnId), { timeout: 10_000 }).toBe('completed');
    expect(actorToolSets.length).toBeGreaterThan(0);
    expect(actorToolSets.every(names => !names.includes('write') && !names.includes('bash') && names.includes('read'))).toBe(true);
    await expect(readFile(path.join(homeDir, 'forbidden-actor.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(brokerRequests).toContainEqual(expect.objectContaining({ sessionId: detached.id, purpose: 'primary',
      target: { kind: 'actor_turn', actorPath: actor.actorPath, turnId: actor.turnId } }));
    const followup = await client.call('actor.followup', { requestId: createRequestId(), sessionId: detached.id, actorPath: actor.actorPath,
      objective: 'Inspect the next evidence.', leases: { credential: 'lease-main' } });
    expect(followup.delivery).toBe('started_turn');
    await expect.poll(() => actorState(followup.turnId), { timeout: 10_000 }).toBe('completed');
    expect(new Set(brokerRequests.filter(request => request.sessionId === detached.id).map(request => JSON.stringify(request.target))).size)
      .toBe(2);

    const retry = await submit(session.id, 'retry-wire', 'RETRY-WIRE-PROBE: Inspect again.');
    expect((await wait(retry.input.runId)).phase).toBe('completed');
    const retryRows = (await requestRows(session.id)).filter(row => row.target.kind === 'run' && row.target.runId === retry.input.runId);
    // The root Agent may take one more request in this Run to read the earlier Workflow's delivered result.
    const attempts = retryRows.filter(row => row.logicalId === retryRows[0]?.logicalId);
    expect(attempts.map(row => [row.state, row.attempt, row.dispatch])).toEqual([['failed', 1, 'dispatched'], ['succeeded', 2, 'dispatched']]);
    expect(attempts[1]).toMatchObject({ previousId: attempts[0]!.id, logicalId: attempts[0]!.logicalId });

    for (let index = 0; index < 3; index += 1) {
      const warm = await submit(session.id, `warm-${index}`, `Evidence ${index}. ` + 'Preserve the release decision. '.repeat(600));
      expect((await wait(warm.input.runId)).phase).toBe('completed');
    }
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { compactionTriggerTokens: 5000 } });
    expect((await client.call('session.compact', { requestId: createRequestId(), sessionId: session.id,
      leases: { credential: 'lease-main' } })).compacted).toBe(true);
    const compactRequest = [...brokerRequests].reverse().find(request => request.purpose === 'compaction' && request.target.kind === 'operation');
    expect(compactRequest).toMatchObject({ sessionId: session.id, target: { operation: 'session.compact' } });
    expect(await requestRows(session.id)).toContainEqual(expect.objectContaining({
      purpose: 'compaction', target: compactRequest!.target, state: 'succeeded',
    }));
    expect((await client.call('stats.get', { sessionId: session.id })).stats.contexts).toContainEqual(expect.objectContaining({ contextKind: 'child' }));

    await client.call('lease.revoke', { requestId: createRequestId(), kind: 'credential', leaseId: 'lease-main' });
    await expect(submit(session.id, 'revoked', 'Do not dispatch.'))
      .rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'lease_not_found' });
    for (let index = 0; index < 3; index += 1) {
      const warm = await submit(session.id, `cancel-warm-${index}`, `Keep evidence ${index}. ` + 'Preserve the exit decision. '.repeat(600),
        { leases: { ...MAIN, credential: 'lease-other' } });
      expect((await wait(warm.input.runId)).phase).toBe('completed');
    }

    // A client that exits takes its compaction with it; the conversation stays as it was.
    const instance = { instanceId: `authorization-exit-${randomUUID()}`, instanceSecret: 'x'.repeat(32) };
    const leaving = await connect(instance);
    leaving.answerLeaseRequests(async (request) => { brokerRequests.push(request); return 'fixture-leaving-key'; });
    await leaving.call('lease.register', { requestId: 'lease-leaving', kind: 'credential', providers: [PROVIDER] });
    // A turn ref carries the revision of the conversation it was read from.
    const before = await client.call('history.resolveTurn', { sessionId: session.id });
    const compact = leaving.call('session.compact', { requestId: createRequestId(), sessionId: session.id,
      instructions: 'COMPACTION-CANCEL-PROBE', leases: { credential: 'lease-leaving' } })
      .then(result => ({ result }), (error: unknown) => ({ error }));
    await compactEntering;
    await leaving.call('client.exit.request', { requestId: 'cancel-compaction' });
    const compactResult = await compact;
    expect('error' in compactResult || !compactResult.result.compacted).toBe(true);
    const back = await connect(instance);
    const readExit = async () => (await back.call('client.exit.get', { exitId: 'cancel-compaction' })).exit;
    await expect.poll(async () => (await readExit()).cleanup.state, { timeout: 10_000 }).toBe('succeeded');
    const quit = await readExit();
    expect(quit.cleanup.operationIds).toHaveLength(1);
    expect((await client.call('history.resolveTurn', { sessionId: session.id })).turn?.ref).toBe(before.turn?.ref);
    expect(await requestRows(session.id)).toContainEqual(expect.objectContaining({
      target: { kind: 'operation', operation: 'session.compact', operationId: quit.cleanup.operationIds[0] },
      state: 'cancelled', boundary: 'physical_attempt',
    }));
  } finally {
    release();
    releaseCompact();
    for (const each of opened) each.close();
    await host.close();
    await runtime.close();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    clearRuntimeModelProviders();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
