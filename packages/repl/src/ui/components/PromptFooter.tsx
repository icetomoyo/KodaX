import React from "react";
import { Box, PointerRegion, Text } from "../tui.js";
import { SYMBOLS, useTheme } from "../themes/index.js";

const ITEM_SEPARATOR = SYMBOLS.attribute;

export interface PromptFooterSurfaceItem {
  id: string;
  label: string;
  accent?: boolean;
}

export interface PromptFooterLeftSideProps {
  items?: readonly PromptFooterSurfaceItem[];
}

export const PromptFooterLeftSide: React.FC<PromptFooterLeftSideProps> = ({
  items = [],
}) => {
  const visibleItems = items.filter((item) => item.label.trim().length > 0);
  const theme = useTheme();
  if (visibleItems.length === 0) {
    return null;
  }

  return (
    <Box flexGrow={1}>
      {visibleItems.map((item, index) => (
        <React.Fragment key={item.id}>
          <Text color={item.accent ? theme.colors.hi : theme.colors.dim} bold={item.accent}>
            {item.label}
          </Text>
          {index < visibleItems.length - 1 ? <Text dimColor>{ITEM_SEPARATOR}</Text> : null}
        </React.Fragment>
      ))}
    </Box>
  );
};

export interface PromptFooterRightSideProps {
  items?: readonly PromptFooterSurfaceItem[];
}

export const PromptFooterRightSide: React.FC<PromptFooterRightSideProps> = ({
  items = [],
}) => {
  const visibleItems = items.filter((item) => item.label.trim().length > 0);
  const theme = useTheme();
  if (visibleItems.length === 0) {
    return null;
  }

  return (
    <Box justifyContent="flex-end">
      {visibleItems.map((item, index) => (
        <React.Fragment key={item.id}>
          <Text color={item.accent ? theme.colors.hi : theme.colors.dim} bold={item.accent}>
            {item.label}
          </Text>
          {index < visibleItems.length - 1 ? <Text dimColor>{ITEM_SEPARATOR}</Text> : null}
        </React.Fragment>
      ))}
    </Box>
  );
};

export interface PromptFooterProps {
  left?: React.ReactNode;
  right?: React.ReactNode;
  queued?: React.ReactNode;
  stashNotice?: React.ReactNode;
  notifications?: React.ReactNode;
  activityBar?: React.ReactNode;
  /**
   * FEATURE_097 (v0.7.34) — todo list slot. Mounted between the
   * activity bar (spinner) and the composer so the Scout-seeded plan
   * list sits directly under the spinner, above the user prompt and
   * the BackgroundTaskBar. Layout reference: docs/features/v0.7.34.md
   * §"挂载点".
   */
  todoSurface?: React.ReactNode;
  /** Right-aligned note just above the composer, e.g. how close auto-compaction is. */
  compactionNote?: React.ReactNode;
  composer: React.ReactNode;
  /** Key hints directly under the composer. */
  hintLine?: React.ReactNode;
  inlineSuggestions?: React.ReactNode;
  taskBar?: React.ReactNode;
  inlineDialogs?: React.ReactNode;
}

export const PromptFooter: React.FC<PromptFooterProps> = ({
  left,
  right,
  queued,
  stashNotice,
  notifications,
  activityBar,
  todoSurface,
  compactionNote,
  composer,
  hintLine,
  inlineSuggestions,
  taskBar,
  inlineDialogs,
}) => {
  return (
    <Box flexDirection="column">
      {(left || right) ? (
        <Box paddingX={1}>
          <Box flexGrow={1}>{left}</Box>
          {right}
        </Box>
      ) : null}
      {stashNotice}
      {notifications}
      {activityBar}
      {todoSurface}
      {queued}
      {compactionNote}
      {composer}
      {hintLine ? <PointerRegion id="prompt-line" flexDirection="column">{hintLine}</PointerRegion> : null}
      {inlineSuggestions}
      {inlineDialogs}
      {taskBar}
    </Box>
  );
};

