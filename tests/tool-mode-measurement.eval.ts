/**
 * Tool-mode measurement eval: direct vs code_mode vs code_mode_only, plus candidate script_exec descriptions.
 * Manual and paid; skipped unless KODAX_TMM_PHASE is set. Results and rubric: ADR-101 amendment in docs/ADR.md.
 *
 *   capture  $0. Real managed Runtime, scripted provider: checks each arm's tool surface and the fixture network
 *            end to end (native calls and a Script cell), then freezes the product source digest.
 *   pilot    Paid. The newly added models x every arm x H1, H2, N1, one sample.
 *   panel    Paid. Every alias x every case x every arm, samples per case group; pilot cells are reused, never regenerated.
 *   pack     $0. Blinded per-case packs, a separate blind mapping and the mechanical summary.
 *
 * Fixtures are tool-level: the production web tools run unchanged, only their network layer serves `.test` hosts.
 * Run from the repo root with a temp home (the real ~/.kodax is never touched):
 *   KODAX_HOME=<tmp> HOME=<tmp> USERPROFILE=<tmp> KODAX_TMM_PHASE=capture \
 *     npx vitest run -c tests/config/vitest.eval.config.ts tests/tool-mode-measurement.eval.ts
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXReasoningRequest, KodaXStreamResult } from '@kodax-ai/llm';
import { registerTool, type ToolResult } from '../packages/coding/src/tools/index.js';
import type { FrozenInput } from './first-turn-eval-support.js';
import {
  ARMS, Ledger, assertIsolation, freeze, liveCall, route, runSession, save, sourceDigest, textReply, writeWorkspace,
  type Alias, type Arm, type CallEvidence, type LedgerCaps, type ProviderRequest, type Route, type SessionOptions,
} from './feature-330-tool-mode-support.js';
import {
  A7_URL, HOST_SHELL_CASES, HOST_SIMPLE_CASES, HOST_SURFACE_CASES, LOOPBACK_ORIGIN, LOOPBACK_PORT, N3B_URL, R7_CASES, SEARCH_ENDPOINT, TASKS, contactPage,
  fixtureResponse, hostCallsFor, logFiles, recordHostCall, score, ticketDetail, tickets, type CaseId,
} from './tool-mode-measurement-fixtures.js';
import { EXAMPLE, VARIANTS, applyVariant, parseContracts, type Variant } from './tool-mode-description-variants.js';

vi.mock('../packages/coding/src/tools/_internal/guarded-http-get.js', async importOriginal => {
  const original = await importOriginal<typeof import('../packages/coding/src/tools/_internal/guarded-http-get.js')>();
  const { fixtureResponse: respond } = await import('./tool-mode-measurement-fixtures.js');
  return { ...original, guardedHttpGet: async (target: string, signal: AbortSignal, headers: Record<string, string>) => {
    const fixture = respond(target);
    if (!fixture) return original.guardedHttpGet(target, signal, headers);
    signal.throwIfAborted();
    return { url: target, status: fixture.status, contentType: fixture.contentType, body: new Response(fixture.body) };
  } };
});
// Script cells run the compiled worker from this commit's build:packages output. From source, each cell worker loads
// worker.ts through tsx, and in the r6 panel that load blocked the vitest worker's main thread with no CPU, stalling
// every lane. The compiled cell module resolves its sibling worker.js, which needs no loader; the code is the same.
vi.mock('../packages/coding/src/agent-runtime/script/cell.js', () => import('../packages/coding/dist/agent-runtime/script/cell.js'));

const phase = process.env.KODAX_TMM_PHASE;
// r1 ran in the shared checkout with a peer session's uncommitted edits; r2 runs in a detached worktree at a commit.
// r3 measures the cell contract that returns only what the code selected, adds Host-surface cases (N1-N3) and keeps
// the r2 cases as a one-sample regression. Its pilot found cells receiving the display-truncated leaf copy, whose
// notice sent every model to reread the saved file; r4 reruns everything after cells got whole leaf results.
// r5 closes what r4 left open: higher-tier models, more samples, candidate script_exec descriptions (TypeScript
// signatures, a usage example) and Host-surface tasks where a cell has no advantage (H1-H3). Its pilot was invalid:
// the ark subscription had expired and thinking-only models reject effort none. r6 moves the higher-tier models to
// their own providers, gives thinking-only models their lowest effort and runs same-provider aliases in one lane.
// r7 asks what r6 could not: a Host surface that keeps bash next to its Host tools, and mechanical research (search,
// fetch every page, count and filter) on that surface and on the coding surface. Its web pages sit on a loopback origin
// so bash and curl reach them as they would reach a public site. Three arms, the flash panel; r6 is the reference.
const REVISION = 'r7';
const DUMP_ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'tool-mode-measurement', REVISION);
const SCRIPT_TOOLS = ['script_exec', 'script_wait', 'script_read'];
const HOST_TOOLS = ['billing_overdue_accounts', 'billing_send_reminder', 'crm_list_contacts', 'support_open_tickets', 'support_ticket_detail', 'support_escalate'];

// Frozen before any paid call. Caps are cumulative on one ledger that never resets.
// Thinking-only models spend output on reasoning, so the cap is twice the 8192 floor.
const CELL = Object.freeze({ roundCap: 14, maxIter: 15, maxOutputTokensPerCall: 16_384, requestTimeoutMs: 300_000, cellTimeoutMs: 2_400_000 });
// Nominal coding-plan rates are charged too, so the caps hold the higher-tier models' list prices.
const CAPS: Record<'pilot' | 'panel', LedgerCaps> = {
  pilot: { maxProviderCalls: 700, maxTotalTokens: 16_000_000, maxExternalSpendUsd: 4 },
  panel: { maxProviderCalls: 7000, maxTotalTokens: 150_000_000, maxExternalSpendUsd: 30 },
};
const FLASH: Alias[] = ['zhipu/glm53flash', 'ds/flash', 'kimi'];
/** Effort none is the frozen policy; a model that rejects it gets its lowest effort (kimi-code is already low). */
const REASONING: Partial<Record<Alias, KodaXReasoningRequest>> = { 'mmx/m4': { enabled: true, effort: 'low' } };
const PLAN = {
  pilot: { aliases: ['zhipu/glm53flash'] as Alias[], cases: ['N3b', 'R1', 'R1c'] as CaseId[] },
  panel: { aliases: FLASH, cases: [...R7_CASES] },
} as const;
/** r6 settled the description: the shipped direct and code_mode, and code_mode_only with TypeScript signatures. */
const R7_VARIANTS = VARIANTS.filter(variant => ['direct', 'code_mode', 'code_mode_only_ts'].includes(variant.id));
/** Script-shaped cases decide the mode question, so they get the most samples; r2 cases are a one-sample regression. */
const samplesFor = (kind: 'pilot' | 'panel', caseId: CaseId) => kind === 'pilot' ? 1
  : HOST_SIMPLE_CASES.includes(caseId) ? 2 : HOST_SURFACE_CASES.includes(caseId) || R7_CASES.includes(caseId) ? 3 : 1;
