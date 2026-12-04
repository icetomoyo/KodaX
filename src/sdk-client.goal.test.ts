import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

class GoalProvider extends KodaXBaseProvider {
  readonly name = 'product-goal-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_GOAL_TEST_KEY', model: 'product-goal-test', supportsThinking: false,
  };
  async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
    requests.push(structuredClone(messages));
    await gate;
    return { textBlocks: [{ type: 'text', text: 'Acknowledged.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
/** While set, provider calls wait for it. */
let gate: Promise<void> | undefined;
// Background learning-review frames reach the provider as JSON judge prompts;
// only rounds carrying the warm-up user text are conversational.
function conversationalRequests(): number {
  return requests.filter((messages) =>
    messages.some((message) => typeof message.content === 'string' && message.content.startsWith('Warm up')),
  ).length;
}
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-goal-'));
  requests = [];
  registerModelProvider('product-goal-test', () => new GoalProvider());
  vi.stubEnv('KODAX_PRODUCT_GOAL_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'product-goal-test' });
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function warmedSession(text: string): Promise<string> {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const round = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'warmup', text });
  await runtime.runs.await(round.runId!);
  return session.id;
}

it('keeps one goal state with explicit lifecycle conflicts', async () => {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });

  expect(await runtime.sessions.readGoal(session.id)).toBeNull();
  const round = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'warmup', text: 'Warm up the session.' });
  await runtime.runs.await(round.runId!);

  const created = await runtime.sessions.createGoal({ sessionId: session.id, objective: 'Ship v2 release', tokenBudget: 50_000 });
  expect(created.status).toBe('active');
  expect(created.objective).toBe('Ship v2 release');
  expect(created.tokenBudget).toBe(50_000);

  // Reading it back shows the same goal and budget, without any run started.
  const mirrored = await runtime.sessions.readGoal(session.id);
  expect(mirrored).toMatchObject({ id: created.id, objective: created.objective, status: 'active', tokenBudget: 50_000 });
  expect(conversationalRequests()).toBe(1);

  // Budget rules stay the domain's: non-positive budgets are rejected.
  await expect(runtime.sessions.createGoal({ sessionId: session.id, objective: 'bad', tokenBudget: 0 }))
    .rejects.toMatchObject({ code: 'invalid_params' });
  // A second goal cannot replace an active one.
  await expect(runtime.sessions.createGoal({ sessionId: session.id, objective: 'another' }))
    .rejects.toMatchObject({ code: 'conflict' });

  const paused = await runtime.sessions.pauseGoal(session.id);
  expect(paused.status).toBe('paused');
  expect((await runtime.sessions.readGoal(session.id))?.status).toBe('paused');
  await expect(runtime.sessions.pauseGoal(session.id)).rejects.toMatchObject({ code: 'conflict' });

  const resumed = await runtime.sessions.resumeGoal(session.id);
  expect(resumed.status).toBe('active');
  await expect(runtime.sessions.resumeGoal(session.id)).rejects.toMatchObject({ code: 'conflict' });

  await runtime.sessions.clearGoal(session.id);
  expect(await runtime.sessions.readGoal(session.id)).toBeNull();
  await expect(runtime.sessions.clearGoal(session.id)).rejects.toMatchObject({ code: 'conflict' });

  // After clearing, a new goal can be created and no run ever started.
  const recreated = await runtime.sessions.createGoal({ sessionId: session.id, objective: 'Fresh start' });
  expect(recreated.tokenBudget).toBeNull();
  // Goal commands never started or resurrected a Run (background
  // learning-review frames are excluded from the count).
  expect(conversationalRequests()).toBe(1);
}, 60_000);

it('gives a Session with no conversation a goal that its first Run pursues', async () => {
  const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const created = await runtime.sessions.createGoal({ sessionId: session.id, objective: 'Ship v2 release' });
  expect(await runtime.sessions.readGoal(session.id)).toMatchObject({ id: created.id, status: 'active' });
  expect(conversationalRequests()).toBe(0);

  const round = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'first', text: 'Warm up the session.' });
  await runtime.runs.await(round.runId!);
  const continued = requests.some(messages => messages.some(message => typeof message.content === 'string'
    && message.content.startsWith('Continue working toward the active session goal.')));
  expect(continued).toBe(true);
  expect((await runtime.sessions.readGoal(session.id))?.id).toBe(created.id);
}, 60_000);

