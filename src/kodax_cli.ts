#!/usr/bin/env node
import type { KodaXProductClient } from '@kodax-ai/coding/client-contract';
import { cliStartupProgressMessage, createCliStartupProgress, isInteractiveCliStartup, type CliStartupProgress } from './cli-startup-progress.js';
import { createHostOwnedExtensionRuntime } from "./host-integrations.js";
import { reportDaemonStartupPhase } from './runtime-daemon/startup-progress.js';
import {
  exitCodeForOneShotResult,
} from './one-shot-exit-code.js';
import { toKodaXProductClient } from './client-runtime-adapter.js';
import type { KodaXClientHostAuthorization } from './client-host-authorization.js';
import { ensureRecoveringKodaXRuntime } from './recovering-runtime-client.js';

declare const KODAX_CLI_LAZY_COMPONENTS: boolean | undefined;
function loadCliComponent<T>(file: string, source: () => Promise<T>): Promise<T> {
  // Node distributions defer optional commands; Bun binaries embed the literal source imports.
  if (typeof KODAX_CLI_LAZY_COMPONENTS !== 'undefined' && KODAX_CLI_LAZY_COMPONENTS && !('Bun' in globalThis)) {
    return import(new URL(file, import.meta.url).href) as Promise<T>;
  }
  return source();
}
const loadProviderAuth = () => loadCliComponent('./provider-auth-cli.js', () => import('./provider-auth-cli.js'));

// ── Runtime environment defaults ──
// NODE_ENV must be set BEFORE any ESM static import is evaluated, otherwise
// React loads its development reconciler (~100 MB/turn profiling leak).
// This is handled by the CJS shim/preload upstream of this file:
//   - bin entry:        scripts/kodax-bin.cjs requires production-env.cjs
//                       then imports the lightweight bootstrap (ESM)
//   - npm run dev/start: --require ./scripts/production-env.cjs flag
// The bootstrap dynamically imports this full module after optional resume
// selection, so production mode is still fixed before React is evaluated.
// The inline fallback below only covers `node dist/kodax_cli.js` invoked
// directly; in that path we cannot guarantee React is still in production
// mode, but setting NODE_ENV here keeps downstream NODE_ENV checks sane.
const nodeEnvKey = ['NODE', 'ENV'].join('_') as 'NODE_ENV';
if (!process.env[nodeEnvKey]) {
  process.env[nodeEnvKey] =
    process.env.KODAX_DEV === '1' ? 'development' : 'production';
}

// Propagate a sensible V8 heap limit to child processes (sub-agents, forks).
// The main process heap limit is set via --max-old-space-size in the
// package.json scripts or shell wrapper. NODE_OPTIONS set here at runtime
// only affects children. Default 4 GB; override via KODAX_HEAP_LIMIT.
if (
  !process.execArgv.some((a) => a.includes('max-old-space-size')) &&
  !process.env.NODE_OPTIONS?.includes('max-old-space-size')
) {
  const limit = process.env.KODAX_HEAP_LIMIT ?? '4096';
  process.env.NODE_OPTIONS =
    `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=${limit}`.trim();
}

/**
 * KodaX CLI — Command-line entry point.
 * UI module: Ink-based interactive REPL with managed task lifecycle.
 */
import { Command, Option } from 'commander';
import chalk from 'chalk';
import { execFile } from 'node:child_process';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'node:os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import {
  createKodaXHostRuntime,
  ensureKodaXRuntime,
  type KodaXRuntime,
  type RuntimeIntegrationDomainStatus,
} from './sdk-runtime.js';
import {
  isRuntimeDaemonPidAlive,
  observeRuntimeDaemonHealth,
  runtimeDaemonEndpointFromState,
} from './runtime-daemon/lifecycle.js';
import {
  appendRuntimeDaemonLog,
  classifyRuntimeDaemonHealth,
  readRuntimeDaemonShutdownOutcome,
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonToken,
  removeRuntimeDaemonOwnershipIfUnchanged,
  isSameRuntimeDaemonPath,
  resolveRuntimeDaemonPaths,
  resolveRuntimeDaemonPathsFromConfigHome,
  resolveRuntimeHostSlot,
  RUNTIME_HOST_SLOT,
  readRuntimeDaemonLogLines,
  writeRuntimeDaemonShutdownOutcome,
  type RuntimeDaemonHealth,
  type RuntimeDaemonPaths,
  type RuntimeDaemonState,
} from './runtime-daemon/state.js';
import { createRuntimeDaemonSocketClientTransport } from './runtime-daemon/transport.js';
import { acquireRuntimeDaemonLease } from './runtime-daemon/manager.js';
import { captureRuntimeDaemonStartupHandoff } from './runtime-daemon/startup-handoff.js';
import {
  consumeRuntimeDaemonOwnerBootstrap,
  detachRuntimeDaemonBootstrapOutput,
  RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
  daemonServeExecArgv,
} from './runtime-daemon/process.js';
import {
  getDefaultCommandDir,
  KODAX_COMMANDS_DIR,
  loadCommands,
  parseCommandCall,
  processCommandCall,
  type KodaXCommand,
  type KodaXCommandContext,
} from './cli_commands.js';
import {
  ACP_PERMISSION_MODES,
  createKodaXOptions,
  parseAgentModeOption,
  parseWorkModeOption,
  parseEffortOption,
  parseOptionalNonNegativeInt,
  parseOutputModeOption,
  parsePermissionModeOption,
  parseReasoningModeOption,
  parseRepoIntelligenceModeOption,
  mergeCommandOptionsWithGlobals,
  normalizeCliSessionFlags,
  resolveCliAgentMode,
  resolveCliEffort,
  resolveCliModelSelection,
  resolveCliProviderSelection,
  resolveCliReasoningMode,
  findSessionTitleMatches,
  type CliOutputMode,
  type CliOptions,
  validateCliModeSelection,
  removedHostProfileOption,
  ignoredKodaXHomeWarning,
} from './cli_option_helpers.js';
import {
  consumeInternalSkillDispatchFlag,
  runSkillCreatorTool,
} from './skill_cli.js';
import {
  dispatchSkillCreatorTool,
  isSkillCreatorDispatchAction,
} from '@kodax-ai/agent/capabilities/skills';
import {
  archiveAcpPollutionCandidates,
  findAcpPollutionCandidates,
} from './acp_session_cleanup.js';

// Read the CLI version from the binary build define first, then package.json.
const packageJsonPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../package.json',
);
const version =
  process.env.KODAX_VERSION ??
  (fsSync.existsSync(packageJsonPath)
    ? JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf-8')).version
    : '0.0.0');

import {
  KodaXEvents,
  type KodaXInputArtifact,
  type KodaXResult,
  type KodaXOptions,
  KodaXReasoningMode,
  createExtensionRuntime,
  dedupeExtensionPathsByEntrypoint,
  discoverDefaultExtensions,
  excludeExtensionPathsByEntrypoint,
  registerConfiguredMcpCapabilityProvider,
  buildMcpReverseCapabilities,
  KODAX_DEFAULT_PROVIDER,
  checkPromiseSignal,
  getProvider,
  getAvailableProviderNames,
  KODAX_TOOLS,
  KodaXTerminalError,
  bootstrapTracing,
  estimateTokens,
  shutdownDefaultLspService,
  generateSessionId,
  awaitLatestCodingMemoryReviewDrain,
  deriveCodingMemoryIdentity,
  drainCodingMemoryReviewInbox,
  installProductionLearningReviewer,
  resolveProvider,
} from '@kodax-ai/coding';
import { createCliClientPlane, createCliSessionCommands, createCliWorkflowControl } from './cli-client-plane.js';
import { KodaXClient, runKodaX, runManagedTask } from './trusted-coding-entry.js';
import {
  cleanupRegisteredManagedChildren,
  createMemoryControlPlane,
  emitKodaXDiagnostic,
  tryAcquireStorageFileLock,
  isCurrentProcessWindowsJobContained,
  killPidTree,
  readProcessStartIdentity,
  shutdownTracing,
  applyProcessHardening,
  installWindowsProcessHelper,
  prepareInternalNodeLaunch,
} from '@kodax-ai/agent';
import { resolveWindowsSandboxV2Executable } from './windows-sandbox-v2.js';
import {
  getGitRoot,
  loadConfig,
  prepareRuntimeConfig,
  readExtensionsIntegration,
  readMcpIntegration,
  FileSessionStorage,
  dedupeSessions,
  KODAX_CONFIG_FILE,
  KODAX_DIR,
  ensureExampleConfigFiles,
  resolveInteractiveSurfacePreference,
  mintInkInputId,
  runInteractiveMode,
  runInkInteractiveMode,
  runSessionPicker,
  getProviderSetupCatalog,
  inspectProviderSetupReadiness,
  providerSetupRestartInstructions,
  runProviderSetupWizard,
  initializeSetupConfiguration,
  renderSetupGuide,
  IntegrationConfigController,
  type ReplRuntimeAutoModeControl,
  type ReplRuntimeAutoModeSettings,
  type CanonicalPermissionMode,
  type SessionPickerItem,
  type SessionDedupeReport,
  formatSessionTimestamp,
} from '@kodax-ai/repl';
import type { AcpPermissionMode } from './acp_server.js';
import { configureLazyIntegrationCommands, prepareLazyIntegrationCommand } from './integration-cli-lazy.js';
import { configureKodaXExecPolicyCommand } from './exec-policy-cli.js';
import {
  createIntegrationEventBridge,
  startIntegrationHotReload,
  type IntegrationHotReloadHandle,
} from './integration-hot-reload.js';
import {
  createConfiguredA2ARuntimeIntegration,
  type ConfiguredA2ARuntimeHandle,
} from './a2a/runtime-config.js';
import {
  classifyA2AServerChange,
  type A2AIntegrationDocument,
  parseA2AIntegrationDocument,
  readA2AIntegration,
} from './a2a/config.js';
import {
  createA2AServerHotOptions,
  createA2AServerOptionsFromConfig,
} from './a2a/product.js';
import type { prepareKodaXA2AServer } from './a2a/server.js';
import {
  describeA2AServingFailure,
  settleWithin,
  superviseA2AServing,
  type A2AServingAttemptResult,
  type A2AServingSupervisor,
} from './a2a/serving-supervisor.js';
import { createReplLearningBinding } from './repl-learning-binding.js';
import {
  renderMissingProviderCredentialGuide,
  shouldAutoLaunchProviderSetup,
} from './provider-setup-cli.js';
export {
  ACP_PERMISSION_MODES,
  getDefaultCommandDir,
  KODAX_COMMANDS_DIR,
  loadCommands,
  parseCommandCall,
  parseAgentModeOption,
  parsePermissionModeOption,
  parseReasoningModeOption,
  parseRepoIntelligenceModeOption,
  processCommandCall,
  resolveCliAgentMode,
};

type SandboxRuntimeModule = typeof import('./sandbox-runtime.js');
let sandboxRuntimeModulePromise: Promise<SandboxRuntimeModule> | undefined;

function loadSandboxRuntimeModule(): Promise<SandboxRuntimeModule> {
  sandboxRuntimeModulePromise ??= import('./sandbox-runtime.js');
  return sandboxRuntimeModulePromise;
}
export type { KodaXCommand, KodaXCommandContext };

function hasConfiguredMcpServers(config: {
  mcpServers?: Record<string, { connect?: string }>;
}): boolean {
  return Object.values(config.mcpServers ?? {}).some(
    (server) => (server.connect ?? 'lazy') !== 'disabled',
  );
}

function resolveDefaultRuntimeDaemonHomeDir(): string {
  return os.homedir();
}

function resolveCliRuntimeDaemonLocation(
  homeDir: string | undefined,
  configHome?: string,
): { readonly homeDir: string; readonly configHome: string } {
  const resolvedHome = path.resolve(
    homeDir ?? resolveDefaultRuntimeDaemonHomeDir(),
  );
  return {
    homeDir: resolvedHome,
    configHome: path.resolve(
      configHome ??
        (homeDir === undefined ? KODAX_DIR : path.join(resolvedHome, '.kodax')),
    ),
  };
}

async function discoverCliDefaultExtensions(): Promise<string[]> {
  try {
    return await discoverDefaultExtensions();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      chalk.yellow(
        '[extensions] Failed to discover default extensions: ' + message,
      ),
    );
    return [];
  }
}

function printSessionDedupeReport(
  report: SessionDedupeReport,
  applied: boolean,
): void {
  const action = applied ? 'Applied' : 'Dry run';
  console.log(chalk.cyan(`\nSession dedupe ${action}\n`));
  console.log(`Scanned: ${report.scanned}`);
  console.log(`Runner candidates: ${report.runnerCandidates}`);
  console.log(`Matched: ${report.matches.length}`);
  console.log(`Moved: ${report.moved.length}`);
  if (report.archiveDir) {
    console.log(`Archive: ${report.archiveDir}`);
  }

  if (report.matches.length > 0) {
    console.log(chalk.bold('\nMatches:'));
    for (const match of report.matches) {
      const marker = report.moved.some(
        (move) => move.runnerId === match.runnerId,
      )
        ? 'moved'
        : 'candidate';
      console.log(
        `  ${match.runnerId} -> ${match.canonicalId} (${marker}, score=${match.score})`,
      );
    }
  }

  if (report.skipped.length > 0) {
    const reasonCounts = new Map<string, number>();
    for (const skipped of report.skipped) {
      reasonCounts.set(
        skipped.reason,
        (reasonCounts.get(skipped.reason) ?? 0) + 1,
      );
    }
    console.log(chalk.bold('\nSkipped:'));
    for (const [reason, count] of reasonCounts.entries()) {
      console.log(`  ${reason}: ${count}`);
    }
  }

  if (!applied) {
    console.log(
      chalk.dim(
        '\nRun `kodax sessions dedupe --apply` to move uniquely matched runner ghosts.',
      ),
    );
  }
}

interface DaemonStartResult {
  readonly started: boolean;
  readonly reason?: 'already_running';
  readonly pid?: number | null;
  readonly health?: RuntimeDaemonHealth;
  readonly error?: string;
  readonly state: RuntimeDaemonState | null;
}

interface DaemonStopResult {
  readonly stopped: boolean;
  readonly reason?:
    | RuntimeDaemonHealth
    | 'unverified_owner'
    | 'cleanup_failed'
    | 'cleanup_unverified'
    | 'replacement_running';
  readonly forced?: boolean;
  /** A distinct live owner was observed after the requested daemon exited. */
  readonly replacementRunning?: boolean;
  readonly health?: RuntimeDaemonHealth;
  readonly error?: string;
  readonly state: RuntimeDaemonState | null;
}

interface DaemonRestartResult {
  readonly restarted: boolean;
  readonly stop: DaemonStopResult;
  readonly start: DaemonStartResult;
}

interface DaemonLogsResult {
  readonly profile: string;
  readonly logFile: string;
  readonly exists: boolean;
  readonly lines: readonly string[];
}

interface DaemonRuntimeStatusSummary {
  readonly sessions: number;
  readonly runs: number;
  readonly activeRuns: number;
  readonly queuedRuns: number;
  readonly pendingPermissions: number;
  readonly workflows: number;
}

type DaemonRuntimeStatusProbe =
  | { readonly ok: true; readonly summary: DaemonRuntimeStatusSummary }
  | { readonly ok: false; readonly error: string };

interface CliRuntimeSurfaceStatus {
  readonly mode: 'embedded' | 'daemon';
  readonly runtimeId: string;
  readonly profile: string;
  readonly startedAt?: string;
  readonly endpoint?: string;
  readonly health?: string;
  readonly sessions?: number;
  readonly runs?: number;
  readonly activeRuns?: number;
  readonly queuedRuns?: number;
  readonly pendingPermissions?: number;
  readonly workflows?: number;
  readonly notices?: readonly string[];
}

/** The Host's A2A serving failure, if any; advisory, so an unavailable answer is only logged. */
async function readA2AServingNotice(runtime: KodaXRuntime): Promise<string | undefined> {
  if (!runtime.daemon) return undefined;
  try {
    const health = await runtime.daemon.integrations();
    return health.domains.find((domain) => domain.domain === 'a2a' && domain.diagnostic?.code === 'activation-failed')
      ?.diagnostic?.message;
  } catch (error: unknown) {
    emitKodaXDiagnostic({
      source: 'cli.integrations',
      level: 'debug',
      message: 'A2A serving health was unavailable.',
      detail: error,
    });
    return undefined;
  }
}

async function printDaemonStatus(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly json: boolean;
}): Promise<void> {
  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    input.configHome,
    input.profile,
  );
  const observation = await observeRuntimeDaemonHealth(paths);
  const health = classifyRuntimeDaemonHealth(observation);
  const runtimeStatus = await readDaemonRuntimeStatusSummary(
    paths,
    observation.state,
    health,
  );
  const snapshot = {
    profile: paths.profile,
    health,
    state: observation.state ?? null,
    pidAlive: observation.pidAlive,
    endpointReachable: observation.endpointReachable,
    identityMatches: observation.identityMatches,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    ...(runtimeStatus !== null ? { runtime: runtimeStatus } : {}),
  };
  if (input.json) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  console.log(chalk.cyan('\nKodaX Runtime Daemon\n'));
  console.log(`Profile: ${snapshot.profile}`);
  console.log(`Health: ${formatDaemonHealth(health)}`);
  console.log(`State: ${snapshot.state ? snapshot.state.status : 'missing'}`);
  if (snapshot.state) {
    console.log(`Runtime: ${snapshot.state.runtimeId}`);
    console.log(
      `PID: ${snapshot.state.pid} (${snapshot.pidAlive ? 'alive' : 'not alive'})`,
    );
    console.log(
      `Endpoint: ${snapshot.state.endpoint} (${snapshot.endpointReachable ? 'reachable' : 'unreachable'})`,
    );
  }
  if (runtimeStatus?.ok === true) {
    console.log(`Sessions: ${runtimeStatus.summary.sessions}`);
    console.log(
      `Runs: ${runtimeStatus.summary.runs} (${runtimeStatus.summary.activeRuns} active, ${runtimeStatus.summary.queuedRuns} queued)`,
    );
    console.log(
      `Pending permissions: ${runtimeStatus.summary.pendingPermissions}`,
    );
    console.log(`Workflows: ${runtimeStatus.summary.workflows}`);
  } else if (runtimeStatus?.ok === false) {
    console.log(
      chalk.yellow(`Runtime status: unavailable (${runtimeStatus.error})`),
    );
  }
  console.log(chalk.dim(`State file: ${snapshot.stateFile}`));
}

async function readDaemonRuntimeStatusSummary(
  paths: ReturnType<typeof resolveRuntimeDaemonPaths>,
  state: RuntimeDaemonState | undefined,
  health: RuntimeDaemonHealth,
): Promise<DaemonRuntimeStatusProbe | null> {
  if (health !== 'healthy' || state === undefined) return null;
  const transport = await createRuntimeDaemonSocketClientTransport(
    runtimeDaemonEndpointFromState(state),
    { connectTimeoutMs: 1_000 },
  );
  try {
    const token = readRuntimeDaemonToken(paths);
    await transport.request('initialize', {
      profile: paths.profile,
      connectionPurpose: 'probe',
      ...(token !== undefined ? { token } : {}),
      clientInfo: { name: 'kodax-cli', title: 'KodaX CLI', clientType: 'cli' },
      capabilities: { configAdmin: true },
    });
    return {
      ok: true,
      summary: summarizeDaemonRuntimeStatus(
        await transport.request('daemon.status'),
      ),
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: normalizeCliError(error).message,
    };
  } finally {
    await transport.close?.();
  }
}

function summarizeDaemonRuntimeStatus(
  value: unknown,
): DaemonRuntimeStatusSummary {
  const record = isRecord(value) ? value : {};
  const runs = Array.isArray(record.runs) ? record.runs : [];
  return {
    sessions: arrayLength(record.sessions),
    runs: runs.length,
    activeRuns: runs.filter(isActiveDaemonRunStatus).length,
    queuedRuns: runs.filter(isQueuedDaemonRunStatus).length,
    pendingPermissions: arrayLength(record.pendingPermissions),
    workflows: arrayLength(record.workflows),
  };
}

