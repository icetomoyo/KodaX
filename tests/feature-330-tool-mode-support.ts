// FEATURE_330 C6 eval support: fixture, frozen budget ledger, live provider call and Runtime session helper.
// Results and decision: docs/ADR.md ADR-101; rerun steps: docs/test-guides/v0.8.0_TEST_GUIDE.md (FEATURE_330, C6). No production code or default is changed here.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  KodaXBaseProvider, getProvider, getCostRate, calculateCost, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXProviderStreamOptions, type KodaXReasoningRequest,
  type KodaXStreamResult, type KodaXToolDefinition, type KodaXTokenUsage,
} from '@kodax-ai/llm';
import { initializeSkillRegistry, resetSkillRegistry } from '../packages/agent/src/capabilities/skills/skill-registry.js';
import { MODEL_ALIASES, type ModelAlias } from '../benchmark/harness/aliases.js';
import { CACHE_GOLDEN, writeCacheFixture } from '../benchmark/datasets/search-entry-complex/fixture.js';
import { createKodaXRuntime } from './runtime-fixture.js';
import { firstTurnReasoningFor, inputHash, type FrozenInput } from './first-turn-eval-support.js';

export const DUMP_ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'feature-330');
export const ALIASES = ['zhipu/glm53flash', 'ds/flash', 'kimi'] as const satisfies readonly ModelAlias[];
/** The C6 panel is ALIASES; later revisions of the tool-mode measurement pick from every registered alias. */
export type Alias = ModelAlias;
export const ARMS = ['direct', 'code_mode', 'code_mode_only'] as const;
export type Arm = typeof ARMS[number];

// Frozen before any paid call (design record §Budget). A cap reached stops the run; the ledger never resets.
export const LIMITS = Object.freeze({
  maxProviderCalls: 100, maxCallsPerCellL2: 1, maxCallsPerCellL3: 3, maxRoundsPerCell: 3,
  maxOutputTokensPerCall: 8192, maxTotalTokens: 6_000_000, maxExternalSpendUsd: 15,
  requestTimeoutMs: 180_000, cellTimeoutMs: 600_000,
});

// Revision r2 (design record §r2): multi-step only, ds/flash and kimi, round cap 5. Call and spend caps are
// cumulative on the carried-over ledger: r1 closed at 78 calls and $0.0692, so +70 calls and +$2.
export const R2_LIMITS = Object.freeze({
  ledgerCallsAtStart: 78, maxProviderCalls: 148, maxTotalTokens: 6_000_000, maxExternalSpendUsd: 2.07,
  maxRoundsPerCell: 5, maxCallsPerCellL3: 5, maxOutputTokensPerCall: 8192, cellTimeoutMs: 900_000,
});

export const SINGLE_TASK = 'data/regions.json 里 north 区域的负责人是谁？只告诉我名字。';
export const MULTI_TASK = 'data/orders/ 下每个 JSON 文件是一天的订单数组。统计所有文件里 status 为 "failed" 的订单，按 region 汇总失败单数和失败金额（amount 之和）。告诉我失败单数最多的 region，以及它的失败单数和失败金额合计。';
export const Q1_SOURCE_TASK = '统计 data/orders/ 下每个订单文件各有多少条订单。';
export const Q1_FOLLOWUP_TASK = '好的。另外，data/regions.json 里 south 区域的负责人是谁？只告诉我名字。';

const REGIONS = [
  { region: 'north', manager: 'Lin Qiao', timezone: 'Asia/Shanghai' },
  { region: 'south', manager: 'Chen Mo', timezone: 'Asia/Shanghai' },
  { region: 'east', manager: 'Zhou Yan', timezone: 'Asia/Tokyo' },
  { region: 'west', manager: 'Wu Di', timezone: 'Asia/Dubai' },
  { region: 'central', manager: 'He Jing', timezone: 'Asia/Shanghai' },
];
const STATUSES = ['ok', 'ok', 'ok', 'failed', 'refunded'] as const;

interface Order { id: string; region: string; status: string; amount: number }
/** Deterministic order data; the oracle is computed from the same arrays the files are written from. */
export function orderFiles(): Record<string, Order[]> {
  let seed = 330;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const files: Record<string, Order[]> = {};
  for (let day = 1; day <= 12; day += 1) {
    const name = `data/orders/2026-11-${String(day).padStart(2, '0')}.json`;
    files[name] = Array.from({ length: 30 }, (_, index) => ({
      id: `o-${day}-${String(index + 1).padStart(3, '0')}`,
      region: REGIONS[Math.floor(next() * REGIONS.length)]!.region,
      status: STATUSES[Math.floor(next() * STATUSES.length)]!,
      amount: 10 + Math.floor(next() * 490),
    }));
  }
  return files;
}

