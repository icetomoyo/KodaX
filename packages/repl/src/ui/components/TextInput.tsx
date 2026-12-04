/**
 * TextInput - Multi-line text input component.
 *
 * Display text content and render cursor.
 */

import React, { useMemo } from "react";
import { Text, Box, useTerminalSize } from "../tui.js";
import stringWidth from "string-width";
import { getTheme, useTheme } from "../themes/index.js";
import type { PromptEditingMode } from "../types.js";
import { TEXT_INPUT_CHROME_COLUMNS } from "../constants/layout.js";
import {
  calculateVisualLayout,
  calculateVisualCursorFromLayout,
  splitAtVisualColumn,
  splitByCodePoints,
} from "../utils/textUtils.js";

export interface TextInputProps {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  prompt?: string;
  placeholder?: string;
  focus?: boolean;
  terminalFocused?: boolean;
  isPasting?: boolean;
  editingMode?: PromptEditingMode;
  theme?: string;
  width?: number;
  /** Shown at the right of the bottom border, e.g. `model · effort · mode`. */
  label?: string;
}

/**
 * Hook to get terminal width via the renderer-owned terminal size context.
 *
 * FEATURE_057 Track E: previously this hook subscribed to `process.stdout`
 * directly, bypassing the substrate's owned stdout. With Track E ownership
 * purification, all terminal-size reads go through `useTerminalSize`, which
 * resolves the renderer's owned stdout and tracks resize via the listener
 * mounted by `TuiRuntimeProvider` at runtime mount.
 */
function useTerminalWidth(): number {
  return useTerminalSize().columns;
}

export const TextInput: React.FC<TextInputProps> = ({
  lines,
  cursorRow,
  cursorCol,
  prompt = ">",
  placeholder = "Type your message...",
  focus = true,
  terminalFocused = true,
  isPasting = false,
  editingMode = "idle",
  theme: themeName = "dark",
  width: propWidth,
  label,
}) => {
  const activeTheme = useTheme();
  const theme = themeName === "dark" ? activeTheme : getTheme(themeName);
  // Always invoke the hook (React rules of hooks): the short-circuit form
  // `propWidth ?? useTerminalWidth()` would skip the hook when `propWidth`
  // is supplied, breaking React's hook-order invariant if a single instance
  // toggles between supplying / not supplying `width`.
  const contextTerminalWidth = useTerminalWidth();
  const terminalWidth = propWidth ?? contextTerminalWidth;

  const promptWidth = stringWidth(prompt) + 1;

  const visualLayout = useMemo(() => {
    const availableWidth = Math.max(20, terminalWidth - TEXT_INPUT_CHROME_COLUMNS - promptWidth);

    return calculateVisualLayout(
      lines,
      availableWidth,
      cursorRow,
      cursorCol
    );
  }, [lines, terminalWidth, cursorRow, cursorCol, promptWidth]);

  const visualCursor = useMemo(() => {
    if (!visualLayout) return null;

    const [visualRow, visualCol] = calculateVisualCursorFromLayout(
      visualLayout,
      [cursorRow, cursorCol]
    );
    return { row: visualRow, col: visualCol };
  }, [visualLayout, cursorRow, cursorCol]);

  const showCursor = focus && terminalFocused;
  const pasteHintVisible = isPasting && lines.some((line) => line.length > 0);

  const layout = visualLayout!;
  const vCursor = visualCursor!;

  // Yoga draws the top and side borders from the resolved layout; the bottom
  // line is drawn here so the label can sit in it, with a flex fill that
  // stretches to whatever width the box resolves to.
  const borderColor = focus ? theme.colors.accent : theme.colors.dim;
  return (
    <Box flexDirection="column" width={propWidth ?? "100%"}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={borderColor}
        borderBottom={false}
        paddingX={1}
      >
        {pasteHintVisible ? (
          <Box>
            <Text dimColor>{editingMode === "pasting" ? "Pasting input..." : "Editing input..."}</Text>
          </Box>
        ) : null}

        {layout.visualLines.length === 0 || (layout.visualLines.length === 1 && layout.visualLines[0] === "") ? (
          <Box>
            <Text color={theme.colors.primary}>{prompt} </Text>
            {showCursor ? (
              <>
                <Text internal_cursorAnchor backgroundColor={theme.colors.primary} color="#000000"> </Text>
                <Text dimColor wrap="truncate">{placeholder}</Text>
              </>
            ) : (
              <Text dimColor wrap="truncate">{placeholder}</Text>
            )}
          </Box>
        ) : (
          layout.visualLines.map((visualLine, visualRowIndex) => {
            const isCurrentVisualLine = visualRowIndex === vCursor.row;
            const linePrompt = visualRowIndex === 0 ? prompt : " ".repeat(promptWidth - 1);

            if (isCurrentVisualLine && showCursor) {
              const { before, current, after } = splitAtVisualColumn(visualLine, vCursor.col);
              const cursorChar = current || " ";

              return (
                <Box key={visualRowIndex}>
                  <Text color={theme.colors.primary}>{linePrompt} </Text>
                  <Text color={theme.colors.text}>{before}</Text>
                  <Text internal_cursorAnchor backgroundColor={theme.colors.primary} color="#000000">
                    {cursorChar}
                  </Text>
                  <Text color={theme.colors.text}>{after}</Text>
                </Box>
              );
            }

            return (
              <Box key={visualRowIndex}>
                <Text color={theme.colors.dim}>{linePrompt} </Text>
                <Text color={theme.colors.text}>{visualLine}</Text>
              </Box>
            );
          })
        )}
      </Box>
      <Box flexDirection="row">
        <Text color={borderColor}>╰</Text>
        {/* One clipped row: `truncate` would end the rule in an ellipsis. */}
        <Box flexGrow={1} flexShrink={1} flexBasis={0} height={1} overflow="hidden">
          <Text color={borderColor} wrap="wrap">{"─".repeat(Math.max(1, terminalWidth))}</Text>
        </Box>
        {label ? (
          <Box flexShrink={1} overflow="hidden">
            <Text wrap="truncate"><Text color={theme.colors.dim}> {label} </Text><Text color={borderColor}>─</Text></Text>
          </Box>
        ) : null}
        <Text color={borderColor}>╯</Text>
      </Box>
    </Box>
  );
};

/**
 * Single-line TextInput (simplified version).
 */
export const SingleLineTextInput: React.FC<{
  value: string;
  cursorCol: number;
  prompt?: string;
  placeholder?: string;
  focus?: boolean;
  theme?: string;
}> = ({ value, cursorCol, prompt = ">", placeholder, focus = true, theme: themeName = "dark" }) => {
  const activeTheme = useTheme();
  const theme = themeName === "dark" ? activeTheme : getTheme(themeName);

  if (!value) {
    return (
      <Box>
        <Text color={theme.colors.primary}>{prompt} </Text>
        {placeholder && <Text dimColor>{placeholder}</Text>}
        {focus && <Text backgroundColor={theme.colors.primary} color="#000000"> </Text>}
      </Box>
    );
  }

  const chars = splitByCodePoints(value);
  const beforeCursor = chars.slice(0, cursorCol).join("");
  const cursorChar = chars[cursorCol] ?? " ";
  const afterCursor = chars.slice(cursorCol + 1).join("");

  return (
    <Box>
      <Text color={theme.colors.primary}>{prompt} </Text>
      <Text color={theme.colors.text}>{beforeCursor}</Text>
      <Text backgroundColor={theme.colors.primary} color="#000000">
        {cursorChar}
      </Text>
      <Text color={theme.colors.text}>{afterCursor}</Text>
    </Box>
  );
};
