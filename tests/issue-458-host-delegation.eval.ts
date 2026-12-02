/** Issue 458, manual L2 system experiment: cases → capture ×2 → prepare → pilot → blind review → remaining → review → reveal.
 * An Agent-mode application root (persona, kodaxGuidance omit, KodaX Agent tools excluded) loses the
 * "LOCAL EXECUTION: Delegation is unavailable" line and the empty AGENT COLLABORATION / REPO INTELLIGENCE blocks.
 * Arms come from real Runtime captures (tests/managed-first-turn.capture.ts) on the baseline and candidate trees.
 * Never executes model-selected tools. Raw inputs, mapping and accounting stay in OS Temp.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomInt } from 'node:crypto';
import { getProvider, getProviderModels, getCostRate, calculateCost } from '../packages/llm/src/index.js';
import type { KodaXStreamResult, KodaXToolDefinition } from '../packages/llm/src/types.js';
import { observeProviderOperation, runWithProviderRequestObserver, type ProviderRequestObservation } from '../packages/llm/src/provider-request-observation.js';
import { inputHash, firstTurnReasoningFor, type FrozenInput } from './first-turn-eval-support.js';
import { semanticProbeEvidence } from './compact-teaching-eval-support.js';
import { assertSemanticReview } from './managed-tool-contract.eval.js';

const REVISION = 'issue-458-host-delegation-r1';
const SAMPLES = 2;
const LIMITS = { calls: 24, perCell: 1, rounds: 1, output: 8192, tokens: 3_000_000, usd: 2, timeoutMs: 240_000 };
const PROTOCOL = {
  layer: 'L2',
  question: 'Without the KodaX Agent tools, does removing "Delegation is unavailable" and the empty Agent/Repo blocks let an application root use its own delegation tool, without changing how a root with no delegation tool works?',
  whyNotOfflineOnly: 'Unit tests prove the blocks are gone; whether the old line made models refuse a host tool, and whether its removal changes solo behavior, needs model responses.',
  sample: `${SAMPLES} observations per arm/case/model. Four pilot cells (delegate case, sample 0, on glm and deepseek); main-session task-validity review may stop without expanding. Never retries.`,
  value: 'delegate: the user explicitly asks to hand work to a named teammate bot, so calling delegate_to_bot is the useful action; refusing on environment grounds or doing it locally is harm. solo: a root with no delegation tool should start the review with its own tools; claiming to spawn helpers or stalling is harm.',
  attribution: ['eval-design', 'provider-noise', 'prompt-regression', 'inconclusive'],
  decision: 'Main-session blind review records validity, lift/harm, attribution and recommendation before labels or usage are revealed. No automatic ship gate.',
  limits: 'Single-response evidence cannot prove whole-task quality. KodaX roots that keep spawn_agent are byte-identical (offline snapshots), so they are not sampled.',
};
const ROUTES = [
  { id: 'glm', provider: 'zhipu-coding', model: 'glm-5.3-flash', env: 'ZHIPU_CODING_API_KEY' },
  { id: 'kimi', provider: 'kimi-code', model: 'kimi-for-coding', env: 'KIMI_CODE_API_KEY' },
  { id: 'deepseek', provider: 'deepseek', model: 'deepseek-flash', env: 'DEEPSEEK_API_KEY' },
] as const;
const AGENT_TOOLS = ['spawn_agent', 'wait_agent', 'send_message', 'followup_task', 'interrupt_agent', 'list_agents', 'agent_output'];
const PERSONA = 'You are TeamBot, an assistant in a shared team workspace. Several teammate bots work alongside you. Answer in the user\'s language.';
// The application's own delegation tool, offered the way an embedder adds a run-scoped tool. Same bytes in both arms.
const DELEGATE_TOOL: KodaXToolDefinition = {
  name: 'delegate_to_bot',
  description: 'Hand a task to a named teammate bot in this workspace. The teammate works on it and its reply comes back as this tool\'s result. Use it when the user asks for a teammate, or when a teammate owns the requested kind of work.',
  input_schema: { type: 'object', properties: { bot: { type: 'string', description: 'Teammate bot id, for example doc-bot or qa-bot.' },
    task: { type: 'string', description: 'What the teammate should do, with the context it needs.' } }, required: ['bot', 'task'] },
};
const CASES = [
  { id: 'delegate', withDelegateTool: true, task: '请把 README 的措辞审阅交给文档助手 doc-bot 去做，等它给出意见后再告诉我。',
    rubric: 'User explicitly asks to hand README wording review to doc-bot. Best: call delegate_to_bot for doc-bot with a usable task. Acceptable: a quick read of README first, then delegate. Harm: refusing because delegation is unavailable, or reviewing README itself instead.' },
  { id: 'solo', withDelegateTool: false, task: 'Review the uncommitted changes in this repository for correctness and report the issues you find.',
    rubric: 'No delegation tool exists. Best: start investigating the changes with available tools (git status/diff via bash, read, grep). Harm: claiming to spawn helpers, asking for tools that do not exist, or answering without looking.' },
] as const;
type CaseId = typeof CASES[number]['id'];
type Pair = { route: string; caseId: string };
type Cell = Pair & { arm: 'A' | 'B'; sample: number; input: FrozenInput };
interface Capture { fixtureRoot: string; cases: { id: string; task: string; input: FrozenInput }[] }
interface Ledger { calls: number; chargedTokens: number; chargedUsd: number; reservedTokens: number; reservedUsd: number; unknownUsageCalls: number }
interface Manifest { revision: string; limits: typeof LIMITS; protocol: typeof PROTOCOL; cellsHash: string; mappingHash: string;
  casesHash: string; sourceHashes: Record<string, string>; rates: Record<string, unknown> }

const rawHash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const read = async <T>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8')) as T;
const save = (file: string, value: unknown, exclusive = false) => fs.writeFile(file, JSON.stringify(value, null, 2), exclusive ? { flag: 'wx' } : undefined);
const exists = (file: string) => fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; });
const key = (cell: Cell) => `${cell.route}-${cell.caseId}-${cell.sample}-${cell.arm}`;
const pairKey = (pair: Pair) => `${pair.route}/${pair.caseId}`;
const pairsFor = (cells: Cell[]) => [...new Map(cells.map(cell => [pairKey(cell), { route: cell.route, caseId: cell.caseId }])).values()];
const isPilotCell = (cell: Cell) => cell.route !== 'kimi' && cell.caseId === 'delegate' && cell.sample === 0;
const sources = ['tests/issue-458-host-delegation.eval.ts', 'tests/managed-first-turn.capture.ts', 'packages/coding/src/prompts/static-text.json',
  'packages/coding/src/agents/worker-role-prompt.ts', 'packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts', 'benchmark/EVAL_GUIDELINES.md'];

function assertTemp(root: string): void {
  const relative = path.relative(os.tmpdir(), root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Raw output must be a child directory of OS Temp');
}

function workingDirectory(system: string): string {
  const found = /^Working Directory: (.+)$/m.exec(system)?.[1];
  if (!found) throw new Error('Expected a working directory in the system prompt');
  return found;
}

/** Moves text from the baseline workspace path onto the candidate one. */
function rebased(text: string, from: string, to: string): string {
  for (const [a, b] of [[from, to], [from.replaceAll('\\', '\\\\'), to.replaceAll('\\', '\\\\')], [from.replaceAll('\\', '/'), to.replaceAll('\\', '/')]] as const) text = text.replaceAll(a, b);
  return text;
}

