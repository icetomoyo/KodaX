import { ToolCallStatus, type CreatableHistoryItem, type HistoryItem, type ToolCall } from "./types.js";
import { stripAnsi } from "./utils/strip-ansi.js";
import {
  KodaXOptions,
  KodaXMessage,
  KodaXManagedTaskStatusEvent,
  KodaXReasoningMode,
  KodaXResult,
  KodaXSessionUiHistoryItem,
  KodaXSessionUiToolCall,
  KodaXSessionUiToolCallStatus,
  reduceOutputSegmentProjection,
} from "@kodax-ai/coding";
import type {
  CompactionUpdate,
  KodaXActivityEventMeta,
  KodaXOutputSegmentProjection,
  KodaXOutputSegmentStarted,
} from "@kodax-ai/coding";
import { emitKodaXDiagnostic, type TeamModeHandle } from "@kodax-ai/agent";
import { PermissionMode, isAutoMode } from "../permission/index.js";
import type { StandaloneExecPolicyOptions } from "../permission/standalone-shell-boundary.js";
import type { ReplRuntimeAutoModeControl, ReplRuntimeAutoModeSettings } from "../runtime-permission.js";
import { InteractiveContext } from "../interactive/context.js";
import { CommandCallbacks, CurrentConfig, SessionCommandBinding } from "../interactive/commands.js";
import type { RuntimeSurfaceStatus } from "../commands/types.js";
import { isCompletionTranscriptItem } from "./InkREPL-misc-helpers.js";
import type { AutoModeBootstrapResult } from "../interactive/auto-mode-bootstrap.js";
import chalk from "chalk";
import type { SessionData, SessionStorage } from "./utils/session-storage.js";
import { sanitizeUserFacingAssistantText, isControlPlaneOnlyAssistantText } from "./utils/message-utils.js";
import {
  sanitizeToolInput,
  stringifyToolReplayValue,
  TOOL_REPLAY_PREVIEW_MAX_LENGTH,
  truncateToolReplayText,
} from "./utils/tool-sanitizer.js";
import { trimPersistedUiHistorySnapshot } from "./utils/restore-history.js";
import type { EffectiveTuiRendererMode, FullscreenPolicy } from "./utils/terminal-host-profile.js";
import type { TranscriptRenderModel, TranscriptSection } from "./utils/transcript-layout.js";
import { OVERSCAN_ROWS } from "./utils/overscan-window.js";
import type { TranscriptScreenPoint } from "../tui/core/screen.js";
import { buildAmaWorkStripFromStatus as buildAmaWorkStripTextFromStatus } from "./view-models/ama-summary.js";
import type { TranscriptSelectionGestureMode, TranscriptSelectionSpan } from "./utils/transcript-selection-gestures.js";
import type { InkClientPlane } from "./client-plane.js";
import type { ClientSessionSettingsPatch } from "@kodax-ai/coding/client-contract";
import { SessionReadError } from "../interactive/storage.js";
import type { PreparedSessionAppendBaseline, PreparedSessionTailDelta } from "../interactive/storage.js";

export const DOUBLE_INTERRUPT_ESCAPE_INTERVAL_MS = 500;

export function reportBackgroundSessionPersistenceError(error: unknown): void {
  emitKodaXDiagnostic({
    source: 'repl:session-persistence',
    level: 'error',
    message: 'Failed to persist interactive Session state in the background.',
    detail: error,
  });
}

export interface HostSessionPersistenceStorage {
  save(id: string, data: SessionData): Promise<void>;
  appendSessionDelta?(id: string, data: SessionData): Promise<void>;
  prepareSessionAppend?(id: string): Promise<PreparedSessionAppendBaseline | null>;
  appendPreparedSessionTail?(
    id: string,
    delta: PreparedSessionTailDelta,
  ): Promise<PreparedSessionAppendBaseline | null>;
}

type AppendSessionDeltaStorage = HostSessionPersistenceStorage & {
  appendSessionDelta(id: string, data: SessionData): Promise<void>;
};

type PreparedAppendStorage = AppendSessionDeltaStorage & {
  prepareSessionAppend(id: string): Promise<PreparedSessionAppendBaseline | null>;
  appendPreparedSessionTail(
    id: string,
    delta: PreparedSessionTailDelta,
  ): Promise<PreparedSessionAppendBaseline | null>;
};

function hasAppendSessionDelta(
  storage: HostSessionPersistenceStorage,
): storage is AppendSessionDeltaStorage {
  const candidate: Partial<AppendSessionDeltaStorage> = storage;
  return typeof candidate.appendSessionDelta === "function";
}

