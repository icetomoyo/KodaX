/**
 * KodaX Cost Rates - Multi-Provider pricing table
 *
 * 成本费率表 - 所有 Provider 的计费标准
 * 支持内置 Provider 的成本追踪，用户可以覆盖默认费率
 */

import type { KodaXCacheWriteUsage } from './types.js';
export interface CostRate {
  /** Whole-request tier selected from total prompt tokens, before cache partitions. */
  readonly longContext?: { readonly aboveInputTokens: number; readonly inputPer1M: number; readonly outputPer1M: number;
    readonly cacheReadPer1M: number; readonly cacheWritePer1M: number;
    readonly cacheWritePer1MByTtl?: CostRate['cacheWritePer1MByTtl'] };
  /** Input band covered by this estimate. Outside it, the nullable calculator returns unknown. */
  readonly maxPricedInputTokens?: number;
  readonly cacheWritePer1MByTtl?: Readonly<Partial<Record<Exclude<keyof KodaXCacheWriteUsage, 'unknown'>, number>>>;
  readonly basis?: 'estimate' | 'nominal';
  readonly inputPer1M: number; // USD per 1M input tokens
  readonly outputPer1M: number; // USD per 1M output tokens
  /** @deprecated Use cacheReadPer1M/cacheWritePer1M when the provider prices them separately. */
  readonly cachePer1M?: number;
  readonly cacheReadPer1M?: number;
  readonly cacheWritePer1M?: number;
}

