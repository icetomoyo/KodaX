import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { HistoryItem } from "../types.js";
import type { ScrollBoxHandle } from "../../tui/components/ScrollBox.js";
import type { TranscriptDisplayState } from "./transcript-state.js";
import { SYMBOLS } from "../themes/symbols.js";
import { stripAnsi } from "./strip-ansi.js";
import { getVisualWidth, truncateByVisualWidth } from "./textUtils.js";
import {
  buildHistoryItemTranscriptSections,
  type TranscriptRenderModel,
  flattenTranscriptSections,
  getVisibleTranscriptRows,
  resolveScrollOffsetForTranscriptItem,
} from "./transcript-layout.js";

export interface StickyQueryHeader {
  itemId: string;
  startRow: number;
  label: string;
}

export interface ResolveStickyQueryHeaderOptions {
  items: readonly HistoryItem[];
  renderModel?: TranscriptRenderModel;
  scrollHeight: number;
  scrollOffset: number;
  baseViewportHeight: number;
  width: number;
}

const MIN_STICKY_QUERY_VIEWPORT_ROWS = 3;

/**
 * Resolve the user query that should stay pinned at the top of the fullscreen
 * transcript viewport while its turn scrolls past the top edge.
 *
 * Visibility is computed against `baseViewportHeight` (without the sticky row)
 * and only triggers when `startRow < baseViewportTop`, so toggling the 1-row
 * header never oscillates at the boundary or duplicates the query in view.
 */
export function resolveStickyQueryHeader(
  options: ResolveStickyQueryHeaderOptions,
): StickyQueryHeader | undefined {
  const {
    items,
    renderModel,
    scrollHeight,
    scrollOffset,
    baseViewportHeight,
    width,
  } = options;

  if (!renderModel || baseViewportHeight < MIN_STICKY_QUERY_VIEWPORT_ROWS || scrollHeight <= baseViewportHeight) {
    return undefined;
  }

  const maxOffset = Math.max(0, scrollHeight - baseViewportHeight);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const baseViewportTop = Math.max(0, scrollHeight - clampedOffset - baseViewportHeight);
  if (baseViewportTop <= 0) {
    return undefined;
  }

  type UserHistoryItem = Extract<HistoryItem, { type: "user" }>;
  const userItemsById = new Map<string, UserHistoryItem>();
  for (const item of items) {
    if (item.type === "user") {
      userItemsById.set(item.id, item);
    }
  }
  if (userItemsById.size === 0) {
    return undefined;
  }

  let activeUser: { item: UserHistoryItem; startRow: number } | undefined;
  let rowCursor = 0;
  for (const section of renderModel.sections) {
    if (rowCursor > baseViewportTop) {
      break;
    }
    const userItem = userItemsById.get(section.key);
    if (userItem) {
      activeUser = { item: userItem, startRow: rowCursor };
    }
    rowCursor += section.rows.length;
  }

  if (!activeUser || activeUser.startRow >= baseViewportTop) {
    return undefined;
  }

  const normalized = stripAnsi(activeUser.item.text).replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }

  const rawLabel = `${SYMBOLS.selected} ${normalized}`;
  const availableWidth = Math.max(1, Math.floor(width) - 2);
  const label = getVisualWidth(rawLabel) <= availableWidth
    ? rawLabel
    : truncateByVisualWidth(rawLabel, availableWidth, true);

  return {
    itemId: activeUser.item.id,
    startRow: activeUser.startRow,
    label,
  };
}

/** Finds the previous or next user query item id relative to the current transcript item. */
export function resolveAdjacentUserQueryItemId(
  items: readonly HistoryItem[],
  currentItemId: string | undefined,
  direction: "prev" | "next",
): string | undefined {
  const userIds = items
    .filter((item): item is Extract<HistoryItem, { type: "user" }> => item.type === "user")
    .map((item) => item.id);
  if (userIds.length === 0) return undefined;
  if (!currentItemId) return direction === "prev" ? userIds.at(-1) : userIds[0];
  const currentIndex = items.findIndex((item) => item.id === currentItemId);
  if (currentIndex < 0) return direction === "prev" ? userIds.at(-1) : userIds[0];
  if (direction === "prev") {
    for (let i = currentIndex - 1; i >= 0; i -= 1) {
      if (items[i]?.type === "user") return items[i]!.id;
    }
    return userIds[0];
  }
  for (let i = currentIndex + 1; i < items.length; i += 1) {
    if (items[i]?.type === "user") return items[i]!.id;
  }
  return userIds.at(-1);
}

