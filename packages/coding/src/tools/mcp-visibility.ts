import { normalizeMcpCapabilityId, parseMcpCapabilityId } from '@kodax-ai/agent';
import type { RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import type { KodaXToolExecutionContext } from '../types.js';
import { isHostRunScopedTool, isHostToolCapabilityId } from './capability-result.js';

export function isMcpServerAllowed(
  serverId: string,
  allowedMcpServers: readonly string[] | undefined,
): boolean {
  return allowedMcpServers === undefined || allowedMcpServers.includes(serverId);
}

export function extractMcpServerId(id: string): string | undefined {
  if (id.startsWith('host:')) return undefined;
  try {
    return parseMcpCapabilityId(id).serverId;
  } catch {
    return undefined;
  }
}

export function findRunScopedMcpTool(
  id: string,
  runtime: Pick<NonNullable<KodaXToolExecutionContext['extensionRuntime']>, 'listRunTools'> | undefined,
): RunScopedToolDefinition | undefined {
  const normalizedId = normalizeMcpCapabilityId(id);
  return runtime?.listRunTools?.('mcp').find(
    (tool) => tool.capabilityId === id
      || tool.capabilityId === normalizedId
      || normalizeMcpCapabilityId(tool.capabilityId) === normalizedId,
  );
}

/** Materialized aliases retain the assembled tool ceiling and explicit target policy. */
export function isMcpCapabilityVisible(id: string, ctx: KodaXToolExecutionContext): boolean {
  const normalizedId = normalizeMcpCapabilityId(id);
  const target = findRunScopedMcpTool(normalizedId, ctx.extensionRuntime);
  if (target) {
    const isHost = isHostRunScopedTool(target);
    if (!isHost && ctx.allowedMcpServers !== undefined) {
      const serverId = extractMcpServerId(normalizedId);
      if (serverId === undefined || !isMcpServerAllowed(serverId, ctx.allowedMcpServers)) {
        return false;
      }
    }
    return !ctx.excludeTools?.includes(target.name)
      && (ctx.discoveryToolNames === undefined || ctx.discoveryToolNames.includes(target.name))
      && (ctx.toolVisibilityPolicy?.(target) ?? true);
  }
  // Host IDs always identify materialized lease tools. Missing means unbound/revoked.
  // Host admission rejects registry-name collisions; builtin mode exclusions cannot acquire a Host alias.
  if (isHostToolCapabilityId(normalizedId)) return false;
  if (ctx.allowedMcpServers !== undefined) {
    const serverId = extractMcpServerId(normalizedId);
    if (serverId === undefined || !isMcpServerAllowed(serverId, ctx.allowedMcpServers)) {
      return false;
    }
  }
  return true;
}

export function assertMcpCapabilityAllowed(id: string, ctx: KodaXToolExecutionContext): void {
  const normalizedId = normalizeMcpCapabilityId(id);
  const target = findRunScopedMcpTool(normalizedId, ctx.extensionRuntime);
  const isHost = target ? isHostRunScopedTool(target) : isHostToolCapabilityId(normalizedId);
  if (!isHost && ctx.allowedMcpServers !== undefined) {
    const serverId = extractMcpServerId(normalizedId);
    if (serverId === undefined) {
      throw new Error('Tool is not active in the current execution scope.');
    }
    if (!isMcpServerAllowed(serverId, ctx.allowedMcpServers)) {
      throw new Error(`MCP server "${serverId}" is not allowed by the current Session policy.`);
    }
  }
  if (!isMcpCapabilityVisible(normalizedId, ctx)) {
    throw new Error('Tool is not active in the current execution scope.');
  }
}
