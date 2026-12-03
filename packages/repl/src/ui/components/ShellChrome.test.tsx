import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ActivityLine, HintLine } from "./ShellChrome.js";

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
      <HintLine keys={[{ key: "Enter", label: "send" }]} notice="Sandbox cannot read x; run kodax sandbox setup" />,
    );
    expect(lastFrame()).toContain("Sandbox cannot read x; run kodax sandbox setup │ Enter:send");
  });
});
