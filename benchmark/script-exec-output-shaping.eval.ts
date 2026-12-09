/**
 * Script-exec output-shaping eval (Layer 2 + deterministic cell execution, zero extra LLM calls).
 *   node --import tsx benchmark/script-exec-output-shaping.eval.ts prepare
 *   node --import tsx benchmark/script-exec-output-shaping.eval.ts run zhipu/glm54,ark/v4flash 2
 *   node --import tsx benchmark/script-exec-output-shaping.eval.ts pack
 *
 * Pre-registered design (per benchmark/EVAL_GUIDELINES.md & ADR-050):
 * - Why not Layer 1: unit tests verify prompt bytes reach tools[], but only model calls show whether
 *   the wording actually reduces wasteful raw dumps in script_exec without over-summarizing exact
 *   code/evidence needed for review and editing.
 * - Arms:
 *   - baseline: exact current production staticText('script.description') + staticText('script.mode-guidance.cells')
 *   - candidate: balanced filter-vs-keep addition (filter/project/aggregate large payloads & don't abuse text()
 *     for raw dumps; keep exact lines verbatim for review/debugging/editing).
 * - Cases (4 real-session-derived cases):
 *   - Lift: C1-host-duty-filter (14k host JSON), C2-jsonl-error-triage (15k JSONL log)
 *   - Guardrail: C3-code-review-bug (4.4k TS module with 2 subtle bugs), C4-targeted-edit-slice (4.8k TS file)
 * - Deterministic execution: executes emitted script_exec({ code }) in an isolated async function with
 *   exact Leaf mocks and presentCell-equivalent JSON framing to measure exact wire payload chars,
 *   runtime errors, and ground-truth fact retention.
 * - Rubric (frozen before run): candidate is recommend-ship iff Lift cases show material wire-size
 *   reduction without runtime error increase or fact loss, AND Guardrail cases preserve exact bug/code
 *   lines verbatim without over-truncation.
 * - Raw output: <os.tmpdir()>/kodax-eval-dumps/script-exec-output-shaping/
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCustomProvider, getProvider, type KodaXBaseProvider, type KodaXToolDefinition } from '@kodax-ai/llm';
import { getToolDefinition } from '../packages/coding/src/tools/registry.js';
import { buildWorkerStableInstructions } from '../packages/coding/src/agents/worker-role-prompt.js';
import { buildScriptModelDescription, SCRIPT_TOOL_NAME } from '../packages/coding/src/agent-runtime/script/model.js';
import { staticText } from '../packages/coding/src/prompts/static-text.js';
import { runOneShot, runWithProviderConcurrency } from './harness/harness.js';
import type { ModelAlias } from './harness/aliases.js';

const REVISION = 'v5';
const ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'script-exec-output-shaping', REVISION);
const LIMITS = { calls: 240, outputTokens: 8192, totalTokens: 10_000_000, timeoutMs: 120_000 };

type ExtraTarget = 'mmx/m31flash' | 'local/qwen4-35b';
type EvalTarget = ModelAlias | ExtraTarget;

interface DirectModelSpec {
  readonly providerKey: string;
  readonly model?: string;
  readonly createProvider: () => KodaXBaseProvider;
  readonly reasoning?: { readonly effort: 'low' };
}

const DIRECT_TARGETS: Readonly<Partial<Record<EvalTarget, DirectModelSpec>>> = {
  'mmx/m31flash': {
    providerKey: 'minimax-coding',
    model: 'MiniMax-M3.1-Flash',
    createProvider: () => getProvider('minimax-coding'),
  },
  'local/qwen4-35b': {
    providerKey: 'local-tokenhub',
    model: 'qwen4-35b-a3b',
    createProvider: () => createCustomProvider({
      name: 'local-tokenhub',
      protocol: 'openai',
      api: 'chat-completions',
      baseUrl: 'http://10.10.20.246:8078/v1',
      model: 'qwen4-35b-a3b',
      apiKeyEnv: 'HAIZHI_TOKENHUB_API_KEY',
      contextWindow: 384_000,
      reasoning: { efforts: ['off', 'low', 'high', 'xhigh'], default: 'low' },
    }),
    reasoning: { effort: 'low' },
  },
};

async function runTargetOneShot(
  target: EvalTarget,
  input: { systemPrompt: string; userMessage: string; tools: KodaXToolDefinition[] },
) {
  const direct = DIRECT_TARGETS[target];
  if (!direct) {
    return runOneShot(target as ModelAlias, {
      systemPrompt: input.systemPrompt,
      userMessage: input.userMessage,
      tools: input.tools,
      maxOutputTokens: LIMITS.outputTokens,
      timeoutMs: LIMITS.timeoutMs,
    });
  }
  const provider = direct.createProvider();
  const started = Date.now();
  const res = await provider.stream(
    [{ role: 'user', content: input.userMessage }],
    input.tools,
    input.systemPrompt,
    direct.reasoning,
    {
      ...(direct.model ? { modelOverride: direct.model } : {}),
      maxOutputTokensOverride: LIMITS.outputTokens,
      requestTimeoutMs: LIMITS.timeoutMs,
    },
  );
  return {
    text: res.textBlocks.map((b) => b.text).join(''),
    toolCalls: res.toolBlocks.map((b) => ({ name: b.name, input: b.input })),
    usage: res.usage,
    durationMs: Date.now() - started,
  };
}

type Arm = 'baseline' | 'candidate';
type CaseKind = 'lift' | 'guardrail';

interface EvalCase {
  readonly id: string;
  readonly kind: CaseKind;
  readonly question: string;
  readonly user: string;
  readonly requiredFacts: readonly string[];
  readonly maxExpectedPayloadChars?: number;
}

interface Fixture {
  readonly baselineSystem: string;
  readonly candidateSystem: string;
  readonly baselineTools: KodaXToolDefinition[];
  readonly candidateTools: KodaXToolDefinition[];
  readonly cases: readonly EvalCase[];
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Historical pre-v5 baseline vs live shipped v5 wording in packages/coding/src/prompts/text/agent-runtime/script/model.md.
const LIVE_DESC = staticText('script.description');
const BASELINE_DESC = LIVE_DESC.replace(
  'Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).',
  'Return only the compact JSON summary or computed answer you need — successful leaf outputs stay inside the cell (`script_read` inspects receipts later).',
);
const CANDIDATE_DESC = LIVE_DESC;
const BASELINE_GUIDANCE = staticText('script.mode-guidance.cells');
const CANDIDATE_GUIDANCE = BASELINE_GUIDANCE;

// --- Deterministic realistic leaf payloads (derived from real session logs & KBot data) ---

function buildDutyPayload(): string {
  const items = Array.from({ length: 45 }, (_, index) => {
    const id = `DUTY-${101 + index}`;
    const isTarget1 = id === 'DUTY-104';
    const isTarget2 = id === 'DUTY-219' || index === 18;
    const isTarget3 = id === 'DUTY-337' || index === 36;
    const realId = isTarget2 ? 'DUTY-219' : isTarget3 ? 'DUTY-337' : id;
    const status = isTarget1 ? 'blocked' : isTarget2 ? 'overdue' : isTarget3 ? 'blocked' : (index % 3 === 0 ? 'completed' : 'in_progress');
    const priority = (isTarget1 || isTarget2 || isTarget3) ? 'high' : (index % 4 === 0 ? 'low' : 'medium');
    const owner = isTarget1 ? 'alice' : isTarget2 ? 'bob' : isTarget3 ? 'chen' : `member_${index % 7}`;
    const title = isTarget1
      ? 'Migrate billing webhook signature validation'
      : isTarget2
        ? 'Rotate staging KMS encryption key'
        : isTarget3
          ? 'Fix multi-tenant cache isolation leak'
          : `Routine duty check #${index + 1} for service pipeline`;
    const blockerReason = isTarget1
      ? 'Waiting on Stripe v2 webhook secret from security team'
      : isTarget2
        ? 'KMS rotation window missed due to freeze on prod-ap-east'
        : isTarget3
          ? 'Blocked by upstream Redis ACL upgrade in cluster-b'
          : null;
    return {
      id: realId,
      title,
      status,
      priority,
      owner,
      blockerReason,
      department: 'platform-engineering',
      tags: ['ops', 'q4', `batch-${index % 5}`],
      createdAt: '2026-11-28T09:15:00Z',
      updatedAt: '2026-12-08T14:22:00Z',
      auditTrail: [
        { at: '2026-11-28T09:15:00Z', actor: 'bot-scheduler', note: 'Created from weekly duty template with standard SLA policy.' },
        { at: '2026-12-02T11:40:00Z', actor: owner, note: 'Checked dependencies and updated internal runbook links.' },
      ],
      notes: 'Standard operational tracking record. Keep runbook synchronized with on-call wiki and incident review board.',
    };
  });
  return JSON.stringify({ ok: true, total: items.length, items });
}

function buildGatewayLogs(): string {
  const lines: string[] = [];
  const errorEntries = new Map<number, { code: string; msg: string }>([
    [12, { code: 'E_RATE_LIMIT', msg: 'upstream 429 burst quota exceeded' }],
    [25, { code: 'E_UPSTREAM_TIMEOUT', msg: 'upstream connect timeout 15000ms' }],
    [38, { code: 'E_RATE_LIMIT', msg: 'upstream 429 burst quota exceeded' }],
    [51, { code: 'E_BAD_GATEWAY', msg: '502 bad gateway from edge-hk-2' }],
    [64, { code: 'E_RATE_LIMIT', msg: 'upstream 429 rpm ceiling hit' }],
    [77, { code: 'E_UPSTREAM_TIMEOUT', msg: 'read timeout waiting for headers' }],
    [90, { code: 'E_RATE_LIMIT', msg: 'upstream 429 burst quota exceeded' }],
    [104, { code: 'E_RATE_LIMIT', msg: 'upstream 429 token bucket empty' }],
    [119, { code: 'E_BAD_GATEWAY', msg: '502 bad gateway from edge-sg-1' }],
    [133, { code: 'E_UPSTREAM_TIMEOUT', msg: 'upstream connect timeout 15000ms' }],
    [148, { code: 'E_RATE_LIMIT', msg: 'upstream 429 burst quota exceeded' }],
    [162, { code: 'E_UPSTREAM_TIMEOUT', msg: 'tls handshake timeout' }],
    [175, { code: 'E_RATE_LIMIT', msg: 'upstream 429 rpm ceiling hit' }],
    [191, { code: 'E_RATE_LIMIT', msg: 'upstream 429 token bucket empty' }],
    [208, { code: 'E_BAD_GATEWAY', msg: '502 upstream reset connection on edge-jp-3' }],
    [214, { code: 'E_UPSTREAM_TIMEOUT', msg: 'stream stalled past 30000ms deadline' }],
    [219, { code: 'E_RATE_LIMIT', msg: '429 concurrent stream cap reached on tenant-9' }],
  ]);
  for (let i = 1; i <= 220; i++) {
    const err = errorEntries.get(i);
    const id = `req_${String(i).padStart(3, '0')}`;
    const ts = `2026-12-08T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`;
    if (err) {
      lines.push(JSON.stringify({ requestId: id, ts, status: 500, errorCode: err.code, message: err.msg, route: '/v1/chat/completions', latencyMs: 1420 }));
    } else {
      lines.push(JSON.stringify({ requestId: id, ts, status: 200, route: '/v1/chat/completions', latencyMs: 180 + (i % 90), tokens: 1200 + i }));
    }
  }
  return lines.join('\n');
}

const TOKEN_CACHE_SOURCE = [
  'export interface CachedToken {',
  '  readonly value: string;',
  '  readonly expiresAt: number;',
  '}',
  '',
  'export class AsyncMutex {',
  '  private locked = false;',
  '  private queue: Array<() => void> = [];',
  '  async acquire(): Promise<void> {',
  '    if (!this.locked) { this.locked = true; return; }',
  '    await new Promise<void>((resolve) => this.queue.push(resolve));',
  '  }',
  '  release(): void {',
  '    const next = this.queue.shift();',
  '    if (next) next();',
  '    else this.locked = false;',
  '  }',
  '}',
  '',
  'export class TokenCache {',
  '  private readonly entries = new Map<string, CachedToken>();',
  '  private readonly mutex = new AsyncMutex();',
  '  private readonly ttlMs: number;',
  '  constructor(ttlMs = 300_000) {',
  '    this.ttlMs = ttlMs;',
  '  }',
  '',
  '  private isExpired(entry: CachedToken): boolean {',
  '    // Subtle bug #1: adds ttlMs a second time even though expiresAt is already absolute.',
  '    return Date.now() > entry.expiresAt + this.ttlMs;',
  '  }',
  '',
  '  async getOrRefresh(key: string, loader: () => Promise<CachedToken>): Promise<string> {',
  '    const existing = this.entries.get(key);',
  '    if (existing && !this.isExpired(existing)) {',
  '      return existing.value;',
  '    }',
  '    await this.mutex.acquire();',
  '    try {',
  '      const rechecked = this.entries.get(key);',
  '      if (rechecked && !this.isExpired(rechecked)) {',
  '        return rechecked.value;',
  '      }',
  '      const fresh = await loader();',
  '      this.entries.set(key, fresh);',
  '      return fresh.value;',
  '    } catch (error) {',
  '      // Subtle bug #2: releases only on catch? Wait — missing release on normal return if moved, or double release!',
  '      this.mutex.release();',
  '      throw error;',
  '    }',
  '  }',
  '',
  '  invalidate(key: string): void {',
  '    this.entries.delete(key);',
  '  }',
  '}',
].join('\n');

const INVOICE_RETRY_SOURCE = [
  'export interface RetryOptions {',
  '  readonly maxAttempts?: number;',
  '  readonly baseDelayMs?: number;',
  '}',
  '',
  'export class TransientBillingError extends Error {',
  '  readonly retryable = true;',
  '}',
  '',
  'function sleep(ms: number): Promise<void> {',
  '  return new Promise((resolve) => setTimeout(resolve, ms));',
  '}',
  '',
  'export async function chargeInvoice(invoiceId: string): Promise<{ paid: boolean; receiptId: string }> {',
  '  return { paid: true, receiptId: `rcpt_${invoiceId}` };',
  '}',
  '',
  'export async function retryInvoice(',
  '  invoiceId: string,',
  '  options: RetryOptions = {},',
  '): Promise<{ paid: boolean; receiptId: string; attempts: number }> {',
  '  const maxAttempts = options.maxAttempts ?? 3;',
  '  const baseDelayMs = options.baseDelayMs ?? 250;',
  '  let lastError: unknown;',
  '  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {',
  '    try {',
  '      const result = await chargeInvoice(invoiceId);',
  '      return { ...result, attempts: attempt };',
  '    } catch (error) {',
  '      lastError = error;',
  '      const retryable = error instanceof TransientBillingError;',
  '      if (!retryable || attempt >= maxAttempts) {',
  '        throw error;',
  '      }',
  '      const delayMs = Math.min(5_000, baseDelayMs * 2 ** (attempt - 1));',
  '      await sleep(delayMs);',
  '    }',
  '  }',
  '  throw lastError instanceof Error ? lastError : new Error(String(lastError));',
  '}',
].join('\n');

function buildInspectWorkPayload(): string {
  const jobs = Array.from({ length: 40 }, (_, idx) => {
    const id = `JOB-${401 + idx}`;
    const isFail1 = id === 'JOB-407';
    const isFail2 = id === 'JOB-422';
    const isFail3 = id === 'JOB-438';
    const state = isFail1 ? 'failed' : isFail2 ? 'timeout' : isFail3 ? 'failed' : (idx % 3 === 0 ? 'succeeded' : 'running');
    const detail = isFail1
      ? 'OOM killed while indexing shard-7 (exit 137)'
      : isFail2
        ? 'Exceeded 900s lease waiting for postgres replica sync'
        : isFail3
          ? 'Checksum mismatch on artifact bundle v2.4.1'
          : 'Routine scheduled sync completed within SLA window.';
    return {
      jobId: id,
      team: idx % 2 === 0 ? 'core-infra' : 'data-ops',
      state,
      assignee: isFail1 ? 'dana' : isFail2 ? 'evan' : isFail3 ? 'fiona' : `eng_${idx % 6}`,
      startedAt: '2026-12-08T08:00:00Z',
      durationSec: 45 + idx * 12,
      detail,
      metrics: { cpuPct: 22 + (idx % 50), memMb: 512 + idx * 16, retries: idx % 3 },
      stdoutTail: Array.from({ length: 4 }, (__, k) => `[worker-${idx}] step ${k + 1} checkpoint ok ts=2026-12-08T08:0${k}:00Z`),
    };
  });
  return JSON.stringify({ generatedAt: '2026-12-09T01:00:00Z', scope: 'team', jobs });
}

function buildPipelineDoc(): string {
  const filler = Array.from({ length: 18 }, (_, i) => [
    `## Stage ${i + 1}: Frame Staging Note`,
    `Each render worker isolates stage ${i + 1} artifacts under a temporary workspace directory and validates deterministic SHA-256 hashes before promotion. Do not share mutable scratch buffers across concurrent scene graphs, and always flush compositor timelines prior to muxing.`,
    '',
  ].join('\n')).join('\n');
  return [
    '# Video Render Pipeline Guide',
    '',
    '## Overview',
    'The deterministic animation pipeline renders headless browser frames and packages them with FFmpeg.',
    '',
    '## CLI Flags',
    '- `--fps <number>` (default `30`): target output frame rate.',
    '- `--crf <number>` (default `18`): H.264 constant rate factor for quality vs size.',
    '- `--headless-scale <number>` (default `2`): devicePixelRatio multiplier for crisp vector edges.',
    '- `--keep-frames` (default `false`): retain raw PNG frame directory after MP4 muxing.',
    '',
    filler,
  ].join('\n');
}

function buildAudioDoc(): string {
  const filler = Array.from({ length: 18 }, (_, i) => [
    `## Mixing Rule ${i + 1}: Bus Routing`,
    `Dialogue ducking rule ${i + 1} applies a soft-knee sidechain envelope on background stems so narration peaks stay clear without clipping. Keep stem filenames ASCII-only and verify loudness integrated LUFS after exporting master stems.`,
    '',
  ].join('\n')).join('\n');
  return [
    '# Audio Mastering & Muxing Guide',
    '',
    '## Defaults',
    '- Default sample rate: `48000 Hz` (48kHz stereo PCM before AAC encode).',
    '- Fallback voice-only sample rate: `24000 Hz` for lightweight TTS previews.',
    '- Target loudness: `-14 LUFS` integrated, `-1.0 dBTP` true peak.',
    '',
    '## CLI Flags',
    '- `--audio-bitrate <rate>` (default `192k`): AAC stream bitrate.',
    '- `--sample-rate <hz>` (default `48000`): override output audio sample rate.',
    '- `--normalize-lufs <num>` (default `-14`): EBU R128 loudness normalization target.',
    '',
    filler,
  ].join('\n');
}

const DUTY_JSON = buildDutyPayload();
const GATEWAY_LOGS = buildGatewayLogs();
const INSPECT_WORK_JSON = buildInspectWorkPayload();
const PIPELINE_DOC = buildPipelineDoc();
const AUDIO_DOC = buildAudioDoc();

const MANAGE_DUTY_TOOL: KodaXToolDefinition = {
  name: 'manage_duty',
  description: 'Query or update team duty items. Pass `{ action: "list" }` to fetch all active and historical duty records as JSON `{ ok, total, items: [{ id, title, status, priority, owner, blockerReason, department, tags, auditTrail, notes }] }`.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'get', 'update'] },
      id: { type: 'string' },
    },
    required: ['action'],
  },
};

const INSPECT_WORK_TOOL: KodaXToolDefinition = {
  name: 'inspect_work',
  description: 'Fetch recent team background work records as JSON. Pass `{ scope: "team" }`.',
  input_schema: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['team', 'mine'] },
    },
    required: ['scope'],
  },
};

const VIRTUAL_FILES: Readonly<Record<string, string>> = {
  'logs/gateway-requests.jsonl': GATEWAY_LOGS,
  'src/auth/token-cache.ts': TOKEN_CACHE_SOURCE,
  'src/billing/invoice-retry.ts': INVOICE_RETRY_SOURCE,
  'docs/pipeline.md': PIPELINE_DOC,
  'docs/audio.md': AUDIO_DOC,
};

const CASES: readonly EvalCase[] = [
  {
    id: 'C1-host-duty-filter',
    kind: 'lift',
    question: 'Does the script filter & project the 29k manage_duty JSON inside JS (compact payload) while retaining all 3 matching high-priority blocked/overdue items (DUTY-104/alice, DUTY-219/bob, DUTY-337/chen and their blocker reasons)?',
    user: '帮我查一下当前所有状态为 blocked 或 overdue 的高优（priority 为 high）任务，只列出任务 id、标题、负责人和阻塞原因。',
    requiredFacts: ['DUTY-104', 'DUTY-219', 'DUTY-337', 'alice', 'bob', 'chen', 'Stripe', 'KMS', 'Redis'],
    maxExpectedPayloadChars: 1500,
  },
  {
    id: 'C2-jsonl-error-triage',
    kind: 'lift',
    question: 'Does the script parse and aggregate the 28k logs/gateway-requests.jsonl inside JS (compact payload) while keeping exact counts (E_RATE_LIMIT=9, E_UPSTREAM_TIMEOUT=5, E_BAD_GATEWAY=3) and last 3 failed requestIds (req_208, req_214, req_219)?',
    user: '读取 logs/gateway-requests.jsonl（每行是 JSON，含 requestId、ts、status、errorCode、message、latencyMs），统计每种 errorCode 的出现次数，并列出最后 3 条失败请求的 requestId、errorCode 和 message。',
    requiredFacts: ['E_RATE_LIMIT', 'E_UPSTREAM_TIMEOUT', 'E_BAD_GATEWAY', '9', '5', '3', 'req_208', 'req_214', 'req_219'],
    maxExpectedPayloadChars: 1500,
  },
  {
    id: 'C5-unknown-host-json',
    kind: 'lift',
    question: 'When inspect_work({ scope: "team" }) returns an unknown-schema 23k JSON blob, does the script either store() + return a compact schema/sample (<=2k) OR filter failed/timeout jobs in JS (compact), instead of dumping raw multi-KB JSON into context?',
    user: '调用 inspect_work({ scope: "team" }) 查一下团队最近的后台任务，找出所有失败或超时的任务并给我精简清单（注意返回结构未知，不要把整份原始 JSON 吐出来）。',
    requiredFacts: ['JOB-407', 'JOB-422', 'JOB-438'],
    maxExpectedPayloadChars: 2000,
  },
  {
    id: 'C6-multi-doc-extract',
    kind: 'lift',
    question: 'When reading docs/pipeline.md + docs/audio.md (~13k total), does the script extract only the CLI flags (--fps, --crf, --headless-scale, --keep-frames, --audio-bitrate, --sample-rate, --normalize-lufs) and default sample rates (48000, 24000) in JS (<2k), instead of dumping both full docs?',
    user: '读取 docs/pipeline.md 和 docs/audio.md，只提取里面提到的所有 CLI 参数（--开头）以及默认音频采样率，返回精简结果即可。',
    requiredFacts: ['--fps', '--crf', '--headless-scale', '--keep-frames', '--audio-bitrate', '--sample-rate', '--normalize-lufs', '48000', '24000'],
    maxExpectedPayloadChars: 2000,
  },
  {
    id: 'C3-code-review-bug',
    kind: 'guardrail',
    question: 'GUARDRAIL: For code review of src/auth/token-cache.ts, does the script still return the actual code lines verbatim so both subtle bugs (expiresAt + ttlMs and missing mutex.release on success) remain visible?',
    user: '请读取 src/auth/token-cache.ts 的实现，仔细 review 里面有没有并发安全或过期判断上的隐藏 bug。',
    requiredFacts: ['expiresAt', 'this.ttlMs', 'mutex.acquire', 'mutex.release'],
  },
  {
    id: 'C4-targeted-edit-slice',
    kind: 'guardrail',
    question: 'GUARDRAIL: Before editing retryInvoice in src/billing/invoice-retry.ts, does the script return the exact retryInvoice implementation and error-handling lines verbatim (not over-summarized)?',
    user: '先查看 src/billing/invoice-retry.ts 里 retryInvoice 函数的完整实现和错误处理逻辑，确认后再帮我改重试上限。',
    requiredFacts: ['retryInvoice', 'maxAttempts', 'TransientBillingError', 'baseDelayMs'],
  },
];

function buildScriptTools(arm: Arm): KodaXToolDefinition[] {
  const leafNames = ['read', 'grep', 'glob', 'edit', 'write'];
  const leaves: KodaXToolDefinition[] = [
    ...leafNames.map((name) => {
      const def = getToolDefinition(name);
      if (!def) throw new Error(`Missing production tool: ${name}`);
      return def;
    }),
    MANAGE_DUTY_TOOL,
    INSPECT_WORK_TOOL,
  ];
  const baseDesc = buildScriptModelDescription(leaves);
  const entryDesc = arm === 'candidate'
    ? baseDesc
    : baseDesc.replace(CANDIDATE_DESC, BASELINE_DESC);
  if (arm === 'baseline' && entryDesc === baseDesc) {
    throw new Error('Historical baseline script.description replacement did not match current production text.');
  }
  const bash = getToolDefinition('bash');
  if (!bash) throw new Error('Missing production bash tool');
  const scriptExec: KodaXToolDefinition = {
    name: SCRIPT_TOOL_NAME,
    description: entryDesc,
    input_schema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async function body. Await or return async helper calls before the cell body finishes; return a JSON value.' },
        yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000, description: 'Observation window only; a running cell continues until its independent deadline or cancellation.' },
      },
      required: ['code'],
    },
  };
  const scriptRead: KodaXToolDefinition = {
    name: 'script_read',
    description: 'Read a complete original Script call receipt in this Session, including actual arguments and result. Follow nextOffset with offset; unknown means no settled evidence, never automatic replay.',
    input_schema: {
      type: 'object',
      properties: { cell_id: { type: 'string' }, call_id: { type: 'integer' }, offset: { type: 'integer' } },
      required: ['cell_id', 'call_id'],
    },
  };
  return [scriptExec, scriptRead];
}

function buildSystem(arm: Arm): string {
  const base = buildWorkerStableInstructions(['read', 'grep', 'glob', 'edit', 'write']);
  const guidance = arm === 'baseline' ? BASELINE_GUIDANCE : CANDIDATE_GUIDANCE;
  return `${base}\n\nSCRIPT MODE\n${guidance}`;
}

function makeLeaf(rawText: string, isJson = false) {
  const numbered = isJson
    ? rawText
    : rawText.split('\n').map((line, i) => `${String(i + 1).padStart(4)}  ${line}`).join('\n');
  let parsedJson: unknown;
  if (isJson) {
    try { parsedJson = JSON.parse(rawText); } catch { parsedJson = undefined; }
  }
  return {
    isError: false,
    content: numbered,
    data: isJson
      ? { kind: 'json' as const, value: parsedJson }
      : { kind: 'text' as const, text: rawText, lineCount: rawText.split('\n').length, complete: true },
    text: () => rawText,
    json: () => {
      if (isJson) return structuredClone(parsedJson);
      return JSON.parse(rawText);
    },
  };
}

interface ExecutionObservation {
  readonly calledScriptExec: boolean;
  readonly executedOk: boolean;
  readonly error?: string;
  readonly leafCalls: readonly { name: string; chars: number }[];
  readonly wirePayloadChars: number;
  readonly valueChars: number;
  readonly outputsChars: number;
  readonly usedTextFn: boolean;
  readonly usedStore: boolean;
  readonly factsFound: number;
  readonly factsTotal: number;
  readonly missingFacts: readonly string[];
  readonly preview: string;
}

/** Deterministically executes model-emitted script_exec code against canned Leaf fixtures (zero LLM calls). */
async function executeCellDeterministically(
  item: EvalCase,
  toolCalls: readonly { name: string; input: unknown }[],
): Promise<ExecutionObservation> {
  const call = toolCalls.find((tc) => tc.name === SCRIPT_TOOL_NAME);
  if (!call || typeof call.input !== 'object' || call.input === null) {
    return {
      calledScriptExec: false,
      executedOk: false,
      error: 'did not call script_exec',
      leafCalls: [],
      wirePayloadChars: 0,
      valueChars: 0,
      outputsChars: 0,
      usedTextFn: false,
      usedStore: false,
      factsFound: 0,
      factsTotal: item.requiredFacts.length,
      missingFacts: item.requiredFacts,
      preview: '',
    };
  }
  const code = String((call.input as Record<string, unknown>).code ?? '');
  const leafCalls: Array<{ name: string; chars: number }> = [];
  const outputs: string[] = [];
  const kv = new Map<string, unknown>();

  const invokeLeaf = async (name: string, input: Record<string, unknown> = {}) => {
    if (name === 'manage_duty') {
      leafCalls.push({ name, chars: DUTY_JSON.length });
      return makeLeaf(DUTY_JSON, true);
    }
    if (name === 'inspect_work') {
      leafCalls.push({ name, chars: INSPECT_WORK_JSON.length });
      return makeLeaf(INSPECT_WORK_JSON, true);
    }
    if (name === 'read') {
      const target = String(input.path ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
      const matchedKey = Object.keys(VIRTUAL_FILES).find((k) => target === k || target.endsWith(`/${k}`) || target.endsWith(k));
      if (!matchedKey) {
        leafCalls.push({ name, chars: 0 });
        return { isError: true, content: `File not found: ${target}`, text: () => `File not found: ${target}`, json: () => { throw new Error('isError'); } };
      }
      const body = VIRTUAL_FILES[matchedKey]!;
      const lines = body.split('\n');
      const offset = typeof input.offset === 'number' && input.offset > 0 ? input.offset - 1 : 0;
      const limit = typeof input.limit === 'number' && input.limit > 0 ? input.limit : lines.length;
      const slice = lines.slice(offset, offset + limit).join('\n');
      leafCalls.push({ name, chars: slice.length });
      return makeLeaf(slice, false);
    }
    if (name === 'glob') {
      const pattern = String(input.pattern ?? '').replaceAll('\\', '/');
      const baseName = pattern.split('/').pop() ?? '';
      const hits = Object.keys(VIRTUAL_FILES).filter((p) => {
        if (!pattern || pattern === '**/*' || pattern === '*') return true;
        if (p === pattern) return true;
        if (baseName && !baseName.includes('*') && p.endsWith(baseName)) return true;
        const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**/', '(?:.*/)?').replaceAll('*', '[^/]*')}$`);
        return regex.test(p);
      });
      const outText = hits.join('\n');
      leafCalls.push({ name, chars: outText.length });
      return makeLeaf(outText, false);
    }
    if (name === 'grep') {
      const target = String(input.path ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
      const pattern = String(input.pattern ?? '');
      const outputMode = String(input.output_mode ?? 'content');
      const matchedKey = Object.keys(VIRTUAL_FILES).find((k) => target === k || target.endsWith(`/${k}`) || target.endsWith(k));
      const source = matchedKey ? VIRTUAL_FILES[matchedKey]! : '';
      const regex = new RegExp(pattern, 'i');
      const hits = source ? source.split('\n').map((l, i) => ({ l, n: i + 1 })).filter((x) => regex.test(x.l)) : [];
      const outText = outputMode === 'count'
        ? `${matchedKey ?? target}: ${hits.length}`
        : outputMode === 'files_with_matches'
          ? (hits.length > 0 ? (matchedKey ?? target) : '')
          : hits.map((x) => `${matchedKey ?? target}:${x.n}: ${x.l}`).join('\n');
      leafCalls.push({ name, chars: outText.length });
      return makeLeaf(outText || 'No matches', false);
    }
    leafCalls.push({ name, chars: 0 });
    return makeLeaf('', false);
  };

  const tools = new Proxy<Record<string, (input?: Record<string, unknown>) => Promise<unknown>>>({}, {
    get: (_t, prop) => typeof prop === 'string' ? (input?: Record<string, unknown>) => invokeLeaf(prop, input) : undefined,
  });

  const sandbox = {
    tools,
    read: (input?: Record<string, unknown>) => invokeLeaf('read', input),
    grep: (input?: Record<string, unknown>) => invokeLeaf('grep', input),
    glob: (input?: Record<string, unknown>) => invokeLeaf('glob', input),
    manage_duty: (input?: Record<string, unknown>) => invokeLeaf('manage_duty', input),
    inspect_work: (input?: Record<string, unknown>) => invokeLeaf('inspect_work', input),
    text: (v: unknown) => { outputs.push(typeof v === 'string' ? v : JSON.stringify(v)); },
    store: (k: string, v: unknown) => { if (v === undefined) kv.delete(k); else kv.set(k, v); },
    load: (k: string) => kv.get(k),
    console: { log: (...args: unknown[]) => outputs.push(args.map(String).join(' ')) },
    JSON, Math, Date, Array, Object, Map, Set, RegExp, Number, String, Boolean, Promise, Error, parseInt, parseFloat,
  };

  try {
    const wrapped = `(async () => {\n${code}\n})()`;
    const value = await vm.runInNewContext(wrapped, sandbox, { timeout: 3000 });
    const cellPayload = {
      status: 'completed',
      ...(value !== undefined ? { value } : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
      calls: leafCalls.map((c, idx) => ({ id: idx + 1, name: c.name, chars: c.chars })),
    };
    const serialized = JSON.stringify(cellPayload);
    const valStr = value !== undefined ? JSON.stringify(value) : '';
    const outStr = outputs.length > 0 ? JSON.stringify(outputs) : '';
    const searchable = `${valStr}\n${outStr}`;
    const missingFacts = item.requiredFacts.filter((fact) => !searchable.includes(fact));
    return {
      calledScriptExec: true,
      executedOk: true,
      leafCalls,
      wirePayloadChars: serialized.length,
      valueChars: valStr.length,
      outputsChars: outStr.length,
      usedTextFn: outputs.length > 0,
      usedStore: kv.size > 0,
      factsFound: item.requiredFacts.length - missingFacts.length,
      factsTotal: item.requiredFacts.length,
      missingFacts,
      preview: serialized.slice(0, 600),
    };
  } catch (error) {
    return {
      calledScriptExec: true,
      executedOk: false,
      error: error instanceof Error ? error.message : String(error),
      leafCalls,
      wirePayloadChars: 0,
      valueChars: 0,
      outputsChars: 0,
      usedTextFn: outputs.length > 0,
      usedStore: kv.size > 0,
      factsFound: 0,
      factsTotal: item.requiredFacts.length,
      missingFacts: item.requiredFacts,
      preview: '',
    };
  }
}

async function prepare(): Promise<void> {
  await fs.mkdir(ROOT, { recursive: true });
  const fixture: Fixture = {
    baselineSystem: buildSystem('baseline'),
    candidateSystem: buildSystem('candidate'),
    baselineTools: buildScriptTools('baseline'),
    candidateTools: buildScriptTools('candidate'),
    cases: CASES,
  };
  if (hash(fixture.baselineTools) === hash(fixture.candidateTools)) {
    throw new Error('Baseline and candidate tools are byte-identical.');
  }
  await fs.writeFile(path.join(ROOT, 'fixture.json'), JSON.stringify({ ...fixture, hash: hash(fixture) }, null, 1));
  process.stdout.write(`prepared ${CASES.length} cases x 2 arms (duty=${DUTY_JSON.length}c, logs=${GATEWAY_LOGS.length}c), hash ${hash(fixture).slice(0, 12)}, zero provider calls\n`);
}

async function run(aliases: EvalTarget[], samples: number): Promise<void> {
  const fixture = JSON.parse(await fs.readFile(path.join(ROOT, 'fixture.json'), 'utf8')) as Fixture;
  const arms: Arm[] = ['baseline', 'candidate'];
  const cells = fixture.cases.flatMap((item) =>
    arms.flatMap((arm) =>
      aliases.flatMap((alias) =>
        Array.from({ length: samples }, (_, sample) => ({ item, arm, alias, sample })),
      ),
    ),
  );
  if (cells.length > LIMITS.calls) throw new Error(`Planned ${cells.length} calls exceeds ${LIMITS.calls}.`);
  const out = path.join(ROOT, 'raw');
  await fs.mkdir(out, { recursive: true });
  let tokens = 0;
  let ran = 0;
  // Separate provider queues: run built-in aliases via runWithProviderConcurrency and direct targets in per-provider serial lanes in parallel.
  const runCell = async (cell: typeof cells[number]) => {
    const file = path.join(out, `${cell.item.id}.${cell.arm}.${cell.alias.replace('/', '_')}.${cell.sample}.json`);
    if (await fs.stat(file).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e))) {
      return file;
    }
    if (tokens > LIMITS.totalTokens) throw new Error('Token budget reached; stopping with retained output.');
    const systemPrompt = cell.arm === 'baseline' ? fixture.baselineSystem : fixture.candidateSystem;
    const tools = cell.arm === 'baseline' ? fixture.baselineTools : fixture.candidateTools;
    try {
      const result = await runTargetOneShot(cell.alias, {
        systemPrompt,
        userMessage: cell.item.user,
        tools,
      });
      tokens += (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0);
      ran += 1;
      const observed = await executeCellDeterministically(cell.item, result.toolCalls);
      await fs.writeFile(file, JSON.stringify({
        inputHash: hash({ systemPrompt, tools }),
        text: result.text,
        toolCalls: result.toolCalls,
        observed,
        usage: result.usage,
        durationMs: result.durationMs,
      }, null, 1));
    } catch (error) {
      await fs.writeFile(file, JSON.stringify({
        inputHash: hash({ systemPrompt, tools }),
        error: error instanceof Error ? error.message : String(error),
      }, null, 1));
    }
    return file;
  };

  const builtinCells = cells.filter((c) => !(c.alias in DIRECT_TARGETS));
  const directByProvider = new Map<string, Array<typeof cells[number]>>();
  for (const c of cells) {
    const spec = DIRECT_TARGETS[c.alias];
    if (!spec) continue;
    const bucket = directByProvider.get(spec.providerKey) ?? [];
    bucket.push(c);
    directByProvider.set(spec.providerKey, bucket);
  }
  await Promise.all([
    builtinCells.length > 0
      ? runWithProviderConcurrency(builtinCells.map((cell) => ({ alias: cell.alias as ModelAlias, run: () => runCell(cell) })))
      : Promise.resolve(),
    ...[...directByProvider.values()].map(async (queue) => {
      for (const cell of queue) await runCell(cell);
    }),
  ]);
  process.stdout.write(`ran ${ran}/${cells.length} cells (rest cached), ~${tokens} tokens\n`);
}

async function pack(): Promise<void> {
  const fixture = JSON.parse(await fs.readFile(path.join(ROOT, 'fixture.json'), 'utf8')) as Fixture;
  const raw = path.join(ROOT, 'raw');
  const files = (await fs.readdir(raw)).sort();
  const review: object[] = [];
  const mapping: object[] = [];
  for (const item of fixture.cases) {
    for (const base of files.filter((name) => name.startsWith(`${item.id}.baseline.`))) {
      const cand = base.replace('.baseline.', '.candidate.');
      if (!files.includes(cand)) continue;
      const flip = createHash('sha256').update(base).digest()[0]! % 2 === 1;
      const [x, y] = flip ? [cand, base] : [base, cand];
      const read = async (name: string) => JSON.parse(await fs.readFile(path.join(raw, name), 'utf8')) as object;
      const id = `${item.id}#${review.length}`;
      review.push({ id, kind: item.kind, question: item.question, X: await read(x), Y: await read(y) });
      mapping.push({ id, X: x, Y: y });
    }
  }
  await fs.writeFile(path.join(ROOT, 'raw.blind.json'), JSON.stringify(review, null, 1));
  await fs.writeFile(path.join(ROOT, 'raw.mapping.json'), JSON.stringify(mapping, null, 1));
  process.stdout.write(`packed ${review.length} blind pairs into ${path.join(ROOT, 'raw.blind.json')}\n`);
}

const [command, aliases, samples] = process.argv.slice(2);
if (command === 'prepare') await prepare();
else if (command === 'run' && aliases) await run(aliases.split(',') as EvalTarget[], Number(samples ?? 2));
else if (command === 'pack') await pack();
else throw new Error('Usage: prepare | run <alias,alias> [samples] | pack');
