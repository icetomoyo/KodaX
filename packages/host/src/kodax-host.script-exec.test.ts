import { FileSessionStorage } from './session/storage.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdtemp, realpath, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import {
  awaitNoteWork,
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
import type { ScriptCellResult } from '../../coding/src/agent-runtime/script/cell.js';

// FEATURE_330 C2, Seam 1: an embedding Host runs a deterministic Script cell without a model turn.
const executor = vi.hoisted(() => ({ broken: false }));
vi.mock('../../coding/src/agent-runtime/script/cell.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../coding/src/agent-runtime/script/cell.js')>();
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
    if (tools.some(tool => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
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
  cleanup.push(async () => { await awaitNoteWork(5_000); unregister(); vi.unstubAllEnvs(); });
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
  return { client, sessionId: session.id, workspace };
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
  const appended = vi.spyOn(FileSessionStorage.prototype, 'appendSessionRecords');
  cleanup.push(async () => { appended.mockRestore(); });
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
  expect(item?.tool?.outputSaved).toBe(true);
  expect(appended.mock.calls.some(([, records]) => records.some(record => record.type === 'call.settled'))).toBe(true);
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
      if (tools.some(tool => tool.name === 'memory_reflect')) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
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

// Opt in on a dedicated runner. Fixture creation/removal is outside the measurement.
it.runIf(process.env.KODAX_HOST_STRESS === '1')('isolates five parallel searches from a second Session', async () => {
  let starts = 0;
  let ends = 0;
  const answers: string[] = [];
  const early: string[][] = [];
  const { client, sessionId, workspace } = await openHost(api => {
    api.hook('tool:before', ctx => { if (ctx.name === 'grep') starts++; });
    api.hook('tool:after', ctx => { if (ctx.name === 'grep') { ends++; answers.push(String(ctx.result.content)); } });
  });
  const dir = path.join(workspace, 'source');
  mkdirSync(dir);
  for (let i = 0; i < 50_000; i += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, j) =>
      writeFile(path.join(dir, `file-${i + j}.ts`), 'const sample = true;')));
  }
  mkdirSync(path.join(workspace, 'dist'));
  for (let i = 0; i < 3; i++) {
    const file = path.join(workspace, 'dist', `output-${i}.bin`);
    await writeFile(file, Buffer.alloc(8192));
    await truncate(file, 200 * 1024 * 1024);
  }
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
  const update = (id: string, mode: 'direct' | 'script') => client.call('session.settings.update', {
    sessionId: id, requestId: createRequestId(), patch: { provider: PROVIDER, model: PROVIDER, permissionMode: 'full-access', toolMode: mode },
  });
  await update(sessionId, 'script');
  await update(session.id, 'direct');
  const submit = () => client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'ping' });
  const warmup = await submit();
  await client.call('run.wait', { runId: warmup.input.runId! });
  const latencies: number[] = [];
  const stops: number[] = [];
  const controls: number[] = [];
  const trialDelays: number[] = [];
  let loop: ReturnType<typeof monitorEventLoopDelay> | undefined;
  const usableMs = process.platform === 'win32' ? 400 : 200;
  let attempts = 0;
  try {
    // The same submit while nothing else runs comes first. A shared runner stalls
    // whole trials without blocking the event loop: on one Windows runner eleven
    // trials in a row took two to four seconds while the Host stayed responsive.
    // A trial whose control is that slow measures the runner, so it is left out
    // and measured again, up to twice the trial count.
    while (latencies.length < 30 && attempts < 60) {
      const controlStart = performance.now();
      const { input: settled } = await submit();
      const control = performance.now() - controlStart;
      await client.call('run.wait', { runId: settled.runId! });
      attempts++;
      if (control >= usableMs) continue;
      controls.push(control);
      const trial = latencies.length;
      starts = 0;
      ends = 0;
      answers.length = 0;
      // One collector per trial: a collector enabled again after a pause records
      // that pause as a delay.
      loop = monitorEventLoopDelay({ resolution: 10 });
      loop.enable();
      const { run } = await startScript(client, sessionId, {
        code: "await Promise.all(Array.from({length:5}, () => tools.grep({pattern:'unmatched'})));",
      });
      await vi.waitFor(() => expect(starts).toBeGreaterThan(0), { interval: 10, timeout: 5000 });
      const start = performance.now();
      await update(session.id, trial % 2 ? 'direct' : 'script');
      const { input } = await submit();
      latencies.push(performance.now() - start);
      const stop = performance.now();
      const ended = ends;
      await client.call('run.stop', { requestId: createRequestId(), runId: run.id });
      const result = await client.call('run.wait', { runId: run.id, timeoutMs: 5000 });
      stops.push(performance.now() - stop);
      // A search whose root path check fails answers at once. Once all five have
      // answered, the Run ended by itself and the stop had nothing left to cancel.
      if (ended === 5) early.push(answers.slice());
      expect(result.run.outcome?.status, `trial ${trial}: ${starts} searches started, ${ended} answered before the stop`)
        .toMatch(ended === 5 ? /completed|cancelled|interrupted/ : /cancelled|interrupted/);
      await client.call('run.wait', { runId: input.runId! });
      loop.disable();
      trialDelays.push(loop.percentile(99) / 1e6);
    }
  } finally { loop?.disable(); }
  // The median trial keeps a stalled trial's delays with that trial.
  const delay = [...trialDelays].sort((a, b) => a - b)[Math.floor(trialDelays.length / 2)] ?? 0;
  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const medianLatency = sortedLatencies[Math.floor(sortedLatencies.length / 2)] ?? 0;
  const metrics = JSON.stringify({ attempts, controls, latencies, medianLatency, stops, trialDelays, delay, early });
  process.stdout.write(metrics + '\n');
  // A shared CI runner stalls whole trials: two of ten on one Linux runner took
  // 230 ms and 357 ms beside a 46 ms median. The case runs thirty trials and
  // leaves the slowest third of each series out of its per-trial bound, so
  // runner stalls do not fail it while a regression that slows a majority does.
  const slowestCounted = (values: readonly number[]) => [...values].sort((a, b) => a - b)
    .at(-Math.trunc(values.length / 3) - 1) ?? 0;
  const maxLatencyMs = process.platform === 'win32' ? 1200 : 200;
  const maxDelayMs = process.platform === 'win32' ? 100 : 50;
  expect(controls.length, `the idle submit took ${usableMs} ms or more in ${attempts - controls.length} of ${attempts} attempts: ${metrics}`)
    .toBeGreaterThanOrEqual(20);
  expect(medianLatency, metrics).toBeLessThan(usableMs);
  expect(slowestCounted(latencies), metrics).toBeLessThan(maxLatencyMs);
  expect(slowestCounted(stops), metrics).toBeLessThan(1000);
  expect(delay, metrics).toBeLessThan(maxDelayMs);
}, 390_000);

