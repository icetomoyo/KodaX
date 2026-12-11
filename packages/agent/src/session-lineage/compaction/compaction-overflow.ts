import type { KodaXBaseProvider, KodaXMessage } from '@kodax-ai/llm';
import { KodaXContextOverflowError } from '@kodax-ai/llm';
import { ContextCapacityError, exceedsContextCapacity } from '../../context-capacity.js';
import { countTokens } from '../../tokenizer.js';
import { preserveToolResultRecovery } from './result-extractors.js';
import { resolveSummaryBudget } from './summary-generator.js';

export const MAX_MAP_CHUNK_OVERFLOW_RETRIES = 6;
export const OVERFLOW_SHRINK_FACTOR = 0.65;
export const OVERFLOW_TIGHT_SUMMARY_OUTPUT_TOKENS = 4_096;
export const MAX_LOCAL_SINGLE_MESSAGE_SPLITS = 32;

const MIN_SPLITTABLE_TEXT_CHARS = 2_000;

export interface SummaryBudgetState {
  contextWindow: number;
  reservedOutput: number;
}

function splitTextInHalf(text: string): [string, string] | undefined {
  if (text.length < MIN_SPLITTABLE_TEXT_CHARS) return undefined;
  const mid = Math.floor(text.length / 2);
  const newline = text.lastIndexOf('\n', mid);
  let cut = newline >= Math.floor(text.length / 4) ? newline + 1 : mid;
  if (cut > 0 && cut < text.length && /[\uD800-\uDBFF]/u.test(text[cut - 1]!)) {
    cut -= 1;
  }
  if (cut <= 0 || cut >= text.length) return undefined;
  return [text.slice(0, cut), text.slice(cut)];
}

/**
 * Split an oversized single text message into two halves for map-reduce
 * summarization. Supports both plain-string messages and Runner's block-array
 * text messages (`[{ type: 'text', text }]`), while leaving tool_use,
 * tool_result, and multimodal messages intact.
 */
export function splitOversizedSingleMessage(
  message: KodaXMessage,
): [KodaXMessage, KodaXMessage] | undefined {
  if (typeof message.content === 'string') {
    const halves = splitTextInHalf(message.content);
    if (!halves) return undefined;
    return [
      { ...message, content: halves[0] },
      { ...message, content: halves[1] },
    ];
  }
  if (!Array.isArray(message.content)) return undefined;
  const hasNonSplittableBlock = message.content.some(
    (block) => block.type !== 'text' && block.type !== 'thinking',
  );
  if (hasNonSplittableBlock) return undefined;
  const thinkingBlocks = message.content.filter((block) => block.type === 'thinking');
  const textBlocks = message.content.filter((block) => block.type === 'text');
  if (textBlocks.length === 0) return undefined;
  const combinedText = textBlocks.map((block) => block.text).join('\n');
  const halves = splitTextInHalf(combinedText);
  if (!halves) return undefined;
  return [
    { ...message, content: [...thinkingBlocks, { type: 'text', text: halves[0] }] },
    { ...message, content: [{ type: 'text', text: halves[1] }] },
  ];
}

export function isCompactionCheckpointMessage(
  message: KodaXMessage,
  summaryPrefix: string,
): boolean {
  if (message._source === 'compaction-checkpoint' || message._source === 'compaction-previous-summary') {
    return true;
  }
  if (typeof message.content === 'string') {
    return message.content.startsWith(summaryPrefix);
  }
  if (Array.isArray(message.content) && message.content[0]?.type === 'text') {
    return message.content[0].text.startsWith(summaryPrefix);
  }
  return false;
}

/**
 * Tighten both effective window and reserved summary output when the provider
 * reports a smaller physical context window on overflow. Shared by map & reduce.
 */
export function tightenSummaryBudgetFromOverflow(
  state: SummaryBudgetState,
  error: KodaXContextOverflowError,
  provider: KodaXBaseProvider,
  modelOverride?: string,
): void {
  const reportedWindow = error.capacity.contextWindow;
  if (typeof reportedWindow !== 'number' || !Number.isFinite(reportedWindow) || reportedWindow <= 0) {
    return;
  }
  const nextWindow = Math.min(state.contextWindow, Math.floor(reportedWindow));
  if (nextWindow >= state.contextWindow) return;
  state.contextWindow = nextWindow;
  const recomputed = resolveSummaryBudget(provider, modelOverride, nextWindow).reservedResponseTokens;
  const quarterWindowCap = Math.max(256, Math.floor(nextWindow / 4));
  state.reservedOutput = Math.min(state.reservedOutput, recomputed, quarterWindowCap);
}

