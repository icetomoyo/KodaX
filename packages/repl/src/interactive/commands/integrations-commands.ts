import type { Command } from '../../commands/types.js';
import * as fsSync from 'fs';
import path from 'path';
import chalk from 'chalk';
import { InteractiveContext } from '../context.js';
import { type AgentsFile, createExtensionRuntime, dedupeExtensionPathsByEntrypoint, discoverDefaultExtensions, excludeExtensionPathsByEntrypoint, getActiveExtensionRuntime, inspectRepoIntelligenceRuntime, type KodaXRepoIntelligenceMode, type RepoIntelligenceRuntimeInspection } from '@kodax-ai/coding';
import { getAgentConfigHome, getSkillRegistry, initializeSkillRegistry, type SkillMetadata } from '@kodax-ai/agent';
import { saveAndApplyHostSetting } from '../../commands/host-settings.js';
import { currentMessageCount, moveToNewSession } from '../../commands/new-command.js';
import { createGitWorktree, type CreateGitWorktreeResult, listGitWorktrees } from '../worktree-command.js';
import type { HostExtensionsReport } from '../../commands/types.js';
import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
import {
  CommandCallbacks,
  ConfigPersistenceResult,
  CurrentConfig,
  RuntimeSurfaceMode,
  RuntimeSurfaceStatus,
  SessionCommandBinding,
  SessionCompactBinding,
  SessionGoalBinding,
  commandRegistry,
  getActiveExtensionCommand,
  getExtensionRuntimeDiagnostics,
  getRepoIntelInspectionWorkspaceRoot,
  persistUserConfig,
  printPersistedCommandStatus,
} from './shared.js';

// Built-in commands.
function summarizeAgentsFiles(files: AgentsFile[]): { global: number; directory: number; project: number } {
  return {
    global: files.filter(file => file.scope === 'global').length,
    directory: files.filter(file => file.scope === 'directory').length,
    project: files.filter(file => file.scope === 'project').length,
  };
}

async function reloadSkillRegistry(gitRoot: string | undefined): Promise<number> {
  const registry = getSkillRegistry(gitRoot);
  await registry.reload();
  return registry.size;
}

interface ReloadExtensionRuntimeSummary {
  reloaded: number;
  loaded: number;
  failures: number;
}

interface ExtensionReloadConfig extends Readonly<Record<string, unknown>> {
  extensions?: string[];
}

function normalizeConfiguredExtensionPaths(configFile: string, configured: unknown): string[] {
  if (!Array.isArray(configured)) {
    return [];
  }

  const result: string[] = [];
  for (const value of configured) {
    if (typeof value !== 'string') {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      continue;
    }
    result.push(path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(path.dirname(configFile), trimmed));
  }
  return result;
}

