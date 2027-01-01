import { emitKodaXDiagnostic, normalizeMcpCapabilityId } from '@kodax-ai/agent';
import type { CapabilityExecuteOptions } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext } from '../types.js';
import type { CapabilityRuntimeContract } from '../extensions/runtime-contract.js';
import { readOptionalString } from './internal.js';
import { renderRetrievalResult } from './retrieval.js';
import {
  isHostRunScopedTool,
  isHostToolCapabilityId,
  renderCapabilityToolResult,
  renderHostToolCapabilityResult,
} from './capability-result.js';
import { admitRunToolImages } from './tool-image-admission.js';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import type { StructuredToolResult, ToolResult } from './types.js';
import {
  assertMcpCapabilityAllowed,
  extractMcpServerId,
  findRunScopedMcpTool,
  isMcpServerAllowed,
} from './mcp-visibility.js';

function omitRepeatedMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata ?? {}).filter(([key]) => key !== 'providerId' && key !== 'capabilityId'),
  );
}

/**
 * Whether one mcp_call targets a tool its server declares read-only. A
 * destructive hint wins over a read-only one. The hint is server-declared;
 * the user already trusts a configured server to run its own code.
 */
export async function isReadOnlyMcpCall(
  input: Record<string, unknown>,
  runtime: Pick<CapabilityRuntimeContract, 'describeCapability' | 'listRunTools'> | undefined,
  allowedMcpServers?: readonly string[],
): Promise<boolean> {
  const id = readOptionalString(input, 'id');
  if (!id || !runtime) return false;
  const capabilityId = normalizeMcpCapabilityId(id);
  const runTool = findRunScopedMcpTool(capabilityId, runtime);
  if (!runTool && isHostToolCapabilityId(capabilityId)) {
    return false;
  }
  const isHost = runTool ? isHostRunScopedTool(runTool) : false;
  if (allowedMcpServers !== undefined && !isHost) {
    const serverId = extractMcpServerId(capabilityId);
    if (serverId === undefined || !isMcpServerAllowed(serverId, allowedMcpServers)) {
      return false;
    }
  }
  let descriptor: unknown;
  try {
    descriptor = await runtime.describeCapability('mcp', capabilityId);
  } catch {
    // Fail closed: an unknown target keeps the mutating gate, and the call
    // itself reports the real lookup error to the model.
    return false;
  }
  const annotations = (descriptor as { annotations?: unknown } | undefined)?.annotations;
  if (!annotations || typeof annotations !== 'object') return false;
  const hints = annotations as Record<string, unknown>;
  return hints.readOnlyHint === true && hints.destructiveHint !== true && hints.destructive !== true;
}

/** Both mcp_call and a materialized tool report progress on their own tool call. */
export function mcpExecuteOptions(ctx: KodaXToolExecutionContext): CapabilityExecuteOptions {
  const report = ctx.reportToolProgress;
  if (!report) return { signal: ctx.abortSignal };
  return {
    signal: ctx.abortSignal,
    onProgress: ({ message, progress, total }) => {
      if (progress !== undefined) {
        const fallback = total === undefined ? `Progress ${progress}` : `Progress ${progress}/${total}`;
        report(message ?? fallback, { progress, total });
      } else if (message) {
        report(message);
      }
    },
  };
}

