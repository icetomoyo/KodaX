import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, symlink, unlink, writeFile } from "fs/promises";
import { join } from "path";
import { createHash } from 'node:crypto';
import { formatSkillsSystemPrompt, SKILL_CATALOG_INSTRUCTIONS, SkillRegistry } from "./skill-registry.js";
import { SKILL_CATALOG_INSTRUCTIONS as publicCatalogInstructions } from './index.js';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '../../diagnostics.js';
import { createTempDir, removeTempDir } from "./test-utils/temp-dir.js";

const tempDirs: string[] = [];
const io = vi.hoisted(() => ({ afterRead: undefined as ((file: string) => Promise<void>) | undefined }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, readFile: async (...args: Parameters<typeof actual.readFile>) => {
    const data = await actual.readFile(...args);
    await io.afterRead?.(String(args[0]));
    return data;
  } };
});

afterEach(async () => {
  io.afterRead = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function writeSkill(
  rootDir: string,
  sourceDir: string,
  name: string,
  description: string,
  frontmatter = ""
): Promise<void> {
  const skillDir = join(rootDir, sourceDir, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---
name: ${name}
description: ${description}
${frontmatter}
---

# ${name}

${description}
`,
    "utf8"
  );
}

describe("SkillRegistry", () => {
  it('exposes the canonical catalog instructions without changing default SDK bytes or visibility', () => {
    const skill = { name: 'fixture', description: 'Match fixture tasks.', userInvocable: true,
      argumentHint: '[target]', path: '/fixture/SKILL.md', source: 'builtin' as const, disableModelInvocation: false };
    const formatted = formatSkillsSystemPrompt([skill, { ...skill, name: 'explicit-only', disableModelInvocation: true }]);
    expect(typeof SKILL_CATALOG_INSTRUCTIONS).toBe('string');
    expect(publicCatalogInstructions).toBe(SKILL_CATALOG_INSTRUCTIONS);
    expect(formatted.startsWith(SKILL_CATALOG_INSTRUCTIONS)).toBe(true);
    expect(createHash('sha256').update(formatted).digest('hex')).toBe('1c0563aa0bc356af569397187216e776d73d913e6632c4ff5616fa2b264b5086');
    expect(formatted).toContain('- fixture: [target] Match fixture tasks.');
    expect(formatted).not.toContain('explicit-only');
    expect(formatSkillsSystemPrompt([])).toBe('');
    expect(formatSkillsSystemPrompt([{ ...skill, disableModelInvocation: true }])).toBe('');
  });

  it('discovers project .agents Skills while retaining .kodax precedence', async () => {
    const root = await createTempDir('kodax-skill-compatible-');
    tempDirs.push(root);
    await writeSkill(root, '.agents/skills', 'shared-only', 'Shared project Skill');
    await writeSkill(root, '.agents/skills', 'overridden', 'Shared fallback');
    await writeSkill(root, '.kodax/skills', 'overridden', 'Native project winner');
    const registry = new SkillRegistry(root, { userPaths: [], pluginPaths: [], builtinPath: join(root, 'none') });
    await registry.discover();
    expect(registry.get('shared-only')?.source).toBe('project');
    expect((await registry.loadFull('overridden')).content).toContain('Native project winner');
  });
  it('finds nested Skills without scanning support trees or following directory cycles', async () => {
    const root = await createTempDir('kodax-skill-nested-');
    tempDirs.push(root);
    await writeSkill(root, 'project/group/subgroup', 'nested', 'Nested Skill');
    await writeSkill(root, 'project', 'parent', 'Parent Skill');
    await writeSkill(root, 'project/parent/support', 'private', 'Support content is not a separate Skill');
    await writeSkill(root, 'project/.hidden', 'hidden', 'Hidden content');
    await writeSkill(root, 'project/node_modules', 'dependency', 'Dependency content');
    await symlink(join(root, 'project'), join(root, 'project/group/back'), process.platform === 'win32' ? 'junction' : 'dir');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [], pluginPaths: [], builtinPath: join(root, 'none') });
    await registry.discover();
    expect(registry.list().map(skill => skill.name)).toEqual(['nested', 'parent']);
    expect(registry.discoveryIncomplete).toBe(false);
  });
  it('reports shadowed Skill paths without treating precedence as incomplete discovery', async () => {
    const root = await createTempDir('kodax-skill-shadowed-');
    tempDirs.push(root);
    await writeSkill(root, 'project', 'same-name', 'Project winner');
    await writeSkill(root, 'user', 'same-name', 'User fallback');
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink(diagnostic => diagnostics.push(diagnostic));
    try {
      const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
        userPaths: [join(root, 'user')], pluginPaths: [], builtinPath: join(root, 'none') });
      await registry.discover();
      expect(registry.discoveryIncomplete).toBe(false);
      expect((await registry.loadFull('same-name')).description).toBe('Project winner');
      expect(diagnostics).toContainEqual(expect.objectContaining({ source: 'agent:skills', level: 'warn',
        detail: { code: 'skill_shadowed', name: 'same-name',
          selectedPath: join(root, 'project/same-name/SKILL.md'),
          shadowedPath: join(root, 'user/same-name/SKILL.md') } }));
    } finally { restore(); }
  });
  it('bounds a large model catalog and reports omissions without disabling explicit invocation', async () => {
    const root = await createTempDir('kodax-skill-catalog-');
    tempDirs.push(root);
    for (let index = 0; index < 40; index++) {
      await writeSkill(root, 'project', `skill-${String(index).padStart(2, '0')}`,
        `Inspect case ${index}: ${'详细说明😀'.repeat(180)}`);
    }
    await writeSkill(root, 'project', 'explicit-only', 'Private trigger', 'disable-model-invocation: true');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [], pluginPaths: [], builtinPath: join(root, 'none') });
    await registry.discover();
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink(diagnostic => diagnostics.push(diagnostic));
    let snippet: string;
    try { snippet = registry.getSystemPromptSnippet(); }
    finally { restore(); }
    expect(snippet.length).toBeLessThanOrEqual(8_000);
    expect(snippet).toContain('- skill-00: Inspect case 0:');
    expect(snippet).toMatch(/\d+ Skills not listed/);
    expect(snippet).toContain('do not guess unlisted names');
    expect(snippet).not.toContain('remains available');
    expect(snippet).not.toContain('explicit-only');
    expect(snippet).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    const included = snippet.split('\n').filter(line => line.startsWith('- skill-')).length;
    expect(diagnostics).toContainEqual(expect.objectContaining({ detail: expect.objectContaining({
      code: 'skill_catalog_shortened', total: 40, included, omitted: 40 - included,
    }) }));
    expect(registry.size).toBe(41);
    const invocation = await registry.invoke('skill-39', '', { workingDirectory: root, projectRoot: root });
    expect(invocation.success).toBe(true);
    expect(invocation.content).toContain('Inspect case 39:');
  });

  it('renders catalog metadata on one line without letting a long hint consume the catalog', () => {
    const snippet = formatSkillsSystemPrompt([{ name: 'inspect', description: 'Inspect\nsource\tfiles',
      argumentHint: 'arg '.repeat(5_000), path: '/skills/inspect', source: 'project',
      userInvocable: true, disableModelInvocation: false }]);
    expect(snippet.length).toBeLessThanOrEqual(8_000);
    expect(snippet).toContain('Inspect source files');
    expect(snippet).toContain('- inspect:');
  });
  it('does not republish an in-flight body from an older discovery', async () => {
    const root = await createTempDir('kodax-skill-concurrent-');
    tempDirs.push(root);
    await writeSkill(root, 'user', 'refreshable', 'Old body');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [join(root, 'user')], pluginPaths: [], builtinPath: join(root, 'builtin') });
    await registry.discover();
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    io.afterRead = async file => {
      if (file !== join(root, 'user', 'refreshable', 'SKILL.md')) return;
      io.afterRead = undefined;
      entered();
      await blocked;
    };
    const pending = registry.loadFull('refreshable');
    try {
      await reading;
      await writeSkill(root, 'project', 'refreshable', 'New body', 'disable-model-invocation: true');
      await registry.discover();
    } finally { release(); }
    const loaded = await pending;
    expect(loaded.source).toBe('project');
    expect(loaded.disableModelInvocation).toBe(true);
    expect((await registry.loadFull('refreshable')).content).toContain('New body');
  });
  it('rediscovery replaces cached bodies, invocation flags and source precedence', async () => {
    const root = await createTempDir('kodax-skill-rediscover-');
    tempDirs.push(root);
    await writeSkill(root, 'user', 'refreshable', 'Old body');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [join(root, 'user')], pluginPaths: [], builtinPath: join(root, 'builtin') });
    await registry.discover();
    expect((await registry.loadFull('refreshable')).content).toContain('Old body');
    await writeSkill(root, 'project', 'refreshable', 'New body', 'disable-model-invocation: true');
    await registry.discover();
    const current = await registry.loadFull('refreshable');
    expect(current.content).toContain('New body');
    expect(current.source).toBe('project');
    expect(current.disableModelInvocation).toBe(true);
    await unlink(join(root, 'project', 'refreshable', 'SKILL.md'));
    await unlink(join(root, 'user', 'refreshable', 'SKILL.md'));
    await registry.discover();
    await expect(registry.loadFull('refreshable')).rejects.toThrow('Skill not found');
  });
  it('retains incomplete discovery without losing valid Skills and clears it after source repair', async () => {
    const root = await createTempDir('kodax-skill-discovery-failure-');
    tempDirs.push(root);
    const unavailable = join(root, 'configured-source');
    await writeFile(unavailable, 'not a directory');
    await writeSkill(root, 'valid', 'available-skill', 'A valid Skill');
    const registry = new SkillRegistry(root, { projectPaths: [unavailable, join(root, 'valid')],
      userPaths: [], pluginPaths: [], builtinPath: join(root, 'absent-builtins') });
    await registry.discover();
    expect(registry.discoveryIncomplete).toBe(true);
    expect(registry.has('available-skill')).toBe(true);
    await expect(registry.loadFull('available-skill')).resolves.toMatchObject({ name: 'available-skill' });
    await unlink(unavailable);
    await mkdir(unavailable);
    await registry.discover();
    expect(registry.discoveryIncomplete).toBe(false);
    expect(registry.has('available-skill')).toBe(true);
  });

  it("discovers skills, exposes read-only list accessors, and caches full skill loads", async () => {
    const rootDir = await createTempDir("kodax-skill-registry-");
    tempDirs.push(rootDir);

    await writeSkill(rootDir, "project", "project-skill", "Project skill");
    await writeSkill(rootDir, "user", "user-skill", "User skill");

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [join(rootDir, "user")],
      pluginPaths: [],
      builtinPath: join(rootDir, "builtin"),
    });

    await registry.discover();

    expect(registry.size).toBe(2);
    expect(registry.skills.size).toBe(2);
    expect(registry.has("project-skill")).toBe(true);
    expect(registry.list().map((skill) => skill.name)).toEqual([
      "project-skill",
      "user-skill",
    ]);
    expect(registry.listUserInvocable().map((skill) => skill.name)).toEqual([
      "project-skill",
      "user-skill",
    ]);

    const firstLoad = await registry.loadFull("project-skill");
    await writeFile(
      join(rootDir, "project", "project-skill", "SKILL.md"),
      `---
name: project-skill
description: Updated project skill
---

# project-skill

Updated project skill
`,
      "utf8"
    );
    const secondLoad = await registry.loadFull("project-skill");

    expect(secondLoad).toBe(firstLoad);
    expect(secondLoad.description).toBe("Project skill");
  });

  it("reload refreshes changed skills and clears the full skill cache", async () => {
    const rootDir = await createTempDir("kodax-skill-reload-");
    tempDirs.push(rootDir);

    await writeSkill(rootDir, "project", "reload-skill", "Original project skill");

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(rootDir, "builtin"),
    });

    await registry.discover();
    const firstLoad = await registry.loadFull("reload-skill");

    await writeSkill(
      rootDir,
      "project",
      "reload-skill",
      "Updated project skill with longer text"
    );

    const staleLoad = await registry.loadFull("reload-skill");
    expect(staleLoad).toBe(firstLoad);
    expect(staleLoad.description).toBe("Original project skill");

    await registry.reload();

    expect(registry.get("reload-skill")?.description).toBe(
      "Updated project skill with longer text"
    );

    const secondLoad = await registry.loadFull("reload-skill");
    expect(secondLoad).not.toBe(firstLoad);
    expect(secondLoad.description).toBe("Updated project skill with longer text");
    expect(secondLoad.content).toContain("Updated project skill with longer text");
  });

  it('refreshIfChanged keeps cached bodies while no Skill source changed', async () => {
    const root = await createTempDir('kodax-skill-refresh-same-');
    tempDirs.push(root);
    await writeSkill(root, 'project', 'steady', 'Steady body');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [join(root, 'user-absent')], pluginPaths: [], builtinPath: join(root, 'builtin') });
    await registry.discover();
    const first = await registry.loadFull('steady');
    await expect(registry.refreshIfChanged()).resolves.toBe(false);
    expect(await registry.loadFull('steady')).toBe(first);
  });

  it('refreshIfChanged picks up an edited body, an added Skill and a removed Skill', async () => {
    const root = await createTempDir('kodax-skill-refresh-change-');
    tempDirs.push(root);
    await writeSkill(root, 'project', 'edited', 'Old body');
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [], pluginPaths: [], builtinPath: join(root, 'builtin') });
    await registry.discover();
    await registry.loadFull('edited');

    await writeSkill(root, 'project', 'edited', 'New and longer body');
    await expect(registry.refreshIfChanged()).resolves.toBe(true);
    expect((await registry.loadFull('edited')).content).toContain('New and longer body');

    await writeSkill(root, 'project', 'added', 'Added body');
    await expect(registry.refreshIfChanged()).resolves.toBe(true);
    expect(registry.has('added')).toBe(true);

    await unlink(join(root, 'project', 'added', 'SKILL.md'));
    await expect(registry.refreshIfChanged()).resolves.toBe(true);
    expect(registry.has('added')).toBe(false);
    await expect(registry.refreshIfChanged()).resolves.toBe(false);
  });

  it('refreshIfChanged notices a Skill source folder created after discovery', async () => {
    const root = await createTempDir('kodax-skill-refresh-root-');
    tempDirs.push(root);
    const registry = new SkillRegistry(root, { projectPaths: [join(root, 'project')],
      userPaths: [], pluginPaths: [], builtinPath: join(root, 'builtin') });
    await registry.discover();
    expect(registry.size).toBe(0);
    await writeSkill(root, 'project', 'late', 'Late body');
    await expect(registry.refreshIfChanged()).resolves.toBe(true);
    expect(registry.has('late')).toBe(true);
  });

  it("getSystemPromptSnippet routes skill invocation through the `skill` tool", async () => {
    const rootDir = await createTempDir("kodax-skill-snippet-");
    tempDirs.push(rootDir);
    await writeSkill(rootDir, "project", "agent-browser", "Browser automation");

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(rootDir, "builtin"),
    });
    await registry.discover();

    const snippet = registry.getSystemPromptSnippet();

    // Tool-of-record is the `skill` tool, not `read SKILL.md`.
    expect(snippet).toContain('call `skill` before any other tool or answer');
    expect(snippet).toContain('do not `read` SKILL.md (bypasses resolver)');
    // Relocated to `formatFullSkillSection` in FEATURE_347 E05 so unmatched turns don't pay for it.
    expect(snippet).not.toContain('Active skill invocation');
    // Conditional, with an explicit no-match path: an unconditional "invoke first"
    // mandate made models hunt for or force a Skill on ordinary requests.
    expect(snippet).toContain('When no description clearly covers the request');
    expect(snippet).toContain('clearly covers the task, call `skill`');
    expect(snippet).not.toContain('BLOCKING REQUIREMENT');
    expect(snippet).not.toMatch(/\bMUST invoke\b|FIRST action/);
    // A matched Skill outranks tool-level "first step" rules; raw slash text carries its args.
    expect(snippet).toContain('even before other "first step" rules');
    expect(snippet).toContain('Pass text after `/name` or `/skill:name` as `args` unless already expanded.');

    // The legacy "Use the read tool" wording is gone — checking
    // negative direction so a future refactor that re-introduces it
    // trips this test.
    expect(snippet).not.toContain("Use the read tool to load");
    expect(snippet).not.toContain("MUST read the relevant skill's `SKILL.md`");
    // Discovery still surfaces the skill, but without the SKILL.md path
    // hint that would have invited a fallback `read` call.
    expect(snippet).toContain("- agent-browser:");
    expect(snippet).toContain("Browser automation");
    expect(snippet).not.toContain("/SKILL.md");
    expect(snippet).not.toContain("(Location:");
  });

  it("allows an enabled skill to be explicitly invoked when model invocation is disabled", async () => {
    const rootDir = await createTempDir("kodax-skill-explicit-invoke-");
    tempDirs.push(rootDir);
    await writeSkill(
      rootDir,
      "project",
      "explicit-only",
      "Explicit-only skill",
      "disable-model-invocation: true"
    );

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(rootDir, "builtin"),
    });
    await registry.discover();

    expect(registry.listUserInvocable().map((skill) => skill.name)).toContain(
      "explicit-only"
    );
    expect(registry.getSystemPromptSnippet()).not.toContain("explicit-only");

    const result = await registry.invoke("explicit-only", "review src", {
      workingDirectory: rootDir,
    });

    expect(result).toEqual({
      success: true,
      content: expect.stringContaining("Explicit-only skill"),
    });
  });

  it("supports exact lookup bypassing shadowing without reading bundled support files during discover()", async () => {
    const rootDir = await createTempDir("kodax-skill-exact-registry-");
    tempDirs.push(rootDir);
    await writeSkill(rootDir, "project", "code-review", "Project override");
    await writeSkill(rootDir, "builtin", "code-review", "Builtin original");
    await mkdir(join(rootDir, "builtin", "code-review", "scripts"), { recursive: true });
    await writeFile(
      join(rootDir, "builtin", "code-review", "scripts", "lint.mjs"),
      'console.log("lint");\n',
      "utf8",
    );

    const readFiles: string[] = [];
    io.afterRead = async (file) => {
      readFiles.push(file);
    };

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [],
      pluginPaths: [],
      builtinPath: join(rootDir, "builtin"),
    });
    await registry.discover();

    // Critical S01 invariant: normal discover() must NOT read bundled support files
    expect(readFiles.some((file) => file.includes("lint.mjs"))).toBe(false);

    // Legacy name lookup stays project-shadowed
    expect(registry.get("code-review")?.source).toBe("project");
    expect((await registry.loadFull("code-review")).description).toBe("Project override");

    // Exact lookup hits builtin directly
    const exact = registry.findExact({ origin: "builtin", key: "code-review" });
    expect(exact.status).toBe("found");
    if (exact.status === "found") {
      const fullBuiltin = await registry.loadCandidate(exact.candidate);
      expect(fullBuiltin.source).toBe("builtin");
      expect(fullBuiltin.description).toBe("Builtin original");
    }
  });

  it("tracks scope-aware discovery incompleteness by (origin, provider?) without cross-origin contamination", async () => {
    const rootDir = await createTempDir("kodax-skill-scoped-incomplete-");
    tempDirs.push(rootDir);
    await writeSkill(rootDir, "project", "good-project", "Good project skill");
    await mkdir(join(rootDir, "project", "broken-project"), { recursive: true });
    await writeFile(join(rootDir, "project", "broken-project", "SKILL.md"), "not valid frontmatter", "utf8");

    await writeSkill(rootDir, "ext-a", "ext-a-skill", "Ext A skill");
    await mkdir(join(rootDir, "ext-a", "broken-ext-a"), { recursive: true });
    await writeFile(join(rootDir, "ext-a", "broken-ext-a", "SKILL.md"), "broken", "utf8");

    await writeSkill(rootDir, "ext-b", "ext-b-skill", "Ext B skill");
    await writeSkill(rootDir, "builtin", "builtin-skill", "Builtin skill");
    await writeSkill(rootDir, "user", "user-skill", "User skill");

    const registry = new SkillRegistry(rootDir, {
      projectPaths: [join(rootDir, "project")],
      userPaths: [join(rootDir, "user")],
      pluginEntries: [
        { path: join(rootDir, "ext-a"), providerId: "org.example.a" },
        { path: join(rootDir, "ext-b"), providerId: "org.example.b" },
      ],
      builtinPath: join(rootDir, "builtin"),
    });
    await registry.discover();

    expect(registry.discoveryIncomplete).toBe(true);
    expect(registry.isScopeIncomplete("project")).toBe(true);
    expect(registry.isScopeIncomplete("extension", "org.example.a")).toBe(true);
    expect(registry.isScopeIncomplete("extension", "org.example.b")).toBe(false);
    expect(registry.isScopeIncomplete("builtin", "kodax.builtin")).toBe(false);
    expect(registry.isScopeIncomplete("user")).toBe(false);
    expect(registry.isScopeIncomplete("session")).toBe(false);
  });
});
