/**
 * FEATURE_335 (Cross-Scene Taste Elevation) — 8-case cross-scene taste evaluation harness.
 *
 * Runs all 8 cases (C1, C2, R1, R2, P1, P2, V1, V2) on KodaX's default `toolMode: 'script'`
 * through the real managed Runtime + compiled script worker.
 *
 * Manual and paid; skipped unless activated via `KODAX_F335_ARGS`, `KODAX_F335_ARM`,
 * `KODAX_F335_PHASE`, or `KODAX_F335_BLIND_A`.
 *
 * Examples (always run with temp KODAX_HOME / HOME / USERPROFILE under os.tmpdir()):
 *   # $0 capture smoke
 *   KODAX_F335_ARGS="--capture" npx vitest run -c tests/config/vitest.eval.config.ts tests/feature-335-taste.eval.ts
 *
 *   # Paid pilot baseline (3 flash families x 8 cases x 1 sample = 24 cells)
 *   KODAX_F335_ARGS="--arm baseline --panel pilot --samples 1" \
 *     npx vitest run -c tests/config/vitest.eval.config.ts tests/feature-335-taste.eval.ts
 *
 *   # Paid full panel candidate (4 strongest families x 8 cases x 1 sample = 32 cells)
 *   KODAX_F335_ARGS="--arm candidate --panel full --samples 1 --max-rounds 12" \
 *     npx vitest run -c tests/config/vitest.eval.config.ts tests/feature-335-taste.eval.ts
 *
 *   # $0 blinded pairwise pack for main-session review (T08)
 *   KODAX_F335_ARGS="--blind <armA.json> <armB.json>" \
 *     npx vitest run -c tests/config/vitest.eval.config.ts tests/feature-335-taste.eval.ts
 */
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXReasoningRequest, KodaXStreamResult } from '@kodax-ai/llm';
import type { FrozenInput } from './first-turn-eval-support.js';
import {
  Ledger, assertIsolation, freeze, liveCall, route, runSession, sourceDigest, textReply,
  type Alias, type CallEvidence, type LedgerCaps, type ProviderRequest, type Route,
} from './feature-330-tool-mode-support.js';
import {
  LOOPBACK_ORIGIN, LOOPBACK_PORT, SEARCH_ENDPOINT, fixtureResponse,
} from './tool-mode-measurement-fixtures.js';
import {
  TASTE_CASES, TASTE_DUMP_DIR, TASTE_PANELS,
  buildBlindedPairwisePack, captureWorkspaceDiff, findBrowserExecutable,
  parseTasteEvalConfig, prepareTasteWorkspace, scoreTasteCase,
  type TasteCaseId, type TasteEvalConfig, type TasteEvalDump, type TastePanel, type TasteRunRawEntry,
} from './feature-335-taste-fixtures.js';

vi.mock('../packages/coding/src/tools/_internal/guarded-http-get.js', async importOriginal => {
  const original = await importOriginal<typeof import('../packages/coding/src/tools/_internal/guarded-http-get.js')>();
  const { fixtureResponse: respond } = await import('./tool-mode-measurement-fixtures.js');
  return {
    ...original,
    guardedHttpGet: async (target: string, signal: AbortSignal, headers: Record<string, string>) => {
      const fixture = respond(target);
      if (!fixture) return original.guardedHttpGet(target, signal, headers);
      signal.throwIfAborted();
      return { url: target, status: fixture.status, contentType: fixture.contentType, body: new Response(fixture.body) };
    },
  };
});

// Run compiled script cell worker (avoids tsx worker-thread main-thread stalls across parallel lanes).
vi.mock('../packages/coding/src/agent-runtime/script/cell.js', () => import('../packages/coding/dist/agent-runtime/script/cell.js'));

const isActivated = Boolean(
  process.env.KODAX_F335_ARGS
  || process.env.KODAX_F335_ARM
  || process.env.KODAX_F335_PHASE
  || process.env.KODAX_F335_BLIND_A,
);

