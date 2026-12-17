/**
 * Focus model and transcript-focused keyboard navigation (FEATURE_324 U09).
 *
 * Focus moves cleanly across the available screen regions: composer, transcript
 * and (from U12) the right-hand task panel. Every clickable action has a
 * keyboard equivalent so SSH inline, tmux and main-screen sessions work without
 * a mouse.
 */
import type { KeyInfo } from "../types.js";

export type FocusRegion = "composer" | "transcript" | "panel";

export interface FocusRegionsAvailability {
  /** Transcript has selectable items to focus. */
  readonly transcript: boolean;
  /** Right-hand task panel is currently mounted and visible. */
  readonly panel: boolean;
}

export function availableFocusRegions(availability: FocusRegionsAvailability): FocusRegion[] {
  const regions: FocusRegion[] = ["composer"];
  if (availability.transcript) regions.push("transcript");
  if (availability.panel) regions.push("panel");
  return regions;
}

export function cycleFocusRegion(
  current: FocusRegion,
  availability: FocusRegionsAvailability,
  direction: "next" | "prev" = "next",
): FocusRegion {
  const regions = availableFocusRegions(availability);
  const idx = regions.indexOf(current);
  if (idx < 0) return "composer";
  const step = direction === "next" ? 1 : -1;
  return regions[(idx + step + regions.length) % regions.length] ?? "composer";
}

export function reconcileFocusRegion(
  current: FocusRegion,
  availability: FocusRegionsAvailability,
): FocusRegion {
  if (current === "transcript" && !availability.transcript) return "composer";
  if (current === "panel" && !availability.panel) return "composer";
  return current;
}

/**
 * One Esc press backs out one level. Open surfaces close first because their key
 * layer sits above this one; only in the composer does Esc reach the composer's
 * own handling (clear input, double-Esc interrupt).
 */
export type EscStep = "clear-selection" | "focus-composer" | "composer";

export function resolveEscStep(state: { readonly hasSelection: boolean; readonly focus: FocusRegion }): EscStep {
  if (state.hasSelection) return "clear-selection";
  if (state.focus !== "composer") return "focus-composer";
  return "composer";
}

export type FocusedTranscriptKeyAction =
  | { readonly kind: "none" }
  | { readonly kind: "select-prev" }
  | { readonly kind: "select-next" }
  | { readonly kind: "jump-prev-user" }
  | { readonly kind: "jump-next-user" }
  | { readonly kind: "scroll-page-up" }
  | { readonly kind: "scroll-page-down" }
  | { readonly kind: "scroll-home" }
  | { readonly kind: "scroll-end" }
  | { readonly kind: "toggle-detail" }
  | { readonly kind: "open-diff" }
  | { readonly kind: "copy" }
  | { readonly kind: "fork" }
  | { readonly kind: "rewind" }
  /** Typed text the transcript has no use for; it belongs in the composer. */
  | { readonly kind: "type"; readonly text: string };

export interface FocusedTranscriptCapabilities {
  readonly hasSelectedItem: boolean;
  readonly canToggleDetail: boolean;
  readonly canOpenDiff?: boolean;
  readonly canCopy: boolean;
  readonly canFork: boolean;
  readonly canRewind: boolean;
}

export function resolveFocusedTranscriptKeyAction(
  key: KeyInfo,
  caps: FocusedTranscriptCapabilities,
): FocusedTranscriptKeyAction {
  if (key.name === "pageup") return { kind: "scroll-page-up" };
  if (key.name === "pagedown") return { kind: "scroll-page-down" };
  if (key.name === "home") return { kind: "scroll-home" };
  if (key.name === "end") return { kind: "scroll-end" };

  if (key.ctrl || key.meta) return { kind: "none" };

  const action = resolveSelectedItemAction(key, caps);
  if (action.kind !== "none") return action;
  const text = typedText(key);
  return text === undefined ? action : { kind: "type", text };
}

function typedText(key: KeyInfo): string | undefined {
  if (key.sequence.length === 0) return undefined;
  if (key.isPasted) return key.sequence;
  // Control sequences (Enter, Backspace, escape codes) are never typed text.
  return key.insertable && !/[\u0000-\u001f\u007f]/.test(key.sequence) ? key.sequence : undefined;
}

function resolveSelectedItemAction(
  key: KeyInfo,
  caps: FocusedTranscriptCapabilities,
): FocusedTranscriptKeyAction {
  if (key.name === "up" || (!key.shift && key.name === "k")) {
    return { kind: "select-prev" };
  }
  if (key.name === "down" || (!key.shift && key.name === "j")) {
    return { kind: "select-next" };
  }
  if (key.name === "return" || key.name === "enter") {
    // Enter is the primary action: an Edited row's diff. Space expands.
    if (caps.hasSelectedItem && caps.canOpenDiff) return { kind: "open-diff" };
    return caps.hasSelectedItem && caps.canToggleDetail
      ? { kind: "toggle-detail" }
      : { kind: "none" };
  }
  if (key.name === "space" || (!key.shift && key.name === "v")) {
    return caps.hasSelectedItem && caps.canToggleDetail
      ? { kind: "toggle-detail" }
      : { kind: "none" };
  }
  if (!key.shift && key.name === "d") {
    return caps.hasSelectedItem && caps.canOpenDiff ? { kind: "open-diff" } : { kind: "none" };
  }
  if (!key.shift && key.name === "c") {
    return caps.hasSelectedItem && caps.canCopy ? { kind: "copy" } : { kind: "none" };
  }
  if (!key.shift && key.name === "f") {
    return caps.hasSelectedItem && caps.canFork ? { kind: "fork" } : { kind: "none" };
  }
  if (!key.shift && key.name === "r") {
    return caps.hasSelectedItem && caps.canRewind ? { kind: "rewind" } : { kind: "none" };
  }
  if (!key.shift && key.sequence === "[") {
    return { kind: "jump-prev-user" };
  }
  if (!key.shift && key.sequence === "]") {
    return { kind: "jump-next-user" };
  }
  return { kind: "none" };
}
