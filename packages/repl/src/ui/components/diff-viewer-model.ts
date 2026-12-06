/**
 * Fullscreen diff viewer data model and keyboard reducer (FEATURE_324 U11).
 *
 * Pure functions over `HistoryItem` / `ToolCall` so unit tests can verify
 * Edited-digest extraction, full diff expansion, new-file synthesis, file
 * switching, and scrolling without Ink rendering overhead.
 */

import * as path from "node:path";
import type { HistoryItem, KeyInfo, ToolCall } from "../types.js";
import { buildDiffRows, buildWriteRows, type DiffRowKind } from "../utils/diff-rows.js";
import {
  classifyTool,
  displayPath,
  fileChanges,
  groupToolDigests,
  transcriptPathRoot,
} from "../utils/tool-digest.js";
import { readToolInputField, readWriteContent } from "../utils/tool-display.js";
import { reduceListScroll, resolveListKey } from "./list-scroll.js";

export type DiffViewerRowKind = DiffRowKind | "file-header" | "blank";

export interface DiffViewerDisplayRow {
  readonly key: string;
  readonly kind: DiffViewerRowKind;
  readonly text: string;
  readonly stats?: string;
}

export interface DiffViewerFile {
  readonly path: string;
  readonly displayPath: string;
  readonly url: string;
  readonly added: number;
  readonly removed: number;
  readonly rows: readonly DiffViewerDisplayRow[];
}

export interface DiffViewerDocument {
  readonly files: readonly DiffViewerFile[];
  readonly totalAdded: number;
  readonly totalRemoved: number;
}

export interface DiffViewerState {
  readonly activeFileIndex: number;
  readonly scrollOffset: number;
  readonly viewAll: boolean;
}

export type DiffViewerKeyResult =
  | { readonly type: "none" }
  | { readonly type: "close" }
  | { readonly type: "update"; readonly state: DiffViewerState };

const EDIT_RESULT_PATH = /^(?:File (?:edited|created|updated|written)|Content inserted after anchor in):\s+(.+?)(?:\s+\([^)]*\))?$/im;

function resolveToolPath(tool: ToolCall): string | undefined {
  const output = typeof tool.output === "string" ? tool.output : "";
  return readToolInputField(tool.input ?? tool.inputText, "path", "file_path")
    ?? EDIT_RESULT_PATH.exec(output)?.[1];
}

function formatLineStats(added: number, removed: number): string {
  return [added > 0 ? `+${added}` : "", removed > 0 ? `-${removed}` : ""].filter(Boolean).join(" ");
}

function synthesizeWriteRows(content: string, keyPrefix: string): DiffViewerDisplayRow[] {
  return buildWriteRows(content, { showAll: true }).rows.map((row, index) => ({
    key: `${keyPrefix}-w-${index}`,
    kind: row.kind,
    text: row.text,
  }));
}

function buildRowsForEditTool(tool: ToolCall, keyPrefix: string): DiffViewerDisplayRow[] {
  const output = typeof tool.output === "string" ? tool.output : "";
  const parsed = output.trim() ? buildDiffRows(output, { showAll: true }) : null;
  if (parsed && parsed.rows.length > 0) {
    return parsed.rows.map((row, index) => ({
      key: `${keyPrefix}-d-${index}`,
      kind: row.kind,
      text: row.text,
    }));
  }
  const content = readWriteContent(tool);
  if (content !== undefined) {
    return synthesizeWriteRows(content, keyPrefix);
  }
  const fallbackLines = output.trim()
    ? output.trim().split(/\r?\n/)
    : ["(no diff output recorded)"];
  return fallbackLines.map((line, index) => ({
    key: `${keyPrefix}-n-${index}`,
    kind: "note",
    text: line,
  }));
}

/**
 * Find the Edited digest that `selectedItemId` belongs to and return all its
 * edit tool calls (matching the adjacent-`tool_group` collapsing used in
 * `transcript-layout.ts`). Returns `[]` for non-Edited items.
 */
export function extractEditedDigestTools(
  items: readonly HistoryItem[],
  selectedItemId: string | undefined,
): ToolCall[] {
  if (!selectedItemId) return [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.type !== "tool_group") continue;

    const toolSources = new Map<ToolCall, string>();
    const tools: ToolCall[] = [];
    let end = i;
    while (end < items.length && items[end]!.type === "tool_group") {
      const group = items[end]!;
      if (group.type !== "tool_group") break;
      for (const tool of group.tools) {
        tools.push(tool);
        toolSources.set(tool, group.id);
      }
      end += 1;
    }
    i = end - 1;

    const digests = groupToolDigests(tools);
    for (const digest of digests) {
      if (digest.kind !== "change") continue;
      const memberIds = new Set(digest.tools.map((tool) => toolSources.get(tool)));
      if (!memberIds.has(selectedItemId)) continue;
      const editTools = digest.tools.filter((tool) => classifyTool(tool.name) === "edit");
      if (editTools.length > 0) {
        return editTools;
      }
    }
  }
  return [];
}

