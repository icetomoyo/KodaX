/**
 * Dark Theme - the KodaX TUI v2 palette
 *
 * Blue-grey: greys carry the hierarchy (hi > text > dim > faint), brand
 * blue marks what you act on, red is kept for failures, errors and denials.
 * The terminal's own background is never painted over; only the user's
 * message band and inline code get a background, derived at runtime from
 * the real terminal background (see terminal-theme.ts).
 */

import type { Theme, ThemeColors } from "../types.js";

const darkColors: ThemeColors = {
  primary: "#01A4FF", // brand blue: prompt marker, focus
  secondary: "#EDEDED",
  accent: "#01A4FF", // selection, spinners, what you act on
  text: "#BDBDBD",
  hi: "#EDEDED",
  dim: "#7D7D7D",
  faint: "#4E4E4E",
  thinking: "#A3ADC2", // muted blue-grey, readable for long reasoning
  success: "#19C37D",
  warning: "#FF9F43",
  error: "#FF5F56",
  info: "#01A4FF",
  hint: "#7D7D7D",
  background: "#141414",
  inputBackground: "#1A1A1A",
  // Dim green/red so add/remove rows scan fast without shouting.
  diffAddBackground: "#213A2B",
  diffRemoveBackground: "#4A221D",
  band: "#222222",
  codeBackground: "#262626",
};

export const darkTheme: Theme = {
  name: "dark",
  colors: darkColors,
  symbols: {
    prompt: ">",
    success: "✓",
    error: "✗",
    warning: "!",
    spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  },
};

export const minimalTheme: Theme = {
  name: "minimal",
  colors: darkColors,
  symbols: {
    prompt: "$",
    success: "+",
    error: "-",
    warning: "?",
    spinner: ["-", "\\", "|", "/"],
  },
};
