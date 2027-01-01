/**
 * LLM adapter — bridges the runner-driven AMA chain to the KodaX provider
 * stream surface.
 *
 * Hosts `buildRunnerLlmAdapter` (the per-run factory that returns a
 * `(messages, agent) => RunnerLlmResult` adapter consumed by `Runner.run`)
 * plus the C1-parity helpers (`agentNameToManagedRole`,
 * `flattenNormalizedForEmitterInput`) that drive the fenced-block fallback
 * path. The adapter owns: system-message folding, throttle reminder
 * injection, per-role reasoning ladder resolution, the second-tier
 * retry/recovery loop, max_tokens L4 escalation + L5 continuation, the
 * P2b write-turn cap, cost accounting, iteration events, and tool-call
 * fence-fallback synthesis.
 *
 * Extracted from `task-engine/runner-driven.ts` lines ~1340–2187 of the
 * pre-FEATURE_171 monolith as part of FEATURE_171 (v0.7.41) modular
 * split. Zero behavior change — bodies are byte-identical to the
 * previous in-file declarations.
 */

import { randomUUID } from 'node:crypto';
import { applyProviderPrepareHook } from '../../../agent-runtime/provider-hook.js';
import { notifyOutputLimit, outputContinuationPrompt } from '../../../agent-runtime/max-tokens-continuation.js';
import type { RuntimeSessionState } from '../../../agent-runtime/runtime-session-state.js';
import { markRuntimeSelectionChanged } from '../../../agent-runtime/runtime-session-state.js';
import {
  summarizePermissionContextTools,
  withEffectivePermissionContext,
  type PermissionContextToolSummary,
} from '../../../prompts/effective-permissions.js';
import {
  buildRunEphemeralObservationBlocks,
  hasEphemeralMedia,
  omitsKodaXGuidance,
  projectRunStartEphemeralBlocks,
  renderEphemeralContextSuffix,
} from '../../../prompts/prompt-spec.js';
import { getRegistryManagedAgentContext } from '../../../tools/model-tool-definition.js';
import { usesManagedToolView } from '../../../tools/managed-tool-contract.js';
import { projectToolSearchResultParameters } from '../../../tools/tool-search-model-result.js';
import { projectManagedToolActivation, type ManagedToolActivationFacts } from '../../../tools/managed-tool-activation.js';
import { getRegisteredToolDefinition } from '../../../tools/registry.js';
import { filterModelToolAliases } from '../../../agent-runtime/tool-resolution.js';

import {
  canReadWithModelTools,
  getBoundScriptModelLeaves,
  getScriptModelContracts,
  projectScriptModelTools,
  SCRIPT_MODEL_TOOL_NAMES,
  withScriptModeGuidance,
} from '../../../agent-runtime/script/model.js';
import type {
  KodaXContentBlock,
  KodaXEphemeralSuffix,
  KodaXMessage,
  KodaXReasoningRequest,
  KodaXProviderStreamOptions,
  KodaXRedactedThinkingBlock,
  KodaXRetryAfterEvent,
  KodaXThinkingBlock,
  KodaXTokenUsage,
  KodaXToolDefinition,
  KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { prepareUserInputMemory } from '../../../user-input-memory.js';
import {
  KODAX_ESCALATED_MAX_OUTPUT_TOKENS,
  KodaXProviderError,
  KodaXContextOverflowError,
  createCallerCallbackTracker,
  classifyStopReason,
  resolvePromptCacheDisabled,
  resolveWireEffort,
  setImagePixelCap,
  withProviderRequestCredential,
} from '@kodax-ai/llm';
import {
  attachRunnerRecoveryTranscript,
  createRollingVideoRetentionState,
  evictRollingVideos,
  foldRollingSlotImages,
  GenerationSuspensionError,
  reclaimReservedResponseTokens,
  getProviderReasoningCacheOptions,
  recordRejectedEffort,
  buildAssistantMessageFromLlmResult,
  type Agent,
  type RollingVideoRetentionState,
  type RunnerLlmResult,
} from '@kodax-ai/agent';
import { resolveProvider } from '../../../providers/index.js';
import {
  acceptRequestImages,
  acceptRequestVideos,
  commitSessionOmissions,
  createTextRecoveryState,
  projectTextRecovery,
  restoreSessionOmissions,
  tryTextRecovery,
} from '../../../resilience/text-recovery.js';
import {
  KODAX_MAX_MAXTOKENS_RETRIES,
  KODAX_MAX_EMPTY_COMPLETION_RETRIES,
  KODAX_EMPTY_COMPLETION_RETRY_BASE_DELAY_MS,
  MANAGED_RUNNER_PANIC_ITERATIONS,
} from '../../../constants.js';
import {
  cleanupIncompleteToolCalls,
  validateAndFixToolHistory,
} from '@kodax-ai/agent';
import {
  bucketProviderPayloadSize,
  estimateProviderPayloadBytes,
} from '../../../agent-runtime/provider-payload.js';
import {
  applyPhysicalBudgetToRecoveryDecision,
  createPhysicalAttemptBudget,
  describeTransientProviderRetry,
  extractProviderHttpStatus,
  type PhysicalAttemptBudget,
} from '../../../agent-runtime/provider-retry-policy.js';
import { emitResilienceDebug } from '../../../agent-runtime/resilience-debug.js';
import {
  ProviderRecoveryCoordinator,
  StableBoundaryTracker,
  classifyResilienceError,
  resolveResilienceConfig,
  telemetryBoundary,
  telemetryClassify,
  telemetryDecision,
  telemetryRecovery,
} from '../../../resilience/index.js';
import { providerResilienceConfigFromTimeouts } from '../../../timeouts.js';
import { attachProviderFailure, buildProviderExecutionFailure } from '../../../execution-failure.js';
import { waitForRetryDelay } from '../../../retry-handler.js';
import {
  createCostTracker,
  formatCostReport,
  getSummary as getCostSummary,
  recordRetry as recordCostRetry,
  recordUsage as recordCostUsage,
  trackedUsage,
  type CostTracker,
} from '../../../agent-runtime/middleware/cost-tracker.js';
import { countTokens, estimateTokens } from '../../../tokenizer.js';
import { listRunScopedTools, runScopedToolMap } from '../../../agent-runtime/run-scoped-tools.js';
import {
  applyDeferredToolLoading,
  collectDeferredToolNames,
  fitToolSchemasToContext,
} from '../../../agent-runtime/tool-exposure-planner.js';
import { emitEffectiveTaskConfig } from '../../../agent-runtime/effective-config.js';
import {
  createRuntimeContextBudgetSnapshot,
  estimateToolSchemaTokens,
  partitionContextBudgetMessages,
} from '../../../agent-runtime/context-budget.js';
import {
  resolveReasoningMode,
  resolveRoleEffort,
} from '../../../reasoning.js';
import { mapLegacyReasoningModeToEffortIntent, reconcileAssistantContent, type KodaXAssistantBlock, type KodaXAnthropicHistory } from '@kodax-ai/llm';
import type {
  KodaXEvents,
  KodaXExecutionFailure,
  KodaXOptions,
  KodaXPromptCacheDiagnosticEvent,
  KodaXReasoningMode,
  KodaXToolExecutionContext,
  KodaXWireReasoningEffort,
} from '../../../types.js';
import { computeWireCalibrationRatio, resolveContextTokenCount } from '../../../token-accounting.js';
import {
  applyContextCapacityReserveOverride,
  degradeIrreducibleUserInputs,
  guardPagedInputResponse,
  pagedInputProgress,
  type UserInputDegradationCache,
} from '../../../capacity-recovery.js';
import type { KodaXOutputSegmentMode } from '../../../output-segments.js';
import {
  emitProviderRateLimit,
  emitStreamEnd,
} from '../../../agent-runtime/event-emitter.js';
import {
  emitPromptCacheDiagnosticRequest,
  emitNativePromptCacheDiagnosticRequest,
  emitPromptCacheDiagnosticResponse,
  hashProviderVisibleMessages,
  normalizeDiagnosticEnvelope,
} from '../../../agent-runtime/prompt-cache-diagnostics.js';
import { derivePromptCacheAffinityKey } from '../../../agent-runtime/prompt-cache-affinity.js';
import {
  createManagedOutputTextFilter,
  sanitizeManagedOutputText,
  sanitizeManagedUserFacingText,
} from './sanitize.js';
import type { ContextTokenSnapshotRef } from './compaction.js';
import { composeEphemeralSuffixes } from './craft-reflection.js';
import { incrementManagedBudgetUsage } from './budget.js';
import type { TodoStore } from '../../todo-store.js';
import { streamKeepingCacheWarm } from '../../../agent-runtime/prompt-cache-warmer.js';
import {
  buildTodoReminderText,
  detectAgentTransition,
  isTodoReminderDue,
  resetTodoReminderState,
  shouldFireTodoReminder,
  tickTodoReminder,
  type TodoReminderState,
} from '../../todo-throttle-reminder.js';
import {
  consumeAgentCompletionTodoReminderText,
  consumeTodoDriftReminderText,
  type TodoDriftReminderState,
} from '../../todo-drift-reminder.js';

/**
 * Cumulative token state captured by the LLM adapter across a full
 * runner chain, exposed back to `runManagedTaskViaRunner` so it can
 * populate `result.contextTokenSnapshot`. The REPL UI uses the snapshot
 * to refresh its token counter after every run.
 */
function resolveManagedAssembledTools(
  agent: Agent,
  options: KodaXOptions,
): KodaXToolDefinition[] {
  const managedContext = getRegistryManagedAgentContext(agent);
  const registryManaged = managedContext !== undefined;
  const managedToolView = usesManagedToolView(agent, options.context);
  let wireTools: KodaXToolDefinition[] = (registryManaged ? filterModelToolAliases(agent.tools ?? []) : agent.tools ?? [])
    .map(t => ({ name: t.name, description: t.description, input_schema: t.input_schema, ...(t.strict ? { strict: t.strict } : {}), ...(t.grammar ? { grammar: structuredClone(t.grammar) } : {}) }));

  // Presentation only: keep the execution inventory and AMA capability teaching intact.
  // Unknown extension inventories and child contracts retain native search.
  if (managedContext && managedToolView
    && [managedContext.extensionRuntime, options.extensionRuntime].every(runtime =>
      !runtime || runtime.listCapabilityProviders?.().every(provider => typeof provider.search !== 'function') === true)
    && ['code_search', 'grep', 'glob', 'read', 'tool_search', 'tool_call'].every(name =>
      wireTools.some(tool => tool.name === name)
      && getRegisteredToolDefinition(name)?.source.kind === 'builtin')) {
    wireTools = wireTools.filter(tool => tool.name !== 'code_search');
  }

  return [...projectScriptModelTools(agent, wireTools)];
}

/**
 * Shared wire-level projection helpers used identically by main turns
 * (`buildRunnerLlmAdapter`) and shared-prefix compaction (`buildManagedTaskCompactionHook`)
 * so both requests emit byte-identical `tools[]`, `system`, and `messages[]` prefixes.
 */
export function resolveManagedWireTools(
  agent: Agent,
  options: KodaXOptions,
  facts?: ManagedToolActivationFacts,
): KodaXToolDefinition[] {
  const managedContext = getRegistryManagedAgentContext(agent);
  const assembled = resolveManagedAssembledTools(agent, options);
  const runScopedToolDefs = listRunScopedTools(managedContext?.extensionRuntime ?? options.extensionRuntime);
  const projected = projectManagedToolActivation(agent, assembled, options.context, [], facts);
  return applyDeferredToolLoading(projected, collectDeferredToolNames(projected, runScopedToolDefs));
}

function collectExecutableToolEntries(
  baseTools: readonly { readonly name: string }[],
  boundLeaves: readonly { readonly name: string }[] | undefined,
): readonly { readonly name: string }[] {
  if (boundLeaves === undefined) return baseTools;
  const seen = new Set<string>();
  const combined: Array<{ readonly name: string }> = [];
  for (const tool of baseTools) {
    if (SCRIPT_MODEL_TOOL_NAMES.includes(tool.name) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    combined.push(tool);
  }
  for (const leaf of boundLeaves) {
    if (seen.has(leaf.name)) continue;
    seen.add(leaf.name);
    combined.push(leaf);
  }
  return combined;
}

function resolveExecutableToolNames(agent: Agent): ReadonlySet<string> | undefined {
  const boundLeaves = getBoundScriptModelLeaves(agent);
  if (agent.tools === undefined && boundLeaves === undefined) return undefined;
  return new Set(
    collectExecutableToolEntries(filterModelToolAliases(agent.tools ?? []), boundLeaves)
      .map((tool) => tool.name),
  );
}

function resolveManagedPermissionTools(
  agent: Agent,
  tools: readonly KodaXToolDefinition[],
  extensionRuntime?: KodaXOptions['extensionRuntime'],
): readonly PermissionContextToolSummary[] | undefined {
  // Prefer the executable tool inventory (`agent.tools`) over projected wire
  // tools so context-folding or deferred loading behind `tool_call` never
  // downgrades permission wording. For Script-wrapped agents, replace the
  // `script_*` wrappers with their bound callable leaves so permission
  // framing reflects actual executable capabilities rather than the sandbox
  // entry itself. An Agent created without `agent.tools` falls back to
  // `tools` (or `undefined` when empty for legacy full text).
  const boundLeaves = getBoundScriptModelLeaves(agent);
  const baseTools = agent.tools ?? tools;
  if (agent.tools === undefined && boundLeaves === undefined && baseTools.length === 0) return undefined;
  const capabilityTools = collectExecutableToolEntries(baseTools, boundLeaves);
  const managedContext = getRegistryManagedAgentContext(agent);
  const runScopedTools = runScopedToolMap(
    listRunScopedTools(managedContext?.extensionRuntime ?? extensionRuntime),
  );
  return summarizePermissionContextTools(
    capabilityTools,
    (name) => getRegisteredToolDefinition(name)?.sideEffect ?? runScopedTools.get(name)?.sideEffect,
  );
}

export function buildManagedWireSystem(
  agent: Agent,
  tools: readonly KodaXToolDefinition[],
  baseSystem: string,
  context?: KodaXOptions['context'],
  extensionRuntime?: KodaXOptions['extensionRuntime'],
): string {
  return withEffectivePermissionContext(
    withScriptModeGuidance(agent, tools, baseSystem),
    context,
    resolveManagedPermissionTools(agent, tools, extensionRuntime),
  );
}

export function projectManagedWireMessages(
  agent: Agent,
  messages: readonly KodaXMessage[],
  tools: readonly KodaXToolDefinition[],
  options: KodaXOptions,
  rollingVideoRetentionState?: RollingVideoRetentionState,
): KodaXMessage[] {
  let wireMessages = validateAndFixToolHistory(cleanupIncompleteToolCalls([...messages]));
  wireMessages = options.context?.toolResultRecovery?.project(wireMessages) ?? wireMessages;
  wireMessages = foldRollingSlotImages(wireMessages).messages;
  wireMessages = evictRollingVideos(
    wireMessages,
    rollingVideoRetentionState ? { state: rollingVideoRetentionState, dryRun: true } : undefined,
  ).messages;
  if (!usesManagedToolView(agent, options.context)
    || getRegisteredToolDefinition('tool_search')?.source.kind !== 'builtin') {
    return wireMessages;
  }
  const native = new Set(tools.map(tool => tool.name));
  const leaves = getScriptModelContracts(agent, tools)?.leaves.filter(tool => !native.has(tool.name)) ?? [];
  return projectToolSearchResultParameters(wireMessages, [...tools, ...leaves]);
}

export interface RunnerAdapterTokenState {
  totalTokens: number;
  lastUsage?: KodaXTokenUsage;
  source: 'api' | 'estimate';
  /** What every model call of the Run used together; absent once a call did not report it. */
  runUsage?: KodaXTokenUsage;
  /** A model call of the Run did not report what it used. */
  runUsageIncomplete?: true;
}

/**
 * True when a successfully-returned provider turn carries no public output:
 * no text and no tool calls. Thinking blocks do not count here. Distinct from a
 * stream-incomplete error (which throws before reaching here) and from a
 * canonical text-only termination (text present, no tool — the FEATURE_190
 * V2 exit path). See KODAX_MAX_EMPTY_COMPLETION_RETRIES for why the
 * adapter re-streams instead of returning such a turn to the runner.
 */
function isEmptyCompletion(raw: {
  textBlocks?: readonly { text: string }[];
  toolBlocks?: readonly KodaXToolUseBlock[];
}): boolean {
  const toolCount = raw.toolBlocks?.length ?? 0;
  if (toolCount > 0) return false;
  const rawText = (raw.textBlocks ?? []).map((b) => b.text).join('');
  const visible = sanitizeManagedUserFacingText(rawText).trim();
  return visible.length === 0 || visible === '...';
}

function managedProviderAbortError(): Error {
  const error = new Error('Managed provider work cancelled by caller.');
  error.name = 'AbortError';
  return error;
}

// The recovery carrier is the Runner transcript this call received. Request
// copies are normalized for the provider (pairing repair, degraded inputs,
// continuation turns) and must never become persisted history.
function throwIfManagedProviderAborted(
  signal: AbortSignal | undefined,
  recoveryTranscript: readonly KodaXMessage[],
): void {
  if (!signal?.aborted) return;
  const error = managedProviderAbortError();
  attachRunnerRecoveryTranscript(error, recoveryTranscript);
  throw error;
}

/**
 * A Stop ends the provider call even when the provider never observes its
 * abort signal; a lost body cancellation would otherwise hold the Run until
 * the HTTP body timeout and report a network failure. The abandoned call is
 * asked to cancel again and its late outcome is recorded, never raised.
 */
async function raceManagedProviderStop<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  abandon: () => void,
): Promise<T> {
  if (!signal) return operation;
  let onAbort: (() => void) | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    // A provider that honours the signal settles first and keeps its own cause.
    onAbort = () => { grace = setTimeout(() => reject(managedProviderAbortError()), 0); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, stopped]);
  } catch (error: unknown) {
    if (signal.aborted) {
      abandon();
      operation.catch((late: unknown) => emitResilienceDebug('[resilience:abandoned-after-stop]', {
        error: late instanceof Error ? late.name : typeof late,
      }));
    }
    throw error;
  } finally {
    clearTimeout(grace);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function rethrowObservedManagedProviderAbort(
  signal: AbortSignal | undefined,
  error: Error,
  recoveryTranscript: readonly KodaXMessage[],
): void {
  if (!signal?.aborted) return;
  attachRunnerRecoveryTranscript(error, recoveryTranscript);
  throw error;
}

async function waitForManagedProviderRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
  recoveryTranscript: readonly KodaXMessage[],
): Promise<void> {
  throwIfManagedProviderAborted(signal, recoveryTranscript);
  try {
    await waitForRetryDelay(delayMs, signal);
  } catch (error: unknown) {
    if (signal?.aborted) {
      const abortError = managedProviderAbortError();
      attachRunnerRecoveryTranscript(abortError, recoveryTranscript);
      throw abortError;
    }
    throw error;
  }
  throwIfManagedProviderAborted(signal, recoveryTranscript);
}

