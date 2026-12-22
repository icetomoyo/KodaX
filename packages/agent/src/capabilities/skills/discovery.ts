/**
 * Skill Discovery - Multi-path skill scanning
 *
 * Discovers skills from multiple paths with priority handling.
 * Supports nested directory discovery for monorepos and retains full
 * provenance-bearing candidates for exact resolution (FEATURE_344).
 */

import { readdir, realpath, stat } from 'fs/promises';
import { join, dirname } from 'path';
import type {
  ResolvedSkillSource,
  SkillCandidate,
  SkillDiscoverySource,
  SkillExactLookupResult,
  SkillExactLookupTarget,
  SkillMetadata,
  SkillOrigin,
  SkillPathsConfig,
} from './types.js';
import {
  BUILTIN_SKILL_PROVIDER_ID,
  comparableCanonicalPath,
  getDefaultSkillPaths,
  getSkillDiscoverySources,
  isValidExtensionProviderId,
  validateSkillTarget,
} from './types.js';
import { listPluginSkillPathEntries } from './plugin-paths.js';
import { loadSkillMetadata } from './skill-loader.js';
import { emitKodaXDiagnostic } from '../../diagnostics.js';

// === Skill Discovery ===

export interface DiscoveryError {
  path: string;
  error: string;
  origin?: SkillOrigin;
  provider?: string;
}

/**
 * Result of skill discovery
 */
export interface DiscoveryResult {
  skills: Map<string, SkillMetadata>;
  /** Full candidate list across all origins/providers for exact resolution (FEATURE_344). */
  candidates: SkillCandidate[];
  errors: DiscoveryError[];
  /** Stat stamp of every scanned directory and SKILL.md, taken before it was read. */
  sourceStamps: ReadonlyMap<string, string>;
}

interface DiscoveryErrorScope {
  readonly origin: SkillOrigin;
  readonly provider?: string;
}

function discoverySourceErrorScope(discoverySource: SkillDiscoverySource): DiscoveryErrorScope {
  if (discoverySource.origin === 'builtin') {
    return { origin: 'builtin', provider: BUILTIN_SKILL_PROVIDER_ID };
  }
  if (discoverySource.origin === 'extension') {
    const validProvider = isValidExtensionProviderId(discoverySource.providerId)
      ? discoverySource.providerId
      : undefined;
    return {
      origin: 'extension',
      ...(validProvider !== undefined ? { provider: validProvider } : {}),
    };
  }
  return { origin: discoverySource.origin };
}

interface ScannedSkillEntry {
  readonly metadata: SkillMetadata;
  readonly canonicalRoot: string;
}

/** Cheap change marker for a Skill source path; a missing path is a stable state. */
export async function readSkillSourceStamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch (error) {
    // Discovery reports unreadable sources itself; the stamp only has to change when they do.
    return typeof error === 'object' && error !== null && 'code' in error ? `error:${String(error.code)}` : 'error';
  }
}

function buildSkillCandidate(
  entry: ScannedSkillEntry,
  discoverySource: SkillDiscoverySource,
): SkillCandidate {
  if (discoverySource.origin === 'builtin') {
    return {
      key: entry.metadata.name,
      metadata: entry.metadata,
      canonicalRoot: entry.canonicalRoot,
      origin: 'builtin',
      provider: BUILTIN_SKILL_PROVIDER_ID,
      verification: 'verified',
    };
  }

  if (discoverySource.origin === 'extension') {
    const validProvider = isValidExtensionProviderId(discoverySource.providerId)
      ? discoverySource.providerId
      : undefined;
    return {
      key: entry.metadata.name,
      metadata: entry.metadata,
      canonicalRoot: entry.canonicalRoot,
      origin: 'extension',
      ...(validProvider !== undefined ? { provider: validProvider } : {}),
      verification: validProvider !== undefined ? 'verified' : 'local_unverified',
      ...(discoverySource.label !== undefined ? { label: discoverySource.label } : {}),
      ...(discoverySource.extensionPath !== undefined ? { extensionPath: discoverySource.extensionPath } : {}),
      ...(discoverySource.registrationGeneration !== undefined
        ? { registrationGeneration: discoverySource.registrationGeneration }
        : {}),
    };
  }

  return {
    key: entry.metadata.name,
    metadata: entry.metadata,
    canonicalRoot: entry.canonicalRoot,
    origin: discoverySource.origin,
    verification: 'local_unverified',
  };
}

