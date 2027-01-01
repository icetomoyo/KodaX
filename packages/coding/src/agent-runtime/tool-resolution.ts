/**
 * Tool resolution per turn — CAP-021 + CAP-022 + CAP-040
 *
 * Capability inventory:
 *   - docs/features/v0.7.29-capability-inventory.md#cap-021-tool-definition-resolution-per-turn
 *   - docs/features/v0.7.29-capability-inventory.md#cap-022-runtime-active-tool-name-set
 *   - docs/features/v0.7.29-capability-inventory.md#cap-040-tool-excludes-filter
 *
 * Class 1 (substrate middleware). Three pure functions that compose the
 * per-turn tool resolution chain:
 *
 *   1. **`filterExcludedTools`** (CAP-040) — given a candidate tool-name
 *      list and an `excludeTools` directive (commonly used by
 *      child-executor to exclude `exit_plan_mode`, etc.), return the
 *      list with excluded names stripped. Returns the input array
 *      reference unchanged when the exclude list is empty / undefined
 *      — callers MAY rely on this short-circuit for object identity.
 *
 *   2. **`getRuntimeActiveToolNames`** (CAP-022) — applies runtime
 *      filters in order:
 *        a) repo-intelligence: when `auto-repo` mode resolves to `'off'`,
 *           strip the working set of repo-intel tools (lookup, scan, etc.)
 *           so the model can't try to invoke them.
 *        b) MCP: when there's no capability runtime bound, strip MCP
 *           tool names (the dispatch fallback would just throw).
 *        c) construction: when `toolConstructionMode` is unset, strip
 *           tool/agent construction and self-modify tool names. These only
 *           surface after an explicit construction activation.
 *      Returns a flat `string[]` for permission / display logic.
 *
 *   3. **`getActiveToolDefinitions`** (CAP-021) — top-level resolver:
 *      computes the runtime name set via `getRuntimeActiveToolNames`,
 *      then materialises it against `listToolDefinitions()` and applies
 *      the managed-protocol gate. Empty `activeToolNames` short-circuits
 *      to `[]` (no tools available — e.g. forced text-only mode).
 *
 * The composition order is fixed: excludes filter on the way IN (caller
 * does this once when building `RuntimeSessionState.activeTools`),
 * runtime filters on the way OUT (every turn, because repo-intel mode /
 * capability runtime / construction mode can change between turns).
 *
 * Migration history: extracted from `agent.ts:155-163` (`filterExcludedTools`),
 * `agent.ts:452-477` (`getActiveToolDefinitions`), `agent.ts:478-493`
 * (`getRuntimeActiveToolNames`) — pre-FEATURE_100 baseline — during
 * FEATURE_100 P2. Line ranges match the inventory's `Current location`
 * fields (function body + trailing blank).
 */

