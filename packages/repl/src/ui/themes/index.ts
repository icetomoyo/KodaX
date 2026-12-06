/**
 * Theme System - 主题系统
 */

import type { Theme } from "../types.js";
import { getActiveTheme } from "./terminal-theme.js";

export { darkTheme } from "./dark.js";
export * from "./terminal-theme.js";
export * from "./symbols.js";
export * from "./layout.js";

/**
 * The live theme, adjusted to this terminal (see terminal-theme.ts);
 * components should prefer `useTheme()` so they re-render when it changes.
 */
export function getTheme(): Theme {
  return getActiveTheme();
}
