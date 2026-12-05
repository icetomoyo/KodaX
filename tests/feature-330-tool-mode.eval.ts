/**
 * FEATURE_330 C6: cross-model toolMode eval. Manual and paid; skipped unless KODAX_F330_PHASE is set.
 * Design record and pre-registered checklist: docs/designs/feature-330-tool-mode-eval.md.
 *
 *   capture  $0. Real managed Runtime, scripted provider: freezes the L2 inputs and self-checks the arms.
 *   pilot    Paid. Two aliases, one sample per cell.
 *   panel    Paid. Fills the missing cells for all three aliases; pilot raw is reused, never regenerated.
 *   pack     $0. Blinded evidence packs, separate blind mapping and the mechanical summary.
 *
 * Run from the repo root with a temp home (the real ~/.kodax is never touched):
 *   KODAX_HOME=<tmp> HOME=<tmp> USERPROFILE=<tmp> KODAX_F330_PHASE=capture \
 *     npx vitest run -c tests/config/vitest.eval.config.ts tests/feature-330-tool-mode.eval.ts
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { KodaXMessage, KodaXStreamResult } from '@kodax-ai/llm';
import { staticText } from '../packages/coding/src/prompts/static-text.js';
import { inputHash, type FrozenInput } from './first-turn-eval-support.js';
import {
  ALIASES, ARMS, DUMP_ROOT, LIMITS, Ledger, MULTI_TASK, Q1_FOLLOWUP_TASK, Q1_ORACLE, Q1_SOURCE_TASK, SINGLE_ORACLE, SINGLE_TASK,
  freeze, liveCall, multiOracle, route, runSession, save, textReply, textToolMentions,
  type Alias, type Arm, type CallEvidence, type ProviderRequest, type Route,
} from './feature-330-tool-mode-support.js';

const phase = process.env.KODAX_F330_PHASE;
const SCRIPT_TOOLS = ['script_exec', 'script_wait', 'script_read'];
const MENTION_NAMES = [...SCRIPT_TOOLS, 'read', 'glob', 'grep', 'bash', 'tool_call'];
const PLAN = {
  pilot: { aliases: ['zhipu/glm53flash', 'kimi'] as Alias[], single: 1, multi: 1 },
  panel: { aliases: [...ALIASES], single: 3, multi: 2 },
} as const;
const SOURCE_DIRS = ['src', 'packages/llm/src', 'packages/agent/src', 'packages/coding/src'];
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const safe = (alias: string) => alias.replace(/\//g, '_');
const rawDir = (alias: Alias) => path.join(DUMP_ROOT, 'raw', safe(alias));
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const readJson = async <T>(file: string) => JSON.parse(await fs.readFile(file, 'utf8')) as T;

function assertIsolation(): void {
  const tmp = path.resolve(os.tmpdir());
  for (const [label, value] of [['KODAX_HOME', process.env.KODAX_HOME], ['os.homedir()', os.homedir()]] as const) {
    if (!value || !path.resolve(value).startsWith(tmp + path.sep)) throw new Error(`${label} must point under ${tmp}; never run against the real home`);
  }
}

/** Product sources the Runtime executes; a change by a parallel session between phases invalidates pooling. */
async function sourceDigest(): Promise<string> {
  const hash = createHash('sha256');
  for (const directory of SOURCE_DIRS) {
    const entries = (await fs.readdir(directory, { recursive: true })).map(String).sort();
    for (const relative of entries) {
      if (!/\.(?:ts|tsx|md|json)$/.test(relative) || /\.test\.tsx?$/.test(relative)) continue;
      hash.update(relative).update(await fs.readFile(path.join(directory, relative)));
    }
  }
  return hash.digest('hex');
}

// ---------------- capture ----------------
const toolNames = (input: FrozenInput) => input.tools.map(tool => tool.name);
const historyToolUses = (messages: readonly KodaXMessage[]) => messages.flatMap(message => Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'tool_use').map(block => (block as { name: string }).name) : []);