export function applyRuntimeSessionSnapshot(context: InteractiveContext, result: KodaXResult): void {
  const snapshot = result.runtimeSessionSnapshot;
  if (!snapshot) {
    return;
  }

  if ('extensionState' in snapshot) {
    context.extensionState = snapshot.extensionState
      ? structuredClone(snapshot.extensionState)
      : {};
    context.extensionStateDirty = true;
  }
  if ('extensionRecords' in snapshot) {
    context.extensionRecords = snapshot.extensionRecords?.map((record) => ({ ...record })) ?? [];
    context.extensionRecordsDirty = true;
  }
}

// REPL options
export type InkRuntimeStatusProvider = () => Promise<RuntimeSurfaceStatus | undefined>;

export interface InkTransientNotice {
  readonly text: string;
  readonly tone: "success" | "warning";
}

function hasPreparedSessionAppend(
  storage: HostSessionPersistenceStorage,
): storage is PreparedAppendStorage {
  const candidate: Partial<PreparedAppendStorage> = storage;
  return typeof candidate.prepareSessionAppend === "function"
    && typeof candidate.appendPreparedSessionTail === "function"
    && typeof candidate.appendSessionDelta === "function";
}

export function createPreparedSessionTail(
  data: SessionData,
  baseline: PreparedSessionAppendBaseline,
  sessionSnapshotDirty: boolean,
): PreparedSessionTailDelta | undefined {
  if (
    sessionSnapshotDirty
    || data.lineage === undefined
    || data.lineage.entries.length < baseline.lineageCount
    || (data.artifactLedger !== undefined
      && data.artifactLedger.length < baseline.artifactCount)
    || (data.artifactLedger === undefined && baseline.artifactCount > 0)
    || (data.extensionRecords !== undefined && baseline.extensionCount > 0)
    || data.tag !== baseline.tag
    || data.extensionState !== undefined
    || data.actorSnapshot !== undefined
    || Object.prototype.hasOwnProperty.call(data, "errorMetadata")
  ) return undefined;
  const lineageEntries = data.lineage.entries.slice(baseline.lineageCount);
  let parentId = baseline.activeEntryId;
  for (const entry of lineageEntries) {
    if (entry.type !== "message" || entry.parentId !== parentId) return undefined;
    parentId = entry.id;
  }
  if (data.lineage.activeEntryId !== parentId) return undefined;
  return {
    baseline,
    title: data.title,
    activeEntryId: data.lineage.activeEntryId,
    lineageEntries,
    artifactEntries: data.artifactLedger?.slice(baseline.artifactCount),
    extensionRecords: data.extensionRecords?.slice(baseline.extensionCount),
    ...(data.uiHistory !== undefined ? { uiHistory: data.uiHistory } : {}),
    ...(data.scope !== undefined ? { scope: data.scope } : {}),
  };
}

export async function persistHostSessionPayload(
  storage: HostSessionPersistenceStorage,
  sessionId: string,
  sessionPayload: SessionData,
  sessionSnapshotDirty: boolean,
): Promise<void> {
  const baseline = hasPreparedSessionAppend(storage)
    ? await storage.prepareSessionAppend(sessionId)
    : null;
  const preparedTail = baseline === null
    ? undefined
    : createPreparedSessionTail(
        sessionPayload,
        baseline,
        sessionSnapshotDirty,
      );
  if (hasPreparedSessionAppend(storage) && preparedTail !== undefined) {
    try {
      await storage.appendPreparedSessionTail(sessionId, preparedTail);
      return;
    } catch (error: unknown) {
      if (!(error instanceof SessionReadError) || error.code !== 'data_changed') {
        throw error;
      }
      await storage.appendSessionDelta(sessionId, sessionPayload);
      return;
    }
  }
  if (hasAppendSessionDelta(storage)) {
    await storage.appendSessionDelta(sessionId, sessionPayload);
    return;
  }
  await storage.save(sessionId, sessionPayload);
}

export interface InkREPLOptions extends KodaXOptions {
  /** Called immediately before the TUI takes ownership of terminal output. */
  onBeforeRender?: () => void;
  initialClientSettings?: ClientSessionSettingsPatch;
  storage?: SessionStorage;
  execPolicy?: StandaloneExecPolicyOptions;
  hardExitOnClose?: boolean;
  runtimeAutoModeControl?: ReplRuntimeAutoModeControl;
  getRuntimeStatus?: InkRuntimeStatusProvider;
  validateSetupA2AConfig?: (value: unknown) => unknown;
  prepareSetupSandbox?: CommandCallbacks['prepareSetupSandbox'];
  inspectSandbox?: CommandCallbacks['inspectSandbox'];
  /** FEATURE_298 T22 — Host workflow plane; required for start/control. */
  workflows?: CommandCallbacks['workflows'];
  commandClient?: CommandCallbacks['commandClient'];
  listHostCommands?: CommandCallbacks['listHostCommands'];
  inspectExtensions?: CommandCallbacks['inspectExtensions'];
  mcp?: CommandCallbacks['mcp'];
  config?: CommandCallbacks['config'];
  catalog?: CommandCallbacks['catalog'];
  providerCapabilities?: CommandCallbacks['providerCapabilities'];
  startReview?: CommandCallbacks['startReview'];
  reviewAgentsLean?: CommandCallbacks['reviewAgentsLean'];
  goal?: CommandCallbacks['goal'];
  sessionCommands?: SessionCommandBinding;
  compactSession?: CommandCallbacks['compactSession'];
  /** FEATURE_298 T17 — when bound, execution/observation travel the Client plane. */
  clientPlane?: InkClientPlane;
  subscribeTransientNotices?: (
    listener: (notice: InkTransientNotice) => void,
  ) => () => void;
}