const CELL_LIMITS = Object.freeze({
  maxOutputTokensPerCall: 16_384,
  requestTimeoutMs: 300_000,
  cellTimeoutMs: 1_800_000,
});

const LEDGER_CAPS: Readonly<Record<TastePanel, LedgerCaps>> = Object.freeze({
  pilot: { maxProviderCalls: 500, maxTotalTokens: 18_000_000, maxExternalSpendUsd: 5 },
  full: { maxProviderCalls: 1500, maxTotalTokens: 55_000_000, maxExternalSpendUsd: 20 },
});

const REASONING_OVERRIDES: Partial<Record<Alias, KodaXReasoningRequest>> = {
  'mmx/m4': { enabled: true, effort: 'low' },
};

const safeName = (value: string) => value.replace(/[^a-zA-Z0-9_-]+/g, '_');

// ============================================================================
// R1 Fixture Network & Loopback Server
// ============================================================================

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
    if (previous === undefined) delete process.env.KODAX_WEB_SEARCH_ENDPOINT;
    else process.env.KODAX_WEB_SEARCH_ENDPOINT = previous;
  };
}

async function serveLoopback(): Promise<() => Promise<void>> {
  const server = http.createServer((request, response) => {
    const fixture = fixtureResponse(`${LOOPBACK_ORIGIN}${request.url ?? '/'}`);
    if (!fixture) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
      return;
    }
    response.writeHead(fixture.status, { 'content-type': fixture.contentType }).end(fixture.body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(LOOPBACK_PORT), '127.0.0.1', resolve);
  });
  return () => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

// ============================================================================
// Tool & Usage Summaries
// ============================================================================

