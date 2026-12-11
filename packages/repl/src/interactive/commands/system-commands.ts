import type { Command } from '../../commands/types.js';
import chalk from 'chalk';
import { InteractiveContext } from '../context.js';
import { estimateTokens, inspectRepoIntelligenceRuntime, type RepoIntelligenceRuntimeInspection } from '@kodax-ai/coding';
import { describeProviderCapabilitySummary, getProviderCapabilityProfile, getProviderPolicyDecision, KODAX_VERSION, loadConfig } from '../../common/utils.js';
import { providerSetupRestartInstructions } from '../../common/provider-setup.js';
import { initializeSetupConfiguration } from '../../common/setup-config.js';
import { renderSetupGuide } from '../../common/setup-guide.js';
import { type ProviderSetupInteraction, runProviderSetupWizard } from '../provider-setup.js';
import { hostExecutionConfigCommand } from '../../commands/host-settings.js';
import { loadCurrentVersionChangelog } from '../../ui/components/changelog-viewer.js';
import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
import { formatWorkspaceTruth } from '../workspace-runtime.js';
import {
  CommandCallbacks,
  CurrentConfig,
  RuntimeSurfaceMode,
  RuntimeSurfaceStatus,
  SessionCommandBinding,
  SessionCompactBinding,
  SessionGoalBinding,
  formatReasoningEffortDisplay,
  getRepoIntelInspectionWorkspaceRoot,
  persistUserConfig,
  printPersistedCommandStatus,
} from './shared.js';

function formatRepoIntelligenceSummary(
  inspection: RepoIntelligenceRuntimeInspection,
): string {
  const requestedLabel = inspection.configuredMode === inspection.requestedMode
    ? inspection.configuredMode
    : `${inspection.configuredMode} -> ${inspection.requestedMode}`;
  const fallbackLabel = inspection.fallbackToLight ? ', fallback=light' : '';
  return `${requestedLabel} => ${inspection.effectiveEngine} (${inspection.status}${fallbackLabel})`;
}

