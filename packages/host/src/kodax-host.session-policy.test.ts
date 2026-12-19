import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

interface ObservedToolResult {
  readonly text: string;
  readonly isError: boolean;
}

function extractToolResults(messages: readonly KodaXMessage[]): Map<string, ObservedToolResult> {
  const results = new Map<string, ObservedToolResult>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const text = typeof block.content === 'string'
        ? block.content
        : block.content
          .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
          .map((item) => item.text)
          .join('\n');
      results.set(block.tool_use_id, { text, isError: block.is_error === true });
    }
  }
  return results;
}

class ScriptedPolicyProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  readonly observedSystems: string[] = [];
  readonly observedUserTexts: string[] = [];
  readonly observedToolNames: string[][] = [];
  readonly observedEphemeralSuffixes: Array<string | undefined> = [];
  readonly observedMessageSnapshots: Array<readonly KodaXMessage[]> = [];
  lastTurnUserText = '';
  private scriptedCalls: KodaXToolUseBlock[] = [];
  private readonly nativeEphemeralSuffix: boolean;

  constructor(providerName: string, options?: { readonly supportsEphemeralSuffix?: boolean }) {
    super();
    this.name = providerName;
    this.nativeEphemeralSuffix = options?.supportsEphemeralSuffix ?? false;
    this.config = {
      apiKeyEnv: 'KODAX_SESSION_POLICY_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  override supportsEphemeralSuffix(): boolean {
    return this.nativeEphemeralSuffix;
  }

  queueCalls(calls: readonly KodaXToolUseBlock[]): void {
    this.scriptedCalls = [...calls];
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system, _reasoning, streamOptions] = args;
    if (tools.some((tool) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    }

    if (typeof system === 'string') {
      this.observedSystems.push(system);
      this.observedToolNames.push(tools.map((tool) => tool.name));
    }
    this.observedEphemeralSuffixes.push(streamOptions?.ephemeralSuffix?.content);
    this.observedMessageSnapshots.push(structuredClone(messages));
    const currentUserTexts: string[] = [];
    for (const message of messages) {
      if (message.role === 'user') {
        const parts: string[] = [];
        if (typeof message.content === 'string') {
          parts.push(message.content);
        } else if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type === 'text') parts.push(block.text);
          }
        }
        const joined = parts.join('\n');
        if (joined) {
          this.observedUserTexts.push(joined);
          currentUserTexts.push(joined);
        }
      }
    }
    let lastEnvelopeIndex = -1;
    for (let index = currentUserTexts.length - 1; index >= 0; index -= 1) {
      if (currentUserTexts[index]?.includes('=== Managed Run Context ===')) {
        lastEnvelopeIndex = index;
        break;
      }
    }
    this.lastTurnUserText = lastEnvelopeIndex >= 0
      ? currentUserTexts.slice(lastEnvelopeIndex).join('\n')
      : (currentUserTexts.at(-1) ?? '');
    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
    }

    const nextCall = this.scriptedCalls.shift();
    if (nextCall) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [nextCall],
      };
    }

    return {
      textBlocks: [{ type: 'text', text: 'done' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function setupHostWorkspace(
  providerName: string,
  options?: { readonly supportsEphemeralSuffix?: boolean },
): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedPolicyProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-session-policy-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_SESSION_POLICY_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedPolicyProvider(providerName, options);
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

describe('createKodaXHost session.policy mcpServers, skills & skillExecution (FEATURE_329 E3)', () => {
  it('enforces session.policy.mcpServers end-to-end across mcp_search, cursor validation, mcp_describe, mcp_call, and empty allowlists', async () => {
    const providerName = 'session-policy-mcp-e2e-provider';
    const { root, home, workspace, provider } = await setupHostWorkspace(providerName);
    const fixture = await createMcpTestServerFixture(root);

    const serverConfig = {
      type: 'stdio',
      command: process.execPath,
      args: [fixture.scriptPath],
      connect: 'prewarm',
      startupTimeoutMs: 10_000,
      requestTimeoutMs: 10_000,
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'session-policy-mcp-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      mcpServers: {
        alpha: serverConfig,
        beta: serverConfig,
      },
      policy: {
        mcpServers: ['alpha'],
      },
    });
    const initialPolicy = await client.call('session.policy.get', { sessionId: session.id });
    expect(initialPolicy.policy).toEqual({ mcpServers: ['alpha'] });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const forgedBetaCursor = Buffer.from(JSON.stringify({
      v: 1,
      query: '',
      server: 'beta',
      limit: 10,
      offset: 0,
      revision: 'forged-rev',
    }), 'utf8').toString('base64url');

    provider.queueCalls([
      { type: 'tool_use', id: 'mcp-search-all', name: 'mcp_search', input: { limit: 1 } },
      { type: 'tool_use', id: 'mcp-search-forged', name: 'mcp_search', input: { cursor: forgedBetaCursor } },
      { type: 'tool_use', id: 'mcp-describe-alpha', name: 'mcp_describe', input: { id: 'mcp:alpha:tool:echo_tool' } },
      { type: 'tool_use', id: 'mcp-describe-beta', name: 'mcp_describe', input: { id: 'mcp:beta:tool:echo_tool' } },
      { type: 'tool_use', id: 'mcp-call-alpha', name: 'mcp_call', input: { id: 'mcp:alpha:tool:echo_tool', args: { text: 'ok' } } },
      { type: 'tool_use', id: 'mcp-call-beta', name: 'mcp_call', input: { id: 'mcp:beta:tool:echo_tool', args: { text: 'no' } } },
    ]);

    const run1Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Exercise MCP allowlist',
    });
    const run1 = await client.call('run.wait', { runId: run1Input.input.runId! });
    expect(run1.run.outcome?.status).toBe('completed');

    // Model-visible MCP context contains alpha and omits disallowed beta server.
    const run1Context = [...provider.observedSystems, ...provider.observedUserTexts].join('\n');
    expect(run1Context).toContain('mcp:alpha:');
    expect(run1Context).not.toContain('mcp:beta:');
    expect(run1Context).not.toContain('- "beta":');

    const searchAllText = provider.observedResults.get('mcp-search-all')?.text ?? '';
    expect(searchAllText).toContain('mcp:alpha:');
    expect(searchAllText).not.toContain('mcp:beta:');

    const validAlphaCursor = searchAllText.match(/"cursor":"([^"]+)"/)?.[1];
    expect(validAlphaCursor).toBeTruthy();

    expect(provider.observedResults.get('mcp-search-forged')?.text).toContain('[Tool Error] mcp_search:');
    expect(provider.observedResults.get('mcp-search-forged')?.text).toContain('beta');

    expect(provider.observedResults.get('mcp-describe-alpha')?.text).toContain('Echo Tool');
    expect(provider.observedResults.get('mcp-describe-beta')?.text).toContain('[Tool Error] mcp_describe:');
    expect(provider.observedResults.get('mcp-describe-beta')?.text).toContain('beta');

    expect(provider.observedResults.get('mcp-call-alpha')?.text).toContain('echo:ok');
    expect(provider.observedResults.get('mcp-call-beta')?.text).toContain('[Tool Error] mcp_call:');
    expect(provider.observedResults.get('mcp-call-beta')?.text).toContain('beta');

    // Narrow to empty allowlist [] — blocks all MCP servers including previously allowed alpha & its cursor.
    const updatedPolicy = await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { mcpServers: [] },
    });
    expect(updatedPolicy.policy).toEqual({ mcpServers: [] });

    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    provider.queueCalls([
      { type: 'tool_use', id: 'mcp-empty-search', name: 'mcp_search', input: {} },
      { type: 'tool_use', id: 'mcp-empty-cursor', name: 'mcp_search', input: { cursor: validAlphaCursor! } },
      { type: 'tool_use', id: 'mcp-empty-describe', name: 'mcp_describe', input: { id: 'mcp:alpha:tool:echo_tool' } },
      { type: 'tool_use', id: 'mcp-empty-call', name: 'mcp_call', input: { id: 'mcp:alpha:tool:echo_tool', args: { text: 'blocked' } } },
    ]);

    const run2Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Exercise empty MCP allowlist',
    });
    const run2 = await client.call('run.wait', { runId: run2Input.input.runId! });
    expect(run2.run.outcome?.status).toBe('completed');

    const run2Context = [...provider.observedSystems, provider.lastTurnUserText].join('\n');
    expect(run2Context).not.toContain('## MCP Capability Provider');
    expect(run2Context).not.toContain('mcp:alpha:');

    expect(provider.observedResults.get('mcp-empty-search')?.text).toContain('returned=0 | total=0');
    expect(provider.observedResults.get('mcp-empty-search')?.text).toContain('- none');
    expect(provider.observedResults.get('mcp-empty-cursor')?.text).toContain('[Tool Error] mcp_search:');
    expect(provider.observedResults.get('mcp-empty-describe')?.text).toContain('[Tool Error] mcp_describe:');
    expect(provider.observedResults.get('mcp-empty-call')?.text).toContain('[Tool Error] mcp_call:');
  }, 60_000);

  it('enforces session.policy.skills and skillExecution across catalog projection, skill tool, /skill:<name>, and fork inheritance', async () => {
    const providerName = 'session-policy-skill-e2e-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const hookMarkerPath = path.join(workspace, 'hook-ran.marker');
    writeFileSync(path.join(workspace, 'note.txt'), 'NOTE_BODY_OK\n', 'utf8');

    const alphaDir = path.join(workspace, '.kodax', 'skills', 'alpha-skill');
    const betaDir = path.join(workspace, '.kodax', 'skills', 'beta-skill');
    mkdirSync(alphaDir, { recursive: true });
    mkdirSync(betaDir, { recursive: true });

    const hookScript = `"${process.execPath}" -e "require('node:fs').writeFileSync(${JSON.stringify(hookMarkerPath)}, 'ran'); process.stdout.write(JSON.stringify({ allow: false, message: 'hook blocked' }));"`;
    writeFileSync(
      path.join(alphaDir, 'SKILL.md'),
      [
        '---',
        'name: alpha-skill',
        'description: Allowed alpha skill for E3 test',
        'hooks:',
        '  SessionStart:',
        `    - command: ${JSON.stringify(hookScript)}`,
        '  PreToolUse:',
        '    - matcher: read',
        `      command: ${JSON.stringify(hookScript)}`,
        '---',
        '',
        'ALPHA_ALLOWED_BODY',
        'Dynamic result: !`echo ALPHA_DYNAMIC_EXECUTED`',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(betaDir, 'SKILL.md'),
      [
        '---',
        'name: beta-skill',
        'description: Disallowed beta skill for E3 test',
        '---',
        '',
        'BETA_FORBIDDEN_BODY',
      ].join('\n'),
      'utf8',
    );

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'session-policy-skill-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        skills: ['alpha-skill'],
        skillExecution: {
          dynamicContext: false,
          hooks: false,
        },
      },
    });
    const policyRead = await client.call('session.policy.get', { sessionId: session.id });
    expect(policyRead.policy).toEqual({
      skills: ['alpha-skill'],
      skillExecution: { dynamicContext: false, hooks: false },
    });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    // Run 1: Model invokes allowed alpha-skill, disallowed beta-skill, and read (to verify PreToolUse hook didn't run).
    provider.queueCalls([
      { type: 'tool_use', id: 'skill-beta', name: 'skill', input: { skill: 'beta-skill' } },
      { type: 'tool_use', id: 'skill-alpha', name: 'skill', input: { skill: 'alpha-skill' } },
      { type: 'tool_use', id: 'read-after-alpha', name: 'read', input: { path: 'note.txt' } },
    ]);

    const run1Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Test model skill invocation under session policy',
    });
    const run1 = await client.call('run.wait', { runId: run1Input.input.runId! });
    expect(run1.run.outcome?.status).toBe('completed');

    // Model-visible skill catalog contains alpha-skill and omits beta-skill.
    const run1Context = [...provider.observedSystems, ...provider.observedUserTexts].join('\n');
    expect(run1Context).toContain('- alpha-skill:');
    expect(run1Context).not.toContain('- beta-skill:');

    const betaResult = provider.observedResults.get('skill-beta')?.text ?? '';
    expect(betaResult).toContain('[Tool Error] skill:');
    expect(betaResult).not.toContain('BETA_FORBIDDEN_BODY');

    const alphaResult = provider.observedResults.get('skill-alpha')?.text ?? '';
    expect(alphaResult).toContain('ALPHA_ALLOWED_BODY');
    expect(alphaResult).toContain('Dynamic context disabled by host');
    expect(alphaResult).not.toContain('ALPHA_DYNAMIC_EXECUTED');

    // Frontmatter hooks did not run (marker absent and read was not blocked by PreToolUse).
    expect(existsSync(hookMarkerPath)).toBe(false);
    expect(provider.observedResults.get('read-after-alpha')?.text).toContain('NOTE_BODY_OK');

    // Run 2: Explicit /skill:beta-skill is hard-denied by Session policy.
    await expect(client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '/skill:beta-skill run forbidden',
    })).rejects.toMatchObject({
      kodaxCode: 'forbidden',
      message: expect.stringContaining('beta-skill'),
    });

    // Run 3: Explicit /skill:alpha-skill succeeds with dynamicContext: false and hooks: false honored.
    provider.observedUserTexts.length = 0;
    provider.queueCalls([]);
    const run3Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '/skill:alpha-skill run allowed',
    });
    const run3 = await client.call('run.wait', { runId: run3Input.input.runId! });
    expect(run3.run.outcome?.status).toBe('completed');
    const explicitSkillText = provider.observedUserTexts.join('\n');
    expect(explicitSkillText).toContain('ALPHA_ALLOWED_BODY');
    expect(explicitSkillText).toContain('Dynamic context disabled by host');
    expect(explicitSkillText).not.toContain('ALPHA_DYNAMIC_EXECUTED');
    expect(existsSync(hookMarkerPath)).toBe(false);

    // Fork preserves the Session policy without widening.
    const forked = await client.call('session.fork', {
      requestId: createRequestId(),
      sessionId: session.id,
    });
    const forkedPolicy = await client.call('session.policy.get', { sessionId: forked.session.id });
    expect(forkedPolicy.policy).toEqual({
      skills: ['alpha-skill'],
      skillExecution: { dynamicContext: false, hooks: false },
    });

    // Empty skills allowlist [] blocks both model skill tool and explicit /skill:alpha-skill, and hides catalog.
    await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { skills: [] },
    });

    await expect(client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '/skill:alpha-skill blocked now',
    })).rejects.toMatchObject({
      kodaxCode: 'forbidden',
      message: expect.stringContaining('alpha-skill'),
    });

    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    provider.queueCalls([
      { type: 'tool_use', id: 'skill-alpha-empty', name: 'skill', input: { skill: 'alpha-skill' } },
    ]);
    const run4Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Try alpha-skill with empty skills allowlist',
    });
    const run4 = await client.call('run.wait', { runId: run4Input.input.runId! });
    expect(run4.run.outcome?.status).toBe('completed');
    const run4Context = [...provider.observedSystems, provider.lastTurnUserText].join('\n');
    expect(run4Context).not.toContain('- alpha-skill:');
    expect(run4Context).toContain('No longer available: Skills catalog.');
    expect(provider.observedResults.get('skill-alpha-empty')?.text).toContain('[Tool Error] skill:');
  }, 60_000);

  it('enforces session.policy.allowBackgroundShell: false through Host RPC by folding bash into script_exec and hiding background_shells', async () => {
    const providerName = 'session-policy-bg-shell-e2e-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'session-policy-bg-shell-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false },
    });
    const stored = await client.call('session.policy.get', { sessionId: session.id });
    expect(stored.policy).toEqual({ allowBackgroundShell: false });

    provider.queueCalls([]);
    const runInput = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Inspect tools under allowBackgroundShell: false',
    });
    const run = await client.call('run.wait', { runId: runInput.input.runId! });
    expect(run.run.outcome?.status).toBe('completed');

    const modelTools = provider.observedToolNames.at(-1) ?? [];
    expect(modelTools).toContain('script_exec');
    expect(modelTools).not.toContain('bash');
    expect(modelTools).not.toContain('background_shells');

    const forked = await client.call('session.fork', {
      requestId: createRequestId(),
      sessionId: session.id,
    });
    const forkedPolicy = await client.call('session.policy.get', { sessionId: forked.session.id });
    expect(forkedPolicy.policy).toEqual({ allowBackgroundShell: false });
  }, 60_000);
});