function candidateDedupKey(candidate: SkillCandidate): string {
  const owner = candidate.origin === 'extension' ? (candidate.extensionPath ?? '') : '';
  return `${candidate.origin}\0${candidate.provider ?? ''}\0${candidate.key}\0${comparableCanonicalPath(candidate.canonicalRoot)}\0${owner}`;
}

/**
 * Exact lookup by `(origin, provider?, key)` bypassing legacy name-shadowing.
 * Returns `ambiguous` when multiple distinct candidates match the same identity.
 */
export function lookupExactSkillCandidate(
  candidates: readonly SkillCandidate[],
  target: SkillExactLookupTarget,
): SkillExactLookupResult {
  const validated = validateSkillTarget(target);
  if (!validated.ok) {
    return { status: 'not_found' };
  }
  const { origin, provider, key } = validated.target;

  const matched = candidates.filter((candidate) => (
    candidate.origin === origin
    && candidate.key === key
    && candidate.provider === provider
  ));

  if (matched.length === 0) {
    return { status: 'not_found' };
  }
  if (matched.length === 1) {
    return { status: 'found', candidate: matched[0]! };
  }
  return { status: 'ambiguous', candidates: matched };
}

const SKILL_DISCOVERY_CACHE_LIMIT = 32;

interface CachedSkillDiscoveryEntry {
  readonly result: DiscoveryResult;
  readonly stamps: readonly (readonly [string, string])[];
}

const skillDiscoveryCache = new Map<string, CachedSkillDiscoveryEntry>();
const skillDiscoveryInFlight = new Map<string, Promise<DiscoveryResult>>();

function resolveSkillDiscoverySources(
  projectRoot?: string,
  customPaths?: Partial<SkillPathsConfig>,
): SkillDiscoverySource[] {
  const defaultPaths = getDefaultSkillPaths(projectRoot);
  const useGlobalPluginFallback = customPaths?.pluginEntries === undefined
    && customPaths?.pluginPaths === undefined;
  const config: SkillPathsConfig = {
    ...defaultPaths,
    ...customPaths,
    ...(useGlobalPluginFallback ? { pluginEntries: listPluginSkillPathEntries() } : {}),
  };
  return getSkillDiscoverySources(config);
}

function skillDiscoveryCacheKey(sources: readonly SkillDiscoverySource[]): string {
  return JSON.stringify(sources.map((source) => [
    source.origin,
    source.source,
    source.path,
    source.providerId ?? '',
    source.extensionPath ?? '',
    source.label ?? '',
    source.registrationGeneration ?? '',
  ]));
}

async function stampsMatch(stamps: readonly (readonly [string, string])[]): Promise<boolean> {
  const current = await Promise.all(stamps.map(([stampPath]) => readSkillSourceStamp(stampPath)));
  for (let index = 0; index < stamps.length; index += 1) {
    if (current[index] !== stamps[index]![1]) return false;
  }
  return true;
}

/** Clears the shared immutable skill discovery cache (used on explicit reload or test reset). */
export function invalidateSkillDiscoveryCache(): void {
  skillDiscoveryCache.clear();
}

/**
 * Cached skill discovery validated by `sourceStamps`.
 * Returns an immutable shared snapshot so concurrent `SkillRegistry` instances
 * never mutate or clear each other's skill maps, while avoiding repeated directory
 * scans and duplicate `skill_shadowed` diagnostics on unchanged skill trees.
 */
