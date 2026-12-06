import type { TranscriptSearchMatch } from "../utils/transcript-search.js";
import { buildTranscriptSearchSummary } from "../utils/transcript-search.js";

export interface BuildTranscriptSearchChromeOptions {
  isHistorySearchActive: boolean;
  historySearchQuery: string;
  matches: TranscriptSearchMatch[];
  selectedIndex: number;
}

export interface TranscriptSearchChromeViewModel {
  clampedSelectedIndex: number;
  statusText?: string;
  detailText?: string;
}

export function clampTranscriptSearchSelectedIndex(
  matchesLength: number,
  selectedIndex: number,
): number {
  if (matchesLength === 0) {
    return 0;
  }
  if (selectedIndex < 0) {
    return -1;
  }
  return Math.min(selectedIndex, matchesLength - 1);
}

export function buildTranscriptSearchDetailText(
  options: Pick<BuildTranscriptSearchChromeOptions, "isHistorySearchActive" | "historySearchQuery" | "matches"> & {
    clampedSelectedIndex: number;
  },
): string | undefined {
  if (!options.isHistorySearchActive) {
    return undefined;
  }

  // The search line already shows the query and the match count; this line adds the match itself.
  if (!options.historySearchQuery.trim()) {
    return undefined;
  }

  if (options.matches.length === 0) {
    return "No matches";
  }

  return options.clampedSelectedIndex < 0
    ? undefined
    : options.matches[options.clampedSelectedIndex]?.excerpt;
}

export function buildTranscriptSearchChrome(
  options: BuildTranscriptSearchChromeOptions,
): TranscriptSearchChromeViewModel {
  const clampedSelectedIndex = clampTranscriptSearchSelectedIndex(
    options.matches.length,
    options.selectedIndex,
  );
  const statusText = buildTranscriptSearchSummary(
    options.matches,
    clampedSelectedIndex,
  );
  const detailText = buildTranscriptSearchDetailText({
    isHistorySearchActive: options.isHistorySearchActive,
    historySearchQuery: options.historySearchQuery,
    matches: options.matches,
    clampedSelectedIndex,
  });

  return {
    clampedSelectedIndex,
    statusText,
    detailText,
  };
}
