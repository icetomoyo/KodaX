/**
 * Scrollable conversation overlay for a child subagent (FEATURE_324 U13).
 *
 * Subscribes via `InkClientPlane.observeActor` (`view.subscribe` actor target)
 * and renders the child actor's turns, live progress, outputs, and errors.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner } from "./LoadingIndicator.js";
import { formatActivityDuration } from "../view-models/shell-chrome.js";
import type { ClientActorView } from "../client-plane.js";
import { toPlainTextLine } from "../utils/strip-ansi.js";

export interface ActorConversationOverlayProps {
  readonly actorPath: string;
  readonly taskName: string;
  readonly view: ClientActorView | null;
  readonly error?: string;
  readonly scrollOffset: number;
  readonly width: number;
  readonly height: number;
}

interface DisplayLine {
  readonly key: string;
  readonly kind: "user" | "assistant" | "info" | "error" | "spacer";
  readonly text: string;
  readonly prefix?: string;
}

function wrapSegment(text: string, maxWidth: number): string[] {
  const safeWidth = Math.max(16, maxWidth);
  const out: string[] = [];
  // A child Agent's text is untrusted; it reaches the terminal only as plain lines.
  for (const rawLine of text.split(/\r?\n/).map(toPlainTextLine)) {
    if (rawLine.length <= safeWidth) {
      out.push(rawLine);
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > safeWidth) {
      out.push(remaining.slice(0, safeWidth));
      remaining = remaining.slice(safeWidth);
    }
    if (remaining.length > 0) out.push(remaining);
  }
  return out;
}

/** Projects `ClientActorView['items']` into flat scrollable lines for the overlay. */
export function buildActorConversationLines(
  view: ClientActorView | null,
  contentWidth: number,
): DisplayLine[] {
  if (!view) return [];
  const lines: DisplayLine[] = [];
  for (const item of view.items) {
    const kind: DisplayLine["kind"] = item.type === "user"
      ? "user"
      : item.type === "error"
        ? "error"
        : item.type === "assistant"
          ? "assistant"
          : "info";
    const prefix = kind === "user"
      ? "❯ "
      : kind === "error"
        ? "✗ "
        : kind === "info"
          ? "◆ "
          : "  ";
    const wrapped = wrapSegment(item.text, Math.max(16, contentWidth - 4));
    for (let i = 0; i < wrapped.length; i += 1) {
      lines.push({
        key: `${item.id}:${i}`,
        kind,
        text: wrapped[i]!,
        prefix: i === 0 ? prefix : "  ",
      });
    }
    if (kind === "user" || kind === "assistant") {
      lines.push({ key: `${item.id}:spacer`, kind: "spacer", text: "" });
    }
  }
  return lines;
}

export const ActorConversationOverlay: React.FC<ActorConversationOverlayProps> = ({
  actorPath,
  taskName,
  view,
  error,
  scrollOffset,
  width,
  height,
}) => {
  const theme = useTheme();
  const bodyRows = Math.max(4, height - 6);
  const contentWidth = Math.max(24, width - 4);
  const lines = buildActorConversationLines(view, contentWidth);
  const maxOffset = Math.max(0, lines.length - bodyRows);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const visibleLines = lines.slice(clampedOffset, clampedOffset + bodyRows);

  const status = view?.status ?? "running";
  const statusColor = status === "failed"
    ? theme.colors.error
    : status === "running"
      ? theme.colors.accent
      : theme.colors.dim;
  const duration = view
    ? formatActivityDuration((status === "running" ? Date.now() : view.actor.updatedAt) - view.actor.createdAt)
    : undefined;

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
            <Text color={theme.colors.accent} bold>◆ Subagent</Text>
            <Text color={theme.colors.dim}> │ </Text>
            <Text color={theme.colors.hi} bold>{view?.actor.taskName ?? taskName}</Text>
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text color={statusColor}>
            {status === "running" ? <><Spinner color={theme.colors.accent} /> </> : null}
            {status}
            {duration ? ` · ${duration}` : ""}
          </Text>
        </Box>
      </Box>

      <Box flexShrink={0}>
        <Text color={theme.colors.dim} wrap="truncate">Actor: {actorPath}</Text>
      </Box>

      <Box flexDirection="column" flexGrow={1} marginTop={1} overflowY="hidden">
        {error ? (
          <Text color={theme.colors.warning}>{error}</Text>
        ) : !view ? (
          <Text color={theme.colors.dim}>
            <Spinner color={theme.colors.accent} /> Loading subagent conversation…
          </Text>
        ) : visibleLines.length === 0 ? (
          <Text color={theme.colors.dim}>(no activity yet)</Text>
        ) : (
          visibleLines.map((line) => {
            if (line.kind === "spacer") {
              return <Text key={line.key}> </Text>;
            }
            const color = line.kind === "error"
              ? theme.colors.error
              : line.kind === "info"
                ? theme.colors.dim
                : line.kind === "user"
                  ? theme.colors.hi
                  : theme.colors.text;
            const prefixColor = line.kind === "user"
              ? theme.colors.accent
              : line.kind === "error"
                ? theme.colors.error
                : theme.colors.dim;
            return (
              <Text key={line.key} wrap="truncate">
                <Text color={prefixColor}>{line.prefix}</Text>
                <Text color={color} bold={line.kind === "user"}>{line.text}</Text>
              </Text>
            );
          })
        )}
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text color={theme.colors.dim} wrap="truncate">
          <Text color={theme.colors.hi} bold>↑↓</Text>:scroll
          {status === "running" ? <> │ <Text color={theme.colors.hi} bold>x</Text>:stop</> : null}
          {" │ "}
          <Text color={theme.colors.hi} bold>Esc</Text>:back
        </Text>
      </Box>
    </Box>
  );
};
