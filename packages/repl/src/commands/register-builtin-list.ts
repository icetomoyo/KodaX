import type { CommandRegistry } from './registry.js';
import { toCommandDefinition, type Command } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';

export function registerBuiltinList(registry: CommandRegistry, commands: readonly Command[]): void {
  for (const cmd of commands) {
    try {
      const def = toCommandDefinition(cmd, 'builtin');
      registry.register(def);
    } catch (error) {
      emitKodaXDiagnostic({
        source: 'repl:commands',
        level: 'error',
        message: `Failed to register command "${cmd.name}".`,
        detail: error,
      });
    }
  }
}
