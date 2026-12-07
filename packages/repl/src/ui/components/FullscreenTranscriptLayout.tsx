import React from "react";
import { FullscreenLayout } from "../../tui/components/FullscreenLayout.js";
import type { ScrollBoxHandle, ScrollBoxWindow } from "../../tui/components/ScrollBox.js";

export interface FullscreenTranscriptChromeSlot {
  visible?: boolean;
  label?: string;
  hint?: string;
  tone?: "dim" | "accent";
  color?: string;
  backgroundColor?: string;
  onActivate?: () => void;
}

export interface FullscreenTranscriptLayoutProps {
  top?: React.ReactNode;
  topRows?: number;
  transcript?: React.ReactNode;
  renderTranscriptWindow?: (window: ScrollBoxWindow) => React.ReactNode;
  footer: React.ReactNode;
  overlay?: React.ReactNode;
  /** Optional right sidebar rendered below `top` (FEATURE_324 U12). */
  right?: React.ReactNode;
  rightWidth?: number;
  /** Optional replacement for the left main pane while keeping `top` and `right` intact (FEATURE_324 U17/U18). */
  mainOverride?: React.ReactNode;
  stickyHeader?: FullscreenTranscriptChromeSlot;
  jumpToLatest?: FullscreenTranscriptChromeSlot;
  width?: number;
  scrollTop?: number;
  scrollHeight?: number;
  viewportHeight?: number;
  stickyScroll?: boolean;
  scrollRef?: React.Ref<ScrollBoxHandle>;
  onScrollTopChange?: (nextScrollTop: number) => void;
  onStickyChange?: (sticky: boolean) => void;
  onWindowChange?: (window: ScrollBoxWindow) => void;
  /** FEATURE_214 (v0.7.46) — overscan margin rows for React-bypass scrolling. */
  overscanRows?: number;
}

export const FullscreenTranscriptLayout: React.FC<FullscreenTranscriptLayoutProps> = ({
  top,
  topRows = 0,
  transcript,
  renderTranscriptWindow,
  footer,
  overlay,
  right,
  rightWidth,
  mainOverride,
  stickyHeader,
  jumpToLatest,
  width,
  scrollTop = 0,
  scrollHeight = 0,
  viewportHeight = 0,
  stickyScroll = true,
  scrollRef,
  onScrollTopChange,
  onStickyChange,
  onWindowChange,
  overscanRows,
}) => {
  return (
    <FullscreenLayout
      width={width}
      top={top}
      topRows={topRows}
      right={right}
      rightWidth={rightWidth}
      mainOverride={mainOverride}
      stickyHeader={stickyHeader}
      jumpToLatest={jumpToLatest}
      scrollable={transcript}
      renderScrollableWindow={renderTranscriptWindow}
      overlay={overlay}
      bottom={footer}
      scrollTop={scrollTop}
      scrollHeight={scrollHeight}
      viewportHeight={viewportHeight}
      stickyScroll={stickyScroll}
      scrollRef={scrollRef}
      onScrollTopChange={onScrollTopChange}
      onStickyChange={onStickyChange}
      onWindowChange={onWindowChange}
      overscanRows={overscanRows}
    />
  );
};