import type {
  KodaXContextOptions,
  KodaXOptions,
  KodaXRepoIntelligenceMode,
  KodaXToolVisibilityPolicy,
} from '../types.js';
import type { KodaXToolDefinition } from '@kodax-ai/llm';
import { VISUAL_TOOL_NAMES } from '@kodax-ai/agent/media';
import type { RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import { toModelToolDefinition } from './run-scoped-tools.js';
import {
  filterConstructionToolNames,
  filterAgentConstructionToolNames,
  filterMcpToolNames,
  filterRepoIntelligenceSemanticToolNames,
  filterRepoIntelligenceWorkingToolNames,
  getRegisteredToolDefinition,
  listToolDefinitions,
} from '../tools/index.js';
import { isManagedProtocolToolName } from '../managed-protocol.js';
import {
  isRepoIntelligenceSemanticSurfaceEnabled,
  resolveKodaXAutoRepoMode,
} from '../repo-intelligence/runtime.js';
import { DEFERRED_TOOL_HINTS, isDeferredTool } from '../tools/deferred-tools.js';
import { withManualToolBranding } from '../self-knowledge/tool-description.js';
import { projectModelToolDefinition } from '../tools/model-tool-definition.js';

/** Retire duplicate model entries only when all builtin replacements are executable. */
export function filterModelToolAliases<T extends KodaXToolDefinition>(tools: readonly T[]): T[] {
  const names = new Set(tools.map(tool => tool.name));
  return tools.filter(tool => {
    const replacements = tool.name === 'multi_edit' ? ['edit']
      : tool.name === 'changed_diff_bundle' ? ['changed_diff']
      : tool.name === 'tool_describe' ? ['tool_search']
      : tool.name === 'todo_get' ? ['todo_list']
      : tool.name === 'lsp_prepare_call_hierarchy' ? ['lsp_incoming_calls', 'lsp_outgoing_calls']
      : [];
    return replacements.length === 0
      || getRegisteredToolDefinition(tool.name)?.source.kind !== 'builtin'
      || !replacements.every(name => names.has(name)
        && getRegisteredToolDefinition(name)?.source.kind === 'builtin');
  });
}

/**
 * Returns false when the resolved model-visible Skill catalog is known to be empty
 * (`allowedSkills: []`, an explicit empty `skillsPrompt`, or a `skillRegistry` whose
 * admitted skills all disable model invocation). Omitting all three keeps `'skill'`
 * visible for standalone/unit callers that do not pass a catalog snapshot.
 */
export function hasModelVisibleSkillCatalog(
  context?: Pick<KodaXContextOptions, 'skillsPrompt' | 'allowedSkills' | 'skillRegistry'>,
): boolean {
  if (!context) return true;
  if (context.allowedSkills !== undefined && context.allowedSkills.length === 0) {
    return false;
  }
  if (context.skillsPrompt !== undefined && context.skillsPrompt.trim().length === 0) {
    return false;
  }
  if (
    context.skillsPrompt === undefined
    && context.skillRegistry !== undefined
    && context.skillRegistry.skills.size > 0
    && !context.skillRegistry.discoveryIncomplete
  ) {
    const allowed = context.allowedSkills !== undefined ? new Set(context.allowedSkills) : undefined;
    for (const [name, meta] of context.skillRegistry.skills) {
      if (meta.disableModelInvocation) continue;
      if (allowed !== undefined && !allowed.has(name)) continue;
      return true;
    }
    return false;
  }
  return true;
}

/** Disclose the Skill catalog only when the same request admits its loader. */
export function getModelSkillCatalog(options: KodaXOptions): string | undefined {
  const loaders = applyToolVisibilityPolicy(
    filterExcludedTools(options.extensionRuntime?.getDefaults?.().activeTools ?? ['skill'], options.context?.excludeTools),
    options.context?.toolVisibilityPolicy,
  );
  return loaders.includes('skill') ? options.context?.skillsPrompt?.trim() : undefined;
}

/** FEATURE_067 v3: Filter tools excluded for child agents at API level. */
export function filterExcludedTools(
  tools: string[],
  excludeTools: readonly string[] | undefined,
): string[] {
  if (!excludeTools || excludeTools.length === 0) return tools;
  const excluded = new Set(excludeTools);
  return tools.filter((name) => !excluded.has(name));
}

/**
 * FEATURE_247 (R2) — apply an SDK-consumer tool-visibility policy to a candidate
 * name list. Each name's stable declarative metadata (`sideEffect`,
 * `planModeAllowed`) is resolved from the registry and passed to the predicate;
 * names the predicate rejects are dropped. A name with no resolvable
 * registration is dropped too (fail-closed) so unknown-metadata tools can be
 * default-denied. Returns the input reference unchanged when no policy is set —
 * callers may rely on the identity short-circuit (matches `filterExcludedTools`).
 */
export function applyToolVisibilityPolicy(
  tools: string[],
  policy: KodaXToolVisibilityPolicy | undefined,
  runScopedTools?: ReadonlyMap<string, RunScopedToolDefinition>,
): string[] {
  if (!policy) return tools;
  return tools.filter((name) => {
    const def = getRegisteredToolDefinition(name) ?? runScopedTools?.get(name);
    if (!def) return false;
    return policy({
      name: def.name,
      sideEffect: def.sideEffect,
      planModeAllowed: def.planModeAllowed === true,
    });
  });
}

export function getRuntimeActiveToolNames(
  activeToolNames: string[],
  repoIntelligenceMode?: KodaXRepoIntelligenceMode,
  hasCapabilityRuntime = false,
  toolConstructionMode?: boolean,
  hasAgentExecutorPlane = false,
  hasDescribableHostTool = false,
  hasModelVisibleSkills = true,
): string[] {
  let result = resolveKodaXAutoRepoMode(repoIntelligenceMode) === 'off'
    ? filterRepoIntelligenceWorkingToolNames(activeToolNames)
    : activeToolNames;
  if (!isRepoIntelligenceSemanticSurfaceEnabled(repoIntelligenceMode)) {
    result = filterRepoIntelligenceSemanticToolNames(result);
  }
  if (!hasCapabilityRuntime) {
    result = hasDescribableHostTool
      ? result.filter((name) => name === 'mcp_describe' || filterMcpToolNames([name]).length > 0)
      : filterMcpToolNames(result);
  }
  result = filterConstructionToolNames(result, toolConstructionMode);
  result = filterAgentConstructionToolNames(result, toolConstructionMode);
  if (!hasAgentExecutorPlane) {
    result = result.filter((name) => name !== 'list_dispatchable_agents');
  }
  if (!hasModelVisibleSkills) {
    result = result.filter((name) => (
      name !== 'skill' || getRegisteredToolDefinition(name)?.source.kind !== 'builtin'
    ));
  }
  return result;
}

export function getActiveToolDefinitions(
  activeToolNames: string[],
  repoIntelligenceMode?: KodaXRepoIntelligenceMode,
  allowManagedProtocolTool = false,
  hasCapabilityRuntime = false,
  toolConstructionMode?: boolean,
  unlockedDeferredTools?: ReadonlySet<string>,
  // FEATURE_221: white-label — re-brand the kodax_manual description per product.
  selfManualProductName?: string,
  hasAgentExecutorPlane = false,
  runScopedTools?: readonly RunScopedToolDefinition[],
  hasVisualObservationOwner = false,
  hasModelVisibleSkills = true,
): ReturnType<typeof listToolDefinitions> {
  const registryTools = listToolDefinitions();
  const registeredNames = new Set(registryTools.map((tool) => tool.name));
  const allTools = [
    ...registryTools,
    ...(runScopedTools ?? [])
      .filter((definition) => !registeredNames.has(definition.name))
      .map(toModelToolDefinition),
  ];
  if (activeToolNames.length === 0) {
    return [];
  }

  const allowed = new Set(
    getRuntimeActiveToolNames(
      activeToolNames,
      repoIntelligenceMode,
      hasCapabilityRuntime,
      toolConstructionMode,
      hasAgentExecutorPlane,
      (runScopedTools ?? []).some((tool) => tool.hasOutputSchema === true),
      hasModelVisibleSkills,
    ),
  );
  return filterModelToolAliases(allTools
    .filter((tool) => (
      allowed.has(tool.name)
      && (hasVisualObservationOwner || !VISUAL_TOOL_NAMES.has(tool.name)
        || getRegisteredToolDefinition(tool.name)?.source.kind !== 'builtin')
      && (allowManagedProtocolTool || !isManagedProtocolToolName(tool.name))
    )))
    .map((tool) => {
      // FEATURE_221: white-label the kodax_manual description (no-op unless a
      // non-default productName is set, so the default surface is unchanged).
      const branded = withManualToolBranding(projectModelToolDefinition(tool,
        getRegisteredToolDefinition(tool.name)?.source), selfManualProductName);
      // FEATURE_189 Batch 3 B.2 — progressive disclosure: deferred tools
      // emit a one-line searchHint instead of the full description until
      // the per-context unlock set marks them. The schema parameters are
      // unchanged so the tool stays callable with just the hint, but the
      // model only sees the rich teaching content after `tool_search`.
      if (!isDeferredTool(branded.name) || getRegisteredToolDefinition(branded.name)?.source.kind !== 'builtin') return branded;
      if (unlockedDeferredTools && unlockedDeferredTools.has(branded.name)) return branded;
      const hint = DEFERRED_TOOL_HINTS[branded.name];
      if (!hint) return branded;
      return { ...branded, description: hint };
    });
}
