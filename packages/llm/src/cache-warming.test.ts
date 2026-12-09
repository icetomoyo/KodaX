import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCacheCapabilities } from './providers/cache-policy.js';
import { getCostRate } from './cost-rates.js';
import { getProvider } from './providers/registry.js';
import {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY,
  CACHE_WARMING_MAX_IDLE_REFRESHES,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  cacheRefreshDelayMs,
  cacheRefreshMaxOutputTokens,
  cacheRefreshPrices,
  decideCacheWarming,
  isLocalProviderBaseUrl,
  promptCacheLifetime,
  promptCacheLifetimeMs,
  replaysWithOutputCap,
} from './cache-warming.js';
import { resolveCacheWarmingMode, runWithScopedConfig } from './run-scoped-config.js';

describe('prompt cache lifetime', () => {
  it('reads the short or long lifetime the request writes', () => {
    const capabilities = { dialect: 'anthropic' as const, shortTtl: '5m' as const, longTtl: '1h' as const };
    expect(promptCacheLifetime(capabilities, undefined, false)).toBe('5m');
    expect(promptCacheLifetime(capabilities, 'long', false)).toBe('1h');
  });

  it('has no lifetime when caching is off or the lifetime is not declared', () => {
    const capabilities = { dialect: 'anthropic' as const, shortTtl: '5m' as const };
    expect(promptCacheLifetime(capabilities, 'none', false)).toBeUndefined();
    expect(promptCacheLifetime(capabilities, 'short', true)).toBeUndefined();
    expect(promptCacheLifetime({ dialect: 'affinity' }, 'short', false)).toBeUndefined();
    expect(promptCacheLifetime(undefined, 'short', false)).toBeUndefined();
  });

  it('converts lifetimes to milliseconds', () => {
    expect(promptCacheLifetimeMs('5m')).toBe(300_000);
    expect(promptCacheLifetimeMs('1h')).toBe(3_600_000);
  });

  it('declares five minutes for the direct Anthropic API only', () => {
    expect(getProvider('anthropic').getCacheCapabilities()?.shortTtl).toBe('5m');
    expect(getProvider('zhipu-coding').getCacheCapabilities()?.shortTtl).toBeUndefined();
  });

  it('accepts a short lifetime only where the dialect has one', () => {
    expect(() => validateCacheCapabilities({ dialect: 'anthropic', shortTtl: '5m' })).not.toThrow();
    expect(() => validateCacheCapabilities({ dialect: 'openai-options', shortTtl: '5m' })).toThrow();
  });
});

describe('cache refresh timing', () => {
  it('refreshes at 90% of the lifetime', () => {
    expect(cacheRefreshDelayMs(300_000)).toBe(270_000);
  });

  it('keeps at least ten seconds before the entry expires', () => {
    expect(cacheRefreshDelayMs(60_000)).toBe(50_000);
  });

  it('does not refresh a lifetime of ten seconds or less', () => {
    expect(cacheRefreshDelayMs(10_000)).toBeUndefined();
  });
});

describe('replaying with a one-token output cap', () => {
  const provider = (capability: string, profile?: Record<string, string>) => ({
    getReasoningCapability: () => capability as never,
    getReasoningProfile: () => profile as never,
  });

  it('is safe for adaptive thinking and for requests without thinking', () => {
    expect(replaysWithOutputCap(provider('native-adaptive'), 'm', { enabled: true, mode: 'auto' } as never)).toBe(true);
    expect(replaysWithOutputCap(provider('native-budget'), 'm', false)).toBe(true);
  });

  it('is unsafe when the thinking budget comes from the output cap', () => {
    expect(replaysWithOutputCap(provider('native-budget'), 'm', true)).toBe(false);
    expect(replaysWithOutputCap(provider('none', { effortStrategy: 'provider-budget' }), 'm', true)).toBe(false);
    expect(replaysWithOutputCap(provider('none', { effortStrategy: 'none', thinkingStrategy: 'anthropic-budget' }), 'm', true)).toBe(false);
  });

  it('follows the catalog: Claude Haiku 4.5 uses a budget, Sonnet 5.5 does not', () => {
    const anthropic = getProvider('anthropic');
    expect(replaysWithOutputCap(anthropic, 'claude-haiku-4-5', true)).toBe(false);
    expect(replaysWithOutputCap(anthropic, 'claude-sonnet-5-5', true)).toBe(true);
  });
});

describe('cache refresh prices', () => {
  it('prices a refresh as a cache read plus one output token', () => {
    const rate = getCostRate('anthropic', 'claude-sonnet-4-6')!;
    const prices = cacheRefreshPrices(rate, 100_000, '5m')!;
    expect(prices.refresh).toBeCloseTo(100_000 * 0.3 / 1e6 + 15 / 1e6, 9);
    expect(prices.loss).toBeCloseTo(100_000 * (3.75 - 0.3) / 1e6, 9);
  });

  it('uses the write price of the lifetime the entry has', () => {
    const rate = getCostRate('anthropic', 'claude-sonnet-4-6')!;
    expect(cacheRefreshPrices(rate, 100_000, '1h')!.loss).toBeCloseTo(100_000 * (6 - 0.3) / 1e6, 9);
  });

  it('has no prices for an empty prompt or a lifetime without a write price', () => {
    const rate = getCostRate('anthropic', 'claude-sonnet-4-6')!;
    expect(cacheRefreshPrices(rate, 0, '5m')).toBeUndefined();
    expect(cacheRefreshPrices({ inputPer1M: 1, outputPer1M: 1, cacheReadPer1M: 0.1 }, 1000, '1h')).toBeUndefined();
  });
});

