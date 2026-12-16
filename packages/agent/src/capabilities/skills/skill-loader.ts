/**
 * Skill Loader - YAML Frontmatter Parsing and Skill Loading
 *
 * Parses SKILL.md files with YAML frontmatter and loads skill content.
 * Implements fallback sanitization for non-standard YAML formats.
 */

import { readFile, readdir, realpath, stat } from 'fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { emitKodaXDiagnostic } from '../../diagnostics.js';
import type {
  Skill,
  SkillHooks,
  SkillMetadata,
  SkillFile,
  SkillFrontmatter,
  ResolvedSkillSource,
} from './types.js';
import {
  normalizeAllowedToolsString,
  normalizeYamlHookMap,
  parseYamlFrontmatter,
} from './shared/yaml.js';

/**
 * Parse SKILL.md file with YAML frontmatter
 */
export function parseSkillMarkdown(content: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const [parsedRecord, body] = parseYamlFrontmatter(content, { throwOnMissing: true });
  if (!parsedRecord) {
    throw new Error('Invalid SKILL.md: YAML frontmatter must be an object');
  }

  // Validate required fields
  if (!parsedRecord.name || typeof parsedRecord.name !== 'string') {
    throw new Error('Invalid SKILL.md: missing required "name" field');
  }
  if (!parsedRecord.description || typeof parsedRecord.description !== 'string') {
    throw new Error('Invalid SKILL.md: missing required "description" field');
  }

  // Build frontmatter
  const frontmatter: SkillFrontmatter = {
    name: parsedRecord.name,
    description: parsedRecord.description,
    disableModelInvocation: parsedRecord['disable-model-invocation'] === true,
    userInvocable: parsedRecord['user-invocable'] !== false,
    allowedTools: normalizeAllowedToolsString(parsedRecord['allowed-tools']),
    context: parsedRecord.context === 'fork' ? 'fork' : undefined,
    agent: typeof parsedRecord.agent === 'string' ? parsedRecord.agent : undefined,
    argumentHint: typeof parsedRecord['argument-hint'] === 'string' ? parsedRecord['argument-hint'] : undefined,
    model: typeof parsedRecord.model === 'string' ? parsedRecord.model : undefined,
    hooks: normalizeYamlHookMap(parsedRecord.hooks) as SkillHooks | undefined,
    license: typeof parsedRecord.license === 'string' ? parsedRecord.license : undefined,
    compatibility: typeof parsedRecord.compatibility === 'string' ? parsedRecord.compatibility : undefined,
    metadata: parsedRecord.metadata && typeof parsedRecord.metadata === 'object' && !Array.isArray(parsedRecord.metadata)
      ? parsedRecord.metadata as Record<string, unknown>
      : undefined,
  };

  return { frontmatter, body };
}

// === Skill Boundary Guard ===

const skillFileRoots = new WeakMap<SkillFile, string>();
const loadedSkillFileBytes = new WeakMap<Skill, Buffer>();

/**
 * Returns the exact raw `SKILL.md` bytes read when `loadFullSkill()` parsed this `Skill`,
 * so revision hashing and snapshotting operate on the exact parsed bytes without a second read.
 */
export function getLoadedSkillFileBytes(skill: Skill): Buffer | undefined {
  return loadedSkillFileBytes.get(skill);
}

