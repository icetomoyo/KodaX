import { describe, expect, it } from "vitest";
import type { ClientHostDocument } from "../client-plane.js";
import {
  buildSessionListModel,
  countOtherPendingSessions,
  formatRelativeTime,
  isSessionPreviewFullyVisible,
  SESSION_PREVIEW_BODY_MAX_LINES,
  sessionListHints,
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
    expect(pending.interactionPreview?.headline).toBe("Approve bash?");
    expect(pending.interactionPreview?.body).toEqual(["rm -rf dist"]);
    expect(pending.summaryText).toBe("Approve bash? rm -rf dist");
    expect(pending.interactionPreview?.actions.map(a => `${a.key}:${a.label}`)).toEqual([
      "1:Allow once",
      "2:Allow in session",
      "3:Deny",
    ]);

    expect(model.idle[0]!.summaryText).toBe("24 tests passing");
    expect(model.idle[0]!.timeLabel).toBe("1h");
  });

  it("names the keys the session list takes for the selected row", () => {
    const model = buildSessionListModel({
      doc: DOC, currentSessionId: "s-current", currentProjectRoot: "/home/dev/tank",
      showAllProjects: false, homeDir: "/home/dev", now: NOW,
    });
    const pending = model.needsYou[0]!;
    expect(sessionListHints({ selected: pending, replyMode: false, showAllProjects: false, currentSessionTitle: "Tank game" })).toEqual([
      { key: "↑↓", label: "preview" },
      { key: "Enter", label: "open" },
      { key: "1-3", label: "approve" },
      { key: "/", label: "filter" },
      { key: "a", label: "all projects" },
      { key: "n", label: "new" },
      { key: "Esc", label: "back to Tank game" },
    ]);
    expect(sessionListHints({ selected: pending, replyMode: true, showAllProjects: false })).toEqual([
      { key: "Enter", label: "send" },
      { key: "Esc", label: "cancel reply" },
    ]);
    expect(sessionListHints({ selected: pending, replyMode: false, filterMode: true, showAllProjects: false })).toEqual([
      { key: "Enter", label: "done" },
      { key: "Esc", label: "clear filter" },
    ]);
  });

  it("filters sessions by full untruncated title, raw absolute path, summary, or id while tracking unfiltered count", () => {
    const longTitleDoc: ClientHostDocument = {
      ...DOC,
      sessions: [
        ...DOC.sessions,
        {
          id: "s-long",
          title: "Refactor authentication middleware and token rotation pipeline",
          gitRoot: "/home/dev/tank",
          executionCwd: "/home/dev/tank/services/auth-core",
          archived: false,
        },
      ],
    };
    const byTail = buildSessionListModel({
      doc: longTitleDoc,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: true,
      homeDir: "/home/dev",
      filterQuery: "rotation pipeline",
      now: NOW,
    });
    expect(byTail.totalCount).toBe(1);
    expect(byTail.unfilteredCount).toBe(5);
    expect(byTail.rows.map((row) => row.session.id)).toEqual(["s-long"]);

    const byFullPath = buildSessionListModel({
      doc: longTitleDoc,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: true,
      homeDir: "/home/dev",
      filterQuery: "/home/dev/tank/services/auth-core",
      now: NOW,
    });
    expect(byFullPath.rows.map((row) => row.session.id)).toEqual(["s-long"]);
  });

  it("disables direct approval and reply hints when a wrapped preview exceeds the viewport (Decision 16)", () => {
    const longCmd = "powershell -NoProfile -Command " + Array.from({ length: 16 }, (_, i) => `step_${i}_verification_payload`).join(" && ");
    const longDoc: ClientHostDocument = {
      ...DOC,
      interactions: [{
        ...DOC.interactions[0]!,
        kind: "permission" as const,
        options: {
          toolName: "bash",
          inputPreview: longCmd,
          reason: "Run multi-step check",
        },
      }],
    };
    const model = buildSessionListModel({
      doc: longDoc,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: NOW,
    });
    const pending = model.needsYou[0]!;
    expect(isSessionPreviewFullyVisible({ item: pending, width: 48, height: 12 })).toBe(false);
    expect(isSessionPreviewFullyVisible({ item: pending, width: 100, height: 32 })).toBe(true);

    const hiddenHints = sessionListHints({
      selected: pending,
      replyMode: false,
      previewFullyVisible: false,
      showAllProjects: false,
    });
    expect(hiddenHints.some((h) => h.label === "approve")).toBe(false);
    expect(hiddenHints.some((h) => h.label === "reply")).toBe(false);
    expect(hiddenHints.some((h) => h.key === "Enter" && h.label === "open")).toBe(true);
  });

  it("disables direct approval on an ultra-narrow 25-column pane where an action label cannot fit", () => {
    const model = buildSessionListModel({
      doc: DOC,
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: NOW,
    });
    const pending = model.needsYou[0]!;
    // "2 Allow in session" is 18 cols wide; a 25-col pane only leaves 16 cols for actions.
    expect(isSessionPreviewFullyVisible({ item: pending, width: 25, height: 12 })).toBe(false);
    expect(isSessionPreviewFullyVisible({ item: pending, width: 25 })).toBe(false);
    // At 36 cols with enough height, actions wrap across lines cleanly with every option visible.
    expect(isSessionPreviewFullyVisible({ item: pending, width: 36, height: 16 })).toBe(true);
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

  function previewFor(interaction: ClientHostDocument["interactions"][number]) {
    const model = buildSessionListModel({
      doc: { ...DOC, interactions: [interaction] },
      currentSessionId: "s-current",
      currentProjectRoot: "/home/dev/tank",
      showAllProjects: false,
      homeDir: "/home/dev",
      now: NOW,
    });
    return model.needsYou[0]!.interactionPreview!;
  }
  const base = { requestId: "req-2", sessionId: "s-pending", runId: "r-pend", createdAt: "2026-12-05T01:58:00.000Z" };

  it("shows the whole plan before it can be approved, and sends long ones to the full card", () => {
    const short = previewFor({ ...base, kind: "permission", options: { toolName: "exit_plan_mode", plan: "1. Add tests\r\n2. Fix bug" } });
    expect(short.body).toEqual(["1. Add tests", "2. Fix bug"]);
    expect(short.actions.length).toBeGreaterThan(0);

    const plan = Array.from({ length: SESSION_PREVIEW_BODY_MAX_LINES + 1 }, (_, i) => `step ${i}`).join("\n");
    const long = previewFor({ ...base, kind: "permission", options: { toolName: "exit_plan_mode", plan } });
    expect(long.actions).toEqual([]);
    expect(long.body).toHaveLength(SESSION_PREVIEW_BODY_MAX_LINES + 1);
    expect(long.body?.at(-1)).toBe("…");
  });

  it("offers no approval when there is nothing to review here", () => {
    const empty = previewFor({ ...base, kind: "permission", options: { toolName: "bash" } });
    expect(empty.actions).toEqual([]);
    expect(empty.detail).toMatch(/Enter/);
  });

  it("drops terminal control sequences from what another Session shows", () => {
    const preview = previewFor({
      ...base,
      kind: "permission",
      options: { toolName: "bash\x1b]0;x\x07", reason: "why\x9d0;c1\x9c", inputPreview: "\x1b]52;c;aGk=\x1b\\rm dist" },
    });
    expect(preview.headline).toBe("Approve bash?");
    expect(preview.detail).toBe("why");
    expect(preview.body).toEqual(["rm dist"]);
  });

  it("answers a question with the option value, and leaves multi-select to the full card", () => {
    const options = [{ label: "Use Vite", value: "vite" }, { label: "Use Webpack", value: "webpack" }];
    const single = previewFor({ ...base, kind: "question", options: { question: "Bundler?", options } });
    expect(single.actions.map(a => a.response)).toEqual([
      { kind: "question", answer: "vite" },
      { kind: "question", answer: "webpack" },
    ]);
    const multi = previewFor({ ...base, kind: "question", options: { question: "Bundlers?", options, multiSelect: true } });
    expect(multi.actions).toEqual([]);
    expect(multi.acceptsTextReply).toBe(false);
  });

  it("does not count a pending session that has no project in the badge", () => {
    const doc: ClientHostDocument = {
      ...DOC,
      sessions: [...DOC.sessions, { id: "s-loose", title: "Loose", archived: false }],
      interactions: [...DOC.interactions, { ...DOC.interactions[0]!, requestId: "req-loose", sessionId: "s-loose" }],
    };
    expect(countOtherPendingSessions(doc, "s-current", "/home/dev/tank")).toBe(1);
  });

  it("formats relative time labels cleanly", () => {
    expect(formatRelativeTime(NOW - 20_000, NOW)).toBe("now");
    expect(formatRelativeTime(NOW - 180_000, NOW)).toBe("3m");
    expect(formatRelativeTime(NOW - 7_200_000, NOW)).toBe("2h");
    expect(formatRelativeTime(NOW - 172_800_000, NOW)).toBe("2d");
  });
});