async function getInteractiveRuntimeStatus(input: {
  readonly runtime: KodaXRuntime;
  readonly configHome: string;
}): Promise<CliRuntimeSurfaceStatus> {
  const snapshot = await input.runtime.status.snapshot();
  let endpoint: string | undefined;
  let health: string | undefined;
  if (input.runtime.identity.mode === 'daemon') {
    const paths = resolveRuntimeDaemonPathsFromConfigHome(
      input.configHome,
      input.runtime.identity.profile,
    );
    const observation = await observeRuntimeDaemonHealth(paths);
    health = classifyRuntimeDaemonHealth(observation);
    endpoint = observation.state?.endpoint;
  }
  const runs = snapshot.runs as readonly unknown[];
  const a2aNotice = await readA2AServingNotice(input.runtime);
  return {
    mode: input.runtime.identity.mode,
    runtimeId: input.runtime.identity.runtimeId,
    profile: input.runtime.identity.profile,
    startedAt: input.runtime.identity.startedAt,
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(health !== undefined ? { health } : {}),
    sessions: snapshot.sessions.length,
    runs: snapshot.runs.length,
    activeRuns: runs.filter(isActiveDaemonRunStatus).length,
    queuedRuns: runs.filter(isQueuedDaemonRunStatus).length,
    pendingPermissions: snapshot.pendingPermissions.length,
    workflows: snapshot.workflows.length,
    ...(a2aNotice !== undefined ? { notices: [a2aNotice] } : {}),
  };
}

export function createReplRuntimeAutoModeControl(
  client: KodaXProductClient,
): ReplRuntimeAutoModeControl {
  const pendingSettingsUpdates = new Map<string, Promise<unknown>>();
  const enqueueSettingsUpdate = <T>(
    sessionId: string,
    update: () => Promise<T>,
  ): Promise<T> => {
    const previous = pendingSettingsUpdates.get(sessionId) ?? Promise.resolve();
    const next = previous.then(update, update);
    let tracked: Promise<T>;
    tracked = next.finally(() => {
      if (pendingSettingsUpdates.get(sessionId) === tracked) {
        pendingSettingsUpdates.delete(sessionId);
      }
    });
    pendingSettingsUpdates.set(sessionId, tracked);
    return tracked;
  };
  const readStats = async (sessionId: string) => {
    try {
      return await client.sessions.getAutoModeStats(sessionId);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: 'cli:runtime-auto-mode',
        level: 'warn',
        message: 'Runtime auto-mode status is temporarily unavailable.',
        detail: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };
  return {
    getStats(sessionId) {
      return readStats(sessionId);
    },
    async syncSettings(sessionId, permissionMode, settings) {
      return enqueueSettingsUpdate(sessionId, async () => {
        try {
          await client.sessions.read(sessionId);
        } catch (error: unknown) {
          if (
            error instanceof Error &&
            error.message.startsWith('Session not found:')
          ) {
            return undefined;
          }
          throw error;
        }
        await client.sessions.updateSettings(sessionId, {
          permissionMode,
          autoModeClassifierModel: settings.classifierModel ?? null,
        });
        return readStats(sessionId);
      });
    },
  };
}

/**
 * FEATURE_298 T35 — shared one-shot process ownership: SIGINT requests a
 * durable Host stop (a second SIGINT forces the conventional 130 exit) and
 * the settled result maps to the process exit code.
 */
async function runOneShotOwnedProcess(
  execute: (abortSignal: AbortSignal) => Promise<KodaXResult>,
): Promise<KodaXResult> {
  const controller = new AbortController();
  const onSigint = (): void => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  };
  process.on('SIGINT', onSigint);
  try {
    const result = await execute(controller.signal);
    process.exitCode = exitCodeForOneShotResult(result);
    return result;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

/**
 * FEATURE_298 T35 — one-shot runs, including raw Skill invocations,
 * travel the product client face: the Host owns session lifecycle, input
 * acceptance, and settlement; CLI flags become session settings.
 */
async function runCliTaskViaClient(
  runtime: KodaXRuntime,
  options: KodaXOptions,
  prompt: string,
  authorizeExecution?: KodaXClientHostAuthorization,
): Promise<KodaXResult> {
  const { runOneShotClientTask } = await loadCliComponent('./one-shot-task.js', () => import('./one-shot-task.js'));
  return runOneShotOwnedProcess((abortSignal) => runOneShotClientTask({
    client: toKodaXProductClient(runtime, authorizeExecution),
    runtime,
    options,
    prompt,
    abortSignal,
  }));
}

function isActiveDaemonRunStatus(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value.phase === 'running' ||
    value.phase === 'waiting_permission' ||
    value.phase === 'waiting_user_input'
  );
}

function isQueuedDaemonRunStatus(value: unknown): boolean {
  return isRecord(value) && value.phase === 'queued';
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

async function startDaemonCommand(input: {
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs: number;
  readonly json: boolean;
}): Promise<void> {
  const result = await getDaemonStartResult(input);
  if (input.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  // The serving Host can belong to another profile that owns Session storage (Issue 406).
  const profile = result.state?.profile ?? RUNTIME_HOST_SLOT;
  if (result.reason === 'already_running') {
    console.log(
      chalk.green(
        `KodaX runtime daemon already running for profile "${profile}".`,
      ),
    );
    return;
  }
  if (result.health !== 'healthy') {
    throw new Error(
      result.error ??
        `KodaX runtime daemon did not become healthy within ${input.timeoutMs}ms.`,
    );
  }
  console.log(
    chalk.green(`KodaX runtime daemon started for profile "${profile}".`),
  );
  if (result.state) {
    console.log(chalk.dim(`PID: ${result.state.pid}`));
    console.log(chalk.dim(`Endpoint: ${result.state.endpoint}`));
  }
}

async function getDaemonStartResult(input: {
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs: number;
}): Promise<DaemonStartResult> {
  // Startup follows a live Session storage owner of another profile; snapshot that Host (Issue 406).
  const beforePaths = resolveRuntimeDaemonPathsFromConfigHome(input.configHome, daemonHostSlot(input.configHome));
  const before = await observeRuntimeDaemonHealth(beforePaths);
  // Initial integration reconciliation holds the owner fence before publishing
  // daemon.json. A later authenticated attach to that exact owner is reuse.
  const beforeOwner = before.state === undefined
    ? readRuntimeDaemonLockOwner(beforePaths.lockFile)
    : undefined;
  const cancellation = createDaemonStartupCancellation();
  try {
    const runtime = await ensureKodaXRuntime({
      // Omitted Home retains the existing KODAX_HOME override for the default location.
      homeDir: isSameRuntimeDaemonPath(input.configHome, path.join(input.homeDir, '.kodax')) ? input.homeDir : undefined,
      defaultProvider: input.provider,
      defaultModel: input.model,
      daemonStartupTimeoutMs: input.timeoutMs,
      daemonStartupSignal: cancellation.signal,
      daemonLifecycle: 'persistent',
      clientInfo: { name: 'kodax-daemon-start', clientType: 'automation' },
    });
    try {
      const observation = await observeRuntimeDaemonHealth(
        resolveRuntimeDaemonPathsFromConfigHome(input.configHome, runtime.identity.profile));
      if (!observation.state || observation.state.runtimeId !== runtime.identity.runtimeId
        || observation.state.status !== 'ready' || !observation.identityMatches) {
        throw new Error('The Host owner changed while startup was being verified. Retry startup.');
      }
      const existingOwner = before.state ?? (beforeOwner?.kind === 'daemon' ? beforeOwner : undefined);
      return existingOwner?.runtimeId === runtime.identity.runtimeId
        && existingOwner.pid === observation.state.pid
        ? { started: false, reason: 'already_running', state: observation.state }
        : { started: true, pid: observation.state?.pid ?? null, health: 'healthy', state: observation.state };
    } finally { await runtime.close(); }
  } finally {
    cancellation.close();
  }
}

/** daemon commands act on the Host serving this home, which may be a legacy-slot Host (Issues 406, 407). */
function daemonHostSlot(configHome: string): string {
  return resolveRuntimeHostSlot(configHome, path.join(configHome, 'sessions'));
}

/** stop, status, logs and restart address the Host serving this home, not a requested slot. */
function daemonHostLocation(homeDir: string | undefined): { readonly profile: string; readonly homeDir: string; readonly configHome: string } {
  const location = resolveCliRuntimeDaemonLocation(homeDir);
  return { ...location, profile: daemonHostSlot(location.configHome) };
}

/** How long Host startup waits for the first A2A serving attempt before continuing without it. */
const HOSTED_A2A_STARTUP_WAIT_MS = 3_000;

/**
 * The a2a domain as status surfaces see it. A configuration diagnostic
 * outranks a serving failure, which shows only when the config is fine.
 */
function a2aIntegrationStatus(
  status: RuntimeIntegrationDomainStatus | undefined,
  serving: RuntimeIntegrationDomainStatus['diagnostic'],
): RuntimeIntegrationDomainStatus[] {
  if (!status) return [];
  return [status.diagnostic || !serving ? status : { ...status, diagnostic: serving }];
}

async function serveDaemonCommand(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly sessionsDir?: string;
  readonly permissionTimeoutMs?: number;
  readonly userInputTimeoutMs?: number;
  readonly orphanExitMs?: number;
}): Promise<void> {
  const daemonConfigHome = path.resolve(input.configHome);
  const commitStartup = captureRuntimeDaemonStartupHandoff();
  const daemonPaths = resolveRuntimeDaemonPathsFromConfigHome(
    daemonConfigHome,
    input.profile,
  );
  const ownerBootstrap = process.env.KODAX_DAEMON_SERVE === '1'
    ? consumeRuntimeDaemonOwnerBootstrap({
        configHome: daemonConfigHome,
        profile: input.profile,
        environment: process.env,
      })
    : undefined;
  if (process.env.KODAX_DAEMON_SERVE === '1') {
    detachRuntimeDaemonBootstrapOutput(
      daemonPaths,
    );
    const internalBootstrapBytes = Number.parseInt(
      process.env.KODAX_INTERNAL_DAEMON_TEST_BOOTSTRAP_BYTES ?? '',
      10,
    );
    if (Number.isSafeInteger(internalBootstrapBytes) && internalBootstrapBytes > 0) {
      process.stderr.write(
        Buffer.alloc(
          Math.min(internalBootstrapBytes, RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES * 4),
          'x',
        ),
      );
    }
  }
  reportDaemonStartupPhase('extensions');
  const extensions = await createDaemonOwnedExtensionRuntime(daemonConfigHome);
  const a2aIntegration = createConfiguredA2ARuntimeIntegration({
    configHome: daemonConfigHome,
    onEvent: (message) => console.error(chalk.dim(`[integrations] ${message}`)),
  });
  let ownedRuntime: KodaXRuntime | undefined;
  let a2aHandle: ConfiguredA2ARuntimeHandle | undefined;
  let hostedA2AServer: Awaited<ReturnType<typeof prepareKodaXA2AServer>> | undefined;
  let hostedA2AConfigController: IntegrationConfigController<A2AIntegrationDocument> | undefined;
  let hostedA2AServing: A2AServingSupervisor | undefined;
  let hostedA2AStopped = false;
  let hostedA2ABaseUrl = '';
  let appliedA2AServer: A2AIntegrationDocument['server'];
  // One serving attempt from the current config. Any failure becomes a
  // user-facing reason for the supervisor, which keeps the Host usable and
  // retries; nothing here may fail the Host itself.
  const startHostedA2AServing = async (runtime: KodaXRuntime): Promise<A2AServingAttemptResult> => {
    let snapshot: ReturnType<typeof readA2AIntegration>;
    try {
      snapshot = readA2AIntegration(daemonConfigHome);
    } catch {
      // An invalid config is already reported as the a2a domain diagnostic.
      return 'not-configured';
    }
    const serverConfig = snapshot.document.server;
    if (!serverConfig?.listen) return 'not-configured';
    const { hostname, port } = serverConfig.listen;
    const { prepareKodaXA2AServer, findFreeA2AListenerPort } = await loadCliComponent('./sdk-a2a.js', () => import('./a2a/server.js'));
    let server: Awaited<ReturnType<typeof prepareKodaXA2AServer>> | undefined;
    try {
      server = await prepareKodaXA2AServer(
        createA2AServerOptionsFromConfig({
          runtime,
          config: serverConfig,
          listenBaseUrl: `http://${hostname.includes(':') ? `[${hostname}]` : hostname}:${port}`,
        }),
        { emitDiagnostic: emitKodaXDiagnostic, acquireStorageLock: tryAcquireStorageFileLock },
      );
      commitStartup();
      const baseUrl = await server.listen({
        hostname,
        port,
        ...(serverConfig.publicBaseUrl ? { publicBaseUrl: serverConfig.publicBaseUrl } : {}),
      });
      if (hostedA2AStopped) {
        await server.close();
        return 'serving';
      }
      hostedA2AServer = server;
      hostedA2ABaseUrl = baseUrl;
      appliedA2AServer = serverConfig;
      console.error(chalk.dim(`[integrations] A2A serving on ${baseUrl}`));
      return 'serving';
    } catch (error: unknown) {
      await server?.close().catch((cleanupError: unknown) => {
        emitKodaXDiagnostic({
          source: 'a2a.serving',
          level: 'warn',
          message: 'A2A server cleanup after a failed listen did not complete.',
          detail: cleanupError,
        });
      });
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      const freePort = code === 'EADDRINUSE' || code === 'EACCES'
        ? await findFreeA2AListenerPort(hostname, port)
        : undefined;
      throw new Error(describeA2AServingFailure(error, {
        hostname,
        port,
        configPath: snapshot.path,
        dataDir: serverConfig.dataDir,
        ...(freePort !== undefined ? { freePort } : {}),
      }), { cause: error });
    }
  };
  // Hot fields (published/auth/limits) apply live while serving; binding,
  // store, and listen changes stay restart-required by classification.
  // While serving is not running, any change is a reason to retry at once.
  const onHostedA2AConfigChange = (snapshot: { readonly document: A2AIntegrationDocument }): void => {
    const next = snapshot.document.server;
    if (!hostedA2AServer || !appliedA2AServer) {
      hostedA2AServing?.retryNow();
      return;
    }
    if (!next) {
      console.error(chalk.yellow(
        '[integrations] A2A server block removed; serving continues until Host restart.',
      ));
      return;
    }
    const change = classifyA2AServerChange(appliedA2AServer, next);
    if (change.kind === 'restart-required') {
      console.error(chalk.yellow(
        `[integrations] A2A config change pending Host restart: ${change.fields.join(', ')}`,
      ));
      return;
    }
    if (change.kind === 'hot') {
      hostedA2AServer.updateHot(
        createA2AServerHotOptions({ config: next, listenBaseUrl: hostedA2ABaseUrl }),
      );
      appliedA2AServer = next;
      console.error(chalk.dim(
        `[integrations] A2A serving hot-reloaded: ${change.fields.join(', ')}`,
      ));
    }
  };
  // Shared teardown for the hosted A2A serving pair; watcher close is best
  // effort so a failing close cannot skip the server and outbound cleanup.
  const closeHostedA2AServing = async (): Promise<void> => {
    hostedA2AStopped = true;
    hostedA2AServing?.close();
    try {
      hostedA2AConfigController?.close();
    } catch {
      // Watcher teardown is best effort before process-level cleanup.
    }
    hostedA2AConfigController = undefined;
    await hostedA2AServer?.close().catch(() => undefined);
    hostedA2AServer = undefined;
    a2aHandle?.close();
    a2aHandle = undefined;
  };
  let completedNormally = false;
  let ownedRuntimeId: string | undefined;
  let primaryError: Error | undefined;
  try {
    const lease = await acquireRuntimeDaemonLease({
      profile: input.profile,
      homeDir: input.homeDir,
      configHome: daemonConfigHome,
      sessionsDir: input.sessionsDir,
      // This Host process owns A2A config reconciliation. The initial outbound
      // reconcile may still be finishing in the background when clients
      // attach; its watcher then applies any edit made in the meantime.
      ownsA2AConfigReconciler: true,
      // Configured serving keeps the Host resident while it runs and while
      // it waits to retry, so a freed port or fixed config can still heal it.
      keepAlive: () => hostedA2AServing?.active() === true,
      commitStartup,
      integrationStatuses: () => [
        ...extensions.hotReload.statuses(),
        ...a2aIntegrationStatus(
          a2aHandle?.status() ?? hostedA2AConfigController?.status(),
          hostedA2AServing?.diagnostic(),
        ),
      ],
      ...(input.orphanExitMs !== undefined ? { orphanExitMs: input.orphanExitMs } : {}),
      createRuntime: async (runtimeId) => {
        const usesCanonicalHome = isSameRuntimeDaemonPath(
          daemonConfigHome,
          path.join(input.homeDir, '.kodax'),
        );
        const runtime = await createKodaXHostRuntime({
          profile: input.profile,
          ...(usesCanonicalHome ? { homeDir: input.homeDir } : {}),
          sessionsDir:
            input.sessionsDir ?? path.join(daemonConfigHome, 'sessions'),
          defaultProvider: input.provider,
          defaultModel: input.model,
          permissionTimeoutMs: input.permissionTimeoutMs,
          userInputTimeoutMs: input.userInputTimeoutMs,
          sharedDaemonHost: true,
          daemonHostRuntimeId: runtimeId,
          onStartupProgress: progress => {
            if (progress.stage === 'initializing') reportDaemonStartupPhase(progress.phase);
          },
          externalAgents: a2aIntegration.runtimeOptions,
          execPolicy: ownerBootstrap?.execPolicy,
          autoReview: ownerBootstrap?.autoReview,
        });
        ownedRuntime = runtime;
        try {
          reportDaemonStartupPhase('a2a');
          // Outbound card discovery waits on DNS and remote Agents, so it
          // finishes in the background instead of holding Host readiness.
          const outboundStart = a2aIntegration.start(runtime).then(
            (handle) => {
              if (hostedA2AStopped) handle.close();
              else a2aHandle = handle;
            },
            (error: unknown) => {
              emitKodaXDiagnostic({
                source: 'a2a.runtime-config',
                level: 'warn',
                message: 'Configured A2A outbound Agents could not start.',
                detail: error,
              });
              console.error(chalk.yellow(
                `[integrations] A2A outbound Agents could not start: ${error instanceof Error ? error.message : String(error)}. KodaX keeps working; restart KodaX to retry.`,
              ));
            },
          );
          // FEATURE_298 T21 — restricted local-Agent preparation, workspace
          // binding, and A2A serving execute in this Host process when the
          // config names a listen address. Serving never decides whether the
          // Host starts: a failure (busy port, locked or unreadable task
          // store, broken Agent binding) is reported and retried while the
          // Host stays usable, and a config change retries at once.
          hostedA2AServing = superviseA2AServing({
            attempt: () => startHostedA2AServing(runtime),
            notify: (message) => console.error(chalk.yellow(`[integrations] ${message}`)),
          });
          hostedA2AConfigController = new IntegrationConfigController({
            domain: 'a2a',
            configHome: daemonConfigHome,
            validate: parseA2AIntegrationDocument,
            read: () => readA2AIntegration(daemonConfigHome),
            coldStartDefault: { version: 2, agents: {} },
          });
          // The baseline read keeps the first metadata poll from looking like a change.
          await hostedA2AConfigController.initialize();
          hostedA2AConfigController.subscribe((snapshot, previous) => {
            if (snapshot.revision !== previous?.revision) onHostedA2AConfigChange(snapshot);
          });
          hostedA2AConfigController.startWatching();
          // A short head start lets fast work finish and a fast failure reach
          // the first client as a notice; slow work keeps going in the
          // background while the Host becomes ready.
          await settleWithin(
            Promise.all([outboundStart, hostedA2AServing.start()]),
            HOSTED_A2A_STARTUP_WAIT_MS,
          );
          reportDaemonStartupPhase('listener');
          return runtime;
        } catch (error: unknown) {
          await closeHostedA2AServing();
          try {
            await runtime.close();
          } catch (cleanupError: unknown) {
            throw new AggregateError(
              [error, cleanupError],
              'Runtime daemon A2A initialization failed and Runtime cleanup also failed.',
            );
          } finally {
            ownedRuntime = undefined;
          }
          throw error;
        }
      },
    });
    if (!lease.ownsHost) {
      await lease.close();
      const observation = await observeRuntimeDaemonHealth(lease.paths);
      console.log(
        chalk.yellow(
          `KodaX runtime daemon already owned by PID ${observation.state?.pid ?? 'unknown'}.`,
        ),
      );
      completedNormally = true;
      return;
    }
    if (!ownedRuntime) throw new Error('Runtime daemon owner was not created.');
    ownedRuntimeId = ownedRuntime.identity.runtimeId;
    const hostClosed = lease.hostClosed;
    if (!hostClosed) {
      await lease.shutdown();
      throw new Error(
        'Owned Runtime daemon lease did not expose its close signal.',
      );
    }
    const testParentWatch = watchRuntimeDaemonTestParent(
      process.env.KODAX_INTERNAL_DAEMON_TEST_PARENT_PID,
    );
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = (): Promise<void> => {
      shutdownPromise ??= lease.shutdown();
      return shutdownPromise;
    };
    const externallyClosed =
      testParentWatch === undefined
        ? hostClosed
        : Promise.race([hostClosed, testParentWatch.exited.then(shutdown)]);
    try {
      await waitForShutdownSignal(shutdown, externallyClosed);
    } finally {
      testParentWatch?.close();
      await closeHostedA2AServing();
      await shutdown();
    }
    completedNormally = true;
  } catch (error: unknown) {
    primaryError = normalizeCliError(error);
  }

  await applyDaemonFinalCleanupTestPause();

  let cleanupError: Error | undefined;
  try {
    await cleanupDaemonServeProcessResources({
      closeA2A: () => {
        void closeHostedA2AServing();
      },
      closeHotReload: () => extensions.hotReload.close(),
      disposeExtensions: () => extensions.runtime.dispose(),
    });
  } catch (error: unknown) {
    cleanupError = normalizeCliError(error);
  }

  let finalError = combineDaemonShutdownErrors(primaryError, cleanupError);
  if (ownedRuntimeId !== undefined) {
    const succeeded = completedNormally && finalError === undefined;
    try {
      const pruneErrors = writeRuntimeDaemonShutdownOutcome(daemonPaths, {
        version: 1,
        runtimeId: ownedRuntimeId,
        pid: process.pid,
        status: succeeded ? 'succeeded' : 'failed',
        completedAt: new Date().toISOString(),
        ...(succeeded ? {} : {
          error: 'Runtime daemon shutdown did not complete successfully. See daemon.log.',
        }),
      });
      for (const error of pruneErrors) {
        emitKodaXDiagnostic({
          source: 'runtime.daemon',
          level: 'warn',
          message: 'Failed to prune an older daemon shutdown outcome.',
          detail: error.message,
        });
      }
    } catch (error: unknown) {
      finalError = combineDaemonShutdownErrors(
        finalError,
        new Error('Runtime daemon shutdown outcome could not be persisted.', { cause: error }),
      );
    }
    try {
      appendRuntimeDaemonLog(
        daemonPaths,
        finalError === undefined ? 'info' : 'error',
        finalError === undefined
          ? 'Runtime daemon stopped.'
          : 'Runtime daemon process cleanup failed.',
      );
    } catch {
      // The durable outcome is the stop success fence; logging is best-effort here.
    }
  }

  const ownsDaemonServeProcess =
    process.env.KODAX_DAEMON_SERVE === '1' || process.env.VITEST !== 'true';
  if (finalError !== undefined) {
    if (ownsDaemonServeProcess) {
      console.error(chalk.red(`[Error] ${finalError.message}`));
      process.exit(1);
    }
    throw finalError;
  }
  if (completedNormally && ownsDaemonServeProcess) {
    process.exit(process.exitCode ?? 0);
  }
}

async function applyDaemonFinalCleanupTestPause(): Promise<void> {
  const delayMs = parseInternalDaemonTestDuration(
    process.env.KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_DELAY_MS,
  );
  if (delayMs > 0) await delay(delayMs);
  const blockMs = parseInternalDaemonTestDuration(
    process.env.KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_BLOCK_MS,
  );
  if (blockMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
  }
}

function parseInternalDaemonTestDuration(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, 30_000)
    : 0;
}

function combineDaemonShutdownErrors(
  primary: Error | undefined,
  cleanup: Error | undefined,
): Error | undefined {
  if (primary === undefined) return cleanup;
  if (cleanup === undefined) return primary;
  return new AggregateError(
    [primary, cleanup],
    `Runtime daemon shutdown and process cleanup both failed: ${primary.message}; ${cleanup.message}`,
  );
}

// A daemon may legitimately spend up to 130 seconds draining the shared ASRT
// workspace queue, followed by the 15-second memory review durability window.
const DEFAULT_DAEMON_FINAL_CLEANUP_TIMEOUT_MS = 160_000;
const DEFAULT_INTERACTIVE_FINAL_CLEANUP_TIMEOUT_MS = 5_000;
const MEMORY_REVIEW_DRAIN_TIMEOUT_MS = 15_000;
const MEMORY_REVIEW_CLEANUP_GUARD_TIMEOUT_MS = MEMORY_REVIEW_DRAIN_TIMEOUT_MS + 1_000;

function daemonFinalCleanupTimeoutMs(): number {
  const configured = Number.parseInt(
    process.env.KODAX_INTERNAL_DAEMON_FINAL_CLEANUP_TIMEOUT_MS ?? '',
    10,
  );
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_DAEMON_FINAL_CLEANUP_TIMEOUT_MS;
}

function interactiveFinalCleanupTimeoutMs(): number {
  const configured = Number.parseInt(
    process.env.KODAX_INTERNAL_INTERACTIVE_FINAL_CLEANUP_TIMEOUT_MS ?? '',
    10,
  );
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_INTERACTIVE_FINAL_CLEANUP_TIMEOUT_MS;
}

async function cleanupInteractiveProcessResources(input: {
  readonly closeA2A?: () => void;
  readonly closeRuntime: () => Promise<void>;
  readonly closeHotReload?: () => void;
  readonly disposeExtensions?: () => Promise<void>;
}): Promise<void> {
  const errors: Error[] = [];
  // FEATURE_289: preserve the independent durability window before closing
  // any Runtime/provider resource the active reviewer may still need.
  await awaitLatestCodingMemoryReviewDrain(MEMORY_REVIEW_DRAIN_TIMEOUT_MS);
  const totalTimeoutMs = interactiveFinalCleanupTimeoutMs();
  const deadline = Date.now() + totalTimeoutMs;
  const phaseTimeoutMs = Math.max(1, Math.min(1_000, Math.floor(totalTimeoutMs / 5)));
  const attempt = async (
    label: string,
    operation: (() => void | Promise<void>) | undefined,
    maximumMs = phaseTimeoutMs,
    reserveMs = 0,
  ): Promise<void> => {
    const availableMs = Math.max(0, deadline - Date.now() - reserveMs);
    const timeoutMs = Math.max(1, Math.min(availableMs, maximumMs));
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operationPromise = Promise.resolve().then(operation);
      await Promise.race([
        operationPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${label} cleanup timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        }),
      ]);
    } catch (error: unknown) {
      const normalized = normalizeCliError(error);
      if (timedOut) {
        process.emitWarning(normalized.message, { code: 'KODAX_INTERACTIVE_CLEANUP' });
      } else {
        errors.push(normalized);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  // Preserve one bounded slot for the final managed-child sweep even when an
  // earlier Runtime/MCP/LSP phase hangs during shutdown.
  const managedChildReserveMs = phaseTimeoutMs;
  await attempt('A2A', input.closeA2A, phaseTimeoutMs, managedChildReserveMs);
  await attempt('Runtime', input.closeRuntime, phaseTimeoutMs, managedChildReserveMs);
  await attempt('integration hot-reload', input.closeHotReload, phaseTimeoutMs, managedChildReserveMs);
  await attempt('extension Runtime', input.disposeExtensions, phaseTimeoutMs, managedChildReserveMs);
  await attempt('LSP', shutdownDefaultLspService, phaseTimeoutMs, managedChildReserveMs);
  await attempt('managed child process', async () => {
    await cleanupRegisteredManagedChildren({ scope: 'current-owner', includeCurrentOwner: true });
  });
  await attempt('tracing', shutdownTracing);

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Interactive process cleanup failed.');
  }
}

