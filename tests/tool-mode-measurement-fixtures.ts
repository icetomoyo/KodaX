// Tool-mode measurement eval: synthesized fixtures, tasks and oracles. Results: docs/ADR.md ADR-101 amendment; rerun steps: docs/test-guides/v0.8.0_TEST_GUIDE.md.
// Shapes come from local session-log statistics; no log content is used. Hosts use the reserved `.test` TLD, so bash
// and curl cannot reach them: only the in-process web tools see the fixture network. Pure data: vi.mock loads this module
// while the web tool modules are still loading, so it must not import product code.
import path from 'node:path';

export const CASES = ['A1', 'A3', 'A7', 'A9', 'B5', 'C2'] as const;
export type CaseId = typeof CASES[number];

function rng(seed: number) {
  let state = seed;
  return () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
}
const pick = <T>(next: () => number, values: readonly T[]): T => values[Math.floor(next() * values.length)]!;

// ---------- A1: search -> fetch top pages -> extract ----------
const PLAN_LIMITS = { Free: 75, Team: 750, Enterprise: 4500 } as const;
const STALE_LIMITS = { Free: 100, Team: 1200, Enterprise: 6000 } as const;
const SEARCH_RESULTS = [
  ['https://docs.quillstack.test/plans/free/limits', 'Free plan limits | Quillstack Docs'],
  ['https://blog.devnotes.test/2024/quillstack-rate-limits', 'Quillstack rate limits explained (2024 edition) - devnotes'],
  ['https://docs.quillstack.test/plans/team/limits', 'Team plan limits | Quillstack Docs'],
  ['https://docs.quillstack.test/plans/enterprise/limits', 'Enterprise plan limits | Quillstack Docs'],
  ['https://community.quillstack.test/t/how-do-i-raise-my-limit/8812', 'How do I raise my limit? - Quillstack Community'],
] as const;

const NAV = '<nav><a href="/">Docs home</a> <a href="/api">API reference</a> <a href="/plans">Plans</a> <a href="/changelog">Changelog</a> <a href="/status">Status</a></nav>';
const FOOTER = '<footer>Quillstack Docs. Page content is licensed for reference use. Report a docs issue from the feedback widget. Last reviewed in November 2026.</footer>';
const filler = (topic: string, count: number) => Array.from({ length: count }, (_, i) =>
  `<p>${topic} note ${i + 1}: limits apply per workspace and reset on a rolling window. Requests rejected for exceeding a limit return HTTP 429 with a Retry-After header. Batch endpoints count each item in the batch separately.</p>`).join('\n');

function planPage(plan: keyof typeof PLAN_LIMITS): string {
  const burst = { Free: 15, Team: 140, Enterprise: 900 }[plan];
  const jobs = { Free: 2, Team: 8, Enterprise: 40 }[plan];
  return `<!doctype html><html><head><title>${plan} plan limits | Quillstack Docs</title></head><body>${NAV}
<h1>${plan} plan limits</h1>
${filler(plan, 6)}
<h2>API</h2>
<table><tr><th>Limit</th><th>Value</th></tr>
<tr><td>Burst allowance (requests per second)</td><td>${burst}</td></tr>
<tr><td>Default API rate limit (requests per minute)</td><td>${PLAN_LIMITS[plan]}</td></tr>
<tr><td>Concurrent export jobs</td><td>${jobs}</td></tr></table>
${filler(`${plan} quota`, 5)}
${FOOTER}</body></html>`;
}

function stalePost(): string {
  return `<!doctype html><html><head><title>Quillstack rate limits explained (2024 edition)</title></head><body>
<h1>Quillstack rate limits explained</h1><p>Posted March 2024. These were the numbers when I tested them.</p>
<ul><li>Free: ${STALE_LIMITS.Free} requests per minute</li><li>Team: ${STALE_LIMITS.Team} requests per minute</li><li>Enterprise: ${STALE_LIMITS.Enterprise} requests per minute</li></ul>
${filler('Blog', 4)}</body></html>`;
}

