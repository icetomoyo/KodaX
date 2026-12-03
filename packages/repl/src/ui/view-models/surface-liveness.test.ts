import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolCallStatus } from "../types.js";
import {
  buildBusyStatusText,
  buildPromptActivityText,
  buildPromptActivityViewModel,
  buildPromptPlaceholderText,
  formatStreamingActivity,
  shouldRenderPromptActivityInFooter,
} from "./surface-liveness.js";
import { setLocale } from "../../common/i18n.js";

describe("surface-liveness", () => {
  beforeEach(() => { setLocale("en"); });
  afterEach(() => { setLocale("en"); });
  it("only emits prompt activity text for loading prompt surfaces", () => {
    expect(buildPromptActivityText({
      isTranscriptMode: true,
      isLoading: true,
      streamingState: {
        isThinking: true,
        thinkingCharCount: 12,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toBeUndefined();

    expect(buildPromptActivityText({
      isTranscriptMode: false,
      isLoading: false,
      streamingState: {
        isThinking: true,
        thinkingCharCount: 12,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toBeUndefined();
  });

  it("formats prompt activity from tool/thinking state", () => {
    expect(buildPromptActivityText({
      isTranscriptMode: false,
      isLoading: true,
      streamingState: {
        isThinking: false,
        thinkingCharCount: 0,
        currentTool: "read_file",
        activeToolCalls: [{ status: ToolCallStatus.Executing }],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toBe("1 tool running");

    expect(buildPromptActivityText({
      isTranscriptMode: false,
      isLoading: true,
      streamingState: {
        isThinking: true,
        thinkingCharCount: 42,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toContain("Thinking");
  });

  it("keeps foreground worker activity text visible", () => {
    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: true,
      streamingState: {
        isThinking: true,
        thinkingCharCount: 42,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
      managedState: {
        phase: "worker",
        harnessProfile: "ama",
        workerTitle: "Worker",
      },
    })).toMatchObject({
      kind: "busy",
      showSpinner: true,
      text: expect.stringContaining("Worker"),
    });
  });

  it("keeps footer activity visible alongside dedicated progress surfaces", () => {
    const busyActivity = {
      kind: "busy" as const,
      text: "[Worker] Thinking",
      showSpinner: true,
    };

    expect(shouldRenderPromptActivityInFooter({
      activity: busyActivity,
    })).toBe(true);

    expect(shouldRenderPromptActivityInFooter({})).toBe(false);
  });

  it("keeps background workflow liveness visible with a dedicated progress surface", () => {
    expect(shouldRenderPromptActivityInFooter({
      activity: {
        kind: "busy",
        text: "Workflow feature-audit - discover",
        showSpinner: true,
      },
    })).toBe(true);
  });

  it("keeps waiting and workflow builder footer activity visible", () => {
    expect(shouldRenderPromptActivityInFooter({
      activity: {
        kind: "waiting",
        text: "Waiting: approval required",
        showSpinner: false,
      },
    })).toBe(true);

    expect(shouldRenderPromptActivityInFooter({
      activity: {
        kind: "busy",
        text: "Workflow - generating harness",
        showSpinner: true,
      },
    })).toBe(true);
  });

  it("falls back to a spinner heartbeat while loading even without a specific activity", () => {
    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: true,
      streamingState: {
        isThinking: false,
        thinkingCharCount: 0,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toEqual({
      kind: "busy",
      text: "Thinking",
      showSpinner: true,
    });
  });

  it("surfaces workflow builder status as spinner activity", () => {
    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: false,
      workflowBuilderMessage: "Workflow - generating harness",
      streamingState: {
        isThinking: true,
        thinkingCharCount: 42,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toEqual({
      kind: "busy",
      text: "Workflow - generating harness",
      showSpinner: true,
    });
  });

  it("surfaces a background workflow while the prompt is otherwise idle", () => {
    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: false,
      backgroundWorkflowMessage: "Workflow feature-audit - fan-out",
      streamingState: {
        isThinking: false,
        thinkingCharCount: 0,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toEqual({
      kind: "busy",
      text: "Workflow feature-audit - fan-out",
      showSpinner: true,
    });
  });

  it("treats confirmation and ui requests as waiting instead of busy", () => {
    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: true,
      waitingReason: "confirm",
      streamingState: {
        isThinking: true,
        thinkingCharCount: 42,
        currentTool: "write",
        activeToolCalls: [{ status: ToolCallStatus.Executing }],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toEqual({
      kind: "waiting",
      text: "Waiting: approval required",
      showSpinner: false,
    });

    expect(buildPromptActivityViewModel({
      isTranscriptMode: false,
      isLoading: false,
      waitingReason: "input",
      streamingState: {
        isThinking: false,
        thinkingCharCount: 0,
        currentTool: undefined,
        activeToolCalls: [],
        toolInputCharCount: 0,
        toolInputContent: "",
        isCompacting: false,
      },
    })).toEqual({
      kind: "waiting",
      text: "Waiting: answer the prompt",
      showSpinner: false,
    });
  });

  it("uses waiting-aware placeholders before generic busy text", () => {
    expect(buildPromptPlaceholderText({
      isLoading: true,
      canQueueFollowUps: false,
      waitingReason: "confirm",
    })).toBe("Respond to the approval prompt above...");

    expect(buildPromptPlaceholderText({
      isLoading: true,
      canQueueFollowUps: true,
    })).toBe("Queue a follow-up for the next round...");

    expect(buildPromptPlaceholderText({
      isLoading: false,
      canQueueFollowUps: false,
    })).toBe("Type a message...");
  });
});

describe("streaming progress units", () => {
  it("marks legacy character-only progress as an approximate token estimate", () => {
    expect(buildBusyStatusText({ isThinkingActive: true, thinkingCharCount: 8 })).toBe("Thinking (~2 tokens)");
  });
  it("uses the Host token estimate rather than relabeling characters", () => {
    expect(formatStreamingActivity({ kind: "tool-input", providerRequestId: "request",
      toolName: "spawn_agent", callId: "call", charCount: 2169, estimatedTokenCount: 731 }))
      .toBe("Receiving spawn_agent (~731 tokens)");
  });
  it("does not invent tokens from an older Host or an anonymous call", () => {
    expect(formatStreamingActivity({ kind: "tool-input", providerRequestId: "request",
      toolName: "spawn_agent", callId: "call", charCount: 2169 })).toBe("Receiving spawn_agent");
  });
  it("uses the same compact token format for thinking and arguments", () => {
    expect(formatStreamingActivity({ kind: "thinking", providerRequestId: "request",
      itemId: "thought", charCount: 8000, estimatedTokenCount: 2000 })).toBe("Thinking (~2.0k tokens)");
  });
});
