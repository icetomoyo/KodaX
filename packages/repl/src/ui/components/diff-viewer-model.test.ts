import { describe, expect, it } from "vitest";
import { ToolCallStatus, type HistoryItem, type ToolCall } from "../types.js";
import {
  buildDiffViewerDocument,
  buildDiffViewerVisibleRows,
  extractEditedDigestTools,
  resolveDiffViewerKeyAction,
} from "./diff-viewer-model.js";

function makeTool(overrides: Partial<ToolCall> & { id: string; name: string }): ToolCall {
  return {
    status: ToolCallStatus.Success,
    startTime: 1000,
    endTime: 1200,
    ...overrides,
  };
}

describe("diff-viewer-model", () => {
  it("extracts edit tools from the adjacent Edited digest containing selectedItemId", () => {
    const readTool = makeTool({ id: "r1", name: "read", input: { path: "README.md" }, output: "hi" });
    const writeTool = makeTool({
      id: "w1",
      name: "write",
      input: { path: "src/tank.ts", content: "export const a = 1;\nexport const b = 2;\n" },
      output: "File written: src/tank.ts\n  (2 lines written)",
    });
    const editTool = makeTool({
      id: "e1",
      name: "edit",
      input: { path: "src/collision.ts" },
      output: "File edited: src/collision.ts\n  (+1 lines, -1 lines)\n@@ -10,3 +10,3 @@\n export function hits() {\n-  return false;\n+  return true;\n }",
    });
    const items: HistoryItem[] = [
      { id: "tg-1", type: "tool_group", tools: [readTool], timestamp: 1 },
      { id: "tg-2", type: "tool_group", tools: [writeTool], timestamp: 2 },
      { id: "tg-3", type: "tool_group", tools: [editTool], timestamp: 3 },
      { id: "a-1", type: "assistant", text: "Done", timestamp: 4 },
    ];

    // Selecting either tool_group inside the Edited digest collects both edit tools.
    expect(extractEditedDigestTools(items, "tg-2").map((t) => t.id)).toEqual(["w1", "e1"]);
    expect(extractEditedDigestTools(items, "tg-3").map((t) => t.id)).toEqual(["w1", "e1"]);
    // Selecting an Explored digest or assistant item yields empty.
    expect(extractEditedDigestTools(items, "tg-1")).toEqual([]);
    expect(extractEditedDigestTools(items, "a-1")).toEqual([]);
  });

  it("builds full diff rows for edited files and synthesizes + lines for new-file writes", () => {
    const writeTool = makeTool({
      id: "w1",
      name: "write",
      input: { path: "src/tank.ts", content: "export class Tank {\n  x = 0;\n}\n" },
      output: "File written: src/tank.ts\n  (3 lines written)",
    });
    const editTool = makeTool({
      id: "e1",
      name: "edit",
      input: { path: "src/collision.ts" },
      output: "File edited: src/collision.ts\n  (+1 lines, -1 lines)\n@@ -12,3 +12,3 @@\n export function hits() {\n-  return false;\n+  return true;\n }",
    });

    const doc = buildDiffViewerDocument([writeTool, editTool]);
    expect(doc).not.toBeNull();
    expect(doc!.files).toHaveLength(2);
    expect(doc!.totalAdded).toBe(4);
    expect(doc!.totalRemoved).toBe(1);

    // New-file write gets line-numbered '+' rows instead of falling back to empty.
    expect(doc!.files[0]!.rows.map((r) => r.kind)).toEqual(["add", "add", "add"]);
    expect(doc!.files[0]!.rows[0]!.text).toContain("1 │ + export class Tank {");

    // Edited file keeps full context + remove + add rows without 20-line inline truncation.
    expect(doc!.files[1]!.rows.map((r) => r.kind)).toEqual(["context", "remove", "add", "context"]);
    expect(doc!.files[1]!.rows[1]!.text).toContain("-  return false;");
    expect(doc!.files[1]!.rows[2]!.text).toContain("+  return true;");
  });

  it("switches between single-file view and combined all-files view with file headers", () => {
    const doc = buildDiffViewerDocument([
      makeTool({
        id: "w1",
        name: "write",
        input: { path: "a.ts", content: "const a = 1;\n" },
        output: "File written: a.ts\n  (1 lines written)",
      }),
      makeTool({
        id: "w2",
        name: "write",
        input: { path: "b.ts", content: "const b = 2;\n" },
        output: "File written: b.ts\n  (1 lines written)",
      }),
    ])!;

    const singleRows = buildDiffViewerVisibleRows(doc, { activeFileIndex: 1, scrollOffset: 0, viewAll: false });
    expect(singleRows).toHaveLength(1);
    expect(singleRows[0]!.text).toContain("const b = 2;");

    const allRows = buildDiffViewerVisibleRows(doc, { activeFileIndex: 0, scrollOffset: 0, viewAll: true });
    expect(allRows.filter((row) => row.kind === "file-header")).toHaveLength(2);
  });

  it("handles keyboard navigation, file switching, view-all toggle, and Esc close", () => {
    const base = { activeFileIndex: 0, scrollOffset: 5, viewAll: false };
    const mkKey = (overrides: Record<string, unknown>) => ({
      name: "",
      sequence: "",
      ctrl: false,
      meta: false,
      shift: false,
      insertable: false,
      ...overrides,
    });

    expect(resolveDiffViewerKeyAction(mkKey({ name: "escape" }), base, 3, 30, 10)).toEqual({ type: "close" });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "q", sequence: "q" }), base, 3, 30, 10)).toEqual({ type: "close" });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "down" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 0, scrollOffset: 6, viewAll: false },
    });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "wheeldown" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 0, scrollOffset: 8, viewAll: false },
    });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "end" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 0, scrollOffset: 20, viewAll: false },
    });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "right" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 1, scrollOffset: 0, viewAll: false },
    });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "2", sequence: "2" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 1, scrollOffset: 0, viewAll: false },
    });
    expect(resolveDiffViewerKeyAction(mkKey({ name: "a", sequence: "a" }), base, 3, 30, 10)).toEqual({
      type: "update",
      state: { activeFileIndex: 0, scrollOffset: 0, viewAll: true },
    });
  });
});
