/**
 * Git repository, config, and environment safety checks for read-only bash
 * auto-approval (FEATURE_328 S1).
 */

import fs from 'fs';
import path from 'path';
import { resolveExecutionPath } from '@kodax-ai/agent';
import { expandHomePath } from '../runtime-paths.js';

const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_GITFILE_BYTES = 64 * 1024;
// Past this many submodule directories the check stops and asks instead.
const MAX_MODULE_SCAN_DIRS = 256;

const ALWAYS_DANGEROUS_GIT_ENV_KEYS = new Set([
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG',
  'GIT_EXEC_PATH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_TEMPLATE_DIR',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PROXY_COMMAND',
]);

const SAFE_GIT_EDITOR_ENV_VALUES = new Set(['', 'false', 'true', ':']);

const DANGEROUS_GIT_CORE_KEYS = new Set([
  'fsmonitor',
  'attributesfile',
  'sshcommand',
  'hookspath',
  'editor',
  'pager',
  'askpass',
  'gitproxy',
  'alternaterefscommand',
]);

const DANGEROUS_GIT_DIFF_KEYS = new Set([
  'external',
  'textconv',
  'command',
  'driver',
]);

const GIT_GLOBAL_OTHER_VALUE_OPTIONS = new Set(['--namespace', '--super-prefix']);

type BoundedFileRead =
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' }
  | { readonly status: 'ok'; readonly content: string };

interface ConfigScanCursor {
  readonly content: string;
  index: number;
}

interface ParsedGitGlobalOptions {
  readonly gitCwd: string;
  readonly explicitGitDir?: string;
  readonly explicitWorkTree?: string;
  readonly subcommandIndex: number;
}

export function resolveStaticDir(rawTarget: string, baseDir: string): string | null {
  if (!rawTarget || rawTarget === '-' || /[$%]/.test(rawTarget)) {
    return null;
  }
  const normalized = process.platform === 'win32' ? rawTarget.replace(/\\/g, '/') : rawTarget;
  return resolveExecutionPath(expandHomePath(normalized), baseDir);
}

