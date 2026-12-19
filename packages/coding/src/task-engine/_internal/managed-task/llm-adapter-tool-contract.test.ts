import { afterEach, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXToolDefinition, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { getToolDefinition, getRegisteredToolDefinition, registerTool } from '../../../tools/registry.js';
import { buildManagedWireSystem, buildRunnerLlmAdapter } from './llm-adapter.js';
import { projectScriptModelTools, withScriptModelTool } from '../../../agent-runtime/script/model.js';
import { buildRunnerAgentChain } from './agent-chain.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createExtensionRuntime } from '../../../extensions/runtime.js';
import type { KodaXToolExecutionContext } from '../../../types.js';
import { isRunnableTool, type RunnableTool } from '@kodax-ai/agent';

afterEach(() => { clearRuntimeModelProviders(); vi.unstubAllEnvs(); });

it.each([false, true])('omits only local search from the default root wire menu, preserving instructions and execution (empty runtime=%s)', async (withRuntime) => {
  const runtime = withRuntime ? createExtensionRuntime() : undefined;
  const agent = buildRunnerAgentChain({ backups: new Map(), extensionRuntime: runtime }).worker;
  const requests: { tools: readonly KodaXToolDefinition[]; system: string }[] = [];
  const capture = async (_messages: readonly KodaXMessage[], tools: readonly KodaXToolDefinition[], system: string) => {
    requests.push({ tools, system });
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  };
  const message = [{ role: 'user' as const, content: 'Locate the implementation.' }];
  // An explicit profile is a root Worker and gets the same menu.
  await buildRunnerLlmAdapter({ provider: 'anthropic', context: { agentProfile: { id: 'explicit' } } }, capture)(message, agent);
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, capture);
  await adapter(message, agent);
  await adapter([{ role: 'user', content: 'Resume after compaction.' }], agent);
  const [baseline, first, resumed] = requests;
  expect(first!.tools).toEqual(baseline!.tools);
  expect(first!.tools.some(tool => tool.name === 'code_search')).toBe(false);
  expect(first!.system).toBe(baseline!.system);
  expect(resumed).toEqual(first);
  expect(first!.tools.find(tool => tool.name === 'grep')?.input_schema.properties.literal).toBeDefined();
  expect(agent.tools?.some(tool => tool.name === 'code_search')).toBe(true);
});

it('preserves child contexts, and missing or overridden builtin substitutes', async () => {
  let sent: readonly KodaXToolDefinition[] = [];
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, tools) => {
    sent = tools;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  const contexts: [Partial<KodaXToolExecutionContext>, boolean][] = [
    [{ currentAgentId: '/root/explorer' }, true], [{ agentProfile: { id: 'explicit' } }, false],
    [{ toolVisibilityPolicy: () => true }, false],
    ...['grep', 'glob', 'read', 'tool_search', 'tool_call'].map(name => [{ excludeTools: [name] }, true] as [Partial<KodaXToolExecutionContext>, boolean]),
  ];
  for (const [context, keepsCodeSearch] of contexts) {
    await adapter([], buildRunnerAgentChain({ backups: new Map(), ...context }).worker);
    expect(sent.some(tool => tool.name === 'code_search'), JSON.stringify(context)).toBe(keepsCodeSearch);
  }
  for (const name of ['grep', 'glob', 'read', 'tool_search', 'tool_call']) {
    const builtin = getRegisteredToolDefinition(name);
    if (!builtin) throw new Error(`Missing ${name}`);
    const unregister = registerTool({ ...builtin, description: 'Independent substitute contract.' },
      { source: { kind: 'extension', id: 'independent-substitute' } });
    try {
      await adapter([], buildRunnerAgentChain({ backups: new Map() }).worker);
      expect(sent.some(tool => tool.name === 'code_search')).toBe(true);
    } finally { unregister(); }
  }
});

it('retains direct provider search when a live runtime registers it after Agent construction', async () => {
  const runtime = createExtensionRuntime();
  const agent = buildRunnerAgentChain({ backups: new Map(), extensionRuntime: runtime }).worker;
  let sent: readonly KodaXToolDefinition[] = [];
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, tools) => {
    sent = tools;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  await adapter([], agent);
  expect(sent.some(tool => tool.name === 'code_search')).toBe(false);
  const unregister = runtime.registerCapabilityProvider({ id: 'fixture-search', kinds: ['resource'],
    search: async () => [{ id: 'match', title: 'Remote match', path: '/virtual/source.ts' }],
  });
  try {
    await adapter([], agent);
    expect(sent.some(tool => tool.name === 'code_search')).toBe(true);
    const search = agent.tools?.find(tool => tool.name === 'code_search');
    if (!search || !isRunnableTool(search)) throw new Error('Missing runnable native search');
    expect(String((await search.execute({ query: 'remote', provider_id: 'fixture-search' }, { agent })).content)).toContain('/virtual/source.ts');
  } finally { unregister(); }
});

