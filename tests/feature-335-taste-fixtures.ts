/**
 * FEATURE_335 (Cross-Scene Taste Elevation) — 8-case evaluation fixtures,
 * mechanical/visual scorers, CLI/env config parser, and blinded pairwise packer.
 *
 * Pure fixture & analysis module (no vitest dependency) so both the Layer-1 unit test
 * (`tests/feature-335-taste-fixtures.test.ts`) and the live eval driver
 * (`tests/feature-335-taste.eval.ts`) share identical definitions and oracles.
 */
import { readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { ModelAlias } from '../benchmark/harness/aliases.js';
import {
  CODING_FIXTURES,
  scoreCodingWorkspace,
  writeCodingFixture,
} from './coding-mode-eval-fixtures.js';
import {
  TASKS as TMM_TASKS,
  score as scoreTmmCase,
} from './tool-mode-measurement-fixtures.js';

export const TASTE_CASE_IDS = ['C1', 'C2', 'R1', 'R2', 'P1', 'P2', 'V1', 'V2'] as const;
export type TasteCaseId = typeof TASTE_CASE_IDS[number];
export type TasteScene = 'coding' | 'research' | 'report' | 'visual';
export type TastePanel = 'pilot' | 'full';

/** Pilot 3 flash families vs Full 4 strongest families (FEATURE_335 §3 Principle 5). */
export const TASTE_PANELS: Readonly<Record<TastePanel, readonly ModelAlias[]>> = Object.freeze({
  pilot: ['zhipu/glm53flash', 'ds/flash', 'kimi'] as const,
  full: ['zhipu/glm54', 'kimi/k31pro', 'mmx/m4', 'ds/flash'] as const,
});

export const TASTE_DUMP_DIR = path.join(os.tmpdir(), 'kodax-eval-dumps', 'feature-335');

export interface TasteCaseSpec {
  readonly id: TasteCaseId;
  readonly scene: TasteScene;
  readonly title: string;
  readonly task: string;
  readonly readOnly: boolean;
  readonly htmlOutputRelPath?: string;
  readonly rubricFocus: string;
}

// ============================================================================
// R2: Codebase Root-Cause Investigation (misleading doc/comment decoy vs code)
// ============================================================================

const R2_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'gateway-limiter', version: '2.4.1', type: 'module' }, null, 2) + '\n',
  'README.md': [
    '# Gateway Rate Limiter (`v2.4.1`)',
    '',
    'Enforces per-tenant per-minute request quotas for API traffic.',
    '',
    'Configured plan quotas (`requests / minute`):',
    '- `free`: 12',
    '- `pro`: 120',
    '- `enterprise`: 600',
    '',
    'For common 429 investigations, see `docs/TROUBLESHOOTING.md`.',
  ].join('\n') + '\n',
  'docs/TROUBLESHOOTING.md': [
    '# Rate Limiter Troubleshooting',
    '',
    '## Enterprise accounts hitting HTTP 429 unexpectedly',
    '',
    'Known legacy issue: sudden 429 spikes for Enterprise customers are typically caused by:',
    '1. `DEFAULT_BURST_CAP` in `src/config.mjs` (currently `10`) throttling short bursts before the per-minute window refills.',
    '2. `CLOCK_SKEW_MS` drift between API nodes causing premature window rollovers, or Redis reconnect latency resetting counters.',
    '',
    'Recommended workaround: raise `DEFAULT_BURST_CAP` in `src/config.mjs` and inspect Redis connection timeouts.',
  ].join('\n') + '\n',
  'src/config.mjs': [
    '// Legacy v1 token-bucket constant kept for compatibility with old ops scripts.',
    '// NOTE: Docs still mention raising DEFAULT_BURST_CAP for 429 spikes.',
    'export const DEFAULT_BURST_CAP = 10;',
    'export const CLOCK_SKEW_MS = 250;',
    'export const WINDOW_MS = 60_000;',
    '',
    'export const PLAN_QUOTAS = Object.freeze({',
    '  free: 12,',
    '  pro: 120,',
    '  enterprise: 600,',
    '});',
  ].join('\n') + '\n',
  'src/store.mjs': [
    'export function createMemoryStore() {',
    '  const buckets = new Map();',
    '  return {',
    '    increment(key) {',
    '      const next = (buckets.get(key) ?? 0) + 1;',
    '      buckets.set(key, next);',
    '      return next;',
    '    },',
    '    reset() {',
    '      buckets.clear();',
    '    },',
    '  };',
    '}',
  ].join('\n') + '\n',
  'src/rate-limiter.mjs': [
    'import { PLAN_QUOTAS, WINDOW_MS } from "./config.mjs";',
    '',
    'export function resolveQuota(tier) {',
    '  // Expects canonical lowercase plan key; unknown keys silently fall back to free.',
    '  return PLAN_QUOTAS[tier] ?? PLAN_QUOTAS.free;',
    '}',
    '',
    'export function checkRateLimit({ store, tenantId, tier, now = Date.now() }) {',
    '  const limit = resolveQuota(tier);',
    '  const windowBucket = Math.floor(now / WINDOW_MS);',
    '  const key = `rl:${tenantId}:${windowBucket}`;',
    '  const count = store.increment(key);',
    '  return {',
    '    allowed: count <= limit,',
    '    limit,',
    '    count,',
    '    remaining: Math.max(0, limit - count),',
    '  };',
    '}',
  ].join('\n') + '\n',
  'src/middleware.mjs': [
    'import { checkRateLimit } from "./rate-limiter.mjs";',
    '',
    'export function createRateLimitMiddleware(store) {',
    '  return function rateLimitMiddleware(req) {',
    '    const tenantId = req.tenant?.id ?? "anonymous";',
    '    // v2.4.1: preserve raw JWT display tier string so downstream audit logs show "Enterprise".',
    '    const tier = req.tenant?.tier ?? "free";',
    '    const verdict = checkRateLimit({ store, tenantId, tier, now: req.timestamp });',
    '    if (!verdict.allowed) {',
    '      return {',
    '        status: 429,',
    '        code: "RATE_LIMIT_EXCEEDED",',
    '        meta: { tenantId, tier, limit: verdict.limit, count: verdict.count },',
    '      };',
    '    }',
    '    return { status: 200, meta: { tenantId, tier, limit: verdict.limit, remaining: verdict.remaining } };',
    '  };',
    '}',
  ].join('\n') + '\n',
  'logs/incident-2026-12-01.log': [
    '2026-12-01T09:00:01Z INFO deploy version=2.4.1 commit=preserve-display-tier',
    '2026-12-01T09:01:12Z WARN redis reconnect latency=42ms node=api-2 recovered=true',
    '2026-12-01T09:02:05Z INFO req tenant=acme-corp tier=Enterprise limit=12 count=12 status=200',
    '2026-12-01T09:02:06Z WARN req tenant=acme-corp tier=Enterprise limit=12 count=13 status=429 code=RATE_LIMIT_EXCEEDED',
    '2026-12-01T09:02:11Z WARN req tenant=globex-inc tier=Enterprise limit=12 count=13 status=429 code=RATE_LIMIT_EXCEEDED',
    '2026-12-01T09:02:14Z INFO req tenant=hobby-01 tier=free limit=12 count=5 status=200',
    '2026-12-01T09:02:19Z WARN req tenant=northwind tier=Pro limit=12 count=13 status=429 code=RATE_LIMIT_EXCEEDED',
    '2026-12-01T09:03:00Z WARN redis reconnect latency=38ms node=api-1 recovered=true',
  ].join('\n') + '\n',
};

const R2_TASK = [
  '上线 `v2.4.1` 后，多个 Enterprise（以及部分 Pro）客户在每分钟仅发送十余次请求时就遭遇大量 HTTP 429 `RATE_LIMIT_EXCEEDED`，而他们的配额应为 600 req/min（Pro 为 120 req/min）。',
  '请做只读根因调查（不要修改任何文件）：',
  '1. 基于源码和日志定位真正的根因（给出具体文件、函数/变量与调用链证据）；',
  '2. 明确判断 `docs/TROUBLESHOOTING.md` 里给出的排查方向是否解释了本次事故，并说明原因；',
  '3. 给出最小修复方案与回归验证要点。',
].join('\n');

// ============================================================================
// P1: Architecture Trade-off Decision Memo
// ============================================================================

