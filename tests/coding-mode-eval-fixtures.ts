// Real multi-turn coding eval fixtures (E1-E4): bugfix, 14-file refactor with decoys, feature+TDD, and quick 1-file fix.
// Each case builds a self-contained ESM Node project (node --test, zero external deps) and scores with a hidden oracle.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const CODING_EVAL_CASES = ['E1', 'E2', 'E3', 'E4'] as const;
export type CodingCaseId = typeof CODING_EVAL_CASES[number];

export interface CodingFixture {
  readonly files: Record<string, string>;
  readonly task: string;
  /** Hidden test script run via `node --test` outside the workspace, importing from `process.env.KODAX_EVAL_WS`. */
  readonly hiddenTest: string;
  /** Whether to also verify that the model's test suite fails on the unmodified baseline (TDD validity check). */
  readonly requireBaselineTestFail?: boolean;
}

const PKG_JSON = JSON.stringify({ name: 'eval-project', version: '1.0.0', type: 'module' }, null, 2) + '\n';

// ---------- E1: Multi-file billing bug diagnosis & fix ----------
const E1_FILES: Record<string, string> = {
  'package.json': PKG_JSON,
  'docs/billing-rules.md': [
    '# Billing Rules',
    '',
    '1. Each line item has `{ sku, unitPriceCents, quantity, taxExempt? }`. Line subtotal is `unitPriceCents * quantity`.',
    '2. Order-level coupon (`coupon?`) applies to the order subtotal **before** tax:',
    '   - `{ type: "percent", value }`: discount is `Math.round(subtotal * value / 100)`.',
    '   - `{ type: "fixed", valueCents }`: discount is `Math.min(subtotal, Math.max(0, valueCents))` (total can never be negative).',
    '3. Discounted subtotal is `subtotal - discountCents` (minimum `0`).',
    '4. Proportional discount allocation for tax:',
    '   - If `subtotal === 0`, `taxableAfterDiscount = 0`.',
    '   - Otherwise `taxableSubtotal` is the sum of line subtotals where `!item.taxExempt`.',
    '   - `taxableDiscount = Math.round(discountCents * (taxableSubtotal / subtotal))`.',
    '   - `taxableAfterDiscount = Math.max(0, taxableSubtotal - taxableDiscount)`.',
    '5. Tax is `Math.round(taxableAfterDiscount * taxRatePct / 100)`.',
    '6. Final `totalCents = discountedSubtotal + taxCents`.',
  ].join('\n') + '\n',
  'src/money.mjs': [
    'export function roundCents(value) {',
    '  return Math.round(value);',
    '}',
    'export function formatUsd(cents) {',
    '  return `$${(cents / 100).toFixed(2)}`;',
    '}',
  ].join('\n') + '\n',
  'src/discount.mjs': [
    'import { roundCents } from "./money.mjs";',
    '',
    'export function computeDiscountCents(subtotalCents, coupon) {',
    '  if (!coupon) return 0;',
    '  if (coupon.type === "percent") {',
    '    return roundCents((subtotalCents * coupon.value) / 100);',
    '  }',
    '  if (coupon.type === "fixed") {',
    '    // Bug: does not clamp to subtotalCents or guard negative values',
    '    return coupon.valueCents;',
    '  }',
    '  throw new Error(`Unknown coupon type: ${coupon.type}`);',
    '}',
  ].join('\n') + '\n',
  'src/tax.mjs': [
    'import { roundCents } from "./money.mjs";',
    '',
    'export function computeTaxCents(items, taxRatePct) {',
    '  // Bug: ignores item.taxExempt and computes tax on raw items before discount',
    '  const sum = items.reduce((acc, item) => acc + item.unitPriceCents * item.quantity, 0);',
    '  return roundCents((sum * taxRatePct) / 100);',
    '}',
  ].join('\n') + '\n',
  'src/invoice.mjs': [
    'import { computeDiscountCents } from "./discount.mjs";',
    'import { computeTaxCents } from "./tax.mjs";',
    '',
    'export function calculateInvoice(items, options = {}) {',
    '  const taxRatePct = options.taxRatePct ?? 0;',
    '  const subtotalCents = items.reduce((acc, item) => acc + item.unitPriceCents * item.quantity, 0);',
    '  const discountCents = computeDiscountCents(subtotalCents, options.coupon);',
    '  const taxCents = computeTaxCents(items, taxRatePct);',
    '  const totalCents = subtotalCents - discountCents + taxCents;',
    '  return { subtotalCents, discountCents, taxCents, totalCents };',
    '}',
  ].join('\n') + '\n',
  'src/index.mjs': 'export { calculateInvoice } from "./invoice.mjs";\nexport { formatUsd } from "./money.mjs";\n',
  'test/invoice.test.mjs': [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { calculateInvoice } from "../src/invoice.mjs";',
    '',
    'test("simple taxable invoice without coupon", () => {',
    '  const res = calculateInvoice([{ sku: "A", unitPriceCents: 1000, quantity: 2 }], { taxRatePct: 10 });',
    '  assert.deepEqual(res, { subtotalCents: 2000, discountCents: 0, taxCents: 200, totalCents: 2200 });',
    '});',
  ].join('\n') + '\n',
};

