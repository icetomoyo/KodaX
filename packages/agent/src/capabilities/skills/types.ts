/**
 * Agent Skills Standard Type Definitions
 * Compliant with https://agentskills.io/ specification
 *
 * Also supports Claude Code extension fields for compatibility
 */

// === YAML Frontmatter Fields ===

/**
 * Skill frontmatter as defined in SKILL.md YAML header
 */
export interface SkillFrontmatter {
  // === Required fields (Agent Skills standard) ===
  /** Skill name in kebab-case, max 64 characters */
  name: string;
  /** Skill description, max 1024 characters, should include trigger conditions */
  description: string;

  // === Claude Code extension fields ===
  /** Whether to disable automatic model invocation (default: false) */
  disableModelInvocation?: boolean;
  /** @deprecated Enabled skills are always explicitly user-invocable. */
  userInvocable?: boolean;
  /** Declared tool list, e.g. "Read, Grep". Parsed for compatibility only; KodaX does not restrict tools by it. */
  allowedTools?: string;
  /** Execution context - 'fork' for sub-agent execution */
  context?: 'fork';
  /** Sub-agent type: Explore, Plan, general-purpose, etc. */
  agent?: string;
  /** Argument hint for UI, e.g., "[file] [format]" */
  argumentHint?: string;
  /** Model preference: haiku, sonnet, opus, or a provider-specific model id */
  model?: string;
  /** Hooks scoped to this skill's lifecycle */
  hooks?: SkillHooks;

  // === Metadata fields ===
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
}

export interface SkillHook {
  matcher?: string;
  command: string;
}

export interface SkillHooks {
  SessionStart?: SkillHook[];
  UserPromptSubmit?: SkillHook[];
  PreToolUse?: SkillHook[];
  PostToolUse?: SkillHook[];
  Stop?: SkillHook[];
  SubagentStop?: SkillHook[];
  Notification?: SkillHook[];
}

// === Skill Metadata (Level 1 - Preloaded) ===

/**
 * Lightweight skill metadata for system prompt injection
 * Loaded at startup for progressive disclosure
 */
export interface SkillMetadata {
  name: string;
  description: string;
  /** @deprecated Enabled skills always report true and support explicit invocation. */
  userInvocable: boolean;
  /** Frontmatter opts out of user-facing command menus. Explicit invocation still works. */
  hideFromCommandMenu?: true;
  argumentHint?: string;
  path: string;
  source: ResolvedSkillSource;
  /** If true, exclude from system prompt; still invokable by explicit slash forms. */
  disableModelInvocation: boolean;
}

// === Full Skill Definition ===

/**
 * Complete skill definition with all content loaded
 */
export interface Skill extends SkillFrontmatter {
  /** Skill directory absolute path */
  path: string;
  /** SKILL.md absolute path */
  skillFilePath: string;

  /** Markdown content (with variables resolved) */
  content: string;
  /** Raw markdown content (before variable resolution) */
  rawContent: string;

  /** Support files */
  scripts?: SkillFile[];
  references?: SkillFile[];
  assets?: SkillFile[];
  templates?: SkillFile[];
  resources?: SkillFile[];
  /**
   * Bundled files outside the five folders above, such as a root-level
   * `REFERENCE.md` or `agents/grader.md`. `relativePath` is relative to the
   * skill root. Only the model-facing inventory uses it; revisions and
   * isolated script snapshots keep using the five folders.
   */
  otherFiles?: SkillFile[];

  /** Runtime state */
  loaded: boolean;
  source: ResolvedSkillSource;
}

/**
 * File within a skill directory
 */
export interface SkillFile {
  name: string;
  path: string;
  relativePath: string;
  content?: string; // Loaded on demand
}

// === Skill Sources ===

export type SkillSource =
  | 'project' // <projectRoot>/.kodax/skills/
  | 'user' // <agent home>/skills/ or ~/.agents/skills/
  | 'plugin' // Plugin-provided skills
  | 'builtin'; // Built-in skills

/** Where a discovered Skill came from. */
export type ResolvedSkillSource = SkillSource;

/** Channel-stratified Skill origin for exact resolution (FEATURE_344). */
export type SkillOrigin = 'builtin' | 'extension' | 'user' | 'project' | 'session';

