import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { KeypressProvider } from "../contexts/KeypressContext.js";
import { ToolCallStatus } from "../types.js";
import { buildDiffViewerDocument } from "./diff-viewer-model.js";
import { DiffViewerOverlay } from "./DiffViewerOverlay.js";

describe("DiffViewerOverlay", () => {
  it("renders file tabs, diff lines, scroll counter, and footer hints", () => {
    const doc = buildDiffViewerDocument([
      {
        id: "w1",
        name: "write",
        status: ToolCallStatus.Success,
        startTime: 1,
        endTime: 2,
        input: { path: "src/tank.ts", content: "export class Tank {\n  x = 0;\n}\n" },
        output: "File written: src/tank.ts\n  (3 lines written)",
      },
      {
        id: "e1",
        name: "edit",
        status: ToolCallStatus.Success,
        startTime: 3,
        endTime: 4,
        input: { path: "src/collision.ts" },
        output: "File edited: src/collision.ts\n  (+1 lines, -1 lines)\n@@ -12,3 +12,3 @@\n export function hits() {\n-  return false;\n+  return true;\n }",
      },
    ])!;

    const { lastFrame, unmount } = render(
      <KeypressProvider>
        <DiffViewerOverlay document={doc} width={96} height={18} onClose={vi.fn()} />
      </KeypressProvider>,
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("◆ Diff");
    // One rule under the title; the hint line closes the frame.
    expect(frame.split("\n").filter((line) => /^ ─{10,}/.test(line))).toHaveLength(1);
    expect(frame).toMatch(/src[\\/]tank\.ts/);
    expect(frame).toMatch(/src[\\/]collision\.ts/);
    expect(frame).toContain("1 │ + export class Tank {");
    expect(frame).toContain("[1/2]");
    expect(frame).toContain("Esc:back");
    expect(frame).toContain("←→/Tab:file");
    unmount();
  });
});
