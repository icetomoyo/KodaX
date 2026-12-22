import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addKodaXDiagnosticSink, type KodaXDiagnostic } from '../../diagnostics.js';
import { SkillRegistry } from './skill-registry.js';

const tempDirs: string[] = [];

async function writeSkill(root: string, bucket: string, name: string, body: string): Promise<string> {
  const dir = join(root, bucket, name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(file, `---\nname: ${name}\ndescription: ${name} desc\n---\n\n${body}\n`, 'utf8');
  return file;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('SkillRegistry immutable discovery cache', () => {
  it('reuses cached discovery across new SkillRegistry instances and stops repeating skill_shadowed diagnostics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kodax-skill-cache-shadow-'));
    tempDirs.push(root);
    await writeSkill(root, 'project', 'dup-skill', 'Project winner');
    await writeSkill(root, 'user', 'dup-skill', 'User shadowed');

    const paths = {
      projectPaths: [join(root, 'project')],
      userPaths: [join(root, 'user')],
      pluginEntries: [] as const,
      builtinPath: join(root, 'no-builtins'),
    };

    const diagnostics: KodaXDiagnostic[] = [];
    const unsubscribe = addKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      const first = new SkillRegistry(root, paths);
      await first.discover();
      expect(first.has('dup-skill')).toBe(true);
      const firstShadows = diagnostics.filter((d) => (d.detail as { code?: string } | undefined)?.code === 'skill_shadowed');
      expect(firstShadows).toHaveLength(1);

      // Subsequent runs create fresh SkillRegistry instances — must hit cache and not re-emit skill_shadowed
      for (let i = 0; i < 5; i += 1) {
        const next = new SkillRegistry(root, paths);
        await next.discover();
        expect(next.has('dup-skill')).toBe(true);
      }

      const totalShadows = diagnostics.filter((d) => (d.detail as { code?: string } | undefined)?.code === 'skill_shadowed');
      expect(totalShadows).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it('keeps concurrent SkillRegistry instances isolated while picking up file additions, edits, and deletions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kodax-skill-cache-iso-'));
    tempDirs.push(root);
    await writeSkill(root, 'project', 'alpha', 'Version 1');
    const paths = {
      projectPaths: [join(root, 'project')],
      userPaths: [] as string[],
      pluginEntries: [] as const,
      builtinPath: join(root, 'no-builtins'),
    };

    const inFlightRunRegistry = new SkillRegistry(root, paths);
    await inFlightRunRegistry.discover();
    const loadedV1 = await inFlightRunRegistry.loadFull('alpha');
    expect(loadedV1.content).toContain('Version 1');

    // Add a new skill and edit alpha — next run must see changes while in-flight run keeps its loaded body
    await writeSkill(root, 'project', 'alpha', 'Version 2 longer body');
    await writeSkill(root, 'project', 'beta', 'Beta body');

    const nextRunRegistry = new SkillRegistry(root, paths);
    await nextRunRegistry.discover();
    expect(nextRunRegistry.has('beta')).toBe(true);
    expect((await nextRunRegistry.loadFull('alpha')).content).toContain('Version 2 longer body');

    // In-flight run's registry was NOT cleared or mutated by the new run's discovery
    expect(inFlightRunRegistry.has('beta')).toBe(false);
    expect(await inFlightRunRegistry.loadFull('alpha')).toBe(loadedV1);

    // Deleting beta must invalidate cache immediately
    await unlink(join(root, 'project', 'beta', 'SKILL.md'));
    const afterDeleteRegistry = new SkillRegistry(root, paths);
    await afterDeleteRegistry.discover();
    expect(afterDeleteRegistry.has('beta')).toBe(false);
  });
});
