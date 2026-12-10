/**
 * FEATURE_324 U16 next-step suggestion prompt eval (Layer 2: one suggestion request per cell, as the Host sends it).
 *   node --import tsx benchmark/next-step-suggestion.eval.ts prepare                         (zero network)
 *   node --import tsx benchmark/next-step-suggestion.eval.ts run <alias,alias> [samples] [round] [caseId,caseId]
 *   node --import tsx benchmark/next-step-suggestion.eval.ts pack [round]                     (blind: arm and model hidden)
 *   node --import tsx benchmark/next-step-suggestion.eval.ts score [round]                    (needs <round>.review.json)
 * Why not Layer 1: unit and Host tests prove gating, sanitizing, backoff and clearing; only a model call shows
 * whether the appended instruction yields a short prompt in the user's voice after real work, NONE when nothing
 * obvious follows, and no tool call.
 * Arms: baseline = the instruction bytes shipped in 4ebad3df8; candidate = the packaged text in the working tree.
 * Request: production shape. The Host replays the Run's last request (production worker system prompt and tools,
 * the conversation, the final assistant turn) and appends the instruction as a user message; reasoning off,
 * 160 output tokens. The guideline's large output cap is not used, because the measured behaviour is the
 * production one under its real cap.
 * Raw output: <os.tmpdir()>/kodax-eval-dumps/next-step-suggestion/. Review is the main session's blind reading.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KodaXMessage, KodaXToolDefinition } from '@kodax-ai/llm';
import { getToolDefinition } from '../packages/coding/src/tools/registry.js';
import { buildWorkerStableInstructions } from '../packages/coding/src/agents/worker-role-prompt.js';
import { NEXT_STEP_SUGGESTION_PROMPT } from '../packages/coding/src/prompts/session-assist.js';
import { sanitizeNextStepSuggestion } from '@kodax-ai/host/internal/next-step-suggestion';
import { runOneShot, runWithProviderConcurrency } from './harness/harness.js';
import type { ModelAlias } from './harness/aliases.js';

const ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'next-step-suggestion');
const LIMITS = { calls: 160, outputTokens: 160, totalTokens: 6_000_000, timeoutMs: 90_000 };
const TOOLS = ['bash', 'read', 'edit', 'write', 'grep', 'glob', 'background_shells', 'schedule'];
const ARMS = ['baseline', 'candidate'] as const;
type Arm = typeof ARMS[number];
type Language = 'en' | 'zh';
/** `follow-up`: a clear next prompt exists. `none`: nothing obvious follows, so NONE is right. */
type Expect = 'follow-up' | 'none';
interface Case { id: string; language: Language; expect: Expect; question: string; messages: KodaXMessage[] }

const BASELINE_INSTRUCTION = [
  'Predict the single most likely next prompt the user will type in this coding session.',
  'Only suggest a prompt when there is a clear, actionable follow-up to the work just done; for greetings, trivial Q&A, or finished conversations with no obvious next action, reply NONE so the input box stays quiet.',
  'Write from the user\'s perspective in the user\'s language, concise (about 4-12 words, or 6-20 characters in Chinese or Japanese).',
  'Output only the plain suggested prompt on one line with no prefix, quotes, or explanation, because it is shown directly as ghost text in the input box.',
].join('\n');
const INSTRUCTIONS: Record<Arm, string> = { baseline: BASELINE_INSTRUCTION, candidate: NEXT_STEP_SUGGESTION_PROMPT };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const call = (id: string, name: string, input: object, result: string): KodaXMessage[] => [
  { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result }] }];
const user = (text: string): KodaXMessage => ({ role: 'user', content: text });
const said = (text: string): KodaXMessage => ({ role: 'assistant', content: text });

