import { DEFAULT_SHORTCUTS } from "../shortcuts/defaultShortcuts.js";
import { getShortcutsRegistry } from "../shortcuts/ShortcutsRegistry.js";
import type {
  ShortcutActionId,
  ShortcutCategory,
  ShortcutDefinition,
} from "../shortcuts/types.js";

/** Columns the composer box takes around its text: two borders and one column of padding each side. */
export const TEXT_INPUT_CHROME_COLUMNS = 4;

export interface HelpMenuItem {
  id: string;
  label: string;
}

export interface HelpMenuSection {
  id: string;
  title: string;
  items: HelpMenuItem[];
}

const HELP_MENU_CATEGORY_ORDER: ShortcutCategory[] = [
  "global",
  "mode",
  "navigation",
  "editing",
];

const HELP_MENU_SHORTCUT_IDS_BY_CATEGORY: Record<ShortcutCategory, ShortcutActionId[]> = {
  global: ["showHelp", "interrupt", "newSession", "quit"],
  mode: [
    "toggleThinking",
    "toggleTranscriptMode",
    "togglePermissionMode",
  ],
  navigation: [
    "cycleFocus",
    "toggleSessions",
    "resumeSession",
    "openTranscriptSearch",
    "historyUp",
    "historyDown",
    "moveToStart",
    "moveToEnd",
  ],
  editing: [
    "steerInput",
    "acceptCompletion",
    "cancelInput",
    "newline",
    "killLineRight",
    "killLineLeft",
    "deleteWordLeft",
  ],
};

const HELP_MENU_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  global: "Global",
  mode: "Modes",
  navigation: "Navigation",
  editing: "Editing",
};

// The same keys work after Tab and in the Ctrl+O detail view.
const TRANSCRIPT_HELP_SECTION: HelpMenuSection = {
  id: "transcript",
  title: "Messages",
  items: [
    { id: "move", label: "↑↓ or j/k move between messages" },
    { id: "act", label: "Enter expand | c copy | f fork | r rewind" },
    { id: "browse", label: "PgUp/PgDn scroll" },
    { id: "match", label: "n/N next match" },
    { id: "exit", label: "Esc back" },
  ],
};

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

function buildMenuItemLabel(definition: ShortcutDefinition): string {
  const binding = resolveShortcutBindingLabel(definition.id) ?? definition.id;
  return `${binding} ${definition.name}`;
}

function resolveShortcutDefinition(id: ShortcutActionId): ShortcutDefinition | undefined {
  const registry = getShortcutsRegistry();
  const registered = registry.getAllShortcuts().find((shortcut) => shortcut.definition.id === id);
  return registered?.definition ?? DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === id);
}

/** Which provider and Session the `?` page names; `/status` shows the rest. */
export interface HelpMenuSession {
  provider: string;
  model?: string;
  sessionId: string;
}

export function buildHelpMenuSections(session?: HelpMenuSession): HelpMenuSection[] {
  const shortcutSections = HELP_MENU_CATEGORY_ORDER.map((category) => {
    const items = HELP_MENU_SHORTCUT_IDS_BY_CATEGORY[category]
      .map((id) => resolveShortcutDefinition(id))
      .filter((definition): definition is ShortcutDefinition => Boolean(definition))
      .map((definition) => ({
        id: definition.id,
        label: buildMenuItemLabel(definition),
      }));

    return {
      id: category,
      title: HELP_MENU_CATEGORY_LABELS[category],
      items,
    } satisfies HelpMenuSection;
  }).filter((section) => section.items.length > 0);

  const sessionSection: HelpMenuSection[] = session ? [{
    id: "session",
    title: "Session",
    items: [
      { id: "provider", label: session.model ? `${session.provider}/${session.model}` : session.provider },
      { id: "session-id", label: `session ${session.sessionId}` },
      { id: "status", label: "/status for the rest" },
    ],
  }] : [];
  return [...shortcutSections, TRANSCRIPT_HELP_SECTION, ...sessionSection];
}

export const HELP_BAR_HORIZONTAL_PADDING = 2;
export const HELP_BAR_SPACER_ROWS = 1;
export const HELP_MENU_CHROME_ROWS = 4;
export const MESSAGE_LIST_VERTICAL_PADDING_ROWS = 2;
