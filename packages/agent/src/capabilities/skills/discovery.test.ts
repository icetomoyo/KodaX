import { mkdir, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setAgentConfigHome } from '../../runtime/agent-home.js';
import { discoverSkills, lookupExactSkillCandidate } from './discovery.js';
import {
  clearPluginSkillPaths,
  listPluginSkillPathEntries,
  listPluginSkillPaths,
  registerPluginSkillPath,
} from './plugin-paths.js';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';
import { BUILTIN_SKILL_PROVIDER_ID, getDefaultSkillPaths } from './types.js';

describe('User Skill discovery follows the agent home', () => {
  const originalEnv = process.env.KODAX_HOME;
  let agentHome: string | undefined;

  beforeEach(async () => {
    agentHome = await createTempDir('kodax-skill-home-');
    setAgentConfigHome(undefined);
    process.env.KODAX_HOME = agentHome;
  });

  afterEach(async () => {
    setAgentConfigHome(undefined);
    if (originalEnv === undefined) delete process.env.KODAX_HOME;
    else process.env.KODAX_HOME = originalEnv;
    await removeTempDir(agentHome);
  });

  it('reads user Skills from KODAX_HOME and keeps ~/.agents/skills on the OS home', () => {
    expect(getDefaultSkillPaths().userPaths).toEqual([
      join(agentHome!, 'skills'),
      join(homedir(), '.agents', 'skills'),
    ]);
  });

  it('follows setAgentConfigHome() over KODAX_HOME', async () => {
    const override = await createTempDir('kodax-skill-override-');
    try {
      setAgentConfigHome(override);
      expect(getDefaultSkillPaths().userPaths[0]).toBe(join(override, 'skills'));
    } finally {
      await removeTempDir(override);
    }
  });

  it('discovers a user Skill placed under KODAX_HOME', async () => {
    const skillDir = join(agentHome!, 'skills', 'home-only-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: home-only-skill\ndescription: Found under KODAX_HOME.\n---\n\nBody.\n');

    const { skills } = await discoverSkills(undefined, {
      userPaths: getDefaultSkillPaths().userPaths.slice(0, 1),
      pluginPaths: [],
      builtinPath: join(agentHome!, 'no-builtins'),
    });

    expect(skills.get('home-only-skill')?.source).toBe('user');
  });
});

