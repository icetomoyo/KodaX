/**
 * Run-scoped tool materialization — Host Tools first-class visibility.
 *
 * A run-bound capability source (e.g. a daemon Host Tool lease) exposes its
 * tools through `ExtensionRuntimeContract.listRunTools`. These helpers bridge
 * those definitions into the existing tool surface WITHOUT the process-global
 * TOOL_REGISTRY, so concurrent runs with different leases never shadow each
 * other:
 *
 *   - tool-table assembly appends run-scoped names plus their model
 *     definitions (schema materialization);
 *   - `applyToolVisibilityPolicy` and the registry metadata predicates accept
 *     a run-scoped definition map as a fallback resolver, keeping fail-closed
 *     semantics for names resolvable nowhere;
 *   - dispatch routes a run-scoped tool call to
 *     `executeCapability('mcp', capabilityId)`, reusing the reverse bridge's
 *     timeout/idempotency/invocation state machine; results render through the
 *     same retrieval pipeline as `mcp_call`.
 */

import type { CapabilityResult, KodaXToolDefinition } from '@kodax-ai/llm';
import type {
  ExtensionRuntimeContract,
  RunScopedToolDefinition,
} from '../extensions/runtime-contract.js';
import { classifyMcpExecutionError, mcpExecuteOptions } from '../tools/mcp-call.js';
import { admitRunToolImages } from '../tools/tool-image-admission.js';
import { renderRetrievalResult } from '../tools/retrieval.js';
import {
  isHostRunScopedTool,
  renderCapabilityToolResult,
  renderHostToolCapabilityResult,
} from '../tools/capability-result.js';
import type { LocalToolDefinition, StructuredToolResult, ToolResult } from '../tools/types.js';
import type { KodaXToolExecutionContext } from '../types.js';

export function listRunScopedTools(
  runtime: ExtensionRuntimeContract | null | undefined,
  providerId = 'mcp',
): readonly RunScopedToolDefinition[] {
  return runtime?.listRunTools?.(providerId) ?? [];
}

export function runScopedToolMap(
  definitions: readonly RunScopedToolDefinition[],
): ReadonlyMap<string, RunScopedToolDefinition> {
  return new Map(definitions.map((definition) => [definition.name, definition]));
}

export function lookupRunScopedTool(
  runtime: ExtensionRuntimeContract | null | undefined,
  name: string,
  providerId = 'mcp',
): RunScopedToolDefinition | undefined {
  return listRunScopedTools(runtime, providerId).find((definition) => definition.name === name);
}

/** What the automatic permission review needs to know about a run-scoped tool. */
export function runScopedToolForReview(
  runtime: ExtensionRuntimeContract | null | undefined,
  name: string,
): Pick<LocalToolDefinition, 'sideEffect' | 'describeForReview'> | undefined {
  const definition = lookupRunScopedTool(runtime, name);
  if (definition === undefined) return undefined;
  const describeRunTool = runtime?.describeRunTool;
  if (definition.reviewFacts !== true || describeRunTool === undefined) {
    return { sideEffect: definition.sideEffect };
  }
  return {
    sideEffect: definition.sideEffect,
    describeForReview: (input, context) => describeRunTool.call(
      runtime,
      'mcp',
      definition.capabilityId,
      input,
      context,
    ),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Normalize an open lease/embedder schema onto the provider contract
 *  (`{ type: 'object', properties }`); a missing type makes Anthropic-
 *  compatible providers reject the whole request. */
function normalizeInputSchema(
  schema: Readonly<Record<string, unknown>>,
): KodaXToolDefinition['input_schema'] {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === 'string')
    : undefined;
  return {
    type: 'object',
    properties: isPlainRecord(schema.properties) ? schema.properties : {},
    ...(required !== undefined ? { required } : {}),
  };
}

export function toModelToolDefinition(definition: RunScopedToolDefinition): KodaXToolDefinition {
  return {
    name: definition.name,
    description: definition.description,
    // Single materialization point shared by the daemon lease path and the
    // embedder path; the reverse-bridge registration gate is bypassed by
    // non-daemon embedders, so normalize here.
    input_schema: normalizeInputSchema(definition.inputSchema),
  };
}

/** Runs one call; an `endRun` or `handoff` in the tool's result is kept for the Run. */
export async function executeRunScopedTool(
  ctx: KodaXToolExecutionContext,
  definition: RunScopedToolDefinition,
  input: Record<string, unknown>,
): Promise<StructuredToolResult> {
  if (!ctx.extensionRuntime) {
    return { content: `[Tool Error] ${definition.name}: Tool is not active in the current runtime.` };
  }
  try {
    const result = await ctx.extensionRuntime.executeCapability(
      'mcp',
      definition.capabilityId,
      input,
      {
        ...mcpExecuteOptions(ctx),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        ...(ctx.currentAgentId !== undefined ? {
          actorPath: ctx.currentAgentId,
          ...(ctx.actorTurnId !== undefined ? { actorTurnId: ctx.actorTurnId } : {}),
        } : {}),
      },
    );
    const admitted = await admitRunToolImages(ctx, definition.name, result);
    const isError = (result.isError ?? result.metadata?.isError) === true;
    const outcomeUnknown = result.metadata?.outcomeUnknown === true;
    const cancelled = result.metadata?.cancelled === true;
    const stopTurn = result.metadata?.stopTurn === true || cancelled;
    const metadata = outcomeUnknown || cancelled
      ? {
          ...(outcomeUnknown ? { outcomeUnknown: true as const } : {}),
          ...(cancelled ? { cancelled: true as const } : {}),
        }
      : undefined;
    return {
      content: renderRunScopedContent(ctx, definition, admitted),
      ...(isError ? { isError: true } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(stopTurn ? { stopTurn: true } : {}),
      ...(result.endRun ? { endRun: result.endRun } : {}),
      ...(result.handoff ? { handoff: result.handoff } : {}),
      ...(result.haltSerialScope === true ? { haltSerialScope: true } : {}),
    };
  } catch (error) {
    return classifyMcpExecutionError(
      definition.name,
      error,
      () => definition.sideEffect === 'readonly' || definition.sideEffect === 'reads-network',
      ctx.abortSignal?.aborted === true,
    );
  }
}

function renderRunScopedContent(
  ctx: KodaXToolExecutionContext,
  definition: RunScopedToolDefinition,
  result: CapabilityResult,
): ToolResult {
  if (isHostRunScopedTool(definition)) {
    return renderHostToolCapabilityResult(ctx, definition.name, result);
  }
  return renderCapabilityToolResult(result, (content) => renderRetrievalResult({
    tool: 'mcp_call',
    scope: 'remote',
    trust: 'provider',
    freshness: 'unknown',
    provider: 'mcp',
    summary: `Executed MCP tool ${definition.capabilityId}.`,
    content,
    items: [],
    metadata: { ...result.metadata, capabilityKind: result.kind },
  }), ctx);
}
