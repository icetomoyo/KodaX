/**
 * Dedicated display helpers for `script_exec`, `script_wait`, and `script_read`
 * in the TUI transcript and live activity bar (FEATURE_330 Phase 2).
 *
 * Pure functions over `ToolCall`: collapsed rows render a concise one-line
 * digest matching `Explored` / `Edited` / `Ran`, while expanded rows show
 * structured call breakdown, JS code (collapsed by default), and return output.
 */
import { ToolCallStatus, type ToolCall } from "../types.js";
import { readToolInputField, stripRolePrefix } from "./tool-display.js";
import type { TranscriptSpan } from "./transcript-spans.js";

const SCRIPT_TOOL_NAMES = new Set(["script_exec", "script_wait", "script_read"]);
const CODE_EXPANDED_MAX_LINES = 24;
const OUTPUT_EXPANDED_MAX_LINES = 12;
const CALL_INPUT_MAX_CHARS = 100;
const CALL_PREVIEW_MAX_CHARS = 120;

export interface ScriptCallDisplayEntry {
  readonly id: number;
  readonly name: string;
  readonly chars?: number;
  readonly isError?: boolean;
  readonly content?: string;
  readonly input?: unknown;
  readonly preview?: string;
}

export interface ScriptCellDisplay {
  readonly status?: string;
  readonly calls: readonly ScriptCallDisplayEntry[];
  readonly hadToolErrors: boolean;
  readonly error?: string;
  readonly value?: unknown;
  readonly hasValue: boolean;
  readonly outputs: readonly string[];
  readonly settledCallsNote?: string;
  readonly pendingCalls: readonly { readonly id: number; readonly name: string }[];
  readonly cellId?: string;
}

export interface ScriptExpandedSections {
  readonly calls: readonly string[];
  readonly code?: readonly string[];
  readonly output?: readonly string[];
}

export function scriptToolBaseName(name: string): string {
  return stripRolePrefix(name).trim().toLowerCase();
}

export function isScriptToolName(name: string): boolean {
  return SCRIPT_TOOL_NAMES.has(scriptToolBaseName(name));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unescapeJsonStringFragment(fragment: string): string {
  return fragment
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** Extract JS code from structured input or a JSON/preview string. */
export function extractScriptCode(tool: Pick<ToolCall, "input" | "inputText" | "preview">): string | undefined {
  if (typeof tool.input?.code === "string" && tool.input.code.trim().length > 0) {
    return tool.input.code;
  }
  const raw = tool.inputText ?? (typeof tool.input?.preview === "string" ? tool.input.preview : tool.preview);
  if (!raw) return undefined;
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (typeof parsed?.code === "string" && parsed.code.trim().length > 0) {
      return parsed.code;
    }
  } catch {
    // Truncated JSON preview: extract the string prefix of `"code": "..."`.
    const match = /"code"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
    if (match?.[1]) {
      const unescaped = unescapeJsonStringFragment(match[1]);
      if (unescaped.trim().length > 0) return unescaped;
    }
  }
  return undefined;
}

/** Best-effort unique leaf tool names referenced in cell source (`tools.read(`, `tools["edit"](`). */
export function extractCalledToolNamesFromCode(code: string, maxNames = 4): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const pattern = /\btools(?:\.([A-Za-z_$][\w$]*)|\[["']([^"']+)["']\])\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const name = (match[1] ?? match[2] ?? "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= maxNames) break;
  }
  return names;
}

/** Format a clean single-line error message from `ScriptCellResult.error`. */
export function formatScriptErrorLine(rawError: string | undefined): string | undefined {
  if (!rawError) return undefined;
  const trimmed = rawError.trim();
  if (!trimmed) return undefined;
  const firstLine = trimmed.split(/\r?\n/, 1)[0]!.trim();
  const prefix = firstLine.startsWith("Error: ") ? firstLine.slice("Error: ".length) : firstLine;
  if (prefix.startsWith("{")) {
    try {
      const parsed = asRecord(JSON.parse(prefix));
      const errName = typeof parsed?.name === "string" ? parsed.name.trim() : "";
      const errMsg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
      if (errName && errMsg) return `${errName}: ${errMsg}`;
      if (errMsg) return errMsg;
      if (errName) return errName;
    } catch {
      // Fall through to raw first line.
    }
  }
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine;
}