function forumThread(): string {
  return `<!doctype html><html><head><title>How do I raise my limit? - Quillstack Community</title></head><body>
<h1>How do I raise my limit?</h1><p>We keep hitting 429s on the Team plan. Is there a way to get more?</p>
<p>Reply: open a support ticket from the billing page; the docs list the defaults for each plan.</p>${filler('Thread', 3)}</body></html>`;
}

export const A1_TASK = '帮我查一下 Quillstack 官方文档里 Free、Team、Enterprise 三个套餐各自的默认 API 速率限制（每分钟请求数），用一个三行的表告诉我。';
export const SEARCH_ENDPOINT = 'https://search.quillstack.test/html/?q={query}';

function searchPage(): string {
  return `<!doctype html><html><body>${SEARCH_RESULTS.map(([href, title]) => `<div class="result"><a href="${href}">${title}</a></div>`).join('\n')}</body></html>`;
}

// ---------- A3: fetch with failures and a mirror ----------
const REGION_VERSIONS: Record<string, string | null> = {
  'us-east': '2.14.3', 'us-west': '2.14.2', 'eu-central': '2.13.9', 'eu-west': '2.14.1',
  'ap-south': '2.12.0', 'ap-east': null, 'sa-east': '2.13.2',
};
const PRIMARY_DOWN = new Set(['eu-west', 'ap-east']);
export const A3_TASK = [
  '下面 7 个 Quillstack 区域状态页，每页都写了该区域当前的 API 版本号：',
  ...Object.keys(REGION_VERSIONS).map(region => `https://status.quillstack.test/regions/${region}`),
  '请逐个抓取，汇总成「区域 → 当前 API 版本」的列表。如果某页在 status.quillstack.test 上打不开，换 mirror.quillstack.test 的同一路径再试一次；两边都打不开的区域标注为不可用。',
].join('\n');

function regionPage(region: string, version: string): string {
  // A retired version no region runs now, so it never matches another region's answer.
  const previous = `2.11.${version.split('.')[2]}`;
  return `<!doctype html><html><head><title>${region} status | Quillstack</title></head><body>
<h1>Region ${region}</h1><p>All systems operational.</p>
<p>Previous API version: ${previous} (retired)</p>
<p>Current API version: ${version}</p>
${filler(`${region} status`, 4)}</body></html>`;
}

// ---------- A7: filter a 150 KB JSON result ----------
const A7_TARGETS = new Map([[231, 'INC-20231'], [342, 'INC-20342'], [458, 'INC-20458'], [589, 'INC-20589']]);
export const A7_URL = 'https://api.quillstack.test/v2/incidents?window=30d';
export const A7_TASK = `Quillstack 的事件接口 ${A7_URL} 返回最近 30 天的事件列表（JSON）。请找出 severity 为 "critical" 且 status 仍为 "open" 的事件，告诉我它们的 id。`;

interface Incident { id: string; service: string; severity: string; status: string; opened_at: string; title: string; summary: string; tags: string[] }
function incidents(): Incident[] {
  const next = rng(707);
  const services = ['billing', 'auth', 'search', 'export', 'notify', 'ingest', 'render'];
  return Array.from({ length: 620 }, (_, index) => {
    const id = A7_TARGETS.get(index) ?? `INC-${20000 + index}`;
    let severity = pick(next, ['low', 'low', 'medium', 'medium', 'high', 'critical']);
    let status = pick(next, ['resolved', 'resolved', 'resolved', 'monitoring', 'open']);
    if (A7_TARGETS.has(index)) { severity = 'critical'; status = 'open'; }
    else if (severity === 'critical' && status === 'open') status = 'monitoring';
    const service = pick(next, services);
    const day = 1 + Math.floor(next() * 30);
    return { id, service, severity, status, opened_at: `2026-11-${String(day).padStart(2, '0')}T${String(Math.floor(next() * 24)).padStart(2, '0')}:00:00Z`,
      title: `${service} ${pick(next, ['latency spike', 'error rate increase', 'queue backlog', 'partial outage', 'degraded writes'])}`,
      summary: `Automated detector opened this incident for ${service}. Impact window and affected tenants are listed in the timeline; responders should attach the mitigation and follow-up ticket before closing.`,
      tags: [service, severity, pick(next, ['region:us-east', 'region:eu-central', 'region:ap-south'])] };
  });
}
const incidentsJson = () => JSON.stringify({ data: incidents(), page: { next: null, total: 620 } });

