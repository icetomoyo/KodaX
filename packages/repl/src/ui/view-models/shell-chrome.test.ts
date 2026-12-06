import { describe, expect, it } from "vitest";
import type { ShellStatus } from "../types.js";
import {
  activityStepKey,
  buildCompactionNote,
  buildComposerLabel,
  buildContextUsageView,
  buildHintKeys,
  buildRunMeter,
  formatActivityDuration,
  formatShellTokens,
  tildePath,
  truncateTopBarTitle,
} from "./shell-chrome.js";

const status = (overrides: Partial<ShellStatus> = {}): ShellStatus => ({
  permissionMode: "accept-edits",
  model: "deepseek-flash",
  ...overrides,
});

const usage = (currentTokens: number, extra: Partial<NonNullable<ShellStatus["contextUsage"]>> = {}) => ({
  contextUsage: { currentTokens, contextWindow: 1_000_000, triggerPercent: 75, effectiveTriggerTokens: 750_000, ...extra },
});

describe("formatShellTokens", () => {
  it("drops the decimal once a count reaches tens of thousands", () => {
    expect(formatShellTokens(950)).toBe("950");
    expect(formatShellTokens(9_540)).toBe("9.5k");
    expect(formatShellTokens(41_300)).toBe("41k");
    expect(formatShellTokens(1_000_000)).toBe("1.0M");
  });
});

describe("buildContextUsageView", () => {
  it("shows the window when a budget is known", () => {
    expect(buildContextUsageView(status(usage(41_000)))).toEqual({ current: "41k", window: "1.0M", worker: false });
  });

  it("marks a live worker's own window", () => {
    expect(buildContextUsageView(status(usage(9_000, { scope: "worker", contextWindow: 32_000 }))))
      .toEqual({ current: "9.0k", window: "32k", worker: true });
  });

  it("shows only the count when no budget matches", () => {
    expect(buildContextUsageView(status({ contextTokens: { currentTokens: 900, scope: "worker" } })))
      .toEqual({ current: "900", worker: true });
    expect(buildContextUsageView(status())).toBeUndefined();
  });
});

describe("buildCompactionNote", () => {
  it("stays hidden below 80% of the trigger", () => {
    expect(buildCompactionNote(status(usage(599_000)))).toBeUndefined();
  });

  it("counts down to the trigger from 80% of it", () => {
    expect(buildCompactionNote(status(usage(600_000)))).toBe("20% until auto-compact");
    expect(buildCompactionNote(status(usage(735_000)))).toBe("2% until auto-compact");
    expect(buildCompactionNote(status(usage(800_000)))).toBe("0% until auto-compact");
  });

  it("derives the trigger from the window when execution has not resolved it", () => {
    const note = buildCompactionNote(status(usage(700_000, { effectiveTriggerTokens: undefined, hostBudget: true })));
    expect(note).toMatch(/^\d+% until auto-compact$/);
  });

  it("needs a window to measure against", () => {
    expect(buildCompactionNote(status({ contextTokens: { currentTokens: 900_000, scope: "parent" } }))).toBeUndefined();
  });
});

describe("buildComposerLabel", () => {
  it("joins model, effort and permission mode", () => {
    expect(buildComposerLabel(status({ reasoningEffortLabel: "high" }))).toBe("deepseek-flash · high · accept-edits");
  });

  it("omits an effort that is off", () => {
    expect(buildComposerLabel(status({ reasoningEffortLabel: "off" }))).toBe("deepseek-flash · accept-edits");
    expect(buildComposerLabel(status({ effort: "none" }))).toBe("deepseek-flash · accept-edits");
    expect(buildComposerLabel(status({ reasoningMode: "off" }))).toBe("deepseek-flash · accept-edits");
  });

  it("shows a configured effort that folds to off on the wire", () => {
    expect(buildComposerLabel(status({ reasoningEffortLabel: "minimal->off" })))
      .toBe("deepseek-flash · minimal→off · accept-edits");
  });

  it("reads Host settings and leaves out what the Host defaults", () => {
    expect(buildComposerLabel(status({ hostSettings: { effort: "medium", permissionMode: "plan" } })))
      .toBe("deepseek-flash · medium · plan");
    expect(buildComposerLabel(status({ model: "—", hostSettings: {} }))).toBe("");
  });
});

