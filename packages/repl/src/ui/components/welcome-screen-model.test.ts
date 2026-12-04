import { describe, expect, it } from "vitest";
import type { KeyInfo } from "../types.js";
import {
  WELCOME_ACTIONS,
  resolveWelcomeMenuKeyAction,
} from "./welcome-screen-model.js";

function key(overrides: Partial<KeyInfo>): KeyInfo {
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

describe("welcome-screen-model", () => {
  it("lists Resume, New worktree (no Ctrl+W), Changelog, and Quit", () => {
    expect(WELCOME_ACTIONS.map((a) => a.id)).toEqual([
      "resume",
      "worktree",
      "changelog",
      "quit",
    ]);
    const worktree = WELCOME_ACTIONS.find((a) => a.id === "worktree");
    expect(worktree?.shortcut).not.toBe("Ctrl+W");
    expect(worktree?.shortcut).toBe("/worktree");
    expect(WELCOME_ACTIONS.find((a) => a.id === "resume")?.shortcut).toBe("Ctrl+R");
    expect(WELCOME_ACTIONS.find((a) => a.id === "quit")?.shortcut).toBe("Ctrl+Q");
  });

  it("navigates actions with Up/Down, activates on Enter, and returns to composer on Esc or Down past end", () => {
    // Up/Down inside menu
    expect(resolveWelcomeMenuKeyAction(key({ name: "up" }), 2, WELCOME_ACTIONS.length))
      .toEqual({ type: "select", index: 1 });
    expect(resolveWelcomeMenuKeyAction(key({ name: "up" }), 0, WELCOME_ACTIONS.length))
      .toEqual({ type: "select", index: 0 });
    expect(resolveWelcomeMenuKeyAction(key({ name: "down" }), 1, WELCOME_ACTIONS.length))
      .toEqual({ type: "select", index: 2 });
    // Down from the last item drops straight back into the composer
    expect(resolveWelcomeMenuKeyAction(key({ name: "down" }), WELCOME_ACTIONS.length - 1, WELCOME_ACTIONS.length))
      .toEqual({ type: "focus-composer" });
    // Enter activates selected action
    expect(resolveWelcomeMenuKeyAction(key({ name: "return" }), 2, WELCOME_ACTIONS.length))
      .toEqual({ type: "activate", actionId: "changelog" });
    // Esc or Tab returns to composer
    expect(resolveWelcomeMenuKeyAction(key({ name: "escape" }), 1, WELCOME_ACTIONS.length))
      .toEqual({ type: "focus-composer" });
    expect(resolveWelcomeMenuKeyAction(key({ name: "tab" }), 1, WELCOME_ACTIONS.length))
      .toEqual({ type: "focus-composer" });
  });
});
