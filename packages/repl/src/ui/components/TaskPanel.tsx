/**
 * Right-side Task Panel (>=120 cols) and narrow/inline Task Panel Overlay (FEATURE_324 U12).
 *
 * Merges session todos (retained after Run ends), subagents (`actor.tree`),
 * and background shells (`backgroundShells`) into one keyboard-navigable list.
 */
import React from "react";
import { Box, ClickTarget, Text } from "../tui.js";
import { SYMBOLS, TASK_PANEL_WIDTH, useTheme } from "../themes/index.js";
import { Spinner, useSharedSpinnerTick } from "./LoadingIndicator.js";
import { formatActivityDuration, truncateTopBarTitle } from "../view-models/shell-chrome.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
import {
  type TaskPanelModel,
  type TaskPanelStatus,
} from "./task-panel-model.js";

export interface TaskPanelProps {
  readonly model: TaskPanelModel;
  readonly sessionTitle?: string;
  readonly focused: boolean;
  readonly selectedIndex: number;
  readonly width?: number;
  /** Rows the panel may take; the list scrolls with the selection when it does not fit. */
  readonly height?: number;
  /** Number of OTHER sessions currently waiting for user input (badge). */
  readonly otherPendingSessions?: number;
  /** A click on a row opens it, as Enter does. */
  readonly onActivateRow?: (rowIndex: number) => void;
  /** A click on "Sessions ›" opens the session list. */
  readonly onOpenSessions?: () => void;
  /** A click on "+ New" starts a new session. */
  readonly onNewSession?: () => void;
  /** A click on "Clear" dismisses finished background shells. */
  readonly onClearFinishedShells?: () => void;
}

function statusSymbol(status: TaskPanelStatus): string {
  switch (status) {
    case "running":
      return "●";
    case "done":
      return "✓";
    case "failed":
      return "✗";
    case "stopped":
      return "■";
  }
}

/**
 * Isolated live elapsed-time leaf for running panel rows. Subscribes only to the
 * shared spinner clock so `InkREPL` and `TaskPanel` do not re-render on ticks.
 */
const LiveRowDuration: React.FC<{
  readonly startedAt: number;
  readonly color?: string;
  readonly dimColor?: boolean;
  readonly suffix?: string;
}> = ({ startedAt, color, dimColor, suffix = "" }) => {
  useSharedSpinnerTick(true);
  return (
    <Text color={color} dimColor={dimColor}>
      {formatActivityDuration(Date.now() - startedAt)}
      {suffix}
    </Text>
  );
};

interface PanelLine {
  readonly key: string;
  /** The row this line belongs to; section headers and gaps have none. */
  readonly rowIndex?: number;
  readonly node: React.ReactNode;
}

/**
 * The lines to show when they do not all fit: a window around the selected
 * row, so moving the selection past the edge scrolls the list with it.
 */
export function windowTaskPanelLines<T extends { readonly rowIndex?: number }>(
  lines: readonly T[],
  selectedIndex: number | undefined,
  maxLines: number | undefined,
): readonly T[] {
  if (maxLines === undefined || lines.length <= maxLines) return lines;
  const budget = Math.max(1, maxLines);
  const first = selectedIndex === undefined ? -1 : lines.findIndex(line => line.rowIndex === selectedIndex);
  if (first < 0) return lines.slice(0, budget);
  let last = first;
  while (last + 1 < lines.length && lines[last + 1]!.rowIndex === selectedIndex) last += 1;
  const centered = first - Math.floor((budget - (last - first + 1)) / 2);
  const start = Math.max(0, Math.min(centered, lines.length - budget));
  return lines.slice(start, start + budget);
}

