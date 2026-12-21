import { expect, it, vi } from 'vitest';
import type { RunnableTool } from '@kodax-ai/agent';
import { withScriptModelTool, canReadWithModelTools, projectScriptModelTools, getScriptModelContracts, buildScriptModelDescription, closeScriptModelSession, withScriptModeGuidance } from './model.js';
import { fitToolSchemasToContext } from '../tool-exposure-planner.js';
import { getToolDefinition } from '../../tools/index.js';
import { runScriptCell, type ScriptCellResult } from './cell.js';

const noReader = () => { throw new Error('No receipt in this test.'); };
it('discloses outer async helper lifetime in the callable code contract', async () => {
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [],
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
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
  }, noReader);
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
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  const visible = projectScriptModelTools(agent, agent.tools!);
  expect(visible.map(tool => tool.name)).toEqual(['bash', 'undo', 'script_exec', 'script_wait', 'script_read']);
  expect(visible[0]).toEqual(tools[1]);
});

it('folds bash into script_exec and blocks direct native bash when host sets allowBackgroundShell: false', async () => {
  const bashExecute = vi.fn(async () => ({ content: 'should not run directly' }));
  const tools = [
    getToolDefinition('read')!,
    { ...getToolDefinition('bash')!, execute: bashExecute } as RunnableTool,
    getToolDefinition('undo')!,
  ];
  const agent = withScriptModelTool(
    { name: 'worker', instructions: '', tools },
    { backups: new Map(), allowBackgroundShell: false },
    tools.slice(0, 2),
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }),
    noReader,
  );
  try {
    const visible = projectScriptModelTools(agent, agent.tools!);
    expect(visible.map(tool => tool.name)).toEqual(['undo', 'script_exec', 'script_wait', 'script_read']);
    const wrappedBash = agent.tools!.find(tool => tool.name === 'bash') as RunnableTool;
    const directAttempt = await wrappedBash.execute({ command: 'echo hi' }, { agent });
    expect(directAttempt.isError).toBe(true);
    expect(String(directAttempt.content)).toContain('tools["bash"]');
    expect(bashExecute).not.toHaveBeenCalled();
  } finally {
    await closeScriptModelSession(agent);
  }
});

it('keeps native image receipts multimodal without treating guest-returned paths as trusted images', async () => {
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => ({
    status: 'completed', hadToolErrors: false, value: { type: 'image', path: 'untrusted.png' },
    receipts: [{ id: 1, name: 'read', input: { path: 'trusted.png' }, result: {
      content: [{ type: 'text', text: 'Actual image' }, { type: 'image', path: 'trusted.png', mediaType: 'image/png' }],
    } }],
  }), noReader);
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
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], run, noReader);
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
  const script = withScriptModelTool(worker, { backups: new Map() }, worker.tools, async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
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
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  const menu = projectScriptModelTools(script, script.tools!);
  const system = withScriptModeGuidance(script, menu, 'BASE');
  expect(system).toMatch(/^BASE\n\nSCRIPT MODE\n/);
  expect(system).toContain('run inside `script_exec` via `await tools["NAME"](input)`');
  expect(system).toContain('r.text()');
  // script mode refuses bridged leaf calls, so the prompt must not offer tool_call as a route to them.
  expect(system).not.toContain('tool_call');
  expect(withScriptModeGuidance(worker, worker.tools, 'BASE')).toBe('BASE');
});

