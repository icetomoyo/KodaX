/**
 * SuggestionsDisplay - the autocomplete list under the input box.
 *
 * One row per suggestion: the name in bold body text, the description dim and
 * cut to the width, and the kind right-aligned when the list mixes kinds. The
 * selected row carries the band and a `❯` marker; a dim hint line names the
 * keys and the position in the list.
 */

import React, { useMemo } from "react";
import { Text, Box, ClickTarget } from "../tui.js";
import { COLUMN_GAP, COMPLETION_VISIBLE_ROWS, MARKER_COLUMNS, SYMBOLS, useTheme } from "../themes/index.js";
import type { Suggestion } from "../types.js";
import { truncateByVisualWidth, getVisualWidth } from "../utils/textUtils.js";

export interface SuggestionsDisplayProps {
  suggestions: Suggestion[];
  selectedIndex: number;
  visible: boolean;
  /** Rows of suggestions shown at once; the hint line comes on top. */
  maxVisible?: number;
  width?: number;
  /** Show the position even when every suggestion fits. */
  showCount?: boolean;
  /** A click on a suggestion accepts it, as Tab does. */
  onActivate?: (index: number) => void;
}

const DEFAULT_WIDTH = 80;
const KEY_HINT = "↑↓ select · Tab accept · Esc close";

/** The window of rows to show, keeping the selected row near the middle. */
function getVisibleRange(
  selectedIndex: number,
  total: number,
  maxVisible: number,
): { start: number; end: number } {
  if (total <= maxVisible) {
    return { start: 0, end: total };
  }
  const start = Math.min(Math.max(0, selectedIndex - Math.floor(maxVisible / 2)), total - maxVisible);
  return { start, end: start + maxVisible };
}

function labelOf(suggestion: Suggestion): string {
  return suggestion.displayText || suggestion.text;
}

function SuggestionRow({
  suggestion,
  isSelected,
  nameColumns,
  kindColumns,
  width,
}: {
  suggestion: Suggestion;
  isSelected: boolean;
  nameColumns: number;
  /** Columns kept at the right end for the kind; 0 when the list has one kind. */
  kindColumns: number;
  width: number;
}) {
  const theme = useTheme();
  const name = truncateByVisualWidth(labelOf(suggestion), nameColumns);
  const namePadding = " ".repeat(Math.max(0, nameColumns - getVisualWidth(name)));
  const kindSpace = kindColumns > 0 ? kindColumns + COLUMN_GAP : 0;
  const descColumns = width - MARKER_COLUMNS - nameColumns - COLUMN_GAP - kindSpace;
  const description = suggestion.description && descColumns > 0
    ? truncateByVisualWidth(suggestion.description, descColumns)
    : "";
  const kind = kindColumns > 0 ? suggestion.type ?? "" : "";
  const kindPadding = kind
    ? " ".repeat(Math.max(COLUMN_GAP, width - MARKER_COLUMNS - nameColumns - COLUMN_GAP - getVisualWidth(description) - kind.length))
    : "";

  return (
    <Box width={width} backgroundColor={isSelected ? theme.colors.band : undefined}>
      <Text wrap="truncate">
        <Text color={theme.colors.focus}>{isSelected ? `${SYMBOLS.selected} ` : "  "}</Text>
        <Text color={isSelected ? theme.colors.hi : theme.colors.text} bold>{name}</Text>
        <Text color={theme.colors.dim}>{namePadding}{" ".repeat(COLUMN_GAP)}{description}</Text>
        {kind ? <Text color={theme.colors.dim}>{kindPadding}{kind}</Text> : null}
      </Text>
    </Box>
  );
}

export function SuggestionsDisplay({
  suggestions,
  selectedIndex,
  visible,
  maxVisible = COMPLETION_VISIBLE_ROWS,
  width = DEFAULT_WIDTH,
  showCount = false,
  onActivate,
}: SuggestionsDisplayProps): React.ReactElement | null {
  const theme = useTheme();
  const { start, end } = useMemo(
    () => getVisibleRange(selectedIndex, suggestions.length, maxVisible),
    [selectedIndex, suggestions.length, maxVisible],
  );

  if (!visible || suggestions.length === 0) {
    return null;
  }

  const visibleSuggestions = suggestions.slice(start, end);
  // The name column fits the longest visible name, leaving the description at least a third.
  const longestName = Math.max(...visibleSuggestions.map((s) => getVisualWidth(labelOf(s))));
  const nameColumns = Math.max(1, Math.min(longestName, Math.floor((width - MARKER_COLUMNS) * 2 / 3)));
  const kinds = new Set(visibleSuggestions.map((s) => s.type ?? ""));
  const kindColumns = kinds.size > 1 ? Math.max(...[...kinds].map((kind) => kind.length)) : 0;
  const position = showCount || suggestions.length > maxVisible
    ? `${selectedIndex + 1}/${suggestions.length}`
    : "";
  const hintGap = Math.max(1, width - MARKER_COLUMNS - getVisualWidth(KEY_HINT) - position.length);

  return (
    <Box flexDirection="column">
      {visibleSuggestions.map((suggestion, index) => (
        <ClickTarget key={suggestion.id} onActivate={onActivate && (() => onActivate(start + index))}>
          <SuggestionRow
            suggestion={suggestion}
            isSelected={start + index === selectedIndex}
            nameColumns={nameColumns}
            kindColumns={kindColumns}
            width={width}
          />
        </ClickTarget>
      ))}
      <Text color={theme.colors.faint} wrap="truncate">
        {"  "}{KEY_HINT}{position ? `${" ".repeat(hintGap)}${position}` : ""}
      </Text>
    </Box>
  );
}
