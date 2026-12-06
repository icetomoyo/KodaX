import { describe, expect, it } from "vitest";
import { KeypressParser, parseKeypress } from "./keypress-parser.js";

describe("keypress-parser mouse wheel", () => {
  it("parses SGR mouse wheel up sequences", () => {
    const key = parseKeypress("\x1b[<64;42;10M");

    expect(key.name).toBe("wheelup");
    expect(key.mouse).toEqual({
      action: "wheel",
      button: "wheelup",
      column: 42,
      row: 10,
    });
  });

  it("parses SGR mouse wheel down sequences", () => {
    const key = parseKeypress("\x1b[<65;42;10M");

    expect(key.name).toBe("wheeldown");
    expect(key.mouse).toEqual({
      action: "wheel",
      button: "wheeldown",
      column: 42,
      row: 10,
    });
  });

  it("keeps a wheel with modifier keys a wheel instead of a left press", () => {
    const shiftUp = parseKeypress("[<68;42;10M");
    expect(shiftUp.name).toBe("wheelup");
    expect(shiftUp.shift).toBe(true);
    expect(shiftUp.mouse?.action).toBe("wheel");

    const ctrlDown = parseKeypress("[<81;42;10M");
    expect(ctrlDown.name).toBe("wheeldown");
    expect(ctrlDown.ctrl).toBe(true);
    expect(ctrlDown.mouse).toEqual({ action: "wheel", button: "wheeldown", column: 42, row: 10 });

    const altUp = parseKeypress("[<72;42;10M");
    expect(altUp.name).toBe("wheelup");
    expect(altUp.meta).toBe(true);
  });

  it("parses SGR mouse press and release with coordinates", () => {
    const press = parseKeypress("\x1b[<0;12;7M");
    const release = parseKeypress("\x1b[<0;12;7m");

    expect(press).toMatchObject({
      name: "mouse",
      mouse: {
        action: "press",
        button: "left",
        column: 12,
        row: 7,
      },
    });
    expect(release).toMatchObject({
      name: "mouse",
      mouse: {
        action: "release",
        button: "left",
        column: 12,
        row: 7,
      },
    });
  });

  it("parses SGR button-motion drag sequences", () => {
    const drag = parseKeypress("\x1b[<32;16;9M");

    expect(drag).toMatchObject({
      name: "mouse",
      mouse: {
        action: "drag",
        button: "left",
        column: 16,
        row: 9,
      },
    });
  });

  it("extracts wheel sequences from the streaming parser", () => {
    const parser = new KeypressParser();
    const events: string[] = [];

    parser.onKeypress((key) => {
      events.push(key.name);
    });

    parser.feed("\x1b[<64;42;10M");
    parser.feed("\x1b[<65;42;10M");

    expect(events).toEqual(["wheelup", "wheeldown"]);
  });
});

describe("keypress-parser bracketed-paste aggregation (Issue 121)", () => {
  const PASTE_START = "\x1b[200~";
  const PASTE_END = "\x1b[201~";

  it("aggregates pasted chars into one synthetic event", () => {
    const parser = new KeypressParser();
    const events: { name: string; sequence: string; isPasted?: boolean }[] = [];

    parser.onKeypress((key) => {
      events.push({ name: key.name, sequence: key.sequence, isPasted: key.isPasted });
    });

    // Simulate bracketed paste of "hello world" arriving char-by-char from stdin
    parser.feed(PASTE_START);
    parser.feed("hello world");
    parser.feed(PASTE_END);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "paste",
      sequence: "hello world",
      isPasted: true,
    });
  });

  it("preserves newlines inside a pasted body", () => {
    const parser = new KeypressParser();
    const events: { name: string; sequence: string }[] = [];
    parser.onKeypress((key) => events.push({ name: key.name, sequence: key.sequence }));

    parser.feed(PASTE_START);
    parser.feed("line1\nline2\nline3");
    parser.feed(PASTE_END);

    expect(events).toHaveLength(1);
    expect(events[0]?.sequence).toBe("line1\nline2\nline3");
  });

  it("aggregates a paste body that crosses multiple feed() calls", () => {
    const parser = new KeypressParser();
    const events: { sequence: string }[] = [];
    parser.onKeypress((key) => events.push({ sequence: key.sequence }));

    parser.feed(PASTE_START);
    parser.feed("chunk-1 ");
    parser.feed("chunk-2 ");
    parser.feed("chunk-3");
    parser.feed(PASTE_END);

    expect(events).toHaveLength(1);
    expect(events[0]?.sequence).toBe("chunk-1 chunk-2 chunk-3");
  });

  it("emits nothing on an empty paste (paste_start followed directly by paste_end)", () => {
    const parser = new KeypressParser();
    const events: unknown[] = [];
    parser.onKeypress((key) => events.push(key));

    parser.feed(PASTE_START);
    parser.feed(PASTE_END);

    expect(events).toHaveLength(0);
  });

  it("does not interfere with normal typing outside paste mode", () => {
    const parser = new KeypressParser();
    const events: string[] = [];
    parser.onKeypress((key) => events.push(key.sequence));

    parser.feed("a");
    parser.feed("b");
    parser.feed(PASTE_START);
    parser.feed("paste-body");
    parser.feed(PASTE_END);
    parser.feed("c");

    // "a" "b" are emitted individually (not inside paste). Aggregated paste
    // counts as one event. Then "c" is one more event.
    expect(events).toEqual(["a", "b", "paste-body", "c"]);
  });

  it("aggregated paste exceeds the Layer 1 threshold in a single event", () => {
    const parser = new KeypressParser();
    const events: { sequence: string }[] = [];
    parser.onKeypress((key) => events.push({ sequence: key.sequence }));

    const bigPaste = "x".repeat(5000);

    parser.feed(PASTE_START);
    parser.feed(bigPaste);
    parser.feed(PASTE_END);

    expect(events).toHaveLength(1);
    expect(events[0]?.sequence).toHaveLength(5000);
  });
});

