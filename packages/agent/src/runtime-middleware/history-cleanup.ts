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

interface ScopedToolResultBucket {
  readonly toolUseId: string;
  readonly outputId: string | undefined;
  readonly turnId: string | undefined;
  readonly ordinal: number;
  realCount: number;
  syntheticCount: number;
}

function collectScopedToolResultBuckets(
  messages: readonly KodaXMessage[],
): readonly ScopedToolResultBucket[] {
  const bucketMap = new Map<string, ScopedToolResultBucket>();
  let currentTurnId: string | undefined;
  let currentOutputId: string | undefined;
  let currentAssistantTurnId: string | undefined;
  let toolAssistantOrdinal = 0;

  for (const message of messages) {
    if (message.turnId !== undefined && message._synthetic !== true) {
      currentTurnId = message.turnId;
    }
    if (message.role === 'assistant') {
      if (Array.isArray(message.content) && message.content.some(isToolUseContentBlock)) {
        toolAssistantOrdinal += 1;
      }
      currentOutputId = message.outputId;
      currentAssistantTurnId = message.turnId;
      continue;
    }
    if (message.role !== 'user' || typeof message.content === 'string' || !Array.isArray(message.content)) {
      continue;
    }
    const turnId = currentAssistantTurnId ?? message.turnId ?? currentTurnId;
    const outputId = currentOutputId;
    const ordinal = toolAssistantOrdinal;

    for (const block of message.content) {
      if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) continue;
      const synthetic = isSyntheticInterruptedToolResult(block);
      const bucketKey = `${outputId ?? ''}\u0000${turnId ?? ''}\u0000${ordinal}\u0000${block.tool_use_id}`;
      let bucket = bucketMap.get(bucketKey);
      if (!bucket) {
        bucket = {
          toolUseId: block.tool_use_id,
          outputId,
          turnId,
          ordinal,
          realCount: 0,
          syntheticCount: 0,
        };
        bucketMap.set(bucketKey, bucket);
      }
      if (synthetic) {
        bucket.syntheticCount += 1;
      } else {
        bucket.realCount += 1;
      }
    }
  }

  return [...bucketMap.values()];
}

function areToolResultScopesCompatible(
  incoming: ScopedToolResultBucket,
  existing: ScopedToolResultBucket,
): boolean {
  if (
    incoming.outputId !== undefined
    && existing.outputId !== undefined
    && incoming.outputId !== existing.outputId
  ) {
    return false;
  }
  if (
    incoming.turnId !== undefined
    && existing.turnId !== undefined
    && incoming.turnId !== existing.turnId
  ) {
    return false;
  }
  return true;
}

const DUP_TOOL_ID_SUFFIX_RE = /__dup\d+$/;

function stripDupSuffix(id: string): string {
  return id.replace(DUP_TOOL_ID_SUFFIX_RE, '');
}

function collectAllToolIds(messages: readonly KodaXMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (!msg || typeof msg.content === 'string' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isToolUseContentBlock(block) && hasValidToolId(block.id)) {
        ids.add(block.id);
      } else if (isToolResultContentBlock(block) && hasValidToolId(block.tool_use_id)) {
        ids.add(block.tool_use_id);
      }
    }
  }
  return ids;
}

function sumBucketCounts(
  buckets: readonly ScopedToolResultBucket[],
  predicate: (bucket: ScopedToolResultBucket) => boolean,
): { readonly realCount: number; readonly syntheticCount: number; readonly hadCleanReal: boolean } {
  let realCount = 0;
  let syntheticCount = 0;
  let hadCleanReal = false;
  for (const bucket of buckets) {
    if (!predicate(bucket)) continue;
    realCount += bucket.realCount;
    syntheticCount += bucket.syntheticCount;
    if (bucket.realCount > 0 && bucket.syntheticCount === 0) {
      hadCleanReal = true;
    }
  }
  return { realCount, syntheticCount, hadCleanReal };
}

function isDisambiguatedDupBucket(
  candidate: ScopedToolResultBucket,
  baseId: string,
  allBuckets: readonly ScopedToolResultBucket[],
): boolean {
  return (
    candidate.toolUseId !== baseId
    && stripDupSuffix(candidate.toolUseId) === baseId
    && allBuckets.some(
      (sibling) =>
        sibling.toolUseId === baseId
        && sibling.outputId === candidate.outputId
        && sibling.turnId === candidate.turnId
        && sibling.ordinal === candidate.ordinal,
    )
  );
}