describe("formatActivityDuration", () => {
  it("shows tenths under ten seconds, then whole seconds", () => {
    expect(formatActivityDuration(-5)).toBe("0.0s");
    expect(formatActivityDuration(949)).toBe("0.9s");
    expect(formatActivityDuration(9_999)).toBe("9.9s");
    expect(formatActivityDuration(10_000)).toBe("10s");
    expect(formatActivityDuration(59_999)).toBe("59s");
  });

  it("pads the smaller unit from a minute on", () => {
    expect(formatActivityDuration(125_000)).toBe("2m 05s");
    expect(formatActivityDuration(3_599_999)).toBe("59m 59s");
    expect(formatActivityDuration(3_840_000)).toBe("1h 04m");
  });
});

describe("activityStepKey", () => {
  it("keeps the step when only its trailing count changes", () => {
    expect(activityStepKey("Thinking (~2.0k tokens)")).toBe("Thinking");
    expect(activityStepKey("Running npm test")).toBe("Running npm test");
    expect(activityStepKey("Writing src/a (1).ts")).toBe("Writing src/a (1).ts");
  });
});

describe("buildRunMeter", () => {
  it("shows managed round and work budget", () => {
    expect(buildRunMeter(status({
      managedPhase: "worker", managedHarnessProfile: "H1", managedRound: 2, managedMaxRounds: 4,
      managedGlobalWorkBudget: 12, managedBudgetUsage: 4,
    }))).toBe("Round 2/4 · Work 4/12");
  });

  it("hides the first round and routing phases", () => {
    expect(buildRunMeter(status({ managedHarnessProfile: "H1", managedRound: 1, managedMaxRounds: 4 }))).toBeUndefined();
    expect(buildRunMeter(status({
      managedPhase: "routing", managedHarnessProfile: "H1", managedGlobalWorkBudget: 12, managedBudgetUsage: 4,
    }))).toBeUndefined();
  });
});

