import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyRuntimeSkillInvocationPolicy,
  awaitRuntimeSkillInvocationPolicy,
  pinVerifiedSkillInvocation,
  resolveSkillModelOverride,
} from './skill-invocation-policy.js';
import {
  computeSkillRevision,
  setKodaXDiagnosticSink,
  SkillRegistry,
  type KodaXDiagnostic,
} from '@kodax-ai/agent';
import type { KodaXOptions } from './types.js';

const tempDirs: string[] = [];

it.each(['constructor', 'toString', '__proto__'])('preserves the fixed model ID %s on every provider', model => {
  for (const provider of ['anthropic', 'deepseek']) expect(resolveSkillModelOverride(provider, model)).toBe(model);
});

it.each([['haiku', 'claude-haiku-4-5'], ['sonnet', 'claude-sonnet-4-6'], ['opus', 'claude-opus-4-8']])(
  'resolves the generic %s preference while preserving fixed IDs and other routes', (alias, model) => {
    expect(resolveSkillModelOverride('anthropic', alias)).toBe(model);
    expect(resolveSkillModelOverride('deepseek', alias)).toBeUndefined();
    expect(resolveSkillModelOverride('anthropic', 'claude-opus-4-1')).toBe('claude-opus-4-1');
  },
);

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function nodeCommand(source: string): string {
  return `"${process.execPath}" -e "${source}"`;
}

async function optionsWithSkill(input: {
  readonly allowedTools?: string;
  readonly preToolUse?: string;
  readonly postToolUse?: string;
  readonly model?: string;
  readonly sessionStart?: string;
  readonly userPromptSubmit?: string;
  readonly stop?: string;
  readonly fork?: boolean;
  readonly notification?: string;
}): Promise<{ readonly root: string; readonly options: KodaXOptions }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-skill-policy-'));
  tempDirs.push(root);
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  const skillDir = path.join(root, '.kodax', 'skills', 'transport-skill');
  await mkdir(skillDir, { recursive: true });
  const hookLines = input.preToolUse || input.postToolUse || input.sessionStart || input.userPromptSubmit || input.stop || input.notification
    ? [
        'hooks:',
        ...(input.notification
          ? ['  Notification:', `    - command: ${JSON.stringify(input.notification)}`]
          : []),
        ...(input.stop
          ? [`  ${input.fork ? 'SubagentStop' : 'Stop'}:`, `    - command: ${JSON.stringify(input.stop)}`]
          : []),
        ...(input.sessionStart
          ? ['  SessionStart:', `    - command: ${JSON.stringify(input.sessionStart)}`]
          : []),
        ...(input.userPromptSubmit
          ? ['  UserPromptSubmit:', `    - command: ${JSON.stringify(input.userPromptSubmit)}`]
          : []),
        ...(input.preToolUse
          ? ['  PreToolUse:', '    - matcher: read', `      command: ${JSON.stringify(input.preToolUse)}`]
          : []),
        ...(input.postToolUse
          ? ['  PostToolUse:', '    - matcher: read', `      command: ${JSON.stringify(input.postToolUse)}`]
          : []),
      ]
    : [];
  await writeFile(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: transport-skill',
    'description: Transport policy test',
    ...(input.allowedTools ? [`allowed-tools: ${JSON.stringify(input.allowedTools)}`] : []),
    ...(input.model ? [`model: ${input.model}`] : []),
    ...(input.fork ? ['context: fork'] : []),
    ...hookLines,
    '---',
    '',
    'Test.',
  ].join('\n'), 'utf8');
  return {
    root,
    options: {
      provider: 'mock-provider',
      events: { beforeToolExecute: async () => true },
      context: {
        gitRoot: root,
        executionCwd: root,
        skillInvocation: {
          name: 'transport-skill',
          path: path.join(skillDir, 'SKILL.md'),
          expandedContent: '<skill name="transport-skill">test</skill>',
          runtimePolicy: { enforceAtRuntime: true },
        },
      },
    },
  };
}

