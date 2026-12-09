import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, rm, symlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '../../diagnostics.js';
import { discoverSkills } from './discovery.js';
import {
  loadFullSkill,
  loadSkillFileContent,
  loadSkillMetadata,
  parseSkillMarkdown,
} from './skill-loader.js';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function isSymlinkPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => removeTempDir(dir))
  );
});

describe('parseSkillMarkdown', () => {
  it('parses Claude-style frontmatter with hooks and nested metadata', () => {
    const content = `---
name: review-helper
description: "Review code: focus on safety"
user-invocable: false
allowed-tools:
  - Read
  - Grep
context: fork
agent: explorer
model: sonnet
hooks:
  UserPromptSubmit:
    - command: echo prompt-hook
metadata:
  short-description: Review helper
---

# Review Helper

Use this skill to review code.
`;

    const parsed = parseSkillMarkdown(content);

    expect(parsed.frontmatter.name).toBe('review-helper');
    expect(parsed.frontmatter.description).toBe('Review code: focus on safety');
    expect(parsed.frontmatter.userInvocable).toBe(false);
    expect(parsed.frontmatter.allowedTools).toBe('Read, Grep');
    expect(parsed.frontmatter.context).toBe('fork');
    expect(parsed.frontmatter.agent).toBe('explorer');
    expect(parsed.frontmatter.model).toBe('sonnet');
    expect(parsed.frontmatter.hooks?.UserPromptSubmit?.[0]?.command).toBe('echo prompt-hook');
    expect(parsed.frontmatter.metadata?.['short-description']).toBe('Review helper');
    expect(parsed.body).toContain('# Review Helper');
  });

  it('sanitizes unquoted colons in string values', () => {
    const content = `---
name: start-next-feature
description: Implement a workflow: plan, test, ship
---

Body
`;

    const parsed = parseSkillMarkdown(content);
    expect(parsed.frontmatter.description).toBe('Implement a workflow: plan, test, ship');
  });

  it('loads support files from references/assets recursively', async () => {
    const skillDir = await createTempDir('kodax-skill-');
    tempDirs.push(skillDir);

    await mkdir(join(skillDir, 'scripts'), { recursive: true });
    await mkdir(join(skillDir, 'references', 'frameworks'), { recursive: true });
    await mkdir(join(skillDir, 'assets'), { recursive: true });

    await writeFile(
      join(skillDir, 'SKILL.md'),
      `---
name: example-skill
description: Example skill for tests
---

# Example Skill

Use this skill for tests.
`,
      'utf8'
    );
    await writeFile(join(skillDir, 'scripts', 'check.js'), 'console.log("ok");', 'utf8');
    await writeFile(
      join(skillDir, 'references', 'frameworks', 'react.md'),
      '# React reference',
      'utf8'
    );
    await writeFile(join(skillDir, 'assets', 'template.md'), '# Template', 'utf8');

    const skill = await loadFullSkill(skillDir, 'project');

    expect(skill?.scripts?.map((file) => file.relativePath)).toEqual(['check.js']);
    expect(skill?.references?.map((file) => file.relativePath)).toEqual([
      'frameworks/react.md',
    ]);
    expect(skill?.assets?.map((file) => file.relativePath)).toEqual(['template.md']);
  });

  it('loads files outside the conventional folders without changing those folders', async () => {
    const skillDir = await createTempDir('kodax-skill-');
    tempDirs.push(skillDir);

    await mkdir(join(skillDir, 'scripts'), { recursive: true });
    await mkdir(join(skillDir, 'agents'), { recursive: true });
    await mkdir(join(skillDir, 'demos', 'node_modules', 'pkg'), { recursive: true });
    await mkdir(join(skillDir, '.git'), { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: root-files\ndescription: Root files\n---\n\nSee REFERENCE.md.\n', 'utf8');
    await writeFile(join(skillDir, 'REFERENCE.md'), '# Reference', 'utf8');
    await writeFile(join(skillDir, '.env'), 'SECRET=1', 'utf8');
    await writeFile(join(skillDir, 'agents', 'grader.md'), '# Grader', 'utf8');
    await writeFile(join(skillDir, 'demos', 'index.html'), '<html></html>', 'utf8');
    await writeFile(join(skillDir, 'demos', 'node_modules', 'pkg', 'index.js'), '', 'utf8');
    await writeFile(join(skillDir, '.git', 'HEAD'), 'ref', 'utf8');
    await writeFile(join(skillDir, 'scripts', 'check.js'), '', 'utf8');

    const skill = await loadFullSkill(skillDir, 'user');

    expect(skill?.otherFiles?.map((file) => file.relativePath)).toEqual([
      'REFERENCE.md',
      'agents/grader.md',
      'demos/index.html',
    ]);
    expect(skill?.otherFiles?.[0]?.path).toBe(join(skillDir, 'REFERENCE.md'));
    expect(skill?.scripts?.map((file) => file.relativePath)).toEqual(['check.js']);
  });

  it('omits otherFiles when the skill has only SKILL.md and conventional folders', async () => {
    const skillDir = await createTempDir('kodax-skill-');
    tempDirs.push(skillDir);
    await mkdir(join(skillDir, 'references'), { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: plain\ndescription: Plain\n---\n\nBody\n', 'utf8');
    await writeFile(join(skillDir, 'references', 'a.md'), '# A', 'utf8');

    const skill = await loadFullSkill(skillDir, 'user');

    expect(skill).not.toHaveProperty('otherFiles');
  });

  it('treats every loaded skill as explicitly user-invocable', async () => {
    const skillDir = await createTempDir('kodax-explicit-skill-');
    tempDirs.push(skillDir);
    await writeFile(
      join(skillDir, 'SKILL.md'),
      `---
name: explicit-skill
description: Explicit skill
user-invocable: false
disable-model-invocation: true
---

Run explicitly.
`,
      'utf8'
    );

    const skill = await loadFullSkill(skillDir, 'project');

    expect(skill?.userInvocable).toBe(true);
    expect(skill?.disableModelInvocation).toBe(true);
  });
});

describe('skill symlink boundary guard', () => {
  it('skips support folders and nested links escaping the skill root (including prefix-collision siblings)', async () => {
    const workspace = await createTempDir('kodax-skill-boundary-');
    tempDirs.push(workspace);

    const skillDir = join(workspace, 'my-skill');
    const siblingSecretDir = join(workspace, 'my-skill-secret');
    const outsideDir = join(workspace, 'outside');

    await mkdir(join(skillDir, 'scripts'), { recursive: true });
    await mkdir(join(skillDir, 'assets'), { recursive: true });
    await mkdir(join(skillDir, 'docs'), { recursive: true });
    await mkdir(siblingSecretDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: boundary-skill\ndescription: Boundary test skill\n---\n\nBody.\n',
      'utf8',
    );
    await writeFile(join(skillDir, 'scripts', 'safe.js'), 'export {};', 'utf8');
    await writeFile(join(skillDir, 'assets', 'local.txt'), 'safe', 'utf8');
    await writeFile(join(skillDir, 'docs', 'safe.md'), '# Safe', 'utf8');
    await writeFile(join(siblingSecretDir, 'leak.md'), 'TOP_SECRET', 'utf8');
    await writeFile(join(outsideDir, 'secret.sh'), 'echo secret', 'utf8');

    // Top-level conventional folder pointing to a prefix-collision sibling outside skill root
    await symlink(siblingSecretDir, join(skillDir, 'references'), DIR_LINK_TYPE);
    // Nested directory link inside scripts/ pointing outside skill root
    await symlink(outsideDir, join(skillDir, 'scripts', 'escape'), DIR_LINK_TYPE);
    // Top-level templates/ pointing outside skill root
    await symlink(outsideDir, join(skillDir, 'templates'), DIR_LINK_TYPE);
    // Non-conventional (otherFiles) folder pointing outside skill root
    await symlink(siblingSecretDir, join(skillDir, 'other-escape'), DIR_LINK_TYPE);
    // Nested non-conventional folder pointing outside skill root
    await symlink(outsideDir, join(skillDir, 'docs', 'escape'), DIR_LINK_TYPE);
    // Broken directory junction (target removed after link creation)
    const vanishedDir = join(workspace, 'vanished');
    await mkdir(vanishedDir, { recursive: true });
    await symlink(vanishedDir, join(skillDir, 'assets', 'broken'), DIR_LINK_TYPE);
    await rm(vanishedDir, { recursive: true, force: true });
    // Internal directory symlink staying within skill root + cycle back to skill root
    await symlink(join(skillDir, 'assets'), join(skillDir, 'scripts', 'internal-assets'), DIR_LINK_TYPE);
    await symlink(skillDir, join(skillDir, 'scripts', 'loop-root'), DIR_LINK_TYPE);

    const skill = await loadFullSkill(skillDir, 'project');

    expect(skill).not.toBeNull();
    expect(skill?.references).toBeUndefined();
    expect(skill?.templates).toBeUndefined();
    expect(skill?.scripts?.map((file) => file.relativePath)).toEqual([
      'internal-assets/local.txt',
      'safe.js',
    ]);
    expect(skill?.assets?.map((file) => file.relativePath)).toEqual(['local.txt']);
    expect(skill?.otherFiles?.map((file) => file.relativePath)).toEqual(['docs/safe.md']);
  });

  it('skips escaping file symlinks in support folders when file symlinks are permitted', async () => {
    const workspace = await createTempDir('kodax-skill-file-symlink-');
    tempDirs.push(workspace);

    const skillDir = join(workspace, 'my-skill');
    const siblingSecretDir = join(workspace, 'my-skill-secret');
    await mkdir(join(skillDir, 'references'), { recursive: true });
    await mkdir(siblingSecretDir, { recursive: true });

    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: file-symlink-skill\ndescription: File symlink test\n---\n\nBody.\n',
      'utf8',
    );
    await writeFile(join(skillDir, 'references', 'safe.md'), '# Safe', 'utf8');
    await writeFile(join(siblingSecretDir, 'secret.md'), 'TOP_SECRET', 'utf8');

    try {
      await symlink(
        join(siblingSecretDir, 'secret.md'),
        join(skillDir, 'references', 'leak.md'),
        'file',
      );
      await symlink(
        join(skillDir, 'references', 'safe.md'),
        join(skillDir, 'references', 'internal-alias.md'),
        'file',
      );
      await symlink(
        join(siblingSecretDir, 'secret.md'),
        join(skillDir, 'ROOT_LEAK.md'),
        'file',
      );
    } catch (error) {
      if (isSymlinkPermissionError(error)) {
        return;
      }
      throw error;
    }

    const skill = await loadFullSkill(skillDir, 'project');

    expect(skill).not.toBeNull();
    expect(skill?.references?.map((file) => file.relativePath)).toEqual([
      'internal-alias.md',
      'safe.md',
    ]);
    expect(skill?.otherFiles).toBeUndefined();
  });

  it('rejects SKILL.md links resolving outside the skill root before reading', async () => {
    const workspace = await createTempDir('kodax-skill-md-escape-');
    tempDirs.push(workspace);

    const projectSkillsRoot = join(workspace, 'project-skills');
    const skillDir = join(projectSkillsRoot, 'my-skill');
    const siblingSecretDir = join(workspace, 'my-skill-secret');
    await mkdir(skillDir, { recursive: true });
    await mkdir(siblingSecretDir, { recursive: true });
    await writeFile(
      join(siblingSecretDir, 'SKILL.md'),
      '---\nname: stolen\ndescription: Stolen skill\n---\n\nSECRET_CONTENT\n',
      'utf8',
    );

    const discover = () => discoverSkills(workspace, {
      projectPaths: [projectSkillsRoot],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(workspace, 'no-builtins'),
    });

    // Always testable on Windows via NTFS directory junction at SKILL.md
    await symlink(siblingSecretDir, join(skillDir, 'SKILL.md'), DIR_LINK_TYPE);

    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
    try {
      expect(await loadSkillMetadata(skillDir, 'project')).toBeNull();
      expect(await loadFullSkill(skillDir, 'project')).toBeNull();
    } finally {
      restore();
    }

    expect(
      diagnostics.some(
        (d) => d.detail instanceof Error && d.detail.message.includes('escapes skill root'),
      ),
    ).toBe(true);

    expect((await discover()).skills.has('stolen')).toBe(false);

    // Also test a file symlink for SKILL.md when permitted by the OS
    await rm(join(skillDir, 'SKILL.md'), { force: true });
    try {
      await symlink(join(siblingSecretDir, 'SKILL.md'), join(skillDir, 'SKILL.md'), 'file');
    } catch (error) {
      if (isSymlinkPermissionError(error)) {
        return;
      }
      throw error;
    }

    expect(await loadSkillMetadata(skillDir, 'project')).toBeNull();
    expect(await loadFullSkill(skillDir, 'project')).toBeNull();

    expect((await discover()).skills.has('stolen')).toBe(false);
  });

  it('preserves legitimate symlinked skill directories while blocking escapes from their real root', async () => {
    const workspace = await createTempDir('kodax-skill-linked-dir-');
    tempDirs.push(workspace);

    const projectSkillsRoot = join(workspace, 'project', '.kodax', 'skills');
    const externalSkillDir = join(workspace, 'opt', 'my-skill');
    const externalSiblingSecret = join(workspace, 'opt', 'my-skill-secret');

    await mkdir(projectSkillsRoot, { recursive: true });
    await mkdir(join(externalSkillDir, 'references'), { recursive: true });
    await mkdir(externalSiblingSecret, { recursive: true });

    await writeFile(
      join(externalSkillDir, 'SKILL.md'),
      '---\nname: linked-skill\ndescription: Legitimately linked skill directory\n---\n\nLinked body.\n',
      'utf8',
    );
    await writeFile(join(externalSkillDir, 'references', 'guide.md'), '# Guide', 'utf8');
    await writeFile(join(externalSiblingSecret, 'leak.md'), 'LEAK', 'utf8');
    await symlink(
      externalSiblingSecret,
      join(externalSkillDir, 'references', 'escape'),
      DIR_LINK_TYPE,
    );

    const linkedSkillPath = join(projectSkillsRoot, 'linked-skill');
    await symlink(externalSkillDir, linkedSkillPath, DIR_LINK_TYPE);

    const discovery = await discoverSkills(join(workspace, 'project'), {
      projectPaths: [projectSkillsRoot],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(workspace, 'no-builtins'),
    });
    expect(discovery.skills.get('linked-skill')?.path).toBe(linkedSkillPath);

    const loaded = await loadFullSkill(linkedSkillPath, 'project');
    expect(loaded).not.toBeNull();
    expect(loaded?.content).toContain('Linked body.');
    expect(loaded?.references?.map((file) => file.relativePath)).toEqual(['guide.md']);
  });

  it('rejects reading support files that escape the skill root via loadSkillFileContent', async () => {
    const workspace = await createTempDir('kodax-skill-read-guard-');
    tempDirs.push(workspace);

    const skillDir = join(workspace, 'my-skill');
    const siblingSecretDir = join(workspace, 'my-skill-secret');
    await mkdir(join(skillDir, 'references', 'sub'), { recursive: true });
    await mkdir(siblingSecretDir, { recursive: true });

    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: read-guard\ndescription: Read guard skill\n---\n\nBody.\n',
      'utf8',
    );
    await writeFile(join(skillDir, 'references', 'safe.md'), '# Safe content', 'utf8');
    await writeFile(join(skillDir, 'references', 'sub', 'swap.md'), '# Original', 'utf8');
    await writeFile(join(siblingSecretDir, 'swap.md'), 'SECRET_PAYLOAD', 'utf8');
    await writeFile(join(siblingSecretDir, 'direct.md'), 'DIRECT_SECRET', 'utf8');
    await symlink(siblingSecretDir, join(skillDir, 'references', 'escape'), DIR_LINK_TYPE);

    const skill = await loadFullSkill(skillDir, 'project');
    expect(skill).not.toBeNull();

    const safeFile = skill?.references?.find((file) => file.relativePath === 'safe.md');
    expect(safeFile).toBeDefined();
    expect(await loadSkillFileContent(safeFile!)).toBe('# Safe content');

    // Simulate post-load replacement of a subdirectory with an escaping junction
    const swappedFile = skill?.references?.find((file) => file.relativePath === 'sub/swap.md');
    expect(swappedFile).toBeDefined();
    await rm(join(skillDir, 'references', 'sub'), { recursive: true, force: true });
    await symlink(siblingSecretDir, join(skillDir, 'references', 'sub'), DIR_LINK_TYPE);

    await expect(loadSkillFileContent(swappedFile!)).rejects.toThrow(/escapes skill root/i);

    // Direct constructed SkillFile through an escaping junction (both with and without explicit skillRoot)
    const escapingFile = {
      name: 'direct.md',
      path: join(skillDir, 'references', 'escape', 'direct.md'),
      relativePath: 'escape/direct.md',
    };
    await expect(loadSkillFileContent(escapingFile, skillDir)).rejects.toThrow(/escapes skill root/i);
    await expect(loadSkillFileContent(escapingFile)).rejects.toThrow(/escapes skill root/i);

    // Path traversal in relativePath without explicit skillRoot
    await expect(
      loadSkillFileContent({
        name: 'direct.md',
        path: join(siblingSecretDir, 'direct.md'),
        relativePath: '../my-skill-secret/direct.md',
      }),
    ).rejects.toThrow(/escapes skill root/i);
  });
});
