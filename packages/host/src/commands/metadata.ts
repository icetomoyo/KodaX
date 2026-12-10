export type CommandSource = 'builtin' | 'extension' | 'skill' | 'prompt';

export type CommandPriority = 'critical' | 'high' | 'medium' | 'low';

export interface CommandHook {
  matcher?: string;
  command: string;
}

export interface CommandHooks {
  SessionStart?: CommandHook[];
  UserPromptSubmit?: CommandHook[];
  PreToolUse?: CommandHook[];
  PostToolUse?: CommandHook[];
  Stop?: CommandHook[];
  SubagentStop?: CommandHook[];
  Notification?: CommandHook[];
}

export interface CommandExecutionMetadata {
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
  hooks?: CommandHooks;
  frontmatter?: Record<string, unknown>;
}

/** The `/help` sections, in display order. Every user-facing built-in command names one. */
export const HELP_CATEGORIES = [
  'General', 'Session', 'Permission', 'Settings', 'Tasks', 'Skills and Memory', 'Integrations',
] as const;
export type CommandCategory = typeof HELP_CATEGORIES[number];

export interface CommandInfo {
  name: string;
  aliases?: string[];
  description: string;
  category?: CommandCategory;
  source: CommandSource;
  usage?: string;
  priority?: CommandPriority;
  location?: 'user' | 'project' | 'path';
  path?: string;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
}

export type CommandMetadata = Omit<CommandInfo, 'source'> & { source?: CommandSource };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveArgumentHintFromUsage(usage: string | undefined, name: string): string | undefined {
  if (!usage) {
    return undefined;
  }

  const normalizedUsage = usage.trim();
  if (!normalizedUsage.startsWith('/')) {
    return undefined;
  }

  const prefixPattern = new RegExp(`^/${escapeRegExp(name)}(?:\\s+)?`, 'i');
  const derivedHint = normalizedUsage.replace(prefixPattern, '').trim();
  return derivedHint.length > 0 ? derivedHint : undefined;
}

export function normalizeCommand<T extends CommandMetadata>(
  cmd: T,
  source: CommandSource = 'builtin'
) {
  return {
    ...cmd,
    source: cmd.source ?? source,
    userInvocable: cmd.userInvocable ?? true,
    disableModelInvocation: cmd.disableModelInvocation ?? false,
    argumentHint: cmd.argumentHint ?? deriveArgumentHintFromUsage(cmd.usage, cmd.name),
  };
}
