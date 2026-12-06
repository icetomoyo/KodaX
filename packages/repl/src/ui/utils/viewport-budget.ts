import { calculateVisualLayout } from "./textUtils.js";
import {
  COMPLETION_VISIBLE_ROWS,
  TEXT_INPUT_CHROME_COLUMNS,
} from "../themes/layout.js";

export interface ViewportBudgetSelectRequest {
  kind: "select";
  title: string;
  options: Array<{ label: string; description?: string }>;
  buffer: string;
  error?: string;
}

export interface ViewportBudgetInputRequest {
  kind: "input";
  prompt: string;
  defaultValue?: string;
  buffer: string;
  error?: string;
}

export type ViewportBudgetUIRequest =
  | ViewportBudgetSelectRequest
  | ViewportBudgetInputRequest;

export type ViewportBudgetSurfaceMode = "inline" | "overlay";

export interface ViewportBudgetOptions {
  terminalRows: number;
  terminalWidth: number;
  windowedTranscript?: boolean;
  inputText: string;
  inputPrompt?: string;
  footerHeaderText?: string;
  activitySummary?: string;
  pendingInputSummary?: string;
  stashNoticeSummary?: string;
  notificationSummary?: string;
  workStripText?: string;
  suggestionsReserved: boolean;
  suggestionsMode?: ViewportBudgetSurfaceMode;
  /** Rows of the hint line and the compaction note around the composer. */
  statusRows: number;
  confirmPrompt?: string;
  confirmInstruction?: string;
  uiRequest?: ViewportBudgetUIRequest | null;
  dialogMode?: ViewportBudgetSurfaceMode;
  maxVisibleSelectOptions?: number;
  /** Rows of the todo summary in the footer; 0 when hidden. */
  todoSurfaceRows?: number;
  workflowSurfaceRows?: number;
  childActivitySurfaceRows?: number;
  /**
   * Whether the activityBar slot (containing the spinner + activity
   * verb + "X/N completed" counter) is rendered at all. The slot
   * always takes exactly 1 row when visible. Distinct from
   * `activitySummary` (which only reserves rows when the spinner verb
   * is present); if the plan-list counter is the ONLY part visible,
   * `activitySummary` is empty but `activityBarVisible` is still true.
   */
  activityBarVisible?: boolean;
  /** Lines of running-command output shown under the activity line. */
  activityOutputLines?: number;
  /** Rows of an active interaction card replacing the composer (FEATURE_324 U08). */
  interactionCardRows?: number;
  /** Rows of what stands in for the input box, such as the detail view's search line; 0 for none. */
  composerRows?: number;
}

export type ViewportBudgetSlotName =
  | "transcript"
  | "footer"
  | "overlay"
  | "status"
  | "task-bar";

export interface ViewportBudgetSlot {
  name: ViewportBudgetSlotName;
  rows: number;
}

export interface ViewportBudgetResult {
  messageRows: number;
  reservedBottomRows: number;
  headerRows: number;
  activityRows: number;
  pendingInputRows: number;
  stashNoticeRows: number;
  notificationRows: number;
  workStripRows: number;
  inputRows: number;
  suggestionsRows: number;
  statusRows: number;
  confirmRows: number;
  uiRequestRows: number;
  footerRows: number;
  overlayRows: number;
  visibleSelectOptions: number;
  /** Rows reserved for the todo summary in the footer (0 when hidden). */
  todoSurfaceRows: number;
  workflowSurfaceRows: number;
  childActivitySurfaceRows: number;
  slots: ViewportBudgetSlot[];
}

function wrapLineCount(text: string, width: number): number {
  const layout = calculateVisualLayout(
    text.length > 0 ? text.split("\n") : [""],
    Math.max(1, width),
    0,
    0
  );
  return Math.max(1, layout.visualLines.length);
}

/** Suggestion rows the completion list shows: at most a third of the terminal, at least two. */
export function completionListRows(terminalRows: number): number {
  return Math.max(2, Math.min(COMPLETION_VISIBLE_ROWS, Math.floor(terminalRows / 3) - 1));
}

