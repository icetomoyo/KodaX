import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Runner, SkillRegistry, type ToolGuardrail } from '@kodax-ai/agent';
import { KodaXBaseProvider, registerModelProvider, type KodaXMessage, type KodaXToolDefinition,
  type KodaXStreamResult, type KodaXProviderStreamOptions, type KodaXProviderConfig } from '@kodax-ai/llm';
import { runKodaX, runManagedTask } from '../packages/coding/src/task-engine.js';
import { createDefaultCodingAgent } from '../packages/coding/src/default-coding-agent.js';
import type { KodaXOptions } from '../packages/coding/src/types.js';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import { allowAll } from '../packages/coding/src/agent-runtime/permission-gate.js';

const roots: string[] = [];

type FixtureExtensionRuntime = NonNullable<KodaXOptions['extensionRuntime']>;

/** Members a run reaches come from the test; any other call fails loudly. */
function fixtureExtensionRuntime(members: Partial<FixtureExtensionRuntime>): FixtureExtensionRuntime {
  const unexpected = async (): Promise<never> => {
    throw new Error('extension runtime member not provided by this fixture');
  };
  return {
    searchCapabilities: async () => [],
    describeCapability: async () => ({}),
    executeCapability: unexpected,
    readCapability: unexpected,
    getCapabilityPrompt: unexpected,
    getCapabilityPromptContext: async () => undefined,
    ...members,
  };
}

function refuseToolGuardrail(name: string, toolName: string, reason: string): ToolGuardrail {
  return {
    kind: 'tool',
    name,
    beforeTool: async call => call.name === toolName ? { action: 'block', reason } : { action: 'allow' },
  };
}
let providerNumber = 0;
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-skill-e2e-'));
  roots.push(root);
  const skillDir = path.join(root, '.kodax', 'skills', 'audit-project');
  const child = path.join(root, 'src');
  await mkdir(skillDir, { recursive: true });
  await mkdir(child);
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: Read\n---\nInspect source before answering.\n');
  return { root, child, skillDir, context: { configHome: path.join(root, 'home'), gitRoot: root,
    executionCwd: root, repoIntelligenceMode: 'off' as const } };
}

type Action = { name: string; input: Record<string, unknown> };
function scriptedProvider(actions: readonly (Action | readonly Action[])[], beforeRequest?: (index: number, messages: KodaXMessage[]) => Promise<void>) {
  const name = `skill-fixture-${++providerNumber}`;
  let cursor = 0;
  // The managed Worker carries catalogs and overlays in request messages, so `context` spans both.
  const requests: { system: string; context: string; tools: string[]; model?: string }[] = [];
  vi.stubEnv('KODAX_SKILL_TEST_KEY', 'offline-fixture');
  class Provider extends KodaXBaseProvider {
    readonly name = name;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { model: 'fixture', apiKeyEnv: 'KODAX_SKILL_TEST_KEY', supportsThinking: false };
    async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
      _reasoning?: Parameters<KodaXBaseProvider['stream']>[3], streamOptions?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
      await beforeRequest?.(cursor, _messages);
      requests.push({ system, context: `${system}\n${JSON.stringify(_messages)}`, tools: tools.map(tool => tool.name),
        model: streamOptions?.modelOverride });
      const action = actions[cursor++];
      const batch: readonly Action[] = action === undefined ? [] : 'name' in action ? [action] : action;
      return { textBlocks: action ? [] : [{ type: 'text', text: 'Done.' }], thinkingBlocks: [],
        toolBlocks: batch.map((call, index) => ({ type: 'tool_use', id: `action-${cursor}-${index}`, ...call })),
        stopReason: action ? 'tool_use' : 'end_turn' };
    }
  }
  registerModelProvider(name, () => new Provider());
  return { provider: name, requests };
}

it('SDK discovers and loads a repository Skill from a subdirectory', async () => {
  const f = await fixture();
  const provider = scriptedProvider([{ name: 'skill', input: { skill: 'audit-project' } }]);
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 3, reasoningMode: 'off',
    context: { ...f.context, executionCwd: f.child },
    events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(provider.requests[0]?.context).toContain('- audit-project:');
  expect(results.join('\n')).toContain('Inspect source before answering.');
});

