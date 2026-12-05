/**
 * Contract test for CAP-024: tool execution dispatch + `createToolResultBlock`
 *
 * Inventory entry: docs/features/v0.7.29-capability-inventory.md#cap-024-tool-execution-dispatch
 *
 * Test obligations:
 * - CAP-TOOL-DISPATCH-001: success path produces tool_result block
 * - CAP-TOOL-DISPATCH-002: error path triggers CAP-015 (edit recovery)
 * - CAP-TOOL-DISPATCH-003: cancellation surfaces correctly
 *
 * Risk: LOW
 *
 * Class: 1
 *
 * Verified location: agent-runtime/tool-dispatch.ts (extracted from
 * agent.ts:873-880 (`createToolResultBlock`) + 1306-1379
 * (`executeToolCall`) — pre-FEATURE_100 baseline — during FEATURE_100 P2)
 *
 * Time-ordering constraint: AFTER permission gate (CAP-010); results
 * feed into mutation reflection (CAP-016) and tool-result truncation
 * guardrail.
 *
 * Active here:
 *   - The 7-step dispatch sequence: abort gate → visibility events →
 *     permission gate (override) → active-tool gate → write block
 *     (CAP-015) → tool execution → MCP fallback (CAP-025).
 *   - `createToolResultBlock` `is_error` field omission contract (CAP-037 envelope).
 *
 * Deferred (P3 — needs full Runner-frame fixture / live tool registry):
 * - CAP-TOOL-DISPATCH-002 integration: full edit-recovery round-trip
 *   (anchor-not-found → recovery prompt → next-turn retry). The unit
 *   contract that the dispatch path WIRES recovery is pinned here via
 *   the `maybeBlockExistingFileWrite` short-circuit; the multi-turn
 *   recovery flow is integration-tested in `child-executor.test.ts`.
 *
 * STATUS: ACTIVE since FEATURE_100 P2 for the dispatch sequence.
 */

import { allowAll } from '../permission-gate.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../../extensions/runtime.js';
import { describe, expect, it, vi } from 'vitest';

import type {
  KodaXEvents,
  KodaXToolExecutionContext,
} from '../../types.js';
import {
  createToolResultBlock,
  executeToolCall,
} from '../tool-dispatch.js';
import {
  registerTool,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
} from '../../tools/index.js';
import {
  buildRuntimeSessionState,
  type RuntimeSessionState,
} from '../runtime-session-state.js';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../../constants.js';
import type { RunnableToolCall } from '../middleware/edit-recovery.js';

function freshState(): RuntimeSessionState {
  return buildRuntimeSessionState({
    activeTools: ['read', 'edit', 'write'],
    modelSelection: {},
  });
}

function makeCtx(): KodaXToolExecutionContext {
  return { backups: new Map() };
}

function makeToolCall(
  name: string,
  input: Record<string, unknown> = {},
): RunnableToolCall {
  return { id: 't1', name, input } as RunnableToolCall;
}

describe('CAP-024: createToolResultBlock — is_error envelope detection', () => {
  it('CAP-TOOL-DISPATCH-001a: success content → block omits `is_error` field', () => {
    const block = createToolResultBlock('id-1', 'hello world');
    expect(block).toEqual({
      type: 'tool_result',
      tool_use_id: 'id-1',
      content: 'hello world',
    });
    expect('is_error' in block).toBe(false);
  });

  it('CAP-TOOL-DISPATCH-001b: `[Tool Error]` prefix → block sets `is_error: true`', () => {
    const block = createToolResultBlock('id-2', '[Tool Error] read: missing');
    expect(block.is_error).toBe(true);
  });

  it('CAP-TOOL-DISPATCH-001c: `[Cancelled]` prefix → also sets `is_error: true` (CAP-037 envelope shape)', () => {
    const block = createToolResultBlock('id-3', '[Cancelled] user aborted');
    expect(block.is_error).toBe(true);
  });

  it('CAP-TOOL-DISPATCH-001d: `[Blocked]` prefix → also sets `is_error: true`', () => {
    const block = createToolResultBlock('id-4', '[Blocked] permission denied');
    expect(block.is_error).toBe(true);
  });
});

describe('CAP-024: executeToolCall — abort gate (Issue 088)', () => {
  it('CAP-TOOL-DISPATCH-003: pre-aborted signal → returns CANCELLED_TOOL_RESULT_MESSAGE WITHOUT executing the tool', async () => {
    const aborted = new AbortController();
    aborted.abort();

    let toolStarted = false;
    const events: KodaXEvents = {
      onToolUseStart: () => { toolStarted = true; },
    };

    const result = await executeToolCall(
      events,
      makeToolCall('read', { path: 'x' }),
      makeCtx(),
      freshState(),
      undefined,
      aborted.signal,
    );

    expect(result).toBe(CANCELLED_TOOL_RESULT_MESSAGE);
    // Abort gate fires BEFORE the start event, so the host never sees
    // the tool fire — important for cancel-during-await UX.
    expect(toolStarted).toBe(false);
  });
});

