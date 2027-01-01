import { afterEach, describe, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import type { KodaXToolUseBlock } from '@kodax-ai/llm';
import type { KodaXEvents, KodaXToolExecutionContext } from '../types.js';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import { registerTool } from '../tools/index.js';
import { allowAll } from './permission-gate.js';
import { buildRuntimeSessionState } from './runtime-session-state.js';
import { applyPostToolProcessing, runToolDispatch } from './tool-dispatch.js';

function toolBlock(id: string, name: string, input: Record<string, unknown> = {}): KodaXToolUseBlock {
  return { type: 'tool_use', id, name, input };
}

function fakeEmitter() {
  return vi.fn().mockResolvedValue(undefined);
}

function createAbortError(message = 'aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

describe('FEATURE_346 H03: runToolDispatch parallel & scoped sibling isolation', () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()!();
    }
  });

  it('HC-08d: preserves resolved parallel siblings when another sibling throws unexpectedly', async () => {
    const okToolName = 'f346_h03_ok_tool';
    disposers.push(registerTool({
      name: okToolName,
      description: 'Successful parallel sibling tool',
      input_schema: { type: 'object', properties: { tag: { type: 'string' } } },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return `receipt:${String(input.tag)}`;
      },
    }));

    const events: KodaXEvents = {
      beforeToolExecute: async (_name, _input, hint) => {
        if (hint?.toolId === 'throw-2') {
          throw new Error('unexpected-dispatch-boom');
        }
        return true;
      },
    };

    const blocks = [
      toolBlock('ok-1', okToolName, { tag: 'ok-1' }),
      toolBlock('throw-2', 'write'),
      toolBlock('ok-3', okToolName, { tag: 'ok-3' }),
    ];
    const state = buildRuntimeSessionState({
      activeTools: [okToolName, 'write'],
      modelSelection: {},
    });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };

    const resultMap = await runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: [okToolName, 'write'],
      abortSignal: undefined,
    });

    expect(resultMap.get('ok-1')).toBe('receipt:ok-1');
    expect(resultMap.get('ok-3')).toBe('receipt:ok-3');
    expect(String(resultMap.get('throw-2'))).toContain('[Tool Error]');
    expect(String(resultMap.get('throw-2'))).toContain('unexpected-dispatch-boom');

    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    const byId = new Map(post.toolResults.map((r) => [r.tool_use_id, r]));
    expect(byId.get('ok-1')?.is_error).toBe(false);
    expect(byId.get('ok-3')?.is_error).toBe(false);
    expect(byId.get('throw-2')?.is_error).toBe(true);
  });

  it('HC-08g: isolates throwing scoped-queue call from parallel siblings and subsequent calls in the same scope', async () => {
    const scopedName = 'f346_h03_scoped_tool';
    const parallelName = 'f346_h03_parallel_ok';
    disposers.push(registerTool({
      name: scopedName,
      description: 'Scoped tool',
      input_schema: { type: 'object', properties: { step: { type: 'string' } } },
      sideEffect: 'mutates-state',
      serialScope: 'scope-alpha',
      toClassifierInput: () => scopedName,
      handler: async (input) => `scoped:${String(input.step)}`,
    }));
    disposers.push(registerTool({
      name: parallelName,
      description: 'Parallel sibling tool',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return 'parallel-ok';
      },
    }));

    const events: KodaXEvents = {
      beforeToolExecute: async (_name, _input, hint) => {
        if (hint?.toolId === 'sc-1') {
          throw new Error('scope-first-boom');
        }
        return true;
      },
    };

    const blocks = [
      toolBlock('sc-1', scopedName, { step: '1' }),
      toolBlock('sc-2', scopedName, { step: '2' }),
      toolBlock('par-1', parallelName),
    ];
    const state = buildRuntimeSessionState({
      activeTools: [scopedName, parallelName],
      modelSelection: {},
    });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };

    const resultMap = await runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: [scopedName, parallelName],
      abortSignal: undefined,
    });

    expect(resultMap.get('par-1')).toBe('parallel-ok');
    expect(String(resultMap.get('sc-1'))).toContain('scope-first-boom');
    expect(resultMap.get('sc-2')).toBe('scoped:2');
  });

  it('HC-08e: isolates mid-flight AbortError in parallel mutating sibling, preserving fast sibling and unstarted serial bash', async () => {
    const controller = new AbortController();
    const fastToolName = 'f346_h03_fast_ro';
    const abortMutToolName = 'f346_h03_abort_mut';

    let mutEntered!: () => void;
    const mutStarted = new Promise<void>((resolve) => { mutEntered = resolve; });

    disposers.push(registerTool({
      name: fastToolName,
      description: 'Fast readonly sibling',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async () => {
        await mutStarted;
        return 'fast-ok';
      },
    }));

    disposers.push(registerTool({
      name: abortMutToolName,
      description: 'Mutating sibling that throws AbortError immediately on abort',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-fs',
      toClassifierInput: () => abortMutToolName,
      handler: async (_input, ctx) => {
        mutEntered();
        return new Promise<string>((_resolve, reject) => {
          const onAbort = (): void => {
            reject(createAbortError('mut sibling aborted'));
          };
          if (ctx.abortSignal?.aborted) {
            onAbort();
            return;
          }
          ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    }));

    const bashHandler = vi.fn(async () => 'bash-must-not-run');
    disposers.push(registerTool({
      name: 'bash',
      description: 'Stub bash to assert unstarted skip',
      input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      sideEffect: 'mutates-shell',
      toClassifierInput: () => 'bash',
      handler: bashHandler,
    }));

    const blocks = [
      toolBlock('p-fast', fastToolName),
      toolBlock('p-mut', abortMutToolName),
      toolBlock('s-bash', 'bash', { command: 'echo never' }),
    ];
    const state = buildRuntimeSessionState({
      activeTools: [fastToolName, abortMutToolName, 'bash'],
      modelSelection: {},
    });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };
    const events: KodaXEvents = {
      beforeToolExecute: allowAll,
      // When afterTool guardrail throws AbortError inside executeAdmittedTool,
      // executePreparedToolCall must catch it when signal.aborted is true.
    };

    const dispatchPromise = runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: [fastToolName, abortMutToolName, 'bash'],
      abortSignal: controller.signal,
      toolGuardrails: [
        {
          kind: 'tool',
          name: 'abort-throwing-after',
          afterTool: async (call) => {
            if (call.id === 'p-mut') {
              throw createAbortError('after guardrail aborted');
            }
            return { action: 'allow' };
          },
        },
      ],
      guardrailContext: {
        agent: { name: 'test', instructions: '' },
        messages: [],
      },
    });

    await mutStarted;
    // Wait a tick so fast_ro finishes and resolves cleanly, then abort.
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    const resultMap = await dispatchPromise;
    expect(bashHandler).not.toHaveBeenCalled();
    expect(resultMap.get('p-fast')).toBe('fast-ok');
    expect(String(resultMap.get('p-mut'))).toContain('outcome is unknown');
    expect(String(resultMap.get('p-mut'))).toMatch(/may still be running/i);
    expect(resultMap.get('s-bash')).toBe(CANCELLED_TOOL_RESULT_MESSAGE);

    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    expect(post.shouldStopTurn).toBe(true);
    const byId = new Map(post.toolResults.map((r) => [r.tool_use_id, r]));
    expect(byId.get('p-fast')?.is_error).toBe(false);
    expect(byId.get('p-mut')?.is_error).toBe(true);
    expect(byId.get('p-mut')?.metadata).toMatchObject({ cancelled: true, outcomeUnknown: true });
    expect(byId.get('s-bash')?.metadata?.cancelled).toBe(true);
    expect(byId.get('s-bash')?.metadata?.outcomeUnknown).toBeUndefined();
  });

  it('HC-08f: pre-start abort throw in beforeToolExecute returns CANCELLED_TOOL_RESULT_MESSAGE and preserves sibling', async () => {
    const controller = new AbortController();
    const blocks = [
      toolBlock('ok-sib', 'read'),
      toolBlock('pre-abort', 'write'),
    ];
    const state = buildRuntimeSessionState({
      activeTools: ['read', 'write'],
      modelSelection: {},
    });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };
    const events: KodaXEvents = {
      beforeToolExecute: async (_name, _input, hint) => {
        if (hint?.toolId === 'pre-abort') {
          controller.abort();
          throw createAbortError('cancelled in permission gate');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return 'ok-sib-receipt';
      },
    };

    const resultMap = await runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: ['read', 'write'],
      abortSignal: controller.signal,
    });

    expect(resultMap.get('ok-sib')).toBe('ok-sib-receipt');
    expect(resultMap.get('pre-abort')).toBe(CANCELLED_TOOL_RESULT_MESSAGE);

    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    expect(post.shouldStopTurn).toBe(true);
    const byId = new Map(post.toolResults.map((r) => [r.tool_use_id, r]));
    expect(byId.get('pre-abort')?.metadata?.cancelled).toBe(true);
    expect(byId.get('pre-abort')?.metadata?.outcomeUnknown).toBeUndefined();
  });

  it('preserves genuine non-abort exceptions with outcomeUnknown and diagnostic warning even when abortSignal is active', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiagnostics = setKodaXDiagnosticSink((entry) => {
      diagnostics.push(entry);
    });
    const controller = new AbortController();
    const crashingToolName = 'f346_h03_non_abort_crash';
    disposers.push(registerTool({
      name: crashingToolName,
      description: 'Tool whose post-execution guardrail throws a real non-abort crash after abort fires',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-fs',
      toClassifierInput: () => crashingToolName,
      handler: async () => {
        controller.abort();
        return 'mutated-on-disk';
      },
    }));

    try {
      const blocks = [toolBlock('crash-1', crashingToolName)];
      const state = buildRuntimeSessionState({
        activeTools: [crashingToolName],
        modelSelection: {},
      });
      const ctx: KodaXToolExecutionContext = { backups: new Map() };
      const events: KodaXEvents = { beforeToolExecute: allowAll };

      const resultMap = await runToolDispatch({
        toolBlocks: blocks,
        events,
        ctx,
        runtimeSessionState: state,
        activeToolNames: [crashingToolName],
        abortSignal: controller.signal,
        toolGuardrails: [
          {
            kind: 'tool',
            name: 'crashing-after',
            afterTool: async () => {
              throw new TypeError('real-guardrail-bug');
            },
          },
        ],
        guardrailContext: {
          agent: { name: 'test', instructions: '' },
          messages: [],
        },
      });

      const content = String(resultMap.get('crash-1'));
      expect(content).toContain(`[Tool Error] ${crashingToolName}: real-guardrail-bug`);
      expect(content).not.toContain('[Cancelled]');

      const post = await applyPostToolProcessing({
        toolBlocks: blocks,
        resultMap,
        events,
        emitActiveExtensionEvent: fakeEmitter(),
        ctx,
        runtimeSessionState: state,
      });
      expect(post.toolResults[0]).toMatchObject({
        tool_use_id: 'crash-1',
        is_error: true,
        metadata: { outcomeUnknown: true },
      });
      expect(post.toolResults[0]?.metadata?.cancelled).toBeUndefined();
      expect(diagnostics).toContainEqual(expect.objectContaining({
        source: 'coding:tool-dispatch',
        level: 'warn',
      }));
    } finally {
      restoreDiagnostics();
    }
  });
});