/**
 * Finds the start row of the previous or next user query relative to the current
 * viewport top. Stepping backward when a sticky user query is pinned lands directly
 * on that sticky query (keyboard equivalent of clicking the sticky header).
 */
export function resolveAdjacentUserQueryStartRow(options: {
  items: readonly HistoryItem[];
  renderModel?: TranscriptRenderModel;
  scrollHeight: number;
  scrollOffset: number;
  baseViewportHeight: number;
  direction: "prev" | "next";
}): number | undefined {
  const { items, renderModel, scrollHeight, scrollOffset, baseViewportHeight, direction } = options;
  if (!renderModel || baseViewportHeight <= 0 || scrollHeight <= baseViewportHeight) return undefined;
  const userIds = new Set(items.filter((item) => item.type === "user").map((item) => item.id));
  if (userIds.size === 0) return undefined;

  const maxOffset = Math.max(0, scrollHeight - baseViewportHeight);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const baseViewportTop = Math.max(0, scrollHeight - clampedOffset - baseViewportHeight);

  const userStartRows: number[] = [];
  let rowCursor = 0;
  for (const section of renderModel.sections) {
    if (userIds.has(section.key)) userStartRows.push(rowCursor);
    rowCursor += section.rows.length;
  }
  if (userStartRows.length === 0) return undefined;

  if (direction === "prev") {
    for (let i = userStartRows.length - 1; i >= 0; i -= 1) {
      if (userStartRows[i]! < baseViewportTop) return userStartRows[i];
    }
    return userStartRows[0];
  }
  for (const row of userStartRows) {
    if (row > baseViewportTop) return row;
  }
  return undefined;
}

export interface TranscriptChromeModel {
  stickyHeader?: {
    visible: boolean;
    label: string;
    itemId?: string;
    startRow?: number;
  };
  jumpToLatest?: {
    visible: boolean;
    label: string;
    hint?: string;
  };
}

export interface TranscriptChromeOptions {
  state: TranscriptDisplayState;
  ownsViewport: boolean;
  isAwaitingUserInteraction: boolean;
  isHistorySearchActive: boolean;
  isTranscriptMode: boolean;
  historySearchQuery: string;
  stickyQuery?: StickyQueryHeader;
}

/** The pill below a detached transcript says how much arrived since it left the bottom. */
export function backToLiveLabel(newRows = 0): string {
  return newRows > 0 ? `Back to live · ${newRows} new line${newRows === 1 ? "" : "s"}` : "Back to live";
}

export function buildTranscriptChromeModel(
  options: TranscriptChromeOptions,
): TranscriptChromeModel {
  const {
    state,
    ownsViewport,
    isHistorySearchActive,
    isTranscriptMode,
    historySearchQuery,
    stickyQuery,
  } = options;

  let stickyHeader: TranscriptChromeModel["stickyHeader"];
  if (state.supportsStickyPrompt && state.stickyPromptVisible) {
    if (isHistorySearchActive) {
      const query = historySearchQuery.trim();
      stickyHeader = {
        visible: true,
        label: query
          ? `Searching transcript for "${query}"`
          : "Searching transcript",
      };
    } else if (isTranscriptMode) {
      stickyHeader = {
        visible: true,
        label: "Transcript Mode",
      };
    }
  }
  if (!stickyHeader && ownsViewport && state.supportsStickyPrompt && !isHistorySearchActive && !isTranscriptMode && stickyQuery) {
    stickyHeader = {
      visible: true,
      label: stickyQuery.label,
      itemId: stickyQuery.itemId,
      startRow: stickyQuery.startRow,
    };
  }

  let jumpToLatest: TranscriptChromeModel["jumpToLatest"];
  if (ownsViewport && state.supportsViewportChrome) {
    if (isTranscriptMode && state.pendingLiveUpdates > 0) {
      jumpToLatest = {
        visible: true,
        label: state.pendingLiveUpdates === 1
          ? "1 new update"
          : `${state.pendingLiveUpdates} new updates`,
        hint: "Ctrl+O",
      };
    } else if (!isTranscriptMode && state.jumpToLatestAvailable) {
      jumpToLatest = {
        visible: true,
        label: backToLiveLabel(),
        hint: "Ctrl+End",
      };
    }
  }

  return {
    stickyHeader,
    jumpToLatest,
  };
}