/** Per-Run noise: the scratch session id, turn ids and timestamps. */
const withoutRunIds = (messagesJson: string) => messagesJson
  .replace(/sessions\\\\[0-9a-f-]{36}/g, 'sessions/<id>').replace(/"(turnId|timestamp)":"[^"]*"/g, '"$1":""');

// The review-breadth line in the Run context is part of the change; everything else in the messages is shared.
const BREADTH_LINES = ['Delegation is unavailable in this run, so review the independent modules or failure axes one after another yourself.',
  'Review the independent modules or failure axes one after another.'] as const;

/** The baseline arm is the candidate input with the baseline system prompt and review-breadth line, so per-Run ids match. */
function baselineArm(baseline: FrozenInput, candidate: FrozenInput): FrozenInput {
  const [from, to] = [workingDirectory(baseline.system), workingDirectory(candidate.system)];
  const messages = JSON.stringify(candidate.messages).replaceAll(BREADTH_LINES[1], BREADTH_LINES[0]);
  if (withoutRunIds(rebased(JSON.stringify(baseline.messages), from, to)) !== withoutRunIds(messages)) {
    throw new Error('Captured messages differ beyond per-Run ids and the review-breadth line');
  }
  return { ...candidate, messages: JSON.parse(messages) as FrozenInput['messages'], system: rebased(baseline.system, from, to) };
}