describe("keypress-parser terminal reports", () => {
  function collect(parser: KeypressParser): { keys: string[]; reports: string[] } {
    const keys: string[] = [];
    const reports: string[] = [];
    parser.onKeypress((key) => keys.push(key.sequence));
    parser.onTerminalReport((report) => reports.push(report));
    return { keys, reports };
  }

  it("routes an OSC report to report listeners and never to keypress listeners", () => {
    const parser = new KeypressParser();
    const seen = collect(parser);
    parser.feed("a\x1b]11;rgb:1414/1414/1414\x07b");
    expect(seen.reports).toEqual(["\x1b]11;rgb:1414/1414/1414\x07"]);
    expect(seen.keys).toEqual(["a", "b"]);
  });

  it("accepts the ST terminator and a report split across reads", () => {
    const parser = new KeypressParser();
    const seen = collect(parser);
    parser.feed("\x1b]11;rgb:ff");
    parser.feed("ff/ffff/ffff\x1b\\");
    expect(seen.reports).toEqual(["\x1b]11;rgb:ffff/ffff/ffff\x1b\\"]);
    expect(seen.keys).toEqual([]);
  });

  it("drops a report cut short instead of typing it into the prompt", () => {
    const parser = new KeypressParser();
    const seen = collect(parser);
    parser.feed("\x1b]11;rgb:ffff/ff");
    parser.feed("", true);
    expect(seen.keys).toEqual([]);
    expect(seen.reports).toEqual([]);
  });

  it("still reads ESC ] followed by ordinary keys as Alt+]", () => {
    const parser = new KeypressParser();
    const seen = collect(parser);
    parser.feed("\x1b]x");
    parser.feed("", true);
    expect(seen.keys).toEqual(["\x1b]", "x"]);
  });

  it("routes DEC focus-in/focus-out reports to report listeners and never to keypress listeners", () => {
    const parser = new KeypressParser();
    const seen = collect(parser);
    parser.feed("\x1b[Oa\x1b[Ib");
    expect(seen.reports).toEqual(["\x1b[O", "\x1b[I"]);
    expect(seen.keys).toEqual(["a", "b"]);
  });
});

describe("keypress-parser TUI v2 shortcuts (FEATURE_324 U09)", () => {
  it("parses Ctrl+\\, Ctrl+Enter, Alt+Enter and Shift+Enter across protocols", () => {
    expect(parseKeypress("\x1c")).toMatchObject({ name: "\\", ctrl: true, meta: false, shift: false });
    expect(parseKeypress("\x1b[92;5u")).toMatchObject({ name: "\\", ctrl: true });
    expect(parseKeypress("\x1b[13;5u")).toMatchObject({ name: "return", ctrl: true });
    expect(parseKeypress("\x1b[27;5;13~")).toMatchObject({ name: "return", ctrl: true });
    expect(parseKeypress("\x1b\r")).toMatchObject({ name: "return", meta: true, shift: false });
    expect(parseKeypress("\x1b[13;3u")).toMatchObject({ name: "return", meta: true });
    expect(parseKeypress("\x1b[27;3;13~")).toMatchObject({ name: "return", meta: true });
    expect(parseKeypress("\x1b[13;2u")).toMatchObject({ name: "return", shift: true });
    expect(parseKeypress("\x1b[27;2;13~")).toMatchObject({ name: "return", shift: true });
  });
});

describe("keypress-parser modified arrows", () => {
  it("reports Alt+arrow as meta, the field the editors read for Alt", () => {
    expect(parseKeypress("\x1b[1;3D")).toMatchObject({ name: "left", meta: true, ctrl: false });
    expect(parseKeypress("\x1b[1;5C")).toMatchObject({ name: "right", ctrl: true, meta: false });
  });
});
