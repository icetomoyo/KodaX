import React, { useContext } from "react";
import { Box, useTerminalSize } from "../tui.js";
import { KeypressManagerContext } from "../contexts/KeypressContext.js";
import { useAutocompleteContext } from "../hooks/useAutocomplete.js";
import { parseKeypress } from "../utils/keypress-parser.js";
import { SuggestionsDisplay } from "./SuggestionsDisplay.js";
import { completionListRows } from "../utils/viewport-budget.js";

export interface PromptSuggestionsSurfaceProps {
  reserveSpace: boolean;
  width: number;
  hidden?: boolean;
}

export const PromptSuggestionsSurface: React.FC<PromptSuggestionsSurfaceProps> = ({
  reserveSpace,
  width,
  hidden = false,
}) => {
  const autocomplete = useAutocompleteContext();
  const keypress = useContext(KeypressManagerContext);
  const { rows: terminalRows } = useTerminalSize();
  const listRows = completionListRows(terminalRows);
  // The list's rows and its hint line; the space stays reserved while the prompt is edited.
  const height = listRows + 1;

  if (hidden) {
    return null;
  }

  if (!autocomplete) {
    return reserveSpace ? <Box height={height} /> : null;
  }

  const { state, suggestions } = autocomplete;
  const hasSuggestions = state.visible && suggestions.length > 0;
  if (!hasSuggestions) {
    return reserveSpace ? <Box height={height} /> : null;
  }

  return (
    <Box height={height}>
      <SuggestionsDisplay
        suggestions={suggestions}
        selectedIndex={state.selectedIndex}
        visible={state.visible}
        maxVisible={listRows}
        width={Math.max(20, width - 2)}
        onActivate={keypress ? (index) => {
          // Select the clicked item, then accept it through the same Tab the keyboard uses.
          autocomplete.getProvider().select(index);
          keypress.dispatch(parseKeypress("\t"));
        } : undefined}
      />
    </Box>
  );
};

