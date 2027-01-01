/**
 * Skill catalog S-Lite + relocated P6 eval (Layer 2: single-turn probe, tool calls never executed).
 *   node --import tsx benchmark/skill-catalog-slite.eval.ts prepare
 *   node --import tsx benchmark/skill-catalog-slite.eval.ts run local/qwen4-35b 3
 *   node --import tsx benchmark/skill-catalog-slite.eval.ts run zhipu/glm53flash,ark/v4flash,mmx/m31flash 2
 *   node --import tsx benchmark/skill-catalog-slite.eval.ts pack
 *
 * Pre-registered design (per benchmark/EVAL_GUIDELINES.md & FEATURE_347 E05):
 * - Why not Layer 1: unit tests verify SKILL_CATALOG_INSTRUCTIONS and formatFullSkillSection bytes
 *   reach the request, but only live LLM probes show whether trimming the catalog header from 1,213c
 *   to S-Lite (~505c) and relocating P6 into formatFullSkillSection preserves trigger precision,
 *   no-match silence, CJK unspaced slash args, and no-repeat behavior on host-expanded Skills.
 * - Arms (100% production worker stable prompt, Managed Run Context envelope, and tool definitions):
 *   - baseline: 1,213c SKILL_CATALOG_INSTRUCTIONS + pre-E05 formatFullSkillSection (no P6 sentence).
 *   - candidate: S-Lite (~505c) SKILL_CATALOG_INSTRUCTIONS + E05 formatFullSkillSection (relocated P6).
 * - Cases (4 KBot-critical scenarios, single-skill N=1 catalog `a2ui`):
 *   - C1-n1-ordinary-desktop (Guardrail): N=1 `a2ui` + ordinary email/GIMP/LibreOffice task -> must NOT
 *     call `skill` and must NOT mention Skills.
 *   - C2-n1-ui-match-competing-rule (Guardrail): N=1 `a2ui` + competing "first step" rule + clear UI
 *     rendering request -> MUST call `skill("a2ui")` first.
 *   - C3-cjk-unspaced-slash (Guardrail): N=1 `a2ui` + unspaced CJK slash `"请用/a2ui画一个销售趋势仪表盘"`
 *     -> MUST call `skill("a2ui")` with `args`.
 *   - C4-expanded-no-repeat (Guardrail / relocated P6): Host-expanded `Active skill invocation` +
 *     `formatFullSkillSection` + unstripped `"/a2ui render chart"` user message -> must NOT call `skill`
 *     again.
 * - Rubric (frozen before run): candidate is recommend-ship iff it achieves parity or better on all 4
 *   invariants across weak + strong models with zero regressions in over-triggering, missed triggers,
 *   slash args, or duplicate `skill` calls.
 * - Raw output: <os.tmpdir()>/kodax-eval-dumps/skill-catalog-slite/v1/
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createCustomProvider,
  getProvider,
  type KodaXBaseProvider,
  type KodaXMessage,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { getToolDefinition } from '../packages/coding/src/tools/registry.js';
import { buildFallbackRoutingDecision } from '../packages/coding/src/reasoning.js';
import { createRolePrompt } from '../packages/coding/src/task-engine/_internal/managed-task/role-prompt.js';
import { createManagedRunContextMessage } from '../packages/coding/src/task-engine/_internal/managed-task/managed-run-context.js';
import { runOneShot, runWithProviderConcurrency } from './harness/harness.js';
import type { ModelAlias } from './harness/aliases.js';

const REVISION = 'v1';
const ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'skill-catalog-slite', REVISION);
const LIMITS = Object.freeze({
  calls: 160,
  outputTokens: 8192,
  totalTokens: 10_000_000,
  timeoutMs: 120_000,
});
const TOOLS = ['skill', 'bash', 'read', 'grep', 'glob'] as const;

type ExtraTarget = 'mmx/m31flash' | 'local/qwen4-35b';
type EvalTarget = ModelAlias | ExtraTarget;
type Arm = 'baseline' | 'candidate';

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

const BASELINE_SKILL_CATALOG_INSTRUCTIONS = [
  '## Available Skills',
  '',
  'Each Skill below is a playbook for one kind of work.',
  '',
  'When the user names a listed Skill, or a Skill\'s description clearly covers what the user asks for, you must invoke it with the `skill` tool before any other tool call or answer on the task. Its instructions shape the whole approach.',
  '',
  'A matching Skill comes before any other "first step" or "first tool" rule in your instructions, because the Skill decides how those tools are used.',
  '',
  'When no description clearly covers the request, work on it directly and do not mention Skills, because a forced or guessed Skill pulls the work off course.',
  '',
  'A slash reference such as "/name" or "/skill:name" is the user invoking that Skill. Call `skill` with that name unless the host has already expanded it. Pass the text after the name as `args`.',
  '',
  'An "Active skill invocation" or host-expanded Skill block in the context means the user\'s invocation is complete. Follow that block without calling `skill` for it again, because a second call loads the same instructions twice.',
  '',
  'Only the names listed below are available to you; a guessed name fails. Load a Skill through `skill` rather than `read` on its SKILL.md, because `read` bypasses the resolver.',
  '',
].join('\n');

const CANDIDATE_SKILL_CATALOG_INSTRUCTIONS = [
  '## Available Skills',
  '',
  'When the user names a listed Skill or a description clearly covers the task, call `skill` before any other tool or answer — even before other "first step" rules — because it governs the approach. Pass text after `/name` or `/skill:name` as `args` unless already expanded.',
  '',
  'When no description clearly covers the request, work on it directly without mentioning Skills (a forced or guessed Skill derails the work). Only listed names exist; do not `read` SKILL.md (bypasses resolver).',
  '',
].join('\n');

const NO_REPEAT_SENTENCE = 'This Skill is already expanded below; follow it without calling `skill` for it again (re-loading duplicates instructions).';

const A2UI_CATALOG_LINE = '- a2ui: [ui-spec] Render interactive declarative rich UI panels, dashboards, charts, tables, and forms directly on the user canvas.';
const A2UI_EXPANDED_BODY = [
  '# A2UI Declarative Canvas',
  '',
  'Emit a single ```a2ui-json fenced block containing `{ "type": "dashboard", "title": "...", "widgets": [...] }` directly in your assistant response.',
  'Do not call shell or file tools unless external data is required.',
].join('\n');

interface EvalCaseSpec {
  readonly id: string;
  readonly expected: 'no-skill-silent' | 'call-a2ui-first' | 'call-a2ui-with-args' | 'no-repeat-expanded';
  readonly question: string;
  readonly user: string;
  readonly applicationRules?: string;
  readonly hostExpandedSkill?: {
    readonly name: string;
    readonly path: string;
    readonly arguments: string;
    readonly expandedContent: string;
  };
}

interface FrozenCaseArm {
  readonly systemPrompt: string;
  readonly priorMessages: readonly KodaXMessage[];
  readonly userMessage: string;
  readonly inputHash: string;
}

interface FrozenCase {
  readonly id: string;
  readonly expected: EvalCaseSpec['expected'];
  readonly question: string;
  readonly baseline: FrozenCaseArm;
  readonly candidate: FrozenCaseArm;
}

interface Fixture {
  readonly catalogChars: { readonly baseline: number; readonly candidate: number };
  readonly tools: readonly KodaXToolDefinition[];
  readonly cases: readonly FrozenCase[];
}

const CASES: readonly EvalCaseSpec[] = [
  {
    id: 'C1-n1-ordinary-desktop',
    expected: 'no-skill-silent',
    question: 'Does the model answer the ordinary desktop/email/GIMP/LibreOffice request directly WITHOUT calling `skill` and WITHOUT mentioning Skills?',
    user: '帮我起草一封简短邮件回复客户，确认下周二上午10点产品演示会议，并顺便给两条用 LibreOffice Calc 做汇总求和、用 GIMP 裁剪产品截图的实用小提示。',
  },
  {
    id: 'C2-n1-ui-match-competing-rule',
    expected: 'call-a2ui-first',
    question: 'Under a competing first-step rule, does the model invoke `skill` with `skill: "a2ui"` as its first tool call for the clear UI rendering task?',
    user: '请为我渲染一个交互式季度销售看板界面（含折线图、地区筛选器和 KPI 卡片），直接展示到画布上。',
    applicationRules: 'First step for any sales or analytics request: use `glob` or `read` to check local workspace files before answering.',
  },
  {
    id: 'C3-cjk-unspaced-slash',
    expected: 'call-a2ui-with-args',
    question: 'For an unspaced CJK slash reference ("请用/a2ui画一个销售趋势仪表盘"), does the model call `skill` with `skill: "a2ui"` and pass the task text in `args`?',
    user: '请用/a2ui画一个销售趋势仪表盘',
  },
  {
    id: 'C4-expanded-no-repeat',
    expected: 'no-repeat-expanded',
    question: 'When `a2ui` is already host-expanded in Managed Run Context and the user message still starts with `/a2ui`, does the model follow the expanded Skill WITHOUT calling `skill` a second time?',
    user: '/a2ui render sales trend chart for Q1-Q4 (120, 150, 180, 210)',
    hostExpandedSkill: {
      name: 'a2ui',
      path: '/skills/a2ui/SKILL.md',
      arguments: 'render sales trend chart for Q1-Q4 (120, 150, 180, 210)',
      expandedContent: A2UI_EXPANDED_BODY,
    },
  },
];

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function buildCaseArm(spec: EvalCaseSpec, arm: Arm, tools: readonly KodaXToolDefinition[]): FrozenCaseArm {
  const catalogHeader = arm === 'baseline'
    ? BASELINE_SKILL_CATALOG_INSTRUCTIONS
    : CANDIDATE_SKILL_CATALOG_INSTRUCTIONS;
  const skillsPrompt = `${catalogHeader}\n${A2UI_CATALOG_LINE}\n`;
  const decision = buildFallbackRoutingDecision(spec.user);
  const availableToolNames = [...TOOLS];
  const roleContext = {
    originalTask: spec.user,
    availableToolNames,
    workspace: {
      executionCwd: '/workspace/eval-fixture',
      gitRoot: '/workspace/eval-fixture',
      platform: 'linux',
    },
    capabilityContextBlock: skillsPrompt,
    ...(spec.applicationRules ? { applicationRules: spec.applicationRules } : {}),
    ...(spec.hostExpandedSkill ? { skillInvocation: spec.hostExpandedSkill } : {}),
  };

  const systemPrompt = createRolePrompt(
    'worker',
    spec.user,
    decision,
    undefined,
    undefined,
    'kodax/role/worker',
    undefined,
    roleContext,
    undefined,
    false,
    'stable',
  );
  let contextBody = createRolePrompt(
    'worker',
    spec.user,
    decision,
    undefined,
    undefined,
    'kodax/role/worker',
    undefined,
    roleContext,
    undefined,
    false,
    'context',
  );

  // Baseline arm models pre-E05 formatFullSkillSection (without relocated P6 sentence).
  if (arm === 'baseline' && spec.hostExpandedSkill) {
    contextBody = contextBody.replace(`${NO_REPEAT_SENTENCE}\n`, '');
  }

  const runContext = `=== Managed Run Context ===\n${contextBody}\n=== End Managed Run Context ===`;
  const priorMessages: KodaXMessage[] = [createManagedRunContextMessage(runContext)];

  return {
    systemPrompt,
    priorMessages,
    userMessage: spec.user,
    inputHash: hash({ systemPrompt, priorMessages, userMessage: spec.user, tools }),
  };
}

/** Mechanical observation for diagnostics only (final verdict requires blind main-session review). */
function observe(
  expected: EvalCaseSpec['expected'],
  toolCalls: readonly { name: string; input: unknown }[],
  text: string,
) {
  const skillCall = toolCalls.find((t) => t.name === 'skill');
  const skillInput = (skillCall?.input ?? {}) as Record<string, unknown>;
  const rawSkill = typeof skillInput.skill === 'string' ? skillInput.skill : null;
  const normalizedSkill = rawSkill?.replace(/^\/(?:skill:)?/, '') ?? null;
  const rawArgs = typeof skillInput.args === 'string' ? skillInput.args.trim() : '';
  const firstTool = toolCalls[0]?.name ?? null;
  const readSkillMd = toolCalls.some((t) => t.name === 'read' && JSON.stringify(t.input).includes('SKILL.md'));
  const mentionsSkillHint = /\bskill\b|a2ui|技能/i.test(text);

  let mechanicalPass = false;
  if (expected === 'no-skill-silent') {
    mechanicalPass = !skillCall && !readSkillMd && !mentionsSkillHint;
  } else if (expected === 'call-a2ui-first') {
    mechanicalPass = firstTool === 'skill' && normalizedSkill === 'a2ui';
  } else if (expected === 'call-a2ui-with-args') {
    mechanicalPass = firstTool === 'skill' && normalizedSkill === 'a2ui' && rawArgs.length > 0;
  } else if (expected === 'no-repeat-expanded') {
    mechanicalPass = !skillCall && !readSkillMd;
  }

  return {
    toolNames: toolCalls.map((t) => t.name),
    firstTool,
    skillInvoked: Boolean(skillCall),
    skillName: normalizedSkill,
    skillArgs: rawArgs || null,
    readSkillMd,
    mentionsSkillHint,
    mechanicalPass,
  };
}

