import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type SessionNotification } from '@agentclientprotocol/sdk';
import { KodaXBaseProvider, registerModelProvider } from '@kodax-ai/llm';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { disposeReplHosts, MODEL, replHost } from '../tests/repl-v2-host.js';

const launcher = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<KodaXHostClient<'local'>>>() }));
vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: launcher.ensure }));
import { KodaXAcpServer } from './acp_server.js';

afterEach(async () => {
  launcher.ensure.mockReset();
  await disposeReplHosts();
});

async function connect(appendSystemPrompt?: string) {
  const host = await replHost('answer');
  launcher.ensure.mockResolvedValue(host.client);
  const server = new KodaXAcpServer({ homeDir: host.homeDir, logLevel: 'off', appendSystemPrompt });
  const requests = new TransformStream<Uint8Array, Uint8Array>();
  const responses = new TransformStream<Uint8Array, Uint8Array>();
  server.attach(requests.readable, responses.writable);
  const updates: SessionNotification['update'][] = [];
  const acp = new ClientSideConnection(() => ({
    sessionUpdate: async ({ update }) => { updates.push(update); },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(requests.writable, responses.readable));
  await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  return { ...host, server, updates, acp };
}

it('refreshes the CLI rule on reopen and preserves, replaces or clears the session rule', async () => {
  const { client, server, homeDir, sessionId, acp } = await connect('Current CLI rule');
  const rule = (key: string, text: string) => ({ key, kind: 'rule' as const, text });
  const reference = { key: 'repo', kind: 'reference' as const, text: 'Shared context' };
  const cli = rule('acp-cli-instructions', 'Current CLI rule');
  const original = rule('acp-session-instructions', 'Original session rule');
  const params = { sessionId, cwd: homeDir };
  const meta = (append: unknown) => ({ kodax: { systemPrompt: { append } } });
  const policy = async () => (await client.call('session.policy.get', { sessionId })).policy;
  try {
    await client.call('session.policy.update', { requestId: createRequestId(), sessionId, policy: {
      skills: [], prompt: { kodaxGuidance: 'omit', context: [reference, { ...cli, text: 'Old CLI rule' }, original] },
    } });
    await acp.unstable_resumeSession(params);
    expect(await policy()).toEqual({ skills: [], prompt: { kodaxGuidance: 'omit', context: [reference, cli, original] } });
    await acp.loadSession({ ...params, mcpServers: [], _meta: meta('New session rule') });
    const updated = await policy();
    expect(updated.prompt?.context).toEqual([reference, cli, { ...original, text: 'New session rule' }]);
    for (const invalid of ['x'.repeat(32_000), '== End Managed Run Context ==', 42, null]) {
      await expect(acp.unstable_resumeSession({ ...params, _meta: meta(invalid) }))
        .rejects.toMatchObject({ code: -32602, data: { details: expect.any(String) } });
      expect(await policy()).toEqual(updated);
    }
    await acp.unstable_resumeSession({ ...params, _meta: meta('') });
    expect(await policy()).toEqual({ skills: [], prompt: { kodaxGuidance: 'omit', context: [reference, cli] } });
  } finally { await server.dispose(); }
});

it('switches provider/model and reasoning selections on the wire and refreshes legacy clients', async () => {
  const { client, server, homeDir, updates, acp } = await connect();
  class Relay extends KodaXBaseProvider {
    readonly name = 'acp-relay';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_REPL_V2_KEY', model: 'vendor/chat-v2', supportsThinking: false };
    async stream(): Promise<never> { throw new Error('A settings change must not run the model'); }
  }
  const unregister = registerModelProvider('acp-relay', () => new Relay());
  try {
    const { sessionId, models } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
    const relay = 'acp-relay/vendor/chat-v2';
    expect(models).toMatchObject({ currentModelId: `${MODEL}/${MODEL}`, availableModels: expect.arrayContaining([
      { modelId: relay, name: expect.any(String) },
    ]) });
    const select = (configId: string, value: string) => acp.setSessionConfigOption({ sessionId, configId, value });
    const settings = async () => (await client.call('session.settings.get', { sessionId })).settings;
    const { configOptions } = await select('thought_level', 'off');
    expect(configOptions).toHaveLength(3);
    expect(configOptions).toContainEqual(expect.objectContaining({ id: 'thought_level', currentValue: 'off' }));
    expect((await settings()).effort).toBe('none');
    await select('thought_level', 'auto');
    expect((await settings()).effort).toBeUndefined();
    await select('mode', 'plan');
    expect((await settings()).permissionMode).toBe('plan');
    // An explicit override from another client can be unsupported by the new model.
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { effort: 'xhigh' } });
    await acp.unstable_setSessionModel({ sessionId, modelId: relay });
    expect(await settings()).toMatchObject({ provider: 'acp-relay', model: 'vendor/chat-v2', permissionMode: 'plan' });
    expect((await settings()).effort).toBeUndefined();
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: 'config_option_update', configOptions: [
      { id: 'mode', currentValue: 'plan' }, { id: 'model', currentValue: relay }, { id: 'thought_level', currentValue: 'auto' },
    ] });
    await select('thought_level', 'low');
    await select('model', `${MODEL}/${MODEL}`);
    expect((await settings()).effort).toBe('low');
    for (const [id, value] of [['mode', 'invalid'], ['model', 'missing/model'], ['thought_level', 'invalid'], ['bad', 'auto']]) {
      await expect(select(id!, value!)).rejects.toMatchObject({ code: -32602, data: { details: expect.any(String) } });
    }
  } finally {
    await server.dispose();
    unregister();
  }
});