function normalizePathKey(targetPath: string): string {
  const normalized = path.normalize(targetPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isDangerousGitEnvKeyName(keyUpper: string): boolean {
  return ALWAYS_DANGEROUS_GIT_ENV_KEYS.has(keyUpper)
    || keyUpper === 'GIT_PAGER'
    || keyUpper === 'GIT_EDITOR'
    || keyUpper === 'GIT_SEQUENCE_EDITOR'
    || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(keyUpper);
}

export function hasDangerousStageGitEnvPrefix(argv: readonly string[]): boolean {
  for (const token of argv) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
    if (!match) break;
    if (isDangerousGitEnvKeyName(match[1]!.toUpperCase())) {
      return true;
    }
  }
  return false;
}

export function hasDangerousProcessGitEnv(
  cwd: string,
  isCommandShadowed: (command: string, dir: string) => boolean,
): boolean {
  for (const [rawKey, rawValue] of Object.entries(process.env)) {
    if (rawValue === undefined) continue;
    const keyUpper = rawKey.toUpperCase();
    const trimmedValue = rawValue.trim();

    if (
      ALWAYS_DANGEROUS_GIT_ENV_KEYS.has(keyUpper)
      || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(keyUpper)
    ) {
      if (trimmedValue.length > 0) return true;
      continue;
    }

    if (keyUpper === 'GIT_PAGER') {
      if (trimmedValue === '') continue;
      if (trimmedValue === 'cat' && !isCommandShadowed('cat', cwd)) continue;
      return true;
    }

    if (
      (keyUpper === 'GIT_EDITOR' || keyUpper === 'GIT_SEQUENCE_EDITOR')
      && !SAFE_GIT_EDITOR_ENV_VALUES.has(trimmedValue)
    ) {
      return true;
    }
  }
  return false;
}

function isDangerousGitConfigEntry(sectionLower: string, keyLower: string): boolean {
  if (sectionLower === 'include' || sectionLower === 'includeif' || sectionLower === 'filter') {
    return true;
  }
  if (sectionLower === 'core') return DANGEROUS_GIT_CORE_KEYS.has(keyLower);
  if (sectionLower === 'diff') return DANGEROUS_GIT_DIFF_KEYS.has(keyLower);
  if (sectionLower === 'submodule') return keyLower === 'update';
  if (sectionLower === 'credential') return keyLower === 'helper' || keyLower === 'askpass';
  if (sectionLower === 'pager') return true;
  if (sectionLower === 'sequence') return keyLower === 'editor';
  if (sectionLower === 'gpg') return keyLower === 'program';
  // Shell aliases and merge drivers stay allowed: git never lets an alias
  // shadow a built-in, and no auto-allowed command performs a merge.
  return false;
}

function skipHorizontalSpace(cursor: ConfigScanCursor): void {
  const { content } = cursor;
  while (cursor.index < content.length && (content[cursor.index] === ' ' || content[cursor.index] === '\t')) {
    cursor.index += 1;
  }
}

function skipWhitespace(cursor: ConfigScanCursor): void {
  const { content } = cursor;
  while (cursor.index < content.length) {
    const ch = content[cursor.index];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') break;
    cursor.index += 1;
  }
}

function skipToLineEnd(cursor: ConfigScanCursor): void {
  const { content } = cursor;
  while (cursor.index < content.length && content[cursor.index] !== '\n') {
    cursor.index += 1;
  }
}

function consumeQuotedSubsection(cursor: ConfigScanCursor): boolean {
  const { content } = cursor;
  cursor.index += 1; // opening '"'
  while (cursor.index < content.length) {
    const ch = content[cursor.index]!;
    if (ch === '\\') {
      cursor.index += 2;
      continue;
    }
    if (ch === '"') {
      cursor.index += 1;
      return true;
    }
    if (ch === '\n' || ch === '\r') {
      return false;
    }
    cursor.index += 1;
  }
  return false;
}

function parseConfigSectionHeader(cursor: ConfigScanCursor): string | null {
  const { content } = cursor;
  cursor.index += 1; // opening '['
  const nameStart = cursor.index;
  while (cursor.index < content.length) {
    const ch = content[cursor.index]!;
    if (ch === ']' || ch === '"' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      break;
    }
    cursor.index += 1;
  }
  const rawName = content.slice(nameStart, cursor.index);
  if (!rawName) return null;

  skipHorizontalSpace(cursor);
  let hasQuotedSubsection = false;
  if (cursor.index < content.length && content[cursor.index] === '"') {
    hasQuotedSubsection = true;
    if (!consumeQuotedSubsection(cursor)) return null;
    skipHorizontalSpace(cursor);
  }

  if (cursor.index >= content.length || content[cursor.index] !== ']') {
    return null;
  }
  cursor.index += 1;

  const dotIndex = !hasQuotedSubsection ? rawName.indexOf('.') : -1;
  return (dotIndex >= 0 ? rawName.slice(0, dotIndex) : rawName).toLowerCase();
}

function parseConfigKey(cursor: ConfigScanCursor): string | null {
  const { content } = cursor;
  const keyStart = cursor.index;
  while (cursor.index < content.length) {
    const ch = content[cursor.index]!;
    if (ch === '=' || ch === '\n' || ch === '\r' || ch === '#' || ch === ';' || ch === '[') {
      break;
    }
    cursor.index += 1;
  }
  const keyLower = content.slice(keyStart, cursor.index).trim().toLowerCase();
  return keyLower || null;
}

function consumeConfigValueEscape(cursor: ConfigScanCursor, inQuotes: boolean): string {
  const { content } = cursor;
  const next = content[cursor.index + 1];
  if (next === '\n') {
    cursor.index += 2;
    return '';
  }
  if (next === '\r' && content[cursor.index + 2] === '\n') {
    cursor.index += 3;
    return '';
  }
  if (inQuotes && next !== undefined) {
    cursor.index += 2;
    if (next === 'n') return '\n';
    if (next === 't') return '\t';
    if (next === 'b') return '\b';
    return next;
  }
  cursor.index += 1;
  return '\\';
}

function parseConfigValue(cursor: ConfigScanCursor): string | null {
  const { content } = cursor;
  cursor.index += 1; // '='
  skipHorizontalSpace(cursor);
  let parsed = '';
  let inQuotes = false;

  while (cursor.index < content.length) {
    const ch = content[cursor.index]!;
    if (ch === '\\') {
      parsed += consumeConfigValueEscape(cursor, inQuotes);
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cursor.index += 1;
      continue;
    }
    if (!inQuotes && (ch === '\n' || ch === '\r' || ch === '#' || ch === ';')) {
      break;
    }
    parsed += ch;
    cursor.index += 1;
  }

  return inQuotes ? null : parsed.trim();
}

function isDangerousEntryForMode(
  mode: 'config' | 'gitmodules',
  section: string,
  keyLower: string,
  value: string,
): boolean {
  if (isDangerousGitConfigEntry(section, keyLower)) {
    return true;
  }
  if (mode !== 'gitmodules') {
    return false;
  }
  const trimmedVal = value.trimStart();
  return keyLower === 'update' || trimmedVal.startsWith('!') || /^ext::/i.test(trimmedVal);
}

function hasDangerousGitConfig(content: string, mode: 'config' | 'gitmodules'): boolean {
  if (content.includes('\0')) return true;

  const cursor: ConfigScanCursor = { content, index: 0 };
  let section = '';

  while (cursor.index < content.length) {
    skipWhitespace(cursor);
    if (cursor.index >= content.length) break;

    const ch = content[cursor.index]!;
    if (ch === '#' || ch === ';') {
      skipToLineEnd(cursor);
      continue;
    }

    if (ch === '[') {
      const nextSection = parseConfigSectionHeader(cursor);
      if (nextSection === null) return true;
      section = nextSection;
      if (section === 'include' || section === 'includeif' || section === 'filter') {
        return true;
      }
      continue;
    }

    if (!section) return true;
    const keyLower = parseConfigKey(cursor);
    if (keyLower === null) return true;

    let value = 'true';
    if (cursor.index < content.length && content[cursor.index] === '=') {
      const parsedValue = parseConfigValue(cursor);
      if (parsedValue === null) return true;
      value = parsedValue;
    }

    if (isDangerousEntryForMode(mode, section, keyLower, value)) {
      return true;
    }
  }

  return false;
}

function readRegularFileBounded(filePath: string, maxBytes: number): BoundedFileRead {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { status: 'missing' }
      : { status: 'invalid' };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
    return { status: 'invalid' };
  }
  try {
    return { status: 'ok', content: fs.readFileSync(filePath, 'utf8') };
  } catch {
    return { status: 'invalid' };
  }
}

