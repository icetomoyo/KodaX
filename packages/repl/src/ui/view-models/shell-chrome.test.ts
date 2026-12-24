import { describe, expect, it } from "vitest";
import type { ShellStatus } from "../types.js";
import {
  activityStepKey,
  buildCompactionNote,
  buildComposerLabel,
  buildContextUsageView,
  composerHintKeys,
  panelHintKeys,
  transcriptHintKeys,
  transcriptModeHintKeys,
  buildRunMeter,
  formatActivityDuration,
  formatShellTokens,
  hintAtColumn,
  hintKeyEvent,
  shouldOmitTopBarTitleForStickyHeader,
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
  it("uses the auto-compaction trigger as the primary denominator and exposes the physical window", () => {
    expect(buildContextUsageView(status(usage(41_000)))).toEqual({
      current: "41k",
      window: "750k",
      maxWindow: "1.0M",
      worker: false,
    });
  });

  it("uses a custom absolute triggerTokens threshold as denominator when smaller than the percent trigger", () => {
    expect(buildContextUsageView(status(usage(46_000, {
      effectiveTriggerTokens: undefined,
      triggerTokens: 160_000,
    })))).toEqual({
      current: "46k",
      window: "160k",
      maxWindow: "1.0M",
      worker: false,
    });
  });

  it("sets warning and critical tones at 70% and 90% of the auto-compaction trigger", () => {
    // 70% of 750k = 525k; 90% of 750k = 675k.
    expect(buildContextUsageView(status(usage(530_000)))).toEqual({
      current: "530k",
      window: "750k",
      maxWindow: "1.0M",
      worker: false,
      tone: "warning",
    });
    expect(buildContextUsageView(status(usage(680_000)))).toEqual({
      current: "680k",
      window: "750k",
      maxWindow: "1.0M",
      worker: false,
      tone: "critical",
    });
  });

  it("uses custom cycleFocusKey label in transcript panel hints", () => {
    const hints = transcriptHintKeys({ canFocusPanel: true, cycleFocusKey: "ctrl+tab" });
    expect(hints).toContainEqual({ key: "Ctrl+Tab", label: "panel" });
  });

  it("omits TopBar title when sticky query header already shows the same prompt", () => {
    expect(shouldOmitTopBarTitleForStickyHeader("请你跑一个后台的bash，120s之后自动结束", "❯ 请你跑一个后台的bash，120s之后自动结束，然后在后台…")).toBe(true);
    expect(shouldOmitTopBarTitleForStickyHeader("请你跑一个后台的bash…", "❯ 请你跑一个后台的bash，120s之后自动结束")).toBe(true);
    expect(shouldOmitTopBarTitleForStickyHeader("Auth refactor", "❯ Now check the payment flow")).toBe(false);
    expect(shouldOmitTopBarTitleForStickyHeader("Auth refactor", undefined)).toBe(false);
  });

  it("marks a live worker's own window and omits maxWindow when trigger is not smaller", () => {
    expect(buildContextUsageView(status(usage(9_000, { scope: "worker", contextWindow: 32_000, effectiveTriggerTokens: 24_000 }))))
      .toEqual({ current: "9.0k", window: "24k", maxWindow: "32k", worker: true });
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
    expect(buildComposerLabel(status({ hostSettings: { effort: "medium", permissionMode: "plan", toolMode: "script" } })))
      .toBe("deepseek-flash · medium · plan");
    expect(buildComposerLabel(status({ hostSettings: { effort: "medium", permissionMode: "plan", toolMode: "direct" } })))
      .toBe("deepseek-flash · medium · plan · direct");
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

describe("composerHintKeys", () => {
  const bindings: Record<string, string> = {
    submitInput: "enter", toggleTranscriptMode: "Ctrl+O", showHelp: "?",
    togglePermissionMode: "Shift+tab", interrupt: "Ctrl+C or escape",
  };
  const binding = (id: string) => bindings[id];
  const v2Bindings: Record<string, string> = { ...bindings, toggleSessions: "Ctrl+\\ or Ctrl+G", cycleFocus: "Tab" };
  const v2Binding = (id: string) => v2Bindings[id];

  it("offers send, detail view and shortcuts when idle", () => {
    expect(composerHintKeys({ running: false, binding })).toEqual([
      { key: "Enter", label: "send" },
      { key: "Ctrl+O", label: "detail view" },
      { key: "?", label: "shortcuts" },
    ]);
  });

  it("offers Tab to select a message and the session list once there is history", () => {
    expect(composerHintKeys({ running: false, binding: v2Binding, canFocusTranscript: true })).toEqual([
      { key: "Enter", label: "send" },
      { key: "Tab", label: "select message" },
      { key: "Ctrl+O", label: "detail view" },
      { key: "Ctrl+\\", label: "sessions" },
      { key: "?", label: "shortcuts" },
    ]);
  });

  it("offers queue, mode, stop and detail view while running", () => {
    expect(composerHintKeys({ running: true, binding })).toEqual([
      { key: "Enter", label: "queue" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+C", label: "stop" },
      { key: "Ctrl+O", label: "detail view" },
    ]);
  });

  it("shows the steer key this terminal supports, and sessions in place of detail view when bound", () => {
    expect(composerHintKeys({ running: true, binding: v2Binding, steerKey: "Ctrl+Enter" })).toEqual([
      { key: "Enter", label: "queue" },
      { key: "Ctrl+Enter", label: "steer" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+C", label: "stop" },
      { key: "Ctrl+\\", label: "sessions" },
    ]);
    expect(composerHintKeys({ running: true, binding: v2Binding, steerKey: "Alt+Enter" }))
      .toContainEqual({ key: "Alt+Enter", label: "steer" });
  });

  it("offers editing and withdrawing queued messages while any wait", () => {
    expect(composerHintKeys({ running: true, binding, queued: true })).toEqual([
      { key: "Enter", label: "queue" },
      { key: "↑", label: "edit queued" },
      { key: "Esc", label: "withdraw" },
      { key: "Shift+Tab", label: "mode" },
      { key: "Ctrl+C", label: "stop" },
      { key: "Ctrl+O", label: "detail view" },
    ]);
  });

  it("leaves out a key the user unbound", () => {
    expect(composerHintKeys({ running: false, binding: (id) => id === "showHelp" ? undefined : bindings[id] }))
      .not.toContainEqual(expect.objectContaining({ label: "shortcuts" }));
  });
});

describe("transcriptHintKeys", () => {
  it("offers expand, copy, fork and rewind on a plain row", () => {
    expect(transcriptHintKeys({ expandable: true, expanded: false, canFork: true, canRewind: true })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "expand" },
      { key: "c", label: "copy" },
      { key: "f", label: "fork" },
      { key: "r", label: "rewind" },
      { key: "Esc", label: "input" },
    ]);
  });

  it("puts the diff on Enter and expanding on Space for an Edited row", () => {
    expect(transcriptHintKeys({ expandable: true, expanded: false, hasDiff: true })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "diff" },
      { key: "Space", label: "expand" },
      { key: "c", label: "copy" },
      { key: "Esc", label: "input" },
    ]);
    expect(transcriptHintKeys({ expandable: true, expanded: true, hasDiff: true })).toContainEqual({ key: "Space", label: "collapse" });
    expect(transcriptHintKeys({ hasDiff: true })).not.toContainEqual(expect.objectContaining({ key: "Space" }));
  });
});

describe("transcriptModeHintKeys", () => {
  const plain = { expandable: true, canFork: true, canRewind: true };

  it("lists the detail view keys that work, Esc last", () => {
    expect(transcriptModeHintKeys({ selected: plain, matches: 0, showAll: false, textSelection: false })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "expand" },
      { key: "c", label: "copy" },
      { key: "f", label: "fork" },
      { key: "r", label: "rewind" },
      { key: "/", label: "search" },
      { key: "Ctrl+E", label: "show all" },
      { key: "s", label: "dump" },
      { key: "Esc", label: "back" },
    ]);
  });

  it("offers n/N only when a search left matches, and Esc clears a text selection first", () => {
    const keys = transcriptModeHintKeys({ selected: plain, matches: 3, showAll: true, textSelection: true });
    expect(keys).toContainEqual({ key: "n/N", label: "match" });
    expect(keys).toContainEqual({ key: "Ctrl+E", label: "collapse" });
    expect(keys.at(-1)).toEqual({ key: "Esc", label: "clear selection" });
  });

  it("names only the keys a search reads; letters go into the query", () => {
    expect(transcriptModeHintKeys({ searching: true, selected: plain, matches: 3, showAll: false, textSelection: false })).toEqual([
      { key: "↑↓", label: "match" },
      { key: "Enter", label: "jump" },
      { key: "Esc", label: "close" },
    ]);
  });
});

