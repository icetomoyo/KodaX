import React from "react";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import renderToString from "../../tui/substrate/ink/render-to-string.js";
import {
  Box,
  Text,
  PointerRegionProvider,
  createPointerRegionRegistry,
  render as renderTui,
} from "../../tui/index.js";
import { FullscreenLayout } from "../../tui/components/FullscreenLayout.js";
import { TaskPanel, TaskPanelOverlay, windowTaskPanelLines } from "./TaskPanel.js";
import { ShellOutputOverlay } from "./ShellOutputOverlay.js";
import { TopBar } from "./ShellChrome.js";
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

  it("maps clicks on '+ New' and 'Sessions ›' to their callbacks in the right panel", async () => {
    const registry = createPointerRegionRegistry();
    const onOpenSessions = vi.fn();
    const onNewSession = vi.fn();
    const chunks: string[] = [];
    const stdout = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 140,
      rows: 24,
      write: (chunk: string) => {
        chunks.push(String(chunk));
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode: () => undefined,
      resume: () => undefined,
      pause: () => undefined,
      ref: () => undefined,
      unref: () => undefined,
      hasRef: () => false,
    }) as unknown as NodeJS.ReadStream;

    const instance = renderTui(
      <PointerRegionProvider value={registry}>
        <Box flexDirection="column" width={140} flexGrow={1}>
          <FullscreenLayout
            width={140}
            top={<TopBar title="你好" cwd="~/demo" usage={{ current: "70k", window: "1.0M", worker: false }} />}
            topRows={1}
            right={
              <TaskPanel
                model={sampleModel}
                sessionTitle="你好"
                focused={false}
                selectedIndex={0}
                width={36}
                height={23}
                otherPendingSessions={2}
                onOpenSessions={onOpenSessions}
                onNewSession={onNewSession}
              />
            }
            rightWidth={36}
            scrollable={<Text>transcript</Text>}
            bottom={<Text>footer</Text>}
            viewportHeight={22}
          />
        </Box>
      </PointerRegionProvider>,
      { stdout, stdin, debug: true },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const plain = chunks.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      const headerLine = plain.split("\n")[1] ?? "";
      const newCol = headerLine.indexOf("+ New") + 1;
      const sessionsCol = headerLine.indexOf("Sessions") + 1;
      expect(newCol).toBeGreaterThan(104);
      expect(sessionsCol).toBeGreaterThan(104);

      for (let col = newCol; col < newCol + "+ New".length; col += 1) {
        registry.targetAt(2, col)?.();
      }
      expect(onNewSession).toHaveBeenCalledTimes("+ New".length);
      expect(onOpenSessions).not.toHaveBeenCalled();

      registry.targetAt(2, sessionsCol)?.();
      expect(onOpenSessions).toHaveBeenCalledTimes(1);
    } finally {
      instance.unmount();
    }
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

  it("folds finished background shells past 3, exposes clickable Clear, and toggles fold row", async () => {
    const model = buildTaskPanelModel({
      todos: [],
      agents: [],
      backgroundShells: [
        { id: "r1", command: "live-server", outputFile: "/tmp/r1.log", startedAt: 10_000, status: "running" },
        { id: "d1", command: "job-1", outputFile: "/tmp/d1.log", startedAt: 1_000, endedAt: 2_000, status: "done" },
        { id: "d2", command: "job-2", outputFile: "/tmp/d2.log", startedAt: 2_000, endedAt: 3_000, status: "done" },
        { id: "d3", command: "job-3", outputFile: "/tmp/d3.log", startedAt: 3_000, endedAt: 4_000, status: "done" },
        { id: "d4", command: "job-4", outputFile: "/tmp/d4.log", startedAt: 4_000, endedAt: 5_000, status: "done" },
      ],
      now: 12_000,
    });
    const registry = createPointerRegionRegistry();
    const onClear = vi.fn();
    const onActivateRow = vi.fn();
    const chunks: string[] = [];
    const stdout = Object.assign(new EventEmitter(), {
      columns: 40,
      rows: 20,
      isTTY: true,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
      read: () => null,
    }) as unknown as NodeJS.ReadStream;

    const instance = renderTui(
      <PointerRegionProvider value={registry}>
        <TaskPanel
          model={model}
          focused={false}
          selectedIndex={0}
          width={36}
          height={18}
          onActivateRow={onActivateRow}
          onClearFinishedShells={onClear}
        />
      </PointerRegionProvider>,
      { stdout, stdin, debug: true },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const lines = chunks.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
      const plain = lines.join("\n");
      expect(plain).toContain("live-server");
      expect(plain).toContain("Finished 4");
      expect(plain).toContain("job-4");
      expect(plain).toContain("job-3");
      expect(plain).toContain("job-2");
      expect(plain).not.toContain("job-1");
      expect(plain).toContain("▸ +1 more finished");

      const clearRow = lines.findIndex((line) => line.includes("Background") && line.includes("Clear"));
      expect(clearRow).toBeGreaterThanOrEqual(0);
      registry.targetAt(clearRow + 1, lines[clearRow]!.indexOf("Clear") + 1)?.();
      expect(onClear).toHaveBeenCalledTimes(1);

      const foldRow = lines.findIndex((line) => line.includes("+1 more finished"));
      expect(foldRow).toBeGreaterThanOrEqual(0);
      registry.targetAt(foldRow + 1, lines[foldRow]!.indexOf("+1 more finished") + 1)?.();
      expect(onActivateRow).toHaveBeenCalledWith(4);
    } finally {
      instance.unmount();
    }
  });

  it("renders ShellOutputOverlay file link via BEL-terminated OSC 8 without leaking raw ]8;; text", () => {
    const shell = sampleModel.shells[0]!;
    const out = renderToString(
      <KeypressProvider>
        <ShellOutputOverlay
          shell={shell}
          preview={{ exists: true, lines: ["ready"], truncated: false }}
          scrollOffset={0}
          width={80}
          height={12}
        />
      </KeypressProvider>,
      { columns: 80 },
    );
    const visible = out
      .replace(/\x1b\]8;[^\x07]*\x07/g, "")
      .replace(/\x1b\[[0-9;]*m/g, "");
    expect(visible).not.toContain("]8;;");
    expect(out).toContain("\x1b]8;");
  });

  it("folds earlier completed todos and finished subagents while preserving aligned row indices", async () => {
    const model = buildTaskPanelModel({
      todos: [
        { id: "t1", subject: "old-step-1", status: "completed" },
        { id: "t2", subject: "old-step-2", status: "completed" },
        { id: "t3", subject: "done-step-3", status: "completed" },
        { id: "t4", subject: "done-step-4", status: "completed" },
        { id: "t5", subject: "done-step-5", status: "completed" },
        { id: "t6", subject: "active-step-6", status: "in_progress" },
      ],
      agents: [
        { path: "/root/live", taskName: "live-agent", state: "running", startedAt: 5000, turnId: "turn-1" },
        { path: "/root/a1", taskName: "old-agent-1", state: "done", startedAt: 100, endedAt: 1000 },
        { path: "/root/a2", taskName: "done-agent-2", state: "done", startedAt: 200, endedAt: 2000 },
        { path: "/root/a3", taskName: "done-agent-3", state: "done", startedAt: 300, endedAt: 3000 },
        { path: "/root/a4", taskName: "done-agent-4", state: "done", startedAt: 400, endedAt: 4000 },
      ],
      backgroundShells: [],
      now: 10_000,
    });

    const registry = createPointerRegionRegistry();
    const onActivateRow = vi.fn();
    const chunks: string[] = [];
    const stdout = Object.assign(new EventEmitter(), {
      columns: 40,
      rows: 26,
      isTTY: true,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
      read: () => null,
    }) as unknown as NodeJS.ReadStream;

    const instance = renderTui(
      <PointerRegionProvider value={registry}>
        <TaskPanel
          model={model}
          focused={false}
          selectedIndex={0}
          width={36}
          height={24}
          onActivateRow={onActivateRow}
        />
      </PointerRegionProvider>,
      { stdout, stdin, debug: true },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const lines = chunks.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
      const plain = lines.join("\n");
      expect(plain).toContain("Tasks 5/6");
      expect(plain).toContain("▸ +2 earlier completed");
      expect(plain).not.toContain("old-step-1");
      expect(plain).toContain("done-step-5");
      expect(plain).toContain("active-step-6");
      expect(plain).toContain("Subagents 5");
      expect(plain).toContain("live-agent");
      expect(plain).toContain("Finished 4");
      expect(plain).toContain("done-agent-4");
      expect(plain).not.toContain("old-agent-1");
      expect(plain).toContain("▸ +1 more finished");

      const todoFoldRow = lines.findIndex((line) => line.includes("+2 earlier completed"));
      expect(todoFoldRow).toBeGreaterThanOrEqual(0);
      registry.targetAt(todoFoldRow + 1, lines[todoFoldRow]!.indexOf("+2 earlier completed") + 1)?.();
      expect(onActivateRow).toHaveBeenCalledWith(0);

      const agentFoldRow = lines.findIndex((line) => line.includes("+1 more finished"));
      expect(agentFoldRow).toBeGreaterThanOrEqual(0);
      const expectedAgentFoldIndex = model.rows.findIndex((r) => r.kind === "agent_fold");
      registry.targetAt(agentFoldRow + 1, lines[agentFoldRow]!.indexOf("+1 more finished") + 1)?.();
      expect(onActivateRow).toHaveBeenCalledWith(expectedAgentFoldIndex);
    } finally {
      instance.unmount();
    }
  });
});
