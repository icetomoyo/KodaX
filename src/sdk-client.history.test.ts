import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import type { LocalSessionView } from '@kodax-ai/host/internal/host-protocol/view';
import { createReplClientPlane } from './repl-host/plane.js';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { FileSessionStorage } from '@kodax-ai/repl';
import { createClassicPlaneDisplayDiffer } from '../packages/repl/src/interactive/classic-plane-display.js';
import { clientViewToHistoryItems, readFrozenClientPlaneItems } from '../packages/repl/src/ui/client-plane.js';

// One oversized assistant reply must stay above the Host's 128 KiB inline
// entry limit, so the history read takes the large-entry path.
const HUGE_BODY = `HUGE-BODY-MARKER ${'x'.repeat(140 * 1024)}`;

class HistoryProvider extends KodaXBaseProvider {
  readonly name = 'product-history-page-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_HISTORY_PAGE_TEST_KEY', model: 'product-history-page-test', supportsThinking: false,
  };
  async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const userText = typeof lastUser?.content === 'string'
      ? lastUser.content
      : JSON.stringify(lastUser?.content ?? '');
    const huge = userText.includes('HUGE-REQUEST');
    if (userText.includes('MCP-REQUEST')) return {
      textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
      toolBlocks: [{ type: 'tool_use', id: 'call-mcp-history', name: 'mcp_call', input: { id: 'mcp:demo:tool:huge' } }],
    };
    if (userText.includes('ERROR-REQUEST')) {
      return {
        textBlocks: [{ type: 'text', text: 'Checking two missing files.' }], thinkingBlocks: [],
        toolBlocks: [
          { type: 'tool_use', id: 'missing-a', name: 'read', input: { path: path.join(homeDir, 'absent-a.txt') } },
          { type: 'tool_use', id: 'missing-b', name: 'read', input: { path: path.join(homeDir, 'absent-b.txt') } },
        ], stopReason: 'tool_use',
      };
    }
    const tool = userText.includes('TOOL-REQUEST') && !userText.includes('previous response was truncated');
    return {
      textBlocks: [{ type: 'text', text: huge ? HUGE_BODY : `FACT-${userText.slice(-1)} acknowledged.` }],
      thinkingBlocks: [],
      toolBlocks: tool ? [{ type: 'tool_use', id: 'call-history-tool', name: 'bash', input: { command: 'echo tool-round-ok' } }] : [],
      stopReason: tool ? 'tool_use' : 'end_turn',
    };
  }
}

let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
let client: KodaXHostClient<'local'>;
let reconnect: KodaXHostClient<'local'> | undefined;

async function startHistoryHost(): Promise<void> {
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-history-page-test' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated history Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-history-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  client = await connectTestHost(host, paths);
}

async function closeHistoryHost(): Promise<void> {
  await client.close();
  await host.close();
  await runtime.close();
}

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-history-'));
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  vi.stubEnv('KODAX_MAX_OUTPUT_TOKENS', '10000');
  registerModelProvider('product-history-page-test', () => new HistoryProvider());
  vi.stubEnv('KODAX_PRODUCT_HISTORY_PAGE_TEST_KEY', 'test-only');
  await startHistoryHost();
});

afterEach(async () => {
  await reconnect?.close();
  reconnect = undefined;
  await closeHistoryHost();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function createSession(extra: { readonly mcpServers?: Record<string, Record<string, unknown>> } = {}): Promise<string> {
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, ...extra });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access', toolMode: 'direct' } });
  return session.id;
}

async function say(sessionId: string, inputId: string, text: string) {
  const { input } = await client.call('input.submit', { requestId: inputId, sessionId, text });
  return (await client.call('run.wait', { runId: input.runId! })).run;
}

const runRound = (sessionId: string, index: number, huge = false) =>
  say(sessionId, `round-${index}`, huge ? `HUGE-REQUEST ${index}` : `Ask round ${index}`);

/** The whole of one part of an item, walked a page at a time. */
async function readWhole(sessionId: string, itemId: string, part: 'text' | 'input' | 'output' = 'text'): Promise<string> {
  let whole = '';
  let cursor: string | undefined;
  do {
    const page = await client.call('item.read', { sessionId, itemId, part, ...(cursor !== undefined ? { cursor } : {}) });
    expect(page.text.length).toBeLessThanOrEqual(65_536);
    whole += page.text;
    cursor = page.nextCursor;
    if (cursor === undefined) expect(whole.length).toBe(page.total);
  } while (cursor !== undefined);
  return whole;
}

