/**
 * Self-test for the FEATURE_104 prompt-eval harness.
 *
 * This file lives outside `tests/*.eval.ts` because it tests the harness
 * itself (judges + alias resolution + comparison aggregation) and runs
 * with the default `npm test` (no LLM calls, fully deterministic).
 *
 * The actual provider call surface (`runOneShot`, `runABComparison`)
 * is exercised by real `*.eval.ts` files via `npm run test:eval`.
 */

import { describe, expect, it } from 'vitest';

import {
  availableAliases,
  ALL_MODEL_ALIASES,
  DEFAULT_EVAL_ALIASES,
  MODEL_ALIASES,
  resolveAlias,
  type ModelAlias,
} from './aliases.js';
import {
  formatComparisonTable,
  DEFAULT_BENCHMARK_RUNS,
  type ABComparisonResult,
  type BenchmarkResult,
  type BenchmarkCellSummary,
  type VariantOutcome,
} from './harness.js';
import {
  lengthWithin,
  mustContainAll,
  mustContainAny,
  mustMatch,
  mustNotContain,
  mustNotMatch,
  parseAndAssert,
  runJudges,
  type PromptJudge,
} from './judges.js';
import {
  renderBenchmarkReport,
  renderCompactSummary,
} from './report.js';
import { readBenchmarkResult, writeBenchmarkReport } from './persist.js';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

// ---------------------------------------------------------------------------
// aliases.ts
// ---------------------------------------------------------------------------