export function createCapacitySafeSummaryBlock(messages: KodaXMessage[]): KodaXMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type !== 'tool_result') return block;
        const placeholder = `[Compacted oversized tool result for summary: ${countTokens(
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
        )} tokens]`;
        return {
          ...block,
          content: preserveToolResultRecovery(block.content, placeholder, block.metadata),
        };
      }),
    };
  });
}

export interface MapChunkSelection {
  readonly kind: 'selected';
  readonly chunkEnd: number;
  readonly chunk: KodaXMessage[];
  readonly useCapacitySafeBlock: boolean;
}

export interface MapChunkSplit {
  readonly kind: 'split';
  readonly remaining: KodaXMessage[];
}

export function selectMapSummaryChunk(input: {
  remaining: KodaXMessage[];
  blocks: readonly { readonly start: number; readonly end: number }[];
  forcedBlockLimit: number | undefined;
  useCapacitySafeBlock: boolean;
  chunkScale: number;
  attemptReservedOutput: number;
  budgetState: SummaryBudgetState;
  localSplitCount: number;
  allowCheckpointSplit?: boolean;
  summaryPrefix: string;
  findChunkEnd: (scaledWindow: number, reservedOutput: number) => number;
  countChunkTokens: (chunk: KodaXMessage[]) => number;
}): MapChunkSelection | MapChunkSplit {
  if (input.forcedBlockLimit !== undefined) {
    const clampedBlocks = Math.max(1, Math.min(input.blocks.length, input.forcedBlockLimit));
    const chunkEnd = input.blocks[clampedBlocks - 1]!.end + 1;
    const rawChunk = input.remaining.slice(0, chunkEnd);
    return {
      kind: 'selected',
      chunkEnd,
      chunk: input.useCapacitySafeBlock ? createCapacitySafeSummaryBlock(rawChunk) : rawChunk,
      useCapacitySafeBlock: input.useCapacitySafeBlock,
    };
  }
  try {
    const scaledWindow = Math.min(
      input.budgetState.contextWindow,
      Math.max(
        input.attemptReservedOutput + 512,
        Math.floor(input.budgetState.contextWindow * input.chunkScale),
      ),
    );
    const chunkEnd = input.findChunkEnd(scaledWindow, input.attemptReservedOutput);
    return {
      kind: 'selected',
      chunkEnd,
      chunk: input.remaining.slice(0, chunkEnd),
      useCapacitySafeBlock: input.useCapacitySafeBlock,
    };
  } catch (error) {
    if (!(error instanceof ContextCapacityError)) throw error;
    const chunkEnd = input.blocks[0]!.end + 1;
    const chunk = createCapacitySafeSummaryBlock(input.remaining.slice(0, chunkEnd));
    const stillOver = exceedsContextCapacity({
      contextWindow: input.budgetState.contextWindow,
      currentTokens: input.countChunkTokens(chunk),
      reservedResponseTokens: input.attemptReservedOutput,
    });
    if (!stillOver) {
      return { kind: 'selected', chunkEnd, chunk, useCapacitySafeBlock: true };
    }
    const canSplit = chunk.length === 1
      && (input.allowCheckpointSplit === true || !isCompactionCheckpointMessage(chunk[0]!, input.summaryPrefix))
      && input.localSplitCount < MAX_LOCAL_SINGLE_MESSAGE_SPLITS;
    const split = canSplit ? splitOversizedSingleMessage(chunk[0]!) : undefined;
    if (!split) throw error;
    return {
      kind: 'split',
      remaining: [split[0], split[1], ...input.remaining.slice(chunkEnd)],
    };
  }
}

export interface MapOverflowRecoveryState {
  remaining: KodaXMessage[];
  forcedBlockLimit: number | undefined;
  chunkScale: number;
  useCapacitySafeBlock: boolean;
  attemptReservedOutput: number;
}

/**
 * Deterministic ordered recovery ladder after a server context-overflow error
 * on a map chunk:
 *   1. resizeWindow (server reported smaller window)
 *   2. shrinkBlocks (multi-block chunk -> 0.65x blocks)
 *   3. stripToolResults (replace oversized tool_result bodies)
 *   4. tightenOutput (lower summary output reserve)
 *   5. splitSingleMessage (bisect a single oversized text message/checkpoint)
 *
 * Returns `true` when state advanced and the caller should retry; `false` when
 * no further recovery rung applies.
 */