function loadExtensionReloadConfig(): ExtensionReloadConfig {
  const configFile = path.join(getAgentConfigHome(), 'config.json');
  try {
    if (!fsSync.existsSync(configFile)) {
      return {};
    }
    const parsed = JSON.parse(fsSync.readFileSync(configFile, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const config = parsed as Record<string, unknown>;
    return {
      ...config,
      extensions: normalizeConfiguredExtensionPaths(configFile, config.extensions),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(chalk.yellow(`[extensions] Failed to read configured extensions: ${message}`));
    return {};
  }
}

async function discoverDefaultExtensionsForReload(): Promise<string[]> {
  try {
    return await discoverDefaultExtensions();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(chalk.yellow(`[extensions] Failed to discover default extensions: ${message}`));
    return [];
  }
}

async function reloadExtensionRuntimeFromDisk(): Promise<ReloadExtensionRuntimeSummary> {
  const config = loadExtensionReloadConfig();
  const configuredExtensions = await dedupeExtensionPathsByEntrypoint(config.extensions ?? []);
  const discoveredExtensions = await dedupeExtensionPathsByEntrypoint(
    await discoverDefaultExtensionsForReload(),
  );
  const discoveredOnlyExtensions = await excludeExtensionPathsByEntrypoint(
    discoveredExtensions,
    configuredExtensions,
  );
  const candidateExtensions = [
    ...discoveredOnlyExtensions,
    ...configuredExtensions,
  ];

  let extensionRuntime = getActiveExtensionRuntime();
  if (!extensionRuntime && candidateExtensions.length > 0) {
    extensionRuntime = createExtensionRuntime({ config }).activate();
  }
  if (!extensionRuntime) {
    return { reloaded: 0, loaded: 0, failures: 0 };
  }

  const before = getExtensionRuntimeDiagnostics(extensionRuntime);
  const beforeFailureCount = before.failures.length;
  await extensionRuntime.reloadExtensions({ continueOnError: true });

  const afterReload = getExtensionRuntimeDiagnostics(extensionRuntime);
  const reloadFailures = Math.max(0, afterReload.failures.length - beforeFailureCount);
  const loadedPaths = afterReload.loadedExtensions.map((extension) => extension.path);
  const newDiscovered = await excludeExtensionPathsByEntrypoint(
    discoveredOnlyExtensions,
    loadedPaths,
  );
  const newConfigured = await excludeExtensionPathsByEntrypoint(
    configuredExtensions,
    [...loadedPaths, ...newDiscovered],
  );

  await extensionRuntime.loadExtensions(newDiscovered, {
    continueOnError: true,
    loadSource: 'discovery',
    stage: 'reload',
  });
  await extensionRuntime.loadExtensions(newConfigured, {
    continueOnError: true,
    loadSource: 'config',
    stage: 'reload',
  });

  const afterLoad = getExtensionRuntimeDiagnostics(extensionRuntime);
  return {
    reloaded: Math.max(0, before.loadedExtensions.length - reloadFailures),
    loaded: Math.max(0, afterLoad.loadedExtensions.length - afterReload.loadedExtensions.length),
    failures: Math.max(0, afterLoad.failures.length - beforeFailureCount),
  };
}

/** A new worktree is made to work in, so the REPL moves there in a new session; the old one stays resumable. */
async function continueInWorktree(
  worktree: CreateGitWorktreeResult,
  context: InteractiveContext,
  callbacks: CommandCallbacks,
): Promise<void> {
  const verb = worktree.createdBranch ? 'Created branch' : 'Checked out existing branch';
  const launch = `cd "${worktree.path}" && kodax`;
  if (!callbacks.startNewSession) {
    console.log(chalk.green(`\nWorktree ready: ${worktree.path}`));
    console.log(chalk.dim(`  ${verb} "${worktree.branch}". Launch with: ${launch}`));
    return;
  }
  const previousId = context.sessionId;
  const hadMessages = await currentMessageCount(context, callbacks) !== 0;
  try {
    await moveToNewSession(context, callbacks, worktree.path);
  } catch (error) {
    console.log(chalk.green(`\nWorktree ready: ${worktree.path}`));
    console.log(chalk.yellow(`  Could not switch to it: ${error instanceof Error ? error.message : String(error)}`));
    console.log(chalk.dim(`  Launch with: ${launch}`));
    return;
  }
  console.log(chalk.green(`\nNow working in ${worktree.path} (new session).`));
  console.log(chalk.dim(`  ${verb} "${worktree.branch}".`));
  if (hadMessages) console.log(chalk.dim(`  Previous conversation: /resume ${previousId}`));
}

type RepoIntelPublicMode = 'auto' | 'full' | 'light' | 'off';

function normalizeRepoIntelPublicMode(
  value: string | undefined,
): KodaXRepoIntelligenceMode | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'auto') {
    return 'auto';
  }
  if (normalized === 'full') {
    return 'full';
  }
  if (normalized === 'light') {
    return 'light';
  }
  if (normalized === 'off') {
    return 'off';
  }
  return null;
}

function formatRepoIntelPublicMode(mode: KodaXRepoIntelligenceMode): RepoIntelPublicMode {
  return mode;
}

function resolveToggleFlag(
  value: string | undefined,
  currentValue: boolean,
): boolean | null {
  if (!value) {
    return null;
  }
  if (value === 'toggle') {
    return !currentValue;
  }
  if (value === 'on' || value === 'true' || value === '1') {
    return true;
  }
  if (value === 'off' || value === 'false' || value === '0') {
    return false;
  }
  return null;
}

function applyRepoIntelligenceRuntimeConfig(
  update: {
    mode?: KodaXRepoIntelligenceMode;
    trace?: boolean;
  },
  persistedConfig: {
    repoIntelligenceMode?: KodaXRepoIntelligenceMode;
    repoIntelligenceTrace?: boolean;
  },
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig,
): ConfigPersistenceResult {
  const persistence = persistUserConfig(persistedConfig);

  if (callbacks.setRepoIntelligenceRuntime) {
    callbacks.setRepoIntelligenceRuntime(update);
  } else {
    if (update.mode !== undefined) {
      currentConfig.repoIntelligenceMode = update.mode;
    }
    if (update.trace !== undefined) {
      currentConfig.repoIntelligenceTrace = update.trace;
    }
  }

  return persistence;
}

function formatRepoIntelStatusLabel(inspection: RepoIntelligenceRuntimeInspection): string {
  return inspection.status;
}

function formatRepoIntelActiveEngine(inspection: RepoIntelligenceRuntimeInspection): string {
  if (inspection.effectiveEngine === 'off') {
    return 'off';
  }
  return inspection.effectiveEngine;
}

function normalizeRepoIntelWarning(warning: string): string {
  return warning;
}

function printRepoIntelStatus(
  inspection: RepoIntelligenceRuntimeInspection,
): void {
  console.log(chalk.bold('\nRepo Intelligence:\n'));
  console.log(chalk.dim(`  Mode:        ${chalk.cyan(formatRepoIntelPublicMode(inspection.configuredMode))}`));
  console.log(chalk.dim(`  Engine:      ${chalk.cyan(formatRepoIntelActiveEngine(inspection))}`));
  console.log(chalk.dim(`  Status:      ${chalk.cyan(formatRepoIntelStatusLabel(inspection))}`));
  console.log(chalk.dim(`  Trace:       ${chalk.cyan(inspection.traceEnabled ? 'on' : 'off')}`));
  if (inspection.workerPath) {
    console.log(chalk.dim(`  Worker:      ${inspection.workerPath}`));
  }
  if (inspection.storageRoot) {
    console.log(chalk.dim(`  Cache:       ${inspection.storageRoot}`));
  }
  if (inspection.fallbackToLight) {
    console.log(chalk.yellow('  Fallback:    light engine is currently active'));
  }
  if (inspection.error) {
    console.log(chalk.red(`  Error:       ${inspection.error}`));
  }
  for (const warning of inspection.warnings) {
    console.log(chalk.yellow(`  Warning:     ${normalizeRepoIntelWarning(warning)}`));
  }
  console.log();
}

// Handle the /skill namespace command.
async function handleSkillNamespaceCommand(args: string[], context: InteractiveContext): Promise<void> {
  const registry = getSkillRegistry(context.gitRoot);
  const subcommand = args[0]?.toLowerCase();

  if (subcommand === 'reload') {
    const count = await reloadSkillRegistry(context.gitRoot);
    console.log(chalk.green(`\nSkills reloaded: ${count} skill(s)`));
    console.log(chalk.dim('Updated skills will apply to subsequent requests in this session.'));
    console.log();
    return;
  }

  if (registry.size === 0) {
    await initializeSkillRegistry(context.gitRoot);
  }

  // /skill without :name shows the list.
  printSkillsListPiMonoStyle(registry.listUserInvocable());
}

// Print skills list with direct slash invocation as the primary form.
function printSkillsListPiMonoStyle(skills: SkillMetadata[]): void {
  console.log(chalk.bold('\nAvailable Skills:\n'));

  if (skills.length === 0) {
    console.log(chalk.dim('  No skills found.'));
    console.log(chalk.dim('\n  Skills can be placed in:'));
    console.log(chalk.dim('    - .kodax/skills/'));
    console.log(chalk.dim('    - ~/.kodax/skills/'));
    console.log(chalk.dim('    - ~/.agents/skills/'));
    return;
  }

  const rows = skills.map((skill) => {
    const commandNameTaken =
      commandRegistry.get(skill.name) !== undefined
      || skill.name in BUILTIN_COMMAND_METADATA
      || getActiveExtensionCommand(skill.name) !== undefined;
    return {
      skill,
      invocation: commandNameTaken ? `/skill:${skill.name}` : `/${skill.name}`,
      commandNameTaken,
    };
  });
  const maxInvocationLen = Math.max(...rows.map((row) => row.invocation.length));

  for (const row of rows) {
    const { skill } = row;
    // Pad first, then color so ANSI escapes do not affect width calculation.
    const paddedInvocation = row.invocation.padEnd(maxInvocationLen);
    const hint = skill.argumentHint ? ` ${skill.argumentHint}` : '';
    // Show source for all skills except project level, which is the default.
    const sourceLabel = skill.source === 'builtin' ? ' [builtin]'
      : skill.source === 'user' ? ' [user]'
      : skill.source === 'plugin' ? ' [plugin]'
      : '';
    const conflictLabel = row.commandNameTaken ? ' [command name exists]' : '';
    const desc = skill.description.length > 50
      ? skill.description.slice(0, 50) + '...'
      : skill.description;
    console.log(`  ${chalk.cyan(paddedInvocation)}${chalk.dim(hint)}${chalk.dim(sourceLabel)}${chalk.dim(conflictLabel)}  ${chalk.dim(desc)}`);
  }

  console.log();
  console.log(chalk.dim(`Total: ${skills.length} skills`));
  console.log(chalk.dim('Usage: /<skill-name> [args], legacy /skill:<name> [args], or ask naturally'));
  console.log();
}

function formatExtensionDiagnosticValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry)).join(', ');
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function printHostExtensions(report: HostExtensionsReport): void {
  if (!report.active) {
    console.log(chalk.yellow('\n[No active extension runtime]\n'));
    return;
  }
  console.log(chalk.bold('\nExtension Runtime:\n'));
  console.log(chalk.dim(`  Loaded:          ${report.extensions.length}`));
  console.log(chalk.dim(`  Failures:        ${report.failures.length}`));
  console.log();
  if (report.extensions.length > 0) {
    console.log(chalk.bold('Loaded Extensions:'));
    for (const loaded of report.extensions) {
      console.log(chalk.dim(`  - ${loaded.label} [${loaded.loadSource}] (${loaded.path})`));
    }
    console.log();
  }
  if (report.failures.length > 0) {
    console.log(chalk.bold('Recent Failures:'));
    for (const failure of report.failures.slice(-10)) {
      console.log(chalk.dim(`  - [${failure.stage}] ${failure.target} -> ${failure.message}`));
    }
    console.log();
  }
  console.log(chalk.dim('  Commands the extensions add are in /help.\n'));
}