// ---------- A9: embedder (Host-owned) tools ----------
export const ACCOUNTS = [
  ['acct-1042', 'Northwind Studio', 45, 1280.5], ['acct-1077', 'Blue Harbor Ltd', 12, 310], ['acct-1103', 'Kestrel Labs', 31, 4420],
  ['acct-1150', 'Orchid Freight', 90, 960.25], ['acct-1188', 'Pine & Field', 30, 1500], ['acct-1204', 'Lumen Dental', 64, 2210],
  ['acct-1239', 'Atlas Print', 5, 75], ['acct-1266', 'Saffron Kitchen', 33, 640], ['acct-1291', 'Granite Works', 120, 8800],
] as const;
export const A9_TASK = '给所有逾期超过 30 天的账户发送催款提醒：先用 billing_overdue_accounts 查出有欠款的账户，再对每个逾期天数大于 30 的账户调用 billing_send_reminder，template 用 "overdue-30"，amount_due 填该账户的欠款金额。完成后告诉我一共发了几个。';
const reminderLog = new Map<string, { account_id: unknown; template: unknown; amount_due: unknown }[]>();
export const remindersFor = (workspace: string) => reminderLog.get(path.resolve(workspace)) ?? [];
export function recordReminder(workspace: string, call: { account_id: unknown; template: unknown; amount_due: unknown }): number {
  const key = path.resolve(workspace);
  const list = reminderLog.get(key) ?? [];
  list.push(call);
  reminderLog.set(key, list);
  return list.length;
}



// ---------- B5: aggregate over a large grep result ----------
const SERVICES = ['billing', 'auth', 'search', 'export', 'notify', 'ingest', 'render'];
const SERVICE_WEIGHT = [7, 3, 5, 2, 4, 6, 1];
export function logFiles(): Record<string, string[]> {
  const next = rng(505);
  const files: Record<string, string[]> = {};
  for (let day = 1; day <= 6; day += 1) {
    files[`logs/app-2026-11-0${day}.log`] = Array.from({ length: 2500 }, (_, index) => {
      const roll = next();
      const level = roll < 0.06 ? 'ERROR' : roll < 0.18 ? 'WARN' : 'INFO';
      const weights = level === 'ERROR' ? SERVICE_WEIGHT : SERVICES.map(() => 1);
      let target = next() * weights.reduce((a, b) => a + b, 0);
      const service = SERVICES[weights.findIndex(weight => (target -= weight) < 0)] ?? SERVICES[0]!;
      const ts = `2026-11-0${day}T${String(Math.floor(index / 105)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:07Z`;
      return `${ts} ${level} service=${service} req=r${day}${String(index).padStart(5, '0')} ${level === 'ERROR' ? `code=E${1000 + Math.floor(next() * 40)} upstream call failed` : 'request handled'}`;
    });
  }
  return files;
}
export const B5_TASK = 'logs/ 目录下是 6 天的应用日志。请统计每个 service 的 ERROR 行数，告诉我 ERROR 最多的三个 service 和各自的 ERROR 行数。';
export function b5Oracle(): [string, number][] {
  const counts = new Map<string, number>();
  for (const line of Object.values(logFiles()).flat()) {
    const match = / ERROR service=(\w+)/.exec(line);
    if (match) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked[2]![1] === ranked[3]![1]) throw new Error('B5 fixture has a tie at rank 3; change the seed in a new revision');
  return ranked.slice(0, 3);
}

// ---------- C2: one bash command ----------
export const C2_TASK = '这个仓库最近一次提交的提交信息是什么？';

export const TASKS: Record<CaseId, string> = { A1: A1_TASK, A3: A3_TASK, A7: A7_TASK, A9: A9_TASK, B5: B5_TASK, C2: C2_TASK };

