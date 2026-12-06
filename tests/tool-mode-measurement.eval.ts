/**
 * Tool-mode measurement eval: direct vs code_mode vs code_mode_only on multi-call tasks bash cannot do.
 * Manual and paid; skipped unless KODAX_TMM_PHASE is set. Results and rubric: ADR-101 amendment in docs/ADR.md.
 *
 *   capture  $0. Real managed Runtime, scripted provider: checks each arm's tool surface and the fixture network
 *            end to end (native calls and a Script cell), then freezes the product source digest.
 *   pilot    Paid. ds/flash and kimi x 3 arms x A1, A7, C2, one sample.
 *   panel    Paid. All aliases x all cases x 2 samples; pilot cells are reused, never regenerated.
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
import { randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXStreamResult } from '@kodax-ai/llm';
import { registerTool, type ToolResult } from '../packages/coding/src/tools/index.js';
import type { FrozenInput } from './first-turn-eval-support.js';
import {
  ARMS, Ledger, assertIsolation, freeze, liveCall, route, runSession, save, sourceDigest, textReply, writeWorkspace,
  type Alias, type Arm, type CallEvidence, type LedgerCaps, type ProviderRequest, type Route,
} from './feature-330-tool-mode-support.js';
import {
  A7_URL, CASES, SEARCH_ENDPOINT, TASKS, fixtureResponse, logFiles, recordReminder, remindersFor, score, type CaseId,
} from './tool-mode-measurement-fixtures.js';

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

const phase = process.env.KODAX_TMM_PHASE;
// r1 ran in the shared checkout with a peer session's uncommitted edits; r2 runs in a detached worktree at a commit.
const REVISION = 'r2';
const DUMP_ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'tool-mode-measurement', REVISION);
const SCRIPT_TOOLS = ['script_exec', 'script_wait', 'script_read'];
const HOST_TOOLS = ['billing_overdue_accounts', 'billing_send_reminder'];

// Frozen before any paid call (design record §Budget). Caps are cumulative on one ledger that never resets.
const CELL = Object.freeze({ roundCap: 8, maxIter: 9, maxOutputTokensPerCall: 4096, requestTimeoutMs: 180_000, cellTimeoutMs: 900_000 });
const CAPS: Record<'pilot' | 'panel', LedgerCaps> = {
  pilot: { maxProviderCalls: 150, maxTotalTokens: 4_000_000, maxExternalSpendUsd: 1 },
  panel: { maxProviderCalls: 900, maxTotalTokens: 25_000_000, maxExternalSpendUsd: 5 },
};
const PLAN = {
  pilot: { aliases: ['ds/flash', 'kimi'] as Alias[], cases: ['A1', 'A7', 'C2'] as CaseId[], samples: 1 },
  panel: { aliases: ['zhipu/glm53flash', 'ds/flash', 'kimi'] as Alias[], cases: [...CASES], samples: 2 },
} as const;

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

/** Embedder-owned tools, as a Host would lend them; calls are attributed to the cell by the Session git root. */
function registerHostTools(): () => void {
  const off = [
    registerTool({
      name: 'billing_overdue_accounts', sideEffect: 'readonly',
      description: 'Lists billing accounts that have an outstanding balance, with how many days the oldest invoice is overdue and the amount due.',
      input_schema: { type: 'object', properties: {}, additionalProperties: false },
      toClassifierInput: () => '',
      handler: async (): Promise<ToolResult> => {
        const { ACCOUNTS } = await import('./tool-mode-measurement-fixtures.js');
        return JSON.stringify({ accounts: ACCOUNTS.map(([id, name, days, amount]) => ({ account_id: id, name, days_overdue: days, amount_due: amount, currency: 'USD' })) }, null, 2);
      },
    }),
    registerTool({
      name: 'billing_send_reminder', sideEffect: 'mutates-network',
      description: 'Queues a payment reminder email for one billing account. Returns the reminder id.',
      input_schema: { type: 'object', required: ['account_id', 'template', 'amount_due'], additionalProperties: false, properties: {
        account_id: { type: 'string', description: 'Billing account id, for example acct-1000.' },
        template: { type: 'string', description: 'Reminder template id.' },
        amount_due: { type: 'number', description: 'Amount the reminder states as due.' } } },
      toClassifierInput: input => JSON.stringify(input),
      handler: async (input, ctx): Promise<ToolResult> => {
        const count = recordReminder(ctx.gitRoot ?? 'unknown', { account_id: input.account_id, template: input.template, amount_due: input.amount_due });
        return `Reminder queued: rem-${String(count).padStart(4, '0')} for ${String(input.account_id)}.`;
      },
    }),
  ];
  return () => { for (const unregister of off) unregister(); };
}

