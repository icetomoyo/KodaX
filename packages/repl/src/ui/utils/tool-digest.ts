/**
 * The transcript's one-line digests of tool calls: adjacent reads and searches
 * become "Explored …", edits and the commands around them "Edited …", lone
 * commands "Ran …". Pure functions over `ToolCall`; the row layout lives in
 * transcript-layout.ts.
 */
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { ToolCallStatus, type ToolCall } from "../types.js";
import { formatToolSummary, readToolInputField, stripRolePrefix } from "./tool-display.js";
import {
  formatScriptActivity,
  formatScriptDigestSummary,
  formatScriptFailureLines,
  isScriptToolName,
} from "./script-display.js";
import type { TranscriptSpan } from "./transcript-spans.js";

export type ToolKind = "explore" | "edit" | "run" | "hidden" | "other";

const SEARCH_TOOLS = new Set([
  "glob", "grep", "code_search", "semantic_lookup", "web_search", "find_symbol", "tool_search", "mcp_search",
]);
const EXPLORE_TOOLS = new Set([
  ...SEARCH_TOOLS, "read", "web_fetch", "repo_overview", "file_outline", "changed_diff", "changed_diff_bundle",
  "changed_scope", "module_context", "process_context", "impact_estimate", "relationship_scan",
  "cyclic_dependencies", "mcp_describe", "kodax_manual",
]);
const EDIT_TOOLS = new Set(["edit", "write", "multi_edit", "insert_after_anchor"]);
const RUN_TOOLS = new Set(["bash", "shell_command"]);

function baseName(tool: ToolCall): string {
  return stripRolePrefix(tool.name).trim().toLowerCase();
}

/** Todo tools are hidden: the task list already shows what they did. */
export function classifyTool(name: string): ToolKind {
  const base = stripRolePrefix(name).trim().toLowerCase();
  if (base.startsWith("todo_")) return "hidden";
  if (EXPLORE_TOOLS.has(base) || base.startsWith("lsp_")) return "explore";
  if (EDIT_TOOLS.has(base)) return "edit";
  if (RUN_TOOLS.has(base)) return "run";
  return "other";
}

export interface ToolDigest {
  /** `change` holds edits and the commands next to them; `other` is always one tool. */
  readonly kind: "explore" | "change" | "other";
  readonly tools: readonly ToolCall[];
}

export function groupToolDigests(tools: readonly ToolCall[]): ToolDigest[] {
  const digests: { kind: ToolDigest["kind"]; tools: ToolCall[] }[] = [];
  for (const tool of tools) {
    const kind = classifyTool(tool.name);
    if (kind === "hidden") continue;
    const group = kind === "explore" || kind === "other" ? kind : "change";
    const last = digests.at(-1);
    if (last && group !== "other" && last.kind === group) last.tools.push(tool);
    else digests.push({ kind: group, tools: [tool] });
  }
  return digests;
}

let pathRoot = process.cwd();

/** The directory transcript paths are shown relative to: the session's working directory. */
export function setTranscriptPathRoot(root: string): void {
  pathRoot = root;
}

export function transcriptPathRoot(): string {
  return pathRoot;
}

function isInside(relative: string): boolean {
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** A path as the transcript shows it — relative to the root, else `~`, else absolute, always with `/` — and its `file://` link. */
export function displayPath(filePath: string): { text: string; url: string } {
  const absolute = path.resolve(pathRoot, filePath);
  const relative = path.relative(pathRoot, absolute);
  const fromHome = path.relative(os.homedir(), absolute);
  const text = relative === "" ? "."
    : isInside(relative) ? relative
      : isInside(fromHome) ? `~/${fromHome}`
        : absolute;
  return { text: text.replace(/\\/g, "/"), url: pathToFileURL(absolute).href };
}

function pathSpan(filePath: string): TranscriptSpan {
  const shown = displayPath(filePath);
  return { text: shown.text, style: { color: "dim", link: shown.url } };
}

function inputField(tool: ToolCall, ...fields: string[]): string | undefined {
  return readToolInputField(tool.input ?? tool.inputText, ...fields);
}

const COMMAND_MAX_CHARS = 100;

/** A command on one line: its first line, cut short when long. */
export function commandLabel(tool: ToolCall): string {
  const command = inputField(tool, "command") ?? "";
  const lines = command.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const first = lines[0] ?? "command";
  const short = first.length > COMMAND_MAX_CHARS ? `${first.slice(0, COMMAND_MAX_CHARS - 1)}…` : first;
  return lines.length > 1 && short === first ? `${short} …` : short;
}

interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

const EDIT_RESULT_PATH = /^(?:File (?:edited|created|updated|written)|Content inserted after anchor in):\s+(.+?)(?:\s+\([^)]*\))?$/im;