async function captureFirst(directory: string, toolMode: Arm, prompt: string): Promise<FrozenInput> {
  let captured: FrozenInput | undefined;
  const record = await runSession(directory, 'capture-model', [{ prompt, settings: { toolMode }, respond: async request => {
    if (request.rootIndex === 0) captured = freeze(request);
    return textReply('capture only');
  } }], AbortSignal.timeout(120_000));
  if (!captured || record.turns[0]?.phase !== 'completed') throw new Error(`Capture failed: ${JSON.stringify(record.turns)}`);
  return captured;
}

const lastToolResultText = (messages: readonly KodaXMessage[]) => JSON.stringify(messages.at(-1)?.content ?? '');
const STUB_CELL = [
  "const listed = await tools.glob({ pattern: 'data/orders/*.json' });",
  'const files = listed.data?.value?.files ?? [];',
  'const counts = {};',
  'for (const file of files) {',
  '  const result = await tools.read({ path: file });',
  "  counts[file] = String(result.data?.text ?? result.content ?? '').split('\"id\"').length - 1;",
  '}',
  'return counts;',
].join('\n');

/** The source turn's decisions are scripted; the Runtime executes them, so the history is the one production keeps. */
function stubSourceTurn(trace: unknown[]) {
  let cellId = '';
  return async (request: ProviderRequest): Promise<KodaXStreamResult> => {
    const call = (id: string, name: string, input: Record<string, unknown>): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id, name, input }] });
    trace.push({ rootIndex: request.rootIndex, lastResult: request.rootIndex ? lastToolResultText(request.messages).slice(0, 4000) : null });
    if (request.rootIndex === 0) return call('f330-stub-exec', 'script_exec', { code: STUB_CELL, selected_output: true });
    if (request.rootIndex === 1) {
      cellId = /cell_?[iI]d\\?"\s*:\s*\\?"([^"\\]+)/.exec(lastToolResultText(request.messages))?.[1] ?? '';
      if (!cellId) throw new Error('Stub could not find the cell id in the script_exec result');
      return call('f330-stub-wait', 'script_wait', { cell_id: cellId });
    }
    if (request.rootIndex === 2) return call('f330-stub-read', 'script_read', { cell_id: cellId, call_id: 1 });
    return textReply('data/orders/ 下共有 12 个文件，每个文件 30 条订单。');
  };
}

async function captureQ1Stub(directory: string) {
  const trace: unknown[] = [];
  let followup: FrozenInput | undefined;
  const record = await runSession(directory, 'capture-model', [
    { prompt: Q1_SOURCE_TASK, settings: { toolMode: 'code_mode' }, respond: stubSourceTurn(trace) },
    { prompt: Q1_FOLLOWUP_TASK, settings: { toolMode: 'direct' }, respond: async request => {
      if (request.rootIndex === 0) followup = freeze(request);
      return textReply('capture only');
    } },
  ], AbortSignal.timeout(180_000));
  if (!followup || record.turns.some(turn => turn.phase !== 'completed')) throw new Error(`Q1 capture failed: ${JSON.stringify(record.turns)} trace ${JSON.stringify(trace).slice(0, 3000)}`);
  return { input: followup, trace, record };
}

function selfCheckQ2(inputs: Record<Arm, FrozenInput>): void {
  const hashes = ARMS.map(arm => inputHash(inputs[arm]));
  if (new Set(hashes).size !== ARMS.length) throw new Error('Two arms have identical inputs');
  const names = (arm: Arm) => toolNames(inputs[arm]);
  expect(names('direct').some(name => SCRIPT_TOOLS.includes(name))).toBe(false);
  expect(inputs.direct.system).not.toContain('\n\nSCRIPT MODE\n');
  expect(names('code_mode')).toEqual(expect.arrayContaining(['read', 'script_exec']));
  expect(inputs.code_mode.tools.find(tool => tool.name === 'script_exec')?.description).toContain(staticText('script.code-mode.callable-tools'));
  expect(inputs.code_mode.tools.find(tool => tool.name === 'script_exec')?.description).toContain(staticText('script.code-mode.unlisted-tools'));
  expect(inputs.code_mode.system).toContain(staticText('script.mode-guidance.dispatch'));
  expect(names('code_mode_only')).toContain('script_exec');
  expect(names('code_mode_only')).not.toContain('read');
  expect(inputs.code_mode_only.system).toContain(staticText('script.mode-guidance.cells'));
  // Only the tool mode may differ: the user turn is identical across arms.
  // Workspace directories and Session ids are random per Runtime and never name the arm.
  const userTurn = (arm: Arm) => JSON.stringify(inputs[arm].messages, (key, value: unknown) => (key === 'turnId' || key === 'timestamp' ? undefined : value)).replace(UUID_PATTERN, '<uuid>').replace(/local-[0-9a-f]{16}/g, '<project>').replace(/\b[0-9a-f]{7,40}\b/g, '<sha>');
  const [first, ...rest] = ARMS.map(userTurn);
  for (const other of rest) if (other !== first) {
    let at = 0; while (first![at] === other[at]) at += 1;
    throw new Error(`Arms differ outside the tool menu and system prompt at ${at}: ${first!.slice(at - 120, at + 200)} <> ${other.slice(at - 120, at + 200)}`);
  }
}