describe('FEATURE_247 (R7): executeToolCall stamps toolCallId onto the handler ctx', () => {
  it('the tool handler receives ctx.toolCallId equal to the LLM tool_use block id', async () => {
    let seen: string | undefined = 'UNSET';
    registerTool({
      name: 'feature_247_capture_ctx',
      description: 'test-only tool that records ctx.toolCallId',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async (_input, ctx) => {
        seen = ctx.toolCallId;
        return 'ok';
      },
    });

    const state = buildRuntimeSessionState({
      activeTools: ['feature_247_capture_ctx'],
      modelSelection: {},
    });

    await executeToolCall(
      {} as KodaXEvents,
      { id: 'tc-42', name: 'feature_247_capture_ctx', input: {} } as RunnableToolCall,
      makeCtx(),
      state,
    );

    expect(seen).toBe('tc-42');
  });
});

describe('CAP-024: executeToolCall — active-tool gate', () => {
  it('CAP-TOOL-DISPATCH-ACTIVE-1: tool name not in `activeToolNames` → returns structured `[Tool Error] ... Tool is not active in the current runtime.` envelope (without invoking permission gate or registry)', async () => {
    const result = await executeToolCall(
      { beforeToolExecute: allowAll },
      makeToolCall('forbidden_tool'),
      makeCtx(),
      freshState(),
      ['read', 'edit'], // forbidden_tool is NOT in this list
    );

    expect(result).toBe('[Tool Error] forbidden_tool: Tool is not active in the current runtime.');
  });

  it('CAP-TOOL-DISPATCH-ACTIVE-2: undefined `activeToolNames` (no restriction) → does NOT short-circuit on this gate', async () => {
    // We don't run the registry here (would need a real tool); instead
    // we use the permission-gate override to short-circuit dispatch
    // BEFORE the registry call, so we can prove the active-tool gate
    // didn't fire (different message would have surfaced).
    const events: KodaXEvents = {
      beforeToolExecute: async () => 'permission-override-result',
    };

    const result = await executeToolCall(
      events,
      makeToolCall('exotic_tool'),
      makeCtx(),
      freshState(),
      undefined, // no restriction
    );

    expect(result).toBe('permission-override-result');
    // Critical: the message is the override, NOT the active-tool gate
    // error. This proves undefined activeToolNames bypasses that gate.
  });
});

describe('CAP-024: executeToolCall — permission gate (CAP-010) override', () => {
  it('CAP-TOOL-DISPATCH-META-1: visible tool start and askUser callbacks receive tool/workflow meta', async () => {
    const workflowCorrelation = {
      workflowRunId: 'run-1',
      childAgentId: 'child-1',
      itemId: 'agent:child-1',
    };
    const onToolUseStart = vi.fn();
    const onToolExecutionStart = vi.fn();
    const onToolExecutionEnd = vi.fn();
    const askUser = vi.fn(async () => 'yes');
    const events: KodaXEvents = {
      workflowCorrelation,
      onToolUseStart,
      onToolExecutionStart,
      onToolExecutionEnd,
      askUser,
    };

    const result = await executeToolCall(
      events,
      makeToolCall('ask_user_question', {
        question: 'Proceed?',
        options: [{ label: 'Yes', value: 'yes' }],
      }),
      makeCtx(),
      freshState(),
      ['ask_user_question'],
    );

    expect(result).toContain('"choice":"yes"');
    expect(onToolUseStart).toHaveBeenCalledWith(
      {
        name: 'ask_user_question',
        id: 't1',
        input: {
          question: 'Proceed?',
          options: [{ label: 'Yes', value: 'yes' }],
        },
      },
      expect.objectContaining({
        toolId: 't1',
        workflowCorrelation,
        executionId: expect.stringMatching(/^execution_/),
      }),
    );
    expect(askUser).toHaveBeenCalledWith(
      {
        question: 'Proceed?',
        kind: 'select',
        options: [{ label: 'Yes', value: 'yes' }],
        multiSelect: false,
        allowCustomInput: true,
      },
      expect.objectContaining({
        toolId: 't1',
        workflowCorrelation,
        executionId: onToolUseStart.mock.calls[0]![1]!.executionId,
      }),
    );
    expect(onToolExecutionStart).toHaveBeenCalledOnce();
    expect(onToolExecutionEnd).toHaveBeenCalledOnce();
  });

  it('CAP-TOOL-DISPATCH-PERMISSION-1: `beforeToolExecute` returning a string short-circuits dispatch and uses the returned string as the result', async () => {
    let registryCalled = false;
    const onToolExecutionStart = vi.fn();
    const onToolExecutionEnd = vi.fn();
    const events: KodaXEvents = {
      beforeToolExecute: async () => '[Blocked] denied by user',
      // Synthesised registry-fail signal — if dispatch leaks past the
      // gate to the real registry, the test would crash on the
      // unknown tool name; the assertion proves we returned early.
      onToolUseStart: () => { registryCalled = true; },
      onToolExecutionStart,
      onToolExecutionEnd,
    };

    const result = await executeToolCall(
      events,
      makeToolCall('read', { path: '/dev/null' }),
      makeCtx(),
      freshState(),
      ['read'],
    );

    expect(result).toBe('[Blocked] denied by user');
    // The start event WAS emitted (before permission gate), but the
    // override prevented the dispatch from reaching the registry.
    expect(registryCalled).toBe(true);
    expect(onToolExecutionStart).not.toHaveBeenCalled();
    expect(onToolExecutionEnd).not.toHaveBeenCalled();
  });
});

