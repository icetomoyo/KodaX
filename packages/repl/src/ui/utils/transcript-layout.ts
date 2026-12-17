import { ToolCallStatus, type HistoryItem, type Theme, type ToolCall } from "../types.js";
import type { IterationRecord } from "../contexts/StreamingContext.js";
import {
  buildDiffRows,
  buildWriteRows,
  type BuildDiffRowsOptions,
  type DiffRowKind,
  type DiffRowsResult,
} from "./diff-rows.js";
import { calculateVisualLayout } from "./textUtils.js";
import {
  formatCollapsedToolInlineText,
  formatToolResultExplanation,
  formatLiveToolLabel,
  readWriteContent,
  resolveToolExplanationTone,
} from "./tool-display.js";
import {
  formatScriptExpandedSections,
  isScriptToolName,
  scriptToolBaseName,
} from "./script-display.js";
import {
  classifyTool,
  digestDetails,
  digestSummary,
  failureLines,
  groupToolDigests,
  toolLabel,
  transcriptPathRoot,
  type ToolDigest,
} from "./tool-digest.js";
import { truncateUserMessageForDisplay } from "./user-message-display.js";
import { stripOuterBlankLines } from "./strip-outer-blank-lines.js";
import { stripAnsi } from "./strip-ansi.js";
import { estimateOutputTokens } from "../../common/streaming-token-estimate.js";
import { formatTokenCount } from "../../common/token-format.js";
import {
  joinSpans,
  rowDecorationSignature,
  sliceSpans,
  type TranscriptColorToken,
  type TranscriptSpan,
  type TranscriptSpanStyle,
} from "./transcript-spans.js";
import { renderMarkdown, type MarkdownLineMeta } from "./transcript-markdown.js";
import { DIFF_PREVIEW_ROWS } from "../themes/layout.js";

/**
 * FEATURE_141 (v0.7.37) wired a colored `<DiffHunk>` component, but the live
 * transcript renders through the flat `TranscriptRow[]` model (FEATURE_172/214
 * windowing), not the React component tree — so that path was never reached and
 * file edits showed no diff. The dead DiffHunk/parse-unified-diff components
 * were removed; edit diffs now flow through `buildDiffRows` (diff-rows.ts):
 * line-number gutter, add/remove background bars, and changed-lines-first
 * folding, rendered as colored rows when an Edited digest is expanded.
 */

function colorForDiffRow(kind: DiffRowKind): TranscriptColorToken {
  switch (kind) {
    case "add":
      return "success";
    case "remove":
      return "error";
    case "context":
      // Context rows carry no background bar, so their foreground must stay
      // legible on its own. "dim" gets double-dimmed (#666666 plus the
      // renderer's dimColor flag) and becomes unreadable; the muted prose
      // gray keeps hierarchy while staying readable.
      return "thinking";
    default:
      return "dim"; // notes (banner / LSP dump): intentionally quiet
  }
}

function bgForDiffRow(kind: DiffRowKind): TranscriptRow["bg"] {
  if (kind === "add") return "diffAdd";
  if (kind === "remove") return "diffRemove";
  return undefined;
}

const NEW_FILE_RESULT = /^File created:/m;

/**
 * A write that creates a file reports only "File created: … (N lines
 * written)", so its rows come from the written content instead of a diff.
 */
function diffRowsForTool(tool: ToolCall, output: string, options: BuildDiffRowsOptions): DiffRowsResult | null {
  const parsed = buildDiffRows(output, options);
  if (parsed || !NEW_FILE_RESULT.test(output)) return parsed;
  const content = readWriteContent(tool);
  return content === undefined ? null : buildWriteRows(content, options);
}

/**
 * Emit colored diff rows for a mutation tool result. Returns true if any diff
 * row was emitted (so the caller can skip the generic dim-output branch and
 * avoid double-rendering).
 */
function pushDiffRows(
  rows: TranscriptRow[],
  keyPrefix: string,
  tool: ToolCall,
  output: string,
  viewportWidth: number,
  showAllContent: boolean,
): boolean {
  const result = diffRowsForTool(tool, output, {
    maxRows: DIFF_PREVIEW_ROWS,
    showAll: showAllContent,
  });
  // No added/removed lines to show (a no-change write, or a new file whose
  // content was not recorded): skip, so no orphaned stat line appears.
  if (!result) return false;

  result.rows.forEach((row, index) => {
    pushWrappedRows(
      rows,
      `${keyPrefix}-diff-${index}`,
      row.text,
      getBodyWidth(viewportWidth, 4),
      {
        color: colorForDiffRow(row.kind),
        bg: bgForDiffRow(row.kind),
        indent: 4,
      },
    );
  });
  if (result.hiddenRowCount > 0) {
    pushWrappedRows(
      rows,
      `${keyPrefix}-diff-more`,
      `... (${result.hiddenRowCount} more lines, Ctrl+O then Ctrl+E to expand)`,
      getBodyWidth(viewportWidth, 4),
      { color: "dim", indent: 4 },
    );
  }
  return true;
}

export type { TranscriptColorToken, TranscriptSpan, TranscriptSpanStyle };

export interface TranscriptRow {
  key: string;
  text: string;
  itemId?: string;
  /** Original items represented by a tool summary or its detail rows. */
  itemIds?: readonly string[];
  /** UTF-16 position in this item's plain text; present only for original body rows. */
  contentOffset?: number;
  color?: TranscriptColorToken;
  /**
   * How each piece of `text` looks; joined, the spans are `text`. Without
   * spans the whole row takes `color`, `bold` and `italic`.
   */
  spans?: readonly TranscriptSpan[];
  /**
   * A full-width background: diff rows, code cards, and the band behind a user message.
   * Resolved to theme colors by the row renderer.
   */
  bg?: "diffAdd" | "diffRemove" | "band" | "userBand" | "code";
  /** Drawn in the indent before the text, such as the `❯` of a user message; not part of `text`. */
  marker?: TranscriptSpan;
  /** Dim note at the right edge, such as a time; not part of `text`. */
  aside?: string;
  indent?: number;
  bold?: boolean;
  italic?: boolean;
  spinner?: boolean;
  /** The answer is still being written and this is its last line. */
  cursor?: boolean;
}

export interface TranscriptSection {
  key: string;
  /** Original item identities retained when adjacent tools share a section. */
  itemIds?: readonly string[];
  rows: TranscriptRow[];
}

export interface TranscriptBuildOptions {
  items: HistoryItem[];
  managedLiveEvents?: readonly HistoryItem[];
  viewportWidth: number;
  isLoading?: boolean;
  maxLines?: number;
  isThinking?: boolean;
  thinkingCharCount?: number;
  thinkingContent?: string;
  streamingResponse?: string;
  currentTool?: string;
  activeToolCalls?: ToolCall[];
  toolInputCharCount?: number;
  toolInputContent?: string;
  iterationHistory?: IterationRecord[];
  currentIteration?: number;
  isCompacting?: boolean;
  managedAgentMode?: string;
  managedPhase?: "starting" | "routing" | "preflight" | "round" | "worker" | "upgrade" | "verifying" | "completed";
  managedHarnessProfile?: string;
  managedWorkerTitle?: string;
  managedRound?: number;
  managedMaxRounds?: number;
  managedGlobalWorkBudget?: number;
  managedBudgetUsage?: number;
  managedBudgetApprovalRequired?: boolean;
  lastLiveActivityLabel?: string;
  liveStatusLines?: readonly string[];
  /**
   * FEATURE_149 (v0.7.38) — when a todo item is `in_progress` and carries
   * an `activeForm` string, the spinner status line uses it as the leader
   * verb (e.g. "Running failing tests..."). Mirrors Claude Code's
   * `Spinner.tsx:169` `currentTodo?.activeForm` lookup. When undefined,
   * falls back to the legacy `currentTool` / `isThinking` cascade.
   */
  currentTodoActiveForm?: string;
  showFullThinking?: boolean;
  showDetailedTools?: boolean;
  showAllContent?: boolean;
  showLiveProgressRows?: boolean;
  expandedItemKeys?: ReadonlySet<string>;
}

export interface TranscriptRenderModel {
  staticSections: TranscriptSection[];
  sections: TranscriptSection[];
  rows: TranscriptRow[];
  previewSections: TranscriptSection[];
  previewRows: TranscriptRow[];
}

export interface TranscriptRenderModelOptions extends TranscriptBuildOptions {
  windowed?: boolean;
}

const THINKING_PREVIEW_MAX_CHARS = 400;
const THINKING_PREVIEW_TRUNCATION_HINT =
  "... (thinking truncated; press Ctrl+O to inspect full reasoning)";

/**
 * FEATURE_060 Track 3 (v0.7.30): hard char cap per thinking block, applied
 * even when `showFullThinking`/`showAllContent` is on. Protects against
 * pathological reasoning traces (LLM stuck in a tight loop, runaway
 * verbose-mode output, malformed protocol leaking into the transcript)
 * driving the layout pass to materialize tens of MB of wrapped rows. The
 * cap is set well above any realistic single-block reasoning length so
 * normal show-all UX is unaffected; the truncation hint mirrors the
 * preview-mode hint and points at the same `Ctrl+O` inspection affordance.
 */
export const THINKING_SHOW_ALL_HARD_CHAR_CAP = 200_000;
const THINKING_SHOW_ALL_TRUNCATION_HINT =
  "... (thinking show-all truncated at 200K chars; full content available via session artifacts)";

/**
 * FEATURE_060 Track 3: hard-cap on the per-item line budget used by
 * `buildThinkingPreview` and downstream layout. Replaces the previous
 * `Number.POSITIVE_INFINITY` value passed in show-all transcript mode.
 * 100_000 lines at ~100 chars/line ≈ 10 MB of materialized rows — orders
 * of magnitude beyond any realistic interactive session, while preventing
 * unbounded growth on degenerate inputs.
 */
export const TRANSCRIPT_HARD_LINE_CAP = 100_000;

