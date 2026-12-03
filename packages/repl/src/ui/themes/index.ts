/**
 * Theme System - 主题系统
 */

import type { Theme } from "../types.js";
import { darkTheme, minimalTheme } from "./dark.js";
import { getActiveTheme } from "./terminal-theme.js";

export { darkTheme, minimalTheme };
export * from "./terminal-theme.js";

export const themes: Record<string, Theme> = {
  dark: darkTheme,
  minimal: minimalTheme,
};

/**
 * Get theme - 获取主题. "dark" is the live theme, adjusted to this terminal
 * (see terminal-theme.ts); components should prefer `useTheme()` so they
 * re-render when it changes.
 */
export function getTheme(name: string = "dark"): Theme {
  if (name === "dark") return getActiveTheme();
  return themes[name] ?? getActiveTheme();
}

/**
 * Get all theme names - 获取所有主题名称
 */
export function getThemeNames(): string[] {
  return Object.keys(themes);
}
