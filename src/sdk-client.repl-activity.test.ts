import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { KodaXEvents, KodaXOptions, KodaXResult, RunningSession } from '@kodax-ai/coding';
import { createWorkflowProcessTracker } from '@kodax-ai/agent';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type HostSessionView } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import { createReplHostBindings } from './repl-host/connect.js';
import { runInteractiveMode } from '../packages/repl/src/interactive/repl.js';
import { runInkInteractiveMode } from '../packages/repl/src/ui/InkREPL.js';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';

const fixture = vi.hoisted(() => ({ start: vi.fn(), render: vi.fn(), ask: vi.fn() }));
// This fixture models an interactive TTY, including when the test runner is in CI.
vi.mock('is-in-ci', () => ({ default: false }));
const clientStorage = {
  async load(): Promise<never> { throw new Error('Client cannot read Host Session files'); },
  async list(): Promise<never> { throw new Error('Client cannot list Host Session files'); },
  async save(): Promise<never> { throw new Error('Client cannot write Host Session files'); },
};
vi.mock('@kodax-ai/coding', async original => ({
  ...await original<typeof import('@kodax-ai/coding')>(), startKodaX: fixture.start,
  runManagedTask: async (options: KodaXOptions, prompt: string): Promise<KodaXResult> => {
    const running: RunningSession = fixture.start(options, prompt);
    const abort = () => running.abort();
    if (options.abortSignal?.aborted) abort();
    else options.abortSignal?.addEventListener('abort', abort, { once: true });
    try { return await running.result; }
    finally { options.abortSignal?.removeEventListener('abort', abort); }
  },
}));
vi.mock('../packages/repl/src/interactive/readline-helpers.js', async original => ({
  ...await original<typeof import('../packages/repl/src/interactive/readline-helpers.js')>(), askInput: fixture.ask,
}));
vi.mock('../packages/repl/src/ui/tui.js', async original => {
  const module = await original<typeof import('../packages/repl/src/ui/tui.js')>();
  return { ...module, render: (...args: Parameters<typeof module.render>) => fixture.render(module.render, ...args) };
});

class TerminalInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode(value: boolean) { this.isRaw = value; }
  ref() {}
  unref() {}
  resume() { return this; }
  pause() { return this; }
  setEncoding() { return this; }
  read() { return null; }
}
class TerminalOutput extends EventEmitter {
  isTTY = true;
  columns = 120;
  rows = 48;
  text = '';
  frame = '';
  write(chunk: string) {
    this.text += chunk;
    if (chunk.includes('\n')) this.frame = chunk;
    return true;
  }
}