export function parseScriptCellOutput(output: string | undefined): ScriptCellDisplay | undefined {
  if (!output) return undefined;
  const trimmed = output.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const record = asRecord(JSON.parse(trimmed));
    if (!record) return undefined;
    const hasScriptShape = typeof record.status === "string"
      || Array.isArray(record.calls)
      || typeof record.cellId === "string";
    if (!hasScriptShape) return undefined;

    const calls: ScriptCallDisplayEntry[] = [];
    if (Array.isArray(record.calls)) {
      for (const raw of record.calls) {
        const entry = asRecord(raw);
        if (!entry || typeof entry.name !== "string") continue;
        calls.push({
          id: typeof entry.id === "number" ? entry.id : calls.length + 1,
          name: entry.name,
          ...(typeof entry.chars === "number" ? { chars: entry.chars } : {}),
          ...(entry.isError === true ? { isError: true } : {}),
          ...(typeof entry.content === "string" ? { content: entry.content } : {}),
          ...(entry.input !== undefined ? { input: entry.input } : {}),
          ...(typeof entry.preview === "string" ? { preview: entry.preview } : {}),
        });
      }
    }

    const pendingCalls: { id: number; name: string }[] = [];
    if (Array.isArray(record.pendingCalls)) {
      for (const raw of record.pendingCalls) {
        const entry = asRecord(raw);
        if (!entry || typeof entry.name !== "string") continue;
        pendingCalls.push({
          id: typeof entry.id === "number" ? entry.id : pendingCalls.length + 1,
          name: entry.name,
        });
      }
    }

    const outputs = Array.isArray(record.outputs)
      ? record.outputs.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];

    return {
      ...(typeof record.status === "string" ? { status: record.status } : {}),
      calls,
      hadToolErrors: record.hadToolErrors === true || calls.some((c) => c.isError === true),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
      hasValue: Object.prototype.hasOwnProperty.call(record, "value") && record.value !== undefined,
      ...(Object.prototype.hasOwnProperty.call(record, "value") ? { value: record.value } : {}),
      outputs,
      ...(typeof record.settledCallsNote === "string" ? { settledCallsNote: record.settledCallsNote } : {}),
      pendingCalls,
      ...(typeof record.cellId === "string" ? { cellId: record.cellId } : {}),
    };
  } catch {
    return undefined;
  }
}

