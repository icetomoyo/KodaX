import { afterEach, expect, it, vi } from 'vitest';
import { clearRuntimeModelProviders, createCustomProvider, KodaXBaseProvider, registerModelProvider,
  type KodaXMessage, type KodaXStreamResult, type KodaXToolDefinition } from '@kodax-ai/llm';
import { cleanupUserInputDegradationCache, createUserInputDegradationCache } from '../../../capacity-recovery.js';
import { runSubstrate } from '../../../agent-runtime/run-substrate.js';
import { buildRunnerLlmAdapter } from './llm-adapter.js';

afterEach(() => {
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('keeps oversized input intact at the actual Provider when Skill policy forbids paging recovery', async () => {
  const requests: KodaXMessage[][] = [];
  const name = 'managed-skill-recovery';
  vi.stubEnv('KODAX_MANAGED_RECOVERY_KEY', 'offline-fixture');
  class Provider extends KodaXBaseProvider {
    readonly name = name;
    readonly supportsThinking = false;
    readonly config = { apiKeyEnv: 'KODAX_MANAGED_RECOVERY_KEY', model: 'fixture',
      supportsThinking: false, contextWindow: 8_192, maxOutputTokens: 1_000 };
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      if (tools.length > 0) requests.push(messages);
      return { textBlocks: [{ type: 'text', text: tools.length > 0 ? 'Done.' : '[]' }],
        toolBlocks: [], thinkingBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider(name, () => new Provider());
  const cache = createUserInputDegradationCache();
  const policy = vi.fn(() => false);
  const parameters: Parameters<typeof buildRunnerLlmAdapter> = [{
    provider: name, effort: 'none', context: { isPagedContentRecoveryAllowed: policy },
  }];
  parameters[4] = { current: undefined, contextWindow: 8_192 };
  parameters[11] = cache;
  const adapter = buildRunnerLlmAdapter(...parameters);
  const original = 'Complete original user evidence. '.repeat(4_000);
  try {
    await adapter([{ role: 'system', content: 'Inspect the evidence.' },
      { role: 'user', content: original }], {
      name: 'worker', instructions: 'Inspect', reasoning: { default: 'none', max: 'none' },
      tools: [{ name: 'read', description: 'Read stored text.',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.some(message => message.content === original)).toBe(true);
    expect(cache.activePaths.size).toBe(0);
    expect(policy).toHaveBeenCalled();
  } finally { await cleanupUserInputDegradationCache(cache); }
});

it('does NOT retry or swallow failure in direct or managed runners when onTextDelta throws a 503-shaped error', async () => {
  vi.stubEnv('KODAX_CALLER_ISO_KEY', 'sk-test');
  const providerName = 'mistral-caller-iso-runner';
  let fetchCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    fetchCalls += 1;
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }));
  registerModelProvider(providerName, () => createCustomProvider({
    name: providerName,
    protocol: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'KODAX_CALLER_ISO_KEY',
    model: 'mistral-large-latest',
  }));

  // 1. Direct runner (runSubstrate)
  const directSeen: string[] = [];
  const directRecovery = vi.fn();
  const directResult = await runSubstrate({
    provider: providerName,
    reasoningMode: 'off',
    context: { systemPromptOverride: 'Be brief.' },
    events: {
      onProviderRecovery: directRecovery,
      onTextDelta: (text) => {
        directSeen.push(text);
        throw new Error('caller listener 503');
      },
    },
  }, 'Say hi');
  expect(directResult.success).toBe(false);
  expect(fetchCalls).toBe(1);
  expect(directSeen).toEqual(['hello']);
  expect(directRecovery).not.toHaveBeenCalled();

  // 2. Managed runner (buildRunnerLlmAdapter)
  const managedSeen: string[] = [];
  const managedRecovery = vi.fn();
  const adapter = buildRunnerLlmAdapter({
    provider: providerName,
    effort: 'none',
    events: {
      onProviderRecovery: managedRecovery,
      onTextDelta: (text) => {
        managedSeen.push(text);
        throw new Error('caller listener 503');
      },
    },
  });
  await expect(
    adapter([{ role: 'user', content: 'Say hi' }], {
      name: 'worker',
      instructions: 'Be brief',
      reasoning: { default: 'none', max: 'none' },
      tools: [],
    }),
  ).rejects.toThrow(/caller listener 503/);
  expect(fetchCalls).toBe(2);
  expect(managedSeen).toEqual(['hello']);
  expect(managedRecovery).not.toHaveBeenCalled();
});

it('does NOT retry primitive string throws across Provider -> Runner boundaries and does NOT swallow continuation listener errors', async () => {
  vi.stubEnv('KODAX_CALLER_PRIM_KEY', 'sk-test');
  vi.stubEnv('KODAX_MAX_OUTPUT_TOKENS', '4096');
  const providerName = 'mistral-primitive-and-l5';
  let fetchCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    fetchCalls += 1;
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }));
  registerModelProvider(providerName, () => createCustomProvider({
    name: providerName,
    protocol: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'KODAX_CALLER_PRIM_KEY',
    model: 'mistral-large-latest',
  }));

  // 1. Primitive string throw in direct runner (runSubstrate) must NOT retry or return success.
  let directThrew = false;
  const directSeen: string[] = [];
  const directRecovery = vi.fn();
  const directResult = await runSubstrate({
    provider: providerName,
    reasoningMode: 'off',
    context: { systemPromptOverride: 'Be brief.' },
    events: {
      onProviderRecovery: directRecovery,
      onTextDelta: (text) => {
        directSeen.push(text);
        if (!directThrew) {
          directThrew = true;
          throw 'connection reset';
        }
      },
    },
  }, 'Say hi');
  expect(directResult.success).toBe(false);
  expect(fetchCalls).toBe(1);
  expect(directSeen).toEqual(['hello']);
  expect(directRecovery).not.toHaveBeenCalled();

  // 2. Primitive string throw in managed runner (buildRunnerLlmAdapter) must NOT retry.
  let managedThrew = false;
  const managedSeen: string[] = [];
  const managedRecovery = vi.fn();
  const managedAdapter = buildRunnerLlmAdapter({
    provider: providerName,
    effort: 'none',
    events: {
      onProviderRecovery: managedRecovery,
      onTextDelta: (text) => {
        managedSeen.push(text);
        if (!managedThrew) {
          managedThrew = true;
          throw 'connection reset';
        }
      },
    },
  });
  await expect(
    managedAdapter([{ role: 'user', content: 'Say hi' }], {
      name: 'worker',
      instructions: 'Be brief',
      reasoning: { default: 'none', max: 'none' },
      tools: [],
    }),
  ).rejects.toBe('connection reset');
  expect(fetchCalls).toBe(2);
  expect(managedSeen).toEqual(['hello']);
  expect(managedRecovery).not.toHaveBeenCalled();

  // 3. Managed runner L5 truncation continuation must NOT swallow listener failure as partial success.
  const l5ProviderName = 'openai-l5-continuation-iso';
  let l5Calls = 0;
  const l5Fetch = vi.fn(async () => {
    l5Calls += 1;
    const payload = l5Calls === 1
      ? { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', choices: [{ index: 0, delta: { content: 'first ' }, finish_reason: 'length' }] }
      : { id: 'c2', object: 'chat.completion.chunk', created: 2, model: 'gpt-4o', choices: [{ index: 0, delta: { content: 'second' }, finish_reason: 'stop' }] };
    return new Response(
      `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  registerModelProvider(l5ProviderName, () => createCustomProvider({
    name: l5ProviderName,
    protocol: 'openai',
    baseUrl: 'https://local.invalid/v1',
    apiKeyEnv: 'KODAX_CALLER_PRIM_KEY',
    model: 'gpt-4o',
    supportsThinking: false,
  }));
  vi.stubGlobal('fetch', l5Fetch);
  const l5Seen: string[] = [];
  const l5Adapter = buildRunnerLlmAdapter({
    provider: l5ProviderName,
    effort: 'none',
    events: {
      onTextDelta: (text) => {
        l5Seen.push(text);
        if (text === 'second') throw new Error('continuation listener fail');
      },
    },
  });
  await expect(
    l5Adapter([{ role: 'user', content: 'Write long' }], {
      name: 'worker',
      instructions: 'Be brief',
      reasoning: { default: 'none', max: 'none' },
      tools: [],
    }),
  ).rejects.toThrow(/continuation listener fail/);
  expect(l5Calls).toBe(2);
  expect(l5Seen).toEqual(['first ', 'second']);

  // 4. Throwing in the continuation's onOutputSegmentStart must also fail instead of returning partial 'first '.
  l5Calls = 0;
  let segmentStarts = 0;
  const l5SegmentAdapter = buildRunnerLlmAdapter({
    provider: l5ProviderName,
    effort: 'none',
    events: {
      onOutputSegmentStart: () => {
        segmentStarts += 1;
        if (segmentStarts === 2) throw new Error('segment start fail');
      },
    },
  });
  await expect(
    l5SegmentAdapter([{ role: 'user', content: 'Write long' }], {
      name: 'worker',
      instructions: 'Be brief',
      reasoning: { default: 'none', max: 'none' },
      tools: [],
    }),
  ).rejects.toThrow(/segment start fail/);
  expect(l5Calls).toBe(1);
});
