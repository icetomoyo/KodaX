/**
 * Scrollable viewer overlay for a background shell's local outputFile (FEATURE_324 U12).
 */
import React from "react";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { Text } from "../tui.js";
import { LINK_END, link } from "../../tui/substrate/ink/osc.js";
import { useTheme } from "../themes/index.js";
import { formatActivityDuration, tildePath } from "../view-models/shell-chrome.js";
import { Spinner, useSharedSpinnerTick } from "./LoadingIndicator.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
import type { ShellOutputPreview, TaskPanelShellRow } from "./task-panel-model.js";

export interface ShellOutputOverlayProps {
  readonly shell: TaskPanelShellRow;
  readonly preview: ShellOutputPreview;
  readonly scrollOffset: number;
  readonly width: number;
  readonly height: number;
}

/** Output rows the overlay shows at `height`; the file line stays above them. */
export function shellOutputBodyRows(height: number): number {
  return overlayBodyRows(height, 1);
}

function wrapOsc8FileLink(filePath: string, label: string): string {
  try {
    const url = pathToFileURL(filePath).href;
    return `${link(url)}${label}${LINK_END}`;
  } catch {
    return label;
  }
}

const LiveShellDuration: React.FC<{ readonly startedAt: number }> = ({ startedAt }) => {
  useSharedSpinnerTick(true);
  return <>{formatActivityDuration(Date.now() - startedAt)}</>;
};

export const ShellOutputOverlay: React.FC<ShellOutputOverlayProps> = ({
  shell,
  preview,
  scrollOffset,
  width,
  height,
}) => {
  const theme = useTheme();
  const bodyRows = shellOutputBodyRows(height);
  const lines = preview.exists ? preview.lines : [];
  const maxOffset = Math.max(0, lines.length - bodyRows);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const visibleLines = lines.slice(clampedOffset, clampedOffset + bodyRows);
  const displayPath = tildePath(shell.outputFile, homedir());
  const clickablePath = wrapOsc8FileLink(shell.outputFile, displayPath);

  const statusColor = shell.status === "failed"
    ? theme.colors.error
    : shell.status === "running"
      ? theme.colors.text
      : theme.colors.dim;

  return (
    <OverlayFrame
      title="Shell Output"
      subject={shell.monitor ? `[monitor] ${shell.command}` : shell.command}
      status={(
        <Text color={statusColor}>
          {shell.status === "running" ? <><Spinner color={theme.colors.text} /> </> : null}
          {shell.status} ·{" "}
          {shell.liveStartedAt !== undefined ? (
            <LiveShellDuration startedAt={shell.liveStartedAt} />
          ) : (
            shell.duration
          )}
          {shell.status === "failed" && shell.exitCode !== undefined ? ` · exit ${shell.exitCode}` : ""}
        </Text>
      )}
      width={width}
      height={height}
      fixedRows={(
        <Text color={theme.colors.dim} wrap="truncate">
          File: <Text color={theme.colors.text} underline>{clickablePath}</Text>
          {preview.exists && preview.truncated ? " (showing latest lines)" : ""}
        </Text>
      )}
      scroll={{ offset: clampedOffset, viewport: bodyRows, total: lines.length }}
    >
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
    </OverlayFrame>
  );
};
