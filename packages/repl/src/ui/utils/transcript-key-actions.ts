import type { KeyInfo } from "../types.js";
import { isLineEditKey } from "./line-field.js";

export type TranscriptKeyboardAction =
  | { kind: "none" }
  | { kind: "scroll-page-up" }
  | { kind: "scroll-page-down" }
  | { kind: "scroll-home" }
  | { kind: "scroll-end" }
  | { kind: "open-history-search" }
  | { kind: "close-history-search" }
  | { kind: "history-search-step"; direction: "next" | "prev" }
  | { kind: "history-search-submit" }
  | { kind: "history-search-edit"; key: KeyInfo }
  | { kind: "clear-selection-focus" }
  | { kind: "exit-transcript" }
  | { kind: "scroll-line-down" }
  | { kind: "scroll-line-up" }
  | { kind: "jump-oldest" }
  | { kind: "jump-latest" }
  | { kind: "toggle-show-all" }
  | { kind: "cycle-selection"; direction: "prev" | "next" }
  | { kind: "jump-user"; direction: "prev" | "next" }
  | { kind: "copy-selection" }
  | { kind: "copy-item" }
  | { kind: "copy-tool-input" }
  | { kind: "toggle-detail" }
  | { kind: "open-diff" }
  | { kind: "act-on-turn"; turnAction: "fork" | "rewind" }
  | { kind: "search-match-nav"; direction: "next" | "prev" }
  | { kind: "dump-to-scrollback" };

export interface ResolveTranscriptKeyboardActionOptions {
  key: KeyInfo;
  isTranscriptMode: boolean;
  isHistorySearchActive: boolean;
  historySearchMatchCount: number;
  hasTextSelection: boolean;
  /** The selected message belongs to a turn that can be forked or rewound now. */
  canActOnSelectedTurn: boolean;
  canCopySelectedItem: boolean;
  canCopySelectedToolInput: boolean;
  canToggleSelectedDetail: boolean;
  canCycleTranscriptSelection: boolean;
  /** The selected message is an Edited row with a diff to open. */
  canOpenSelectedDiff?: boolean;
}

export function resolveTranscriptKeyboardAction(
  options: ResolveTranscriptKeyboardActionOptions,
): TranscriptKeyboardAction {
  const {
    key,
    isTranscriptMode,
    isHistorySearchActive,
    historySearchMatchCount,
    hasTextSelection,
    canActOnSelectedTurn,
    canCopySelectedItem,
    canCopySelectedToolInput,
    canToggleSelectedDetail,
    canCycleTranscriptSelection,
    canOpenSelectedDiff = false,
  } = options;

  if (key.name === "pageup") {
    return { kind: "scroll-page-up" };
  }

  if (isHistorySearchActive) {
    if (key.name === "escape") {
      return { kind: "close-history-search" };
    }
    if (key.name === "down") {
      return { kind: "history-search-step", direction: "next" };
    }
    if (key.name === "up") {
      return { kind: "history-search-step", direction: "prev" };
    }
    if (key.name === "enter" || key.name === "return") {
      return { kind: "history-search-submit" };
    }
    if (isLineEditKey(key)) {
      return { kind: "history-search-edit", key };
    }
  }

  if (
    isTranscriptMode
    && !isHistorySearchActive
    && !key.ctrl
    && !key.meta
    && key.insertable
    && key.sequence === "/"
  ) {
    return { kind: "open-history-search" };
  }

  if (isTranscriptMode && !key.ctrl && !key.meta && key.name === "q") {
    return { kind: "exit-transcript" };
  }

  // Esc goes back one level: drop a text selection, otherwise leave the view.
  if (isTranscriptMode && key.name === "escape") {
    if (hasTextSelection) {
      return { kind: "clear-selection-focus" };
    }
    return { kind: "exit-transcript" };
  }

  // In the prompt, plain Home/End move the input cursor; Ctrl+Home/End scroll.
  const scrollsToEdge = isTranscriptMode || key.ctrl;
  if (key.name === "home" && scrollsToEdge) {
    return { kind: "scroll-home" };
  }

  if (key.name === "pagedown") {
    return { kind: "scroll-page-down" };
  }

  if (key.name === "end" && scrollsToEdge) {
    return { kind: "scroll-end" };
  }

  if (!isTranscriptMode) {
    return { kind: "none" };
  }

  if (key.ctrl && !key.meta && key.name === "e") {
    return { kind: "toggle-show-all" };
  }

  // The same message keys as Tab selection in the main screen; with nothing
  // to select, j/k fall back to scrolling.
  if (key.name === "j" || key.name === "down") {
    return canCycleTranscriptSelection
      ? { kind: "cycle-selection", direction: "next" }
      : { kind: "scroll-line-down" };
  }

  if (key.name === "k" || key.name === "up") {
    return canCycleTranscriptSelection
      ? { kind: "cycle-selection", direction: "prev" }
      : { kind: "scroll-line-up" };
  }

  // Enter is the primary action (an Edited row's diff); Space expands.
  if ((key.name === "return" || key.name === "enter") && canOpenSelectedDiff) {
    return { kind: "open-diff" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.name === "d") {
    return canOpenSelectedDiff ? { kind: "open-diff" } : { kind: "none" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.sequence === "[") {
    return { kind: "jump-user", direction: "prev" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.sequence === "]") {
    return { kind: "jump-user", direction: "next" };
  }

  if (key.name === "return" || key.name === "enter" || key.name === "space") {
    return canToggleSelectedDetail ? { kind: "toggle-detail" } : { kind: "none" };
  }

  if (!key.ctrl && !key.meta && !key.shift && (key.name === "f" || key.name === "r")) {
    return canActOnSelectedTurn
      ? { kind: "act-on-turn", turnAction: key.name === "f" ? "fork" : "rewind" }
      : { kind: "none" };
  }

  if (!key.ctrl && !key.meta && key.name === "g" && key.shift) {
    return { kind: "jump-latest" };
  }

  if (!key.ctrl && !key.meta && key.name === "g" && !key.shift) {
    return { kind: "jump-oldest" };
  }

  if (key.name === "left") {
    return canCycleTranscriptSelection
      ? { kind: "cycle-selection", direction: "prev" }
      : { kind: "none" };
  }

  if (key.name === "right") {
    return canCycleTranscriptSelection
      ? { kind: "cycle-selection", direction: "next" }
      : { kind: "none" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.name === "c") {
    if (hasTextSelection) {
      return { kind: "copy-selection" };
    }
    if (canCopySelectedItem) {
      return { kind: "copy-item" };
    }
    return { kind: "none" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.name === "i") {
    return canCopySelectedToolInput
      ? { kind: "copy-tool-input" }
      : { kind: "none" };
  }

  if (!key.ctrl && !key.meta && !key.shift && key.name === "v") {
    return canToggleSelectedDetail
      ? { kind: "toggle-detail" }
      : { kind: "none" };
  }

  // FEATURE_058: transcript dump to native scrollback.
  // Plain `s` in transcript mode (no modifiers). Avoids Ctrl+S which many
  // terminals intercept for software flow control.
  if (!key.ctrl && !key.meta && !key.shift && key.name === "s") {
    return { kind: "dump-to-scrollback" };
  }

  if (!key.ctrl && !key.meta && key.name === "n") {
    if (historySearchMatchCount === 0) {
      return { kind: "none" };
    }
    return {
      kind: "search-match-nav",
      direction: key.shift ? "prev" : "next",
    };
  }

  return { kind: "none" };
}
