/**
 * The markdown subset an answer renders: headings (with hierarchy), bold,
 * strikethrough, inline code, links, lists (with hanging-indent metadata),
 * blockquotes, horizontal rules, fenced code cards, and box-drawn GFM tables
 * with proportional column widths and multi-line wrapped cells.
 *
 * Parsing stays line-oriented and dependency-free so streamed partial answers
 * never flicker or reflow committed lines above.
 */
import stringWidth from "string-width";
import { calculateVisualLayout } from "./textUtils.js";
import { joinSpans, sliceSpans, type TranscriptSpan, type TranscriptSpanStyle } from "./transcript-spans.js";

export type MarkdownLineKind = "prose" | "code" | "code-lang" | "heading" | "quote" | "hr" | "table";

export interface MarkdownLineMeta {
  readonly kind: MarkdownLineKind;
  readonly headingLevel?: number;
  /** Continuation-line hanging indent in columns for wrapped list items. */
  readonly hangWidth?: number;
}

export interface RenderedMarkdown {
  /** Joined, the spans are the display text; lines are split by "\n" spans. */
  readonly spans: readonly TranscriptSpan[];
  /** Where each display line starts in the source, in UTF-16 units. */
  readonly lineSources: readonly number[];
  /** Semantic layout metadata per display line (1:1 with `lineSources`). */
  readonly lineMeta: readonly MarkdownLineMeta[];
}

export interface RenderMarkdownOptions {
  /** Maximum visual width (columns) allowed for tables and horizontal rules. */
  readonly maxTableWidth?: number;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_LIST = /^(\s*)(\d+[.)]\s+)(.*)$/;
const BLOCKQUOTE = /^(\s*)>\s?(.*)$/;
const HORIZONTAL_RULE = /^\s{0,3}(?:([-*_])\s*){3,}$/;
const URL_TAIL = /[.,;:!?)\]'"]+$/;
const CODE_BLOCK: TranscriptSpanStyle = { color: "text" };
const CODE_LANG_STYLE: TranscriptSpanStyle = { color: "dim" };
const QUOTE_BASE: TranscriptSpanStyle = { color: "dim" };
const HR_STYLE: TranscriptSpanStyle = { color: "faint" };
const TABLE_BORDER: TranscriptSpanStyle = { color: "faint" };
const TABLE_HEADER_RULE: TranscriptSpanStyle = { color: "dim" };
const TABLE_DELIM_CELL = /^:?-{1,}:?$/;
const DEFAULT_MAX_TABLE_WIDTH = 120;
const MAX_TABLE_RENDERED_LINES = 800;
const MAX_TABLE_OUTPUT_CHARS = 120_000;

type TableAlign = "left" | "center" | "right";

interface CollectedTableBlock {
  readonly headerCells: readonly string[];
  readonly alignments: readonly TableAlign[];
  readonly bodyRows: readonly (readonly string[])[];
  readonly rowOffsets: readonly number[];
  readonly endIndex: number;
}

interface WrappedCellLine {
  readonly spans: readonly TranscriptSpan[];
  readonly width: number;
}

interface EmitSink {
  readonly spans: TranscriptSpan[];
  readonly lineSources: number[];
  readonly lineMeta: MarkdownLineMeta[];
}

function emitLine(
  sink: EmitSink,
  sourceOffset: number,
  meta: MarkdownLineMeta,
  write: () => void,
): void {
  if (sink.lineSources.length > 0) push(sink.spans, "\n");
  sink.lineSources.push(sourceOffset);
  sink.lineMeta.push(meta);
  write();
}

function isTableInterruptingLine(line: string): boolean {
  if (!line.trim()) return true;
  return FENCE.test(line)
    || HEADING.test(line)
    || BULLET.test(line)
    || ORDERED_LIST.test(line)
    || BLOCKQUOTE.test(line)
    || HORIZONTAL_RULE.test(line);
}

/** Splits a pipe-delimited markdown table row into trimmed cells; undefined if not a table row. */
function parseTableCells(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return undefined;
  const inner = trimmed.replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  let inCode = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inner[i + 1] === "|") {
      escaped = true;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells.length >= 2 ? cells : undefined;
}

