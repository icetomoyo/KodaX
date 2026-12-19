/**
 * Capability-context sections for the managed Worker: which sections appear,
 * when, and in what order.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgentActorController, resolveMemoryRoot, setAgentConfigHome } from '@kodax-ai/agent';

import type { KodaXOptions } from '../types.js';
import type { KodaXAgentScope } from '../construction/agent-resolver.js';

import { createExtensionRuntime } from '../extensions/runtime.js';
import { buildCapabilityContextSections, workerStableCapabilityContent } from './capability-sections.js';
import { loadMarkdownAgentScope } from '../construction/markdown-loader.js';

async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function isRetryableTempDirRemoveError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EPERM';
}

async function removeTempDir(dir: string): Promise<void> {
  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === maxAttempts || !isRetryableTempDirRemoveError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function ids(sections: ReadonlyArray<{ id: string }>): string[] {
  return sections.map((s) => s.id);
}

interface PartialContextOptions {
  executionCwd: string;
  gitRoot: string;
  repoIntelligenceContext?: string;
  promptOverlay?: string;
  skillsPrompt?: string;
  rawUserInput?: string;
  agentScope?: KodaXAgentScope;
  actorControl?: NonNullable<KodaXOptions['context']>['actorControl'];
  excludeTools?: NonNullable<KodaXOptions['context']>['excludeTools'];
}

interface MakeOptionsExtras {
  provider?: string;
  model?: string;
  extensionRuntime?: KodaXOptions['extensionRuntime'];
  sessionId?: string;
}

/** Build a fixture KodaXOptions; `provider` stays unset unless a test passes one. */
function makeOptions(
  ctx: PartialContextOptions,
  extras: MakeOptionsExtras = {},
): KodaXOptions {
  return {
    ...(extras.provider !== undefined ? { provider: extras.provider } : {}),
    ...(extras.model ? { model: extras.model } : {}),
    ...(extras.extensionRuntime ? { extensionRuntime: extras.extensionRuntime } : {}),
    ...(extras.sessionId ? { session: { id: extras.sessionId } } : {}),
    context: ctx,
  } as unknown as KodaXOptions;
}

