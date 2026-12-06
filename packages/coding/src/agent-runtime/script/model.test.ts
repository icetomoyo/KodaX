import { expect, it, vi } from 'vitest';
import type { RunnableTool } from '@kodax-ai/agent';
import { withScriptModelTool, canReadWithModelTools, projectScriptModelTools, getScriptModelContracts, buildScriptModelDescription, closeScriptModelSession, withScriptModeGuidance } from './model.js';
import { fitToolSchemasToContext } from '../tool-exposure-planner.js';
import { getToolDefinition } from '../../tools/index.js';
import type { ScriptCellResult } from './cell.js';

const noReader = () => { throw new Error('No receipt in this test.'); };
it('discloses outer async helper lifetime in the callable code contract', async () => {
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [],
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  try {
    const entry = agent.tools!.find(tool => tool.name === 'script_exec')!;
    expect(JSON.stringify(entry.input_schema)).toMatch(/await or return.*async helper calls.*cell body/i);
    // Host bindings are an embedder input only; the model never sees or sends them.
    expect(Object.keys((entry.input_schema as { properties: object }).properties)).not.toContain('bindings');
  } finally { await closeScriptModelSession(agent); }
});

it('rejects overlapping cells recoverably and separates cancellation request from completed cleanup', async () => {
  let finish!: () => void;
  let signal: AbortSignal | undefined;
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async (_code, caller, scope) => {
    signal = caller.abortSignal;
    await new Promise<void>(resolve => { finish = resolve; });
    return { cellId: scope.cellId, status: 'cancelled', receipts: [], hadToolErrors: false };
  }, noReader, 'code_mode_only');
  const exec = agent.tools!.find(tool => tool.name === 'script_exec') as RunnableTool;
  const wait = agent.tools!.find(tool => tool.name === 'script_wait') as RunnableTool;
  const first = JSON.parse(String((await exec.execute({ code: 'pending', yield_time_ms: 0 }, { agent })).content));
  expect(first).toMatchObject({ status: 'running', cleanupComplete: false });
  expect((await exec.execute({ code: 'overlap' }, { agent })).isError).toBe(true);
  expect((await wait.execute({ cell_id: first.cellId, cursor: -1, cancel: true }, { agent })).isError).toBe(true);
  expect(signal?.aborted).toBe(false);
  expect(JSON.parse(String((await wait.execute({ cell_id: first.cellId, cancel: true, yield_time_ms: 0 }, { agent })).content)))
    .toMatchObject({ status: 'cancelling', cleanupComplete: false });
  expect(signal?.aborted).toBe(true);
  finish();
  expect(JSON.parse(String((await wait.execute({ cell_id: first.cellId }, { agent })).content)))
    .toMatchObject({ status: 'cancelled', cleanupComplete: true });
  await closeScriptModelSession(agent);
});

it('keeps native shell available for background execution outside the foreground-only Script cell', () => {
  const tools = ['read', 'bash', 'undo'].map(name => getToolDefinition(name)!);
  const agent = withScriptModelTool({ name: 'worker', instructions: '', tools }, { backups: new Map() }, tools.slice(0, 2),
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  const visible = projectScriptModelTools(agent, agent.tools!);
  expect(visible.map(tool => tool.name)).toEqual(['bash', 'undo', 'script_exec', 'script_wait', 'script_read']);
  expect(visible[0]).toEqual(tools[1]);
});

it('keeps native image receipts multimodal without treating guest-returned paths as trusted images', async () => {
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => ({
    status: 'completed', hadToolErrors: false, value: { type: 'image', path: 'untrusted.png' },
    receipts: [{ id: 1, name: 'read', input: { path: 'trusted.png' }, result: {
      content: [{ type: 'text', text: 'Actual image' }, { type: 'image', path: 'trusted.png', mediaType: 'image/png' }],
    } }],
  }), noReader, 'code_mode_only');
  const tool = agent.tools?.find(tool => tool.name === 'script_exec') as RunnableTool;
  const result = await tool.execute({ code: 'return {};' }, { agent });
  expect(Array.isArray(result.content)).toBe(true);
  if (typeof result.content === 'string') throw new Error('Images must remain typed');
  expect(result.content.filter(block => block.type === 'image')).toEqual([{ type: 'image', path: 'trusted.png', mediaType: 'image/png' }]);
  expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"name":"read"') });
  expect(result.metadata?.scriptReadPaths).toEqual(['trusted.png']);
});