export function advanceMapOverflowRecovery(input: {
  state: MapOverflowRecoveryState;
  budgetState: SummaryBudgetState;
  error: KodaXContextOverflowError;
  provider: KodaXBaseProvider;
  modelOverride?: string;
  chunk: KodaXMessage[];
  chunkEnd: number;
  chunkBlockCount: number;
}): boolean {
  const { state, budgetState } = input;
  const previousWindow = budgetState.contextWindow;
  tightenSummaryBudgetFromOverflow(budgetState, input.error, input.provider, input.modelOverride);
  state.attemptReservedOutput = Math.min(state.attemptReservedOutput, budgetState.reservedOutput);

  if (budgetState.contextWindow < previousWindow) {
    state.forcedBlockLimit = undefined;
    state.chunkScale = 1.0;
    return true;
  }
  if (input.chunkBlockCount > 1) {
    state.forcedBlockLimit = Math.max(
      1,
      Math.min(input.chunkBlockCount - 1, Math.floor(input.chunkBlockCount * OVERFLOW_SHRINK_FACTOR)),
    );
    state.chunkScale = Math.max(0.2, state.chunkScale * OVERFLOW_SHRINK_FACTOR);
    return true;
  }
  const tighterOutput = Math.min(
    OVERFLOW_TIGHT_SUMMARY_OUTPUT_TOKENS,
    Math.max(256, Math.floor(budgetState.contextWindow / 4)),
  );
  if (!state.useCapacitySafeBlock) {
    state.useCapacitySafeBlock = true;
    state.forcedBlockLimit = 1;
    state.attemptReservedOutput = Math.min(state.attemptReservedOutput, tighterOutput);
    return true;
  }
  if (state.attemptReservedOutput > tighterOutput) {
    state.attemptReservedOutput = tighterOutput;
    state.forcedBlockLimit = 1;
    return true;
  }
  // Unlike local pre-flight checks (which fail fast on locally-impossible
  // checkpoints), server-overflow recovery intentionally permits bisecting
  // a single message so dense-tokenizer checkpoints still recover via map_reduce.
  const split = input.chunk.length === 1 ? splitOversizedSingleMessage(input.chunk[0]!) : undefined;
  if (split) {
    state.remaining = [split[0], split[1], ...state.remaining.slice(input.chunkEnd)];
    state.forcedBlockLimit = undefined;
    state.useCapacitySafeBlock = false;
    return true;
  }
  return false;
}

export async function reduceSummaryGroup(input: {
  units: readonly string[];
  start: number;
  initialEnd: number;
  budgetState: SummaryBudgetState;
  initialReservedOutput: number;
  provider: KodaXBaseProvider;
  modelOverride?: string;
  asParts: (summaries: readonly string[]) => KodaXMessage[];
  summarize: (messages: KodaXMessage[], previousSummary?: string, maxOutputTokensCap?: number) => Promise<string>;
  assertUsableSummary: (summary: string) => void;
}): Promise<{ readonly reduced: string; readonly end: number }> {
  let end = input.initialEnd;
  let reduceReservedOutput = input.budgetState.reservedOutput;
  for (let attempt = 0; attempt <= MAX_MAP_CHUNK_OVERFLOW_RETRIES; attempt += 1) {
    const group = input.units.slice(input.start, end);
    const sentCap = Math.min(reduceReservedOutput, input.budgetState.reservedOutput);
    try {
      const candidate = await input.summarize(
        input.asParts(group),
        undefined,
        sentCap < input.initialReservedOutput ? sentCap : undefined,
      );
      input.assertUsableSummary(candidate);
      if (countTokens(candidate) >= group.reduce((total, unit) => total + countTokens(unit), 0)) {
        throw new Error('Compaction summary reduction made no token progress');
      }
      return { reduced: candidate, end };
    } catch (error) {
      if (!(error instanceof KodaXContextOverflowError) || attempt >= MAX_MAP_CHUNK_OVERFLOW_RETRIES) {
        throw error;
      }
      tightenSummaryBudgetFromOverflow(input.budgetState, error, input.provider, input.modelOverride);
      const nextCap = Math.min(reduceReservedOutput, input.budgetState.reservedOutput);
      if (end - input.start > 2) {
        reduceReservedOutput = nextCap;
        end = input.start + Math.max(2, Math.floor((end - input.start) / 2));
        continue;
      }
      if (nextCap < sentCap) {
        reduceReservedOutput = nextCap;
        continue;
      }
      const tighterOutput = Math.min(
        OVERFLOW_TIGHT_SUMMARY_OUTPUT_TOKENS,
        Math.max(256, Math.floor(input.budgetState.contextWindow / 4)),
      );
      if (nextCap > tighterOutput) {
        reduceReservedOutput = tighterOutput;
        continue;
      }
      throw error;
    }
  }
  throw new Error('Compaction summary reduction failed');
}
