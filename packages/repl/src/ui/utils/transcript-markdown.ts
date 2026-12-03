/**
 * The markdown subset an answer renders: bold, inline code, links, lists,
 * headings (shown bold) and fenced code blocks. Everything else stays as
 * written. Parsing is line by line, so a marker that is not closed on its
 * own line shows as plain text, which is what a streamed partial answer
 * needs. An open code fence runs to the end, so closing it never reflows
 * the lines above.
 */
import type { TranscriptSpan, TranscriptSpanStyle } from "./transcript-spans.js";

export interface RenderedMarkdown {
  /** Joined, the spans are the display text; lines are split by "\n" spans. */
  readonly spans: readonly TranscriptSpan[];
  /** Where each display line starts in the source, in UTF-16 units. */
  readonly lineSources: readonly number[];
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const URL_TAIL = /[.,;:!?)\]'"]+$/;
const CODE_BLOCK: TranscriptSpanStyle = { color: "text" };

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

export function renderMarkdown(source: string): RenderedMarkdown {
  const spans: TranscriptSpan[] = [];
  const lineSources: number[] = [];
  let fence: string | undefined;
  let offset = 0;
  for (const line of source.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch && (!fence || fenceMatch[1]!.startsWith(fence))) {
      fence = fence ? undefined : fenceMatch[1]![0]!.repeat(3);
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
