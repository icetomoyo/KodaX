/**
 * Readable-path guard helper shared by `read`, `glob`, and `grep`.
 *
 * Kept free of heavy runtime / `@kodax-ai/agent` imports so `read.ts` retains
 * its bounded-heap startup footprint.
 */

import nodeFs from 'node:fs';
import nodePath from 'node:path';
import type { KodaXToolExecutionContext } from '../types.js';
import {
  hasActivePathReadHandlers,
  invokeActivePathReadBridge,
  isPromiseLike,
  type PathReadBridgeVerdict,
} from '../extensions/path-read-bridge.js';

export type ReadablePathKind = 'file' | 'directory';

export interface ReadablePathCheckOptions {
  readonly baseDir?: string;
  readonly realBaseDir?: string;
}

function normalizeForComparison(targetPath: string): string {
  const resolved = nodePath.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(left: string, right: string): boolean {
  return normalizeForComparison(left) === normalizeForComparison(right);
}

function isInsideDirectory(target: string, directory: string): boolean {
  const normalizedTarget = normalizeForComparison(target);
  const normalizedDir = normalizeForComparison(directory);
  const relative = nodePath.relative(normalizedDir, normalizedTarget);
  return relative === '' || (!relative.startsWith('..') && !nodePath.isAbsolute(relative));
}

/**
 * The native call expands Windows 8.3 short names, which the JS walk keeps,
 * so policy sees the long name. Some filesystems reject the native call; the
 * JS walk then answers rather than failing closed on a readable path.
 */
function realpathPreferNative(target: string): string {
  try {
    return nodeFs.realpathSync.native(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw error;
    return nodeFs.realpathSync(target);
  }
}

export function resolveRealBaseDir(baseDir: string): string {
  const resolved = nodePath.resolve(baseDir);
  try {
    return realpathPreferNative(resolved);
  } catch {
    return resolved;
  }
}

export function hasReadablePathGuard(ctx: KodaXToolExecutionContext): boolean {
  return (
    ctx.assertReadablePathEntry !== undefined
    || ctx.assertReadablePath !== undefined
    || hasActivePathReadHandlers()
  );
}

function checkSinglePathRaw(
  ctx: KodaXToolExecutionContext,
  resolvedPath: string,
  kind: ReadablePathKind,
): boolean | Promise<boolean> {
  if (ctx.assertReadablePathEntry !== undefined) {
    try {
      const outcome = ctx.assertReadablePathEntry(resolvedPath, kind);
      if (isPromiseLike<void>(outcome)) {
        return Promise.resolve(outcome).then(
          () => true,
          () => false,
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  if (kind === 'file' && ctx.assertReadablePath !== undefined) {
    try {
      ctx.assertReadablePath(resolvedPath);
    } catch {
      return false;
    }
  }

  const sessionId = ctx.contextIdentitySessionId ?? ctx.sessionId;
  let verdict: PathReadBridgeVerdict | Promise<PathReadBridgeVerdict>;
  try {
    verdict = invokeActivePathReadBridge({
      ...(sessionId !== undefined ? { sessionId } : {}),
      path: resolvedPath,
      kind,
    });
  } catch {
    return false;
  }

  if (isPromiseLike<PathReadBridgeVerdict>(verdict)) {
    return Promise.resolve(verdict).then(
      (resolved) => resolved === undefined,
      () => false,
    );
  }
  return verdict === undefined;
}

function resolveSymlinkTargetsToCheck(
  resolvedPath: string,
  options?: ReadablePathCheckOptions,
): { readonly deny: true } | { readonly deny: false; readonly extraPaths: readonly string[] } {
  let realTarget: string;
  try {
    realTarget = realpathPreferNative(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      // Distinguish a genuinely missing path from a broken symlink pointing at a
      // protected target.
      try {
        const lstat = nodeFs.lstatSync(resolvedPath);
        if (lstat.isSymbolicLink()) {
          const linkRaw = nodeFs.readlinkSync(resolvedPath);
          const linkTarget = nodePath.resolve(nodePath.dirname(resolvedPath), linkRaw);
          return {
            deny: false,
            extraPaths: isSamePath(linkTarget, resolvedPath) ? [] : [linkTarget],
          };
        }
        return { deny: false, extraPaths: [] };
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException | undefined)?.code;
        return lstatCode === 'ENOENT' ? { deny: false, extraPaths: [] } : { deny: true };
      }
    }
    // Fail closed on EACCES, ELOOP, EPERM, etc.
    return { deny: true };
  }

  const extraPaths: string[] = [];
  let isDirectSymlink = false;
  try {
    isDirectSymlink = nodeFs.lstatSync(resolvedPath).isSymbolicLink();
  } catch {
    // Ignore lstat failure here; realpath already succeeded.
  }

  const baseDir = options?.baseDir ? nodePath.resolve(options.baseDir) : undefined;
  const realBaseDir = options?.realBaseDir
    ? nodePath.resolve(options.realBaseDir)
    : baseDir
      ? resolveRealBaseDir(baseDir)
      : undefined;

  if (baseDir && realBaseDir && isInsideDirectory(resolvedPath, baseDir)) {
    const expectedReal = nodePath.join(realBaseDir, nodePath.relative(baseDir, resolvedPath));
    if (isDirectSymlink || !isSamePath(realTarget, expectedReal)) {
      if (!isSamePath(realTarget, resolvedPath)) {
        extraPaths.push(realTarget);
      }
      if (isInsideDirectory(realTarget, realBaseDir)) {
        const rebased = nodePath.join(baseDir, nodePath.relative(realBaseDir, realTarget));
        if (!isSamePath(rebased, resolvedPath) && !isSamePath(rebased, realTarget)) {
          extraPaths.push(rebased);
        }
      }
    }
    return { deny: false, extraPaths };
  }

  if (!isSamePath(realTarget, resolvedPath)) {
    extraPaths.push(realTarget);
  }
  return { deny: false, extraPaths };
}

function checkExtraPaths(
  ctx: KodaXToolExecutionContext,
  paths: readonly string[],
  startIndex: number,
  kind: ReadablePathKind,
): boolean | Promise<boolean> {
  for (let index = startIndex; index < paths.length; index += 1) {
    const decision = checkSinglePathRaw(ctx, paths[index]!, kind);
    if (isPromiseLike<boolean>(decision)) {
      return decision.then((allowed) => (
        allowed ? checkExtraPaths(ctx, paths, index + 1, kind) : false
      ));
    }
    if (!decision) return false;
  }
  return true;
}

/**
 * Evaluate the active readable-path policy (both host `assertReadablePath` and
 * extension `path:read` hooks) for a concrete file or directory, including
 * resolved symlink targets. Preserves a zero-Promise sync fast-path when all
 * checks complete synchronously.
 */
export function checkReadablePathEntry(
  ctx: KodaXToolExecutionContext,
  candidate: string,
  kind: ReadablePathKind,
  options?: ReadablePathCheckOptions,
): boolean | Promise<boolean> {
  if (!hasReadablePathGuard(ctx)) {
    return true;
  }

  const resolvedPath = nodePath.resolve(candidate);
  const lexicalDecision = checkSinglePathRaw(ctx, resolvedPath, kind);

  const continueAfterLexical = (allowed: boolean): boolean | Promise<boolean> => {
    if (!allowed) return false;
    const symlinkResolution = resolveSymlinkTargetsToCheck(resolvedPath, options);
    if (symlinkResolution.deny) return false;
    if (symlinkResolution.extraPaths.length === 0) return true;
    return checkExtraPaths(ctx, symlinkResolution.extraPaths, 0, kind);
  };

  if (isPromiseLike<boolean>(lexicalDecision)) {
    return lexicalDecision.then(continueAfterLexical);
  }
  return continueAfterLexical(lexicalDecision);
}

/**
 * Throw when a file path is denied by host `assertReadablePath` or active
 * extension `path:read` hooks. Preserves sync completion when no async hook runs.
 */
export function assertReadableFilePath(
  ctx: KodaXToolExecutionContext,
  candidate: string,
): void | Promise<void> {
  const resolved = nodePath.resolve(candidate);
  if (ctx.assertReadablePathEntry !== undefined) {
    return ctx.assertReadablePathEntry(resolved, 'file');
  }
  ctx.assertReadablePath?.(resolved);
  const sessionId = ctx.contextIdentitySessionId ?? ctx.sessionId;
  const verdict = invokeActivePathReadBridge({
    ...(sessionId !== undefined ? { sessionId } : {}),
    path: resolved,
    kind: 'file',
  });
  if (verdict === undefined) return;
  if (isPromiseLike<PathReadBridgeVerdict>(verdict)) {
    return Promise.resolve(verdict).then((resolvedVerdict) => {
      if (resolvedVerdict !== undefined) {
        throw new Error(
          typeof resolvedVerdict === 'string'
            ? resolvedVerdict
            : 'Path read denied by extension policy.',
        );
      }
    });
  }
  throw new Error(
    typeof verdict === 'string'
      ? verdict
      : 'Path read denied by extension policy.',
  );
}