function hasRelativeSymlinkHop(baseDir: string, rawRelativeTarget: string): boolean {
  try {
    const realBase = fs.realpathSync.native(baseDir);
    const expected = path.resolve(realBase, rawRelativeTarget);
    const actual = fs.realpathSync.native(expected);
    return normalizePathKey(actual) !== normalizePathKey(expected);
  } catch {
    return true;
  }
}

function isOptionalGitConfigSafe(filePath: string, mode: 'config' | 'gitmodules'): boolean {
  const file = readRegularFileBounded(filePath, MAX_GIT_CONFIG_BYTES);
  if (file.status === 'missing') return true;
  if (file.status === 'invalid') return false;
  return !hasDangerousGitConfig(file.content, mode);
}

function hasNoWorktreeConfigOverride(gitDir: string): boolean {
  try {
    fs.lstatSync(path.join(gitDir, 'config.worktree'));
    return false;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function isLinkedCommonDirSafe(gitDir: string, scan: GitDirScan): boolean {
  const file = readRegularFileBounded(path.join(gitDir, 'commondir'), MAX_GITFILE_BYTES);
  if (file.status === 'missing') return true;
  if (file.status === 'invalid') return false;
  const rawCommon = file.content.split(/\r?\n/, 1)[0]?.trim();
  if (!rawCommon || rawCommon.includes('\0')) return false;
  if (!path.isAbsolute(rawCommon) && hasRelativeSymlinkHop(gitDir, rawCommon)) {
    return false;
  }
  return isGitDirectorySafe(path.resolve(gitDir, rawCommon), scan);
}

/** Shared across one check so nested module trees cannot multiply the work. */
interface GitDirScan {
  readonly visited: Set<string>;
  remainingModuleDirs: number;
}

function newGitDirScan(): GitDirScan {
  return { visited: new Set<string>(), remainingModuleDirs: MAX_MODULE_SCAN_DIRS };
}

function statKind(target: string): 'file' | 'dir' | 'other' | 'missing' {
  try {
    const stat = fs.statSync(target);
    if (stat.isFile()) return 'file';
    return stat.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'missing';
  }
}

/** Git's own test for "this directory is a repository": HEAD plus objects/ and refs/. */
function looksLikeGitDir(dir: string): boolean {
  return statKind(path.join(dir, 'HEAD')) === 'file'
    && statKind(path.join(dir, 'objects')) === 'dir'
    && statKind(path.join(dir, 'refs')) === 'dir';
}

/**
 * `git status` descends into submodules, and each child git reads its own
 * config under `<gitDir>/modules/<name>`. Names may contain `/`, so a
 * directory that is not itself a git dir is a namespace level to walk.
 */
function areModuleGitDirsSafe(dir: string, scan: GitDirScan): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return false;
    if (!entry.isDirectory()) continue;
    scan.remainingModuleDirs -= 1;
    if (scan.remainingModuleDirs < 0) return false;
    const child = path.join(dir, entry.name);
    const safe = looksLikeGitDir(child)
      ? isGitDirectorySafe(child, scan)
      : areModuleGitDirsSafe(child, scan);
    if (!safe) return false;
  }
  return true;
}