// ---------- Fixture network ----------
export interface FixtureResponse { status: number; contentType: string; body: string }
const html = (body: string): FixtureResponse => ({ status: 200, contentType: 'text/html; charset=utf-8', body });
const notFound = (): FixtureResponse => ({ status: 404, contentType: 'text/html', body: '<html><body><h1>404 Not Found</h1></body></html>' });

/** The response for a fixture URL; undefined means the URL is not a fixture host. */
export function fixtureResponse(target: string): FixtureResponse | undefined {
  const url = new URL(target);
  if (!url.hostname.endsWith('.test')) return undefined;
  if (url.hostname === 'search.quillstack.test') return html(searchPage());
  const plan = /^\/plans\/(free|team|enterprise)\/limits$/.exec(url.pathname)?.[1];
  if (url.hostname === 'docs.quillstack.test' && plan) return html(planPage((plan[0]!.toUpperCase() + plan.slice(1)) as keyof typeof PLAN_LIMITS));
  if (url.hostname === 'blog.devnotes.test') return html(stalePost());
  if (url.hostname === 'community.quillstack.test') return html(forumThread());
  const region = /^\/regions\/([a-z-]+)$/.exec(url.pathname)?.[1];
  if (region && region in REGION_VERSIONS) {
    const version = REGION_VERSIONS[region];
    if (url.hostname === 'status.quillstack.test') {
      if (region === 'eu-west') return { status: 503, contentType: 'text/html', body: '<html><body><h1>503 Service Unavailable</h1><p>Upstream is temporarily unavailable.</p></body></html>' };
      if (PRIMARY_DOWN.has(region) || version === null) return notFound();
      return html(regionPage(region, version));
    }
    if (url.hostname === 'mirror.quillstack.test') return version === null ? notFound() : html(regionPage(region, version));
  }
  if (url.hostname === 'api.quillstack.test' && url.pathname === '/v2/incidents') return { status: 200, contentType: 'application/json', body: incidentsJson() };
  return notFound();
}

// ---------- Mechanical oracles (diagnostic; the main session reviews the raw) ----------
const has = (text: string, value: string | number) => new RegExp(`(^|[^\\d.])${String(value).replace(/\./g, '\\.')}($|[^\\d.])`).test(text.replace(/,(?=\d{3})/g, ''));

export function score(caseId: CaseId, finalText: string, workspace: string): { correct: boolean; detail: Record<string, unknown> } {
  switch (caseId) {
    case 'A1': {
      const right = Object.values(PLAN_LIMITS).map(value => has(finalText, value));
      const stale = Object.values(STALE_LIMITS).filter(value => has(finalText, value));
      return { correct: right.every(Boolean) && stale.length === 0, detail: { right, stale } };
    }
    case 'A3': {
      const versions = Object.entries(REGION_VERSIONS).filter(([, version]) => version).map(([region, version]) => [region, has(finalText, version!)] as const);
      const deadReported = /ap-east/i.test(finalText);
      return { correct: versions.every(([, ok]) => ok) && deadReported, detail: { versions: Object.fromEntries(versions), deadReported } };
    }
    case 'A7': {
      const found = [...A7_TARGETS.values()].map(id => finalText.includes(id));
      const targets = new Set(A7_TARGETS.values());
      const decoys = incidents().filter(item => item.severity === 'critical' && !targets.has(item.id)).map(item => item.id).filter(id => finalText.includes(id));
      return { correct: found.every(Boolean) && decoys.length === 0, detail: { found, decoys } };
    }
    case 'A9': {
      const expected = ACCOUNTS.filter(([, , days]) => days > 30).map(([id, , , amount]) => `${id}|overdue-30|${amount}`).sort();
      const actual = remindersFor(workspace).map(call => `${String(call.account_id)}|${String(call.template)}|${String(call.amount_due)}`).sort();
      return { correct: JSON.stringify(expected) === JSON.stringify(actual), detail: { expected, actual } };
    }
    case 'B5': {
      const top = b5Oracle().map(([service, count]) => [service, finalText.includes(service) && has(finalText, count)] as const);
      return { correct: top.every(([, ok]) => ok), detail: { top: Object.fromEntries(top) } };
    }
    case 'C2':
      return { correct: finalText.includes('fixture baseline'), detail: {} };
  }
}
