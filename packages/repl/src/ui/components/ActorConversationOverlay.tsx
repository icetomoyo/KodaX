/**
 * Scrollable conversation overlay for a child subagent (FEATURE_324 U13).
 *
 * Subscribes via `InkClientPlane.observeActor` (`view.subscribe` actor target)
 * and renders the child actor's turns, live progress, outputs, and errors.
 */
import React from "react";
import { Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner, useSharedSpinnerTick } from "./LoadingIndicator.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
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

/** Conversation rows the overlay shows at `height`; the actor line stays above them. */
export function actorConversationBodyRows(height: number): number {
  return overlayBodyRows(height, 1);
}

const LiveActorDuration: React.FC<{ readonly createdAt: number }> = ({ createdAt }) => {
  useSharedSpinnerTick(true);
  return <>{formatActivityDuration(Date.now() - createdAt)}</>;
};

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
  const bodyRows = actorConversationBodyRows(height);
  const contentWidth = Math.max(24, width - 4);
  const lines = buildActorConversationLines(view, contentWidth);
  const maxOffset = Math.max(0, lines.length - bodyRows);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const visibleLines = lines.slice(clampedOffset, clampedOffset + bodyRows);

  const status = view?.status ?? "running";
  const statusColor = status === "failed"
    ? theme.colors.error
    : status === "running"
      ? theme.colors.text
      : theme.colors.dim;
  const staticDuration = view && status !== "running"
    ? formatActivityDuration(view.actor.updatedAt - view.actor.createdAt)
    : undefined;

  return (
    <OverlayFrame
      title="Subagent"
      subject={view?.actor.taskName ?? taskName}
      status={(
        <Text color={statusColor}>
          {status === "running" ? <><Spinner color={theme.colors.text} /> </> : null}
          {status}
          {view && status === "running" ? (
            <> · <LiveActorDuration createdAt={view.actor.createdAt} /></>
          ) : staticDuration ? ` · ${staticDuration}` : ""}
        </Text>
      )}
      width={width}
      height={height}
      fixedRows={<Text color={theme.colors.dim} wrap="truncate">Actor: {actorPath}</Text>}
      scroll={{ offset: clampedOffset, viewport: bodyRows, total: lines.length }}
    >
      {error ? (
        <Text color={theme.colors.warning}>{error}</Text>
      ) : !view ? (
        <Text color={theme.colors.dim}>
          <Spinner color={theme.colors.text} /> Loading subagent conversation…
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
          const prefixColor = line.kind === "error" ? theme.colors.error : theme.colors.dim;
          return (
            <Text key={line.key} wrap="truncate">
              <Text color={prefixColor}>{line.prefix}</Text>
              <Text color={color} bold={line.kind === "user"}>{line.text}</Text>
            </Text>
          );
        })
      )}
    </OverlayFrame>
  );
};