async function cleanupDaemonServeProcessResources(input: {
  readonly closeA2A: () => void;
  readonly closeHotReload: () => void;
  readonly disposeExtensions: () => Promise<void>;
}): Promise<void> {
  const errors: Error[] = [];
  const totalTimeoutMs = daemonFinalCleanupTimeoutMs();
  const deadline = Date.now() + totalTimeoutMs;
  const phaseTimeoutMs = Math.max(1, Math.min(2_000, Math.floor(totalTimeoutMs / 4)));
  const attempt = async (
    label: string,
    operation: (() => void | Promise<void>) | undefined,
    maximumMs = phaseTimeoutMs,
  ): Promise<void> => {
    const remainingMs = Math.max(0, deadline - Date.now());
    const timeoutMs = Math.min(remainingMs, maximumMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operationPromise = Promise.resolve().then(operation);
      await Promise.race([
        operationPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`${label} cleanup timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        }),
      ]);
    } catch (error: unknown) {
      const normalized = normalizeCliError(error);
      errors.push(new Error(
        `Daemon ${label} cleanup failed. ${normalized.message}`,
        { cause: normalized },
      ));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  await attempt('A2A', input.closeA2A);
  await attempt('integration hot-reload', input.closeHotReload);
  await attempt('extension Runtime', input.disposeExtensions);
  await attempt(
    'memory review drain',
    () => awaitLatestCodingMemoryReviewDrain(MEMORY_REVIEW_DRAIN_TIMEOUT_MS),
    // The drain installs its own 15-second timer after this outer guard timer.
    // Leave headroom so the bounded drain wins the race at its documented limit.
    MEMORY_REVIEW_CLEANUP_GUARD_TIMEOUT_MS,
  );
  await attempt('LSP', shutdownDefaultLspService);
  await attempt('managed child process', async () => {
    await cleanupRegisteredManagedChildren({
      scope: 'current-owner',
      includeCurrentOwner: true,
      requireCurrentOwnerCleanup: true,
      currentOwnerJobContained: isCurrentProcessWindowsJobContained(),
    });
  }, Math.max(0, deadline - Date.now()));
  await attempt('tracing', shutdownTracing);
  if (process.env.KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_ERROR === '1') {
    await attempt('injected final', () => {
      throw new Error('Injected daemon final cleanup failure.');
    });
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Runtime daemon process cleanup failed.');
  }
}

async function createDaemonOwnedExtensionRuntime(configHome: string): Promise<{
  readonly runtime: ReturnType<typeof createExtensionRuntime>;
  readonly hotReload: IntegrationHotReloadHandle;
}> {
  const owned = await createHostOwnedExtensionRuntime(
    configHome,
    prepareRuntimeConfig(),
    (message) => console.error(chalk.dim(`[integrations] ${message}`)),
    progress => { if (progress.stage === 'initializing') reportDaemonStartupPhase(progress.phase); },
  );
  owned.runtime.activate();
  return owned;
}

async function stopDaemonCommand(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly timeoutMs: number;
  readonly force: boolean;
  readonly json: boolean;
}): Promise<void> {
  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    input.configHome,
    input.profile,
  );
  const result = await getDaemonStopResult(input);
  if (input.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.reason === 'cleanup_failed' || result.reason === 'cleanup_unverified') {
    throw new Error(
      result.error ?? `KodaX runtime daemon stop ${result.reason.replace('_', ' ')}.`,
    );
  }
  if (result.reason === 'replacement_running') {
    throw new Error(
      `The requested daemon exited, but a replacement owns profile "${paths.profile}".`,
    );
  }
  if (result.reason === 'unverified_owner') {
    throw new Error(
      `Refusing to force stop daemon profile "${paths.profile}" because ownership could not be verified.`,
    );
  }
  if (result.reason !== undefined) {
    console.log(
      chalk.yellow(
        `No healthy KodaX runtime daemon for profile "${paths.profile}" (${result.reason}).`,
      ),
    );
    return;
  }
  if (!result.stopped) {
    throw new Error(
      `KodaX runtime daemon did not stop within ${input.timeoutMs}ms.`,
    );
  }
  console.log(
    chalk.green(`KodaX runtime daemon stopped for profile "${paths.profile}".`),
  );
}

async function getDaemonStopResult(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly timeoutMs: number;
  readonly force?: boolean;
}): Promise<DaemonStopResult> {
  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    input.configHome,
    input.profile,
  );
  const observation = await observeRuntimeDaemonHealth(paths);
  const health = classifyRuntimeDaemonHealth(observation);
  if (health !== 'healthy' || !observation.state) {
    if (input.force === true) {
      return forceStopDaemonOwnership(paths, health, observation.state ?? null);
    }
    return {
      stopped: false,
      reason: health,
      state: observation.state ?? null,
    };
  }

  const stoppedState = observation.state;
  const stoppedOwner = readRuntimeDaemonLockOwner(paths.lockFile);
  if (
    stoppedOwner === undefined
    || stoppedOwner.runtimeId !== stoppedState.runtimeId
    || stoppedOwner.pid !== stoppedState.pid
  ) {
    return {
      stopped: false,
      reason: 'unverified_owner',
      state: stoppedState,
    };
  }
  const expectedProcessStartIdentity = readProcessStartIdentity(stoppedState.pid);
  await waitForDaemonStopObservationReleaseForTest(input.timeoutMs);
  const endpoint = runtimeDaemonEndpointFromState(stoppedState);
  const transport = await createRuntimeDaemonSocketClientTransport(endpoint, {
    connectTimeoutMs: input.timeoutMs,
  });
  let transportCloseError: Error | undefined;
  let stopAcceptedAt: number | undefined;
  try {
    const token = readRuntimeDaemonToken(paths);
    const initialized = await transport.request('initialize', {
      profile: paths.profile,
      ...(token !== undefined ? { token } : {}),
      clientInfo: { name: 'kodax-cli', title: 'KodaX CLI', clientType: 'cli' },
      capabilities: { configAdmin: true },
    });
    if (!daemonStopTargetMatches(initialized, stoppedState)) {
      throw new Error(
        'Runtime daemon owner changed before the stop request; refusing to stop the replacement.',
      );
    }
    await transport.request('daemon.stop');
    stopAcceptedAt = Date.now();
  } finally {
    const closeDeadline = (stopAcceptedAt ?? Date.now()) + input.timeoutMs;
    transportCloseError = await closeDaemonStopTransportWithin(
      () => transport.close?.(),
      Math.max(0, closeDeadline - Date.now()),
    );
  }
  const deadline = (stopAcceptedAt ?? Date.now()) + input.timeoutMs;
  let processExited = await waitForDaemonProcessExit(
    stoppedState.pid,
    Math.max(0, deadline - Date.now()),
  );
  let watchdogStatus: Awaited<ReturnType<typeof killPidTree>>['status'] | undefined;
  if (!processExited && expectedProcessStartIdentity !== undefined) {
    watchdogStatus = (await killPidTree(stoppedState.pid, {
      expectedProcessStartIdentity,
    })).status;
    processExited = await waitForDaemonProcessExit(stoppedState.pid, 1_000);
  }
  const containmentAvailable = process.platform !== 'win32'
    || stoppedOwner.processContainment === 'windows-job';
  const containmentExited = process.platform !== 'win32'
    || (stoppedOwner.processContainment === 'windows-job'
      && stoppedOwner.supervisorPid !== undefined
      && await waitForDaemonProcessExit(
        stoppedOwner.supervisorPid,
        Math.max(0, deadline - Date.now()),
      ));
  const outcome = processExited
    ? readRuntimeDaemonShutdownOutcome(paths, stoppedState)
    : undefined;
  const outcomeMatches = outcome?.runtimeId === stoppedState.runtimeId
    && outcome.pid === stoppedState.pid;
  const requestedDaemonStopped = processExited
    && containmentAvailable
    && containmentExited
    && outcomeMatches
    && outcome.status === 'succeeded';
  let after = await observeRuntimeDaemonHealth(paths);
  let afterHealth = classifyRuntimeDaemonHealth(after);
  if (
    processExited
    && (afterHealth === 'missing' || afterHealth === 'stale')
    && (after.state === undefined
      || (after.state.runtimeId === stoppedState.runtimeId
        && after.state.pid === stoppedState.pid))
  ) {
    forceStopDaemonOwnership(paths, afterHealth, after.state ?? null);
    after = await observeRuntimeDaemonHealth(paths);
    afterHealth = classifyRuntimeDaemonHealth(after);
  }
  const currentLockOwner = readRuntimeDaemonLockOwner(paths.lockFile);
  const replacementRunning = currentLockOwner !== undefined
    && isRuntimeDaemonPidAlive(currentLockOwner.pid)
    && (currentLockOwner.runtimeId !== stoppedState.runtimeId
      || currentLockOwner.pid !== stoppedState.pid);
  if (replacementRunning && afterHealth === 'missing') afterHealth = 'unhealthy';
  const cleanupReason = requestedDaemonStopped
    ? undefined
    : outcomeMatches && outcome.status === 'failed'
      ? 'cleanup_failed' as const
      : 'cleanup_unverified' as const;
  const cleanupError = outcomeMatches && outcome.status === 'failed'
    ? outcome.error
    : processExited && !containmentAvailable
      ? 'Runtime daemon exited, but Windows Job containment metadata is unavailable.'
      : processExited && !containmentExited
        ? 'Runtime daemon exited, but its Windows Job containment supervisor did not confirm an empty process tree.'
        : processExited
          ? 'Runtime daemon exited without a verifiable successful cleanup outcome.'
          : expectedProcessStartIdentity === undefined
            ? 'Runtime daemon did not exit and its exact process identity is unavailable.'
            : process.platform === 'win32'
              ? `Runtime daemon did not exit after exact process-tree cleanup (${watchdogStatus ?? 'not-attempted'}).`
              : 'Runtime daemon did not exit; unsafe POSIX cached-PID escalation was refused.';
  const result: DaemonStopResult = {
    stopped: requestedDaemonStopped && !replacementRunning,
    ...(replacementRunning ? { replacementRunning: true } : {}),
    ...(cleanupReason === undefined && !replacementRunning ? {} : {
      reason: cleanupReason ?? 'replacement_running',
    }),
    ...(cleanupReason === undefined ? {} : {
      error: transportCloseError === undefined
        ? cleanupError
        : `${cleanupError} Stop transport cleanup also failed: ${transportCloseError.message}`,
    }),
    health: afterHealth,
    state: after.state ?? null,
  };
  return result;
}

async function waitForDaemonStopObservationReleaseForTest(timeoutMs: number): Promise<void> {
  const markerFile = process.env.KODAX_INTERNAL_DAEMON_TEST_STOP_OBSERVED_FILE;
  if (markerFile === undefined) return;
  fsSync.writeFileSync(markerFile, `${process.pid}\n`, 'utf8');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { fsSync.statSync(markerFile); }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for test to release daemon stop observation after ${timeoutMs}ms.`);
    }
    await delay(Math.min(50, remaining));
  }
}

function daemonStopTargetMatches(
  initialized: unknown,
  expected: RuntimeDaemonState,
): boolean {
  const record = isRecord(initialized) ? initialized : {};
  const identity = isRecord(record.identity) ? record.identity : record;
  return identity.runtimeId === expected.runtimeId
    && identity.profile === expected.profile;
}

async function closeDaemonStopTransportWithin(
  close: () => void | Promise<void> | undefined,
  timeoutMs: number,
): Promise<Error | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = await Promise.race([
      Promise.resolve().then(close).then(() => false),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    return timedOut
      ? new Error(`Stop transport cleanup timed out after ${timeoutMs}ms.`)
      : undefined;
  } catch (error: unknown) {
    return normalizeCliError(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function forceStopDaemonOwnership(
  paths: ReturnType<typeof resolveRuntimeDaemonPaths>,
  health: RuntimeDaemonHealth,
  state: RuntimeDaemonState | null,
): DaemonStopResult {
  if (health === 'missing') {
    const lockOwner = readRuntimeDaemonLockOwner(paths.lockFile);
    if (lockOwner && isRuntimeDaemonPidAlive(lockOwner.pid)) {
      return {
        stopped: false,
        forced: true,
        reason: 'unverified_owner',
        health,
        state,
      };
    }
    if (
      !removeRuntimeDaemonOwnershipIfUnchanged(paths, {
        ...(lockOwner !== undefined ? { lockOwner } : {}),
      })
    ) {
      return {
        stopped: false,
        forced: true,
        reason: 'unverified_owner',
        health,
        state,
      };
    }
    return {
      stopped: true,
      forced: true,
      health: 'missing',
      state: null,
    };
  }
  if (health === 'stale') {
    const lockOwner = readRuntimeDaemonLockOwner(paths.lockFile);
    if (
      state === null ||
      (lockOwner !== undefined &&
        (lockOwner.runtimeId !== state.runtimeId ||
          lockOwner.pid !== state.pid)) ||
      !removeRuntimeDaemonOwnershipIfUnchanged(paths, {
        state,
        ...(lockOwner !== undefined ? { lockOwner } : {}),
      })
    ) {
      return {
        stopped: false,
        forced: true,
        reason: 'unverified_owner',
        health,
        state,
      };
    }
    return {
      stopped: true,
      forced: true,
      health: 'missing',
      state: null,
    };
  }
  return {
    stopped: false,
    forced: true,
    reason: 'unverified_owner',
    health,
    state,
  };
}

async function restartDaemonCommand(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs: number;
  readonly json: boolean;
}): Promise<void> {
  const result = await getDaemonRestartResult(input);
  if (input.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    input.configHome,
    input.profile,
  );
  if (!result.restarted) {
    throw new Error(
      `KodaX runtime daemon restart failed for profile "${paths.profile}".`,
    );
  }
  console.log(
    chalk.green(
      `KodaX runtime daemon restarted for profile "${paths.profile}".`,
    ),
  );
  if (result.start.state) {
    console.log(chalk.dim(`PID: ${result.start.state.pid}`));
    console.log(chalk.dim(`Endpoint: ${result.start.state.endpoint}`));
  }
}

async function getDaemonRestartResult(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly provider?: string;
  readonly model?: string;
  readonly timeoutMs: number;
}): Promise<DaemonRestartResult> {
  const stop = await getDaemonStopResult(input);
  if (stop.health === 'healthy') {
    return {
      restarted: false,
      stop,
      start: {
        started: false,
        reason: 'already_running',
        state: stop.state,
      },
    };
  }
  if (!stop.stopped) {
    return {
      restarted: false,
      stop,
      start: {
        started: false,
        health: stop.health,
        state: stop.state,
      },
    };
  }
  if (stop.reason === 'unhealthy' || stop.reason === 'mismatch') {
    return {
      restarted: false,
      stop,
      start: {
        started: false,
        health: stop.reason,
        state: stop.state,
      },
    };
  }
  const start = await getDaemonStartResult(input);
  return {
    restarted: start.started === true || start.reason === 'already_running',
    stop,
    start,
  };
}

async function printDaemonLogs(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly lines: number;
  readonly json: boolean;
}): Promise<void> {
  const result = readDaemonLogs(input);
  if (input.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(chalk.cyan(`KodaX runtime daemon log (${result.profile})`));
  console.log(chalk.dim(result.logFile));
  if (!result.exists) {
    console.log(chalk.yellow('No daemon log file exists yet.'));
    return;
  }
  for (const line of result.lines) {
    console.log(line);
  }
}

function readDaemonLogs(input: {
  readonly profile: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly lines: number;
}): DaemonLogsResult {
  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    input.configHome,
    input.profile,
  );
  if (!fsSync.existsSync(paths.logFile)) {
    return {
      profile: paths.profile,
      logFile: paths.logFile,
      exists: false,
      lines: [],
    };
  }
  return {
    profile: paths.profile,
    logFile: paths.logFile,
    exists: true,
    lines: input.lines <= 0 ? [] : readRuntimeDaemonLogLines(paths).slice(-input.lines),
  };
}

async function waitForDaemonProcessExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isRuntimeDaemonPidAlive(pid)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await delay(Math.min(100, remainingMs));
  }
  return true;
}