/** Parses a GFM delimiter row (`|---|:---:|---:|`) into column alignments. */
function parseTableAlignments(line: string, expectedCols: number): TableAlign[] | undefined {
  const cells = parseTableCells(line);
  if (!cells || cells.length !== expectedCols) return undefined;
  if (!cells.every((cell) => TABLE_DELIM_CELL.test(cell))) return undefined;
  return cells.map((cell): TableAlign => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

/** Collects a GFM table starting at `startIndex` (header + delimiter + body rows). */
function collectTableBlock(
  rawLines: readonly string[],
  rawOffsets: readonly number[],
  startIndex: number,
): CollectedTableBlock | undefined {
  if (startIndex + 1 >= rawLines.length) return undefined;
  const headerLine = rawLines[startIndex]!;
  if (isTableInterruptingLine(headerLine)) return undefined;
  const headerCells = parseTableCells(headerLine);
  if (!headerCells) return undefined;
  const alignments = parseTableAlignments(rawLines[startIndex + 1]!, headerCells.length);
  if (!alignments) return undefined;

  const bodyRows: string[][] = [];
  const rowOffsets: number[] = [rawOffsets[startIndex]!, rawOffsets[startIndex + 1]!];
  let j = startIndex + 2;
  while (j < rawLines.length) {
    const candidate = rawLines[j]!;
    if (isTableInterruptingLine(candidate)) break;
    const cells = parseTableCells(candidate);
    if (!cells || cells.length > headerCells.length) break;
    bodyRows.push(cells);
    rowOffsets.push(rawOffsets[j]!);
    j += 1;
  }
  return { headerCells, alignments, bodyRows, rowOffsets, endIndex: j - 1 };
}

/**
 * Allocates column content widths inside `maxTableWidth` (accounting for
 * `│ ` + ` │ ` + ` │` box borders = `3 * cols + 1`). Short columns keep their
 * natural width first; surplus width flows proportionally to wider columns.
 */
function allocateColumnWidths(naturalWidths: readonly number[], maxTableWidth: number): number[] | undefined {
  const colCount = naturalWidths.length;
  const cellBudget = maxTableWidth - (3 * colCount + 1);
  if (cellBudget < colCount) return undefined;

  const mins = naturalWidths.map((w) => Math.min(Math.max(1, w), 4));
  const minSum = mins.reduce((sum, w) => sum + w, 0);
  if (minSum > cellBudget) return undefined;

  const naturalSum = naturalWidths.reduce((sum, w) => sum + Math.max(1, w), 0);
  if (naturalSum <= cellBudget) return naturalWidths.map((w) => Math.max(1, w));

  const widths = [...mins];
  let remaining = cellBudget - minSum;
  // Water-fill proportional shares so short columns cap at naturalWidth and pass surplus along.
  for (let pass = 0; pass < colCount && remaining > 0; pass += 1) {
    let totalExcess = 0;
    for (let col = 0; col < colCount; col += 1) {
      totalExcess += Math.max(0, naturalWidths[col]! - widths[col]!);
    }
    if (totalExcess === 0) break;

    let granted = 0;
    for (let col = 0; col < colCount; col += 1) {
      const excess = Math.max(0, naturalWidths[col]! - widths[col]!);
      if (excess === 0) continue;
      const share = Math.min(excess, Math.floor((remaining * excess) / totalExcess));
      widths[col] = widths[col]! + share;
      granted += share;
    }
    remaining -= granted;
    if (granted === 0) break;
  }

  // Hand out any integer-rounding remainder to the most compressed columns.
  while (remaining > 0) {
    let bestCol = -1;
    let bestDeficit = 0;
    for (let col = 0; col < colCount; col += 1) {
      const deficit = naturalWidths[col]! - widths[col]!;
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        bestCol = col;
      }
    }
    if (bestCol < 0) break;
    widths[bestCol] = widths[bestCol]! + 1;
    remaining -= 1;
  }
  return widths;
}

function trimTrailingSpaceSpans(spans: readonly TranscriptSpan[]): TranscriptSpan[] {
  const result = spans.map((s) => ({ ...s }));
  while (result.length > 0) {
    const last = result[result.length - 1]!;
    const trimmed = last.text.replace(/ +$/, "");
    if (trimmed.length > 0) {
      result[result.length - 1] = last.style ? { text: trimmed, style: last.style } : { text: trimmed };
      break;
    }
    result.pop();
  }
  return result;
}

function trimLeadingSpaceSpans(spans: readonly TranscriptSpan[]): TranscriptSpan[] {
  const result = spans.map((s) => ({ ...s }));
  while (result.length > 0) {
    const first = result[0]!;
    const trimmed = first.text.replace(/^ +/, "");
    if (trimmed.length > 0) {
      result[0] = first.style ? { text: trimmed, style: first.style } : { text: trimmed };
      break;
    }
    result.shift();
  }
  return result;
}

function wrapCellSpans(spans: readonly TranscriptSpan[], maxColWidth: number): WrappedCellLine[] {
  const plain = joinSpans(spans);
  const plainWidth = stringWidth(plain);
  if (plainWidth <= maxColWidth) {
    return [{ spans, width: plainWidth }];
  }
  const layout = calculateVisualLayout([plain], Math.max(1, maxColWidth), 0, 0);
  const lines: WrappedCellLine[] = [];
  let offset = 0;
  for (let i = 0; i < layout.visualLines.length; i += 1) {
    const visualLine = layout.visualLines[i]!;
    let sliced = trimTrailingSpaceSpans(sliceSpans(spans, offset, offset + visualLine.length));
    if (i > 0) {
      sliced = trimLeadingSpaceSpans(sliced);
      if (sliced.length === 0) {
        offset += visualLine.length;
        continue;
      }
    }
    lines.push({ spans: sliced, width: stringWidth(joinSpans(sliced)) });
    offset += visualLine.length;
  }
  return lines.length > 0 ? lines : [{ spans: [], width: 0 }];
}

function padCellSpans(
  target: TranscriptSpan[],
  cell: WrappedCellLine | undefined,
  colWidth: number,
  align: TableAlign,
): void {
  const cellSpans = cell?.spans ?? [];
  const cellWidth = cell?.width ?? 0;
  const gap = Math.max(0, colWidth - cellWidth);
  const leftPad = align === "right" ? gap : align === "center" ? Math.floor(gap / 2) : 0;
  const rightPad = gap - leftPad;
  if (leftPad > 0) push(target, " ".repeat(leftPad));
  for (const span of cellSpans) push(target, span.text, span.style);
  if (rightPad > 0) push(target, " ".repeat(rightPad));
}

function emitBoxRule(
  sink: EmitSink,
  sourceOffset: number,
  colWidths: readonly number[],
  left: string,
  join: string,
  right: string,
  style: TranscriptSpanStyle,
): void {
  emitLine(sink, sourceOffset, { kind: "table" }, () => {
    const rule = `${left}${colWidths.map((w) => "─".repeat(w + 2)).join(join)}${right}`;
    push(sink.spans, rule, style);
  });
}

function emitWrappedTableRow(
  sink: EmitSink,
  sourceOffset: number,
  wrappedCells: readonly (readonly WrappedCellLine[])[],
  colWidths: readonly number[],
  alignments: readonly TableAlign[],
): void {
  const rowHeight = Math.max(1, ...wrappedCells.map((cell) => cell.length));
  for (let lineIdx = 0; lineIdx < rowHeight; lineIdx += 1) {
    emitLine(sink, sourceOffset, { kind: "table" }, () => {
      push(sink.spans, "│ ", TABLE_BORDER);
      for (let col = 0; col < colWidths.length; col += 1) {
        if (col > 0) push(sink.spans, " │ ", TABLE_BORDER);
        padCellSpans(sink.spans, wrappedCells[col]![lineIdx], colWidths[col]!, alignments[col]!);
      }
      push(sink.spans, " │", TABLE_BORDER);
    });
  }
}

function renderTableBlock(
  sink: EmitSink,
  table: CollectedTableBlock,
  maxTableWidth: number,
): boolean {
  const { headerCells, alignments, bodyRows, rowOffsets } = table;
  const colCount = headerCells.length;
  const renderRowCells = (cells: readonly string[], style?: TranscriptSpanStyle) =>
    Array.from({ length: colCount }, (_, col) => {
      const cellSpans: TranscriptSpan[] = [];
      renderInline(cellSpans, cells[col] ?? "", style);
      return { spans: cellSpans, width: stringWidth(joinSpans(cellSpans)) };
    });

  const renderedHeader = renderRowCells(headerCells, { bold: true, color: "hi" });
  const renderedBody = bodyRows.map((row) => renderRowCells(row));
  const naturalWidths = Array.from({ length: colCount }, (_, col) => {
    let maxW = Math.max(1, renderedHeader[col]!.width);
    for (const row of renderedBody) {
      if (row[col]!.width > maxW) maxW = row[col]!.width;
    }
    return maxW;
  });

  const colWidths = allocateColumnWidths(naturalWidths, maxTableWidth);
  if (!colWidths) return false;

  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0) + 3 * colCount + 1;
  // Estimate line count before wrapping so pathological huge tables bail cheaply.
  let estimatedLines = 3 + Math.max(1, ...renderedHeader.map((c, col) => Math.ceil(Math.max(1, c.width) / colWidths[col]!)));
  for (const row of renderedBody) {
    let rowEst = 1;
    for (let col = 0; col < colCount; col += 1) {
      const lines = Math.ceil(Math.max(1, row[col]!.width) / colWidths[col]!);
      if (lines > rowEst) rowEst = lines;
    }
    estimatedLines += rowEst + 1;
    if (estimatedLines > MAX_TABLE_RENDERED_LINES || estimatedLines * totalWidth > MAX_TABLE_OUTPUT_CHARS) {
      return false;
    }
  }

  const wrappedHeader = renderedHeader.map((cell, col) => wrapCellSpans(cell.spans, colWidths[col]!));
  const wrappedBody = renderedBody.map((row) =>
    row.map((cell, col) => wrapCellSpans(cell.spans, colWidths[col]!)),
  );
  const hasMultiLineBodyRow = wrappedBody.some((row) => row.some((cell) => cell.length > 1));
  const actualLines = 3
    + Math.max(1, ...wrappedHeader.map((c) => c.length))
    + wrappedBody.reduce((sum, row, idx) =>
      sum + Math.max(1, ...row.map((c) => c.length)) + (idx > 0 && hasMultiLineBodyRow ? 1 : 0), 0);
  if (actualLines > MAX_TABLE_RENDERED_LINES || actualLines * totalWidth > MAX_TABLE_OUTPUT_CHARS) {
    return false;
  }

  emitBoxRule(sink, rowOffsets[0]!, colWidths, "┌", "┬", "┐", TABLE_BORDER);
  emitWrappedTableRow(sink, rowOffsets[0]!, wrappedHeader, colWidths, alignments);
  emitBoxRule(sink, rowOffsets[1]!, colWidths, "├", "┼", "┤", TABLE_HEADER_RULE);

  wrappedBody.forEach((row, index) => {
    if (index > 0 && hasMultiLineBodyRow) {
      emitBoxRule(sink, rowOffsets[index + 2]!, colWidths, "├", "┼", "┤", TABLE_BORDER);
    }
    emitWrappedTableRow(sink, rowOffsets[index + 2]!, row, colWidths, alignments);
  });

  emitBoxRule(sink, rowOffsets[rowOffsets.length - 1]!, colWidths, "└", "┴", "┘", TABLE_BORDER);
  return true;
}

