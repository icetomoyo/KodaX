import type {
  KodaXMessage,
  KodaXSessionUiHistoryItem,
} from "@kodax-ai/agent";
import { ToolCallStatus, type CreatableHistoryItem } from "./types.js";
import { readTaskResultReports } from '@kodax-ai/agent';
import {
  extractHistorySeedsFromMessages,
  extractTextContent,
  seedToHistoryItem,
  toolCallSeedToHistoryToolCall,
} from "./message-utils.js";

const MAX_PERSISTED_UI_HISTORY_ITEMS = 150;
const MAX_PERSISTED_UI_HISTORY_ROUNDS = 50;

export interface RestoreHistoryItemsFromSessionInput {
  /** Read-time provenance from the same canonical snapshot as messages. */
  historyBoundaries?: ReadonlyMap<KodaXMessage, NonNullable<CreatableHistoryItem['historyBoundary']>>;
  /** Product owns canonical task reports; CLI keeps its existing presentation ownership. */
  structuredTaskResults?: boolean;
  /** Output IDs already committed in the session, including messages outside this page. */
  committedOutputIds?: ReadonlySet<string>;
  messages: readonly KodaXMessage[];
  uiHistory?: readonly KodaXSessionUiHistoryItem[];
  /** Canonical history pages must retain all blocks; live restoration stays bounded. */
  historyScope?: 'window' | 'all';
}

function trimHistoryWindow<T extends { readonly type: string }>(
  items: readonly T[],
): T[] {
  if (items.length === 0) return [];

  const userIndices: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (items[index]?.type === "user") userIndices.push(index);
  }

  let trimmed = [...items];
  if (userIndices.length > MAX_PERSISTED_UI_HISTORY_ROUNDS) {
    const startIndex = userIndices[userIndices.length - MAX_PERSISTED_UI_HISTORY_ROUNDS] ?? 0;
    trimmed = items.slice(startIndex);
  }
  if (trimmed.length <= MAX_PERSISTED_UI_HISTORY_ITEMS) return [...trimmed];

  const windowed = trimmed.slice(-MAX_PERSISTED_UI_HISTORY_ITEMS);
  const firstUserIndex = windowed.findIndex((item) => item.type === "user");
  return firstUserIndex > 0 ? windowed.slice(firstUserIndex) : windowed;
}

export function trimPersistedUiHistorySnapshot<T extends { readonly type: string }>(
  items: readonly T[],
): T[] {
  return trimHistoryWindow(items);
}

export function normalizePersistedUiHistory(
  items: readonly KodaXSessionUiHistoryItem[] | undefined,
): KodaXSessionUiHistoryItem[] | undefined {
  if (!items) {
    return undefined;
  }

  return trimPersistedUiHistorySnapshot(items);
}

