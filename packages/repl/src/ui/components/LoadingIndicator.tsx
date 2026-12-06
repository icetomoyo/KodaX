/**
 * Spinner and the shared spinner clock every spinner-cadence component uses.
 */

import React, { useState, useEffect } from "react";
import { Text } from "../tui.js";
import { SPINNER_FRAMES, useTheme } from "../themes/index.js";
import type { Theme } from "../types.js";

// === Types ===

export interface SpinnerProps {
  /** Color - 颜色 */
  color?: string;
  /** Theme - 主题 */
  theme?: Theme;
}

// === Constants ===

/**
 * v0.7.41 — module-level shared 80ms clock for every spinner-related
 * React component (`<Spinner>`, `<ActivityLine>`'s clocks, any future
 * spinner-row child that needs to re-render at the spinner cadence).
 *
 * Why shared, not per-component setInterval:
 *
 *   - **Drift / un-sync (primary reason).** KodaX's vendored renderer
 *     runs in LegacyRoot mode by default
 *     (`packages/repl/src/tui/core/engine.js:181`), where React 18 does
 *     NOT auto-batch setState across `setInterval` callbacks. Two
 *     independent 80ms timers, started at different absolute moments
 *     X and Y, tick at X+80n and Y+80n forever. Each fires its own
 *     event-loop task → two separate React commits with different
 *     `tick` values. Even though the cell-level diff renderer
 *     (`packages/repl/src/tui/substrate/ink/cell-renderer.ts:100-117`)
 *     + 33ms `onRender` throttle (`engine.js:147-155`, ~30fps) absorb
 *     the stdout writes, the *React state* between the two commits
 *     is briefly out of sync — glyph might advance to frame 5 while
 *     the stats tail still shows the elapsed-second from frame 4. A
 *     shared timer puts both setStates in the same callback so they
 *     commit at the same absolute moment.
 *
 *   - **claudecode parity.** claudecode uses a single timer for the
 *     whole `SpinnerAnimationRow` (`useAnimationFrame(50)` driving
 *     glyph + verb + elapsed + tokens together).
 *
 *   - **Lifecycle simplicity.** One ref-counted timer has one cleanup
 *     path; N independent setIntervals have N. Past KodaX timer-
 *     coupling bugs (user-cited; predate this slice) are the
 *     institutional signal that asynchronous spinner timers misbehave
 *     in edge cases (StrictMode double-mount, concurrent root mode if
 *     ever enabled, hot-reload during dev).
 *
 * Ref-counting: the underlying `setInterval` is created lazily on the
 * first `subscribe` and torn down when the last listener unsubscribes,
 * so an idle REPL (no spinner mounted) holds no timer at all.
 *
 * StrictMode: React 18 double-invokes effects during dev; each
 * `subscribe` call gets its own listener closure, and the matching
 * cleanup removes exactly that closure from the Set — strict-mode
 * mount→cleanup→mount cycles converge to the right subscriber count.
 */
const SPINNER_TICK_INTERVAL_MS = 80;
/** Reduced motion keeps one beat a second, so a running session still visibly moves. */
const REDUCED_MOTION_TICK_INTERVAL_MS = 1000;

const sharedSpinnerListeners = new Set<() => void>();
let sharedSpinnerTimer: ReturnType<typeof setInterval> | null = null;
let reducedMotion = false;

/**
 * The user's reduce-motion setting: the spinner slows to one beat a second
 * and one-frame flashes stop. Takes effect when the clock next starts.
 */
export function setReducedMotion(on: boolean): void {
  reducedMotion = on;
}

function dispatchSharedSpinnerTick(): void {
  // Snapshot to a local array so a listener calling unsubscribe during
  // dispatch (e.g. a parent unmounting a child mid-tick) doesn't mutate
  // the Set while we iterate.
  const snapshot = Array.from(sharedSpinnerListeners);
  for (const listener of snapshot) {
    listener();
  }
}

function subscribeToSharedSpinnerClock(listener: () => void): () => void {
  sharedSpinnerListeners.add(listener);
  if (sharedSpinnerTimer === null) {
    sharedSpinnerTimer = setInterval(dispatchSharedSpinnerTick,
      reducedMotion ? REDUCED_MOTION_TICK_INTERVAL_MS : SPINNER_TICK_INTERVAL_MS);
  }
  return () => {
    sharedSpinnerListeners.delete(listener);
    if (sharedSpinnerListeners.size === 0 && sharedSpinnerTimer !== null) {
      clearInterval(sharedSpinnerTimer);
      sharedSpinnerTimer = null;
    }
  };
}

/**
 * Returns a monotonically-incrementing tick counter that advances every
 * `SPINNER_TICK_INTERVAL_MS` on a SINGLE shared `setInterval`. All
 * consumers receive their tick from the same dispatch callback, so each
 * tick's setStates commit at the same absolute moment — the cell-level
 * diff renderer + 33fps `onRender` throttle then collapse them into one
 * stdout write.
 *
 * When `active === false` the hook subscribes nothing (no work) and
 * returns a stable 0 — used by `<ActivityLine>` to stop its clocks
 * while it waits on the user.
 */
export function useSharedSpinnerTick(active: boolean = true): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    return subscribeToSharedSpinnerClock(() => {
      // Natural increment — JS number stays precise to 2^53, i.e.
      // ~22M years at 12.5 Hz. Consumers mod by their own period
      // (e.g. `tick % SPINNER_FRAMES.length` for glyph rotation),
      // so no boundary jump like a fixed-width mask would produce.
      setTick((n) => n + 1);
    });
  }, [active]);
  return tick;
}

/**
 * Shows each new `signal` until the shared clock has ticked twice, so a
 * flash raised just before a tick still lasts a whole beat. Adds no timer
 * of its own, and shows nothing when motion is reduced.
 */
export function useOneFrameFlash<T>(signal: T | undefined): T | undefined {
  const [shown, setShown] = useState<T | undefined>(undefined);
  useEffect(() => {
    if (signal === undefined || reducedMotion) {
      setShown(undefined);
      return;
    }
    setShown(signal);
    let ticks = 0;
    const stop = subscribeToSharedSpinnerClock(() => {
      ticks += 1;
      if (ticks < 2) return;
      stop();
      setShown(undefined);
    });
    return stop;
  }, [signal]);
  return shown;
}

// === Test-only exports (NOT public API) ===

/** v0.7.41 — exported for SharedSpinnerClock.test.ts only. */
export function _peekSharedSpinnerListenerCount(): number {
  return sharedSpinnerListeners.size;
}

/** v0.7.41 — exported for SharedSpinnerClock.test.ts only. */
export function _peekSharedSpinnerTimerActive(): boolean {
  return sharedSpinnerTimer !== null;
}

// === Components ===

/**
 * Spinner — braille-glyph rotation tied to the shared 80ms tick. Used
 * standalone (e.g. assistant header) and inside `TranscriptRowRenderer`'s
 * loading-indicator row. All instances cycle in lockstep.
 */
export const Spinner: React.FC<SpinnerProps> = ({ color, theme: themeProp }) => {
  // useTheme() runs unconditionally so hook order never depends on themeProp.
  const activeTheme = useTheme();
  const theme = themeProp ?? activeTheme;
  const tick = useSharedSpinnerTick(true);
  const frame = tick % SPINNER_FRAMES.length;
  const spinnerColor = color ?? theme.colors.text;

  return (
    <Text color={spinnerColor}>{SPINNER_FRAMES[frame]}</Text>
  );
};