const TaskPanelRows: React.FC<{
  readonly model: TaskPanelModel;
  readonly focused: boolean;
  readonly selectedIndex: number;
  /** Rows the list may take; longer lists scroll with the selection. */
  readonly maxLines?: number;
  readonly onActivateRow?: (rowIndex: number) => void;
  readonly onClearFinishedShells?: () => void;
}> = ({ model, focused, selectedIndex, maxLines, onActivateRow, onClearFinishedShells }) => {
  const theme = useTheme();
  const isSelected = (index: number): boolean => focused && index === selectedIndex;
  const lines: PanelLine[] = [];
  let nextRowIndex = 0;
  const section = (key: string, label: string, count: React.ReactNode, action?: React.ReactNode): void => {
    lines.push({ key: `${key}-gap`, node: <Text> </Text> });
    lines.push({
      key: `${key}-header`,
      node: (
        <Box flexDirection="row" flexGrow={1}>
          <Box flexGrow={1} flexShrink={1} overflow="hidden">
            <Text wrap="truncate">
              <Text color={theme.colors.dim}>▾ {label} </Text>
              <Text color={theme.colors.hi} bold>{count}</Text>
            </Text>
          </Box>
          {action ? <Box flexShrink={0} marginLeft={1}>{action}</Box> : null}
        </Box>
      ),
    });
  };
  const pushFoldRow = (key: string, label: string): void => {
    const rowIndex = nextRowIndex++;
    const selected = isSelected(rowIndex);
    lines.push({
      key,
      rowIndex,
      node: (
        <Text wrap="truncate">
          <Text color={theme.colors.focus}>{selected ? `${SYMBOLS.selected} ` : "  "}</Text>
          <Text color={selected ? theme.colors.hi : theme.colors.dim} bold={selected} dimColor={!selected && !theme.colors.dim}>
            {label}
          </Text>
        </Text>
      ),
    });
  };

  if (model.todos.length > 0) {
    section("todo", "Tasks", `${model.todoStats?.completed ?? 0}/${model.todoStats?.total ?? model.todos.length}`);
    if (model.todoFoldRow) {
      pushFoldRow(
        "todo-completed-fold",
        model.todoFoldRow.expanded
          ? "▾ Hide earlier completed"
          : `▸ +${model.todoFoldRow.hiddenCount} earlier completed`,
      );
    }
    model.visibleTodos.forEach((item) => {
      const rowIndex = nextRowIndex++;
      const selected = isSelected(rowIndex);
      const icon = item.status === "completed" ? "✓" : item.status === "in_progress" ? "●" : "□";
      const iconColor = item.status === "in_progress" ? theme.colors.text : theme.colors.dim;
      const textColor = selected
        ? theme.colors.hi
        : item.status === "completed"
          ? theme.colors.dim
          : item.status === "in_progress"
            ? theme.colors.hi
            : theme.colors.text;
      lines.push({
        key: `todo-${item.id}`,
        rowIndex,
        node: (
          <Text wrap="truncate">
            <Text color={theme.colors.focus}>{selected ? SYMBOLS.selected : " "} </Text>
            <Text color={iconColor}>{icon} </Text>
            <Text color={textColor} bold={selected || item.status === "in_progress"} dimColor={!selected && item.status === "completed" && !theme.colors.dim}>
              {item.subject}
            </Text>
          </Text>
        ),
      });
    });
  }

  if (model.agents.length > 0) {
    section("agent", "Subagents", model.agents.length);
    const pushAgentRow = (agent: (typeof model.agents)[number]): void => {
      const rowIndex = nextRowIndex++;
      const selected = isSelected(rowIndex);
      const iconColor = agent.state === "failed"
        ? theme.colors.error
        : agent.state === "running"
          ? theme.colors.text
          : theme.colors.dim;
      lines.push({
        key: `agent-${agent.id}`,
        rowIndex,
        node: (
          <Box flexDirection="row" flexGrow={1}>
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text wrap="truncate">
                <Text color={theme.colors.focus}>{selected ? `${SYMBOLS.selected} ` : "  "}</Text>
                {agent.state === "running" ? (
                  <Text><Spinner color={theme.colors.text} /> </Text>
                ) : (
                  <Text color={iconColor}>{statusSymbol(agent.state)} </Text>
                )}
                <Text color={selected || agent.state === "running" ? theme.colors.hi : theme.colors.text} bold={selected || agent.state === "running"}>
                  {agent.taskName}
                </Text>
              </Text>
            </Box>
            <Box flexShrink={0} marginLeft={1}>
              {agent.liveStartedAt !== undefined ? (
                <LiveRowDuration startedAt={agent.liveStartedAt} color={theme.colors.dim} />
              ) : (
                <Text color={theme.colors.dim}>{agent.duration}</Text>
              )}
            </Box>
          </Box>
        ),
      });
      if (agent.summary) {
        lines.push({
          key: `agent-${agent.id}-summary`,
          rowIndex,
          node: (
            <Box paddingLeft={4}>
              <Text color={theme.colors.dim} wrap="truncate">{agent.summary}</Text>
            </Box>
          ),
        });
      }
    };

    model.runningAgents.forEach(pushAgentRow);
    if (model.visibleFinishedAgents.length > 0) {
      if (model.runningAgents.length > 0) {
        lines.push({
          key: "agent-finished-header",
          node: (
            <Text color={theme.colors.faint} wrap="truncate">
              {"  "}Finished {model.finishedAgentCount}
            </Text>
          ),
        });
      }
      model.visibleFinishedAgents.forEach(pushAgentRow);
      if (model.agentFoldRow) {
        pushFoldRow(
          "agent-finished-fold",
          model.agentFoldRow.expanded
            ? "▾ Hide finished"
            : `▸ +${model.agentFoldRow.hiddenCount} more finished`,
        );
      }
    }
  }

  if (model.shells.length > 0) {
    const clearAction = model.finishedShellCount > 0 && onClearFinishedShells ? (
      <ClickTarget onActivate={onClearFinishedShells}>
        <Text color={theme.colors.dim}>Clear</Text>
      </ClickTarget>
    ) : undefined;
    section("shell", "Background", model.shells.length, clearAction);

    const pushShellRow = (shell: (typeof model.shells)[number]): void => {
      const rowIndex = nextRowIndex++;
      const selected = isSelected(rowIndex);
      const isRunning = shell.status === "running";
      const iconColor = shell.status === "failed"
        ? theme.colors.error
        : isRunning
          ? theme.colors.text
          : theme.colors.dim;
      const commandLabel = shell.monitor ? `[monitor] ${shell.command}` : shell.command;
      const labelColor = selected || isRunning ? theme.colors.hi : theme.colors.dim;
      const durationColor = shell.status === "failed"
        ? theme.colors.error
        : isRunning
          ? theme.colors.dim
          : theme.colors.faint;
      lines.push({
        key: `shell-${shell.id}`,
        rowIndex,
        node: (
          <Box flexDirection="row" flexGrow={1}>
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text wrap="truncate">
                <Text color={theme.colors.focus}>{selected ? `${SYMBOLS.selected} ` : "  "}</Text>
                {isRunning ? (
                  <Text><Spinner color={theme.colors.text} /> </Text>
                ) : (
                  <Text color={iconColor} dimColor={!selected && shell.status !== "failed" && !theme.colors.dim}>{statusSymbol(shell.status)} </Text>
                )}
                <Text
                  color={labelColor}
                  bold={selected || isRunning}
                  dimColor={!selected && !isRunning && !theme.colors.dim}
                >
                  {commandLabel}
                </Text>
              </Text>
            </Box>
            <Box flexShrink={0} marginLeft={1}>
              {shell.liveStartedAt !== undefined ? (
                <LiveRowDuration
                  startedAt={shell.liveStartedAt}
                  color={durationColor}
                  dimColor={!selected && !isRunning && shell.status !== "failed" && !theme.colors.dim}
                />
              ) : (
                <Text color={durationColor} dimColor={!selected && !isRunning && shell.status !== "failed" && !theme.colors.dim}>
                  {shell.duration}
                  {shell.status === "failed" && shell.exitCode !== undefined ? ` exit ${shell.exitCode}` : ""}
                </Text>
              )}
            </Box>
          </Box>
        ),
      });
    };

    model.runningShells.forEach(pushShellRow);

    if (model.visibleFinishedShells.length > 0) {
      if (model.runningShells.length > 0) {
        lines.push({
          key: "shell-finished-header",
          node: (
            <Text color={theme.colors.faint} wrap="truncate">
              {"  "}Finished {model.finishedShellCount}
            </Text>
          ),
        });
      }
      model.visibleFinishedShells.forEach(pushShellRow);

      if (model.shellFoldRow) {
        pushFoldRow(
          "shell-finished-fold",
          model.shellFoldRow.expanded
            ? "▾ Hide finished"
            : `▸ +${model.shellFoldRow.hiddenCount} more finished`,
        );
      }
    }
  }

  const visible = windowTaskPanelLines(lines, focused ? selectedIndex : undefined, maxLines);
  return (
    <Box flexDirection="column" flexGrow={1}>
      {visible.map(line => (
        <ClickTarget
          key={line.key}
          flexShrink={0}
          backgroundColor={focused && line.rowIndex === selectedIndex ? theme.colors.band : undefined}
          onActivate={onActivateRow && line.rowIndex !== undefined ? () => onActivateRow(line.rowIndex!) : undefined}
        >
          {line.node}
        </ClickTarget>
      ))}
    </Box>
  );
};

