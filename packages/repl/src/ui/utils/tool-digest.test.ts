import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ToolCallStatus, type ToolCall } from "../types.js";
import {
  classifyTool,
  commandLabel,
  digestDetails,
  digestSummary,
  displayPath,
  failureLines,
  groupToolDigests,
  setTranscriptPathRoot,
  toolActivity,
  transcriptPathRoot,
} from "./tool-digest.js";
import { joinSpans } from "./transcript-spans.js";

const ROOT = path.resolve("/work/tank");
const originalRoot = transcriptPathRoot();
afterEach(() => setTranscriptPathRoot(originalRoot));

let nextId = 0;
function tool(name: string, input: Record<string, unknown>, extra: Partial<ToolCall> = {}): ToolCall {
  nextId += 1;
  return { id: `t${nextId}`, name, input, status: ToolCallStatus.Success, startTime: 0, ...extra };
}
const at = (file: string): string => path.join(ROOT, file);
const text = (spans: readonly { text: string }[]): string => joinSpans(spans);

describe("groupToolDigests", () => {
  it("folds reads and searches into one digest and edits with nearby commands into another", () => {
    const digests = groupToolDigests([
      tool("grep", { pattern: "vite" }),
      tool("read", { path: at("package.json") }),
      tool("todo_update", {}),
      tool("edit", { path: at("src/a.ts") }),
      tool("bash", { command: "npm test" }),
      tool("ask_user_question", {}),
      tool("read", { path: at("src/a.ts") }),
    ]);
    expect(digests.map(digest => [digest.kind, digest.tools.map(t => t.name)])).toEqual([
      ["explore", ["grep", "read"]],
      ["change", ["edit", "bash"]],
      ["other", ["ask_user_question"]],
      ["explore", ["read"]],
    ]);
  });

  it("knows a tool by its name even behind a role prefix", () => {
    expect(classifyTool("[Worker] read")).toBe("explore");
    expect(classifyTool("lsp_hover")).toBe("explore");
    expect(classifyTool("multi_edit")).toBe("edit");
    expect(classifyTool("todo_create")).toBe("hidden");
    expect(classifyTool("spawn_agent")).toBe("other");
  });
});

describe("digestSummary", () => {
  it("counts searches and distinct files read", () => {
    setTranscriptPathRoot(ROOT);
    const [digest] = groupToolDigests([
      tool("grep", { pattern: "vite" }),
      tool("glob", { pattern: "**/*.ts" }),
      tool("read", { path: at("a.ts") }),
      tool("read", { path: "a.ts" }),
      tool("read", { path: at("b.ts") }),
    ]);
    const spans = digestSummary(digest!);
    expect(text(spans)).toBe("Explored 2 searches, read 2 files");
    expect(spans[0]!.style).toEqual({ color: "text", bold: true });
  });

  it("sums the lines each edit added and removed", () => {
    setTranscriptPathRoot(ROOT);
    const [digest] = groupToolDigests([
      tool("edit", { path: at("a.ts") }, { output: "File edited: a.ts\n(+10 lines, -2 lines)\n" }),
      tool("write", { path: at("b.ts") }, { output: "File created: b.ts (5 lines written)" }),
      tool("edit", { path: at("a.ts") }, { output: "File edited: a.ts\n(+1 lines, -0 lines)" }),
      tool("bash", { command: "npm test" }),
    ]);
    const spans = digestSummary(digest!);
    expect(text(spans)).toBe("Edited 2 files, ran 1 command +16 -2");
    expect(spans.at(-1)!.style?.color).toBe("hi");
  });

  it("does not count an edit that failed", () => {
    const [digest] = groupToolDigests([
      tool("edit", { path: at("a.ts") }, { status: ToolCallStatus.Error, error: "old_string not found" }),
    ]);
    expect(text(digestSummary(digest!))).toBe("Edited 0 files");
  });

  it("shows a lone command, and only a count for several", () => {
    const [one] = groupToolDigests([tool("bash", { command: "npm test" })]);
    expect(text(digestSummary(one!))).toBe("Ran npm test");
    const [many] = groupToolDigests([tool("bash", { command: "a" }), tool("bash", { command: "b" })]);
    expect(text(digestSummary(many!))).toBe("Ran 2 commands");
  });

  it("summarizes ask_user_question as 'Ask N questions' without leaking raw JSON", () => {
    const multiPayload = JSON.stringify({
      questions: [
        { header: "Difficulty", question: "How hard?", options: [{ label: "Easy" }] },
        { header: "Map", question: "Map size?", options: [{ label: "13x13" }] },
      ],
    });
    const [multi] = groupToolDigests([
      tool("ask_user_question", { preview: multiPayload }, { inputText: multiPayload }),
    ]);
    const multiSpans = digestSummary(multi!);
    expect(text(multiSpans)).toBe("Ask 2 questions");
    expect(multiSpans[0]!.style).toEqual({ color: "text", bold: true });

    const [single] = groupToolDigests([
      tool("ask_user_question", { question: "Continue?", options: [{ label: "Yes" }] }),
    ]);
    expect(text(digestSummary(single!))).toBe("Ask 1 question");
  });
});

