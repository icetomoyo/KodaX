import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Text } from "../tui.js";
import { KeypressProvider } from "../contexts/KeypressContext.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";

function frameOf(node: React.ReactElement): string {
  const { lastFrame, unmount } = render(<KeypressProvider>{node}</KeypressProvider>);
  const frame = lastFrame() ?? "";
  unmount();
  return frame;
}

describe("OverlayFrame", () => {
  it("draws the title row, one rule and the body, with no rounded box", () => {
    const frame = frameOf(
      <OverlayFrame title="Shell Output" subject="npm run dev" status="running" width={60} height={8}>
        <Text>VITE ready</Text>
      </OverlayFrame>,
    );
    const lines = frame.split("\n");
    expect(lines[0]).toMatch(/◆ Shell Output · npm run dev +running/);
    expect(lines[1]).toMatch(/^ ─{20,}/);
    expect(frame).toContain("VITE ready");
    expect(frame).not.toMatch(/[╭╮╰╯]/);
  });

  it("shows a scrollbar beside the body only when the content overflows", () => {
    const body = <Text>row</Text>;
    const overflowing = frameOf(
      <OverlayFrame title="Diff" width={40} height={8} scroll={{ offset: 0, viewport: 5, total: 50 }}>{body}</OverlayFrame>,
    );
    expect(overflowing).toContain("┃");
    const fitting = frameOf(
      <OverlayFrame title="Diff" width={40} height={8} scroll={{ offset: 0, viewport: 5, total: 5 }}>{body}</OverlayFrame>,
    );
    expect(fitting).not.toContain("┃");
  });

  it("leaves the body every row but the title, the rule, the fixed rows and the hint line", () => {
    expect(overlayBodyRows(20)).toBe(17);
    expect(overlayBodyRows(20, 1)).toBe(16);
    expect(overlayBodyRows(5)).toBe(4);
  });
});
