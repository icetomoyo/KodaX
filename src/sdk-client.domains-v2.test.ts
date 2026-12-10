/**
 * Commands, reviews, prompts and extension commands as a v2 client sees them
 * across the Host boundary, and the command prompt chain the engine runs.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
  type KodaXToolDefinition, type KodaXReasoningRequest, type KodaXProviderStreamOptions,
} from '@kodax-ai/llm';
import { getActiveExtensionRuntime } from '@kodax-ai/coding';
import { createInteractiveContext, executeCommand, type CommandCallbacks } from '@kodax-ai/repl';
import { applyClientSessionMetadata } from '../packages/repl/src/session/client-session.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { createRequestId, type HostCallParams, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { createReplSessionBindings } from './repl-host/sessions.js';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

const PROVIDER = 'product-domains-test';
let requests: KodaXMessage[][] = [];
let requestOptions: { system: string; model?: string; sidecar: boolean }[] = [];
// The AMA Worker carries prompt overlays in its context message instead of the system prompt.
const sentPrompt = (index: number): string => `${requestOptions[index]?.system ?? ''}\n${JSON.stringify(requests[index])}`;
let onProviderRequest: ((messages: KodaXMessage[]) => Promise<void>) | undefined;
class DomainProvider extends KodaXBaseProvider {
  readonly name = PROVIDER;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_DOMAINS_TEST_KEY', model: PROVIDER, supportsThinking: false,
  };
  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string, _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
    requests.push(structuredClone(messages));
    const sidecar = tools.some(tool => tool.name === 'emit_sidecar_verdict');
    requestOptions.push({ system, model: options?.modelOverride, sidecar });
    if (sidecar) return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'sidecar-accept', name: 'emit_sidecar_verdict', input: { verdict: 'accept' } }], stopReason: 'tool_use' };
    await onProviderRequest?.(messages);
    return { textBlocks: [{ type: 'text', text: 'The release gate decisions are preserved.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

type Client = KodaXHostClient<'local'>;
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
const clients: Client[] = [];

beforeEach(async () => {
  homeDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-domains-')));
  requests = [];
  requestOptions = [];
  onProviderRequest = undefined;
  registerModelProvider(PROVIDER, () => new DomainProvider());
  vi.stubEnv('KODAX_PRODUCT_DOMAINS_TEST_KEY', 'test-only');
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: PROVIDER });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await host?.close();
  host = undefined;
  await runtime?.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

/** Serves the runtime on a real local endpoint, so each client crosses the Host boundary. */
async function serve(): Promise<() => Promise<Client>> {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated domains Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-domains-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const served = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  host = served;
  return async () => {
    const client = await connectTestHost(served, paths);
    clients.push(client);
    return client;
  };
}

async function twoClients(): Promise<{ first: Client; second: Client; connect: () => Promise<Client> }> {
  const connect = await serve();
  return { first: await connect(), second: await connect(), connect };
}

async function createSession(client: Client, patch: HostCallParams<'session.settings.update'>['patch'] = {}): Promise<string> {
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  if (Object.keys(patch).length > 0) {
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch });
  }
  return session.id;
}

const fullAccess = { provider: PROVIDER, permissionMode: 'full-access' as const };

async function runOf(answer: { readonly run?: { readonly id: string } }): Promise<string> {
  if (answer.run === undefined) throw new Error(`Expected a Run: ${JSON.stringify(answer)}`);
  return answer.run.id;
}

async function waitRun(client: Client, runId: string) {
  return (await client.call('run.wait', { runId })).run;
}

async function userTexts(client: Client, sessionId: string): Promise<string[]> {
  const { items } = await client.call('history.read', { sessionId });
  return items.filter(item => item.type === 'user').map(item => item.text);
}

