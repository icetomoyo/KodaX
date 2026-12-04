import { describe, expect, it } from "vitest";
import { extractCurrentVersionChangelog } from "./changelog-viewer.js";

const SAMPLE_CHANGELOG = `# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- Welcome screen with centered logo and keyboard actions.
- Fullscreen diff viewer.

### Fixed

- Stale closure in keypress hooks.

## [0.7.97] - 2026-12-01

### Changed

- Unified interaction card.

## [0.7.96] - 2026-11-20

### Added

- Earlier feature.
`;

describe("changelog-viewer", () => {
  it("extracts an exact version section when present", () => {
    const section = extractCurrentVersionChangelog(SAMPLE_CHANGELOG, "v0.7.97");
    expect(section.heading).toContain("0.7.97");
    expect(section.lines.some((l) => l.text.includes("Unified interaction card"))).toBe(true);
    expect(section.lines.some((l) => l.text.includes("Earlier feature"))).toBe(false);
  });

  it("matches base semver for pre-release tags when exact rc heading is absent", () => {
    const section = extractCurrentVersionChangelog(SAMPLE_CHANGELOG, "0.7.97-rc.7");
    expect(section.heading).toContain("0.7.97");
    expect(section.lines.some((l) => l.text.includes("Unified interaction card"))).toBe(true);
  });

  it("falls back to Unreleased when the target version is not yet tagged", () => {
    const section = extractCurrentVersionChangelog(SAMPLE_CHANGELOG, "0.7.100");
    expect(section.heading).toContain("Unreleased");
    expect(section.lines.some((l) => l.text.includes("Welcome screen"))).toBe(true);
    expect(section.lines.some((l) => l.text.includes("Unified interaction card"))).toBe(false);
  });

  it("parses headings, subheadings, and bullets cleanly", () => {
    const section = extractCurrentVersionChangelog(SAMPLE_CHANGELOG, "0.7.100");
    expect(section.lines.find((l) => l.kind === "subheading")?.text).toBe("Added");
    expect(section.lines.find((l) => l.kind === "bullet")?.text).toContain("Welcome screen");
  });
});