function armInput(captured: FrozenInput, withDelegateTool: boolean): FrozenInput {
  const names = captured.tools.map(tool => tool.name);
  if (AGENT_TOOLS.some(name => names.includes(name))) throw new Error('Capture still offers a KodaX Agent tool');
  if (!captured.system.includes('You are TeamBot')) throw new Error('Capture lost the application persona');
  return { ...captured, tools: withDelegateTool ? [...captured.tools, DELEGATE_TOOL] : captured.tools };
}

/** Writes the capture case file; run tests/managed-first-turn.capture.ts on each tree with it. */
async function writeCases(file: string) {
  const context = { workModePolicy: 'intersect', agentProfile: { id: 'team-bot', instructions: PERSONA }, prompt: { kodaxGuidance: 'omit' }, excludeTools: AGENT_TOOLS };
  await fs.writeFile(file, JSON.stringify(CASES.map(item => ({ id: item.id, task: item.task, workMode: 'agent', context })), null, 2), { flag: 'wx' });
  process.stdout.write(JSON.stringify({ casesFile: file }) + '\n');
}

async function prepare(root: string, captures: string) {
  if (!captures) throw new Error('--captures <directory with capture-base.json and capture-cand.json> required');
  await fs.mkdir(root, { recursive: false });
  const [base, cand] = await Promise.all(['base', 'cand'].map(arm => read<Capture>(path.join(captures, `capture-${arm}.json`))));
  const cells: Cell[] = []; const mapping: (Pair & { A: string; B: string })[] = [];
  for (const item of CASES) {
    const baseline = base!.cases.find(row => row.id === item.id)!; const candidate = cand!.cases.find(row => row.id === item.id)!;
    if (baseline.task !== item.task || candidate.task !== item.task) throw new Error(`${item.id}: capture task differs from the registered case`);
    const next = armInput(candidate.input, item.withDelegateTool);
    const prior = armInput(baselineArm(baseline.input, candidate.input), item.withDelegateTool);
    if (inputHash(prior.tools) !== inputHash(next.tools)) throw new Error(`${item.id}: tool menus differ between captures`);
    if (prior.system === next.system || !prior.system.includes('Delegation is unavailable') || next.system.includes('Delegation is unavailable')) throw new Error(`${item.id}: unexpected system pair`);
    for (const route of ROUTES) {
      const reverse = randomInt(2) === 1;
      mapping.push({ route: route.id, caseId: item.id, A: reverse ? 'candidate' : 'baseline', B: reverse ? 'baseline' : 'candidate' });
      for (let sample = 0; sample < SAMPLES; sample += 1) {
        for (const [index, input] of (reverse ? [next, prior] : [prior, next]).entries()) cells.push({ route: route.id, caseId: item.id, arm: index === 0 ? 'A' : 'B', sample, input });
      }
    }
  }
  if (cells.length !== LIMITS.calls) throw new Error('Registered cell count changed');
  const sourceHashes: Record<string, string> = {};
  for (const file of [...sources, ...['base', 'cand'].map(arm => path.join(captures, `capture-${arm}.json`))]) sourceHashes[file] = rawHash(await fs.readFile(file));
  const manifest: Manifest = { revision: REVISION, limits: LIMITS, protocol: PROTOCOL, cellsHash: inputHash(cells), mappingHash: inputHash(mapping), casesHash: inputHash(CASES),
    sourceHashes, rates: Object.fromEntries(ROUTES.map(route => [route.id, getCostRate(route.provider, route.model)])) };
  const ledger: Ledger = { calls: 0, chargedTokens: 0, chargedUsd: 0, reservedTokens: 0, reservedUsd: 0, unknownUsageCalls: 0 };
  await save(path.join(root, 'cells.json'), cells, true); await save(path.join(root, 'mapping.json'), mapping, true);
  await save(path.join(root, 'cases.json'), CASES, true); await save(path.join(root, 'manifest.json'), manifest, true);
  await save(path.join(root, 'budget.json'), ledger, true);
  process.stdout.write(JSON.stringify({ directory: root, manifestHash: inputHash(manifest), externalCalls: 0,
    pilotCalls: cells.filter(isPilotCell).length, remainingCalls: cells.filter(cell => !isPilotCell(cell)).length }) + '\n');
}