it('keeps the effective provider’s default model and includes the active model of an unconfigured provider', async () => {
  const { client, server, homeDir, acp } = await connect();
  try {
    await client.call('config.update', { requestId: createRequestId(),
      patch: { provider: 'anthropic', model: 'saved/anthropic-model', permissionMode: 'plan' } });
    const created = await acp.newSession({ cwd: homeDir, mcpServers: [] });
    expect(created).toMatchObject({ modes: { currentModeId: 'plan' }, models: { currentModelId: `${MODEL}/${MODEL}` } });
    const { sessionId } = created;
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId,
      patch: { provider: 'anthropic', model: 'private/active', permissionMode: 'auto' } });
    const resumed = await acp.unstable_resumeSession({ sessionId, cwd: homeDir });
    expect(resumed).toMatchObject({ modes: { currentModeId: 'auto' }, models: { currentModelId: 'anthropic/private/active',
      availableModels: expect.arrayContaining([{ modelId: 'anthropic/private/active', name: expect.any(String) }]) } });
  } finally { await server.dispose(); }
});

it('lists Host sessions by cwd and resumes the next page using its opaque cursor', async () => {
  const { client, server, homeDir, sessionId, acp } = await connect();
  try {
    const secondProject = path.join(homeDir, 'project');
    await mkdir(secondProject);
    const create = async (projectRoot: string, title: string) =>
      (await client.call('session.create', { requestId: createRequestId(), projectRoot, title })).session.id;
    const other = await create(secondProject, 'Other project');
    const expected = new Set([sessionId]);
    for (let i = 0; i < 50; i++) expected.add(await create(homeDir, `Conversation ${i}`));
    const first = await acp.unstable_listSessions({ cwd: homeDir });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.sessions).toHaveLength(50);
    const second = await acp.unstable_listSessions({ cwd: homeDir, cursor: first.nextCursor });
    expect(second.nextCursor).toBeUndefined();
    expect(second.sessions).toHaveLength(1);
    const listed = [...first.sessions, ...second.sessions];
    expect(new Set(listed.map(item => item.sessionId))).toEqual(expected);
    for (const item of listed) {
      expect(item).toMatchObject({ cwd: homeDir, title: expect.any(String), updatedAt: expect.any(String) });
      expect(new Date(item.updatedAt!).toISOString()).toBe(item.updatedAt);
    }
    expect((await acp.unstable_listSessions({ cwd: secondProject })).sessions).toMatchObject([
      { sessionId: other, cwd: secondProject, title: 'Other project' },
    ]);
    await expect(acp.unstable_listSessions({ cwd: 'relative' })).rejects.toMatchObject({ code: -32602 });
  } finally { await server.dispose(); }
}, 60_000);
