/**
 * Pure view-model for the right Task Panel and narrow/inline Task Overlay (FEATURE_324 U12).
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { TodoItem } from "@kodax-ai/coding";
import type { ClientBackgroundShell } from "@kodax-ai/coding/client-contract";
import type { ClientTaskAgent } from "../client-plane.js";
import { formatActivityDuration } from "../view-models/shell-chrome.js";
import { toPlainTextLine } from "../utils/strip-ansi.js";
import { TASK_PANEL_MIN_TERMINAL_WIDTH } from "../themes/layout.js";

export type TaskPanelStatus = "running" | "done" | "failed" | "stopped";

/** Default number of earlier completed todos expanded before folding the rest. */
export const DEFAULT_VISIBLE_COMPLETED_TODOS = 3;
/** Default number of finished subagents expanded before folding the rest. */
export const DEFAULT_VISIBLE_FINISHED_AGENTS = 3;
/** Default number of finished background shells expanded before folding the rest. */
export const DEFAULT_VISIBLE_FINISHED_SHELLS = 3;

export interface TaskPanelTodoRow {
  readonly kind: "todo";
  readonly id: string;
  readonly subject: string;
  readonly status: TodoItem["status"];
  readonly activeForm?: string;
}

export interface TaskPanelAgentRow {
  readonly kind: "agent";
  readonly id: string;
  readonly path: string;
  readonly taskName: string;
  readonly state: TaskPanelStatus;
  readonly duration: string;
  /** Epoch ms for live running-duration ticks; omitted for finished rows or fixed-clock snapshots. */
  readonly liveStartedAt?: number;
  readonly turnId?: string;
  readonly summary?: string;
}

export interface TaskPanelShellRow {
  readonly kind: "shell";
  readonly id: string;
  readonly command: string;
  readonly monitor: boolean;
  readonly status: TaskPanelStatus;
  readonly duration: string;
  /** Epoch ms for live running-duration ticks; omitted for finished rows or fixed-clock snapshots. */
  readonly liveStartedAt?: number;
  readonly exitCode?: number;
  readonly outputFile: string;
}

export interface TaskPanelTodoFoldRow {
  readonly kind: "todo_fold";
  readonly id: "completed_todos_toggle";
  readonly expanded: boolean;
  readonly hiddenCount: number;
}

export interface TaskPanelAgentFoldRow {
  readonly kind: "agent_fold";
  readonly id: "finished_agents_toggle";
  readonly expanded: boolean;
  readonly hiddenCount: number;
}

export interface TaskPanelShellFoldRow {
  readonly kind: "shell_fold";
  readonly id: "finished_shells_toggle";
  readonly expanded: boolean;
  readonly hiddenCount: number;
}

export type TaskPanelRow =
  | TaskPanelTodoRow
  | TaskPanelTodoFoldRow
  | TaskPanelAgentRow
  | TaskPanelAgentFoldRow
  | TaskPanelShellRow
  | TaskPanelShellFoldRow;

export interface TaskPanelModel {
  readonly todos: readonly TaskPanelTodoRow[];
  readonly visibleTodos: readonly TaskPanelTodoRow[];
  readonly completedTodoCount: number;
  readonly todoFoldRow?: TaskPanelTodoFoldRow;
  readonly agents: readonly TaskPanelAgentRow[];
  readonly runningAgents: readonly TaskPanelAgentRow[];
  readonly visibleFinishedAgents: readonly TaskPanelAgentRow[];
  readonly finishedAgentCount: number;
  readonly agentFoldRow?: TaskPanelAgentFoldRow;
  readonly shells: readonly TaskPanelShellRow[];
  readonly runningShells: readonly TaskPanelShellRow[];
  readonly visibleFinishedShells: readonly TaskPanelShellRow[];
  readonly finishedShellCount: number;
  readonly shellFoldRow?: TaskPanelShellFoldRow;
  readonly rows: readonly TaskPanelRow[];
  readonly hasItems: boolean;
  readonly todoStats?: { readonly completed: number; readonly total: number };
  readonly runningCount: number;
  /** Compact 1-line summary for narrow TopBar and inline mode. */
  readonly summaryText: string;
}

