import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import {
  QUEUED_INPUT_HINT,
  QUEUED_INPUT_MARK,
  formatPendingInputsLines,
} from "../utils/pending-inputs.js";

export interface QueuedCommandsSurfaceProps {
  pendingInputs: readonly string[];
}

/**
 * Inputs waiting for the next turn, just above the composer: one dim line each
 * in the order they will run, then the keys that take them back.
 * `formatPendingInputsBudgetText` mirrors these rows for the viewport budget.
 */
export const QueuedCommandsSurface: React.FC<QueuedCommandsSurfaceProps> = ({
  pendingInputs,
}) => {
  const theme = useTheme();
  const lines = formatPendingInputsLines(pendingInputs);
  if (lines.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      {lines.map((line) => (
        <Text key={line.index} color={theme.colors.dim} wrap="truncate">
          {QUEUED_INPUT_MARK} {line.preview}
        </Text>
      ))}
      <Text color={theme.colors.dim}>{QUEUED_INPUT_HINT}</Text>
    </Box>
  );
};
