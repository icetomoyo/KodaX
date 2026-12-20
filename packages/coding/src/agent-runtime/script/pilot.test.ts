import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createScriptPilot } from './pilot.js';
import { buildRuntimeSessionState } from '../runtime-session-state.js';
import { markRegistryManagedAgent } from '../../tools/model-tool-definition.js';
import { getRegisteredToolDefinition, getToolDefinition, listBuiltinToolDefinitions, listToolDefinitions, registerTool } from '../../tools/registry.js';
import { isToolDiscoverable } from '../../tools/tool-search.js';
import type { ExtensionRuntimeContract, RunScopedToolDefinition } from '../../extensions/runtime-contract.js';
import type { KodaXEvents, KodaXToolExecutionContext, ManagedMutationTracker } from '../../types.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../../extensions/runtime.js';
import { createResearchEvidenceTracker } from '../../task-engine/_internal/managed-task/craft-reflection.js';

it('shares canonical leaf text before serialization only for an explicitly supplied ordinary root', () => {
  const ctx: KodaXToolExecutionContext = { backups: new Map() };
  const activeToolNames = ['glob', 'bash'];
  const dispatch = { ctx, activeToolNames, events: {},
    runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }) };
  const budget = { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const root = markRegistryManagedAgent({ name: 'worker', instructions: '',
    tools: activeToolNames.map(name => getToolDefinition(name)!) }, ctx);
  const baseline = createScriptPilot(dispatch, budget).tools;
  const projected = createScriptPilot(dispatch, budget, root).tools;
  expect(projected.find(tool => tool.name === 'glob')!.description).toBe('Find file paths by glob.');
  expect(baseline.find(tool => tool.name === 'glob')!.description).toBe(getToolDefinition('glob')!.description);
  const shell = projected.find(tool => tool.name === 'bash')!;
  expect(shell.description).toContain('Foreground commands only');
  expect(shell.description).not.toContain('Long commands: run_in_background');
  expect(shell.description).toContain('recoverable artifact preview');
  expect(shell.input_schema.properties.run_in_background).toEqual({ type: 'boolean', const: false, description: 'Must be false in this Script pilot.' });
  expect(getToolDefinition('bash')!.input_schema.properties.run_in_background).not.toHaveProperty('const');
  expect(budget.spentBudget).toBe(0);
  for (const context of [{ ...ctx, currentAgentId: 'child' }, { ...ctx, toolVisibilityPolicy: () => true }]) {
    expect(createScriptPilot({ ...dispatch, ctx: context }, budget, root).tools).toEqual(baseline);
  }
  const unmarked = markRegistryManagedAgent({ ...root }, ctx);
  expect(createScriptPilot(dispatch, budget, unmarked).tools).toEqual(baseline);
  const override = markRegistryManagedAgent({ ...root,
    tools: root.tools!.map(tool => tool.name === 'glob' ? { ...tool, description: 'Host-specific glob contract' } : tool) }, ctx);
  expect(createScriptPilot(dispatch, budget, override).tools.find(tool => tool.name === 'glob'))
    .toEqual(baseline.find(tool => tool.name === 'glob'));
  const unregister = registerTool({ ...getRegisteredToolDefinition('glob')!, description: 'Host-defined glob', handler: async () => 'host' }, { source: { kind: 'extension' } });
  try { expect(createScriptPilot(dispatch, budget, root).tools.map(tool => tool.name)).toEqual(['bash']); }
  finally { unregister(); }
});

const SCRIPT_CALLABLE_BUILTINS = ['read', 'grep', 'glob', 'edit', 'write', 'insert_after_anchor', 'bash', 'changed_scope', 'changed_diff',
  'repo_overview', 'semantic_lookup', 'cyclic_dependencies', 'relationship_scan', 'module_context',
  'symbol_context', 'process_context', 'impact_estimate',
  'lsp_definition', 'lsp_hover', 'lsp_references', 'lsp_document_symbols', 'lsp_workspace_symbols',
  'lsp_implementation', 'lsp_incoming_calls', 'lsp_outgoing_calls',
  'session_history_search', 'session_history_read', 'kodax_manual', 'web_search', 'web_fetch',
  'mcp_search', 'mcp_describe', 'mcp_call', 'mcp_read_resource', 'mcp_get_prompt'];