describe('CAP-024: executeToolCall — write block (CAP-015) short-circuit', () => {
  it('CAP-TOOL-DISPATCH-EDIT-RECOVERY: a path in `runtimeSessionState.blockedEditWrites` causes `write` to short-circuit with the structured block message (CAP-015 wiring)', async () => {
    // `maybeBlockExistingFileWrite` only blocks when the file ACTUALLY
    // exists (otherwise it self-cleans the blocked entry). Use the
    // contract-test file itself as a guaranteed-existing target — no
    // write actually happens, the block fires before tool execution.
    const path = await import('path');
    const realFile = path.resolve(__filename);
    const state = freshState();
    state.blockedEditWrites.add(realFile);

    const result = await executeToolCall(
      { beforeToolExecute: allowAll },
      makeToolCall('write', { path: __filename, content: 'x' }),
      makeCtx(),
      state,
      ['write'],
    );

    // CAP-015's exact message: `[Tool Error] write: BLOCKED_AFTER_EDIT_FAILURE: ...`
    expect(result).toMatch(/^\[Tool Error\] write: BLOCKED_AFTER_EDIT_FAILURE:/);
  });

  // The "self-cleaning when path no longer exists" branch of
  // `maybeBlockExistingFileWrite` is covered by CAP-015's own contract
  // tests — it's an internal edit-recovery invariant. Re-asserting it
  // through `executeToolCall` would just exercise the same code path
  // through one extra layer (the permission gate fires BEFORE the
  // write-block check, complicating the setup), so we only pin the
  // POSITIVE block-fires case here.
});

describe('CAP-024: executeToolCall — managed-protocol visibility', () => {
  it('CAP-TOOL-DISPATCH-VISIBILITY: managed-protocol tool name (e.g. `emit_managed_protocol`) does NOT fire `onToolUseStart` — invisible to the host (CAP-035)', async () => {
    let started = false;
    const events: KodaXEvents = {
      onToolUseStart: () => { started = true; },
      // Permission-gate override short-circuits BEFORE the registry,
      // so we don't need a real handler for the protocol tool.
      beforeToolExecute: async () => 'managed-result',
    };

    await executeToolCall(
      events,
      makeToolCall('emit_managed_protocol', { payload: {} }),
      makeCtx(),
      freshState(),
      ['emit_managed_protocol'],
    );

    expect(started).toBe(false);
  });
});

