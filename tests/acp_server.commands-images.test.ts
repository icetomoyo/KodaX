import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, type SessionNotification } from '@agentclientprotocol/sdk';
import type { KodaXHostClient } from '@kodax-ai/host/host-client';
import { afterEach, expect, it, vi } from 'vitest';
import { disposeReplHosts, LONG_REPLY, MODEL, replHost } from './repl-v2-host.js';

const launcher = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<KodaXHostClient<'local'>>>() }));
vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: launcher.ensure }));
import { KodaXAcpServer } from '../src/acp_server.js';

let server: KodaXAcpServer | undefined;
afterEach(async () => {
  await server?.dispose();
  server = undefined;
  launcher.ensure.mockReset();
  await disposeReplHosts();
});

async function connect(mode: 'answer' | 'hold' | 'brief' = 'brief') {
  const host = await replHost(mode);
  launcher.ensure.mockResolvedValue(host.client);
  server = new KodaXAcpServer({ homeDir: host.homeDir, provider: MODEL, permissionMode: 'full-access', logLevel: 'off' });
  const requests = new TransformStream<Uint8Array, Uint8Array>();
  const replies = new TransformStream<Uint8Array, Uint8Array>();
  const updates: SessionNotification['update'][] = [];
  const notifications: SessionNotification[] = [];
  server.attach(requests.readable, replies.writable);
  const acp = new ClientSideConnection(() => ({ sessionUpdate: async (notification) => {
    notifications.push(notification);
    updates.push(notification.update);
  },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) }), ndJsonStream(requests.writable, replies.readable));
  const { agentCapabilities } = await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  return { ...host, acp, agentCapabilities, updates, notifications };
}

it('streams a long assistant response once across live and committed Host views', async () => {
  const { acp, homeDir, updates } = await connect('answer');
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  const result = await acp.prompt({ sessionId, prompt: [{ type: 'text', text: 'Give a long reply.' }] });
  expect(result.stopReason).toBe('end_turn');
  const chunks = updates.flatMap(update => update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
    ? [update.content.text] : []);
  expect(chunks.join('')).toBe(LONG_REPLY);
});

const png = { type: 'image' as const, mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };

it('accepts image-only and mixed ACP prompts and retains their original bytes in the Host session', async () => {
  const { acp, agentCapabilities, homeDir, client } = await connect();
  expect(agentCapabilities?.promptCapabilities?.image).toBe(true);
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  for (const prompt of [[png], [{ type: 'text' as const, text: '/compact' }, png]]) {
    await expect(acp.prompt({ sessionId, prompt })).resolves.toMatchObject({ stopReason: 'end_turn' });
  }
  const { items } = await client.call('history.read', { sessionId });
  const messages = items.filter(item => item.type === 'user');
  expect(messages).toMatchObject([
    { text: '[Attached image]', attachments: [{ mediaType: 'image/png' }] },
    { text: '/compact', attachments: [{ mediaType: 'image/png' }] },
  ]);
  for (const message of messages) {
    expect(await client.call('blob.read', { sessionId, blobId: message.attachments![0]!.blobId })).toMatchObject({ data: png.data });
  }
}, 60_000);

it('rejects invalid image batches before uploading any bytes or starting a run', async () => {
  const { acp, homeDir, client } = await connect();
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  for (const prompt of [
    [png, { ...png, data: png.data + '!' }],
    [png, { ...png, mimeType: 'application/octet-stream' }],
    [{ ...png, data: '' }],
    Array.from({ length: 33 }, () => png),
  ]) {
    await expect(acp.prompt({ sessionId, prompt })).rejects.toMatchObject({ code: -32602, data: { details: expect.any(String) } });
  }
  expect((await client.call('run.list', { sessionId })).items).toHaveLength(0);
  const bytes = Buffer.from(png.data, 'base64');
  expect(await client.call('blob.begin', { requestId: 'check-upload', sessionId, mediaType: png.mimeType,
    byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })).toMatchObject({ received: 0 });
});