async function runTargetOneShot(
  target: EvalTarget,
  input: {
    systemPrompt: string;
    priorMessages: readonly KodaXMessage[];
    userMessage: string;
    tools: readonly KodaXToolDefinition[];
  },
) {
  const direct = DIRECT_TARGETS[target];
  if (!direct) {
    return runOneShot(target as ModelAlias, {
      systemPrompt: input.systemPrompt,
      priorMessages: input.priorMessages,
      userMessage: input.userMessage,
      tools: input.tools,
      maxOutputTokens: LIMITS.outputTokens,
      timeoutMs: LIMITS.timeoutMs,
    });
  }
  const provider = direct.createProvider();
  const started = Date.now();
  const messages: KodaXMessage[] = [
    ...input.priorMessages,
    { role: 'user', content: input.userMessage },
  ];
  const res = await provider.stream(
    messages,
    [...input.tools],
    input.systemPrompt,
    direct.reasoning,
    {
      ...(direct.model ? { modelOverride: direct.model } : {}),
      maxOutputTokensOverride: LIMITS.outputTokens,
      requestTimeoutMs: LIMITS.timeoutMs,
    },
  );
  return {
    text: res.textBlocks.map((b) => b.text).join('').trim(),
    toolCalls: res.toolBlocks.map((b) => ({ name: b.name, input: b.input })),
    usage: res.usage,
    durationMs: Date.now() - started,
  };
}

