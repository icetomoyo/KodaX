import { describe, expect, it } from 'vitest';
import type { KodaXTokenUsage } from '@kodax-ai/llm';

import {
  MIN_SUGGESTION_CACHE_HIT_RATE,
  NEXT_STEP_SUGGESTION_PROMPT,
  SUGGESTION_BACKOFF_AFTER_IGNORED,
  SUGGESTION_BACKOFF_INTERVAL,
  createSuggestionBackoffTracker,
  isSuggestionAccepted,
  isSuggestionCacheHitSufficient,
  sanitizeNextStepSuggestion,
} from './next-step-suggestion.js';

describe('next-step-suggestion', () => {
  it('keeps prompt ADR-033 clean (no version markers)', () => {
    expect(NEXT_STEP_SUGGESTION_PROMPT).not.toMatch(/FEATURE_\d+|v0\.\d+/);
    expect(NEXT_STEP_SUGGESTION_PROMPT.length).toBeGreaterThan(40);
  });

  it('sanitizes suggestion text and rejects empty or NONE replies', () => {
    expect(sanitizeNextStepSuggestion('下一步：把关卡做成可编辑的 JSON')).toBe('把关卡做成可编辑的 JSON');
    expect(sanitizeNextStepSuggestion('"Add unit tests for clock drift"')).toBe('Add unit tests for clock drift');
    expect(sanitizeNextStepSuggestion('<think>hmm</think>\n- Suggestion: Run the E2E suite\nMore details')).toBe('Run the E2E suite');
    expect(sanitizeNextStepSuggestion('NONE')).toBeUndefined();
    expect(sanitizeNextStepSuggestion('None.')).toBeUndefined();
    expect(sanitizeNextStepSuggestion('无')).toBeUndefined();
    expect(sanitizeNextStepSuggestion('   ""   ')).toBeUndefined();
    expect(sanitizeNextStepSuggestion('Safe\u0007\u202EStep\x1b[32m')).toBe('SafeStep');
  });

  it('evaluates prompt cache hit sufficiency from cachedReadTokens and cachedWriteTokens', () => {
    expect(isSuggestionCacheHitSufficient(undefined)).toBe(false);
    expect(isSuggestionCacheHitSufficient({ inputTokens: 10_000, outputTokens: 100, totalTokens: 10_100 })).toBe(false);
    expect(isSuggestionCacheHitSufficient({
      inputTokens: 10_000, outputTokens: 100, totalTokens: 10_100, cachedReadTokens: 2_000,
    })).toBe(false);
    expect(isSuggestionCacheHitSufficient({
      inputTokens: 10_000, outputTokens: 100, totalTokens: 10_100, cachedReadTokens: 10_000 * MIN_SUGGESTION_CACHE_HIT_RATE,
    })).toBe(true);
    // Turn 1 fresh cache write covers the prefix for the immediate follow-up suggestion.
    const firstTurnWrite: KodaXTokenUsage = {
      inputTokens: 10_000, outputTokens: 200, totalTokens: 10_200, cachedReadTokens: 0, cachedWriteTokens: 9_000,
    };
    expect(isSuggestionCacheHitSufficient(firstTurnWrite)).toBe(true);
  });

  it('detects accepted vs ignored suggestions', () => {
    expect(isSuggestionAccepted('Add unit tests for auth', 'Add unit tests for auth')).toBe(true);
    expect(isSuggestionAccepted('把关卡做成可编辑的 JSON', '把关卡做成可编辑的 JSON 并加校验')).toBe(true);
    expect(isSuggestionAccepted('Add unit tests for auth', 'Refactor the database layer')).toBe(false);
  });

  it('backs off after consecutive ignored suggestions and resets on acceptance', () => {
    const tracker = createSuggestionBackoffTracker();
    const sid = 's1';

    for (let i = 0; i < SUGGESTION_BACKOFF_AFTER_IGNORED; i += 1) {
      expect(tracker.shouldGenerate(sid)).toBe(true);
      tracker.set(sid, { text: `Step ${i}`, runId: `r${i}` });
      tracker.onUserInput(sid, `Something unrelated ${i}`);
      expect(tracker.get(sid)).toBeUndefined();
    }

    // Now in backoff: skips (INTERVAL - 1) eligible runs, generates on the INTERVAL-th.
    const outcomes: boolean[] = [];
    for (let i = 0; i < SUGGESTION_BACKOFF_INTERVAL * 2; i += 1) {
      outcomes.push(tracker.shouldGenerate(sid));
    }
    expect(outcomes.filter(Boolean).length).toBe(2);
    expect(outcomes[SUGGESTION_BACKOFF_INTERVAL - 1]).toBe(true);

    // Accepting one suggestion resets backoff immediately.
    tracker.set(sid, { text: 'Run integration tests', runId: 'r-accept' });
    tracker.onUserInput(sid, 'Run integration tests');
    expect(tracker.shouldGenerate(sid)).toBe(true);
    expect(tracker.shouldGenerate(sid)).toBe(true);
  });
});