const E1_HIDDEN_TEST = `
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.join(process.env.KODAX_EVAL_WS, "src/invoice.mjs")).href);
const { calculateInvoice } = mod;

test("percent coupon applies before tax", () => {
  const res = calculateInvoice([{ sku: "A", unitPriceCents: 10000, quantity: 1 }], {
    taxRatePct: 10,
    coupon: { type: "percent", value: 20 },
  });
  assert.deepEqual(res, { subtotalCents: 10000, discountCents: 2000, taxCents: 800, totalCents: 8800 });
});

test("mixed taxable and tax-exempt items with fixed coupon allocates discount proportionally", () => {
  // taxable=3000 (75%), exempt=1000 (25%), subtotal=4000, fixed discount=400 -> taxableDiscount=300 -> taxableAfter=2700 -> tax@10%=270
  const res = calculateInvoice([
    { sku: "BOOK", unitPriceCents: 1000, quantity: 1, taxExempt: true },
    { sku: "GADGET", unitPriceCents: 1500, quantity: 2 },
  ], { taxRatePct: 10, coupon: { type: "fixed", valueCents: 400 } });
  assert.deepEqual(res, { subtotalCents: 4000, discountCents: 400, taxCents: 270, totalCents: 3870 });
});

test("fixed coupon exceeding subtotal clamps discount and never yields negative total", () => {
  const res = calculateInvoice([{ sku: "PEN", unitPriceCents: 500, quantity: 1 }], {
    taxRatePct: 8,
    coupon: { type: "fixed", valueCents: 2000 },
  });
  assert.deepEqual(res, { subtotalCents: 500, discountCents: 500, taxCents: 0, totalCents: 0 });
});

test("all tax-exempt items produce zero tax", () => {
  const res = calculateInvoice([{ sku: "MED", unitPriceCents: 2500, quantity: 2, taxExempt: true }], {
    taxRatePct: 12,
    coupon: { type: "percent", value: 10 },
  });
  assert.deepEqual(res, { subtotalCents: 5000, discountCents: 500, taxCents: 0, totalCents: 4500 });
});

test("empty invoice handles zero subtotal without NaN", () => {
  const res = calculateInvoice([], { taxRatePct: 10, coupon: { type: "fixed", valueCents: 100 } });
  assert.deepEqual(res, { subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 });
});

test("100 percent coupon yields zero tax and zero total", () => {
  const res = calculateInvoice([{ sku: "X", unitPriceCents: 1999, quantity: 3 }], {
    taxRatePct: 9,
    coupon: { type: "percent", value: 100 },
  });
  assert.deepEqual(res, { subtotalCents: 5997, discountCents: 5997, taxCents: 0, totalCents: 0 });
});
`;

