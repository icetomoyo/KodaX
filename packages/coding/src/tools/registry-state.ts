import { readFile } from 'node:fs/promises';
import {
  prepareValidatedImageBlock,
  validateImageBytesInRun,
  type KodaXToolDefinition,
  type KodaXToolResultContentItem,
  type KodaXToolResultImageItem,
} from '@kodax-ai/llm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { emitKodaXDiagnostic, withManagedChildProcessConfigHome } from '@kodax-ai/agent';
import type { KodaXToolExecutionContext, KodaXWorkMode } from '../types.js';
import {
  isStructuredToolResult,
  type LocalToolDefinition,
  type RegisteredToolDefinition,
  type StructuredToolResult,
  type ToolSideEffect,
  type ToolDefinitionSource,
  type ToolHandler,
  type ToolHandlerReturn,
  type ToolResult,
  type ToolRegistry,
  type ToolRegistrationOptions,
} from './types.js';
import { safeFallbackToClassifierInput } from './classifier-projection.js';
import type { RunScopedToolDefinition } from '../extensions/runtime-contract.js';
let builtinDefinitions: readonly LocalToolDefinition[] = [];

const TOOL_REGISTRY: ToolRegistry = new Map();
const toolSnapshots = new AsyncLocalStorage<ReadonlyMap<string, RegisteredToolDefinition>>();
const runtimeToolOwners = new WeakMap<RegisteredToolDefinition, object>();

export function withToolRegistrySnapshot<T>(execute: () => Promise<T>, owners?: readonly object[]): Promise<T> {
  const snapshot = new Map<string, RegisteredToolDefinition>();
  for (const [name, records] of TOOL_REGISTRY) {
    const newestFirst = [...records].reverse();
    let active = owners === undefined ? records.at(-1) : newestFirst.find((record) => !runtimeToolOwners.has(record));
    for (const owner of owners ?? []) {
      active = newestFirst.find((record) => runtimeToolOwners.get(record) === owner) ?? active;
    }
    if (active) snapshot.set(name, active);
  }
  return toolSnapshots.run(snapshot, execute);
}
let nextToolRegistrationId = 0;

const VALID_SIDE_EFFECTS = new Set<ToolSideEffect>([
  'readonly',
  'reads-network',
  'mutates-fs',
  'mutates-shell',
  'mutates-network',
  'mutates-state',
]);

export const REPO_INTELLIGENCE_WORKING_TOOL_NAMES = [
  'repo_overview',
  'changed_scope',
  'changed_diff',
  'changed_diff_bundle',
  'module_context',
  'symbol_context',
  'process_context',
  'impact_estimate',
  'relationship_scan',
  'cyclic_dependencies',
  'semantic_lookup',
  'find_symbol',
  'file_outline',
] as const;

const REPO_INTELLIGENCE_WORKING_TOOL_NAME_SET = new Set<string>(
  REPO_INTELLIGENCE_WORKING_TOOL_NAMES,
);

/** Tools backed by the semantic index; hidden unless the semantic surface is opted in. */
export const REPO_INTELLIGENCE_SEMANTIC_TOOL_NAMES = [
  'module_context',
  'symbol_context',
  'process_context',
  'impact_estimate',
  'relationship_scan',
  'cyclic_dependencies',
  'semantic_lookup',
] as const;

const REPO_INTELLIGENCE_SEMANTIC_TOOL_NAME_SET = new Set<string>(
  REPO_INTELLIGENCE_SEMANTIC_TOOL_NAMES,
);

export const MCP_TOOL_NAMES = [
  'mcp_search',
  'mcp_describe',
  'mcp_call',
  'mcp_read_resource',
  'mcp_get_prompt',
] as const;

const MCP_TOOL_NAME_SET = new Set<string>(MCP_TOOL_NAMES);