/** Where an edit landed (none when it failed) and, once it succeeded, how many lines it added and removed. */
function readFileChange(tool: ToolCall): FileChange | undefined {
  const output = typeof tool.output === "string" ? tool.output : "";
  const filePath = inputField(tool, "path", "file_path") ?? EDIT_RESULT_PATH.exec(output)?.[1];
  if (!filePath || tool.status === ToolCallStatus.Error || tool.status === ToolCallStatus.Cancelled) return undefined;
  if (tool.status !== ToolCallStatus.Success) return { path: filePath, added: 0, removed: 0 };
  const stat = /\(\+(\d+) lines?, -(\d+) lines?\)/.exec(output);
  const written = /\((\d+) lines? written\)/.exec(output);
  return { path: filePath, added: Number(stat?.[1] ?? written?.[1] ?? 0), removed: Number(stat?.[2] ?? 0) };
}

/** One entry per file, in first-touched order, with its edits summed. */
export function fileChanges(tools: readonly ToolCall[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const tool of tools) {
    if (classifyTool(tool.name) !== "edit") continue;
    const change = readFileChange(tool);
    if (!change) continue;
    const key = path.resolve(pathRoot, change.path);
    const prior = byPath.get(key);
    byPath.set(key, prior
      ? { path: prior.path, added: prior.added + change.added, removed: prior.removed + change.removed }
      : change);
  }
  return [...byPath.values()];
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function exploreCounts(tools: readonly ToolCall[]): string {
  const reads = new Set<string>();
  let unnamedReads = 0;
  let searches = 0;
  let fetches = 0;
  let lookups = 0;
  for (const tool of tools) {
    const base = baseName(tool);
    if (base === "read") {
      const target = inputField(tool, "path");
      if (target) reads.add(path.resolve(pathRoot, target));
      else unnamedReads += 1;
    } else if (SEARCH_TOOLS.has(base)) searches += 1;
    else if (base === "web_fetch") fetches += 1;
    else lookups += 1;
  }
  const files = reads.size + unnamedReads;
  return [
    searches > 0 ? plural(searches, "search", "searches") : "",
    files > 0 ? `read ${plural(files, "file", "files")}` : "",
    fetches > 0 ? `fetched ${plural(fetches, "page", "pages")}` : "",
    lookups > 0 ? plural(lookups, "lookup", "lookups") : "",
  ].filter(Boolean).join(", ");
}

function verb(text: string): TranscriptSpan {
  return { text, style: { color: "text", bold: true } };
}

function detail(text: string): TranscriptSpan {
  return { text, style: { color: "dim" } };
}

function changeTotals(changes: readonly FileChange[]): string {
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  return [added > 0 ? `+${added}` : "", removed > 0 ? `-${removed}` : ""].filter(Boolean).join(" ");
}

function askQuestionCount(tool: ToolCall): number {
  const tryObject = (value: unknown): number | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.questions) && record.questions.length > 0) return record.questions.length;
    if (typeof record.question === "string" && record.question.trim().length > 0) return 1;
    return undefined;
  };
  const fromInput = tryObject(tool.input);
  if (fromInput !== undefined) return fromInput;
  const raw = tool.inputText ?? (typeof tool.input?.preview === "string" ? tool.input.preview : tool.preview);
  if (raw) {
    try {
      const parsed = tryObject(JSON.parse(raw));
      if (parsed !== undefined) return parsed;
    } catch {
      const matches = raw.match(/"question"\s*:/g);
      if (matches && matches.length > 0) return matches.length;
    }
  }
  return 1;
}

/** The digest's one line: a bold verb, dim counts and, for edits, the line totals. */
export function digestSummary(digest: ToolDigest): TranscriptSpan[] {
  if (digest.kind === "other") {
    const tool = digest.tools[0]!;
    if (baseName(tool) === "ask_user_question") {
      return [verb("Ask"), detail(` ${plural(askQuestionCount(tool), "question", "questions")}`)];
    }
    if (isScriptToolName(tool.name)) {
      return formatScriptDigestSummary(tool);
    }
    return [detail(formatToolSummary(tool.name, tool.input))];
  }
  if (digest.kind === "explore") return [verb("Explored"), detail(` ${exploreCounts(digest.tools)}`)];
  const runs = digest.tools.filter(tool => classifyTool(tool.name) === "run");
  if (runs.length === digest.tools.length) {
    return [verb("Ran"), detail(` ${runs.length === 1 ? commandLabel(runs[0]!) : plural(runs.length, "command", "commands")}`)];
  }
  const changes = fileChanges(digest.tools);
  const ran = runs.length > 0 ? `, ran ${plural(runs.length, "command", "commands")}` : "";
  const totals = changeTotals(changes);
  return [
    verb("Edited"),
    detail(` ${plural(changes.length, "file", "files")}${ran}`),
    ...(totals ? [{ text: ` ${totals}`, style: { color: "hi" as const } }] : []),
  ];
}

