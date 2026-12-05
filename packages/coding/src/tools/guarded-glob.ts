/**
 * Guarded glob traversal shared by `toolGlob` and `toolGrep`.
 *
 * Enforces `path:read` (`kind: 'directory'`) BEFORE `fs.readdir` expands any
 * directory, so denied subtrees are pruned before recursion, and enforces both
 * uncached ancestor directories and `kind: 'file'` admission on candidates.
 */

import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { glob as globAsync } from 'glob';
import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionCwd } from '../runtime-paths.js';
import {
  checkReadablePathEntry,
  hasReadablePathGuard,
  resolveRealBaseDir,
} from './readable-path-guard.js';

export type DirectoryDecisionCache = Map<string, boolean | Promise<boolean>>;

export interface GuardedGlobOptions {
  readonly pattern: string;
  readonly cwd: string;
  readonly ignore: readonly string[];
  readonly ctx: KodaXToolExecutionContext;
  /** When false, caller validates candidate files itself (e.g. `toolGrep` accounting). */
  readonly admitFiles?: boolean;
}

export interface GuardedGlobResult {
  readonly files: string[];
  readonly baseDir: string;
  readonly realBaseDir: string;
  readonly dirDecisionCache: DirectoryDecisionCache;
  readonly baseDirectoryDenied: boolean;
}

function checkCachedDirectory(
  ctx: KodaXToolExecutionContext,
  dirPath: string,
  baseDir: string,
  realBaseDir: string,
  cache: DirectoryDecisionCache,
): boolean | Promise<boolean> {
  const resolvedDir = nodePath.resolve(dirPath);
  const cached = cache.get(resolvedDir);
  if (cached !== undefined) return cached;

  const decision = checkReadablePathEntry(ctx, resolvedDir, 'directory', {
    baseDir,
    realBaseDir,
  });
  cache.set(resolvedDir, decision);
  return decision;
}

function collectIntermediateAncestors(filePath: string, baseDir: string): string[] {
  const resolvedBase = nodePath.resolve(baseDir);
  const relative = nodePath.relative(resolvedBase, nodePath.dirname(nodePath.resolve(filePath)));
  if (!relative || relative === '.' || relative.startsWith('..') || nodePath.isAbsolute(relative)) {
    return [];
  }
  const parts = relative.split(nodePath.sep).filter(Boolean);
  const ancestors: string[] = [];
  let current = resolvedBase;
  for (const part of parts) {
    current = nodePath.join(current, part);
    ancestors.push(current);
  }
  return ancestors;
}

/**
 * Admit a candidate file returned by glob traversal: checks any uncached
 * intermediate ancestor directories inside `baseDir` (`kind: 'directory'`, e.g.
 * for literal patterns where glob uses `lstat` instead of `readdir`) and then
 * checks the file itself (`kind: 'file'`, including symlink realpath).
 */
export async function admitGuardedCandidateFile(
  ctx: KodaXToolExecutionContext,
  filePath: string,
  baseDir: string,
  realBaseDir: string,
  dirDecisionCache: DirectoryDecisionCache,
): Promise<boolean> {
  if (!hasReadablePathGuard(ctx)) {
    return true;
  }

  for (const ancestor of collectIntermediateAncestors(filePath, baseDir)) {
    const dirAllowed = await checkCachedDirectory(ctx, ancestor, baseDir, realBaseDir, dirDecisionCache);
    if (!dirAllowed) return false;
  }

  return await checkReadablePathEntry(ctx, filePath, 'file', {
    baseDir,
    realBaseDir,
  });
}

export async function globGuardedFiles(options: GuardedGlobOptions): Promise<GuardedGlobResult> {
  const { pattern, ignore, ctx, admitFiles = true } = options;
  const baseDir = nodePath.resolve(options.cwd);
  const dirDecisionCache: DirectoryDecisionCache = new Map();

  if (!hasReadablePathGuard(ctx)) {
    const files = await globAsync(pattern, {
      cwd: baseDir,
      nodir: true,
      absolute: true,
      ignore: [...ignore],
    });
    return {
      files,
      baseDir,
      realBaseDir: baseDir,
      dirDecisionCache,
      baseDirectoryDenied: false,
    };
  }

  const realBaseDir = resolveRealBaseDir(baseDir);
  const executionBaseDir = resolveExecutionCwd(ctx);
  const baseAllowed = await checkReadablePathEntry(ctx, baseDir, 'directory', {
    baseDir: executionBaseDir,
  });
  dirDecisionCache.set(baseDir, baseAllowed);
  if (!baseAllowed) {
    return {
      files: [],
      baseDir,
      realBaseDir,
      dirDecisionCache,
      baseDirectoryDenied: true,
    };
  }

  const guardedFs = {
    ...nodeFs,
    readdir(
      dirPath: string,
      readdirOptions: { withFileTypes: true },
      callback: (error: NodeJS.ErrnoException | null, entries?: nodeFs.Dirent[]) => void,
    ): void {
      const decision = checkCachedDirectory(ctx, dirPath, baseDir, realBaseDir, dirDecisionCache);
      if (typeof decision === 'boolean') {
        if (!decision) {
          callback(null, []);
          return;
        }
        nodeFs.readdir(dirPath, readdirOptions, callback);
        return;
      }
      void decision.then(
        (allowed) => {
          if (!allowed) {
            callback(null, []);
            return;
          }
          nodeFs.readdir(dirPath, readdirOptions, callback);
        },
        () => {
          callback(null, []);
        },
      );
    },
    promises: {
      ...nodeFs.promises,
      readdir(
        dirPath: string,
        readdirOptions: { withFileTypes: true },
      ): Promise<nodeFs.Dirent[]> {
        const decision = checkCachedDirectory(ctx, dirPath, baseDir, realBaseDir, dirDecisionCache);
        if (typeof decision === 'boolean') {
          if (!decision) return Promise.resolve([]);
          return nodeFs.promises.readdir(dirPath, readdirOptions);
        }
        return decision.then(
          (allowed) => (allowed ? nodeFs.promises.readdir(dirPath, readdirOptions) : []),
          () => [],
        );
      },
    },
  };

  const rawFiles = await globAsync(pattern, {
    cwd: baseDir,
    nodir: true,
    absolute: true,
    ignore: [...ignore],
    fs: guardedFs,
  });

  if (!admitFiles) {
    return {
      files: rawFiles,
      baseDir,
      realBaseDir,
      dirDecisionCache,
      baseDirectoryDenied: false,
    };
  }

  const admitted: string[] = [];
  for (const file of rawFiles) {
    if (await admitGuardedCandidateFile(ctx, file, baseDir, realBaseDir, dirDecisionCache)) {
      admitted.push(file);
    }
  }

  return {
    files: admitted,
    baseDir,
    realBaseDir,
    dirDecisionCache,
    baseDirectoryDenied: false,
  };
}
