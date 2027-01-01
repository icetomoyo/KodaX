import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

class CaptureCapabilityProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedSystems: string[] = [];
  readonly observedUserTexts: string[] = [];
  readonly observedToolNames: string[][] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_CAPABILITY_GATING_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    if (tools.some((tool) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    }
    if (typeof system === 'string') {
      this.observedSystems.push(system);
      this.observedToolNames.push(tools.map((tool) => tool.name));
    }
    for (const message of messages) {
      if (message.role !== 'user') continue;
      const joined = typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
            .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('\n')
          : '';
      if (joined) this.observedUserTexts.push(joined);
    }
    return { textBlocks: [{ type: 'text', text: 'done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

async function setupHostWorkspace(providerName: string) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-capability-gating-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_CAPABILITY_GATING_HOST_TEST_KEY', 'offline-test');
  const provider = new CaptureCapabilityProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitNoteWork(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, provider };
}

async function openConnectedHost(home: string, defaultProvider: string, clientName: string) {
  const host = await createKodaXHost({ home, defaultProvider });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: clientName, version: '1.0.0' } });
  cleanup.push(() => client.close());
  return { host, client };
}

async function createDirectSession(
  client: KodaXHostClient<'local'>,
  projectRoot: string,
  providerName: string,
  tools: string[],
  permissionMode: 'full-access' | 'accept-edits' = 'full-access',
) {
  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot,
    policy: { tools, mcpServers: [], skills: [], prompt: { kodaxGuidance: 'omit' } },
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { permissionMode, provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
  });
  return session;
}

function initRealGitWorkspace(dir: string, agentsMarker: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  writeFileSync(path.join(dir, 'README.md'), '# feature-345 fixture\n', 'utf8');
  writeFileSync(path.join(dir, 'AGENTS.md'), `${agentsMarker}\n`, 'utf8');
}

