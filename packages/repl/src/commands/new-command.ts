import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
/**
 * /new Command - Start a new session
 * /new 命令 - 开始新会话
 *
 * Clears the current conversation and starts a fresh session.
 * This is a core workflow command for managing conversation context.
 */

import type { Command, CommandCallbacks } from './types.js';
import type { InteractiveContext } from '../interactive/context.js';
import chalk from 'chalk';

/** Host-backed clients keep their local message cache empty, so the Host count wins. */
export async function currentMessageCount(
  context: InteractiveContext,
  callbacks: CommandCallbacks,
): Promise<number | undefined> {
  return callbacks.getSessionStatus
    ? (await callbacks.getSessionStatus()).messageCount
    : context.messages.length;
}

/** Saves the current conversation, then continues under a fresh session id, in `workspace` when given. */
export async function moveToNewSession(
  context: InteractiveContext,
  callbacks: CommandCallbacks,
  workspace?: string,
): Promise<void> {
  try {
    await callbacks.saveSession();
    console.log(chalk.dim('\n[Previous session saved]'));
  } catch (error) {
    // The new session can still start; the user learns the old one may be incomplete.
    console.log(chalk.yellow(`\n[Warning: Failed to save previous session: ${error instanceof Error ? error.message : String(error)}]`));
  }
  await callbacks.startNewSession?.(workspace);
  context.messages = [];
  callbacks.clearHistory();
}

/**
 * /new command definition
 * /new 命令定义
 */
export const newCommand: Command = {
  ...BUILTIN_COMMAND_METADATA['new'],
  handler: async (_args, context, callbacks) => {
    if (await currentMessageCount(context, callbacks) === 0) {
      console.log(chalk.yellow('\nCurrent session is already empty.'));
      console.log(chalk.dim('You can start a new conversation directly.'));
      return;
    }

    // Confirm before clearing (if confirm callback is available)
    if (callbacks.confirm) {
      const shouldClear = await callbacks.confirm(
        'Start a new session? This will clear the current conversation history.'
      );
      if (!shouldClear) {
        console.log(chalk.dim('\nCancelled. Current session preserved.'));
        return;
      }
    }

    await moveToNewSession(context, callbacks);

    console.log(chalk.green('\n✓ Started new session'));
    console.log(chalk.dim('Conversation history cleared. Ready for a fresh start!'));
  },
  detailedHelp: () => {
    console.log(chalk.bold('\n/new - Start New Session\n'));
    console.log('Usage:');
    console.log(chalk.cyan('  /new') + ' - Clear current session and start fresh\n');
    console.log('Description:');
    console.log('  This command clears the current conversation history and starts a new session.');
    console.log('  It automatically saves the previous session before clearing.');
    console.log('  Useful for switching contexts or starting a new topic.\n');
    console.log('Examples:');
    console.log(chalk.dim('  User: Help me refactor the authentication module'));
    console.log(chalk.dim('  AI: [provides refactoring help]'));
    console.log(chalk.cyan('  /new'));
    console.log(chalk.dim('  ✓ Started new session'));
    console.log(chalk.dim('  User: Now I need help with database optimization'));
    console.log(chalk.dim('  AI: [provides database help]\n'));
    console.log('Notes:');
    console.log('  • Automatically saves previous session before clearing');
    console.log('  • Prompts for confirmation if there are messages in the current session');
    console.log('  • Use /load to resume a previous session');
    console.log('  • Use /sessions to see all saved sessions');
  },
};
