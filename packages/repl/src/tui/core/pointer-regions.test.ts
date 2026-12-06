import { describe, expect, it } from "vitest";
import {
  createPointerRegionRegistry,
  measureScreenRect,
  resolvePointerRegion,
  type LayoutNode,
  type PointerRegion,
} from "./pointer-regions.js";

function node(left: number, top: number, width: number, height: number, parentNode?: LayoutNode): LayoutNode {
  return {
    parentNode,
    yogaNode: {
      getComputedLeft: () => left,
      getComputedTop: () => top,
      getComputedWidth: () => width,
      getComputedHeight: () => height,
    },
  };
}

describe("pointer regions", () => {
  // 100 columns: transcript on the left, a 30-column panel on the right,
  // an overlay over the bottom of the transcript, the input under it.
  const regions: PointerRegion[] = [
    { id: "transcript", rect: { top: 2, left: 1, width: 70, height: 20 } },
    { id: "panel", rect: { top: 2, left: 71, width: 30, height: 29 } },
    { id: "overlay", rect: { top: 15, left: 1, width: 70, height: 7 } },
    { id: "input", rect: { top: 24, left: 1, width: 70, height: 3 } },
  ];

  it("finds the region by row and column, so a panel row is not the transcript row", () => {
    expect(resolvePointerRegion(regions, 5, 10)).toBe("transcript");
    expect(resolvePointerRegion(regions, 5, 80)).toBe("panel");
    expect(resolvePointerRegion(regions, 25, 10)).toBe("input");
  });

  it("lets the overlay cover the transcript under it", () => {
    expect(resolvePointerRegion(regions, 16, 10)).toBe("overlay");
  });

  it("finds nothing outside every region", () => {
    expect(resolvePointerRegion(regions, 1, 10)).toBeUndefined();
    expect(resolvePointerRegion(regions, 23, 10)).toBeUndefined();
  });

  it("measures a node's 1-based screen rectangle from its layout ancestors", () => {
    const root = node(0, 0, 100, 30);
    const column = node(0, 1, 70, 29, root);
    const transcript = node(2, 3, 20, 5, column);
    expect(measureScreenRect(transcript)).toEqual({ top: 5, left: 3, width: 20, height: 5 });
  });

  it("skips a node that has not been laid out", () => {
    expect(measureScreenRect({ parentNode: node(0, 0, 10, 10) })).toBeUndefined();
  });

  it("registers a node until its detach runs", () => {
    const registry = createPointerRegionRegistry();
    const root = node(0, 0, 100, 30);
    const detach = registry.attach("panel", node(70, 1, 30, 29, root));
    expect(registry.regions()).toEqual([{ id: "panel", rect: { top: 2, left: 71, width: 30, height: 29 } }]);
    detach();
    expect(registry.regions()).toEqual([]);
  });
});

describe("click targets", () => {
  it("activates the smallest target under the pointer", () => {
    const registry = createPointerRegionRegistry();
    const root = node(0, 0, 100, 30);
    const panel = node(70, 1, 30, 29, root);
    const activated: string[] = [];
    registry.attachTarget(panel, () => activated.push("panel"));
    registry.attachTarget(node(0, 4, 30, 1, panel), () => activated.push("row"));
    registry.targetAt(6, 80)?.();
    registry.targetAt(10, 80)?.();
    expect(activated).toEqual(["row", "panel"]);
  });

  it("tells the action where in its node the press landed", () => {
    const registry = createPointerRegionRegistry();
    const offsets: Array<{ row: number; column: number }> = [];
    registry.attachTarget(node(10, 4, 40, 2, node(0, 0, 100, 30)), (at) => offsets.push(at));
    registry.targetAt(6, 15)?.();
    expect(offsets).toEqual([{ row: 1, column: 4 }]);
  });

  it("finds no target outside every target or after it detaches", () => {
    const registry = createPointerRegionRegistry();
    const detach = registry.attachTarget(node(0, 0, 10, 1, node(0, 0, 100, 30)), () => undefined);
    expect(registry.targetAt(2, 5)).toBeUndefined();
    expect(registry.targetAt(1, 5)).toBeDefined();
    detach();
    expect(registry.targetAt(1, 5)).toBeUndefined();
  });
});
