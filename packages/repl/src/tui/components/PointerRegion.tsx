import React, { createContext, useCallback, useContext, useRef } from "react";
import { Box } from "../renderer-runtime.js";
import type { LayoutNode, PointerOffset, PointerRegionId, PointerRegionRegistry } from "../core/pointer-regions.js";

const PointerRegionContext = createContext<PointerRegionRegistry | undefined>(undefined);

/** Supplies the registry that every PointerRegion below registers into. */
export const PointerRegionProvider = PointerRegionContext.Provider;

export type PointerRegionProps = React.PropsWithChildren<Record<string, unknown>> & {
  readonly id: PointerRegionId;
};

/** A Box whose laid-out rectangle is the named mouse region. Box props pass through. */
export const PointerRegion: React.FC<PointerRegionProps> = ({ id, children, ...boxProps }) => {
  const registry = useContext(PointerRegionContext);
  const ref = useCallback(
    (node: LayoutNode | null) => (node && registry ? registry.attach(id, node) : undefined),
    [registry, id],
  );
  return <Box ref={ref} {...boxProps}>{children}</Box>;
};

export type ClickTargetProps = React.PropsWithChildren<Record<string, unknown>> & {
  /** What a press on this Box does; the same action its key runs. Without one it is a plain Box. */
  readonly onActivate?: (at: PointerOffset) => void;
};

/** A Box a mouse press activates. Box props pass through. */
export const ClickTarget: React.FC<ClickTargetProps> = ({ onActivate, children, ...boxProps }) => {
  const registry = useContext(PointerRegionContext);
  const activateRef = useRef(onActivate);
  activateRef.current = onActivate;
  const enabled = onActivate !== undefined;
  const ref = useCallback(
    (node: LayoutNode | null) => (node && registry && enabled
      ? registry.attachTarget(node, (at) => activateRef.current?.(at))
      : undefined),
    [registry, enabled],
  );
  return <Box ref={ref} {...boxProps}>{children}</Box>;
};