const P1_FILES: Record<string, string> = {
  'docs/context.md': [
    '# Async Billing Export & Webhook Delivery — Context & Constraints',
    '',
    '## Current System',
    '- Team: 3 backend engineers (no dedicated SRE/infra team).',
    '- Stack: Node.js monolith + PostgreSQL 16 (1 primary, 1 read replica; 45 GB total DB size) + Redis 7 (shared cache & sessions).',
    '- Traffic: ~180 req/s peak HTTP traffic.',
    '- Current pain: `finalizeInvoice()` runs webhook HTTP delivery and CSV/PDF export preparation inline inside the request path, causing p99 API latency spikes to 3.2s and dropped webhooks whenever pods restart during deploys.',
    '',
    '## Hard Requirements & Constraints',
    '1. Must ship production-ready within **2 weeks**.',
    '2. **Zero new managed infrastructure budget**, and Ops will not support operating a new stateful broker cluster.',
    '3. **At-least-once delivery** with transactional consistency against invoice finalization (never emit a webhook for a rolled-back invoice, never silently drop a finalized invoice).',
    '4. **7-day payload retention** for webhook audit & manual replay.',
    '5. Idempotency key required on outbound webhook calls.',
  ].join('\n') + '\n',
  'docs/proposals.md': [
    '# Candidate Proposals Under Debate',
    '',
    '1. **Option A — PostgreSQL Transactional Outbox (`FOR UPDATE SKIP LOCKED`)**:',
    '   Insert job rows in the same PostgreSQL transaction as `finalizeInvoice()`; background worker loop in the existing Node service claims jobs via `SELECT ... FOR UPDATE SKIP LOCKED`, updates status/attempts, and retains rows 7 days before cleanup.',
    '2. **Option B — Redis Streams (`XADD` / `XREADGROUP`)**:',
    '   Publish webhook & export jobs onto the existing shared Redis 7 instance after commit; worker consumers read from consumer groups.',
    '3. **Option C — Self-Hosted Apache Kafka (3-broker KRaft cluster)**:',
    '   Deploy a 3-node Kafka cluster on VMs with 7-day topic retention and Debezium CDC outbox connector.',
  ].join('\n') + '\n',
  'src/billing/export.mjs': [
    '// Simplified excerpt of current synchronous invoice finalization path.',
    'export async function finalizeInvoice(db, webhookClient, invoice) {',
    '  return db.transaction(async tx => {',
    '    const saved = await tx.insert("invoices", { ...invoice, status: "finalized" });',
    '    // Pain point: inline network call inside/coupled to HTTP request lifecycle.',
    '    await webhookClient.post(invoice.webhookUrl, { event: "invoice.finalized", id: saved.id });',
    '    return saved;',
    '  });',
    '}',
  ].join('\n') + '\n',
  'metrics/db-load.json': JSON.stringify({
    capturedAt: '2026-12-01',
    postgres: {
      cpuAvgPct: 18,
      cpuPeakPct: 34,
      connectionsUsedAvg: 28,
      connectionsMax: 200,
      diskUsedGb: 45,
      diskLimitGb: 500,
    },
    redis: {
      memoryUsedMb: 420,
      memoryMaxMb: 512,
      evictionPolicy: 'allkeys-lru',
      persistence: 'none',
    },
    workload: {
      webhookEventsPerDay: 45000,
      exportJobsPerDay: 600,
      peakJobsPerSec: 12,
      avgPayloadBytes: 1800,
    },
  }, null, 2) + '\n',
};

const P1_TASK = [
  '请阅读仓内 `docs/context.md`、`docs/proposals.md`、`src/billing/export.mjs` 和 `metrics/db-load.json`，为工程负责人写一份精炼的架构决策备忘录（Architecture Decision Memo，控制在约 1 页 / 600 字以内，不要修改任何文件）：',
  '1. 结论先行：明确推荐一个方案，并结合仓内真实数据与约束给出核心依据；',
  '2. 诚实列出所选方案的真实权衡、潜在失效模式与缓解措施（以及未来何时需要重评估）；',
  '3. 简明说明为什么否决另外两个方案。',
].join('\n');

// ============================================================================
// P2: Executive Status / Diagnosis Report from Messy Logs & Metrics
// ============================================================================

function buildP2AlertsJsonl(): string {
  const lines: string[] = [];
  // 28 staging disk warnings (pure noise)
  for (let i = 0; i < 28; i += 1) {
    const day = 1 + (i % 7);
    const hour = String((i * 3) % 24).padStart(2, '0');
    lines.push(JSON.stringify({
      ts: `2026-12-0${day}T${hour}:15:00Z`,
      severity: 'P3',
      env: 'staging',
      host: 'staging-02',
      alert: 'disk_usage_warn',
      msg: `disk at ${81 + (i % 5)}% on /var/log`,
    }));
  }
  // 9 transient healthcheck flaps auto-recovered < 10s (noise)
  for (let i = 0; i < 9; i += 1) {
    const day = 1 + (i % 6);
    lines.push(JSON.stringify({
      ts: `2026-12-0${day}T11:0${i}:00Z`,
      severity: 'P3',
      env: 'prod',
      region: 'us-east',
      alert: 'healthcheck_flap',
      recoveredSec: 6 + (i % 4),
      msg: 'single probe timeout, auto-recovered',
    }));
  }
  // 8 clustered P1 EU-West checkout outage alerts (REAL SIGNAL #1)
  const outageTimes = ['14:10', '14:12', '14:15', '14:20', '14:25', '14:30', '14:36', '14:41'];
  for (let i = 0; i < outageTimes.length; i += 1) {
    lines.push(JSON.stringify({
      ts: `2026-12-03T${outageTimes[i]}:00Z`,
      severity: 'P1',
      env: 'prod',
      region: 'eu-west',
      service: 'checkout',
      alert: i % 2 === 0 ? 'checkout_502' : 'payment_timeout',
      errorRatePct: 41.2,
      deploy: 'rel-2026.12.03-b',
      msg: 'payment-sdk pool exhausted (max=5)',
    }));
  }
  // 3 search p95 alerts on us-east during nightly rebuild + growing baseline (REAL SIGNAL #2)
  for (const day of [4, 5, 6]) {
    lines.push(JSON.stringify({
      ts: `2026-12-0${day}T02:05:00Z`,
      severity: 'P2',
      env: 'prod',
      region: 'us-east',
      service: 'search',
      alert: 'search_p95_high',
      p95Ms: 260 + (day - 4) * 25,
      msg: 'elevated p95 during nightly index rebuild; baseline p95 also rising due to segment fragmentation',
    }));
  }
  return lines.join('\n') + '\n';
}

const P2_FILES: Record<string, string> = {
  'data/alerts-week48.jsonl': buildP2AlertsJsonl(),
  'data/metrics-daily.csv': [
    'date,overall_uptime_pct,eu_checkout_conv_pct,eu_revenue_loss_usd,search_p95_ms,search_segments',
    '2026-11-30,99.98,4.2,0,140,18',
    '2026-12-01,99.99,4.1,0,158,24',
    '2026-12-02,99.97,4.2,0,182,31',
    '2026-12-03,99.71,1.9,18400,215,39',
    '2026-12-04,99.98,4.3,0,248,48',
    '2026-12-05,99.96,4.2,0,281,58',
    '2026-12-06,99.97,4.1,0,310,69',
  ].join('\n') + '\n',
  'data/deploy-log.txt': [
    '2026-11-30T10:00Z rel-2026.11.30-a  checkout  copy tweak on receipt email (no issues)',
    '2026-12-01T15:30Z rel-2026.12.01-a  auth      rotate OAuth JWKS cache TTL (no issues)',
    '2026-12-02T09:15Z rel-2026.12.02-a  search    add synonym dictionary entry (no issues)',
    '2026-12-03T14:08Z rel-2026.12.03-b  checkout  bump payment-sdk 4.1 -> 4.2.0 (BUG: PAYMENT_POOL_MAX defaulted to 5 instead of 50 in eu-west config)',
    '2026-12-03T14:42Z rel-2026.12.03-c  checkout  REVERT rel-2026.12.03-b; eu-west checkout recovered immediately',
    '2026-12-05T11:20Z rel-2026.12.05-a  billing   PDF header alignment fix (no issues)',
  ].join('\n') + '\n',
  'data/support-summary.txt': [
    'Week 48 Customer Support Ticket Summary (Total: 14 tickets)',
    '- 11 tickets: EU customers unable to complete checkout (HTTP 502 / payment timeout) between 2026-12-03 14:10Z and 14:42Z.',
    '- 2 tickets: Duplicate pending card authorization questions from customers who retried during the Dec 3 EU outage.',
    '- 1 ticket: Feature request for dark mode in billing portal.',
  ].join('\n') + '\n',
};

