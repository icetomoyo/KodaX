/**
 * Fullscreen diff viewer overlay (FEATURE_324 U11).
 *
 * Opened by pressing Enter on an Edited digest row (or `d` on a focused Edited
 * row). Uses the TUI v2 palette: Decision 9 red/green + subtle background tint
 * + +/- markers for diff lines, blue accent for active file tab, and NO_COLOR
 * fallback using symbols and bold only.
 */

import React, { useEffect, useMemo, useState } from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { useKeypress } from "../contexts/KeypressContext.js";
import { KeypressHandlerPriority } from "../types.js";
import { HintLine } from "./ShellChrome.js";
import type { HintKey } from "../view-models/shell-chrome.js";
import { truncateByVisualWidth } from "../utils/textUtils.js";
import {
  buildDiffViewerVisibleRows,
  resolveDiffViewerKeyAction,
  type DiffViewerDisplayRow,
  type DiffViewerDocument,
  type DiffViewerState,
} from "./diff-viewer-model.js";

export interface DiffViewerOverlayProps {
  readonly document: DiffViewerDocument;
  readonly width: number;
  readonly height: number;
  readonly onClose: () => void;
}

function formatTotals(added: number, removed: number): string {
  return [added > 0 ? `+${added}` : "", removed > 0 ? `-${removed}` : ""].filter(Boolean).join(" ");
}

