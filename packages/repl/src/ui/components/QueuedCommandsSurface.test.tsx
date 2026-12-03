import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { QueuedCommandsSurface } from "./QueuedCommandsSurface.js";

describe("QueuedCommandsSurface", () => {
  it("renders one line per queued input in run order, then the withdraw keys", () => {
    const { lastFrame } = render(
      <QueuedCommandsSurface pendingInputs={["check tests too", "verify docs"]} />,
    );

    const rows = (lastFrame() ?? "").split("\n").map((row) => row.trim());
    expect(rows).toEqual(["❯ check tests too", "❯ verify docs", "↑ pull all into editor · Esc drops latest"]);
  });

  it("renders nothing when there are no queued prompts", () => {
    const { lastFrame } = render(
      <QueuedCommandsSurface pendingInputs={[]} />,
    );

    expect(lastFrame()).toBe("");
  });
});
