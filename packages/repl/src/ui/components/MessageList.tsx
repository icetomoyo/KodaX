/**
 * MessageList
 *
 * Renders the transcript as rows built by transcript-layout.
 */

import React, { useEffect, useMemo, memo } from "react";
import type { KodaXAgentMode } from "@kodax-ai/coding";
import { Box, Static, Text, useStdout } from "../tui.js";
import { SYMBOLS, useTheme } from "../themes/index.js";
import { Spinner } from "./LoadingIndicator.js";
import type { Theme } from "../types.js";
import type { ScrollBoxWindow } from "../../tui/components/ScrollBox.js";
import { LINK_END, link } from "../../tui/substrate/ink/osc.js";
import type { HistoryItem, ToolCall } from "../types.js";
import type { IterationRecord } from "../contexts/StreamingContext.js";
import {
  buildTranscriptRenderModel,
  resolveTranscriptColor,
  resolveVisibleTranscriptRows,
  type TranscriptRenderModel,
  type TranscriptSection,
  type TranscriptRow,
} from "../utils/transcript-layout.js";
import {
  rowDecorationSignature,
  segmentSpansForSelection,
  type TranscriptSpan,
  type TranscriptSpanStyle,
} from "../utils/transcript-spans.js";
import type { TranscriptRowSelectionRange } from "../../tui/core/selection.js";

// === Types ===

export interface MessageListProps {
  /** History item list */
  items: HistoryItem[];
  /** Whether loading */
  isLoading?: boolean;
  /** Maximum display lines before truncation */
  maxLines?: number;
  /** Whether thinking output is currently being shown. */
  isThinking?: boolean;
  /** Character count for the current thinking output. */
  thinkingCharCount?: number;
  /** Thinking content shown during streaming. */
  thinkingContent?: string;
  /** Current streaming response text shown in real time. */
  streamingResponse?: string;
  /** Name of the tool currently being executed. */
  currentTool?: string;
  /** Tool calls in the active response, including completed items from the current live batch. */
  activeToolCalls?: ToolCall[];
  /** Character count for the current tool input preview. */
  toolInputCharCount?: number;
  /** Tool input content preview for display */
  toolInputContent?: string;
  /** Completed iteration history for the active response. */
  iterationHistory?: IterationRecord[];
  /** Sequence number for the active iteration. */
  currentIteration?: number;
  /** Whether context compaction is in progress */
  isCompacting?: boolean;
  /** Managed-task agent mode shown in live transcript state */
  agentMode?: KodaXAgentMode;
  /** Managed-task phase shown in live transcript state */
  managedPhase?: "starting" | "routing" | "preflight" | "round" | "worker" | "upgrade" | "verifying" | "completed";
  /** Managed-task harness profile shown in live transcript state */
  managedHarnessProfile?: string;
  /** Managed-task active worker title shown in live transcript state */
  managedWorkerTitle?: string;
  /** Managed-task current round */
  managedRound?: number;
  /** Managed-task maximum rounds */
  managedMaxRounds?: number;
  /** Managed-task global work budget */
  managedGlobalWorkBudget?: number;
  /** Managed-task current work usage */
  managedBudgetUsage?: number;
  /** Whether the run is waiting on budget approval */
  managedBudgetApprovalRequired?: boolean;
  /** Last known live activity label used when the stream is between deltas */
  lastLiveActivityLabel?: string;
  /** Stable text rows for live status surfaces outside transcript history */
  liveStatusLines?: readonly string[];
  /** Visible viewport rows for transcript slicing */
  viewportRows?: number;
  /** Optional width override for deterministic transcript layout */
  viewportWidth?: number;
  /** Scroll offset from the bottom of the transcript, in rendered rows */
  scrollOffset?: number;
  /** Whether spinner glyphs should animate in rendered rows */
  animateSpinners?: boolean;
  /** Whether to render the transcript as a windowed viewport owned by the app */
  windowed?: boolean;
  /** Whether thinking content should render in verbose form */
  showFullThinking?: boolean;
  /** Whether tool details should render in verbose form */
  showDetailedTools?: boolean;
  /** Whether transcript-only "show all" should disable compact truncation */
  showAllContent?: boolean;
  /** Whether prompt/live progress helper rows should render inside the transcript */
  showLiveProgressRows?: boolean;
  /** Optional selected transcript item id for browse mode affordances */
  selectedItemId?: string;
  /** Items whose rows flash on the band for one frame. */
  flashItemIds?: ReadonlySet<string>;
  /** Optional expanded transcript item ids */
  expandedItemKeys?: ReadonlySet<string>;
  /** Optional transcript metrics callback for owned scroll controllers */
  onMetricsChange?: (metrics: {
    scrollHeight: number;
    viewportHeight: number;
  }) => void;
  /** Optional callback with the currently visible rows */
  onVisibleRowsChange?: (snapshot: {
    rows: TranscriptRow[];
    allRows: TranscriptRow[];
  }) => void;
  /** Optional renderer-owned transcript window */
  rendererWindow?: Pick<
    ScrollBoxWindow,
    "start" | "end" | "scrollHeight" | "viewportHeight" | "scrollTop" | "viewportTop" | "pendingDelta" | "sticky"
  >;
  /** Optional text selection ranges for app-owned transcript selection */
  selectedTextRanges?: ReadonlyMap<string, TranscriptRowSelectionRange>;
  /** Optional prebuilt transcript render model for owned fullscreen paths */
  transcriptModel?: TranscriptRenderModel;
  /** Optional precomputed visible transcript rows */
  visibleRowsOverride?: TranscriptRow[];
}