it('closes the parent model binding after a host persistence failure but permits invalid argument correction', async () => {
  const run = vi.fn(async () => { throw new Error('receipt persistence failed'); });
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], run, noReader, 'code_mode_only');
  const tool = agent.tools![0] as RunnableTool;
  expect((await tool.execute({ code: 1 }, { agent })).isError).toBe(true);
  expect(run).not.toHaveBeenCalled();
  await expect(tool.execute({ code: 'return 1' }, { agent })).rejects.toThrow('receipt persistence failed');
  expect((await tool.execute({ code: 'return 2' }, { agent })).content).toContain('Script cells are closed');
  expect(run).toHaveBeenCalledTimes(1);
});

it('does not advertise an uncallable bridge when Script contracts exceed a small context envelope', () => {
  const native = ['tool_call', 'tool_search', 'tool_describe'].map(name => getToolDefinition(name)!);
  const script = { name: 'script_exec', description: 'Complete callable leaf schema '.repeat(2000),
    input_schema: { type: 'object' as const, properties: { code: { type: 'string' } } } };
  const fitted = fitToolSchemasToContext([...native, script], { contextWindow: 8192, reservedResponseTokens: 1000, systemTokens: 700 });
  expect(fitted).toContainEqual(script);
  expect(fitted.find(tool => tool.name === 'tool_describe')?.description).not.toContain('script_exec');
});

