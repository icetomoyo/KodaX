/**
 * GlobalShortcuts - the configurable global shortcuts as one key layer.
 *
 * Each action's keys come from the shortcuts registry (defaults plus the
 * user's keybindings), so the layer, the help page and the hint line agree.
 */

import type React from 'react';
import {
  type KodaXReasoningMode,
} from '@kodax-ai/coding';
// FEATURE_093 (v0.7.24): import from concrete modules, not the barrel,
// to break the `ui/shortcuts/index.ts ↔ ui/shortcuts/GlobalShortcuts.tsx` cycle.
import { useKeyLayer } from '../contexts/KeypressContext.js';
import type { KeyEntry } from './key-layers.js';
import { getShortcutsRegistry } from './ShortcutsRegistry.js';
import { normalizeBindingSteps, type KeyChord, type ShortcutActionId } from './types.js';
import type { KeyInfo } from '../types.js';
import type { CurrentConfig } from '../../interactive/commands.js';
import type { PermissionMode } from '../../permission/types.js';
import { getProviderReasoningEffortCycle, saveConfig } from '../../common/utils.js';

export interface GlobalShortcutsProps {
  currentConfig: CurrentConfig;
  setCurrentConfig: React.Dispatch<React.SetStateAction<CurrentConfig>>;
  isLoading: boolean;
  onToggleHelp: () => void;
  setShowHelp: (visible: boolean) => void;
  onSetThinking?: (enabled: boolean) => void;
  onCycleThinking?: () => void;
  onSetReasoningMode?: (mode: KodaXReasoningMode) => void;
  onToggleTranscriptMode?: () => void;
  onOpenTranscriptSearch?: () => void;
  canOpenTranscriptSearch?: boolean;
  isInteractiveDialogActive?: boolean;
  onSetPermissionMode?: (mode: PermissionMode) => void;
  isInputEmpty: boolean;
  onSavePermissionMode?: (mode: PermissionMode) => void;
  onToggleSessions?: () => void;
  onToggleTaskPanel?: () => void;
  onNewSession?: () => void;
  onResumeSession?: () => void;
  /** True when Host clientPlane supports detaching a running session to switch/create another. */
  canSwitchSessionsWhileLoading?: boolean;
  onQuit?: () => void;
}

// Effort ladder ordering used to clamp an off-cycle label (e.g. a stale `xhigh`
// pinned on Opus 4.7, then switched to a model whose ladder skips it) onto the
// active model's cycle. off < minimal < low < medium < high < xhigh < max, with
// `auto` last (it is always a cycle member, so it is matched exactly, never
// clamped). Every concrete rung any cycle can contain has an entry so the clamp
// floor is computed consistently — `minimal` is a real user-visible rung on
// some models (e.g. OpenAI: off → minimal → low …).
const EFFORT_ORDINAL: Record<string, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  auto: 7,
};

/**
 * Index in `cycle` to treat as the current rung before the `+1` advance.
 * When `label` is a member it is matched exactly. When it is not (a stale pin
 * the active model's ladder skips), return the highest rung whose ordinal is
 * <= the label's, so the advance lands on the next real rung ABOVE that floor
 * rather than wrapping to index 0 (`off`) — the V1 `indexOf(...) === -1` bug
 * that silently disabled thinking on a model switch. Falls back to -1 (advance
 * → first rung) when the label sits below every cycle member.
 */
export function nearestCycleIndex(cycle: readonly string[], label: string): number {
  const exact = cycle.indexOf(label);
  if (exact !== -1) {
    return exact;
  }
  const target = EFFORT_ORDINAL[label];
  if (target === undefined) {
    return -1;
  }
  let best = -1;
  let bestOrdinal = -1;
  for (let i = 0; i < cycle.length; i++) {
    const ordinal = EFFORT_ORDINAL[cycle[i]!];
    if (ordinal === undefined || ordinal > target) {
      continue;
    }
    if (ordinal > bestOrdinal) {
      bestOrdinal = ordinal;
      best = i;
    }
  }
  return best;
}

type ShortcutRun = (key?: KeyInfo) => boolean;

/** The single-chord keys an action is bound to now. Multi-chord sequences do not run yet. */
export function shortcutChords(id: ShortcutActionId): KeyChord[] {
  const shortcut = getShortcutsRegistry().getAllShortcuts().find((entry) => entry.definition.id === id);
  return (shortcut?.effectiveBindings ?? [])
    .map(normalizeBindingSteps)
    .flatMap((steps) => (steps.length === 1 ? [steps[0]!] : []));
}

export function GlobalShortcuts(props: GlobalShortcutsProps): null {
  const handlers = globalShortcutHandlers(props);
  const entries: KeyEntry[] = Object.entries(handlers).map(([id, run]) => ({
    keys: shortcutChords(id as ShortcutActionId),
    run: (key) => run(key),
  }));
  useKeyLayer({ scope: 'global', entries });
  return null;
}

