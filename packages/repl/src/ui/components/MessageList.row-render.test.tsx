import React from "react";
import chalk from "chalk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import renderToString from "../../tui/substrate/ink/render-to-string.js";
import { darkTheme } from "../themes/dark.js";
import { deriveTheme } from "../themes/terminal-theme.js";
import type { TranscriptRow } from "../utils/transcript-layout.js";
import { TranscriptRowRenderer, type TranscriptRowRendererProps } from "./MessageList.js";

const ESC = String.fromCharCode(27);
const strip = (text: string): string => text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const bg = (hex: string): string => {
  const value = Number.parseInt(hex.slice(1), 16);
  return `${ESC}[48;2;${(value >> 16) & 0xff};${(value >> 8) & 0xff};${value & 0xff}m`;
};
const fg = (hex: string): string => bg(hex).replace("[48;", "[38;");

function draw(row: TranscriptRow, extra: Partial<TranscriptRowRendererProps> = {}, columns = 30): string {
  const out = renderToString(
    <TranscriptRowRenderer row={row} theme={darkTheme} animateSpinners={false} {...extra} />,
    { columns },
  );
  return out.endsWith("\n") ? out.slice(0, -1) : out;
}

let savedLevel: typeof chalk.level;
beforeAll(() => {
  savedLevel = chalk.level;
  chalk.level = 3;
});
afterAll(() => {
  chalk.level = savedLevel;
});

describe("TranscriptRowRenderer", () => {
  it("draws each span in its own style and keeps the text in order", () => {
    const out = draw({
      key: "r",
      text: "run npm now",
      spans: [{ text: "run " }, { text: "npm", style: { code: true } }, { text: " now", style: { bold: true } }],
    });
    expect(strip(out).trimEnd()).toBe("run npm now");
    expect(out).toContain(`${bg(darkTheme.colors.codeBackground!)}`);
    expect(out).toContain(`${ESC}[1m`);
  });

  it("puts the marker in the indent column", () => {
    const out = draw({
      key: "r",
      text: "hello",
      indent: 2,
      marker: { text: "❯ ", style: { color: "primary" } },
    });
    expect(strip(out).trimEnd()).toBe("❯ hello");
    expect(out).toContain(fg(darkTheme.colors.primary));
  });

  it("right-aligns the aside in dim", () => {
    const out = draw({ key: "r", text: "hi", indent: 2, aside: "13:42" }, {}, 30);
    const visible = strip(out);
    expect(visible.trimEnd()).toHaveLength(30);
    expect(visible.trimEnd().endsWith("13:42")).toBe(true);
    expect(out).toContain(fg(darkTheme.colors.dim));
  });

  it("paints the band across the whole line, indent included", () => {
    const out = draw({ key: "r", text: "hello", indent: 2, bg: "band" }, {}, 20);
    expect(out.startsWith(bg(darkTheme.colors.band!))).toBe(true);
    expect(strip(out)).toHaveLength(20);
  });

  it("highlights a selection that crosses spans", () => {
    const out = draw(
      { key: "r", text: "abcd", spans: [{ text: "ab" }, { text: "cd", style: { bold: true } }] },
      { selectionRange: { start: 1, end: 3 } },
    );
    expect(strip(out).trimEnd()).toBe("abcd");
    expect(out).toContain(bg(darkTheme.colors.accent));
  });

  it("makes a link clickable through OSC 8 without widening the row", () => {
    const out = draw({
      key: "r",
      text: "see docs.",
      spans: [{ text: "see " }, { text: "docs", style: { link: "https://a.dev/x" } }, { text: "." }],
    });
    expect(out).toContain(`${ESC}]8;`);
    expect(out).toContain("https://a.dev/x");
    const visible = strip(out).replace(new RegExp(`${ESC}\\]8;[^\\u0007]*\\u0007`, "g"), "");
    expect(visible.trimEnd()).toBe("see docs.");
  });

  it("shows a selection in inverse when there is no colour", () => {
    const out = draw(
      { key: "r", text: "abcd" },
      { theme: deriveTheme(darkTheme, 0), selectionRange: { start: 1, end: 3 } },
    );
    expect(out).toContain(`${ESC}[7m`);
  });
});
