import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { useTextBuffer } from "./useTextBuffer.js";

type Snapshot = { offset: number; cursor: { row: number; col: number } };

function mountWith(initialValue: string): Snapshot {
  const seen: Snapshot[] = [];
  function Harness() {
    const { buffer, cursor } = useTextBuffer({ initialValue });
    seen.push({ offset: buffer.getAbsoluteOffset(), cursor });
    return null;
  }
  const instance = render(<Harness />);
  instance.unmount();
  return seen[0]!;
}

// A composer remounts with the draft it had (welcome screen to transcript,
// typing from the transcript). Enter then accepts a completion at the cursor,
// so a cursor left at 0 turned `/status` into `/status/status`.
describe("useTextBuffer initial value", () => {
  it("starts with the cursor after a restored draft", () => {
    expect(mountWith("/status")).toEqual({ offset: 7, cursor: { row: 0, col: 7 } });
  });

  it("puts the cursor at the end of the last line of a multi-line draft", () => {
    expect(mountWith("one\ntwo")).toEqual({ offset: 7, cursor: { row: 1, col: 3 } });
  });

  it("starts an empty buffer at the origin", () => {
    expect(mountWith("")).toEqual({ offset: 0, cursor: { row: 0, col: 0 } });
  });
});
