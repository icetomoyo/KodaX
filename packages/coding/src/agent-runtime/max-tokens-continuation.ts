/**
 * L5 max_tokens continuation — CAP-074
 *
 * Capability inventory: docs/features/v0.7.29-capability-inventory.md#cap-074-l5-max_tokens-continuation
 *
 * Class 1 (substrate). Per-turn epilogue gate that fires when the
 * model was producing pure text (no tool_use blocks) and the provider
 * stream stopped with `stopReason === 'max_tokens'`. The model got
 * cut mid-thought; we synthesize a "resume directly" user message and
 * loop back so the model can continue.
 *
 * Skipped when `result.toolBlocks.length > 0`: the tool-execution /
 * incomplete-tool-retry path already handles those blocks — complete
 * calls execute, while a truncated or salvaged-mutating call is routed
 * into the bounded retry (ADR-045) rather than executed. Either way the
 * max_tokens text nudge is not needed for that path.
 *
 * Capped at `KODAX_MAX_MAXTOKENS_RETRIES = 3` consecutive retries to
 * prevent runaway loops; on retry exhaustion fires `events.onRetry`
 * with the canonical `"max_tokens truncation limit reached (N/3)"`
 * message and ends the run with the partial answer.
 *
 * Time-ordering constraint: AFTER assistant push to history;
 * BEFORE managed-protocol auto-continue (CAP-075) and the tool-blocks
 * empty branch.
 *
 * Migration history: extracted from `agent.ts:976-996` — pre-FEATURE_100
 * baseline — during FEATURE_100 P3.5a. The `let maxTokensRetryCount`
 * counter is folded into the helper's input/output round-trip.
 */

import { classifyStopReason, type KodaXMessage, type KodaXStreamResult } from '@kodax-ai/llm';

import type { KodaXContextTokenSnapshot, KodaXEvents } from '../types.js';
import { KODAX_MAX_MAXTOKENS_RETRIES } from '../constants.js';
import { rebaseContextTokenSnapshot } from '../token-accounting.js';

export interface MaxTokensContinuationInput {
  readonly result: KodaXStreamResult;
  /** Live message buffer — mutated when continuation fires. */
  readonly messages: KodaXMessage[];
  readonly maxTokensRetryCount: number;
  readonly completedTurnTokenSnapshot: KodaXContextTokenSnapshot;
  readonly events: KodaXEvents;
}

export type MaxTokensContinuationOutcome =
  /** Gate condition not met (`stopReason !== 'max_tokens'` or tool_blocks present); caller proceeds normally. */
  | { readonly outcome: 'no_op'; readonly nextMaxTokensRetryCount: number }
  /** Synthetic continuation pushed; caller MUST `continue` the turn loop. */
  | {
      readonly outcome: 'continue';
      readonly nextMaxTokensRetryCount: number;
      readonly nextContextTokenSnapshot: KodaXContextTokenSnapshot;
    }
  /** Retry cap exhausted; the caller must retain the partial answer. */
  | { readonly outcome: 'exhausted'; readonly nextMaxTokensRetryCount: number };

export function outputContinuationPrompt(): KodaXMessage {
  return {
    role: 'user',
    _synthetic: true,
    content: [{
      type: 'text',
      text: 'Output token limit hit. Resume directly — no apology, no recap of what you were doing. '
        + 'Pick up mid-thought if that is where the cut happened. '
        + 'Break remaining work into smaller pieces.',
    }],
  };
}

export function notifyOutputLimit(events: KodaXEvents | undefined, attempt: number, exhausted: boolean): void {
  const max = KODAX_MAX_MAXTOKENS_RETRIES;
  events?.onRetry?.(
    exhausted ? `max_tokens truncation limit reached (${attempt}/${max})` : 'output token limit hit, continuing…',
    attempt, max, { outputLimitCode: exhausted ? 'output_limit_exhausted' : 'output_limit_continuing' },
  );
}

/**
 * CAP-074: max-tokens continuation gate. Mutates `messages` only on
 * the `continue` branch. Returns the next-turn counter and (when
 * applicable) the rebased token snapshot.
 */
export function maybeContinueAfterMaxTokens(
  input: MaxTokensContinuationInput,
): MaxTokensContinuationOutcome {
  const { result, messages, maxTokensRetryCount, completedTurnTokenSnapshot, events } = input;

  if (classifyStopReason(result.stopReason) !== 'truncated' || result.toolBlocks.length !== 0) {
    return { outcome: 'no_op', nextMaxTokensRetryCount: 0 };
  }

  const nextCount = maxTokensRetryCount + 1;
  if (nextCount <= KODAX_MAX_MAXTOKENS_RETRIES) {
    notifyOutputLimit(events, nextCount, false);
    messages.push(outputContinuationPrompt());
    const nextContextTokenSnapshot = rebaseContextTokenSnapshot(messages, completedTurnTokenSnapshot);
    return {
      outcome: 'continue',
      nextMaxTokensRetryCount: nextCount,
      nextContextTokenSnapshot,
    };
  }

  notifyOutputLimit(events, maxTokensRetryCount, true);
  return { outcome: 'exhausted', nextMaxTokensRetryCount: nextCount };
}