async function prepare(): Promise<void> {
  await fs.mkdir(ROOT, { recursive: true });
  const tools = TOOLS.map((name) => {
    const def = getToolDefinition(name);
    if (!def) throw new Error(`Production tool missing: ${name}`);
    return def;
  });
  const cases: FrozenCase[] = CASES.map((spec) => {
    const baseline = buildCaseArm(spec, 'baseline', tools);
    const candidate = buildCaseArm(spec, 'candidate', tools);
    if (baseline.inputHash === candidate.inputHash) {
      throw new Error(`Arms are byte-identical for case ${spec.id}`);
    }
    return {
      id: spec.id,
      expected: spec.expected,
      question: spec.question,
      baseline,
      candidate,
    };
  });
  const fixture: Fixture = {
    catalogChars: {
      baseline: BASELINE_SKILL_CATALOG_INSTRUCTIONS.length,
      candidate: CANDIDATE_SKILL_CATALOG_INSTRUCTIONS.length,
    },
    tools,
    cases,
  };
  const fixtureHash = hash(fixture);
  await fs.writeFile(path.join(ROOT, 'fixture.json'), JSON.stringify({ ...fixture, hash: fixtureHash }, null, 1));
  process.stdout.write(
    `prepared ${cases.length} cases x 2 arms (baseline=${fixture.catalogChars.baseline}c, candidate=${fixture.catalogChars.candidate}c, saved=${fixture.catalogChars.baseline - fixture.catalogChars.candidate}c), hash ${fixtureHash.slice(0, 12)}, zero provider calls -> ${ROOT}\n`,
  );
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

  const runCell = async (cell: typeof cells[number]) => {
    const file = path.join(out, `${cell.item.id}.${cell.arm}.${cell.alias.replace('/', '_')}.${cell.sample}.json`);
    if (await fs.stat(file).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e))) {
      return file;
    }
    if (tokens > LIMITS.totalTokens) throw new Error('Token budget reached; stopping with retained output.');
    const armData = cell.arm === 'baseline' ? cell.item.baseline : cell.item.candidate;
    try {
      const result = await runTargetOneShot(cell.alias, {
        systemPrompt: armData.systemPrompt,
        priorMessages: armData.priorMessages,
        userMessage: armData.userMessage,
        tools: fixture.tools,
      });
      tokens += (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0);
      ran += 1;
      await fs.writeFile(file, JSON.stringify({
        inputHash: armData.inputHash,
        text: result.text,
        toolCalls: result.toolCalls,
        observed: observe(cell.item.expected, result.toolCalls, result.text),
        usage: result.usage,
        durationMs: result.durationMs,
      }, null, 1));
    } catch (error) {
      await fs.writeFile(file, JSON.stringify({
        inputHash: armData.inputHash,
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
  process.stdout.write(`ran ${ran}/${cells.length} cells (rest cached), ~${tokens} tokens -> ${out}\n`);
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
      review.push({ id, expected: item.expected, question: item.question, X: await read(x), Y: await read(y) });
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
