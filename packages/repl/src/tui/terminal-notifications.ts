/**
 * Out-of-focus desktop notifications via OSC 9 / BEL (FEATURE_324 U15).
 *
 * Decision 20:
 * - Uses OSC 9 when supported, falling back to BEL (`\x07`).
 * - Only emits when the terminal is known to be unfocused (terminals that do
 *   not report focus are treated as focused — prefer silence over noise).
 * - Approvals take priority over completion notifications and wait ~6s before
 *   firing so fast local interactions never spam the desktop.
 * - Wraps escape sequences in tmux DCS passthrough when running under tmux.
 */

import { sanitizeTerminalTitleSegment } from "./terminal-title.js";

export const APPROVAL_NOTIFICATION_DELAY_MS = 6_000;
export const BEL_SEQUENCE = "\x07";

const OSC9_TERM_PROGRAMS = new Set([
  "iterm.app",
  "wezterm",
  "ghostty",
  "vscode",
  "rio",
  "hyper",
  "tabby",
  "alacritty",
]);

export function supportsOsc9(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || env.GHOSTTY_RESOURCES_DIR) {
    return true;
  }
  const termProgram = env.TERM_PROGRAM?.trim().toLowerCase();
  if (termProgram && OSC9_TERM_PROGRAMS.has(termProgram)) {
    return true;
  }
  const term = env.TERM?.trim().toLowerCase() ?? "";
  return term.includes("kitty") || term.includes("ghostty") || term.includes("wezterm") || term.includes("foot");
}

export function wrapTmuxPassthrough(
  sequence: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!env.TMUX) return sequence;
  return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

export function buildDesktopNotificationSequence(
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!supportsOsc9(env)) {
    return BEL_SEQUENCE;
  }
  const clean = sanitizeTerminalTitleSegment(message, 120) || "KodaX needs your attention";
  return wrapTmuxPassthrough(`\x1b]9;${clean}\x07`, env);
}

export interface TerminalNotificationControllerOptions {
  readonly write: (sequence: string) => void;
  readonly isTTY: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly approvalDelayMs?: number;
}

export interface TerminalNotificationController {
  onFocusChange(focused: boolean): void;
  scheduleApproval(message: string): void;
  cancelApproval(): void;
  notifyCompleted(message: string): void;
  notifyError(message: string): void;
  dispose(): void;
}

export function createTerminalNotificationController(
  options: TerminalNotificationControllerOptions,
): TerminalNotificationController {
  const env = options.env ?? process.env;
  const approvalDelayMs = options.approvalDelayMs ?? APPROVAL_NOTIFICATION_DELAY_MS;

  // Treat unknown focus state as focused ("宁可漏发不打扰").
  let focusSupported = false;
  let focused = true;
  let approvalTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalActive = false;

  const isUnfocused = (): boolean => options.isTTY && focusSupported && !focused;

  const clearApprovalTimer = (): void => {
    if (approvalTimer !== null) {
      clearTimeout(approvalTimer);
      approvalTimer = null;
    }
  };

  const emit = (message: string): void => {
    if (!isUnfocused()) return;
    options.write(buildDesktopNotificationSequence(message, env));
  };

  return {
    onFocusChange(nextFocused: boolean) {
      focusSupported = true;
      focused = nextFocused;
      if (nextFocused) {
        clearApprovalTimer();
      }
    },
    scheduleApproval(message: string) {
      approvalActive = true;
      clearApprovalTimer();
      if (!options.isTTY) return;
      approvalTimer = setTimeout(() => {
        approvalTimer = null;
        if (approvalActive && isUnfocused()) {
          emit(message);
        }
      }, approvalDelayMs);
    },
    cancelApproval() {
      approvalActive = false;
      clearApprovalTimer();
    },
    notifyCompleted(message: string) {
      if (approvalActive) return;
      emit(message);
    },
    notifyError(message: string) {
      if (approvalActive) return;
      emit(message);
    },
    dispose() {
      approvalActive = false;
      clearApprovalTimer();
    },
  };
}