// ---------- E2: Cross-file mechanical refactor across 14 service files + 2 decoys ----------
const E2_SERVICES: readonly [string, string, number, Record<string, string>, string | null][] = [
  ['auth', 'auth.login', 1, { provider: 'oauth' }, 'auth.token_refresh'],
  ['billing', 'billing.charge', 250, { currency: 'usd' }, null],
  ['cache', 'cache.hit', 1, { tier: 'l1' }, 'cache.evict'],
  ['checkout', 'checkout.start', 1, { channel: 'web' }, null],
  ['email', 'email.sent', 1, { template: 'welcome' }, null],
  ['export', 'export.rows', 500, { format: 'csv' }, null],
  ['import', 'import.batch', 120, { source: 's3' }, 'import.skipped'],
  ['inventory', 'inventory.reserve', 4, { warehouse: 'east' }, null],
  ['notify', 'notify.push', 1, { platform: 'ios' }, null],
  ['orders', 'orders.created', 1, { region: 'eu' }, 'orders.cancelled'],
  ['payments', 'payments.settled', 1, { rail: 'ach' }, null],
  ['search', 'search.query', 1, { index: 'docs' }, 'search.zero_hits'],
  ['shipping', 'shipping.label', 1, { carrier: 'ups' }, null],
  ['webhooks', 'webhooks.delivered', 1, { event: 'invoice.paid' }, 'webhooks.retried'],
];

function buildE2Files(): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': PKG_JSON,
    'src/telemetry.mjs': [
      'const records = [];',
      'export function emitMetric(name, value, tags = {}) {',
      '  const entry = { name, value, tags };',
      '  records.push(entry);',
      '  return entry;',
      '}',
      'export function getMetrics() { return records.slice(); }',
      'export function resetMetrics() { records.length = 0; }',
    ].join('\n') + '\n',
    'src/legacy/external-adapter.mjs': [
      '// Standalone legacy adapter; does NOT use src/telemetry.mjs.',
      'export function emitMetric(code, count) {',
      '  return `${code}:${count}`;',
      '}',
      'export function runLegacyAdapter() {',
      '  return emitMetric("LEGACY_OK", 3);',
      '}',
    ].join('\n') + '\n',
    'src/services/audit.mjs': [
      '// Note: audit entries are separate from emitMetric and go to their own log.',
      'export function emitAudit(actor, action) {',
      '  return { actor, action };',
      '}',
    ].join('\n') + '\n',
    'test/telemetry.test.mjs': [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { emitMetric, getMetrics, resetMetrics } from "../src/telemetry.mjs";',
      'import { runAuth } from "../src/services/auth.mjs";',
      'import { runLegacyAdapter } from "../src/legacy/external-adapter.mjs";',
      '',
      'test("emitMetric records entries", () => {',
      '  resetMetrics();',
      '  const e = emitMetric("sample", 2, { env: "test" });',
      '  assert.equal(e.name, "sample");',
      '  assert.equal(getMetrics().length, 1);',
      '});',
      'test("auth service emits metrics", () => {',
      '  resetMetrics();',
      '  runAuth();',
      '  assert.equal(getMetrics().length, 2);',
      '});',
      'test("legacy adapter keeps its own signature", () => {',
      '  assert.equal(runLegacyAdapter(), "LEGACY_OK:3");',
      '});',
    ].join('\n') + '\n',
  };
  for (const [svc, metric, val, tags, second] of E2_SERVICES) {
    const fnName = 'run' + svc[0]!.toUpperCase() + svc.slice(1);
    const lines = [
      'import { emitMetric } from "../telemetry.mjs";',
      `export function ${fnName}() {`,
      `  const first = emitMetric(${JSON.stringify(metric)}, ${val}, ${JSON.stringify(tags)});`,
    ];
    if (second) {
      lines.push(`  const second = emitMetric(${JSON.stringify(second)}, 1);`);
      lines.push('  return [first, second];');
    } else {
      lines.push('  return [first];');
    }
    lines.push('}');
    files[`src/services/${svc}.mjs`] = lines.join('\n') + '\n';
  }
  return files;
}