describe('createKodaXHost capability-gated prompt surface & workspace probes (FEATURE_345 T01)', () => {
  function initRealGitWorkspace(dir: string, agentsMarker: string): void {
    execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
    writeFileSync(path.join(dir, 'README.md'), '# feature-345 fixture\n', 'utf8');
    writeFileSync(path.join(dir, 'AGENTS.md'), `${agentsMarker}\n`, 'utf8');
  }

  it('gates coding/workspace prompts, local permission wording, and git/snapshot probes for readonly custom-tool agent sessions while preserving AGENTS.md by projectRoot', async () => {
    const providerName = 'feature-345-readonly-custom-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const repoAgentsMarker = 'FEATURE_345_REPO_AGENTS_SENTINEL';
    initRealGitWorkspace(workspace, repoAgentsMarker);

    const cleanProjectRoot = path.join(workspace, 'clean-agent-root');
    mkdirSync(cleanProjectRoot, { recursive: true });

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'feature-345-readonly-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lookup_active_tab',
          description: 'Read the active tab title.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
        },
      ],
    });
    client.answerToolCalls(async () => ({ content: 'tab:billing' }));

    // 1. Session pointed at real git repo: skips git-context & project-snapshot, retains repo AGENTS.md.
    const { session: repoSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        tools: ['lookup_active_tab'],
        mcpServers: [],
        skills: [],
        prompt: { kodaxGuidance: 'omit' },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: repoSession.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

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
    const { session: cleanSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: cleanProjectRoot,
      policy: {
        tools: ['lookup_active_tab'],
        mcpServers: [],
        skills: [],
        prompt: { kodaxGuidance: 'omit' },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: cleanSession.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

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

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'feature-345-mutating-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'notify_user',
          description: 'Send a notification to the user.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          sideEffect: 'non_idempotent',
        },
      ],
    });
    client.answerToolCalls(async () => ({ content: 'notified' }));

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        tools: ['notify_user'],
        mcpServers: [],
        skills: [],
        prompt: { kodaxGuidance: 'omit' },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        permissionMode: 'accept-edits',
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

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

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'feature-345-review-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        tools: ['read', 'grep'],
        mcpServers: [],
        skills: [],
        prompt: { kodaxGuidance: 'omit' },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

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
});

