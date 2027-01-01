/**
 * History cleanup middleware — CAP-002 (upgraded to 1A retain+synthesize in FEATURE_346)
 *
 * Capability inventory: docs/features/v0.7.29-capability-inventory.md#cap-002
 *
 * Two pure functions that maintain the assistant↔user `tool_use`/`tool_result`
 * pairing invariant the provider expects. Both functions take a message array
 * and never mutate the input (preserving referential identity when no repair
 * is required).
 *
 *   - `cleanupIncompleteToolCalls`: when a run/stream is interrupted mid-flight,
 *     the last assistant message may carry orphan `tool_use` blocks with no
 *     matching `tool_result` after it. Retains valid-id `tool_use` blocks and
 *     synthesizes paired error `tool_result` blocks carrying
 *     `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` and
 *     `metadata: { syntheticInterrupted: true, outcomeUnknown: true }`.
 *
 *   - `validateAndFixToolHistory`: deeper pass that walks the full message
 *     history, hoists scoped `tool_result` carriers next to their owning
 *     assistant, retains valid-id orphan `tool_use` blocks with synthesized
 *     paired `tool_result`s, strips empty-id `tool_use` and foreign/empty
 *     `tool_result` blocks, and preserves the Kimi empty-assistant guard
 *     (`[{ type: 'text', text: '' }]`).
 */

import {
  KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
  type KodaXMessage,
  type KodaXToolResultBlock,
} from '@kodax-ai/llm';
import { emitKodaXDiagnostic } from '../diagnostics.js';

type MessageContentBlock = Exclude<KodaXMessage['content'], string>[number];

function reportToolHistoryDiagnostic(message: string, detail?: unknown): void {
  emitKodaXDiagnostic({
    source: 'agent:tool-history',
    level: 'debug',
    message,
    ...(detail !== undefined ? { detail } : {}),
  });
}

function isTypedContentBlock(block: unknown): block is MessageContentBlock {
  return block !== null && typeof block === 'object' && 'type' in block;
}

function isToolUseContentBlock(
  block: unknown,
): block is Extract<MessageContentBlock, { type: 'tool_use' }> {
  return isTypedContentBlock(block) && block.type === 'tool_use';
}

function isToolResultContentBlock(
  block: unknown,
): block is Extract<MessageContentBlock, { type: 'tool_result' }> {
  return isTypedContentBlock(block) && block.type === 'tool_result';
}

function hasValidToolId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0;
}

function createSyntheticInterruptedToolResult(toolUseId: string): KodaXToolResultBlock {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
    is_error: true,
    metadata: { syntheticInterrupted: true, outcomeUnknown: true },
  };
}

function hasSubstantiveAssistantContent(content: readonly MessageContentBlock[]): boolean {
  return content.some((block) => {
    if (!block || typeof block !== 'object' || !('type' in block)) return false;
    const b = block as { type: string; text?: string; thinking?: string };
    if (b.type === 'tool_use') return true;
    if (b.type === 'text') return !!b.text;
    if (b.type === 'thinking') return !!b.thinking;
    return true; // preserve unknown block types
  });
}

function insertSyntheticAfterToolResults(
  content: readonly MessageContentBlock[],
  syntheticBlocks: readonly KodaXToolResultBlock[],
): MessageContentBlock[] {
  let insertAt = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (isToolResultContentBlock(content[i])) {
      insertAt = i + 1;
    }
  }
  return [
    ...content.slice(0, insertAt),
    ...syntheticBlocks,
    ...content.slice(insertAt),
  ];
}

function toolResultPlainText(block: KodaXToolResultBlock): string {
  return typeof block.content === 'string'
    ? block.content
    : block.content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n');
}

/** True when a content block is a synthesized interrupted-tool placeholder. */
export function isSyntheticInterruptedToolResult(block: unknown): boolean {
  if (!isToolResultContentBlock(block)) return false;
  if (block.metadata?.syntheticInterrupted === true) return true;
  return toolResultPlainText(block).trimStart().startsWith(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
}

/** Fast check for whether a transcript carries any synthesized interrupted placeholder. */
export function hasSyntheticInterruptedToolResult(messages: readonly KodaXMessage[]): boolean {
  for (const message of messages) {
    if (typeof message.content === 'string' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isSyntheticInterruptedToolResult(block)) return true;
    }
  }
  return false;
}

interface ScopedResultCounts {
  realCount: number;
  syntheticCount: number;
}

