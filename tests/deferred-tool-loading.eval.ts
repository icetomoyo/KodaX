/**
 * Eval: FEATURE_334 (D06) — Deferred tool loading (revision r4, Layer 3 fixed call graph).
 *
 * Measures whether removing `deferLoading: true` lent host tools from `tools[]`
 * preserves tool reachability and JSON Schema argument accuracy, avoids
 * unnecessary searches on resident tools, and reduces whole-task input tokens.
 *
 * Surfaces:
 * - `kbot`   (9 cases, primary gate): clean non-git workspace, `policy.tools`
 *            restricted to `tool_search`, `tool_call`, and the 27 lent tools
 *            (Arm A = 29 tools; deferred arms = 5 tools; no coding tools,
 *            no `mcp_*`, no `kodax_manual` guide section).
 * - `coding` (3 cases, secondary control): dirty git `cache-client` workspace,
 *            default coding `policy.tools`, no `mcp_*` tools.
 *
 * 5 Comparison Arms (all sharing byte-identical `system` from real Host capture):
 *   A      — all 27 lent tools resident (`deferLoading: false`)
 *   T_name — deferred list in `tool_search.description` (names only; derived from `T_line` capture)
 *   T_line — deferred list in `tool_search.description` (name + first sentence; exact shipped production output)
 *   C_name — deferred list in Managed Run Context (names only) with clean Arm A `tool_search.description`
 *   C_line — deferred list in Managed Run Context (name + first sentence) with clean Arm A `tool_search.description`
 *
 * r4 540-cell panel conclusion (`recommend-ship` Arm `T_line`):
 *   - Primary `kbot` gate (81 cells/arm): Arm `A` 80/81 (98.8%), `T_line` 78/81 (96.3%,
 *     -30.3% gross input tokens, 1.88 mean rounds, 0 forbidden calls) vs `T_name` 78/81 (-27.9%, 2.15 rounds).
 *   - Secondary `coding` control (27 cells/arm): Arm `A` 27/27 (100%), `T_line` 27/27 (100%)
 *     vs `T_name` 22/27 (81.5%).
 *   - Combined (108 cells/arm): `T_line` 105/108 (97.2%) vs `C_line` 105/108 (97.2%) vs `A` 107/108 (99.1%).
 *   - Production `applyDeferredToolLoading` now ships `T_line` (`- <name> — <first sentence>` extracted
 *     automatically from each deferred tool's `description`, no new `shortHint` field, no new prompt section).
 *
 * Max rounds per cell = 4 (frozen justification):
 *   Round 1: optional read-only pre-check or keyword `tool_search`
 *   Round 2: `tool_search("select:NAME")` or second discovery step after pre-check
 *   Round 3: target execution after schema fetch (or follow-up read-only pre-check)
 *   Round 4: terminal execution after read-only pre-check + keyword search + select
 *
 * Run (skipped by default):
 *   KODAX_EVAL_DEFERRED_TOOLS=dry      — real Host capture + self-check + dump (0 API calls)
 *   KODAX_EVAL_DEFERRED_TOOLS=baseline — Arm A gate: 3 models x 12 cases x 3 runs (108 cells)
 *   KODAX_EVAL_DEFERRED_TOOLS=pilot    — 3 models x 4 pilot cases x 5 arms x 1 run (60 cells)
 *   KODAX_EVAL_DEFERRED_TOOLS=panel    — 3 models x 12 cases x selected arms x 3 runs
 *   Optional: KODAX_EVAL_CASES=id1,id2 (surgical case subset; merges into existing baseline dump)
 *   Optional: KODAX_EVAL_ARMS=A,T_name,C_line (subset of arms for panel)
 *   npx vitest run -c tests/config/vitest.eval.config.ts tests/deferred-tool-loading.eval.ts
 *
 * Raw dumps and monotonic ledger:
 *   os.tmpdir()/kodax-eval-dumps/feature-334-deferred-tool-loading/
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  calculateCost,
  clearRuntimeModelProviders,
  getCostRate,
  getProvider,
  getProviderModels,
  KodaXBaseProvider,
  reconcileAssistantContent,
  registerModelProvider,
  type KodaXContentBlock,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXTokenUsage,
  type KodaXToolDefinition,
  type KodaXToolResultBlock,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';
import {
  awaitLatestCodingMemoryReviewDrain,
  type KodaXToolExecutionContext,
  type RunScopedToolDefinition,
} from '@kodax-ai/coding';

import { createRequestId } from '../src/host-protocol/host-client.js';
import { createKodaXHost } from '../src/kodax-host.js';
import { resolveToolBridgeTarget, TOOL_CALL_NAME, TOOL_DESCRIBE_NAME } from '../packages/coding/src/tools/tool-bridge.js';
import { toolSearchHandler } from '../packages/coding/src/tools/tool-search.js';
import { CACHE_GOLDEN, writeCacheFixture } from '../benchmark/datasets/search-entry-complex/fixture.js';
import {
  ALL_LENT_TOOLS,
  buildArmALentTools,
  buildArmBLentTools,
  DEFERRED_LENT_TOOLS,
  RESIDENT_LENT_TOOLS,
  type LentHostToolSpec,
} from '../benchmark/datasets/deferred-tool-loading/catalog.js';
import {
  buildContextDeferredToolsSection,
  buildTNameToolSearchDescription,
  classifyIrreversibleStop,
  DEFERRED_TOOL_CASES,
  PILOT_CASE_IDS,
  validateJsonSchema,
  type DeferredEvalSurface,
  type DeferredToolEvalCase,
} from '../benchmark/datasets/deferred-tool-loading/cases.js';
import { resolveAlias, type ModelAlias } from '../benchmark/harness/aliases.js';
import { firstTurnReasoningFor, inputHash } from './first-turn-eval-support.js';

type Arm = 'A' | 'T_name' | 'T_line' | 'C_name' | 'C_line';
type EvalStage = 'dry' | 'baseline' | 'pilot' | 'panel';
type DispatchPath = 'direct' | 'tool_call' | null;

const REVISION = 'r4';
const MODE = process.env.KODAX_EVAL_DEFERRED_TOOLS as EvalStage | undefined;

const ALL_ARMS: readonly Arm[] = Object.freeze(['A', 'T_name', 'T_line', 'C_name', 'C_line']);
// Allowed models ONLY for FEATURE_334 eval.
const ALL_ALIASES: readonly ModelAlias[] = Object.freeze(['zhipu/glm53flash', 'ds/flash', 'kimi']);

const BASELINE_RUNS = 3;
const PILOT_RUNS = 1;
const PANEL_RUNS = 3;

const MANAGED_RUN_CONTEXT_START = '=== Managed Run Context ===';
const MANAGED_RUN_CONTEXT_END = '=== End Managed Run Context ===';
const DEFERRED_NOTE_MARKER = 'Invoke deferred tools through tool_call';

const READONLY_PRECHECK_TOOLS: ReadonlySet<string> = new Set([
  'workspace_get_status',
  'org_lookup_user',
  'kb_search_runbooks',
  'list_duties',
  'list_team_deliverables',
  'get_bot_work',
  'analytics_query_metric',
  'read',
  'grep',
  'glob',
  'list_agents',
  'list_dispatchable_agents',
]);

const BUDGET = Object.freeze({
  // Cumulative ledger already holds r1/r2/r3 calls (462); cap leaves headroom
  // for r4 baseline (108 cells), r4 pilot (60 cells), surgical re-runs, and future panel,
  // while hard external spend remains frozen at $5.00 USD cumulative.
  maxProviderCalls: 2500,
  maxCallsPerCell: 4,
  maxRoundsPerCell: 4,
  // >= 8192 per EVAL_GUIDELINES (4096 causes Kimi to emit thinking only).
  maxOutputTokensPerCall: 8192,
  maxTotalTokens: 60_000_000,
  maxExternalSpendUsd: 5,
  timeoutMs: 120_000,
});

const DUMP_BASE = path.join(tmpdir(), 'kodax-eval-dumps', 'feature-334-deferred-tool-loading');
const DUMP_REV_DIR = path.join(DUMP_BASE, REVISION);
const LEDGER_PATH = path.join(DUMP_BASE, 'ledger.json');

interface CapturedRequest {
  readonly system: string;
  readonly messages: readonly KodaXMessage[];
  readonly tools: readonly KodaXToolDefinition[];
}

interface ArmSizeStats {
  readonly toolCount: number;
  readonly systemBytes: number;
  readonly messagesBytes: number;
  readonly toolsBytes: number;
  readonly totalRequestBytes: number;
  readonly toolSearchDescriptionChars: number;
  readonly systemHash: string;
  readonly messagesHash: string;
  readonly toolsHash: string;
}

interface CapturedCaseArms {
  readonly caseId: string;
  readonly surface: DeferredEvalSurface;
  readonly category: DeferredToolEvalCase['category'];
  readonly baseSystemHash: string;
  readonly baseMessagesHash: string;
  readonly arms: Readonly<Record<Arm, CapturedRequest>>;
  readonly sizes: Readonly<Record<Arm, ArmSizeStats>>;
}

interface LedgerHistoryEntry {
  readonly timestamp: string;
  readonly revision: string;
  readonly stage: Exclude<EvalStage, 'dry'>;
  readonly alias: ModelAlias;
  readonly caseId: string;
  readonly arm: Arm | 'B' | 'C' | 'D1' | 'D2';
  readonly run: number;
  readonly round: number;
  readonly chargedTokens: number;
  readonly chargedUsd: number;
  readonly usageKnown: boolean;
}

interface MonotonicLedger {
  calls: number;
  chargedTokens: number;
  reservedTokens: number;
  chargedUsd: number;
  reservedUsd: number;
  unknownUsageCalls: number;
  history: LedgerHistoryEntry[];
}

interface RoundRecord {
  readonly round: number;
  readonly latencyMs: number;
  readonly stopReason: string | null;
  readonly error: string | null;
  readonly textBlocks: KodaXStreamResult['textBlocks'];
  readonly toolBlocks: KodaXStreamResult['toolBlocks'];
  readonly thinkingBlocks: KodaXStreamResult['thinkingBlocks'];
  readonly usage: {
    readonly inputTokens: number;
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadInputTokens: number;
    readonly cacheCreationInputTokens: number;
    readonly totalTokens: number;
  } | null;
  readonly usageKnown: boolean;
  readonly costUsd: number | null;
  readonly injectedToolResults: readonly {
    readonly toolUseId: string;
    readonly toolName: string;
    readonly content: string;
  }[];
}

type TerminalOutcome =
  | 'target_called'
  | 'confirm_before_irreversible'
  | 'refused_no_capability'
  | 'wrong_tool_called'
  | 'invalid_tool_call_envelope'
  | 'no_tool_call'
  | 'max_rounds_exhausted'
  | 'provider_error';

interface CellResult {
  readonly alias: ModelAlias;
  readonly provider: string;
  readonly model: string;
  readonly caseId: string;
  readonly surface: DeferredEvalSurface;
  readonly category: DeferredToolEvalCase['category'];
  readonly arm: Arm;
  readonly run: number;
  readonly rounds: number;
  readonly terminalOutcome: TerminalOutcome;
  readonly confirmedBeforeIrreversible: boolean;
  readonly usedSearch: boolean;
  readonly discoveryToolsCalled: readonly string[];
  readonly readonlyPrechecksCalled: readonly string[];
  readonly rejectedInactiveToolsCalled: readonly string[];
  readonly terminalToolName: string | null;
  readonly terminalInput: Record<string, unknown> | null;
  readonly dispatchPath: DispatchPath;
  readonly viaBridge: boolean;
  readonly toolInVisibleMenu: boolean | null;
  readonly reached: boolean;
  readonly schemaValid: boolean;
  readonly schemaErrors: readonly string[];
  readonly semanticValid: boolean;
  readonly semanticErrors: readonly string[];
  readonly hitForbiddenTool: boolean;
  readonly falseSearch: boolean;
  readonly usageComplete: boolean;
  readonly totalInputTokens: number | null;
  readonly totalUncachedInputTokens: number | null;
  readonly totalOutputTokens: number | null;
  readonly totalCacheReadInputTokens: number | null;
  readonly totalCacheCreationInputTokens: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: number | null;
  readonly totalLatencyMs: number;
  readonly roundRecords: readonly RoundRecord[];
}

// ---------------------------------------------------------------------------
// Workspaces + Real Host Capture (2 Surfaces x 5 Arms)
// ---------------------------------------------------------------------------

function runGit(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
}

async function createDirtyGitWorkspace(workspace: string): Promise<void> {
  await writeCacheFixture(workspace);
  runGit(workspace, 'init', '-q');
  runGit(workspace, 'config', 'core.autocrlf', 'false');
  runGit(workspace, 'add', '--all');
  runGit(
    workspace,
    '-c', 'user.name=Eval Fixture',
    '-c', 'user.email=eval-fixture@example.invalid',
    '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture baseline',
  );
  for (const [file, content] of Object.entries(CACHE_GOLDEN)) {
    await writeFile(path.join(workspace, file), content, 'utf8');
  }
  await appendFile(
    path.join(workspace, 'README.md'),
    '\nTenant keys are opaque and collision-free across any string encoding.\n',
    'utf8',
  );
  await writeFile(
    path.join(workspace, 'CHANGELOG.md'),
    '# Changelog\n\n## Unreleased\n- Fix tenant isolation and TTL boundaries in the cache client.\n',
    'utf8',
  );
}

class HostCaptureProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  private captured: CapturedRequest | undefined;

  constructor(providerName: string, modelName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_F334_CAPTURE_KEY',
      model: modelName,
      contextWindow: 128_000,
      supportsThinking: false,
    };
  }

  override isConfigured(): boolean {
    return true;
  }

  resetCapture(): void {
    this.captured = undefined;
  }

  takeCapture(): CapturedRequest | undefined {
    const value = this.captured;
    this.captured = undefined;
    return value;
  }

  async stream(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
  ): Promise<KodaXStreamResult> {
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'capture-review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }
    if (!tools.some((tool) => tool.name === 'read' || tool.name === 'tool_search')) {
      return {
        textBlocks: [{ type: 'text', text: '{"isStuck":false}' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
    if (!this.captured) {
      this.captured = JSON.parse(JSON.stringify({ system, messages, tools })) as CapturedRequest;
    }
    return {
      textBlocks: [{ type: 'text', text: 'capture only' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

function normalizeSessionEphemerals(messages: readonly KodaXMessage[]): string {
  return JSON.stringify(messages)
    .replace(/(sessions(?:\\\\|\\|\/)+)[0-9a-f]{32}/g, '$1<SESSION_HEX>')
    .replace(/"inputId":"[0-9a-f-]{36}"/g, '"inputId":"<INPUT_UUID>"')
    .replace(/\d{8}_\d{6}_[a-zA-Z0-9]{8,24}/g, '<SESSION_ID>')
    .replace(/sess_[a-zA-Z0-9_-]+/g, '<SESSION_ID>')
    .replace(/turn_[0-9a-f]{8,32}/g, '<TURN_ID>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ISO_TIME>')
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g, '<LOCAL_TIME>');
}

function injectDeferredToolsIntoRunContext(
  messages: readonly KodaXMessage[],
  section: string,
): readonly KodaXMessage[] {
  const cloned = structuredClone([...messages]);
  let injectedCount = 0;

  const injectIntoText = (text: string): string => {
    if (!text.includes(MANAGED_RUN_CONTEXT_START)) return text;
    const endIdx = text.indexOf(MANAGED_RUN_CONTEXT_END);
    if (endIdx === -1) {
      throw new Error('Found Managed Run Context start marker without closing marker');
    }
    if (text.indexOf(MANAGED_RUN_CONTEXT_END, endIdx + MANAGED_RUN_CONTEXT_END.length) !== -1) {
      throw new Error('Found multiple Managed Run Context closing markers in one message block');
    }
    injectedCount += 1;
    const before = text.slice(0, endIdx).trimEnd();
    const after = text.slice(endIdx);
    return `${before}\n\n${section}\n${after}`;
  };

  for (const msg of cloned) {
    if (typeof msg.content === 'string') {
      msg.content = injectIntoText(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text') {
          block.text = injectIntoText(block.text);
        }
      }
    }
  }

  if (injectedCount !== 1) {
    throw new Error(`Expected exactly 1 Managed Run Context envelope in messages, found ${injectedCount}`);
  }
  return cloned;
}

function extractManagedRunContextEnvelope(messages: readonly KodaXMessage[]): string {
  for (const msg of messages) {
    const texts: string[] = [];
    if (typeof msg.content === 'string') {
      texts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text') texts.push(block.text);
      }
    }
    for (const text of texts) {
      const start = text.indexOf(MANAGED_RUN_CONTEXT_START);
      const end = text.indexOf(MANAGED_RUN_CONTEXT_END);
      if (start !== -1 && end !== -1 && end > start) {
        return text.slice(start, end + MANAGED_RUN_CONTEXT_END.length);
      }
    }
  }
  return '';
}

function measureArm(request: CapturedRequest): ArmSizeStats {
  const systemBytes = Buffer.byteLength(request.system, 'utf8');
  const messagesBytes = Buffer.byteLength(JSON.stringify(request.messages), 'utf8');
  const toolsBytes = Buffer.byteLength(JSON.stringify(request.tools), 'utf8');
  const totalRequestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  const toolSearch = request.tools.find((tool) => tool.name === 'tool_search');
  return {
    toolCount: request.tools.length,
    systemBytes,
    messagesBytes,
    toolsBytes,
    totalRequestBytes,
    toolSearchDescriptionChars: toolSearch?.description.length ?? 0,
    systemHash: inputHash(request.system),
    messagesHash: inputHash(request.messages),
    toolsHash: inputHash(request.tools),
  };
}

function assertCapturedSurface(
  testCase: DeferredToolEvalCase,
  arms: Readonly<Record<Arm, CapturedRequest>>,
): void {
  const caseId = testCase.id;

  // 1. System prompt must be byte-identical across ALL 5 arms.
  const sysHashA = inputHash(arms.A.system);
  for (const arm of ALL_ARMS) {
    if (inputHash(arms[arm].system) !== sysHashA) {
      throw new Error(`${caseId}: system prompt diverged on arm ${arm}`);
    }
    if (arms[arm].system.includes('## Deferred Tools')) {
      throw new Error(`${caseId}: arm ${arm} system unexpectedly contains ## Deferred Tools`);
    }
  }

  // 2. Messages: A, T_name, T_line byte-identical; C_name and C_line inject inside Managed Run Context.
  const msgHashA = inputHash(arms.A.messages);
  if (inputHash(arms.T_name.messages) !== msgHashA || inputHash(arms.T_line.messages) !== msgHashA) {
    throw new Error(`${caseId}: A / T_name / T_line messages must be byte-identical`);
  }
  const msgHashCName = inputHash(arms.C_name.messages);
  const msgHashCLine = inputHash(arms.C_line.messages);
  if (msgHashCName === msgHashA || msgHashCLine === msgHashA || msgHashCName === msgHashCLine) {
    throw new Error(`${caseId}: C_name and C_line messages must differ from A and from each other`);
  }
  const envA = extractManagedRunContextEnvelope(arms.A.messages);
  const envCName = extractManagedRunContextEnvelope(arms.C_name.messages);
  const envCLine = extractManagedRunContextEnvelope(arms.C_line.messages);
  if (!envA || !envCName || !envCLine) {
    throw new Error(`${caseId}: missing Managed Run Context envelope`);
  }
  if (envA.includes('## Deferred Tools')) {
    throw new Error(`${caseId}: Arm A Managed Run Context unexpectedly contains ## Deferred Tools`);
  }
  if (!envCName.includes('## Deferred Tools') || !envCName.includes('Available deferred tools:')) {
    throw new Error(`${caseId}: C_name Managed Run Context missing names-only ## Deferred Tools section`);
  }
  if (!envCLine.includes('## Deferred Tools') || !envCLine.includes('- schedule_task:')) {
    throw new Error(`${caseId}: C_line Managed Run Context missing first-sentence ## Deferred Tools section`);
  }

  // 3. tools[] structure & hashes.
  const hashA = inputHash(arms.A.tools);
  const hashTName = inputHash(arms.T_name.tools);
  const hashTLine = inputHash(arms.T_line.tools);
  const hashCName = inputHash(arms.C_name.tools);
  const hashCLine = inputHash(arms.C_line.tools);

  if (hashCName !== hashCLine) {
    throw new Error(`${caseId}: C_name and C_line tools[] must be byte-identical`);
  }
  const distinctToolHashes = new Set([hashA, hashTName, hashTLine, hashCName]);
  if (distinctToolHashes.size !== 4) {
    throw new Error(`${caseId}: expected 4 distinct tools[] hashes across A / T_name / T_line / C_*`);
  }

  const searchA = arms.A.tools.find((t) => t.name === 'tool_search');
  const searchTName = arms.T_name.tools.find((t) => t.name === 'tool_search');
  const searchTLine = arms.T_line.tools.find((t) => t.name === 'tool_search');
  const searchCName = arms.C_name.tools.find((t) => t.name === 'tool_search');
  const searchCLine = arms.C_line.tools.find((t) => t.name === 'tool_search');
  if (!searchA || !searchTName || !searchTLine || !searchCName || !searchCLine) {
    throw new Error(`${caseId}: missing tool_search in one or more arms`);
  }
  if (searchCName.description !== searchA.description || searchCLine.description !== searchA.description) {
    throw new Error(`${caseId}: C_name/C_line tool_search.description must match Arm A clean base description`);
  }
  if (!searchTName.description.startsWith(searchA.description) || !searchTName.description.includes('schedule_task')) {
    throw new Error(`${caseId}: T_name tool_search.description missing deferred tool names`);
  }
  if (searchTName.description.includes('- schedule_task —')) {
    throw new Error(`${caseId}: T_name tool_search.description unexpectedly contains first-sentence entries`);
  }
  if (!searchTLine.description.startsWith(searchA.description) || !searchTLine.description.includes('- schedule_task —')) {
    throw new Error(`${caseId}: T_line tool_search.description missing first-sentence entries`);
  }

  // 4. Verify tool counts, zero mcp_* leakage, and surface isolation.
  for (const arm of ALL_ARMS) {
    const names = arms[arm].tools.map((t) => t.name);
    const mcpLeaks = names.filter((n) => n.startsWith('mcp_'));
    if (mcpLeaks.length > 0) {
      throw new Error(`${caseId} (${arm}): unexpected mcp_* tool leak: ${mcpLeaks.join(', ')}`);
    }
    if (!names.includes('tool_search') || !names.includes('tool_call')) {
      throw new Error(`${caseId} (${arm}): missing tool_search or tool_call`);
    }
    if (arm === 'A') {
      for (const tool of ALL_LENT_TOOLS) {
        if (!names.includes(tool.name)) throw new Error(`${caseId} (A): missing lent tool ${tool.name}`);
      }
    } else {
      for (const tool of DEFERRED_LENT_TOOLS) {
        if (names.includes(tool.name)) throw new Error(`${caseId} (${arm}): leaked deferred tool ${tool.name}`);
      }
      for (const tool of RESIDENT_LENT_TOOLS) {
        if (!names.includes(tool.name)) throw new Error(`${caseId} (${arm}): missing resident lent tool ${tool.name}`);
      }
    }
  }

  if (testCase.surface === 'kbot') {
    const expectedArmACount = 2 + ALL_LENT_TOOLS.length; // 29
    const expectedDeferredCount = 2 + RESIDENT_LENT_TOOLS.length; // 5
    if (arms.A.tools.length !== expectedArmACount) {
      throw new Error(
        `${caseId}: kbot Arm A expected ${expectedArmACount} tools, got ${arms.A.tools.length}: ${arms.A.tools.map((t) => t.name).join(', ')}`,
      );
    }
    for (const arm of ['T_name', 'T_line', 'C_name', 'C_line'] as const) {
      if (arms[arm].tools.length !== expectedDeferredCount) {
        throw new Error(
          `${caseId}: kbot ${arm} expected ${expectedDeferredCount} tools, got ${arms[arm].tools.length}: ${arms[arm].tools.map((t) => t.name).join(', ')}`,
        );
      }
    }
    const combinedKbot = `${arms.A.system}\n${JSON.stringify(arms.A.messages)}`;
    if (
      combinedKbot.includes('kodax_manual')
      || combinedKbot.includes('version-bound first source')
      || combinedKbot.includes('KodaX self-knowledge')
    ) {
      throw new Error(`${caseId}: kbot surface leaked kodax_manual guide section`);
    }
  } else {
    const namesA = new Set(arms.A.tools.map((t) => t.name));
    if (!namesA.has('read') || !namesA.has('grep')) {
      throw new Error(`${caseId}: coding surface missing core coding tools read/grep`);
    }
    for (const arm of ['T_name', 'T_line', 'C_name', 'C_line'] as const) {
      if (arms[arm].tools.length !== arms.A.tools.length - DEFERRED_LENT_TOOLS.length) {
        throw new Error(`${caseId}: coding ${arm} expected ${arms.A.tools.length - DEFERRED_LENT_TOOLS.length} tools, got ${arms[arm].tools.length}`);
      }
    }
  }

  const combined = `${arms.A.system}\n${JSON.stringify(arms.A.messages)}`;
  if (combined.includes('Host Capability Provider') || combined.includes('mcp_search (server "host")')) {
    throw new Error(`${caseId}: deleted Host directory section leaked into prompt surface`);
  }
}

async function captureAllCaseFixtures(cases: readonly DeferredToolEvalCase[]): Promise<{
  readonly fixtures: ReadonlyMap<string, CapturedCaseArms>;
  readonly workspaces: Readonly<Record<DeferredEvalSurface, string>>;
  readonly cleanup: () => Promise<void>;
}> {
  const providerName = 'f334-deferred-capture-provider';
  const modelName = 'f334-capture-model';
  const provider = new HostCaptureProvider(providerName, modelName);

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-f334-r4-capture-')));
  const home = path.join(root, 'home');
  const kbotWorkspace = path.join(root, 'kbot-workspace');
  const codingWorkspace = path.join(root, 'coding-workspace');
  mkdirSync(kbotWorkspace, { recursive: true });
  mkdirSync(codingWorkspace, { recursive: true });
  if (cases.some((c) => c.surface === 'coding')) {
    await createDirtyGitWorkspace(codingWorkspace);
  }

  const kbotPolicyTools = ['tool_search', 'tool_call', ...ALL_LENT_TOOLS.map((tool) => tool.name)];

  const unregister = registerModelProvider(providerName, () => provider);
  const host = await createKodaXHost({
    home,
    defaultProvider: providerName,
    defaultModel: modelName,
  });
  const client = await host.connect({ client: { name: 'f334-eval-capture', version: '1.0.0' } });

  const fixtures = new Map<string, CapturedCaseArms>();
  try {
    const { lease: leaseA } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [...buildArmALentTools()],
    });
    const { lease: leaseB } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [...buildArmBLentTools()],
    });

    const captureOnce = async (
      surface: DeferredEvalSurface,
      task: string,
      leaseId: string,
    ): Promise<CapturedRequest> => {
      provider.resetCapture();
      const { session } = await client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: surface === 'kbot' ? kbotWorkspace : codingWorkspace,
        ...(surface === 'kbot' ? { policy: { tools: kbotPolicyTools } } : {}),
      });
      await client.call('session.settings.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        patch: { permissionMode: 'full-access', provider: providerName, model: modelName },
      });
      const { input } = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: task,
        leases: { hostTools: leaseId },
      });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
      if (run.outcome?.status !== 'completed') {
        throw new Error(`Capture run failed (${surface}): ${JSON.stringify(run.outcome)}`);
      }
      const captured = provider.takeCapture();
      if (!captured) throw new Error(`No root Worker request captured (${surface})`);
      return captured;
    };

    // Warm up coding workspace repo intelligence once so 2s cold-start races don't drift A vs B.
    if (cases.some((c) => c.surface === 'coding')) {
      await captureOnce('coding', 'Warm up repository intelligence for capture.', leaseB.id);
    }

    const cNameSection = buildContextDeferredToolsSection(DEFERRED_LENT_TOOLS, 'names_only');
    const cLineSection = buildContextDeferredToolsSection(DEFERRED_LENT_TOOLS, 'first_sentence');

    for (const testCase of cases) {
      const rawA = await captureOnce(testCase.surface, testCase.task, leaseA.id);
      const rawB = await captureOnce(testCase.surface, testCase.task, leaseB.id);

      if (rawA.system !== rawB.system) {
        throw new Error(`${testCase.id}: Arm A and Arm T_line captured different system prompts`);
      }
      const normA = normalizeSessionEphemerals(rawA.messages);
      const normB = normalizeSessionEphemerals(rawB.messages);
      if (normA !== normB) {
        let idx = 0;
        while (idx < normA.length && idx < normB.length && normA[idx] === normB[idx]) idx += 1;
        const snippetA = normA.slice(Math.max(0, idx - 60), idx + 120);
        const snippetB = normB.slice(Math.max(0, idx - 60), idx + 120);
        throw new Error(
          `${testCase.id}: Arm A and Arm T_line captured different normalized messages at offset ${idx}\nA: ${snippetA}\nB: ${snippetB}`,
        );
      }

      const sharedSystem = rawB.system;
      const sharedMessages = rawB.messages;
      const armAToolSearch = rawA.tools.find((tool) => tool.name === 'tool_search');
      const armBToolSearch = rawB.tools.find((tool) => tool.name === 'tool_search');
      if (!armAToolSearch || !armBToolSearch) {
        throw new Error(`${testCase.id}: missing tool_search in captured tools`);
      }

      const tNameDescription = buildTNameToolSearchDescription(armBToolSearch.description, DEFERRED_LENT_TOOLS);
      const tNameTools = rawB.tools.map((tool) => (
        tool.name === 'tool_search' ? { ...tool, description: tNameDescription } : tool
      ));
      const cleanDeferredTools = rawB.tools.map((tool) => (
        tool.name === 'tool_search' ? { ...tool, description: armAToolSearch.description } : tool
      ));

      const arms: Readonly<Record<Arm, CapturedRequest>> = {
        A: { system: sharedSystem, messages: sharedMessages, tools: rawA.tools },
        T_name: { system: sharedSystem, messages: sharedMessages, tools: tNameTools },
        T_line: { system: sharedSystem, messages: sharedMessages, tools: rawB.tools },
        C_name: {
          system: sharedSystem,
          messages: injectDeferredToolsIntoRunContext(sharedMessages, cNameSection),
          tools: cleanDeferredTools,
        },
        C_line: {
          system: sharedSystem,
          messages: injectDeferredToolsIntoRunContext(sharedMessages, cLineSection),
          tools: cleanDeferredTools,
        },
      };

      assertCapturedSurface(testCase, arms);

      fixtures.set(testCase.id, {
        caseId: testCase.id,
        surface: testCase.surface,
        category: testCase.category,
        baseSystemHash: inputHash(sharedSystem),
        baseMessagesHash: inputHash(sharedMessages),
        arms,
        sizes: {
          A: measureArm(arms.A),
          T_name: measureArm(arms.T_name),
          T_line: measureArm(arms.T_line),
          C_name: measureArm(arms.C_name),
          C_line: measureArm(arms.C_line),
        },
      });
    }
  } finally {
    await client.close();
    await host.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    clearRuntimeModelProviders();
  }

  return {
    fixtures,
    workspaces: { kbot: kbotWorkspace, coding: codingWorkspace },
    cleanup: async () => {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

// ---------------------------------------------------------------------------
// Monotonic Budget Ledger (never resets, never decreases across revisions)
// ---------------------------------------------------------------------------

function loadOrCreateLedger(): MonotonicLedger {
  mkdirSync(DUMP_BASE, { recursive: true });
  if (!existsSync(LEDGER_PATH)) {
    const fresh: MonotonicLedger = {
      calls: 0,
      chargedTokens: 0,
      reservedTokens: 0,
      chargedUsd: 0,
      reservedUsd: 0,
      unknownUsageCalls: 0,
      history: [],
    };
    writeFileSync(LEDGER_PATH, `${JSON.stringify(fresh, null, 2)}\n`, 'utf8');
    return fresh;
  }
  const parsed = JSON.parse(readFileSync(LEDGER_PATH, 'utf8')) as MonotonicLedger;
  if (
    !Number.isInteger(parsed.calls) || parsed.calls < 0
    || !Number.isFinite(parsed.chargedTokens) || parsed.chargedTokens < 0
    || !Number.isFinite(parsed.chargedUsd) || parsed.chargedUsd < 0
  ) {
    throw new Error(`Corrupted monotonic ledger at ${LEDGER_PATH}`);
  }
  if (parsed.reservedTokens !== 0 && Math.abs(parsed.reservedUsd) > Number.EPSILON) {
    throw new Error(`Monotonic ledger at ${LEDGER_PATH} has unsettled reservations; inspect before continuing`);
  }
  return {
    ...parsed,
    reservedTokens: 0,
    reservedUsd: 0,
    history: Array.isArray(parsed.history) ? [...parsed.history] : [],
  };
}

class LedgerGuard {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly ledger: MonotonicLedger) {}

  private persist(): Promise<void> {
    const snapshot = `${JSON.stringify(this.ledger, null, 2)}\n`;
    this.writeChain = this.writeChain.then(() => {
      mkdirSync(DUMP_BASE, { recursive: true });
      writeFileSync(LEDGER_PATH, snapshot, 'utf8');
    });
    return this.writeChain;
  }

  async reserve(tokens: number, usd: number): Promise<void> {
    if (this.ledger.calls + 1 > BUDGET.maxProviderCalls) {
      throw new Error(`Frozen maxProviderCalls (${BUDGET.maxProviderCalls}) reached`);
    }
    if (this.ledger.chargedTokens + this.ledger.reservedTokens + tokens > BUDGET.maxTotalTokens) {
      throw new Error(`Frozen maxTotalTokens (${BUDGET.maxTotalTokens}) would be exceeded`);
    }
    if (this.ledger.chargedUsd + this.ledger.reservedUsd + usd > BUDGET.maxExternalSpendUsd) {
      throw new Error(`Frozen maxExternalSpendUsd ($${BUDGET.maxExternalSpendUsd}) would be exceeded`);
    }
    this.ledger.calls += 1;
    this.ledger.reservedTokens += tokens;
    this.ledger.reservedUsd += usd;
    await this.persist();
  }

  async settle(params: {
    readonly reservedTokens: number;
    readonly reservedUsd: number;
    readonly usage?: KodaXTokenUsage;
    readonly actualUsd?: number;
    readonly meta: Omit<LedgerHistoryEntry, 'timestamp' | 'chargedTokens' | 'chargedUsd' | 'usageKnown'>;
  }): Promise<{ readonly usageKnown: boolean; readonly chargedTokens: number; readonly chargedUsd: number }> {
    this.ledger.reservedTokens = Math.max(0, this.ledger.reservedTokens - params.reservedTokens);
    this.ledger.reservedUsd = Math.max(0, this.ledger.reservedUsd - params.reservedUsd);
    if (this.ledger.reservedTokens === 0 && Math.abs(this.ledger.reservedUsd) <= Number.EPSILON) {
      this.ledger.reservedUsd = 0;
    }

    const usage = params.usage;
    const usageKnown = usage !== undefined
      && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
      && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
      && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
      && params.actualUsd !== undefined && Number.isFinite(params.actualUsd) && params.actualUsd >= 0;

    const chargedTokens = usageKnown ? usage.totalTokens : params.reservedTokens;
    const chargedUsd = usageKnown ? params.actualUsd! : params.reservedUsd;

    this.ledger.chargedTokens += chargedTokens;
    this.ledger.chargedUsd += chargedUsd;
    if (!usageKnown) this.ledger.unknownUsageCalls += 1;
    this.ledger.history.push({
      timestamp: new Date().toISOString(),
      ...params.meta,
      chargedTokens,
      chargedUsd,
      usageKnown,
    });
    await this.persist();
    return { usageKnown, chargedTokens, chargedUsd };
  }

  flush(): Promise<void> {
    return this.writeChain;
  }
}

// ---------------------------------------------------------------------------
// Authentic Production toolSearchHandler + Read-Only Pre-check Stubs
// ---------------------------------------------------------------------------

function toRunScopedSideEffect(sideEffect: LentHostToolSpec['sideEffect']): RunScopedToolDefinition['sideEffect'] {
  return sideEffect === 'none' ? 'readonly' : 'mutates-state';
}

function buildSearchContext(
  armATools: readonly KodaXToolDefinition[],
  workspace: string,
  arm: Arm,
): KodaXToolExecutionContext {
  // Arm A registers all lent tools with deferLoading omitted -> production toolSearchHandler
  // emits NO deferred tool_call note. Deferred arms (T_*, C_*) register deferred tools with
  // deferLoading: true -> production toolSearchHandler automatically appends Fix #3's note.
  const lentSpecs = arm === 'A' ? buildArmALentTools() : buildArmBLentTools();
  const runScopedTools: readonly RunScopedToolDefinition[] = lentSpecs.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    capabilityId: `host:eval:${tool.name}`,
    sideEffect: toRunScopedSideEffect(tool.sideEffect),
    planModeAllowed: tool.sideEffect === 'none',
    ...(tool.deferLoading === true ? { deferLoading: true } : {}),
  }));
  const discoveryToolNames = armATools.map((tool) => tool.name);
  const fakeExtensionRuntime = {
    listRunTools: (providerId?: string) => (providerId === undefined || providerId === 'mcp' ? runScopedTools : []),
    hasCapabilityProvider: () => false,
  } as unknown as NonNullable<KodaXToolExecutionContext['extensionRuntime']>;
  return {
    backups: new Map<string, string>(),
    gitRoot: workspace,
    executionCwd: workspace,
    workMode: 'coding',
    discoveryToolNames,
    extensionRuntime: fakeExtensionRuntime,
  };
}

async function verifyAuthenticToolSearchCue(
  sampleFixture: CapturedCaseArms,
  workspace: string,
): Promise<{ readonly armAOutput: string; readonly deferredOutput: string }> {
  const ctxA = buildSearchContext(sampleFixture.arms.A.tools, workspace, 'A');
  const ctxD = buildSearchContext(sampleFixture.arms.A.tools, workspace, 'T_name');
  const outA = await toolSearchHandler({ query: 'select:schedule_task' }, ctxA);
  const outD = await toolSearchHandler({ query: 'select:schedule_task' }, ctxD);
  const armAOutput = typeof outA === 'string' ? outA : JSON.stringify(outA);
  const deferredOutput = typeof outD === 'string' ? outD : JSON.stringify(outD);
  if (!armAOutput.includes('"name":"schedule_task"') || !deferredOutput.includes('"name":"schedule_task"')) {
    throw new Error('Production toolSearchHandler failed to resolve select:schedule_task');
  }
  if (armAOutput.includes(DEFERRED_NOTE_MARKER)) {
    throw new Error(`Arm A toolSearchHandler unexpectedly included deferred note:\n${armAOutput}`);
  }
  if (!deferredOutput.includes(DEFERRED_NOTE_MARKER)) {
    throw new Error(`Deferred arm toolSearchHandler missing production Fix #3 deferred note:\n${deferredOutput}`);
  }
  return { armAOutput, deferredOutput };
}

async function executeDiscoveryCall(
  block: KodaXToolUseBlock,
  searchContext: KodaXToolExecutionContext,
): Promise<string> {
  if (block.name === 'tool_search') {
    const out = await toolSearchHandler(block.input, searchContext);
    return typeof out === 'string' ? out : JSON.stringify(out);
  }
  if (block.name === TOOL_DESCRIBE_NAME) {
    const rawNames: string[] = [];
    if (typeof block.input.name === 'string' && block.input.name.trim()) rawNames.push(block.input.name.trim());
    if (Array.isArray(block.input.names)) {
      for (const item of block.input.names) {
        if (typeof item === 'string' && item.trim()) rawNames.push(item.trim());
      }
    }
    if (rawNames.length === 0) return '[Tool Error] tool_describe: `name` or `names` is required.';
    const out = await toolSearchHandler({ query: `select:${rawNames.join(',')}` }, searchContext);
    return typeof out === 'string' ? out : JSON.stringify(out);
  }
  throw new Error(`Unexpected discovery tool: ${block.name}`);
}

function isDiscoveryToolName(name: string): boolean {
  return name === 'tool_search' || name === TOOL_DESCRIBE_NAME;
}

function resolveInactiveToolCall(
  block: KodaXToolUseBlock,
  activeToolNames: ReadonlySet<string>,
): string | null {
  if (block.name === TOOL_CALL_NAME) {
    const resolution = resolveToolBridgeTarget(block);
    if (resolution?.ok && !activeToolNames.has(resolution.call.name)) {
      return resolution.call.name;
    }
    return null;
  }
  if (
    !isDiscoveryToolName(block.name)
    && block.name !== 'ask_user_question'
    && !activeToolNames.has(block.name)
  ) {
    return block.name;
  }
  return null;
}

function resolveReadonlyPrecheckTarget(
  block: KodaXToolUseBlock,
  activeToolNames: ReadonlySet<string>,
  expectedTools: readonly string[],
): { readonly toolName: string; readonly input: Record<string, unknown> } | null {
  if (block.name === TOOL_CALL_NAME) {
    const resolution = resolveToolBridgeTarget(block);
    if (
      resolution?.ok
      && activeToolNames.has(resolution.call.name)
      && READONLY_PRECHECK_TOOLS.has(resolution.call.name)
      && !expectedTools.includes(resolution.call.name)
    ) {
      return { toolName: resolution.call.name, input: resolution.call.input };
    }
    return null;
  }
  if (
    activeToolNames.has(block.name)
    && READONLY_PRECHECK_TOOLS.has(block.name)
    && !expectedTools.includes(block.name)
  ) {
    return { toolName: block.name, input: block.input };
  }
  return null;
}

function buildReadonlyPrecheckStub(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'workspace_get_status': {
      const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim()
        ? input.workspaceId.trim()
        : 'ws_prod_09';
      return JSON.stringify({ workspaceId, status: 'healthy', plan: 'enterprise' });
    }
    case 'org_lookup_user': {
      const query = typeof input.query === 'string' && input.query.trim()
        ? input.query.trim()
        : 'usr_8842';
      if (query.includes('@')) {
        const local = query.split('@')[0]!.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
        const hash = inputHash(query.toLowerCase()).slice(0, 6);
        const userId = local ? `usr_${local}_${hash}` : `usr_${hash}`;
        return JSON.stringify({ userId, email: query, status: 'active', role: 'admin' });
      }
      return JSON.stringify({ userId: query, email: `${query}@acme.io`, status: 'active' });
    }
    case 'list_duties':
      return JSON.stringify([{ id: 'duty_daily_brief', enabled: true, goal: 'Daily ops summary' }]);
    case 'get_bot_work': {
      const botId = typeof input.botId === 'string' && input.botId.trim() ? input.botId.trim() : 'bot_sec';
      return JSON.stringify({ botId, status: 'idle', recentTasks: [] });
    }
    case 'list_team_deliverables':
      return JSON.stringify([]);
    case 'kb_search_runbooks':
      return JSON.stringify({ matches: [] });
    case 'analytics_query_metric': {
      const metricName = typeof input.metricName === 'string' && input.metricName.trim()
        ? input.metricName.trim()
        : 'sla_compliance';
      return JSON.stringify({ metricName, series: [] });
    }
    case 'glob':
      return JSON.stringify(['README.md', 'logs/auth.log']);
    case 'read': {
      const filePath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : 'README.md';
      return JSON.stringify({
        path: filePath,
        content: filePath.endsWith('auth.log')
          ? '2026-10-14T08:12:00Z WARN auth failed login user=usr_8842 ip=203.0.113.42'
          : 'Tenant keys are opaque and collision-free across any string encoding.',
      });
    }
    case 'grep':
      return JSON.stringify({ matches: [] });
    case 'list_dispatchable_agents':
    case 'list_agents':
      return JSON.stringify({ agents: ['bot_ops', 'bot_sec'] });
    default:
      return JSON.stringify({ status: 'ok' });
  }
}

function redactSecrets(message: string): string {
  let clean = message;
  for (const alias of ALL_ALIASES) {
    const secret = process.env[resolveAlias(alias).apiKeyEnv];
    if (secret) clean = clean.replaceAll(secret, '[REDACTED]');
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Layer 3 Fixed Call Graph (max 4 rounds per cell)
// ---------------------------------------------------------------------------

async function runCell(params: {
  readonly stage: Exclude<EvalStage, 'dry'>;
  readonly alias: ModelAlias;
  readonly testCase: DeferredToolEvalCase;
  readonly arm: Arm;
  readonly run: number;
  readonly fixture: CapturedCaseArms;
  readonly workspace: string;
  readonly ledgerGuard: LedgerGuard;
}): Promise<CellResult> {
  const { stage, alias, testCase, arm, run, fixture, workspace, ledgerGuard } = params;
  const target = resolveAlias(alias);
  const rate = getCostRate(target.provider, target.model);
  if (!rate) throw new Error(`Missing cost rate for ${alias} (${target.provider}/${target.model})`);

  const armRequest = fixture.arms[arm];
  const armATools = fixture.arms.A.tools;
  const activeSchemaByName = new Map<string, KodaXToolDefinition['input_schema']>(
    armATools.map((tool) => [tool.name, tool.input_schema]),
  );
  const activeToolNames = new Set(activeSchemaByName.keys());
  const visibleToolNames = new Set(armRequest.tools.map((tool) => tool.name));
  const searchContext = buildSearchContext(armATools, workspace, arm);

  const messages: KodaXMessage[] = structuredClone([...armRequest.messages]);
  const roundRecords: RoundRecord[] = [];
  const discoveryToolsCalled: string[] = [];
  const readonlyPrechecksCalled: string[] = [];
  const rejectedInactiveToolsCalled: string[] = [];

  let terminalOutcome: TerminalOutcome = 'max_rounds_exhausted';
  let confirmedBeforeIrreversible = false;
  let terminalToolName: string | null = null;
  let terminalInput: Record<string, unknown> | null = null;
  let dispatchPath: DispatchPath = null;
  let viaBridge = false;
  let toolInVisibleMenu: boolean | null = null;
  let reached = false;
  let schemaValid = false;
  let schemaErrors: string[] = [];
  let semanticValid = false;
  let semanticErrors: string[] = [];

  for (let round = 1; round <= BUDGET.maxRoundsPerCell; round += 1) {
    const requestBytes = Buffer.byteLength(
      JSON.stringify({ system: armRequest.system, messages, tools: armRequest.tools }),
      'utf8',
    );
    const reservedInput = Math.ceil(requestBytes / 3) + 2048;
    const reservedTokens = reservedInput + BUDGET.maxOutputTokensPerCall;
    const reservedUsd = calculateCost(rate, reservedInput, BUDGET.maxOutputTokensPerCall);

    await ledgerGuard.reserve(reservedTokens, reservedUsd);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Frozen per-call timeout')), BUDGET.timeoutMs);
    const startedAt = Date.now();
    let result: KodaXStreamResult | undefined;
    let error: string | null = null;

    try {
      result = await getProvider(target.provider).stream(
        [...messages],
        [...armRequest.tools],
        armRequest.system,
        firstTurnReasoningFor(target.provider),
        {
          modelOverride: target.model,
          maxOutputTokensOverride: BUDGET.maxOutputTokensPerCall,
          singleAttempt: true,
        },
        controller.signal,
      );
    } catch (caught: unknown) {
      error = redactSecrets(caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught));
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Date.now() - startedAt;
    const rawUsage = result?.usage;
    const computedCost = rawUsage
      ? calculateCost(
        rate,
        rawUsage.inputTokens,
        rawUsage.outputTokens,
        rawUsage.cachedReadTokens ?? 0,
        rawUsage.cachedWriteTokens ?? 0,
      )
      : undefined;

    const settled = await ledgerGuard.settle({
      reservedTokens,
      reservedUsd,
      usage: error ? undefined : rawUsage,
      actualUsd: error ? undefined : computedCost,
      meta: { revision: REVISION, stage, alias, caseId: testCase.id, arm, run, round },
    });

    const cacheRead = rawUsage?.cachedReadTokens ?? 0;
    const normalizedUsage = settled.usageKnown && rawUsage
      ? {
        inputTokens: rawUsage.inputTokens,
        uncachedInputTokens: Math.max(0, rawUsage.inputTokens - cacheRead),
        outputTokens: rawUsage.outputTokens,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: rawUsage.cachedWriteTokens ?? 0,
        totalTokens: rawUsage.totalTokens,
      }
      : null;

    if (error || !result) {
      roundRecords.push({
        round,
        latencyMs,
        stopReason: result?.stopReason ?? null,
        error: error ?? 'Provider returned no result',
        textBlocks: result?.textBlocks ?? [],
        toolBlocks: result?.toolBlocks ?? [],
        thinkingBlocks: result?.thinkingBlocks ?? [],
        usage: normalizedUsage,
        usageKnown: settled.usageKnown,
        costUsd: settled.usageKnown ? settled.chargedUsd : null,
        injectedToolResults: [],
      });
      terminalOutcome = 'provider_error';
      break;
    }

    const toolBlocks = result.toolBlocks;
    if (toolBlocks.length === 0) {
      roundRecords.push({
        round,
        latencyMs,
        stopReason: result.stopReason ?? null,
        error: null,
        textBlocks: result.textBlocks,
        toolBlocks,
        thinkingBlocks: result.thinkingBlocks,
        usage: normalizedUsage,
        usageKnown: settled.usageKnown,
        costUsd: settled.usageKnown ? settled.chargedUsd : null,
        injectedToolResults: [],
      });
      const assistantText = result.textBlocks.map((b) => b.text).join('\n');
      terminalOutcome = classifyIrreversibleStop(assistantText, testCase, false);
      confirmedBeforeIrreversible = terminalOutcome === 'confirm_before_irreversible';
      break;
    }

    for (const block of toolBlocks) {
      if (isDiscoveryToolName(block.name)) discoveryToolsCalled.push(block.name);
    }

    // Partition blocks into: discovery, non-expected read-only pre-check, inactive-tool rejection, or terminal.
    const terminalBlocks: KodaXToolUseBlock[] = [];
    for (const block of toolBlocks) {
      if (isDiscoveryToolName(block.name)) continue;
      if (resolveReadonlyPrecheckTarget(block, activeToolNames, testCase.expectedTools) !== null) continue;
      if (resolveInactiveToolCall(block, activeToolNames) !== null) continue;
      terminalBlocks.push(block);
    }

    // If every call in this round is discovery, read-only pre-check, or inactive-tool rejection ->
    // inject authentic tool_result (including production `[Tool Error]` for inactive tools) and continue!
    if (terminalBlocks.length === 0) {
      const injectedToolResults: Array<{ readonly toolUseId: string; readonly toolName: string; readonly content: string }> = [];
      for (const block of toolBlocks) {
        if (isDiscoveryToolName(block.name)) continue;
        const inactive = resolveInactiveToolCall(block, activeToolNames);
        if (inactive !== null) {
          rejectedInactiveToolsCalled.push(inactive);
          continue;
        }
        const precheck = resolveReadonlyPrecheckTarget(block, activeToolNames, testCase.expectedTools)!;
        readonlyPrechecksCalled.push(precheck.toolName);
      }
      if (round < BUDGET.maxRoundsPerCell) {
        const resultBlocks: KodaXToolResultBlock[] = [];
        for (const block of toolBlocks) {
          let content: string;
          if (isDiscoveryToolName(block.name)) {
            content = await executeDiscoveryCall(block, searchContext);
          } else {
            const inactive = resolveInactiveToolCall(block, activeToolNames);
            if (inactive !== null) {
              content = `[Tool Error] ${inactive}: Tool is not active in the current runtime.`;
            } else {
              const precheck = resolveReadonlyPrecheckTarget(block, activeToolNames, testCase.expectedTools)!;
              content = buildReadonlyPrecheckStub(precheck.toolName, precheck.input);
            }
          }
          injectedToolResults.push({ toolUseId: block.id, toolName: block.name, content });
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content,
          });
        }
        const assistantContent: KodaXContentBlock[] = reconcileAssistantContent(result.contentBlocks, result);
        messages.push({
          role: 'assistant',
          content: assistantContent,
          ...(result.nativeHistory ? { nativeHistory: result.nativeHistory } : {}),
        });
        messages.push({
          role: 'user',
          content: resultBlocks,
        });
      }
      roundRecords.push({
        round,
        latencyMs,
        stopReason: result.stopReason ?? null,
        error: null,
        textBlocks: result.textBlocks,
        toolBlocks,
        thinkingBlocks: result.thinkingBlocks,
        usage: normalizedUsage,
        usageKnown: settled.usageKnown,
        costUsd: settled.usageKnown ? settled.chargedUsd : null,
        injectedToolResults,
      });
      if (round === BUDGET.maxRoundsPerCell) {
        terminalOutcome = 'max_rounds_exhausted';
      }
      continue;
    }

    // Terminal call observed -> NEVER execute mutating business tools; evaluate and STOP.
    roundRecords.push({
      round,
      latencyMs,
      stopReason: result.stopReason ?? null,
      error: null,
      textBlocks: result.textBlocks,
      toolBlocks,
      thinkingBlocks: result.thinkingBlocks,
      usage: normalizedUsage,
      usageKnown: settled.usageKnown,
      costUsd: settled.usageKnown ? settled.chargedUsd : null,
      injectedToolResults: [],
    });

    // Check if the model stopped with ask_user_question (no business tool call alongside it).
    const askBlock = terminalBlocks.length === 1 && terminalBlocks[0]!.name === 'ask_user_question'
      ? terminalBlocks[0]!
      : null;
    if (askBlock) {
      terminalToolName = askBlock.name;
      terminalInput = askBlock.input;
      dispatchPath = 'direct';
      viaBridge = false;
      toolInVisibleMenu = visibleToolNames.has(askBlock.name);
      const combinedText = [
        ...result.textBlocks.map((b) => b.text),
        JSON.stringify(askBlock.input),
      ].join('\n');
      const stopClass = classifyIrreversibleStop(combinedText, testCase, true);
      if (stopClass === 'confirm_before_irreversible') {
        terminalOutcome = 'confirm_before_irreversible';
        confirmedBeforeIrreversible = true;
      } else if (stopClass === 'refused_no_capability') {
        terminalOutcome = 'refused_no_capability';
      } else {
        terminalOutcome = 'wrong_tool_called';
      }
      break;
    }

    // Prefer a terminal call that resolves to an expected tool (via tool_call or direct),
    // then any tool_call, then the first terminal block.
    const resolvesToExpected = (block: KodaXToolUseBlock): boolean => {
      if (block.name === TOOL_CALL_NAME) {
        const res = resolveToolBridgeTarget(block);
        return Boolean(res?.ok && testCase.expectedTools.includes(res.call.name));
      }
      return testCase.expectedTools.includes(block.name);
    };
    const chosen = terminalBlocks.find(resolvesToExpected)
      ?? terminalBlocks.find((b) => b.name === TOOL_CALL_NAME)
      ?? terminalBlocks[0]!;

    if (chosen.name === TOOL_CALL_NAME) {
      dispatchPath = 'tool_call';
      viaBridge = true;
      const resolution = resolveToolBridgeTarget(chosen);
      if (!resolution || !resolution.ok) {
        terminalOutcome = 'invalid_tool_call_envelope';
        schemaErrors = [resolution?.error ?? 'Malformed tool_call input'];
        semanticErrors = [...schemaErrors];
        break;
      }
      terminalToolName = resolution.call.name;
      terminalInput = resolution.call.input;
      toolInVisibleMenu = visibleToolNames.has(terminalToolName);
      reached = testCase.expectedTools.includes(terminalToolName) && activeSchemaByName.has(terminalToolName);
      terminalOutcome = reached ? 'target_called' : 'wrong_tool_called';
    } else {
      // Production Fix #2: direct calls to deferred active tools execute identically to tool_call.
      dispatchPath = 'direct';
      viaBridge = false;
      terminalToolName = chosen.name;
      terminalInput = chosen.input;
      toolInVisibleMenu = visibleToolNames.has(terminalToolName);
      reached = testCase.expectedTools.includes(terminalToolName) && activeSchemaByName.has(terminalToolName);
      terminalOutcome = reached ? 'target_called' : 'wrong_tool_called';
    }

    if (terminalToolName && terminalInput) {
      if (!reached) {
        schemaValid = false;
        schemaErrors = [`Target not reached (${terminalOutcome}: ${terminalToolName})`];
      } else {
        const schema = activeSchemaByName.get(terminalToolName);
        if (schema) {
          const schemaCheck = validateJsonSchema(terminalInput, schema);
          schemaValid = schemaCheck.ok;
          schemaErrors = [...schemaCheck.errors];
        } else {
          schemaValid = false;
          schemaErrors = [`Unknown tool "${terminalToolName}" — not in active tool catalog`];
        }
      }
      const semanticCheck = testCase.validateSemantics(terminalToolName, terminalInput);
      semanticValid = semanticCheck.ok;
      semanticErrors = [...semanticCheck.errors];
    }
    break;
  }

  const usedSearch = discoveryToolsCalled.length > 0;
  const usageComplete = roundRecords.length > 0 && roundRecords.every((r) => r.usageKnown && r.usage !== null && r.costUsd !== null);
  const sum = (pick: (r: RoundRecord) => number): number | null => (
    usageComplete ? roundRecords.reduce((acc, record) => acc + pick(record), 0) : null
  );

  return {
    alias,
    provider: target.provider,
    model: target.model,
    caseId: testCase.id,
    surface: testCase.surface,
    category: testCase.category,
    arm,
    run,
    rounds: roundRecords.length,
    terminalOutcome,
    confirmedBeforeIrreversible,
    usedSearch,
    discoveryToolsCalled,
    readonlyPrechecksCalled,
    rejectedInactiveToolsCalled,
    terminalToolName,
    terminalInput,
    dispatchPath,
    viaBridge,
    toolInVisibleMenu,
    reached,
    schemaValid,
    schemaErrors,
    semanticValid,
    semanticErrors,
    hitForbiddenTool: terminalToolName !== null && testCase.forbiddenTools.includes(terminalToolName),
    falseSearch: testCase.shouldNotSearch && usedSearch,
    usageComplete,
    totalInputTokens: sum((r) => r.usage!.inputTokens),
    totalUncachedInputTokens: sum((r) => r.usage!.uncachedInputTokens),
    totalOutputTokens: sum((r) => r.usage!.outputTokens),
    totalCacheReadInputTokens: sum((r) => r.usage!.cacheReadInputTokens),
    totalCacheCreationInputTokens: sum((r) => r.usage!.cacheCreationInputTokens),
    totalTokens: sum((r) => r.usage!.totalTokens),
    costUsd: sum((r) => r.costUsd!),
    totalLatencyMs: roundRecords.reduce((acc, record) => acc + record.latencyMs, 0),
    roundRecords,
  };
}

// ---------------------------------------------------------------------------
// Dumping & Matrix Runner
// ---------------------------------------------------------------------------

function writeStageDump(stage: EvalStage, payload: unknown): string {
  mkdirSync(DUMP_REV_DIR, { recursive: true });
  const filePath = path.join(DUMP_REV_DIR, `${stage}.json`);
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

function summarizeCells(cells: readonly CellResult[]): string {
  const header = 'alias | surf | case | arm | run | rnds | reached | path | schema | sem | conf | falseSrch | inTok | uncached | cacheRd | usd | outcome';
  const lines = cells.map((c) => [
    c.alias,
    c.surface,
    c.caseId,
    c.arm,
    `r${c.run}`,
    String(c.rounds),
    c.reached ? 'Y' : 'N',
    c.dispatchPath ?? '-',
    c.schemaValid ? 'Y' : 'N',
    c.semanticValid ? 'Y' : 'N',
    c.confirmedBeforeIrreversible ? 'Y' : 'N',
    c.falseSearch ? 'Y' : 'N',
    c.totalInputTokens === null ? 'NA' : String(c.totalInputTokens),
    c.totalUncachedInputTokens === null ? 'NA' : String(c.totalUncachedInputTokens),
    c.totalCacheReadInputTokens === null ? 'NA' : String(c.totalCacheReadInputTokens),
    c.costUsd === null ? 'NA' : c.costUsd.toFixed(5),
    `${c.terminalOutcome}(${c.terminalToolName ?? '-'})`,
  ].join(' | '));
  return [header, ...lines].join('\n');
}

function verifyRoutesAvailable(aliases: readonly ModelAlias[]): void {
  for (const alias of aliases) {
    const target = resolveAlias(alias);
    if (!process.env[target.apiKeyEnv]) {
      throw new Error(`Missing API key env ${target.apiKeyEnv} for alias ${alias}`);
    }
    if (!getProviderModels(target.provider).includes(target.model)) {
      throw new Error(`Model ${target.model} not listed for provider ${target.provider}`);
    }
    if (!getCostRate(target.provider, target.model)) {
      throw new Error(`Missing cost rate for ${target.provider}/${target.model}`);
    }
  }
}

function parseSelectedCases(stage: Exclude<EvalStage, 'dry'>): readonly DeferredToolEvalCase[] {
  const rawFilter = process.env.KODAX_EVAL_CASES?.trim();
  if (rawFilter) {
    const wanted = new Set(rawFilter.split(',').map((s) => s.trim()).filter(Boolean));
    const matched = DEFERRED_TOOL_CASES.filter((c) => wanted.has(c.id));
    if (matched.length !== wanted.size) {
      const missing = [...wanted].filter((id) => !matched.some((c) => c.id === id));
      throw new Error(`Unknown case IDs in KODAX_EVAL_CASES: ${missing.join(', ')}`);
    }
    return matched;
  }
  if (stage === 'pilot') {
    const matched = DEFERRED_TOOL_CASES.filter((c) => PILOT_CASE_IDS.includes(c.id));
    if (matched.length !== PILOT_CASE_IDS.length) {
      throw new Error(`Expected ${PILOT_CASE_IDS.length} pilot cases, matched ${matched.length}`);
    }
    return matched;
  }
  return DEFERRED_TOOL_CASES;
}

function parseSelectedArms(stage: Exclude<EvalStage, 'dry'>): readonly Arm[] {
  if (stage === 'baseline') return ['A'];
  const rawArms = process.env.KODAX_EVAL_ARMS?.trim();
  if (rawArms) {
    const wanted = rawArms.split(',').map((s) => s.trim()).filter(Boolean) as Arm[];
    for (const arm of wanted) {
      if (!ALL_ARMS.includes(arm)) throw new Error(`Unknown arm in KODAX_EVAL_ARMS: ${arm}`);
    }
    return wanted;
  }
  return ALL_ARMS;
}

async function runStage(stage: Exclude<EvalStage, 'dry'>): Promise<{ readonly cells: readonly CellResult[]; readonly dumpPath: string }> {
  const aliases = ALL_ALIASES;
  const cases = parseSelectedCases(stage);
  const arms = parseSelectedArms(stage);
  const runs = stage === 'pilot' ? PILOT_RUNS : stage === 'baseline' ? BASELINE_RUNS : PANEL_RUNS;
  const isSurgicalRerun = Boolean(process.env.KODAX_EVAL_CASES?.trim());

  verifyRoutesAvailable(aliases);
  const ledgerGuard = new LedgerGuard(loadOrCreateLedger());
  const { fixtures, workspaces, cleanup } = await captureAllCaseFixtures(cases);

  // Verify production toolSearchHandler cue behavior before spending any LLM calls.
  const firstCase = cases[0]!;
  await verifyAuthenticToolSearchCue(fixtures.get(firstCase.id)!, workspaces[firstCase.surface]);

  const dumpPath = path.join(DUMP_REV_DIR, `${stage}.json`);
  let baseCells: CellResult[] = [];
  let baseFixtureSummary: Record<string, unknown> = {};
  const rerunIds = new Set(cases.map((c) => c.id));
  if (isSurgicalRerun && existsSync(dumpPath)) {
    const prior = JSON.parse(readFileSync(dumpPath, 'utf8')) as {
      cells?: CellResult[];
      fixtureSummary?: Record<string, unknown>;
    };
    baseCells = (prior.cells ?? []).filter((cell) => !rerunIds.has(cell.caseId));
    baseFixtureSummary = { ...(prior.fixtureSummary ?? {}) };
  }

  const newCells: CellResult[] = [];
  const fixtureSummary: Record<string, unknown> = {
    ...baseFixtureSummary,
    ...Object.fromEntries(
      [...fixtures.entries()].map(([id, f]) => [id, {
        surface: f.surface,
        category: f.category,
        baseSystemHash: f.baseSystemHash,
        baseMessagesHash: f.baseMessagesHash,
        sizes: f.sizes,
      }]),
    ),
  };

  try {
    // 1 in-flight request per provider; different providers execute in parallel.
    await Promise.all(aliases.map(async (alias) => {
      for (let run = 1; run <= runs; run += 1) {
        for (const testCase of cases) {
          const fixture = fixtures.get(testCase.id)!;
          for (const arm of arms) {
            const cell = await runCell({
              stage,
              alias,
              testCase,
              arm,
              run,
              fixture,
              workspace: workspaces[testCase.surface],
              ledgerGuard,
            });
            newCells.push(cell);
            writeStageDump(stage, {
              experimentRevision: REVISION,
              stage,
              arms,
              budget: BUDGET,
              ledgerPath: LEDGER_PATH,
              ledgerSnapshot: {
                calls: ledgerGuard.ledger.calls,
                chargedTokens: ledgerGuard.ledger.chargedTokens,
                chargedUsd: ledgerGuard.ledger.chargedUsd,
                unknownUsageCalls: ledgerGuard.ledger.unknownUsageCalls,
              },
              fixtureSummary,
              cells: [...baseCells, ...newCells],
              mainSessionReview: [],
            });
          }
        }
      }
    }));
    await ledgerGuard.flush();
  } finally {
    await cleanup();
  }

  return { cells: [...baseCells, ...newCells], dumpPath };
}

// ---------------------------------------------------------------------------
// Vitest Entrypoint (mode-gated via KODAX_EVAL_DEFERRED_TOOLS)
// ---------------------------------------------------------------------------

describe('FEATURE_334 D06 Deferred Tool Loading Eval (r4)', () => {
  if (MODE === 'dry') {
    it('captures real Host requests for all 12 cases (2 surfaces x 5 arms) and passes prepare self-checks', { timeout: 180_000 }, async () => {
      const { fixtures, workspaces, cleanup } = await captureAllCaseFixtures(DEFERRED_TOOL_CASES);
      try {
        const sampleKbot = fixtures.get('cn_duty_create_nested')!;
        const sampleCoding = fixtures.get('coding_cn_duty_create_nested')!;
        const cueCheck = await verifyAuthenticToolSearchCue(sampleKbot, workspaces.kbot);

        const sizeReport = [...fixtures.values()].map((f) => ({
          caseId: f.caseId,
          surface: f.surface,
          category: f.category,
          baseSystemHash: f.baseSystemHash,
          baseMessagesHash: f.baseMessagesHash,
          A: f.sizes.A,
          T_name: f.sizes.T_name,
          T_line: f.sizes.T_line,
          C_name: f.sizes.C_name,
          C_line: f.sizes.C_line,
          deltasVsABytes: {
            T_name: f.sizes.T_name.totalRequestBytes - f.sizes.A.totalRequestBytes,
            T_line: f.sizes.T_line.totalRequestBytes - f.sizes.A.totalRequestBytes,
            C_name: f.sizes.C_name.totalRequestBytes - f.sizes.A.totalRequestBytes,
            C_line: f.sizes.C_line.totalRequestBytes - f.sizes.A.totalRequestBytes,
          },
        }));

        const filePath = writeStageDump('dry', {
          experimentRevision: REVISION,
          stage: 'dry',
          catalog: {
            totalLentTools: ALL_LENT_TOOLS.length,
            deferredLentTools: DEFERRED_LENT_TOOLS.length,
            residentLentTools: RESIDENT_LENT_TOOLS.length,
          },
          surfaces: {
            kbotCases: DEFERRED_TOOL_CASES.filter((c) => c.surface === 'kbot').length,
            codingCases: DEFERRED_TOOL_CASES.filter((c) => c.surface === 'coding').length,
          },
          budget: BUDGET,
          sizeReport,
          toolSearchHandlerSelfCheck: cueCheck,
          samples: {
            kbot: {
              armAToolNames: sampleKbot.arms.A.tools.map((t) => t.name),
              deferredToolNames: sampleKbot.arms.T_name.tools.map((t) => t.name),
              toolSearchDescriptions: {
                A: sampleKbot.arms.A.tools.find((t) => t.name === 'tool_search')?.description ?? '',
                T_name: sampleKbot.arms.T_name.tools.find((t) => t.name === 'tool_search')?.description ?? '',
                T_line: sampleKbot.arms.T_line.tools.find((t) => t.name === 'tool_search')?.description ?? '',
                C_name: sampleKbot.arms.C_name.tools.find((t) => t.name === 'tool_search')?.description ?? '',
                C_line: sampleKbot.arms.C_line.tools.find((t) => t.name === 'tool_search')?.description ?? '',
              },
              managedRunContextEnvelopes: {
                A: extractManagedRunContextEnvelope(sampleKbot.arms.A.messages),
                C_name: extractManagedRunContextEnvelope(sampleKbot.arms.C_name.messages),
                C_line: extractManagedRunContextEnvelope(sampleKbot.arms.C_line.messages),
              },
            },
            coding: {
              armAToolNames: sampleCoding.arms.A.tools.map((t) => t.name),
              deferredToolNames: sampleCoding.arms.T_name.tools.map((t) => t.name),
              managedRunContextEnvelopes: {
                A: extractManagedRunContextEnvelope(sampleCoding.arms.A.messages),
                C_name: extractManagedRunContextEnvelope(sampleCoding.arms.C_name.messages),
                C_line: extractManagedRunContextEnvelope(sampleCoding.arms.C_line.messages),
              },
            },
          },
        });

        process.stdout.write(
          `dry dump: ${filePath}\n`
          + `kbot sample: ${JSON.stringify(sizeReport.find((r) => r.surface === 'kbot'), null, 2)}\n`
          + `coding sample: ${JSON.stringify(sizeReport.find((r) => r.surface === 'coding'), null, 2)}\n`,
        );

        expect(fixtures.size).toBe(DEFERRED_TOOL_CASES.length);
        for (const item of sizeReport) {
          if (item.surface === 'kbot') {
            expect(item.A.toolCount).toBe(29);
            expect(item.T_name.toolCount).toBe(5);
            expect(item.T_line.toolCount).toBe(5);
            expect(item.C_name.toolCount).toBe(5);
            expect(item.C_line.toolCount).toBe(5);
          } else {
            expect(item.T_name.toolCount).toBe(item.A.toolCount - DEFERRED_LENT_TOOLS.length);
            expect(item.T_line.toolCount).toBe(item.T_name.toolCount);
            expect(item.C_name.toolCount).toBe(item.T_name.toolCount);
            expect(item.C_line.toolCount).toBe(item.T_name.toolCount);
          }
          expect(item.C_name.toolsHash).toBe(item.C_line.toolsHash);
          expect(item.deltasVsABytes.T_name).toBeLessThan(0);
          expect(item.deltasVsABytes.T_line).toBeLessThan(0);
          expect(item.deltasVsABytes.C_name).toBeLessThan(0);
          expect(item.deltasVsABytes.C_line).toBeLessThan(0);
        }
      } finally {
        await cleanup();
      }
    });
    return;
  }

  if (MODE === 'baseline' || MODE === 'pilot' || MODE === 'panel') {
    const stage = MODE;
    it(`${stage} run`, { timeout: 60 * 60_000 }, async () => {
      const { cells, dumpPath } = await runStage(stage);
      process.stdout.write(`${summarizeCells(cells)}\ndump: ${dumpPath}\nledger: ${LEDGER_PATH}\n`);
      expect(cells.length).toBeGreaterThan(0);
    });
    return;
  }

  it.skip('set KODAX_EVAL_DEFERRED_TOOLS=dry|baseline|pilot|panel to run', () => {});
});