export const TaskPanel: React.FC<TaskPanelProps> = ({
  model,
  sessionTitle,
  focused,
  selectedIndex,
  width = TASK_PANEL_WIDTH,
  height,
  otherPendingSessions = 0,
  onActivateRow,
  onOpenSessions,
  onNewSession,
  onClearFinishedShells,
}) => {
  const theme = useTheme();
  const displayTitle = sessionTitle ? truncateTopBarTitle(sessionTitle, Math.max(12, width - 14)) : "Current session";

  return (
    <Box
      flexDirection="column"
      width={Math.max(20, width - 1)}
      marginLeft={1}
      flexGrow={1}
      borderStyle="single"
      borderLeft
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={focused ? theme.colors.focus : theme.colors.dim}
      paddingX={1}
    >
      <Box flexDirection="row">
        <ClickTarget onActivate={onOpenSessions} flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.hi} bold>Sessions</Text>
            {otherPendingSessions > 0 ? (
              <Text color={theme.colors.focus} bold> ◆ {otherPendingSessions}</Text>
            ) : null}
            <Text color={theme.colors.dim}> ›</Text>
          </Text>
        </ClickTarget>
        <ClickTarget onActivate={onNewSession} flexShrink={0} marginLeft={1}>
          <Text color={theme.colors.text}>+ New</Text>
        </ClickTarget>
      </Box>
      <Box marginTop={0}>
        <Text color={theme.colors.dim} wrap="truncate">{displayTitle} · current</Text>
      </Box>
      <TaskPanelRows
        model={model}
        focused={focused}
        selectedIndex={selectedIndex}
        {...(height !== undefined ? { maxLines: Math.max(1, height - 2) } : {})}
        onActivateRow={onActivateRow}
        onClearFinishedShells={onClearFinishedShells}
      />
    </Box>
  );
};

export interface TaskPanelOverlayProps {
  readonly model: TaskPanelModel;
  readonly selectedIndex: number;
  readonly width: number;
  readonly height: number;
  /** A click on a row opens it, as Enter does. */
  readonly onActivateRow?: (rowIndex: number) => void;
  /** A click on "Clear" dismisses finished background shells. */
  readonly onClearFinishedShells?: () => void;
}

/** Full-height overlay for narrow (<120 col) and inline terminals. */
export const TaskPanelOverlay: React.FC<TaskPanelOverlayProps> = ({
  model,
  selectedIndex,
  width,
  height,
  onActivateRow,
  onClearFinishedShells,
}) => {
  const theme = useTheme();

  return (
    <OverlayFrame
      title="Tasks & Background"
      subject={model.summaryText || undefined}
      width={width}
      height={height}
    >
      {model.hasItems ? (
        <TaskPanelRows
          model={model}
          focused
          selectedIndex={selectedIndex}
          maxLines={overlayBodyRows(height)}
          onActivateRow={onActivateRow}
          onClearFinishedShells={onClearFinishedShells}
        />
      ) : (
        <Text color={theme.colors.dim}>No tasks, subagents, or background commands in this session.</Text>
      )}
    </OverlayFrame>
  );
};
