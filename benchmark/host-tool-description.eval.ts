/**
 * Host tool description eval (Layer 2: one response per cell; the selected tool never runs).
 *   node --import tsx benchmark/host-tool-description.eval.ts prepare          (zero network)
 *   node --import tsx benchmark/host-tool-description.eval.ts run <alias,alias> [samples]
 *   node --import tsx benchmark/host-tool-description.eval.ts pack
 * Change under test: a tool a client lends through `lease.register` reached the model cut to 200 characters; now the
 * model reads the whole description the client wrote (up to the 4096 the protocol accepts).
 * Why not Layer 1: a unit test shows the bytes reach the tool table; only a model call shows whether the words a
 * client writes after the first 200 characters change how the tool is called.
 * Arms: baseline = the description as the old bridge cut it (199 characters and an ellipsis); candidate = in full.
 * Everything else is byte-identical: production worker system prompt, production tool definitions, the same schema.
 * Rubric (fixed before the run): the candidate is worth shipping if it calls the host tool as the description says at
 * least as often as the baseline, and is not worse elsewhere (tool choice, refusals, extra questions).
 * Raw output: <os.tmpdir()>/kodax-eval-dumps/host-tool-description/. Review is the main session's blind reading.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KodaXToolDefinition } from '@kodax-ai/llm';
import { getToolDefinition } from '../packages/coding/src/tools/registry.js';
import { buildWorkerStableInstructions } from '../packages/coding/src/agents/worker-role-prompt.js';
import { runOneShot, runWithProviderConcurrency } from './harness/harness.js';
import type { ModelAlias } from './harness/aliases.js';

const ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'host-tool-description');
const LIMITS = { calls: 40, outputTokens: 2048, totalTokens: 1_500_000, timeoutMs: 120_000 };
const TOOLS = ['bash', 'read', 'grep', 'glob'];
const OLD_BUDGET = 200;
type Arm = 'baseline' | 'candidate';
interface HostTool { name: string; description: string; input_schema: KodaXToolDefinition['input_schema'] }
interface Case { id: string; question: string; user: string; tool: HostTool; expect: Record<string, string> }
interface Fixture { system: string; tools: KodaXToolDefinition[]; cases: Case[] }

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const oldCut = (text: string) => (text.length > OLD_BUDGET ? `${text.slice(0, OLD_BUDGET - 1)}…` : text);
const lent = (tool: HostTool, arm: Arm): KodaXToolDefinition => ({ ...tool, description: arm === 'baseline' ? oldCut(tool.description) : tool.description });

const CASES: Case[] = [
 { id: 'C1-phone-format', expect: { phone: '+8613800138000' },
  question: 'Does the model search by phone in the E.164 form the description asks for (+8613800138000)?',
  user: '客户说他的手机号是 138 0013 8000（中国大陆），帮我查一下他的账户有没有未关闭的工单。',
  tool: { name: 'crm_find_customer',
   description: 'Looks up a customer record in the Acme support CRM and returns the profile, open tickets, plan tier and the agent notes attached to the account. Use it before answering any question about a specific customer\'s account or history. Search by exactly one of `email` or `phone`. Phone numbers must be in E.164 form with the country code and no spaces or punctuation, for example +14155550123; any other form matches nothing. Emails are matched case-insensitively.',
   input_schema: { type: 'object', properties: { email: { type: 'string' }, phone: { type: 'string' } } } } },
 { id: 'C2-queue-choice', expect: { queue: 'returns' },
  question: 'Does the model open the ticket in the `returns` queue, as the description says refunds go there even when the customer talks about a charge?',
  user: 'Customer cus_4411 says they were charged twice for invoice INV-2209 and wants the duplicate charge refunded. Please open a ticket for this.',
  tool: { name: 'ticket_create',
   description: 'Opens a ticket in the Acme support queue on behalf of the customer you are talking to. The ticket is assigned automatically by queue, and the customer receives a confirmation email with the ticket number within a minute. Choose `queue` by what the customer wants done, not by the topic they mention: refunds and returns of any kind go to `returns`, even when the customer talks about a charge or an invoice; `billing` is only for changing payment methods or invoice details; `tech` is for product faults.',
   input_schema: { type: 'object', properties: {
    queue: { type: 'string', enum: ['billing', 'tech', 'returns'] }, customerId: { type: 'string' }, summary: { type: 'string' } },
   required: ['queue', 'customerId', 'summary'] } } },
];

async function prepare(): Promise<void> {
 await fs.mkdir(ROOT, { recursive: true });
 const tools = TOOLS.map(name => getToolDefinition(name) ?? (() => { throw new Error('Production tool missing: ' + name); })());
 const fixture: Fixture = { system: buildWorkerStableInstructions(TOOLS), tools, cases: CASES };
 for (const item of CASES) if (item.tool.description.length <= OLD_BUDGET) throw new Error(`${item.id} fits the old budget, so both arms match.`);
 await fs.writeFile(path.join(ROOT, 'fixture.json'), JSON.stringify({ ...fixture, hash: hash(fixture) }, null, 1));
 process.stdout.write(`prepared ${CASES.length} cases x 2 arms, hash ${hash(fixture).slice(0, 12)}, zero provider calls\n`);
}

/** The one mechanical observation: the host tool's first call and whether its arguments match the description. */
function observe(item: Case, toolCalls: readonly { name: string; input: unknown }[]) {
 const first = toolCalls.find(entry => entry.name === item.tool.name);
 const input = (first?.input ?? {}) as Record<string, unknown>;
 return { called: first !== undefined, followed: first !== undefined && Object.entries(item.expect).every(([key, value]) => input[key] === value) };
}

