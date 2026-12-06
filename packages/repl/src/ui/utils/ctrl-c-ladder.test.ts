import { describe, expect, it } from "vitest";
import { resolveCtrlCStep, type CtrlCState } from "./ctrl-c-ladder.js";

const idle: CtrlCState = { copiesSelection: false, composerHasText: false, running: false, exitArmed: false };

describe("resolveCtrlCStep", () => {
  it("clears the composer before anything else", () => {
    expect(resolveCtrlCStep({ ...idle, composerHasText: true })).toBe("clear");
    expect(resolveCtrlCStep({ ...idle, composerHasText: true, running: true })).toBe("clear");
    expect(resolveCtrlCStep({ ...idle, composerHasText: true, exitArmed: true })).toBe("clear");
  });

  it("interrupts a running turn once the composer is empty", () => {
    expect(resolveCtrlCStep({ ...idle, running: true })).toBe("interrupt");
  });

  it("asks for a second press before exiting an idle session", () => {
    expect(resolveCtrlCStep(idle)).toBe("arm-exit");
    expect(resolveCtrlCStep({ ...idle, exitArmed: true })).toBe("exit");
  });

  it("interrupts rather than exits when a run started after the first press", () => {
    expect(resolveCtrlCStep({ ...idle, running: true, exitArmed: true })).toBe("interrupt");
  });

  it("leaves Ctrl+C to the copy of a transcript selection", () => {
    expect(resolveCtrlCStep({ ...idle, copiesSelection: true, running: true })).toBe("copy");
    expect(resolveCtrlCStep({ ...idle, copiesSelection: true, exitArmed: true })).toBe("copy");
  });
});