/**
 * Host registration provenance level.
 * `'verified'` confirms Host-managed registration origin (builtin or loaded extension
 * declaring a valid `providerId`), NOT a cryptographic publisher signature.
 */
export type SkillVerification = 'verified' | 'local_unverified';

export const BUILTIN_SKILL_PROVIDER_ID = 'kodax.builtin' as const;
export const SKILL_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
export const SKILL_KEY_MAX_LENGTH = 128;
export const SKILL_KEY_PATTERN = /^[^\s\x00-\x1f\x7f-\x9f]+$/;

export function isValidSkillProviderId(value: unknown): value is string {
  return typeof value === 'string' && SKILL_PROVIDER_ID_PATTERN.test(value);
}

export function isValidExtensionProviderId(value: unknown): value is string {
  return isValidSkillProviderId(value) && value !== BUILTIN_SKILL_PROVIDER_ID;
}

export interface SkillTargetInput {
  readonly kind?: 'skill';
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export interface NormalizedSkillTarget {
  readonly kind: 'skill';
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export type SkillTargetValidationResult =
  | { readonly ok: true; readonly target: NormalizedSkillTarget }
  | { readonly ok: false; readonly field: 'kind' | 'origin' | 'provider' | 'key'; readonly message: string };

/**
 * Single source of truth for `(origin, provider?, key)` validation and normalization:
 * - `builtin`: omits `provider` or sets `'kodax.builtin'`, normalized to `'kodax.builtin'`.
 * - `extension`: requires a valid non-reserved `provider` (not `'kodax.builtin'`).
 * - `user` | `project` | `session`: forbids `provider`.
 */
export function validateSkillTarget(target: SkillTargetInput): SkillTargetValidationResult {
  if (target.kind !== undefined && target.kind !== 'skill') {
    return { ok: false, field: 'kind', message: 'Skill target kind must be "skill".' };
  }
  if (
    typeof target.key !== 'string'
    || target.key.length < 1
    || target.key.length > SKILL_KEY_MAX_LENGTH
    || !SKILL_KEY_PATTERN.test(target.key)
  ) {
    return {
      ok: false,
      field: 'key',
      message: 'Skill target key must be 1..128 characters with no whitespace or control characters.',
    };
  }
  if (target.origin === 'builtin') {
    if (target.provider !== undefined && target.provider !== BUILTIN_SKILL_PROVIDER_ID) {
      return {
        ok: false,
        field: 'provider',
        message: `builtin skill targets must omit provider or set it to "${BUILTIN_SKILL_PROVIDER_ID}".`,
      };
    }
    return {
      ok: true,
      target: {
        kind: 'skill',
        origin: 'builtin',
        provider: BUILTIN_SKILL_PROVIDER_ID,
        key: target.key,
      },
    };
  }
  if (target.origin === 'extension') {
    if (!isValidExtensionProviderId(target.provider)) {
      return {
        ok: false,
        field: 'provider',
        message: `extension skill targets require a valid non-reserved provider (not "${BUILTIN_SKILL_PROVIDER_ID}").`,
      };
    }
    return {
      ok: true,
      target: {
        kind: 'skill',
        origin: 'extension',
        provider: target.provider,
        key: target.key,
      },
    };
  }
  if (target.origin === 'user' || target.origin === 'project' || target.origin === 'session') {
    if (target.provider !== undefined) {
      return {
        ok: false,
        field: 'provider',
        message: `${target.origin} skill targets must not specify provider.`,
      };
    }
    return {
      ok: true,
      target: {
        kind: 'skill',
        origin: target.origin,
        key: target.key,
      },
    };
  }
  return {
    ok: false,
    field: 'origin',
    message: `Unsupported skill origin: ${String(target.origin)}.`,
  };
}

/**
 * Validates and normalizes a Skill target, throwing an `invalid_params` error on failure.
 */
export function normalizeSkillTarget(target: SkillTargetInput & { readonly kind: 'skill' }): NormalizedSkillTarget {
  if (target.kind !== 'skill') {
    throw Object.assign(new Error('Skill target kind must be "skill".'), { code: 'invalid_params' as const });
  }
  const validated = validateSkillTarget(target);
  if (!validated.ok) {
    throw Object.assign(new Error(validated.message), { code: 'invalid_params' as const });
  }
  return validated.target;
}

export interface SkillProvenance {
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly verification: SkillVerification;
  readonly label?: string;
}

/** Registration entry for an extension-provided Skill directory. */
export interface PluginSkillPathEntry {
  readonly path: string;
  readonly providerId?: string;
  readonly loadSource?: string;
  readonly extensionPath?: string;
  readonly label?: string;
  readonly registrationGeneration?: number;
}

/** Full-catalog candidate preserved alongside legacy name-deduped Skills. */
export interface SkillCandidate {
  readonly key: string;
  readonly metadata: SkillMetadata;
  readonly canonicalRoot: string;
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly verification: SkillVerification;
  readonly label?: string;
  readonly extensionPath?: string;
  readonly registrationGeneration?: number;
}

export interface SkillExactLookupTarget {
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export type SkillExactLookupResult =
  | { readonly status: 'found'; readonly candidate: SkillCandidate }
  | { readonly status: 'not_found' }
  | { readonly status: 'ambiguous'; readonly candidates: readonly SkillCandidate[] };

// === Skill Registry ===

/**
 * Skill registry interface for managing discovered skills
 */
export interface ISkillRegistry {
  /** At least one trusted source could not be scanned; absence is not conclusive. */
  readonly discoveryIncomplete?: boolean;
  /** Whether discovery recorded unreadable/broken entries within `(origin, provider?)` (FEATURE_344). */
  isScopeIncomplete?(origin: SkillOrigin, provider?: string): boolean;
  /** Read-only view of discovered skill metadata */
  readonly skills: ReadonlyMap<string, SkillMetadata>;

  /** Discover skills from all configured paths */
  discover(): Promise<void>;

  /** Get skill metadata by name */
  get(name: string): SkillMetadata | undefined;

  /** Load full skill content */
  loadFull(name: string): Promise<Skill>;

  /** Explicitly invoke a skill with arguments; model admission is a caller concern. */
  invoke(name: string, args: string, context: SkillContext): Promise<SkillResult>;

  /** Reload skills from disk */
  reload(): Promise<void>;

  /** List all discovered skills */
  list(): ReadonlyArray<SkillMetadata>;

  /** List enabled skills available for explicit user invocation. */
  listUserInvocable(): ReadonlyArray<SkillMetadata>;

  /** Check whether a skill exists */
  has(name: string): boolean;

  /** Full candidate list across all origins (FEATURE_344). */
  listCandidates?(): readonly SkillCandidate[];

  /** Exact lookup by (origin, provider?, key) bypassing name shadowing (FEATURE_344). */
  findExact?(target: SkillExactLookupTarget): SkillExactLookupResult;

  /** Load full skill content directly for a resolved candidate (FEATURE_344). */
  loadCandidate?(candidate: SkillCandidate): Promise<Skill>;

  /** Number of discovered skills */
  readonly size: number;
}

// === Skill Execution Context ===

/**
 * v0.7.42 — SDK-embedder hook for `!`cmd`` dynamic context resolution.
 *
 * Receives the literal command string and the working directory the resolver
 * would have used. Must return the command's text output (which the resolver
 * splices into the skill markdown in place of the `!`cmd`` token), or throw
 * to deny.
 *
 * **Trust boundary**: when the KodaX SDK is embedded inside a host app
 * (e.g. KodaX Space, IDE extensions), the host typically mediates shell
 * execution through a permission broker so the end user can approve / deny
 * each command. Without this hook, `VariableResolver` directly `execSync`s
 * commands using its own built-in whitelist — bypassing the host's broker
 * and producing OS side-effects the user never saw.
 *
 * Embedders should route here to:
 *   - prompt the user via their own UI,
 *   - log execution to their audit trail,
 *   - apply policy (e.g. block network commands),
 *   - or refuse outright (throw).
 *
 * @example
 * ```ts
 * const context: SkillContext = {
 *   workingDirectory: '/repo',
 *   executeDynamicContext: async (cmd, cwd) => {
 *     const approved = await brokerAskUser({ kind: 'skill-cmd', command: cmd, cwd });
 *     if (!approved) throw new Error('user denied');
 *     return await brokerExecute(cmd, cwd);
 *   },
 * };
 * ```
 */
export type SkillDynamicContextExecutor = (
  command: string,
  cwd: string,
) => Promise<string>;

export interface SkillContext {
  workingDirectory: string;
  projectRoot?: string;
  /**
   * Optional. Used to substitute `${CLAUDE_SESSION_ID}` / `${KODAX_SESSION_ID}`
   * template variables in skill markdown. Tool-invocation callers (e.g. the
   * `skill` tool) may not have a session bound — in that case the resolver
   * falls back to an empty replacement so the substitution doesn't leak the
   * literal `${...}` to the LLM.
   */
  sessionId?: string;
  /**
   * Skill root, substituted for `${CLAUDE_SKILL_DIR}` / `${KODAX_SKILL_DIR}`
   * with forward slashes so shells on every platform accept it. When absent,
   * those variables stay literal.
   */
  skillDir?: string;
  environment?: Record<string, string>;
  messages?: unknown[];
  /**
   * v0.7.42 — SDK-embedder hook for `!`cmd`` dynamic-context resolution.
   * See {@link SkillDynamicContextExecutor} for the trust-boundary rationale.
   * When present, completely replaces the built-in `execSync`-based path
   * (whitelist + 5s timeout). When absent, the legacy whitelist path runs.
   */
  executeDynamicContext?: SkillDynamicContextExecutor;
  /** Runtime Skill restrictions, checked on the fully substituted command before either executor. */
  assertDynamicContextAllowed?: (command: string) => void;
  /**
   * v0.7.42 — hard-disable `!`cmd`` resolution.
   * When `true`, encountering a `!`cmd`` token throws
   * `[Dynamic context disabled by host]` regardless of any hook. Useful for
   * embedders that want a single-flag kill switch without writing a hook.
   * `executeDynamicContext` is ignored when this is `true`.
   */
  disableDynamicContext?: boolean;
}

// === Skill Execution Result ===

export interface SkillResult {
  success: boolean;
  /** Processed prompt content */
  content: string;
  /** Generated artifacts */
  artifacts?: SkillArtifact[];
  error?: string;
}

export interface SkillArtifact {
  type: 'file' | 'code' | 'text';
  name: string;
  content: string;
  path?: string;
}

// === Variable Resolver ===

export interface IVariableResolver {
  /** Resolve all variables in content */
  resolve(content: string, args: string, context: SkillContext): Promise<string>;
}

// === Skill Paths Configuration ===

export interface SkillPathsConfig {
  projectPaths: string[];
  /** Session-scoped skillDirs (tagged with origin: 'session'). */
  sessionPaths?: string[];
  userPaths: string[];
  pluginPaths: string[];
  /**
   * Provenance-bearing plugin/extension skill path entries.
   * When explicitly provided (even as `[]`), discovery uses these entries
   * instead of the process-global `plugin-paths.ts` fallback.
   */
  pluginEntries?: readonly PluginSkillPathEntry[];
  builtinPath: string;
}

export interface SkillDiscoverySource {
  readonly path: string;
  readonly source: ResolvedSkillSource;
  readonly origin: SkillOrigin;
  readonly providerId?: string;
  readonly loadSource?: string;
  readonly extensionPath?: string;
  readonly label?: string;
  readonly registrationGeneration?: number;
}

// === Default Skill Paths ===

import { homedir } from 'os';
import { existsSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { getAgentConfigPath } from '../../runtime/agent-home.js';
import { listPluginSkillPaths } from './plugin-paths.js';

// ESM-compatible __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Resolve the builtin skills directory.
 *
 * Two distribution modes:
 *  - npm / dev / `bun run` / `node dist/...` → relative to this module's __dirname
 *    (i.e. `packages/skills/dist/builtin/`, populated by `npm run copy:builtin`).
 *  - Bun --compile standalone binary → sidecar `builtin/` next to the executable,
 *    detected via the build-time `KODAX_BUNDLED` flag (injected via `--define`
 *    so consumers without the flag continue using __dirname unchanged).
 */
function resolveBuiltinPath(): string {
  if (process.env.KODAX_BUNDLED === 'true') {
    return path.join(path.dirname(process.execPath), 'builtin');
  }
  const local = path.join(__dirname, 'builtin');
  const distribution = path.join(__dirname, '..', 'builtin');
  return physicalSkillRoot(!existsSync(local) && existsSync(distribution) ? distribution : local);
}

/**
 * In a packaged Electron app the module path sits inside `app.asar`, which only Electron can read.
 * Skill scripts run under a real `node`, so prefer the `app.asar.unpacked` copy when it exists.
 */
export function physicalSkillRoot(candidate: string): string {
  const parts = candidate.split(/([\\/])/);
  const archive = parts.findIndex((part) => part.toLowerCase() === 'app.asar');
  if (archive < 0) return candidate;
  parts[archive] = `${parts[archive]}.unpacked`;
  const unpacked = parts.join('');
  return existsSync(unpacked) ? unpacked : candidate;
}

/** Normalizes an already-canonical path for platform-appropriate equality comparisons. */
export function comparableCanonicalPath(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Get default skill discovery paths
 *
 * Priority order (highest first):
 * 1. Project - <projectRoot>/.kodax/skills/
 * 2. User - <agent home>/skills/ (~/.kodax unless KODAX_HOME or setAgentConfigHome())
 * 3. User - ~/.agents/skills/ (AgentSkills standard, shared across tools)
 * 4. Plugin - (dynamic)
 * 5. Builtin - packages/skills/src/builtin/
 */
export function getDefaultSkillPaths(projectRoot?: string): SkillPathsConfig {
  return {
    // Project-level (highest priority) - native Skills override shared Skills.
    projectPaths: projectRoot
      ? [
          path.join(projectRoot, '.kodax', 'skills'),
          path.join(projectRoot, '.agents', 'skills'),
        ]
      : [],

    // User-level - <agent home>/skills/ and ~/.agents/skills/
    userPaths: [
      getAgentConfigPath('skills'),
      path.join(homedir(), '.agents', 'skills'),
    ],

    // Plugin-level (runtime-provided)
    pluginPaths: listPluginSkillPaths(),

    // Built-in skills
    builtinPath: resolveBuiltinPath(),

  };
}

/**
 * All skill paths in priority order (highest to lowest)
 *
 * Priority: Project > User > Plugin > Builtin.
 * - Project: Project-specific skills override everything else
 * - User: User preferences (<agent home>/skills/ and ~/.agents/skills/)
 * - Plugin: Third-party plugins
 * - Builtin: Default skills shipped with KodaX
 */
export function getSkillPathsFlat(config: SkillPathsConfig): Array<{ path: string; source: ResolvedSkillSource }> {
  const result: Array<{ path: string; source: ResolvedSkillSource }> = [];

  // Highest priority first - skills found first win
  for (const p of config.projectPaths) {
    result.push({ path: p, source: 'project' });
  }
  for (const p of config.sessionPaths ?? []) {
    result.push({ path: p, source: 'user' });
  }
  for (const p of config.userPaths) {
    result.push({ path: p, source: 'user' });
  }
  const pluginPaths = config.pluginEntries !== undefined
    ? config.pluginEntries.map((entry) => entry.path)
    : config.pluginPaths;
  for (const p of pluginPaths) {
    result.push({ path: p, source: 'plugin' });
  }
  result.push({ path: config.builtinPath, source: 'builtin' });
  return result;
}

export function getSkillDiscoverySources(config: SkillPathsConfig): SkillDiscoverySource[] {
  const result: SkillDiscoverySource[] = [];

  for (const p of config.projectPaths) {
    result.push({ path: p, source: 'project', origin: 'project' });
  }
  for (const p of config.sessionPaths ?? []) {
    result.push({ path: p, source: 'user', origin: 'session' });
  }
  for (const p of config.userPaths) {
    result.push({ path: p, source: 'user', origin: 'user' });
  }
  const pluginEntries: readonly PluginSkillPathEntry[] = config.pluginEntries !== undefined
    ? config.pluginEntries
    : config.pluginPaths.map((p) => ({ path: p }));
  for (const entry of pluginEntries) {
    result.push({
      path: entry.path,
      source: 'plugin',
      origin: 'extension',
      ...(entry.providerId !== undefined ? { providerId: entry.providerId } : {}),
      ...(entry.loadSource !== undefined ? { loadSource: entry.loadSource } : {}),
      ...(entry.extensionPath !== undefined ? { extensionPath: entry.extensionPath } : {}),
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.registrationGeneration !== undefined
        ? { registrationGeneration: entry.registrationGeneration }
        : {}),
    });
  }
  result.push({
    path: config.builtinPath,
    source: 'builtin',
    origin: 'builtin',
    providerId: BUILTIN_SKILL_PROVIDER_ID,
  });

  return result;
}
