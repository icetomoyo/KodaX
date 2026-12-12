/**
 * Session root lists (`writableRoots` and `readOnlyRoots`), chosen by the owner
 * on the Host's machine. Each entry must be an existing absolute directory that
 * neither is nor holds a place KodaX protects: the filesystem root, the user
 * home, a KodaX home, or the native text state. Inside a KodaX home only the
 * directories the agent already writes on its own qualify (ADR-091), such as
 * `wikis/<id>`; state that only KodaX or the user may change stays out.
 */
import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getActiveAgentHomes, getAgentConfigHome, isPathInsideDirectory } from '@kodax-ai/agent';
import { isAutoWritableAgentHomePath, isGovernedMemoryMutationTarget } from '@kodax-ai/coding';

import { trustedTextNativeArtifactStateRoots } from './windows-native-artifacts.js';

/** Each root widens the shell sandbox, whose Windows setup grants access root by root. */
export const MAX_WRITABLE_ROOTS = 16;
export const MAX_READ_ONLY_ROOTS = MAX_WRITABLE_ROOTS;
export const MAX_SKILL_DIRS = MAX_WRITABLE_ROOTS;

export interface SessionRootConflictOptions {
  readonly workspaceRoot?: string;
  readonly writableRoots?: readonly string[];
  readonly readOnlyRoots?: readonly string[];
}

export interface SessionRootSettings {
  readonly writableRoots?: readonly string[];
  readonly readOnlyRoots?: readonly string[];
}

export interface UsableSessionRoots {
  readonly writableRoots: string[];
  readonly readOnlyRoots: string[];
}

function canonical(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function invalidParams(message: string): Error {
  return Object.assign(new Error(message), { code: 'invalid_params' as const });
}

/** Why a directory may not be configured as a Session root, or undefined when it may. */
function sessionRootRefusal(root: string): string | undefined {
  if (!path.isAbsolute(root)) return `${root} is not an absolute path.`;
  try {
    if (!statSync(root).isDirectory()) return `${root} is not an existing directory.`;
  } catch {
    return `${root} is not an existing directory.`;
  }
  const target = canonical(root);
  if (path.parse(target).root === target) return `${root} is a protected location: the filesystem root.`;
  if (isPathInsideDirectory(canonical(os.homedir()), target)) {
    return `${root} is a protected location: it holds the user home.`;
  }
  const nativeState = trustedTextNativeArtifactStateRoots().map(canonical);
  if (nativeState.some(state => isPathInsideDirectory(state, target) || isPathInsideDirectory(target, state))) {
    return `${root} is a protected location: it overlaps KodaX state.`;
  }
  const homes = [getAgentConfigHome(), ...getActiveAgentHomes()].map(canonical);
  if (homes.some(home => isPathInsideDirectory(home, target) || !agentHomeAllows(target, home))) {
    return `${root} is a protected location: it overlaps KodaX state.`;
  }
  return undefined;
}

/**
 * A directory inside a KodaX home qualifies only when the agent may write it
 * without approval, and it holds no memory store, which only the memory tool may change.
 */
function agentHomeAllows(target: string, home: string): boolean {
  if (!isPathInsideDirectory(target, home)) return true;
  return isAutoWritableAgentHomePath(target, home) && !isGovernedMemoryMutationTarget(target, target, home, true);
}

function normalizeSessionRoots(value: unknown, field: 'writableRoots' | 'readOnlyRoots' | 'skillDirs', maxRoots: number): string[] {
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    throw invalidParams(`${field} must be a list of absolute directory paths.`);
  }
  for (const [index, root] of value.entries()) {
    const refusal = sessionRootRefusal(root);
    if (refusal !== undefined) throw invalidParams(`${field}[${index}]: ${refusal}`);
  }
  const roots = [...new Set(value.map(entry => path.resolve(entry)))];
  if (roots.length > maxRoots) {
    throw invalidParams(`${field} holds at most ${maxRoots} directories.`);
  }
  return roots;
}

/** Checks a requested writable root list; a list the client got wrong fails with `invalid_params`. */
export function normalizeWritableRoots(value: unknown): string[] {
  return normalizeSessionRoots(value, 'writableRoots', MAX_WRITABLE_ROOTS);
}

/** Validate discovery roots without granting the Session a writable sandbox mount. */
export function normalizeSkillDirs(value: unknown): string[] {
  return normalizeSessionRoots(value, 'skillDirs', MAX_SKILL_DIRS);
}

