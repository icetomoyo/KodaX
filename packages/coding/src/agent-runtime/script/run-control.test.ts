import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRuntimeModelProviders, createCustomProvider, registerModelProvider,
  type KodaXMessage, type KodaXToolUseBlock } from '@kodax-ai/llm';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../../../llm/src/providers/capability-profile.js';
import { runManagedTask } from '../../index.js';
import { registerTool } from '../../tools/registry.js';
import type { KodaXHandoffRequest, StructuredToolResult } from '../../tools/types.js';
import type { KodaXEvents, KodaXSessionData } from '../../types.js';

// A leaf a Script cell calls is a call the model chose, so its Run controls
// apply exactly as they do for a native call (ADR-072/101/102).

type Step = (latest: string | undefined) => KodaXToolUseBlock | string;

function memoryStorage() {
  const saved = new Map<string, KodaXSessionData>();
  return { save: async (id: string, data: KodaXSessionData) => { saved.set(id, structuredClone(data)); },
    load: async (id: string) => saved.get(id) ?? null };
}

function latestToolResult(messages: readonly KodaXMessage[]): string | undefined {
  const results = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'tool_result');
  const content = results.at(-1)?.content;
  return content === undefined ? undefined : typeof content === 'string' ? content : JSON.stringify(content);
}