function extractRequiredParams(
  inputSchema: KodaXToolDefinition['input_schema'] | undefined,
): string[] {
  if (
    !inputSchema
    || typeof inputSchema !== 'object'
    || !('required' in inputSchema)
    || !Array.isArray(inputSchema.required)
  ) {
    return [];
  }

  return inputSchema.required.filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
}

/** The model-facing face of a tool: every registry-only field is dropped here and nowhere else. */
function toToolDefinition(definition: LocalToolDefinition & Partial<RegisteredToolDefinition>): KodaXToolDefinition {
  const { handler: _handler, registrationId: _registrationId, requiredParams: _requiredParams, source: _source,
    workSurface: _workSurface, scriptCallable: _scriptCallable, deferLoading: _deferLoading,
    outputSchema: _outputSchema, serialScope: _serialScope, ...tool } = definition;
  return tool;
}

function getActiveToolRegistration(name: string): RegisteredToolDefinition | undefined {
  const snapshot = toolSnapshots.getStore();
  if (snapshot) return snapshot.get(name);
  const registrations = TOOL_REGISTRY.get(name);
  if (!registrations || registrations.length === 0) {
    return undefined;
  }
  return registrations[registrations.length - 1];
}

function removeToolRegistration(registrationId: string): void {
  for (const [name, registrations] of TOOL_REGISTRY) {
    const nextRegistrations = registrations.filter(
      (registration) => registration.registrationId !== registrationId,
    );

    if (nextRegistrations.length === registrations.length) {
      continue;
    }

    if (nextRegistrations.length === 0) {
      TOOL_REGISTRY.delete(name);
    } else {
      TOOL_REGISTRY.set(name, nextRegistrations);
    }
    return;
  }
}

function registerToolInternal(
  definition: LocalToolDefinition,
  options: ToolRegistrationOptions = {},
): () => void {
  const normalized = normalizeToolDefinition(definition);
  const registrationId = `tool:${++nextToolRegistrationId}`;
  const source: ToolDefinitionSource = options.source ?? {
    kind: 'extension',
    id: registrationId,
    label: normalized.name,
  };

  const registration: RegisteredToolDefinition = {
    ...normalized,
    registrationId,
    requiredParams: extractRequiredParams(normalized.input_schema),
    source,
  };

  const existing = TOOL_REGISTRY.get(normalized.name) ?? [];
  if (options.runtimeOwner) runtimeToolOwners.set(registration, options.runtimeOwner);
  TOOL_REGISTRY.set(normalized.name, [...existing, registration]);

  return () => {
    removeToolRegistration(registrationId);
  };
}

function normalizeToolDefinition(definition: LocalToolDefinition): LocalToolDefinition {
  const runtimeDefinition = definition as unknown as {
    readonly name: string;
    readonly sideEffect?: unknown;
    readonly toClassifierInput?: unknown;
    readonly classifierExemptReason?: unknown;
  };
  // An undeclared effect may reach outside the session. `mutates-state` would
  // read as session-internal, which Auto review allows without its model.
  const sideEffect = isToolSideEffect(runtimeDefinition.sideEffect)
    ? runtimeDefinition.sideEffect
    : 'mutates-network';
  const originalProjector = typeof runtimeDefinition.toClassifierInput === 'function'
    ? runtimeDefinition.toClassifierInput as (input: unknown) => unknown
    : undefined;
  const exempt = typeof runtimeDefinition.classifierExemptReason === 'string'
    && runtimeDefinition.classifierExemptReason.trim().length > 0;

  const toClassifierInput = (input: unknown): string => {
    if (!originalProjector) {
      return sideEffect === 'readonly' || exempt
        ? ''
        : safeFallbackToClassifierInput(runtimeDefinition.name, input);
    }
    const projected: unknown = originalProjector(input);
    if (typeof projected !== 'string') {
      throw new TypeError('classifier projector must return a string');
    }
    if (projected.trim().length === 0 && sideEffect !== 'readonly' && !exempt) {
      return safeFallbackToClassifierInput(runtimeDefinition.name, input);
    }
    return projected.trim().length === 0 ? '' : projected;
  };

  return { ...definition, sideEffect, toClassifierInput };
}