it('renders current Host activity and accepts follow-ups when attaching Ink to a busy Session', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-ink-activity-'));
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  vi.stubEnv('KODAX_TUI_RENDERER', 'owned');
  // Repo cache prewarming has its own tests and outlives this synthetic UI fixture.
  vi.stubEnv('KODAX_PREWARM_REPO_INTELLIGENCE', '0');
  const stdin = new TerminalInput();
  const stdout = new TerminalOutput();
  // The composer's lines sit between the box's side borders.
  const promptText = () => stripVTControlCharacters(stdout.frame).split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.startsWith('│') && line.endsWith('│'))
    .map(line => line.replace(/^│\s?/, '').replace(/\s*│$/, ''))
    .filter(line => line.startsWith('❯')).join('').replace(/\s/g, '');
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const rawDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: () => {} });
  let mounted: ReturnType<typeof import('../packages/repl/src/ui/tui.js').render> | undefined;
  fixture.render.mockImplementation((render: typeof import('../packages/repl/src/ui/tui.js').render,
    element: Parameters<typeof render>[0], options: Parameters<typeof render>[1]) => {
    // These semantic assertions need complete frames, not concatenated terminal cell diffs.
    mounted = render(element, { ...options, debug: true, stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream });
    return mounted;
  });
  const abort = vi.fn();
  let events: KodaXEvents | undefined;
  let finish: ((result: KodaXResult) => void) | undefined;
  let holdNextRun = false;
  fixture.start.mockImplementation((options: KodaXOptions): RunningSession => {
    events = options.events;
    const result = fixture.start.mock.calls.length > 1 && !holdNextRun
      ? Promise.resolve<KodaXResult>({ success: true, lastText: 'Continued', messages: [], sessionId: options.session!.id! })
      : new Promise<KodaXResult>(resolve => { finish = resolve; });
    holdNextRun = false;
    return { id: options.session!.id!, currentProvider: options.provider, currentModel: options.model,
      currentReasoning: options.reasoningMode, aborted: false, attached: true,
      setProvider() {}, setModel() {}, setReasoning() {}, abort, result };
  });
  const runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'anthropic' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId,
    pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Isolated Host lock unavailable');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-ink-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const client = await connectTestHost(host, paths);
  // The bindings the CLI gives the REPL; this test lends no provider keys.
  const bindings = createReplHostBindings(client, async () => undefined);
  const { session } = await client.call('session.create', { requestId: createRequestId(), title: 'Activity', projectRoot: homeDir });
  const settingsOf = async (sessionId: string) => (await client.call('session.settings.get', { sessionId })).settings;
  const readLineage = (sessionId: string) => bindings.sessionCommands.readLineage!(sessionId);
  const expectRepoTrace = async (surface: string, output: () => string): Promise<void> => {
    events!.onRepoIntelligenceTrace?.({ stage: 'routing', summary: `routing-${surface}-fixture` });
    await expect.poll(output).toContain(`[RepoIntel]routing-${surface}-fixture`);
  };
  const expectReasoningNotices = async (surface: string, output: () => string): Promise<void> => {
    const settings = await settingsOf(session.id);
    const providerRequestId = `reasoning-${surface}`;
    events!.onOutputSegmentStart?.({ responseId: `response-${surface}`, providerRequestId, mode: 'append' });
    events!.onReasoningEffortRejected?.({ provider: 'anthropic', model: 'display-model', effort: 'high', providerRequestId });
    await expect.poll(output).toContain("rejectedeffort'high'");
    expect(output()).not.toContain("senteffort'medium'");
    events!.onReasoningResolved?.({ provider: 'anthropic', model: 'display-model', requestedEffort: 'high', sentEffort: 'medium',
      verified: false, fallbacks: [{ effort: 'high', reason: 'unsupported-effort' }], providerRequestId });
    await expect.poll(output).toContain("senteffort'medium'");
    await expect.poll(output).toContain("requested'high';unverified");
    expect(await settingsOf(session.id)).toEqual(settings);
  };
  const expectStreamingActivity = async (surface: 'ink' | 'classic', output: () => string): Promise<void> => {
    const providerRequestId = `streaming-${surface}`;
    const meta = { providerRequestId };
    events!.onOutputSegmentStart?.({ responseId: `streaming-response-${surface}`, providerRequestId, mode: 'append' });
    events!.onThinkingDelta?.('think', meta);
    await expect.poll(output).toContain('Thinking(~2tokens)');
    const beforeThinkingUpdate = output().length;
    events!.onThinkingDelta?.(' more more more more more more more more', meta);
    // The owned renderer updates only changed cells, so the stable label is not repeated.
    if (surface === 'ink') await expect.poll(() => output().slice(beforeThinkingUpdate)).toContain('12tokens)');
    events!.onThinkingEnd?.('think more more more more more more more more', meta);
    events!.onToolInputDelta?.('read', '{"path":', { ...meta, toolId: `tool-${surface}` });
    await expect.poll(output).toContain('Receivingread(~2tokens)');
    const beforeInputUpdate = output().length;
    events!.onToolInputDelta?.('read', '"x"}', { ...meta, toolId: `tool-${surface}` });
    // Classic prints one snapshot per phase; Ink also renders count updates.
    if (surface === 'ink') await expect.poll(() => output().slice(beforeInputUpdate)).toContain('Receivingread(~3tokens)');
    expect(output()).not.toMatch(/Receivingread\([^)]*chars/);
    events!.onStreamEnd?.(meta);
  };
  let repl: Promise<void> | undefined;
  try {
    events = undefined;
    const run = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: 'Work started from a different client',
      options: { agentMode: 'ama' } });
    await expect.poll(() => events).toBeDefined();
    events!.onTodoUpdate?.([{ id: 'todo', subject: 'Verify the Host activity boundary', status: 'in_progress' }]);
    events!.onManagedTaskStatus?.({ agentMode: 'ama', harnessProfile: 'H1_EXECUTE_EVAL', phase: 'worker',
      activeWorkerTitle: 'Host reviewer', childFanoutClass: 'finding-validation', childFanoutCount: 3 });
    events!.onToolUseStart?.({ id: 'child-call', name: 'read', input: { path: 'HOST_BOUNDARY.md' } },
      { childAgentId: 'child', childAgentName: 'Host child', liveOnly: true, contextKind: 'child' });
    if (events!.getCostReport) events!.getCostReport.current = () => 'Total cost: $0.012';
    events!.onIterationEnd?.({ iter: 1, maxIter: 10, tokenCount: 10, tokenSource: 'estimate', scope: 'parent' });
    const received: ClientSessionView[] = [];
    const plane = bindings.clientPlane;
    const observe = plane.observe;
    plane.observe = (id, listener, options) => observe(id, view => { received.push(view); listener(view); }, options);
    repl = runInkInteractiveMode({ provider: 'anthropic', agentMode: 'ama', session: { id: session.id, resume: true }, storage: clientStorage,
      ...bindings, hardExitOnClose: false });
    await expect.poll(() => received.at(-1)?.activity?.todos?.[0]?.subject).toBe('Verify the Host activity boundary');
    events!.onIterationStart?.(17, 500);
    events!.onIterationEnd?.({ iter: 4, maxIter: 200, tokenCount: 1, tokenSource: 'api', scope: 'worker', contextKind: 'child' });
    await expect.poll(() => received.at(-1)?.activity?.iteration).toEqual({ current: 17, maximum: 500 });
    events!.onIterationStart?.(1, 500);
    await expect.poll(() => received.at(-1)?.activity?.iteration).toEqual({ current: 1, maximum: 500 });
    // FEATURE_333 inline mode renders todos as a single summary row instead of an expanded strip.
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, ''), { timeout: 10_000 })
      .toContain('◆Tasks0/1·/tasks');
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('HOST_BOUNDARY.md');
    const childMeta = { childAgentId: 'child', childAgentName: 'Host child', contextKind: 'child' as const };
    events!.onToolProgress?.({ id: 'child-call', message: 'HOST_CHILD_PROGRESS' }, childMeta);
    await expect.poll(() => stripVTControlCharacters(stdout.text)).toContain('HOST_CHILD_PROGRESS');
    events!.onToolResult?.({ id: 'child-call', name: 'read', content: 'PRIVATE_CHILD_RESULT' }, childMeta);
    await expect.poll(() => received.at(-1)?.activity?.children?.[0]?.detail).toBe('read completed');
    events!.onRetry?.('HOST_CHILD_RETRY', 1, 3, childMeta);
    await expect.poll(() => stripVTControlCharacters(stdout.text)).toContain('HOST_CHILD_RETRY');
    events!.onRetryAfter?.({ provider: 'child-provider', waitMs: 1000, reason: 'rate-limit', source: 'retry-after-ms',
      attempt: 1, maxAttempts: 3 }, childMeta);
    events!.onProviderRateLimit?.(1, 3, 1000, childMeta);
    await expect.poll(() => received.at(-1)?.activity?.children?.[0]?.detail).toContain('[Rate limited] (child-provider)');
    expect(received.at(-1)?.items.some(item => /HOST_CHILD|PRIVATE_CHILD|child-provider/.test(item.text))).toBe(false);
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('Validating3findings');
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('Hostrevieweractive');
    await expectReasoningNotices('ink', () => stripVTControlCharacters(stdout.text).replace(/\s/g, ''));
    await expectStreamingActivity('ink', () => stripVTControlCharacters(stdout.text).replace(/\s/g, ''));
    await expectRepoTrace('ink', () => stripVTControlCharacters(stdout.text).replace(/\s/g, ''));
    const snapshot = createWorkflowProcessTracker({ runId: 'inline-workflow', workflowName: 'Host model workflow' }).getSnapshot();
    events!.onWorkflowProcessEvent?.({ type: 'workflow_updated', snapshot });
    events!.onWorkflowAgentDigest?.({ runId: snapshot.runId, event: { type: 'agent_completed', seq: 1,
      data: { name: 'Verifier', status: 'completed', summary: 'Verified the complete Host source.', summaryKind: 'digest' } } });
    // v2's view activity carries no inline workflow snapshot, so only the saved digest reaches the attached REPL.
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('VerifiedthecompleteHostsource.');
    stdin.emit('data', Buffer.from('queued from attached Ink'));
    await expect.poll(promptText).toBe('❯queuedfromattachedInk');
    await new Promise<void>(resolve => setImmediate(resolve));
    stdin.emit('data', Buffer.from('\r'));
    const observed: HostSessionView<'local'>[] = [];
    const observation = await client.observeSession(session.id, { onView: view => { observed.push(view); } });
    try {
      await expect.poll(() => observed.at(-1)?.queue.map(entry => entry.text)).toContain('queued from attached Ink');
      expect(fixture.start).toHaveBeenCalledTimes(1);
      for (const entry of observed.at(-1)?.queue ?? []) {
        await client.call('input.withdraw', { requestId: createRequestId(), sessionId: session.id, inputId: entry.id });
      }
    } finally { observation.close(); }
    stdin.emit('data', Buffer.from('\u0003'));
    await expect.poll(() => abort.mock.calls.length).toBe(1);
    stdout.text = '';
    finish?.({ success: true, lastText: 'Done', messages: [], sessionId: session.id });
    await run.result;
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('Typeamessage');
    stdin.emit('data', Buffer.from('/cost'));
    await expect.poll(promptText).toBe('❯/cost');
    await new Promise<void>(resolve => setImmediate(resolve));
    stdin.emit('data', Buffer.from('\r'));
    await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('Totalcost:$0.012');
    const storage = new FileSessionStorage({ sessionsDir: path.join(homeDir, '.kodax', 'sessions'), configHome: path.join(homeDir, '.kodax') });
    let commandOutput = () => stripVTControlCharacters(stdout.text).replace(/\s/g, '');
    async function* sessionCommands(mode: string): AsyncGenerator<string> {
      const target = `target-${mode}`;
      const workspace = path.join(homeDir, `sibling-${mode}`);
      await mkdir(workspace);
      await storage.createGenerated(target, { title: 'Host target', gitRoot: homeDir,
        runtimeInfo: { workspaceRoot: workspace, executionCwd: workspace, workspaceKind: 'detected', branch: 'target-branch' },
        messages: [{ role: 'user', content: 'TARGET_FIRST' }, { role: 'assistant', content: 'TARGET_ANSWER' },
          { role: 'user', content: 'TARGET_SECOND' }, { role: 'assistant', content: 'TARGET_LAST' }] });
      await client.call('session.settings.update', { requestId: createRequestId(), sessionId: target, patch: { model: 'target-model', maxIter: 13 } });
      const settings = await settingsOf(target);
      if (mode === 'ink') {
        const writeSettings = plane.updateSettings!;
        const failedWrite = vi.fn(writeSettings).mockRejectedValueOnce(new Error('Injected settings write failure'));
        plane.updateSettings = failedWrite;
        yield '/mode full-access';
        expect(failedWrite).toHaveBeenCalled();
        plane.updateSettings = writeSettings;
      }
      yield `/load ${target}`;
      await expect.poll(() => received.at(-1)?.session.id).toBe(target);
      expect(await settingsOf(target)).toEqual(settings);
      expect((await client.call('session.get', { sessionId: target })).session).toMatchObject({ branch: 'target-branch', executionCwd: workspace });
      if (mode === 'classic') {
        expect(commandOutput()).toContain('[Sessionworkspacechanged]');
        expect(commandOutput()).toContain('Messages:4');
        expect(commandOutput()).toContain(workspace.replace(/\s/g, ''));
        yield '/sessions';
        expect(commandOutput()).toContain('workspace:');
        expect(commandOutput()).toContain('(currentworkspace)');
      }
      yield '/status';
      await expect.poll(commandOutput).toContain('Messages:4');
      await expect.poll(commandOutput).toMatch(/Tokens:~[1-9]/);
      const lineage = (await readLineage(target))!;
      const root = lineage.entries.find(entry => entry.role === 'user')!;
      expect(root.preview).toBe('TARGET_FIRST');
      yield `/tree label ${root.id} HOST_CHECKPOINT`;
      await expect.poll(async () => (await readLineage(target))?.entries.some(entry => entry.label === 'HOST_CHECKPOINT')).toBe(true);
      yield '/tree';
      yield '/history';
      yield `/tree ${root.id}`;
      await expect.poll(async () => {
        const moved = (await readLineage(target))!;
        return moved.activeEntryId === root.id || moved.entries.find(entry => entry.id === moved.activeEntryId)?.parentId === root.id;
      }).toBe(true);
      yield `/tree ${lineage.activeEntryId}`;
      await expect.poll(async () => {
        const moved = (await readLineage(target))!;
        return moved.activeEntryId === lineage.activeEntryId || moved.entries.find(entry => entry.id === moved.activeEntryId)?.parentId === lineage.activeEntryId;
      }).toBe(true);
      yield `/rewind ${root.id}`;
      await expect.poll(async () => (await readLineage(target))?.activeEntryId).toBe(root.id);
      yield '/fork';
      await expect.poll(() => received.at(-1)?.session.id).not.toBe(target);
      const forked = received.at(-1)!.session.id;
      expect(await settingsOf(forked)).toEqual(settings);
      yield '/recover';
      await expect.poll(() => received.at(-1)?.session.id).not.toBe(forked);
      expect(await settingsOf(received.at(-1)!.session.id)).toEqual(settings);
    }
    for await (const command of sessionCommands('ink')) {
      await expect.poll(promptText).toContain('❯Typeamessage');
      await new Promise<void>(resolve => setImmediate(resolve));
      stdout.text = '';
      stdin.emit('data', Buffer.from(command));
      await expect.poll(promptText).toBe(`❯${command.replace(/\s/g, '')}`);
      // Painting precedes the passive effect that replaces the keypress handler.
      await new Promise<void>(resolve => setImmediate(resolve));
      stdout.text = '';
      stdin.emit('data', Buffer.from('\r'));
      if (command === '/recover') {
        await expect.poll(() => stripVTControlCharacters(stdout.text).replace(/\s/g, '')).toContain('safesummary');
        // Let the painted dialog install its input listener before answering.
        await new Promise(resolve => setTimeout(resolve, 150));
        stdin.emit('data', Buffer.from('y'));
      }
      await expect.poll(promptText, { timeout: 5_000, message: `Prompt after ${command}` }).toContain('❯Typeamessage');
    }
    mounted?.unmount();
    mounted?.cleanup();
    await repl;
    mounted = undefined;
    repl = undefined;
    received.length = 0;
    const createInterface = readline.createInterface;
    const readlineSpy = vi.spyOn(readline, 'createInterface').mockImplementation(options => createInterface({
      ...(options as readline.ReadLineOptions), input: stdin as unknown as NodeJS.ReadableStream,
      output: stdout as unknown as NodeJS.WritableStream, terminal: false,
    }));
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const writes: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; });
    commandOutput = () => stripVTControlCharacters(logs.mock.calls.flat().join(' ') + writes.join('')).replace(/\s/g, '');
    const classicCommands = sessionCommands('classic');
    holdNextRun = true;
    events = undefined;
    const classicRun = await runtime.runs.start({ sessionId: session.id, prompt: 'Classic reasoning feedback', options: {} });
    // Previous runs on this session ended non-completed, so launchRecord runs
    // collectInterruptedRunEvidence asynchronously before calling fixture.start.
    await expect.poll(() => events).toBeDefined();
    if (events!.getCostReport) events!.getCostReport.current = () => 'Total cost: $0.012';
    events!.onIterationEnd?.({ iter: 1, maxIter: 10, tokenCount: 10, tokenSource: 'estimate', scope: 'parent' });
    fixture.ask.mockImplementationOnce(async (rl: readline.Interface) => {
      await expect.poll(() => received.at(-1)?.session.id).toBe(session.id);
      await expectReasoningNotices('classic', commandOutput);
      await expectStreamingActivity('classic', commandOutput);
      await expectRepoTrace('classic', commandOutput);
      events!.onCompactStart?.();
      await expect.poll(commandOutput).toContain('[KodaX]Compactingcontext...');
      events!.onCompactEnd?.();
      const previousStops = abort.mock.calls.length;
      rl.emit('SIGINT');
      await expect.poll(() => abort.mock.calls.length).toBe(previousStops + 1);
      finish?.({ success: true, lastText: 'Done', messages: [], sessionId: session.id });
      await classicRun.result;
      // This controlled executor finishes successfully after abort; observe the Host's actual terminal fact.
      expect((await client.call('run.get', { runId: classicRun.runId })).run).toMatchObject({ phase: 'completed', stop: { confirmed: true } });
      return '/cost';
    }).mockImplementation(async () => (await classicCommands.next()).value ?? '/exit');
    try {
      await runInteractiveMode({ provider: 'anthropic', session: { id: session.id, resume: true }, storage: clientStorage, ...bindings });
      expect(logs.mock.calls.flat().join(' ')).toContain('Total cost: $0.012');
    } finally { readlineSpy.mockRestore(); logs.mockRestore(); stdoutSpy.mockRestore(); }

  } finally {
    mounted?.unmount();
    mounted?.cleanup();
    if (repl) await repl;
    finish?.({ success: true, lastText: '', messages: [], sessionId: session.id });
    await client.close();
    await host.close();
    await runtime.close();
    if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor); else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (rawDescriptor) Object.defineProperty(process.stdin, 'setRawMode', rawDescriptor); else Reflect.deleteProperty(process.stdin, 'setRawMode');
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true });
  }
}, 60_000);