function pilotFor(activeToolNames: string[], ctx: KodaXToolExecutionContext = { backups: new Map() }) {
  return createScriptPilot({ ctx, activeToolNames, events: {},
    runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }) },
  { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });
}

it('admits exactly the builtins that declare scriptCallable', () => {
  const builtins = listBuiltinToolDefinitions();
  expect(builtins.filter(tool => tool.scriptCallable === true).map(tool => tool.name).sort())
    .toEqual([...SCRIPT_CALLABLE_BUILTINS].sort());
  expect(builtins.filter(tool => tool.scriptCallable !== undefined && tool.scriptCallable !== true)).toEqual([]);
  const ctx: KodaXToolExecutionContext = { backups: new Map() };
  const leaves = pilotFor(builtins.map(tool => tool.name), ctx).tools.map(tool => tool.name);
  expect([...leaves].sort()).toEqual(SCRIPT_CALLABLE_BUILTINS.filter(name => isToolDiscoverable(name, ctx)).sort());
  for (const outside of ['scaffold_tool', 'activate_tool', 'stage_self_modify', 'todo_create', 'tool_call', 'spawn_agent']) {
    expect(leaves).not.toContain(outside);
  }
});

it('keeps an extension tool marked scriptCallable false directly callable but out of cells', () => {
  const handler = async () => 'ok';
  const disposers = [
    registerTool({ name: 'host_inline_probe', description: 'Probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', handler }),
    registerTool({ name: 'host_direct_probe', description: 'Probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', scriptCallable: false, handler }),
  ];
  try {
    expect(pilotFor(['read', 'host_inline_probe', 'host_direct_probe']).tools.map(tool => tool.name))
      .toEqual(['read', 'host_inline_probe']);
    expect(getToolDefinition('host_direct_probe')).not.toHaveProperty('scriptCallable');
    expect(listToolDefinitions().some(tool => 'scriptCallable' in tool)).toBe(false);
    expect(listToolDefinitions().some(tool => 'deferLoading' in tool)).toBe(false);
  } finally { for (const dispose of disposers) dispose(); }
});

it('excludes deferLoading true extension tools from cells only when builtin tool_search and tool_call are active and discoverable', () => {
  const handler = async () => 'ok';
  const disposers = [
    registerTool({ name: 'host_resident_probe', description: 'Resident probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', handler }),
    registerTool({ name: 'host_deferred_probe', description: 'Deferred probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', deferLoading: true, handler }),
    registerTool({ name: 'host_not_deferred_probe', description: 'Explicitly resident probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', deferLoading: false, handler }),
  ];
  try {
    const baseTools = ['read', 'host_resident_probe', 'host_deferred_probe', 'host_not_deferred_probe'];
    // Both builtin bridge tools active & discoverable -> deferLoading: true is excluded from cells.
    const leaves = pilotFor([...baseTools, 'tool_search', 'tool_call']).tools;
    expect(leaves.map(tool => tool.name)).toEqual(['read', 'host_resident_probe', 'host_not_deferred_probe']);
    expect(getToolDefinition('host_deferred_probe')).not.toHaveProperty('deferLoading');
    expect(listToolDefinitions().some(tool => 'deferLoading' in tool)).toBe(false);
    expect(leaves.some(leaf => 'deferLoading' in leaf)).toBe(false);

    // Absent tool_search or tool_call -> deferLoading: true is ignored (same as deferLoading: false).
    expect(pilotFor(baseTools).tools.map(tool => tool.name)).toEqual(baseTools);
    expect(pilotFor([...baseTools, 'tool_search']).tools.map(tool => tool.name)).toEqual(baseTools);
    expect(pilotFor([...baseTools, 'tool_call']).tools.map(tool => tool.name)).toEqual(baseTools);

    // Excluded via context policy -> deferLoading: true is ignored.
    expect(
      pilotFor([...baseTools, 'tool_search', 'tool_call'], { backups: new Map(), excludeTools: ['tool_search'] }).tools
        .map(tool => tool.name),
    ).toEqual(baseTools);
    expect(
      pilotFor([...baseTools, 'tool_search', 'tool_call'], { backups: new Map(), excludeTools: ['tool_call'] }).tools
        .map(tool => tool.name),
    ).toEqual(baseTools);

    // Shadowed by a non-builtin extension tool -> deferLoading: true is ignored.
    const unregisterShadow = registerTool({
      name: 'tool_search',
      description: 'Extension search.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler,
    }, { source: { kind: 'extension', id: 'shadow-search' } });
    try {
      expect(pilotFor([...baseTools, 'tool_search', 'tool_call']).tools.map(tool => tool.name)).toEqual(baseTools);
    } finally {
      unregisterShadow();
    }
  } finally { for (const dispose of disposers) dispose(); }
});