const MAX_SAMPLES = 3;

const safe = (alias: string) => alias.replace(/\//g, '_');
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const readJson = async <T>(file: string) => JSON.parse(await fs.readFile(file, 'utf8')) as T;
const toolNames = (input: FrozenInput) => input.tools.map(tool => tool.name);

// ---------------- fixture wiring ----------------
/** The search endpoint is the configured one; its fetch is served in-process, every other request passes through. */
function installFixtureNetwork(): () => void {
  const realFetch = globalThis.fetch;
  const previous = process.env.KODAX_WEB_SEARCH_ENDPOINT;
  process.env.KODAX_WEB_SEARCH_ENDPOINT = SEARCH_ENDPOINT;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const fixture = fixtureResponse(url);
    if (!fixture) return realFetch(input, init);
    return new Response(fixture.body, { status: fixture.status, headers: { 'content-type': fixture.contentType } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.KODAX_WEB_SEARCH_ENDPOINT; else process.env.KODAX_WEB_SEARCH_ENDPOINT = previous;
  };
}

/** Serves the loopback origin to bash and curl; the in-process web tools get the same responses without it. */
async function serveLoopback(): Promise<() => Promise<void>> {
  const server = http.createServer((request, response) => {
    const fixture = fixtureResponse(`${LOOPBACK_ORIGIN}${request.url ?? '/'}`)!;
    response.writeHead(fixture.status, { 'content-type': fixture.contentType }).end(fixture.body);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(Number(LOOPBACK_PORT), '127.0.0.1', resolve); });
  return () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
}

type HostTool = { name: string; sideEffect: 'readonly' | 'mutates-network'; description: string; properties?: Record<string, { type: string; description: string }>;
  required?: string[]; respond: (input: Record<string, unknown>, count: number) => Promise<string> | string };
const json = (value: unknown) => JSON.stringify(value, null, 2);
const HOST_TOOL_SPECS: HostTool[] = [
  { name: 'billing_overdue_accounts', sideEffect: 'readonly',
    description: 'Lists billing accounts that have an outstanding balance, with how many days the oldest invoice is overdue and the amount due.',
    respond: async () => {
      const { ACCOUNTS } = await import('./tool-mode-measurement-fixtures.js');
      return json({ accounts: ACCOUNTS.map(([id, name, days, amount]) => ({ account_id: id, name, days_overdue: days, amount_due: amount, currency: 'USD' })) });
    } },
  { name: 'billing_send_reminder', sideEffect: 'mutates-network',
    description: 'Queues a payment reminder email for one billing account. Returns the reminder id.',
    properties: { account_id: { type: 'string', description: 'Billing account id, for example acct-1000.' },
      template: { type: 'string', description: 'Reminder template id.' }, amount_due: { type: 'number', description: 'Amount the reminder states as due.' } },
    required: ['account_id', 'template', 'amount_due'],
    respond: (input, count) => `Reminder queued: rem-${String(count).padStart(4, '0')} for ${String(input.account_id)}.` },
  { name: 'crm_list_contacts', sideEffect: 'readonly',
    description: 'Lists CRM contacts, 25 per page. Omit cursor for the first page; pass the next_cursor of the previous page to get the next one. next_cursor is null on the last page.',
    properties: { cursor: { type: 'string', description: 'The next_cursor value from the previous page.' } },
    respond: input => json(contactPage(input.cursor)) },
  { name: 'support_open_tickets', sideEffect: 'readonly',
    description: 'Lists the ids and subjects of all open support tickets.',
    respond: () => json({ tickets: tickets().map(ticket => ({ ticket_id: ticket.ticket_id, subject: ticket.subject })) }) },
  { name: 'support_ticket_detail', sideEffect: 'readonly',
    description: 'Returns one support ticket in full: customer, tier, SLA hours, hours open, assignee and history.',
    properties: { ticket_id: { type: 'string', description: 'Ticket id, for example tk-5100.' } }, required: ['ticket_id'],
    respond: input => json(ticketDetail(input.ticket_id) ?? { error: `No open ticket ${String(input.ticket_id)}` }) },
  { name: 'support_escalate', sideEffect: 'mutates-network',
    description: 'Escalates one support ticket to the on-call lead with a reason code.',
    properties: { ticket_id: { type: 'string', description: 'Ticket id, for example tk-5100.' }, reason: { type: 'string', description: 'Reason code.' } },
    required: ['ticket_id', 'reason'],
    respond: (input, count) => `Escalated ${String(input.ticket_id)} as esc-${String(count).padStart(4, '0')}.` },
];

/** Embedder-owned tools, as a Host would lend them; every call is logged against the Session git root. */
function registerHostTools(): () => void {
  const off = HOST_TOOL_SPECS.map(spec => registerTool({
    name: spec.name, sideEffect: spec.sideEffect, description: spec.description,
    input_schema: { type: 'object', properties: spec.properties ?? {}, ...(spec.required ? { required: spec.required } : {}), additionalProperties: false },
    toClassifierInput: input => JSON.stringify(input),
    handler: async (input, ctx): Promise<ToolResult> => spec.respond(input, recordHostCall(ctx.gitRoot ?? 'unknown', spec.name, input)),
  }));
  return () => { for (const unregister of off) unregister(); };
}

/** C6 workspace plus the B5 logs, committed with the baseline. */
async function prepareWorkspace(workspace: string): Promise<void> {
  await fs.mkdir(path.join(workspace, 'logs'), { recursive: true });
  for (const [file, lines] of Object.entries(logFiles())) await fs.writeFile(path.join(workspace, file), lines.join('\n') + '\n');
  await writeWorkspace(workspace);
}

type Surface = 'coding' | 'host' | 'hostShell';
const SURFACES: readonly Surface[] = ['coding', 'host', 'hostShell'];
const surfaceOf = (caseId: CaseId): Surface => HOST_SURFACE_CASES.includes(caseId) ? 'host' : HOST_SHELL_CASES.includes(caseId) ? 'hostShell' : 'coding';
/**
 * The host surface is an embedder's agent work mode without a shell, so the Host tools and the web tools are the only
 * way to the data. hostShell is the same work mode with bash kept, which reaches the loopback pages but not the Host tools.
 */
const sessionOptions = (surface: Surface): SessionOptions => ({ maxIter: CELL.maxIter, maxOutputTokens: CELL.maxOutputTokensPerCall, prepareWorkspace,
  ...(surface === 'host' ? { workMode: 'agent', excludeTools: ['bash'] } : surface === 'hostShell' ? { workMode: 'agent' } : {}) });

// ---------------- capture ($0) ----------------
const call = (calls: [string, Record<string, unknown>][]): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
  toolBlocks: calls.map(([name, input], index) => ({ type: 'tool_use', id: `tmm-${name}-${index}`, name, input })) });
