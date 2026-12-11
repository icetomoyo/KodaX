import { randomUUID } from 'node:crypto';
import chalk from 'chalk';
import { InteractiveContext } from './context.js';
import { type ExtensionCommandDefinition, type ExtensionCommandResult, getActiveExtensionRuntime, type KodaXRepoIntelligenceMode, resolveKodaXManual } from '@kodax-ai/coding';
import type { ClientCommandInfo, ClientCommandInput, ClientCommandService } from '@kodax-ai/coding/client-contract';
import { emitKodaXDiagnostic, type KodaXDiagnosticLevel, type SkillMetadata } from '@kodax-ai/agent';
import { assertSingleKnownUserSkillReference, loadCurrentSkillRegistry, MultipleUserSkillReferencesError, prepareUserSkillInvocation, resolveUserSkillReference } from './user-skill-invocation.js';
import { copyCommand } from '../commands/copy-command.js';
import { backgroundCommand } from '../commands/background-command.js';
import { memoryCommand } from '../commands/note-memory-command.js';
import { goalCommand } from '../commands/goal-command.js';
import { workflowCommand } from '../commands/workflow-command.js';
import { newCommand } from '../commands/new-command.js';
import { recoverCommand } from '../commands/recover-command.js';
import { reviewCommand } from '../commands/review-command.js';
import { agentsCommand } from '../commands/agents-command.js';
import { workModeCommand } from '../commands/work-mode-command.js';
import { scriptCommand } from '../commands/script-command.js';
import { clientCommandResult, type CommandCallbacks, type CommandInvocationRequest, type CommandWorkflowInvocationRequest, type CurrentConfig, HELP_CATEGORIES, type Command as RegisteredCommand, type CommandHandler as RegisteredCommandHandler, type RuntimeSurfaceMode, type RuntimeSurfaceStatus, type SessionCommandBinding, type SessionCompactBinding, type SessionGoalBinding } from '../commands/types.js';
import { CommandRegistry } from '../commands/registry.js';
import { registerBuiltinList } from '../commands/register-builtin-list.js';
import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
import { registerProjectCommands } from '@kodax-ai/host/internal/commands/inventory';
import {
  commandRegistry,
  getActiveExtensionCommand,
  getExtensionRuntimeDiagnostics,
} from './commands/shared.js';

export type {
  CommandCallbacks,
  CurrentConfig,
  RuntimeSurfaceMode,
  RuntimeSurfaceStatus,
  SessionCommandBinding,
  SessionCompactBinding,
  SessionGoalBinding,
};
import {
  exitCommand,
  sideCommand,
  renameCommand,
  clearCommand,
  costCommand,
  pasteCommand,
  compactCommand,
  saveCommand,
  loadCommand,
  treeCommand,
  forkCommand,
  rewindCommand,
  sessionsCommand,
  historyCommand,
  deleteCommand,
} from './commands/session-commands.js';
import {
  fallbackCommand,
  modeCommand,
  modelCommand,
  providerCommand,
  reasoningCommand,
  effortCommand,
  agentModeCommand,
  autoCommand,
} from './commands/model-commands.js';
import {
  worktreeCommand,
  reloadCommand,
  extensionsCommand,
  sandboxCommand,
  mcpCommand,
  repoIntelCommand,
  skillCommand,
} from './commands/integrations-commands.js';
import {
  setupCommand,
  tasksCommand,
  changelogCommand,
  statusCommand,
  stallLogCommand,
} from './commands/system-commands.js';

// Builtin commands use the shared command definition so registry metadata stays in one model.
export type CommandHandler = RegisteredCommandHandler;

export type Command = RegisteredCommand;