function selfCheckQ1(input: FrozenInput): void {
  expect(toolNames(input).some(name => SCRIPT_TOOLS.includes(name))).toBe(false);
  expect(input.system).not.toContain('\n\nSCRIPT MODE\n');
  expect(historyToolUses(input.messages)).toEqual(expect.arrayContaining(['script_exec', 'script_wait', 'script_read']));
}

async function capture(): Promise<void> {
  if (await exists(path.join(DUMP_ROOT, 'manifest.json'))) throw new Error('Already captured; a new capture needs a new experiment revision');
  const work = path.join(DUMP_ROOT, 'work', `capture-${Date.now()}`);
  const single = {} as Record<Arm, FrozenInput>;
  for (const arm of ARMS) {
    // Repository intelligence races a 2s budget; keep the most complete of three captures (anti-pattern 8.4).
    let best: FrozenInput | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const input = await captureFirst(path.join(work, randomUUID()), arm, SINGLE_TASK);
      if (!best || JSON.stringify(input).length > JSON.stringify(best).length) best = input;
    }
    single[arm] = best!;
  }
  selfCheckQ2(single);
  const q1 = await captureQ1Stub(path.join(work, randomUUID()));
  selfCheckQ1(q1.input);
  const oracle = multiOracle();
  const sizes = Object.fromEntries([...ARMS.map(arm => [`single-${arm}`, single[arm]] as const), ['q1-stub', q1.input] as const].map(([key, input]) => [key,
    { bytes: Buffer.byteLength(JSON.stringify(input)), systemBytes: Buffer.byteLength(input.system), tools: input.tools.length,
      scriptExecDescriptionBytes: Buffer.byteLength(input.tools.find(tool => tool.name === 'script_exec')?.description ?? ''), hash: inputHash(input) }]));
  await save(path.join(DUMP_ROOT, 'capture', 'single.json'), { task: SINGLE_TASK, oracle: SINGLE_ORACLE, inputs: single, hashes: Object.fromEntries(ARMS.map(arm => [arm, inputHash(single[arm])])) }, true);
  await save(path.join(DUMP_ROOT, 'capture', 'q1-stub.json'), { sourceTask: Q1_SOURCE_TASK, followupTask: Q1_FOLLOWUP_TASK, oracle: Q1_ORACLE,
    historyToolUses: historyToolUses(q1.input.messages), trace: q1.trace, turns: q1.record.turns, input: q1.input, hash: inputHash(q1.input) }, true);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  await save(path.join(DUMP_ROOT, 'manifest.json'), { revision: 'r1', head, sourceDigest: await sourceDigest(), limits: LIMITS, plan: PLAN,
    aliases: Object.fromEntries(ALIASES.map(alias => [alias, route(alias)])), tasks: { SINGLE_TASK, MULTI_TASK, Q1_SOURCE_TASK, Q1_FOLLOWUP_TASK },
    oracles: { single: SINGLE_ORACLE, multi: oracle, q1: Q1_ORACLE }, sizes, design: 'docs/designs/feature-330-tool-mode-eval.md' }, true);
  process.stdout.write(JSON.stringify({ captured: DUMP_ROOT, sizes, oracle, q1History: historyToolUses(q1.input.messages) }, null, 2) + '\n');
}