/**
 * FEATURE_172 P1.3 (v0.7.41) — custom React.memo comparator for transcript rows.
 *
 * The default `Object.is` comparator on `memo()` is useless here: `row` is a
 * fresh object every time `buildTranscriptRenderModel` runs (i.e. every
 * streaming flush), so every row re-renders even when its visual content is
 * unchanged.
 *
 * This comparator compares the row by its visible fields (the only ones the
 * renderer reads). When 200 items × ~5 rows = 1000 rows are on screen and only
 * the active round's ~5 rows change per flush, we skip ~995 row renders per
 * flush — the React-layer counterpart to the P1.1 data-layer cache.
 *
 * `selectionRange` is compared structurally (start/end) since `Map.get()`
 * returns a fresh range object when selection changes.
 *
 * Exported for unit testing; the rest of the renderer is internal.
 */
export interface TranscriptRowRendererProps {
  row: TranscriptRow;
  theme: Theme;
  animateSpinners?: boolean;
  selectedItem?: boolean;
  /** The selected item's first row, which carries the `❯` marker. */
  selectedLead?: boolean;
  /** A one-frame band that says this row just changed. */
  flash?: boolean;
  selectionRange?: TranscriptRowSelectionRange;
}

export function areTranscriptRowPropsEqual(
  prev: TranscriptRowRendererProps,
  next: TranscriptRowRendererProps,
): boolean {
  if (prev.theme !== next.theme) return false;
  if ((prev.animateSpinners ?? true) !== (next.animateSpinners ?? true)) return false;
  if ((prev.selectedItem ?? false) !== (next.selectedItem ?? false)) return false;
  if ((prev.selectedLead ?? false) !== (next.selectedLead ?? false)) return false;
  if ((prev.flash ?? false) !== (next.flash ?? false)) return false;

  const a = prev.row;
  const b = next.row;
  if (a === b) {
    // Same row reference + selection equal → safe to skip.
  } else {
    if (a.key !== b.key) return false;
    if (a.text !== b.text) return false;
    if (a.color !== b.color) return false;
    if (a.bg !== b.bg) return false;
    if (rowDecorationSignature(a) !== rowDecorationSignature(b)) return false;
    if (a.bold !== b.bold) return false;
    if (a.italic !== b.italic) return false;
    if (a.indent !== b.indent) return false;
    if (a.spinner !== b.spinner) return false;
    if (a.cursor !== b.cursor) return false;
    if (a.itemId !== b.itemId) return false;
    if ((a.itemIds?.length ?? 0) !== (b.itemIds?.length ?? 0)
      || a.itemIds?.some((id, index) => id !== b.itemIds?.[index])) return false;
  }

  const ra = prev.selectionRange;
  const rb = next.selectionRange;
  if (ra === rb) return true;
  if (!ra || !rb) return false;
  return ra.start === rb.start && ra.end === rb.end;
}

function spanTextProps(
  style: TranscriptSpanStyle | undefined,
  theme: Theme,
): { color?: string; bold?: boolean; italic?: boolean; underline?: boolean; strikethrough?: boolean; backgroundColor?: string } {
  if (!style) return {};
  return {
    color: style.code ? theme.colors.hi : style.link ? theme.colors.text : resolveTranscriptColor(theme, style.color),
    bold: style.bold,
    italic: style.italic,
    underline: style.underline || Boolean(style.link),
    strikethrough: style.strikethrough,
    backgroundColor: style.code ? theme.colors.codeBackground : undefined,
  };
}

