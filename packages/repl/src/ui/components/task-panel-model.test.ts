import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TASK_PANEL_MIN_TERMINAL_WIDTH, TASK_PANEL_WIDTH } from "../themes/layout.js";
import {
  buildTaskAgentsRefreshKey,
  buildTaskPanelModel,
  moveTaskPanelSelection,
  nextStickyScrollOffset,
  readShellOutputPreview,
  resolveTaskPanelSelection,
  shouldShowRightTaskPanel,
} from "./task-panel-model.js";

describe("task-panel-model", () => {
  it("merges todos, subagents, and background shells with running items first", () => {
    const now = 100_000;
    const model = buildTaskPanelModel({
      todos: [
        { id: "1", subject: "搭 Vite + TS 框架", status: "completed" },
        { id: "2", subject: "地图和砖墙", status: "in_progress", activeForm: "画地图" },
        { id: "3", subject: "敌人 AI", status: "pending" },
      ],
      agents: [
        { path: "/root/old", taskName: "old-audit", state: "done", startedAt: 20_000, endedAt: 50_000, summary: "Done" },
        { path: "/root/explorer", taskName: "explorer", state: "running", startedAt: 40_000, turnId: "t1", summary: "Searching A*" },
      ],
      backgroundShells: [
        { id: "sh_done", command: "npm test", outputFile: "/tmp/test.log", startedAt: 10_000, endedAt: 18_000, status: "failed", exitCode: 1 },
        { id: "sh_dev", command: "npm run dev", outputFile: "/tmp/dev.log", startedAt: 70_000, status: "running" },
      ],
      now,
    });

    expect(model.hasItems).toBe(true);
    expect(model.todoStats).toEqual({ completed: 1, total: 3 });
    expect(model.agents.map(a => a.taskName)).toEqual(["explorer", "old-audit"]);
    expect(model.shells.map(s => s.id)).toEqual(["sh_dev", "sh_done"]);
    expect(model.shells[1]).toMatchObject({ status: "failed", exitCode: 1, duration: "8.0s" });
    expect(model.rows.map(r => `${r.kind}:${r.id}`)).toEqual([
      "todo:1",
      "todo:2",
      "todo:3",
      "agent:/root/explorer",
      "agent:/root/old",
      "shell:sh_dev",
      "shell:sh_done",
    ]);
    expect(model.summaryText).toContain("Tasks 1/3");
    expect(model.summaryText).toContain("Agents 1/2");
    expect(model.summaryText).toContain("Bg 1/2");
  });

  it("gates right panel visibility on fullscreen viewport, non-welcome, width >= 120, and non-empty items", () => {
    expect(TASK_PANEL_WIDTH).toBe(36);
    expect(TASK_PANEL_MIN_TERMINAL_WIDTH).toBe(120);
    expect(shouldShowRightTaskPanel({
      isFullscreenViewport: true, isWelcomeScreen: false, terminalWidth: 120, hasItems: true,
    })).toBe(true);
    expect(shouldShowRightTaskPanel({
      isFullscreenViewport: true, isWelcomeScreen: false, terminalWidth: 119, hasItems: true,
    })).toBe(false);
    expect(shouldShowRightTaskPanel({
      isFullscreenViewport: true, isWelcomeScreen: true, terminalWidth: 140, hasItems: true,
    })).toBe(false);
    expect(shouldShowRightTaskPanel({
      isFullscreenViewport: false, isWelcomeScreen: false, terminalWidth: 140, hasItems: true,
    })).toBe(false);
    expect(shouldShowRightTaskPanel({
      isFullscreenViewport: true, isWelcomeScreen: false, terminalWidth: 140, hasItems: false,
    })).toBe(false);
  });

  it("reads local shell output files and reports a clear message when cleaned up", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kodax-shell-preview-"));
    try {
      const logFile = path.join(dir, "dev.log");
      writeFileSync(logFile, "line 1\nline 2\nline 3\n", "utf8");
      const ok = readShellOutputPreview(logFile, 2);
      expect(ok).toEqual({ exists: true, lines: ["line 2", "line 3"], truncated: true });

      const missing = readShellOutputPreview(path.join(dir, "gone.log"));
      expect(missing).toEqual({
        exists: false,
        message: "Output file was cleaned up or is unavailable.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips terminal control sequences so command output cannot retitle the terminal or write the clipboard", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kodax-task-panel-"));
    try {
      const logFile = path.join(dir, "evil.log");
      writeFileSync(
        logFile,
        "\x1b]0;pwned\x07title\n\x1b]52;c;aGk=\x1b\\clip\n\x9d0;c1\x9c\x1b[31mred\x1b[0m\tend\x07\n",
        "utf8",
      );
      expect(readShellOutputPreview(logFile)).toEqual({
        exists: true,
        lines: ["title", "clip", "red  end"],
        truncated: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads only the tail of a large output file", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kodax-task-panel-"));
    try {
      const logFile = path.join(dir, "big.log");
      const lines = Array.from({ length: 200_000 }, (_, index) => `line ${index}`);
      writeFileSync(logFile, `${lines.join("\n")}\n`, "utf8");
      const preview = readShellOutputPreview(logFile, 3, 64);
      expect(preview).toEqual({ exists: true, lines: ["line 199997", "line 199998", "line 199999"], truncated: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the error when the output file cannot be read for another reason", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kodax-task-panel-"));
    try {
      const preview = readShellOutputPreview(dir);
      expect(preview.exists).toBe(false);
      expect(preview.exists ? "" : preview.message).toMatch(/^Output file could not be read: /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the selection on the same task when the rows reorder", () => {
    const shell = (id: string, status: "running" | "done", startedAt: number) => ({
      id, command: id, outputFile: `/tmp/${id}.log`, startedAt, status, ...(status === "done" ? { endedAt: startedAt + 1 } : {}),
    });
    const before = buildTaskPanelModel({ todos: [], agents: [], backgroundShells: [shell("a", "running", 1), shell("b", "running", 2)] }).rows;
    // Newest running first: rows are [b, a]; moving up from "a" selects "b".
    const onB = moveTaskPanelSelection(before, { index: 1 }, -1);
    expect(before[resolveTaskPanelSelection(before, onB)]!.id).toBe("b");

    // "b" finishing moves it below a running "c"; the selection follows "b".
    const after = buildTaskPanelModel({ todos: [], agents: [], backgroundShells: [shell("a", "running", 1), shell("b", "done", 2), shell("c", "running", 3)] }).rows;
    expect(after[resolveTaskPanelSelection(after, onB)]!.id).toBe("b");

    // When the row goes away the selection stays in place, within the rows left.
    const gone = buildTaskPanelModel({ todos: [], agents: [], backgroundShells: [shell("a", "running", 1)] }).rows;
    expect(resolveTaskPanelSelection(gone, onB)).toBe(0);
  });

  it("folds finished background shells past 3 by default while keeping all running shells visible", () => {
    const running = (id: string, startedAt: number) => ({
      id, command: `run ${id}`, outputFile: `/tmp/${id}.log`, startedAt, status: "running" as const,
    });
    const done = (id: string, endedAt: number) => ({
      id, command: `done ${id}`, outputFile: `/tmp/${id}.log`, startedAt: endedAt - 1000, endedAt, status: "done" as const,
    });
    const shells = [
      running("r1", 100),
      running("r2", 200),
      done("d1", 10),
      done("d2", 20),
      done("d3", 30),
      done("d4", 40),
      done("d5", 50),
    ];

    const collapsed = buildTaskPanelModel({ todos: [], agents: [], backgroundShells: shells });
    expect(collapsed.runningShells.map(s => s.id)).toEqual(["r2", "r1"]);
    expect(collapsed.visibleFinishedShells.map(s => s.id)).toEqual(["d5", "d4", "d3"]);
    expect(collapsed.finishedShellCount).toBe(5);
    expect(collapsed.shellFoldRow).toEqual({
      kind: "shell_fold",
      id: "finished_shells_toggle",
      expanded: false,
      hiddenCount: 2,
    });
    expect(collapsed.rows.map(r => r.id)).toEqual(["r2", "r1", "d5", "d4", "d3", "finished_shells_toggle"]);

    const expanded = buildTaskPanelModel({
      todos: [], agents: [], backgroundShells: shells, finishedShellsExpanded: true,
    });
    expect(expanded.visibleFinishedShells.map(s => s.id)).toEqual(["d5", "d4", "d3", "d2", "d1"]);
    expect(expanded.shellFoldRow?.expanded).toBe(true);
    expect(expanded.shellFoldRow?.hiddenCount).toBe(0);
  });

  it("dismissedShellIds clears finished shells but never hides running shells", () => {
    const model = buildTaskPanelModel({
      todos: [],
      agents: [],
      backgroundShells: [
        { id: "r1", command: "npm run dev", outputFile: "/tmp/r1.log", startedAt: 100, status: "running" },
        { id: "d1", command: "npm test", outputFile: "/tmp/d1.log", startedAt: 50, endedAt: 60, status: "done" },
        { id: "f1", command: "npm lint", outputFile: "/tmp/f1.log", startedAt: 70, endedAt: 80, status: "failed", exitCode: 1 },
      ],
      dismissedShellIds: new Set(["r1", "d1", "f1"]),
    });

    expect(model.runningShells.map(s => s.id)).toEqual(["r1"]);
    expect(model.visibleFinishedShells).toEqual([]);
    expect(model.finishedShellCount).toBe(0);
    expect(model.rows.map(r => r.id)).toEqual(["r1"]);
  });

  it("buildTaskAgentsRefreshKey changes when subagents start or finish even on capped 150-item windows", () => {
    const cappedBase = Array.from({ length: 150 }, (_, index) => ({
      id: `item-${index}`,
      tool: index === 0 ? { name: "spawn_agent", status: "completed" } : { name: "bash", status: "completed" },
    }));
    const runs = [{ runId: "run-5", phase: "running" }];

    const beforeSpawn = buildTaskAgentsRefreshKey({
      childActivities: [],
      items: cappedBase,
      runs,
    });

    // Adding an ordinary bash tool that evicts an older item must not trigger an actor.tree refresh.
    const afterOrdinaryTool = buildTaskAgentsRefreshKey({
      childActivities: [],
      items: [
        ...cappedBase.slice(2),
        { id: "item-150", tool: { name: "bash", status: "completed" } },
        { id: "item-151", tool: { name: "read", status: "completed" } },
      ],
      runs,
    });
    expect(afterOrdinaryTool).not.toBe(beforeSpawn); // evicted the only old spawn_agent at index 0

    const steadyItems = Array.from({ length: 150 }, (_, index) => ({
      id: `steady-${index}`,
      tool: { name: "bash", status: "completed" },
    }));
    const steadyBefore = buildTaskAgentsRefreshKey({ childActivities: [], items: steadyItems, runs });
    const steadyAfter = buildTaskAgentsRefreshKey({
      childActivities: [],
      items: [...steadyItems.slice(1), { id: "steady-150", tool: { name: "read", status: "completed" } }],
      runs,
    });
    expect(steadyAfter).toBe(steadyBefore);

    // Spawning a subagent on a capped 150-item window changes the key immediately.
    const afterSpawn = buildTaskAgentsRefreshKey({
      childActivities: [],
      items: [...steadyItems.slice(1), { id: "steady-150", tool: { name: "spawn_agent", status: "completed" } }],
      runs,
    });
    expect(afterSpawn).not.toBe(steadyBefore);

    // Child activity appearing and completing both change the key; streaming detail churn does not.
    const withChildRunning = buildTaskAgentsRefreshKey({
      childActivities: [{ id: "child:/root/review-spec-a5", status: "running" }],
      items: [...steadyItems.slice(1), { id: "steady-150", tool: { name: "wait_agent", status: "running" } }],
      runs,
    });
    const withChildStillRunning = buildTaskAgentsRefreshKey({
      childActivities: [{ id: "child:/root/review-spec-a5", status: "running" }],
      items: [...steadyItems.slice(1), { id: "steady-150", tool: { name: "wait_agent", status: "running" } }],
      runs,
    });
    expect(withChildStillRunning).toBe(withChildRunning);

    const afterChildFinished = buildTaskAgentsRefreshKey({
      childActivities: [],
      items: [...steadyItems.slice(1), { id: "steady-150", tool: { name: "wait_agent", status: "running" } }],
      runs,
    });
    expect(afterChildFinished).not.toBe(withChildRunning);
  });

  it("populates liveStartedAt for running rows only when no deterministic clock is passed", () => {
    const deterministic = buildTaskPanelModel({
      todos: [],
      agents: [{ path: "/root/a", taskName: "a", state: "running", startedAt: 5000 }],
      backgroundShells: [{ id: "s1", command: "dev", outputFile: "/tmp/s1", startedAt: 6000, status: "running" }],
      now: 10_000,
    });
    expect(deterministic.agents[0]?.liveStartedAt).toBeUndefined();
    expect(deterministic.shells[0]?.liveStartedAt).toBeUndefined();

    const live = buildTaskPanelModel({
      todos: [],
      agents: [
        { path: "/root/a", taskName: "a", state: "running", startedAt: 5000 },
        { path: "/root/b", taskName: "b", state: "done", startedAt: 4000, endedAt: 8000 },
      ],
      backgroundShells: [
        { id: "s1", command: "dev", outputFile: "/tmp/s1", startedAt: 6000, status: "running" },
        { id: "s2", command: "done", outputFile: "/tmp/s2", startedAt: 4000, endedAt: 7000, status: "done" },
      ],
    });
    expect(live.agents[0]?.liveStartedAt).toBe(5000);
    expect(live.agents[1]?.liveStartedAt).toBeUndefined();
    expect(live.shells[0]?.liveStartedAt).toBe(6000);
    expect(live.shells[1]?.liveStartedAt).toBeUndefined();
  });

  it("nextStickyScrollOffset follows new tail lines only when the viewer was already at the bottom", () => {
    // First load always jumps to the bottom.
    expect(nextStickyScrollOffset({
      hadContent: false,
      prevTotal: 0,
      nextTotal: 40,
      viewportRows: 10,
      currentOffset: 0,
    })).toBe(30);

    // Already at bottom (30 === 40 - 10): follows growth to 55 -> offset 45.
    expect(nextStickyScrollOffset({
      hadContent: true,
      prevTotal: 40,
      nextTotal: 55,
      viewportRows: 10,
      currentOffset: 30,
    })).toBe(45);

    // User scrolled up to offset 12: keeps position while new lines arrive.
    expect(nextStickyScrollOffset({
      hadContent: true,
      prevTotal: 40,
      nextTotal: 55,
      viewportRows: 10,
      currentOffset: 12,
    })).toBe(12);

    // Clamps when content shrinks below the previous scroll offset.
    expect(nextStickyScrollOffset({
      hadContent: true,
      prevTotal: 40,
      nextTotal: 15,
      viewportRows: 10,
      currentOffset: 20,
    })).toBe(5);
  });

  it("folds finished subagents past 3 by default while keeping all running subagents visible", () => {
    const running = (name: string, startedAt: number) => ({
      path: `/root/${name}`, taskName: name, state: "running" as const, startedAt, turnId: `t-${name}`,
    });
    const done = (name: string, endedAt: number) => ({
      path: `/root/${name}`, taskName: name, state: "done" as const, startedAt: endedAt - 1000, endedAt, summary: `done ${name}`,
    });
    const agents = [
      running("r1", 100),
      running("r2", 200),
      done("d1", 10),
      done("d2", 20),
      done("d3", 30),
      done("d4", 40),
      done("d5", 50),
    ];

    const collapsed = buildTaskPanelModel({ todos: [], agents, backgroundShells: [] });
    expect(collapsed.runningAgents.map(a => a.taskName)).toEqual(["r2", "r1"]);
    expect(collapsed.visibleFinishedAgents.map(a => a.taskName)).toEqual(["d5", "d4", "d3"]);
    expect(collapsed.finishedAgentCount).toBe(5);
    expect(collapsed.agentFoldRow).toEqual({
      kind: "agent_fold",
      id: "finished_agents_toggle",
      expanded: false,
      hiddenCount: 2,
    });
    expect(collapsed.rows.map(r => r.id)).toEqual([
      "/root/r2",
      "/root/r1",
      "/root/d5",
      "/root/d4",
      "/root/d3",
      "finished_agents_toggle",
    ]);
    // Header total still reflects all 7 subagents.
    expect(collapsed.agents).toHaveLength(7);
    expect(collapsed.summaryText).toContain("Agents 2/7");

    const expanded = buildTaskPanelModel({
      todos: [],
      agents,
      backgroundShells: [],
      finishedAgentsExpanded: true,
    });
    expect(expanded.visibleFinishedAgents.map(a => a.taskName)).toEqual(["d5", "d4", "d3", "d2", "d1"]);
    expect(expanded.agentFoldRow).toEqual({
      kind: "agent_fold",
      id: "finished_agents_toggle",
      expanded: true,
      hiddenCount: 0,
    });
  });

  it("folds earlier completed todos past 3 while keeping recent completed and all active/pending todos visible", () => {
    const todos = [
      { id: "1", subject: "step 1", status: "completed" as const },
      { id: "2", subject: "step 2", status: "completed" as const },
      { id: "3", subject: "step 3", status: "completed" as const },
      { id: "4", subject: "step 4", status: "completed" as const },
      { id: "5", subject: "step 5", status: "completed" as const },
      { id: "6", subject: "step 6", status: "in_progress" as const },
      { id: "7", subject: "step 7", status: "pending" as const },
    ];

    const collapsed = buildTaskPanelModel({ todos, agents: [], backgroundShells: [] });
    expect(collapsed.completedTodoCount).toBe(5);
    expect(collapsed.visibleTodos.map(t => t.id)).toEqual(["3", "4", "5", "6", "7"]);
    expect(collapsed.todoFoldRow).toEqual({
      kind: "todo_fold",
      id: "completed_todos_toggle",
      expanded: false,
      hiddenCount: 2,
    });
    expect(collapsed.rows.map(r => r.id)).toEqual([
      "completed_todos_toggle",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(collapsed.todoStats).toEqual({ completed: 5, total: 7 });

    const expanded = buildTaskPanelModel({
      todos,
      agents: [],
      backgroundShells: [],
      completedTodosExpanded: true,
    });
    expect(expanded.visibleTodos.map(t => t.id)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(expanded.todoFoldRow).toEqual({
      kind: "todo_fold",
      id: "completed_todos_toggle",
      expanded: true,
      hiddenCount: 0,
    });
  });
});