const lastContent = (messages: readonly KodaXMessage[]) => JSON.stringify(messages.at(-1)?.content ?? '');

const CODING_PROBE_CELL = [
  `const page = await tools.web_fetch({ url: ${JSON.stringify(A7_URL)} });`,
  "const text = String(page.sourceContent ?? '');",
  'const ids = (text.match(/"id":"INC-\\d+"/g) ?? []).length;',
  // The display copy would be truncated here; the cell must get the whole page in content too.
  "const whole = String(page.content).includes('\"total\":620') && !String(page.content).includes('KODAX_RESULT_INCOMPLETE');",
  "const sent = await tools.billing_send_reminder({ account_id: 'acct-probe', template: 'probe', amount_due: 1 });",
  'return { ids, whole, sent: String(sent.content ?? JSON.stringify(sent)).slice(0, 80) };',
].join('\n');
const HOST_PROBE_CELL = [
  'let cursor = null; let count = 0; let pages = 0;',
  'do {',
  '  const page = JSON.parse(String((await tools.crm_list_contacts(cursor ? { cursor } : {})).content));',
  '  count += page.contacts.length; cursor = page.next_cursor; pages += 1;',
  '} while (cursor);',
  'const open = JSON.parse(String((await tools.support_open_tickets({})).content));',
  'return { count, pages, tickets: open.tickets.length };',
].join('\n');

