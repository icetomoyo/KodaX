import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitNoteWork,
  type KodaXExtensionAPI,
  type StructuredToolResult,
} from '@kodax-ai/coding';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXContentBlock,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXProviderStreamOptions,
  type KodaXStreamResult,
  type KodaXTokenUsage,
  type KodaXToolDefinition,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await awaitNoteWork(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

interface RecordedBudgetTurn {
  readonly messages: readonly KodaXMessage[];
  readonly tools: readonly string[];
  readonly system: string;
  readonly ephemeralSuffix?: string;
  readonly toolChoice?: string;
}

type TurnResponder = (
  turnIndex: number,
  recorded: RecordedBudgetTurn,
) => KodaXStreamResult | Promise<KodaXStreamResult>;

class ScriptedBudgetProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly recordedTurns: RecordedBudgetTurn[] = [];
  private readonly responder: TurnResponder;
  private readonly nativeSuffix: boolean;

  constructor(
    providerName: string,
    responder: TurnResponder,
    options?: { readonly nativeEphemeralSuffix?: boolean },
  ) {
    super();
    this.name = providerName;
    this.responder = responder;
    this.nativeSuffix = options?.nativeEphemeralSuffix ?? true;
    this.config = {
      apiKeyEnv: 'KODAX_RUN_BUDGET_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  override supportsEphemeralSuffix(): boolean {
    return this.nativeSuffix;
  }

  async stream(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    _reasoning?: unknown,
    streamOptions?: KodaXProviderStreamOptions,
  ): Promise<KodaXStreamResult> {
    if (tools.some((tool) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    }

    const turnIndex = this.recordedTurns.length;
    const recorded: RecordedBudgetTurn = {
      messages: structuredClone(messages),
      tools: tools.map((tool) => tool.name),
      system,
      ...(streamOptions?.ephemeralSuffix?.content !== undefined
        ? { ephemeralSuffix: streamOptions.ephemeralSuffix.content }
        : {}),
      ...(streamOptions?.toolChoice !== undefined
        ? { toolChoice: streamOptions.toolChoice }
        : {}),
    };
    this.recordedTurns.push(recorded);
    return await this.responder(turnIndex, recorded);
  }
}

function usage(inputTokens: number, outputTokens: number): KodaXTokenUsage {
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function assertNoDanglingToolUse(messages: readonly KodaXMessage[]): void {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const toolUses = message.content.filter(
      (block): block is Extract<KodaXContentBlock, { type: 'tool_use' }> => block.type === 'tool_use',
    );
    if (toolUses.length === 0) continue;
    const next = messages[index + 1];
    expect(next?.role).toBe('user');
    const resultIds = new Set(
      Array.isArray(next?.content)
        ? next.content
            .filter((block): block is Extract<KodaXContentBlock, { type: 'tool_result' }> => block.type === 'tool_result')
            .map((block) => block.tool_use_id)
        : [],
    );
    for (const block of toolUses) {
      expect(resultIds.has(block.id)).toBe(true);
    }
  }
}

async function startBudgetHost(input: {
  readonly providerName: string;
  readonly provider: ScriptedBudgetProvider;
  readonly extensions?: readonly ((api: KodaXExtensionAPI) => void)[];
}): Promise<{
  readonly client: KodaXHostClient<'local'>;
  readonly workspace: string;
}> {
  vi.stubEnv('KODAX_RUN_BUDGET_TEST_KEY', 'offline-test-key');
  registerModelProvider(input.providerName, () => input.provider);

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-run-budget-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

  const host = await createKodaXHost({
    home: path.join(root, '.kodax'),
    defaultProvider: input.providerName,
    defaultModel: input.providerName,
    ...(input.extensions ? { extensions: [...input.extensions] } : {}),
  });
  cleanup.push(() => host.close());

  const client = await host.connect({ client: { name: 'run-budget-test', version: '1.0.0' } });
  cleanup.push(() => client.close());

  return { client, workspace: root };
}

describe('Host v2 RunBudget enforcement (FEATURE_337 K04)', () => {
  it('charges thinking-only attempts to the Run budget before another output recovery', async () => {
    const providerName = 'budget-thinking-continuation';
    const provider = new ScriptedBudgetProvider(providerName, () => ({
      textBlocks: [], thinkingBlocks: [{ type: 'thinking', thinking: 'working' }], toolBlocks: [],
      stopReason: 'length', usage: usage(40, 60),
    }));
    const { client, workspace } = await startBudgetHost({ providerName, provider });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(), sessionId: session.id, text: 'Think.', budget: { maxTokens: 250 },
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(provider.recordedTurns).toHaveLength(3);
    expect(run.outcome).toMatchObject({
      status: 'interrupted', code: 'token_limit', usage: usage(120, 180),
    });
  });

  it('stops a multi-turn Run on input.submit.budget.maxTokens without running pending tools or leaving dangling tool_use', async () => {
    const providerName = 'budget-max-tokens-cutoff';
    const executedCalls: string[] = [];

    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [{ type: 'text', text: 'Checking step 1.' }],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'probe-1', name: 'probe_step', input: { step: 1 } }],
          stopReason: 'tool_use',
          usage: usage(400, 100), // 500 cumulative (< 900)
        };
      }
      if (turn === 1) {
        return {
          textBlocks: [{ type: 'text', text: 'Partial reasoning before step 2.' }],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'probe-2', name: 'probe_step', input: { step: 2 } }],
          stopReason: 'tool_use',
          usage: usage(350, 150), // 1000 cumulative (>= 900 -> stop BEFORE dispatching probe-2!)
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Follow-up turn succeeded.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(100, 50),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'probe_step',
          description: 'Record a probe step.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: { step: { type: 'number' } } },
          handler: async (input): Promise<StructuredToolResult> => {
            executedCalls.push(`step:${String(input.step)}`);
            return { content: `probe ok ${String(input.step)}` };
          },
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run two probe steps.',
      budget: { maxTokens: 900 },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(run.outcome).toMatchObject({
      status: 'interrupted',
      code: 'token_limit',
    });
    expect(provider.recordedTurns).toHaveLength(2);
    expect(executedCalls).toEqual(['step:1']);

    // Follow-up Run on the same session must see a valid history with zero dangling tool_use blocks.
    const { input: nextInput } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Continue after token limit.',
    });
    const { run: nextRun } = await client.call('run.wait', { runId: nextInput.runId!, timeoutMs: 10_000 });
    expect(nextRun.outcome).toMatchObject({ status: 'completed', finalText: 'Follow-up turn succeeded.' });

    const followUpTurn = provider.recordedTurns[2]!;
    assertNoDanglingToolUse(followUpTurn.messages);
    expect(JSON.stringify(followUpTurn.messages)).not.toContain('probe-2');
    expect(JSON.stringify(followUpTurn.messages)).toContain('Partial reasoning before step 2.');
  });

  it('enforces monotonic SessionPolicy.budget.maxTokens: Run cannot widen it, and Run can narrow it', async () => {
    const providerName = 'budget-policy-max-tokens';
    let calls = 0;
    const provider = new ScriptedBudgetProvider(providerName, (_turn) => {
      calls += 1;
      // Each call spends 300 tokens and requests a tool call so the loop keeps going until capped.
      return {
        textBlocks: [{ type: 'text', text: `Turn ${calls}.` }],
        thinkingBlocks: [],
        toolBlocks: [{ type: 'tool_use', id: `tick-${calls}`, name: 'tick', input: { n: calls } }],
        stopReason: 'tool_use',
        usage: usage(200, 100), // 300 per turn
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'tick',
          description: 'No-op tick tool.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: { n: { type: 'number' } } },
          handler: async (input): Promise<StructuredToolResult> => ({ content: `tick ${String(input.n)}` }),
        });
      }],
    });

    // Session policy fixes maxTokens: 500 -> allows Turn 1 (300) + Turn 2 (600 >= 500 -> stop at 2 calls).
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { budget: { maxTokens: 500 } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    // 1. Run attempts to widen maxTokens to 10_000 -> Session ceiling (500) still holds (stops after 2 calls).
    const { input: widenInput } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Try to widen budget.',
      budget: { maxTokens: 10_000 },
    });
    const { run: widenRun } = await client.call('run.wait', { runId: widenInput.runId!, timeoutMs: 10_000 });
    expect(widenRun.outcome).toMatchObject({ status: 'interrupted', code: 'token_limit' });
    expect(calls).toBe(2);

    // 2. Run narrows maxTokens to 250 -> stops immediately after 1 call (300 >= 250).
    calls = 0;
    const { input: narrowInput } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Narrow budget further.',
      budget: { maxTokens: 250 },
    });
    const { run: narrowRun } = await client.call('run.wait', { runId: narrowInput.runId!, timeoutMs: 10_000 });
    expect(narrowRun.outcome).toMatchObject({ status: 'interrupted', code: 'token_limit' });
    expect(calls).toBe(1);
  });

  it('counts descendant child agent token usage toward the parent Run maxTokens', async () => {
    const providerName = 'budget-child-descendant-tokens';
    let parentTurns = 0;
    let childTurns = 0;

    const provider = new ScriptedBudgetProvider(providerName, (_turn, recorded) => {
      const serialized = JSON.stringify(recorded.messages);
      const isChild = serialized.includes('CHILD_TOKEN_PROBE')
        && !serialized.includes('Delegate to a child agent and summarize.');
      if (isChild) {
        childTurns += 1;
        return {
          textBlocks: [{ type: 'text', text: 'Child analysis complete.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
          usage: usage(600, 200), // 800 tokens consumed by child!
        };
      }

      parentTurns += 1;
      if (parentTurns === 1) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'spawn-1',
            name: 'spawn_agent',
            input: {
              task_name: 'token_worker',
              objective: 'CHILD_TOKEN_PROBE: inspect and report.',
              read_only: true,
            },
          } satisfies KodaXToolUseBlock],
          stopReason: 'tool_use',
          usage: usage(150, 50), // 200 parent tokens (< 900)
        };
      }
      if (parentTurns === 2) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'wait-1',
            name: 'wait_agent',
            input: { actor_path: '/root/token_worker', timeout_ms: 10_000 },
          } satisfies KodaXToolUseBlock],
          stopReason: 'tool_use',
          usage: usage(50, 50), // 100 more parent tokens (total parent-only = 300 < 900, but with child = 1100 >= 900!)
        };
      }
      // Should NEVER reach turn 3 because parent + child tokens (300 + 800 = 1100) >= 900!
      return {
        textBlocks: [{ type: 'text', text: 'Should have stopped at token_limit.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(100, 50),
      };
    });

    const { client, workspace } = await startBudgetHost({ providerName, provider });
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Delegate to a child agent and summarize.',
      budget: { maxTokens: 900 },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 15_000 });

    expect(childTurns).toBe(1);
    expect(parentTurns).toBeLessThanOrEqual(2);
    expect(run.outcome).toMatchObject({
      status: 'interrupted',
      code: 'token_limit',
    });
  });

  it('reports token_limit in direct mode when a child agent exhausts maxTokens during the final iteration tool batch', async () => {
    const providerName = 'budget-direct-post-tool-final-iter-tokens';
    let parentTurns = 0;
    let childTurns = 0;

    let enterFinalToolBatch!: () => void;
    const finalToolBatch = new Promise<void>(resolve => { enterFinalToolBatch = resolve; });
    const provider = new ScriptedBudgetProvider(providerName, async (_turn, recorded) => {
      const serialized = JSON.stringify(recorded.messages);
      const isChild = serialized.includes('FINAL_ITER_CHILD_PROBE')
        && !serialized.includes('Run child on final iter.');
      if (isChild) {
        await finalToolBatch;
        childTurns += 1;
        return {
          textBlocks: [{ type: 'text', text: 'Child finished with heavy usage.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
          usage: usage(650, 200), // 850 tokens from child during parent's final iteration wait_agent!
        };
      }

      parentTurns += 1;
      if (parentTurns === 1) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'spawn-final-1',
            name: 'spawn_agent',
            input: {
              task_name: 'final_iter_worker',
              objective: 'FINAL_ITER_CHILD_PROBE: inspect and report.',
              read_only: true,
            },
          } satisfies KodaXToolUseBlock],
          stopReason: 'tool_use',
          usage: usage(100, 50), // 150 parent tokens (< 900)
        };
      }
      // Final allowed iteration (maxIter: 2): parent itself stays under 900 (150 + 100 = 250),
      // then waits on child whose 850 tokens push cumulative total to 1100 >= 900 during the tool batch.
      return {
        textBlocks: [],
        thinkingBlocks: [],
        toolBlocks: [{
          type: 'tool_use',
          id: 'wait-final-1',
          name: 'wait_agent',
          input: { actor_path: '/root/final_iter_worker', timeout_ms: 10_000 },
        } satisfies KodaXToolUseBlock],
        stopReason: 'tool_use',
        usage: usage(60, 40),
      };
    });

    const { client, workspace } = await startBudgetHost({ providerName, provider,
      extensions: [api => api.hook('tool:before', call => {
        if (call.name === 'wait_agent') enterFinalToolBatch();
      })],
    });
    cleanup.push(enterFinalToolBatch);
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run child on final iter.',
      budget: { maxIter: 2, maxTokens: 900 },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 15_000 });

    expect(childTurns).toBe(1);
    expect(parentTurns).toBe(2);
    expect(run.outcome).toMatchObject({
      status: 'interrupted',
      code: 'token_limit',
    });
  });

  it('wraps up on the final iteration in direct mode with tools: [] and ephemeral instruction without exceeding maxIter', async () => {
    const providerName = 'budget-wrap-up-direct';
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'fact-1', name: 'gather_fact', input: { id: 1 } }],
          stopReason: 'tool_use',
          usage: usage(120, 40),
        };
      }
      if (turn === 1) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'fact-2', name: 'gather_fact', input: { id: 2 } }],
          stopReason: 'tool_use',
          usage: usage(140, 40),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Final synthesis from gathered facts 1 and 2.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(160, 60),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'gather_fact',
          description: 'Gather a numbered fact.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: { id: { type: 'number' } } },
          handler: async (input): Promise<StructuredToolResult> => ({ content: `fact:${String(input.id)}` }),
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Gather facts and summarize.',
      budget: { maxIter: 3, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Final synthesis from gathered facts 1 and 2.',
    });
    expect(run.outcome?.limitReached).not.toBe(true);
    expect(provider.recordedTurns).toHaveLength(3);
    expect(provider.recordedTurns[0]!.tools).toContain('gather_fact');
    expect(provider.recordedTurns[1]!.tools).toContain('gather_fact');
    // KV-cache-friendly wrap-up preserves tool prefix and disables tool calls via toolChoice: 'none'.
    expect(provider.recordedTurns[2]!.tools).toEqual(provider.recordedTurns[0]!.tools);
    expect(provider.recordedTurns[2]!.toolChoice).toBe('none');
    expect(provider.recordedTurns[2]!.ephemeralSuffix).toMatch(/final turn|iteration budget/i);

    // Canonical history must NOT contain the ephemeral wrap-up instruction.
    const history = await client.call('history.read', { sessionId: session.id, limit: 50 });
    expect(JSON.stringify(history.items)).not.toContain('[Iteration budget reached]');
  });

  it('wraps up on the final iteration in script mode keeping prompt-cache prefix with toolChoice none', async () => {
    const providerName = 'budget-wrap-up-script';
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'script-1',
            name: 'script_exec',
            input: { code: 'return { collected: "alpha" };' },
          }],
          stopReason: 'tool_use',
          usage: usage(120, 40),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Script-mode wrap-up synthesis: alpha.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(150, 50),
      };
    });

    const { client, workspace } = await startBudgetHost({ providerName, provider });
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'script' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run script cell then summarize.',
      budget: { maxIter: 2, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Script-mode wrap-up synthesis: alpha.',
    });
    expect(provider.recordedTurns).toHaveLength(2);
    expect(provider.recordedTurns[0]!.tools).toContain('script_exec');
    expect(provider.recordedTurns[1]!.tools).toEqual(provider.recordedTurns[0]!.tools);
    expect(provider.recordedTurns[1]!.toolChoice).toBe('none');
    expect(provider.recordedTurns[1]!.ephemeralSuffix).toMatch(/final turn|iteration budget/i);
  });

  it('does NOT strip tools on Turn 1 when wrapUpOnLastIter is true and maxIter is 1', async () => {
    const providerName = 'budget-wrap-up-maxiter-1';
    const provider = new ScriptedBudgetProvider(providerName, () => ({
      textBlocks: [{ type: 'text', text: 'Direct turn 1 answer.' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
      usage: usage(100, 30),
    }));

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'probe_once',
          description: 'Single-turn probe tool.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: {} },
          handler: async (): Promise<StructuredToolResult> => ({ content: 'ok' }),
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Answer in one turn.',
      budget: { maxIter: 1, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'completed',
      finalText: 'Direct turn 1 answer.',
    });
    expect(provider.recordedTurns).toHaveLength(1);
    expect(provider.recordedTurns[0]!.tools).toContain('probe_once');
    expect(provider.recordedTurns[0]!.ephemeralSuffix).toBeUndefined();
  });

  it('prevents a Run from disabling SessionPolicy.budget.wrapUpOnLastIter: true', async () => {
    const providerName = 'budget-policy-wrap-up';
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'inspect-1', name: 'inspect_item', input: {} }],
          stopReason: 'tool_use',
          usage: usage(100, 30),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Policy-enforced wrap-up output.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(120, 40),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'inspect_item',
          description: 'Inspect an item.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: {} },
          handler: async (): Promise<StructuredToolResult> => ({ content: 'inspected' }),
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { budget: { wrapUpOnLastIter: true } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    // Run tries to disable wrapUpOnLastIter with `false` -> SessionPolicy `true` MUST still win!
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Inspect then finish.',
      budget: { maxIter: 2, wrapUpOnLastIter: false },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Policy-enforced wrap-up output.',
    });
    expect(provider.recordedTurns).toHaveLength(2);
    expect(provider.recordedTurns[1]!.tools).toEqual(provider.recordedTurns[0]!.tools);
    expect(provider.recordedTurns[1]!.toolChoice).toBe('none');
  });

  it('does not let a turn:complete stop hook reanimate past maxIter on a wrap-up turn', async () => {
    const providerName = 'budget-wrap-up-no-reanimate';
    let stopHookCalls = 0;
    let reanimatedOnce = false;
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'scan-script-1',
            name: 'script_exec',
            input: { code: 'return { scanned: true };' },
          }],
          stopReason: 'tool_use',
          usage: usage(100, 30),
        };
      }
      if (turn === 1) {
        return {
          textBlocks: [{ type: 'text', text: 'Wrapped-up final answer.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
          usage: usage(120, 40),
        };
      }
      if (turn === 2) {
        return {
          textBlocks: [{ type: 'text', text: 'Initial non-wrap-up answer.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
          usage: usage(80, 20),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Reanimated verification answer.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(80, 20),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.hook('turn:complete', () => {
          stopHookCalls += 1;
          if (!reanimatedOnce) {
            reanimatedOnce = true;
            return 'Please run one more verification turn!';
          }
          return undefined;
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'script' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Scan and conclude.',
      budget: { maxIter: 2, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(provider.recordedTurns).toHaveLength(2);
    expect(stopHookCalls).toBe(0);
    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Wrapped-up final answer.',
    });

    // Control Run without hitting wrap-up proves the turn:complete stop hook is live and reanimates normally.
    const { input: controlInput } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Normal turn with stop hook.',
      budget: { maxIter: 4 },
    });
    const { run: controlRun } = await client.call('run.wait', { runId: controlInput.runId!, timeoutMs: 10_000 });

    expect(stopHookCalls).toBe(2);
    expect(provider.recordedTurns).toHaveLength(4);
    expect(controlRun.outcome).toMatchObject({
      status: 'completed',
      code: 'completed',
      finalText: 'Reanimated verification answer.',
    });
  });

  it('defensively strips unexpected tool_use blocks on a direct-mode wrap-up turn without executing them', async () => {
    const providerName = 'budget-direct-wrap-up-strip-tools';
    const executedSteps: number[] = [];
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'probe-wrap-1', name: 'probe_wrap', input: { step: 1 } }],
          stopReason: 'tool_use',
          usage: usage(100, 30),
        };
      }
      if (turn === 1) {
        // Non-compliant provider emits a tool_use block despite tools: [].
        return {
          textBlocks: [{ type: 'text', text: 'Direct wrap-up synthesis ignoring rogue tool call.' }],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'probe-wrap-rogue', name: 'probe_wrap', input: { step: 2 } }],
          contentBlocks: [
            { type: 'text', text: 'Direct wrap-up synthesis ignoring rogue tool call.' },
            { type: 'tool_use', id: 'probe-wrap-rogue', name: 'probe_wrap', input: { step: 2 } },
          ],
          stopReason: 'tool_use',
          usage: usage(120, 40),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Follow-up after stripped wrap-up.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(60, 20),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'probe_wrap',
          description: 'Record wrap-up probe execution.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: { step: { type: 'number' } } },
          handler: async (input): Promise<StructuredToolResult> => {
            executedSteps.push(Number(input.step));
            return { content: `step:${String(input.step)}` };
          },
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Probe and wrap up.',
      budget: { maxIter: 2, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(executedSteps).toEqual([1]);
    expect(provider.recordedTurns).toHaveLength(2);
    expect(provider.recordedTurns[1]!.tools).toEqual(provider.recordedTurns[0]!.tools);
    expect(provider.recordedTurns[1]!.toolChoice).toBe('none');
    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Direct wrap-up synthesis ignoring rogue tool call.',
    });

    // Follow-up turn must see a clean transcript with no dangling rogue tool_use block.
    const { input: nextInput } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Next turn.',
    });
    const { run: nextRun } = await client.call('run.wait', { runId: nextInput.runId!, timeoutMs: 10_000 });
    expect(nextRun.outcome).toMatchObject({ status: 'completed', finalText: 'Follow-up after stripped wrap-up.' });
    assertNoDanglingToolUse(provider.recordedTurns[2]!.messages);
    expect(JSON.stringify(provider.recordedTurns[2]!.messages)).not.toContain('probe-wrap-rogue');
  });

  it('does not let an active goal continuation loop past maxIter on a wrap-up turn', async () => {
    const providerName = 'budget-wrap-up-no-goal-loop';
    const provider = new ScriptedBudgetProvider(providerName, (turn) => {
      if (turn === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'goal-step-1', name: 'goal_probe', input: {} }],
          stopReason: 'tool_use',
          usage: usage(100, 30),
        };
      }
      return {
        textBlocks: [{ type: 'text', text: 'Goal progress wrap-up synthesis.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
        usage: usage(120, 40),
      };
    });

    const { client, workspace } = await startBudgetHost({
      providerName,
      provider,
      extensions: [(api) => {
        api.registerTool({
          name: 'goal_probe',
          description: 'Probe step under active goal.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: {} },
          handler: async (): Promise<StructuredToolResult> => ({ content: 'probed' }),
        });
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });
    await client.call('session.goal.create', {
      requestId: createRequestId(),
      sessionId: session.id,
      objective: 'Finish all multi-step checks across the repo.',
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Start working on the goal.',
      budget: { maxIter: 2, wrapUpOnLastIter: true },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });

    expect(provider.recordedTurns).toHaveLength(2);
    expect(provider.recordedTurns[1]!.tools).toEqual(provider.recordedTurns[0]!.tools);
    expect(provider.recordedTurns[1]!.toolChoice).toBe('none');
    expect(run.outcome).toMatchObject({
      status: 'completed',
      code: 'iteration_limit_wrapped_up',
      finalText: 'Goal progress wrap-up synthesis.',
    });
  });

  it.each(['end_turn', 'max_tokens'] as const)(
    'maps an empty circuit-breaker wrap-up completion (%s) straight to Host stall_circuit_breaker without extra retries',
    async (wrapUpStopReason) => {
      const providerName = `budget-stall-empty-wrap-up-${wrapUpStopReason}`;
      let wrapUpCalls = 0;
      const provider = new ScriptedBudgetProvider(providerName, (turn, recorded) => {
        if (recorded.toolChoice === 'none') {
          wrapUpCalls += 1;
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: wrapUpStopReason,
            usage: usage(120, 0),
          };
        }
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: `loop-${turn}`, name: 'stuck_probe', input: { key: 'same' } }],
          stopReason: 'tool_use',
          usage: usage(100, 20),
        };
      });

      const { client, workspace } = await startBudgetHost({
        providerName,
        provider,
        extensions: [(api) => {
          api.registerTool({
            name: 'stuck_probe',
            description: 'Repeated probe.',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { key: { type: 'string' } } },
            handler: async (): Promise<StructuredToolResult> => ({ content: 'unchanged' }),
          });
        }],
      });

      const { session } = await client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: workspace,
      });
      await client.call('session.settings.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
      });

      const { input } = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: 'Run repeated probe until circuit breaker trips.',
        budget: { maxIter: 15 },
      });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 15_000 });

      expect(wrapUpCalls).toBe(1);
      expect(run.outcome).toMatchObject({
        status: 'failed',
        code: 'stall_circuit_breaker',
        signal: 'blocked',
        signalReason: 'stall_circuit_breaker',
        limitReached: true,
      });
    },
  );
});