export async function discoverSkillsCached(
  projectRoot?: string,
  customPaths?: Partial<SkillPathsConfig>,
): Promise<DiscoveryResult> {
  const sources = resolveSkillDiscoverySources(projectRoot, customPaths);
  const key = skillDiscoveryCacheKey(sources);
  const cached = skillDiscoveryCache.get(key);
  if (cached !== undefined && await stampsMatch(cached.stamps)) {
    // Refresh LRU position
    skillDiscoveryCache.delete(key);
    skillDiscoveryCache.set(key, cached);
    return cached.result;
  }

  let pending = skillDiscoveryInFlight.get(key);
  if (pending === undefined) {
    pending = discoverSkills(projectRoot, customPaths)
      .then((result) => {
        if (result.errors.length === 0) {
          const entry: CachedSkillDiscoveryEntry = {
            result,
            stamps: [...result.sourceStamps],
          };
          skillDiscoveryCache.delete(key);
          skillDiscoveryCache.set(key, entry);
          if (skillDiscoveryCache.size > SKILL_DISCOVERY_CACHE_LIMIT) {
            const oldest = skillDiscoveryCache.keys().next().value;
            if (oldest !== undefined) skillDiscoveryCache.delete(oldest);
          }
        } else {
          skillDiscoveryCache.delete(key);
        }
        return result;
      })
      .finally(() => {
        if (skillDiscoveryInFlight.get(key) === pending) {
          skillDiscoveryInFlight.delete(key);
        }
      });
    skillDiscoveryInFlight.set(key, pending);
  }
  return pending;
}

/**
 * Discover all skills from configured paths
 */
export async function discoverSkills(
  projectRoot?: string,
  customPaths?: Partial<SkillPathsConfig>
): Promise<DiscoveryResult> {
  const skills = new Map<string, SkillMetadata>();
  const candidates: SkillCandidate[] = [];
  const seenCandidates = new Set<string>();
  const errors: DiscoveryError[] = [];
  const sourceStamps = new Map<string, string>();
  const register = (skill: SkillMetadata) => {
    const selected = skills.get(skill.name);
    if (!selected) skills.set(skill.name, skill);
    else if (comparableCanonicalPath(selected.path) !== comparableCanonicalPath(skill.path)) {
      emitKodaXDiagnostic({ source: 'agent:skills', level: 'warn',
        message: `Skill "${skill.name}" is shadowed by a higher-priority source.`,
        detail: { code: 'skill_shadowed', name: skill.name,
          selectedPath: join(selected.path, 'SKILL.md'), shadowedPath: join(skill.path, 'SKILL.md') } });
    }
  };

  // Get skill paths
  const defaultPaths = getDefaultSkillPaths(projectRoot);
  const useGlobalPluginFallback = customPaths?.pluginEntries === undefined
    && customPaths?.pluginPaths === undefined;
  const config: SkillPathsConfig = {
    ...defaultPaths,
    ...customPaths,
    ...(useGlobalPluginFallback ? { pluginEntries: listPluginSkillPathEntries() } : {}),
  };

  const discoverySources = getSkillDiscoverySources(config);

  // Scan each path in priority order
  for (const discoverySource of discoverySources) {
    const errorScope = discoverySourceErrorScope(discoverySource);
    try {
      const discovered = await scanSkillDirectory(
        discoverySource.path,
        discoverySource.source,
        errors,
        sourceStamps,
        errorScope,
      );

      for (const entry of discovered) {
        register(entry.metadata);
        const candidate = buildSkillCandidate(entry, discoverySource);
        const dedupKey = candidateDedupKey(candidate);
        if (!seenCandidates.has(dedupKey)) {
          seenCandidates.add(dedupKey);
          candidates.push(candidate);
        }
      }
    } catch (error) {
      errors.push({
        path: discoverySource.path,
        error: error instanceof Error ? error.message : String(error),
        ...errorScope,
      });
    }
  }

  return { skills, candidates, errors, sourceStamps };
}