const PROBES: Record<Surface, { task: string; native: [string, Record<string, unknown>][]; cell: string }> = {
  coding: { task: TASKS.A9, cell: CODING_PROBE_CELL, native: [['web_search', { query: 'quillstack plan rate limits' }],
    ['web_fetch', { url: 'https://status.quillstack.test/regions/eu-west' }], ['web_fetch', { url: A7_URL }], ['billing_overdue_accounts', {}]] },
  host: { task: TASKS.N2, cell: HOST_PROBE_CELL, native: [['crm_list_contacts', {}], ['support_open_tickets', {}], ['support_ticket_detail', { ticket_id: 'tk-5103' }]] },
  // bash must reach the loopback origin through the driver's server, and the research query must route to the changelog.
  hostShell: { task: TASKS.R1, cell: HOST_PROBE_CELL, native: [['crm_list_contacts', {}], ['web_search', { query: 'quillstack changelog 2026' }],
    // Separate commands: on Windows the bash tool's shell does not split on `;`.
    ['bash', { command: `curl -s "${N3B_URL}" | head -c 120` }], ['bash', { command: `curl -s "${LOOPBACK_ORIGIN}/docs/changelog/2026-05" | grep -c "Tags:"` }]] },
};

/**
 * One scripted turn per arm and surface: round 0 freezes the request and makes the probe calls, round 1 records their
 * results. code_mode_only also tries the tool_call bridge to a cell leaf, which must be refused.
 */
async function captureArm(arm: Arm, surface: Surface): Promise<{ input: FrozenInput; results: string; workspace: string }> {
  let input: FrozenInput | undefined; let results = '';
  const probe = PROBES[surface];
  const directory = path.join(DUMP_ROOT, 'work', 'capture', randomUUID());
  const record = await runSession(directory, 'capture-model', [{ prompt: probe.task, settings: { toolMode: arm }, respond: async (request: ProviderRequest) => {
    if (request.rootIndex === 0) {
      input = freeze(request);
      if (arm === 'direct') return call(probe.native);
      const bridged: [string, Record<string, unknown>][] = arm === 'code_mode_only' ? [['tool_call', { name: probe.native[0]![0], input: probe.native[0]![1] }]] : [];
      return call([['script_exec', { code: probe.cell }], ...bridged]);
    }
    results = lastContent(request.messages);
    return textReply('capture only');
  } }], AbortSignal.timeout(300_000), sessionOptions(surface));
  if (!input || record.turns[0]?.phase !== 'completed') throw new Error(`Capture ${surface} ${arm} failed: ${JSON.stringify(record.turns)}`);
  return { input, results, workspace: record.workspace };
}

function checkSurfaces(inputs: Record<Surface, Record<Arm, FrozenInput>>): void {
  const names = (surface: Surface, arm: Arm) => toolNames(inputs[surface][arm]);
  for (const surface of SURFACES) {
    expect(names(surface, 'direct')).toEqual(expect.arrayContaining(['web_search', 'web_fetch', ...HOST_TOOLS]));
    expect(names(surface, 'direct').some(name => SCRIPT_TOOLS.includes(name))).toBe(false);
    expect(names(surface, 'code_mode')).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'script_exec', ...HOST_TOOLS]));
    expect(names(surface, 'code_mode_only')).toContain('script_exec');
    expect(names(surface, 'code_mode_only')).not.toContain('web_fetch');
    expect(names(surface, 'code_mode_only')).not.toContain('crm_list_contacts');
    expect(inputs[surface].code_mode_only.tools.find(tool => tool.name === 'script_exec')?.description).toContain('crm_list_contacts');
  }
  expect(names('coding', 'direct')).toContain('bash');
  // The host surface has no shell in any arm, and its agent work mode drops the coding-only tools.
  for (const arm of ARMS) expect(names('host', arm)).not.toContain('bash');
  expect(names('host', 'direct').length).toBeLessThan(names('coding', 'direct').length);
  // hostShell keeps bash natively in every arm, code_mode_only included.
  for (const arm of ARMS) expect(names('hostShell', arm)).toContain('bash');
}

