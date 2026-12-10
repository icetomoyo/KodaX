import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolUseBlock, type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import {
  createRequestId, type HostCallParams, type HostSessionView, type KodaXHostClient,
} from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';

/** First scripted Provider turn raises one tool call; later turns answer in plain text. */
class InteractionProvider extends KodaXBaseProvider {
  readonly name = 'product-interactions-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_INTERACTIONS_TEST_KEY', model: 'product-interactions-test', supportsThinking: false,
  };
  constructor(private readonly script: () => KodaXToolUseBlock[]) { super(); }
  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
    // A Run start drains the previous Run's background learning review, a single JSON user message.
    // Counting it would let it take the first-turn slot of the Run that races it.
    const [only] = messages;
    if (messages.length === 1 && only!.role === 'user' && typeof only!.content === 'string' && only!.content.startsWith('{')) {
      return { textBlocks: [{ type: 'text', text: '{}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
    exposedTools.push(tools.map(tool => tool.name));
    requests.push(structuredClone(messages));
    return requests.length === 1
      ? { textBlocks: [], thinkingBlocks: [], toolBlocks: this.script(), stopReason: 'tool_use' }
      : { textBlocks: [{ type: 'text', text: 'Follow-up complete.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

type Client = KodaXHostClient<'local'>;
type View = HostSessionView<'local'>;
type Interaction = View['interactions'][number];
type Response = HostCallParams<'interaction.respond'>['response'];
type SettingsPatch = HostCallParams<'session.settings.update'>['patch'];

let homeDir: string;
let scriptedToolCall: () => KodaXToolUseBlock[] = () => [];
let requests: KodaXMessage[][] = [];
let exposedTools: string[][] = [];
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
let paths: ReturnType<typeof resolveRuntimeDaemonPaths>;
let first: Client;
let second: Client;
let reconnect: Client | undefined;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-product-interactions-'));
  requests = [];
  exposedTools = [];
  scriptedToolCall = () => [];
  registerModelProvider('product-interactions-test', () => new InteractionProvider(() => scriptedToolCall()));
  vi.stubEnv('KODAX_PRODUCT_INTERACTIONS_TEST_KEY', 'test-only');
  await startHost();
});

async function startHost(userInputTimeoutMs?: number): Promise<void> {
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-interactions-test', userInputTimeoutMs });
  paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated interactions Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-interactions-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  first = await connectTestHost(host, paths);
  second = await connectTestHost(host, paths);
}

async function stopHost(): Promise<void> {
  reconnect?.close();
  reconnect = undefined;
  first.close();
  second.close();
  await host.close();
  await runtime.close();
}

afterEach(async () => {
  await stopHost();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function createSession(settings?: SettingsPatch): Promise<string> {
  const { session } = await first.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  if (settings !== undefined) await updateSettings(first, session.id, settings);
  return session.id;
}

async function updateSettings(client: Client, sessionId: string, patch: SettingsPatch): Promise<void> {
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch });
}

async function submit(sessionId: string, inputId: string, text: string): Promise<string> {
  const { input } = await first.call('input.submit', { requestId: inputId, sessionId, text });
  if (input.runId === undefined) throw new Error(`Input ${inputId} started no Run.`);
  return input.runId;
}

async function startTool(sessionId: string, inputId: string, tool: string, input: Record<string, unknown>, text: string): Promise<string> {
  return (await first.call('run.startTool', { requestId: inputId, sessionId, tool, input, text })).run.id;
}

async function pending(client: Client, sessionId: string): Promise<readonly Interaction[]> {
  return (await client.call('interaction.list', { sessionId })).items;
}

async function respond(client: Client, interactionId: string, response: Response): Promise<string> {
  return (await client.call('interaction.respond', { requestId: createRequestId(), interactionId, response })).status;
}

async function stop(client: Client, sessionId: string, runId: string): Promise<void> {
  await client.call('session.cancel', { requestId: createRequestId(), sessionId, ifRunId: runId });
}

async function observe(client: Client, sessionId: string, views: View[]) {
  return client.observeSession(sessionId, { onView: view => views.push(view) });
}

function pendingOfKind<Kind extends Interaction['kind']>(views: readonly View[], kind: Kind): Extract<Interaction, { kind: Kind }> | undefined {
  for (const view of views) {
    const found = view.interactions.find((item): item is Extract<Interaction, { kind: Kind }> => item.kind === kind);
    if (found) return found;
  }
  return undefined;
}

function questionToolCall(): KodaXToolUseBlock {
  return {
    type: 'tool_use',
    id: 'call-question-1',
    name: 'ask_user_question',
    input: {
      question: 'Deploy the release now?',
      options: [{ label: 'Ship it', value: 'ship' }, { label: 'Hold', value: 'hold' }],
    },
  };
}

// v2 keeps no agent mode: AMA is the only one, so these rows no longer set it.
it.each(['absent', 'legacy', 'cleared', 'accept-edits', 'plan'] as const)(
  'uses the Host effective permission default for questions (%s) without saving an override', async (mode) => {
    scriptedToolCall = () => [questionToolCall()];
    const legacyId = `legacy-${randomUUID()}`;
    if (mode === 'legacy') {
      const storage = new FileSessionStorage({ sessionsDir: path.join(homeDir, '.kodax', 'sessions'),
        configHome: path.join(homeDir, '.kodax') });
      await storage.createGenerated(legacyId, { title: 'Saved without a permission override', gitRoot: homeDir,
        messages: [{ role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }] });
    }
    const sessionId = mode === 'legacy' ? (await first.call('session.get', { sessionId: legacyId })).session.id
      : await createSession();
    if (mode === 'cleared') {
      await updateSettings(first, sessionId, { permissionMode: 'plan' });
      await updateSettings(first, sessionId, { permissionMode: null });
    } else if (mode !== 'absent' && mode !== 'legacy') await updateSettings(first, sessionId, { permissionMode: mode });
    const views: View[] = [];
    const observation = await observe(second, sessionId, views);
    const runId = await submit(sessionId, 'default-question', 'Ask me.');
    let settled = false;
    try {
      await expect.poll(() => views.at(-1)?.interactions[0], { timeout: 15_000 }).toBeTruthy();
      const question = views.at(-1)!.interactions[0]!;
      expect(question.kind).toBe('question');
      expect(views.at(-1)!.settings.permissionMode).toBe(mode === 'plan' ? 'plan' : 'accept-edits');
      await respond(second, question.id, { kind: 'question', answer: 'hold' });
      expect(await runtime.runs.await(runId)).toMatchObject({ phase: 'completed' });
      settled = true;
      expect((await first.call('session.settings.get', { sessionId })).settings.permissionMode)
        .toBe(mode === 'absent' || mode === 'legacy' || mode === 'cleared' ? undefined : mode);
      expect((await first.call('config.get', {})).config).not.toHaveProperty('permissionMode');
    } finally {
      observation.close();
      if (!settled) await stop(first, sessionId, runId);
    }
  },
);

async function planApproval(sessionId: string) {
  let approval: Interaction | undefined;
  await expect.poll(async () => {
    approval = (await pending(second, sessionId)).find(item => item.kind === 'permission');
    return approval !== undefined;
  }, { timeout: 15_000 }).toBe(true);
  if (approval?.kind !== 'permission') throw new Error('Expected plan approval');
  return approval;
}

it('exposes the full plan through both clients and applies only the first approval on the Host', async () => {
  const plan = `Final plan\n${'Review the complete implementation and validation details.\n'.repeat(400)}END OF PLAN`;
  scriptedToolCall = () => [{ type: 'tool_use', id: 'exit-plan', name: 'exit_plan_mode', input: { plan } }];
  const sessionId = await createSession({ permissionMode: 'plan' });
  const runId = await submit(sessionId, 'plan', 'Prepare the plan.');
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
  expect(exposedTools[0]).toContain('exit_plan_mode');
  const approval = await planApproval(sessionId);
  expect(approval.request).toMatchObject({ toolName: 'exit_plan_mode', plan });
  expect((await pending(first, sessionId))[0]).toEqual(approval);
  expect((await first.call('session.settings.get', { sessionId })).settings).toMatchObject({ permissionMode: 'plan' });
  expect(await respond(first, approval.id, { kind: 'permission', decision: { type: 'allow_once' } })).toBe('answered');
  expect(await respond(second, approval.id, { kind: 'permission', decision: { type: 'reject' } })).toBe('already_resolved');
  await runtime.runs.await(runId);
  expect((await second.call('session.settings.get', { sessionId })).settings).toMatchObject({ permissionMode: 'accept-edits' });
  expect(JSON.stringify(requests[1])).toContain('User approved the plan');
});

it.each(['reject', 'dismiss', 'stop'] as const)('keeps Host permission in plan mode after plan approval %s', async action => {
  scriptedToolCall = () => [{ type: 'tool_use', id: 'exit-plan', name: 'exit_plan_mode', input: { plan: 'Review this plan first.' } }];
  const sessionId = await createSession({ permissionMode: 'plan' });
  const runId = await submit(sessionId, `plan-${action}`, 'Prepare the plan.');
  const approval = await planApproval(sessionId);
  if (action === 'stop') await stop(second, sessionId, runId);
  else await respond(second, approval.id, action === 'dismiss' ? { kind: 'dismiss' }
    : { kind: 'permission', decision: { type: 'reject' } });
  await runtime.runs.await(runId);
  expect((await second.call('session.settings.get', { sessionId })).settings).toMatchObject({ permissionMode: 'plan' });
  expect(await respond(first, approval.id, { kind: 'permission', decision: { type: 'allow_once' } })).toBe('already_resolved');
});

it('cancels an explicit tool at its permission boundary through Session Stop', async () => {
  const sessionId = await createSession({ permissionMode: 'accept-edits' });
  const marker = path.join(homeDir, '.kodax', 'direct-stop.txt');
  const runId = await startTool(sessionId, 'direct-write', 'write', { path: marker, content: 'must not write' }, '!write direct-stop.txt');
  await expect.poll(async () => (await pending(second, sessionId)).some(item => item.kind === 'permission')).toBe(true);
  await stop(second, sessionId, runId);
  expect(await runtime.runs.await(runId)).toMatchObject({ phase: 'interrupted' });
  expect((await first.call('run.get', { runId })).run.outcome).toBeDefined();
  await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(requests).toHaveLength(0);
});

it('keeps constrained questions pending after invalid answers and consumes only one valid answer', async () => {
  const sessionId = await createSession({ permissionMode: 'full-access' });
  const runId = await startTool(sessionId, 'constraints', 'ask_user_question', {
    question: 'Choose two', multi_select: true, min_selections: 2, max_selections: 2,
    allow_custom_input: false, options: ['red', 'green', 'blue'].map(value => ({ label: value, value })),
  }, '!ask Choose two');
  await expect.poll(async () => (await pending(second, sessionId)).length).toBe(1);
  const [question] = await pending(second, sessionId);
  for (const answer of [[], ['red'], ['red', 'red'], ['red', 'green', 'blue'], ['red', 'unknown'],
    ['red', { kind: 'customInput' as const, value: 'custom' }], 'red']) {
    await expect(respond(first, question!.id, { kind: 'question', answer }))
      .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    expect((await pending(second, sessionId)).map(item => item.id)).toEqual([question!.id]);
  }
  const winners = await Promise.all([first, second].map(client => respond(client, question!.id,
    { kind: 'question', answer: ['red', 'green'] })));
  expect(winners.filter(status => status === 'answered')).toHaveLength(1);
  expect(await runtime.runs.await(runId)).toMatchObject({ phase: 'completed', result: {
    lastText: expect.stringContaining('"choices":["red","green"]'),
  } });
});

it('shows the same pending question to both clients, accepts only the first answer, and reconnects to it', async () => {
  scriptedToolCall = () => [questionToolCall()];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'full-access' });
  const firstViews: View[] = [];
  const secondViews: View[] = [];
  const firstObservation = await observe(first, sessionId, firstViews);
  const secondObservation = await observe(second, sessionId, secondViews);
  try {
    const runId = await submit(sessionId, 'ask', 'Ask me whether to deploy.');
    await expect.poll(() => pendingOfKind(secondViews, 'question'), { timeout: 15_000 }).toBeTruthy();

    // Both clients see the very same pending interaction identity.
    const question = pendingOfKind(secondViews, 'question')!;
    expect(question.expiresAt).toBeUndefined();
    expect(pendingOfKind(firstViews, 'question')?.id).toBe(question.id);
    expect(question.sessionId).toBe(sessionId);
    expect(question.request.question).toBe('Deploy the release now?');
    expect(question.request.options?.map(option => option.value)).toEqual(['ship', 'hold']);
    expect((await pending(second, sessionId)).map(item => item.id)).toContain(question.id);

    // Closing the presenting client does not settle the Host request.
    firstObservation.close();
    first.close();
    reconnect = await connectTestHost(host, paths);
    const reconnectViews: View[] = [];
    const reconnectObservation = await observe(reconnect, sessionId, reconnectViews);
    try {
      expect(reconnectViews[0]!.interactions.some(item => item.id === question.id)).toBe(true);
    } finally { reconnectObservation.close(); }
    first = await connectTestHost(host, paths);

    // A typed response for a different interaction kind cannot act on this request.
    await expect(respond(second, question.id, { kind: 'permission', decision: { type: 'allow_once' } }))
      .rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    // First valid answer is processed exactly once.
    expect(await respond(first, question.id, { kind: 'question', answer: 'ship' })).toBe('answered');

    await runtime.runs.await(runId);
    const settledRequests = requests.length;
    // The chosen answer entered the conversation exactly once.
    expect(JSON.stringify(requests.at(-1)!)).toContain('"ship"');

    // Late duplicate answers, and late dismissals, are told they came too late and create no work.
    expect(await respond(second, question.id, { kind: 'question', answer: 'hold' })).toBe('already_resolved');
    expect(await respond(second, question.id, { kind: 'dismiss' })).toBe('already_resolved');
    expect(requests.length).toBe(settledRequests);
    await expect.poll(() => secondViews.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
  } finally {
    firstObservation.close();
    secondObservation.close();
  }
}, 60_000);

it.each(['select', 'input', 'multi'] as const)('reports an initial %s prompt failure as a tool error instead of a skip', async kind => {
  const error = new Error('Question UI failed');
  const fail = vi.fn(async (): Promise<never> => { throw error; });
  scriptedToolCall = () => [{ ...questionToolCall(), input: kind === 'select' ? questionToolCall().input
    : kind === 'input' ? { question: 'Name?', kind: 'input' }
      : { question: 'Choices?', questions: [{ question: 'Choose?', options: [{ label: 'Ship', value: 'ship' }] }] } }];
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Ask.',
    options: { events: { askUser: fail, askUserInput: fail, askUserMulti: fail } } });
  try {
    await expect(handle.result).resolves.toMatchObject({ phase: 'completed' });
    expect(fail).toHaveBeenCalledOnce();
    const results = requests.at(-1)!.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(block => block.type === 'tool_result') : []);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ is_error: true, content: expect.stringContaining(error.message) });
    expect(JSON.stringify(results)).not.toContain('unanswered');
    expect(await runtime.userInputs.listPending({ runId: handle.runId })).toEqual([]);
  } finally {
    await runtime.runs.abort(handle.runId);
  }
});

