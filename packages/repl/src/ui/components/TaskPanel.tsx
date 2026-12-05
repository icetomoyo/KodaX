/**
 * Right-side Task Panel (>=120 cols) and narrow/inline Task Panel Overlay (FEATURE_324 U12).
 *
 * Merges session todos (retained after Run ends), subagents (`actor.tree`),
 * and background shells (`backgroundShells`) into one keyboard-navigable list.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner } from "./LoadingIndicator.js";
import { truncateTopBarTitle } from "../view-models/shell-chrome.js";
import {
  TASK_PANEL_WIDTH,
  type TaskPanelModel,
  type TaskPanelRow,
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
}> = ({ model, focused, selectedIndex, maxLines }) => {
  const theme = useTheme();
  const agentStart = model.todos.length;
  const shellStart = agentStart + model.agents.length;
  const isSelected = (index: number): boolean => focused && index === selectedIndex;
  const lines: PanelLine[] = [];
  const section = (key: string, label: string, count: React.ReactNode): void => {
    lines.push({ key: `${key}-gap`, node: <Text> </Text> });
    lines.push({
      key: `${key}-header`,
      node: (
        <Text wrap="truncate">
          <Text color={theme.colors.dim}>▾ {label} </Text>
          <Text color={theme.colors.hi} bold>{count}</Text>
        </Text>
      ),
    });
  };

  if (model.todos.length > 0) {
    section("todo", "Tasks", `${model.todoStats?.completed ?? 0}/${model.todoStats?.total ?? model.todos.length}`);
    model.todos.forEach((item, rowIndex) => {
      const selected = isSelected(rowIndex);
      const icon = item.status === "completed" ? "✓" : item.status === "in_progress" ? "●" : "□";
      const iconColor = item.status === "in_progress" ? theme.colors.accent : theme.colors.dim;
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
            <Text color={selected ? theme.colors.accent : iconColor}>
              {selected ? "›" : " "} {icon}{" "}
            </Text>
            <Text color={textColor} bold={selected || item.status === "in_progress"} dimColor={!selected && item.status === "completed"}>
              {item.subject}
            </Text>
          </Text>
        ),
      });
    });
  }

  if (model.agents.length > 0) {
    section("agent", "Subagents", model.agents.length);
    model.agents.forEach((agent, idx) => {
      const rowIndex = agentStart + idx;
      const selected = isSelected(rowIndex);
      const iconColor = agent.state === "failed"
        ? theme.colors.error
        : agent.state === "running"
          ? theme.colors.accent
          : theme.colors.dim;
      lines.push({
        key: `agent-${agent.id}`,
        rowIndex,
        node: (
          <Box flexDirection="row" flexGrow={1}>
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text wrap="truncate">
                <Text color={selected ? theme.colors.accent : iconColor}>{selected ? "› " : "  "}</Text>
                {agent.state === "running" ? (
                  <Text><Spinner color={theme.colors.accent} /> </Text>
                ) : (
                  <Text color={iconColor}>{statusSymbol(agent.state)} </Text>
                )}
                <Text color={selected || agent.state === "running" ? theme.colors.hi : theme.colors.text} bold={selected || agent.state === "running"}>
                  {agent.taskName}
                </Text>
              </Text>
            </Box>
            <Box flexShrink={0} marginLeft={1}>
              <Text color={theme.colors.dim}>{agent.duration}</Text>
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
    });
  }

  if (model.shells.length > 0) {
    section("shell", "Background", model.shells.length);
    model.shells.forEach((shell, idx) => {
      const rowIndex = shellStart + idx;
      const selected = isSelected(rowIndex);
      const iconColor = shell.status === "failed"
        ? theme.colors.error
        : shell.status === "running"
          ? theme.colors.accent
          : theme.colors.dim;
      const commandLabel = shell.monitor ? `[monitor] ${shell.command}` : shell.command;
      lines.push({
        key: `shell-${shell.id}`,
        rowIndex,
        node: (
          <Box flexDirection="row" flexGrow={1}>
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text wrap="truncate">
                <Text color={selected ? theme.colors.accent : iconColor}>{selected ? "› " : "  "}</Text>
                {shell.status === "running" ? (
                  <Text><Spinner color={theme.colors.accent} /> </Text>
                ) : (
                  <Text color={iconColor}>{statusSymbol(shell.status)} </Text>
                )}
                <Text color={selected || shell.status === "running" ? theme.colors.hi : theme.colors.text} bold={selected || shell.status === "running"}>
                  {commandLabel}
                </Text>
              </Text>
            </Box>
            <Box flexShrink={0} marginLeft={1}>
              <Text color={shell.status === "failed" ? theme.colors.error : theme.colors.dim}>
                {shell.duration}
                {shell.status === "failed" && shell.exitCode !== undefined ? ` exit ${shell.exitCode}` : ""}
              </Text>
            </Box>
          </Box>
        ),
      });
    });
  }

  const visible = windowTaskPanelLines(lines, focused ? selectedIndex : undefined, maxLines);
  return (
    <Box flexDirection="column" flexGrow={1}>
      {visible.map(line => <Box key={line.key} flexShrink={0}>{line.node}</Box>)}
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
      borderColor={focused ? theme.colors.accent : theme.colors.dim}
      paddingX={1}
    >
      <Box flexDirection="row">
        <Box flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.hi} bold>Sessions</Text>
            {otherPendingSessions > 0 ? (
              <Text color={theme.colors.accent} bold> ● {otherPendingSessions}</Text>
            ) : null}
            <Text color={theme.colors.dim}> ›</Text>
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text color={theme.colors.accent}>+ New</Text>
        </Box>
      </Box>
      <Box marginTop={0}>
        <Text color={theme.colors.dim} wrap="truncate">{displayTitle} · current</Text>
      </Box>
      <TaskPanelRows
        model={model}
        focused={focused}
        selectedIndex={selectedIndex}
        {...(height !== undefined ? { maxLines: Math.max(1, height - 2) } : {})}
      />
    </Box>
  );
};

export interface TaskPanelOverlayProps {
  readonly model: TaskPanelModel;
  readonly selectedIndex: number;
  readonly width: number;
  readonly height: number;
}

/** Full-height overlay for narrow (<120 col) and inline terminals. */
export const TaskPanelOverlay: React.FC<TaskPanelOverlayProps> = ({
  model,
  selectedIndex,
  width,
  height,
}) => {
  const theme = useTheme();
  const selectedRow: TaskPanelRow | undefined = model.rows[selectedIndex];
  const canStop = (selectedRow?.kind === "shell" && selectedRow.status === "running")
    || (selectedRow?.kind === "agent" && selectedRow.state === "running");
  const canOpen = selectedRow?.kind === "shell" || selectedRow?.kind === "agent";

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
            <Text color={theme.colors.accent} bold>◆ Tasks & Background</Text>
            {model.summaryText ? <Text color={theme.colors.dim}> │ {model.summaryText}</Text> : null}
          </Text>
        </Box>
      </Box>

      <Box flexDirection="column" flexGrow={1} overflowY="hidden">
        {model.hasItems ? (
          <TaskPanelRows model={model} focused selectedIndex={selectedIndex} maxLines={Math.max(1, height - 5)} />
        ) : (
          <Box marginTop={1}>
            <Text color={theme.colors.dim}>No tasks, subagents, or background commands in this session.</Text>
          </Box>
        )}
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text color={theme.colors.dim} wrap="truncate">
          <Text color={theme.colors.hi} bold>↑↓</Text>:select
          {canOpen ? <> │ <Text color={theme.colors.hi} bold>Enter</Text>:open</> : null}
          {canStop ? <> │ <Text color={theme.colors.hi} bold>x</Text>:stop</> : null}
          {" │ "}
          <Text color={theme.colors.hi} bold>Esc</Text>:close
        </Text>
      </Box>
    </Box>
  );
};
