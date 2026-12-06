import { DEFAULT_SHORTCUTS } from "../shortcuts/defaultShortcuts.js";
import { getShortcutsRegistry } from "../shortcuts/ShortcutsRegistry.js";
import type { ShortcutActionId, ShortcutDefinition } from "../shortcuts/types.js";

/** The user's current binding for an action, e.g. `Ctrl+O`; several join with ` or `. */
export function resolveShortcutBindingLabel(id: ShortcutActionId): string | undefined {
  const registry = getShortcutsRegistry();
  const registered = registry.getAllShortcuts().find((shortcut) => shortcut.definition.id === id);
  if (registered?.effectiveBindings?.length) {
    return registry.formatBindings(registered.effectiveBindings);
  }

  const fallback = DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === id);
  if (fallback?.defaultBindings?.length) {
    return registry.formatBindings(fallback.defaultBindings);
  }

  return undefined;
}

function resolveShortcutDefinition(id: ShortcutActionId): ShortcutDefinition | undefined {
  const registry = getShortcutsRegistry();
  const registered = registry.getAllShortcuts().find((shortcut) => shortcut.definition.id === id);
  return registered?.definition ?? DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === id);
}

/** An action's current binding and its registry name, as the `?` page lists it; none when unbound. */
export function resolveShortcutEntry(id: ShortcutActionId): { key: string; name: string } | undefined {
  const key = resolveShortcutBindingLabel(id);
  const name = resolveShortcutDefinition(id)?.name;
  return key && name ? { key, name } : undefined;
}
