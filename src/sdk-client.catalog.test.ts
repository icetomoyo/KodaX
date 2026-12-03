import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import {
  KodaXBaseProvider, KodaXProviderError, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';
import { BUILTIN_COMMANDS } from '../packages/repl/src/interactive/commands.js';
import { createInteractiveContext } from '../packages/repl/src/interactive/context.js';
import type { CommandCallbacks, CurrentConfig } from '../packages/repl/src/commands/types.js';
import { ArgumentCompleter } from '../packages/repl/src/interactive/completers/argument-completer.js';
import { awaitLatestCodingMemoryReviewDrain, LEARNING_REVIEW_TOOL } from '@kodax-ai/coding';
import type { ClientSessionSettingsPatch } from '@kodax-ai/coding/client-contract';
import { listCliResumeSessions } from '../packages/repl/src/cli-resume.js';
import { resolveBareResume } from './kodax_resume.js';
import { createRequestId, type HostCallParams, type HostSessionView, type KodaXHostClient } from './host-protocol/host-client.js';
import { createReplClientPlane } from './repl-host/plane.js';
import { createReplSessionBindings } from './repl-host/sessions.js';
import { createReplCatalog, createReplConfig } from './repl-host/settings.js';

class CatalogProvider extends KodaXBaseProvider {
  readonly name = 'product-catalog-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_CATALOG_TEST_KEY', model: 'catalog-test', supportsThinking: false,
  };
  async stream(): Promise<KodaXStreamResult> {
    return { textBlocks: [{ type: 'text', text: 'ok' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
/** Two v2 clients of one Host, as two REPLs would be. */
let first: KodaXHostClient<'local'>;
let second: KodaXHostClient<'local'>;

/** The provider key comes from the Host's environment, so the REPL faces lend nothing. */
const noLeases = async () => undefined;
type SettingsPatch = HostCallParams<'session.settings.update'>['patch'];

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-catalog-'));
  registerModelProvider('product-catalog-test', () => new CatalogProvider());
  vi.stubEnv('KODAX_PRODUCT_CATALOG_TEST_KEY', 'test-only');
  await startCatalogHost();
});

async function startCatalogHost(defaultModel?: string): Promise<void> {
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-catalog-test', defaultModel });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire the catalog Host.');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: '\\\\.\\pipe\\kodax-catalog-' + randomUUID() }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  first = await connectTestHost(host, paths);
  second = await connectTestHost(host, paths);
}

async function stopCatalogHost(): Promise<void> {
  await Promise.all([first.close(), second.close()]);
  await host.close();
  await runtime.close();
}

afterEach(async () => {
  await Promise.allSettled([first?.close(), second?.close()]);
  await host?.close();
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function createSession(client: KodaXHostClient<'local'>, projectRoot = homeDir, title?: string) {
  return (await client.call('session.create', {
    requestId: createRequestId(), projectRoot, ...(title !== undefined ? { title } : {}),
  })).session;
}

async function updateSettings(client: KodaXHostClient<'local'>, sessionId: string, patch: SettingsPatch): Promise<void> {
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch });
}

async function readSettings(client: KodaXHostClient<'local'>, sessionId: string) {
  return (await client.call('session.settings.get', { sessionId })).settings;
}

/** Follows the Session's view; the answer stops following it. */
async function follow(client: KodaXHostClient<'local'>, sessionId: string, onView: (view: HostSessionView<'local'>) => void) {
  const observation = await client.observeSession(sessionId, { onView: view => onView(view) });
  return () => observation.close();
}

async function submit(client: KodaXHostClient<'local'>, sessionId: string, text: string): Promise<string> {
  const { input } = await client.call('input.submit', { requestId: randomUUID(), sessionId, text });
  if (!input.runId) throw new Error('Expected an admitted Run');
  return input.runId;
}

const failingUi: CommandCallbacks['ui'] = {
  async select() { throw new Error('Unexpected selection'); },
  async confirm() { throw new Error('Unexpected confirmation'); },
  async input() { throw new Error('Unexpected input'); },
};

it('isolates existing Sessions from saved defaults, including cleared choices and Host restart', async () => {
  const initial = { provider: 'openai', model: 'first-model', effort: 'low', permissionMode: 'accept-edits' } as const;
  await createReplConfig(first).patch(initial);
  const right = await createSession(second, path.join(homeDir, 'right'));
  await createReplConfig(first).patch({ model: 'other-model', effort: 'max', permissionMode: 'full-access' });
  let settings: unknown;
  let close = await follow(second, right.id, view => { settings = view.settings; });
  try { await expect.poll(() => settings).toMatchObject(initial); }
  finally { close(); }
  const next = await createSession(first);
  let nextSettings: unknown;
  close = await follow(first, next.id, view => { nextSettings = view.settings; });
  try { await expect.poll(() => nextSettings).toMatchObject({ model: 'other-model', effort: 'max', permissionMode: 'full-access' }); }
  finally { close(); }
  await updateSettings(second, right.id, { model: null, effort: null });
  await createReplConfig(first).patch({ model: 'third-model', effort: 'high' });
  const cleared = await readSettings(first, right.id);
  expect(cleared.model).toBeUndefined();
  expect(cleared.effort).toBeUndefined();
  await stopCatalogHost();
  await startCatalogHost();
  const restored = await readSettings(second, right.id);
  expect(restored.model).toBeUndefined();
  expect(restored.effort).toBeUndefined();
  let observed: unknown;
  close = await follow(second, right.id, view => { observed = view.settings; });
  try {
    await expect.poll(() => observed).toBeDefined();
    expect(observed).toMatchObject({ permissionMode: 'accept-edits' });
    expect(observed).not.toMatchObject({ model: 'third-model' });
    await updateSettings(first, right.id, { effort: 'low' });
    await expect.poll(() => observed).toMatchObject({ effort: 'low' });
  } finally { close(); }
});

it('initializes legacy Session defaults once while preserving explicit settings and revisions', async () => {
  const session = await createSession(first);
  const file = path.join(homeDir, '.kodax', 'runtime', 'profiles', 'default', 'session-settings', `${session.id}.json`);
  await writeFile(file, JSON.stringify({ revision: 7, value: { effort: 'low' } }));
  await createReplConfig(first).patch({ model: 'legacy-initial', effort: 'max', permissionMode: 'plan' });
  expect(await readSettings(first, session.id)).toMatchObject({ effort: 'low' });
  const stored: unknown = JSON.parse(await readFile(file, 'utf8'));
  expect(stored).toMatchObject({ revision: 7, defaults: { model: 'legacy-initial' } });
  await createReplConfig(first).patch({ model: 'later-default', permissionMode: 'full-access' });
  let observed: unknown;
  const close = await follow(second, session.id, view => { observed = view.settings; });
  try { await expect.poll(() => observed).toMatchObject({ model: 'legacy-initial', effort: 'low', permissionMode: 'plan' }); }
  finally { close(); }
});

it('uses isolated model defaults for actual Runs, including clear, fork and Host restart', async () => {
  await createReplConfig(first).patch({ provider: 'product-catalog-test', model: 'original-model', effort: 'low' });
  const session = await createSession(first);
  await updateSettings(first, session.id, { permissionMode: 'full-access' });
  await createReplConfig(second).patch({ model: 'peer-model', effort: 'max' });
  async function run(id: string, expected: string | undefined) {
    const runId = await submit(first, id, 'Say hello.');
    expect((await first.call('run.wait', { runId })).run.phase).toBe('completed');
    expect((await runtime.runs.get(runId)).model).toBe(expected);
  }
  await run(session.id, 'original-model');
  const fork = await createReplSessionBindings(first, noLeases).sessions.fork!({ sessionId: session.id });
  if (!fork) throw new Error('Expected a forked Session');
  await run(fork, 'original-model');
  await updateSettings(first, session.id, { model: null, effort: null });
  await run(session.id, undefined);
  await stopCatalogHost();
  await startCatalogHost('peer-model');
  let budgetModel: string | undefined;
  const close = await follow(first, session.id, view => { budgetModel = view.contextBudget?.model; });
  try { await expect.poll(() => budgetModel).toBe('catalog-test'); }
  finally { close(); }
  await run(session.id, undefined);
  await run(fork, 'original-model');
});

it('lists real Host skills, commands, and effective config through typed queries', async () => {
  // Skills come from the Host's real registry: built-in Skills ship with the
  // product, so both clients see the same non-empty typed inventory.
  const skills = (await first.call('skill.list', { projectRoot: homeDir })).items;
  expect(skills.length).toBeGreaterThan(0);
  // The registry resolves from real installed locations (user overrides may
  // shadow the built-in), so the typed shape is pinned, not the origin.
  const review = skills.find((skill) => skill.name === 'code-review');
  expect(review).toBeDefined();
  expect(review!.source.length).toBeGreaterThan(0);
  expect(typeof review!.description).toBe('string');
  expect(review!.description.length).toBeGreaterThan(0);
  expect(review!.path.length).toBeGreaterThan(0);
  expect((await second.call('skill.list', { projectRoot: homeDir })).items.map((skill) => skill.name))
    .toEqual(skills.map((skill) => skill.name));

  // Commands come from the Host's real command registry for the workspace:
  // those the Host carries out. The REPL runs its own, such as /help, itself.
  await mkdir(path.join(homeDir, '.kodax', 'commands'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'commands', 'release.md'),
    ['---', 'name: release', 'description: Check the release', '---', 'Check the actual release gate.'].join('\n'));
  const commands = (await first.call('command.list', { projectRoot: homeDir })).items;
  expect(commands.find((command) => command.name === 'release')).toMatchObject({ description: 'Check the release' });
  expect(commands.find((command) => command.name === 'help')).toBeUndefined();
  expect((await second.call('command.list', { projectRoot: homeDir })).items.map((command) => command.name))
    .toEqual(commands.map((command) => command.name));
  for (const command of commands) {
    expect(typeof command.name).toBe('string');
    expect(typeof command.description).toBe('string');
    expect(typeof command.source).toBe('string');
  }

  // Config-effective: a saved default is readable by both clients and a real
  // reload confirms the same effective state.
  const firstConfig = createReplConfig(first);
  const secondConfig = createReplConfig(second);
  const config = await firstConfig.read();
  const reloaded = await secondConfig.reload();
  expect(reloaded).toMatchObject({ ok: true });
  expect(reloaded.config).toEqual(config);

  // A patch through one client must reach the other client after reload:
  // the saved-defaults file is Host-owned state, not per-connection cache.
  const desiredStallLog = !(config.stallLog ?? false);
  const patched = await firstConfig.patch({ stallLog: desiredStallLog });
  expect(patched.stallLog).toBe(desiredStallLog);
  const observed = await secondConfig.reload();
  expect(observed).toMatchObject({ ok: true });
  expect(observed.config.stallLog).toBe(desiredStallLog);
  expect((await secondConfig.read()).stallLog).toBe(desiredStallLog);

  await firstConfig.patch({ model: 'explicit-model', effort: 'high' });
  // JSON needs an explicit reset value; omission must keep unrelated defaults.
  await firstConfig.patch({ model: null, effort: null });
  const cleared = (await secondConfig.reload()).config;
  expect(cleared.model).toBeUndefined();
  expect(cleared.effort).toBeUndefined();
  expect(cleared.stallLog).toBe(desiredStallLog);
}, 60_000);

it('selects a Host-only model through the actual model command and clears it when switching provider', async () => {
  const config = createReplConfig(first);
  const peerConfig = createReplConfig(second);
  const catalog = createReplCatalog(first, noLeases);
  const plane = createReplClientPlane(first, noLeases);
  await config.patch({ providerModels: { 'openai': ['host-only'] } });
  const session = await createSession(first);
  const current: CurrentConfig = {
    provider: 'openai', agentMode: 'ama', thinking: false, reasoningMode: 'off',
    permissionMode: 'full-access',
  };
  // As the REPL does, Session choices go through its plane, which drops the settings v2 retired.
  const applyToSession = async (patch: ClientSessionSettingsPatch) => {
    if (!plane.updateSettings) throw new Error('The REPL plane has no Session settings.');
    await plane.updateSettings(session.id, patch);
  };
  const callbacks: CommandCallbacks = {
    config, catalog,
    exit() {}, async saveSession() {},
    async loadSession() { return 'missing'; }, async listSessions() {}, clearHistory() {}, printHistory() {},
    ui: failingUi,
    switchProvider: (provider, model) => applyToSession({ provider, model: model ?? null }),
    setEffort: effort => applyToSession({ effort: effort ?? null }),
    setReasoningMode: reasoningMode => applyToSession({ reasoningMode, thinking: reasoningMode !== 'off' }),
    setRepoIntelligenceRuntime: update => applyToSession({
      ...(update.mode !== undefined ? { repoIntelligenceMode: update.mode } : {}),
      ...(update.trace !== undefined ? { repoIntelligenceTrace: update.trace } : {}),
    }),
  };
  const command = BUILTIN_COMMANDS.find(item => item.name === 'model')!;
  const context = await createInteractiveContext({});
  const result = await command.handler(['/host-only'], context, callbacks, current);
  expect(result).toEqual({ success: true, message: '[Model: openai/host-only] Host default saved; Session applied' });
  expect(await peerConfig.read()).toMatchObject({ model: 'host-only' });
  expect(await readSettings(second, session.id)).toMatchObject({ model: 'host-only' });
  expect(await command.handler(['openai'], context, callbacks, current)).toMatchObject({ success: true });
  expect((await peerConfig.read()).model).toBeUndefined();
  expect((await readSettings(second, session.id)).model).toBeUndefined();
  await config.patch({ effort: 'high' });
  await updateSettings(first, session.id, { effort: 'high' });
  const effortCommand = BUILTIN_COMMANDS.find(item => item.name === 'effort')!;
  expect(await effortCommand.handler(['auto'], context, callbacks, current)).toMatchObject({ success: true });
  expect((await peerConfig.read()).effort).toBeUndefined();
  // A v2 Session keeps no reasoning mode or thinking switch: its effort says it all.
  expect((await readSettings(second, session.id)).effort).toBeUndefined();
  const repoCommand = BUILTIN_COMMANDS.find(item => item.name === 'repo-intel')!;
  expect(await repoCommand.handler(['mode', 'off'], context, callbacks, current)).toMatchObject({ success: true });
  expect(await peerConfig.read()).toMatchObject({ repoIntelligenceMode: 'off' });
  expect(await readSettings(second, session.id)).toMatchObject({ repoIntelligenceMode: 'off' });
  const completer = new ArgumentCompleter(() => ({ catalog, selection: () => current }));
  expect(await completer.getCompletions('/model openai/host', 18)).toContainEqual({
    text: 'openai/host-only', display: 'openai/host-only', description: 'host-only', type: 'argument',
  });
  await config.patch({ planModeEffort: 'high' });
  await updateSettings(first, session.id, { permissionMode: 'plan', effort: null, planModeEffort: 'high' });
  let effectiveEffort: string | undefined;
  const close = await follow(second, session.id, view => { effectiveEffort = view.settings.effort; });
  try { await expect.poll(() => effectiveEffort).toBe('high'); }
  finally { close(); }

  // Saving the default and applying it to the Session are reported apart.
  const other = await createSession(first);
  await updateSettings(first, other.id, { repoIntelligenceMode: 'full' });
  await config.patch({ repoIntelligenceMode: null });
  const patch = runtime.config.patch;
  runtime.config.patch = async () => { throw new Error('Injected Host save failure'); };
  try {
    expect(await repoCommand.handler(['mode', 'light'], context, callbacks, current)).toMatchObject({
      success: false, message: expect.stringMatching(/Host default save failed:.*Session applied/),
    });
    expect(await readSettings(second, session.id)).toMatchObject({ repoIntelligenceMode: 'light' });
    expect(await peerConfig.read()).not.toHaveProperty('repoIntelligenceMode');
  } finally { runtime.config.patch = patch; }
  runtime.config.patch = async (...input) => { await patch(...input); throw new Error('Injected post-save failure'); };
  try {
    expect(await repoCommand.handler(['mode', 'light'], context, callbacks, current)).toMatchObject({
      success: true, message: expect.stringMatching(/Host default saved.*confirmed.*Session applied/),
    });
    expect(await peerConfig.read()).toMatchObject({ repoIntelligenceMode: 'light' });
  } finally { runtime.config.patch = patch; }
  await first.call('session.delete', { requestId: createRequestId(), sessionId: session.id });
  expect(await repoCommand.handler(['mode', 'light'], context, callbacks, current)).toMatchObject({
    success: false, message: expect.stringMatching(/Host default saved; Session apply failed:/),
  });
  expect(await peerConfig.read()).toMatchObject({ repoIntelligenceMode: 'light' });
  expect(await readSettings(second, other.id)).toMatchObject({ repoIntelligenceMode: 'full' });
});

it('applies explicit execution controls and exposes only their safe effective facts across clients', async () => {
  vi.stubEnv('KODAX_STALL_LOG', '0');
  vi.stubEnv('KODAX_FALLBACK_PROVIDERS', 'old-shell-provider');
  const config = createReplConfig(first);
  const peerConfig = createReplConfig(second);
  await config.patch({ stallLog: true, fallbackProviders: ['product-catalog-test'] });
  expect(await peerConfig.readEffective()).toMatchObject({
    stallLog: { value: true, source: 'persisted', applied: true },
    fallbackProviders: { value: ['product-catalog-test'], source: 'persisted', applied: true },
  });
  await config.reload();
  expect((await peerConfig.readEffective()).stallLog.value).toBe(true);
  process.env.KODAX_STALL_LOG = '0';
  await config.reload();
  expect((await peerConfig.readEffective()).stallLog).toEqual({ value: false, source: 'environment', applied: true });
  await config.patch({ stallLog: false, fallbackProviders: null });
  expect((await peerConfig.readEffective()).fallbackProviders).toEqual({ value: [], source: 'unset', applied: true });
  expect((await peerConfig.readEffective()).stallLog.value).toBe(false);
  expect((await peerConfig.read()).fallbackProviders).toBeUndefined();
  const callbacks: CommandCallbacks = {
    config, exit() {}, async saveSession() {},
    async loadSession() { return 'missing'; }, async listSessions() {}, clearHistory() {}, printHistory() {},
    ui: failingUi,
  };
  const context = await createInteractiveContext({});
  const current: CurrentConfig = { provider: 'product-catalog-test', agentMode: 'ama', thinking: false, reasoningMode: 'off', permissionMode: 'full-access' };
  for (const [name, field] of [['stall-log', 'stallLog']] as const) {
    const command = BUILTIN_COMMANDS.find(item => item.name === name)!;
    expect(await command.handler(['on'], context, callbacks, current)).toMatchObject({ success: true });
    expect((await peerConfig.readEffective())[field].value).toBe(true);
    expect(await command.handler(['off'], context, callbacks, current)).toMatchObject({ success: true });
    expect((await peerConfig.readEffective())[field].value).toBe(false);
  }
  const fallback = BUILTIN_COMMANDS.find(item => item.name === 'fallback')!;
  expect(await fallback.handler(['product-catalog-test'], context, callbacks, current)).toMatchObject({ success: true });
  expect((await peerConfig.readEffective()).fallbackProviders.value).toEqual(['product-catalog-test']);
  expect(await fallback.handler(['off'], context, callbacks, current)).toMatchObject({ success: true });
  expect((await peerConfig.readEffective()).fallbackProviders.value).toEqual([]);
  const patch = runtime.config.patch;
  runtime.config.patch = async () => { throw new Error('Controlled save failure'); };
  try {
    expect(await fallback.handler(['product-catalog-test'], context, callbacks, current)).toMatchObject({
      success: false, message: expect.stringMatching(/Host default save failed:.*\nHost desired value not applied/),
    });
  } finally { runtime.config.patch = patch; }
  runtime.config.patch = async (...input) => { await patch(...input); throw new Error('Controlled post-save failure'); };
  try {
    expect(await fallback.handler(['product-catalog-test'], context, callbacks, current)).toMatchObject({
      success: true, message: expect.stringMatching(/Host default saved\nHost applied\nUpdate reported an error:/),
    });
  } finally { runtime.config.patch = patch; }
  const effective = runtime.config.readEffective;
  runtime.config.readEffective = async () => { throw new Error('Controlled effective query failure'); };
  try {
    expect(await fallback.handler(['product-catalog-test'], context, callbacks, current)).toMatchObject({
      success: false, message: expect.stringContaining('Host default saved; Effective state unavailable:'),
    });
  } finally { runtime.config.readEffective = effective; }
  // v2 answers the saved and the effective settings together, so the save is read once the effective query works again.
  expect((await peerConfig.read()).fallbackProviders).toEqual(['product-catalog-test']);
  await stopCatalogHost();
  vi.stubEnv('KODAX_STALL_LOG', '1');
  await startCatalogHost();
  expect((await createReplConfig(first).read()).stallLog).toBe(false);
  expect((await createReplConfig(second).readEffective()).stallLog).toEqual({ value: true, source: 'environment', applied: true });
});

it('uses saved log controls during the next actual stall sidecar execution without re-enabling the retired judge', async () => {
  vi.stubEnv('KODAX_VERIFIER_ALWAYS', '1');
  vi.stubEnv('KODAX_STALL_DETECT', '1');
  const sample = path.join(homeDir, 'sample.txt');
  await writeFile(sample, 'controlled read fixture');
  const probes = { verifier: 0, stall: 0 };
  class LogProvider extends KodaXBaseProvider {
    readonly name = 'execution-log-test';
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_PRODUCT_CATALOG_TEST_KEY', model: 'log-test', supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const [messages, tools] = args;
      const result = (name: string, input: Record<string, unknown>): KodaXStreamResult => ({
        textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: randomUUID(), name, input }], stopReason: 'tool_use',
      });
      if (tools.some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return result(LEARNING_REVIEW_TOOL.name,
        { memoryPlan: { actions: [], warnings: [] } });
      if (tools.some(tool => tool.name === 'emit_sidecar_verdict')) {
        probes.verifier += 1; return result('emit_sidecar_verdict', { verdict: 'accept' });
      }
      if (tools.some(tool => tool.name === 'report_stall_judgment')) {
        probes.stall += 1; return result('report_stall_judgment', { isStuck: false, reason: 'Controlled repeated reads.' });
      }
      const reads = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
        .filter(block => block.type === 'tool_result').length;
      if (reads < 5) return result('read', { path: sample });
      await new Promise<void>(resolve => setImmediate(resolve));
      return { textBlocks: [{ type: 'text', text: 'Inspected the sample.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('execution-log-test', () => new LogProvider());
  // The sidecars are the engine's; the saved log control reaches them without a client.
  for (const enabled of [true, false]) {
    await runtime.config.patch({ stallLog: enabled });
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { provider: 'execution-log-test', agentMode: 'ama', permissionMode: 'full-access', maxIter: 10 });
    const seen: string[] = [];
    const observation = await runtime.sessions.observeView(session.id, view => { seen.push(JSON.stringify(view.items)); });
    const before = { ...probes };
    try {
      const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: `logs-${enabled}`, text: 'Inspect the sample file repeatedly, then report.' });
      if (!accepted.runId) throw new Error('Expected immediate run');
      expect((await runtime.runs.await(accepted.runId)).phase).toBe('completed');
      await awaitLatestCodingMemoryReviewDrain(5_000);
      expect(probes.verifier).toBe(before.verifier);
      expect(probes.stall).toBeGreaterThan(before.stall);
      expect(seen.join('\n')).not.toContain('[Sidecar Verifier]');
      expect(seen.join('\n').includes('[Stall Sidecar]')).toBe(enabled);
    } finally { observation.close(); }
  }
}, 30_000);

it('finds resumable Host sessions beyond the first window and agrees with the read-only snapshot', async () => {
  const projectRoot = process.cwd();
  const session = await createSession(first, projectRoot, 'Old resumable');
  // The seed Run supplies saved history; repository analysis is outside this
  // discovery contract and otherwise scans the real checkout under CI load.
  await updateSettings(first, session.id, { provider: 'product-catalog-test', repoIntelligenceMode: 'off' });
  await first.call('run.wait', { runId: await submit(first, session.id, 'Saved history') });
  const sessionsDir = path.join(homeDir, '.kodax', 'sessions');
  for (let start = 0; start < 1001; start += 48) {
    await Promise.all(Array.from({ length: Math.min(48, 1001 - start) }, (_, offset) => {
      const id = `empty-${start + offset}`;
      return writeFile(path.join(sessionsDir, `${id}.jsonl`), JSON.stringify({
        _type: 'meta', id, title: id, gitRoot: projectRoot, scope: 'user', activeMessageCount: 0,
        createdAt: '2099-01-01T00:00:00.000Z',
      }) + '\n');
    }));
  }
  const binding = createReplSessionBindings(first, noLeases).sessions;
  expect((await binding.list!({ projectRoot, limit: 50 })).every(item => item.msgCount === 0)).toBe(true);
  const candidates = (await binding.list!({ projectRoot, scope: 'user', limit: Number.MAX_SAFE_INTEGER })).filter(item => item.msgCount > 0);
  expect((await listCliResumeSessions({ projectRoot, sessionsDir })).map(item => item.id)).toEqual(candidates.map(item => item.id));
  for (let start = 0; start < 1001; start += 48) {
    await Promise.all(Array.from({ length: Math.min(48, 1001 - start) }, (_, offset) => {
      const id = `empty-${start + offset}`;
      return writeFile(path.join(sessionsDir, `${id}.jsonl`), JSON.stringify({
        _type: 'meta', id, title: id, gitRoot: projectRoot, scope: 'user', activeMessageCount: 1,
        createdAt: '2099-01-01T00:00:00.000Z',
      }) + '\n');
    }));
  }
  expect(await resolveBareResume({ cwd: projectRoot,
    listSessions: input => listCliResumeSessions({ ...input, sessionsDir }),
    pickSession: async items => { expect(items.length).toBe(1002); return items.find(item => item.id === session.id); },
  })).toMatchObject({ kind: 'continue', argv: ['-r', session.id] });
  await first.call('session.archive', { requestId: createRequestId(), sessionId: session.id });
  expect(await createReplSessionBindings(second, noLeases).sessions.read!(session.id)).toMatchObject({ archived: true });
  expect((await listCliResumeSessions({ projectRoot, sessionsDir })).map(item => item.id)).not.toContain(session.id);
  await first.call('session.delete', { requestId: createRequestId(), sessionId: session.id });
  await expect(second.call('session.get', { sessionId: session.id })).rejects.toMatchObject({ kodaxCode: 'not_found' });
}, 45_000);

it('changes the fallback used by real Workflow child execution', async () => {
  const requests: string[] = [];
  let failureStatus = 503;
  class FallbackProvider extends KodaXBaseProvider {
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_PRODUCT_CATALOG_TEST_KEY', model: 'fallback-test', supportsThinking: false };
    constructor(readonly name: string) { super(); }
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      // A background digest retains the child briefing in history; count only the active task request.
      const latestUserPrompt = [...args[0]].reverse().find(message => message.role === 'user')?.content;
      if (typeof latestUserPrompt === 'string' && latestUserPrompt.startsWith('# Child Agent Task')) requests.push(this.name);
      if (this.name === 'fallback-primary') throw new KodaXProviderError('Controlled upstream response body', this.name, { httpStatus: failureStatus, stage: 'transport' });
      return { textBlocks: [{ type: 'text', text: 'Fallback completed the inspection.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  for (const name of ['fallback-primary', 'fallback-secondary']) registerModelProvider(name, () => new FallbackProvider(name));
  // Fallback is chosen by the engine's Workflow children; the saved setting reaches them without a client.
  for (const [enabled, status] of [[true, 503], [false, 503], [true, 401], [true, 400]] as const) {
    failureStatus = status;
    await runtime.config.patch({ fallbackProviders: enabled ? ['fallback-secondary'] : null });
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { provider: 'fallback-primary', permissionMode: 'full-access' });
    const before = requests.length;
    const started = await runtime.workflows.start({ sessionId: session.id, projectRoot: homeDir, settingsDefaults: 'product', source: {
      kind: 'inline', manifest: { name: 'fallback-config', description: 'Verify fallback setting.', readOnly: true, phases: ['investigate'], maxAgents: 1, maxConcurrency: 1, patterns: ['fan-out-and-synthesize'] },
      source: 'async function run(wf) { const result = await wf.runAgent({ name: "reader", prompt: "Inspect the supplied facts.", readOnly: true }); return { synthesis: result.finalText }; }',
    } });
    if (started.kind !== 'started') throw new Error(started.reason);
    const outcome = await runtime.runs.await(started.runId);
    await awaitLatestCodingMemoryReviewDrain(5_000);
    expect(requests.slice(before)).toContain('fallback-primary');
    expect(requests.slice(before).includes('fallback-secondary'), JSON.stringify({ enabled, status, requestsSlice: requests.slice(before), outcome })).toBe(enabled && status === 503);
    if (!enabled || status !== 503) {
      expect(outcome.phase).toBe('failed');
      expect(outcome.error?.message).not.toContain('Controlled upstream response body');
    }
  }
}, 30_000);

it('uses the Host goal journal during an actual Run without a completion sidecar', async () => {
  const requests: string[] = [];
  let turn = 0;
  class GoalProvider extends KodaXBaseProvider {
    readonly name = 'goal-result-test';
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_PRODUCT_CATALOG_TEST_KEY', model: 'goal-test', supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const result = (name: string, input: Record<string, unknown>): KodaXStreamResult => ({
        textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: randomUUID(), name, input }], stopReason: 'tool_use', usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      });
      requests.push(args[4]?.forcedToolName ?? 'ordinary');
      if (args[1].some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return result(LEARNING_REVIEW_TOOL.name,
        { memoryPlan: { actions: [], warnings: [] } });
      if (++turn === 1) return result('create_goal', { objective: 'Inspect the requested result.' });
      if (turn === 2) return result('get_goal', {});
      if (turn === 3) return result('update_goal', { status: 'complete' });
      return { textBlocks: [{ type: 'text', text: 'Current requirements were checked.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('goal-result-test', () => new GoalProvider());
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { provider: 'goal-result-test', agentMode: 'ama', permissionMode: 'full-access', repoIntelligenceMode: 'off', maxIter: 4 });
  const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'goal-result', text: 'Create a goal, inspect the requested result, and mark the goal complete when finished.' });
  if (!accepted.runId) throw new Error('Expected immediate run');
  expect((await runtime.runs.await(accepted.runId)).phase).toBe('completed');
  expect(await runtime.sessions.readGoal(session.id)).toMatchObject({ status: 'complete', objective: 'Inspect the requested result.', tokensUsed: 600 });
  expect(requests).not.toContain('emit_sidecar_verdict');
  expect((await runtime.sessions.readHistory(session.id)).items.length).toBeGreaterThan(4);
});

it('keeps goal continuation out of user history while preserving the original input', async () => {
  let turn = 0;
  class Provider extends KodaXBaseProvider {
    readonly name = 'goal-continuation-test'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_PRODUCT_CATALOG_TEST_KEY', model: 'fixture', supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const tool = (name: string, input: Record<string, unknown>): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [],
        toolBlocks: [{ type: 'tool_use', id: randomUUID(), name, input }], stopReason: 'tool_use' });
      if (args[1].some(item => item.name === LEARNING_REVIEW_TOOL.name)) return tool(LEARNING_REVIEW_TOOL.name,
        { memoryPlan: { actions: [], warnings: [] } });
      if (++turn === 1) return tool('create_goal', { objective: 'Finish the actual requested result.' });
      if (turn === 3) return tool('update_goal', { status: 'complete' });
      return { textBlocks: [{ type: 'text', text: turn === 2 ? 'Still checking the result.' : 'Checks finished.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('goal-continuation-test', () => new Provider());
  const session = await runtime.sessions.create({ projectPath: homeDir });
  await runtime.sessions.updateSettings(session.id, { provider: 'goal-continuation-test', permissionMode: 'full-access', repoIntelligenceMode: 'off', maxIter: 5 });
  const original = 'Create a goal and finish the requested result.';
  const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'goal-continuation', text: original });
  if (!accepted.runId) throw new Error('Expected immediate Run');
  expect((await runtime.runs.await(accepted.runId)).phase).toBe('completed');
  expect(turn).toBe(4);
  const history = await runtime.sessions.readHistory(session.id);
  expect(history.items.filter(item => item.type === 'user').map(item => item.text)).toEqual([original]);
});
