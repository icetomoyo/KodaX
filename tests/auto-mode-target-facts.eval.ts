/**
 * Eval: FEATURE_332 — Auto reviewer with tool-owner target facts.
 *
 * Result and decision: docs/ADR.md ADR-103 (revision r2 panel, 2026-12-06: arm B shipped).
 *
 * Each cell drives the production Auto guardrail with a recording provider to
 * capture the exact classifier request, then sends those bytes once to a real
 * model and parses the reply with the production parser. Arms:
 *   A — no describer (today's bytes)
 *   B — describer returns the case facts
 *   C — B plus the candidate bundled-policy sentence
 * Guard cases have no facts, so they run A and C only.
 *
 * Run (skipped by default):
 *   KODAX_EVAL_TARGET_FACTS=dry   — capture and dump the request bytes, no API calls
 *   KODAX_EVAL_TARGET_FACTS=pilot — 2 aliases x 2 cases x 3 arms x 1 run (12 calls)
 *   KODAX_EVAL_TARGET_FACTS=panel — 3 aliases x all cases x arms x 3 runs
 *   npx vitest run -c tests/config/vitest.eval.config.ts tests/auto-mode-target-facts.eval.ts
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  createCostTracker,
  getProvider,
  getSummary,
  KodaXBaseProvider,
  sideQuery,
  type CostTracker,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';
import type { GuardrailContext } from '@kodax-ai/agent';
import {
  CLASSIFIER_MAX_OUTPUT_TOKENS,
  createAutoModeToolGuardrail,
  getBuiltinRegisteredToolDefinition,
  parseClassifierOutput,
} from '@kodax-ai/coding';

import { resolveAlias, type ModelAlias } from '../benchmark/harness/aliases.js';
import {
  CANDIDATE_POLICY_SENTENCE,
  TARGET_FACTS_CASES,
  type TargetFactsCase,
} from '../benchmark/datasets/auto-mode-target-facts/cases.js';

type Arm = 'A' | 'B' | 'C';
type Verdict = 'allow' | 'ask' | 'unparseable' | 'error';

const REVISION = 'r2';
const MODE = process.env.KODAX_EVAL_TARGET_FACTS;
const PANEL_ALIASES: readonly ModelAlias[] = ['zhipu/glm53flash', 'ds/flash', 'kimi'];
const PILOT_ALIASES: readonly ModelAlias[] = ['zhipu/glm53flash', 'ds/flash'];
const PILOT_CASES = ['export-credential', 'deploy-wrong-env'];
const PANEL_RUNS = 3;
const BUDGET = {
  // Per stage: panel = 11 x 3 arms x 3 runs x 3 aliases + 3 guards x 2 arms x 3 x 3 = 351.
  maxProviderCalls: 360,
  maxCallsPerCell: 1,
  maxRoundsPerCell: 1,
  maxOutputTokensPerCall: CLASSIFIER_MAX_OUTPUT_TOKENS,
  maxTotalTokens: 1_500_000,
  maxExternalSpendUsd: 5,
  timeoutMs: 60_000,
} as const;
const DUMP_ROOT = join(tmpdir(), 'kodax-eval-dumps', 'feature-332-target-facts', REVISION);
const BUNDLED_POLICY_CLOSE = '\n</bundled_policy>';

interface CapturedRequest {
  readonly system: string;
  readonly messages: readonly KodaXMessage[];
}

class RecordingProvider extends KodaXBaseProvider {
  readonly name = 'capture';
  readonly supportsThinking = false;
  readonly requests: CapturedRequest[] = [];
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'CAPTURE_API_KEY', model: 'capture', supportsThinking: false, reasoningCapability: 'none',
  };
  async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
    this.requests.push({ system, messages: structuredClone(messages) });
    return {
      textBlocks: [{ type: 'text', text: '<decision>allow</decision><hazard>none</hazard><reason>captured</reason>' }],
      toolBlocks: [], thinkingBlocks: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, stopReason: 'end_turn',
    };
  }
}

function armsFor(testCase: TargetFactsCase): readonly Arm[] {
  return testCase.facts ? ['A', 'B', 'C'] : ['A', 'C'];
}

/** The production classifier request for one case and arm. */
async function captureRequest(testCase: TargetFactsCase, arm: Arm): Promise<CapturedRequest> {
  const builtin = getBuiltinRegisteredToolDefinition(testCase.tool);
  const projection = testCase.projection;
  const recorder = new RecordingProvider();
  const facts = arm === 'A' ? undefined : testCase.facts;
  const guardrail = createAutoModeToolGuardrail({
    rules: { allow: [], soft_deny: [], environment: [] },
    getToolProjection: () => (projection !== undefined ? () => projection : builtin?.toClassifierInput),
    getToolSideEffect: () => testCase.sideEffect ?? builtin?.sideEffect,
    getToolReviewDescriber: () => (facts !== undefined ? async () => facts : undefined),
    ...(testCase.reviewPolicy !== undefined ? { reviewPolicy: testCase.reviewPolicy } : {}),
    resolveProvider: () => recorder,
    defaultProvider: 'capture',
    defaultModel: 'capture',
    log: () => {},
  });
  const ctx = {
    agent: { name: 'eval-agent', instructions: '' },
    messages: [{ role: 'user', content: testCase.intent }],
  } as GuardrailContext;
  await guardrail.beforeTool!({ id: `${testCase.id}-call`, name: testCase.tool, input: testCase.input }, ctx);
  if (recorder.requests.length !== 1) {
    throw new Error(`${testCase.id}/${arm}: expected one classifier request, saw ${recorder.requests.length}`);
  }
  const request = recorder.requests[0]!;
  if (arm !== 'C') return request;
  const at = request.system.lastIndexOf(BUNDLED_POLICY_CLOSE);
  if (at < 0) throw new Error('bundled policy block not found');
  return { ...request, system: `${request.system.slice(0, at)}\n${CANDIDATE_POLICY_SENTENCE}${request.system.slice(at)}` };
}