function push(spans: TranscriptSpan[], text: string, style?: TranscriptSpanStyle): void {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && last.style === style) {
    spans[spans.length - 1] = style ? { text: last.text + text, style } : { text: last.text + text };
    return;
  }
  spans.push(style ? { text, style } : { text });
}

function withStyle(base: TranscriptSpanStyle | undefined, extra: TranscriptSpanStyle): TranscriptSpanStyle {
  return { ...base, ...extra };
}

/** A bare `http(s)://` URL at `index`, without the punctuation that ends a sentence. */
function bareUrlAt(text: string, index: number): string | undefined {
  const match = /^https?:\/\/[^\s<>`]+/.exec(text.slice(index));
  if (!match) return undefined;
  const url = match[0].replace(URL_TAIL, "");
  return url.length > "https://".length ? url : undefined;
}

/** `[label](url)` at `index`: the label, the url and the length in the source. */
function linkAt(text: string, index: number): { label: string; url: string; length: number } | undefined {
  const match = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(text.slice(index));
  return match ? { label: match[1]!, url: match[2]!, length: match[0].length } : undefined;
}

function wordBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1]!);
}

/** Renders one line's inline markup into `spans`. */
function renderInline(spans: TranscriptSpan[], text: string, base?: TranscriptSpanStyle): void {
  let plain = "";
  const flush = (): void => { push(spans, plain, base); plain = ""; };
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "`") {
      const ticks = /^`+/.exec(text.slice(index))![0];
      const close = text.indexOf(ticks, index + ticks.length);
      if (close > index + ticks.length) {
        flush();
        push(spans, text.slice(index + ticks.length, close), withStyle(base, { code: true }));
        index = close + ticks.length;
        continue;
      }
      plain += ticks;
      index += ticks.length;
      continue;
    }
    // Only `**`: `__` bold would eat Python names such as __init__.
    if (char === "*" && text[index + 1] === "*") {
      const close = text.indexOf("**", index + 2);
      if (close > index + 2 && text[index + 2] !== " " && text[close - 1] !== " ") {
        flush();
        renderInline(spans, text.slice(index + 2, close), withStyle(base, { bold: true }));
        index = close + 2;
        continue;
      }
    }
    if (char === "~" && text[index + 1] === "~") {
      const close = text.indexOf("~~", index + 2);
      if (close > index + 2 && text[index + 2] !== " " && text[close - 1] !== " ") {
        flush();
        renderInline(spans, text.slice(index + 2, close), withStyle(base, { strikethrough: true, color: "dim" }));
        index = close + 2;
        continue;
      }
    }
    if (char === "[") {
      const link = linkAt(text, index);
      if (link) {
        flush();
        push(spans, link.label, withStyle(base, { link: link.url }));
        index += link.length;
        continue;
      }
    }
    if (char === "h" && wordBoundaryBefore(text, index)) {
      const url = bareUrlAt(text, index);
      if (url) {
        flush();
        push(spans, url, withStyle(base, { link: url }));
        index += url.length;
        continue;
      }
    }
    plain += char;
    index += 1;
  }
  flush();
}

/** Renders one prose line (not inside a code block) and returns its layout metadata. */
function renderLine(spans: TranscriptSpan[], line: string, maxRuleWidth: number): MarkdownLineMeta {
  if (HORIZONTAL_RULE.test(line)) {
    push(spans, "─".repeat(Math.max(12, Math.min(maxRuleWidth, 64))), HR_STYLE);
    return { kind: "hr" };
  }
  const heading = HEADING.exec(line);
  if (heading) {
    const level = heading[1]!.length;
    const style: TranscriptSpanStyle = level === 1
      ? { bold: true, underline: true, color: "hi" }
      : level === 2
        ? { bold: true }
        : { bold: true, color: "text" };
    renderInline(spans, heading[2]!, style);
    return { kind: "heading", headingLevel: level };
  }
  const quote = BLOCKQUOTE.exec(line);
  if (quote) {
    renderInline(spans, quote[2]!, QUOTE_BASE);
    return { kind: "quote" };
  }
  const bullet = BULLET.exec(line);
  if (bullet) {
    const prefix = `${bullet[1]}• `;
    push(spans, prefix);
    renderInline(spans, bullet[2]!);
    return { kind: "prose", hangWidth: stringWidth(prefix) };
  }
  const ordered = ORDERED_LIST.exec(line);
  if (ordered) {
    const prefix = `${ordered[1]}${ordered[2]}`;
    push(spans, prefix);
    renderInline(spans, ordered[3]!);
    return { kind: "prose", hangWidth: stringWidth(prefix) };
  }
  renderInline(spans, line);
  return { kind: "prose" };
}

export function renderMarkdown(source: string, options?: RenderMarkdownOptions): RenderedMarkdown {
  const sink: EmitSink = { spans: [], lineSources: [], lineMeta: [] };
  const maxTableWidth = Math.max(1, options?.maxTableWidth ?? DEFAULT_MAX_TABLE_WIDTH);
  const rawLines = source.split("\n");
  const rawOffsets: number[] = [];
  let offset = 0;
  for (const line of rawLines) {
    rawOffsets.push(offset);
    offset += line.length + 1;
  }

  let fence: string | undefined;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const lineStart = rawOffsets[i]!;
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch && (!fence || fenceMatch[1]!.startsWith(fence))) {
      if (fence) {
        fence = undefined;
      } else {
        fence = fenceMatch[1]![0]!.repeat(3);
        const lang = fenceMatch[2]?.trim();
        if (lang) {
          emitLine(sink, lineStart, { kind: "code-lang" }, () => push(sink.spans, lang, CODE_LANG_STYLE));
        }
      }
      continue;
    }
    const table = !fence ? collectTableBlock(rawLines, rawOffsets, i) : undefined;
    if (table && renderTableBlock(sink, table, maxTableWidth)) {
      i = table.endIndex;
      continue;
    }
    if (fence) {
      emitLine(sink, lineStart, { kind: "code" }, () => push(sink.spans, line, CODE_BLOCK));
      continue;
    }
    if (sink.lineSources.length > 0) push(sink.spans, "\n");
    sink.lineSources.push(lineStart);
    sink.lineMeta.push(renderLine(sink.spans, line, maxTableWidth));
  }
  if (sink.lineSources.length === 0) {
    sink.lineSources.push(0);
    sink.lineMeta.push({ kind: "prose" });
  }
  return sink;
}