/** What each global shortcut does. Returning `false` hands the key on. */
export function globalShortcutHandlers({
  currentConfig,
  setCurrentConfig,
  isLoading,
  onToggleHelp,
  setShowHelp,
  onSetThinking,
  onCycleThinking,
  onSetReasoningMode,
  onToggleTranscriptMode,
  onOpenTranscriptSearch,
  canOpenTranscriptSearch = true,
  isInteractiveDialogActive = false,
  onSetPermissionMode,
  isInputEmpty,
  onSavePermissionMode,
  onToggleSessions,
  onToggleTaskPanel,
  onNewSession,
  onResumeSession,
  canSwitchSessionsWhileLoading = false,
  onQuit,
}: GlobalShortcutsProps): Partial<Record<ShortcutActionId, ShortcutRun>> {
  const handlers: Partial<Record<ShortcutActionId, ShortcutRun>> = {};
  // Ctrl+C has one handler: the REPL's ladder (ctrl-c-ladder.ts).
  handlers.showHelp = () => {
    if (isInteractiveDialogActive || !isInputEmpty) {
      return false;
    }
    onToggleHelp();
    return true;
  };

  handlers.toggleThinking = () => {
    if (isInteractiveDialogActive) {
      return false;
    }
    if (onCycleThinking) { onCycleThinking(); setShowHelp(false); return true; }
    // Cycle the active model's V2 effort ladder (off → … → max → auto → off),
    // not the legacy reasoning-mode sequence. `effort` drives both the runtime
    // request and the status bar; `reasoningMode`/`thinking` are kept coherent
    // as derived compatibility fields.
    const cycle = getProviderReasoningEffortCycle(
      currentConfig.provider,
      currentConfig.model,
    );
    if (cycle.length === 0) {
      return false;
    }
    // Advance from the effort the user currently *sees*, not from the raw
    // session field. In plan mode with no session override the status bar shows
    // `planModeEffort`, so the toggle must step from there (else it reads 'auto'
    // and wraps straight to 'off'). Otherwise an explicit override shows its
    // effort; everything else is the model default ('auto').
    const shownEffort =
      currentConfig.permissionMode === 'plan'
      && !currentConfig.effortOverride
      && currentConfig.planModeEffort !== undefined
        ? currentConfig.planModeEffort
        : currentConfig.effortOverride
          ? currentConfig.effort
          : undefined;
    const currentLabel =
      shownEffort === undefined || shownEffort === 'auto'
        ? 'auto'
        : shownEffort === 'none'
          ? 'off'
          : shownEffort;
    // `nearestCycleIndex` clamps an off-cycle stale label onto the active ladder
    // so the advance never wraps to 'off' on a model switch (M1/M2).
    const currentIndex = nearestCycleIndex(cycle, currentLabel);
    const next = cycle[(currentIndex + 1) % cycle.length] ?? cycle[0]!;

    // `auto` clears the explicit override (model default); `off` disables
    // thinking (internal `none`); everything else is an explicit effort.
    const effort = next === 'auto' ? undefined : next === 'off' ? 'none' : next;
    const effortOverride = next !== 'auto';
    const thinking = next !== 'off';
    // `reasoningMode` is the harness "auto" track: dynamic per-task depth and
    // CAP-019 auto-reroute escalation are BOTH gated on `mode === 'auto'`
    // (coding/reasoning.ts:1682,1729). Keep it 'auto' for every thinking-on
    // rung — the explicit effort drives the provider, but it must not silently
    // disable harness escalation. This mirrors the `/effort` command, which
    // leaves reasoningMode='auto' when setting an explicit effort.
    const reasoningMode: KodaXReasoningMode = next === 'off' ? 'off' : 'auto';

    setCurrentConfig((prev) => ({
      ...prev,
      effort,
      effortOverride,
      thinking,
      reasoningMode,
    }));
    saveConfig({ effort, thinking, reasoningMode });
    onSetReasoningMode?.(reasoningMode);
    onSetThinking?.(thinking);
    setShowHelp(false);
    return true;
  };

  handlers.toggleTranscriptMode = () => {
    if (isInteractiveDialogActive) {
      return false;
    }
    onToggleTranscriptMode?.();
    setShowHelp(false);
    return true;
  };

  handlers.openTranscriptSearch = () => {
    if (isInteractiveDialogActive || !canOpenTranscriptSearch) {
      return false;
    }
    onOpenTranscriptSearch?.();
    setShowHelp(false);
    return true;
  };

  // Works under any focus: the mode is the session's, not the composer's.
  handlers.togglePermissionMode = () => {
    if (isInteractiveDialogActive) {
      return false;
    }
    const modeCycle: PermissionMode[] = ['plan', 'accept-edits', 'auto', 'full-access'];
    // Map the deprecated alias to its canonical position so legacy configs
    // advance from 'auto's slot, not via the indexOf=-1 wrap fallback.
    const aliasedCurrent =
      currentConfig.permissionMode === 'auto-in-project'
        ? 'auto'
        : currentConfig.permissionMode;
    const currentIndex = modeCycle.indexOf(aliasedCurrent);
    const nextIndex = (currentIndex + 1) % modeCycle.length;
    const newMode = modeCycle[nextIndex];

    setCurrentConfig((prev) => ({ ...prev, permissionMode: newMode }));
    onSetPermissionMode?.(newMode);
    onSavePermissionMode?.(newMode);
    setShowHelp(false);
    return true;
  };

  if (onToggleSessions) {
    handlers.toggleSessions = () => {
      if (isInteractiveDialogActive) return false;
      onToggleSessions();
      setShowHelp(false);
      return true;
    };
  }

  if (onToggleTaskPanel) {
    handlers.toggleTaskPanel = () => {
      if (isInteractiveDialogActive) return false;
      onToggleTaskPanel();
      setShowHelp(false);
      return true;
    };
  }

  if (onNewSession) {
    handlers.newSession = () => {
      if (isInteractiveDialogActive || (isLoading && !canSwitchSessionsWhileLoading)) return false;
      onNewSession();
      setShowHelp(false);
      return true;
    };
  }

  if (onResumeSession) {
    handlers.resumeSession = () => {
      if (isInteractiveDialogActive || (isLoading && !canSwitchSessionsWhileLoading)) return false;
      onResumeSession();
      setShowHelp(false);
      return true;
    };
  }

  if (onQuit) {
    handlers.quit = () => {
      if (isInteractiveDialogActive) return false;
      onQuit();
      return true;
    };
  }

  return handlers;
}
