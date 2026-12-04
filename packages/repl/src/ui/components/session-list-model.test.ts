import { describe, expect, it } from "vitest";
import type { ClientHostDocument } from "../client-plane.js";
import {
  buildSessionListModel,
  countOtherPendingSessions,
  formatRelativeTime,
} from "./session-list-model.js";

const NOW = Date.parse("2026-12-05T02:00:00.000Z");

const DOC: ClientHostDocument = {
  sessions: [
    {
      id: "s-current",
      title: "Tank game",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/tank",
      archived: false,
      lastMessageAt: "2026-12-05T01:59:00.000Z",
    },
    {
      id: "s-pending",
      title: "Personal blog",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/tank",
      archived: false,
      lastMessageAt: "2026-12-05T01:58:00.000Z",
    },
    {
      id: "s-idle-same",
      title: "Fix auth tests",
      gitRoot: "/home/dev/tank",
      executionCwd: "/home/dev/tank",
      archived: false,
      lastRun: {
        runId: "r-old",
        status: "completed",
        endedAt: "2026-12-05T01:00:00.000Z",
        summary: "24 tests passing",
      },
    },
    {
      id: "s-other-project",
      title: "API service",
      gitRoot: "/home/dev/api",
      executionCwd: "/home/dev/api",
      archived: false,
      lastRun: {
        runId: "r-api",
        status: "completed",
        endedAt: "2026-12-05T00:00:00.000Z",
        summary: "Updated OpenAPI spec",
      },
    },
    {
      id: "s-archived",
      title: "Old archived",
      gitRoot: "/home/dev/tank",
      archived: true,
    },
    {
      id: "s-side",
      title: "Side chat",
      gitRoot: "/home/dev/tank",
      archived: false,
      sideChat: { parentSessionId: "s-current", boundary: null },
    },
  ],
  runs: [
    { id: "r-live", sessionId: "s-current", phase: "running" },
  ],
  interactions: [
    {
      kind: "permission",
      requestId: "req-1",
      sessionId: "s-pending",
      runId: "r-pend",
      createdAt: "2026-12-05T01:58:00.000Z",
      options: {
        toolName: "bash",
        inputPreview: "rm -rf dist",
        reason: "Clean dist before rebuild",
        grantSuggestions: [{ id: "g-1", kind: "session", label: "Allow bash in session" }],
      },
    },
  ],
};

describe("session-list-model", () => {
  it("groups Needs you first, filters side/archived and scopes to current project by default", () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: NOW,
    });

    expect(model.totalCount).toBe(3);
    expect(model.needsYou.map(i => i.session.id)).toEqual(["s-pending"]);
    expect(model.running.map(i => i.session.id)).toEqual(["s-current"]);
    expect(model.idle.map(i => i.session.id)).toEqual(["s-idle-same"]);
    expect(model.rows.map(i => i.session.id)).toEqual(["s-pending", "s-current", "s-idle-same"]);

    const pending = model.needsYou[0]!;
    expect(pending.timeLabel).toBe("2m");
    expect(pending.interactionPreview?.headline).toBe("Approve bash: rm -rf dist?");
    expect(pending.interactionPreview?.actions.map(a => `${a.key}:${a.label}`)).toEqual([
      "1:Allow once",
      "2:Allow in session",
      "3:Deny",
    ]);

    expect(model.idle[0]!.summaryText).toBe("24 tests passing");
    expect(model.idle[0]!.timeLabel).toBe("1h");
  });

  it("includes other projects when showAllProjects is true", () => {
    const all = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: true,
      homeDir: "/home/dev",
      now: NOW,
    });
    expect(all.totalCount).toBe(4);
    expect(all.idle.map(i => i.session.id)).toEqual(["s-idle-same", "s-other-project"]);
  });

  it("counts other pending sessions in the same project", () => {
    expect(countOtherPendingSessions(DOC, "s-current", "/home/dev/tank")).toBe(1);
    expect(countOtherPendingSessions(DOC, "s-pending", "/home/dev/tank")).toBe(0);
    expect(countOtherPendingSessions(DOC, "s-current", "/home/dev/api")).toBe(0);
  });

  it("formats relative time labels cleanly", () => {
    expect(formatRelativeTime(NOW - 20_000, NOW)).toBe("now");
    expect(formatRelativeTime(NOW - 180_000, NOW)).toBe("3m");
    expect(formatRelativeTime(NOW - 7_200_000, NOW)).toBe("2h");
    expect(formatRelativeTime(NOW - 172_800_000, NOW)).toBe("2d");
  });
});