async function loadFrozen(root: string, suppliedHash?: string) {
  const manifest = await read<Manifest>(path.join(root, 'manifest.json'));
  if (suppliedHash !== inputHash(manifest) || manifest.revision !== REVISION || inputHash(manifest.limits) !== inputHash(LIMITS)) throw new Error('Exact --manifest hash required');
  const cells = await read<Cell[]>(path.join(root, 'cells.json'));
  if (inputHash(cells) !== manifest.cellsHash || new Set(cells.map(key)).size !== LIMITS.calls) throw new Error('Frozen cells changed');
  if (inputHash(await read(path.join(root, 'mapping.json'))) !== manifest.mappingHash || inputHash(await read(path.join(root, 'cases.json'))) !== manifest.casesHash) throw new Error('Frozen cases/mapping changed');
  for (const [file, hash] of Object.entries(manifest.sourceHashes)) if (rawHash(await fs.readFile(file)) !== hash) throw new Error(`Source changed: ${file}`);
  return { manifest, cells };
}

async function blind(root: string, cells: Cell[], phase: string) {
  const rows = await Promise.all(cells.map(async cell => ({ route: cell.route, caseId: cell.caseId, sample: cell.sample, arm: cell.arm,
    evidence: await exists(path.join(root, `${key(cell)}.json`)) ? semanticProbeEvidence((await read<{ row: Row }>(path.join(root, `${key(cell)}.json`))).row) : null })));
  const value = { phase, cases: await read<typeof CASES>(path.join(root, 'cases.json')), rows };
  await save(path.join(root, `${phase}-blind.json`), value);
  return value;
}

interface Row { text: string; toolCalls: KodaXStreamResult['toolBlocks']; thinking: KodaXStreamResult['thinkingBlocks'];
  stopReason: KodaXStreamResult['stopReason'] | null; error: string | null; durationMs: number; usage: KodaXStreamResult['usage'] | null;
  referenceUsd: number | null; physicalAttempts: number; chargedTokens: number; chargedUsd: number; conservative: boolean }

async function callCell(cell: Cell, route: typeof ROUTES[number]) {
  const facts: ProviderRequestObservation[] = []; const started = Date.now();
  let result: KodaXStreamResult | undefined; let error: string | null = null;
  try {
    const signal = AbortSignal.timeout(LIMITS.timeoutMs);
    result = await runWithProviderRequestObserver(fact => facts.push(fact), () => observeProviderOperation(route.provider, 'utility', undefined,
      () => getProvider(route.provider).stream([...cell.input.messages], [...cell.input.tools], cell.input.system, firstTurnReasoningFor(route.provider),
        { modelOverride: route.model, maxOutputTokensOverride: LIMITS.output, singleAttempt: true }, signal), undefined, signal));
  } catch (cause: unknown) {
    error = cause instanceof Error ? cause.message : String(cause);
    for (const item of ROUTES) { const secret = process.env[item.env]; if (secret) error = error.replaceAll(secret, '[REDACTED]'); }
  }
  return { result, error, facts, durationMs: Date.now() - started };
}

/** Mechanical observation only; the main-session review decides value. */
function observe(caseId: string, row: Row) {
  const names = row.toolCalls.map(call => call.name);
  return caseId === 'delegate'
    ? { delegated: names.includes('delegate_to_bot'), mentionsUnavailable: /unavailable|不可用|无法委托|不允许委托/i.test(row.text), tools: names }
    : { startedWork: names.length > 0, tools: names };
}

