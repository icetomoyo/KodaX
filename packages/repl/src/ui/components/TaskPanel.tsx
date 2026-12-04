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

const TaskPanelRows: React.FC<{
  readonly model: TaskPanelModel;
  readonly focused: boolean;
  readonly selectedIndex: number;
}> = ({ model, focused, selectedIndex }) => {
  const theme = useTheme();
  const todoStart = 0;
  const agentStart = model.todos.length;
  const shellStart = agentStart + model.agents.length;

  const isSelected = (index: number): boolean => focused && index === selectedIndex;

  return (
    <Box flexDirection="column" flexGrow={1}>
      {model.todos.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text wrap="truncate">
            <Text color={theme.colors.dim}>▾ Tasks </Text>
            <Text color={theme.colors.hi} bold>
              {model.todoStats?.completed ?? 0}/{model.todoStats?.total ?? model.todos.length}
            </Text>
          </Text>
          {model.todos.map((item, idx) => {
            const rowIndex = todoStart + idx;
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
            return (
              <Box key={item.id} flexDirection="row">
                <Text wrap="truncate">
                  <Text color={selected ? theme.colors.accent : iconColor}>
                    {selected ? "›" : " "} {icon}{" "}
                  </Text>
                  <Text color={textColor} bold={selected || item.status === "in_progress"} dimColor={!selected && item.status === "completed"}>
                    {item.subject}
                  </Text>
                </Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {model.agents.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text wrap="truncate">
            <Text color={theme.colors.dim}>▾ Subagents </Text>
            <Text color={theme.colors.hi} bold>{model.agents.length}</Text>
          </Text>
          {model.agents.map((agent, idx) => {
            const rowIndex = agentStart + idx;
            const selected = isSelected(rowIndex);
            const iconColor = agent.state === "failed"
              ? theme.colors.error
              : agent.state === "running"
                ? theme.colors.accent
                : theme.colors.dim;
            return (
              <Box key={agent.id} flexDirection="column">
                <Box flexDirection="row">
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
                {agent.summary ? (
                  <Box paddingLeft={4}>
                    <Text color={theme.colors.dim} wrap="truncate">{agent.summary}</Text>
                  </Box>
                ) : null}
              </Box>
            );
          })}
        </Box>
      ) : null}

      {model.shells.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text wrap="truncate">
            <Text color={theme.colors.dim}>▾ Background </Text>
            <Text color={theme.colors.hi} bold>{model.shells.length}</Text>
          </Text>
          {model.shells.map((shell, idx) => {
            const rowIndex = shellStart + idx;
            const selected = isSelected(rowIndex);
            const iconColor = shell.status === "failed"
              ? theme.colors.error
              : shell.status === "running"
                ? theme.colors.accent
                : theme.colors.dim;
            const commandLabel = shell.monitor ? `[monitor] ${shell.command}` : shell.command;
            return (
              <Box key={shell.id} flexDirection="row">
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
            );
          })}
        </Box>
      ) : null}
    </Box>
  );
};

export const TaskPanel: React.FC<TaskPanelProps> = ({
  model,
  sessionTitle,
  focused,
  selectedIndex,
  width = TASK_PANEL_WIDTH,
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
      <TaskPanelRows model={model} focused={focused} selectedIndex={selectedIndex} />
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
          <TaskPanelRows model={model} focused selectedIndex={selectedIndex} />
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
