import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders, KodaXBaseProvider, KodaXNetworkError, registerModelProvider,
  type KodaXMessage, type KodaXToolDefinition, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { runKodaX, runManagedTask, KodaXClient } from './trusted-coding-entry.js';
import { createAgent, type ToolGuardrail } from '@kodax-ai/agent';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { buildRunnerLlmAdapter } from '../packages/coding/src/task-engine/_internal/managed-task/llm-adapter.js';
import { allowAll, type KodaXEvents } from '@kodax-ai/coding';

class TextPermissionProvider extends KodaXBaseProvider {
  static responses: KodaXStreamResult[] = [];
  static systems: string[] = [];
  static onRequest: (() => void | Promise<void>) | undefined;
  readonly name = 'text-permission-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_TEXT_PERMISSION_TEST_KEY', model: 'test', supportsThinking: false,
  };
  async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
    TextPermissionProvider.systems.push(system);
    await TextPermissionProvider.onRequest?.();
    const response = TextPermissionProvider.responses.shift();
    if (!response) throw new Error('Unexpected provider request');
    return response;
  }
}

class TextReviewProvider extends KodaXBaseProvider {
  static decision: 'allow' | 'ask' = 'allow';
  static calls = 0;
  readonly name = 'text-review-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_TEXT_PERMISSION_TEST_KEY', model: 'test', supportsThinking: false,
  };
  async stream(): Promise<KodaXStreamResult> {
    TextReviewProvider.calls += 1;
    return { textBlocks: [{ type: 'text', text: `<decision>${TextReviewProvider.decision}</decision><hazard>none</hazard><reason>Disposable test file.</reason>` }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

describe('public SDK trusted text permissions', () => {
  let root: string;
  let workspace: string;
  beforeEach(async () => {
    // Deliberately outside system Temp, with the target outside the effective workspace.
    root = await fs.mkdtemp(path.join(process.cwd(), '.text-permission-test-'));
    workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    vi.stubEnv('KODAX_HOME', path.join(root, 'home'));
    vi.stubEnv('KODAX_TEXT_PERMISSION_TEST_KEY', 'test');
    registerModelProvider('text-permission-test', () => new TextPermissionProvider());
    registerModelProvider('text-review-test', () => new TextReviewProvider());
    TextReviewProvider.calls = 0;
    TextPermissionProvider.systems = [];
    TextPermissionProvider.onRequest = undefined;
  });
  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it.each([
    ['runKodaX', runKodaX, 'full-access'], ['runManagedTask', runManagedTask, 'full-access'],
    ['runKodaX', runKodaX, 'auto'], ['runManagedTask', runManagedTask, 'auto'],
  ].map(([name, run, mode]) => ({ name, run, mode })) as {
    name: string; run: typeof runKodaX; mode: 'auto' | 'full-access';
  }[])(
    '$name applies $mode authority to an external write and edit', async ({ run, mode }) => {
      const target = path.join(root, 'external', 'result.txt');
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'external-write', name: 'write', input: { path: target, content: 'before' } },
        ] },
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'external-edit', name: 'edit', input: { path: target, old_string: 'before', new_string: 'after' } },
        ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      const guardrails: ToolGuardrail[] = [{ kind: 'tool', name: 'auto-mode',
          beforeTool: async () => ({ action: 'allow' }),
      }];
      const result = await run({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
        guardrails: mode === 'auto' ? guardrails : undefined, events: { beforeToolExecute: allowAll },
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Perform the requested text tools.', resolveShellPermissionMode: () => mode },
      }, 'Write before to the provided file, then edit it to after.');
      expect(JSON.stringify(result.messages)).not.toContain('outside the Runtime write roots');
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('after');
    },
  );

  it.each([{ name: 'runKodaX', run: runKodaX }, { name: 'runManagedTask', run: runManagedTask }])(
    '$name without an approval callback refuses a workspace write and tells the model why', async ({ run }) => {
      const target = path.join(workspace, 'unapproved.txt');
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'unapproved-write', name: 'write', input: { path: target, content: 'must not appear' } },
        ] },
        { textBlocks: [{ type: 'text', text: 'Stopped.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        const result = await run({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
          context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
            systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'full-access' },
        }, 'Write the file.');
        expect(JSON.stringify(result.messages)).toContain('events.beforeToolExecute');
      } finally { warn.mockRestore(); }
      await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('refreshes host permission facts on the next actual model request, even with a prompt override', async () => {
    let mode: 'full-access' | 'plan' = 'full-access';
    const target = path.join(workspace, 'read.txt');
    await fs.writeFile(target, 'readable');
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'read-mode-change', name: 'read', input: { path: target } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    TextPermissionProvider.onRequest = () => { mode = 'plan'; };
    const result = await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'SDK custom system instructions.', resolveShellPermissionMode: () => mode },
    }, 'Read the file.');
    expect(TextPermissionProvider.systems[0]).toContain('Current permission mode: full-access');
    expect(TextPermissionProvider.systems[1]).toContain('Current permission mode: plan');
    expect(TextPermissionProvider.systems[1]).not.toContain('Current permission mode: full-access');
    expect(TextPermissionProvider.systems[1]).toContain('config.json');
    expect(JSON.stringify(result.messages)).not.toContain('Effective permissions (host authority)');
  });

  it('does not invent effective permission facts when the SDK host supplies no mode', async () => {
    TextPermissionProvider.responses = [{ textBlocks: [{ type: 'text', text: 'Done.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }];
    await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Only the SDK supplied instructions.' },
    }, 'Inspect.');
    expect(TextPermissionProvider.systems[0]?.startsWith('Only the SDK supplied instructions.')).toBe(true);
    expect(TextPermissionProvider.systems[0]).not.toContain('Current permission mode');
    expect(TextPermissionProvider.systems[0]).not.toContain('Effective permissions (host authority)');
  });

  it('reflects Runtime Session changes in real model requests instead of the caller default', async () => {
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access', executionCwd: workspace });
      const target = path.join(root, 'runtime-external.txt');
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'runtime-write', name: 'write', input: { path: target, content: 'runtime full access' } },
        ] },
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'runtime-read', name: 'read', input: { path: target } },
        ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      TextPermissionProvider.onRequest = async () => {
        if (TextPermissionProvider.systems.length === 2) {
          await runtime.sessions.updateSettings(session.id, { permissionMode: 'plan' });
        }
      };
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write and read the provided file.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Perform the requested tools.',
          resolveShellPermissionMode: () => 'accept-edits' } } });
      await handle.result;
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('runtime full access');
      expect(TextPermissionProvider.systems[0]).toContain('Current permission mode: full-access');
      expect(TextPermissionProvider.systems[2]).toContain('Current permission mode: plan');
      expect(TextPermissionProvider.systems[2]).not.toContain('Current permission mode: full-access');
    } finally { await runtime.close(); }
  });

  it('refreshes permission facts for managed role provider calls', async () => {
    let mode: 'auto' | 'full-access' = 'auto';
    const received: string[] = [];
    const adapter = buildRunnerLlmAdapter({ provider: 'text-permission-test',
      context: { resolveShellPermissionMode: () => mode },
    }, async (_messages, _tools, system) => { received.push(system); return { textBlocks: [{ text: 'Done.' }] }; });
    const agent = createAgent({ name: 'permission-test', instructions: 'Review.' });
    const messages = [{ role: 'system' as const, content: 'Review.' }, { role: 'user' as const, content: 'Inspect.' }];
    await adapter(messages, agent);
    mode = 'full-access';
    await adapter(messages, agent);
    expect(received[0]).toContain('Current permission mode: auto');
    expect(received[1]).toContain('Current permission mode: full-access');
    expect(received[1]).not.toContain('Current permission mode: auto');
  });

  it('does not reuse a Client approval after execution was vetoed', async () => {
    const target = path.join(root, 'client-external.txt');
    let approved = true;
    const events: KodaXEvents = {
      beforeToolExecute: async () => true,
      onToolExecutionStart: () => { if (approved) throw new Error('Host veto after admission'); },
    };
    const client = new KodaXClient({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Perform the requested tools.', resolveShellPermissionMode: () => 'auto' },
      events,
    });
    for (const allowed of [true, false]) {
      approved = allowed;
      if (!allowed) events.beforeToolExecute = undefined;
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'reused-id', name: 'write', input: { path: target, content: 'must not appear' } },
        ] },
        { textBlocks: [{ type: 'text', text: 'Stopped.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      // A throwing start observer fails the managed Run; the write must still never run.
      await client.send('Attempt the write.').catch((error: unknown) => {
        if (!allowed || !(error instanceof Error) || error.message !== 'Host veto after admission') throw error;
      });
    }
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    { mode: 'auto', review: 'allow', decision: false },
    { mode: 'auto', review: 'block', decision: true },
    { mode: 'auto', review: undefined, decision: undefined },
    { mode: 'plan', review: undefined, decision: true },
    { mode: 'accept-edits', review: undefined, decision: false },
    { mode: 'full-access', review: undefined, decision: false },
  ] as const)('keeps $mode refusal binding (review=$review, host=$decision)', async ({ mode, review, decision }) => {
    const target = path.join(root, 'must-not-write.txt');
    const guardrails: ToolGuardrail[] = review === undefined ? [] : [{ kind: 'tool', name: 'auto-mode',
      beforeTool: async () => review === 'allow' ? { action: 'allow' } : { action: 'block', reason: 'Explicit forbid.' },
    }];
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'denied-write', name: 'write', input: { path: target, content: 'forbidden' } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Stopped.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false, guardrails,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => mode },
      events: decision === undefined ? undefined : { beforeToolExecute: async () => decision },
    }, 'Attempt the write.');
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('applies an Edits host approval to that one external write', async () => {
    const target = path.join(root, 'approved-external.txt');
    const other = path.join(root, 'not-approved.txt');
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'approved-write', name: 'write', input: { path: target, content: 'approved' } },
      ] },
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'approved-edit', name: 'edit', input: { path: target, old_string: 'approved', new_string: 'approved edit' } },
      ] },
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'refused-write', name: 'write', input: { path: other, content: 'refused' } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'accept-edits' },
      events: { beforeToolExecute: async (_tool, input) => input.path === target },
    }, 'Write both files.');
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('approved edit');
    await expect(fs.access(other)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([true, undefined] as const)('lets only the host hook approve a direct Auto config write (host=%s)', async (decision) => {
    const target = path.join(root, 'home', 'config.json');
    let reviews = 0;
    const guardrails: ToolGuardrail[] = [{ kind: 'tool', name: 'auto-mode', beforeTool: async () => {
      reviews += 1;
      return { action: 'allow' };
    } }];
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'direct-config', name: 'write', input: { path: target, content: 'config' } } ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false, guardrails,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'auto' },
      events: decision === undefined ? undefined : { beforeToolExecute: async () => decision },
    }, 'Write the config.');
    expect(reviews).toBe(0);
    if (decision === true) await expect(fs.readFile(target, 'utf8')).resolves.toBe('config');
    else await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes Edits paths that need no approval outside the workspace', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-edits-temp-'));
    try {
      const targets = [path.join(temp, 'scratch.txt'), path.join(root, 'home', 'wikis', 'note.md')];
      TextPermissionProvider.responses = [
        ...targets.map((target, index): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
          toolBlocks: [{ type: 'tool_use', id: `free-write-${index}`, name: 'write', input: { path: target, content: target } }] })),
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'accept-edits' },
        // Without a hook the direct entry runs only tools that read.
        events: { beforeToolExecute: async () => true },
      }, 'Write scratch files.');
      for (const target of targets) await expect(fs.readFile(target, 'utf8')).resolves.toBe(target);
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('writes Edits Runtime paths that need no approval outside the workspace', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-edits-runtime-temp-'));
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const targets = [path.join(temp, 'scratch.txt'), path.join(root, 'home', 'agents', 'note.md')];
      TextPermissionProvider.responses = [
        ...targets.map((target, index): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
          toolBlocks: [{ type: 'tool_use', id: `runtime-free-write-${index}`, name: 'write', input: { path: target, content: target } }] })),
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id, { permissionMode: 'accept-edits', executionCwd: workspace });
      let requests = 0;
      runtime.events.subscribe({ sessionId: session.id, type: 'permission.requested' }, () => { requests += 1; });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write scratch files.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' } } });
      await handle.result;
      expect(requests).toBe(0);
      for (const target of targets) await expect(fs.readFile(target, 'utf8')).resolves.toBe(target);
    } finally {
      await runtime.close();
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('writes without asking under Edits in a directory the Session made writable', async () => {
    const extra = path.join(root, 'extra');
    await fs.mkdir(extra);
    const target = path.join(extra, 'result.txt');
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'writable-root-write', name: 'write', input: { path: target, content: 'extra' } } ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id,
        { permissionMode: 'accept-edits', executionCwd: workspace, writableRoots: [extra] });
      let requests = 0;
      runtime.events.subscribe({ sessionId: session.id, type: 'permission.requested' }, () => { requests += 1; });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write the result.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' } } });
      await handle.result;
      expect(requests).toBe(0);
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('extra');
    } finally {
      await runtime.close();
    }
  });

  it.each([
    { mode: 'plan', input: '$TMPDIR/kodax-plan-alias.md', target: () => path.join(os.tmpdir(), 'kodax-plan-alias.md') },
    { mode: 'accept-edits', input: '~/home/wikis/alias.md', target: () => path.join(root, 'home', 'wikis', 'alias.md') },
  ] as const)('writes a $mode alias path where the permission layer resolved it', async ({ mode, input, target }) => {
    // One Run per runtime: the post-Run Memory review would consume a second Run's scripted reply.
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('HOME', root);
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const session = await runtime.sessions.create({ projectPath: workspace });
      let requests = 0;
      runtime.events.subscribe({ sessionId: session.id, type: 'permission.requested' }, () => { requests += 1; });
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'alias-write', name: 'write', input: { path: input, content: mode } } ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      await runtime.sessions.updateSettings(session.id, { permissionMode: mode, executionCwd: workspace });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write the file.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' } } });
      await handle.result;
      await expect(fs.readFile(target(), 'utf8')).resolves.toBe(mode);
      expect(requests).toBe(0);
      await expect(fs.access(path.join(workspace, input.split('/')[0]!))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await runtime.close();
      await fs.rm(target(), { force: true });
    }
  });

  it('writes a Plan temp file through the direct entry and still refuses other Plan writes', async () => {
    const tempTarget = path.join(os.tmpdir(), `kodax-plan-direct-${path.basename(root)}.md`);
    const outside = path.join(root, 'plan-outside.txt');
    try {
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'plan-temp', name: 'write', input: { path: tempTarget, content: 'plan draft' } } ] },
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'plan-outside', name: 'write', input: { path: outside, content: 'refused' } } ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'plan' },
        events: { beforeToolExecute: async () => true },
      }, 'Write the plan files.');
      await expect(fs.readFile(tempTarget, 'utf8')).resolves.toBe('plan draft');
      await expect(fs.access(outside)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(tempTarget, { force: true });
    }
  });

  it.each(['allow_once', 'reject'] as const)('applies an Edits Runtime %s answer to an external write', async (answer) => {
    const target = path.join(root, 'runtime-edits-external.txt');
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'runtime-edits-write', name: 'write', input: { path: target, content: 'runtime edits' } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id, { permissionMode: 'accept-edits', executionCwd: workspace });
      let requests = 0;
      runtime.events.subscribe({ sessionId: session.id, type: 'permission.requested' }, (event) => {
        const id = (event.payload as { readonly id?: unknown }).id;
        if (typeof id !== 'string') return;
        requests += 1;
        void runtime.permissions.respond(id, { type: answer });
      });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write the external file.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' } } });
      await handle.result;
      expect(requests).toBe(1);
      if (answer === 'allow_once') await expect(fs.readFile(target, 'utf8')).resolves.toBe('runtime edits');
      else await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await runtime.close(); }
  });

  it('isolates simultaneous Client text approvals with identical tool IDs', async () => {
    let release!: () => void;
    const bothReviewed = new Promise<void>((resolve) => { release = resolve; });
    let reviews = 0;
    const guardrails: ToolGuardrail[] = [{ kind: 'tool', name: 'auto-mode', beforeTool: async () => {
      if (++reviews === 2) release();
      await bothReviewed;
      return { action: 'allow' };
    } }];
    const targets = [path.join(root, 'first.txt'), path.join(root, 'second.txt')];
    TextPermissionProvider.responses = [
      ...targets.map((target): KodaXStreamResult => ({ textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'same-tool-id', name: 'write', input: { path: target, content: target } },
      ] })),
      ...targets.map((): KodaXStreamResult => ({ textBlocks: [{ type: 'text', text: 'Done.' }],
        thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' })),
    ];
    const client = new KodaXClient({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false, guardrails,
      events: { beforeToolExecute: allowAll },
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'auto' },
    });
    await Promise.all([client.send('First write.'), client.send('Second write.')]);
    for (const target of targets) await expect(fs.readFile(target, 'utf8')).resolves.toBe(target);
  });

  it.each(['direct', 'managed'] as const)('refreshes permissions before a %s provider retry', async (entry) => {
    let mode: 'full-access' | 'plan' = 'full-access';
    TextPermissionProvider.responses = [{ textBlocks: [{ type: 'text', text: 'Done.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }];
    TextPermissionProvider.onRequest = () => {
      if (TextPermissionProvider.systems.length === 1) {
        mode = 'plan';
        throw new KodaXNetworkError('Temporary connection reset');
      }
    };
    const options = { provider: 'text-permission-test', reasoningMode: 'off' as const, lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off' as const,
        systemPromptOverride: 'Inspect.', resolveShellPermissionMode: () => mode },
    };
    if (entry === 'direct') await runKodaX(options, 'Inspect.');
    else await buildRunnerLlmAdapter(options)([{ role: 'user', content: 'Inspect.' }],
      createAgent({ name: 'permission-test', instructions: 'Inspect.' }));
    expect(TextPermissionProvider.systems[0]).toContain('Current permission mode: full-access');
    expect(TextPermissionProvider.systems[1]).toContain('Current permission mode: plan');
  });

  it.each([{ name: 'runKodaX', run: runKodaX }, { name: 'runManagedTask', run: runManagedTask }])(
    '$name applies Auto approval to a concrete bridged external write', async ({ run }) => {
      const target = path.join(root, 'bridge-external.txt');
      TextPermissionProvider.responses = [
        { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
          { type: 'tool_use', id: 'bridge-write', name: 'tool_call', input: {
            name: 'write', input: { path: target, content: 'bridged approval' },
          } },
        ] },
        { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
      ];
      const guardrails: ToolGuardrail[] = [{ kind: 'tool', name: 'auto-mode', beforeTool: async () => ({ action: 'allow' }) }];
      await run({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false, guardrails,
        events: { beforeToolExecute: allowAll },
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'auto' },
      }, 'Write through tool_call.');
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('bridged approval');
    },
  );

  /** One Runtime write; the post-Run Memory review makes a second Run per runtime unreliable. */
  async function runtimeWrite(input: {
    readonly mode: 'accept-edits' | 'auto' | 'full-access';
    readonly target: string;
    readonly answer?: 'allow_once' | 'reject';
    readonly command?: string;
    readonly allowAll?: boolean;
  }): Promise<{ readonly requests: number; readonly reasons: readonly unknown[] }> {
    TextReviewProvider.decision = 'allow';
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [input.command === undefined
        ? { type: 'tool_use', id: 'kodax-state-write', name: 'write', input: { path: input.target, content: input.mode } }
        : { type: 'tool_use', id: 'catastrophic-bash', name: 'bash', input: { command: input.command } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id, { permissionMode: input.mode, executionCwd: workspace,
        ...(input.mode === 'auto' ? { autoModeClassifierModel: 'text-review-test:test' } : {}) });
      const reasons: unknown[] = [];
      runtime.events.subscribe({ sessionId: session.id, type: 'permission.requested' }, (event) => {
        const payload = event.payload as { readonly id?: unknown; readonly reason?: unknown };
        if (typeof payload.id !== 'string') return;
        reasons.push(payload.reason);
        void runtime.permissions.respond(payload.id, { type: input.answer ?? 'reject' });
      });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write the file.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' },
          ...(input.allowAll === true ? { events: { beforeToolExecute: allowAll } } : {}) } });
      await handle.result;
      return { requests: reasons.length, reasons };
    } finally { await runtime.close(); }
  }

  it.each([
    { mode: 'accept-edits', relative: 'memory-scopes/user.md' },
    { mode: 'full-access', relative: 'runtime/daemon.json' },
    { mode: 'auto', relative: 'processes/state.json' },
  ] as const)('refuses $mode writes to $relative without asking anyone', async ({ mode, relative }) => {
    const target = path.join(root, 'home', relative);
    const result = await runtimeWrite({ mode, target, answer: 'allow_once' });
    expect(result.requests).toBe(0);
    expect(TextReviewProvider.calls).toBe(0);
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['allow_once', 'reject'] as const)('asks the user instead of the reviewer for an Auto config write (%s)', async (answer) => {
    const target = path.join(root, 'home', 'config.json');
    const result = await runtimeWrite({ mode: 'auto', target, answer });
    expect(result.requests).toBe(1);
    expect(result.reasons[0]).toEqual(expect.stringContaining('Only you can approve it'));
    expect(TextReviewProvider.calls).toBe(0);
    if (answer === 'allow_once') await expect(fs.readFile(target, 'utf8')).resolves.toBe('auto');
    else await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['allow_once', 'reject'] as const)('asks before a Full Access write to Host-loaded extensions (%s)', async (answer) => {
    const target = path.join(root, 'home', 'extensions', 'tool.mjs');
    const result = await runtimeWrite({ mode: 'full-access', target, answer });
    expect(result.requests).toBe(1);
    if (answer === 'allow_once') await expect(fs.readFile(target, 'utf8')).resolves.toBe('full-access');
    else await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes Full Access config directly', async () => {
    const target = path.join(root, 'home', 'config.json');
    const result = await runtimeWrite({ mode: 'full-access', target });
    expect(result.requests).toBe(0);
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('full-access');
  });

  it('asks once before a Full Access command nobody can undo, and a rejection keeps the files', async () => {
    // Outside the workspace, so deleting it counts as catastrophic; only rejected here.
    const victim = path.join(root, 'outside-victim');
    await fs.mkdir(victim);
    const result = await runtimeWrite({ mode: 'full-access', target: victim, command: `rm -rf "${victim.replaceAll('\\', '/')}"` });
    expect(result.requests).toBe(1);
    expect(result.reasons[0]).toEqual(expect.stringContaining('the approval covers this one call'));
    await expect(fs.access(victim)).resolves.toBeUndefined();
  });

  it('runs routine Full Access cleanup without asking', async () => {
    const result = await runtimeWrite({ mode: 'full-access', target: workspace, command: 'rm -rf node_modules-missing' });
    expect(result.requests).toBe(0);
  });

  it.each([undefined, false] as const)('blocks a direct Full Access command nobody can undo unless the hook approves (host=%s)', async (decision) => {
    const victim = path.join(root, 'direct-victim');
    await fs.mkdir(victim);
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'direct-catastrophic', name: 'bash', input: { command: `rm -rf "${victim.replaceAll('\\', '/')}"` } } ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const result = await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'full-access' },
      events: decision === undefined ? undefined : { beforeToolExecute: async () => decision },
    }, 'Delete the directory.');
    // Without a hook the direct entry runs only tools that read, so the command never reaches the ask.
    if (decision === undefined) expect(JSON.stringify(result.messages)).toContain('sets no approval callback');
    await expect(fs.access(victim)).resolves.toBeUndefined();
  });

  it('runs ordinary writes under allowAll but refuses KodaX state only a user may approve', async () => {
    const ordinary = path.join(workspace, 'src', 'a.ts');
    const kodaxState = path.join(workspace, '.kodax', 'rules.md');
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'ordinary-write', name: 'write', input: { path: ordinary, content: 'ordinary' } },
        { type: 'tool_use', id: 'state-write', name: 'write', input: { path: kodaxState, content: 'state' } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const result = await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Use tools.' },
        events: { beforeToolExecute: allowAll },
      }, 'Write both files.');
      expect(JSON.stringify(result.messages)).toContain('KodaX state only the user may approve');
    } finally { warn.mockRestore(); }
    await expect(fs.readFile(ordinary, 'utf8')).resolves.toBe('ordinary');
    await expect(fs.access(kodaxState)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes KodaX state when the embedder hook itself approves', async () => {
    const kodaxState = path.join(workspace, '.kodax', 'rules.md');
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'approved-state-write', name: 'write', input: { path: kodaxState, content: 'state' } } ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
      context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
        systemPromptOverride: 'Use tools.' },
      events: { beforeToolExecute: async () => true },
    }, 'Write the file.');
    await expect(fs.readFile(kodaxState, 'utf8')).resolves.toBe('state');
  });

  it('refuses a direct Full Access command nobody can undo under allowAll', async () => {
    const victim = path.join(root, 'allow-all-victim');
    await fs.mkdir(victim);
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'allow-all-catastrophic', name: 'bash', input: { command: `rm -rf "${victim.replaceAll('\\', '/')}"` } } ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const result = await runKodaX({ provider: 'text-permission-test', reasoningMode: 'off', lsp: false,
        context: { executionCwd: workspace, gitRoot: workspace, skillsPrompt: '', repoIntelligenceMode: 'off',
          systemPromptOverride: 'Use tools.', resolveShellPermissionMode: () => 'full-access' },
        events: { beforeToolExecute: allowAll },
      }, 'Delete the directory.');
      expect(JSON.stringify(result.messages)).toContain('Full Access still needs the user');
    } finally { warn.mockRestore(); }
    await expect(fs.access(victim)).resolves.toBeUndefined();
  });

  it('asks the user, not allowAll, about an Auto config write on the Runtime', async () => {
    const target = path.join(root, 'home', 'config.json');
    const result = await runtimeWrite({ mode: 'auto', target, answer: 'reject', allowAll: true });
    expect(result.requests).toBe(1);
    expect(result.reasons[0]).toEqual(expect.stringContaining('Only you can approve it'));
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not let an approval reach Host-loaded extensions through a workspace link', async () => {
    const extensions = path.join(root, 'home', 'extensions');
    await fs.mkdir(extensions, { recursive: true });
    await fs.symlink(extensions, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await runtimeWrite({ mode: 'accept-edits', target: path.join(workspace, 'linked', 'tool.mjs'),
      answer: 'allow_once' });
    expect(result.requests).toBe(1);
    await expect(fs.access(path.join(extensions, 'tool.mjs'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['allow', 'ask'] as const)('enforces actual Runtime reviewer %s on an external write', async (decision) => {
    const target = path.join(root, 'runtime-auto-external.txt');
    TextReviewProvider.decision = decision;
    TextPermissionProvider.responses = [
      { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'runtime-auto-write', name: 'write', input: { path: target, content: 'runtime auto' } },
      ] },
      { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' },
    ];
    const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir: path.join(root, 'sessions'),
      sharedDaemonHost: true, defaultProvider: 'text-permission-test' });
    try {
      const session = await runtime.sessions.create({ projectPath: workspace });
      await runtime.sessions.updateSettings(session.id, { permissionMode: 'auto', executionCwd: workspace,
        autoModeClassifierModel: 'text-review-test:test' });
      const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Write the approved external file.',
        options: { lsp: false, reasoningMode: 'off', context: { executionCwd: workspace, gitRoot: workspace,
          skillsPrompt: '', repoIntelligenceMode: 'off', systemPromptOverride: 'Use tools.' } } });
      await handle.result;
      expect(TextReviewProvider.calls).toBeGreaterThan(0);
      if (decision === 'allow') await expect(fs.readFile(target, 'utf8')).resolves.toBe('runtime auto');
      else await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await runtime.close(); }
  });
});
