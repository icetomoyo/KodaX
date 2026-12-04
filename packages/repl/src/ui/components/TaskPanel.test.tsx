import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { TaskPanel, TaskPanelOverlay } from "./TaskPanel.js";
import { ShellOutputOverlay } from "./ShellOutputOverlay.js";
import { buildTaskPanelModel } from "./task-panel-model.js";

describe("TaskPanel and ShellOutputOverlay", () => {
  const sampleModel = buildTaskPanelModel({
    todos: [
      { id: "1", subject: "搭 Vite + TS 框架", status: "completed" },
      { id: "2", subject: "地图和砖墙", status: "in_progress" },
    ],
    agents: [
      { path: "/root/explorer", taskName: "explorer", state: "done", startedAt: 1000, endedAt: 71_000, summary: "找到 2 个实现" },
    ],
    backgroundShells: [
      { id: "sh_1", command: "npm run dev", outputFile: "/tmp/dev.log", startedAt: 1000, status: "running" },
      { id: "sh_2", command: "npm test", outputFile: "/tmp/test.log", startedAt: 1000, endedAt: 9000, status: "failed", exitCode: 1 },
    ],
    now: 80_000,
  });

  it("renders unified todos, subagents, and background shells in the 36-col right panel", () => {
    const { lastFrame } = render(
      <TaskPanel model={sampleModel} sessionTitle="坦克对战" focused selectedIndex={3} otherPendingSessions={2} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Sessions");
    expect(frame).toContain("● 2");
    expect(frame).toContain("+ New");
    expect(frame).toContain("Tasks 1/2");
    expect(frame).toContain("Subagents 1");
    expect(frame).toContain("explorer");
    expect(frame).toContain("Background 2");
    expect(frame).toContain("npm run dev");
    expect(frame).toContain("exit 1");
  });

  it("renders TaskPanelOverlay for narrow/inline terminals with stop/open hints", () => {
    const { lastFrame } = render(
      <TaskPanelOverlay model={sampleModel} selectedIndex={3} width={80} height={24} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Tasks & Background");
    expect(frame).toContain("Enter:open");
    expect(frame).toContain("x:stop");
    expect(frame).toContain("Esc:close");
  });

  it("renders ShellOutputOverlay with file lines and missing-file fallback", () => {
    const shell = sampleModel.shells[0]!;
    const okRender = render(
      <ShellOutputOverlay
        shell={shell}
        preview={{ exists: true, lines: ["VITE ready in 120ms", "Local: http://localhost:5173"], truncated: false }}
        scrollOffset={0}
        width={80}
        height={16}
      />,
    );
    expect(okRender.lastFrame() ?? "").toContain("VITE ready in 120ms");
    expect(okRender.lastFrame() ?? "").toContain("x:stop");

    const missingRender = render(
      <ShellOutputOverlay
        shell={sampleModel.shells[1]!}
        preview={{ exists: false, message: "Output file was cleaned up or is unavailable." }}
        scrollOffset={0}
        width={80}
        height={16}
      />,
    );
    expect(missingRender.lastFrame() ?? "").toContain("Output file was cleaned up or is unavailable.");
  });
});
