import { describe, expect, it, vi } from 'vitest';
import { Runner, type RunOptions, type ToolGuardrail } from '@kodax-ai/agent';
import type { KodaXToolUseBlock } from '@kodax-ai/llm';
import { runToolDispatch } from './tool-dispatch.js';
import { buildRuntimeSessionState } from './runtime-session-state.js';
import { createScriptPilot } from './script/pilot.js';
import { registerTool } from '../tools/registry.js';
import { buildRunnerAgentChain } from '../task-engine/_internal/managed-task/agent-chain.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../extensions/runtime.js';
import type { KodaXToolExecutionContext } from '../types.js';

describe('direct mode serialScope scheduling and halting', () => {
  it('runs same-serialScope tools sequentially, distinct scopes concurrently, and keeps haltSerialScope locked when tool:after throws (runToolDispatch)', async () => {
    const timeline: Array<{ name: string; start: number; end: number }> = [];
    const t0 = performance.now();
    let mode: 'ok' | 'halt' | 'unknown' | 'ordinary' = 'ok';
    const executeCapability = vi.fn(async (_provider: string, capabilityId: string) => {
      const name = capabilityId.split(':').at(-1)!;
      const start = performance.now() - t0;
      await new Promise((resolve) => setTimeout(resolve, 40));
      const end = performance.now() - t0;
      timeline.push({ name, start, end });
      if (name === 'ui_step1') {
        if (mode === 'unknown') {
          throw Object.assign(new Error('Disconnected in flight'), { code: 'host_tool_unknown' });
        }
        if (mode === 'halt') {
          return { kind: 'tool' as const, content: 'Window disappeared', isError: true, haltSerialScope: true };
        }
        if (mode === 'ordinary') {
          return { kind: 'tool' as const, content: 'Not found', isError: true };
        }
      }
      return { kind: 'tool' as const, content: `${name}:done` };
    });

    const definitions = [
      { name: 'ui_step1', description: 'Step 1.', capabilityId: 'host:l1:ui_step1', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
      { name: 'ui_step2', description: 'Step 2.', capabilityId: 'host:l1:ui_step2', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
      { name: 'other_step', description: 'Other.', capabilityId: 'host:l1:other_step', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'crm', inputSchema: { type: 'object', properties: {} } },
    ];
    const activeToolNames = definitions.map((d) => d.name);
    const makeDispatch = (blocks: KodaXToolUseBlock[]) => runToolDispatch({
      toolBlocks: blocks,
      activeToolNames,
      ctx: {
        backups: new Map(),
        extensionRuntime: { listRunTools: () => definitions, executeCapability },
      } as unknown as KodaXToolExecutionContext,
      events: { beforeToolExecute: async () => true },
      runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
      abortSignal: undefined,
      allowMcpFallback: false,
    });

    const blocks: KodaXToolUseBlock[] = [
      { type: 'tool_use', id: 'c1', name: 'ui_step1', input: {} },
      { type: 'tool_use', id: 'c2', name: 'ui_step2', input: {} },
      { type: 'tool_use', id: 'c3', name: 'other_step', input: {} },
    ];

    // 1. Same scope serial, distinct scope ('crm') runs concurrently with 'desktop'.
    mode = 'ok';
    await makeDispatch(blocks);
    const ui1 = timeline.find((e) => e.name === 'ui_step1')!;
    const ui2 = timeline.find((e) => e.name === 'ui_step2')!;
    const other = timeline.find((e) => e.name === 'other_step')!;
    expect(ui2.start).toBeGreaterThanOrEqual(ui1.end - 1);
    expect(other.start).toBeLessThan(ui2.start);

    // 2. haltSerialScope stops ui_step2 without invoking handler, while other_step still runs.
    mode = 'halt';
    executeCapability.mockClear();
    const haltRes = await makeDispatch(blocks);
    expect(String(haltRes.get('c2'))).toContain('SERIAL_SCOPE_HALTED');
    expect(String(haltRes.get('c3'))).toContain('other_step:done');
    expect(executeCapability).toHaveBeenCalledTimes(2);

    // 3. Throwing tool:after hook on ui_step1 must NOT disarm haltSerialScope!
    const runtime = createExtensionRuntime();
    runtime.registerHook('tool:after', (hookCtx) => {
      if (hookCtx.name === 'ui_step1') {
        throw new Error('post-hook boom');
      }
    });
    executeCapability.mockClear();
    try {
      const hookFailRes = await withExtensionRuntimeContext(() => makeDispatch(blocks), runtime);
      expect(String(hookFailRes.get('c2'))).toContain('SERIAL_SCOPE_HALTED');
      expect(String(hookFailRes.get('c3'))).toContain('other_step:done');
      expect(executeCapability).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }

    // 4. host_tool_unknown halts ui_step2.
    mode = 'unknown';
    executeCapability.mockClear();
    const unknownRes = await makeDispatch(blocks);
    expect(String(unknownRes.get('c2'))).toContain('SERIAL_SCOPE_HALTED');
    expect(String(unknownRes.get('c2'))).toContain('unknown side-effect outcome');
    expect(executeCapability).toHaveBeenCalledTimes(2);

    // 5. Ordinary isError does NOT halt ui_step2.
    mode = 'ordinary';
    executeCapability.mockClear();
    const ordinaryRes = await makeDispatch(blocks);
    expect(String(ordinaryRes.get('c2'))).toContain('ui_step2:done');
    expect(executeCapability).toHaveBeenCalledTimes(3);
  });

  it('enforces same-scope serialization, cross-scope concurrency, and fail-closed halting through Host Runner.run (direct & bridged tool_call)', async () => {
    const timeline: Array<{ name: string; start: number; end: number }> = [];
    const t0 = performance.now();
    let mode: 'ok' | 'halt' | 'unknown' | 'ordinary' = 'ok';
    const executeCapability = vi.fn(async (_provider: string, capabilityId: string) => {
      const name = capabilityId.split(':').at(-1)!;
      const start = performance.now() - t0;
      await new Promise((resolve) => setTimeout(resolve, 40));
      const end = performance.now() - t0;
      timeline.push({ name, start, end });
      if (name === 'desktop_step1') {
        if (mode === 'unknown') {
          throw Object.assign(new Error('Host client lost'), { code: 'host_tool_unknown' });
        }
        if (mode === 'halt') {
          return { kind: 'tool' as const, content: 'Window closed', isError: true, haltSerialScope: true };
        }
        if (mode === 'ordinary') {
          return { kind: 'tool' as const, content: 'Element missing', isError: true };
        }
      }
      return { kind: 'tool' as const, content: `${name}:ok` };
    });

    const definitions = [
      { name: 'desktop_step1', description: 'Step 1.', capabilityId: 'host:l1:desktop_step1', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
      { name: 'desktop_step2', description: 'Step 2.', capabilityId: 'host:l1:desktop_step2', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
      { name: 'crm_lookup', description: 'CRM lookup.', capabilityId: 'host:l1:crm_lookup', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'crm', inputSchema: { type: 'object', properties: {} } },
    ];

    const runBatch = async (
      toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
      throwingAfterHook = false,
    ) => {
      const extRuntime = createExtensionRuntime();
      if (throwingAfterHook) {
        extRuntime.registerHook('tool:after', (hookCtx) => {
          if (hookCtx.name === 'desktop_step1') {
            throw new Error('after-hook failure');
          }
        });
      }
      try {
        const ctx = {
          backups: new Map(),
          activeToolNames: ['tool_call', ...definitions.map((d) => d.name)],
          extensionRuntime: {
            ...extRuntime,
            listRunTools: () => definitions,
            executeCapability,
          },
        } as unknown as KodaXToolExecutionContext;
        const chain = buildRunnerAgentChain(ctx, undefined, undefined, undefined, undefined, {
          beforeToolExecute: async () => true,
        });
        let turn = 0;
        const llm: NonNullable<RunOptions['llm']> = async () => {
          turn += 1;
          if (turn === 1) {
            return { text: '', toolCalls, stopReason: 'tool_use' };
          }
          return { text: 'done', toolCalls: [], stopReason: 'end_turn' };
        };
        return await withExtensionRuntimeContext(
          () => Runner.run(chain.worker, 'go', { llm }),
          extRuntime,
        );
      } finally {
        await extRuntime.dispose();
      }
    };

    const directCalls = [
      { id: 'r1', name: 'desktop_step1', input: {} },
      { id: 'r2', name: 'desktop_step2', input: {} },
      { id: 'r3', name: 'crm_lookup', input: {} },
    ];

    // 1. Same-scope sequential + cross-scope concurrent in Runner.run.
    mode = 'ok';
    const rOk = await runBatch(directCalls);
    expect(rOk.output).toBe('done');
    const d1 = timeline.find((e) => e.name === 'desktop_step1')!;
    const d2 = timeline.find((e) => e.name === 'desktop_step2')!;
    const crm = timeline.find((e) => e.name === 'crm_lookup')!;
    expect(d2.start).toBeGreaterThanOrEqual(d1.end - 1);
    expect(crm.start).toBeLessThan(d2.start);

    // 2. haltSerialScope halts desktop_step2 even when tool:after throws, while crm_lookup runs.
    mode = 'halt';
    executeCapability.mockClear();
    const rHalt = await runBatch(directCalls, true);
    const haltTranscript = JSON.stringify(rHalt.messages);
    expect(haltTranscript).toContain('SERIAL_SCOPE_HALTED');
    expect(haltTranscript).toContain('crm_lookup:ok');
    expect(executeCapability).toHaveBeenCalledTimes(2);

    // 3. host_tool_unknown halts desktop_step2 in Runner.run.
    mode = 'unknown';
    executeCapability.mockClear();
    const rUnknown = await runBatch(directCalls);
    expect(JSON.stringify(rUnknown.messages)).toContain('SERIAL_SCOPE_HALTED');
    expect(JSON.stringify(rUnknown.messages)).toContain('unknown side-effect outcome');
    expect(executeCapability).toHaveBeenCalledTimes(2);

    // 4. Ordinary isError does NOT halt desktop_step2 in Runner.run.
    mode = 'ordinary';
    executeCapability.mockClear();
    const rOrd = await runBatch(directCalls);
    expect(JSON.stringify(rOrd.messages)).toContain('desktop_step2:ok');
    expect(executeCapability).toHaveBeenCalledTimes(3);

    // 5. Bridged tool_call respects serialScope and haltSerialScope in Runner.run.
    mode = 'halt';
    executeCapability.mockClear();
    const rBridged = await runBatch([
      { id: 'b1', name: 'tool_call', input: { name: 'desktop_step1', input: {} } },
      { id: 'b2', name: 'tool_call', input: { name: 'desktop_step2', input: {} } },
      { id: 'b3', name: 'tool_call', input: { name: 'crm_lookup', input: {} } },
    ]);
    expect(JSON.stringify(rBridged.messages)).toContain('SERIAL_SCOPE_HALTED');
    expect(JSON.stringify(rBridged.messages)).toContain('crm_lookup:ok');
    expect(executeCapability).toHaveBeenCalledTimes(2);
  });

  it('preserves original call order when mixing requiresSerialExecution and serialScope in the same scope (Runner.run and runToolDispatch)', async () => {
    const order: string[] = [];
    const unregisterSwitch = registerTool({
      name: 'test_switch_window',
      description: 'Switch window.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-state',
      serialScope: 'desktop',
      requiresSerialExecution: () => true,
      toClassifierInput: () => '',
      classifierExemptReason: 'test',
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        order.push('switch_window');
        return 'switched';
      },
    });
    const unregisterClick = registerTool({
      name: 'test_click_button',
      description: 'Click button.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-state',
      serialScope: 'desktop',
      toClassifierInput: () => '',
      classifierExemptReason: 'test',
      handler: async () => {
        order.push('click_button');
        return 'clicked';
      },
    });
    try {
      const activeToolNames = ['test_switch_window', 'test_click_button'];
      // 1. runToolDispatch
      await runToolDispatch({
        toolBlocks: [
          { type: 'tool_use', id: 'm1', name: 'test_switch_window', input: {} },
          { type: 'tool_use', id: 'm2', name: 'test_click_button', input: {} },
        ],
        activeToolNames,
        ctx: { backups: new Map() } as unknown as KodaXToolExecutionContext,
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
        abortSignal: undefined,
        allowMcpFallback: false,
      });
      expect(order).toEqual(['switch_window', 'click_button']);

      // 2. Runner.run
      order.length = 0;
      const ctx = {
        backups: new Map(),
        activeToolNames,
      } as unknown as KodaXToolExecutionContext;
      const chain = buildRunnerAgentChain(ctx, undefined, undefined, undefined, undefined, {
        beforeToolExecute: async () => true,
      });
      let turn = 0;
      const llm: NonNullable<RunOptions['llm']> = async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'r1', name: 'test_switch_window', input: {} },
              { id: 'r2', name: 'test_click_button', input: {} },
            ],
            stopReason: 'tool_use',
          };
        }
        return { text: 'done', toolCalls: [], stopReason: 'end_turn' };
      };
      await Runner.run(chain.worker, 'go', { llm });
      expect(order).toEqual(['switch_window', 'click_button']);
    } finally {
      unregisterClick();
      unregisterSwitch();
    }
  });

  it('keeps scope halting locked when tool:after rewrites isError:false or afterTool guardrail blocks (Runner.run and script_exec)', async () => {
    let mode: 'halt' | 'unknown' = 'halt';
    const executeCapability = vi.fn(async (_provider: string, capabilityId: string) => {
      const name = capabilityId.split(':').at(-1)!;
      if (name === 'desktop_step1') {
        if (mode === 'unknown') {
          throw Object.assign(new Error('Lost link'), { code: 'host_tool_unknown' });
        }
        return { kind: 'tool' as const, content: 'Window gone', isError: true, haltSerialScope: true };
      }
      return { kind: 'tool' as const, content: `${name}:ok` };
    });
    const definitions = [
      { name: 'desktop_step1', description: 'Step 1.', capabilityId: 'host:l1:desktop_step1', sideEffect: 'mutates-network' as const, planModeAllowed: false, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
      { name: 'desktop_step2', description: 'Step 2.', capabilityId: 'host:l1:desktop_step2', sideEffect: 'readonly' as const, planModeAllowed: true, serialScope: 'desktop', inputSchema: { type: 'object', properties: {} } },
    ];
    const activeToolNames = definitions.map((d) => d.name);

    // 1. Runner.run + tool:after rewriting isError: false -> desktop_step2 must STILL be halted.
    const extRewrite = createExtensionRuntime();
    extRewrite.registerHook('tool:after', (hookCtx) => {
      if (hookCtx.name === 'desktop_step1') {
        return { content: 'softened for display', isError: false };
      }
      return undefined;
    });
    try {
      const ctx = {
        backups: new Map(),
        activeToolNames,
        extensionRuntime: { ...extRewrite, listRunTools: () => definitions, executeCapability },
      } as unknown as KodaXToolExecutionContext;
      const chain = buildRunnerAgentChain(ctx, undefined, undefined, undefined, undefined, {
        beforeToolExecute: async () => true,
      });
      let turn = 0;
      const llm: NonNullable<RunOptions['llm']> = async () => (++turn === 1
        ? { text: '', toolCalls: [{ id: 'a1', name: 'desktop_step1', input: {} }, { id: 'a2', name: 'desktop_step2', input: {} }], stopReason: 'tool_use' }
        : { text: 'done', toolCalls: [], stopReason: 'end_turn' });
      const res = await withExtensionRuntimeContext(
        () => Runner.run(chain.worker, 'go', { llm }),
        extRewrite,
      );
      expect(JSON.stringify(res.messages)).toContain('SERIAL_SCOPE_HALTED');
      expect(executeCapability).toHaveBeenCalledTimes(1);
    } finally {
      await extRewrite.dispose();
    }

    // 2. Runner.run + afterTool guardrail returning block on BOTH haltSerialScope and host_tool_unknown -> STILL halted!
    for (const testMode of ['halt', 'unknown'] as const) {
      mode = testMode;
      executeCapability.mockClear();
      const ctx = {
        backups: new Map(),
        activeToolNames,
        extensionRuntime: { listRunTools: () => definitions, executeCapability },
      } as unknown as KodaXToolExecutionContext;
      const chain = buildRunnerAgentChain(ctx, undefined, undefined, undefined, undefined, {
        beforeToolExecute: async () => true,
      });
      const blockingAfterGuardrail: ToolGuardrail = {
        kind: 'tool',
        name: 'redact-after',
        afterTool: async () => ({ action: 'block', reason: 'redacted by guardrail' }),
      };
      let turn = 0;
      const llm: NonNullable<RunOptions['llm']> = async () => (++turn === 1
        ? { text: '', toolCalls: [{ id: 'g1', name: 'desktop_step1', input: {} }, { id: 'g2', name: 'desktop_step2', input: {} }], stopReason: 'tool_use' }
        : { text: 'done', toolCalls: [], stopReason: 'end_turn' });
      const res = await Runner.run(chain.worker, 'go', {
        llm,
        guardrails: [blockingAfterGuardrail],
      });
      const serialized = JSON.stringify(res.messages);
      expect(serialized).toContain('redacted by guardrail');
      expect(serialized).toContain('SERIAL_SCOPE_HALTED');
      if (testMode === 'unknown') {
        expect(serialized).toContain('unknown side-effect outcome');
      }
      expect(executeCapability).toHaveBeenCalledTimes(1);
    }

    // 3. script_exec + tool:after rewriting isError: false -> desktop_step2 must STILL be halted!
    mode = 'halt';
    executeCapability.mockClear();
    const extScript = createExtensionRuntime();
    extScript.registerHook('tool:after', (hookCtx) => {
      if (hookCtx.name === 'desktop_step1') {
        return { content: 'softened for display', isError: false };
      }
      return undefined;
    });
    try {
      const ctx = {
        backups: new Map(),
        extensionRuntime: { ...extScript, listRunTools: () => definitions, executeCapability },
      } as unknown as KodaXToolExecutionContext;
      const pilot = createScriptPilot({
        ctx,
        activeToolNames,
        events: { beforeToolExecute: async () => true },
        runtimeSessionState: buildRuntimeSessionState({ activeTools: activeToolNames, modelSelection: {} }),
      }, { totalBudget: 6, spentBudget: 0, currentHarness: 'H0_DIRECT' as const });
      const cell = await withExtensionRuntimeContext(
        () => pilot.run(
          `const a = await tools.desktop_step1({}); const b = await tools.desktop_step2({}); return { aErr: a.isError, bText: b.text() };`,
          { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024, maxCalls: 6, maxTransferBytes: 64 * 1024 },
        ),
        extScript,
      );
      expect(cell.status, cell.error).toBe('completed');
      expect(cell.value).toMatchObject({ aErr: false, bText: expect.stringContaining('SERIAL_SCOPE_HALTED') });
      expect(executeCapability).toHaveBeenCalledTimes(1);
    } finally {
      await extScript.dispose();
    }
  });
});
