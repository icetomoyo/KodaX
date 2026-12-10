import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '../diagnostics.js';
import { importApprovedLearnedSkills } from './learned-skill-driver.js';
import { createHash } from 'node:crypto';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function configHomeFixture(): Promise<string> {
  const configHome = await mkdtemp(join(tmpdir(), 'kodax-learned-import-'));
  roots.push(configHome);
  return configHome;
}

async function projectRecord(
  configHome: string,
  projectId: string,
  step: string,
  approve: boolean,
) {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const scope = { configHomeHash: hash(configHome), tenantHash: hash('tenant-a'), projectHash: hash(projectId) };
  const projectRoot = join(configHome, 'learned', 'projects', scope.tenantHash, scope.projectHash);
  const slug = approve ? 'verify-release' : 'draft-release';
  const content = '# Verify release\n' + step;
  const record = {
    schemaVersion: 2, capabilityId: slug, displayName: slug, slug, carrier: 'skill',
    lifecycle: approve ? 'active_learned' : 'ready', revision: 1, scope,
    createdAt: '2026-11-01', updatedAt: '2026-11-01', source: { kind: 'skill_learning_loop' },
    provenance: { jobId: 'job', inputHash: hash(step), decisionId: 'decision', actionId: 'action' },
    canary: { maxInvocations: 3, invocationCount: 0, verifiedSuccesses: 0, credibleNegatives: 0, invocations: [] },
    artifact: { kind: 'skill_markdown', relativePath: 'skills/' + slug + '/SKILL.md',
      fingerprint: hash(content), contentRevision: 1 },
  };
  await mkdir(join(projectRoot, 'skills', slug), { recursive: true });
  await writeFile(join(projectRoot, record.artifact.relativePath), content);
  await mkdir(join(projectRoot, 'capabilities'));
  const recordFile = join(projectRoot, 'capabilities', slug + '.json');
  await writeFile(recordFile, JSON.stringify(record));
  return { projectRoot, recordFile, record };
}

async function collectDiagnostics(run: () => Promise<void>): Promise<KodaXDiagnostic[]> {
  const diagnostics: KodaXDiagnostic[] = [];
  const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
  try {
    await run();
  } finally {
    restore();
  }
  return diagnostics;
}

describe('importApprovedLearnedSkills', () => {
  it('copies approved Skills once, never overwrites a user Skill and leaves learned records alone', async () => {
    const configHome = await configHomeFixture();
    const first = await projectRecord(configHome, 'project-a', 'Run the release test suite.', true);
    await projectRecord(configHome, 'project-b', 'Run only the smoke tests.', true);
    await projectRecord(configHome, 'project-c', 'Not approved yet.', false);
    const skillsRoot = join(configHome, 'skills');

    const diagnostics = await collectDiagnostics(() => importApprovedLearnedSkills(configHome));

    const copied = await readFile(join(skillsRoot, 'verify-release', 'SKILL.md'), 'utf8');
    expect(copied.includes('Run the release test suite.') !== copied.includes('Run only the smoke tests.')).toBe(true);
    expect((await readdir(skillsRoot)).sort()).toEqual(['.learned-skills-imported.json', 'verify-release']);
    expect(diagnostics.filter((item) => item.level === 'warn')).toHaveLength(1);
    expect(JSON.parse(await readFile(first.recordFile, 'utf8'))).toEqual(first.record);

    await rm(join(skillsRoot, 'verify-release'), { recursive: true, force: true });
    await importApprovedLearnedSkills(configHome);
    await expect(access(join(skillsRoot, 'verify-release'))).rejects.toThrow();
  });

  it('skips a learned artifact whose content no longer matches its fingerprint', async () => {
    const configHome = await configHomeFixture();
    const { projectRoot, record } = await projectRecord(configHome, 'project-a', 'Run the release test suite.', true);
    await writeFile(join(projectRoot, ...record.artifact.relativePath.split('/')), 'tampered learned Skill', 'utf8');

    const diagnostics = await collectDiagnostics(() => importApprovedLearnedSkills(configHome));

    await expect(access(join(configHome, 'skills', record.slug, 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(diagnostics.filter((item) => item.level === 'warn')).toHaveLength(1);
  });

  it('never writes through a user Skill directory that is a symlink or junction', async () => {
    const configHome = await configHomeFixture();
    const { record } = await projectRecord(configHome, 'project-a', 'Run the release test suite.', true);
    const outsideDir = join(configHome, 'outside-formal-skill');
    await mkdir(join(configHome, 'skills'), { recursive: true });
    await mkdir(outsideDir);
    await symlink(outsideDir, join(configHome, 'skills', record.slug), process.platform === 'win32' ? 'junction' : 'dir');

    const diagnostics = await collectDiagnostics(() => importApprovedLearnedSkills(configHome));

    await expect(access(join(outsideDir, 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(diagnostics.filter((item) => item.level === 'warn')).toHaveLength(1);
  });
});