export const DiffViewerOverlay: React.FC<DiffViewerOverlayProps> = ({
  document,
  width,
  height,
  onClose,
}) => {
  const theme = useTheme();
  const [state, setState] = useState<DiffViewerState>({
    activeFileIndex: 0,
    scrollOffset: 0,
    viewAll: false,
  });

  const fileCount = document.files.length;
  const safeFileIndex = Math.max(0, Math.min(state.activeFileIndex, Math.max(0, fileCount - 1)));
  const effectiveState = safeFileIndex === state.activeFileIndex
    ? state
    : { ...state, activeFileIndex: safeFileIndex };

  const allRows = useMemo(
    () => buildDiffViewerVisibleRows(document, effectiveState),
    [document, effectiveState],
  );

  // Layout budget: 1 header + (1 file strip if multi-file) + 1 top rule + body + 1 bottom rule + 1 hint line.
  const hasTabs = fileCount > 1;
  const chromeRows = 4 + (hasTabs ? 1 : 0);
  const bodyHeight = Math.max(4, height - chromeRows);
  const maxScroll = Math.max(0, allRows.length - bodyHeight);
  const clampedScroll = Math.max(0, Math.min(effectiveState.scrollOffset, maxScroll));

  useEffect(() => {
    if (effectiveState.scrollOffset > maxScroll) {
      setState((prev) => ({ ...prev, scrollOffset: maxScroll }));
    }
  }, [effectiveState.scrollOffset, maxScroll]);

  const pageSize = Math.max(1, bodyHeight - 2);
  useKeypress(
    (key) => {
      const action = resolveDiffViewerKeyAction(
        key,
        { ...effectiveState, scrollOffset: clampedScroll },
        fileCount,
        maxScroll,
        pageSize,
      );
      if (action.type === "close") {
        onClose();
        return true;
      }
      if (action.type === "update") {
        setState(action.state);
        return true;
      }
      // Consume unmatched keys while the fullscreen diff viewer owns the screen
      // (except Ctrl+C, which GlobalShortcuts still handles).
      return !(key.ctrl && key.name === "c");
    },
    { isActive: true, priority: KeypressHandlerPriority.High },
  );

  const visibleRows = allRows.slice(clampedScroll, clampedScroll + bodyHeight);
  const activeFile = document.files[safeFileIndex]!;
  const headerTitle = effectiveState.viewAll
    ? `${fileCount} files`
    : activeFile.displayPath;
  const headerTotals = effectiveState.viewAll
    ? formatTotals(document.totalAdded, document.totalRemoved)
    : formatTotals(activeFile.added, activeFile.removed);

  const rangeStart = allRows.length === 0 ? 0 : clampedScroll + 1;
  const rangeEnd = Math.min(allRows.length, clampedScroll + visibleRows.length);
  const rightMeta = [
    hasTabs && !effectiveState.viewAll ? `[${safeFileIndex + 1}/${fileCount}]` : "",
    `${rangeStart}-${rangeEnd}/${allRows.length}`,
  ].filter(Boolean).join("  ");

  const hints: HintKey[] = [
    { key: "↑↓/PgUp/PgDn", label: "scroll" },
    ...(hasTabs
      ? [
          { key: "←→/Tab", label: "file" },
          { key: "a", label: effectiveState.viewAll ? "single file" : "all files" },
        ]
      : []),
    { key: "Esc", label: "back" },
  ];

  const ruleText = "─".repeat(Math.max(1, width - 2));
  const contentWidth = Math.max(20, width - 2);

  const renderRow = (row: DiffViewerDisplayRow) => {
    const clipped = truncateByVisualWidth(row.text, contentWidth);
    if (row.kind === "blank") {
      return (
        <Box key={row.key} height={1}>
          <Text> </Text>
        </Box>
      );
    }
    if (row.kind === "file-header") {
      return (
        <Box key={row.key} width="100%" backgroundColor={theme.colors.band} paddingX={1}>
          <Text color={theme.colors.hi} bold>{clipped}</Text>
          {row.stats ? (
            <Text color={theme.colors.dim}>  {row.stats}</Text>
          ) : null}
        </Box>
      );
    }
    if (row.kind === "add") {
      return (
        <Box key={row.key} width="100%" backgroundColor={theme.colors.diffAddBackground} paddingX={1}>
          <Text color={theme.colors.success}>{clipped}</Text>
        </Box>
      );
    }
    if (row.kind === "remove") {
      return (
        <Box key={row.key} width="100%" backgroundColor={theme.colors.diffRemoveBackground} paddingX={1}>
          <Text color={theme.colors.error}>{clipped}</Text>
        </Box>
      );
    }
    if (row.kind === "note") {
      return (
        <Box key={row.key} paddingX={1}>
          <Text color={theme.colors.dim} italic>{clipped}</Text>
        </Box>
      );
    }
    return (
      <Box key={row.key} paddingX={1}>
        <Text color={theme.colors.dim}>{clipped}</Text>
      </Box>
    );
  };

  return (
    <Box flexDirection="column" width={width} height={height}>
      {/* Top header */}
      <Box width={width} paddingX={1} justifyContent="space-between">
        <Box>
          <Text color={theme.colors.accent} bold>◆ Diff</Text>
          <Text color={theme.colors.faint}> · </Text>
          <Text color={theme.colors.hi} bold>
            {truncateByVisualWidth(headerTitle, Math.max(12, contentWidth - rightMeta.length - headerTotals.length - 12))}
          </Text>
          {headerTotals ? (
            <Text color={theme.colors.dim}>  {headerTotals}</Text>
          ) : null}
        </Box>
        <Text color={theme.colors.dim}>{rightMeta}</Text>
      </Box>

      {/* Multi-file tab strip */}
      {hasTabs && (
        <Box width={width} paddingX={1}>
          {document.files.map((file, index) => {
            const active = !effectiveState.viewAll && index === safeFileIndex;
            const stats = formatTotals(file.added, file.removed);
            return (
              <Box key={file.path} marginRight={2}>
                <Text
                  color={active ? theme.colors.accent : theme.colors.dim}
                  bold={active}
                  underline={active}
                >
                  {index + 1} {file.displayPath}
                  {stats ? ` ${stats}` : ""}
                </Text>
              </Box>
            );
          })}
          <Text
            color={effectiveState.viewAll ? theme.colors.accent : theme.colors.faint}
            bold={effectiveState.viewAll}
            underline={effectiveState.viewAll}
          >
            All
          </Text>
        </Box>
      )}

      {/* Top divider */}
      <Box paddingX={1}>
        <Text color={theme.colors.faint}>{ruleText}</Text>
      </Box>

      {/* Scrollable diff viewport */}
      <Box flexDirection="column" flexGrow={1} height={bodyHeight} overflow="hidden">
        {visibleRows.map(renderRow)}
      </Box>

      {/* Bottom divider */}
      <Box paddingX={1}>
        <Text color={theme.colors.faint}>{ruleText}</Text>
      </Box>

      {/* Footer key hints */}
      <HintLine keys={hints} />
    </Box>
  );
};