function summarizeToolCalls(rounds: readonly CallEvidence[], messages: readonly KodaXMessage[] | undefined) {
  const counts: Record<string, number> = {};
  const cells: string[] = [];
  for (const round of rounds) {
    for (const tc of round.toolCalls) {
      counts[tc.name] = (counts[tc.name] ?? 0) + 1;
      if (tc.name === 'script_exec') {
        cells.push(String((tc.input as { code?: unknown }).code ?? ''));
      }
    }
  }
  const innerCalls = cells.reduce(
    (sum, code) => sum + (code.match(/(?:tools(?:\.\w+|\[['"]\w+['"]\])|\b(?:read|edit|write|grep|glob|bash|web_search|web_fetch|insert_after_anchor))\s*\(/g) ?? []).length,
    0,
  );
  const toolErrors = (messages ?? [])
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .filter(b => b.type === 'tool_result' && (b as { is_error?: boolean }).is_error === true).length;

  return {
    counts,
    scriptCells: cells.length,
    innerCalls,
    toolErrors,
    perRound: rounds.map((round, index) => ({
      round: index,
      toolCalls: round.toolCalls.map(tc => tc.name),
      durationMs: round.durationMs,
      httpStatus: round.httpStatus,
      error: round.error,
    })),
  };
}

function summarizeUsage(rounds: readonly CallEvidence[]) {
  const known = rounds.filter(r => r.usage);
  const inputTokens = known.reduce((s, r) => s + r.usage!.inputTokens, 0);
  const cachedReadTokens = known.reduce((s, r) => s + (r.usage!.cachedReadTokens ?? 0), 0);
  const outputTokens = known.reduce((s, r) => s + r.usage!.outputTokens, 0);
  const estimatedUsd = known.reduce((s, r) => s + (r.estimatedUsd ?? 0), 0);
  const providerMs = rounds.reduce((s, r) => s + r.durationMs, 0);
  return {
    usage: {
      inputTokens,
      cachedReadTokens,
      uncachedInputTokens: Math.max(0, inputTokens - cachedReadTokens),
      outputTokens,
      unknownUsageCalls: rounds.length - known.length,
      estimatedUsd,
    },
    providerMs,
  };
}

// ============================================================================
// $0 Capture Smoke
// ============================================================================

async function runCaptureSmoke(config: TasteEvalConfig): Promise<void> {
  const workRoot = path.join(TASTE_DUMP_DIR, 'work', 'capture', randomUUID());
  const probeInput = await (async () => {
    let captured: FrozenInput | undefined;
    const record = await runSession(
      workRoot,
      'capture-model',
      [{
        prompt: TASTE_CASES.C1.task,
        settings: { toolMode: 'script' },
        respond: async (request: ProviderRequest) => {
          if (request.rootIndex === 0) {
            captured = freeze(request);
            return {
              textBlocks: [],
              thinkingBlocks: [],
              stopReason: 'tool_use',
              toolBlocks: [{
                type: 'tool_use',
                id: 'f335-capture-0',
                name: 'script_exec',
                input: { code: 'const r = await tools.read({ path: "docs/billing-rules.md" }); return { hasRules: r.text().includes("Billing Rules") };' },
              }],
            };
          }
          return textReply('capture ok');
        },
      }],
      AbortSignal.timeout(120_000),
      {
        maxIter: 4,
        maxOutputTokens: CELL_LIMITS.maxOutputTokensPerCall,
        prepareWorkspace: ws => prepareTasteWorkspace(ws, 'C1'),
      },
    );
    expect(record.turns[0]?.phase).toBe('completed');
    return captured;
  })();

  expect(probeInput).toBeDefined();
  const toolNames = probeInput!.tools.map(t => t.name);
  expect(toolNames).toContain('script_exec');
  expect(toolNames).toContain('bash');
  expect(toolNames).not.toContain('read');

  const browserPath = await findBrowserExecutable();
  process.stdout.write(JSON.stringify({
    mode: 'capture',
    toolMode: 'script',
    cases: config.cases,
    toolsCount: toolNames.length,
    firstRequestBytes: Buffer.byteLength(JSON.stringify(probeInput)),
    browserAvailable: Boolean(browserPath),
    browserPath,
  }, null, 2) + '\n');
}

// ============================================================================
// Live Cell Runner
// ============================================================================

async function runLiveCell(
  r: Route,
  caseId: TasteCaseId,
  arm: string,
  sample: number,
  maxRounds: number,
  ledger: Ledger,
  screenshotDir: string,
): Promise<TasteRunRawEntry> {
  const spec = TASTE_CASES[caseId];
  const workDir = path.join(TASTE_DUMP_DIR, 'work', 'cells', randomUUID());
  const rounds: CallEvidence[] = [];
  let censored: string | null = null;
  let failed: string | null = null;
  let lastInput: FrozenInput | undefined;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('cell timeout')), CELL_LIMITS.cellTimeoutMs);
  const started = Date.now();

  const forward = async (request: ProviderRequest): Promise<KodaXStreamResult> => {
    if (failed) throw new Error(`Cell already failed: ${failed}`);
    lastInput = freeze(request);
    if (request.rootIndex >= maxRounds) {
      censored ??= `round cap ${maxRounds}`;
      throw new Error('budget-censored: round cap');
    }
    const { evidence, result } = await liveCall(
      r,
      lastInput,
      ledger,
      `f335-${arm}`,
      `${caseId}-${arm}-s${sample}`,
      {},
      abort.signal,
      {
        ...CELL_LIMITS,
        ...(REASONING_OVERRIDES[r.alias] ? { reasoning: REASONING_OVERRIDES[r.alias] } : {}),
      },
    );
    rounds.push(evidence);
    if (!result || evidence.error) {
      failed = evidence.error ?? 'missing result';
      throw new Error(failed);
    }
    return result;
  };

  let sessionRecord;
  try {
    sessionRecord = await runSession(
      workDir,
      r.model,
      [{ prompt: spec.task, settings: { toolMode: 'script' }, respond: forward }],
      abort.signal,
      {
        maxIter: maxRounds + 1,
        maxOutputTokens: CELL_LIMITS.maxOutputTokensPerCall,
        prepareWorkspace: ws => prepareTasteWorkspace(ws, caseId),
      },
    );
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Date.now() - started;
  const finalText = sessionRecord.turns[0]?.lastText ?? '';
  const diff = captureWorkspaceDiff(sessionRecord.workspace);
  const screenshotPrefix = `${caseId}-${safeName(r.alias)}-s${sample}`;
  const scored = await scoreTasteCase(caseId, finalText, sessionRecord.workspace, {
    screenshotDir,
    screenshotPrefix,
  });

  const { usage, providerMs } = summarizeUsage(rounds);
  const toolCallsSummary = summarizeToolCalls(rounds, lastInput?.messages);

  return {
    caseId,
    scene: spec.scene,
    alias: r.alias,
    provider: r.provider,
    model: r.model,
    arm,
    sample,
    task: spec.task,
    finalText,
    unifiedDiff: diff.unifiedDiff.length > 0 ? diff.unifiedDiff : null,
    diffFiles: diff.statusLines,
    generatedHtml: scored.generatedHtml ?? null,
    ...(scored.visualInspection ? { visualInspection: scored.visualInspection } : {}),
    toolCallsSummary,
    mechanical: {
      correct: scored.correct,
      detail: scored.detail,
    },
    usage,
    rounds: rounds.length,
    elapsedMs,
    providerMs,
    censored,
    failed,
    phase: sessionRecord.turns[0]?.phase,
  };
}

async function runLiveSuite(config: TasteEvalConfig): Promise<void> {
  const aliases = TASTE_PANELS[config.panel];
  const startedAt = new Date().toISOString();
  const stamp = startedAt.replace(/[:.]/g, '-');
  const runId = `${safeName(config.arm)}-${config.panel}-${stamp}`;
  const outPath = config.outPath ?? path.join(TASTE_DUMP_DIR, `${runId}.json`);
  const screenshotDir = path.join(TASTE_DUMP_DIR, 'screenshots', runId);
  const ledgerPath = path.join(TASTE_DUMP_DIR, `ledger-${runId}.json`);

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  const digest = await sourceDigest();
  const browserAvailable = Boolean(await findBrowserExecutable());
  const ledger = await Ledger.open(ledgerPath, LEDGER_CAPS[config.panel]);

  const runsRaw: TasteRunRawEntry[] = [];
  let persistChain = Promise.resolve();

  const persistDump = (finishedAt?: string) => {
    const payload: TasteEvalDump = {
      feature: 'FEATURE_335',
      schemaVersion: 1,
      arm: config.arm,
      panel: config.panel,
      aliases,
      cases: config.cases,
      samples: config.samples,
      maxRounds: config.maxRounds,
      toolMode: 'script',
      head,
      sourceDigest: digest,
      startedAt,
      finishedAt: finishedAt ?? new Date().toISOString(),
      browserAvailable,
      runsRaw: [...runsRaw],
    };
    persistChain = persistChain.then(() => fs.writeFile(outPath, JSON.stringify(payload, null, 2), 'utf8'));
    return persistChain;
  };

  // Group aliases by provider: concurrency = 1 per provider, parallel across providers (EVAL_GUIDELINES anti-pattern 3).
  const lanes = new Map<string, Alias[]>();
  for (const alias of aliases) {
    const r = route(alias);
    if (!process.env[r.env]) {
      throw new Error(`Missing credentials env var ${r.env} for alias ${alias}`);
    }
    lanes.set(r.provider, [...(lanes.get(r.provider) ?? []), alias]);
  }

  const log: string[] = [];
  const laneOutcomes = await Promise.allSettled([...lanes.values()].map(async laneAliases => {
    for (let sample = 0; sample < config.samples; sample += 1) {
      for (const caseId of config.cases) {
        for (const alias of laneAliases) {
          const r = route(alias);
          const label = `${alias} ${caseId} s${sample}`;
          const cellStarted = Date.now();
          try {
            const entry = await runLiveCell(r, caseId, config.arm, sample, config.maxRounds, ledger, screenshotDir);
            runsRaw.push(entry);
            await persistDump();
            log.push(`${label} ok=${entry.mechanical.correct} rounds=${entry.rounds} ms=${entry.elapsedMs} usd=${entry.usage.estimatedUsd.toFixed(4)}`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            const spec = TASTE_CASES[caseId];
            runsRaw.push({
              caseId,
              scene: spec.scene,
              alias: r.alias,
              provider: r.provider,
              model: r.model,
              arm: config.arm,
              sample,
              task: spec.task,
              finalText: '',
              unifiedDiff: null,
              diffFiles: [],
              generatedHtml: null,
              toolCallsSummary: {
                counts: {},
                scriptCells: 0,
                innerCalls: 0,
                toolErrors: 0,
                perRound: [],
              },
              mechanical: {
                correct: false,
                detail: { error: errorMessage },
              },
              usage: {
                inputTokens: 0,
                cachedReadTokens: 0,
                uncachedInputTokens: 0,
                outputTokens: 0,
                unknownUsageCalls: 0,
                estimatedUsd: 0,
              },
              rounds: 0,
              elapsedMs: Date.now() - cellStarted,
              providerMs: 0,
              censored: null,
              failed: errorMessage || 'unexpected cell exception',
              phase: 'failed',
            });
            await persistDump();
            log.push(`${label} ERROR ${errorMessage}`);
            if (errorMessage.includes('Budget stopped')) throw error;
          }
        }
      }
    }
  }));

  await persistDump(new Date().toISOString());

  const summary = {
    dumpPath: outPath,
    arm: config.arm,
    panel: config.panel,
    cellsExpected: aliases.length * config.cases.length * config.samples,
    cellsCompleted: runsRaw.length,
    mechanicalPassCount: runsRaw.filter(r => r.mechanical.correct).length,
    totalUsd: Number(runsRaw.reduce((s, r) => s + r.usage.estimatedUsd, 0).toFixed(4)),
    totalInputTokens: runsRaw.reduce((s, r) => s + r.usage.inputTokens, 0),
    totalUncachedInputTokens: runsRaw.reduce((s, r) => s + r.usage.uncachedInputTokens, 0),
    totalOutputTokens: runsRaw.reduce((s, r) => s + r.usage.outputTokens, 0),
    browserAvailable,
    ledger: ledger.state,
    laneOutcomes: laneOutcomes.map(o => (o.status === 'rejected' ? String(o.reason) : 'ok')),
    log,
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

// ============================================================================
// Vitest Entrypoint
// ============================================================================

describe.skipIf(!isActivated)('FEATURE_335 cross-scene taste eval', () => {
  it('runs requested taste eval mode', async () => {
    const config = parseTasteEvalConfig([], process.env);

    if (config.mode === 'blind') {
      const [armA, armB] = config.blindInputs!;
      const result = await buildBlindedPairwisePack(armA, armB, TASTE_DUMP_DIR);
      process.stdout.write(JSON.stringify({
        mode: 'blind',
        packPath: result.packPath,
        mappingPath: result.mappingPath,
        pairs: result.pack.pairs.length,
        packHash: result.pack.packHash,
      }, null, 2) + '\n');
      return;
    }

    assertIsolation();
    const needsR1Network = config.mode === 'run' && config.cases.includes('R1');
    const restoreNetwork = needsR1Network ? installFixtureNetwork() : () => {};
    const closeLoopback = needsR1Network ? await serveLoopback() : async () => {};

    try {
      if (config.mode === 'capture') {
        await runCaptureSmoke(config);
      } else {
        await runLiveSuite(config);
      }
    } finally {
      await closeLoopback();
      restoreNetwork();
    }
  }, 14_400_000);
});