function toCreatableTextHistoryItem(
  item: Exclude<KodaXSessionUiHistoryItem, { type: "tool_group" }>,
): CreatableHistoryItem {
  const metadata = {
    ...(item.outputId ? { outputId: item.outputId } : {}),
    ...(item.textRevision !== undefined ? { textRevision: item.textRevision } : {}),
    ...(item.timestamp === undefined ? {} : { timestamp: item.timestamp }),
    ...(item.inputId ? { inputId: item.inputId } : {}),
    ...(item.afterInputId ? { afterInputId: item.afterInputId } : {}),
    ...(item.beforeOutputId ? { beforeOutputId: item.beforeOutputId } : {}),
    ...(item.afterOutputId ? { afterOutputId: item.afterOutputId } : {}),
  };
  const presentationOnly = item.presentationOnly === true
    ? { isSessionUiOnly: true as const }
    : {};
  switch (item.type) {
    case "assistant":
      return {
        type: "assistant",
        text: item.text,
        ...metadata,
        ...presentationOnly,
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "thinking":
      return {
        type: "thinking",
        text: item.text,
        ...metadata,
        ...presentationOnly,
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "event":
      return {
        type: "event",
        text: item.text,
        ...metadata,
        ...presentationOnly,
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "info":
      return {
        type: "info",
        text: item.text,
        ...metadata,
        ...presentationOnly,
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "user":
      return { type: "user", text: item.text, ...metadata, ...presentationOnly };
    case "system":
      return { type: "system", text: item.text, ...metadata, ...presentationOnly };
    case "error":
      return { type: "error", text: item.text, ...metadata, ...presentationOnly };
    case "hint":
      return { type: "hint", text: item.text, ...metadata, ...presentationOnly };
    case "sidecar": {
      // New snapshots preserve both facts; old snapshots encoded one in icon.
      const encoded = item.icon;
      const verdict = item.sidecarVerdict ?? (encoded === 'blocked' || encoded === 'revise' ? encoded : undefined);
      const delivery = item.sidecarDelivery ?? (encoded === 'budget-exhausted' ? encoded : undefined);
      return { type: "sidecar", text: item.text, verdict, delivery, ...metadata, ...presentationOnly };
    }
  }
}

function persistedUiHistoryItemToCreatableHistoryItem(
  item: KodaXSessionUiHistoryItem,
): CreatableHistoryItem | undefined {
  if (item.type !== "tool_group") {
    return toCreatableTextHistoryItem(item);
  }

  const tools = item.tools.map(toolCallSeedToHistoryToolCall);
  return tools.length > 0
    ? {
        type: "tool_group",
        ...(item.afterInputId ? { afterInputId: item.afterInputId } : {}),
        tools,
        ...(item.timestamp === undefined ? {} : { timestamp: item.timestamp }),
      }
    : undefined;
}

function dedupeToolGroups(
  items: readonly CreatableHistoryItem[],
  maxPerKey?: ReadonlyMap<string, number>,
): CreatableHistoryItem[] {
  const seenToolCounts = new Map<string, number>();
  const result: CreatableHistoryItem[] = [];
  for (const item of items) {
    if (item.type !== "tool_group") {
      result.push(item);
      continue;
    }
    const tools = item.tools.filter((tool) => {
      const key = toolIdentity(tool);
      const limit = Math.max(1, maxPerKey?.get(key) ?? 1);
      const seen = seenToolCounts.get(key) ?? 0;
      if (seen >= limit) return false;
      seenToolCounts.set(key, seen + 1);
      return true;
    });
    if (tools.length > 0) result.push({ ...item, tools });
  }
  return result;
}

function matchesTimestampSource(
  item: CreatableHistoryItem,
  candidate: CreatableHistoryItem,
): boolean {
  if (item.type !== candidate.type) return false;
  // Task mirrors are retired by message identity before alignment. A same-text
  // notice has independent ownership and must not supply the report's anchor.
  if (item.taskResult !== undefined || candidate.taskResult !== undefined) return false;
  // Identified generated output is owned by its canonical message, never by
  // an unrelated same-text display item (including a legacy item). Matching
  // same-outputId drafts preserves positional anchors for surrounding notices.
  if (item.outputId !== undefined || candidate.outputId !== undefined) {
    return item.outputId !== undefined && item.outputId === candidate.outputId;
  }
  if (item.inputId !== undefined || candidate.inputId !== undefined) return item.inputId === candidate.inputId;
  if (item.type === "tool_group" && candidate.type === "tool_group") {
    return item.tools.map(toolIdentity).join("\n")
      === candidate.tools.map(toolIdentity).join("\n");
  }
  if (item.type === "tool_group" || candidate.type === "tool_group") return false;
  const itemText = item.text.trim();
  const candidateText = candidate.text.trim();
  return itemText === candidateText
    || hasDisplayPrefix(itemText, candidateText)
    || hasDisplayPrefix(candidateText, itemText);
}

function hasDisplayPrefix(displayText: string, sourceText: string): boolean {
  if (!displayText.endsWith(sourceText)) return false;
  const prefix = displayText.slice(0, -sourceText.length);
  return /^\[[^\]\r\n]+\]\s+$/.test(prefix);
}

function alignCanonicalItems(
  persistedItems: readonly CreatableHistoryItem[],
  derivedItems: readonly CreatableHistoryItem[],
): ReadonlyMap<number, number> {
  const anchors = new Map<number, number>();
  let persistedCursor = persistedItems.length - 1;
  // uiHistory can be a bounded suffix of the canonical transcript. Match
  // backwards so repeated queries/answers bind to their latest canonical
  // occurrence instead of an older round.
  for (let derivedIndex = derivedItems.length - 1; derivedIndex >= 0; derivedIndex -= 1) {
    const derived = derivedItems[derivedIndex];
    if (!derived) continue;
    for (let index = persistedCursor; index >= 0; index -= 1) {
      const persisted = persistedItems[index];
      if (!persisted) continue;
      const matches = derived.type === "tool_group"
        ? persisted.type === "tool_group" && derived.tools.some(tool =>
          persisted.tools.some(saved => toolIdentity(saved) === toolIdentity(tool)))
        : persisted.type !== "tool_group" && matchesTimestampSource(persisted, derived);
      if (!matches) continue;
      anchors.set(derivedIndex, index);
      persistedCursor = index - 1;
      break;
    }
  }
  return anchors;
}

function overlayCanonicalTextItem(
  canonical: CreatableHistoryItem,
  persisted: CreatableHistoryItem,
): CreatableHistoryItem {
  if (canonical.type === "tool_group" || persisted.type === "tool_group") return canonical;
  const timestamp = persisted.timestamp ?? canonical.timestamp;
  const withTimestamp = timestamp === undefined ? {} : { timestamp };
  switch (canonical.type) {
    case "assistant":
    case "thinking":
      return {
        ...canonical,
        ...withTimestamp,
        ...(persisted.type === canonical.type && persisted.compactText
          ? { compactText: persisted.compactText }
          : {}),
      };
    case "event":
    case "info":
      return {
        ...canonical,
        ...withTimestamp,
        ...(persisted.type === canonical.type && persisted.icon ? { icon: persisted.icon } : {}),
        ...(persisted.type === canonical.type && persisted.compactText
          ? { compactText: persisted.compactText }
          : {}),
      };
    case "sidecar":
      return persisted.type === "sidecar"
        ? { ...canonical, ...withTimestamp, verdict: persisted.verdict, delivery: persisted.delivery }
        : canonical;
    default:
      return { ...canonical, ...withTimestamp };
  }
}

function isLegacyToolSummary(
  item: CreatableHistoryItem,
  canonicalItems: readonly CreatableHistoryItem[],
  previousCanonicalIndex: number | undefined,
  nextCanonicalIndex: number | undefined,
): boolean {
  if (item.type !== "event" || item.icon !== "tool") return false;
  const summary = item.text.trimStart();
  if (!summary.startsWith("⚙")) return false;
  if (previousCanonicalIndex === undefined && nextCanonicalIndex === undefined) return false;
  const call = summary.slice(1).trimStart();
  const startIndex = previousCanonicalIndex === undefined ? 0 : previousCanonicalIndex + 1;
  const endIndex = nextCanonicalIndex ?? canonicalItems.length;
  return canonicalItems.slice(startIndex, endIndex).some((candidate) => (
    candidate.type === "tool_group"
    && candidate.tools.some((tool) => (
      call === tool.name
      || call.startsWith(`${tool.name}(`)
      || call.startsWith(`${tool.name} `)
    ))
  ));
}

type CreatableToolGroup = Extract<CreatableHistoryItem, { type: "tool_group" }>;
function toolIdentity(tool: CreatableToolGroup['tools'][number]): string {
  return JSON.stringify([tool.assistantOutputId ?? null, tool.id]);
}

type PersistedToolOverlay = {
  tool: CreatableToolGroup["tools"][number];
  timestamp?: number;
};

function collectPersistedTools(
  items: readonly CreatableHistoryItem[],
): ReadonlyMap<string, readonly PersistedToolOverlay[]> {
  const toolsById = new Map<string, PersistedToolOverlay[]>();
  for (const item of items) {
    if (item.type !== "tool_group") continue;
    for (const tool of item.tools) {
      const key = toolIdentity(tool);
      const bucket = toolsById.get(key);
      const overlay: PersistedToolOverlay = { tool, timestamp: item.timestamp };
      if (bucket) bucket.push(overlay);
      else toolsById.set(key, [overlay]);
    }
  }
  return toolsById;
}

function collectCanonicalToolCounts(
  items: readonly CreatableHistoryItem[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.type !== "tool_group") continue;
    for (const tool of item.tools) {
      const key = toolIdentity(tool);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function collectCanonicalToolIds(
  items: readonly CreatableHistoryItem[],
): ReadonlySet<string> {
  return new Set(collectCanonicalToolCounts(items).keys());
}

function alignCanonicalWindow(
  persistedItems: readonly CreatableHistoryItem[],
  fullDerivedItems: readonly CreatableHistoryItem[],
  windowStartIndex: number,
): {
  anchors: ReadonlyMap<number, number>;
  outOfWindowPersistedIndices: ReadonlySet<number>;
} {
  const anchors = new Map<number, number>();
  const outOfWindowPersistedIndices = new Set<number>();
  const fullAnchors = alignCanonicalItems(persistedItems, fullDerivedItems);
  for (const [derivedIndex, persistedIndex] of fullAnchors) {
    if (derivedIndex < windowStartIndex) {
      outOfWindowPersistedIndices.add(persistedIndex);
    } else {
      anchors.set(derivedIndex - windowStartIndex, persistedIndex);
    }
  }
  return { anchors, outOfWindowPersistedIndices };
}

function mergeCanonicalToolCall(
  canonical: CreatableToolGroup["tools"][number],
  persisted: CreatableToolGroup["tools"][number] | undefined,
): CreatableToolGroup["tools"][number] {
  if (!persisted) return canonical;
  const settledCanonical =
    canonical.status === ToolCallStatus.Success
    || canonical.status === ToolCallStatus.Error
    || canonical.status === ToolCallStatus.Cancelled;
  const merged: CreatableToolGroup["tools"][number] = {
    ...persisted,
    ...canonical,
    startTime: persisted.startTime ?? canonical.startTime,
    ...(persisted.endTime !== undefined ? { endTime: persisted.endTime } : {}),
  };
  if (settledCanonical) {
    if (canonical.status === ToolCallStatus.Success) {
      delete merged.error;
    } else {
      delete merged.output;
    }
  }
  return merged;
}

function buildCanonicalItems(
  persistedItems: readonly CreatableHistoryItem[],
  derivedItems: readonly CreatableHistoryItem[],
  anchors: ReadonlyMap<number, number>,
  persistedTools: ReadonlyMap<string, readonly PersistedToolOverlay[]>,
): CreatableHistoryItem[] {
  const consumedPersistedTools = new Set<CreatableToolGroup["tools"][number]>();
  const anchoredOverlays = new Map<number, ReadonlyArray<PersistedToolOverlay | undefined>>();

  for (const [derivedIndex, persistedIndex] of anchors) {
    const derived = derivedItems[derivedIndex];
    const persisted = persistedItems[persistedIndex];
    if (derived?.type !== "tool_group" || persisted?.type !== "tool_group") continue;
    const matched = derived.tools.map((tool): PersistedToolOverlay | undefined => {
      const key = toolIdentity(tool);
      const saved = persisted.tools.find(
        (candidate) => !consumedPersistedTools.has(candidate) && toolIdentity(candidate) === key,
      );
      if (!saved) return undefined;
      consumedPersistedTools.add(saved);
      return { tool: saved, timestamp: persisted.timestamp };
    });
    anchoredOverlays.set(derivedIndex, matched);
  }

  return derivedItems.map((item, index): CreatableHistoryItem => {
    if (item.type !== "tool_group") {
      if (item.outputId !== undefined) return item;
      const persistedIndex = anchors.get(index);
      const persisted = persistedIndex === undefined ? undefined : persistedItems[persistedIndex];
      return persisted ? overlayCanonicalTextItem(item, persisted) : item;
    }
    const anchored = anchoredOverlays.get(index);
    const overlays = item.tools.map((tool, toolIndex): PersistedToolOverlay | undefined => {
      const direct = anchored?.[toolIndex];
      if (direct !== undefined) return direct;
      const fallback = persistedTools.get(toolIdentity(tool))?.find(
        (candidate) => !consumedPersistedTools.has(candidate.tool),
      );
      if (fallback !== undefined) consumedPersistedTools.add(fallback.tool);
      return fallback;
    });
    const tools = item.tools.map((tool, toolIndex) => mergeCanonicalToolCall(tool, overlays[toolIndex]?.tool));
    const timestamp = overlays
      .map((overlay) => overlay?.timestamp)
      .find((candidate) => candidate !== undefined) ?? item.timestamp;
    return { ...item, tools, ...(timestamp === undefined ? {} : { timestamp }) };
  });
}

function invertAnchors(
  anchors: ReadonlyMap<number, number>,
): ReadonlyMap<number, number> {
  const persistedIndexToDerived = new Map<number, number>();
  for (const [derivedIndex, persistedIndex] of anchors) {
    persistedIndexToDerived.set(persistedIndex, derivedIndex);
  }
  return persistedIndexToDerived;
}

function nextDerivedAnchors(
  persistedLength: number,
  persistedIndexToDerived: ReadonlyMap<number, number>,
): readonly (number | undefined)[] {
  const nextAnchors: Array<number | undefined> = new Array(persistedLength);
  let nextDerivedIndex: number | undefined;
  for (let index = persistedLength - 1; index >= 0; index -= 1) {
    const anchored = persistedIndexToDerived.get(index);
    if (anchored === undefined) nextAnchors[index] = nextDerivedIndex;
    else nextDerivedIndex = anchored;
  }
  return nextAnchors;
}

function markUiOnlyItem(
  item: CreatableHistoryItem,
  canonicalToolIds: ReadonlySet<string>,
  allowOrdinaryText: boolean,
): CreatableHistoryItem | undefined {
  if (item.type === "tool_group") {
    const tools = item.tools.filter((tool) => !canonicalToolIds.has(toolIdentity(tool)));
    return tools.length > 0 ? { ...item, tools, isSessionUiOnly: true } : undefined;
  }
  const isOrdinaryText = item.type === "assistant"
    || item.type === "thinking"
    || (item.type === "user" && !item.text.trimStart().startsWith("/"));
  return isOrdinaryText && !allowOrdinaryText && item.isSessionUiOnly !== true && item.outputId === undefined
    ? undefined
    : { ...item, isSessionUiOnly: true };
}

function itemBelongsToOutput(
  item: CreatableHistoryItem,
  outputId: string,
): boolean {
  if (item.type === "tool_group") {
    return item.tools.some((tool) => tool.assistantOutputId === outputId);
  }
  return item.outputId === outputId;
}

function collectUiOnlyInsertions(
  persistedItems: readonly CreatableHistoryItem[],
  anchors: ReadonlyMap<number, number>,
  excludedIndices: ReadonlySet<number>,
  canonicalItems: readonly CreatableHistoryItem[],
  canonicalToolIds: ReadonlySet<string>,
  committedOutputs: ReadonlySet<string>,
  allowOrdinaryText: boolean,
): ReadonlyMap<number, readonly CreatableHistoryItem[]> {
  const persistedToDerived = invertAnchors(anchors);
  const nextAnchors = nextDerivedAnchors(persistedItems.length, persistedToDerived);
  const lastAnchorIndex = Math.max(-1, ...persistedToDerived.keys());
  const insertions = new Map<number, CreatableHistoryItem[]>();
  let previousDerivedIndex: number | undefined;

  for (let index = 0; index < persistedItems.length; index += 1) {
    const anchoredDerivedIndex = persistedToDerived.get(index);
    if (anchoredDerivedIndex !== undefined) {
      previousDerivedIndex = anchoredDerivedIndex;
      continue;
    }
    const item = persistedItems[index];
    if (!item || excludedIndices.has(index)) continue;
    if (item.type !== "tool_group" && item.outputId !== undefined && committedOutputs.has(item.outputId)) continue;
    const nextDerivedIndex = nextAnchors[index];
    if (isLegacyToolSummary(item, canonicalItems, previousDerivedIndex, nextDerivedIndex)) continue;
    const uiOnly = markUiOnlyItem(item, canonicalToolIds, allowOrdinaryText);
    if (!uiOnly) continue;
    let boundary = anchors.size === 0 || index > lastAnchorIndex
      ? canonicalItems.length
      : previousDerivedIndex === undefined
        ? nextDerivedIndex ?? 0
        : previousDerivedIndex + 1;
    // An interrupted response has no canonical assistant anchor. Retain its
    // proven input boundary instead of letting the preceding response pull it
    // ahead of its own query. Legacy items retain their existing placement.
    const sourceIndex = item.afterInputId === undefined ? -1
      : canonicalItems.findIndex(candidate => candidate.type === 'user' && candidate.inputId === item.afterInputId);
    let lowerBound = previousDerivedIndex === undefined ? 0 : previousDerivedIndex + 1;
    let upperBound = nextDerivedIndex ?? canonicalItems.length;
    if (sourceIndex >= 0) {
      const nextInput = canonicalItems.findIndex((candidate, position) => position > sourceIndex && candidate.type === 'user');
      const turnStart = sourceIndex + 1;
      const turnEnd = nextInput < 0 ? canonicalItems.length : nextInput;
      boundary = Math.min(Math.max(boundary, turnStart), turnEnd);
      lowerBound = previousDerivedIndex !== undefined && previousDerivedIndex >= turnStart && previousDerivedIndex < turnEnd
        ? previousDerivedIndex + 1
        : turnStart;
      upperBound = nextDerivedIndex !== undefined && nextDerivedIndex >= turnStart && nextDerivedIndex <= turnEnd
        ? nextDerivedIndex
        : turnEnd;
    }
    if (item.type !== "tool_group" && item.afterOutputId !== undefined) {
      let lastOutputIndex = -1;
      for (let pos = lowerBound; pos < upperBound; pos += 1) {
        if (itemBelongsToOutput(canonicalItems[pos]!, item.afterOutputId)) lastOutputIndex = pos;
      }
      if (lastOutputIndex >= 0) {
        lowerBound = Math.max(lowerBound, lastOutputIndex + 1);
        boundary = Math.max(boundary, lowerBound);
      }
    }
    let anchoredBeforeOutput = false;
    if (item.type !== "tool_group" && item.beforeOutputId !== undefined) {
      let firstOutputIndex = -1;
      for (let pos = lowerBound; pos < upperBound; pos += 1) {
        if (itemBelongsToOutput(canonicalItems[pos]!, item.beforeOutputId)) {
          firstOutputIndex = pos;
          break;
        }
      }
      if (firstOutputIndex >= 0) {
        upperBound = Math.min(upperBound, firstOutputIndex);
        boundary = Math.min(boundary, firstOutputIndex);
        anchoredBeforeOutput = true;
      }
    }
    if (!anchoredBeforeOutput && sourceIndex >= 0 && item.timestamp !== undefined) {
      const scanEnd = Math.min(boundary, upperBound);
      for (let pos = lowerBound; pos < scanEnd; pos += 1) {
        const candidateTime = canonicalItems[pos]?.timestamp;
        if (candidateTime !== undefined && item.timestamp < candidateTime) {
          boundary = pos;
          break;
        }
      }
    }
    const boundaryItems = insertions.get(boundary) ?? [];
    boundaryItems.push(uiOnly);
    insertions.set(boundary, boundaryItems);
  }
  return insertions;
}

function mergeAtCanonicalBoundaries(
  canonicalItems: readonly CreatableHistoryItem[],
  insertions: ReadonlyMap<number, readonly CreatableHistoryItem[]>,
): CreatableHistoryItem[] {
  const merged: CreatableHistoryItem[] = [];
  for (let boundary = 0; boundary <= canonicalItems.length; boundary += 1) {
    merged.push(...(insertions.get(boundary) ?? []));
    const canonical = canonicalItems[boundary];
    if (canonical) merged.push(canonical);
  }
  return merged;
}

function enrichCanonicalUiHistory(
  persistedItems: readonly CreatableHistoryItem[],
  derivedItems: readonly CreatableHistoryItem[],
  fullDerivedItems: readonly CreatableHistoryItem[],
  windowStartIndex: number,
  committedOutputs: ReadonlySet<string>,
  allowOrdinaryText: boolean,
): CreatableHistoryItem[] {
  const alignment = alignCanonicalWindow(persistedItems, fullDerivedItems, windowStartIndex);
  const canonicalItems = buildCanonicalItems(
    persistedItems,
    derivedItems,
    alignment.anchors,
    collectPersistedTools(persistedItems),
  );
  const insertions = collectUiOnlyInsertions(
    persistedItems,
    alignment.anchors,
    alignment.outOfWindowPersistedIndices,
    canonicalItems,
    collectCanonicalToolIds(fullDerivedItems),
    committedOutputs,
    allowOrdinaryText,
  );
  return mergeAtCanonicalBoundaries(canonicalItems, insertions);
}

export function restoreHistoryItemsFromSession(
  input: RestoreHistoryItemsFromSessionInput,
): CreatableHistoryItem[] {
  const inMessagesOutputs = new Set(input.messages.flatMap(message => message.outputId ? [message.outputId] : []));
  const committedOutputs = new Set<string>(input.committedOutputIds ?? []);
  for (const outputId of inMessagesOutputs) committedOutputs.add(outputId);
  const taskMessages = input.structuredTaskResults ? input.messages
    .filter(message => message.inputId !== undefined)
    .map(message => ({ message, reports: readTaskResultReports(message) }))
    .filter(({ reports }) => reports.length > 0) : [];
  const persistedHistory = normalizePersistedUiHistory(input.uiHistory?.filter(item =>
    // Drop committed drafts whose canonical message is outside this page;
    // retain in-page committed drafts through alignment so surrounding notices
    // keep their positional anchors, then retire them in collectUiOnlyInsertions.
    (item.type === 'tool_group' || !item.outputId || !committedOutputs.has(item.outputId) || inMessagesOutputs.has(item.outputId))
    // Body equality is not provenance. Only an identified mirror of this exact
    // task message can retire its old presentation; ambiguous notices survive.
    && (item.type !== 'event' && item.type !== 'info' || !taskMessages.some(({ message, reports }) =>
      item.inputId !== undefined && (message.inputId === item.inputId || message.inputIds?.includes(item.inputId))
      && (item.sourceTurnId === undefined || message.turnId === item.sourceTurnId)
      && (item.text === extractTextContent(message.content) || reports.some(report => item.text === report.summary))))));
  const hasPersistedUiHistory = Boolean(persistedHistory?.some(item =>
    item.type === 'tool_group' || !item.outputId || !committedOutputs.has(item.outputId)));
  const fullDerivedItems = extractHistorySeedsFromMessages(input.messages, input.structuredTaskResults, input.historyBoundaries)
    .filter((seed) => !hasPersistedUiHistory || seed.type !== "task_completed")
    .map(seedToHistoryItem);
  const derivedItems = input.historyScope === 'all' ? fullDerivedItems : trimHistoryWindow(fullDerivedItems);
  const canonicalToolCounts = collectCanonicalToolCounts(fullDerivedItems);
  if (!persistedHistory || persistedHistory.length === 0) {
    return dedupeToolGroups(derivedItems, canonicalToolCounts);
  }

  const inputAliases = new Map(input.messages.flatMap(message => message.inputId
    ? (message.inputIds ?? []).map(inputId => [inputId, message.inputId!] as const) : []));
  const canonicalToolIds = collectCanonicalToolIds(fullDerivedItems);
  const persistedItems = dedupeToolGroups(persistedHistory
    .map(persistedUiHistoryItemToCreatableHistoryItem)
    .filter((item): item is CreatableHistoryItem => Boolean(item))
    // A saved group can straddle the message page. Anchor its known calls
    // individually so matching one cannot discard the older, UI-only calls.
    .flatMap((item): CreatableHistoryItem[] => item.type === 'tool_group'
      && item.tools.some(tool => canonicalToolIds.has(toolIdentity(tool)))
      && item.tools.some(tool => !canonicalToolIds.has(toolIdentity(tool)))
      ? item.tools.map(tool => ({ ...item, tools: [tool] })) : [item])
    .map(item => item.afterInputId && inputAliases.has(item.afterInputId)
      ? { ...item, afterInputId: inputAliases.get(item.afterInputId) } : item), canonicalToolCounts);

  const firstWindowItem = derivedItems[0];
  const windowStartIndex = firstWindowItem === undefined
    ? fullDerivedItems.length
    : fullDerivedItems.indexOf(firstWindowItem);
  return dedupeToolGroups(enrichCanonicalUiHistory(
    persistedItems,
    derivedItems,
    fullDerivedItems,
    windowStartIndex,
    committedOutputs,
    input.messages.length === 0,
  ), canonicalToolCounts);
}
