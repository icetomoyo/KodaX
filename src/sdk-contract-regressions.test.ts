import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders, getRunScopedConfig, sideQuery,
  type KodaXStreamResult, type KodaXProviderConfig } from '@kodax-ai/llm';
import { awaitNoteWork } from '@kodax-ai/coding';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { isNoteReflectionRequest } from '../tests/note-reflection-request.js';
import { KodaXExtensionRuntime } from '../packages/coding/src/extensions/runtime.js';
import { dispatchManagedTask } from '../packages/coding/src/task-engine.js';
import { applyConfigEnvironment } from '../packages/repl/src/common/utils.js';

// A numeric token setting keeping its type is covered by
// packages/host/src/runtime-daemon/host-rpc.test.ts "reads and changes the saved configuration…".

const directories: string[] = [];

it('admits Partner identity with generic Agent tools without requiring a persona profile', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-sdk-partner-admission-')); directories.push(homeDir);
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'anthropic' });
  try {
    const session = await runtime.sessions.create({ surface: 'partner', profileId: 'space-partner', projectPath: homeDir });
    expect(await runtime.sessions.load(session.id)).toMatchObject({ surface: 'partner', profileId: 'space-partner' });
    await runtime.sessions.updateSettings(session.id, { workMode: 'agent', permissionMode: 'full-access' });
    const run = await runtime.runs.start({ sessionId: session.id, inputId: 'unbound', prompt: 'Write a document',
      options: { toolInvocation: { name: 'write', input: { path: join(homeDir, 'document.txt'), content: 'Partner generic Agent' } } } });
    expect((await runtime.runs.await(run.runId)).phase).toBe('completed');
  } finally { await runtime.close(); }
});
afterEach(async () => {
  await awaitNoteWork(5_000);
  clearRuntimeModelProviders(); vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it('audit: Script selected with a retired SA setting executes via the managed entry', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-sdk-script-sa-audit-'));
  directories.push(homeDir);
  let modelCalls = 0;
  class ScriptAuditProvider extends KodaXBaseProvider {
    readonly name = 'audit-script-sa'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_AUDIT_KEY', model: 'fixture', supportsThinking: false };
    async stream(): Promise<KodaXStreamResult> {
      modelCalls += 1;
      return { textBlocks: [{ type: 'text', text: 'Done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('audit-script-sa', () => new ScriptAuditProvider());
  vi.stubEnv('KODAX_AUDIT_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'audit-script-sa' });
  try {
    const session = await runtime.sessions.create({ title: 'SA Script audit', projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { workMode: 'coding', toolMode: 'script', permissionMode: 'full-access' });
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'script-sa-audit', text: 'Reply briefly.' });
    if (!accepted.runId) throw new Error('Expected an admitted Run');
    // The retired mode names the coding surface; the Run status reports the surface it ran on.
    expect(await runtime.runs.get(accepted.runId)).toMatchObject({ mode: 'managed_task', workMode: 'coding' });
    const result = await runtime.runs.await(accepted.runId);
    expect(modelCalls).toBeGreaterThan(0);
    expect({ phase: result.phase, error: String(result.error) }).toEqual({ phase: 'completed', error: 'undefined' });
  } finally { await runtime.close(); }
});

it.each(['permissionMode', 'planModeEffort'] as const)('audit: live %s change should update actual plan effort', async change => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-sdk-plan-effort-audit-'));
  directories.push(homeDir);
  const sample = join(homeDir, 'sample.txt');
  await writeFile(sample, 'Evidence');
  const entered = gate(); const release = gate();
  const requests: unknown[] = [];
  class AuditProvider extends KodaXBaseProvider {
    readonly name = 'audit-plan-effort'; readonly supportsThinking = true;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_AUDIT_KEY', model: 'fixture', supportsThinking: true };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      if (isNoteReflectionRequest(args[1].map(tool => tool.name))) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
      requests.push(typeof args[3] === 'object' ? { enabled: args[3].enabled, effort: args[3].effort } : args[3]);
      if (requests.length === 1) {
        entered.resolve(); await release.promise;
        return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{ type: 'tool_use', id: 'read-evidence', name: 'read', input: { path: sample } }] };
      }
      return { textBlocks: [{ type: 'text', text: 'Evidence read.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('audit-plan-effort', () => new AuditProvider());
  vi.stubEnv('KODAX_AUDIT_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'audit-plan-effort' });
  try {
    await runtime.config.patch({ effort: 'low' });
    const session = await runtime.sessions.create({ title: 'Plan effort audit', projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { provider: 'audit-plan-effort',
      permissionMode: change === 'permissionMode' ? 'full-access' : 'plan', planModeEffort: change === 'permissionMode' ? 'high' : 'low' });
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'effort-audit', text: 'Read the supplied sample file and report.' });
    if (!accepted.runId) throw new Error('Expected an admitted Run');
    await entered.promise;
    expect(requests[0]).toEqual({ enabled: true, effort: 'low' });
    await runtime.sessions.updateSettings(session.id, change === 'permissionMode' ? { permissionMode: 'plan' } : { planModeEffort: 'high' });
    let effectiveEffort: string | undefined;
    const observation = await runtime.sessions.observeView(session.id, view => { effectiveEffort = view.settings.effort; });
    observation.close();
    expect(effectiveEffort).toBe('high');
    release.resolve();
    await runtime.runs.await(accepted.runId);
    expect(requests[1]).toEqual({ enabled: true, effort: 'high' });
  } finally { release.resolve(); await runtime.close(); }
});

it('applies saved execution defaults only to subsequent Runs without changing ambient environment', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-sdk-defaults-')); directories.push(homeDir);
  vi.stubEnv('KODAX_MAX_OUTPUT_TOKENS', undefined);
  vi.stubEnv('KODAX_AUDIT_KEY', 'fixture');
  const snapshots: unknown[] = [];
  class Provider extends KodaXBaseProvider {
    readonly name = 'audit-defaults'; readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_AUDIT_KEY', model: 'fixture', maxOutputTokens: 7777, supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      // The previous Run's note reflection runs in the background; only the Runs' own requests count.
      if (!isNoteReflectionRequest(args[1].map(tool => tool.name))) {
        snapshots.push({ max: this.getEffectiveMaxOutputTokens(), scoped: structuredClone(getRunScopedConfig()) });
      }
      return { textBlocks: [{ type: 'text', text: 'Done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('audit-defaults', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'audit-defaults' });
  const session = await runtime.sessions.create({ projectPath: homeDir });
  const reply = async (inputId: string) => {
    const before = snapshots.length;
    const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId, text: 'Reply briefly.' });
    await runtime.runs.await(accepted.runId!);
    return snapshots[before];
  };
  const effective = () => runtime.config.readEffective();
  try {
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', reasoningMode: 'off' });
    for (const maxOutputTokens of [1234, 2345]) {
      await runtime.config.patch({
        maxOutputTokens,
        disablePromptCache: true,
        cacheWarming: 'run',
        lsp: false,
        fastModel: 'fast-fixture',
        providerModelTiers: { 'audit-defaults': { fast: 'provider-fast-fixture', deep: 'provider-deep-fixture' } },
      });
      await runtime.config.reload();
      expect(await reply(`config-${maxOutputTokens}`)).toMatchObject({ max: maxOutputTokens, scoped: { maxOutputTokens,
        disablePromptCache: true, cacheWarming: 'run', lsp: false, modelTiers: {
          providers: { 'audit-defaults': { fast: 'provider-fast-fixture', deep: 'provider-deep-fixture' } },
          fast: { model: 'fast-fixture' },
        } } });
      const config = await effective();
      expect(Number(config.entries.maxOutputTokens?.value)).toBe(maxOutputTokens);
      expect(config.entries.maxOutputTokens).toMatchObject({ applied: true });
      expect(config.entries.cacheWarming).toMatchObject({ value: 'run', applied: true });
      expect(config.application).toMatchObject({ maxOutputTokens: 'next_run', locale: 'restart' });
    }
    expect(process.env.KODAX_MAX_OUTPUT_TOKENS).toBeUndefined();
    applyConfigEnvironment({ maxOutputTokens: 2345, disablePromptCache: true, lsp: false, fastModel: 'fast-fixture' });
    await runtime.config.patch({ maxOutputTokens: null, disablePromptCache: null, cacheWarming: null, lsp: null, fastModel: null, providerModelTiers: null });
    await runtime.config.reload();
    expect(await reply('cleared')).toMatchObject({ max: 7777 });
    expect((await effective()).entries.maxOutputTokens?.value).toBeUndefined();
    process.env.KODAX_MAX_OUTPUT_TOKENS = '8888';
    await runtime.config.patch({ maxOutputTokens: 4096 });
    await runtime.config.reload();
    expect(await reply('external-env')).toMatchObject({ max: 8888 });
    await runtime.config.patch({ maxOutputTokens: null });
    expect(process.env.KODAX_MAX_OUTPUT_TOKENS).toBe('8888');
    const external = (await effective()).entries.maxOutputTokens;
    expect(Number(external?.value)).toBe(8888);
    expect(external).toMatchObject({ source: 'environment', applied: true });
  } finally { await runtime.close(); }
});

it('audit: effective tool scope should match the active extension tool ceiling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kodax-sdk-scope-audit-')); directories.push(directory);
  const runtime = new KodaXExtensionRuntime();
  try {
    const file = join(directory, 'only-read.mjs');
    await writeFile(file, "export default api => { api.runtime.setActiveTools(['read']); };\n");
    await runtime.loadExtension(file);
    const configs: import('@kodax-ai/coding').KodaXEffectiveTaskConfig[] = [];
    const schemas: string[][] = [];
    class ScopeProvider extends KodaXBaseProvider {
      readonly name = 'audit-scope'; readonly supportsThinking = false;
      protected readonly config = { apiKeyEnv: 'KODAX_AUDIT_KEY', model: 'fixture', supportsThinking: false };
      async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
        if (!isNoteReflectionRequest(args[1].map(tool => tool.name))) schemas.push(args[1].map(tool => tool.name));
        return { textBlocks: [{ type: 'text', text: 'Done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
    }
    registerModelProvider('audit-scope', () => new ScopeProvider());
    vi.stubEnv('KODAX_AUDIT_KEY', 'fixture');
    await dispatchManagedTask({ provider: 'audit-scope', agentMode: 'ama', workMode: 'agent', extensionRuntime: runtime,
      context: { executionCwd: directory, configHome: directory },
      events: { onEffectiveConfig: config => configs.push(config) } }, 'Inspect notes');
    expect(schemas.length).toBeGreaterThan(0);
    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0]!.toolScope).toEqual(['read']);
    expect(configs[0]!.modelToolScope).toEqual(schemas[0]);
    expect(configs[0]!.toolScope).not.toContain('run_skill_script');
  } finally { await runtime.dispose(); }
});

it('keeps main-session model, system prompt, tools, history, and promptCacheKey stable across interleaved sideQuery calls', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-sdk-kv-cache-')); directories.push(homeDir);
  vi.stubEnv('KODAX_KV_KEY', 'fixture');

  interface CapturedRequest {
    readonly model: string;
    readonly system: string;
    readonly toolNames: string[];
    readonly promptCacheKey: string | undefined;
    readonly scopedSessionId: string | undefined;
    readonly isSide: boolean;
  }

  const captured: CapturedRequest[] = [];
  class AffinityProvider extends KodaXBaseProvider {
    readonly name = 'kv-affinity'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_KV_KEY',
      model: 'main-pro',
      fastModel: 'main-flash',
      promptCacheAffinity: true,
      supportsThinking: false,
    };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const [messages, tools, system, , options] = args;
      const toolNames = tools.map(tool => tool.name);
      if (!isNoteReflectionRequest(toolNames)) {
        const isSide = system === 'SIDE_SYSTEM_PROMPT';
        captured.push({
          model: options?.modelOverride ?? this.getModel(),
          system,
          toolNames,
          promptCacheKey: options?.promptCacheKey,
          scopedSessionId: getRunScopedConfig()?.sessionId,
          isSide,
        });
        if (isSide) {
          return { textBlocks: [{ type: 'text', text: 'side-answer' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        return { textBlocks: [{ type: 'text', text: `main-reply-${messages.length}` }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
      return { textBlocks: [{ type: 'text', text: 'Done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }

  const providerInstance = new AffinityProvider();
  registerModelProvider('kv-affinity', () => providerInstance);
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'kv-affinity' });
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', reasoningMode: 'off' });

    const run1 = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'turn-1', text: 'Hello turn 1' });
    await runtime.runs.await(run1.runId!);

    const sideResult = await sideQuery({
      provider: providerInstance,
      tier: 'fast',
      sameProviderOnly: true,
      singleAttempt: true,
      cacheRetention: 'short',
      system: 'SIDE_SYSTEM_PROMPT',
      messages: [{ role: 'user', content: 'Classify sentiment' }],
      querySource: 'utility',
    });
    expect(sideResult.stopReason).toBe('end_turn');
    expect(sideResult.model).toBe('main-flash');
    expect(sideResult.text).toBe('side-answer');

    const run2 = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'turn-2', text: 'Hello turn 2' });
    await runtime.runs.await(run2.runId!);

    const mainCalls = captured.filter(entry => !entry.isSide);
    const sideCalls = captured.filter(entry => entry.isSide);
    expect(mainCalls).toHaveLength(2);
    expect(sideCalls).toHaveLength(1);

    // Side call must be completely isolated from the main session
    expect(sideCalls[0]).toMatchObject({
      model: 'main-flash',
      toolNames: [],
      promptCacheKey: undefined,
      scopedSessionId: undefined,
    });

    // Main session must keep identical model, system prompt, tool definitions, and cache affinity key
    expect(mainCalls[0]!.promptCacheKey).toBeTruthy();
    expect(mainCalls[1]!.model).toBe(mainCalls[0]!.model);
    expect(mainCalls[1]!.system).toBe(mainCalls[0]!.system);
    expect(mainCalls[1]!.toolNames).toEqual(mainCalls[0]!.toolNames);
    expect(mainCalls[1]!.promptCacheKey).toBe(mainCalls[0]!.promptCacheKey);

    // Main session transcript must not contain the sideQuery prompt or reply
    const history = await runtime.sessions.conversation(session.id);
    if (history === null) throw new Error('conversation history missing');
    const transcript = JSON.stringify(history.entries.map(entry => entry.message));
    expect(transcript).toContain('main-reply-');
    expect(transcript).not.toContain('SIDE_SYSTEM_PROMPT');
    expect(transcript).not.toContain('Classify sentiment');
    expect(transcript).not.toContain('side-answer');
  } finally {
    await runtime.close();
  }
});
