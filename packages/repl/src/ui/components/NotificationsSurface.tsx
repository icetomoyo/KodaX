import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import type { Theme } from "../types.js";

export interface NotificationSurfaceItem {
  id: string;
  text: string;
  tone?: "info" | "warning" | "accent";
}

export interface NotificationsSurfaceProps {
  notifications: readonly NotificationSurfaceItem[];
}

function resolveNotificationColor(
  tone: NotificationSurfaceItem["tone"] | undefined,
  colors: Theme["colors"],
): string {
  switch (tone) {
    case "warning":
      return colors.warning;
    case "accent":
      return colors.accent;
    case "info":
    default:
      return colors.dim;
  }
}

export const NotificationsSurface: React.FC<NotificationsSurfaceProps> = ({
  notifications,
}) => {
  const visibleNotifications = notifications.filter(
    (notification) => notification.text.trim().length > 0,
  );
  const theme = useTheme();
  if (visibleNotifications.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      {visibleNotifications.map((notification) => (
        <Text
          key={notification.id}
          color={resolveNotificationColor(notification.tone, theme.colors)}
        >
          {notification.text}
        </Text>
      ))}
    </Box>
  );
};

