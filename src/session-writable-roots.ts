/**
 * Directories outside the project that a Session may write to, chosen by the
 * owner on the Host's machine. Each must be an existing absolute directory that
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

function canonical(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** Why a directory may not be writable for a Session, or undefined when it may. */
function writableRootRefusal(root: string): string | undefined {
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

/** Checks a requested list; a list the client got wrong fails with `invalid_params`. */
export function normalizeWritableRoots(value: unknown): string[] {
  const invalid = (message: string): Error => Object.assign(new Error(message), { code: 'invalid_params' as const });
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    throw invalid('writableRoots must be a list of absolute directory paths.');
  }
  for (const [index, root] of value.entries()) {
    const refusal = writableRootRefusal(root);
    if (refusal !== undefined) throw invalid(`writableRoots[${index}]: ${refusal}`);
  }
  const roots = [...new Set(value.map(entry => path.resolve(entry)))];
  if (roots.length > MAX_WRITABLE_ROOTS) {
    throw invalid(`writableRoots holds at most ${MAX_WRITABLE_ROOTS} directories.`);
  }
  return roots;
}

/** The stored roots a Run may use when it starts: one removed or now protected since it was chosen is left out. */
export function usableWritableRoots(roots: readonly string[] | undefined): string[] {
  return (roots ?? []).filter(root => writableRootRefusal(root) === undefined);
}
