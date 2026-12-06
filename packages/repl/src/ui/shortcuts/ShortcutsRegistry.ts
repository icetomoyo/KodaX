/**
 * ShortcutsRegistry - Centralized Keyboard Shortcuts Management
 * 快捷键注册表 - 集中式键盘快捷键管理
 *
 * Singleton pattern for managing all keyboard shortcuts
 * 单例模式，用于管理所有键盘快捷键
 *
 * Features:
 * - Register/unregister shortcuts
 * - Context-aware shortcut matching
 * - Priority-based conflict resolution
 */

import type { KeyInfo } from '../types.js';
import {
  normalizeBindingSteps,
  type ShortcutActionId,
  type KeyBinding,
  type KeyChord,
  type ShortcutContext,
  type ShortcutDefinition,
  type ShortcutHandler,
  type RegisteredShortcut,
} from './types.js';

/** Only length-1 key sequences execute today; multi-chord sequences stay inert until enabled. */
const ACTIVE_MAX_SEQUENCE_LENGTH = 1;

/**
 * ShortcutsRegistry - Singleton class for managing keyboard shortcuts
 * ShortcutsRegistry - 管理键盘快捷键的单例类
 */
export class ShortcutsRegistry {
  private static instance: ShortcutsRegistry | null = null;

  /** Registered shortcuts by action ID - 按 ID 注册的快捷键 */
  private shortcuts: Map<ShortcutActionId, RegisteredShortcut> = new Map();

  /**
   * Get singleton instance
   * 获取单例实例
   */
  public static getInstance(): ShortcutsRegistry {
    if (!ShortcutsRegistry.instance) {
      ShortcutsRegistry.instance = new ShortcutsRegistry();
    }
    return ShortcutsRegistry.instance;
  }

  /**
   * Reset singleton (for testing)
   * 重置单例（用于测试）
   */
  public static resetInstance(): void {
    ShortcutsRegistry.instance = null;
  }

  /**
   * Register a shortcut definition
   * 注册快捷键定义
   */
  public register(definition: ShortcutDefinition): void {
    const existing = this.shortcuts.get(definition.id);
    this.shortcuts.set(definition.id, {
      definition,
      effectiveBindings: existing?.effectiveBindings ?? definition.defaultBindings,
      handler: existing?.handler,
    });
  }

  /**
   * Register multiple shortcut definitions
   * 注册多个快捷键定义
   */
  public registerAll(definitions: ShortcutDefinition[]): void {
    for (const def of definitions) {
      this.register(def);
    }
  }

  /**
   * Unregister a shortcut
   * 注销快捷键
   */
  public unregister(actionId: ShortcutActionId): boolean {
    return this.shortcuts.delete(actionId);
  }

  /**
   * Set handler for a shortcut
   * 设置快捷键的处理函数
   */
  public setHandler(actionId: ShortcutActionId, handler: ShortcutHandler | undefined): void {
    const entry = this.shortcuts.get(actionId);
    if (entry) {
      entry.handler = handler;
    }
  }

  /**
   * Find matching shortcut for a single key event.
   */
  public findMatchingShortcut(
    keyInfo: KeyInfo,
    context: ShortcutContext
  ): RegisteredShortcut | null {
    return this.findMatchingShortcutForSequence([keyInfo], context);
  }

  /**
   * Find matching shortcut for a sequence of key events (FEATURE_324 U09).
   * Only sequences up to `ACTIVE_MAX_SEQUENCE_LENGTH` (currently 1) execute.
   */
  public findMatchingShortcutForSequence(
    sequence: readonly KeyInfo[],
    context: ShortcutContext,
  ): RegisteredShortcut | null {
    if (sequence.length === 0 || sequence.length > ACTIVE_MAX_SEQUENCE_LENGTH) {
      return null;
    }

    let bestMatch: RegisteredShortcut | null = null;
    let bestPriority = -Infinity;

    for (const entry of this.shortcuts.values()) {
      const defContext = entry.definition.context;
      if (defContext !== 'global' && defContext !== context) {
        continue;
      }
      if (!this.matchesSequenceBinding(sequence, entry.effectiveBindings)) {
        continue;
      }
      if (!entry.handler) {
        continue;
      }
      if (entry.definition.priority > bestPriority) {
        bestPriority = entry.definition.priority;
        bestMatch = entry;
      }
    }

    return bestMatch;
  }

