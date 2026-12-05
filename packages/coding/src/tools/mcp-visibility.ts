import { parseMcpCapabilityId } from '@kodax-ai/agent';
import type { KodaXToolExecutionContext } from '../types.js';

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

/** Materialized aliases retain the assembled tool ceiling and explicit target policy. */
export function isMcpCapabilityVisible(id: string, ctx: KodaXToolExecutionContext): boolean {
  const target = ctx.extensionRuntime?.listRunTools?.('mcp').find(tool => tool.capabilityId === id);
  if (target) return !ctx.excludeTools?.includes(target.name)
    && (ctx.discoveryToolNames === undefined || ctx.discoveryToolNames.includes(target.name))
    && (ctx.toolVisibilityPolicy?.(target) ?? true);
  // Host IDs always identify materialized lease tools. Missing means unbound/revoked.
  // Host admission rejects registry-name collisions; builtin mode exclusions cannot acquire a Host alias.
  if (id.startsWith('host:')) return false;
  if (ctx.allowedMcpServers !== undefined) {
    const serverId = extractMcpServerId(id);
    if (serverId === undefined || !isMcpServerAllowed(serverId, ctx.allowedMcpServers)) {
      return false;
    }
  }
  return true;
}

export function assertMcpCapabilityAllowed(id: string, ctx: KodaXToolExecutionContext): void {
  if (!id.startsWith('host:') && ctx.allowedMcpServers !== undefined) {
    const serverId = extractMcpServerId(id);
    if (serverId !== undefined && !isMcpServerAllowed(serverId, ctx.allowedMcpServers)) {
      throw new Error(`MCP server "${serverId}" is not allowed by the current Session policy.`);
    }
  }
  if (!isMcpCapabilityVisible(id, ctx)) {
    throw new Error('Tool is not active in the current execution scope.');
  }
}