describe("commandLabel", () => {
  it("keeps a long or multi-line command on one line", () => {
    expect(commandLabel(tool("bash", { command: "cd x\nnpm test" }))).toBe("cd x …");
    expect(commandLabel(tool("bash", { command: "x".repeat(150) }))).toHaveLength(100);
  });
});

describe("digestDetails", () => {
  it("lists what was read and searched, one line per verb, with paths relative and linked", () => {
    setTranscriptPathRoot(ROOT);
    const [digest] = groupToolDigests([
      tool("read", { path: at("package.json") }),
      tool("grep", { pattern: "vite" }),
      tool("read", { path: at("src/main.ts") }),
    ]);
    const lines = digestDetails(digest!);
    expect(lines.map(text)).toEqual([
      `Read package.json · Read ${path.join("src", "main.ts")}`,
      'Search "vite"',
    ]);
    expect(lines[0]![1]!.style?.link).toMatch(/^file:\/\/.*package\.json$/);
  });

  it("gives each edited file its line counts, then each command", () => {
    setTranscriptPathRoot(ROOT);
    const [digest] = groupToolDigests([
      tool("edit", { path: at("a.ts") }, { output: "File edited: a.ts\n(+3 lines, -1 lines)" }),
      tool("bash", { command: "npm test" }),
    ]);
    expect(digestDetails(digest!).map(text)).toEqual(["a.ts +3 -1", "Ran npm test"]);
  });
});

describe("displayPath", () => {
  it("shows a path inside the root relative to it, and one outside in full", () => {
    setTranscriptPathRoot(ROOT);
    expect(displayPath(at("src/a.ts")).text).toBe(path.join("src", "a.ts"));
    expect(displayPath("src/a.ts").url).toMatch(/^file:\/\/.*\/work\/tank\/src\/a\.ts$/);
    const outside = path.resolve("/elsewhere/b.ts");
    expect(displayPath(outside).text).toBe(outside);
  });
});

describe("toolActivity", () => {
  it("names what a running tool does, from parsed or serialized input", () => {
    setTranscriptPathRoot(ROOT);
    expect(toolActivity("write", { path: at("src/enemy.ts") })).toBe(`Writing ${path.join("src", "enemy.ts")}`);
    expect(toolActivity("edit", JSON.stringify({ path: at("a.ts") }))).toBe("Editing a.ts");
    expect(toolActivity("read", { path: at("a.ts") })).toBe("Reading a.ts");
    expect(toolActivity("bash", { command: "npm test" })).toBe("Running npm test");
    expect(toolActivity("grep", { pattern: "astar" })).toBe('Searching "astar"');
    expect(toolActivity("ask_user_question", JSON.stringify({ questions: [{ question: "A?" }, { question: "B?" }] })))
      .toBe("Waiting for 2 answers");
    expect(toolActivity("ask_user_question", JSON.stringify({ question: "Continue?" })))
      .toBe("Waiting for your answer");
  });
});

describe("failureLines", () => {
  it("shows a failed command's last lines and another tool's first error line", () => {
    const run = tool("bash", { command: "npm test" }, {
      status: ToolCallStatus.Error, output: "one\ntwo\n\nthree\nfour\n",
    });
    expect(failureLines(run)).toEqual(["two", "three", "four"]);
    const read = tool("read", { path: "x" }, { status: ToolCallStatus.Error, error: "ENOENT: no such file\nstack" });
    expect(failureLines(read)).toEqual(["ENOENT: no such file"]);
  });
});