it('projects the actual request compaction capacity for root and worker Runs without enabling diagnostics', async () => {
  const sessionId = await createSession();
  const views: LocalSessionView[] = [];
  const observation = await client.observeSession(sessionId, { onView: view => views.push(view) });
  try {
    // The managed Worker counts Memory in its system messages, so no separate reserve is projected.
    await (await runtime.runs.start({ sessionId, prompt: 'Ask round 1' })).result;
    await expect.poll(() => views.at(-1)?.activity?.contextBudget?.scope).toBe('parent');
    const budget = views.at(-1)!.activity!.contextBudget!;
    expect(budget).toMatchObject({ scope: 'parent', provider: 'product-history-page-test', reservedMemoryTokens: 0, compaction: {
      enabled: true, triggerPercent: 75, triggerTokens: expect.any(Number), physicalCapacityTokens: expect.any(Number),
    } });
    expect(budget.compaction.physicalCapacityTokens).toBeLessThanOrEqual(budget.contextWindow - budget.reservedResponseTokens);
    const worker = await runtime.runs.start({ sessionId, prompt: 'Worker request', options: {
      context: { currentAgentId: '/root/scout', parentAgentId: '/root' },
    } });
    await worker.result;
    await expect.poll(() => views.at(-1)?.activity?.contextBudget?.scope).toBe('worker');
    expect(views.at(-1)?.activity?.contextBudget?.reservedMemoryTokens).toBe(0);
    // Root and worker Runs share the managed Worker, so they project the same capacity.
    expect(views.at(-1)?.activity?.contextBudget?.compaction.physicalCapacityTokens)
      .toBe(budget.compaction.physicalCapacityTokens);
  } finally { observation.close(); }
}, 30_000);

