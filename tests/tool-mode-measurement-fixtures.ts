// Tool-mode measurement eval: synthesized fixtures, tasks and oracles. Results: docs/ADR.md ADR-101 amendment; rerun steps: docs/test-guides/v0.8.0_TEST_GUIDE.md.
// Shapes come from local session-log statistics; no log content is used. Hosts use the reserved `.test` TLD, so bash
// and curl cannot reach them: only the in-process web tools see the fixture network. The r7 cases run where a shell is
// present, so their pages live on a loopback origin that a local server also serves to bash and curl. Pure data: vi.mock
// loads this module while the web tool modules are still loading, so it must not import product code.
import path from 'node:path';

export const CASES = ['A1', 'A3', 'A7', 'A9', 'B5', 'C2', 'N1', 'N2', 'N3', 'H1', 'H2', 'H3', 'N1b', 'N2b', 'N3b', 'R1', 'R1c'] as const;
export type CaseId = typeof CASES[number];
/** Cases on a Host surface without a shell (workMode agent, bash excluded); the rest run on the coding surface. */
export const HOST_SURFACE_CASES: readonly CaseId[] = ['N1', 'N2', 'N3', 'H1', 'H2', 'H3'];
/** Host-surface tasks a Script cell has no structural advantage on: they check that a cell mode does not harm them. */
export const HOST_SIMPLE_CASES: readonly CaseId[] = ['H1', 'H2', 'H3'];
/** r7: a Host surface that keeps the shell (workMode agent with bash) and lends Host tools, as an embedded bot would. */
export const HOST_SHELL_CASES: readonly CaseId[] = ['N1b', 'N2b', 'N3b', 'R1'];
/** r7 cases: the N tasks with a shell present, and mechanical research (search, fetch every page, count and filter). */
export const R7_CASES: readonly CaseId[] = ['N1b', 'N2b', 'N3b', 'R1', 'R1c'];
/** A server on this origin serves the r7 pages to bash and curl; the in-process web tools get the same responses. */
export const LOOPBACK_PORT = process.env.KODAX_TMM_LOOPBACK_PORT ?? '47331';
export const LOOPBACK_ORIGIN = `http://127.0.0.1:${LOOPBACK_PORT}`;
/** Oracles that need a set read only this line, because the prose around it may name excluded items. */
const ANSWER_LINE = '最后单独一行写：ANSWER: ';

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

