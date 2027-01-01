/**
 * Skill Registry - Progressive Disclosure and Skill Management
 *
 * Manages skill discovery, loading, and invocation with progressive disclosure:
 * - Level 1: Metadata preloaded at startup (name, description)
 * - Level 2: Full content loaded on invoke
 * - Level 3: Support files loaded on demand
 */

import type {
  Skill,
  SkillCandidate,
  SkillExactLookupResult,
  SkillExactLookupTarget,
  SkillMetadata,
  SkillOrigin,
  SkillContext,
  SkillResult,
  ISkillRegistry,
  SkillPathsConfig,
} from './types.js';
import { emitKodaXDiagnostic } from '../../diagnostics.js';
import {
  discoverSkills,
  discoverSkillsCached,
  invalidateSkillDiscoveryCache,
  lookupExactSkillCandidate,
  readSkillSourceStamp,
  type DiscoveryError,
} from './discovery.js';
import { loadFullSkill } from './skill-loader.js';
import { resolveSkillContent } from './skill-resolver.js';

const SKILL_CATALOG_MAX_CHARS = 8_000;
const SKILL_CATALOG_NOTICE_RESERVE = 160;

function catalogText(value: string, limit: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  return normalized.length <= limit ? normalized
    : `${normalized.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/**
 * Canonical catalog teaching, the single model-facing source (request views must not
 * restate it). Conditional by design: an unconditional "invoke first" mandate made
 * models hunt for, guess or force a Skill on ordinary requests (beta.5-beta.11 regression).
 *
 * FEATURE_347 E05 (`S-Lite`): trimmed from 1,213c to 503c while retaining all 4 causal
 * invariants; the host-expanded no-repeat rule now lives next to the expanded block in
 * `formatFullSkillSection`.
 */
export const SKILL_CATALOG_INSTRUCTIONS = [
  '## Available Skills',
  '',
  'When the user names a listed Skill or a description clearly covers the task, call `skill` before any other tool or answer — even before other "first step" rules — because it governs the approach. Pass text after `/name` or `/skill:name` as `args` unless already expanded.',
  '',
  'When no description clearly covers the request, work on it directly without mentioning Skills (a forced or guessed Skill derails the work). Only listed names exist; do not `read` SKILL.md (bypasses resolver).',
  '',
].join('\n');

interface CatalogLine { readonly line: string; readonly shortened: boolean }

function catalogLine(skill: SkillMetadata): CatalogLine {
  const description = catalogText(skill.description, 500);
  const hint = skill.argumentHint ? catalogText(skill.argumentHint, 80) : '';
  return {
    line: `- ${skill.name}:${hint ? ` ${hint}` : ''} ${description}`,
    shortened: description !== skill.description || hint !== (skill.argumentHint ?? ''),
  };
}

/** Keeps discovery order and skips lines that no longer fit the budget. */
function selectCatalogLines(entries: readonly CatalogLine[], start: number): CatalogLine[] {
  let used = start;
  const cap = SKILL_CATALOG_MAX_CHARS - SKILL_CATALOG_NOTICE_RESERVE;
  return entries.filter((entry) => {
    const cost = entry.line.length + 1;
    if (used + cost > cap) return false;
    used += cost;
    return true;
  });
}

/** Format the model-visible Skill catalog from an arbitrary trusted registry. */
export function formatSkillsSystemPrompt(
  skills: readonly SkillMetadata[],
): string {
  const visibleSkills = skills.filter((skill) => !skill.disableModelInvocation);
  if (visibleSkills.length === 0) return '';
  const lines = [SKILL_CATALOG_INSTRUCTIONS];
  const selected = selectCatalogLines(visibleSkills.map(catalogLine), lines.join('\n').length + 1);
  lines.push(...selected.map((entry) => entry.line));
  const included = selected.length;
  const shortened = selected.filter((entry) => entry.shortened).length;
  const omitted = visibleSkills.length - included;
  if (shortened > 0 || omitted > 0) {
    // The notice must not invite guessing hidden names: an earlier "explicit invocation remains
    // available" wording led models to probe unlisted (even model-disabled) Skills.
    const notice = `[Skill catalog shortened: ${shortened} entries shortened; ${omitted} Skills not listed. An unlisted Skill runs only when the user names it, so do not guess unlisted names.]`;
    lines.push('', notice);
    emitKodaXDiagnostic({ source: 'agent:skills', level: 'warn', message: notice,
      detail: { code: 'skill_catalog_shortened', total: visibleSkills.length, included, omitted, shortened } });
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Skill Registry implementation
 */
export class SkillRegistry implements ISkillRegistry {
  private readonly skillsByName = new Map<string, SkillMetadata>();
  private readonly fullSkillsByName = new Map<string, Skill>();
  private candidatesList: SkillCandidate[] = [];
  private incompleteDiscovery = false;
  private discoveryErrors: readonly DiscoveryError[] = [];
  private sourceStamps: ReadonlyMap<string, string> = new Map();
  get discoveryIncomplete(): boolean { return this.incompleteDiscovery; }
  isScopeIncomplete(origin: SkillOrigin, provider?: string): boolean {
    return this.discoveryErrors.some((entry) => {
      if (entry.origin === undefined) return true;
      if (entry.origin !== origin) return false;
      if (origin === 'extension') {
        return entry.provider === provider;
      }
      return true;
    });
  }
  private readonly projectRoot?: string;
  private readonly customPaths?: Readonly<Partial<SkillPathsConfig>>;

  constructor(projectRoot?: string, customPaths?: Partial<SkillPathsConfig>) {
    this.projectRoot = projectRoot;
    this.customPaths = customPaths;
  }

  /**
   * Discover skills from all configured paths
   */
  async discover(): Promise<void> {
    const result = await discoverSkillsCached(this.projectRoot, this.customPaths);
    this.incompleteDiscovery = result.errors.length > 0;
    this.discoveryErrors = [...result.errors];
    this.sourceStamps = result.sourceStamps;
    // A published catalog and its bodies must describe the same discovery.
    this.fullSkillsByName.clear();
    this.skillsByName.clear();
    this.candidatesList = [...result.candidates];
    for (const [name, metadata] of result.skills) {
      this.skillsByName.set(name, metadata);
    }

    // Log any discovery errors
    if (result.errors.length > 0) {
      for (const { path, error } of result.errors) {
        emitKodaXDiagnostic({
          source: 'agent:skills',
          level: 'warn',
          message: `Error scanning ${path}.`,
          detail: error,
        });
      }
    }
  }

  /**
   * Get skill metadata by name
   */
  get skills(): ReadonlyMap<string, SkillMetadata> {
    return this.skillsByName;
  }

  /**
   * Get skill metadata by name
   */
  get(name: string): SkillMetadata | undefined {
    return this.skillsByName.get(name);
  }

  /**
   * Load full skill content
   */
  async loadFull(name: string): Promise<Skill> {
    // Check cache
    const cached = this.fullSkillsByName.get(name);
    if (cached) return cached;

    // Get metadata
    const metadata = this.skillsByName.get(name);
    if (!metadata) {
      throw new Error(`Skill not found: ${name}`);
    }

    // Load full skill
    const skill = await loadFullSkill(metadata.path, metadata.source);
    if (this.skillsByName.get(name) !== metadata) return this.loadFull(name);
    if (!skill) {
      throw new Error(`Failed to load skill: ${name}`);
    }

    // Cache and return
    this.fullSkillsByName.set(name, skill);
    return skill;
  }

  /**
   * Explicitly invoke a skill with arguments. Model tool admission is enforced
   * by the coding-layer `skill` tool before it reaches this SDK primitive.
   */
  async invoke(name: string, args: string, context: SkillContext): Promise<SkillResult> {
    try {
      // Load full skill
      const skill = await this.loadFull(name);

      // Resolve variables in content
      const resolvedContent = await resolveSkillContent(
        skill.content,
        args,
        { ...context, skillDir: skill.path }
      );

      return {
        success: true,
        content: resolvedContent,
      };
    } catch (error) {
      return {
        success: false,
        content: '',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Rediscover when a scanned Skill directory or SKILL.md changed since the
   * last discovery. Hosts call this between Runs; an in-flight Run keeps the
   * bodies it activated. Returns whether a rediscovery happened.
   */
  async refreshIfChanged(): Promise<boolean> {
    const stamps = [...this.sourceStamps];
    const current = await Promise.all(stamps.map(([path]) => readSkillSourceStamp(path)));
    if (current.every((stamp, index) => stamp === stamps[index]![1])) return false;
    await this.discover();
    return true;
  }

  /**
   * Reload skills from disk
   */
  async reload(): Promise<void> {
    // Clear caches
    this.skillsByName.clear();
    this.fullSkillsByName.clear();
    this.candidatesList = [];
    this.discoveryErrors = [];
    invalidateSkillDiscoveryCache();

    // Re-discover
    await this.discover();
  }

  /**
   * Return the full list of discovered candidates across all origins/providers (FEATURE_344).
   */
  listCandidates(): readonly SkillCandidate[] {
    return [...this.candidatesList];
  }

  /**
   * Exact lookup by (origin, provider?, key) bypassing name-based shadowing (FEATURE_344).
   */
  findExact(target: SkillExactLookupTarget): SkillExactLookupResult {
    return lookupExactSkillCandidate(this.candidatesList, target);
  }

  /**
   * Load full skill content directly for a resolved candidate without touching the
   * name-shadowed legacy cache (FEATURE_344).
   */
  async loadCandidate(candidate: SkillCandidate): Promise<Skill> {
    const skill = await loadFullSkill(candidate.metadata.path, candidate.metadata.source);
    if (!skill) {
      throw new Error(`Failed to load skill candidate: ${candidate.key}`);
    }
    return skill;
  }

  /**
   * List all available skills
   */
  list(): SkillMetadata[] {
    return Array.from(this.skillsByName.values());
  }

  /**
   * List user-invocable skills (for / menu)
   */
  listUserInvocable(): SkillMetadata[] {
    return this.list();
  }

  /**
   * Get skills formatted for system prompt injection via `formatSkillsSystemPrompt`.
   *
   * Conditional wording routes matched requests through the `skill` tool before other
   * tools while keeping unmatched requests silent about Skills. Filters out skills with
   * `disableModelInvocation=true` (Issue 056).
   */
  getSystemPromptSnippet(): string {
    return formatSkillsSystemPrompt(this.list());
  }

  /**
   * Check if a name is a valid skill
   */
  has(name: string): boolean {
    return this.skillsByName.has(name);
  }

  /**
   * Get the count of discovered skills
   */
  get size(): number {
    return this.skillsByName.size;
  }
}

// Singleton instance and its project root
let _instance: SkillRegistry | null = null;
let _instanceProjectRoot: string | undefined;

/**
 * Get the global skill registry instance
 *
 * IMPORTANT: If projectRoot is undefined, returns existing instance without reset.
 * This prevents accidental singleton reset when called without arguments.
 */
export function getSkillRegistry(
  projectRoot?: string,
  customPaths?: Partial<SkillPathsConfig>
): SkillRegistry {
  // Only reset if projectRoot is explicitly provided AND different from current
  // 只有当 projectRoot 明确提供且与当前不同时才重置
  // This prevents accidental reset when getSkillRegistry() is called without args
  if (_instance && projectRoot !== undefined && _instanceProjectRoot !== projectRoot) {
    _instance = null;
  }

  if (!_instance) {
    _instance = new SkillRegistry(projectRoot, customPaths);
    _instanceProjectRoot = projectRoot;
  }
  return _instance;
}

/**
 * Initialize the skill registry and discover skills
 */
export async function initializeSkillRegistry(
  projectRoot?: string,
  customPaths?: Partial<SkillPathsConfig>
): Promise<SkillRegistry> {
  const registry = getSkillRegistry(projectRoot, customPaths);
  await registry.discover();
  return registry;
}

/**
 * Reset the global registry (for testing or hot reload)
 */
export function resetSkillRegistry(): void {
  _instance = null;
  invalidateSkillDiscoveryCache();
}
