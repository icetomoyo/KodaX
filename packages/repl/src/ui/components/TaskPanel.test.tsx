import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { TaskPanel, TaskPanelOverlay, windowTaskPanelLines } from "./TaskPanel.js";
import { ShellOutputOverlay } from "./ShellOutputOverlay.js";
import { buildTaskPanelModel } from "./task-panel-model.js";
import { KeypressProvider } from "../contexts/KeypressContext.js";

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
    expect(frame).toContain("◆ 2");
    expect(frame).toContain("+ New");
    expect(frame).toContain("Tasks 1/2");
    expect(frame).toContain("Subagents 1");
    expect(frame).toContain("explorer");
    expect(frame).toContain("Background 2");
    expect(frame).toContain("npm run dev");
    expect(frame).toContain("exit 1");
  });

  it("scrolls a list taller than the panel so the selected row stays in view", () => {
    const many = buildTaskPanelModel({
      todos: Array.from({ length: 30 }, (_, i) => ({ id: String(i), subject: `step ${i}`, status: "pending" as const })),
      agents: [],
      backgroundShells: [],
    });
    const { lastFrame } = render(<TaskPanel model={many} focused selectedIndex={25} height={12} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("❯ □ step 25");
    expect(frame).not.toContain("step 0");
  });

  it("windows lines around the selected row and keeps all of a multi-line row", () => {
    const lines = [
      { key: "h" }, { key: "a", rowIndex: 0 }, { key: "b", rowIndex: 1 }, { key: "b2", rowIndex: 1 },
      { key: "c", rowIndex: 2 }, { key: "d", rowIndex: 3 },
    ];
    expect(windowTaskPanelLines(lines, 1, 10)).toBe(lines);
    expect(windowTaskPanelLines(lines, 1, 3).map(line => line.key)).toEqual(["b", "b2", "c"]);
    expect(windowTaskPanelLines(lines, 3, 3).map(line => line.key)).toEqual(["b2", "c", "d"]);
    expect(windowTaskPanelLines(lines, undefined, 2).map(line => line.key)).toEqual(["h", "a"]);
  });

  // The overlays' keys are on the hint line, which reads the live key layers.
  it("renders TaskPanelOverlay for narrow/inline terminals", () => {
    const { lastFrame } = render(
      <KeypressProvider>
        <TaskPanelOverlay model={sampleModel} selectedIndex={3} width={80} height={24} />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("◆ Tasks & Background");
    expect(frame).not.toMatch(/[╭╮╰╯]/);
  });

  it("renders ShellOutputOverlay with file lines and missing-file fallback", () => {
    const shell = sampleModel.shells[0]!;
    const okRender = render(
      <KeypressProvider>
        <ShellOutputOverlay
          shell={shell}
          preview={{ exists: true, lines: ["VITE ready in 120ms", "Local: http://localhost:5173"], truncated: false }}
          scrollOffset={0}
          width={80}
          height={16}
        />
      </KeypressProvider>,
    );
    const okFrame = okRender.lastFrame() ?? "";
    expect(okFrame).toContain("VITE ready in 120ms");
    expect(okFrame).toMatch(/◆ Shell Output · npm run dev/);
    expect(okFrame).not.toMatch(/[╭╮╰╯]/);

    const missingRender = render(
      <KeypressProvider>
        <ShellOutputOverlay
          shell={sampleModel.shells[1]!}
          preview={{ exists: false, message: "Output file was cleaned up or is unavailable." }}
          scrollOffset={0}
          width={80}
          height={16}
        />
      </KeypressProvider>,
    );
    expect(missingRender.lastFrame() ?? "").toContain("Output file was cleaned up or is unavailable.");
  });
});
