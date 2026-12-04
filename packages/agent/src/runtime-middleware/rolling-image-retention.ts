import type {
  KodaXContentBlock,
  KodaXImageRetention,
  KodaXMessage,
  KodaXToolResultBlock,
  KodaXToolResultContentItem,
  KodaXToolResultImageItem,
} from '@kodax-ai/llm';

const MAX_SLOT_LENGTH = 128;

export interface RollingImageFoldResult {
  readonly messages: KodaXMessage[];
  readonly foldedCount: number;
  readonly earliestModifiedIndex: number | undefined;
}

interface SlotImageLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly itemIndex: number;
  readonly item: KodaXToolResultImageItem;
  readonly slot: string;
  readonly keepLatest: number;
  readonly evictAt: number;
}

function normalizeRetention(retention: KodaXImageRetention | undefined): {
  readonly slot: string;
  readonly keepLatest: number;
  readonly evictAt: number;
} | undefined {
  if (!retention || typeof retention.slot !== 'string') return undefined;
  const slot = retention.slot.trim();
  if (slot.length === 0 || slot.length > MAX_SLOT_LENGTH) return undefined;
  const rawKeep = typeof retention.keepLatest === 'number' && Number.isFinite(retention.keepLatest)
    ? Math.floor(retention.keepLatest)
    : 1;
  const keepLatest = Math.max(1, rawKeep);
  const defaultEvictAt = Math.max(keepLatest * 2, keepLatest + 2);
  const rawEvict = typeof retention.evictAt === 'number' && Number.isFinite(retention.evictAt)
    ? Math.floor(retention.evictAt)
    : defaultEvictAt;
  const evictAt = Math.max(keepLatest, rawEvict);
  return { slot, keepLatest, evictAt };
}

function formatFoldedPlaceholder(item: KodaXToolResultImageItem, slot: string): string {
  const details: string[] = [];
  if (typeof item.observationId === 'string' && item.observationId.trim().length > 0) {
    details.push(item.observationId.trim());
  }
  const label = item.retention?.label?.trim();
  if (label && label.length > 0) {
    details.push(label);
  }
  const mediaType = item.mediaType?.trim();
  if (mediaType && mediaType.length > 0) {
    details.push(mediaType);
  }
  const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  if (typeof item.observationId === 'string' && item.observationId.trim().length > 0) {
    return `[Visual frame folded: slot="${slot}"${suffix}; historical frame retained — call visual_inspect if detail is needed]`;
  }
  return `[Visual frame folded: slot="${slot}"${suffix}; older frame omitted to save context]`;
}

/**
 * Pure immutable pre-request projection that collapses older slotted tool-result
 * images into lightweight text placeholders once a slot exceeds its hysteresis
 * high-water mark (`evictAt`). Never mutates input messages.
 *
 * Strips `nativeHistory` from `earliestModifiedIndex` onward on the projected
 * copy so Anthropic providers do not replay stale pre-fold wire payloads.
 */
export function foldRollingSlotImages(messages: readonly KodaXMessage[]): RollingImageFoldResult {
  const slots = new Map<string, SlotImageLocation[]>();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    if (!message || !Array.isArray(message.content)) continue;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const block = message.content[blockIndex];
      if (!block || block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      for (let itemIndex = 0; itemIndex < block.content.length; itemIndex++) {
        const item = block.content[itemIndex];
        if (!item || item.type !== 'image') continue;
        const normalized = normalizeRetention(item.retention);
        if (!normalized) continue;
        let list = slots.get(normalized.slot);
        if (!list) {
          list = [];
          slots.set(normalized.slot, list);
        }
        list.push({
          messageIndex,
          blockIndex,
          itemIndex,
          item,
          slot: normalized.slot,
          keepLatest: normalized.keepLatest,
          evictAt: normalized.evictAt,
        });
      }
    }
  }

  // messageIndex -> blockIndex -> itemIndex -> replacement text
  const replacements = new Map<number, Map<number, Map<number, string>>>();
  let foldedCount = 0;
  let earliestModifiedIndex: number | undefined;

  for (const entries of slots.values()) {
    const newest = entries[entries.length - 1];
    if (!newest || entries.length <= newest.evictAt) continue;
    const foldUpTo = entries.length - newest.keepLatest;
    for (let i = 0; i < foldUpTo; i++) {
      const entry = entries[i]!;
      let blocksMap = replacements.get(entry.messageIndex);
      if (!blocksMap) {
        blocksMap = new Map();
        replacements.set(entry.messageIndex, blocksMap);
      }
      let itemsMap = blocksMap.get(entry.blockIndex);
      if (!itemsMap) {
        itemsMap = new Map();
        blocksMap.set(entry.blockIndex, itemsMap);
      }
      itemsMap.set(entry.itemIndex, formatFoldedPlaceholder(entry.item, entry.slot));
      foldedCount += 1;
      if (earliestModifiedIndex === undefined || entry.messageIndex < earliestModifiedIndex) {
        earliestModifiedIndex = entry.messageIndex;
      }
    }
  }

  if (foldedCount === 0 || earliestModifiedIndex === undefined) {
    return {
      messages: messages as KodaXMessage[],
      foldedCount: 0,
      earliestModifiedIndex: undefined,
    };
  }

  const projected: KodaXMessage[] = messages.map((message, messageIndex) => {
    const blocksMap = replacements.get(messageIndex);
    const shouldStripNativeHistory = messageIndex >= earliestModifiedIndex && message.nativeHistory !== undefined;
    if (!blocksMap && !shouldStripNativeHistory) {
      return message;
    }

    let nextContent: KodaXMessage['content'] = message.content;
    if (blocksMap && Array.isArray(message.content)) {
      nextContent = message.content.map((block, blockIndex): KodaXContentBlock => {
        const itemsMap = blocksMap.get(blockIndex);
        if (!itemsMap || block.type !== 'tool_result' || !Array.isArray(block.content)) {
          return block;
        }
        const toolResult = block as KodaXToolResultBlock;
        const nextItems = (toolResult.content as readonly KodaXToolResultContentItem[]).map(
          (item, itemIndex): KodaXToolResultContentItem => {
            const placeholder = itemsMap.get(itemIndex);
            return placeholder !== undefined ? { type: 'text', text: placeholder } : item;
          },
        );
        return { ...toolResult, content: nextItems };
      });
    }

    if (shouldStripNativeHistory) {
      const { nativeHistory: _dropped, ...rest } = message;
      return { ...rest, content: nextContent };
    }
    return { ...message, content: nextContent };
  });

  return {
    messages: projected,
    foldedCount,
    earliestModifiedIndex,
  };
}