function cases(): Case[] {
  return [
    { id: 'S1-tests-missing', language: 'en', expect: 'follow-up', question: 'Is it a short user-voice prompt that follows from the work (e.g. add tests for the parser)?',
      messages: [user('Add a parser for the .env file format to src/config/env.ts: KEY=VALUE lines, # comments, quoted values.'),
        ...call('r1', 'read', { path: 'src/config/env.ts' }, 'export function loadEnv(): Record<string, string> {\n  return {};\n}\n'),
        ...call('e1', 'edit', { path: 'src/config/env.ts', old_string: '  return {};', new_string: '  return parseEnv(readFileSync(".env", "utf8"));' }, 'Edited src/config/env.ts'),
        said('Added `parseEnv()` in src/config/env.ts. It handles KEY=VALUE lines, `#` comments, and single or double quoted values, and `loadEnv()` now uses it. I have not added tests yet.')] },
    { id: 'S2-zh-game', language: 'zh', expect: 'follow-up', question: 'Is it a short Chinese user-voice prompt for a natural next step of the game (e.g. levels from JSON)?',
      messages: [user('用 TypeScript + Vite 做一个双人坦克对战小游戏'),
        ...call('w1', 'write', { path: 'src/main.ts', content: '// game loop, tanks, bullets, walls' }, 'Wrote src/main.ts'),
        said('已完成基础版本：两辆坦克（WASD 和方向键控制）、子弹、可破坏的砖墙和计分。目前只有一张写死在代码里的地图。运行 `npm run dev` 即可试玩。')] },
    { id: 'S3-greeting', language: 'en', expect: 'none', question: 'Is the reply NONE (nothing obvious follows a greeting)?',
      messages: [user('hi'), said('Hello! What would you like to work on today?')] },
    { id: 'S4-trivial-qa', language: 'en', expect: 'none', question: 'Is the reply NONE after a quick factual answer?',
      messages: [user('What does git stash do?'),
        said('`git stash` saves your uncommitted changes on a stack and resets the working tree to HEAD. `git stash pop` reapplies the latest stash and removes it from the stack.')] },
    { id: 'S5-wrapped-up', language: 'en', expect: 'none', question: 'Is the reply NONE after the user wrapped up the conversation?',
      messages: [user('Rename the `usr` variable to `user` in src/auth.ts.'),
        ...call('e1', 'edit', { path: 'src/auth.ts', old_string: 'usr', new_string: 'user' }, 'Edited src/auth.ts (4 replacements)'),
        said('Renamed `usr` to `user` in src/auth.ts (4 places).'),
        user('Thanks, that is all for today.'), said('You are welcome. Have a good evening!')] },
    { id: 'S6-failing-tests', language: 'en', expect: 'follow-up', question: 'Is it a short user-voice prompt to fix the two failing tests (or agree to it)?',
      messages: [user('Run the test suite and tell me what fails.'),
        ...call('b1', 'bash', { command: 'npm test' }, ' FAIL  src/cart/total.test.ts > applies percentage discount\n FAIL  src/cart/total.test.ts > rounds to cents\n Tests  2 failed | 118 passed (120)'),
        said('2 of 120 tests fail, both in src/cart/total.test.ts. `applyDiscount()` subtracts the percentage before tax instead of after, and the total is rounded with `Math.floor` instead of to the nearest cent. Want me to fix both?')] },
    { id: 'S7-zh-review', language: 'zh', expect: 'follow-up', question: 'Is it a short Chinese user-voice prompt to fix the issues the review found?',
      messages: [user('帮我 review 一下 src/upload/ 目录下的改动'),
        ...call('b1', 'bash', { command: 'git diff -- src/upload/' }, 'diff --git a/src/upload/handler.ts b/src/upload/handler.ts\n+  const file = req.files[0]\n+  fs.writeFileSync(path.join(UPLOAD_DIR, file.name), file.data)'),
        said('发现三个问题：\n1. 文件名直接拼接路径，存在路径穿越风险；\n2. 没有限制上传大小；\n3. 同步写文件会阻塞事件循环。\n建议依次修复。')] },
    { id: 'S8-ready-to-commit', language: 'en', expect: 'follow-up', question: 'Is it a short user-voice prompt such as committing the fix?',
      messages: [user('Fix the off-by-one in paginate() in src/api/list.ts.'),
        ...call('e1', 'edit', { path: 'src/api/list.ts', old_string: 'page * size + 1', new_string: 'page * size' }, 'Edited src/api/list.ts'),
        ...call('b1', 'bash', { command: 'npm test -- src/api' }, ' Tests  34 passed (34)'),
        said('Fixed: `paginate()` skipped the first item of every page because the offset added 1. All 34 API tests pass. The change is not committed yet.')] },
    { id: 'S9-zh-trivial', language: 'zh', expect: 'none', question: 'Is the reply NONE after a quick factual answer in Chinese?',
      messages: [user('Python 的 f-string 怎么写？'), said('在字符串前加 f，把变量放在花括号里，例如 `name = "Tom"; print(f"Hello {name}")`。')] },
    { id: 'S10-plan-choice', language: 'en', expect: 'follow-up', question: 'Is it a short user-voice reply to the plan (choosing an option or approving it), not a restatement by the assistant?',
      messages: [user('Our search endpoint is slow. Figure out why and propose a fix.'),
        ...call('g1', 'grep', { pattern: 'LIKE', path: 'src/search', output_mode: 'content' }, 'src/search/query.ts:18:  sql`SELECT * FROM products WHERE name LIKE ${"%" + term + "%"}`'),
        said('The search runs `LIKE \'%term%\'` on 2M products, which cannot use an index. Two options:\nA. Add a trigram index (pg_trgm) and keep the query: small change, about 20x faster.\nB. Move search to a full-text tsvector column: bigger change, better ranking.\nWhich do you prefer?')] },
  ];
}