function collectScopedToolResultCounts(
  messages: readonly KodaXMessage[],
): Map<string, ScopedResultCounts> {
  const counts = new Map<string, ScopedResultCounts>();
  let currentTurnId: string | undefined;
  let currentOutputId: string | undefined;
  let assistantOrdinal = 0;

  for (const message of messages) {
    if (message.turnId !== undefined && message._synthetic !== true) {
      currentTurnId = message.turnId;
    }
    if (message.role === 'assistant') {
      assistantOrdinal += 1;
      currentOutputId = message.outputId;
      continue;
    }
    if (message.role !== 'user' || typeof message.content === 'string' || !Array.isArray(message.content)) {
      continue;
    }
    const turnId = message.turnId ?? currentTurnId;
    const scopePrefix = currentOutputId !== undefined
      ? `output:${currentOutputId}`
      : turnId !== undefined
        ? `turn:${turnId}`
        : `ord:${assistantOrdinal}`;

    for (const block of message.content) {
      if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) continue;
      const key = `${scopePrefix}:${block.tool_use_id}`;
      const entry = counts.get(key) ?? { realCount: 0, syntheticCount: 0 };
      if (isSyntheticInterruptedToolResult(block)) {
        entry.syntheticCount += 1;
      } else {
        entry.realCount += 1;
      }
      counts.set(key, entry);
    }
  }

  return counts;
}

/**
 * Guard against an error snapshot's synthesized interrupted placeholder
 * downgrading an already-persisted real `tool_result` for the same
 * `(outputId / turnId, tool_use_id)` scope.
 */
export function wouldDowngradeRealToolResult(
  incoming: readonly KodaXMessage[],
  existing: readonly KodaXMessage[],
): boolean {
  if (!hasSyntheticInterruptedToolResult(incoming)) return false;
  const incomingCounts = collectScopedToolResultCounts(incoming);
  const existingCounts = collectScopedToolResultCounts(existing);
  for (const [key, inc] of incomingCounts) {
    if (inc.syntheticCount === 0) continue;
    const prev = existingCounts.get(key);
    if (prev && prev.realCount > inc.realCount) {
      return true;
    }
  }
  return false;
}

function toolUseIds(message: KodaXMessage | undefined): Set<string> {
  const ids = new Set<string>();
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return ids;
  for (const block of message.content) {
    if (isToolUseContentBlock(block) && hasValidToolId(block.id)) ids.add(block.id);
  }
  return ids;
}

function answersAnyCall(message: KodaXMessage, callIds: ReadonlySet<string>): boolean {
  return message.role === 'user'
    && Array.isArray(message.content)
    && message.content.some((block) =>
      isToolResultContentBlock(block) && callIds.has(block.tool_use_id));
}

/**
 * An assistant's tool calls own every message up to the next assistant — the
 * same pairing scope the provider serializers use. Messages that answer those
 * calls move directly after the assistant (keeping their relative order) and
 * any interposed message, such as an internal context envelope, follows them.
 * Scopes whose answers are already adjacent keep their exact order.
 */
function hoistScopedToolResults(messages: KodaXMessage[]): {
  readonly messages: KodaXMessage[];
  readonly reordered: boolean;
} {
  const ordered: KodaXMessage[] = [];
  let reordered = false;
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    ordered.push(message);
    index += 1;
    const callIds = toolUseIds(message);
    if (callIds.size === 0) continue;
    const answers: KodaXMessage[] = [];
    const interposed: KodaXMessage[] = [];
    let sawInterposed = false;
    while (index < messages.length && messages[index]?.role !== 'assistant') {
      const scoped = messages[index]!;
      if (answersAnyCall(scoped, callIds)) {
        if (sawInterposed) reordered = true;
        answers.push(scoped);
      } else {
        sawInterposed = true;
        interposed.push(scoped);
      }
      index += 1;
    }
    ordered.push(...answers, ...interposed);
  }
  return { messages: reordered ? ordered : messages, reordered };
}

/**
 * Walk the message history and repair mis-paired `tool_use` / `tool_result`
 * blocks without deleting valid-id `tool_use` calls (1A retain+synthesize).
 * Never mutates input; preserves referential identity when no repair is needed.
 *
 * Rules enforced (scope = an assistant plus every message before the next
 * assistant):
 *   - result carriers move next to their assistant (see
 *     `hoistScopedToolResults`), so an interposed internal message cannot
 *     break a pair
 *   - assistant `tool_use` with valid id and no matching `tool_result` in its
 *     scope → retained and paired with a synthesized interrupted `tool_result`
 *   - assistant `tool_use` with empty / missing id → removed
 *   - user `tool_result` with no matching `tool_use` in the scope's
 *     assistant → removed
 *   - user `tool_result` with empty / missing tool_use_id → removed
 *   - message that becomes content-empty (or assistant with only
 *     non-substantive blocks) → inject an EMPTY text-block marker (preserves
 *     message-alternation invariant for providers like Kimi; wire-only '...'
 *     is synthesized by the serializer, never persisted)
 */
