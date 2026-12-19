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

  it('preserves REVIEW SCOPE, Working Directory, and git/project probes for read-only code review sessions without shell discipline', async () => {
    const providerName = 'feature-345-readonly-review-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    initRealGitWorkspace(workspace, 'FEATURE_345_REVIEW_AGENTS');
    const { client } = await openConnectedHost(home, providerName, 'feature-345-review-e2e');

    const session = await createDirectSession(client, workspace, providerName, ['read', 'grep']);
    const runInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Review the repository README.',
    });
    const run = await client.call('run.wait', { runId: runInput.input.runId!, timeoutMs: 20_000 });
    expect(run.run.outcome?.status).toBe('completed');

    const system = provider.observedSystems.at(-1) ?? '';
    const fullContext = [system, ...provider.observedUserTexts].join('\n');

    expect(system).toContain('REVIEW SCOPE:');
    expect(system).toContain('Working Directory:');
    expect(system).not.toContain('Shell defaults:');
    expect(system).not.toContain('Workspace discipline:');
    expect(system).not.toContain('live descendants');
    expect(system).not.toContain('Effective permissions (host authority)');
    expect(fullContext).toContain(`Project: ${path.basename(workspace)}`);
    expect(fullContext).toContain('Git Branch:');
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
});