function waitForShutdownSignal(
  onShutdown: () => Promise<void>,
  hostClosed?: Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let closing = false;
    const cleanup = (): void => {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
    };
    const finish = (): void => {
      cleanup();
      resolve();
    };
    const fail = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    const close = (): void => {
      if (closing) return;
      closing = true;
      void onShutdown().then(finish, fail);
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    void hostClosed?.then(finish, fail);
  });
}

function createDaemonStartupCancellation(): {
  readonly signal: AbortSignal;
  close(): void;
} {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  return {
    signal: controller.signal,
    close() {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    },
  };
}

function watchRuntimeDaemonTestParent(parentPidValue: string | undefined):
  | {
      readonly exited: Promise<void>;
      close(): void;
    }
  | undefined {
  const parentPid = Number(parentPidValue);
  if (
    !Number.isInteger(parentPid) ||
    parentPid <= 0 ||
    parentPid === process.pid
  )
    return undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const poll = (): void => {
    if (isRuntimeDaemonPidAlive(parentPid)) return;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    resolveExit?.();
    resolveExit = undefined;
  };
  poll();
  if (resolveExit !== undefined) {
    timer = setInterval(poll, 1_000);
    timer.unref?.();
  }
  return {
    exited,
    close() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      resolveExit = undefined;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCliError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function formatDaemonHealth(
  health: ReturnType<typeof classifyRuntimeDaemonHealth>,
): string {
  if (health === 'healthy') return chalk.green(health);
  if (health === 'missing') return chalk.dim(health);
  if (health === 'stale') return chalk.yellow(health);
  return chalk.red(health);
}
// ============== CLI Help Topics ==============

function printHelpLine(label: string, description = ''): void {
  console.log(chalk.dim(label) + description);
}

const HELP_WORKSPACE_ROOT = "Workspace root to inspect (defaults to current directory)";
const HELP_DAEMON_HOME = "Base directory that owns the .kodax runtime daemon state";
const HELP_EFFORT = "Reasoning effort: off, auto, low, medium, high, xhigh, max, or model-supported value";
const HELP_REPO_INTELLIGENCE = "Repo intelligence mode: auto, full, light, off";
const HELP_SESSION = "Legacy session operations: list, resume, delete <id>, delete-all, or raw session ID";
const HELP_THINKING = "Compatibility alias for --reasoning auto";
const HELP_NEW_SESSION = "Legacy no-op; current CLI already starts a fresh session by default";

function printHelpHeading(text: string): void {
  console.log(chalk.bold(text));
}

const CLI_HELP_TOPICS: Record<string, () => void> = {
  acp: () => {
    console.log(chalk.cyan('\nACP Server\n'));
    printHelpHeading('Overview:');
    printHelpLine('  Run KodaX as a stdio ACP server so editors and IDEs can connect directly.');
    printHelpLine('  Session creation, prompt streaming, cancellation, and permission prompts reuse KodaX runtime semantics.\n');
    printHelpHeading('Command:');
    printHelpLine('  kodax acp serve [options]\n');
    printHelpHeading('Options:');
    printHelpLine('  --cwd <dir>                  ', 'Working directory exposed to ACP sessions');
    printHelpLine('  -m, --provider <name>        ', 'Provider to use');
    printHelpLine('  --model <name>               ', 'Model override');
    printHelpLine('  --effort <level>             ', HELP_EFFORT);
    printHelpLine('  --reasoning <mode>           ', 'Compatibility mode: off, auto, quick, balanced, deep');
    printHelpLine('  --repo-intelligence <mode>   ', HELP_REPO_INTELLIGENCE);
    printHelpLine('  --repo-intelligence-trace    ', 'Emit repo intelligence trace metadata/logging');
    printHelpLine('  -t, --thinking               ', HELP_THINKING);
    printHelpLine('  --permission-mode <mode>     ', 'Initial mode: plan, accept-edits, auto, full-access');
    printHelpLine('  KODAX_ACP_LOG=<level>        ', 'stderr log level: off, error, info, debug\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax acp serve');
    printHelpLine('  kodax acp serve --cwd C:\\repo --permission-mode accept-edits');
    printHelpLine('  kodax acp serve -m openai --model gpt-5.4 --effort medium\n');
  },
  skill: () => {
    console.log(chalk.cyan('\nSkill Utilities\n'));
    printHelpHeading('Overview:');
    printHelpLine('  Use built-in skill packaging commands without starting an agent session.');
    printHelpLine('  These commands are thin wrappers around the builtin skill-creator tools.\n');
    printHelpHeading('Commands:');
    printHelpLine('  kodax skill init <name> [options]   ', 'Create a new skill scaffold');
    printHelpLine('  kodax skill validate <dir>          ', 'Validate a skill directory');
    printHelpLine('  kodax skill eval --skill-path ...   ', 'Run end-to-end eval workspace generation');
    printHelpLine('  kodax skill grade <workspace>       ', 'Grade eval runs into grading.json files');
    printHelpLine('  kodax skill analyze <workspace>     ', 'Analyze benchmark variance and failures');
    printHelpLine('  kodax skill compare <workspace>     ', 'Blind-compare two configs across runs');
    printHelpLine('  kodax skill package <dir> [options] ', 'Package a skill as .skill');
    printHelpLine('  kodax skill install <input> [opts]  ', 'Install a skill from dir or .skill');
    printHelpHeading('Examples:');
    printHelpLine('  kodax skill init release-notes --dest ./.kodax/skills');
    printHelpLine('  kodax skill validate ./.kodax/skills/my-skill');
    printHelpLine('  kodax skill eval --skill-path ./.kodax/skills/my-skill --evals ./.kodax/skills/my-skill/evals/evals.json --workspace ./iteration-1');
    printHelpLine('  kodax skill grade ./iteration-1');
    printHelpLine('  kodax skill analyze ./iteration-1');
    printHelpLine('  kodax skill compare ./iteration-1 --config-a with_skill --config-b without_skill');
    printHelpLine('  kodax skill package ./.kodax/skills/my-skill --output ./my-skill.skill');
    printHelpLine('  kodax skill install ./my-skill.skill --dest ~/.kodax/skills --force\n');
  },
  sessions: () => {
    console.log(chalk.cyan('\nSession Management\n'));
    printHelpHeading('Overview:');
    printHelpLine('  KodaX automatically saves conversation sessions, allowing you to');
    printHelpLine('  resume work later or switch between different conversations.\n');
    printHelpHeading('Options:');
    printHelpLine('  -c, --continue       ', 'Continue most recent non-empty conversation');
    printHelpLine('  -r, --resume [value] ', 'Resume by ID or exact title (no value = searchable picker)');
    printHelpLine('  -n, --new            ', HELP_NEW_SESSION);
    printHelpLine('  -s, --session <op>   ', HELP_SESSION);
    printHelpLine('  --no-session         ', 'Disable session persistence (print mode only)\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax                      ', '# Start new session (interactive)');
    printHelpLine('  kodax -c                   ', '# Continue recent conversation');
    printHelpLine('  kodax -r                   ', '# Search and select a saved session');
    printHelpLine('  kodax -r <session-id>      ', '# Resume specific session');
    printHelpLine('  kodax -r "Review runtime"  ', '# Resume a unique exact title; duplicates open the picker');
    printHelpLine('  kodax -s list              ', '# List all sessions');
    printHelpLine('  kodax -s delete <id>       ', '# Delete a session');
    printHelpLine('  kodax -p "task" --no-session', ' # Run without saving\n');
  },
  project: () => {
    console.log(chalk.cyan('\nProject Mode\n'));
    printHelpHeading('Overview:');
    printHelpLine('  Project mode spans two surfaces: non-REPL bootstrap commands and REPL /project commands.');
    printHelpLine('  Current workflow includes planning, quality review, brainstorm sessions, harness-verified execution, and runtime artifacts under .agent/project/.\n');
    printHelpHeading('REPL /project Commands:');
    printHelpLine('  /project status [prompt] [--features|--progress]', '  Status + guided analysis');
    printHelpLine('  /project plan [#index|topic]                 ', '  Generate project or feature planning truth');
    printHelpLine('  /project quality                             ', '  Deterministic workflow health + release review');
    printHelpLine('  /project brainstorm                          ', '  UI-driven discovery flow');
    printHelpLine('  /project next [prompt|#index] [--no-confirm] ', '  Harness-verified feature execution');
    printHelpLine('  /project auto [prompt] [--max=N|--confirm]   ', '  REPL-side auto-continue with pause support');
    printHelpLine('  /project pause                               ', '  Stop /project auto');
    printHelpLine('  /project verify [#index|--last]              ', '  Rerun deterministic harness verification');
    printHelpLine('  /project edit <prompt>                       ', '  Edit current-stage truth');
    printHelpLine('  /project analyze [prompt]                    ', '  AI project analysis');
    printHelpLine('  /project reset [--all]                       ', '  Clear progress or remove project truth files\n');
    printHelpHeading('Current Semantics:');
    printHelpLine('  - /project next and /project auto are verifier-gated, not self-declared completion');
    printHelpLine('  - /project plan writes the latest plan to .agent/project/session_plan.md');
    printHelpLine('  - /project quality combines deterministic checks with optional model-generated guidance');
    printHelpLine('  - /project brainstorm aligns requirements into .agent/project/alignment.md\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax -h project');
    printHelpLine('  kodax  # then: /project brainstorm -> /project plan -> /project next');
    printHelpLine('  kodax  # then: /project quality | /project verify --last | /project auto --max=3\n');
  },
  auto: () => {
    console.log(chalk.cyan('\nAuto Mode\n'));
    printHelpHeading('Auto Mode (-y, --auto):');
    printHelpLine('  Backward-compatibility alias kept for scripts.');
    printHelpLine('  Non-REPL CLI already runs in auto mode by default, so this flag currently has no additional effect.\n');
    printHelpHeading('Options:');
    printHelpLine('  -y, --auto             ', 'Backward-compat alias (no-op in non-REPL CLI)\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax -y "refactor code"          ', '# Legacy alias; same as plain non-REPL run\n');
  },
  provider: () => {
    const providerNames = getAvailableProviderNames();
    console.log(chalk.cyan('\nLLM Providers\n'));
    printHelpHeading('Overview:');
    printHelpLine('  KodaX supports multiple LLM providers. Configure via -m option');
    printHelpLine('  or set default in ~/.kodax/config.json. Use --model to override the default model.\n');
    printHelpHeading('Available Providers:');
    providerNames.forEach((name) => {
      const detail =
        name === 'gemini-cli' || name === 'codex-cli'
          ? 'CLI bridge provider (latest-user-message only, MCP unavailable)'
          : 'Native provider';
      console.log(chalk.dim(`  ${name.padEnd(15)} `) + detail);
    });
    console.log();
    printHelpHeading('Key Options:');
    printHelpLine('  -m, --provider <name> ', 'Provider to use');
    printHelpLine('  --model <name>        ', 'Model override for the selected provider\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax -m anthropic "task"     ', '# Use Claude');
    printHelpLine('  kodax -m openai --model gpt-5.4 "task"', '# Override model');
    printHelpLine('  /model                        ', '# Switch in REPL (saves to config)\n');
  },
  thinking: () => {
    console.log(chalk.cyan('\nReasoning Effort\n'));
    console.log(
      'Use --effort <level> or /effort <level>.\n'
      + 'Levels: none, minimal, auto, low, medium, high, xhigh, max, or model-supported values.\n'
      + 'Example: kodax --effort high "design the architecture"\n'
      + 'Legacy --reasoning <mode> and -t/--thinking remain accepted.\n',
    );
  },
  print: () => {
    console.log(chalk.cyan('\nPrint Mode\n'));
    printHelpHeading('Overview:');
    printHelpLine('  Run a single task and exit. Useful for scripting and CI/CD.\n');
    printHelpLine('  `--mode json` is a scripting surface, not the ACP server protocol.\n');
    printHelpHeading('Options:');
    printHelpLine('  -p, --print <text>  ', 'Run task and exit');
    printHelpLine('  --mode json         ', 'Emit newline-delimited JSON events to stdout for scripts/CI');
    printHelpLine('  --model <name>      ', 'Override the selected provider model');
    printHelpLine('  --no-session        ', 'Disable session saving\n');
    printHelpHeading('Examples:');
    printHelpLine('  kodax -p "fix the bug in auth.ts"   ', '# Quick fix');
    printHelpLine('  kodax -p "generate tests" --effort medium', ' # With reasoning');
    printHelpLine('  kodax -p "task" -m openai --model gpt-5.4', ' # Provider + model override');
    printHelpLine('  kodax -p "task" --no-session        ', '# Stateless run');
    printHelpLine('  kodax --mode json "inspect auth flow"', ' # Structured JSONL output');
    printHelpLine('  kodax -p "task" -m anthropic --effort high', ' # Explicit provider selection\n');
  },
};

export const KODAX_CLI_SUBCOMMAND_NAMES = [
  'acp',
  'skill',
  'tools',
  'sessions',
  'constructed',
  'doctor',
  'daemon',
  'completion',
  'config',
  'integrations',
  'mcp',
  'extensions',
  'a2a',
  'sandbox',
  'setup',
  'auth',
  'memory',
  'execpolicy',
] as const;
const CLI_SUBCOMMAND_NAMES = new Set<string>(KODAX_CLI_SUBCOMMAND_NAMES);

export const KODAX_COMPLETION_ROOT_SUBCOMMANDS = [
  'setup',
  'auth',
  'acp',
  'skill',
  'tools',
  'sessions',
  'constructed',
  'doctor',
  'daemon',
  'completion',
  'config',
  'integrations',
  'mcp',
  'extensions',
  'a2a',
  'sandbox',
  'execpolicy',
] as const;
export const KODAX_EXEC_POLICY_SUBCOMMANDS = ['check'] as const;

function collectRepeatedOption(
  value: string,
  previous: string[] = [],
): string[] {
  return [...previous, value];
}

export function configureKodaXRootCommand(program: Command): Command {
  const configured = (
    program
      // Disable commander default help so the custom topic help can take over.
      .helpOption(false)
      .argument('[prompt...]', 'Prompt text for a single CLI run')
      .option('-h, --help [topic]', 'Show help, or detailed help for a topic')
      .option('-p, --print <text>', 'Print mode: run single task and exit')
      .option('--mode <mode>', 'Output mode: json', parseOutputModeOption)
      .option(
        '-c, --continue',
        'Continue most recent non-empty conversation in current directory',
      )
      .option(
        '-n, --new',
        HELP_NEW_SESSION,
      )
      .option(
        '-r, --resume [id-or-title]',
        'Resume session by ID or exact title (no value = open searchable session picker)',
      )
      .option('-m, --provider <name>', 'LLM provider')
      .option('--model <name>', 'Model override')
      .option('-t, --thinking', HELP_THINKING)
      .option(
        '--effort <level>',
        HELP_EFFORT,
        parseEffortOption,
      )
      .option(
        '--reasoning <mode>',
        'Reasoning mode: off, auto, quick, balanced, deep',
        parseReasoningModeOption,
      )
      .addOption(new Option('--agent-mode <mode>').argParser(parseAgentModeOption).hideHelp())
      .option('--work-mode <mode>', 'Session work mode: agent, coding (default), script', parseWorkModeOption)
      .option(
        '--repo-intelligence <mode>',
        HELP_REPO_INTELLIGENCE,
        parseRepoIntelligenceModeOption,
      )
      .option(
        '--repo-intelligence-trace',
        'Enable repo intelligence trace metadata/logging',
      )
      .option('-y, --auto', 'Backward-compat alias; no effect in non-REPL CLI')
      .option(
        '-s, --session <op>',
        HELP_SESSION,
      )
      .option(
        '--apply-session-cleanup',
        'Archive strictly matched empty ACP test sessions (with -s cleanup-acp)',
      )
      .option(
        '--extension <path>',
        'Load local extension module (.js/.mjs/.cjs/.ts/.mts/.cts)',
        collectRepeatedOption,
        [],
      )
      .option('--no-session', 'Disable session persistence (print mode only)')
      .option(
        '--max-iter <n>',
        'Max iterations (default: 200 from coding package)',
      )
      .allowUnknownOption(false)
      // Keep the root command executable even when subcommands like `skill` exist.
      .action(() => {})
  );
  configureKodaXExecPolicyCommand(configured);
  // Topic help is a root option, consumed before subcommand dispatch.
  // Stop before any nested action or argument validation can run.
  configured.hook('preSubcommand', async (root, command) => {
    if (root.opts().help === undefined) return;
    await prepareLazyIntegrationCommand(command);
    if (command.name() === 'auth' && command.commands.length === 0) (await loadProviderAuth()).configureProviderAuthCommand(root, command);
    let target = command;
    for (const name of root.args.slice(1)) {
      const child = target.commands.find(candidate => candidate.name() === name || candidate.aliases().includes(name));
      if (!child) break;
      target = child;
    }
    target.help();
  });
  return configured;
}

function showCliHelpTopic(topic: string): boolean {
  const helpFn = CLI_HELP_TOPICS[topic.toLowerCase()];
  if (helpFn) {
    helpFn();
    return true;
  }
  return false;
}

function showCliHelpTopics(): void {
  console.log(chalk.cyan('\nDetailed Help Topics:\n'));
  console.log(
    chalk.dim('  kodax -h acp        ') +
      'ACP server mode for editors and IDEs',
  );
  console.log(
    chalk.dim('  kodax -h sessions   ') +
      'Session management (-c, -r, -s options)',
  );
  console.log(
    chalk.dim('  kodax -h skill      ') +
      'Skill packaging and installation helpers',
  );
  console.log(
    chalk.dim('  kodax -h project    ') +
      'Project mode workflow across CLI and /project',
  );
  console.log(
    chalk.dim('  kodax -h auto       ') + 'Auto mode backward-compat alias',
  );
  console.log(chalk.dim('  kodax -h provider   ') + 'LLM provider options');
  console.log(
    chalk.dim('  kodax -h thinking   ') + 'Reasoning modes and depth control',
  );
  console.log(
    chalk.dim('  kodax -h print      ') + 'Print mode for scripting\n',
  );
}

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

function printAcpSubcommandHelp(name: string): boolean {
  if (name === 'serve') {
    console.log('Usage: kodax acp serve [options]');
    console.log();
    console.log('Run KodaX as a stdio ACP server for editors and IDEs.');
    console.log();
    console.log('Options:');
    console.log(
      '  --cwd <dir>                  Working directory exposed to ACP sessions',
    );
    console.log('  -m, --provider <name>        Provider to use');
    console.log('  --model <name>               Model override');
    console.log(
      '  --effort <level>             Reasoning effort: off, auto, low, medium, high, xhigh, max, or model-supported value',
    );
    console.log(
      '  -t, --thinking               Compatibility alias for --reasoning auto',
    );
    console.log(
      '  --reasoning <mode>           Reasoning mode: off, auto, quick, balanced, deep',
    );
    console.log(
      '  --repo-intelligence <mode>   Repo intelligence mode: auto, full, light, off',
    );
    console.log(
      '  --repo-intelligence-trace    Emit repo intelligence trace metadata/logging',
    );
    console.log('  --permission-mode <mode>     Initial permission mode');
    console.log(
      '  KODAX_ACP_LOG=<level>        stderr log level: off, error, info, debug',
    );
    return true;
  }

  return false;
}

function printSkillSubcommandHelp(name: string): boolean {
  if (name === 'init') {
    console.log('Usage: kodax skill init [options] <name>');
    console.log();
    console.log('Initialize a new skill scaffold.');
    console.log();
    console.log('Options:');
    console.log('  -d, --dest <dir>         Base skills directory');
    console.log('  --description <text>     Initial skill description');
    console.log(
      '  -f, --force              Allow writing into an existing target directory',
    );
    console.log('  --no-evals               Skip creating evals/evals.json');
    return true;
  }

  if (name === 'validate') {
    console.log('Usage: kodax skill validate <skillDir>');
    console.log();
    console.log('Validate a skill directory using builtin skill-creator.');
    return true;
  }

  if (name === 'eval') {
    console.log('Usage: kodax skill eval [options]');
    console.log();
    console.log(
      'Run end-to-end skill evals and write a benchmark/review workspace.',
    );
    console.log();
    console.log('Required Options:');
    console.log('  --skill-path <dir>       Skill directory to evaluate');
    console.log('  --evals <file>           Evals JSON file');
    console.log('  --workspace <dir>        Workspace output directory');
    console.log();
    console.log('Options:');
    console.log('  --provider <name>        Provider to use');
    console.log('  --model <name>           Model override');
    console.log('  --runs <n>               Runs per config');
    console.log('  --max-iter <n>           Max iterations per run');
    console.log('  --reasoning <mode>       Reasoning mode');
    console.log('  --cwd <dir>              Working directory for the runs');
    console.log(
      '  --configs <list>         Comma-separated configs, e.g. with_skill,without_skill',
    );
    console.log('  -o, --output <file>      Optional JSON summary output');
    return true;
  }

  if (name === 'grade') {
    console.log('Usage: kodax skill grade [options] <workspace>');
    console.log();
    console.log('Grade eval runs into grading.json files.');
    console.log();
    console.log('Options:');
    console.log('  --provider <name>        Provider to use');
    console.log('  --model <name>           Model override');
    console.log('  --reasoning <mode>       Reasoning mode');
    console.log('  --max-iter <n>           Max iterations per grading run');
    console.log(
      '  --configs <list>         Comma-separated configs, e.g. with_skill,without_skill',
    );
    console.log(
      '  --overwrite              Re-grade runs that already have grading.json',
    );
    return true;
  }

  if (name === 'analyze') {
    console.log('Usage: kodax skill analyze [options] <workspace>');
    console.log();
    console.log(
      'Analyze benchmark variance and write analysis.json + analysis.md.',
    );
    console.log();
    console.log('Options:');
    console.log('  --benchmark <file>       Optional benchmark.json path');
    console.log('  --output <file>          JSON output path');
    console.log('  --markdown <file>        Markdown output path');
    console.log(
      '  --skill-name <name>      Skill name if benchmark.json must be regenerated',
    );
    console.log('  --provider <name>        Provider to use');
    console.log('  --model <name>           Model override');
    console.log('  --reasoning <mode>       Reasoning mode');
    return true;
  }

  if (name === 'compare') {
    console.log('Usage: kodax skill compare [options] <workspace>');
    console.log();
    console.log('Blind-compare two configs across eval run pairs.');
    console.log();
    console.log('Options:');
    console.log(
      '  --config-a <name>        Primary config (default: with_skill)',
    );
    console.log(
      '  --config-b <name>        Baseline config (default: without_skill)',
    );
    console.log('  --output <file>          JSON output path');
    console.log('  --markdown <file>        Markdown output path');
    console.log('  --max-pairs <n>          Limit pairs per eval');
    console.log('  --provider <name>        Provider to use');
    console.log('  --model <name>           Model override');
    console.log('  --reasoning <mode>       Reasoning mode');
    return true;
  }

  if (name === 'package') {
    console.log('Usage: kodax skill package [options] <skillDir>');
    console.log();
    console.log('Package a skill directory as a .skill archive.');
    console.log();
    console.log('Options:');
    console.log('  -o, --output <file>      Output .skill file path');
    return true;
  }

  if (name === 'install') {
    console.log('Usage: kodax skill install [options] <input>');
    console.log();
    console.log(
      'Install a skill directory or .skill archive into a skills directory.',
    );
    console.log();
    console.log('Options:');
    console.log('  -d, --dest <dir>         Destination skills directory');
    console.log(
      '  -f, --force              Overwrite an existing target skill',
    );
    return true;
  }

  return false;
}

function showBasicHelp(): void {
  const providerNames = getAvailableProviderNames().join(', ');
  console.log('KodaX - Intelligent Coding Agent\n');
  console.log('Usage: kodax [options] [prompt]');
  console.log('       kodax "your task"');
  console.log('       kodax /command_name\n');
  console.log('Options:');
  console.log(
    '  -h, --help [TOPIC]      Show help, or detailed help for a topic',
  );
  console.log('  -p, --print TEXT        Print mode: run single task and exit');
  console.log(
    '  --mode json             Emit newline-delimited JSON events to stdout for scripts/CI',
  );
  console.log(
    '  -c, --continue          Continue most recent non-empty conversation',
  );
  console.log(
    '  -r, --resume [value]    Resume by ID or exact title (no value = searchable picker)',
  );
  console.log(
    '  -n, --new               Legacy no-op; current CLI already starts a fresh session by default',
  );
  console.log(`  -m, --provider NAME     LLM provider (${providerNames})`);
  process.stdout.write('  --work-mode MODE        Session work mode: agent, coding (default), script\n');
  console.log(
    '  --model NAME            Model override for the selected provider',
  );
  console.log(
    '  -t, --thinking          Compatibility alias for --reasoning auto',
  );
  console.log(
    '  --effort LEVEL          Reasoning effort: off, auto, low, medium, high, xhigh, max, or model-supported value',
  );
  console.log(
    '  --reasoning MODE        Compatibility mode: off, auto, quick, balanced, deep',
  );
  console.log(
    '  -y, --auto              Backward-compat alias; no effect in non-REPL CLI',
  );
  console.log(
    '  -s, --session OP        Legacy session operations: list, resume, delete <id>, delete-all, or raw session ID',
  );
  console.log(
    '  --no-session            Disable session persistence (print mode only)',
  );
  console.log(
    '  --max-iter N            Max iterations per session (default: 200)\n',
  );
  process.stdout.write(
    '  kodax setup             Configure provider/model metadata (never stores an API key)\n\n',
  );
  console.log('Help Topics (use -h <topic>):');
  console.log(
    '  acp, skill, sessions, project, auto, provider, thinking, print\n',
  );
  console.log('Interactive Commands (in REPL mode):');
  console.log('  /help, /h               Show all commands');
  console.log('  /exit, /quit            Exit interactive mode');
  console.log('  /clear                  Clear the conversation and continue in a new session');
  console.log('  /status                 Show session status');
  process.stdout.write('  /work-mode [agent|coding|script]  Select work mode while idle\n');
  console.log('  /mode [plan|accept-edits|auto|full-access]  Switch permission mode');
  console.log('  /project ...            Project workflow commands');
  console.log('  /sessions               List saved sessions\n');
  console.log('Examples:');
  console.log('  kodax                             # Enter interactive mode');
  process.stdout.write(
    '  kodax setup                       # Configure provider/model, then restart terminal\n',
  );
  console.log(
    '  kodax "create a component"        # Run single task (with session)',
  );
  console.log('  kodax acp serve                   # Start ACP stdio server');
  console.log('  kodax skill init my-skill         # Scaffold a new skill');
  console.log(
    '  kodax skill package ./my-skill    # Package a skill without starting the agent',
  );
  console.log(
    '  kodax -h project                 # Project mode workflow across CLI and REPL',
  );
  console.log(
    '  kodax -p "quick fix" --effort medium  # Quick task with reasoning',
  );
  console.log(
    '  kodax -c                          # Continue recent conversation',
  );
  console.log('  kodax -c "finish this"            # Continue with new task');
  console.log(
    '  kodax -r                          # Search and select a saved session',
  );
  console.log(
    '  kodax -r "Review runtime"         # Resume by unique exact title',
  );
  console.log(
    '  kodax -p "task" --model gpt-5.4   # Override model for a one-off run',
  );
  console.log(
    '  kodax -p "task" --no-session      # Run without saving session',
  );
  console.log(
    '  kodax -h sessions                 # Detailed help on sessions\n',
  );
}

async function loadResumableSessions(
  runtime: KodaXRuntime,
): Promise<SessionPickerItem[]> {
  return (await toKodaXProductClient(runtime).sessions.list({
    projectRoot: process.cwd(), scope: 'user', limit: Number.MAX_SAFE_INTEGER,
  })).filter(session => session.msgCount > 0);
}

function printProviderSetupCompletion(selection: {
  readonly provider: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly configPath: string;
}, credentialSource?: 'file'): void {
  process.stdout.write(
    `${chalk.green(`\nProvider setup saved: ${selection.provider}/${selection.model}`)}\n`,
  );
  process.stdout.write(`${chalk.dim(`Config: ${selection.configPath}`)}\n`);
  for (const line of providerSetupRestartInstructions({
    apiKeyEnv: selection.apiKeyEnv, credentialSource,
  })) {
    process.stdout.write(`  ${line}\n`);
  }
}

const INTERNAL_SANDBOX_STARTUP_RECOVERY_ARG = '__sandbox-startup-recovery';
const INTERNAL_SANDBOX_STARTUP_RECOVERY_ENV = 'KODAX_INTERNAL_SANDBOX_STARTUP_RECOVERY';
const INTERNAL_SANDBOX_STARTUP_REPORT_PREFIX = 'KODAX_SANDBOX_STARTUP_REPORT:';

async function prepareSetupSandboxReport(
  allowElevation = process.stdin.isTTY === true && process.stdout.isTTY === true,
): Promise<{
  readonly status: 'ready' | 'cancelled' | 'unavailable';
  readonly attempted: boolean;
  readonly lines: readonly string[];
}> {
  const { prepareSandboxRuntimeForSetup } = await loadSandboxRuntimeModule();
  const outcome = await prepareSandboxRuntimeForSetup({
    allowElevation,
  });
  const details = [
    ...outcome.guidance,
    ...outcome.doctor.diagnostics.map((diagnostic) => `Diagnostic: ${diagnostic}`),
    ...(outcome.error ? [`Setup result: ${outcome.error}`] : []),
    ...(outcome.status === 'unavailable'
      ? ['KodaX will use the normal permission policy; sandbox containment remains off until activated.']
      : []),
  ];
  return {
    status: outcome.status,
    attempted: outcome.attempted,
    lines: [...new Set(details)],
  };
}

interface InteractiveSandboxStartupInput {
  readonly platform: NodeJS.Platform;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
}

interface InteractiveSandboxStartupReport {
  readonly status: 'ready' | 'cancelled' | 'unavailable';
  readonly attempted: boolean;
  readonly lines: readonly string[];
}

function isInteractiveSandboxStartupReport(
  value: unknown,
): value is InteractiveSandboxStartupReport {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const report = value as Readonly<Record<string, unknown>>;
  return (
    (report.status === 'ready' || report.status === 'cancelled' || report.status === 'unavailable')
    && typeof report.attempted === 'boolean'
    && Array.isArray(report.lines)
    && report.lines.every((line: unknown) => typeof line === 'string')
  );
}

function parseInteractiveSandboxStartupReport(
  output: string,
): InteractiveSandboxStartupReport | undefined {
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line?.startsWith(INTERNAL_SANDBOX_STARTUP_REPORT_PREFIX)) continue;
    try {
      const parsed: unknown = JSON.parse(line.slice(INTERNAL_SANDBOX_STARTUP_REPORT_PREFIX.length));
      return isInteractiveSandboxStartupReport(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function interactiveSandboxStartupRecoveryLaunch(): {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
} {
  const bundled = process.env.KODAX_BUNDLED === 'true';
  const entry = bundled ? undefined : process.argv[1];
  if (!bundled && entry === undefined) {
    throw new Error('KodaX CLI entry path is unavailable for sandbox startup recovery.');
  }
  const args = [
    ...(entry === undefined
      ? []
      : daemonServeExecArgv(process.execArgv, entry.endsWith('.ts'))),
    ...(entry === undefined ? [] : [entry]),
    INTERNAL_SANDBOX_STARTUP_RECOVERY_ARG,
  ];
  const launch = prepareInternalNodeLaunch({
    args,
    env: {
      ...process.env,
      [INTERNAL_SANDBOX_STARTUP_RECOVERY_ENV]: '1',
    },
    isElectron: process.versions.electron !== undefined,
  });
  return { command: process.execPath, ...launch };
}

async function prepareInteractiveSandboxStartupInChild(
): Promise<InteractiveSandboxStartupReport> {
  let launch: ReturnType<typeof interactiveSandboxStartupRecoveryLaunch>;
  try {
    launch = interactiveSandboxStartupRecoveryLaunch();
  } catch (error: unknown) {
    return {
      status: 'unavailable',
      attempted: false,
      lines: [error instanceof Error ? error.message : String(error)],
    };
  }
  return await new Promise<InteractiveSandboxStartupReport>((resolve) => {
    execFile(
      launch.command,
      [...launch.args],
      {
        cwd: process.cwd(),
        env: launch.env,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const report = parseInteractiveSandboxStartupReport(stdout);
        if (report !== undefined) {
          resolve(report);
          return;
        }
        const detail = stderr.trim()
          || (error instanceof Error ? error.message : 'Sandbox startup recovery returned no report.');
        resolve({
          status: 'unavailable',
          attempted: true,
          lines: [
            `Sandbox startup recovery could not complete: ${detail}`,
            'KodaX will use the normal permission policy until the sandbox is activated.',
          ],
        });
      },
    );
  });
}

async function withInteractiveSandboxStartupProgress<T>(
  operation: () => Promise<T>,
  startupProgress?: CliStartupProgress,
): Promise<T> {
  const message = 'Preparing Windows sandbox; first repair may take a few minutes';
  const progress = startupProgress ?? createCliStartupProgress(message);
  if (startupProgress) progress.update(message);
  try {
    return await operation();
  } finally {
    if (!startupProgress) progress.stop();
  }
}

export async function prepareInteractiveSandboxStartup(
  input: InteractiveSandboxStartupInput,
  prepare: () => Promise<InteractiveSandboxStartupReport>,
  isSetupCurrent: () => boolean | Promise<boolean> = () => false,
  startupProgress?: CliStartupProgress,
): Promise<InteractiveSandboxStartupReport | undefined> {
  if (
    input.platform !== 'win32'
    || !input.stdinIsTTY
    || !input.stdoutIsTTY
  ) return undefined;
  if (await isSetupCurrent()) return undefined;
  return withInteractiveSandboxStartupProgress(prepare, startupProgress);
}

function reportInteractiveSandboxStartup(
  report: InteractiveSandboxStartupReport | undefined,
): void {
  if (report === undefined || (!report.attempted && report.status === 'ready')) return;
  const label = report.status === 'ready'
    ? chalk.green('ready')
    : report.status === 'cancelled'
      ? chalk.yellow('cancelled')
      : chalk.yellow('unavailable');
  process.stderr.write(`\nWindows sandbox startup recovery: [${label}]\n`);
  for (const line of report.lines) process.stderr.write(`  ${line}\n`);
  process.stderr.write('\n');
}

async function inspectSandboxReport(): Promise<{
  readonly ready: boolean;
  readonly platform: string;
  readonly version: string;
  readonly backend: string;
  readonly diagnostics: readonly string[];
  readonly guidance: readonly string[];
}> {
  const {
    doctorSandboxExecution,
    sandboxRuntimeCapability,
    sandboxSetupGuidance,
  } = await loadSandboxRuntimeModule();
  const doctor = await doctorSandboxExecution();
  return {
    ready: doctor.ready,
    platform: doctor.platform,
    version: doctor.version,
    backend: sandboxRuntimeCapability().backend,
    diagnostics: doctor.diagnostics,
    guidance: sandboxSetupGuidance(doctor),
  };
}

async function executeProviderSetup(
  input: { readonly customOnly?: boolean } = {},
): Promise<void> {
  process.stdout.write(`\n${renderSetupGuide()}\n\n`);
  const sandbox = await prepareSetupSandboxReport();
  const sandboxLabel = sandbox.status === 'ready'
    ? chalk.green('active')
    : sandbox.status === 'cancelled'
      ? chalk.yellow('cancelled')
      : chalk.yellow('not active');
  process.stdout.write(`Sandbox: [${sandboxLabel}]\n`);
  for (const line of sandbox.lines) process.stdout.write(`  ${line}\n`);
  process.stdout.write('\n');
  const initialized = initializeSetupConfiguration({
    validateA2A: parseA2AIntegrationDocument,
  });
  for (const file of initialized.files) {
    const marker =
      file.status === 'created'
        ? chalk.green('created')
        : file.status === 'invalid'
          ? chalk.red('invalid')
          : file.status === 'missing'
            ? chalk.yellow('missing')
            : chalk.dim('existing');
    process.stdout.write(`  [${marker}] ${file.path}\n`);
    if (file.diagnostic)
      process.stdout.write(`      ${chalk.red(file.diagnostic)}\n`);
  }
  process.stdout.write('\n');
  if (initialized.files.some((file) => file.status === 'invalid')) {
    process.stderr.write(
      `${chalk.red('Setup stopped: fix the invalid active configuration above, then run `kodax setup` again.')}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const result = await runProviderSetupWizard({ customOnly: input.customOnly });
  if (result.status === 'cancelled') {
    process.stdout.write(
      `${chalk.dim(
        'Provider setup cancelled. Configuration files remain initialized; run `kodax setup` when ready.',
      )}\n`,
    );
    return;
  }
  printProviderSetupCompletion(result.selection, result.credentialSource);
}

export function configureKodaXDaemonCommand(program: Command): Command {
  const daemonCommand = program
    .command('daemon')
    .description('Inspect and manage the local KodaX runtime daemon')
    .helpOption('-h, --help', 'Show daemon help');

  daemonCommand
    .command('start')
    .description('Start the runtime daemon in a detached background process')
    .addOption(removedHostProfileOption('kodax daemon start'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .option('-m, --provider <name>', 'Default provider for hosted runs')
    .option('--model <name>', 'Default model for hosted runs')
    .option(
      '--timeout-ms <n>',
      'Milliseconds to wait for daemon health',
      parseOptionalNonNegativeInt,
      5_000,
    )
    .option('--json', 'Output machine-readable JSON')
    .action(
      async (
        localOptions: {
          home?: string;
          provider?: string;
          model?: string;
          timeoutMs?: number;
          json?: boolean;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        await startDaemonCommand({
          ...resolveCliRuntimeDaemonLocation(options.home),
          provider: options.provider,
          model: options.model,
          timeoutMs: options.timeoutMs ?? 5_000,
          json: options.json === true,
        });
      },
    );

  daemonCommand
    .command('stop')
    .description('Stop a healthy runtime daemon')
    .addOption(removedHostProfileOption('kodax daemon stop'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .option(
      '--timeout-ms <n>',
      'Milliseconds to wait for daemon shutdown',
      parseOptionalNonNegativeInt,
      5_000,
    )
    .option(
      '--force',
      'Clean verified stale daemon ownership without killing unverified live processes',
    )
    .option('--json', 'Output machine-readable JSON')
    .action(
      async (subOpts: {
        home?: string;
        timeoutMs?: number;
        force?: boolean;
        json?: boolean;
      }) => {
        await stopDaemonCommand({
          ...daemonHostLocation(subOpts.home),
          timeoutMs: subOpts.timeoutMs ?? 5_000,
          force: subOpts.force === true,
          json: subOpts.json === true,
        });
      },
    );

  daemonCommand
    .command('restart')
    .description('Restart the runtime daemon')
    .addOption(removedHostProfileOption('kodax daemon restart'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .option('-m, --provider <name>', 'Default provider for hosted runs')
    .option('--model <name>', 'Default model for hosted runs')
    .option(
      '--timeout-ms <n>',
      'Milliseconds to wait for daemon shutdown/startup',
      parseOptionalNonNegativeInt,
      5_000,
    )
    .option('--json', 'Output machine-readable JSON')
    .action(
      async (
        localOptions: {
          home?: string;
          provider?: string;
          model?: string;
          timeoutMs?: number;
          json?: boolean;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        await restartDaemonCommand({
          ...daemonHostLocation(options.home),
          provider: options.provider,
          model: options.model,
          timeoutMs: options.timeoutMs ?? 5_000,
          json: options.json === true,
        });
      },
    );

  daemonCommand
    .command('logs')
    .description('Print the daemon log path and recent lines')
    .addOption(removedHostProfileOption('kodax daemon logs'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .option(
      '--lines <n>',
      'Number of log lines to print',
      parseOptionalNonNegativeInt,
      80,
    )
    .option('--json', 'Output machine-readable JSON')
    .action(
      async (subOpts: {
        home?: string;
        lines?: number;
        json?: boolean;
      }) => {
        await printDaemonLogs({
          ...daemonHostLocation(subOpts.home),
          lines: subOpts.lines ?? 80,
          json: subOpts.json === true,
        });
      },
    );

  daemonCommand
    .command('serve')
    .description('Run the runtime daemon host in the foreground')
    .addOption(removedHostProfileOption('kodax daemon serve'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .addOption(new Option('--config-home <dir>').hideHelp())
    .option('-m, --provider <name>', 'Default provider for hosted runs')
    .option('--model <name>', 'Default model for hosted runs')
    .option('--sessions-dir <dir>', 'Runtime session storage directory')
    .option(
      '--permission-timeout-ms <n>',
      'Permission request timeout',
      parseOptionalNonNegativeInt,
    )
    .option(
      '--user-input-timeout-ms <n>',
      'Ordinary-question timeout in milliseconds (default: 0, no deadline)',
      parseOptionalNonNegativeInt,
    )
    .addOption(
      new Option('--orphan-exit-ms <n>')
        .argParser(parseOptionalNonNegativeInt)
        .hideHelp(),
    )
    .action(
      async (
        localOptions: {
          home?: string;
          provider?: string;
          model?: string;
          configHome?: string;
          sessionsDir?: string;
          permissionTimeoutMs?: number;
          userInputTimeoutMs?: number;
          orphanExitMs?: number;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        await serveDaemonCommand({
          profile: RUNTIME_HOST_SLOT,
          ...resolveCliRuntimeDaemonLocation(options.home, options.configHome),
          provider: options.provider,
          model: options.model,
          sessionsDir: options.sessionsDir,
          permissionTimeoutMs: options.permissionTimeoutMs,
          userInputTimeoutMs: options.userInputTimeoutMs,
          orphanExitMs: options.orphanExitMs,
        });
      },
    );

  daemonCommand
    .command('status')
    .description('Inspect daemon state and endpoint health')
    .addOption(removedHostProfileOption('kodax daemon status'))
    .option(
      '--home <dir>',
      HELP_DAEMON_HOME,
    )
    .option('--json', 'Output machine-readable JSON')
    .action(
      async (subOpts: { home?: string; json?: boolean }) => {
        await printDaemonStatus({
          ...daemonHostLocation(subOpts.home),
          json: subOpts.json === true,
        });
      },
    );

  return daemonCommand;
}

export function configureKodaXSetupCommand(program: Command): Command {
  const setupCommand = program
    .command('setup')
    .description(
      'Initialize configuration and configure provider credentials',
    )
    .helpOption(
      '-h, --help',
      'Show the complete setup guide without changing files',
    )
    .option(
      '--custom',
      'Interactively configure a custom OpenAI/Anthropic-compatible provider',
    )
    .action((options: { readonly custom?: boolean }) =>
      executeProviderSetup({
        customOnly: options.custom === true,
      }),
    );
  setupCommand.addHelpText('after', () => `\n${renderSetupGuide()}\n`);
  return setupCommand;
}

export function showKodaXSetupHelpIfRequested(
  argv: readonly string[],
  setupCommand: Command,
): boolean {
  if (
    argv[0] !== 'setup' ||
    !argv.slice(1).some((arg) => arg === '-h' || arg === '--help')
  ) {
    return false;
  }
  setupCommand.outputHelp();
  return true;
}

/**
 * FEATURE_289 (v0.7.85) §3.4 — `kodax memory review-drain`.
 *
 * Foreground, synchronous drain of the persisted episode-review inbox.
 * The background drain processes at most 2 jobs per run and is never
 * awaited, so the accumulated backlog can only be cleared here: this
 * command loops the same `drainCodingMemoryReviewInbox` path the runtime
 * uses until a pass makes no progress (or `--max` is reached). The
 * production reviewer is auto-installed with the same binding as
 * run-substrate.ts startup.
 */
export function configureKodaXMemoryCommand(program: Command): Command {
  const memoryCommand = program
    .command('memory')
    .description('Inspect and maintain governed memory review')
    .action(() => {
      console.log(chalk.cyan('\nKodaX Memory\n'));
      console.log(chalk.bold('Commands:'));
      console.log(
        chalk.dim('  kodax memory review-drain [--max N]  ') +
          'Drain pending memory review jobs in the foreground',
      );
      console.log();
    });

  memoryCommand
    .command('review-drain')
    .description('Drain pending memory review jobs in the foreground')
    .option(
      '--max <n>',
      'Maximum number of review jobs to process (default: unbounded)',
      parseOptionalNonNegativeInt,
    )
    .action(
      async (
        localOptions: { max?: number; provider?: string; model?: string },
        command: Command,
      ) => {
        await runMemoryReviewDrain(
          mergeCommandOptionsWithGlobals(localOptions, command),
        );
      },
    );

  return memoryCommand;
}

async function runMemoryReviewDrain(input: {
  readonly max?: number;
  readonly provider?: string;
  readonly model?: string;
}): Promise<void> {
  const config = loadConfig();
  const providerOverride = input.provider ?? process.env.KODAX_PROVIDER;
  const providerName = resolveCliProviderSelection(
    input.provider,
    process.env.KODAX_PROVIDER,
    config.provider,
    KODAX_DEFAULT_PROVIDER,
  );
  const provider = resolveProvider(providerName);
  if (!provider.isConfigured()) {
    console.error(
      chalk.red(`\n[memory review-drain] provider is not configured: ${providerName}`),
    );
    console.error(
      chalk.dim('  Run `kodax setup` or pass --provider <name> with configured credentials.\n'),
    );
    process.exitCode = 1;
    return;
  }
  const model = resolveCliModelSelection(
    providerOverride,
    input.model,
    config.provider,
    config.model,
  );
  const cwd = process.cwd();
  const sessionId = await generateSessionId();
  const baseOptions: KodaXOptions = {
    provider: providerName,
    ...(model === undefined ? {} : { model }),
    session: { storage: new FileSessionStorage({ cwd }), scope: 'user' },
  };
  // Same production-reviewer binding as run-substrate.ts startup.
  const options = installProductionLearningReviewer(baseOptions, provider, model);
  const identity = deriveCodingMemoryIdentity(options, cwd, sessionId);
  const controller = createMemoryControlPlane({
    cwd,
    identity,
    projectDocs: [],
    discoverSkills: false,
  });

  console.log(chalk.cyan('\n[memory review-drain] draining pending memory review jobs'));
  console.log(
    chalk.dim(
      `  provider: ${providerName}${model === undefined ? '' : `, model: ${model}`}` +
        `, max: ${input.max === undefined ? 'unbounded' : input.max}`,
    ),
  );

  const totals = { reviewed: 0, discarded: 0, failed: 0, deferred: 0 };
  // Each pass is capped at the background-drain budget (2 entries), so
  // loop until a pass makes no progress. A pass with zero reviewed and zero
  // discarded terminates the loop: the remaining jobs are not completable
  // right now — deferred entries are in backoff / fenced / recovering, and
  // failed-only passes must NOT count as progress, because legacy v1
  // failures carry no backoff and would loop forever while burning judge
  // tokens. Re-run after the v2 backoff window to retry failures.
  for (;;) {
    const processed = totals.reviewed + totals.discarded + totals.failed;
    if (input.max !== undefined && processed >= input.max) break;
    const result = await drainCodingMemoryReviewInbox(
      options,
      identity,
      controller,
      sessionId,
    );
    if (result === undefined) {
      console.log(
        chalk.yellow('[memory review-drain] drain unavailable: reviewer or session storage missing.'),
      );
      break;
    }
    totals.reviewed += result.reviewed;
    totals.discarded += result.discarded;
    totals.failed += result.failed;
    totals.deferred += result.deferred;
    if (result.reviewed + result.discarded === 0) break;
  }
  console.log(chalk.cyan('\n[memory review-drain] summary'));
  console.log(`  reviewed : ${totals.reviewed}`);
  console.log(`  discarded: ${totals.discarded}`);
  console.log(`  failed   : ${totals.failed}`);
  console.log(`  deferred : ${totals.deferred}`);
  console.log();
  if (totals.failed > 0) {
    process.exitCode = 1;
  }
}

async function main(entryOptions: { readonly startupProgress?: CliStartupProgress } = {}) {
  const startupProgress = entryOptions.startupProgress
    ?? (isInteractiveCliStartup(process.argv.slice(2)) ? createCliStartupProgress('Starting KodaX') : undefined);
  try {
    await runCliMain(startupProgress);
  } finally {
    startupProgress?.stop();
  }
}

async function runCliMain(startupProgress?: CliStartupProgress) {
  const argv = process.argv.slice(2);
  if (
    argv[0] === 'setup' &&
    argv.slice(1).some((arg) => arg === '-h' || arg === '--help')
  ) {
    const helpProgram = new Command().name('kodax');
    const helpCommand = configureKodaXSetupCommand(helpProgram);
    showKodaXSetupHelpIfRequested(argv, helpCommand);
    return;
  }
  const isDaemonManagementCommand = argv[0] === 'daemon' && argv[1] !== 'serve';

  // FEATURE_208 (v0.7.45): strip dynamic-linker preload env vars
  // (LD_PRELOAD / DYLD_*) before anything spawns children or loads native
  // addons. Opt-out: KODAX_DISABLE_HARDENING=1. Debug-preserving (no
  // PR_SET_DUMPABLE). No-op on Windows.
  applyProcessHardening();
  // Daemon discovery checks process identities before the first frame; the
  // native helper answers in tens of milliseconds instead of PowerShell.
  if (process.platform === 'win32') {
    installWindowsProcessHelper(() => resolveWindowsSandboxV2Executable().path);
  }
  const kodaxHomeWarning = ignoredKodaXHomeWarning();
  if (kodaxHomeWarning !== undefined) process.stderr.write(`${kodaxHomeWarning}\n`);
  if (argv[0] === INTERNAL_SANDBOX_STARTUP_RECOVERY_ARG) {
    if (process.env[INTERNAL_SANDBOX_STARTUP_RECOVERY_ENV] !== '1') {
      throw new Error('Internal sandbox startup recovery is not available directly.');
    }
    delete process.env[INTERNAL_SANDBOX_STARTUP_RECOVERY_ENV];
    const report = await prepareSetupSandboxReport(true);
    process.stdout.write(
      `${INTERNAL_SANDBOX_STARTUP_REPORT_PREFIX}${JSON.stringify(report)}\n`,
    );
    return;
  }
  if (argv[0] === '__skill-tool') {
    if (!consumeInternalSkillDispatchFlag()) {
      throw new Error('Internal skill tool entry is not available directly.');
    }
    if (!isSkillCreatorDispatchAction(argv[1])) {
      throw new Error(`Unknown internal skill tool: ${argv[1] ?? '(missing)'}`);
    }
    await dispatchSkillCreatorTool(argv[1], argv.slice(2), {
      estimateTokens,
      runKodaX,
    });
    return;
  }
  if (argv[0] === '__asrt-broker') {
    if (process.platform === 'win32') {
      throw new Error('Windows legacy ASRT broker execution is retired; use the native v2 shell sandbox.');
    }
    process.exitCode = await (await loadSandboxRuntimeModule()).runAsrtBrokerProcess(argv[1]);
    return;
  }
  if (argv[0] === '__asrt-windows-network-broker') {
    if (!argv[1]) throw new Error('Missing Windows network broker request file.');
    process.exitCode = await (await loadSandboxRuntimeModule())
      .runAsrtWindowsNetworkBrokerProcess(argv[1]);
    return;
  }
  // FEATURE_209 (v0.7.45): activate tracing so Runner spans persist to
  // ~/.kodax/.traces/<traceId>.jsonl. FileTracingProcessor flushes per-trace
  // on completion, so completed traces are durable without the beforeExit
  // handler; that handler only flushes a trace still in flight when the event
  // loop drains naturally (it does NOT fire on process.exit()). Opt-out via
  // KODAX_TRACING=0.
  if (!isDaemonManagementCommand) {
    bootstrapTracing();
    process.once('beforeExit', () => {
      void shutdownTracing();
    });
  }

  const program = configureKodaXRootCommand(
    new Command()
      .name('kodax')
      .description('KodaX - Intelligent Coding Agent')
      .version(version),
  );
  configureLazyIntegrationCommands(program, {
    version,
    serveDaemonHost: (input) => serveDaemonCommand({
      profile: RUNTIME_HOST_SLOT,
      ...resolveCliRuntimeDaemonLocation(input.homeDir, KODAX_DIR),
      provider: input.provider,
      model: input.model,
    }),
  }, () => loadCliComponent('./integration-cli.js', () => import('./integration-cli.js')));

  configureKodaXSetupCommand(program);
  const auth = program.command('auth').description('Save API keys, login, inspect or revoke provider credentials');
  program.hook('preSubcommand', async (_parent, command) => {
    if (command === auth && auth.commands.length === 0) (await loadProviderAuth()).configureProviderAuthCommand(program, auth);
  });
  configureKodaXMemoryCommand(program);

  // ============== completion subcommand ==============
  program
    .command('completion')
    .description('Generate shell completion script')
    .argument('<shell>', 'Shell type: bash, zsh, or fish')
    .action((shell: string) => {
      const providerNames = getAvailableProviderNames().join(' ');
      const reasoningModes = 'off auto quick balanced deep';
      const effortModes = 'off auto low medium high xhigh max';
      const repoModes = 'auto full light off';
      const rootSubcommands = KODAX_COMPLETION_ROOT_SUBCOMMANDS.join(' ');
      const allOptions = [
        '-p',
        '-c',
        '-r',
        '-n',
        '-m',
        '-t',
        '-s',
        '-y',
        '-h',
        '--help',
        '--print',
        '--mode',
        '--continue',
        '--resume',
        '--new',
        '--provider',
        '--model',
        '--thinking',
        '--effort',
        '--reasoning',
        '--repo-intelligence',
        '--repo-intelligence-trace',
        '--auto',
        '--session',
        '--extension',
        '--no-session',
        '--max-iter',
        '--version',
        '--json',
        '--ping',
        '--cwd',
        '--permission-mode',
        '--dest',
        '--description',
        '--force',
        '--no-evals',
        '--skill-path',
        '--evals',
        '--workspace',
        '--config-a',
        '--config-b',
        '--output',
        '--apply',
        '--all',
        '--custom',
        '--pretty',
        '--trust-project-policy',
      ].join(' ');
      const skillSubcommands =
        'init validate eval grade analyze compare package install';
      const toolsSubcommands = 'list inspect revoke';
      const sessionsSubcommands = 'dedupe';
      const constructedSubcommands =
        'reset-self-modify-budget audit disable-self-modify rollback';
      const execPolicySubcommands = KODAX_EXEC_POLICY_SUBCOMMANDS.join(' ');

      if (shell === 'bash') {
        console.log(`# KodaX bash completion — add to ~/.bashrc:
#   eval "$(kodax completion bash)"
_kodax_complete() {
  local cur prev opts subcmds
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  subcmds="${rootSubcommands}"
  opts="${allOptions}"

  case "\${prev}" in
    --provider|-m) COMPREPLY=( $(compgen -W "${providerNames}" -- "\${cur}") ); return 0 ;;
    --mode) COMPREPLY=( $(compgen -W "json" -- "\${cur}") ); return 0 ;;
    --effort) COMPREPLY=( $(compgen -W "${effortModes}" -- "\${cur}") ); return 0 ;;
    --reasoning) COMPREPLY=( $(compgen -W "${reasoningModes}" -- "\${cur}") ); return 0 ;;
    --repo-intelligence) COMPREPLY=( $(compgen -W "${repoModes}" -- "\${cur}") ); return 0 ;;
    --session|-s) COMPREPLY=( $(compgen -W "list resume delete delete-all" -- "\${cur}") ); return 0 ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") ); return 0 ;;
    acp) COMPREPLY=( $(compgen -W "serve" -- "\${cur}") ); return 0 ;;
    daemon) COMPREPLY=( $(compgen -W "start stop restart status logs serve" -- "\${cur}") ); return 0 ;;
    skill) COMPREPLY=( $(compgen -W "${skillSubcommands}" -- "\${cur}") ); return 0 ;;
    tools) COMPREPLY=( $(compgen -W "${toolsSubcommands}" -- "\${cur}") ); return 0 ;;
    sessions) COMPREPLY=( $(compgen -W "${sessionsSubcommands}" -- "\${cur}") ); return 0 ;;
    constructed) COMPREPLY=( $(compgen -W "${constructedSubcommands}" -- "\${cur}") ); return 0 ;;
    config) COMPREPLY=( $(compgen -W "template paths" -- "\${cur}") ); return 0 ;;
    integrations) COMPREPLY=( $(compgen -W "status validate reload migrate" -- "\${cur}") ); return 0 ;;
    mcp) COMPREPLY=( $(compgen -W "list add remove" -- "\${cur}") ); return 0 ;;
    extensions) COMPREPLY=( $(compgen -W "list add remove reload" -- "\${cur}") ); return 0 ;;
    a2a) COMPREPLY=( $(compgen -W "list add remove test call expose serve" -- "\${cur}") ); return 0 ;;
    sandbox) COMPREPLY=( $(compgen -W "doctor setup" -- "\${cur}") ); return 0 ;;
    execpolicy) COMPREPLY=( $(compgen -W "${execPolicySubcommands}" -- "\${cur}") ); return 0 ;;
  esac

  if [[ "\${cur}" == -* ]]; then
    COMPREPLY=( $(compgen -W "\${opts}" -- "\${cur}") )
  elif [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${subcmds}" -- "\${cur}") )
  fi
}
complete -F _kodax_complete kodax`);
      } else if (shell === 'zsh') {
        console.log(`# KodaX zsh completion — add to ~/.zshrc:
