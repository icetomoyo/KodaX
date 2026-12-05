/**
 * Internal runtime-safety guards for `isBashReadCommandAutoAllowed` (FEATURE_328 S1).
 *
 * Keeps `permission.ts` focused while hardening auto-allowed read commands against
 * Windows PATHEXT current-directory shadowing and Git external-command exploits.
 */

import fs from 'fs';
import path from 'path';
import { resolveExecutionPath } from '@kodax-ai/agent';
import { expandHomePath } from '../runtime-paths.js';
import { parseBashCommand } from './bash-ast.js';

const DEFAULT_WINDOWS_PATHEXT = [
  '.com', '.exe', '.bat', '.cmd', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.msc', '.ps1',
] as const;

const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_GITFILE_BYTES = 64 * 1024;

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

function getWindowsPathExts(): readonly string[] {
  const extensions = new Set<string>(DEFAULT_WINDOWS_PATHEXT);
  const rawPathext = process.env.PATHEXT;
  if (typeof rawPathext === 'string') {
    for (const part of rawPathext.split(';')) {
      const trimmed = part.trim().toLowerCase();
      if (!trimmed) continue;
      extensions.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`);
    }
  }
  return Array.from(extensions);
}

function readDirectoryNonDirLowerNames(
  dir: string,
  cache: Map<string, Set<string> | null>,
): Set<string> | null {
  if (cache.has(dir)) {
    return cache.get(dir) ?? null;
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const names = new Set<string>();
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        names.add(entry.name.toLowerCase());
      }
    }
    cache.set(dir, names);
    return names;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const empty = new Set<string>();
      cache.set(dir, empty);
      return empty;
    }
    // Fail closed when the working directory cannot be inspected.
    cache.set(dir, null);
    return null;
  }
}

function isCommandShadowedInWindowsCwd(
  rawCommand: string,
  cwd: string,
  extensions: readonly string[],
  dirCache: Map<string, Set<string> | null>,
): boolean {
  if (!rawCommand || /[\\/]/.test(rawCommand) || rawCommand.startsWith('$')) {
    return false;
  }
  const entries = readDirectoryNonDirLowerNames(cwd, dirCache);
  if (entries === null) {
    return true;
  }
  const lower = rawCommand.toLowerCase();
  if (extensions.some((ext) => lower.endsWith(ext)) && entries.has(lower)) {
    return true;
  }
  return extensions.some((ext) => entries.has(`${lower}${ext}`));
}

function resolveStaticDir(rawTarget: string, baseDir: string): string | null {
  if (!rawTarget || rawTarget === '-' || /[$%]/.test(rawTarget)) {
    return null;
  }
  return resolveExecutionPath(expandHomePath(rawTarget), baseDir);
}

function resolveCdTarget(argv: readonly string[], currentCwd: string): string | null {
  const target = argv
    .slice(1)
    .filter((token) => !['/d', '-path', '-literalpath', '--'].includes(token.toLowerCase()))
    .at(-1);
  return target ? resolveStaticDir(target, currentCwd) : null;
}

function commandName(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  return (normalized.split('/').pop() ?? normalized).toLowerCase().replace(/\.exe$/, '');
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

function hasDangerousStageGitEnvPrefix(argv: readonly string[]): boolean {
  for (const token of argv) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
    if (!match) break;
    if (isDangerousGitEnvKeyName(match[1]!.toUpperCase())) {
      return true;
    }
  }
  return false;
}

function hasDangerousProcessGitEnv(
  cwd: string,
  checkWindowsPathext: boolean,
  windowsExts: readonly string[],
  dirEntryCache: Map<string, Set<string> | null>,
): boolean {
  for (const [rawKey, rawValue] of Object.entries(process.env)) {
    if (rawValue === undefined) continue;
    const keyUpper = rawKey.toUpperCase();
    const trimmedValue = rawValue.trim();

    if (
      ALWAYS_DANGEROUS_GIT_ENV_KEYS.has(keyUpper)
      || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(keyUpper)
    ) {
      if (trimmedValue.length > 0) {
        return true;
      }
      continue;
    }

    if (keyUpper === 'GIT_PAGER') {
      if (trimmedValue === '') continue;
      if (trimmedValue === 'cat') {
        if (
          checkWindowsPathext
          && isCommandShadowedInWindowsCwd('cat', cwd, windowsExts, dirEntryCache)
        ) {
          return true;
        }
        continue;
      }
      return true;
    }

    if (keyUpper === 'GIT_EDITOR' || keyUpper === 'GIT_SEQUENCE_EDITOR') {
      if (!SAFE_GIT_EDITOR_ENV_VALUES.has(trimmedValue)) {
        return true;
      }
    }
  }
  return false;
}

function isDangerousGitConfigEntry(
  sectionLower: string,
  keyLower: string,
  value: string,
): boolean {
  if (sectionLower === 'include' || sectionLower === 'includeif' || sectionLower === 'filter') {
    return true;
  }
  if (sectionLower === 'core') {
    return DANGEROUS_GIT_CORE_KEYS.has(keyLower);
  }
  if (sectionLower === 'diff') {
    return DANGEROUS_GIT_DIFF_KEYS.has(keyLower);
  }
  if (sectionLower === 'submodule') {
    return keyLower === 'update';
  }
  if (sectionLower === 'credential') {
    return keyLower === 'helper' || keyLower === 'askpass';
  }
  if (sectionLower === 'pager') {
    return true;
  }
  if (sectionLower === 'sequence') {
    return keyLower === 'editor';
  }
  if (sectionLower === 'alias') {
    return value.trimStart().startsWith('!');
  }
  if (sectionLower === 'gpg') {
    return keyLower === 'program';
  }
  if (sectionLower === 'merge') {
    return keyLower === 'driver';
  }
  return false;
}

function hasDangerousGitConfig(
  content: string,
  mode: 'config' | 'gitmodules',
): boolean {
  if (content.includes('\0')) {
    return true;
  }

  let section = '';
  let index = 0;
  const len = content.length;

  const skipHorizontalSpace = (): void => {
    while (index < len && (content[index] === ' ' || content[index] === '\t')) {
      index += 1;
    }
  };

  const skipToLineEnd = (): void => {
    while (index < len && content[index] !== '\n') {
      index += 1;
    }
  };

  while (index < len) {
    while (index < len && (content[index] === ' ' || content[index] === '\t' || content[index] === '\r' || content[index] === '\n')) {
      index += 1;
    }
    if (index >= len) break;

    const ch = content[index]!;
    if (ch === '#' || ch === ';') {
      skipToLineEnd();
      continue;
    }

    if (ch === '[') {
      index += 1;
      const nameStart = index;
      while (
        index < len
        && content[index] !== ']'
        && content[index] !== '"'
        && content[index] !== ' '
        && content[index] !== '\t'
        && content[index] !== '\r'
        && content[index] !== '\n'
      ) {
        index += 1;
      }
      const rawName = content.slice(nameStart, index);
      if (!rawName) return true;

      skipHorizontalSpace();
      let hasQuotedSubsection = false;
      if (index < len && content[index] === '"') {
        hasQuotedSubsection = true;
        index += 1;
        let closed = false;
        while (index < len) {
          const subCh = content[index]!;
          if (subCh === '\\') {
            index += 2;
            continue;
          }
          if (subCh === '"') {
            index += 1;
            closed = true;
            break;
          }
          if (subCh === '\n' || subCh === '\r') {
            return true;
          }
          index += 1;
        }
        if (!closed) return true;
        skipHorizontalSpace();
      }

      if (index >= len || content[index] !== ']') {
        return true;
      }
      index += 1;

      const dotIndex = !hasQuotedSubsection ? rawName.indexOf('.') : -1;
      section = (dotIndex >= 0 ? rawName.slice(0, dotIndex) : rawName).toLowerCase();
      if (section === 'include' || section === 'includeif' || section === 'filter') {
        return true;
      }
      continue;
    }

    if (!section) {
      return true;
    }

    const keyStart = index;
    while (
      index < len
      && content[index] !== '='
      && content[index] !== '\n'
      && content[index] !== '\r'
      && content[index] !== '#'
      && content[index] !== ';'
      && content[index] !== '['
    ) {
      index += 1;
    }
    const keyLower = content.slice(keyStart, index).trim().toLowerCase();
    if (!keyLower) {
      return true;
    }

    let value = 'true';
    if (index < len && content[index] === '=') {
      index += 1;
      skipHorizontalSpace();
      let parsed = '';
      let inQuotes = false;
      while (index < len) {
        const valCh = content[index]!;
        if (valCh === '\\') {
          if (content[index + 1] === '\n') {
            index += 2;
            continue;
          }
          if (content[index + 1] === '\r' && content[index + 2] === '\n') {
            index += 3;
            continue;
          }
          if (inQuotes && index + 1 < len) {
            const next = content[index + 1]!;
            if (next === 'n') parsed += '\n';
            else if (next === 't') parsed += '\t';
            else if (next === 'b') parsed += '\b';
            else parsed += next;
            index += 2;
            continue;
          }
          parsed += valCh;
          index += 1;
          continue;
        }
        if (valCh === '"') {
          inQuotes = !inQuotes;
          index += 1;
          continue;
        }
        if (!inQuotes && (valCh === '\n' || valCh === '\r' || valCh === '#' || valCh === ';')) {
          break;
        }
        parsed += valCh;
        index += 1;
      }
      if (inQuotes) {
        return true;
      }
      value = parsed.trim();
    }

    if (mode === 'gitmodules') {
      const trimmedVal = value.trimStart();
      if (
        keyLower === 'update'
        || trimmedVal.startsWith('!')
        || /^ext::/i.test(trimmedVal)
        || isDangerousGitConfigEntry(section, keyLower, value)
      ) {
        return true;
      }
    } else if (isDangerousGitConfigEntry(section, keyLower, value)) {
      return true;
    }
  }

  return false;
}

function readRegularFileBounded(filePath: string, maxBytes: number): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
    return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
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

function isGitmodulesSafe(gitmodulesPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(gitmodulesPath);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GIT_CONFIG_BYTES) {
    return false;
  }
  let content: string;
  try {
    content = fs.readFileSync(gitmodulesPath, 'utf8');
  } catch {
    return false;
  }
  return !hasDangerousGitConfig(content, 'gitmodules');
}

function isGitDirectorySafe(gitDir: string, visited = new Set<string>()): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(gitDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }

  let canonicalDir: string;
  try {
    canonicalDir = normalizePathKey(fs.realpathSync.native(gitDir));
  } catch {
    return false;
  }
  if (visited.has(canonicalDir)) {
    return true;
  }
  visited.add(canonicalDir);

  // Reject any repository with a worktree-specific config override file.
  try {
    fs.lstatSync(path.join(gitDir, 'config.worktree'));
    return false;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return false;
    }
  }

  // Inspect <gitDir>/config if present.
  const configPath = path.join(gitDir, 'config');
  let configExists = false;
  try {
    const configStat = fs.lstatSync(configPath);
    if (configStat.isSymbolicLink() || !configStat.isFile() || configStat.size > MAX_GIT_CONFIG_BYTES) {
      return false;
    }
    configExists = true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return false;
    }
  }
  if (configExists) {
    const configContent = readRegularFileBounded(configPath, MAX_GIT_CONFIG_BYTES);
    if (configContent === null || hasDangerousGitConfig(configContent, 'config')) {
      return false;
    }
  }

  // Inspect linked commondir (used by worktrees) if present.
  const commonDirPointer = path.join(gitDir, 'commondir');
  let hasCommonDir = false;
  try {
    const commonStat = fs.lstatSync(commonDirPointer);
    if (commonStat.isSymbolicLink() || !commonStat.isFile() || commonStat.size > MAX_GITFILE_BYTES) {
      return false;
    }
    hasCommonDir = true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return false;
    }
  }
  if (hasCommonDir) {
    const pointerContent = readRegularFileBounded(commonDirPointer, MAX_GITFILE_BYTES);
    const rawCommon = pointerContent?.split(/\r?\n/, 1)[0]?.trim();
    if (!rawCommon || rawCommon.includes('\0')) {
      return false;
    }
    if (!path.isAbsolute(rawCommon) && hasRelativeSymlinkHop(gitDir, rawCommon)) {
      return false;
    }
    const commonGitDir = path.resolve(gitDir, rawCommon);
    if (!isGitDirectorySafe(commonGitDir, visited)) {
      return false;
    }
  }

  return true;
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
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return false;
      }
    }

    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        return false;
      }
      if (stat.isDirectory()) {
        return isGitDirectorySafe(dotGitPath)
          && isGitmodulesSafe(path.join(current, '.gitmodules'));
      }
      if (stat.isFile()) {
        const gitfileContent = readRegularFileBounded(dotGitPath, MAX_GITFILE_BYTES);
        if (gitfileContent === null || gitfileContent.includes('\0')) {
          return false;
        }
        const firstLine = gitfileContent.split(/\r?\n/, 1)[0] ?? '';
        const match = /^gitdir:[ \t]*(.+)$/i.exec(firstLine);
        const rawTarget = match?.[1]?.trim();
        if (!rawTarget) {
          return false;
        }
        if (!path.isAbsolute(rawTarget) && hasRelativeSymlinkHop(current, rawTarget)) {
          return false;
        }
        const targetGitDir = path.resolve(current, rawTarget);
        return isGitDirectorySafe(targetGitDir)
          && isGitmodulesSafe(path.join(current, '.gitmodules'));
      }
      return false;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
  }
}

function isGitStageRepoSafe(argv: readonly string[], currentCwd: string): boolean {
  let gitCwd = currentCwd;
  let explicitGitDir: string | undefined;
  let explicitWorkTree: string | undefined;
  let index = 1;

  while (index < argv.length && argv[index]!.startsWith('-')) {
    const token = argv[index]!;
    const lower = token.toLowerCase();

    if (token === '-C') {
      const value = argv[index + 1];
      if (!value) return false;
      const next = resolveStaticDir(value, gitCwd);
      if (!next) return false;
      gitCwd = next;
      index += 2;
      continue;
    }
    if (token.startsWith('-C') && token.length > 2) {
      const next = resolveStaticDir(token.slice(2), gitCwd);
      if (!next) return false;
      gitCwd = next;
      index += 1;
      continue;
    }
    if (lower === '--git-dir') {
      const value = argv[index + 1];
      if (!value) return false;
      const resolved = resolveStaticDir(value, gitCwd);
      if (!resolved) return false;
      explicitGitDir = resolved;
      index += 2;
      continue;
    }
    if (lower.startsWith('--git-dir=')) {
      const resolved = resolveStaticDir(token.slice('--git-dir='.length), gitCwd);
      if (!resolved) return false;
      explicitGitDir = resolved;
      index += 1;
      continue;
    }
    if (lower === '--work-tree') {
      const value = argv[index + 1];
      if (!value) return false;
      const resolved = resolveStaticDir(value, gitCwd);
      if (!resolved) return false;
      explicitWorkTree = resolved;
      index += 2;
      continue;
    }
    if (lower.startsWith('--work-tree=')) {
      const resolved = resolveStaticDir(token.slice('--work-tree='.length), gitCwd);
      if (!resolved) return false;
      explicitWorkTree = resolved;
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_OTHER_VALUE_OPTIONS.has(lower)) {
      if (argv[index + 1] === undefined) return false;
      index += 2;
      continue;
    }
    index += 1;
  }

  if (argv[index]?.toLowerCase() === 'submodule') {
    return false;
  }

  if (explicitGitDir !== undefined) {
    if (!isGitDirectorySafe(explicitGitDir)) {
      return false;
    }
    const workTreeForModules = explicitWorkTree ?? gitCwd;
    return isGitmodulesSafe(path.join(workTreeForModules, '.gitmodules'));
  }

  if (!isGitRepoAtStartDirSafe(gitCwd)) {
    return false;
  }
  if (explicitWorkTree !== undefined && !isGitmodulesSafe(path.join(explicitWorkTree, '.gitmodules'))) {
    return false;
  }
  return true;
}

function tokenizeBackslashPreservingStages(command: string): string[][] {
  const stages: string[][] = [];
  let words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: '"' | "'" | undefined;

  const finishWord = (): void => {
    if (!inWord) return;
    words.push(current);
    current = '';
    inWord = false;
  };
  const finishStage = (): void => {
    finishWord();
    if (words.length > 0) {
      stages.push(words);
      words = [];
    }
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else if (quote === '"' && ch === '\\' && command[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '#' && !inWord) {
      while (index < command.length && command[index] !== '\n') {
        index += 1;
      }
      finishStage();
      continue;
    }
    if (ch === '>' && command[index + 1] === '&') {
      inWord = true;
      current += '>&';
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inWord = true;
      quote = ch;
    } else if (ch === '|' || ch === '&' || ch === ';' || ch === '\n' || ch === '\r') {
      finishStage();
    } else if (ch === ' ' || ch === '\t') {
      finishWord();
    } else {
      inWord = true;
      current += ch;
    }
  }
  if (quote !== undefined) return [];
  finishStage();
  return stages;
}

function validateStageSequence(
  stages: readonly (readonly string[])[],
  executionCwd: string,
  checkWindowsPathext: boolean,
  windowsExts: readonly string[],
  dirEntryCache: Map<string, Set<string> | null>,
): boolean {
  let currentCwd = path.resolve(executionCwd);

  for (const argv of stages) {
    if (argv.length === 0) continue;
    if (hasDangerousStageGitEnvPrefix(argv)) {
      return false;
    }

    const rawExecutable = argv[0]!;
    if (rawExecutable.toLowerCase() === 'cd' && argv.length >= 2) {
      const nextCwd = resolveCdTarget(argv, currentCwd);
      if (nextCwd === null) {
        return false;
      }
      currentCwd = nextCwd;
      continue;
    }

    if (
      checkWindowsPathext
      && isCommandShadowedInWindowsCwd(rawExecutable, currentCwd, windowsExts, dirEntryCache)
    ) {
      return false;
    }

    if (commandName(rawExecutable) === 'git') {
      if (hasDangerousProcessGitEnv(currentCwd, checkWindowsPathext, windowsExts, dirEntryCache)) {
        return false;
      }
      if (!isGitStageRepoSafe(argv, currentCwd)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Verify that an already syntax-validated read-only bash command is free of
 * runtime execution hazards (Windows PATHEXT shadowing, Git config/env exploits).
 */
export function isBashReadCommandRuntimeSafe(
  command: string,
  executionCwd: string,
): boolean {
  const trimmed = command.trim();
  const tree = parseBashCommand(trimmed);
  if (tree.unparseable || tree.statements.length === 0) {
    return false;
  }

  const checkWindowsPathext = process.platform === 'win32';
  const windowsExts = checkWindowsPathext ? getWindowsPathExts() : [];
  const dirEntryCache = new Map<string, Set<string> | null>();

  // On Windows, shell-quote strips POSIX backslash escapes (e.g. `cd a\b` -> `cd ab`).
  // Use backslash-preserving tokenization when the command contains `\`.
  const stages: readonly (readonly string[])[] = checkWindowsPathext && trimmed.includes('\\')
    ? tokenizeBackslashPreservingStages(trimmed)
    : tree.statements.flatMap((stmt) => stmt.stages.map((stage) => stage.argv));

  if (stages.length === 0) {
    return false;
  }

  return validateStageSequence(stages, executionCwd, checkWindowsPathext, windowsExts, dirEntryCache);
}
