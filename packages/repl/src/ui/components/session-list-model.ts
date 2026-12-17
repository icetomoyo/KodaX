/**
 * Pure view-model for the Session List pane (`Ctrl+\` / `Ctrl+G`, FEATURE_324 U17).
 *
 * Groups live Host sessions into "Needs you" (always top), "Running", and "Idle",
 * filters out side chats and archived sessions, defaults to the current project
 * with an all-projects toggle, and builds concrete interaction previews for
 * direct approval/reply when a pending session is highlighted.
 */
import type {
  ClientInteraction,
  ClientInteractionResponse,
  ClientSession,
} from "@kodax-ai/coding/client-contract";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type { ClientHostDocument } from "../client-plane.js";
import { OVERLAY_CHROME_ROWS } from "../themes/index.js";
import { tildePath, truncateTopBarTitle, type HintKey } from "../view-models/shell-chrome.js";
import { toPlainTextLine } from "../utils/strip-ansi.js";

export type SessionListGroup = "needs_you" | "running" | "idle";

export interface SessionQuickAction {
  readonly key: string;
  readonly label: string;
  readonly response: ClientInteractionResponse;
}

export interface SessionInteractionPreview {
  readonly requestId: string;
  readonly kind: ClientInteraction["kind"];
  readonly headline: string;
  readonly detail?: string;
  /** What is being approved (the plan, the command), shown whole above the actions. */
  readonly body?: readonly string[];
  readonly actions: readonly SessionQuickAction[];
  /** True when the preview accepts direct free-text replies into this interaction. */
  readonly acceptsTextReply: boolean;
}

export interface SessionListItem {
  readonly session: ClientSession;
  readonly group: SessionListGroup;
  readonly isCurrent: boolean;
  readonly title: string;
  readonly cwdLabel: string;
  readonly timeLabel: string;
  readonly summaryText: string;
  readonly interactionPreview?: SessionInteractionPreview;
}

export interface SessionListModel {
  readonly totalCount: number;
  /** Total visible sessions before applying `filterQuery`. */
  readonly unfilteredCount?: number;
  readonly needsYou: readonly SessionListItem[];
  readonly running: readonly SessionListItem[];
  readonly idle: readonly SessionListItem[];
  /** Flat ordered rows matching visual order (`needsYou` → `running` → `idle`). */
  readonly rows: readonly SessionListItem[];
  readonly showAllProjects: boolean;
}

/** Normalizes paths across platforms for project equality comparison. */
export function normalizeProjectPath(value: string | undefined): string {
  if (!value) return "";
  const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(slashed) ? slashed.toLowerCase() : slashed;
}

function sessionProjectRoot(session: ClientSession): string {
  return normalizeProjectPath(session.gitRoot || session.workspaceRoot || session.executionCwd);
}