  /**
   * True when at least one registered shortcut has a multi-chord binding whose
   * leading chords match `prefix` (foundation for future chord sequences).
   */
  public hasSequencePrefix(
    prefix: readonly KeyInfo[],
    context: ShortcutContext,
  ): boolean {
    if (prefix.length === 0) return false;
    for (const entry of this.shortcuts.values()) {
      const defContext = entry.definition.context;
      if (defContext !== 'global' && defContext !== context) continue;
      for (const binding of entry.effectiveBindings) {
        const steps = normalizeBindingSteps(binding);
        if (steps.length > prefix.length && prefix.every((key, i) => this.matchesChord(key, steps[i]!))) {
          return true;
        }
      }
    }
    return false;
  }

  private matchesChord(keyInfo: KeyInfo, chord: KeyChord): boolean {
    const eventKey = this.normalizeKeyName(keyInfo.name);
    const bindingKey = this.normalizeKeyName(chord.key);
    if (eventKey !== bindingKey) return false;
    return (chord.ctrl ?? false) === keyInfo.ctrl
      && (chord.shift ?? false) === keyInfo.shift
      && (chord.meta ?? false) === keyInfo.meta;
  }

  private matchesSequenceBinding(sequence: readonly KeyInfo[], bindings: readonly KeyBinding[]): boolean {
    for (const binding of bindings) {
      const steps = normalizeBindingSteps(binding);
      if (steps.length !== sequence.length) continue;
      if (steps.every((chord, idx) => this.matchesChord(sequence[idx]!, chord))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Normalize key name for comparison
   * 规范化按键名称用于比较
   */
  private normalizeKeyName(key: string): string {
    // Map common aliases
    const aliases: Record<string, string> = {
      return: 'enter',
      esc: 'escape',
      del: 'delete',
      backspace: 'backspace',
      ' ': 'space',
    };

    const normalized = key.toLowerCase();
    return aliases[normalized] ?? normalized;
  }

  /**
   * Execute shortcut handler if matched
   * 如果匹配则执行快捷键处理函数
   *
   * @param keyInfo - Key event info - 按键事件信息
   * @param context - Current context - 当前上下文
   * @returns true if shortcut was handled - 如果快捷键被处理则返回 true
   */
  public executeShortcut(keyInfo: KeyInfo, context: ShortcutContext): boolean {
    const match = this.findMatchingShortcut(keyInfo, context);
    if (match?.handler) {
      const result = match.handler(keyInfo);
      return result === true;
    }
    return false;
  }

  /**
   * Get all registered shortcuts
   * 获取所有已注册的快捷键
   */
  public getAllShortcuts(): RegisteredShortcut[] {
    return Array.from(this.shortcuts.values());
  }

  /**
   * Get shortcuts by category
   * 按分类获取快捷键
   */
  public getShortcutsByCategory(category: ShortcutDefinition['category']): RegisteredShortcut[] {
    return this.getAllShortcuts().filter((s) => s.definition.category === category);
  }

  /**
   * Get shortcuts by context
   * 按上下文获取快捷键
   */
  public getShortcutsByContext(context: ShortcutContext): RegisteredShortcut[] {
    return this.getAllShortcuts().filter((s) => {
      const defContext = s.definition.context;
      return defContext === 'global' || defContext === context;
    });
  }

  /**
   * Format a single chord or sequence binding for display.
   */
  public formatChord(chord: KeyChord): string {
    const parts: string[] = [];
    if (chord.ctrl) parts.push('Ctrl');
    if (chord.meta) parts.push('Alt');
    if (chord.shift) parts.push('Shift');

    const lower = chord.key.toLowerCase();
    const specialLabels: Record<string, string> = {
      enter: 'Enter',
      return: 'Enter',
      tab: 'Tab',
      escape: 'Esc',
      esc: 'Esc',
      up: '↑',
      down: '↓',
      left: '←',
      right: '→',
    };
    const keyName = specialLabels[lower]
      ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key.charAt(0).toUpperCase() + chord.key.slice(1));
    parts.push(keyName);

    return parts.join('+');
  }

  public formatBinding(binding: KeyBinding): string {
    return normalizeBindingSteps(binding).map((chord) => this.formatChord(chord)).join(' ');
  }

  /**
   * Format all bindings for a shortcut
   * 格式化快捷键的所有绑定
   */
  public formatBindings(bindings: readonly KeyBinding[]): string {
    return bindings.map((b) => this.formatBinding(b)).join(' or ');
  }
}

// Export singleton getter
export const getShortcutsRegistry = (): ShortcutsRegistry => ShortcutsRegistry.getInstance();