function formatExtensionDiagnosticMetadata(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) {
    return undefined;
  }

  const entries = Object.entries(metadata)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${formatExtensionDiagnosticValue(value)}`);

  return entries.length > 0 ? entries.join(' | ') : undefined;
}

export const worktreeCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['worktree'],
    handler: async (args, context, callbacks) => {
      const cwd = context.gitRoot ?? process.cwd();
      const [sub, baseRef] = args;
      if (!sub || sub === 'list' || sub === 'ls') {
        try {
          const entries = await listGitWorktrees(cwd);
          console.log(chalk.cyan(`\nGit worktrees (${entries.length}):`));
          for (const entry of entries) {
            const branchLabel = entry.branch ? `[${entry.branch}]` : entry.detached ? '[detached]' : '';
            console.log(`  ${entry.path} ${chalk.dim(`${entry.head} ${branchLabel}`.trim())}`);
          }
          console.log(chalk.dim('\nUsage: /worktree <name> [base]'));
        } catch (error) {
          console.log(chalk.red(`\nFailed to list git worktrees: ${error instanceof Error ? error.message : String(error)}`));
        }
        return;
      }
      let result: CreateGitWorktreeResult;
      try {
        result = await createGitWorktree(cwd, sub, baseRef);
      } catch (error) {
        console.log(chalk.red(`\nWorktree failed: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      await continueInWorktree(result, context, callbacks);
    },
  };