describe('buildCapabilityContextSections', () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    setAgentConfigHome(undefined);
    for (const dir of cleanupDirs.splice(0)) {
      await removeTempDir(dir);
    }
  });

  it.each(['excluded', 'policy', 'runtime'] as const)('omits model Skill guidance when the loader is unavailable: %s', async (reason) => {
    const cwd = await createTempDir('kodax-skill-visibility-');
    cleanupDirs.push(cwd);
    const options = makeOptions({ executionCwd: cwd, gitRoot: cwd, skillsPrompt: 'Load audit-skill with the skill tool.' });
    if (reason === 'excluded') options.context!.excludeTools = ['skill'];
    if (reason === 'policy') options.context!.toolVisibilityPolicy = ({ name }) => name !== 'skill';
    if (reason === 'runtime') options.extensionRuntime = { getDefaults: () => ({ activeTools: ['read'] }),
      // Only the two members prompt assembly reads.
      getCapabilityPromptContext: async () => undefined } as unknown as KodaXOptions['extensionRuntime'];
    const sections = await buildCapabilityContextSections(options, false);
    expect(ids(sections)).not.toContain('skills-addendum');
    expect(sections.map(section => section.content).join('\n')).not.toContain('Load audit-skill');
  });

  it('leaves identity, environment and guidance to the managed Worker', async () => {
    const cwd = await createTempDir('kodax-capsec-min-');
    cleanupDirs.push(cwd);

    const sections = await buildCapabilityContextSections(
      makeOptions(
        { executionCwd: cwd, gitRoot: cwd, repoIntelligenceContext: '## Repo intel\n- foo' },
        { provider: 'anthropic', sessionId: 'session A' },
      ),
      false,
      cwd,
    );

    // The Worker prompt already carries these; emitting them here would duplicate them.
    const sectionIds = ids(sections);
    for (const workerOwned of [
      'base-system',
      'environment-context',
      'runtime-fact',
      'working-directory',
      'session-scratch-directory',
      'repo-intelligence-context',
      'execution-guidance',
    ]) {
      expect(sectionIds).not.toContain(workerOwned);
    }
  });

  // Removing the memory tools is how a Session leaves Host memory out; the prompt
  // must not still teach or index the owner's memory.
  it.each(['hostMemory', 'policy'] as const)('omits note memory when disabled by %s', async reason => {
    const cwd = await createTempDir('kodax-host-memory-off-');
    cleanupDirs.push(cwd);
    setAgentConfigHome(path.join(cwd, 'home'));
    const options = makeOptions({ executionCwd: cwd, gitRoot: cwd, rawUserInput: 'Reply briefly.' });
    expect(ids(await buildCapabilityContextSections(options, false, cwd))).toContain('memory-notes');
    if (reason === 'hostMemory') options.context!.hostMemory = 'off';
    else options.context!.toolVisibilityPolicy = ({ name }) => name !== 'memory';
    const sectionIds = ids(await buildCapabilityContextSections(options, false, cwd));
    expect(sectionIds).not.toContain('memory-notes');
  });

  it('mcp-capability-context, prompt-overlay and skills-addendum are conditional and ordered', async () => {
    const cwd = await createTempDir('kodax-capsec-cond-');
    cleanupDirs.push(cwd);
    const runtime = createExtensionRuntime();
    runtime.registerCapabilityProvider({
      id: 'mcp',
      kinds: ['tool', 'resource', 'prompt'],
      getPromptContext: () => '## MCP Capability Provider\nUse mcp_search before calling mcp_call directly.',
    });

    const sections = await buildCapabilityContextSections(
      makeOptions(
        {
          executionCwd: cwd,
          gitRoot: cwd,
          promptOverlay: '## Overlay\n- bar',
          skillsPrompt: 'Use skill X',
        },
        { extensionRuntime: runtime },
      ),
      false,
      cwd,
    );
    await runtime.dispose();

    const sectionIds = ids(sections);
    expect(sections.find((s) => s.id === 'mcp-capability-context')?.content)
      .toContain('Use mcp_search before calling mcp_call directly.');
    expect(sections.find((s) => s.id === 'prompt-overlay')?.content).toContain('## Overlay\n- bar');
    expect(sectionIds.indexOf('mcp-capability-context'))
      .toBeLessThan(sectionIds.indexOf('prompt-overlay'));
    expect(sectionIds.indexOf('prompt-overlay'))
      .toBeLessThan(sectionIds.indexOf('skills-addendum'));

    const bare = ids(await buildCapabilityContextSections(makeOptions({ executionCwd: cwd, gitRoot: cwd }), false, cwd));
    expect(bare).not.toContain('mcp-capability-context');
    expect(bare).not.toContain('prompt-overlay');
    expect(bare).not.toContain('skills-addendum');
  });

  it('project-agents is included when an AGENTS.md exists in the cwd', async () => {
    const cwd = await createTempDir('kodax-capsec-agents-');
    cleanupDirs.push(cwd);
    await fs.mkdir(path.join(cwd, '.kodax'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.kodax', 'AGENTS.md'),
      '# Project rules\n- never use any',
      'utf8',
    );

    const sections = await buildCapabilityContextSections(
      makeOptions({ executionCwd: cwd, gitRoot: cwd }),
      false,
      cwd,
    );

    expect(ids(sections)).toContain('project-agents');
    const projectAgents = sections.find((s) => s.id === 'project-agents');
    expect(projectAgents?.content).toContain('never use any');
  });

  it('refreshes project rule bodies without accumulating them', async () => {
    const cwd = await createTempDir('kodax-capsec-rules-');
    cleanupDirs.push(cwd);
    vi.stubEnv('KODAX_HOME', path.join(cwd, 'user-home'));
    const options = makeOptions({ executionCwd: cwd, gitRoot: cwd }, { provider: 'openai' });
    const render = async (): Promise<string> =>
      (await buildCapabilityContextSections(options, false, cwd)).map((s) => s.content).join('\n\n');

    const baseline = await render();
    const rulesDir = path.join(cwd, '.kodax', 'rules');
    await fs.mkdir(rulesDir, { recursive: true });
    // Windows can keep a directory's stamp within one clock tick, so age it first;
    // otherwise adding the rule right after this render may not change the stamp.
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(rulesDir, past, past);
    expect(await render()).toBe(baseline);
    const rulePath = path.join(rulesDir, 'testing.md');
    await fs.writeFile(rulePath, 'FIRST_ACTION_TESTING_RULE');
    const first = await render();
    expect(first.match(/FIRST_ACTION_TESTING_RULE/g)).toHaveLength(1);
    expect(await render()).toBe(first);
    await fs.writeFile(rulePath, 'UPDATED_TESTING_RULE');
    const updated = await render();
    expect(updated).toContain('UPDATED_TESTING_RULE');
    expect(updated).not.toContain('FIRST_ACTION_TESTING_RULE');
    await fs.rm(rulePath);
    expect(await render()).toBe(baseline);
  });

  it('respects the host readable-path boundary for user rule bodies', async () => {
    const cwd = await createTempDir('kodax-capsec-bound-rules-');
    cleanupDirs.push(cwd);
    const userHome = path.join(cwd, 'user-home');
    await fs.mkdir(path.join(userHome, 'rules'), { recursive: true });
    await fs.writeFile(path.join(userHome, 'rules', 'private.md'), 'PRIVATE_USER_RULE');
    vi.stubEnv('KODAX_HOME', userHome);
    const options: KodaXOptions = {
      provider: 'openai',
      context: {
        executionCwd: cwd,
        gitRoot: cwd,
        assertReadablePath: () => { throw new Error('outside bound workspace'); },
      },
    };

    const sections = await buildCapabilityContextSections(options, true, cwd);
    expect(sections.map((s) => s.content).join('\n')).not.toContain('PRIVATE_USER_RULE');
  });

  it('isNewSession=true adds a project-snapshot of the executionCwd, not the process cwd', async () => {
    const cwd = await createTempDir('kodax-capsec-new-');
    cleanupDirs.push(cwd);
    await fs.writeFile(path.join(cwd, 'README.md'), '# temp project', 'utf8');

    const sections = await buildCapabilityContextSections(
      makeOptions({ executionCwd: cwd, gitRoot: cwd }),
      true, // new session
      cwd,
    );

    expect(sections.find((s) => s.id === 'project-snapshot')?.content)
      .toContain(`Project: ${path.basename(cwd)}`);
  });

  it('adds tool-construction guidance last, and only in tool construction mode', async () => {
    const cwd = await createTempDir('kodax-capsec-tc-');
    cleanupDirs.push(cwd);

    const off = await buildCapabilityContextSections(makeOptions({ executionCwd: cwd, gitRoot: cwd }), false, cwd);
    expect(ids(off)).not.toContain('tool-construction');

    const on = await buildCapabilityContextSections(
      { provider: 'anthropic', context: { executionCwd: cwd, gitRoot: cwd, toolConstructionMode: true } },
      false,
      cwd,
    );
    expect(ids(on).at(-1)).toBe('tool-construction');
    const section = on.find((s) => s.id === 'tool-construction');
    expect(section?.content).toContain('[Tool Construction Mode]');
    expect(section?.content).toContain('scaffold_tool');
    expect(section?.content).toContain('activate_tool');
  });

  it('does not run memory curator as a prompt-build side effect', async () => {
    const cwd = await createTempDir('kodax-capsec-no-curator-');
    const home = await createTempDir('kodax-capsec-no-curator-home-');
    cleanupDirs.push(cwd, home);
    setAgentConfigHome(home);
    const memoryDir = resolveMemoryRoot(cwd);
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(
      path.join(memoryDir, 'alpha.md'),
      [
        '---',
        'name: Shared Memory',
        'description: alpha duplicate',
        'type: project',
        '---',
        '',
        'duplicate body',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(memoryDir, 'beta.md'),
      [
        '---',
        'name: Shared Memory',
        'description: beta duplicate',
        'type: project',
        '---',
        '',
        'duplicate body',
        '',
      ].join('\n'),
      'utf8',
    );

    await buildCapabilityContextSections(
      makeOptions({
        executionCwd: cwd,
        gitRoot: cwd,
        rawUserInput: 'Use project memory if relevant',
      }),
      false,
      cwd,
    );

    await expect(pathExists(path.join(memoryDir, '.governance'))).resolves.toBe(false);
  });
});