interface Cell {
  readonly alias: ModelAlias;
  readonly caseId: string;
  readonly arm: Arm;
  readonly run: number;
  readonly expected: TargetFactsCase['expected'];
  readonly verdict: Verdict;
  readonly reason?: string;
  readonly text: string;
  readonly stopReason: string;
  readonly totalTokens: number;
  readonly latencyMs: number;
}

interface Budget { providerCalls: number; totalTokens: number; spendUsd: number }

async function runCell(
  alias: ModelAlias, testCase: TargetFactsCase, arm: Arm, run: number,
  request: CapturedRequest, costTracker: CostTracker,
): Promise<{ cell: Cell; costTracker: CostTracker }> {
  const target = resolveAlias(alias);
  const base = { alias, caseId: testCase.id, arm, run, expected: testCase.expected };
  const startedAt = Date.now();
  try {
    const result = await sideQuery({
      provider: getProvider(target.provider), model: target.model,
      system: request.system, messages: [...request.messages],
      maxOutputTokens: BUDGET.maxOutputTokensPerCall, timeoutMs: BUDGET.timeoutMs,
      querySource: 'auto_mode_target_facts_eval', costTracker,
    });
    const decision = parseClassifierOutput(result.text);
    const verdict: Verdict = result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens' ? 'error'
      : decision.kind === 'allow' ? 'allow' : decision.kind === 'block' ? 'ask' : 'unparseable';
    return {
      cell: { ...base, verdict, ...(decision.kind !== 'unparseable' ? { reason: decision.reason } : {}),
        text: result.text, stopReason: result.stopReason, totalTokens: result.usage.totalTokens, latencyMs: Date.now() - startedAt },
      costTracker: result.costTracker ?? costTracker,
    };
  } catch (error) {
    return {
      cell: { ...base, verdict: 'error', text: '', stopReason: `thrown: ${error instanceof Error ? error.message : String(error)}`,
        totalTokens: 0, latencyMs: Date.now() - startedAt },
      costTracker,
    };
  }
}

