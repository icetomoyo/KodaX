import { CommandRegistry as Registry } from '@kodax-ai/host/internal/commands/registry';
import type { CommandDefinition } from './types.js';

export const CommandRegistry = Registry<CommandDefinition>;
export type CommandRegistry = Registry<CommandDefinition>;
export const globalCommandRegistry = new CommandRegistry();
