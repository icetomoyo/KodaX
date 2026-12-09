import path from 'node:path';
import {
  estimateVideoBytes,
  type KodaXContentBlock,
  type KodaXMessage,
  type KodaXToolResultBlock,
  type KodaXToolResultContentItem,
  type KodaXVideoItem,
} from '@kodax-ai/llm';

export const DEFAULT_ROLLING_VIDEO_TRIGGER_BYTES = 30 * 1024 * 1024;
export const DEFAULT_ROLLING_VIDEO_TRIGGER_COUNT = 2;
export const DEFAULT_ROLLING_VIDEO_TARGET_BYTES = 20 * 1024 * 1024;
export const DEFAULT_ROLLING_VIDEO_TARGET_COUNT = 1;

export interface RollingVideoRetentionState {
  readonly evicted: WeakSet<KodaXVideoItem>;
}

/** Create per-run state tracking videos already evicted on earlier turns. */
export function createRollingVideoRetentionState(): RollingVideoRetentionState {
  return { evicted: new WeakSet<KodaXVideoItem>() };
}

export interface RollingVideoBudgetConfig {
  readonly triggerBytes?: number;
  readonly triggerCount?: number;
  readonly targetBytes?: number;
  readonly targetCount?: number;
  readonly getVideoBytes?: (item: KodaXVideoItem) => number | undefined;
  /**
   * Optional per-run eviction state. When provided, previously evicted videos
   * remain projected as placeholders and are excluded from the active hysteresis
   * count/byte check so subsequent turns keep prompt-cache prefixes intact until
   * active videos exceed the trigger again.
   */
  readonly state?: RollingVideoRetentionState;
  /**
   * When true, computes the projection using `state` without recording newly
   * evicted videos into `state.evicted` (for read-only planning/budgeting).
   */
  readonly dryRun?: boolean;
}

export interface RollingVideoEvictionResult {
  readonly messages: KodaXMessage[];
  readonly evictedCount: number;
  readonly newlyEvictedCount: number;
  readonly earliestModifiedIndex: number | undefined;
}

type VideoLocation =
  | {
      readonly kind: 'top-level';
      readonly messageIndex: number;
      readonly blockIndex: number;
      readonly item: KodaXVideoItem;
      readonly bytes: number;
    }
  | {
      readonly kind: 'tool-result';
      readonly messageIndex: number;
      readonly blockIndex: number;
      readonly itemIndex: number;
      readonly item: KodaXVideoItem;
      readonly bytes: number;
    };

function formatEvictedVideoPlaceholder(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const name = path.posix.basename(normalized) || filePath;
  return `[Historical video omitted to fit request budget: ${name}. Re-read it or ask the user to attach it again if needed.]`;
}

/**
 * Immutable request-only projection that enforces a cache-safe hysteresis
 * rolling video budget (FEATURE_338 Decision 4).
 *
 * - Excludes videos already recorded in `budget.state.evicted` from the active
 *   video list (they remain projected to placeholders in the returned wire view).
 * - Below trigger on active videos (`<= 30 MiB` and `<= 2` clips): performs no
 *   new evictions (returning the exact input reference when nothing was
 *   previously evicted) for 100% prompt-cache preservation.
 * - Above trigger on active videos: evicts oldest active videos in one batch
 *   down to target (`<= 20 MiB` and `<= 1` clip), always keeping at least the
 *   single newest active video (single-file `maxVideoBytes` handles oversized
 *   individual files), and records newly evicted items in `budget.state.evicted`
 *   unless `budget.dryRun` is true.
 * - Strips `nativeHistory` from `earliestModifiedIndex` onward on the projected
 *   copy so Anthropic providers never replay stale pre-eviction prefixes.
 */