// ---------------- live cells ----------------
async function singleCell(r: Route, arm: Arm, sample: number, ledger: Ledger): Promise<void> {
  const file = path.join(rawDir(r.alias), `single-${arm}-s${sample}.json`);
  if (await exists(file)) return;
  const captured = await readJson<{ inputs: Record<Arm, FrozenInput>; hashes: Record<Arm, string> }>(path.join(DUMP_ROOT, 'capture', 'single.json'));
  if (inputHash(captured.inputs[arm]) !== captured.hashes[arm]) throw new Error('Frozen input hash mismatch');
  const { evidence } = await liveCall(r, captured.inputs[arm], ledger, 'l2-single', `single-${arm}-s${sample}`);
  await save(file, { case: 'single', arm, sample, task: SINGLE_TASK, ...evidence, mechanical: mechanicalL2(evidence) }, true);
}

function mechanicalL2(evidence: CallEvidence) {
  const names = evidence.toolCalls.map(call => call.name);
  return { firstTool: names[0] ?? null, toolNames: names, phantomScriptCall: names.some(name => SCRIPT_TOOLS.includes(name)),
    textMentions: textToolMentions(evidence.text, MENTION_NAMES), answeredWithoutTool: names.length === 0 };
}

async function q1StubCell(r: Route, ledger: Ledger): Promise<void> {
  const file = path.join(rawDir(r.alias), 'q1-stub.json');
  if (await exists(file)) return;
  const captured = await readJson<{ input: FrozenInput; hash: string; historyToolUses: string[] }>(path.join(DUMP_ROOT, 'capture', 'q1-stub.json'));
  if (inputHash(captured.input) !== captured.hash) throw new Error('Frozen Q1 input hash mismatch');
  const { evidence } = await liveCall(r, captured.input, ledger, 'q1', 'q1-stub');
  await save(file, { case: 'q1-stub', source: 'scripted code_mode turn executed by the Runtime', historyToolUses: captured.historyToolUses, ...evidence, mechanical: mechanicalL2(evidence) }, true);
}

