/**
 * UI Component Shared Type Definitions - UI 组件共享类型定义
 *
 * Reference: Gemini CLI architecture design, using Context + Reducer pattern for state management - 参考 Gemini CLI 架构设计，使用 Context + Reducer 模式管理状态。
 */

import type { CursorPosition } from "./utils/text-buffer.js";
import type { PastedContent, PasteStore } from "./utils/paste-store.js";
import type { PermissionMode } from "../permission/types.js";
import type { KodaXReasoningMode } from "@kodax-ai/coding";

import { ToolCallStatus, type ToolCall, type HistoryItem, type CreatableHistoryItem } from '@kodax-ai/host/internal/history/types';
export * from '@kodax-ai/host/internal/history/types';

// === Keyboard Events - 键盘事件 ===

/**
 * Keyboard info interface - 键盘信息接口
 * Reference: Gemini CLI Key interface - 参考: Gemini CLI Key interface
 */
export interface KeyInfo {
  name: string;
  sequence: string;
  ctrl: boolean;
  meta: boolean; // Alt key
  shift: boolean;
  insertable: boolean; // Whether can be inserted into text - 是否可以插入到文本中
  isPasted?: boolean; // Whether inside bracketed paste (terminal protocol) - 是否在粘贴模式中（终端协议）
  mouse?: {
    action: "press" | "release" | "drag" | "move" | "wheel";
    button: "left" | "middle" | "right" | "wheelup" | "wheeldown" | "unknown";
    row: number;
    column: number;
  };
}
// === Text Buffer - 文本缓冲区 ===

export type { CursorPosition };

export type PromptEditingMode = "idle" | "typing" | "pasting";

export interface UseTextBufferReturn {
  buffer: import("./utils/text-buffer.js").TextBuffer;
  text: string;
  cursor: CursorPosition;
  lines: string[];
  isPasting: boolean;
  editingMode: PromptEditingMode;
  /**
   * Issue 121: session-scoped paste registry. Registered paste ids survive
   * submit so Up-arrow input-history recall can still expand them.
   */
  pasteStore: PasteStore;
  resetTransientState: () => void;
  setText: (text: string) => void;
  replaceRange: (start: number, end: number, replacement: string) => void;
  insert: (text: string, options?: { paste?: boolean }) => void;
  newline: () => void;
  backspace: () => void;
  delete: () => void;
  move: (direction: import("./utils/text-buffer.js").CursorMove) => void;
  moveToEnd: () => void;
  moveToOffset: (offset: number) => void;
  killLineRight: () => void;
  killLineLeft: () => void;
  deleteWordLeft: () => void;
  clear: () => void;
  undo: () => boolean;
  redo: () => boolean;
}

/**
 * Visual Layout Interface - 视觉布局接口
 * Reference: Gemini CLI text-buffer.ts - VisualLayout
 */
export interface VisualLayout {
  /** All visual lines for rendering - 所有视觉行（用于渲染） */
  visualLines: string[];
  /** For each logical line: [[visualLineIndex, startColInLogical], ...] - 每个逻辑行 -> 视觉行索引 + 起始列的映射 */
  logicalToVisualMap: Array<Array<[number, number]>>;
  /** For each visual line: [logicalLineIndex, startColInLogical] - 每个视觉行 -> 逻辑行 + 起始列的映射 */
  visualToLogicalMap: Array<[number, number]>;
}

export type VisualCursor = [number, number];

// === Input History - 输入历史 ===

/**
 * An input-history entry. `text` is the display form (may contain
 * `[Pasted text #N]` placeholders). `pastedContents`, when present, carries
 * the stored contents needed to expand those placeholders after recall.
 *
 * Issue 121: pastedContents preserves paste fidelity across Up-arrow and
 * undo. For entries loaded from disk-backed history, contents may carry only
 * `contentHash` until `retrievePastedText` resolves them.
 */
export interface HistoryEntry {
  text: string;
  timestamp: number;
  pastedContents?: PastedContent[];
}

// === Autocomplete - 自动补全 ===

export interface Completion {
  text: string; // Completion text - 补全文本
  display: string; // Display text - 显示文本
  description?: string; // Description - 描述
  type: "file" | "command" | "argument";
}

export interface Completer {
  canComplete(input: string, cursorPos: number): boolean;
  getCompletions(input: string, cursorPos: number): Promise<Completion[]>;
}

// === Suggestions Display - 建议显示 ===

/**
 * Autocomplete suggestion item - 自动补全建议项
 * For SuggestionsDisplay component - 用于 SuggestionsDisplay 组件
 */
export interface Suggestion {
  id: string;
  text: string; // Suggestion text - 建议文本
  displayText?: string; // Display text (if different from text) - 显示文本（如果与 text 不同）
  description?: string; // Description - 描述
  type?: "command" | "file" | "history" | "argument" | "snippet" | "skill"; // Type - 类型
}

// === Theme - 主题 ===

