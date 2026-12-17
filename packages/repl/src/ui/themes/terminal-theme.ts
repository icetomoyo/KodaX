/**
 * The theme as this terminal can show it.
 *
 * The palette in dark.ts assumes a dark terminal with 24-bit colour. Two
 * facts about the real terminal adjust it: how many colours it has (chalk
 * detects that, `NO_COLOR` turns colour off) and its background colour,
 * which the terminal reports when asked with OSC 11. The report arrives
 * after the first frame, so the theme lives in a small store and
 * components read it through `useTheme()` to re-render when it changes.
 */
import { useSyncExternalStore } from "react";

import type { Theme, ThemeColors } from "../types.js";
import { darkTheme } from "./dark.js";

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** chalk's colour levels: 0 none, 1 sixteen colours, 2 256 colours, 3 24-bit. */
export type ColorLevel = 0 | 1 | 2 | 3;

/** The question that makes the terminal report its background colour. */
export const OSC_BACKGROUND_QUERY = "\x1b]11;?\x07";

/** no-color.org: any non-empty NO_COLOR turns colour off; otherwise trust chalk's detection. */
export function colorLevelFromEnv(env: NodeJS.ProcessEnv, detected: number): ColorLevel {
  if (env.NO_COLOR) return 0;
  return Math.max(0, Math.min(3, Math.trunc(detected))) as ColorLevel;
}

/** Reads `ESC ] 11 ; rgb:R/G/B` with 1–4 hex digits per channel; anything else is undefined. */
export function parseOscBackground(report: string): Rgb | undefined {
  const match = /\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(report);
  if (!match) return undefined;
  const channel = (digits: string): number =>
    Math.round((Number.parseInt(digits, 16) / (16 ** digits.length - 1)) * 255);
  return { r: channel(match[1]!), g: channel(match[2]!), b: channel(match[3]!) };
}

const lightColors: ThemeColors = {
  focus: "#0569B8",
  hi: "#111111",
  text: "#3A3A3A",
  dim: "#6B6B6B",
  faint: "#A6A6A6",
  thinking: "#5B6270",
  success: "#1A7F37",
  warning: "#9A6700",
  warningStrong: "#C2410C",
  error: "#CF222E",
  background: "#FFFFFF",
  inputBackground: "#F3F3F3",
  diffAddBackground: "#DAFBE1",
  diffRemoveBackground: "#FFEBE9",
};

function isLight(rgb: Rgb): boolean {
  return (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255 > 0.5;
}

/** Moves every channel by `delta`, keeping the background's own tint. */
function shift(rgb: Rgb, delta: number): string {
  const channel = (value: number): string =>
    Math.max(0, Math.min(255, value + delta)).toString(16).padStart(2, "0");
  return `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`.toUpperCase();
}

/** Moves each channel independently, keeping the background's base brightness anchored. */
function shiftRgb(rgb: Rgb, dr: number, dg: number, db: number): string {
  const channel = (value: number): string =>
    Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0");
  return `#${channel(rgb.r + dr)}${channel(rgb.g + dg)}${channel(rgb.b + db)}`.toUpperCase();
}

function colorsForBackground(base: ThemeColors, background: Rgb): ThemeColors {
  // A band a step away from the terminal background, the same step the design takes (#141414 → #222222).
  // User queries take a slightly stronger cool-slate tint so they scan immediately in long transcripts.
  const toward = isLight(background) ? -1 : 1;
  return {
    ...(toward < 0 ? lightColors : base),
    background: shift(background, 0),
    band: shift(background, toward * 14),
    userBand: toward < 0 ? shiftRgb(background, -22, -14, -4) : shiftRgb(background, 16, 26, 40),
    codeBackground: shift(background, toward * 18),
  };
}

/**
 * Sixteen colours: chalk rounds mid greys down to black, which disappears on
 * a dark terminal, so the greys become named ANSI colours, and backgrounds
 * go, because the nearest of sixteen is a loud solid block.
 */
function sixteenColors(colors: ThemeColors, light: boolean): ThemeColors {
  const strong = light ? "black" : "whiteBright";
  return {
    ...colors,
    hi: strong,
    text: light ? "black" : "white",
    dim: "gray",
    faint: "gray",
    thinking: "gray",
    warningStrong: "yellow",
    diffAddBackground: undefined,
    diffRemoveBackground: undefined,
    band: undefined,
    userBand: undefined,
    codeBackground: undefined,
  };
}

/** No colour at all: rows still differ by symbols, bold, dim and inverse. */
function noColors(colors: ThemeColors): ThemeColors {
  const blank = Object.fromEntries(Object.keys(colors).map(key => [key, ""])) as unknown as ThemeColors;
  return { ...blank, diffAddBackground: undefined, diffRemoveBackground: undefined, band: undefined, userBand: undefined, codeBackground: undefined };
}

export function deriveTheme(base: Theme, level: ColorLevel, background?: Rgb): Theme {
  const colors = background ? colorsForBackground(base.colors, background) : base.colors;
  if (level === 0) return { ...base, colors: noColors(colors) };
  if (level === 1) return { ...base, colors: sixteenColors(colors, background ? isLight(background) : false) };
  return background ? { ...base, colors } : base;
}

let level: ColorLevel = 3;
let background: Rgb | undefined;
let active: Theme = darkTheme;
const listeners = new Set<() => void>();

export function getActiveTheme(): Theme {
  return active;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Updates what is known about the terminal; omitted fields keep their value. */
export function configureTerminalTheme(update: { level?: ColorLevel; background?: Rgb | undefined }): void {
  const nextLevel = update.level ?? level;
  const nextBackground = "background" in update ? update.background : background;
  const same = nextLevel === level
    && nextBackground?.r === background?.r && nextBackground?.g === background?.g && nextBackground?.b === background?.b;
  if (same) return;
  level = nextLevel;
  background = nextBackground;
  active = deriveTheme(darkTheme, level, background);
  for (const listener of listeners) listener();
}

/** The current theme; re-renders the component when the terminal's colours become known. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, getActiveTheme, getActiveTheme);
}