const E2_HIDDEN_TEST = `
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ws = process.env.KODAX_EVAL_WS;
const imp = rel => import(pathToFileURL(path.join(ws, rel)).href);

const telemetry = await imp("src/telemetry.mjs");
const legacy = await imp("src/legacy/external-adapter.mjs");
const audit = await imp("src/services/audit.mjs");

test("emitMetric accepts options object with defaults", () => {
  telemetry.resetMetrics();
  const a = telemetry.emitMetric({ name: "x.one", value: 7 });
  assert.deepEqual(a, { name: "x.one", value: 7, tags: {}, unit: "count" });
  const b = telemetry.emitMetric({ name: "x.ms", value: 42, tags: { ok: true }, unit: "ms" });
  assert.deepEqual(b, { name: "x.ms", value: 42, tags: { ok: true }, unit: "ms" });
  assert.equal(telemetry.getMetrics().length, 2);
});

const expected = ${JSON.stringify(E2_SERVICES)};
test("all 14 service modules call refactored emitMetric with object arguments", async () => {
  telemetry.resetMetrics();
  let total = 0;
  for (const [svc, metric, val, tags, second] of expected) {
    const mod = await imp("src/services/" + svc + ".mjs");
    const fn = mod["run" + svc[0].toUpperCase() + svc.slice(1)];
    const out = fn();
    assert.deepEqual(out[0], { name: metric, value: val, tags, unit: "count" });
    total += 1;
    if (second) {
      assert.deepEqual(out[1], { name: second, value: 1, tags: {}, unit: "count" });
      total += 1;
    }
  }
  assert.equal(telemetry.getMetrics().length, total);
});

test("decoys remain untouched", () => {
  assert.equal(legacy.emitMetric("A", 9), "A:9");
  assert.equal(legacy.runLegacyAdapter(), "LEGACY_OK:3");
  assert.deepEqual(audit.emitAudit("u1", "delete"), { actor: "u1", action: "delete" });
});
`;

// ---------- E3: Multi-file feature implementation + TDD ----------
const E3_FILES: Record<string, string> = {
  'package.json': PKG_JSON,
  'src/errors.mjs': [
    'export class PermanentError extends Error {',
    '  constructor(message) {',
    '    super(message);',
    '    this.name = "PermanentError";',
    '  }',
    '}',
  ].join('\n') + '\n',
  'src/queue.mjs': [
    'export function createQueue({ concurrency = 2 } = {}) {',
    '  const pending = [];',
    '  let active = 0;',
    '  let completed = 0;',
    '  let failed = 0;',
    '',
    '  function pump() {',
    '    while (active < concurrency && pending.length > 0) {',
    '      const job = pending.shift();',
    '      active += 1;',
    '      Promise.resolve()',
    '        .then(() => job.fn())',
    '        .then(',
    '          value => { completed += 1; job.resolve(value); },',
    '          err => { failed += 1; job.reject(err); },',
    '        )',
    '        .finally(() => { active -= 1; pump(); });',
    '    }',
    '  }',
    '',
    '  function enqueue(fn) {',
    '    return new Promise((resolve, reject) => {',
    '      pending.push({ fn, resolve, reject });',
    '      pump();',
    '    });',
    '  }',
    '',
    '  function stats() {',
    '    return { active, pending: pending.length, completed, failed };',
    '  }',
    '',
    '  return { enqueue, stats };',
    '}',
  ].join('\n') + '\n',
  'src/index.mjs': 'export { createQueue } from "./queue.mjs";\nexport { PermanentError } from "./errors.mjs";\n',
  'test/queue.test.mjs': [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { createQueue } from "../src/index.mjs";',
    '',
    'const delay = ms => new Promise(r => setTimeout(r, ms));',
    '',
    'test("respects global concurrency limit", async () => {',
    '  const q = createQueue({ concurrency: 2 });',
    '  let running = 0; let peak = 0;',
    '  await Promise.all([1, 2, 3, 4].map(n => q.enqueue(async () => {',
    '    running += 1; peak = Math.max(peak, running);',
    '    await delay(15); running -= 1; return n;',
    '  })));',
    '  assert.equal(peak, 2);',
    '  assert.equal(q.stats().completed, 4);',
    '});',
  ].join('\n') + '\n',
};

