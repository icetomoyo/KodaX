/**
 * KodaX UI - Ink-based Terminal UI Component Library - Ink-based 终端 UI 组件库
 *
 * Provides the Ink REPL, multiline input and other components - 提供 Ink REPL、多行输入等组件
 */

// Ink REPL adapter - Ink REPL 适配器
export { runInkInteractiveMode } from "./InkREPL.js";
export { runSessionPicker } from "./SessionPicker.js";
export type {
  InkREPLOptions,
  InkRuntimeStatusProvider,
  InkTransientNotice,
} from "./InkREPL.js";
export type { SessionPickerItem } from "./SessionPicker.js";

// CLI event handler - CLI 事件处理器
export { createCliEvents } from "./cli-events.js";
export {
  answerClientPlaneInteraction,
  clientViewToHistoryItems,
  firstActiveRunId,
  mintInkInputId,
  runClientPlaneRound,
  viewRunsActive,
} from "./client-plane.js";
export type {
  ClientActorView,
  ClientBackgroundItem,
  ClientHostDocument,
  ClientPlaneDialogSurface,
  ClientRoundOutcome,
  ClientTaskAgent,
  ClientViewItemMemo,
  InkClientPlane,
} from "./client-plane.js";
export { createJsonEvents } from "./json-events.js";

// Contexts - 上下文 (unique exports not in hooks)
export {
  UIStateProvider,
  useUIState,
  useUIActions,
  useUI,
  generateId,
  createHistoryItem,
  createToolCall,
  KeypressProvider,
  useKeypressManager,
  createKeypressManager,
  KeyMatchers,
  StreamingProvider,
  useStreamingState,
  useStreamingActions,
  useStreaming,
  createStreamingManager,
} from "./contexts/index.js";
export type {
  UIStateProviderProps,
  KeypressProviderProps,
  KeypressManager,
  StreamingContextValue,
  StreamingActions,
  StreamingProviderProps,
  StreamingStateListener,
  StreamingManager,
  CreatableHistoryItem,
} from "./contexts/index.js";

// Components - 组件
export * from "./components/index.js";

// Hooks
export * from "./hooks/index.js";

// Utils
export * from "./utils/index.js";

// Themes
export * from "./themes/index.js";

// Types
export * from "./types.js";