it('reports native compaction results for an empty session and for a conversation worth summarizing', async () => {
  const { acp, homeDir, client, updates } = await connect();
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  const say = (text: string) => acp.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  await expect(say('/compact')).resolves.toMatchObject({ stopReason: 'end_turn' });
  expect(updates.at(-1)).toMatchObject({ sessionUpdate: 'agent_message_chunk', content: { text: 'No compaction needed (0 → 0 tokens).' } });
  expect((await client.call('run.list', { sessionId })).items).toHaveLength(0);
  for (let turn = 0; turn < 3; turn++) await say(`Release decision ${turn}. ${'Evidence for the release. '.repeat(600)}`);
  await client.call('session.settings.update', { sessionId, requestId: 'lower-threshold', patch: { compactionTriggerTokens: 5000 } });
  await expect(say('/compact Keep the decisions.')).resolves.toMatchObject({ stopReason: 'end_turn' });
  expect(updates.at(-1)).toMatchObject({ sessionUpdate: 'agent_message_chunk',
    content: { text: expect.stringMatching(/^Compacted context \(\d+ → \d+ tokens\)\.$/) } });
  expect((await client.call('run.list', { sessionId })).items).toHaveLength(3);
}, 60_000);

it('returns the native busy conflict while a prompt from the same client is running', async () => {
  const { acp, homeDir, model } = await connect('hold');
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  const say = (text: string) => acp.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const active = say('Wait for cancellation.');
  try {
    await vi.waitFor(() => expect(model.heldKinds()).toContain('turn'));
    let refusal: unknown;
    const compact = say('/compact').catch((error: unknown) => { refusal = error; });
    await vi.waitFor(() => expect(refusal).toMatchObject({ code: -32603, data: { code: 'conflict', details: expect.any(String) } }));
    await compact;
  } finally {
    await acp.cancel({ sessionId });
    await active;
  }
}, 30_000);

it('publishes compact and user-invocable skills after creating, loading and resuming a session', async () => {
  const { acp, homeDir, updates, notifications } = await connect();
  const skills = path.join(homeDir, '.kodax', 'skills');
  for (const [name, invocable] of [['publish-notes', true], ['background-reference', false]] as const) {
    await mkdir(path.join(skills, name), { recursive: true });
    await writeFile(path.join(skills, name, 'SKILL.md'), [
      '---', `name: ${name}`, 'description: Write release notes.', `user-invocable: ${invocable}`, '---', 'Produce release notes.',
    ].join('\n'));
  }
  const { sessionId } = await acp.newSession({ cwd: homeDir, mcpServers: [] });
  // Clients do not know sessionId until NewSessionResponse resolves; available_commands_update must not arrive earlier.
  expect(notifications.some(frame => frame.sessionId === sessionId && frame.update.sessionUpdate === 'available_commands_update')).toBe(false);
  await vi.waitFor(() => expect(updates.filter(update => update.sessionUpdate === 'available_commands_update')).toHaveLength(1));
  await acp.loadSession({ sessionId, cwd: homeDir, mcpServers: [] });
  await acp.unstable_resumeSession({ sessionId, cwd: homeDir });
  await vi.waitFor(() => expect(updates.filter(update => update.sessionUpdate === 'available_commands_update')).toHaveLength(3));
  const menus = updates.filter(update => update.sessionUpdate === 'available_commands_update');
  for (const { availableCommands } of menus) {
    expect(availableCommands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'compact', input: { hint: 'Optional focus instructions for compaction' } }),
      expect.objectContaining({ name: 'skill:publish-notes', description: 'Write release notes.',
        _meta: { kind: 'skill', scope: 'project', path: path.join(skills, 'publish-notes') } }),
    ]));
    expect(availableCommands.map(command => command.name)).not.toContain('skill:background-reference');
  }
});