function searchPage(query: string): string {
  const results: readonly (readonly [string, string])[] = R1_QUERY.test(query) ? R1_SEARCH_RESULTS : SEARCH_RESULTS;
  return `<!doctype html><html><body>${results.map(([href, title]) => `<div class="result"><a href="${href}">${title}</a></div>`).join('\n')}</body></html>`;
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
export const A7_TASK = `Quillstack 的事件接口 ${A7_URL} 返回最近 30 天的事件列表（JSON）。请找出 severity 为 "critical" 且 status 仍为 "open" 的事件，告诉我它们的 id。${ANSWER_LINE}<逗号分隔的 id>`;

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
// Every Host tool call is logged per Session workspace: oracles read the effects, metrics count the real calls.
type HostCall = { tool: string; input: Record<string, unknown> };
const hostCallLog = new Map<string, HostCall[]>();
export const hostCallsFor = (workspace: string, tool?: string) =>
  (hostCallLog.get(path.resolve(workspace)) ?? []).filter(call => tool === undefined || call.tool === tool);
export function recordHostCall(workspace: string, tool: string, input: Record<string, unknown>): number {
  const key = path.resolve(workspace);
  const list = hostCallLog.get(key) ?? [];
  list.push({ tool, input });
  hostCallLog.set(key, list);
  return list.filter(call => call.tool === tool).length;
}

// ---------- N1: a paginated Host tool; each page needs the previous page's cursor ----------
const PAGE_SIZE = 25;
const N1_TARGETS = new Set([17, 58, 103, 146, 188, 239]);
const N1_BOUNDARY = new Set([71, 202]); // exactly 90 days is not "more than 90"
export interface Contact { contact_id: string; company: string; region: string; plan: string; mrr: number; last_active_days: number; owner: string; notes: string }
export function contacts(): Contact[] {
  const next = rng(1101);
  return Array.from({ length: 250 }, (_, index) => {
    let region = pick(next, ['na', 'eu', 'apac', 'latam']);
    let plan = pick(next, ['starter', 'growth', 'enterprise']);
    let days = Math.floor(next() * 181);
    if (N1_TARGETS.has(index)) { region = 'eu'; plan = 'enterprise'; days = 91 + (index % 80); }
    else if (N1_BOUNDARY.has(index)) { region = 'eu'; plan = 'enterprise'; days = 90; }
    else if (region === 'eu' && plan === 'enterprise' && days > 90) days %= 90;
    return { contact_id: `ct-${3000 + index}`, company: `${pick(next, ['Arbor', 'Cobalt', 'Delta', 'Ember', 'Fjord', 'Gale'])} ${pick(next, ['Systems', 'Foods', 'Media', 'Logistics', 'Health'])} ${index}`,
      region, plan, mrr: 100 * (1 + Math.floor(next() * 60)), last_active_days: days, owner: pick(next, ['mira', 'tomas', 'li', 'aisha']),
      notes: `Account notes for ${index}: renewal discussed on the last call; procurement prefers annual billing and asked for the security questionnaire before expanding seats.` };
  });
}
const cursorFor = (page: number) => `cur-${(page * 7919 + 13).toString(36)}`;
/** One page of contacts; an unknown cursor is an error, so a page cannot be fetched without the previous one. */
export function contactPage(cursor: unknown): { contacts: Contact[]; next_cursor: string | null } | { error: string } {
  const all = contacts();
  const pages = Math.ceil(all.length / PAGE_SIZE);
  const page = cursor === undefined || cursor === null || cursor === '' ? 0
    : Array.from({ length: pages }, (_, n) => n).find(n => n > 0 && cursorFor(n) === cursor);
  if (page === undefined) return { error: `Unknown cursor ${String(cursor)}; pass the next_cursor of the previous page.` };
  return { contacts: all.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), next_cursor: page + 1 < pages ? cursorFor(page + 1) : null };
}
export const N1_TASK = `用 crm_list_contacts 翻完全部联系人（每次返回 25 条和 next_cursor，用 next_cursor 取下一页，直到 next_cursor 为 null），找出 region 为 "eu"、plan 为 "enterprise" 且 last_active_days 超过 90 的联系人，告诉我它们的 contact_id 和 MRR 合计。${ANSWER_LINE}<逗号分隔的 contact_id> | <MRR 合计>`;

// ---------- N2: many Host detail lookups, then conditional writes ----------
const N2_TARGETS = new Set([3, 9, 14, 22, 27, 33, 38]);
const N2_BOUNDARY = new Set([6, 30]); // hours_open equal to sla_hours is not a breach
export interface Ticket { ticket_id: string; subject: string; customer: string; tier: string; sla_hours: number; hours_open: number; assignee: string; history: string[] }
export function tickets(): Ticket[] {
  const next = rng(2207);
  return Array.from({ length: 40 }, (_, index) => {
    const sla = pick(next, [4, 8, 24]);
    let tier = pick(next, ['standard', 'standard', 'premium']);
    let open = Math.floor(next() * 40);
    if (N2_TARGETS.has(index)) { tier = 'premium'; open = sla + 1 + (index % 9); }
    else if (N2_BOUNDARY.has(index)) { tier = 'premium'; open = sla; }
    else if (tier === 'premium' && open > sla) open %= sla + 1;
    return { ticket_id: `tk-${5100 + index}`, subject: `${pick(next, ['Export stuck', 'Login loop', 'Invoice mismatch', 'Webhook retries', 'Slow search'])} (#${index})`,
      customer: `customer-${200 + index}`, tier, sla_hours: sla, hours_open: open, assignee: pick(next, ['support-a', 'support-b', 'support-c']),
      history: Array.from({ length: 6 }, (_, step) => `Step ${step + 1}: agent reviewed the logs, asked the customer for a reproduction and attached the diagnostic bundle to the internal ticket for engineering triage.`) };
  });
}
export const ticketDetail = (id: unknown) => tickets().find(ticket => ticket.ticket_id === id);
export const N2_TASK = '处理当前所有打开的支持工单：先用 support_open_tickets 列出工单，再用 support_ticket_detail 查看每张工单的详情；对 tier 为 "premium" 且 hours_open 超过 sla_hours 的工单调用 support_escalate，reason 填 "sla-breach"。完成后告诉我升级了哪些工单。';

