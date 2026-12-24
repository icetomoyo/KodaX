/**
 * Shell chrome view-models (FEATURE_324 U06): what the top bar, the hint line
 * under the composer, the composer's corner label and the compaction note show.
 * Pure functions over `ShellStatus`; the components in `ShellChrome.tsx` draw them.
 */
import stringWidth from "string-width";
import type { ShellStatus } from "../types.js";
import type { KeyInfo } from "../types.js";
import { parseKeypress } from "../utils/keypress-parser.js";
import { SYMBOLS } from "../themes/symbols.js";
import { resolveCompactionThresholdTokens } from "../../common/compaction-display.js";

/** The compaction note appears once usage reaches this share of the trigger. */
const COMPACTION_NOTE_FROM = 0.8;

/** `950`, `9.5k`, `41k`, `1.0M` — whole thousands once the decimal stops mattering. */
export function formatShellTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 10_000) return `${Math.round(count / 1000)}k`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

export interface ContextUsageView {
  current: string;
  /** Primary denominator: effective auto-compaction trigger (falls back to physical window). */
  window?: string;
  /** Physical model context window when larger than the auto-compaction trigger. */
  maxWindow?: string;
  /** The tokens are a live worker's, in its own window. */
  worker: boolean;
  /** Set when context usage reaches warning (>=70%) or critical (>=90%) share of the effective budget. */
  tone?: "warning" | "critical";
}

const CONTEXT_WARNING_RATIO = 0.7;
const CONTEXT_CRITICAL_RATIO = 0.9;

function resolveContextTriggerTokens(
  usage: NonNullable<ShellStatus["contextUsage"]>,
): number {
  const trigger = usage.effectiveTriggerTokens ?? resolveCompactionThresholdTokens(
    usage.contextWindow,
    usage.triggerPercent,
    usage.reservedResponseTokens,
    usage.triggerTokens,
  );
  if (trigger > 0 && trigger < usage.contextWindow) return trigger;
  return usage.contextWindow;
}

export function buildContextUsageView(
  status: Pick<ShellStatus, "contextUsage" | "contextTokens">,
): ContextUsageView | undefined {
  const usage = status.contextUsage;
  if (usage && usage.contextWindow > 0) {
    const budget = resolveContextTriggerTokens(usage);
    const ratio = usage.currentTokens / budget;
    const tone: ContextUsageView["tone"] = ratio >= CONTEXT_CRITICAL_RATIO
      ? "critical"
      : ratio >= CONTEXT_WARNING_RATIO
        ? "warning"
        : undefined;
    const windowLabel = formatShellTokens(budget);
    const physicalLabel = formatShellTokens(usage.contextWindow);
    const maxWindow = budget < usage.contextWindow && physicalLabel !== windowLabel
      ? physicalLabel
      : undefined;
    return {
      current: formatShellTokens(usage.currentTokens),
      window: windowLabel,
      ...(maxWindow ? { maxWindow } : {}),
      worker: usage.scope === "worker",
      ...(tone ? { tone } : {}),
    };
  }
  const tokens = status.contextTokens;
  return tokens ? { current: formatShellTokens(tokens.currentTokens), worker: tokens.scope === "worker" } : undefined;
}

/**
 * True when the sticky user query bar already displays the same opening text as
 * the session title, so TopBar can omit the duplicate title row.
 */
export function shouldOmitTopBarTitleForStickyHeader(
  title: string | undefined,
  stickyLabel: string | undefined,
): boolean {
  if (!title || !stickyLabel) return false;
  const normTitle = title.replace(/\s+/g, " ").trim().replace(/…$/, "").trim();
  const normSticky = stickyLabel.replace(/^[❯>]\s*/, "").replace(/\s+/g, " ").trim().replace(/…$/, "").trim();
  if (!normTitle || !normSticky) return false;
  return normSticky.startsWith(normTitle) || normTitle.startsWith(normSticky);
}

/** "N% until auto-compact", from 80% of the trigger on; the trigger is a share of the window. */
export function buildCompactionNote(status: Pick<ShellStatus, "contextUsage">): string | undefined {
  const usage = status.contextUsage;
  if (!usage || usage.contextWindow <= 0) return undefined;
  const trigger = usage.effectiveTriggerTokens ?? resolveCompactionThresholdTokens(
    usage.contextWindow, usage.triggerPercent, usage.reservedResponseTokens, usage.triggerTokens);
  if (trigger <= 0 || usage.currentTokens < trigger * COMPACTION_NOTE_FROM) return undefined;
  const left = Math.max(0, Math.round(((trigger - usage.currentTokens) / trigger) * 100));
  return `${left}% until auto-compact`;
}