// Ink REPL Props
export interface InkREPLProps {
  options: InkREPLOptions;
  config: CurrentConfig;
  context: InteractiveContext;
  startupRuntimeInfo: NonNullable<InteractiveContext["runtimeInfo"]>;
  storage: SessionStorage;
  autoModeSettings: ReplRuntimeAutoModeSettings;
  compactionInfo?: {
    contextWindow: number;
    triggerPercent: number;
    triggerTokens?: number;
    enabled: boolean;
    reservedResponseTokens?: number;
    /**
     * Raw user-config override (`compaction.contextWindow`) if set.
     * When defined, wins unconditionally over provider per-model values —
     * mirrors the `/compact` / runtime cascade documented in CAP-056. The
     * cascade lives in the React layer so `/model` swaps re-resolve
     * against the active model's contextWindow.
     */
    userOverrideContextWindow?: number;
  };
  rendererMode: EffectiveTuiRendererMode;
  fullscreenPolicy: FullscreenPolicy;
  onExit: () => void;
  /**
   * Auto-mode guardrail factory.
   * Built once per session in `runInkInteractiveMode` (async, requires
   * filesystem reads) and threaded into the component so:
   *   - `createKodaXOptions` can inject `guardrails` when in auto mode
   * Without this prop, the Ink REPL silently ignored auto-mode (regression
   * fixed pre-v0.7.33 release after the readline REPL had already wired it).
   */
  autoModeBootstrap: AutoModeBootstrapResult;
  /**
   * FEATURE_092 v0.7.34 hotfix-3: setter the component invokes inside a
   * `useEffect` on every `currentConfig` state change. Writes the latest
   * config into a ref read by the auto-mode bootstrap's
   * `getCurrentProviderName` / `getCurrentModel` / `getCurrentPermissionMode`
   * closures, so mid-session `/model` and `/provider` swaps retarget the
   * classifier without restart.
   */
  setCurrentConfigRef: (cfg: CurrentConfig) => void;
  /**
   * v0.7.43 (FEATURE_173 Part B follow-up): the Team Mode handle bootstrapped
   * in `runInkInteractiveMode`. Threaded into the component so `/new`,
   * `/resume`, and `/fork` slash command handlers can republish the resolved
   * sessionId onto the FEATURE_125 heartbeat. `null` when team mode is
   * disabled (`KODAX_DISABLE_MULTI_INSTANCE=1`).
   */
  teamModeHandle: TeamModeHandle | null;
}

export type StreamingEvents = import("@kodax-ai/coding").KodaXEvents & {
  onCompactedMessages?: (
    messages: KodaXMessage[],
    update?: CompactionUpdate,
    meta?: KodaXActivityEventMeta,
  ) => void | Promise<void>;
};

export const CHILD_ACTIVITY_MAX_RECORDS = 12;

/** FEATURE_298 T17 — plane notices survive view pushes; pure time-based expiry. */
export const CLIENT_PLANE_NOTICE_TTL_MS = 8000;

export interface TranscriptMouseSelectionState {
  anchor: TranscriptScreenPoint;
  focus: TranscriptScreenPoint;
  didDrag: boolean;
  mode: TranscriptSelectionGestureMode;
  anchorSpan?: TranscriptSelectionSpan;
}

export interface ClipboardNoticeState {
  text: string;
  tone: "success" | "warning";
}

export type ManagedForegroundLedgerBlockKind = "thinking" | "assistant" | "tool_group";

export interface ManagedForegroundLedgerState {
  workerId?: string;
  workerTitle?: string;
  activeKind?: ManagedForegroundLedgerBlockKind;
  activeThinkingItemId?: string;
  activeAssistantItemId?: string;
  activeToolGroupItemId?: string;
  activeToolGroupTools: ToolCall[];
  /**
   * FEATURE_184 v0.7.42 follow-up — id of the thinking item this turn
   * has accumulated streaming `reasoning_content` into. Survives
   * `activeKind` flips to "assistant" / "tool_group" (unlike
   * `activeThinkingItemId`, which is cleared the moment the model
   * switches off thinking). `syncManagedForegroundThinkingBlock`
   * (`onThinkingEnd` finalize) targets this id so the full thinking
   * content replaces the existing item, instead of `startManagedForeg-
   * roundLedgerBlock` creating a duplicate thinking item AFTER the
   * assistant text has already been rendered (surfaced as a stale
   * "Thinking" block below the answer in `deepseek-v4-pro`-style
   * reasoning streams where the entire thinking phase precedes the
   * text phase). Overwritten with the new id on each new thinking-
   * item creation (so multi-turn workers correctly re-target);
   * reset to undefined on phase transition.
   */
  currentTurnThinkingItemId?: string;
}

