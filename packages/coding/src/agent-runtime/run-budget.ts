/**
 * Run-level budget helpers (`budget.maxTokens` and `budget.wrapUpOnLastIter`).
 * Shared by the direct substrate loop and the managed AMA runner so both paths
 * enforce identical cumulative token accounting and final-turn wrap-up copy.
 */

import type { KodaXEphemeralSuffix, KodaXTokenUsage } from '@kodax-ai/llm';

/**
 * Ephemeral instruction injected on the final iteration when
 * `budget.wrapUpOnLastIter === true` after at least one prior tool turn.
 */
export const WRAP_UP_ON_LAST_ITER_INSTRUCTION =
  '[Iteration budget reached] This is your final turn and tools have been disabled. '
  + 'Do not attempt to call any tools. Immediately provide your complete, concise final answer '
  + 'synthesized from the evidence gathered so far, noting any remaining gaps if applicable.';

export const WRAP_UP_ON_LAST_ITER_SUFFIX: KodaXEphemeralSuffix = {
  content: WRAP_UP_ON_LAST_ITER_INSTRUCTION,
};

/**
 * Computes the token cost (`inputTokens + outputTokens`) of one provider call
 * toward `RunBudget.maxTokens`. Non-finite or negative values clamp to 0.
 */
export function runBudgetTokenDelta(usage: KodaXTokenUsage | undefined): number {
  if (!usage) return 0;
  const input = Number.isFinite(usage.inputTokens) && usage.inputTokens > 0 ? usage.inputTokens : 0;
  const output = Number.isFinite(usage.outputTokens) && usage.outputTokens > 0 ? usage.outputTokens : 0;
  return input + output;
}

export interface RunTokenBudgetTracker {
  readonly maxTokens: number;
  readonly recordUsage: (usage: KodaXTokenUsage) => void;
  readonly isExhausted: () => boolean;
  readonly tokensUsed: () => number;
}

/**
 * Tracks cumulative `inputTokens + outputTokens` for a single Run (including
 * descendant child agent calls reported through `runTokenUsageSink`) and
 * optionally forwards every usage sample to an outer parent Run's sink.
 */
export function createRunTokenBudgetTracker(
  maxTokens: number,
  parentSink?: (usage: KodaXTokenUsage) => void,
): RunTokenBudgetTracker {
  let used = 0;
  return {
    maxTokens,
    recordUsage: (usage) => {
      if (!usage) return;
      used += runBudgetTokenDelta(usage);
      parentSink?.(usage);
    },
    isExhausted: () => used >= maxTokens,
    tokensUsed: () => used,
  };
}
