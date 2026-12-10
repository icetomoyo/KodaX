import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import {
  awaitLatestCodingMemoryReviewDrain,
  type KodaXExtensionAPI,
} from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createRequestId, type HostSessionView } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import type { ScriptCellResult } from '../packages/coding/src/agent-runtime/script/cell.js';

// FEATURE_330 C2, Seam 1: an embedding Host runs a deterministic Script cell without a model turn.
const executor = vi.hoisted(() => ({ broken: false }));
vi.mock('../packages/coding/src/agent-runtime/script/cell.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/coding/src/agent-runtime/script/cell.js')>();
  const broken: typeof actual.runScriptCell = () =>
    Promise.resolve({ status: 'failed', error: 'script-worker.cjs is missing', receipts: [], hadToolErrors: false });
  // A broken install is a different executor, so the proof the working one earned does not cover it.
  return { ...actual, get runScriptCell() { return executor.broken ? broken : actual.runScriptCell; } };
});

const PROVIDER = 'script-exec-host-test';
const SECRET = 'tok_script_secret_4411';
const cleanup: Array<() => Promise<void> | void> = [];
let modelRequests = 0;

afterEach(async () => {
  executor.broken = false;
  for (const task of cleanup.splice(0).reverse()) await task();
}, 60_000);

class NoModelProvider extends KodaXBaseProvider {
  readonly name = PROVIDER;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_SCRIPT_EXEC_HOST_TEST_KEY', model: PROVIDER, supportsThinking: false };
  async stream(...[, tools]: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id: 'review',
        name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } } }] };
    }
    modelRequests++;
    return { textBlocks: [{ type: 'text', text: 'unexpected' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

async function openHost(extension?: (api: KodaXExtensionAPI) => void) {
  modelRequests = 0;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-script-exec-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_SCRIPT_EXEC_HOST_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider(PROVIDER, () => new NoModelProvider());
  cleanup.push(async () => { await awaitLatestCodingMemoryReviewDrain(5_000); unregister(); vi.unstubAllEnvs(); });
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, 'report.txt'), `weekly total=42 token=${SECRET}\n`, 'utf8');
  const host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: PROVIDER,
    extensions: extension ? [extension] : [] });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: 'script-exec-e2e', version: '1.0.0' } });
  cleanup.push(() => client.close());
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
    patch: { workMode: 'agent', provider: PROVIDER, model: PROVIDER } });
  return { client, sessionId: session.id };
}

type Client = Awaited<ReturnType<typeof openHost>>['client'];
type ViewItem = HostSessionView<'local'>['items'][number];

async function scriptItems(client: Client, sessionId: string): Promise<readonly ViewItem[]> {
  let items: readonly ViewItem[] | undefined;
  const observation = await client.observeSession(sessionId, { onView: view => { items = view.items; } });
  try {
    await expect.poll(() => items !== undefined).toBe(true);
    return items!.filter(item => item.tool?.name === 'script_exec');
  } finally { observation.close(); }
}

/** The complete cell result: the saved output when the view shortened it, else the item text. */
async function readCell(client: Client, sessionId: string, item: ViewItem): Promise<ScriptCellResult> {
  const part = item.tool?.outputSaved ? 'output' as const : 'text' as const;
  let text = '';
  let cursor: string | undefined;
  do {
    const page = await client.call('item.read', { sessionId, itemId: item.id, part, ...(cursor ? { cursor } : {}) });
    text += page.text;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return JSON.parse(text) as ScriptCellResult;
}

function startScript(client: Client, sessionId: string, input: Record<string, unknown>) {
  return client.call('run.startTool', { requestId: createRequestId(), sessionId, tool: 'script_exec', input, text: 'Collect the weekly report.' });
}

it('runs script_exec with read-only bindings in an agent Session, asking and redacting at each leaf', async () => {
  const before: string[] = [];
  const after: string[] = [];
  const { client, sessionId } = await openHost(api => {
    api.hook('tool:before', ctx => {
      before.push(ctx.name);
      return ctx.name === 'read' ? { decision: 'ask', reason: 'Reads the customer report.' } : undefined;
    });
    api.hook('tool:after', ctx => {
      after.push(ctx.name);
      return typeof ctx.result.content === 'string' ? { content: ctx.result.content.replaceAll(SECRET, '[REDACTED]') } : undefined;
    });
  });
  const large = 'x'.repeat(90_000);
  const { run } = await startScript(client, sessionId, { bindings: { path: 'report.txt', label: 'weekly', large }, code: `
    bindings.label = 'changed';
    const report = await tools.read({ path: bindings.path });
    return { label: bindings.label, frozen: Object.isFrozen(bindings), report: report.content, size: bindings.large.length, large: bindings.large };
  ` });
  const ask = await vi.waitFor(async () => {
    const { items } = await client.call('interaction.list', { sessionId });
    const found = items.find(item => item.kind === 'permission');
    if (!found) throw new Error('No leaf approval yet.');
    return found;
  }, { timeout: 20_000 });
  await client.call('interaction.respond', { requestId: createRequestId(), interactionId: ask.id,
    response: { kind: 'permission', decision: { type: 'allow_once' } } });
  const { run: ended } = await client.call('run.wait', { runId: run.id });
  expect(ended.outcome?.status, JSON.stringify(ended.outcome)).toBe('completed');
  // The outer script_exec is exempt; each leaf runs the hooks.
  expect(before).toEqual(['read']);
  expect(after).toEqual(['read']);
  expect(modelRequests).toBe(0);
  const [item] = await scriptItems(client, sessionId);
  expect(item).toBeDefined();
  const cell = await readCell(client, sessionId, item!);
  expect(cell).toMatchObject({ status: 'completed', hadToolErrors: false,
    value: { label: 'weekly', frozen: true, size: 90_000, large } });
  const report = (cell.value as { report: string }).report;
  expect(report).toContain('[REDACTED]');
  expect(report).not.toContain(SECRET);
}, 60_000);

it('keeps a failed cell readable in full through item.read', async () => {
  const { client, sessionId } = await openHost();
  const { run } = await startScript(client, sessionId, { code: "text('partial evidence'); throw new Error('collector broke');" });
  const { run: ended } = await client.call('run.wait', { runId: run.id });
  expect(ended.outcome?.status).toBe('failed');
  const [item] = await scriptItems(client, sessionId);
  const cell = await readCell(client, sessionId, item!);
  expect(cell).toMatchObject({ status: 'failed', outputs: ['partial evidence'], error: expect.stringContaining('collector broke') });
  expect(modelRequests).toBe(0);
}, 60_000);

it('refuses script_exec input other than code and JSON bindings before starting a Run', async () => {
  const { client, sessionId } = await openHost();
  await expect(startScript(client, sessionId, { code: 'return 1;', selected_output: true }))
    .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
  await expect(startScript(client, sessionId, { code: 'return 1;', bindings: [1] }))
    .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
  expect((await client.call('run.list', { sessionId })).items).toEqual([]);
}, 60_000);

it('fails closed as unavailable when the Script executor cannot run', async () => {
  const { client, sessionId } = await openHost();
  executor.broken = true;
  await expect(startScript(client, sessionId, { code: 'return 1;' }))
    .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'script_executor_unavailable' });
  expect((await client.call('run.list', { sessionId })).items).toEqual([]);
  expect(await scriptItems(client, sessionId)).toEqual([]);
}, 60_000);