function isToolSideEffect(value: unknown): value is ToolSideEffect {
  return typeof value === 'string' && VALID_SIDE_EFFECTS.has(value as ToolSideEffect);
}


export function installBuiltinTools(definitions: readonly LocalToolDefinition[]): KodaXToolDefinition[] {
  builtinDefinitions = definitions;
  for (const definition of definitions) {
    registerToolInternal(definition, {
      source: { kind: 'builtin', id: `builtin:${definition.name}`, label: definition.name },
    });
  }
  return definitions.map(toToolDefinition);
}

export function registerTool(
  definition: LocalToolDefinition,
  options: ToolRegistrationOptions = {},
): () => void {
  return registerToolInternal(definition, options);
}

export function getTool(name: string): ToolHandler | undefined {
  return getActiveToolRegistration(name)?.handler;
}

export function getToolDefinition(name: string): KodaXToolDefinition | undefined {
  const registration = getActiveToolRegistration(name);
  return registration ? toToolDefinition(registration) : undefined;
}

export function getRegisteredToolDefinition(name: string): RegisteredToolDefinition | undefined {
  return getActiveToolRegistration(name);
}

export function toolRequiresSerialExecution(name: string, input: Record<string, unknown>): boolean {
  return name === 'bash' || getActiveToolRegistration(name)?.requiresSerialExecution?.(input) === true;
}

/** Work surfaces restrict builtins only; host-owned tools retain their declared contract. */
export function isToolInWorkMode(name: string, mode: KodaXWorkMode | undefined): boolean {
  const definition = getActiveToolRegistration(name);
  return mode !== 'agent' || definition?.source.kind !== 'builtin' || definition.workSurface !== 'coding';
}

/** Builtins opt in to Script cells explicitly; host-owned tools opt out explicitly. */
export function isToolScriptCallable(definition: RegisteredToolDefinition): boolean {
  return definition.source.kind === 'builtin' ? definition.scriptCallable === true : definition.scriptCallable !== false;
}

/** Builtins cannot defer; registered tools win over run-scoped tools on collision. */
export function isToolDeferredLoading(
  name: string,
  runScopedTool?: { readonly deferLoading?: boolean },
): boolean {
  const registered = getActiveToolRegistration(name);
  if (registered !== undefined) {
    return registered.source.kind !== 'builtin' && registered.deferLoading === true;
  }
  return runScopedTool?.deferLoading === true;
}

export function getToolRegistrations(name: string): RegisteredToolDefinition[] {
  return [...(TOOL_REGISTRY.get(name) ?? [])];
}

export function getBuiltinToolDefinition(name: string): KodaXToolDefinition | undefined {
  const definition = builtinDefinitions.find((entry) => entry.name === name);
  if (!definition) {
    return undefined;
  }
  return toToolDefinition(definition);
}

export function getBuiltinRegisteredToolDefinition(
  name: string,
): RegisteredToolDefinition | undefined {
  const definition = builtinDefinitions.find((entry) => entry.name === name);
  if (!definition) {
    return undefined;
  }

  return {
    ...definition,
    registrationId: `builtin:${definition.name}`,
    requiredParams: extractRequiredParams(definition.input_schema),
    source: {
      kind: 'builtin',
      id: `builtin:${definition.name}`,
      label: definition.name,
    },
  };
}

export function createBuiltinToolDefinition(
  name: string,
): LocalToolDefinition | undefined {
  const definition = builtinDefinitions.find((entry) => entry.name === name);
  if (!definition) {
    return undefined;
  }
  return {
    ...definition,
    input_schema: definition.input_schema
      ? JSON.parse(JSON.stringify(definition.input_schema))
      : definition.input_schema,
  };
}

