/**
 * Real multi-turn coding mode eval: `direct` vs `script` on pure coding tasks
 * (E1 multi-file bugfix, E2 14-file refactor with decoys, E3 feature + TDD, E4 quick 1-file fix).
 * Manual and paid; skipped unless KODAX_CME_PHASE is set.
 *
 *   capture  $0. Verifies every starter test passes & hidden oracle fails on baseline, captures both arms,
 *            and probes a compiled script cell running read/grep/edit/bash end to end.
 *   pilot    Paid. 1 fast model x E1-E4 x 2 arms x 1 sample = 8 cells.
 *   panel    Paid. 4 strongest families (glm54, k31pro, m4, ds/flash) x E1-E4 x 2 arms x 2 samples = 64 cells.
 *   pack     $0. Blinded per-case packs, separate blind mapping and mechanical summary.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXReasoningRequest, KodaXStreamResult } from '@kodax-ai/llm';
import type { FrozenInput } from './first-turn-eval-support.js';
import {
  Ledger, assertIsolation, freeze, liveCall, route, runSession, save, sourceDigest, textReply,
  type Alias, type CallEvidence, type LedgerCaps, type ProviderRequest, type Route,
} from './feature-330-tool-mode-support.js';
import {
  CODING_EVAL_CASES, CODING_FIXTURES, scoreCodingWorkspace, verifyCodingFixtures, writeCodingFixture,
  type CodingCaseId,
} from './coding-mode-eval-fixtures.js';
import { VARIANTS, applyVariant, type Variant } from './tool-mode-description-variants.js';

vi.mock('../packages/coding/src/agent-runtime/script/cell.js', () => import('../packages/coding/dist/agent-runtime/script/cell.js'));

const phase = process.env.KODAX_CME_PHASE;
const REVISION = 'r11';
const DUMP_ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'coding-mode-measurement', REVISION);

const CELL = Object.freeze({ roundCap: 14, maxIter: 15, maxOutputTokensPerCall: 16_384, requestTimeoutMs: 300_000, cellTimeoutMs: 2_400_000 });
const CAPS: Record<'pilot' | 'panel', LedgerCaps> = {
  pilot: { maxProviderCalls: 400, maxTotalTokens: 12_000_000, maxExternalSpendUsd: 2 },
  panel: { maxProviderCalls: 3000, maxTotalTokens: 80_000_000, maxExternalSpendUsd: 15 },
};
const STRONG4: Alias[] = ['zhipu/glm54', 'kimi/k31pro', 'mmx/m4', 'ds/flash'];
const REASONING: Partial<Record<Alias, KodaXReasoningRequest>> = { 'mmx/m4': { enabled: true, effort: 'low' } };
const ARMS_R10: readonly Variant[] = VARIANTS.filter(v => ['direct', 'script'].includes(v.id));

const PLAN = {
  pilot: { aliases: ['ds/flash'] as Alias[], cases: [...CODING_EVAL_CASES], samples: 1 },
  panel: { aliases: STRONG4, cases: [...CODING_EVAL_CASES], samples: 2 },
} as const;

const safe = (alias: string) => alias.replace(/\//g, '_');
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const readJson = async <T>(file: string) => JSON.parse(await fs.readFile(file, 'utf8')) as T;
const cellDir = (alias: Alias, caseId: CodingCaseId, arm: string, sample: number) => path.join(DUMP_ROOT, 'raw', safe(alias), `${caseId}-${arm}-s${sample}`);

// ---------------- capture ($0) ----------------
const call = (calls: [string, Record<string, unknown>][]): KodaXStreamResult => ({
  textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
  toolBlocks: calls.map(([name, input], index) => ({ type: 'tool_use', id: `cme-${name}-${index}`, name, input })),
});
const lastContent = (messages: readonly KodaXMessage[]) => JSON.stringify(messages.at(-1)?.content ?? '');

const PROBE_CELL = [
  'const g = await tools.grep({ pattern: "toSlug" });',
  'const r = await tools.read({ path: "src/slug.mjs" });',
  'return { grepHasSlug: g.text().includes("slug.mjs"), srcHasToSlug: r.text().includes("function toSlug") };',
].join('\n');

async function captureArm(variant: Variant): Promise<{ input: FrozenInput; results: string }> {
  let input: FrozenInput | undefined;
  let results = '';
  const dir = path.join(DUMP_ROOT, 'work', 'capture', randomUUID());
  const record = await runSession(dir, 'capture-model', [{
    prompt: CODING_FIXTURES.E4.task,
    settings: { toolMode: variant.toolMode },
    respond: async (request: ProviderRequest) => {
      if (request.rootIndex === 0) {
        input = applyVariant(freeze(request), variant);
        if (variant.toolMode === 'direct') return call([['read', { path: 'src/slug.mjs' }], ['bash', { command: 'node --test' }]]);
        return call([['script_exec', { code: PROBE_CELL }], ['bash', { command: 'node --test' }]]);
      }
      results = lastContent(request.messages);
      return textReply('capture only');
    },
  }], AbortSignal.timeout(300_000), {
    maxIter: CELL.maxIter,
    maxOutputTokens: CELL.maxOutputTokensPerCall,
    prepareWorkspace: ws => writeCodingFixture(ws, 'E4'),
  });
  if (!input || record.turns[0]?.phase !== 'completed') throw new Error(`Capture ${variant.id} failed`);
  return { input, results };
}

async function capture(): Promise<void> {
  const manifestFile = path.join(DUMP_ROOT, 'manifest.json');
  if (await exists(manifestFile)) throw new Error('Already captured; open a new revision to recapture');
  await verifyCodingFixtures(path.join(DUMP_ROOT, 'work', 'verify'));
  const inputs: Record<string, FrozenInput> = {};
  const probes: Record<string, string> = {};
  for (const variant of ARMS_R10) {
    const res = await captureArm(variant);
    inputs[variant.id] = res.input;
    probes[variant.id] = res.results;
  }
  await save(path.join(DUMP_ROOT, 'capture', 'first-requests.json'), { inputs });
  await save(path.join(DUMP_ROOT, 'capture', 'probes.json'), probes);
  const names = (id: string) => inputs[id]!.tools.map(t => t.name);
  expect(names('direct')).toEqual(expect.arrayContaining(['read', 'edit', 'grep', 'glob', 'bash']));
  expect(names('direct')).not.toContain('script_exec');
  expect(names('script')).toContain('script_exec');
  expect(names('script')).toContain('bash');
  expect(names('script')).not.toContain('read');
  expect(names('script')).not.toContain('edit');
  expect(probes.direct).toContain('function toSlug');
  expect(probes.script).toMatch(/\\?"grepHasSlug\\?"\s*:\s*true/);
  expect(probes.script).toMatch(/\\?"srcHasToSlug\\?"\s*:\s*true/);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  const sizes = Object.fromEntries(ARMS_R10.map(v => [v.id, { bytes: Buffer.byteLength(JSON.stringify(inputs[v.id])), tools: inputs[v.id]!.tools.length }]));
  await save(manifestFile, {
    revision: REVISION, head, sourceDigest: await sourceDigest(), cell: CELL, caps: CAPS, plan: PLAN,
    variants: ARMS_R10, reasoning: REASONING, sizes,
  }, true);
  process.stdout.write(JSON.stringify({ captured: manifestFile, head, sizes }, null, 2) + '\n');
}

// ---------------- live cells ----------------
function toolProfile(rounds: readonly CallEvidence[]) {
  const counts: Record<string, number> = {};
  const cells: string[] = [];
  for (const round of rounds) {
    for (const tc of round.toolCalls) {
      counts[tc.name] = (counts[tc.name] ?? 0) + 1;
      if (tc.name === 'script_exec') cells.push(String((tc.input as { code?: unknown }).code ?? ''));
    }
  }
  const innerCalls = cells.reduce((sum, code) => sum + (code.match(/(?:tools(?:\.\w+|\[['"]\w+['"]\])|\b(?:read|edit|write|grep|glob|bash|insert_after_anchor))\s*\(/g) ?? []).length, 0);
  return { counts, scriptCells: cells.length, innerCalls };
}

function toolErrors(messages: readonly KodaXMessage[]): number {
  return messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .filter(b => b.type === 'tool_result' && (b as { is_error?: boolean }).is_error === true).length;
}

function totals(rounds: readonly CallEvidence[]) {
  const known = rounds.filter(r => r.usage);
  return {
    calls: rounds.length,
    unknownUsage: rounds.length - known.length,
    inputTokens: known.reduce((s, r) => s + r.usage!.inputTokens, 0),
    cachedReadTokens: known.reduce((s, r) => s + (r.usage!.cachedReadTokens ?? 0), 0),
    outputTokens: known.reduce((s, r) => s + r.usage!.outputTokens, 0),
    providerMs: rounds.reduce((s, r) => s + r.durationMs, 0),
    usd: known.reduce((s, r) => s + (r.estimatedUsd ?? 0), 0),
  };
}

async function runCell(r: Route, caseId: CodingCaseId, variant: Variant, sample: number, ledger: Ledger): Promise<void> {
  const arm = variant.id;
  const directory = cellDir(r.alias, caseId, arm, sample);
  if (await exists(path.join(directory, 'record.json'))) return;
  const work = path.join(DUMP_ROOT, 'work', 'cells', randomUUID());
  await save(path.join(directory, 'started.json'), { work, startedAt: new Date().toISOString() }, true);
  const rounds: CallEvidence[] = [];
  const bytes: number[] = [];
  let censored: string | null = null;
  let failed: string | null = null;
  let lastInput: FrozenInput | undefined;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('cell timeout')), CELL.cellTimeoutMs);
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
    record = await runSession(work, r.model, [{ prompt: CODING_FIXTURES[caseId].task, settings: { toolMode: variant.toolMode }, respond: forward }],
      abort.signal, {
        maxIter: CELL.maxIter,
        maxOutputTokens: CELL.maxOutputTokensPerCall,
        prepareWorkspace: ws => writeCodingFixture(ws, caseId),
      });
  } finally { clearTimeout(timer); }
  const finalText = record.turns[0]?.lastText ?? '';
  const mechanical = await scoreCodingWorkspace(caseId, record.workspace);
  const profile = toolProfile(rounds);
  await save(path.join(directory, 'record.json'), {
    case: caseId, arm, sample, task: CODING_FIXTURES[caseId].task, censored, failed, turns: record.turns, finalText,
    mechanical, wallMs: Date.now() - started, rounds: rounds.length, peakRequestBytes: Math.max(0, ...bytes), requestBytes: bytes,
    perRound: rounds.map(round => ({ toolCalls: round.toolCalls.map(t => t.name), usage: round.usage, durationMs: round.durationMs, httpStatus: round.httpStatus, error: round.error })),
    profile, toolErrors: lastInput ? toolErrors(lastInput.messages) : 0, totals: totals(rounds),
  }, true);
}

async function live(kind: 'pilot' | 'panel'): Promise<void> {
  const manifest = await readJson<{ sourceDigest: string }>(path.join(DUMP_ROOT, 'manifest.json'));
  if (await sourceDigest() !== manifest.sourceDigest) throw new Error('Product sources changed since capture; stop and open a new revision');
  if (kind === 'panel' && !await exists(path.join(DUMP_ROOT, 'pilot-accepted.json'))) throw new Error('Panel requires pilot-accepted.json');
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'), CAPS[kind]);
  const plan = PLAN[kind];
  const log: string[] = [];
  const lanes = new Map<string, Alias[]>();
  for (const alias of plan.aliases) lanes.set(route(alias).provider, [...lanes.get(route(alias).provider) ?? [], alias]);
  const outcomes = await Promise.allSettled([...lanes.values()].map(async aliases => {
    for (const alias of aliases) if (!process.env[route(alias).env]) throw new Error(`Missing credentials for ${alias}`);
    for (let sample = 0; sample < plan.samples; sample += 1) for (const caseId of plan.cases) for (const variant of ARMS_R10) for (const alias of aliases) {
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
const LABELS = ['A', 'B', 'C'];
const shuffle = <T>(values: readonly T[]): T[] => { const out = [...values]; for (let i = out.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };

interface CellRecord {
  sample: number; finalText: string; censored: string | null; failed: string | null; rounds: number; peakRequestBytes: number; wallMs: number;
  mechanical: { correct: boolean; detail: Record<string, unknown> };
  profile: { counts: Record<string, number>; scriptCells: number; innerCalls: number };
  toolErrors: number; totals: ReturnType<typeof totals>;
}

async function assertBlind(packDir: string): Promise<void> {
  for (const file of await fs.readdir(packDir)) {
    const structural = JSON.stringify(JSON.parse(await fs.readFile(path.join(packDir, file), 'utf8')), (key, value: unknown) =>
      (key === 'text' || key === 'toolResultsExcerpt' || key === 'input' || key === 'finalText' || key === 'detail' ? undefined : value));
    if (/code_mode|"direct"|inputTokens|toolMode|roundCap/.test(structural)) throw new Error(`Blind leak in ${file}`);
  }
}

async function pack(): Promise<void> {
  const packDir = path.join(DUMP_ROOT, 'packs');
  await fs.rm(packDir, { recursive: true, force: true });
  const mapping: Record<string, Record<string, string>> = {};
  const summary: Record<string, unknown>[] = [];
  for (const alias of PLAN.panel.aliases) for (const caseId of PLAN.panel.cases) {
    const order = shuffle(ARMS_R10.map(v => v.id));
    const arms: Record<string, unknown[]> = {};
    for (const arm of order) for (let sample = 0; sample < PLAN.panel.samples; sample += 1) {
      const dir = cellDir(alias, caseId, arm, sample);
      if (!await exists(path.join(dir, 'record.json'))) continue;
      const record = await readJson<CellRecord>(path.join(dir, 'record.json'));
      const roundIds = (await fs.readdir(dir))
        .map(f => /^round-(\d+)\.json$/.exec(f)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number)
        .sort((a, b) => a - b);
      const rounds = [];
      for (let i = 0; i < roundIds.length; i += 1) {
        const index = roundIds[i]!;
        const round = await readJson<CallEvidence>(path.join(dir, `round-${index}.json`));
        const nextIndex = roundIds[i + 1];
        const nextFile = nextIndex !== undefined ? path.join(dir, `round-${nextIndex}.input.json`) : undefined;
        const next = nextFile && await exists(nextFile) ? await readJson<FrozenInput>(nextFile) : undefined;
        rounds.push({ text: round.text, toolCalls: round.toolCalls, stopReason: round.stopReason, error: round.error,
          toolResultsExcerpt: next ? JSON.stringify(next.messages.at(-1)?.content ?? '').slice(0, 2000) : null });
      }
      (arms[LABELS[order.indexOf(arm)]!] ??= []).push({
        sample, rounds, finalText: record.finalText, censored: record.censored, failed: record.failed,
        mechanicalCorrect: record.mechanical.correct, detail: record.mechanical.detail,
        roundCount: record.rounds, peakRequestKB: Math.round(record.peakRequestBytes / 1024),
      });
      const { inputTokens, cachedReadTokens } = record.totals;
      summary.push({
        alias, case: caseId, arm, sample, correct: record.mechanical.correct, detail: record.mechanical.detail,
        rounds: record.rounds, censored: record.censored, failed: record.failed,
        inputTokens, cachedReadTokens, uncachedInputTokens: inputTokens - cachedReadTokens,
        outputTokens: record.totals.outputTokens, unknownUsage: record.totals.unknownUsage, usd: record.totals.usd,
        peakRequestBytes: record.peakRequestBytes, scriptCells: record.profile.scriptCells, innerCalls: record.profile.innerCalls,
        toolCounts: record.profile.counts, toolErrors: record.toolErrors, latencyMs: record.totals.providerMs, wallMs: record.wallMs,
      });
    }
    if (Object.keys(arms).length === 0) continue;
    mapping[`${caseId}:${alias}`] = Object.fromEntries(order.map((arm, i) => [LABELS[i]!, arm]));
    await save(path.join(packDir, `${caseId}-${safe(alias)}.json`), {
      case: caseId, task: CODING_FIXTURES[caseId].task, arms: Object.fromEntries(Object.entries(arms).sort()),
    });
  }
  await assertBlind(packDir);
  await save(path.join(DUMP_ROOT, 'blind-mapping.json'), mapping);
  await save(path.join(DUMP_ROOT, 'mechanical-summary.json'), summary);
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'), CAPS.panel);
  process.stdout.write(JSON.stringify({ packs: packDir, cells: summary.length, ledger: ledger.state }, null, 1) + '\n');
}

describe.skipIf(!phase)('coding-mode measurement eval', () => {
  it(`phase ${phase}`, async () => {
    assertIsolation();
    if (phase === 'capture') await capture();
    else if (phase === 'pilot' || phase === 'panel') await live(phase);
    else if (phase === 'pack') await pack();
    else throw new Error(`Unknown KODAX_CME_PHASE ${phase}`);
  }, 14_400_000);
});
