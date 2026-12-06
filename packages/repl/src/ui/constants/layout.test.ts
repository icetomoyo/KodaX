import { describe, expect, it } from "vitest";
import { resolveShortcutBindingLabel, resolveShortcutEntry } from "./layout.js";

describe("shortcut lookups", () => {
  it("resolves the default bindings the hint line shows", () => {
    expect(resolveShortcutBindingLabel("toggleTranscriptMode")).toBe("Ctrl+O");
    expect(resolveShortcutBindingLabel("showHelp")).toBe("?");
  });

  it("names an action by its binding and its registry name", () => {
    expect(resolveShortcutEntry("killLineRight")).toEqual({ key: "Ctrl+K", name: "Delete To End" });
  });
});