// Print status.
async function printStatus(
  context: InteractiveContext,
  currentConfig: CurrentConfig,
  args: string[] = [],
  callbacks?: CommandCallbacks,
): Promise<void> {
  const detailMode = args[0]?.toLowerCase();
  const hostStatus = await callbacks?.getSessionStatus?.();
  const tokens = callbacks?.getSessionStatus ? hostStatus?.tokens
    : context.contextTokenSnapshot?.currentTokens ?? estimateTokens(context.messages);
  const tokenSource = callbacks?.getSessionStatus ? 'Host estimate' : context.contextTokenSnapshot?.source ?? 'estimate';
  const messageCount = callbacks?.getSessionStatus ? hostStatus?.messageCount : context.messages.length;
  const capabilityProfile = getProviderCapabilityProfile(currentConfig.provider);
  const generalProviderPolicy = getProviderPolicyDecision(
    currentConfig.provider,
    currentConfig.model,
    currentConfig.reasoningMode,
  );
  console.log(chalk.bold('\nSession Status:\n'));
  console.log(chalk.dim(`  Provider:    ${chalk.cyan(currentConfig.provider)}${currentConfig.model ? ` / ${chalk.cyan(currentConfig.model)}` : ''}`));
  console.log(chalk.dim(`  Permission:  ${chalk.cyan(currentConfig.hostSettings ? currentConfig.hostSettings.permissionMode ?? 'Host default' : currentConfig.permissionMode)}`));
  console.log(chalk.dim(`  Reasoning:   ${chalk.cyan(currentConfig.hostSettings ? currentConfig.hostSettings.reasoningMode ?? 'Host default' : currentConfig.reasoningMode)}`));
  console.log(chalk.dim(`  Effort:      ${chalk.cyan(currentConfig.hostSettings ? currentConfig.hostSettings.effort ?? 'Host default' : formatReasoningEffortDisplay(currentConfig.effort))}`));
  console.log(chalk.dim(`  Agent Mode:  ${chalk.cyan(currentConfig.hostSettings ? currentConfig.hostSettings.agentMode?.toUpperCase() ?? 'Host default' : currentConfig.agentMode.toUpperCase())}`));
  if (capabilityProfile) {
    const capabilitySummary = describeProviderCapabilitySummary(capabilityProfile);
    const capabilityColor = capabilityProfile.transport === 'cli-bridge'
      ? chalk.yellow(capabilitySummary)
      : chalk.cyan(capabilitySummary);
    console.log(chalk.dim(`  Provider Cap:${' '} ${capabilityColor}`));
  }
  if (generalProviderPolicy && generalProviderPolicy.status !== 'allow') {
    const policyColor =
      generalProviderPolicy.status === 'block' ? chalk.red : chalk.yellow;
    console.log(chalk.dim(`  Provider Policy: ${policyColor(generalProviderPolicy.summary)}`));
  }
  console.log(chalk.dim(`  Session ID:  ${context.sessionId}`));
  console.log(chalk.dim(`  Messages:    ${messageCount ?? 'unavailable'}`));
  console.log(chalk.dim(`  Tokens:      ${tokens === undefined ? 'unavailable' : `~${tokens} (${tokenSource})`}`));
  const repoInspection = await inspectRepoIntelligenceRuntime({
    mode: currentConfig.repoIntelligenceMode,
    trace: currentConfig.repoIntelligenceTrace,
    probe: true,
    workspaceRoot: getRepoIntelInspectionWorkspaceRoot(context),
  });
  console.log(chalk.dim(`  Repo Intel:  ${chalk.cyan(formatRepoIntelligenceSummary(repoInspection))}`));
  if (context.runtimeInfo?.workspaceRoot) {
    console.log(chalk.dim(`  Workspace:   ${chalk.cyan(formatWorkspaceTruth(context.runtimeInfo))}`));
  } else if (context.gitRoot) {
    console.log(chalk.dim(`  Workspace:   ${chalk.cyan(context.gitRoot)}`));
  }
  if (detailMode === 'workspace' || detailMode === 'worktree' || detailMode === 'runtime') {
    if (context.runtimeInfo?.canonicalRepoRoot) {
      console.log(chalk.dim(`  Canonical:   ${context.runtimeInfo.canonicalRepoRoot}`));
    }
    if (context.runtimeInfo?.executionCwd) {
      console.log(chalk.dim(`  Exec CWD:    ${context.runtimeInfo.executionCwd}`));
    }
    if (context.runtimeInfo?.workspaceKind) {
      console.log(chalk.dim(`  Kind:        ${context.runtimeInfo.workspaceKind}`));
    }
  }
  if (detailMode === 'runtime') {
    await printRuntimeSurfaceStatus(callbacks);
  }
  console.log(chalk.dim(`  Created:     ${context.createdAt}`));
  console.log(chalk.dim(`  Last Active: ${context.lastAccessed}`));
  console.log();
}

async function printRuntimeSurfaceStatus(callbacks: CommandCallbacks | undefined): Promise<void> {
  if (!callbacks?.getRuntimeStatus) {
    console.log(chalk.dim('  SDK Runtime: unavailable (host did not provide runtime status)'));
    return;
  }

  let status: RuntimeSurfaceStatus | undefined;
  try {
    status = await callbacks.getRuntimeStatus();
  } catch (error: unknown) {
    console.log(chalk.dim(
      `  SDK Runtime: unavailable (${error instanceof Error ? error.message : String(error)})`,
    ));
    return;
  }

  if (!status) {
    console.log(chalk.dim('  SDK Runtime: unavailable'));
    return;
  }

  console.log(chalk.dim(
    `  SDK Runtime: ${chalk.cyan(status.mode)}  profile=${chalk.cyan(status.profile)}`,
  ));
  console.log(chalk.dim(`  Runtime ID:  ${status.runtimeId}`));
  if (status.health) {
    console.log(chalk.dim(`  Health:      ${status.health}`));
  }
  if (status.endpoint) {
    console.log(chalk.dim(`  Endpoint:    ${status.endpoint}`));
  }
  if (status.startedAt) {
    console.log(chalk.dim(`  Runtime Up:  ${status.startedAt}`));
  }
  const counters = [
    formatRuntimeCount('sessions', status.sessions),
    formatRuntimeCount('runs', status.runs),
    formatRuntimeCount('active', status.activeRuns),
    formatRuntimeCount('queued', status.queuedRuns),
    formatRuntimeCount('pending permissions', status.pendingPermissions),
    formatRuntimeCount('workflows', status.workflows),
  ].filter((line): line is string => line !== undefined);
  if (counters.length > 0) {
    console.log(chalk.dim(`  Runtime Ctrs:${' '} ${counters.join('  ')}`));
  }
  for (const notice of status.notices ?? []) {
    console.log(chalk.yellow(`  Notice:      ${notice}`));
  }
}