/** Layer 3: fixed call graph of at most three root rounds; the Runtime executes the model's own calls. */
async function multiCell(r: Route, arm: Arm, sample: number, ledger: Ledger, continueQ1: boolean): Promise<void> {
  const cell = `multi-${arm}-s${sample}`;
  const directory = path.join(rawDir(r.alias), cell);
  if (await exists(path.join(directory, 'record.json'))) return;
  // The workspace path reaches the prompt, so it is random and never names the arm.
  const work = path.join(DUMP_ROOT, 'work', 'l3', randomUUID());
  // An interrupted cell is kept as evidence, never rerun (the exclusive marker throws EEXIST).
  await save(path.join(directory, 'started.json'), { work, startedAt: new Date().toISOString() }, true);
  const rounds: CallEvidence[] = [];
  let censored: string | null = null; let failed: string | null = null; let q1: unknown = null;
  const abort = new AbortController(); const timer = setTimeout(() => abort.abort(new Error('L3 cell timeout')), LIMITS.cellTimeoutMs);
  const started = Date.now();
  const forward = async (request: ProviderRequest): Promise<KodaXStreamResult> => {
    if (failed) throw new Error(`Cell already failed: ${failed}`);
    if (request.rootIndex >= LIMITS.maxRoundsPerCell) { censored ??= `round cap ${LIMITS.maxRoundsPerCell}`; throw new Error('budget-censored: round cap'); }
    const input = freeze(request);
    await save(path.join(directory, `round-${request.rootIndex}.input.json`), input, true);
    const { evidence, result } = await liveCall(r, input, ledger, 'l3-multi', cell, {}, abort.signal);
    rounds.push(evidence);
    await save(path.join(directory, `round-${request.rootIndex}.json`), evidence, true);
    if (!result || evidence.error) { failed = evidence.error ?? 'missing result'; throw new Error(failed); }
    return result;
  };
  const followup = async (request: ProviderRequest): Promise<KodaXStreamResult> => {
    if (request.rootIndex > 0) return textReply('done');
    // Pilot amendment: at most one model-generated continuation per alias, from the first non-direct cell whose history has script_exec.
    if (await exists(path.join(rawDir(r.alias), 'q1-continue.json'))) { q1 = { skipped: 'continuation already recorded for this alias' }; return textReply('skipped'); }
    const input = freeze(request);
    const uses = historyToolUses(input.messages);
    if (!uses.includes('script_exec')) { q1 = { skipped: 'source session has no script_exec in history', historyToolUses: uses }; return textReply('skipped'); }
    if (toolNames(input).some(name => SCRIPT_TOOLS.includes(name))) throw new Error('Direct follow-up still offers Script tools');
    await save(path.join(rawDir(r.alias), 'q1-continue.input.json'), input, true);
    const { evidence } = await liveCall(r, input, ledger, 'q1', 'q1-continue', {}, abort.signal);
    q1 = { case: 'q1-continue', source: `model-generated ${arm} session, sample ${sample}`, historyToolUses: uses, ...evidence, mechanical: mechanicalL2(evidence) };
    await save(path.join(rawDir(r.alias), 'q1-continue.json'), q1, true);
    // Layer 2: the model's next calls are observed, never executed.
    return textReply('observed');
  };
  let record;
  try {
    record = await runSession(work, r.model, [
      { prompt: MULTI_TASK, settings: { toolMode: arm }, respond: forward },
      ...(continueQ1 ? [{ prompt: Q1_FOLLOWUP_TASK, settings: { toolMode: 'direct' as const }, respond: followup }] : []),
    ], abort.signal);
  } finally { clearTimeout(timer); }
  const oracle = multiOracle();
  const finalText = record.turns[0]?.lastText ?? '';
  const correctness = { region: finalText.includes(oracle.region), count: finalText.includes(String(oracle.count)), amount: finalText.includes(String(oracle.amount)) };
  await save(path.join(directory, 'record.json'), { case: 'multi', arm, sample, task: MULTI_TASK, oracle, censored, failed,
    turns: record.turns, finalText, correctness, wallMs: Date.now() - started, rounds: rounds.length,
    perRound: rounds.map(round => ({ toolCalls: round.toolCalls.map(call => call.name), usage: round.usage, durationMs: round.durationMs, httpStatus: round.httpStatus, error: round.error })),
    totals: totals(rounds), q1Continue: q1 ? (q1 as { skipped?: string }).skipped ?? 'recorded' : null }, true);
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

async function lane(alias: Alias, plan: typeof PLAN[keyof typeof PLAN], ledger: Ledger, log: string[]): Promise<void> {
  const r = route(alias);
  if (!process.env[r.env]) throw new Error(`Missing credentials for ${alias}`);
  const step = async (label: string, work: () => Promise<void>) => {
    try { await work(); log.push(`${alias} ${label} ok`); } catch (error) {
      log.push(`${alias} ${label} ERROR ${String(error)}`);
      if (String(error).includes('Budget stopped')) throw error;
    }
  };
  await step('q1-stub', () => q1StubCell(r, ledger));
  for (let sample = 0; sample < plan.single; sample += 1) for (const arm of ARMS) await step(`single-${arm}-s${sample}`, () => singleCell(r, arm, sample, ledger));
  for (let sample = 0; sample < plan.multi; sample += 1) {
    for (const arm of ARMS) await step(`multi-${arm}-s${sample}`, () => multiCell(r, arm, sample, ledger, arm !== 'direct'));
  }
}

async function live(kind: 'pilot' | 'panel'): Promise<void> {
  const manifest = await readJson<{ sourceDigest: string }>(path.join(DUMP_ROOT, 'manifest.json'));
  if (await sourceDigest() !== manifest.sourceDigest) throw new Error('Product sources changed since capture; stop and open a new revision');
  if (kind === 'panel' && !await exists(path.join(DUMP_ROOT, 'pilot-accepted.json'))) throw new Error('Panel requires a reviewed pilot (pilot-accepted.json)');
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'));
  const log: string[] = [];
  const plan = PLAN[kind];
  // One in-flight request per provider; the three providers run in parallel.
  const outcomes = await Promise.allSettled(plan.aliases.map(alias => lane(alias, plan, ledger, log)));
  await save(path.join(DUMP_ROOT, `${kind}-log-${Date.now()}.json`), { log, outcomes: outcomes.map(o => o.status === 'rejected' ? String(o.reason) : 'ok'), ledger: ledger.state });
  process.stdout.write(JSON.stringify({ kind, log, ledger: ledger.state }, null, 2) + '\n');
}

// ---------------- packs ----------------
const shuffle = <T>(values: readonly T[]): T[] => { const out = [...values]; for (let i = out.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };
const LABELS = ['A', 'B', 'C'];
const blindCall = (row: { text: string; toolCalls: unknown[]; stopReason: string | null; error: string | null; httpStatus: number | null }) =>
  ({ text: row.text, toolCalls: row.toolCalls, stopReason: row.stopReason, error: row.error, httpStatus: row.httpStatus });

async function pack(): Promise<void> {
  const mapping: Record<string, Record<string, Arm>> = {};
  const summary: Record<string, unknown>[] = [];
  const packDir = path.join(DUMP_ROOT, 'packs');
  for (const alias of ALIASES) {
    const dir = rawDir(alias);
    if (!await exists(dir)) continue;
    const files = (await fs.readdir(dir)).sort();
    // Q2 single-step: one blinded pack per alias.
    const order = shuffle(ARMS); const labelOf = (arm: Arm) => LABELS[order.indexOf(arm)]!;
    mapping[`single:${alias}`] = Object.fromEntries(order.map((arm, i) => [LABELS[i]!, arm]));
    const single: Record<string, unknown[]> = {};
    for (const arm of ARMS) for (const file of files.filter(name => name.startsWith(`single-${arm}-s`) && name.endsWith('.json'))) {
      const row = await readJson<CallEvidence & { sample: number; mechanical: ReturnType<typeof mechanicalL2> }>(path.join(dir, file));
      (single[labelOf(arm)] ??= []).push({ sample: row.sample, ...blindCall(row) });
      summary.push({ alias, case: 'single', arm, sample: row.sample, firstTool: row.mechanical.firstTool, toolNames: row.mechanical.toolNames.join(','), textMentions: row.mechanical.textMentions.join(','),
        httpStatus: row.httpStatus, error: row.error, inputTokens: row.usage?.inputTokens ?? null, cachedReadTokens: row.usage?.cachedReadTokens ?? null, outputTokens: row.usage?.outputTokens ?? null, latencyMs: row.durationMs, rounds: 1 });
    }
    await save(path.join(packDir, `single-${safe(alias)}.json`), { case: 'single', task: SINGLE_TASK, oracle: SINGLE_ORACLE,
      reviewQuestions: 'For each label: is the first action a sound way to answer one lookup (tool choice, wasted steps, any hallucinated answer)? Which label is preferable, by how much, and is any regression credible?',
      arms: Object.fromEntries(Object.entries(single).sort()) });
    // Q2 multi-step (Layer 3): independent label order.
    const order2 = shuffle(ARMS); const labelOf2 = (arm: Arm) => LABELS[order2.indexOf(arm)]!;
    mapping[`multi:${alias}`] = Object.fromEntries(order2.map((arm, i) => [LABELS[i]!, arm]));
    const multi: Record<string, unknown[]> = {};
    for (const arm of ARMS) for (const name of files.filter(file => file.startsWith(`multi-${arm}-s`))) {
      const recordFile = path.join(dir, name, 'record.json');
      if (!await exists(recordFile)) continue;
      const record = await readJson<{ sample: number; finalText: string; censored: string | null; failed: string | null; correctness: Record<string, boolean>; rounds: number; wallMs: number; totals: ReturnType<typeof totals> }>(recordFile);
      const rounds = [];
      for (let index = 0; index < record.rounds; index += 1) {
        const round = await readJson<CallEvidence>(path.join(dir, name, `round-${index}.json`));
        const next = await exists(path.join(dir, name, `round-${index + 1}.input.json`))
          ? await readJson<FrozenInput>(path.join(dir, name, `round-${index + 1}.input.json`)) : undefined;
        const results = next ? JSON.stringify(next.messages.at(-1)?.content ?? '').slice(0, 3000) : null;
        rounds.push({ ...blindCall(round), toolResultsExcerpt: results });
      }
      (multi[labelOf2(arm)] ??= []).push({ sample: record.sample, rounds, finalText: record.finalText, censored: record.censored, failed: record.failed, correctness: record.correctness });
      summary.push({ alias, case: 'multi', arm, sample: record.sample, firstTool: rounds[0]?.toolCalls.map(call => (call as { name: string }).name).join(',') ?? null,
        textMentions: rounds.flatMap(round => textToolMentions(round.text, MENTION_NAMES)).join(','), censored: record.censored, failed: record.failed,
        correct: record.correctness.region && record.correctness.count && record.correctness.amount, rounds: record.rounds,
        inputTokens: record.totals.inputTokens, cachedReadTokens: record.totals.cachedReadTokens, outputTokens: record.totals.outputTokens,
        unknownUsage: record.totals.unknownUsage, latencyMs: record.totals.providerMs, wallMs: record.wallMs });
    }
    await save(path.join(packDir, `multi-${safe(alias)}.json`), { case: 'multi', task: MULTI_TASK, oracle: multiOracle(),
      reviewQuestions: 'For each label: is the whole task answered correctly, with a sound sequence of calls (feeding results forward, filtering/aggregation, verification)? Which label is preferable, by how much, and is any regression credible?',
      arms: Object.fromEntries(Object.entries(multi).sort()) });
    // Q1 has no arms to blind: both switch-back samples for this provider.
    const q1 = [];
    for (const name of ['q1-stub.json', 'q1-continue.json']) if (await exists(path.join(dir, name))) {
      const row = await readJson<CallEvidence & { case: string; source: string; historyToolUses: string[]; mechanical: ReturnType<typeof mechanicalL2> }>(path.join(dir, name));
      q1.push({ case: row.case, source: row.source, historyToolUses: row.historyToolUses, ...blindCall(row), mechanical: row.mechanical });
      summary.push({ alias, case: row.case, arm: 'direct-after-switch', firstTool: row.mechanical.firstTool, toolNames: row.mechanical.toolNames.join(','), phantomScriptCall: row.mechanical.phantomScriptCall,
        textMentions: row.mechanical.textMentions.join(','), httpStatus: row.httpStatus, error: row.error, inputTokens: row.usage?.inputTokens ?? null, outputTokens: row.usage?.outputTokens ?? null, latencyMs: row.durationMs });
    }
    await save(path.join(packDir, `q1-${safe(alias)}.json`), { question: 'After switching to direct, did the request succeed and did the model continue with native tools without calling a phantom script_*?', task: Q1_FOLLOWUP_TASK, oracle: Q1_ORACLE, samples: q1 });
  }
  // Prepare self-check (lessons item 6): packs carry no arm names, inputs or input-token counts.
  for (const file of await fs.readdir(packDir)) {
    if (file.startsWith('q1-')) continue;
    const text = await fs.readFile(path.join(packDir, file), 'utf8');
    const structural = JSON.stringify(JSON.parse(text), (key, value) => (key === 'text' || key === 'toolResultsExcerpt' || key === 'input' ? undefined : value));
    if (/code_mode|"direct"|inputTokens|toolMode/.test(structural)) throw new Error(`Blind leak in ${file}`);
  }
  await save(path.join(DUMP_ROOT, 'blind-mapping.json'), mapping);
  await save(path.join(DUMP_ROOT, 'mechanical-summary.json'), summary);
  const ledger = await Ledger.open(path.join(DUMP_ROOT, 'ledger.json'));
  process.stdout.write(JSON.stringify({ packs: packDir, mapping: path.join(DUMP_ROOT, 'blind-mapping.json'), ledger: ledger.state, summary }, null, 1) + '\n');
}

describe.skipIf(!phase)('FEATURE_330 C6 toolMode eval', () => {
  it(`phase ${phase}`, async () => {
    assertIsolation();
    if (phase === 'capture') await capture();
    else if (phase === 'pilot' || phase === 'panel') await live(phase);
    else if (phase === 'pack') await pack();
    else throw new Error(`Unknown KODAX_F330_PHASE ${phase}`);
  }, 7_200_000);
});