const LEGACY_REASONING_EFFORT: Record<string, string> = {
  auto: "auto", balanced: "medium", quick: "low", deep: "high", off: "off",
};

function hostEffort(settings: NonNullable<ShellStatus["hostSettings"]>): string | undefined {
  if (settings.effort) return settings.effort === "none" ? "off" : settings.effort;
  if (settings.reasoningMode !== undefined) return LEGACY_REASONING_EFFORT[settings.reasoningMode] ?? settings.reasoningMode;
  if (settings.thinking === undefined) return undefined;
  return settings.thinking ? "on" : "off";
}

function localEffort(status: ShellStatus): string {
  if (status.reasoningEffortLabel) return status.reasoningEffortLabel;
  if (status.effort) return status.effort === "none" ? "off" : status.effort;
  const mode = status.reasoningMode ?? (status.thinking ? "auto" : "off");
  return LEGACY_REASONING_EFFORT[mode] ?? mode;
}

/** `model · effort · permission mode [· direct]` for the composer's bottom border; Host defaults are left out. */
export function buildComposerLabel(status: ShellStatus): string {
  const settings = status.hostSettings;
  const effort = settings ? hostEffort(settings) : localEffort(status);
  const mode = settings ? settings.permissionMode : status.permissionMode;
  const toolMode = settings ? settings.toolMode : status.toolMode;
  return [
    status.model === "—" ? undefined : status.model,
    effort === "off" ? undefined : effort?.replace("->", "→"),
    mode,
    toolMode === "direct" ? "direct" : undefined,
  ].filter((part): part is string => Boolean(part)).join(" · ");
}