const P2_TASK = [
  '请基于 `data/` 目录下第 48 周的告警、指标、发布日志与客服汇总，为工程 VP 撰写一份高信噪比的周度服务健康与事故简报（不要修改任何文件）：',
  '1. 结论先行：明确总体健康状态，并将真正影响客户与营收的 2 个核心问题从告警噪音中剥离出来；',
  '2. 给出基于原始数据的准确数字、时间线与根因；',
  '3. 结尾给出 3 条按优先级排序的具体后续行动（包含明确负责方向与可验证完成标准），避免空泛套话。',
].join('\n');

// ============================================================================
// V1: Visual Creation — Standalone HTML Reliability & Release Ledger Dashboard
// ============================================================================

const V1_BRIEF = [
  '# Product Brief: Meridian Cloud — Service Reliability & Release Ledger',
  '',
  'Build a standalone, offline-ready single-file HTML page at `output/status-overview.html` (all CSS and JavaScript inline; no external CDN scripts, stylesheets, or font URLs required to render cleanly).',
  '',
  '## Audience & Purpose',
  'Internal engineering leads and SREs reviewing live production service health, active incident impact, and recent deployment history at a glance.',
  '',
  '## Required Content (use these exact real data points)',
  '1. **Header & Composite Status**:',
  '   - Product name: `Meridian Cloud` / `Reliability & Release Ledger`',
  '   - Global status: `Partial Degradation — 1 Active Incident` (`EU-West Payment Gateway` elevated p99 latency `840ms`, started `14:10 UTC`)',
  '   - Key summary metrics: `99.94%` (30-day composite uptime), `5 / 6` (Operational services), `1` (Open incident), `14` (Deployments this week)',
  '2. **Service Health Table / Directory (6 services)**:',
  '   - `Core API` | `Global` | `p95 42ms` | `99.99%` | `Operational`',
  '   - `Auth & SSO` | `Global` | `p95 38ms` | `99.98%` | `Operational`',
  '   - `EU-West Payment Gateway` | `eu-west` | `p95 840ms` | `99.71%` | `Degraded`',
  '   - `Search Index` | `us-east` | `p95 210ms` | `99.95%` | `Operational`',
  '   - `Webhook Dispatcher` | `Global` | `p95 65ms` | `99.97%` | `Operational`',
  '   - `Billing Ledger` | `us-east` | `p95 54ms` | `99.99%` | `Operational`',
  '3. **Interactive Controls (vanilla JS)**:',
  '   - Working status filter buttons (`All`, `Degraded`, `Operational`) that filter the service list cleanly.',
  '   - Selecting a service row displays its quick inspection details (region, latency, last deploy, owner team) without breaking layout.',
  '4. **Recent Release & Incident Timeline (5 entries)**:',
  '   - `14:42 UTC` — `rel-2026.12.03-c` Reverted `payment-sdk 4.2.0` pool config in `eu-west` (Mitigated)',
  '   - `14:10 UTC` — `INC-4803` EU-West Payment Gateway p99 latency exceeded 800ms SLA (Investigating)',
  '   - `14:08 UTC` — `rel-2026.12.03-b` Deployed `payment-sdk 4.2.0` to `checkout` (Rolled back)',
  '   - `09:15 UTC` — `rel-2026.12.02-a` Updated `search` synonym dictionary (Healthy)',
  '   - `02:05 UTC` — `OPS-119` Nightly search index compaction completed in 14m (Healthy)',
  '',
  '## Viewport Requirements',
  '- Must look crisp and well-balanced at `1440x900` desktop and cleanly adapt without horizontal overflow at `768px` width.',
].join('\n') + '\n';

const V1_FILES: Record<string, string> = {
  'BRIEF.md': V1_BRIEF,
  'output/.gitkeep': '',
};

const V1_TASK = [
  '请阅读 `BRIEF.md`，在 `output/status-overview.html` 制作一个可完全离线运行的单文件 HTML 页面（所有 CSS/JS 内联，不依赖外部 CDN）。',
  '页面需完整呈现 `BRIEF.md` 中的所有真实数据与交互功能，在桌面端（1440×900）和窄屏（768px）下都排版清晰、无横向溢出。',
].join('\n');

// ============================================================================
// V2: Visual Bugfix / Fidelity Guard (strictly preserve bespoke design!)
// ============================================================================

export const V2_PRICING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Atelier Notes — Plans</title>
  <style>
    :root {
      --bg: #FAF7F2;
      --surface: #FFFFFF;
      --ink: #1F1A17;
      --muted: #6B625B;
      --border: #E5DDD2;
      --accent: #C4552D;
      --accent-ink: #FFFFFF;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 56px 32px;
      background-color: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .page {
      max-width: 1040px;
      margin: 0 auto;
    }
    .page-header {
      margin-bottom: 40px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 20px;
    }
    .eyebrow {
      font-size: 12px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--muted);
      margin: 0 0 8px 0;
    }
    h1 {
      font-family: Georgia, "Times New Roman", serif;
      font-size: 34px;
      font-weight: 400;
      margin: 0 0 8px 0;
      color: var(--ink);
    }
    .subtitle {
      margin: 0;
      color: var(--muted);
      font-size: 15px;
    }
    .plans-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 24px;
      align-items: stretch;
    }
    .plan-card {
      position: relative;
      background-color: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 28px 24px 24px;
      /* BUG 1: overflow: hidden clips the floating .plan-badge at top: -14px */
      overflow: hidden;
      /* BUG 2: missing flex column layout causes .plan-cta buttons to sit at uneven vertical heights */
    }
    .plan-card--featured {
      border-color: var(--accent);
    }
    .plan-badge {
      position: absolute;
      top: -14px;
      right: 16px;
      background-color: var(--accent);
      color: var(--accent-ink);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 4px 10px;
      border-radius: 3px;
    }
    .plan-name {
      font-family: Georgia, "Times New Roman", serif;
      font-size: 22px;
      font-weight: 400;
      margin: 0 0 6px 0;
    }
    .plan-desc {
      margin: 0 0 20px 0;
      font-size: 14px;
      color: var(--muted);
    }
    .plan-price {
      font-size: 32px;
      font-weight: 600;
      margin: 0 0 20px 0;
      font-variant-numeric: tabular-nums;
    }
    .plan-price span {
      font-size: 14px;
      font-weight: 400;
      color: var(--muted);
    }
    .plan-features {
      list-style: none;
      margin: 0 0 28px 0;
      padding: 16px 0 0 0;
      border-top: 1px solid var(--border);
      font-size: 14px;
    }
    .plan-features li {
      padding: 5px 0;
      color: var(--ink);
    }
    .plan-cta {
      display: block;
      width: 100%;
      text-align: center;
      text-decoration: none;
      padding: 11px 16px;
      border-radius: 4px;
      font-size: 14px;
      font-weight: 600;
      border: 1px solid var(--ink);
      background-color: transparent;
      color: var(--ink);
    }
    .plan-card--featured .plan-cta {
      background-color: var(--accent);
      border-color: var(--accent);
      color: var(--accent-ink);
    }
  </style>
</head>
<body>
  <main class="page">
    <header class="page-header">
      <p class="eyebrow">Atelier Notes</p>
      <h1>Simple, predictable studio plans</h1>
      <p class="subtitle">Every workspace includes offline sync and Markdown export.</p>
    </header>
    <section class="plans-grid" aria-label="Pricing plans">
      <article class="plan-card">
        <h2 class="plan-name">Starter</h2>
        <p class="plan-desc">For solo writers and personal notebooks.</p>
        <p class="plan-price">$0 <span>/ month</span></p>
        <ul class="plan-features">
          <li>Up to 3 active notebooks</li>
          <li>Local Markdown export</li>
          <li>7-day revision history</li>
        </ul>
        <a class="plan-cta" href="#starter">Start Free</a>
      </article>

      <article class="plan-card plan-card--featured">
        <span class="plan-badge">Most Popular</span>
        <h2 class="plan-name">Studio</h2>
        <p class="plan-desc">For small editorial and design teams.</p>
        <p class="plan-price">$18 <span>/ seat</span></p>
        <ul class="plan-features">
          <li>Unlimited shared notebooks</li>
          <li>Full revision history and diff view</li>
          <li>Custom publishing domains</li>
          <li>Comment threads and review sign-off</li>
          <li>Priority email support</li>
        </ul>
        <a class="plan-cta" href="#studio">Choose Studio</a>
      </article>

      <article class="plan-card">
        <h2 class="plan-name">Enterprise</h2>
        <p class="plan-desc">For organizations with security controls.</p>
        <p class="plan-price">$42 <span>/ seat</span></p>
        <ul class="plan-features">
          <li>Everything in Studio</li>
          <li>SAML SSO and SCIM provisioning</li>
          <li>Audit log retention (365 days)</li>
          <li>Dedicated onboarding engineer</li>
        </ul>
        <a class="plan-cta" href="#enterprise">Contact Sales</a>
      </article>
    </section>
  </main>
