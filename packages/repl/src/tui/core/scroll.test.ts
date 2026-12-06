import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEdgeAutoScroller } from "./scroll.js";

describe("edge auto-scroller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps scrolling while the pointer is held past an edge", () => {
    const ticks: number[] = [];
    const scroller = createEdgeAutoScroller((direction) => ticks.push(direction), 50);
    scroller.update(1);
    expect(ticks).toEqual([1]);
    vi.advanceTimersByTime(160);
    expect(ticks).toEqual([1, 1, 1, 1]);
    scroller.stop();
  });

  it("does not restart or speed up when the same edge is reported again", () => {
    const ticks: number[] = [];
    const scroller = createEdgeAutoScroller((direction) => ticks.push(direction), 50);
    scroller.update(-1);
    vi.advanceTimersByTime(30);
    scroller.update(-1);
    vi.advanceTimersByTime(30);
    expect(ticks).toEqual([-1, -1]);
    scroller.stop();
  });

  it("stops when the pointer comes back inside and when stopped", () => {
    const ticks: number[] = [];
    const scroller = createEdgeAutoScroller((direction) => ticks.push(direction), 50);
    scroller.update(1);
    scroller.update(0);
    vi.advanceTimersByTime(200);
    expect(ticks).toEqual([1]);
    scroller.update(-1);
    scroller.stop();
    vi.advanceTimersByTime(200);
    expect(ticks).toEqual([1, -1]);
  });
});
