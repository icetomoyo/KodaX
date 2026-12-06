import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { KeypressProvider } from "../contexts/KeypressContext.js";
import { ChangelogOverlay } from "./ChangelogOverlay.js";

describe("ChangelogOverlay", () => {
  it("renders the current version changelog section with scroll counter and back hint", () => {
    const { lastFrame, unmount } = render(
      <KeypressProvider>
        <ChangelogOverlay
          version="0.7.97-rc.7"
          section={{
            heading: "[Unreleased]",
            lines: [
              { kind: "subheading", text: "Added" },
              { kind: "bullet", text: "  • Welcome screen with centered logo." },
            ],
          }}
          width={90}
          height={14}
          onClose={vi.fn()}
        />
      </KeypressProvider>,
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("◆ Changelog");
    // One rule under the title; the hint line closes the frame.
    expect(frame.split("\n").filter((line) => /^ ─{10,}/.test(line))).toHaveLength(1);
    expect(frame).toContain("v0.7.97-rc.7");
    expect(frame).toContain("Added");
    expect(frame).toContain("Welcome screen with centered logo.");
    expect(frame).toContain("Esc:back");
    unmount();
  });
});
