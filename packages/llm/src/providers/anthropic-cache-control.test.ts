/**
 * FEATURE_116 (v0.7.37) Phase 1.2 — KodaXAnthropicCompatProvider cache_control lowering tests.
 *
 * Verifies the protected `applyCacheControlToSystem` and
 * `applyCacheControlToTools` hooks emit Anthropic-wire shapes that
 * carry `cache_control: { type: 'ephemeral' }` markers in the right
 * places, and that `KODAX_DISABLE_PROMPT_CACHE=1` cleanly disables.
 *
 * No SDK is invoked — these tests exercise the request-construction
 * helpers directly.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { KodaXAnthropicCompatProvider } from './anthropic.js';
import { runWithScopedConfig } from '../run-scoped-config.js';
import type { KodaXProviderConfig, KodaXToolDefinition } from '../types.js';

class TestAnthropicProvider extends KodaXAnthropicCompatProvider {
  readonly name = 'test-anthropic';
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'TEST_KEY',
    model: 'test-model',
    reasoningCapability: 'native-budget',
    models: [{ id: 'test-model' }],
    contextWindow: 200000,
    supportsThinking: true,
  };

  // Expose protected helpers for direct testing.
  public exposedApplyCacheControlToSystem(systemText: string) {
    return this.applyCacheControlToSystem(systemText);
  }
  public exposedApplyCacheControlToTools(tools: KodaXToolDefinition[]) {
    return this.applyCacheControlToTools(tools);
  }
  public exposedApplyCacheControlToMessages(messages: Anthropic.Messages.MessageParam[]) {
    return this.applyCacheControlToMessages(messages);
  }
}

const tool = (name: string, description = 'desc'): KodaXToolDefinition => ({
  name,
  description,
  input_schema: { type: 'object', properties: {} },
});

describe('KodaXAnthropicCompatProvider.applyCacheControlToSystem', () => {
  let provider: TestAnthropicProvider;

  beforeEach(() => {
    process.env.TEST_KEY = 'sk-test';
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
    provider = new TestAnthropicProvider();
  });

  afterEach(() => {
    delete process.env.TEST_KEY;
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
  });

  it('wraps non-empty system text as a single cacheable text block', () => {
    const result = provider.exposedApplyCacheControlToSystem('You are a helpful assistant.');
    expect(Array.isArray(result)).toBe(true);
    const blocks = result as Anthropic.Messages.TextBlockParam[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: 'text',
      text: 'You are a helpful assistant.',
      cache_control: { type: 'ephemeral' },
    });
  });

  it('returns empty string unchanged (no cache marker on empty prompt)', () => {
    expect(provider.exposedApplyCacheControlToSystem('')).toBe('');
    expect(provider.exposedApplyCacheControlToSystem('   \n  ')).toBe('   \n  ');
  });

  it('honours KODAX_DISABLE_PROMPT_CACHE=1 escape hatch', () => {
    process.env.KODAX_DISABLE_PROMPT_CACHE = '1';
    const result = provider.exposedApplyCacheControlToSystem('You are a helpful assistant.');
    expect(typeof result).toBe('string');
    expect(result).toBe('You are a helpful assistant.');
  });

  it('does NOT leak cache-boundary marker into wire payload', () => {
    const result = provider.exposedApplyCacheControlToSystem('hello');
    if (typeof result === 'string') {
      throw new Error('expected blocks array');
    }
    for (const block of result) {
      expect((block as { type: unknown }).type).not.toBe('cache-boundary');
    }
  });
});

describe('KodaXAnthropicCompatProvider.applyCacheControlToTools', () => {
  let provider: TestAnthropicProvider;

  beforeEach(() => {
    process.env.TEST_KEY = 'sk-test';
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
    provider = new TestAnthropicProvider();
  });

  afterEach(() => {
    delete process.env.TEST_KEY;
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
  });

  it('marks the last tool with cache_control, leaves earlier tools untouched', () => {
    const result = provider.exposedApplyCacheControlToTools([
      tool('read'),
      tool('write'),
      tool('edit'),
    ]);
    expect(result).toHaveLength(3);
    expect((result[0] as { cache_control?: unknown }).cache_control).toBeUndefined();
    expect((result[1] as { cache_control?: unknown }).cache_control).toBeUndefined();
    expect((result[2] as { cache_control?: unknown }).cache_control).toEqual({ type: 'ephemeral' });
  });

  it('handles single-tool array', () => {
    const result = provider.exposedApplyCacheControlToTools([tool('read')]);
    expect(result).toHaveLength(1);
    expect((result[0] as { cache_control?: unknown }).cache_control).toEqual({ type: 'ephemeral' });
  });

  it('returns empty array unchanged', () => {
    const empty: KodaXToolDefinition[] = [];
    expect(provider.exposedApplyCacheControlToTools(empty)).toEqual([]);
  });

  it('does NOT mutate input array', () => {
    const tools = [tool('read'), tool('write')];
    provider.exposedApplyCacheControlToTools(tools);
    expect((tools[1] as { cache_control?: unknown }).cache_control).toBeUndefined();
  });

  it('honours KODAX_DISABLE_PROMPT_CACHE=1 escape hatch', () => {
    process.env.KODAX_DISABLE_PROMPT_CACHE = '1';
    const result = provider.exposedApplyCacheControlToTools([tool('read'), tool('write')]);
    expect((result[1] as { cache_control?: unknown }).cache_control).toBeUndefined();
  });
});

describe('KodaXAnthropicCompatProvider — boundary leak guard', () => {
  let provider: TestAnthropicProvider;

  beforeEach(() => {
    process.env.TEST_KEY = 'sk-test';
    provider = new TestAnthropicProvider();
  });

  afterEach(() => {
    delete process.env.TEST_KEY;
  });

  it('serializeSystemMessageContent rejects cache-boundary in content array', () => {
    // Reach into the private method via bracket access — we are testing
    // the fail-loud guard, not normal usage.
    const serialize = (provider as unknown as {
      serializeSystemMessageContent: (
        content: string | Array<{ type: string; text?: string }>,
      ) => string;
    }).serializeSystemMessageContent.bind(provider);

    const blocksWithBoundary: Array<{ type: string; text?: string }> = [
      { type: 'text', text: 'a' },
      { type: 'cache-boundary' },
    ];
    expect(() => serialize(blocksWithBoundary)).toThrow(/cache-boundary marker reached/);
  });

  it('serializeSystemMessageContent passes through plain text content', () => {
    const serialize = (provider as unknown as {
      serializeSystemMessageContent: (
        content: string | Array<{ type: string; text?: string }>,
      ) => string;
    }).serializeSystemMessageContent.bind(provider);

    expect(serialize('hello')).toBe('hello');
    const textBlocks: Array<{ type: string; text?: string }> = [{ type: 'text', text: 'hi' }];
    expect(serialize(textBlocks)).toBe('hi');
  });
});

describe('KodaXAnthropicCompatProvider.applyCacheControlToMessages', () => {
  let provider: TestAnthropicProvider;

  beforeEach(() => {
    process.env.TEST_KEY = 'sk-test';
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
    provider = new TestAnthropicProvider();
  });

  afterEach(() => {
    delete process.env.TEST_KEY;
    delete process.env.KODAX_DISABLE_PROMPT_CACHE;
  });

  const userMsg = (
    text: string,
    blocks?: Anthropic.Messages.ContentBlockParam[],
  ): Anthropic.Messages.MessageParam => ({
    role: 'user',
    content: blocks ?? [{ type: 'text', text }],
  });
  const asstMsg = (text: string): Anthropic.Messages.MessageParam => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  });
  const cc = (m: Anthropic.Messages.MessageParam): unknown => {
    const content = m.content;
    if (typeof content === 'string' || content.length === 0) return undefined;
    return (content[content.length - 1] as { cache_control?: unknown }).cache_control;
  };

  it('marks the last block of the latest user turn', () => {
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    expect(cc(result[2]!)).toBeUndefined();
    expect(cc(result[4]!)).toEqual({ type: 'ephemeral' });
  });

  it('marks only the final message in a consecutive current-user group', () => {
    const msgs = [
      userMsg('settled request'),
      asstMsg('settled response'),
      userMsg('managed run context'),
      userMsg('current request'),
    ];
    const result = provider.exposedApplyCacheControlToMessages(msgs);

    expect(cc(result[0]!)).toBeUndefined();
    expect(cc(result[2]!)).toBeUndefined();
    expect(cc(result[3]!)).toEqual({ type: 'ephemeral' });
  });

  it('marks only the LAST block when the user turn has multiple blocks', () => {
    const multi = userMsg('', [
      { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
      { type: 'text', text: 'follow-up' },
    ]);
    const msgs = [userMsg('u1'), asstMsg('a1'), multi];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    const content = result[2]!.content as Anthropic.Messages.ContentBlockParam[];
    expect((content[0] as { cache_control?: unknown }).cache_control).toBeUndefined();
    expect((content[1] as { cache_control?: unknown }).cache_control).toEqual({ type: 'ephemeral' });
  });

  it('writes the first conversation cache entry on a single user turn', () => {
    const msgs = [userMsg('u1'), asstMsg('a1')];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    expect(cc(result[0]!)).toEqual({ type: 'ephemeral' });
  });

  it('advances the breakpoint while preserving the previous request prefix', () => {
    const firstRequest = [userMsg('u1')];
    const firstWire = provider.exposedApplyCacheControlToMessages(firstRequest);
    const secondRequest = [firstRequest[0]!, asstMsg('a1'), userMsg('u2')];
    const secondWire = provider.exposedApplyCacheControlToMessages(secondRequest);

    expect(cc(firstWire[0]!)).toEqual({ type: 'ephemeral' });
    expect(secondWire[0]!.content).toEqual(firstRequest[0]!.content);
    expect(cc(secondWire[0]!)).toBeUndefined();
    expect(cc(secondWire[2]!)).toEqual({ type: 'ephemeral' });
  });

  it('returns empty array unchanged', () => {
    expect(provider.exposedApplyCacheControlToMessages([])).toEqual([]);
  });

  it('wraps string content so the latest text turn receives a cache breakpoint', () => {
    const msgs: Anthropic.Messages.MessageParam[] = [
      userMsg('u1'),
      asstMsg('a1'),
      { role: 'user', content: 'u2-string' },
    ];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    expect(result[2]!.content).toEqual([{
      type: 'text',
      text: 'u2-string',
      cache_control: { type: 'ephemeral' },
    }]);
    expect(cc(result[0]!)).toBeUndefined();
  });

  it('returns unchanged when the target user turn content is an empty array', () => {
    const msgs: Anthropic.Messages.MessageParam[] = [
      userMsg('u1'),
      asstMsg('a1'),
      { role: 'user', content: [] },
    ];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    expect((result[2]!.content as unknown[]).length).toBe(0);
    expect(cc(result[0]!)).toBeUndefined();
  });

  it('does not touch assistant turns', () => {
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2')];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    // assistant at index 1 must stay clean
    const asst = result[1]!.content as Anthropic.Messages.ContentBlockParam[];
    expect((asst[0] as { cache_control?: unknown }).cache_control).toBeUndefined();
  });

  it('honours KODAX_DISABLE_PROMPT_CACHE=1 escape hatch', () => {
    process.env.KODAX_DISABLE_PROMPT_CACHE = '1';
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    const result = provider.exposedApplyCacheControlToMessages(msgs);
    expect(cc(result[4]!)).toBeUndefined();
  });

  it('honours run-scoped disablePromptCache:true at the message level (concurrency-safe)', () => {
    // Regression: applyCacheControlToMessages formerly read process.env directly
    // and ignored the run-scoped store, so a concurrent SDK session that
    // disabled caching still got a message-level cache marker.
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    const result = runWithScopedConfig({ disablePromptCache: true }, () =>
      provider.exposedApplyCacheControlToMessages(msgs),
    );
    expect(cc(result[4]!)).toBeUndefined();
  });

  it('run-scoped disablePromptCache:false re-enables caching over KODAX_DISABLE_PROMPT_CACHE=1 (SDK > env)', () => {
    process.env.KODAX_DISABLE_PROMPT_CACHE = '1';
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    const result = runWithScopedConfig({ disablePromptCache: false }, () =>
      provider.exposedApplyCacheControlToMessages(msgs),
    );
    // An explicit SDK opt-in must beat the startup env var.
    expect(cc(result[4]!)).toEqual({ type: 'ephemeral' });
  });

  it('does not mutate the input array or its messages', () => {
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    provider.exposedApplyCacheControlToMessages(msgs);
    expect(cc(msgs[4]!)).toBeUndefined();
  });

  it('supports pinning the cache breakpoint to an earlier prefix index or disabling it', () => {
    const msgs = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    const pinned = (provider as unknown as {
      applyCacheControlToMessages: (
        m: Anthropic.Messages.MessageParam[],
        maxIdx?: number,
      ) => Anthropic.Messages.MessageParam[];
    }).applyCacheControlToMessages(msgs, 2);
    expect(cc(pinned[2]!)).toEqual({ type: 'ephemeral' });
    expect(cc(pinned[4]!)).toBeUndefined();

    const none = (provider as unknown as {
      applyCacheControlToMessages: (
        m: Anthropic.Messages.MessageParam[],
        maxIdx?: number,
      ) => Anthropic.Messages.MessageParam[];
    }).applyCacheControlToMessages(msgs, -1);
    expect(cc(none[0]!)).toBeUndefined();
    expect(cc(none[2]!)).toBeUndefined();
    expect(cc(none[4]!)).toBeUndefined();
  });

  it('wire-level: pins cache_control to repaired prefix without overshooting into appended tail or ephemeralSuffix', async () => {
    vi.stubEnv('TEST_CACHE_KEY', 'sk-test');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    });

    // Prefix (indices 0..3) has a non-adjacent tool_result that repairToolCallHistory hoists
    // and collapses (4 input messages -> 3 wire messages). Tail (indices 4..5) is a newly
    // appended assistant+tool_result turn that must NOT receive cache_control.
    const rawMessages: import('../types.js').KodaXMessage[] = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: {} }] },
      { role: 'user', content: 'interleaved note' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'r1' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'r2' }] },
    ];
    await provider.complete(
      rawMessages,
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        messageCacheBreakpoint: 4,
        ephemeralSuffix: { content: 'COMPACT NOW' },
      },
    );

    const body = capturedBodies[0] as {
      system: Array<{ cache_control?: unknown }>;
      messages: Anthropic.Messages.MessageParam[];
    };
    expect(body.system[0]?.cache_control).toEqual({ type: 'ephemeral' });
    // Repaired prefix ends at index 2 (or 3 if interleaved text kept separately); tail messages
    // containing 'r2' and 'COMPACT NOW' must have ZERO cache_control.
    const markedIndices = body.messages
      .map((m, idx) => (cc(m) ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(markedIndices).toHaveLength(1);
    const markedJson = JSON.stringify(body.messages[markedIndices[0]!]!);
    expect(markedJson).not.toContain('r2');
    expect(markedJson).not.toContain('COMPACT NOW');

    // messageCacheBreakpoint: 'none' keeps system cached while omitting all message cache_control.
    await provider.complete(
      [{ role: 'user', content: 'one-off prompt' }],
      [],
      'STATIC SYSTEM',
      false,
      { fetch: fetchStub, messageCacheBreakpoint: 'none' },
    );
    const oneShotBody = capturedBodies[1] as {
      system: Array<{ cache_control?: unknown }>;
      messages: Anthropic.Messages.MessageParam[];
    };
    expect(oneShotBody.system[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(cc(oneShotBody.messages[0]!)).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('wire-level: keeps cache_control on the persistent prefix across consecutive turns with changing ephemeralSuffix', async () => {
    vi.stubEnv('TEST_CACHE_KEY', 'sk-test');
    const capturedBodies: Array<{
      system: Array<{ cache_control?: unknown }>;
      messages: Anthropic.Messages.MessageParam[];
    }> = [];
    const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as {
        system: Array<{ cache_control?: unknown }>;
        messages: Anthropic.Messages.MessageParam[];
      });
      return Response.json({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    });

    await provider.complete(
      [{ role: 'user', content: 'Turn 1 question' }],
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        ephemeralSuffix: { content: '## Ephemeral reference: screen\nV1_SNAPSHOT' },
      },
    );

    await provider.complete(
      [
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] },
        { role: 'user', content: 'Turn 2 question' },
      ],
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        ephemeralSuffix: { content: '## Ephemeral reference: screen\nV2_SNAPSHOT' },
      },
    );

    const turn1 = capturedBodies[0]!;
    const turn2 = capturedBodies[1]!;

    // On both turns, ephemeralSuffix is appended without cache_control; cache_control stays on the persistent user turn.
    const findMarkedBlocks = (messages: Anthropic.Messages.MessageParam[]) =>
      messages.flatMap((msg) =>
        Array.isArray(msg.content)
          ? msg.content.filter((block) => (block as { cache_control?: unknown }).cache_control !== undefined)
          : [],
      );

    const turn1Marked = findMarkedBlocks(turn1.messages);
    expect(turn1Marked).toHaveLength(1);
    expect(JSON.stringify(turn1Marked)).toContain('Turn 1 question');
    expect(JSON.stringify(turn1Marked)).not.toContain('V1_SNAPSHOT');
    expect(JSON.stringify(turn1.messages)).toContain('V1_SNAPSHOT');

    const turn2Marked = findMarkedBlocks(turn2.messages);
    expect(turn2Marked).toHaveLength(1);
    expect(JSON.stringify(turn2Marked)).toContain('Turn 2 question');
    expect(JSON.stringify(turn2Marked)).not.toContain('V2_SNAPSHOT');
    expect(JSON.stringify(turn2.messages)).toContain('V2_SNAPSHOT');
    expect(JSON.stringify(turn2.messages)).not.toContain('V1_SNAPSHOT');
    vi.unstubAllEnvs();
  });

  it('wire-level: pins iter-1 cache_control before opening user message k for Run-start projected text ephemeral and isolates nativeHistory (FEATURE_347 E03)', async () => {
    vi.stubEnv('TEST_CACHE_KEY', 'sk-test');
    const capturedBodies: Array<{
      system: Array<{ cache_control?: unknown }>;
      messages: Anthropic.Messages.MessageParam[];
    }> = [];
    const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as {
        system: Array<{ cache_control?: unknown }>;
        messages: Anthropic.Messages.MessageParam[];
      });
      return Response.json({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 5 },
      });
    });

    const projectedBlock = {
      type: 'text' as const,
      text: '\n<ephemeral-turn-context trust="untrusted">\nUntrusted turn snapshot.\n\n<ephemeral-reference key="viewport">\nPage: Billing\n</ephemeral-reference>\n</ephemeral-turn-context>',
    };
    const openingUser = {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'Click submit' },
        projectedBlock,
      ],
    };

    // 1. Existing session (anchorIndex = 2): iter 1 sets messageCacheBreakpoint: 2 and containsEphemeralContext: true.
    const iter1Res = await provider.complete(
      [
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] },
        openingUser,
      ],
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        messageCacheBreakpoint: 2,
        containsEphemeralContext: true,
      },
    );
    expect(iter1Res.nativeHistory).toBeUndefined();

    // 2. Fresh session (anchorIndex = 0): iter 1 sets messageCacheBreakpoint: 'none'.
    const freshRes = await provider.complete(
      [openingUser],
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        messageCacheBreakpoint: 'none',
        containsEphemeralContext: true,
      },
    );
    expect(freshRes.nativeHistory).toBeUndefined();

    // 3. Iter 2 after tool_use / tool_result: messageCacheBreakpoint lifted, ephemeral stays on opening user message k=2.
    await provider.complete(
      [
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] },
        openingUser,
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'click', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'clicked' }] },
      ],
      [],
      'STATIC SYSTEM',
      false,
      {
        fetch: fetchStub,
        containsEphemeralContext: true,
      },
    );

    const findMarkedBlocks = (messages: Anthropic.Messages.MessageParam[]) =>
      messages.flatMap((msg) =>
        Array.isArray(msg.content)
          ? msg.content.filter((block) => (block as { cache_control?: unknown }).cache_control !== undefined)
          : [],
      );

    // Iter 1 (k=2): cache_control sits strictly on prior Turn 1 user turn (never assistant, never projected ephemeral block).
    const iter1Marked = findMarkedBlocks(capturedBodies[0]!.messages);
    expect(iter1Marked).toHaveLength(1);
    expect(JSON.stringify(iter1Marked)).toContain('Turn 1 question');
    expect(JSON.stringify(iter1Marked)).not.toContain('Page: Billing');
    expect(JSON.stringify(capturedBodies[0]!.messages[2])).toContain('Page: Billing');

    // Fresh session (k=0): system cached, zero message cache_control on ephemeral opening turn.
    expect(capturedBodies[1]!.system[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(findMarkedBlocks(capturedBodies[1]!.messages)).toHaveLength(0);

    // Iter 2: ephemeral text remains on index 2 strictly BEFORE tool_use (3) and tool_result (4).
    const iter2Messages = capturedBodies[2]!.messages;
    expect(JSON.stringify(iter2Messages[2])).toContain('Page: Billing');
    expect(JSON.stringify(iter2Messages[4])).toContain('tool_result');
    expect(JSON.stringify(iter2Messages[4])).not.toContain('Page: Billing');
    vi.unstubAllEnvs();
  });
});