/** Formats an elapsed timestamp as `now`, `2m`, `1h`, or `3d`. */
export function formatRelativeTime(timestampMs: number | undefined, now: number): string {
  if (timestampMs === undefined || !Number.isFinite(timestampMs)) return "";
  const diffSec = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

/**
 * Decision 16: a session can be approved from the list only while the preview shows what is
 * being approved. Content longer than this opens in the full card instead.
 */
export const SESSION_PREVIEW_BODY_MAX_LINES = 8;

/** Another Session's request is untrusted text; only plain lines reach the terminal. */
function plainPreview(preview: SessionInteractionPreview): SessionInteractionPreview {
  return {
    ...preview,
    headline: toPlainTextLine(preview.headline),
    ...(preview.detail !== undefined ? { detail: toPlainTextLine(preview.detail) } : {}),
    ...(preview.body !== undefined ? { body: preview.body.map(toPlainTextLine) } : {}),
    actions: preview.actions.map(action => ({ ...action, label: toPlainTextLine(action.label) })),
  };
}

function buildInteractionPreview(interaction: ClientInteraction): SessionInteractionPreview {
  if (interaction.kind === "permission") {
    const opts = interaction.options;
    const content = (opts.plan ?? opts.inputPreview ?? "").replace(/\r\n?/g, "\n").trimEnd();
    const lines = content ? content.split("\n") : [];
    if (lines.length > SESSION_PREVIEW_BODY_MAX_LINES) {
      return {
        requestId: interaction.requestId,
        kind: "permission",
        headline: `Approve ${opts.toolName}?`,
        detail: "Too long to approve here; press Enter to open it in full.",
        body: [...lines.slice(0, SESSION_PREVIEW_BODY_MAX_LINES), "…"],
        actions: [],
        acceptsTextReply: false,
      };
    }
    // Approving from here means approving what is shown; with nothing shown, the full card decides.
    if (lines.length === 0) {
      return {
        requestId: interaction.requestId,
        kind: "permission",
        headline: `Approve ${opts.toolName}?`,
        detail: "Nothing to review here; press Enter to open it in full.",
        actions: [],
        acceptsTextReply: false,
      };
    }
    const actions: SessionQuickAction[] = [
      { key: "1", label: "Allow once", response: { kind: "permission", decision: { type: "allow_once" } } },
    ];
    const sessionGrant = opts.grantSuggestions?.find(g => g.kind === "session");
    if (sessionGrant) {
      actions.push({
        key: String(actions.length + 1),
        label: "Allow in session",
        response: { kind: "permission", decision: { type: "allow_session", suggestionId: sessionGrant.id } },
      });
    }
    actions.push({
      key: String(actions.length + 1),
      label: "Deny",
      response: { kind: "permission", decision: { type: "reject" } },
    });
    return {
      requestId: interaction.requestId,
      kind: "permission",
      headline: `Approve ${opts.toolName}?`,
      ...(opts.reason ? { detail: opts.reason } : {}),
      ...(lines.length > 0 ? { body: lines } : {}),
      actions,
      acceptsTextReply: false,
    };
  }

  if (interaction.kind === "question") {
    const opts = interaction.options;
    // A multi-select answer needs the full card; one key press cannot pick several options.
    if (opts.multiSelect) {
      return {
        requestId: interaction.requestId,
        kind: "question",
        headline: opts.question,
        detail: "Press Enter to open and answer in full card.",
        actions: [],
        acceptsTextReply: false,
      };
    }
    const actions: SessionQuickAction[] = (opts.options ?? []).slice(0, 9).map((opt, idx) => ({
      key: String(idx + 1),
      label: opt.label,
      response: { kind: "question", answer: opt.value },
    }));
    return {
      requestId: interaction.requestId,
      kind: "question",
      headline: opts.question,
      actions,
      acceptsTextReply: opts.allowCustomInput !== false,
    };
  }

  if (interaction.kind === "question_input") {
    return {
      requestId: interaction.requestId,
      kind: "question_input",
      headline: interaction.options.question,
      actions: [],
      acceptsTextReply: true,
    };
  }

  if (interaction.kind === "question_multi") {
    const first = interaction.options.questions[0];
    const count = interaction.options.questions.length;
    return {
      requestId: interaction.requestId,
      kind: "question_multi",
      headline: first ? `${first.question}${count > 1 ? ` (+${count - 1} more)` : ""}` : `${count} questions`,
      detail: "Press Enter to open and answer in full card.",
      actions: [],
      acceptsTextReply: false,
    };
  }

  return {
    requestId: interaction.requestId,
    kind: "handoff",
    headline: `Handoff: ${interaction.options.reason}`,
    ...(interaction.options.instructions ? { detail: interaction.options.instructions } : {}),
    actions: [],
    acceptsTextReply: false,
  };
}

function sessionTimestamp(session: ClientSession): number | undefined {
  const raw = session.lastRun?.endedAt ?? session.lastMessageAt ?? session.createdAt;
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function buildSessionListModel(input: {
  readonly doc: ClientHostDocument | null;
  readonly currentSessionId: string;
  readonly currentProjectRoot: string;
  readonly showAllProjects: boolean;
  readonly homeDir: string;
  readonly filterQuery?: string;
  readonly now?: number;
}): SessionListModel {
  const now = input.now ?? Date.now();
  const doc = input.doc;
  if (!doc) {
    return {
      totalCount: 0,
      needsYou: [],
      running: [],
      idle: [],
      rows: [],
      showAllProjects: input.showAllProjects,
    };
  }

  const normalizedCurrentProject = normalizeProjectPath(input.currentProjectRoot);
  const interactionsBySession = new Map<string, ClientInteraction[]>();
  for (const interaction of doc.interactions) {
    const list = interactionsBySession.get(interaction.sessionId) ?? [];
    list.push(interaction);
    interactionsBySession.set(interaction.sessionId, list);
  }
  const activeRunSessions = new Set(doc.runs.map(run => run.sessionId));

  const visibleSessions = doc.sessions.filter((session) => {
    if (session.archived === true) return false;
    if (session.sideChat !== undefined) return false;
    if (input.showAllProjects) return true;
    if (session.id === input.currentSessionId) return true;
    const project = sessionProjectRoot(session);
    return project !== "" && project === normalizedCurrentProject;
  });

  const needsYou: SessionListItem[] = [];
  const running: SessionListItem[] = [];
  const idle: SessionListItem[] = [];

  for (const session of visibleSessions) {
    const pending = interactionsBySession.get(session.id) ?? [];
    const isRunning = activeRunSessions.has(session.id);
    const group: SessionListGroup = pending.length > 0
      ? "needs_you"
      : isRunning
        ? "running"
        : "idle";
    const isCurrent = session.id === input.currentSessionId;
    const rawCwd = session.executionCwd || session.workspaceRoot || session.gitRoot || "";
    const cwdLabel = rawCwd ? tildePath(rawCwd, input.homeDir) : "";
    const timeLabel = isCurrent ? "current" : formatRelativeTime(sessionTimestamp(session), now);
    const interactionPreview = pending[0] ? plainPreview(buildInteractionPreview(pending[0])) : undefined;

    let summaryText = "";
    if (interactionPreview) {
      summaryText = interactionPreview.body?.[0] ? `${interactionPreview.headline} ${interactionPreview.body[0]}` : interactionPreview.headline;
    } else if (group === "running") {
      summaryText = "Working…";
    } else if (session.lastRun?.summary) {
      summaryText = session.lastRun.summary;
    } else if (session.lastRun?.status === "failed") {
      summaryText = "Last run failed";
    } else if (session.lastRun?.status === "interrupted") {
      summaryText = "Interrupted";
    }

    const item: SessionListItem = {
      session,
      group,
      isCurrent,
      title: truncateTopBarTitle(session.title || session.id.slice(0, 12), 36),
      cwdLabel,
      timeLabel,
      summaryText,
      ...(interactionPreview ? { interactionPreview } : {}),
    };

    if (group === "needs_you") needsYou.push(item);
    else if (group === "running") running.push(item);
    else idle.push(item);
  }

  const byRecent = (a: SessionListItem, b: SessionListItem): number => {
    if (a.isCurrent && !b.isCurrent) return -1;
    if (!a.isCurrent && b.isCurrent) return 1;
    return (sessionTimestamp(b.session) ?? 0) - (sessionTimestamp(a.session) ?? 0);
  };
  needsYou.sort(byRecent);
  running.sort(byRecent);
  idle.sort(byRecent);

  const unfilteredCount = needsYou.length + running.length + idle.length;
  const query = input.filterQuery?.trim().toLowerCase() ?? "";
  const normalizedQuery = query.replace(/\\/g, "/");
  const matchesFilter = (item: SessionListItem): boolean => {
    if (!query) return true;
    const rawPaths = [
      item.session.executionCwd,
      item.session.workspaceRoot,
      item.session.gitRoot,
    ].filter((value): value is string => Boolean(value));
    return (item.session.title ?? "").toLowerCase().includes(query)
      || item.title.toLowerCase().includes(query)
      || item.cwdLabel.toLowerCase().includes(normalizedQuery)
      || rawPaths.some((p) => {
        const lower = p.toLowerCase();
        return lower.includes(query) || lower.replace(/\\/g, "/").includes(normalizedQuery);
      })
      || item.summaryText.toLowerCase().includes(query)
      || item.session.id.toLowerCase().includes(query);
  };
  const filteredNeedsYou = query ? needsYou.filter(matchesFilter) : needsYou;
  const filteredRunning = query ? running.filter(matchesFilter) : running;
  const filteredIdle = query ? idle.filter(matchesFilter) : idle;

  const rows = [...filteredNeedsYou, ...filteredRunning, ...filteredIdle];
  return {
    totalCount: rows.length,
    ...(query ? { unfilteredCount } : {}),
    needsYou: filteredNeedsYou,
    running: filteredRunning,
    idle: filteredIdle,
    rows,
    showAllProjects: input.showAllProjects,
  };
}

/**
 * Counts OTHER non-archived, non-side sessions in the SAME project that are
 * waiting for user input (`Needs you`), used for TopBar/TaskPanel badges and
 * U15's terminal title (`· 另有 N 个待处理`).
 */
export function countOtherPendingSessions(
  doc: ClientHostDocument | null,
  currentSessionId: string,
  currentProjectRoot: string,
): number {
  if (!doc || doc.interactions.length === 0) return 0;
  const normalizedProject = normalizeProjectPath(currentProjectRoot);
  const pendingIds = new Set(doc.interactions.map(i => i.sessionId));
  let count = 0;
  for (const session of doc.sessions) {
    if (session.id === currentSessionId) continue;
    if (session.archived === true || session.sideChat !== undefined) continue;
    if (!pendingIds.has(session.id)) continue;
    const project = sessionProjectRoot(session);
    // Same rule as the list itself, so the badge never counts a session the list hides.
    if (project === "" || project !== normalizedProject) continue;
    count += 1;
  }
  return count;
}

/**
 * `r` answers the selected session's pending question in place. It never starts a Run there:
 * talking to an idle session means switching to it first (Enter).
 */
export function canQuickReplyTo(item: SessionListItem | undefined): boolean {
  return Boolean(item && !item.isCurrent && item.interactionPreview?.acceptsTextReply);
}

function formatSessionActionsText(actions: readonly SessionQuickAction[]): string {
  return `› ${actions.map((action) => `${action.key} ${action.label}`).join("   ")}`;
}

/**
 * Computes the visual row height of a session card, accounting for `wrap="wrap"`
 * line wrapping on `interactionPreview.body` and inline `actions` at the given pane width.
 */
export function estimateSessionRowHeight(
  item: SessionListItem,
  selected: boolean,
  width?: number,
  reserveScrollbar = false,
): number {
  if (!selected) return item.summaryText ? 2 : 1;
  const preview = item.interactionPreview;
  if (!preview) return item.summaryText ? 2 : 1;
  // OverlayFrame body paddingX(2) + optional scrollbar(1) + SessionRowCard paddingX(2) + body paddingLeft(6).
  const bodyWidth = width !== undefined ? Math.max(1, width - (reserveScrollbar ? 11 : 10)) : undefined;
  const bodyLines = (preview.body ?? []).reduce((sum, line) => {
    if (bodyWidth === undefined) return sum + 1;
    return sum + wrapAnsi(line || " ", bodyWidth, { trim: false, hard: true }).split("\n").length;
  }, 0);
  // Actions use paddingLeft(4) instead of 6, so 2 more columns than bodyWidth.
  const actionsWidth = width !== undefined ? Math.max(1, width - (reserveScrollbar ? 9 : 8)) : undefined;
  const actionsLines = preview.actions.length === 0
    ? 0
    : actionsWidth === undefined
      ? 1
      : wrapAnsi(formatSessionActionsText(preview.actions), actionsWidth, { trim: false, hard: true }).split("\n").length;
  return 1
    + (preview.detail ? 1 : 0)
    + 1
    + bodyLines
    + actionsLines;
}

/**
 * FEATURE_324 Decision 16 safety check: returns true only when the selected
 * session's full interaction preview and every inline action label fit inside
 * the visible OverlayFrame without vertical clipping or mid-label truncation.
 */
export function isSessionPreviewFullyVisible(input: {
  readonly item: SessionListItem | undefined;
  readonly width: number;
  readonly height?: number;
  readonly showFilterRow?: boolean;
  readonly hasFeedbackNotice?: boolean;
}): boolean {
  const { item, width, height, showFilterRow = false, hasFeedbackNotice = false } = input;
  const preview = item?.interactionPreview;
  if (!preview) return true;
  const reserveScrollbar = height !== undefined;
  const actionsWidth = Math.max(1, width - (reserveScrollbar ? 9 : 8));
  if (preview.actions.some((action) => stringWidth(`${action.key} ${action.label}`) > actionsWidth)) {
    return false;
  }
  if (height === undefined) return true;
  const fixedAndFooter = (showFilterRow ? 1 : 0)
    + (hasFeedbackNotice ? 1 : 0)
    + (canQuickReplyTo(item) ? 3 : 0);
  const availableBodyRows = Math.max(0, height - OVERLAY_CHROME_ROWS - fixedAndFooter);
  return estimateSessionRowHeight(item, true, width, true) <= availableBodyRows;
}

/** The hint line's keys for the session list and its selected row. */
export function sessionListHints(options: {
  selected: SessionListItem | undefined;
  replyMode: boolean;
  filterMode?: boolean;
  filterQuery?: string;
  previewFullyVisible?: boolean;
  showAllProjects: boolean;
  currentSessionTitle?: string;
}): HintKey[] {
  if (options.replyMode) return [{ key: "Enter", label: "send" }, { key: "Esc", label: "cancel reply" }];
  if (options.filterMode) return [{ key: "Enter", label: "done" }, { key: "Esc", label: "clear filter" }];
  const previewVisible = options.previewFullyVisible !== false;
  const actions = previewVisible ? (options.selected?.interactionPreview?.actions.length ?? 0) : 0;
  return [
    { key: "↑↓", label: "preview" },
    { key: "Enter", label: "open" },
    ...(actions > 0 ? [{ key: `1-${actions}`, label: "approve" }] : []),
    ...(previewVisible && canQuickReplyTo(options.selected) ? [{ key: "r", label: "reply" }] : []),
    { key: "/", label: options.filterQuery ? "edit filter" : "filter" },
    { key: "a", label: options.showAllProjects ? "this project" : "all projects" },
    { key: "n", label: "new" },
    { key: "Esc", label: options.filterQuery ? "clear filter" : options.currentSessionTitle ? `back to ${options.currentSessionTitle}` : "back" },
  ];
}