export function resolveTranscriptPageSize(messageRows: number): number {
  return Math.max(1, messageRows - 2);
}

export function resolveTranscriptWheelStep(pageSize: number): number {
  return Math.max(3, Math.floor(pageSize / 4));
}

export function incrementTranscriptScrollOffset(
  currentOffset: number,
  delta: number,
): number {
  return Math.max(0, currentOffset + delta);
}

export function clampTranscriptScrollOffset(
  currentOffset: number,
  scrollHeight: number,
  viewportHeight: number,
): number {
  const maxScrollOffset = Math.max(0, scrollHeight - viewportHeight);
  return Math.min(Math.max(0, currentOffset), maxScrollOffset);
}

export interface TranscriptViewportScrollController {
  scrollRef: MutableRefObject<ScrollBoxHandle | null>;
  scrollOffset: number;
  sticky: boolean;
  setScrollOffset: Dispatch<SetStateAction<number>>;
  setSticky: Dispatch<SetStateAction<boolean>>;
  handleScrollTopChange: (nextScrollTop: number) => void;
  handleStickyChange: (sticky: boolean) => void;
  scrollTo: (nextScrollOffset: number) => void;
  scrollBy: (delta: number) => void;
  scrollToBottom: () => void;
}

export function useTranscriptViewportScrollController(
): TranscriptViewportScrollController {
  const scrollRef = useRef<ScrollBoxHandle | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [sticky, setSticky] = useState(true);

  const handleScrollTopChange = useCallback((nextScrollTop: number) => {
    setScrollOffset(Math.max(0, nextScrollTop));
  }, []);

  const handleStickyChange = useCallback((nextSticky: boolean) => {
    setSticky(nextSticky);
  }, []);

  const scrollTo = useCallback((nextScrollOffset: number) => {
    if (scrollRef.current) {
      scrollRef.current.scrollTo(nextScrollOffset);
      return;
    }

    setScrollOffset(Math.max(0, nextScrollOffset));
    setSticky(nextScrollOffset === 0);
  }, []);

  const scrollBy = useCallback((delta: number) => {
    if (scrollRef.current) {
      scrollRef.current.scrollBy(delta);
      return;
    }

    setScrollOffset((prev) => incrementTranscriptScrollOffset(prev, delta));
    setSticky(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollToBottom();
      return;
    }

    setScrollOffset(0);
    setSticky(true);
  }, []);

  return {
    scrollRef,
    scrollOffset,
    sticky,
    setScrollOffset,
    setSticky,
    handleScrollTopChange,
    handleStickyChange,
    scrollTo,
    scrollBy,
    scrollToBottom,
  };
}

export interface TranscriptSelectionOffsetOptions {
  items: HistoryItem[];
  renderModel?: TranscriptRenderModel;
  terminalWidth: number;
  transcriptMaxLines: number;
  viewportRows: number | undefined;
  itemId: string | undefined;
  expandedItemKeys?: ReadonlySet<string>;
  showDetailedTools?: boolean;
}

export interface TranscriptItemVisibilityOptions {
  items: HistoryItem[];
  renderModel?: TranscriptRenderModel;
  terminalWidth: number;
  transcriptMaxLines: number;
  viewportRows: number | undefined;
  itemId: string | undefined;
  visibleRows: readonly { key: string }[];
  expandedItemKeys?: ReadonlySet<string>;
  showDetailedTools?: boolean;
}

