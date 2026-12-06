import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import type { ClientHostDocument } from "../client-plane.js";
import { buildSessionListModel } from "./session-list-model.js";
import { SessionListPane } from "./SessionListPane.js";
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
});
