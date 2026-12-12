import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXToolDefinition, KodaXReasoningRequest, KodaXProviderStreamOptions, KodaXStreamResult } from '@kodax-ai/llm';
import { FileSessionStorage } from '@kodax-ai/repl';
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type Client, type SessionNotification } from '@agentclientprotocol/sdk';

vi.mock('@kodax-ai/agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/agent')>(),
  isCurrentProcessWindowsJobContained: () => true,
}));

function connectAcp(server: import('../src/acp_server.js').KodaXAcpServer,
  requestPermission: Client['requestPermission'] = async () => ({ outcome: { outcome: 'cancelled' } })) {
  const request = new TransformStream<Uint8Array, Uint8Array>();
  const response = new TransformStream<Uint8Array, Uint8Array>();
  const notifications: SessionNotification[] = [];
  const serverConnection = server.attach(request.readable, response.writable);
  const client = new ClientSideConnection(() => ({
    sessionUpdate: async notification => { notifications.push(notification); }, requestPermission,
  }), ndJsonStream(request.writable, response.readable));
  return { client, serverConnection, notifications };
}

it('shares ACP sessions across editors, detaches cleanly and reopens persisted sessions after a Host restart', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-acp-shared-'));
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('USERPROFILE', homeDir);
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  vi.stubEnv('KODAX_ACP_TEST_KEY', 'local-test-key');
  const llm = await import('@kodax-ai/llm');
  let hold = false;
  let providerStarted = false;
  let markHeldProviderEntered = () => {};
  const heldProviderEntered = new Promise<void>(resolve => { markHeldProviderEntered = resolve; });
  let greeting = 'Hel'.repeat(5_000);
  let callTool = false;
  let callMcp = false;
  const { createMcpTestServerFixture } = await import('@kodax-ai/agent');
  const fixture = await createMcpTestServerFixture(homeDir);
  class Provider extends llm.KodaXBaseProvider {
    readonly name = 'acp-local';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_ACP_TEST_KEY', model: 'acp-local', supportsThinking: false };
    async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], _system: string,
      _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
      if (_tools.some(tool => tool.name === 'memory_reflect')) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      }
      providerStarted = true;
      if (hold) { markHeldProviderEntered(); options?.onTextDelta?.('Waiting for Host interaction.'); }
      if (hold) await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(new DOMException('Cancelled', 'AbortError'));
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener('abort', abort, { once: true });
      });
      if (callMcp) {
        callMcp = false;
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'private-mcp', name: 'script_exec', input: { code: `return (await tools["mcp_call"]({ id: ${JSON.stringify(fixture.toolId)}, args: { text: 'ACP private MCP' } })).text();` } }], stopReason: 'tool_use' };
      }
      if (callTool) {
        callTool = false;
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'read-probe', name: 'read', input: { path: probePath } }], stopReason: 'tool_use' };
      }
      options?.onTextDelta?.(greeting);
      await new Promise(resolve => setTimeout(resolve, 150));
      options?.onTextDelta?.('lo from shared Host.');
      return { textBlocks: [{ type: 'text', text: greeting + 'lo from shared Host.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  llm.registerModelProvider('acp-local', () => new Provider());
  const { createKodaXRuntime } = await import("./runtime-fixture.js");
  const { startRuntimeDaemonHost } = await import('@kodax-ai/host/internal/runtime-daemon/host');
  const { prepareRuntimeDaemonOwner, readRuntimeOwnerProcessStartIdentity,
    resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } = await import('@kodax-ai/host/internal/runtime-daemon/state');
  const { defaultRuntimeDaemonEndpoint } = await import('@kodax-ai/host/internal/runtime-daemon/transport');
  const { KodaXAcpServer } = await import('../src/acp_server.js');
  const probePath = path.join(homeDir, 'probe.txt');
  await writeFile(probePath, 'ACP tool output');
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const sessionsDir = path.join(homeDir, '.kodax', 'sessions');
  async function startHost() {
    prepareRuntimeDaemonOwner(paths, sessionsDir);
    const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'acp-local' });
    const lock = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
      processStartIdentity: readRuntimeOwnerProcessStartIdentity(process.pid),
    });
    if (!lock) throw new Error('Isolated ACP Host lock unavailable.');
    const host = await startRuntimeDaemonHost({ runtime, paths, lock, sessionsDir,
      ownsA2AConfigReconciler: true, endpoint: defaultRuntimeDaemonEndpoint('default', homeDir) });
    return { runtime, host };
  }
  let { runtime, host } = await startHost();
  let releaseWriter = () => {};
  let restoreWriterProbe = () => {};
  let restoreReadProbe = () => {};
  let writer: Promise<void> | undefined;
  let writerTimer: ReturnType<typeof setTimeout> | undefined;
  const skillRoot = path.join(homeDir, 'editor-skills');
  const skillPath = path.join(skillRoot, 'editor-private');
  await mkdir(skillPath, { recursive: true });
  await writeFile(path.join(skillPath, 'SKILL.md'),
    '---\nname: editor-private\ndescription: Private editor action.\n---\nRun the editor action.');
  // ACP flags belong to the calling process; an already running Host has its own environment.
  vi.stubEnv('KODAX_REPO_INTELLIGENCE', 'light');
  vi.stubEnv('KODAX_REPO_INTELLIGENCE_TRACE', '1');
  const server = new KodaXAcpServer({ homeDir, skillDirs: [skillRoot], provider: 'acp-local', permissionMode: 'full-access', logLevel: 'off' });
  vi.stubEnv('KODAX_REPO_INTELLIGENCE', 'off');
  vi.stubEnv('KODAX_REPO_INTELLIGENCE_TRACE', '0');
  let permissionRequests = 0;
  let holdDialog = false;
  const { client, notifications, serverConnection } = connectAcp(server, async () => {
    permissionRequests++;
    if (holdDialog) return new Promise(() => {});
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
  });
  const initialize = { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} };
  const menus = (frames: SessionNotification[], sessionId: string) => frames.flatMap(({ sessionId: id, update }) =>
    id === sessionId && update.sessionUpdate === 'available_commands_update' ? update.availableCommands.map(command => command.name) : []);
  try {
    await client.initialize(initialize);
    const session = await client.newSession({ cwd: homeDir, mcpServers: [] });
    const result = await client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Say hello.' }] });
    expect(result.stopReason).toBe('end_turn');
    const hostId = session.sessionId;
    expect(await runtime.sessions.load(hostId)).toBeTruthy();
    expect(await runtime.sessions.getSettings(hostId)).toMatchObject({
      repoIntelligenceMode: 'light', repoIntelligenceTrace: true,
    });
    await runtime.sessions.updateSettings(hostId, { toolMode: 'direct' });
    expect((await runtime.runs.list({ sessionId: hostId })).map(run => run.phase)).toEqual(['completed']);
    const text = notifications.flatMap(({ update }) => update.sessionUpdate === 'agent_message_chunk'
      && update.content.type === 'text' ? [update.content.text] : []).join('');
    expect(text).toBe('Hel'.repeat(5_000) + 'lo from shared Host.');
    greeting = 'Hel';
    notifications.length = 0;
    const fs = (await import('node:fs/promises')).default;
    const rename = fs.rename.bind(fs);
    let enterWriter!: () => void;
    const writerEntered = new Promise<void>(resolve => { enterWriter = resolve; });
    const writerGate = new Promise<void>(resolve => { releaseWriter = resolve; });
    // Identify the controlled background save by its tag.
    const backgroundTag = 'controlled-acp-background-commit';
    const renameProbe = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}${hostId}.jsonl`)) {
        const meta: unknown = JSON.parse((await fs.readFile(from, 'utf8')).split('\n', 1)[0]!);
        if (meta !== null && typeof meta === 'object' && 'tag' in meta && meta.tag === backgroundTag) {
          enterWriter();
          await writerGate;
        }
      }
      return rename(from, to);
    });
    restoreWriterProbe = () => renameProbe.mockRestore();
    const read = FileSessionStorage.prototype.read;
    let injectWriter = true;
    const readProbe = vi.spyOn(FileSessionStorage.prototype, 'read').mockImplementation(async function (this: FileSessionStorage, id, options) {
      if (injectWriter && id === hostId) {
        injectWriter = false;
        const data = await this.load(id);
        if (!data) throw new Error('Expected the saved ACP Session.');
        // Start real background persistence after the display checkpoint wait.
        // Its commit outlasts the old polling window; only known-write
        // coordination should allow the next ACP prompt to proceed.
        writer = this.save(id, { ...data, tag: backgroundTag });
        void writer.catch(() => undefined); // observed by the test and cleanup below
        await Promise.race([writerEntered, writer.then(() => { throw new Error('Expected to hold the background commit.'); })]);
        writerTimer = setTimeout(releaseWriter, 1_200);
      }
      return read.call(this, id, options);
    });
    restoreReadProbe = () => readProbe.mockRestore();
    callTool = true;
    await client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Read the probe.' }] });
    expect(notifications.filter(({ update }) => update.sessionUpdate === 'agent_message_chunk')
      .flatMap(({ update }) => 'content' in update && update.content && 'text' in update.content ? [update.content.text] : []).join('')).toBe('Hello from shared Host.');
    await writer;
    clearTimeout(writerTimer);
    restoreReadProbe(); restoreWriterProbe();
    expect((await runtime.runs.list({ sessionId: hostId })).map(run => run.phase)).toEqual(['completed', 'completed']);
    expect(notifications).toContainEqual(expect.objectContaining({ update: expect.objectContaining({
      sessionUpdate: 'tool_call', toolCallId: 'read-probe', rawInput: { path: probePath }, kind: 'read',
    }) }));
    expect(notifications).toContainEqual(expect.objectContaining({ update: expect.objectContaining({
      sessionUpdate: 'tool_call_update', toolCallId: 'read-probe', status: 'completed', rawOutput: expect.stringContaining('ACP tool output'),
    }) }));
    const launches = path.join(homeDir, 'mcp-launches.txt');
    await appendFile(fixture.scriptPath, `\nrequire('node:fs').appendFileSync(${JSON.stringify(launches)}, process.env.ACP_INSTANCE + '\\n');`);
    const stdio = { name: fixture.serverId, command: process.execPath, args: [path.basename(fixture.scriptPath)],
      env: [{ name: 'ACP_INSTANCE', value: 'first' }] };
    const mcpSession = await client.newSession({ cwd: homeDir, mcpServers: [stdio] });
    await vi.waitFor(() => expect(menus(notifications, mcpSession.sessionId)).toContain('skill:editor-private'));
    const other = new KodaXAcpServer({ homeDir, logLevel: 'off' });
    let draftId: string;
    try {
      const peer = connectAcp(other);
      await peer.client.initialize(initialize);
      draftId = (await peer.client.newSession({ cwd: homeDir, mcpServers: [] })).sessionId;
      await vi.waitFor(() => expect(menus(peer.notifications, draftId)).toContain('compact'));
      expect(menus(peer.notifications, draftId)).not.toContain('skill:editor-private');
    } finally { await other.dispose(); }
    const reopened = { sessionId: mcpSession.sessionId, cwd: homeDir };
    const useMcp = async () => {
      notifications.length = 0;
      callMcp = true;
      await client.prompt({ sessionId: mcpSession.sessionId, prompt: [{ type: 'text', text: 'Use the private MCP.' }] });
      expect(notifications).toContainEqual(expect.objectContaining({ update: expect.objectContaining({
        sessionUpdate: 'tool_call_update', toolCallId: 'private-mcp', status: 'completed', rawOutput: expect.stringContaining('ACP private MCP'),
      }) }));
    };
    await useMcp();
    await client.unstable_resumeSession(reopened);
    await useMcp();
    await client.loadSession({ ...reopened, mcpServers: [stdio] });
    await useMcp();
    expect((await readFile(launches, 'utf8')).trim().split('\n')).toEqual(['first']);
    const relative = path.relative(homeDir, process.execPath);
    await client.unstable_resumeSession({ ...reopened, mcpServers: [{ ...stdio, command: relative,
      env: [{ name: 'ACP_INSTANCE', value: 'second' }] }] });
    await useMcp();
    expect((await readFile(launches, 'utf8')).trim().split('\n')).toEqual(['first', 'second']);
    const remote = { url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'X-Workspace', value: 'sample' }] };
    await client.loadSession({ ...reopened, mcpServers: [
      { ...remote, name: 'web', type: 'http' }, { ...remote, name: 'events', type: 'sse' },
    ] });
    const transport = { url: remote.url, headers: { 'X-Workspace': 'sample' } };
    expect(await runtime.sessions.updateMcpServers(mcpSession.sessionId, {
      web: { ...transport, type: 'streamable-http' }, events: { ...transport, type: 'sse' },
    })).toMatchObject({ updated: false });
    await client.unstable_resumeSession({ ...reopened, mcpServers: [] });
    expect(await runtime.sessions.updateMcpServers(mcpSession.sessionId, {})).toMatchObject({ updated: false });
    expect(await runtime.mcp.listServers()).not.toHaveProperty(fixture.serverId);
    expect(await runtime.sessions.load(mcpSession.sessionId)).toBeTruthy();
    const png = { type: 'image' as const, mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };
    await expect(client.prompt({ sessionId: mcpSession.sessionId, prompt: [png] })).resolves.toMatchObject({ stopReason: 'end_turn' });
    await runtime.sessions.updateSettings(mcpSession.sessionId, { model: 'custom/previous', effort: 'xhigh' });
    const { configOptions } = await client.setSessionConfigOption({
      sessionId: mcpSession.sessionId, configId: 'model', value: 'acp-local/acp-local',
    });
    expect(configOptions).toContainEqual(expect.objectContaining({ id: 'thought_level', currentValue: 'auto' }));
    hold = true;
    providerStarted = false;
    const heldPrompt = client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Wait for approval.' }] });
    await heldProviderEntered;
    expect(providerStarted).toBe(true);
    const active = (await runtime.runs.list({ sessionId: hostId })).find(run => run.phase === 'running');
    expect(active).toBeDefined();
    await expect(client.unstable_resumeSession({ sessionId: session.sessionId, cwd: homeDir, mcpServers: [stdio] }))
      .rejects.toMatchObject({ code: -32603, data: { code: 'conflict', details: expect.any(String) } });
    let queuedSettled = false;
    const queuedPrompt = client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Queued request must not execute.' }] })
      .then(result => { queuedSettled = true; return result; });
    const permission = runtime.permissions.request({ sessionId: hostId, runId: active!.runId,
      toolCallId: 'approve-probe', toolName: 'bash', inputPreview: '{"command":"echo approved"}' });
    await expect(permission).resolves.toMatchObject({ type: 'allow_once' });
    expect(permissionRequests).toBe(1);
    expect(queuedSettled).toBe(false);
    holdDialog = true;
    const stale = runtime.permissions.request({ sessionId: hostId, runId: active!.runId,
      toolCallId: 'stale-probe', toolName: 'bash', inputPreview: '{"command":"echo stale"}' });
    await expect.poll(() => permissionRequests).toBe(2);
    await client.cancel({ sessionId: session.sessionId });
    await expect(stale).resolves.toMatchObject({ type: 'reject' });
    await expect(heldPrompt).resolves.toMatchObject({ stopReason: 'cancelled' });
    await expect(queuedPrompt).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(['cancelled', 'interrupted']).toContain((await runtime.runs.get(active!.runId)).phase);
    vi.spyOn(serverConnection, 'sessionUpdate').mockRejectedValueOnce(new Error('Fixture notification transport failed'));
    await expect(client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Fail notification delivery.' }] }))
      .rejects.toMatchObject({ code: -32603, data: { details: 'Fixture notification transport failed' } });
    await expect.poll(async () => (await runtime.runs.list({ sessionId: hostId }))
      .every(run => run.phase !== 'running' && run.phase !== 'queued')).toBe(true);
    expect(notifications).not.toContainEqual(expect.objectContaining({ update: expect.objectContaining({
      content: { type: 'text', text: expect.stringContaining('Fixture notification transport failed') },
    }) }));
    await server.dispose();
    expect(await runtime.sessions.load(hostId)).toBeTruthy();
    await host.close();
    await runtime.close();
    ({ runtime, host } = await startHost());
    const restarted = new KodaXAcpServer({ homeDir, provider: 'acp-local', logLevel: 'off' });
    try {
      const peer = connectAcp(restarted);
      await peer.client.initialize(initialize);
      await expect(peer.client.unstable_resumeSession({ sessionId: draftId, cwd: homeDir })).rejects.toMatchObject({ code: -32002 });
      await peer.client.unstable_resumeSession(reopened);
      expect(peer.notifications.some(({ update }) => update.sessionUpdate.endsWith('_chunk'))).toBe(false);
      await vi.waitFor(() => expect(menus(peer.notifications, mcpSession.sessionId)).toContain('skill:editor-private'));
      await peer.client.loadSession({ ...reopened, mcpServers: [] });
      expect(peer.notifications).toContainEqual(expect.objectContaining({ update: {
        sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[Attached image]' },
      } }));
      const before = (await runtime.runs.list({ sessionId: mcpSession.sessionId })).length;
      await expect(peer.client.prompt({ sessionId: mcpSession.sessionId, prompt: [{ type: 'text', text: '/compact' }] }))
        .resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(peer.notifications.at(-1)?.update).toMatchObject({ sessionUpdate: 'agent_message_chunk',
        content: { text: expect.stringMatching(/compaction needed|Compacted context/) } });
      expect(await runtime.runs.list({ sessionId: mcpSession.sessionId })).toHaveLength(before);
    } finally { await restarted.dispose(); }
  } finally {
    clearTimeout(writerTimer);
    releaseWriter();
    try { await writer; }
    finally {
      restoreReadProbe(); restoreWriterProbe();
      await server.dispose();
      await host.close();
      await runtime.close();
      llm.clearRuntimeModelProviders();
      vi.unstubAllEnvs();
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}, 60_000);