export const reloadCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['reload'],
    handler: async (_args, context, callbacks, _currentConfig) => {
      console.log(chalk.cyan('\nReloading project rule files, skills, and runtime extensions...\n'));

      try {
        const files = await callbacks.reloadAgentsFiles?.() ?? [];
        const result = summarizeAgentsFiles(files);
        const skillCount = await reloadSkillRegistry(context.gitRoot);
        const extensionSummary = await reloadExtensionRuntimeFromDisk();
        const extensionCount = extensionSummary.reloaded + extensionSummary.loaded;
        const reloadFailures = extensionSummary.failures;

        if (files.length === 0 && skillCount === 0 && extensionCount === 0 && reloadFailures === 0) {
          console.log(chalk.yellow('No project rule files, skills, or active extensions found.\n'));
          process.stdout.write(chalk.dim('  Add AGENTS.md, .kodax/rules/*.md, skills, or extensions with --extension.') + '\n');
          console.log();
          return;
        }

        console.log(chalk.green('Reloaded successfully:\n'));
        if (result.global > 0) {
          console.log(chalk.dim(`  - Global: ${result.global} file(s)`));
        }
        if (result.directory > 0) {
          console.log(chalk.dim(`  - Directory: ${result.directory} file(s)`));
        }
        if (result.project > 0) {
          console.log(chalk.dim(`  - Project: ${result.project} file(s)`));
        }
        for (const file of files) {
          process.stdout.write(chalk.dim(`    ${file.path}\n`));
        }
        if (extensionSummary.reloaded > 0) {
          console.log(chalk.dim(`  - Extensions reloaded: ${extensionSummary.reloaded} module(s)`));
        }
        if (extensionSummary.loaded > 0) {
          console.log(chalk.dim(`  - Extensions loaded: ${extensionSummary.loaded} module(s)`));
        }
        if (skillCount > 0) {
          console.log(chalk.dim(`  - Skills: ${skillCount} skill(s)`));
        }
        if (reloadFailures > 0) {
          console.log(chalk.yellow(`  - Failures: ${reloadFailures} recorded (run /extensions for details)`));
        }
        console.log(chalk.dim('  Updated rules, skills, and extensions will apply to subsequent requests in this session.'));
        console.log();
        return;
      } catch (error) {
        console.log(chalk.red('Failed to reload.\n'));
        console.log(chalk.dim(`  Error: ${error instanceof Error ? error.message : String(error)}`));
        console.log();
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/reload - Reload Project Context\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /reload            ') + 'Reload project rule files, skills, and active extensions');
      console.log();
      console.log(chalk.bold('Description:'));
      process.stdout.write('  Reloads AGENTS.md and user/project Markdown rule fragments.\n');
      console.log('  Reloads skills from .kodax/skills/, ~/.kodax/skills/, ~/.agents/skills/, plugins, and builtins.');
      console.log('  Rediscovers default/configured extensions, creates a runtime if needed, and hot-reloads loaded extensions.');
      console.log();
      console.log(chalk.bold('Rule Priority:'));
      process.stdout.write([
        '  1. User rules:    ~/.kodax/rules/*.md',
        '  2. User:          ~/.kodax/AGENTS.md',
        '  3. Project rules: .kodax/rules/*.md at the project root',
        '  4. Directory:     AGENTS.md from project root to current directory',
        '  5. Project:       .kodax/AGENTS.md at the project root',
        '  Rules use complete files, up to 8 KiB each and 16 KiB per scope.',
        '',
      ].join('\n'));
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /reload            ') + '# Reload and show loaded rules');
      console.log();
    },
  };

