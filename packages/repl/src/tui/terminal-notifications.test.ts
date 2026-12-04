import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_NOTIFICATION_DELAY_MS,
  buildDesktopNotificationSequence,
  createTerminalNotificationController,
  supportsOsc9,
  wrapTmuxPassthrough,
} from "./terminal-notifications.js";

describe("terminal-notifications", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds OSC 9 notifications on capable terminals, wraps for tmux, and falls back to BEL", () => {
    expect(supportsOsc9({ WT_SESSION: "wt-1" })).toBe(true);
    expect(supportsOsc9({ TERM_PROGRAM: "iTerm.app" })).toBe(true);
    expect(supportsOsc9({ TERM: "xterm" })).toBe(false);

    expect(buildDesktopNotificationSequence("Approval needed", { WT_SESSION: "wt-1" }))
      .toBe("\x1b]9;Approval needed\x07");
    expect(buildDesktopNotificationSequence("Approval needed", { TERM: "xterm" }))
      .toBe("\x07");

    const wrapped = wrapTmuxPassthrough("\x1b]9;Hello\x07", { TMUX: "/tmp/tmux-1" });
    expect(wrapped).toBe("\x1bPtmux;\x1b\x1b]9;Hello\x07\x1b\\");
  });

  it("never notifies when focus reporting is unsupported or terminal is focused", () => {
    const writes: string[] = [];
    const ctrl = createTerminalNotificationController({
      write: (seq) => writes.push(seq),
      isTTY: true,
      env: { WT_SESSION: "wt-1" },
    });

    // Focus unknown (no focus-in/out report ever received) → treated as focused, no notifications
    ctrl.notifyCompleted("Done");
    ctrl.scheduleApproval("Need approval");
    vi.advanceTimersByTime(APPROVAL_NOTIFICATION_DELAY_MS + 1000);
    expect(writes).toEqual([]);

    // Explicit focus-in → still no notifications
    ctrl.onFocusChange(true);
    ctrl.notifyCompleted("Done");
    expect(writes).toEqual([]);
    ctrl.dispose();
  });

  it("delays approval notification by ~6s when unfocused, cancels on refocus, and prioritizes approval over completion", () => {
    const writes: string[] = [];
    const ctrl = createTerminalNotificationController({
      write: (seq) => writes.push(seq),
      isTTY: true,
      env: { WT_SESSION: "wt-1" },
    });

    ctrl.onFocusChange(false);
    ctrl.scheduleApproval("Permission required · tank");
    // Completion while an approval is pending is suppressed (approval wins)
    ctrl.notifyCompleted("Finished · tank");

    vi.advanceTimersByTime(APPROVAL_NOTIFICATION_DELAY_MS - 100);
    expect(writes).toEqual([]);

    vi.advanceTimersByTime(200);
    expect(writes).toEqual(["\x1b]9;Permission required · tank\x07"]);

    // If user returns before the 6s delay elapses, pending approval notification is cancelled
    ctrl.scheduleApproval("Another permission");
    vi.advanceTimersByTime(2000);
    ctrl.onFocusChange(true);
    vi.advanceTimersByTime(APPROVAL_NOTIFICATION_DELAY_MS);
    expect(writes).toHaveLength(1);

    // Unfocused completion without pending approval fires immediately
    ctrl.cancelApproval();
    ctrl.onFocusChange(false);
    ctrl.notifyCompleted("Run completed · tank");
    expect(writes).toEqual([
      "\x1b]9;Permission required · tank\x07",
      "\x1b]9;Run completed · tank\x07",
    ]);
    ctrl.dispose();
  });
});
