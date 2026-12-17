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

  it("drops fences and keeps code lines literal", () => {
    const source = "before\n```ts\nconst a = **b**;\n```\nafter";
    expect(text(source)).toBe("before\nconst a = **b**;\nafter");
    expect(styled(source)).toEqual([{ text: "const a = **b**;", style: { color: "text" } }]);
  });

  it("runs an open fence to the end, as a streamed answer has it", () => {
    expect(text("x\n```\nlet a;\nlet b;")).toBe("x\nlet a;\nlet b;");
    expect(styled("x\n```\nlet a;").map(span => span.text)).toEqual(["let a;"]);
  });

  it("maps each display line to where it starts in the source", () => {
    expect(renderMarkdown("a\n```\nb\n```\n## c").lineSources).toEqual([0, 6, 12]);
    expect(renderMarkdown("").lineSources).toEqual([0]);
  });

  it("formats GFM tables with aligned CJK columns, bold headers, inline markup, and dim rules", () => {
    const source = [
      "| 命令 | 结果 | 耗时 |",
      "|---|---|---:|",
      "| `write` | **成功** | 2s |",
      "| 后台 bash | 退出码 0 | 120s |",
    ].join("\n");
    const rendered = renderMarkdown(source);
    const lines = joinSpans(rendered.spans).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("命令      │ 结果     │ 耗时");
    expect(lines[1]).toBe("──────────┼──────────┼─────");
    expect(lines[2]).toBe("write     │ 成功     │   2s");
    expect(lines[3]).toBe("后台 bash │ 退出码 0 │ 120s");
    expect(rendered.spans.some((s) => s.text === "命令" && s.style?.bold)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "write" && s.style?.code)).toBe(true);
    expect(rendered.spans.some((s) => s.text === "成功" && s.style?.bold)).toBe(true);
  });

  it("leaves incomplete streamed pipe lines alone until the delimiter row arrives", () => {
    expect(text("| A | B |")).toBe("| A | B |");
    expect(text("| A | B |\nnot a delimiter")).toBe("| A | B |\nnot a delimiter");
  });

  it("falls back to plain lines when a table exceeds maxTableWidth or would inflate output", () => {
    const hugeCell = "x".repeat(4096);
    const shortRows = Array.from({ length: 500 }, (_, i) => `| r${i} | v |`);
    const source = ["| A | B |", "|---|---|", `| ${hugeCell} | 1 |`, ...shortRows].join("\n");
    const rendered = text(source);
    expect(rendered.length).toBeLessThan(source.length + 200);
    expect(rendered).toContain(hugeCell);

    const wideTable = "| Column One | Column Two | Column Three |\n|---|---|---|\n| alpha value | beta value | gamma value |";
    const narrowFallback = joinSpans(renderMarkdown(wideTable, { maxTableWidth: 28 }).spans);
    expect(narrowFallback).toContain("| Column One | Column Two | Column Three |");
    expect(narrowFallback).not.toContain("─┼─");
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
    expect(lines[0]).toBe("A │ B");
    expect(lines[1]).toBe("──┼──");
    expect(lines[2]).toBe("1 │ 2");
    expect(lines[3]).toBe("• cmd1 | cmd2 | cmd3");
    expect(lines[4]).toBe("> quote | a | b");
    expect(lines[5]).toBe("heading | x | y");
  });
});