/**
 * Build a multi-file fullscreen diff document from one Edited digest's edit
 * tools. Multiple edits to the same file are merged in touch order.
 */
export function buildDiffViewerDocument(tools: readonly ToolCall[]): DiffViewerDocument | null {
  const editTools = tools.filter((tool) => classifyTool(tool.name) === "edit");
  if (editTools.length === 0) return null;

  const statsByKey = new Map<string, { added: number; removed: number }>();
  const root = transcriptPathRoot();
  for (const change of fileChanges(editTools)) {
    statsByKey.set(path.resolve(root, change.path), {
      added: change.added,
      removed: change.removed,
    });
  }

  const filesByKey = new Map<string, { path: string; rows: DiffViewerDisplayRow[] }>();
  editTools.forEach((tool, toolIndex) => {
    const rawPath = resolveToolPath(tool) ?? `file-${toolIndex + 1}`;
    const key = path.resolve(root, rawPath);
    const rows = buildRowsForEditTool(tool, `${tool.id || toolIndex}`);
    const existing = filesByKey.get(key);
    if (existing) {
      existing.rows.push(
        { key: `${tool.id || toolIndex}-sep`, kind: "blank", text: "" },
        ...rows,
      );
    } else {
      filesByKey.set(key, { path: rawPath, rows });
    }
  });

  const files: DiffViewerFile[] = [];
  for (const [key, entry] of filesByKey.entries()) {
    const shown = displayPath(entry.path);
    const stat = statsByKey.get(key);
    const added = stat?.added ?? entry.rows.filter((r) => r.kind === "add").length;
    const removed = stat?.removed ?? entry.rows.filter((r) => r.kind === "remove").length;
    files.push({
      path: entry.path,
      displayPath: shown.text,
      url: shown.url,
      added,
      removed,
      rows: entry.rows,
    });
  }

  if (files.length === 0) return null;

  return {
    files,
    totalAdded: files.reduce((sum, file) => sum + file.added, 0),
    totalRemoved: files.reduce((sum, file) => sum + file.removed, 0),
  };
}

/**
 * Flatten the current view (active file or all files) into display rows.
 */
export function buildDiffViewerVisibleRows(
  doc: DiffViewerDocument,
  state: DiffViewerState,
): DiffViewerDisplayRow[] {
  if (!state.viewAll) {
    const file = doc.files[Math.max(0, Math.min(state.activeFileIndex, doc.files.length - 1))];
    return file ? [...file.rows] : [];
  }

  const combined: DiffViewerDisplayRow[] = [];
  doc.files.forEach((file, index) => {
    if (index > 0) {
      combined.push({ key: `all-gap-${index}`, kind: "blank", text: "" });
    }
    combined.push({
      key: `all-header-${index}`,
      kind: "file-header",
      text: file.displayPath,
      stats: formatLineStats(file.added, file.removed),
    });
    combined.push(...file.rows);
  });
  return combined;
}

/**
 * Pure keyboard reducer for the fullscreen diff viewer: the shared list keys
 * scroll the body; file switching and the all-files view are its own keys.
 */
export function resolveDiffViewerKeyAction(
  key: KeyInfo,
  state: DiffViewerState,
  fileCount: number,
  rowCount: number,
  viewport: number,
): DiffViewerKeyResult {
  const listKey = resolveListKey(key);
  if (listKey?.type === "close") {
    return { type: "close" };
  }
  if (listKey) {
    const scrolled = reduceListScroll({ count: rowCount, viewport, offset: state.scrollOffset }, listKey);
    return { type: "update", state: { ...state, scrollOffset: scrolled.offset } };
  }

  if (!key.ctrl && !key.meta) {
    if (fileCount > 1) {
      if (key.name === "a") {
        return {
          type: "update",
          state: { ...state, viewAll: !state.viewAll, scrollOffset: 0 },
        };
      }
      if (key.name === "right" || (key.name === "tab" && !key.shift)) {
        return {
          type: "update",
          state: {
            activeFileIndex: (state.activeFileIndex + 1) % fileCount,
            scrollOffset: 0,
            viewAll: false,
          },
        };
      }
      if (key.name === "left" || (key.name === "tab" && key.shift)) {
        return {
          type: "update",
          state: {
            activeFileIndex: (state.activeFileIndex - 1 + fileCount) % fileCount,
            scrollOffset: 0,
            viewAll: false,
          },
        };
      }
      if (/^[1-9]$/.test(key.sequence)) {
        const index = Number(key.sequence) - 1;
        if (index < fileCount) {
          return {
            type: "update",
            state: { activeFileIndex: index, scrollOffset: 0, viewAll: false },
          };
        }
      }
    }
  }

  return { type: "none" };
}
