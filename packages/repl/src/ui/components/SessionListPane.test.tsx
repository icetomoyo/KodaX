import React from "react";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  createPointerRegionRegistry,
  PointerRegionProvider,
  render as renderTui,
} from "../../tui/index.js";
import type { ClientHostDocument } from "../client-plane.js";
import { buildSessionListModel } from "./session-list-model.js";
import { SessionListPane, windowSessionListBlocks } from "./SessionListPane.js";
import { KeypressProvider } from "../contexts/KeypressContext.js";

const DOC: ClientHostDocument = {
  sessions: [
    {
      id: "s-pend",
      title: "Personal blog",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/blog",
      archived: false,
      lastMessageAt: "2026-12-05T01:58:00.000Z",
    },
    {
      id: "s-cur",
      title: "Tank game",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/tank",
      archived: false,
    },
    {
      id: "s-idle",
      title: "Auth tests",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/api",
      archived: false,
      lastRun: { runId: "r1", status: "completed", summary: "24 tests passing" },
    },
  ],
  runs: [{ id: "r-cur", sessionId: "s-cur", phase: "running" }],
  interactions: [
    {
      kind: "permission",
      requestId: "req-1",
      sessionId: "s-pend",
      runId: "r-p",
      createdAt: "2026-12-05T01:58:00.000Z",
      options: {
        toolName: "bash",
        inputPreview: "rm -rf dist",
        reason: "Clean dist before rebuild",
        grantSuggestions: [{ id: "g1", kind: "session", label: "Allow in session" }],
      },
    },
  ],
};

describe("SessionListPane", () => {
  it("renders grouped Needs you / Running / Idle sections and inline approval preview", () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });

    const { lastFrame } = render(
      <KeypressProvider>
        <SessionListPane
          model={model}
          selectedIndex={0}
          replyMode={false}
          replyField={{ text: "", cursor: 0 }}
          width={84}
          height={28}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Needs you 1");
    expect(frame).toContain("Running 1");
    expect(frame).toContain("Idle 1");
    expect(frame).toContain("Approve bash?");
    expect(frame).toContain("rm -rf dist");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("Allow in session");
    expect(frame).toContain("24 tests passing");
  });

  it("uses the shared overlay frame, not a rounded box", () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });
    const { lastFrame } = render(
      <KeypressProvider>
        <SessionListPane
          model={model}
          selectedIndex={1}
          replyMode={false}
          replyField={{ text: "", cursor: 0 }}
          width={84}
          height={28}
        />
      </KeypressProvider>,
    );
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines[0]).toMatch(/◆ Sessions · this project/);
    expect(lines[1]).toMatch(/^ ─{20,}/);
    expect(lines.join("\n")).not.toMatch(/[╭╮╰╯]/);
  });

  it("allows clicking unselected session rows as well as the selected row", async () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });
    const registry = createPointerRegionRegistry();
    const onActivateRow = vi.fn();
    const stdout = Object.assign(new PassThrough(), { columns: 84, rows: 28, isTTY: true });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const chunks: string[] = [];
    stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

    const instance = renderTui(
      <PointerRegionProvider value={registry}>
        <KeypressProvider>
          <SessionListPane
            model={model}
            selectedIndex={0}
            replyMode={false}
            replyField={{ text: "", cursor: 0 }}
            width={84}
            height={28}
            onActivateRow={onActivateRow}
          />
        </KeypressProvider>
      </PointerRegionProvider>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
      },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const plainLines = chunks.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
      const idleRowIndex = plainLines.findIndex((line) => line.includes("Auth tests"));
      expect(idleRowIndex).toBeGreaterThanOrEqual(0);
      const col = plainLines[idleRowIndex]!.indexOf("Auth tests") + 1;
      registry.targetAt(idleRowIndex + 1, col)?.();
      expect(onActivateRow).toHaveBeenCalledWith(2);
    } finally {
      instance.unmount();
    }
  });

  it("windows long session lists around the selected row and renders the / filter row", () => {
    const blocks = Array.from({ length: 12 }, (_, i) => ({
      key: `s-${i}`,
      rowIndex: i,
      height: 2,
      node: `row-${i}`,
    }));
    const topWindow = windowSessionListBlocks(blocks, 0, 8);
    expect(topWindow.total).toBe(24);
    expect(topWindow.visible.some((b) => b.rowIndex === 0)).toBe(true);
    expect(topWindow.visible.some((b) => b.rowIndex === 11)).toBe(false);

    const bottomWindow = windowSessionListBlocks(blocks, 11, 8);
    expect(bottomWindow.offset).toBeGreaterThan(0);
    expect(bottomWindow.visible.some((b) => b.rowIndex === 11)).toBe(true);
    expect(bottomWindow.visible.some((b) => b.rowIndex === 0)).toBe(false);

    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      filterQuery: "auth",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });
    const { lastFrame } = render(
      <KeypressProvider>
        <SessionListPane
          model={model}
          selectedIndex={0}
          replyMode={false}
          replyField={{ text: "", cursor: 0 }}
          filterMode
          filterField={{ text: "auth", cursor: 4 }}
          width={84}
          height={16}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/ auth");
    expect(frame).toContain("1/3");
    expect(frame).toContain("Auth tests");
    expect(frame).not.toContain("Personal blog");
  });

  it("hides inline approval actions on a narrow 48x12 viewport when wrapped preview would clip", () => {
    const longCommand = Array.from({ length: 18 }, (_, i) => `segment_${i}_extra_long_token`).join(" ");
    const narrowDoc: ClientHostDocument = {
      ...DOC,
      interactions: [{
        ...DOC.interactions[0]!,
        kind: "permission" as const,
        options: {
          toolName: "bash",
          inputPreview: longCommand,
          reason: "Run long command",
        },
      }],
    };
    const model = buildSessionListModel({
      doc: narrowDoc,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });
    const { lastFrame } = render(
      <KeypressProvider>
        <SessionListPane
          model={model}
          selectedIndex={0}
          replyMode={false}
          replyField={{ text: "", cursor: 0 }}
          width={48}
          height={12}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Preview exceeds viewport");
    expect(frame).not.toContain("Allow once");
  });

  it("hides inline approval actions on a 25-column pane so truncated options cannot be approved blindly", () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-cur",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: Date.parse("2026-12-05T02:00:00.000Z"),
    });
    const { lastFrame } = render(
      <KeypressProvider>
        <SessionListPane
          model={model}
          selectedIndex={0}
          replyMode={false}
          replyField={{ text: "", cursor: 0 }}
          width={25}
          height={14}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/Preview exc/);
    expect(frame).not.toContain("Allow once");
    expect(frame).not.toContain("Allow in session");
  });
});
