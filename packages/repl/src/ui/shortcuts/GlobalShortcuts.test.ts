import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentConfig } from '../../interactive/commands.js';
import type { KeyInfo } from '../types.js';

const {
  shortcutHandlers,
  saveConfigMock,
  effortCycleMock,
} = vi.hoisted(() => ({
  shortcutHandlers: new Map<string, (keyInfo?: KeyInfo) => boolean | void>(),
  saveConfigMock: vi.fn(),
  effortCycleMock: vi.fn(),
}));

vi.mock('../../common/utils.js', () => ({
  saveConfig: (...args: unknown[]) => saveConfigMock(...args),
  getProviderReasoningEffortCycle: (...args: unknown[]) => effortCycleMock(...args),
}));

import { globalShortcutHandlers, type GlobalShortcutsProps } from './GlobalShortcuts.js';
import { DEFAULT_SHORTCUTS } from './defaultShortcuts.js';

function register(props: GlobalShortcutsProps): void {
  for (const [id, run] of Object.entries(globalShortcutHandlers(props))) shortcutHandlers.set(id, run);
}

function createKey(overrides: Partial<KeyInfo>): KeyInfo {
  return {
    name: '',
    sequence: '',
    ctrl: false,
    meta: false,
    shift: false,
    insertable: false,
    ...overrides,
  };
}

