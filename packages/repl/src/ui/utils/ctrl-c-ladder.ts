/**
 * The Ctrl+C ladder (FEATURE_333 V05): the one decision behind every Ctrl+C
 * in the main REPL. Text goes first, then a running turn, then exit — and
 * exit needs a second press so a stray Ctrl+C never closes the session.
 */
export interface CtrlCState {
  /** A transcript text selection is showing; Ctrl+C copies it. */
  copiesSelection: boolean;
  /** The focused composer holds text. */
  composerHasText: boolean;
  /** A turn or a workflow this session owns is running. */
  running: boolean;
  /** The previous key was a Ctrl+C that asked for confirmation. */
  exitArmed: boolean;
}

export type CtrlCStep = "copy" | "clear" | "interrupt" | "arm-exit" | "exit";

export function resolveCtrlCStep(state: CtrlCState): CtrlCStep {
  if (state.copiesSelection) return "copy";
  if (state.composerHasText) return "clear";
  if (state.running) return "interrupt";
  return state.exitArmed ? "exit" : "arm-exit";
}
