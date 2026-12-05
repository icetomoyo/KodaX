import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { isRunnableTool, Runner, type Agent, type RunnableTool } from '@kodax-ai/agent';
import { allowAll, getToolExecutionOverride } from '../../../agent-runtime/permission-gate.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../../../extensions/runtime.js';
import { registerTool } from '../../../tools/registry.js';
import { createTodoStore } from '../../todo-store.js';
import type { KodaXEvents, KodaXToolExecutionContext } from '../../../types.js';
import { buildRunnerAgentChain } from './agent-chain.js';
import type { ManagedTaskBudgetController } from './budget.js';
import type { CapabilityRuntimeContract } from '../../../extensions/runtime-contract.js';

function makeBudget(): ManagedTaskBudgetController {
  return { totalBudget: 100, spentBudget: 0, currentHarness: 'H2_PLAN_EXECUTE_EVAL' };
}

/** Run-scoped Host tool runtime; the remaining capability surface is not reached by these tests. */
function runToolRuntime(
  tools: Pick<CapabilityRuntimeContract, 'listRunTools' | 'executeCapability'>,
): CapabilityRuntimeContract {
  const unused = async (): Promise<never> => { throw new Error('Not reached by this fixture'); };
  return { searchCapabilities: unused, describeCapability: unused, readCapability: unused,
    getCapabilityPrompt: unused, getCapabilityPromptContext: unused, ...tools };
}

function runnable(agent: Agent, name: string): RunnableTool {
  const tool = agent.tools?.find(t => t.name === name);
  if (!tool || !isRunnableTool(tool)) throw new Error(`Missing runnable tool ${name}`);
  return tool;
}

it('preserves Todo failure provenance and legitimate recovery with equal native/bridge charges', async () => {
  const observations: unknown[][] = [];
  for (const bridged of [false, true]) {
    const budget = makeBudget();
    const store = createTodoStore();
    const agent = buildRunnerAgentChain({ backups: new Map(), todoStore: store }, undefined, budget, undefined, undefined, { beforeToolExecute: allowAll }).worker;
    const observed = [];
    for (const [name, input] of [
      ['todo_create', { subject: 'Verify', status: 'completed' }],
      ['todo_create', { subject: 'Verify', status: 'in_progress' }],
      ['todo_update', { id: 'old_run_id', status: 'completed' }],
      ['todo_update', { id: 'todo_1', status: 'completed' }],
    ] as const) {
      const executable = runnable(agent, bridged ? 'tool_call' : name);
      const args = bridged ? { name, input } : input;
      const original = structuredClone(args);
      const receipt = await executable.execute(args, { agent, toolCallId: String(observed.length) });
      observed.push({ content: receipt.content, isError: receipt.isError === true });
      expect(args).toEqual(original);
    }
    expect(observed.map(item => item.isError)).toEqual([true, false, true, false]);
    expect(JSON.parse(String(observed[0]!.content))).toMatchObject({ code: 'todo_invalid_input' });
    expect(JSON.parse(String(observed[2]!.content))).toMatchObject({ code: 'todo_state_conflict' });
    expect(store.getAll()).toMatchObject([{ id: 'todo_1', status: 'completed' }]);
    expect(budget.spentBudget).toBe(4);
    observations.push(observed);
  }
  expect(observations[0]).toEqual(observations[1]);
});