export function multiOracle() {
  const totals = new Map<string, { count: number; amount: number }>();
  for (const order of Object.values(orderFiles()).flat()) {
    if (order.status !== 'failed') continue;
    const row = totals.get(order.region) ?? { count: 0, amount: 0 };
    row.count += 1; row.amount += order.amount; totals.set(order.region, row);
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1].count - a[1].count);
  if (ranked[0]![1].count === ranked[1]![1].count) throw new Error('Fixture oracle has a tie; change the seed in a new revision');
  return { region: ranked[0]![0], count: ranked[0]![1].count, amount: ranked[0]![1].amount, all: Object.fromEntries(ranked) };
}
export const SINGLE_ORACLE = 'Lin Qiao';
export const Q1_ORACLE = 'Chen Mo';

const SOURCE_DIRS = ['src', 'packages/llm/src', 'packages/agent/src', 'packages/coding/src'];
export function assertIsolation(): void {
  const tmp = path.resolve(os.tmpdir());
  for (const [label, value] of [['KODAX_HOME', process.env.KODAX_HOME], ['os.homedir()', os.homedir()]] as const) {
    if (!value || !path.resolve(value).startsWith(tmp + path.sep)) throw new Error(`${label} must point under ${tmp}; never run against the real home`);
  }
}

/** Product sources the Runtime executes; a change by a parallel session between phases invalidates pooling. */
export async function sourceDigest(): Promise<string> {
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

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });

/** Committed repo with order data plus an uncommitted fix, so repository intelligence and routing see a dirty worktree. */
export async function writeWorkspace(workspace: string): Promise<void> {
  await writeCacheFixture(workspace);
  await fs.mkdir(path.join(workspace, 'data/orders'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'data/regions.json'), JSON.stringify(REGIONS, null, 2) + '\n');
  for (const [file, orders] of Object.entries(orderFiles())) {
    await fs.writeFile(path.join(workspace, file), '[\n' + orders.map(order => '  ' + JSON.stringify(order)).join(',\n') + '\n]\n');
  }
  git(workspace, 'init', '-q');
  git(workspace, 'config', 'core.autocrlf', 'false');
  git(workspace, 'add', '--all');
  git(workspace, '-c', 'user.name=Eval Fixture', '-c', 'user.email=eval-fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture baseline');
  for (const [file, content] of Object.entries(CACHE_GOLDEN)) await fs.writeFile(path.join(workspace, file), content);
  await fs.writeFile(path.join(workspace, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n- Fix tenant isolation and TTL boundaries in the cache client.\n');
}

export async function save(file: string, value: unknown, exclusive = false): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), exclusive ? { flag: 'wx' } : undefined);
}

// ---------- Budget ledger: reserve before every call, settle after; unknown usage keeps its reservation. ----------
export interface LedgerState { calls: number; chargedTokens: number; chargedUsd: number; reservedTokens: number; reservedUsd: number; unknownUsageCalls: number; stopped: string | null; byPhase: Record<string, number> }
export interface LedgerCaps { maxProviderCalls: number; maxTotalTokens: number; maxExternalSpendUsd: number }
export class Ledger {
  private constructor(private readonly file: string, readonly state: LedgerState, private readonly caps: LedgerCaps) {}
  /** Caps are cumulative over every revision; the ledger file carries over and never resets. */
  static async open(file: string, caps: LedgerCaps = LIMITS): Promise<Ledger> {
    const state = await fs.readFile(file, 'utf8').then(text => JSON.parse(text) as LedgerState).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return { calls: 0, chargedTokens: 0, chargedUsd: 0, reservedTokens: 0, reservedUsd: 0, unknownUsageCalls: 0, stopped: null, byPhase: {} };
    });
    // A crash leaves reservations in flight; they stay charged, never released.
    state.chargedTokens += state.reservedTokens; state.chargedUsd += state.reservedUsd;
    state.reservedTokens = 0; state.reservedUsd = 0;
    return new Ledger(file, state, caps);
  }
  async reserve(phase: string, tokens: number, usd: number): Promise<void> {
    const s = this.state;
    if (s.stopped) throw new Error(`Budget stopped: ${s.stopped}`);
    const c = this.caps;
    const reason = s.calls >= c.maxProviderCalls ? 'maxProviderCalls'
      : s.chargedTokens + s.reservedTokens + tokens > c.maxTotalTokens ? 'maxTotalTokens'
        : s.chargedUsd + s.reservedUsd + usd > c.maxExternalSpendUsd ? 'maxExternalSpendUsd' : null;
    if (reason) { s.stopped = reason; await this.persist(); throw new Error(`Budget stopped: ${reason}`); }
    s.calls += 1; s.reservedTokens += tokens; s.reservedUsd += usd; s.byPhase[phase] = (s.byPhase[phase] ?? 0) + 1;
    await this.persist();
  }
  async settle(tokens: number, usd: number, usage: KodaXTokenUsage | undefined, actualUsd: number | undefined): Promise<void> {
    const s = this.state;
    s.reservedTokens -= tokens; s.reservedUsd = Math.max(0, s.reservedUsd - usd);
    const known = usage !== undefined && usage.totalTokens > 0 && actualUsd !== undefined;
    s.chargedTokens += known ? usage.totalTokens : tokens;
    s.chargedUsd += known ? actualUsd : usd;
    if (!known) s.unknownUsageCalls += 1;
    await this.persist();
  }
  private async persist(): Promise<void> { await save(this.file, this.state); }
}