it.each(['select', 'input', 'multi'] as const)('continues the Run with a normal unanswered result on Host %s timeout', async kind => {
  await stopHost();
  await startHost(100);
  scriptedToolCall = () => [{
    ...questionToolCall(),
    input: kind === 'multi'
      ? { question: 'Preferences?', questions: [{ question: 'Color?', options: [{ label: 'Blue', value: 'blue' }], default: 'blue' }] }
      : { ...questionToolCall().input, kind, default: kind === 'input' ? 'suggestion' : 'ship' },
  }];
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Ask an optional question.' });
  await expect(handle.result).resolves.toMatchObject({ phase: 'completed' });
  expect(JSON.stringify(requests.at(-1))).toContain('unanswered');
  expect(JSON.stringify(requests.at(-1))).toContain('timeout');
  expect(JSON.stringify(requests.at(-1))).not.toContain('Operation cancelled by user');
  expect(requests).toHaveLength(2);
});

it.each(['skipped', 'non_interactive'] as const)('skips an ordinary question (%s) and rejects its late reply while a new request is pending', async reason => {
  scriptedToolCall = () => [questionToolCall()];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'full-access' });
  const runId = await submit(sessionId, 'optional-skip', 'Ask.');
  await expect.poll(async () => (await pending(second, sessionId)).length, { timeout: 15_000 }).toBe(1);
  const [old] = await pending(second, sessionId);
  // Timeout remains a Host policy; clients cannot forge it as a skip reason.
  await expect(respond(second, old!.id, { kind: 'skip', reason: 'timeout' } as unknown as Response))
    .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
  expect(await respond(second, old!.id, reason === 'non_interactive' ? { kind: 'skip', reason } : { kind: 'skip' }))
    .toBe('unanswered');
  await expect(runtime.runs.await(runId)).resolves.toMatchObject({ phase: 'completed' });
  expect(JSON.stringify(requests.at(-1))).toContain(reason);

  requests = [];
  scriptedToolCall = () => [questionToolCall()];
  const next = await submit(sessionId, 'new-question', 'Ask again.');
  await expect.poll(async () => (await pending(second, sessionId)).length, { timeout: 15_000 }).toBe(1);
  const [current] = await pending(second, sessionId);
  expect(current!.id).not.toBe(old!.id);
  expect(await respond(second, old!.id, { kind: 'question', answer: 'ship' })).toBe('already_resolved');
  expect((await pending(second, sessionId))[0]!.id).toBe(current!.id);
  await respond(second, current!.id, { kind: 'question', answer: 'hold' });
  await expect(runtime.runs.await(next)).resolves.toMatchObject({ phase: 'completed' });
}, 45_000);

