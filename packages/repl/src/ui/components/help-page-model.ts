/**
 * What the `?` page lists (FEATURE_333 V16): one column per place keys go to,
 * built from the shortcut registry for the current screen, and how the
 * columns sit side by side or stack to fit the width.
 */
import stringWidth from "string-width";
import type { ShortcutActionId } from "../shortcuts/types.js";
import { panelHintKeys, transcriptHintKeys, type HintKey } from "../view-models/shell-chrome.js";

export interface HelpColumn {
  readonly title: string;
  readonly keys: readonly HintKey[];
}

export interface HelpPageMode {
  /** The current binding and the registry name of an action; none when it is unbound. */
  readonly shortcut: (id: ShortcutActionId) => { key: string; name: string } | undefined;
  /** Tab can select messages: a fullscreen screen with a conversation. */
  readonly messages: boolean;
  /** The task panel is on screen. */
  readonly panel: boolean;
}

const ANYWHERE: readonly ShortcutActionId[] = [
  "interrupt", "togglePermissionMode", "toggleThinking", "toggleTranscriptMode", "toggleSessions",
  "toggleTaskPanel", "newSession", "resumeSession", "quit", "cycleFocus", "showHelp",
];

const INPUT: readonly ShortcutActionId[] = [
  "submitInput", "steerInput", "newline", "acceptCompletion", "historyUp", "historyDown",
  "moveToStart", "moveToEnd", "killLineRight", "killLineLeft", "deleteWordLeft", "cancelInput",
];

function registryKeys(ids: readonly ShortcutActionId[], mode: HelpPageMode): HintKey[] {
  const keys: HintKey[] = [];
  for (const id of ids) {
    if (id === "cycleFocus" && !mode.messages && !mode.panel) continue;
    const shortcut = mode.shortcut(id);
    if (shortcut) keys.push({ key: shortcut.key, label: shortcut.name });
  }
  return keys;
}

export function buildHelpColumns(mode: HelpPageMode): HelpColumn[] {
  const columns: HelpColumn[] = [
    { title: "Anywhere", keys: registryKeys(ANYWHERE, mode) },
    { title: "Input", keys: registryKeys(INPUT, mode) },
  ];
  if (mode.messages) {
    columns.push({ title: "Messages", keys: transcriptHintKeys({ expandable: true, canFork: true, canRewind: true }) });
  }
  if (mode.panel) {
    columns.push({ title: "Panel", keys: panelHintKeys({ openable: true, stoppable: true }) });
  }
  return columns;
}

export type HelpCell =
  | { readonly kind: "title"; readonly text: string; readonly width: number }
  | { readonly kind: "key"; readonly key: string; readonly label: string; readonly keyWidth: number; readonly width: number }
  | { readonly kind: "blank"; readonly width: number };

/** Columns between two columns that sit side by side. */
export const HELP_COLUMN_GAP = 4;
const KEY_GAP = 2;

interface MeasuredColumn {
  readonly column: HelpColumn;
  readonly keyWidth: number;
  readonly width: number;
}

function measure(column: HelpColumn): MeasuredColumn {
  const keyWidth = Math.max(0, ...column.keys.map((key) => stringWidth(key.key)));
  const width = Math.max(stringWidth(column.title), ...column.keys.map((key) => keyWidth + KEY_GAP + stringWidth(key.label)));
  return { column, keyWidth, width };
}

/** Columns grouped left to right into rows that fit the width; a column wider than the width gets its own row. */
function groupToFit(columns: readonly MeasuredColumn[], width: number): MeasuredColumn[][] {
  const groups: MeasuredColumn[][] = [];
  let used = 0;
  for (const column of columns) {
    const current = groups.at(-1);
    if (current && used + HELP_COLUMN_GAP + column.width <= width) {
      current.push(column);
      used += HELP_COLUMN_GAP + column.width;
    } else {
      groups.push([column]);
      used = column.width;
    }
  }
  return groups;
}

/** The page as lines of cells: groups of columns side by side, a blank line between groups. */
export function arrangeHelpLines(columns: readonly HelpColumn[], width: number): HelpCell[][] {
  const lines: HelpCell[][] = [];
  for (const group of groupToFit(columns.map(measure), width)) {
    if (lines.length > 0) lines.push([]);
    lines.push(group.map(({ column, width: cellWidth }) => ({ kind: "title", text: column.title, width: cellWidth })));
    const depth = Math.max(...group.map(({ column }) => column.keys.length));
    for (let row = 0; row < depth; row += 1) {
      lines.push(group.map(({ column, keyWidth, width: cellWidth }): HelpCell => {
        const key = column.keys[row];
        return key ? { kind: "key", key: key.key, label: key.label, keyWidth, width: cellWidth } : { kind: "blank", width: cellWidth };
      }));
    }
  }
  return lines;
}