export const PLAN_MODE_BLOCK_GUIDANCE =
  "Do not try to modify files while planning. Finish the plan first, then call exit_plan_mode with the finalized plan — the user will review and approve or reject.";

/**
 * FEATURE_092 phase 2b.7b: single source of truth for "should this session
 * carry the auto-mode guardrail in `KodaXOptions.guardrails`?" Centralized
 * here so any code path that builds options consults the same predicate
 * (initial useRef seed, `setSessionPermissionMode`, slash-command-driven
 * `createKodaXOptions`). Returns `undefined` (not `[]`) outside auto mode
 * so the runner sees the same shape as before this feature shipped.
 */
export function buildAutoModeGuardrails(
  mode: PermissionMode,
  bootstrap: AutoModeBootstrapResult,
): readonly import("@kodax-ai/agent").ToolGuardrail[] | undefined {
  if (!isAutoMode(mode)) return undefined;
  return [bootstrap.getGuardrail()];
}

export function resolveInitialReasoningMode(
  options: Pick<KodaXOptions, 'reasoningMode' | 'thinking'>,
  config: { reasoningMode?: KodaXReasoningMode; thinking?: boolean },
): KodaXReasoningMode {
  if (options.reasoningMode) {
    return options.reasoningMode;
  }
  if (config.reasoningMode) {
    return config.reasoningMode;
  }
  if (options.thinking === true || config.thinking === true) {
    return 'auto';
  }
  return 'off';
}

export function formatCapturedConsoleOutput(args: readonly unknown[]): string {
  return stripAnsi(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
}

export function joinCapturedConsoleOutput(lines: readonly string[]): string | undefined {
  const text = lines.map(stripAnsi).join("\n").trimEnd();
  return text.trim().length > 0 ? text : undefined;
}

function buildManagedTranscriptCompactText(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return undefined;
  }

  if (lines.length === 1) {
    return lines[0];
  }

  const [first, second] = lines;
  const combined = first.startsWith("[")
    ? `${first} ${second}`
    : `${first} / ${second}`;
  return combined.length > 220 ? `${combined.slice(0, 217)}...` : combined;
}

export function toManagedTranscriptEventItem(text: string): CreatableHistoryItem {
  const compactText = buildManagedTranscriptCompactText(text);
  return {
    type: "event",
    icon: isCompletionTranscriptItem(text) ? "\u2713" : ">",
    text,
    ...(compactText && compactText !== text ? { compactText } : {}),
  };
}