function isTierDowngraded(
  prev: { readonly realCount: number; readonly hadCleanReal: boolean },
  curr: { readonly realCount: number },
  inc: ScopedToolResultBucket,
  checkStrayCleanReal: boolean,
): boolean {
  return (
    prev.realCount > curr.realCount
    || (checkStrayCleanReal && inc.realCount > 0 && prev.hadCleanReal && curr.realCount <= prev.realCount)
  );
}

function tierDowngradesReal(
  inc: ScopedToolResultBucket,
  existingBuckets: readonly ScopedToolResultBucket[],
  incomingBuckets: readonly ScopedToolResultBucket[],
  matchId: (id: string) => boolean,
  checkStrayCleanReal: boolean,
): boolean {
  if (inc.outputId !== undefined) {
    const prev = sumBucketCounts(
      existingBuckets,
      (b) => matchId(b.toolUseId) && b.outputId === inc.outputId,
    );
    const curr = sumBucketCounts(
      incomingBuckets,
      (b) => matchId(b.toolUseId) && b.outputId === inc.outputId,
    );
    if (isTierDowngraded(prev, curr, inc, checkStrayCleanReal)) {
      return true;
    }
  }

  if (inc.turnId !== undefined) {
    const prevTurnBuckets = existingBuckets.filter(
      (b) => matchId(b.toolUseId) && b.turnId === inc.turnId && areToolResultScopesCompatible(inc, b),
    );
    const currTurnBuckets = incomingBuckets.filter(
      (b) => matchId(b.toolUseId) && b.turnId === inc.turnId,
    );
    const prevOutputIds = new Set<string>();
    let hasUnanchoredPrev = false;
    for (const bucket of prevTurnBuckets) {
      if (bucket.outputId !== undefined) {
        prevOutputIds.add(bucket.outputId);
      } else {
        hasUnanchoredPrev = true;
      }
    }
    for (const prevOutputId of prevOutputIds) {
      const prevGroup = sumBucketCounts(prevTurnBuckets, (b) => b.outputId === prevOutputId);
      const currGroup = sumBucketCounts(
        currTurnBuckets,
        (b) => b.outputId === prevOutputId || b.outputId === undefined,
      );
      if (prevGroup.realCount > currGroup.realCount) {
        return true;
      }
    }
    const prev = sumBucketCounts(prevTurnBuckets, () => true);
    const curr = sumBucketCounts(
      currTurnBuckets,
      (b) => hasUnanchoredPrev || b.outputId === undefined || prevOutputIds.has(b.outputId),
    );
    if (isTierDowngraded(prev, curr, inc, checkStrayCleanReal)) {
      return true;
    }
  }

  if (inc.outputId === undefined && inc.turnId === undefined) {
    const prevTotal = sumBucketCounts(existingBuckets, (b) => matchId(b.toolUseId));
    const currTotal = sumBucketCounts(incomingBuckets, (b) => matchId(b.toolUseId));
    if (currTotal.syntheticCount <= prevTotal.syntheticCount) {
      return false;
    }
  }

  const prevOrd = sumBucketCounts(
    existingBuckets,
    (b) => matchId(b.toolUseId) && b.ordinal === inc.ordinal && areToolResultScopesCompatible(inc, b),
  );
  const currOrd = sumBucketCounts(
    incomingBuckets,
    (b) => matchId(b.toolUseId) && b.ordinal === inc.ordinal && areToolResultScopesCompatible(inc, b),
  );
  return isTierDowngraded(prevOrd, currOrd, inc, checkStrayCleanReal);
}

/**
 * Guard against an error snapshot's synthesized interrupted placeholder
 * downgrading an already-persisted real `tool_result` across scope tiers
 * (`outputId`, `turnId`, or tool-calling assistant ordinal) without false
 * positives when both sides carry distinct explicit `outputId`s or `turnId`s.
 */
