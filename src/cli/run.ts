import { cliStartupProgressMessage, type CliStartupProgress } from '../cli-startup-progress.js';
import type { KodaXClientHostAuthorization } from '@kodax-ai/host/internal/client-host-authorization';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  loadCommands,
  parseCommandCall,
  processCommandCall,
} from '../cli_commands.js';
import {
  createKodaXOptions,
  parseWorkModeOption,
  parseOptionalNonNegativeInt,
  parseRepoIntelligenceModeOption,
  normalizeCliSessionFlags,
  resolveCliAgentMode,
  resolveCliEffort,
  resolveCliModelSelection,
  resolveCliProviderSelection,
  resolveCliReasoningMode,
  resolveCliToolMode,
  findSessionTitleMatches,
  type CliOutputMode,
  type CliOptions,
  validateCliModeSelection,
} from '../cli_option_helpers.js';
import {
  type KodaXOptions,
  KODAX_DEFAULT_PROVIDER,
  KodaXTerminalError,
  shutdownDefaultLspService,
  awaitNoteWork,
} from '@kodax-ai/coding';
import { connectReplHost, createReplHostBindings } from '../repl-host/connect.js';
import { runKodaX } from '@kodax-ai/host/internal/trusted-coding-entry';
import {
  cleanupRegisteredManagedChildren,
  emitKodaXDiagnostic,
  shutdownTracing,
} from '@kodax-ai/agent';
import {
  prepareRuntimeConfig, FileSessionStorage, KODAX_CONFIG_FILE, KODAX_DIR,
  ensureExampleConfigFiles, getProviderSetupCatalog, inspectProviderSetupReadiness,
} from '@kodax-ai/host/headless';
import {
  resolveInteractiveSurfacePreference, runInteractiveMode, runInkInteractiveMode, runSessionPicker,
} from '@kodax-ai/repl';
import { createIntegrationEventBridge } from '@kodax-ai/host/internal/integration-hot-reload';
import { parseA2AIntegrationDocument } from '@kodax-ai/host/internal/a2a/config';
import {
  renderMissingProviderCredentialGuide,
  shouldAutoLaunchProviderSetup,
} from '../provider-setup-cli.js';
import { loadProviderAuth } from '../cli-lazy-components.js';
import { findKodaXCommand } from './root.js';
import { showKodaXHelp } from './help.js';
import { cleanupInteractiveProcessResources } from './process-cleanup.js';
import { getReplHostStatus, readA2AServingNotice } from './host.js';
import { CliHost, runCliTaskViaClient } from './cli-host.js';
import { loadResumableSessions, readResumeTarget, rejectRemovedSessionOperation } from './sessions.js';
import { loadSandboxRuntimeModule, prepareSetupSandboxReport, prepareInteractiveSandboxStartupInChild, prepareInteractiveSandboxStartup, reportInteractiveSandboxStartup, inspectSandboxReport } from './interactive-sandbox.js';
import { executeProviderSetup } from './setup.js';

type CliRunResultEvent = {
  type: 'run.result';
  success: boolean;
  signal?: 'COMPLETE' | 'BLOCKED' | 'DECIDE';
  signalReason?: string;
  sessionId: string;
  interrupted?: boolean;
  limitReached?: boolean;
};

function writeJsonStdout(value: CliRunResultEvent): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function emitJsonRunResultIfNeeded(
  outputMode: CliOutputMode,
  result: Awaited<ReturnType<typeof runKodaX>>,
): void {
  if (outputMode !== 'json') {
    return;
  }

  writeJsonStdout({
    type: 'run.result',
    success: result.success,
    signal: result.signal,
    signalReason: result.signalReason,
    sessionId: result.sessionId,
    interrupted: result.interrupted,
    limitReached: result.limitReached,
  });
}

