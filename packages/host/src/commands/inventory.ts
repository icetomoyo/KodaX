import * as path from 'node:path';
import * as os from 'node:os';
import { emitKodaXDiagnostic, getAgentConfigPath } from '@kodax-ai/agent';
import { discoverCommands, registerDiscoveredCommands } from './discovery.js';
import { normalizeCommand, type CommandInfo } from './metadata.js';
import { BUILTIN_COMMAND_METADATA } from './builtins.js';
import { CommandRegistry } from './registry.js';

export { discoverCommands };
export type { CommandInfo };

export function registerProjectCommands(registry: Parameters<typeof registerDiscoveredCommands>[1], projectRoot?: string): void {
  try {
    const root = projectRoot ?? process.cwd();

    // Highest priority first: project-level, then the redirectable KodaX
    // agent home (~/.kodax/, FEATURE_145), then the cross-vendor
    // ~/.agents/commands standard. Order owned by commandDiscoveryDirs.
    const discovered = discoverCommands([...commandDiscoveryDirs(root)]);
    registerDiscoveredCommands(discovered, registry);
  } catch (error) {
    emitKodaXDiagnostic({
      source: 'repl:commands',
      level: 'error',
      message: 'Failed to discover commands.',
      detail: error,
    });
  }
}

export function commandDiscoveryDirs(
  projectRoot: string,
): readonly { path: string; location: 'user' | 'project' }[] {
  const home = os.homedir();
  return [
    { path: path.join(projectRoot, '.kodax', 'commands'), location: 'project' },
    { path: getAgentConfigPath('commands'), location: 'user' },
    { path: path.join(home, '.agents', 'commands'), location: 'user' },
  ];
}

export function listRegisteredCommands(projectRoot?: string): CommandInfo[] {
  const registry = new CommandRegistry();
  for (const command of Object.values(BUILTIN_COMMAND_METADATA)) registry.register(normalizeCommand(command));
  registerProjectCommands(registry, projectRoot);
  return registry.getAll();
}