it('keeps a run-scoped host tool marked scriptCallable false out of cells and gates deferLoading true on builtin tool_search + tool_call', () => {
  const tool = (name: string, options?: { scriptCallable?: boolean; deferLoading?: boolean }): RunScopedToolDefinition => ({
    name,
    description: 'Host probe.',
    inputSchema: { type: 'object', properties: {} },
    capabilityId: `fixture:${name}`,
    sideEffect: 'readonly',
    planModeAllowed: true,
    ...(options?.scriptCallable === undefined ? {} : { scriptCallable: options.scriptCallable }),
    ...(options?.deferLoading === undefined ? {} : { deferLoading: options.deferLoading }),
  });
  const extensionRuntime = {
    listRunTools: () => [
      tool('lease_inline'),
      tool('lease_explicit', { scriptCallable: true }),
      tool('lease_direct', { scriptCallable: false }),
      tool('lease_deferred', { deferLoading: true }),
      tool('lease_not_deferred', { deferLoading: false }),
    ],
  } as unknown as ExtensionRuntimeContract;
  const leaseNames = ['lease_inline', 'lease_explicit', 'lease_direct', 'lease_deferred', 'lease_not_deferred'];
  // With builtin bridge active, both scriptCallable: false and deferLoading: true stay out of cells.
  const leavesWithBridge = pilotFor(
    [...leaseNames, 'tool_search', 'tool_call'],
    { backups: new Map(), extensionRuntime },
  ).tools;
  expect(leavesWithBridge.map(leaf => leaf.name)).toEqual(['lease_inline', 'lease_explicit', 'lease_not_deferred']);
  expect(leavesWithBridge.some(leaf => 'scriptCallable' in leaf || 'deferLoading' in leaf)).toBe(false);

  // Without bridge, deferLoading: true is ignored while scriptCallable: false is still respected.
  const leavesWithoutBridge = pilotFor(
    leaseNames,
    { backups: new Map(), extensionRuntime },
  ).tools;
  expect(leavesWithoutBridge.map(leaf => leaf.name)).toEqual([
    'lease_inline',
    'lease_explicit',
    'lease_deferred',
    'lease_not_deferred',
  ]);
});

