import { describe, expect, it } from "vitest";
import { TextBuffer } from "./text-buffer.js";

describe("TextBuffer.replaceRange", () => {
  it("preserves trailing text and places the cursor after the replacement", () => {
    const buffer = new TextBuffer();
    buffer.setText("please /he world");

    buffer.replaceRange(7, 10, "/help");

    expect(buffer.text).toBe("please /help world");
    expect(buffer.getAbsoluteOffset()).toBe(12);
  });

  it("works for mid-line file mention replacements", () => {
    const buffer = new TextBuffer();
    buffer.setText("look @sr today");

    buffer.replaceRange(5, 8, "@src/");

    expect(buffer.text).toBe("look @src/ today");
    expect(buffer.getAbsoluteOffset()).toBe(10);
  });
});

describe("TextBuffer word movement", () => {
  it("jumps to the start of the previous word and the end of the next word", () => {
    const buffer = new TextBuffer();
    buffer.setText("git push origin");
    buffer.moveToEnd();

    buffer.move("word-left");
    expect(buffer.getAbsoluteOffset()).toBe(9);
    buffer.move("word-left");
    expect(buffer.getAbsoluteOffset()).toBe(4);

    buffer.move("word-right");
    expect(buffer.getAbsoluteOffset()).toBe(8);
    buffer.move("word-right");
    expect(buffer.getAbsoluteOffset()).toBe(15);
  });

  it("treats Chinese words as words instead of one unbroken run", () => {
    const buffer = new TextBuffer();
    buffer.setText("修复 登录问题");
    buffer.moveToEnd();

    buffer.move("word-left");
    expect(buffer.getAbsoluteOffset()).toBeGreaterThanOrEqual(3);
    expect(buffer.getAbsoluteOffset()).toBeLessThan(7);
  });

  it("crosses to the neighbouring line at a line edge", () => {
    const buffer = new TextBuffer();
    buffer.setText("one\ntwo");
    buffer.moveToAbsoluteOffset(4);

    buffer.move("word-left");
    expect(buffer.getAbsoluteOffset()).toBe(3);
    buffer.move("word-right");
    expect(buffer.getAbsoluteOffset()).toBe(4);
  });
});
