import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner } from './LoadingIndicator.js';

export interface ClipboardToastSurfaceProps {
  text?: string;
  tone?: "success" | "warning";
  pending?: boolean;
}

export const ClipboardToastSurface: React.FC<ClipboardToastSurfaceProps> = ({
  text,
  tone = "success",
  pending = false,
}) => {
  const theme = useTheme();
  const trimmedText = text?.trim();
  if (!trimmedText) {
    return null;
  }

  const foreground = tone === "warning" ? theme.colors.warning : theme.colors.success;
  const icon = tone === "warning" ? "!" : "✓";

  return (
    <Box paddingX={1} backgroundColor={theme.colors.inputBackground}>
      <Text color={foreground}>
        {pending ? <Spinner color={foreground} /> : icon} {trimmedText}
      </Text>
    </Box>
  );
};