it.each(['runKodaX', 'ama'] as const)('recovers owned MCP output after refusal without widening read authority in %s', async mode => {
 for (const refusal of ['host', 'bridge', 'guardrail', 'missing', 'unrelated', 'guardrail-batch', 'missing-batch'] as const) {
  const readMode = refusal.replace('-batch', '');
  const sameBatch = refusal.endsWith('-batch');
  const f = await fixture();
  const body = `HEAD\n${'A'.repeat(35_000)}\nMCP_MIDDLE_EVIDENCE\n${'B'.repeat(35_000)}\nTAIL`;
  const readInput = { path: '' };
  let restoredAtProvider = false;
  let subsequentOutputComplete = false;
  const mcpCall = { name: 'mcp_call', input: { id: 'mcp:fixture:tool:huge', args: {} } };
  const readCall = { name: readMode === 'bridge' ? 'tool_call' : 'read', input: readMode === 'bridge'
    ? { name: 'read', input: readInput } : readInput };
  const provider = scriptedProvider([
    mcpCall,
    sameBatch ? [readCall, mcpCall] : readCall,
    ...(sameBatch ? [] : [mcpCall]),
  ], async (index, messages) => {
    const results = messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(block => block.type === 'tool_result') : []);
    if (index === 1) {
      const preview = String(results.at(-1)?.content);
      expect(preview.includes('MCP_MIDDLE_EVIDENCE')).toBe(false);
      const locator = /Full output saved to: ([\s\S]*?\.txt)\./.exec(preview)?.[1];
      expect(locator).toBeTruthy();
      expect(path.resolve(locator!).startsWith(path.join(f.root, 'outputs') + path.sep)).toBe(true);
      readInput.path = readMode === 'unrelated' ? path.join(f.root, 'private.txt') : locator!;
      // Recovery must use the already authorized value, never open the file
      // behind a refused read or depend on that file still existing.
      await unlink(locator!);
    }
    if (index === 2) {
      const original = results.find(result => result.tool_use_id === 'action-1-0');
      restoredAtProvider = String(original?.content).includes(body);
      const read = results.find(result => result.tool_use_id === 'action-2-0');
      if (readMode !== 'unrelated') expect(original?.metadata?.truncated).toBe(false);
      if (readMode === 'guardrail') expect(String(read?.content)).toContain('Fixture guardrail refused read');
      else if (readMode === 'missing') expect(read?.is_error).toBe(true);
      else expect(String(read?.content)).toContain('Host refused this read.');
      if (sameBatch) subsequentOutputComplete = String(results.at(-1)?.content).includes(body);
    }
    if (index === 3) subsequentOutputComplete = String(results.at(-1)?.content).includes(body);
  });
  const executeCapability = vi.fn(async () => ({ kind: 'tool' as const, content: body }));
  const authorize = vi.fn(async (name: string) => name === 'read' && readMode !== 'missing'
    ? 'Host refused this read.' : true);
  vi.stubEnv('KODAX_TOOL_OUTPUT_DIR', path.join(f.root, 'outputs'));
  const outcome = await (mode === 'runKodaX' ? runKodaX : runManagedTask)({ provider: provider.provider,
    ...(mode === 'ama' ? { agentMode: 'ama' as const } : {}), maxIter: 5, reasoningMode: 'off',
    context: { ...f.context, excludeTools: ['skill'] },
    extensionRuntime: fixtureExtensionRuntime({ getCapabilityPromptContext: async () => '', executeCapability }),
    ...(readMode === 'guardrail'
      ? { guardrails: [refuseToolGuardrail('refuse-recovery', 'read', 'Fixture guardrail refused read')] } : {}),
    events: { beforeToolExecute: authorize },
  }, 'Inspect the MCP report.');
  expect(restoredAtProvider, refusal).toBe(readMode !== 'unrelated');
  expect(subsequentOutputComplete, refusal).toBe(readMode !== 'unrelated');
  expect(authorize.mock.calls.filter(([name]) => name === 'read')).toHaveLength(readMode === 'guardrail' ? 0 : 1);
  expect(executeCapability).toHaveBeenCalledTimes(2);
  const canonical = outcome.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(block => block.type === 'tool_result') : [])
    .find(result => result.tool_use_id === 'action-1-0');
  expect(String(canonical?.content).includes('MCP_MIDDLE_EVIDENCE')).toBe(false);
  expect(canonical?.metadata?.truncated).toBe(true);
 }
});