describe('cache warming mode', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('defaults to warming while idle as well', () => {
    vi.stubEnv('KODAX_CACHE_WARMING', '');
    vi.stubEnv('KODAX_DISABLE_PROMPT_CACHE', '');
    expect(resolveCacheWarmingMode()).toBe('idle');
  });

  it('takes the Run setting over the environment', () => {
    vi.stubEnv('KODAX_CACHE_WARMING', 'off');
    expect(resolveCacheWarmingMode()).toBe('off');
    expect(runWithScopedConfig({ cacheWarming: 'run' }, () => resolveCacheWarmingMode())).toBe('run');
  });

  it('ignores an unknown environment value', () => {
    vi.stubEnv('KODAX_CACHE_WARMING', 'always');
    expect(resolveCacheWarmingMode()).toBe('idle');
  });

  it('is off while the prompt cache is off', () => {
    expect(runWithScopedConfig({ cacheWarming: 'idle', disablePromptCache: true }, () => resolveCacheWarmingMode())).toBe('off');
  });
});

describe('whether a refresh pays for itself', () => {
  const prices = { refresh: 0.03, loss: 0.345 };

  it('refreshes during a Run when the saving is at least five cents', () => {
    const decision = decideCacheWarming(prices, 'run');
    expect(decision.continuationProbability).toBe(1);
    expect(decision.expectedSavings).toBeCloseTo(0.315, 9);
    expect(decision.action).toBe('warm');
  });

  it('counts on a 15% chance of another request while the Session is idle', () => {
    const decision = decideCacheWarming(prices, 'idle');
    expect(decision.continuationProbability).toBe(CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY);
    expect(decision.expectedSavings).toBeCloseTo(0.15 * 0.345 - 0.03, 9);
    expect(decision.action).toBe('stop');
    expect(decideCacheWarming({ refresh: 0.06, loss: 0.9 }, 'idle').action).toBe('warm');
  });

  it('stops when the saving is under five cents', () => {
    expect(decideCacheWarming({ refresh: 0.001, loss: 0.0509 }, 'run').action).toBe('stop');
    expect(decideCacheWarming({ refresh: 0.001, loss: 0.052 }, 'run').action).toBe('warm');
    expect(CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS).toBe(0.05);
  });

  it('caps idle refresh count and cumulative idle warming spend against avoided miss cost', () => {
    const rich = { refresh: 0.06, loss: 0.9 };
    expect(CACHE_WARMING_MAX_IDLE_REFRESHES).toBe(3);
    expect(decideCacheWarming(rich, 'idle', { refreshCount: 2, spentUsd: 0.12 }).action).toBe('warm');
    expect(decideCacheWarming(rich, 'idle', { refreshCount: 3, spentUsd: 0.18 }).action).toBe('stop');
    expect(decideCacheWarming(rich, 'idle', { refreshCount: 1, spentUsd: 0.84 }).action).toBe('warm');
    expect(decideCacheWarming(rich, 'idle', { refreshCount: 1, spentUsd: 0.85 }).action).toBe('stop');
    // During an active Run continuation is certain, so idle caps do not trigger sunk-cost aborts.
    expect(decideCacheWarming(rich, 'run', { refreshCount: 5, spentUsd: 0.95 }).action).toBe('warm');
  });
});

describe('cache refresh output floor and local endpoint guardrails', () => {
  it('uses 16 output tokens for OpenAI Responses and 1 otherwise', () => {
    expect(cacheRefreshMaxOutputTokens({
      getCacheCapabilities: () => ({ dialect: 'anthropic', shortTtl: '5m' }),
    })).toBe(1);
    expect(cacheRefreshMaxOutputTokens({
      getCacheCapabilities: () => ({ dialect: 'openai-options', longTtl: '30m' }),
    })).toBe(16);
    expect(cacheRefreshMaxOutputTokens({
      getCacheCapabilities: () => ({ dialect: 'openai-retention', longTtl: '24h' }),
    })).toBe(16);
    expect(cacheRefreshMaxOutputTokens({
      getCacheCapabilities: () => undefined,
      getGenerationSource: () => ({ provider: 'custom', api: 'openai-responses', model: 'gpt-5' }),
    })).toBe(16);
  });

  it('prices refresh output using the chosen output token cap', () => {
    const rate = getCostRate('anthropic', 'claude-sonnet-4-6')!;
    const one = cacheRefreshPrices(rate, 100_000, '5m', 1)!;
    const sixteen = cacheRefreshPrices(rate, 100_000, '5m', 16)!;
    expect(sixteen.refresh - one.refresh).toBeCloseTo(15 * 15 / 1e6, 9);
  });

  it('identifies loopback and private-network local provider endpoints', () => {
    for (const local of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:8000/v1',
      'http://[::1]:8080/v1',
      'http://0.0.0.0:8000/v1',
      'http://10.0.0.5:8000/v1',
      'http://192.168.1.20:1234/v1',
      'http://172.16.0.10:8000/v1',
      'http://172.31.255.1:8000/v1',
      'http://vllm.local:8000/v1',
    ]) {
      expect(isLocalProviderBaseUrl(local), local).toBe(true);
    }
    for (const remote of [
      undefined,
      '',
      'https://api.anthropic.com',
      'https://api.openai.com/v1',
      'https://172.32.0.1/v1',
      'https://172.15.0.1/v1',
      'https://open.bigmodel.cn/api/coding/paas/v4',
    ]) {
      expect(isLocalProviderBaseUrl(remote), String(remote)).toBe(false);
    }
  });
});
