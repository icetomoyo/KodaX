import type { CommandRegistry } from './registry.js';
import { BUILTIN_COMMANDS } from '../interactive/commands.js';
import { registerBuiltinList } from './register-builtin-list.js';

export function registerBuiltinCommands(registry: CommandRegistry): void {
  registerBuiltinList(registry, BUILTIN_COMMANDS);
}

export function getBuiltinCommandCount(): number {
  return BUILTIN_COMMANDS.length;
}
