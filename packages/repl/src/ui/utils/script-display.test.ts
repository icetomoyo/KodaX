import { describe, expect, it } from "vitest";
import { ToolCallStatus, type ToolCall } from "../types.js";
import {
  extractCalledToolNamesFromCode,
  extractScriptCode,
  formatScriptActivity,
  formatScriptDigestSummary,
  formatScriptErrorLine,
  formatScriptExpandedSections,
  formatScriptFailureLines,
  isScriptToolName,
  parseScriptCellOutput,
  summarizeScriptCallCounts,
} from "./script-display.js";

function spanText(spans: readonly { text: string }[]): string {
  return spans.map((s) => s.text).join("");
}

function makeTool(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "script-1",
    name: "script_exec",
    status: ToolCallStatus.Success,
    startTime: 1000,
    endTime: 2400,
    ...overrides,
  };
}

describe("script-display", () => {
  it("recognizes script tool names with or without role prefixes", () => {
    expect(isScriptToolName("script_exec")).toBe(true);
    expect(isScriptToolName("[Worker] script_wait")).toBe(true);
    expect(isScriptToolName("script_read")).toBe(true);
    expect(isScriptToolName("read")).toBe(false);
  });

  it("extracts JS code from structured input, raw JSON inputText, and truncated previews", () => {
    expect(extractScriptCode({ input: { code: "return 1;" } })).toBe("return 1;");
    expect(extractScriptCode({ inputText: JSON.stringify({ code: "const a = await tools.read({path:'a.ts'});" }) }))
      .toBe("const a = await tools.read({path:'a.ts'});");
    expect(extractScriptCode({ inputText: '{"code":"const x = 1;\\nawait tools.edit({path:\\"a.ts\\"' }))
      .toBe('const x = 1;\nawait tools.edit({path:"a.ts"');
  });

  it("extracts unique called leaf tool names from cell source", () => {
    const code = 'await tools.read({path:"a"}); await tools["edit"]({path:"a"}); await tools.read({path:"b"}); await tools[\'bash\']({command:"ls"});';
    expect(extractCalledToolNamesFromCode(code)).toEqual(["read", "edit", "bash"]);
  });

  it("groups tool call counts in first-seen order", () => {
    expect(summarizeScriptCallCounts([
      { name: "read" }, { name: "edit" }, { name: "read" }, { name: "bash" },
    ])).toBe("read ×2, edit, bash");
  });

  it("formats a compact collapsed digest for settled script_exec with tool breakdown and duration", () => {
    const tool = makeTool({
      output: JSON.stringify({
        status: "completed",
        hadToolErrors: false,
        calls: [
          { id: 1, name: "read", chars: 420 },
          { id: 2, name: "read", chars: 310 },
          { id: 3, name: "edit", chars: 88 },
        ],
        value: { ok: true },
      }),
    });
    expect(spanText(formatScriptDigestSummary(tool))).toBe("Script 3 calls (read ×2, edit) · 1.4s");
  });

  it("highlights inner errors and cell failures clearly without dumping raw JSON", () => {
    const innerErrTool = makeTool({
      status: ToolCallStatus.Error,
      output: JSON.stringify({
        status: "completed",
        hadToolErrors: true,
        calls: [
          { id: 1, name: "read", chars: 120 },
          { id: 2, name: "write", isError: true, content: "[Cancelled] Operation cancelled by user" },
        ],
      }),
    });
    expect(spanText(formatScriptDigestSummary(innerErrTool))).toBe("Script 2 calls (read, write) · 1 error · 1.4s");
    expect(formatScriptFailureLines(innerErrTool)).toEqual([
      "#2 write: [Cancelled] Operation cancelled by user",
    ]);

    const crashedCell = makeTool({
      status: ToolCallStatus.Error,
      output: JSON.stringify({
        status: "failed",
        hadToolErrors: false,
        error: 'Error: {"name":"ReferenceError","message":"\'require\' is not defined","stack":"eval.js:1"}\nScript environment: QuickJS',
        calls: [
          { id: 1, name: "write", chars: 106, input: { path: "a.txt" }, preview: "File created: a.txt" },
        ],
        settledCallsNote: "Settled calls above already took effect; do not replay them.",
      }),
    });
    expect(spanText(formatScriptDigestSummary(crashedCell))).toBe("Script failed after 1 call (write) · 1.4s");
    expect(formatScriptErrorLine(parseScriptCellOutput(crashedCell.output as string)?.error))
      .toBe("ReferenceError: 'require' is not defined");
    expect(formatScriptFailureLines(crashedCell)).toEqual([
      "ReferenceError: 'require' is not defined",
      "Settled calls above already took effect; do not replay them.",
    ]);
  });

  it("builds structured expanded sections with calls, bounded code, and return value", () => {
    const longCode = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
    const tool = makeTool({
      input: { code: longCode },
      output: JSON.stringify({
        status: "completed",
        hadToolErrors: false,
        calls: [{ id: 1, name: "read", chars: 1240 }],
        outputs: ["summary line"],
        value: { count: 3 },
      }),
    });

    const compact = formatScriptExpandedSections(tool, false);
    expect(compact.calls).toEqual(["#1 read (1,240 chars)"]);
    expect(compact.code?.at(-1)).toBe("... (6 more lines)");
    expect(compact.output).toContain("summary line");
    expect(compact.output?.join("\n")).toContain('"count": 3');

    const full = formatScriptExpandedSections(tool, true);
    expect(full.code).toHaveLength(30);
  });

  it("formats script_wait, script_read, and live running activity concisely", () => {
    expect(spanText(formatScriptDigestSummary(makeTool({
      name: "script_wait",
      output: JSON.stringify({ status: "completed", calls: [{ id: 1, name: "read", chars: 10 }] }),
    })))).toBe("Script wait · completed (1 call) · 1.4s");
    expect(spanText(formatScriptDigestSummary(makeTool({
      name: "script_read",
      input: { cell_id: "c1", call_id: 2 },
    })))).toBe("Script read receipt #2");
    expect(formatScriptActivity("script_exec", { code: "await tools.grep({pattern:'x'}); await tools.read({path:'a'});" }))
      .toBe("Running script (grep, read)");
    expect(formatScriptActivity("script_wait", {})).toBe("Waiting for script");
    expect(formatScriptActivity("script_read", {})).toBe("Reading script receipt");
  });
});