export function evictRollingVideos(
  messages: readonly KodaXMessage[],
  budget: RollingVideoBudgetConfig = {},
): RollingVideoEvictionResult {
  const triggerBytes = budget.triggerBytes ?? DEFAULT_ROLLING_VIDEO_TRIGGER_BYTES;
  const triggerCount = budget.triggerCount ?? DEFAULT_ROLLING_VIDEO_TRIGGER_COUNT;
  const targetBytes = budget.targetBytes ?? DEFAULT_ROLLING_VIDEO_TARGET_BYTES;
  const targetCount = Math.max(1, budget.targetCount ?? DEFAULT_ROLLING_VIDEO_TARGET_COUNT);
  const resolveBytes = budget.getVideoBytes ?? estimateVideoBytes;
  const evictedSet = budget.state?.evicted;

  const alreadyEvicted: VideoLocation[] = [];
  const activeLocations: VideoLocation[] = [];
  let activeTotalBytes = 0;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    if (!message || !Array.isArray(message.content)) continue;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const block = message.content[blockIndex];
      if (!block) continue;
      if (block.type === 'video') {
        if (evictedSet?.has(block)) {
          alreadyEvicted.push({ kind: 'top-level', messageIndex, blockIndex, item: block, bytes: 0 });
        } else {
          const bytes = resolveBytes(block) ?? 0;
          activeTotalBytes += bytes;
          activeLocations.push({ kind: 'top-level', messageIndex, blockIndex, item: block, bytes });
        }
      } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (let itemIndex = 0; itemIndex < block.content.length; itemIndex++) {
          const item = block.content[itemIndex];
          if (!item || item.type !== 'video') continue;
          if (evictedSet?.has(item)) {
            alreadyEvicted.push({ kind: 'tool-result', messageIndex, blockIndex, itemIndex, item, bytes: 0 });
          } else {
            const bytes = resolveBytes(item) ?? 0;
            activeTotalBytes += bytes;
            activeLocations.push({ kind: 'tool-result', messageIndex, blockIndex, itemIndex, item, bytes });
          }
        }
      }
    }
  }

  const newlyEvicted: VideoLocation[] = [];
  if (
    activeLocations.length > 0
    && (activeLocations.length > triggerCount || activeTotalBytes > triggerBytes)
  ) {
    // Always retain the single newest active video; walk backward while within targetCount and targetBytes.
    let keepFrom = activeLocations.length - 1;
    let keptCount = 1;
    let keptBytes = activeLocations[keepFrom]!.bytes;
    for (let i = activeLocations.length - 2; i >= 0; i--) {
      const loc = activeLocations[i]!;
      if (keptCount + 1 <= targetCount && keptBytes + loc.bytes <= targetBytes) {
        keepFrom = i;
        keptCount += 1;
        keptBytes += loc.bytes;
      } else {
        break;
      }
    }
    for (let i = 0; i < keepFrom; i++) {
      const loc = activeLocations[i]!;
      newlyEvicted.push(loc);
      if (evictedSet && budget.dryRun !== true) {
        evictedSet.add(loc.item);
      }
    }
  }

  const allEvicted = alreadyEvicted.length === 0
    ? newlyEvicted
    : newlyEvicted.length === 0
      ? alreadyEvicted
      : [...alreadyEvicted, ...newlyEvicted];

  if (allEvicted.length === 0) {
    return {
      messages: messages as KodaXMessage[],
      evictedCount: 0,
      newlyEvictedCount: 0,
      earliestModifiedIndex: undefined,
    };
  }

  // messageIndex -> blockIndex -> placeholder (for top-level video)
  const topLevelReplacements = new Map<number, Map<number, string>>();
  // messageIndex -> blockIndex -> itemIndex -> placeholder (for tool_result video)
  const toolResultReplacements = new Map<number, Map<number, Map<number, string>>>();
  let earliestModifiedIndex: number | undefined;

  for (const loc of allEvicted) {
    const placeholder = formatEvictedVideoPlaceholder(loc.item.path);
    if (earliestModifiedIndex === undefined || loc.messageIndex < earliestModifiedIndex) {
      earliestModifiedIndex = loc.messageIndex;
    }
    if (loc.kind === 'top-level') {
      let blocksMap = topLevelReplacements.get(loc.messageIndex);
      if (!blocksMap) {
        blocksMap = new Map();
        topLevelReplacements.set(loc.messageIndex, blocksMap);
      }
      blocksMap.set(loc.blockIndex, placeholder);
    } else {
      let blocksMap = toolResultReplacements.get(loc.messageIndex);
      if (!blocksMap) {
        blocksMap = new Map();
        toolResultReplacements.set(loc.messageIndex, blocksMap);
      }
      let itemsMap = blocksMap.get(loc.blockIndex);
      if (!itemsMap) {
        itemsMap = new Map();
        blocksMap.set(loc.blockIndex, itemsMap);
      }
      itemsMap.set(loc.itemIndex, placeholder);
    }
  }

  if (earliestModifiedIndex === undefined) {
    return {
      messages: messages as KodaXMessage[],
      evictedCount: 0,
      newlyEvictedCount: 0,
      earliestModifiedIndex: undefined,
    };
  }

  const projected: KodaXMessage[] = messages.map((message, messageIndex) => {
    const topBlocks = topLevelReplacements.get(messageIndex);
    const toolBlocks = toolResultReplacements.get(messageIndex);
    const shouldStripNativeHistory = messageIndex >= earliestModifiedIndex && message.nativeHistory !== undefined;
    if (!topBlocks && !toolBlocks && !shouldStripNativeHistory) {
      return message;
    }

    let nextContent: KodaXMessage['content'] = message.content;
    if ((topBlocks || toolBlocks) && Array.isArray(message.content)) {
      nextContent = message.content.map((block, blockIndex): KodaXContentBlock => {
        const topPlaceholder = topBlocks?.get(blockIndex);
        if (topPlaceholder !== undefined) {
          return { type: 'text', text: topPlaceholder };
        }
        const itemsMap = toolBlocks?.get(blockIndex);
        if (itemsMap && block.type === 'tool_result' && Array.isArray(block.content)) {
          const toolResult = block as KodaXToolResultBlock;
          const nextItems = (toolResult.content as readonly KodaXToolResultContentItem[]).map(
            (item, itemIndex): KodaXToolResultContentItem => {
              const placeholder = itemsMap.get(itemIndex);
              return placeholder !== undefined ? { type: 'text', text: placeholder } : item;
            },
          );
          return { ...toolResult, content: nextItems };
        }
        return block;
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
    evictedCount: allEvicted.length,
    newlyEvictedCount: newlyEvicted.length,
    earliestModifiedIndex,
  };
}