describe('FEATURE_344 S01 exact skill candidate discovery & provenance', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearPluginSkillPaths();
    await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
  });

  async function writeSkillFile(
    baseDir: string,
    name: string,
    description: string,
    extraFrontmatter = '',
  ): Promise<string> {
    const dir = join(baseDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n${extraFrontmatter}---\n\n# ${name}\n${description}\n`,
      'utf8',
    );
    return dir;
  }

  it('retains full candidates so exact lookup bypasses name shadowing while keeping legacy priority intact', async () => {
    const root = await createTempDir('kodax-skill-exact-');
    tempDirs.push(root);
    const projectDir = join(root, 'project');
    const sessionDir = join(root, 'session');
    const userDir = join(root, 'user');
    const extDir = join(root, 'ext');
    const builtinDir = join(root, 'builtin');

    await writeSkillFile(projectDir, 'shared', 'Project copy', 'metadata:\n  provider: org.example.finance\n');
    await writeSkillFile(sessionDir, 'session-only', 'Session copy');
    await writeSkillFile(userDir, 'shared', 'User copy');
    await writeSkillFile(extDir, 'shared', 'Extension copy');
    await writeSkillFile(builtinDir, 'shared', 'Builtin copy');

    const result = await discoverSkills(root, {
      projectPaths: [projectDir],
      sessionPaths: [sessionDir],
      userPaths: [userDir],
      pluginEntries: [{
        path: extDir,
        providerId: 'org.example.finance',
        loadSource: 'config',
        extensionPath: join(root, 'finance.mjs'),
        label: 'finance.mjs',
        registrationGeneration: 7,
      }],
      builtinPath: builtinDir,
    });

    // Legacy priority remains project > user > plugin > builtin
    expect(result.skills.get('shared')?.source).toBe('project');
    expect(result.skills.get('shared')?.description).toBe('Project copy');
    expect(result.skills.get('session-only')?.source).toBe('user');

    // Exact lookup bypasses project shadowing for builtin
    const builtinNoProvider = lookupExactSkillCandidate(result.candidates, {
      origin: 'builtin',
      key: 'shared',
    });
    expect(builtinNoProvider.status).toBe('found');
    if (builtinNoProvider.status === 'found') {
      expect(builtinNoProvider.candidate.metadata.description).toBe('Builtin copy');
      expect(builtinNoProvider.candidate.provider).toBe(BUILTIN_SKILL_PROVIDER_ID);
      expect(builtinNoProvider.candidate.verification).toBe('verified');
    }

    const builtinExplicitProvider = lookupExactSkillCandidate(result.candidates, {
      origin: 'builtin',
      provider: BUILTIN_SKILL_PROVIDER_ID,
      key: 'shared',
    });
    expect(builtinExplicitProvider.status).toBe('found');

    // Exact lookup hits verified extension candidate with provenance + generation
    const extLookup = lookupExactSkillCandidate(result.candidates, {
      origin: 'extension',
      provider: 'org.example.finance',
      key: 'shared',
    });
    expect(extLookup.status).toBe('found');
    if (extLookup.status === 'found') {
      expect(extLookup.candidate.metadata.description).toBe('Extension copy');
      expect(extLookup.candidate.verification).toBe('verified');
      expect(extLookup.candidate.label).toBe('finance.mjs');
      expect(extLookup.candidate.registrationGeneration).toBe(7);
    }

    // Project frontmatter metadata.provider NEVER spoofs extension or project provider
    const spoofed = lookupExactSkillCandidate(result.candidates, {
      origin: 'project',
      provider: 'org.example.finance',
      key: 'shared',
    });
    expect(spoofed.status).toBe('not_found');

    const projectLookup = lookupExactSkillCandidate(result.candidates, {
      origin: 'project',
      key: 'shared',
    });
    expect(projectLookup.status).toBe('found');
    if (projectLookup.status === 'found') {
      expect(projectLookup.candidate.provider).toBeUndefined();
      expect(projectLookup.candidate.verification).toBe('local_unverified');
    }

    // Session skillDirs are tagged origin: 'session' and do NOT match origin: 'user'
    const sessionLookup = lookupExactSkillCandidate(result.candidates, {
      origin: 'session',
      key: 'session-only',
    });
    expect(sessionLookup.status).toBe('found');
    if (sessionLookup.status === 'found') {
      expect(sessionLookup.candidate.origin).toBe('session');
      expect(sessionLookup.candidate.verification).toBe('local_unverified');
    }
    expect(lookupExactSkillCandidate(result.candidates, {
      origin: 'user',
      key: 'session-only',
    }).status).toBe('not_found');
  });

  it('reports ambiguous when multiple distinct canonical paths match the same (origin, provider?, key)', async () => {
    const root = await createTempDir('kodax-skill-ambiguous-');
    tempDirs.push(root);
    const extADir = join(root, 'ext-a');
    const extBDir = join(root, 'ext-b');
    const projKodax = join(root, '.kodax', 'skills');
    const projAgents = join(root, '.agents', 'skills');

    await writeSkillFile(extADir, 'dup-ext', 'Ext A');
    await writeSkillFile(extBDir, 'dup-ext', 'Ext B');
    await writeSkillFile(projKodax, 'dup-proj', 'Native project');
    await writeSkillFile(projAgents, 'dup-proj', 'Shared project');

    const result = await discoverSkills(root, {
      projectPaths: [projKodax, projAgents],
      userPaths: [],
      pluginEntries: [
        { path: extADir, providerId: 'org.dup', extensionPath: join(root, 'a.mjs'), label: 'a.mjs', registrationGeneration: 1 },
        { path: extBDir, providerId: 'org.dup', extensionPath: join(root, 'b.mjs'), label: 'b.mjs', registrationGeneration: 2 },
      ],
      builtinPath: join(root, 'no-builtins'),
    });

    const extAmb = lookupExactSkillCandidate(result.candidates, {
      origin: 'extension',
      provider: 'org.dup',
      key: 'dup-ext',
    });
    expect(extAmb.status).toBe('ambiguous');
    if (extAmb.status === 'ambiguous') {
      expect(extAmb.candidates).toHaveLength(2);
    }

    const projAmb = lookupExactSkillCandidate(result.candidates, {
      origin: 'project',
      key: 'dup-proj',
    });
    expect(projAmb.status).toBe('ambiguous');
    // Legacy name lookup still picks .kodax over .agents
    expect(result.skills.get('dup-proj')?.description).toBe('Native project');
  });

  it('isolates explicit pluginEntries from global plugin-paths and never verifies missing/reserved providerIds', async () => {
    const root = await createTempDir('kodax-skill-isolation-');
    tempDirs.push(root);
    const globalDir = join(root, 'global-ext');
    const unverifiedDir = join(root, 'unverified-ext');
    await writeSkillFile(globalDir, 'global-skill', 'Global skill');
    await writeSkillFile(unverifiedDir, 'legacy-skill', 'Legacy skill');

    const dispose1 = registerPluginSkillPath(globalDir, {
      providerId: 'org.global',
      label: 'global.mjs',
      registrationGeneration: 1,
    });
    const dispose2 = registerPluginSkillPath(globalDir, {
      providerId: 'org.global',
      label: 'global.mjs',
      registrationGeneration: 2,
    });
    dispose1();
    // Disposing the older registration must NOT remove the newer registration of the same path
    expect(listPluginSkillPaths()).toContain(globalDir);
    expect(listPluginSkillPathEntries()).toHaveLength(1);
    expect(listPluginSkillPathEntries()[0]?.registrationGeneration).toBe(2);

    // Explicit pluginEntries: [] isolates discovery from global plugin-paths
    const isolated = await discoverSkills(root, {
      projectPaths: [],
      userPaths: [],
      pluginEntries: [],
      builtinPath: join(root, 'no-builtins'),
    });
    expect(isolated.skills.has('global-skill')).toBe(false);
    expect(isolated.candidates.filter((c) => c.origin === 'extension')).toHaveLength(0);

    // Omitting pluginEntries/pluginPaths still uses global fallback with provenance
    const fallback = await discoverSkills(root, {
      projectPaths: [],
      userPaths: [],
      builtinPath: join(root, 'no-builtins'),
    });
    expect(lookupExactSkillCandidate(fallback.candidates, {
      origin: 'extension',
      provider: 'org.global',
      key: 'global-skill',
    }).status).toBe('found');

    // Reserved or missing providerId stays local_unverified and cannot match exact extension lookup
    const degraded = await discoverSkills(root, {
      projectPaths: [],
      userPaths: [],
      pluginEntries: [{ path: unverifiedDir, providerId: BUILTIN_SKILL_PROVIDER_ID, label: 'spoof.mjs' }],
      builtinPath: join(root, 'no-builtins'),
    });
    expect(degraded.skills.get('legacy-skill')?.source).toBe('plugin');
    expect(degraded.candidates[0]?.verification).toBe('local_unverified');
    expect(degraded.candidates[0]?.provider).toBeUndefined();
    expect(lookupExactSkillCandidate(degraded.candidates, {
      origin: 'extension',
      provider: BUILTIN_SKILL_PROVIDER_ID,
      key: 'legacy-skill',
    }).status).toBe('not_found');

    dispose2();
  });
});
