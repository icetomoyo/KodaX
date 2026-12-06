/**
 * SuggestionsDisplay - the autocomplete list under the input box.
 *
 * Names and descriptions sit in two aligned columns, the selected row carries
 * the focus band and a `›` marker, and a dim hint line names the keys and the
 * position in the list. Every glyph is single-width so rows never wrap.
 */

import React, { useMemo } from "react";
import { Text, Box } from "../tui.js";
import { useTheme } from "../themes/index.js";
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
}

const DEFAULT_WIDTH = 80;
const DEFAULT_MAX_VISIBLE = 7;
const MARKER_COLUMNS = 2;
const COLUMN_GAP = 2;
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
  const text = suggestion.displayText || suggestion.text;
  return suggestion.icon ? `${suggestion.icon} ${text}` : text;
}

function SuggestionRow({
  suggestion,
  isSelected,
  nameColumns,
  width,
}: {
  suggestion: Suggestion;
  isSelected: boolean;
  nameColumns: number;
  width: number;
}) {
  const theme = useTheme();
  const name = truncateByVisualWidth(labelOf(suggestion), nameColumns);
  const padding = " ".repeat(Math.max(0, nameColumns - getVisualWidth(name)));
  const descColumns = width - MARKER_COLUMNS - nameColumns - COLUMN_GAP;
  const description = suggestion.description && descColumns > 0
    ? truncateByVisualWidth(suggestion.description, descColumns)
    : "";

  return (
    <Box width={width} backgroundColor={isSelected ? theme.colors.band : undefined}>
      <Text wrap="truncate">
        <Text color={theme.colors.accent}>{isSelected ? "› " : "  "}</Text>
        <Text color={isSelected ? theme.colors.hi : theme.colors.text} bold={isSelected}>{name}</Text>
        {description ? <Text color={theme.colors.dim}>{padding}{" ".repeat(COLUMN_GAP)}{description}</Text> : null}
      </Text>
    </Box>
  );
}

export function SuggestionsDisplay({
  suggestions,
  selectedIndex,
  visible,
  maxVisible = DEFAULT_MAX_VISIBLE,
  width = DEFAULT_WIDTH,
  showCount = false,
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
  const position = showCount || suggestions.length > maxVisible
    ? `${selectedIndex + 1}/${suggestions.length}`
    : "";
  const hintGap = Math.max(1, width - MARKER_COLUMNS - getVisualWidth(KEY_HINT) - position.length);

  return (
    <Box flexDirection="column">
      {visibleSuggestions.map((suggestion, index) => (
        <SuggestionRow
          key={suggestion.id}
          suggestion={suggestion}
          isSelected={start + index === selectedIndex}
          nameColumns={nameColumns}
          width={width}
        />
      ))}
      <Text color={theme.colors.faint} wrap="truncate">
        {"  "}{KEY_HINT}{position ? `${" ".repeat(hintGap)}${position}` : ""}
      </Text>
    </Box>
  );
}
