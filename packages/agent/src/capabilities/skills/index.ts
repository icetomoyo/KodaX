/**
 * Skills Module Entry Point
 *
 * Implements Agent Skills standard (https://agentskills.io/)
 * with Claude Code compatibility
 */

// Types
export type {
  Skill,
  SkillMetadata,
  SkillFile,
  SkillFrontmatter,
  SkillHook,
  SkillHooks,
  SkillSource,
  ResolvedSkillSource,
  SkillOrigin,
  SkillVerification,
  SkillProvenance,
  SkillTargetInput,
  NormalizedSkillTarget,
  SkillTargetValidationResult,
  PluginSkillPathEntry,
  SkillCandidate,
  SkillExactLookupTarget,
  SkillExactLookupResult,
  SkillContext,
  SkillDynamicContextExecutor,
  SkillResult,
  SkillArtifact,
  SkillPathsConfig,
  SkillDiscoverySource,
  ISkillRegistry,
  IVariableResolver,
} from './types.js';

export {
  BUILTIN_SKILL_PROVIDER_ID,
  SKILL_PROVIDER_ID_PATTERN,
  SKILL_KEY_MAX_LENGTH,
  SKILL_KEY_PATTERN,
  isValidSkillProviderId,
  isValidExtensionProviderId,
  validateSkillTarget,
  normalizeSkillTarget,
  comparableCanonicalPath,
  getDefaultSkillPaths,
  getSkillPathsFlat,
  getSkillDiscoverySources,
} from './types.js';

export {
  SKILL_REVISION_FORMAT_VERSION,
  hashLengthPrefixedParts,
  collectBundledSkillFiles,
  computeSkillRevision,
} from './skill-revision.js';
export type {
  SkillRevisionIdentity,
  BundledSkillFileEntry,
} from './skill-revision.js';

export {
  registerPluginSkillPath,
  unregisterPluginSkillPath,
  listPluginSkillPaths,
  listPluginSkillPathEntries,
  clearPluginSkillPaths,
} from './plugin-paths.js';

// Skill Loader
export {
  parseSkillMarkdown,
  loadSkillMetadata,
  loadFullSkill,
  loadSkillFileContent,
  assertPathWithinSkillRoot,
  enforceSkillBoundary,
  getLoadedSkillFileBytes,
} from './skill-loader.js';

// Discovery
export {
  discoverSkills,
  discoverSkillsWithMonorepo,
  getNestedSkillPaths,
  lookupExactSkillCandidate,
} from './discovery.js';
export type { DiscoveryError, DiscoveryResult } from './discovery.js';

// Resolver
export {
  VariableResolver,
  createResolver,
  resolveSkillContent,
  parseArguments,
} from './skill-resolver.js';

// Registry
export {
  SKILL_CATALOG_INSTRUCTIONS,
  formatSkillsSystemPrompt,
  SkillRegistry,
  getSkillRegistry,
  initializeSkillRegistry,
  resetSkillRegistry,
} from './skill-registry.js';

// Executor
export {
  SkillExecutor,
  createExecutor,
  executeSkill,
} from './executor.js';
export type { ExecutionMode, ExecutionOptions } from './executor.js';

// Expander
export {
  expandSkillForLLM,
  formatSkillActivationMessage,
} from './skill-expander.js';
export type { SkillExpansionResult } from './skill-expander.js';

export {
  dispatchSkillCreatorTool,
  isSkillCreatorDispatchAction,
} from './skill-creator-dispatcher.js';