it('counts usage spent outside the Session against the goal, and resumes a budget-limited goal with a larger budget', async () => {
  const sessionId = await warmedSession('Warm up.');
  await runtime.sessions.createGoal({ sessionId, objective: 'Coordinate the release', tokenBudget: 1_000 });

  await runtime.sessions.chargeGoal({ sessionId, tokens: 400 });
  expect(await runtime.sessions.readGoal(sessionId)).toMatchObject({ status: 'active', tokensUsed: 400 });
  await runtime.sessions.chargeGoal({ sessionId, tokens: 600 });
  expect(await runtime.sessions.readGoal(sessionId)).toMatchObject({ status: 'budget_limited', tokensUsed: 1_000 });
  await expect(runtime.sessions.chargeGoal({ sessionId, tokens: 0 })).rejects.toMatchObject({ code: 'invalid_params' });

  await expect(runtime.sessions.resumeGoal(sessionId)).rejects.toMatchObject({ code: 'conflict' });
  await expect(runtime.sessions.resumeGoal(sessionId, { tokenBudget: 1_000 })).rejects.toMatchObject({ code: 'conflict' });
  expect(await runtime.sessions.resumeGoal(sessionId, { tokenBudget: 3_000 }))
    .toMatchObject({ status: 'active', tokenBudget: 3_000, tokensUsed: 1_000 });

  await runtime.sessions.clearGoal(sessionId);
  await expect(runtime.sessions.chargeGoal({ sessionId, tokens: 1 })).rejects.toMatchObject({ code: 'conflict' });
}, 60_000);

it('adds usage charged while the Session runs once its Run settles', async () => {
  const sessionId = await warmedSession('Warm up.');
  await runtime.sessions.createGoal({ sessionId, objective: 'Coordinate the release' });
  let release!: () => void;
  gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const round = await runtime.runs.acceptInput({ sessionId, inputId: 'busy', text: 'Warm up again.' });
    await vi.waitFor(() => expect(conversationalRequests()).toBe(2));
    await runtime.sessions.chargeGoal({ sessionId, tokens: 250 });
    expect((await runtime.sessions.readGoal(sessionId))?.tokensUsed).toBe(0);
    release();
    gate = undefined;
    await runtime.runs.await(round.runId!);
  } finally {
    release();
    gate = undefined;
  }
  expect((await runtime.sessions.readGoal(sessionId))?.tokensUsed).toBe(250);
}, 60_000);

it('keeps an explicit order when two goals are created concurrently', async () => {
  const sessionId = await warmedSession('Warm up.');

  const settled = await Promise.allSettled([
    runtime.sessions.createGoal({ sessionId, objective: 'Winner from caller one' }),
    runtime.sessions.createGoal({ sessionId, objective: 'Winner from caller two' }),
  ]);
  const fulfilled = settled.filter((outcome) => outcome.status === 'fulfilled');
  const rejected = settled.filter((outcome) => outcome.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  const winner = fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof runtime.sessions.createGoal>>>;
  const loser = rejected[0] as PromiseRejectedResult;
  expect(loser.reason).toMatchObject({ code: 'conflict' });
  const goal = await runtime.sessions.readGoal(sessionId);
  expect(goal?.id).toBe(winner.value.id);
  expect(conversationalRequests()).toBe(1);
}, 60_000);

it('does not resurrect runs from an active goal after a Host restart', async () => {
  const sessionId = await warmedSession('Warm up.');
  await runtime.sessions.createGoal({ sessionId, objective: 'Survives restarts without running' });

  // Restart over the same storage root: the active goal must persist
  // for readers but must not start or resurrect any Run on its own.
  await runtime.close();
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'product-goal-test' });

  const goal = await runtime.sessions.readGoal(sessionId);
  expect(goal).toMatchObject({ objective: 'Survives restarts without running', status: 'active' });
  expect(conversationalRequests()).toBe(1);
  const fresh = await runtime.sessions.readGoal(sessionId);
  expect(fresh?.id).toBe(goal?.id);
  expect(conversationalRequests()).toBe(1);
}, 60_000);
