import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetTerminalCapabilityCachesForTest,
  setWindowsCodePageForTest,
  steerKeyLabel,
  supportsCtrlEnter,
  supportsUnicode,
} from './terminalCapabilities.js';

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });

  try {
    return fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, 'platform', descriptor);
    }
  }
}

describe('terminalCapabilities', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LC_ALL;
    delete process.env.LC_CTYPE;
    delete process.env.LANG;
    delete process.env.WT_SESSION;
    delete process.env.TERM_PROGRAM;
    resetTerminalCapabilityCachesForTest();
  });

  it('detects unicode from UTF-8 locale settings', () => {
    process.env.LANG = 'en_US.UTF-8';
    expect(supportsUnicode()).toBe(true);
  });

  it('treats Windows Terminal and VS Code as unicode-capable on win32', () => {
    withPlatform('win32', () => {
      process.env.WT_SESSION = 'session';
      expect(supportsUnicode()).toBe(true);
    });
  });

  it('checks the active Windows code page when other hints are absent', () => {
    withPlatform('win32', () => {
      setWindowsCodePageForTest('65001');
      expect(supportsUnicode()).toBe(true);
    });
  });

  it('returns false for non-UTF Windows code pages without modern terminal hints', () => {
    withPlatform('win32', () => {
      setWindowsCodePageForTest('936');
      expect(supportsUnicode()).toBe(false);
    });
  });

  it('detects Ctrl+Enter support on modern local terminals and falls back to Alt+Enter on SSH/tmux/legacy', () => {
    expect(supportsCtrlEnter({ WT_SESSION: '1' })).toBe(true);
    expect(steerKeyLabel({ WT_SESSION: '1' })).toBe('Ctrl+Enter');
    expect(supportsCtrlEnter({ TERM_PROGRAM: 'iTerm.app' })).toBe(true);
    expect(supportsCtrlEnter({ KITTY_WINDOW_ID: '1' })).toBe(true);
    expect(supportsCtrlEnter({ TERM_PROGRAM: 'vscode' })).toBe(true);

    // SSH and tmux fall back to Alt+Enter
    expect(supportsCtrlEnter({ WT_SESSION: '1', SSH_TTY: '/dev/pts/0' })).toBe(false);
    expect(steerKeyLabel({ WT_SESSION: '1', SSH_CONNECTION: '1 2 3 4' })).toBe('Alt+Enter');
    expect(supportsCtrlEnter({ TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/tmux' })).toBe(false);
    expect(steerKeyLabel({ TERM: 'xterm-256color' })).toBe('Alt+Enter');
  });
});
