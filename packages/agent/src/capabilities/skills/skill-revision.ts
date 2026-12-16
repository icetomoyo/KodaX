/**
 * Deterministic, unambiguous length-prefixed Skill revision hashing (FEATURE_344).
 *
 * Computed on demand for exact resolution, admission, and recovery paths only.
 * Never invoked during normal catalog discovery or name-based Skill lookups.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { enforceSkillBoundary, getLoadedSkillFileBytes } from './skill-loader.js';
import type { Skill, SkillOrigin } from './types.js';

export const SKILL_REVISION_FORMAT_VERSION = '1' as const;

export interface SkillRevisionIdentity {
  readonly origin: SkillOrigin;
  readonly providerId?: string;
  readonly key: string;
}

export interface BundledSkillFileEntry {
  readonly relativePath: string;
  readonly path: string;
}

/**
 * Computes a SHA-256 hex digest over length-prefixed UTF-8/Buffer chunks
 * (`<byteLength>:<bytes>`), preventing boundary/concatenation collisions.
 */
export function hashLengthPrefixedParts(parts: readonly (string | Buffer)[]): string {
  const digest = createHash('sha256');
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : part;
    digest.update(`${bytes.byteLength}:`);
    digest.update(bytes);
  }
  return digest.digest('hex');
}

/**
 * Collects files from the five conventional bundled support folders
 * (`scripts`, `references`, `assets`, `templates`, `resources`) sorted in
 * deterministic POSIX code-unit order.
 */
export function collectBundledSkillFiles(skill: Skill): readonly BundledSkillFileEntry[] {
  const normalize = (folder: string, relativePath: string): string =>
    `${folder}/${relativePath.replace(/\\/g, '/')}`;
  return [
    ...(skill.scripts ?? []).map((file) => ({ path: file.path, relativePath: normalize('scripts', file.relativePath) })),
    ...(skill.references ?? []).map((file) => ({ path: file.path, relativePath: normalize('references', file.relativePath) })),
    ...(skill.assets ?? []).map((file) => ({ path: file.path, relativePath: normalize('assets', file.relativePath) })),
    ...(skill.templates ?? []).map((file) => ({ path: file.path, relativePath: normalize('templates', file.relativePath) })),
    ...(skill.resources ?? []).map((file) => ({ path: file.path, relativePath: normalize('resources', file.relativePath) })),
  ].sort((left, right) => (
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0
  ));
}

/**
 * Computes the canonical length-prefixed `sha256:<64-hex>` revision digest
 * for a loaded Skill and its exact resolution identity after enforcing
 * skill-root boundaries.
 */
export async function computeSkillRevision(
  skill: Skill,
  identity: SkillRevisionIdentity,
): Promise<string> {
  const bounded = await enforceSkillBoundary(skill);
  const parts: Array<string | Buffer> = [
    `version=${SKILL_REVISION_FORMAT_VERSION}`,
    identity.origin,
    identity.providerId ?? '',
    identity.key,
    getLoadedSkillFileBytes(bounded) ?? await readFile(bounded.skillFilePath),
  ];
  for (const file of collectBundledSkillFiles(bounded)) {
    parts.push(file.relativePath, await readFile(file.path));
  }
  return `sha256:${hashLengthPrefixedParts(parts)}`;
}