function isGitDirectorySafe(gitDir: string, scan: GitDirScan = newGitDirScan()): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(gitDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;

  let canonicalDir: string;
  try {
    canonicalDir = normalizePathKey(fs.realpathSync.native(gitDir));
  } catch {
    return false;
  }
  if (scan.visited.has(canonicalDir)) return true;
  scan.visited.add(canonicalDir);

  return hasNoWorktreeConfigOverride(gitDir)
    && isOptionalGitConfigSafe(path.join(gitDir, 'config'), 'config')
    && isLinkedCommonDirSafe(gitDir, scan)
    && areModuleGitDirsSafe(path.join(gitDir, 'modules'), scan);
}

function isGitfileRepoSafe(worktreeDir: string, dotGitPath: string): boolean {
  const file = readRegularFileBounded(dotGitPath, MAX_GITFILE_BYTES);
  if (file.status !== 'ok' || file.content.includes('\0')) return false;
  const firstLine = file.content.split(/\r?\n/, 1)[0] ?? '';
  const rawTarget = /^gitdir:[ \t]*(.+)$/i.exec(firstLine)?.[1]?.trim();
  if (!rawTarget) return false;
  if (!path.isAbsolute(rawTarget) && hasRelativeSymlinkHop(worktreeDir, rawTarget)) {
    return false;
  }
  return isGitDirectorySafe(path.resolve(worktreeDir, rawTarget))
    && isOptionalGitConfigSafe(path.join(worktreeDir, '.gitmodules'), 'gitmodules');
}

