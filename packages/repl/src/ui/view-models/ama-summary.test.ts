import { describe, expect, it } from "vitest";
import {
  buildAmaSummaryViewModel,
  buildAmaWorkStripFromStatus,
  formatAmaWorkStripText,
} from "./ama-summary.js";

describe("formatAmaWorkStripText", () => {
  it("formats finding validation work with counts", () => {
    expect(formatAmaWorkStripText("finding-validation", 3)).toBe("Validating 3 findings");
  });

  it("formats module triage work with singular nouns", () => {
    expect(formatAmaWorkStripText("module-triage", 1)).toBe("Scanning 1 module");
  });

  it("returns undefined when no active fan-out class is present", () => {
    expect(formatAmaWorkStripText(undefined, 2)).toBeUndefined();
  });

  it("returns undefined when the live active count is zero", () => {
    expect(formatAmaWorkStripText("finding-validation", 0)).toBeUndefined();
  });
});

describe("ama-summary view model", () => {
  it("keeps AMA child fan-out in summary-only work strip text", () => {
    expect(buildAmaWorkStripFromStatus({
      agentMode: "ama",
      childFanoutClass: "finding-validation",
      childFanoutCount: 3,
    }, true)).toBe("Validating 3 findings");
  });

  it("derives the background task bar from managed status without exposing topology", () => {
    const viewModel = buildAmaSummaryViewModel({
      status: {
        agentMode: "ama",
        activeWorkerTitle: "Planner",
        phase: "worker",
        childFanoutClass: "module-triage",
        childFanoutCount: 2,
      },
      isLoading: true,
      agentMode: "ama",
    });

    expect(viewModel.workStripText).toBe("Scanning 2 modules");
    expect(viewModel.backgroundTask.items).toEqual([
      {
        id: "primary-worker",
        label: "Planner active",
        accent: true,
        selected: true,
      },
      {
        id: "parallel",
        label: "Scanning 2 modules",
      },
    ]);
  });
});
