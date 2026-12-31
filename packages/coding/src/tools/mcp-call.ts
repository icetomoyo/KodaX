import { normalizeMcpCapabilityId } from '@kodax-ai/agent';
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
import type { ToolResult } from './types.js';
import { assertMcpCapabilityAllowed, extractMcpServerId, isMcpServerAllowed } from './mcp-visibility.js';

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
  const runTool = runtime.listRunTools?.('mcp').find(
    tool => tool.capabilityId === capabilityId || normalizeMcpCapabilityId(tool.capabilityId) === capabilityId,
  );
  const isHost = runTool ? isHostRunScopedTool(runTool) : isHostToolCapabilityId(capabilityId);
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

export async function toolMcpCall(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<ToolResult> {
  try {
    if (!ctx.extensionRuntime) {
      throw new Error('mcp_call requires an active extension runtime.');
    }

    const id = readOptionalString(input, 'id');
    if (!id) {
      throw new Error('id is required.');
    }
    const capabilityId = normalizeMcpCapabilityId(id);
    const runTool = ctx.extensionRuntime.listRunTools?.('mcp').find(
      tool => tool.capabilityId === capabilityId || normalizeMcpCapabilityId(tool.capabilityId) === capabilityId,
    );
    const isHost = runTool ? isHostRunScopedTool(runTool) : isHostToolCapabilityId(capabilityId);
    if (!isHost) {
      assertMcpCapabilityAllowed(capabilityId, ctx);
    }

    const args = input.args && typeof input.args === 'object' && !Array.isArray(input.args)
      ? input.args as Record<string, unknown>
      : {};

    const raw = await ctx.extensionRuntime.executeCapability('mcp', capabilityId, args, mcpExecuteOptions(ctx));
    const result = isHost && runTool ? await admitRunToolImages(ctx, runTool.name, raw) : raw;
    if (isHost) {
      const toolName = runTool?.name ?? (capabilityId.split(':').slice(2).join(':') || capabilityId);
      return renderHostToolCapabilityResult(ctx, toolName, result);
    }
    return renderCapabilityToolResult(result, (content) => renderRetrievalResult({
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
    }), ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[Tool Error] mcp_call: ${message}`;
  }
}
