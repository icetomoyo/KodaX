import type {
  TranscriptSelectionCapabilityState,
} from "../utils/transcript-state.js";
import {
  ownsTranscriptSelectionPath,
  resolveTranscriptSelectedItemId,
} from "../utils/transcript-state.js";

export interface TranscriptSelectionRuntimeState {
  selectionEnabled: boolean;
  selectedItemId?: string;
  selectedItemIndex: number;
  position?: {
    current: number;
    total: number;
  };
  detailState: "compact" | "expanded";
  copyCapabilities: {
    message: boolean;
    toolInput: boolean;
  };
  toggleDetail: boolean;
  navigationCapabilities: {
    selection: boolean;
  };
}

export interface BuildTranscriptSelectionRuntimeStateOptions {
  state: TranscriptSelectionCapabilityState;
  selectableItemIds: readonly string[];
  selectedItemId?: string;
  selectedItemType?: string;
  isExpanded: boolean;
}

export function buildTranscriptSelectionRuntimeState(
  options: BuildTranscriptSelectionRuntimeStateOptions,
): TranscriptSelectionRuntimeState {
  const selectionEnabled = ownsTranscriptSelectionPath(options.state);
  const selectedItemId = selectionEnabled
    ? resolveTranscriptSelectedItemId(
      options.state,
      options.selectableItemIds,
      options.selectedItemId,
    )
    : undefined;
  const selectedItemIndex = selectedItemId
    ? options.selectableItemIds.indexOf(selectedItemId)
    : -1;

  return {
    selectionEnabled,
    selectedItemId,
    selectedItemIndex,
    position: selectedItemId
      ? {
        current: Math.max(1, selectedItemIndex + 1),
        total: options.selectableItemIds.length,
      }
      : undefined,
    detailState: selectedItemId && options.isExpanded ? "expanded" : "compact",
    copyCapabilities: {
      message: selectionEnabled && Boolean(selectedItemId),
      toolInput:
        selectionEnabled
        && Boolean(selectedItemId)
        && options.selectedItemType === "tool_group",
    },
    toggleDetail: selectionEnabled && Boolean(selectedItemId),
    navigationCapabilities: {
      selection:
        selectionEnabled
        && Boolean(selectedItemId)
        && options.selectableItemIds.length > 0,
    },
  };
}