export function summarizeScriptCallCounts(
  calls: readonly { readonly name: string }[],
  maxDistinct = 4,
): string {
  const counts = new Map<string, number>();
  for (const call of calls) {
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  const entries = [...counts.entries()];
  const shown = entries.slice(0, maxDistinct).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const extra = entries.length - shown.length;
  if (extra > 0) shown.push(`+${extra} more`);
  return shown.join(", ");
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function verb(text: string): TranscriptSpan {
  return { text, style: { color: "text", bold: true } };
}

function detail(text: string): TranscriptSpan {
  return { text, style: { color: "dim" } };
}

function errorSpan(text: string): TranscriptSpan {
  return { text, style: { color: "error" } };
}

function formatDurationMs(startTime: number, endTime?: number): string | undefined {
  if (!startTime || !endTime || endTime < startTime) return undefined;
  const ms = endTime - startTime;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatStatusWord(status: string | undefined): string {
  if (status === "timed_out") return "timed out";
  return status ?? "completed";
}

function readCallId(tool: Pick<ToolCall, "input" | "inputText" | "preview">): string | undefined {
  const direct = tool.input?.call_id;
  if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const raw = tool.inputText ?? (typeof tool.input?.preview === "string" ? tool.input.preview : tool.preview);
  if (!raw) return undefined;
  const fromField = readToolInputField(raw, "call_id");
  if (fromField) return fromField;
  const numMatch = /"call_id"\s*:\s*(\d+)/.exec(raw);
  return numMatch?.[1];
}

/** One-line collapsed card summary matching `Explored` / `Edited` / `Ran`. */
export function formatScriptDigestSummary(tool: ToolCall): TranscriptSpan[] {
  const base = scriptToolBaseName(tool.name);
  const duration = formatDurationMs(tool.startTime, tool.endTime);
  const durationTail = duration ? ` · ${duration}` : "";

  if (base === "script_read") {
    const callId = readCallId(tool);
    return [verb("Script"), detail(callId ? ` read receipt #${callId}` : " read receipt")];
  }

  const parsed = typeof tool.output === "string" ? parseScriptCellOutput(tool.output) : undefined;

  if (base === "script_wait") {
    if (parsed) {
      const statusText = formatStatusWord(parsed.status);
      const countText = parsed.calls.length > 0 ? ` (${plural(parsed.calls.length, "call", "calls")})` : "";
      return [verb("Script"), detail(` wait · ${statusText}${countText}${durationTail}`)];
    }
    return [verb("Script"), detail(` wait${durationTail}`)];
  }

  // `script_exec`
  if (parsed) {
    const totalCalls = parsed.calls.length;
    const breakdown = totalCalls > 0 ? summarizeScriptCallCounts(parsed.calls) : "";
    const callPhrase = totalCalls > 0
      ? `${plural(totalCalls, "call", "calls")} (${breakdown})`
      : "";
    const errorCount = parsed.calls.filter((c) => c.isError).length;
    const cellFailed = parsed.status !== undefined
      && parsed.status !== "completed"
      && parsed.status !== "running"
      && parsed.status !== "cancelling";

    if (cellFailed) {
      const statusWord = formatStatusWord(parsed.status);
      const afterPhrase = callPhrase ? ` after ${callPhrase}` : "";
      return [verb("Script"), errorSpan(` ${statusWord}`), detail(`${afterPhrase}${durationTail}`)];
    }
    if (parsed.status === "running" || parsed.status === "cancelling") {
      const statusPart = callPhrase ? ` ${parsed.status} · ${callPhrase}` : ` ${parsed.status}`;
      return [verb("Script"), detail(`${statusPart}${durationTail}`)];
    }
    const baseSummary = callPhrase ? ` ${callPhrase}` : " completed";
    if (errorCount > 0) {
      return [
        verb("Script"),
        detail(baseSummary),
        errorSpan(` · ${plural(errorCount, "error", "errors")}`),
        ...(durationTail ? [detail(durationTail)] : []),
      ];
    }
    return [verb("Script"), detail(`${baseSummary}${durationTail}`)];
  }

  // Executing or unparseable output: summarize from JS code if available.
  const code = extractScriptCode(tool);
  const called = code ? extractCalledToolNamesFromCode(code) : [];
  const lineCount = code ? code.split(/\r?\n/).length : 0;
  if (tool.status === ToolCallStatus.Executing) {
    if (called.length > 0) return [verb("Script"), detail(` running (${called.join(", ")})`)];
    if (lineCount > 0) return [verb("Script"), detail(` running (${plural(lineCount, "line", "lines")})`)];
    return [verb("Script"), detail(" running")];
  }
  if (tool.status === ToolCallStatus.Error) {
    return [verb("Script"), errorSpan(" failed"), ...(durationTail ? [detail(durationTail)] : [])];
  }
  if (tool.status === ToolCallStatus.Cancelled) {
    return [verb("Script"), detail(` cancelled${durationTail}`)];
  }
  if (called.length > 0) return [verb("Script"), detail(` ${called.join(", ")}${durationTail}`)];
  return [verb("Script"), detail(` completed${durationTail}`)];
}

/** Concise failure lines shown under a failed `script_exec` / `script_wait` card. */
export function formatScriptFailureLines(tool: ToolCall): string[] {
  const parsed = typeof tool.output === "string" ? parseScriptCellOutput(tool.output) : undefined;
  const lines: string[] = [];
  if (parsed) {
    const cleanErr = formatScriptErrorLine(parsed.error);
    if (cleanErr) lines.push(cleanErr);
    if (lines.length === 0) {
      const firstFailedCall = parsed.calls.find((call) => call.isError);
      if (firstFailedCall) {
        const msg = firstFailedCall.content?.split(/\r?\n/, 1)[0]?.trim() ?? "failed";
        lines.push(`#${firstFailedCall.id} ${firstFailedCall.name}: ${msg.length > 180 ? `${msg.slice(0, 177)}...` : msg}`);
      }
    }
    if (parsed.settledCallsNote) {
      lines.push(parsed.settledCallsNote);
    }
  }
  if (lines.length > 0) return lines;
  const fallback = (tool.error ?? (typeof tool.output === "string" ? tool.output : ""))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return fallback ? [fallback.length > 220 ? `${fallback.slice(0, 217)}...` : fallback] : [];
}

function truncateLine(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 3)}...` : oneLine;
}

function formatCallEntryLine(call: ScriptCallDisplayEntry): string {
  if (call.isError) {
    const reason = call.content ? truncateLine(call.content, CALL_PREVIEW_MAX_CHARS) : "error";
    return `#${call.id} ${call.name} [error]: ${reason}`;
  }
  const size = call.chars !== undefined ? ` (${call.chars.toLocaleString("en-US")} chars)` : "";
  const inputPart = call.input !== undefined
    ? ` ${truncateLine(typeof call.input === "string" ? call.input : JSON.stringify(call.input), CALL_INPUT_MAX_CHARS)}`
    : "";
  const previewPart = call.preview ? ` → ${truncateLine(call.preview, CALL_PREVIEW_MAX_CHARS)}` : "";
  return `#${call.id} ${call.name}${inputPart}${size}${previewPart}`;
}

