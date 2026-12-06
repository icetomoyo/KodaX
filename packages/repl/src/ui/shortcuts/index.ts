/**
 * Keyboard Shortcuts System (Issue 083)
 *
 * The registry holds every configurable shortcut with its default and
 * user bindings. Keys are routed by the key layers (key-layers.ts);
 * GlobalShortcuts turns the global shortcuts into one layer.
 */

// === Types ===
export type {
  ShortcutActionId,
  KeyChord,
  KeySequenceBinding,
  KeyBinding,
  ShortcutContext,
  ShortcutCategory,
  ShortcutDefinition,
  ShortcutHandler,
  RegisteredShortcut,
  KeyMatchResult,
} from './types.js';
export { normalizeBindingSteps } from './types.js';

// === Registry ===
export { ShortcutsRegistry, getShortcutsRegistry } from './ShortcutsRegistry.js';

// === Default Shortcuts ===
export {
  DEFAULT_SHORTCUTS,
  getShortcutsByContext,
  getShortcutsByCategory,
  getConfigurableShortcuts,
} from './defaultShortcuts.js';

// === Provider ===
export {
  ShortcutsProvider,
  useShortcutsContext,
  useHelpVisibility,
  useShortcutContext,
} from './ShortcutsProvider.js';
export type { ShortcutsContextValue, ShortcutsProviderProps } from './ShortcutsProvider.js';

// === Global Shortcuts Component ===
export { GlobalShortcuts } from './GlobalShortcuts.js';
export type { GlobalShortcutsProps } from './GlobalShortcuts.js';
