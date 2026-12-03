import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolCallStatus } from "../types.js";
import {
  buildBusyStatusText,
  buildPromptActivityText,
  buildPromptActivityViewModel,
  buildPromptPlaceholderText,
  formatStreamingActivity,
  hostActivityStep,
  hostRunningOutput,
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

  it("names the work, not the managed role doing it", () => {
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
      managedState: { phase: "worker" },
    })).toMatchObject({
      kind: "busy",
      showSpinner: true,
      text: "Thinking (~11 tokens)",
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

describe("hostActivityStep", () => {
  const tool = (id: string, status: "running" | "success", name: string, inputText: string) => ({
    id, type: "tool" as const, text: "", tool: { callId: id, name, status, inputText },
  });

  it("prefers compaction, then the latest running tool, then streaming", () => {
    const items = [
      tool("a", "running", "read", JSON.stringify({ path: "src/a.ts" })),
      tool("b", "running", "bash", JSON.stringify({ command: "npm test" })),
      tool("c", "success", "write", JSON.stringify({ path: "src/c.ts" })),
    ];
    const streaming = { kind: "thinking" as const, providerRequestId: "r", itemId: "t", charCount: 8 };
    expect(hostActivityStep({ compacting: true, items, streaming })).toBe("Compacting");
    expect(hostActivityStep({ items, streaming })).toBe("Running npm test");
    expect(hostActivityStep({ items: items.slice(2), streaming })).toBe("Thinking");
    expect(hostActivityStep({ items: items.slice(2) })).toBeUndefined();
  });
});

describe("hostRunningOutput", () => {
  const running = (name: string, progress?: string) => ({
    id: "t", type: "tool" as const, text: "", tool: { callId: "t", name, status: "running" as const, inputText: "{}", progress },
  });

  it("splits a running command's tail into its lines", () => {
    expect(hostRunningOutput([running("bash", "…ing 3 | PASS a.test.ts | PASS b.test.ts")]))
      .toEqual(["ing 3", "PASS a.test.ts", "PASS b.test.ts"]);
  });

  it("shows nothing for other tools or a command with no output yet", () => {
    expect(hostRunningOutput([running("write", "50%")])).toEqual([]);
    expect(hostRunningOutput([running("bash")])).toEqual([]);
    expect(hostRunningOutput(undefined)).toEqual([]);
  });
});