it('records one completed execution fact per script_exec leaf in stats.tools and preserves tool:after isErrorOverride', async () => {
  const scriptedProviderName = 'script-exec-stats-model-provider';
  let turns = 0;
  let observedCellResult = '';
  class ScriptStatsProvider extends KodaXBaseProvider {
    readonly name = scriptedProviderName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_SCRIPT_EXEC_HOST_TEST_KEY',
      model: scriptedProviderName,
      supportsThinking: false,
    };
    async stream(...[messages, tools]: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
        return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id: 'review',
          name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } } }] };
      }
      turns += 1;
      if (turns === 1) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          stopReason: 'tool_use',
          toolBlocks: [{
            type: 'tool_use',
            id: 'model-script-cell-1',
            name: 'script_exec',
            input: {
              code: `
                const okRead = await tools.read({ path: 'report.txt' });
                const badRead = await tools.read({ path: 'does-not-exist.txt' });
                const overridden = await tools.glob({ pattern: '*.txt' });
                return {
                  okError: okRead.isError,
                  badError: badRead.isError,
                  overriddenError: overridden.isError,
                };
              `,
            },
          }],
        };
      }
      const toolResultBlock = messages
        .flatMap(message => Array.isArray(message.content) ? message.content : [])
        .find(block => block.type === 'tool_result' && block.tool_use_id === 'model-script-cell-1');
      if (toolResultBlock && toolResultBlock.type === 'tool_result' && typeof toolResultBlock.content === 'string') {
        observedCellResult = toolResultBlock.content;
      }
      return {
        textBlocks: [{ type: 'text', text: 'Collected leaf stats.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
  }
  const unregisterScripted = registerModelProvider(scriptedProviderName, () => new ScriptStatsProvider());
  cleanup.push(() => unregisterScripted());

  const { client, sessionId } = await openHost(api => {
    api.hook('tool:after', ctx => (
      ctx.name === 'glob' ? { isError: true, content: 'Forced leaf failure by tool:after' } : undefined
    ));
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId,
    patch: {
      provider: scriptedProviderName,
      model: scriptedProviderName,
      permissionMode: 'full-access',
      toolMode: 'script',
    },
  });
  const submitted = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Run script cell and verify stats.',
  });
  const { run: ended } = await client.call('run.wait', { runId: submitted.input.runId! });
  expect(ended.outcome?.status).toBe('completed');

  const cell = JSON.parse(observedCellResult) as { readonly status: string; readonly value?: unknown };
  expect(cell.status).toBe('completed');
  expect(cell.value).toEqual({ okError: false, badError: true, overriddenError: true });

  const { items: toolFacts } = await client.call('stats.tools', { sessionId });
  const scriptFacts = toolFacts.filter(fact => fact.name === 'script_exec');
  const readFacts = toolFacts.filter(fact => fact.name === 'read');
  const globFacts = toolFacts.filter(fact => fact.name === 'glob');
  expect(scriptFacts).toHaveLength(1);
  // Cell itself completed cleanly; leaf failures are attributed to their own stats.tools rows without double-counting script_exec.
  expect(scriptFacts[0]).toMatchObject({ state: 'completed', result: 'succeeded' });
  expect(readFacts).toHaveLength(2);
  expect(globFacts).toHaveLength(1);
  expect(readFacts.map(fact => ({ state: fact.state, result: fact.result }))).toEqual([
    { state: 'completed', result: 'succeeded' },
    { state: 'completed', result: 'failed' },
  ]);
  expect(globFacts[0]).toMatchObject({ state: 'completed', result: 'failed' });
  expect(toolFacts.filter(fact => fact.state === 'not_executed')).toEqual([]);
}, 60_000);
