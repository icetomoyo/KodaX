import { describe, expect, it } from "vitest";
import { DEFAULT_SHORTCUTS } from "../shortcuts/defaultShortcuts.js";
import type { ShortcutActionId } from "../shortcuts/types.js";
import { arrangeHelpLines, buildHelpColumns, type HelpPageMode } from "./help-page-model.js";

const KEYS: Partial<Record<ShortcutActionId, string>> = {
  interrupt: "Ctrl+C",
  showHelp: "?",
  toggleTranscriptMode: "Ctrl+O",
  toggleSessions: "Ctrl+\\",
  cycleFocus: "Tab",
  submitInput: "Enter",
  killLineRight: "Ctrl+K",
};

function mode(overrides: Partial<HelpPageMode> = {}): HelpPageMode {
  return {
    shortcut: (id) => {
      const key = KEYS[id];
      const name = DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === id)?.name;
      return key && name ? { key, name } : undefined;
    },
    messages: false,
    panel: false,
    ...overrides,
  };
}

describe("buildHelpColumns", () => {
  it("lists only the places an inline screen has", () => {
    const columns = buildHelpColumns(mode());

    expect(columns.map((column) => column.title)).toEqual(["Anywhere", "Input"]);
    expect(columns[0]!.keys).toContainEqual({ key: "Ctrl+O", label: "Detail View" });
    expect(columns[0]!.keys.map((key) => key.key)).not.toContain("Tab");
    expect(columns[1]!.keys).toContainEqual({ key: "Ctrl+K", label: "Delete To End" });
  });

  it("adds the messages and the panel where Tab can reach them", () => {
    const columns = buildHelpColumns(mode({ messages: true, panel: true }));

    expect(columns.map((column) => column.title)).toEqual(["Anywhere", "Input", "Messages", "Panel"]);
    expect(columns[0]!.keys).toContainEqual({ key: "Tab", label: "Select Message" });
    expect(columns[2]!.keys).toContainEqual({ key: "c", label: "copy" });
    expect(columns[3]!.keys).toContainEqual({ key: "x", label: "stop" });
  });
});

describe("arrangeHelpLines", () => {
  const columns = [
    { title: "Anywhere", keys: [{ key: "Ctrl+C", label: "Interrupt" }, { key: "?", label: "Toggle Help" }] },
    { title: "Input", keys: [{ key: "Enter", label: "Submit Input" }] },
  ];

  it("puts columns side by side when they fit", () => {
    const lines = arrangeHelpLines(columns, 80);

    expect(lines).toHaveLength(3);
    expect(lines[0]!.map((cell) => cell.kind === "title" && cell.text)).toEqual(["Anywhere", "Input"]);
    expect(lines[2]!.map((cell) => cell.kind)).toEqual(["key", "blank"]);
  });

  it("stacks columns that do not fit, with a blank line between", () => {
    const lines = arrangeHelpLines(columns, 24);

    expect(lines.map((line) => line.map((cell) => cell.kind).join(","))).toEqual([
      "title", "key", "key", "", "title", "key",
    ]);
  });
});
