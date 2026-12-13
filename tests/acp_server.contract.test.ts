import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { expect, it, vi } from 'vitest';
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type RequestPermissionRequest, type SessionNotification } from '@agentclientprotocol/sdk';
import { KodaXBaseProvider, KodaXProviderError, OAuthCredentialError, registerModelProvider, clearRuntimeModelProviders, type KodaXMessage, type KodaXStreamResult,
  type KodaXToolDefinition, type KodaXReasoningRequest } from '@kodax-ai/llm';
import { FileSessionStorage } from '@kodax-ai/host/headless';
import { createKodaXRuntime } from "./runtime-fixture.js";
import { connectTestHost } from './repl-v2-host.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

const launcher = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<KodaXHostClient<'local'>>>() }));
vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: launcher.ensure }));
import { KodaXAcpServer } from '../src/acp_server.js';

async function serveRuntime(runtime: Awaited<ReturnType<typeof createKodaXRuntime>>, homeDir: string) {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Cannot lock isolated ACP Host');
  const endpoint = process.platform === 'win32' ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-acp-contract-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  return { paths, host };
}

it('delivers complete plan approval and preserves Host mode and effort across ACP prompts', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-acp-contract-'));
  const plan = `Plan\n${'完整实施和验证步骤。'.repeat(3000)}\nEND OF PLAN`;
  let firstTurn = true;
  let firstProviderInput = '';
  const reasoningRequests: (boolean | KodaXReasoningRequest | undefined)[] = [];
  class Provider extends KodaXBaseProvider {
    readonly name = 'acp-contract';
    readonly supportsThinking = true;
    protected readonly config = { apiKeyEnv: 'KODAX_ACP_CONTRACT_KEY', model: 'fixture', supportsThinking: true };
    async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], _system: string,
      reasoning?: boolean | KodaXReasoningRequest): Promise<KodaXStreamResult> {
      if (_tools.some(tool => tool.name === 'memory_reflect')) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      }
      reasoningRequests.push(reasoning);
      if (firstTurn) {
        firstProviderInput = JSON.stringify(_messages);
        firstTurn = false;
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'plan', name: 'exit_plan_mode', input: { plan } }], stopReason: 'tool_use' };
      }
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_ACP_CONTRACT_KEY', 'fixture');
  registerModelProvider('acp-contract', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'acp-contract' });
  const { paths, host } = await serveRuntime(runtime, homeDir);
  const other = await connectTestHost(host, paths);
  launcher.ensure.mockResolvedValue(await connectTestHost(host, paths));
  const cliInstructions = 'Follow the editor’s formatting conventions.';
  const sessionInstructions = 'Prefer descriptive names. '.repeat(400);
  const server = new KodaXAcpServer({ homeDir, provider: 'acp-contract', permissionMode: 'plan', planModeEffort: 'medium',
    appendSystemPrompt: cliInstructions, logLevel: 'off' });
  const requests = new TransformStream<Uint8Array, Uint8Array>();
  const responses = new TransformStream<Uint8Array, Uint8Array>();
  const approvals: RequestPermissionRequest[] = [];
  const updates: SessionNotification[] = [];
  let planEffort: string | undefined;
  // The Host picks the Session's id; this Host has only the one ACP made.
  const hostSessionId = async (): Promise<string> => (await other.call('session.list', {})).items[0]!.id;
  const hostSettings = async () => (await other.call('session.settings.get', { sessionId: await hostSessionId() })).settings;
  const updateHostSettings = async (patch: Record<string, string | null>) => {
    await other.call('session.settings.update', { requestId: createRequestId(), sessionId: await hostSessionId(), patch });
  };
  server.attach(requests.readable, responses.writable);
  const acp = new ClientSideConnection(() => ({ sessionUpdate: async update => { updates.push(update); },
    requestPermission: async request => {
      approvals.push(request);
      const observation = await other.observeSession(await hostSessionId(), { onView: view => { planEffort = view.settings.effort; } });
      observation.close();
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    },
  }), ndJsonStream(requests.writable, responses.readable));
  try {
    const { agentCapabilities } = await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    expect(agentCapabilities).toMatchObject({ loadSession: true, mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { resume: {}, list: {} }, _meta: { kodax: { systemPrompt: { append: true } } } });
    const session = await acp.newSession({ cwd: homeDir, mcpServers: [],
      _meta: { kodax: { systemPrompt: { append: sessionInstructions } } } });
    expect((await other.call('session.policy.get', { sessionId: session.sessionId })).policy.prompt?.context).toEqual([
      { key: 'acp-cli-instructions', kind: 'rule', text: cliInstructions },
      { key: 'acp-session-instructions', kind: 'rule', text: sessionInstructions },
    ]);
    expect((await other.call('session.get', { sessionId: session.sessionId })).session.id).toBe(session.sessionId);
    const reopened = { sessionId: session.sessionId, cwd: homeDir, mcpServers: [] };
    for (const state of [session, await acp.loadSession(reopened), await acp.unstable_resumeSession(reopened)]) {
      expect(state).toMatchObject({
        modes: { currentModeId: 'plan' },
        models: { currentModelId: 'acp-contract/fixture', availableModels: expect.arrayContaining([
          { modelId: 'acp-contract/fixture', name: expect.any(String) },
        ]) },
        configOptions: [
          { id: 'mode', type: 'select', category: 'mode', currentValue: 'plan' },
          { id: 'model', category: 'model', currentValue: 'acp-contract/fixture' },
          { id: 'thought_level', category: 'thought_level', currentValue: 'auto' },
        ],
      });
    }
    expect(updates.some(({ update }) => update.sessionUpdate.endsWith('_chunk'))).toBe(false);
    await expect(acp.unstable_resumeSession({ ...reopened, sessionId: 'missing' })).rejects.toMatchObject({ code: -32002 });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Prepare plan.' }] });
    expect(firstProviderInput).toContain(cliInstructions);
    expect(firstProviderInput).toContain(sessionInstructions.trim());
    expect(approvals[0]?.toolCall.rawInput).toEqual({ plan });
    expect(approvals[0]?.toolCall.content).toContainEqual({ type: 'content', content: { type: 'text', text: plan } });
    expect(planEffort).toBe('medium');
    expect(reasoningRequests[0]).toMatchObject({ effort: 'medium' });
    expect(await hostSettings()).toMatchObject({ permissionMode: 'accept-edits' });
    expect(updates).toContainEqual({ sessionId: session.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' } });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Continue.' }] });
    expect(await hostSettings()).toMatchObject({ permissionMode: 'accept-edits' });
    expect(reasoningRequests.at(-1)).not.toMatchObject({ effort: 'medium' });
    await acp.setSessionMode({ sessionId: session.sessionId, modeId: 'plan' });
    await updateHostSettings({ effort: 'high' });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Respect explicit effort.' }] });
    expect(reasoningRequests.at(-1)).toMatchObject({ effort: 'high' });
    await updateHostSettings({ effort: null });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Use plan default again.' }] });
    expect(reasoningRequests.at(-1)).toMatchObject({ effort: 'medium' });
    await updateHostSettings({ planModeEffort: null });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Clear plan default.' }] });
    expect(reasoningRequests.at(-1)).not.toMatchObject({ effort: 'medium' });
    await updateHostSettings({ permissionMode: 'full-access', effort: 'none' });
    await acp.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Continue with shared settings.' }] });
    expect(await hostSettings()).toMatchObject({ permissionMode: 'full-access', effort: 'none' });
    expect(updates.filter(({ update }) => update.sessionUpdate === 'config_option_update').at(-1)?.update).toMatchObject({
      configOptions: [{ currentValue: 'full-access' }, { currentValue: 'acp-contract/fixture' }, { currentValue: 'off' }],
    });
    expect(updates).toContainEqual({ sessionId: session.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'full-access' } });
  } finally {
    await server.dispose(); await other.close(); await host.close(); await runtime.close();
    clearRuntimeModelProviders(); vi.unstubAllEnvs(); launcher.ensure.mockReset();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

it('reports Host run limits and actionable provider failures on the ACP wire', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-acp-outcome-'));
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  const key = 'KODAX_ACP_OUTCOME_KEY';
  const provider = 'acp-outcome';
  let failure: Error | undefined;
  let callTool = false;
  class Provider extends KodaXBaseProvider {
    readonly name = provider;
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: key, model: 'fixture', supportsThinking: false };
    async stream(): Promise<KodaXStreamResult> {
      this.getApiKey();
      if (failure) throw failure;
      if (callTool) return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
        toolBlocks: [{ type: 'tool_use', id: 'list', name: 'glob', input: { pattern: '*.ts' } }],
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } };
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [] };
    }
  }
  const unregister = registerModelProvider(provider, () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: provider });
  const { paths, host } = await serveRuntime(runtime, homeDir);
  const owner = await connectTestHost(host, paths);
  launcher.ensure.mockResolvedValue(owner);
  const server = new KodaXAcpServer({ homeDir, provider, permissionMode: 'full-access', logLevel: 'off' });
  const requests = new TransformStream<Uint8Array, Uint8Array>();
  const responses = new TransformStream<Uint8Array, Uint8Array>();
  server.attach(requests.readable, responses.writable);
  const acp = new ClientSideConnection(() => ({ sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) }), ndJsonStream(requests.writable, responses.readable));
  try {
    await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    const prompt = async (budget?: { maxIter?: number; maxTokens?: number; maxDurationMs?: number }) => {
      const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
      if (budget) {
        await owner.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { toolMode: 'direct' } });
        await owner.call('session.policy.update', { requestId: createRequestId(), sessionId, policy: { budget } });
      }
      return acp.prompt({ sessionId, prompt: [{ type: 'text', text: 'Say hello.' }] });
    };
    vi.stubEnv(key, 'offline-acp-key');
    callTool = true;
    await expect(prompt({ maxTokens: 5 })).resolves.toMatchObject({ stopReason: 'max_tokens' });
    await expect(prompt({ maxIter: 1 })).resolves.toMatchObject({ stopReason: 'max_turn_requests' });
    await expect(prompt({ maxDurationMs: 1 })).rejects.toMatchObject({ code: -32603, data: { code: 'time_limit' } });
    callTool = false;
    vi.stubEnv(key, '');
    await expect(prompt()).rejects.toMatchObject({ code: -32000, data: { code: 'credential_unavailable' } });
    vi.stubEnv(key, 'offline-acp-key');
    failure = new OAuthCredentialError('reauthentication_required');
    await expect(prompt()).rejects.toMatchObject({ code: -32000, data: { code: 'credential_unavailable' } });
    for (const [httpStatus, rpcCode, code] of [[401, -32000, 'authentication_failed'], [403, -32603, 'upstream_client_error'],
      [429, -32603, 'rate_limited'], [503, -32603, 'upstream_server_error']] as const) {
      failure = new KodaXProviderError('Provider declined this request.', provider, {
        httpStatus, requestId: 'req_fixture', retryable: false, ...(httpStatus === 429 ? { retryAfterMs: 12 } : {}),
      });
      await expect(prompt()).rejects.toMatchObject({ code: rpcCode, data: { details: expect.stringContaining('Provider declined'),
        code, httpStatus, stage: expect.any(String), kind: expect.any(String), providerRequestId: 'req_fixture',
        ...(httpStatus === 429 ? { retryAfterMs: 12 } : {}) } });
    }
    failure = new KodaXProviderError('Invalid request format.', provider, { failureCode: 'request_build_failed' });
    await expect(prompt()).rejects.toMatchObject({ code: -32602, data: { code: 'request_build_failed' } });
  } finally {
    await server.dispose(); await host.close(); await runtime.close(); unregister();
    vi.unstubAllEnvs(); launcher.ensure.mockReset();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

it('replays saved pages in order across Host restarts, bounds tool output and resumes silently', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-acp-replay-'));
  const configHome = path.join(homeDir, '.kodax');
  vi.stubEnv('KODAX_HOME', configHome);
  const sessionId = 'saved-conversation';
  const questions = Array.from({ length: 205 }, (_, i) => `Previous message ${i}`);
  const toolInput = { path: 'x'.repeat(16_000) };
  const output = '猫'.repeat(50_000);
  const messages: KodaXMessage[] = [
    ...questions.map(content => ({ role: 'user' as const, content })),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'expired', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'expired', content: 'Retained preview',
      metadata: { truncated: true, outputPath: path.join(homeDir, 'expired-output.txt') } }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'Check the file.' },
      { type: 'tool_use', id: 'probe', name: 'read', input: toolInput }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'probe', content: output, is_error: true }] },
    { role: 'assistant', content: 'Finished.' },
  ];
  const storage = new FileSessionStorage({ configHome, sessionsDir: path.join(configHome, 'sessions') });
  let lostDraft = '';
  try {
    await storage.save(sessionId, { title: 'Saved conversation', gitRoot: homeDir, messages });
    for (const restart of [false, true]) {
      const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
      const { paths, host } = await serveRuntime(runtime, homeDir);
      launcher.ensure.mockResolvedValue(await connectTestHost(host, paths));
      const server = new KodaXAcpServer({ homeDir, logLevel: 'off' });
      const requests = new TransformStream<Uint8Array, Uint8Array>();
      const responses = new TransformStream<Uint8Array, Uint8Array>();
      server.attach(requests.readable, responses.writable);
      const updates: SessionNotification['update'][] = [];
      const acp = new ClientSideConnection(() => ({ sessionUpdate: async ({ update }) => { updates.push(update); },
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) }), ndJsonStream(requests.writable, responses.readable));
      try {
        await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const params = { sessionId, cwd: homeDir, mcpServers: [] };
        if (!restart) lostDraft = (await acp.newSession({ cwd: homeDir, mcpServers: [] })).sessionId;
        else await expect(acp.loadSession({ ...params, sessionId: lostDraft })).rejects.toMatchObject({ code: -32002 });
        await acp.unstable_resumeSession({ sessionId, cwd: homeDir });
        expect(updates.filter(update => update.sessionUpdate.endsWith('_chunk'))).toHaveLength(0);
        await acp.loadSession(params);
        expect(updates.flatMap(update => update.sessionUpdate === 'user_message_chunk' && update.content.type === 'text'
          ? [update.content.text] : [])).toEqual(questions);
        expect(updates.filter(update => update.sessionUpdate.endsWith('_chunk') || update.sessionUpdate.startsWith('tool_call'))
          .slice(-4)).toMatchObject([
          { sessionUpdate: 'agent_thought_chunk', content: { text: 'Check the file.' } },
          { sessionUpdate: 'tool_call', toolCallId: 'probe', kind: 'read', rawInput: toolInput },
          { sessionUpdate: 'tool_call_update', toolCallId: 'probe', status: 'failed' },
          { sessionUpdate: 'agent_message_chunk', content: { text: 'Finished.' } },
        ]);
        expect(updates).toContainEqual(expect.objectContaining({
          sessionUpdate: 'tool_call_update', toolCallId: 'expired', rawOutput: 'Retained preview\n[Truncated]',
        }));
        const tool = updates.filter(update => update.sessionUpdate === 'tool_call_update').find(update => update.toolCallId === 'probe');
        expect(typeof tool?.rawOutput).toBe('string');
        const replayed = String(tool?.rawOutput);
        expect(replayed).toContain('猫'.repeat(3000));
        expect(Buffer.byteLength(replayed)).toBeLessThanOrEqual(64 * 1024);
      } finally { await server.dispose(); await host.close(); await runtime.close(); }
    }
  } finally {
    launcher.ensure.mockReset(); vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
