import { afterEach, describe, expect, it, vi } from "vitest";

import { darkTheme } from "./dark.js";
import {
  colorLevelFromEnv,
  configureTerminalTheme,
  deriveTheme,
  getActiveTheme,
  parseOscBackground,
  subscribeTheme,
} from "./terminal-theme.js";

function brightness(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return ((value >> 16) & 0xff) + ((value >> 8) & 0xff) + (value & 0xff);
}

describe("colour roles", () => {
  it("keeps blue for focus alone, on dark and light terminals", () => {
    for (const theme of [darkTheme, deriveTheme(darkTheme, 3, { r: 255, g: 255, b: 255 })]) {
      const blue = theme.colors.focus;
      const sharing = Object.entries(theme.colors).filter(([, value]) => value === blue).map(([role]) => role);
      expect(sharing).toEqual(["focus"]);
      // High-pressure context warning stays deep red-orange, distinct from error red.
      expect(theme.colors.warningStrong).toBeDefined();
      expect(theme.colors.warningStrong).not.toBe(theme.colors.error);
      expect(theme.colors.warningStrong).not.toBe(theme.colors.warning);
    }
  });
});

describe("parseOscBackground", () => {
  it("reads a four-digit rgb report ended by BEL", () => {
    expect(parseOscBackground("\x1b]11;rgb:ffff/8080/0000\x07")).toEqual({ r: 255, g: 128, b: 0 });
  });

  it("reads a two-digit report ended by ST", () => {
    expect(parseOscBackground("\x1b]11;rgb:14/14/14\x1b\\")).toEqual({ r: 20, g: 20, b: 20 });
  });

  it("ignores reports about anything but the background", () => {
    expect(parseOscBackground("\x1b]10;rgb:ffff/ffff/ffff\x07")).toBeUndefined();
    expect(parseOscBackground("\x1b]11;?\x07")).toBeUndefined();
  });
});

describe("colorLevelFromEnv", () => {
  it("turns colour off when NO_COLOR is set to anything", () => {
    expect(colorLevelFromEnv({ NO_COLOR: "1" }, 3)).toBe(0);
  });

  it("keeps the detected level when NO_COLOR is empty or absent", () => {
    expect(colorLevelFromEnv({ NO_COLOR: "" }, 1)).toBe(1);
    expect(colorLevelFromEnv({}, 2)).toBe(2);
  });
});

describe("deriveTheme", () => {
  it("keeps the design palette when the background is unknown", () => {
    expect(deriveTheme(darkTheme, 3).colors).toEqual(darkTheme.colors);
  });

  it("lifts the band and code background a little above a dark background", () => {
    const colors = deriveTheme(darkTheme, 3, { r: 0, g: 0, b: 0 }).colors;
    expect(brightness(colors.band!)).toBeGreaterThan(0);
    expect(brightness(colors.userBand!)).toBeGreaterThan(brightness(colors.band!));
    expect(colors.userBand).not.toBe(colors.band);
    expect(brightness(colors.codeBackground!)).toBeGreaterThan(brightness(colors.band!));
    expect(colors.hi).toBe(darkTheme.colors.hi);
  });

  it("switches to dark text and a darker band on a light background", () => {
    const colors = deriveTheme(darkTheme, 3, { r: 255, g: 255, b: 255 }).colors;
    expect(brightness(colors.band!)).toBeLessThan(255 * 3);
    expect(brightness(colors.userBand!)).toBeLessThan(255 * 3);
    expect(colors.userBand).not.toBe(colors.band);
    expect(brightness(colors.hi)).toBeLessThan(brightness(colors.dim));
    expect(brightness(colors.dim)).toBeLessThan(brightness(colors.faint));
  });

  it("drops every background and names the greys in 16 colours", () => {
    const colors = deriveTheme(darkTheme, 1).colors;
    expect(colors.band).toBeUndefined();
    expect(colors.userBand).toBeUndefined();
    expect(colors.codeBackground).toBeUndefined();
    expect(colors.diffAddBackground).toBeUndefined();
    expect(colors.diffRemoveBackground).toBeUndefined();
    // chalk rounds mid greys down to black in 16 colours, which vanishes on a dark terminal.
    expect(colors.dim).toBe("gray");
    expect(colors.faint).toBe("gray");
  });

  it("removes every colour under NO_COLOR so only symbols and weight remain", () => {
    const colors = deriveTheme(darkTheme, 0).colors;
    for (const value of Object.values(colors)) expect(value || undefined).toBeUndefined();
  });
});

describe("theme store", () => {
  afterEach(() => configureTerminalTheme({ level: 3, background: undefined }));

  it("tells subscribers when the terminal background arrives", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    configureTerminalTheme({ background: { r: 250, g: 250, b: 250 } });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(brightness(getActiveTheme().colors.hi)).toBeLessThan(200);
  });

  it("keeps the same theme object when nothing changed", () => {
    const before = getActiveTheme();
    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    configureTerminalTheme({ level: 3 });
    unsubscribe();
    expect(getActiveTheme()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });
});
