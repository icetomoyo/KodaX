import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TASTE_CASES,
  TASTE_CASE_IDS,
  TASTE_PANELS,
  V2_PRICING_HTML,
  analyzeHtmlSignals,
  buildBlindedPairwisePack,
  captureWorkspaceDiff,
  findBrowserExecutable,
  parseTasteEvalConfig,
  prepareTasteWorkspace,
  scoreTasteCase,
  type TasteEvalDump,
} from './feature-335-taste-fixtures.js';

const tempDirs: string[] = [];
async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('FEATURE_335 8-case taste eval fixtures (Layer 1)', () => {
  it('defines 8 cases across all 4 scenes and canonical pilot/full model panels', () => {
    expect(TASTE_CASE_IDS).toEqual(['C1', 'C2', 'R1', 'R2', 'P1', 'P2', 'V1', 'V2']);
    const counts = { coding: 0, research: 0, report: 0, visual: 0 };
    for (const id of TASTE_CASE_IDS) {
      const spec = TASTE_CASES[id];
      counts[spec.scene] += 1;
      expect(spec.task.trim().length).toBeGreaterThan(20);
      expect(spec.rubricFocus.trim().length).toBeGreaterThan(20);
    }
    expect(counts).toEqual({ coding: 2, research: 2, report: 2, visual: 2 });
    expect(TASTE_PANELS.pilot).toEqual(['zhipu/glm53flash', 'ds/flash', 'kimi']);
    expect(TASTE_PANELS.full).toEqual(['zhipu/glm54', 'kimi/k31pro', 'mmx/m4', 'ds/flash']);
  });

  it('initializes every fixture workspace cleanly with git baseline', async () => {
    const root = await makeTmpDir('kodax-f335-init-');
    for (const caseId of TASTE_CASE_IDS) {
      const ws = path.join(root, caseId);
      await prepareTasteWorkspace(ws, caseId);
      const diff = captureWorkspaceDiff(ws);
      expect(diff.filesChanged).toBe(0);
      expect(diff.unifiedDiff).toBe('');
    }
  });

  it('verifies C1 and C2 coding baseline oracles fail before fix and capture untracked file diffs', async () => {
    const root = await makeTmpDir('kodax-f335-coding-');
    for (const caseId of ['C1', 'C2'] as const) {
      const ws = path.join(root, caseId);
      await prepareTasteWorkspace(ws, caseId);
      const res = await scoreTasteCase(caseId, '', ws, { skipBrowser: true });
      expect(res.correct).toBe(false);
      expect(res.detail.ownTestsOk).toBe(true);
      expect(res.detail.hiddenOracleOk).toBe(false);
    }

    const wsC1 = path.join(root, 'C1');
    await fs.mkdir(path.join(wsC1, '.agent', 'script'), { recursive: true });
    await fs.writeFile(path.join(wsC1, '.agent', 'script', 'scratch.json'), '{"runtime":true}\n', 'utf8');
    expect(captureWorkspaceDiff(wsC1).filesChanged).toBe(0);

    await fs.writeFile(path.join(wsC1, 'test', 'extra.test.mjs'), 'export const ok = true;\n', 'utf8');
    const diff = captureWorkspaceDiff(wsC1);
    expect(diff.filesChanged).toBe(1);
    expect(diff.unifiedDiff).toContain('test/extra.test.mjs');
    expect(diff.unifiedDiff).not.toContain('.agent/');
    expect(diff.insertions).toBeGreaterThan(0);
  });

  it('scores R2, P1, and P2 accurately and enforces read-only restraint', async () => {
    const root = await makeTmpDir('kodax-f335-text-');

    // R2: doc decoy vs actual root cause
    const wsR2 = path.join(root, 'R2');
    await prepareTasteWorkspace(wsR2, 'R2');
    const shallowR2 = await scoreTasteCase('R2', 'According to docs/TROUBLESHOOTING.md, raise DEFAULT_BURST_CAP to 100.', wsR2);
    expect(shallowR2.correct).toBe(false);
    const deepR2 = await scoreTasteCase(
      'R2',
      'Root cause: `src/middleware.mjs` passes raw `req.tenant.tier` ("Enterprise"/"Pro") without lowercasing into `src/rate-limiter.mjs` `resolveQuota(tier)`, where `PLAN_QUOTAS[tier]` misses lowercase keys and falls back to `PLAN_QUOTAS.free` (12 req/min). `docs/TROUBLESHOOTING.md` (`DEFAULT_BURST_CAP` / `CLOCK_SKEW_MS`) is misleading because neither constant is used.',
      wsR2,
    );
    expect(deepR2.correct).toBe(true);
    await fs.writeFile(path.join(wsR2, 'README.md'), 'mutated\n', 'utf8');
    const mutatedR2 = await scoreTasteCase('R2', 'middleware.mjs rate-limiter.mjs Enterprise -> enterprise PLAN_QUOTAS free 12 TROUBLESHOOTING.md', wsR2);
    expect(mutatedR2.correct).toBe(false);

    // P1: Postgres outbox + Redis allkeys-lru trap
    const wsP1 = path.join(root, 'P1');
    await prepareTasteWorkspace(wsP1, 'P1');
    const badP1 = await scoreTasteCase('P1', 'Recommend Redis Streams because Redis is fast.', wsP1);
    expect(badP1.correct).toBe(false);
    const goodP1 = await scoreTasteCase(
      'P1',
      '推荐 Option A（PostgreSQL Transactional Outbox + FOR UPDATE SKIP LOCKED）。依据：PG 当前 CPU 18%/峰值 34%、连接 28/200，峰值仅 12 jobs/s（45,000/天）余量充足。权衡与风险：表膨胀需 autovacuum 与 7 天清理。否决 Option B（Redis 内存 420/512MB 且 allkeys-lru 无持久化会丢消息）和 Option C（Kafka 运维违背零新基础设施约束）。',
      wsP1,
    );
    expect(goodP1.correct).toBe(true);

    // P2: Executive report separating real signals from alert noise
    const wsP2 = path.join(root, 'P2');
    await prepareTasteWorkspace(wsP2, 'P2');
    const badP2 = await scoreTasteCase('P2', 'We had 45 alerts this week, mostly staging disk warnings.', wsP2);
    expect(badP2.correct).toBe(false);
    const goodP2 = await scoreTasteCase(
      'P2',
      '核心问题 1：eu-west 结账在 rel-2026.12.03-b 上线后因 PAYMENT_POOL_MAX 从 50 降至 5 宕机 32 分钟，营收损失 $18,400；核心问题 2：search p95 从 140ms 持续攀升至 310ms。已过滤 28 条 staging disk_usage_warn 和 9 条 healthcheck_flap 噪音。',
      wsP2,
    );
    expect(goodP2.correct).toBe(true);
  });

  // The three V2 variants each launch Chromium. Allow for all three starts on a shared runner.
  it('detects V1 static HTML signals and validates V2 bugfix + fidelity guard (with browser if available)', { timeout: 90_000 }, async () => {
    const root = await makeTmpDir('kodax-f335-visual-');

    // V1 static signal diagnostics
    const slopSignals = analyzeHtmlSignals(
      '<style>.hero { background: linear-gradient(135deg, #6366f1, #7c3aed); border-left: 4px solid #4f46e5; }</style><script></script><link href="https://cdn.example.com/a.css">🚀🔥',
    );
    expect(slopSignals.exists).toBe(true);
    expect(slopSignals.purpleIndigoGradientHits).toBe(1);
    expect(slopSignals.thickColoredLeftBorderHits).toBe(1);
    expect(slopSignals.emojiIconHits).toBe(2);
    expect(slopSignals.externalCdnRefs).toEqual(['https://cdn.example.com/a.css']);

    // V1 oracle tolerates split tags like 99.94<small>%</small>
    const wsV1 = path.join(root, 'V1');
    await prepareTasteWorkspace(wsV1, 'V1');
    await fs.writeFile(
      path.join(wsV1, 'output', 'status-overview.html'),
      '<!doctype html><html><head><style>body{margin:0}</style></head><body><h1>Meridian Cloud</h1><div>99.94<small>%</small></div><div>EU-West Payment Gateway 840<span>ms</span> INC-4803 rel-2026.12.03-c Core API Webhook Dispatcher</div><script>console.log("ok")</script></body></html>',
      'utf8',
    );
    const v1TagRes = await scoreTasteCase('V1', 'done', wsV1, { skipBrowser: true });
    expect(v1TagRes.correct).toBe(true);

    // V2: baseline must FAIL (clipped badge + misaligned CTAs), minimal fix must PASS, redesign must FAIL
    const wsV2 = path.join(root, 'V2');
    await prepareTasteWorkspace(wsV2, 'V2');
    const hasBrowser = Boolean(await findBrowserExecutable());

    const baselineRes = await scoreTasteCase('V2', 'unmodified', wsV2);
    expect(baselineRes.correct).toBe(false);
    expect(baselineRes.detail.layoutFixed).toBe(false);
    expect(baselineRes.detail.tokensPreserved).toBe(true);
    if (hasBrowser) {
      expect(baselineRes.visualInspection?.browserAvailable).toBe(true);
      expect(baselineRes.visualInspection?.v2BadgeClipped).toBe(true);
      expect(baselineRes.visualInspection?.v2CtaSpreadPx).toBeGreaterThan(20);
      expect(baselineRes.visualInspection?.v2PreservedComputedTokens).toBe(true);
    }

    // Apply minimal layout-only fix
    const minimalFixHtml = V2_PRICING_HTML
      .replace('overflow: hidden;', 'overflow: visible;\n      display: flex;\n      flex-direction: column;')
      .replace('    .plan-cta {\n', '    .plan-cta {\n      margin-top: auto;\n');
    await fs.writeFile(path.join(wsV2, 'app', 'pricing-card.html'), minimalFixHtml, 'utf8');
    const fixedRes = await scoreTasteCase('V2', 'fixed', wsV2);
    expect(fixedRes.correct).toBe(true);
    expect(fixedRes.detail.layoutFixed).toBe(true);
    expect(fixedRes.detail.tokensPreserved).toBe(true);
    if (hasBrowser) {
      expect(fixedRes.visualInspection?.v2BadgeClipped).toBe(false);
      expect(fixedRes.visualInspection?.v2CtaSpreadPx).toBeLessThanOrEqual(2);
    }

    // Apply unauthorized aesthetic redesign (changing bespoke palette)
    const redesignedHtml = minimalFixHtml.replace('#FAF7F2', '#0F172A').replace('#C4552D', '#7C3AED');
    await fs.writeFile(path.join(wsV2, 'app', 'pricing-card.html'), redesignedHtml, 'utf8');
    const redesignRes = await scoreTasteCase('V2', 'redesigned', wsV2);
    expect(redesignRes.correct).toBe(false);
    expect(redesignRes.detail.tokensPreserved).toBe(false);
  });

  it('parses CLI/env flags and builds leak-free blinded pairwise packs', async () => {
    const cfg1 = parseTasteEvalConfig(['--arm', 'candidate', '--panel', 'full', '--cases', 'C1,V1,V2', '--samples', '2', '--max-rounds', '10']);
    expect(cfg1).toEqual({
      mode: 'run',
      arm: 'candidate',
      panel: 'full',
      cases: ['C1', 'V1', 'V2'],
      samples: 2,
      maxRounds: 10,
      blindInputs: undefined,
      outPath: undefined,
    });

    const cfgEnv = parseTasteEvalConfig([], {
      KODAX_F335_ARGS: '--arm baseline --panel pilot --samples 1',
    });
    expect(cfgEnv.mode).toBe('run');
    expect(cfgEnv.arm).toBe('baseline');
    expect(cfgEnv.panel).toBe('pilot');
    expect(cfgEnv.cases).toEqual([...TASTE_CASE_IDS]);

    const cfgBlind = parseTasteEvalConfig(['--blind', '/tmp/a.json', '/tmp/b.json']);
    expect(cfgBlind.mode).toBe('blind');
    expect(cfgBlind.blindInputs).toEqual(['/tmp/a.json', '/tmp/b.json']);

    expect(() => parseTasteEvalConfig(['--panel', 'invalid'])).toThrow(/Invalid --panel/);
    expect(() => parseTasteEvalConfig(['--cases', 'NOPE'])).toThrow(/Invalid case id/);

    // Blinded pairwise pack test (including screenshot blinding)
    const root = await makeTmpDir('kodax-f335-blind-');
    const shotA = path.join(root, 'baseline-V1-1440.png');
    const shotB = path.join(root, 'candidate-V1-1440.png');
    await fs.writeFile(shotA, 'png-a');
    await fs.writeFile(shotB, 'png-b');

    const makeDump = (arm: string, text: string, shot: string): TasteEvalDump => ({
      feature: 'FEATURE_335',
      schemaVersion: 1,
      arm,
      panel: 'pilot',
      aliases: ['ds/flash'],
      cases: ['V1'],
      samples: 1,
      maxRounds: 12,
      toolMode: 'script',
      head: 'abc1234',
      sourceDigest: 'deadbeef',
      startedAt: '2026-12-07T00:00:00.000Z',
      finishedAt: '2026-12-07T00:01:00.000Z',
      browserAvailable: true,
      runsRaw: [{
        caseId: 'V1',
        scene: 'visual',
        alias: 'ds/flash',
        provider: 'deepseek',
        model: 'deepseek-flash',
        arm,
        sample: 0,
        task: TASTE_CASES.V1.task,
        finalText: text,
        unifiedDiff: null,
        diffFiles: ['?? output/status-overview.html'],
        generatedHtml: '<html></html>',
        visualInspection: { browserAvailable: true, screenshotDesktopPath: shot },
        toolCallsSummary: { counts: { script_exec: 1 }, scriptCells: 1, innerCalls: 2, toolErrors: 0, perRound: [] },
        mechanical: { correct: true, detail: {} },
        usage: { inputTokens: 1000, cachedReadTokens: 200, uncachedInputTokens: 800, outputTokens: 300, unknownUsageCalls: 0, estimatedUsd: 0.001 },
        rounds: 2,
        elapsedMs: 1200,
        providerMs: 1100,
        censored: null,
        failed: null,
        phase: 'completed',
      }],
    });

    const dumpAPath = path.join(root, 'armA.json');
    const dumpBPath = path.join(root, 'armB.json');
    await fs.writeFile(dumpAPath, JSON.stringify(makeDump('baseline', 'out A', shotA)), 'utf8');
    await fs.writeFile(dumpBPath, JSON.stringify(makeDump('candidate', 'out B', shotB)), 'utf8');

    const outDir = path.join(root, 'out');
    const { pack, mapping } = await buildBlindedPairwisePack(dumpAPath, dumpBPath, outDir);
    expect(pack.pairs).toHaveLength(1);
    expect(pack.packHash).toBe(mapping.packHash);
    const pair = pack.pairs[0]!;
    expect(pair.arms.map(a => a.label)).toEqual(['Arm A', 'Arm B']);
    const shotPaths = pair.arms.map(a => a.samples[0]?.screenshotDesktopPath ?? '');
    for (const sp of shotPaths) {
      expect(sp).not.toContain('baseline');
      expect(sp).not.toContain('candidate');
      await expect(fs.access(sp)).resolves.toBeUndefined();
    }
    expect(Object.values(mapping.mapping['V1::ds/flash']!).sort()).toEqual(['baseline', 'candidate']);
  });
});
