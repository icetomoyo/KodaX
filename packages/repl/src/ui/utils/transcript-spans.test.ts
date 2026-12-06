import { describe, expect, it } from "vitest";

import {
  joinSpans,
  segmentSpansForSelection,
  sliceSpans,
  spanLinkAt,
  spansStyleSignature,
  type TranscriptSpan,
} from "./transcript-spans.js";

const spans: TranscriptSpan[] = [
  { text: "run " },
  { text: "npm test", style: { code: true } },
  { text: " now", style: { bold: true } },
];

describe("sliceSpans", () => {
  it("cuts the spans that cover a UTF-16 range and keeps each piece's style", () => {
    expect(sliceSpans(spans, 2, 9)).toEqual([
      { text: "n " },
      { text: "npm t", style: { code: true } },
    ]);
  });

  it("drops empty pieces at the edges", () => {
    expect(sliceSpans(spans, 4, 12)).toEqual([{ text: "npm test", style: { code: true } }]);
  });

  it("returns nothing for an empty range", () => {
    expect(sliceSpans(spans, 5, 5)).toEqual([]);
  });

  it("joins back to the same text across every cut", () => {
    const text = joinSpans(spans);
    for (let cut = 0; cut <= text.length; cut += 1) {
      expect(joinSpans(sliceSpans(spans, 0, cut)) + joinSpans(sliceSpans(spans, cut, text.length))).toBe(text);
    }
  });
});

describe("segmentSpansForSelection", () => {
  it("returns the spans unchanged without a selection", () => {
    expect(segmentSpansForSelection(spans)).toEqual(spans.map(span => ({ ...span, selected: false })));
  });

  it("splits at grapheme selection bounds, not UTF-16 offsets", () => {
    const wide: TranscriptSpan[] = [{ text: "坦克" }, { text: "😀ok", style: { bold: true } }];
    expect(segmentSpansForSelection(wide, { start: 1, end: 3 })).toEqual([
      { text: "坦", selected: false },
      { text: "克", selected: true },
      { text: "😀", style: { bold: true }, selected: true },
      { text: "ok", style: { bold: true }, selected: false },
    ]);
  });
});

describe("spansStyleSignature", () => {
  it("differs when only a span's style changes", () => {
    const plain: TranscriptSpan[] = [{ text: "a" }, { text: "b" }];
    const bold: TranscriptSpan[] = [{ text: "a" }, { text: "b", style: { bold: true } }];
    expect(spansStyleSignature(plain)).not.toBe(spansStyleSignature(bold));
  });

  it("is empty for rows without spans", () => {
    expect(spansStyleSignature(undefined)).toBe("");
  });
});

describe("spanLinkAt", () => {
  it("returns the link of the span under a text index", () => {
    const spans = [
      { text: "src/a.ts", style: { color: "dim" as const, link: "file:///a" } },
      { text: " +3 · " },
      { text: "b.ts", style: { link: "file:///b" } },
    ];
    expect(spanLinkAt(spans, 0)).toBe("file:///a");
    expect(spanLinkAt(spans, 7)).toBe("file:///a");
    expect(spanLinkAt(spans, 9)).toBeUndefined();
    expect(spanLinkAt(spans, 15)).toBe("file:///b");
    expect(spanLinkAt(spans, 40)).toBeUndefined();
    expect(spanLinkAt(undefined, 0)).toBeUndefined();
  });
});