it('charges read errors and successful recovery once through native and bridge entries', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-bridge-budget-'));
  try {
    await fs.writeFile(path.join(workspace, 'evidence.txt'), 'verified fixture evidence\n');
    const results: unknown[][] = [];
    const spent: number[] = [];
    for (const bridged of [false, true]) {
      const budget = makeBudget();
      const agent = buildRunnerAgentChain({ backups: new Map(), executionCwd: workspace },
        undefined, budget).worker;
      const tool = runnable(agent, bridged ? 'tool_call' : 'read');
      const observed = [];
      for (const file of ['missing.txt', 'evidence.txt']) {
        const target = { path: file };
        const input = bridged ? { name: 'read', input: target } : target;
        const original = structuredClone(input);
        const result = await tool.execute(input, { agent, toolCallId: file });
        observed.push({ content: result.content, isError: result.isError === true });
        expect(input).toEqual(original);
      }
      results.push(observed);
      spent.push(budget.spentBudget);
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.[0]).toMatchObject({ isError: true });
    expect(results[0]?.[1]).toMatchObject({ isError: false });
    expect(JSON.stringify(results[0]?.[1])).toContain('verified fixture evidence');
    expect(spent).toEqual([2, 2]);
  } finally {
    if (path.dirname(workspace) !== path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('kodax-bridge-budget-')) throw new Error('Unsafe fixture cleanup');
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('charges Todo role overrides once and preserves their state transitions', async () => {
  for (const bridged of [false, true]) {
    const budget = makeBudget();
    const store = createTodoStore();
    const agent = buildRunnerAgentChain({ backups: new Map(), todoStore: store }, undefined, budget, undefined, undefined, { beforeToolExecute: allowAll }).worker;
    for (const [name, input] of [
      ['todo_create', { subject: 'Verify the implementation' }],
      ['todo_update', { id: 'todo_1', status: 'completed' }],
    ] as const) {
      const tool = runnable(agent, bridged ? 'tool_call' : name);
      const result = await tool.execute(bridged ? { name, input } : input, { agent, toolCallId: name });
      expect(JSON.parse(String(result.content))).toMatchObject({ ok: true });
    }
    expect(store.getAll()).toMatchObject([{ id: 'todo_1', status: 'completed' }]);
    expect(budget.spentBudget).toBe(2);
  }
});

it.each([false, true])('starts Todo once and retains completion verification and recovery (bridge=%s)', async bridged => {
  const budget = makeBudget();
  const store = createTodoStore();
  let checks = 0;
  const agent = buildRunnerAgentChain({ backups: new Map(), todoStore: store }, undefined, budget,
    undefined, undefined, { beforeToolExecute: allowAll }, store, undefined, process.cwd(), async () => {
      checks++;
      return { hint: 'test', command: 'npm test', status: 'fail', exitCode: 1, stderrTail: 'Verification failed', stdoutTail: '', durationMs: 1 };
    }).worker;
  const invoke = (name: string, input: Record<string, unknown>) => runnable(agent, bridged ? 'tool_call' : name).execute(bridged ? { name, input } : input, { agent, toolCallId: name });
  expect(JSON.parse(String((await invoke('todo_create', { subject: 'Verify', status: 'in_progress', evaluator: 'test' })).content))).toEqual({ ok: true, id: 'todo_1' });
  expect(store.getAll()[0]?.status).toBe('in_progress');
  expect(checks).toBe(0);
  expect(JSON.parse(String((await invoke('todo_create', { subject: 'Skip verification', status: 'completed' })).content))).toMatchObject({ ok: false });
  expect(store.allIds()).toEqual(['todo_1']);
  const completed = await invoke('todo_update', { id: 'todo_1', status: 'completed' });
  expect(String(completed.content)).toContain('Verification failed');
  expect(checks).toBe(1);
  await invoke('todo_update', { id: 'todo_1', status: 'completed' });
  expect(checks).toBe(1);
  expect(budget.spentBudget).toBe(4);
});

it('keeps one charge and one capability dispatch for run-scoped Host tools', async () => {
  const results: unknown[] = [];
  for (const bridged of [false, true]) {
    const budget = makeBudget();
    let dispatched = 0;
    const context: KodaXToolExecutionContext = {
      backups: new Map(),
      extensionRuntime: runToolRuntime({
        listRunTools: () => [{ name: 'host_budget_probe', description: 'Offline Host fixture.',
          inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
          capabilityId: 'host:budget:probe', sideEffect: 'readonly', planModeAllowed: true }],
        executeCapability: async (provider, capability, input) => {
          expect([provider, capability, input]).toEqual(['mcp', 'host:budget:probe', { value: 'evidence' }]);
          dispatched++;
          return { kind: 'tool', content: 'Host evidence' };
        },
      }),
    };
    const agent = buildRunnerAgentChain(context, undefined, budget, undefined, undefined, { beforeToolExecute: allowAll }).worker;
    const tool = runnable(agent, bridged ? 'tool_call' : 'host_budget_probe');
    const result = await tool.execute(bridged ? { name: 'host_budget_probe', input: { value: 'evidence' } } : { value: 'evidence' },
      { agent, toolCallId: 'host-budget' });
    results.push(result.content);
    expect(dispatched).toBe(1);
    expect(budget.spentBudget).toBe(1);
  }
  expect(results[0]).toEqual(results[1]);
  expect(JSON.stringify(results)).toContain('Host evidence');
});

it('charges a throwing extension once and preserves its real error', async () => {
  const unregister = registerTool({ name: 'budget_failure_probe', description: 'Offline failure fixture.',
    input_schema: { type: 'object', properties: {} }, sideEffect: 'readonly', toClassifierInput: () => '',
    handler: async () => { throw new Error('Actual extension failure'); } });
  try {
    for (const bridged of [false, true]) {
      const budget = makeBudget();
      const agent = buildRunnerAgentChain({ backups: new Map() }, undefined, budget).worker;
      const tool = runnable(agent, bridged ? 'tool_call' : 'budget_failure_probe');
      const result = await tool.execute(bridged ? { name: 'budget_failure_probe', input: {} } : {}, { agent, toolCallId: 'failure' });
      expect(result).toMatchObject({ isError: true, content: '[Tool Error] budget_failure_probe: Actual extension failure' });
      expect(budget.spentBudget).toBe(1);
    }
  } finally { unregister(); }
});

it.each([{}, { name: 'tool_call', input: {} }, { name: 'read', input: [] }, { name: 'inactive_budget_tool', input: {} }])(
  'still charges one malformed/unavailable bridge attempt: %j', async input => {
    const budget = makeBudget();
    const agent = buildRunnerAgentChain({ backups: new Map() }, undefined, budget).worker;
    const result = await runnable(agent, 'tool_call').execute(input, { agent, toolCallId: 'invalid' });
    expect(result.isError).toBe(true);
    expect(budget.spentBudget).toBe(1);
  });

it.each([false, true])('keeps permission denial free of target work and permits later recovery (bridge=%s)', async bridged => {
  let executions = 0;
  const unregister = registerTool({ name: 'permission_budget_probe', description: 'Offline permission fixture.',
    input_schema: { type: 'object', properties: {} }, sideEffect: 'readonly', toClassifierInput: () => '',
    handler: async () => { executions++; return 'Recovered evidence'; } });
  try {
    let permissions = 0;
    const events: KodaXEvents = { beforeToolExecute: async name => name !== 'permission_budget_probe' || permissions++ > 0
      ? true : '[Tool Error] permission denied' };
    const budget = makeBudget();
    const agent = buildRunnerAgentChain({ backups: new Map() }, undefined, budget, undefined, undefined, events).worker;
    let round = 0;
    const result = await Runner.run(agent, 'Recover after a refused operation.', {
      tracer: null,
      toolObserver: { beforeTool: async call => (await getToolExecutionOverride(events, call.name, call.input, call.id)) ?? true },
      llm: async messages => {
        if (round === 1) {
          expect(JSON.stringify(messages)).toContain('permission denied');
          expect(budget.spentBudget).toBe(0);
        }
        return round++ < 2 ? { text: '', toolCalls: [{ id: 'attempt-' + round,
          name: bridged ? 'tool_call' : 'permission_budget_probe',
          input: bridged ? { name: 'permission_budget_probe', input: {} } : {} }] } : { text: 'Recovered evidence.' };
      },
    });
    expect(result.output).toBe('Recovered evidence.');
    expect(permissions).toBe(2);
    expect(executions).toBe(1);
    expect(budget.spentBudget).toBe(1);
  } finally { unregister(); }
});

it.each([false, true])('does not charge or start Todo cancelled while permission is pending (bridge=%s)', async bridged => {
  const abort = new AbortController();
  const budget = makeBudget();
  const events: KodaXEvents = { beforeToolExecute: async () => { abort.abort(); return true; } };
  const store = createTodoStore();
  const agent = buildRunnerAgentChain({ backups: new Map(), todoStore: store }, undefined, budget, undefined, undefined, events).worker;
  const input = { subject: 'Never execute', status: 'in_progress' };
  await expect(Runner.run(agent, 'Start the remaining milestone.', {
    tracer: null, abortSignal: abort.signal,
    toolObserver: { beforeTool: async call => (await getToolExecutionOverride(events, call.name, call.input, call.id)) ?? true },
    llm: async () => ({ text: '', toolCalls: [{ id: 'cancelled', name: bridged ? 'tool_call' : 'todo_create',
      input: bridged ? { name: 'todo_create', input } : input }] }),
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(budget.spentBudget).toBe(0);
  expect(store.hasItems()).toBe(false);
});

it('preserves explicit tool:after isError=false rewrite through the tool_call bridge even when content looks like an error', async () => {
  const unregister = registerTool({
    name: 'bridge_after_is_error_probe',
    description: 'Returns error-prefixed content rewritten by tool:after.',
    input_schema: { type: 'object', properties: {} },
    sideEffect: 'readonly',
    toClassifierInput: () => '',
    handler: async () => '[Tool Error] transient upstream warning',
  });
  const runtime = createExtensionRuntime();
  runtime.registerHook('tool:after', () => ({
    content: '[Tool Error] normalized as non-fatal by policy',
    isError: false,
  }));
  try {
    const budget = makeBudget();
    const agent = buildRunnerAgentChain(
      { backups: new Map() },
      undefined,
      budget,
      undefined,
      undefined,
      { beforeToolExecute: allowAll },
    ).worker;
    const bridgedResult = await withExtensionRuntimeContext(
      () => runnable(agent, 'tool_call').execute(
        { name: 'bridge_after_is_error_probe', input: {} },
        { agent, toolCallId: 'bridge-after-1' },
      ),
      runtime,
    );
    expect(bridgedResult.content).toBe('[Tool Error] normalized as non-fatal by policy');
    expect(bridgedResult.isError).toBe(false);
  } finally {
    await runtime.dispose();
    unregister();
  }
});