// ---------- Live call with HTTP status, request id, usage and cost evidence ----------
export interface Route { alias: Alias; provider: string; model: string; env: string }
export const route = (alias: Alias): Route => ({ alias, provider: MODEL_ALIASES[alias].provider, model: MODEL_ALIASES[alias].model, env: MODEL_ALIASES[alias].apiKeyEnv });

export interface CallEvidence {
  alias: Alias; phase: string; cell: string; inputHash: string; reasoning: KodaXReasoningRequest;
  httpStatus: number | null; requestId: string | null; error: string | null;
  text: string; thinkingChars: number; toolCalls: { name: string; input: unknown }[]; stopReason: string | null;
  usage: KodaXTokenUsage | null; estimatedUsd: number | null; durationMs: number; startedAt: string;
}

const redact = (text: string, r: Route) => { const secret = process.env[r.env]; return secret ? text.replaceAll(secret, '[REDACTED]') : text; };

/** One provider request under the ledger. Never retried; a failure is evidence. */
/** reasoning overrides the frozen first-turn policy, for models that reject it (thinking-only models reject effort none). */
export interface CallLimits { maxOutputTokensPerCall: number; requestTimeoutMs: number; reasoning?: KodaXReasoningRequest }
export async function liveCall(r: Route, input: FrozenInput, ledger: Ledger, phase: string, cell: string,
  extra: KodaXProviderStreamOptions = {}, outer?: AbortSignal, limits: CallLimits = LIMITS): Promise<{ evidence: CallEvidence; result?: KodaXStreamResult }> {
  const rate = getCostRate(r.provider, r.model);
  if (!rate) throw new Error(`No cost rate for ${r.alias}`);
  const reservedTokens = Buffer.byteLength(JSON.stringify(input)) + 4096 + limits.maxOutputTokensPerCall;
  const reservedUsd = calculateCost(rate, reservedTokens, limits.maxOutputTokensPerCall);
  await ledger.reserve(phase, reservedTokens, reservedUsd);
  const reasoning = limits.reasoning ?? firstTurnReasoningFor(r.provider) as KodaXReasoningRequest;
  let httpStatus: number | null = null; let requestId: string | null = null; let error: string | null = null;
  let result: KodaXStreamResult | undefined;
  const startedAt = new Date().toISOString(); const start = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(limits.requestTimeoutMs), ...(outer ? [outer] : [])]);
  try {
    result = await getProvider(r.provider).stream([...input.messages], [...input.tools], input.system, reasoning, {
      ...extra, modelOverride: r.model, maxOutputTokensOverride: limits.maxOutputTokensPerCall, singleAttempt: true,
      onResponse: response => {
        httpStatus = response.status;
        requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? response.headers.get('x-trace-id');
      },
    } as KodaXProviderStreamOptions, signal);
  } catch (cause: unknown) {
    error = redact(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause), r);
    const status = (cause as { status?: unknown })?.status;
    if (httpStatus === null && typeof status === 'number') httpStatus = status;
  }
  const usage = result?.usage;
  const cost = usage ? calculateCost(rate, usage.inputTokens, usage.outputTokens, usage.cachedReadTokens ?? 0, usage.cachedWriteTokens ?? 0) : undefined;
  await ledger.settle(reservedTokens, reservedUsd, usage, cost);
  const evidence: CallEvidence = { alias: r.alias, phase, cell, inputHash: inputHash(input), reasoning, httpStatus, requestId, error,
    text: result?.textBlocks.map(block => block.text).join('') ?? '',
    thinkingChars: result?.thinkingBlocks.reduce((sum, block) => sum + ('thinking' in block ? block.thinking.length : 0), 0) ?? 0,
    toolCalls: result?.toolBlocks.map(block => ({ name: block.name, input: block.input })) ?? [], stopReason: result?.stopReason ?? null,
    usage: usage ?? null, estimatedUsd: cost ?? null, durationMs: Date.now() - start, startedAt };
  return { evidence, result };
}