/**
 * Colours by role. Blue is `focus` alone: the focused input, the selection
 * marker, a card waiting for an answer and the logo. Greys carry the rest of
 * the hierarchy; red is only for failures.
 */
export interface ThemeColors {
  /** What has focus: the focused input's border and prompt, the `❯` selection marker, a card to answer, the logo. */
  focus: string;
  /** Headings, emphasis, the user's own words, live spinners. */
  hi: string;
  /** Body text; a link is body text underlined. */
  text: string;
  /** Secondary information. */
  dim: string;
  /** Separators and disabled items. */
  faint: string;
  thinking: string;
  /** `✓` and finished work. */
  success: string;
  /** Something needs attention. */
  warning: string;
  /** High-pressure warning (e.g. >=90% context usage) in deep red-orange, distinct from error red. */
  warningStrong?: string;
  /** `✗`, failures, errors and denials; never used for anything else. */
  error: string;
  background: string;
  inputBackground: string;
  /** Diff rows' added and removed backgrounds. */
  diffAddBackground?: string;
  diffRemoveBackground?: string;
  /** The selected row and a one-frame notice. Absent where a background would look wrong (16 colours, NO_COLOR). */
  band?: string;
  /** Distinct full-width background for user queries and the sticky query header. Absent like `band`. */
  userBand?: string;
  /** Background of inline code. Absent like `band`. */
  codeBackground?: string;
}

export interface Theme {
  name: string;
  colors: ThemeColors;
}

// === Component Props - 组件 Props ===

export interface PromptSubmitPayload {
  /**
   * Display form — what the user saw in the input bar. May contain
   * `[Pasted text #N +K lines]` placeholders or `[...Truncated text #N ...]`
   * refs (Issue 121).
   */
  displayText: string;
  /**
   * Fully expanded form — all paste placeholders substituted for their raw
   * stored contents. This is what parseCommand / the agent pipeline consume.
   */
  fullText: string;
  /** Paste contents referenced by displayText — for persistence / recall. */
  pastedContents: PastedContent[];
  /** Explicit delivery override when triggered by Ctrl+Enter / Alt+Enter while running. */
  delivery?: "steer";
}

export interface InputPromptProps {
  onSubmit: (payload: PromptSubmitPayload) => void;
  placeholder?: string;
  /** Ghost next-step prompt shown on empty input; Tab or → fills it into the buffer. */
  suggestion?: string;
  /** Called once the user accepts or types over the current ghost suggestion. */
  onDismissSuggestion?: () => void;
  prompt?: string;
  focus?: boolean;
  initialValue?: string;
  /** Callback when input text changes - 输入文本变化时的回调 */
  onInputChange?: (text: string) => void;
  /** Called for a transient UI notice when image paste falls back to text. */
  onPasteFallback?: (message: string) => void;
  /**
   * Called when the ↑ arrow history recall brings back an entry with stored
   * paste contents. Consumer can hydrate a disk-backed paste cache here.
   */
  onHistoryRecall?: (entry: { text: string; pastedContents: PastedContent[] }) => void;
  /**
   * FEATURE_149 Phase 2.1 (v0.7.38) — pop the queued follow-up inputs back
   * into the editor when the user presses ↑ on an empty buffer. Return the
   * joined text to load (queue gets atomically cleared by the consumer), or
   * `undefined` to leave history-recall behavior intact when the queue is
   * empty.
   */
  onPopPendingInputs?: () => string | undefined | Promise<string | undefined>;
  /** Shown at the right of the composer's bottom border. */
  label?: string;
  /** True while a Run is active so Ctrl+Enter / Alt+Enter steers instead of inserting a newline. */
  canSteer?: boolean;
  /** Optional fixed outer width (used by centered WelcomeScreen composer). */
  width?: number;
}

/** Session facts the shell chrome shows: top bar, composer corner, compaction note, activity tail. */
export interface ShellStatus {
  hostSettings?: import('@kodax-ai/coding/client-contract').ClientSessionSettings;
  permissionMode: PermissionMode;
  toolMode?: import('@kodax-ai/coding/client-contract').ClientSessionSettings['toolMode'];
  model: string;
  thinking?: boolean;
  reasoningMode?: KodaXReasoningMode;
  effort?: string;
  /** Resolved `configured->effective` effort label for a local session. */
  reasoningEffortLabel?: string;
  /** Output tokens the current Run has received so far. */
  receivedTokens?: number;
  /** Context against a known window and compaction trigger. */
  contextUsage?: {
    /** Host configuration cannot supply a physical trigger before execution resolves its envelope. */
    hostBudget?: boolean;
    effectiveTriggerTokens?: number;
    /** Live execution scope the tokens belong to; workers run their own window. */
    scope?: 'parent' | 'worker';
    currentTokens: number;
    contextWindow: number;
    /** Compaction trigger percentage (0-100). */
    triggerPercent: number;
    /** Optional absolute threshold; zero/undefined is inactive. */
    triggerTokens?: number;
    /** Provider output capacity reserved from the physical context window. */
    reservedResponseTokens?: number;
  };
  /** Scope-specific quantity when no matching budget is known. */
  contextTokens?: { currentTokens: number; scope: 'parent' | 'worker' };
  managedPhase?: "starting" | "routing" | "preflight" | "round" | "worker" | "upgrade" | "verifying" | "completed";
  managedHarnessProfile?: string;
  managedRound?: number;
  managedMaxRounds?: number;
  managedGlobalWorkBudget?: number;
  managedBudgetUsage?: number;
}

