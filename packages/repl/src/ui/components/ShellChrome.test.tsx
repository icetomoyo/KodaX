import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ActivityLine, HintLine, TopBar } from "./ShellChrome.js";
import { KeypressProvider, useKeyLayer } from "../contexts/KeypressContext.js";
import type { KeyLayer } from "../shortcuts/key-layers.js";

const Layer: React.FC<{ layer: KeyLayer }> = ({ layer }) => {
  useKeyLayer(layer);
  return null;
};

describe("ActivityLine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the step with its own clock, then the meter, Run clock and received tokens", () => {
    const { lastFrame, unmount } = render(
      <ActivityLine waiting={false} text="Running npm test" startedAt={100_000 - 135_000}
        meter="Round 2/4" receivedTokens={41_200} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Running npm test… 0.0s");
    expect(frame).toContain("Round 2/4 · 2m 15s · ↓41k");
    unmount();
  });

  it("truncates a long step to one mark and keeps both clocks whole", () => {
    const command = `Running node -e "${"x".repeat(200)}…`;
    const { lastFrame, unmount } = render(
      <ActivityLine waiting={false} text={command} startedAt={100_000 - 4_600} receivedTokens={900} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/x… 0\.0s +4\.6s · ↓900/);
    expect(frame).not.toContain("……");
    unmount();
  });

  it("keeps the step clock while only the trailing count changes", () => {
    const { lastFrame, rerender, unmount } = render(<ActivityLine waiting={false} text="Thinking (~1k tokens)" />);
    vi.setSystemTime(103_000);
    rerender(<ActivityLine waiting={false} text="Thinking (~2k tokens)" />);
    expect(lastFrame()).toContain("Thinking (~2k tokens)… 3.0s");
    rerender(<ActivityLine waiting={false} text="Reading src/a.ts" />);
    expect(lastFrame()).toContain("Reading src/a.ts… 0.0s");
    unmount();
  });

  it("shows a waiting mark and no clocks while it waits on the user", () => {
    const { lastFrame, unmount } = render(
      <ActivityLine waiting text="Waiting for confirmation" startedAt={0} receivedTokens={900} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("◆ Waiting for confirmation");
    expect(frame).not.toMatch(/\d+(\.\d)?s/);
    expect(frame).toContain("↓900");
    unmount();
  });

  it("puts a running command's last lines under the line, after a mark for what scrolled away", () => {
    const { lastFrame, rerender, unmount } = render(
      <ActivityLine waiting={false} text="Running npm test" output={["PASS a.test.ts", "PASS b.test.ts"]} />,
    );
    const rows = (lastFrame() ?? "").split("\n").map(row => row.trimEnd());
    expect(rows.slice(1)).toEqual(["   │ …", "   │ PASS a.test.ts", "   │ PASS b.test.ts"]);
    rerender(<ActivityLine waiting={false} text="Running npm test" output={[]} />);
    expect(lastFrame()?.split("\n")).toHaveLength(1);
    unmount();
  });
});

describe("HintLine", () => {
  it("leads with a notice the user has to act on", () => {
    const { lastFrame } = render(
      <KeypressProvider>
        <Layer layer={{ scope: "global", hints: [{ key: "Enter", label: "send" }] }} />
        <HintLine notice="Sandbox cannot read x; run kodax sandbox setup" />
      </KeypressProvider>,
    );
    expect(lastFrame()).toContain("Sandbox cannot read x; run kodax sandbox setup │ Enter:send");
  });

  it("names the screen before the notice and the keys", () => {
    const { lastFrame } = render(
      <KeypressProvider>
        <Layer layer={{ scope: "global", hints: [{ key: "Esc", label: "back" }] }} />
        <HintLine label="Detail view" notice="2 new updates" />
      </KeypressProvider>,
    );
    expect(lastFrame()).toContain("Detail view │ 2 new updates │ Esc:back");
  });

  it("shows the keys of the live layers and follows them", () => {
    const view = (open: boolean) => (
      <KeypressProvider>
        <Layer layer={{ scope: "global", hints: [{ key: "Enter", label: "send" }] }} />
        {open ? <Layer layer={{ scope: "list", surface: "diff", modal: true, hints: [{ key: "Esc", label: "back" }] }} /> : null}
        <HintLine />
      </KeypressProvider>
    );
    const { lastFrame, rerender } = render(view(true));
    expect(lastFrame()).toContain("Esc:back");
    expect(lastFrame()).not.toContain("Enter:send");
    rerender(view(false));
    expect(lastFrame()).toContain("Enter:send");
  });

  it("drops every old key when two of them share a label", () => {
    // The detail view can offer Enter:collapse and Ctrl+E:collapse at once.
    const view = (open: boolean) => (
      <KeypressProvider>
        <Layer layer={{ scope: "global", hints: [{ key: "Enter", label: "send" }, { key: "?", label: "shortcuts" }] }} />
        {open ? (
          <Layer layer={{
            scope: "list",
            surface: "transcript-mode",
            modal: true,
            hints: [{ key: "Enter", label: "collapse" }, { key: "Ctrl+E", label: "collapse" }, { key: "Esc", label: "back" }],
          }} />
        ) : null}
        <HintLine />
      </KeypressProvider>
    );
    const { lastFrame, rerender } = render(view(true));
    expect(lastFrame()).toContain("Enter:collapse │ Ctrl+E:collapse │ Esc:back");
    rerender(view(false));
    expect((lastFrame() ?? "").trim()).toBe("Enter:send │ ?:shortcuts");
  });

  it("keeps HintLine context usage compact without the physical max suffix", () => {
    const { lastFrame } = render(
      <KeypressProvider>
        <Layer layer={{ scope: "global", hints: [{ key: "Enter", label: "send" }] }} />
        <HintLine usage={{ current: "46k", window: "750k", maxWindow: "1.0M", worker: false }} />
      </KeypressProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("46k / 750k");
    expect(frame).not.toContain("1.0M max");
  });
});

describe("TopBar", () => {
  it("shows the physical max anchor beside the auto-compact budget in wide mode and folds it when compact summary is shown", () => {
    const wide = render(
      <TopBar
        title="Review"
        cwd="~/repo"
        usage={{ current: "46k", window: "750k", maxWindow: "1.0M", worker: true }}
      />,
    );
    expect(wide.lastFrame() ?? "").toContain("worker 46k / 750k · 1.0M max");

    const narrow = render(
      <TopBar
        title="Review"
        cwd="~/repo"
        summary="Tasks 1/3"
        usage={{ current: "46k", window: "750k", maxWindow: "1.0M", worker: true }}
      />,
    );
    const narrowFrame = narrow.lastFrame() ?? "";
    expect(narrowFrame).toContain("worker 46k / 750k");
    expect(narrowFrame).not.toContain("1.0M max");
  });
});