describe("buildHintKeys", () => {
  const bindings: Record<string, string> = {
    submitInput: "enter", toggleTranscriptMode: "Ctrl+O", showHelp: "?",
    togglePermissionMode: "Shift+tab", interrupt: "Ctrl+C or escape",
  };
  const binding = (id: string) => bindings[id];

  it("offers send, detail view and shortcuts when idle", () => {
    expect(buildHintKeys({ running: false, binding })).toEqual([
      { key: "Enter", label: "send" },
      { key: "Ctrl+O", label: "detail view" },
      { key: "?", label: "shortcuts" },
    ]);
  });

  it("offers queue, mode, stop and detail view while running", () => {
    expect(buildHintKeys({ running: true, binding })).toEqual([
      { key: "Enter", label: "queue" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+C", label: "stop" },
      { key: "Ctrl+O", label: "detail view" },
    ]);
  });

  it("leaves out a key the user unbound", () => {
    expect(buildHintKeys({ running: false, binding: (id) => id === "showHelp" ? undefined : bindings[id] }))
      .not.toContainEqual(expect.objectContaining({ label: "shortcuts" }));
  });

  it("shows interaction card hints while a question, confirmation or input card is open", () => {
    expect(buildHintKeys({ running: true, binding, interaction: "question_multi" })).toEqual([
      { key: "Enter", label: "select" },
      { key: "Tab", label: "next" },
      { key: "←→", label: "switch" },
      { key: "Esc", label: "cancel" },
    ]);
    expect(buildHintKeys({ running: true, binding, interaction: "submit" })).toEqual([
      { key: "Enter", label: "submit" },
      { key: "←→", label: "review" },
      { key: "Esc", label: "cancel" },
    ]);
    expect(buildHintKeys({ running: true, binding, interaction: "question" })).toEqual([
      { key: "Enter", label: "select" },
      { key: "1-9", label: "pick" },
      { key: "Esc", label: "cancel" },
    ]);
    expect(buildHintKeys({ running: true, binding, interaction: "confirm" })).toEqual([
      { key: "Enter", label: "confirm" },
      { key: "y", label: "allow" },
      { key: "n", label: "deny" },
      { key: "Esc", label: "cancel" },
    ]);
    expect(buildHintKeys({ running: true, binding, interaction: "editing" })).toEqual([
      { key: "Enter", label: "submit" },
      { key: "Esc", label: "back" },
    ]);
    expect(buildHintKeys({ running: true, binding, interaction: "input" })).toEqual([
      { key: "Enter", label: "submit" },
      { key: "Esc", label: "cancel" },
    ]);
  });

  it("shows steer key while running, Tab:select message and Ctrl+O:detail view when idle with history, and transcript-focus actions", () => {
    const v2Bindings: Record<string, string> = {
      ...bindings,
      toggleSessions: "Ctrl+\\ or Ctrl+G",
      cycleFocus: "Tab",
    };
    const v2Binding = (id: string) => v2Bindings[id];

    expect(buildHintKeys({ running: true, binding: v2Binding, steerKey: "Ctrl+Enter" })).toEqual([
      { key: "Enter", label: "queue" },
      { key: "Ctrl+Enter", label: "steer" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+C", label: "stop" },
      { key: "Ctrl+\\", label: "sessions" },
    ]);
    expect(buildHintKeys({ running: true, binding: v2Binding, steerKey: "Alt+Enter" }))
      .toContainEqual({ key: "Alt+Enter", label: "steer" });

    expect(buildHintKeys({ running: false, binding: v2Binding, canFocusTranscript: true })).toEqual([
      { key: "Enter", label: "send" },
      { key: "Tab", label: "select message" },
      { key: "Ctrl+O", label: "detail view" },
      { key: "Ctrl+\\", label: "sessions" },
      { key: "?", label: "shortcuts" },
    ]);

    expect(buildHintKeys({
      running: false,
      binding: v2Binding,
      focusRegion: "transcript",
      selectedExpandable: true,
      selectedExpanded: false,
      selectedCanFork: true,
      selectedCanRewind: true,
    })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "expand" },
      { key: "c", label: "copy" },
      { key: "f", label: "fork" },
      { key: "r", label: "rewind" },
      { key: "Esc", label: "input" },
    ]);

    expect(buildHintKeys({
      running: false,
      binding: v2Binding,
      focusRegion: "transcript",
      selectedExpandable: true,
      selectedExpanded: false,
      selectedHasDiff: true,
    })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "expand" },
      { key: "d", label: "diff" },
      { key: "c", label: "copy" },
      { key: "Esc", label: "input" },
    ]);

    expect(buildHintKeys({
      running: false,
      binding: v2Binding,
      focusRegion: "transcript",
      selectedExpandable: true,
      selectedExpanded: true,
      selectedHasDiff: true,
    })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "diff" },
      { key: "Space", label: "collapse" },
      { key: "c", label: "copy" },
      { key: "Esc", label: "input" },
    ]);
    expect(buildHintKeys({
      running: false,
      binding: () => undefined,
      focusRegion: "panel",
      panelSelectedOpenable: true,
      panelSelectedStoppable: true,
    })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "open" },
      { key: "x", label: "stop" },
      { key: "n", label: "new" },
      { key: "Esc", label: "input" },
    ]);
  });
});

describe("tildePath", () => {
  it("shortens paths under home", () => {
    expect(tildePath("/home/me/x/tank", "/home/me")).toBe("~/x/tank");
    expect(tildePath("C:\\Users\\me\\x", "C:\\Users\\me")).toBe("~\\x");
    expect(tildePath("/home/me", "/home/me")).toBe("~");
  });

  it("matches a Windows home across separators and case", () => {
    expect(tildePath("C:/Users/Me/x/tank", "C:\\Users\\me")).toBe("~/x/tank");
    expect(tildePath("C:\\Users\\me\\x", "C:\\Users\\me\\")).toBe("~\\x");
  });

  it("keeps other paths and look-alike prefixes", () => {
    expect(tildePath("/srv/app", "/home/me")).toBe("/srv/app");
    expect(tildePath("/home/meadow", "/home/me")).toBe("/home/meadow");
  });
});

describe("truncateTopBarTitle", () => {
  it("caps TopBar session titles to at most 40 display columns", () => {
    expect(truncateTopBarTitle("坦克对战：TypeScript + Vite", 40)).toBe("坦克对战：TypeScript + Vite");
    const longEn = "Refactor authentication token refresh flow and add clock drift tests";
    const truncatedEn = truncateTopBarTitle(longEn, 40);
    expect(truncatedEn.endsWith("…")).toBe(true);
    expect(truncatedEn.length).toBeLessThanOrEqual(40);

    const longZh = "用极简架构重新设计终端界面并完善任务面板与会话列表功能";
    const truncatedZh = truncateTopBarTitle(longZh, 40);
    expect(truncatedZh.endsWith("…")).toBe(true);
    expect(truncatedZh.length).toBeLessThanOrEqual(21);
  });
});
