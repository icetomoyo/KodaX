import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { parseMcpIntegrationDocument, writeIntegrationDocument } from '@kodax-ai/repl';
import { createRequestId, type HostSessionView, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';

/** First scripted Provider turn raises one tool call; later turns answer in plain text. */
class PermissionsProvider extends KodaXBaseProvider {
  readonly name = 'product-permissions-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_PERMISSIONS_TEST_KEY', model: 'product-permissions-test', supportsThinking: false,
  };
  constructor(private readonly script: () => KodaXToolUseBlock[]) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    // The memory review after a Run is no turn of the conversation.
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } },
      }] };
    }
    requests.push(structuredClone(messages));
    // One tool call per run: emit it until its own tool_result comes back.
    const callId = this.script()[0]?.id;
    const settled = messages.some((message) => Array.isArray(message.content)
      && message.content.some((block) => block.type === 'tool_result' && block.tool_use_id === callId));
    return settled
      ? { textBlocks: [{ type: 'text', text: 'Follow-up complete.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }
      : { textBlocks: [], thinkingBlocks: [], toolBlocks: this.script(), stopReason: 'tool_use' };
  }
}

type View = HostSessionView<'local'>;
type PendingInteraction = View['interactions'][number];

let root: string;
let projectRoot: string;
let mcpToolId: string;
let scriptedToolCall: () => KodaXToolUseBlock[] = () => [];
let requests: KodaXMessage[][] = [];
let host: KodaXHost | undefined;
let first: KodaXHostClient<'local'>;
let second: KodaXHostClient<'local'>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-permissions-')));
  const home = path.join(root, 'home');
  projectRoot = path.join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  requests = [];
  scriptedToolCall = () => [];
  const mcp = await createMcpTestServerFixture(root);
  mcpToolId = mcp.toolId;
  writeIntegrationDocument({
    domain: 'mcp', configHome: home,
    document: { version: 1, servers: mcp.servers }, validate: parseMcpIntegrationDocument,
  });
  registerModelProvider('product-permissions-test', () => new PermissionsProvider(() => scriptedToolCall()));
  vi.stubEnv('KODAX_PRODUCT_PERMISSIONS_TEST_KEY', 'test-only');
  host = await createKodaXHost({ home, defaultProvider: 'product-permissions-test' });
  first = await host.connect({ client: { name: 'permissions-first', version: '1.0.0' } });
  second = await host.connect({ client: { name: 'permissions-second', version: '1.0.0' } });
});

afterEach(async () => {
  await host?.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

/** A write into the project's .kodax/ directory is an always-confirm path. */
function writeMarkerCall(id: string, marker: string, content: string): KodaXToolUseBlock {
  return {
    type: 'tool_use',
    id,
    name: 'write',
    input: { path: path.join(projectRoot, '.kodax', marker), content },
  };
}

/**
 * An unannotated MCP call, which Edits asks about with a session grant. KodaX
 * state writes are approved one call at a time, so they offer no grant.
 */
function grantableCall(id: string): KodaXToolUseBlock {
  return { type: 'tool_use', id, name: 'mcp_call', input: { id: mcpToolId, args: { text: 'grant-marker ran' } } };
}

function pendingPermission(views: readonly View[]): PendingInteraction | undefined {
  for (const view of views) {
    const found = view.interactions.find((item) => item.kind === 'permission');
    if (found) return found;
  }
  return undefined;
}

function sessionSuggestion(permission: PendingInteraction): string {
  if (permission.kind !== 'permission') throw new Error(`Expected permission, got ${permission.kind}`);
  const suggestion = permission.request.grantSuggestions?.find((item) => item.kind === 'session');
  if (suggestion === undefined) throw new Error('Expected a session grant suggestion on the permission request.');
  return suggestion.id;
}

async function editsSession(): Promise<string> {
  const { session } = await first.call('session.create', { requestId: createRequestId(), projectRoot });
  await first.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'accept-edits', toolMode: 'direct' } });
  return session.id;
}

const respond = (client: KodaXHostClient<'local'>, interactionId: string, response: Parameters<typeof respondParams>[1]) =>
  client.call('interaction.respond', respondParams(interactionId, response));
function respondParams(interactionId: string, response:
  | { kind: 'permission'; decision: { type: 'allow_once' } | { type: 'allow_session'; suggestionId: string } | { type: 'reject'; reason?: string } }
  | { kind: 'dismiss' }) {
  return { requestId: createRequestId(), interactionId, response };
}

const waitRun = (runId: string) => first.call('run.wait', { runId });

/** Submits from the first client and watches from the second until the permission request appears. */
async function submitAndView(sessionId: string, toolName = 'write', previewText: string | null = 'marker.txt'): Promise<{
  readonly runId: string;
  readonly views: View[];
  readonly close: () => void;
}> {
  const views: View[] = [];
  const observation = await second.observeSession(sessionId, { onView: (view) => { views.push(view); } });
  const { input } = await first.call('input.submit', { requestId: createRequestId(), sessionId, text: 'Write the marker file.' });
  await expect.poll(() => pendingPermission(views), { timeout: 15_000 }).toBeTruthy();
  const permission = pendingPermission(views)!;
  if (permission.kind !== 'permission') throw new Error(`Expected permission, got ${permission.kind}`);
  // The request binds the exact action: tool identity and input preview.
  expect(permission.runId).toBe(input.runId);
  expect(permission.request.toolName).toBe(toolName);
  if (previewText !== null) expect(permission.request.inputPreview).toContain(previewText);
  return { runId: input.runId!, views, close: () => observation.close() };
}

