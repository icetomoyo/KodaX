/**
 * Terminal window/tab title & OSC 7501 status controller (FEATURE_324 U15).
 *
 * Decision 19:
 * - Format: `<status> <session> · <project>` (+ ` · 另有 N 个待处理` when other
 *   sessions in the same project are waiting for the user).
 * - Icons: braille spinner when working (animated only in local fullscreen),
 *   `!` when waiting for approval/answer, `✗` after error (until next input),
 *   empty when idle.
 * - Deduplicates identical writes; SSH / tmux / inline only write on state changes.
 * - Strips control characters and Unicode bidi overrides before writing.
 * - Pushes original title on mount (CSI 22;0t) and restores on exit (CSI 23;0t),
 *   falling back to clearing the title when stack push/pop is unsupported.
 * - When OSC 7501 support is detected, reports status via OSC 7501 and omits
 *   the leading icon from the title text.
 * - Disabled entirely when `KODAX_DISABLE_TERMINAL_TITLE=1`.
 */

export type TerminalTitleStatus = "idle" | "working" | "waiting" | "error";
export type TerminalWaitingKind = "permission" | "question" | "auth";

export const BRAILLE_SPINNER_FRAMES = [
  "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏",
] as const;

export const CSI_PUSH_TITLE = "\x1b[22;0t";
export const CSI_POP_TITLE = "\x1b[23;0t";
export const OSC_7501_QUERY = "\x1b]7501;?\x1b\\";

// C0/C1 control characters and Unicode bidi/formatting overrides that can spoof tab titles.
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const WHITESPACE_CONTROL_RE = /[\t\r\n]+/g;
const BIDI_CHARS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export interface TerminalTitleFormatInput {
  readonly status: TerminalTitleStatus;
  readonly sessionTitle?: string;
  readonly projectName: string;
  readonly otherPendingCount?: number;
  readonly spinnerFrame?: number;
  readonly animateSpinner?: boolean;
  readonly osc7501Supported?: boolean;
  readonly waitingKind?: TerminalWaitingKind;
}

export function sanitizeTerminalTitleSegment(raw: string, maxLength = 48): string {
  const cleaned = raw
    .replace(WHITESPACE_CONTROL_RE, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(BIDI_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function isTerminalTitleDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.KODAX_DISABLE_TERMINAL_TITLE?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function isRemoteOrMultiplexed(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.SSH_CONNECTION
    || env.SSH_CLIENT
    || env.SSH_TTY
    || env.TMUX
    || env.STY,
  );
}

export function supportsTitleAnimation(options: {
  readonly fullscreen: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  return options.fullscreen && !isRemoteOrMultiplexed(options.env);
}

export function supportsTitleStack(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TERM === "dumb" || env.STY) return false;
  if (env.TMUX) return false;
  return true;
}

/** Detect an OSC 7501 capability query response (`ESC ] 7501 ; ? ...`). */
export function parseOsc7501Response(report: string): boolean {
  return /^\x1b\]7501;\?(?::|\x07|\x1b\\)/.test(report);
}

export function buildOsc7501Sequence(
  status: TerminalTitleStatus | "clear",
  waitingKind?: TerminalWaitingKind,
): string {
  const mappedState = status === "waiting" ? "blocked" : status;
  const parts = [`state=${mappedState}`];
  if (status === "waiting" && waitingKind) {
    parts.push(`kind=${waitingKind}`);
  }
  parts.push("app=kodax");
  return `\x1b]7501;${parts.join(":")}\x1b\\`;
}

export function buildOscTitleSequence(title: string): string {
  return `\x1b]0;${title}\x07`;
}

export function formatTerminalTitle(input: TerminalTitleFormatInput): string {
  const session = input.sessionTitle ? sanitizeTerminalTitleSegment(input.sessionTitle, 40) : "";
  const project = sanitizeTerminalTitleSegment(input.projectName || "KodaX", 32) || "KodaX";
  const core = session ? `${session} · ${project}` : project;
  const pending = input.otherPendingCount && input.otherPendingCount > 0
    ? ` · 另有 ${input.otherPendingCount} 个待处理`
    : "";

  let icon = "";
  if (!input.osc7501Supported) {
    if (input.status === "working") {
      const idx = input.animateSpinner ? Math.abs(input.spinnerFrame ?? 0) % BRAILLE_SPINNER_FRAMES.length : 0;
      icon = BRAILLE_SPINNER_FRAMES[idx]!;
    } else if (input.status === "waiting") {
      icon = "!";
    } else if (input.status === "error") {
      icon = "✗";
    }
  }

  return icon ? `${icon} ${core}${pending}` : `${core}${pending}`;
}

export interface TerminalTitleControllerOptions {
  readonly write: (sequence: string) => void;
  readonly isTTY: boolean;
  readonly fullscreen: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface TerminalTitleController {
  mount(): void;
  setOsc7501Supported(supported: boolean): void;
  update(input: Omit<TerminalTitleFormatInput, "animateSpinner" | "osc7501Supported">): void;
  dispose(): void;
}

export function createTerminalTitleController(
  options: TerminalTitleControllerOptions,
): TerminalTitleController {
  const env = options.env ?? process.env;
  const disabled = !options.isTTY || isTerminalTitleDisabled(env);
  const animate = supportsTitleAnimation({ fullscreen: options.fullscreen, env });
  const stackSupported = supportsTitleStack(env);

  let mounted = false;
  let osc7501Supported = false;
  let lastWrittenTitle: string | undefined;
  let lastWrittenOscKey: string | undefined;
  let lastInput: Omit<TerminalTitleFormatInput, "animateSpinner" | "osc7501Supported"> | undefined;

  const flush = (input: Omit<TerminalTitleFormatInput, "animateSpinner" | "osc7501Supported">): void => {
    if (disabled) return;
    lastInput = input;

    const title = formatTerminalTitle({
      ...input,
      animateSpinner: animate,
      osc7501Supported,
    });
    if (title !== lastWrittenTitle) {
      lastWrittenTitle = title;
      options.write(buildOscTitleSequence(title));
    }

    if (osc7501Supported) {
      const oscKey = `${input.status}:${input.status === "waiting" ? (input.waitingKind ?? "") : ""}`;
      if (oscKey !== lastWrittenOscKey) {
        lastWrittenOscKey = oscKey;
        options.write(buildOsc7501Sequence(input.status, input.waitingKind));
      }
    }
  };

  return {
    mount() {
      if (disabled || mounted) return;
      mounted = true;
      if (stackSupported) {
        options.write(CSI_PUSH_TITLE);
      }
    },
    setOsc7501Supported(supported: boolean) {
      if (osc7501Supported === supported) return;
      osc7501Supported = supported;
      if (lastInput) {
        flush(lastInput);
      }
    },
    update(input) {
      flush(input);
    },
    dispose() {
      if (disabled) return;
      if (osc7501Supported && lastWrittenOscKey !== "clear") {
        lastWrittenOscKey = "clear";
        options.write(buildOsc7501Sequence("clear"));
      }
      if (mounted || lastWrittenTitle !== undefined) {
        options.write(stackSupported ? CSI_POP_TITLE : buildOscTitleSequence(""));
      }
      mounted = false;
      lastWrittenTitle = undefined;
    },
  };
}