/** The root command after parsing: option resolution, -c/-r, /command dispatch, the REPL or a one-shot run. */
export async function runKodaXRootCommand(
  program: Command,
  version: string,
  startupProgress?: CliStartupProgress,
): Promise<void> {
  // A subcommand already ran its own action.
  if (program.args[0] !== undefined && findKodaXCommand(program, program.args[0]) !== undefined) {
    return;
  }

  const opts = program.opts();
  if (opts.help !== undefined) {
    await showKodaXHelp(program, opts.help as string | true);
    return;
  }

  const outputMode = (opts.mode as CliOutputMode | undefined) ?? 'text';
  // Hydrate login-shell and config-backed environment before first-run
  // readiness inspects credentials. Reuse this same Runtime configuration for
  // startup so the gate and the session cannot observe different environments.
  const config = prepareRuntimeConfig();
  // Session retention: opt-in best-effort background prune of session files
  // older than KODAX_SESSION_RETENTION_DAYS. DEFAULT OFF (0) — auto-deleting a
  // user's accumulated history is destructive and surprising, so it must be
  // explicitly enabled (e.g. KODAX_SESSION_RETENTION_DAYS=30). The `list()`
  // head-read path already keeps `kodax -c` + the picker fast regardless of
  // file count, so retention is a housekeeping convenience, not a perf
  // requirement. Fire-and-forget never blocks startup, but cleanup failures
  // are reported because cached message bodies must remain attached to a
  // retryable Session lifecycle operation.
  // Execution-only: informational commands must not load or mutate user state.
  {
    const sessionRetentionDays = Number(
      process.env.KODAX_SESSION_RETENTION_DAYS ??
        config.sessionRetentionDays ??
        0,
    );
    void new FileSessionStorage().cleanupOldSessions(sessionRetentionDays).catch((error: unknown) => {
      emitKodaXDiagnostic({
        source: 'cli:session-retention',
        level: 'warn',
        message: 'Session retention cleanup was incomplete and will be retried later.',
        detail: error instanceof Error ? error.message : String(error),
      });
    });
  }

  if (
    shouldAutoLaunchProviderSetup({
      outputMode,
      prompt: opts.print ? [String(opts.print)] : program.args,
      print: opts.print !== undefined,
      continue: opts.continue === true,
      resumeRequested: opts.resume !== undefined,
      sessionRequested: opts.session !== undefined,
      helpRequested: opts.help !== undefined,
      isInputTty: process.stdin.isTTY,
      isOutputTty: process.stdout.isTTY,
    })
  ) {
    const readiness = inspectProviderSetupReadiness({
      configPath: KODAX_CONFIG_FILE,
      environment: process.env,
      explicitProvider: opts.provider,
    });
    const credentialEnvironmentNames = [
      ...getProviderSetupCatalog().map((provider) => provider.apiKeyEnv),
      ...(config.customProviders ?? []).flatMap((provider) => provider.apiKeyEnv ? [provider.apiKeyEnv] : []),
    ];
    if (readiness.status === 'needs-provider') {
      startupProgress?.stop();
      await executeProviderSetup();
      return;
    }
    if (readiness.status === 'needs-host-broker') {
      const connection = config.customProviders?.find(provider => provider.name === readiness.provider);
      if (!connection?.cloud && !connection?.oauthRegistration) {
        process.stderr.write(`Provider "${readiness.provider}" requires login. Run kodax auth login ${readiness.provider} with your registered client, or install the trusted SDK credential authorizer.\n`);
        process.exitCode = 1; return;
      }
    }
    if (readiness.status === 'needs-credential' && !(await (await loadProviderAuth()).createProviderCredentialManager({ configPath: KODAX_CONFIG_FILE }).describe(readiness.provider)).stored) {
      process.stdout.write(
        `\n${renderMissingProviderCredentialGuide(
          readiness.apiKeyEnv
            ? [readiness.apiKeyEnv]
            : credentialEnvironmentNames,
        )}\n\n`,
      );
      return;
    }
    if (readiness.status === 'invalid-config') {
      process.stderr.write(
        `${chalk.yellow(
          `KodaX cannot start first-run setup because ${readiness.configPath} is invalid: ${readiness.reason}`,
        )}\n`,
      );
      process.stderr.write(
        `${chalk.dim(
          'Repair or move that file, then run `kodax setup`. No configuration was changed.',
        )}\n`,
      );
      process.exitCode = 1;
      return;
    }
  }
  if (
    typeof opts.repoIntelligence === 'string' &&
    opts.repoIntelligence.trim()
  ) {
    process.env.KODAX_REPO_INTELLIGENCE = opts.repoIntelligence.trim();
  }
  if (opts.repoIntelligenceTrace === true) {
    process.env.KODAX_REPO_INTELLIGENCE_TRACE = '1';
  }
  const reasoningMode = resolveCliReasoningMode(program, opts, config);
  const effort = resolveCliEffort(program, opts, config);
  const agentMode = resolveCliAgentMode(program, opts, config);
  const providerOverride = opts.provider ?? process.env.KODAX_PROVIDER;
  const selectedProvider = resolveCliProviderSelection(
    opts.provider,
    process.env.KODAX_PROVIDER,
    config.provider,
    KODAX_DEFAULT_PROVIDER,
  );
  const selectedModel = resolveCliModelSelection(
    providerOverride,
    opts.model,
    config.provider,
    config.model,
  );
  const sessionFlags = normalizeCliSessionFlags(opts);
  const explicitToolMode = resolveCliToolMode(program, opts);
  const options: CliOptions = {
    // Priority: CLI args > environment > config file > defaults.
    provider: selectedProvider,
    model: selectedModel,
    effort,
    thinking: reasoningMode !== 'off',
    reasoningMode,
    agentMode,
    ...(typeof opts.workMode === 'string' ? { workMode: parseWorkModeOption(opts.workMode) } : {}),
    ...(explicitToolMode !== undefined ? { toolMode: explicitToolMode } : {}),
    outputMode,
    session: sessionFlags.session,
    maxIter: parseOptionalNonNegativeInt(opts.maxIter),
    prompt: opts.print ? [opts.print] : program.args,
    continue: opts.continue ?? false,
    resume: opts.resume,
    noSession: sessionFlags.noSession,
    print: opts.print ? true : false,
  };
  // The CLI owns no extension runtime, integration hot reload or A2A
  // handle; the Host does. Every command reaches it over one v2 connection.
  let cliHost: CliHost | undefined;
  const cliCredentials = (await import('../cli-provider-credentials.js')).createCliProviderCredentialAccess(config);
  const authorizeCli: KodaXClientHostAuthorization = cliCredentials.authorizeExecution;
  let shouldHardExitAfterInteractiveCleanup = false;
  const integrationEvents = createIntegrationEventBridge((message) =>
    console.error(chalk.dim(message)),
  );

  // Interactive and print flows start the shared Host or attach to it. The
  // Host owns extensions, configured MCP and the A2A plane; the CLI never
  // builds a Runtime of its own.
  const getCliHost = async (): Promise<CliHost> => {
    cliHost ??= await connectReplHost({
      version,
      authorize: authorizeCli,
      ...(startupProgress !== undefined
        ? { onStartupProgress: (progress: Parameters<typeof cliStartupProgressMessage>[0]) => { startupProgress.update(cliStartupProgressMessage(progress)); } }
        : {}),
      onError: (error: unknown) => emitKodaXDiagnostic({
        source: 'repl:host',
        level: 'warn',
        message: 'The Host connection reported an error.',
        detail: error instanceof Error ? error.message : String(error),
      }),
    });
    return cliHost;
  };

  try {
    if (rejectRemovedSessionOperation(options.session)) return;

    let userPrompt = options.prompt.join(' ');

    validateCliModeSelection(options, {
      resumeWithoutId: opts.resume === true,
    });

    let validatedResumeId: string | undefined;
    if (opts.resume === true) {
      const sessions = await loadResumableSessions(await getCliHost());
      if (sessions.length === 0) {
        console.log(
          chalk.yellow(
            'No resumable sessions found. Starting a new session...',
          ),
        );
        options.resume = undefined;
      } else {
        const selected = await runSessionPicker(sessions);
        if (!selected) {
          console.log(chalk.dim('Session resume cancelled.'));
          return;
        }
        options.resume = selected.id;
      }
    } else if (typeof opts.resume === 'string') {
      startupProgress?.update('Loading session');
      const host = await getCliHost();
      startupProgress?.update('Loading session');
      const target = await readResumeTarget(host, opts.resume);
      if (target?.archived === true) throw new Error('Session is archived; unarchive it before resuming.');
      validatedResumeId = target?.id;
      if (target === undefined) {
        const titleMatches = findSessionTitleMatches(
          await loadResumableSessions(host),
          opts.resume,
        );
        if (titleMatches.length === 1) {
          options.resume = titleMatches[0]!.id;
        } else if (titleMatches.length > 1) {
          if (options.outputMode === 'json') {
            throw new Error(
              `Multiple sessions have the title "${opts.resume}". Use an exact session ID with --mode json.`,
            );
          }
          console.log(
            chalk.yellow(
              `Multiple sessions have the title "${opts.resume}". Choose the intended session:`,
            ),
          );
          const selected = await runSessionPicker(titleMatches);
          if (!selected) {
            console.log(chalk.dim('Session resume cancelled.'));
            return;
          }
          options.resume = selected.id;
        }
      }
    }

    if (options.resume && options.resume !== validatedResumeId) {
      const target = await readResumeTarget(await getCliHost(), options.resume);
      if (target === undefined) throw new Error(`Session not found: ${options.resume}`);
      if (target.archived === true) throw new Error('Session is archived; unarchive it before resuming.');
    }

    // Command dispatch for /command-style invocations.
    if (userPrompt.startsWith('/')) {
      const parsed = parseCommandCall(userPrompt);
      if (parsed) {
        const [commandName, args] = parsed;
        const commands = await loadCommands();
        if (commands.has(commandName)) {
          const kodaXOptions = createKodaXOptions(options, false);
          const commandPrompt = await processCommandCall(
            commandName,
            args,
            commands,
            async (prompt: string) =>
              runCliTaskViaClient(
                await getCliHost(),
                {
                  ...kodaXOptions,
                  context: {
                    ...kodaXOptions.context,
                    taskSurface: 'cli',
                  },
                },
                prompt,
              ),
          );
          if (commandPrompt) {
            const result = await runCliTaskViaClient(
              await getCliHost(),
              {
                ...kodaXOptions,
                context: {
                  ...kodaXOptions.context,
                  taskSurface: 'cli',
                },
              },
              commandPrompt,
            );
            emitJsonRunResultIfNeeded(options.outputMode, result);
            return;
          }
        }
      }
    }
    // No prompt and not in print mode: enter interactive mode
    if (!userPrompt && !options.print) {
      const kodaXOptions = createKodaXOptions(options, false);
      const interactiveSurface = resolveInteractiveSurfacePreference();
      const useClassicInteractiveMode = interactiveSurface === 'classic';
      // Pass FileSessionStorage for persisted sessions.
      try {
        const sandboxRuntime = process.platform === 'win32'
          && process.stdin.isTTY === true
          && process.stdout.isTTY === true
          ? await loadSandboxRuntimeModule()
          : undefined;
        reportInteractiveSandboxStartup(await prepareInteractiveSandboxStartup({
          platform: process.platform,
          stdinIsTTY: process.stdin.isTTY === true,
          stdoutIsTTY: process.stdout.isTTY === true,
        }, prepareInteractiveSandboxStartupInChild, () => (
          sandboxRuntime?.isWindowsSandboxV2SetupCurrent() ?? true
        ), startupProgress));
        if (useClassicInteractiveMode) {
          console.error(
            chalk.dim(
              '\n[Terminal compatibility] Using classic REPL because this terminal host cannot safely run the fullscreen TUI.',
            ),
          );
          console.error(
            chalk.dim(
              'Set KODAX_FORCE_INK=1 or KODAX_TUI_RENDERER=owned to override, or KODAX_FORCE_CLASSIC_REPL=1 to keep this mode everywhere.\n',
            ),
          );
        }

        // The REPL runs on the Host over the connection the -r lookup above may already have opened.
        const { client: hostClient, leases } = await getCliHost();
        // A2A serving never blocks Host startup, so a failure is shown here instead.
        const a2aServingNotice = await readA2AServingNotice(hostClient);

        const initialClientSettings = {
          ...(program.getOptionValueSource('provider') === 'cli' ? { provider: options.provider, model: options.model ?? null } : {}),
          ...(program.getOptionValueSource('model') === 'cli' ? { model: options.model ?? null } : {}),
          ...(program.getOptionValueSource('effort') === 'cli' ? { effort: options.effort ?? null } : {}),
          ...(program.getOptionValueSource('reasoning') === 'cli' || program.getOptionValueSource('thinking') === 'cli'
            ? { reasoningMode: options.reasoningMode, thinking: options.thinking } : {}),
          agentMode: 'ama' as const,
          // `--work-mode script` named the coding surface with its script tool mode, and the
          // entry layer already split the two. `coding` and `agent` name only a surface, so they
          // leave the Session's own tool mode alone instead of silently overwriting it.
          ...(options.workMode !== undefined ? { workMode: kodaXOptions.workMode } : {}),
          ...(kodaXOptions.toolMode !== undefined ? { toolMode: kodaXOptions.toolMode } : {}),
          ...(program.getOptionValueSource('maxIter') === 'cli' ? { maxIter: options.maxIter } : {}),
          ...(program.getOptionValueSource('repoIntelligence') === 'cli'
            ? { repoIntelligenceMode: parseRepoIntelligenceModeOption(opts.repoIntelligence) } : {}),
          ...(program.getOptionValueSource('repoIntelligenceTrace') === 'cli' ? { repoIntelligenceTrace: opts.repoIntelligenceTrace === true } : {}),
        };
        // -c and autoResume are resolved by the REPL from the Host's Session
        // list. The Host owns the Sessions, so no local storage is passed.
        const interactiveOptions = {
          onBeforeRender: () => {
            startupProgress?.stop();
            if (a2aServingNotice !== undefined) {
              process.stderr.write(`\n${chalk.yellow('A2A serving notice:')} ${a2aServingNotice}\n\n`);
            }
          },
          initialClientSettings,
          provider: kodaXOptions.provider,
          model: kodaXOptions.model,
          effort: kodaXOptions.effort,
          thinking: kodaXOptions.thinking,
          reasoningMode: kodaXOptions.reasoningMode,
          agentMode: kodaXOptions.agentMode,
          workMode: kodaXOptions.workMode,
          toolMode: kodaXOptions.toolMode,
          maxIter: kodaXOptions.maxIter,
          sandbox: kodaXOptions.sandbox,
          extensionRuntime: kodaXOptions.extensionRuntime,
          session: kodaXOptions.session,
          getRuntimeStatus: () => getReplHostStatus(hostClient, KODAX_DIR),
          validateSetupA2AConfig: parseA2AIntegrationDocument,
          prepareSetupSandbox: prepareSetupSandboxReport,
          inspectSandbox: inspectSandboxReport,
          ...createReplHostBindings(hostClient, leases),
          subscribeTransientNotices: integrationEvents.subscribe,
          hardExitOnClose: false,
        };

        // F1 — first launch with no config.json: drop a commented config.example.jsonc
        // reference next to it and point the user at it (one time only).
        const exampleConfigPaths = ensureExampleConfigFiles();
        if (exampleConfigPaths.length > 0) {
          console.error(
            chalk.dim(
              `\n[Configuration] Wrote missing annotated examples:\n` +
                `${exampleConfigPaths.map((file) => `  ${file}`).join('\n')}\n` +
                `Core settings belong in config.json; integrations belong in integrations/*.json.\n`,
            ),
          );
        }

        startupProgress?.update('Preparing workspace');
        if (useClassicInteractiveMode) {
          await runInteractiveMode(interactiveOptions);
        } else {
          await runInkInteractiveMode(interactiveOptions);
        }
        shouldHardExitAfterInteractiveCleanup = true;
      } catch (error) {
        if (error instanceof KodaXTerminalError) {
          console.error(chalk.red(`\n[Error] ${error.message}`));
          console.error(
            chalk.dim(
              '\nYour terminal environment does not support interactive mode.',
            ),
          );
          console.error(chalk.dim('\nPlease use CLI mode instead:'));
          for (const suggestion of error.suggestions) {
            console.error(chalk.cyan(`  ${suggestion}`));
          }
          console.error();
          process.exitCode = 1;
        } else {
          throw error;
        }
      }
      return;
    }

    // No prompt + --print: show help and exit.
    if (!userPrompt && options.print) {
      program.outputHelp();
      return;
    }

    // Run a single managed task through the selected Runtime and exit.
    const kodaXOptions = createKodaXOptions(options, options.print ?? false);
    const cliOptions: KodaXOptions = {
      ...kodaXOptions,
      context: {
        ...kodaXOptions.context,
        taskSurface: 'cli',
      },
    };
    const result = await runCliTaskViaClient(await getCliHost(), cliOptions, userPrompt);
    emitJsonRunResultIfNeeded(options.outputMode, result);
  } finally {
    let credentialCloseError: unknown;
    const closeCredentials = async () => {
      try { await cliCredentials.close(); }
      catch (error) { credentialCloseError = error; }
    };
    if (shouldHardExitAfterInteractiveCleanup) {
      const host = cliHost;
      cliHost = undefined;
      await closeCredentials();
      await cleanupInteractiveProcessResources({
        closeRuntime: async () => { host?.client.close(); },
      });
    } else {
      // Non-interactive callers own their process and receive cleanup errors.
      await awaitNoteWork(15_000);
      await closeCredentials();
      cliHost?.client.close();
      cliHost = undefined;
      await shutdownDefaultLspService();
      await cleanupRegisteredManagedChildren({ scope: 'current-owner', includeCurrentOwner: true });
      await shutdownTracing();
    }
    if (credentialCloseError !== undefined) throw credentialCloseError;
    if (
      shouldHardExitAfterInteractiveCleanup &&
      process.env.VITEST !== 'true'
    ) {
      process.exit(process.exitCode ?? 0);
    }
  }
}