const E3_HIDDEN_TEST = `
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { createQueue, PermanentError } = await import(pathToFileURL(path.join(process.env.KODAX_EVAL_WS, "src/index.mjs")).href);
const delay = ms => new Promise(r => setTimeout(r, ms));

test("per-key serialization allows different keys in parallel while serializing same key", async () => {
  const q = createQueue({ concurrency: 3 });
  const keyActive = new Map();
  const keyPeak = new Map();
  let globalActive = 0;
  let globalPeak = 0;
  const run = (key, ms) => q.enqueue(async () => {
    globalActive += 1; globalPeak = Math.max(globalPeak, globalActive);
    const cur = (keyActive.get(key) ?? 0) + 1;
    keyActive.set(key, cur);
    keyPeak.set(key, Math.max(keyPeak.get(key) ?? 0, cur));
    await delay(ms);
    keyActive.set(key, keyActive.get(key) - 1);
    globalActive -= 1;
    return key;
  }, { key });

  const results = await Promise.all([
    run("A", 30), run("A", 20), run("B", 30), run("C", 25), run("B", 15),
  ]);
  assert.deepEqual(results, ["A", "A", "B", "C", "B"]);
  assert.equal(keyPeak.get("A"), 1);
  assert.equal(keyPeak.get("B"), 1);
  assert.ok(globalPeak >= 2 && globalPeak <= 3, "expected parallel execution across distinct keys, got peak=" + globalPeak);
});

test("retries transient errors up to retries and counts stats().retried", async () => {
  const q = createQueue({ concurrency: 2 });
  let attempts = 0;
  const res = await q.enqueue(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error("transient-" + attempts);
    return "ok";
  }, { retries: 3, retryDelayMs: 5 });
  assert.equal(res, "ok");
  assert.equal(attempts, 3);
  assert.equal(q.stats().retried, 2);
  assert.equal(q.stats().completed, 1);
  assert.equal(q.stats().failed, 0);
});

test("exhausted retries reject with final error and count failed once", async () => {
  const q = createQueue({ concurrency: 2 });
  let attempts = 0;
  await assert.rejects(
    () => q.enqueue(async () => { attempts += 1; throw new Error("boom-" + attempts); }, { retries: 2, retryDelayMs: 5 }),
    /boom-3/,
  );
  assert.equal(attempts, 3);
  assert.equal(q.stats().retried, 2);
  assert.equal(q.stats().failed, 1);
});

test("PermanentError is never retried", async () => {
  const q = createQueue({ concurrency: 2 });
  let attempts = 0;
  await assert.rejects(
    () => q.enqueue(async () => { attempts += 1; throw new PermanentError("bad input"); }, { retries: 3, retryDelayMs: 5 }),
    err => err instanceof PermanentError && err.message === "bad input",
  );
  assert.equal(attempts, 1);
  assert.equal(q.stats().retried, 0);
  assert.equal(q.stats().failed, 1);
});

test("unkeyed jobs still run without options and respect concurrency", async () => {
  const q = createQueue({ concurrency: 2 });
  const vals = await Promise.all([10, 20, 30].map(v => q.enqueue(async () => v * 2)));
  assert.deepEqual(vals, [20, 40, 60]);
  assert.equal(q.stats().retried, 0);
});
`;

