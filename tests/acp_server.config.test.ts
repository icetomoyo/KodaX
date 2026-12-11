import { mkdir, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type SessionNotification } from '@agentclientprotocol/sdk';
import { KodaXBaseProvider, registerModelProvider } from '@kodax-ai/llm';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { disposeReplHosts, MODEL, replHost } from './repl-v2-host.js';

const launcher = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<KodaXHostClient<'local'>>>() }));
vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: launcher.ensure }));
import { KodaXAcpServer } from '../src/acp_server.js';

afterEach(async () => {
  launcher.ensure.mockReset();
  await disposeReplHosts();
});

async function connect(appendSystemPrompt?: string, fixed = false) {
  const host = await replHost('answer');
  return connectToHost(host, appendSystemPrompt, fixed ? host.homeDir : undefined);
}

async function connectToHost(host: Awaited<ReturnType<typeof replHost>>, appendSystemPrompt?: string, cwd?: string) {
  launcher.ensure.mockResolvedValue(host.client);
  const server = new KodaXAcpServer({ homeDir: host.homeDir, logLevel: 'off', appendSystemPrompt, cwd });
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
  const shared = await connect();
  const { client, server, homeDir, sessionId, acp } = shared;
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
    const fixed = await connectToHost(shared, undefined, secondProject);
    try {
      // Fifty newer sessions belong elsewhere. Filtering keeps the Host cursor even for an empty page.
      const hidden = await fixed.acp.unstable_listSessions({});
      expect(hidden.sessions).toEqual([]);
      expect(hidden.nextCursor).toEqual(expect.any(String));
      const visible = await fixed.acp.unstable_listSessions({ cursor: hidden.nextCursor });
      expect(visible.sessions).toMatchObject([{ sessionId: other, cwd: secondProject }]);
      expect(visible.nextCursor).toBeUndefined();
    } finally { await fixed.server.dispose(); }
    await expect(acp.unstable_listSessions({ cwd: 'relative' })).rejects.toMatchObject({ code: -32602 });
  } finally { await server.dispose(); }
}, 60_000);

it('scopes list, load and resume to the fixed working directory before replay or changes', async () => {
  const { client, server, homeDir, sessionId, acp, updates } = await connect('Fixed rule', true);
  try {
    const sibling = path.join(homeDir, 'other');
    await mkdir(sibling);
    const { session } = await client.call('session.create', { projectRoot: sibling, title: 'Other project', requestId: createRequestId() });
    const elsewhere = { cwd: homeDir, sessionId: session.id, mcpServers: [] };
    await expect(acp.loadSession(elsewhere)).rejects.toMatchObject({ code: -32002 });
    await expect(acp.unstable_resumeSession(elsewhere)).rejects.toMatchObject({ code: -32002 });
    expect(updates).toEqual([]);
    expect((await client.call('session.policy.get', { sessionId: session.id })).policy).toEqual({});
    for (const cwd of [undefined, sibling]) {
      expect((await acp.unstable_listSessions({ cwd })).sessions).toMatchObject([{ sessionId }]);
    }
    await expect(acp.unstable_resumeSession({ sessionId, cwd: sibling })).resolves.toHaveProperty('modes');
    const alias = homeDir + '-alias';
    await symlink(homeDir, alias, 'junction');
    try {
      const { session: aliased } = await client.call('session.create', { projectRoot: alias, requestId: createRequestId() });
      await expect(acp.unstable_resumeSession({ sessionId: aliased.id, cwd: alias })).resolves.toHaveProperty('modes');
      expect((await acp.unstable_listSessions({})).sessions).toContainEqual(expect.objectContaining({ sessionId: aliased.id }));
    } finally { await unlink(alias); }
  } finally { await server.dispose(); }
});

it('uses the effective SDK working directory to list persisted sessions and reopen persisted or draft sessions', async () => {
  const root = await connect('Wrong scope', true);
  const directory = path.join(root.homeDir, 'module');
  await mkdir(directory);
  const subdir = await connectToHost(root, 'Module rule', directory);
  try {
    const { sessionId: draftId } = await root.acp.newSession({ cwd: root.homeDir, mcpServers: [] });
    for (const sessionId of [root.sessionId, draftId]) {
      await root.runtime.sessions.updateSettings(sessionId, { executionCwd: directory });
      const before = await root.client.call('session.policy.get', { sessionId });
      const params = { sessionId, cwd: directory, mcpServers: [] };
      await expect(root.acp.loadSession(params)).rejects.toMatchObject({ code: -32002 });
      await expect(root.acp.unstable_resumeSession(params)).rejects.toMatchObject({ code: -32002 });
      expect(await root.client.call('session.policy.get', { sessionId })).toEqual(before);
      await expect(subdir.acp.unstable_resumeSession(params)).resolves.toHaveProperty('modes');
    }
    expect((await root.acp.unstable_listSessions({})).sessions).toEqual([]);
    expect((await subdir.acp.unstable_listSessions({})).sessions).toContainEqual(
      expect.objectContaining({ sessionId: root.sessionId, cwd: directory }));
    // The ordinary Host project filter still groups by the workspace.
    expect((await root.client.call('session.list', { projectRoot: root.homeDir })).items)
      .toContainEqual(expect.objectContaining({ id: root.sessionId, executionCwd: directory, workspaceRoot: root.homeDir }));
    expect((await root.client.call('session.list', { projectRoot: directory })).items).toEqual([]);
  } finally { await subdir.server.dispose(); await root.server.dispose(); }
});

it('preserves a concurrent policy edit while refreshing ACP instructions', async () => {
  const { client, server, sessionId, homeDir, acp } = await connect('Standing rule');
  const call = client.call.bind(client);
  const other = { key: 'collaborator', kind: 'reference' as const, text: 'Concurrent reference' };
  let inserted = false;
  const spy = vi.spyOn(client, 'call').mockImplementation((async (method: string, params: Record<string, unknown>) => {
    const result = await (call as (method: string, params: Record<string, unknown>) => Promise<unknown>)(method, params);
    if (!inserted && method === 'session.policy.get') {
      inserted = true;
      await call('session.policy.update', { requestId: createRequestId(), sessionId, policy: { skills: [], prompt: { context: [other] } } });
    }
    return result;
  }) as typeof client.call);
  try {
    await acp.unstable_resumeSession({ sessionId, cwd: homeDir });
    expect(inserted).toBe(true);
    expect((await call('session.policy.get', { sessionId })).policy).toEqual({ skills: [], prompt: { context: [
      other, { key: 'acp-cli-instructions', kind: 'rule', text: 'Standing rule' },
    ] } });
  } finally { spy.mockRestore(); await server.dispose(); }
});
