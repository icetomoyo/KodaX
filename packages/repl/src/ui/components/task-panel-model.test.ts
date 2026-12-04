import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TASK_PANEL_MIN_TERMINAL_WIDTH,
  TASK_PANEL_WIDTH,
  buildTaskPanelModel,
  readShellOutputPreview,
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
});
