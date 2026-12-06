/**
 * Shell chrome view-models (FEATURE_324 U06): what the top bar, the hint line
 * under the composer, the composer's corner label and the compaction note show.
 * Pure functions over `ShellStatus`; the components in `ShellChrome.tsx` draw them.
 */
import stringWidth from "string-width";
import type { ShellStatus } from "../types.js";
import type { FocusRegion } from "../utils/focus-model.js";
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
  /** Absent when no budget matches the scope the tokens belong to. */
  window?: string;
  /** The tokens are a live worker's, in its own window. */
  worker: boolean;
}

export function buildContextUsageView(
  status: Pick<ShellStatus, "contextUsage" | "contextTokens">,
): ContextUsageView | undefined {
  const usage = status.contextUsage;
  if (usage && usage.contextWindow > 0) {
    return {
      current: formatShellTokens(usage.currentTokens),
      window: formatShellTokens(usage.contextWindow),
      worker: usage.scope === "worker",
    };
  }
  const tokens = status.contextTokens;
  return tokens ? { current: formatShellTokens(tokens.currentTokens), worker: tokens.scope === "worker" } : undefined;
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

/** `model · effort · permission mode` for the composer's bottom border; Host defaults are left out. */
export function buildComposerLabel(status: ShellStatus): string {
  const settings = status.hostSettings;
  const effort = settings ? hostEffort(settings) : localEffort(status);
  const mode = settings ? settings.permissionMode : status.permissionMode;
  return [
    status.model === "—" ? undefined : status.model,
    effort === "off" ? undefined : effort?.replace("->", "→"),
    mode,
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

export type HintShortcutId =
  | "submitInput"
  | "toggleTranscriptMode"
  | "showHelp"
  | "togglePermissionMode"
  | "interrupt"
  | "toggleSessions"
  | "cycleFocus";

const IDLE_HINTS = [["submitInput", "send"], ["toggleTranscriptMode", "detail view"], ["showHelp", "shortcuts"]] as const;
const RUNNING_HINTS = [
  ["submitInput", "queue"], ["togglePermissionMode", "mode"], ["interrupt", "stop"], ["toggleTranscriptMode", "detail view"],
] as const;

/** `enter` → `Enter`, `Shift+tab` → `Shift+Tab`; only the first of several bindings. */
function displayKey(binding: string): string {
  const first = binding.split(" or ")[0] ?? binding;
  return first.split("+").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

export type HintInteractionMode = "question" | "question_multi" | "submit" | "confirm" | "input" | "editing";

const INTERACTION_HINTS: Record<HintInteractionMode, readonly HintKey[]> = {
  question_multi: [
    { key: "Enter", label: "select" },
    { key: "Tab", label: "next" },
    { key: "←→", label: "switch" },
    { key: "Esc", label: "cancel" },
  ],
  submit: [
    { key: "Enter", label: "submit" },
    { key: "←→", label: "review" },
    { key: "Esc", label: "cancel" },
  ],
  question: [
    { key: "Enter", label: "select" },
    { key: "1-9", label: "pick" },
    { key: "Esc", label: "cancel" },
  ],
  confirm: [
    { key: "Enter", label: "confirm" },
    { key: "y", label: "allow" },
    { key: "n", label: "deny" },
    { key: "Esc", label: "cancel" },
  ],
  editing: [
    { key: "Enter", label: "submit" },
    { key: "Esc", label: "back" },
  ],
  input: [
    { key: "Enter", label: "submit" },
    { key: "Esc", label: "cancel" },
  ],
};

/**
 * Keys the hint line offers. `binding` resolves an action to the user's current
 * binding, so a rebound key shows as rebound and an unbound one is left out.
 */
export function buildHintKeys(options: {
  running: boolean;
  binding: (id: HintShortcutId) => string | undefined;
  interaction?: HintInteractionMode;
  focusRegion?: FocusRegion;
  /** The steer shortcut supported by this terminal (`Ctrl+Enter` or `Alt+Enter`). */
  steerKey?: "Ctrl+Enter" | "Alt+Enter";
  /** True when the conversation has items to inspect with Tab. */
  canFocusTranscript?: boolean;
  /** Transcript-focus affordances for the currently selected item. */
  selectedExpandable?: boolean;
  selectedExpanded?: boolean;
  selectedHasDiff?: boolean;
  selectedCanFork?: boolean;
  selectedCanRewind?: boolean;
  /** Task-panel-focus affordances for the currently selected item (FEATURE_324 U12). */
  panelSelectedOpenable?: boolean;
  panelSelectedStoppable?: boolean;
}): HintKey[] {
  if (options.interaction) {
    return [...INTERACTION_HINTS[options.interaction]];
  }
  if (options.focusRegion === "transcript") {
    const hints: HintKey[] = [{ key: "↑↓", label: "select" }];
    if (options.selectedHasDiff && options.selectedExpanded) {
      hints.push({ key: "Enter", label: "diff" });
      if (options.selectedExpandable) hints.push({ key: "Space", label: "collapse" });
    } else if (options.selectedExpandable) {
      hints.push({ key: "Enter", label: options.selectedExpanded ? "collapse" : "expand" });
      if (options.selectedHasDiff) hints.push({ key: "d", label: "diff" });
    } else if (options.selectedHasDiff) {
      hints.push({ key: "Enter", label: "diff" });
    }
    hints.push({ key: "c", label: "copy" });
    if (options.selectedCanFork) hints.push({ key: "f", label: "fork" });
    if (options.selectedCanRewind) hints.push({ key: "r", label: "rewind" });
    hints.push({ key: "Esc", label: "input" });
    return hints;
  }
  if (options.focusRegion === "panel") {
    const hints: HintKey[] = [{ key: "↑↓", label: "select" }];
    if (options.panelSelectedOpenable !== false) {
      hints.push({ key: "Enter", label: "open" });
    }
    if (options.panelSelectedStoppable) {
      hints.push({ key: "x", label: "stop" });
    }
    hints.push({ key: "n", label: "new" });
    hints.push({ key: "Esc", label: "input" });
    return hints;
  }
  const addBound = (target: HintKey[], id: HintShortcutId, label: string): void => {
    const resolved = options.binding(id);
    if (resolved) target.push({ key: displayKey(resolved), label });
  };
  if (options.running) {
    const hints: HintKey[] = [];
    addBound(hints, "submitInput", "queue");
    if (options.steerKey) hints.push({ key: options.steerKey, label: "steer" });
    addBound(hints, "togglePermissionMode", "mode");
    addBound(hints, "interrupt", "stop");
    if (options.binding("toggleSessions")) addBound(hints, "toggleSessions", "sessions");
    else addBound(hints, "toggleTranscriptMode", "detail view");
    return hints;
  }
  if (options.canFocusTranscript || options.binding("toggleSessions")) {
    const hints: HintKey[] = [];
    addBound(hints, "submitInput", "send");
    // Tab acts on one message; Ctrl+O reads everything. Both are offered.
    if (options.canFocusTranscript) addBound(hints, "cycleFocus", "select message");
    addBound(hints, "toggleTranscriptMode", "detail view");
    if (options.binding("toggleSessions")) addBound(hints, "toggleSessions", "sessions");
    addBound(hints, "showHelp", "shortcuts");
    return hints;
  }
  return (options.running ? RUNNING_HINTS : IDLE_HINTS).flatMap(([id, label]) => {
    const binding = options.binding(id);
    return binding ? [{ key: displayKey(binding), label }] : [];
  });
}

/**
 * `~/x/tank` for a path under home; other paths unchanged. Separators may
 * differ between the two (`C:/Users/me` vs `C:\Users\me`), and a Windows
 * drive path compares without case.
 */
export function tildePath(path: string, home: string): string {
  const slash = (value: string) => value.replace(/\\/g, "/");
  const root = slash(home).replace(/\/+$/, "");
  if (!root) return path;
  const windows = /^[a-z]:/i.test(root);
  const head = slash(path).slice(0, root.length);
  if (windows ? head.toLowerCase() !== root.toLowerCase() : head !== root) return path;
  const rest = path.slice(root.length);
  if (rest === "") return "~";
  return rest.startsWith("/") || rest.startsWith("\\") ? `~${rest}` : path;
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