export function listBuiltinToolDefinitions(): RegisteredToolDefinition[] {
  return builtinDefinitions.map((definition) => ({
    ...definition,
    registrationId: `builtin:${definition.name}`,
    requiredParams: extractRequiredParams(definition.input_schema),
    source: {
      kind: 'builtin',
      id: `builtin:${definition.name}`,
      label: definition.name,
    },
  }));
}

/**
 * v0.7.42 — snapshot of every currently-active tool registration.
 *
 * Returns the most-recent registration for each tool name (mirroring
 * {@link getRegisteredToolDefinition}'s single-name semantics across the
 * full registry). Use this to drive metadata-based filters such as:
 *
 *   - SDK embedder permission brokers building a blocklist by side-effect class:
 *     `getAllRegisteredTools().filter(t => t.sideEffect !== 'readonly')`
 *   - UI that displays available tools grouped by category.
 *   - Plan-mode gates that compute their own blocklist from metadata
 *     instead of hardcoded `Set<string>` of names.
 *
 * The returned array is a fresh copy per call (safe to mutate without
 * affecting the registry). Order is registration order (sorted by name
 * within each registration to keep the snapshot deterministic).
 */
export function getAllRegisteredTools(): RegisteredToolDefinition[] {
  const result: RegisteredToolDefinition[] = [];
  for (const [name] of TOOL_REGISTRY) {
    const active = getActiveToolRegistration(name);
    if (active) result.push(active);
  }
  result.sort((left, right) => left.name.localeCompare(right.name));
  return result;
}

/**
 * v0.7.42 — plan-mode permit check driven by tool metadata.
 *
 *   - `sideEffect === 'readonly'` ⇒ permitted (unless explicitly
 *     `planModeAllowed: false`).
 *   - `planModeAllowed: true` ⇒ permitted (overrides non-readonly).
 *   - any other sideEffect ⇒ blocked.
 *
 * Returns `false` for unknown tool names (fail-closed). Use this in
 * preference to hardcoded `Set<string>` of tool names — adding a new
 * `'mutates-fs'` builtin will flow through automatically.
 */
export function isToolPlanModeAllowed(
  name: string,
  runScopedTools?: ReadonlyMap<string, RunScopedToolDefinition>,
): boolean {
  const def = runScopedOrRegisteredDefinition(name, runScopedTools);
  if (!def) return false;
  if (def.planModeAllowed === true) return true;
  if (def.planModeAllowed === false) return false;
  return def.sideEffect === 'readonly';
}
function runScopedOrRegisteredDefinition(
  name: string,
  runScopedTools: ReadonlyMap<string, RunScopedToolDefinition> | undefined,
) {
  return getActiveToolRegistration(name)
    ?? builtinDefinitions.find((entry) => entry.name === name)
    ?? runScopedTools?.get(name);
}

/**
 * v0.7.42 — does this tool mutate the filesystem? *
 * Wraps `sideEffect === 'mutates-fs'`. Used by the REPL permission
 * pipeline's gitRoot guard and Space's permission broker. Replaces the
 * previous practice of hardcoding `Set(["write", "edit"])`-style lookups
 * scattered across 5+ callsites.
 */
export function isToolFileMutation(
  name: string,
  runScopedTools?: ReadonlyMap<string, RunScopedToolDefinition>,
): boolean {
  const def = runScopedOrRegisteredDefinition(name, runScopedTools);
  return def?.sideEffect === 'mutates-fs';
}

/**
 * FEATURE_247 — does this tool perform a read-only network request
 * (`sideEffect === 'reads-network'`)?
 *
 * Lets an SDK embedder's permission broker (e.g. KodaX-Space Partner) allow
 * web research / MCP reads (`web_search`, `mcp_read_resource`, `mcp_get_prompt`)
 * while still blocking mutating network calls (`mcp_call` →
 * `mutates-network`). `web_fetch` is a bounded read-only GET. Fail-closed:
 * unknown names return `false`.
 *
 * Note: `isToolMutation` intentionally still returns `true` for a
 * `reads-network` tool (only `readonly` is treated as non-mutating there), so
 * existing mutation-gate behavior is unchanged — use THIS predicate, or the
 * `sideEffect` value directly, to select the read-network class.
 */
