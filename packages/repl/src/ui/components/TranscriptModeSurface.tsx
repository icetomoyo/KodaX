import React from "react";
import { Box } from "../tui.js";
import type { MessageListProps } from "./MessageList.js";
import { MessageList } from "./MessageList.js";

export interface TranscriptModeSurfaceProps extends Omit<
  MessageListProps,
  | "showFullThinking"
  | "showLiveProgressRows"
> {
  windowed?: boolean;
  showDetailedTools?: boolean;
  showAllContent?: boolean;
}

export const TranscriptModeSurface: React.FC<TranscriptModeSurfaceProps> = ({
  windowed = false,
  showDetailedTools = false,
  showAllContent = false,
  ...messageListProps
}) => {
  return (
    <Box flexDirection="column">
      <MessageList
        {...messageListProps}
        windowed={windowed}
        showFullThinking
        showDetailedTools={showDetailedTools}
        showAllContent={showAllContent}
        showLiveProgressRows
      />
    </Box>
  );
};
