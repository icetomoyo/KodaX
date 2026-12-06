/**
 * One meaning per symbol, everywhere in the REPL.
 */
export const SYMBOLS = {
  /** The input prompt and the user's own messages. */
  prompt: "❯",
  /** The selected row. */
  selected: "❯",
  /** A row that expands. */
  expandable: "›",
  /** A finished event; in blue, a card waiting for an answer. */
  done: "◆",
  /** Work in progress. */
  running: "●",
  success: "✓",
  failure: "✗",
  /** Between items of equal rank. */
  separator: " │ ",
  /** Between attributes of one item. */
  attribute: " · ",
  /** The end of an answer that is still being written. */
  cursor: "▌",
} as const;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