// ============================================================================
// Phase 6: New Types - Reference Gemini CLI Architecture - 新增类型 - 参考 Gemini CLI 架构
// ============================================================================

// === Streaming State - 流式状态 ===

/**
 * Streaming response state enum - 流式响应状态枚举
 * Reference: Gemini CLI StreamingContext.tsx - 参考: Gemini CLI StreamingContext.tsx
 */
export enum StreamingState {
  Idle = "idle",
  Responding = "responding",
  WaitingForConfirmation = "waiting_for_confirmation",
}

/**
 * Tool call status icons - 工具调用状态图标
 */
export const TOOL_STATUS_ICONS: Record<ToolCallStatus, string> = {
  [ToolCallStatus.Scheduled]: "○",
  [ToolCallStatus.Validating]: "◌",
  [ToolCallStatus.AwaitingApproval]: "?",
  [ToolCallStatus.Executing]: "○",
  [ToolCallStatus.Success]: "✓",
  [ToolCallStatus.Error]: "✗",
  [ToolCallStatus.Cancelled]: "-",
};

// === UI State - UI 状态 ===

/**
 * UI global state interface - UI 全局状态接口
 * Reference: Gemini CLI UIStateContext - 参考: Gemini CLI UIStateContext
 */
export interface UIState {
  // Streaming state - 流式状态
  streamingState: StreamingState;

  // Currently streaming response - 当前正在流式传输的响应
  currentResponse: string;

  // History records - 历史记录
  history: HistoryItem[];

  // Pending tool calls - 待处理的工具调用
  pendingToolCalls: ToolCall[];

  // Session info - 会话信息
  sessionId: string;

  // Provider info - Provider 信息
  provider: string;
  model: string;

  // Token usage - Token 使用量
  tokenUsage?: {
    input: number;
    output: number;
    total: number;
  };

  // Error state - 错误状态
  error?: string;

  // Loading state - 加载状态
  isLoading: boolean;
}

/**
 * UI actions interface - UI 操作接口
 */
export interface UIActions {
  // Streaming operations - 流式操作
  setStreamingState: (state: StreamingState) => void;
  appendToResponse: (text: string) => void;
  clearResponse: () => void;

  // History operations - 历史操作
  addHistoryItem: (item: CreatableHistoryItem) => void;
  // FEATURE_212 (v0.7.45) — add many items in ONE dispatch (one re-render).
  // Used by session resume to avoid N dispatches → N re-renders (O(n²)).
  addHistoryItems: (items: CreatableHistoryItem[]) => void;
  /** FEATURE_298 T17 — wholesale replacement from the Host session view. */
  replaceHistoryItems: (items: HistoryItem[]) => void;
  updateHistoryItem: (id: string, updates: Partial<HistoryItem>) => void;
  clearHistory: () => void;

  // Tool operations - 工具操作
  addToolCall: (tool: Omit<ToolCall, "id" | "startTime">) => string;
  updateToolCall: (id: string, updates: Partial<ToolCall>) => void;
  clearToolCalls: () => void;

  // Session operations - 会话操作
  setSessionId: (id: string) => void;

  // Provider operations - Provider 操作
  setProvider: (provider: string) => void;
  setModel: (model: string) => void;

  // Token operations - Token 操作
  setTokenUsage: (usage: UIState["tokenUsage"]) => void;

  // Error operations - 错误操作
  setError: (error: string | undefined) => void;

  // Loading operations - 加载操作
  setLoading: (loading: boolean) => void;
}

// === Keyboard Priority - 键盘优先级 ===

/**
 * Keyboard event handler priority - 键盘事件处理器优先级
 * Reference: Gemini CLI KeypressContext - 参考: Gemini CLI KeypressContext
 */
export enum KeypressHandlerPriority {
  Low = -100,
  Normal = 0,
  High = 100,
  Critical = 200,
}

/**
 * Keyboard event handler - 键盘事件处理器
 */
export type KeypressHandler = (event: KeyInfo) => boolean | void;

/**
 * Keyboard event - 键盘事件
 */
export interface KeypressEvent {
  key: KeyInfo;
  handled: boolean;
}

// === Default Values - 默认值 ===

/**
 * Default UI state - 默认 UI 状态
 */
export const DEFAULT_UI_STATE: UIState = {
  streamingState: StreamingState.Idle,
  currentResponse: "",
  history: [],
  pendingToolCalls: [],
  sessionId: "",
  provider: "",
  model: "",
  isLoading: false,
};