export function isToolNetworkRead(
  name: string,
  runScopedTools?: ReadonlyMap<string, RunScopedToolDefinition>,
): boolean {
  const def = runScopedOrRegisteredDefinition(name, runScopedTools);
  return def?.sideEffect === 'reads-network';
}

/**
 * v0.7.42 — does this tool mutate anything (FS, shell, network, state)? *
 * True for every `sideEffect` except `'readonly'`. Fail-closed (unknown
 * names return `true` — assumed mutating until proven otherwise).
 */
export function isToolMutation(
  name: string,
  runScopedTools?: ReadonlyMap<string, RunScopedToolDefinition>,
): boolean {
  const def = runScopedOrRegisteredDefinition(name, runScopedTools);
  if (!def) return true;
  return def.sideEffect !== 'readonly';
}

export function getRequiredToolParams(name: string, input?: Record<string, unknown>): string[] {
  const definition = getActiveToolRegistration(name);
  // The raw schema admits either input branch. Truncation detection needs
  // the selected branch's required fields, without changing extension contracts.
  if (definition?.source.kind === 'builtin' && input !== undefined) {
    if (name === 'edit') {
      return Object.hasOwn(input, 'edits')
        ? ['path', 'edits']
        : ['path', 'old_string', 'new_string'];
    }
    if (name === 'changed_diff') {
      return Object.hasOwn(input, 'paths') ? ['paths'] : ['path'];
    }
  }
  return definition?.requiredParams ?? [];
}

/** Internal truncation diagnostics shared by detection and exhausted-retry attribution. */
export function getMissingToolParams(name: string, input: Record<string, unknown>): string[] {
  const builtinEdit = name === 'edit' && getActiveToolRegistration(name)?.source.kind === 'builtin';
  const missing = getRequiredToolParams(name, input).filter((param) => (
    input[param] === undefined || input[param] === null
    || (input[param] === '' && !(builtinEdit && param === 'new_string'))
  ));
  if (builtinEdit && Array.isArray(input.edits)) {
    input.edits.forEach((raw: unknown, index: number) => {
      // Malformed element types are ordinary handler validation errors.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const edit = raw as Record<string, unknown>;
      for (const field of ['old_string', 'new_string']) {
        if (edit[field] === undefined || edit[field] === null || (field === 'old_string' && edit[field] === '')) {
          missing.push(`edits[${index}].${field}`);
        }
      }
    });
  }
  return missing;
}

export function listTools(): string[] {
  return Array.from((toolSnapshots.getStore() ?? TOOL_REGISTRY).keys())
    .filter((name) => getActiveToolRegistration(name) !== undefined)
    .sort((left, right) => left.localeCompare(right));
}

export function listToolDefinitions(): KodaXToolDefinition[] {
  return listTools()
    .map((name) => getToolDefinition(name))
    .filter((definition): definition is KodaXToolDefinition => definition !== undefined);
}

export function isRepoIntelligenceWorkingToolName(name: string): boolean {
  return REPO_INTELLIGENCE_WORKING_TOOL_NAME_SET.has(name);
}

export function filterRepoIntelligenceWorkingToolNames<T extends string>(
  toolNames: readonly T[],
): T[] {
  return toolNames.filter((name) => !isRepoIntelligenceWorkingToolName(name));
}

export function isRepoIntelligenceSemanticToolName(name: string): boolean {
  return REPO_INTELLIGENCE_SEMANTIC_TOOL_NAME_SET.has(name);
}

export function filterRepoIntelligenceSemanticToolNames<T extends string>(
  toolNames: readonly T[],
): T[] {
  return toolNames.filter((name) => !isRepoIntelligenceSemanticToolName(name));
}