/**
 * Scan a directory for skills
 */
async function scanSkillDirectory(
  dirPath: string,
  source: ResolvedSkillSource,
  errors: DiscoveryResult['errors'],
  sourceStamps: Map<string, string>,
  errorScope: DiscoveryErrorScope,
): Promise<ScannedSkillEntry[]> {
  const skills: ScannedSkillEntry[] = [];
  const visited = new Set<string>();
  async function visit(directory: string): Promise<void> {
    try {
      sourceStamps.set(directory, await readSkillSourceStamp(directory));
      const canonicalRoot = await realpath(directory);
      const physicalPath = comparableCanonicalPath(canonicalRoot);
      if (visited.has(physicalPath)) return;
      visited.add(physicalPath);
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.some(entry => entry.name === 'SKILL.md')) {
        const skillFile = join(directory, 'SKILL.md');
        sourceStamps.set(skillFile, await readSkillSourceStamp(skillFile));
        const metadata = await loadSkillMetadata(directory, source);
        if (metadata) skills.push({ metadata, canonicalRoot });
        else errors.push({ path: join(directory, 'SKILL.md'), error: 'Skill metadata could not be loaded.', ...errorScope });
        // A Skill's support files are not independent catalog entries.
        return;
      }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const entryPath = join(directory, entry.name);
        try {
          if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(entryPath)).isDirectory())) {
            await visit(entryPath);
          }
        } catch (error) {
          recordDiscoveryError(errors, entryPath, error, errorScope);
        }
      }
    } catch (error) {
      recordDiscoveryError(errors, directory, error, errorScope);
    }
  }
  await visit(dirPath);
  return skills;
}

function recordDiscoveryError(
  errors: DiscoveryResult['errors'],
  path: string,
  error: unknown,
  errorScope: DiscoveryErrorScope,
): void {
  // Optional absent sources and ordinary non-Skill folders remain harmless.
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return;
  errors.push({ path, error: error instanceof Error ? error.message : String(error), ...errorScope });
}

/**
 * Get nested skill paths for monorepo support
 * When in a subdirectory, also check parent directories for skills
 */
export function getNestedSkillPaths(
  currentDir: string,
  projectRoot: string
): string[] {
  const paths: string[] = [];
  const skillDirNames = ['.kodax/skills', '.agents/skills'];

  // Start from current directory and walk up to project root
  let dir = currentDir;
  const root = dirname(projectRoot);

  while (dir !== root && dir !== '/' && dir.length > 3) {
    for (const skillDir of skillDirNames) {
      paths.push(join(dir, skillDir));
    }

    const parent = dirname(dir);
    if (parent === dir) break; // Reached filesystem root
    dir = parent;
  }

  return paths;
}

/**
 * Discover skills with monorepo support
 */
export async function discoverSkillsWithMonorepo(
  currentDir: string,
  projectRoot: string
): Promise<DiscoveryResult> {
  // Get nested paths
  const nestedPaths = getNestedSkillPaths(currentDir, projectRoot);

  // Add nested paths to project paths
  const customPaths: Partial<SkillPathsConfig> = {
    projectPaths: [
      join(projectRoot, '.kodax', 'skills'),
      ...nestedPaths,
    ],
  };

  return discoverSkills(projectRoot, customPaths);
}

/**
 * Watch for skill changes (for hot reload)
 * Note: For now, this is a placeholder. Full implementation would use fs.watch
 */
export function createSkillWatcher(
  _paths: SkillPathsConfig,
  _onChange: () => void
): { stop: () => void } {
  // Placeholder for hot reload functionality
  // Full implementation would use fs.watch on skill directories
  return {
    stop: () => {
      // No-op for now
    },
  };
}
