import stringWidth from "string-width";
import { describe, expect, it } from "vitest";

import { renderMarkdown } from "./transcript-markdown.js";
import { joinSpans } from "./transcript-spans.js";

const text = (source: string): string => joinSpans(renderMarkdown(source).spans);
const styled = (source: string) => renderMarkdown(source).spans.filter(span => span.style);

describe("renderMarkdown", () => {
  it("drops bold markers and marks the text bold", () => {
    expect(text("a **b** c")).toBe("a b c");
    expect(styled("a **b** c")).toEqual([{ text: "b", style: { bold: true } }]);
  });

  it("renders inline code without the backticks", () => {
    expect(text("run `npm test` now")).toBe("run npm test now");
    expect(styled("run `npm test` now")).toEqual([{ text: "npm test", style: { code: true } }]);
    expect(text("``a`b``")).toBe("a`b");
  });

  it("keeps code inside bold styled as both", () => {
    expect(styled("**see `x`**")).toEqual([
      { text: "see ", style: { bold: true } },
      { text: "x", style: { bold: true, code: true } },
    ]);
  });

  it("leaves markers that are not closed on their line as written", () => {
    expect(text("a **b")).toBe("a **b");
    expect(text("a `b")).toBe("a `b");
    expect(text("2 ** 3 ** 4")).toBe("2 ** 3 ** 4");
    expect(styled("a **b\nc** d")).toEqual([]);
  });

  it("leaves __ and single stars alone", () => {
    expect(text("__init__ and *x*")).toBe("__init__ and *x*");
  });

  it("links labels and bare URLs", () => {
    expect(text("see [docs](https://a.dev/x).")).toBe("see docs.");
    expect(styled("see [docs](https://a.dev/x).")).toEqual([{ text: "docs", style: { link: "https://a.dev/x" } }]);
    expect(styled("at http://localhost:5173.")).toEqual([
      { text: "http://localhost:5173", style: { link: "http://localhost:5173" } },
    ]);
  });

  it("shows headings bold and bullets as dots", () => {
    expect(text("## Plan ##\n- one\n  * two\n1. three")).toBe("Plan\n• one\n  • two\n1. three");
    expect(styled("## Plan")).toEqual([{ text: "Plan", style: { bold: true } }]);
  });

  it("drops fences, keeps code lines literal, and emits dim language labels when tagged", () => {
    const source = "before\n```ts\nconst a = **b**;\n```\nafter";
    const rendered = renderMarkdown(source);
    expect(joinSpans(rendered.spans)).toBe("before\nts\nconst a = **b**;\nafter");
    expect(rendered.lineMeta.map(m => m.kind)).toEqual(["prose", "code-lang", "code", "prose"]);
    expect(styled(source)).toEqual([
      { text: "ts", style: { color: "dim" } },
      { text: "const a = **b**;", style: { color: "text" } },
    ]);

    const untagged = "before\n```\nconst a = **b**;\n```\nafter";
    expect(text(untagged)).toBe("before\nconst a = **b**;\nafter");
    expect(renderMarkdown(untagged).lineMeta.map(m => m.kind)).toEqual(["prose", "code", "prose"]);
  });

  it("runs an open fence to the end, as a streamed answer has it", () => {
    expect(text("x\n```\nlet a;\nlet b;")).toBe("x\nlet a;\nlet b;");
    expect(styled("x\n```\nlet a;").map(span => span.text)).toEqual(["let a;"]);
  });

  it("maps each display line to where it starts in the source", () => {
    expect(renderMarkdown("a\n```\nb\n```\n## c").lineSources).toEqual([0, 6, 12]);
    expect(renderMarkdown("").lineSources).toEqual([0]);
  });

  it("formats GFM tables with box borders, aligned CJK columns, bold headers, and inline markup", () => {
    const source = [
      "| 命令 | 结果 | 耗时 |",
      "|---|---|---:|",
      "| `write` | **成功** | 2s |",
      "| 后台 bash | 退出码 0 | 120s |",
    ].join("\n");
    const rendered = renderMarkdown(source);
    const lines = joinSpans(rendered.spans).split("\n");
    expect(lines).toEqual([
      "┌───────────┬──────────┬──────┐",
      "│ 命令      │ 结果     │ 耗时 │",
      "├───────────┼──────────┼──────┤",
      "│ write     │ 成功     │   2s │",
      "│ 后台 bash │ 退出码 0 │ 120s │",
      "└───────────┴──────────┴──────┘",
    ]);
    expect(rendered.spans.some((s) => s.text === "命令" && s.style?.bold)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "write" && s.style?.code)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "成功" && s.style?.bold)).toBe(true);
  });

  it("wraps wide CJK tables proportionally inside box borders with inner row dividers", () => {
    const source = [
      "| 命令 | 结果 | 执行权限 | 依据 |",
      "|---|---|---|---|",
      "| 后台 bash (PID 43788) | 20:49:52 启动，20:51:52 结束（正好 120 秒），退出码 0 | 沙箱内 | 它自己报出的身份：`whoami` 为 desktop-akb7dpk\\srt-sandbox，TEMP 在 kodax-sandbox 私有目录 |",
      "| `del hello.md` | Exit 0，之后 dir 和 type 都报找不到文件 | 沙箱内（据同轮前台探测推定） | `del` 本身没有自报身份；同轮前台探测是沙箱账号 |",
      "| `write` 重建 hello.md | 8 行 / 380 字节落盘 (20:50)，无 BOM | Runtime 直接写文件，不经命令沙箱 | KodaX 手册的说明，未单独验证 |",
    ].join("\n");
    const maxWidth = 96;
    const rendered = renderMarkdown(source, { maxTableWidth: maxWidth });
    const lines = joinSpans(rendered.spans).split("\n");
    expect(lines[0]?.startsWith("┌")).toBe(true);
    expect(lines[lines.length - 1]?.startsWith("└")).toBe(true);
    // Multi-line wrapped rows separate body rows with inner rules for readability.
    expect(lines.filter((line) => line.startsWith("├")).length).toBe(3);
    // Every single rendered line fits strictly inside maxTableWidth.
    for (const line of lines) {
      expect(stringWidth(line)).toBeLessThanOrEqual(maxWidth);
    }
    // Inline code styling survives cell wrapping.
    expect(rendered.spans.some((s) => s.text === "whoami" && s.style?.code)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "write" && s.style?.code)).toBe(true);
  });

  it("leaves incomplete streamed pipe lines alone until the delimiter row arrives", () => {
    expect(text("| A | B |")).toBe("| A | B |");
    expect(text("| A | B |\nnot a delimiter")).toBe("| A | B |\nnot a delimiter");
  });

  it("falls back to plain lines when a table is impossibly narrow or would inflate output", () => {
    const hugeCell = "x".repeat(4096);
    const shortRows = Array.from({ length: 500 }, (_, i) => `| r${i} | v |`);
    const source = ["| A | B |", "|---|---|", `| ${hugeCell} | 1 |`, ...shortRows].join("\n");
    const rendered = text(source);
    expect(rendered.length).toBeLessThan(source.length + 200);
    expect(rendered).toContain(hugeCell);

    const wideTable = "| Column One | Column Two | Column Three |\n|---|---|---|\n| alpha value | beta value | gamma value |";
    const wrappedAt28 = joinSpans(renderMarkdown(wideTable, { maxTableWidth: 28 }).spans);
    expect(wrappedAt28).toContain("┌");
    for (const line of wrappedAt28.split("\n")) {
      expect(stringWidth(line)).toBeLessThanOrEqual(28);
    }
    // Trimmed continuation lines inside wrapped cells have no stray leading space.
    expect(wrappedAt28).toContain("│ One");
    expect(wrappedAt28).not.toContain("│  One");

    const impossibleFallback = joinSpans(renderMarkdown(wideTable, { maxTableWidth: 16 }).spans);
    expect(impossibleFallback).toContain("| Column One | Column Two | Column Three |");
    expect(impossibleFallback).not.toContain("┌");
  });

  it("stops scanning table rows at block-level lines and never drops extra columns", () => {
    const source = [
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "- cmd1 | cmd2 | cmd3",
      "> quote | a | b",
      "## heading | x | y",
    ].join("\n");
    const lines = text(source).split("\n");
    expect(lines[0]).toBe("┌───┬───┐");
    expect(lines[1]).toBe("│ A │ B │");
    expect(lines[2]).toBe("├───┼───┤");
    expect(lines[3]).toBe("│ 1 │ 2 │");
    expect(lines[4]).toBe("└───┴───┘");
    expect(lines[5]).toBe("• cmd1 | cmd2 | cmd3");
    expect(lines[6]).toBe("quote | a | b");
    expect(lines[7]).toBe("heading | x | y");
  });

  it("renders heading hierarchy, blockquotes, horizontal rules, strikethrough, and list hang widths", () => {
    const source = [
      "# Main Title",
      "## Section",
      "### Subheading",
      "> Quoted **bold** text",
      "---",
      "old ~~removed~~ text",
      "- bullet item",
      "12. ordered item",
    ].join("\n");
    const rendered = renderMarkdown(source, { maxTableWidth: 40 });
    const lines = joinSpans(rendered.spans).split("\n");
    expect(lines[0]).toBe("Main Title");
    expect(lines[1]).toBe("Section");
    expect(lines[2]).toBe("Subheading");
    expect(lines[3]).toBe("Quoted bold text");
    expect(lines[4]).toBe("─".repeat(40));
    expect(lines[5]).toBe("old removed text");
    expect(lines[6]).toBe("• bullet item");
    expect(lines[7]).toBe("12. ordered item");

    expect(rendered.lineMeta).toEqual([
      { kind: "heading", headingLevel: 1 },
      { kind: "heading", headingLevel: 2 },
      { kind: "heading", headingLevel: 3 },
      { kind: "quote" },
      { kind: "hr" },
      { kind: "prose" },
      { kind: "prose", hangWidth: 2 },
      { kind: "prose", hangWidth: 4 },
    ]);
    expect(rendered.spans.some((s) => s.text === "Main Title" && s.style?.bold && s.style?.underline)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "removed" && s.style?.strikethrough)).toBe(true);
  });
});