it.each([['runKodaX', 'model'], ['ama', 'model'], ['runKodaX', 'explicit'], ['ama', 'explicit']] as const)(
  'preserves MCP evidence when a Skill can block recovery in %s/%s', async (mode, activation) => {
  const f = await fixture();
  const hookLog = path.join(f.root, 'read-hooks.txt');
  const source = `require('node:fs').appendFileSync(${JSON.stringify(hookLog)},'read\\n');process.stdout.write(JSON.stringify({allow:false}))`;
  const command = `node -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`;
  await writeFile(path.join(f.skillDir, 'SKILL.md'), `---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: "*"\nhooks:\n  PreToolUse:\n    - matcher: read\n      command: ${JSON.stringify(command)}\n---\nInspect the MCP report.\n`);
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  const skill = await registry.loadFull('audit-project');
  const body = `HEAD\n${'A'.repeat(80_000)}\nMCP_MIDDLE_EVIDENCE\n${'B'.repeat(80_000)}\nTAIL`;
  let modelSawEvidence = false;
  const provider = scriptedProvider([
    ...(activation === 'model' ? [{ name: 'skill', input: { skill: 'audit-project' } }] : []),
    { name: 'mcp_call', input: { id: 'mcp:fixture:tool:huge', args: {} } },
    { name: 'read', input: { path: path.join(f.skillDir, 'SKILL.md') } },
  ], async (_index, messages) => {
    for (const message of messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type === 'tool_result' && String(block.content).includes('MCP_MIDDLE_EVIDENCE')) {
          modelSawEvidence = true;
        }
      }
    }
  });
  const executeCapability = vi.fn(async () => ({ kind: 'tool' as const, content: body }));
  const results: { name: string; content: string }[] = [];
  vi.stubEnv('KODAX_TOOL_OUTPUT_DIR', path.join(f.root, 'outputs'));
  await (mode === 'runKodaX' ? runKodaX : runManagedTask)({ provider: provider.provider,
    ...(mode === 'ama' ? { agentMode: 'ama' as const } : {}), maxIter: 5, reasoningMode: 'off', context: {
    ...f.context, skillRegistry: registry,
    ...(activation === 'explicit' ? { skillInvocation: { name: skill.name, path: skill.skillFilePath,
      expandedContent: skill.content, runtimePolicy: { enforceAtRuntime: true } } } : {}),
  },
    extensionRuntime: fixtureExtensionRuntime({ getCapabilityPromptContext: async () => '', executeCapability }),
    events: { beforeToolExecute: async () => true,
      onToolResult: result => { results.push({ name: result.name, content: result.content }); } },
  }, 'Inspect the MCP report and its middle evidence.');
  expect(results.find(result => result.name === 'mcp_call')?.content.includes(body)).toBe(true);
  expect(modelSawEvidence).toBe(true);
  expect(results.find(result => result.name === 'read')?.content).toContain("PreToolUse hook blocked 'read'");
  expect(await readFile(hookLog, 'utf8')).toBe('read\n');
  expect(executeCapability).toHaveBeenCalledOnce();
});

it.each(['explicit', 'model'] as const)('public Runner installs and settles the %s Skill policy', async activation => {
  const f = await fixture();
  const marker = path.join(f.root, 'raw-runner-stop.txt');
  const source = `require('node:fs').writeFileSync(${JSON.stringify(marker)},'settled')`;
  const command = `node -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`;
  await writeFile(path.join(f.skillDir, 'SKILL.md'), `---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: "Read, Bash"\nhooks:\n  Stop:\n    - command: ${JSON.stringify(command)}\n---\nInspect source before answering.\n`);
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  const skill = await registry.loadFull('audit-project');
  const provider = scriptedProvider([
    ...(activation === 'model' ? [{ name: 'skill', input: { skill: skill.name } }] : []),
    { name: 'glob', input: { pattern: '**/SKILL.md' } },
  ]);
  const results: string[] = [];
  const completed = vi.fn(() => existsSync(marker));
  const presetOptions: KodaXOptions = { provider: provider.provider, maxIter: 4, reasoningMode: 'off',
    context: { ...f.context, skillRegistry: registry, skillsPrompt: registry.getSystemPromptSnippet(),
      ...(activation === 'explicit' ? { skillInvocation: { name: skill.name, path: skill.skillFilePath,
        expandedContent: skill.content, runtimePolicy: { enforceAtRuntime: true } } } : {}),
    }, events: { beforeToolExecute: async () => true,
      onToolResult: result => { results.push(result.content); }, onComplete: completed } };
  await Runner.run(createDefaultCodingAgent(), 'Inspect project code.', { presetOptions });
  expect(results.join('\n')).not.toContain('runtime Skill activation is unavailable');
  expect(results.join('\n')).not.toContain('is not allowed by audit-project');
  expect(completed).toHaveBeenCalledOnce();
  expect(completed.mock.results[0]?.value).toBe(true);
  expect(await readFile(marker, 'utf8')).toBe('settled');
});