it('starts a new session from Host history written by another Client after loading clears the local cache', async () => {
  const { first, second } = await twoClients();
  const sessionId = await createSession(first);
  const context = await createInteractiveContext({ sessionId, gitRoot: homeDir });
  const binding = createReplSessionBindings(first, async () => undefined).sessions;
  const readFirst = binding.read;
  const readSecond = createReplSessionBindings(second, async () => undefined).sessions.read;
  if (readFirst === undefined || readSecond === undefined) throw new Error('The v2 REPL session commands read no Session.');
  const { input } = await second.call('input.submit', { requestId: 'other-client-turn', sessionId, text: 'Remember this conversation.' });
  expect((await waitRun(second, input.runId!)).outcome).toMatchObject({ status: 'completed' });
  const loaded = await readFirst(sessionId);
  applyClientSessionMetadata(context, loaded);
  expect(context.messages).toEqual([]);
  expect(loaded.msgCount).toBeGreaterThan(0);
  let nextId = '';
  const clearHistory = vi.fn();
  const callbacks: CommandCallbacks = {
    ui: { select: async () => undefined, confirm: async () => true, input: async () => undefined },
    exit: () => {}, saveSession: async () => {}, loadSession: async () => 'missing',
    listSessions: async () => {}, printHistory: () => {}, clearHistory,
    confirm: async () => true,
    getSessionStatus: async () => ({ messageCount: (await readFirst(context.sessionId)).msgCount ?? 0 }),
    startNewSession: async () => {
      nextId = await binding.create({ title: 'New session', projectPath: homeDir, surface: 'repl' });
      applyClientSessionMetadata(context, await readFirst(nextId));
    },
  };
  // The REPL prints to the console; the test reads what it said.
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(executeCommand({ command: 'new', args: [] }, context, callbacks,
      { provider: PROVIDER, agentMode: 'ama', thinking: false, reasoningMode: 'off', permissionMode: 'accept-edits' })).resolves.toBe(true);
    expect(context.sessionId).toBe(nextId);
    expect(clearHistory).toHaveBeenCalledOnce();
    expect((await readSecond(nextId)).msgCount ?? 0).toBe(0);
    expect((await readSecond(sessionId)).msgCount).toBe(loaded.msgCount);
    expect(log.mock.calls.flat().join('\n')).not.toContain('already empty');
  } finally {
    log.mockRestore();
  }
});

