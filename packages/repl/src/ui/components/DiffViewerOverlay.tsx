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
import { useKeyLayer } from "../contexts/KeypressContext.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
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
  /** The file shown first. */
  readonly initialFileIndex?: number;
}

function formatTotals(added: number, removed: number): string {
  return [added > 0 ? `+${added}` : "", removed > 0 ? `-${removed}` : ""].filter(Boolean).join(" ");
}

export const DiffViewerOverlay: React.FC<DiffViewerOverlayProps> = ({
  document,
  width,
  height,
  onClose,
  initialFileIndex = 0,
}) => {
  const theme = useTheme();
  const [state, setState] = useState<DiffViewerState>({
    activeFileIndex: initialFileIndex,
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

  const hasTabs = fileCount > 1;
  const bodyHeight = overlayBodyRows(height, hasTabs ? 1 : 0);
  const maxScroll = Math.max(0, allRows.length - bodyHeight);
  const clampedScroll = Math.max(0, Math.min(effectiveState.scrollOffset, maxScroll));

  useEffect(() => {
    if (effectiveState.scrollOffset > maxScroll) {
      setState((prev) => ({ ...prev, scrollOffset: maxScroll }));
    }
  }, [effectiveState.scrollOffset, maxScroll]);

  useKeyLayer({
    scope: "list",
    surface: "diff",
    modal: true,
    hints: [
      { key: "↑↓/PgUp/PgDn", label: "scroll" },
      ...(hasTabs
        ? [
            { key: "←→/Tab", label: "file" },
            { key: "a", label: effectiveState.viewAll ? "single file" : "all files" },
          ]
        : []),
      { key: "Esc", label: "back" },
    ],
    otherwise: (key) => {
      const action = resolveDiffViewerKeyAction(
        key,
        { ...effectiveState, scrollOffset: clampedScroll },
        fileCount,
        allRows.length,
        bodyHeight,
      );
      if (action.type === "close") {
        onClose();
        return true;
      }
      if (action.type === "update") {
        setState(action.state);
        return true;
      }
      return false;
    },
  });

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

  // The frame pads the body by one column each side and keeps one for the scrollbar.
  const contentWidth = Math.max(20, width - 3);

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
        <Box key={row.key} width="100%" backgroundColor={theme.colors.band}>
          <Text color={theme.colors.hi} bold>{clipped}</Text>
          {row.stats ? (
            <Text color={theme.colors.dim}>  {row.stats}</Text>
          ) : null}
        </Box>
      );
    }
    if (row.kind === "add") {
      return (
        <Box key={row.key} width="100%" backgroundColor={theme.colors.diffAddBackground}>
          <Text color={theme.colors.success}>{clipped}</Text>
        </Box>
      );
    }
    if (row.kind === "remove") {
      return (
        <Box key={row.key} width="100%" backgroundColor={theme.colors.diffRemoveBackground}>
          <Text color={theme.colors.error}>{clipped}</Text>
        </Box>
      );
    }
    if (row.kind === "note") {
      return (
        <Box key={row.key}>
          <Text color={theme.colors.dim} italic>{clipped}</Text>
        </Box>
      );
    }
    return (
      <Box key={row.key}>
        <Text color={theme.colors.dim}>{clipped}</Text>
      </Box>
    );
  };

  const tabs = hasTabs ? (
    <Box>
      {document.files.map((file, index) => {
        const active = !effectiveState.viewAll && index === safeFileIndex;
        const stats = formatTotals(file.added, file.removed);
        return (
          <Box key={file.path} marginRight={2}>
            <Text
              color={active ? theme.colors.focus : theme.colors.dim}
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
        color={effectiveState.viewAll ? theme.colors.focus : theme.colors.faint}
        bold={effectiveState.viewAll}
        underline={effectiveState.viewAll}
      >
        All
      </Text>
    </Box>
  ) : undefined;

  return (
    <OverlayFrame
      title="Diff"
      subject={headerTitle}
      detail={headerTotals || undefined}
      status={rightMeta}
      width={width}
      height={height}
      fixedRows={tabs}
      scroll={{ offset: clampedScroll, viewport: bodyHeight, total: allRows.length }}
    >
      {visibleRows.map(renderRow)}
    </OverlayFrame>
  );
};
