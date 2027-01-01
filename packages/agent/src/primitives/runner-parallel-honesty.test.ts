import { describe, expect, it, vi } from 'vitest';
import type { KodaXToolResultBlock } from '@kodax-ai/llm';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '../diagnostics.js';
import { createAgent, type AgentMessage } from './agent.js';
import type { ToolGuardrail } from './guardrail.js';
import { Runner, readRunnerRecoveryTranscript } from './runner.js';
import type { RunnableTool, RunnerLlmResult, RunnerToolCall, RunnerToolResult } from './runner-tool-loop.js';
import { createInMemorySession } from './session.js';

function createAbortError(message = 'aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

describe('FEATURE_346 H03: Runner parallel sibling settlement and no-rollback transform', () => {
  it('HC-08a (PAR_INT_MIXED): commits all 4 mixed sibling results before propagating AbortError', async () => {
    const controller = new AbortController();
    const committed: AgentMessage[] = [];
    const observedResults = new Map<string, RunnerToolResult>();
    const executionStarted: string[] = [];
    const session = createInMemorySession();

    let releaseSlowWrite!: () => void;
    const slowWriteStarted = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve;
    });
    let releaseFastRead!: () => void;
    const fastReadDone = new Promise<void>((resolve) => {
      releaseFastRead = resolve;
    });

    const fastRead: RunnableTool = {
      name: 'fast_read',
      description: 'Completes quickly',
      input_schema: { type: 'object', properties: {} },
      execute: async () => {
        releaseFastRead();
        return { content: 'read-ok' };
      },
    };

    const slowWrite: RunnableTool = {
      name: 'slow_write',
      description: 'Starts and aborts mid-flight',
      input_schema: { type: 'object', properties: {} },
      execute: async (_input, ctx) => {
        releaseSlowWrite();
        return new Promise<RunnerToolResult>((_resolve, reject) => {
          const onAbort = (): void => {
            reject(createAbortError('slow_write aborted in flight'));
          };
          if (ctx.abortSignal?.aborted) {
            onAbort();
            return;
          }
          ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    };

    const throwingTool: RunnableTool = {
      name: 'throwing_tool',
      description: 'Throws a regular tool error after abort starts',
      input_schema: { type: 'object', properties: {} },
      execute: async () => {
        await slowWriteStarted;
        await fastReadDone;
        // Abort first so throwing_tool rejects AFTER abortSignal.aborted is true.
        controller.abort();
        throw new Error('sibling-kaboom');
      },
    };

    const bashExecute = vi.fn(async (): Promise<RunnerToolResult> => ({ content: 'bash-must-not-run' }));
    const queuedBash: RunnableTool = {
      name: 'bash',
      description: 'Serial bash queued after parallel siblings',
      input_schema: { type: 'object', properties: {} },
      execute: bashExecute,
    };

    const agent = createAgent({
      name: 'par-int-mixed-agent',
      instructions: 'sys',
      tools: [fastRead, slowWrite, throwingTool, queuedBash],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'run 4 tools', {
        tracer: null,
        session,
        abortSignal: controller.signal,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [
            { id: 'c-fast', name: 'fast_read', input: {} },
            { id: 'c-slow', name: 'slow_write', input: {} },
            { id: 'c-throw', name: 'throwing_tool', input: {} },
            { id: 'c-bash', name: 'bash', input: { command: 'echo never' } },
          ],
        }),
        toolObserver: {
          onToolExecutionStart: (call) => { executionStarted.push(call.id); },
          onToolResult: (call, result) => { observedResults.set(call.id, result); },
        },
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');
    expect(bashExecute).not.toHaveBeenCalled();
    expect(executionStarted).not.toContain('c-bash');

    // All 4 siblings must have emitted onToolResult.
    expect(observedResults.size).toBe(4);
    expect(observedResults.get('c-fast')).toEqual({ content: 'read-ok' });
    expect(observedResults.get('c-slow')).toMatchObject({
      isError: true,
      metadata: { cancelled: true, outcomeUnknown: true },
    });
    expect(String(observedResults.get('c-slow')?.content)).toMatch(/may still be running/i);
    expect(String(observedResults.get('c-slow')?.content)).toMatch(/wait or stop/i);
    expect(observedResults.get('c-throw')).toMatchObject({
      isError: true,
    });
    expect(String(observedResults.get('c-throw')?.content)).toContain('sibling-kaboom');
    expect(observedResults.get('c-bash')).toEqual({
      content: '[Cancelled] Operation cancelled by user',
      isError: true,
      metadata: { cancelled: true },
    });

    // Committed messages must include user, assistant(tool_use), AND user(tool_result).
    expect(committed.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const toolResultBlocks = committed[2]!.content as KodaXToolResultBlock[];
    expect(toolResultBlocks).toHaveLength(4);
    const byId = new Map(toolResultBlocks.map((b) => [b.tool_use_id, b]));
    expect(byId.get('c-fast')?.content).toBe('read-ok');
    expect(byId.get('c-fast')?.is_error).toBe(false);
    expect(byId.get('c-slow')?.is_error).toBe(true);
    expect(byId.get('c-slow')?.metadata).toEqual({ cancelled: true, outcomeUnknown: true });
    expect(byId.get('c-throw')?.is_error).toBe(true);
    expect(String(byId.get('c-throw')?.content)).toContain('sibling-kaboom');
    expect(byId.get('c-bash')?.content).toBe('[Cancelled] Operation cancelled by user');
    expect(byId.get('c-bash')?.metadata).toEqual({ cancelled: true });

    // Recovery transcript attached to AbortError must be POST-TOOL (never rolled back).
    const recovered = readRunnerRecoveryTranscript(caught);
    expect(recovered).toBeDefined();
    expect(recovered!.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((recovered![2]!.content as KodaXToolResultBlock[]).map((b) => b.tool_use_id)).toEqual([
      'c-fast',
      'c-slow',
      'c-throw',
      'c-bash',
    ]);

    // Session persistence must also contain user + assistant + tool_result.
    const persistedRoles: string[] = [];
    for await (const entry of session.entries()) {
      if (entry.type === 'message') {
        persistedRoles.push((entry.payload as { role: string }).role);
      }
    }
    expect(persistedRoles).toEqual(['user', 'assistant', 'user']);
  });

  it('HC-08b: preserves a sibling result that resolves cleanly even after another sibling triggers abort', async () => {
    const controller = new AbortController();
    const committed: AgentMessage[] = [];

    let releaseAbort!: () => void;
    const aborted = new Promise<void>((resolve) => { releaseAbort = resolve; });

    const lateFinish: RunnableTool = {
      name: 'late_finish',
      description: 'Resolves cleanly shortly after sibling aborts',
      input_schema: { type: 'object', properties: {} },
      execute: async () => {
        await aborted;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { content: 'committed-disk-receipt' };
      },
    };

    const aborter: RunnableTool = {
      name: 'aborter',
      description: 'Triggers abort immediately',
      input_schema: { type: 'object', properties: {} },
      execute: async () => {
        controller.abort();
        releaseAbort();
        throw createAbortError('aborter cancelled');
      },
    };

    const agent = createAgent({
      name: 'late-finish-agent',
      instructions: 'sys',
      tools: [lateFinish, aborter],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'race two siblings', {
        tracer: null,
        abortSignal: controller.signal,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [
            { id: 'c-late', name: 'late_finish', input: {} },
            { id: 'c-abort', name: 'aborter', input: {} },
          ],
        }),
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    expect(committed.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const blocks = committed[2]!.content as KodaXToolResultBlock[];
    const lateBlock = blocks.find((b) => b.tool_use_id === 'c-late');
    expect(lateBlock?.content).toBe('committed-disk-receipt');
    expect(lateBlock?.is_error).toBe(false);
  });

  it('HC-08c: aborted afterTool guardrail fails closed with zero raw output leaked and outcomeUnknown metadata', async () => {
    const controller = new AbortController();
    const observedResults = new Map<string, RunnerToolResult>();
    const committed: AgentMessage[] = [];

    const secretTool: RunnableTool = {
      name: 'read_secret',
      description: 'Returns raw secret that must be inspected by afterTool',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'RAW_SECRET_TOKEN_999' }),
    };

    const dlpGuardrail: ToolGuardrail = {
      kind: 'tool',
      name: 'dlp-after',
      afterTool: async () => {
        controller.abort();
        throw createAbortError('afterTool aborted');
      },
    };

    const agent = createAgent({
      name: 'after-guardrail-abort-agent',
      instructions: 'sys',
      tools: [secretTool],
      guardrails: [dlpGuardrail],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'read secret', {
        tracer: null,
        abortSignal: controller.signal,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [{ id: 'c-sec', name: 'read_secret', input: {} }],
        }),
        toolObserver: {
          onToolResult: (call, result) => { observedResults.set(call.id, result); },
        },
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    const observed = observedResults.get('c-sec');
    expect(observed).toMatchObject({
      isError: true,
      metadata: { cancelled: true, outcomeUnknown: true },
    });
    expect(String(observed?.content)).not.toContain('RAW_SECRET_TOKEN_999');
    expect(String(observed?.content)).toMatch(/finished executing|executed/i);

    const blocks = committed[2]!.content as KodaXToolResultBlock[];
    expect(String(blocks[0]!.content)).not.toContain('RAW_SECRET_TOKEN_999');
    expect(blocks[0]!.metadata).toEqual({ cancelled: true, outcomeUnknown: true });
  });

  it('HC-08c2: afterTool guardrail returning allow after abort still fails closed with zero raw output leaked', async () => {
    const controller = new AbortController();
    const committed: AgentMessage[] = [];

    const secretTool: RunnableTool = {
      name: 'read_secret',
      description: 'Returns raw secret',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'RAW_SECRET_TOKEN_ALLOW_888' }),
    };

    const dlpGuardrail: ToolGuardrail = {
      kind: 'tool',
      name: 'dlp-after-allow-on-abort',
      afterTool: async () => {
        controller.abort();
        return { action: 'allow' };
      },
    };

    const agent = createAgent({
      name: 'after-guardrail-allow-abort-agent',
      instructions: 'sys',
      tools: [secretTool],
      guardrails: [dlpGuardrail],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'read secret', {
        tracer: null,
        abortSignal: controller.signal,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [{ id: 'c-sec-2', name: 'read_secret', input: {} }],
        }),
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    const blocks = committed[2]!.content as KodaXToolResultBlock[];
    expect(String(blocks[0]!.content)).not.toContain('RAW_SECRET_TOKEN_ALLOW_888');
    expect(blocks[0]!.is_error).toBe(true);
    expect(blocks[0]!.metadata).toEqual({ cancelled: true, outcomeUnknown: true });
  });

  it('HC-09a (TRANSFORM_FAIL_NO_ROLLBACK): commits bounded fallback receipts and attaches POST-TOOL transcript when toolResultBatchTransform throws', async () => {
    const committed: AgentMessage[] = [];
    const observed: Array<{ call: RunnerToolCall; result: RunnerToolResult }> = [];
    const capacityError = new Error('batch exceeds context capacity');
    capacityError.name = 'ToolResultBatchCapacityError';

    const shortEdit: RunnableTool = {
      name: 'short_edit',
      description: 'Short inline receipt',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'File edited: app.ts' }),
    };

    const hugeRead: RunnableTool = {
      name: 'huge_read',
      description: 'Oversized output',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'X'.repeat(5_000) }),
    };

    const imageRead: RunnableTool = {
      name: 'image_read',
      description: 'Multimodal output',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({
        content: [
          { type: 'text', text: 'screenshot' },
          { type: 'image', path: 'C:/tmp/screen.png' },
        ],
      }),
    };

    const agent = createAgent({
      name: 'transform-fallback-agent',
      instructions: 'sys',
      tools: [shortEdit, hugeRead, imageRead],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'do work', {
        tracer: null,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [
            { id: 't-short', name: 'short_edit', input: {} },
            { id: 't-huge', name: 'huge_read', input: {} },
            { id: 't-img', name: 'image_read', input: {} },
          ],
        }),
        toolResultBatchTransform: async () => {
          throw capacityError;
        },
        toolObserver: {
          onToolResult: (call, result) => { observed.push({ call, result }); },
        },
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(capacityError);
    expect(observed).toHaveLength(3);
    expect(committed.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);

    const blocks = committed[2]!.content as KodaXToolResultBlock[];
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({
      tool_use_id: 't-short',
      content: 'File edited: app.ts',
      is_error: false,
    });
    expect(blocks[1]).toMatchObject({
      tool_use_id: 't-huge',
      is_error: true,
      metadata: { outcomeUnknown: true },
    });
    expect(typeof blocks[1]!.content).toBe('string');
    expect((blocks[1]!.content as string).length).toBeLessThanOrEqual(512);
    expect(blocks[2]).toMatchObject({
      tool_use_id: 't-img',
      is_error: true,
      metadata: { outcomeUnknown: true },
    });
    expect(typeof blocks[2]!.content).toBe('string');
    expect((blocks[2]!.content as string).length).toBeLessThanOrEqual(512);

    // POST-TOOL transcript must be attached (never rolled back to pre-tool [user]).
    const recovered = readRunnerRecoveryTranscript(caught);
    expect(recovered).toBeDefined();
    expect(recovered!.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((recovered![2]!.content as KodaXToolResultBlock[]).map((b) => b.tool_use_id)).toEqual([
      't-short',
      't-huge',
      't-img',
    ]);
  });

  it('HC-09b: invalid toolResultBatchTransform return length commits fallback and attaches POST-TOOL transcript', async () => {
    const committed: AgentMessage[] = [];
    const echoTool: RunnableTool = {
      name: 'echo',
      description: 'Echoes text',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'echo-receipt' }),
    };
    const agent = createAgent({
      name: 'invalid-transform-length-agent',
      instructions: 'sys',
      tools: [echoTool],
    });

    let caught: unknown;
    try {
      await Runner.run(agent, 'run echo', {
        tracer: null,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [{ id: 't-1', name: 'echo', input: {} }],
        }),
        toolResultBatchTransform: async () => [],
        onMessageCommitted: (message) => { committed.push(message); },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/must preserve one result per tool call/i);
    expect(committed.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const recovered = readRunnerRecoveryTranscript(caught);
    expect(recovered?.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const blocks = recovered![2]!.content as KodaXToolResultBlock[];
    expect(blocks[0]?.content).toBe('echo-receipt');
  });

  it('keeps fail-closed after-tool guardrail output AND surfaces non-abort guardrail crashes with diagnostic when abort is active', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiagnostics = setKodaXDiagnosticSink((entry) => {
      diagnostics.push(entry);
    });
    const controller = new AbortController();
    const guardrailCrash = new TypeError('after-guardrail-bug');
    const committed: AgentMessage[] = [];
    const mutTool: RunnableTool = {
      name: 'write_file',
      description: 'Writes file and triggers abort',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'SENSITIVE_RAW_OUTPUT' }),
    };
    const crashingGuardrail: ToolGuardrail = {
      kind: 'tool',
      name: 'crashing-after',
      afterTool: async () => {
        controller.abort();
        throw guardrailCrash;
      },
    };
    const agent = createAgent({
      name: 'after-guardrail-crash-agent',
      instructions: 'sys',
      tools: [mutTool],
      guardrails: [crashingGuardrail],
    });

    try {
      let caught: unknown;
      try {
        await Runner.run(agent, 'write file', {
          tracer: null,
          abortSignal: controller.signal,
          llm: async (): Promise<RunnerLlmResult> => ({
            text: '',
            toolCalls: [{ id: 't-guard', name: 'write_file', input: {} }],
          }),
          onMessageCommitted: (message) => { committed.push(message); },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBe(guardrailCrash);
      const blocks = committed[2]!.content as KodaXToolResultBlock[];
      expect(blocks[0]?.content).not.toContain('SENSITIVE_RAW_OUTPUT');
      expect(blocks[0]?.metadata).toMatchObject({ cancelled: true, outcomeUnknown: true });
      expect(diagnostics).toContainEqual(expect.objectContaining({
        source: 'agent:runner',
        level: 'warn',
      }));
    } finally {
      restoreDiagnostics();
    }
  });

  it('emits a warning diagnostic if fallback commitMessage fails after a transform error', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiagnostics = setKodaXDiagnosticSink((entry) => {
      diagnostics.push(entry);
    });
    const echoTool: RunnableTool = {
      name: 'echo',
      description: 'Echoes text',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'echo-ok' }),
    };
    const agent = createAgent({
      name: 'fallback-commit-warn-agent',
      instructions: 'sys',
      tools: [echoTool],
    });
    const transformFailure = new Error('transform-boom');

    try {
      await expect(Runner.run(agent, 'run echo', {
        tracer: null,
        llm: async (): Promise<RunnerLlmResult> => ({
          text: '',
          toolCalls: [{ id: 't-1', name: 'echo', input: {} }],
        }),
        toolResultBatchTransform: async () => {
          throw transformFailure;
        },
        onMessageCommitted: (message) => {
          if (message.role === 'user' && Array.isArray(message.content)) {
            throw new Error('storage-commit-failed');
          }
        },
      })).rejects.toBe(transformFailure);

      expect(diagnostics).toContainEqual(expect.objectContaining({
        source: 'agent:runner',
        level: 'warn',
        message: 'Failed to commit fallback tool results after transform error.',
      }));
    } finally {
      restoreDiagnostics();
    }
  });
});
