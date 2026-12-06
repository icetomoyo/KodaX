import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyInfo } from '../types.js';
import { DEFAULT_SHORTCUTS } from './defaultShortcuts.js';
import { ShortcutsRegistry } from './ShortcutsRegistry.js';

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

describe('ShortcutsRegistry', () => {
  beforeEach(() => {
    ShortcutsRegistry.resetInstance();
  });

  it('preserves registered handlers when defaults are re-registered during rerender', () => {
    const registry = ShortcutsRegistry.getInstance();
    const handler = vi.fn(() => true);

    registry.registerAll(DEFAULT_SHORTCUTS);
    registry.setHandler('toggleThinking', handler);

    registry.registerAll(DEFAULT_SHORTCUTS);

    const handled = registry.executeShortcut(
      createKey({ name: 't', sequence: '\u0014', ctrl: true }),
      'input',
    );

    expect(handled).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('supports key sequence bindings in the data shape while executing length-1 sequences', () => {
    const registry = ShortcutsRegistry.getInstance();

    // Multi-chord binding shape is accepted, formatted with spaces, and recognized as a prefix,
    // while only length-1 sequences execute today (FEATURE_324 U09).
    const multiStep = { steps: [{ key: 'k', ctrl: true }, { key: 's', ctrl: true }] };
    expect(registry.formatBinding(multiStep)).toBe('Ctrl+K Ctrl+S');
    expect(registry.formatChord({ key: 'up' })).toBe('↑');
    expect(registry.formatChord({ key: 'down' })).toBe('↓');
    expect(registry.formatChord({ key: 'backspace', meta: true })).toBe('Alt+Backspace');

    registry.register({
      id: 'toggleSessions',
      name: 'Toggle Sessions',
      description: 'Open or close the session list',
      defaultBindings: [multiStep, { key: '\\', ctrl: true }],
      context: 'global',
      priority: 150,
      category: 'navigation',
    });
    const handler = vi.fn(() => true);
    registry.setHandler('toggleSessions', handler);

    // Prefix detection works over sequences without hardcoding single-key matching
    expect(registry.hasSequencePrefix([createKey({ name: 'k', ctrl: true })], 'input')).toBe(true);
    // Multi-step sequence does not execute yet (only length-1 sequences are active)
    expect(registry.findMatchingShortcutForSequence([
      createKey({ name: 'k', ctrl: true }),
      createKey({ name: 's', ctrl: true }),
    ], 'input')).toBeNull();
    // Single-step Ctrl+\ executes normally
    expect(registry.executeShortcut(createKey({ name: '\\', sequence: '\x1c', ctrl: true }), 'input')).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('registers the TUI v2 bindings while keeping Ctrl+W, Ctrl+E and Ctrl+T intact', () => {
    const registry = ShortcutsRegistry.getInstance();
    registry.registerAll(DEFAULT_SHORTCUTS);
    const byId = new Map(registry.getAllShortcuts().map((entry) => [entry.definition.id, entry]));

    expect(registry.formatBindings(byId.get('toggleSessions')!.effectiveBindings)).toBe('Ctrl+\\ or Ctrl+G');
    expect(registry.formatBindings(byId.get('newSession')!.effectiveBindings)).toBe('Ctrl+N');
    expect(registry.formatBindings(byId.get('resumeSession')!.effectiveBindings)).toBe('Ctrl+R');
    expect(registry.formatBindings(byId.get('quit')!.effectiveBindings)).toBe('Ctrl+Q');
    expect(registry.formatBindings(byId.get('steerInput')!.effectiveBindings)).toBe('Ctrl+Enter or Alt+Enter');
    expect(registry.formatBindings(byId.get('deleteWordLeft')!.effectiveBindings)).toContain('Ctrl+W');
    expect(registry.formatBindings(byId.get('moveToEnd')!.effectiveBindings)).toBe('Ctrl+E');
    expect(registry.formatBindings(byId.get('toggleThinking')!.effectiveBindings)).toBe('Ctrl+T');
  });
});
