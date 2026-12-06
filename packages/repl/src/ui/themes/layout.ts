/**
 * Spacing, panel widths and list heights the REPL surfaces share, in
 * terminal columns or rows. Size a surface here, not in its component.
 */

/** Columns a row lead takes: the `❯ ` selection marker or its blank stand-in. */
export const MARKER_COLUMNS = 2;
/** Columns between a name column and its description. */
export const COLUMN_GAP = 2;
/** Columns the composer box takes around its text: two borders and one column of padding each side. */
export const TEXT_INPUT_CHROME_COLUMNS = 4;
/** Columns a live activity row (sub-agent, workflow) gives its status symbol and label. */
export const ACTIVITY_LABEL_WIDTH = 9;

/** Fixed width of the right task panel (Decision 15). */
export const TASK_PANEL_WIDTH = 36;
/** Narrowest terminal that shows the task panel beside the main pane (Decision 15). */
export const TASK_PANEL_MIN_TERMINAL_WIDTH = 120;

/** Help menu under the composer: side padding, the spacer row above it, and its border and title rows. */
export const HELP_BAR_HORIZONTAL_PADDING = 2;
export const HELP_BAR_SPACER_ROWS = 1;

/** Overlay frame rows around its body: the title, the rule under it and the hint line. */
export const OVERLAY_CHROME_ROWS = 3;

/** Rows a list shows at once before it scrolls or folds. */
export const COMPLETION_VISIBLE_ROWS = 7;
export const DIALOG_VISIBLE_OPTIONS = 9;
export const PLAN_VISIBLE_ROWS = 6;
export const CHILD_ACTIVITY_VISIBLE_ROWS = 3;
export const SIDE_CHAT_VISIBLE_ITEMS = 16;
export const DIFF_PREVIEW_ROWS = 20;