it('returns multi-question answers with arrays, zero selections, and custom input intact', async () => {
  scriptedToolCall = () => [{
    type: 'tool_use',
    id: 'call-question-multi',
    name: 'ask_user_question',
    input: {
      // The tool schema requires `question` even in questions mode; the
      // questions array takes precedence at execution time.
      question: 'Deployment checklist',
      questions: [
        { question: 'Pick many', multi_select: true, options: [{ label: 'Red', value: 'red' }, { label: 'Green', value: 'green' }] },
        { question: 'Pick one', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }], allow_custom_input: true },
      ],
    },
  }];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'full-access' });
  const views: View[] = [];
  const observation = await observe(second, sessionId, views);
  try {
    const runId = await submit(sessionId, 'multi', 'Ask the batch.');
    await expect.poll(() => pendingOfKind(views, 'question_multi') !== undefined, { timeout: 15_000 }).toBe(true);
    const interaction = pendingOfKind(views, 'question_multi')!;
    expect(interaction.request.questions.map(item => item.question)).toEqual(['Pick many', 'Pick one']);

    // A partial map is valid (questions left out are skipped), so only bad answers and unknown questions are refused.
    const invalidAnswers: Array<Record<string, string | string[]>> = [{ 'Pick many': [], 'Pick one': 'unknown' },
      { 'Pick many': [], 'Pick one': 'yes', Extra: 'yes' }];
    for (const answers of invalidAnswers) {
      await expect(respond(first, interaction.id, { kind: 'question_multi', answers }))
        .rejects.toMatchObject({ kodaxCode: 'invalid_params' });
      expect((await pending(second, sessionId))[0]?.id).toBe(interaction.id);
    }

    expect(await respond(first, interaction.id, {
      kind: 'question_multi',
      answers: {
        'Pick many': [], // zero selections stay a valid answer
        'Pick one': { kind: 'customInput', value: 'free-form deployment note' },
      },
    })).toBe('answered');
    expect(await respond(second, interaction.id, {
      kind: 'question_multi', answers: { 'Pick many': ['red'], 'Pick one': 'green' },
    })).toBe('already_resolved');

    await runtime.runs.await(runId);
    const followUp = JSON.stringify(requests.at(-1)!);
    expect(followUp).toContain('free-form deployment note');
    expect(followUp).toContain('Pick many');
  } finally { observation.close(); }
}, 60_000);