export function isMcpToolName(name: string): boolean {
  return MCP_TOOL_NAME_SET.has(name);
}

export function filterMcpToolNames<T extends string>(
  toolNames: readonly T[],
): T[] {
  return toolNames.filter((name) => !isMcpToolName(name));
}

/**
 * Detect whether a handler's return value is an AsyncGenerator (streaming tool).
 * Async generators have Symbol.asyncIterator; Promises do not.
 */
function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown, unknown, unknown> {
  return (
    value !== null
    && value !== undefined
    && typeof value === 'object'
    && Symbol.asyncIterator in (value as object)
  );
}

/**
 * Consume an async generator: forward each yield as a progress update,
 * then return the generator's final return value.
 *
 * NOTE: `for await...of` does NOT capture the return value of a generator.
 * We must use manual .next() iteration to capture `{ done: true, value }`.
 */
async function consumeToolGenerator(
  gen: AsyncGenerator<import('./types.js').ToolProgress, ToolHandlerReturn, void>,
  onProgress?: (message: string) => void,
): Promise<ToolHandlerReturn> {
  let step = await gen.next();
  while (!step.done) {
    const progress = step.value;
    if (progress && typeof progress.message === 'string') {
      onProgress?.(progress.message);
    }
    step = await gen.next();
  }
  // step.done === true → step.value is the return value (text or multimodal content)
  return step.value;
}

const structuredResultSinks = new WeakMap<
  KodaXToolExecutionContext,
  (result: StructuredToolResult) => void
>();

export async function withStructuredToolResultCapture<T>(
  ctx: KodaXToolExecutionContext,
  run: (captureCtx: KodaXToolExecutionContext) => Promise<T>,
): Promise<{ readonly value: T; readonly structured?: StructuredToolResult }> {
  const captureCtx: KodaXToolExecutionContext = { ...ctx };
  let captured: StructuredToolResult | undefined;
  structuredResultSinks.set(captureCtx, (result) => {
    captured = result;
  });
  try {
    const value = await run(captureCtx);
    return captured !== undefined ? { value, structured: captured } : { value };
  } finally {
    structuredResultSinks.delete(captureCtx);
  }
}

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<ToolResult> {
  const sink = structuredResultSinks.get(ctx);
  if (sink !== undefined) {
    structuredResultSinks.delete(ctx);
  }
  const result = await executeToolStructured(name, input, ctx);
  if (sink !== undefined) {
    sink(result);
    return result.content;
  }
  if (result.handoff) {
    ctx.onHandoffRequested?.(result.handoff);
  }
  return result.content;
}

export async function executeToolStructured(
  name: string,
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  return withManagedChildProcessConfigHome(ctx.configHome, () => executeScopedToolStructured(name, input, ctx));
}