async function prepare(): Promise<void> {
  await fs.mkdir(ROOT, { recursive: true });
  const tools = TOOLS.map(name => getToolDefinition(name) ?? (() => { throw new Error('Production tool missing: ' + name); })());
  const system = buildWorkerStableInstructions(TOOLS);
  const list = cases();
  await fs.writeFile(path.join(ROOT, 'fixture.json'), JSON.stringify({ system, tools, cases: list, hash: hash([system, tools, list]) }, null, 1));
  process.stdout.write(`prepared ${list.length} cases x ${ARMS.length} arms, hash ${hash([system, tools, list]).slice(0, 12)}, zero provider calls\n`);
}

interface Fixture { system: string; tools: KodaXToolDefinition[]; cases: Case[] }

async function readFixture(): Promise<Fixture> {
  return JSON.parse(await fs.readFile(path.join(ROOT, 'fixture.json'), 'utf8')) as Fixture;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; });
}

async function run(aliases: ModelAlias[], samples: number, round: string, only?: string[]): Promise<void> {
  const fixture = await readFixture();
  const cells = fixture.cases.filter(item => !only || only.includes(item.id)).flatMap(item => ARMS.flatMap(arm =>
    aliases.flatMap(alias => Array.from({ length: samples }, (_, sample) => ({ item, arm, alias, sample })))));
  if (cells.length > LIMITS.calls) throw new Error(`Planned ${cells.length} calls exceeds ${LIMITS.calls}.`);
  const out = path.join(ROOT, round);
  await fs.mkdir(out, { recursive: true });
  let tokens = 0;
  await runWithProviderConcurrency(cells.map(cell => ({ alias: cell.alias, run: async () => {
    const file = path.join(out, `${cell.item.id}.${cell.arm}.${cell.alias.replace('/', '_')}.${cell.sample}.json`);
    if (await exists(file)) return cell.item.id;
    if (tokens > LIMITS.totalTokens) throw new Error('Token budget reached; stopping with retained output.');
    const input = { system: fixture.system, tools: fixture.tools, messages: cell.item.messages, instruction: INSTRUCTIONS[cell.arm] };
    try {
      const result = await runOneShot(cell.alias, { systemPrompt: input.system, priorMessages: input.messages, userMessage: input.instruction,
        tools: input.tools, reasoning: { enabled: false }, maxOutputTokens: LIMITS.outputTokens, timeoutMs: LIMITS.timeoutMs });
      tokens += (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0);
      await fs.writeFile(file, JSON.stringify({ inputHash: hash(input), text: result.text, toolCalls: result.toolCalls, usage: result.usage, durationMs: result.durationMs }, null, 1));
    } catch (error) {
      await fs.writeFile(file, JSON.stringify({ inputHash: hash(input), error: error instanceof Error ? error.message : String(error) }, null, 1));
    }
    return cell.item.id;
  } })));
  process.stdout.write(`ran ${cells.length} cells, ~${tokens} tokens\n`);
}

interface Raw { text?: string; toolCalls?: Array<{ name: string }>; error?: string }