describe('the cell deadline and a person deciding on a leaf', () => {
  const limits = { timeoutMs: 400, memoryBytes: 16 * 1024 * 1024, maxCalls: 4, maxTransferBytes: 64 * 1024 };
  const decide = <T>(answer: T) => () => new Promise<T>(resolve => { setTimeout(() => resolve(answer), 900); });
  function pilotWith(events: KodaXEvents) {
    return createScriptPilot({ ctx: { backups: new Map() }, activeToolNames: ['host_decided_probe'], events,
      runtimeSessionState: buildRuntimeSessionState({ activeTools: ['host_decided_probe'], modelSelection: {} }) },
    { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });
  }
  function registerProbe() {
    return registerTool({ name: 'host_decided_probe', description: 'Probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', handler: async () => 'decided' });
  }

  it('pauses while the permission callback waits for a person and still completes post-approval JS loops', async () => {
    const dispose = registerProbe();
    try {
      const result = await pilotWith({ beforeToolExecute: decide(true) })
        .run(`
          const content = (await tools.host_decided_probe({})).content;
          let sum = 0;
          for (let i = 0; i < 100_000; i++) sum += i % 7;
          return { content, sum };
        `, limits);
      expect(result.status, result.error).toBe('completed');
      expect(result.value).toEqual({ content: 'decided', sum: 299_995 });
    } finally { dispose(); }
  });

  it('pauses while an extension ask waits for a person and still completes post-approval JS loops', async () => {
    const dispose = registerProbe();
    const runtime = createExtensionRuntime();
    runtime.registerHook('tool:before', () => ({ decision: 'ask', reason: 'Confirm the probe.' }),
      { source: { kind: 'runtime', id: 'probe', label: 'probe' } });
    try {
      const result = await withExtensionRuntimeContext(() => pilotWith({ beforeToolExecute: async () => true,
        requestToolApproval: decide(true) }).run(`
          const content = (await tools.host_decided_probe({})).content;
          let sum = 0;
          for (let i = 0; i < 100_000; i++) sum += i % 7;
          return { content, sum };
        `, limits), runtime);
      expect(result.status, result.error).toBe('completed');
      expect(result.value).toEqual({ content: 'decided', sum: 299_995 });
    } finally { dispose(); await runtime.dispose(); }
  });

  it('pauses while an admitted host tool runs past the guest deadline and completes JS post-processing', async () => {
    const dispose = registerTool({ name: 'host_decided_probe', description: 'Probe.', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', handler: decide('late') });
    try {
      const result = await pilotWith({ beforeToolExecute: async () => true })
        .run(`
          const content = (await tools.host_decided_probe({})).content;
          let sum = 0;
          for (let i = 0; i < 100_000; i++) sum += i % 7;
          return { content, sum };
        `, limits);
      expect(result.status, result.error).toBe('completed');
      expect(result.value).toEqual({ content: 'late', sum: 299_995 });
    } finally { dispose(); }
  });

  it('lets a folded foreground bash command exceed the guest deadline under its own timeout', async () => {
    const pilot = createScriptPilot({
      ctx: { backups: new Map(), allowBackgroundShell: false },
      activeToolNames: ['bash'],
      events: { beforeToolExecute: async () => true },
      runtimeSessionState: buildRuntimeSessionState({ activeTools: ['bash'], modelSelection: {} }),
    }, { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });
    const command = `"${process.execPath}" -e "setTimeout(() => console.log('bash-ok'), 750)"`;
    const result = await pilot.run(`
      const out = await tools.bash({ command: ${JSON.stringify(command)}, timeout: 10 });
      let sum = 0;
      for (let i = 0; i < 50_000; i++) sum += i % 5;
      return { isError: out.isError, text: out.text().trim(), sum };
    `, limits);
    expect(result.status, result.error).toBe('completed');
    expect(result.value).toEqual({ isError: false, text: expect.stringContaining('bash-ok'), sum: 100_000 });
  });

  it('still interrupts a guest infinite loop while a slow admitted tool is in flight and aborts the tool', async () => {
    let aborted = false;
    let cleanedUp = false;
    let markStarted: (() => void) | undefined;
    const probeStarted = new Promise<void>(resolve => { markStarted = resolve; });
    const disposeProbe = registerTool({
      name: 'host_decided_probe',
      description: 'Probe.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async (_input, ctx) => {
        markStarted?.();
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000);
          ctx.abortSignal?.addEventListener('abort', () => {
            aborted = true;
            clearTimeout(timer);
            setTimeout(() => { cleanedUp = true; resolve(); }, 20);
          }, { once: true });
        });
        return 'cancelled';
      },
    });
    const disposeSync = registerTool({
      name: 'host_decided_sync',
      description: 'Wait until probe has entered host execution.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async () => {
        await probeStarted;
        return 'started';
      },
    });
    try {
      const pilot = createScriptPilot({
        ctx: { backups: new Map() },
        activeToolNames: ['host_decided_probe', 'host_decided_sync'],
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({
          activeTools: ['host_decided_probe', 'host_decided_sync'],
          modelSelection: {},
        }),
      }, { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });
      const startedAt = performance.now();
      const result = await pilot.run(
        'const pending = tools.host_decided_probe({}); await tools.host_decided_sync({}); while (true) {}',
        limits,
      );
      expect(['failed', 'timed_out']).toContain(result.status);
      expect(performance.now() - startedAt).toBeLessThan(4_500);
      expect(aborted).toBe(true);
      expect(cleanedUp).toBe(true);
    } finally {
      disposeSync();
      disposeProbe();
    }
  });
});

