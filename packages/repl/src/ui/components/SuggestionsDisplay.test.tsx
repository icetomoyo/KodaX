import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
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
    expect(rows[1]).toMatch(/^› \/memory/);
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
    expect(rows.join("\n")).toContain("› /cmd8");
    expect(rows.join("\n")).not.toContain("/cmd5\n");

    const short = lines(render(
      <SuggestionsDisplay suggestions={commands} selectedIndex={0} visible width={60} />,
    ).lastFrame());
    expect(short[3]).not.toMatch(/\d+\/\d+/);
  });

  it("keeps every row within the width, truncating long descriptions", () => {
    const long: Suggestion[] = [{ id: "1", text: "/help", description: "x".repeat(200) }];
    const rows = lines(render(
      <SuggestionsDisplay suggestions={long} selectedIndex={0} visible width={40} />,
    ).lastFrame());

    for (const row of rows) expect(row.length).toBeLessThanOrEqual(40);
  });
});
