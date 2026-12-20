/**
 * useInputHistory - Input history management Hook - 输入历史管理 Hook
 *
 * Manages command history, supports up/down arrow navigation.
 *
 * Module-scoped history store: the entries array lives at module scope so it
 * survives PromptComposer unmount+remount (triggered e.g. by Ctrl+O transcript
 * toggle in InkREPL). historyIndex / tempInput remain component-scoped so the
 * nav cursor resets on remount, matching pre-existing user-visible behavior.
 *
 * Design: docs/features/v0.7.21.md FEATURE_077.
 *
 * Issue 121 extension: each entry may carry a `pastedContents` snapshot so
 * recalled prompts containing `[Pasted text #N]` placeholders still expand
 * to their original content when resubmitted. The module-scoped store keeps
 * pasted content references alive across composer remounts within a session.
 */

import { useCallback, useRef } from "react";
import type { HistoryEntry } from "../types.js";
import type { PastedContent } from "../utils/paste-store.js";

// Module-scoped history: survives component unmount/remount within the REPL
// process. See FEATURE_077.
const historyStore: HistoryEntry[] = [];
let activeSessionId: string | undefined;
let historySessionEpoch = 0;
let historyPrependedInEpoch = 0;

/** Test-only helper — resets the module-scoped history store between tests. */
export function __resetInputHistoryForTesting(): void {
  historyStore.length = 0;
  activeSessionId = undefined;
  historySessionEpoch += 1;
  historyPrependedInEpoch = 0;
}

/** Test-only helper — snapshot the current history store. */
export function __snapshotInputHistoryForTesting(): HistoryEntry[] {
  return historyStore.map((e) => ({
    text: e.text,
    timestamp: e.timestamp,
    pastedContents: e.pastedContents ? [...e.pastedContents] : undefined,
  }));
}

/**
 * Extract non-empty, consecutively deduplicated user prompt strings from
 * Host view items or REPL history items in chronological order.
 */
export function extractUserInputHistoryTexts(
  items: readonly { readonly type: string; readonly text?: string }[],
): string[] {
  const result: string[] = [];
  for (const item of items) {
    if (item.type !== "user" || typeof item.text !== "string") continue;
    if (!item.text.trim()) continue;
    if (result[result.length - 1] !== item.text) {
      result.push(item.text);
    }
  }
  return result;
}

/**
 * Compute how many trailing entries of `prefix` already match the leading
 * entries of `existing` so background history backfill never duplicates turns.
 */
function findOverlapCount(prefix: readonly string[], existing: readonly HistoryEntry[]): number {
  const maxOverlap = Math.min(prefix.length, existing.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matches = true;
    for (let i = 0; i < overlap; i += 1) {
      if (prefix[prefix.length - overlap + i] !== existing[i]?.text) {
        matches = false;
        break;
      }
    }
    if (matches) return overlap;
  }
  return 0;
}

export interface HydrateSessionInputHistoryOptions {
  /** Prepend earlier prompts ahead of current entries while preserving live entries and cursor position. */
  readonly prepend?: boolean;
  readonly maxSize?: number;
}

/**
 * Hydrate the module-scoped input history for a resumed or switched session.
 *
 * - Switching to a new `sessionId` resets the store and seeds it with `userTexts`.
 * - For the active session, `prepend: true` (or initial view hydration when entries
 *   already exist) merges earlier prompts ahead of existing entries without losing
 *   live `pastedContents` or shifting an active Up/Down recall cursor.
 */
export function hydrateSessionInputHistory(
  sessionId: string,
  userTexts: readonly string[],
  options: HydrateSessionInputHistoryOptions = {},
): void {
  const maxSize = options.maxSize ?? 1000;
  const normalized: string[] = [];
  for (const text of userTexts) {
    if (!text.trim()) continue;
    if (normalized[normalized.length - 1] !== text) {
      normalized.push(text);
    }
  }

  if (activeSessionId !== sessionId) {
    activeSessionId = sessionId;
    historySessionEpoch += 1;
    historyPrependedInEpoch = 0;
    historyStore.length = 0;
    const bounded = normalized.length > maxSize ? normalized.slice(normalized.length - maxSize) : normalized;
    const now = Date.now();
    for (const text of bounded) {
      historyStore.push({ text, timestamp: now });
    }
    return;
  }

  if (normalized.length === 0) return;

  if (historyStore.length === 0) {
    const bounded = normalized.length > maxSize ? normalized.slice(normalized.length - maxSize) : normalized;
    const now = Date.now();
    for (const text of bounded) {
      historyStore.push({ text, timestamp: now });
    }
    return;
  }

  if (options.prepend !== true) return;

  const overlap = findOverlapCount(normalized, historyStore);
  const toPrependTexts = normalized.slice(0, normalized.length - overlap);
  if (toPrependTexts.length === 0) return;

  const capacity = Math.max(0, maxSize - historyStore.length);
  if (capacity === 0) return;
  const boundedPrepend = toPrependTexts.length > capacity
    ? toPrependTexts.slice(toPrependTexts.length - capacity)
    : toPrependTexts;
  const now = Date.now();
  const prependedEntries: HistoryEntry[] = boundedPrepend.map((text) => ({ text, timestamp: now }));
  historyStore.unshift(...prependedEntries);
  historyPrependedInEpoch += prependedEntries.length;
}