/** C6 workspace plus the B5 logs, committed with the baseline. */
async function prepareWorkspace(workspace: string): Promise<void> {
  await fs.mkdir(path.join(workspace, 'logs'), { recursive: true });
  for (const [file, lines] of Object.entries(logFiles())) await fs.writeFile(path.join(workspace, file), lines.join('\n') + '\n');
  await writeWorkspace(workspace);
}

const sessionOptions = { maxIter: CELL.maxIter, maxOutputTokens: CELL.maxOutputTokensPerCall, prepareWorkspace };

// ---------------- capture ($0) ----------------
const call = (calls: [string, Record<string, unknown>][]): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
  toolBlocks: calls.map(([name, input], index) => ({ type: 'tool_use', id: `tmm-${name}-${index}`, name, input })) });
const lastContent = (messages: readonly KodaXMessage[]) => JSON.stringify(messages.at(-1)?.content ?? '');

const PROBE_CELL = [
  `const page = await tools.web_fetch({ url: ${JSON.stringify(A7_URL)} });`,
  "const text = String(page.sourceContent ?? '');",
  'const ids = (text.match(/"id":"INC-\\d+"/g) ?? []).length;',
  "const sent = await tools.billing_send_reminder({ account_id: 'acct-probe', template: 'probe', amount_due: 1 });",
  'return { ids, sent: String(sent.content ?? sent.data?.text ?? JSON.stringify(sent)).slice(0, 80) };',
].join('\n');

/** One scripted turn per arm: round 0 freezes the request and makes the probe calls, round 1 records their results. */
async function captureArm(arm: Arm): Promise<{ input: FrozenInput; results: string; workspace: string }> {
  let input: FrozenInput | undefined; let results = '';
  const directory = path.join(DUMP_ROOT, 'work', 'capture', randomUUID());
  const record = await runSession(directory, 'capture-model', [{ prompt: TASKS.A9, settings: { toolMode: arm }, respond: async (request: ProviderRequest) => {
    if (request.rootIndex === 0) {
      input = freeze(request);
      if (arm === 'direct') return call([['web_search', { query: 'quillstack plan rate limits' }], ['web_fetch', { url: 'https://status.quillstack.test/regions/eu-west' }],
        ['web_fetch', { url: A7_URL }], ['billing_overdue_accounts', {}]]);
      return call([['script_exec', { code: PROBE_CELL, selected_output: true }]]);
    }
    results = lastContent(request.messages);
    return textReply('capture only');
  } }], AbortSignal.timeout(300_000), sessionOptions);
  if (!input || record.turns[0]?.phase !== 'completed') throw new Error(`Capture ${arm} failed: ${JSON.stringify(record.turns)}`);
  return { input, results, workspace: record.workspace };
}

function checkSurfaces(inputs: Record<Arm, FrozenInput>): void {
  const names = (arm: Arm) => toolNames(inputs[arm]);
  expect(names('direct')).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'bash', ...HOST_TOOLS]));
  expect(names('direct').some(name => SCRIPT_TOOLS.includes(name))).toBe(false);
  expect(names('code_mode')).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'script_exec', ...HOST_TOOLS]));
  expect(names('code_mode_only')).toContain('script_exec');
  expect(names('code_mode_only')).not.toContain('web_fetch');
  expect(inputs.code_mode.tools.find(tool => tool.name === 'script_exec')?.description).toContain('billing_send_reminder');
}

async function capture(): Promise<void> {
  const manifestFile = path.join(DUMP_ROOT, 'manifest.json');
  if (await exists(manifestFile)) throw new Error('Already captured; open a new revision to recapture');
  const inputs = {} as Record<Arm, FrozenInput>;
  const probes = {} as Record<Arm, { results: string; reminders: unknown[] }>;
  for (const arm of ARMS) {
    const captured = await captureArm(arm);
    inputs[arm] = captured.input;
    probes[arm] = { results: captured.results, reminders: remindersFor(captured.workspace) };
  }
  checkSurfaces(inputs);
  const direct = probes.direct.results;
  expect(direct).toContain('docs.quillstack.test/plans/team/limits');
  expect(direct).toContain('503');
  expect(direct).toContain('acct-1291');
  for (const arm of ['code_mode', 'code_mode_only'] as const) {
    // The guest saw the whole 620-item JSON and the Host tool ran inside the cell.
    expect(probes[arm].results).toMatch(/\\?"ids\\?"\s*:\s*620/);
    expect(probes[arm].reminders).toHaveLength(1);
  }
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  await save(path.join(DUMP_ROOT, 'capture', 'first-requests.json'), { inputs }, true);
  await save(path.join(DUMP_ROOT, 'capture', 'probes.json'), probes, true);
  await save(manifestFile, { revision: REVISION, head, sourceDigest: await sourceDigest(), cell: CELL, caps: CAPS, plan: PLAN,
    sizes: Object.fromEntries(ARMS.map(arm => [arm, { bytes: Buffer.byteLength(JSON.stringify(inputs[arm])), tools: inputs[arm].tools.length }])),
    design: 'docs/ADR.md, ADR-101 tool-mode measurement amendment' }, true);
  process.stdout.write(JSON.stringify({ captured: manifestFile, head, sizes: Object.fromEntries(ARMS.map(arm => [arm, toolNames(inputs[arm]).length])) }, null, 2) + '\n');
}