it('records each script leaf call once in mutationTracker and researchEvidenceTracker', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kodax-pilot-track-'));
  const notePath = path.join(dir, 'notes.md');
  writeFileSync(notePath, 'alpha\nbeta\n', 'utf8');
  const outPath = path.join(dir, 'out.txt');
  const mutationTracker: ManagedMutationTracker = { files: new Map(), totalOps: 0 };
  const researchEvidenceTracker = createResearchEvidenceTracker();
  const activeToolNames = ['read', 'write'];
  try {
    const pilot = createScriptPilot(
      {
        ctx: { backups: new Map(), executionCwd: dir, mutationTracker, researchEvidenceTracker },
        activeToolNames,
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
      },
      { totalBudget: 6, spentBudget: 0, currentHarness: 'H0_DIRECT' as const },
    );
    const result = await pilot.run(
      `await tools.read({ path: ${JSON.stringify(notePath)} });
       await tools.write({ path: ${JSON.stringify(outPath)}, content: 'one\\ntwo\\n' });
       return 'ok';`,
      { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 64 * 1024 },
    );
    expect(result.status, result.error).toBe('completed');
    expect(mutationTracker.totalOps).toBe(1);
    expect(mutationTracker.files.size).toBe(1);
    expect(mutationTracker.viaScript).toBe(true);
    expect(researchEvidenceTracker.totalReads).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('propagates child actorPath and actorTurnId into tool:before, tool:after, and path:read for script_exec leaf calls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kodax-pilot-actor-id-'));
  const notePath = path.join(dir, 'note.txt');
  writeFileSync(notePath, 'hello actor\n', 'utf8');
  const runtime = createExtensionRuntime();
  const seenBefore: Array<{ readonly sessionId?: string; readonly actorPath?: string; readonly actorTurnId?: string }> = [];
  const seenAfter: Array<{ readonly sessionId?: string; readonly actorPath?: string; readonly actorTurnId?: string }> = [];
  const seenPathRead: Array<{ readonly sessionId?: string; readonly actorPath?: string; readonly actorTurnId?: string }> = [];
  runtime.registerHook('tool:before', (ctx) => {
    seenBefore.push({ sessionId: ctx.sessionId, actorPath: ctx.actorPath, actorTurnId: ctx.actorTurnId });
  });
  runtime.registerHook('tool:after', (ctx) => {
    seenAfter.push({ sessionId: ctx.sessionId, actorPath: ctx.actorPath, actorTurnId: ctx.actorTurnId });
  });
  runtime.registerHook('path:read', (ctx) => {
    seenPathRead.push({ sessionId: ctx.sessionId, actorPath: ctx.actorPath, actorTurnId: ctx.actorTurnId });
  });
  try {
    const { buildToolExecutionContext } = await import('../tool-execution-context.js');
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'mock',
        context: {
          executionCwd: dir,
          contextIdentitySessionId: 'root-sess-1',
          currentAgentId: '/root/script-child',
          liveTurn: { deliveryKind: 'initial', turnId: 'turn-script-9' },
        },
      },
      sessionId: 'worker-sess-9',
      runtime,
      managedProtocolPayloadRef: { current: undefined },
    });
    const activeToolNames = ['read'];
    const pilot = createScriptPilot(
      {
        ctx,
        activeToolNames,
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
      },
      { totalBudget: 4, spentBudget: 0, currentHarness: 'H0_DIRECT' as const },
    );
    const result = await withExtensionRuntimeContext(
      () => pilot.run(
        `return (await tools.read({ path: ${JSON.stringify(notePath)} })).content;`,
        { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 4, maxTransferBytes: 64 * 1024 },
      ),
      runtime,
    );
    expect(result.status, result.error).toBe('completed');
    expect(seenBefore).toEqual([{ sessionId: 'root-sess-1', actorPath: '/root/script-child', actorTurnId: 'turn-script-9' }]);
    expect(seenAfter).toEqual([{ sessionId: 'root-sess-1', actorPath: '/root/script-child', actorTurnId: 'turn-script-9' }]);
    expect(seenPathRead).toEqual([{ sessionId: 'root-sess-1', actorPath: '/root/script-child', actorTurnId: 'turn-script-9' }]);
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('omits background-only bash monitor in script pilot and rejects monitor: true', async () => {
  const pilot = pilotFor(['bash', 'read']);
  const shell = pilot.tools.find(tool => tool.name === 'bash')!;
  expect(shell.input_schema.properties).not.toHaveProperty('monitor');
  expect(getToolDefinition('bash')!.input_schema.properties).toHaveProperty('monitor');

  const result = await pilot.run(
    'return await tools.bash({ command: "echo hi", monitor: true });',
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 4, maxTransferBytes: 64 * 1024 },
  );
  expect(result.hadToolErrors).toBe(true);
  expect(result.receipts[0]?.result.isError).toBe(true);
  expect(String(result.receipts[0]?.result.content)).toContain('Script pilot supports foreground shell commands only.');
});

