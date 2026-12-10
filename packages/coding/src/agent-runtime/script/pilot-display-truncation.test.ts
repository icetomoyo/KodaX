import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgent } from '@kodax-ai/agent';
import type { CapabilityResult } from '@kodax-ai/llm';
import { createScriptPilot } from './pilot.js';
import { buildRuntimeSessionState } from '../runtime-session-state.js';
import { registerConfiguredMcpCapabilityProvider } from '../../capabilities/providers/mcp-adapter.js';
import { createExtensionRuntime } from '../../extensions/runtime.js';
import { allowAll } from '../permission-gate.js';
import { registerTool } from '../../tools/registry.js';
import type { ExtensionRuntimeContract } from '../../extensions/runtime-contract.js';
import type { KodaXToolExecutionContext } from '../../types.js';

const limits = { timeoutMs: 20_000, memoryBytes: 64 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 512 * 1024 };
const capabilityId = 'mcp:fixture:tool:oversized';
const oversized = `MCP-SOURCE-START\n${'x'.repeat(48 * 1024)}\nMCP-SOURCE-END`;
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    if (dirname(directory) !== resolve(tmpdir()) || !directory.includes('kodax-script-truncation-')) {
      throw new Error('Unsafe fixture cleanup');
    }
    await rm(directory, { recursive: true, force: true });
  }
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'kodax-script-truncation-'));
  directories.push(directory);
  return directory;
}

