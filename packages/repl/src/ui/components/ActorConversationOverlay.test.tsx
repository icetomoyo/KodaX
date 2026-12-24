import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ActorConversationOverlay, buildActorConversationLines } from "./ActorConversationOverlay.js";
import type { ClientActorView } from "../client-plane.js";
import { KeypressProvider } from "../contexts/KeypressContext.js";

const SAMPLE_VIEW: ClientActorView = {
  actor: {
    path: "/root/explorer-1",
    taskName: "explorer",
    kind: "internal",
    state: "active",
    parentPath: "/root",
    createdAt: 1_000,
    updatedAt: 71_000,
  },
  status: "done",
  items: [
    { id: "a1", type: "user", text: "Find A* pathfinding helpers" },
    { id: "a2", type: "info", text: "Running rg \"astar\"" },
    { id: "a3", type: "assistant", text: "Found 2 grid A* implementations." },
  ],
};

describe("ActorConversationOverlay", () => {
  it("projects actor items into wrapped display lines", () => {
    const lines = buildActorConversationLines(SAMPLE_VIEW, 80);
    expect(lines.some(l => l.kind === "user" && l.text.includes("Find A*"))).toBe(true);
    expect(lines.some(l => l.kind === "info" && l.text.includes("Running rg"))).toBe(true);
    expect(lines.some(l => l.kind === "assistant" && l.text.includes("Found 2"))).toBe(true);
  });

  it("drops terminal control sequences a child Agent wrote, so its output cannot retitle the terminal", () => {
    const view: ClientActorView = {
      ...SAMPLE_VIEW,
      items: [{ id: "x1", type: "assistant", text: "\x1b]0;pwned\x07done\n\x1b]52;c;aGk=\x1b\\next" }],
    };
    expect(buildActorConversationLines(view, 80).filter(l => l.kind === "assistant").map(l => l.text))
      .toEqual(["done", "next"]);
  });

  // Its keys are on the hint line, which reads the live key layers.
  it("renders header, path and conversation items", () => {
    const { lastFrame } = render(
      <KeypressProvider>
        <ActorConversationOverlay
          actorPath="/root/explorer-1"
          taskName="explorer"
          view={SAMPLE_VIEW}
          scrollOffset={0}
          width={90}
          height={20}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/◆ Subagent · explorer/);
    expect(frame).not.toMatch(/[╭╮╰╯]/);
    expect(frame).toContain("/root/explorer-1");
    expect(frame).toContain("Find A* pathfinding helpers");
    expect(frame).toContain("Found 2 grid A* implementations.");
  });

  it("renders a live spinner and duration while the subagent is running", () => {
    const runningView: ClientActorView = {
      ...SAMPLE_VIEW,
      actor: { ...SAMPLE_VIEW.actor, state: "running", createdAt: Date.now() - 12_000 },
      status: "running",
    };
    const { lastFrame, unmount } = render(
      <KeypressProvider>
        <ActorConversationOverlay
          actorPath="/root/explorer-1"
          taskName="explorer"
          view={runningView}
          scrollOffset={0}
          width={90}
          height={20}
        />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/running · 1\ds/);
    unmount();
  });
});