/** Selected text: focus background, or inverse video where there is no colour (NO_COLOR). */
function selectedTextProps(theme: Theme, italic: boolean | undefined) {
  return theme.colors.focus
    ? { backgroundColor: theme.colors.focus, color: theme.colors.background, bold: true, italic }
    : { inverse: true, bold: true, italic };
}

export const TranscriptRowRenderer: React.FC<TranscriptRowRendererProps> = memo(({
  row,
  theme,
  animateSpinners = true,
  selectedItem = false,
  selectedLead = false,
  flash = false,
  selectionRange,
}) => {
  const color = resolveTranscriptColor(theme, row.color);
  // Diff-row background bar, painted by a full-width Box: the Box primitive
  // fills its whole computed rect with backgroundColor (render-background)
  // and hands the color down via backgroundContext, which nested Texts
  // inherit — so the band spans the entire line like codex regardless of
  // text length or soft wrap. Non-selected segments inherit; the selected
  // slice keeps its own accent background (explicit prop wins over context).
  const diffBg = row.bg === "diffAdd"
    ? theme.colors.diffAddBackground
    : row.bg === "diffRemove"
      ? theme.colors.diffRemoveBackground
      : undefined;
  const indent = row.indent ?? 0;
  const normalizedText = row.text === " " ? "" : row.text;
  const spans: readonly TranscriptSpan[] = row.spans ?? [{ text: normalizedText }];
  const isBlankRow = normalizedText === "" && !row.marker && !row.spinner && !row.aside;
  const isDiffRow = row.bg === "diffAdd" || row.bg === "diffRemove";
  // A selected message keeps its colours: the band and the `❯` on its first row mark it.
  const bandWholeRow = selectedItem && !selectionRange && !isBlankRow && !isDiffRow;
  // A message already sits on a band, so its flash lights the `❯` instead.
  const hasRowBand = row.bg === "band" || row.bg === "userBand";
  const showSelectionMarker = (bandWholeRow && selectedLead) || (flash && hasRowBand && Boolean(row.marker));
  // The user's band also covers the indent, so it is painted on the outer box.
  const bandBg = row.bg === "userBand"
    ? (theme.colors.userBand ?? theme.colors.band)
    : row.bg === "code"
      ? (bandWholeRow || (flash && !isBlankRow) ? theme.colors.band : theme.colors.codeBackground)
      : row.bg === "band" || bandWholeRow || (flash && !isBlankRow)
        ? theme.colors.band
        : undefined;
  const commonTextProps = {
    color,
    bold: row.bold,
    italic: row.italic,
    // Avoid stacking SGR dim on top of a truecolor grey; keep dimColor for NO_COLOR fallback.
    dimColor: row.color === "dim" && !theme.colors.dim,
  } as const;
  const segments = normalizedText
    ? segmentSpansForSelection(spans, selectionRange)
    : [];

  const body = (
    <Text {...commonTextProps}>
      {segments.length > 0
        ? segments.map((segment, index) => (
          <Text
            key={index}
            {...commonTextProps}
            {...(segment.selected
              ? selectedTextProps(theme, row.italic)
              : spanTextProps(segment.style, theme))}
          >
            {segment.style?.link ? `${link(segment.style.link)}${segment.text}${LINK_END}` : segment.text}
          </Text>
        ))
        : " "}
    </Text>
  );
  const cursor = row.cursor ? <Text color={theme.colors.hi}>{SYMBOLS.cursor}</Text> : null;
  const lead = row.marker || bandBg ? (
    <Box width={indent} flexShrink={0}>
      {showSelectionMarker
        ? <Text color={theme.colors.focus} bold>{`${SYMBOLS.selected} `}</Text>
        : row.marker
          ? <Text {...spanTextProps(row.marker.style, theme)}>{row.marker.text}</Text>
          : null}
    </Box>
  ) : null;

  return (
    <Box
      marginLeft={lead ? 0 : indent}
      width={bandBg ? "100%" : undefined}
      backgroundColor={bandBg}
    >
      {lead}
      {row.spinner && animateSpinners && (
        <>
          <Spinner color={theme.colors.text} theme={theme} />
          <Text> </Text>
        </>
      )}
      {diffBg ? (
        <Box width="100%" backgroundColor={diffBg}>
          {body}
        </Box>
      ) : row.aside ? (
        <Box flexGrow={1}>{body}{cursor}</Box>
      ) : (
        <>{body}{cursor}</>
      )}
      {row.aside ? (
        // The cursor takes one column of the gap, so a full line still fits.
        <Box flexShrink={0} marginLeft={row.cursor ? 1 : 2}>
          <Text color={theme.colors.dim}>{row.aside}</Text>
        </Box>
      ) : null}
    </Box>
  );
}, areTranscriptRowPropsEqual);

