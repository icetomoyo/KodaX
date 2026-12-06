import type { TranscriptScreenBuffer } from "./screen.js";

export function resolveTranscriptDragEdgeScrollDirection(
  buffer: TranscriptScreenBuffer,
  screenRow: number,
): -1 | 0 | 1 {
  if (buffer.rows.length === 0) {
    return 0;
  }

  if (screenRow < buffer.topRow) {
    return 1;
  }

  if (screenRow > buffer.bottomRow) {
    return -1;
  }

  return 0;
}

/** How often a drag held past the transcript edge scrolls one more row. */
export const EDGE_AUTO_SCROLL_INTERVAL_MS = 50;

export interface EdgeAutoScroller {
  /** The pointer's edge direction on the latest drag event; 0 when it is inside. */
  update(direction: -1 | 0 | 1): void;
  stop(): void;
}

/**
 * A selection drag held past the top or bottom edge sends no further mouse
 * events, so a timer keeps scrolling until the pointer returns or is released.
 */
export function createEdgeAutoScroller(
  onTick: (direction: -1 | 1) => void,
  intervalMs = EDGE_AUTO_SCROLL_INTERVAL_MS,
): EdgeAutoScroller {
  let direction: -1 | 0 | 1 = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    direction = 0;
  };
  return {
    update(next) {
      if (next === direction) return;
      stop();
      if (next === 0) return;
      direction = next;
      onTick(next);
      timer = setInterval(() => onTick(next), intervalMs);
    },
    stop,
  };
}
