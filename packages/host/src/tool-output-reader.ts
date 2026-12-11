import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathInsideDirectory } from '@kodax-ai/agent';
import { isAgentHomeCredentialPath, isProtectedAgentHomeReadTarget } from '@kodax-ai/coding';
import type { ClientItemContent } from '@kodax-ai/coding/client-contract';

export interface SavedToolOutputBoundary {
  /** Canonical roots inside which a saved tool output file may be read (e.g. tool-results dir and session workspace roots). */
  readonly allowedRoots?: readonly string[];
}

function forbiddenSavedOutputError(message: string): Error & { readonly code: 'permission_denied' } {
  return Object.assign(new Error(message), { code: 'permission_denied' as const });
}

async function resolveExistingRoots(roots: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    const trimmed = root.trim();
    if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) continue;
    try {
      resolved.push(await realpath(trimmed));
    } catch {
      // A root that does not yet exist on disk (e.g. tool-results before first spillover)
      // still cannot contain an existing file; keep lexical fallback out so symlinks cannot bypass.
    }
  }
  return resolved;
}

/**
 * Read a saved original on the Host with the same UTF-16 offsets as SDK item reads.
 * Enforces absolute path, regular-file, ADR-091 credential exclusion, and optional
 * canonical root containment (preventing symlink escapes and out-of-bounds reads).
 */
export async function readSavedToolOutput(
  targetPath: string,
  id: string,
  offset = 0,
  boundary?: SavedToolOutputBoundary,
): Promise<ClientItemContent> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Item offset must be a non-negative integer.');
  if (!targetPath || targetPath.trim().length === 0 || targetPath.includes('\0') || !path.isAbsolute(targetPath)) {
    throw forbiddenSavedOutputError('Saved tool output path is not an allowed absolute path.');
  }
  if (isAgentHomeCredentialPath(targetPath) || isProtectedAgentHomeReadTarget(targetPath)) {
    throw forbiddenSavedOutputError('Saved tool output path points to a protected credential location.');
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(targetPath);
    const info = await stat(canonicalTarget);
    if (!info.isFile()) {
      throw forbiddenSavedOutputError('Saved tool output path is not a regular file.');
    }
  } catch (cause: unknown) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'permission_denied') throw cause;
    const code = cause instanceof Error && 'code' in cause && cause.code === 'ENOENT' ? 'not_found' : 'internal_error';
    throw Object.assign(new Error('Saved tool output is unavailable.', { cause }), { code });
  }

  if (isAgentHomeCredentialPath(canonicalTarget) || isProtectedAgentHomeReadTarget(canonicalTarget)) {
    throw forbiddenSavedOutputError('Saved tool output path resolves to a protected credential location.');
  }

  if (boundary?.allowedRoots !== undefined && boundary.allowedRoots.length > 0) {
    const canonicalRoots = await resolveExistingRoots(boundary.allowedRoots);
    const contained = canonicalRoots.some((root) => isPathInsideDirectory(canonicalTarget, root));
    if (!contained) {
      throw forbiddenSavedOutputError('Saved tool output path is outside allowed tool-output boundaries.');
    }
  }

  const end = offset + 65_536;
  let text = '';
  let totalLength = 0;
  try {
    for await (const chunk of createReadStream(canonicalTarget, { encoding: 'utf8' })) {
      const content = String(chunk);
      if (totalLength < end && totalLength + content.length > offset) {
        text += content.slice(Math.max(0, offset - totalLength), end - totalLength);
      }
      totalLength += content.length;
    }
  } catch (cause: unknown) {
    const code = cause instanceof Error && 'code' in cause && cause.code === 'ENOENT' ? 'not_found' : 'internal_error';
    throw Object.assign(new Error('Saved tool output is unavailable.', { cause }), { code });
  }
  const nextOffset = offset + text.length;
  return { id, text, offset, totalLength, ...(nextOffset < totalLength ? { nextOffset } : {}) };
}
