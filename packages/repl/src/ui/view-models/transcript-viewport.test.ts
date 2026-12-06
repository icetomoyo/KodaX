import { describe, expect, it } from "vitest";
import {
  buildTranscriptSelectionRuntimeState,
} from "./transcript-viewport.js";

describe("transcript-viewport view model", () => {
  it("normalizes transcript selection and action capabilities from the owned browsing path", () => {
    expect(buildTranscriptSelectionRuntimeState({
      state: {
        surface: "prompt",
        supportsSelection: true,
      },
      selectableItemIds: ["assistant-1", "tool-1", "assistant-2"],
      selectedItemId: "tool-1",
      selectedItemType: "tool_group",
      isExpanded: true,
    })).toEqual({
      selectionEnabled: true,
      selectedItemId: "tool-1",
      selectedItemIndex: 1,
      position: { current: 2, total: 3 },
      detailState: "expanded",
      copyCapabilities: {
        message: true,
        toolInput: true,
      },
      toggleDetail: true,
      navigationCapabilities: {
        selection: true,
      },
    });
  });

  it("hides transcript selection capabilities when the host cannot support selection", () => {
    const runtime = buildTranscriptSelectionRuntimeState({
      state: {
        surface: "prompt",
        supportsSelection: false,
      },
      selectableItemIds: ["assistant-1", "assistant-2", "assistant-3"],
      selectedItemId: "assistant-1",
      selectedItemType: "assistant",
      isExpanded: false,
    });

    expect(runtime).toEqual({
      selectionEnabled: false,
      selectedItemId: undefined,
      selectedItemIndex: -1,
      position: undefined,
      detailState: "compact",
      copyCapabilities: {
        message: false,
        toolInput: false,
      },
      toggleDetail: false,
      navigationCapabilities: {
        selection: false,
      },
    });
  });

  it("keeps transcript item chrome hidden until an item is explicitly focused", () => {
    const runtime = buildTranscriptSelectionRuntimeState({
      state: {
        surface: "transcript",
        supportsSelection: true,
      },
      selectableItemIds: ["assistant-1", "assistant-2"],
      selectedItemId: undefined,
      selectedItemType: "assistant",
      isExpanded: false,
    });

    expect(runtime.navigationCapabilities.selection).toBe(false);
  });

  it("keeps transcript item chrome hidden when there are no selectable items", () => {
    const runtime = buildTranscriptSelectionRuntimeState({
      state: {
        surface: "transcript",
        supportsSelection: true,
      },
      selectableItemIds: [],
      selectedItemId: undefined,
      selectedItemType: "assistant",
      isExpanded: false,
    });

    expect(runtime.navigationCapabilities.selection).toBe(false);
  });

  it("keeps transcript item navigation available as a secondary capability once items exist", () => {
    const runtime = buildTranscriptSelectionRuntimeState({
      state: {
        surface: "transcript",
        supportsSelection: true,
      },
      selectableItemIds: ["assistant-1", "tool-1"],
      selectedItemId: "tool-1",
      selectedItemType: "tool_group",
      isExpanded: false,
    });

    expect(runtime.navigationCapabilities.selection).toBe(true);
  });
});