function isGitRepoAtStartDirSafe(startDir: string): boolean {
  let current = path.resolve(startDir);
  while (true) {
    const dotGitPath = path.join(current, '.git');
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(dotGitPath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
    }

    if (stat !== undefined) {
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        return isGitDirectorySafe(dotGitPath)
          && isOptionalGitConfigSafe(path.join(current, '.gitmodules'), 'gitmodules');
      }
      return stat.isFile() && isGitfileRepoSafe(current, dotGitPath);
    }
    // Git also accepts the directory itself as a (bare) repository, and a
    // committed bare repo carries an attacker-chosen config.
    if (looksLikeGitDir(current)) return isGitDirectorySafe(current);

    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function parseOptionDirValue(
  argv: readonly string[],
  index: number,
  gitCwd: string,
  exactFlag: string,
  inlinePrefix: string,
  caseSensitive = false,
): { readonly resolved: string; readonly consumed: number } | null | undefined {
  const token = argv[index]!;
  const comparable = caseSensitive ? token : token.toLowerCase();

  if (comparable === exactFlag) {
    const rawValue = argv[index + 1];
    if (!rawValue) return null;
    const resolved = resolveStaticDir(rawValue, gitCwd);
    return resolved ? { resolved, consumed: 2 } : null;
  }
  if (comparable.startsWith(inlinePrefix) && token.length > inlinePrefix.length) {
    const resolved = resolveStaticDir(token.slice(inlinePrefix.length), gitCwd);
    return resolved ? { resolved, consumed: 1 } : null;
  }
  return undefined;
}

function parseGitGlobalOptions(
  argv: readonly string[],
  currentCwd: string,
): ParsedGitGlobalOptions | null {
  let gitCwd = currentCwd;
  let explicitGitDir: string | undefined;
  let explicitWorkTree: string | undefined;
  let index = 1;

  while (index < argv.length && argv[index]!.startsWith('-')) {
    const dirOption = parseOptionDirValue(argv, index, gitCwd, '-C', '-C', true);
    if (dirOption !== undefined) {
      if (dirOption === null) return null;
      gitCwd = dirOption.resolved;
      index += dirOption.consumed;
      continue;
    }

    const gitDirOption = parseOptionDirValue(argv, index, gitCwd, '--git-dir', '--git-dir=');
    if (gitDirOption !== undefined) {
      if (gitDirOption === null) return null;
      explicitGitDir = gitDirOption.resolved;
      index += gitDirOption.consumed;
      continue;
    }

    const workTreeOption = parseOptionDirValue(argv, index, gitCwd, '--work-tree', '--work-tree=');
    if (workTreeOption !== undefined) {
      if (workTreeOption === null) return null;
      explicitWorkTree = workTreeOption.resolved;
      index += workTreeOption.consumed;
      continue;
    }

    if (GIT_GLOBAL_OTHER_VALUE_OPTIONS.has(argv[index]!.toLowerCase())) {
      if (argv[index + 1] === undefined) return null;
      index += 2;
      continue;
    }

    index += 1;
  }

  return { gitCwd, explicitGitDir, explicitWorkTree, subcommandIndex: index };
}

export function isGitStageRepoSafe(argv: readonly string[], currentCwd: string): boolean {
  const parsed = parseGitGlobalOptions(argv, currentCwd);
  if (parsed === null || argv[parsed.subcommandIndex]?.toLowerCase() === 'submodule') {
    return false;
  }

  if (parsed.explicitGitDir !== undefined) {
    const workTreeForModules = parsed.explicitWorkTree ?? parsed.gitCwd;
    return isGitDirectorySafe(parsed.explicitGitDir)
      && isOptionalGitConfigSafe(path.join(workTreeForModules, '.gitmodules'), 'gitmodules');
  }

  if (!isGitRepoAtStartDirSafe(parsed.gitCwd)) {
    return false;
  }
  return parsed.explicitWorkTree === undefined
    || isOptionalGitConfigSafe(path.join(parsed.explicitWorkTree, '.gitmodules'), 'gitmodules');
}