export function calculateInputPromptRows(
  inputText: string,
  terminalWidth: number,
  prompt = ">"
): number {
  const promptWidth = prompt.length + 1;
  const availableWidth = Math.max(20, terminalWidth - TEXT_INPUT_CHROME_COLUMNS - promptWidth);
  const layout = calculateVisualLayout(
    inputText.length > 0 ? inputText.split("\n") : [""],
    availableWidth,
    0,
    0
  );

  const contentRows = Math.max(1, layout.visualLines.length);
  // TextInput renders a top border, the content block and a labelled bottom border.
  return contentRows + 2;
}

export function calculateViewportBudget(options: ViewportBudgetOptions): ViewportBudgetResult {
  const {
    terminalRows,
    terminalWidth,
    windowedTranscript = false,
    inputText,
    inputPrompt = ">",
    footerHeaderText,
    activitySummary,
    pendingInputSummary,
    stashNoticeSummary,
    notificationSummary,
    workStripText,
    suggestionsReserved,
    suggestionsMode = "inline",
    statusRows: statusRowsRaw,
    confirmPrompt,
    confirmInstruction,
    uiRequest,
    dialogMode = "inline",
    maxVisibleSelectOptions = 5,
    todoSurfaceRows: todoSurfaceRowsRaw = 0,
    workflowSurfaceRows: workflowSurfaceRowsRaw = 0,
    childActivitySurfaceRows: childActivitySurfaceRowsRaw = 0,
    activityBarVisible = false,
    activityOutputLines = 0,
    interactionCardRows = 0,
    composerRows,
  } = options;
  const todoSurfaceRows = Math.max(0, Math.floor(todoSurfaceRowsRaw));
  const workflowSurfaceRows = Math.max(0, Math.floor(workflowSurfaceRowsRaw));
  const childActivitySurfaceRows = Math.max(0, Math.floor(childActivitySurfaceRowsRaw));

  const headerRows = footerHeaderText
    ? wrapLineCount(footerHeaderText, Math.max(1, terminalWidth - 2))
    : 0;
  // FEATURE_114 v0.7.36 Slice 4 (UX bugfix v0.7.38): the activityBar
  // slot in InkREPL.tsx renders whenever EITHER the spinner verb OR
  // the plan-list / workflow counter is visible.
  //
  // The slot is a single flex-row whose children (verb text, stats tail,
  // counter) all render with `wrap="truncate"`, so it always occupies
  // EXACTLY one row when visible, regardless of verb-text length. Reserve
  // exactly 1 row to match. Measuring the verb text's wrapped height (the
  // old `max(verb-rows, 1)`) over-reserved whenever the verb wrapped at
  // the budget's full width but the real render truncated it to one line
  // (the verb shares the row with a right-aligned counter, so its actual
  // width is narrower) — that budget-vs-render divergence pushed the
  // composer + status bar up a row, most visibly during long-named
  // workflow runs.
  const activityVerbRows = activitySummary
    ? wrapLineCount(activitySummary, Math.max(1, terminalWidth - 2))
    : 0;
  // A running command's output sits under the line: `…`, then its lines.
  const activityRows = activityBarVisible
    ? 1 + (activityOutputLines > 0 ? 1 + activityOutputLines : 0)
    : activityVerbRows;
  const pendingInputRows = pendingInputSummary
    ? wrapLineCount(pendingInputSummary, Math.max(1, terminalWidth - 2))
    : 0;
  const stashNoticeRows = stashNoticeSummary
    ? wrapLineCount(stashNoticeSummary, Math.max(1, terminalWidth - 2))
    : 0;
  const notificationRows = notificationSummary
    ? wrapLineCount(notificationSummary, Math.max(1, terminalWidth - 2))
    : 0;
  const workStripRows = workStripText
    ? wrapLineCount(workStripText, Math.max(1, terminalWidth - 2))
    : 0;
  const normalizedCardRows = Math.max(0, Math.floor(interactionCardRows));
  const inputRows = normalizedCardRows > 0
    ? normalizedCardRows
    : composerRows ?? calculateInputPromptRows(inputText, terminalWidth, inputPrompt);
  const suggestionsRows = normalizedCardRows > 0 ? 0 : (suggestionsReserved ? completionListRows(terminalRows) + 1 : 0);

  const statusRows = Math.max(0, Math.floor(statusRowsRaw));

  let confirmRows = 0;
  if (confirmPrompt && confirmInstruction) {
    const innerWidth = Math.max(1, terminalWidth - 4);
    confirmRows =
      1 +
      2 +
      wrapLineCount(`[Confirm] ${confirmPrompt}`, innerWidth) +
      wrapLineCount(confirmInstruction, innerWidth);
  }

  let uiRequestRows = 0;
  let visibleSelectOptions = 0;
  if (uiRequest) {
    const innerWidth = Math.max(1, terminalWidth - 4);
    if (uiRequest.kind === "select") {
      visibleSelectOptions = Math.min(maxVisibleSelectOptions, uiRequest.options.length);
      uiRequestRows =
        1 +
        2 +
        wrapLineCount(`[Select] ${uiRequest.title}`, innerWidth) +
        uiRequest.options
          .slice(0, visibleSelectOptions)
          .reduce(
            (sum, option, index) =>
              sum +
              wrapLineCount(
                `${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ""}`,
                innerWidth
              ),
            0
          ) +
        (uiRequest.options.length > visibleSelectOptions ? 2 : 0) +
        wrapLineCount(`Choice: ${uiRequest.buffer || "(type a number)"}`, innerWidth) +
        1 +
        (uiRequest.error ? wrapLineCount(uiRequest.error, innerWidth) : 0);
    } else {
      uiRequestRows =
        1 +
        2 +
        wrapLineCount(`[Input] ${uiRequest.prompt}`, innerWidth) +
        (uiRequest.defaultValue !== undefined
          ? wrapLineCount(`Default: ${uiRequest.defaultValue}`, innerWidth)
          : 0) +
        wrapLineCount(`Value: ${uiRequest.buffer || "(type your response)"}`, innerWidth) +
        1 +
        (uiRequest.error ? wrapLineCount(uiRequest.error, innerWidth) : 0);
    }
  }

  const footerRows =
    headerRows +
    activityRows +
    workflowSurfaceRows +
    todoSurfaceRows +
    childActivitySurfaceRows +
    pendingInputRows +
    stashNoticeRows +
    notificationRows +
    inputRows +
    (suggestionsMode === "inline" ? suggestionsRows : 0) +
    (dialogMode === "inline" ? confirmRows + uiRequestRows : 0);
  const overlayRows =
    (suggestionsMode === "overlay" ? suggestionsRows : 0) +
    (dialogMode === "overlay" ? confirmRows + uiRequestRows : 0);
  const reservedBottomRows =
    footerRows + workStripRows + statusRows;
  const messageRows = Math.max(
    1,
    terminalRows - reservedBottomRows
  );
  const slots: ViewportBudgetSlot[] = [
    { name: "transcript", rows: messageRows },
    { name: "footer", rows: footerRows },
    { name: "overlay", rows: overlayRows },
    { name: "status", rows: statusRows },
    { name: "task-bar", rows: workStripRows },
  ];

  return {
    messageRows,
    reservedBottomRows,
    headerRows,
    activityRows,
    pendingInputRows,
    stashNoticeRows,
    notificationRows,
    workStripRows,
    inputRows,
    suggestionsRows,
    statusRows,
    confirmRows,
    uiRequestRows,
    footerRows,
    overlayRows,
    visibleSelectOptions,
    todoSurfaceRows,
    workflowSurfaceRows,
    childActivitySurfaceRows,
    slots,
  };
}
