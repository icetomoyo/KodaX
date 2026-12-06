import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

// FEATURE_330 C5, Seam 1: the work surface and the tool mode are separate choices over the v2 contract.
const PROVIDER = 'tool-mode-host-test';

/** Where the Agent surface is paid for: repository intelligence is never built for it. */
const repoIntelligenceCalls: string[] = [];
vi.mock('../packages/coding/src/repo-intelligence/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/coding/src/repo-intelligence/index.js')>();
  return { ...actual,
    buildRepoIntelligenceContext: (context: Parameters<typeof actual.buildRepoIntelligenceContext>[0],
      options: Parameters<typeof actual.buildRepoIntelligenceContext>[1]) => {
      repoIntelligenceCalls.push(context.gitRoot ?? context.executionCwd ?? 'unknown');
      return actual.buildRepoIntelligenceContext(context, options);
    } };
});
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
}, 60_000);

/** What the model was offered on each turn of the Session's own work, with memory's own turns left out. */
const turns: Array<readonly KodaXToolDefinition[]> = [];

class ToolSurfaceProvider extends KodaXBaseProvider {
  readonly name = PROVIDER;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_TOOL_MODE_HOST_TEST_KEY', model: PROVIDER, supportsThinking: false };
  async stream(...[, tools]: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id: 'review',
        name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } } }] };
    }
    // Memory runs its own turns on its own surface; only the ones carrying the client's tools answer the Session.
    if (tools.some(tool => tool.name === 'open_ticket' || tool.name === 'script_exec')) turns.push(tools);
    return { textBlocks: [{ type: 'text', text: 'done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

const HOST_TOOLS = [
  { name: 'open_ticket', description: 'Open a support ticket.', inputSchema: { type: 'object', properties: {} }, sideEffect: 'non_idempotent' as const },
  // A tool that drives the client's own window: it is for one deliberate call, never for a composed cell.
  { name: 'focus_window', description: 'Bring the client window forward.', inputSchema: { type: 'object', properties: {} },
    sideEffect: 'non_idempotent' as const, scriptCallable: false },
];

async function openHost() {
  turns.length = 0;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-tool-mode-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_TOOL_MODE_HOST_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider(PROVIDER, () => new ToolSurfaceProvider());
  cleanup.push(async () => { await awaitLatestCodingMemoryReviewDrain(5_000); unregister(); vi.unstubAllEnvs(); });
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  for (const dir of [workspace, home]) mkdirSync(dir, { recursive: true });
  // A home written before the split: the retired mode is a Host default nobody may send any more.
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ workMode: 'script' }), { encoding: 'utf8', flag: 'w' });
  const host = await createKodaXHost({ home, defaultProvider: PROVIDER });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: 'tool-mode-e2e', version: '1.0.0' } });
  cleanup.push(() => client.close());
  const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'host_tool', tools: HOST_TOOLS });
  client.answerToolCalls(async () => ({ content: 'ok' }));
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
    patch: { workMode: 'agent', permissionMode: 'full-access', provider: PROVIDER, model: PROVIDER } });
  return { client, sessionId: session.id, leaseId: lease.id, lease, workspace };
}

it('keeps the tool mode selectable after the work surface is locked, and never takes the retired mode', async () => {
  const { client, sessionId, leaseId } = await openHost();
  const settings = () => client.call('session.settings.get', { sessionId });
  // The Host's own config.json cannot name a work mode, so the retired default selects neither surface nor tool mode.
  expect((await settings()).settings).not.toHaveProperty('toolMode');

  const turn = async () => {
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId,
      text: 'Say done.', leases: { hostTools: leaseId } });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status, JSON.stringify(run.outcome)).toBe('completed');
    await awaitLatestCodingMemoryReviewDrain(5_000);
    return turns[turns.length - 1]!;
  };

  const firstTurn = await turn();
  const entry = firstTurn.find(tool => tool.name === 'script_exec');
  expect(entry, 'script tool mode is the default and offers script_exec with callable leaves').toBeDefined();
  // script hides callable leaves (`open_ticket`) behind script_exec while keeping `scriptCallable: false` (`focus_window`) native.
  expect(firstTurn.map(tool => tool.name)).toContain('focus_window');
  expect(firstTurn.map(tool => tool.name)).not.toContain('open_ticket');
  expect(entry!.description).toContain('open_ticket');
  expect(entry!.description).not.toContain('focus_window');
  expect((await settings()).workModeLocked).toBe(true);

  // The work surface is fixed; the tool mode is still a choice at an idle boundary.
  await expect(client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { workMode: 'coding' } }))
    .rejects.toMatchObject({ kodaxCode: 'conflict' });
  const updated = await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { toolMode: 'direct' } });
  expect(updated.settings).toMatchObject({ workMode: 'agent', toolMode: 'direct' });
  expect((await settings()).settings).toMatchObject({ workMode: 'agent', toolMode: 'direct' });

  const direct = await turn();
  expect(direct.map(tool => tool.name)).toEqual(expect.arrayContaining(['open_ticket', 'focus_window']));
  expect(direct.some(tool => tool.name === 'script_exec')).toBe(false);

  // Clearing the override goes back to the default (`script`).
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { toolMode: null } });
  expect((await settings()).settings).not.toHaveProperty('toolMode');

  for (const patch of [{ workMode: 'script' }, { toolMode: 'code_mode' }, { toolMode: 'code_mode_only' }]) {
    await expect(client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: patch as never }))
      .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
  }
}, 120_000);

it('builds no repository intelligence for an Agent Session, where a Coding one builds it', async () => {
  const { client, sessionId, leaseId, workspace } = await openHost();
  const say = async (id: string) => {
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: id,
      text: 'Say done.', leases: { hostTools: leaseId } });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status, JSON.stringify(run.outcome)).toBe('completed');
    await awaitLatestCodingMemoryReviewDrain(5_000);
  };

  repoIntelligenceCalls.length = 0;
  await say(sessionId);
  expect(repoIntelligenceCalls).toEqual([]);

  // The same Host, the same project: only the surface differs, so the cost is the surface's.
  const { session: coder } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: coder.id,
    patch: { workMode: 'coding', permissionMode: 'full-access', provider: PROVIDER, model: PROVIDER } });
  await say(coder.id);
  expect(repoIntelligenceCalls.length).toBeGreaterThan(0);
}, 120_000);

it('tells the client back which of its tools a Script cell may call', async () => {
  const { lease } = await openHost();
  expect(lease.kind === 'host_tool' && lease.tools).toMatchObject([
    { name: 'open_ticket' }, { name: 'focus_window', scriptCallable: false },
  ]);
  expect(lease.kind === 'host_tool' && lease.tools[0]).not.toHaveProperty('scriptCallable');
}, 60_000);