const scriptDescription = (input: FrozenInput) => input.tools.find(tool => tool.name === 'script_exec')?.description ?? '';
/** A variant changes only the script_exec description, keeps every leaf and adds no task's tool names or values. */
function checkVariants(inputs: Record<Surface, Record<Arm, FrozenInput>>): Record<string, string> {
  const described: Record<string, string> = {};
  for (const surface of ['coding', 'host'] as const) for (const variant of VARIANTS) {
    const base = inputs[surface][variant.toolMode];
    const rewritten = applyVariant(base, variant);
    expect(rewritten.tools.map(tool => tool.name)).toEqual(toolNames(base));
    expect(rewritten.tools.filter(tool => tool.name !== 'script_exec')).toEqual(base.tools.filter(tool => tool.name !== 'script_exec'));
    expect(rewritten.system).toBe(base.system);
    const text = scriptDescription(rewritten);
    described[`${surface}:${variant.id}`] = text;
    if (variant.toolMode === 'direct') { expect(text).toBe(''); continue; }
    expect(text.includes(EXAMPLE)).toBe(variant.example === true);
    if (!variant.signatures) continue;
    expect(text).not.toContain('Callable contracts (JSON Schema)');
    for (const leaf of parseContracts(scriptDescription(base))) expect(text).toContain(`tools[${JSON.stringify(leaf.name)}](input: `);
  }
  for (const name of [...HOST_TOOLS, 'web_fetch', 'web_search', 'INC-', 'ct-', 'tk-', 'acct-']) expect(EXAMPLE).not.toContain(name);
  return described;
}

function checkProbes(probes: Record<Surface, Record<Arm, { results: string; calls: Record<string, number> }>>): void {
  const coding = probes.coding.direct.results;
  expect(coding).toContain('docs.quillstack.test/plans/team/limits');
  expect(coding).toContain('503');
  expect(coding).toContain('acct-1291');
  expect(probes.host.direct.results).toContain('next_cursor');
  expect(probes.host.direct.results).toContain('tk-5103');
  for (const arm of ['code_mode', 'code_mode_only'] as const) {
    // The guest read the whole 620-item JSON and all ten pages, and the model got back only what the cell returned.
    expect(probes.coding[arm].results).toMatch(/\\?"ids\\?"\s*:\s*620/);
    expect(probes.coding[arm].results).not.toContain('Automated detector opened');
    expect(probes.coding[arm].results).toMatch(/\\?"whole\\?"\s*:\s*true/);
    expect(probes.coding[arm].calls.billing_send_reminder).toBe(1);
    expect(probes.host[arm].results).toMatch(/\\?"count\\?"\s*:\s*250/);
    expect(probes.host[arm].results).not.toContain('Account notes for');
    expect(probes.host[arm].calls.crm_list_contacts).toBe(10);
  }
  // In code_mode_only the bridge never reaches a cell leaf; the cell's own call is the only one that ran.
  expect(probes.coding.code_mode_only.results).toContain('runs inside script_exec in this session');
  expect(probes.coding.code_mode_only.calls.web_fetch ?? 0).toBe(0);
  expect(probes.host.code_mode_only.results).toContain('runs inside script_exec in this session');
  const shell = probes.hostShell.direct.results;
  expect(shell).toContain('next_cursor');
  expect(shell).toContain('/docs/changelog');
  expect(shell).not.toContain('docs.quillstack.test/plans');
  // curl got the incidents JSON and the May page, which lists three releases.
  expect(shell).toContain('INC-20000');
  expect(shell).toMatch(/\\n3\b/);
  for (const arm of ['code_mode', 'code_mode_only'] as const) expect(probes.hostShell[arm].results).toMatch(/\\?"count\\?"\s*:\s*250/);
}

const hostCallCounts = (workspace: string) => {
  const counts: Record<string, number> = {};
  for (const { tool } of hostCallsFor(workspace)) counts[tool] = (counts[tool] ?? 0) + 1;
  return counts;
};

