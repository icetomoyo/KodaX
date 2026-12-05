import { normalizeMcpCapabilityId } from '@kodax-ai/agent';
import type { KodaXToolExecutionContext } from '../types.js';
import { readOptionalString } from './internal.js';
import { finalizeRetrievalResult } from './retrieval.js';
import { assertMcpCapabilityAllowed } from './mcp-visibility.js';

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : undefined;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export async function toolMcpGetPrompt(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  try {
    if (!ctx.extensionRuntime) {
      throw new Error('mcp_get_prompt requires an active extension runtime.');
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

    const result = await ctx.extensionRuntime.getCapabilityPrompt('mcp', capabilityId, args);
    return finalizeRetrievalResult({
      tool: 'mcp_get_prompt',
      scope: 'remote',
      trust: 'provider',
      freshness: 'unknown',
      provider: 'mcp',
      summary: `Retrieved MCP prompt ${capabilityId}.`,
      content: stringifyValue(result),
      items: [],
      artifacts: [{
        kind: 'provider',
        label: capabilityId,
        value: capabilityId,
      }],
      metadata: {
        capabilityId,
        capabilityKind: 'prompt',
      },
    }, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[Tool Error] mcp_get_prompt: ${message}`;
  }
}