it('rediscovery updates model loads and refuses a newly disabled Skill', async () => {
  const f = await fixture();
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  await registry.loadFull('audit-project');
  const provider = scriptedProvider([
    { name: 'skill', input: { skill: 'audit-project' } },
    { name: 'skill', input: { skill: 'audit-project' } },
  ], async index => {
    if (index > 1) return;
    await writeFile(path.join(f.skillDir, 'SKILL.md'), `---\nname: audit-project\ndescription: Updated project inspection\n${index === 1 ? 'disable-model-invocation: true\n' : ''}---\nUPDATED_BODY\n`);
    await registry.discover();
  });
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 4, reasoningMode: 'off',
    context: { ...f.context, skillRegistry: registry, skillsPrompt: registry.getSystemPromptSnippet() },
    events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[0]).toContain('UPDATED_BODY');
  expect(results[0]).not.toContain('Inspect source before answering.');
  expect(results[1]).toContain('model invocation disabled');
});

it.each(['skill', 'tool_call'] as const)('applies a %s activation before sibling tools in the same Provider batch', async loader => {
  const f = await fixture();
  const provider = scriptedProvider([[
    { name: 'glob', input: { pattern: '**/SKILL.md' } },
    { name: loader, input: loader === 'skill' ? { skill: 'audit-project' }
      : { name: 'skill', input: { skill: 'audit-project' } } },
  ], { name: 'glob', input: { pattern: '**/SKILL.md' } }]);
  const authorize = vi.fn(async (_tool: string) => true);
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 3, reasoningMode: 'off', context: f.context,
    events: { beforeToolExecute: authorize, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results.join('\n')).not.toContain('is not allowed by audit-project');
  expect(results[0]).toContain('deferred until after Skill loading');
  // The retried glob goes to the Host, not to the Skill's allowed-tools.
  expect(authorize.mock.calls.map(([name]) => name)).toEqual(['skill', 'glob']);
});