it('settles exactly one winner when both clients answer the same question concurrently', async () => {
  scriptedToolCall = () => [{ ...questionToolCall(), id: 'call-question-race' }];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'full-access' });
  const views: View[] = [];
  const observation = await observe(second, sessionId, views);
  try {
    const runId = await submit(sessionId, 'race', 'Ask me the race question.');
    await expect.poll(() => pendingOfKind(views, 'question'), { timeout: 15_000 }).toBeTruthy();
    const question = pendingOfKind(views, 'question')!;

    const statuses = await Promise.all([
      respond(first, question.id, { kind: 'question', answer: 'ship' }),
      respond(second, question.id, { kind: 'question', answer: 'hold' }),
    ]);
    expect([...statuses].sort()).toEqual(['already_resolved', 'answered']);

    await runtime.runs.await(runId);
    await expect.poll(() => views.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
  } finally { observation.close(); }
}, 60_000);

it.each(['dismiss', 'stop'] as const)('settles question %s separately from stopping the Run and rejects late answers', async action => {
  scriptedToolCall = () => [questionToolCall()];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'full-access' });
  const views: View[] = [];
  const observation = await observe(second, sessionId, views);
  try {
    const runId = await submit(sessionId, 'cancel-me', 'Ask then I will cancel.');
    await expect.poll(() => pendingOfKind(views, 'question'), { timeout: 15_000 }).toBeTruthy();
    const question = pendingOfKind(views, 'question')!;

    if (action === 'stop') await stop(second, sessionId, runId);
    else expect(await respond(second, question.id, { kind: 'dismiss', reason: 'changed my mind' })).toBe('unanswered');
    expect(await respond(first, question.id, { kind: 'question', answer: 'ship' })).toBe('already_resolved');

    await expect(runtime.runs.await(runId)).resolves.toMatchObject({
      phase: action === 'stop' ? 'interrupted' : 'completed',
    });
    expect(requests.length).toBe(action === 'stop' ? 1 : 2);
    if (action === 'dismiss') expect(JSON.stringify(requests.at(-1))).toContain('skipped');
    await expect.poll(() => views.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
  } finally { observation.close(); }
}, 60_000);