export function buildTaskPanelModel(input: {
  readonly todos: readonly TodoItem[];
  readonly agents: readonly ClientTaskAgent[];
  readonly backgroundShells: readonly ClientBackgroundShell[];
  readonly dismissedShellIds?: ReadonlySet<string>;
  readonly completedTodosExpanded?: boolean;
  readonly finishedAgentsExpanded?: boolean;
  readonly finishedShellsExpanded?: boolean;
  readonly now?: number;
}): TaskPanelModel {
  const now = input.now ?? Date.now();
  const isLiveClock = input.now === undefined;

  const todos: TaskPanelTodoRow[] = input.todos.map(item => ({
    kind: "todo",
    id: item.id,
    subject: item.subject,
    status: item.status,
    ...(item.activeForm ? { activeForm: item.activeForm } : {}),
  }));
  const completedTodoIds = todos.filter(item => item.status === "completed").map(item => item.id);
  const completedTodoCount = completedTodoIds.length;
  const todosExpanded = input.completedTodosExpanded === true;
  const hiddenCompletedTodoCount = todosExpanded
    ? 0
    : Math.max(0, completedTodoCount - DEFAULT_VISIBLE_COMPLETED_TODOS);
  const hiddenCompletedTodoIds = hiddenCompletedTodoCount > 0
    ? new Set(completedTodoIds.slice(0, hiddenCompletedTodoCount))
    : undefined;
  const visibleTodos = hiddenCompletedTodoIds
    ? todos.filter(item => !hiddenCompletedTodoIds.has(item.id))
    : todos;
  const todoFoldRow: TaskPanelTodoFoldRow | undefined = completedTodoCount > DEFAULT_VISIBLE_COMPLETED_TODOS
    ? {
        kind: "todo_fold",
        id: "completed_todos_toggle",
        expanded: todosExpanded,
        hiddenCount: hiddenCompletedTodoCount,
      }
    : undefined;

  const sortedAgents = [...input.agents].sort((a, b) => {
    if (a.state === "running" && b.state !== "running") return -1;
    if (a.state !== "running" && b.state === "running") return 1;
    return (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
  });
  const agents: TaskPanelAgentRow[] = sortedAgents.map(agent => ({
    kind: "agent",
    id: agent.path,
    path: agent.path,
    taskName: agent.taskName,
    state: agent.state,
    duration: formatActivityDuration((agent.endedAt ?? now) - agent.startedAt),
    ...(isLiveClock && agent.state === "running" ? { liveStartedAt: agent.startedAt } : {}),
    ...(agent.turnId ? { turnId: agent.turnId } : {}),
    ...(agent.summary ? { summary: agent.summary.replace(/\s+/g, " ").trim() } : {}),
  }));
  const runningAgentsList = agents.filter(agent => agent.state === "running");
  const finishedAgentsList = agents.filter(agent => agent.state !== "running");
  const agentsExpanded = input.finishedAgentsExpanded === true;
  const visibleFinishedAgents = agentsExpanded || finishedAgentsList.length <= DEFAULT_VISIBLE_FINISHED_AGENTS
    ? finishedAgentsList
    : finishedAgentsList.slice(0, DEFAULT_VISIBLE_FINISHED_AGENTS);
  const agentFoldRow: TaskPanelAgentFoldRow | undefined = finishedAgentsList.length > DEFAULT_VISIBLE_FINISHED_AGENTS
    ? {
        kind: "agent_fold",
        id: "finished_agents_toggle",
        expanded: agentsExpanded,
        hiddenCount: finishedAgentsList.length - visibleFinishedAgents.length,
      }
    : undefined;

  const visibleRawShells = input.dismissedShellIds?.size
    ? input.backgroundShells.filter(shell => (shell.status ?? "running") === "running" || !input.dismissedShellIds!.has(shell.id))
    : input.backgroundShells;
  const sortedShells = [...visibleRawShells].sort((a, b) => {
    const aRunning = (a.status ?? "running") === "running";
    const bRunning = (b.status ?? "running") === "running";
    if (aRunning && !bRunning) return -1;
    if (!aRunning && bRunning) return 1;
    return (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
  });
  const shells: TaskPanelShellRow[] = sortedShells.map(shell => {
    const status: TaskPanelStatus = shell.status ?? "running";
    return {
      kind: "shell",
      id: shell.id,
      command: shell.command.replace(/\s+/g, " ").trim(),
      monitor: shell.monitor === true,
      status,
      duration: formatActivityDuration((shell.endedAt ?? now) - shell.startedAt),
      ...(isLiveClock && status === "running" ? { liveStartedAt: shell.startedAt } : {}),
      ...(shell.exitCode !== undefined ? { exitCode: shell.exitCode } : {}),
      outputFile: shell.outputFile,
    };
  });

  const runningShells = shells.filter(shell => shell.status === "running");
  const finishedShells = shells.filter(shell => shell.status !== "running");
  const finishedExpanded = input.finishedShellsExpanded === true;
  const visibleFinishedShells = finishedExpanded || finishedShells.length <= DEFAULT_VISIBLE_FINISHED_SHELLS
    ? finishedShells
    : finishedShells.slice(0, DEFAULT_VISIBLE_FINISHED_SHELLS);
  const shellFoldRow: TaskPanelShellFoldRow | undefined = finishedShells.length > DEFAULT_VISIBLE_FINISHED_SHELLS
    ? {
        kind: "shell_fold",
        id: "finished_shells_toggle",
        expanded: finishedExpanded,
        hiddenCount: finishedShells.length - visibleFinishedShells.length,
      }
    : undefined;

  const rows: TaskPanelRow[] = [
    ...(todoFoldRow ? [todoFoldRow] : []),
    ...visibleTodos,
    ...runningAgentsList,
    ...visibleFinishedAgents,
    ...(agentFoldRow ? [agentFoldRow] : []),
    ...runningShells,
    ...visibleFinishedShells,
    ...(shellFoldRow ? [shellFoldRow] : []),
  ];
  const todoStats = todos.length > 0 ? { completed: completedTodoCount, total: todos.length } : undefined;
  const runningAgents = runningAgentsList.length;
  const runningShellCount = runningShells.length;
  const runningCount = runningAgents + runningShellCount + todos.filter(item => item.status === "in_progress").length;

  const summaryParts: string[] = [];
  if (todoStats) summaryParts.push(`Tasks ${todoStats.completed}/${todoStats.total}`);
  if (agents.length > 0) summaryParts.push(runningAgents > 0 ? `Agents ${runningAgents}/${agents.length}` : `Agents ${agents.length}`);
  if (shells.length > 0) summaryParts.push(runningShellCount > 0 ? `Bg ${runningShellCount}/${shells.length}` : `Bg ${shells.length}`);

  return {
    todos,
    visibleTodos,
    completedTodoCount,
    ...(todoFoldRow ? { todoFoldRow } : {}),
    agents,
    runningAgents: runningAgentsList,
    visibleFinishedAgents,
    finishedAgentCount: finishedAgentsList.length,
    ...(agentFoldRow ? { agentFoldRow } : {}),
    shells,
    runningShells,
    visibleFinishedShells,
    finishedShellCount: finishedShells.length,
    ...(shellFoldRow ? { shellFoldRow } : {}),
    rows,
    hasItems: rows.length > 0,
    todoStats,
    runningCount,
    summaryText: summaryParts.join(" · "),
  };
}

/**
 * The selected row is held by identity: rows reorder as tasks finish, and a
 * selection held by position would make Enter or `x` act on a different task.
 * `index` is where the selection sits when its row goes away.
 */
export interface TaskPanelSelection {
  readonly key?: string;
  readonly index: number;
}

function taskPanelRowKey(row: TaskPanelRow): string {
  return `${row.kind}:${row.id}`;
}

export function resolveTaskPanelSelection(rows: readonly TaskPanelRow[], selection: TaskPanelSelection): number {
  if (rows.length === 0) return 0;
  const found = selection.key === undefined ? -1 : rows.findIndex(row => taskPanelRowKey(row) === selection.key);
  return found >= 0 ? found : Math.min(selection.index, rows.length - 1);
}

export function moveTaskPanelSelection(
  rows: readonly TaskPanelRow[],
  selection: TaskPanelSelection,
  delta: number,
): TaskPanelSelection {
  if (rows.length === 0) return { index: 0 };
  const index = Math.max(0, Math.min(rows.length - 1, resolveTaskPanelSelection(rows, selection) + delta));
  return { key: taskPanelRowKey(rows[index]!), index };
}

/**
 * Sticky-bottom scroll offset for live viewers (subagent conversation and
 * background shell output): follows newly appended lines when the user was
 * already at the bottom, and preserves manual scrollback otherwise.
 */
export function nextStickyScrollOffset(input: {
  readonly hadContent: boolean;
  readonly prevTotal: number;
  readonly nextTotal: number;
  readonly viewportRows: number;
  readonly currentOffset: number;
}): number {
  const prevMax = Math.max(0, input.prevTotal - input.viewportRows);
  const nextMax = Math.max(0, input.nextTotal - input.viewportRows);
  if (!input.hadContent || input.currentOffset >= prevMax) {
    return nextMax;
  }
  return Math.max(0, Math.min(input.currentOffset, nextMax));
}

const SUBAGENT_ACTIVITY_TOOLS: ReadonlySet<string> = new Set([
  "spawn_agent",
  "wait_agent",
  "send_input",
  "close_agent",
  "interrupt_agent",
  "resume_agent",
  "run_workflow",
]);

/**
 * Stable signature of signals that can change the Host `actor.tree` view.
 *
 * Unlike `clientView.items.length` (which plateaus at SESSION_VIEW_ITEM_LIMIT = 150
 * on long sessions) and `clientView.runs.length` (constant within one Run), this
 * tracks live child-activity membership/status, subagent-management tool calls,
 * and active Run identity/phase — triggering `actor.tree` immediately when
 * subagents start or finish while avoiding redundant RPCs on ordinary tool calls.
 */
export function buildTaskAgentsRefreshKey(input: {
  readonly childActivities?: ReadonlyArray<{ readonly id: string; readonly status?: string }>;
  readonly items?: ReadonlyArray<{
    readonly id: string;
    readonly tool?: { readonly name: string; readonly status?: string };
  }>;
  readonly runs?: ReadonlyArray<{ readonly runId: string; readonly phase: string }>;
}): string {
  const childPart = (input.childActivities ?? [])
    .map((child) => `${child.id}:${child.status ?? "running"}`)
    .sort()
    .join(",");

  let subagentToolCount = 0;
  let lastSubagentTool = "";
  for (const item of input.items ?? []) {
    if (item.tool && SUBAGENT_ACTIVITY_TOOLS.has(item.tool.name)) {
      subagentToolCount += 1;
      lastSubagentTool = `${item.id}:${item.tool.name}:${item.tool.status ?? ""}`;
    }
  }

  const runs = input.runs ?? [];
  const lastRun = runs.at(-1);
  const runPart = lastRun ? `${runs.length}:${lastRun.runId}:${lastRun.phase}` : "0";

  return `${runPart}|${childPart}|${subagentToolCount}:${lastSubagentTool}`;
}

export function shouldShowRightTaskPanel(options: {
  readonly isFullscreenViewport: boolean;
  readonly isWelcomeScreen: boolean;
  readonly terminalWidth: number;
  readonly hasItems: boolean;
}): boolean {
  return options.isFullscreenViewport
    && !options.isWelcomeScreen
    && options.terminalWidth >= TASK_PANEL_MIN_TERMINAL_WIDTH
    && options.hasItems;
}

export type ShellOutputPreview =
  | { readonly exists: true; readonly lines: readonly string[]; readonly truncated: boolean }
  | { readonly exists: false; readonly message: string };

/** How much of the file's end the viewer reads; a dev-server log can grow to gigabytes. */
const SHELL_OUTPUT_TAIL_BYTES = 512 * 1024;

function readFileTail(outputFile: string, tailBytes: number): { text: string; cut: boolean } {
  const fd = openSync(outputFile, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${outputFile} is not a regular file`);
    const size = stat.size;
    const length = Math.min(size, tailBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return { text: buffer.toString("utf8"), cut: length < size };
  } finally {
    closeSync(fd);
  }
}

/** Reads the tail of a local background shell's outputFile safely for viewing. */
export function readShellOutputPreview(
  outputFile: string,
  maxLines = 400,
  tailBytes = SHELL_OUTPUT_TAIL_BYTES,
): ShellOutputPreview {
  let tail: { text: string; cut: boolean };
  try {
    tail = readFileTail(outputFile, tailBytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? { exists: false, message: "Output file was cleaned up or is unavailable." }
      : { exists: false, message: `Output file could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const allLines = tail.text.replace(/\r\n?/g, "\n").split("\n");
  // A byte cut lands mid-line; that first fragment is not a real line.
  if (tail.cut) allLines.shift();
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const truncated = tail.cut || allLines.length > maxLines;
  return { exists: true, lines: allLines.slice(-maxLines).map(toPlainTextLine), truncated };
}