const THINKING_MARKER: TranscriptSpan = { text: "› ", style: { color: "faint" } };

/** `2.1s`, or `1m 5s` from a minute up. */
function formatThinkingDuration(ms: number): string {
  if (ms < 60_000) return `${(Math.max(ms, 0) / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** `Thinking` while it runs, then `Thought for 2.1s`, or `Thought` when history kept no time. */
function thinkingSummary(item: Extract<HistoryItem, { type: "thinking" }>): TranscriptSpan[] {
  const verb = (text: string): TranscriptSpan => ({ text, style: { color: "text", bold: true } });
  if (item.isStreaming) return [verb("Thinking")];
  if (item.endedAt === undefined) return [verb("Thought")];
  return [verb("Thought"), { text: ` for ${formatThinkingDuration(item.endedAt - item.timestamp)}`, style: { color: "dim" } }];
}

function normalizeManagedLiveActivityLabel(label: string | undefined, workerTitle?: string): string | undefined {
  if (!label || !workerTitle) {
    return label;
  }
  const escapedWorkerTitle = workerTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return label
    .replace(new RegExp(`^\\[Tools\\]\\s+\\[${escapedWorkerTitle}\\]\\s+`, "i"), "[Tools] ")
    .replace(new RegExp(`^\\[Thinking\\]\\s+\\[${escapedWorkerTitle}\\]\\s*`, "i"), "[Thinking] ")
    .replace(new RegExp(`^\\[${escapedWorkerTitle}\\]\\s+thinking\\b`, "i"), "[Thinking]")
    .trim();
}

// Bright bold `❯ ` on the lead row and a dim vertical rail on wrapped rows so user queries
// scan immediately without colliding with the blue `focus` selection marker.
const USER_MARKER: TranscriptSpan = { text: "❯ ", style: { color: "hi", bold: true } };
const USER_CONTINUATION_MARKER: TranscriptSpan = { text: "▎ ", style: { color: "dim" } };

/** `13:42`: the time beside a message. */
function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The columns an aside takes from the text beside it, with a gap of two. */
function asideWidth(aside: string): number {
  return aside.length + 2;
}

function getToolStatusIcon(status: ToolCallStatus): string {
  switch (status) {
    case ToolCallStatus.Scheduled:
      return "\u25CB";
    case ToolCallStatus.Validating:
      return "\u25D0";
    case ToolCallStatus.AwaitingApproval:
      return "\u23F8";
    case ToolCallStatus.Executing:
      return "\u25CF";
    case ToolCallStatus.Success:
      return "\u2713";
    case ToolCallStatus.Error:
      return "\u2717";
    case ToolCallStatus.Cancelled:
      return "\u2298";
    default:
      return "[tool]";
  }
}

function getToolStatusColor(status: ToolCallStatus): TranscriptColorToken {
  switch (status) {
    case ToolCallStatus.Scheduled:
    case ToolCallStatus.Validating:
      return "dim";
    case ToolCallStatus.AwaitingApproval:
      return "focus";
    case ToolCallStatus.Executing:
      return "text";
    case ToolCallStatus.Success:
      return "success";
    case ToolCallStatus.Error:
      return "error";
    case ToolCallStatus.Cancelled:
      return "dim";
    default:
      return "text";
  }
}

function wrapText(text: string, width: number): string[] {
  const normalizedWidth = Math.max(1, width);
  const logicalLines = text.split("\n");
  const layout = calculateVisualLayout(
    logicalLines.length > 0 ? logicalLines : [""],
    normalizedWidth,
    0,
    0
  );

  return layout.visualLines.length > 0 ? layout.visualLines : [""];
}

export function buildThinkingPreview(
  text: string,
  maxLines: number,
  showFullThinking: boolean,
  showAllContent = false,
): string {
  if (showFullThinking || showAllContent) {
    // FEATURE_060 Track 3: even in show-all mode, cap individual thinking
    // blocks at THINKING_SHOW_ALL_HARD_CHAR_CAP. Pathological inputs (LLM
    // loop / runaway verbose / malformed protocol leak) would otherwise
    // materialize unbounded wrapped-row arrays into the layout pass.
    if (text.length > THINKING_SHOW_ALL_HARD_CHAR_CAP) {
      return `${text.slice(0, THINKING_SHOW_ALL_HARD_CHAR_CAP)}\n\n${THINKING_SHOW_ALL_TRUNCATION_HINT}`;
    }
    return text;
  }

  const logicalLines = text.split(/\r?\n/);
  const truncatedByLines = logicalLines.length > maxLines;
  const lineLimitedText = truncatedByLines
    ? logicalLines.slice(0, maxLines).join("\n")
    : text;
  const truncatedByChars = lineLimitedText.length > THINKING_PREVIEW_MAX_CHARS;
  const previewBody = truncatedByChars
    ? lineLimitedText.slice(0, THINKING_PREVIEW_MAX_CHARS)
    : lineLimitedText;

  if (!truncatedByLines && !truncatedByChars) {
    return text;
  }

  return `${previewBody}\n\n${THINKING_PREVIEW_TRUNCATION_HINT}`;
}

function findActiveRoundStartIndex(items: HistoryItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === "user" && items[i]?.isSessionUiOnly !== true) {
      return i;
    }
  }

  return 0;
}

const CODE_GUTTER_MARKER: TranscriptSpan = { text: "│ ", style: { color: "faint" } };
const CODE_LANG_GUTTER_MARKER: TranscriptSpan = { text: "┌ ", style: { color: "faint" } };
const QUOTE_GUTTER_MARKER: TranscriptSpan = { text: "▎ ", style: { color: "dim" } };
const H2_GUTTER_MARKER: TranscriptSpan = { text: "▌ ", style: { color: "dim" } };

interface VisualLineEntry {
  readonly text: string;
  readonly logicalRow: number;
  readonly subIndex: number;
  readonly hangIndent: number;
}

function buildVisualLineEntries(
  logicalLines: readonly string[],
  width: number,
  lineMeta?: readonly MarkdownLineMeta[],
): VisualLineEntry[] {
  const safeWidth = Math.max(1, width);
  const hasHanging = lineMeta?.some(meta => (meta.hangWidth ?? 0) > 0) ?? false;
  if (!hasHanging) {
    const layout = calculateVisualLayout([...logicalLines], safeWidth, 0, 0);
    let lastLogical = -1;
    let subIndex = 0;
    return layout.visualLines.map((line, index) => {
      const logicalRow = layout.visualToLogicalMap[index]?.[0] ?? 0;
      subIndex = logicalRow === lastLogical ? subIndex + 1 : 0;
      lastLogical = logicalRow;
      return { text: line, logicalRow, subIndex, hangIndent: 0 };
    });
  }

  const entries: VisualLineEntry[] = [];
  for (let logicalRow = 0; logicalRow < logicalLines.length; logicalRow += 1) {
    const logicalLine = logicalLines[logicalRow] ?? "";
    const rawHang = lineMeta?.[logicalRow]?.hangWidth ?? 0;
    const effectiveHang = rawHang > 0 ? Math.min(rawHang, Math.max(0, safeWidth - 12)) : 0;
    const firstPass = calculateVisualLayout([logicalLine], safeWidth, 0, 0).visualLines;
    if (effectiveHang <= 0 || firstPass.length <= 1) {
      firstPass.forEach((text, subIndex) => entries.push({ text, logicalRow, subIndex, hangIndent: 0 }));
      continue;
    }
    const firstLine = firstPass[0] ?? "";
    entries.push({ text: firstLine, logicalRow, subIndex: 0, hangIndent: 0 });
    const rest = logicalLine.slice(firstLine.length);
    const contLines = calculateVisualLayout([rest], Math.max(12, safeWidth - effectiveHang), 0, 0).visualLines;
    contLines.forEach((text, idx) => entries.push({
      text,
      logicalRow,
      subIndex: idx + 1,
      hangIndent: effectiveHang,
    }));
  }
  return entries;
}

function markdownLineExtras(
  meta: MarkdownLineMeta | undefined,
  subIndex: number,
  hangIndent: number,
  baseIndent: number | undefined,
): Partial<TranscriptRow> {
  const extras: Partial<TranscriptRow> = {};
  if (hangIndent > 0) {
    extras.indent = (baseIndent ?? 0) + hangIndent;
  }
  if (!meta) return extras;
  if (meta.kind === "code") {
    extras.bg = "code";
    extras.marker = CODE_GUTTER_MARKER;
  } else if (meta.kind === "code-lang") {
    extras.bg = "code";
    extras.marker = CODE_LANG_GUTTER_MARKER;
  } else if (meta.kind === "quote") {
    extras.color = "dim";
    extras.marker = QUOTE_GUTTER_MARKER;
  } else if (meta.kind === "heading" && meta.headingLevel === 2 && subIndex === 0) {
    extras.marker = H2_GUTTER_MARKER;
  }
  return extras;
}

/** An answer's display text; spans only when markdown styled some of it, so plain answers stay plain rows. */
function markdownBody(source: string, maxTableWidth?: number): {
  text: string;
  style: { spans?: readonly TranscriptSpan[] };
  lineSources: readonly number[];
  lineMeta: readonly MarkdownLineMeta[];
} {
  const { spans, lineSources, lineMeta } = renderMarkdown(
    stripAnsi(source),
    maxTableWidth !== undefined ? { maxTableWidth } : undefined,
  );
  const text = joinSpans(spans);
  return { text, style: spans.some(span => span.style) ? { spans } : {}, lineSources, lineMeta };
}

function pushWrappedRows(
  rows: TranscriptRow[],
  keyPrefix: string,
  text: string,
  width: number,
  style: Omit<TranscriptRow, "key" | "text"> & { continuationMarker?: TranscriptSpan },
  /** Where each logical line starts in the source, when the text was rendered from it. */
  lineSources?: readonly number[],
  /** Semantic per-logical-line metadata from `renderMarkdown`. */
  lineMeta?: readonly MarkdownLineMeta[],
): void {
  const { spans, marker, continuationMarker, aside, ...rowStyle } = style;
  // Spans carry their own plain text; a caller's ANSI never reaches them.
  const plainText = spans ? joinSpans(spans) : stripAnsi(text);
  const firstRowExtras = { ...(marker ? { marker } : {}), ...(aside ? { aside } : {}) };

  if (style.contentOffset === undefined && !spans && !lineMeta) {
    const lines = wrapText(plainText, width);
    if (lines.length === 0) {
      rows.push({ key: `${keyPrefix}-0`, text: "", ...rowStyle, ...firstRowExtras });
      return;
    }
    lines.forEach((line, index) => {
      rows.push({
        key: `${keyPrefix}-${index}`,
        text: line,
        ...rowStyle,
        ...(index === 0 ? firstRowExtras : continuationMarker ? { marker: continuationMarker } : {}),
      });
    });
    return;
  }

  const logicalLines = plainText.split('\n');
  const entries = buildVisualLineEntries(logicalLines, width, lineMeta);
  const lineStarts: number[] = [];
  let position = 0;
  for (const line of logicalLines) { lineStarts.push(position); position += line.length + 1; }
  if (entries.length === 0) {
    rows.push({ key: `${keyPrefix}-0`, text: "", ...rowStyle, ...firstRowExtras });
    return;
  }

  let lastLogicalRow = -1;
  let consumedCharacters = 0;
  entries.forEach((entry, index) => {
    if (entry.logicalRow !== lastLogicalRow) {
      lastLogicalRow = entry.logicalRow;
      consumedCharacters = 0;
    }
    const start = (lineStarts[entry.logicalRow] ?? 0) + consumedCharacters;
    const metaExtras = markdownLineExtras(
      lineMeta?.[entry.logicalRow],
      entry.subIndex,
      entry.hangIndent,
      rowStyle.indent,
    );
    rows.push({
      key: `${keyPrefix}-${index}`,
      text: entry.text,
      ...rowStyle,
      ...metaExtras,
      ...(index === 0 ? firstRowExtras : continuationMarker ? { marker: continuationMarker } : {}),
      ...(spans ? { spans: sliceSpans(spans, start, start + entry.text.length) } : {}),
      ...(style.contentOffset !== undefined ? { contentOffset: style.contentOffset
        + (lineSources ? (lineSources[entry.logicalRow] ?? 0) + consumedCharacters : start) } : {}),
    });
    consumedCharacters += entry.text.length;
  });
}

function pushBlankRow(rows: TranscriptRow[], key: string): void {
  rows.push({ key, text: " " });
}

function getBodyWidth(viewportWidth: number, indent = 0): number {
  return Math.max(20, viewportWidth - indent);
}

const DIGEST_MARKER: TranscriptSpan = { text: "◆ ", style: { color: "faint" } };
const RUNNING_MARKER: TranscriptSpan = { text: "● ", style: { color: "text" } };
const FAILED_MARKER: TranscriptSpan = { text: "✗ ", style: { color: "error", bold: true } };
/** Output lines an expanded command or tool shows before show-all. */
const DETAIL_OUTPUT_MAX_LINES = 8;

function digestMarker(tools: readonly ToolCall[]): TranscriptSpan {
  if (tools.some(tool => tool.status === ToolCallStatus.Error)) return FAILED_MARKER;
  if (tools.some(tool => tool.status === ToolCallStatus.Executing)) return RUNNING_MARKER;
  return DIGEST_MARKER;
}

function pushSpanRows(
  rows: TranscriptRow[],
  keyPrefix: string,
  spans: readonly TranscriptSpan[],
  width: number,
  style: Omit<TranscriptRow, "key" | "text" | "spans">,
): void {
  pushWrappedRows(rows, keyPrefix, joinSpans(spans), width, { ...style, spans });
}

function pushDimLines(rows: TranscriptRow[], keyPrefix: string, lines: readonly string[], viewportWidth: number): void {
  lines.forEach((line, index) => {
    pushWrappedRows(rows, `${keyPrefix}-${index}`, line, getBodyWidth(viewportWidth, 4), { color: "dim", indent: 4 });
  });
}

/** A tool's output when expanded: a command's last lines, another tool's first ones. */
function pushOutputPreview(
  rows: TranscriptRow[],
  keyPrefix: string,
  tool: ToolCall,
  viewportWidth: number,
  showAllContent: boolean,
): void {
  const lines = String(tool.output).trim().split(/\r?\n/);
  const hidden = showAllContent ? 0 : Math.max(0, lines.length - DETAIL_OUTPUT_MAX_LINES);
  const fromEnd = classifyTool(tool.name) === "run";
  const shown = hidden === 0 ? lines : fromEnd ? lines.slice(-DETAIL_OUTPUT_MAX_LINES) : lines.slice(0, DETAIL_OUTPUT_MAX_LINES);
  const more = hidden > 0 ? [`... (${hidden} ${fromEnd ? "earlier" : "more"} lines)`] : [];
  pushDimLines(rows, `${keyPrefix}-output`, fromEnd ? [...more, ...shown] : [...shown, ...more], viewportWidth);
}

/**
 * One digest: its summary line, what failed, and when expanded what each tool
 * touched — file line counts, diffs, command output.
 */
function buildDigestRows(
  rows: TranscriptRow[],
  keyPrefix: string,
  digest: ToolDigest,
  viewportWidth: number,
  expanded: boolean,
  showAllContent: boolean,
): void {
  const width = getBodyWidth(viewportWidth, 2);
  pushSpanRows(rows, `${keyPrefix}-summary`, digestSummary(digest), width, { indent: 2, marker: digestMarker(digest.tools) });
  for (const tool of digest.tools) {
    if (tool.status !== ToolCallStatus.Error) continue;
    if (digest.tools.length > 1) {
      const label = toolLabel(tool).map(span => ({ text: span.text, style: { ...span.style, color: "error" as const } }));
      pushSpanRows(rows, `${keyPrefix}-${tool.id}-failed`, label, width, { indent: 2 });
    }
    pushDimLines(rows, `${keyPrefix}-${tool.id}-failure`, failureLines(tool), viewportWidth);
  }
  const isAskUser = digest.kind === "other" && digest.tools[0]!.name.replace(/^\[[^\]]+\]\s+/, "").trim().toLowerCase() === "ask_user_question";
  const isScriptTool = digest.kind === "other" && isScriptToolName(digest.tools[0]!.name);
  if (digest.kind === "other" && !isAskUser && !isScriptTool && digest.tools[0]!.status !== ToolCallStatus.Error) {
    formatToolResultExplanation(digest.tools[0]!).forEach((line, index) => {
      pushWrappedRows(rows, `${keyPrefix}-explanation-${index}`, line, getBodyWidth(viewportWidth, 4), {
        color: resolveToolExplanationTone(line),
        indent: 4,
      });
    });
  }
  if (!expanded) return;
  digestDetails(digest).forEach((line, index) => {
    pushSpanRows(rows, `${keyPrefix}-detail-${index}`, line, width, { indent: 2 });
  });
  for (const tool of digest.tools) {
    if (isScriptTool) {
      const base = scriptToolBaseName(tool.name);
      if (base === "script_exec" || base === "script_wait") {
        const sections = formatScriptExpandedSections(tool, showAllContent);
        if (sections.calls.length > 0) {
          pushWrappedRows(rows, `${keyPrefix}-${tool.id}-calls-head`, "Calls", getBodyWidth(viewportWidth, 4), { color: "text", bold: true, indent: 4 });
          pushDimLines(rows, `${keyPrefix}-${tool.id}-calls`, sections.calls, viewportWidth);
        }
        if (sections.code && sections.code.length > 0) {
          pushWrappedRows(rows, `${keyPrefix}-${tool.id}-code-head`, "Code", getBodyWidth(viewportWidth, 4), { color: "text", bold: true, indent: 4 });
          pushDimLines(rows, `${keyPrefix}-${tool.id}-code`, sections.code.map((line) => `│ ${line}`), viewportWidth);
        }
        if (sections.output && sections.output.length > 0) {
          pushWrappedRows(rows, `${keyPrefix}-${tool.id}-result-head`, "Result", getBodyWidth(viewportWidth, 4), { color: "text", bold: true, indent: 4 });
          pushDimLines(rows, `${keyPrefix}-${tool.id}-result`, sections.output, viewportWidth);
        }
        if (sections.calls.length > 0 || sections.code?.length || sections.output?.length) continue;
      }
    }
    if (tool.status !== ToolCallStatus.Success || typeof tool.output !== "string" || !tool.output.trim()) continue;
    const kind = classifyTool(tool.name);
    if (kind === "edit") pushDiffRows(rows, `${keyPrefix}-${tool.id}`, tool, tool.output, viewportWidth, showAllContent);
    else if (isAskUser) {
      try {
        const parsed = JSON.parse(tool.output) as { answers?: Record<string, unknown> };
        const entries = parsed?.answers && typeof parsed.answers === "object" ? Object.entries(parsed.answers) : [];
        if (entries.length > 0) pushDimLines(rows, `${keyPrefix}-${tool.id}-answers`, entries.map(([q, a]) => `${q} → ${Array.isArray(a) ? a.join(", ") : String(a)}`), viewportWidth);
        else pushOutputPreview(rows, `${keyPrefix}-${tool.id}`, tool, viewportWidth, showAllContent);
      } catch {
        pushOutputPreview(rows, `${keyPrefix}-${tool.id}`, tool, viewportWidth, showAllContent);
      }
    } else if (kind !== "explore" || showAllContent) pushOutputPreview(rows, `${keyPrefix}-${tool.id}`, tool, viewportWidth, showAllContent);
  }
  if (digest.kind === "change" && digest.tools.some((tool) => classifyTool(tool.name) === "edit")) {
    pushWrappedRows(rows, `${keyPrefix}-diff-hint`, "Enter for fullscreen diff", getBodyWidth(viewportWidth, 4), { color: "dim", indent: 4 });
  }
}

function buildLiveToolRows(
  rows: TranscriptRow[],
  itemKey: string,
  tool: ToolCall,
  viewportWidth: number,
): void {
  const isExecuting = tool.status === ToolCallStatus.Executing;
  const prefix = isExecuting ? "" : `${getToolStatusIcon(tool.status)} `;
  pushWrappedRows(
    rows,
    `${itemKey}-tool-${tool.id}-main`,
    `${prefix}${formatCollapsedToolInlineText({ tool, count: 1 })}`,
    getBodyWidth(viewportWidth, 2),
    {
      color: getToolStatusColor(tool.status),
      indent: 2,
      bold: isExecuting,
      spinner: isExecuting,
    }
  );

  const compactExplanation = formatToolResultExplanation(tool);
  compactExplanation.forEach((line, index) => {
    const tone = resolveToolExplanationTone(line);
    pushWrappedRows(
      rows,
      `${itemKey}-tool-${tool.id}-explanation-${index}`,
      line,
      getBodyWidth(viewportWidth, 4),
      {
        color: tone,
        indent: 4,
      }
    );
  });
}

export function buildTranscriptRows(options: TranscriptBuildOptions): TranscriptRow[] {
  const {
    items,
    viewportWidth,
    isLoading = false,
    maxLines = 1000,
    isThinking = false,
    thinkingCharCount = 0,
    thinkingContent = "",
    streamingResponse = "",
    currentTool,
    activeToolCalls = [],
    toolInputCharCount = 0,
    toolInputContent = "",
    iterationHistory = [],
    currentIteration = 1,
    isCompacting = false,
    managedAgentMode,
    managedPhase,
    managedHarnessProfile,
    managedWorkerTitle,
    managedRound,
    managedMaxRounds,
    lastLiveActivityLabel,
    liveStatusLines = [],
    currentTodoActiveForm,
    showFullThinking = false,
    showDetailedTools = false,
    showAllContent = false,
    showLiveProgressRows = true,
    expandedItemKeys,
  } = options;

  const rows: TranscriptRow[] = [];

  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex]!;
    switch (item.type) {
      case "user": {
        // Issue 121 Layer 3: cap extremely long user messages so giant text
        // nodes don't force Ink to wrap/output on every frame.
        const userDisplayText = truncateUserMessageForDisplay(item.text);
        const time = formatClockTime(item.timestamp);
        pushWrappedRows(rows, `${item.id}-body`, userDisplayText, getBodyWidth(viewportWidth, 2) - asideWidth(time), {
          color: "hi",
          bold: true,
          bg: "userBand",
          marker: USER_MARKER,
          continuationMarker: USER_CONTINUATION_MARKER,
          aside: time,
          indent: 2,
          itemId: item.id,
          ...(userDisplayText === item.text && stripAnsi(item.text) === item.text
            ? { contentOffset: item.textOffset ?? 0 } : {}),
        });
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      }
      case "assistant": {
        // Strip OUTER blank lines from the body before wrapping. The model
        // output frequently ends with a trailing newline; `wrapText` turns
        // that into an empty visual row, which then stacks on top of the
        // fixed `${id}-blank` spacer below — two blank lines between the
        // answer and the next tool/assistant block instead of one. Internal
        // blank lines (paragraph breaks) are preserved. Mirrors the `info`
        // row's normalization; display-only, the stored text is untouched.
        const displayText = stripOuterBlankLines(
          showAllContent ? item.text : item.compactText ?? item.text
        );
        const time = formatClockTime(item.timestamp);
        const bodyWidth = getBodyWidth(viewportWidth, 2) - asideWidth(time);
        const markdown = markdownBody(displayText, bodyWidth);
        pushWrappedRows(
          rows,
          `${item.id}-body`,
          markdown.text,
          bodyWidth,
          { color: "hi", indent: 2, itemId: item.id, aside: time, ...markdown.style,
            ...(item.compactText === undefined && stripAnsi(displayText) === displayText
              ? { contentOffset: (item.textOffset ?? 0) + item.text.indexOf(displayText) } : {}) },
          markdown.lineSources,
          markdown.lineMeta,
        );
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      }
      case "system":
      case "hint":
        // System notes and hints read as the other notices: one dim `◆` line.
        pushWrappedRows(rows, `${item.id}-body`, stripOuterBlankLines(item.text), getBodyWidth(viewportWidth, 2), {
          color: "dim",
          indent: 2,
          marker: DIGEST_MARKER,
          itemId: item.id,
        });
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      case "tool_group": {
        // Host items retain their individual read/copy identities. Only the
        // adjacent display segment shares the existing tool summary collapse.
        const toolSources = new Map(item.tools.map(tool => [tool, item.id]));
        const tools = [...item.tools];
        while (items[itemIndex + 1]?.type === "tool_group") {
          const next = items[++itemIndex]!;
          if (next.type !== "tool_group") break;
          for (const tool of next.tools) {
            tools.push(tool);
            toolSources.set(tool, next.id);
          }
        }
        const digests = groupToolDigests(tools);
        if (digests.length === 0) break;
        digests.forEach((digest, digestIndex) => {
          const sourceId = toolSources.get(digest.tools[0]!)!;
          const memberIds = [...new Set(digest.tools.map(tool => toolSources.get(tool)!))];
          const startRow = rows.length;
          const digestExpanded = showDetailedTools || memberIds.some(id => expandedItemKeys?.has(id));
          buildDigestRows(rows, `${item.id}-digest-${digestIndex}`, digest, viewportWidth, digestExpanded, showAllContent);
          for (let rowIndex = startRow; rowIndex < rows.length; rowIndex += 1) {
            rows[rowIndex] = { ...rows[rowIndex]!, itemId: sourceId, itemIds: memberIds };
          }
        });
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      }
      case "thinking": {
        // One line; the text shows when this item is expanded or in show-all.
        const width = getBodyWidth(viewportWidth, 2);
        pushSpanRows(rows, `${item.id}-header`, thinkingSummary(item), width, { indent: 2, marker: THINKING_MARKER, itemId: item.id });
        if (showDetailedTools || showAllContent) {
          pushWrappedRows(rows, `${item.id}-body`, buildThinkingPreview(item.text, maxLines, true, showAllContent), width, {
            color: "dim",
            indent: 2,
            italic: true,
            itemId: item.id,
          });
        }
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      }
      case "error":
        pushWrappedRows(rows, `${item.id}-header`, "\u2717 Error", viewportWidth, {
          color: "error",
          bold: true,
          itemId: item.id,
        });
        pushWrappedRows(rows, `${item.id}-body`, item.text, getBodyWidth(viewportWidth, 2), {
          color: "error",
          indent: 2,
          itemId: item.id,
        });
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      case "info":
      case "event":
        // Notices (retries, compaction, command results) are a dim `◆` line beside the conversation.
        pushWrappedRows(
          rows,
          `${item.id}-body`,
          stripOuterBlankLines(showAllContent ? item.text : item.compactText ?? item.text),
          getBodyWidth(viewportWidth, 2),
          { color: "dim", indent: 2, marker: DIGEST_MARKER, itemId: item.id },
        );
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      case "sidecar": {
        const sidecarLabel = item.delivery === "budget-exhausted"
          ? "Sidecar Verifier — budget exhausted"
          : item.verdict === "blocked"
          ? "Sidecar Verifier — blocked"
          : item.verdict === "revise"
          ? "Sidecar Verifier — revise"
          : "Sidecar Verifier";
        const time = formatClockTime(item.timestamp);
        pushWrappedRows(
          rows,
          `${item.id}-header`,
          sidecarLabel,
          getBodyWidth(viewportWidth, 2) - asideWidth(time),
          { color: "warning", bold: true, indent: 2, marker: DIGEST_MARKER, aside: time, itemId: item.id },
        );
        pushWrappedRows(rows, `${item.id}-body`, item.text, getBodyWidth(viewportWidth, 2), {
          color: "dim",
          indent: 2,
          itemId: item.id,
        });
        rows.push({ key: `${item.id}-blank`, text: " ", itemId: item.id });
        break;
      }
      default:
        break;
    }
  }

  if (showLiveProgressRows && iterationHistory.length > 0) {
    iterationHistory.forEach((record) => {
      pushWrappedRows(
        rows,
        `iteration-${record.iteration}-header`,
        `\u2500\u2500 Round ${record.iteration} \u2500\u2500`,
        viewportWidth,
        { color: "dim", bold: true }
      );

      if (record.thinkingSummary) {
        const suffix =
          record.thinkingLength > 60
            ? ` (~${formatTokenCount(estimateOutputTokens(record.thinkingLength))} tokens total)` : "";
        pushWrappedRows(
          rows,
          `iteration-${record.iteration}-thinking`,
          `\u{1F4AD} ${record.thinkingSummary}${suffix}`,
          getBodyWidth(viewportWidth, 1),
          { color: "thinking", indent: 1, italic: true }
        );
      }

      if (record.response) {
        const snippet = record.response.slice(0, 200);
        pushWrappedRows(
          rows,
          `iteration-${record.iteration}-response`,
          snippet,
          getBodyWidth(viewportWidth, 1),
          { color: "text", indent: 1 }
        );
        if (record.response.length > 200) {
          pushWrappedRows(
            rows,
            `iteration-${record.iteration}-response-more`,
            `... (~${formatTokenCount(estimateOutputTokens(record.response.length))} tokens total)`,
            getBodyWidth(viewportWidth, 1),
            { color: "dim", indent: 1 }
          );
        }
      }

      if (record.toolsUsed.length > 0) {
        pushWrappedRows(
          rows,
          `iteration-${record.iteration}-tools`,
          `* tools: ${record.toolsUsed.join(", ")}`,
          getBodyWidth(viewportWidth, 1),
          { color: "dim", indent: 1 }
        );
      }

      pushBlankRow(rows, `iteration-${record.iteration}-blank`);
    });

    pushWrappedRows(rows, "iteration-current-header", `\u2500\u2500 Round ${currentIteration} (current) \u2500\u2500`, viewportWidth, {
      color: "hi",
      bold: true,
    });
    pushBlankRow(rows, "iteration-current-blank");
  }

  if (isLoading && thinkingContent) {
    const thinkingPreview = buildThinkingPreview(thinkingContent, maxLines, showFullThinking, showAllContent);
    pushWrappedRows(rows, "thinking-stream-header", "Thinking", viewportWidth, {
      color: "thinking",
      italic: true,
    });
    pushWrappedRows(rows, "thinking-stream-body", thinkingPreview, getBodyWidth(viewportWidth, 2), {
      color: "thinking",
      indent: 2,
      italic: true,
    });
    pushBlankRow(rows, "thinking-stream-blank");
  }

  if (isLoading) {
    let loadingText = "Thinking";
    let prefix = "";
    const normalizedLiveActivityLabel = normalizeManagedLiveActivityLabel(lastLiveActivityLabel, managedWorkerTitle);
    // FEATURE_114 v0.7.38 Slice 7 — preflight prefix derives the role
    // label from `managedWorkerTitle`. The runner emits 'Worker' on
    // V2 preflight and 'Scout' on V1; previously this branch
    // hardcoded 'Scout' and only appended a non-Scout title as a
    // suffix, so V2 sessions rendered '[AMA Scout - Worker]' instead
    // of '[AMA Worker]'. Falling back to 'Scout' keeps legacy
    // transcripts unchanged when the title is missing.
    const preflightRole = managedWorkerTitle ?? "Scout";
    const managedPrefix = managedPhase === "routing"
      ? `[${managedAgentMode ? managedAgentMode.toUpperCase() : 'AMA'} Routing] `
      : managedPhase === "preflight"
        ? `[${managedAgentMode ? managedAgentMode.toUpperCase() : 'AMA'} ${preflightRole}] `
        : managedPhase === "verifying"
          ? `[${managedAgentMode ? managedAgentMode.toUpperCase() : 'AMA'} Verifying] `
          : managedHarnessProfile
            ? `[${managedAgentMode ? managedAgentMode.toUpperCase() : 'AMA'} ${managedWorkerTitle ?? 'Worker'}] `
            : "";
    const activeToolCount = activeToolCalls.filter((tool) => tool.status === ToolCallStatus.Executing).length;
    const completedToolCount = activeToolCalls.filter((tool) => tool.status === ToolCallStatus.Success).length;
    const erroredToolCount = activeToolCalls.filter((tool) => tool.status === ToolCallStatus.Error).length;
    const cancelledToolCount = activeToolCalls.filter((tool) => tool.status === ToolCallStatus.Cancelled).length;
    const shouldRenderLiveToolBlock = activeToolCalls.length > 0 && (activeToolCount > 0 || !streamingResponse);

    if (isCompacting) {
      loadingText = "Compacting";
    } else if (managedPhase === "verifying") {
      // FEATURE_184 Phase D.3 — sidecar verifier is running out-of-chain
      // (3-10s on inherit-main provider). No main-loop tool / thinking
      // signals fire during this window, so override the default cascade
      // to keep the spinner readable instead of falling through to
      // "Thinking..." which would misattribute the work to the Worker.
      prefix = managedPrefix;
      loadingText = "checking agent output";
    } else if (shouldRenderLiveToolBlock) {
      const summaryParts: string[] = [];
      if (activeToolCount > 0) {
        summaryParts.push(`${activeToolCount} running`);
      }
      if (completedToolCount > 0) {
        summaryParts.push(`${completedToolCount} done`);
      }
      if (erroredToolCount > 0) {
        summaryParts.push(`${erroredToolCount} error`);
      }
      if (cancelledToolCount > 0) {
        summaryParts.push(`${cancelledToolCount} cancelled`);
      }
      if (summaryParts.length === 0) {
        summaryParts.push(`${activeToolCalls.length} tools`);
      }
      pushWrappedRows(
        rows,
        "loading-tools-header",
        `${managedPrefix}[Tools] ${summaryParts.join(", ")}`,
        viewportWidth,
        {
          color: "hi",
          bold: true,
          spinner: activeToolCount > 0,
        }
      );
      activeToolCalls.forEach((tool) => {
        buildLiveToolRows(rows, "loading-tools", tool, viewportWidth);
      });
      pushBlankRow(rows, "loading-tools-blank");
      if (activeToolCount > 0) {
        if (!streamingResponse && !showLiveProgressRows) {
          return rows;
        }
      }
    } else if (currentTodoActiveForm) {
      // FEATURE_149 (v0.7.38) — activeForm-driven spinner, mirroring CC's
      // `Spinner.tsx:169` `currentTodo?.activeForm` lookup. When the LLM
      // marks a todo `in_progress` with an `activeForm` like
      // "Running failing tests", the spinner immediately shows that verb
      // in place of the generic "[Tool] read..." or "[Thinking]
      // processing" fallback. Tools / thinking still happen — this just
      // gives the user a higher-level "what is the agent working on right
      // now" cue while they happen.
      prefix = managedPrefix || "[Plan] ";
      loadingText = currentTodoActiveForm;
    } else if (currentTool) {
      prefix = managedPrefix || "[Tool] ";
      loadingText = normalizedLiveActivityLabel?.startsWith("[Tools]")
        ? normalizedLiveActivityLabel
        : formatLiveToolLabel(currentTool, toolInputContent, toolInputCharCount);
    } else if (isThinking) {
      prefix = managedPrefix || "[Thinking] ";
      const roundSuffix = managedRound && managedMaxRounds && managedRound > 1
        ? ` round ${managedRound}/${managedMaxRounds}`
        : "";
      loadingText = thinkingCharCount > 0
        ? `~${formatTokenCount(estimateOutputTokens(thinkingCharCount))} tokens${roundSuffix}`
        : normalizedLiveActivityLabel
          ? `${normalizedLiveActivityLabel}${roundSuffix}`
          : `processing${roundSuffix}`;
    } else if (normalizedLiveActivityLabel) {
      loadingText = normalizedLiveActivityLabel;
    }

    if (showLiveProgressRows) {
      pushWrappedRows(
        rows,
        "loading-indicator",
        `${prefix}${loadingText}...`,
        viewportWidth,
        { color: "text", spinner: true }
      );
    }
  }

  if (showLiveProgressRows && liveStatusLines.length > 0) {
    pushWrappedRows(rows, "live-status-header", "Live status", viewportWidth, {
      color: "dim",
      bold: true,
    });
    liveStatusLines.forEach((line, index) => {
      pushWrappedRows(
        rows,
        `live-status-${index}`,
        line,
        getBodyWidth(viewportWidth, 2),
        { color: "dim", indent: 2 },
      );
    });
    pushBlankRow(rows, "live-status-blank");
  }

  if (streamingResponse) {
    // FEATURE_149 (v0.7.38) — line-buffered streaming render. Mirror Claude
    // Code's `REPL.tsx:1473` `streamingText.substring(0, lastIndexOf('\n')+1)`:
    // only show COMPLETE lines while a token stream is in flight. The
    // currently-being-typed line is hidden until its `\n` arrives, so the
    // user sees lines materialize whole instead of flickering character by
    // character as deltas land. Once the round completes the full final
    // text lands in transcript history (which renders unfiltered), so no
    // tail content is lost.
    const lastNewline = streamingResponse.lastIndexOf("\n");
    const visibleStreaming =
      lastNewline >= 0 ? streamingResponse.slice(0, lastNewline + 1) : "";
    if (visibleStreaming.length > 0) {
      // No time yet; the finalized answer adds it as an aside, which is
      // outside the row text, so committed streamed rows still line up.
      // Rendered like the finalized answer; complete lines mean a marker split
      // across deltas never shows half-rendered.
      const streamingBodyWidth = getBodyWidth(viewportWidth, 2) - asideWidth("00:00");
      const markdown = markdownBody(visibleStreaming, streamingBodyWidth);
      pushWrappedRows(
        rows,
        "streaming-body",
        markdown.text,
        streamingBodyWidth,
        {
          color: "hi",
          indent: 2,
          ...markdown.style,
        },
        markdown.lineSources,
        markdown.lineMeta,
      );
      pushBlankRow(rows, "streaming-blank");
    }
  }

  return rows;
}

export function buildStaticTranscriptSections(
  items: HistoryItem[],
  viewportWidth: number,
  maxLines = 1000,
  showDetailedTools = false,
  showAllContent = false,
): TranscriptSection[] {
  return buildHistoryItemTranscriptSections(items, viewportWidth, maxLines, showDetailedTools, undefined, showAllContent);
}

/**
 * FEATURE_214 (v0.7.46) perf — per-item transcript-section cache.
 *
 * The owned (fullscreen, windowed) render model keeps the WHOLE transcript
 * "active" — `buildTranscriptStaticPortion({ windowed: true })` puts every item
 * in `activeItems`, so `buildHistoryItemTranscriptSections` re-wraps ALL
 * committed items on every 80ms streaming flush (the streaming text itself is a
 * separate pending section). Measured cost is strictly linear, ~0.09ms/item, so
 * a long resumed session (~2-3K items) re-wraps for ~200-300ms PER FLUSH — the
 * 3-6fps streaming stutter the spinner can't keep up with.
 *
 * Committed items are immutable (any content change produces a new object — the
 * same invariant the surrounding `useMemo`/`buildPromptSurfaceItems` chain already
 * relies on), so a WeakMap keyed by the item reference returns the prior section
 * untouched. The param signature invalidates on viewport-width / show-flag /
 * per-item-expand changes (resize, Ctrl+E, Ctrl+R). WeakMap auto-evicts on GC, so
 * there is no unbounded growth. Output is byte-identical to the uncached map — a
 * pure memoization, verified by transcript-layout.test.ts.
 */
const _itemSectionCache = new WeakMap<
  HistoryItem,
  { sig: string; section: TranscriptSection }
>();

/**
 * FEATURE_220 (v0.7.47) — items whose blocks form a continuous "agent working"
 * run. Within a maximal run of consecutive thinking/tool_group items, the blank
 * spacer between members is dropped so the run reads as one block; the run's
 * last member keeps its blank, separating it from the following assistant text /
 * user turn. Set `KODAX_TRANSCRIPT_TIGHT=0` to restore per-item spacing.
 */
const TIGHT_RUN_ITEM_TYPES: ReadonlySet<HistoryItem["type"]> = new Set([
  "thinking",
  "tool_group",
]);

function isTightRunSpacingEnabled(): boolean {
  return process.env.KODAX_TRANSCRIPT_TIGHT !== "0";
}

/**
 * Drop the trailing blank row of each run-member section that is itself followed
 * by another run member. Pure: returns new section objects only for the trimmed
 * entries (immutability — the per-item cache keeps the untrimmed originals).
 * Deterministic from item order, so inline scrollback fingerprints stay stable.
 */
function suppressTightRunBlanks(
  items: readonly HistoryItem[],
  sections: TranscriptSection[],
): TranscriptSection[] {
  if (!isTightRunSpacingEnabled()) {
    return sections;
  }
  return sections.map((section, index) => {
    const item = items[index];
    const next = items[index + 1];
    if (
      !item ||
      !next ||
      !TIGHT_RUN_ITEM_TYPES.has(item.type) ||
      !TIGHT_RUN_ITEM_TYPES.has(next.type)
    ) {
      return section;
    }
    const rows = section.rows;
    const last = rows[rows.length - 1];
    if (last && last.text === " " && last.key.endsWith("-blank")) {
      return { ...section, rows: rows.slice(0, -1) };
    }
    return section;
  });
}

export function buildHistoryItemTranscriptSections(
  items: HistoryItem[],
  viewportWidth: number,
  maxLines = 1000,
  showDetailedTools = false,
  expandedItemKeys?: ReadonlySet<string>,
  showAllContent = false,
): TranscriptSection[] {
  const segments: HistoryItem[][] = [];
  for (const item of items) {
    const previous = segments.at(-1);
    // Adjacent tool items share one digest; expanding any of them expands it.
    if (item.type === 'tool_group' && previous?.[0]?.type === 'tool_group') {
      previous.push(item);
    } else segments.push([item]);
  }
  const sections = segments.map((segment) => {
    const item = segment[0]!;
    const expanded = showDetailedTools || segment.some(member => expandedItemKeys?.has(member.id));
    const sig = `${viewportWidth}|${maxLines}|${showAllContent ? 1 : 0}|${expanded ? 1 : 0}|${transcriptPathRoot()}`;
    const cached = segment.length === 1 ? _itemSectionCache.get(item) : undefined;
    if (cached !== undefined && cached.sig === sig) {
      return cached.section;
    }
    const section: TranscriptSection = {
      key: item.id,
      ...(segment.length > 1 ? { itemIds: segment.map(member => member.id) } : {}),
      rows: buildTranscriptRows({
        items: segment,
        viewportWidth,
        maxLines,
        showAllContent,
        showDetailedTools: showDetailedTools || (segment.length === 1 && expanded),
        expandedItemKeys,
      }),
    };
    if (segment.length === 1) _itemSectionCache.set(item, { sig, section });
    return section;
  });
  return withStreamingCursor(items, suppressTightRunBlanks(segments.map(segment => segment[0]!), sections));
}

/**
 * Marks the last line of an answer that is still growing. Only the final item
 * qualifies: a tool call after it means the answer has stopped for now.
 */
function withStreamingCursor(items: readonly HistoryItem[], sections: TranscriptSection[]): TranscriptSection[] {
  const last = items.at(-1);
  const section = sections.at(-1);
  if (last?.type !== "assistant" || !last.isStreaming || section?.key !== last.id) return sections;
  let index = section.rows.length - 1;
  while (index >= 0 && !(section.rows[index]!.key.startsWith(`${last.id}-body`) && section.rows[index]!.text.trim() !== "")) index -= 1;
  if (index < 0) return sections;
  const rows = section.rows.map((row, i) => (i === index ? { ...row, cursor: true } : row));
  return [...sections.slice(0, -1), { ...section, rows }];
}

const FINISHED_TOOL_STATUSES: ReadonlySet<ToolCallStatus> = new Set([
  ToolCallStatus.Success, ToolCallStatus.Error, ToolCallStatus.Cancelled,
]);

function finishedToolCount(item: HistoryItem | undefined): number {
  return item?.type === "tool_group" ? item.tools.filter(tool => FINISHED_TOOL_STATUSES.has(tool.status)).length : 0;
}

/**
 * Items whose rows flash for one frame: a tool group that finished another
 * call, and a message a running answer took from the queue. Only a Run in
 * progress counts, so loading a session flashes nothing.
 */
export function findFlashItemIds(before: readonly HistoryItem[], after: readonly HistoryItem[], running: boolean): string[] {
  if (!running) return [];
  const previous = new Map(before.map(item => [item.id, item]));
  return after.filter((item) => {
    const old = previous.get(item.id);
    if (item.type === "user") return !old;
    return item.type === "tool_group" && finishedToolCount(item) > finishedToolCount(old);
  }).map(item => item.id);
}

/** Rows added since `before`, counting only the items that changed. */
export function countNewTranscriptRows(before: readonly HistoryItem[], after: readonly HistoryItem[], width: number): number {
  if (before === after) return 0;
  const previous = new Map(before.map(item => [item.id, item]));
  // A rebuilt list repeats unchanged items as new objects; their content decides.
  const changed = after.filter((item) => {
    const old = previous.get(item.id);
    return old !== item && (!old || JSON.stringify(old) !== JSON.stringify(item));
  });
  if (changed.length === 0) return 0;
  const rows = (items: HistoryItem[]): number =>
    buildHistoryItemTranscriptSections(items, width).reduce((count, section) => count + section.rows.length, 0);
  const replaced = changed.flatMap(item => previous.get(item.id) ?? []);
  return Math.max(0, rows(changed) - rows(replaced));
}

export function buildDynamicTranscriptSection(
  key: string,
  options: TranscriptBuildOptions
): TranscriptSection {
  return {
    key,
    rows: buildTranscriptRows(options),
  };
}

/**
 * FEATURE_172 P1.1 (v0.7.41) — render-model split helpers.
 *
 * The data layer is partitioned into three pure functions so the InkREPL
 * useMemo chain can cache the expensive static portion independently
 * from the streaming-state-dependent dynamic portion:
 *
 *   buildTranscriptStaticPortion  — items[..activeRoundStart] → row sections
 *                                   Depends ONLY on items + viewportWidth +
 *                                   maxLines + show* flags. Recomputes
 *                                   rarely (round boundary, resize).
 *   buildTranscriptDynamicPortion — activeItems[..] + streaming-state
 *                                   → row sections + preview. Recomputes
 *                                   per 80ms StreamingContext flush; cheap
 *                                   because activeItems is typically 1-5.
 *   composeTranscriptRenderModel  — Stitches the two portions back into
 *                                   the canonical TranscriptRenderModel
 *                                   shape downstream MessageList consumes.
 *
 * `buildTranscriptRenderModel` is preserved as the original entry point
 * (now implemented in terms of these three) so all 65 existing
 * transcript-layout.test.ts cases + 8 golden snapshots + 22 edge cases
 * pass byte-equal — refactor parity, not behavior change.
 */
export interface TranscriptStaticBuildOptions {
  items: HistoryItem[];
  viewportWidth: number;
  maxLines?: number;
  showDetailedTools?: boolean;
  showAllContent?: boolean;
  windowed?: boolean;
}

export interface TranscriptStaticPortion {
  staticSections: TranscriptSection[];
  activeItems: HistoryItem[];
}

export function buildTranscriptStaticPortion(
  options: TranscriptStaticBuildOptions,
): TranscriptStaticPortion {
  const {
    items,
    viewportWidth,
    maxLines = 1000,
    showDetailedTools = false,
    showAllContent = false,
    windowed = false,
  } = options;

  if (windowed) {
    // Owned-viewport mode: entire transcript is dynamic (app manages scroll
    // window via virtualization). No items go to the static cache.
    return { staticSections: [], activeItems: items };
  }

  const activeRoundStartIndex = findActiveRoundStartIndex(items);
  const staticItems = items.slice(0, activeRoundStartIndex);
  const activeItems = items.slice(activeRoundStartIndex);
  const staticSections = buildStaticTranscriptSections(
    staticItems,
    viewportWidth,
    maxLines,
    showDetailedTools,
    showAllContent,
  );
  return { staticSections, activeItems };
}

export interface TranscriptDynamicBuildOptions
  extends Omit<TranscriptBuildOptions, "items"> {
  activeItems: HistoryItem[];
  showDetailedTools?: boolean;
  showAllContent?: boolean;
  expandedItemKeys?: ReadonlySet<string>;
}

export interface TranscriptDynamicPortion {
  sections: TranscriptSection[];
  previewSections: TranscriptSection[];
}

export function buildTranscriptDynamicPortion(
  options: TranscriptDynamicBuildOptions,
): TranscriptDynamicPortion {
  const {
    activeItems,
    viewportWidth,
    maxLines = 1000,
    showDetailedTools = false,
    showAllContent = false,
    showFullThinking = false,
    expandedItemKeys,
    ...dynamicOptions
  } = options;

  const sections = buildHistoryItemTranscriptSections(
    activeItems,
    viewportWidth,
    maxLines,
    showDetailedTools,
    expandedItemKeys,
    showAllContent,
  );
  const pendingSection = buildDynamicTranscriptSection("active-pending", {
    ...dynamicOptions,
    items: [],
    managedLiveEvents: [],
    lastLiveActivityLabel: dynamicOptions.lastLiveActivityLabel,
    viewportWidth,
    maxLines,
    showAllContent,
    showDetailedTools,
    // FEATURE_220 P1 closure: the live streaming thinking (thinkingContent) also
    // honours showFullThinking, so transcript mode (Ctrl+O) expands the in-flight
    // reasoning too, not just the finalized history sections.
    showFullThinking,
    expandedItemKeys,
  });
  const previewSections = pendingSection.rows.length > 0
    ? [pendingSection]
    : [];

  return { sections, previewSections };
}

export function composeTranscriptRenderModel(
  staticPortion: TranscriptStaticPortion,
  dynamicPortion: TranscriptDynamicPortion,
): TranscriptRenderModel {
  return {
    staticSections: staticPortion.staticSections,
    sections: dynamicPortion.sections,
    rows: flattenTranscriptSections(dynamicPortion.sections),
    previewSections: dynamicPortion.previewSections,
    previewRows: flattenTranscriptSections(dynamicPortion.previewSections),
  };
}

/**
 * FEATURE_214 Phase 2b — assemble the INLINE prompt render model.
 *
 * Unlike the transcript surface (which `materializeTranscriptRenderModel`-merges
 * finalized + dynamic into one `rows` array so a windowed viewport can paint a
 * complete frame), the inline prompt must keep finalized history in `staticSections`
 * and OUT of `rows`. That routes finalized through `<Static>` → the engine's
 * `hasStaticOutput` branch (erase live region → write the block into native
 * scrollback ONCE → repaint the live region), so finalized history never enters the
 * live cell-frame — killing the growing-path duplication (docs/features/v0.7.46.md
 * §4). The banner joins `staticSections` so it, too, commits to scrollback once at
 * the top of the session rather than re-painting in the live frame each render.
 */
export function buildInlinePromptRenderModel(
  staticPortion: TranscriptStaticPortion,
  dynamicPortion: TranscriptDynamicPortion,
  bannerSection: TranscriptSection | undefined,
): TranscriptRenderModel {
  const composed = composeTranscriptRenderModel(staticPortion, dynamicPortion);
  if (!bannerSection) {
    return composed;
  }
  return {
    ...composed,
    staticSections: [bannerSection, ...composed.staticSections],
  };
}

export interface InlineLedgerSplit {
  /**
   * The unified scrollback commit source = finalized history rows + the active round's
   * overflow rows (completed-item AND already-stable streaming lines, minus mutable
   * spinner rows), as ONE positional 1-row section per line. Both the section key AND the
   * row's key are normalised to positional `il-${i}` so the per-line fingerprint depends
   * ONLY on position + text — NOT on the original row key. That is what makes finalize
   * align: a row rendered while "active" and the SAME content rendered after it moves into
   * finalized history land at the same position with the same text, so the ledger sees a
   * prefix match and APPENDS the previously-live tail rather than rebuilding (a raw row key
   * differs across that transition and would force a full rebuild; the Assistant header's
   * timestamp difference is handled by the caller's `identifyInlineCommitSection`).
   * Transcript rows only — input/footer/status are separate React nodes, never here.
   */
  readonly committedSections: TranscriptSection[];
  /** The bounded live tail rendered in the live frame (≤ liveBudget rows). */
  readonly liveRows: TranscriptRow[];
}

/**
 * FEATURE_214 — split the inline active round into {committed scrollback source,
 * bounded live tail} for the ledger=1 path. Pure.
 *
 * The active block = `completedRows` (completed-item rows) + `previewRows` (the in-flight
 * streaming render). The live frame is a HARD CAP — ALWAYS the last `liveBudget` rows — so
 * a spinner anywhere can never inflate it. Everything above overflows into the commit
 * source (joined after finalized history), INCLUDING already-stable streaming lines, so a
 * long streaming answer's body does not stay live (the unbounded-preview bug). Completed
 * rows are byte-identical to their post-finalization render (same
 * `buildHistoryItemTranscriptSections`) so they align positionally; the streaming header's
 * timestamp difference is reconciled by the caller's `identifyInlineCommitSection`
 * (timestamp-insensitive fingerprint). The ONLY thing dropped from the overflow is a
 * mutable spinner row (`row.spinner`) — a transient animation must never freeze into
 * scrollback; the current spinner stays in the bounded live tail and is shown there.
 */
export function splitInlineLedgerModel(
  finalizedSections: readonly TranscriptSection[],
  completedRows: readonly TranscriptRow[],
  previewRows: readonly TranscriptRow[],
  liveBudget: number,
): InlineLedgerSplit {
  const budget = Number.isFinite(liveBudget) ? Math.max(1, Math.floor(liveBudget)) : 1;
  // The active block = completed-item rows + the streaming preview rows. The live frame is
  // a TRUE HARD CAP: ALWAYS the last `budget` rows of the active block — a spinner anywhere
  // (even at the top) can never inflate it. Everything above the last `budget` rows
  // overflows into the commit source, INCLUDING already-stable streaming lines (so a long
  // streaming answer never keeps its whole body live — the unbounded-preview bug).
  const active = [...completedRows, ...previewRows];
  const overflowCount = Math.max(0, active.length - budget);
  const liveRows = active.slice(overflowCount);
  // The overflow commits, MINUS mutable spinner rows: a spinner pushed above the live
  // budget is a transient animation and must NEVER be frozen into scrollback, so it is
  // dropped (not committed); the current spinner lives in the bounded tail and is shown
  // there. Dropping it is safe — the finalized render has no spinner, so the committed
  // (spinner-free) prefix still aligns at finalize.
  const finalizedRows = finalizedSections.flatMap((section) => section.rows);
  // The streaming cursor is live state too: a committed line keeps its text, not the block.
  const overflowStable = active.slice(0, overflowCount).filter((row) => row.spinner !== true)
    .map(({ cursor: _cursor, ...row }) => row);
  const committedRows = [...finalizedRows, ...overflowStable];
  const committedSections: TranscriptSection[] = committedRows.map((row, index) => ({
    key: `il-${index}`,
    // Normalise the row key to positional so the fingerprint is position+text only
    // (Codex review): the raw key differs between the active and finalized renders of
    // the same content. (Timestamp text differences are handled by the commit-time
    // canonical identify — see identifyInlineCommitSection.)
    rows: [{ ...row, key: `il-${index}` }],
  }));
  return { committedSections, liveRows };
}

/**
 * FEATURE_214 — strip a trailing ` [HH:MM …]` header timestamp for inline-commit
 * fingerprinting. The streaming render emits an `Assistant` header WITHOUT a timestamp
 * while the finalized render emits `Assistant [02:24 PM]`; without this, the same
 * committed line would mismatch at finalize and force a full ledger rebuild. The
 * DISPLAYED text is untouched — only the fingerprint is canonicalised.
 */
function stripHeaderTimestamp(text: string): string {
  // ONLY a full header row "You|Assistant|Tools|System [HH:MM …]" → its prefix word.
  // A body line that merely ends in "[02:24 PM]" must KEEP its identity (not be stripped
  // and mis-aligned with another line), so the match is anchored to the whole row.
  return text.replace(/^(You|Assistant|Tools|System) \[\d{1,2}:\d{2}[^\]]*\]$/u, "$1");
}

/**
 * Canonical section identity for the inline scrollback commit: positional key + a
 * timestamp-insensitive content fingerprint. Drop-in for `identifyTranscriptSection`
 * (djb2 over each row's key + text) but on timestamp-stripped text,
 * so a streamed line and its post-finalization render align (append, never rebuild).
 */
export function identifyInlineCommitSection(section: TranscriptSection): {
  key: string;
  fingerprint: string;
} {
  let hash = 5381;
  for (const row of section.rows) {
    const text = stripHeaderTimestamp(row.text);
    for (let i = 0; i < row.key.length; i++) hash = ((hash << 5) + hash + row.key.charCodeAt(i)) | 0;
    hash = ((hash << 5) + hash + 0) | 0;
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    hash = ((hash << 5) + hash + 1) | 0;
  }
  return { key: section.key, fingerprint: `${hash >>> 0}` };
}

export function buildTranscriptRenderModel(
  options: TranscriptRenderModelOptions,
): TranscriptRenderModel {
  // Implemented in terms of the split helpers — preserves byte-equal output
  // (verified by transcript-layout.test.ts + transcript-render-golden.test.ts).
  const staticPortion = buildTranscriptStaticPortion({
    items: options.items,
    viewportWidth: options.viewportWidth,
    maxLines: options.maxLines,
    showDetailedTools: options.showDetailedTools,
    showAllContent: options.showAllContent,
    windowed: options.windowed,
  });
  const { items: _items, ...rest } = options;
  const dynamicPortion = buildTranscriptDynamicPortion({
    ...rest,
    activeItems: staticPortion.activeItems,
  });
  return composeTranscriptRenderModel(staticPortion, dynamicPortion);
}

export function flattenTranscriptSections(sections: TranscriptSection[]): TranscriptRow[] {
  return sections.flatMap((section) => section.rows);
}

/**
 * FEATURE_214 — derive an inline-scrollback ledger identity for a rendered section:
 * its stable `key` + a content `fingerprint` over the rendered row text. An in-place
 * content or style edit, reorder, or compact changes the fingerprint (→ ledger rebuild); a
 * pure terminal-width change is handled separately by the ledger's width check, so a
 * width-dependent row fingerprint is acceptable here. Cheap djb2 over `key\0text`
 * per row, prefixed with the row count to make collisions vanishingly unlikely.
 */
export function identifyTranscriptSection(section: TranscriptSection): {
  key: string;
  fingerprint: string;
} {
  let hash = 5381;
  for (const row of section.rows) {
    // The look counts too: the same text restyled must repaint a committed row.
    const look = `${row.color ?? ""}|${row.bg ?? ""}|${row.bold ? 1 : 0}${row.italic ? 1 : 0}|${rowDecorationSignature(row)}`;
    const cell = `${row.key}\u0000${row.text}\u0000${look}\u0001`;
    for (let i = 0; i < cell.length; i++) {
      hash = (Math.imul(hash, 33) + cell.charCodeAt(i)) | 0;
    }
  }
  return {
    key: section.key,
    fingerprint: `${section.rows.length}:${(hash >>> 0).toString(36)}`,
  };
}

export function materializeTranscriptRenderModel(
  model: TranscriptRenderModel,
): TranscriptRenderModel {
  const sections = [...model.staticSections, ...model.sections];
  return {
    staticSections: [],
    sections,
    rows: flattenTranscriptSections(sections),
    previewSections: [...model.previewSections],
    previewRows: flattenTranscriptSections(model.previewSections),
  };
}

export function resolveVisibleTranscriptRows(
  rows: TranscriptRow[],
  options: {
    start?: number;
    end?: number;
    viewportTop?: number;
    viewportHeight?: number;
    viewportRows?: number;
    scrollOffset?: number;
    windowed?: boolean;
  } = {},
): TranscriptRow[] {
  const {
    start,
    end,
    viewportTop,
    viewportHeight,
    viewportRows,
    scrollOffset = 0,
    windowed = false,
  } = options;

  if (typeof viewportTop === "number" && typeof viewportHeight === "number") {
    const safeStart = Math.max(0, viewportTop);
    const safeEnd = Math.max(safeStart, viewportTop + Math.max(0, viewportHeight));
    return rows.slice(safeStart, safeEnd);
  }

  if (typeof start === "number" && typeof end === "number") {
    return rows.slice(Math.max(0, start), Math.max(0, end));
  }

  if (windowed) {
    return getVisibleTranscriptRows(rows, viewportRows, scrollOffset);
  }

  return rows;
}

/**
 * FEATURE_060 Tier 2 (v0.7.30) — count-based hard cap on transcript items
 * with UUID-anchored slice boundary.
 *
 * KodaX wraps Ink's `<Static>` block around historical items so each item
 * paints to terminal scrollback exactly once. But on `kodax -c` resume of a
 * long session, that one-time paint is one giant `stream.write` of all N
 * historical items at once — under SSH/ConPTY this stalls the connection
 * for seconds and the local-host CPU pays O(N) Ink fiber + Yoga layout cost
 * per render even though the *bytes* only flush once.
 *
 * Mirrors `claudecode/src/components/Messages.tsx:307` (`MAX_MESSAGES_WITHOUT_VIRTUALIZATION = 200`)
 * + `MESSAGE_CAP_STEP = 50`. The 50-step quantization avoids the front item
 * sliding off on every append, which would shift `<Static>` content and
 * force a full repaint per turn (CC-941). UUID-anchored boundary survives
 * collapse/regrouping churn (where `items.length` changes without items
 * actually being added — CC-1174).
 */
export const TRANSCRIPT_RENDER_CAP = 200;
export const TRANSCRIPT_RENDER_CAP_STEP = 50;

/**
 * Transcript-mode "compact view" cap — when the user is in transcript-mode
 * and has NOT toggled `showAllInTranscript`, only the last N items render.
 * Mirrors `claudecode/src/components/Messages.tsx:276`
 * (`MAX_MESSAGES_TO_SHOW_IN_TRANSCRIPT_MODE = 30`).
 */
export const TRANSCRIPT_MODE_VISIBLE_MESSAGES = 30;

export type TranscriptCapAnchor = { id: string; idx: number } | null;

/**
 * Compute the start index for the capped slice. Mutates `anchorRef.current`
 * to track the front item's id+idx so subsequent calls remain stable across
 * id churn.
 *
 *   - Anchor found by id   → slice from there
 *   - Anchor lost (id gone) → fall back to clamped stored idx, so collapse
 *     regrouping doesn't reset to 0 and yank ~200 messages of static
 *     content from scrollback into a re-paint
 *   - No anchor yet         → slice from 0 (until first advancement)
 *   - Once `length - start > cap + step`, advance to `length - cap`
 */
export function computeTranscriptCapStart(
  items: ReadonlyArray<{ id: string }>,
  anchorRef: { current: TranscriptCapAnchor },
  cap: number = TRANSCRIPT_RENDER_CAP,
  step: number = TRANSCRIPT_RENDER_CAP_STEP,
): number {
  const anchor = anchorRef.current;
  const anchorIdx = anchor
    ? items.findIndex((m) => m.id === anchor.id)
    : -1;
  let start = anchorIdx >= 0
    ? anchorIdx
    : anchor
      ? Math.min(anchor.idx, Math.max(0, items.length - cap))
      : 0;
  if (items.length - start > cap + step) {
    start = items.length - cap;
  }
  // Refresh anchor from whatever now lives at start — heals stale id after
  // a fallback and captures a new id after advancement.
  const itemAtStart = items[start];
  if (itemAtStart && (anchor?.id !== itemAtStart.id || anchor.idx !== start)) {
    anchorRef.current = { id: itemAtStart.id, idx: start };
  } else if (!itemAtStart && anchor) {
    anchorRef.current = null;
  }
  return start;
}

export function sliceHistoryToRecentRounds(
  items: HistoryItem[],
  maxRounds: number
): HistoryItem[] {
  if (maxRounds <= 0 || items.length === 0) {
    return [];
  }

  let userCount = 0;
  let startIndex = 0;

  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === "user" && items[i]?.isSessionUiOnly !== true) {
      userCount++;
      if (userCount > maxRounds) {
        startIndex = i + 1;
        break;
      }
    }
  }

  return items.slice(startIndex);
}

export function sliceHistoryToRecentCanonicalItems(
  items: HistoryItem[],
  maxCanonicalItems: number,
): HistoryItem[] {
  if (maxCanonicalItems <= 0 || items.length === 0) return [];
  let canonicalCount = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.isSessionUiOnly === true) continue;
    canonicalCount += 1;
    if (canonicalCount > maxCanonicalItems) return items.slice(index + 1);
  }
  return items;
}

export function transcriptRenderCapForHistory(
  items: readonly HistoryItem[],
  canonicalCap: number = TRANSCRIPT_RENDER_CAP,
): number {
  const uiOnlyCount = items.reduce(
    (count, item) => count + (item.isSessionUiOnly === true ? 1 : 0),
    0,
  );
  return canonicalCap + uiOnlyCount;
}

export function capHistoryByTranscriptRows(
  items: HistoryItem[],
  viewportWidth: number,
  rowCap: number,
  maxLines = 1000
): HistoryItem[] {
  if (rowCap <= 0 || items.length === 0) {
    return [];
  }

  let totalRows = 0;
  let startIndex = items.length - 1;

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) {
      continue;
    }

    const itemRows = buildTranscriptRows({
      items: [item],
      viewportWidth,
      maxLines,
    }).length;

    if (totalRows + itemRows > rowCap && i !== items.length - 1) {
      break;
    }

    totalRows += itemRows;
    startIndex = i;

    if (totalRows >= rowCap) {
      break;
    }
  }

  return items.slice(startIndex);
}

export function getVisibleTranscriptRows(
  rows: TranscriptRow[],
  viewportRows?: number,
  scrollOffset = 0
): TranscriptRow[] {
  if (!viewportRows || viewportRows <= 0) {
    return rows;
  }

  const clampedOffset = Math.max(0, scrollOffset);
  const end = Math.max(0, rows.length - clampedOffset);
  const start = Math.max(0, end - viewportRows);
  return rows.slice(start, end);
}

export function resolveScrollOffsetForTranscriptItem(
  sections: TranscriptSection[],
  targetItemId: string | undefined,
  viewportRows: number | undefined,
): number {
  if (!targetItemId || !viewportRows || viewportRows <= 0) {
    return 0;
  }

  const rows = flattenTranscriptSections(sections);
  const targetSection = sections.find((section) => section.key === targetItemId || section.itemIds?.includes(targetItemId));
  if (!targetSection || targetSection.rows.length === 0) {
    return 0;
  }

  const targetRows = targetSection.itemIds
    ? targetSection.rows.filter(row => row.itemIds?.includes(targetItemId))
    : targetSection.rows;
  const targetRowKey = targetRows[0]?.key;
  const rowIndex = rows.findIndex((row) => row.key === targetRowKey);
  if (rowIndex === -1) {
    return 0;
  }

  const desiredStart = Math.max(0, rowIndex - Math.floor(viewportRows / 3));
  const desiredEnd = Math.min(rows.length, desiredStart + viewportRows);
  return Math.max(0, rows.length - desiredEnd);
}

export function resolveTranscriptColor(
  theme: Theme,
  color: TranscriptColorToken | undefined
): string | undefined {
  if (!color) return undefined;
  return theme.colors[color];
}

// Synthetic-divider helpers for the transcript-mode 30-item compact cap
// (FEATURE_060 Tier 2). When the cap hides earlier rounds the InkREPL
// useMemo prepends `buildTranscriptHiddenDivider(hiddenCount, ts)` so the
// user sees `↑ N earlier messages hidden — press Ctrl+E to show all`
// instead of a silent slice. The id is a stable sentinel so selection /
// search / scrollback-dump can skip it via `isTranscriptHiddenDivider`.
export const TRANSCRIPT_HIDDEN_DIVIDER_ID = "__transcript_hidden_divider__";

export function buildTranscriptHiddenDivider(
  hiddenCount: number,
  anchorTimestamp?: number,
): HistoryItem {
  const noun = hiddenCount === 1 ? "message" : "messages";
  return {
    id: TRANSCRIPT_HIDDEN_DIVIDER_ID,
    type: "info",
    timestamp: anchorTimestamp ? Math.max(0, anchorTimestamp - 1) : 0,
    text: `${hiddenCount} earlier ${noun} hidden — press Ctrl+E to show all`,
  };
}

export function isTranscriptHiddenDivider(item: HistoryItem): boolean {
  return item.id === TRANSCRIPT_HIDDEN_DIVIDER_ID;
}