it('validates nested host tool inputs with exact field paths before dispatch and fails open on $ref', async () => {
  const executeCapability = vi.fn(async () => ({
    kind: 'tool' as const,
    content: 'ok',
    structuredContent: { accepted: true },
  }));
  const definitions = [
    {
      name: 'ui_batch',
      description: 'Run UI steps.',
      capabilityId: 'host:lease-1:ui_batch',
      sideEffect: 'mutates-network' as const,
      planModeAllowed: false,
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: { selector: { type: 'string' } },
              required: ['selector'],
            },
          },
        },
        required: ['steps'],
      },
      outputSchema: {
        type: 'object',
        properties: { accepted: { type: 'boolean' } },
        required: ['accepted'],
      },
    },
    {
      name: 'advanced_ref_tool',
      description: 'Uses $ref.',
      capabilityId: 'host:lease-1:advanced_ref_tool',
      sideEffect: 'readonly' as const,
      planModeAllowed: true,
      inputSchema: {
        type: 'object',
        properties: { payload: { $ref: '#/$defs/Any' } },
        required: ['payload'],
      },
    },
  ];
  const budget = { totalBudget: 6, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const ctx = {
    backups: new Map(),
    extensionRuntime: { listRunTools: () => definitions, executeCapability },
  } as unknown as KodaXToolExecutionContext;
  const activeToolNames = definitions.map((d) => d.name);
  const pilot = createScriptPilot({
    ctx,
    activeToolNames,
    events: { beforeToolExecute: async () => true },
    runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
  }, budget);

  // Confirm pilot.tools carries outputSchema and sideEffect for buildScriptModelDescription.
  expect(pilot.tools.find((t) => t.name === 'ui_batch')?.outputSchema).toEqual(definitions[0]!.outputSchema);
  expect(pilot.tools.find((t) => t.name === 'ui_batch')?.sideEffect).toBe('mutates-network');

  const cell = await pilot.run(
    `const bad = await tools.ui_batch({ steps: [{ selector: 42 }] });
     const ok = await tools.advanced_ref_tool({ payload: { custom: true } });
     return { badErr: bad.isError, badText: bad.text(), okJson: ok.json() };`,
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 4, maxTransferBytes: 64 * 1024 },
  );
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toMatchObject({
    badErr: true,
    badText: expect.stringContaining('steps[0].selector: expected string, got number'),
    okJson: { accepted: true },
  });
  expect(executeCapability).toHaveBeenCalledTimes(1);
  expect(budget.spentBudget).toBe(1);
});

