import React from "react";
// FEATURE_093 (v0.7.24): import Box/Text directly from renderer-runtime to
// avoid the `tui/index.ts ↔ components/FullscreenLayout.tsx` barrel cycle.
import { Box, Text } from "../renderer-runtime.js";
import { ScrollBox, type ScrollBoxHandle, type ScrollBoxWindow } from "./ScrollBox.js";
import { ClickTarget, PointerRegion } from "./PointerRegion.js";
import {
  measureFullscreenChromeSlotRows,
  resolveFullscreenChromeSlotText,
} from "./fullscreen-layout-utils.js";

export interface FullscreenChromeSlot {
  visible?: boolean;
  label?: string;
  hint?: string;
  tone?: "dim" | "accent";
  /** Explicit text color (e.g. bright text for a pinned user query). */
  color?: string;
  /** Full-width background color (e.g. band strip for a pinned user query). */
  backgroundColor?: string;
  /** A click on the slot's text runs this, the same action as its hint key. */
  onActivate?: () => void;
}

export interface FullscreenLayoutProps {
  top?: React.ReactNode;
  topRows?: number;
  scrollable?: React.ReactNode;
  renderScrollableWindow?: (window: ScrollBoxWindow) => React.ReactNode;
  bottom: React.ReactNode;
  overlay?: React.ReactNode;
  /** Optional fixed-width right pane rendered beside the main body below `top` (FEATURE_324 U12). */
  right?: React.ReactNode;
  rightWidth?: number;
  /** Replaces the left main pane (transcript + footer) while keeping `top` and `right` intact (FEATURE_324 U17/U18). */
  mainOverride?: React.ReactNode;
  stickyHeader?: FullscreenChromeSlot;
  jumpToLatest?: FullscreenChromeSlot;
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

export const FullscreenLayout: React.FC<FullscreenLayoutProps> = ({
  top,
  topRows = 0,
  scrollable,
  renderScrollableWindow,
  bottom,
  overlay,
  right,
  rightWidth = 0,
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
  const renderChromeSlot = (slot: FullscreenChromeSlot | undefined, text: string | undefined) => {
    if (!text) {
      return null;
    }
    const isBandSlot = Boolean(slot?.backgroundColor || slot?.color);
    return (
      <Box
        paddingX={isBandSlot ? 0 : 1}
        width={isBandSlot ? "100%" : undefined}
        backgroundColor={slot?.backgroundColor}
      >
        <ClickTarget onActivate={slot?.onActivate} flexGrow={isBandSlot ? 1 : undefined}>
          <Text color={slot?.color} dimColor={!slot?.color && slot?.tone !== "accent"}>{text}</Text>
        </ClickTarget>
      </Box>
    );
  };
  const activeRightWidth = right && rightWidth > 0 ? rightWidth : 0;
  const mainWidth = width !== undefined && activeRightWidth > 0
    ? Math.max(20, width - activeRightWidth)
    : width;
  const stickyHeaderText = resolveFullscreenChromeSlotText(stickyHeader);
  const jumpToLatestText = resolveFullscreenChromeSlotText(jumpToLatest);
  const stickyHeaderRows = measureFullscreenChromeSlotRows(stickyHeaderText, mainWidth);
  const stickyHeaderNode = renderChromeSlot(stickyHeader, stickyHeaderText);
  const jumpToLatestNode = overlay ? null : renderChromeSlot(jumpToLatest, jumpToLatestText);
  const effectiveTopRows = Math.max(0, top ? topRows : 0);
  const effectiveViewportHeight = Math.max(0, viewportHeight - stickyHeaderRows - effectiveTopRows);

  const mainColumn = mainOverride ? (
    <PointerRegion id="overlay" flexDirection="column" width={mainWidth} flexGrow={1} flexShrink={1} overflowY="hidden">
      {mainOverride}
    </PointerRegion>
  ) : (
    <Box flexDirection="column" width={mainWidth} flexGrow={1} flexShrink={1} overflowY="hidden">
      <PointerRegion id="transcript" flexDirection="column" flexGrow={1} overflowY="hidden">
        <ScrollBox
          width={mainWidth}
          flexGrow={1}
          flexShrink={1}
          paddingTop={stickyHeaderRows}
          scrollTop={scrollTop}
          scrollHeight={scrollHeight}
          viewportHeight={effectiveViewportHeight}
          stickyScroll={stickyScroll}
          scrollRef={scrollRef}
          onScrollTopChange={onScrollTopChange}
          onStickyChange={onStickyChange}
          onWindowChange={onWindowChange}
          renderWindow={renderScrollableWindow}
          overscanRows={overscanRows}
        >
          {scrollable}
        </ScrollBox>
        {stickyHeaderNode ? (
          <Box position="absolute" top={0} left={0} right={0} flexDirection="column">
            {stickyHeaderNode}
          </Box>
        ) : null}
        {jumpToLatestNode ? (
          <Box position="absolute" bottom={0} left={0} right={0} flexDirection="column">
            {jumpToLatestNode}
          </Box>
        ) : null}
        {overlay ? (
          <Box position="absolute" bottom={0} left={0} right={0} flexDirection="column">
            {overlay}
          </Box>
        ) : null}
      </PointerRegion>
      <Box flexDirection="column" flexShrink={0}>
        {bottom}
      </Box>
    </Box>
  );

  return (
    <Box flexDirection="column" width={width} flexGrow={1} flexShrink={0}>
      {top ? (
        <Box flexDirection="column" flexShrink={0}>
          {top}
        </Box>
      ) : null}
      {right ? (
        <Box flexDirection="row" width={width} flexGrow={1} overflowY="hidden">
          {mainColumn}
          <PointerRegion id="panel" flexDirection="column" width={activeRightWidth || undefined} flexShrink={0} overflowY="hidden">
            {right}
          </PointerRegion>
        </Box>
      ) : (
        mainColumn
      )}
    </Box>
  );
};
