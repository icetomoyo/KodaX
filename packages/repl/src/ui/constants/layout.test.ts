import { describe, expect, it } from "vitest";
import { buildHelpMenuSections, resolveShortcutBindingLabel } from "./layout.js";

describe("help menu layout", () => {
  it("names the provider and Session on the ? page", () => {
    const sections = buildHelpMenuSections({ provider: "deepseek", model: "deepseek-flash", sessionId: "s-1" });
    expect(sections.at(-1)).toEqual({ id: "session", title: "Session", items: [
      { id: "provider", label: "deepseek/deepseek-flash" },
      { id: "session-id", label: "session s-1" },
      { id: "status", label: "/status for the rest" },
    ] });
    expect(buildHelpMenuSections().some((section) => section.id === "session")).toBe(false);
  });

  it("resolves the default bindings the hint line shows", () => {
    expect(resolveShortcutBindingLabel("toggleTranscriptMode")).toBe("Ctrl+O");
    expect(resolveShortcutBindingLabel("showHelp")).toBe("?");
  });

  it("keeps the help menu focused on high-signal shortcuts", () => {
    const helpSections = buildHelpMenuSections();
    const editingSection = helpSections.find((section) => section.id === "editing");
    const flattenedLabels = helpSections.flatMap((section) => section.items.map((item) => item.label));

    expect(editingSection?.items.some((item) => item.label.includes("Ctrl+K"))).toBe(true);
    expect(flattenedLabels.some((label) => label === "Backspace Backspace")).toBe(false);
    expect(flattenedLabels.some((label) => label === "Delete Delete")).toBe(false);
    expect(flattenedLabels.some((label) => label === "Left Move Left")).toBe(false);
    expect(flattenedLabels.some((label) => label === "Right Move Right")).toBe(false);
  });
});