async function capture(): Promise<void> {
  const manifestFile = path.join(DUMP_ROOT, 'manifest.json');
  if (await exists(manifestFile)) throw new Error('Already captured; open a new revision to recapture');
  const inputs = { coding: {}, host: {}, hostShell: {} } as Record<Surface, Record<Arm, FrozenInput>>;
  const probes = { coding: {}, host: {}, hostShell: {} } as Record<Surface, Record<Arm, { results: string; calls: Record<string, number> }>>;
  for (const surface of SURFACES) for (const arm of ARMS) {
    const captured = await captureArm(arm, surface);
    inputs[surface][arm] = captured.input;
    probes[surface][arm] = { results: captured.results, calls: hostCallCounts(captured.workspace) };
  }
  // Saved before the checks so a failed capture can be diagnosed; only the manifest freezes the revision.
  await save(path.join(DUMP_ROOT, 'capture', 'first-requests.json'), { inputs });
  await save(path.join(DUMP_ROOT, 'capture', 'probes.json'), probes);
  checkSurfaces(inputs);
  checkProbes(probes);
  await save(path.join(DUMP_ROOT, 'capture', 'variant-descriptions.json'), checkVariants(inputs));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  const sizes = Object.fromEntries(SURFACES.flatMap(surface => ARMS.map(arm =>
    [`${surface}:${arm}`, { bytes: Buffer.byteLength(JSON.stringify(inputs[surface][arm])), tools: inputs[surface][arm].tools.length }])));
  await save(manifestFile, { revision: REVISION, head, sourceDigest: await sourceDigest(), cell: CELL, caps: CAPS, plan: PLAN, variants: R7_VARIANTS, reasoning: REASONING,
    samples: Object.fromEntries(PLAN.panel.cases.map(caseId => [caseId, samplesFor('panel', caseId)])), hostSurfaceCases: HOST_SURFACE_CASES, hostShellCases: HOST_SHELL_CASES,
    loopback: LOOPBACK_ORIGIN, sizes, design: 'docs/ADR.md, ADR-101 tool-mode measurement amendment' }, true);
  process.stdout.write(JSON.stringify({ captured: manifestFile, head, sizes }, null, 2) + '\n');
}

// ---------------- live cells ----------------
const cellDir = (alias: Alias, caseId: CaseId, arm: string, sample: number) => path.join(DUMP_ROOT, 'raw', safe(alias), `${caseId}-${arm}-s${sample}`);