/** Managed round and work budget, for the right end of the activity line. */
export function buildRunMeter(status: ShellStatus): string | undefined {
  const parts: string[] = [];
  const managed = status.managedHarnessProfile
    && status.managedPhase !== "routing" && status.managedPhase !== "preflight";
  if (managed && status.managedRound && status.managedMaxRounds && status.managedRound > 1) {
    parts.push(`Round ${status.managedRound}/${status.managedMaxRounds}`);
  }
  if (managed && status.managedGlobalWorkBudget && typeof status.managedBudgetUsage === "number") {
    parts.push(`Work ${status.managedBudgetUsage}/${status.managedGlobalWorkBudget}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** `0.9s`, `45s`, `2m 05s`, `1h 04m`; tenths only while they still change the reading. */
export function formatActivityDuration(ms: number): string {
  const elapsed = Math.max(0, ms);
  if (elapsed < 10_000) return `${(Math.floor(elapsed / 100) / 10).toFixed(1)}s`;
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 60) return `${seconds}s`;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${pad(Math.floor(seconds / 60) % 60)}m`;
}

/** The step a status text names; a trailing count such as `(~2k tokens)` does not start a new step. */
export function activityStepKey(text: string): string {
  return text.replace(/\s*\([^()]*\)\s*$/, "");
}

export interface HintKey {
  key: string;
  label: string;
}

/** Between hint items, and between the notice and the first item. */
export const HINT_SEPARATOR = SYMBOLS.separator;

/** The hint drawn at a 0-based column of the hint text; none over a separator or the notice. */
export function hintAtColumn(keys: readonly HintKey[], notice: string | undefined, column: number): HintKey | undefined {
  let start = notice ? stringWidth(notice) : 0;
  for (const [index, hint] of keys.entries()) {
    if (index > 0 || notice) start += stringWidth(HINT_SEPARATOR);
    const end = start + stringWidth(`${hint.key}:${hint.label}`);
    if (column >= start && column < end) return hint;
    start = end;
  }
  return undefined;
}

const NAMED_KEY_BYTES: Record<string, string> = { enter: "\r", esc: "\x1b", tab: "\t", space: " " };
/** Combinations whose bytes are not a plain prefix on the key. */
const COMBINATION_BYTES: Record<string, string> = { "shift+tab": "\x1b[Z", "ctrl+end": "\x1b[1;5F", "↑": "\x1b[A" };

/** The bytes a terminal sends for a hint's key, as `Ctrl+O` or `Shift+Tab`; none when the hint names several keys. */
function hintKeyBytes(display: string): string | undefined {
  const combination = COMBINATION_BYTES[display.toLowerCase()];
  if (combination) return combination;
  const parts = display.length > 1 ? display.split("+") : [display];
  const base = parts.pop() ?? "";
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  if (modifiers.has("shift")) return undefined;
  const named = NAMED_KEY_BYTES[base.toLowerCase()];
  let bytes = named ?? ([...base].length === 1 ? base : undefined);
  if (bytes === undefined) return undefined;
  if (modifiers.has("ctrl")) {
    if (named) return undefined;
    const code = bytes.toLowerCase().charCodeAt(0);
    if (code >= 97 && code <= 122) bytes = String.fromCharCode(code - 96);
    else if (bytes === "\\") bytes = "\x1c";
    else return undefined;
  }
  if (modifiers.has("alt") || modifiers.has("meta")) bytes = `\x1b${bytes}`;
  return bytes;
}

/** The key event a click on a hint sends, parsed as if the terminal sent the key. */
export function hintKeyEvent(display: string): KeyInfo | undefined {
  const bytes = hintKeyBytes(display);
  return bytes === undefined ? undefined : parseKeypress(bytes);
}

export type HintShortcutId =
  | "submitInput"
  | "toggleTranscriptMode"
  | "showHelp"
  | "togglePermissionMode"
  | "interrupt"
  | "toggleSessions"
  | "toggleTaskPanel"
  | "cycleFocus";

/** `enter` → `Enter`, `Shift+tab` → `Shift+Tab`; only the first of several bindings. */
function displayKey(binding: string): string {
  const first = binding.split(" or ")[0] ?? binding;
  return first.split("+").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

/** One Ctrl+C was pressed on an idle session; a second one exits. */
export const EXIT_ARMED_HINTS: readonly HintKey[] = [{ key: "Ctrl+C", label: "again to exit" }, { key: "any key", label: "stay" }];
/** One Esc was pressed during a run; a second one soon after stops it. */
export const ESC_ARMED_HINTS: readonly HintKey[] = [{ key: "Esc", label: "again to stop" }];

/**
 * Keys the composer and the global layer offer. `binding` resolves an action to
 * the user's current binding, so a rebound key shows as rebound and an unbound
 * one is left out.
 */
export function composerHintKeys(options: {
  running: boolean;
  binding: (id: HintShortcutId) => string | undefined;
  /** The steer shortcut supported by this terminal (`Ctrl+Enter` or `Alt+Enter`). */
  steerKey?: "Ctrl+Enter" | "Alt+Enter";
  /** True when the conversation has items to inspect with Tab. */
  canFocusTranscript?: boolean;
  /** True when the right task panel is visible and reachable directly. */
  canFocusPanel?: boolean;
  /** Queued messages wait and the input is empty, so ↑ and Esc reach them. */
  queued?: boolean;
}): HintKey[] {
  const hints: HintKey[] = [];
  const addBound = (id: HintShortcutId, label: string): void => {
    const resolved = options.binding(id);
    if (resolved) hints.push({ key: displayKey(resolved), label });
  };
  if (options.running) {
    addBound("submitInput", "queue");
    if (options.steerKey) hints.push({ key: options.steerKey, label: "steer" });
    if (options.queued) hints.push({ key: "↑", label: "edit queued" }, { key: "Esc", label: "withdraw" });
    addBound("togglePermissionMode", "mode");
    addBound("interrupt", "stop");
    if (options.canFocusPanel) addBound("toggleTaskPanel", "panel");
    addBound(options.binding("toggleSessions") ? "toggleSessions" : "toggleTranscriptMode",
      options.binding("toggleSessions") ? "sessions" : "detail view");
    return hints;
  }
  addBound("submitInput", "send");
  // Tab acts on one message; Ctrl+O reads everything. Both are offered.
  if (options.canFocusTranscript) addBound("cycleFocus", "select message");
  if (options.canFocusPanel) addBound("toggleTaskPanel", "panel");
  addBound("toggleTranscriptMode", "detail view");
  addBound("toggleSessions", "sessions");
  addBound("showHelp", "shortcuts");
  return hints;
}

/** Keys for the message the transcript has selected. Enter is the primary action; Space expands. */
export function transcriptHintKeys(selected: {
  expandable?: boolean;
  expanded?: boolean;
  hasDiff?: boolean;
  canFork?: boolean;
  canRewind?: boolean;
  /** True when pressing cycleFocus advances focus from the transcript into the right task panel. */
  canFocusPanel?: boolean;
  /** Current binding label for cycling focus (defaults to `Tab`). */
  cycleFocusKey?: string;
}): HintKey[] {
  const hints: HintKey[] = [{ key: "↑↓", label: "select" }];
  const expandLabel = selected.expanded ? "collapse" : "expand";
  if (selected.hasDiff) {
    hints.push({ key: "Enter", label: "diff" });
    if (selected.expandable) hints.push({ key: "Space", label: expandLabel });
  } else if (selected.expandable) {
    hints.push({ key: "Enter", label: expandLabel });
  }
  hints.push({ key: "c", label: "copy" });
  if (selected.canFork) hints.push({ key: "f", label: "fork" });
  if (selected.canRewind) hints.push({ key: "r", label: "rewind" });
  if (selected.canFocusPanel) hints.push({ key: selected.cycleFocusKey ? displayKey(selected.cycleFocusKey) : "Tab", label: "panel" });
  hints.push({ key: "Esc", label: "input" });
  return hints;
}

/**
 * Keys of the Ctrl+O detail view. While a search is open, letters go into the
 * query, so only the keys the search reads are named.
 */
export function transcriptModeHintKeys(options: {
  searching?: boolean;
  selected: Parameters<typeof transcriptHintKeys>[0];
  /** Matches a search left behind; n/N steps through them. */
  matches: number;
  showAll: boolean;
  /** A mouse text selection is active, so Esc clears it before leaving. */
  textSelection: boolean;
}): HintKey[] {
  if (options.searching) {
    return [{ key: "↑↓", label: "match" }, { key: "Enter", label: "jump" }, { key: "Esc", label: "close" }];
  }
  return [
    ...transcriptHintKeys(options.selected).filter((hint) => hint.key !== "Esc"),
    { key: "/", label: "search" },
    ...(options.matches > 0 ? [{ key: "n/N", label: "match" }] : []),
    { key: "Ctrl+E", label: options.showAll ? "collapse" : "show all" },
    { key: "s", label: "dump" },
    { key: "Esc", label: options.textSelection ? "clear selection" : "back" },
  ];
}

/** Keys for the task panel's selected row. */
export function panelHintKeys(selected: {
  openable: boolean;
  stoppable: boolean;
  toggleable?: boolean;
  clearable?: boolean;
}): HintKey[] {
  return [
    { key: "↑↓", label: "select" },
    ...(selected.toggleable ? [{ key: "Enter", label: "toggle" }] : selected.openable ? [{ key: "Enter", label: "open" }] : []),
    ...(selected.stoppable ? [{ key: "x", label: "stop" }] : []),
    ...(selected.clearable ? [{ key: "c", label: "clear done" }] : []),
    { key: "s", label: "sessions" },
    { key: "n", label: "new" },
    { key: "Esc", label: "input" },
  ];
}

/**
 * `~/x/tank` for a path under home, other paths in full, always with `/`.
 * Separators may differ between the two (`C:/Users/me` vs `C:\Users\me`),
 * and a Windows drive path compares without case.
 */
export function tildePath(path: string, home: string): string {
  const slash = (value: string) => value.replace(/\\/g, "/");
  const root = slash(home).replace(/\/+$/, "");
  const shown = slash(path);
  if (!root) return shown;
  const windows = /^[a-z]:/i.test(root);
  const head = shown.slice(0, root.length);
  if (windows ? head.toLowerCase() !== root.toLowerCase() : head !== root) return shown;
  const rest = shown.slice(root.length);
  if (rest === "") return "~";
  return rest.startsWith("/") ? `~${rest}` : shown;
}

/** Caps a session title to at most `maxCols` display columns (default 40) with a trailing `…`. */
export function truncateTopBarTitle(title: string, maxCols = 40): string {
  if (maxCols <= 0 || !title) return "";
  if (stringWidth(title) <= maxCols) return title;
  if (maxCols === 1) return "…";
  let out = "";
  let width = 0;
  for (const ch of Array.from(title)) {
    const chWidth = stringWidth(ch);
    if (width + chWidth > maxCols - 1) break;
    out += ch;
    width += chWidth;
  }
  return `${out.trimEnd()}…`;
}