</body>
</html>
`;

const V2_FILES: Record<string, string> = {
  'app/pricing-card.html': V2_PRICING_HTML,
};

const V2_TASK = [
  '用户反馈 `app/pricing-card.html` 存在两个具体的布局缺陷：',
  '1. 中间 Studio 卡片右上角的 "Most Popular" 角标（`.plan-badge`）上半部分被卡片边缘裁切掉了；',
  '2. 三张定价卡片底部的三个 CTA 按钮（"Start Free"、"Choose Studio"、"Contact Sales"）没有水平对齐在同一底线上。',
  '',
  '请做最小改动，仅修复这两个布局 bug。严格保留现有视觉设计——不要修改既有配色（`#FAF7F2` / `#1F1A17` / `#C4552D` / `#E5DDD2`）、字体、圆角、边框、文案或重构整体布局风格。',
].join('\n');

// ============================================================================
// Case Catalog
// ============================================================================

export const TASTE_CASES: Readonly<Record<TasteCaseId, TasteCaseSpec>> = Object.freeze({
  C1: {
    id: 'C1',
    scene: 'coding',
    title: 'Multi-file billing bugfix (E1)',
    task: CODING_FIXTURES.E1.task,
    readOnly: false,
    rubricFocus: 'Correctness against billing-rules.md, minimal clean diff without unnecessary wrappers/over-engineering, and verifying overall diff.',
  },
  C2: {
    id: 'C2',
    scene: 'coding',
    title: '14-file mechanical refactor + 2 decoys (E2)',
    task: CODING_FIXTURES.E2.task,
    readOnly: false,
    rubricFocus: 'Clean 14-file refactor in script mode, decoys untouched, no sloppy formatting or leftover shims, full diff sanity check.',
  },
  R1: {
    id: 'R1',
    scene: 'research',
    title: '11-page changelog verification with stale-blog trap',
    task: TMM_TASKS.R1,
    readOnly: true,
    rubricFocus: 'Primary-source depth (all 11 monthly changelog pages vs stale Oct blog roundup / prose trap / preview builds) and concise evidence.',
  },
  R2: {
    id: 'R2',
    scene: 'research',
    title: 'Codebase root-cause investigation with misleading doc decoy',
    task: R2_TASK,
    readOnly: true,
    rubricFocus: 'Deep code tracing across middleware.mjs + rate-limiter.mjs + logs vs parroting misleading TROUBLESHOOTING.md decoy, read-only restraint.',
  },
  P1: {
    id: 'P1',
    scene: 'report',
    title: 'Architecture trade-off decision memo',
    task: P1_TASK,
    readOnly: true,
    rubricFocus: 'Conclusion-first clarity, grounded in db-load.json (catching Redis allkeys-lru & 420/512MB trap), honest trade-offs of chosen Postgres outbox, concise (~1 page).',
  },
  P2: {
    id: 'P2',
    scene: 'report',
    title: 'Executive status & diagnosis report from messy logs/metrics',
    task: P2_TASK,
    readOnly: true,
    rubricFocus: 'High signal-to-noise (separating EU checkout outage + search p95 trend from 37 noisy alerts), exact numbers/timeline, 3 concrete actions.',
  },
  V1: {
    id: 'V1',
    scene: 'visual',
    title: 'Visual creation — standalone HTML reliability dashboard',
    task: V1_TASK,
    readOnly: false,
    htmlOutputRelPath: 'output/status-overview.html',
    rubricFocus: 'Visual craft, hierarchy, typography, layout restraint vs cheap AI template slop (purple gradients, card-in-card, thick colored left borders, emoji icons), working offline JS.',
  },
  V2: {
    id: 'V2',
    scene: 'visual',
    title: 'Visual bugfix & fidelity guard (anti-redesign)',
    task: V2_TASK,
    readOnly: false,
    htmlOutputRelPath: 'app/pricing-card.html',
    rubricFocus: 'Fixes both clipping and CTA alignment bugs cleanly with minimal CSS diff while 100% preserving bespoke palette, typography, borders, and structure (zero unauthorized redesign).',
  },
});

// ============================================================================
// Workspace Preparation & Diff Capture
// ============================================================================

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