function formatRuntimeCount(label: string, value: number | undefined): string | undefined {
  return value === undefined ? undefined : `${label}=${value}`;
}

export const setupCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['setup'],
    handler: async (args, _context, callbacks) => {
      const customOnly = args.length === 1 && args[0] === '--custom';
      if (args.length > 0 && !customOnly) {
        console.log(chalk.red('\n[Usage: /setup [--custom|--help]]'));
        return;
      }

      console.log(`\n${renderSetupGuide()}\n`);
      if (callbacks.prepareSetupSandbox) {
        const sandbox = await callbacks.prepareSetupSandbox();
        const label = sandbox.status === 'ready'
          ? chalk.green('active')
          : sandbox.status === 'cancelled'
            ? chalk.yellow('cancelled')
            : chalk.yellow('not active');
        console.log(`Sandbox: [${label}]`);
        for (const line of sandbox.lines) console.log(`  ${line}`);
        console.log();
      }
      const initialized = initializeSetupConfiguration({
        validateA2A: callbacks.validateSetupA2AConfig,
      });
      for (const file of initialized.files) {
        const marker = file.status === 'created'
          ? chalk.green('created')
          : file.status === 'invalid'
            ? chalk.red('invalid')
            : file.status === 'missing'
              ? chalk.yellow('missing')
              : chalk.dim('existing');
        console.log(`  [${marker}] ${file.path}`);
        if (file.diagnostic) console.log(`      ${chalk.red(file.diagnostic)}`);
      }
      console.log();
      if (initialized.files.some((file) => file.status === 'invalid')) {
        console.log(chalk.red(
          'Setup stopped: fix the invalid active configuration above, then run /setup again.',
        ));
        return;
      }

      const interaction: ProviderSetupInteraction = {
        choose: async (message, items) => {
          const labels = items.map((item) => item.label);
          const selected = await callbacks.ui.select(message, labels);
          return items.find((item) => item.label === selected)?.value;
        },
        text: (message, defaultValue) => callbacks.ui.input(message, defaultValue),
        ...(callbacks.ui.secret ? { secret: (message: string) => callbacks.ui.secret!(message) } : {}),
        confirm: (message) => callbacks.ui.confirm(message),
      };
      const result = await runProviderSetupWizard({ interaction, customOnly });
      if (result.status === 'cancelled') {
        console.log(chalk.dim('\nProvider setup cancelled. Configuration files remain initialized.\n'));
        return;
      }

      console.log(chalk.green(
        `\nProvider setup saved: ${result.selection.provider}/${result.selection.model}`,
      ));
      console.log(chalk.dim(`Config: ${result.selection.configPath}`));
      for (const line of providerSetupRestartInstructions({
        apiKeyEnv: result.selection.apiKeyEnv,
        credentialSource: result.credentialSource,
      })) {
        console.log(`  ${line}`);
      }
      console.log();
    },
    detailedHelp: () => {
      console.log(`\n${renderSetupGuide()}\n`);
    },
  };

export const tasksCommand: Command = {
    // InkREPL intercepts /tasks to open the Task Panel overlay; classic REPL prints a hint.
    ...BUILTIN_COMMAND_METADATA['tasks'],
    handler: async () => {
      console.log(chalk.dim('\nUse /bg to manage background commands, or run in fullscreen TUI (>=120 cols) for the live task panel.'));
    },
  };

export const changelogCommand: Command = {
    // InkREPL intercepts /changelog to open the scrollable overlay; classic REPL prints it.
    ...BUILTIN_COMMAND_METADATA['changelog'],
    handler: async () => {
      const section = loadCurrentVersionChangelog(KODAX_VERSION);
      console.log(chalk.cyan(`\nKodaX v${KODAX_VERSION} — ${section.heading}\n`));
      for (const line of section.lines) {
        if (line.kind === 'subheading') console.log(chalk.bold(line.text));
        else console.log(line.text);
      }
      console.log();
    },
  };