function stripWindowsVerbatimPrefix(value: string): string {
  if (process.platform !== 'win32') return value;
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

function normalizeBoundaryPath(value: string): string {
  const resolved = resolve(stripWindowsVerbatimPrefix(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRealPathWithinRoot(
  realRoot: string,
  realTarget: string,
  allowEqual = false,
): boolean {
  const rootNorm = normalizeBoundaryPath(realRoot);
  const targetNorm = normalizeBoundaryPath(realTarget);
  const rel = relative(rootNorm, targetNorm);
  if (rel === '') return allowEqual;
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function assertPathWithinRealRoot(
  skillRootReal: string,
  targetPath: string,
): Promise<string> {
  const targetReal = await realpath(targetPath);
  if (!isRealPathWithinRoot(skillRootReal, targetReal, false)) {
    throw new Error(`Skill path escapes skill root: ${targetPath}`);
  }
  return targetReal;
}

/**
 * Verify that `targetPath` resolves via `realpath` strictly inside `realpath(skillRoot)`.
 * Throws if either path cannot be resolved or if the resolved target escapes `skillRoot`.
 */
export async function assertPathWithinSkillRoot(
  skillRoot: string,
  targetPath: string,
): Promise<string> {
  const skillRootReal = await realpath(skillRoot);
  return assertPathWithinRealRoot(skillRootReal, targetPath);
}

async function filterSupportFilesWithinRealRoot(
  skillRootReal: string,
  files: SkillFile[] | undefined,
): Promise<SkillFile[] | undefined> {
  if (!files || files.length === 0) return undefined;
  const kept: SkillFile[] = [];
  for (const file of files) {
    try {
      const targetReal = await realpath(file.path);
      if (isRealPathWithinRoot(skillRootReal, targetReal, false) && (await stat(targetReal)).isFile()) {
        kept.push(file);
      } else {
        emitKodaXDiagnostic({
          source: 'agent:skills',
          level: 'warn',
          message: `Skipped skill resource outside skill root: ${file.path}.`,
        });
      }
    } catch (error) {
      emitKodaXDiagnostic({
        source: 'agent:skills',
        level: 'warn',
        message: `Skipped unreadable skill resource ${file.path}.`,
        detail: error,
      });
    }
  }
  return kept.length > 0 ? kept : undefined;
}

/**
 * Validate a loaded Skill against its real skill root directory.
 * Throws if `skill.skillFilePath` cannot be resolved or escapes `realpath(skill.path)`,
 * and filters out support files whose resolved paths escape `realpath(skill.path)`.
 */
export async function enforceSkillBoundary(skill: Skill): Promise<Skill> {
  const skillRootReal = await realpath(skill.path);
  const skillFileReal = await assertPathWithinRealRoot(skillRootReal, skill.skillFilePath);
  if (!(await stat(skillFileReal)).isFile()) {
    throw new Error(`Skill file is not a regular file: ${skill.skillFilePath}`);
  }

  const [scripts, references, assets, templates, resources, otherFiles] = await Promise.all([
    filterSupportFilesWithinRealRoot(skillRootReal, skill.scripts),
    filterSupportFilesWithinRealRoot(skillRootReal, skill.references),
    filterSupportFilesWithinRealRoot(skillRootReal, skill.assets),
    filterSupportFilesWithinRealRoot(skillRootReal, skill.templates),
    filterSupportFilesWithinRealRoot(skillRootReal, skill.resources),
    filterSupportFilesWithinRealRoot(skillRootReal, skill.otherFiles),
  ]);

  const bounded: Skill = { ...skill };
  if (scripts) bounded.scripts = scripts;
  else delete bounded.scripts;
  if (references) bounded.references = references;
  else delete bounded.references;
  if (assets) bounded.assets = assets;
  else delete bounded.assets;
  if (templates) bounded.templates = templates;
  else delete bounded.templates;
  if (resources) bounded.resources = resources;
  else delete bounded.resources;
  if (otherFiles) bounded.otherFiles = otherFiles;
  else delete bounded.otherFiles;

  const rawBytes = loadedSkillFileBytes.get(skill);
  if (rawBytes !== undefined) {
    loadedSkillFileBytes.set(bounded, rawBytes);
  }

  return bounded;
}

function trackSkillFile(skillDir: string, file: SkillFile): SkillFile {
  skillFileRoots.set(file, skillDir);
  return file;
}

async function classifyBoundedEntry(
  skillRootReal: string,
  entryPath: string,
  entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean },
): Promise<'file' | 'directory' | null> {
  let realEntry: string;
  try {
    realEntry = await realpath(entryPath);
  } catch (error) {
    emitKodaXDiagnostic({
      source: 'agent:skills',
      level: 'warn',
      message: `Skipped unreadable skill resource ${entryPath}.`,
      detail: error,
    });
    return null;
  }

  if (!isRealPathWithinRoot(skillRootReal, realEntry, false)) {
    emitKodaXDiagnostic({
      source: 'agent:skills',
      level: 'warn',
      message: `Skipped skill resource outside skill root: ${entryPath}.`,
    });
    return null;
  }

  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (entry.isSymbolicLink()) {
    try {
      const targetStat = await stat(realEntry);
      if (targetStat.isDirectory()) return 'directory';
      if (targetStat.isFile()) return 'file';
    } catch (error) {
      emitKodaXDiagnostic({
        source: 'agent:skills',
        level: 'warn',
        message: `Skipped unreadable skill resource ${entryPath}.`,
        detail: error,
      });
    }
  }
  return null;
}

// === Skill Loading ===

/**
 * Load skill metadata from SKILL.md file
 */
export async function loadSkillMetadata(
  skillDir: string,
  source: ResolvedSkillSource
): Promise<SkillMetadata | null> {
  const skillFilePath = join(skillDir, 'SKILL.md');

  try {
    await assertPathWithinSkillRoot(skillDir, skillFilePath);
    const content = await readFile(skillFilePath, 'utf-8');
    const { frontmatter } = parseSkillMarkdown(content);

    return {
      name: frontmatter.name,
      description: frontmatter.description,
      userInvocable: true,
      ...(frontmatter.userInvocable === false ? { hideFromCommandMenu: true as const } : {}),
      argumentHint: frontmatter.argumentHint,
      path: skillDir,
      source,
      disableModelInvocation: frontmatter.disableModelInvocation ?? false,
    };
  } catch (error) {
    emitKodaXDiagnostic({
      source: 'agent:skills',
      level: 'error',
      message: `Failed to load skill metadata from ${skillDir}.`,
      detail: error,
    });
    return null;
  }
}

/**
 * Load full skill content
 */
export async function loadFullSkill(
  skillDir: string,
  source: ResolvedSkillSource
): Promise<Skill | null> {
  const skillFilePath = join(skillDir, 'SKILL.md');

  try {
    const skillRootReal = await realpath(skillDir);
    await assertPathWithinRealRoot(skillRootReal, skillFilePath);
    const rawBytes = await readFile(skillFilePath);
    const rawContent = rawBytes.toString('utf-8');
    const { frontmatter, body } = parseSkillMarkdown(rawContent);

    // Load support files. Support both Agent Skills-style folders
    // (`references`, `assets`) and KodaX's older compatibility folders.
    const [scripts, references, assets, templates, resources, otherFiles] = await Promise.all([
      loadSkillFiles(join(skillDir, 'scripts'), skillDir, skillRootReal),
      loadSkillFiles(join(skillDir, 'references'), skillDir, skillRootReal),
      loadSkillFiles(join(skillDir, 'assets'), skillDir, skillRootReal),
      loadSkillFiles(join(skillDir, 'templates'), skillDir, skillRootReal),
      loadSkillFiles(join(skillDir, 'resources'), skillDir, skillRootReal),
      loadOtherSkillFiles(skillDir, skillDir, skillRootReal),
    ]);

    const skill: Skill = {
      ...frontmatter,
      // Keep parsing the legacy frontmatter field, but do not turn it into an
      // execution permission: every enabled Skill supports explicit invocation.
      userInvocable: true,
      path: skillDir,
      skillFilePath,
      content: body,
      rawContent: body,
      loaded: true,
      source,
      ...(scripts.length > 0 && { scripts }),
      ...(references.length > 0 && { references }),
      ...(assets.length > 0 && { assets }),
      ...(templates.length > 0 && { templates }),
      ...(resources.length > 0 && { resources }),
      ...(otherFiles.length > 0 && { otherFiles }),
    };

    loadedSkillFileBytes.set(skill, rawBytes);
    return skill;
  } catch (error) {
    emitKodaXDiagnostic({
      source: 'agent:skills',
      level: 'error',
      message: `Failed to load skill from ${skillDir}.`,
      detail: error,
    });
    return null;
  }
}

/**
 * Load files from a skill subdirectory
 */
async function loadSkillFiles(
  dirPath: string,
  skillDir: string,
  skillRootReal: string,
  rootDir: string = dirPath,
  visitedRealDirs: Set<string> = new Set([normalizeBoundaryPath(skillRootReal)]),
): Promise<SkillFile[]> {
  const files: SkillFile[] = [];

  try {
    const realDir = await realpath(dirPath);
    if (!isRealPathWithinRoot(skillRootReal, realDir, false)) {
      emitKodaXDiagnostic({
        source: 'agent:skills',
        level: 'warn',
        message: `Skipped skill support directory outside skill root: ${dirPath}.`,
      });
      return files;
    }

    const dirKey = normalizeBoundaryPath(realDir);
    if (visitedRealDirs.has(dirKey)) {
      return files;
    }
    visitedRealDirs.add(dirKey);

    const entries = await readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const filePath = join(dirPath, entry.name);
      const kind = await classifyBoundedEntry(skillRootReal, filePath, entry);

      if (kind === 'directory') {
        files.push(...await loadSkillFiles(filePath, skillDir, skillRootReal, rootDir, visitedRealDirs));
        continue;
      }

      if (kind !== 'file') {
        continue;
      }

      files.push(trackSkillFile(skillDir, {
        name: entry.name,
        path: filePath,
        relativePath: relative(rootDir, filePath).replace(/\\/g, '/'),
        // Content loaded on demand
      }));
    }
  } catch (error) {
    // Directory doesn't exist, return empty; report non-ENOENT boundary/read failures.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      emitKodaXDiagnostic({
        source: 'agent:skills',
        level: 'warn',
        message: `Skipped unreadable skill support directory ${dirPath}.`,
        detail: error,
      });
    }
  }

  return files;
}

