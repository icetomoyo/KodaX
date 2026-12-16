import { describe, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider,
  KodaXProviderError,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';
import {
  COMPACT_CIRCUIT_BREAKER_LIMIT,
  isPermanentCompactionError,
  tryIntelligentCompact,
} from './compaction-orchestration.js';

class FailingProvider extends KodaXBaseProvider {
  readonly name = 'failing-compaction';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'FAILING_KEY',
    model: 'failing-model',
    supportsThinking: false,
    contextWindow: 100_000,
  };
  public calls = 0;

  constructor(private readonly err: Error) {
    super();
  }

  async stream(): Promise<KodaXStreamResult> {
    this.calls += 1;
    throw this.err;
  }
}

describe('P1-3 compaction-orchestration permanent error circuit breaker', () => {
  it('classifies 401/402/403 HTTP errors and provider quota errors as permanent', () => {
    expect(isPermanentCompactionError(new KodaXProviderError('Unauthorized', 'p', { httpStatus: 401 }))).toBe(true);
    expect(isPermanentCompactionError(new KodaXProviderError('Payment Required', 'p', { httpStatus: 402 }))).toBe(true);
    expect(isPermanentCompactionError(new KodaXProviderError('Forbidden', 'p', { httpStatus: 403 }))).toBe(true);
    expect(isPermanentCompactionError(Object.assign(new Error('quota'), { status: 402 }))).toBe(true);
    expect(isPermanentCompactionError(new Error('insufficient_quota: billing balance exhausted'))).toBe(true);
    expect(isPermanentCompactionError(new KodaXProviderError('Temporary 503', 'p', { httpStatus: 503 }))).toBe(false);
    expect(isPermanentCompactionError(new Error('network timeout'))).toBe(false);
  });

  it('trips the compaction circuit breaker immediately on 401/402/403 instead of burning 3 retries', async () => {
    const provider = new FailingProvider(
      new KodaXProviderError('API key rejected', 'test', { httpStatus: 401, retryable: false }),
    );
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i}: ${'x'.repeat(2_000)}`,
    }));

    const first = await tryIntelligentCompact({
      messages,
      systemPrompt: '',
      needsCompact: true,
      compactConsecutiveFailures: 0,
      compactionConfig: { enabled: true, triggerPercent: 75 },
      provider,
      contextWindow: 100_000,
      currentTokens: 80_000,
      events: {},
    });

    expect(provider.calls).toBe(1);
    expect(first.didCompactMessages).toBe(false);
    expect(first.nextCompactConsecutiveFailures).toBe(COMPACT_CIRCUIT_BREAKER_LIMIT);

    // Second invocation with updated counter must be skipped by the tripped breaker.
    const second = await tryIntelligentCompact({
      messages,
      systemPrompt: '',
      needsCompact: true,
      compactConsecutiveFailures: first.nextCompactConsecutiveFailures,
      compactionConfig: { enabled: true, triggerPercent: 75 },
      provider,
      contextWindow: 100_000,
      currentTokens: 80_000,
      events: {},
    });
    expect(provider.calls).toBe(1);
    expect(second.didCompactMessages).toBe(false);
  });

  it('increments failure count by 1 for transient errors', async () => {
    const provider = new FailingProvider(
      new KodaXProviderError('Upstream 503', 'test', { httpStatus: 503, retryable: true }),
    );
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i}: ${'x'.repeat(2_000)}`,
    }));
    const onCompactEnd = vi.fn();

    const first = await tryIntelligentCompact({
      messages,
      systemPrompt: '',
      needsCompact: true,
      compactConsecutiveFailures: 0,
      compactionConfig: { enabled: true, triggerPercent: 75 },
      provider,
      contextWindow: 100_000,
      currentTokens: 80_000,
      events: { onCompactEnd },
    });

    expect(provider.calls).toBe(1);
    expect(onCompactEnd).toHaveBeenCalledTimes(1);
    expect(first.nextCompactConsecutiveFailures).toBe(1);
  });
});