export function validateAndFixToolHistory(input: KodaXMessage[]): KodaXMessage[] {
  const { messages, reordered } = hoistScopedToolResults(input);
  if (process.env.KODAX_DEBUG_TOOL_HISTORY) {
    reportToolHistoryDiagnostic('Validating messages.', { count: messages.length });
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg.content === 'string' || !Array.isArray(msg.content)) continue;

      const toolUses = msg.content.filter(isToolUseContentBlock);
      const toolResults = msg.content.filter(isToolResultContentBlock);

      if (toolUses.length > 0 || toolResults.length > 0) {
        reportToolHistoryDiagnostic(`Message ${i} ${msg.role}.`, {
          toolUses: toolUses.map((toolUse) => ({ id: toolUse.id, name: toolUse.name })),
          toolResults: toolResults.map((toolResult) => ({ tool_use_id: toolResult.tool_use_id })),
        });
      }
    }
  }

  const fixedMessages: KodaXMessage[] = [];
  let mutated = reordered;
  // Call ids of the assistant that owns the current pairing scope.
  let scopeCallIds = new Set<string>();
  let pendingSyntheticIds: string[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (msg.role === 'assistant') {
      scopeCallIds = new Set<string>();
      pendingSyntheticIds = [];
    }

    if (typeof msg.content === 'string' || !Array.isArray(msg.content)) {
      fixedMessages.push(msg);
      continue;
    }

    const content = msg.content;
    const fixedContent: MessageContentBlock[] = [];
    let blockChanged = false;

    if (msg.role === 'assistant') {
      const resultIds = new Set<string>();
      for (let j = i + 1; j < messages.length && messages[j]?.role !== 'assistant'; j++) {
        const scoped = messages[j];
        if (scoped?.role !== 'user' || !Array.isArray(scoped.content)) continue;
        for (const block of scoped.content) {
          if (isToolResultContentBlock(block) && hasValidToolId(block.tool_use_id)) {
            resultIds.add(block.tool_use_id);
          }
        }
      }

      const validCallIds: string[] = [];
      for (const block of content) {
        if (!isTypedContentBlock(block)) {
          fixedContent.push(block as MessageContentBlock);
          continue;
        }

        if (block.type === 'tool_use') {
          if (!hasValidToolId(block.id)) {
            reportToolHistoryDiagnostic('Removed tool_use with empty id.');
            blockChanged = true;
            continue;
          }
          if (!scopeCallIds.has(block.id)) {
            scopeCallIds.add(block.id);
            validCallIds.push(block.id);
          }
          fixedContent.push(block);
        } else {
          fixedContent.push(block);
        }
      }

      if (fixedContent.length === 0 || !hasSubstantiveAssistantContent(fixedContent)) {
        const alreadyEmptyTextMarker = content.length === 1
          && isTypedContentBlock(content[0])
          && content[0].type === 'text'
          && content[0].text === '';
        if (alreadyEmptyTextMarker) {
          fixedMessages.push(msg);
        } else {
          mutated = true;
          fixedMessages.push({ ...msg, content: [{ type: 'text', text: '' }] });
        }
      } else if (blockChanged) {
        mutated = true;
        fixedMessages.push({ ...msg, content: fixedContent });
      } else {
        fixedMessages.push(msg);
      }

      const missingCallIds = validCallIds.filter((id) => !resultIds.has(id));
      if (missingCallIds.length > 0) {
        mutated = true;
        reportToolHistoryDiagnostic('Synthesized interrupted tool_result for orphaned tool_use.', {
          ids: missingCallIds,
        });
        const hasMatchingCarrier = validCallIds.some((id) => resultIds.has(id));
        if (hasMatchingCarrier) {
          pendingSyntheticIds = missingCallIds;
        } else {
          fixedMessages.push({
            role: 'user',
            content: missingCallIds.map(createSyntheticInterruptedToolResult),
            ...(msg.turnId !== undefined ? { turnId: msg.turnId } : {}),
          });
        }
      }
      continue;
    }

    if (msg.role === 'user') {
      let keptMatchingResult = false;
      for (const block of content) {
        if (!isTypedContentBlock(block)) {
          fixedContent.push(block as MessageContentBlock);
          continue;
        }

        if (block.type === 'tool_result') {
          if (!hasValidToolId(block.tool_use_id)) {
            reportToolHistoryDiagnostic('Removed tool_result with empty tool_use_id.');
            blockChanged = true;
            continue;
          }

          if (!scopeCallIds.has(block.tool_use_id)) {
            reportToolHistoryDiagnostic('Removed orphaned tool_result.', { toolUseId: block.tool_use_id });
            blockChanged = true;
            continue;
          }

          keptMatchingResult = true;
          fixedContent.push(block);
        } else {
          fixedContent.push(block);
        }
      }

      if (pendingSyntheticIds.length > 0 && keptMatchingResult) {
        const mergedContent = insertSyntheticAfterToolResults(
          fixedContent,
          pendingSyntheticIds.map(createSyntheticInterruptedToolResult),
        );
        pendingSyntheticIds = [];
        mutated = true;
        fixedMessages.push({ ...msg, content: mergedContent });
        continue;
      }

      if (fixedContent.length === 0) {
        mutated = true;
        fixedMessages.push({ ...msg, content: [{ type: 'text', text: '' }] });
        continue;
      }

      if (blockChanged) {
        mutated = true;
        fixedMessages.push({ ...msg, content: fixedContent });
      } else {
        fixedMessages.push(msg);
      }
      continue;
    }

    fixedMessages.push(msg);
  }

  return mutated ? fixedMessages : input;
}