it.each([false, true])('keeps literal search executable through discovery and provider search native when needed (provider=%s)', async (withProvider) => {
  const workspace = await fs.mkdtemp(path.join(tmpdir(), 'kodax-search-menu-'));
  try {
    await fs.writeFile(path.join(workspace, 'literal.ts'), 'const value = "a.b[x]";\n');
    const agent = buildRunnerAgentChain({ backups: new Map(), executionCwd: workspace,
      extensionRuntime: withProvider ? { searchCapabilities: async () => [{ title: 'Virtual result', path: '/virtual/provider.ts' }] } as never : undefined,
    }).worker;
    let sent: readonly KodaXToolDefinition[] = [];
    const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, tools) => {
      sent = tools;
      return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
    });
    await adapter([{ role: 'user', content: 'Find the implementation.' }], agent);
    expect(sent.some(tool => tool.name === 'code_search')).toBe(withProvider);
    expect(sent.map(tool => tool.name)).toEqual(expect.arrayContaining(['grep', 'glob', 'read', 'repo_overview']));
    const discover = agent.tools?.find(tool => tool.name === 'tool_search');
    const bridge = agent.tools?.find(tool => tool.name === 'tool_call');
    if (!discover || !bridge || !isRunnableTool(discover) || !isRunnableTool(bridge)) throw new Error('Missing runnable builtin bridge');
    const contract = await discover.execute({ query: 'select:code_search' }, { agent });
    expect(String(contract.content)).toContain('provider_id');
    const literal = await bridge.execute({ name: 'code_search', input: { query: 'a.b[x]' } }, { agent });
    expect(String(literal.content)).toContain('literal.ts:1');
    if (withProvider) {
      const virtual = await bridge.execute({ name: 'code_search', input: { query: 'virtual', provider_id: 'fixture' } }, { agent });
      expect(String(virtual.content)).toContain('/virtual/provider.ts');
    }
    expect(agent.tools?.map(tool => tool.name)).toContain('code_search');
  } finally {
    if (path.dirname(workspace) !== path.resolve(tmpdir()) || !path.basename(workspace).startsWith('kodax-search-menu-')) throw new Error('Unsafe fixture path');
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('gives explicit profiles the root menu and preserves child menus, missing replacements and extension search contracts', async () => {
  let sent: readonly KodaXToolDefinition[] = [];
  const capture = async (_messages: readonly KodaXMessage[], tools: readonly KodaXToolDefinition[]) => {
    sent = tools;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  };
  const context = { backups: new Map<string, string>() };
  const worker = buildRunnerAgentChain(context).worker;
  for (const [options, keepsCodeSearch] of [
    [{ context: { currentAgentId: '/root/explorer' } }, true],
    [{ context: { agentProfile: { id: 'explicit-sdk-profile' } } }, false],
    [{ context: { toolVisibilityPolicy: () => true } }, false],
  ] as const) {
    await buildRunnerLlmAdapter({ provider: 'anthropic', ...options }, capture)([{ role: 'user', content: 'Inspect.' }], worker);
    expect(sent.some(tool => tool.name === 'code_search'), JSON.stringify(options)).toBe(keepsCodeSearch);
  }
  for (const agent of [
    { ...worker, name: 'repo-explorer' },
    { ...worker, tools: worker.tools?.filter(tool => tool.name !== 'tool_call') },
    { ...worker, tools: worker.tools?.filter(tool => tool.name !== 'grep') },
  ]) {
    await buildRunnerLlmAdapter({ provider: 'anthropic' }, capture)([{ role: 'user', content: 'Inspect.' }], agent);
    expect(sent.map(tool => tool.name)).toContain('code_search');
  }
  const builtin = getRegisteredToolDefinition('code_search');
  if (!builtin) throw new Error('Missing search');
  const unregister = registerTool({ ...builtin, description: 'Independent extension search.' },
    { source: { kind: 'extension', id: 'independent-search' } });
  try {
    await buildRunnerLlmAdapter({ provider: 'anthropic' }, capture)([{ role: 'user', content: 'Inspect.' }], buildRunnerAgentChain(context).worker);
    expect(sent.find(tool => tool.name === 'code_search')?.description).toBe('Independent extension search.');
  } finally { unregister(); }
});

it('retains native schemas on the managed path before and after compaction', async () => {
  const agent = buildRunnerAgentChain({ backups: new Map(), executionCwd: tmpdir() }).worker;
  let sent: readonly KodaXToolDefinition[] = [];
  let system = '';
  const adapter = buildRunnerLlmAdapter({ provider: 'unconfigured-capture' }, async (_messages, tools, instructions) => {
    sent = tools;
    system = instructions;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  await adapter([{ role: 'user', content: 'Read a web page after discovering its tool.' }], agent);
  expect(sent.map(tool => tool.name)).toContain('web_fetch');
  expect(sent.map(tool => tool.name)).toEqual(expect.arrayContaining(['read', 'edit', 'todo_update', 'tool_search', 'tool_call']));
  expect(system).not.toContain('Additional Tools');
  expect(agent.tools?.map(tool => tool.name)).toContain('web_fetch');
  const firstSystem = system;
  await adapter([{ role: 'user', content: 'Resume after compaction; the prior search result was summarized away.' }], agent);
  expect(system).toBe(firstSystem);
  expect(sent.map(tool => tool.name)).toContain('web_fetch');
});

it('retains direct schemas without a builtin discovery bridge and for an independent extension override', async () => {
  const builtin = getRegisteredToolDefinition('web_fetch');
  if (!builtin) throw new Error('Missing web_fetch');
  let sent: readonly KodaXToolDefinition[] = [];
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, tools) => {
    sent = tools;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  await adapter([{ role: 'user', content: 'Fetch a page.' }], { name: 'custom', instructions: '', tools: [builtin] });
  expect(sent.map(tool => tool.name)).toContain('web_fetch');
  const unregister = registerTool({ ...builtin, description: 'Independent extension fetch contract.' },
    { source: { kind: 'extension', id: 'independent-fetch' } });
  try {
    const agent = buildRunnerAgentChain({ backups: new Map() }).worker;
    await adapter([{ role: 'user', content: 'Fetch a page.' }], agent);
    expect(sent.find(tool => tool.name === 'web_fetch')?.description).toBe('Independent extension fetch contract.');
  } finally { unregister(); }
});

it('retains custom Agent schemas even when their names match builtin discovery tools', async () => {
  const names = ['web_fetch', 'tool_search', 'tool_call'];
  const tools = names.map(name => {
    const builtin = getToolDefinition(name);
    if (!builtin) throw new Error(`Missing ${name}`);
    return { ...builtin, description: `Custom ${name} contract`, execute: async () => ({ content: 'custom' }) };
  });
  let sent: readonly KodaXToolDefinition[] = [];
  let system = '';
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, definitions, instructions) => {
    sent = definitions;
    system = instructions;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  await adapter([{ role: 'user', content: 'Fetch a page.' }], { name: 'custom', instructions: '', tools });
  expect(sent.map(tool => tool.name)).toEqual(names);
  expect(system).not.toContain('Additional Tools');
});

it.each([false, true])('preserves explicitly supplied Agent todo schemas without inferring their origin from the Agent name (custom=%s)', async (custom) => {
  const registered = getToolDefinition('todo_update');
  if (!registered) throw new Error('Missing todo_update');
  const original = custom ? {
    ...registered,
    input_schema: {
      ...registered.input_schema,
      properties: { ...registered.input_schema.properties, label: { type: 'string' }, forbidden: false },
      required: ['op', 'items', 'status'],
    },
  } : registered;
  const before = structuredClone(original.input_schema);
  let sent: KodaXToolDefinition[] = [];
  class CaptureProvider extends KodaXBaseProvider {
    readonly name = 'todo-contract';
    readonly supportsThinking = false;
    protected readonly config = {
      apiKeyEnv: 'KODAX_TODO_CONTRACT_TEST_KEY', model: 'scripted', supportsThinking: false,
      reasoningCapability: 'prompt-only' as const, maxOutputTokens: 32000,
    };
    async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      sent = tools;
      return { textBlocks: [{ type: 'text', text: 'done' }], toolBlocks: [], thinkingBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_TODO_CONTRACT_TEST_KEY', 'local-test-key');
  registerModelProvider('todo-contract', () => new CaptureProvider());
  const adapter = buildRunnerLlmAdapter({ provider: 'todo-contract',
    context: { gitRoot: tmpdir(), executionCwd: tmpdir(), repoIntelligenceMode: 'off' } });
  const supplied: RunnableTool = { ...original, execute: async () => ({ content: 'unused' }) };
  await adapter([{ role: 'user', content: 'Continue the current plan.' }], {
    name: 'kodax/role/worker', instructions: '',
    tools: [supplied],
  });
  const todo = sent.find((tool) => tool.name === 'todo_update');
  expect(todo?.input_schema).toEqual(original.input_schema);
  expect(original.input_schema).toEqual(before);
  if (custom) {
    expect(todo?.input_schema.properties.label).toEqual({ type: 'string' });
    expect(todo?.input_schema.properties.forbidden).toBe(false);
  }
});

it.each(['custom', 'kodax/role/worker', 'clone'])('preserves independent %s Agent tool contracts and aliases', async (name) => {
  const names = ['edit', 'multi_edit', 'todo_update', 'todo_list', 'todo_get', 'tool_describe', 'tool_search', 'tool_call'];
  const tools = names.map(toolName => ({ name: toolName, description: `Independent ${toolName}.`,
    input_schema: { type: 'object' as const, properties: { custom: { type: 'string' } }, required: ['custom'] },
    execute: async () => ({ content: 'independent' }),
  }));
  let sent: readonly KodaXToolDefinition[] = [];
  const adapter = buildRunnerLlmAdapter({ provider: 'anthropic' }, async (_messages, definitions) => {
    sent = definitions;
    return { textBlocks: [{ text: 'done' }], toolBlocks: [] };
  });
  const agent = name === 'clone' ? { ...buildRunnerAgentChain({ backups: new Map() }).worker, tools }
    : { name, instructions: '', tools };
  await adapter([{ role: 'user', content: 'Inspect the independent tools.' }], agent);
  expect(sent).toEqual(tools.map(({ execute: _execute, ...definition }) => definition));
});

it('derives managed permission context from executable agent.tools even when wireTools folds bash/write/edit behind tool_call', () => {
  const fullContext = { resolveShellPermissionMode: () => 'full-access' as const };
  const makeTool = (name: string): RunnableTool => ({
    name,
    description: `${name} tool`,
    input_schema: { type: 'object', properties: {} },
    execute: async () => ({ content: 'ok' }),
  });

  // Under context pressure or deferred projection, bash/write/edit may be absent
  // from wireTools while still executable via agent.tools / tool_call.
  const workerWithWriteAndShell = {
    name: 'kodax/role/worker',
    instructions: '',
    tools: [makeTool('read'), makeTool('write'), makeTool('edit'), makeTool('bash'), makeTool('tool_call')],
  };
  const foldedWireTools: KodaXToolDefinition[] = [
    { name: 'read', description: 'read tool', input_schema: { type: 'object', properties: {} } },
    { name: 'tool_call', description: 'bridge tool', input_schema: { type: 'object', properties: {} } },
  ];

  const foldedSystem = buildManagedWireSystem(workerWithWriteAndShell, foldedWireTools, 'Base', fullContext);
  expect(foldedSystem).toContain('## Effective permissions (host authority)');
  expect(foldedSystem).toContain('Shell runs on the host without a sandbox');
  expect(foldedSystem).toContain('Deleting the project');

  // Explicit empty agent.tools omits the permission block (Branch C).
  const emptyAgent = { name: 'custom', instructions: '', tools: [] as RunnableTool[] };
  expect(buildManagedWireSystem(emptyAgent, [], 'Base', fullContext)).toBe('Base');

  // Standalone Agent with undefined agent.tools and empty wireTools preserves legacy full wording.
  const standaloneAgent = { name: 'standalone', instructions: '' };
  const standaloneSystem = buildManagedWireSystem(standaloneAgent, [], 'Base', fullContext);
  expect(standaloneSystem).toContain('Shell runs on the host without a sandbox');
});

it('derives permission framing from bound script leaves rather than treating script_exec itself as host shell', () => {
  const fullContext = { resolveShellPermissionMode: () => 'full-access' as const };
  const acceptEditsContext = { resolveShellPermissionMode: () => 'accept-edits' as const };
  const noopRun = async () => ({ status: 'completed' as const, receipts: [], hadToolErrors: false });
  const noopRead = () => ({});
  const makeTool = (name: string): RunnableTool => ({
    name,
    description: `${name} tool`,
    input_schema: { type: 'object', properties: {} },
    execute: async () => ({ content: 'ok' }),
  });

  // (a) Script wrapping ONLY a readonly custom tool -> Branch C (no permission block, no host shell wording).
  const readonlyRuntime = {
    listRunTools: () => [{
      name: 'lookup_active_tab',
      description: 'Read active tab.',
      inputSchema: { type: 'object', properties: {} },
      sideEffect: 'readonly' as const,
      capabilityId: 'cap-ro',
    }],
  } as never;
  const readonlyLeaf = makeTool('lookup_active_tab');
  const readonlyScriptAgent = withScriptModelTool(
    { name: 'kodax/role/worker', instructions: '', tools: [readonlyLeaf] },
    { backups: new Map(), extensionRuntime: readonlyRuntime },
    [readonlyLeaf],
    noopRun,
    noopRead,
  );
  const readonlyWireTools = projectScriptModelTools(readonlyScriptAgent, readonlyScriptAgent.tools ?? []);
  expect(readonlyWireTools.map(t => t.name)).toContain('script_exec');
  const readonlySystem = buildManagedWireSystem(readonlyScriptAgent, readonlyWireTools, 'Base', fullContext, readonlyRuntime);
  expect(readonlySystem).not.toContain('Effective permissions (host authority)');
  expect(readonlySystem).not.toContain('Shell runs on the host without a sandbox');

  // (b) Script wrapping a mutating custom tool -> Branch B compact host authority without unsandboxed shell text.
  const mutatingRuntime = {
    listRunTools: () => [{
      name: 'notify_external',
      description: 'Send notification.',
      inputSchema: { type: 'object', properties: {} },
      sideEffect: 'mutates-network' as const,
      capabilityId: 'cap-mut',
    }],
  } as never;
  const mutatingLeaf = makeTool('notify_external');
  const mutatingScriptAgent = withScriptModelTool(
    { name: 'kodax/role/worker', instructions: '', tools: [mutatingLeaf] },
    { backups: new Map(), extensionRuntime: mutatingRuntime },
    [mutatingLeaf],
    noopRun,
    noopRead,
  );
  const mutatingWireTools = projectScriptModelTools(mutatingScriptAgent, mutatingScriptAgent.tools ?? []);
  const mutatingSystem = buildManagedWireSystem(mutatingScriptAgent, mutatingWireTools, 'Base', acceptEditsContext, mutatingRuntime);
  expect(mutatingSystem).toContain('## Effective permissions (host authority)');
  expect(mutatingSystem).toContain('respect tool refusals');
  expect(mutatingSystem).not.toContain('Shell runs on the host without a sandbox');
  expect(mutatingSystem).not.toContain('Text edits use host write roots');

  // (c) Script wrapping bash (with foldBash: true) or write -> Branch A full local permission text preserved.
  const bashLeaf = makeTool('bash');
  const foldedBashAgent = withScriptModelTool(
    { name: 'kodax/role/worker', instructions: '', tools: [] },
    { backups: new Map(), allowBackgroundShell: false },
    [bashLeaf],
    noopRun,
    noopRead,
  );
  const foldedBashWireTools = projectScriptModelTools(foldedBashAgent, foldedBashAgent.tools ?? []);
  expect(foldedBashWireTools.map(t => t.name)).not.toContain('bash');
  const foldedBashSystem = buildManagedWireSystem(foldedBashAgent, foldedBashWireTools, 'Base', fullContext);
  expect(foldedBashSystem).toContain('## Effective permissions (host authority)');
  expect(foldedBashSystem).toContain('Shell runs on the host without a sandbox');
  expect(foldedBashSystem).toContain('Deleting the project');

  const writeLeaf = makeTool('write');
  const scriptWriteAgent = withScriptModelTool(
    { name: 'kodax/role/worker', instructions: '', tools: [] },
    { backups: new Map() },
    [writeLeaf],
    noopRun,
    noopRead,
  );
  const scriptWriteWireTools = projectScriptModelTools(scriptWriteAgent, scriptWriteAgent.tools ?? []);
  expect(scriptWriteWireTools.map(t => t.name)).not.toContain('write');
  const scriptWriteSystem = buildManagedWireSystem(scriptWriteAgent, scriptWriteWireTools, 'Base', acceptEditsContext);
  expect(scriptWriteSystem).toContain('Text edits use host write roots');
});
