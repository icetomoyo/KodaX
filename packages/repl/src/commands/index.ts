import { registerProjectCommands } from '@kodax-ai/host/internal/commands/inventory';
import type { CommandRegistry } from './registry.js';
import { registerBuiltinCommands } from './builtin.js';

export type {
  CommandSource,
  CommandPriority,
  CurrentConfig,
  CommandCallbacks,
  CommandHandler,
  CommandResult,
  CommandResultData,
  CommandDefinition,
  CommandInfo,
  Command,
  SessionCommandBinding,
  SessionCompactBinding,
  SessionGoalBinding,
} from './types.js';
export { toCommandDefinition } from './types.js';

export { CommandRegistry, globalCommandRegistry } from './registry.js';

export { registerBuiltinCommands, getBuiltinCommandCount } from './builtin.js';

export { copyCommand } from './copy-command.js';
export { backgroundCommand } from './background-command.js';
export { memoryCommand } from './note-memory-command.js';
export { newCommand } from './new-command.js';
export { recoverCommand } from './recover-command.js';
export { agentsCommand } from './agents-command.js';

export { discoverCommands, registerDiscoveredCommands } from './discovery.js';

export { commandDiscoveryDirs, listRegisteredCommands } from '@kodax-ai/host/internal/commands/inventory';

export function registerAllCommands(registry: CommandRegistry, projectRoot?: string): void {
  registerBuiltinCommands(registry);
  registerProjectCommands(registry, projectRoot);
}
