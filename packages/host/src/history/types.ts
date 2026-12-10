// === Tool Call - 工具调用 ===

/**
 * Tool call status enum - 工具调用状态枚举
 * Reference: Gemini CLI useToolScheduler - 参考: Gemini CLI useToolScheduler
 */
export enum ToolCallStatus {
  Scheduled = "scheduled",
  Validating = "validating",
  AwaitingApproval = "awaiting_approval",
  Executing = "executing",
  Success = "success",
  Error = "error",
  Cancelled = "cancelled",
}

/**
 * Single tool call - 单个工具调用
 */
export interface ToolCall {
  id: string;
  assistantOutputId?: string;
  name: string;
  status: ToolCallStatus;
  input?: Record<string, unknown>;
  /** Serialized Host arguments; may be a bounded preview until explicitly read. */
  inputText?: string;
  preview?: string;
  output?: unknown;
  error?: string;
  progress?: number; // 0-100
  /** Real-time progress lines displayed inside the tool block during execution. */
  progressLines?: string[];
  startTime: number;
  endTime?: number;
}

// === History Items - 历史项 ===

/**
 * History item type - 历史项类型
 * Reference: Gemini CLI HistoryItem - 参考: Gemini CLI HistoryItem
 */
export type HistoryItemType =
  | "user"
  | "assistant"
  | "system"
  | "tool_group"
  | "thinking"
  | "error"
  | "event"
  | "info"
  | "hint"
  | "sidecar";

/**
 * History item base class - 历史项基类
 */
export interface HistoryItemBase {
  /** Ephemeral canonical provenance supplied by the Host reader; never a display checkpoint identity. */
  historyBoundary?: { readonly entryId: string; readonly sourceRevision: string };
  /** Canonical task facts used by the Product projection; normal CLI ownership is unchanged. */
  taskResult?: Omit<import('@kodax-ai/agent').KodaXTaskResultReport, 'summary'>;
  outputId?: string;
  outputState?: 'draft' | 'committed';
  textRevision?: number;
  /** Source input boundary for retained Host output. */
  afterInputId?: string;
  /** Canonical output that started after this display item, if any. */
  beforeOutputId?: string;
  /** Canonical output that had already emitted or committed before this display item, if any. */
  afterOutputId?: string;
  id: string;
  /** Accepted input identity used to join saved history to a frozen browse snapshot. */
  inputId?: string;
  /** Every accepted input merged into this user message, head first; present only when merged. */
  inputIds?: readonly string[];
  type: HistoryItemType;
  timestamp: number;
  textOffset?: number;
  totalTextLength?: number;
  totalInputLength?: number;
  /** Stable canonical reader identity when this display item came from history paging. */
  historyItemId?: string;
  /** Ephemeral marker used so restored display-only entries cannot evict canonical transcript history. */
  isSessionUiOnly?: boolean;
}

/**
 * User message - 用户消息
 */
export interface HistoryItemUser extends HistoryItemBase {
  type: "user";
  text: string;
}

/**
 * Assistant message - 助手消息
 */
export interface HistoryItemAssistant extends HistoryItemBase {
  type: "assistant";
  text: string;
  compactText?: string;
  isStreaming?: boolean;
}

/**
 * System message - 系统消息
 */
export interface HistoryItemSystem extends HistoryItemBase {
  type: "system";
  text: string;
}

/**
 * Tool group - 工具组
 */
export interface HistoryItemToolGroup extends HistoryItemBase {
  type: "tool_group";
  tools: ToolCall[];
}

/**
 * Thinking content - 思考内容
 */
export interface HistoryItemThinking extends HistoryItemBase {
  type: "thinking";
  text: string;
  compactText?: string;
  /** When the thinking ended (epoch ms); `timestamp` is when it began. */
  endedAt?: number;
  /** Still receiving text in the active Run. */
  isStreaming?: boolean;
}

/**
 * Error message - 错误消息
 */
export interface HistoryItemError extends HistoryItemBase {
  type: "error";
  text: string;
}

export interface HistoryItemEvent extends HistoryItemBase {
  type: "event";
  text: string;
  icon?: string;
  compactText?: string;
}

/**
 * Info message - 信息消息
 */
export interface HistoryItemInfo extends HistoryItemBase {
  type: "info";
  text: string;
  icon?: string;
  compactText?: string;
  /**
   * When true, drop the default bottom margin so consecutive info items
   * (e.g. a burst of repo-intelligence trace stages emitted within one
   * turn) visually stack as a block instead of each getting a blank
   * spacer line. Non-tight items following a tight run restore normal
   * spacing on their own via their own `marginBottom`.
   */
  tightSpacing?: boolean;
}

/**
 * Hint message - 提示消息
 */
export interface HistoryItemHint extends HistoryItemBase {
  type: "hint";
  text: string;
}

export interface HistoryItemSidecar extends HistoryItemBase {
  type: "sidecar";
  text: string;
  /** Absent on legacy snapshots that retained only a delivery marker. */
  verdict?: "revise" | "blocked";
  /** How the verifier result was delivered; absent on older snapshots. */
  delivery?: "synthetic-user-message" | "budget-exhausted" | "terminal-block";
}

/**
 * Union type of all history items - 所有历史项的联合类型
 */
export type HistoryItem =
  | HistoryItemUser
  | HistoryItemAssistant
  | HistoryItemSystem
  | HistoryItemToolGroup
  | HistoryItemThinking
  | HistoryItemError
  | HistoryItemEvent
  | HistoryItemInfo
  | HistoryItemHint
  | HistoryItemSidecar;

/**
 * Creatable history item types (with text property) - 可创建的历史项类型（带 text 属性）
 * Used for addHistoryItem function parameter type - 用于 addHistoryItem 等函数的参数类型
 */
export type CreatableHistoryItem = (
  | Omit<HistoryItemUser, "id" | "timestamp">
  | Omit<HistoryItemAssistant, "id" | "timestamp">
  | Omit<HistoryItemSystem, "id" | "timestamp">
  | Omit<HistoryItemThinking, "id" | "timestamp">
  | Omit<HistoryItemError, "id" | "timestamp">
  | Omit<HistoryItemEvent, "id" | "timestamp">
  | Omit<HistoryItemInfo, "id" | "timestamp">
  | Omit<HistoryItemHint, "id" | "timestamp">
  | Omit<HistoryItemSidecar, "id" | "timestamp">
  | Omit<HistoryItemToolGroup, "id" | "timestamp">
) & {
  /** Preserve the source event time when committing live or restored history. */
  timestamp?: number;
};
