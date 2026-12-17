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
  it("paints a flashing row on the band", () => {
    const theme = deriveTheme(darkTheme, 3);
    expect(draw({ key: "r", text: "Read 1 file" }, { theme, flash: true })).toContain(bg(theme.colors.band!));
    expect(draw({ key: "r", text: "Read 1 file" }, { theme })).not.toContain(bg(theme.colors.band!));
  });

  it("marks a flashing message, already on the band, in the focus colour", () => {
    const theme = deriveTheme(darkTheme, 3);
    const row: TranscriptRow = { key: "u", text: "next", bg: "band", marker: { text: "❯ ", style: { color: "dim" } }, indent: 2 };
    expect(draw(row, { theme, flash: true })).toContain(fg(theme.colors.focus));
    expect(draw(row, { theme })).not.toContain(fg(theme.colors.focus));
  });

  it("draws the streaming cursor right after the text and keeps the time on the row", () => {
    expect(strip(draw({ key: "r", text: "hello", cursor: true })).trimEnd()).toBe("hello▌");
    // A line that fills the room before the time still fits on one row.
    const full = strip(draw({ key: "r", text: "x".repeat(30 - 7), aside: "13:42", cursor: true }));
    expect(full.split(String.fromCharCode(10))).toHaveLength(1);
    expect(full).toBe(`${"x".repeat(23)}▌ 13:42`);
  });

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
      marker: { text: "◆ ", style: { color: "faint" } },
    });
    expect(strip(out).trimEnd()).toBe("◆ hello");
    expect(out).toContain(fg(darkTheme.colors.faint));
  });

  it("marks a selected message with the band and a blue ❯ on its first row, keeping its colours", () => {
    const row: TranscriptRow = { key: "r", text: "hello", indent: 2, color: "text", marker: { text: "◆ ", style: { color: "faint" } } };
    const lead = draw(row, { selectedItem: true, selectedLead: true });
    expect(strip(lead).trimEnd()).toBe("❯ hello");
    expect(lead).toContain(bg(darkTheme.colors.band!));
    expect(lead).toContain(`${fg(darkTheme.colors.focus)}❯`);
    expect(lead).toContain(`${fg(darkTheme.colors.text)}hello`);

    const rest = draw({ ...row, key: "r2", marker: undefined }, { selectedItem: true });
    expect(strip(rest).trimEnd()).toBe("  hello");
    expect(rest).toContain(bg(darkTheme.colors.band!));
    expect(rest).not.toContain(fg(darkTheme.colors.focus));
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

  it("paints userBand across the whole user row and lights its marker on flash", () => {
    const row: TranscriptRow = {
      key: "u",
      text: "hello",
      indent: 2,
      bg: "userBand",
      bold: true,
      marker: { text: "❯ ", style: { color: "hi", bold: true } },
    };
    const out = draw(row, {}, 20);
    expect(out).toContain(bg(darkTheme.colors.userBand!));
    expect(strip(out)).toHaveLength(20);
    expect(out).not.toContain(fg(darkTheme.colors.focus));
    expect(draw(row, { flash: true }, 20)).toContain(fg(darkTheme.colors.focus));
  });

  it("highlights a selection that crosses spans", () => {
    const out = draw(
      { key: "r", text: "abcd", spans: [{ text: "ab" }, { text: "cd", style: { bold: true } }] },
      { selectionRange: { start: 1, end: 3 } },
    );
    expect(strip(out).trimEnd()).toBe("abcd");
    expect(out).toContain(bg(darkTheme.colors.focus));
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

  it("avoids stacking SGR dim on top of truecolor dim grey, keeping SGR dim only under NO_COLOR", () => {
    const colored = draw({ key: "d", text: "secondary", color: "dim" }, { theme: darkTheme });
    expect(colored).toContain(fg(darkTheme.colors.dim));
    expect(colored).not.toContain(`${ESC}[2m`);

    const noColor = draw({ key: "d", text: "secondary", color: "dim" }, { theme: deriveTheme(darkTheme, 0) });
    expect(noColor).toContain(`${ESC}[2m`);
  });

  it("paints codeBackground across code card rows and renders strikethrough spans", () => {
    const codeOut = draw(
      {
        key: "code",
        text: "const x = 1;",
        indent: 2,
        bg: "code",
        marker: { text: "│ ", style: { color: "faint" } },
      },
      {},
      24,
    );
    expect(codeOut).toContain(bg(darkTheme.colors.codeBackground!));
    expect(strip(codeOut)).toHaveLength(24);
    expect(strip(codeOut).trimEnd()).toBe("│ const x = 1;");

    const strikeOut = draw({
      key: "strike",
      text: "old new",
      spans: [{ text: "old", style: { strikethrough: true } }, { text: " new" }],
    });
    expect(strikeOut).toContain(`${ESC}[9m`);
    expect(strip(strikeOut).trimEnd()).toBe("old new");
  });
});
