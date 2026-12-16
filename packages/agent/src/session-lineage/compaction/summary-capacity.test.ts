import { describe, expect, it } from 'vitest';
import { KodaXBaseProvider, KodaXContextOverflowError } from '@kodax-ai/llm';
import type { KodaXMessage, KodaXProviderConfig, KodaXProviderStreamOptions, KodaXReasoningRequest, KodaXStreamResult, KodaXToolDefinition } from '@kodax-ai/llm';
import { ContextCapacityError, exceedsContextCapacity } from '../../context-capacity.js';
import { countTokens, estimateTokens } from '../../tokenizer.js';
import { compact, COMPACTION_SUMMARY_PREFIX } from './compaction.js';
import { generateSummary } from './summary-generator.js';

class CapacityProvider extends KodaXBaseProvider {
  readonly name = 'summary-capacity-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    model: 'small-summary', apiKeyEnv: 'UNUSED', supportsThinking: false,
    contextWindow: 16_384, maxOutputTokens: 16_000,
  };
  readonly calls: Array<{ prompt: string; output: number | undefined; suffix?: string }> = [];
  failOnReduction = false;
  expandReduction = false;
  override supportsEphemeralSuffix(): boolean { return true; }
  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
    _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
    const prompt = messages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
    this.calls.push({ prompt, output: options?.maxOutputTokensOverride, suffix: options?.ephemeralSuffix?.content });
    if (this.failOnReduction && prompt.includes('<compaction-part')) throw new Error('late summary failure');
    const input = estimateTokens(messages) + countTokens(system) + countTokens(JSON.stringify(tools))
      + countTokens(options?.ephemeralSuffix?.content ?? '');
    if (exceedsContextCapacity({ contextWindow: 16_384, currentTokens: input,
      reservedResponseTokens: this.getEffectiveMaxOutputTokens(undefined, options?.maxOutputTokensOverride) })) {
      throw new Error('wire request overflow');
    }
    const summary = this.expandReduction && prompt.includes('<compaction-part') ? prompt : '## Goal\nFinish reviewing the document.\n## Evidence\n'
      + 'Exact preserved document fact. '.repeat(210)
      + '\n## Next Steps\nInspect the remaining sections and preserve exceptions.';
    return { textBlocks: [{ type: 'text', text: `<summary>${summary}</summary>` }], toolBlocks: [], thinkingBlocks: [], stopReason: 'end_turn' };
  }
}

function documentHistory(): KodaXMessage[] {
  return Array.from({ length: 24 }, (_, index) => [
    { role: 'user' as const, content: `Review document section ${index}; preserve exception-${index}.` },
    { role: 'assistant' as const, content: 'Detailed document evidence. '.repeat(1100) },
  ]).flat();
}

