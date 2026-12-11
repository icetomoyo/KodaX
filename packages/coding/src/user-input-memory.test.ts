import { createProviderCredentialLeaseScope, runWithProviderCredentialLeaseScope } from '@kodax-ai/llm';
import { describe, expect, it, vi } from 'vitest';
import { prepareUserInputMemory, retainUserInput } from './user-input-memory.js';
import { buildCreatedGoal } from './goal/state.js';

describe('paged original user memory', () => {
  it('retains normal memory with usage, model selection and a bounded signal; rejects partial or tool-bearing extraction', async () => {
    const onUsage = vi.fn();
    const stream = vi.fn(async () => ({ textBlocks: [{ type: 'text' as const, text: '["Never deploy."]' }], toolBlocks: [],
      thinkingBlocks: [], stopReason: 'end_turn' as const, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }));
    const provider = { name: 'memory-local-fixture', stream, getReasoningProfile: () => undefined };
    expect(await prepareUserInputMemory({ original: 'Never deploy.', contextWindow: 8192, provider, model: 'local', timeoutMs: 1000, onUsage }))
      .toEqual(['Never deploy.']);
    expect(stream).toHaveBeenCalledWith(expect.any(Array), [], expect.any(String), expect.anything(),
      expect.objectContaining({ modelOverride: 'local', singleAttempt: true }), expect.any(AbortSignal));
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 5, outputTokens: 5, totalTokens: 10 });
    for (const partial of [
      { textBlocks: [], toolBlocks: [], thinkingBlocks: [], stopReason: 'max_tokens' as const },
      { textBlocks: [], toolBlocks: [{ type: 'tool_use' as const, id: 'forbidden', name: 'bash', input: {} }], thinkingBlocks: [] },
    ]) await expect(prepareUserInputMemory({ original: 'Never deploy.', contextWindow: 8192,
      provider: { name: provider.name, stream: async () => partial, getReasoningProfile: () => undefined } })).rejects.toThrow(/Incomplete/);
    await expect(prepareUserInputMemory({ original: 'Never deploy.', contextWindow: 100, provider })).rejects.toThrow(/cannot fit/);
    const controller = new AbortController(); controller.abort(new Error('Stopped'));
    await expect(prepareUserInputMemory({ original: 'Never deploy.', contextWindow: 8192, provider, signal: controller.signal })).rejects.toThrow('Stopped');
  });
  it('charges extraction to the Goal and stops before issuing another chunk when its budget is exhausted', async () => {
    let goal = buildCreatedGoal('Preserve requirements', 10);
    const stream = vi.fn(async () => ({ textBlocks: [{ type: 'text' as const, text: '[]' }], toolBlocks: [],
      thinkingBlocks: [], usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }));
    await expect(prepareUserInputMemory({ original: 'background '.repeat(12000), contextWindow: 8192,
      provider: { name: 'memory-budget-fixture', stream, getReasoningProfile: () => undefined },
      goalRuntime: { lifecycleCtx: { getGoal: () => goal, persistEvent: async next => { if (next) goal = next; },
        buildContinuationPrompt: () => 'continue' } },
    })).rejects.toThrow(/Goal token budget/);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(goal).toMatchObject({ status: 'budget_limited', tokensUsed: 120 });
  });
  it('collects exact constraints across chunks without allowing later chunks to erase earlier ones', async () => {
    const original = 'Never rerun EDIT-019.\n' + 'ordinary evidence '.repeat(3000) + '\nReturn JSON only.';
    const generate = vi.fn(async (chunk: string) => JSON.stringify([
      ...['Never rerun EDIT-019.', 'Return JSON only.'].filter(quote => chunk.includes(quote)),
    ]));
    const retained = await retainUserInput(original, 8192, generate);
    expect(retained).toEqual(['Never rerun EDIT-019.', 'Return JSON only.']);
    expect(generate.mock.calls.length).toBeGreaterThan(2);
    expect(generate.mock.calls.map(([chunk]) => chunk).join('')).toBe(original);
  });

  it('rejects invented, malformed, or oversized memory instead of silently discarding constraints', async () => {
    await expect(retainUserInput('Never deploy.', 8192, async () => '["Deploy now."]')).rejects.toThrow('verbatim');
    await expect(retainUserInput('Never deploy.', 8192, async () => 'done')).rejects.toThrow('JSON');
    const original = 'Binding constraint '.repeat(2000);
    await expect(retainUserInput(original, 4096, async chunk => JSON.stringify([chunk]))).rejects.toThrow('capacity');
  });

  it('tolerates markdown code fences, prose wrappers, and CRLF/whitespace normalization while keeping verbatim substrings', async () => {
    const original = 'Rule 1:\r\nNever  modify   production.\r\nRule 2: Keep tests green.';
    const fenced = 'Here are the quotes:\n```json\n["Never modify production.", "Rule 2: Keep tests green."]\n```';
    const retained = await retainUserInput(original, 8192, async () => fenced);
    expect(retained).toEqual(['Never  modify   production.', 'Rule 2: Keep tests green.']);
    expect(retained.every(quote => original.includes(quote))).toBe(true);
  });

  it('retries once with format feedback when the first retention attempt returns invalid JSON', async () => {
    let calls = 0;
    const retained = await retainUserInput('Never deploy without approval.', 8192, async (_chunk, feedback) => {
      calls += 1;
      if (calls === 1) return 'not-json';
      expect(feedback).toContain('JSON array');
      return '["Never deploy without approval."]';
    });
    expect(calls).toBe(2);
    expect(retained).toEqual(['Never deploy without approval.']);
  });
});

it('preserves CLI-owned authentication for user-memory extraction under the explicit external lease', async () => {
  const acquire = vi.fn(async () => { throw new Error('Bridge owns authentication'); });
  const scope = createProviderCredentialLeaseScope({ allowedProviders: ['bridge-memory'], acquire });
  const stream = vi.fn(async () => ({ textBlocks: [{ type: 'text' as const, text: '["Never deploy."]' }], toolBlocks: [], thinkingBlocks: [], stopReason: 'end_turn' as const }));
  const provider = { name: 'bridge-memory', stream, getReasoningProfile: () => undefined,
    getCapabilityProfile: () => ({ transport: 'cli-bridge' as const, conversationSemantics: 'full-history' as const, mcpSupport: 'none' as const }) };
  try { expect(await runWithProviderCredentialLeaseScope(scope, () => prepareUserInputMemory({ original: 'Never deploy.', contextWindow: 8192, provider }))).toEqual(['Never deploy.']); }
  finally { scope.close(); }
  expect(acquire).not.toHaveBeenCalled(); expect(stream).toHaveBeenCalledOnce();
});