/** Checks a requested read-only root list; a list the client got wrong fails with `invalid_params`. */
export function normalizeReadOnlyRoots(value: unknown): string[] {
  return normalizeSessionRoots(value, 'readOnlyRoots', MAX_READ_ONLY_ROOTS);
}

/**
 * Why a read-only root conflicts with the Session workspace, writable roots, or
 * sandbox temp directory, or undefined when compatible. Sandbox write denies win
 * over grants inside them, so none of those may equal or lie inside a
 * `readOnlyRoot`; the reverse (carving a read-only hole inside
 * `workspaceRoot` or a `writableRoot`) is allowed.
 */
function readOnlyRootConflict(
  readOnlyRoot: string,
  options?: { readonly workspaceRoot?: string; readonly writableRoots?: readonly string[] },
): string | undefined {
  const canonicalReadOnly = canonical(readOnlyRoot);
  if (options?.workspaceRoot !== undefined && isPathInsideDirectory(canonical(options.workspaceRoot), canonicalReadOnly)) {
    return `readOnlyRoots entry ${readOnlyRoot} cannot equal or contain the session workspace root (${options.workspaceRoot}).`;
  }
  for (const writableRoot of options?.writableRoots ?? []) {
    if (isPathInsideDirectory(canonical(writableRoot), canonicalReadOnly)) {
      return `writableRoots entry ${writableRoot} cannot equal or be inside readOnlyRoots entry ${readOnlyRoot}.`;
    }
  }
  const temp = sandboxTempWriteRoots().find(candidate => isPathInsideDirectory(candidate, canonicalReadOnly));
  if (temp !== undefined) {
    return `readOnlyRoots entry ${readOnlyRoot} cannot equal or contain the temporary directory (${temp}) that sandboxed commands write to.`;
  }
  return undefined;
}

/**
 * The temporary directories the shell sandbox grants write to, mirroring its
 * setup: one KodaX directory under the temp dir on Windows, the temp dirs on POSIX.
 */
function sandboxTempWriteRoots(): string[] {
  if (process.platform === 'win32') return [path.join(canonical(os.tmpdir()), 'kodax-sandbox')];
  const candidates = [os.tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR, '/tmp', '/var/tmp'];
  return [...new Set(candidates.filter((entry): entry is string => !!entry && path.isAbsolute(entry)).map(canonical))];
}

/** Rejects conflicting combinations of `readOnlyRoots`, `writableRoots`, and `workspaceRoot` with `invalid_params`. */
export function assertSessionRootsCompatible(options: SessionRootConflictOptions): void {
  const readOnlyRoots = options.readOnlyRoots ?? [];
  for (const readOnlyRoot of readOnlyRoots) {
    const conflict = readOnlyRootConflict(readOnlyRoot, options);
    if (conflict !== undefined) throw invalidParams(conflict);
  }
}

/** The stored roots a Run may use when it starts: one removed or now protected since it was chosen is left out. */
export function usableWritableRoots(roots: readonly string[] | undefined): string[] {
  return (roots ?? []).filter(root => sessionRootRefusal(root) === undefined);
}

/** The stored skill directories a Session may discover from: one removed or now protected since it was chosen is left out. */
export function usableSkillDirs(dirs: readonly string[] | undefined): string[] {
  const usable: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs ?? []) {
    if (sessionRootRefusal(dir) !== undefined) continue;
    const resolved = canonical(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    usable.push(resolved);
    if (usable.length >= MAX_SKILL_DIRS) break;
  }
  return usable;
}

/** The stored read-only roots a Run may use when it starts: one removed, now protected, or now conflicting is left out. */
export function usableReadOnlyRoots(
  roots: readonly string[] | undefined,
  options?: { readonly workspaceRoot?: string; readonly writableRoots?: readonly string[] },
): string[] {
  return (roots ?? []).filter(
    root => sessionRootRefusal(root) === undefined && readOnlyRootConflict(root, options) === undefined,
  );
}

/** Resolves both stored Session root lists for a Run, dropping removed, protected, or conflicting entries. */
export function usableSessionRoots(
  settings: SessionRootSettings,
  workspaceRoot?: string,
): UsableSessionRoots {
  const writableRoots = usableWritableRoots(settings.writableRoots);
  const readOnlyRoots = usableReadOnlyRoots(settings.readOnlyRoots, {
    workspaceRoot,
    writableRoots,
  });
  return { writableRoots, readOnlyRoots };
}