// Exported so the FEATURE_214 offline section→scrollback renderer can reuse the
// EXACT same React render path (no hand-rewritten styling) via renderToString.
export const StaticTranscriptItemRenderer: React.FC<{
  section: TranscriptSection;
  theme: Theme;
  animateSpinners?: boolean;
}> = memo(({ section, theme, animateSpinners = true }) => {
  return (
    <Box flexDirection="column">
      {section.rows.map((row) => (
        <TranscriptRowRenderer
          key={row.key}
          row={row}
          theme={theme}
          animateSpinners={animateSpinners}
        />
      ))}
    </Box>
  );
});

export const MessageList: React.FC<MessageListProps> = ({
  items,
  isLoading = false,
  maxLines = 1000,
  isThinking = false,
  thinkingCharCount = 0,
  thinkingContent = "",
  streamingResponse = "",
  currentTool,
  activeToolCalls,
  toolInputCharCount = 0,
  toolInputContent = "",
  iterationHistory = [],
  currentIteration = 1,
  isCompacting = false,
  agentMode,
  managedPhase,
  managedHarnessProfile,
  managedWorkerTitle,
  managedRound,
  managedMaxRounds,
  managedGlobalWorkBudget,
  managedBudgetUsage,
  managedBudgetApprovalRequired,
  lastLiveActivityLabel,
  liveStatusLines,
  viewportRows,
  viewportWidth,
  scrollOffset = 0,
  animateSpinners = true,
  windowed = false,
  showFullThinking = false,
  showDetailedTools = false,
  showAllContent = false,
  showLiveProgressRows = true,
  selectedItemId,
  flashItemIds,
  expandedItemKeys,
  onMetricsChange,
  onVisibleRowsChange,
  rendererWindow,
  selectedTextRanges,
  transcriptModel,
  visibleRowsOverride,
}) => {
  const theme = useTheme();
  const { stdout } = useStdout();
  const terminalWidth = viewportWidth ?? stdout?.columns ?? 80;

  const effectiveTranscriptModel = useMemo(
    () => transcriptModel ?? buildTranscriptRenderModel({
      items,
      viewportWidth: terminalWidth,
      isLoading,
      maxLines,
      isThinking,
      thinkingCharCount,
      thinkingContent,
      streamingResponse,
      currentTool,
      activeToolCalls,
      toolInputCharCount,
      toolInputContent,
      iterationHistory,
      currentIteration,
      isCompacting,
      managedAgentMode: agentMode,
      managedPhase,
      managedHarnessProfile,
      managedWorkerTitle,
      managedRound,
      managedMaxRounds,
      managedGlobalWorkBudget,
      managedBudgetUsage,
      managedBudgetApprovalRequired,
      lastLiveActivityLabel,
      liveStatusLines,
      windowed,
      showFullThinking,
      showDetailedTools,
      showAllContent,
      showLiveProgressRows,
      expandedItemKeys,
    }),
    [
      transcriptModel,
      items,
      terminalWidth,
      isLoading,
      maxLines,
      isThinking,
      thinkingCharCount,
      thinkingContent,
      streamingResponse,
      currentTool,
      activeToolCalls,
      toolInputCharCount,
      toolInputContent,
      iterationHistory,
      currentIteration,
      isCompacting,
      agentMode,
      managedPhase,
      managedHarnessProfile,
      managedWorkerTitle,
      managedRound,
      managedMaxRounds,
      managedGlobalWorkBudget,
      managedBudgetUsage,
      managedBudgetApprovalRequired,
      lastLiveActivityLabel,
      liveStatusLines,
      windowed,
      showFullThinking,
      showDetailedTools,
      showAllContent,
      showLiveProgressRows,
      expandedItemKeys,
    ],
  );
  const staticSections = effectiveTranscriptModel.staticSections;
  const transcriptRows = effectiveTranscriptModel.rows;
  const previewRows = effectiveTranscriptModel.previewRows;
  const allTranscriptRows = useMemo(
    () => [...transcriptRows, ...previewRows],
    [previewRows, transcriptRows],
  );
  // A prebuilt transcriptModel may supply rows even when items is empty (e.g. banners).
  const hasRenderableTranscriptContent = allTranscriptRows.length > 0;
  const showEmptyState = !hasRenderableTranscriptContent && items.length === 0 && !isLoading;
  const windowedRowSource = useMemo(
    () => (windowed || rendererWindow || visibleRowsOverride ? allTranscriptRows : transcriptRows),
    [allTranscriptRows, rendererWindow, transcriptRows, visibleRowsOverride, windowed],
  );

  const visibleRows = useMemo(
    () => {
      if (visibleRowsOverride) {
        return visibleRowsOverride;
      }
      return resolveVisibleTranscriptRows(windowedRowSource, {
        viewportTop: rendererWindow
          ? Math.max(0, rendererWindow.viewportTop)
          : undefined,
        viewportHeight: rendererWindow
          ? Math.max(0, rendererWindow.viewportHeight)
          : undefined,
        start: undefined,
        end: undefined,
        viewportRows,
        scrollOffset,
        windowed,
      });
    },
    [
      rendererWindow,
      scrollOffset,
      viewportRows,
      visibleRowsOverride,
      windowed,
      windowedRowSource,
    ]
  );
  const renderedRows = useMemo(
    () => (visibleRowsOverride || windowed || rendererWindow ? visibleRows : allTranscriptRows),
    [allTranscriptRows, rendererWindow, visibleRows, visibleRowsOverride, windowed],
  );
  const selectedRows = useMemo(
    () => renderedRows.map((row) => Boolean(selectedItemId && (
      row.itemId === selectedItemId || row.key.startsWith(`${selectedItemId}-`) || row.itemIds?.includes(selectedItemId)
    ))),
    [renderedRows, selectedItemId],
  );
  const flashRows = useMemo(
    () => renderedRows.map((row) => Boolean(flashItemIds?.size && row.itemId && flashItemIds.has(row.itemId))),
    [renderedRows, flashItemIds],
  );
  const allRenderedRows = useMemo(
    () => allTranscriptRows,
    [allTranscriptRows],
  );
  const effectiveViewportRows = rendererWindow
    ? Math.max(0, rendererWindow.viewportHeight)
    : viewportRows;

  useEffect(() => {
    // FEATURE_214: in the inline prompt (un-materialized model) `allTranscriptRows` is
    // the dynamic/live rows ONLY — finalized history lives in `staticSections`,
    // committed to native scrollback via <Static>/the scrollback ledger and scrolled by
    // the terminal, not the app. So `scrollHeight` here is intentionally the live-frame
    // height, not the whole document, and the inline path does not use scroll-offset.
    // The windowed/fullscreen transcript uses a materialized model, so its
    // `scrollHeight` is the full document (correct for its owned-viewport scrolling).
    onMetricsChange?.({
      scrollHeight: allTranscriptRows.length,
      viewportHeight: rendererWindow
        ? Math.max(0, rendererWindow.viewportHeight)
        : (effectiveViewportRows ?? allTranscriptRows.length),
    });
  }, [allTranscriptRows.length, effectiveViewportRows, onMetricsChange, rendererWindow]);

  useEffect(() => {
    onVisibleRowsChange?.({
      rows: renderedRows,
      allRows: allRenderedRows,
    });
  }, [allRenderedRows, onVisibleRowsChange, renderedRows]);

  // Before the first turn the logo and the input box say enough.
  if (showEmptyState) {
    return <Box />;
  }

  return (
    <Box flexDirection="column">
      {!windowed && staticSections.length > 0 && (
        <Static items={staticSections}>
          {(section) => (
            <StaticTranscriptItemRenderer
              key={section.key}
              section={section}
              theme={theme}
              animateSpinners={animateSpinners}
            />
          )}
        </Static>
      )}
      {renderedRows.map((row, index) => (
        <TranscriptRowRenderer
          key={row.key}
          row={row}
          theme={theme}
          animateSpinners={animateSpinners}
          selectedItem={selectedRows[index]}
          selectedLead={selectedRows[index] && !selectedRows[index - 1]}
          flash={flashRows[index]}
          selectionRange={selectedTextRanges?.get(row.key)}
        />
      ))}
    </Box>
  );
};
