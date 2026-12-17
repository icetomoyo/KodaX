import { describe, expect, it } from "vitest";
import { ToolCallStatus, type HistoryItem } from "../types.js";
import {
  buildTranscriptSearchSummary,
  buildTranscriptCopyText,
  buildTranscriptToolInputCopyText,
  createTranscriptSearchIndex,
  getSelectableTranscriptItemIds,
  moveTranscriptSelection,
  resolveTranscriptSearchMatchIndex,
  searchTranscriptIndex,
  searchTranscriptItems,
  stepTranscriptSearchMatch,
} from "./transcript-search.js";

const items: HistoryItem[] = [
  { id: "user-1", type: "user", text: "look at planner", timestamp: Date.now() },
  { id: "assistant-1", type: "assistant", text: "Planner is active", timestamp: Date.now() },
  { id: "info-1", type: "info", text: "queued follow-up", timestamp: Date.now() },
];

describe("transcript-search", () => {
  it("finds transcript items by text query", () => {
    const matches = searchTranscriptItems(items, "planner");

    expect(matches).toHaveLength(2);
    expect(matches.map((match) => match.itemId)).toEqual(["user-1", "assistant-1"]);
  });

  it("searches and previews an answer as it is shown, without markdown marks", () => {
    const [match] = searchTranscriptItems([
      { id: "a", type: "assistant", text: "Use the **planner** with `--fast` mode", timestamp: Date.now() },
    ], "planner");

    expect(match?.excerpt).toBe("Use the planner with --fast mode");
    expect(searchTranscriptItems([
      { id: "a", type: "assistant", text: "a **bold** word", timestamp: Date.now() },
    ], "**")).toHaveLength(0);
  });

  it("finds multi-word phrases inside wide markdown table cells without box-wrap splitting", () => {
    const table = [
      "| Col1 | Col2 | Col3 |",
      "|---|---|---|",
      `| long cell one | ${"padding ".repeat(12)}target **phrase** here | third cell |`,
    ].join("\n");
    const matches = searchTranscriptItems([
      { id: "t", type: "assistant", text: table, timestamp: Date.now() },
    ], "target phrase here");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.itemId).toBe("t");
  });

  it("reuses a warmed transcript search index", () => {
    const index = createTranscriptSearchIndex(items);
    const matches = searchTranscriptIndex(index, "planner");

    expect(matches).toHaveLength(2);
    expect(matches[0]?.itemId).toBe("user-1");
  });

  it("resolves the nearest search match from an anchor item", () => {
    const index = createTranscriptSearchIndex([
      ...items,
      { id: "assistant-2", type: "assistant", text: "planner fallback", timestamp: Date.now() },
    ]);
    const matches = searchTranscriptIndex(index, "planner");

    expect(resolveTranscriptSearchMatchIndex(index, matches, "assistant-1")).toBe(1);
    expect(resolveTranscriptSearchMatchIndex(index, matches, "info-1")).toBe(2);
  });

  it("moves transcript selection through selectable item ids", () => {
    const ids = getSelectableTranscriptItemIds(items);

    expect(moveTranscriptSelection(ids, "user-1", "next")).toBe("assistant-1");
    expect(moveTranscriptSelection(ids, "assistant-1", "prev")).toBe("user-1");
  });

  it("builds copy text for a transcript item", () => {
    expect(buildTranscriptCopyText(items[1])).toContain("Planner is active");
  });

  it("strips ANSI control sequences from copied transcript text", () => {
    expect(buildTranscriptCopyText({
      id: "info-ansi",
      type: "info",
      timestamp: Date.now(),
      text: "\u001b[32mgenerated-fast-audit\u001b[39m \u001b[2mrun-mqc5v6ys\u001b[22m",
    })).toBe("generated-fast-audit run-mqc5v6ys");
  });

  it("copies the selected tool's input", () => {
    const toolItem: HistoryItem = {
      id: "tool-1",
      type: "tool_group",
      timestamp: Date.now(),
      tools: [
        {
          id: "tool-call-1",
          name: "changed_diff",
          status: ToolCallStatus.Success,
          startTime: Date.now(),
          input: { path: "packages/repl/src/ui/InkREPL.tsx", offset: 10, limit: 20 },
        },
      ],
    };

    expect(buildTranscriptToolInputCopyText(toolItem)).toContain("\"path\": \"packages/repl/src/ui/InkREPL.tsx\"");
  });

  it("steps transcript matches cyclically and summarizes the current match", () => {
    const matches = searchTranscriptItems(items, "planner");

    expect(stepTranscriptSearchMatch(matches.length, 0, "next")).toBe(1);
    expect(stepTranscriptSearchMatch(matches.length, 1, "next")).toBe(0);
    expect(stepTranscriptSearchMatch(matches.length, 0, "prev")).toBe(1);
    expect(stepTranscriptSearchMatch(matches.length, -1, "next")).toBe(0);
    expect(stepTranscriptSearchMatch(matches.length, -1, "prev")).toBe(1);
    expect(buildTranscriptSearchSummary(matches, 1)).toBe("2/2 transcript matches");
    expect(buildTranscriptSearchSummary(matches, -1)).toBe("2 transcript matches");
  });
});
