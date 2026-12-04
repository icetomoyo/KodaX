/**
 * Fullscreen changelog viewer overlay (FEATURE_324 U10).
 *
 * Displays the current version's section from the packaged `CHANGELOG.md` with
 * smooth scrolling and Esc/q to return.
 */

import React, { useMemo, useState } from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { useKeypress } from "../contexts/KeypressContext.js";
import { KeypressHandlerPriority } from "../types.js";
import { HintLine } from "./ShellChrome.js";
import { calculateVisualLayout } from "../utils/textUtils.js";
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

  // Layout budget: 1 header + 1 top rule + body + 1 bottom rule + 1 hint line.
  const bodyHeight = Math.max(4, height - 4);
  const maxScroll = Math.max(0, rows.length - bodyHeight);
  const clampedScroll = Math.max(0, Math.min(scrollOffset, maxScroll));
  const pageSize = Math.max(1, bodyHeight - 2);

  useKeypress(
    (key) => {
      if (key.name === "escape" || (!key.ctrl && !key.meta && key.name === "q")) {
        onClose();
        return true;
      }
      if (!key.ctrl && !key.meta) {
        if (key.name === "up" || key.name === "k") {
          setScrollOffset((prev) => Math.max(0, prev - 1));
          return true;
        }
        if (key.name === "down" || key.name === "j") {
          setScrollOffset((prev) => Math.min(maxScroll, prev + 1));
          return true;
        }
        if (key.name === "pageup" || key.name === "u") {
          setScrollOffset((prev) => Math.max(0, prev - pageSize));
          return true;
        }
        if (key.name === "pagedown" || key.name === "d") {
          setScrollOffset((prev) => Math.min(maxScroll, prev + pageSize));
          return true;
        }
        if (key.name === "home" || key.name === "g") {
          setScrollOffset(0);
          return true;
        }
        if (key.name === "end" || key.sequence === "G") {
          setScrollOffset(maxScroll);
          return true;
        }
      }
      return !(key.ctrl && key.name === "c");
    },
    { isActive: true, priority: KeypressHandlerPriority.High },
  );

  const visibleRows = rows.slice(clampedScroll, clampedScroll + bodyHeight);
  const rangeStart = rows.length === 0 ? 0 : clampedScroll + 1;
  const rangeEnd = Math.min(rows.length, clampedScroll + visibleRows.length);
  const ruleText = "─".repeat(Math.max(1, width - 2));
  const versionLabel = version.startsWith("v") ? version : `v${version}`;

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box width={width} paddingX={1} justifyContent="space-between">
        <Box>
          <Text color={theme.colors.accent} bold>◆ Changelog</Text>
          <Text color={theme.colors.faint}> · </Text>
          <Text color={theme.colors.hi} bold>{versionLabel}</Text>
          <Text color={theme.colors.dim}>  {section.heading}</Text>
        </Box>
        <Text color={theme.colors.dim}>{rangeStart}-{rangeEnd}/{rows.length}</Text>
      </Box>

      <Box paddingX={1}>
        <Text color={theme.colors.faint}>{ruleText}</Text>
      </Box>

      <Box flexDirection="column" flexGrow={1} height={bodyHeight} overflow="hidden" paddingX={1}>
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
                <Text color={theme.colors.accent} bold>{row.text}</Text>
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
      </Box>

      <Box paddingX={1}>
        <Text color={theme.colors.faint}>{ruleText}</Text>
      </Box>

      <HintLine
        keys={[
          { key: "↑↓/PgUp/PgDn", label: "scroll" },
          { key: "Esc", label: "back" },
        ]}
      />
    </Box>
  );
};
