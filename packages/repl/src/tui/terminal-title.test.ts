import { describe, expect, it, vi } from "vitest";
import {
  BRAILLE_SPINNER_FRAMES,
  CSI_POP_TITLE,
  CSI_PUSH_TITLE,
  OSC_7501_QUERY,
  buildOsc7501Sequence,
  createTerminalTitleController,
  formatTerminalTitle,
  isTerminalTitleDisabled,
  parseOsc7501Response,
  sanitizeTerminalTitleSegment,
  supportsTitleAnimation,
} from "./terminal-title.js";

describe("terminal-title", () => {
  it("sanitizes control characters and Unicode bidi overrides", () => {
    const dirty = "Fix\x1b]0;evil\x07\n\tbug \u202eabc\u2066def\u200f!";
    const clean = sanitizeTerminalTitleSegment(dirty);
    expect(clean).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(clean).not.toMatch(/[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/);
    expect(clean).toBe("Fix]0;evil bug abcdef!");
  });

  it("formats status icons, session title, project name, pending count, and omits icons under OSC 7501", () => {
    expect(formatTerminalTitle({
      status: "working",
      sessionTitle: "Tank game",
      projectName: "tank",
      spinnerFrame: 2,
      animateSpinner: true,
    })).toBe(`${BRAILLE_SPINNER_FRAMES[2]} Tank game · tank`);

    expect(formatTerminalTitle({
      status: "working",
      sessionTitle: "Tank game",
      projectName: "tank",
      spinnerFrame: 4,
      animateSpinner: false,
    })).toBe(`${BRAILLE_SPINNER_FRAMES[0]} Tank game · tank`);

    expect(formatTerminalTitle({
      status: "waiting",
      sessionTitle: "Tank game",
      projectName: "tank",
      otherPendingCount: 2,
    })).toBe("! Tank game · tank · 另有 2 个待处理");

    expect(formatTerminalTitle({
      status: "error",
      projectName: "tank",
    })).toBe("✗ tank");

    expect(formatTerminalTitle({
      status: "idle",
      sessionTitle: "Tank game",
      projectName: "tank",
    })).toBe("Tank game · tank");

    // When OSC 7501 is active, strip leading status icon from the title text
    expect(formatTerminalTitle({
      status: "waiting",
      sessionTitle: "Tank game",
      projectName: "tank",
      osc7501Supported: true,
    })).toBe("Tank game · tank");
  });

  it("disables animation over SSH, tmux, or inline mode and respects KODAX_DISABLE_TERMINAL_TITLE", () => {
    expect(supportsTitleAnimation({ fullscreen: true, env: {} })).toBe(true);
    expect(supportsTitleAnimation({ fullscreen: false, env: {} })).toBe(false);
    expect(supportsTitleAnimation({ fullscreen: true, env: { SSH_CONNECTION: "1 2 3 4" } })).toBe(false);
    expect(supportsTitleAnimation({ fullscreen: true, env: { TMUX: "/tmp/tmux-1" } })).toBe(false);
    expect(isTerminalTitleDisabled({ KODAX_DISABLE_TERMINAL_TITLE: "1" })).toBe(true);
    expect(isTerminalTitleDisabled({})).toBe(false);
  });

  it("parses OSC 7501 query responses and formats OSC 7501 status sequences", () => {
    expect(OSC_7501_QUERY).toBe("\x1b]7501;?\x1b\\");
    expect(parseOsc7501Response("\x1b]7501;?:states=idle,working,blocked,error:kinds=permission,question\x1b\\")).toBe(true);
    expect(parseOsc7501Response("\x1b]7501;?\x07")).toBe(true);
    expect(parseOsc7501Response("\x1b]11;rgb:0000/0000/0000\x1b\\")).toBe(false);

    expect(buildOsc7501Sequence("working")).toBe("\x1b]7501;state=working:app=kodax\x1b\\");
    expect(buildOsc7501Sequence("waiting", "permission")).toBe("\x1b]7501;state=blocked:kind=permission:app=kodax\x1b\\");
    expect(buildOsc7501Sequence("clear")).toBe("\x1b]7501;state=clear:app=kodax\x1b\\");
  });

  it("pushes title on mount, deduplicates unchanged writes, emits OSC 7501 when supported, and restores on dispose", () => {
    const writes: string[] = [];
    const ctrl = createTerminalTitleController({
      write: (seq) => writes.push(seq),
      isTTY: true,
      fullscreen: true,
      env: { TERM_PROGRAM: "WezTerm" },
    });

    ctrl.mount();
    expect(writes).toEqual([CSI_PUSH_TITLE]);

    ctrl.update({ status: "working", sessionTitle: "Build", projectName: "app", spinnerFrame: 0 });
    ctrl.update({ status: "working", sessionTitle: "Build", projectName: "app", spinnerFrame: 0 });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toBe(`\x1b]0;${BRAILLE_SPINNER_FRAMES[0]} Build · app\x07`);

    // Enable OSC 7501: strips icon from title and emits OSC 7501 status
    ctrl.setOsc7501Supported(true);
    ctrl.update({ status: "waiting", sessionTitle: "Build", projectName: "app", waitingKind: "question" });
    expect(writes).toContain("\x1b]0;Build · app\x07");
    expect(writes).toContain("\x1b]7501;state=blocked:kind=question:app=kodax\x1b\\");

    ctrl.dispose();
    expect(writes).toContain("\x1b]7501;state=clear:app=kodax\x1b\\");
    expect(writes.at(-1)).toBe(CSI_POP_TITLE);
  });

  it("writes nothing when KODAX_DISABLE_TERMINAL_TITLE=1", () => {
    const write = vi.fn();
    const ctrl = createTerminalTitleController({
      write,
      isTTY: true,
      fullscreen: true,
      env: { KODAX_DISABLE_TERMINAL_TITLE: "1" },
    });
    ctrl.mount();
    ctrl.update({ status: "working", projectName: "app" });
    ctrl.dispose();
    expect(write).not.toHaveBeenCalled();
  });
});