export interface AddHistoryOptions {
  pastedContents?: PastedContent[];
}

export interface UseInputHistoryOptions {
  sessionId?: string;
  maxSize?: number;
  onSave?: (entry: HistoryEntry) => void;
}

export interface UseInputHistoryReturn {
  add: (text: string, options?: AddHistoryOptions) => void;
  navigateUp: () => HistoryEntry | null;
  navigateDown: () => HistoryEntry | null;
  reset: () => void;
  saveTempInput: (text: string) => void;
}

export function useInputHistory(options: UseInputHistoryOptions = {}): UseInputHistoryReturn {
  const { sessionId, maxSize = 1000, onSave } = options;
  const historyIndexRef = useRef<number>(-1);
  const tempInputRef = useRef<string>("");
  const lastSessionIdRef = useRef<string | undefined>(sessionId);
  const syncedEpochRef = useRef<number>(historySessionEpoch);
  const syncedPrependedRef = useRef<number>(historyPrependedInEpoch);

  if (lastSessionIdRef.current !== sessionId) {
    lastSessionIdRef.current = sessionId;
    historyIndexRef.current = -1;
    tempInputRef.current = "";
    syncedEpochRef.current = historySessionEpoch;
    syncedPrependedRef.current = historyPrependedInEpoch;
  }

  const syncNavigationCursor = useCallback(() => {
    if (syncedEpochRef.current !== historySessionEpoch) {
      historyIndexRef.current = -1;
      tempInputRef.current = "";
      syncedEpochRef.current = historySessionEpoch;
      syncedPrependedRef.current = historyPrependedInEpoch;
      return;
    }
    const delta = historyPrependedInEpoch - syncedPrependedRef.current;
    if (delta > 0) {
      if (historyIndexRef.current >= 0) {
        historyIndexRef.current = Math.min(historyStore.length - 1, historyIndexRef.current + delta);
      }
      syncedPrependedRef.current = historyPrependedInEpoch;
    }
  }, []);

  const add = useCallback(
    (text: string, addOptions?: AddHistoryOptions) => {
      if (!text.trim()) return;
      if (sessionId !== undefined && activeSessionId !== sessionId) {
        activeSessionId = sessionId;
        historySessionEpoch += 1;
        historyPrependedInEpoch = 0;
        historyStore.length = 0;
      }

      const lastEntry = historyStore[historyStore.length - 1];
      if (lastEntry?.text !== text) {
        const entry: HistoryEntry = {
          text,
          timestamp: Date.now(),
          ...(addOptions?.pastedContents && addOptions.pastedContents.length > 0
            ? { pastedContents: [...addOptions.pastedContents] }
            : {}),
        };
        historyStore.push(entry);
        if (historyStore.length > maxSize) {
          historyStore.splice(0, historyStore.length - maxSize);
        }
        onSave?.(entry);
      }

      historyIndexRef.current = -1;
      tempInputRef.current = "";
      syncedEpochRef.current = historySessionEpoch;
      syncedPrependedRef.current = historyPrependedInEpoch;
    },
    [sessionId, maxSize, onSave]
  );

  const navigateUp = useCallback((): HistoryEntry | null => {
    syncNavigationCursor();
    if (historyStore.length === 0) return null;

    if (historyIndexRef.current === -1) {
      historyIndexRef.current = historyStore.length - 1;
      return historyStore[historyIndexRef.current] ?? null;
    }

    if (historyIndexRef.current > 0) {
      historyIndexRef.current--;
      return historyStore[historyIndexRef.current] ?? null;
    }

    return null;
  }, [syncNavigationCursor]);

  const navigateDown = useCallback((): HistoryEntry | null => {
    syncNavigationCursor();
    if (historyIndexRef.current === -1) return null;

    if (historyIndexRef.current < historyStore.length - 1) {
      historyIndexRef.current++;
      return historyStore[historyIndexRef.current] ?? null;
    }

    // Reached the bottom: return to the user's saved draft (may be empty
    // string, but never null — matches Gemini CLI / OpenCode convention).
    historyIndexRef.current = -1;
    return { text: tempInputRef.current, timestamp: Date.now() };
  }, [syncNavigationCursor]);

  const reset = useCallback(() => {
    historyIndexRef.current = -1;
    tempInputRef.current = "";
    syncedEpochRef.current = historySessionEpoch;
    syncedPrependedRef.current = historyPrependedInEpoch;
  }, []);

  const saveTempInput = useCallback((text: string) => {
    syncNavigationCursor();
    if (historyIndexRef.current === -1) {
      tempInputRef.current = text;
    }
  }, [syncNavigationCursor]);

  return { add, navigateUp, navigateDown, reset, saveTempInput };
}