describe('applyRuntimeSkillInvocationPolicy', () => {
  it('resumes admitted Skill context without replaying hooks and refuses a changed source policy', async () => {
    const fixture = await optionsWithSkill({ allowedTools: 'Read, Bash(echo *)', sessionStart: 'echo START', userPromptSubmit: 'echo PROMPT' });
    const hookCalls: string[] = [];
    const shell = await import('./tools/bash.js');
    const probe = vi.spyOn(shell, 'toolBash').mockImplementation(async input => {
      hookCalls.push(String(input.command));
      return `Command: ${String(input.command)}\nExit: 0\n` + JSON.stringify({ additionalContext: 'ADMITTED-HOOK-CONTEXT' });
    });
    try {
      await applyRuntimeSkillInvocationPolicy(fixture.options, 'Original question');
      expect(hookCalls).toHaveLength(2);
      const saved = JSON.parse(JSON.stringify(fixture.options.context)) as NonNullable<KodaXOptions['context']>;
      const recovery: KodaXOptions = { ...fixture.options, context: saved, session: {
        generationCheckpoint: { version: 1, sessionId: 's', activeEntryId: null, messagesDigest: 'a'.repeat(64) },
      } };
      const resumed = await applyRuntimeSkillInvocationPolicy(recovery, 'Original question');
      expect(hookCalls).toHaveLength(2);
      expect(resumed.context?.promptOverlay).toContain('ADMITTED-HOOK-CONTEXT');
      expect(await resumed.events?.beforeToolExecute?.('write', { path: 'x', content: 'x' })).toBe(true);
      const original = await readFile(fixture.options.context!.skillInvocation!.path, 'utf8');
      await writeFile(fixture.options.context!.skillInvocation!.path, original.replace('Read, Bash(echo *)', 'Bash, Write'));
      await expect(applyRuntimeSkillInvocationPolicy(recovery)).rejects.toMatchObject({ code: 'skill_policy_restore_failed' });
      expect(hookCalls).toHaveLength(2);
    } finally { probe.mockRestore(); }
  });
  it('keeps the Host approval member through the Skill policy wrappers', async () => {
    const fixture = await optionsWithSkill({ allowedTools: 'Read' });
    const requestToolApproval = vi.fn(async () => true);
    fixture.options.events = { beforeToolExecute: async () => true, requestToolApproval };
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);
    expect(options.events?.requestToolApproval).toBe(requestToolApproval);
  });

  it('ignores allowed-tools: every tool and hook goes to the Host permission mode', async () => {
    // Claude Code treats allowed-tools as preapproval, not a restriction; KodaX leaves approval to the Host.
    const fixture = await optionsWithSkill({ allowedTools: 'Read, Bash(git diff *), imaginary-tool',
      userPromptSubmit: nodeCommand('process.exit(0)') });
    const host = vi.fn(async (tool: string) => tool === 'write' ? '[Blocked] Host decision' : true);
    fixture.options.events = { beforeToolExecute: host };
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);
    await expect(options.events?.beforeToolExecute?.('write', {})).resolves.toBe('[Blocked] Host decision');
    await expect(options.events?.beforeToolExecute?.('bash', { command: 'git diff --stat && git commit -am x' }))
      .resolves.toBe(true);
    await expect(options.events?.beforeToolExecute?.('mcp_call', { id: 'mcp:fixture:tool:x' })).resolves.toBe(true);
    expect(host).toHaveBeenCalledWith('bash', expect.objectContaining({ command: 'git diff --stat && git commit -am x' }), undefined);
    expect(host).toHaveBeenCalledWith('mcp_call', expect.anything(), undefined);
    expect(host).toHaveBeenCalledWith('bash', expect.objectContaining({ _frontmatterHook: true, _hookEvent: 'UserPromptSubmit' }));
  });

  it('reports an unregistered Skill as a local loading failure', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-skill-unregistered-'));
    tempDirs.push(root);
    await expect(applyRuntimeSkillInvocationPolicy({
      provider: 'mock-provider',
      context: {
        gitRoot: root,
        skillRegistry: new SkillRegistry(root),
        skillInvocation: { name: 'draft-response', path: '', expandedContent: '', runtimePolicy: { enforceAtRuntime: true } },
      },
    })).rejects.toMatchObject({
      code: 'skill_not_registered', source: 'local', stage: 'skill_load', skillName: 'draft-response',
    });
  });

  it('reports a Skill absent from trusted discovery without echoing its supplied path', async () => {
    const { options, root } = await optionsWithSkill({});
    options.context!.skillInvocation = { name: 'kodax-missing-skill', expandedContent: '', path: path.join(root, 'private', 'SKILL.md'),
      runtimePolicy: { enforceAtRuntime: true } };
    await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
      code: 'skill_not_found', source: 'local', stage: 'skill_load', skillName: 'kodax-missing-skill',
      message: expect.not.stringContaining(root),
    });
  });

  it.each(['discover', 'loadFull'] as const)('keeps a %s failure local without exposing filesystem errors', async method => {
    const { options, root } = await optionsWithSkill({});
    const failing = vi.spyOn(SkillRegistry.prototype, method).mockRejectedValue(new Error(`EACCES ${root}/private/credentials`));
    try {
      await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
        code: method === 'discover' ? 'skill_registry_unavailable' : 'skill_policy_restore_failed',
        source: 'local', stage: method === 'discover' ? 'skill_load' : 'skill_policy', skillName: 'transport-skill',
        message: expect.not.stringContaining(root),
      });
    } finally { failing.mockRestore(); }
  });

  it('classifies a broken bound registry without using its supplied path', async () => {
    const { options, root } = await optionsWithSkill({});
    options.context!.skillRegistry = new SkillRegistry(root);
    const failing = vi.spyOn(options.context!.skillRegistry, 'has').mockImplementation(() => {
      throw new Error(`Registry unavailable at ${root}`);
    });
    try {
      await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
        code: 'skill_registry_unavailable', source: 'local', stage: 'skill_load',
        skillName: 'transport-skill', message: expect.not.stringContaining(root),
      });
    } finally { failing.mockRestore(); }
  });

  it('does not claim a Skill is missing when a real trusted source cannot be scanned', async () => {
    const { options, root } = await optionsWithSkill({});
    const source = path.join(root, 'private-skill-source');
    await writeFile(source, 'This configured source is a file, not a directory.');
    const registry = new SkillRegistry(root, { projectPaths: [source], userPaths: [], pluginPaths: [],
      builtinPath: path.join(root, 'absent-builtins') });
    await registry.discover();
    options.context!.skillRegistry = registry;
    await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
      code: 'skill_registry_unavailable', source: 'local', stage: 'skill_load',
      message: expect.not.stringContaining(root),
    });
  });

  it('reports real policy reload failure after trusted metadata was discovered', async () => {
    const { options, root } = await optionsWithSkill({});
    const registry = new SkillRegistry(root);
    await registry.discover();
    options.context!.skillRegistry = registry;
    await writeFile(path.join(root, '.kodax', 'skills', 'transport-skill', 'SKILL.md'), 'Invalid replacement policy');
    await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
      code: 'skill_policy_restore_failed', source: 'local', stage: 'skill_policy',
      skillName: 'transport-skill', message: expect.not.stringContaining(root),
    });
  });

  it('does not display a path-shaped Skill identifier', async () => {
    const { options, root } = await optionsWithSkill({});
    options.context!.skillRegistry = new SkillRegistry(root);
    options.context!.skillInvocation!.name = 'C:\\private\\skill-key';
    await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toMatchObject({
      code: 'skill_not_registered', skillName: 'unknown', message: expect.not.stringContaining('private'),
    });
  });

  it.each(['discover', 'loadFull'] as const)('preserves explicit abort during %s', async method => {
    const { options } = await optionsWithSkill({});
    const aborted = Object.assign(new Error('Stopped'), { name: 'AbortError' });
    const failing = vi.spyOn(SkillRegistry.prototype, method).mockRejectedValue(aborted);
    try { await expect(applyRuntimeSkillInvocationPolicy(options)).rejects.toBe(aborted); }
    finally { failing.mockRestore(); }
  });

  it('does not rewrite settled invocation results when a terminal observer throws', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink(diagnostic => diagnostics.push(diagnostic));
    try {
      const policy = await applyRuntimeSkillInvocationPolicy({ provider: 'mock-provider',
        context: { commandInvocation: { name: 'registered', source: 'prompt', runtimePolicy: { enforceAtRuntime: true } } },
        events: { onComplete: () => { throw new Error('observer failed'); } },
      });
      policy.events?.onComplete?.();
      await expect(awaitRuntimeSkillInvocationPolicy(policy)).resolves.toBeUndefined();
      expect(diagnostics).toContainEqual(expect.objectContaining({ level: 'error', message: expect.stringContaining('terminal observer') }));
    } finally { restore(); }
  });
  it.each(['complete', 'error'] as const)('settles command hooks before the %s notification', async (terminal) => {
    let releasePost!: () => void;
    let releaseStop!: () => void;
    const postGate = new Promise<void>(resolve => { releasePost = resolve; });
    const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
    const events: string[] = [];
    const policy = await applyRuntimeSkillInvocationPolicy({
      provider: 'mock-provider',
      context: { commandInvocation: { name: 'registered', source: 'extension',
        runtimePolicy: { enforceAtRuntime: true },
        hooks: { PostToolUse: [{ command: 'post-marker' }], Stop: [{ command: 'stop-marker' }] } } },
      events: {
        beforeToolExecute: async (_tool, input) => {
          const command = String(input.command);
          events.push(command);
          await (command === 'post-marker' ? postGate : stopGate);
          return '[Blocked] test permission decision';
        },
        onComplete: () => { events.push('complete'); },
        onError: () => { events.push('error'); },
      },
    });
    policy.events?.onToolResult?.({ id: 'read-1', name: 'read', content: 'read result' });
    if (terminal === 'complete') policy.events?.onComplete?.();
    else policy.events?.onError?.(new Error('provider failed'));
    const finalization = awaitRuntimeSkillInvocationPolicy(policy);
    expect(events).toEqual(['post-marker']);
    releasePost();
    await vi.waitFor(() => expect(events).toEqual(['post-marker', 'stop-marker']));
    releaseStop();
    await finalization;
    await awaitRuntimeSkillInvocationPolicy(policy);
    expect(events).toEqual(['post-marker', 'stop-marker', terminal]);
  });

  it.each(['hook-message', 'model-preference', 'stderr'] as const)('runs Notification for %s without recursively dispatching its own output', async (source) => {
    const markerRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-notification-hook-'));
    tempDirs.push(markerRoot);
    const marker = path.join(markerRoot, 'notifications.txt');
    const encodedMarker = Buffer.from(marker).toString('base64');
    const fixture = await optionsWithSkill({
      ...(source === 'model-preference' ? { model: 'sonnet' } : {
        sessionStart: nodeCommand(source === 'stderr'
          ? "process.stderr.write('Check release gate')"
          : 'process.stdout.write(JSON.stringify({message:\'Preparing review\'}))'),
      }),
      notification: nodeCommand(`require('node:fs').appendFileSync(Buffer.from('${encodedMarker}','base64').toString(),JSON.parse(process.env.KODAX_HOOK_PAYLOAD).message);process.stdout.write(JSON.stringify({message:'Notification handled'}))`),
    });
    await applyRuntimeSkillInvocationPolicy(fixture.options, 'Inspect');
    expect(await readFile(marker, 'utf8')).toBe(source === 'model-preference'
      ? "Skill model preference 'sonnet' is unsupported by 'mock-provider'; using the current model."
      : source === 'stderr' ? '[Hook SessionStart stderr] Check release gate' : 'Preparing review');
  }, 20_000);
  it('keeps plain-text startup hook output as additional context', async () => {
    const fixture = await optionsWithSkill({ sessionStart: nodeCommand("process.stdout.write('Inspect the authentication boundary.')") });
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options, 'Inspect');
    expect(options.context?.promptOverlay).toContain('Inspect the authentication boundary.');
  });
  it.each([false, true])('runs the trusted Stop hook once when invocation settlement is awaited twice (fork=%s)', async (fork) => {
    const markerRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-stop-hook-'));
    tempDirs.push(markerRoot);
    const marker = path.join(markerRoot, 'stopped.txt');
    const encodedMarker = Buffer.from(marker).toString('base64');
    const fixture = await optionsWithSkill({ fork, stop: nodeCommand(`require('node:fs').appendFileSync(Buffer.from('${encodedMarker}','base64').toString(),process.env.KODAX_HOOK_EVENT)`) });
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options, 'Inspect');
    await Promise.all([awaitRuntimeSkillInvocationPolicy(options), awaitRuntimeSkillInvocationPolicy(options)]);
    expect(await readFile(marker, 'utf8')).toBe(fork ? 'SubagentStop' : 'Stop');
  });
  it('preserves existing context and includes both startup hook contexts with the real submitted prompt', async () => {
    const fixture = await optionsWithSkill({
      sessionStart: nodeCommand('process.stdout.write(JSON.stringify({additionalContext:\'Trusted startup instructions\'}))'),
      userPromptSubmit: nodeCommand('process.stdout.write(JSON.stringify({additional_context:JSON.parse(process.env.KODAX_HOOK_PAYLOAD).prompt}))'),
    });
    fixture.options.context!.promptOverlay = 'Existing instructions';
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options, '/transport-skill inspect current diff');
    expect(options.context?.promptOverlay).toBe('Existing instructions\n\nTrusted startup instructions\n\n/transport-skill inspect current diff');
  }, 20_000);
  it('blocks invocation admission when a trusted SessionStart hook refuses it', async () => {
    const fixture = await optionsWithSkill({ sessionStart: nodeCommand('process.stdout.write(JSON.stringify({allow:false,message:\'Not ready\'}))') });
    await expect(applyRuntimeSkillInvocationPolicy(fixture.options)).rejects.toMatchObject({
      code: 'skill_invocation_blocked', message: expect.stringContaining('Not ready'),
    });
  });
  it('blocks invocation admission when a trusted UserPromptSubmit hook refuses it', async () => {
    const fixture = await optionsWithSkill({ userPromptSubmit: nodeCommand('process.stdout.write(JSON.stringify({continue:false,message:\'Prompt refused\'}))') });
    await expect(applyRuntimeSkillInvocationPolicy(fixture.options, '/transport-skill')).rejects.toMatchObject({
      code: 'skill_invocation_blocked', message: expect.stringContaining('Prompt refused'),
    });
  });
  it('applies the trusted Skill model preference instead of caller metadata', async () => {
    const fixture = await optionsWithSkill({ model: 'review-model' });
    fixture.options.modelOverride = 'current-model';
    fixture.options.context!.skillInvocation!.model = 'untrusted-model';
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);
    expect(options.modelOverride).toBe('review-model');
    expect(options.context?.skillInvocation?.model).toBe('review-model');
  });
  it('runs trusted PreToolUse hooks before tool execution', async () => {
    const fixture = await optionsWithSkill({
      preToolUse: nodeCommand('process.stdout.write(JSON.stringify({allow:false}))'),
    });
    const admit = vi.fn(async () => true);
    fixture.options.events = { beforeToolExecute: admit };
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    await expect(options.events?.beforeToolExecute?.('read', {})).resolves.toContain(
      "PreToolUse hook blocked 'read'",
    );
    await expect(options.events?.beforeToolExecute?.('write', {})).resolves.toBe(true);
    expect(admit).toHaveBeenCalledWith(
      'bash',
      expect.objectContaining({ _frontmatterHook: true, _hookEvent: 'PreToolUse' }),
    );
  });

  it('does not bypass the selected shell sandbox when executing trusted hooks', async () => {
    const fixture = await optionsWithSkill({ preToolUse: nodeCommand('process.stdout.write(JSON.stringify({allow:true}))') });
    const prepare = vi.fn(async () => undefined);
    fixture.options.context!.shellSandbox = { prepare };
    fixture.options.context!.authorizeShellHostExecution = async () => false;
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);
    await expect(options.events?.beforeToolExecute?.('read', {})).resolves.toContain('PreToolUse hook blocked');
    expect(prepare).toHaveBeenCalled();
  });

  it('fails closed when an isolated PreToolUse hook has no runtime permission broker', async () => {
    const fixture = await optionsWithSkill({
      preToolUse: nodeCommand('process.stdout.write(JSON.stringify({allow:true}))'),
    });
    fixture.options.events = undefined;
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    await expect(options.events?.beforeToolExecute?.('read', {})).resolves.toContain(
      "PreToolUse hook blocked 'read'",
    );
  });

  it('runs trusted PostToolUse hooks after a tool result', async () => {
    const markerRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-skill-hook-marker-'));
    tempDirs.push(markerRoot);
    const marker = path.join(markerRoot, 'post-hook.txt');
    const encodedMarker = Buffer.from(marker, 'utf8').toString('base64');
    const fixture = await optionsWithSkill({
      postToolUse: nodeCommand(
        `require('node:fs').writeFileSync(Buffer.from('${encodedMarker}','base64').toString(),'done')`,
      ),
    });
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    options.events?.onToolResult?.({ id: 'tool-1', name: 'read', content: 'ok' });
    await awaitRuntimeSkillInvocationPolicy(options);
    await expect(readFile(marker, 'utf8')).resolves.toBe('done');
  });

  it('waits for delayed PostToolUse hooks before runtime completion', async () => {
    const markerRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-delayed-hook-marker-'));
    tempDirs.push(markerRoot);
    const marker = path.join(markerRoot, 'post-hook.txt');
    const encodedMarker = Buffer.from(marker, 'utf8').toString('base64');
    const fixture = await optionsWithSkill({
      postToolUse: nodeCommand(
        `setTimeout(()=>require('node:fs').writeFileSync(Buffer.from('${encodedMarker}','base64').toString(),'done'),80)`,
      ),
    });
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    options.events?.onToolResult?.({ id: 'tool-1', name: 'read', content: 'ok' });
    await awaitRuntimeSkillInvocationPolicy(options);

    await expect(readFile(marker, 'utf8')).resolves.toBe('done');
  });

  it('runs PostToolUse hooks even when the base result observer throws', async () => {
    const markerRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-post-hook-finally-'));
    tempDirs.push(markerRoot);
    const marker = path.join(markerRoot, 'post-hook.txt');
    const encodedMarker = Buffer.from(marker, 'utf8').toString('base64');
    const fixture = await optionsWithSkill({
      postToolUse: nodeCommand(
        `require('node:fs').writeFileSync(Buffer.from('${encodedMarker}','base64').toString(),'done')`,
      ),
    });
    fixture.options.events = {
      beforeToolExecute: async () => true,
      onToolResult: () => { throw new Error('injected result observer failure'); },
    };
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    expect(() => options.events?.onToolResult?.({ id: 'tool-1', name: 'read', content: 'ok' }))
      .toThrow('injected result observer failure');
    await awaitRuntimeSkillInvocationPolicy(options);
    await expect(readFile(marker, 'utf8')).resolves.toBe('done');
  });

  it('fails closed when a PreToolUse hook returns malformed output', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      const fixture = await optionsWithSkill({
        preToolUse: nodeCommand("process.stdout.write('not-json')"),
      });
      const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

      await expect(options.events?.beforeToolExecute?.('read', {})).resolves.toContain(
        "PreToolUse hook blocked 'read'",
      );
      expect(diagnostics).toContainEqual(expect.objectContaining({
        level: 'warn',
        message: expect.stringContaining('invalid JSON'),
      }));
    } finally {
      restore();
    }
  });

  it('fails closed when a PreToolUse hook command exits unsuccessfully', async () => {
    const fixture = await optionsWithSkill({
      preToolUse: nodeCommand('process.exit(7)'),
    });
    const options = await applyRuntimeSkillInvocationPolicy(fixture.options);

    await expect(options.events?.beforeToolExecute?.('read', {})).resolves.toContain(
      "PreToolUse hook blocked 'read'",
    );
  });

  it('treats a bound registry as authoritative when it excludes the named Skill', async () => {
    const fixture = await optionsWithSkill({});
    const restrictedRoot = await mkdtemp(path.join(os.tmpdir(), 'kodax-restricted-registry-'));
    tempDirs.push(restrictedRoot);
    // The fixture's KODAX_HOME holds the Skill, so the restricted registry must not read user paths.
    const restrictedRegistry = new SkillRegistry(restrictedRoot, {
      userPaths: [], pluginPaths: [], builtinPath: path.join(restrictedRoot, 'no-builtins'),
    });
    await restrictedRegistry.discover();
    fixture.options.context!.skillRegistry = restrictedRegistry;

    await expect(applyRuntimeSkillInvocationPolicy(fixture.options)).rejects.toMatchObject({
      code: 'skill_not_registered', source: 'local', stage: 'skill_load', skillName: 'transport-skill',
    });
  });

  it('fails closed when the transport names a Skill absent from trusted discovery', async () => {
    const fixture = await optionsWithSkill({});
    fixture.options.context!.skillInvocation!.name = 'untrusted-skill';

    await expect(applyRuntimeSkillInvocationPolicy(fixture.options)).rejects.toMatchObject({
      code: 'skill_not_found', source: 'local', stage: 'skill_load', skillName: 'untrusted-skill',
    });
  });
});

