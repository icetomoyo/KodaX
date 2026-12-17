/**
 * The markdown subset an answer renders: bold, inline code, links, lists,
 * headings (shown bold) and fenced code blocks. Everything else stays as
 * written. Parsing is line by line, so a marker that is not closed on its
 * own line shows as plain text, which is what a streamed partial answer
 * needs. An open code fence runs to the end, so closing it never reflows
 * the lines above.
 */
import stringWidth from "string-width";
import { joinSpans, type TranscriptSpan, type TranscriptSpanStyle } from "./transcript-spans.js";

export interface RenderedMarkdown {
  /** Joined, the spans are the display text; lines are split by "\n" spans. */
  readonly spans: readonly TranscriptSpan[];
  /** Where each display line starts in the source, in UTF-16 units. */
  readonly lineSources: readonly number[];
}

export interface RenderMarkdownOptions {
  /** Maximum visual width (columns) allowed for an aligned GFM table; wider tables fall back to prose lines. */
  readonly maxTableWidth?: number;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_LIST = /^\s*\d+[.)]\s+/;
const BLOCKQUOTE = /^\s*>/;
const URL_TAIL = /[.,;:!?)\]'"]+$/;
const CODE_BLOCK: TranscriptSpanStyle = { color: "text" };
const TABLE_RULE: TranscriptSpanStyle = { color: "dim" };
const TABLE_DELIM_CELL = /^:?-{1,}:?$/;
const DEFAULT_MAX_TABLE_WIDTH = 160;
const MAX_TABLE_OUTPUT_CHARS = 120_000;

type TableAlign = "left" | "center" | "right";

interface CollectedTableBlock {
  readonly headerCells: readonly string[];
  readonly alignments: readonly TableAlign[];
  readonly bodyRows: readonly (readonly string[])[];
  readonly rowOffsets: readonly number[];
  readonly endIndex: number;
}

function isTableInterruptingLine(line: string): boolean {
  if (!line.trim()) return true;
  return FENCE.test(line)
    || HEADING.test(line)
    || BULLET.test(line)
    || ORDERED_LIST.test(line)
    || BLOCKQUOTE.test(line);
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

function padCellSpans(
  target: TranscriptSpan[],
  cellSpans: readonly TranscriptSpan[],
  cellWidth: number,
  colWidth: number,
  align: TableAlign,
): void {
  const gap = Math.max(0, colWidth - cellWidth);
  const leftPad = align === "right" ? gap : align === "center" ? Math.floor(gap / 2) : 0;
  const rightPad = gap - leftPad;
  if (leftPad > 0) push(target, " ".repeat(leftPad));
  for (const span of cellSpans) push(target, span.text, span.style);
  if (rightPad > 0) push(target, " ".repeat(rightPad));
}

function renderTableBlock(
  spans: TranscriptSpan[],
  lineSources: number[],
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

  const renderedHeader = renderRowCells(headerCells, { bold: true });
  const renderedBody = bodyRows.map((row) => renderRowCells(row));
  const colWidths = Array.from({ length: colCount }, (_, col) => {
    let maxW = Math.max(1, renderedHeader[col]!.width);
    for (const row of renderedBody) {
      if (row[col]!.width > maxW) maxW = row[col]!.width;
    }
    return maxW;
  });

  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0) + 3 * (colCount - 1);
  if (totalWidth > maxTableWidth || (bodyRows.length + 2) * totalWidth > MAX_TABLE_OUTPUT_CHARS) {
    return false;
  }

  const emitLine = (sourceOffset: number, write: () => void): void => {
    if (lineSources.length > 0) push(spans, "\n");
    lineSources.push(sourceOffset);
    write();
  };

  // Header row
  emitLine(rowOffsets[0]!, () => {
    for (let col = 0; col < colCount; col += 1) {
      if (col > 0) push(spans, " │ ", TABLE_RULE);
      padCellSpans(spans, renderedHeader[col]!.spans, renderedHeader[col]!.width, colWidths[col]!, alignments[col]!);
    }
  });

  // Rule row
  emitLine(rowOffsets[1]!, () => {
    push(spans, colWidths.map((w) => "─".repeat(w)).join("─┼─"), TABLE_RULE);
  });

  // Body rows
  renderedBody.forEach((row, index) => {
    emitLine(rowOffsets[index + 2]!, () => {
      for (let col = 0; col < colCount; col += 1) {
        if (col > 0) push(spans, " │ ", TABLE_RULE);
        padCellSpans(spans, row[col]!.spans, row[col]!.width, colWidths[col]!, alignments[col]!);
      }
    });
  });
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

/** Renders one prose line (not inside a code block). */
function renderLine(spans: TranscriptSpan[], line: string): void {
  const heading = HEADING.exec(line);
  if (heading) {
    renderInline(spans, heading[1]!, { bold: true });
    return;
  }
  const bullet = BULLET.exec(line);
  if (bullet) {
    push(spans, `${bullet[1]}• `);
    renderInline(spans, bullet[2]!);
    return;
  }
  renderInline(spans, line);
}

export function renderMarkdown(source: string, options?: RenderMarkdownOptions): RenderedMarkdown {
  const spans: TranscriptSpan[] = [];
  const lineSources: number[] = [];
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
      fence = fence ? undefined : fenceMatch[1]![0]!.repeat(3);
      continue;
    }
    const table = !fence ? collectTableBlock(rawLines, rawOffsets, i) : undefined;
    if (table && renderTableBlock(spans, lineSources, table, maxTableWidth)) {
      i = table.endIndex;
      continue;
    }
    if (lineSources.length > 0) push(spans, "\n");
    lineSources.push(lineStart);
    if (fence) push(spans, line, CODE_BLOCK);
    else renderLine(spans, line);
  }
  if (lineSources.length === 0) lineSources.push(0);
  return { spans, lineSources };
}
