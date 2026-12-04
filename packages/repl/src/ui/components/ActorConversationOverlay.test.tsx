import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ActorConversationOverlay, buildActorConversationLines } from "./ActorConversationOverlay.js";
import type { ClientActorView } from "../client-plane.js";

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

  it("renders header, path, conversation items, and footer controls", () => {
    const { lastFrame } = render(
      <ActorConversationOverlay
        actorPath="/root/explorer-1"
        taskName="explorer"
        view={SAMPLE_VIEW}
        scrollOffset={0}
        width={90}
        height={20}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Subagent");
    expect(frame).toContain("explorer");
    expect(frame).toContain("/root/explorer-1");
    expect(frame).toContain("Find A* pathfinding helpers");
    expect(frame).toContain("Found 2 grid A* implementations.");
    expect(frame).toContain("Esc:back");
  });

  it("shows stop hint only while running", () => {
    const { lastFrame } = render(
      <ActorConversationOverlay
        actorPath="/root/explorer-1"
        taskName="explorer"
        view={{ ...SAMPLE_VIEW, status: "running", activeTurnId: "t1" }}
        scrollOffset={0}
        width={90}
        height={20}
      />,
    );
    expect(lastFrame() ?? "").toContain("x:stop");
  });
});