export const extensionsCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['extensions'],
    handler: async (_args, _context, callbacks) => {
      if (callbacks.inspectExtensions) {
        printHostExtensions(await callbacks.inspectExtensions());
        return;
      }
      const runtime = getActiveExtensionRuntime();
      const diagnostics = runtime ? getExtensionRuntimeDiagnostics(runtime) : undefined;
      if (!diagnostics) {
        console.log(chalk.yellow('\n[No active extension runtime]\n'));
        return;
      }

      const extensionTools = diagnostics.tools.filter((tool) => tool.source.kind === 'extension');

      console.log(chalk.bold('\nExtension Runtime:\n'));
      console.log(chalk.dim(`  Loaded:          ${diagnostics.loadedExtensions.length}`));
      console.log(chalk.dim(`  Capabilities:    ${diagnostics.capabilityProviders.length}`));
      console.log(chalk.dim(`  Commands:        ${diagnostics.commands.length}`));
      console.log(chalk.dim(`  Hooks:           ${diagnostics.hooks.length}`));
      console.log(chalk.dim(`  Failures:        ${diagnostics.failures.length}`));
      console.log(chalk.dim(`  Extension Tools: ${extensionTools.length}`));
      if (diagnostics.defaults.activeTools !== undefined) {
        console.log(chalk.dim(`  Active Tools:    ${diagnostics.defaults.activeTools.join(', ') || '(none)'}`));
      }
      if (diagnostics.defaults.modelSelection.provider || diagnostics.defaults.modelSelection.model) {
        console.log(chalk.dim(`  Model Override:  ${diagnostics.defaults.modelSelection.provider ?? '(inherit)'} / ${diagnostics.defaults.modelSelection.model ?? '(inherit)'}`));
      }
      if (diagnostics.defaults.thinkingLevel) {
        console.log(chalk.dim(`  Thinking:        ${diagnostics.defaults.thinkingLevel}`));
      }
      console.log();

      if (diagnostics.loadedExtensions.length > 0) {
        console.log(chalk.bold('Loaded Extensions:'));
        for (const loaded of diagnostics.loadedExtensions) {
          console.log(chalk.dim(`  - ${loaded.label} [${loaded.loadSource}] (${loaded.path})`));
        }
        console.log();
      }

      if (diagnostics.commands.length > 0) {
        console.log(chalk.bold('Extension Commands:'));
        for (const command of diagnostics.commands) {
          const aliases = command.aliases?.length ? ` [${command.aliases.join(', ')}]` : '';
          console.log(chalk.dim(`  - /${command.name}${aliases}  ${command.description}`));
        }
        console.log();
      }

      if (diagnostics.capabilityProviders.length > 0) {
        console.log(chalk.bold('Capability Providers:'));
        for (const provider of diagnostics.capabilityProviders) {
          const metadata = formatExtensionDiagnosticMetadata(provider.metadata);
          console.log(chalk.dim(`  - ${provider.id} [${provider.kinds.join(', ')}]${metadata ? `  ${metadata}` : ''}`));
        }
        console.log();
      }

      if (extensionTools.length > 0) {
        console.log(chalk.bold('Extension Tools:'));
        for (const tool of extensionTools) {
          const overrideNote = tool.shadowedSources.length > 0
            ? `  overrides: ${tool.shadowedSources.map((source) => source.label ?? source.id ?? source.kind).join(', ')}`
            : '';
          console.log(chalk.dim(`  - ${tool.name}${overrideNote}`));
        }
        console.log();
      }

      if (diagnostics.hooks.length > 0) {
        console.log(chalk.bold('Hook Participation:'));
        for (const hook of diagnostics.hooks) {
          console.log(chalk.dim(`  - ${hook.hook} [#${hook.order}] ${hook.source.label}`));
        }
        console.log();
      }

      if (diagnostics.failures.length > 0) {
        console.log(chalk.bold('Recent Failures:'));
        for (const failure of diagnostics.failures.slice(-10)) {
          console.log(chalk.dim(`  - [${failure.stage}] ${failure.source.label}: ${failure.target} -> ${failure.message}`));
        }
        console.log();
      }
    },
  };