#   eval "$(kodax completion zsh)"
_kodax() {
  local -a subcmds opts providers reasoning_modes agent_modes repo_modes
  subcmds=(${rootSubcommands})
  providers=(${providerNames.replace(/ /g, ' ')})
  reasoning_modes=(off auto quick balanced deep)
  effort_modes=(off auto low medium high xhigh max)
  repo_modes=(${repoModes})

  _arguments -C \\
    '-p[Print mode]+:text:' \\
    '--print+[Print mode]:text:' \\
    '--mode+[Output mode]:mode:(json)' \\
    '-c[Continue most recent non-empty conversation]' \\
    '--continue[Continue most recent non-empty conversation]' \\
    '-n[Start fresh session]' \\
    '--new[Start fresh session]' \\
    '-r[Resume session by ID or exact title]::id-or-title:' \\
    '--resume[Resume session by ID or exact title]::id-or-title:' \\
    '-m[LLM provider]+:provider:($providers)' \\
    '--provider+[LLM provider]:provider:($providers)' \\
    '--model+[Model override]:model:' \\
    '-t[Enable thinking]' \\
    '--thinking[Enable thinking]' \\
    '--effort+[Reasoning effort]:level:($effort_modes)' \\
    '--reasoning+[Compatibility reasoning mode]:mode:($reasoning_modes)' \\
    '--repo-intelligence+[Repo intelligence mode]:mode:($repo_modes)' \\
    '--repo-intelligence-trace[Enable repo intelligence trace]' \\
    '-s[Legacy session operation]+:operation:(list resume delete delete-all)' \\
    '--session+[Legacy session operation]:operation:(list resume delete delete-all)' \\
    '--extension+[Load local extension]:path:_files' \\
    '--no-session[Disable session persistence in print mode]' \\
    '--max-iter+[Max iterations]:n:' \\
    '--version[Show version]' \\
    '-h[Show help]::topic:' \\
    '--help[Show help]::topic:' \\
    '1:subcommand:($subcmds)' \\
    '*::arg:->args'
}
compdef _kodax kodax`);
      } else if (shell === 'fish') {
        console.log(`# KodaX fish completion — add to ~/.config/fish/completions/kodax.fish:
