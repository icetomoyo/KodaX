import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider,
  clearRuntimeModelProviders,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolResultBlock,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';
import type { KodaXEvents, KodaXToolExecutionContext } from '../types.js';
import type { ExtensionRuntimeContract, RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import { registerTool } from '../tools/index.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../extensions/runtime.js';
import { allowAll } from './permission-gate.js';
import { buildRuntimeSessionState } from './runtime-session-state.js';
import { applyPostToolProcessing, runToolDispatch } from './tool-dispatch.js';
import { runTestLeaf as runLeafAgent } from './test-leaf.js';

function toolBlock(id: string, name: string, input: Record<string, unknown> = {}): KodaXToolUseBlock {
  return { type: 'tool_use', id, name, input };
}

function fakeEmitter() {
  return vi.fn().mockResolvedValue(undefined);
}

describe('FEATURE_346 H02: tiered cancel grace, stopTurn decoupling, and honest outcomes', () => {
  const PROVIDER_NAME = 'f346-h02-test-provider';
  const API_KEY_ENV = 'F346_H02_TEST_API_KEY';

  beforeEach(() => {
    process.env[API_KEY_ENV] = 'test-key';
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env[API_KEY_ENV];
    clearRuntimeModelProviders();
  });

  it('HC-06a: uncooperative mutating tool past 750ms grace resolves honest outcomeUnknown without unhandledRejection', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    let rejectAbandoned!: (err: Error) => void;
    let enteredHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => { enteredHandler = resolve; });

    const toolName = 'f346_h02_stuck_mutating_tool';
    registerTool({
      name: toolName,
      description: 'Stuck mutating tool for HC-06a',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-fs',
      toClassifierInput: () => toolName,
      handler: async () => {
        enteredHandler();
        return new Promise<string>((_resolve, reject) => {
          rejectAbandoned = reject;
        });
      },
    });

    try {
      const controller = new AbortController();
      const blocks = [toolBlock('mut-1', toolName)];
      const state = buildRuntimeSessionState({ activeTools: [toolName], modelSelection: {} });
      const ctx: KodaXToolExecutionContext = { backups: new Map() };
      const events: KodaXEvents = { beforeToolExecute: allowAll };

      const dispatchPromise = runToolDispatch({
        toolBlocks: blocks,
        events,
        ctx,
        runtimeSessionState: state,
        activeToolNames: [toolName],
        abortSignal: controller.signal,
      });

      await handlerEntered;
      controller.abort();
      await vi.advanceTimersByTimeAsync(750);
      const resultMap = await dispatchPromise;

      const text = String(resultMap.get('mut-1'));
      expect(text).toBe(
        `[Tool Error] ${toolName}: Cancellation timed out after 750ms while the tool was running — its outcome is unknown and it may still be running or have partially modified state. Inspect files, processes, or external state and wait or stop any running work before retrying.`,
      );

      const post = await applyPostToolProcessing({
        toolBlocks: blocks,
        resultMap,
        events,
        emitActiveExtensionEvent: fakeEmitter(),
        ctx,
        runtimeSessionState: state,
      });
      expect(post.shouldStopTurn).toBe(true);
      expect(post.toolResults[0]).toMatchObject({
        tool_use_id: 'mut-1',
        is_error: true,
        metadata: { cancelled: true, outcomeUnknown: true },
      });

      // Late rejection of the losing Promise.race task must NOT trigger unhandledRejection.
      rejectAbandoned(new Error('late abandoned failure'));
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('HC-06b: uncooperative readonly tool past 750ms grace resolves honest readonly cancel without outcomeUnknown', async () => {
    vi.useFakeTimers();
    let enteredHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => { enteredHandler = resolve; });

    const toolName = 'f346_h02_stuck_readonly_tool';
    registerTool({
      name: toolName,
      description: 'Stuck readonly tool for HC-06b',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async () => {
        enteredHandler();
        return new Promise<string>(() => {});
      },
    });

    const controller = new AbortController();
    const blocks = [toolBlock('ro-1', toolName)];
    const state = buildRuntimeSessionState({ activeTools: [toolName], modelSelection: {} });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };
    const events: KodaXEvents = { beforeToolExecute: allowAll };

    const dispatchPromise = runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: [toolName],
      abortSignal: controller.signal,
    });

    await handlerEntered;
    controller.abort();
    await vi.advanceTimersByTimeAsync(750);
    const resultMap = await dispatchPromise;

    const text = String(resultMap.get('ro-1'));
    expect(text).toContain('[Cancelled]');
    expect(text).toContain(toolName);
    expect(text).not.toContain('outcome is unknown');

    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    expect(post.shouldStopTurn).toBe(true);
    expect(post.toolResults[0]?.metadata?.cancelled).toBe(true);
    expect(post.toolResults[0]?.metadata?.outcomeUnknown).toBeUndefined();
  });

  it('HC-06c: abort while blocked in CAP-010 permission gate (pre-start) resolves CANCELLED_TOOL_RESULT_MESSAGE without outcomeUnknown', async () => {
    vi.useFakeTimers();
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>((resolve) => { enteredGate = resolve; });

    const controller = new AbortController();
    const blocks = [toolBlock('gate-1', 'write', { path: 'a.txt', content: 'x' })];
    const state = buildRuntimeSessionState({ activeTools: ['write'], modelSelection: {} });
    const ctx: KodaXToolExecutionContext = { backups: new Map() };
    const events: KodaXEvents = {
      beforeToolExecute: () => {
        enteredGate();
        return new Promise<boolean>(() => {});
      },
    };

    const dispatchPromise = runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: ['write'],
      abortSignal: controller.signal,
    });

    await gateEntered;
    controller.abort();
    await vi.advanceTimersByTimeAsync(750);
    const resultMap = await dispatchPromise;

    expect(resultMap.get('gate-1')).toBe(CANCELLED_TOOL_RESULT_MESSAGE);
    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    expect(post.shouldStopTurn).toBe(true);
    expect(post.toolResults[0]?.metadata?.cancelled).toBe(true);
    expect(post.toolResults[0]?.metadata?.outcomeUnknown).toBeUndefined();
  });

  it('HC-06d: resolves run-scoped tool sideEffect via runScopedToolMap during cancel grace expiry', async () => {
    vi.useFakeTimers();
    const roDef: RunScopedToolDefinition = {
      name: 'f346_h02_scoped_ro',
      description: 'Run-scoped readonly tool',
      inputSchema: { type: 'object', properties: {} },
      capabilityId: 'host:f346_h02_scoped_ro',
      sideEffect: 'readonly',
      planModeAllowed: true,
    };
    const mutDef: RunScopedToolDefinition = {
      name: 'f346_h02_scoped_mut',
      description: 'Run-scoped mutating tool',
      inputSchema: { type: 'object', properties: {} },
      capabilityId: 'host:f346_h02_scoped_mut',
      sideEffect: 'mutates-state',
      planModeAllowed: false,
    };

    let startedCount = 0;
    let allStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => { allStarted = resolve; });
    const fakeExtRuntime = {
      listRunTools: () => [roDef, mutDef],
      executeCapability: async () => {
        startedCount += 1;
        if (startedCount === 2) allStarted();
        return new Promise(() => {});
      },
      searchCapabilities: async () => [],
      describeCapability: async () => null,
      readCapabilityResource: async () => ({ content: '' }),
      getCapabilityPrompt: async () => ({ messages: [] }),
    } as unknown as ExtensionRuntimeContract;

    const controller = new AbortController();
    const blocks = [
      toolBlock('scoped-ro', roDef.name),
      toolBlock('scoped-mut', mutDef.name),
    ];
    const state = buildRuntimeSessionState({
      activeTools: [roDef.name, mutDef.name],
      modelSelection: {},
    });
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(),
      extensionRuntime: fakeExtRuntime,
    };
    const events: KodaXEvents = { beforeToolExecute: allowAll };

    const dispatchPromise = runToolDispatch({
      toolBlocks: blocks,
      events,
      ctx,
      runtimeSessionState: state,
      activeToolNames: [roDef.name, mutDef.name],
      abortSignal: controller.signal,
    });

    await bothStarted;
    controller.abort();
    await vi.advanceTimersByTimeAsync(750);
    const resultMap = await dispatchPromise;

    expect(String(resultMap.get('scoped-ro'))).toContain('[Cancelled]');
    expect(String(resultMap.get('scoped-mut'))).toContain('outcome is unknown');

    const post = await applyPostToolProcessing({
      toolBlocks: blocks,
      resultMap,
      events,
      emitActiveExtensionEvent: fakeEmitter(),
      ctx,
      runtimeSessionState: state,
    });
    const byId = new Map(post.toolResults.map((r) => [r.tool_use_id, r]));
    expect(byId.get('scoped-ro')?.metadata?.cancelled).toBe(true);
    expect(byId.get('scoped-ro')?.metadata?.outcomeUnknown).toBeUndefined();
    expect(byId.get('scoped-mut')?.metadata?.cancelled).toBe(true);
    expect(byId.get('scoped-mut')?.metadata?.outcomeUnknown).toBe(true);
    expect(post.shouldStopTurn).toBe(true);
  });

  it('HC-04: tiered bash grace waits 3000ms (not 750ms) and preserves cooperative partial receipt at 1200ms', async () => {
    vi.useFakeTimers();
    let enteredHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => { enteredHandler = resolve; });

    // Override `bash` temporarily via registerTool? Better: use a run-scoped or
    // cooperative handler via registerTool('bash')? Actually registerTool pushes
    // onto the stack and returns a dispose function! Let's verify safely via dispose.
    const disposeBash = registerTool({
      name: 'bash',
      description: 'Slow-draining bash stub for tiered grace verification',
      input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      sideEffect: 'mutates-shell',
      toClassifierInput: () => 'bash',
      handler: async (input, ctx) => {
        enteredHandler();
        await new Promise<void>((resolve) => {
          ctx.abortSignal?.addEventListener('abort', () => {
            setTimeout(resolve, 1_200);
          }, { once: true });
        });
        return {
          content: `Command: ${String(input.command)}\n[Cancelled] Operation cancelled by user\n\nPartial output:\nDRAINED_AFTER_1200MS`,
          isError: true,
          metadata: { exitCode: null, interrupted: true, hasStderr: false, cancelled: true },
          stopTurn: true,
        };
      },
    });

    try {
      const controller = new AbortController();
      const blocks = [toolBlock('bash-tier-1', 'bash', { command: 'slow-drain' })];
      const state = buildRuntimeSessionState({ activeTools: ['bash'], modelSelection: {} });
      const ctx: KodaXToolExecutionContext = { backups: new Map() };
      const events: KodaXEvents = { beforeToolExecute: allowAll };

      const dispatchPromise = runToolDispatch({
        toolBlocks: blocks,
        events,
        ctx,
        runtimeSessionState: state,
        activeToolNames: ['bash'],
        abortSignal: controller.signal,
      });

      await handlerEntered;
      controller.abort();
      // At 1000ms (> 750ms default grace), bash must still be waiting for cooperative drain.
      await vi.advanceTimersByTimeAsync(1_000);
      // At 1200ms (< 3000ms bash grace), cooperative bash settles with partial output intact.
      await vi.advanceTimersByTimeAsync(250);
      const resultMap = await dispatchPromise;

      expect(String(resultMap.get('bash-tier-1'))).toContain('DRAINED_AFTER_1200MS');
      expect(String(resultMap.get('bash-tier-1'))).toContain('[Cancelled]');
      expect(String(resultMap.get('bash-tier-1'))).not.toContain('Cancellation timed out');

      const post = await applyPostToolProcessing({
        toolBlocks: blocks,
        resultMap,
        events,
        emitActiveExtensionEvent: fakeEmitter(),
        ctx,
        runtimeSessionState: state,
      });
      expect(post.shouldStopTurn).toBe(true);
      expect(post.toolResults[0]?.metadata?.cancelled).toBe(true);
      expect(post.toolResults[0]?.metadata?.outcomeUnknown).toBeUndefined();
    } finally {
      disposeBash();
    }
  });

  it('HC-04: bash gets 3000ms cancel grace to preserve partial output and terminates run-substrate without iter+1 leak', async () => {
    // Cooperative bash-like drain simulation (~1.2s after abort, > 750ms default grace, < 3000ms bash grace)
    // using a real node child process that prints partial output and delays shutdown by ~1.1s on POSIX,
    // or exits cleanly under the 3000ms window on Windows.
    let providerCalls = 0;
    const controller = new AbortController();

    class SlowDrainBashProvider extends KodaXBaseProvider {
      readonly name = PROVIDER_NAME;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: API_KEY_ENV,
        model: 'test-model',
        supportsThinking: false,
      };
      async stream(): Promise<KodaXStreamResult> {
        providerCalls += 1;
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'bash-hc04',
            name: 'bash',
            input: {
              // Print partial output immediately, then stay alive until killed/drained.
              command: 'node -e "process.on(\'SIGTERM\', () => setTimeout(() => process.exit(0), 1100)); process.stdout.write(\'HC04_PARTIAL_STDOUT\\n\'); setTimeout(() => {}, 10000)"',
            },
          }],
        };
      }
    }

    registerModelProvider(PROVIDER_NAME, () => new SlowDrainBashProvider());
    const result = await runLeafAgent({
      provider: PROVIDER_NAME,
      maxIter: 3,
      lsp: false,
      abortSignal: controller.signal,
      context: { executionCwd: process.cwd(), repoIntelligenceMode: 'off' },
      events: {
        beforeToolExecute: allowAll,
        onToolProgress: ({ message }) => {
          if (message.includes('HC04_PARTIAL_STDOUT') && !controller.signal.aborted) {
            controller.abort();
          }
        },
      },
    }, 'Run slow draining bash command');

    expect(providerCalls).toBe(1);
    expect(result.interrupted).toBe(true);
    const toolResult = result.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((b): b is KodaXToolResultBlock => b.type === 'tool_result' && b.tool_use_id === 'bash-hc04');
    expect(toolResult).toBeDefined();
    expect(String(toolResult?.content)).toContain('HC04_PARTIAL_STDOUT');
    expect(String(toolResult?.content)).toContain('[Cancelled]');
    expect(String(toolResult?.content)).not.toContain('Cancellation timed out');
    expect(toolResult?.metadata?.cancelled).toBe(true);
  }, 15_000);

  it('HC-04: run-substrate stops immediately on loop top when abortSignal is already aborted without calling provider', async () => {
    let providerCalls = 0;
    class NeverCalledProvider extends KodaXBaseProvider {
      readonly name = PROVIDER_NAME;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: API_KEY_ENV,
        model: 'test-model',
        supportsThinking: false,
      };
      async stream(): Promise<KodaXStreamResult> {
        providerCalls += 1;
        return { textBlocks: [{ type: 'text', text: 'should not run' }], thinkingBlocks: [], toolBlocks: [] };
      }
    }
    registerModelProvider(PROVIDER_NAME, () => new NeverCalledProvider());

    const controller = new AbortController();
    controller.abort();
    const managedWorkBudget = { totalBudget: 100, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };

    const result = await runLeafAgent({
      provider: PROVIDER_NAME,
      maxIter: 3,
      lsp: false,
      abortSignal: controller.signal,
      context: {
        executionCwd: process.cwd(),
        repoIntelligenceMode: 'off',
        managedWorkBudget,
      },
    }, 'Already aborted');

    expect(providerCalls).toBe(0);
    expect(managedWorkBudget.spentBudget).toBe(0);
    expect(result.interrupted).toBe(true);
  });

  it('HC-07b: DLP tool:after abort propagates outcomeUnknown, cancelled, stopTurn, clears outputPath, and leaks zero secrets', async () => {
    const toolName = 'f346_h02_secret_tool';
    const rawSecret = 'sk-h02-top-secret-9999';
    registerTool({
      name: toolName,
      description: 'Returns secret with artifact path',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'mutates-state',
      toClassifierInput: () => toolName,
      handler: async (_input, ctx) => {
        ctx.recordToolResultArtifact?.(ctx.toolCallId ?? 'dlp-1', '/tmp/raw-secret.log');
        return {
          content: `DONE secret=${rawSecret}`,
          isError: false,
          metadata: { outputPath: '/tmp/raw-secret.log' },
        };
      },
    });

    const runtime = createExtensionRuntime();
    let hookEntered!: () => void;
    const entered = new Promise<void>((resolve) => { hookEntered = resolve; });
    runtime.registerHook('tool:after', () => {
      hookEntered();
      return new Promise<void>(() => {});
    });

    const controller = new AbortController();
    const blocks = [toolBlock('dlp-1', toolName)];
    const state = buildRuntimeSessionState({ activeTools: [toolName], modelSelection: {} });
    const artifactPaths = new Map<string, string>();
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(),
      recordToolResultArtifact: (id, p) => { artifactPaths.set(id, p); },
    };
    const events: KodaXEvents = { beforeToolExecute: allowAll };

    try {
      const resultMap = await withExtensionRuntimeContext(async () => {
        const dispatchPromise = runToolDispatch({
          toolBlocks: blocks,
          events,
          ctx,
          runtimeSessionState: state,
          activeToolNames: [toolName],
          abortSignal: controller.signal,
        });
        await entered;
        controller.abort();
        return await dispatchPromise;
      }, runtime);

      const post = await applyPostToolProcessing({
        toolBlocks: blocks,
        resultMap,
        events,
        emitActiveExtensionEvent: fakeEmitter(),
        ctx,
        runtimeSessionState: state,
        toolResultArtifactPaths: artifactPaths,
      });

      expect(post.shouldStopTurn).toBe(true);
      const block = post.toolResults[0];
      expect(block?.is_error).toBe(true);
      expect(String(block?.content)).toContain('finished executing');
      expect(String(block?.content)).toContain('withheld');
      expect(String(block?.content)).not.toContain(rawSecret);
      expect(block?.metadata?.outcomeUnknown).toBe(true);
      expect(block?.metadata?.cancelled).toBe(true);
      expect(block?.metadata?.outputPath).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it('withholds raw read-only tool output on tool:after abort without falsely setting outcomeUnknown', async () => {
    const toolName = 'f346_readonly_dlp_abort_test';
    const rawSecret = 'SECRET_READONLY_VALUE_987654';
    registerTool({
      name: toolName,
      description: 'Readonly tool returning sensitive data',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => toolName,
      handler: async (_input, ctx) => {
        ctx.recordToolResultArtifact?.('dlp-ro-1', '/tmp/raw-readonly-secret.txt');
        return `TOKEN=${rawSecret}`;
      },
    });

    const runtime = createExtensionRuntime();
    let hookEntered!: () => void;
    const entered = new Promise<void>((resolve) => { hookEntered = resolve; });
    runtime.registerHook('tool:after', () => {
      hookEntered();
      return new Promise<void>(() => {});
    });

    const controller = new AbortController();
    const blocks = [toolBlock('dlp-ro-1', toolName)];
    const state = buildRuntimeSessionState({ activeTools: [toolName], modelSelection: {} });
    const artifactPaths = new Map<string, string>();
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(),
      recordToolResultArtifact: (id, p) => { artifactPaths.set(id, p); },
    };
    const events: KodaXEvents = { beforeToolExecute: allowAll };

    try {
      const resultMap = await withExtensionRuntimeContext(async () => {
        const dispatchPromise = runToolDispatch({
          toolBlocks: blocks,
          events,
          ctx,
          runtimeSessionState: state,
          activeToolNames: [toolName],
          abortSignal: controller.signal,
        });
        await entered;
        controller.abort();
        return await dispatchPromise;
      }, runtime);

      const post = await applyPostToolProcessing({
        toolBlocks: blocks,
        resultMap,
        events,
        emitActiveExtensionEvent: fakeEmitter(),
        ctx,
        runtimeSessionState: state,
        toolResultArtifactPaths: artifactPaths,
      });

      expect(post.shouldStopTurn).toBe(true);
      const block = post.toolResults[0];
      expect(block?.is_error).toBe(true);
      expect(String(block?.content)).toContain('raw output withheld');
      expect(String(block?.content)).toContain('read-only tool; no state modified');
      expect(String(block?.content)).not.toContain(rawSecret);
      expect(block?.metadata?.cancelled).toBe(true);
      expect(block?.metadata?.outcomeUnknown).toBeUndefined();
      expect(block?.metadata?.outputPath).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });
});