it('lets a new client distinguish and revoke same-label grants in different Sessions', async () => {
  const sessions = [await editsSession(), await editsSession()];
  for (const [index, sessionId] of sessions.entries()) {
    scriptedToolCall = () => [grantableCall(`scope-${index}`)];
    const context = await submitAndView(sessionId, 'mcp_call', null);
    try {
      const permission = pendingPermission(context.views)!;
      await respond(first, permission.id, {
        kind: 'permission', decision: { type: 'allow_session', suggestionId: sessionSuggestion(permission) },
      });
      await waitRun(context.runId);
    } finally { context.close(); }
  }
  await second.close();
  second = await host!.connect({ client: { name: 'permissions-later', version: '1.0.0' } });
  const listed = await second.call('permission.grant.list', {});
  expect(listed.items).toHaveLength(2);
  expect(listed.items[0]!.label).toBe(listed.items[1]!.label);
  expect(listed.items).toEqual(expect.arrayContaining(sessions.map(sessionId => expect.objectContaining({ sessionId }))));
  const target = listed.items.find(grant => grant.sessionId === sessions[0])!;
  await expect(second.call('permission.grant.revoke', { requestId: createRequestId(), grantId: target.id, ifRevision: listed.revision }))
    .resolves.toEqual({});
  const remaining = await first.call('permission.grant.list', {});
  expect(remaining.items).toEqual([expect.objectContaining({ sessionId: sessions[1] })]);
  await expect(second.call('permission.grant.revoke', { requestId: createRequestId(), grantId: remaining.items[0]!.id, ifRevision: listed.revision }))
    .rejects.toMatchObject({ kodaxCode: 'conflict' });
}, 90_000);

it('reject and cancel decide this execution once and late answers never restart it', async () => {
  // Rejection blocks exactly this action with its reason.
  scriptedToolCall = () => [writeMarkerCall('call-reject-1', 'reject-marker.txt', 'rejected')];
  let context = await submitAndView(await editsSession());
  try {
    expect(await respond(first, pendingPermission(context.views)!.id, {
      kind: 'permission', decision: { type: 'reject', reason: 'Not on this machine.' },
    })).toEqual({ status: 'answered' });
    await waitRun(context.runId);
    await expect(readFile(path.join(projectRoot, '.kodax', 'reject-marker.txt'))).rejects.toThrow();
    await expect.poll(() => context.views.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
  } finally { context.close(); }

  // Cancellation dismisses the request; a late answer cannot restart the action.
  scriptedToolCall = () => [writeMarkerCall('call-cancel-1', 'cancel-marker.txt', 'cancelled')];
  context = await submitAndView(await editsSession());
  try {
    const cancelTarget = pendingPermission(context.views)!;
    expect(await respond(second, cancelTarget.id, { kind: 'dismiss' })).toEqual({ status: 'dismissed' });
    await waitRun(context.runId);
    await expect(readFile(path.join(projectRoot, '.kodax', 'cancel-marker.txt'))).rejects.toThrow();
    const afterCancel = requests.length;
    expect(await respond(first, cancelTarget.id, { kind: 'permission', decision: { type: 'allow_once' } }))
      .toEqual({ status: 'already_resolved' });
    expect(requests.length).toBe(afterCancel);
  } finally { context.close(); }
}, 90_000);

it('stopping the run during a pending permission invalidates it without restarting work', async () => {
  scriptedToolCall = () => [writeMarkerCall('call-stop-1', 'stop-marker.txt', 'stopped')];
  const context = await submitAndView(await editsSession());
  try {
    const target = pendingPermission(context.views)!;
    await first.call('run.stop', { requestId: createRequestId(), runId: context.runId });
    expect((await waitRun(context.runId)).run.outcome?.status).not.toBe('completed');
    await expect(readFile(path.join(projectRoot, '.kodax', 'stop-marker.txt'))).rejects.toThrow();
    await expect.poll(() => context.views.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
    const afterStop = requests.length;
    expect(await respond(second, target.id, { kind: 'permission', decision: { type: 'allow_once' } }))
      .toEqual({ status: 'already_resolved' });
    expect(requests.length).toBe(afterStop);
  } finally { context.close(); }
}, 90_000);

// 'keeps allowed work out of the reviewer and revokes grants by their own identity' moved to v2 as
// src/runtime-daemon/host-rpc.test.ts 'keeps a wider answer as a grant until it is revoked'.

it('turns an in-process extension ask into a permission request on the Session it names', async () => {
  const seen: Array<string | undefined> = [];
  await host!.close();
  host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: 'product-permissions-test', extensions: [(api) => {
    api.hook('tool:before', ({ name, sessionId }) => {
      if (name !== 'read') return undefined;
      seen.push(sessionId);
      return { decision: 'ask', reason: 'The application checks reads first.' };
    });
  }] });
  first = await host.connect({ client: { name: 'permissions-first', version: '1.0.0' } });
  second = await host.connect({ client: { name: 'permissions-second', version: '1.0.0' } });
  await writeFile(path.join(projectRoot, 'notes.txt'), 'inline extension marker');
  scriptedToolCall = () => [{ type: 'tool_use', id: 'ext-ask-1', name: 'read', input: { path: path.join(projectRoot, 'notes.txt') } }];
  const sessionId = await editsSession();
  const context = await submitAndView(sessionId, 'read', 'notes.txt');
  try {
    expect(seen).toEqual([sessionId]);
    await respond(first, pendingPermission(context.views)!.id, { kind: 'permission', decision: { type: 'allow_once' } });
    await waitRun(context.runId);
    expect(JSON.stringify(requests.at(-1))).toContain('inline extension marker');
  } finally { context.close(); }
}, 90_000);
