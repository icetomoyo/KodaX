/**
 * Shared list and scroll controller for overlays and lists (FEATURE_333 V09).
 *
 * One key set moves every list: ↑↓/j k, PgUp/PgDn, g/G and Home/End, the
 * wheel, and q/Esc to close. A view without `selected` scrolls its viewport;
 * a view with `selected` moves the selection and keeps it in view. Each view
 * handles only its own extra keys.
 */
import type { KeyInfo } from "../types.js";

export interface ListScrollState {
  readonly count: number;
  readonly viewport: number;
  readonly offset: number;
  readonly selected?: number;
}

export type ListScrollAction =
  | { readonly type: "move"; readonly delta: number }
  | { readonly type: "page"; readonly direction: -1 | 1 }
  | { readonly type: "edge"; readonly edge: "first" | "last" }
  | { readonly type: "wheel"; readonly direction: -1 | 1 }
  | { readonly type: "click"; readonly row: number };

export type ListKeyAction = ListScrollAction | { readonly type: "close" };

/** Rows one wheel notch scrolls in a scroll-only view. */
const WHEEL_ROWS = 3;

export function resolveListKey(key: KeyInfo): ListKeyAction | undefined {
  if (key.name === "escape") return { type: "close" };
  if (key.name === "up") return { type: "move", delta: -1 };
  if (key.name === "down") return { type: "move", delta: 1 };
  if (key.name === "pageup") return { type: "page", direction: -1 };
  if (key.name === "pagedown") return { type: "page", direction: 1 };
  if (key.name === "home") return { type: "edge", edge: "first" };
  if (key.name === "end") return { type: "edge", edge: "last" };
  if (key.name === "wheelup") return { type: "wheel", direction: -1 };
  if (key.name === "wheeldown") return { type: "wheel", direction: 1 };
  if (key.ctrl || key.meta) return undefined;
  switch (key.sequence) {
    case "k": return { type: "move", delta: -1 };
    case "j": return { type: "move", delta: 1 };
    case "g": return { type: "edge", edge: "first" };
    case "G": return { type: "edge", edge: "last" };
    case "q": return { type: "close" };
    default: return undefined;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function reduceListScroll(state: ListScrollState, action: ListScrollAction): ListScrollState {
  const maxOffset = Math.max(0, state.count - state.viewport);
  const page = Math.max(1, state.viewport - 1);
  if (state.selected === undefined) {
    const target = action.type === "move" ? state.offset + action.delta
      : action.type === "page" ? state.offset + action.direction * page
        : action.type === "edge" ? (action.edge === "first" ? 0 : maxOffset)
          : action.type === "wheel" ? state.offset + action.direction * WHEEL_ROWS
            : state.offset;
    return { ...state, offset: clamp(target, 0, maxOffset) };
  }
  if (state.count === 0) return state;
  const target = action.type === "move" ? state.selected + action.delta
    : action.type === "page" ? state.selected + action.direction * page
      : action.type === "edge" ? (action.edge === "first" ? 0 : state.count - 1)
        : action.type === "wheel" ? state.selected + action.direction
          : state.offset + action.row < state.count ? state.offset + action.row : state.selected;
  const selected = clamp(target, 0, state.count - 1);
  // Scroll just enough to keep the selection inside the viewport.
  const offset = clamp(state.offset, selected - state.viewport + 1, selected);
  return { ...state, selected, offset: clamp(offset, 0, maxOffset) };
}

/**
 * Rows of a `viewport`-tall scrollbar the thumb covers: its size is the visible
 * share of the content and its position follows the offset. Null when the
 * content fits, so no bar is drawn.
 */
export function scrollbarThumb(scroll: {
  readonly offset: number;
  readonly viewport: number;
  readonly total: number;
}): { readonly start: number; readonly size: number } | null {
  const { offset, viewport, total } = scroll;
  if (viewport <= 0 || total <= viewport) return null;
  const size = clamp(Math.round((viewport * viewport) / total), 1, viewport);
  const maxOffset = total - viewport;
  const start = Math.round((clamp(offset, 0, maxOffset) / maxOffset) * (viewport - size));
  return { start, size };
}
