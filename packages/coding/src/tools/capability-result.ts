import type { CapabilityResult } from '@kodax-ai/llm';
import { isDeepStrictEqual, types } from 'node:util';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { ToolResult } from './types.js';
import type { KodaXJsonValue, KodaXToolExecutionContext, ToolResultProjection } from '../types.js';

/** Unknown embedder values must not silently become lossy JSON program data. */
function isJsonDto(value: unknown, ancestors = new Set<object>()): value is KodaXJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || types.isProxy(value) || ancestors.has(value)) return false;
  const array = Array.isArray(value);
  if (array && Object.getPrototypeOf(value) !== Array.prototype) return false;
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  ancestors.add(value);
  const valid = keys.every(key => {
    if (array && key === 'length') return true;
    if (typeof key !== 'string' || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return descriptor.enumerable && 'value' in descriptor && isJsonDto(descriptor.value, ancestors);
  });
  ancestors.delete(value);
  return valid;
}

function stringifyStructured(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    // Deep-but-valid DTOs must not displace original evidence; the structured
    // display section is as optional as the projection snapshots below.
    if (!(error instanceof RangeError)) throw error;
    emitKodaXDiagnostic({ source: 'coding:tool-result-projection', level: 'warn',
      message: `Optional tool projection is unavailable (${error.name}); original tool evidence is retained.` });
    return undefined;
  }
}

function matchesStructuredContent(content: string, structured: unknown): boolean {
  const text = content.trim();
  if (!/^(?:[{"\[\d-]|true|false|null)/.test(text)) return content === structured;
  try {
    return isDeepStrictEqual(JSON.parse(text), structured);
  } catch (error) {
    // Invalid JSON and values too deep to compare still carry independent evidence.
    if (error instanceof SyntaxError) return content === structured;
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function isHostToolCapabilityId(capabilityId: string): boolean {
  return capabilityId.startsWith('host:');
}

export function isHostRunScopedTool(
  definition: { readonly origin?: 'host' | 'mcp'; readonly capabilityId: string },
): boolean {
  if (definition.origin !== undefined) return definition.origin === 'host';
  return isHostToolCapabilityId(definition.capabilityId);
}

export function renderCapabilityToolResult(
  result: CapabilityResult,
  render: (content: string | undefined, emptyMultimodal?: boolean) => string,
  ctx?: KodaXToolExecutionContext,
): ToolResult {
  const errorPrefix = (result.isError ?? result.metadata?.isError) === true ? '[Tool Error] ' : '';
  const structured = stringifyStructured(result.structuredContent);
  let output: ToolResult;
  if (result.content !== undefined && typeof result.content !== 'string') {
    const items = result.content.filter((item) => item.type !== 'text' || item.text.trim().length > 0);
    const includeStructured = Boolean(
      structured && !items.some((item) => item.type === 'text' && matchesStructuredContent(item.text, result.structuredContent)),
    );
    const emptyMultimodal = items.length === 0 && !includeStructured;
    const header = `${errorPrefix}${render(undefined, emptyMultimodal)}`.trim();
    output = [
      ...(header.length > 0 ? [{ type: 'text' as const, text: header }] : []),
      ...items,
      ...(includeStructured ? [{ type: 'text' as const, text: `Structured content:\n${structured}` }] : []),
    ];
  } else {
    const content = result.content?.trim() ? result.content : undefined;
    const combined = content && structured && !matchesStructuredContent(content, result.structuredContent)
      ? `${content}\n\nStructured content:\n${structured}` : content ?? structured;
    output = `${errorPrefix}${render(combined)}`;
  }
  if (ctx?.toolCallId && ctx.recordToolResultProjection) {
    const snapshot = <T>(read: () => T): T | undefined => {
      try { return read(); }
      catch (error) {
        if (!(error instanceof RangeError) && !(error instanceof Error && error.name === 'DataCloneError')) throw error;
        emitKodaXDiagnostic({ source: 'coding:tool-result-projection', level: 'warn',
          message: `Optional tool projection is unavailable (${error.name}); original tool evidence is retained.` });
        return undefined;
      }
    };
    const sourceContent = snapshot(() => {
      const content = result.content;
      return typeof content === 'string' ? content
        : content !== undefined && isJsonDto(content) ? structuredClone(content) : undefined;
    });
    const data = snapshot(() => isJsonDto(result.structuredContent)
      ? { kind: 'json' as const, value: structuredClone(result.structuredContent) } : undefined);
    const projection: ToolResultProjection | undefined = sourceContent !== undefined || data !== undefined
      ? snapshot(() => ({
        content: typeof output === 'string' ? output : structuredClone(output),
        ...(sourceContent !== undefined ? { sourceContent } : {}),
        ...(data ? { data } : {}),
      })) : undefined;
    // Listener failures can enforce durability and must never be downgraded.
    if (projection) ctx.recordToolResultProjection(ctx.toolCallId, projection);
  }
  return output;
}

/**
 * Direct native-style formatting for first-class Host tools (`origin: 'host'` / `host:*`),
 * avoiding misleading remote MCP retrieval wrappers while preserving multimodal ordering,
 * `[Tool Error]` classification, distinct structured content, and Script `Leaf<T>` projections.
 */
export function renderHostToolCapabilityResult(
  ctx: KodaXToolExecutionContext | undefined,
  toolName: string,
  result: CapabilityResult,
): ToolResult {
  const isError = (result.isError ?? result.metadata?.isError) === true;
  return renderCapabilityToolResult(result, (content, emptyMultimodal) => {
    if (content !== undefined) return content;
    if (Array.isArray(result.content)) {
      if (isError) return `${toolName}: tool returned an error.`;
      return emptyMultimodal ? `Completed ${toolName}.` : '';
    }
    return isError ? `${toolName}: tool returned an error.` : `Completed ${toolName}.`;
  }, ctx);
}