it.runIf(process.env.KODAX_HOST_STRESS === '1')('persists 200 large script leaves through the live Host', async () => {
  const body = 'report '.repeat(5500);
  const { client, sessionId } = await openHost(api => {
    api.hook('tool:after', ctx => ctx.name === 'read' ? { content: body } : undefined);
  });
  const times: number[] = [];
  let sessionsDir = '';
  const original = FileSessionStorage.prototype.appendSessionRecords;
  const spy = vi.spyOn(FileSessionStorage.prototype, 'appendSessionRecords').mockImplementation(async function (
    this: FileSessionStorage, id, records,
  ) {
    const start = performance.now();
    const found = await original.call(this, id, records);
    if (id === sessionId && records[0]?.type === 'call.settled') {
      times.push(performance.now() - start);
      sessionsDir = this.getSessionsDir();
      expect(Buffer.byteLength(JSON.stringify(records))).toBeLessThan(32 * 1024);
    }
    return found;
  });
  cleanup.push(async () => { spy.mockRestore(); });
  for (let i = 0; i < 4; i++) {
    const { run } = await startScript(client, sessionId, {
      code: "for (let i=0; i<50; i++) { const r=await tools.read({path:'report.txt'}); if (r.content.length!==38500) throw Error('short receipt'); }",
    });
    const ended = await client.call('run.wait', { runId: run.id });
    expect(ended.run.outcome?.status, JSON.stringify(ended.run.outcome)).toBe('completed');
  }
  expect(times).toHaveLength(200);
  const p99 = times.sort((a, b) => a - b)[197]!;
  const main = (await readdir(sessionsDir, { recursive: true })).find(name => path.basename(name) === sessionId + '.jsonl');
  const bytes = (await stat(path.join(sessionsDir, main!))).size;
  expect(bytes).toBeLessThan(2 * 1024 * 1024);
  process.stdout.write(JSON.stringify({ liveAppendP99: p99, max: times[199], bytes }) + '\n');
  // Windows NTFS + Defender filter overhead adds fixed per-lock/append latency
  // while keeping O(1) flat scaling; Linux CI keeps the strict 10ms ceiling.
  expect(p99).toBeLessThan(process.platform === 'win32' ? 35 : 10);
}, 180_000);