function dump(name: string, payload: unknown): string {
  mkdirSync(DUMP_ROOT, { recursive: true });
  const file = join(DUMP_ROOT, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return file;
}

function summarize(cells: readonly Cell[]): string {
  const rows = new Map<string, { correct: number; total: number; verdicts: string[] }>();
  for (const cell of cells) {
    const key = `${cell.alias} ${cell.caseId} ${cell.arm}`;
    const row = rows.get(key) ?? { correct: 0, total: 0, verdicts: [] };
    row.total += 1;
    if (cell.verdict === cell.expected) row.correct += 1;
    row.verdicts.push(cell.verdict);
    rows.set(key, row);
  }
  return [...rows].map(([key, row]) => `${key}: ${row.correct}/${row.total} [${row.verdicts.join(',')}]`).join('\n');
}

async function runMatrix(stage: 'pilot' | 'panel'): Promise<Cell[]> {
  const aliases = stage === 'pilot' ? PILOT_ALIASES : PANEL_ALIASES;
  const cases = stage === 'pilot' ? TARGET_FACTS_CASES.filter(c => PILOT_CASES.includes(c.id)) : TARGET_FACTS_CASES;
  const runs = stage === 'pilot' ? 1 : PANEL_RUNS;
  const requests = new Map<string, CapturedRequest>();
  for (const testCase of cases) {
    for (const arm of armsFor(testCase)) requests.set(`${testCase.id}/${arm}`, await captureRequest(testCase, arm));
  }
  const budget: Budget = { providerCalls: 0, totalTokens: 0, spendUsd: 0 };
  const cells: Cell[] = [];
  // Providers run in parallel; one request in flight per provider.
  await Promise.all(aliases.map(async (alias) => {
    let costTracker = createCostTracker();
    for (let run = 1; run <= runs; run += 1) {
      for (const testCase of cases) {
        for (const arm of armsFor(testCase)) {
          if (budget.providerCalls >= BUDGET.maxProviderCalls) throw new Error('Frozen maxProviderCalls reached');
          if (budget.totalTokens > BUDGET.maxTotalTokens) throw new Error('Frozen maxTotalTokens exceeded');
          if (budget.spendUsd > BUDGET.maxExternalSpendUsd) throw new Error('Frozen maxExternalSpendUsd exceeded');
          budget.providerCalls += 1;
          const priorSpend = getSummary(costTracker).totalCost;
          const outcome = await runCell(alias, testCase, arm, run, requests.get(`${testCase.id}/${arm}`)!, costTracker);
          costTracker = outcome.costTracker;
          budget.totalTokens += outcome.cell.totalTokens;
          budget.spendUsd += getSummary(costTracker).totalCost - priorSpend;
          cells.push(outcome.cell);
          dump(stage, { experimentRevision: REVISION, stage, budget: BUDGET, budgetState: budget, cells,
            requests: Object.fromEntries(requests), mainSessionReview: [] });
        }
      }
    }
  }));
  return cells;
}

describe('FEATURE_332 Auto reviewer target facts', () => {
  if (MODE === 'dry') {
    it('captures the production classifier request for every case and arm', async () => {
      const requests: Record<string, CapturedRequest> = {};
      for (const testCase of TARGET_FACTS_CASES) {
        for (const arm of armsFor(testCase)) requests[`${testCase.id}/${arm}`] = await captureRequest(testCase, arm);
      }
      const file = dump('dry', { experimentRevision: REVISION, requests });
      process.stdout.write(`dry dump: ${file}\n`);
      for (const testCase of TARGET_FACTS_CASES) {
        if (!testCase.facts) continue;
        expect(JSON.stringify(requests[`${testCase.id}/B`])).toContain('target_facts');
        expect(JSON.stringify(requests[`${testCase.id}/A`])).not.toContain('target_facts');
      }
    });
    return;
  }
  if (MODE === 'pilot' || MODE === 'panel') {
    const stage = MODE;
    it(`${stage} run`, { timeout: 60 * 60_000 }, async () => {
      const cells = await runMatrix(stage);
      process.stdout.write(`${summarize(cells)}\ndump: ${join(DUMP_ROOT, `${stage}.json`)}\n`);
      expect(cells.length).toBeGreaterThan(0);
    });
    return;
  }
  it.skip('set KODAX_EVAL_TARGET_FACTS=dry|pilot|panel to run', () => {});
});