describe("panelHintKeys", () => {
  it("offers open and stop only for a row that has them, plus sessions and new", () => {
    expect(panelHintKeys({ openable: true, stoppable: true })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "open" },
      { key: "x", label: "stop" },
      { key: "s", label: "sessions" },
      { key: "n", label: "new" },
      { key: "Esc", label: "input" },
    ]);
    expect(panelHintKeys({ openable: false, stoppable: false })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "s", label: "sessions" },
      { key: "n", label: "new" },
      { key: "Esc", label: "input" },
    ]);
    expect(panelHintKeys({ openable: false, stoppable: false, toggleable: true, clearable: true })).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "toggle" },
      { key: "c", label: "clear done" },
      { key: "s", label: "sessions" },
      { key: "n", label: "new" },
      { key: "Esc", label: "input" },
    ]);
  });

  it("exposes Ctrl+P panel shortcut in composer hints (idle and running) and Tab:panel in transcript hints when panel is visible", () => {
    const bind = (id: string) => ({
      submitInput: "enter",
      togglePermissionMode: "Shift+tab",
      interrupt: "Ctrl+c",
      toggleTranscriptMode: "Ctrl+o",
      toggleSessions: "Ctrl+\\",
      toggleTaskPanel: "Ctrl+p",
      cycleFocus: "tab",
      showHelp: "?",
    })[id];
    expect(composerHintKeys({ running: true, binding: bind, canFocusPanel: true }))
      .toContainEqual({ key: "Ctrl+P", label: "panel" });
    expect(composerHintKeys({ running: false, binding: bind, canFocusTranscript: true, canFocusPanel: true }))
      .toContainEqual({ key: "Ctrl+P", label: "panel" });
    expect(transcriptHintKeys({ canFocusPanel: true }))
      .toContainEqual({ key: "Tab", label: "panel" });
  });
});