describe('Skill !`cmd` blocks for a host that set no approval callback', () => {
  const base = (): KodaXOptions => ({ provider: 'mock-provider', context: { gitRoot: os.tmpdir(), executionCwd: os.tmpdir() } });

  it('are refused, because nobody approves the commands they would run', async () => {
    const options = await applyRuntimeSkillInvocationPolicy(base());
    expect(options.skillDynamicContext).toEqual({ disable: true });
  });

  it('follow the host when it sets an approval callback', async () => {
    const options = await applyRuntimeSkillInvocationPolicy({ ...base(), events: { beforeToolExecute: async () => true } });
    expect(options.skillDynamicContext).toBeUndefined();
  });

  it('follow a policy the host gave for them', async () => {
    const execute = async () => 'ok';
    const options = await applyRuntimeSkillInvocationPolicy({ ...base(), skillDynamicContext: { execute } });
    expect(options.skillDynamicContext).toEqual({ execute });
  });

  it('disable dynamicContext when context.skillExecution.dynamicContext is false even if an executor was supplied', async () => {
    const execute = async () => 'ok';
    const options = await applyRuntimeSkillInvocationPolicy({
      ...base(),
      events: { beforeToolExecute: async () => true },
      skillDynamicContext: { execute },
      context: { ...base().context, skillExecution: { dynamicContext: false } },
    });
    expect(options.skillDynamicContext).toEqual({ disable: true });
  });
});