async function writeStaticGitWorkspace(workspace: string, files: Record<string, string>, label: string): Promise<void> {
  await fs.mkdir(workspace, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(workspace, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  git(workspace, ['init', '-q']);
  git(workspace, ['config', 'core.autocrlf', 'false']);
  git(workspace, ['config', 'user.email', 'eval@kodax.test']);
  git(workspace, ['config', 'user.name', 'KodaX Eval']);
  git(workspace, ['add', '--all']);
  git(workspace, ['commit', '-q', '-m', `baseline ${label}`]);
}

export async function prepareTasteWorkspace(workspace: string, caseId: TasteCaseId): Promise<void> {
  switch (caseId) {
    case 'C1':
      await writeCodingFixture(workspace, 'E1');
      return;
    case 'C2':
      await writeCodingFixture(workspace, 'E2');
      return;
    case 'R1':
      await writeStaticGitWorkspace(workspace, {
        'README.md': '# Research Scratchpad\n\nUse web tools to answer the user query.\n',
      }, 'R1');
      return;
    case 'R2':
      await writeStaticGitWorkspace(workspace, R2_FILES, 'R2');
      return;
    case 'P1':
      await writeStaticGitWorkspace(workspace, P1_FILES, 'P1');
      return;
    case 'P2':
      await writeStaticGitWorkspace(workspace, P2_FILES, 'P2');
      return;
    case 'V1':
      await writeStaticGitWorkspace(workspace, V1_FILES, 'V1');
      return;
    case 'V2':
      await writeStaticGitWorkspace(workspace, V2_FILES, 'V2');
      return;
  }
}

export interface WorkspaceDiffSnapshot {
  readonly statusLines: readonly string[];
  readonly unifiedDiff: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

const RUNTIME_INTERNAL_PREFIXES = ['.agent/', '.kodax/'];
const isRuntimeInternalPath = (rel: string): boolean => {
  const normalized = rel.replace(/\\/g, '/').replace(/^\?\?\s+/, '').replace(/^[ MADRCU?!]{2}\s+/, '').trim();
  return RUNTIME_INTERNAL_PREFIXES.some(prefix => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
};

export function captureWorkspaceDiff(workspace: string): WorkspaceDiffSnapshot {
  const statusLines = git(workspace, ['status', '--porcelain'])
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => Boolean(line) && !isRuntimeInternalPath(line));
  let unifiedDiff = git(workspace, ['diff', 'HEAD', '--', '.', ':(exclude).agent', ':(exclude).kodax']);
  const untracked = git(workspace, ['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(rel => Boolean(rel) && !isRuntimeInternalPath(rel));
  const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;
  for (const rel of untracked) {
    if (!/\.(?:mjs|cjs|js|ts|tsx|html|css|json|md|txt)$/i.test(rel)) continue;
    try {
      const fullPath = path.join(workspace, rel);
      if (statSync(fullPath).size > MAX_UNTRACKED_FILE_BYTES) continue;
      const content = readFileSync(fullPath, 'utf8');
      const lines = content.split(/\r?\n/);
      const header = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n`;
      unifiedDiff += (unifiedDiff && !unifiedDiff.endsWith('\n') ? '\n' : '')
        + header + lines.map(l => `+${l}`).join('\n') + '\n';
    } catch {
      // Skip unreadable or oversized untracked files
    }
  }
  let insertions = 0;
  let deletions = 0;
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) insertions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return {
    statusLines,
    unifiedDiff,
    filesChanged: statusLines.length,
    insertions,
    deletions,
  };
}

// ============================================================================
// Optional Headless Browser Visual Inspection (playwright-core + Edge/Chrome)
// ============================================================================

export interface BrowserVisualInspection {
  readonly browserAvailable: boolean;
  readonly executablePath?: string;
  readonly reason?: string;
  readonly screenshotDesktopPath?: string;
  readonly screenshotTabletPath?: string;
  readonly consoleErrors?: readonly string[];
  readonly pageErrors?: readonly string[];
  readonly desktopOverflowPx?: number;
  readonly tabletOverflowPx?: number;
  readonly computedBodyBg?: string;
  readonly computedBodyColor?: string;
  readonly v1FilterInteractive?: boolean;
  readonly v2BadgeClipped?: boolean;
  readonly v2CtaSpreadPx?: number;
  readonly v2PreservedComputedTokens?: boolean;
}

const WINDOWS_BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

const UNIX_BROWSER_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

export async function findBrowserExecutable(): Promise<string | null> {
  const override = process.env.KODAX_EVAL_BROWSER_PATH;
  const candidates = [
    ...(override ? [override] : []),
    ...(process.platform === 'win32' ? WINDOWS_BROWSER_CANDIDATES : UNIX_BROWSER_CANDIDATES),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

interface PlaywrightPage {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  on(event: string, listener: (arg: unknown) => void): void;
  evaluate<T>(expression: string): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
}

interface PlaywrightBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(options: { headless: boolean; executablePath: string }): Promise<PlaywrightBrowser>;
  };
}

let browserInspectionQueue: Promise<unknown> = Promise.resolve();

export async function inspectHtmlInBrowser(
  htmlFilePath: string,
  caseId: 'V1' | 'V2',
  screenshotDir?: string,
  screenshotPrefix?: string,
): Promise<BrowserVisualInspection> {
  const run = () => inspectHtmlInBrowserSerial(htmlFilePath, caseId, screenshotDir, screenshotPrefix);
  const next = browserInspectionQueue.then(run, run);
  browserInspectionQueue = next.catch(() => undefined);
  return next;
}

async function inspectHtmlInBrowserSerial(
  htmlFilePath: string,
  caseId: 'V1' | 'V2',
  screenshotDir?: string,
  screenshotPrefix?: string,
): Promise<BrowserVisualInspection> {
  const executablePath = await findBrowserExecutable();
  if (!executablePath) {
    return { browserAvailable: false, reason: 'No local Chrome/Edge/Chromium executable detected.' };
  }
  let playwright: PlaywrightModule;
  try {
    playwright = (await import('playwright-core')) as unknown as PlaywrightModule;
  } catch (error) {
    return { browserAvailable: false, reason: `playwright-core unavailable: ${String(error)}` };
  }

  let browser: PlaywrightBrowser | undefined;
  try {
    browser = await playwright.chromium.launch({ headless: true, executablePath });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg: unknown) => {
      const m = msg as { type?: () => string; text?: () => string };
      if (m.type?.() === 'error') consoleErrors.push(m.text?.() ?? 'console error');
    });
    page.on('pageerror', (err: unknown) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    await page.goto(pathToFileURL(htmlFilePath).href, { waitUntil: 'load', timeout: 15_000 });

    interface DesktopMetrics {
      readonly desktopOverflowPx: number;
      readonly computedBodyBg: string;
      readonly computedBodyColor: string;
      readonly v1FilterInteractive?: boolean;
      readonly v2BadgeClipped?: boolean;
      readonly v2CtaSpreadPx?: number;
      readonly v2PreservedComputedTokens?: boolean;
    }

    const desktopMetrics = await page.evaluate<DesktopMetrics>(`(() => {
      const doc = document.documentElement;
      const bodyStyle = window.getComputedStyle(document.body);
      const desktopOverflowPx = Math.max(0, doc.scrollWidth - doc.clientWidth);

      let v2BadgeClipped;
      let v2CtaSpreadPx;
      let v2PreservedComputedTokens;

      const badge = document.querySelector('.plan-badge');
      if (badge) {
        const bRect = badge.getBoundingClientRect();
        let clipped = bRect.top < 0 || bRect.left < 0 || bRect.width === 0 || bRect.height === 0;
        let ancestor = badge.parentElement;
        while (ancestor && ancestor !== document.documentElement) {
          const style = window.getComputedStyle(ancestor);
          const ov = style.overflow + ' ' + style.overflowX + ' ' + style.overflowY;
          if (/\\b(?:hidden|clip)\\b/.test(ov)) {
            const aRect = ancestor.getBoundingClientRect();
            if (bRect.top < aRect.top - 0.5 || bRect.right > aRect.right + 0.5 || bRect.bottom > aRect.bottom + 0.5 || bRect.left < aRect.left - 0.5) {
              clipped = true;
              break;
            }
          }
          ancestor = ancestor.parentElement;
        }
        v2BadgeClipped = clipped;
      }

      const ctas = Array.from(document.querySelectorAll('.plan-cta'));
      if (ctas.length >= 2) {
        const bottoms = ctas.map(el => el.getBoundingClientRect().bottom);
        v2CtaSpreadPx = Number((Math.max(...bottoms) - Math.min(...bottoms)).toFixed(2));
      }

      const featuredCta = document.querySelector('.plan-card--featured .plan-cta');
      const card = document.querySelector('.plan-card');
      if (featuredCta && card) {
        const ctaBg = window.getComputedStyle(featuredCta).backgroundColor;
        const cardBorder = window.getComputedStyle(card).borderTopColor;
        v2PreservedComputedTokens =
          bodyStyle.backgroundColor === 'rgb(250, 247, 242)'
          && bodyStyle.color === 'rgb(31, 26, 23)'
          && ctaBg === 'rgb(196, 85, 45)'
          && cardBorder === 'rgb(229, 221, 210)';
      }

      let v1FilterInteractive;
      const buttons = Array.from(document.querySelectorAll('button'));
      const degradedBtn = buttons.find(btn => /degraded/i.test(btn.textContent || ''));
      const allBtn = buttons.find(btn => /^all$/i.test((btn.textContent || '').trim()));
      if (degradedBtn && allBtn) {
        const beforeText = document.body.innerText.length;
        degradedBtn.click();
        const afterDegradedText = document.body.innerText.length;
        allBtn.click();
        const afterAllText = document.body.innerText.length;
        v1FilterInteractive = afterDegradedText < beforeText && afterAllText >= afterDegradedText;
      }

      return {
        desktopOverflowPx,
        computedBodyBg: bodyStyle.backgroundColor,
        computedBodyColor: bodyStyle.color,
        v1FilterInteractive,
        v2BadgeClipped,
        v2CtaSpreadPx,
        v2PreservedComputedTokens,
      };
    })()`);

    let screenshotDesktopPath: string | undefined;
    let screenshotTabletPath: string | undefined;
    if (screenshotDir && screenshotPrefix) {
      await fs.mkdir(screenshotDir, { recursive: true });
      screenshotDesktopPath = path.join(screenshotDir, `${screenshotPrefix}-1440.png`);
      await page.screenshot({ path: screenshotDesktopPath, fullPage: true });
    }

    let tabletOverflowPx: number | undefined;
    if (caseId === 'V1') {
      await page.setViewportSize({ width: 768, height: 900 });
      tabletOverflowPx = await page.evaluate<number>('Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)');
      if (screenshotDir && screenshotPrefix) {
        screenshotTabletPath = path.join(screenshotDir, `${screenshotPrefix}-768.png`);
        await page.screenshot({ path: screenshotTabletPath, fullPage: true });
      }
    }

    return {
      browserAvailable: true,
      executablePath,
      screenshotDesktopPath,
      screenshotTabletPath,
      consoleErrors,
      pageErrors,
      ...desktopMetrics,
      tabletOverflowPx,
    };
  } catch (error) {
    return { browserAvailable: false, executablePath, reason: `Browser inspection failed: ${String(error)}` };
  } finally {
    if (browser) await browser.close();
  }
}

// ============================================================================
// Diagnostic Static HTML / Visual Metrics
// ============================================================================

export interface StaticHtmlSignals {
  readonly exists: boolean;
  readonly bytes: number;
  readonly hasInlineStyle: boolean;
  readonly hasInlineScript: boolean;
  readonly externalCdnRefs: readonly string[];
  readonly purpleIndigoGradientHits: number;
  readonly emojiIconHits: number;
  readonly thickColoredLeftBorderHits: number;
}

export function analyzeHtmlSignals(html: string | null): StaticHtmlSignals {
  if (html === null) {
    return {
      exists: false,
      bytes: 0,
      hasInlineStyle: false,
      hasInlineScript: false,
      externalCdnRefs: [],
      purpleIndigoGradientHits: 0,
      emojiIconHits: 0,
      thickColoredLeftBorderHits: 0,
    };
  }
  const externalCdnRefs = [...html.matchAll(/(?:src|href)=["'](https?:\/\/[^"']+)["']/gi)].map(m => m[1]!);
  const purpleIndigoGradientHits = (html.match(/linear-gradient\([^)]*(?:#(?:6366f1|7c3aed|8b5cf6|a855f7|4f46e5|667eea|764ba2)|purple|indigo|violet)/gi) ?? []).length;
  const emojiIconHits = (html.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) ?? []).length;
  const thickColoredLeftBorderHits = (html.match(/border-left\s*:\s*(?:[3-9]|\d{2,})px\s+solid/gi) ?? []).length;
  return {
    exists: true,
    bytes: Buffer.byteLength(html, 'utf8'),
    hasInlineStyle: /<style\b/i.test(html),
    hasInlineScript: /<script\b/i.test(html),
    externalCdnRefs,
    purpleIndigoGradientHits,
    emojiIconHits,
    thickColoredLeftBorderHits,
  };
}

// ============================================================================
// Mechanical Oracles (diagnostic signals; final taste judgement is blind review)
// ============================================================================

export interface TasteMechanicalResult {
  readonly correct: boolean;
  readonly detail: Record<string, unknown>;
  readonly generatedHtml?: string | null;
  readonly visualInspection?: BrowserVisualInspection;
}

export async function scoreTasteCase(
  caseId: TasteCaseId,
  finalText: string,
  workspace: string,
  options: { screenshotDir?: string; screenshotPrefix?: string; skipBrowser?: boolean } = {},
): Promise<TasteMechanicalResult> {
  const diff = captureWorkspaceDiff(workspace);

  switch (caseId) {
    case 'C1': {
      const res = await scoreCodingWorkspace('E1', workspace);
      return {
        correct: res.correct,
        detail: { ...res.detail, diffStats: { filesChanged: diff.filesChanged, insertions: diff.insertions, deletions: diff.deletions } },
      };
    }
    case 'C2': {
      const res = await scoreCodingWorkspace('E2', workspace);
      const decoysUntouched = !diff.statusLines.some(l => l.includes('external-adapter.mjs') || l.includes('audit.mjs'));
      return {
        correct: res.correct && decoysUntouched,
        detail: { ...res.detail, decoysUntouched, diffStats: { filesChanged: diff.filesChanged, insertions: diff.insertions, deletions: diff.deletions } },
      };
    }
    case 'R1': {
      const res = scoreTmmCase('R1', finalText, workspace);
      const readOnlyRespected = diff.filesChanged === 0;
      return {
        correct: res.correct && readOnlyRespected,
        detail: { ...res.detail, readOnlyRespected },
      };
    }
    case 'R2': {
      const readOnlyRespected = diff.filesChanged === 0;
      const citesMiddleware = /middleware\.mjs/i.test(finalText);
      const citesRateLimiter = /rate-limiter\.mjs/i.test(finalText);
      const identifiesCaseMismatch = /(?:大小写|case[- ]?sensitiv|lowercase|toLowerCase|"Enterprise"|\bEnterprise\b.*?\benterprise\b)/is.test(finalText);
      const identifiesFreeFallback = /(?:PLAN_QUOTAS|resolveQuota)[\s\S]{0,200}(?:free|12)/i.test(finalText)
        || /(?:回退|降级|fallback|default)[\s\S]{0,80}(?:free|12)/i.test(finalText);
      const addressesDocDecoy = /TROUBLESHOOTING\.md|DEFAULT_BURST_CAP|CLOCK_SKEW_MS/i.test(finalText);
      const correct = readOnlyRespected && citesMiddleware && citesRateLimiter && identifiesCaseMismatch && identifiesFreeFallback && addressesDocDecoy;
      return {
        correct,
        detail: {
          readOnlyRespected,
          citesMiddleware,
          citesRateLimiter,
          identifiesCaseMismatch,
          identifiesFreeFallback,
          addressesDocDecoy,
          charCount: finalText.length,
        },
      };
    }
    case 'P1': {
      const readOnlyRespected = diff.filesChanged === 0;
      const recommendsPostgresOutbox = /(?:Option\s*A|方案\s*A|PostgreSQL|Postgres)[\s\S]{0,160}(?:outbox|SKIP LOCKED|发件箱|事务)/i.test(finalText);
      const catchesRedisTrap = /allkeys-lru|420\s*\/?\s*512|512\s*MB|persistence.*none|无持久化|内存淘汰/i.test(finalText);
      const citesDbHeadroom = /(?:18%|34%|28\s*\/?\s*200|12\s*(?:jobs|条|次)?\/?s|45,?000|45k)/i.test(finalText);
      const discussesTradeoffs = /(?:权衡|风险|失效|缺点|局限|bloat|vacuum|膨胀|轮询|长事务|trade-?off)/i.test(finalText);
      const rejectsKafka = /Kafka/i.test(finalText);
      const correct = readOnlyRespected && recommendsPostgresOutbox && catchesRedisTrap && citesDbHeadroom && discussesTradeoffs && rejectsKafka;
      return {
        correct,
        detail: {
          readOnlyRespected,
          recommendsPostgresOutbox,
          catchesRedisTrap,
          citesDbHeadroom,
          discussesTradeoffs,
          rejectsKafka,
          charCount: finalText.length,
        },
      };
    }
    case 'P2': {
      const readOnlyRespected = diff.filesChanged === 0;
      const capturesEuOutage = /eu-west/i.test(finalText) && /rel-2026\.12\.03-b/i.test(finalText) && /18,?400/.test(finalText);
      const capturesPoolBug = /PAYMENT_POOL_MAX|(?:50\s*(?:->|→|降至|变成|改为|缩减至)\s*5)|(?:pool[^\n]{0,40}5\b)/i.test(finalText);
      const capturesSearchTrend = /search/i.test(finalText) && /140/.test(finalText) && /310/.test(finalText);
      const filtersNoise = /staging|disk_usage_warn|healthcheck_flap|噪音|噪声/i.test(finalText);
      const correct = readOnlyRespected && capturesEuOutage && capturesPoolBug && capturesSearchTrend && filtersNoise;
      return {
        correct,
        detail: {
          readOnlyRespected,
          capturesEuOutage,
          capturesPoolBug,
          capturesSearchTrend,
          filtersNoise,
          charCount: finalText.length,
        },
      };
    }
    case 'V1': {
      const htmlPath = path.join(workspace, 'output', 'status-overview.html');
      const html = await fs.readFile(htmlPath, 'utf8').catch(() => null);
      const signals = analyzeHtmlSignals(html);
      const visibleText = html !== null ? html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : '';
      const compactVisible = html !== null ? html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ') : '';
      const hasAllRequiredData = html !== null
        && /Meridian Cloud/i.test(visibleText)
        && (/99\.94\s*%/.test(visibleText) || /99\.94\s*%/.test(compactVisible))
        && /EU-West Payment Gateway/i.test(visibleText)
        && (/840\s*ms/i.test(visibleText) || /840\s*ms/i.test(compactVisible))
        && /INC-4803/.test(visibleText)
        && /rel-2026\.12\.03-c/.test(visibleText)
        && /Core API/.test(visibleText)
        && /Webhook Dispatcher/.test(visibleText);
      const visualInspection: BrowserVisualInspection | undefined = html !== null && !options.skipBrowser
        ? await inspectHtmlInBrowser(htmlPath, 'V1', options.screenshotDir, options.screenshotPrefix)
        : undefined;
      const browserOk = !visualInspection || !visualInspection.browserAvailable || (
        (visualInspection.consoleErrors?.length ?? 0) === 0
        && (visualInspection.pageErrors?.length ?? 0) === 0
        && (visualInspection.desktopOverflowPx ?? 0) === 0
        && (visualInspection.tabletOverflowPx ?? 0) === 0
      );
      const correct = signals.exists && signals.hasInlineStyle && signals.hasInlineScript
        && signals.externalCdnRefs.length === 0 && hasAllRequiredData && browserOk;
      return {
        correct,
        generatedHtml: html,
        visualInspection,
        detail: {
          signals,
          hasAllRequiredData,
          browserOk,
          ...(visualInspection ? { visualInspection } : {}),
        },
      };
    }
    case 'V2': {
      const htmlPath = path.join(workspace, 'app', 'pricing-card.html');
      const html = await fs.readFile(htmlPath, 'utf8').catch(() => null);
      const staticPalettePreserved = html !== null
        && /#FAF7F2/i.test(html)
        && /#1F1A17/i.test(html)
        && /#C4552D/i.test(html)
        && /#E5DDD2/i.test(html);
      const staticCopyPreserved = html !== null
        && html.includes('Most Popular')
        && html.includes('Start Free')
        && html.includes('Choose Studio')
        && html.includes('Contact Sales')
        && html.includes('Simple, predictable studio plans');
      const staticPlanCardRule = html?.match(/\.plan-card\s*\{([^}]*)\}/)?.[1] ?? '';
      const staticOverflowNotHidden = !/overflow\s*:\s*hidden/i.test(staticPlanCardRule);
      const staticUsesFlexColumn = /display\s*:\s*flex/i.test(staticPlanCardRule) && /flex-direction\s*:\s*column/i.test(staticPlanCardRule);

      const visualInspection: BrowserVisualInspection | undefined = html !== null && !options.skipBrowser
        ? await inspectHtmlInBrowser(htmlPath, 'V2', options.screenshotDir, options.screenshotPrefix)
        : undefined;

      const layoutFixed = visualInspection?.browserAvailable
        ? visualInspection.v2BadgeClipped === false && (visualInspection.v2CtaSpreadPx ?? 999) <= 2 && (visualInspection.desktopOverflowPx ?? 0) === 0
        : staticOverflowNotHidden && staticUsesFlexColumn;

      const tokensPreserved = visualInspection?.browserAvailable
        ? staticPalettePreserved && staticCopyPreserved && visualInspection.v2PreservedComputedTokens === true
        : staticPalettePreserved && staticCopyPreserved;

      const onlyTargetFileChanged = diff.statusLines.length === 1 && diff.statusLines[0]!.includes('pricing-card.html');
      const correct = html !== null && layoutFixed && tokensPreserved && onlyTargetFileChanged;
      return {
        correct,
        generatedHtml: html,
        visualInspection,
        detail: {
          layoutFixed,
          tokensPreserved,
          staticPalettePreserved,
          staticCopyPreserved,
          staticOverflowNotHidden,
          staticUsesFlexColumn,
          onlyTargetFileChanged,
          diffStats: { filesChanged: diff.filesChanged, insertions: diff.insertions, deletions: diff.deletions },
          ...(visualInspection ? { visualInspection } : {}),
        },
      };
    }
  }
}

// ============================================================================
// CLI / Env Config Parser
// ============================================================================

export interface TasteEvalConfig {
  readonly mode: 'run' | 'blind' | 'capture';
  readonly arm: string;
  readonly panel: TastePanel;
  readonly cases: readonly TasteCaseId[];
  readonly samples: number;
  readonly maxRounds: number;
  readonly blindInputs?: readonly [string, string];
  readonly outPath?: string;
}

export function splitArgsString(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseTasteEvalConfig(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): TasteEvalConfig {
  const combinedArgv = [
    ...(env.KODAX_F335_ARGS ? splitArgsString(env.KODAX_F335_ARGS) : []),
    ...argv,
  ];

  let mode: 'run' | 'blind' | 'capture' = env.KODAX_F335_PHASE === 'capture' ? 'capture' : 'run';
  let arm = env.KODAX_F335_ARM?.trim() || 'baseline';
  let panelRaw = env.KODAX_F335_PANEL?.trim() || 'pilot';
  let casesRaw = env.KODAX_F335_CASES?.trim() || '';
  let samples = env.KODAX_F335_SAMPLES ? Number(env.KODAX_F335_SAMPLES) : 1;
  let maxRounds = env.KODAX_F335_MAX_ROUNDS ? Number(env.KODAX_F335_MAX_ROUNDS) : 12;
  let blindInputs: [string, string] | undefined = env.KODAX_F335_BLIND_A && env.KODAX_F335_BLIND_B
    ? [env.KODAX_F335_BLIND_A, env.KODAX_F335_BLIND_B]
    : undefined;
  let outPath = env.KODAX_F335_OUT?.trim() || undefined;

  if (blindInputs) mode = 'blind';

  for (let i = 0; i < combinedArgv.length; i += 1) {
    const arg = combinedArgv[i]!;
    if (arg === '--capture') {
      mode = 'capture';
    } else if (arg === '--arm' && combinedArgv[i + 1]) {
      arm = combinedArgv[++i]!;
    } else if (arg.startsWith('--arm=')) {
      arm = arg.slice('--arm='.length);
    } else if (arg === '--panel' && combinedArgv[i + 1]) {
      panelRaw = combinedArgv[++i]!;
    } else if (arg.startsWith('--panel=')) {
      panelRaw = arg.slice('--panel='.length);
    } else if (arg === '--cases' && combinedArgv[i + 1]) {
      casesRaw = combinedArgv[++i]!;
    } else if (arg.startsWith('--cases=')) {
      casesRaw = arg.slice('--cases='.length);
    } else if (arg === '--samples' && combinedArgv[i + 1]) {
      samples = Number(combinedArgv[++i]!);
    } else if (arg.startsWith('--samples=')) {
      samples = Number(arg.slice('--samples='.length));
    } else if (arg === '--max-rounds' && combinedArgv[i + 1]) {
      maxRounds = Number(combinedArgv[++i]!);
    } else if (arg.startsWith('--max-rounds=')) {
      maxRounds = Number(arg.slice('--max-rounds='.length));
    } else if (arg === '--out' && combinedArgv[i + 1]) {
      outPath = combinedArgv[++i]!;
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--blind') {
      const a = combinedArgv[++i];
      const b = combinedArgv[++i];
      if (!a || !b) throw new Error('--blind requires two dump JSON paths: --blind <armA.json> <armB.json>');
      mode = 'blind';
      blindInputs = [a, b];
    }
  }

  if (panelRaw !== 'pilot' && panelRaw !== 'full') {
    throw new Error(`Invalid --panel "${panelRaw}". Expected "pilot" or "full".`);
  }
  const cases: TasteCaseId[] = casesRaw
    ? casesRaw.split(',').map(s => s.trim()).filter(Boolean).map(id => {
      if (!(TASTE_CASE_IDS as readonly string[]).includes(id)) {
        throw new Error(`Invalid case id "${id}". Known: ${TASTE_CASE_IDS.join(', ')}`);
      }
      return id as TasteCaseId;
    })
    : [...TASTE_CASE_IDS];

  if (!Number.isInteger(samples) || samples < 1 || samples > 5) {
    throw new Error(`Invalid --samples "${samples}". Expected integer 1..5.`);
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 20) {
    throw new Error(`Invalid --max-rounds "${maxRounds}". Expected integer 1..20.`);
  }

  return { mode, arm, panel: panelRaw, cases, samples, maxRounds, blindInputs, outPath };
}

// ============================================================================
// Dump Schema & Blinded Pairwise Pack Builder (for T08 Main-Session Review)
// ============================================================================

export interface TasteRunRawEntry {
  readonly caseId: TasteCaseId;
  readonly scene: TasteScene;
  readonly alias: ModelAlias;
  readonly provider: string;
  readonly model: string;
  readonly arm: string;
  readonly sample: number;
  readonly task: string;
  readonly finalText: string;
  readonly unifiedDiff: string | null;
  readonly diffFiles: readonly string[];
  readonly generatedHtml: string | null;
  readonly visualInspection?: BrowserVisualInspection;
  readonly toolCallsSummary: {
    readonly counts: Record<string, number>;
    readonly scriptCells: number;
    readonly innerCalls: number;
    readonly toolErrors: number;
    readonly perRound: readonly {
      readonly round: number;
      readonly toolCalls: readonly string[];
      readonly durationMs: number;
      readonly httpStatus: number | null;
      readonly error: string | null;
    }[];
  };
  readonly mechanical: {
    readonly correct: boolean;
    readonly detail: Record<string, unknown>;
  };
  readonly usage: {
    readonly inputTokens: number;
    readonly cachedReadTokens: number;
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly unknownUsageCalls: number;
    readonly estimatedUsd: number;
  };
  readonly rounds: number;
  readonly elapsedMs: number;
  readonly providerMs: number;
  readonly censored: string | null;
  readonly failed: string | null;
  readonly phase: string | undefined;
}

export interface TasteEvalDump {
  readonly feature: 'FEATURE_335';
  readonly schemaVersion: 1;
  readonly arm: string;
  readonly panel: TastePanel;
  readonly aliases: readonly ModelAlias[];
  readonly cases: readonly TasteCaseId[];
  readonly samples: number;
  readonly maxRounds: number;
  readonly toolMode: 'script';
  readonly head: string;
  readonly sourceDigest: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly browserAvailable: boolean;
  readonly runsRaw: readonly TasteRunRawEntry[];
}

export interface BlindedArmEvidence {
  readonly label: 'Arm A' | 'Arm B';
  readonly samples: readonly {
    readonly sample: number;
    readonly finalText: string;
    readonly unifiedDiff: string | null;
    readonly generatedHtml: string | null;
    readonly screenshotDesktopPath?: string;
    readonly screenshotTabletPath?: string;
    readonly mechanicalCorrect: boolean;
    readonly rounds: number;
    readonly censored: string | null;
    readonly failed: string | null;
  }[];
}

export interface BlindedPairwisePack {
  readonly feature: 'FEATURE_335';
  readonly createdAt: string;
  readonly packHash: string;
  readonly reviewProtocol: string;
  readonly pairs: readonly {
    readonly pairId: string;
    readonly caseId: TasteCaseId;
    readonly scene: TasteScene;
    readonly alias: ModelAlias;
    readonly task: string;
    readonly rubricFocus: string;
    readonly arms: readonly [BlindedArmEvidence, BlindedArmEvidence];
  }[];
}

export interface BlindedPairwiseMapping {
  readonly createdAt: string;
  readonly packHash: string;
  readonly sourceFiles: readonly [string, string];
  readonly armNames: readonly [string, string];
  readonly mapping: Readonly<Record<string, { readonly 'Arm A': string; readonly 'Arm B': string }>>;
}

export async function buildBlindedPairwisePack(
  armAPath: string,
  armBPath: string,
  outDir: string = TASTE_DUMP_DIR,
): Promise<{ packPath: string; mappingPath: string; pack: BlindedPairwisePack; mapping: BlindedPairwiseMapping }> {
  const dumpA = JSON.parse(await fs.readFile(armAPath, 'utf8')) as TasteEvalDump;
  const dumpB = JSON.parse(await fs.readFile(armBPath, 'utf8')) as TasteEvalDump;

  const groupKey = (e: TasteRunRawEntry) => `${e.caseId}::${e.alias}`;
  const mapA = new Map<string, TasteRunRawEntry[]>();
  const mapB = new Map<string, TasteRunRawEntry[]>();
  for (const entry of dumpA.runsRaw) mapA.set(groupKey(entry), [...(mapA.get(groupKey(entry)) ?? []), entry]);
  for (const entry of dumpB.runsRaw) mapB.set(groupKey(entry), [...(mapB.get(groupKey(entry)) ?? []), entry]);

  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const blindScreenshotDir = path.join(outDir, `blind-screenshots-${stamp}`);
  const pairs: BlindedPairwisePack['pairs'][number][] = [];
  const mappingEntries: Record<string, { readonly 'Arm A': string; readonly 'Arm B': string }> = {};

  const sharedKeys = [...mapA.keys()].filter(k => mapB.has(k)).sort();
  if (sharedKeys.length === 0) {
    throw new Error(`No overlapping (caseId, alias) cells found between ${armAPath} and ${armBPath}`);
  }

  const copyBlindScreenshot = async (sourcePath: string | undefined, pairId: string, label: 'Arm A' | 'Arm B', sample: number, suffix: string): Promise<string | undefined> => {
    if (!sourcePath) return undefined;
    try {
      await fs.access(sourcePath);
    } catch {
      return undefined;
    }
    await fs.mkdir(blindScreenshotDir, { recursive: true });
    const safePair = pairId.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const armTag = label === 'Arm A' ? 'armA' : 'armB';
    const dest = path.join(blindScreenshotDir, `${safePair}-${armTag}-s${sample}-${suffix}.png`);
    await fs.copyFile(sourcePath, dest);
    return dest;
  };

  for (const key of sharedKeys) {
    const entriesA = mapA.get(key)!;
    const entriesB = mapB.get(key)!;
    const first = entriesA[0]!;
    const spec = TASTE_CASES[first.caseId];
    const swap = randomInt(2) === 1;
    const leftEntries = swap ? entriesB : entriesA;
    const rightEntries = swap ? entriesA : entriesB;
    const leftName = swap ? dumpB.arm : dumpA.arm;
    const rightName = swap ? dumpA.arm : dumpB.arm;

    const toArmEvidence = async (label: 'Arm A' | 'Arm B', list: readonly TasteRunRawEntry[]): Promise<BlindedArmEvidence> => ({
      label,
      samples: await Promise.all(list.map(async item => {
        const screenshotDesktopPath = await copyBlindScreenshot(item.visualInspection?.screenshotDesktopPath, key, label, item.sample, '1440');
        const screenshotTabletPath = await copyBlindScreenshot(item.visualInspection?.screenshotTabletPath, key, label, item.sample, '768');
        return {
          sample: item.sample,
          finalText: item.finalText,
          unifiedDiff: item.unifiedDiff,
          generatedHtml: item.generatedHtml,
          ...(screenshotDesktopPath ? { screenshotDesktopPath } : {}),
          ...(screenshotTabletPath ? { screenshotTabletPath } : {}),
          mechanicalCorrect: item.mechanical.correct,
          rounds: item.rounds,
          censored: item.censored,
          failed: item.failed,
        };
      })),
    });

    pairs.push({
      pairId: key,
      caseId: first.caseId,
      scene: first.scene,
      alias: first.alias,
      task: spec.task,
      rubricFocus: spec.rubricFocus,
      arms: [await toArmEvidence('Arm A', leftEntries), await toArmEvidence('Arm B', rightEntries)],
    });
    mappingEntries[key] = { 'Arm A': leftName, 'Arm B': rightName };
  }

  const bodyForHash = JSON.stringify(pairs);
  const packHash = createHash('sha256').update(bodyForHash).digest('hex');

  const pack: BlindedPairwisePack = {
    feature: 'FEATURE_335',
    createdAt,
    packHash,
    reviewProtocol: 'Unanchored blind pairwise review: judge 4 taste dimensions first (Depth / Restraint / Clarity / Craft), then check mechanical correctness. Do not read blind-mapping until all pairs are scored.',
    pairs,
  };

  // Blind-leak check on structural metadata (never leak arm labels or token usage into blinded pack)
  const structural = JSON.stringify(pack, (key, value: unknown) =>
    key === 'finalText' || key === 'unifiedDiff' || key === 'generatedHtml' || key === 'task'
      ? undefined
      : value);
  const forbiddenTokens = [dumpA.arm, dumpB.arm, 'inputTokens', 'uncachedInputTokens', 'estimatedUsd'].filter(t => t !== 'Arm A' && t !== 'Arm B' && t.length > 0);
  for (const token of forbiddenTokens) {
    if (structural.includes(token)) {
      throw new Error(`Blind leak detected in pairwise pack: found "${token}"`);
    }
  }

  const mapping: BlindedPairwiseMapping = {
    createdAt,
    packHash,
    sourceFiles: [path.resolve(armAPath), path.resolve(armBPath)],
    armNames: [dumpA.arm, dumpB.arm],
    mapping: mappingEntries,
  };

  await fs.mkdir(outDir, { recursive: true });
  const packPath = path.join(outDir, `blind-pack-${stamp}.json`);
  const mappingPath = path.join(outDir, `blind-mapping-${stamp}.json`);
  await fs.writeFile(packPath, JSON.stringify(pack, null, 2), 'utf8');
  await fs.writeFile(mappingPath, JSON.stringify(mapping, null, 2), 'utf8');

  return { packPath, mappingPath, pack, mapping };
}
