/**
 * Styled pieces of one transcript row. A row's `text` stays the plain text
 * (selection, copy and search read it); `spans` only says how each piece
 * of that text looks, so joining the spans must give the row's text back.
 */
import { getTranscriptTextMetrics } from "./transcript-text-metrics.js";

/** A theme color by role; the renderer maps it to `theme.colors`. */
export type TranscriptColorToken =
  | "focus"
  | "text"
  | "hi"
  | "dim"
  | "faint"
  | "thinking"
  | "success"
  | "warning"
  | "error";

export interface TranscriptSpanStyle {
  readonly color?: TranscriptColorToken;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strikethrough?: boolean;
  /** Inline code: drawn on a faint background. */
  readonly code?: boolean;
  /** Opens this URL when clicked, through OSC 8. */
  readonly link?: string;
}

export interface TranscriptSpan {
  readonly text: string;
  readonly style?: TranscriptSpanStyle;
}

export interface TranscriptSpanSegment extends TranscriptSpan {
  readonly selected: boolean;
}

export function joinSpans(spans: readonly TranscriptSpan[]): string {
  return spans.map(span => span.text).join("");
}

function piece(span: TranscriptSpan, text: string): TranscriptSpan {
  return span.style ? { text, style: span.style } : { text };
}

/** The link of the span at a UTF-16 index of the joined text, such as a file path a click opens. */
export function spanLinkAt(spans: readonly TranscriptSpan[] | undefined, index: number): string | undefined {
  return spans ? sliceSpans(spans, index, index + 1)[0]?.style?.link : undefined;
}

/** The spans covering `[start, end)` of the joined text, in UTF-16 units. */
export function sliceSpans(spans: readonly TranscriptSpan[], start: number, end: number): TranscriptSpan[] {
  const result: TranscriptSpan[] = [];
  let offset = 0;
  for (const span of spans) {
    const spanEnd = offset + span.text.length;
    const from = Math.max(start, offset);
    const to = Math.min(end, spanEnd);
    if (to > from) result.push(piece(span, span.text.slice(from - offset, to - offset)));
    offset = spanEnd;
    if (offset >= end) break;
  }
  return result;
}

/**
 * Splits the spans where a selection starts and ends. The selection counts
 * graphemes, like every transcript selection, so a wide character or an
 * emoji is never cut in half.
 */
export function segmentSpansForSelection(
  spans: readonly TranscriptSpan[],
  selection?: { readonly start: number; readonly end: number },
): TranscriptSpanSegment[] {
  if (!selection) return spans.map(span => ({ ...span, selected: false }));
  const offsets = getTranscriptTextMetrics(joinSpans(spans)).codeUnitOffsets;
  const total = joinSpans(spans).length;
  const at = (index: number): number => index >= offsets.length ? total : offsets[Math.max(0, index)]!;
  const start = at(selection.start);
  const end = Math.max(start, at(selection.end));
  return [
    ...sliceSpans(spans, 0, start).map(span => ({ ...span, selected: false })),
    ...sliceSpans(spans, start, end).map(span => ({ ...span, selected: true })),
    ...sliceSpans(spans, end, total).map(span => ({ ...span, selected: false })),
  ];
}

/** Where each span starts and how it looks; with the row text it pins the row's appearance. */
export function spansStyleSignature(spans: readonly TranscriptSpan[] | undefined): string {
  if (!spans) return "";
  return spans.map(span => {
    const style = span.style;
    const flags = style ? `${style.color ?? ""}${style.bold ? "b" : ""}${style.italic ? "i" : ""}`
      + `${style.underline ? "u" : ""}${style.strikethrough ? "s" : ""}${style.code ? "c" : ""}${style.link ? `>${style.link}` : ""}` : "";
    return `${span.text.length}:${flags}`;
  }).join("|");
}

/** What a row shows besides its text and row-level style: spans, marker and aside. */
export function rowDecorationSignature(row: {
  readonly spans?: readonly TranscriptSpan[];
  readonly marker?: TranscriptSpan;
  readonly aside?: string;
}): string {
  const marker = row.marker ? `${row.marker.text}${spansStyleSignature([row.marker])}` : "";
  return `${spansStyleSignature(row.spans)}#${marker}#${row.aside ?? ""}`;
}
