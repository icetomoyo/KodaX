import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";

export interface StashNoticeProps {
  text?: string;
}

export const StashNotice: React.FC<StashNoticeProps> = ({ text }) => {
  const theme = useTheme();
  const normalized = text?.trim();
  if (!normalized) {
    return null;
  }

  return (
    <Box paddingX={1}>
      <Text color={theme.colors.hint}>{"\u22ef"} </Text>
      <Text color={theme.colors.dim}>{normalized}</Text>
    </Box>
  );
};

