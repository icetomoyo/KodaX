/**
 * Changelog loader and current-version section parser (FEATURE_324 U10).
 *
 * Reads the packaged `CHANGELOG.md` shipped with `@kodax-ai/kodax` and
 * extracts the section for the running version (falling back to `[Unreleased]`
 * or the newest tagged release when a pre-release build has no dedicated entry).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type ChangelogLineKind = "subheading" | "bullet" | "text" | "blank";

export interface ChangelogDisplayLine {
  readonly kind: ChangelogLineKind;
  readonly text: string;
}

export interface ChangelogSection {
  readonly heading: string;
  readonly lines: readonly ChangelogDisplayLine[];
}

interface RawSection {
  readonly heading: string;
  readonly tag: string;
  readonly body: string[];
}

function parseSections(markdown: string): RawSection[] {
  const sections: RawSection[] = [];
  let current: RawSection | null = null;

  for (const raw of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const headingMatch = /^##\s+(.+)$/.exec(raw.trim());
    if (headingMatch) {
      const heading = headingMatch[1]!.trim();
      const bracketMatch = /^\[([^\]]+)\]/.exec(heading);
      const tag = (bracketMatch?.[1] ?? heading.split(/\s+/)[0] ?? heading).replace(/^v/i, "").trim();
      current = { heading, tag, body: [] };
      sections.push(current);
      continue;
    }
    if (current) {
      current.body.push(raw);
    }
  }
  return sections;
}

function formatSectionBody(body: readonly string[]): ChangelogDisplayLine[] {
  const lines: ChangelogDisplayLine[] = [];
  for (const raw of body) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      if (lines.length > 0 && lines.at(-1)?.kind !== "blank") {
        lines.push({ kind: "blank", text: "" });
      }
      continue;
    }
    const sub = /^###\s+(.+)$/.exec(trimmed);
    if (sub) {
      lines.push({ kind: "subheading", text: sub[1]!.trim() });
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const indent = raw.search(/\S/);
      const prefix = indent >= 2 ? "    ◦ " : "  • ";
      lines.push({ kind: "bullet", text: `${prefix}${trimmed.replace(/^[-*]\s+/, "")}` });
      continue;
    }
    lines.push({ kind: "text", text: `  ${trimmed}` });
  }
  while (lines.at(-1)?.kind === "blank") {
    lines.pop();
  }
  return lines;
}

export function extractCurrentVersionChangelog(
  markdown: string,
  version: string,
): ChangelogSection {
  const sections = parseSections(markdown);
  const normalized = version.replace(/^v/i, "").trim();
  const baseSemver = normalized.replace(/-.+$/, "");

  const nonEmpty = (section: RawSection | undefined) =>
    section && section.body.some((line) => line.trim() !== "") ? section : undefined;

  const chosen =
    nonEmpty(sections.find((s) => s.tag.toLowerCase() === normalized.toLowerCase()))
    ?? nonEmpty(sections.find((s) => s.tag.toLowerCase() === baseSemver.toLowerCase()))
    ?? nonEmpty(sections.find((s) => s.tag.toLowerCase() === "unreleased"))
    ?? nonEmpty(sections[0]);

  if (!chosen) {
    return {
      heading: `v${normalized || "unknown"}`,
      lines: [{ kind: "text", text: "No changelog entries found for this version." }],
    };
  }

  return {
    heading: chosen.heading,
    lines: formatSectionBody(chosen.body),
  };
}

export function locateChangelogPath(startDir?: string): string | null {
  const roots: string[] = [];
  if (startDir) roots.push(startDir);
  try {
    roots.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // Ignore in environments where import.meta.url is non-file.
  }
  roots.push(process.cwd());

  const seen = new Set<string>();
  for (const root of roots) {
    let dir = path.resolve(root);
    for (let depth = 0; depth < 8; depth += 1) {
      if (!seen.has(dir)) {
        seen.add(dir);
        const candidate = path.join(dir, "CHANGELOG.md");
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export function loadCurrentVersionChangelog(version: string, startDir?: string): ChangelogSection {
  const changelogPath = locateChangelogPath(startDir);
  if (!changelogPath) {
    return {
      heading: `v${version.replace(/^v/i, "")}`,
      lines: [{ kind: "text", text: "CHANGELOG.md was not found in this installation." }],
    };
  }
  try {
    const markdown = fs.readFileSync(changelogPath, "utf8");
    return extractCurrentVersionChangelog(markdown, version);
  } catch (error) {
    return {
      heading: `v${version.replace(/^v/i, "")}`,
      lines: [{ kind: "text", text: `Failed to read CHANGELOG.md: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
}
