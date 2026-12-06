import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Box, Text } from "../tui.js";
import { WelcomeScreen } from "./WelcomeScreen.js";

describe("WelcomeScreen", () => {
  it("renders centered logo, actions, composer slot, and bottom-right version without hints", () => {
    const { lastFrame, unmount } = render(
      <WelcomeScreen
        width={96}
        height={24}
        fullscreen={true}
        version="0.7.97-rc.7"
        selectedActionIndex={1}
        composer={
          <Box borderStyle="round" width="100%">
            <Text>deepseek-flash · accept-edits</Text>
          </Box>
        }
      />,
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("██╗  ██╗");
    expect(frame).toContain("Resume session");
    expect(frame).toContain("Ctrl+R");
    expect(frame).toContain("❯ New worktree");
    expect(frame).toContain("/worktree");
    expect(frame).toContain("Changelog");
    expect(frame).toContain("Quit");
    expect(frame).toContain("deepseek-flash · accept-edits");
    expect(frame).toContain("v0.7.97-rc.7");
    expect(frame).not.toContain("Ctrl+W");
    unmount();
  });
});
