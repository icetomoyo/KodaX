/**
 * Spinner Tests
 */

import { describe, it, expect } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { Spinner } from "@kodax-ai/repl";

describe("Spinner", () => {
  it("should render spinner frame", () => {
    const { lastFrame } = render(<Spinner />);

    expect(lastFrame()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  });

  it("should render with custom color", () => {
    const { lastFrame } = render(<Spinner color="green" />);

    expect(lastFrame()).toBeDefined();
  });
});
