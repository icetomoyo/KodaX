import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import stringWidth from "string-width";
import type { Suggestion } from "../types.js";
import { SuggestionsDisplay } from "./SuggestionsDisplay.js";

const commands: Suggestion[] = [
  { id: "1", text: "/model", description: "Switch the model" },
  { id: "2", text: "/memory", description: "View and edit memory" },
  { id: "3", text: "/mcp", description: "MCP servers" },
];

function lines(frame: string | undefined): string[] {
  return (frame ?? "").split("\n");
}

describe("SuggestionsDisplay", () => {
  it("aligns descriptions in one column and marks the selected row", () => {
    const rows = lines(render(
      <SuggestionsDisplay suggestions={commands} selectedIndex={1} visible width={60} />,
    ).lastFrame());

    expect(rows[0]).toMatch(/^ {2}\/model/);
    expect(rows[1]).toMatch(/^❯ \/memory/);
    const descriptionColumns = [
      rows[0]!.indexOf("Switch the model"),
      rows[1]!.indexOf("View and edit memory"),
      rows[2]!.indexOf("MCP servers"),
    ];
    expect(new Set(descriptionColumns).size).toBe(1);
  });

  it("ends with a key hint, and a position once the list scrolls", () => {
    const many: Suggestion[] = Array.from({ length: 12 }, (_, i) => ({ id: String(i), text: `/cmd${i}` }));
    const rows = lines(render(
      <SuggestionsDisplay suggestions={many} selectedIndex={8} visible maxVisible={5} width={60} />,
    ).lastFrame());

    expect(rows).toHaveLength(6);
    expect(rows[5]).toContain("↑↓ select · Tab accept · Esc close");
    expect(rows[5]!.trimEnd()).toMatch(/9\/12$/);
    expect(rows.join("\n")).toContain("❯ /cmd8");
    expect(rows.join("\n")).not.toContain("/cmd5\n");

    const short = lines(render(
      <SuggestionsDisplay suggestions={commands} selectedIndex={0} visible width={60} />,
    ).lastFrame());
    expect(short[3]).not.toMatch(/\d+\/\d+/);
  });

  it("names the kind on the right only when the list mixes kinds", () => {
    const mixed: Suggestion[] = [
      { id: "1", text: "/model", type: "command", description: "Switch the model" },
      { id: "2", text: "/model-tuning", displayText: "model-tuning", type: "skill", description: "调优模型参数" },
    ];
    const rows = lines(render(
      <SuggestionsDisplay suggestions={mixed} selectedIndex={0} visible width={60} />,
    ).lastFrame());

    expect(rows[0]!.trimEnd()).toMatch(/Switch the model\s+command$/);
    expect(rows[1]!.trimEnd()).toMatch(/调优模型参数\s+skill$/);
    expect(stringWidth(rows[1]!.trimEnd())).toBe(60);

    const single = lines(render(
      <SuggestionsDisplay suggestions={commands} selectedIndex={0} visible width={60} />,
    ).lastFrame());
    expect(single[0]!.trimEnd()).toMatch(/Switch the model$/);
  });

  it("keeps each Chinese description on its own row at a narrow width", () => {
    const list: Suggestion[] = [
      { id: "1", text: "/model", description: "切换模型，或者查看当前模型和可用的 provider 列表" },
      { id: "2", text: "/mode", description: "权限模式：plan、accept-edits、auto-in-project、full-access 之间切换" },
      { id: "3", text: "/code-review", description: "代码评审。当用户想评审一个分支/PR/工作区改动，或说“review 一下”时使用。" },
    ];
    const rows = lines(render(
      <SuggestionsDisplay suggestions={list} selectedIndex={0} visible width={62} />,
    ).lastFrame());

    expect(rows).toHaveLength(4);
    for (const row of rows.slice(0, 3)) expect(row).toMatch(/^[❯ ] \/\S+ +\S/);
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(62);
  });

  it("keeps every row within the width, truncating long descriptions", () => {
    const long: Suggestion[] = [{ id: "1", text: "/help", description: "x".repeat(200) }];
    const rows = lines(render(
      <SuggestionsDisplay suggestions={long} selectedIndex={0} visible width={40} />,
    ).lastFrame());

    for (const row of rows) expect(row.length).toBeLessThanOrEqual(40);
  });
});
