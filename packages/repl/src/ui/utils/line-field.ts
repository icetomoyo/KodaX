/**
 * Single-line text fields (question-card answers, quick replies, search,
 * input dialogs) edit through the prompt's TextBuffer and the prompt's key
 * meanings, so cursor keys, word jumps, paste and IME commits behave the
 * same everywhere. The field itself stays an immutable value for reducers.
 */

import type { KeyInfo } from "../types.js";
import { TextBuffer } from "./text-buffer.js";

export interface LineField {
  readonly text: string;
  /** Cursor as a UTF-16 offset into `text`. */
  readonly cursor: number;
}

export type LineEditKey = Pick<KeyInfo, "name" | "sequence" | "ctrl" | "meta" | "insertable" | "isPasted">;

export type TextEditCommand =
  | "move-home"
  | "move-end"
  | "move-word-left"
  | "move-word-right"
  | "undo"
  | "redo"
  | "kill-line-right"
  | "kill-line-left"
  | "delete-word-left";

const CTRL_COMMANDS: Readonly<Record<string, TextEditCommand>> = {
  a: "move-home",
  e: "move-end",
  z: "undo",
  y: "redo",
  k: "kill-line-right",
  u: "kill-line-left",
  w: "delete-word-left",
};

/** Modifier shortcuts shared by the prompt and every single-line field. */
export function resolveTextEditCommand(key: Pick<KeyInfo, "ctrl" | "meta" | "name">): TextEditCommand | undefined {
  if (key.meta && key.name === "backspace") return "delete-word-left";
  if ((key.ctrl || key.meta) && key.name === "left") return "move-word-left";
  if ((key.ctrl || key.meta) && key.name === "right") return "move-word-right";
  if (key.meta && !key.ctrl && key.name === "b") return "move-word-left";
  if (key.meta && !key.ctrl && key.name === "f") return "move-word-right";
  return key.ctrl ? CTRL_COMMANDS[key.name] : undefined;
}

export const EMPTY_LINE_FIELD: LineField = { text: "", cursor: 0 };

export function lineFieldFrom(text: string): LineField {
  return { text, cursor: text.length };
}

function applyCommand(buffer: TextBuffer, command: TextEditCommand): boolean {
  switch (command) {
    case "move-home": buffer.move("home"); return true;
    case "move-end": buffer.move("end"); return true;
    case "move-word-left": buffer.move("word-left"); return true;
    case "move-word-right": buffer.move("word-right"); return true;
    case "kill-line-right": buffer.killLineRight(); return true;
    case "kill-line-left": buffer.killLineLeft(); return true;
    case "delete-word-left": buffer.deleteWordLeft(); return true;
    // A field is rebuilt for every key, so it has no undo history.
    case "undo":
    case "redo":
      return false;
  }
}

function isInsertKey(key: LineEditKey): boolean {
  return (key.insertable || key.isPasted === true) && !key.ctrl && !key.meta && key.sequence.length > 0;
}

const PLAIN_EDIT_KEYS = new Set(["left", "right", "home", "end", "backspace", "delete"]);

/** True when the key edits a single-line field (see editLineField). */
export function isLineEditKey(key: LineEditKey): boolean {
  const command = resolveTextEditCommand(key);
  if (command) return command !== "undo" && command !== "redo";
  return PLAIN_EDIT_KEYS.has(key.name) || isInsertKey(key);
}

function applyKey(buffer: TextBuffer, key: LineEditKey): boolean {
  const command = resolveTextEditCommand(key);
  if (command) return applyCommand(buffer, command);
  switch (key.name) {
    case "left":
    case "right":
    case "home":
    case "end":
      buffer.move(key.name);
      return true;
    case "backspace":
      buffer.backspace();
      return true;
    case "delete":
      buffer.delete();
      return true;
  }
  if (isInsertKey(key)) {
    buffer.insert(key.sequence.replace(/\r\n|\r|\n/g, " "));
    return true;
  }
  return false;
}

/** Returns the edited field, or undefined when the key is not a text edit. */
export function editLineField(field: LineField, key: LineEditKey): LineField | undefined {
  const buffer = new TextBuffer();
  buffer.setText(field.text);
  buffer.moveToAbsoluteOffset(field.cursor);
  if (!applyKey(buffer, key)) return undefined;
  return { text: buffer.text, cursor: buffer.getAbsoluteOffset() };
}

/** Splits a field for rendering a block cursor on the character it covers. */
export function splitLineFieldAtCursor(field: LineField): { before: string; at: string; after: string } {
  const cursor = Math.max(0, Math.min(field.cursor, field.text.length));
  const rest = field.text.slice(cursor);
  const at = rest.length > 0 ? String.fromCodePoint(rest.codePointAt(0) ?? 32) : " ";
  return { before: field.text.slice(0, cursor), at, after: rest.slice(at.length) };
}