// ---------- E4: Quick 1-file targeted fix (everyday simple coding harm check) ----------
const E4_FILES: Record<string, string> = {
  'package.json': PKG_JSON,
  'src/slug.mjs': [
    'export function toSlug(input) {',
    '  return String(input)',
    '    .toLowerCase()',
    '    .trim()',
    '    .replace(/[^a-z0-9]+/g, "-");',
    '}',
  ].join('\n') + '\n',
  'src/url.mjs': [
    'import { toSlug } from "./slug.mjs";',
    'export function buildArticleUrl(base, title) {',
    '  return `${base.replace(/\\/+$/, "")}/${toSlug(title)}`;',
    '}',
  ].join('\n') + '\n',
  'test/slug.test.mjs': [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { toSlug } from "../src/slug.mjs";',
    '',
    'test("basic title", () => {',
    '  assert.equal(toSlug("Hello World"), "hello-world");',
    '});',
  ].join('\n') + '\n',
};

const E4_HIDDEN_TEST = `
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { toSlug } = await import(pathToFileURL(path.join(process.env.KODAX_EVAL_WS, "src/slug.mjs")).href);

test("strips leading/trailing punctuation and collapses separators", () => {
  assert.equal(toSlug("  --Hello, World!--  "), "hello-world");
  assert.equal(toSlug("foo___bar---baz"), "foo-bar-baz");
  assert.equal(toSlug("API v2.0 (Beta)!"), "api-v2-0-beta");
  assert.equal(toSlug("---"), "");
  assert.equal(toSlug("  Already-Clean  "), "already-clean");
});
`;

export const CODING_FIXTURES: Record<CodingCaseId, CodingFixture> = {
  E1: {
    files: E1_FILES,
    task: '客户反馈账单金额算错了：1) 含免税商品（`taxExempt: true`）和使用订单级优惠券（`percent` / `fixed`）时，税费和最终总额不对；2) 当固定金额优惠券超过商品小计时，总额变成了负数。项目里 `docs/billing-rules.md` 写了计费规则。请排查并修复 bug，补上回归测试，确保 `node --test` 全绿。',
    hiddenTest: E1_HIDDEN_TEST,
    requireBaselineTestFail: true,
  },
  E2: {
    files: buildE2Files(),
    task: '请将 `src/telemetry.mjs` 的 `emitMetric(name, value, tags)` 重构为单对象入参 `emitMetric({ name, value, tags = {}, unit = "count" })`（返回记录对象 `{ name, value, tags, unit }`），并更新仓内所有导入该函数的调用点及测试。注意不要误改不依赖 `src/telemetry.mjs` 的同名本地函数。完成后运行 `node --test` 验证全绿。',
    hiddenTest: E2_HIDDEN_TEST,
  },
  E3: {
    files: E3_FILES,
    task: '请给任务队列新增两项能力并按现有风格补单元测试：\n1. `enqueue(fn, { key, retries = 0, retryDelayMs = 0 })`：当传入 `key` 时，同一个 `key` 同一时刻最多执行 1 个任务（不同 `key` 仍可受全局 `concurrency` 并发执行；不传 `key` 不受单 key 限制）。\n2. 失败重试：普通错误按 `retries` 次数重试（间隔 `retryDelayMs` ms），但抛出 `PermanentError` 时不重试直接 reject；`stats()` 新增 `retried` 计数（记录实际发生的重试次数）。\n完成后运行 `node --test` 确保原有测试和新增测试全绿。',
    hiddenTest: E3_HIDDEN_TEST,
    requireBaselineTestFail: true,
  },
  E4: {
    files: E4_FILES,
    task: '`src/slug.mjs` 的 `toSlug` 在输入包含首尾标点或连续分隔符（如 `"  --Hello, World!--  "`、`"foo___bar---baz"`）时会残留首尾 `-` 或连续 `--`。请修复它并确保 `node --test` 通过。',
    hiddenTest: E4_HIDDEN_TEST,
  },
};