it('exposes structured leaf contracts only behind the unchanged visible Script entry', () => {
  const leaves = [{ ...getToolDefinition('read')!, input_schema: structuredClone(getToolDefinition('read')!.input_schema) }];
  const worker = { name: 'worker', instructions: '', tools: leaves };
  const script = withScriptModelTool(worker, { backups: new Map() }, leaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  const menu = projectScriptModelTools(script, script.tools!);
  const bound = getScriptModelContracts(script, menu)!;
  expect(bound.leaves).toEqual(leaves);
  expect(bound.entry.description).toBe(buildScriptModelDescription(bound.leaves));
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

it('pairs each leaf TypeScript signature with its exact executable namespace path', () => {
  const leaves = ['lookup_record', 'inventory.lookup-v2', '读取', 'default', 'quote"name'].map(name => ({
    name, description: 'An authorized generic lookup.',
    input_schema: { type: 'object' as const, properties: { key: { type: 'string' }, limit: { type: 'integer', minimum: 1 } }, required: ['key'] },
  }));
  const original = structuredClone(leaves);
  const description = buildScriptModelDescription(leaves);
  expect(description).toContain('Callable tools (TypeScript signatures; each call resolves to a Leaf):');
  expect(description).toContain('type Leaf<T = unknown> = { isError: boolean; text(): string; json(): T;');
  for (const leaf of leaves) {
    expect(description).toContain(`tools[${JSON.stringify(leaf.name)}](input: { key: string; /** (min 1) */ limit?: number }): Promise<Leaf>`);
  }
  expect(leaves).toEqual(original);
  expect(description).not.toContain('unlisted_tool');
  expect(description).not.toContain('Callable contracts (JSON Schema):');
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
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => cell, noReader);
  try {
    const result = await (agent.tools![0] as RunnableTool).execute({ code: 'return {}' }, { agent });
    const visible = JSON.parse(String(result.content));
    expect(visible).toMatchObject({ cellId: 'compact', status: 'completed', value: { selected: 'useful evidence' }, outputs: ['emitted by text()'] });
    expect(visible).not.toHaveProperty('receipts');
    expect(visible).not.toHaveProperty('settledCallsNote');
    expect(visible.calls).toEqual([
      { id: 1, name: 'grep', chars: body.length },
      { id: 2, name: 'edit', isError: true, content: 'unique anchor not found' },
      { id: 3, name: 'read', chars: cell.receipts[2]!.result.content.length, notes: '[Showing lines 1-1. Continue with offset=2]' },
    ]);
    expect(String(result.content)).not.toContain('raw search output');
    expect(result.isError).toBe(true);
  } finally { await closeScriptModelSession(agent); }
});

it('includes compact input, preview and non-replay note for settled calls when a cell fails', async () => {
  const cell: ScriptCellResult = { cellId: 'failed-after-write', status: 'failed', error: 'SyntaxError: unexpected token', hadToolErrors: false,
    receipts: [
      { id: 1, name: 'send_reminder', input: { account_id: 'acct-1042' }, result: { content: 'Reminder queued: rem-0001 for acct-1042.' } },
      { id: 2, name: 'write_huge', input: { path: 'a.txt', body: 'x'.repeat(500) }, result: { content: 'y'.repeat(300) } },
    ] };
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => cell, noReader);
  try {
    const result = await (agent.tools![0] as RunnableTool).execute({ code: 'return {}' }, { agent });
    const visible = JSON.parse(String(result.content));
    expect(visible.settledCallsNote).toContain('already took effect; do not replay');
    expect(visible.calls[0]).toEqual({
      id: 1, name: 'send_reminder', input: { account_id: 'acct-1042' },
      chars: 'Reminder queued: rem-0001 for acct-1042.'.length,
      preview: 'Reminder queued: rem-0001 for acct-1042.',
    });
    expect(typeof visible.calls[1].input).toBe('string');
    expect(visible.calls[1].input.endsWith('...')).toBe(true);
    expect(visible.calls[1].preview).toBe(`${'y'.repeat(160)}...`);
    expect(result.isError).toBe(true);
  } finally { await closeScriptModelSession(agent); }
});

it('keeps successful results reachable through script_read, which every Script binding offers', async () => {
  const leaf = { content: 'full original body' };
  const readReceipt = vi.fn(() => ({ status: 'settled', text: JSON.stringify({ input: { q: 1 }, result: leaf }) }));
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [], async () => ({
    cellId: 'kept', status: 'completed', hadToolErrors: false, receipts: [{ id: 1, name: 'lookup', input: { q: 1 }, result: leaf }],
  }), readReceipt);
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

it('refuses bridged calls to cell leaves in script mode while leaving non-cell tools reachable', async () => {
  const execute = vi.fn(async () => ({ content: 'bridged result' }));
  const bridge = { ...getToolDefinition('tool_call')!, execute } as RunnableTool;
  const leaves = [getToolDefinition('read')!];
  const agent = withScriptModelTool({ name: 'worker', instructions: '', tools: [bridge] }, { backups: new Map() }, leaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  try {
    const tool = agent.tools!.find(item => item.name === 'tool_call') as RunnableTool;
    const toLeaf = await tool.execute({ name: 'read', input: { path: 'a.ts' } }, { agent });
    expect(toLeaf.isError).toBe(true);
    expect(toLeaf.content).toContain('tools["read"](input)');
    // A tool the cell does not bind stays reachable through the bridge.
    expect((await tool.execute({ name: 'mcp_lookup', input: {} }, { agent })).content).toBe('bridged result');
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { await closeScriptModelSession(agent); }
});

it('refuses direct native calls to hidden cell leaves in script mode while keeping bash callable', async () => {
  const readExec = vi.fn(async () => ({ content: 'native read' }));
  const bashExec = vi.fn(async () => ({ content: 'native bash' }));
  const readTool = { ...getToolDefinition('read')!, execute: readExec } as RunnableTool;
  const bashTool = { ...getToolDefinition('bash')!, execute: bashExec } as RunnableTool;
  const agent = withScriptModelTool({ name: 'worker', instructions: '', tools: [readTool, bashTool] }, { backups: new Map() },
    [readTool, bashTool], async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  try {
    const wrappedRead = agent.tools!.find(item => item.name === 'read') as RunnableTool;
    const wrappedBash = agent.tools!.find(item => item.name === 'bash') as RunnableTool;
    const directRead = await wrappedRead.execute({ path: 'a.ts' }, { agent });
    expect(directRead.isError).toBe(true);
    expect(directRead.content).toContain('tools["read"](input)');
    expect(readExec).not.toHaveBeenCalled();
    expect((await wrappedBash.execute({ command: 'echo ok' }, { agent })).content).toBe('native bash');
    expect(bashExec).toHaveBeenCalledOnce();
  } finally { await closeScriptModelSession(agent); }
});

it('describes the guest-only cell deadline accurately in script_exec and script_wait contracts', async () => {
  const leaves = [getToolDefinition('read')!];
  const description = buildScriptModelDescription(leaves);
  expect(description).toContain('60s guest deadline (admitted host calls run under their own timeout)');
  expect(description).not.toContain('cell deadline');
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, leaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  try {
    const wait = agent.tools!.find(tool => tool.name === 'script_wait')!;
    expect(wait.description).toContain('Observation timeouts do not extend the guest deadline.');
    expect(wait.description).not.toContain('cell deadline');
  } finally { await closeScriptModelSession(agent); }
});

it('keeps script_wait running across guest timeoutMs for an admitted host tool and drains immediately on cancel', async () => {
  const shortLimits = { timeoutMs: 600, memoryBytes: 16 * 1024 * 1024, maxCalls: 4, maxTransferBytes: 64 * 1024 };
  let aborted = false;
  let cleanedUp = false;
  const agent = withScriptModelTool({ name: 'worker', instructions: '' }, { backups: new Map() }, [],
    (code, caller, scope) => runScriptCell({
      code,
      toolNames: ['slow'],
      limits: shortLimits,
      signal: caller.abortSignal,
      onCall: async call => { scope.onCall?.(call); },
      onReceipt: async receipt => { scope.onReceipt?.(receipt); },
      onOutput: async text => { scope.onOutput?.(text); },
      onYield: () => { scope.onYield?.(); },
      invoke: async (_name, input, signal) => {
        const ms = Number(input.ms ?? 800);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener('abort', () => {
            aborted = true;
            clearTimeout(timer);
            setTimeout(() => { cleanedUp = true; resolve(); }, 20);
          }, { once: true });
        });
        return signal.aborted ? { content: '[Tool Error] cancelled', isError: true } : { content: 'slow-done' };
      },
    }), noReader);
  try {
    const exec = agent.tools!.find(tool => tool.name === 'script_exec') as RunnableTool;
    const wait = agent.tools!.find(tool => tool.name === 'script_wait') as RunnableTool;

    const started = JSON.parse(String((await exec.execute({
      code: 'const r = await tools.slow({ ms: 1600 }); return r.content;',
      yield_time_ms: 0,
    }, { agent })).content));
    expect(started).toMatchObject({ status: 'running', cleanupComplete: false });

    // Observe past guest timeoutMs (600ms): the admitted tool must remain running cleanly.
    const mid = JSON.parse(String((await wait.execute({
      cell_id: started.cellId, cursor: started.cursor, yield_time_ms: 800,
    }, { agent })).content));
    expect(mid).toMatchObject({ status: 'running', cleanupComplete: false });
    expect(JSON.stringify(mid)).not.toMatch(/[\u4e00-\u9fff]/);

    const finished = JSON.parse(String((await wait.execute({
      cell_id: started.cellId, cursor: mid.cursor, yield_time_ms: 3_000,
    }, { agent })).content));
    expect(finished).toMatchObject({ status: 'completed', cleanupComplete: true, value: 'slow-done' });

    // Start another long admitted tool and cancel via script_wait after guest timeoutMs has elapsed.
    const second = JSON.parse(String((await exec.execute({
      code: 'return (await tools.slow({ ms: 5000 })).content;',
      yield_time_ms: 0,
    }, { agent })).content));
    await new Promise(resolve => setTimeout(resolve, 750));
    const cancelled = JSON.parse(String((await wait.execute({
      cell_id: second.cellId, cursor: second.cursor, cancel: true, yield_time_ms: 2_000,
    }, { agent })).content));
    expect(cancelled).toMatchObject({ status: 'cancelled', cleanupComplete: true });
    expect(aborted).toBe(true);
    expect(cleanedUp).toBe(true);
  } finally { await closeScriptModelSession(agent); }
});

it('renders outputSchema into Promise<Leaf<T>> with byte-stable aliases and capability-gates default script prompts', () => {
  const statefulLeaves = [
    {
      name: 'desktop_click',
      description: 'Click a desktop element.',
      sideEffect: 'mutates-network',
      input_schema: {
        type: 'object' as const,
        properties: {
          selector: { type: 'string', description: 'Target selector' },
          button: { enum: ['left', 'right'] },
          modifiers: { type: 'array', items: { type: 'string' } },
          timeoutMs: { type: 'integer', minimum: 0 },
        },
        required: ['selector'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          clicked: { type: 'boolean' },
          focusedWindow: { type: 'string' },
          coordinates: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
          },
        },
        required: ['clicked'],
      },
    },
    {
      name: 'desktop_type',
      description: 'Type text.',
      sideEffect: 'mutates-network',
      input_schema: {
        type: 'object' as const,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  ];

  const desc1 = buildScriptModelDescription(statefulLeaves);
  const desc2 = buildScriptModelDescription(statefulLeaves);
  expect(desc1).toBe(desc2);
  expect(desc1).toContain('type DesktopClickInput = {\n');
  expect(desc1).toContain('tools["desktop_click"](input: DesktopClickInput): Promise<Leaf<');
  expect(desc1).toContain('tools["desktop_type"](input: { text: string }): Promise<Leaf>');
  expect(desc1).toContain('Side effect: mutates-network.');
  // Stateful-only toolset must not encourage Promise.all, multi-page sample scraping, or mention shell/undo.
  expect(desc1).not.toContain('Promise.all(');
  expect(desc1).not.toContain('Unknown multi-page formats');
  expect(desc1).not.toContain('one short sample');
  expect(desc1).not.toContain('Foreground shell only');
  expect(desc1).not.toContain('undo run natively');

  const agent = withScriptModelTool({ name: 'worker', instructions: '', tools: statefulLeaves }, { backups: new Map() }, statefulLeaves,
    async () => ({ status: 'completed', receipts: [], hadToolErrors: false }), noReader);
  const menu = projectScriptModelTools(agent, agent.tools!);
  const compactGuidance = withScriptModeGuidance(agent, menu, 'BASE');
  expect(compactGuidance).toContain('SCRIPT MODE');
  expect(compactGuidance).not.toContain('web_fetch');
  expect(compactGuidance).not.toContain('one short sample');

  // Full coding/retrieval toolset retains concurrency, multi-page store guidance, and shell/undo framing.
  const codingLeaves = ['read', 'bash'].map((name) => getToolDefinition(name)!);
  const codingDesc = buildScriptModelDescription(codingLeaves);
  expect(codingDesc).toContain('Promise.all(');
  expect(codingDesc).toContain('Unknown multi-page formats');
  expect(codingDesc).toContain('Foreground shell only; agent control tools and undo run natively.');

  // Multi-scope toolset with no unscoped parallel readonly tools states per-scope serialization + cross-scope concurrency accurately.
  const multiScopeLeaves = [
    { name: 'desktop_click', description: 'Desktop click.', sideEffect: 'mutates-network', serialScope: 'desktop', input_schema: { type: 'object' as const, properties: {} } },
    { name: 'browser_open', description: 'Browser open.', sideEffect: 'mutates-network', serialScope: 'browser', input_schema: { type: 'object' as const, properties: {} } },
  ];
  const multiScopeDesc = buildScriptModelDescription(multiScopeLeaves);
  expect(multiScopeDesc).toContain('tools sharing the same `serialScope` run sequentially in call order; independent scopes may run concurrently via `Promise.all(...)`');
  expect(multiScopeDesc).not.toContain('tools in this session run sequentially in call order');

  // Mixed toolset (ordinary readonly + >=2 distinct scopes) accurately describes both readonly and cross-scope concurrency.
  const mixedScopeLeaves = [
    ...multiScopeLeaves,
    { name: 'lookup_status', description: 'Read status.', sideEffect: 'readonly', input_schema: { type: 'object' as const, properties: {} } },
  ];
  const mixedScopeDesc = buildScriptModelDescription(mixedScopeLeaves);
  expect(mixedScopeDesc).toContain('use `Promise.all(...)` for independent readonly calls and independent `serialScope`s; calls sharing a `serialScope` (and unscoped mutations) run sequentially in call order');
  expect(mixedScopeDesc).not.toContain('; mutations run in order.');
});

it('capability-gates script.description.reading based on typed Leaf<T> coverage without drifting untyped coding prompts', () => {
  const typedSchema = {
    type: 'object',
    properties: { ok: { type: 'boolean' }, title: { type: 'string' } },
    required: ['ok'],
  };
  const allTypedLeaves = [
    {
      name: 'ui_snapshot',
      description: 'Capture UI state.',
      sideEffect: 'readonly',
      serialScope: 'ui',
      input_schema: { type: 'object' as const, properties: {} },
      outputSchema: typedSchema,
    },
    {
      name: 'ui_click',
      description: 'Click element.',
      sideEffect: 'mutates-network',
      serialScope: 'ui',
      input_schema: { type: 'object' as const, properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: typedSchema,
    },
  ];
  const allTypedDesc = buildScriptModelDescription(allTypedLeaves);
  expect(allTypedDesc).toContain('every call resolves to a typed `Leaf<T>`. Check `r.isError` first');
  expect(allTypedDesc).toContain('call `r.json()`');
  expect(allTypedDesc).not.toContain('strips retrieval headers and line numbers');
  expect(allTypedDesc).not.toContain('only for JSON responses');

  // Mixed non-retrieval session (some typed Leaf<T>, some plain Leaf): drops retrieval/HTML noise while covering both json() and text().
  const mixedStatefulDesc = buildScriptModelDescription([
    allTypedLeaves[0]!,
    {
      name: 'ui_note',
      description: 'Write plain note.',
      sideEffect: 'mutates-network',
      input_schema: { type: 'object' as const, properties: { text: { type: 'string' } }, required: ['text'] },
    },
  ]);
  expect(mixedStatefulDesc).toContain('Check `r.isError` first');
  expect(mixedStatefulDesc).toContain('`r.json()` for typed `Leaf<T>`');
  expect(mixedStatefulDesc).toContain('`r.text()` for plain-text responses');
  expect(mixedStatefulDesc).not.toContain('strips retrieval headers and line numbers');

  // Coding/retrieval session retains exact existing retrieval/line-number reading wording.
  const codingDesc = buildScriptModelDescription([getToolDefinition('read')!, getToolDefinition('bash')!]);
  expect(codingDesc).toContain('strips retrieval headers and line numbers; use for HTML, prose, and plain-text write confirmations');

  // An oversized outputSchema that degrades to untyped Leaf must not falsely claim every call resolves to Leaf<T>.
  const hugeProps: Record<string, { type: string; description: string }> = {};
  for (let i = 0; i < 200; i++) {
    hugeProps[`field_${i}`] = { type: 'string', description: 'Long description '.repeat(4) };
  }
  const degradedDesc = buildScriptModelDescription([
    {
      name: 'huge_output_tool',
      description: 'Tool whose outputSchema exceeds the char guardrail.',
      input_schema: { type: 'object' as const, properties: {} },
      outputSchema: { type: 'object', properties: hugeProps },
    },
  ]);
  expect(degradedDesc).not.toContain('every call resolves to a typed `Leaf<T>`');
});
