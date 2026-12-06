/**
 * Mouse hit testing by region (FEATURE_333 V08): each screen area registers
 * its laid-out node, and a pointer event first lands on a region by row and
 * column before the region turns it into a target. Click targets (rows,
 * options, buttons) register the same way and run their action on a press.
 */

export type PointerRegionId = "overlay" | "card" | "input" | "prompt-line" | "panel" | "transcript";

/** 1-based terminal cells, matching SGR mouse coordinates. */
export interface ScreenRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface PointerRegion {
  id: PointerRegionId;
  rect: ScreenRect;
}

/** The part of a rendered DOM node that layout measurement needs. */
export interface LayoutNode {
  parentNode?: LayoutNode | null;
  yogaNode?: {
    getComputedLeft(): number;
    getComputedTop(): number;
    getComputedWidth(): number;
    getComputedHeight(): number;
  } | null;
}

/** Topmost first: the overlay covers whatever sits under it. */
const REGION_STACK: readonly PointerRegionId[] = ["overlay", "card", "input", "prompt-line", "panel", "transcript"];

function rectContains(rect: ScreenRect, row: number, column: number): boolean {
  return row >= rect.top && row < rect.top + rect.height
    && column >= rect.left && column < rect.left + rect.width;
}

export function resolvePointerRegion(
  regions: readonly PointerRegion[],
  row: number,
  column: number,
): PointerRegionId | undefined {
  return REGION_STACK.find((id) => regions.some((region) => region.id === id && rectContains(region.rect, row, column)));
}

/** The node's screen rectangle from the last computed layout, or undefined before layout. */
export function measureScreenRect(node: LayoutNode): ScreenRect | undefined {
  const yoga = node.yogaNode;
  if (!yoga) return undefined;
  let left = 0;
  let top = 0;
  let current: LayoutNode | null | undefined = node;
  while (current?.parentNode) {
    if (!current.yogaNode) return undefined;
    left += current.yogaNode.getComputedLeft();
    top += current.yogaNode.getComputedTop();
    current = current.parentNode;
  }
  return { top: top + 1, left: left + 1, width: yoga.getComputedWidth(), height: yoga.getComputedHeight() };
}

export interface PointerRegionRegistry {
  /** Registers a mounted region node; call the returned function when it unmounts. */
  attach(id: PointerRegionId, node: LayoutNode): () => void;
  /** Rectangles of every registered region, measured now. */
  regions(): PointerRegion[];
  /** Registers a clickable node and the action a press on it runs. */
  attachTarget(node: LayoutNode, activate: (at: PointerOffset) => void): () => void;
  /** The action of the smallest target under the pointer, so a row wins over its list. */
  targetAt(row: number, column: number): (() => void) | undefined;
}

/** Where a press landed, 0-based from the target's top-left cell. */
export interface PointerOffset {
  readonly row: number;
  readonly column: number;
}

export function createPointerRegionRegistry(): PointerRegionRegistry {
  const entries = new Set<{ id: PointerRegionId; node: LayoutNode }>();
  const targets = new Set<{ node: LayoutNode; activate: (at: PointerOffset) => void }>();
  return {
    attach(id, node) {
      const entry = { id, node };
      entries.add(entry);
      return () => {
        entries.delete(entry);
      };
    },
    regions() {
      const regions: PointerRegion[] = [];
      for (const { id, node } of entries) {
        const rect = measureScreenRect(node);
        if (rect && rect.width > 0 && rect.height > 0) regions.push({ id, rect });
      }
      return regions;
    },
    attachTarget(node, activate) {
      const entry = { node, activate };
      targets.add(entry);
      return () => {
        targets.delete(entry);
      };
    },
    targetAt(row, column) {
      let best: { area: number; activate: () => void } | undefined;
      for (const { node, activate } of targets) {
        const rect = measureScreenRect(node);
        if (!rect || !rectContains(rect, row, column)) continue;
        const area = rect.width * rect.height;
        const at = { row: row - rect.top, column: column - rect.left };
        if (!best || area < best.area) best = { area, activate: () => activate(at) };
      }
      return best?.activate;
    },
  };
}