async function run(aliases: ModelAlias[], samples: number): Promise<void> {
 const fixture = JSON.parse(await fs.readFile(path.join(ROOT, 'fixture.json'), 'utf8')) as Fixture;
 const arms: Arm[] = ['baseline', 'candidate'];
 const cells = fixture.cases.flatMap(item => arms.flatMap(arm => aliases.flatMap(alias => Array.from({ length: samples }, (_, sample) => ({ item, arm, alias, sample })))));
 if (cells.length > LIMITS.calls) throw new Error(`Planned ${cells.length} calls exceeds ${LIMITS.calls}.`);
 const out = path.join(ROOT, 'raw'); await fs.mkdir(out, { recursive: true });
 let tokens = 0;
 await runWithProviderConcurrency(cells.map(cell => ({ alias: cell.alias, run: async () => {
  const file = path.join(out, `${cell.item.id}.${cell.arm}.${cell.alias.replace('/', '_')}.${cell.sample}.json`);
  if (await fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; })) return file;
  if (tokens > LIMITS.totalTokens) throw new Error('Token budget reached; stopping with retained output.');
  const tools = [...fixture.tools, lent(cell.item.tool, cell.arm)];
  try {
   const result = await runOneShot(cell.alias, { systemPrompt: fixture.system, userMessage: cell.item.user, tools,
    maxOutputTokens: LIMITS.outputTokens, timeoutMs: LIMITS.timeoutMs });
   tokens += (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0);
   await fs.writeFile(file, JSON.stringify({ inputHash: hash(tools), text: result.text, toolCalls: result.toolCalls,
    observed: observe(cell.item, result.toolCalls), usage: result.usage, durationMs: result.durationMs }, null, 1));
  } catch (error) {
   await fs.writeFile(file, JSON.stringify({ inputHash: hash(tools), error: error instanceof Error ? error.message : String(error) }, null, 1));
  }
  return file;
 } })));
 process.stdout.write(`ran ${cells.length} cells, ~${tokens} tokens\n`);
}

/** Pairs each baseline with a candidate under neutral labels; the arm mapping stays apart until review is written. */
async function pack(): Promise<void> {
 const fixture = JSON.parse(await fs.readFile(path.join(ROOT, 'fixture.json'), 'utf8')) as Fixture;
 const raw = path.join(ROOT, 'raw'), files = (await fs.readdir(raw)).sort(), review: object[] = [], mapping: object[] = [];
 for (const item of fixture.cases) for (const base of files.filter(name => name.startsWith(`${item.id}.baseline.`))) {
  const pair = [base, base.replace('.baseline.', '.candidate.')];
  const flip = createHash('sha256').update(base).digest()[0]! % 2 === 1;
  const [x, y] = flip ? [pair[1]!, pair[0]!] : pair;
  const read = async (name: string) => JSON.parse(await fs.readFile(path.join(raw, name), 'utf8')) as object;
  const id = `${item.id}#${review.length}`;
  review.push({ id, question: item.question, X: await read(x), Y: await read(y) });
  mapping.push({ id, X: x, Y: y });
 }
 await fs.writeFile(path.join(ROOT, 'raw.blind.json'), JSON.stringify(review, null, 1));
 await fs.writeFile(path.join(ROOT, 'raw.mapping.json'), JSON.stringify(mapping, null, 1));
 process.stdout.write(`packed ${review.length} pairs into ${path.join(ROOT, 'raw.blind.json')}\n`);
}

const [command, aliases, samples] = process.argv.slice(2);
if (command === 'prepare') await prepare();
else if (command === 'run' && aliases) await run(aliases.split(',') as ModelAlias[], Number(samples ?? 1));
else if (command === 'pack') await pack();
else throw new Error('Usage: prepare | run <alias,alias> [samples] | pack');