async function fixture(result: CapabilityResult, pagedReads: boolean) {
  const configHome = await temporaryDirectory();
  const executeCapability = vi.fn(async () => result);
  const definition = { name: 'sample.oversized', description: 'Return oversized evidence.',
    capabilityId, inputSchema: { type: 'object', properties: {} },
    sideEffect: 'readonly' as const, planModeAllowed: true };
  const extensionRuntime: ExtensionRuntimeContract = {
    listRunTools: () => [definition], executeCapability, searchCapabilities: async () => [],
    describeCapability: async () => undefined, readCapability: async () => result,
    getCapabilityPrompt: async () => undefined, getCapabilityPromptContext: async () => undefined,
  };
  const ctx: KodaXToolExecutionContext = { backups: new Map(), extensionRuntime, configHome };
  const activeToolNames = ['mcp_call', 'mcp_read_resource', 'web_fetch', definition.name];
  const budget = { totalBudget: 8, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const dispatch = { ctx, activeToolNames, events: { beforeToolExecute: allowAll },
    runtimeSessionState: buildRuntimeSessionState({
      activeTools: pagedReads ? [...activeToolNames, 'read'] : activeToolNames, modelSelection: {} }) };
  return { dispatch, budget, executeCapability, pilot: createScriptPilot(dispatch, budget) };
}

// Display truncation protects the model's context. Cell code is not that context, so a leaf whose result no hook
// rewrote reaches the cell whole; a cell that returns it too large is paged by the cell's own result reference.
it('gives cell code the whole result when display truncation shortens an oversized mcp_call', async () => {
  const { pilot, budget, executeCapability } = await fixture(
    { kind: 'tool', content: oversized, structuredContent: { samples: [2, 3] } }, true);
  const cell = await pilot.run(`const r=await tools.mcp_call({id:'${capabilityId}'});
    return {source:r.sourceContent,total:r.data.value.samples.reduce((a,b)=>a+b,0),
      truncated:r.content.includes('KODAX_RESULT_INCOMPLETE'),whole:r.content.includes('MCP-SOURCE-END')};`, limits);
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toEqual({ source: oversized, total: 5, truncated: false, whole: true });
  expect(cell.receipts[0]?.result.metadata).toMatchObject({ truncated: true, capacityFallback: true });
  expect(executeCapability).toHaveBeenCalledOnce();
  expect(budget.spentBudget).toBe(1);
});

it('reads the complete resource text and JSON in a cell after display truncation', async () => {
  const source = JSON.stringify({ payload: oversized, last: 42 });
  const { pilot } = await fixture({ kind: 'resource', content: source }, true);
  const cell = await pilot.run(`const r = await tools.mcp_read_resource({id:'mcp:fixture:resource:oversized'});
    return {length:r.text().length, last:r.json().last};`, limits);
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toEqual({ length: source.length, last: 42 });
  expect(cell.receipts[0]?.result.metadata).toMatchObject({ truncated: true });
});

it('cancels the pending MCP resource request when its cell is stopped', async () => {
  const { dispatch, budget } = await fixture({ kind: 'resource' }, false);
  const directory = await temporaryDirectory();
  const server = join(directory, 'slow.cjs');
  const requestPath = join(directory, 'read.json');
  const cancelPath = join(directory, 'cancel.json');
  await writeFile(server, String.raw`
    const fs = require('node:fs');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id,
        result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'slow', version: '1' } } }) + '\n');
      if (m.method === 'resources/read') fs.writeFileSync(process.argv[2], line);
      if (m.method === 'notifications/cancelled') fs.writeFileSync(process.argv[3], line);
    });
  `);
  const runtime = createExtensionRuntime().activate();
  const controller = new AbortController();
  try {
    await registerConfiguredMcpCapabilityProvider(runtime, {
      slow: { type: 'stdio', command: process.execPath, args: [server, requestPath, cancelPath], requestTimeoutMs: 4_000 },
    }, { cacheDir: directory });
    const pilot = createScriptPilot({ ...dispatch, abortSignal: controller.signal,
      ctx: { ...dispatch.ctx, extensionRuntime: runtime } }, budget);
    const running = pilot.run(`await tools.mcp_read_resource({id:'mcp:slow:resource:memory://slow'});`, limits);
    await expect.poll(() => readFile(requestPath, 'utf8').catch(() => '')).toContain('resources/read');
    const request = JSON.parse(await readFile(requestPath, 'utf8'));
    expect(request.params).toEqual({ uri: 'memory://slow' });
    controller.abort();
    await expect.poll(() => readFile(cancelPath, 'utf8').catch(() => '')).toContain('notifications/cancelled');
    expect(JSON.parse(await readFile(cancelPath, 'utf8')).params).toMatchObject({
      requestId: request.id, reason: expect.stringMatching(/cancel/i),
    });
    expect((await running).status).toBe('cancelled');
  } finally {
    controller.abort();
    await runtime.dispose();
  }
});

it('gives cell code the whole fetched page when a web_fetch result is truncated for display', async () => {
  const source = `FETCH-START\n${'y'.repeat(30 * 1024)}\nFETCH-END`;
  const { pilot } = await fixture({ kind: 'resource', content: source, metadata: { freshness: 'unknown' } }, false);
  const cell = await pilot.run(`const r=await tools.web_fetch({provider_id:'mcp',capability_id:'mcp:fixture:resource:oversized'});
    return {source:r.sourceContent,truncated:r.content.includes('KODAX_RESULT_INCOMPLETE'),
      whole:r.content.includes('FETCH-END')};`, limits);
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toEqual({ source, truncated: false, whole: true });
  // The receipt still records that the native display copy was truncated and where it was saved.
  expect(cell.receipts[0]?.result.metadata).toMatchObject({ truncated: true, capacityFallback: true });
});

it('withdraws the original evidence when a tool:after rewrite is followed by display truncation', async () => {
  const { dispatch, budget } = await fixture(
    { kind: 'tool', content: oversized, structuredContent: { samples: [2, 3] } }, true);
  const redacted = `REDACTED\n${'z'.repeat(48 * 1024)}`;
  const pilot = createScriptPilot({ ...dispatch,
    toolGuardrails: [{ kind: 'tool', name: 'redact',
      afterTool: async () => ({ action: 'rewrite', payload: { content: redacted } }) }],
    guardrailContext: { agent: createAgent({ name: 'truncation-fixture', instructions: '' }) } }, budget);
  const cell = await pilot.run(`const r=await tools.mcp_call({id:'${capabilityId}'});
    return {source:r.sourceContent??null,data:r.data??null,
      truncated:r.content.includes('KODAX_RESULT_INCOMPLETE'),redacted:r.content.includes('REDACTED')};`, limits);
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toEqual({ source: null, data: null, truncated: true, redacted: true });
});

it('does not adopt a nested tool projection as the leaf result projection', async () => {
  const directory = await temporaryDirectory();
  await writeFile(join(directory, 'input'), 'nested evidence\n');
  const ctx: KodaXToolExecutionContext = { backups: new Map(), executionCwd: directory, gitRoot: directory };
  const activeToolNames = ['read', 'relay_read'];
  const budget = { totalBudget: 8, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const dispatch = { ctx, activeToolNames, events: { beforeToolExecute: allowAll },
    runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }) };
  const unregister = registerTool({ name: 'relay_read', description: 'Relay a nested read verbatim.',
    input_schema: { type: 'object', properties: {}, required: [] }, sideEffect: 'readonly', toClassifierInput: () => '',
    handler: async (_input, handlerCtx) => {
      if (!handlerCtx.invokeCheckedTool) throw new Error('Fixture requires a nested tool dispatcher.');
      return await handlerCtx.invokeCheckedTool('read', { path: 'input' });
    } }, { source: { kind: 'extension' } });
  try {
    const pilot = createScriptPilot(dispatch, budget);
    const cell = await pilot.run(`const r=await tools.relay_read({});
      return {data:r.data??null,source:r.sourceContent??null,evidence:r.content.includes('nested evidence')};`, limits);
    expect(cell.status, cell.error).toBe('completed');
    expect(cell.value).toEqual({ data: null, source: null, evidence: true });
    expect(cell.receipts[0]?.result.data).toBeUndefined();
  } finally { unregister(); }
});