describe("tildePath", () => {
  it("shortens paths under home", () => {
    expect(tildePath("/home/me/x/tank", "/home/me")).toBe("~/x/tank");
    expect(tildePath("C:\\Users\\me\\x", "C:\\Users\\me")).toBe("~/x");
    expect(tildePath("/home/me", "/home/me")).toBe("~");
  });

  it("matches a Windows home across separators and case", () => {
    expect(tildePath("C:/Users/Me/x/tank", "C:\\Users\\me")).toBe("~/x/tank");
    expect(tildePath("C:\\Users\\me\\x", "C:\\Users\\me\\")).toBe("~/x");
  });

  it("keeps other paths and look-alike prefixes", () => {
    expect(tildePath("/srv/app", "/home/me")).toBe("/srv/app");
    expect(tildePath("/home/meadow", "/home/me")).toBe("/home/meadow");
    expect(tildePath("D:\\work\\tank", "C:\\Users\\me")).toBe("D:/work/tank");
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

describe("hint line clicks", () => {
  const keys = [{ key: "Enter", label: "send" }, { key: "Ctrl+O", label: "detail view" }];

  it("finds the hint under a column, separators and the notice excluded", () => {
    // "Enter:send │ Ctrl+O:detail view"
    expect(hintAtColumn(keys, undefined, 0)).toBe(keys[0]);
    expect(hintAtColumn(keys, undefined, 9)).toBe(keys[0]);
    expect(hintAtColumn(keys, undefined, 11)).toBeUndefined();
    expect(hintAtColumn(keys, undefined, 13)).toBe(keys[1]);
    expect(hintAtColumn(keys, undefined, 30)).toBe(keys[1]);
    expect(hintAtColumn(keys, undefined, 31)).toBeUndefined();
    // "Esc twice │ Enter:send │ …"
    expect(hintAtColumn(keys, "Esc twice", 3)).toBeUndefined();
    expect(hintAtColumn(keys, "Esc twice", 12)).toBe(keys[0]);
  });

  it("turns a hint's key into the key event that key sends", () => {
    expect(hintKeyEvent("Enter")).toMatchObject({ name: "return", ctrl: false });
    expect(hintKeyEvent("Esc")).toMatchObject({ name: "escape", meta: false });
    expect(hintKeyEvent("Tab")).toMatchObject({ name: "tab", shift: false });
    expect(hintKeyEvent("Shift+Tab")).toMatchObject({ name: "tab", shift: true });
    expect(hintKeyEvent("Ctrl+End")).toMatchObject({ name: "end", ctrl: true });
    expect(hintKeyEvent("Space")).toMatchObject({ name: "space", insertable: true });
    expect(hintKeyEvent("Ctrl+O")).toMatchObject({ name: "o", ctrl: true });
    expect(hintKeyEvent("Ctrl+\\")).toMatchObject({ name: "\\", ctrl: true });
    expect(hintKeyEvent("Alt+Enter")).toMatchObject({ name: "return", meta: true });
    expect(hintKeyEvent("c")).toMatchObject({ name: "c", insertable: true });
    expect(hintKeyEvent("?")).toMatchObject({ sequence: "?" });
    expect(hintKeyEvent("↑")).toMatchObject({ name: "up" });
  });

  it("has no key event for a hint that names several keys", () => {
    expect(hintKeyEvent("↑↓")).toBeUndefined();
    expect(hintKeyEvent("1-9")).toBeUndefined();
    expect(hintKeyEvent("any key")).toBeUndefined();
    expect(hintKeyEvent("/side end")).toBeUndefined();
  });
});