it('reads a plain editable command draft without execution, hooks, or a committed input', async () => {
  await mkdir(path.join(homeDir, '.kodax', 'commands'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'commands', 'draft.md'),
    '---\nname: draft\nmodel: privileged-model\ncontext: fork\nhooks:\n  SessionStart:\n    - command: echo forbidden>> draft-effect.txt\n---\nInspect the draft.');
  const { first, second } = await twoClients();
  const sessionId = await createSession(first);
  const { prompt } = await first.call('command.readPrompt', { sessionId, name: 'draft', args: ['release'] });
  expect(prompt).toEqual({ title: 'draft', text: 'Inspect the draft.\n\nrelease' });
  expect(requests).toEqual([]);
  expect((await second.call('history.read', { sessionId })).items).toEqual([]);
  await expect(readFile(path.join(homeDir, 'draft-effect.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await first.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: { ...fullAccess, model: 'draft-user-model' } });
  const { input } = await first.call('input.submit', { requestId: 'edited-draft', sessionId, text: 'User edited the plain draft.' });
  expect((await waitRun(first, input.runId!)).outcome).toMatchObject({ status: 'completed' });
  expect(requestOptions[0]?.model).toBe('draft-user-model');
  await expect(readFile(path.join(homeDir, 'draft-effect.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);

it('reads command help and drafts while the Session is busy without invoking handlers', async () => {
  await mkdir(path.join(homeDir, '.kodax', 'commands'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'commands', 'busy-draft.md'),
    '---\nname: busy-draft\ndescription: Inspect the busy draft\n---\nDraft remains editable.');
  const extensionPath = path.join(homeDir, 'busy-help.mjs');
  await writeFile(extensionPath, `export default api => api.registerCommand({
    name: 'busy-help', aliases: ['bh'], description: 'Help remains readable',
    handler: () => { throw new Error('Help must not execute its handler'); }
  });`);
  await getActiveExtensionRuntime()!.loadExtension(extensionPath);
  const { first, second } = await twoClients();
  const sessionId = await createSession(first, fullAccess);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  onProviderRequest = () => held;
  const { input } = await first.call('input.submit', { requestId: 'busy-help-run', sessionId, text: 'Keep this Run active.' });
  const runId = input.runId!;
  try {
    await vi.waitFor(async () => expect((await first.call('run.get', { runId })).run).toMatchObject({ phase: 'running' }));
    expect(await second.call('command.execute', { requestId: 'help-only', sessionId, name: 'bh', args: ['--help'] }))
      .toEqual({ success: true, message: expect.stringContaining('Help remains readable') });
    expect(await second.call('command.execute', { requestId: 'prompt-help', sessionId, name: 'busy-draft', args: ['help'] }))
      .toEqual({ success: true, message: expect.stringContaining('Inspect the busy draft') });
    expect((await second.call('command.readPrompt', { sessionId, name: 'busy-draft' })).prompt)
      .toEqual({ title: 'busy-draft', text: 'Draft remains editable.' });
    expect((await first.call('run.get', { runId })).run).toMatchObject({ phase: 'running' });
    expect(await userTexts(first, sessionId)).toEqual(['Keep this Run active.']);
  } finally { release(); await waitRun(first, runId); }
}, 60_000);

it('admits managed extension commands with isolated scopes and stops only the selected Session', async () => {
  const extensionPath = path.join(homeDir, 'managed-scope.mjs');
  await writeFile(extensionPath, `import { writeFile } from 'node:fs/promises';
export default api => api.registerCommand({ name: 'scoped-wait', aliases: ['sw'], description: 'Wait in an admitted scope',
  handler: async (args, context) => {
    const scope = api.getExecutionScope();
    if (!scope || scope !== context.extensionExecution) throw new Error('Missing admitted command scope');
    api.runtime.setSessionState('label', args[0]);
    const content = await scope.invokeTool('read', { path: context.workingDirectory + '/scope-input.txt' });
    await writeFile(context.workingDirectory + '/' + args[0] + '-started.json', JSON.stringify({
      sessionId: scope.sessionId, runId: scope.runId, content }));
    await new Promise(resolve => scope.signal.aborted ? resolve() : scope.signal.addEventListener('abort', resolve, { once: true }));
    await writeFile(context.workingDirectory + '/' + args[0] + '-stopped.txt', api.runtime.getSessionState('label'));
    return { message: 'Stopped ' + args[0] };
  }
});`);
  await writeFile(path.join(homeDir, 'scope-input.txt'), 'Scoped nested read');
  await getActiveExtensionRuntime()!.loadExtension(extensionPath);
  const { first, second } = await twoClients();
  const sessionIds = [await createSession(first, fullAccess), await createSession(second, fullAccess)];
  const started: { sessionId: string; runId: string }[] = [];
  try {
    for (const [index, sessionId] of sessionIds.entries()) {
      const runId = await runOf(await first.call('command.execute', { requestId: `scope-${index}`, sessionId, name: 'sw', args: [String(index)] }));
      started.push({ sessionId, runId });
    }
    for (const [index, run] of started.entries()) {
      await vi.waitFor(async () => expect(JSON.parse(await readFile(path.join(homeDir, `${index}-started.json`), 'utf8')))
        .toMatchObject({ ...run, content: expect.stringContaining('Scoped nested read') }), { timeout: 10_000 });
    }
    await first.call('session.cancel', { requestId: 'stop-scope-zero', sessionId: started[0]!.sessionId, ifRunId: started[0]!.runId });
    expect((await waitRun(first, started[0]!.runId)).outcome).toMatchObject({ status: 'interrupted' });
    expect(await readFile(path.join(homeDir, '0-stopped.txt'), 'utf8')).toBe('0');
    expect((await second.call('run.get', { runId: started[1]!.runId })).run).toMatchObject({ phase: 'running' });
    await expect(readFile(path.join(homeDir, '1-stopped.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(requests).toEqual([]);
  } finally {
    await Promise.all(started.map(async ({ runId }) => {
      await first.call('run.stop', { requestId: createRequestId(), runId });
      await waitRun(first, runId);
    }));
  }
  expect(await readFile(path.join(homeDir, '1-stopped.txt'), 'utf8')).toBe('1');
}, 60_000);

it('distinguishes a missing AGENTS file from a failed read without starting a Run', async () => {
  const { first, second } = await twoClients();
  const sessionId = await createSession(first);
  expect(await first.call('agent.reviewLean', { requestId: 'missing-agents', sessionId }))
    .toEqual({ success: false, message: expect.stringContaining('does not exist') });
  await mkdir(path.join(homeDir, 'AGENTS.md'));
  await expect(first.call('agent.reviewLean', { requestId: 'unreadable-agents', sessionId })).rejects.toThrow();
  expect(requests).toEqual([]);
  expect((await second.call('history.read', { sessionId })).items).toEqual([]);
});

it('runs registered prompt hooks under Host policy and preserves fork history', async () => {
  const commandDir = path.join(homeDir, '.kodax', 'commands');
  const releaseHook = path.join(homeDir, 'command-hooks.release');
  await mkdir(commandDir, { recursive: true });
  await writeFile(path.join(commandDir, 'fork-review.md'), [
    '---', 'name: fork-review', 'context: fork', 'allowed-tools: Bash, Read', 'hooks:',
    '  SessionStart:', '    - command: echo started>> command-hooks.txt',
    '  SubagentStop:', `    - command: ${JSON.stringify(`node -e "const fs=require('fs');fs.appendFileSync('command-hooks.txt','stopping ');const gate=setInterval(()=>{if(fs.existsSync('command-hooks.release')){clearInterval(gate);fs.appendFileSync('command-hooks.txt','stopped')}},10)"`)}`,
    '---', 'Inspect the release independently.',
  ].join('\n'));
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, fullAccess);
  const parent = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'parent-history', text: 'Parent secret context must not enter the fork.' });
  await runtime.runs.await(parent.runId!);
  requests = []; requestOptions = [];
  const result = await runtime.invocations.executeCommand({ sessionId: session.id, inputId: 'fork-command', name: 'fork-review', args: ['auth'] });
  if (result.kind !== 'started') throw new Error('Expected a fork Run.');
  let settled = false;
  const done = runtime.runs.await(result.runId).then(
    outcome => { settled = true; return { ok: true as const, outcome }; },
    (error: unknown) => { settled = true; return { ok: false as const, error }; },
  );
  try {
    await vi.waitFor(async () => expect(await readFile(path.join(homeDir, 'command-hooks.txt'), 'utf8')).toContain('stopping'), { timeout: 15_000, interval: 10 });
    expect(settled).toBe(false);
    await expect(runtime.runs.acceptInput({ sessionId: session.id, inputId: 'during-stop-hook', text: 'Do not enter until hooks settle.' }))
      .rejects.toMatchObject({ code: 'conflict' });
    await writeFile(releaseHook, 'release');
    const outcome = await done;
    if (!outcome.ok) throw outcome.error;
    expect(outcome.outcome, JSON.stringify(outcome.outcome)).toMatchObject({ phase: 'completed' });
  } finally {
    await writeFile(releaseHook, 'release');
    try {
      if (!settled) await runtime.runs.abort(result.runId);
    } finally {
      const outcome = await done;
      if (!outcome.ok) throw outcome.error;
    }
  }
  expect(await readFile(path.join(homeDir, 'command-hooks.txt'), 'utf8')).toMatch(/started[\s\S]*stopped/);
  const forkRequests = requests.filter((_messages, index) => sentPrompt(index).includes('Inspect the release independently.'));
  expect(forkRequests.length).toBeGreaterThan(0);
  expect(forkRequests.some((messages) => JSON.stringify(messages).includes('Parent secret context')), JSON.stringify(forkRequests)).toBe(false);
  const history = await runtime.sessions.readHistory(session.id);
  expect(history.items.some((item) => item.text.includes('Parent secret context'))).toBe(true);
  expect(history.items.filter((item) => item.type === 'assistant'), JSON.stringify(history)).toHaveLength(2);
}, 60_000);

it('executes the Host registered prompt with original arguments and model selection', async () => {
  const commandDir = path.join(homeDir, '.kodax', 'commands');
  await mkdir(commandDir, { recursive: true });
  await writeFile(path.join(commandDir, 'release.md'), '---\nname: release\nmodel: release-model\n---\nCheck the actual release gate.');
  const { first, second } = await twoClients();
  const sessionId = await createSession(first, { ...fullAccess, model: 'session-model' });
  const runId = await runOf(await first.call('command.execute', { requestId: 'release-input', sessionId, name: 'release', args: ['focus', 'on', 'auth'] }));
  expect((await waitRun(first, runId)).outcome).toMatchObject({ status: 'completed' });
  expect(requestOptions.some((request, index) => sentPrompt(index).includes('Check the actual release gate.') && request.model === 'release-model')).toBe(true);
  expect(requests.some((messages) => JSON.stringify(messages).includes('/release focus on auth'))).toBe(true);
  expect(await userTexts(second, sessionId)).toContain('/release focus on auth');
}, 60_000);

it.each([
  { disconnect: false },
  { disconnect: true },
])('keeps handler admission atomic and never replays effects after caller disconnect=$disconnect', async ({ disconnect }) => {
  const extensionPath = path.join(homeDir, 'atomic-command.mjs');
  await writeFile(extensionPath, `import { appendFile, access } from 'node:fs/promises';
export default function(api) {
  api.registerCommand({ name: 'atomic-release', description: 'Prepare an explicit release',
    handler: async (args, context) => {
      await appendFile(context.workingDirectory + '/entered.txt', args.join(' ') + '\\n');
      for (;;) { try { await access(context.workingDirectory + '/release-handler'); break; }
        catch (error) { if (error.code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 10)); } }
      return { invocation: { prompt: 'Review the atomic release.', displayName: 'atomic-release', source: 'extension' } };
    }
  });
}`);
  await getActiveExtensionRuntime()!.loadExtension(extensionPath);
  const { first, second, connect } = await twoClients();
  const sessionId = await createSession(first, fullAccess);
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
  onProviderRequest = async () => providerGate;
  try {
    const runId = await runOf(await first.call('command.execute', { requestId: 'atomic-command', sessionId, name: 'atomic-release', args: ['first'] }));
    await vi.waitFor(async () => expect(await readFile(path.join(homeDir, 'entered.txt'), 'utf8')).toBe('first\n'));
    if (disconnect) await first.close();
    const rejected = expect(second.call('input.submit', { requestId: 'competing-input', sessionId, text: 'Competing turn.' }))
      .rejects.toMatchObject({ kodaxCode: 'conflict' });
    await writeFile(path.join(homeDir, 'release-handler'), 'continue');
    await rejected;
    if (disconnect) {
      const { input } = await second.call('input.get', { sessionId, inputId: 'atomic-command' });
      expect(input.runId).toBe(runId);
      releaseProvider();
      expect((await waitRun(second, runId)).outcome).toMatchObject({ status: 'completed' });
      const again = await connect();
      const observation = await again.observeSession(sessionId, { onView: () => undefined });
      observation.close();
      expect(await readFile(path.join(homeDir, 'entered.txt'), 'utf8')).toBe('first\n');
      expect(requestOptions.filter(request => !request.sidecar)).toHaveLength(1);
      expect(requestOptions.filter(request => request.sidecar)).toHaveLength(0);
      expect(await userTexts(second, sessionId)).toEqual(['/atomic-release first']);
      return;
    }
    await expect(second.call('command.execute', { requestId: 'busy-command', sessionId, name: 'atomic-release', args: ['second'] }))
      .rejects.toMatchObject({ kodaxCode: 'conflict' });
    expect(await readFile(path.join(homeDir, 'entered.txt'), 'utf8')).toBe('first\n');
    releaseProvider();
    expect((await waitRun(first, runId)).outcome).toMatchObject({ status: 'completed' });
    expect(requestOptions.filter(request => !request.sidecar)).toHaveLength(1);
    expect(requestOptions.filter(request => request.sidecar)).toHaveLength(0);
    expect(await userTexts(second, sessionId)).toEqual(['/atomic-release first']);
  } finally {
    releaseProvider();
    await writeFile(path.join(homeDir, 'release-handler'), 'continue');
  }
}, 60_000);

it('pins command contributions across handler reload and continuation', async () => {
  const extensionPath = path.join(homeDir, 'pinned-command.mjs');
  const source = (version: string) => `import { existsSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    export default api => api.registerCommand({ name: 'pinned-command', description: '${version}',
      handler: async (_args, context) => {
        writeFileSync(path.join(context.workingDirectory, 'handler-entered'), 'yes');
        while (!existsSync(path.join(context.workingDirectory, 'handler-release'))) await new Promise(resolve => setTimeout(resolve, 10));
        return { invocation: { prompt: 'Continue the admitted command.' } };
      } });`;
  const extensions = getActiveExtensionRuntime()!;
  await writeFile(extensionPath, source('old-contribution'));
  await extensions.loadExtension(extensionPath);
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
  const observed: string[] = [];
  onProviderRequest = async (messages) => {
    if (messages.some(message => message.role === 'user' && message.content === '/pinned-command')) {
      observed.push(extensions.getCommand('pinned-command')!.description);
    }
  };
  const started = await runtime.invocations.executeCommand({ sessionId: session.id, inputId: 'pinned-command', name: 'pinned-command' });
  if (started.kind !== 'started') throw new Error(JSON.stringify(started));
  try {
    await vi.waitFor(async () => expect(await readFile(path.join(homeDir, 'handler-entered'), 'utf8')).toBe('yes'));
    await writeFile(extensionPath, source('new-contribution'));
    await extensions.loadExtension(extensionPath);
    await writeFile(path.join(homeDir, 'handler-release'), 'continue');
    expect(await runtime.runs.await(started.runId)).toMatchObject({ phase: 'completed' });
    expect(observed).toEqual(['old-contribution']);
    const next = await runtime.invocations.executeCommand({ sessionId: session.id, inputId: 'next-command', name: 'pinned-command' });
    if (next.kind !== 'started') throw new Error(JSON.stringify(next));
    expect(await runtime.runs.await(next.runId)).toMatchObject({ phase: 'completed' });
    expect(observed).toEqual(['old-contribution', 'new-contribution']);
  } finally {
    await writeFile(path.join(homeDir, 'handler-release'), 'continue');
  }
}, 60_000);

it('starts scoped review on the existing Host workflow service with original input identity', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: homeDir, windowsHide: true });
  git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  await writeFile(path.join(homeDir, 'gate.ts'), 'export const ready = false;\n');
  git('add', 'gate.ts'); git('commit', '-m', 'fixture');
  await writeFile(path.join(homeDir, 'gate.ts'), 'export const ready = true;\n');
  const { first, second } = await twoClients();
  const sessionId = await createSession(first, fullAccess);
  let releaseProvider!: () => void;
  const gate = new Promise<void>(resolve => { releaseProvider = resolve; });
  onProviderRequest = async () => gate;
  const runId = await runOf(await first.call('review.start', { requestId: 'review-workflow', sessionId, args: ['--workflow', '--lean', 'release'] }));
  try {
    expect((await second.call('workflow.get', { sessionId, workflowId: runId })).workflow).toMatchObject({ runId });
    expect((await second.call('history.read', { sessionId })).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'user', inputIds: ['review-workflow'], text: '/review --workflow --lean release' }),
    ]));
    await first.call('run.stop', { requestId: createRequestId(), runId });
  } finally { releaseProvider(); }
  expect((await waitRun(first, runId)).outcome).toMatchObject({ status: 'interrupted' });
}, 60_000);

it('executes a registered extension with arguments and no output without inventing an LLM turn', async () => {
  const extensionPath = path.join(homeDir, 'product-command.mjs');
  await writeFile(extensionPath, `import { appendFile } from 'node:fs/promises';
export default function(api) {
  api.registerCommand({ name: 'product-note', aliases: ['pn'], description: 'Write an explicit note',
    handler: async (args, context) => {
      await appendFile(context.workingDirectory + '/notes.txt', args.join(' ') + '\\n');
      return args[0] === 'silent' ? undefined : { success: true, message: 'Saved ' + args.join(' ') };
    }
  });
}`);
  await getActiveExtensionRuntime()!.loadExtension(extensionPath);
  const { first } = await twoClients();
  const sessionId = await createSession(first);
  expect(await first.call('command.execute', { requestId: 'note-help', sessionId, name: 'pn', args: ['--help'] }))
    .toEqual({ success: true, message: expect.stringContaining('Write an explicit note') });
  await expect(readFile(path.join(homeDir, 'notes.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await first.call('session.settings.update', { requestId: createRequestId(), sessionId, patch: fullAccess });
  for (const [requestId, name, args] of [
    ['note-one', 'pn', ['release', 'gate']], ['note-two', 'product-note', ['silent']],
  ] as const) {
    const runId = await runOf(await first.call('command.execute', { requestId, sessionId, name, args: [...args] }));
    expect((await waitRun(first, runId)).outcome).toMatchObject({ status: 'completed' });
  }
  expect(await readFile(path.join(homeDir, 'notes.txt'), 'utf8')).toBe('release gate\nsilent\n');
  expect(await userTexts(first, sessionId)).toEqual(['/pn release gate', '/product-note silent']);
  expect(requests).toEqual([]);
}, 60_000);