export function wouldDowngradeRealToolResult(
  incoming: readonly KodaXMessage[],
  existing: readonly KodaXMessage[],
): boolean {
  if (!hasSyntheticInterruptedToolResult(incoming)) return false;
  const incomingBuckets = collectScopedToolResultBuckets(incoming);
  const existingBuckets = collectScopedToolResultBuckets(existing);

  for (const inc of incomingBuckets) {
    if (inc.syntheticCount === 0) continue;

    const exactMatch = (id: string): boolean => id === inc.toolUseId;
    if (tierDowngradesReal(inc, existingBuckets, incomingBuckets, exactMatch, true)) {
      return true;
    }

    const baseId = stripDupSuffix(inc.toolUseId);
    const hasDupVariant =
      baseId !== inc.toolUseId
      || existingBuckets.some(
        (prev) =>
          isDisambiguatedDupBucket(prev, baseId, existingBuckets)
          && areToolResultScopesCompatible(inc, prev),
      );
    const baseMatch = (id: string): boolean => stripDupSuffix(id) === baseId;
    if (hasDupVariant && tierDowngradesReal(inc, existingBuckets, incomingBuckets, baseMatch, true)) {
      return true;
    }

    // Unanchored synthetic placeholder (neither outputId nor turnId):
    // catch compacted snapshots whose assistant ordinal shifted (e.g. 2 -> 1)
    // only when a new synthetic placeholder actually appeared.
    if (inc.outputId === undefined && inc.turnId === undefined) {
      const matchId = hasDupVariant ? baseMatch : exactMatch;
      const prevTotal = sumBucketCounts(existingBuckets, (b) => matchId(b.toolUseId));
      const currTotal = sumBucketCounts(incomingBuckets, (b) => matchId(b.toolUseId));
      if (prevTotal.realCount > currTotal.realCount && currTotal.syntheticCount > prevTotal.syntheticCount) {
        return true;
      }
    }
  }
  return false;
}

