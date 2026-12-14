import { readFile } from 'node:fs/promises';
import { emitKodaXDiagnostic, normalizeMcpCapabilityId } from '@kodax-ai/agent';
import { getVisualImageAdmission, type VisualOutputReservation } from '@kodax-ai/agent/media';
import { validateImageBytesInRun, type CapabilityResult, type CapabilityExecuteOptions, type KodaXToolResultContentItem } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext } from '../types.js';
import type { CapabilityRuntimeContract } from '../extensions/runtime-contract.js';
import { readOptionalString } from './internal.js';
import { renderRetrievalResult } from './retrieval.js';
import { renderCapabilityToolResult } from './capability-result.js';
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
  runtime: Pick<CapabilityRuntimeContract, 'describeCapability'> | undefined,
  allowedMcpServers?: readonly string[],
): Promise<boolean> {
  const id = readOptionalString(input, 'id');
  if (!id || !runtime) return false;
  const capabilityId = normalizeMcpCapabilityId(id);
  if (allowedMcpServers !== undefined && !capabilityId.startsWith('host:')) {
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

/** Snapshot images before rendering records the source and display projections for Script. */
export async function admitRunToolImages(
  ctx: KodaXToolExecutionContext,
  tool: string,
  result: CapabilityResult,
): Promise<CapabilityResult> {
  const admission = getVisualImageAdmission();
  if (!admission || typeof result.content === 'string' || !result.content?.some(item => item.type === 'image')) return result;
  const content: KodaXToolResultContentItem[] = [];
  let ordinal = 0;
  for (const item of result.content) {
    if (item.type !== 'image') {
      content.push(item);
      continue;
    }
    const imageOrdinal = ordinal++;
    if (ctx.visualObservationOwner?.expectedImageHash?.(item.path)) {
      content.push(item);
      continue;
    }
    const sourceKey = item.retention?.slot.trim() || `host_tool:${tool}`;
    let reservation: VisualOutputReservation | undefined;
    try {
      const bytes = await readFile(item.path, { signal: ctx.abortSignal });
      const validation = await validateImageBytesInRun(bytes);
      if (validation.status === 'invalid') {
        content.push({ type: 'text', text: '[Tool image unavailable: this image cannot be decoded.]' });
        continue;
      }
      reservation = admission.reserve(1, sourceKey);
      const admitted = await admission.admit(bytes, item.mediaType ?? 'image/png', validation, sourceKey, imageOrdinal);
      for (const block of admitted) {
        // Preserve the prepared image's identity in the Run's WeakMap.
        if (block.type === 'image' && item.retention) block.retention = item.retention;
        content.push(block);
      }
    } catch (error) {
      reservation?.cancel();
      ctx.abortSignal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // The tool has already completed. Keep its result and never expose a storage path.
      emitKodaXDiagnostic({
        source: 'coding:rolling-image-retention', level: 'warn',
        message: 'Tool image admission failed.', detail: { tool, imageOrdinal },
      });
      content.push({ type: 'text', text: '[Tool image unavailable.]' });
    }
  }
  return { ...result, content };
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
    assertMcpCapabilityAllowed(capabilityId, ctx);

    const args = input.args && typeof input.args === 'object' && !Array.isArray(input.args)
      ? input.args as Record<string, unknown>
      : {};

    const hostTool = capabilityId.startsWith('host:')
      ? ctx.extensionRuntime.listRunTools?.('mcp').find(tool => tool.capabilityId === capabilityId)
      : undefined;
    const raw = await ctx.extensionRuntime.executeCapability('mcp', capabilityId, args, mcpExecuteOptions(ctx));
    const result = hostTool ? await admitRunToolImages(ctx, hostTool.name, raw) : raw;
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