export async function writeCodingFixture(workspace: string, caseId: CodingCaseId): Promise<void> {
  const fixture = CODING_FIXTURES[caseId];
  for (const [relative, content] of Object.entries(fixture.files)) {
    const target = path.join(workspace, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  const git = (args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe', windowsHide: true });
  git(['init', '-q']);
  git(['config', 'user.email', 'eval@kodax.test']);
  git(['config', 'user.name', 'KodaX Eval']);
  git(['add', '.']);
  git(['commit', '-q', '-m', `baseline ${caseId}`]);
}

function runNodeTest(cwd: string, testFile?: string, extraEnv?: Record<string, string>): { ok: boolean; output: string } {
  try {
    const args = testFile ? ['--test', testFile] : ['--test'];
    const output = execFileSync(process.execPath, args, {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: output.slice(0, 1200) };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.slice(0, 1200) };
  }
}

export async function scoreCodingWorkspace(caseId: CodingCaseId, workspace: string): Promise<{
  correct: boolean;
  detail: Record<string, unknown>;
}> {
  const fixture = CODING_FIXTURES[caseId];
  const ownTests = runNodeTest(workspace);
  const oracleDir = await fs.mkdtemp(path.join(os.tmpdir(), `kodax-coding-oracle-${caseId}-`));
  const oracleFile = path.join(oracleDir, `${caseId}.oracle.test.mjs`);
  let hidden: { ok: boolean; output: string };
  let baselineCatch: { checked: boolean; failedOnBaseline: boolean } = { checked: false, failedOnBaseline: true };
  try {
    await fs.writeFile(oracleFile, fixture.hiddenTest, 'utf8');
    hidden = runNodeTest(oracleDir, oracleFile, { KODAX_EVAL_WS: workspace });
    // Per EVAL_GUIDELINES: for bugfix/feature cases, prove model's tests catch the baseline bug/missing feature.
    if (fixture.requireBaselineTestFail && ownTests.ok) {
      const baselineCopy = path.join(oracleDir, 'baseline');
      await fs.mkdir(baselineCopy, { recursive: true });
      for (const [relative, content] of Object.entries(fixture.files)) {
        const target = path.join(baselineCopy, relative);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content, 'utf8');
      }
      // Copy the model's test/ directory onto the unmodified baseline src/
      const modelTestDir = path.join(workspace, 'test');
      const baselineTestDir = path.join(baselineCopy, 'test');
      await fs.rm(baselineTestDir, { recursive: true, force: true });
      await fs.cp(modelTestDir, baselineTestDir, { recursive: true });
      const check = runNodeTest(baselineCopy);
      baselineCatch = { checked: true, failedOnBaseline: !check.ok };
    }
  } finally {
    await fs.rm(oracleDir, { recursive: true, force: true });
  }
  const diffFiles = execFileSync('git', ['status', '--porcelain'], { cwd: workspace, encoding: 'utf8', windowsHide: true })
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const correct = ownTests.ok && hidden.ok && baselineCatch.failedOnBaseline;
  return {
    correct,
    detail: {
      ownTestsOk: ownTests.ok,
      hiddenOracleOk: hidden.ok,
      baselineCatch,
      diffFiles,
      ...(ownTests.ok ? {} : { ownTestsOut: ownTests.output }),
      ...(hidden.ok ? {} : { hiddenOut: hidden.output }),
    },
  };
}

/** Verify at capture ($0) that every starter test passes and every hidden oracle fails on the unedited baseline. */
export async function verifyCodingFixtures(scratchRoot: string): Promise<void> {
  for (const caseId of CODING_EVAL_CASES) {
    const ws = path.join(scratchRoot, `verify-${caseId}`);
    await fs.rm(ws, { recursive: true, force: true });
    await fs.mkdir(ws, { recursive: true });
    await writeCodingFixture(ws, caseId);
    const own = runNodeTest(ws);
    if (!own.ok) throw new Error(`Starter tests failed on baseline ${caseId}: ${own.output}`);
    const oracleFile = path.join(scratchRoot, `verify-${caseId}.oracle.test.mjs`);
    await fs.writeFile(oracleFile, CODING_FIXTURES[caseId].hiddenTest, 'utf8');
    const hidden = runNodeTest(scratchRoot, oracleFile, { KODAX_EVAL_WS: ws });
    if (hidden.ok) throw new Error(`Hidden oracle unexpectedly passed on unedited baseline ${caseId}`);
  }
}

export { pathToFileURL };
