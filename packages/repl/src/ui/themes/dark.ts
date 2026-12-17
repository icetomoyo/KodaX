/**
 * Dark Theme - the KodaX TUI v2 palette
 *
 * Blue-grey: greys carry the hierarchy (hi > text > dim > faint), blue marks
 * focus alone, red is kept for failures, errors and denials. The terminal's
 * own background is never painted over; only bands and inline code get a
 * background, derived at runtime from the real terminal background (see
 * terminal-theme.ts).
 */

import type { Theme, ThemeColors } from "../types.js";

const darkColors: ThemeColors = {
  focus: "#01A4FF",
  hi: "#EDEDED",
  text: "#BDBDBD",
  dim: "#8C8C8C",
  faint: "#4E4E4E",
  thinking: "#A3ADC2", // muted blue-grey, readable for long reasoning
  success: "#19C37D",
  warning: "#FF9F43",
  warningStrong: "#F97316",
  error: "#FF5F56",
  background: "#141414",
  inputBackground: "#1A1A1A",
  // Dim green/red so add/remove rows scan fast without shouting.
  diffAddBackground: "#213A2B",
  diffRemoveBackground: "#4A221D",
  band: "#222222",
  userBand: "#1E2A38",
  codeBackground: "#262626",
};

export const darkTheme: Theme = {
  name: "dark",
  colors: darkColors,
};