describe('CAP-024: executeToolCall — tool:after and undo targetPath (FEATURE_329 E1)', () => {
  it('runs tool:after with matching toolCallId, suppresses handoff on fail-closed, and passes undo targetPath to tool:before', async () => {
    const runtime = createExtensionRuntime();
    const onHandoffRequested = vi.fn();
    let seenUndoTarget: string | undefined = 'unset';
    let seenAfterCallId: string | undefined;

    const disposeTool = runtime.registerTool({
      name: 'feature_329_dispatch_tool',
      description: 'test tool for direct dispatch tool:after',
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      input_schema: { type: 'object', properties: { mode: { type: 'string' } } },
      handler: async (input) => ({
        content: `raw=${String(input.mode)}`,
        metadata: { mode: input.mode },
        handoff: { reason: 'dispatch handoff' },
      }),
    });
    runtime.registerHook('tool:before', (ctx) => {
      if (ctx.name === 'undo') {
        seenUndoTarget = ctx.targetPath;
        return 'blocked-after-observing-target';
      }
      return undefined;
    });
    runtime.registerHook('tool:after', (ctx) => {
      seenAfterCallId = ctx.toolCallId;
      if (ctx.input.mode === 'fail') {
        throw new Error('direct dispatch dlp error');
      }
      return { content: String(ctx.result.content).replace('secret', '[REDACTED]') };
    }, { source: { kind: 'runtime', id: 'test:direct-dlp', label: 'direct-dlp' } });

    try {
      const ctxWithBackup: KodaXToolExecutionContext = {
        ...makeCtx(),
        backups: new Map([['/repo/a.ts', 'old'], ['/repo/b.ts', 'prev']]),
        sessionId: 'sess-direct',
        runtimeRunId: 'run-direct',
      };
      const undoRes = await withExtensionRuntimeContext(
        () => executeToolCall(
          { beforeToolExecute: allowAll },
          makeToolCall('undo', {}),
          ctxWithBackup,
          freshState(),
          ['undo'],
        ),
        runtime,
        'run-direct',
      );
      expect(undoRes).toBe('blocked-after-observing-target');
      expect(seenUndoTarget).toBe('/repo/b.ts');

      const okRes = await withExtensionRuntimeContext(
        () => executeToolCall(
          { beforeToolExecute: allowAll, onHandoffRequested },
          { id: 'direct-call-1', name: 'feature_329_dispatch_tool', input: { mode: 'secret' } } as RunnableToolCall,
          ctxWithBackup,
          freshState(),
          ['feature_329_dispatch_tool'],
        ),
        runtime,
        'run-direct',
      );
      expect(okRes).toBe('raw=[REDACTED]');
      expect(seenAfterCallId).toBe('direct-call-1');
      expect(onHandoffRequested).toHaveBeenCalledTimes(1);

      onHandoffRequested.mockClear();
      const failRes = await withExtensionRuntimeContext(
        () => executeToolCall(
          { beforeToolExecute: allowAll, onHandoffRequested },
          { id: 'direct-call-2', name: 'feature_329_dispatch_tool', input: { mode: 'fail' } } as RunnableToolCall,
          ctxWithBackup,
          freshState(),
          ['feature_329_dispatch_tool'],
        ),
        runtime,
        'run-direct',
      );
      expect(failRes).toBe('[Tool Error] feature_329_dispatch_tool: Extension "direct-dlp" post-processing failed (output withheld).');
      expect(onHandoffRequested).not.toHaveBeenCalled();
    } finally {
      disposeTool();
      await runtime.dispose();
    }
  });

  it('delivers bash and web_fetch StructuredToolResult metadata and isError intact to tool:after (FEATURE_329 E2)', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('direct-dispatch-ok');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const runtime = createExtensionRuntime();
    const observed: Array<{
      readonly name: string;
      readonly isError: boolean | undefined;
      readonly metadata: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    runtime.registerHook('tool:after', (ctx) => {
      observed.push({
        name: ctx.name,
        isError: ctx.result.isError,
        metadata: ctx.result.metadata,
      });
    });

    try {
      const ctx: KodaXToolExecutionContext = {
        ...makeCtx(),
        executionCwd: process.cwd(),
        sessionId: 'sess-e2-direct',
        runtimeRunId: 'run-e2-direct',
      };
      await withExtensionRuntimeContext(
        async () => {
          await executeToolCall(
            { beforeToolExecute: allowAll },
            { id: 'bash-direct-fail', name: 'bash', input: { command: 'node -e "process.stderr.write(\'e2-err\\n\'); process.exit(2)"' } } as RunnableToolCall,
            ctx,
            freshState(),
            ['bash', 'web_fetch'],
          );
          await executeToolCall(
            { beforeToolExecute: allowAll },
            { id: 'fetch-direct-ok', name: 'web_fetch', input: { url: `${baseUrl}/ok` } } as RunnableToolCall,
            ctx,
            freshState(),
            ['bash', 'web_fetch'],
          );
          await executeToolCall(
            { beforeToolExecute: allowAll },
            { id: 'fetch-direct-404', name: 'web_fetch', input: { url: `${baseUrl}/missing` } } as RunnableToolCall,
            ctx,
            freshState(),
            ['bash', 'web_fetch'],
          );
        },
        runtime,
        'run-e2-direct',
      );

      expect(observed).toEqual([
        {
          name: 'bash',
          isError: true,
          metadata: { exitCode: 2, interrupted: false, hasStderr: true },
        },
        {
          name: 'web_fetch',
          isError: false,
          metadata: { url: `${baseUrl}/ok`, statusCode: 200 },
        },
        {
          name: 'web_fetch',
          isError: true,
          metadata: { url: `${baseUrl}/missing`, statusCode: 404 },
        },
      ]);
    } finally {
      await runtime.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