it('serializes same-serialScope tools in Promise.all (including readonly) while allowing distinct scopes concurrently', async () => {
  const timeline: Array<{ name: string; start: number; end: number }> = [];
  const t0 = performance.now();
  const executeCapability = vi.fn(async (_provider: string, capabilityId: string) => {
    const toolName = capabilityId.split(':').at(-1)!;
    const start = performance.now() - t0;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const end = performance.now() - t0;
    timeline.push({ name: toolName, start, end });
    return { kind: 'tool' as const, content: `${toolName}:ok`, structuredContent: { tool: toolName } };
  });
  const definitions = [
    { name: 'desktop_read', description: 'Read desktop.', capabilityId: 'host:l1:desktop_read', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'desktop_click', description: 'Click desktop.', capabilityId: 'host:l1:desktop_click', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'desktop_verify', description: 'Verify desktop.', capabilityId: 'host:l1:desktop_verify', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'db_query', description: 'Query DB.', capabilityId: 'host:l1:db_query', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'db', inputSchema: { type: 'object', properties: {} } },
  ];
  const ctx = {
    backups: new Map(),
    extensionRuntime: { listRunTools: () => definitions, executeCapability },
  } as unknown as KodaXToolExecutionContext;
  const activeToolNames = definitions.map((d) => d.name);
  const pilot = createScriptPilot({
    ctx,
    activeToolNames,
    events: { beforeToolExecute: async () => true },
    runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
  }, { totalBudget: 8, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });

  const cell = await pilot.run(
    `const results = await Promise.all([
       tools.desktop_read({}),
       tools.desktop_click({}),
       tools.desktop_verify({}),
       tools.db_query({}),
     ]);
     return results.map(r => r.json().tool);`,
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 64 * 1024 },
  );
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toEqual(['desktop_read', 'desktop_click', 'desktop_verify', 'db_query']);

  const desktopEvents = timeline.filter((e) => e.name.startsWith('desktop_'));
  expect(desktopEvents.map((e) => e.name)).toEqual(['desktop_read', 'desktop_click', 'desktop_verify']);
  // Strict non-overlapping intervals within 'desktop' scope:
  expect(desktopEvents[1]!.start).toBeGreaterThanOrEqual(desktopEvents[0]!.end - 1);
  expect(desktopEvents[2]!.start).toBeGreaterThanOrEqual(desktopEvents[1]!.end - 1);

  // 'db_query' ran concurrently with 'desktop_read' (started before desktop_verify finished).
  const dbEvent = timeline.find((e) => e.name === 'db_query')!;
  expect(dbEvent.start).toBeLessThan(desktopEvents[2]!.start);
});