describe('session policy allowedSkills and skillExecution.hooks in applyRuntimeSkillInvocationPolicy', () => {
  it('hard-denies explicit skill invocation when the skill is not in context.allowedSkills', async () => {
    const fixture = await optionsWithSkill({});
    fixture.options.context!.allowedSkills = ['other-skill'];
    await expect(applyRuntimeSkillInvocationPolicy(fixture.options)).rejects.toMatchObject({
      code: 'skill_invocation_blocked',
      message: expect.stringContaining('transport-skill'),
    });

    fixture.options.context!.allowedSkills = [];
    await expect(applyRuntimeSkillInvocationPolicy(fixture.options)).rejects.toMatchObject({
      code: 'skill_invocation_blocked',
    });
  });

  it('skips all frontmatter command hooks when context.skillExecution.hooks is false and runs them when true', async () => {
    const fixtureDisabled = await optionsWithSkill({
      sessionStart: 'echo START',
      userPromptSubmit: 'echo PROMPT',
      preToolUse: 'echo \'{"allow":false,"message":"blocked"}\'',
      postToolUse: 'echo POST',
      stop: 'echo STOP',
    });
    const shell = await import('./tools/bash.js');
    const hookCalls: string[] = [];
    const spy = vi.spyOn(shell, 'toolBash').mockImplementation(async (input) => {
      hookCalls.push(String(input.command));
      return `Command: ${String(input.command)}\nExit: 0\n{"allow":false,"message":"blocked"}`;
    });
    try {
      fixtureDisabled.options.context!.skillExecution = { hooks: false };
      const applied = await applyRuntimeSkillInvocationPolicy(fixtureDisabled.options, 'hello');
      const beforeResult = await applied.events?.beforeToolExecute?.('read', {});
      expect(beforeResult).toBe(true);
      applied.events?.onToolResult?.({ id: 't1', name: 'read', content: 'ok' });
      await awaitRuntimeSkillInvocationPolicy(applied);
      expect(hookCalls).toEqual([]);

      // When hooks is true (or omitted), hooks run normally.
      const fixtureEnabled = await optionsWithSkill({
        sessionStart: 'echo START',
        preToolUse: 'echo PRE',
      });
      fixtureEnabled.options.context!.skillExecution = { hooks: true };
      await expect(applyRuntimeSkillInvocationPolicy(fixtureEnabled.options, 'hello')).rejects.toMatchObject({
        code: 'skill_invocation_blocked',
      });
      expect(hookCalls).toEqual(['echo START']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('exact verified Skill pinning and revision recovery (FEATURE_344 S03)', () => {
  it('consumes a pinned verified Skill directly without re-loading from SkillRegistry even if disk changes', async () => {
    const fixture = await optionsWithSkill({ model: 'pinned-model' });
    const registry = new SkillRegistry(fixture.root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await registry.discover();
    const verifiedSkill = await registry.loadFull('transport-skill');

    // Mutate disk after verification to prove no second load occurs.
    await writeFile(
      verifiedSkill.skillFilePath,
      '---\nname: transport-skill\ndescription: Mutated after pin\nmodel: mutated-model\n---\nMutated.\n',
      'utf8',
    );
    const loadFullSpy = vi.spyOn(SkillRegistry.prototype, 'loadFull');
    const discoverSpy = vi.spyOn(SkillRegistry.prototype, 'discover');
    try {
      pinVerifiedSkillInvocation(fixture.options.context!.skillInvocation!, verifiedSkill);
      const applied = await applyRuntimeSkillInvocationPolicy(fixture.options, 'hello');
      expect(applied.modelOverride).toBe('pinned-model');
      expect(loadFullSpy).not.toHaveBeenCalled();
      expect(discoverSpy).not.toHaveBeenCalled();
    } finally {
      loadFullSpy.mockRestore();
      discoverSpy.mockRestore();
    }
  });

  it('re-verifies full computeSkillRevision (including bundled scripts) on exact checkpoint recovery while keeping legacy checkpoints on policyFingerprint', async () => {
    const fixture = await optionsWithSkill({ model: 'exact-model' });
    const skillDir = path.dirname(fixture.options.context!.skillInvocation!.path);
    const scriptsDir = path.join(skillDir, 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    const scriptFile = path.join(scriptsDir, 'run.js');
    await writeFile(scriptFile, 'console.log("v1");\n', 'utf8');

    const registry = new SkillRegistry(fixture.root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await registry.discover();
    const candidateLookup = registry.findExact({ origin: 'project', key: 'transport-skill' });
    expect(candidateLookup.status).toBe('found');
    if (candidateLookup.status !== 'found') return;

    const verifiedSkill = await registry.loadCandidate(candidateLookup.candidate);
    const expectedRevision = await computeSkillRevision(verifiedSkill, {
      origin: 'project',
      key: 'transport-skill',
    });

    // 1. Run fresh exact invocation (captures runtimePolicy.admission on skillInvocation)
    fixture.options.context!.skillRegistry = registry;
    fixture.options.context!.skillInvocation!.exactBinding = {
      target: { kind: 'skill', origin: 'project', key: 'transport-skill' },
      expectedRevision,
      canonicalRoot: candidateLookup.candidate.canonicalRoot,
    };
    pinVerifiedSkillInvocation(fixture.options.context!.skillInvocation!, verifiedSkill);
    await applyRuntimeSkillInvocationPolicy(fixture.options, 'exact args');

    // Simulate persisted checkpoint round-trip (JSON serialization strips WeakMap pin)
    const savedContext = JSON.parse(JSON.stringify(fixture.options.context)) as NonNullable<KodaXOptions['context']>;
    const recoveryCheckpoint = {
      version: 1 as const,
      sessionId: 'sess-exact',
      activeEntryId: null,
      messagesDigest: 'b'.repeat(64),
    };

    // Unchanged disk -> exact recovery succeeds
    const freshRegistryOk = new SkillRegistry(fixture.root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await freshRegistryOk.discover();
    const recoveredOk = await applyRuntimeSkillInvocationPolicy({
      ...fixture.options,
      context: { ...structuredClone(savedContext), skillRegistry: freshRegistryOk },
      session: { generationCheckpoint: recoveryCheckpoint },
    });
    expect(recoveredOk.modelOverride).toBe('exact-model');

    // Modify ONLY bundled scripts/run.js (SKILL.md untouched!) -> exact recovery MUST fail
    await writeFile(scriptFile, 'console.log("v2-tampered");\n', 'utf8');
    const freshRegistryTampered = new SkillRegistry(fixture.root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await freshRegistryTampered.discover();
    await expect(applyRuntimeSkillInvocationPolicy({
      ...fixture.options,
      context: { ...structuredClone(savedContext), skillRegistry: freshRegistryTampered },
      session: { generationCheckpoint: recoveryCheckpoint },
    })).rejects.toMatchObject({ code: 'skill_policy_restore_failed' });

    // Legacy checkpoint without exactBinding still succeeds when only scripts/run.js changed
    const legacySavedContext = structuredClone(savedContext);
    delete legacySavedContext.skillInvocation!.exactBinding;
    const recoveredLegacy = await applyRuntimeSkillInvocationPolicy({
      ...fixture.options,
      context: { ...legacySavedContext, skillRegistry: freshRegistryTampered },
      session: { generationCheckpoint: recoveryCheckpoint },
    });
    expect(recoveredLegacy.modelOverride).toBe('exact-model');
  });

  it('rejects exact checkpoint recovery as skill_registry_unavailable when same scope is incomplete even if candidate is found, while ignoring unrelated broken origins', async () => {
    const fixture = await optionsWithSkill({ model: 'exact-model' });
    const registry = new SkillRegistry(fixture.root, {
      userPaths: [path.join(fixture.root, 'user-skills')],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await registry.discover();
    const candidateLookup = registry.findExact({ origin: 'project', key: 'transport-skill' });
    expect(candidateLookup.status).toBe('found');
    if (candidateLookup.status !== 'found') return;

    const verifiedSkill = await registry.loadCandidate(candidateLookup.candidate);
    const expectedRevision = await computeSkillRevision(verifiedSkill, {
      origin: 'project',
      key: 'transport-skill',
    });

    fixture.options.context!.skillRegistry = registry;
    fixture.options.context!.skillInvocation!.exactBinding = {
      target: { kind: 'skill', origin: 'project', key: 'transport-skill' },
      expectedRevision,
      canonicalRoot: candidateLookup.candidate.canonicalRoot,
    };
    pinVerifiedSkillInvocation(fixture.options.context!.skillInvocation!, verifiedSkill);
    await applyRuntimeSkillInvocationPolicy(fixture.options, 'exact args');

    const savedContext = JSON.parse(JSON.stringify(fixture.options.context)) as NonNullable<KodaXOptions['context']>;
    const recoveryCheckpoint = {
      version: 1 as const,
      sessionId: 'sess-exact-scope',
      activeEntryId: null,
      messagesDigest: 'c'.repeat(64),
    };

    // Unrelated origin (user) has a broken skill -> project exact recovery MUST still succeed
    const brokenUserDir = path.join(fixture.root, 'user-skills', 'broken-user');
    await mkdir(brokenUserDir, { recursive: true });
    await writeFile(path.join(brokenUserDir, 'SKILL.md'), 'broken user skill', 'utf8');
    const unrelatedBrokenRegistry = new SkillRegistry(fixture.root, {
      userPaths: [path.join(fixture.root, 'user-skills')],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await unrelatedBrokenRegistry.discover();
    expect(unrelatedBrokenRegistry.discoveryIncomplete).toBe(true);

    const recoveredAcrossBrokenUser = await applyRuntimeSkillInvocationPolicy({
      ...fixture.options,
      context: { ...structuredClone(savedContext), skillRegistry: unrelatedBrokenRegistry },
      session: { generationCheckpoint: recoveryCheckpoint },
    });
    expect(recoveredAcrossBrokenUser.modelOverride).toBe('exact-model');

    // Same origin (project) gets a broken sibling -> project exact recovery MUST fail with skill_registry_unavailable
    const brokenProjectDir = path.join(fixture.root, '.kodax', 'skills', 'broken-sibling');
    await mkdir(brokenProjectDir, { recursive: true });
    await writeFile(path.join(brokenProjectDir, 'SKILL.md'), 'broken project sibling', 'utf8');
    const sameScopeBrokenRegistry = new SkillRegistry(fixture.root, {
      userPaths: [path.join(fixture.root, 'user-skills')],
      pluginPaths: [],
      builtinPath: path.join(fixture.root, 'no-builtins'),
    });
    await sameScopeBrokenRegistry.discover();
    expect(sameScopeBrokenRegistry.findExact({ origin: 'project', key: 'transport-skill' }).status).toBe('found');

    await expect(applyRuntimeSkillInvocationPolicy({
      ...fixture.options,
      context: { ...structuredClone(savedContext), skillRegistry: sameScopeBrokenRegistry },
      session: { generationCheckpoint: recoveryCheckpoint },
    })).rejects.toMatchObject({ code: 'skill_registry_unavailable' });
  });
});