export function isTranscriptItemVisible(
  options: TranscriptItemVisibilityOptions,
): boolean {
  const {
    items,
    renderModel,
    terminalWidth,
    transcriptMaxLines,
    viewportRows,
    itemId,
    visibleRows,
    expandedItemKeys,
    showDetailedTools = false,
  } = options;

  if (!itemId || visibleRows.length === 0) {
    return false;
  }

  const sections = renderModel?.sections ?? buildHistoryItemTranscriptSections(
    items,
    terminalWidth,
    transcriptMaxLines,
    showDetailedTools,
    expandedItemKeys,
  );
  const targetSection = sections.find((section) => section.key === itemId || section.itemIds?.includes(itemId));
  if (!targetSection || targetSection.rows.length === 0) {
    return false;
  }

  const targetRows = targetSection.itemIds
    ? targetSection.rows.filter(row => row.itemIds?.includes(itemId))
    : targetSection.rows;
  if (targetRows.length === 0) return false;
  const visibleKeys = new Set(visibleRows.map((row) => row.key));
  const normalizedViewportRows = Math.max(0, viewportRows ?? 0);
  if (normalizedViewportRows > 0 && targetRows.length <= normalizedViewportRows) {
    return targetRows.every((row) => visibleKeys.has(row.key));
  }

  return visibleKeys.has(targetRows[0]?.key ?? "");
}

export function resolveTranscriptSelectionOffset(
  options: TranscriptSelectionOffsetOptions,
): number {
  const {
    items,
    renderModel,
    terminalWidth,
    transcriptMaxLines,
    viewportRows,
    itemId,
    expandedItemKeys,
    showDetailedTools = false,
  } = options;

  const sections = renderModel?.sections ?? buildHistoryItemTranscriptSections(
    items,
    terminalWidth,
    transcriptMaxLines,
    showDetailedTools,
    expandedItemKeys,
  );

  return resolveScrollOffsetForTranscriptItem(
    sections,
    itemId,
    viewportRows,
  );
}

export interface TranscriptSearchAnchorOptions {
  items: HistoryItem[];
  renderModel?: TranscriptRenderModel;
  selectedItemId?: string;
  terminalWidth?: number;
  transcriptMaxLines?: number;
  viewportRows?: number;
  scrollOffset?: number;
  expandedItemKeys?: ReadonlySet<string>;
  showDetailedTools?: boolean;
  preferViewportAnchor?: boolean;
}

export function resolveTranscriptSearchAnchorItemId(
  options: TranscriptSearchAnchorOptions,
): string | undefined {
  const {
    items,
    renderModel,
    selectedItemId,
    terminalWidth = 80,
    transcriptMaxLines = 1000,
    viewportRows,
    scrollOffset = 0,
    expandedItemKeys,
    showDetailedTools = false,
    preferViewportAnchor = false,
  } = options;

  if (selectedItemId && items.some((item) => item.id === selectedItemId)) {
    return selectedItemId;
  }

  if (preferViewportAnchor && scrollOffset > 0 && viewportRows && viewportRows > 0) {
    const sections = renderModel?.sections ?? buildHistoryItemTranscriptSections(
      items,
      terminalWidth,
      transcriptMaxLines,
      showDetailedTools,
      expandedItemKeys,
    );
    const rows = renderModel?.rows ?? flattenTranscriptSections(sections);
    const visibleRows = getVisibleTranscriptRows(
      rows,
      viewportRows,
      scrollOffset,
    );
    const firstVisibleRowKey = visibleRows[0]?.key;
    const firstVisibleSection = firstVisibleRowKey
      ? sections.find((section) => section.rows.some((row) => row.key === firstVisibleRowKey))
      : undefined;
    if (firstVisibleSection?.key) {
      return firstVisibleSection.key;
    }
  }

  return items[items.length - 1]?.id;
}
