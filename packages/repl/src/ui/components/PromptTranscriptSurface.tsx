import React from "react";
import { Box } from "../tui.js";
import type { MessageListProps } from "./MessageList.js";
import { MessageList } from "./MessageList.js";

export type PromptTranscriptSurfaceProps = Omit<
  MessageListProps,
  | "animateSpinners"
  | "showFullThinking"
  | "showDetailedTools"
  | "showLiveProgressRows"
  | "isThinking"
  | "thinkingCharCount"
  | "thinkingContent"
  | "streamingResponse"
  | "currentTool"
  | "activeToolCalls"
  | "toolInputCharCount"
  | "toolInputContent"
  | "iterationHistory"
  | "currentIteration"
  | "isCompacting"
  | "agentMode"
  | "managedPhase"
  | "managedHarnessProfile"
  | "managedWorkerTitle"
  | "managedRound"
  | "managedMaxRounds"
  | "managedGlobalWorkBudget"
  | "managedBudgetUsage"
  | "managedBudgetApprovalRequired"
  | "lastLiveActivityLabel"
>;

export const PromptTranscriptSurface: React.FC<PromptTranscriptSurfaceProps> = (messageListProps) => {
  return (
    <Box flexDirection="column">
      <MessageList
        {...messageListProps}
        animateSpinners={false}
        showFullThinking={false}
        showDetailedTools={false}
        showLiveProgressRows={false}
      />
    </Box>
  );
};
