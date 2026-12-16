import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadFullSkill } from './skill-loader.js';
import { computeSkillRevision, hashLengthPrefixedParts } from './skill-revision.js';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const tempDirs: string[] = [];

function isSymlinkPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function writeFixtureSkill(root: string, name = 'finance-check'): Promise<string> {
  const skillDir = join(root, name);
  await mkdir(join(skillDir, 'scripts'), { recursive: true });
  await mkdir(join(skillDir, 'references'), { recursive: true });
  await mkdir(join(skillDir, 'assets'), { recursive: true });
  await mkdir(join(skillDir, 'templates'), { recursive: true });
  await mkdir(join(skillDir, 'resources'), { recursive: true });
  await writeFile(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Check expenses\n---\n\nRun check.\n`,
    'utf8',
  );
  await writeFile(join(skillDir, 'scripts', 'run.mjs'), 'console.log("v1");\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'policy.md'), '# Policy\n', 'utf8');
  await writeFile(join(skillDir, 'assets', 'schema.json'), '{"v":1}\n', 'utf8');
  await writeFile(join(skillDir, 'templates', 'report.txt'), 'template\n', 'utf8');
  await writeFile(join(skillDir, 'resources', 'data.csv'), 'a,b\n', 'utf8');
  return skillDir;
}

describe('computeSkillRevision', () => {
  it('computes an unambiguous length-prefixed sha256 revision matching the v1 specification', async () => {
    const root = await createTempDir('kodax-skill-rev-');
    tempDirs.push(root);
    const skillDir = await writeFixtureSkill(root);
    const skill = await loadFullSkill(skillDir, 'plugin');
    expect(skill).not.toBeNull();

    const revision = await computeSkillRevision(skill!, {
      origin: 'extension',
      providerId: 'org.example.finance',
      key: 'finance-check',
    });

    expect(revision).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Independent specification oracle: length-prefixed chunks in canonical order
    const expectedHash = createHash('sha256');
    const feed = (chunk: string | Buffer) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      expectedHash.update(`${bytes.byteLength}:`);
      expectedHash.update(bytes);
    };
    feed('version=1');
    feed('extension');
    feed('org.example.finance');
    feed('finance-check');
    feed('---\nname: finance-check\ndescription: Check expenses\n---\n\nRun check.\n');
    feed('assets/schema.json');
    feed('{"v":1}\n');
    feed('references/policy.md');
    feed('Policy\n'.length ? '# Policy\n' : '');
    feed('resources/data.csv');
    feed('a,b\n');
    feed('scripts/run.mjs');
    feed('console.log("v1");\n');
    feed('templates/report.txt');
    feed('template\n');

    expect(revision).toBe(`sha256:${expectedHash.digest('hex')}`);
  });

  it('prevents concatenation collisions via length-prefixed chunk encoding', () => {
    expect(hashLengthPrefixedParts(['ab', 'c'])).not.toBe(hashLengthPrefixedParts(['a', 'bc']));
    expect(hashLengthPrefixedParts(['scripts/a', 'bc'])).not.toBe(
      hashLengthPrefixedParts(['scripts/ab', 'c']),
    );
    expect(hashLengthPrefixedParts(['1:b', ''])).not.toBe(hashLengthPrefixedParts(['', 'b']));
  });

  it('changes revision when SKILL.md, bundled support files, or identity metadata change, while ignoring otherFiles', async () => {
    const root = await createTempDir('kodax-skill-rev-drift-');
    tempDirs.push(root);
    const skillDir = await writeFixtureSkill(root);
    const skill1 = await loadFullSkill(skillDir, 'user');
    const rev1 = await computeSkillRevision(skill1!, { origin: 'user', key: 'finance-check' });

    // Adding an extra file outside the 5 bundled folders does not change revision
    await writeFile(join(skillDir, 'NOTES.md'), 'extra note\n', 'utf8');
    const skillWithOther = await loadFullSkill(skillDir, 'user');
    expect(skillWithOther?.otherFiles?.length).toBeGreaterThan(0);
    const revWithOther = await computeSkillRevision(skillWithOther!, { origin: 'user', key: 'finance-check' });
    expect(revWithOther).toBe(rev1);

    // Changing origin or providerId changes revision
    const revProject = await computeSkillRevision(skill1!, { origin: 'project', key: 'finance-check' });
    expect(revProject).not.toBe(rev1);

    // Modifying a bundled script changes revision
    await writeFile(join(skillDir, 'scripts', 'run.mjs'), 'console.log("v2");\n', 'utf8');
    const skillAfterScriptEdit = await loadFullSkill(skillDir, 'user');
    const revAfterScriptEdit = await computeSkillRevision(skillAfterScriptEdit!, { origin: 'user', key: 'finance-check' });
    expect(revAfterScriptEdit).not.toBe(rev1);

    // Modifying SKILL.md frontmatter/bytes changes revision
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: finance-check\ndescription: Check expenses updated\n---\n\nRun check.\n',
      'utf8',
    );
    const skillAfterMdEdit = await loadFullSkill(skillDir, 'user');
    const revAfterMdEdit = await computeSkillRevision(skillAfterMdEdit!, { origin: 'user', key: 'finance-check' });
    expect(revAfterMdEdit).not.toBe(revAfterScriptEdit);
  });

  it('enforces skill root boundary and excludes escaping support files', async () => {
    const root = await createTempDir('kodax-skill-rev-boundary-');
    tempDirs.push(root);
    const skillDir = await writeFixtureSkill(root);
    const outsideFile = join(root, 'secret.txt');
    await writeFile(outsideFile, 'top-secret', 'utf8');

    const skill = await loadFullSkill(skillDir, 'project');
    expect(skill).not.toBeNull();
    const baseRev = await computeSkillRevision(skill!, { origin: 'project', key: 'finance-check' });

    // Manually inject an escaping support file into the Skill object; enforceSkillBoundary must drop it.
    const tamperedSkill = {
      ...skill!,
      scripts: [
        ...(skill!.scripts ?? []),
        { name: 'secret.txt', path: outsideFile, relativePath: 'secret.txt' },
      ],
    };
    const boundedRev = await computeSkillRevision(tamperedSkill, { origin: 'project', key: 'finance-check' });
    expect(boundedRev).toBe(baseRev);

    // Escaping SKILL.md must fail closed.
    await expect(
      computeSkillRevision({ ...skill!, skillFilePath: outsideFile }, { origin: 'project', key: 'finance-check' }),
    ).rejects.toThrow(/escapes skill root/i);

    // Symlinked escaping file (skip only if OS denies symlink creation)
    const linkPath = join(skillDir, 'scripts', 'escape.mjs');
    try {
      await symlink(outsideFile, linkPath);
    } catch (error) {
      if (isSymlinkPermissionError(error)) return;
      throw error;
    }
    const reloaded = await loadFullSkill(skillDir, 'project');
    const linkedRev = await computeSkillRevision(reloaded!, { origin: 'project', key: 'finance-check' });
    expect(linkedRev).toBe(baseRev);
  });

  it('hashes the exact SKILL.md bytes loaded by loadFullSkill even if SKILL.md mutates A -> B -> A on disk before computeSkillRevision', async () => {
    const root = await createTempDir('kodax-skill-rev-toctou-');
    tempDirs.push(root);
    const skillDir = await writeFixtureSkill(root);
    const skillFile = join(skillDir, 'SKILL.md');
    const contentA = '---\nname: finance-check\ndescription: Version A\n---\n\nRun A.\n';
    const contentB = '---\nname: finance-check\ndescription: Version B\n---\n\nRun B.\n';

    await writeFile(skillFile, contentA, 'utf8');
    const skillA = await loadFullSkill(skillDir, 'project');
    const revA = await computeSkillRevision(skillA!, { origin: 'project', key: 'finance-check' });

    await writeFile(skillFile, contentB, 'utf8');
    const skillB = await loadFullSkill(skillDir, 'project');
    const expectedRevB = await computeSkillRevision(skillB!, { origin: 'project', key: 'finance-check' });
    expect(expectedRevB).not.toBe(revA);

    // Simulate A -> B -> A swap on disk after loadFullSkill(B) and before computeSkillRevision(skillB)
    await writeFile(skillFile, contentA, 'utf8');
    const revBWhenDiskRevertedToA = await computeSkillRevision(skillB!, {
      origin: 'project',
      key: 'finance-check',
    });
    expect(revBWhenDiskRevertedToA).toBe(expectedRevB);
    expect(revBWhenDiskRevertedToA).not.toBe(revA);
  });
});