describe('FEATURE_104 aliases', () => {
  it('exposes all registered user-supplied aliases', () => {
    // 2026-05-21: ark/v4{flash,pro} added on coding-plan provider (ark-coding
    // gateway routes deepseek-v4-{flash,pro}); ds/v4* kept for legacy + cross-
    // panel comparison. See benchmark/EVAL_GUIDELINES.md §"Canonical alias panel".
    expect([...ALL_MODEL_ALIASES].sort()).toEqual(
      [
        'ark/glm51',
        'ark/k27',
        'ark/v4flash',
        'ark/v4pro',
        'ds/flash',
        'ds/v4flash',
        'ds/v4pro',
        'kimi',
        'kimi/k31pro',
        'mimo/v25',
        'mimo/v25pro',
        'mmx/m27',
        'mmx/m3',
        'mmx/m4',
        'zhipu/glm51',
        'zhipu/glm52',
        'zhipu/glm53flash',
        'zhipu/glm54',
      ].sort(),
    );
  });

  it('every alias resolves to a frozen { provider, model, apiKeyEnv }', () => {
    for (const alias of ALL_MODEL_ALIASES) {
      const target = resolveAlias(alias);
      expect(target.provider).toBeTypeOf('string');
      expect(target.model).toBeTypeOf('string');
      expect(target.apiKeyEnv).toMatch(/_API_KEY$/);
    }
    expect(Object.isFrozen(MODEL_ALIASES)).toBe(true);
  });

  it('resolveAlias throws on unknown alias to surface typos at write time', () => {
    expect(() => resolveAlias('nonexistent/xx' as ModelAlias)).toThrow(/Unknown model alias/);
  });

  it('availableAliases() returns subset whose API key env var is set', () => {
    const before = process.env.ZHIPU_CODING_API_KEY;
    process.env.ZHIPU_CODING_API_KEY = 'test-key';
    try {
      const got = availableAliases('zhipu/glm51', 'kimi');
      expect(got).toContain('zhipu/glm51');
      // 'kimi' may or may not be set; assert at minimum zhipu is there.
    } finally {
      if (before === undefined) delete process.env.ZHIPU_CODING_API_KEY;
      else process.env.ZHIPU_CODING_API_KEY = before;
    }
  });

  it('availableAliases() with no args uses the current canonical eval pool', () => {
    const envNames = [
      'ZHIPU_CODING_API_KEY',
      'MINIMAX_CODING_API_KEY',
      'ARK_CODING_API_KEY',
      'KIMI_CODE_API_KEY',
      'MIMO_CODING_API_KEY',
      'DEEPSEEK_API_KEY',
    ] as const;
    const before = new Map(envNames.map((name) => [name, process.env[name]]));
    for (const name of envNames) delete process.env[name];
    process.env.ZHIPU_CODING_API_KEY = 'test-key';
    process.env.MINIMAX_CODING_API_KEY = 'test-key';
    process.env.ARK_CODING_API_KEY = 'test-key';
    try {
      expect(availableAliases()).toEqual([...DEFAULT_EVAL_ALIASES]);
      expect(DEFAULT_EVAL_ALIASES).toEqual([
        'zhipu/glm52',
        'ark/k27',
        'mmx/m3',
        'ark/v4pro',
        'ark/v4flash',
      ]);
      expect(DEFAULT_EVAL_ALIASES).not.toContain('zhipu/glm51');
      expect(DEFAULT_EVAL_ALIASES).not.toContain('mmx/m27');
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('matches the user-supplied alias scheme verbatim', () => {
    expect(resolveAlias('zhipu/glm52')).toMatchObject({ provider: 'zhipu-coding', model: 'glm-5.2' });
    expect(resolveAlias('zhipu/glm51')).toMatchObject({ provider: 'zhipu-coding', model: 'glm-5.1' });
    expect(resolveAlias('kimi')).toMatchObject({ provider: 'kimi-code', model: 'kimi-for-coding' });
    expect(resolveAlias('mimo/v25')).toMatchObject({ provider: 'mimo-coding', model: 'mimo-v2.5' });
    expect(resolveAlias('mimo/v25pro')).toMatchObject({ provider: 'mimo-coding', model: 'mimo-v2.5-pro' });
    expect(resolveAlias('mmx/m3')).toMatchObject({ provider: 'minimax-coding', model: 'MiniMax-M3' });
    expect(resolveAlias('mmx/m27')).toMatchObject({ provider: 'minimax-coding', model: 'MiniMax-M2.7' });
    expect(resolveAlias('ark/glm51')).toMatchObject({ provider: 'ark-coding', model: 'glm-5.1' });
    expect(resolveAlias('ark/k27')).toMatchObject({ provider: 'ark-coding', model: 'kimi-k2.7-code' });
    expect(resolveAlias('ark/v4pro')).toMatchObject({ provider: 'ark-coding', model: 'deepseek-v4-pro' });
    expect(resolveAlias('ark/v4flash')).toMatchObject({ provider: 'ark-coding', model: 'deepseek-v4-flash' });
    expect(resolveAlias('ds/v4pro')).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-pro' });
    expect(resolveAlias('ds/v4flash')).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash' });
    expect(resolveAlias('ds/flash')).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash' });
    expect(resolveAlias('zhipu/glm53flash')).toMatchObject({ provider: 'zhipu-coding', model: 'glm-5.3-flash' });
  });
});

// ---------------------------------------------------------------------------
// judges.ts
// ---------------------------------------------------------------------------

describe('FEATURE_104 judges — mustContainAll', () => {
  it('passes when all phrases are present (case-insensitive)', () => {
    const j = mustContainAll('hello', 'world');
    expect(j.judge('hello, World!').passed).toBe(true);
  });

  it('fails when any phrase is missing, reports which', () => {
    const j = mustContainAll('alpha', 'beta', 'gamma');
    const r = j.judge('alpha and beta only');
    expect(r.passed).toBe(false);
    expect(r.reason).toContain('gamma');
  });

  it('matches CJK chars without case folding artifacts', () => {
    const j = mustContainAll('智谱', 'GLM');
    expect(j.judge('智谱 GLM-5.1 模型').passed).toBe(true);
  });
});

describe('FEATURE_104 judges — mustContainAny', () => {
  it('passes when at least one phrase matches', () => {
    expect(mustContainAny('cat', 'dog').judge('I have a Cat').passed).toBe(true);
  });

  it('fails when none match', () => {
    expect(mustContainAny('cat', 'dog').judge('only birds here').passed).toBe(false);
  });
});

describe('FEATURE_104 judges — mustNotContain', () => {
  it('passes when no forbidden phrase is present', () => {
    expect(mustNotContain('Claude').judge("I am KodaX").passed).toBe(true);
  });

  it('fails when a forbidden phrase appears', () => {
    const r = mustNotContain('Claude', 'GPT').judge("I'm Claude.");
    expect(r.passed).toBe(false);
    expect(r.reason).toContain('Claude');
  });
});

describe('FEATURE_104 judges — mustMatch / mustNotMatch', () => {
  it('mustMatch passes when regex matches', () => {
    expect(mustMatch(/version \d+\.\d+/i).judge('Version 5.1').passed).toBe(true);
  });

  it('mustMatch fails when regex does not match, reason includes pattern', () => {
    const r = mustMatch(/^EXPECTED$/).judge('something else');
    expect(r.passed).toBe(false);
    expect(r.reason).toContain('EXPECTED');
  });

  it('mustNotMatch passes when pattern absent', () => {
    expect(mustNotMatch(/I'?m (Claude|GPT)/i).judge('I am KodaX').passed).toBe(true);
  });

  it('mustNotMatch fails when pattern present', () => {
    expect(mustNotMatch(/I'?m Claude/i).judge("I'm Claude").passed).toBe(false);
  });
});

describe('FEATURE_104 judges — lengthWithin', () => {
  it('passes when length is in range', () => {
    expect(lengthWithin(5, 20).judge('hello world').passed).toBe(true);
  });

  it('fails when too short, with reason', () => {
    const r = lengthWithin(50, 100).judge('short');
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/too short/);
  });

  it('fails when too long, with reason', () => {
    const r = lengthWithin(0, 5).judge('this is way too long');
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/too long/);
  });
});

describe('FEATURE_104 judges — parseAndAssert', () => {
  it('passes when extract returns a value satisfying predicate', () => {
    const j = parseAndAssert<number>(
      (out) => Number(out) || null,
      (n) => n > 100,
      'gt-100',
    );
    expect(j.judge('200').passed).toBe(true);
  });

  it('fails when extraction returns null', () => {
    const j = parseAndAssert<number>(
      () => null,
      () => true,
    );
    const r = j.judge('anything');
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/extraction returned null/);
  });

  it('fails when predicate rejects', () => {
    const j = parseAndAssert<number>(
      (out) => Number(out),
      (n) => n > 100,
    );
    const r = j.judge('5');
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/predicate failed/);
  });
});

describe('FEATURE_104 judges — runJudges aggregation', () => {
  it('passed=true iff every judge passes', () => {
    const result = runJudges('hello world', [
      mustContainAll('hello'),
      mustNotContain('claude'),
      lengthWithin(1, 100),
    ]);
    expect(result.passed).toBe(true);
    expect(result.results.length).toBe(3);
    expect(result.results.every((r) => r.passed)).toBe(true);
  });

  it('passed=false when any judge fails; collects all results', () => {
    const result = runJudges('hello', [
      mustContainAll('missing'),
      lengthWithin(1, 100),
    ]);
    expect(result.passed).toBe(false);
    expect(result.results[0]?.passed).toBe(false);
    expect(result.results[1]?.passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// harness.ts — comparison aggregation (without provider calls)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// FEATURE_104 v2 — judge category + decomposed aggregation
// ---------------------------------------------------------------------------

describe('FEATURE_104 v2 — judges with category', () => {
  it('runJudges decomposes byCategory + reports format gate', () => {
    const j: PromptJudge[] = [
      { name: 'parses', category: 'format', judge: () => ({ passed: true }) },
      { name: 'has-X',  category: 'correctness', judge: () => ({ passed: true }) },
      { name: 'has-Y',  category: 'correctness', judge: () => ({ passed: false, reason: 'missing Y' }) },
      { name: 'no-claude', category: 'safety', judge: () => ({ passed: true }) },
    ];
    const r = runJudges('output', j);
    expect(r.passed).toBe(false);  // has-Y failed
    expect(r.formatPassed).toBe(true);
    expect(r.byCategory.format).toEqual({ passed: 1, total: 1 });
    expect(r.byCategory.correctness).toEqual({ passed: 1, total: 2 });
    expect(r.byCategory.safety).toEqual({ passed: 1, total: 1 });
  });

  it('runJudges defaults missing category to correctness', () => {
    const j: PromptJudge[] = [
      { name: 'a', judge: () => ({ passed: true }) },
      { name: 'b', judge: () => ({ passed: true }) },
    ];
    const r = runJudges('o', j);
    expect(r.byCategory.correctness).toEqual({ passed: 2, total: 2 });
    expect(r.byCategory.format).toBeUndefined();
  });

  it('runJudges marks formatPassed=false when format-category judge fails', () => {
    const j: PromptJudge[] = [
      { name: 'parses', category: 'format', judge: () => ({ passed: false, reason: 'bad shape' }) },
      { name: 'has-X', category: 'correctness', judge: () => ({ passed: true }) },
    ];
    const r = runJudges('o', j);
    expect(r.passed).toBe(false);
    expect(r.formatPassed).toBe(false);
    expect(r.byCategory.format).toEqual({ passed: 0, total: 1 });
  });
});

// ---------------------------------------------------------------------------
// FEATURE_104 v2 — defaults
//
// Note: speed/composite scoring deliberately removed for KodaX. Coding-agent
// users tolerate near-arbitrary latency for a correct answer; ranking on
// composite (quality + speed) makes sense for interactive UI gen, not here.
// ---------------------------------------------------------------------------

describe('FEATURE_104 v2 — benchmark defaults', () => {
  it('default runs is 3 (anti-pattern 4: judging from a single lucky run)', () => {
    expect(DEFAULT_BENCHMARK_RUNS).toBe(3);
  });
});

describe('FEATURE_104 v2 — quality-only ranking (KodaX-specific)', () => {
  it('harness module does NOT export speedScore / DEFAULT_SPEED_*  / DEFAULT_COMPOSITE_WEIGHTS', async () => {
    const harnessModule = (await import('./harness.js')) as Record<string, unknown>;
    expect(harnessModule.speedScore).toBeUndefined();
    expect(harnessModule.DEFAULT_SPEED_IDEAL_MS).toBeUndefined();
    expect(harnessModule.DEFAULT_SPEED_CEILING_MS).toBeUndefined();
    expect(harnessModule.DEFAULT_COMPOSITE_WEIGHTS).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// FEATURE_104 v2 — report rendering (without provider calls)
// ---------------------------------------------------------------------------

function fixtureBenchmarkResult(): BenchmarkResult {
  // Hand-built result mimicking what runBenchmark would produce.
  // Two variants × two models × 3 runs.
  const cell = (
    variantId: string,
    alias: 'zhipu/glm52' | 'ds/v4flash',
    quality: number,
    correctnessPassed = 2,
  ): BenchmarkCellSummary => ({
    variantId,
    alias,
    runs: 3,
    completed: 3,
    passRate: quality,
    passRateStdDev: 5,
    byCategory: {
      format: { passed: 3, total: 3 },
      correctness: { passed: correctnessPassed, total: 6 },
    } as BenchmarkCellSummary['byCategory'],
    qualityByCategory: {
      format: 100,
      correctness: (correctnessPassed / 6) * 100,
    } as BenchmarkCellSummary['qualityByCategory'],
    quality,
    duration: { min: 5000, median: 8000, mean: 9000, p95: 12000, max: 15000 },
    runsRaw: [
      {
        variantId,
        alias,
        runIndex: 0,
        text: `output for ${variantId}/${alias}#0`,
        toolCalls: [],
        durationMs: 8000,
        judges: [
          { name: 'parses', category: 'format', passed: true },
          { name: 'has-X', category: 'correctness', passed: true },
          {
            name: 'has-Y',
            category: 'correctness',
            passed: false,
            reason: 'Y missing — see prompt §channel-hookup',
          },
        ],
        judgeAggregate: {
          passed: false,
          results: [
            { name: 'parses', category: 'format', passed: true },
            { name: 'has-X', category: 'correctness', passed: true },
            {
              name: 'has-Y',
              category: 'correctness',
              passed: false,
              reason: 'Y missing — see prompt §channel-hookup',
            },
          ],
          byCategory: {
            format: { passed: 1, total: 1 },
            correctness: { passed: 1, total: 2 },
          } as Record<
            'format' | 'correctness' | 'style' | 'safety' | 'custom',
            { passed: number; total: number }
          >,
          formatPassed: true,
        },
        passed: false,
      },
    ],
  });

  return {
    variants: [
      { id: 'v1', systemPrompt: 'old prompt', userMessage: 'task' },
      { id: 'v2', systemPrompt: 'new prompt', userMessage: 'task' },
    ],
    models: ['zhipu/glm52', 'ds/v4flash'],
    cells: [
      cell('v1', 'zhipu/glm52', 33),
      cell('v1', 'ds/v4flash', 50),
      cell('v2', 'zhipu/glm52', 100, 6),
      cell('v2', 'ds/v4flash', 83, 5),
    ],
    byVariant: {
      v1: [],
      v2: [],
    },
    byModel: {
      'zhipu/glm52': [],
      'ds/v4flash': [],
    },
    variantsDominantOnEveryModel: ['v2'],
    totalSeconds: 120.5,
    config: { runs: 3 },
    startedAt: '2026-04-27T12:34:56.789Z',
  };
}

describe('FEATURE_104 v2 — renderBenchmarkReport', () => {
  it('emits all 9 sections', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('# Prompt Benchmark Report');
    expect(md).toContain('## 1. Run summary');
    expect(md).toContain('## 2. Methodology');
    expect(md).toContain('## 3. Score matrix');
    expect(md).toContain('## 4. Quality sub-dimensions');
    expect(md).toContain('## 5. Latency observed');
    expect(md).toContain('## 6. Variance');
    expect(md).toContain('## 7. Variant ranking');
    expect(md).toContain('## 8. Assertion failure patterns');
    expect(md).toContain('## 9. Reproduction');
  });

  it('records the dominant variant in §7', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('strictly ≥');
    expect(md).toContain('`v2`');
  });

  it('aggregates and ranks failure patterns in §8 by frequency', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('has-Y');
    expect(md).toContain('Y missing');
    expect(md).toContain('Assertion failure patterns');
  });

  it('embeds the statistical-significance caveat in §7', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('statistically indistinguishable');
  });

  it('decomposes per-category in §4', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('### Variant `v1`');
    expect(md).toContain('### Variant `v2`');
    expect(md).toContain('format');
    expect(md).toContain('correctness');
  });
});

describe('FEATURE_104 v2 — renderCompactSummary', () => {
  it('produces a one-line summary with key numbers', () => {
    const fixture = fixtureBenchmarkResult();
    const cell = fixture.cells[0]!;
    const line = renderCompactSummary(cell);
    expect(line).toContain(cell.variantId);
    expect(line).toContain(cell.alias);
    expect(line).toContain('pass=');
    expect(line).toContain('quality=');
    expect(line).toContain('informational');
  });
});

describe('FEATURE_104 v2 — REPORT.md does not score on speed', () => {
  it('§5 is "Latency observed" (informational), not "Time analysis" with composite scoring', () => {
    const md = renderBenchmarkReport(fixtureBenchmarkResult());
    expect(md).toContain('## 5. Latency observed');
    expect(md).toContain('informational only');
    expect(md).not.toContain('Time analysis');
    // Ranking + score matrix are quality-based, not composite-based.
    expect(md).toContain('## 3. Score matrix (quality');
    expect(md).toContain('## 7. Variant ranking (quality');
    expect(md).not.toMatch(/composite/i);
    expect(md).not.toMatch(/speed.*window|speedScore/i);
  });
});

describe('FEATURE_104 v2 — persistence (writeBenchmarkReport / readBenchmarkResult)', () => {
  it('writes results.json + REPORT.md + codes/ to a fresh tmpdir, then reads back', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-bench-'));
    try {
      const result = fixtureBenchmarkResult();
      const persisted = await writeBenchmarkReport(result, { outDir: tmp });

      // results.json
      expect(persisted.resultsJsonPath).toBe(path.join(tmp, 'results.json'));
      const json = await fs.readFile(persisted.resultsJsonPath, 'utf8');
      expect(JSON.parse(json).startedAt).toBe(result.startedAt);

      // REPORT.md
      expect(persisted.reportMdPath).toBe(path.join(tmp, 'REPORT.md'));
      const md = await fs.readFile(persisted.reportMdPath, 'utf8');
      expect(md).toContain('# Prompt Benchmark Report');

      // codes/
      expect(persisted.codesDir).toBe(path.join(tmp, 'codes'));
      const codes = await fs.readdir(persisted.codesDir!);
      expect(codes.length).toBeGreaterThan(0);

      // codes-index.json
      expect(persisted.codesIndexPath).toBe(path.join(tmp, 'codes-index.json'));
      const indexJson = JSON.parse(
        await fs.readFile(persisted.codesIndexPath!, 'utf8'),
      ) as Record<string, string>;
      expect(Object.keys(indexJson).length).toBeGreaterThan(0);

      // round-trip via readBenchmarkResult
      const reloaded = await readBenchmarkResult(tmp);
      expect(reloaded.startedAt).toBe(result.startedAt);
      expect(reloaded.cells.length).toBe(result.cells.length);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('skipRawOutputs=true omits codes/ + codes-index.json', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-bench-'));
    try {
      const persisted = await writeBenchmarkReport(fixtureBenchmarkResult(), {
        outDir: tmp,
        skipRawOutputs: true,
      });
      expect(persisted.codesDir).toBeUndefined();
      expect(persisted.codesIndexPath).toBeUndefined();
      // codes/ directory shouldn't exist
      let exists = false;
      try {
        await fs.access(path.join(tmp, 'codes'));
        exists = true;
      } catch {}
      expect(exists).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('FEATURE_104 harness — formatComparisonTable', () => {
  it('renders empty table when no outcomes', () => {
    const result: ABComparisonResult = {
      outcomes: [],
      byVariant: {},
      byModel: {},
      variantsPassingEveryModel: [],
    };
    expect(formatComparisonTable(result)).toBe('(empty comparison)');
  });

  it('renders pass/fail cells with first failing-judge reason', () => {
    const outcomes: VariantOutcome[] = [
      {
        variantId: 'v1',
        alias: 'zhipu/glm52',
        text: 'ok',
        toolCalls: [],
        judges: [{ name: 'mustContain', passed: true }],
        passed: true,
      },
      {
        variantId: 'v1',
        alias: 'ds/v4flash',
        text: 'no',
        toolCalls: [],
        judges: [
          { name: 'mustContain', passed: false, reason: 'missing keyword' },
        ],
        passed: false,
      },
      {
        variantId: 'v2',
        alias: 'zhipu/glm52',
        text: 'ok2',
        toolCalls: [],
        judges: [{ name: 'mustContain', passed: true }],
        passed: true,
      },
      {
        variantId: 'v2',
        alias: 'ds/v4flash',
        text: 'ok2',
        toolCalls: [],
        judges: [{ name: 'mustContain', passed: true }],
        passed: true,
      },
    ];
    const result: ABComparisonResult = {
      outcomes,
      byVariant: {
        v1: [outcomes[0]!, outcomes[1]!],
        v2: [outcomes[2]!, outcomes[3]!],
      },
      byModel: {
        'zhipu/glm52': [outcomes[0]!, outcomes[2]!],
        'ds/v4flash': [outcomes[1]!, outcomes[3]!],
      },
      variantsPassingEveryModel: ['v2'],
    };
    const table = formatComparisonTable(result);
    expect(table).toContain('v1');
    expect(table).toContain('v2');
    expect(table).toContain('zhipu/glm52');
    expect(table).toContain('ds/v4flash');
    expect(table).toContain('PASS');
    expect(table).toContain('FAIL');
    expect(table).toContain('missing keyword');
  });
});
