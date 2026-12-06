import { describe, expect, it } from "vitest";
import type { KeyInfo } from "../types.js";
import {
  availableFocusRegions,
  cycleFocusRegion,
  reconcileFocusRegion,
  resolveFocusedTranscriptKeyAction,
} from "./focus-model.js";

function key(overrides: Partial<KeyInfo> = {}): KeyInfo {
  return {
    name: "",
    sequence: "",
    ctrl: false,
    meta: false,
    shift: false,
    insertable: false,
    ...overrides,
  };
}

describe("focus-model", () => {
  it("lists available focus regions in tab order and cycles forward/backward", () => {
    expect(availableFocusRegions({ transcript: false, panel: false })).toEqual(["composer"]);
    expect(availableFocusRegions({ transcript: true, panel: false })).toEqual(["composer", "transcript"]);
    expect(availableFocusRegions({ transcript: true, panel: true })).toEqual(["composer", "transcript", "panel"]);

    const both = { transcript: true, panel: true };
    expect(cycleFocusRegion("composer", both, "next")).toBe("transcript");
    expect(cycleFocusRegion("transcript", both, "next")).toBe("panel");
    expect(cycleFocusRegion("panel", both, "next")).toBe("composer");
    expect(cycleFocusRegion("composer", both, "prev")).toBe("panel");
    expect(cycleFocusRegion("panel", both, "prev")).toBe("transcript");
    expect(cycleFocusRegion("transcript", both, "prev")).toBe("composer");
  });

  it("reconciles focus back to composer when the active region disappears", () => {
    expect(reconcileFocusRegion("panel", { transcript: true, panel: false })).toBe("composer");
    expect(reconcileFocusRegion("transcript", { transcript: false, panel: false })).toBe("composer");
    expect(reconcileFocusRegion("transcript", { transcript: true, panel: false })).toBe("transcript");
  });

  it("resolves row selection, expand, message actions, and focus exit while transcript is focused", () => {
    const base = {
      hasSelectedItem: true,
      canToggleDetail: true,
      canCopy: true,
      canFork: true,
      canRewind: true,
    };
    expect(resolveFocusedTranscriptKeyAction(key({ name: "up" }), base)).toEqual({ kind: "select-prev" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "k", sequence: "k" }), base)).toEqual({ kind: "select-prev" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "down" }), base)).toEqual({ kind: "select-next" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "j", sequence: "j" }), base)).toEqual({ kind: "select-next" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "return" }), base)).toEqual({ kind: "toggle-detail" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "v", sequence: "v" }), base)).toEqual({ kind: "toggle-detail" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "c", sequence: "c" }), base)).toEqual({ kind: "copy" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "f", sequence: "f" }), base)).toEqual({ kind: "fork" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "r", sequence: "r" }), base)).toEqual({ kind: "rewind" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "escape" }), base)).toEqual({ kind: "focus-composer" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "tab" }), base)).toEqual({ kind: "cycle-focus", direction: "next" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "tab", shift: true }), base)).toEqual({ kind: "cycle-focus", direction: "prev" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "pageup" }), base)).toEqual({ kind: "scroll-page-up" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "pagedown" }), base)).toEqual({ kind: "scroll-page-down" });

    // Disabled capabilities return none
    expect(resolveFocusedTranscriptKeyAction(key({ name: "f", sequence: "f" }), { ...base, canFork: false }))
      .toEqual({ kind: "none" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "return" }), { ...base, canToggleDetail: false }))
      .toEqual({ kind: "none" });

    // Edited digest opens fullscreen diff on `d` or when pressing Enter on an already-expanded row
    expect(resolveFocusedTranscriptKeyAction(key({ name: "d", sequence: "d" }), { ...base, canOpenDiff: true }))
      .toEqual({ kind: "open-diff" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "return" }), { ...base, canOpenDiff: true, isExpanded: false }))
      .toEqual({ kind: "toggle-detail" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "return" }), { ...base, canOpenDiff: true, isExpanded: true }))
      .toEqual({ kind: "open-diff" });
    expect(resolveFocusedTranscriptKeyAction(key({ name: "space" }), { ...base, canOpenDiff: true, isExpanded: true }))
      .toEqual({ kind: "toggle-detail" });
  });

  it("hands typed text the transcript has no use for to the composer", () => {
    const base = { hasSelectedItem: true, canToggleDetail: true, canCopy: true, canFork: false, canRewind: true };
    const typed = (sequence: string, extra: Partial<KeyInfo> = {}) =>
      key({ name: sequence.toLowerCase(), sequence, insertable: true, ...extra });

    expect(resolveFocusedTranscriptKeyAction(typed("h"), base)).toEqual({ kind: "type", text: "h" });
    expect(resolveFocusedTranscriptKeyAction(typed("J", { shift: true }), base)).toEqual({ kind: "type", text: "J" });
    expect(resolveFocusedTranscriptKeyAction(typed("你"), base)).toEqual({ kind: "type", text: "你" });
    expect(resolveFocusedTranscriptKeyAction(key({ sequence: "pasted text", isPasted: true }), base))
      .toEqual({ kind: "type", text: "pasted text" });
    // A letter whose action is unavailable is typed rather than dropped.
    expect(resolveFocusedTranscriptKeyAction(typed("f"), base)).toEqual({ kind: "type", text: "f" });

    // Letters the transcript uses keep their action; control keys never type.
    expect(resolveFocusedTranscriptKeyAction(typed("c"), base)).toEqual({ kind: "copy" });
    expect(resolveFocusedTranscriptKeyAction(typed("j"), base)).toEqual({ kind: "select-next" });
    expect(resolveFocusedTranscriptKeyAction(typed("a", { ctrl: true }), base)).toEqual({ kind: "none" });
  });
});