export const BUILTIN_COMMANDS: Command[] = [
  workModeCommand,
  scriptCommand,
  {
    ...BUILTIN_COMMAND_METADATA['help'],
    handler: async (args, context, callbacks) => {
      if (args.length > 0) {
        const name = args[0]!;
        if (commandRegistry.size === 0) {
          initCommandRegistry();
        }
        const isKnownCommand =
          commandRegistry.has(name.toLowerCase()) || Boolean(getActiveExtensionCommand(name));
        if (isKnownCommand) {
          // Show detailed help for a specific command.
          printDetailedHelp(name, args.slice(1));
        } else if (callbacks?.commandClient && await isRegisteredHostCommand(
          { command: name.toLowerCase(), args: [] }, context.gitRoot, callbacks.listHostCommands,
        )) {
          return clientCommandResult(await callbacks.commandClient.execute({
            sessionId: context.sessionId, inputId: randomUUID(), name, args: ['--help', ...args.slice(1)],
          }));
        } else {
          // FEATURE_218 — fall through to the KodaX self-knowledge manual for
          // product topics (/help providers, /help config, ...). Unknown topics
          // return the manual index, not an "unknown command" error.
          printManualTopic(name);
        }
      } else {
        printHelp(await callbacks?.listHostCommands?.(context.gitRoot ?? process.cwd()));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/help - Show Command Help\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /help              ') + 'Show all available commands');
      console.log(chalk.dim('  /help <command>    ') + 'Show detailed help for a specific command');
      console.log(chalk.dim('  /<command> help    ') + 'Shortcut for command-specific help');
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /help              ') + '# List all commands');
      console.log(chalk.dim('  /help mode         ') + '# Detailed help for /mode');
      console.log(chalk.dim('  /mode help         ') + '# Same detailed help shortcut');
      console.log();
    },
  },
  setupCommand,
  exitCommand,
  sideCommand,
  renameCommand,
  worktreeCommand,
  tasksCommand,
  changelogCommand,
  clearCommand,
  costCommand,
  pasteCommand,
  compactCommand,
  reloadCommand,
  extensionsCommand,
  sandboxCommand,
  statusCommand,
  mcpCommand,
  repoIntelCommand,
  fallbackCommand,
  modeCommand,
  saveCommand,
  loadCommand,
  treeCommand,
  forkCommand,
  rewindCommand,
  sessionsCommand,
  historyCommand,
  deleteCommand,
  modelCommand,
  providerCommand,
  reasoningCommand,
  effortCommand,
  agentModeCommand,
  autoCommand,
  skillCommand,
  stallLogCommand,
  copyCommand,
  memoryCommand,
  goalCommand,
  workflowCommand,
  newCommand,
  recoverCommand,
  reviewCommand,
  agentsCommand,
  backgroundCommand,
];

// Print help.
/** Removed commands and what replaces them, so a habit gets a pointer instead of "unknown command". */
const RETIRED_COMMANDS: Readonly<Record<string, string>> = {
  repointel: '/repo-intel status',
  ri: '/repo-intel status',
  plan: '/mode plan',
};

const REPO_INTELLIGENCE_MODES: KodaXRepoIntelligenceMode[] = [
  'auto',
  'off',
  'light',
  'full',
];

function printCommandSection(
  title: string,
  commands: Array<{ name: string; aliases?: string[]; description: string }>
): void {
  if (commands.length === 0) {
    return;
  }

  console.log(chalk.dim(`${title}:`));
  for (const cmd of commands) {
    const aliasLabel = cmd.aliases?.length ? ` (${cmd.aliases.join(', ')})` : '';
    console.log(`  ${chalk.cyan(`/${cmd.name}`)}${chalk.dim(aliasLabel)} ${cmd.description}`);
  }
  console.log();
}

function printHelp(hostCommands: readonly ClientCommandInfo[] = []): void {
  console.log(chalk.bold('\nAvailable Commands:\n'));
  const registry = getCommandRegistry();
  const categorizedNames = new Set<string>();

  for (const category of HELP_CATEGORIES) {
    const commands = registry.getAll()
      .filter((cmd) => cmd.userInvocable !== false && cmd.category === category);
    for (const cmd of commands) {
      categorizedNames.add(cmd.name.toLowerCase());
    }
    printCommandSection(category, commands);
  }

  const dynamicSections = new Map<string, Array<{ name: string; aliases?: string[]; description: string }>>();
  for (const cmd of registry.getAll()) {
    if (cmd.userInvocable === false) {
      continue;
    }

    if (categorizedNames.has(cmd.name.toLowerCase())) {
      continue;
    }

    const sectionTitle = cmd.source === 'extension'
      ? 'Extensions'
      : cmd.source === 'skill'
        ? 'Skill Commands'
        : cmd.source === 'prompt'
          ? 'Prompt Commands'
          : 'Other Commands';

    const commands = dynamicSections.get(sectionTitle) ?? [];
    commands.push(cmd);
    categorizedNames.add(cmd.name.toLowerCase());
    dynamicSections.set(sectionTitle, commands);
  }

  for (const cmd of getActiveExtensionCommands()) {
    if (categorizedNames.has(cmd.name.toLowerCase())) {
      continue;
    }

    const commands = dynamicSections.get('Extensions') ?? [];
    commands.push({
      name: cmd.name,
      aliases: cmd.aliases,
      description: cmd.description,
    });
    categorizedNames.add(cmd.name.toLowerCase());
    dynamicSections.set('Extensions', commands);
  }

  for (const cmd of hostCommands) {
    if (cmd.userInvocable === false || categorizedNames.has(cmd.name.toLowerCase())) continue;
    const section = cmd.source === 'extension' ? 'Extensions' : 'Prompt Commands';
    const commands = dynamicSections.get(section) ?? [];
    commands.push({ name: cmd.name, aliases: [...(cmd.aliases ?? [])], description: cmd.description });
    dynamicSections.set(section, commands);
    categorizedNames.add(cmd.name.toLowerCase());
  }

  for (const sectionTitle of ['Extensions', 'Skill Commands', 'Prompt Commands', 'Other Commands']) {
    printCommandSection(sectionTitle, dynamicSections.get(sectionTitle) ?? []);
  }

  console.log(chalk.dim('Special syntax:'));
  console.log(`  ${chalk.cyan('@path')}             Attach image to context`);
  console.log(`  ${chalk.cyan('!command')}         Execute shell command`);
  console.log();
  console.log(chalk.dim('Invoking skills:'));
  console.log(`  ${chalk.cyan('/<skill-name>')}     Invoke a skill when no command has that name`);
  console.log(`  ${chalk.cyan('/skill:<name>')}     Compatibility form (e.g., /skill:code-review)`);
  console.log();
  console.log(chalk.dim(`Tip: ${chalk.cyan('/<command> help')} shows command-specific help.`));
  console.log();
}

// Print detailed help for a specific command.
/**
 * FEATURE_218 — render a KodaX self-knowledge manual topic in the REPL,
 * reusing the same structured resolver the `kodax_manual` tool uses. Unknown
 * topics resolve to the manual index instead of erroring.
 */
function printManualTopic(topic: string): void {
  const result = resolveKodaXManual({ topic });
  console.log(`\n${chalk.cyan(result.title)}`);
  console.log(result.content);
  if (result.topics.length > 0) {
    console.log();
    for (const topic of result.topics) {
      console.log(`- ${topic.id}: ${topic.summary}`);
    }
  }
  if (result.topics.length === 0 && result.nextTopics.length > 0) {
    console.log(chalk.dim(`\nRelated topics: ${result.nextTopics.join(', ')}`));
  }
  console.log();
}

function printDetailedHelp(
  commandName: string,
  args: readonly string[] = [],
): void {
  // Lazy initialization.
  if (commandRegistry.size === 0) {
    initCommandRegistry();
  }

  const cmd = commandRegistry.get(commandName.toLowerCase());
  if (!cmd) {
    const extensionCommand = getActiveExtensionCommand(commandName);
    if (!extensionCommand) {
      console.log(chalk.yellow(`\n[Unknown command: /${commandName}. Type /help for available commands]`));
      return;
    }

    console.log(chalk.cyan(`\n/${extensionCommand.name}`));
    if (extensionCommand.aliases?.length) {
      console.log(chalk.dim(`Aliases: ${extensionCommand.aliases.join(', ')}`));
    }
    console.log(chalk.dim(`\n${extensionCommand.description}`));
    console.log(chalk.dim(`\nUsage: ${formatExtensionCommandUsage(extensionCommand)}`));
    console.log();
    return;
  }

  // If the command has a detailed help function, call it.
  if (cmd.detailedHelp) {
    cmd.detailedHelp(args);
  } else {
    // Otherwise show basic info.
    console.log(chalk.cyan(`\n/${cmd.name}`));
    if (cmd.aliases?.length) {
      console.log(chalk.dim(`Aliases: ${cmd.aliases.join(', ')}`));
    }
    console.log(chalk.dim(`\n${cmd.description}`));
    if (cmd.usage) {
      console.log(chalk.dim(`\nUsage: ${cmd.usage}`));
    }
    console.log();
  }
}

function initCommandRegistry(projectRoot?: string): void {
  if (commandRegistry.size > 0) {
    return;
  }

  // Register all commands: built-in plus discovered user/project commands.
  registerBuiltinList(commandRegistry, BUILTIN_COMMANDS);
  registerProjectCommands(commandRegistry, projectRoot);
}

export function getCommandRegistry(projectRoot?: string): CommandRegistry {
  initCommandRegistry(projectRoot);
  return commandRegistry;
}

export function isRegisteredUserCommand(name: string, projectRoot?: string): boolean {
  return getCommandRegistry(projectRoot).has(name) || Boolean(getActiveExtensionCommand(name));
}

// Parse command.
function getActiveExtensionCommands(): ExtensionCommandDefinition[] {
  const runtime = getActiveExtensionRuntime();
  return runtime?.listCommands().filter((command) => command.metadata?.userInvocable !== false) ?? [];
}

function formatExtensionCommandUsage(command: ExtensionCommandDefinition): string {
  return command.usage ?? `/${command.name}`;
}

function toExtensionInvocationRequest(
  command: ExtensionCommandDefinition,
  result: ExtensionCommandResult,
): CommandInvocationRequest | undefined {
  if (!result.invocation) {
    return undefined;
  }

  return {
    prompt: result.invocation.prompt,
    source: 'extension',
    displayName: result.invocation.displayName ?? `/${command.name}`,
    disableModelInvocation: result.invocation.disableModelInvocation,
    allowedTools: result.invocation.allowedTools,
    context: result.invocation.context,
    model: result.invocation.model,
  };
}

function formatDiagnosticParts(parts: readonly unknown[]): string {
  return parts.map((part) => {
    if (typeof part === 'string') {
      return part;
    }
    if (part instanceof Error) {
      return part.stack ?? part.message;
    }
    try {
      return JSON.stringify(part);
    } catch {
      return String(part);
    }
  }).join(' ');
}

function emitCommandDiagnostic(source: string, level: KodaXDiagnosticLevel, parts: readonly unknown[]): void {
  emitKodaXDiagnostic({
    source,
    level,
    message: formatDiagnosticParts(parts),
  });
}

async function executeExtensionCommand(
  command: ExtensionCommandDefinition,
  args: string[],
  context: InteractiveContext,
  callbacks: CommandCallbacks,
): Promise<CommandResult> {
  const runtime = getActiveExtensionRuntime();
  if (!runtime) {
    console.log(chalk.yellow(`\n[Extension runtime is not active for /${command.name}]`));
    return false;
  }

  let result: ExtensionCommandResult | void;
  if (command.execution !== 'configuration') {
    if (!callbacks.executeToolInvocation) throw new Error(JSON.stringify({ code: 'runtime_execution_unavailable',
      denialSource: 'runtime_capability', remediation: 'Connect the Session execution owner before invoking this extension command.' }));
    const outcome = await callbacks.executeToolInvocation({ name: `extension_command__${command.name}`, input: { args } }, `/${command.name} ${args.join(' ')}`);
    if (!outcome.success) throw new Error(outcome.lastText);
    result = JSON.parse(outcome.lastText) as ExtensionCommandResult;
  } else result = await command.handler(args, {
    sessionId: context.sessionId,
    gitRoot: context.gitRoot,
    workingDirectory: context.runtimeInfo?.executionCwd ?? context.gitRoot ?? process.cwd(),
    reloadExtensions: () => runtime.reloadExtensions(),
    getDiagnostics: () => getExtensionRuntimeDiagnostics(runtime),
    logger: {
      debug: (...parts) => emitCommandDiagnostic(`repl:extension-command:${command.name}`, 'debug', parts),
      info: (...parts) => emitCommandDiagnostic(`repl:extension-command:${command.name}`, 'info', parts),
      warn: (...parts) => emitCommandDiagnostic(`repl:extension-command:${command.name}`, 'warn', parts),
      error: (...parts) => emitCommandDiagnostic(`repl:extension-command:${command.name}`, 'error', parts),
    },
  });

  if (!result) {
    return true;
  }

  if (result.message) {
    console.log(result.message);
  }

  const invocation = toExtensionInvocationRequest(command, result);
  if (invocation) {
    return { invocation };
  }

  return true;
}

/** Bound surfaces only parse commands; Skill expansion belongs to Host input admission. */
export async function isRegisteredHostCommand(
  parsed: NonNullable<ReturnType<typeof parseCommand>>,
  projectRoot?: string,
  listHostCommands?: CommandCallbacks['listHostCommands'],
): Promise<boolean> {
  if (parsed.skillInvocation) return false;
  if (isRegisteredUserCommand(parsed.command, projectRoot)) return true;
  const commands = await listHostCommands?.(projectRoot ?? process.cwd());
  return commands?.some((command) => [command.name, ...(command.aliases ?? [])]
    .some((name) => name.trim().toLowerCase() === parsed.command)) ?? false;
}

export async function parseHostCommand(
  input: string,
  projectRoot?: string,
  listHostCommands?: CommandCallbacks['listHostCommands'],
): Promise<ReturnType<typeof parseCommand>> {
  const parsed = parseCommand(input);
  if (!parsed || parsed.skillInvocation) return null;
  if (await isRegisteredHostCommand(parsed, projectRoot, listHostCommands)) return parsed;
  const skill = await resolveUserSkillReference(input, {
    workingDirectory: projectRoot ?? process.cwd(), projectRoot,
  });
  return skill ? null : parsed;
}

export function parseCommand(input: string): { command: string; args: string[]; skillInvocation?: { name: string } } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;

  const parts = trimmed.slice(1).split(/\s+/);
  const rawCommand = parts[0]?.toLowerCase();
  let command = rawCommand;
  let args = parts.slice(1).filter(Boolean);

  if (!command) return null;

  // Check for legacy /skill:name format.
  if (command.startsWith('skill:')) {
    const skillName = command.slice(6); // Remove 'skill:' prefix
    if (skillName) {
      return { command: 'skill', args, skillInvocation: { name: skillName } };
    }
    // /skill: with no name - treat as /skill
    return { command: 'skill', args };
  }

  const colonIndex = command.indexOf(':');
  if (colonIndex > 0) {
    const inlineArg = command.slice(colonIndex + 1).trim();
    command = command.slice(0, colonIndex);
    args = inlineArg ? [inlineArg, ...args] : args;
  }

  return { command, args };
}

