import { describe, expect, it } from "vitest";
import type { KeyInfo } from "../types.js";
import { resolveTranscriptKeyboardAction } from "./transcript-key-actions.js";

function createKey(overrides: Partial<KeyInfo>): KeyInfo {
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

describe("transcript-key-actions", () => {
  it("leaves plain Home/End to the prompt and scrolls with Ctrl+Home/End", () => {
    const resolve = (key: KeyInfo, isTranscriptMode: boolean) => resolveTranscriptKeyboardAction({
      key,
      isTranscriptMode,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    });
    expect(resolve(createKey({ name: "home" }), false)).toEqual({ kind: "none" });
    expect(resolve(createKey({ name: "end" }), false)).toEqual({ kind: "none" });
    expect(resolve(createKey({ name: "home", ctrl: true }), false)).toEqual({ kind: "scroll-home" });
    expect(resolve(createKey({ name: "end", ctrl: true }), false)).toEqual({ kind: "scroll-end" });
    expect(resolve(createKey({ name: "home" }), true)).toEqual({ kind: "scroll-home" });
    expect(resolve(createKey({ name: "end" }), true)).toEqual({ kind: "scroll-end" });
  });

  it("opens transcript search only in transcript mode", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "/", sequence: "/", insertable: true }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "open-history-search" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "/", sequence: "/", insertable: true }),
      isTranscriptMode: false,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "none" });
  });

  it("maps history search keys to dedicated actions", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "down" }),
      isTranscriptMode: true,
      isHistorySearchActive: true,
      historySearchMatchCount: 2,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "history-search-step", direction: "next" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "return" }),
      isTranscriptMode: true,
      isHistorySearchActive: true,
      historySearchMatchCount: 2,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "history-search-submit" });
  });

  it("prefers text selection copy over item copy", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "c" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: true,
      canActOnSelectedTurn: false,
      canCopySelectedItem: true,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "copy-selection" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "c" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: true,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "copy-item" });
  });

  it("handles transcript-only navigation and match stepping", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "j" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "scroll-line-down" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "n", shift: true }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 3,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "search-match-nav", direction: "prev" });
  });

  it("maps Ctrl+E to toggle show all in transcript mode", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "e", ctrl: true }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "toggle-show-all" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "e", ctrl: true }),
      isTranscriptMode: false,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "none" });
  });

  it("uses escape to clear a text selection, otherwise to leave the view", () => {
    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "escape" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: true,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "clear-selection-focus" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "escape" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: true,
      canCopySelectedToolInput: true,
      canToggleSelectedDetail: true,
      canCycleTranscriptSelection: true,
    })).toEqual({ kind: "exit-transcript" });

    expect(resolveTranscriptKeyboardAction({
      key: createKey({ name: "escape" }),
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: false,
      canCopySelectedItem: false,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: false,
      canCycleTranscriptSelection: false,
    })).toEqual({ kind: "exit-transcript" });
  });

  it("moves, expands and acts on messages with the same keys as Tab selection", () => {
    const selectable = {
      isTranscriptMode: true,
      isHistorySearchActive: false,
      historySearchMatchCount: 0,
      hasTextSelection: false,
      canActOnSelectedTurn: true,
      canCopySelectedItem: true,
      canCopySelectedToolInput: false,
      canToggleSelectedDetail: true,
      canCycleTranscriptSelection: true,
      canOpenSelectedDiff: false,
    };
    const resolve = (key: Partial<KeyInfo>, overrides: Partial<typeof selectable> = {}) =>
      resolveTranscriptKeyboardAction({ ...selectable, ...overrides, key: createKey(key) });

    expect(resolve({ name: "j" })).toEqual({ kind: "cycle-selection", direction: "next" });
    expect(resolve({ name: "down" })).toEqual({ kind: "cycle-selection", direction: "next" });
    expect(resolve({ name: "k" })).toEqual({ kind: "cycle-selection", direction: "prev" });
    expect(resolve({ name: "up" })).toEqual({ kind: "cycle-selection", direction: "prev" });
    expect(resolve({ name: "return" })).toEqual({ kind: "toggle-detail" });
    expect(resolve({ name: "space" })).toEqual({ kind: "toggle-detail" });
    // An Edited message: Enter and d open its diff, Space expands it.
    expect(resolve({ name: "return" }, { canOpenSelectedDiff: true })).toEqual({ kind: "open-diff" });
    expect(resolve({ name: "d", sequence: "d" }, { canOpenSelectedDiff: true })).toEqual({ kind: "open-diff" });
    expect(resolve({ name: "d", sequence: "d" }, { canOpenSelectedDiff: false })).toEqual({ kind: "none" });
    expect(resolve({ name: "space" }, { canOpenSelectedDiff: true })).toEqual({ kind: "toggle-detail" });
    expect(resolve({ name: "[", sequence: "[" })).toEqual({ kind: "jump-user", direction: "prev" });
    expect(resolve({ name: "]", sequence: "]" })).toEqual({ kind: "jump-user", direction: "next" });
    expect(resolve({ name: "f", sequence: "f" })).toEqual({ kind: "act-on-turn", turnAction: "fork" });
    expect(resolve({ name: "r", sequence: "r" })).toEqual({ kind: "act-on-turn", turnAction: "rewind" });

    // Nothing to select: j/k still scroll, and turn actions stay unavailable.
    expect(resolve({ name: "j" }, { canCycleTranscriptSelection: false })).toEqual({ kind: "scroll-line-down" });
    expect(resolve({ name: "f", sequence: "f" }, { canActOnSelectedTurn: false })).toEqual({ kind: "none" });
  });

  describe("dump-to-scrollback (FEATURE_058)", () => {
    it("maps plain 's' in transcript mode to dump-to-scrollback", () => {
      expect(resolveTranscriptKeyboardAction({
        key: createKey({ name: "s" }),
        isTranscriptMode: true,
        isHistorySearchActive: false,
        historySearchMatchCount: 0,
        hasTextSelection: false,
        canActOnSelectedTurn: false,
        canCopySelectedItem: false,
        canCopySelectedToolInput: false,
        canToggleSelectedDetail: false,
        canCycleTranscriptSelection: false,
      })).toEqual({ kind: "dump-to-scrollback" });
    });

    it("does not trigger dump-to-scrollback outside transcript mode", () => {
      expect(resolveTranscriptKeyboardAction({
        key: createKey({ name: "s" }),
        isTranscriptMode: false,
        isHistorySearchActive: false,
        historySearchMatchCount: 0,
        hasTextSelection: false,
        canActOnSelectedTurn: false,
        canCopySelectedItem: false,
        canCopySelectedToolInput: false,
        canToggleSelectedDetail: false,
        canCycleTranscriptSelection: false,
      })).toEqual({ kind: "none" });
    });

    it("does not match Ctrl+S or Shift+S (avoid flow-control conflict)", () => {
      expect(resolveTranscriptKeyboardAction({
        key: createKey({ name: "s", ctrl: true }),
        isTranscriptMode: true,
        isHistorySearchActive: false,
        historySearchMatchCount: 0,
        hasTextSelection: false,
        canActOnSelectedTurn: false,
        canCopySelectedItem: false,
        canCopySelectedToolInput: false,
        canToggleSelectedDetail: false,
        canCycleTranscriptSelection: false,
      })).toEqual({ kind: "none" });

      expect(resolveTranscriptKeyboardAction({
        key: createKey({ name: "s", shift: true }),
        isTranscriptMode: true,
        isHistorySearchActive: false,
        historySearchMatchCount: 0,
        hasTextSelection: false,
        canActOnSelectedTurn: false,
        canCopySelectedItem: false,
        canCopySelectedToolInput: false,
        canToggleSelectedDetail: false,
        canCycleTranscriptSelection: false,
      })).toEqual({ kind: "none" });
    });

    it("does not trigger when history search is active", () => {
      const key = createKey({ name: "s", sequence: "s", insertable: true });
      expect(resolveTranscriptKeyboardAction({
        key,
        isTranscriptMode: true,
        isHistorySearchActive: true,
        historySearchMatchCount: 0,
        hasTextSelection: false,
        canActOnSelectedTurn: false,
        canCopySelectedItem: false,
        canCopySelectedToolInput: false,
        canToggleSelectedDetail: false,
        canCycleTranscriptSelection: false,
      })).toEqual({ kind: "history-search-edit", key });
    });

    it("lets cursor keys edit the search query instead of scrolling", () => {
      for (const name of ["left", "home", "backspace"]) {
        const key = createKey({ name });
        expect(resolveTranscriptKeyboardAction({
          key,
          isTranscriptMode: true,
          isHistorySearchActive: true,
          historySearchMatchCount: 3,
          hasTextSelection: false,
          canActOnSelectedTurn: false,
          canCopySelectedItem: false,
          canCopySelectedToolInput: false,
          canToggleSelectedDetail: false,
          canCycleTranscriptSelection: false,
        })).toEqual({ kind: "history-search-edit", key });
      }
    });
  });
});
