/**
 * Shell chrome (FEATURE_324 U06): the fullscreen top bar, the hint line under
 * the composer and the compaction note above it. Content comes from
 * `view-models/shell-chrome.ts`.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import type { ContextUsageView, HintKey } from "../view-models/shell-chrome.js";

const SEPARATOR = " │ ";

export const ContextUsage: React.FC<{ usage: ContextUsageView }> = ({ usage }) => {
  const theme = useTheme();
  return (
    <Text wrap="truncate">
      {usage.worker ? <Text color={theme.colors.dim}>worker </Text> : null}
      <Text color={theme.colors.hi} bold>{usage.current}</Text>
      {usage.window ? <Text color={theme.colors.dim}> / {usage.window}</Text> : null}
    </Text>
  );
};

export interface TopBarProps {
  title?: string;
  cwd: string;
  usage?: ContextUsageView;
}

/** `title │ ~/x/tank ……… 41k / 1.0M`; fullscreen only. */
export const TopBar: React.FC<TopBarProps> = ({ title, cwd, usage }) => {
  const theme = useTheme();
  return (
    <Box paddingX={1} flexDirection="row" flexShrink={0}>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {title ? <Text color={theme.colors.hi} bold>{title}</Text> : null}
          {title ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          <Text color={theme.colors.dim}>{cwd}</Text>
        </Text>
      </Box>
      {usage ? <Box flexShrink={0} marginLeft={1}><ContextUsage usage={usage} /></Box> : null}
    </Box>
  );
};

export interface HintLineProps {
  keys: readonly HintKey[];
  /** Context usage at the right end where there is no top bar. */
  usage?: ContextUsageView;
}

/** `Enter:send │ Ctrl+O:transcript │ ?:shortcuts` — keys bold, labels dim. */
export const HintLine: React.FC<HintLineProps> = ({ keys, usage }) => {
  const theme = useTheme();
  return (
    <Box paddingX={1} flexDirection="row">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {keys.map((hint, index) => (
            <React.Fragment key={hint.label}>
              {index > 0 ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
              <Text color={theme.colors.hi} bold>{hint.key}</Text>
              <Text color={theme.colors.dim}>:{hint.label}</Text>
            </React.Fragment>
          ))}
        </Text>
      </Box>
      {usage ? <Box flexShrink={0} marginLeft={1}><ContextUsage usage={usage} /></Box> : null}
    </Box>
  );
};

/** Right-aligned above the composer once compaction is near. */
export const CompactionNote: React.FC<{ text: string }> = ({ text }) => {
  const theme = useTheme();
  return (
    <Box paddingX={1} justifyContent="flex-end">
      <Text color={text.startsWith("0%") ? theme.colors.warning : theme.colors.dim} wrap="truncate">{text}</Text>
    </Box>
  );
};