function isCommandHelpRequest(args: readonly string[]): boolean {
  const firstArg = args[0]?.trim().toLowerCase();
  return firstArg === 'help' || firstArg === '--help' || firstArg === '-h';
}

// Execute command.
export type CommandResult = boolean | {
  success?: boolean;
  message?: string;
  startedRunId?: string;
  skillContent?: string;
  invocation?: CommandInvocationRequest;
  workflow?: CommandWorkflowInvocationRequest;
};

async function executeHostCommand(client: ClientCommandService, input: ClientCommandInput): Promise<CommandResult> {
  try {
    return clientCommandResult(await client.execute(input));
  } catch (error: unknown) {
    return { success: false,
      message: `Command /${input.name} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function executeCommand(
  parsed: { command: string; args: string[]; skillInvocation?: { name: string } },
  context: InteractiveContext,
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig,
  rawInput?: string,
): Promise<CommandResult> {
  // Lazy initialization.
  if (commandRegistry.size === 0) {
    initCommandRegistry(context.gitRoot);
  }

  if (rawInput !== undefined) {
    const skillRegistry = await loadCurrentSkillRegistry(context.gitRoot);
    try {
      assertSingleKnownUserSkillReference(rawInput, (name) => skillRegistry.has(name));
    } catch (error: unknown) {
      if (!(error instanceof MultipleUserSkillReferencesError)) throw error;
      console.log(chalk.yellow(`\n${error.message}\n`));
      return false;
    }
  }

  // Handle legacy /skill:name format.
  if (parsed.skillInvocation) {
    return await executeSkillCommand(
      { command: parsed.skillInvocation.name, args: parsed.args },
      context,
      callbacks
    );
  }

  const cmd = commandRegistry.get(parsed.command);
  if (cmd) {
    if (cmd.userInvocable === false) {
      console.log(chalk.yellow(`\n[Command /${cmd.name} is not user-invocable]`));
      return false;
    }

    if (isCommandHelpRequest(parsed.args)) {
      printDetailedHelp(parsed.command, parsed.args.slice(1));
      return true;
    }

    if (callbacks.commandClient && (cmd.source === 'extension' || cmd.source === 'prompt')) {
      return executeHostCommand(callbacks.commandClient, { sessionId: context.sessionId,
        inputId: randomUUID(), name: parsed.command, args: parsed.args });
    }

    try {
      const result = await cmd.handler(parsed.args, context, callbacks, currentConfig);
      // Handle project init prompt.
      if (result && typeof result === 'object') {
        return result;
      }
      return true;
    } catch (error) {
      console.log(chalk.red(`\n[Command failed: ${error instanceof Error ? error.message : String(error)}]`));
      return false;
    }
  }

  const extensionCommand = getActiveExtensionCommand(parsed.command);
  if (extensionCommand) {
    if (isCommandHelpRequest(parsed.args)) {
      printDetailedHelp(parsed.command);
      return true;
    }

    try {
      if (callbacks.commandClient) {
        return executeHostCommand(callbacks.commandClient, { sessionId: context.sessionId,
          inputId: randomUUID(), name: parsed.command, args: parsed.args });
      }
      return await executeExtensionCommand(extensionCommand, parsed.args, context, callbacks);
    } catch (error) {
      console.log(chalk.red(`\n[Extension command failed: ${error instanceof Error ? error.message : String(error)}]`));
      return false;
    }
  }

  if (callbacks.commandClient) {
    return executeHostCommand(callbacks.commandClient, { sessionId: context.sessionId,
      inputId: randomUUID(), name: parsed.command, args: parsed.args });
  }

  const namespacedDirectSkill = await resolveNamespacedDirectSkillCommand(parsed, context);
  if (namespacedDirectSkill) {
    return await executeSkillCommand(
      { command: namespacedDirectSkill.skill.name, args: namespacedDirectSkill.args },
      context,
      callbacks
    );
  }

  const directSkill = await resolveDirectSkillCommand(parsed.command, context);
  if (directSkill) {
    return await executeSkillCommand(
      { command: directSkill.name, args: parsed.args },
      context,
      callbacks
    );
  }

  const replacement = RETIRED_COMMANDS[parsed.command.toLowerCase()];
  console.log(chalk.yellow(replacement
    ? `\n[/${parsed.command} was removed; use ${replacement}]`
    : `\n[Unknown command: /${parsed.command}. Type /help for available commands]`));
  return false;
}

async function resolveNamespacedDirectSkillCommand(
  parsed: { command: string; args: string[] },
  context: InteractiveContext
): Promise<{ skill: SkillMetadata; args: string[] } | undefined> {
  const firstArg = parsed.args[0];
  if (!firstArg) return undefined;

  const candidateName = `${parsed.command}:${firstArg}`;
  const skill = await resolveDirectSkillCommand(candidateName, context);
  if (!skill) return undefined;

  return {
    skill,
    args: parsed.args.slice(1),
  };
}

async function resolveDirectSkillCommand(
  name: string,
  context: InteractiveContext
): Promise<SkillMetadata | undefined> {
  const registry = await loadCurrentSkillRegistry(context.gitRoot);
  const skill = registry.get(name);
  return skill;
}

// Execute skill command.
async function executeSkillCommand(
  parsed: { command: string; args: string[] },
  context: InteractiveContext,
  callbacks?: CommandCallbacks
): Promise<CommandResult> {
  const registry = await loadCurrentSkillRegistry(context.gitRoot);
  const skillName = parsed.command;
  const skillArgs = parsed.args.join(' ');

  try {
    const skill = registry.get(skillName);
    if (!skill) {
      console.log(chalk.red(`\n[Skill not found: ${skillName}]`));
      return false;
    }
    console.log(chalk.cyan(`\n[Invoking skill: ${skillName}]`));
    if (skill.argumentHint) {
      console.log(chalk.dim(`Arguments: ${skillArgs || '(none)'}`));
    }
    console.log();

    const invocation = await prepareUserSkillInvocation(skillName, skillArgs, {
      workingDirectory: context.runtimeInfo?.executionCwd ?? process.cwd(),
      projectRoot: context.gitRoot ?? undefined,
      sessionId: context.sessionId,
      environment: {},
      // FEATURE_222 (R4): honor the host dynamic-context policy on the user-typed
      // /skill path too, so a sandbox host's disable/broker applies everywhere.
      executeDynamicContext: context.skillDynamicContext?.execute,
      disableDynamicContext: context.skillDynamicContext?.disable,
    });
    if (!invocation) return false;

    // Show skill activation message.
    console.log(chalk.green(`Skill activated: ${skillName}`));
    console.log(chalk.dim('The skill context has been prepared for the AI.'));
    console.log();

    return {
      invocation,
    };
  } catch (error) {
    console.log(chalk.red(`\n[Error invoking skill: ${error instanceof Error ? error.message : String(error)}]`));
    return false;
  }
}