const CONVENTIONAL_SUPPORT_FOLDERS = new Set(['scripts', 'references', 'assets', 'templates', 'resources']);

/**
 * Load bundled files outside the conventional folders. Dot entries and
 * `node_modules` are skipped because they are tooling state, not content the
 * skill asks the model to use. Files are listed before subfolders at each level.
 */
async function loadOtherSkillFiles(
  skillDir: string,
  dirPath: string,
  skillRootReal: string,
  visitedRealDirs: Set<string> = new Set(),
): Promise<SkillFile[]> {
  const isRoot = dirPath === skillDir;
  let realDir: string;
  try {
    realDir = await realpath(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      emitKodaXDiagnostic({
        source: 'agent:skills',
        level: 'warn',
        message: `Skipped unreadable skill folder ${dirPath}.`,
        detail: error,
      });
    }
    return [];
  }

  if (!isRoot && !isRealPathWithinRoot(skillRootReal, realDir, false)) {
    emitKodaXDiagnostic({
      source: 'agent:skills',
      level: 'warn',
      message: `Skipped skill folder outside skill root: ${dirPath}.`,
    });
    return [];
  }

  const dirKey = normalizeBoundaryPath(realDir);
  if (visitedRealDirs.has(dirKey)) {
    return [];
  }
  visitedRealDirs.add(dirKey);

  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    // The inventory is best effort; an unreadable folder must not fail the skill.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      emitKodaXDiagnostic({ source: 'agent:skills', level: 'warn',
        message: `Skipped unreadable skill folder ${dirPath}.`, detail: error });
    }
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const visible = entries.filter((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules'
    && !(isRoot && (entry.name === 'SKILL.md' || CONVENTIONAL_SUPPORT_FOLDERS.has(entry.name))));

  const files: SkillFile[] = [];
  const subdirs: string[] = [];
  for (const entry of visible) {
    const filePath = join(dirPath, entry.name);
    const kind = await classifyBoundedEntry(skillRootReal, filePath, entry);
    if (kind === 'file') {
      files.push(trackSkillFile(skillDir, {
        name: entry.name,
        path: filePath,
        relativePath: relative(skillDir, filePath).replace(/\\/g, '/'),
      }));
    } else if (kind === 'directory') {
      subdirs.push(filePath);
    }
  }
  for (const subdir of subdirs) {
    files.push(...await loadOtherSkillFiles(skillDir, subdir, skillRootReal, visitedRealDirs));
  }
  return files;
}

function inferSkillFileBaseDir(file: SkillFile): string | null {
  if (!file.relativePath || isAbsolute(file.relativePath)) {
    return null;
  }
  const segments = file.relativePath.split(/[\\/]/);
  if (segments.length === 0 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  const resolvedFile = resolve(file.path);
  let baseDir = resolvedFile;
  for (let i = 0; i < segments.length; i++) {
    const parent = dirname(baseDir);
    if (parent === baseDir) return null;
    baseDir = parent;
  }
  if (normalizeBoundaryPath(join(baseDir, ...segments)) !== normalizeBoundaryPath(resolvedFile)) {
    return null;
  }
  return baseDir;
}

/**
 * Load a specific support file's content
 */
export async function loadSkillFileContent(file: SkillFile, skillRoot?: string): Promise<string> {
  if (file.content !== undefined) return file.content;

  const rootDir = skillRoot ?? skillFileRoots.get(file) ?? inferSkillFileBaseDir(file);
  if (!rootDir) {
    throw new Error(`Skill path escapes skill root: ${file.path}`);
  }
  await assertPathWithinSkillRoot(rootDir, file.path);

  const content = await readFile(file.path, 'utf-8');
  file.content = content;
  return content;
}
