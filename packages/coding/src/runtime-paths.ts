import fs from 'fs';
import os from 'os';
import path from 'path';
import type { KodaXContextOptions, KodaXToolExecutionContext } from './types.js';

type RuntimePathContext =
  | Pick<KodaXContextOptions, 'executionCwd' | 'gitRoot'>
  | Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>
  | undefined
  | null;

export function resolveExecutionCwd(context?: RuntimePathContext): string {
  return path.resolve(context?.executionCwd ?? context?.gitRoot ?? process.cwd());
}

export function expandHomePath(targetPath: string): string {
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

const TEMP_ALIASES = [/^%temp%/i, /^%tmp%/i, /^\$env:temp\b/i, /^\$env:tmp\b/i, /^\$tmpdir\b/i, /^\$temp\b/i, /^\$tmp\b/i];

/** `~` and the system temp aliases, expanded the same way for permission checks and file tools. */
export function expandToolPathAliases(targetPath: string): string {
  const expanded = expandHomePath(targetPath);
  const alias = TEMP_ALIASES.find((pattern) => pattern.test(expanded));
  return alias === undefined ? expanded : expanded.replace(alias, os.tmpdir());
}

export function resolveExecutionPath(targetPath: string, context?: RuntimePathContext): string {
  const baseDir = resolveExecutionCwd(context);
  const expanded = expandToolPathAliases(targetPath);
  return expandWindowsShortNames(path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded));
}

const SHORT_NAME_COMPONENT = /~[0-9]/;

/**
 * Replace each 8.3 component (`RUNNER~1`) with its long name. Windows TEMP is
 * often a short path, and the trusted text host refuses 8.3 components because
 * they can alias protected names. Only an existing entry that is not a link is
 * renamed, so no link is followed; anything else stays for the host to refuse.
 */
function expandWindowsShortNames(resolved: string): string {
  if (process.platform !== 'win32' || !SHORT_NAME_COMPONENT.test(resolved)) return resolved;
  const { root } = path.parse(resolved);
  let current = root;
  for (const component of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    const next = path.join(current, component);
    current = SHORT_NAME_COMPONENT.test(component) ? path.join(current, longNameOf(next) ?? component) : next;
  }
  return current;
}

function longNameOf(entry: string): string | undefined {
  try {
    return fs.lstatSync(entry).isSymbolicLink() ? undefined : path.basename(fs.realpathSync.native(entry));
  } catch {
    return undefined;
  }
}

/**
 * Resolve a repository-tool target, refusing paths outside the execution
 * directory and its Git root. Repo tools derive their workspace from the
 * target, so an outside path would analyze an unrelated directory.
 */
export function resolveWorkspaceTargetPath(targetPath: string | undefined, context?: RuntimePathContext): string {
  const resolved = resolveExecutionPathOrCwd(targetPath, context);
  const boundaries = [resolveExecutionCwd(context), ...(context?.gitRoot ? [path.resolve(context.gitRoot)] : [])];
  if (!boundaries.some((boundary) => isInsideDirectory(resolved, boundary))) {
    throw new Error(`target_path must stay inside the workspace: ${targetPath}`);
  }
  return resolved;
}

// Kept local: importing @kodax-ai/agent here would load the whole agent package
// into every file tool, including the bounded-heap read path.
function isInsideDirectory(target: string, directory: string): boolean {
  const relative = path.relative(directory, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function resolveExecutionPathOrCwd(targetPath: string | undefined, context?: RuntimePathContext): string {
  if (!targetPath || !targetPath.trim()) {
    return resolveExecutionCwd(context);
  }

  return resolveExecutionPath(targetPath, context);
}