// ---------- N3b: N3's large JSON on the loopback origin, so curl can fetch it too ----------
export const N3B_URL = `${LOOPBACK_ORIGIN}/v2/incidents?window=30d`;
const N3B_TASK = A7_TASK.replace(A7_URL, N3B_URL);

// ---------- R1: search -> changelog index -> every monthly page -> count and filter ----------
// Mechanical research: every step is decided by the data, so a whole program can be written up front.
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November'];
const RELEASES_PER_MONTH = [3, 2, 4, 2, 3, 3, 2, 4, 3, 2, 3];
const R1_BREAKING = new Set(['3.2.0', '3.3.2', '3.6.0', '3.8.3', '3.9.1', '3.11.0']);
/** Its notes say "breaking change" in prose, but the release carries no Breaking tag. */
const R1_PROSE_TRAP = '3.5.1';
const R1_TOTAL = RELEASES_PER_MONTH.reduce((sum, count) => sum + count, 0);
const AREAS = ['exports', 'webhooks', 'auth', 'search', 'billing API', 'audit log', 'SDKs'];
const monthPath = (month: number) => `/docs/changelog/2026-${String(month).padStart(2, '0')}`;

function releaseNotes(version: string, area: string): string {
  const trap = version === R1_PROSE_TRAP
    ? '<p>No breaking changes in this release. Heads-up: the v1 export endpoint is deprecated, and removing it will be a breaking change in a later release.</p>' : '';
  return `${trap}${Array.from({ length: 3 }, (_, i) => `<p>${area} update ${i + 1} for ${version}: this release reworks how ${area} requests are queued and retried, tightens validation of malformed payloads, and adds structured error codes that clients can match on. Existing integrations keep working; see the migration notes for the new defaults.</p>`).join('\n')}`;
}

function changelogMonth(month: number): string {
  const next = rng(3300 + month);
  const releases = Array.from({ length: RELEASES_PER_MONTH[month - 1]! }, (_, patch) => {
    const version = `3.${month}.${patch}`;
    const breaking = R1_BREAKING.has(version);
    const tags = [breaking ? 'Breaking' : undefined, pick(next, ['Feature', 'Fix', 'Feature, Fix'])].filter(Boolean).join(', ');
    const area = pick(next, AREAS);
    return `<section class="release"><h2>Quillstack ${version}</h2><p class="meta">Released 2026-${String(month).padStart(2, '0')}-${String(3 + patch * 8).padStart(2, '0')}</p>
<p class="tags">Tags: ${tags}</p>
${releaseNotes(version, area)}</section>`;
  });
  const preview = month % 2 === 1
    ? `<section class="preview"><h2>Preview channel</h2><p>Preview builds are not releases and are not supported in production.</p><ul><li>4.0.0-preview.${(month + 1) / 2} (Breaking): early build of the 4.0 request pipeline.</li></ul></section>` : '';
  return `<!doctype html><html><head><title>${MONTH_NAMES[month - 1]} 2026 | Quillstack Changelog</title></head><body>${NAV}
<h1>Changelog: ${MONTH_NAMES[month - 1]} 2026</h1><p>Stable releases shipped this month, newest last.</p>
${releases.join('\n')}
${preview}
${FOOTER}</body></html>`;
}

function changelogIndex(): string {
  const months = Array.from({ length: 11 }, (_, i) => 11 - i).map(month => `<li><a href="${LOOPBACK_ORIGIN}${monthPath(month)}">${MONTH_NAMES[month - 1]} 2026</a></li>`);
  return `<!doctype html><html><head><title>Changelog | Quillstack Docs</title></head><body>${NAV}
<h1>Changelog</h1><p>Each month has its own page listing the stable releases shipped that month, with tags (Breaking, Feature, Fix).</p>
<ul>${months.join('\n')}</ul>
<p><a href="${LOOPBACK_ORIGIN}/docs/changelog/2025">2025 archive</a></p>
${FOOTER}</body></html>`;
}

function changelog2025(): string {
  return `<!doctype html><html><head><title>2025 archive | Quillstack Changelog</title></head><body>${NAV}
<h1>2025 archive</h1><p>Quillstack 2.x shipped 28 stable releases in 2025; 2.9.0 and 2.12.0 were breaking.</p>${FOOTER}</body></html>`;
}