function estimateFinalEnvelopeTokens(
  messages: readonly KodaXMessage[],
  tools: readonly KodaXToolDefinition[],
  system: string,
  ephemeralSuffix?: KodaXEphemeralSuffix,
  estimateOpts?: { readonly includeThinking?: boolean },
): number {
  const toolSchemaTokens = tools.reduce(
    (total, definition) => total + estimateToolSchemaTokens(definition),
    0,
  );
  return estimateTokens(messages, estimateOpts)
    + countTokens(system)
    + toolSchemaTokens
    + countTokens(ephemeralSuffix?.content ?? '');
}

function appendEphemeralSuffixToMessages(
  messages: readonly KodaXMessage[],
  ephemeralSuffix: KodaXEphemeralSuffix | undefined,
): KodaXMessage[] {
  const suffix = ephemeralSuffix?.content;
  if (!suffix) return [...messages];
  const last = messages.at(-1);
  if (last?.role !== 'user') {
    return [
      ...messages,
      {
        role: 'user',
        content: suffix,
        _synthetic: true,
        _source: 'ephemeral-runtime-suffix',
      },
    ];
  }
  const content = typeof last.content === 'string'
    ? last.content.length > 0
      ? `${last.content}\n\n${suffix}`
      : suffix
    : [...last.content, { type: 'text' as const, text: suffix }];
  return [...messages.slice(0, -1), { ...last, content }];
}

export { hashProviderVisibleMessages };

/** Resolve the provider reasoning envelope shared by the managed request and
 * its cache-stable compaction request. Keeping this in one function prevents
 * the two payload prefixes from drifting and invalidating provider KV cache. */
export function resolveManagedProviderReasoning(
  options: KodaXOptions,
  agent: Agent,
): KodaXReasoningRequest {
  const userCeiling: KodaXWireReasoningEffort =
    options.effort ?? mapLegacyReasoningModeToEffortIntent(resolveReasoningMode(options));
  const effort = resolveRoleEffort(userCeiling, agent.reasoning);
  if (effort !== 'none') return { enabled: true, effort };
  // With no reasoning choice, 'off' is only a default: a model that cannot turn thinking off
  // uses its own default instead of refusing the request. An explicit choice stays explicit.
  const chosen = options.effort !== undefined || options.reasoningMode !== undefined || options.thinking !== undefined;
  return chosen ? { enabled: false, effort: 'none' } : { enabled: false };
}