// Default rates for all built-in providers (approximate, user can override)
// Estimates, not bills. Selected native routes rechecked 2026-11-01; see docs/LLM_INTEGRATION.md.
export const DEFAULT_COST_RATES: Readonly<Record<string, Readonly<Record<string, CostRate>>>> = {
  anthropic: {
    'claude-opus-5-6': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, cacheWritePer1M: 5, cacheWritePer1MByTtl: { '5m': 5, '1h': 8 } },
    'claude-sonnet-5-6': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2.5, cacheWritePer1MByTtl: { '5m': 2.5, '1h': 4 } },
    'claude-fable-5-2': { inputPer1M: 8, outputPer1M: 40, cacheReadPer1M: 0.2, cacheWritePer1M: 10, cacheWritePer1MByTtl: { '5m': 10, '1h': 16 } },
    'claude-opus-5-5': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, cacheWritePer1M: 5, cacheWritePer1MByTtl: { '5m': 5, '1h': 8 } },
    'claude-sonnet-5-5': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2.5, cacheWritePer1MByTtl: { '5m': 2.5, '1h': 4 } },
    'claude-haiku-5-5': { inputPer1M: 0.1, outputPer1M: 0.5, cacheReadPer1M: 0.01, cacheWritePer1M: 0.125, cacheWritePer1MByTtl: { '5m': 0.125, '1h': 0.2 },
      longContext: { aboveInputTokens: 100_000, inputPer1M: 0.5, outputPer1M: 2.5, cacheReadPer1M: 0.05, cacheWritePer1M: 0.625, cacheWritePer1MByTtl: { '5m': 0.625, '1h': 1 } } },
    'claude-opus-5': { inputPer1M: 5, outputPer1M: 25, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25, cacheWritePer1MByTtl: { '5m': 6.25, '1h': 10 } },
    'claude-sonnet-5': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.2, cacheWritePer1M: 2.5, cacheWritePer1MByTtl: { '5m': 2.5, '1h': 4 } },
    'claude-opus-4-8': {
      inputPer1M: 5.0,
      outputPer1M: 25.0,
      cachePer1M: 0.5,
      cacheReadPer1M: 0.5,
      cacheWritePer1M: 6.25,
      cacheWritePer1MByTtl: { '5m': 6.25, '1h': 10 },
    },
    'claude-opus-4-7': {
      inputPer1M: 5.0,
      outputPer1M: 25.0,
      cachePer1M: 0.5,
      cacheReadPer1M: 0.5,
      cacheWritePer1M: 6.25,
    },
    'claude-opus-4-6': {
      inputPer1M: 5.0,
      outputPer1M: 25.0,
      cachePer1M: 0.5,
      cacheReadPer1M: 0.5,
      cacheWritePer1M: 6.25,
      cacheWritePer1MByTtl: { '5m': 6.25, '1h': 10 },
    },
    'claude-sonnet-4-6': {
      inputPer1M: 3.0,
      outputPer1M: 15.0,
      cachePer1M: 0.3,
      cacheReadPer1M: 0.3,
      cacheWritePer1M: 3.75,
      cacheWritePer1MByTtl: { '5m': 3.75, '1h': 6 },
    },
    'claude-haiku-4-5': {
      inputPer1M: 1,
      outputPer1M: 5,
      cachePer1M: 0.1,
      cacheReadPer1M: 0.1,
      cacheWritePer1M: 1.25,
      cacheWritePer1MByTtl: { '5m': 1.25, '1h': 2 },
    },
  },
  openai: {
    'gpt-5.3-codex': { inputPer1M: 1.75, outputPer1M: 14, cacheReadPer1M: 0.175 },
    // Higher-context/session and regional charges need more facts than token counts.
    'gpt-5.4': { inputPer1M: 2.5, outputPer1M: 15, cacheReadPer1M: 0.25, maxPricedInputTokens: 272_000 },
    'gpt-5.3-codex-spark': { inputPer1M: 10.0, outputPer1M: 40.0 },
    // models.dev 2026-12-23. Above 272K input OpenAI bills a higher session tier; left unknown like GPT-5.4.
    'gpt-6.3-astra': { inputPer1M: 8, outputPer1M: 40, cacheReadPer1M: 0.4, cacheWritePer1M: 10, maxPricedInputTokens: 272_000 },
    'gpt-6.2-sol': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2.5, maxPricedInputTokens: 272_000 },
    'gpt-6.2-astra': { inputPer1M: 8, outputPer1M: 40, cacheReadPer1M: 0.4, cacheWritePer1M: 10, maxPricedInputTokens: 272_000 },
    'gpt-6.1-sol': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2.5, maxPricedInputTokens: 272_000 },
    'gpt-6.1-terra': { inputPer1M: 1, outputPer1M: 5, cacheReadPer1M: 0.05, cacheWritePer1M: 1.25, maxPricedInputTokens: 272_000 },
    'gpt-6-sol': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.2, cacheWritePer1M: 2.5, maxPricedInputTokens: 272_000 },
    'gpt-6-astra': { inputPer1M: 10, outputPer1M: 50, cacheReadPer1M: 1, cacheWritePer1M: 12.5, maxPricedInputTokens: 272_000 },
    'gpt-6-luna': { inputPer1M: 0.1, outputPer1M: 0.5, cacheReadPer1M: 0.01, cacheWritePer1M: 0.125, maxPricedInputTokens: 272_000 },
    'gpt-5.6-sol': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.4, cacheWritePer1M: 5, maxPricedInputTokens: 272_000 },
    'gpt-5.6-terra': { inputPer1M: 2, outputPer1M: 12, cacheReadPer1M: 0.2, cacheWritePer1M: 2.5, maxPricedInputTokens: 272_000 },
    'gpt-5.6-luna': { inputPer1M: 0.2, outputPer1M: 1.2, cacheReadPer1M: 0.02, cacheWritePer1M: 0.25, maxPricedInputTokens: 272_000 },
    'gpt-5.5': { inputPer1M: 5, outputPer1M: 30, cacheReadPer1M: 0.5, maxPricedInputTokens: 272_000 },
    'gpt-5.4-mini': { inputPer1M: 0.75, outputPer1M: 4.5, cacheReadPer1M: 0.075 },
    'gpt-5.4-nano': { inputPer1M: 0.2, outputPer1M: 1.25, cacheReadPer1M: 0.02 },
  },
  deepseek: {
    // Official USD off-peak estimates (2026-11-01); peak is 2x.
    // https://api-docs.deepseek.com/quick_start/pricing/
    'deepseek-flash': { inputPer1M: 0.15, outputPer1M: 0.60, cachePer1M: 0.003 },
    'deepseek-v4-pro': { inputPer1M: 0.66, outputPer1M: 1.98, cachePer1M: 0.022 },
  },
  kimi: {
    // Domestic K3.2 Flash CNY prices (¥2 input / ¥8 output / ¥0.04 cache read / ¥2 5m write / ¥4 1h write),
    // 2026-12-22, converted using this table's fixed 0.14 USD/CNY estimation convention.
    'kimi-k3.2-flash': { inputPer1M: 0.28, outputPer1M: 1.12, cacheReadPer1M: 0.0056,
      cacheWritePer1M: 0.28, cacheWritePer1MByTtl: { '5m': 0.28, '1h': 0.56 }, basis: 'estimate' },
    // Domestic K3.1 CNY prices, 2026-10-24, using this table's fixed 0.14 USD/CNY
    // estimation convention. Not official USD or live FX; user overrides win.
    'kimi-k3.1-pro': { inputPer1M: 1.82, outputPer1M: 9.52, cacheReadPer1M: 0.182,
      cacheWritePer1M: 1.82, cacheWritePer1MByTtl: { '5m': 1.82, '1h': 3.64 }, basis: 'estimate' },
    'kimi-k3.1-pro-highspeed': { inputPer1M: 3.64, outputPer1M: 19.04, cacheReadPer1M: 0.182,
      cacheWritePer1M: 3.64, cacheWritePer1MByTtl: { '5m': 3.64, '1h': 7.28 }, basis: 'estimate' },
    // Official prices are published in CNY; converted at ¥1 ≈ $0.14,
    // using this table's fixed estimation convention. cachePer1M is
    // the automatic context-cache hit price.
    'kimi-k3': { inputPer1M: 2.8, outputPer1M: 14.0, cachePer1M: 0.28 },
    'kimi-k2.7-code': { inputPer1M: 0.91, outputPer1M: 3.78, cachePer1M: 0.182 },
    'kimi-k2.7-code-highspeed': { inputPer1M: 1.82, outputPer1M: 7.56, cachePer1M: 0.364 },
    'kimi-k2.6': { inputPer1M: 0.91, outputPer1M: 3.78, cachePer1M: 0.154 },
    'kimi-k2.5': { inputPer1M: 0.56, outputPer1M: 2.94, cachePer1M: 0.098 },
  },
  'kimi-code': {
    // Subscription usage-value estimates (official USD / pi IMPLIED_COSTS), not membership bills.
    'k3.2-flash': { inputPer1M: 0.3, outputPer1M: 1.2, cacheReadPer1M: 0.006, basis: 'nominal' },
    'k3.1-pro': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.2, basis: 'nominal' },
    'k3.1-pro-highspeed': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, basis: 'nominal' },
    // Kimi-for-Coding is a subscription endpoint — the per-token rate
    // shown here is a nominal placeholder for cost-tracker accounting;
    // real-world cost is the flat membership fee plus request-quota.
    'kimi-for-coding': { inputPer1M: 0.005, outputPer1M: 0.015 },
    // K3 1M consumes roughly 2x the membership quota of K3 256K.
    'k3': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'k3-256k': { inputPer1M: 0.005, outputPer1M: 0.015 },
    // HighSpeed consumes roughly 3x the membership quota of Standard.
    'kimi-for-coding-highspeed': { inputPer1M: 0.015, outputPer1M: 0.045 },
  },
  qwen: {
    'qwen4-max': { inputPer1M: 1.5, outputPer1M: 4.49, cacheReadPer1M: 0.075, cacheWritePer1M: 1.87, basis: 'estimate' },
    'qwen4-35b-a3b': { inputPer1M: 0.06, outputPer1M: 0.36, cacheReadPer1M: 0.003, cacheWritePer1M: 0.075, basis: 'estimate' },
    'qwen3.8-max': { inputPer1M: 1.78, outputPer1M: 5.33, cacheReadPer1M: 0.22, cacheWritePer1M: 2.22, basis: 'estimate' },
    'qwen3.8-flash': { inputPer1M: 0.12, outputPer1M: 0.4, cacheReadPer1M: 0.015, cacheWritePer1M: 0.19, basis: 'estimate' },
    'qwen3.5-plus': { inputPer1M: 0.003, outputPer1M: 0.006 },
  },
  'qwen-token-plan': {
    // Token Plan is Credits-based rather than pay-per-token. These nominal
    // placeholders keep cost tracking non-zero; actual consumption lives in
    // the Alibaba Cloud subscription console.
    'qwen4-max': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen4-35b-a3b': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen3.8-max': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen3.8-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen3.7-max': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen3.7-plus': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'qwen3.6-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'glm-5.4': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'glm-5.3': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'glm-5.2': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k3.1-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4.1-flash-1214': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4.1-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
  },
  zhipu: {
    // Domestic GLM-5.4 CNY prices (¥8 input / ¥28 output / ¥2 cache read),
    // converted using this table's fixed 0.14 USD/CNY estimation convention.
    'glm-5.4': { inputPer1M: 1.12, outputPer1M: 3.92, cacheReadPer1M: 0.28, basis: 'estimate' },
    // GLM-5.3 public API pricing is not published yet; keep the existing
    // flagship nominal rate so pre-registered selections never look free.
    'glm-5.3': { inputPer1M: 0.05, outputPer1M: 0.1 },
    // 2026-08-26 official announcement (docs.bigmodel.cn glm-5.3-flash):
    // $0.15 input / $0.50 output / $0.03 cached input per 1M tokens —
    // GLM-5.3 list price / 10. First GLM with published cache pricing.
    'glm-5.3-flash': { inputPer1M: 0.15, outputPer1M: 0.5, cachePer1M: 0.03 },
    'glm-5': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5.1': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5-turbo': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  'zhipu-coding': {
    // Subscription routes use nominal rates for local accounting; actual
    // billing is plan/quota based. Historical GLM-5.2 requests auto-route to 5.3.
    // GLM-5.4 has no published price yet; reuse the GLM-5.3 nominal rate.
    'glm-5.4': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5.3': { inputPer1M: 0.05, outputPer1M: 0.1 },
    // Highspeed has no published per-token price; reuse the GLM-5.3 nominal rate.
    'glm-5.3-highspeed': { inputPer1M: 0.05, outputPer1M: 0.1 },
    // Flash is on the Coding Plan with 3x plan quota; nominal accounting
    // mirrors the published per-token rates (same as the zhipu entry).
    'glm-5.3-flash': { inputPer1M: 0.15, outputPer1M: 0.5, cachePer1M: 0.03 },
    'glm-5.2': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5-turbo': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'glm-4.7': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  'zai-coding': {
    // Zhipu Coding Plan overseas mirror (api.z.ai). Same model lineup
    // and per-token rates as zhipu-coding — both routes proxy to the
    // same upstream backend. Mirror keeps cost-tracker output
    // comparable when users split between the CN and overseas endpoint.
    'glm-5.4': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5.3': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5.3-highspeed': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5.3-flash': { inputPer1M: 0.15, outputPer1M: 0.5, cachePer1M: 0.03 },
    'glm-5.2': { inputPer1M: 0.05, outputPer1M: 0.1 },
    'glm-5-turbo': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'glm-4.7': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  'minimax-coding': {
    // Nominal subscription accounting for the M Plan models; not published
    // per-model prices.
    'MiniMax-M4': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'MiniMax-M3.1-Flash': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'DeepSeek-Flash': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  'mimo-coding': {
    // MiMo Token Plan is a flat-rate subscription — per-token rates here are
    // a nominal placeholder for cost-tracker accounting; real-world cost is
    // the monthly fee plus request-quota.
    'mimo-v2.6-pro': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.6-pro-ultraspeed': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.6-flash': { inputPer1M: 0.01, outputPer1M: 0.03 },
    // Retained only for historical usage accounting; V2.5 is retired.
    'mimo-v2.5-pro': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.5': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  mimo: {
    // Xiaomi MiMo public pay-per-token Anthropic-compat endpoint
    // (https://platform.xiaomimimo.com/docs/zh-CN/api/chat/anthropic-api).
    // Same model family as mimo-coding but billed per token. Placeholders
    // mirror mimo-coding so cost-tracker output is non-zero until the
    // user supplies real CNY rates via `~/.kodax/config.json`.
    'mimo-v2.6-pro': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.6-pro-ultraspeed': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.6-flash': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.5-pro': { inputPer1M: 0.01, outputPer1M: 0.03 },
    'mimo-v2.5': { inputPer1M: 0.01, outputPer1M: 0.03 },
  },
  'ark-coding': {
    // Volcengine Ark Coding Plan is a 5-hour sliding-window subscription —
    // per-token rates here are nominal placeholders for cost-tracker
    // accounting; real-world cost is the Lite/Pro membership fee plus
    // sliding-window quota. Listed at ~10% of the standard pay-per-token
    // Ark API rates per the Plan announcement.
    // 2026-07-03 catalog refresh: Ark retired glm-5.1 / glm-4.7 /
    // deepseek-v3.2 (wire returns UnsupportedModel 404). GLM-5.2
    // promoted to default (with wire alias glm-latest). Doubao Seed Code
    // (no "2.0" suffix) added as the next-gen coding variant on the
    // Doubao route (probe-max-tokens.mjs green).
    // 2026-08-15: GLM-5.3 added and promoted to default. Live probe of the
    // Coding Plan wire: glm-5.3 returns HTTP 200; glm-latest and glm-5.2
    // both currently resolve upstream to glm-5.3 as well.
    'glm-5.4': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'glm-5.3': { inputPer1M: 0.005, outputPer1M: 0.015 },
    // 2026-10-28 catalog additions retain nominal subscription accounting;
    // these placeholders do not represent model-specific AFP deductions.
    'glm-5.3-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k3.1-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k3': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k2.8-preview': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4.1-flash-1214': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4.1-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4.1-flash-economy': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'glm-5.2': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k2.7-code': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'kimi-k2.6': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'MiniMax-M3': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'MiniMax-M2.7': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'deepseek-v4-flash': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-2.1-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-2.1-lite': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-evolving': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-2.0-code': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-2.0-pro': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-2.0-lite': { inputPer1M: 0.005, outputPer1M: 0.015 },
    'doubao-seed-code': { inputPer1M: 0.005, outputPer1M: 0.015 },
  },
  // CLI bridge providers - no direct cost (user pays their own CLI usage)
  'gemini-cli': {},
  'codex-cli': {},
};

const registeredBaseProviders = new Map<string, string>();

/** Register verified custom-alias -> built-in provider fallbacks for cost-rate lookup. */
export function setCustomProviderBaseProviders(entries: ReadonlyMap<string, string>): void {
  registeredBaseProviders.clear();
  for (const [alias, base] of entries) {
    registeredBaseProviders.set(alias, base);
  }
}

export function getCostRate(
  provider: string,
  model: string,
  userOverrides?: Readonly<Record<string, Readonly<Record<string, CostRate>>>>,
  fallbackProvider?: string,
): CostRate | undefined {
  // User overrides on the literal alias take top priority
  const overrideRate = userOverrides?.[provider]?.[model];
  if (overrideRate) return overrideRate;
  const directRate = DEFAULT_COST_RATES[provider]?.[model];
  if (directRate) return directRate;
  const base = fallbackProvider ?? registeredBaseProviders.get(provider);
  if (!base || base === provider) return undefined;
  return userOverrides?.[base]?.[model] ?? DEFAULT_COST_RATES[base]?.[model];
}
// These existing tables explicitly declare subscription/placeholder accounting.
// Keep their numeric values for compatibility while exposing their meaning.
const NOMINAL_PROVIDERS = new Set(['kimi-code', 'qwen-token-plan', 'zhipu-coding', 'zai-coding', 'minimax-coding', 'mimo-coding', 'mimo', 'ark-coding']);
export function getCostRateBasis(provider: string, model: string,
  userOverrides?: Readonly<Record<string, Readonly<Record<string, CostRate>>>>,
  fallbackProvider?: string): 'estimate' | 'nominal' | 'unknown' {
  const rate = getCostRate(provider, model, userOverrides, fallbackProvider);
  if (!rate) return 'unknown';
  if (userOverrides?.[provider]?.[model]) return rate.basis ?? 'estimate';
  if (DEFAULT_COST_RATES[provider]?.[model]) {
    return rate.basis ?? (NOMINAL_PROVIDERS.has(provider) || (provider === 'zhipu' && model === 'glm-5.3') ? 'nominal' : 'estimate');
  }
  const base = fallbackProvider ?? registeredBaseProviders.get(provider);
  if (base && base !== provider) {
    if (userOverrides?.[base]?.[model]) return rate.basis ?? 'estimate';
    return rate.basis ?? (NOMINAL_PROVIDERS.has(base) || (base === 'zhipu' && model === 'glm-5.3') ? 'nominal' : 'estimate');
  }
  return rate.basis ?? 'estimate';
}

export function calculateCost(
  rate: CostRate,
  totalInputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
): number {
  rate = selectInputTier(rate, totalInputTokens);
  const uncachedInputTokens = Math.max(
    0,
    totalInputTokens - cacheReadTokens - cacheWriteTokens,
  );
  const cacheReadRate = rate.cacheReadPer1M ?? rate.cachePer1M ?? rate.inputPer1M;
  const cacheWriteRate = rate.cacheWritePer1M ?? rate.cachePer1M ?? rate.inputPer1M;
  const inputCost = (uncachedInputTokens / 1_000_000) * rate.inputPer1M;
  const outputCost = (outputTokens / 1_000_000) * rate.outputPer1M;
  const cacheReadCost = (cacheReadTokens / 1_000_000) * cacheReadRate;
  const cacheWriteCost = (cacheWriteTokens / 1_000_000) * cacheWriteRate;
  return inputCost + outputCost + cacheReadCost + cacheWriteCost;
}

/** Keep the legacy numeric calculator intact; unknown lifetime pricing is explicitly nullable here. */
function selectInputTier(rate: CostRate, input: number): CostRate {
  if (!rate.longContext) return rate;
  return rate.longContext && input > rate.longContext.aboveInputTokens ? { ...rate, ...rate.longContext, longContext: undefined } : { ...rate, longContext: undefined };
}
export function calculateCostWithCacheLifetimes(rate: CostRate, input: number, output: number, reads: number, writes: number,
  lifetimes: KodaXCacheWriteUsage | undefined): number | null {
  rate = selectInputTier(rate, input);
  if (rate.maxPricedInputTokens !== undefined && input > rate.maxPricedInputTokens) return null;
  if (!lifetimes) return calculateCost(rate, input, output, reads, writes);
  let categorized = 0, writeCost = 0;
  for (const [ttl, count] of Object.entries(lifetimes)) {
    if (!Number.isFinite(count) || count < 0) return null;
    if (count === 0) continue;
    if (ttl === 'unknown') return null;
    const price = rate.cacheWritePer1MByTtl?.[ttl as Exclude<keyof KodaXCacheWriteUsage, 'unknown'>]
      ?? (ttl === '5m' ? rate.cacheWritePer1M : undefined);
    if (price === undefined || !Number.isFinite(price) || price < 0) return null;
    categorized += count; writeCost += count * price / 1_000_000;
  }
  if (categorized !== writes || !Number.isFinite(categorized)) return null;
  return calculateCost(rate, input - categorized, output, reads, writes - categorized) + writeCost;
}
