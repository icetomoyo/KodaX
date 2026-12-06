export {
  render,
  Box,
  Text,
  Static,
  useInput,
  useStdout,
  useStdin,
  useApp,
  useTerminalOutput,
  useTerminalSize,
  useTerminalWrite,
  useTerminalOutOfBandWrite,
  useTerminalInput,
} from "./renderer-runtime.js";
export type { Key, TerminalInputOptions, TerminalSize } from "./renderer-runtime.js";
export { createRoot } from "./root.js";
export type { RenderOptions, RenderInstance, TuiRoot } from "./root.js";

export {
  detectTerminalRenderHost,
  detectTerminalHostProfile,
  getTerminalHostCapabilities,
  hasCursorUpViewportYankRisk,
  hasMainScreenRenderScrollRisk,
  isRemoteConptyHost,
  isTmuxControlMode,
  isVsCodeTerminalHostEnv,
  resetTmuxControlModeProbeForTesting,
  resolveConfiguredTuiRendererMode,
  resolveEffectiveTuiRendererMode,
  resolveFullscreenPolicy,
  resolveInteractiveSurfacePreference,
  isOwnedRendererPreferred,
  isClassicReplForced,
} from "./runtime.js";
export type {
  EffectiveTuiRendererMode,
  FullscreenPolicy,
  InteractiveSurfacePreference,
  TerminalHostCapabilities,
  TerminalHostDetectionOptions,
  TerminalHostProfile,
  TerminalRenderHost,
  TuiRendererMode,
} from "./runtime.js";

export { AlternateScreen } from "./components/AlternateScreen.js";
export { FullscreenLayout } from "./components/FullscreenLayout.js";
export { ScrollBox } from "./components/ScrollBox.js";
export { ClickTarget, PointerRegion, PointerRegionProvider } from "./components/PointerRegion.js";
export {
  createPointerRegionRegistry,
  resolvePointerRegion,
} from "./core/pointer-regions.js";
export type { PointerRegionId, PointerRegionRegistry } from "./core/pointer-regions.js";
export type { ScrollBoxHandle, ScrollBoxWindow } from "./components/ScrollBox.js";

export {
  BRAILLE_SPINNER_FRAMES,
  CSI_POP_TITLE,
  CSI_PUSH_TITLE,
  OSC_7501_QUERY,
  buildOsc7501Sequence,
  buildOscTitleSequence,
  createTerminalTitleController,
  formatTerminalTitle,
  isRemoteOrMultiplexed,
  isTerminalTitleDisabled,
  parseOsc7501Response,
  sanitizeTerminalTitleSegment,
  supportsTitleAnimation,
  supportsTitleStack,
} from "./terminal-title.js";
export type {
  TerminalTitleController,
  TerminalTitleControllerOptions,
  TerminalTitleFormatInput,
  TerminalTitleStatus,
  TerminalWaitingKind,
} from "./terminal-title.js";

export {
  APPROVAL_NOTIFICATION_DELAY_MS,
  BEL_SEQUENCE,
  buildDesktopNotificationSequence,
  createTerminalNotificationController,
  supportsOsc9,
  wrapTmuxPassthrough,
} from "./terminal-notifications.js";
export type {
  TerminalNotificationController,
  TerminalNotificationControllerOptions,
} from "./terminal-notifications.js";