/** One tool as a short phrase: `Read src/a.ts`, `Search "foo"`, `Ran npm test`. */
export function toolLabel(tool: ToolCall): TranscriptSpan[] {
  const base = baseName(tool);
  if (base === "ask_user_question") {
    return [detail(`Ask ${plural(askQuestionCount(tool), "question", "questions")}`)];
  }
  if (isScriptToolName(tool.name)) {
    return formatScriptDigestSummary(tool);
  }
  const target = inputField(tool, "path", "file_path");
  if (base === "read" && target) return [detail("Read "), pathSpan(target)];
  if (classifyTool(tool.name) === "edit" && target) return [detail(base === "write" ? "Write " : "Edit "), pathSpan(target)];
  if (classifyTool(tool.name) === "run") return [detail(`Ran ${commandLabel(tool)}`)];
  const pattern = SEARCH_TOOLS.has(base) ? inputField(tool, "pattern", "query") : undefined;
  if (pattern) return [detail(`Search "${pattern}"`)];
  const url = base === "web_fetch" ? inputField(tool, "url") : undefined;
  if (url) return [detail("Fetch "), { text: url, style: { color: "dim", link: url } }];
  return [detail(formatToolSummary(tool.name, tool.input))];
}

/** What a running tool is doing, for the activity line: `Writing src/a.ts`, `Running npm test`. */
export function toolActivity(name: string, input: ToolCall["input"] | string | undefined): string {
  const tool: ToolCall = { id: "", name, status: ToolCallStatus.Executing, startTime: 0, input: typeof input === "string" ? undefined : input,
    ...(typeof input === "string" ? { inputText: input } : {}) };
  const base = baseName(tool);
  if (base === "ask_user_question") {
    const count = askQuestionCount(tool);
    return count > 1 ? `Waiting for ${count} answers` : "Waiting for your answer";
  }
  if (isScriptToolName(name)) {
    return formatScriptActivity(name, input);
  }
  const target = inputField(tool, "path", "file_path");
  const shown = target ? displayPath(target).text : undefined;
  if (base === "read" && shown) return `Reading ${shown}`;
  if (classifyTool(name) === "edit" && shown) return `${base === "write" ? "Writing" : "Editing"} ${shown}`;
  if (classifyTool(name) === "run") return `Running ${commandLabel(tool)}`;
  const pattern = SEARCH_TOOLS.has(base) ? inputField(tool, "pattern", "query") : undefined;
  if (pattern) return `Searching "${pattern}"`;
  const url = base === "web_fetch" ? inputField(tool, "url") : undefined;
  return url ? `Fetching ${url}` : formatToolSummary(name, tool.input);
}

const SEPARATOR: TranscriptSpan = { text: " · ", style: { color: "faint" } };

function joinWithSeparator(items: readonly TranscriptSpan[][]): TranscriptSpan[] {
  return items.flatMap((item, index) => (index === 0 ? item : [SEPARATOR, ...item]));
}

/** The expanded digest: what was read or searched, each file's line counts, each command. */
export function digestDetails(digest: ToolDigest): TranscriptSpan[][] {
  if (digest.kind === "other") return [];
  if (digest.kind === "explore") {
    const byVerb = new Map<string, TranscriptSpan[][]>();
    for (const tool of digest.tools) {
      const label = toolLabel(tool);
      const key = label[0]!.text.split(" ")[0]!;
      byVerb.set(key, [...(byVerb.get(key) ?? []), label]);
    }
    return [...byVerb.values()].map(joinWithSeparator);
  }
  const files = fileChanges(digest.tools).map((change): TranscriptSpan[] => {
    const totals = changeTotals([change]);
    return [pathSpan(change.path), ...(totals ? [detail(` ${totals}`)] : [])];
  });
  const runs = digest.tools.filter(tool => classifyTool(tool.name) === "run").map(toolLabel);
  // A lone command is already named on the summary line.
  if (files.length === 0 && runs.length === 1) return [];
  return [...(files.length > 0 ? [joinWithSeparator(files)] : []), ...runs];
}

const FAILURE_TAIL_LINES = 3;

/** What to show under a failed tool: a command's last lines, otherwise the error's first line. */
export function failureLines(tool: ToolCall): string[] {
  if (isScriptToolName(tool.name)) {
    return formatScriptFailureLines(tool);
  }
  const output = typeof tool.output === "string" ? tool.output : "";
  const source = output.trim() ? output : tool.error ?? "";
  const lines = source.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim());
  return classifyTool(tool.name) === "run" ? lines.slice(-FAILURE_TAIL_LINES) : lines.slice(0, 1);
}