it('reads complete MCP originals over IPC and after Host restart while history keeps bounded previews', async () => {
  const body = JSON.stringify({ payload: 'x'.repeat(80_000), tail: 'MCP_TAIL_EVIDENCE' });
  const server = path.join(homeDir, 'mcp-server.cjs');
  await fs.writeFile(server, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line); if (message.id === undefined) return;
      let result = {};
      if (message.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
      if (message.method === 'tools/list') result = { tools: [{ name: 'huge', inputSchema: { type: 'object' } }] };
      if (message.method === 'tools/call') result = { content: [{ type: 'text', text: ${JSON.stringify(body)} }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    });
  `);
  vi.stubEnv('KODAX_TOOL_OUTPUT_DIR', path.join(homeDir, 'tool-results'));
  const sessionId = await createSession({ mcpServers: { demo: { type: 'stdio', command: process.execPath, args: [server] } } });
  expect(await say(sessionId, 'mcp-original', 'MCP-REQUEST')).toMatchObject({ phase: 'completed' });

  let original: string | undefined;
  for (const restart of [false, true]) {
    if (restart) {
      await closeHistoryHost();
      await startHistoryHost();
    }
    const page = await client.call('history.read', { sessionId });
    const item = page.items.find(entry => entry.tool?.callId === 'call-mcp-history')!;
    expect(item.tool?.outputSaved).toBe(true);
    expect(item.text.length).toBeLessThan(10_000);
    const preview = await readWhole(sessionId, item.id);
    expect(preview).toContain('KODAX_RESULT_INCOMPLETE');
    const history = await readWhole(sessionId, item.id, 'output');
    expect(history).toContain(body);
    expect(history).not.toContain('KODAX_RESULT_INCOMPLETE');
    if (original !== undefined) expect(history).toBe(original);
    original = history;
    // The engine names the item its own way and reads the same original.
    const engineItem = (await runtime.sessions.readHistory(sessionId)).items.find(entry => entry.tool?.callId === 'call-mcp-history')!;
    expect((await runtime.sessions.readHistoryEntry(sessionId, engineItem.id, { part: 'original', offset: 0 }))!.text)
      .toBe(original.slice(0, 65_536));

    // The REPL reads the view item through its v2 plane, and shows the bounded preview.
    const plane = createReplClientPlane(client, async () => undefined);
    const views: ClientSessionView[] = [];
    const stopObserving = await plane.observe(sessionId, view => views.push(view));
    try {
      const viewItem = views.at(-1)!.items.find(entry => entry.tool?.callId === 'call-mcp-history')!;
      expect(await readWhole(sessionId, viewItem.id, 'output')).toBe(original);
      expect(await readWhole(sessionId, viewItem.id)).toBe(preview);
      const lines: string[] = [];
      const display = createClassicPlaneDisplayDiffer(line => lines.push(line), (id, options) => plane.readItem!(sessionId, id, options));
      await display([]);
      await display([viewItem]);
      expect(lines.some(line => line.endsWith(preview))).toBe(true);
      const [frozen] = await readFrozenClientPlaneItems(plane, sessionId, clientViewToHistoryItems([viewItem]));
      expect(frozen?.type === 'tool_group' && frozen.tools[0]?.output === preview).toBe(true);
      if (restart) {
        await fs.rm(engineItem.tool!.outputPath!);
        await expect(client.call('item.read', { sessionId, itemId: item.id, part: 'output' }))
          .rejects.toMatchObject({ kodaxCode: 'not_found' });
      }
    } finally { stopObserving(); }
  }
}, 60_000);

it.each(['page', 'entry'] as const)('reads a prepared history %s across the next Run and its Host display checkpoint', async kind => {
  const sessionId = await createSession();
  await runRound(sessionId, 1);
  const earlier = await runtime.sessions.readHistory(sessionId);
  const earlierEntry = await runtime.sessions.readHistoryEntry(sessionId, earlier.items[0]!.id);
  let terminal = false;
  let checkpointWrite = false;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const subscription = runtime.events.subscribe({ sessionId, type: ['run.completed'] }, () => { terminal = true; });
  const mutate = FileSessionStorage.prototype.mutateUiHistory;
  const mutateSpy = vi.spyOn(FileSessionStorage.prototype, 'mutateUiHistory').mockImplementation(async function (this: FileSessionStorage, id, mutation) {
    try {
      return await mutate.call(this, id, (history, data) => {
        if (id === sessionId && terminal) checkpointWrite = true;
        return mutation(history, data);
      });
    } finally { checkpointWrite = false; }
  });
  const rename = fs.rename;
  const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (checkpointWrite && String(to).endsWith(`${sessionId}.jsonl`)) {
      entered();
      await gate;
    }
    return rename(from, to);
  });
  type ReadOutcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };
  let reading: Promise<ReadOutcome> | undefined;
  try {
    await runRound(sessionId, 2);
    await writing;
    let outcome: ReadOutcome | undefined;
    const request = kind === 'page' ? runtime.sessions.readHistory(sessionId)
      : runtime.sessions.readHistoryEntry(sessionId, earlier.items[0]!.id);
    reading = request.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ).then(result => { outcome = result; return result; });
    if (kind === 'entry') {
      // The Run rewrote the Session but kept this revision's prefix, so the entry stays readable
      // without waiting for the newest checkpoint, and after it.
      await expect(reading).resolves.toEqual({ ok: true, value: earlierEntry });
      release();
      await mutateSpy.mock.results.at(-1)?.value;
      await expect(runtime.sessions.readHistoryEntry(sessionId, earlier.items[0]!.id)).resolves.toEqual(earlierEntry);
      return;
    }
    // The newest page waits for the Host display checkpoint.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(outcome).toBeUndefined();
    release();
    await expect(reading).resolves.toMatchObject({ ok: true, value: { items: expect.arrayContaining([
      expect.objectContaining({ type: 'assistant', text: 'FACT-2 acknowledged.' }),
    ]) } });
  } finally {
    release();
    await Promise.allSettled(reading ? [reading] : []);
    subscription.close();
    renameSpy.mockRestore();
    mutateSpy.mockRestore();
  }
});

it('shares accepted input identity across history and observation for identical prompts', async () => {
  const sessionId = await createSession();
  for (const inputId of ['first-identical', 'second-identical']) await say(sessionId, inputId, 'Same prompt');
  const expected = [
    { text: 'Same prompt', inputIds: ['first-identical'] },
    { text: 'Same prompt', inputIds: ['second-identical'] },
  ];
  const page = await client.call('history.read', { sessionId });
  const historyUsers = page.items.filter(item => item.type === 'user');
  expect(historyUsers).toMatchObject(expected);
  let users: readonly { readonly id: string }[] = [];
  const observation = await client.observeSession(sessionId, { onView: (view) => {
    users = view.items.filter(item => item.type === 'user');
  } });
  try {
    expect(users).toMatchObject(expected);
    expect(users.map(item => item.id)).toEqual(historyUsers.map(item => item.id));
  } finally { observation.close(); }
});

it('preserves failed tool outcomes in history after the run settles', async () => {
  const sessionId = await createSession();
  await say(sessionId, 'errors', 'ERROR-REQUEST');
  const page = await client.call('history.read', { sessionId });
  const tools = page.items.filter((item) => item.type === 'tool');
  expect(tools).toHaveLength(2);
  expect(tools.map((item) => item.tool?.status)).toEqual(['error', 'error']);
  const second = tools.find((item) => item.tool?.callId === 'missing-b')!;
  expect(JSON.parse(await readWhole(sessionId, second.id, 'input'))).toEqual({ path: path.join(homeDir, 'absent-b.txt') });
  const output = await readWhole(sessionId, second.id);
  expect(output).toContain('absent-b.txt');
  expect(output).not.toContain('absent-a.txt');
  const pagedTools: typeof tools = [];
  let cursor: string | undefined;
  do {
    const single = await client.call('history.read', { sessionId, limit: 1, ...(cursor ? { cursor } : {}) });
    pagedTools.push(...single.items.filter((item) => item.type === 'tool'));
    cursor = single.nextCursor;
  } while (cursor !== undefined);
  expect(pagedTools.map((item) => ({ id: item.id, text: item.text, status: item.tool?.status })))
    .toEqual(tools.map((item) => ({ id: item.id, text: item.text, status: item.tool?.status })));
}, 30_000);

// Paging to the oldest page, cursors that keep their conversation, search and
// stable ids are host-rpc.test.ts "v2 history served by the v1 implementation".
// What stays here: an entry above the Host's inline limit, a reconnecting
// client's ids, and a tool's input read through the REPL's v2 plane.
it('reads an oversized entry whole, keeps ids for a new client, and reads tool input through the REPL plane', async () => {
  const sessionId = await createSession();
  await runRound(sessionId, 1);
  await runRound(sessionId, 2, true);

  const newest = await client.call('history.read', { sessionId });
  const huge = newest.items.find(item => item.type === 'assistant' && item.textTotal !== undefined)!;
  expect(huge.textTotal).toBeGreaterThanOrEqual(HUGE_BODY.length);
  expect(huge.text.length).toBeLessThan(HUGE_BODY.length);
  const whole = await readWhole(sessionId, huge.id);
  expect(whole.startsWith('HUGE-BODY-MARKER')).toBe(true);
  expect(whole).toBe(HUGE_BODY);
  expect(newest.items.some(item => item.text === 'Ask round 1')).toBe(true);

  // A freshly connected client reads the same items under the same ids.
  reconnect = await connectTestHost(host, resolveRuntimeDaemonPaths(homeDir));
  const reopened = await reconnect.call('history.read', { sessionId });
  expect(reopened.items.map(item => item.id)).toEqual(newest.items.map(item => item.id));

  // A real tool exchange pages as a tool item with copyable command and
  // output, and its raw tool parameters read back verbatim.
  await say(sessionId, 'tool-round', 'TOOL-REQUEST run the echo');
  const withTool = await client.call('history.read', { sessionId });
  const toolItem = withTool.items.find((item) => item.type === 'tool' && item.tool?.name === 'bash');
  expect(toolItem).toBeDefined();
  expect(toolItem!.tool!.inputText).toContain('echo tool-round-ok');
  expect(toolItem!.text).toContain('tool-round-ok');
  const toolInput = await readWhole(sessionId, toolItem!.id, 'input');
  expect(toolInput).toContain('"command"');
  expect(toolInput).toContain('echo tool-round-ok');
  const plane = createReplClientPlane(client, async () => undefined);
  let liveToolId: string | undefined;
  const stopObserving = await plane.observe(sessionId, view => {
    liveToolId = view.items.find(item => item.tool?.callId === 'call-history-tool')?.id;
  });
  try {
    expect(liveToolId).toBeDefined();
    const liveInput = await plane.readItem!(sessionId, liveToolId!, { part: 'input', offset: 0 });
    expect(JSON.parse(liveInput!.text)).toEqual({ command: 'echo tool-round-ok' });
  } finally { stopObserving(); }
}, 60_000);