describe('bounded summary requests', () => {
  it('sends a side-query output cap instead of the provider main-turn maximum', async () => {
    const provider = new CapacityProvider();
    await generateSummary([{ role: 'user', content: 'Review the document.' }], provider, { readFiles: [], modifiedFiles: [] });
    expect(provider.calls[0]?.output).toBeGreaterThan(0);
    expect(provider.calls[0]?.output).toBeLessThan(4000);
  });

  it('reduces many map summaries in bounded groups on a 16K model', async () => {
    const provider = new CapacityProvider();
    const messages = documentHistory();
    const original = structuredClone(messages);
    const result = await compact(messages, { enabled: true, triggerPercent: 75 }, provider,
      16_384, undefined, undefined, undefined, undefined, undefined, undefined, true, 16_000);
    expect(result.compacted).toBe(true);
    expect(result.report?.strategy).toBe('map_reduce');
    expect(provider.calls.filter(call => call.prompt.includes('<compaction-part')).length).toBeGreaterThan(1);
    expect(provider.calls.length).toBeLessThan(48);
    expect(messages).toEqual(original);
    expect(result.summary).toContain('exception-0');
  });

  it('includes the old checkpoint as a budgeted source and preserves it on a late failure', async () => {
    const provider = new CapacityProvider();
    provider.failOnReduction = true;
    const messages: KodaXMessage[] = [{ role: 'user', _synthetic: true, _source: 'compaction-checkpoint',
      content: COMPACTION_SUMMARY_PREFIX + 'Keep OLD-CONSTRAINT. '.repeat(700) }, ...documentHistory()];
    const original = structuredClone(messages);
    await expect(compact(messages, { enabled: true, triggerPercent: 75 }, provider,
      16_384, undefined, undefined, undefined, undefined, undefined, undefined, true)).rejects.toThrow('late summary failure');
    expect(provider.calls[0]?.prompt).toContain('OLD-CONSTRAINT');
    expect(messages).toEqual(original);
  });

  it('fails without a request or history mutation when an old checkpoint cannot fit alone', async () => {
    const provider = new CapacityProvider();
    const messages: KodaXMessage[] = [{ role: 'user', _synthetic: true, _source: 'compaction-checkpoint',
      content: COMPACTION_SUMMARY_PREFIX + 'Unshrinkable previous evidence. '.repeat(3000) }, ...documentHistory()];
    const original = structuredClone(messages);
    await expect(compact(messages, { enabled: true, triggerPercent: 75 }, provider,
      16_384, undefined, undefined, undefined, undefined, undefined, undefined, true)).rejects.toBeInstanceOf(ContextCapacityError);
    expect(provider.calls).toHaveLength(0);
    expect(messages).toEqual(original);
  });

  it('rejects an expanding reducer without looping or committing partial maps', async () => {
    const provider = new CapacityProvider();
    provider.expandReduction = true;
    const messages = documentHistory();
    const original = structuredClone(messages);
    await expect(compact(messages, { enabled: true, triggerPercent: 75 }, provider,
      16_384, undefined, undefined, undefined, undefined, undefined, undefined, true)).rejects.toThrow('no token progress');
    expect(provider.calls.filter(call => call.prompt.includes('<compaction-part'))).toHaveLength(1);
    expect(messages).toEqual(original);
  });

  it('uses the recoverable capacity operation when no pair of mapped summaries fits', async () => {
    const provider = new CapacityProvider();
    const messages = documentHistory().map(message => message.role === 'assistant'
      ? { ...message, content: 'Fact '.repeat(1600) } : message);
    const original = structuredClone(messages);
    await expect(compact(messages, { enabled: true, triggerPercent: 75 }, provider,
      16_384, undefined, 'Mandatory policy. '.repeat(1700), undefined, undefined,
      undefined, undefined, true)).rejects.toMatchObject({
        name: 'ContextCapacityError', operation: 'Compaction summary request',
      });
    expect(provider.calls.length).toBeGreaterThan(1);
    expect(provider.calls.some(call => call.prompt.includes('<compaction-part'))).toBe(false);
    expect(messages).toEqual(original);
  });

  it('falls back from cached tools that cannot fit the summary envelope', async () => {
    const provider = new CapacityProvider();
    const messages = documentHistory().slice(0, 2);
    await compact(messages, { enabled: true, triggerPercent: 15 }, provider,
      16_384, undefined, 'SYSTEM', undefined, undefined, undefined, undefined, true, 0,
      { tools: [{ name: 'huge_schema', description: 'A lengthy schema. '.repeat(5000), input_schema: { type: 'object', properties: {} } }] });
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls.every(call => call.suffix === undefined)).toBe(true);
  });

  it('rejects an oversized specialist system before making a provider call', async () => {
    const provider = new CapacityProvider();
    await expect(generateSummary([{ role: 'user', content: 'Read.' }], provider,
      { readFiles: [], modifiedFiles: [] }, undefined, 'Mandatory instructions. '.repeat(4000)))
      .rejects.toBeInstanceOf(ContextCapacityError);
    expect(provider.calls).toHaveLength(0);
  });

  it('does not duplicate previous-summary in cacheContext ephemeralSuffix when checkpoint is already in cacheMessages', async () => {
    const provider = new CapacityProvider();
    const prevSummary = 'PREVIOUS_UNIQUE_MARKER '.repeat(500);
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        _synthetic: true,
        _source: 'compaction-checkpoint',
        content: `${COMPACTION_SUMMARY_PREFIX}${prevSummary}`,
      },
      ...Array.from({ length: 6 }, (_, idx) => [
        { role: 'user' as const, content: `Check service layer step ${idx}.` },
        { role: 'assistant' as const, content: `Detailed service finding ${idx}. `.repeat(150) },
      ]).flat(),
    ];
    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 10 },
      provider,
      16_384,
      undefined,
      'SYSTEM',
      estimateTokens(messages),
      undefined,
      undefined,
      undefined,
      true,
      0,
      { tools: [], cacheMessages: messages },
    );
    expect(result.compacted).toBe(true);
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]?.suffix).toBeDefined();
    expect(provider.calls[0]?.suffix).not.toContain('PREVIOUS_UNIQUE_MARKER');
    expect(provider.calls[0]?.suffix).not.toContain('</previous-summary>');
  });

  it('omits non-replayed historical thinking from summary prompts and auto-bisects map_reduce chunks on server KodaXContextOverflowError (1.25x tokenizer)', async () => {
    class DenserTokenizerProvider extends KodaXBaseProvider {
      readonly name = 'denser-tokenizer';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'qwen-local',
        apiKeyEnv: 'UNUSED',
        supportsThinking: false,
        replayReasoningContent: false,
        contextWindow: 16_384,
        maxOutputTokens: 16_000,
      };
      readonly calls: Array<{ prompt: string; overflowed: boolean }> = [];
      async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
        _reasoning?: boolean | KodaXReasoningRequest,
        options?: KodaXProviderStreamOptions,
      ): Promise<KodaXStreamResult> {
        const prompt = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        const localInput = estimateTokens(messages, { includeThinking: false })
          + countTokens(system)
          + countTokens(JSON.stringify(tools))
          + countTokens(options?.ephemeralSuffix?.content ?? '');
        // Simulate a 1.35x denser server tokenizer (e.g. Qwen Chinese+code).
        const serverInput = Math.ceil(localInput * 1.35);
        const maxOut = this.getEffectiveMaxOutputTokens(undefined, options?.maxOutputTokensOverride);
        if (serverInput + maxOut > 16_384) {
          this.calls.push({ prompt, overflowed: true });
          throw new KodaXContextOverflowError(
            { contextWindow: 16_384, inputTokens: serverInput, inputTokensKind: 'exact' },
            this.name,
          );
        }
        this.calls.push({ prompt, overflowed: false });
        return {
          textBlocks: [{
            type: 'text',
            text: '<summary>## Goal\nPreserve Chinese+code audit progress.\n## Progress\n### Completed\n- [x] Audited modules safely.\n## Next Steps\n1. Continue remaining checks.</summary>',
          }],
          toolBlocks: [],
          thinkingBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }

    const provider = new DenserTokenizerProvider();
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        _synthetic: true,
        _source: 'compaction-checkpoint',
        content: `${COMPACTION_SUMMARY_PREFIX}Earlier summary checkpoint. `.repeat(60),
      },
      ...Array.from({ length: 16 }, (_, idx) => [
        { role: 'user' as const, content: `核查模块 ${idx} 的边界条件与错误码。` },
        {
          role: 'assistant' as const,
          content: [
            { type: 'thinking' as const, thinking: `SECRET_HISTORICAL_THINKING_${idx} `.repeat(400) },
            { type: 'text' as const, text: `模块 ${idx} 证据：`.repeat(180) },
          ],
        },
      ]).flat(),
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      16_384,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(result.report?.strategy).toBe('map_reduce');
    // At least one initial chunk hit server 400 overflow and recovered via bisection.
    expect(provider.calls.some(c => c.overflowed)).toBe(true);
    expect(provider.calls.some(c => !c.overflowed)).toBe(true);
    // Non-replayed historical thinking must NEVER appear in serialized summary prompts.
    expect(provider.calls.every(c => !c.prompt.includes('SECRET_HISTORICAL_THINKING_'))).toBe(true);
  });

  it('recomputes reserved output when server overflow reports a smaller physical context window (131072 -> 8192)', async () => {
    class SmallerServerWindowProvider extends KodaXBaseProvider {
      readonly name = 'smaller-window-provider';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'qwen-small-window',
        apiKeyEnv: 'UNUSED',
        supportsThinking: false,
        replayReasoningContent: false,
        contextWindow: 131_072,
        maxOutputTokens: 32_768,
      };
      readonly calls: Array<{ maxOut: number; overflowed: boolean }> = [];
      async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
        _reasoning?: boolean | KodaXReasoningRequest,
        options?: KodaXProviderStreamOptions,
      ): Promise<KodaXStreamResult> {
        const localInput = estimateTokens(messages, { includeThinking: false })
          + countTokens(system)
          + countTokens(JSON.stringify(tools))
          + countTokens(options?.ephemeralSuffix?.content ?? '');
        const maxOut = this.getEffectiveMaxOutputTokens(undefined, options?.maxOutputTokensOverride);
        if (localInput + maxOut > 8_192) {
          this.calls.push({ maxOut, overflowed: true });
          throw new KodaXContextOverflowError(
            { contextWindow: 8_192, inputTokens: localInput, inputTokensKind: 'exact' },
            this.name,
          );
        }
        this.calls.push({ maxOut, overflowed: false });
        return {
          textBlocks: [{
            type: 'text',
            text: '<summary>## Goal\nRecover under smaller server window.\n## Progress\n### Completed\n- [x] Summarized chunks.\n## Next Steps\n1. Continue.</summary>',
          }],
          toolBlocks: [],
          thinkingBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }

    const provider = new SmallerServerWindowProvider();
    // Exceed 131K protectionTokens (~20k) so compaction summarizes the prefix,
    // which fits 131K locally on the first attempt but overflows the server's real 8192 window.
    const messages: KodaXMessage[] = [
      ...Array.from({ length: 6 }, (_, idx) => [
        { role: 'user' as const, content: `Check item ${idx}: `.repeat(40) },
        { role: 'assistant' as const, content: `Result ${idx}: `.repeat(40) },
      ]).flat(),
      { role: 'user', content: 'Recent large protected turn: ' + 'tail evidence '.repeat(8_000) },
      { role: 'assistant', content: 'Acknowledged recent turn.' },
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      131_072,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(provider.calls[0]?.overflowed).toBe(true);
    expect(provider.calls.some(call => !call.overflowed && call.maxOut <= 2_048)).toBe(true);
  });

  it('bisects an oversized single historical assistant string message when overflow is detected locally', async () => {
    const provider = new CapacityProvider();
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Summarize the long audit output.' },
      { role: 'assistant', content: 'Detailed audit finding line with unique context.\n'.repeat(1_800) },
      { role: 'user', content: 'Continue checking the next module.' },
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      16_384,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(result.report?.strategy).toBe('map_reduce');
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('bisects an oversized Runner block-array assistant message ([{ type: "text", text }]) locally', async () => {
    const provider = new CapacityProvider();
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Summarize the Runner assistant output.' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Runner block-array audit finding line.\n'.repeat(1_800) }],
      },
      { role: 'user', content: 'Continue checking.' },
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      16_384,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(result.report?.strategy).toBe('map_reduce');
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('retries a 2-unit reduce when server overflow reports a smaller window and shrinks reserved output', async () => {
    class ReduceWindowShrinkProvider extends KodaXBaseProvider {
      readonly name = 'reduce-window-shrink';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'reduce-small-window',
        apiKeyEnv: 'UNUSED',
        supportsThinking: false,
        replayReasoningContent: false,
        contextWindow: 16_384,
        maxOutputTokens: 16_000,
      };
      readonly reduceCaps: number[] = [];
      async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
        _reasoning?: boolean | KodaXReasoningRequest,
        options?: KodaXProviderStreamOptions,
      ): Promise<KodaXStreamResult> {
        const prompt = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        const input = estimateTokens(messages) + countTokens(system) + countTokens(JSON.stringify(tools));
        const maxOut = this.getEffectiveMaxOutputTokens(undefined, options?.maxOutputTokensOverride);
        const isReduce = prompt.includes('<compaction-part');
        if (isReduce) {
          this.reduceCaps.push(maxOut);
          if (input + maxOut > 9_900) {
            throw new KodaXContextOverflowError(
              { contextWindow: 9_900, inputTokens: input, inputTokensKind: 'exact' },
              this.name,
            );
          }
          return {
            textBlocks: [{
              type: 'text',
              text: '<summary>## Goal\nReduced 2 summaries cleanly under tightened server window.\n## Progress\n### Completed\n- [x] Merged both map chunks without overflow.\n## Next Steps\n1. Continue remaining checks with preserved evidence.</summary>',
            }],
            toolBlocks: [],
            thinkingBlocks: [],
            stopReason: 'end_turn',
          };
        }
        // Return a sizeable map summary so 2 map units sum to ~6.65k tokens:
        // overflows 9900 with 3276 reserve, fits 9900 once reserve shrinks to 1980.
        return {
          textBlocks: [{
            type: 'text',
            text: `<summary>## Goal\nChunk audit.\n## Evidence\n${'Preserved map evidence fact. '.repeat(407)}</summary>`,
          }],
          toolBlocks: [],
          thinkingBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }

    const provider = new ReduceWindowShrinkProvider();
    // Create 2 map chunks (each ~10k tokens) + protected tail.
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Chunk 1 prompt.' },
      { role: 'assistant', content: [{ type: 'text', text: 'First chunk findings line.\n'.repeat(1_300) }] },
      { role: 'user', content: 'Chunk 2 prompt.' },
      { role: 'assistant', content: [{ type: 'text', text: 'Second chunk findings line.\n'.repeat(1_300) }] },
      { role: 'user', content: 'Tail turn.' },
      { role: 'assistant', content: [{ type: 'text', text: 'Tail answer.' }] },
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      16_384,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(provider.reduceCaps.length).toBeGreaterThanOrEqual(2);
    expect(provider.reduceCaps[provider.reduceCaps.length - 1]!).toBeLessThan(provider.reduceCaps[0]!);
  });

  it('bisects an old compaction-checkpoint when server overflow dynamically narrows the window (32768 -> 8192) and preserves both head and tail markers', async () => {
    class NarrowingCheckpointProvider extends KodaXBaseProvider {
      readonly name = 'narrowing-checkpoint-provider';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'narrowing-checkpoint',
        apiKeyEnv: 'UNUSED',
        supportsThinking: false,
        replayReasoningContent: false,
        contextWindow: 32_768,
        maxOutputTokens: 16_000,
      };
      readonly mapPrompts: string[] = [];
      async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
        _reasoning?: boolean | KodaXReasoningRequest,
        options?: KodaXProviderStreamOptions,
      ): Promise<KodaXStreamResult> {
        const prompt = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        const input = estimateTokens(messages) + countTokens(system) + countTokens(JSON.stringify(tools));
        const maxOut = this.getEffectiveMaxOutputTokens(undefined, options?.maxOutputTokensOverride);
        if (input + maxOut > 8_192) {
          throw new KodaXContextOverflowError(
            { contextWindow: 8_192, inputTokens: input, inputTokensKind: 'exact' },
            this.name,
          );
        }
        if (!prompt.includes('<compaction-part')) {
          this.mapPrompts.push(prompt);
        }
        return {
          textBlocks: [{
            type: 'text',
            text: '<summary>## Goal\nPreserve full checkpoint history.\n## Progress\n### Completed\n- [x] Summarized checkpoint slice safely.\n## Next Steps\n1. Continue work.</summary>',
          }],
          toolBlocks: [],
          thinkingBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }

    const provider = new NarrowingCheckpointProvider();
    // Old checkpoint fits local 32768 window (~9k tokens), but overflows once server narrows window to 8192.
    const checkpointBody = [
      'CHECKPOINT_HEAD_MARKER',
      ...Array.from({ length: 700 }, (_, i) => `- Preserved record ${i}: keep invariant-${i} intact.`),
      'CHECKPOINT_TAIL_MARKER',
    ].join('\n');
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        _synthetic: true,
        _source: 'compaction-checkpoint',
        content: `${COMPACTION_SUMMARY_PREFIX}${checkpointBody}`,
      },
      { role: 'user', content: 'Audit older module A.' },
      { role: 'assistant', content: [{ type: 'text', text: 'Completed audit of module A.' }] },
      { role: 'user', content: 'Recent protected turn: ' + 'recent details '.repeat(2_000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Working on recent details.' }] },
    ];

    const result = await compact(
      messages,
      { enabled: true, triggerPercent: 50 },
      provider,
      32_768,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      0,
    );
    expect(result.compacted).toBe(true);
    expect(result.report?.strategy).toBe('map_reduce');
    expect(provider.mapPrompts.length).toBeGreaterThanOrEqual(2);
    expect(provider.mapPrompts.some(p => p.includes('CHECKPOINT_HEAD_MARKER'))).toBe(true);
    expect(provider.mapPrompts.some(p => p.includes('CHECKPOINT_TAIL_MARKER'))).toBe(true);
  });
});
