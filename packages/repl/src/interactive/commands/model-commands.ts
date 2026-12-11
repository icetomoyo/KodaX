import type { Command } from '../../commands/types.js';
import chalk from 'chalk';
import { getAvailableProviderNames, isKnownProvider, type KodaXAgentMode, type KodaXReasoningMode, normalizeReasoningEffortValue, resolveProvider } from '@kodax-ai/coding';
import { canonicalizePermissionMode, normalizePermissionMode, PERMISSION_MODES, PermissionMode } from '../../permission/types.js';
import { describeProviderCapabilitySummary, formatProviderCapabilityDetailLines, formatProviderSourceKind, formatReasoningEffortStatusLabel, getProviderAvailableModels, getProviderCapabilitySnapshot, getProviderCommonPolicyScenarios, getProviderList, getProviderReasoningEffortOptions, loadConfig, resolvePermissionModeEffort, saveConfig } from '../../common/utils.js';
import { probeProviderReasoningEfforts } from '../../common/capability-probe.js';
import { savePermissionModeUser } from '../../common/permission-config.js';
import { clearCapabilityCache, getCachedRejectedEfforts } from '@kodax-ai/agent';
import { hostEffortCommand, hostExecutionConfigCommand, hostModelCommand, saveAndApplyHostSetting } from '../../commands/host-settings.js';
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
  formatReasoningEffortDisplay,
  persistUserConfig,
  printPersistedCommandStatus,
} from './shared.js';

function reasoningModeToLegacyThinking(mode: KodaXReasoningMode): boolean {
  return mode !== 'off';
}

function getCanonicalReasoningEffortOptions(currentConfig: CurrentConfig): string[] {
  return getProviderReasoningEffortOptions(
    currentConfig.provider,
    currentConfig.model,
  ).map((effort) => effort === 'off' ? 'none' : effort);
}

function formatReasoningEffortUsage(
  commandName: string,
  currentConfig: CurrentConfig,
): string {
  return `Usage: /${commandName} ${getCanonicalReasoningEffortOptions(currentConfig).join('|')}|<provider-value>`;
}

function formatCurrentReasoningEffortStatus(config: CurrentConfig): string {
  if (config.hostSettings) return config.hostSettings.effort ?? config.hostSettings.reasoningMode
    ?? (config.hostSettings.thinking === undefined ? 'Host default' : config.hostSettings.thinking ? 'on' : 'off');
  const effectiveEffort = resolvePermissionModeEffort(config);
  return formatReasoningEffortStatusLabel({
    provider: config.provider,
    model: config.model,
    effort: effectiveEffort,
    effortOverride: config.effortOverride,
    thinking: config.thinking,
    reasoningMode: config.reasoningMode,
  });
}

const LEGACY_REASONING_EFFORT_ALIASES: Readonly<Record<string, string>> = {
  on: 'auto',
  off: 'none',
  quick: 'low',
  balanced: 'medium',
  deep: 'high',
  med: 'medium',
};