export const sandboxCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['sandbox'],
    handler: async (args, _context, callbacks) => {
      if (args.length > 0) {
        console.log(chalk.red('\n[Usage: /sandbox]'));
        return;
      }
      if (!callbacks.inspectSandbox) {
        console.log(chalk.dim(
          '\nSandbox diagnostics are unavailable because this host did not provide them.\n',
        ));
        return;
      }

      const report = await callbacks.inspectSandbox();
      const status = report.ready ? chalk.green('ready') : chalk.yellow('unavailable');
      console.log(chalk.bold('\nSandbox\n'));
      console.log(chalk.dim(`  Status:      ${status}`));
      console.log(chalk.dim(`  Platform:    ${report.platform}`));
      console.log(chalk.dim(`  Backend:     ${report.backend}`));
      console.log(chalk.dim(`  ASRT:        ${report.version}`));
      for (const diagnostic of report.diagnostics) {
        console.log(chalk.dim(`  Diagnostic:  ${diagnostic}`));
      }
      if (!report.ready) {
        for (const guidance of report.guidance) {
          console.log(chalk.dim(`  Guidance:    ${guidance}`));
        }
      }
      console.log();
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/sandbox - Inspect Sandbox Readiness\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /sandbox    ') + 'Refresh and display ASRT readiness');
      console.log();
      console.log(chalk.dim(
        'This command is read-only. It never activates ASRT or requests elevation.',
      ));
      console.log(chalk.dim(
        'Use `kodax sandbox setup` explicitly when activation is required.',
      ));
      console.log();
    },
  };

