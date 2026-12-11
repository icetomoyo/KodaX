import chalk from 'chalk';

import { InteractiveContext } from '../context.js';

import { type ExtensionCommandDefinition, type ExtensionRuntimeDiagnostics, getActiveExtensionRuntime, type KodaXReasoningMode } from '@kodax-ai/coding';

import { saveConfig } from '../../common/utils.js';

import { CommandRegistry } from '../../commands/registry.js';

export type {
  CommandCallbacks,
  CurrentConfig,
  RuntimeSurfaceMode,
  RuntimeSurfaceStatus,
  SessionCommandBinding,
  SessionCompactBinding,
  SessionGoalBinding,
} from '../../commands/types.js';

export function formatReasoningEffortDisplay(effort: string | undefined): string {
  return effort === 'none' ? 'off' : effort ?? 'auto';
}

export type ConfigPersistenceResult =
  | { saved: true }
  | { saved: false; error: Error };

export function persistUserConfig(
  config: Parameters<typeof saveConfig>[0],
): ConfigPersistenceResult {
  try {
    saveConfig(config);
    return { saved: true };
  } catch (error) {
    return {
      saved: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

export function printPersistedCommandStatus(
  message: string,
  result: ConfigPersistenceResult,
): void {
  if (result.saved) {
    console.log(chalk.cyan(`\n[${message}] (saved)`));
    return;
  }

  console.log(chalk.yellow(`\n[${message}]`));
  console.log(chalk.red(`[Config save failed: ${result.error.message}]`));
}

export function getRepoIntelInspectionWorkspaceRoot(context: InteractiveContext): string | undefined {
  return context.runtimeInfo?.workspaceRoot
    ?? context.gitRoot
    ?? context.runtimeInfo?.executionCwd;
}

// Command registry (populated by commands.ts#initCommandRegistry).
export const commandRegistry = new CommandRegistry();

export function getActiveExtensionCommand(name: string): ExtensionCommandDefinition | undefined {
  const runtime = getActiveExtensionRuntime();
  const normalized = name.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const command = runtime?.listCommands().find((candidate) =>
    candidate.name.trim().toLowerCase() === normalized
    || (candidate.aliases ?? []).some((alias) => alias.trim().toLowerCase() === normalized),
  );
  if (!command) {
    return undefined;
  }
  return command.metadata?.userInvocable === false ? undefined : command;
}

export function getExtensionRuntimeDiagnostics(runtime: NonNullable<ReturnType<typeof getActiveExtensionRuntime>>): ExtensionRuntimeDiagnostics {
  const diagnosticsGetter = (runtime as {
    getDiagnostics?: () => ExtensionRuntimeDiagnostics;
  }).getDiagnostics;

  if (typeof diagnosticsGetter === 'function') {
    return diagnosticsGetter.call(runtime);
  }

  const defaultsGetter = (runtime as {
    getDefaults?: () => {
      activeTools?: string[];
      modelSelection?: { provider?: string; model?: string };
      thinkingLevel?: KodaXReasoningMode;
    };
  }).getDefaults;
  const defaults = typeof defaultsGetter === 'function'
    ? defaultsGetter.call(runtime)
    : undefined;

  return {
    loadedExtensions: [],
    capabilityProviders: runtime.listCapabilityProviders().map((provider) => ({
      id: provider.id,
      kinds: [...provider.kinds],
      source: {
        kind: 'extension',
        id: `extension:${provider.id}`,
        label: provider.id,
        path: '(runtime)',
      },
    })),
    commands: runtime.listCommands().map((command) => ({
      name: command.name,
      aliases: command.aliases,
      description: command.description,
      usage: command.usage,
      metadata: command.metadata,
      source: {
        kind: 'extension',
        id: `extension-command:${command.name}`,
        label: command.name,
        path: '(runtime)',
      },
    })),
    tools: [],
    hooks: [],
    failures: [],
    defaults: {
      activeTools: defaults?.activeTools,
      modelSelection: defaults?.modelSelection ?? {},
      thinkingLevel: defaults?.thinkingLevel,
    },
  };
}

