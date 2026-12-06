import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { TranscriptSearchBar } from "./TranscriptSearchBar.js";

describe("TranscriptSearchBar", () => {
  it("shows the query after a slash, the position on the right and the match preview below", () => {
    const { lastFrame, unmount } = render(
      <TranscriptSearchBar field={{ text: "planner", cursor: 7 }} current={2} count={5} preview="Use the planner with --fast mode" width={60} />,
    );
    const [line, preview] = (lastFrame() ?? "").split("\n");

    expect(line).toMatch(/^ \/ planner.* 2\/5 *$/);
    expect(preview).toContain("Use the planner with --fast mode");
    unmount();
  });

  it("is one line without a preview or a count", () => {
    const { lastFrame, unmount } = render(<TranscriptSearchBar field={{ text: "", cursor: 0 }} current={0} count={0} width={60} />);
    const lines = (lastFrame() ?? "").split("\n");

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/\d\/\d/);
    unmount();
  });
});
