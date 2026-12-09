import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId, type HostToolCall, type KodaXHostClient } from './host-protocol/host-client.js';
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
  readonly observedTools: Array<readonly KodaXToolDefinition[]> = [];
  lastTurnUserText = '';
  private scriptedCalls: KodaXToolUseBlock[] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_SESSION_POLICY_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  queueCalls(calls: readonly KodaXToolUseBlock[]): void {
    this.scriptedCalls = [...calls];
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }

    if (typeof system === 'string') {
      this.observedSystems.push(system);
      this.observedToolNames.push(tools.map((tool) => tool.name));
      this.observedTools.push(tools);
    }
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

async function setupHostWorkspace(providerName: string): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedPolicyProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-session-policy-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_SESSION_POLICY_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedPolicyProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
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

async function waitForActorTerminal(
  client: KodaXHostClient<'local'>,
  sessionId: string,
  actorPath: string,
  turnId: string,
): Promise<{ readonly state: string; readonly output?: string; readonly error?: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const output = await client.call('actor.output', { sessionId, actorPath, turnId });
    if (output.state !== 'accepted' && output.state !== 'running') {
      return output;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for actor ${actorPath} turn ${turnId}`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('createKodaXHost FEATURE_339 guest-only script deadline & session.policy.maxBashTimeoutSeconds (S03)', () => {
  it('persists maxBashTimeoutSeconds across session.fork, rejects invalid values, and enforces it monotonically in child Actors', async () => {
    const providerName = 'f339-policy-persistence-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-policy-persistence', version: '1.0.0' } });
    cleanup.push(() => client.close());

    for (const invalidValue of [0, 3601, 1.5]) {
      await expect(client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: workspace,
        policy: { maxBashTimeoutSeconds: invalidValue },
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    }

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 900 },
    });
    const stored = await client.call('session.policy.get', { sessionId: session.id });
    expect(stored.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 900 });

    const forked = await client.call('session.fork', {
      requestId: createRequestId(),
      sessionId: session.id,
    });
    const forkedPolicy = await client.call('session.policy.get', { sessionId: forked.session.id });
    expect(forkedPolicy.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 900 });

    for (const invalidValue of [0, 3601, 1.5]) {
      await expect(client.call('session.policy.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: invalidValue },
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    }
    expect((await client.call('session.policy.get', { sessionId: session.id })).policy).toEqual({
      allowBackgroundShell: false,
      maxBashTimeoutSeconds: 900,
    });

    // Tighten session policy to 1s and verify a spawned child Actor inherits maxBashTimeoutSeconds monotonically.
    const tightened = await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 1 },
    });
    expect(tightened.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 1 });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'child-bash-capped',
        name: 'bash',
        input: { command: 'node -e "setTimeout(() => {}, 10000)"', timeout: 10 },
      },
    ]);
    const spawned = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'shell-cap-child',
      objective: 'Run a shell command that attempts to exceed the session maxBashTimeoutSeconds cap.',
      forkTurns: 'none',
      capabilities: { filesystem: 'write', network: false, canAskUser: false },
    });
    const childResult = await waitForActorTerminal(client, session.id, spawned.actorPath, spawned.turnId);
    expect(childResult.state).toBe('completed');

    const childBash = provider.observedResults.get('child-bash-capped');
    expect(childBash?.isError).toBe(true);
    expect(childBash?.text).toContain('[Timeout] Command interrupted after 1s (capped at 1s)');
  }, 60_000);

  it('enforces maxBashTimeoutSeconds: 1 end-to-end on folded bash inside default script_exec when allowBackgroundShell is false', async () => {
    const providerName = 'f339-folded-bash-cap-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-folded-bash-cap', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 1 },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-fast',
        name: 'script_exec',
        input: {
          code: 'return (await tools.bash({ command: \'node -e "process.stdout.write(\\\'folded-fast-ok\\\')"\', timeout: 5 })).text();',
        },
      },
      {
        type: 'tool_use',
        id: 'script-folded-default-timeout',
        name: 'script_exec',
        input: {
          code: 'const r = await tools.bash({ command: \'node -e "setTimeout(() => {}, 10000)"\' }); return { ok: r.ok, raw: r.raw };',
        },
      },
      {
        type: 'tool_use',
        id: 'script-folded-capped-timeout',
        name: 'script_exec',
        input: {
          code: 'const r = await tools.bash({ command: \'node -e "setTimeout(() => {}, 10000)"\', timeout: 5 }); return { ok: r.ok, raw: r.raw };',
        },
      },
    ]);

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run folded bash commands inside default script_exec with maxBashTimeoutSeconds: 1.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status).toBe('completed');

    const modelTools = provider.observedTools[0] ?? [];
    const modelToolNames = modelTools.map((tool) => tool.name);
    expect(modelToolNames).toContain('script_exec');
    expect(modelToolNames).not.toContain('bash');
    expect(modelToolNames).not.toContain('background_shells');
    const scriptExecDef = modelTools.find((tool) => tool.name === 'script_exec');
    expect(scriptExecDef?.description).toContain('60s guest deadline (admitted host calls run under their own timeout)');

    const fastResult = provider.observedResults.get('script-folded-fast');
    expect(fastResult?.isError).toBe(false);
    expect(fastResult?.text).toContain('folded-fast-ok');
    expect(fastResult?.text).toContain('[Note] Timeout capped at 1s');

    const defaultTimeoutResult = provider.observedResults.get('script-folded-default-timeout');
    expect(defaultTimeoutResult?.isError).toBe(true);
    expect(defaultTimeoutResult?.text).toContain('"status":"completed"');
    expect(defaultTimeoutResult?.text).toContain('[Timeout] Command interrupted after 1s');
    expect(defaultTimeoutResult?.text).not.toContain('(capped at');
    expect(defaultTimeoutResult?.text).not.toContain('retry with a higher timeout');

    const cappedTimeoutResult = provider.observedResults.get('script-folded-capped-timeout');
    expect(cappedTimeoutResult?.isError).toBe(true);
    expect(cappedTimeoutResult?.text).toContain('"status":"completed"');
    expect(cappedTimeoutResult?.text).toContain('[Timeout] Command interrupted after 1s (capped at 1s)');
    expect(cappedTimeoutResult?.text).not.toContain('retry with a higher timeout');
  }, 60_000);

  it('interrupts and cleanly drains a long-timeout folded bash inside script_exec on run.stop and budget.maxDurationMs', async () => {
    const providerName = 'f339-folded-bash-interrupt-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-folded-bash-interrupt', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 600 },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // 1. Interrupt via run.stop and verify the child process drains cleanly.
    const pidMarker = path.join(workspace, 'folded-bash.pid');
    const pidMarkerB64 = Buffer.from(pidMarker, 'utf8').toString('base64');
    const startCommand = `node -e "require('node:fs').writeFileSync(Buffer.from('${pidMarkerB64}','base64').toString('utf8'), String(process.pid)); setTimeout(() => {}, 60000);"`;
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-stop',
        name: 'script_exec',
        input: {
          code: `return (await tools.bash({ command: ${JSON.stringify(startCommand)}, timeout: 600 })).text();`,
        },
      },
    ]);

    const stopSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Start a 600s folded bash command to be stopped by run.stop.',
    });
    const stopRunId = stopSubmit.input.runId!;

    await vi.waitFor(() => expect(existsSync(pidMarker)).toBe(true), { timeout: 15_000, interval: 40 });
    const childPid = Number(readFileSync(pidMarker, 'utf8').trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    await client.call('run.stop', { requestId: createRequestId(), runId: stopRunId });
    const stoppedRun = await client.call('run.wait', { runId: stopRunId, timeoutMs: 15_000 });
    expect(stoppedRun.run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(stoppedRun.run.outcome?.status);
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000, interval: 50 });

    // 2. Interrupt via budget.maxDurationMs on the same session.
    const budgetPidMarker = path.join(workspace, 'folded-bash-budget.pid');
    const budgetPidMarkerB64 = Buffer.from(budgetPidMarker, 'utf8').toString('base64');
    const budgetCommand = `node -e "require('node:fs').writeFileSync(Buffer.from('${budgetPidMarkerB64}','base64').toString('utf8'), String(process.pid)); setTimeout(() => {}, 60000);"`;
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-budget',
        name: 'script_exec',
        input: {
          code: `return (await tools.bash({ command: ${JSON.stringify(budgetCommand)}, timeout: 600 })).text();`,
        },
      },
    ]);

    const budgetSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Start a 600s folded bash command bounded by budget.maxDurationMs.',
      budget: { maxDurationMs: 1_500 },
    });
    const budgetRun = await client.call('run.wait', { runId: budgetSubmit.input.runId!, timeoutMs: 15_000 });
    expect(budgetRun.run.outcome).toMatchObject({
      status: 'interrupted',
      code: 'time_limit',
    });
    if (existsSync(budgetPidMarker)) {
      const budgetChildPid = Number(readFileSync(budgetPidMarker, 'utf8').trim());
      if (Number.isInteger(budgetChildPid) && budgetChildPid > 0) {
        await vi.waitFor(() => expect(isProcessAlive(budgetChildPid)).toBe(false), { timeout: 10_000, interval: 50 });
      }
    }
  }, 60_000);

  it('runs ADR-107 host_tool with timeoutMs: 120_000 inside default script_exec and propagates lease.cancel / AbortSignal on run.stop', async () => {
    vi.stubEnv('KODAX_REVERSE_CALL_TIMEOUT_MS', '250');
    const providerName = 'f339-host-tool-script-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-host-tool-script', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'long_script_tool',
          description: 'Returns JSON after exceeding the default reverse-call timeout.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
          timeoutMs: 120_000,
        },
        {
          name: 'stoppable_script_tool',
          description: 'Blocks until cancelled by lease.cancel.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'non_idempotent',
          timeoutMs: 120_000,
        },
      ],
    });
    expect(lease.kind).toBe('host_tool');
    if (lease.kind === 'host_tool') {
      expect(lease.tools.map((tool) => tool.timeoutMs)).toEqual([120_000, 120_000]);
    }

    let stoppableCall: HostToolCall | undefined;
    let stoppableSignal: AbortSignal | undefined;
    client.answerToolCalls(async (call, { signal }) => {
      if (call.tool === 'long_script_tool') {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 450);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        });
        return { content: JSON.stringify({ values: [10, 20, 30] }) };
      }
      stoppableCall = call;
      stoppableSignal = signal;
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // 1. Long host_tool succeeds past the 250ms default reverse-call timeout inside script_exec.
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-long-host-tool',
        name: 'script_exec',
        input: {
          code: 'const data = (await tools.long_script_tool({})).json(); return data.values.reduce((sum, n) => sum + n, 0);',
        },
      },
    ]);
    const run1Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Execute long_script_tool inside default script_exec.',
      leases: { hostTools: lease.id },
    });
    const run1 = await client.call('run.wait', { runId: run1Submit.input.runId!, timeoutMs: 20_000 });
    expect(run1.run.outcome?.status).toBe('completed');
    const longResult = provider.observedResults.get('script-long-host-tool');
    expect(longResult?.isError).toBe(false);
    expect(longResult?.text).toContain('60');

    // 2. Stopping a Run mid-flight propagates lease.cancel and aborts the host_tool AbortSignal.
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-stoppable-host-tool',
        name: 'script_exec',
        input: {
          code: 'return (await tools.stoppable_script_tool({})).text();',
        },
      },
    ]);
    const run2Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Execute stoppable_script_tool inside default script_exec.',
      leases: { hostTools: lease.id },
    });
    const run2Id = run2Submit.input.runId!;

    await vi.waitFor(() => expect(stoppableCall).toBeDefined(), { timeout: 10_000, interval: 25 });
    expect(stoppableSignal?.aborted).toBe(false);

    await client.call('run.stop', { requestId: createRequestId(), runId: run2Id });
    await vi.waitFor(() => expect(stoppableSignal?.aborted).toBe(true), { timeout: 10_000, interval: 25 });
    expect(stoppableSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'run_stopped' });

    const run2 = await client.call('run.wait', { runId: run2Id, timeoutMs: 15_000 });
    expect(run2.run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(run2.run.outcome?.status);
    const { call } = await client.call('lease.call.get', { callId: stoppableCall!.callId });
    expect(call.state).toBe('unknown');
  }, 60_000);
});