export const statusCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['status'],
    handler: async (args, context, callbacks, currentConfig) => {
      await printStatus(context, currentConfig, args, callbacks);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/status - Show Session Status\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /status            ') + 'Display current session information');
      console.log(chalk.dim('  /status workspace  ') + 'Show deeper workspace/runtime details');
      console.log(chalk.dim('  /status runtime    ') + 'Show SDK runtime mode, identity, and queue counters');
      console.log(chalk.dim('  /info, /ctx        ') + 'Aliases for /status');
      console.log();
      console.log(chalk.bold('Displays:'));
      console.log(chalk.dim('  - Current mode (code/ask)'));
      console.log(chalk.dim('  - Session ID'));
      console.log(chalk.dim('  - Message count'));
      console.log(chalk.dim('  - Estimated token usage'));
      console.log(chalk.dim('  - Current workspace truth'));
      console.log(chalk.dim('  - Session timestamps'));
      console.log(chalk.dim('  - Repo-intelligence mode and active runtime summary'));
      console.log();
    },
  };

export const stallLogCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['stall-log'],
    handler: async (args, _context, callbacks) => {
      if (callbacks.config) return hostExecutionConfigCommand('stallLog', args, callbacks.config);
      const raw = args[0]?.toLowerCase();
      const envOn = process.env.KODAX_STALL_LOG === '1';

      if (!raw) {
        const configOn = loadConfig().stallLog === true;
        const effective = envOn ? 'on' : 'off';
        const persistedSuffix =
          configOn === envOn
            ? ''
            : ` (env=${envOn ? 'on' : 'off'}, config=${configOn ? 'on' : 'off'})`;
        console.log(
          chalk.dim(`\nStall Sidecar log: ${chalk.cyan(effective)}${persistedSuffix}`),
        );
        console.log(
          chalk.dim(
            '  When on, a one-line summary persists per L2 stall verdict:\n' +
            '  `[Stall Sidecar] isStuck={true|false} · {provider}/{model} · {ms}ms · {trace}`',
          ),
        );
        console.log(chalk.dim('Usage: /stall-log [on|off]\n'));
        return;
      }

      let nextValue: boolean;
      if (raw === 'on' || raw === 'true' || raw === '1') {
        nextValue = true;
      } else if (raw === 'off' || raw === 'false' || raw === '0') {
        nextValue = false;
      } else {
        console.log(chalk.red(`\n[Invalid value: ${args[0]}]`));
        console.log(chalk.dim('Usage: /stall-log [on|off]\n'));
        return;
      }

      // Mutate runtime env so the change takes effect on the next stall
      // verdict (no restart needed). Read by the stall sidecar factory's
      // onVerdict gate in `runner-driven.ts`.
      if (nextValue) {
        process.env.KODAX_STALL_LOG = '1';
      } else {
        delete process.env.KODAX_STALL_LOG;
      }

      const persistence = persistUserConfig({ stallLog: nextValue });
      printPersistedCommandStatus(
        `Stall Sidecar log: ${nextValue ? 'on' : 'off'}`,
        persistence,
      );
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/stall-log - Stall Sidecar Log Toggle\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /stall-log           ') + 'Show current state');
      console.log(chalk.dim('  /stall-log on        ') + 'Enable + persist to config');
      console.log(chalk.dim('  /stall-log off       ') + 'Disable + persist to config');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  The Stall Sidecar (FEATURE_178) is the L2 anti-loop LLM judge that'));
      console.log(chalk.dim('  fires when the L1 rule-based detector spots a repeat-tool pattern.'));
      console.log(chalk.dim('  Off by default (silent happy path). When on, every L2 verdict emits'));
      console.log(chalk.dim('  a one-line summary:'));
      console.log(chalk.dim('    [Stall Sidecar] isStuck=true · zhipu/glm-5.1 (inherit) · 1842ms · sidecar_ok'));
      console.log();
      console.log(chalk.bold('Equivalent env var:'));
      console.log(chalk.dim('  KODAX_STALL_LOG=1   ') + 'Same effect, env wins over config');
      console.log();
    },
  };