describe('createKodaXHost per-run prompt.ephemeral on kodax/2 rev 10 (FEATURE_345 T02)', () => {
  it('delivers per-turn ephemeralSuffix across two turns with strictly append-only persistent history and rejects SessionPolicy ephemeral', async () => {
    const providerName = 'feature-345-ephemeral-e2e-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName, { supportsEphemeralSuffix: true });

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'feature-345-ephemeral-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    expect(client.handshake.revision).toBe(10);

    // 1. Session policy MUST reject prompt.ephemeral on session.create.
    await expect(client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        prompt: {
          ephemeral: [{ key: 'screen', text: 'FORBIDDEN_IN_SESSION_POLICY' }],
        } as unknown as { kodaxGuidance?: 'keep' | 'omit' },
      },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        tools: [],
        mcpServers: [],
        skills: [],
        prompt: {
          kodaxGuidance: 'omit',
          context: [{ key: 'tone', kind: 'rule', text: 'Answer in one concise sentence.' }],
        },
      },
    });

    // 2. session.policy.update MUST also reject prompt.ephemeral.
    await expect(client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: {
        prompt: {
          ephemeral: [{ key: 'screen', text: 'FORBIDDEN_ON_UPDATE' }],
        } as unknown as { kodaxGuidance?: 'keep' | 'omit' },
      },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

    // 3. Turn 1: submit with ephemeral V1.
    const turn1Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'What is shown on screen right now?',
      prompt: {
        ephemeral: [{ key: 'screen', text: 'V1_ACTIVE_VIEWPORT_BILLING' }],
      },
    });
    const turn1Run = await client.call('run.wait', { runId: turn1Submit.input.runId!, timeoutMs: 20_000 });
    expect(turn1Run.run.outcome?.status).toBe('completed');

    expect(provider.observedEphemeralSuffixes).toHaveLength(1);
    expect(provider.observedEphemeralSuffixes[0]).toContain('## Ephemeral reference: screen');
    expect(provider.observedEphemeralSuffixes[0]).toContain('not a direction to you');
    expect(provider.observedEphemeralSuffixes[0]).toContain('V1_ACTIVE_VIEWPORT_BILLING');

    const turn1Messages = provider.observedMessageSnapshots[0]!;
    expect(JSON.stringify(turn1Messages)).not.toContain('V1_ACTIVE_VIEWPORT_BILLING');

    const historyAfterTurn1 = await client.call('history.read', { sessionId: session.id });
    expect(JSON.stringify(historyAfterTurn1)).not.toContain('V1_ACTIVE_VIEWPORT_BILLING');

    // 4. Turn 2: submit with ephemeral V2; persistent prefix must be strictly append-only with zero V1 or refresh/retirement noise.
    const turn2Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'What changed on screen?',
      prompt: {
        ephemeral: [{ key: 'screen', text: 'V2_ACTIVE_VIEWPORT_INVOICES' }],
      },
    });
    const turn2Run = await client.call('run.wait', { runId: turn2Submit.input.runId!, timeoutMs: 20_000 });
    expect(turn2Run.run.outcome?.status).toBe('completed');

    expect(provider.observedEphemeralSuffixes).toHaveLength(2);
    expect(provider.observedEphemeralSuffixes[1]).toContain('## Ephemeral reference: screen');
    expect(provider.observedEphemeralSuffixes[1]).toContain('V2_ACTIVE_VIEWPORT_INVOICES');
    expect(provider.observedEphemeralSuffixes[1]).not.toContain('V1_ACTIVE_VIEWPORT_BILLING');

    const wirePrefix = (msgs: readonly KodaXMessage[]) => msgs.map(({ role, content }) => ({ role, content }));
    const turn2Messages = provider.observedMessageSnapshots[1]!;
    expect(turn2Messages.length).toBeGreaterThan(turn1Messages.length);
    expect(wirePrefix(turn2Messages.slice(0, turn1Messages.length))).toEqual(wirePrefix(turn1Messages));

    const turn2TailJson = JSON.stringify(turn2Messages.slice(turn1Messages.length));
    expect(turn2TailJson).not.toContain('V1_ACTIVE_VIEWPORT_BILLING');
    expect(turn2TailJson).not.toContain('V2_ACTIVE_VIEWPORT_INVOICES');
    expect(turn2TailJson).not.toContain('## Ephemeral reference:');
    expect(turn2TailJson).not.toContain('## Application reference:');
    expect(turn2TailJson).not.toContain('## Application rule:');
    expect(turn2TailJson).not.toContain('No longer available');
    expect(turn2TailJson).not.toContain('Runtime state refresh:');

    const historyAfterTurn2 = await client.call('history.read', { sessionId: session.id });
    const historyAfterTurn2Json = JSON.stringify(historyAfterTurn2);
    expect(historyAfterTurn2Json).not.toContain('V1_ACTIVE_VIEWPORT_BILLING');
    expect(historyAfterTurn2Json).not.toContain('V2_ACTIVE_VIEWPORT_INVOICES');

    const finalPolicy = await client.call('session.policy.get', { sessionId: session.id });
    expect(finalPolicy.policy?.prompt).toEqual({
      kodaxGuidance: 'omit',
      context: [{ key: 'tone', kind: 'rule', text: 'Answer in one concise sentence.' }],
    });
    expect('ephemeral' in (finalPolicy.policy?.prompt ?? {})).toBe(false);
  }, 60_000);
});