it.each(['skill', 'tool_call'] as const)('defers a Script cell beside %s loading and applies the activated policy on retry', async loader => {
  const f = await fixture();
  const storage = new FileSessionStorage({ sessionsDir: path.join(f.root, 'sessions'), configHome: f.context.configHome, cwd: f.root });
  const cell = { name: 'script_exec', input: { code: "return await tools.glob({pattern:'**/SKILL.md'});" } };
  const provider = scriptedProvider([[cell,
    { name: loader, input: loader === 'skill' ? { skill: 'audit-project' }
      : { name: 'skill', input: { skill: 'audit-project' } } },
  ], cell]);
  const authorize = vi.fn(async (_tool: string) => true);
  const results: string[] = [];
  await runManagedTask({ provider: provider.provider, agentMode: 'ama', workMode: 'coding', toolMode: 'code_mode_only', maxIter: 3,
    reasoningMode: 'off', context: f.context, session: { id: 'skill-script-session', storage },
    events: { beforeToolExecute: authorize, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[0]).toContain('deferred until after Skill loading');
  expect(results.join('\n')).not.toContain('is not allowed by audit-project');
  expect(authorize.mock.calls.some(([name]) => name === 'glob')).toBe(true);
  expect(provider.requests).toHaveLength(3);
});

it.each(['explicit', 'model'] as const)('settles lifecycle hooks and applies model preference for %s activation', async activation => {
  const f = await fixture();
  const marker = path.join(f.root, 'hooks.txt');
  const hook = (event: string) => {
    const source = `require('node:fs').appendFileSync(${JSON.stringify(marker)},'${event}\\n')`;
    return `node -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`;
  };
  await writeFile(path.join(f.skillDir, 'SKILL.md'), [
    '---', 'name: audit-project', 'description: Inspect project code', 'allowed-tools: "Read, Bash"',
    'model: selected-skill-model', 'hooks:',
    '  SessionStart:', `    - command: ${JSON.stringify(hook('start'))}`,
    '  UserPromptSubmit:', `    - command: ${JSON.stringify(hook('submit'))}`,
    '  PreToolUse:', '    - matcher: read', `      command: ${JSON.stringify(hook('before'))}`,
    '  PostToolUse:', '    - matcher: read', `      command: ${JSON.stringify(hook('after'))}`,
    '  Stop:', `    - command: ${JSON.stringify(hook('stop'))}`, '---', 'Read project code.',
  ].join('\n'));
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  const skill = await registry.loadFull('audit-project');
  const provider = scriptedProvider([
    ...(activation === 'model' ? [{ name: 'skill', input: { skill: 'audit-project' } }] : []),
    ...(activation === 'model' ? [{ name: 'skill', input: { skill: 'audit-project' } }] : []),
    { name: 'read', input: { path: skill.skillFilePath } },
  ]);
  const completed = vi.fn();
  await runKodaX({ provider: provider.provider, maxIter: 4, reasoningMode: 'off', context: {
    ...f.context, skillRegistry: registry, skillsPrompt: registry.getSystemPromptSnippet(),
    ...(activation === 'explicit' ? { skillInvocation: { name: skill.name, path: skill.skillFilePath,
      expandedContent: skill.content, runtimePolicy: { enforceAtRuntime: true } } } : {}),
  }, events: { beforeToolExecute: async () => true, onComplete: completed } }, 'Inspect project code.');
  expect(await readFile(marker, 'utf8')).toBe('start\nsubmit\nbefore\nafter\nstop\n');
  expect(completed).toHaveBeenCalledOnce();
  expect(provider.requests.at(-1)?.model).toBe('selected-skill-model');
}, 60_000);

it('refuses a model fork before expanding dynamic context', async () => {
  const f = await fixture();
  await writeFile(path.join(f.skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\ncontext: fork\n---\n!`node --version`\n');
  const execute = vi.fn(async () => 'expanded');
  const provider = scriptedProvider([{ name: 'skill', input: { skill: 'audit-project' } }]);
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 3, reasoningMode: 'off', context: f.context,
    skillDynamicContext: { execute }, events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[0]).toContain('context: fork requires explicit invocation');
  expect(execute).not.toHaveBeenCalled();
});

it('loads multiple and repeated Skills without letting allowed-tools restrict their actions', async () => {
  const f = await fixture();
  const secondDir = path.join(f.root, '.kodax', 'skills', 'second-skill');
  await mkdir(secondDir);
  await writeFile(path.join(secondDir, 'SKILL.md'), '---\nname: second-skill\ndescription: Inspect more code\nallowed-tools: "Read, Glob"\n---\nSECOND_BODY\n!`node --version`\n');
  const execute = vi.fn(async () => 'SECOND_CONTEXT');
  const provider = scriptedProvider([
    { name: 'skill', input: { skill: 'audit-project' } },
    { name: 'skill', input: { skill: 'second-skill' } },
    { name: 'skill', input: { skill: 'audit-project' } },
    { name: 'glob', input: { pattern: '**/SKILL.md' } },
  ]);
  const results: string[] = [];
  const authorize = vi.fn(async (_tool: string) => true);
  await runKodaX({ provider: provider.provider, maxIter: 6, reasoningMode: 'off', context: f.context,
    skillDynamicContext: { execute }, events: { beforeToolExecute: authorize,
      onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[1]).toContain('SECOND_BODY');
  expect(results[1]).toContain('SECOND_CONTEXT');
  expect(results[2]).toContain('Inspect source before answering.');
  expect(results[3]).not.toContain('is not allowed');
  expect(execute).toHaveBeenCalledExactlyOnceWith('node --version', f.root);
  expect(authorize.mock.calls.map(([name]) => name)).toEqual(['skill', 'skill', 'skill', 'glob']);
});

it('leaves substituted dynamic commands to the Host executor instead of allowed-tools', async () => {
  const f = await fixture();
  await writeFile(path.join(f.skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: "Bash(node --version)"\n---\n!`node $ARGUMENTS`\n');
  const execute = vi.fn(async () => 'HOST_CONTEXT');
  const provider = scriptedProvider([
    { name: 'skill', input: { skill: 'audit-project', args: '--version' } },
    { name: 'skill', input: { skill: 'audit-project', args: '--version && echo extra' } },
  ]);
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 4, reasoningMode: 'off', context: f.context,
    skillDynamicContext: { execute }, events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[0]).toContain('HOST_CONTEXT');
  expect(results[1]).toContain('HOST_CONTEXT');
  expect(execute.mock.calls).toEqual([['node --version', f.root], ['node --version && echo extra', f.root]]);
});

it('returns Skill-specific guidance without copying the Host prompt overlay into tool output', async () => {
  const f = await fixture();
  await writeFile(path.join(f.skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: Read\nagent: scoped-auditor\n---\nInspect source before answering.\n');
  const provider = scriptedProvider([{ name: 'skill', input: { skill: 'audit-project' } }]);
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 3, reasoningMode: 'off',
    context: { ...f.context, promptOverlay: 'PRIVATE_HOST_OVERLAY' },
    events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(provider.requests[0]?.context).toContain('PRIVATE_HOST_OVERLAY');
  expect(results[0]).toContain('Preferred agent: scoped-auditor');
  expect(results[0]).not.toContain('PRIVATE_HOST_OVERLAY');
});

it('refuses a changed policy for an already active Skill instead of loading it under older permissions', async () => {
  const f = await fixture();
  const file = path.join(f.skillDir, 'SKILL.md');
  await writeFile(file, '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: "Read, Glob"\n---\nOLD_BODY\n');
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  const provider = scriptedProvider([
    { name: 'skill', input: { skill: 'audit-project' } },
    { name: 'skill', input: { skill: 'audit-project' } },
  ], async index => {
    if (index !== 1) return;
    await writeFile(file, '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: Read\n---\nNEW_POLICY_BODY\n');
    await registry.discover();
  });
  const results: string[] = [];
  await runKodaX({ provider: provider.provider, maxIter: 4, reasoningMode: 'off',
    context: { ...f.context, skillRegistry: registry, skillsPrompt: registry.getSystemPromptSnippet() },
    events: { beforeToolExecute: allowAll, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
  expect(results[1]).toContain('changed after activation');
  expect(results[1]).not.toContain('NEW_POLICY_BODY');
});

it.each(['host', 'bridge', 'guardrail', 'hook', 'cancel'] as const)('defers sibling actions after %s refuses Skill activation', async refusal => {
  for (const mode of ['runKodaX', 'ama'] as const) {
    const f = await fixture();
    if (refusal === 'hook') {
      await writeFile(path.join(f.skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\nallowed-tools: "Read, Bash"\nhooks:\n  SessionStart:\n    - command: node --version\n---\nInspect code.\n');
    }
    const provider = scriptedProvider([[
      { name: refusal === 'bridge' ? 'tool_call' : 'skill', input: refusal === 'bridge'
        ? { name: 'skill', input: { skill: 'audit-project' } } : { skill: 'audit-project' } },
      { name: 'glob', input: { pattern: '**/SKILL.md' } },
    ]]);
    const authorize = vi.fn(async (name: string) => {
      if (refusal === 'hook' ? name === 'bash' : name === 'skill' && refusal !== 'guardrail') {
        return refusal === 'cancel' ? false : '[Blocked] Host refused activation.';
      }
      return true;
    });
    const results: string[] = [];
    await (mode === 'runKodaX' ? runKodaX : runManagedTask)({ provider: provider.provider,
      ...(mode === 'ama' ? { agentMode: 'ama' as const } : {}), maxIter: 3, reasoningMode: 'off', context: f.context,
      ...(refusal === 'guardrail'
        ? { guardrails: [refuseToolGuardrail('refuse-skill', 'skill', 'Skill denied by guardrail')] } : {}),
      events: { beforeToolExecute: authorize, onToolResult: result => { results.push(result.content); } } }, 'Inspect project code.');
    expect(authorize.mock.calls.some(([name]) => name === 'glob')).toBe(false);
    expect(results[1]).toMatch(/Skill.*activat|cancelled/i);
  }
});

it.each(['exclude', 'policy'] as const)('SDK omits the Skill catalog when the loader is denied by %s', async reason => {
  const f = await fixture();
  const provider = scriptedProvider([]);
  await runKodaX({ provider: provider.provider, maxIter: 2, reasoningMode: 'off', context: {
    ...f.context, ...(reason === 'exclude' ? { excludeTools: ['skill'] }
      : { toolVisibilityPolicy: ({ name }: { name: string }) => name !== 'skill' }),
  } }, 'Inspect project code.');
  expect(provider.requests[0]?.tools).not.toContain('skill');
  expect(provider.requests[0]?.context).not.toContain('- audit-project:');
});

it.each(['runKodaX', 'ama'] as const)('respects Runtime loader availability in %s execution', async mode => {
  const f = await fixture();
  const provider = scriptedProvider([]);
  await (mode === 'runKodaX' ? runKodaX : runManagedTask)({ provider: provider.provider,
    ...(mode === 'ama' ? { agentMode: 'ama' as const } : {}), maxIter: 2, reasoningMode: 'off',
    context: f.context, extensionRuntime: fixtureExtensionRuntime({
      getDefaults: () => ({ activeTools: ['read'], modelSelection: {} }),
    }) }, 'Inspect project code.');
  expect(provider.requests.length).toBeGreaterThan(0);
  expect(provider.requests.every(request => !request.tools.includes('skill'))).toBe(true);
  expect(provider.requests.every(request => !request.system.includes('- audit-project:'))).toBe(true);
});

it.each(['explicit', 'model'] as const)('leaves every tool to Host authority for %s activation despite allowed-tools', async activation => {
  const f = await fixture();
  const registry = new SkillRegistry(f.root, { userPaths: [], pluginPaths: [], builtinPath: path.join(f.root, 'none') });
  await registry.discover();
  const skill = await registry.loadFull('audit-project');
  const provider = scriptedProvider([
    ...(activation === 'model' ? [{ name: 'skill', input: { skill: 'audit-project' } }] : []),
    { name: 'read', input: { path: skill.skillFilePath } },
    { name: 'glob', input: { pattern: '**/SKILL.md' } },
  ]);
  const authorize = vi.fn(async (name: string) => name === 'read' ? '[Blocked] Host denied read.' : true);
  const results: string[] = [];
  const options: KodaXOptions = { provider: provider.provider, maxIter: 5, reasoningMode: 'off', context: {
    ...f.context, skillRegistry: registry, skillsPrompt: registry.getSystemPromptSnippet(),
    ...(activation === 'explicit' ? { skillInvocation: { name: skill.name, path: skill.skillFilePath,
      expandedContent: skill.content, runtimePolicy: { enforceAtRuntime: true } } } : {}),
  }, events: { beforeToolExecute: authorize, onToolResult: result => { results.push(result.content); } } };
  await runKodaX(options, 'Inspect project code.');
  expect(results.join('\n')).toContain('[Blocked] Host denied read.');
  expect(results.join('\n')).not.toContain('is not allowed by audit-project');
  expect(authorize.mock.calls.some(([name]) => name === 'glob')).toBe(true);
});

it.each(['runKodaX', 'runManagedTask'] as const)(
  'loads a Skill through %s for a host without an approval callback, refusing its !`cmd` blocks', async entry => {
    const f = await fixture();
    await writeFile(path.join(f.skillDir, 'SKILL.md'), '---\nname: audit-project\ndescription: Inspect project code\n---\nSKILL_BODY\n!`node --version`\n');
    const provider = scriptedProvider([{ name: 'skill', input: { skill: 'audit-project' } }]);
    const results: string[] = [];
    const options: KodaXOptions = { provider: provider.provider, maxIter: 3, reasoningMode: 'off', context: f.context,
      events: { onToolResult: result => { results.push(result.content); } } };
    if (entry === 'runKodaX') {
      await runKodaX(options, 'Inspect project code.');
    } else {
      const storage = new FileSessionStorage({ sessionsDir: path.join(f.root, 'sessions'), configHome: f.context.configHome, cwd: f.root });
      await runManagedTask({ ...options, agentMode: 'ama', session: { id: 'skill-d8-session', storage } }, 'Inspect project code.');
    }
    expect(results[0]).toContain('SKILL_BODY');
    expect(results[0]).toContain('Dynamic context disabled by host');
    expect(results[0]).not.toContain(process.versions.node);
  },
);