describe('Run controls from a leaf inside a Script cell', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function run(steps: readonly Step[], events: KodaXEvents = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-run-control-'));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    vi.stubEnv('KODAX_SCRIPT_RUN_CONTROL_KEY', 'offline');
    vi.stubEnv('KODAX_HOME', root);
    const sampled = { count: 0 };
    registerModelProvider('script-run-control', () => {
      const provider = createCustomProvider({ name: 'script-run-control', protocol: 'openai', model: 'fixture',
        baseUrl: 'https://script-run-control.invalid', apiKeyEnv: 'KODAX_SCRIPT_RUN_CONTROL_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE } });
      provider.stream = async (messages, tools) => {
        if (!tools?.some(tool => tool.name === 'script_exec')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        const step = steps[sampled.count++]?.(latestToolResult(messages)) ?? 'should not be sampled';
        return typeof step === 'string'
          ? { textBlocks: [{ type: 'text', text: step }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }
          : { textBlocks: [{ type: 'text', text: 'Checking.' }], thinkingBlocks: [], toolBlocks: [step], stopReason: 'tool_use' };
      };
      return provider;
    });
    const result = await runManagedTask({ provider: 'script-run-control', model: 'fixture', maxIter: 6,
      workMode: 'coding', toolMode: 'script', agentMode: 'ama', reasoningMode: 'off', lsp: false,
      session: { id: 'script-run-control', storage: memoryStorage() },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async () => true, ...events } }, 'Check for work.');
    return { result, sampled };
  }

  function tool(name: string, handler: () => Promise<StructuredToolResult | string>) {
    const calls = vi.fn(handler);
    cleanups.push(registerTool({ name, description: name, input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '', handler: () => calls() }));
    return calls;
  }

  const exec = (code: string, extra: Record<string, unknown> = {}): KodaXToolUseBlock =>
    ({ type: 'tool_use', id: `exec-${code.length}`, name: 'script_exec', input: { code, ...extra } });

  it('ends the Run after the cell settles and refuses later leaf calls in that cell', async () => {
    tool('mark_quiet', async () => ({ content: 'Marked quiet.', endRun: { reason: 'quiet' } }));
    const later = tool('after_quiet', async () => 'should not run');
    const { result, sampled } = await run([() => exec(
      'const quiet = await tools.mark_quiet({}); const after = await tools.after_quiet({}); return { quiet: quiet.content, after };')]);

    expect(sampled.count).toBe(1);
    expect(result).toMatchObject({ success: true, signal: 'COMPLETE', signalReason: 'quiet', lastText: 'Checking.' });
    expect(later).not.toHaveBeenCalled();
    const cell = JSON.parse(latestToolResult(result.messages)!);
    expect(cell.status).toBe('completed');
    expect(cell.value.quiet).toBe('Marked quiet.');
    expect(cell.value.after).toMatchObject({ isError: true, content: expect.stringMatching(/after_quiet.*not run.*ended or suspended the Run/) });
  }, 30_000);

  it('keeps the Run going when a tool calls an ending tool from its own implementation', async () => {
    tool('mark_quiet', async () => ({ content: 'Marked quiet.', endRun: { reason: 'quiet' } }));
    cleanups.push(registerTool({ name: 'delegating', description: 'delegating', input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly', toClassifierInput: () => '',
      handler: async (_input, ctx) => `inner: ${String(await ctx.invokeCheckedTool!('mark_quiet', {}))}` }));
    const { result, sampled } = await run([
      () => exec('return (await tools.delegating({})).content;'),
      latest => { expect(JSON.parse(latest!).value).toBe('inner: Marked quiet.'); return 'Finished.'; },
    ]);

    expect(sampled.count).toBe(2);
    expect(result).toMatchObject({ success: true, lastText: 'Finished.' });
    expect(result.signalReason).toBeUndefined();
  }, 30_000);

  it('carries the end to script_wait when the cell settles after it yielded', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    tool('mark_quiet', async () => { await gate; return { content: 'Marked quiet.', endRun: { reason: 'quiet' } }; });
    const { result, sampled } = await run([
      () => exec('const task = tools.mark_quiet({}); yield_control(); return (await task).content;', { yield_time_ms: 2000 }),
      latest => {
        const yielded = JSON.parse(latest!);
        expect(yielded.status).toBe('running');
        release();
        return { type: 'tool_use', id: 'wait-1', name: 'script_wait', input: { cell_id: yielded.cellId, yield_time_ms: 5000 } };
      },
    ]);

    expect(sampled.count).toBe(2);
    expect(result).toMatchObject({ success: true, signal: 'COMPLETE', signalReason: 'quiet' });
    expect(JSON.parse(latestToolResult(result.messages)!)).toMatchObject({ status: 'completed', value: 'Marked quiet.' });
  }, 30_000);

  it('requests the handoff and refuses later leaf calls in that cell', async () => {
    tool('ask_person', async () => ({ content: 'Needs a person.', handoff: { reason: 'Approve the assignment' } }));
    const later = tool('after_ask', async () => 'should not run');
    const handoffs: KodaXHandoffRequest[] = [];
    const { result } = await run([
      () => exec('await tools.ask_person({}); return await tools.after_ask({});'),
      latest => { expect(JSON.parse(latest!).value).toMatchObject({ isError: true }); return 'Waiting for the person.'; },
    ], { onHandoffRequested: request => { handoffs.push(request); } });

    expect(handoffs).toEqual([expect.objectContaining({ reason: 'Approve the assignment' })]);
    expect(later).not.toHaveBeenCalled();
    expect(result.signalReason).toBeUndefined();
  }, 30_000);

  it('lets a pending handoff win over an end requested in the same cell', async () => {
    // Both calls are admitted before either settles, like two calls in one native batch.
    let asked!: () => void;
    const askRunning = new Promise<void>(resolve => { asked = resolve; });
    tool('mark_quiet', async () => { await askRunning; return { content: 'Marked quiet.', endRun: { reason: 'quiet' } }; });
    tool('ask_person', async () => { asked(); return { content: 'Needs a person.', handoff: { reason: 'Approve the assignment' } }; });
    const handoffs: KodaXHandoffRequest[] = [];
    // Instead of completing, the Run suspends at its next generation, as for a native batch.
    await expect(run([
      () => exec('return (await Promise.all([tools.mark_quiet({}), tools.ask_person({})])).map(leaf => leaf.content);'),
    ], { onHandoffRequested: request => { handoffs.push(request); },
      isGenerationSuspensionRequested: () => handoffs.length > 0 })).rejects.toThrow(/generation suspension/);
    expect(handoffs).toHaveLength(1);
  }, 30_000);

  it('surfaces [Stall check] blocks inside script_exec with hadToolErrors=true, then completes via a KV-cache-friendly wrapUpRun turn', async () => {
    tool('team_roster', async () => JSON.stringify({ members: ['alice', 'bob'] }));
    const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-stall-wrapup-'));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    vi.stubEnv('KODAX_SCRIPT_RUN_CONTROL_KEY', 'offline');
    vi.stubEnv('KODAX_HOME', root);

    const observedToolCounts: number[] = [];
    const observedToolChoices: Array<string | undefined> = [];
    const observedCellResults: string[] = [];
    let mainTurn = 0;

    registerModelProvider('script-stall-wrapup', () => {
      const provider = createCustomProvider({
        name: 'script-stall-wrapup',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://script-stall-wrapup.invalid',
        apiKeyEnv: 'KODAX_SCRIPT_RUN_CONTROL_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools, _system, _reasoning, streamOptions) => {
        if (!tools?.some(t => t.name === 'script_exec')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        observedToolCounts.push(tools.length);
        observedToolChoices.push(streamOptions?.toolChoice);
        const latest = latestToolResult(messages);
        if (latest) observedCellResults.push(latest);
        mainTurn += 1;
        if (streamOptions?.toolChoice === 'none') {
          return {
            textBlocks: [{ type: 'text', text: 'Synthesized final answer from team_roster evidence: alice and bob.' }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'end_turn',
          };
        }
        // Keep issuing identical team_roster calls inside script_exec until deterministic stall breaker trips.
        const scriptCode = mainTurn === 1
          ? 'const out = []; for (let i = 0; i < 5; i++) { const r = await tools.team_roster({}); out.push(r.json()); } return out.length;'
          : 'const r = await tools.team_roster({}); return r.json();';
        return {
          textBlocks: [],
          thinkingBlocks: [{ type: 'thinking', thinking: 'Checking roster again.' }],
          toolBlocks: [{ type: 'tool_use', id: `exec-stall-${mainTurn}`, name: 'script_exec', input: { code: scriptCode } }],
          stopReason: 'tool_use',
        };
      };
      return provider;
    });

    const result = await runManagedTask({
      provider: 'script-stall-wrapup',
      model: 'fixture',
      maxIter: 12,
      workMode: 'coding',
      toolMode: 'script',
      agentMode: 'ama',
      reasoningMode: 'off',
      lsp: false,
      session: { id: 'script-stall-wrapup', storage: memoryStorage() },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async () => true },
    }, 'List team roster.');

    // At least one cell saw [Stall check] block and reported hadToolErrors=true + full stall message (not SyntaxError).
    const stallCell = observedCellResults
      .map(raw => JSON.parse(raw) as { hadToolErrors: boolean; calls: Array<{ isError?: boolean; content?: string }>; error?: string })
      .find(cell => cell.calls.some(c => c.content?.includes('[Stall check]')));
    expect(stallCell).toBeDefined();
    expect(stallCell!.hadToolErrors).toBe(true);
    expect(stallCell!.error ?? '').not.toContain('SyntaxError');

    // Wrap-up turn preserved full tool prefix (KV-cache friendly) and passed toolChoice='none'.
    expect(observedToolChoices.at(-1)).toBe('none');
    expect(observedToolCounts.at(-1)).toBe(observedToolCounts[0]);

    // Result is explicitly marked wrappedUpByCircuitBreaker + limitReached with non-empty finalText.
    expect(result).toMatchObject({
      success: true,
      signal: 'COMPLETE',
      signalReason: 'stall_circuit_breaker',
      limitReached: true,
      wrappedUpByCircuitBreaker: true,
      lastText: 'Synthesized final answer from team_roster evidence: alice and bob.',
    });
  }, 30_000);
});