async function executeScopedToolStructured(
  name: string,
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  const definition = getRegisteredToolDefinition(name);
  if (!definition) {
    return {
      content: `[Tool Error] Unknown tool: ${name}. Available tools: ${listTools().join(', ')}`,
      isError: true,
    };
  }

  const missing = definition.requiredParams.filter(
    (param) => input[param] === undefined || input[param] === null,
  );
  if (missing.length > 0) {
    return {
      content: `[Tool Error] ${name}: Missing required parameter(s): ${missing.join(', ')}`,
      isError: true,
    };
  }

  try {
    const result = definition.handler(input, ctx);

    // Streaming tool (async generator): consume yields as progress, return final value
    let rawOutput: ToolHandlerReturn;
    if (isAsyncGenerator(result)) {
      rawOutput = await consumeToolGenerator(
        result as AsyncGenerator<import('./types.js').ToolProgress, ToolHandlerReturn, void>,
        ctx.reportToolProgress,
      );
    } else {
      // Standard tool (Promise<ToolHandlerReturn>): await as before
      rawOutput = await (result as Promise<ToolHandlerReturn>);
    }
    if (isStructuredToolResult(rawOutput)) {
      const admitted = await admitSlottedToolResultImages(rawOutput.content, ctx);
      return {
        content: admitted,
        ...(rawOutput.isError !== undefined ? { isError: rawOutput.isError } : {}),
        ...(rawOutput.metadata !== undefined ? { metadata: rawOutput.metadata } : {}),
        ...(rawOutput.handoff !== undefined ? { handoff: rawOutput.handoff } : {}),
        ...(rawOutput.endRun !== undefined ? { endRun: rawOutput.endRun } : {}),
        ...(rawOutput.haltSerialScope !== undefined ? { haltSerialScope: rawOutput.haltSerialScope } : {}),
        ...(rawOutput.stopTurn !== undefined ? { stopTurn: rawOutput.stopTurn } : {}),
      };
    }
    const admitted = await admitSlottedToolResultImages(rawOutput, ctx);
    return { content: admitted };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'text_mutation_policy_denied') {
      return {
        content: `[Blocked] ${JSON.stringify({ ...error, message: error.message, retryable: false })}`,
        isError: true,
      };
    }
    const errorMsg = error instanceof Error ? error.message : String(error);
    if (errorMsg.includes('ENOENT')) {
      return { content: `[Tool Error] ${name}: File or directory not found`, isError: true };
    }
    if (errorMsg.includes('EACCES') || errorMsg.includes('EPERM')) {
      return { content: `[Tool Error] ${name}: Permission denied`, isError: true };
    }
    if (errorMsg.includes('ENOSPC')) {
      return { content: `[Tool Error] ${name}: No space left on device`, isError: true };
    }
    return { content: `[Tool Error] ${name}: ${errorMsg}`, isError: true };
  }
}

/**
 * FEATURE_325 R2: auto-pin external-path images carrying `retention.slot` into
 * the Session's `.media` store and stamp `observationId`, so temporary capture
 * files can be cleaned up safely and folded historical frames remain inspectable
 * via `visual_inspect`. Images already owned by `.media` skip duplicate pinning.
 */
export async function admitSlottedToolResultImages(
  output: ToolResult,
  ctx: KodaXToolExecutionContext,
): Promise<ToolResult> {
  if (!Array.isArray(output)) return output;
  const owner = ctx.visualObservationOwner;
  const admit = ctx.admitVisualObservation;
  if (!owner || !admit) return output;

  let changed = false;
  let imageOrdinal = ctx.visualSource?.imageOrdinal ?? 0;
  const next: KodaXToolResultContentItem[] = [];

  for (const item of output) {
    if (item.type !== 'image') {
      next.push(item);
      continue;
    }
    const slot = item.retention?.slot?.trim();
    if (!slot || owner.expectedImageHash?.(item.path) !== undefined) {
      next.push(item);
      continue;
    }
    try {
      const bytes = await readFile(item.path);
      const validation = await validateImageBytesInRun(bytes);
      if (validation.status === 'invalid') {
        next.push(item);
        continue;
      }
      const accepted = await admit(bytes, {
        validation,
        sourceKey: slot,
        mediaType: item.mediaType ?? validation.mediaType ?? 'image/png',
        signal: ctx.abortSignal,
        source: { ...ctx.visualSource, imageOrdinal },
      });
      imageOrdinal += 1;
      const admittedImage: KodaXToolResultImageItem = {
        type: 'image',
        path: owner.imagePath(accepted.observation),
        mediaType: accepted.observation.mediaType,
        retention: item.retention,
        observationId: accepted.observation.observationId,
      };
      prepareValidatedImageBlock(admittedImage, bytes, validation);
      next.push(admittedImage);
      changed = true;
    } catch (error) {
      emitKodaXDiagnostic({
        source: 'coding:rolling-image-retention',
        level: 'warn',
        message: 'Failed to auto-pin slotted tool image; retaining original item path.',
        detail: { slot, reason: error instanceof Error ? error.message : String(error) },
      });
      next.push(item);
    }
  }

  return changed ? next : output;
}
