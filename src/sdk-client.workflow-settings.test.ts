import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders } from '@kodax-ai/llm';
import type { KodaXProviderConfig, KodaXProviderStreamOptions, KodaXReasoningRequest, KodaXStreamResult, KodaXMessage, KodaXToolDefinition } from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type HostCredentialRequest, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

it('inherits Session model, MCP, credential scope and Plan policy in real Workflow children', async () => {
  const requests: Array<{ provider: string; model?: string; effort?: string; credential: string; credentialChild: boolean }> = [];
  const writeAttempts: string[] = [];
  const toolResults: string[] = [];
  const forbiddenWritePath = path.join(process.cwd(), `.workflow-plan-${randomUUID()}.txt`);
  class Provider extends KodaXBaseProvider {
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_WORKFLOW_SETTINGS_TEST', model: 'default-model', supportsThinking: false };
    constructor(readonly name: string) { super(); }
    async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], _system: string, _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
      requests.push({ provider: this.name, model: options?.modelOverride, effort: typeof _reasoning === 'object' ? _reasoning.effort : undefined, credential: this.getApiKey(), credentialChild: JSON.stringify(_messages).includes('CREDENTIAL-CHILD') });
      for (const message of _messages) {
        if (Array.isArray(message.content)) for (const block of message.content) {
          if (block.type === 'tool_result') toolResults.push(JSON.stringify(block.content));
        }
      }
      if (JSON.stringify(_messages).includes('MCP-CHILD') && !_messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === 'tool_result'))) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'private-mcp', name: 'mcp_call', input: { id: fixture.toolId.replace(':demo:', ':private:'), args: { text: 'workflow inheritance' } } }], stopReason: 'tool_use' };
      }
      if (JSON.stringify(_messages).includes('PLAN-WRITE') && !_messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === 'tool_result'))) {
        writeAttempts.push('write');
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'plan-write', name: 'write', input: { path: forbiddenWritePath, content: 'forbidden' } }], stopReason: 'tool_use' };
      }
      return { textBlocks: [{ type: 'text', text: 'The requested inspection is complete.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('workflow-default', () => new Provider('workflow-default'));
  registerModelProvider('workflow-session', () => new Provider('workflow-session'));
  vi.stubEnv('KODAX_WORKFLOW_SETTINGS_TEST', 'test-only');
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-workflow-settings-'));
  const fixture = await createMcpTestServerFixture(homeDir);
  // The engine runs the Workflows; the v2 Host over it is only how a client lends a key.
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'workflow-default' });
  let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir, mcpServers: { private: fixture.servers[fixture.serverId]! } });
    await runtime.sessions.updateSettings(session.id, { provider: 'workflow-session', model: 'session-model', effort: 'high', permissionMode: 'full-access' });
    const started = await runtime.workflows.start({ sessionId: session.id, projectRoot: homeDir, settingsDefaults: 'product', source: {
      kind: 'inline',
      manifest: { name: 'session-settings', description: 'Verify inherited settings.', readOnly: true, phases: ['investigate'], maxAgents: 2, maxConcurrency: 1, patterns: ['fan-out-and-synthesize'] },
      source: 'async function run(wf) { const result = await wf.runAgent({ name: "reader", prompt: "MCP-CHILD: Inspect the request with the private MCP tool.", readOnly: true }); return { synthesis: result.finalText }; }',
    } });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error(started.reason);
    await expect.poll(async () => (await runtime.workflows.get(started.runId))?.status, { timeout: 20_000 }).toBe('completed');
    // The Run that hosts a Workflow outlives the Workflow's own status, and the
    // next start needs an idle Session.
    await runtime.runs.await(started.runId);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.provider === 'workflow-session' && request.model === 'session-model')).toBe(true);
    expect(requests[0]?.effort).toBe('high');
    expect(toolResults.join('\n')).toContain('echo:workflow inheritance');

    // A key a v2 client lends to a Workflow reaches its children.
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
    if (!lock) throw new Error('Missing Workflow Host lock.');
    const endpointPath = process.platform === 'win32' ? `\\\\.\\pipe\\kodax-workflow-settings-${randomUUID()}` : path.join(homeDir, 'host.sock');
    host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint: { kind: process.platform === 'win32' ? 'pipe' : 'unix', path: endpointPath } });
    client = await connectTestHost(host, paths);
    const credentialRequests: HostCredentialRequest[] = [];
    client.answerLeaseRequests(async (request) => {
      credentialRequests.push(request);
      return 'workflow-fixture-credential';
    });
    const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['workflow-session'] });
    const before = requests.length;
    const bound = await client.call('workflow.start', { requestId: createRequestId(), sessionId: session.id,
      leases: { credential: lease.id },
      script: { manifest: { name: 'credential-workflow', description: 'Verify credential scope.', readOnly: true, maxAgents: 2, maxConcurrency: 1, phases: ['investigate'], patterns: ['fan-out-and-synthesize'] },
        source: 'async function run(wf) { const result = await wf.runAgent({ name: "reader", prompt: "CREDENTIAL-CHILD: Inspect the request.", readOnly: true }); return { synthesis: result.finalText }; }' },
    });
    const { run } = await client.call('run.wait', { runId: bound.runId });
    expect(run.outcome?.status, JSON.stringify(run)).toBe('completed');
    const childRequests = requests.slice(before).filter((request) => request.credentialChild);
    expect(childRequests.length).toBeGreaterThan(0);
    expect(childRequests.every((request) => request.credential === 'workflow-fixture-credential')).toBe(true);
    expect(credentialRequests).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: session.id, target: expect.objectContaining({ kind: 'actor_turn', parentRunId: bound.runId }) })]));
    await client.call('lease.revoke', { requestId: createRequestId(), kind: 'credential', leaseId: lease.id });

    await runtime.sessions.updateSettings(session.id, { permissionMode: 'plan' });
    const plan = await runtime.workflows.start({ sessionId: session.id, projectRoot: homeDir, settingsDefaults: 'product',
      source: { kind: 'inline', manifest: { name: 'plan-workflow', description: 'Verify Plan policy.', readOnly: false, maxAgents: 2, maxConcurrency: 1, phases: ['implement'], patterns: ['fan-out-and-synthesize'] },
        source: 'async function run(wf) { const result = await wf.runAgent({ name: "writer", prompt: "PLAN-WRITE: write the requested file.", readOnly: false }); return { synthesis: result.finalText }; }' },
    });
    if (plan.kind !== 'started') throw new Error(plan.reason);
    await runtime.runs.await(plan.runId);
    expect(writeAttempts.length).toBeGreaterThan(0);
    expect(toolResults.join('\n')).toContain('Plan mode');
    await expect(readFile(forbiddenWritePath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    client?.close();
    await host?.close();
    await runtime.close();
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(forbiddenWritePath, { force: true });
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
