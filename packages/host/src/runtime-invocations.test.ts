import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPluginSkillPaths, registerPluginSkillPath } from '@kodax-ai/agent';
import { createExtensionRuntime } from '@kodax-ai/coding';
import { discoverSessionSkills } from './runtime-invocations.js';

describe('discoverSessionSkills (FEATURE_344 S01)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'kodax-host-skills-'));
  });

  afterEach(async () => {
    clearPluginSkillPaths();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function writeSkill(root: string, name: string, description: string): Promise<void> {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n\n${description}\n`,
      'utf8',
    );
  }

  it('tags session skillDirs with origin: session and threads Host-isolated extension registrations', async () => {
    const projectRoot = path.join(tempDir, 'project');
    const configHome = path.join(tempDir, 'config-home');
    const sessionSkillDir = path.join(tempDir, 'session-skills');
    const extHostSkillDir = path.join(tempDir, 'host-ext-skills');
    const globalOtherSkillDir = path.join(tempDir, 'global-other-skills');

    await mkdir(projectRoot, { recursive: true });
    await mkdir(configHome, { recursive: true });
    await writeSkill(sessionSkillDir, 'session-helper', 'Session helper skill');
    await writeSkill(extHostSkillDir, 'expense-query', 'Host extension skill');
    await writeSkill(globalOtherSkillDir, 'other-host-skill', 'Other host global skill');

    // Simulate another Host's global plugin-path registration in the same process
    const disposeGlobal = registerPluginSkillPath(globalOtherSkillDir, {
      providerId: 'org.other.host',
      label: 'other.mjs',
      registrationGeneration: 99,
    });

    const extPath = path.join(tempDir, 'finance.mjs');
    await writeFile(
      extPath,
      `export const id = 'org.example.finance';
      export default function(api) {
        api.registerSkillPath(${JSON.stringify(extHostSkillDir)});
      }`,
      'utf8',
    );

    const runtime = createExtensionRuntime();
    try {
      await runtime.loadExtension(extPath, { loadSource: 'config' });

      const isolatedRegistry = await discoverSessionSkills(
        projectRoot,
        configHome,
        [sessionSkillDir],
        runtime.listSkillPathRegistrations(),
      );

      // Session skillDir is tagged with origin: 'session' (and remains reachable by legacy name)
      expect(isolatedRegistry.get('session-helper')?.source).toBe('user');
      const sessionExact = isolatedRegistry.findExact({ origin: 'session', key: 'session-helper' });
      expect(sessionExact.status).toBe('found');
      if (sessionExact.status === 'found') {
        expect(sessionExact.candidate.origin).toBe('session');
        expect(sessionExact.candidate.verification).toBe('local_unverified');
      }
      expect(isolatedRegistry.findExact({ origin: 'user', key: 'session-helper' }).status).toBe('not_found');

      // Host-owned extension skill is verified with registrationGeneration
      const extExact = isolatedRegistry.findExact({
        origin: 'extension',
        provider: 'org.example.finance',
        key: 'expense-query',
      });
      expect(extExact.status).toBe('found');
      if (extExact.status === 'found') {
        expect(extExact.candidate.verification).toBe('verified');
        expect(extExact.candidate.registrationGeneration).toBeGreaterThan(0);
        expect(extExact.candidate.label).toBe('finance.mjs');
      }

      // Host isolation: global registration from another Host does NOT leak in
      expect(isolatedRegistry.has('other-host-skill')).toBe(false);
      expect(isolatedRegistry.findExact({
        origin: 'extension',
        provider: 'org.other.host',
        key: 'other-host-skill',
      }).status).toBe('not_found');

      // Backward-compatible fallback when pluginEntries is omitted still discovers global plugin paths
      const fallbackRegistry = await discoverSessionSkills(projectRoot, configHome, []);
      expect(fallbackRegistry.has('other-host-skill')).toBe(true);
    } finally {
      disposeGlobal();
      await runtime.dispose();
    }
  });
});
