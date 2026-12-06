import { describe, expect, it } from "vitest";
import type { KeyInfo } from "../types.js";
import { reduceListScroll, resolveListKey, scrollbarThumb, type ListScrollState } from "./list-scroll.js";

function key(partial: Partial<KeyInfo>): KeyInfo {
  return { name: "", sequence: "", ctrl: false, meta: false, shift: false, insertable: false, ...partial };
}

describe("resolveListKey", () => {
  it("maps the shared keys every list and overlay uses", () => {
    expect(resolveListKey(key({ name: "up" }))).toEqual({ type: "move", delta: -1 });
    expect(resolveListKey(key({ name: "k", sequence: "k" }))).toEqual({ type: "move", delta: -1 });
    expect(resolveListKey(key({ name: "down" }))).toEqual({ type: "move", delta: 1 });
    expect(resolveListKey(key({ name: "j", sequence: "j" }))).toEqual({ type: "move", delta: 1 });
    expect(resolveListKey(key({ name: "pageup" }))).toEqual({ type: "page", direction: -1 });
    expect(resolveListKey(key({ name: "pagedown" }))).toEqual({ type: "page", direction: 1 });
    expect(resolveListKey(key({ name: "home" }))).toEqual({ type: "edge", edge: "first" });
    expect(resolveListKey(key({ name: "g", sequence: "g" }))).toEqual({ type: "edge", edge: "first" });
    expect(resolveListKey(key({ name: "end" }))).toEqual({ type: "edge", edge: "last" });
    expect(resolveListKey(key({ name: "g", sequence: "G", shift: true }))).toEqual({ type: "edge", edge: "last" });
    expect(resolveListKey(key({ name: "wheelup" }))).toEqual({ type: "wheel", direction: -1 });
    expect(resolveListKey(key({ name: "wheeldown" }))).toEqual({ type: "wheel", direction: 1 });
    expect(resolveListKey(key({ name: "escape" }))).toEqual({ type: "close" });
    expect(resolveListKey(key({ name: "q", sequence: "q" }))).toEqual({ type: "close" });
  });

  it("leaves modified letters and other keys to the view", () => {
    expect(resolveListKey(key({ name: "k", sequence: "k", ctrl: true }))).toBeUndefined();
    expect(resolveListKey(key({ name: "q", sequence: "q", meta: true }))).toBeUndefined();
    expect(resolveListKey(key({ name: "a", sequence: "a" }))).toBeUndefined();
    expect(resolveListKey(key({ name: "u", sequence: "u" }))).toBeUndefined();
    expect(resolveListKey(key({ name: "return" }))).toBeUndefined();
  });
});

describe("reduceListScroll for a scroll-only view", () => {
  const view: ListScrollState = { count: 50, viewport: 10, offset: 5 };

  it("moves, pages and jumps the viewport within its bounds", () => {
    expect(reduceListScroll(view, { type: "move", delta: -1 }).offset).toBe(4);
    expect(reduceListScroll(view, { type: "page", direction: 1 }).offset).toBe(14);
    expect(reduceListScroll(view, { type: "page", direction: -1 }).offset).toBe(0);
    expect(reduceListScroll(view, { type: "edge", edge: "last" }).offset).toBe(40);
    expect(reduceListScroll(view, { type: "edge", edge: "first" }).offset).toBe(0);
    expect(reduceListScroll({ ...view, offset: 40 }, { type: "move", delta: 1 }).offset).toBe(40);
  });

  it("scrolls several rows per wheel notch", () => {
    expect(reduceListScroll(view, { type: "wheel", direction: 1 }).offset).toBe(8);
    expect(reduceListScroll(view, { type: "wheel", direction: -1 }).offset).toBe(2);
  });

  it("keeps a short view at the top", () => {
    expect(reduceListScroll({ count: 3, viewport: 10, offset: 0 }, { type: "edge", edge: "last" }).offset).toBe(0);
  });
});

describe("reduceListScroll for a selection list", () => {
  const list: ListScrollState = { count: 30, viewport: 5, offset: 0, selected: 0 };

  it("moves the selection and keeps it in view", () => {
    const down = reduceListScroll({ ...list, selected: 4 }, { type: "move", delta: 1 });
    expect(down).toEqual({ ...list, selected: 5, offset: 1 });
    const up = reduceListScroll({ ...list, selected: 10, offset: 10 }, { type: "move", delta: -1 });
    expect(up).toEqual({ ...list, selected: 9, offset: 9 });
  });

  it("pages and jumps the selection", () => {
    expect(reduceListScroll(list, { type: "page", direction: 1 }).selected).toBe(4);
    expect(reduceListScroll(list, { type: "edge", edge: "last" })).toEqual({ ...list, selected: 29, offset: 25 });
    expect(reduceListScroll({ ...list, selected: 29, offset: 25 }, { type: "edge", edge: "first" })).toEqual(list);
  });

  it("moves the selection one row per wheel notch", () => {
    expect(reduceListScroll({ ...list, selected: 3 }, { type: "wheel", direction: 1 }).selected).toBe(4);
  });

  it("selects a clicked row in the viewport", () => {
    expect(reduceListScroll({ ...list, offset: 10, selected: 10 }, { type: "click", row: 2 }).selected).toBe(12);
    expect(reduceListScroll(list, { type: "click", row: 40 }).selected).toBe(0);
  });

  it("stays put on an empty list", () => {
    expect(reduceListScroll({ count: 0, viewport: 5, offset: 0, selected: 0 }, { type: "move", delta: 1 }))
      .toEqual({ count: 0, viewport: 5, offset: 0, selected: 0 });
  });
});

describe("scrollbarThumb", () => {
  it("has no thumb when everything fits", () => {
    expect(scrollbarThumb({ offset: 0, viewport: 10, total: 10 })).toBeNull();
    expect(scrollbarThumb({ offset: 0, viewport: 10, total: 3 })).toBeNull();
  });

  it("sizes the thumb by the visible share and moves it from top to bottom", () => {
    expect(scrollbarThumb({ offset: 0, viewport: 10, total: 20 })).toEqual({ start: 0, size: 5 });
    expect(scrollbarThumb({ offset: 10, viewport: 10, total: 20 })).toEqual({ start: 5, size: 5 });
    expect(scrollbarThumb({ offset: 0, viewport: 10, total: 1000 })).toEqual({ start: 0, size: 1 });
    expect(scrollbarThumb({ offset: 990, viewport: 10, total: 1000 })).toEqual({ start: 9, size: 1 });
  });
});