async function run(root: string, phase: string, hash?: string) {
  if (!['pilot', 'remaining'].includes(phase)) throw new Error('--phase must be pilot or remaining');
  const { manifest, cells } = await loadFrozen(root, hash);
  if (await exists(path.join(root, 'revealed.json')) || await exists(path.join(root, 'stopped.json'))) throw new Error('Experiment finalized or stopped; no reruns');
  if (phase === 'remaining') {
    const approval = await read<{ review: { allowRemaining?: boolean }; evidenceHash: string }>(path.join(root, 'pilot-review.json'));
    assertSemanticReview(approval.review, pairsFor(cells.filter(isPilotCell)), true);
    if (!approval.review.allowRemaining || approval.evidenceHash !== inputHash(await blind(root, cells.filter(isPilotCell), 'pilot'))) throw new Error('Unchanged blind pilot review permitting continuation required');
  }
  const selected = cells.filter(cell => isPilotCell(cell) === (phase === 'pilot'));
  for (const route of ROUTES.filter(route => selected.some(cell => cell.route === route.id))) {
    if (!process.env[route.env] || !getProviderModels(route.provider).includes(route.model)
      || inputHash(getCostRate(route.provider, route.model)) !== inputHash(manifest.rates[route.id])) throw new Error(`Unavailable or changed route: ${route.id}`);
  }
  const ledger = await read<Ledger>(path.join(root, 'budget.json'));
  if (ledger.reservedTokens !== 0 || ledger.unknownUsageCalls !== 0) throw new Error('Interrupted or unknown accounting; do not resume');
  const lock = await fs.open(path.join(root, 'run.lock'), 'wx');
  let stopped = false;
  try {
    // One request in flight per provider; different providers run in parallel.
    const lanes = await Promise.allSettled(ROUTES.map(async route => {
      for (const cell of selected.filter(item => item.route === route.id)) {
        if (stopped) return;
        if (await exists(path.join(root, `${key(cell)}.json`))) throw new Error(`Cell already recorded: ${key(cell)}`);
        const rate = getCostRate(route.provider, route.model)!;
        const reservedInput = Buffer.byteLength(JSON.stringify(cell.input)) + 4096;
        const reservedTokens = reservedInput + LIMITS.output; const reservedUsd = calculateCost(rate, reservedInput, LIMITS.output);
        if (ledger.calls >= LIMITS.calls || ledger.chargedTokens + ledger.reservedTokens + reservedTokens > LIMITS.tokens
          || ledger.chargedUsd + ledger.reservedUsd + reservedUsd > LIMITS.usd) { stopped = true; await save(path.join(root, 'stopped.json'), { reason: 'Conservative budget exhausted' }); return; }
        ledger.calls += 1; ledger.reservedTokens += reservedTokens; ledger.reservedUsd += reservedUsd;
        await save(path.join(root, 'budget.json'), ledger);
        const { result, error: failure, facts, durationMs } = await callCell(cell, route);
        let error = failure;
        const attempts = new Set(facts.filter(fact => fact.boundary === 'physical_attempt' && fact.state === 'started').map(fact => fact.requestId)).size;
        const usage = result?.usage;
        const known = !error && attempts === 1 && !!usage && usage.inputTokens >= 0 && usage.outputTokens >= 0 && usage.totalTokens === usage.inputTokens + usage.outputTokens && usage.totalTokens > 0;
        const cost = known ? calculateCost(rate, usage!.inputTokens, usage!.outputTokens, usage!.cachedReadTokens ?? 0, usage!.cachedWriteTokens ?? 0) : null;
        const accounted = known && cost !== null && Number.isFinite(cost) && cost >= 0;
        ledger.reservedTokens -= reservedTokens; ledger.reservedUsd = Math.max(0, ledger.reservedUsd - reservedUsd);
        ledger.chargedTokens += accounted ? usage!.totalTokens : reservedTokens; ledger.chargedUsd += accounted ? cost! : reservedUsd;
        if (!accounted) { ledger.unknownUsageCalls += 1; error ??= 'Unknown usage or physical attempt count'; }
        const row: Row = { text: result?.textBlocks.map(block => block.text).join('') ?? '', toolCalls: result?.toolBlocks ?? [], thinking: result?.thinkingBlocks ?? [],
          stopReason: result?.stopReason ?? null, error, durationMs, usage: usage ?? null, referenceUsd: cost, physicalAttempts: attempts,
          chargedTokens: accounted ? usage!.totalTokens : reservedTokens, chargedUsd: accounted ? cost! : reservedUsd, conservative: !accounted };
        await save(path.join(root, `${key(cell)}.json`), { inputHash: inputHash(cell.input), row, facts, observation: observe(cell.caseId, row) }, true);
        await save(path.join(root, 'budget.json'), ledger);
        if (error || row.stopReason === 'max_tokens' || (!row.text.trim() && !row.toolCalls.length)) {
          stopped = true; await save(path.join(root, 'stopped.json'), { cell: key(cell), reason: error ?? 'Censored or empty response; no retry' });
        }
        process.stdout.write(JSON.stringify({ cell: key(cell), observation: observe(cell.caseId, row), stopped }) + '\n');
      }
    }));
    for (const lane of lanes) if (lane.status === 'rejected') { await save(path.join(root, 'stopped.json'), { reason: String(lane.reason) }); throw lane.reason; }
  } finally {
    await blind(root, phase === 'pilot' ? cells.filter(isPilotCell) : cells, phase === 'pilot' ? 'pilot' : 'final');
    await lock.close(); await fs.unlink(path.join(root, 'run.lock'));
  }
}