it('halts remaining same-serialScope calls on haltSerialScope or host_tool_unknown while preserving normal isError fallback', async () => {
  const mode = { kind: 'halt' as 'halt' | 'unknown' | 'ordinary' };
  const executeCapability = vi.fn(async (_provider: string, capabilityId: string) => {
    const toolName = capabilityId.split(':').at(-1)!;
    if (toolName === 'step1') {
      if (mode.kind === 'unknown') {
        throw Object.assign(new Error('Client disconnected; side-effect outcome is unknown.'), { code: 'host_tool_unknown' });
      }
      if (mode.kind === 'halt') {
        return { kind: 'tool' as const, content: 'Target window closed unexpectedly.', isError: true, haltSerialScope: true };
      }
      return { kind: 'tool' as const, content: 'Primary selector not found.', isError: true };
    }
    return { kind: 'tool' as const, content: `${toolName}:ok`, structuredContent: { ok: toolName } };
  });
  const definitions = [
    { name: 'step1', description: 'Step 1.', capabilityId: 'host:l1:step1', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'step2', description: 'Step 2.', capabilityId: 'host:l1:step2', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'step3', description: 'Step 3.', capabilityId: 'host:l1:step3', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    { name: 'other_scope', description: 'Other.', capabilityId: 'host:l1:other_scope', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'crm', inputSchema: { type: 'object', properties: {} } },
  ];
  const makePilot = () => {
    const budget = { totalBudget: 8, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
    const ctx = {
      backups: new Map(),
      extensionRuntime: { listRunTools: () => definitions, executeCapability },
    } as unknown as KodaXToolExecutionContext;
    const activeToolNames = definitions.map((d) => d.name);
    return {
      budget,
      pilot: createScriptPilot({
        ctx,
        activeToolNames,
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
      }, budget),
    };
  };

  // Case 1: haltSerialScope: true halts step2 & step3 without invoking handler, while other_scope still runs.
  mode.kind = 'halt';
  executeCapability.mockClear();
  const c1 = makePilot();
  const res1 = await c1.pilot.run(
    `const [a, b, c, d] = await Promise.all([tools.step1({}), tools.step2({}), tools.step3({}), tools.other_scope({})]);
     return { aErr: a.isError, bText: b.text(), cText: c.text(), dOk: d.json().ok };`,
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 64 * 1024 },
  );
  expect(res1.status, res1.error).toBe('completed');
  expect(res1.value).toMatchObject({
    aErr: true,
    bText: expect.stringContaining('SERIAL_SCOPE_HALTED'),
    cText: expect.stringContaining('SERIAL_SCOPE_HALTED'),
    dOk: 'other_scope',
  });
  expect(executeCapability).toHaveBeenCalledTimes(2); // step1 + other_scope only
  expect(c1.budget.spentBudget).toBe(2);

  // Case 2: host_tool_unknown automatically triggers outcomeUnknown and halts step2 & step3.
  mode.kind = 'unknown';
  executeCapability.mockClear();
  const c2 = makePilot();
  const res2 = await c2.pilot.run(
    `const a = await tools.step1({});
     const b = await tools.step2({});
     return { aErr: a.isError, aUnknown: a.metadata?.outcomeUnknown, bText: b.text() };`,
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 64 * 1024 },
  );
  expect(res2.status, res2.error).toBe('completed');
  expect(res2.value).toMatchObject({
    aErr: true,
    aUnknown: true,
    bText: expect.stringContaining('SERIAL_SCOPE_HALTED'),
  });
  expect(res2.value).toMatchObject({ bText: expect.stringContaining('unknown side-effect outcome') });
  expect(executeCapability).toHaveBeenCalledTimes(1);

  // Case 3: ordinary isError (without haltSerialScope) does NOT poison the scope, so fallback succeeds.
  mode.kind = 'ordinary';
  executeCapability.mockClear();
  const c3 = makePilot();
  const res3 = await c3.pilot.run(
    `const first = await tools.step1({});
     if (first.isError) {
       const fallback = await tools.step2({});
       return { recovered: fallback.json().ok };
     }
     return { recovered: null };`,
    { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 64 * 1024 },
  );
  expect(res3.status, res3.error).toBe('completed');
  expect(res3.value).toEqual({ recovered: 'step2' });
  expect(executeCapability).toHaveBeenCalledTimes(2);
});
