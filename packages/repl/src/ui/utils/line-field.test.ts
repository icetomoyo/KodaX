import { describe, expect, it } from "vitest";
import type { KeyInfo } from "../types.js";
import { editLineField, lineFieldFrom, splitLineFieldAtCursor, type LineField } from "./line-field.js";

function key(name: string, extra: Partial<KeyInfo> = {}): KeyInfo {
  return { name, sequence: "", ctrl: false, meta: false, shift: false, insertable: false, ...extra };
}

function text(sequence: string, extra: Partial<KeyInfo> = {}): KeyInfo {
  return key(sequence, { sequence, insertable: true, ...extra });
}

function apply(field: LineField, ...keys: KeyInfo[]): LineField {
  return keys.reduce((current, next) => editLineField(current, next) ?? current, field);
}

describe("editLineField", () => {
  it("keeps every character of a chunk delivered at once", () => {
    expect(apply(lineFieldFrom(""), text("自定义答案"))).toEqual({ text: "自定义答案", cursor: 5 });
  });

  it("inserts and deletes at the cursor after arrow keys move it", () => {
    const field = apply(lineFieldFrom("helo"), key("left"), text("l"));
    expect(field).toEqual({ text: "hello", cursor: 4 });
    expect(apply(field, key("home"), key("delete"), key("end"), key("backspace"))).toEqual({ text: "ell", cursor: 3 });
  });

  it("moves by word with Ctrl or Alt and the arrow keys", () => {
    const field = lineFieldFrom("git push origin");
    expect(apply(field, key("left", { ctrl: true })).cursor).toBe(9);
    expect(apply(field, key("left", { meta: true }), key("left", { meta: true })).cursor).toBe(4);
    expect(apply(field, key("home"), key("right", { ctrl: true })).cursor).toBe(3);
    expect(apply(field, key("b", { meta: true, sequence: "\x1bb", insertable: true })).cursor).toBe(9);
  });

  it("supports the prompt's line shortcuts", () => {
    const field = lineFieldFrom("alpha beta");
    expect(apply(field, key("a", { ctrl: true })).cursor).toBe(0);
    expect(apply(field, key("w", { ctrl: true }))).toEqual({ text: "alpha ", cursor: 6 });
    expect(apply(field, key("backspace", { meta: true }))).toEqual({ text: "alpha ", cursor: 6 });
    expect(apply(field, key("home"), key("k", { ctrl: true }))).toEqual({ text: "", cursor: 0 });
    expect(apply(field, key("u", { ctrl: true }))).toEqual({ text: "", cursor: 0 });
  });

  it("flattens pasted line breaks into spaces", () => {
    expect(apply(lineFieldFrom(""), text("one\r\ntwo", { isPasted: true }))).toEqual({ text: "one two", cursor: 7 });
  });

  it("leaves keys that are not edits to the caller", () => {
    const field = lineFieldFrom("x");
    for (const other of [key("return"), key("escape"), key("up"), key("down"), key("tab"), text("c", { ctrl: true })]) {
      expect(editLineField(field, other)).toBeUndefined();
    }
  });
});

describe("splitLineFieldAtCursor", () => {
  it("separates the character under the cursor", () => {
    expect(splitLineFieldAtCursor({ text: "a中b", cursor: 1 })).toEqual({ before: "a", at: "中", after: "b" });
    expect(splitLineFieldAtCursor({ text: "ab", cursor: 2 })).toEqual({ before: "ab", at: " ", after: "" });
  });
});
