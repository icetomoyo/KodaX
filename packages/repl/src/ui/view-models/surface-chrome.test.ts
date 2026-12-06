import { describe, expect, it } from "vitest";
import {
  buildFooterNotifications,
  buildStashNoticeText,
  nextSandboxFooterNotice,
} from "./surface-chrome.js";

describe("surface-chrome", () => {
  it("builds prompt footer notifications", () => {
    expect(buildFooterNotifications({
      historySearchQuery: "tool",
      isHistorySearchActive: true,
      historySearchMatchCount: 0,
      pendingInputCount: 8,
      maxPendingInputs: 8,
    })).toEqual([
      { id: "search-empty", text: "No transcript matches yet", tone: "info" },
      { id: "queue-full", text: "Queued follow-up limit reached (8)", tone: "warning" },
    ]);
  });

  it("shows stash notice only when draft is preserved away from prompt mode", () => {
    expect(buildStashNoticeText({
      inputText: "draft",
      isTranscriptMode: true,
      isHistorySearchActive: false,
    })).toBe("Draft preserved while viewing transcript");

    expect(buildStashNoticeText({
      inputText: "draft",
      isTranscriptMode: false,
      isHistorySearchActive: false,
    })).toBeUndefined();
  });
});

describe("nextSandboxFooterNotice", () => {
  const applied = {
    version: 1,
    state: "applied",
    backend: "windows-restricted-user",
    policyId: "kodax-workspace-shell-v1",
  } as const;
  const fallback = {
    version: 1,
    state: "fallback",
    reason: "prepare_failed",
    execution: "normal_permission_policy",
  } as const;

  it("shows host fallback until a sandboxed command succeeds", () => {
    const shown = nextSandboxFooterNotice(undefined, fallback);
    expect(shown).toBe("Sandbox unavailable: shell commands run with host permissions (kodax sandbox doctor)");
    expect(nextSandboxFooterNotice(shown, fallback)).toBe(shown);
    expect(nextSandboxFooterNotice(shown, { version: 1, state: "not_selected" })).toBe(shown);
    expect(nextSandboxFooterNotice(shown, applied)).toBeUndefined();
  });

  it("names degraded setup folders briefly", () => {
    expect(nextSandboxFooterNotice(undefined, {
      ...applied,
      degradedReadRoots: ["C:\\Users\\me\\.cargo", "C:\\Users\\me\\.npm"],
    })).toBe("Sandbox cannot read .cargo (+1 more); run kodax sandbox setup");
    expect(nextSandboxFooterNotice(undefined, {
      ...applied,
      degradedReadRoots: ["C:\\Users\\me\\.cargo"],
    })).toBe("Sandbox cannot read .cargo; run kodax sandbox setup");
  });
});
