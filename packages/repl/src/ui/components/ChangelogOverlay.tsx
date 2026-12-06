/**
 * Fullscreen changelog viewer overlay (FEATURE_324 U10).
 *
 * Displays the current version's section from the packaged `CHANGELOG.md` with
 * smooth scrolling and Esc/q to return.
 */

import React, { useMemo, useState } from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { useKeyLayer } from "../contexts/KeypressContext.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
import { calculateVisualLayout } from "../utils/textUtils.js";
import { reduceListScroll, resolveListKey } from "./list-scroll.js";
import type { ChangelogLineKind, ChangelogSection } from "./changelog-viewer.js";

export interface ChangelogOverlayProps {
  readonly section: ChangelogSection;
  readonly version: string;
  readonly width: number;
  readonly height: number;
  readonly onClose: () => void;
}

interface WrappedChangelogRow {
  readonly key: string;
  readonly kind: ChangelogLineKind;
  readonly text: string;
}

export const ChangelogOverlay: React.FC<ChangelogOverlayProps> = ({
  section,
  version,
  width,
  height,
  onClose,
}) => {
  const theme = useTheme();
  const [scrollOffset, setScrollOffset] = useState(0);
  const contentWidth = Math.max(24, width - 4);

  const rows = useMemo<WrappedChangelogRow[]>(() => {
    const out: WrappedChangelogRow[] = [];
    section.lines.forEach((line, index) => {
      if (line.kind === "blank") {
        out.push({ key: `blank-${index}`, kind: "blank", text: "" });
        return;
      }
      const wrapped = calculateVisualLayout([line.text], contentWidth, 0, 0).visualLines;
      wrapped.forEach((segment, segIndex) => {
        out.push({
          key: `line-${index}-${segIndex}`,
          kind: line.kind,
          text: segIndex === 0 ? segment : `    ${segment.trimStart()}`,
        });
      });
    });
    return out;
  }, [section.lines, contentWidth]);

  const bodyHeight = overlayBodyRows(height);
  const maxScroll = Math.max(0, rows.length - bodyHeight);
  const clampedScroll = Math.max(0, Math.min(scrollOffset, maxScroll));

  useKeyLayer({
    scope: "list",
    surface: "changelog",
    modal: true,
    hints: [
      { key: "↑↓/PgUp/PgDn", label: "scroll" },
      { key: "Esc", label: "back" },
    ],
    otherwise: (key) => {
      const action = resolveListKey(key);
      if (action?.type === "close") {
        onClose();
        return true;
      }
      if (!action) return false;
      setScrollOffset((prev) => reduceListScroll({ count: rows.length, viewport: bodyHeight, offset: prev }, action).offset);
      return true;
    },
  });

  const visibleRows = rows.slice(clampedScroll, clampedScroll + bodyHeight);
  const rangeStart = rows.length === 0 ? 0 : clampedScroll + 1;
  const rangeEnd = Math.min(rows.length, clampedScroll + visibleRows.length);
  const versionLabel = version.startsWith("v") ? version : `v${version}`;

  return (
    <OverlayFrame
      title="Changelog"
      subject={versionLabel}
      detail={section.heading}
      status={`${rangeStart}-${rangeEnd}/${rows.length}`}
      width={width}
      height={height}
      scroll={{ offset: clampedScroll, viewport: bodyHeight, total: rows.length }}
    >
      {visibleRows.map((row) => {
        if (row.kind === "blank") {
          return (
            <Box key={row.key} height={1}>
              <Text> </Text>
            </Box>
          );
        }
        if (row.kind === "subheading") {
          return (
            <Box key={row.key}>
              <Text color={theme.colors.hi} bold>{row.text}</Text>
            </Box>
          );
        }
        if (row.kind === "bullet") {
          return (
            <Box key={row.key}>
              <Text color={theme.colors.hi}>{row.text}</Text>
            </Box>
          );
        }
        return (
          <Box key={row.key}>
            <Text color={theme.colors.dim}>{row.text}</Text>
          </Box>
        );
      })}
    </OverlayFrame>
  );
};