it('approves one pending permission once, executes the action once, and invalidates late answers', async () => {
  // A write into the project's .kodax/ config directory is an always-confirm
  // path, so accept-edits raises a real permission instead of sandboxing it.
  scriptedToolCall = () => [{
    type: 'tool_use',
    id: 'call-permission-1',
    name: 'write',
    input: { path: path.join(homeDir, '.kodax', 'perm-marker.txt'), content: 'perm-once' },
  }];
  const sessionId = await createSession();
  await runtime.sessions.updateSettings(sessionId, { permissionMode: 'accept-edits', toolMode: 'direct' });
  const marker = path.join(homeDir, '.kodax', 'perm-marker.txt');
  const views: View[] = [];
  const observation = await observe(second, sessionId, views);
  try {
    const runId = await submit(sessionId, 'bash-run', 'Write the marker file.');
    await expect.poll(() => pendingOfKind(views, 'permission') !== undefined, { timeout: 15_000 }).toBe(true);
    const permission = pendingOfKind(views, 'permission')!;
    expect(permission.request.toolName).toBe('write');
    expect(permission.request.inputPreview).toContain('perm-marker.txt');

    // Question answers cannot act on a permission request.
    await expect(respond(first, permission.id, { kind: 'question', answer: 'ship' }))
      .rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    expect(await respond(first, permission.id, { kind: 'permission', decision: { type: 'allow_once' } })).toBe('answered');

    // The other client's duplicate approval, and a late dismissal, come too late.
    expect(await respond(second, permission.id, { kind: 'permission', decision: { type: 'allow_once' } })).toBe('already_resolved');
    expect(await respond(second, permission.id, { kind: 'dismiss' })).toBe('already_resolved');

    await runtime.runs.await(runId);
    expect((await readFile(marker, 'utf8')).trim()).toBe('perm-once');
    await expect.poll(() => views.at(-1)!.interactions.length, { timeout: 15_000 }).toBe(0);
  } finally { observation.close(); }
}, 60_000);