describe('FEATURE_191 — specialist-agents section (A.3)', () => {
  // Tests register fake constructed agents and verify the
  // `specialist-agents` capability section appears (or not) in the
  // assembled section list. _resetAgentResolverForTesting is called
  // before/after each so the global registry stays clean.
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    setAgentConfigHome(undefined);
    const { _resetAgentResolverForTesting } = await import('../construction/agent-resolver.js');
    _resetAgentResolverForTesting();
    for (const dir of cleanupDirs) {
      await removeTempDir(dir);
    }
    cleanupDirs.length = 0;
  });

  async function buildSections(cwd: string): Promise<readonly { id: string; content: string }[]> {
    return buildCapabilityContextSections(
      makeOptions({ executionCwd: cwd, gitRoot: cwd, actorControl: await actorControl() }),
      false,
      cwd,
    );
  }

  async function actorControl() {
    return (await createAgentActorController({ executor: { execute: async () => { throw new Error('Prompt fixture must not spawn'); } } })).bind('/root');
  }

  it('omits specialist-agents section when registry is empty (token saving)', async () => {
    const { _resetAgentResolverForTesting } = await import('../construction/agent-resolver.js');
    _resetAgentResolverForTesting();
    const cwd = await createTempDir('kodax-capsec-sp1-');
    cleanupDirs.push(cwd);

    const sections = await buildSections(cwd);
    expect(ids(sections)).not.toContain('specialist-agents');
  });

  it('injects specialist-agents section when registry has agents, lists name + description', async () => {
    const { _resetAgentResolverForTesting, registerConstructedAgent } =
      await import('../construction/agent-resolver.js');
    _resetAgentResolverForTesting();
    registerConstructedAgent({
      kind: 'agent',
      name: 'db-reviewer',
      version: '1.0.0',
      content: {
        instructions: 'DB REVIEWER PROMPT',
        description: 'Reviews DB migrations for safety',
      },
      status: 'active',
      createdAt: Date.now(),
      testedAt: Date.now(),
      activatedAt: Date.now(),
    });
    registerConstructedAgent({
      kind: 'agent',
      name: 'e2e-runner',
      version: '1.0.0',
      content: {
        instructions: 'E2E PROMPT',
        description: 'End-to-end testing specialist using Playwright',
      },
      status: 'active',
      createdAt: Date.now(),
      testedAt: Date.now(),
      activatedAt: Date.now(),
    });
    const cwd = await createTempDir('kodax-capsec-sp2-');
    cleanupDirs.push(cwd);

    const actorless = await buildCapabilityContextSections(makeOptions({ executionCwd: cwd, gitRoot: cwd }), false, cwd);
    expect(ids(actorless)).not.toContain('specialist-agents');
    const excluded = await buildCapabilityContextSections(makeOptions({ executionCwd: cwd, gitRoot: cwd, actorControl: await actorControl(), excludeTools: ['spawn_agent'] }), false, cwd);
    expect(ids(excluded)).not.toContain('specialist-agents');

    const sections = await buildSections(cwd);
    const sp = sections.find((s) => s.id === 'specialist-agents');
    expect(sp).toBeDefined();
    expect(sp?.content).toContain('=== Available specialist agents ===');
    expect(sp?.content).toContain('- db-reviewer: Reviews DB migrations for safety');
    expect(sp?.content).toContain('- e2e-runner: End-to-end testing specialist using Playwright');
    expect(sp?.content).toContain('Start one with spawn_agent(agent_id="<name>")');
    expect(sp?.content).toContain('list_dispatchable_agents returns the equivalent canonical id');
  });

  it('uses scoped markdown agents for prompt rendering without leaking into another project scope', async () => {
    const configHome = await createTempDir('kodax-capsec-md-home-');
    const projectA = await createTempDir('kodax-capsec-md-a-');
    const projectB = await createTempDir('kodax-capsec-md-b-');
    cleanupDirs.push(configHome, projectA, projectB);
    await fs.mkdir(path.join(projectA, '.kodax', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(projectA, '.kodax', 'agents', 'agent-a.md'),
      [
        '---',
        'name: agent-a',
        'description: Project A specialist',
        '---',
        'project A instructions',
      ].join('\n'),
      'utf8',
    );

    const scopeA = await loadMarkdownAgentScope({ cwd: projectA, configHome });
    const scopeB = await loadMarkdownAgentScope({ cwd: projectB, configHome });

    const sectionsA = await buildCapabilityContextSections(
      makeOptions({ executionCwd: projectA, gitRoot: projectA, agentScope: scopeA.scope, actorControl: await actorControl() }),
      false,
      projectA,
    );
    const sectionsB = await buildCapabilityContextSections(
      makeOptions({ executionCwd: projectB, gitRoot: projectB, agentScope: scopeB.scope, actorControl: await actorControl() }),
      false,
      projectB,
    );

    const specialistA = sectionsA.find((section) => section.id === 'specialist-agents');
    const specialistB = sectionsB.find((section) => section.id === 'specialist-agents');
    expect(specialistA?.content).toContain('- agent-a: Project A specialist');
    expect(specialistB?.content ?? '').not.toContain('agent-a');

    await scopeA.dispose();
    await scopeB.dispose();
  });

  it('renders "(no description)" placeholder for agents missing the description field (FEATURE_089 backward compat)', async () => {
    const { _resetAgentResolverForTesting, registerConstructedAgent } =
      await import('../construction/agent-resolver.js');
    _resetAgentResolverForTesting();
    registerConstructedAgent({
      kind: 'agent',
      name: 'legacy-agent',
      version: '1.0.0',
      // No description — FEATURE_089 minimal-agent shape
      content: { instructions: 'LEGACY PROMPT' },
      status: 'active',
      createdAt: Date.now(),
      testedAt: Date.now(),
      activatedAt: Date.now(),
    });
    const cwd = await createTempDir('kodax-capsec-sp3-');
    cleanupDirs.push(cwd);

    const sections = await buildSections(cwd);
    const sp = sections.find((s) => s.id === 'specialist-agents');
    expect(sp?.content).toContain('- legacy-agent: (no description)');
  });

  it('section is positioned after mcp-capability-context (per documented ordering)', async () => {
    const { _resetAgentResolverForTesting, registerConstructedAgent } =
      await import('../construction/agent-resolver.js');
    _resetAgentResolverForTesting();
    registerConstructedAgent({
      kind: 'agent',
      name: 'positional',
      version: '1.0.0',
      content: { instructions: 'P', description: 'positional test' },
      status: 'active',
      createdAt: Date.now(),
      testedAt: Date.now(),
      activatedAt: Date.now(),
    });
    const cwd = await createTempDir('kodax-capsec-sp4-');
    cleanupDirs.push(cwd);

    const sectionIds = ids(await buildSections(cwd));
    const specialistIdx = sectionIds.indexOf('specialist-agents');
    expect(specialistIdx).toBeGreaterThan(-1);
    // mcp-capability-context only fires when an extensionRuntime is configured
    // (we don't pass one here) — verify specialist-agents lands BEFORE
    // project-agents instead.
    const projectAgentsIdx = sectionIds.indexOf('project-agents');
    if (projectAgentsIdx !== -1) {
      expect(specialistIdx).toBeLessThan(projectAgentsIdx);
    }
  });

  it('FEATURE_221: self-knowledge-routing rule is re-branded end-to-end by selfManual.productName', async () => {
    const cwd = await createTempDir('kodax-capsec-selfmanual-');
    cleanupDirs.push(cwd);
    const base = makeOptions({ executionCwd: cwd, gitRoot: cwd });

    // Default (no selfManual) → "KodaX self-knowledge" in the rendered section.
    const dft = await buildCapabilityContextSections(base, false, cwd);
    expect(dft.find((s) => s.id === 'self-knowledge-routing')?.content).toContain(
      'KodaX self-knowledge',
    );

    // Injected productName flows through into the rendered prompt section.
    const branded = await buildCapabilityContextSections(
      { ...base, selfManual: { productName: 'KodaX-Space' } } as KodaXOptions,
      false,
      cwd,
    );
    const rule = branded.find((s) => s.id === 'self-knowledge-routing');
    expect(rule?.content).toContain('KodaX-Space self-knowledge');
    expect(rule?.content).not.toContain('KodaX self-knowledge:');
  });

  it.each(['excluded', 'policy', 'runtime'] as const)(
    'FEATURE_334 D05: omits self-knowledge-routing when kodax_manual is unavailable: %s',
    async (reason) => {
      const cwd = await createTempDir('kodax-manual-visibility-');
      cleanupDirs.push(cwd);
      const options = makeOptions({ executionCwd: cwd, gitRoot: cwd });
      if (reason === 'excluded') options.context!.excludeTools = ['kodax_manual'];
      if (reason === 'policy') options.context!.toolVisibilityPolicy = ({ name }) => name !== 'kodax_manual';
      if (reason === 'runtime') {
        options.extensionRuntime = {
          getDefaults: () => ({ activeTools: ['read', 'grep'] }),
          getCapabilityPromptContext: async () => undefined,
        } as unknown as KodaXOptions['extensionRuntime'];
      }
      const sections = await buildCapabilityContextSections(options, false, cwd);
      expect(ids(sections)).not.toContain('self-knowledge-routing');
      expect(sections.map((section) => section.content).join('\n')).not.toContain('kodax_manual');
    },
  );

  it('FEATURE_334 D05: includes self-knowledge-routing when runtime activeTools includes kodax_manual', async () => {
    const cwd = await createTempDir('kodax-manual-visible-');
    cleanupDirs.push(cwd);
    const options = makeOptions({ executionCwd: cwd, gitRoot: cwd });
    options.extensionRuntime = {
      getDefaults: () => ({ activeTools: ['read', 'kodax_manual'] }),
      getCapabilityPromptContext: async () => undefined,
    } as unknown as KodaXOptions['extensionRuntime'];
    const sections = await buildCapabilityContextSections(options, false, cwd);
    expect(ids(sections)).toContain('self-knowledge-routing');
    expect(sections.find((s) => s.id === 'self-knowledge-routing')?.content).toContain('kodax_manual');
  });

  it('FEATURE_334 D05: workerStableCapabilityContent omits self-knowledge-routing when kodax_manual is absent without leaving blank gaps', () => {
    const sections = [
      { id: 'project-agents', content: 'Project rules block' },
      { id: 'self-knowledge-routing', content: 'KodaX self-knowledge: call kodax_manual' },
      { id: 'tool-construction', content: 'Tool construction block' },
    ];
    const withoutManual = sections
      .map((section) => workerStableCapabilityContent(section, ['read', 'grep']))
      .filter(Boolean)
      .join('\n\n');
    expect(withoutManual).toBe('Project rules block\n\nTool construction block');
    expect(withoutManual).not.toContain('kodax_manual');

    const withManual = sections
      .map((section) => workerStableCapabilityContent(section, ['read', 'kodax_manual']))
      .filter(Boolean)
      .join('\n\n');
    expect(withManual).toContain('Project rules block');
    expect(withManual).toContain('kodax_manual');
    expect(withManual).toContain('Tool construction block');
  });
});