export function toCreatableHistoryItem(item: HistoryItem): CreatableHistoryItem {
  switch (item.type) {
    case "assistant":
      return {
        type: "assistant",
        text: item.text,
        timestamp: item.timestamp,
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "thinking":
      return {
        type: "thinking",
        text: item.text,
        timestamp: item.timestamp,
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "event":
      return {
        type: "event",
        text: item.text,
        timestamp: item.timestamp,
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "info":
      return {
        type: "info",
        text: item.text,
        timestamp: item.timestamp,
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.compactText ? { compactText: item.compactText } : {}),
      };
    case "error":
      return { type: "error", text: item.text, timestamp: item.timestamp };
    case "system":
      return { type: "system", text: item.text, timestamp: item.timestamp };
    case "hint":
      return { type: "hint", text: item.text, timestamp: item.timestamp };
    case "sidecar":
      return {
        type: "sidecar",
        text: item.text,
        timestamp: item.timestamp,
        ...(item.verdict ? { verdict: item.verdict } : {}),
        ...(item.delivery ? { delivery: item.delivery } : {}),
      };
    case "tool_group":
      return { type: "tool_group", tools: item.tools, timestamp: item.timestamp };
    case "user":
      return { type: "user", text: item.text, timestamp: item.timestamp };
    default:
      {
        const exhaustiveCheck: never = item;
        return exhaustiveCheck;
      }
  }
}

export function buildFailedManagedForegroundPersistenceItems(
  foregroundItems: readonly HistoryItem[],
): CreatableHistoryItem[] {
  return foregroundItems.map((item) => ({
    ...toCreatableHistoryItem(item),
    isSessionUiOnly: true,
  }));
}

export function shouldPersistSessionSnapshot(
  canonicalMessageCount: number,
  persistedUiHistoryCount: number,
): boolean {
  return canonicalMessageCount > 0 || persistedUiHistoryCount > 0;
}

export function shouldCommitFailedManagedForeground(
  workerId: string | undefined,
  ledgerItemCount: number,
): boolean {
  return Boolean(workerId) || ledgerItemCount > 0;
}

export function createFailedManagedForegroundCommitter<TStaged>(actions: {
  readonly finalizeOrphanedTools: () => void;
  readonly flushText: () => void;
  readonly readItems: () => readonly HistoryItem[];
  readonly markUserItemsCommitted: (items: readonly HistoryItem[]) => void;
  readonly stage: (items: readonly CreatableHistoryItem[]) => TStaged;
  readonly persist: (staged: TStaged) => Promise<void>;
  readonly clear: () => void;
}): () => Promise<boolean> {
  let staged: TStaged | undefined;
  return async () => {
    if (staged === undefined) {
      actions.finalizeOrphanedTools();
      actions.flushText();
      const items = actions.readItems();
      if (items.length === 0) return false;
      actions.markUserItemsCommitted(items);
      staged = actions.stage(buildFailedManagedForegroundPersistenceItems(items));
      // Staging moves the visible ledger into the ordered UI snapshot. Clear
      // the source now so a later submit cannot append the same failed turn a
      // second time after both durable attempts reject. The staged snapshot
      // remains available to this committer and to the host's exit retry.
      actions.clear();
    }
    await actions.persist(staged);
    staged = undefined;
    return true;
  };
}

export async function commitFailedManagedForegroundLedger(actions: {
  readonly finalizeOrphanedTools: () => void;
  readonly flushText: () => void;
  readonly readItems: () => readonly HistoryItem[];
  readonly markUserItemsCommitted: (items: readonly HistoryItem[]) => void;
  readonly persist: (items: readonly CreatableHistoryItem[]) => Promise<void>;
  readonly clear: () => void;
}): Promise<boolean> {
  return createFailedManagedForegroundCommitter({
    ...actions,
    stage: (items) => items,
  })();
}

export async function commitFailedManagedForegroundBeforeCleanup(actions: {
  readonly commit: () => Promise<void>;
  readonly cleanup: () => void;
}): Promise<void> {
  try {
    await actions.commit();
  } finally {
    actions.cleanup();
  }
}

export function sanitizeInterruptedAssistantText(text: string): string {
  if (isControlPlaneOnlyAssistantText(text)) {
    return "";
  }
  return sanitizeUserFacingAssistantText(text).trim();
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripManagedWorkerPrefix(text: string, workerTitle: string | undefined): string {
  const title = workerTitle?.trim();
  if (!title) {
    return text;
  }
  return text.replace(new RegExp(`^\\[${escapeRegExpLiteral(title)}\\]\\s*`), "");
}

export function hasSubstantiveManagedAssistantText(
  text: string,
  workerTitle: string | undefined,
): boolean {
  const sanitized = sanitizeUserFacingAssistantText(text);
  return stripManagedWorkerPrefix(sanitized, workerTitle).trim().length > 0;
}

export function shouldAppendManagedAssistantTextDelta(
  text: string,
  hasActiveAssistantBlock: boolean,
): boolean {
  if (!text) {
    return false;
  }
  return hasActiveAssistantBlock || text.trim().length > 0;
}

export function discardReplacedOutputSegmentItems(
  items: readonly HistoryItem[],
  itemIds: readonly (string | undefined)[],
  mode: "replace" | "append",
): HistoryItem[] {
  if (mode === "append") return [...items];
  const discardedIds = new Set(
    itemIds.filter((id): id is string => id !== undefined),
  );
  return discardedIds.size === 0
    ? [...items]
    : items.filter((item) => !discardedIds.has(item.id));
}

export function applyDistinctOutputSegmentStart(
  projection: KodaXOutputSegmentProjection,
  segment: KodaXOutputSegmentStarted,
  onStarted: (next: KodaXOutputSegmentProjection) => void,
): KodaXOutputSegmentProjection {
  const next = reduceOutputSegmentProjection(
    projection,
    { type: "segment.started", ...segment },
  ).state;
  if (next !== projection) onStarted(next);
  return next;
}

export function applyProviderRecoveryTransientReset(actions: {
  readonly clearResponse: () => void;
  readonly clearThinkingContent: () => void;
  readonly stopThinking: () => void;
  readonly clearToolInputContent: () => void;
  readonly clearCurrentTool: () => void;
  readonly resetLiveToolCalls: () => void;
  readonly clearLiveActivityLabel: () => void;
}): void {
  // Provider-owned buffers stay visible until the next distinct segment start.
  actions.stopThinking();
  actions.clearToolInputContent();
  actions.clearCurrentTool();
  actions.resetLiveToolCalls();
  actions.clearLiveActivityLabel();
}

export function isForegroundManagedStreamingStatus(
  status: Pick<KodaXManagedTaskStatusEvent, 'activeWorkerId' | 'childFanoutClass' | 'phase'> | null | undefined,
): status is Pick<KodaXManagedTaskStatusEvent, 'activeWorkerId' | 'childFanoutClass' | 'phase'> & { activeWorkerId: string } {
  return Boolean(
    status?.activeWorkerId
      && !status.childFanoutClass
      && (status.phase === "preflight" || status.phase === "worker"),
  );
}

export function buildManagedForegroundTurnHistoryItems(
  workerTitle: string | undefined,
  options: {
    thinking?: string;
    response?: string;
    toolCalls?: readonly ToolCall[];
    toolNames?: readonly string[];
    createId: (kind: "thinking" | "assistant" | "tool_group" | "info") => string;
  },
): HistoryItem[] {
  const timestamp = Date.now();
  const prefix = workerTitle?.trim()
    ? `[${workerTitle.trim()}] `
    : "";
  const items: HistoryItem[] = [];
  const normalizedThinking = options.thinking?.trim() ?? "";
  const normalizedResponse = options.response?.trim() ?? "";

  if (normalizedThinking) {
    const text = `${prefix}${normalizedThinking}`.trim();
    const compactText = buildManagedTranscriptCompactText(text);
    items.push({
      id: options.createId("thinking"),
      type: "thinking",
      timestamp,
      text,
      ...(compactText && compactText !== text ? { compactText } : {}),
    });
  }

  const normalizedToolCalls = options.toolCalls && options.toolCalls.length > 0
    ? [...options.toolCalls]
    : [];
  const normalizedToolNames = options.toolNames && options.toolNames.length > 0
    ? [...options.toolNames]
    : [];

  if (normalizedToolCalls.length > 0) {
    items.push({
      id: options.createId("tool_group"),
      type: "tool_group",
      timestamp,
      tools: normalizedToolCalls,
    });
  } else if (!normalizedThinking && !normalizedResponse && normalizedToolNames.length > 0) {
    items.push({
      id: options.createId("info"),
      type: "info",
      timestamp,
      icon: "*",
      text: `${prefix}Tools: ${normalizedToolNames.join(", ")}`.trim(),
    });
  }

  if (normalizedResponse) {
    const text = `${prefix}${normalizedResponse}`.trim();
    const compactText = buildManagedTranscriptCompactText(text);
    items.push({
      id: options.createId("assistant"),
      type: "assistant",
      timestamp,
      text,
      ...(compactText && compactText !== text ? { compactText } : {}),
    });
  }

  return items;
}

export function buildInterruptedPersistenceItems(
  thinking: string,
  fullResponse: string,
  options?: {
    toolCalls?: readonly ToolCall[];
    toolNames?: readonly string[];
    infoItems?: readonly string[];
  },
): CreatableHistoryItem[] {
  const items: CreatableHistoryItem[] = [];
  const infoItems = options?.infoItems ?? [];
  const interruptedRoundItems = buildRoundHistoryItems({
    thinking,
    toolCalls: options?.toolCalls,
    toolNames: options?.toolNames,
  });

  for (const infoText of infoItems) {
    const normalized = infoText.trim();
    if (!normalized) {
      continue;
    }
    items.push({
      type: "info",
      text: normalized,
    });
  }

  items.push(...interruptedRoundItems);

  const unsavedResponse = sanitizeInterruptedAssistantText(fullResponse);
  if (unsavedResponse) {
    items.push({
      type: "assistant",
      text: `${unsavedResponse}\n\n[Interrupted]`,
    });
  }

  return items;
}

export function buildRoundHistoryItems({
  thinking,
  response,
  toolCalls,
  toolNames,
}: {
  thinking?: string;
  response?: string;
  toolCalls?: readonly ToolCall[];
  toolNames?: readonly string[];
}): CreatableHistoryItem[] {
  const items: CreatableHistoryItem[] = [];
  const normalizedThinking = thinking?.trim() ?? "";
  const normalizedResponse = response?.trim() ?? "";
  const normalizedToolCalls = toolCalls && toolCalls.length > 0 ? [...toolCalls] : [];
  const normalizedToolNames = toolNames && toolNames.length > 0 ? [...toolNames] : [];

  if (normalizedThinking) {
    items.push({
      type: "thinking",
      text: normalizedThinking,
    });
  }

  if (normalizedToolCalls.length > 0) {
    items.push({
      type: "tool_group",
      tools: normalizedToolCalls,
    });
  } else if (!normalizedThinking && !normalizedResponse && normalizedToolNames.length > 0) {
    items.push({
      type: "info",
      icon: "*",
      text: `Tools: ${normalizedToolNames.join(", ")}`,
    });
  }

  if (normalizedResponse) {
    items.push({
      type: "assistant",
      text: normalizedResponse,
    });
  }

  return items;
}

export function buildAmaWorkStripFromStatus(
  status: Pick<KodaXManagedTaskStatusEvent, "agentMode" | "childFanoutClass" | "childFanoutCount"> | null | undefined,
  isLoading: boolean,
): string | undefined {
  return buildAmaWorkStripTextFromStatus(status, isLoading);
}

const MAX_PERSISTED_TOOL_GROUP_TOOLS = 20;

const INCOMPLETE_PERSISTED_TOOL_ERROR = "Session ended before the tool completed.";

function toPersistedToolStatus(tool: ToolCall): {
  status: KodaXSessionUiToolCallStatus;
  error?: string;
} {
  switch (tool.status) {
    case ToolCallStatus.Success:
      return { status: "success" };
    case ToolCallStatus.Error:
      return { status: "error" };
    case ToolCallStatus.Cancelled:
      return { status: "cancelled" };
    case ToolCallStatus.AwaitingApproval:
    case ToolCallStatus.Scheduled:
    case ToolCallStatus.Validating:
    case ToolCallStatus.Executing:
      // Persisted replay is terminal-only; unfinished tools, including pending
      // approvals, are rendered as cancelled instead of being revived on resume.
      return { status: "cancelled", error: INCOMPLETE_PERSISTED_TOOL_ERROR };
    default: {
      const exhaustiveCheck: never = tool.status;
      return exhaustiveCheck;
    }
  }
}

function toPersistedToolCall(tool: ToolCall): KodaXSessionUiToolCall | undefined {
  if (!tool.id || !tool.name) {
    return undefined;
  }

  const status = toPersistedToolStatus(tool);
  const output = status.status === "success"
    ? stringifyToolReplayValue(tool.output)
    : undefined;
  const error = status.status === "error" || status.status === "cancelled"
    ? truncateToolReplayText(tool.error ?? stringifyToolReplayValue(tool.output) ?? status.error ?? "")
    : undefined;

  const input = sanitizeToolInput(tool.input);

  return {
    id: tool.id,
    name: tool.name,
    status: status.status,
    ...(input ? { input } : {}),
    ...(typeof tool.preview === "string" && tool.preview.trim().length > 0
      ? { preview: truncateToolReplayText(tool.preview.trim(), TOOL_REPLAY_PREVIEW_MAX_LENGTH) }
      : {}),
    ...(output && output.trim().length > 0 ? { output } : {}),
    ...(error && error.trim().length > 0 ? { error } : {}),
    ...(typeof tool.startTime === "number" ? { startTime: tool.startTime } : {}),
    ...(typeof tool.endTime === "number" ? { endTime: tool.endTime } : {}),
  };
}

function toPersistedToolGroup(
  item: Extract<HistoryItem | CreatableHistoryItem, { type: "tool_group" }>,
): KodaXSessionUiHistoryItem | undefined {
  const tools = item.tools
    .slice(0, MAX_PERSISTED_TOOL_GROUP_TOOLS)
    .map(toPersistedToolCall)
    .filter((tool): tool is KodaXSessionUiToolCall => Boolean(tool));
  const timestamp = persistedHistoryTimestamp(item);
  return tools.length > 0
    ? { type: "tool_group", tools, ...(timestamp === undefined ? {} : { timestamp }) }
    : undefined;
}

function persistedHistoryTimestamp(
  item: HistoryItem | CreatableHistoryItem,
): number | undefined {
  return item.timestamp !== undefined && Number.isFinite(item.timestamp) && item.timestamp >= 0
    ? item.timestamp
    : undefined;
}

function toPersistedUiHistoryItem(
  item: HistoryItem | CreatableHistoryItem,
): KodaXSessionUiHistoryItem | undefined {
  if (item.type === "tool_group") {
    return toPersistedToolGroup(item);
  }

  const text = "text" in item && typeof item.text === "string" ? item.text.trimEnd() : "";
  if (!text) {
    return undefined;
  }

  // Preserve both facts while retaining the icon encoding for older readers.
  if (item.type === "sidecar") {
    const verdictIcon = item.delivery === "budget-exhausted"
      ? "budget-exhausted"
      : item.verdict;
    const timestamp = persistedHistoryTimestamp(item);
    return {
      type: "sidecar",
      text,
      icon: verdictIcon,
      sidecarVerdict: item.verdict,
      sidecarDelivery: item.delivery,
      ...(timestamp === undefined ? {} : { timestamp }),
      ...(item.isSessionUiOnly === true ? { presentationOnly: true } : {}),
    };
  }

  const icon = "icon" in item && typeof item.icon === "string" && item.icon.length > 0
    ? item.icon
    : undefined;
  const compactText = "compactText" in item && typeof item.compactText === "string" && item.compactText.length > 0
    ? item.compactText.trimEnd()
    : undefined;
  const timestamp = persistedHistoryTimestamp(item);
  const presentationOnly = item.isSessionUiOnly === true
    ? { presentationOnly: true as const }
    : {};

  return {
    type: item.type,
    text,
    ...(timestamp === undefined ? {} : { timestamp }),
    ...presentationOnly,
    ...(icon ? { icon } : {}),
    ...(compactText ? { compactText } : {}),
  };
}

// v0.7.38 (2026-05-11) — opt-in flag for the legacy harness-lifecycle
// markers that used to appear in the transcript ("AMA H0 - Task
// completed", "[Scout] Completion marked uncertain — signals: ...").
// Default OFF: the markers are suppressed so the transcript reads like
// a continuous chat (parity with Claude Code, which has no equivalent
// markers). The underlying harness — Scout/Worker/Evaluator routing,
// idle-yield, mutation guard, capability sections, message queue,
// child registry — is unchanged; only the visualization layer in the
// transcript is affected. Set `KODAX_TRANSCRIPT_HARNESS_MARKERS=1` to
// restore the legacy persistence (useful when debugging session
// replays where you want explicit turn-boundary anchors).
export const TRANSCRIPT_HARNESS_MARKERS_ENABLED =
  process.env.KODAX_TRANSCRIPT_HARNESS_MARKERS === '1';

// FEATURE_214 (v0.7.46) — React-bypass fullscreen scroll. Opt-in via
// `KODAX_SCROLL_OVERSCAN=1`. The bypass kills the per-wheel-tick React re-window
// (the 1-3fps stall) by translating within an overscan block, but it leans on the
// DECSTBM hardware scroll — which Windows ConPTY mis-renders, leaving ghost cells
// (错行). NOT default-on until that's resolved: validate `OVERSCAN=1` together
// with `KODAX_SCROLL_DECSTBM=0` (bypass repaints the window directly instead of
// hardware-scrolling — still no React re-render, but no ConPTY ghosting) before
// flipping this default.
export const FULLSCREEN_SCROLL_OVERSCAN_ROWS =
  process.env.KODAX_SCROLL_OVERSCAN === '1' ? OVERSCAN_ROWS : undefined;

export function serializeUiHistorySnapshot(
  items: readonly HistoryItem[],
): KodaXSessionUiHistoryItem[] {
  return trimPersistedUiHistorySnapshot(items
    .map((item) => toPersistedUiHistoryItem(item))
    .filter((item): item is KodaXSessionUiHistoryItem => Boolean(item)));
}

function serializeCreatableHistoryItems(
  items: readonly CreatableHistoryItem[],
): KodaXSessionUiHistoryItem[] {
  return items
    .map((item) => toPersistedUiHistoryItem(item))
    .filter((item): item is KodaXSessionUiHistoryItem => Boolean(item));
}

export function appendPersistedUiHistorySnapshot(
  currentHistory: readonly KodaXSessionUiHistoryItem[],
  items: readonly CreatableHistoryItem[],
): KodaXSessionUiHistoryItem[] {
  if (items.length === 0) {
    return trimPersistedUiHistorySnapshot(currentHistory);
  }
  return trimPersistedUiHistorySnapshot([
    ...currentHistory,
    ...serializeCreatableHistoryItems(items),
  ]);
}

export function logSessionTransitionGuard(
  status: "warn" | "block",
  headline: string,
  details: string[],
): void {
  console.log((status === "block" ? chalk.red : chalk.yellow)(headline));
  details.forEach((detail) => console.log(chalk.dim(detail)));
}

export function prependTranscriptSection(
  model: TranscriptRenderModel,
  section: TranscriptSection | undefined,
): TranscriptRenderModel {
  if (!section) {
    return model;
  }

  return {
    ...model,
    sections: [section, ...model.sections],
    rows: [...section.rows, ...model.rows],
  };
}

// FEATURE_214 — inline scrollback ledger. Default ON: the inline prompt commits finalized
// history (banner + completed rounds + stable streaming lines) through the explicit ledger
// + engine commitInlineScrollback, with a bounded live frame. Set KODAX_INLINE_LEDGER=0 to
// fall back to the legacy <Static> path (append-only, no resize/clear/rollback rebuild).
// Only affects INLINE main-screen (KODAX_FULLSCREEN=0 / SSH); fullscreen is unaffected.
export const INLINE_LEDGER_ENABLED = process.env.KODAX_INLINE_LEDGER !== "0";

// FEATURE_214 — diagnostic for the rare inline-ledger commit failure (empty render text
// or a thrown commit). Gated on KODAX_INLINE_LEDGER_DEBUG=1 and written to stderr (the
// project's non-console diagnostic path), NOT console.log. The ledger always rebuilds on
// the next change after a failure, so this is a heads-up, not a crash.
export function reportInlineLedgerFailure(reason: string, error?: unknown): void {
  if (process.env.KODAX_INLINE_LEDGER_DEBUG !== "1") {
    return;
  }
  emitKodaXDiagnostic({
    source: "repl:inline-ledger",
    level: "debug",
    message: `${reason}; rebuilding on next change.`,
    ...(error !== undefined ? { detail: error } : {}),
  });
}
