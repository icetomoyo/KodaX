import { resolveNotePlace } from '@kodax-ai/coding';
import { printNoteMemoryHelp, runNoteMemoryCommand } from './note-memory-command.js';
import type { Command } from './types.js';

export const memoryCommand: Command = {
  name: 'memory',
  category: 'Skills and Memory',
  description: 'View or manage durable Memory',
  usage: '/memory [list|candidates|show|approve|forget|help]',
  argumentHint: 'list | candidates | show <id> | approve <id> | forget <id> | help',
  handler: async (args, context, callbacks) => {
    const options = callbacks.createKodaXOptions?.() ?? { provider: '' };
    const cwd = options.context?.executionCwd ?? context.runtimeInfo?.executionCwd
      ?? context.runtimeInfo?.workspaceRoot ?? process.cwd();
    await runNoteMemoryCommand(resolveNotePlace(options, cwd), args);
  },
  detailedHelp: printNoteMemoryHelp,
};
