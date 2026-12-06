/**
 * The detail view's search line (FEATURE_333 V17): `/ query` with the cursor,
 * the match position at the right end, and the current match's text below.
 * Its keys are on the hint line.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { LineFieldText } from "./LineFieldText.js";
import type { LineField } from "../utils/line-field.js";

export interface TranscriptSearchBarProps {
  readonly field: LineField;
  /** 1-based position of the selected match; 0 when none is selected. */
  readonly current: number;
  readonly count: number;
  /** The selected match as it is shown, or a word on what to do next. */
  readonly preview?: string;
  readonly width: number;
}

export const TranscriptSearchBar: React.FC<TranscriptSearchBarProps> = ({ field, current, count, preview, width }) => {
  const theme = useTheme();
  return (
    <Box flexDirection="column" width={width}>
      <Box paddingX={1}>
        <Box flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.focus} bold>/ </Text>
            <LineFieldText field={field} placeholder="search" />
          </Text>
        </Box>
        {count > 0 ? (
          <Box flexShrink={0} marginLeft={1}>
            <Text color={theme.colors.dim}>{current > 0 ? `${current}/${count}` : `${count}`}</Text>
          </Box>
        ) : null}
      </Box>
      {preview ? (
        <Box paddingX={1}>
          <Text color={theme.colors.dim} wrap="truncate">{preview}</Text>
        </Box>
      ) : null}
    </Box>
  );
};
