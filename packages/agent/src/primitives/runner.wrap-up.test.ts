import { describe, expect, it, vi } from 'vitest';
import { createAgent } from './agent.js';
import type { OutputGuardrail } from './guardrail.js';
import { Runner } from './runner.js';
import type { RunnableTool } from './runner-tool-loop.js';

describe('Runner wrapUpRun circuit-breaker synthesis turn', () => {
  it('runs a single wrap-up turn when beforeTool returns wrapUpRun and strips any hallucinated tool calls', async () => {
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const inspectTool: RunnableTool = {
      name: 'inspect',
      description: 'Inspect target',
      input_schema: { type: 'object', properties: {} },
      execute,
    };
    const agent = createAgent({
      name: 'wrap-up-agent',
      instructions: 'Investigate and answer.',
      tools: [inspectTool],
    });

    const wrapUpEvents: Array<{ active: boolean; kind?: string; reason?: string }> = [];
    let turn = 0;
    const result = await Runner.run(agent, 'Check status', {
      tracer: null,
      maxToolLoopIterations: 5,
      onWrapUpTurn: (active, ctx) => {
        wrapUpEvents.push({ active, kind: ctx?.kind, reason: ctx?.reason });
      },
      toolObserver: {
        beforeTool: async (call) => {
          if (call.id === 'c2') {
            return {
              block: '[Stall check] Repeated call blocked.',
              wrapUpRun: {
                reason: 'stall_circuit_breaker',
                instruction: 'Synthesize directly without tools.',
              },
            };
          }
          return true;
        },
      },
      llm: async () => {
        turn += 1;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'c1', name: 'inspect', input: {} }] };
        }
        if (turn === 2) {
          return { text: '', toolCalls: [{ id: 'c2', name: 'inspect', input: {} }] };
        }
        // Even if the model hallucinates a tool call on the wrap-up turn, Runner strips it
        // and preserves the synthesized text without executing any tool.
        return {
          text: 'Final synthesized findings after circuit breaker.',
          toolCalls: [{ id: 'c3-ignored', name: 'inspect', input: {} }],
        };
      },
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(turn).toBe(3);
    expect(result.output).toBe('Final synthesized findings after circuit breaker.');
    expect(result.wrappedUpByTool).toEqual({ reason: 'stall_circuit_breaker' });
    expect(result.endedByTool).toBeUndefined();
    expect(wrapUpEvents).toContainEqual({
      active: true,
      kind: 'tool_wrap_up',
      reason: 'stall_circuit_breaker',
    });
  });

  it('returns empty output with wrappedUpByTool when maxTotalIterations prevents running the wrap-up turn', async () => {
    const inspectTool: RunnableTool = {
      name: 'inspect',
      description: 'Inspect target',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'ok' }),
    };
    const agent = createAgent({
      name: 'capped-wrap-up-agent',
      instructions: 'Investigate.',
      tools: [inspectTool],
    });

    const result = await Runner.run(agent, 'Check', {
      tracer: null,
      maxToolLoopIterations: 1,
      maxTotalIterations: 1,
      toolObserver: {
        beforeTool: async () => ({
          block: '[Stall check] Circuit breaker.',
          wrapUpRun: { reason: 'stall_circuit_breaker' },
        }),
      },
      llm: async () => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'inspect', input: {} }],
      }),
    });

    expect(result.output).toBe('');
    expect(result.wrappedUpByTool).toEqual({ reason: 'stall_circuit_breaker' });
    expect(result.endedByTool).toBeUndefined();
  });

  it('preserves wrappedUpByTool and runs output guardrails when the wrap-up turn produces text and coincidentally exhausts token budget', async () => {
    const guardrailCheck = vi.fn(async () => ({
      action: 'rewrite' as const,
      payload: { role: 'assistant' as const, content: 'Guardrail-checked wrap-up synthesis.' },
    }));
    const outputGuardrail: OutputGuardrail = {
      kind: 'output',
      name: 'rewrite-output',
      check: guardrailCheck,
    };
    const inspectTool: RunnableTool = {
      name: 'inspect',
      description: 'Inspect target',
      input_schema: { type: 'object', properties: {} },
      execute: async () => ({ content: 'ok' }),
    };
    const agent = createAgent({
      name: 'budget-edge-wrap-up-agent',
      instructions: 'Investigate.',
      guardrails: [outputGuardrail],
      tools: [inspectTool],
    });

    let turn = 0;
    let budgetExhausted = false;
    const result = await Runner.run(agent, 'Check', {
      tracer: null,
      maxToolLoopIterations: 4,
      isTokenBudgetExhausted: () => budgetExhausted,
      toolObserver: {
        beforeTool: async () => ({
          block: '[Stall check] Circuit breaker.',
          wrapUpRun: { reason: 'stall_circuit_breaker' },
        }),
      },
      llm: async () => {
        turn += 1;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'c1', name: 'inspect', input: {} }] };
        }
        // Usage from the wrap-up turn itself crosses the run token budget.
        budgetExhausted = true;
        return { text: 'Draft wrap-up synthesis right on budget edge.', toolCalls: [] };
      },
    });

    expect(turn).toBe(2);
    expect(guardrailCheck).toHaveBeenCalledTimes(1);
    expect(result.output).toBe('Guardrail-checked wrap-up synthesis.');
    expect(result.tokenLimitReached).toBe(true);
    expect(result.wrappedUpByTool).toEqual({ reason: 'stall_circuit_breaker' });
  });

  it('preserves user input admitted during a wrapUpRun tool batch without cancelling the circuit-breaker wrap-up turn', async () => {
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const inspectTool: RunnableTool = {
      name: 'inspect',
      description: 'Inspect target',
      input_schema: { type: 'object', properties: {} },
      execute,
    };
    const agent = createAgent({
      name: 'steering-wrap-up-agent',
      instructions: 'Investigate.',
      tools: [inspectTool],
    });

    const wrapUpStates: boolean[] = [];
    const reopenInputWindow = vi.fn();
    let turn = 0;
    let consumed = false;
    const result = await Runner.run(agent, 'Start investigation', {
      tracer: null,
      maxToolLoopIterations: 5,
      onWrapUpTurn: (active) => {
        wrapUpStates.push(active);
      },
      terminalContinuation: {
        closeInputWindow: () => {},
        reopenInputWindow,
        drain: async () => {
          if (consumed) return [];
          consumed = true;
          return [{ role: 'user', content: 'Please include error codes in the summary.' }];
        },
      },
      toolObserver: {
        beforeTool: async () => ({
          block: '[Stall check] Circuit breaker.',
          wrapUpRun: { reason: 'stall_circuit_breaker' },
        }),
      },
      llm: async (messages) => {
        turn += 1;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'c1', name: 'inspect', input: {} }] };
        }
        const sawUserSteering = messages.some(
          (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('error codes'),
        );
        expect(sawUserSteering).toBe(true);
        return {
          text: 'Final wrap-up including error codes.',
          toolCalls: [{ id: 'c2-should-not-run', name: 'inspect', input: {} }],
        };
      },
    });

    expect(turn).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    expect(reopenInputWindow).not.toHaveBeenCalled();
    // Turn 1 normal (false) -> Turn 2 circuit-breaker wrap-up (true) -> cleanup reset (false).
    expect(wrapUpStates).toEqual([false, true, false]);
    expect(result.output).toBe('Final wrap-up including error codes.');
    expect(result.wrappedUpByTool).toEqual({ reason: 'stall_circuit_breaker' });
  });
});