/**
 * Repair orphan `tool_use` blocks in the LAST assistant message only (1A
 * retain+synthesize). Scans strictly forward from the last assistant message
 * so a reused `tool_use_id` answered in an earlier turn never masks a tail
 * orphan.
 *
 * Preserves referential identity (`result === messages`) when no repair is
 * needed; never mutates the input.
 */
export function cleanupIncompleteToolCalls(messages: KodaXMessage[]): KodaXMessage[] {
  if (messages.length === 0) return messages;

  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }
  if (lastAssistantIndex === -1) return messages;

  const lastAssistant = messages[lastAssistantIndex]!;
  if (typeof lastAssistant.content === 'string' || !Array.isArray(lastAssistant.content)) {
    return messages;
  }

  const content = lastAssistant.content;
  const validToolUseIds: string[] = [];
  const validToolUseIdSet = new Set<string>();
  let hasEmptyIdToolUse = false;

  for (const block of content) {
    if (!isToolUseContentBlock(block)) continue;
    if (!hasValidToolId(block.id)) {
      hasEmptyIdToolUse = true;
      continue;
    }
    if (!validToolUseIdSet.has(block.id)) {
      validToolUseIdSet.add(block.id);
      validToolUseIds.push(block.id);
    }
  }

  if (validToolUseIds.length === 0 && !hasEmptyIdToolUse) {
    return messages;
  }

  // Strictly scan AFTER the last assistant so prior-turn results with the same
  // tool_use_id can never falsely satisfy a tail orphan.
  const resultIds = new Set<string>();
  let firstResultCarrierIndex = -1;
  for (let i = lastAssistantIndex + 1; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user' || typeof msg.content === 'string' || !Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) continue;
      resultIds.add(block.tool_use_id);
      if (firstResultCarrierIndex === -1 && validToolUseIdSet.has(block.tool_use_id)) {
        firstResultCarrierIndex = i;
      }
    }
  }

  const missingCallIds = validToolUseIds.filter((id) => !resultIds.has(id));
  if (missingCallIds.length === 0 && !hasEmptyIdToolUse) {
    return messages;
  }

  const updated = messages.slice();

  if (hasEmptyIdToolUse) {
    const cleanedContent = content.filter((block) => !isToolUseContentBlock(block) || hasValidToolId(block.id));
    updated[lastAssistantIndex] = cleanedContent.length === 0 || !hasSubstantiveAssistantContent(cleanedContent)
      ? { ...lastAssistant, content: [{ type: 'text', text: '' }] }
      : { ...lastAssistant, content: cleanedContent };
  }

  if (missingCallIds.length > 0) {
    const syntheticBlocks = missingCallIds.map(createSyntheticInterruptedToolResult);
    if (firstResultCarrierIndex !== -1) {
      const carrier = updated[firstResultCarrierIndex]!;
      const carrierContent = Array.isArray(carrier.content) ? carrier.content : [];
      updated[firstResultCarrierIndex] = {
        ...carrier,
        content: insertSyntheticAfterToolResults(carrierContent, syntheticBlocks),
      };
    } else {
      const syntheticUserMessage: KodaXMessage = {
        role: 'user',
        content: syntheticBlocks,
        ...(lastAssistant.turnId !== undefined ? { turnId: lastAssistant.turnId } : {}),
      };
      updated.splice(lastAssistantIndex + 1, 0, syntheticUserMessage);
    }
  }

  return updated;
}