async function handleReasoningEffortCommand(
  commandName: string,
  args: string[],
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig,
): Promise<void> {
  const usage = formatReasoningEffortUsage(commandName, currentConfig);
  if (args.length === 0) {
    const effortLabel = formatCurrentReasoningEffortStatus(currentConfig);
    console.log(chalk.dim(`\nReasoning effort: ${chalk.cyan(effortLabel)}`));
    console.log(chalk.dim(`Compatibility:    ${chalk.cyan(currentConfig.hostSettings ? currentConfig.hostSettings.reasoningMode ?? 'Host default' : currentConfig.reasoningMode)}`));
    console.log(chalk.dim(`Available:        ${getCanonicalReasoningEffortOptions(currentConfig).join(', ')}`));
    console.log(chalk.dim(`${usage}\n`));
    return;
  }

  if (args.length > 1) {
    console.log(chalk.red('\n[Reasoning effort accepts exactly one value]'));
    console.log(chalk.dim(`${usage}\n`));
    return;
  }

  const raw = args[0].toLowerCase();
  let value: string;
  try {
    value = normalizeReasoningEffortValue(
      LEGACY_REASONING_EFFORT_ALIASES[raw] ?? raw,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(chalk.red(`\n[Invalid reasoning effort: ${message}]`));
    console.log(chalk.dim(`${usage}\n`));
    return;
  }

  const effort = value === 'auto' || value === 'unset' || value === 'clear' || value === 'reset'
    ? undefined
    : value;
  if (
    effort === 'none' &&
    !getProviderReasoningEffortOptions(
      currentConfig.provider,
      currentConfig.model,
    ).includes('off')
  ) {
    const model = currentConfig.model
      ? `${currentConfig.provider}/${currentConfig.model}`
      : currentConfig.provider;
    console.log(chalk.red(`\n[${model} does not support disabling reasoning]`));
    console.log(chalk.dim(`${usage}\n`));
    return;
  }

  const nextConfig = resolveConfigAfterReasoningEffort(effort, currentConfig);
  const persistence = await applyReasoningEffort(effort, callbacks, currentConfig);
  printPersistedCommandStatus(
    `Reasoning effort: ${formatCurrentReasoningEffortStatus(nextConfig)}`,
    persistence,
  );
}

function printReasoningEffortHelp(commandName: string): void {
  console.log(chalk.dim(`  /${commandName}             `) + 'Show current native reasoning effort');
  console.log(chalk.dim(`  /${commandName} off         `) + 'Disable reasoning when supported (`none` also works)');
  console.log(chalk.dim(`  /${commandName} auto        `) + 'Clear the explicit effort override');
  console.log(chalk.dim(`  /${commandName} low         `) + 'Use low native reasoning effort');
  console.log(chalk.dim(`  /${commandName} medium      `) + 'Use medium native reasoning effort');
  console.log(chalk.dim(`  /${commandName} high        `) + 'Use high native reasoning effort');
  console.log(chalk.dim(`  /${commandName} xhigh       `) + 'Use extra-high native reasoning effort');
  console.log(chalk.dim(`  /${commandName} max         `) + 'Use maximum native reasoning effort');
}

// V2: `reasoningMode` is a derived compatibility field that is only ever 'off'
// (thinking disabled via the `none` effort) or 'auto' (any thinking-on effort,
// including a cleared `auto`). Normalize it on every `/effort` so a stale legacy
// value (quick/balanced/deep) never lingers to mislead the status label or the
// legacy display, and so the persisted state matches the Ctrl+T toggle's full
// `{ effort, reasoningMode, thinking }` write (round-trip parity).
function resolveReasoningModeAfterEffort(
  effort: string | undefined,
): KodaXReasoningMode {
  return effort === 'none' ? 'off' : 'auto';
}

function resolveConfigAfterReasoningEffort(
  effort: string | undefined,
  currentConfig: CurrentConfig,
): CurrentConfig {
  const nextReasoningMode = resolveReasoningModeAfterEffort(effort);
  return {
    ...currentConfig,
    effort,
    effortOverride: effort !== undefined,
    reasoningMode: nextReasoningMode,
    thinking: reasoningModeToLegacyThinking(nextReasoningMode),
  };
}

async function applyReasoningEffort(
  effort: string | undefined,
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig,
): Promise<ConfigPersistenceResult> {
  const nextReasoningMode = resolveReasoningModeAfterEffort(effort);
  const thinking = reasoningModeToLegacyThinking(nextReasoningMode);
  const persistence = persistUserConfig({
    effort,
    reasoningMode: nextReasoningMode,
    thinking,
  });

  if (callbacks.setEffort) {
    await callbacks.setEffort(effort);
  } else {
    currentConfig.effort = effort;
    currentConfig.effortOverride = effort !== undefined;
  }

  if (callbacks.setReasoningMode) {
    await callbacks.setReasoningMode(nextReasoningMode);
  } else {
    currentConfig.reasoningMode = nextReasoningMode;
    currentConfig.thinking = thinking;
  }

  return persistence;
}

async function applyAgentMode(
  mode: KodaXAgentMode,
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig,
): Promise<ConfigPersistenceResult> {
  const persistence = persistUserConfig({ agentMode: mode });

  if (callbacks.setAgentMode) {
    await callbacks.setAgentMode(mode);
  } else {
    currentConfig.agentMode = mode;
  }

  return persistence;
}

export const fallbackCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['fallback'],
    handler: async (args, _context, _callbacks, _currentConfig) => {
      if (_callbacks.config) return hostExecutionConfigCommand('fallbackProviders', args, _callbacks.config);
      // Read the live env (set at startup from config, or updated by this
      // command) so status always reflects the running session.
      const current = (process.env.KODAX_FALLBACK_PROVIDERS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      const sub = args[0]?.toLowerCase();

      if (!sub || sub === 'status') {
        if (current.length === 0) {
          console.log(chalk.dim('\nChild-task provider fallback: ') + chalk.yellow('off') + chalk.dim(' (no chain configured)'));
        } else {
          console.log(chalk.dim('\nChild-task provider fallback: ') + chalk.green('on'));
          console.log(chalk.dim('  Order: ') + chalk.cyan(current.join(' → ')));
        }
        console.log(chalk.dim('\n  When a child\'s primary provider is exhausted/down, KodaX re-runs it'));
        console.log(chalk.dim('  on the next provider in this list. Set: /fallback ark-coding,kimi-code\n'));
        return;
      }

      if (sub === 'off' || sub === 'clear' || sub === 'none') {
        saveConfig({ fallbackProviders: undefined });
        delete process.env.KODAX_FALLBACK_PROVIDERS;
        console.log(chalk.green('\n✓ ') + chalk.dim('Child-task provider fallback disabled.\n'));
        return;
      }

      // Treat the rest as the chain — accept comma- or space-separated ids.
      const chain = args
        .join(',')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (chain.length === 0) {
        console.log(chalk.red('\n[/fallback: no provider ids given]'));
        console.log(chalk.dim('Usage: /fallback ark-coding,kimi-code   (or /fallback off)\n'));
        return;
      }

      saveConfig({ fallbackProviders: chain });
      // Live override (the startup env mirror is env-wins, so set it directly).
      process.env.KODAX_FALLBACK_PROVIDERS = chain.join(',');
      console.log(chalk.green('\n✓ ') + chalk.dim('Child-task fallback order: ') + chalk.cyan(chain.join(' → ')));
      console.log(chalk.dim('  Provider ids must match your configured providers (see /status or kodax doctor).\n'));
    },
  };

export const modeCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['mode'],
    handler: async (args, _context, callbacks, currentConfig) => {
      if (args.length === 0) {
        const m = currentConfig.hostSettings ? currentConfig.hostSettings.permissionMode ?? 'Host default'
          : normalizePermissionMode(currentConfig.permissionMode, 'accept-edits') ?? 'accept-edits';
        console.log(chalk.dim(`\nCurrent mode: ${chalk.cyan(m)}`));
        console.log(chalk.dim('Usage: /mode [plan|accept-edits|auto|full-access]'));
        return;
      }
      const requestedMode = args[0] as PermissionMode;
      if (PERMISSION_MODES.includes(requestedMode)) {
        const newMode = canonicalizePermissionMode(requestedMode);
        if (callbacks.setPermissionMode) {
          await callbacks.setPermissionMode(newMode);
        } else {
          currentConfig.permissionMode = newMode;
        }
        savePermissionModeUser(newMode);
        console.log(chalk.cyan(`\n[Switched to ${newMode} mode] (saved)`));
      } else {
        console.log(chalk.red(`\n[Unknown mode: ${args[0]}. Use: plan | accept-edits | auto | full-access]`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/mode - Switch Permission Mode\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /mode                        ') + 'Show current permission mode');
      console.log(chalk.dim('  /mode plan                   ') + 'Read-only: blocks all modifications');
      console.log(chalk.dim('  /mode accept-edits           ') + 'Sandbox first; user decides only at the host boundary');
      console.log(chalk.dim('  /mode auto                   ') + 'Sandbox first; LLM review only at the host boundary');
      console.log(chalk.dim('  /mode full-access            ') + 'Run directly on the host after Exec Policy');
      console.log();
      console.log(chalk.bold('Permission Levels:'));
      console.log(chalk.yellow('  plan          ') + chalk.dim('- Read-only planning, no file/command modifications'));
      console.log(chalk.green('  accept-edits  ') + chalk.dim('- Sandbox first; user decides host-boundary fallbacks'));
      console.log(chalk.green('  auto          ') + chalk.dim('- Sandbox first; LLM reviews host-boundary fallbacks'));
      console.log(chalk.red('  full-access   ') + chalk.dim('- Direct host execution; Exec Policy still applies'));
      console.log();
      console.log(chalk.bold('Notes:'));
      console.log(chalk.dim('  - Mode is saved to ~/.kodax/config.json (user-level)'));
      console.log();
    },
  };

export const modelCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['model'],
    handler: async (args, _context, callbacks, currentConfig) => {
      if (callbacks.config) return hostModelCommand(args, callbacks, currentConfig);
      // Read config once and pass providerModels to avoid repeated file I/O
      const providerModels = loadConfig().providerModels;

      if (args.length === 0) {
        // Show all providers with their models.
        console.log(chalk.bold('\nAvailable Providers:\n'));
        const providers = getProviderList(providerModels);
        for (const p of providers) {
          const configured = p.configured ? chalk.green('[configured]') : chalk.red('[not configured]');
          const customTag = p.custom ? chalk.yellow(' [custom]') : '';
          const currentProvider = p.name === currentConfig.provider;
          const providerTag = currentProvider ? chalk.cyan(' *') : '';
          console.log(`  ${chalk.bold(p.name)}${providerTag}  ${configured}${customTag}`);
          if (p.capabilityProfile.transport === 'cli-bridge') {
            console.log(chalk.yellow(`  ! ${describeProviderCapabilitySummary(p.capabilityProfile)}`));
          }

          const models = getProviderAvailableModels(p.name, providerModels);
          const effectiveModel = currentProvider ? currentConfig.model : null;
          for (const model of models) {
            const isActive = currentProvider && (effectiveModel === model || (!effectiveModel && model === p.model));
            const marker = isActive ? chalk.cyan('>') : ' ';
            console.log(`  ${marker} ${model}`);
          }
          console.log();
        }
        console.log(chalk.dim(`Current: provider=${currentConfig.provider}${currentConfig.model ? `, model=${currentConfig.model}` : ''}`));
        console.log(chalk.dim('Usage:'));
        console.log(chalk.dim('  /model <provider>           Switch provider'));
        console.log(chalk.dim('  /model <provider>/<model>  Switch to specific model'));
        console.log(chalk.dim('  /model /<model>            Switch model within current provider\n'));
        return;
      }

      const input = (args[0] ?? '').trim();
      if (!input) return;

      // /model /<model-id>: switch model within current provider
      if (input.startsWith('/')) {
        const targetModel = input.slice(1);
        if (!targetModel) {
          console.log(chalk.red('\n[Missing model name after /]'));
          return;
        }
        const models = getProviderAvailableModels(currentConfig.provider, providerModels);
        if (!models.includes(targetModel)) {
          console.log(chalk.red(`\n[Unknown model: ${targetModel}]`));
          console.log(chalk.dim(`Available models for ${currentConfig.provider}: ${models.join(', ')}\n`));
          return;
        }
        saveConfig({ model: targetModel });
        await callbacks.switchProvider?.(currentConfig.provider, targetModel);
        console.log(chalk.cyan(`\n[Switched to ${targetModel}] (saved)`));
        return;
      }

      // /model <provider>/<model-id>: switch provider and model
      if (input.includes('/')) {
        const slashIdx = input.indexOf('/');
        const targetProvider = input.slice(0, slashIdx);
        const targetModel = input.slice(slashIdx + 1);
        if (!targetModel || !targetProvider) {
          console.log(chalk.red('\n[Invalid format. Use: /model <provider>/<model>]'));
          return;
        }
        if (!isKnownProvider(targetProvider)) {
          console.log(chalk.red(`\n[Unknown provider: ${targetProvider}]`));
          console.log(chalk.dim(`Available: ${getAvailableProviderNames().join(', ')}\n`));
          return;
        }
        const models = getProviderAvailableModels(targetProvider, providerModels);
        if (!models.includes(targetModel)) {
          console.log(chalk.red(`\n[Unknown model: ${targetModel}]`));
          console.log(chalk.dim(`Available models for ${targetProvider}: ${models.join(', ')}\n`));
          return;
        }
        saveConfig({ provider: targetProvider, model: targetModel });
        await callbacks.switchProvider?.(targetProvider, targetModel);
        console.log(chalk.cyan(`\n[Switched to ${targetProvider}/${targetModel}] (saved)`));
        return;
      }

      // /model <provider>: switch provider using its default model
      const newProvider = input;
      if (isKnownProvider(newProvider)) {
        saveConfig({ provider: newProvider, model: undefined });
        await callbacks.switchProvider?.(newProvider);
        console.log(chalk.cyan(`\n[Switched to ${newProvider}] (saved)`));
      } else {
        console.log(chalk.red(`\n[Unknown provider: ${newProvider}]`));
        console.log(chalk.dim(`Available: ${getAvailableProviderNames().join(', ')}\n`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/model - Switch LLM Provider/Model\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /model                       ') + 'List all providers with models');
      console.log(chalk.dim('  /model <provider>            ') + 'Switch to a provider (default model)');
      console.log(chalk.dim('  /model <provider>/<model>    ') + 'Switch to a specific model');
      console.log(chalk.dim('  /model /<model>              ') + 'Switch model within current provider');
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /model                       ') + '# See available providers & models');
      console.log(chalk.dim('  /model anthropic             ') + '# Switch to Anthropic (default model)');
      console.log(chalk.dim('  /model openai/gpt-5.4        ') + '# Switch to OpenAI GPT-5.4');
      console.log(chalk.dim('  /model /claude-opus-4-6      ') + '# Switch to Opus within current provider');
      console.log();
    },
  };

export const providerCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['provider'],
    handler: async (args, _context, _callbacks, currentConfig) => {
      const input = (args[0] ?? '').trim();

      // `/provider forget-capability [<provider>[/<model>]]` — clear the learned
      // capability cache so an effort that was (mis)recorded as rejected is
      // offered again. With no target, clears the whole cache.
      if (input === 'forget-capability') {
        const target = (args[1] ?? '').trim();
        const parseTarget = (): { provider: string; model?: string } => {
          const slash = target.indexOf('/');
          return {
            provider: slash === -1 ? target : target.slice(0, slash),
            model: slash === -1 ? undefined : target.slice(slash + 1) || undefined,
          };
        };
        const clearLocal = (): void => {
          if (!target) {
            clearCapabilityCache();
            console.log(chalk.dim('\n[Cleared all learned capability overrides]\n'));
            return;
          }
          const { provider: fp, model: fm } = parseTarget();
          clearCapabilityCache(fp, fm);
          console.log(chalk.dim(`\n[Cleared learned capability overrides for ${fp}${fm ? `/${fm}` : ''}]\n`));
        };
        const hostCapabilities = _callbacks?.providerCapabilities;
        if (hostCapabilities !== undefined) {
          const { provider, model } = parseTarget();
          try {
            await hostCapabilities.forgetCapabilities(target ? { provider, model } : undefined);
            return { success: true, message: chalk.dim(`[Cleared Host learned capability overrides${target ? ` for ${target}` : ''}]`) };
          } catch (error: unknown) {
            return { success: false, message: chalk.red(`[Forget failed: ${error instanceof Error ? error.message : String(error)}]`) };
          }
        }
        clearLocal();
        return;
      }

      // `/provider probe` — proactively send a minimal request per candidate
      // effort and record the ones the active model rejects. Reuses the same
      // signal as passive learning (source: probed). Real requests, a few
      // tokens each; explicit and user-invoked only.
      if (input === 'probe') {
        const label = `${currentConfig.provider}/${currentConfig.model ?? '(default)'}`;
        try {
          const hostCapabilities = _callbacks?.providerCapabilities;
          const candidates = (hostCapabilities
            ? await hostCapabilities.reasoningEfforts({ provider: currentConfig.provider, model: currentConfig.model })
            : getProviderReasoningEffortOptions(currentConfig.provider, currentConfig.model))
            .filter(effort => effort !== 'auto' && effort !== 'off');
          const results = hostCapabilities
            ? await hostCapabilities.probeReasoningEfforts({
              provider: currentConfig.provider,
              model: currentConfig.model,
              efforts: candidates,
            })
            : await probeProviderReasoningEfforts({
            provider: currentConfig.provider,
            model: currentConfig.model,
            efforts: candidates,
            resolve: resolveProvider,
            now: () => new Date().toISOString(),
          });
          const lines = results.map(r => {
            const mark = r.status === 'accepted'
              ? chalk.green('✓')
              : r.status === 'rejected'
                ? chalk.red('✗')
                : chalk.yellow('!');
            return chalk.dim(`  ${mark} ${r.effort}${r.error ? ` — ${r.error}` : ''}`);
          });
          return { success: results.every(result => result.status !== 'error'), message: [
            chalk.dim(`[Probing ${label} — ${candidates.length} efforts, minimal requests…]`),
            ...lines, chalk.dim('  (rejections recorded; undo with /provider forget-capability)'),
          ].join('\n') };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { success: false, message: chalk.red(`[Probe failed: ${message}]`) };
        }
      }

      let targetProvider = currentConfig.provider;
      let targetModel = currentConfig.model;

      if (input) {
        if (input.includes('/')) {
          const slashIndex = input.indexOf('/');
          targetProvider = input.slice(0, slashIndex).trim();
          targetModel = input.slice(slashIndex + 1).trim() || undefined;
        } else {
          targetProvider = input;
          targetModel = undefined;
        }
      }

      if (!isKnownProvider(targetProvider)) {
        console.log(chalk.red(`\n[Unknown provider: ${targetProvider}]`));
        console.log(chalk.dim(`Available: ${getAvailableProviderNames().join(', ')}\n`));
        return;
      }

      const snapshot = getProviderCapabilitySnapshot(targetProvider, targetModel);
      if (!snapshot) {
        console.log(chalk.red(`\n[Provider details unavailable: ${targetProvider}]`));
        console.log();
        return;
      }

      const commonScenarios = getProviderCommonPolicyScenarios(
        targetProvider,
        targetModel,
        currentConfig.reasoningMode,
      );

      console.log(chalk.bold('\nProvider Details:\n'));
      console.log(chalk.dim(`  Provider: ${chalk.cyan(snapshot.provider)}${snapshot.model ? ` / ${chalk.cyan(snapshot.model)}` : ''}`));
      console.log(chalk.dim(`  Source:   ${formatProviderSourceKind(snapshot.sourceKind)}`));
      console.log();

      console.log(chalk.bold('Capability Matrix:'));
      for (const line of formatProviderCapabilityDetailLines(snapshot)) {
        console.log(chalk.dim(`  - ${line}`));
      }
      console.log(chalk.dim(`  - Session effort: ${currentConfig.hostSettings ? currentConfig.hostSettings.effort ?? 'Host default' : formatReasoningEffortDisplay(currentConfig.effort)}`));
      const learnedRejections = resolveProvider(targetProvider).usesScopedReasoningLearning?.() ? [] : getCachedRejectedEfforts(targetProvider, targetModel);
      if (learnedRejections.length > 0) {
        console.log(chalk.dim(`  - Learned unsupported: ${learnedRejections.join(', ')} (clear with /provider forget-capability)`));
      }
      console.log();

      if (commonScenarios.length > 0) {
        console.log(chalk.bold('Common Scenarios:'));
        for (const scenario of commonScenarios) {
          const color =
            scenario.decision.status === 'block'
              ? chalk.red
              : scenario.decision.status === 'warn'
                ? chalk.yellow
                : chalk.green;
          console.log(color(`  - ${scenario.label}: ${scenario.decision.status.toUpperCase()}`));
          console.log(chalk.dim(`    ${scenario.decision.summary}`));
        }
        console.log();
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/provider - Inspect Provider Semantics\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /provider                      ') + 'Inspect the current provider/model');
      console.log(chalk.dim('  /provider <provider>           ') + 'Inspect a provider using its default model');
      console.log(chalk.dim('  /provider <provider>/<model>   ') + 'Inspect a specific provider/model pair');
      console.log(chalk.dim('  /provider probe                ') + 'Send minimal requests to learn which efforts the model rejects');
      console.log(chalk.dim('  /provider forget-capability [<provider>[/<model>]]'));
      console.log(chalk.dim('                                 ') + 'Clear learned (observed/probed) effort rejections; re-offer those rungs');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Shows the provider capability matrix and common 029 policy outcomes.'));
      console.log(chalk.dim('  Use this to understand why long-running, harness, or evidence-heavy flows may warn or block.'));
      console.log();
    },
  };

export const reasoningCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['reasoning'],
    handler: async (args, _context, callbacks, currentConfig) => {
      if (callbacks.config) return hostEffortCommand(args, callbacks, currentConfig);
      await handleReasoningEffortCommand('reasoning', args, callbacks, currentConfig);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/reasoning - Set Native Reasoning Effort\n'));
      console.log(chalk.bold('Usage:'));
      printReasoningEffortHelp('reasoning');
      console.log(chalk.dim('  /reason, /thinking, /think, /t  ') + 'Aliases for /reasoning');
      console.log();
    },
  };

export const effortCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['effort'],
    handler: async (args, _context, callbacks, currentConfig) => {
      if (callbacks.config) return hostEffortCommand(args, callbacks, currentConfig);
      await handleReasoningEffortCommand('effort', args, callbacks, currentConfig);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/effort - Set Native Reasoning Effort\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /effort             ') + 'Show current native reasoning effort');
      console.log(chalk.dim('  /effort auto        ') + 'Clear the explicit effort override');
      console.log(chalk.dim('  /effort off         ') + 'Disable reasoning effort');
      console.log(chalk.dim('  /effort low         ') + 'Use low native reasoning effort');
      console.log(chalk.dim('  /effort medium      ') + 'Use medium native reasoning effort');
      console.log(chalk.dim('  /effort high        ') + 'Use high native reasoning effort');
      console.log(chalk.dim('  /effort xhigh       ') + 'Use extra-high effort when the model supports it');
      console.log(chalk.dim('  /effort max         ') + 'Use max effort when the model supports it');
      console.log(chalk.dim('  /effort none        ') + 'Legacy alias for /effort off');
      console.log(chalk.dim('\nRun /effort to see the active model\'s supported values.'));
      console.log();
    },
  };

export const agentModeCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['agent-mode'],
    handler: async (args, _context, callbacks, currentConfig) => {
      if (args.length === 0) {
        const mode = currentConfig.hostSettings ? currentConfig.hostSettings.agentMode?.toUpperCase() ?? 'Host default' : currentConfig.agentMode.toUpperCase();
        return { success: true, message: `Agent mode: ${mode}\nNew product tasks use AMA.` };
      }

      const raw = args[0]?.toLowerCase();
      if (raw === 'sa' || raw === 'toggle') {
        return { success: false, message: 'SA selection and mode toggling were retired. New product tasks use AMA.' };
      }
      if (raw === 'amaw' || raw === 'ama-workflow') {
        console.log(chalk.yellow('\n[AMAW was retired in v0.7.72. Use AMA; Workflow execution now requires an explicit /workflow request.]'));
        return;
      }
      const nextMode = raw === 'ama' ? 'ama' : undefined;

      if (!nextMode) {
        return { success: false, message: `Invalid agent mode: ${args[0]}. Usage: /agent-mode [ama]` };
      }

      if (callbacks.config) return saveAndApplyHostSetting(callbacks, { agentMode: nextMode }, async () => {
        if (!callbacks.setAgentMode) throw new Error('Session agent mode control unavailable');
        await callbacks.setAgentMode(nextMode);
      }, `Agent mode: ${nextMode.toUpperCase()}`);
      const persistence = await applyAgentMode(nextMode, callbacks, currentConfig);
      printPersistedCommandStatus(`Agent mode: ${nextMode.toUpperCase()}`, persistence);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/agent-mode - Adaptive Multi-Agent Mode Control\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /agent-mode            ') + 'Show current agent mode');
      console.log(chalk.dim('  /agent-mode ama        ') + 'Adaptive multi-agent mode; workflows require an explicit /workflow request');
      console.log(chalk.dim('  /am                    ') + 'Alias for /agent-mode');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  AMA runs the adaptive multi-agent harness. Sub-agents are available when parallel'));
      console.log(chalk.dim('      work materially improves speed or quality. Workflows only run when explicitly'));
      console.log(chalk.dim('      requested with /workflow or by naming a Workflow.'));
      console.log();
    },
  };

export const autoCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['auto'],
    handler: async (_args, _context, callbacks, currentConfig) => {
      currentConfig.permissionMode = 'auto';
      callbacks.setPermissionMode?.('auto');
      savePermissionModeUser('auto');
      console.log(chalk.cyan('\n[Switched to auto mode] (saved)'));
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/auto - Quick Switch to Auto Mode\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /auto              ') + 'Switch to auto mode');
      console.log(chalk.dim('  /a                 ') + 'Alias for /auto');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Equivalent to /mode auto.'));
      console.log(chalk.dim('  Auto runs sandboxed calls first, then uses the LLM reviewer at the host boundary;'));
      console.log(chalk.dim('  ordinary actions continue silently; reviewer concerns block the exact attempt with recovery guidance.'));
      console.log();
      console.log(chalk.dim('  See also: /help mode'));
      console.log();
    },
  };