describe('GlobalShortcuts', () => {
  beforeEach(() => {
    shortcutHandlers.clear();
    saveConfigMock.mockReset();
    effortCycleMock.mockReset();
    // glm-like ladder: off → low … max → auto (minimal folded out of the cycle).
    effortCycleMock.mockReturnValue([
      'off', 'low', 'medium', 'high', 'xhigh', 'max', 'auto',
    ]);
  });

  it.each(['ama', 'sa', 'amaw'] as const)('does not expose the retired mode toggle for saved %s', agentMode => {
    const setCurrentConfig = vi.fn();
    register({
      currentConfig: { provider: 'openai', model: 'gpt-5.4', thinking: false,
        reasoningMode: 'off', agentMode, permissionMode: 'accept-edits' },
      setCurrentConfig,
      isLoading: false, onToggleHelp: vi.fn(), setShowHelp: vi.fn(), isInputEmpty: true,
    });
    expect(shortcutHandlers.has('toggleAgentMode')).toBe(false);
    expect(DEFAULT_SHORTCUTS.some(shortcut => shortcut.id === 'toggleAgentMode')).toBe(false);
    expect(setCurrentConfig).not.toHaveBeenCalled();
    expect(saveConfigMock).not.toHaveBeenCalled();
  });
  it('lets Ctrl+O toggle transcript mode without persisting config', () => {
    const currentConfig: CurrentConfig = {
      provider: 'openai',
      model: 'gpt-5.4',
      thinking: false,
      reasoningMode: 'off',
      agentMode: 'ama',
      permissionMode: 'accept-edits',
    };

    const setShowHelp = vi.fn();
    const onToggleTranscriptMode = vi.fn();

    register({
      currentConfig,
      setCurrentConfig: vi.fn(),
      isLoading: false,
      onToggleHelp: vi.fn(),
      setShowHelp,
      onToggleTranscriptMode,
      isInputEmpty: true,
    });

    const handler = shortcutHandlers.get('toggleTranscriptMode');
    expect(handler).toBeDefined();
    expect(handler?.()).toBe(true);
    expect(onToggleTranscriptMode).toHaveBeenCalledTimes(1);
    expect(saveConfigMock).not.toHaveBeenCalled();
    expect(setShowHelp).toHaveBeenCalledWith(false);
  });

  it('does not open transcript search while interactive dialogs are active', () => {
    const currentConfig: CurrentConfig = {
      provider: 'openai',
      model: 'gpt-5.4',
      thinking: false,
      reasoningMode: 'off',
      agentMode: 'ama',
      permissionMode: 'accept-edits',
    };

    const setShowHelp = vi.fn();
    const onOpenTranscriptSearch = vi.fn();

    register({
      currentConfig,
      setCurrentConfig: vi.fn(),
      isLoading: false,
      onToggleHelp: vi.fn(),
      setShowHelp,
      onOpenTranscriptSearch,
      canOpenTranscriptSearch: false,
      isInputEmpty: true,
    });

    const handler = shortcutHandlers.get('openTranscriptSearch');
    expect(handler).toBeDefined();
    expect(handler?.()).toBe(false);
    expect(onOpenTranscriptSearch).not.toHaveBeenCalled();
    expect(setShowHelp).not.toHaveBeenCalled();
  });

  // Regression: Shift-Tab cycle must NOT produce the deprecated
  // 'auto-in-project' alias, which (when persisted) triggers a startup
  // `console.warn` that bypasses the cell renderer and drifts the cursor
  // by one row, causing subsequent input to paint on the wrong terminal row.
  describe('togglePermissionMode cycle does not produce deprecated alias', () => {
    function setupAndCycle(startMode: 'plan' | 'accept-edits' | 'auto' | 'full-access' | 'auto-in-project') {
      let currentConfig: CurrentConfig = {
        provider: 'openai',
        model: 'gpt-5.4',
        thinking: false,
        reasoningMode: 'off',
        agentMode: 'ama',
        permissionMode: startMode,
      };
      const onSetPermissionMode = vi.fn();
      const onSavePermissionMode = vi.fn();
      register({
        currentConfig,
        setCurrentConfig: (updater) => {
          currentConfig =
            typeof updater === 'function' ? updater(currentConfig) : updater;
        },
        isLoading: false,
        onToggleHelp: vi.fn(),
        setShowHelp: vi.fn(),
        onSetPermissionMode,
        onSavePermissionMode,
        isInputEmpty: true,
      });
      const handler = shortcutHandlers.get('togglePermissionMode');
      handler?.();
      return { currentConfig, onSetPermissionMode, onSavePermissionMode };
    }

    it('plan → accept-edits', () => {
      const { currentConfig, onSavePermissionMode } = setupAndCycle('plan');
      expect(currentConfig.permissionMode).toBe('accept-edits');
      expect(onSavePermissionMode).toHaveBeenCalledWith('accept-edits');
    });

    it('accept-edits → auto (NOT auto-in-project — the bug fix)', () => {
      const { currentConfig, onSavePermissionMode } = setupAndCycle('accept-edits');
      expect(currentConfig.permissionMode).toBe('auto');
      expect(currentConfig.permissionMode).not.toBe('auto-in-project');
      expect(onSavePermissionMode).toHaveBeenCalledWith('auto');
    });

    it('auto → full-access', () => {
      const { currentConfig } = setupAndCycle('auto');
      expect(currentConfig.permissionMode).toBe('full-access');
    });

    it('full-access → plan (wrap)', () => {
      const { currentConfig } = setupAndCycle('full-access');
      expect(currentConfig.permissionMode).toBe('plan');
    });

    it('legacy auto-in-project config → full-access (treated as auto position)', () => {
      const { currentConfig } = setupAndCycle('auto-in-project');
      expect(currentConfig.permissionMode).toBe('full-access');
    });

    it('full 4-cycle from accept-edits never lands on auto-in-project', () => {
      const seen: string[] = [];
      let currentConfig: CurrentConfig = {
        provider: 'openai',
        model: 'gpt-5.4',
        thinking: false,
        reasoningMode: 'off',
        agentMode: 'ama',
        permissionMode: 'accept-edits',
      };
      for (let i = 0; i < 4; i++) {
        register({
          currentConfig,
          setCurrentConfig: (updater) => {
            currentConfig =
              typeof updater === 'function' ? updater(currentConfig) : updater;
          },
          isLoading: false,
          onToggleHelp: vi.fn(),
          setShowHelp: vi.fn(),
          isInputEmpty: true,
        });
        shortcutHandlers.get('togglePermissionMode')?.();
        seen.push(currentConfig.permissionMode);
      }
      expect(seen).not.toContain('auto-in-project');
      expect(seen).toEqual(['auto', 'full-access', 'plan', 'accept-edits']);
    });
  });

  it('blocks mode toggles while interactive dialogs are active', () => {
    let currentConfig: CurrentConfig = {
      provider: 'openai',
      model: 'gpt-5.4',
      thinking: false,
      reasoningMode: 'off',
      agentMode: 'ama',
      permissionMode: 'accept-edits',
    };

    const setShowHelp = vi.fn();

    register({
      currentConfig,
      setCurrentConfig: (updater) => {
        currentConfig =
          typeof updater === 'function'
            ? updater(currentConfig)
            : updater;
      },
      isLoading: false,
      onToggleHelp: vi.fn(),
      setShowHelp,
      isInteractiveDialogActive: true,
      isInputEmpty: true,
    });

    const toggleThinking = shortcutHandlers.get('toggleThinking');

    expect(toggleThinking).toBeDefined();
    expect(toggleThinking?.()).toBe(false);
    expect(saveConfigMock).not.toHaveBeenCalled();
    expect(setShowHelp).not.toHaveBeenCalled();
  });

  describe('Ctrl+T cycles the V2 reasoning effort ladder', () => {
    function mount(initial: Partial<CurrentConfig>) {
      let currentConfig: CurrentConfig = {
        provider: 'zhipu-coding',
        model: 'glm-5.2',
        thinking: true,
        reasoningMode: 'auto',
        agentMode: 'ama',
        permissionMode: 'accept-edits',
        ...initial,
      };
      const onSetThinking = vi.fn();
      const onSetReasoningMode = vi.fn();
      register({
        currentConfig,
        setCurrentConfig: (updater) => {
          currentConfig =
            typeof updater === 'function' ? updater(currentConfig) : updater;
        },
        isLoading: false,
        onToggleHelp: vi.fn(),
        setShowHelp: vi.fn(),
        onSetThinking,
        onSetReasoningMode,
        isInputEmpty: true,
      });
      return {
        step: () => shortcutHandlers.get('toggleThinking')?.(),
        get config() {
          return currentConfig;
        },
        onSetThinking,
        onSetReasoningMode,
      };
    }

    it('steps from auto (cleared) to the first rung off', () => {
      const h = mount({ effort: undefined, effortOverride: false });
      expect(h.step()).toBe(true);
      expect(h.config.effort).toBe('none');
      expect(h.config.effortOverride).toBe(true);
      expect(h.config.thinking).toBe(false);
      expect(h.config.reasoningMode).toBe('off');
      expect(saveConfigMock).toHaveBeenLastCalledWith({
        effort: 'none',
        thinking: false,
        reasoningMode: 'off',
      });
      expect(h.onSetThinking).toHaveBeenLastCalledWith(false);
    });

    it('steps off → low as an explicit override but keeps the auto escalation track', () => {
      const h = mount({ effort: 'none', effortOverride: true, thinking: false });
      expect(h.step()).toBe(true);
      expect(h.config.effort).toBe('low');
      expect(h.config.effortOverride).toBe(true);
      expect(h.config.thinking).toBe(true);
      // reasoningMode stays 'auto' (mirrors the `/effort` command, NOT a legacy
      // quick/balanced/deep mode). It is now a pure derived compat field — the
      // harness auto-UPGRADE mechanism it used to gate was retired with the
      // auto-reroute path, so a pinned `effort` is the only reasoning control.
      expect(h.config.reasoningMode).toBe('auto');
    });

    it('wraps from the last concrete rung max back through auto (clears override)', () => {
      const h = mount({ effort: 'max', effortOverride: true });
      // max → auto
      expect(h.step()).toBe(true);
      expect(h.config.effort).toBeUndefined();
      expect(h.config.effortOverride).toBe(false);
      expect(h.config.reasoningMode).toBe('auto');
      expect(saveConfigMock).toHaveBeenLastCalledWith({
        effort: undefined,
        thinking: true,
        reasoningMode: 'auto',
      });
    });

    it('clamps a stale higher effort onto the active ladder instead of jumping to off', () => {
      // Opus-4.7 pinned `xhigh`, then switched to a model whose ladder skips it
      // (e.g. glm/sonnet: … high → max). The V1 indexOf('xhigh') === -1 wrapped
      // to cycle[0] === 'off', silently disabling thinking on a model switch.
      effortCycleMock.mockReturnValue(['off', 'low', 'medium', 'high', 'max', 'auto']);
      const h = mount({ effort: 'xhigh', effortOverride: true, thinking: true });
      expect(h.step()).toBe(true);
      // Clamp xhigh down to the nearest rung at-or-below it (high), then advance → max.
      expect(h.config.effort).toBe('max');
      expect(h.config.effort).not.toBe('none');
      expect(h.config.effortOverride).toBe(true);
      expect(h.config.thinking).toBe(true);
      expect(h.config.reasoningMode).toBe('auto');
    });

    it('advances from the plan-mode effort rather than wrapping auto → off in plan mode', () => {
      // In plan mode with no session override the status bar shows `planModeEffort`.
      // The V1 toggle ignored it (read effortOverride/effort → 'auto') and stepped
      // auto → cycle[0] === 'off', disabling thinking on the first keypress.
      const h = mount({
        permissionMode: 'plan',
        planModeEffort: 'high',
        effort: undefined,
        effortOverride: false,
        thinking: true,
      });
      expect(h.step()).toBe(true);
      // high → xhigh on the full ladder, persisted as an explicit session override.
      expect(h.config.effort).toBe('xhigh');
      expect(h.config.effort).not.toBe('none');
      expect(h.config.effortOverride).toBe(true);
      expect(h.config.thinking).toBe(true);
      expect(h.config.reasoningMode).toBe('auto');
    });
  });

  it('leaves Ctrl+C to the REPL ladder instead of registering a second interrupt', () => {
    register({
      currentConfig: { provider: 'openai', model: 'gpt-5.4', thinking: false,
        reasoningMode: 'off', agentMode: 'ama', permissionMode: 'accept-edits' },
      setCurrentConfig: vi.fn(), isLoading: true, onToggleHelp: vi.fn(), setShowHelp: vi.fn(), isInputEmpty: true,
    });
    expect(shortcutHandlers.has('interrupt')).toBe(false);
  });

  it('binds interrupt to Ctrl+C while loading', () => {
    const interrupt = DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'interrupt');
    expect(interrupt?.defaultBindings).toContainEqual({ key: 'c', ctrl: true });
    expect(interrupt?.defaultBindings).not.toContainEqual({ key: 'escape' });
  });

  it('cycles the permission mode under any focus and wires TUI v2 session/quit shortcuts', () => {
    const currentConfig: CurrentConfig = {
      provider: 'openai',
      model: 'gpt-5.4',
      thinking: false,
      reasoningMode: 'off',
      agentMode: 'ama',
      permissionMode: 'accept-edits',
    };
    const setCurrentConfig = vi.fn();
    const onToggleSessions = vi.fn();
    const onNewSession = vi.fn();
    const onResumeSession = vi.fn();
    const onQuit = vi.fn();

    register({
      currentConfig,
      setCurrentConfig,
      isLoading: false,
      onToggleHelp: vi.fn(),
      setShowHelp: vi.fn(),
      isInputEmpty: true,
      onToggleSessions,
      onNewSession,
      onResumeSession,
      onQuit,
    });

    expect(shortcutHandlers.get('togglePermissionMode')?.()).toBe(true);
    expect(setCurrentConfig).toHaveBeenCalledTimes(1);

    expect(shortcutHandlers.get('toggleSessions')?.()).toBe(true);
    expect(onToggleSessions).toHaveBeenCalledTimes(1);
    expect(shortcutHandlers.get('newSession')?.()).toBe(true);
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(shortcutHandlers.get('resumeSession')?.()).toBe(true);
    expect(onResumeSession).toHaveBeenCalledTimes(1);
    expect(shortcutHandlers.get('quit')?.()).toBe(true);
    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  it('wires toggleTaskPanel and gates newSession / resumeSession while loading on canSwitchSessionsWhileLoading', () => {
    const currentConfig: CurrentConfig = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      thinking: false,
      reasoningMode: 'off',
      agentMode: 'ama',
      permissionMode: 'accept-edits',
    };
    const onToggleTaskPanel = vi.fn();
    const onNewSession = vi.fn();
    const onResumeSession = vi.fn();

    register({
      currentConfig,
      setCurrentConfig: vi.fn(),
      isLoading: true,
      onToggleHelp: vi.fn(),
      setShowHelp: vi.fn(),
      isInputEmpty: true,
      onToggleTaskPanel,
      onNewSession,
      onResumeSession,
      canSwitchSessionsWhileLoading: false,
    });

    expect(shortcutHandlers.get('toggleTaskPanel')?.()).toBe(true);
    expect(onToggleTaskPanel).toHaveBeenCalledTimes(1);
    expect(shortcutHandlers.get('newSession')?.()).toBe(false);
    expect(shortcutHandlers.get('resumeSession')?.()).toBe(false);
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onResumeSession).not.toHaveBeenCalled();

    register({
      currentConfig,
      setCurrentConfig: vi.fn(),
      isLoading: true,
      onToggleHelp: vi.fn(),
      setShowHelp: vi.fn(),
      isInputEmpty: true,
      onToggleTaskPanel,
      onNewSession,
      onResumeSession,
      canSwitchSessionsWhileLoading: true,
    });

    expect(shortcutHandlers.get('newSession')?.()).toBe(true);
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(shortcutHandlers.get('resumeSession')?.()).toBe(true);
    expect(onResumeSession).toHaveBeenCalledTimes(1);
  });
});
