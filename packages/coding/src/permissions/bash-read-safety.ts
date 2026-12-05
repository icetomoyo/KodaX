/**
 * Internal runtime-safety guards for `isBashReadCommandAutoAllowed` (FEATURE_328 S1).
 *
 * Keeps `permission.ts` focused while hardening auto-allowed read commands against
 * Windows PATHEXT current-directory shadowing and Git external-command exploits.
 */

import fs from 'fs';
import path from 'path';
import { parseBashCommand } from './bash-ast.js';
import {
  hasDangerousProcessGitEnv,
  hasDangerousStageGitEnvPrefix,
  isGitStageRepoSafe,
  resolveStaticDir,
} from './git-read-safety.js';

const DEFAULT_WINDOWS_PATHEXT = [
  '.com', '.exe', '.bat', '.cmd', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.msc', '.ps1',
] as const;

interface WindowsShadowContext {
  readonly enabled: boolean;
  readonly exts: readonly string[];
  readonly dirEntryCache: Map<string, Set<string> | null>;
}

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

function createWindowsShadowContext(): WindowsShadowContext {
  const enabled = process.platform === 'win32';
  return {
    enabled,
    exts: enabled ? getWindowsPathExts() : [],
    dirEntryCache: new Map<string, Set<string> | null>(),
  };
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
  shadow: WindowsShadowContext,
): boolean {
  if (!shadow.enabled || !rawCommand || /[\\/]/.test(rawCommand) || rawCommand.startsWith('$')) {
    return false;
  }
  const entries = readDirectoryNonDirLowerNames(cwd, shadow.dirEntryCache);
  if (entries === null) {
    return true;
  }
  const lower = rawCommand.toLowerCase();
  if (shadow.exts.some((ext) => lower.endsWith(ext)) && entries.has(lower)) {
    return true;
  }
  return shadow.exts.some((ext) => entries.has(`${lower}${ext}`));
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
      while (index < command.length && command[index] !== '\n') index += 1;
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
  shadow: WindowsShadowContext,
): boolean {
  let currentCwd = path.resolve(executionCwd);
  const isShadowed = (cmd: string, dir: string): boolean => isCommandShadowedInWindowsCwd(cmd, dir, shadow);

  for (const argv of stages) {
    if (argv.length === 0) continue;
    if (hasDangerousStageGitEnvPrefix(argv)) {
      return false;
    }

    const rawExecutable = argv[0]!;
    if (rawExecutable.toLowerCase() === 'cd' && argv.length >= 2) {
      const nextCwd = resolveCdTarget(argv, currentCwd);
      if (nextCwd === null) return false;
      currentCwd = nextCwd;
      continue;
    }

    if (isShadowed(rawExecutable, currentCwd)) {
      return false;
    }

    if (commandName(rawExecutable) === 'git') {
      if (hasDangerousProcessGitEnv(currentCwd, isShadowed) || !isGitStageRepoSafe(argv, currentCwd)) {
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

  const shadow = createWindowsShadowContext();
  // On Windows, shell-quote strips POSIX backslash escapes (e.g. `cd a\b` -> `cd ab`).
  // Use backslash-preserving tokenization when the command contains `\`.
  const stages: readonly (readonly string[])[] = shadow.enabled && trimmed.includes('\\')
    ? tokenizeBackslashPreservingStages(trimmed)
    : tree.statements.flatMap((stmt) => stmt.stages.map((stage) => stage.argv));

  return stages.length > 0 && validateStageSequence(stages, executionCwd, shadow);
}