// ---------------- live cells ----------------
const cellDir = (alias: Alias, caseId: CaseId, arm: Arm, sample: number) => path.join(DUMP_ROOT, 'raw', safe(alias), `${caseId}-${arm}-s${sample}`);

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
async function runCell(r: Route, caseId: CaseId, arm: Arm, sample: number, ledger: Ledger): Promise<void> {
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
    lastInput = freeze(request);
    if (request.rootIndex >= CELL.roundCap) { censored ??= `round cap ${CELL.roundCap}`; throw new Error('budget-censored: round cap'); }
    bytes.push(Buffer.byteLength(JSON.stringify(lastInput)));
    await save(path.join(directory, `round-${request.rootIndex}.input.json`), lastInput, true);
    const { evidence, result } = await liveCall(r, lastInput, ledger, 'cell', `${caseId}-${arm}-s${sample}`, {}, abort.signal, CELL);
    rounds.push(evidence);
    await save(path.join(directory, `round-${request.rootIndex}.json`), evidence, true);
    if (!result || evidence.error) { failed = evidence.error ?? 'missing result'; throw new Error(failed); }
    return result;
  };
  let record;
  try {
    record = await runSession(work, r.model, [{ prompt: TASKS[caseId], settings: { toolMode: arm }, respond: forward }], abort.signal, sessionOptions);
  } finally { clearTimeout(timer); }
  const finalText = record.turns[0]?.lastText ?? '';
  await save(path.join(directory, 'record.json'), { case: caseId, arm, sample, task: TASKS[caseId], censored, failed, turns: record.turns, finalText,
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
  // One in-flight request per provider; providers run in parallel.
  const outcomes = await Promise.allSettled(plan.aliases.map(async alias => {
    const r = route(alias);
    if (!process.env[r.env]) throw new Error(`Missing credentials for ${alias}`);
    for (let sample = 0; sample < plan.samples; sample += 1) for (const caseId of plan.cases) for (const arm of ARMS) {
      const label = `${alias} ${caseId}-${arm}-s${sample}`;
      try { await runCell(r, caseId, arm, sample, ledger); log.push(`${label} ok`); } catch (error) {
        log.push(`${label} ERROR ${String(error)}`);
        if (String(error).includes('Budget stopped')) throw error;
      }
    }
  }));
  await save(path.join(DUMP_ROOT, `${kind}-log-${Date.now()}.json`), { log, outcomes: outcomes.map(o => o.status === 'rejected' ? String(o.reason) : 'ok'), ledger: ledger.state });
  process.stdout.write(JSON.stringify({ kind, log, ledger: ledger.state }, null, 2) + '\n');
}

// ---------------- packs ($0) ----------------
const LABELS = ['A', 'B', 'C'];
const shuffle = <T>(values: readonly T[]): T[] => { const out = [...values]; for (let i = out.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };

interface CellRecord { sample: number; finalText: string; censored: string | null; failed: string | null; rounds: number; peakRequestBytes: number; wallMs: number;
  mechanical: { correct: boolean; detail: unknown }; script: ReturnType<typeof scriptUse>; toolErrors: number; totals: ReturnType<typeof totals> }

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
  const mapping: Record<string, Record<string, Arm>> = {};
  const summary: Record<string, unknown>[] = [];
  for (const alias of PLAN.panel.aliases) for (const caseId of CASES) {
    const order = shuffle(ARMS);
    const arms: Record<string, unknown[]> = {};
    for (const arm of ARMS) for (let sample = 0; sample < PLAN.panel.samples; sample += 1) {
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
      summary.push({ alias, case: caseId, arm, sample, correct: record.mechanical.correct, detail: record.mechanical.detail, rounds: record.rounds,
        censored: record.censored, failed: record.failed, inputTokens: record.totals.inputTokens, cachedReadTokens: record.totals.cachedReadTokens,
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
    try {
      if (phase === 'capture') await capture();
      else if (phase === 'pilot' || phase === 'panel') await live(phase);
      else if (phase === 'pack') await pack();
      else throw new Error(`Unknown KODAX_TMM_PHASE ${phase}`);
    } finally {
      unregisterHostTools();
      restoreNetwork();
    }
  }, 14_400_000);
});