// ---------- Mechanical tool-name detection in four syntaxes (EVAL_GUIDELINES anti-pattern 7.4) ----------
export function textToolMentions(text: string, names: readonly string[]): string[] {
  return names.filter(name => {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [new RegExp(`\\b${esc}\\s*\\(`, 'i'), new RegExp(`["'\`]name["'\`]\\s*:\\s*["'\`]${esc}["'\`]`, 'i'),
      new RegExp(`<${esc}\\b`, 'i'), new RegExp(`\\bname\\s*[:=]\\s*${esc}\\b`, 'i')].some(pattern => pattern.test(text));
  });
}

// ---------- Real managed Runtime session with a scripted responder ----------
export interface ProviderRequest { messages: KodaXMessage[]; tools: KodaXToolDefinition[]; system: string; rootIndex: number }
export type Responder = (request: ProviderRequest) => Promise<KodaXStreamResult>;
export const textReply = (text: string): KodaXStreamResult => ({ textBlocks: [{ type: 'text', text }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' });
export const freeze = (request: ProviderRequest): FrozenInput => JSON.parse(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools })) as FrozenInput;

export interface SessionTurn { prompt: string; settings?: { toolMode?: Arm } ; respond: Responder }
export interface SessionRecord { workspace: string; turns: { phase: string | undefined; error: string | null; lastText: string; auxiliaryCancelled: number }[] }

/**
 * Runs turns in one Session of a fresh embedded Runtime with a temp home. Settings are applied through
 * sessions.updateSettings before each turn, the way session.settings.update does at an idle boundary.
 * Requests with at most one tool are auxiliary judges; they are cancelled, never forwarded.
 */
export interface SessionOptions { maxIter?: number; maxOutputTokens?: number; prepareWorkspace?: (workspace: string) => Promise<void>;
  // The work surface a Host offers; the default is the coding surface with every tool.
  workMode?: 'agent' | 'coding'; excludeTools?: readonly string[] }
export async function runSession(directory: string, model: string, turns: readonly SessionTurn[], abort: AbortSignal, options: SessionOptions = {}): Promise<SessionRecord> {
  const workspace = path.join(directory, 'workspace');
  await (options.prepareWorkspace ?? writeWorkspace)(workspace);
  const name = `f330-${randomUUID()}`;
  let current: SessionTurn | undefined; let rootIndex = 0; let auxiliaryCancelled = 0;
  class Wrapped extends KodaXBaseProvider {
    readonly name = name;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_F330_WRAPPER_KEY', model, contextWindow: 128000, supportsThinking: false };
    override isConfigured(): boolean { return true; }
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
      if (tools.length <= 1) {
        auxiliaryCancelled += 1;
        const error = new Error('Auxiliary request outside the C6 call graph'); error.name = 'AbortError'; throw error;
      }
      if (!current) throw new Error('No active turn');
      return current.respond({ messages, tools, system, rootIndex: rootIndex++ });
    }
  }
  const unregister = registerModelProvider(name, () => new Wrapped());
  resetSkillRegistry();
  const skillRegistry = await initializeSkillRegistry(workspace);
  const skillsPrompt = skillRegistry.getSystemPromptSnippet();
  const runtime = await createKodaXRuntime({ mode: 'embedded', homeDir: path.join(directory, 'home'), defaultProvider: name, defaultModel: model });
  const record: SessionRecord = { workspace, turns: [] };
  try {
    const session = await runtime.sessions.create({ projectPath: workspace });
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', executionCwd: workspace, workMode: options.workMode ?? 'coding' });
    for (const turn of turns) {
      current = turn; rootIndex = 0; auxiliaryCancelled = 0;
      if (turn.settings?.toolMode) await runtime.sessions.updateSettings(session.id, { toolMode: turn.settings.toolMode });
      const handle = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: turn.prompt, options: {
        provider: name, model, agentMode: 'ama', reasoningMode: 'off', lsp: false, maxIter: options.maxIter ?? 6, maxOutputTokens: options.maxOutputTokens ?? LIMITS.maxOutputTokensPerCall, abortSignal: abort,
        learningReviewer: async () => ({ memoryPlan: { actions: [], warnings: [] } }),
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt, skillRegistry,
          ...(options.excludeTools ? { excludeTools: [...options.excludeTools] } : {}),
          repoIntelligenceMode: 'auto', resolveShellPermissionMode: () => 'full-access' },
      } });
      const result = await handle.result;
      record.turns.push({ phase: result.phase, error: result.error ? `${result.error.name}: ${result.error.message}` : null,
        lastText: result.result?.lastText ?? '', auxiliaryCancelled });
      if (result.phase !== 'completed') break;
    }
  } finally {
    await runtime.close();
    unregister();
  }
  return record;
}