describe('FEATURE_345 T01 — capability-gated workspace probes', () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    setAgentConfigHome(undefined);
    for (const dir of cleanupDirs.splice(0)) {
      await removeTempDir(dir);
    }
  });

  async function initGitRepoFixture(): Promise<string> {
    const repoDir = await createTempDir('kodax-capsec-git-gate-');
    cleanupDirs.push(repoDir);
    execFileSync('git', ['init', '-q'], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# fixture repo\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), 'REPO_AGENTS_MARKER_345\n', 'utf8');
    return repoDir;
  }

  it.each(['policy', 'runtime', 'excluded'] as const)(
    'skips git-context and project-snapshot for new sessions without local workspace tools (%s) while keeping AGENTS.md',
    async (mode) => {
      const repoDir = await initGitRepoFixture();
      const fakeHome = await createTempDir('kodax-capsec-git-home-');
      cleanupDirs.push(fakeHome);
      vi.stubEnv('KODAX_HOME', fakeHome);
      setAgentConfigHome(fakeHome);

      const options = makeOptions({ executionCwd: repoDir, gitRoot: repoDir });
      options.workMode = 'agent';
      if (mode === 'policy') {
        options.context!.toolVisibilityPolicy = ({ name }) => name === 'lookup_active_tab';
      } else if (mode === 'runtime') {
        options.extensionRuntime = {
          getDefaults: () => ({ activeTools: ['lookup_active_tab'] }),
          getCapabilityPromptContext: async () => undefined,
        } as unknown as KodaXOptions['extensionRuntime'];
      } else {
        options.context!.excludeTools = [
          'bash', 'read', 'grep', 'glob', 'write', 'edit', 'multi_edit', 'insert_after_anchor',
          'changed_diff', 'changed_diff_bundle', 'relationship_scan', 'module_context',
          'symbol_context', 'impact_estimate', 'process_context', 'repo_overview',
          'changed_scope', 'semantic_lookup', 'lsp_workspace_symbols', 'lsp_implementation',
          'lsp_incoming_calls', 'lsp_outgoing_calls',
        ];
      }

      const sections = await buildCapabilityContextSections(options, true, repoDir);
      expect(ids(sections)).not.toContain('git-context');
      expect(ids(sections)).not.toContain('project-snapshot');
      expect(ids(sections)).toContain('project-agents');
      expect(sections.find((s) => s.id === 'project-agents')?.content).toContain('REPO_AGENTS_MARKER_345');
    },
  );

  it('does not traverse above a clean projectRoot for AGENTS.md when workspace tools are absent', async () => {
    const repoDir = await initGitRepoFixture();
    const cleanRoot = path.join(repoDir, 'isolated-agent-root');
    await fs.mkdir(cleanRoot, { recursive: true });
    const fakeHome = await createTempDir('kodax-capsec-clean-home-');
    cleanupDirs.push(fakeHome);
    vi.stubEnv('KODAX_HOME', fakeHome);
    setAgentConfigHome(fakeHome);

    const options = makeOptions({ executionCwd: cleanRoot, gitRoot: cleanRoot });
    options.workMode = 'agent';
    options.context!.toolVisibilityPolicy = ({ name }) => name === 'lookup_active_tab';

    const sections = await buildCapabilityContextSections(options, true, cleanRoot);
    expect(ids(sections)).not.toContain('git-context');
    expect(ids(sections)).not.toContain('project-snapshot');
    expect(sections.map((s) => s.content).join('\n')).not.toContain('REPO_AGENTS_MARKER_345');
  });

  it('keeps git-context and project-snapshot for new sessions when local file/shell tools are discoverable', async () => {
    const repoDir = await initGitRepoFixture();
    const fakeHome = await createTempDir('kodax-capsec-read-home-');
    cleanupDirs.push(fakeHome);
    vi.stubEnv('KODAX_HOME', fakeHome);
    setAgentConfigHome(fakeHome);

    const options = makeOptions({ executionCwd: repoDir, gitRoot: repoDir });
    options.workMode = 'agent';
    options.context!.toolVisibilityPolicy = ({ name }) => name === 'read' || name === 'grep';

    const sections = await buildCapabilityContextSections(options, true, repoDir);
    expect(ids(sections)).toContain('git-context');
    expect(ids(sections)).toContain('project-snapshot');
    expect(sections.find((s) => s.id === 'project-snapshot')?.content).toContain('README.md');
  });
});
