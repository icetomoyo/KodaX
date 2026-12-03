import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";

export interface StatusNoticesSurfaceProps {
  notices: readonly string[];
}

export const StatusNoticesSurface: React.FC<StatusNoticesSurfaceProps> = ({
  notices,
}) => {
  const theme = useTheme();
  const visibleNotices = notices.filter((notice) => notice.trim().length > 0);
  if (visibleNotices.length === 0) {
    return null;
  }


  return (
    <Box flexDirection="column" paddingX={1}>
      {visibleNotices.map((notice, index) => (
        <Text key={`${notice}-${index}`} color={theme.colors.dim}>
          {notice}
        </Text>
      ))}
    </Box>
  );
};

