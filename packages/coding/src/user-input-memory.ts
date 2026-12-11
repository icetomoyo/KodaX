import { staticText } from './prompts/static-text.js';
import { ContextCapacityError, countTokens, estimateTokens, exceedsContextCapacity } from '@kodax-ai/agent';
import { withProviderRequestCredential, resolveDefaultSideQueryReasoning } from '@kodax-ai/llm';
import type { KodaXBaseProvider, KodaXTokenUsage } from '@kodax-ai/llm';
import { applyAccountingDelta } from './goal/state.js';
import type { GoalRuntimeBinding } from './goal/runtime-wiring.js';

export class UserInputMemoryBudgetError extends Error {
  constructor() { super('Goal token budget exhausted during user context preparation.'); this.name = 'UserInputMemoryBudgetError'; }
}

export const USER_INPUT_MEMORY_SYSTEM = staticText("user-input-memory.system");

function parseRetainedQuotesJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  const unwrapped = fenceMatch ? fenceMatch[1]!.trim() : trimmed;
  try {
    return JSON.parse(unwrapped);
  } catch (primaryError) {
    const start = unwrapped.indexOf('[');
    const end = unwrapped.lastIndexOf(']');
    if (start >= 0 && end > start) {
      return JSON.parse(unwrapped.slice(start, end + 1));
    }
    throw primaryError;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolve a model-returned quote back to an exact verbatim substring of `chunk`,
 * tolerating CRLF/LF differences and minor internal whitespace normalization
 * without altering the source requirement text.
 */
function resolveVerbatimQuote(chunk: string, quote: string): string | undefined {
  if (!quote.trim()) return undefined;
  if (chunk.includes(quote)) return quote;
  const trimmed = quote.trim();
  if (trimmed !== quote && chunk.includes(trimmed)) return trimmed;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const pattern = tokens.map(escapeRegExp).join('\\s+');
  const match = new RegExp(pattern).exec(chunk);
  return match?.[0];
}

const RETAIN_RETRY_FEEDBACK =
  'Your previous output could not be validated as a JSON array of exact verbatim substrings. '
  + 'Return ONLY a raw JSON array of exact verbatim quotes copied directly from the input text, with no markdown fences or extra commentary.';

/** Append-only, verbatim memory. A small window cannot justify silently dropping an obligation. */
export async function retainUserInput(
  original: string,
  contextWindow: number,
  generate: (chunk: string, retryFeedback?: string) => Promise<string>,
): Promise<string[]> {
  const retained: string[] = [];
  const chunkBudget = Math.max(128, Math.floor(contextWindow / 4));
  let offset = 0;
  while (offset < original.length) {
    let high = original.length - offset;
    let low = 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (countTokens(original.slice(offset, offset + mid)) <= chunkBudget) low = mid;
      else high = mid - 1;
    }
    let end = offset + low;
    // Prefer whole lines, while still making progress on unbroken Unicode text.
    const newline = original.lastIndexOf('\n', end - 1);
    if (end < original.length && newline >= offset + low / 2) end = newline + 1;
    if (end < original.length && /[\uD800-\uDBFF]/u.test(original[end - 1]!)) end -= 1;
    const chunk = original.slice(offset, end);

    let validatedQuotes: string[] | undefined;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const raw = await generate(chunk, attempt === 0 ? undefined : RETAIN_RETRY_FEEDBACK);
      let quotes: unknown;
      try {
        quotes = parseRetainedQuotesJson(raw);
      } catch (cause) {
        lastError = new Error('User input memory must be a JSON array.', { cause });
        continue;
      }
      if (!Array.isArray(quotes)) {
        lastError = new Error('User input memory must be a JSON array.');
        continue;
      }
      const resolved: string[] = [];
      let allValid = true;
      for (const quote of quotes) {
        if (typeof quote !== 'string') {
          allValid = false;
          break;
        }
        const verbatim = resolveVerbatimQuote(chunk, quote);
        if (verbatim === undefined) {
          allValid = false;
          break;
        }
        resolved.push(verbatim);
      }
      if (!allValid) {
        lastError = new Error('User input memory must contain only verbatim quotations.');
        continue;
      }
      validatedQuotes = resolved;
      break;
    }
    if (validatedQuotes === undefined) {
      throw lastError ?? new Error('User input memory must contain only verbatim quotations.');
    }
    for (const quote of validatedQuotes) if (!retained.includes(quote)) retained.push(quote);
    if (countTokens(JSON.stringify(retained)) > chunkBudget) {
      throw new Error('Retained user constraints exceed working memory capacity');
    }
    offset = end;
  }
  return retained;
}

export async function prepareUserInputMemory(input: {
  original: string; contextWindow: number; provider: Pick<KodaXBaseProvider, 'name' | 'stream' | 'getReasoningProfile'>; model?: string;
  signal?: AbortSignal; timeoutMs?: number; onUsage?: (usage: KodaXTokenUsage) => void;
  goalRuntime?: Pick<GoalRuntimeBinding, 'refresh' | 'lifecycleCtx'>;
}): Promise<string[]> {
  return retainUserInput(input.original, input.contextWindow, async (chunk, retryFeedback) => {
    input.signal?.throwIfAborted();
    await input.goalRuntime?.refresh?.();
    if (input.goalRuntime?.lifecycleCtx.getGoal()?.status === 'budget_limited') throw new UserInputMemoryBudgetError();
    const systemPrompt = retryFeedback
      ? `${USER_INPUT_MEMORY_SYSTEM}\n\n${retryFeedback}`
      : USER_INPUT_MEMORY_SYSTEM;
    const budget = { contextWindow: input.contextWindow,
      currentTokens: estimateTokens([{ role: 'user', content: chunk }]) + countTokens(systemPrompt),
      reservedResponseTokens: Math.max(128, Math.floor(input.contextWindow / 4)) };
    if (exceedsContextCapacity(budget)) throw new ContextCapacityError(budget, 'User constraint extraction', 'input_retention_failed');
    const signals = [input.signal, input.timeoutMs ? AbortSignal.timeout(input.timeoutMs) : undefined]
      .filter((signal): signal is AbortSignal => signal !== undefined);
    const result = await withProviderRequestCredential(input.provider, 'compaction',
      signals.length ? AbortSignal.any(signals) : undefined, signal =>
      input.provider.stream([{ role: 'user', content: chunk }], [], systemPrompt,
        resolveDefaultSideQueryReasoning(input.provider.getReasoningProfile?.(input.model)) ?? false, {
          ...(input.model ? { modelOverride: input.model } : {}),
          maxOutputTokensOverride: budget.reservedResponseTokens, singleAttempt: true,
        }, signal));
    if (result.usage) input.onUsage?.(result.usage);
    const goalContext = input.goalRuntime?.lifecycleCtx;
    if (goalContext && result.usage && goalContext.getPermissionMode?.() !== 'plan') {
      await input.goalRuntime?.refresh?.();
      const goal = goalContext.getGoal();
      if (goal?.status === 'active') {
        const accounting = applyAccountingDelta(goal, result.usage, 0);
        if (accounting.nextState !== goal) await goalContext.persistEvent(accounting.nextState,
          accounting.budgetLimited ? 'budget_limited' : 'updated');
        if (accounting.budgetLimited) throw new UserInputMemoryBudgetError();
      }
    }
    if (result.toolBlocks.length || result.stopReason === 'max_tokens') throw new Error('Incomplete user input memory response.');
    return result.textBlocks.map(block => block.text).join('');
  });
}