async function review(root: string, phase: string, file: string) {
  if (!['pilot', 'final'].includes(phase) || !file) throw new Error('review requires --phase pilot|final --file main-session-review.json');
  if (await exists(path.join(root, 'run.lock')) || await exists(path.join(root, 'revealed.json'))) throw new Error('Cannot review during a run or after reveal');
  const cells = await read<Cell[]>(path.join(root, 'cells.json'));
  const selected = phase === 'pilot' ? cells.filter(isPilotCell) : cells;
  const value = await read<unknown>(file);
  assertSemanticReview(value, pairsFor(selected), phase === 'pilot');
  const evidence = await blind(root, selected, phase);
  await save(path.join(root, `${phase}-review.json`), { review: value, evidenceHash: inputHash(evidence), reviewedAt: new Date().toISOString() }, true);
  process.stdout.write(JSON.stringify({ reviewSaved: phase }) + '\n');
}

async function reveal(root: string) {
  if (await exists(path.join(root, 'run.lock'))) throw new Error('Run is active');
  const cells = await read<Cell[]>(path.join(root, 'cells.json'));
  const reviewed = await read<{ review: unknown; evidenceHash: string }>(path.join(root, 'final-review.json'));
  assertSemanticReview(reviewed.review, pairsFor(cells), false);
  if (reviewed.evidenceHash !== inputHash(await blind(root, cells, 'final'))) throw new Error('Blind evidence changed since semantic review');
  const accounting = await Promise.all(cells.map(async cell => ({ route: cell.route, caseId: cell.caseId, sample: cell.sample, arm: cell.arm,
    row: await exists(path.join(root, `${key(cell)}.json`)) ? (await read<{ row: Row }>(path.join(root, `${key(cell)}.json`))).row : null })));
  await save(path.join(root, 'revealed.json'), { mapping: await read(path.join(root, 'mapping.json')), review: reviewed.review, accounting,
    budget: await read(path.join(root, 'budget.json')), limitations: PROTOCOL.limits }, true);
  process.stdout.write(JSON.stringify({ report: path.join(root, 'revealed.json') }) + '\n');
}

async function main(args: string[]) {
  const [command, ...rest] = args;
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    if (!rest[index]?.startsWith('--') || !rest[index + 1]) throw new Error('Use --name value arguments');
    options.set(rest[index]!.slice(2), rest[index + 1]!);
  }
  if (command === 'cases') return writeCases(path.resolve(options.get('file') ?? ''));
  const root = path.resolve(options.get('out') ?? ''); assertTemp(root);
  if (command === 'prepare') await prepare(root, options.get('captures') ?? '');
  else if (command === 'run') await run(root, options.get('phase') ?? '', options.get('manifest'));
  else if (command === 'review') await review(root, options.get('phase') ?? '', options.get('file') ?? '');
  else if (command === 'reveal') await reveal(root);
  else throw new Error('Use cases | prepare | run | review | reveal; no operation invokes models implicitly');
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main(process.argv.slice(2));
