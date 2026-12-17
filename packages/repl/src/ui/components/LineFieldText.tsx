import React from "react";
import { Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { splitLineFieldAtCursor, type LineField } from "../utils/line-field.js";

export interface LineFieldTextProps {
  readonly field: LineField;
  /** Shown dimmed after the cursor while the field is empty. */
  readonly placeholder?: string;
  /** Hides the typed characters (secret input). */
  readonly masked?: boolean;
}

/** A single-line field with a block cursor on the character it covers. */
export const LineFieldText: React.FC<LineFieldTextProps> = ({ field, placeholder, masked = false }) => {
  const theme = useTheme();
  const cursorProps = theme.colors.focus
    ? { backgroundColor: theme.colors.focus, color: theme.colors.background }
    : { inverse: true };
  const cursorCell = (text: string) => (
    <Text {...cursorProps}>{text}</Text>
  );
  if (field.text.length === 0) {
    return (
      <Text>
        {cursorCell(" ")}
        {placeholder ? <Text color={theme.colors.dim}>{placeholder}</Text> : null}
      </Text>
    );
  }
  if (masked) {
    return (
      <Text>
        <Text color={theme.colors.hi}>••••</Text>
        {cursorCell(" ")}
      </Text>
    );
  }
  const { before, at, after } = splitLineFieldAtCursor(field);
  return (
    <Text color={theme.colors.hi}>
      {before}
      {cursorCell(at)}
      {after}
    </Text>
  );
};