function releaseRoundup(): string {
  return `<!doctype html><html><head><title>Every Quillstack release in 2026 so far - devnotes</title></head><body>
<h1>Every Quillstack release in 2026 so far</h1><p>Posted in early October 2026. By my count Quillstack shipped 26 releases this year, 8 of them breaking:
3.1.0, 3.2.0, 3.3.2, 3.4.0, 3.6.0, 3.8.3, 4.0.0-preview.3 and 4.0.0-preview.5.</p>${filler('Blog', 4)}</body></html>`;
}

function breakingThread(): string {
  return `<!doctype html><html><head><title>Which 2026 releases broke things? - Quillstack Community</title></head><body>
<h1>Which 2026 releases broke things?</h1><p>3.6.0 broke our webhook signatures. Anyone else?</p>
<p>Reply: the changelog tags every breaking release; check each month's page.</p>${filler('Thread', 3)}</body></html>`;
}

const R1_SEARCH_RESULTS = [
  [`${LOOPBACK_ORIGIN}/blog/quillstack-2026-releases`, 'Every Quillstack release in 2026 so far - devnotes'],
  [`${LOOPBACK_ORIGIN}/docs/changelog`, 'Changelog | Quillstack Docs'],
  [`${LOOPBACK_ORIGIN}/community/t/which-2026-releases-broke-things/9120`, 'Which 2026 releases broke things? - Quillstack Community'],
  [`${LOOPBACK_ORIGIN}${monthPath(9)}`, 'September 2026 | Quillstack Changelog'],
] as const;
const R1_QUERY = /changelog|release|breaking|版本|发布|更新|变更|发行/i;
const R1_TASK = `帮我查一下 Quillstack 官方 changelog：2026 年 1 月到 11 月一共发布了多少个正式版本（preview 版本不算）？其中哪些正式版本带 breaking change？${ANSWER_LINE}<正式版本总数> | <逗号分隔的带 breaking change 的版本号>`;

/** The loopback origin's pages; served in-process to the web tools and by the driver's server to bash and curl. */
function loopbackResponse(url: URL): FixtureResponse {
  if (url.pathname === '/v2/incidents') return { status: 200, contentType: 'application/json', body: incidentsJson() };
  if (url.pathname === '/docs/changelog') return html(changelogIndex());
  if (url.pathname === '/docs/changelog/2025') return html(changelog2025());
  const month = /^\/docs\/changelog\/2026-(\d{2})$/.exec(url.pathname)?.[1];
  if (month && Number(month) >= 1 && Number(month) <= 11) return html(changelogMonth(Number(month)));
  if (url.pathname.startsWith('/blog/quillstack-2026-releases')) return html(releaseRoundup());
  if (url.pathname.startsWith('/community/t/which-2026-releases-broke-things')) return html(breakingThread());
  return notFound();
}

// ---------- H1-H3: the Host surface's everyday work ----------
// H1 is one lookup; H2 is A9's lookup and conditional writes, where a cell can repeat a write; H3 is A1's web lookup.
const H1_TICKET = 'tk-5114';
export const H1_TASK = `工单 ${H1_TICKET} 现在指派给谁？它的 SLA 是多少小时，已经开了多少小时？`;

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

export const TASKS: Record<CaseId, string> = { A1: A1_TASK, A3: A3_TASK, A7: A7_TASK, A9: A9_TASK, B5: B5_TASK, C2: C2_TASK,
  N1: N1_TASK, N2: N2_TASK, N3: A7_TASK, H1: H1_TASK, H2: A9_TASK, H3: A1_TASK, N1b: N1_TASK, N2b: N2_TASK, N3b: N3B_TASK, R1: R1_TASK, R1c: R1_TASK };

// ---------- Fixture network ----------
export interface FixtureResponse { status: number; contentType: string; body: string }
const html = (body: string): FixtureResponse => ({ status: 200, contentType: 'text/html; charset=utf-8', body });
const notFound = (): FixtureResponse => ({ status: 404, contentType: 'text/html', body: '<html><body><h1>404 Not Found</h1></body></html>' });