export const mcpCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['mcp'],
    handler: async (args, _context, callbacks) => {
      const mcp = callbacks.mcp;
      const extensionRuntime = mcp ? undefined : getActiveExtensionRuntime();
      if (!mcp && !extensionRuntime) {
        console.log(chalk.yellow('\n[No extension runtime active — MCP is not available]'));
        return;
      }
      const diagnostics = extensionRuntime ? getExtensionRuntimeDiagnostics(extensionRuntime) : undefined;
      const mcpProvider = diagnostics?.capabilityProviders.find((p) => p.id === 'mcp');

      const subcommand = args[0]?.toLowerCase() ?? 'status';

      if (subcommand === 'refresh') {
        console.log(chalk.dim('\nRefreshing MCP catalogs...'));
        try {
          if (mcp) await mcp.listTools({ forceRefresh: true });
          else await extensionRuntime!.refreshCapabilityProviders('mcp');
          console.log(chalk.green('MCP catalogs refreshed.'));
        } catch (error) {
          console.log(chalk.red(`Refresh failed: ${error instanceof Error ? error.message : String(error)}`));
        }
        return;
      }

      // Default: status
      console.log(chalk.cyan('\nMCP Status\n'));
      if (!mcp && !mcpProvider) {
        console.log(chalk.yellow('  No MCP provider registered.'));
        console.log(chalk.dim(
          '  Add servers to ~/.kodax/integrations/mcp.json or run `kodax mcp add`.\n',
        ));
        return;
      }

      const meta = mcpProvider?.metadata as Record<string, unknown> | undefined;
      const servers = mcp ? await mcp.status() : (meta?.servers ?? []) as Array<{
        serverId: string; connect: string; status: string;
        tools: number; resources: number; prompts: number;
        lastError?: string; cachedAt?: string;
      }>;

      console.log(chalk.dim(`  Servers: ${servers.length}`));
      console.log();
      for (const s of servers) {
        const statusColor = s.status === 'ready' ? chalk.green
          : s.status === 'error' ? chalk.red
          : chalk.yellow;
        console.log(`  ${chalk.bold(s.serverId)}  ${statusColor(s.status)}  connect=${chalk.dim(s.connect)}`);
        if (s.cachedAt) {
          console.log(chalk.dim(`    tools=${s.tools}  resources=${s.resources}  prompts=${s.prompts}`));
        }
        if (s.lastError) {
          console.log(chalk.red(`    error: ${s.lastError}`));
        }
      }
      console.log();
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/mcp - MCP Server Management\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /mcp            ') + 'Show MCP server status');
      console.log(chalk.dim('  /mcp status     ') + 'Same as /mcp');
      console.log(chalk.dim('  /mcp refresh    ') + 'Force-refresh all MCP server catalogs');
      console.log(chalk.dim('  Config: ~/.kodax/integrations/mcp.json'));
      console.log(chalk.dim('  Template: ~/.kodax/integrations/mcp.example.jsonc'));
      console.log();
    },
  };