#   kodax completion fish > ~/.config/fish/completions/kodax.fish
complete -c kodax -n '__fish_use_subcommand' -a '${rootSubcommands}' -d 'Subcommands'
complete -c kodax -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish' -d 'Shell'
complete -c kodax -n '__fish_seen_subcommand_from acp' -a 'serve' -d 'ACP subcommand'
complete -c kodax -n '__fish_seen_subcommand_from daemon' -a 'start stop restart status logs serve' -d 'Daemon subcommand'
complete -c kodax -n '__fish_seen_subcommand_from skill' -a '${skillSubcommands}' -d 'Skill subcommand'
complete -c kodax -n '__fish_seen_subcommand_from tools' -a '${toolsSubcommands}' -d 'Tools subcommand'
complete -c kodax -n '__fish_seen_subcommand_from sessions' -a '${sessionsSubcommands}' -d 'Sessions subcommand'
complete -c kodax -n '__fish_seen_subcommand_from constructed' -a '${constructedSubcommands}' -d 'Constructed subcommand'
complete -c kodax -n '__fish_seen_subcommand_from config' -a 'template paths' -d 'Config subcommand'
complete -c kodax -n '__fish_seen_subcommand_from integrations' -a 'status validate reload migrate' -d 'Integration subcommand'
complete -c kodax -n '__fish_seen_subcommand_from mcp' -a 'list add remove' -d 'MCP subcommand'
complete -c kodax -n '__fish_seen_subcommand_from extensions' -a 'list add remove reload' -d 'Extension subcommand'
complete -c kodax -n '__fish_seen_subcommand_from a2a' -a 'list add remove test call expose serve' -d 'A2A subcommand'
complete -c kodax -n '__fish_seen_subcommand_from sandbox' -a 'doctor setup' -d 'Sandbox subcommand'
complete -c kodax -n '__fish_seen_subcommand_from execpolicy' -a '${execPolicySubcommands}' -d 'Exec Policy subcommand'
complete -c kodax -s h -l help -d 'Show help'
complete -c kodax -s p -l print -d 'Print mode' -r
complete -c kodax -l mode -d 'Output mode' -xa 'json'
complete -c kodax -s c -l continue -d 'Continue most recent conversation'
complete -c kodax -s n -l new -d 'Start fresh session'
complete -c kodax -s r -l resume -d 'Resume session by ID or exact title' -r
complete -c kodax -s m -l provider -d 'LLM provider' -xa '${providerNames}'
complete -c kodax -l model -d 'Model override' -r
complete -c kodax -s t -l thinking -d 'Enable thinking'
complete -c kodax -l effort -d 'Reasoning effort' -xa 'off auto low medium high xhigh max'
complete -c kodax -l reasoning -d 'Reasoning mode' -xa '${reasoningModes}'
complete -c kodax -l repo-intelligence -d 'Repo intelligence mode' -xa '${repoModes}'
complete -c kodax -l repo-intelligence-trace -d 'Enable repo intelligence trace'
complete -c kodax -s y -l auto -d 'Backward-compatible no-op'
complete -c kodax -s s -l session -d 'Legacy session operation' -xa 'list resume delete delete-all'
complete -c kodax -l extension -d 'Load local extension' -r
complete -c kodax -l no-session -d 'Disable session persistence in print mode'
complete -c kodax -l max-iter -d 'Max iterations' -r
complete -c kodax -l version -d 'Show version'`);
      } else {
        console.error(`Unknown shell: ${shell}. Supported: bash, zsh, fish`);
        process.exit(1);
      }
    });

  // ============== sessions subcommands ==============
  const sessionsCommand = program
    .command('sessions')
    .description('Manage saved KodaX sessions')
    .action(() => {
      console.log(chalk.cyan('\nKodaX Sessions\n'));
      console.log(chalk.bold('Commands:'));
      console.log(
        chalk.dim('  kodax sessions dedupe          ') +
          'Dry-run historical runner ghost cleanup',
      );
      console.log(
        chalk.dim('  kodax sessions dedupe --apply  ') +
          'Move uniquely matched runner ghosts to .dedupe-archive',
      );
      console.log(chalk.dim('\nLegacy:'));
      console.log(
        chalk.dim('  kodax -s list                  ') + 'List saved sessions',
      );
    });

  sessionsCommand
    .command('dedupe')
    .description(
      'Find and optionally move historical runner ghost session files',
    )
    .option(
      '--apply',
      'Move uniquely matched runner ghost files into .dedupe-archive',
    )
    .action(async (subOpts: { apply?: boolean }) => {
      const applied = subOpts.apply === true;
      const report = await dedupeSessions({ apply: applied });
      printSessionDedupeReport(report, applied);
    });

  // ============== doctor subcommand (FEATURE_204) ==============
  program
    .command('doctor')
    .description(
      'Print environment diagnostics (runtime, providers, session/trace disk usage)',
    )
    .option('--json', 'Output machine-readable JSON')
    .option('--inspect-storage <target.json>', 'Inspect one explicit storage target without modifying it')
    .option('--repair-storage <plan.json>', 'Apply an inspected offline storage repair plan, retaining original bytes')
    .option('--repair-candidate <file>', 'Complete recovery snapshot for offline storage repair')
    .option('--verify-storage <receipt.json>', 'Confirm an externally verified restored state before resuming access')
    .option('--writers-stopped', 'Acknowledge every shared CLI, Host and SDK writer has stopped')
    .option('--verified-current-state', 'Confirm the restored state and external effects have been independently verified')
    .option(
      '--ping',
      'Live-probe each configured provider (network + small token cost)',
    )
    .option(
      '--native-text',
      'Load and hash-check the trusted text native binding',
    )
    .action(async (opts: { json?: boolean; ping?: boolean; nativeText?: boolean; inspectStorage?: string; repairStorage?: string;
      repairCandidate?: string; verifyStorage?: string; writersStopped?: boolean; verifiedCurrentState?: boolean }) => {
      if (opts.inspectStorage || opts.repairStorage || opts.verifyStorage || opts.repairCandidate || opts.writersStopped || opts.verifiedCurrentState) {
        const { runStorageRepairCli } = await loadCliComponent('./storage-repair-cli.js', () => import('./storage-repair-cli.js'));
        await runStorageRepairCli(opts); return;
      }
      const { runDoctor } = await loadCliComponent('./kodax_doctor.js', () => import('./kodax_doctor.js'));
      await runDoctor(version, Boolean(opts?.json), {
        ping: Boolean(opts?.ping),
        nativeText: Boolean(opts?.nativeText),
      });
    });

  configureKodaXDaemonCommand(program);

  const skillCommand = program
    .command('skill')
    .description('Built-in skill packaging and installation helpers')
    .helpOption('-h, --help', 'Show skill utility help');

  const acpCommand = program
    .command('acp')
    .description('Run KodaX as an ACP server for editors and IDEs')
    .helpOption('-h, --help', 'Show ACP server help');

  acpCommand
    .command('serve')
    .description('Run the ACP stdio server')
    .option('--cwd <dir>', 'Working directory exposed to ACP sessions')
    .option('-m, --provider <name>', 'Provider to use')
    .option('--model <name>', 'Model override')
    // prettier-ignore
    .option('--effort <level>', HELP_EFFORT, parseEffortOption)
    .option('-t, --thinking', HELP_THINKING)
    .option(
      '--reasoning <mode>',
      'Reasoning mode: off, auto, quick, balanced, deep',
      parseReasoningModeOption,
    )
    .option(
      '--repo-intelligence <mode>',
      HELP_REPO_INTELLIGENCE,
      parseRepoIntelligenceModeOption,
    )
    .option(
      '--repo-intelligence-trace',
      'Enable repo intelligence trace metadata/logging',
    )
    .option(
      '--permission-mode <mode>',
      'Initial permission mode',
      parsePermissionModeOption,
      'accept-edits',
    )
    .action(
      async (
        localOptions: {
          cwd?: string;
          provider?: string;
          model?: string;
          effort?: string;
          thinking?: boolean;
          reasoning?: KodaXReasoningMode;
          repoIntelligence?: string;
          repoIntelligenceTrace?: boolean;
          permissionMode?: AcpPermissionMode;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        if (
          typeof options.repoIntelligence === 'string' &&
          options.repoIntelligence.trim()
        ) {
          process.env.KODAX_REPO_INTELLIGENCE = options.repoIntelligence.trim();
        }
        if (options.repoIntelligenceTrace === true) {
          process.env.KODAX_REPO_INTELLIGENCE_TRACE = '1';
        }
        const { runAcpServer } = await loadCliComponent('./acp_server.js', () => import('./acp_server.js'));
        await runAcpServer({
          cwd: options.cwd,
          provider: options.provider,
          model: options.model,
          effort: options.effort,
          thinking: options.thinking,
          reasoningMode: options.reasoning,
          permissionMode: options.permissionMode,
          agentVersion: version,
        });
      },
    );

  skillCommand
    .command('init <name>')
    .description('Initialize a new skill scaffold')
    .option('-d, --dest <dir>', 'Base skills directory')
    .option('--description <text>', 'Initial skill description')
    .option('-f, --force', 'Allow writing into an existing target directory')
    .option('--no-evals', 'Skip creating evals/evals.json')
    .action(
      async (
        name: string,
        subcommandOptions: {
          dest?: string;
          description?: string;
          force?: boolean;
          evals?: boolean;
        },
      ) => {
        const args = [name];
        if (subcommandOptions.dest) {
          args.push('--dest', subcommandOptions.dest);
        }
        if (subcommandOptions.description) {
          args.push('--description', subcommandOptions.description);
        }
        if (subcommandOptions.force) {
          args.push('--force');
        }
        if (subcommandOptions.evals === false) {
          args.push('--no-evals');
        }
        await runSkillCreatorTool('init', args);
      },
    );

  skillCommand
    .command('validate <skillDir>')
    .description('Validate a skill directory using builtin skill-creator')
    .action(async (skillDir: string) => {
      await runSkillCreatorTool('validate', [skillDir]);
    });

  skillCommand
    .command('eval')
    .description(
      'Run end-to-end skill evals and write a benchmark/review workspace',
    )
    .requiredOption('--skill-path <dir>', 'Skill directory to evaluate')
    .requiredOption('--evals <file>', 'Evals JSON file')
    .requiredOption('--workspace <dir>', 'Workspace output directory')
    .option('--provider <name>', 'Provider to use')
    .option('--model <name>', 'Model override')
    .option('--runs <n>', 'Runs per config')
    .option('--max-iter <n>', 'Max iterations per run')
    .option('--reasoning <mode>', 'Reasoning mode', parseReasoningModeOption)
    .option('--cwd <dir>', 'Working directory for the runs')
    .option(
      '--configs <list>',
      'Comma-separated configs, e.g. with_skill,without_skill',
    )
    .option('-o, --output <file>', 'Optional JSON summary output')
    .action(
      async (
        localOptions: {
          skillPath: string;
          evals: string;
          workspace: string;
          provider?: string;
          model?: string;
          runs?: string;
          maxIter?: string;
          reasoning?: string;
          cwd?: string;
          configs?: string;
          output?: string;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        const args = [
          '--skill-path',
          options.skillPath,
          '--evals',
          options.evals,
          '--workspace',
          options.workspace,
        ];
        if (options.provider) {
          args.push('--provider', options.provider);
        }
        if (options.model) {
          args.push('--model', options.model);
        }
        if (options.runs) {
          args.push('--runs', options.runs);
        }
        if (options.maxIter) {
          args.push('--max-iter', options.maxIter);
        }
        if (options.reasoning) {
          args.push('--reasoning', options.reasoning);
        }
        if (options.cwd) {
          args.push('--cwd', options.cwd);
        }
        if (options.configs) {
          args.push('--configs', options.configs);
        }
        if (options.output) {
          args.push('--output', options.output);
        }
        await runSkillCreatorTool('eval', args);
      },
    );

  skillCommand
    .command('grade <workspace>')
    .description('Grade eval runs into grading.json files')
    .option('--provider <name>', 'Provider to use')
    .option('--model <name>', 'Model override')
    .option('--reasoning <mode>', 'Reasoning mode', parseReasoningModeOption)
    .option('--max-iter <n>', 'Max iterations per grading run')
    .option(
      '--configs <list>',
      'Comma-separated configs, e.g. with_skill,without_skill',
    )
    .option('--overwrite', 'Re-grade runs that already have grading.json')
    .action(
      async (
        workspace: string,
        localOptions: {
          provider?: string;
          model?: string;
          reasoning?: string;
          maxIter?: string;
          configs?: string;
          overwrite?: boolean;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        const args = [workspace];
        if (options.provider) {
          args.push('--provider', options.provider);
        }
        if (options.model) {
          args.push('--model', options.model);
        }
        if (options.reasoning) {
          args.push('--reasoning', options.reasoning);
        }
        if (options.maxIter) {
          args.push('--max-iter', options.maxIter);
        }
        if (options.configs) {
          args.push('--configs', options.configs);
        }
        if (options.overwrite) {
          args.push('--overwrite');
        }
        await runSkillCreatorTool('grade', args);
      },
    );

  skillCommand
    .command('analyze <workspace>')
    .description('Analyze benchmark variance and write analysis artifacts')
    .option('--benchmark <file>', 'Optional benchmark.json path')
    .option('--output <file>', 'JSON output path')
    .option('--markdown <file>', 'Markdown output path')
    .option(
      '--skill-name <name>',
      'Skill name if benchmark.json must be regenerated',
    )
    .option('--provider <name>', 'Provider to use')
    .option('--model <name>', 'Model override')
    .option('--reasoning <mode>', 'Reasoning mode', parseReasoningModeOption)
    .action(
      async (
        workspace: string,
        localOptions: {
          benchmark?: string;
          output?: string;
          markdown?: string;
          skillName?: string;
          provider?: string;
          model?: string;
          reasoning?: string;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        const args = [workspace];
        if (options.benchmark) {
          args.push('--benchmark', options.benchmark);
        }
        if (options.output) {
          args.push('--output', options.output);
        }
        if (options.markdown) {
          args.push('--markdown', options.markdown);
        }
        if (options.skillName) {
          args.push('--skill-name', options.skillName);
        }
        if (options.provider) {
          args.push('--provider', options.provider);
        }
        if (options.model) {
          args.push('--model', options.model);
        }
        if (options.reasoning) {
          args.push('--reasoning', options.reasoning);
        }
        await runSkillCreatorTool('analyze', args);
      },
    );

  skillCommand
    .command('compare <workspace>')
    .description('Blind-compare two configs across eval run pairs')
    .option('--config-a <name>', 'Primary config', 'with_skill')
    .option('--config-b <name>', 'Baseline config', 'without_skill')
    .option('--output <file>', 'JSON output path')
    .option('--markdown <file>', 'Markdown output path')
    .option('--max-pairs <n>', 'Limit pairs per eval')
    .option('--provider <name>', 'Provider to use')
    .option('--model <name>', 'Model override')
    .option('--reasoning <mode>', 'Reasoning mode', parseReasoningModeOption)
    .action(
      async (
        workspace: string,
        localOptions: {
          configA: string;
          configB: string;
          output?: string;
          markdown?: string;
          maxPairs?: string;
          provider?: string;
          model?: string;
          reasoning?: string;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        const args = [
          workspace,
          '--config-a',
          options.configA,
          '--config-b',
          options.configB,
        ];
        if (options.output) {
          args.push('--output', options.output);
        }
        if (options.markdown) {
          args.push('--markdown', options.markdown);
        }
        if (options.maxPairs) {
          args.push('--max-pairs', options.maxPairs);
        }
        if (options.provider) {
          args.push('--provider', options.provider);
        }
        if (options.model) {
          args.push('--model', options.model);
        }
        if (options.reasoning) {
          args.push('--reasoning', options.reasoning);
        }
        await runSkillCreatorTool('compare', args);
      },
    );

  skillCommand
    .command('package <skillDir>')
    .description('Package a skill directory as a .skill archive')
    .option('-o, --output <file>', 'Output .skill file path')
    .action(
      async (skillDir: string, subcommandOptions: { output?: string }) => {
        const args = [skillDir];
        if (subcommandOptions.output) {
          args.push('--output', subcommandOptions.output);
        }
        await runSkillCreatorTool('package', args);
      },
    );

  skillCommand
    .command('install <input>')
    .description(
      'Install a skill directory or .skill archive into a skills directory',
    )
    .option('-d, --dest <dir>', 'Destination skills directory')
    .option('-f, --force', 'Overwrite an existing target skill')
    .action(
      async (
        input: string,
        subcommandOptions: { dest?: string; force?: boolean },
      ) => {
        const args = [input];
        if (subcommandOptions.dest) {
          args.push('--dest', subcommandOptions.dest);
        }
        if (subcommandOptions.force) {
          args.push('--force');
        }
        await runSkillCreatorTool('install', args);
      },
    );

  if (argv[0] === 'skill') {
    if (argv.length === 1 || argv[1] === '-h' || argv[1] === '--help') {
      console.log(skillCommand.helpInformation());
      return;
    }

    const skillSubcommand = argv[1];
    if (skillSubcommand && (argv.includes('-h') || argv.includes('--help'))) {
      if (printSkillSubcommandHelp(skillSubcommand)) {
        return;
      }
    }
  }

  if (argv[0] === 'acp') {
    if (argv.length === 1 || argv[1] === '-h' || argv[1] === '--help') {
      console.log(acpCommand.helpInformation());
      return;
    }

    const acpSubcommand = argv[1];
    if (acpSubcommand && (argv.includes('-h') || argv.includes('--help'))) {
      if (printAcpSubcommandHelp(acpSubcommand)) {
        return;
      }
    }
  }

  // ============== tools subcommand (constructed-tool inventory) ==============
  // Lifecycle helpers for constructed tools — list / inspect / revoke.
  // Activate is intentionally NOT exposed here (must originate from the
  // REPL where a dialog can solicit user approval; see DD §14.5.4).
  const toolsCommand = program
    .command('tools')
    .description('Inspect and manage constructed tools (FEATURE_088, v0.7.28)')
    .helpOption('-h, --help', 'Show tools subcommand help');

  toolsCommand
    .command('list')
    .description('List constructed tools registered in the current workspace')
    .option('--all', 'Also list builtin / extension tools')
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (subOpts: { all?: boolean; cwd?: string }) => {
      const { runToolsList } = await import('./constructed_cli.js');
      await runToolsList({
        all: subOpts.all,
        cwd: subOpts.cwd ?? process.cwd(),
      });
    });

  toolsCommand
    .command('inspect <spec>')
    .description(
      "Print an artifact manifest. <spec> is '<name>' (active) or '<name>@<version>'.",
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (spec: string, subOpts: { cwd?: string }) => {
      const { runToolsInspect } = await import('./constructed_cli.js');
      await runToolsInspect(spec, { cwd: subOpts.cwd ?? process.cwd() });
    });

  toolsCommand
    .command('revoke <spec>')
    .description(
      "Revoke a constructed tool. <spec> must be '<name>@<version>'.",
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (spec: string, subOpts: { cwd?: string }) => {
      const { runToolsRevoke } = await import('./constructed_cli.js');
      await runToolsRevoke(spec, { cwd: subOpts.cwd ?? process.cwd() });
    });

  // ============== constructed subcommand (FEATURE_090, v0.7.32) ==============
  // Self-modify lifecycle helpers for constructed agents — separate
  // command group from `kodax tools` because the surface targets
  // agent governance (budget reset, rollback, audit, disable), not
  // tool inventory. Activate is intentionally NOT exposed here for
  // the same reason as tools — must originate from the REPL where a
  // dialog can render the diff + LLM summary and solicit user
  // approval.
  const constructedCommand = program
    .command('constructed')
    .description(
      'Manage the self-modify lifecycle of constructed agents (FEATURE_090, v0.7.32)',
    )
    .helpOption('-h, --help', 'Show constructed subcommand help');

  constructedCommand
    .command('reset-self-modify-budget <name>')
    .description(
      'Reset the per-agent self-modify counter to zero. Use after a deliberate, audited decision to allow further self-modifications past the default cap. The reset is recorded in `.kodax/constructed/_audit.jsonl`.',
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (name: string, subOpts: { cwd?: string }) => {
      const { runResetSelfModifyBudget } = await import('./self_modify_cli.js');
      await runResetSelfModifyBudget(name, {
        cwd: subOpts.cwd ?? process.cwd(),
      });
    });

  constructedCommand
    .command('audit <name>')
    .description(
      'Print every recorded self-modify lifecycle event for the named agent (staged / activated / rejected / rolled-back / disabled / budget-reset). Read-only.',
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (name: string, subOpts: { cwd?: string }) => {
      const { runConstructedAudit } = await import('./self_modify_cli.js');
      await runConstructedAudit(name, { cwd: subOpts.cwd ?? process.cwd() });
    });

  constructedCommand
    .command('disable-self-modify <name>')
    .description(
      'Permanently disable self-modify for the named agent. There is NO re-enable command — to author further changes, stage a separately-named agent. The disable event is recorded in `.kodax/constructed/_audit.jsonl`.',
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (name: string, subOpts: { cwd?: string }) => {
      const { runDisableSelfModify } = await import('./self_modify_cli.js');
      await runDisableSelfModify(name, { cwd: subOpts.cwd ?? process.cwd() });
    });

  constructedCommand
    .command('rollback <name>')
    .description(
      'Roll the agent back to its previous active version. Revokes the current active manifest and re-registers the next-most-recent active version on disk. Re-runs admission against the rollback target so a target that no longer admits (e.g. system caps tightened) cannot be silently re-registered.',
    )
    .option(
      '--cwd <dir>',
      HELP_WORKSPACE_ROOT,
    )
    .action(async (name: string, subOpts: { cwd?: string }) => {
      const { runConstructedRollback } = await import('./self_modify_cli.js');
      await runConstructedRollback(name, { cwd: subOpts.cwd ?? process.cwd() });
    });

  // ============== constructed-tool direct dispatch ==============
  // BEFORE commander parses, intercept `kodax <constructed-tool-name> ...`
  // and dispatch to the registered handler. The detection bootstraps the
  // ConstructionRuntime and consults TOOL_REGISTRY — only fires when the
  // name matches an activated constructed tool. On no match we fall
  // through to commander, which preserves existing behavior (skill/acp/
  // help topics/REPL).
  if (
    argv.length > 0 &&
    argv[0] &&
    !argv[0].startsWith('-') &&
    !CLI_SUBCOMMAND_NAMES.has(argv[0])
  ) {
    const { detectConstructedToolDispatch, runConstructedToolDispatch } =
      await import('./constructed_cli.js');
    const dispatchTarget = await detectConstructedToolDispatch(
      argv,
      process.cwd(),
    );
    if (dispatchTarget) {
      await runConstructedToolDispatch(
        dispatchTarget,
        argv.slice(1),
        process.cwd(),
      );
      return;
    }
  }

  await program.parseAsync(process.argv);
  if (
    program.args[0] !== undefined &&
    CLI_SUBCOMMAND_NAMES.has(program.args[0])
  ) {
    return;
  }

  const opts = program.opts();
  // -h / --help [topic]: show basic help or a detailed help topic
  if (opts.help !== undefined) {
    if (typeof opts.help === 'string') {
      const topic = opts.help.toLowerCase();
      if (showCliHelpTopic(topic)) {
        return;
      }
      console.log(chalk.yellow(`\n[Unknown help topic: ${topic}]`));
      showCliHelpTopics();
      return;
    }
    // No topic specified: show basic help overview.
    showBasicHelp();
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
      extensionRequested:
        Array.isArray(opts.extension) && opts.extension.length > 0,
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
      ...(config.customProviders ?? []).map((provider) => provider.apiKeyEnv),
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
  const configWithExtensions = config as typeof config & {
    extensions?: string[];
  };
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
  const configuredExtensions = Array.isArray(configWithExtensions.extensions)
    ? configWithExtensions.extensions
        .filter(
          (value): value is string =>
            typeof value === 'string' && value.trim().length > 0,
        )
        .map((value) =>
          path.isAbsolute(value)
            ? value
            : path.resolve(path.dirname(KODAX_CONFIG_FILE), value),
        )
    : [];
  const cliExtensions = Array.isArray(opts.extension)
    ? opts.extension
        .filter(
          (value): value is string =>
            typeof value === 'string' && value.trim().length > 0,
        )
        .map((value) => path.resolve(value))
    : [];
  const discoveredExtensions = await discoverCliDefaultExtensions();
  const dedupedDiscoveredExtensions =
    await dedupeExtensionPathsByEntrypoint(discoveredExtensions);
  const dedupedConfiguredExtensions =
    await dedupeExtensionPathsByEntrypoint(configuredExtensions);
  const dedupedCliExtensions =
    await dedupeExtensionPathsByEntrypoint(cliExtensions);
  const configuredOnlyExtensions = await excludeExtensionPathsByEntrypoint(
    dedupedConfiguredExtensions,
    dedupedCliExtensions,
  );
  const discoveredOnlyExtensions = await excludeExtensionPathsByEntrypoint(
    dedupedDiscoveredExtensions,
    [...dedupedConfiguredExtensions, ...dedupedCliExtensions],
  );
  const activeExtensions = [
    ...discoveredOnlyExtensions,
    ...configuredOnlyExtensions,
    ...dedupedCliExtensions,
  ];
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
  // -y/--auto is kept for backward compatibility but has no effect in CLI.
  const options: CliOptions = {
    // Priority: CLI args > environment > config file > defaults.
    provider: selectedProvider,
    model: selectedModel,
    effort,
    thinking: reasoningMode !== 'off',
    reasoningMode,
    agentMode,
    ...(typeof opts.workMode === 'string' ? { workMode: parseWorkModeOption(opts.workMode) } : {}),
    outputMode,
    extensions: activeExtensions,
    session: sessionFlags.session,
    maxIter: parseOptionalNonNegativeInt(opts.maxIter),
    prompt: opts.print ? [opts.print] : program.args,
    continue: opts.continue ?? false,
    resume: opts.resume,
    noSession: sessionFlags.noSession,
    print: opts.print ? true : false,
  };
  // FEATURE_298 T27 — fixed Host: the CLI client owns no extension
  // runtime, integration hot reload, or A2A handle; the Host does.
  let cliRuntime: KodaXRuntime | undefined;
  const cliCredentials = (await import('./cli-provider-credentials.js')).createCliProviderCredentialAccess(config);
  const authorizeCli: KodaXClientHostAuthorization = cliCredentials.authorizeExecution;
  let shouldHardExitAfterInteractiveCleanup = false;
  const integrationEvents = createIntegrationEventBridge((message) =>
    console.error(chalk.dim(message)),
  );

  const getCliRuntime = async (): Promise<KodaXRuntime> => {
    if (cliRuntime !== undefined) return cliRuntime;
    // FEATURE_298 T27 — the product is fixed to the independent Host
    // (D01): interactive and print flows always start-or-attach the shared
    // daemon owner. The Host process owns extensions, configured MCP, and
    // the A2A plane; embedded construction remains a low-level SDK path
    // and is never a product fallback.
    cliRuntime = await ensureRecoveringKodaXRuntime({
      daemonLifecycle: 'interactive',
      requirements: { productClient: 1, sessionDrafts: 1, productExecutionAuthorization: 2, productActorAuthorization: 1, providerProbeAuthorization: 1, providerCredentialConnectionBinding: 1 },
      onStartupProgress: startupProgress === undefined ? undefined
        : (progress) => { startupProgress.update(cliStartupProgressMessage(progress)); },
      clientInfo: {
        name: 'kodax-cli',
        title: 'KodaX CLI',
        version,
        clientType: 'cli',
      },
      defaultProvider: options.provider,
      ...(options.model !== undefined ? { defaultModel: options.model } : {}),
    }, authorizeCli);
    return cliRuntime;
  };

  try {
    const isLegacySessionManagement =
      options.session === 'list' ||
      options.session === 'delete' ||
      options.session === 'delete-all' ||
      options.session === 'cleanup-acp' ||
      options.session?.startsWith('delete ');

    if (options.outputMode === 'json' && isLegacySessionManagement) {
      validateCliModeSelection(options, {
        resumeWithoutId: opts.resume === true,
      });
    }

    // Session list: show a bounded preview; bare -r provides searchable navigation.
    if (options.session === 'list') {
      const sessions = await loadResumableSessions(await getCliRuntime());
      const visible = sessions.slice(0, 50);
      const lines = visible.map((session) => {
        const surface = session.surface ? ` ${session.surface}` : '';
        return `  ${formatSessionTimestamp(session.lastMessageAt ?? session.createdAt)}  ${session.id} [${session.msgCount}]${surface} ${session.title}`;
      });
      if (sessions.length > visible.length) {
        lines.push(
          `  ... ${sessions.length - visible.length} more; use \`kodax -r\` to search and page.`,
        );
      }
      console.log(
        lines.length > 0
          ? `Sessions:\n${lines.join('\n')}`
          : 'No resumable sessions.',
      );
      return;
    }

    if (options.session === 'cleanup-acp') {
      const storage = new FileSessionStorage({ cwd: process.cwd() });
      const candidates = await findAcpPollutionCandidates(storage);
      console.log(
        `Matched ${candidates.length} empty ACP placeholder sessions in the current project.`,
      );
      for (const candidate of candidates.slice(0, 10)) {
        console.log(
          `  ${candidate.id}${candidate.createdAt ? ` ${candidate.createdAt}` : ''}`,
        );
      }
      if (candidates.length > 10)
        console.log(`  ... ${candidates.length - 10} more`);
      if (opts.applySessionCleanup !== true) {
        console.log(
          'Preview only. Re-run with --apply-session-cleanup to archive these sessions reversibly.',
        );
        return;
      }
      const archived = await archiveAcpPollutionCandidates(storage, candidates);
      console.log(
        `Archived ${archived.length} sessions. Use the session SDK unarchive operation to restore one.`,
      );
      return;
    }

    if (options.session === 'delete-all') {
      const storage = new FileSessionStorage();
      await storage.deleteAll();
      console.log('Deleted all sessions.');
      return;
    }

    const sessionOperation = options.session;
    if (
      sessionOperation === 'delete' ||
      sessionOperation?.startsWith('delete ')
    ) {
      const quotedId = sessionOperation.startsWith('delete ')
        ? sessionOperation.slice('delete '.length).trim()
        : undefined;
      const positionalId =
        sessionOperation === 'delete' ? options.prompt[0]?.trim() : undefined;
      const sessionId = quotedId || positionalId;
      if (!sessionId) {
        throw new Error(
          '`-s delete` requires a session id. Usage: kodax -s delete <id>',
        );
      }
      if (sessionOperation === 'delete' && options.prompt.length > 1) {
        throw new Error('`-s delete` accepts exactly one session id.');
      }
      const storage = new FileSessionStorage();
      await storage.delete(sessionId);
      console.log(`Deleted session: ${sessionId}`);
      return;
    }

    let userPrompt = options.prompt.join(' ');

    validateCliModeSelection(options, {
      resumeWithoutId: opts.resume === true,
    });

    let validatedResumeId: string | undefined;
    if (opts.resume === true) {
      const sessions = await loadResumableSessions(await getCliRuntime());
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
      const resumeClient = toKodaXProductClient(await getCliRuntime());
      startupProgress?.update('Loading session');
      let found = false;
      try {
        const target = await resumeClient.sessions.read(opts.resume);
        if (target.archived) throw new Error('Session is archived; unarchive it before resuming.');
        found = true;
        validatedResumeId = target.id;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('Session not found:')) throw error;
      }
      if (!found) {
        const titleMatches = findSessionTitleMatches(
          await loadResumableSessions(await getCliRuntime()),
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
      const target = await toKodaXProductClient(await getCliRuntime()).sessions.read(options.resume);
      if (target.archived) throw new Error('Session is archived; unarchive it before resuming.');
    }

    // FEATURE_298 T27 — fixed to the independent Host: the client never
    // constructs an embedded Runtime, so CLI --extension paths have no
    // embedded fallback. The Host owns the extension runtime, configured
    // MCP servers (with elicitation), and integration hot reload.
    if (dedupedCliExtensions.length > 0) {
      throw new Error(
        'CLI --extension paths cannot cross the daemon process boundary. ' +
          'Add the extension to the daemon profile config for this profile.',
      );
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
                await getCliRuntime(),
                {
                  ...kodaXOptions,
                  context: {
                    ...kodaXOptions.context,
                    taskSurface: 'cli',
                  },
                },
                prompt,
                authorizeCli,
              ),
          );
          if (commandPrompt) {
            const result = await runCliTaskViaClient(
              await getCliRuntime(),
              {
                ...kodaXOptions,
                context: {
                  ...kodaXOptions.context,
                  taskSurface: 'cli',
                },
              },
              commandPrompt,
              authorizeCli,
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

        const interactiveRuntime = await getCliRuntime();
        // A2A serving never blocks startup, so a failure is shown here instead.
        const a2aServingNotice = await readA2AServingNotice(interactiveRuntime);
        const interactiveClient = toKodaXProductClient(interactiveRuntime, authorizeCli);
        // FEATURE_298 T18 — resume selection reads the Host sessions face
        // (newest-first); the resolved id keeps the same-file local load.
        let interactiveKodaXOptions = kodaXOptions;
        if (!kodaXOptions.session?.id && (kodaXOptions.session?.resume === true || kodaXOptions.session?.autoResume === true)) {
          // Project-scoped like the storage scan it replaces (FEATURE_219
          // per-project layout): without projectRoot, -c in project B could
          // resume project A's newest session.
          const projectRoot = (await getGitRoot()) ?? process.cwd();
          const candidates = await interactiveClient.sessions.list({
            ...(projectRoot !== undefined ? { projectRoot } : {}),
            scope: 'user',
            limit: Number.MAX_SAFE_INTEGER,
          });
          const recent = candidates.find((session) => session.msgCount > 0);
          if (recent !== undefined) {
            interactiveKodaXOptions = {
              ...kodaXOptions,
              session: { ...kodaXOptions.session, id: recent.id, resume: undefined, autoResume: undefined },
            };
          }
        }
        const runtimeAutoModeControl =
          createReplRuntimeAutoModeControl(interactiveClient);

        const initialClientSettings = {
          ...(program.getOptionValueSource('provider') === 'cli' ? { provider: options.provider, model: options.model ?? null } : {}),
          ...(program.getOptionValueSource('model') === 'cli' ? { model: options.model ?? null } : {}),
          ...(program.getOptionValueSource('effort') === 'cli' ? { effort: options.effort ?? null } : {}),
          ...(program.getOptionValueSource('reasoning') === 'cli' || program.getOptionValueSource('thinking') === 'cli'
            ? { reasoningMode: options.reasoningMode, thinking: options.thinking } : {}),
          agentMode: 'ama' as const,
          ...(options.workMode !== undefined ? { workMode: options.workMode } : {}),
          ...(program.getOptionValueSource('maxIter') === 'cli' ? { maxIter: options.maxIter } : {}),
          ...(program.getOptionValueSource('repoIntelligence') === 'cli'
            ? { repoIntelligenceMode: parseRepoIntelligenceModeOption(opts.repoIntelligence) } : {}),
          ...(program.getOptionValueSource('repoIntelligenceTrace') === 'cli' ? { repoIntelligenceTrace: opts.repoIntelligenceTrace === true } : {}),
        };
        const interactiveOptions = {
          onBeforeRender: () => {
            startupProgress?.stop();
            if (a2aServingNotice !== undefined) {
              process.stderr.write(`\n${chalk.yellow('A2A serving notice:')} ${a2aServingNotice}\n\n`);
            }
          },
          initialClientSettings,
          provider: interactiveKodaXOptions.provider,
          model: interactiveKodaXOptions.model,
          effort: interactiveKodaXOptions.effort,
          thinking: interactiveKodaXOptions.thinking,
          reasoningMode: interactiveKodaXOptions.reasoningMode,
          agentMode: interactiveKodaXOptions.agentMode,
          workMode: interactiveKodaXOptions.workMode,
          maxIter: interactiveKodaXOptions.maxIter,
          sandbox: interactiveKodaXOptions.sandbox,
          extensionRuntime: interactiveKodaXOptions.extensionRuntime,
          session: interactiveKodaXOptions.session,
          storage: new FileSessionStorage({ cwd: process.cwd() }),
          runtimeAutoModeControl,
          getRuntimeStatus: () =>
            getInteractiveRuntimeStatus({
              runtime: interactiveRuntime,
              configHome: KODAX_DIR,
            }),
          validateSetupA2AConfig: parseA2AIntegrationDocument,
          prepareSetupSandbox: prepareSetupSandboxReport,
          inspectSandbox: inspectSandboxReport,
          learning: createReplLearningBinding(interactiveClient),
          // FEATURE_298 T36 — the Host owns the Memory plane; the UI names
          // the project root and presents/launches only.
          memory: (projectRoot: string) => interactiveClient.memory.forProject(projectRoot),
          // FEATURE_298 T22 — workflow run/control routes to the Host
          // manager (daemon client or in-process service alike).
          workflows: createCliWorkflowControl(interactiveClient),
          commandClient: interactiveClient.commands,
          listHostCommands: (workspaceRoot: string) => interactiveClient.catalog.commands(workspaceRoot),
          inspectExtensions: () => interactiveClient.catalog.extensions(),
          mcp: interactiveClient.mcp,
          providerCapabilities: interactiveClient.catalog,
          config: interactiveClient.config,
          catalog: interactiveClient.catalog,
          startReview: (input: Parameters<typeof interactiveClient.review.start>[0]) => interactiveClient.review.start(input),
          reviewAgentsLean: (input: Parameters<typeof interactiveClient.agents.reviewLean>[0]) => interactiveClient.agents.reviewLean(input),
          // FEATURE_298 T34 — goal persistence is Host-owned; the command
          // plane sends the session id and objective only.
          goal: {
            read: (sessionId: string) => interactiveClient.sessions.readGoal(sessionId),
            create: (input: { sessionId: string; objective: string; tokenBudget?: number }) =>
              interactiveClient.sessions.createGoal(input.sessionId, { objective: input.objective, ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}) }),
            pause: (sessionId: string) => interactiveClient.sessions.pauseGoal(sessionId),
            resume: (sessionId: string) => interactiveClient.sessions.resumeGoal(sessionId),
            clear: (sessionId: string) => interactiveClient.sessions.clearGoal(sessionId),
          },
          // FEATURE_298 T34 — session-command mutations are Host-owned; the
          // REPL sends ids/selectors and re-reads the session file the Host
          // wrote. deleteAll composes existing Host list + delete (no bulk RPC).
          sessionCommands: createCliSessionCommands(interactiveClient),
          // FEATURE_298 T17 — the client plane: Ink submits through the
          // Host input face, renders from the live session view, and stops
          // via run receipts. Works in-process and over the daemon face.
          clientPlane: createCliClientPlane(interactiveClient),
          // FEATURE_298 T34 — manual /compact replays the Host journal
          // through the compaction domain and persists there.
          compactSession: {
            compact: (input: { sessionId: string; customInstructions?: string }) =>
              interactiveClient.sessions.compact(input.sessionId, {
                ...(input.customInstructions !== undefined
                  ? { customInstructions: input.customInstructions }
                  : {}),
              }),
          },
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

    // No prompt + --print: show basic help and exit.
    if (!userPrompt && options.print) {
      showBasicHelp();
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
    const cliRuntime = await getCliRuntime();
    const result = await runCliTaskViaClient(cliRuntime, cliOptions, userPrompt, authorizeCli);
    emitJsonRunResultIfNeeded(options.outputMode, result);
  } finally {
    let credentialCloseError: unknown;
    const closeCredentials = async () => {
      try { await cliCredentials.close(); }
      catch (error) { credentialCloseError = error; }
    };
    if (shouldHardExitAfterInteractiveCleanup) {
      const runtime = cliRuntime;
      cliRuntime = undefined;
      await closeCredentials();
      await cleanupInteractiveProcessResources({
        closeRuntime: async () => runtime?.close(),
      });
    } else {
      // Non-interactive callers own their process and receive cleanup errors.
      await awaitLatestCodingMemoryReviewDrain(15_000);
      await closeCredentials();
      let runtimeCloseError: unknown;
      try {
        await cliRuntime?.close();
      } catch (error: unknown) {
        runtimeCloseError = error;
      }
      cliRuntime = undefined;
      await shutdownDefaultLspService();
      await cleanupRegisteredManagedChildren({ scope: 'current-owner', includeCurrentOwner: true });
      await shutdownTracing();
      if (runtimeCloseError !== undefined) throw runtimeCloseError;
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

/**
 * Entry Point Detection
 *
 * Determines if this module is being run as the main entry point.
 * This is necessary because:
 * 1. When run directly (e.g., `node dist/kodax_cli.js`), we should execute main()
 * 2. When imported for testing, we should NOT execute main()
 * 3. When imported by the lightweight bootstrap, we should NOT execute main()
 * 4. In a Bun standalone bundle, only the bootstrap owns process startup
 *
 * Detection logic:
 * - Direct execution: import.meta.url === pathToFileURL(process.argv[1]).href
 * Global/npm-link execution is owned by scripts/kodax-bin.cjs, which imports
 * the bootstrap and calls main() explicitly after optional resume routing.
 */
const scriptPath = process.argv[1];
const metaUrl = import.meta.url;
const scriptUrl = scriptPath ? pathToFileURL(scriptPath).href : '';

// Only direct execution owns automatic startup. Importers call main() explicitly.
export function shouldAutoStartCli(
  moduleUrl: string,
  entryUrl: string,
  bundled: boolean,
): boolean {
  return !bundled && moduleUrl === entryUrl;
}

const isMainModule = scriptPath && shouldAutoStartCli(
  metaUrl,
  scriptUrl,
  process.env.KODAX_BUNDLED === 'true',
);

if (isMainModule) {
  main().catch((e) => {
    console.error(chalk.red(`[Error] ${e.message}`));
    process.exit(1);
  });
}

// Export for testing
export { main };