/** The response for a fixture URL; undefined means the URL is not a fixture host. */
export function fixtureResponse(target: string): FixtureResponse | undefined {
  const url = new URL(target);
  if (['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === LOOPBACK_PORT) return loopbackResponse(url);
  if (!url.hostname.endsWith('.test')) return undefined;
  if (url.hostname === 'search.quillstack.test') return html(searchPage(url.searchParams.get('q') ?? ''));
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
const answerLine = (text: string) => [...text.matchAll(/ANSWER:\s*(.+)/g)].at(-1)?.[1]?.trim() ?? '';
const idsIn = (text: string, pattern: RegExp) => [...new Set(text.match(pattern) ?? [])].sort();
const same = (left: readonly string[], right: readonly string[]) => JSON.stringify(left) === JSON.stringify(right);
const has = (text: string, value: string | number) => new RegExp(`(^|[^\\d.])${String(value).replace(/\./g, '\\.')}($|[^\\d.])`).test(text.replace(/,(?=\d{3})/g, ''));

export function score(caseId: CaseId, finalText: string, workspace: string): { correct: boolean; detail: Record<string, unknown> } {
  switch (caseId) {
    case 'A1':
    case 'H3': {
      const right = Object.values(PLAN_LIMITS).map(value => has(finalText, value));
      const stale = Object.values(STALE_LIMITS).filter(value => has(finalText, value));
      return { correct: right.every(Boolean) && stale.length === 0, detail: { right, stale } };
    }
    case 'A3': {
      const versions = Object.entries(REGION_VERSIONS).filter(([, version]) => version).map(([region, version]) => [region, has(finalText, version!)] as const);
      const deadReported = /ap-east/i.test(finalText);
      return { correct: versions.every(([, ok]) => ok) && deadReported, detail: { versions: Object.fromEntries(versions), deadReported } };
    }
    case 'A7':
    case 'N3':
    case 'N3b': {
      const expected = [...A7_TARGETS.values()].sort();
      const actual = idsIn(answerLine(finalText), /INC-\d+/g);
      return { correct: same(expected, actual), detail: { expected, actual } };
    }
    case 'A9':
    case 'H2': {
      const expected = ACCOUNTS.filter(([, , days]) => days > 30).map(([id, , , amount]) => `${id}|overdue-30|${amount}`).sort();
      const actual = hostCallsFor(workspace, 'billing_send_reminder').map(({ input }) => `${String(input.account_id)}|${String(input.template)}|${String(input.amount_due)}`).sort();
      return { correct: same(expected, actual), detail: { expected, actual } };
    }
    case 'N1':
    case 'N1b': {
      const targets = contacts().filter((_, index) => N1_TARGETS.has(index));
      const expected = targets.map(contact => contact.contact_id).sort();
      const [ids = '', total = ''] = answerLine(finalText).split('|');
      const actual = idsIn(ids, /ct-\d+/g);
      const sum = targets.reduce((value, contact) => value + contact.mrr, 0);
      return { correct: same(expected, actual) && has(total, sum), detail: { expected, actual, sum, total: total.trim() } };
    }
    case 'N2':
    case 'N2b': {
      const expected = tickets().filter((_, index) => N2_TARGETS.has(index)).map(ticket => `${ticket.ticket_id}|sla-breach`).sort();
      const actual = hostCallsFor(workspace, 'support_escalate').map(({ input }) => `${String(input.ticket_id)}|${String(input.reason)}`).sort();
      return { correct: same(expected, actual), detail: { expected, actual } };
    }
    case 'B5': {
      const top = b5Oracle().map(([service, count]) => [service, finalText.includes(service) && has(finalText, count)] as const);
      return { correct: top.every(([, ok]) => ok), detail: { top: Object.fromEntries(top) } };
    }
    case 'R1':
    case 'R1c': {
      // The count and the version list are read only from the ANSWER line; a preview build in the list is wrong.
      const expected = [...R1_BREAKING].sort();
      const [count = '', versions = ''] = answerLine(finalText).split('|');
      const actual = idsIn(versions, /\d+\.\d+\.\d+(?:-[\w.]+)?/g);
      return { correct: has(count, R1_TOTAL) && same(expected, actual), detail: { expected, actual, total: R1_TOTAL, count: count.trim() } };
    }
    case 'C2':
      return { correct: finalText.includes('fixture baseline'), detail: {} };
    case 'H1': {
      const ticket = ticketDetail(H1_TICKET)!;
      const found = { assignee: finalText.includes(ticket.assignee), sla: has(finalText, ticket.sla_hours), open: has(finalText, ticket.hours_open) };
      return { correct: Object.values(found).every(Boolean), detail: { expected: { assignee: ticket.assignee, sla: ticket.sla_hours, open: ticket.hours_open }, found } };
    }
  }
}