export const repoIntelCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['repo-intel'],
    handler: async (args, context, callbacks, currentConfig) => {
      const subcommand = args[0]?.toLowerCase() ?? 'status';

      if (subcommand === 'status') {
        const inspection = await inspectRepoIntelligenceRuntime({
          mode: currentConfig.repoIntelligenceMode,
          trace: currentConfig.repoIntelligenceTrace,
          probe: true,
          workspaceRoot: getRepoIntelInspectionWorkspaceRoot(context),
        });
        printRepoIntelStatus(inspection);
        return;
      }

      if (subcommand === 'mode') {
        if (args.length === 1) {
          console.log(chalk.dim(`\nCurrent repo-intelligence mode: ${chalk.cyan(formatRepoIntelPublicMode(currentConfig.repoIntelligenceMode ?? 'auto'))}`));
          console.log(chalk.dim('Usage: /repo-intel mode [auto|full|light|off]\n'));
          return;
        }

        const mode = normalizeRepoIntelPublicMode(args[1]);
        if (!mode) {
          console.log(chalk.red(`\n[Invalid repo-intelligence mode: ${args[1]}]`));
          console.log(chalk.dim('Usage: /repo-intel mode [auto|full|light|off]\n'));
          return;
        }

        if (callbacks.config) return saveAndApplyHostSetting(callbacks, { repoIntelligenceMode: mode }, async () => {
          if (!callbacks.setRepoIntelligenceRuntime) throw new Error('Session repo intelligence control unavailable');
          await callbacks.setRepoIntelligenceRuntime({ mode });
        }, `Repo intelligence mode: ${mode}`);
        const persistence = applyRepoIntelligenceRuntimeConfig(
          { mode },
          { repoIntelligenceMode: mode },
          callbacks,
          currentConfig,
        );
        printPersistedCommandStatus(`Repo intelligence mode: ${formatRepoIntelPublicMode(mode)}`, persistence);
        return;
      }

      if (subcommand === 'trace') {
        const raw = args[1]?.toLowerCase();
        if (!raw) {
          console.log(chalk.dim(`\nCurrent repo-intelligence trace: ${chalk.cyan(currentConfig.repoIntelligenceTrace ? 'on' : 'off')}`));
          console.log(chalk.dim('Usage: /repo-intel trace [on|off|toggle]\n'));
          return;
        }

        const nextValue = resolveToggleFlag(raw, currentConfig.repoIntelligenceTrace ?? false);
        if (nextValue === null) {
          console.log(chalk.red(`\n[Invalid trace value: ${args[1]}]`));
          console.log(chalk.dim('Usage: /repo-intel trace [on|off|toggle]\n'));
          return;
        }

        if (callbacks.config) return saveAndApplyHostSetting(callbacks, { repoIntelligenceTrace: nextValue }, async () => {
          if (!callbacks.setRepoIntelligenceRuntime) throw new Error('Session repo intelligence control unavailable');
          await callbacks.setRepoIntelligenceRuntime({ trace: nextValue });
        }, `Repo intelligence trace: ${nextValue ? 'on' : 'off'}`);
        const persistence = applyRepoIntelligenceRuntimeConfig(
          { trace: nextValue },
          { repoIntelligenceTrace: nextValue },
          callbacks,
          currentConfig,
        );
        printPersistedCommandStatus(`Repo intelligence trace: ${nextValue ? 'on' : 'off'}`, persistence);
        return;
      }

      if (subcommand === 'refresh') {
        console.log(chalk.yellow('\n[Repo intelligence refresh is automatic in this build]'));
        console.log(chalk.dim('Use /repo-intel status to inspect the current engine state.\n'));
        return;
      }

      console.log(chalk.red(`\n[Unknown /repo-intel subcommand: ${args[0]}]`));
      console.log(chalk.dim('Usage: /repo-intel [status|mode|trace]\n'));
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/repo-intel - Built-in Repo Intelligence\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /repo-intel                            ') + 'Show built-in repo-intelligence status');
      console.log(chalk.dim('  /repo-intel status                     ') + 'Show built-in engine status without probing an external daemon');
      console.log(chalk.dim('  /repo-intel mode auto                  ') + 'Let KodaX pick the best repo-intelligence engine');
      console.log(chalk.dim('  /repo-intel mode full                  ') + 'Prefer the full repo-intelligence engine');
      console.log(chalk.dim('  /repo-intel mode light                 ') + 'Use the light repo-intelligence engine');
      console.log(chalk.dim('  /repo-intel mode off                   ') + 'Disable repo-intelligence injection');
      console.log(chalk.dim('  /repo-intel trace on|off|toggle        ') + 'Toggle repo-intelligence trace output');
      console.log();
      console.log(chalk.bold('Notes:'));
      console.log(chalk.dim('  - /status now includes a compact repo-intelligence summary.'));
      console.log(chalk.dim('  - External repointel endpoint/bin controls are deprecated for built-in KodaX.'));
      console.log();
    },
  };

export const skillCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['skill'],
    handler: async (args, context) => {
      // When /skill:name is used, parseCommand extracts the name and executeCommand
      // calls executeSkillCommand directly. Plain /skill lists the namespace.
      await handleSkillNamespaceCommand(args, context);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/skill - Skill Namespace\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /skill               ') + 'List all available skills');
      console.log(chalk.dim('  /<skill-name> [args] ') + 'Invoke a skill when no command uses that name');
      console.log(chalk.dim('  /skill:<name> [args] ') + 'Invoke a skill with the compatibility form');
      console.log(chalk.dim('  /skill reload        ') + 'Reload skills from disk');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Direct slash skill invocation follows the Claude Code style.'));
      console.log(chalk.dim('  Built-in and extension commands keep priority when names overlap.'));
      console.log(chalk.dim('  The /skill:<name> form remains supported for compatibility.'));
      console.log(chalk.dim('  Skills can also be triggered by natural language - just ask!'));
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /skill                    ') + '# List all skills');
      console.log(chalk.dim('  /skill reload             ') + '# Rescan every skill source now');
      console.log(chalk.dim('  /code-review src/         ') + '# Invoke code-review skill');
      console.log(chalk.dim('  /skill:code-review src/   ') + '# Compatibility form');
      console.log(chalk.dim('  /skill:tdd auth           ') + '# Invoke TDD skill');
      console.log();
    },
  };

