import { describe, expect, it } from "vitest";
import {
  buildTranscriptRenderModel,
} from "./transcript-layout.js";
import {
  backToLiveLabel,
  buildTranscriptChromeModel,
  incrementTranscriptScrollOffset,
  isTranscriptItemVisible,
  resolveAdjacentUserQueryItemId,
  resolveAdjacentUserQueryStartRow,
  resolveStickyQueryHeader,
  resolveTranscriptPageSize,
  resolveTranscriptSearchAnchorItemId,
  resolveTranscriptSelectionOffset,
  resolveTranscriptWheelStep,
} from "./transcript-scroll-controller.js";
import { measureFullscreenChromeSlotRows } from "../../tui/components/fullscreen-layout-utils.js";
import {
  createTranscriptDisplayState,
  enterTranscriptMode,
  setTranscriptPendingLiveUpdates,
  setTranscriptScrollAnchor,
  setTranscriptStickyPromptVisible,
} from "./transcript-state.js";
import type { HistoryItem } from "../types.js";

describe("transcript-scroll-controller", () => {
  it("says how many lines arrived while the view was away from the bottom", () => {
    expect(backToLiveLabel(0)).toBe("Back to live");
    expect(backToLiveLabel(1)).toBe("Back to live · 1 new line");
    expect(backToLiveLabel(12)).toBe("Back to live · 12 new lines");
  });

  it("builds sticky and jump chrome for prompt-surface detached transcript state", () => {
    const prompt = setTranscriptStickyPromptVisible(
      setTranscriptScrollAnchor(
        createTranscriptDisplayState("native_vt"),
        8,
      ),
      true,
    );

    const model = buildTranscriptChromeModel({
      state: prompt,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: false,
      isTranscriptMode: false,
      historySearchQuery: "",
    });

    expect(model.jumpToLatest).toEqual({
      visible: true,
      label: "Back to live",
      hint: "Ctrl+End",
    });
  });

  it("builds transcript-mode chrome with pending update CTA", () => {
    const transcript = setTranscriptPendingLiveUpdates(
      setTranscriptStickyPromptVisible(
        enterTranscriptMode(createTranscriptDisplayState("native_vt")),
        true,
      ),
      3,
    );

    const model = buildTranscriptChromeModel({
      state: transcript,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: false,
      isTranscriptMode: true,
      historySearchQuery: "",
    });

    expect(model.stickyHeader).toEqual({
      visible: true,
      label: "Transcript Mode",
    });
    expect(model.jumpToLatest).toEqual({
      visible: true,
      label: "3 new updates",
      hint: "Ctrl+O",
    });
  });

  it("prefers transcript search chrome text while search is active", () => {
    const state = setTranscriptStickyPromptVisible(
      enterTranscriptMode(createTranscriptDisplayState("native_vt")),
      true,
    );

    const model = buildTranscriptChromeModel({
      state,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: true,
      isTranscriptMode: true,
      historySearchQuery: "router",
    });

    expect(model.stickyHeader).toEqual({
      visible: true,
      label: 'Searching transcript for "router"',
    });
  });

  it("resolves page and wheel steps from viewport rows", () => {
    expect(resolveTranscriptPageSize(12)).toBe(10);
    expect(resolveTranscriptWheelStep(10)).toBe(3);
    expect(incrementTranscriptScrollOffset(2, -4)).toBe(0);
    expect(incrementTranscriptScrollOffset(2, 4)).toBe(6);
  });

  it("uses the selected item as the preferred search anchor", () => {
    const items = [
      { id: "user-1", type: "user", text: "hello", timestamp: Date.now() },
      { id: "assistant-1", type: "assistant", text: "world", timestamp: Date.now() },
    ] satisfies HistoryItem[];

    expect(resolveTranscriptSearchAnchorItemId({
      items,
      selectedItemId: "user-1",
    })).toBe("user-1");
    expect(resolveTranscriptSearchAnchorItemId({ items })).toBe("assistant-1");
  });

  it("anchors transcript search to the current viewport when requested", () => {
    const items = [
      { id: "user-1", type: "user", text: "first", timestamp: Date.now() },
      { id: "assistant-1", type: "assistant", text: "second", timestamp: Date.now() },
      { id: "user-2", type: "user", text: "third", timestamp: Date.now() },
    ] satisfies HistoryItem[];

    expect(resolveTranscriptSearchAnchorItemId({
      items,
      terminalWidth: 80,
      transcriptMaxLines: 1000,
      viewportRows: 2,
      scrollOffset: 2,
      preferViewportAnchor: true,
    })).toBe("assistant-1");
  });

  it("keeps explicit selection ahead of the viewport anchor in owned mode", () => {
    const items = [
      { id: "user-1", type: "user", text: "first", timestamp: Date.now() },
      { id: "assistant-1", type: "assistant", text: "second", timestamp: Date.now() },
      { id: "user-2", type: "user", text: "third", timestamp: Date.now() },
    ] satisfies HistoryItem[];

    const renderModel = buildTranscriptRenderModel({
      items,
      viewportWidth: 80,
      windowed: true,
    });

    expect(resolveTranscriptSearchAnchorItemId({
      items,
      renderModel,
      selectedItemId: "user-1",
      viewportRows: 3,
      scrollOffset: 3,
      preferViewportAnchor: true,
    })).toBe("user-1");
  });

  it("calculates a stable selection offset for transcript browsing", () => {
    const items = [
      { id: "user-1", type: "user", text: "question", timestamp: Date.now() },
      {
        id: "assistant-1",
        type: "assistant",
        text: "line 1\nline 2\nline 3\nline 4",
        timestamp: Date.now(),
      },
      { id: "user-2", type: "user", text: "follow up", timestamp: Date.now() },
    ] satisfies HistoryItem[];

    const offset = resolveTranscriptSelectionOffset({
      items,
      terminalWidth: 80,
      transcriptMaxLines: 1000,
      viewportRows: 5,
      itemId: "assistant-1",
    });

    expect(offset).toBeGreaterThanOrEqual(0);
  });

  it("treats a short selected item as not fully visible until all of its rows are in view", () => {
    const items = [
      { id: "user-1", type: "user", text: "question", timestamp: Date.now() },
      {
        id: "assistant-1",
        type: "assistant",
        text: "line 1\nline 2\nline 3",
        timestamp: Date.now(),
      },
      { id: "user-2", type: "user", text: "follow up", timestamp: Date.now() },
    ] satisfies HistoryItem[];

    const renderModel = buildTranscriptRenderModel({
      items,
      viewportWidth: 80,
      windowed: true,
    });
    const assistantSection = renderModel.sections.find((section) => section.key === "assistant-1");
    expect(assistantSection).toBeDefined();

    expect(isTranscriptItemVisible({
      items,
      renderModel,
      terminalWidth: 80,
      transcriptMaxLines: 1000,
      viewportRows: 8,
      itemId: "assistant-1",
      visibleRows: assistantSection!.rows.slice(0, 2),
    })).toBe(false);

    expect(isTranscriptItemVisible({
      items,
      renderModel,
      terminalWidth: 80,
      transcriptMaxLines: 1000,
      viewportRows: 8,
      itemId: "assistant-1",
      visibleRows: assistantSection!.rows,
    })).toBe(true);
  });

  describe("resolveStickyQueryHeader", () => {
    it("returns undefined when the conversation fits inside the base viewport", () => {
      const items = [
        { id: "user-1", type: "user", text: "你好", timestamp: Date.now() },
        { id: "assistant-1", type: "assistant", text: "你好！有什么可以帮你？", timestamp: Date.now() },
      ] satisfies HistoryItem[];
      const renderModel = buildTranscriptRenderModel({
        items,
        viewportWidth: 60,
        windowed: true,
      });

      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight: renderModel.rows.length,
        scrollOffset: 0,
        baseViewportHeight: 20,
        width: 60,
      })).toBeUndefined();
    });

    it("pins the active user query when a long answer pushes it above the viewport and hides without duplication at its start row", () => {
      const longReply = Array.from({ length: 30 }, (_, index) => `Reply line ${index + 1}`).join("\n");
      const items = [
        { id: "user-1", type: "user", text: "分析当前架构并给出优化建议", timestamp: Date.now() },
        { id: "assistant-1", type: "assistant", text: longReply, timestamp: Date.now() },
      ] satisfies HistoryItem[];
      const renderModel = buildTranscriptRenderModel({
        items,
        viewportWidth: 60,
        windowed: true,
      });
      const scrollHeight = renderModel.rows.length;
      const baseViewportHeight = 12;

      // At bottom (scrollOffset = 0): user-1 is above viewport top -> pinned.
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: 0,
        baseViewportHeight,
        width: 60,
      })).toEqual({
        itemId: "user-1",
        startRow: 0,
        label: "❯ 分析当前架构并给出优化建议",
      });

      // Scrolled up so baseViewportTop === 1 (1 row past user-1) -> still pinned.
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: scrollHeight - baseViewportHeight - 1,
        baseViewportHeight,
        width: 60,
      })?.itemId).toBe("user-1");

      // Scrolled right onto user-1 (baseViewportTop === 0) -> hidden (no duplicate).
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: scrollHeight - baseViewportHeight,
        baseViewportHeight,
        width: 60,
      })).toBeUndefined();
    });

    it("switches smoothly between turns as the viewport scrolls across turn boundaries", () => {
      const reply1 = Array.from({ length: 20 }, (_, i) => `Turn 1 line ${i + 1}`).join("\n");
      const reply2 = Array.from({ length: 20 }, (_, i) => `Turn 2 line ${i + 1}`).join("\n");
      const items = [
        { id: "user-1", type: "user", text: "first question", timestamp: Date.now() },
        { id: "assistant-1", type: "assistant", text: reply1, timestamp: Date.now() },
        { id: "user-2", type: "user", text: "second question", timestamp: Date.now() },
        { id: "assistant-2", type: "assistant", text: reply2, timestamp: Date.now() },
      ] satisfies HistoryItem[];
      const renderModel = buildTranscriptRenderModel({
        items,
        viewportWidth: 60,
        windowed: true,
      });
      const scrollHeight = renderModel.rows.length;
      const baseViewportHeight = 10;
      let user2Start = 0;
      for (const section of renderModel.sections) {
        if (section.key === "user-2") break;
        user2Start += section.rows.length;
      }

      // Bottom of turn 2 -> pins user-2.
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: 0,
        baseViewportHeight,
        width: 60,
      })).toEqual({
        itemId: "user-2",
        startRow: user2Start,
        label: "❯ second question",
      });

      // Exactly at user-2 startRow -> hidden (real user-2 is on row 0).
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: scrollHeight - baseViewportHeight - user2Start,
        baseViewportHeight,
        width: 60,
      })).toBeUndefined();

      // One row above user-2 -> pins user-1 while reading end of turn 1.
      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: scrollHeight - baseViewportHeight - (user2Start - 1),
        baseViewportHeight,
        width: 60,
      })).toEqual({
        itemId: "user-1",
        startRow: 0,
        label: "❯ first question",
      });
    });

    it("collapses newlines and truncates wide CJK queries to always occupy 1 chrome row", () => {
      const longReply = Array.from({ length: 20 }, (_, i) => `Row ${i + 1}`).join("\n");
      const items = [
        {
          id: "user-1",
          type: "user",
          text: "第一行问题\n\n  第二行非常非常长的中文问题内容需要安全截断避免换行",
          timestamp: Date.now(),
        },
        { id: "assistant-1", type: "assistant", text: longReply, timestamp: Date.now() },
      ] satisfies HistoryItem[];
      const renderModel = buildTranscriptRenderModel({
        items,
        viewportWidth: 30,
        windowed: true,
      });

      const sticky = resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight: renderModel.rows.length,
        scrollOffset: 0,
        baseViewportHeight: 10,
        width: 30,
      });

      expect(sticky).toBeDefined();
      expect(sticky!.label.startsWith("❯ 第一行问题 第二行")).toBe(true);
      expect(sticky!.label.endsWith("…")).toBe(true);
      expect(sticky!.label).not.toContain("\n");
      expect(measureFullscreenChromeSlotRows(sticky!.label, 30)).toBe(1);
    });

    it("suppresses the sticky query when the viewport is too small", () => {
      const longReply = Array.from({ length: 10 }, (_, i) => `Row ${i + 1}`).join("\n");
      const items = [
        { id: "user-1", type: "user", text: "question", timestamp: Date.now() },
        { id: "assistant-1", type: "assistant", text: longReply, timestamp: Date.now() },
      ] satisfies HistoryItem[];
      const renderModel = buildTranscriptRenderModel({
        items,
        viewportWidth: 40,
        windowed: true,
      });

      expect(resolveStickyQueryHeader({
        items,
        renderModel,
        scrollHeight: renderModel.rows.length,
        scrollOffset: 0,
        baseViewportHeight: 2,
        width: 40,
      })).toBeUndefined();
    });

    it("resolves adjacent user query items and scroll rows (matching sticky query jump)", () => {
      const longReply = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n");
      const items = [
        { id: "u-1", type: "user", text: "first query", timestamp: Date.now() },
        { id: "a-1", type: "assistant", text: longReply, timestamp: Date.now() },
        { id: "u-2", type: "user", text: "second query", timestamp: Date.now() },
        { id: "a-2", type: "assistant", text: longReply, timestamp: Date.now() },
      ] satisfies HistoryItem[];

      expect(resolveAdjacentUserQueryItemId(items, "a-2", "prev")).toBe("u-2");
      expect(resolveAdjacentUserQueryItemId(items, "u-2", "prev")).toBe("u-1");
      expect(resolveAdjacentUserQueryItemId(items, "u-1", "next")).toBe("u-2");
      expect(resolveAdjacentUserQueryItemId(items, "a-1", "next")).toBe("u-2");

      const renderModel = buildTranscriptRenderModel({ items, viewportWidth: 60, windowed: true });
      const scrollHeight = renderModel.rows.length;
      const baseViewportHeight = 8;
      const u2Start = renderModel.sections.slice(0, 2).reduce((sum, s) => sum + s.rows.length, 0);

      // At the bottom (u-2 pinned as sticky query), stepping prev jumps directly to u-2.
      expect(resolveAdjacentUserQueryStartRow({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: 0,
        baseViewportHeight,
        direction: "prev",
      })).toBe(u2Start);

      // Once at u-2, stepping prev jumps to u-1 (row 0), and stepping next from row 0 returns u-2.
      const offsetAtU2 = scrollHeight - baseViewportHeight - u2Start;
      expect(resolveAdjacentUserQueryStartRow({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: offsetAtU2,
        baseViewportHeight,
        direction: "prev",
      })).toBe(0);
      expect(resolveAdjacentUserQueryStartRow({
        items,
        renderModel,
        scrollHeight,
        scrollOffset: scrollHeight - baseViewportHeight,
        baseViewportHeight,
        direction: "next",
      })).toBe(u2Start);
    });
  });

  it("shows sticky query in prompt-surface fullscreen chrome at bottom and keeps search/transcript priority", () => {
    const promptAtBottom = createTranscriptDisplayState("native_vt");
    const stickyQuery = { itemId: "user-1", startRow: 0, label: "❯ help me debug" };

    const promptModel = buildTranscriptChromeModel({
      state: promptAtBottom,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: false,
      isTranscriptMode: false,
      historySearchQuery: "",
      stickyQuery,
    });
    expect(promptModel.stickyHeader).toEqual({
      visible: true,
      label: "❯ help me debug",
      itemId: "user-1",
      startRow: 0,
    });

    const transcriptState = setTranscriptStickyPromptVisible(
      enterTranscriptMode(createTranscriptDisplayState("native_vt")),
      true,
    );
    const transcriptModel = buildTranscriptChromeModel({
      state: transcriptState,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: false,
      isTranscriptMode: true,
      historySearchQuery: "",
      stickyQuery,
    });
    expect(transcriptModel.stickyHeader).toEqual({
      visible: true,
      label: "Transcript Mode",
    });

    const searchModel = buildTranscriptChromeModel({
      state: transcriptState,
      ownsViewport: true,
      isAwaitingUserInteraction: false,
      isHistorySearchActive: true,
      isTranscriptMode: true,
      historySearchQuery: "debug",
      stickyQuery,
    });
    expect(searchModel.stickyHeader).toEqual({
      visible: true,
      label: 'Searching transcript for "debug"',
    });
  });
});