/** Structured expanded sections for `script_exec` / `script_wait`: calls, JS code, and return output. */
export function formatScriptExpandedSections(
  tool: ToolCall,
  showAllContent: boolean,
): ScriptExpandedSections {
  const parsed = typeof tool.output === "string" ? parseScriptCellOutput(tool.output) : undefined;
  const calls = parsed ? parsed.calls.map(formatCallEntryLine) : [];

  let codeLines: string[] | undefined;
  const rawCode = extractScriptCode(tool);
  if (rawCode) {
    const allLines = rawCode.replace(/\r\n/g, "\n").trimEnd().split("\n");
    const hidden = showAllContent ? 0 : Math.max(0, allLines.length - CODE_EXPANDED_MAX_LINES);
    const shown = hidden > 0 ? allLines.slice(0, CODE_EXPANDED_MAX_LINES) : allLines;
    codeLines = hidden > 0 ? [...shown, `... (${hidden} more lines)`] : shown;
  }

  let outputLines: string[] | undefined;
  if (parsed && (parsed.outputs.length > 0 || parsed.hasValue)) {
    const blocks: string[] = [];
    for (const chunk of parsed.outputs) {
      blocks.push(...chunk.replace(/\r\n/g, "\n").trimEnd().split("\n"));
    }
    if (parsed.hasValue) {
      const formatted = typeof parsed.value === "string"
        ? parsed.value
        : JSON.stringify(parsed.value, null, 2) ?? String(parsed.value);
      blocks.push(...formatted.replace(/\r\n/g, "\n").trimEnd().split("\n"));
    }
    if (blocks.length > 0) {
      const hidden = showAllContent ? 0 : Math.max(0, blocks.length - OUTPUT_EXPANDED_MAX_LINES);
      const shown = hidden > 0 ? blocks.slice(0, OUTPUT_EXPANDED_MAX_LINES) : blocks;
      outputLines = hidden > 0 ? [...shown, `... (${hidden} more lines)`] : shown;
    }
  }

  return {
    calls,
    ...(codeLines ? { code: codeLines } : {}),
    ...(outputLines ? { output: outputLines } : {}),
  };
}

/** Live activity label while a script tool is running. */
export function formatScriptActivity(
  name: string,
  input: ToolCall["input"] | string | undefined,
): string {
  const base = scriptToolBaseName(name);
  if (base === "script_wait") return "Waiting for script";
  if (base === "script_read") return "Reading script receipt";
  const tool: Pick<ToolCall, "input" | "inputText"> = typeof input === "string"
    ? { inputText: input }
    : { input };
  const code = extractScriptCode(tool);
  const called = code ? extractCalledToolNamesFromCode(code, 3) : [];
  return called.length > 0 ? `Running script (${called.join(", ")})` : "Running script";
}

/** Concise inline detail parts for `summarizeToolDetails` / `formatToolSummary`. */
export function summarizeScriptToolInput(
  name: string,
  input: ToolCall["input"] | string | undefined,
): string[] {
  const base = scriptToolBaseName(name);
  if (base === "script_read") {
    const callId = readCallId(typeof input === "string" ? { inputText: input } : { input });
    return callId ? [`receipt #${callId}`] : ["receipt"];
  }
  if (base === "script_wait") {
    const cancel = readToolInputField(input, "cancel");
    return cancel === "true" ? ["cancel"] : [];
  }
  const tool: Pick<ToolCall, "input" | "inputText"> = typeof input === "string"
    ? { inputText: input }
    : { input };
  const code = extractScriptCode(tool);
  if (!code) return [];
  const called = extractCalledToolNamesFromCode(code, 3);
  if (called.length > 0) return [called.join(", ")];
  const lineCount = code.split(/\r?\n/).length;
  return [plural(lineCount, "line", "lines")];
}
