import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { KeypressProvider } from "../contexts/KeypressContext.js";
import type { KeyInfo } from "../types.js";
import { HelpOverlay } from "./HelpOverlay.js";

const layerRef: { otherwise?: (key: KeyInfo) => boolean } = {};

vi.mock("../contexts/KeypressContext.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../contexts/KeypressContext.js")>()),
  useKeyLayer: (layer: { otherwise?: (key: KeyInfo) => boolean }) => {
    layerRef.otherwise = layer.otherwise;
  },
}));

const press = (name: string, sequence: string): KeyInfo => ({ name, sequence, ctrl: false, meta: false, shift: false, insertable: false });

const columns = [
  { title: "Anywhere", keys: [{ key: "Ctrl+C", label: "Interrupt" }, { key: "?", label: "Toggle Help" }] },
  { title: "Input", keys: [{ key: "Enter", label: "Submit Input" }] },
];

function renderOverlay(onClose = vi.fn()) {
  return render(
    <KeypressProvider>
      <HelpOverlay
        columns={columns}
        session={{ provider: "anthropic", model: "claude-opus-5-5", sessionId: "s-1" }}
        width={90}
        height={16}
        onClose={onClose}
      />
    </KeypressProvider>,
  );
}

describe("HelpOverlay", () => {
  it("shows the columns side by side in the overlay frame, with the provider and session last", () => {
    const { lastFrame, unmount } = renderOverlay();
    const lines = (lastFrame() ?? "").split("\n");

    expect(lines[0]).toMatch(/◆ Shortcuts/);
    expect(lines[1]).toMatch(/^ ─{20,}/);
    expect(lines.find((line) => line.includes("Anywhere"))).toContain("Input");
    expect(lines.join("\n")).toMatch(/Ctrl\+C +Interrupt/);
    expect(lines.join("\n")).not.toMatch(/[╭╮╰╯]/);
    const sessionLine = lines.findIndex((line) => line.includes("anthropic/claude-opus-5-5 · session s-1"));
    expect(sessionLine).toBeGreaterThan(lines.findIndex((line) => line.includes("Submit Input")));
    unmount();
  });

  it("closes on Esc, q and ?", () => {
    for (const key of [press("escape", "\u001b"), press("q", "q"), press("?", "?")]) {
      const onClose = vi.fn();
      const { unmount } = renderOverlay(onClose);
      expect(layerRef.otherwise?.(key)).toBe(true);
      expect(onClose, key.name).toHaveBeenCalled();
      unmount();
    }
  });
});
