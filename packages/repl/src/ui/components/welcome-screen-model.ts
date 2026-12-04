/**
 * Welcome screen action list and keyboard navigation reducer (FEATURE_324 U10).
 *
 * Aligns with Decision 6: no Ctrl+W binding for worktree (Ctrl+W remains
 * deleteWordLeft); worktree is invoked via `/worktree` or this menu.
 */

import type { KeyInfo } from "../types.js";

export type WelcomeActionId = "resume" | "worktree" | "changelog" | "quit";

export interface WelcomeAction {
  readonly id: WelcomeActionId;
  readonly label: string;
  readonly shortcut?: string;
}

export const WELCOME_ACTIONS: readonly WelcomeAction[] = [
  { id: "resume", label: "Resume session", shortcut: "Ctrl+R" },
  { id: "worktree", label: "New worktree", shortcut: "/worktree" },
  { id: "changelog", label: "Changelog", shortcut: "/changelog" },
  { id: "quit", label: "Quit", shortcut: "Ctrl+Q" },
];

export type WelcomeMenuKeyAction =
  | { readonly type: "none" }
  | { readonly type: "select"; readonly index: number }
  | { readonly type: "activate"; readonly actionId: WelcomeActionId }
  | { readonly type: "focus-composer" };

export function resolveWelcomeMenuKeyAction(
  key: KeyInfo,
  selectedIndex: number,
  count: number = WELCOME_ACTIONS.length,
): WelcomeMenuKeyAction {
  if (key.name === "escape" || (key.name === "tab" && !key.ctrl && !key.meta)) {
    return { type: "focus-composer" };
  }
  if (key.ctrl || key.meta) {
    return { type: "none" };
  }
  if (key.name === "up" || (!key.shift && key.name === "k")) {
    return { type: "select", index: Math.max(0, selectedIndex - 1) };
  }
  if (key.name === "down" || (!key.shift && key.name === "j")) {
    if (selectedIndex >= count - 1) {
      return { type: "focus-composer" };
    }
    return { type: "select", index: selectedIndex + 1 };
  }
  if (key.name === "return" || key.name === "enter" || key.name === "space") {
    const action = WELCOME_ACTIONS[selectedIndex];
    return action ? { type: "activate", actionId: action.id } : { type: "none" };
  }
  return { type: "none" };
}