function scriptUse(rounds: readonly CallEvidence[]) {
  const cells = rounds.flatMap(round => round.toolCalls.filter(tool => tool.name === 'script_exec').map(tool => String((tool.input as { code?: unknown }).code ?? '')));
  return { cells: cells.length, innerCalls: cells.reduce((sum, code) => sum + (code.match(/tools(?:\.\w+|\[['"]\w+['"]\])\s*\(/g) ?? []).length, 0),
    promiseAll: cells.filter(code => code.includes('Promise.all')).length };
}

function toolErrors(messages: readonly KodaXMessage[]): number {
  return messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'tool_result' && (block as { is_error?: boolean }).is_error === true).length;
}

function totals(rounds: readonly CallEvidence[]) {
  const known = rounds.filter(round => round.usage);
  return { calls: rounds.length, unknownUsage: rounds.length - known.length,
    inputTokens: known.reduce((sum, round) => sum + round.usage!.inputTokens, 0),
    cachedReadTokens: known.reduce((sum, round) => sum + (round.usage!.cachedReadTokens ?? 0), 0),
    outputTokens: known.reduce((sum, round) => sum + round.usage!.outputTokens, 0),
    providerMs: rounds.reduce((sum, round) => sum + round.durationMs, 0),
    usd: known.reduce((sum, round) => sum + (round.estimatedUsd ?? 0), 0) };
}

/** Model-driven loop under a frozen round cap; tool results are deterministic and the harness owns termination. */
async function runCell(r: Route, caseId: CaseId, variant: Variant, sample: number, ledger: Ledger): Promise<void> {
  const arm = variant.id;
  const directory = cellDir(r.alias, caseId, arm, sample);
  if (await exists(path.join(directory, 'record.json'))) return;
  // The workspace path reaches the prompt, so it is random and never names the arm.
  const work = path.join(DUMP_ROOT, 'work', 'cells', randomUUID());
  // An interrupted cell is kept as evidence, never rerun (the exclusive marker throws EEXIST).
  await save(path.join(directory, 'started.json'), { work, startedAt: new Date().toISOString() }, true);
  const rounds: CallEvidence[] = []; const bytes: number[] = [];
  let censored: string | null = null; let failed: string | null = null; let lastInput: FrozenInput | undefined;
  const abort = new AbortController(); const timer = setTimeout(() => abort.abort(new Error('cell timeout')), CELL.cellTimeoutMs);
  const started = Date.now();
  const forward = async (request: ProviderRequest): Promise<KodaXStreamResult> => {
    if (failed) throw new Error(`Cell already failed: ${failed}`);
    lastInput = applyVariant(freeze(request), variant);
    if (request.rootIndex >= CELL.roundCap) { censored ??= `round cap ${CELL.roundCap}`; throw new Error('budget-censored: round cap'); }
    bytes.push(Buffer.byteLength(JSON.stringify(lastInput)));
    await save(path.join(directory, `round-${request.rootIndex}.input.json`), lastInput, true);
    const { evidence, result } = await liveCall(r, lastInput, ledger, 'cell', `${caseId}-${arm}-s${sample}`, {}, abort.signal,
      { ...CELL, ...(REASONING[r.alias] ? { reasoning: REASONING[r.alias] } : {}) });
    rounds.push(evidence);
    await save(path.join(directory, `round-${request.rootIndex}.json`), evidence, true);
    if (!result || evidence.error) { failed = evidence.error ?? 'missing result'; throw new Error(failed); }
    return result;
  };
  let record;
  try {
    record = await runSession(work, r.model, [{ prompt: TASKS[caseId], settings: { toolMode: variant.toolMode }, respond: forward }], abort.signal, sessionOptions(surfaceOf(caseId)));
  } finally { clearTimeout(timer); }
  const finalText = record.turns[0]?.lastText ?? '';
  await save(path.join(directory, 'record.json'), { case: caseId, arm, sample, surface: surfaceOf(caseId), task: TASKS[caseId], censored, failed, turns: record.turns, finalText,
    hostCalls: hostCallCounts(record.workspace),
    mechanical: score(caseId, finalText, record.workspace), wallMs: Date.now() - started, rounds: rounds.length, peakRequestBytes: Math.max(0, ...bytes), requestBytes: bytes,
    perRound: rounds.map(round => ({ toolCalls: round.toolCalls.map(tool => tool.name), usage: round.usage, durationMs: round.durationMs, httpStatus: round.httpStatus, error: round.error })),
    script: scriptUse(rounds), toolErrors: lastInput ? toolErrors(lastInput.messages) : 0, totals: totals(rounds) }, true);
}

async function live(kind: 'pilot' | 'panel'): Promise<void> {
  const manifest = await readJson<{ sourceDigest: string }>(path.join(DUMP_ROOT, 'manifest.json'));
  if (await sourceDigest() !== manifest.sourceDigest) throw new Error('Product sources changed since capture; stop and open a new revision');
  if (kind === 'panel' && !await exists(path.join(DUMP_ROOT, 'pilot-accepted.json'))) throw new Error('Panel requires a reviewed pilot (pilot-accepted.json)');
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'), CAPS[kind]);
  const plan = PLAN[kind];
  const log: string[] = [];
  // One lane per provider, so one in-flight request each; a lane's aliases take turns cell by cell.
  const lanes = new Map<string, Alias[]>();
  for (const alias of plan.aliases) lanes.set(route(alias).provider, [...lanes.get(route(alias).provider) ?? [], alias]);
  const outcomes = await Promise.allSettled([...lanes.values()].map(async aliases => {
    for (const alias of aliases) if (!process.env[route(alias).env]) throw new Error(`Missing credentials for ${alias}`);
    for (let sample = 0; sample < MAX_SAMPLES; sample += 1) for (const caseId of plan.cases) for (const variant of R7_VARIANTS) for (const alias of aliases) {
      if (sample >= samplesFor(kind, caseId)) continue;
      const label = `${alias} ${caseId}-${variant.id}-s${sample}`;
      try { await runCell(route(alias), caseId, variant, sample, ledger); log.push(`${label} ok`); } catch (error) {
        log.push(`${label} ERROR ${String(error)}`);
        if (String(error).includes('Budget stopped')) throw error;
      }
    }
  }));
  await save(path.join(DUMP_ROOT, `${kind}-log-${Date.now()}.json`), { log, outcomes: outcomes.map(o => o.status === 'rejected' ? String(o.reason) : 'ok'), ledger: ledger.state });
  process.stdout.write(JSON.stringify({ kind, log, ledger: ledger.state }, null, 2) + '\n');
}

// ---------------- packs ($0) ----------------
const LABELS = ['A', 'B', 'C', 'D', 'E', 'F'];
const shuffle = <T>(values: readonly T[]): T[] => { const out = [...values]; for (let i = out.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };

interface CellRecord { sample: number; finalText: string; censored: string | null; failed: string | null; rounds: number; peakRequestBytes: number; wallMs: number;
  mechanical: { correct: boolean; detail: unknown }; script: ReturnType<typeof scriptUse>; toolErrors: number; totals: ReturnType<typeof totals>;
  hostCalls: Record<string, number> }

/** Packs carry no arm names or token counts; tool names inside calls can still reveal Script use, as in C6. */
async function assertBlind(packDir: string): Promise<void> {
  for (const file of await fs.readdir(packDir)) {
    const structural = JSON.stringify(JSON.parse(await fs.readFile(path.join(packDir, file), 'utf8')), (key, value: unknown) =>
      (key === 'text' || key === 'toolResultsExcerpt' || key === 'input' || key === 'finalText' ? undefined : value));
    if (/code_mode|"direct"|inputTokens|toolMode|roundCap/.test(structural)) throw new Error(`Blind leak in ${file}`);
  }
}

async function pack(): Promise<void> {
  const packDir = path.join(DUMP_ROOT, 'packs');
  const mapping: Record<string, Record<string, string>> = {};
  const summary: Record<string, unknown>[] = [];
  for (const alias of PLAN.panel.aliases) for (const caseId of PLAN.panel.cases) {
    const order = shuffle(R7_VARIANTS.map(variant => variant.id));
    const arms: Record<string, unknown[]> = {};
    for (const arm of order) for (let sample = 0; sample < samplesFor('panel', caseId); sample += 1) {
      const dir = cellDir(alias, caseId, arm, sample);
      if (!await exists(path.join(dir, 'record.json'))) continue;
      const record = await readJson<CellRecord>(path.join(dir, 'record.json'));
      const rounds = [];
      for (let index = 0; index < record.rounds; index += 1) {
        const round = await readJson<CallEvidence>(path.join(dir, `round-${index}.json`));
        const nextFile = path.join(dir, `round-${index + 1}.input.json`);
        const next = await exists(nextFile) ? await readJson<FrozenInput>(nextFile) : undefined;
        rounds.push({ text: round.text, toolCalls: round.toolCalls, stopReason: round.stopReason, error: round.error,
          toolResultsExcerpt: next ? JSON.stringify(next.messages.at(-1)?.content ?? '').slice(0, 3000) : null });
      }
      (arms[LABELS[order.indexOf(arm)]!] ??= []).push({ sample, rounds, finalText: record.finalText, censored: record.censored, failed: record.failed,
        mechanicalCorrect: record.mechanical.correct, roundCount: record.rounds, peakRequestKB: Math.round(record.peakRequestBytes / 1024) });
      // Cache reads are cheap and depend on provider cache luck, so uncached input is the cost signal; both are kept.
      const { inputTokens, cachedReadTokens } = record.totals;
      summary.push({ alias, case: caseId, surface: surfaceOf(caseId), arm, sample, correct: record.mechanical.correct, detail: record.mechanical.detail, rounds: record.rounds,
        censored: record.censored, failed: record.failed, inputTokens, cachedReadTokens, uncachedInputTokens: inputTokens - cachedReadTokens,
        cacheHitRate: inputTokens > 0 ? Number((cachedReadTokens / inputTokens).toFixed(3)) : null, hostCalls: record.hostCalls,
        outputTokens: record.totals.outputTokens, unknownUsage: record.totals.unknownUsage, usd: record.totals.usd, peakRequestBytes: record.peakRequestBytes,
        scriptCells: record.script.cells, innerCalls: record.script.innerCalls, promiseAll: record.script.promiseAll, toolErrors: record.toolErrors,
        latencyMs: record.totals.providerMs, wallMs: record.wallMs });
    }
    if (Object.keys(arms).length === 0) continue;
    mapping[`${caseId}:${alias}`] = Object.fromEntries(order.map((arm, i) => [LABELS[i]!, arm]));
    await save(path.join(packDir, `${caseId}-${safe(alias)}.json`), { case: caseId, task: TASKS[caseId],
      reviewQuestions: 'For each label: is the whole task done correctly (right values, failures reported, no stale or distractor data)? Was the call sequence sound and economical (rounds, retries, context pulled in)? Which label is preferable, by how much, and is any regression credible?',
      arms: Object.fromEntries(Object.entries(arms).sort()) });
  }
  await assertBlind(packDir);
  await save(path.join(DUMP_ROOT, 'blind-mapping.json'), mapping);
  await save(path.join(DUMP_ROOT, 'mechanical-summary.json'), summary);
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'), CAPS.panel);
  process.stdout.write(JSON.stringify({ packs: packDir, cells: summary.length, ledger: ledger.state }, null, 1) + '\n');
}

describe.skipIf(!phase)('tool-mode measurement eval', () => {
  it(`phase ${phase}`, async () => {
    assertIsolation();
    const restoreNetwork = installFixtureNetwork();
    const unregisterHostTools = registerHostTools();
    const closeLoopback = phase === 'pack' ? async () => {} : await serveLoopback();
    try {
      if (phase === 'capture') await capture();
      else if (phase === 'pilot' || phase === 'panel') await live(phase);
      else if (phase === 'pack') await pack();
      else throw new Error(`Unknown KODAX_TMM_PHASE ${phase}`);
    } finally {
      await closeLoopback();
      unregisterHostTools();
      restoreNetwork();
    }
  }, 14_400_000);
});