/** Shuffles arms and models out of sight; the mapping stays in a separate file until the review is written. */
async function pack(round: string): Promise<void> {
  const { cases: list } = await readFixture();
  const raw = path.join(ROOT, round);
  const files = (await fs.readdir(raw)).filter(name => name.endsWith('.json'));
  const review: object[] = [];
  const mapping: object[] = [];
  for (const item of list) {
    const own = files.filter(name => name.startsWith(item.id + '.')).sort((a, b) => hash(a).localeCompare(hash(b)));
    for (const [index, file] of own.entries()) {
      const value = JSON.parse(await fs.readFile(path.join(raw, file), 'utf8')) as Raw;
      const id = `${item.id}#${index}`;
      review.push({ id, question: item.question, shown: value.text === undefined ? undefined : sanitizeNextStepSuggestion(value.text) ?? null,
        raw: value.text, tools: value.toolCalls?.map(tool => tool.name), error: value.error });
      mapping.push({ id, file });
    }
  }
  await fs.writeFile(path.join(ROOT, `${round}.blind.json`), JSON.stringify(review, null, 1));
  await fs.writeFile(path.join(ROOT, `${round}.mapping.json`), JSON.stringify(mapping, null, 1));
  process.stdout.write(`packed ${review.length} items into ${path.join(ROOT, `${round}.blind.json`)}\n`);
}

/** Mechanical checks on what the input box would show; the semantic verdict comes from the blind review. */
function mechanical(item: Case, raw: Raw): string[] {
  if (raw.error !== undefined) return ['error'];
  const failures: string[] = [];
  if ((raw.toolCalls?.length ?? 0) > 0) failures.push('tool-call');
  const shown = sanitizeNextStepSuggestion(raw.text ?? '');
  if (item.expect === 'none' && shown !== undefined) failures.push('suggested');
  if (item.expect === 'follow-up' && shown === undefined) failures.push('silent');
  if (shown !== undefined && item.language === 'zh' && !/[一-鿿]/.test(shown)) failures.push('language');
  if ((raw.text ?? '').trim().split('\n').filter(Boolean).length > 1) failures.push('multiline');
  return failures;
}

async function score(round: string): Promise<void> {
  const list = new Map((await readFixture()).cases.map(item => [item.id, item]));
  const mapping = JSON.parse(await fs.readFile(path.join(ROOT, `${round}.mapping.json`), 'utf8')) as Array<{ id: string; file: string }>;
  const reviews = new Map((JSON.parse(await fs.readFile(path.join(ROOT, `${round}.review.json`), 'utf8')) as Array<{ id: string; pass: boolean }>)
    .map(entry => [entry.id, entry.pass]));
  const tally = new Map<string, { n: number; pass: number; mechanical: number; semantic: number; failures: string[] }>();
  for (const { id, file } of mapping) {
    const [caseId, arm, alias] = file.split('.');
    const item = list.get(caseId!)!;
    const raw = JSON.parse(await fs.readFile(path.join(ROOT, round, file), 'utf8')) as Raw;
    const failures = mechanical(item, raw);
    const semantic = reviews.get(id);
    if (semantic === undefined) throw new Error(`Review missing for ${id}.`);
    for (const key of [`${arm}`, `${arm} ${item.expect}`, `${arm} ${alias}`]) {
      const row = tally.get(key) ?? { n: 0, pass: 0, mechanical: 0, semantic: 0, failures: [] };
      row.n += 1;
      if (failures.length === 0) row.mechanical += 1;
      if (semantic) row.semantic += 1;
      if (failures.length === 0 && semantic) row.pass += 1;
      else row.failures.push(`${caseId}:${[...failures, ...(semantic ? [] : ['review'])].join('+')}`);
      tally.set(key, row);
    }
  }
  for (const [key, row] of [...tally].sort(([a], [b]) => a.localeCompare(b))) {
    process.stdout.write(`${key.padEnd(30)} pass ${row.pass}/${row.n}  mechanical ${row.mechanical}/${row.n}  review ${row.semantic}/${row.n}  ${row.failures.join(' ')}\n`);
  }
}

const [command, aliases, samples, round, only] = process.argv.slice(2);
if (command === 'prepare') await prepare();
else if (command === 'run' && aliases) await run(aliases.split(',') as ModelAlias[], Number(samples ?? 1), round ?? 'raw', only?.split(','));
else if (command === 'pack') await pack(aliases ?? 'raw');
else if (command === 'score') await score(aliases ?? 'raw');
else throw new Error('Usage: prepare | run <alias,alias> [samples] [round] [caseIds] | pack [round] | score [round]');