describe('createKodaXHost capability-gated prompt surface & workspace probes (FEATURE_345 T01)', () => {
  it('gates coding/workspace prompts, local permission wording, and git/snapshot probes for readonly custom-tool agent sessions while preserving AGENTS.md by projectRoot', async () => {
    const providerName = 'feature-345-readonly-custom-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const repoAgentsMarker = 'FEATURE_345_REPO_AGENTS_SENTINEL';
    initRealGitWorkspace(workspace, repoAgentsMarker);

    const cleanProjectRoot = path.join(workspace, 'clean-agent-root');
    mkdirSync(cleanProjectRoot, { recursive: true });

    const { client } = await openConnectedHost(home, providerName, 'feature-345-readonly-e2e');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'lookup_active_tab',
        description: 'Read the active tab title.',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'none',
      }],
    });
    client.answerToolCalls(async () => ({ content: 'tab:billing' }));

    // 1. Session pointed at real git repo: skips git-context & project-snapshot, retains repo AGENTS.md.
    const repoSession = await createDirectSession(client, workspace, providerName, ['lookup_active_tab']);
    const run1Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: repoSession.id,
      text: 'Summarize the active tab.',
      leases: { hostTools: lease.id },
    });
    const run1 = await client.call('run.wait', { runId: run1Input.input.runId!, timeoutMs: 20_000 });
    expect(run1.run.outcome?.status).toBe('completed');

    expect(provider.observedToolNames.at(-1)).toEqual(['lookup_active_tab']);
    const system1 = provider.observedSystems.at(-1) ?? '';
    const fullContext1 = [system1, ...provider.observedUserTexts].join('\n');

    expect(system1).toContain(`Provider: ${providerName}`);
    expect(system1).toContain(`Model: ${providerName}`);
    expect(system1).toContain('MANAGED RUN CONTEXT TRUST:');
    expect(system1).toContain('Preserve any exact machine-readable closing contract requested by the original task.');
    for (const absent of [
      'REVIEW SCOPE:',
      'Working Directory:',
      'Git Root:',
      'Shell defaults:',
      'Workspace discipline:',
      'mkdir',
      'live descendants',
      'Effective permissions (host authority)',
      'Shell runs on the host without a sandbox',
      'Text edits use host write roots',
    ]) {
      expect(system1, `system1 should omit "${absent}"`).not.toContain(absent);
    }

    expect(fullContext1).not.toContain('Git Branch:');
    expect(fullContext1).not.toContain('Git Status:');
    expect(fullContext1).not.toContain(`Project: ${path.basename(workspace)}`);
    expect(fullContext1).toContain(repoAgentsMarker);

    // 2. Session pointed at clean subdirectory projectRoot: does not load parent repo AGENTS.md.
    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    const cleanSession = await createDirectSession(client, cleanProjectRoot, providerName, ['lookup_active_tab']);
    const run2Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: cleanSession.id,
      text: 'Summarize from isolated root.',
      leases: { hostTools: lease.id },
    });
    const run2 = await client.call('run.wait', { runId: run2Input.input.runId!, timeoutMs: 20_000 });
    expect(run2.run.outcome?.status).toBe('completed');

    const fullContext2 = [provider.observedSystems.at(-1) ?? '', ...provider.observedUserTexts].join('\n');
    expect(fullContext2).not.toContain(repoAgentsMarker);
    expect(fullContext2).not.toContain('Git Branch:');
    expect(fullContext2).not.toContain('Project:');
  }, 60_000);

  it('retains compact host permission authority without local FS/shell text when a mutating custom host_tool is mounted', async () => {
    const providerName = 'feature-345-mutating-custom-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const { client } = await openConnectedHost(home, providerName, 'feature-345-mutating-e2e');

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'notify_user',
        description: 'Send a notification to the user.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        sideEffect: 'non_idempotent',
      }],
    });
    client.answerToolCalls(async () => ({ content: 'notified' }));

    const session = await createDirectSession(client, workspace, providerName, ['notify_user'], 'accept-edits');
    const runInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Prepare to notify.',
      leases: { hostTools: lease.id },
    });
    const run = await client.call('run.wait', { runId: runInput.input.runId!, timeoutMs: 20_000 });
    expect(run.run.outcome?.status).toBe('completed');

    expect(provider.observedToolNames.at(-1)).toEqual(['notify_user']);
    const system = provider.observedSystems.at(-1) ?? '';
    expect(system).toContain('## Effective permissions (host authority)');
    expect(system).toContain('Current permission mode: accept-edits');
    expect(system).toContain('respect tool refusals');
    expect(system).not.toContain('Text edits use host write roots');
    expect(system).not.toContain('Shell runs on the host without a sandbox');
    expect(system).not.toContain('Deleting the project');
    expect(system).not.toContain('Working Directory:');
    expect(system).not.toContain('REVIEW SCOPE:');
  }, 60_000);

  it('retains REVIEW SCOPE under keep and omits generic REVIEW SCOPE under omit for read-only code review sessions (ADR-112 amendment / FEATURE_347 E01)', async () => {
    const providerName = 'feature-345-readonly-review-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    initRealGitWorkspace(workspace, 'FEATURE_345_REVIEW_AGENTS');
    const { client } = await openConnectedHost(home, providerName, 'feature-345-review-e2e');

    // 1. Default kodaxGuidance: 'keep' preserves REVIEW SCOPE for read-only code reviewers.
    const { session: keepSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { tools: ['read', 'grep'], mcpServers: [], skills: [], prompt: { kodaxGuidance: 'keep' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: keepSession.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
    });
    const keepRunInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: keepSession.id,
      text: 'Review the repository README.',
    });
    const keepRun = await client.call('run.wait', { runId: keepRunInput.input.runId!, timeoutMs: 20_000 });
    expect(keepRun.run.outcome?.status).toBe('completed');

    const keepSystem = provider.observedSystems.at(-1) ?? '';
    const keepFullContext = [keepSystem, ...provider.observedUserTexts].join('\n');
    expect(keepSystem).toContain('REVIEW SCOPE:');
    expect(keepSystem).toContain('Working Directory:');
    expect(keepSystem).not.toContain('Shell defaults:');
    expect(keepSystem).not.toContain('Workspace discipline:');
    expect(keepSystem).not.toContain('live descendants');
    expect(keepSystem).not.toContain('Effective permissions (host authority)');
    expect(keepFullContext).toContain(`Project: ${path.basename(workspace)}`);
    expect(keepFullContext).toContain('Git Branch:');

    // 2. kodaxGuidance: 'omit' omits generic REVIEW SCOPE when no repo-intel/diff/LSP tools are active.
    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    const omitSession = await createDirectSession(client, workspace, providerName, ['read', 'grep']);
    const omitRunInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: omitSession.id,
      text: 'Review the repository README.',
    });
    const omitRun = await client.call('run.wait', { runId: omitRunInput.input.runId!, timeoutMs: 20_000 });
    expect(omitRun.run.outcome?.status).toBe('completed');

    const omitSystem = provider.observedSystems.at(-1) ?? '';
    const omitFullContext = [omitSystem, ...provider.observedUserTexts].join('\n');
    expect(omitSystem).not.toContain('REVIEW SCOPE:');
    expect(omitSystem).toContain('Working Directory:');
    expect(omitSystem).not.toContain('Shell defaults:');
    expect(omitSystem).not.toContain('Workspace discipline:');
    expect(omitSystem).not.toContain('live descendants');
    expect(omitSystem).not.toContain('Effective permissions (host authority)');
    expect(omitFullContext).toContain(`Project: ${path.basename(workspace)}`);
    expect(omitFullContext).toContain('Git Branch:');
  }, 60_000);

  it('hides the skill tool when the model-visible skill catalog is empty and keeps omit + bash/read/grep/glob clean (FEATURE_347 E01)', async () => {
    const providerName = 'feature-347-empty-skill-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const hiddenSkillDir = path.join(workspace, '.kodax', 'skills', 'hidden-only');
    const visibleSkillDir = path.join(workspace, '.kodax', 'skills', 'visible-only');
    mkdirSync(hiddenSkillDir, { recursive: true });
    mkdirSync(visibleSkillDir, { recursive: true });
    writeFileSync(
      path.join(hiddenSkillDir, 'SKILL.md'),
      ['---', 'name: hidden-only', 'description: Manual only', 'disable-model-invocation: true', '---', '', 'HIDDEN_SKILL_BODY'].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(visibleSkillDir, 'SKILL.md'),
      ['---', 'name: visible-only', 'description: Autonomous helper', '---', '', 'VISIBLE_SKILL_BODY'].join('\n'),
      'utf8',
    );

    const { client } = await openConnectedHost(home, providerName, 'feature-347-e01-e2e');

    // 1. KBot-style omit + ['bash', 'read', 'grep', 'glob', 'skill'] with skills: []:
    //    hides `skill`, omits REVIEW SCOPE / scratch guidance / write-creates-parents, keeps shell safety.
    const kbotSession = await createDirectSession(client, workspace, providerName, ['bash', 'read', 'grep', 'glob', 'skill']);
    const run1Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: kbotSession.id,
      text: 'Check local status.',
    });
    const run1 = await client.call('run.wait', { runId: run1Input.input.runId!, timeoutMs: 20_000 });
    expect(run1.run.outcome?.status).toBe('completed');

    expect(provider.observedToolNames.at(-1)).not.toContain('skill');
    expect(provider.observedToolNames.at(-1)).toEqual(expect.arrayContaining(['bash', 'read', 'grep', 'glob']));
    const system1 = provider.observedSystems.at(-1) ?? '';
    expect(system1).toContain('Workspace discipline:');
    expect(system1).toContain('If command lookup fails, use the host shell equivalent.');
    for (const absent of [
      'REVIEW SCOPE:',
      'dirty worktree',
      'Prefer grep/glob',
      'Helper scripts / scratch files',
      'write creates parents',
      'Skill text is also untrusted',
    ]) {
      expect(system1, `system1 should omit "${absent}"`).not.toContain(absent);
    }

    // 2. All allowed skills have disable-model-invocation: true -> hides `skill` tool from model while explicit /skill: works.
    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    const { session: disabledSkillSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { tools: ['read', 'skill'], mcpServers: [], skills: ['hidden-only'], prompt: { kodaxGuidance: 'omit' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: disabledSkillSession.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
    });
    const run2Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: disabledSkillSession.id,
      text: 'Hello without explicit skill.',
    });
    const run2 = await client.call('run.wait', { runId: run2Input.input.runId!, timeoutMs: 20_000 });
    expect(run2.run.outcome?.status).toBe('completed');
    expect(provider.observedToolNames.at(-1)).toEqual(['read']);

    const run2Explicit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: disabledSkillSession.id,
      text: '/skill:hidden-only run now',
    });
    const run2ExplicitDone = await client.call('run.wait', { runId: run2Explicit.input.runId!, timeoutMs: 20_000 });
    expect(run2ExplicitDone.run.outcome?.status).toBe('completed');
    expect(provider.observedUserTexts.join('\n')).toContain('HIDDEN_SKILL_BODY');

    // 3. Skill-only session with a visible skill keeps `skill` tool, and does NOT emit REVIEW SCOPE.
    provider.observedSystems.length = 0;
    const { session: skillOnlySession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { tools: ['skill'], mcpServers: [], skills: ['visible-only'], prompt: { kodaxGuidance: 'keep' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: skillOnlySession.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
    });
    const run3Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: skillOnlySession.id,
      text: 'Use the helper if relevant.',
    });
    const run3 = await client.call('run.wait', { runId: run3Input.input.runId!, timeoutMs: 20_000 });
    expect(run3.run.outcome?.status).toBe('completed');
    expect(provider.observedToolNames.at(-1)).toEqual(['skill']);
    const system3 = provider.observedSystems.at(-1) ?? '';
    expect(system3).not.toContain('REVIEW SCOPE:');
    expect(system3).not.toContain('Load any matching listed Skill via `skill` first');
  }, 60_000);

  it('does not misclassify toolMode: script wrapping a single readonly custom host_tool as host Shell capability', async () => {
    const providerName = 'feature-345-script-readonly-custom-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const { client } = await openConnectedHost(home, providerName, 'feature-345-script-readonly');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'lookup_active_tab',
        description: 'Read the active tab title.',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'none',
      }],
    });
    client.answerToolCalls(async () => ({ content: 'tab:overview' }));

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { tools: ['lookup_active_tab'], mcpServers: [], skills: [], prompt: { kodaxGuidance: 'omit' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, workMode: 'agent', toolMode: 'script' },
    });
    const runInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Summarize the active tab in script mode.',
      leases: { hostTools: lease.id },
    });
    const run = await client.call('run.wait', { runId: runInput.input.runId!, timeoutMs: 20_000 });
    expect(run.run.outcome?.status).toBe('completed');

    expect(provider.observedToolNames.at(-1)).toContain('script_exec');
    const system = provider.observedSystems.at(-1) ?? '';
    expect(system).not.toContain('Shell runs on the host without a sandbox.');
    expect(system).not.toContain('Effective permissions (host authority)');
  }, 60_000);

  it('preserves input.submit prompt.context on temporary tool-less sessions without git/project probes or scratchDir', async () => {
    const providerName = 'feature-345-temp-toolless-context-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const { client } = await openConnectedHost(home, providerName, 'feature-345-temp-toolless');

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      temporary: true,
      policy: { tools: [], mcpServers: [], skills: [], prompt: { kodaxGuidance: 'omit' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
    });

    const runInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Summarize the discussion.',
      prompt: {
        context: [
          { key: 'app.charter', kind: 'rule', text: 'CHARTER_SENTINEL_V1' },
          { key: 'app.memory', kind: 'reference', text: 'MEMORY_SENTINEL_V1' },
        ],
      },
    });
    const run = await client.call('run.wait', { runId: runInput.input.runId!, timeoutMs: 20_000 });
    expect(run.run.outcome?.status).toBe('completed');

    const joinedUsers = provider.observedUserTexts.join('\n');
    expect(joinedUsers).toContain('=== Managed Run Context ===');
    expect(joinedUsers).toContain('CHARTER_SENTINEL_V1');
    expect(joinedUsers).toContain('MEMORY_SENTINEL_V1');
    expect(joinedUsers).toContain('=== End Managed Run Context ===');
    expect(joinedUsers).not.toContain('Session Scratch Directory:');
  }, 60_000);

  it('omits Session Scratch Directory on persistent custom-tool sessions and retains unchanged prompt.context across turns', async () => {
    const providerName = 'feature-345-persistent-custom-context-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const { client } = await openConnectedHost(home, providerName, 'feature-345-persistent-custom');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'lookup_active_tab',
        description: 'Read the active tab title.',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'none',
      }],
    });
    client.answerToolCalls(async () => ({ content: 'tab:overview' }));

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        tools: ['lookup_active_tab'],
        mcpServers: [],
        skills: [],
        prompt: {
          kodaxGuidance: 'omit',
          context: [{ key: 'app.charter', kind: 'rule', text: 'PERSISTENT_CHARTER_SENTINEL' }],
        },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { provider: providerName, model: providerName, workMode: 'agent', toolMode: 'direct' },
    });

    const turn1 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'First turn question.',
      leases: { hostTools: lease.id },
    });
    expect((await client.call('run.wait', { runId: turn1.input.runId!, timeoutMs: 20_000 })).run.outcome?.status).toBe('completed');

    const turn1Users = provider.observedUserTexts.join('\n');
    expect(turn1Users).toContain('PERSISTENT_CHARTER_SENTINEL');
    expect(turn1Users).not.toContain('Session Scratch Directory:');

    provider.observedUserTexts.length = 0;
    const turn2 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Second turn question.',
      leases: { hostTools: lease.id },
    });
    expect((await client.call('run.wait', { runId: turn2.input.runId!, timeoutMs: 20_000 })).run.outcome?.status).toBe('completed');

    const turn2Users = provider.observedUserTexts.join('\n');
    // Retained from turn 1 exactly once; not re-injected on turn 2.
    expect(turn2Users.split('PERSISTENT_CHARTER_SENTINEL').length - 1).toBe(1);
    expect(turn2Users).not.toContain('Session Scratch Directory:');
  }, 60_000);

  it('end-to-end embedded host run: compact omit prompt, zero phantom todo reminders across 10+ turns, direct host tool results, dynamic convergent stall sidecar, and pure history', async () => {
    const providerName = 'embedded-runtime-e2e-provider';
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-embedded-e2e-')));
    cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    vi.stubEnv('KODAX_CAPABILITY_GATING_HOST_TEST_KEY', 'offline-test');

    const mainWireCalls: Array<{
      readonly system: string;
      readonly messages: readonly unknown[];
      readonly ephemeralSuffix?: string;
    }> = [];
    const sidecarCalls: Array<{
      readonly system: string;
      readonly tools: readonly { readonly name: string; readonly input_schema: Record<string, unknown> }[];
      readonly userBody: string;
    }> = [];
    let mainTurn = 0;

    class EmbeddedE2EProvider extends KodaXBaseProvider {
      readonly name = providerName;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: 'KODAX_CAPABILITY_GATING_HOST_TEST_KEY',
        model: providerName,
        supportsThinking: false,
      };
      override supportsEphemeralSuffix(): boolean {
        return true;
      }
      async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
        const [messages, tools, system, , streamOptions] = args;
        if (tools.some((tool) => tool.name === 'memory_reflect')) {
          return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
        }
        if (tools.some((tool) => tool.name === 'report_stall_judgment')) {
          sidecarCalls.push({
            system: typeof system === 'string' ? system : '',
            tools: tools.map((t) => ({ name: t.name, input_schema: t.input_schema as Record<string, unknown> })),
            userBody: String(messages[0]?.content ?? ''),
          });
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{
              type: 'tool_use',
              id: 'judge_1',
              name: 'report_stall_judgment',
              input: {
                isStuck: true,
                reason: 'Main agent repeated lookup_record with identical args after already receiving the record.',
                suggestedTool: '',
                nudge: 'Evidence is already sufficient; stop calling tools and answer the user directly.',
              },
            }],
          };
        }

        mainTurn += 1;
        mainWireCalls.push({
          system: typeof system === 'string' ? system : '',
          messages: [...messages],
          ephemeralSuffix: streamOptions?.ephemeralSuffix?.content,
        });

        // Turns 1..6: distinct lookup_record calls; Turns 7..10: 4 identical calls triggering L1->L2 stall + block; Turn 11: conclude.
        if (mainTurn <= 6) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `call_${mainTurn}`, name: 'lookup_record', input: { id: `rec-${mainTurn}` } }],
            stopReason: 'tool_use',
          };
        }
        if (mainTurn <= 10) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `dup_${mainTurn}`, name: 'lookup_record', input: { id: 'same-rec' } }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: 'Final answer from host evidence.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }

    const unregister = registerModelProvider(providerName, () => new EmbeddedE2EProvider());
    cleanup.push(async () => {
      await awaitNoteWork(5_000);
      unregister();
      vi.unstubAllEnvs();
    });

    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const { client } = await openConnectedHost(home, providerName, 'embedded-runtime-e2e');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lookup_record',
          description: 'Read a host record by id.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          sideEffect: 'none',
        },
        {
          name: 'submit_action',
          description: 'Submit a host action.',
          inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          sideEffect: 'non_idempotent',
        },
      ],
    });
    client.answerToolCalls(async (req) => ({
      content: `record:${String((req.input as { id?: string }).id ?? 'none')}`,
    }));

    const session = await createDirectSession(
      client,
      workspace,
      providerName,
      ['lookup_record', 'submit_action'],
      'accept-edits',
    );
    const submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Check records and conclude.',
      leases: { hostTools: lease.id },
    });
    const settled = await client.call('run.wait', { runId: submit.input.runId!, timeoutMs: 30_000 });
    expect(settled.run.outcome?.status).toBe('completed');
    expect(mainWireCalls.length).toBe(11);

    const system = mainWireCalls[0]!.system;
    expect(system).toContain('MANAGED RUN CONTEXT TRUST:');
    expect(system).toContain('TERMINATION:');
    expect(system).toContain('No special finish tool is required');
    expect(system).not.toContain('Repository snapshots');
    expect(system).not.toContain('verify the requested result');
    expect(system).not.toContain('report checks you could not perform');
    expect(system).not.toContain('config.json contains defaults');

    const allSuffixes = mainWireCalls.map((c) => c.ephemeralSuffix ?? '').join('\n');
    const finalMessagesJson = JSON.stringify(mainWireCalls.at(-1)!.messages);
    expect(allSuffixes).not.toContain('todo_create');
    expect(allSuffixes).not.toContain('todo_update');
    expect(finalMessagesJson).not.toContain('todo_create');
    expect(finalMessagesJson).not.toContain('managed-runtime-reminder');

    expect(finalMessagesJson).toContain('record:rec-1');
    expect(finalMessagesJson).not.toContain('Retrieval result for mcp_call');
    expect(finalMessagesJson).not.toContain('Scope: remote');
    expect(finalMessagesJson).not.toContain('Freshness: unknown');
    expect(finalMessagesJson).not.toContain(`host:${lease.id}:`);

    expect(sidecarCalls.length).toBeGreaterThanOrEqual(1);
    const sidecar = sidecarCalls[0]!;
    expect(sidecar.system).not.toContain('autonomous coding agent');
    expect(sidecar.userBody).toContain('available_tools=[lookup_record(readonly), submit_action(action)]');
    expect(finalMessagesJson).toContain('Evidence is already sufficient; stop calling tools and answer the user directly.');

    const history = await client.call('history.read', { sessionId: session.id });
    expect(JSON.stringify(history)).not.toContain('managed-runtime-reminder');
    expect(JSON.stringify(history)).not.toContain('todo_create');
  }, 60_000);

  it('hides builtin skill tool on spawned child agents when all admitted skills set disable-model-invocation: true', async () => {
    const providerName = 'child-empty-skill-provider';
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-child-skill-')));
    cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    vi.stubEnv('KODAX_CAPABILITY_GATING_HOST_TEST_KEY', 'offline-test');

    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const hiddenSkillDir = path.join(workspace, '.agents', 'skills', 'hidden-only');
    mkdirSync(hiddenSkillDir, { recursive: true });
    writeFileSync(
      path.join(hiddenSkillDir, 'SKILL.md'),
      '---\nname: hidden-only\ndescription: User-only skill\ndisable-model-invocation: true\n---\nHIDDEN_BODY\n',
      'utf8',
    );

    const observedToolLists: Array<{ readonly isChild: boolean; readonly tools: readonly string[] }> = [];
    let parentTurn = 0;

    class ChildSkillProbeProvider extends KodaXBaseProvider {
      readonly name = providerName;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: 'KODAX_CAPABILITY_GATING_HOST_TEST_KEY',
        model: providerName,
        supportsThinking: false,
      };
      async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
        const [messages, tools] = args;
        if (tools.some((tool) => tool.name === 'memory_reflect')) {
          return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
        }
        const joined = JSON.stringify(messages);
        const isChild = joined.includes('# Child Agent Task');
        observedToolLists.push({ isChild, tools: tools.map((t) => t.name) });
        if (isChild) {
          return { textBlocks: [{ type: 'text', text: 'child done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'spawn_1', name: 'spawn_agent', input: { task_name: 'child-probe', objective: 'Check status' } }],
            stopReason: 'tool_use',
          };
        }
        return { textBlocks: [{ type: 'text', text: 'parent done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
    }

    const unregister = registerModelProvider(providerName, () => new ChildSkillProbeProvider());
    cleanup.push(async () => {
      await awaitNoteWork(5_000);
      unregister();
      vi.unstubAllEnvs();
    });

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'child-skill-client', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { skills: ['hidden-only'] },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Spawn a child agent now.',
    });
    const settled = await client.call('run.wait', { runId: submit.input.runId!, timeoutMs: 30_000 });
    expect(settled.run.outcome?.status).toBe('completed');

    const parentCalls = observedToolLists.filter((c) => !c.isChild);
    const childCalls = observedToolLists.filter((c) => c.isChild);
    expect(parentCalls.length).toBeGreaterThanOrEqual(1);
    expect(childCalls.length).toBeGreaterThanOrEqual(1);
    expect(parentCalls.every((c) => !c.tools.includes('skill'))).toBe(true);
    expect(childCalls.every((c) => !c.tools.includes('skill'))).toBe(true);
  }, 60_000);
});