function disambiguateDuplicateToolUseId(
  baseId: string,
  usedIds: ReadonlySet<string>,
): string {
  let suffix = 2;
  let candidate = `${baseId}__dup${suffix}`;
  while (usedIds.has(candidate)) {
    suffix += 1;
    candidate = `${baseId}__dup${suffix}`;
  }
  return candidate;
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
interface SeenToolResultLocation {
  readonly msgIndex: number;
  readonly blockIndex: number;
  readonly isSynthetic: boolean;
}

function replaceSyntheticToolResult(
  existingLoc: SeenToolResultLocation,
  block: KodaXToolResultBlock,
  fixedContent: MessageContentBlock[],
  fixedMessages: KodaXMessage[],
  scopeSeenResults: Map<string, SeenToolResultLocation>,
): boolean {
  if (!existingLoc.isSynthetic || isSyntheticInterruptedToolResult(block)) {
    reportToolHistoryDiagnostic('Removed duplicate tool_result for tool_use.', {
      toolUseId: block.tool_use_id,
    });
    return false;
  }
  let mutatedPrev = false;
  if (existingLoc.msgIndex === -1) {
    fixedContent[existingLoc.blockIndex] = block;
  } else {
    const prevMsg = fixedMessages[existingLoc.msgIndex];
    if (prevMsg && Array.isArray(prevMsg.content)) {
      const updatedPrevContent = prevMsg.content.slice();
      updatedPrevContent[existingLoc.blockIndex] = block;
      fixedMessages[existingLoc.msgIndex] = { ...prevMsg, content: updatedPrevContent };
      mutatedPrev = true;
    }
  }
  scopeSeenResults.set(block.tool_use_id, {
    msgIndex: existingLoc.msgIndex,
    blockIndex: existingLoc.blockIndex,
    isSynthetic: false,
  });
  reportToolHistoryDiagnostic('Deduplicated duplicate tool_result (kept real over synthetic).', {
    toolUseId: block.tool_use_id,
  });
  return mutatedPrev;
}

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

  const globalReservedIds = collectAllToolIds(messages);
  const fixedMessages: KodaXMessage[] = [];
  let mutated = reordered;
  // Call ids of the assistant that owns the current pairing scope.
  let scopeCallIds = new Set<string>();
  let scopeRemappedDuplicates = new Map<string, string[]>();
  let scopeSeenResults = new Map<string, SeenToolResultLocation>();
  let pendingSyntheticIds: string[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (msg.role === 'assistant') {
      scopeCallIds = new Set<string>();
      scopeRemappedDuplicates = new Map<string, string[]>();
      scopeSeenResults = new Map();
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
      const resultCounts = new Map<string, number>();
      for (let j = i + 1; j < messages.length && messages[j]?.role !== 'assistant'; j++) {
        const scoped = messages[j];
        if (scoped?.role !== 'user' || !Array.isArray(scoped.content)) continue;
        for (const block of scoped.content) {
          if (isToolResultContentBlock(block) && hasValidToolId(block.tool_use_id)) {
            resultCounts.set(block.tool_use_id, (resultCounts.get(block.tool_use_id) ?? 0) + 1);
          }
        }
      }

      const validCalls: Array<{ readonly id: string; readonly originalId: string }> = [];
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
            validCalls.push({ id: block.id, originalId: block.id });
            fixedContent.push(block);
          } else {
            const uniqueId = disambiguateDuplicateToolUseId(block.id, globalReservedIds);
            globalReservedIds.add(uniqueId);
            scopeCallIds.add(uniqueId);
            validCalls.push({ id: uniqueId, originalId: block.id });
            const queue = scopeRemappedDuplicates.get(block.id) ?? [];
            queue.push(uniqueId);
            scopeRemappedDuplicates.set(block.id, queue);
            blockChanged = true;
            reportToolHistoryDiagnostic('Disambiguated duplicate tool_use id in assistant message.', {
              originalId: block.id,
              disambiguatedId: uniqueId,
            });
            fixedContent.push({ ...block, id: uniqueId });
          }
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

      const remainingCounts = new Map(resultCounts);
      const missingCallIds: string[] = [];
      let hasMatchingCarrier = false;
      for (const call of validCalls) {
        const directCount = remainingCounts.get(call.id) ?? 0;
        if (directCount > 0) {
          remainingCounts.set(call.id, directCount - 1);
          hasMatchingCarrier = true;
          continue;
        }
        if (call.id !== call.originalId) {
          const dupCount = remainingCounts.get(call.originalId) ?? 0;
          if (dupCount > 0) {
            remainingCounts.set(call.originalId, dupCount - 1);
            hasMatchingCarrier = true;
            continue;
          }
        }
        missingCallIds.push(call.id);
      }
      if (missingCallIds.length > 0) {
        mutated = true;
        reportToolHistoryDiagnostic('Synthesized interrupted tool_result for orphaned tool_use.', {
          ids: missingCallIds,
        });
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
      const finalizeCurrentMessageRefs = (pushedMsgIndex: number): void => {
        for (const [id, loc] of scopeSeenResults.entries()) {
          if (loc.msgIndex === -1) {
            scopeSeenResults.set(id, { ...loc, msgIndex: pushedMsgIndex });
          }
        }
      };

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

          const existingLoc = scopeSeenResults.get(block.tool_use_id);
          if (existingLoc !== undefined) {
            const remappedQueue = scopeRemappedDuplicates.get(block.tool_use_id);
            const remappedId = remappedQueue?.shift();
            if (remappedId !== undefined) {
              const blockIndex = fixedContent.length;
              scopeSeenResults.set(remappedId, {
                msgIndex: -1,
                blockIndex,
                isSynthetic: isSyntheticInterruptedToolResult(block),
              });
              keptMatchingResult = true;
              blockChanged = true;
              fixedContent.push({ ...block, tool_use_id: remappedId });
              continue;
            }
            blockChanged = true;
            if (replaceSyntheticToolResult(existingLoc, block, fixedContent, fixedMessages, scopeSeenResults)) {
              mutated = true;
            }
            continue;
          }

          if (!scopeCallIds.has(block.tool_use_id)) {
            reportToolHistoryDiagnostic('Removed orphaned tool_result.', { toolUseId: block.tool_use_id });
            blockChanged = true;
            continue;
          }

          scopeSeenResults.set(block.tool_use_id, {
            msgIndex: -1,
            blockIndex: fixedContent.length,
            isSynthetic: isSyntheticInterruptedToolResult(block),
          });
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
        finalizeCurrentMessageRefs(fixedMessages.length - 1);
        continue;
      }

      if (fixedContent.length === 0) {
        mutated = true;
        fixedMessages.push({ ...msg, content: [{ type: 'text', text: '' }] });
        finalizeCurrentMessageRefs(fixedMessages.length - 1);
        continue;
      }

      if (blockChanged) {
        mutated = true;
        fixedMessages.push({ ...msg, content: fixedContent });
        finalizeCurrentMessageRefs(fixedMessages.length - 1);
      } else {
        fixedMessages.push(msg);
        finalizeCurrentMessageRefs(fixedMessages.length - 1);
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

  // Strictly scan AFTER the last assistant so prior-turn results with the same
  // tool_use_id can never falsely satisfy a tail orphan.
  const resultCounts = new Map<string, number>();
  for (let i = lastAssistantIndex + 1; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user' || typeof msg.content === 'string' || !Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) continue;
      resultCounts.set(block.tool_use_id, (resultCounts.get(block.tool_use_id) ?? 0) + 1);
    }
  }

  const globalReservedIds = collectAllToolIds(messages);

  const validCalls: Array<{ readonly id: string; readonly originalId: string }> = [];
  const validToolUseIdSet = new Set<string>();
  const remappedDuplicates = new Map<string, string[]>();
  const cleanedAssistantContent: MessageContentBlock[] = [];
  let assistantChanged = false;

  for (const block of content) {
    if (!isToolUseContentBlock(block)) {
      cleanedAssistantContent.push(block);
      continue;
    }
    if (!hasValidToolId(block.id)) {
      assistantChanged = true;
      continue;
    }
    if (!validToolUseIdSet.has(block.id)) {
      validToolUseIdSet.add(block.id);
      validCalls.push({ id: block.id, originalId: block.id });
      cleanedAssistantContent.push(block);
    } else {
      const uniqueId = disambiguateDuplicateToolUseId(block.id, globalReservedIds);
      globalReservedIds.add(uniqueId);
      validToolUseIdSet.add(uniqueId);
      validCalls.push({ id: uniqueId, originalId: block.id });
      const queue = remappedDuplicates.get(block.id) ?? [];
      queue.push(uniqueId);
      remappedDuplicates.set(block.id, queue);
      assistantChanged = true;
      cleanedAssistantContent.push({ ...block, id: uniqueId });
    }
  }

  if (validCalls.length === 0 && !assistantChanged) {
    return messages;
  }

  let firstResultCarrierIndex = -1;
  for (let i = lastAssistantIndex + 1; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user' || typeof msg.content === 'string' || !Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) continue;
      if (firstResultCarrierIndex === -1 && validToolUseIdSet.has(block.tool_use_id)) {
        firstResultCarrierIndex = i;
      }
    }
  }

  const remainingCounts = new Map(resultCounts);
  const missingCallIds: string[] = [];
  for (const call of validCalls) {
    const directCount = remainingCounts.get(call.id) ?? 0;
    if (directCount > 0) {
      remainingCounts.set(call.id, directCount - 1);
      continue;
    }
    if (call.id !== call.originalId) {
      const dupCount = remainingCounts.get(call.originalId) ?? 0;
      if (dupCount > 0) {
        remainingCounts.set(call.originalId, dupCount - 1);
        continue;
      }
    }
    missingCallIds.push(call.id);
  }

  if (missingCallIds.length === 0 && !assistantChanged) {
    return messages;
  }

  const updated = messages.slice();

  if (assistantChanged) {
    updated[lastAssistantIndex] =
      cleanedAssistantContent.length === 0 || !hasSubstantiveAssistantContent(cleanedAssistantContent)
        ? { ...lastAssistant, content: [{ type: 'text', text: '' }] }
        : { ...lastAssistant, content: cleanedAssistantContent };
  }

  if (remappedDuplicates.size > 0) {
    const seenResultIds = new Set<string>();
    for (let i = lastAssistantIndex + 1; i < updated.length; i += 1) {
      const msg = updated[i];
      if (!msg || msg.role !== 'user' || typeof msg.content === 'string' || !Array.isArray(msg.content)) {
        continue;
      }
      let msgChanged = false;
      const nextContent = msg.content.map((block) => {
        if (!isToolResultContentBlock(block) || !hasValidToolId(block.tool_use_id)) {
          return block;
        }
        if (seenResultIds.has(block.tool_use_id)) {
          const remappedId = remappedDuplicates.get(block.tool_use_id)?.shift();
          if (remappedId !== undefined) {
            seenResultIds.add(remappedId);
            msgChanged = true;
            return { ...block, tool_use_id: remappedId };
          }
        }
        seenResultIds.add(block.tool_use_id);
        return block;
      });
      if (msgChanged) {
        updated[i] = { ...msg, content: nextContent };
      }
    }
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
