import type { KodaXMessage, KodaXSessionUiHistoryItem, KodaXToolResultBlock } from '@kodax-ai/agent';
import type { ClientViewItem } from '@kodax-ai/coding/client-contract';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER } from '@kodax-ai/llm';

/** Textual tool content is never a display preview. Offsets use JS UTF-16 units. */
export function toolResultText(content: KodaXToolResultBlock['content']): string {
  return typeof content === 'string' ? content
    : content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
}
export function toolResultAttachments(content: KodaXToolResultBlock['content']): ClientViewItem['attachments'] {
  return typeof content === 'string' ? [] : content.flatMap(item => item.type === 'image'
    ? [{ kind: 'image' as const, path: item.path, ...(item.mediaType ? { mediaType: item.mediaType } : {}) }] : []);
}

/** Recovery paths come from structured execution metadata, never provider text markers. */
export function toolResultOutputPath(result: KodaXToolResultBlock | undefined): string | undefined {
  const metadata = result?.metadata;
  return (metadata?.truncated === true || metadata?.capacityFallback === true)
    && typeof metadata.outputPath === 'string' && metadata.outputPath.length > 0
    && !metadata.outputPath.startsWith('kodax-transient:')
    ? metadata.outputPath : undefined;
}

/** What a file tool changed, recorded as it wrote. */
export function toolResultFileChange(result: KodaXToolResultBlock | undefined): NonNullable<ClientViewItem['tool']>['fileChange'] {
  const change = result?.metadata?.fileChange;
  if (change === null || typeof change !== 'object') return undefined;
  const { path, added, removed, unified, truncated } = change as Record<string, unknown>;
  return typeof path === 'string' && typeof added === 'number' && typeof removed === 'number' && typeof unified === 'string'
    ? { path, added, removed, unified, ...(truncated === true ? { truncated } : {}) } : undefined;
}

export function classifyToolResultStatus(
  result: KodaXToolResultBlock | undefined,
  fallbackText?: string,
): NonNullable<ClientViewItem['tool']>['status'] {
  if (!result) {
    if (fallbackText === undefined) return 'error';
    const trimmed = fallbackText.trimStart();
    if (/^\[(?:Cancelled|Blocked)\]/u.test(trimmed)) return 'cancelled';
    return /^\[(?:Tool Error|Error)\]|^Error:/u.test(trimmed) ? 'error' : 'success';
  }
  if (
    result.metadata?.outcomeUnknown === true
    || result.metadata?.syntheticInterrupted === true
    || result.metadata?.cleanupUnverified === true
  ) return 'error';
  if (result.metadata?.cancelled === true) return 'cancelled';
  const text = (typeof fallbackText === 'string' ? fallbackText : toolResultText(result.content)).trimStart();
  // Only old records without an explicit cancellation fact need this fallback.
  if (result.metadata?.cancelled === undefined && result.is_error !== false && /^\[(?:Cancelled|Blocked)\]/u.test(text)) return 'cancelled';
  if (result.is_error !== undefined) return result.is_error ? 'error' : 'success';
  return /^(?:Error:|\[Error\])/u.test(text) ? 'error' : 'success';
}

function resultStatus(result: KodaXToolResultBlock | undefined): NonNullable<ClientViewItem['tool']>['status'] {
  return classifyToolResultStatus(result);
}

/**
 * Older builds saved an extension handler's internal calls as tool records
 * under the model-issued call's assistant output. Lineage proves such a record
 * was never a model tool call: its saved assistant message has no tool_use
 * with that id, and no result was ever recorded for it.
 */
export function withoutInternalToolRecords(
  history: readonly KodaXSessionUiHistoryItem[], messages: readonly KodaXMessage[],
): KodaXSessionUiHistoryItem[] {
  const calls = new Map<string, Set<string>>();
  for (const message of messages) {
    if (message.role !== 'assistant' || message.outputId === undefined) continue;
    const ids = calls.get(message.outputId) ?? new Set<string>();
    for (const block of typeof message.content === 'string' ? [] : message.content) {
      if (block.type === 'tool_use') ids.add(block.id);
    }
    calls.set(message.outputId, ids);
  }
  return history.flatMap((item): KodaXSessionUiHistoryItem[] => {
    if (item.type !== 'tool_group') return [item];
    const tools = item.tools.filter(tool => tool.resultRecorded || tool.assistantOutputId === undefined
      || calls.get(tool.assistantOutputId)?.has(tool.id) !== false);
    if (tools.length === item.tools.length) return [item];
    return tools.length > 0 ? [{ ...item, tools }] : [];
  });
}

/** Shared canonical facts for view, history, and full item reads. */
export function canonicalToolKey(callId: string, outputId?: string, occurrence?: number): string {
  return occurrence !== undefined && occurrence > 0
    ? JSON.stringify([outputId ?? null, callId, occurrence])
    : JSON.stringify([outputId ?? null, callId]);
}

export function canonicalTools(messages: readonly KodaXMessage[]): ReadonlyMap<string, ClientViewItem> {
  const tools = new Map<string, ClientViewItem>();
  const seenCounts = new Map<string, number>();
  const pending = new Map<string, string[]>();
  for (const message of messages) {
    const time = message.timestamp === undefined ? NaN : Date.parse(message.timestamp);
    const timestamp = Number.isFinite(time) && time >= 0 ? time : undefined;
    if (message.role === 'assistant') pending.clear();
    for (const block of typeof message.content === 'string' ? [] : message.content) {
      if (block.type === 'tool_use') {
        const baseKey = canonicalToolKey(block.id, message.outputId);
        const occurrence = seenCounts.get(baseKey) ?? 0;
        seenCounts.set(baseKey, occurrence + 1);
        const key = canonicalToolKey(block.id, message.outputId, occurrence);
        const itemId = message.outputId
          ? (occurrence > 0 ? `output:${message.outputId}:tool:${block.id}:${occurrence}` : `output:${message.outputId}:tool:${block.id}`)
          : (occurrence > 0 ? `tool:${block.id}:${occurrence}` : `tool:${block.id}`);
        tools.set(key, { id: itemId, type: 'tool',
          text: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          ...(timestamp !== undefined ? { timestamp } : {}),
          tool: { assistantOutputId: message.outputId, callId: block.id, name: block.name, status: resultStatus(undefined),
            inputText: JSON.stringify(block.input), startedAt: timestamp } });
        const queue = pending.get(block.id);
        if (queue) queue.push(key);
        else pending.set(block.id, [key]);
      } else if (block.type === 'tool_result') {
        const queue = pending.get(block.tool_use_id);
        const key = queue?.shift();
        if (queue && queue.length === 0) pending.delete(block.tool_use_id);
        const item = key === undefined ? undefined : tools.get(key);
        if (!item?.tool || key === undefined) continue;
        const attachments = toolResultAttachments(block.content)!;
        tools.set(key, { ...item, text: toolResultText(block.content),
          ...(attachments.length > 0 ? { attachments } : {}), tool: { ...item.tool,
          status: resultStatus(block), endedAt: timestamp,
          ...(toolResultOutputPath(block) ? { outputPath: toolResultOutputPath(block) } : {}),
          ...(toolResultFileChange(block) ? { fileChange: toolResultFileChange(block) } : {}) } });
      }
    }
  }
  return tools;
}