it('recognizes paged read only when a real Script read binding is in the presented menu', () => {
  const worker = { name: 'worker', instructions: '', tools: [getToolDefinition('read')!] };
  const script = withScriptModelTool(worker, { backups: new Map() }, worker.tools, async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  const menu = projectScriptModelTools(script, script.tools!);
  expect(menu.map(tool => tool.name)).toEqual(['script_exec', 'script_wait', 'script_read']);
  expect(canReadWithModelTools(script, menu)).toBe(true);
  expect(canReadWithModelTools(script, [])).toBe(false);
  expect(canReadWithModelTools(worker, menu)).toBe(false);
  expect(canReadWithModelTools(worker, worker.tools)).toBe(true);
});

it('tells the shared Worker prompt where leaf tools run only when the Script entry is presented', () => {
  const tools = ['read', 'bash', 'tool_call'].map(name => getToolDefinition(name)!);
  const worker = { name: 'worker', instructions: '', tools };
  const script = withScriptModelTool(worker, { backups: new Map() }, tools.slice(0, 2),
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  const menu = projectScriptModelTools(script, script.tools!);
  const system = withScriptModeGuidance(script, menu, 'BASE');
  expect(system).toMatch(/^BASE\n\nSCRIPT MODE\n/);
  expect(system).toContain('run inside `script_exec` as tools["NAME"](input)');
  expect(system).toContain('because the cell keeps raw output out of the conversation');
  // code_mode_only refuses bridged leaf calls, so the prompt must not offer tool_call as a route to them.
  expect(system).not.toContain('tool_call');
  expect(withScriptModeGuidance(worker, worker.tools, 'BASE')).toBe('BASE');
});

it('exposes structured leaf contracts only behind the unchanged visible Script entry', () => {
  const leaves = [{ ...getToolDefinition('read')!, input_schema: structuredClone(getToolDefinition('read')!.input_schema) }];
  const worker = { name: 'worker', instructions: '', tools: leaves };
  const script = withScriptModelTool(worker, { backups: new Map() }, leaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  const menu = projectScriptModelTools(script, script.tools!);
  const bound = getScriptModelContracts(script, menu)!;
  expect(bound.leaves).toEqual(leaves);
  expect(bound.entry.description).toBe(buildScriptModelDescription(bound.leaves, 'code_mode_only'));
  expect(getScriptModelContracts(worker, menu)).toBeUndefined();
  expect(getScriptModelContracts(script, [])).toBeUndefined();
  const replaced = [{ ...menu[0]!, description: 'Host custom script entry' }];
  expect(getScriptModelContracts(script, replaced)).toBeUndefined();
  expect(canReadWithModelTools(script, replaced)).toBe(false);
  const withoutEntry = script.tools!.filter(tool => tool.name !== 'script_exec');
  expect(projectScriptModelTools(script, withoutEntry)).toBe(withoutEntry);
  leaves[0]!.description = 'Mutation after binding';
  expect(getScriptModelContracts(script, menu)!.leaves[0]!.description).toBe(getToolDefinition('read')!.description);
});

it('pairs each unchanged leaf schema with its exact executable namespace path', () => {
  const leaves = ['lookup_record', 'inventory.lookup-v2', '读取', 'default', 'quote"name'].map(name => ({
    name, description: 'An authorized generic lookup.',
    input_schema: { type: 'object' as const, properties: { key: { type: 'string' } }, required: ['key'] },
  }));
  const original = structuredClone(leaves);
  const description = buildScriptModelDescription(leaves, 'code_mode_only');
  for (const leaf of leaves) {
    expect(description).toContain(`tools[${JSON.stringify(leaf.name)}](input): ${JSON.stringify(leaf)}`);
  }
  expect(leaves).toEqual(original);
  expect(description).not.toContain('unlisted_tool');
});

it('returns what the code selected, failed calls in full and one entry per successful call', async () => {
  const body = 'raw search output line\n'.repeat(400);
  const cell: ScriptCellResult = { cellId: 'compact', status: 'completed', hadToolErrors: true,
    value: { selected: 'useful evidence' }, outputs: ['emitted by text()'],
    receipts: [
      { id: 1, name: 'grep', input: { pattern: 'value' }, result: { content: body } },
      { id: 2, name: 'edit', input: { path: 'file.ts' }, result: { content: 'unique anchor not found', isError: true } },
      { id: 3, name: 'read', input: { path: 'a.ts' }, result: { content: '     1\tsource\n[Showing lines 1-1. Continue with offset=2]',
        metadata: { scriptModelContent: '[Showing lines 1-1. Continue with offset=2]' } } },
    ] };
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => cell, noReader, 'code_mode_only');
  try {
    const result = await (agent.tools![0] as RunnableTool).execute({ code: 'return {}' }, { agent });
    const visible = JSON.parse(String(result.content));
    expect(visible).toMatchObject({ cellId: 'compact', status: 'completed', value: { selected: 'useful evidence' }, outputs: ['emitted by text()'] });
    expect(visible).not.toHaveProperty('receipts');
    expect(visible.calls).toEqual([
      { id: 1, name: 'grep', chars: body.length },
      { id: 2, name: 'edit', isError: true, content: 'unique anchor not found' },
      { id: 3, name: 'read', chars: cell.receipts[2]!.result.content.length, notes: '[Showing lines 1-1. Continue with offset=2]' },
    ]);
    expect(String(result.content)).not.toContain('raw search output');
    expect(result.isError).toBe(true);
  } finally { await closeScriptModelSession(agent); }
});

it('keeps successful results reachable through script_read, which every Script binding offers', async () => {
  const leaf = { content: 'full original body' };
  const readReceipt = vi.fn(() => ({ status: 'settled', text: JSON.stringify({ input: { q: 1 }, result: leaf }) }));
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => ({
    cellId: 'kept', status: 'completed', hadToolErrors: false, receipts: [{ id: 1, name: 'lookup', input: { q: 1 }, result: leaf }],
  }), readReceipt, 'code_mode');
  try {
    const entry = agent.tools!.find(tool => tool.name === 'script_exec') as RunnableTool;
    expect(Object.keys((entry.input_schema as { properties: object }).properties)).toEqual(['code', 'yield_time_ms']);
    expect(String((await entry.execute({ code: 'await lookup({q:1});' }, { agent })).content)).not.toContain('full original body');
    const reader = agent.tools!.find(tool => tool.name === 'script_read') as RunnableTool;
    const page = JSON.parse(String((await reader.execute({ cell_id: 'kept', call_id: 1 }, { agent })).content));
    expect(JSON.parse(page.text).result).toEqual(leaf);
    expect(readReceipt).toHaveBeenCalledWith('kept', 1, undefined);
  } finally { await closeScriptModelSession(agent); }
});

it.each([
  { toolMode: 'code_mode_only' as const, refused: true },
  { toolMode: 'code_mode' as const, refused: false },
])('refuses bridged calls to cell leaves only in code_mode_only ($toolMode)', async ({ toolMode, refused }) => {
  const execute = vi.fn(async () => ({ content: 'bridged result' }));
  const bridge = { ...getToolDefinition('tool_call')!, execute } as RunnableTool;
  const leaves = [getToolDefinition('read')!];
  const agent = withScriptModelTool({ name: 'worker', instructions: '', tools: [bridge] }, { backups: new Map() }, leaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, toolMode);
  try {
    const tool = agent.tools!.find(item => item.name === 'tool_call') as RunnableTool;
    const toLeaf = await tool.execute({ name: 'read', input: { path: 'a.ts' } }, { agent });
    expect(toLeaf.isError === true).toBe(refused);
    if (refused) expect(toLeaf.content).toContain('tools["read"](input)');
    // A tool the cell does not bind stays reachable through the bridge.
    expect((await tool.execute({ name: 'mcp_lookup', input: {} }, { agent })).content).toBe('bridged result');
    expect(execute).toHaveBeenCalledTimes(refused ? 1 : 2);
  } finally { await closeScriptModelSession(agent); }
});

it('lists only callable names in the coexisting code_mode entry and keeps the leaves natively callable', () => {
  const tools = ['read', 'bash', 'grep'].map(name => getToolDefinition(name)!);
  const worker = { name: 'worker', instructions: '', tools };
  const script = withScriptModelTool(worker, { backups: new Map() }, tools, async () => ({
    status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode');
  const menu = projectScriptModelTools(script, script.tools!);
  expect(menu.map(tool => tool.name)).toEqual(['read', 'bash', 'grep', 'script_exec', 'script_wait', 'script_read']);
  expect(menu.slice(0, 3)).toEqual(tools);
  const entry = menu.find(tool => tool.name === 'script_exec')!;
  expect(entry.description).toContain('read, bash, grep');
  // Schemas stay where the model already reads them; repeating them would double the request.
  for (const tool of tools) expect(entry.description).not.toContain(JSON.stringify(tool.input_schema));
  expect(entry.description).not.toContain('JSON Schema');
  expect(entry.description).toContain('tool_search and tool_describe');
  // A deferred tool is not bound to the cell, so it must not appear as callable there.
  expect(entry.description).not.toContain('lsp_definition');
  expect(getScriptModelContracts(script, menu)!.toolMode).toBe('code_mode');
});

it('keeps the hidden-leaf contract of code_mode_only when no tool mode is named', () => {
  const tools = ['read', 'grep'].map(name => getToolDefinition(name)!);
  const worker = { name: 'worker', instructions: '', tools };
  const script = withScriptModelTool(worker, { backups: new Map() }, tools,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, 'code_mode_only');
  const menu = projectScriptModelTools(script, script.tools!);
  expect(menu.map(tool => tool.name)).toEqual(['script_exec', 'script_wait', 'script_read']);
  const entry = menu.find(tool => tool.name === 'script_exec')!;
  expect(entry.description).toBe(buildScriptModelDescription(tools, 'code_mode_only'));
  expect(entry.description).toContain('Callable contracts (JSON Schema):');
  expect(entry.description).toContain(JSON.stringify(tools[0]));
});

it('teaches the direct-or-cell choice in code_mode and where hidden leaves live in code_mode_only', () => {
  const tools = ['read', 'tool_call'].map(name => getToolDefinition(name)!);
  const worker = { name: 'worker', instructions: '', tools };
  const bind = (toolMode: 'code_mode' | 'code_mode_only') => withScriptModelTool(worker, { backups: new Map() },
    tools.slice(0, 1), async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader, toolMode);
  const coexisting = bind('code_mode');
  const coexistingSystem = withScriptModeGuidance(coexisting, projectScriptModelTools(coexisting, coexisting.tools!), 'BASE');
  expect(coexistingSystem).toMatch(/^BASE\n\nSCRIPT MODE\n/);
  expect(coexistingSystem).toContain('Call a native tool directly when one call answers the question.');
  expect(coexistingSystem).toContain('because the cell keeps raw output out of the conversation');
  expect(coexistingSystem).not.toContain('this request does not list natively');
  expect(coexistingSystem).not.toContain('tool_call');
  const only = bind('code_mode_only');
  const onlySystem = withScriptModeGuidance(only, projectScriptModelTools(only, only.tools!), 'BASE');
  expect(onlySystem).toContain('this request does not list natively');
  expect(onlySystem).not.toContain('Call a native tool directly when one call answers the question.');
});
