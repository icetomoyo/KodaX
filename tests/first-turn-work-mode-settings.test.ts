import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createKodaXRuntime } from "./runtime-fixture.js";
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXMessage, type KodaXToolDefinition, type KodaXStreamResult } from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { FileSessionStorage } from '@kodax-ai/repl';
import { RUNTIME_HOST_SLOT, resolveRuntimeDaemonPaths } from '../src/runtime-daemon/state.js';

it('persists the selected work mode across restart and model changes without changing other sessions or defaults', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-mode-settings-'));
  const fetcher = vi.fn(() => { throw new Error('No models or external requests'); });
  vi.stubGlobal('fetch', fetcher);
  await mkdir(path.join(homeDir, '.kodax'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({ workMode: 'script' }));
  let runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  const effectiveMode = async (id: string) => {
    let selected: string | undefined = 'not-observed';
    const observation = await runtime.sessions.observeView(id, view => { selected = view.settings.workMode; });
    observation.close();
    return selected ?? 'coding';
  };
  try {
    const first = await runtime.sessions.create({ title: 'First', projectPath: homeDir });
    const second = await runtime.sessions.create({ title: 'Legacy default', projectPath: homeDir });
    const defaults = await runtime.config.read();
    for (const workMode of ['agent', 'coding'] as const) {
      await expect(runtime.sessions.updateSettings(first.id, { workMode })).resolves.toMatchObject({ workMode });
    }
    for (const toolMode of ['script', 'direct'] as const) {
      await expect(runtime.sessions.updateSettings(first.id, { toolMode })).resolves.toMatchObject({ workMode: 'coding', toolMode });
    }
    // The retired script workMode and retired code_mode* toolModes are rejected as inputs.
    await expect(runtime.sessions.updateSettings(first.id, { workMode: 'script' as 'coding' })).rejects.toThrow(/workMode/i);
    await expect(runtime.sessions.updateSettings(first.id, { toolMode: 'code_mode' as 'script' })).rejects.toThrow(/toolMode/i);
    await expect(runtime.sessions.updateSettings(first.id, { toolMode: 'code_mode_only' as 'script' })).rejects.toThrow(/toolMode/i);
    await runtime.sessions.updateSettings(first.id, { toolMode: 'direct' });
    // Naming only the surface leaves the Session's own tool mode where it was.
    await expect(runtime.sessions.updateSettings(first.id, { workMode: 'coding' }))
      .resolves.toMatchObject({ workMode: 'coding', toolMode: 'direct' });
    await runtime.sessions.updateSettings(first.id, { toolMode: 'script' });
    await runtime.sessions.updateSettings(first.id, { provider: 'deepseek', model: 'offline-model' });
    expect(await runtime.sessions.getSettings(first.id)).toMatchObject({ workMode: 'coding', toolMode: 'script' });
    expect((await runtime.sessions.getSettings(second.id)).workMode ?? 'coding').toBe('coding');
    expect(await effectiveMode(second.id)).toBe('coding');
    await expect(runtime.sessions.updateSettings(first.id, { workMode: 'invalid' as 'coding' })).rejects.toThrow(/workMode/i);
    await expect(runtime.sessions.updateSettings(first.id, { toolMode: 'invalid' as 'direct' })).rejects.toThrow(/toolMode/i);
    await runtime.close();
    runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    expect(await runtime.sessions.getSettings(first.id))
      .toMatchObject({ workMode: 'coding', toolMode: 'script', model: 'offline-model' });
    await runtime.sessions.updateSettings(first.id, { workMode: null, toolMode: null });
    expect((await runtime.sessions.getSettings(first.id)).workMode ?? 'coding').toBe('coding');
    expect((await runtime.sessions.getSettings(first.id)).toolMode ?? 'script').toBe('script');
    expect(await effectiveMode(first.id)).toBe('coding');
    expect(await runtime.config.read()).toEqual(defaults);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await runtime.close(); vi.unstubAllGlobals();
    if (path.dirname(homeDir) !== path.resolve(os.tmpdir()) || !path.basename(homeDir).startsWith('kodax-mode-settings-')) throw new Error('Unsafe cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60_000);

it('rejects an unavailable Script executor before changing settings or starting a Run', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-mode-settings-'));
  const fetcher = vi.fn(() => { throw new Error('No external requests'); });
  vi.stubGlobal('fetch', fetcher);
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { workMode: 'agent' });
    // A Run reads the Session's own tool mode, so one is selected here while the executor still works.
    const scripted = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(scripted.id, { toolMode: 'script' });
    const vm = await import('../packages/coding/src/agent-runtime/script/cell.js');
    const construct = vi.spyOn(vm, 'runScriptCell').mockRejectedValue(new Error('Fixture executor unavailable'));
    try {
      await expect(runtime.sessions.updateSettings(session.id, { toolMode: 'script' })).rejects.toThrow(/unavailable/i);
      // The retired script mode is refused as an input before any probe runs.
      await expect(runtime.sessions.updateSettings(session.id, { workMode: 'script' as 'coding' })).rejects.toThrow(/workMode/i);
      const snapshot = await runtime.sessions.getSettingsVersioned(session.id);
      await expect(runtime.sessions.updateSettingsVersioned(session.id, { toolMode: 'script' }, { expectedRevision: snapshot.revision })).rejects.toThrow(/unavailable/i);
      expect((await runtime.sessions.getSettings(session.id)).workMode).toBe('agent');
      expect((await runtime.sessions.getSettings(session.id)).toolMode).toBeUndefined();
      await expect(runtime.runs.start({ sessionId: scripted.id, mode: 'managed_task', prompt: 'Do not generate.' }))
        .rejects.toThrow(/unavailable/i);
      expect(fetcher).not.toHaveBeenCalled();
    } finally { construct.mockRestore(); }
  } finally {
    await runtime.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    if (path.dirname(homeDir) !== path.resolve(os.tmpdir()) || !path.basename(homeDir).startsWith('kodax-mode-settings-')) throw new Error('Unsafe cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);

it('selects each work mode before the first Run and locks it after the Run settles', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-mode-settings-'));
  const fetcher = vi.fn(() => { throw new Error('No models or external requests'); });
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('KODAX_MODE_FIXTURE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', homeDir);
  let mode: 'agent' | 'coding' | 'script' = 'coding';
  let requests = 0;
  let enter = (): void => undefined;
  let release = (): void => undefined;
  let gate: Promise<void> = Promise.resolve();
  class Fixture extends KodaXBaseProvider {
    readonly name = 'work-mode-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_MODE_FIXTURE_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      if (!tools.some(tool => tool.name === 'todo_update')) {
        const error = new Error('Auxiliary requests are outside this offline fixture'); error.name = 'AbortError'; throw error;
      }
      const step = requests++;
      const names = tools.map(tool => tool.name);
      expect(names).toContain('undo');
      expect(names.includes('script_exec')).toBe(mode === 'script');
      expect(names.includes('read')).toBe(mode !== 'script');
      expect(names.includes('relationship_scan')).toBe(mode === 'coding');
      if (step === 0) { enter(); await gate; }
      if (mode === 'script' && step === 1) {
        const results = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .filter(block => block.type === 'tool_result' && block.tool_use_id === 'runtime-cell');
        expect(results).toHaveLength(1);
        expect(JSON.stringify(results)).toContain('Runtime Script evidence');
      }
      if (step > (mode === 'script' ? 1 : 0)) throw new Error('Unexpected extra root generation');
      const call = mode === 'script' && step === 0;
      return { textBlocks: call ? [] : [{ type: 'text', text: 'Offline task complete.' }], thinkingBlocks: [],
        toolBlocks: call ? [{ type: 'tool_use', id: 'runtime-cell', name: 'script_exec', input: { code: "return await tools.read({path:'fixture.txt'});" } }] : [],
        stopReason: call ? 'tool_use' : 'end_turn' };
    }
  }
  registerModelProvider('work-mode-offline', () => new Fixture());
  let runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'work-mode-offline', defaultModel: 'fixture' });
  let lastSessionId = '';
  try {
    await writeFile(path.join(homeDir, 'fixture.txt'), 'Runtime Script evidence');
    for (mode of ['coding', 'agent', 'script'] as const) {
      const session = await runtime.sessions.create({ projectPath: homeDir });
      lastSessionId = session.id;
      const workMode = mode === 'agent' ? 'agent' as const : 'coding' as const;
      const toolMode = mode === 'script' ? 'script' as const : 'direct' as const;
      await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', workMode, toolMode });
      requests = 0;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      gate = new Promise<void>(resolve => { release = resolve; });
      const run = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: `Verify ${mode} mode; read fixture.txt in Script.`,
        options: { lsp: false, reasoningMode: 'off', context: { repoIntelligenceMode: 'light' } } });
      await Promise.race([entered, run.result.then(result => { throw new Error(`Run ended before fixture entry: ${JSON.stringify(result)}`); })]);
      const snapshot = await runtime.sessions.getSettingsVersioned(session.id);
      const otherMode = workMode === 'coding' ? 'agent' : 'coding';
      await expect(runtime.sessions.updateSettings(session.id, { workMode: otherMode })).rejects.toMatchObject({ code: 'conflict' });
      await expect(runtime.sessions.updateSettingsVersioned(session.id, { workMode: otherMode }, { expectedRevision: snapshot.revision }))
        .rejects.toMatchObject({ code: 'conflict' });
      // A running Session is not an idle boundary, so the tool mode cannot move under the Run either.
      await expect(runtime.sessions.updateSettings(session.id, { toolMode: toolMode === 'direct' ? 'script' : 'direct' }))
        .rejects.toMatchObject({ code: 'conflict' });
      await expect(runtime.sessions.updateSettings(session.id, { workMode })).resolves.toMatchObject({ workMode });
      expect((await runtime.sessions.getSettings(session.id)).workMode ?? 'coding').toBe(workMode);
      release();
      const finished = await run.result;
      expect(finished, `${mode}: ${JSON.stringify(finished)}`).toMatchObject({ phase: 'completed' });
      expect(requests).toBe(mode === 'script' ? 2 : 1);
      await awaitLatestCodingMemoryReviewDrain(5_000);
      const settled = await runtime.sessions.getSettingsVersioned(session.id);
      expect(settled).toMatchObject({ workModeLocked: true });
      const nextMode = workMode === 'coding' ? 'agent' : 'coding';
      await expect(runtime.sessions.updateSettings(session.id, { workMode: nextMode }))
        .rejects.toMatchObject({ code: 'conflict' });
      await expect(runtime.sessions.updateSettingsVersioned(session.id, { workMode: nextMode }, { expectedRevision: settled.revision }))
        .rejects.toMatchObject({ code: 'conflict' });
      await expect(runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: 'Do not change modes.',
        options: { workMode: nextMode } })).rejects.toMatchObject({ code: 'conflict' });
      if (workMode !== 'coding') {
        await expect(runtime.sessions.updateSettings(session.id, { workMode: null }))
          .rejects.toMatchObject({ code: 'conflict' });
      }
      // The first Run fixes the work surface; the tool mode stays a selection at every idle boundary.
      for (const next of ['script', 'direct'] as const) {
        await expect(runtime.sessions.updateSettings(session.id, { toolMode: next })).resolves.toMatchObject({ workMode, toolMode: next });
      }
      await runtime.sessions.updateSettings(session.id, { workMode, toolMode, model: 'fixture' });
      expect((await runtime.sessions.getSettings(session.id)).workMode).toBe(workMode);
    }
    await runtime.close();
    // A lock is a Session fact, independent of messages or the retained Run index.
    const configHome = path.join(homeDir, '.kodax');
    const storage = new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome, cwd: homeDir });
    const saved = await storage.load(lastSessionId);
    expect(saved?.runtimeInfo).toMatchObject({ workModeLocked: true });
    if (!saved) throw new Error('Missing fixture session');
    const sessionsDir = path.join(configHome, 'sessions');
    const sessionFile = (await readdir(sessionsDir, { recursive: true }))
      .find(file => path.basename(file) === `${lastSessionId}.jsonl`);
    if (!sessionFile) throw new Error('Missing fixture Session file');
    const filePath = path.join(sessionsDir, sessionFile);
    // Emulate an older Host's accepted Run with metadata but no message history.
    const meta = JSON.parse((await readFile(filePath, 'utf8')).split('\n')[0]) as {
      runtimeInfo: { workModeLocked?: boolean }; actorSnapshot?: unknown;
    };
    delete meta.runtimeInfo.workModeLocked;
    delete meta.actorSnapshot;
    await writeFile(filePath, JSON.stringify(meta) + '\n');
    runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    expect(await runtime.sessions.getSettingsVersioned(lastSessionId)).toMatchObject({ workModeLocked: true });
    await runtime.close();
    expect((await storage.load(lastSessionId))?.messages).toEqual([]);
    expect(await readFile(filePath, 'utf8')).toBe(JSON.stringify(meta) + '\n');
    const runsDir = resolveRuntimeDaemonPaths(homeDir).runsDir;
    if (!path.resolve(runsDir).startsWith(path.resolve(homeDir) + path.sep)) throw new Error('Unsafe fixture Run cleanup');
    await rm(runsDir, { recursive: true, force: true, maxRetries: 3 });
    runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    expect(await runtime.sessions.getSettingsVersioned(lastSessionId))
      .toMatchObject({ workModeLocked: true, value: { workMode: 'coding', toolMode: 'script' } });
    await expect(runtime.sessions.updateSettings(lastSessionId, { workMode: 'agent' }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    release(); await runtime.close(); await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    if (path.dirname(homeDir) !== path.resolve(os.tmpdir()) || !path.basename(homeDir).startsWith('kodax-mode-settings-')) throw new Error('Unsafe cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60_000);

it('carries the tool mode into a fork, keeps a side conversation direct, and reads a Session stored before the split', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-mode-settings-'));
  const fetcher = vi.fn(() => { throw new Error('No models or external requests'); });
  vi.stubGlobal('fetch', fetcher);
  let runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const session = await runtime.sessions.create({ title: 'Source', projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { workMode: 'agent', toolMode: 'direct' });
    const forked = await runtime.sessions.fork({ sessionId: session.id, title: 'Fork' });
    if (!forked) throw new Error('Missing fork');
    // A fork continues the same work, so it keeps both choices of the Session it came from.
    expect(await runtime.sessions.getSettings(forked.id)).toMatchObject({ workMode: 'agent', toolMode: 'direct' });
    const side = await runtime.sessions.openSide(session.id);
    // A side conversation answers one question with the tools it can see, never through a cell.
    expect((await runtime.sessions.getSettings(side.id)).workMode).toBe('coding');
    expect((await runtime.sessions.getSettings(side.id)).toolMode ?? 'direct').toBe('direct');
    await runtime.close();
    const runtimeDir = path.join(homeDir, '.kodax', 'runtime', 'profiles', RUNTIME_HOST_SLOT);
    const settingsFile = path.join(runtimeDir, 'session-settings', `${encodeURIComponent(session.id)}.json`);
    // A Session whose settings an older Host wrote names the pair that mode stood for.
    await writeFile(settingsFile, JSON.stringify({ revision: 7, value: { workMode: 'script', permissionMode: 'full-access' } }));
    const runId = 'legacy-script-run';
    const runDir = path.join(runtimeDir, 'runs', runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, 'status.json'), JSON.stringify({ runId, sessionId: session.id, phase: 'completed',
      mode: 'managed_task', workMode: 'script', provider: 'offline', model: 'fixture', startedAt: '2026-11-01T00:00:00Z',
      effectiveConfig: { agentMode: 'ama', workMode: 'script', toolScope: ['script_exec'] },
      _runtime: { revision: 1, owner: { ownerId: 'dead-owner', runtimeId: 'dead-runtime', pid: 2147483647,
        startedAt: '2026-11-01T00:00:00Z' } } }));
    runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    expect(await runtime.sessions.getSettings(session.id))
      .toMatchObject({ workMode: 'coding', toolMode: 'script', permissionMode: 'full-access' });
    // A Run recorded before the split reports the surface it assembled, not a mode that no longer exists.
    expect(await runtime.runs.get(runId)).toMatchObject({ phase: 'completed', workMode: 'coding',
      effectiveConfig: { workMode: 'coding' } });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await runtime.close(); vi.unstubAllGlobals();
    if (path.dirname(homeDir) !== path.resolve(os.tmpdir()) || !path.basename(homeDir).startsWith('kodax-mode-settings-')) throw new Error('Unsafe cleanup');
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);
