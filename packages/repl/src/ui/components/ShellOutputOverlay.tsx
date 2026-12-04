/**
 * Scrollable viewer overlay for a background shell's local outputFile (FEATURE_324 U12).
 */
import React from "react";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { tildePath } from "../view-models/shell-chrome.js";
import type { ShellOutputPreview, TaskPanelShellRow } from "./task-panel-model.js";

export interface ShellOutputOverlayProps {
  readonly shell: TaskPanelShellRow;
  readonly preview: ShellOutputPreview;
  readonly scrollOffset: number;
  readonly width: number;
  readonly height: number;
}

function wrapOsc8FileLink(filePath: string, label: string): string {
  try {
    const url = pathToFileURL(filePath).href;
    return `\x1b]8;;${url}\x1b\\${label}\x1b]8;;\x1b\\`;
  } catch {
    return label;
  }
}

export const ShellOutputOverlay: React.FC<ShellOutputOverlayProps> = ({
  shell,
  preview,
  scrollOffset,
  width,
  height,
}) => {
  const theme = useTheme();
  const bodyRows = Math.max(4, height - 6);
  const lines = preview.exists ? preview.lines : [];
  const maxOffset = Math.max(0, lines.length - bodyRows);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const visibleLines = lines.slice(clampedOffset, clampedOffset + bodyRows);
  const displayPath = tildePath(shell.outputFile, homedir());
  const clickablePath = wrapOsc8FileLink(shell.outputFile, displayPath);

  const statusColor = shell.status === "failed"
    ? theme.colors.error
    : shell.status === "running"
      ? theme.colors.accent
      : theme.colors.dim;

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={theme.colors.accent}
      paddingX={1}
    >
      <Box flexDirection="row" flexShrink={0}>
        <Box flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.accent} bold>◆ Shell Output</Text>
            <Text color={theme.colors.dim}> │ </Text>
            <Text color={theme.colors.hi} bold>{shell.monitor ? `[monitor] ${shell.command}` : shell.command}</Text>
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text color={statusColor}>
            {shell.status} · {shell.duration}
            {shell.status === "failed" && shell.exitCode !== undefined ? ` · exit ${shell.exitCode}` : ""}
          </Text>
        </Box>
      </Box>

      <Box flexShrink={0}>
        <Text color={theme.colors.dim} wrap="truncate">
          File: <Text color={theme.colors.accent} underline>{clickablePath}</Text>
          {preview.exists && preview.truncated ? " (showing latest lines)" : ""}
        </Text>
      </Box>

      <Box flexDirection="column" flexGrow={1} marginTop={1} overflowY="hidden">
        {!preview.exists ? (
          <Text color={theme.colors.warning}>{preview.message}</Text>
        ) : visibleLines.length === 0 ? (
          <Text color={theme.colors.dim}>(no output yet)</Text>
        ) : (
          visibleLines.map((line, index) => (
            <Text key={clampedOffset + index} color={theme.colors.text} wrap="truncate">
              {line}
            </Text>
          ))
        )}
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text color={theme.colors.dim} wrap="truncate">
          <Text color={theme.colors.hi} bold>↑↓</Text>:scroll
          {" │ "}
          <Text color={theme.colors.hi} bold>r</Text>:refresh
          {shell.status === "running" ? <> │ <Text color={theme.colors.hi} bold>x</Text>:stop</> : null}
          {" │ "}
          <Text color={theme.colors.hi} bold>Esc</Text>:back
        </Text>
      </Box>
    </Box>
  );
};