export function buildRunnerLlmAdapter(
  baseOptions: KodaXOptions,
  overrideStream?: (
    messages: readonly KodaXMessage[],
    tools: readonly KodaXToolDefinition[],
    system: string,
    ephemeralSuffix?: KodaXEphemeralSuffix,
  ) => Promise<{ textBlocks?: readonly { text: string }[]; toolBlocks?: readonly KodaXToolUseBlock[] }>,
  tokenStateRef?: { current: RunnerAdapterTokenState },
  /**
   * @deprecated Ignored compatibility slot; the Scout reasoning chain is retired.
   * Kept positional so old SDK callers do not shift later arguments.
   */
  getScoutReasoningHint?: () => KodaXReasoningMode | undefined,
  /**
   * v0.7.40 — optional API-accurate context-size snapshot ref. The
   * adapter writes this ref after each successful LLM stream so the
   * AMA compaction hook (`buildManagedTaskCompactionHook`) can read
   * `usage.totalTokens` + delta-adjusted message growth instead of
   * the transcript-only estimate. Without this wiring, the hook
   * systematically underestimated context by the system + tools
   * schema overhead (~20-35k after FEATURE_114 4→2 role
   * consolidation) and never triggered compaction. See
   * `_internal/managed-task/compaction.ts` for the consumer side.
   */
  contextTokenSnapshotRef?: ContextTokenSnapshotRef,
  /**
   * FEATURE_097 (v0.7.34) §5 ② — Layer 2 throttle reminder hook. When
   * provided, the adapter:
   *   1. detects agent transitions and resets the counter on each one
   *   2. checks `shouldFireTodoReminder` before each provider call;
   *      if it fires, appends a synthetic user/context message so the
   *      stable leading system prompt remains cacheable
   *   3. ticks the counter forward (one round = one adapter call)
   * Omitting either argument disables the reminder logic entirely
   * (older callers / unit-test fixtures).
   */
  todoStore?: TodoStore,
  todoReminderState?: TodoReminderState,
  /**
   * Per-run iteration counter holder shared with the idle-yield outer
   * loop. The counter must live in the SAME scope as the Runner's tool
   * loop it reports against: the caller resets `current` to 0 at the top
   * of every `runOnce` (each fresh `Runner.run`), so the value the
   * adapter reports stays aligned with the Runner's per-invocation
   * iteration index even across idle-yield resumes. Omitting it (tests /
   * direct invocations) falls back to a
   * local per-adapter counter — same shape, just not reset across runs.
   */
  iterationStateRef?: { current: number },
  /**
   * Warn-only todo drift nudge. The runner arms this after a successful
   * work tool completes while pending todos exist but no item is active;
   * the adapter consumes it once on the next provider call.
   */
  todoDriftReminderState?: TodoDriftReminderState,
  contextBudgetCatalogs?: {
    readonly skillCatalogText?: string;
    readonly selectedSkillText?: string;
    readonly mcpCatalogText?: string;
    readonly contextWindow?: number;
  },
  /** Volatile request-only context appended after Provider cache breakpoints. */
  getEphemeralSuffix?: (runtimeReminderSuffix?: KodaXEphemeralSuffix) => KodaXEphemeralSuffix | undefined,
  userInputDegradationCache?: UserInputDegradationCache,
  hasPendingRecoveryInput?: () => boolean,
  getToolActivationFacts?: () => ManagedToolActivationFacts,
  getRuntimeSelection?: () => Pick<RuntimeSessionState, 'modelSelection' | 'thinkingLevel' | 'selectionRevision'>,
  runBudgetControls?: {
    readonly onUsage?: (usage: KodaXTokenUsage) => void;
    readonly isTokenBudgetExhausted?: () => boolean;
    readonly isWrapUpTurn?: () => boolean;
    readonly isCircuitBreakerWrapUpTurn?: () => boolean;
  },
  rollingVideoRetentionState?: RollingVideoRetentionState,
  physicalAttemptBudget?: PhysicalAttemptBudget,
): (messages: readonly KodaXMessage[], agent: Agent) => Promise<RunnerLlmResult> {
  // FEATURE_072 parity: the REPL's token-count indicator reads
  // `onIterationEnd` to refresh after each worker LLM turn. The iteration
  // index is reported as the `iter` of `onIterationStart`/`onIterationEnd`;
  // `maxIter` reports the real per-Runner mechanical fuse. It is not a
  // cumulative managed-task budget: the caller resets `iterationStateRef`
  // before every fresh idle-yield `runOnce` invocation.
  const localIterationState = { current: 0 };
  const textRecovery = createTextRecoveryState();
  const videoRetention = rollingVideoRetentionState ?? createRollingVideoRetentionState();
  const iterationState = iterationStateRef ?? localIterationState;
  const MAX_ITER_HINT = MANAGED_RUNNER_PANIC_ITERATIONS;

  // FEATURE_296 T5/T6 (ADR-067): per-run request-recovery state — the cache
  // of degraded copies for irreducibly oversized fresh user inputs, and the
  // tool-execution context backing the spill artifact.
  const userInputSpillCtx: KodaXToolExecutionContext = { backups: new Map(),
    toolResultRecovery: baseOptions.context?.toolResultRecovery,
    isPagedContentRecoveryAllowed: baseOptions.context?.isPagedContentRecoveryAllowed };

  const requireUserInputDegradationCache = (): UserInputDegradationCache => {
    if (userInputDegradationCache === undefined) {
      throw new Error('Managed LLM adapter requires a run-owned user-input degradation cache.');
    }
    return userInputDegradationCache;
  };

  const options = baseOptions;
  const physicalBudget = physicalAttemptBudget ?? createPhysicalAttemptBudget(baseOptions.maxProviderAttempts);
  const hasRunEphemeralMedia = hasEphemeralMedia(baseOptions.context?.prompt);
  const runEphemeralBlocks = buildRunEphemeralObservationBlocks(baseOptions.context?.prompt);
  const runEphemeralText = renderEphemeralContextSuffix(baseOptions.context?.prompt);
  const hasRunEphemeralText = runEphemeralText !== undefined;
  const hasRunEphemeralContext = (baseOptions.context?.prompt?.ephemeral?.length ?? 0) > 0;
  let runAnchorUserMessage: KodaXMessage | undefined;
  let runAnchorCaptured = false;
  // Cost tracker — one per session; `recordUsage` is called after every
  // provider.stream usage payload. REPL /cost reads through
  // `events.getCostReport.current`.
  let costTracker: CostTracker = createCostTracker();
  if (options.events?.getCostReport) {
    options.events.getCostReport.current = () =>
      formatCostReport(getCostSummary(costTracker));
  }
  return async (messages, agent) => {
    const selection = getRuntimeSelection?.();
    const selectionRevision = selection?.selectionRevision ?? 0;
    const options: KodaXOptions = { ...baseOptions, ...(selection ? {
      provider: selection.modelSelection.provider ?? baseOptions.provider,
      model: selection.modelSelection.model, modelOverride: selection.modelSelection.model,
      effort: selection.thinkingLevel ?? baseOptions.effort,
    } : {}) };
    const outputId = `output_${randomUUID()}`;
    let activeProviderRequestId: string | undefined;
    let outputTextFilter = createManagedOutputTextFilter();
    try {
    if (options.events?.isGenerationSuspensionRequested?.()) throw new GenerationSuspensionError();
    let activeModel = options.modelOverride ?? options.model;
    let providerReasoning = resolveManagedProviderReasoning(options, agent);
    // Strip every leading contiguous system message and concatenate their
    // content. v0.7.22-style flows pushed a single agent-instructions system
    // prompt and nothing else, so taking only `messages[0]` was enough. The
    // Runner-driven path stacks [compaction-summary, post-compact-ledger,
    // post-compact-file-content, ...] after compaction+inject, and after a
    // handoff `replaceSystemMessage` only swaps [0] — the rest stay leading
    // system entries. Keeping only the first one would strand agent role
    // instructions (the Worker role prompt) behind the summary and
    // still leak secondary system messages into the transcript, which the
    // provider layer now merges but which would otherwise confuse strict
    // proxies that reject any non-leading system message.
    let cut = 0;
    while (cut < messages.length && messages[cut]?.role === 'system') {
      cut += 1;
    }
    const systemParts: string[] = [];
    for (let i = 0; i < cut; i += 1) {
      const content = messages[i]!.content;
      const text = typeof content === 'string' ? content : '';
      if (text.trim().length > 0) {
        systemParts.push(text);
      }
    }
    const prepared = await applyProviderPrepareHook({ provider: options.provider, model: activeModel,
      reasoningMode: providerReasoning.effort, systemPrompt: systemParts.join('\n\n') });
    if (prepared.blockedReason) throw new Error(prepared.blockedReason);
    options.provider = prepared.provider;
    options.model = options.modelOverride = activeModel = prepared.model;
    if (prepared.reasoningMode !== undefined) {
      providerReasoning = { enabled: prepared.reasoningMode !== 'none', effort: prepared.reasoningMode };
    }
    options.effort = providerReasoning.effort;
    if (selection && (selection.selectionRevision ?? 0) === selectionRevision) {
      selection.modelSelection = { provider: options.provider, model: activeModel };
      selection.thinkingLevel = options.effort;
      markRuntimeSelectionChanged(selection);
    }
    const baseSystem = prepared.systemPrompt;
    const transcript = messages.slice(cut);
    const recoveryTranscript: readonly KodaXMessage[] = transcript;
    const runtimeReminders: string[] = [];
    const isWrapUpTurn = runBudgetControls?.isWrapUpTurn?.() === true;

    if (!isWrapUpTurn) {
      const executableTools = resolveExecutableToolNames(agent);
      const canTodoCreate = executableTools === undefined || executableTools.has('todo_create');
      const canTodoUpdate = executableTools === undefined || executableTools.has('todo_update');
      const omitGuidance = omitsKodaXGuidance(options.context?.prompt)
        || Boolean(options.context?.systemPromptOverride?.trim());
      const latest = transcript.at(-1);
      const latestIsRealUserInput = latest?.role === 'user'
        && latest._synthetic !== true
        && (
          typeof latest.content === 'string'
          || latest.content.some((block) => block.type !== 'tool_result')
        );

      if (todoStore && todoDriftReminderState && canTodoUpdate) {
        if (!latestIsRealUserInput) {
          const reminder = consumeTodoDriftReminderText(todoDriftReminderState, todoStore);
          if (reminder) {
            runtimeReminders.push(reminder);
          }
          const completionReminder = consumeAgentCompletionTodoReminderText(
            todoDriftReminderState,
            todoStore,
            transcript,
          );
          if (completionReminder) {
            runtimeReminders.push(completionReminder);
          }
        } else if (!todoDriftReminderState.agentCompletionTranscriptInitialized.current) {
          // Initialize the historical completion baseline on Turn 1 without consuming
          // a fresh checkpoint after a user correction.
          consumeAgentCompletionTodoReminderText(todoDriftReminderState, todoStore, transcript);
        }
      }

      if (todoStore && todoReminderState && (canTodoCreate || canTodoUpdate)) {
        if (detectAgentTransition(todoReminderState, agent.name)) {
          resetTodoReminderState(todoReminderState);
        }
        if (!latestIsRealUserInput) {
          const todoCapabilities = {
            canCreate: canTodoCreate,
            canUpdate: canTodoUpdate,
            omitKodaxGuidance: omitGuidance,
          };
          if (shouldFireTodoReminder(todoReminderState, todoStore, todoCapabilities)) {
            const reminder = buildTodoReminderText(
              todoStore,
              todoReminderState.roundsSinceUpdate.current,
              todoCapabilities,
            );
            runtimeReminders.push(reminder);
          }
          tickTodoReminder(todoReminderState);
        } else if (!isTodoReminderDue(todoReminderState)) {
          // Turn 0 (opening user prompt) and sub-cooldown user follow-ups still advance the
          // round counter so initial (8) and recurring (16, 24, ...) cadences never drift,
          // while deferring when already due holds the counter steady until the next tool turn.
          tickTodoReminder(todoReminderState);
        }
      }
    }

    const runtimeReminderSuffix: KodaXEphemeralSuffix | undefined =
      runtimeReminders.length > 0 ? { content: runtimeReminders.join('\n\n') } : undefined;
    const ephemeralSuffix = getEphemeralSuffix
      ? getEphemeralSuffix(runtimeReminderSuffix)
      : runtimeReminderSuffix;

    const managedContext = getRegistryManagedAgentContext(agent);
    const registryManaged = managedContext !== undefined;
    const managedToolView = usesManagedToolView(agent, options.context);
    const assembledTools = resolveManagedAssembledTools(agent, options);
    // Preserve `wireTools` and `system` prefix on wrap-up turns so Prompt Cache
    // (38K-150K prefix) stays warm; disable tool calling via `toolChoice: 'none'`
    // (with automatic 400 fallback) + ephemeral wrap-up instruction + Runner's
    // `stripToolCallsFromLlmResult`.
    const activateTools = (_source: readonly KodaXMessage[]) =>
      resolveManagedWireTools(agent, options, getToolActivationFacts?.());
    let wireTools = activateTools(transcript);
    const projectSearchResults = (source: readonly KodaXMessage[], tools: readonly KodaXToolDefinition[] = wireTools): KodaXMessage[] => {
      if (!managedToolView
        || getRegisteredToolDefinition('tool_search')?.source.kind !== 'builtin') return [...source];
      const native = new Set(tools.map(tool => tool.name));
      const leaves = getScriptModelContracts(agent, tools)?.leaves.filter(tool => !native.has(tool.name)) ?? [];
      return projectToolSearchResultParameters(source, [...tools, ...leaves]);
    };
    const buildWireSystem = (source: string, tools: readonly KodaXToolDefinition[]) =>
      buildManagedWireSystem(agent, tools, source, options.context, options.extensionRuntime);
    let system = withEffectivePermissionContext(
      baseSystem,
      options.context,
      resolveManagedPermissionTools(agent, assembledTools, options.extensionRuntime),
    );
    let lastSentWireMessages: readonly KodaXMessage[] = transcript;
    let lastSentEphemeralSuffix: KodaXEphemeralSuffix | undefined = ephemeralSuffix;
    let lastWireEstimateOpts: { readonly includeThinking: boolean } | undefined;

    // Built-in Worker/Script roots inherit the current Session effort.
    // Only an explicitly declared specialist profile adds a role constraint.

    iterationState.current += 1;
    // One model turn of the Run; descendants charge theirs in the substrate loop.
    if (options.context?.managedWorkBudget) incrementManagedBudgetUsage(options.context.managedWorkBudget);
    options.events?.onIterationStart?.(iterationState.current, MAX_ITER_HINT);

    // FEATURE_164 (v0.7.41) — mid-iteration yield retired here.
    //
    // The legacy v0.7.26 F1 parity check used to fire `hasQueuedFollowUp`
    // at this exact boundary and `return { text:'', toolCalls:[] }` to
    // force Runner.run to exit the loop. v0.7.40 FEATURE_159 made it
    // worse by routing the predicate through MessageQueue directly —
    // any user-typed prompt entering the queue mid-Q1 triggered the
    // empty-turn yield, polluting the transcript with `{type:'text',
    // text:''}` placeholder, surfacing `[No response text was produced
    // for this round]` in the REPL, and feeding the model an empty
    // assistant turn before the next user message.
    //
    // Replacement: claudecode-style mid-turn injection via the agent
    // package's `beforeNextTurn` hook (see the Runner.run wiring in
    // `runManagedTaskViaRunnerInner`). The hook drains queued user
    // prompts AFTER tool execution and BEFORE the next LLM call,
    // splicing them as real user messages into the transcript — Worker
    // keeps running, the LLM sees the new prompts in its next turn,
    // and no empty assistant turn ever reaches the transcript.

    const diagnosticSessionId = options.context?.contextIdentitySessionId
      ?? options.session?.id;
    const diagnosticAgentId = options.context?.currentAgentId;
    const diagnosticParentAgentId = options.context?.parentAgentId;
    const diagnosticContextId = diagnosticSessionId === undefined
      ? undefined
      : diagnosticAgentId === undefined
        ? diagnosticSessionId
        : `${diagnosticSessionId}/agent/${encodeURIComponent(diagnosticAgentId)}`;
    const diagnosticContextIdentity = {
      ...(diagnosticContextId !== undefined
        ? { contextId: diagnosticContextId }
        : {}),
      contextKind: diagnosticAgentId !== undefined
        ? 'child' as const
        : 'root' as const,
      ...(diagnosticSessionId !== undefined && diagnosticAgentId !== undefined
        ? {
            parentContextId: diagnosticParentAgentId === undefined
              || diagnosticParentAgentId === '/root'
              ? diagnosticSessionId
              : `${diagnosticSessionId}/agent/${encodeURIComponent(diagnosticParentAgentId)}`,
          }
        : {}),
      ...(diagnosticAgentId !== undefined
        ? { agentId: diagnosticAgentId }
        : {}),
    };

    // Charge each physical request once, including attempts replaced by a
    // budget escalation. Only the last request describes the final context.
    let usageIncomplete = false;
    let usageModel = activeModel;
    const recordRequestUsage = (usage: KodaXTokenUsage | undefined): void => {
      if (!usage) {
        usageIncomplete = true;
        return;
      }
      costTracker = recordCostUsage(costTracker, {
        provider: options.provider ?? 'anthropic',
        model: usageModel ?? 'unknown',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cachedReadTokens,
        cacheWriteTokens: usage.cachedWriteTokens,
        cacheWriteTokensByTtl: usage.cachedWriteTokensByTtl,
      });
      runBudgetControls?.onUsage?.(usage);
    };
    let streamResult: {
      nativeHistory?: KodaXAnthropicHistory;
      contentBlocks?: readonly KodaXAssistantBlock[];
      textBlocks?: readonly { text: string }[];
      toolBlocks?: readonly KodaXToolUseBlock[];
      thinkingBlocks?: readonly (
        | KodaXThinkingBlock
        | KodaXRedactedThinkingBlock
      )[];
      usage?: KodaXTokenUsage;
      stopReason?: string;
    };
    if (overrideStream) {
      emitEffectiveTaskConfig(options, { agentMode: 'ama',
        toolScope: (agent.tools ?? []).map(tool => tool.name), modelToolScope: wireTools.map(tool => tool.name) });
      system = buildWireSystem(baseSystem, wireTools);
      if (!runAnchorCaptured && runEphemeralBlocks !== undefined) {
        runAnchorCaptured = true;
        if (options.session?.inputId === undefined) {
          runAnchorUserMessage = [...transcript].reverse().find(
            (message) => message.role === 'user'
              && !message._synthetic
              && !(Array.isArray(message.content) && message.content.length > 0
                && message.content.every((block) => block.type === 'tool_result')),
          );
        }
      }
      const overrideMessages = runEphemeralBlocks !== undefined
        ? projectRunStartEphemeralBlocks(
            projectSearchResults(transcript),
            runEphemeralBlocks,
            options.session?.inputId !== undefined
              ? { inputId: options.session.inputId }
              : {
                  fallbackMessage: runAnchorUserMessage,
                  ...(runAnchorUserMessage?.turnId !== undefined ? { turnId: runAnchorUserMessage.turnId } : {}),
                },
          ).messages
        : projectSearchResults(transcript);
      streamResult = await overrideStream(
        overrideMessages,
        wireTools,
        system,
        ephemeralSuffix,
      );
      recordRequestUsage(streamResult.usage);
    } else {
      const provider = resolveProvider(options.provider ?? 'anthropic');
      usageModel ??= provider.getModel?.();
      // Image estimates in this call follow the model it goes to (ADR-090).
      setImagePixelCap(provider.getModelDescriptor(activeModel)?.imagePixelCap);
      const availableToolDefinitions = assembledTools;
      const schemaContextWindow = contextTokenSnapshotRef?.contextWindow
        ?? contextTokenSnapshotRef?.current?.capacityWindow ?? contextBudgetCatalogs?.contextWindow;
      const fullSystemTokens = countTokens(system);
      const refreshWireTools = (source: readonly KodaXMessage[]): void => {
        const active = activateTools(source);
        wireTools = registryManaged && schemaContextWindow !== undefined ? fitToolSchemasToContext(active, {
          contextWindow: schemaContextWindow,
          reservedResponseTokens: provider.getEffectiveMaxOutputTokens(activeModel),
          systemTokens: fullSystemTokens,
        }) : active;
        system = buildWireSystem(baseSystem, wireTools);
      };
      refreshWireTools(transcript);
      // Fit conservatively against the existing full instructions, then project
      // using the actual disclosed contracts. No iterative fitting or tool loss.
      const providerName = options.provider ?? provider.name ?? 'anthropic';
      emitEffectiveTaskConfig(options, { agentMode: 'ama',
        toolScope: (agent.tools ?? []).map(tool => tool.name), modelToolScope: wireTools.map(tool => tool.name) });
      const reasoningCache = getProviderReasoningCacheOptions(provider, activeModel ?? provider.getModel(), options.context?.configHome);
      const rejectedEfforts = reasoningCache.rejectedReasoningEfforts ?? [];
      if (providerReasoning?.effort !== undefined && rejectedEfforts.length > 0) {
        const resolved = resolveWireEffort({ provider: providerName, model: activeModel ?? provider.getModel(), desiredEffort: providerReasoning.effort, rejectedEfforts });
        providerReasoning = { ...providerReasoning, effort: resolved.effort ?? 'none' };
      }
      const onReasoningEffortRejected = (event: Parameters<NonNullable<KodaXProviderStreamOptions['onReasoningEffortRejected']>>[0],
        providerRequestId: string) => {
        recordRejectedEffort(event.provider, event.model, event.effort, 'observed', new Date().toISOString(), options.context?.configHome, event.cacheScope);
        options.events?.onReasoningEffortRejected?.({ ...event, providerRequestId });
      };
      const supportsNativeEphemeralSuffix =
        typeof provider.supportsEphemeralSuffix === 'function'
        && provider.supportsEphemeralSuffix();
      const capabilityProfile = typeof provider.getCapabilityProfile === 'function'
        ? provider.getCapabilityProfile(activeModel)
        : undefined;
      if (hasRunEphemeralMedia) {
        const supportsEphemeralMedia =
          typeof provider.supportsEphemeralMedia === 'function'
            ? provider.supportsEphemeralMedia(activeModel)
            : capabilityProfile?.multimodalSupport !== 'none'
              && capabilityProfile?.transport !== 'cli-bridge';
        if (!supportsEphemeralMedia) {
          const error = Object.assign(
            new Error(
              `Provider "${providerName}" / model "${activeModel ?? provider.getModel()}" does not support ephemeral media required by prompt.ephemeral.`,
            ),
            { code: 'ephemeral_media_unsupported' as const, source: 'local' as const },
          );
          attachRunnerRecoveryTranscript(error, recoveryTranscript);
          throw error;
        }
      }
      if (hasRunEphemeralText && !supportsNativeEphemeralSuffix) {
        const error = Object.assign(
          new Error(
            `Provider "${providerName}" does not support native ephemeralSuffix required by prompt.ephemeral.`,
          ),
          { code: 'ephemeral_context_unsupported' as const, source: 'local' as const },
        );
        attachRunnerRecoveryTranscript(error, recoveryTranscript);
        throw error;
      }
      // ACP / CLI-bridge transports forward only the latest message + ephemeralSuffix, so
      // text-only prompt.ephemeral falls back to ephemeralSuffix there. All full-history HTTP
      // providers (multimodal and text-only alike) project all prompt.ephemeral entries onto
      // the Run's opening user message k.
      const usesEphemeralSuffixFallback =
        capabilityProfile?.transport === 'cli-bridge'
        || capabilityProfile?.conversationSemantics === 'last-user-message';
      const activeRunEphemeralBlocks = usesEphemeralSuffixFallback
        ? undefined
        : runEphemeralBlocks;
      const requestEphemeralSuffix = usesEphemeralSuffixFallback
        ? composeEphemeralSuffixes(runEphemeralText, ephemeralSuffix)
        : ephemeralSuffix;
      if (!runAnchorCaptured && runEphemeralBlocks !== undefined) {
        runAnchorCaptured = true;
        if (options.session?.inputId === undefined) {
          runAnchorUserMessage = [...transcript].reverse().find(
            (message) => message.role === 'user'
              && !message._synthetic
              && !(Array.isArray(message.content) && message.content.length > 0
                && message.content.every((block) => block.type === 'tool_result')),
          );
        }
      }
      const nativeEphemeralSuffix = supportsNativeEphemeralSuffix
        ? requestEphemeralSuffix
        : undefined;
      let lastEphemeralAnchorIndex = -1;
      let requestAnchorUserMessage = runAnchorUserMessage;
      const resolveRunEphemeralAnchor = () => (
        options.session?.inputId !== undefined
          ? { inputId: options.session.inputId }
          : {
              fallbackMessage: requestAnchorUserMessage,
              ...(requestAnchorUserMessage?.turnId !== undefined ? { turnId: requestAnchorUserMessage.turnId } : {}),
            }
      );
      const projectDiagnosticRunEphemeral = (
        sourceMessages: readonly KodaXMessage[],
      ): KodaXMessage[] => {
        if (activeRunEphemeralBlocks === undefined || lastEphemeralAnchorIndex < 0) {
          return [...sourceMessages];
        }
        return projectRunStartEphemeralBlocks(
          sourceMessages,
          activeRunEphemeralBlocks,
          resolveRunEphemeralAnchor(),
        ).messages;
      };
      const lowerProviderMessages = (
        providerMessages: readonly KodaXMessage[],
        effectiveSuffix: KodaXEphemeralSuffix | undefined,
      ): KodaXMessage[] => {
        textRecovery.sessionId = diagnosticContextId;
        restoreSessionOmissions(providerMessages, textRecovery, provider, activeModel);
        const base = projectSearchResults(projectTextRecovery(supportsNativeEphemeralSuffix
          ? [...providerMessages]
          : appendEphemeralSuffixToMessages(providerMessages, effectiveSuffix), textRecovery));
        if (activeRunEphemeralBlocks === undefined) {
          lastEphemeralAnchorIndex = -1;
          return base;
        }
        const projected = projectRunStartEphemeralBlocks(
          base,
          activeRunEphemeralBlocks,
          resolveRunEphemeralAnchor(),
        );
        lastEphemeralAnchorIndex = projected.anchorIndex;
        return projected.messages;
      };
      const dispatchProviderStream = (
        wireMessages: KodaXMessage[],
        effectiveOptions: KodaXProviderStreamOptions,
        credentialSignal: AbortSignal | undefined,
        hasLoweredEphemeral = false,
      ) => (activeRunEphemeralBlocks !== undefined && lastEphemeralAnchorIndex >= 0) || hasLoweredEphemeral
        // Never retain projected Run-start ephemeral context or lowered wire-only ephemeral suffixes in sessionRequests / prompt-cache warming.
        ? provider.stream(wireMessages, [...wireTools], system, providerReasoning, effectiveOptions, credentialSignal)
        : streamKeepingCacheWarm(provider, wireMessages, [...wireTools], system, providerReasoning, effectiveOptions, credentialSignal);
      const ephemeralMessageCacheBreakpoint = (): 'none' | number | undefined => {
        if (activeRunEphemeralBlocks === undefined || iterationState.current > 1 || lastEphemeralAnchorIndex < 0) {
          return undefined;
        }
        return lastEphemeralAnchorIndex === 0 ? 'none' : lastEphemeralAnchorIndex;
      };
      const promptCacheKey = resolvePromptCacheDisabled(options.disablePromptCache)
        ? undefined
        : derivePromptCacheAffinityKey({
            logicalSessionId: diagnosticSessionId,
            ...(options.context?.cacheAffinityKey ? { cacheAffinityKey: options.context.cacheAffinityKey } : {}),
            ...(diagnosticAgentId !== undefined ? { agentId: diagnosticAgentId } : {}),
          });
      const emitContextBudgetSnapshot = (
        providerMessages: readonly KodaXMessage[],
        requestReservedResponseTokens: number,
        effectiveSuffix: KodaXEphemeralSuffix | undefined,
      ): void => {
        if (
          !options.events?.onContextBudgetSnapshot
        ) {
          return;
        }
        try {
          const diagnosticEnvelope = normalizeDiagnosticEnvelope(
            system,
            projectSearchResults(projectDiagnosticRunEphemeral(providerMessages)),
            provider,
          );
          const contextWindow = contextTokenSnapshotRef?.current?.capacityWindow ?? contextBudgetCatalogs?.contextWindow
            ?? provider.getEffectiveContextWindow(activeModel);
          const turnId = [...diagnosticEnvelope.messages]
            .reverse()
            .find((message) => message.turnId !== undefined)
            ?.turnId;
          const budgetMessages: readonly KodaXMessage[] = effectiveSuffix?.content
            ? [
                ...diagnosticEnvelope.messages,
                {
                  role: 'user',
                  content: effectiveSuffix.content,
                  _synthetic: true,
                  _source: 'ephemeral-runtime-suffix',
                  ...(turnId !== undefined ? { turnId } : {}),
                },
              ]
            : diagnosticEnvelope.messages;
          const messageTokenBreakdown = partitionContextBudgetMessages(
            budgetMessages,
            {
              skillTexts: [
                contextBudgetCatalogs?.skillCatalogText,
                contextBudgetCatalogs?.selectedSkillText,
              ].filter((value): value is string => value !== undefined),
              mcpTexts: contextBudgetCatalogs?.mcpCatalogText
                ? [contextBudgetCatalogs.mcpCatalogText]
                : [],
            },
          );
          options.events.onContextBudgetSnapshot({ ...createRuntimeContextBudgetSnapshot({
            sessionId: options.session?.id,
            turnId,
            ...diagnosticContextIdentity,
            provider: providerName,
            model: activeModel ?? provider.getModel?.() ?? 'unknown',
            contextWindow,
            systemPrompt: diagnosticEnvelope.system,
            toolDefinitions: wireTools,
            messageTokenBreakdown,
            reservedResponseTokens: requestReservedResponseTokens,
            profile: 'report_only',
          }), compactionBudget: contextTokenSnapshotRef?.compactionBudget });
        } catch (error) {
          emitResilienceDebug('[context-diagnostics:budget-error]', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      const beginPromptCacheDiagnostic = (
        providerMessages: readonly KodaXMessage[],
        attempt: number,
        transport: 'stream' | 'complete',
        effectiveSuffix: KodaXEphemeralSuffix | undefined,
      ): KodaXPromptCacheDiagnosticEvent | undefined => {
        return emitPromptCacheDiagnosticRequest({
          events: options.events,
          enabled: options.context?.contextDiagnostics === true,
          provider,
          providerName,
          ...diagnosticContextIdentity,
          model: activeModel ?? provider.getModel?.() ?? 'unknown',
          reasoning: providerReasoning,
          disablePromptCache: options.disablePromptCache,
          system,
          tools: wireTools,
          messages: projectSearchResults(
            projectTextRecovery(projectDiagnosticRunEphemeral(providerMessages), textRecovery),
          ),
          ...(effectiveSuffix !== undefined ? { ephemeralSuffix: effectiveSuffix } : {}),
          ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
          attempt,
          transport,
        });
      };
      const completePromptCacheDiagnostic = (
        request: KodaXPromptCacheDiagnosticEvent | undefined,
        usage: KodaXTokenUsage | undefined,
      ): void => {
        emitPromptCacheDiagnosticResponse(options.events, request, usage);
      };
      // Shard 6d-P: restore the legacy second-tier retry/recovery loop
      // (agent.ts:1955-2198). Without this, any transient stream error
      // (network/terminated/stream-incomplete/idle-timeout) aborts the
      // whole managed run on the first failure — no retry, no
      // `onProviderRecovery` event, and the REPL's onError handler ends
      // up printing the raw error via console.log which Ink places below
      // the user prompt instead of inline with the worker output.
      //
      // Mirrors the legacy loop: classify → decide → onProviderRecovery →
      // optional non-streaming fallback → executeRecovery (prune
      // incomplete tool_use turns) → waitForRetryDelay → retry.
      const providerRequestTimeoutMs = provider.getRequestTimeoutMs?.();
      const explicitTimeouts = providerResilienceConfigFromTimeouts(options.timeouts);
      const resilienceCfg = resolveResilienceConfig(
        providerName,
        providerRequestTimeoutMs !== undefined || explicitTimeouts !== undefined
          ? {
              ...(providerRequestTimeoutMs !== undefined ? { requestTimeoutMs: providerRequestTimeoutMs } : {}),
              ...(explicitTimeouts ?? {}),
            }
          : undefined,
      );
      const API_HARD_TIMEOUT_MS = resilienceCfg.requestTimeoutMs;
      const API_IDLE_TIMEOUT_MS = resilienceCfg.streamIdleTimeoutMs;
      const boundaryTracker = new StableBoundaryTracker();
      const supportsFallback = typeof provider.supportsNonStreamingFallback === 'function'
        ? provider.supportsNonStreamingFallback()
        : false;
      const recoveryCoordinator = new ProviderRecoveryCoordinator(boundaryTracker, {
        ...resilienceCfg,
        enableNonStreamingFallback: resilienceCfg.enableNonStreamingFallback && supportsFallback,
      });
      // P2b write-turn cap retired in v0.7.42. The 2026-04 bench
      // (9622a909) proved RST is time-based on zhipu-coding (308s
      // server kill window), not payload-size-based on any provider —
      // so the correct defense layer is `streamMaxDurationMs` + non-
      // streaming fallback (configured per-provider in registry.ts),
      // not a `max_output_tokens` shrink on the write-turn boundary.
      // The L4 escalation + L5 continuation paths below handle any
      // remaining max_tokens cases regardless of provider.
      let providerMessages: KodaXMessage[] = [...transcript];
      // Clean incomplete tool calls and validate tool history before
      // every provider call (CAP-002). Both helpers come from
      // `agent-runtime/history-cleanup.ts` and are shared with the
      // direct-engine substrate (see catch-terminals.ts:runCatchCleanup).
      providerMessages = cleanupIncompleteToolCalls(providerMessages);
      providerMessages = validateAndFixToolHistory(providerMessages);
      providerMessages = options.context?.toolResultRecovery?.project(providerMessages) ?? providerMessages;
      providerMessages = foldRollingSlotImages(providerMessages).messages;
      providerMessages = evictRollingVideos(providerMessages, { state: videoRetention }).messages;
      // FEATURE_296 T5/T6 (ADR-067): degrade irreducibly oversized fresh user
      // inputs on the request copy, then shrink the wire-level output reserve
      // while the assembled request is still over capacity so the request
      // the provider receives is legal. The provider stays the authoritative
      // judge; Runner owns bounded history recovery after a confirmed rejection.
      const includeThinkingOnWire =
        provider.replaysHistoricalThinking?.(activeModel)
        ?? provider.getEffectiveReplayReasoningContent?.(activeModel)
        ?? false;
      const wireEstimateOpts = { includeThinking: includeThinkingOnWire };
      lastWireEstimateOpts = wireEstimateOpts;
      const recoveryContextWindow = contextTokenSnapshotRef?.contextWindow
        ?? contextTokenSnapshotRef?.current?.capacityWindow
        ?? contextBudgetCatalogs?.contextWindow;
      const canonicalInputEstimate = estimateTokens(providerMessages, wireEstimateOpts);
      let requestMaxOutputTokens = provider.getEffectiveMaxOutputTokens(activeModel);
      if (recoveryContextWindow !== undefined) {
        const anchorIdxBeforeDegrade = requestAnchorUserMessage !== undefined
          ? providerMessages.indexOf(requestAnchorUserMessage)
          : -1;
        const countBeforeDegrade = providerMessages.length;
        providerMessages = await degradeIrreducibleUserInputs(
          providerMessages,
          userInputSpillCtx,
          recoveryContextWindow,
          requireUserInputDegradationCache(),
          { currentTokens: resolveContextTokenCount(providerMessages, contextTokenSnapshotRef?.current, wireEstimateOpts),
            reservedResponseTokens: requestMaxOutputTokens,
            includeThinking: includeThinkingOnWire,
            canReadPagedContent: canReadWithModelTools(agent, availableToolDefinitions),
            retainInput: original => prepareUserInputMemory({ original, contextWindow: recoveryContextWindow,
              provider, model: activeModel, signal: options.abortSignal, timeoutMs: API_HARD_TIMEOUT_MS,
              goalRuntime: options.context?.goalRuntime,
              onUsage: recordRequestUsage,
            }) },
        );
        if (
          anchorIdxBeforeDegrade >= 0
          && providerMessages.length >= countBeforeDegrade
          && providerMessages[anchorIdxBeforeDegrade]?.role === 'user'
          && !providerMessages[anchorIdxBeforeDegrade]?._synthetic
        ) {
          requestAnchorUserMessage = providerMessages[anchorIdxBeforeDegrade];
        }
        requestMaxOutputTokens = applyContextCapacityReserveOverride(provider, {
          ...(activeModel !== undefined ? { model: activeModel } : {}),
          contextWindow: recoveryContextWindow,
          currentTokens: resolveContextTokenCount(
            providerMessages,
            contextTokenSnapshotRef?.current,
            wireEstimateOpts,
          ),
        });
      }
      lastSentWireMessages = providerMessages;
      if (contextTokenSnapshotRef) {
        // Runner must compare the projected requests, not canonical history:
        // paging or reclaiming output reserve leaves original user text intact.
        contextTokenSnapshotRef.measureRequest = async candidate => {
          let leading = 0;
          while (candidate[leading]?.role === 'system') leading += 1;
          const candidateBaseSystem = candidate.slice(0, leading)
            .map(message => typeof message.content === 'string' ? message.content : '').join('\n\n');
          const candidateAvailableTools = activateTools(candidate.slice(leading));
          const candidateFullSystem = withEffectivePermissionContext(
            candidateBaseSystem,
            options.context,
            resolveManagedPermissionTools(agent, candidateAvailableTools, options.extensionRuntime),
          );
          const window = contextTokenSnapshotRef.contextWindow ?? recoveryContextWindow
            ?? schemaContextWindow;
          if (window === undefined) return estimateTokens(projectSearchResults(candidate.slice(leading), candidateAvailableTools), wireEstimateOpts)
            + countTokens(buildWireSystem(candidateBaseSystem, candidateAvailableTools))
            + candidateAvailableTools.reduce((total, tool) => total + estimateToolSchemaTokens(tool), 0);
          const reserve = provider.getEffectiveMaxOutputTokens(activeModel);
          const candidateTools = registryManaged ? fitToolSchemasToContext(candidateAvailableTools, {
            contextWindow: window, reservedResponseTokens: reserve, systemTokens: countTokens(candidateFullSystem),
          }) : candidateAvailableTools;
          const candidateSystem = buildWireSystem(candidateBaseSystem, candidateTools);
          const canonical = validateAndFixToolHistory(cleanupIncompleteToolCalls([...candidate.slice(leading)]));
          const clean = evictRollingVideos(
            foldRollingSlotImages(
              options.context?.toolResultRecovery?.project(canonical) ?? canonical,
            ).messages,
            { state: videoRetention, dryRun: true },
          ).messages;
          const projected = await degradeIrreducibleUserInputs(clean, userInputSpillCtx, window,
            requireUserInputDegradationCache(), {
              currentTokens: resolveContextTokenCount(clean, contextTokenSnapshotRef.current, wireEstimateOpts), reservedResponseTokens: reserve,
              includeThinking: includeThinkingOnWire,
              canReadPagedContent: canReadWithModelTools(agent, candidateTools),
            });
          return estimateTokens(projectSearchResults(projected, candidateTools), wireEstimateOpts) + countTokens(candidateSystem)
            + candidateTools.reduce((total, tool) => total + estimateToolSchemaTokens(tool), 0)
            + reclaimReservedResponseTokens({ contextWindow: window, reservedResponseTokens: reserve,
              currentTokens: resolveContextTokenCount(projected, contextTokenSnapshotRef.current, wireEstimateOpts) });
        };
      }
      let attempt = 0;
      let textRecoveryRetry = false;
      const requestStartedAt = Date.now();
      const markFinalProviderFailure = (error: Error, errorClass: KodaXExecutionFailure['errorClass'],
        requestPhase: KodaXExecutionFailure['requestPhase'], serverRetryAfterMs?: number): void => {
        attachProviderFailure(error, buildProviderExecutionFailure({ error, errorClass, requestPhase,
          provider: providerName, model: activeModel ?? provider.getModel(), startedAt: requestStartedAt,
          ...(serverRetryAfterMs === undefined ? {} : { serverRetryAfterMs }) }));
      };
      let raw!: Awaited<ReturnType<typeof provider.stream>>;
      // One same-turn budget escalation for an empty or truncated tool response.
      let hasEscalatedForCurrentAdapterCall = false;
      // Independent budget (separate from the resilience error budget and
      // the max_tokens escalation) for re-streaming a fully-empty turn.
      let emptyCompletionRetries = 0;
      const responseId = [...providerMessages]
        .reverse()
        .find((message) => message.turnId !== undefined)
        ?.turnId ?? `response_${randomUUID().replace(/-/g, '')}`;
      let nextRequestMode: KodaXOutputSegmentMode = 'append';
      while (true) {
        outputTextFilter = createManagedOutputTextFilter();
        refreshWireTools(providerMessages);
        throwIfManagedProviderAborted(options.abortSignal, recoveryTranscript);
        attempt += 1;
        const wireProviderMessages = lowerProviderMessages(providerMessages, requestEphemeralSuffix);
        lastSentWireMessages = projectDiagnosticRunEphemeral(providerMessages);
        lastSentEphemeralSuffix = requestEphemeralSuffix;
        boundaryTracker.beginRequest(
          providerName,
          activeModel ?? provider.getModel?.() ?? 'unknown',
          wireProviderMessages,
          attempt,
          false,
        );
        const request = boundaryTracker.snapshot();
        telemetryBoundary(request);
        const requestMeta = { providerRequestId: request.requestId } as const;
        activeProviderRequestId = request.requestId;
        options.events?.onOutputSegmentStart?.(
          { responseId, outputId, providerRequestId: request.requestId, mode: nextRequestMode },
          requestMeta,
        );

        const retryTimeoutController = new AbortController();
        let hardTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
          retryTimeoutController.abort(new Error('API Hard Timeout (10 minutes)'));
        }, API_HARD_TIMEOUT_MS);
        const idleEnabled = API_IDLE_TIMEOUT_MS > 0;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        if (idleEnabled) {
          idleTimer = setTimeout(() => {
            retryTimeoutController.abort(
              new Error(`Stream stalled or delayed response (${API_IDLE_TIMEOUT_MS}ms idle)`),
            );
          }, API_IDLE_TIMEOUT_MS);
        }
        const resetIdleTimer = () => {
          if (!idleEnabled) return;
          if (idleTimer) clearTimeout(idleTimer);
          if (!retryTimeoutController.signal.aborted) {
            idleTimer = setTimeout(() => {
              retryTimeoutController.abort(
                new Error(`Stream stalled or delayed response (${API_IDLE_TIMEOUT_MS}ms idle)`),
              );
            }, API_IDLE_TIMEOUT_MS);
          }
        };
        const retrySignal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, retryTimeoutController.signal])
          : retryTimeoutController.signal;

        const payloadBytes = estimateProviderPayloadBytes(
          projectDiagnosticRunEphemeral(providerMessages),
          system,
        ) + Buffer.byteLength(requestEphemeralSuffix?.content ?? '', 'utf8');
        emitResilienceDebug('[resilience:request]', {
          provider: providerName,
          attempt,
          fallbackActive: false,
          payloadBytes,
          payloadBucket: bucketProviderPayloadSize(payloadBytes),
        });

        // Wire the boundary tracker into the stream callbacks — the
        // coordinator inspects these markers to decide whether a failure
        // happened before the first delta, mid-stream, post-tool, etc.
        const streamOptions = {
          promptCacheKey,
          modelOverride: activeModel,
          maxOutputTokensOverride: requestMaxOutputTokens,
          requestTimeoutMs: API_HARD_TIMEOUT_MS,
          ephemeralSuffix: nativeEphemeralSuffix,
          ...(hasRunEphemeralContext ? { containsEphemeralContext: true as const } : {}),
          ...(ephemeralMessageCacheBreakpoint() !== undefined
            ? { messageCacheBreakpoint: ephemeralMessageCacheBreakpoint() }
            : {}),
          ...(runBudgetControls?.isWrapUpTurn?.() ? { toolChoice: 'none' as const } : {}),
          onTextDelta: (text: string) => {
            boundaryTracker.markTextDelta(text);
            resetIdleTimer();
            const outText = outputTextFilter.push(text);
            if (outText.length === 0) return;
            options.events?.onTextDelta?.(outText, requestMeta);
          },
          onThinkingDelta: (text: string) => {
            boundaryTracker.markThinkingDelta(text);
            resetIdleTimer();
            options.events?.onThinkingDelta?.(text, requestMeta);
          },
          onThinkingEnd: (thinking: string) => {
            options.events?.onThinkingEnd?.(thinking, requestMeta);
          },
          onToolInputDelta: (name: string, json: string, meta?: { toolId?: string }) =>
            options.events?.onToolInputDelta?.(name, json, { ...meta, ...requestMeta }),
          onRateLimit: (rateAttempt: number, maxRetries: number, delayMs: number) => {
            resetIdleTimer();
            if (options.events) {
              emitProviderRateLimit(options.events, rateAttempt, maxRetries, delayMs);
            }
          },
          onRetryAfter: (event: KodaXRetryAfterEvent) => {
            resetIdleTimer();
            costTracker = recordCostRetry(costTracker, {
              provider: event.provider,
              waitMs: event.waitMs,
              reason: event.reason,
              source: event.source,
            });
            options.events?.onRetryAfter?.(event);
          },
        };

        const callbackTracker = createCallerCallbackTracker();
        try {
          emitContextBudgetSnapshot(providerMessages, requestMaxOutputTokens, requestEphemeralSuffix);
          let cacheDiagnostic = beginPromptCacheDiagnostic(providerMessages, attempt, 'stream', requestEphemeralSuffix);
          physicalBudget.consume();
          raw = await callbackTracker.run(() => raceManagedProviderStop(withProviderRequestCredential(
            provider,
            'primary',
            retrySignal,
            (credentialSignal) => dispatchProviderStream(
              wireProviderMessages,
              { ...streamOptions, ...reasoningCache,
                onRequestPrepared: projection => { cacheDiagnostic = emitNativePromptCacheDiagnosticRequest(options.events, cacheDiagnostic, projection); },
                onReasoningEffortRejected: event => onReasoningEffortRejected(event, requestMeta.providerRequestId),
                onReasoningResolved: event => options.events?.onReasoningResolved?.({ ...event, ...requestMeta }),
                ...(physicalBudget.bounded || textRecoveryRetry ? { singleAttempt: true } : {}), signal: credentialSignal },
              credentialSignal,
              !supportsNativeEphemeralSuffix && requestEphemeralSuffix !== undefined,
            ),
          ), options.abortSignal, () => retryTimeoutController.abort(new Error('Run stopped'))));
          completePromptCacheDiagnostic(cacheDiagnostic, raw.usage);
          acceptRequestImages(wireProviderMessages, provider, activeModel);
          acceptRequestVideos(wireProviderMessages, provider, activeModel);
          commitSessionOmissions(providerMessages, textRecovery, provider, activeModel);
          recordRequestUsage(raw.usage);
          if (runBudgetControls?.isTokenBudgetExhausted?.()) break;
          // Preserve visible text-only prefixes for append-only continuation.
          // Keep the existing retry path for potentially incomplete tool arguments.
          if (
            classifyStopReason(raw.stopReason) === 'truncated'
            && (raw.toolBlocks.length > 0 || (isEmptyCompletion(raw) && !runBudgetControls?.isCircuitBreakerWrapUpTurn?.()))
            && !hasEscalatedForCurrentAdapterCall
            && !process.env.KODAX_MAX_OUTPUT_TOKENS
            && requestMaxOutputTokens < KODAX_ESCALATED_MAX_OUTPUT_TOKENS
            && physicalBudget.canConsume()
          ) {
            throwIfManagedProviderAborted(options.abortSignal, recoveryTranscript);
            hasEscalatedForCurrentAdapterCall = true;
            requestMaxOutputTokens = KODAX_ESCALATED_MAX_OUTPUT_TOKENS;
            // FEATURE_296 T6 (ADR-067): the escalation must not blanket the
            // capacity floor-shrink — on a squeezed window 64K would re-issue
            // an illegal request. Re-clamp to the floor-bounded reserve.
            if (recoveryContextWindow !== undefined) {
              requestMaxOutputTokens = applyContextCapacityReserveOverride(provider, {
                ...(activeModel !== undefined ? { model: activeModel } : {}),
                maxOutputTokens: requestMaxOutputTokens,
                contextWindow: recoveryContextWindow,
                currentTokens: resolveContextTokenCount(
                  providerMessages,
                  contextTokenSnapshotRef?.current,
                ),
              });
            }
            options.events?.onRetry?.(
              `Output budget reached, escalating to ${KODAX_ESCALATED_MAX_OUTPUT_TOKENS} tokens and retrying the same turn`,
              1,
              1,
              { outputLimitCode: 'output_limit_continuing' },
            );
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            hardTimer = undefined;
            idleTimer = undefined;
            // Escalation is a same-turn re-issue (change max_tokens, replay same messages),
            // not an error recovery. Reverse the `attempt += 1` at the top of the loop so
            // this iteration does not consume a slot from `resilienceCfg.maxRetries`. The
            // next iteration's attempt will be the same as this one, and subsequent real
            // errors still get the full retry budget.
            attempt -= 1;
            nextRequestMode = 'replace';
            continue;
          }
          // Empty-completion retry: a finish_reason-complete turn with no
          // public text and no tool calls is a degraded response
          // (common on budget OpenAI-compat providers under load / right
          // after a 429). Handing it back would hit the runner's no-tool
          // terminal branch and end the task silently. Re-stream the same
          // turn a bounded number of times. Mirrors the L1 escalation's
          // `attempt -= 1` so this does not consume the resilience error
          // budget. Timers are cleared before the backoff await so the
          // idle/hard timeout cannot abort the controller mid-wait. A
          // genuine text-only termination (text present) is untouched, and
          // the `max_tokens` stop reason is excluded so the escalation + L5
          // ladder above keeps sole ownership of that path.
          if (
            isEmptyCompletion(raw)
            && !runBudgetControls?.isCircuitBreakerWrapUpTurn?.()
            && classifyStopReason(raw.stopReason) !== 'truncated'
            && emptyCompletionRetries < KODAX_MAX_EMPTY_COMPLETION_RETRIES
            && physicalBudget.canConsume()
            && !options.abortSignal?.aborted
          ) {
            emptyCompletionRetries += 1;
            const emptyMax = physicalBudget.bounded
              ? Math.min(KODAX_MAX_EMPTY_COMPLETION_RETRIES, emptyCompletionRetries + physicalBudget.remaining() - 1)
              : KODAX_MAX_EMPTY_COMPLETION_RETRIES;
            options.events?.onRetry?.(
              `Provider returned an empty turn, retrying ${emptyCompletionRetries}/${emptyMax}`,
              emptyCompletionRetries,
              emptyMax,
            );
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            hardTimer = undefined;
            idleTimer = undefined;
            attempt -= 1;
            nextRequestMode = 'replace';
            await waitForManagedProviderRetry(
              KODAX_EMPTY_COMPLETION_RETRY_BASE_DELAY_MS * emptyCompletionRetries,
              options.abortSignal,
              recoveryTranscript,
            );
            continue;
          }
          break;
        } catch (rawError) {
          if (callbackTracker.isCallerError(rawError)) throw rawError;
          let error = rawError instanceof Error ? rawError : new Error(String(rawError));
          if (textRecoveryRetry) {
            const classified = classifyResilienceError(error, boundaryTracker.inferFailureStage());
            markFinalProviderFailure(error, classified.errorClass, classified.failureStage);
            attachRunnerRecoveryTranscript(error, recoveryTranscript);
            throw error;
          }
          // Runner owns canonical history and bounded recovery retries.
          if (error instanceof KodaXContextOverflowError) {
            error.requestInputReliefTokens = Math.max(0, canonicalInputEstimate - estimateTokens(providerMessages, wireEstimateOpts));
            throw error;
          }
          if (
            error.name === 'AbortError'
              && retryTimeoutController.signal.aborted
              && !options.abortSignal?.aborted
          ) {
            const reason = (retryTimeoutController.signal as { reason?: { message?: string } })
              .reason?.message ?? 'Stream stalled';
            const { KodaXNetworkError } = await import('@kodax-ai/llm/errors');
            error = new KodaXNetworkError(reason, true);
          }
          rethrowObservedManagedProviderAbort(
            options.abortSignal,
            error,
            recoveryTranscript,
          );

          const failureStage = boundaryTracker.inferFailureStage();
          const classified = classifyResilienceError(error, failureStage);
          telemetryClassify(error, classified);
          const decision = recoveryCoordinator.decideRecoveryAction(error, classified, attempt);
          const budgetDecision = applyPhysicalBudgetToRecoveryDecision({
            decision,
            errorAttempt: attempt,
            policyMaxRetries: resilienceCfg.maxRetries,
            physicalBudget,
          });
          telemetryDecision(decision, budgetDecision.attempt);

          const httpStatus = extractProviderHttpStatus(error);
          options.events?.onProviderRecovery?.({
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            stage: decision.failureStage,
            errorClass: decision.reasonCode,
            attempt: budgetDecision.attempt,
            maxAttempts: budgetDecision.maxAttempts,
            delayMs: decision.delayMs,
            recoveryAction: decision.action,
            ladderStep: decision.ladderStep,
            fallbackUsed: decision.shouldUseNonStreaming,
            serverRetryAfterMs: decision.serverRetryAfterMs,
          });
          // Dedicated rate-limit event so REPL can render a distinct 429
          // banner (separate from the generic retry UI). Skip when budget
          // exhausted the retry so clients never render a countdown that will not fire.
          if (decision.reasonCode === 'rate_limit' && decision.action !== 'manual_continue' && options.events) {
            emitProviderRateLimit(
              options.events,
              budgetDecision.attempt,
              budgetDecision.maxAttempts,
              decision.delayMs,
            );
          }
          if (!options.events?.onProviderRecovery && decision.action !== 'manual_continue') {
            options.events?.onRetry?.(
              `${describeTransientProviderRetry(error)} · retry ${budgetDecision.attempt}/${budgetDecision.maxAttempts} in ${Math.round(decision.delayMs / 1000)}s`,
              budgetDecision.attempt,
              budgetDecision.maxAttempts,
            );
          }

          if (decision.shouldUseNonStreaming && physicalBudget.canConsume() && typeof provider.complete === 'function') {
            throwIfManagedProviderAborted(options.abortSignal, recoveryTranscript);
            const fallbackTimeoutController = new AbortController();
            const fallbackSignal = options.abortSignal
              ? AbortSignal.any([options.abortSignal, fallbackTimeoutController.signal])
              : fallbackTimeoutController.signal;
            const fallbackHardTimer = setTimeout(() => {
              fallbackTimeoutController.abort(new Error('API Hard Timeout (10 minutes)'));
            }, API_HARD_TIMEOUT_MS);
            const fallbackCallbackTracker = createCallerCallbackTracker();
            try {
              if (idleTimer) clearTimeout(idleTimer);
              if (hardTimer) clearTimeout(hardTimer);
              hardTimer = undefined;
              idleTimer = undefined;
              refreshWireTools(providerMessages);
              const wireFallbackMessages = lowerProviderMessages(providerMessages, requestEphemeralSuffix);
              lastSentWireMessages = projectDiagnosticRunEphemeral(providerMessages);
              lastSentEphemeralSuffix = requestEphemeralSuffix;
              boundaryTracker.beginRequest(
                providerName,
                activeModel ?? provider.getModel?.() ?? 'unknown',
                wireFallbackMessages,
                attempt,
                true,
              );
              const fallbackRequest = boundaryTracker.snapshot();
              telemetryBoundary(fallbackRequest);
              const fallbackMeta = {
                providerRequestId: fallbackRequest.requestId,
              } as const;
              activeProviderRequestId = fallbackRequest.requestId;
              outputTextFilter = createManagedOutputTextFilter();
              options.events?.onOutputSegmentStart?.(
                { responseId, outputId, providerRequestId: fallbackRequest.requestId, mode: 'replace' },
                fallbackMeta,
              );
              emitContextBudgetSnapshot(providerMessages, requestMaxOutputTokens, requestEphemeralSuffix);
              let fallbackCacheDiagnostic = beginPromptCacheDiagnostic(
                providerMessages,
                attempt,
                'complete',
                requestEphemeralSuffix,
              );
              physicalBudget.consume();
              raw = await fallbackCallbackTracker.run(() => withProviderRequestCredential(
                provider,
                'fallback',
                fallbackSignal,
                (credentialSignal) => provider.complete(
                  wireFallbackMessages,
                  [...wireTools],
                  system,
                  providerReasoning,
                  {
                    ...reasoningCache,
                    onRequestPrepared: projection => { fallbackCacheDiagnostic = emitNativePromptCacheDiagnosticRequest(options.events, fallbackCacheDiagnostic, projection); },
                    promptCacheKey,
                    onReasoningEffortRejected: event => onReasoningEffortRejected(event, fallbackMeta.providerRequestId),
                    onReasoningResolved: event => options.events?.onReasoningResolved?.({ ...event, ...fallbackMeta }),
                    onToolInputDelta: (name, json, meta) =>
                      options.events?.onToolInputDelta?.(name, json, { ...meta, ...fallbackMeta }),
                    modelOverride: activeModel,
                    maxOutputTokensOverride: requestMaxOutputTokens,
                    requestTimeoutMs: API_HARD_TIMEOUT_MS,
                    ephemeralSuffix: nativeEphemeralSuffix,
                    ...(hasRunEphemeralContext ? { containsEphemeralContext: true as const } : {}),
                    ...(ephemeralMessageCacheBreakpoint() !== undefined
                      ? { messageCacheBreakpoint: ephemeralMessageCacheBreakpoint() }
                      : {}),
                    ...(runBudgetControls?.isWrapUpTurn?.() ? { toolChoice: 'none' as const } : {}),
                    ...(physicalBudget.bounded ? { singleAttempt: true } : {}),
                    onTextDelta: (text: string) => {
                      boundaryTracker.markTextDelta(text);
                      const outText = outputTextFilter.push(text);
                      if (outText) options.events?.onTextDelta?.(outText, fallbackMeta);
                    },
                    onThinkingDelta: (text: string) => {
                      boundaryTracker.markThinkingDelta(text);
                      options.events?.onThinkingDelta?.(text, fallbackMeta);
                    },
                    onThinkingEnd: (thinking: string) => {
                      options.events?.onThinkingEnd?.(thinking, fallbackMeta);
                    },
                    signal: credentialSignal,
                  },
                  credentialSignal,
                ),
              ));
              completePromptCacheDiagnostic(fallbackCacheDiagnostic, raw.usage);
              acceptRequestImages(wireFallbackMessages, provider, activeModel);
              acceptRequestVideos(wireFallbackMessages, provider, activeModel);
              commitSessionOmissions(providerMessages, textRecovery, provider, activeModel);
              recordRequestUsage(raw.usage);
              break;
            } catch (fallbackError) {
              if (fallbackCallbackTracker.isCallerError(fallbackError)) throw fallbackError;
              error = fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));
              rethrowObservedManagedProviderAbort(
                options.abortSignal,
                error,
                recoveryTranscript,
              );
              if (physicalBudget.exhausted()) {
                decision.action = 'manual_continue';
                decision.delayMs = 0;
              }
            } finally {
              clearTimeout(fallbackHardTimer);
            }
          }

          // sanitize_thinking_and_retry is a single-shot history-mutation
          // recovery (drop thinking blocks once, retry once) and must
          // bypass the regular retry-budget gate. It's gated by its own
          // `thinkingSanitizationUsed` latch inside the coordinator, so
          // it can fire at most once per request chain regardless of how
          // many normal retries already happened. v0.7.28.
          if (decision.action === 'sanitize_thinking_and_retry' && physicalBudget.canConsume()) {
            const recovery = recoveryCoordinator.executeRecovery(providerMessages, decision);
            telemetryRecovery(decision.action, recovery);
            providerMessages = recovery.messages;
            lastSentWireMessages = providerMessages;
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            hardTimer = undefined;
            idleTimer = undefined;
            // Don't bill an attempt slot for the sanitize step — same
            // rationale as the L1 escalation reversal at line ~2546.
            attempt -= 1;
            nextRequestMode = 'replace';
            await waitForManagedProviderRetry(
              decision.delayMs,
              options.abortSignal,
              recoveryTranscript,
            );
            continue;
          }

          if (decision.action === 'manual_continue' || attempt >= resilienceCfg.maxRetries || physicalBudget.exhausted()) {
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            const textUsedBefore = textRecovery.used;
            // Text diagnosis calls the model to bisect rejected content and then retries once;
            // skip when physical attempts are exhausted (or when a bounded budget lacks room).
            const recovered = physicalBudget.canConsume()
              && (!physicalBudget.bounded || physicalBudget.remaining() >= 2)
              && await tryTextRecovery({ state: textRecovery, error, messages: wireProviderMessages,
                provider, system, model: activeModel, reasoning: providerReasoning, maxOutputTokens: requestMaxOutputTokens,
                attempt, maxAttempts: resilienceCfg.maxRetries, timeoutMs: API_HARD_TIMEOUT_MS, signal: options.abortSignal,
                hasPendingInputs: hasPendingRecoveryInput ?? options.events?.hasPendingInputs,
                onStart: () => options.events?.onProviderRecovery?.({ stage: decision.failureStage, errorClass: decision.reasonCode,
                  attempt: budgetDecision.attempt, maxAttempts: budgetDecision.maxAttempts, delayMs: 0, recoveryAction: 'text_diagnosis', ladderStep: 4, fallbackUsed: false }),
                onUsage: recordRequestUsage,
              });
            if (!textUsedBefore && textRecovery.used) physicalBudget.consume();
            // An image step needs no model call and changes each image once, so it keeps this retry slot
            // and the diagnostic stays available. The diagnostic itself consumes one more slot.
            if (recovered && physicalBudget.canConsume()) { attempt += textRecovery.used ? 1 : -1; textRecoveryRetry = textRecovery.used; nextRequestMode = 'replace'; continue; }
            // Preserve the Runner transcript on the thrown error so the
            // outer wrapper's session-snapshot save can persist real history
            // instead of `[]`. Non-enumerable so JSON-serializing telemetry
            // does not dump conversation history into logs. The outer catch
            // uses Array.isArray as a guard.
            markFinalProviderFailure(error, decision.reasonCode, decision.failureStage, decision.serverRetryAfterMs);
            attachRunnerRecoveryTranscript(error, recoveryTranscript);
            throw error;
          }

          const recovery = recoveryCoordinator.executeRecovery(providerMessages, decision);
          telemetryRecovery(decision.action, recovery);
          providerMessages = recovery.messages;
          lastSentWireMessages = providerMessages;
          nextRequestMode = 'replace';

          if (hardTimer) clearTimeout(hardTimer);
          if (idleTimer) clearTimeout(idleTimer);
          hardTimer = undefined;
          idleTimer = undefined;
          await waitForManagedProviderRetry(
            decision.delayMs,
            options.abortSignal,
            recoveryTranscript,
          );
          continue;
        } finally {
          if (hardTimer) clearTimeout(hardTimer);
          if (idleTimer) clearTimeout(idleTimer);
        }
      }

      // L5 can resume a model that spent its entire output budget thinking.
      // Keep reasoning in replay blocks, never in the public answer.
      let l5Retries = 0;
      const initialMessages = providerMessages;
      let accumulatedText = (raw.textBlocks ?? []).map((b) => b.text).join('');
      const accumulatedThinking = [...(raw.thinkingBlocks ?? [])];
      while (
        classifyStopReason(raw.stopReason) === 'truncated'
        && (raw.toolBlocks?.length ?? 0) === 0
        && (accumulatedText.trim().length > 0 || accumulatedThinking.length > 0)
        && l5Retries < KODAX_MAX_MAXTOKENS_RETRIES
        && physicalBudget.canConsume()
        && !runBudgetControls?.isTokenBudgetExhausted?.()
        && !runBudgetControls?.isWrapUpTurn?.()
      ) {
        throwIfManagedProviderAborted(options.abortSignal, recoveryTranscript);
        l5Retries += 1;
        // Push the partial assistant turn + synthetic user continuation
        // onto the outgoing transcript. The provider will see the full
        // mid-thought state and pick up seamlessly.
        //
        // Thinking blocks accumulated so far must ride along on the
        // synthetic assistant turn. Without them, providers in strict
        // thinking-mode (deepseek V4) reject the next replay with
        // "reasoning_content must be passed back to the API" — the
        // synthetic turn would be a thinking-less assistant message in
        // a thinking-enabled request, which violates their per-turn
        // contract. Mirrors what agent.ts:2294 does for the legacy
        // path: thinking + text + tool_use stack on the assistant
        // message in history.
        const assistantContent: KodaXContentBlock[] = [...accumulatedThinking];
        if (accumulatedText) assistantContent.push({ type: 'text', text: accumulatedText });
        providerMessages = [
          ...initialMessages,
          { role: 'assistant', content: assistantContent } as KodaXMessage,
          outputContinuationPrompt(),
        ];
        notifyOutputLimit(options.events, l5Retries, false);
        const l5Signal = options.abortSignal ?? undefined;
        let continuationText = '';
        const contCallbackTracker = createCallerCallbackTracker();
        refreshWireTools(providerMessages);
        // L5 mid-sentence continuation keeps per-Run prompt.ephemeral on opening user message k
        // (or on ephemeralSuffix for CLI-bridge fallback), never re-sending one-shot runtime reminders.
        const continuationEphemeralSuffix = usesEphemeralSuffixFallback ? runEphemeralText : undefined;
        const continuationNativeEphemeralSuffix = supportsNativeEphemeralSuffix
          ? continuationEphemeralSuffix
          : undefined;
        const wireContinuationMessages = lowerProviderMessages(providerMessages, continuationEphemeralSuffix);
        boundaryTracker.beginRequest(
          providerName,
          activeModel ?? provider.getModel?.() ?? 'unknown',
          wireContinuationMessages,
          attempt + l5Retries,
          false,
        );
        system = buildWireSystem(baseSystem, wireTools);
        const continuationRequest = boundaryTracker.snapshot();
        telemetryBoundary(continuationRequest);
        const continuationMeta = {
          providerRequestId: continuationRequest.requestId,
        } as const;
        activeProviderRequestId = continuationRequest.requestId;
        options.events?.onOutputSegmentStart?.(
          { responseId, outputId, providerRequestId: continuationRequest.requestId, mode: 'append' },
          continuationMeta,
        );
        emitContextBudgetSnapshot(providerMessages, requestMaxOutputTokens, continuationEphemeralSuffix);
        let cacheDiagnostic = beginPromptCacheDiagnostic(
          providerMessages,
          attempt + l5Retries,
          'stream',
          continuationEphemeralSuffix,
        );
        try {
          physicalBudget.consume();
          raw = await contCallbackTracker.run(() => raceManagedProviderStop(withProviderRequestCredential(
            provider,
            'primary',
            l5Signal,
            (credentialSignal) => dispatchProviderStream(
              wireContinuationMessages,
              {
                ...reasoningCache,
                ...(physicalBudget.bounded ? { singleAttempt: true } : {}),
                onRequestPrepared: projection => { cacheDiagnostic = emitNativePromptCacheDiagnosticRequest(options.events, cacheDiagnostic, projection); },
                promptCacheKey,
                onReasoningEffortRejected: event => onReasoningEffortRejected(event, continuationMeta.providerRequestId),
                onReasoningResolved: event => options.events?.onReasoningResolved?.({ ...event, ...continuationMeta }),
                modelOverride: activeModel,
                maxOutputTokensOverride: requestMaxOutputTokens,
                ephemeralSuffix: continuationNativeEphemeralSuffix,
                ...(hasRunEphemeralContext ? { containsEphemeralContext: true as const } : {}),
                ...(ephemeralMessageCacheBreakpoint() !== undefined
                  ? { messageCacheBreakpoint: ephemeralMessageCacheBreakpoint() }
                  : {}),
                onTextDelta: (text: string) => {
                  continuationText += text;
                  boundaryTracker.markTextDelta(text);
                  const outText = outputTextFilter.push(text);
                  if (outText) options.events?.onTextDelta?.(outText, continuationMeta);
                },
                onThinkingDelta: (text: string) => {
                  boundaryTracker.markThinkingDelta(text);
                  options.events?.onThinkingDelta?.(text, continuationMeta);
                },
                onThinkingEnd: (thinking: string) => {
                  options.events?.onThinkingEnd?.(thinking, continuationMeta);
                },
                onToolInputDelta: (name, json, meta) =>
                  options.events?.onToolInputDelta?.(name, json, { ...meta, ...continuationMeta }),
                onRateLimit: (rateAttempt: number, maxRetries: number, delayMs: number) => {
                  if (options.events) {
                    emitProviderRateLimit(options.events, rateAttempt, maxRetries, delayMs);
                  }
                },
                onRetryAfter: (event: KodaXRetryAfterEvent) => {
                  costTracker = recordCostRetry(costTracker, {
                    provider: event.provider,
                    waitMs: event.waitMs,
                    reason: event.reason,
                    source: event.source,
                  });
                  options.events?.onRetryAfter?.(event);
                },
              },
              credentialSignal,
              !supportsNativeEphemeralSuffix && continuationEphemeralSuffix !== undefined,
            ),
          ), l5Signal, () => undefined));
        } catch (error: unknown) {
          if (contCallbackTracker.isCallerError(error)) throw error;
          rethrowObservedManagedProviderAbort(
            options.abortSignal,
            error instanceof Error ? error : new Error(String(error)),
            recoveryTranscript,
          );
          // L5 retries are best-effort — any failure here falls back to
          // the partial result we already have.
          accumulatedText += continuationText;
          break;
        }
        completePromptCacheDiagnostic(cacheDiagnostic, raw.usage);
        lastSentWireMessages = projectDiagnosticRunEphemeral(providerMessages);
        lastSentEphemeralSuffix = continuationEphemeralSuffix;
        recordRequestUsage(raw.usage);
        const nextText = (raw.textBlocks ?? []).map((b) => b.text).join('');
        if (nextText) accumulatedText += nextText;
        if (raw.thinkingBlocks) accumulatedThinking.push(...raw.thinkingBlocks);
        // Exit early on tool calls or natural stop.
        if ((raw.toolBlocks?.length ?? 0) > 0 || classifyStopReason(raw.stopReason) !== 'truncated') {
          break;
        }
      }

      // An ordinary empty finish still fails, even if a previous request was
      // truncated. The circuit breaker owns its own empty wrap-up result.
      const truncated = classifyStopReason(raw.stopReason) === 'truncated';
      if (isEmptyCompletion({ textBlocks: [{ text: accumulatedText }], toolBlocks: raw.toolBlocks })
        && !(truncated && accumulatedThinking.length > 0)
        && !runBudgetControls?.isTokenBudgetExhausted?.() && !runBudgetControls?.isCircuitBreakerWrapUpTurn?.()) {
        const error = new KodaXProviderError(
          'Provider returned no user-visible text or tool calls after recovery attempts; refusing to commit an empty assistant turn.',
          providerName,
        );
        markFinalProviderFailure(error, 'incomplete_stream', 'before_first_delta');
        attachRunnerRecoveryTranscript(error, recoveryTranscript);
        throw error;
      }
      if ((l5Retries === KODAX_MAX_MAXTOKENS_RETRIES || physicalBudget.exhausted()) && truncated
        && !raw.toolBlocks?.length && !runBudgetControls?.isTokenBudgetExhausted?.()) {
        notifyOutputLimit(options.events, l5Retries, true);
      }
      streamResult = {
        nativeHistory: raw.nativeHistory,
        contentBlocks: raw.contentBlocks,
        textBlocks: accumulatedText ? [{ text: accumulatedText }] : raw.textBlocks,
        toolBlocks: raw.toolBlocks,
        thinkingBlocks: accumulatedThinking,
        usage: raw.usage,
        stopReason: raw.stopReason,
      };
    }

    // Update cumulative token state for the final contextTokenSnapshot.
    if (tokenStateRef && streamResult.usage) {
      const current = tokenStateRef.current;
      tokenStateRef.current = {
        ...current,
        totalTokens: streamResult.usage.totalTokens ?? current.totalTokens,
        lastUsage: streamResult.usage,
        source: 'api',
      };
    }

    if (tokenStateRef) {
      const { runUsage: _previous, ...current } = tokenStateRef.current;
      const incomplete = current.runUsageIncomplete === true || usageIncomplete;
      const runUsage = incomplete ? undefined : trackedUsage(costTracker);
      tokenStateRef.current = {
        ...current,
        ...(incomplete ? { runUsageIncomplete: true as const } : {}),
        ...(runUsage !== undefined ? { runUsage } : {}),
      };
    }

    // onStreamEnd fires after the provider finishes the current turn's
    // stream. The Runner-driven adapter funnels every turn through this
    // single return-path so the event fires once per stream.
    const remainingText = outputTextFilter.finish();
    if (remainingText && activeProviderRequestId) {
      options.events?.onTextDelta?.(remainingText, { providerRequestId: activeProviderRequestId });
    }
    if (classifyStopReason(streamResult.stopReason) === 'refused') {
      options.events?.onOutputNotice?.(
        { code: 'model_refused' },
        activeProviderRequestId ? { providerRequestId: activeProviderRequestId } : undefined,
      );
    }
    if (options.events) emitStreamEnd(options.events,
      activeProviderRequestId ? { providerRequestId: activeProviderRequestId } : undefined);

    // Execution scope follows the actual root/child context, independently of role.
    if (options.events?.onIterationEnd) {
      const usage = streamResult.usage;
      const tokenCount = usage?.totalTokens ?? usage?.outputTokens ?? 0;
      options.events.onIterationEnd({
        iter: iterationState.current,
        maxIter: MAX_ITER_HINT,
        tokenCount,
        tokenSource: usage ? 'api' : 'estimate',
        usage,
        ...diagnosticContextIdentity,
        scope: diagnosticContextIdentity.contextKind === 'child' ? 'worker' : 'parent',
      });
    }

    const preparationBefore = pagedInputProgress(userInputDegradationCache);
    streamResult = guardPagedInputResponse({ ...streamResult, textBlocks: streamResult.textBlocks ?? [],
      toolBlocks: streamResult.toolBlocks ?? [] }, userInputDegradationCache);
    const text = sanitizeManagedOutputText((streamResult.textBlocks ?? []).map((b) => b.text).join(''));
    const toolCalls = (streamResult.toolBlocks ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      input: b.input ?? {},
    }));

    // Forward thinking blocks so
    // `buildAssistantMessageFromLlmResult` can prepend them to the
    // assistant content. Required for Anthropic extended thinking —
    // provider returns 400 if prior assistant turns with tool_use are
    // missing the thinking block in history.
    const thinkingBlocks = streamResult.thinkingBlocks;
    const runnerResult: RunnerLlmResult = {
      ...(classifyStopReason(streamResult.stopReason) === 'truncated' && toolCalls.length === 0
        ? { outputLimitReached: true } : {}),
      ...(streamResult.nativeHistory ? { nativeHistory: streamResult.nativeHistory } : {}),
      ...(streamResult.contentBlocks ? { contentBlocks: reconcileAssistantContent(streamResult.contentBlocks, {
        ...streamResult, textBlocks: text ? [{ text }] : [],
      }) } : {}),
      contextPreparationProgress: () => preparationBefore !== pagedInputProgress(userInputDegradationCache),
      text,
      outputId,
      toolCalls,
      thinkingBlocks,
      injectedInputMessages: [],
    };

    // Anchor the API total to the same completed assistant transcript Runner
    // appends. Future tool-result growth is then counted exactly once by
    // `resolveContextTokenCount`; cached input remains included in apiTotal.
    if (contextTokenSnapshotRef) {
      const completedRunnerTranscript = [
        ...messages,
        buildAssistantMessageFromLlmResult(runnerResult),
      ] as KodaXMessage[];
      const apiTotal = streamResult.usage?.totalTokens;
      if (typeof apiTotal === 'number' && Number.isFinite(apiTotal) && apiTotal >= 0) {
        const estimatedWireInputTokens = estimateFinalEnvelopeTokens(
          projectSearchResults(lastSentWireMessages),
          wireTools,
          system,
          lastSentEphemeralSuffix,
          lastWireEstimateOpts,
        );
        const wireCalibrationRatio = computeWireCalibrationRatio(
          streamResult.usage?.inputTokens,
          estimatedWireInputTokens,
        ) ?? contextTokenSnapshotRef.current?.wireCalibrationRatio;
        contextTokenSnapshotRef.current = {
          currentTokens: apiTotal,
          baselineEstimatedTokens: estimateTokens(completedRunnerTranscript, lastWireEstimateOpts),
          ...(wireCalibrationRatio !== undefined ? { wireCalibrationRatio } : {}),
          ...(lastWireEstimateOpts !== undefined ? { includeThinking: lastWireEstimateOpts.includeThinking } : {}),
          source: 'api',
          usage: streamResult.usage,
        };
      } else {
        const completedProviderTranscript = [
          ...transcript,
          buildAssistantMessageFromLlmResult(runnerResult),
        ] as KodaXMessage[];
        contextTokenSnapshotRef.current = {
          currentTokens: estimateFinalEnvelopeTokens(
            projectSearchResults(completedProviderTranscript),
            wireTools,
            system,
            ephemeralSuffix,
            lastWireEstimateOpts,
          ),
          baselineEstimatedTokens: estimateTokens(completedRunnerTranscript, lastWireEstimateOpts),
          ...(contextTokenSnapshotRef.current?.wireCalibrationRatio !== undefined
            ? { wireCalibrationRatio: contextTokenSnapshotRef.current.wireCalibrationRatio }
            : {}),
          ...(lastWireEstimateOpts !== undefined ? { includeThinking: lastWireEstimateOpts.includeThinking } : {}),
          source: 'estimate',
        };
      }
    }
    physicalBudget.reset();
    return runnerResult;
    } finally {
      // Preserve an unfinished ordinary suffix when this generation exits.
      // Replaced attempts reset their filter internally and never flush here.
      const tail = outputTextFilter.finish();
      if (tail && activeProviderRequestId) {
        options.events?.onTextDelta?.(tail, { providerRequestId: activeProviderRequestId });
      }
    }
  };
}