export async function classifyMcpExecutionError(
  toolLabel: string,
  error: unknown,
  isReadOnly: () => boolean | Promise<boolean>,
  aborted: boolean,
): Promise<StructuredToolResult> {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { readonly code?: unknown }).code
    : undefined;
  if (code === 'mcp_cancelled_before_send') {
    return {
      content: CANCELLED_TOOL_RESULT_MESSAGE,
      isError: true,
      stopTurn: true,
      metadata: { cancelled: true },
    };
  }
  const safeIsReadOnly = async (): Promise<boolean> => {
    try {
      return await isReadOnly();
    } catch (readOnlyError) {
      // Fail closed to mutating when read-only classification fails, and surface a diagnostic.
      emitKodaXDiagnostic({
        source: 'coding:mcp',
        level: 'warn',
        message: `Failed to determine read-only status for "${toolLabel}"; treating as mutating: ${readOnlyError instanceof Error ? readOnlyError.message : String(readOnlyError)}`,
      });
      return false;
    }
  };
  if (code === 'mcp_cancelled_in_flight') {
    if (await safeIsReadOnly()) {
      return {
        content: `[Cancelled] ${toolLabel}: read-only remote call was cancelled in flight.`,
        isError: true,
        stopTurn: true,
        metadata: { cancelled: true },
      };
    }
    return {
      content: `[Tool Error] ${toolLabel}: cancelled in flight after dispatch; advisory notifications/cancelled sent, remote server may still be executing or have applied side effects. Check remote state and wait or stop before retrying.`,
      isError: true,
      stopTurn: true,
      metadata: { outcomeUnknown: true, cancelled: true },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'mcp_timed_out_in_flight') {
    if (await safeIsReadOnly()) {
      return {
        content: `[Tool Error] ${toolLabel}: ${message}`,
        isError: true,
      };
    }
    return {
      content: `[Tool Error] ${toolLabel}: timed out in flight after dispatch; advisory notifications/cancelled sent, remote server may still be executing or have applied side effects. Check remote state and wait or stop before retrying.`,
      isError: true,
      metadata: { outcomeUnknown: true },
    };
  }
  if (code === 'host_tool_unknown') {
    return {
      content: `[Tool Error] ${toolLabel}: ${message}`,
      isError: true,
      ...(aborted ? { stopTurn: true } : {}),
      metadata: aborted
        ? { outcomeUnknown: true, cancelled: true }
        : { outcomeUnknown: true },
    };
  }
  return {
    content: `[Tool Error] ${toolLabel}: ${message}`,
    isError: true,
  };
}

export async function toolMcpCallStructured(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  try {
    if (!ctx.extensionRuntime) {
      throw new Error('mcp_call requires an active extension runtime.');
    }

    const id = readOptionalString(input, 'id');
    if (!id) {
      throw new Error('id is required.');
    }
    const capabilityId = normalizeMcpCapabilityId(id);
    const runTool = assertMcpCapabilityAllowed(capabilityId, ctx);
    const isHost = runTool ? isHostRunScopedTool(runTool) : isHostToolCapabilityId(capabilityId);

    const args = input.args && typeof input.args === 'object' && !Array.isArray(input.args)
      ? input.args as Record<string, unknown>
      : {};

    const raw = await ctx.extensionRuntime.executeCapability('mcp', capabilityId, args, mcpExecuteOptions(ctx));
    const result = isHost && runTool ? await admitRunToolImages(ctx, runTool.name, raw) : raw;
    if (isHost) {
      const toolName = runTool?.name ?? (capabilityId.split(':').slice(2).join(':') || capabilityId);
      const isError = (result.isError ?? result.metadata?.isError) === true;
      const outcomeUnknown = result.metadata?.outcomeUnknown === true;
      const cancelled = result.metadata?.cancelled === true;
      const stopTurn = result.metadata?.stopTurn === true || cancelled;
      const hostMetadata: Record<string, unknown> = {
        ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
      };
      return {
        content: renderHostToolCapabilityResult(ctx, toolName, result),
        ...(isError ? { isError: true } : {}),
        ...(stopTurn ? { stopTurn: true } : {}),
        ...(Object.keys(hostMetadata).length > 0 ? { metadata: hostMetadata } : {}),
      };
    }
    return {
      content: renderCapabilityToolResult(result, (content) => renderRetrievalResult({
        tool: 'mcp_call',
        scope: 'remote',
        trust: 'provider',
        freshness: 'unknown',
        provider: 'mcp',
        summary: `Executed MCP tool ${capabilityId}.`,
        content,
        items: [],
        metadata: {
          capabilityKind: result.kind,
          ...omitRepeatedMetadata(result.metadata),
        },
      }), ctx),
    };
  } catch (error) {
    return classifyMcpExecutionError(
      'mcp_call',
      error,
      () => isReadOnlyMcpCall(input, ctx.extensionRuntime, ctx.allowedMcpServers),
      ctx.abortSignal?.aborted === true,
    );
  }
}

export async function toolMcpCall(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<ToolResult> {
  const result = await toolMcpCallStructured(input, ctx);
  return result.content;
}
