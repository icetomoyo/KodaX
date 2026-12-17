import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import {
  collectBundledSkillFiles,
  enforceSkillBoundary,
  getLoadedSkillFileBytes,
  hashLengthPrefixedParts,
  type ISkillRegistry,
  killChildProcessTree,
  readProcessStartIdentity,
  type RunnerToolCall,
  type Skill,
  SKILL_REVISION_FORMAT_VERSION,
  type SkillRevisionIdentity,
} from '@kodax-ai/agent';
import { KodaXShellSandboxBackend, KodaXShellSandboxObservation, KodaXShellSandboxProcessControl } from '@kodax-ai/coding';
import { rewriteWindowsGitSafeDirectoryArgv, windowsGitBrokerHelpersSource, windowsGitTrustRoots } from '../windows-git-sandbox.js';
import type { SandboxSetupErrorCode } from '../windows-elevated-setup.js';
import {
  TARGET_ARGV_BOOTSTRAP_BASE64,
  TARGET_ARGV_LOADER,
} from './child-scripts.js';

/** Module URL anchored at packages/host/{src,dist} regardless of sandbox/ nesting. */
export const SANDBOX_HOST_MODULE_URL = path.basename(path.dirname(fileURLToPath(import.meta.url))) === 'sandbox'
  ? new URL('../sandbox-runtime.js', import.meta.url).href
  : import.meta.url;

export { rewriteWindowsGitSafeDirectoryArgv, windowsGitTrustRoots };

export const KODAX_ASRT_VERSION = '0.0.65';

const WINDOWS_LEGACY_ASRT_FILESYSTEM_BACKEND_RETIRED =
  'Windows ASRT filesystem/workspace-session execution is retired; use the native v2 shell sandbox.';

export function rejectWindowsLegacyAsrtFilesystemBackend(): void {
  if (process.platform === 'win32') {
    throw new Error(WINDOWS_LEGACY_ASRT_FILESYSTEM_BACKEND_RETIRED);
  }
}

// The CLI imports this module only for sandbox commands/cleanup. Keep ASRT
// behind that module boundary while preserving ordinary static bindings once
// the sandbox runtime itself is initialized.
export const {
  SandboxManager,
  getSrtWinPath,
  getWindowsSandboxUserStatus,
  resolveSrtWin,
} = await import('@anthropic-ai/sandbox-runtime');

export interface SandboxRuntimeDoctorResult {
  readonly ready: boolean;
  readonly platform: NodeJS.Platform;
  readonly version: string;
  readonly diagnostics: readonly string[];
  readonly setupRequired: boolean;
}

export interface ExpectedSkillRevision {
  readonly revision: string;
  readonly identity: SkillRevisionIdentity;
}

export interface CreateSkillScriptRunnerInput {
  readonly registry: ISkillRegistry;
  readonly admissions: Readonly<Record<string, readonly string[]>>;
  readonly snapshotRoot: string;
  readonly workspaceAccess: 'none' | 'read' | 'write';
  readonly workspaceByteLimit?: number;
  readonly network:
    | { readonly mode: 'deny' }
    | { readonly mode: 'allowlist'; readonly origins: readonly string[] };
  /** Verified Skill snapshots keyed by skill name to avoid re-resolving by name (FEATURE_344). */
  readonly pinnedSkills?: ReadonlyMap<string, Skill>;
  /** Expected revisions keyed by skill name to verify copied snapshot bytes against post-resolve drift (FEATURE_344). */
  readonly expectedRevisions?: ReadonlyMap<string, ExpectedSkillRevision>;
}

interface AdmittedScript {
  readonly skill: string;
  readonly relativePath: string;
  readonly snapshotPath: string;
}

export interface SandboxEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface SandboxBrokerRequest {
  readonly config: SandboxRuntimeConfig;
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly endpoints: readonly SandboxEndpoint[];
  readonly allowAllNetwork?: boolean;
  readonly bootstrapCommand?: string;
  readonly fallbackToNormalExecution?: boolean;
  readonly controlInvocationId?: string;
  readonly observationBackend?: KodaXShellSandboxBackend;
  readonly observationFile?: string;
  readonly targetStartedMarker?: string;
  readonly wrappedInvocation?: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly shell: boolean;
  };
}

export type SandboxBrokerControlObservation =
  | KodaXShellSandboxObservation
  | {
      readonly version: 1;
      readonly state: 'not_started';
      readonly diagnostic?: string;
    };

interface SandboxBrokerControlFrame {
  readonly version: 1;
  readonly invocationId: string;
  readonly observation: SandboxBrokerControlObservation;
}

export const SANDBOX_BROKER_REQUEST_MAX_BYTES = 1024 * 1024;

export const SANDBOX_BROKER_CONTROL_MAX_BYTES = 16 * 1024;

export interface WindowsNetworkBrokerRequest {
  readonly version: 1;
  readonly setupGenerationNonce: string;
  readonly config: SandboxRuntimeConfig;
  readonly cwd: string;
  readonly srtWinPath: string;
  readonly srtWinSha256: string;
  readonly controllerExecutable: string;
  readonly controllerSha256: string;
  readonly controllerProtocol: number;
  readonly expectedSandboxUserSid: string;
  readonly expectedSandboxGroupSid: string;
  readonly endpoints: readonly SandboxEndpoint[];
  readonly allowAllNetwork: boolean;
}

export interface WindowsNetworkBrokerState {
  readonly key: string;
  readonly requestFile: string;
  readonly started: Promise<void>;
  markStarted(): void;
  child?: ReturnType<typeof spawn>;
  exit?: Promise<WindowsNetworkBrokerExit>;
  stderrTail: Buffer;
  lastUsed: number;
  ready?: Promise<WindowsNetworkBrokerReady & { readonly ok: true }>;
  references: number;
  failed: boolean;
  stopRequested: boolean;
  stopping?: Promise<void>;
  idleTimer?: NodeJS.Timeout;
}

export function retireWindowsNetworkBrokerState(state: WindowsNetworkBrokerState): void {
  state.failed = true;
  if (windowsNetworkBrokers.get(state.key) === state) {
    windowsNetworkBrokers.delete(state.key);
  }
}

export function setWindowsNetworkBrokerReferenced(
  state: WindowsNetworkBrokerState,
  referenced: boolean,
): void {
  const child = state.child;
  if (child === undefined) return;
  if (referenced) child.ref();
  else child.unref();
  const handles = new Set<object>();
  for (const handle of [child.stdin, child.stderr, child.stdio[3]]) {
    if (handle !== null && handle !== undefined) handles.add(handle);
  }
  for (const handle of handles) {
    const update = Reflect.get(handle, referenced ? 'ref' : 'unref');
    if (typeof update === 'function') update.call(handle);
  }
}

export interface WindowsNetworkBrokerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}

export interface WindowsNetworkBrokerLease {
  readonly ready: WindowsNetworkBrokerReady & { readonly ok: true };
  release(options?: { readonly retire?: boolean }): Promise<void>;
}

export type WindowsNetworkBrokerReady =
  | {
      readonly version: 1;
      readonly ok: true;
      readonly asrtExecutable: string;
      readonly asrtPrefixArgs: readonly string[];
      readonly asrtChildEnvironment: Readonly<Record<string, string>>;
      readonly sandboxUserSid: string;
      readonly sandboxGroupSid: string;
      readonly controllerPipe: string;
    }
  | {
      readonly version: 1;
      readonly ok: false;
      readonly error: string;
    };

export interface AsrtShellAgentHomeAccess {
  readonly read: readonly string[];
  readonly write: readonly string[];
  /** Review-only access must release its Windows ACL grant after this command. */
  readonly ephemeral?: boolean;
}

export interface AsrtShellSandboxSelection {
  /** Exact Agent Home paths admitted by the host permission review. */
  readonly agentHomeAccess?: AsrtShellAgentHomeAccess;
  /** Exact non-workspace paths admitted by the same host permission review. */
  readonly filesystemAccess?: {
    readonly read: readonly string[];
    readonly write: readonly string[];
  };
}

export interface CreateAsrtShellSandboxInput {
  readonly workspaceRoot: string;
  /** Exact Runtime-owned linked-worktree roots that share this workspace policy. */
  readonly additionalWorkspaceRoots?: () => readonly string[];
  /** Directories mounted read-only for this Session (denyWrite; readable on Windows). */
  readonly readOnlyRoots?: readonly string[];
  /** Existing trusted project Exec Policy from the Run admission snapshot. */
  readonly trustedProjectExecPolicyPath?: string;
  readonly shouldSandbox: (
    call: RunnerToolCall,
  ) => boolean | AsrtShellSandboxSelection
    | Promise<boolean | AsrtShellSandboxSelection>;
}

export function withAdditionalWorkspaceRoots(
  selection: boolean | AsrtShellSandboxSelection,
  roots: readonly string[],
): boolean | AsrtShellSandboxSelection {
  if (roots.length === 0) return selection;
  const normalizedRoots = [...new Set(roots.map((root) => path.resolve(root)))];
  const current = typeof selection === 'object'
    ? selection.filesystemAccess
    : undefined;
  return {
    ...(typeof selection === 'object' && selection.agentHomeAccess !== undefined
      ? { agentHomeAccess: selection.agentHomeAccess }
      : {}),
    filesystemAccess: {
      read: [...new Set([...(current?.read ?? []), ...normalizedRoots])],
      write: [...new Set([...(current?.write ?? []), ...normalizedRoots])],
    },
  };
}

export type KodaXSandboxNetworkPolicy =
  | { readonly mode: 'allow' }
  | { readonly mode: 'deny' }
  | { readonly mode: 'allowlist'; readonly origins: readonly string[] };

export interface KodaXSandboxFilesystemPolicy {
  /**
   * Read roots required by the command. ASRT permits ordinary reads by
   * default. POSIX denyRead roots remain authoritative beneath these roots.
   */
  readonly allowRead: readonly string[];
  /** The only roots in which the command may create, modify, or remove data. */
  readonly allowWrite: readonly string[];
  /**
   * Read-denied roots. POSIX backends enforce these before allowRead. The
   * Windows WRITE_RESTRICTED backend fails closed with `unsupported_policy`
   * before setup, DACL mutation, or target start when this list is non-empty.
   */
  readonly denyRead?: readonly string[];
  /** Write-denied roots; denyWrite takes precedence over allowWrite. */
  readonly denyWrite?: readonly string[];
}

export interface KodaXSandboxRunInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly filesystem: KodaXSandboxFilesystemPolicy;
  readonly network?: KodaXSandboxNetworkPolicy;
  /** Defaults to the host process environment; set false for a minimal bootstrap environment. */
  readonly inheritEnvironment?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export type KodaXSandboxRunResult =
  | {
    readonly status: 'completed';
    readonly sandboxed: true;
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  }
  | {
    readonly status: 'unavailable';
    readonly sandboxed: false;
    readonly doctor: SandboxRuntimeDoctorResult;
    readonly reason?: 'doctor_not_ready' | 'backend_launch_failed' | 'unsupported_policy';
    readonly diagnostic?: string;
  }
  | {
    readonly status: 'execution_uncertain';
    readonly sandboxed: false;
    readonly reason: 'attestation_failed';
    readonly diagnostic: string;
    readonly doctor: SandboxRuntimeDoctorResult;
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  };

export interface SandboxSetupOutcome {
  readonly status: 'ready' | 'cancelled' | 'unavailable';
  readonly attempted: boolean;
  readonly doctor: SandboxRuntimeDoctorResult;
  readonly guidance: readonly string[];
  readonly error?: string;
  /** Present with `error`: a stable code for the failure. */
  readonly code?: SandboxSetupErrorCode;
}

export interface KodaXSandboxCapability {
  readonly version: 11;
  readonly asrtVersion: string;
  readonly platform: NodeJS.Platform;
  readonly backend: 'windows-restricted-user' | 'macos-seatbelt' | 'linux-bubblewrap' | 'unsupported';
  readonly genericCommandExecution: true;
  readonly controls: readonly ['filesystem', 'network', 'environment', 'timeout', 'output'];
  readonly ordinaryCallsTriggerSetup: false;
  readonly setupMayElevate: boolean;
  readonly unavailableBehavior: 'structured-no-execution';
  readonly permissionFallback: 'normal-permission-policy';
  /**
   * Marker field (v4, non-versioned): Windows sandboxed git trusts exactly the
   * session-authorized repo roots through per-exec `safe.directory` env entries.
   * A daemon that reports `sandboxRuntime` without this field predates that
   * behavior; clients surface a restart diagnostic instead of failing the gate.
   */
  readonly gitSafeDirectory: 'authorized-repo-roots';
  readonly delayedEffectDrainRecovery: 'automatic';
  readonly sameBootAclRecovery: 'sandbox-user-process-probe';
  readonly trustedTextAuthority: 'host-transaction';
  readonly windowsShellAuthority: 'native-token-job-v2';
  readonly commandLifetimeFilesystemLease: false;
}

export function sandboxRuntimeCapability(): KodaXSandboxCapability {
  const backend = process.platform === 'win32'
    ? 'windows-restricted-user'
    : process.platform === 'darwin'
      ? 'macos-seatbelt'
      : process.platform === 'linux'
        ? 'linux-bubblewrap'
        : 'unsupported';
  return {
    version: 11,
    asrtVersion: KODAX_ASRT_VERSION,
    platform: process.platform,
    backend,
    genericCommandExecution: true,
    controls: ['filesystem', 'network', 'environment', 'timeout', 'output'],
    ordinaryCallsTriggerSetup: false,
    setupMayElevate: process.platform === 'win32',
    unavailableBehavior: 'structured-no-execution',
    permissionFallback: 'normal-permission-policy',
    gitSafeDirectory: 'authorized-repo-roots',
    delayedEffectDrainRecovery: 'automatic',
    sameBootAclRecovery: 'sandbox-user-process-probe',
    trustedTextAuthority: 'host-transaction',
    windowsShellAuthority: 'native-token-job-v2',
    commandLifetimeFilesystemLease: false,
  };
}

export const MAX_OUTPUT_BYTES = 1_048_576;

export const SCRIPT_TIMEOUT_MS = 120_000;

export const WINDOWS_V2_LAUNCH_TIMEOUT_MS = 30_000;

export const WINDOWS_V2_LAUNCH_PHASE_TIMEOUT_MS = 15_000;

export const windowsNetworkBrokers = new Map<string, WindowsNetworkBrokerState>();

export const windowsNetworkBrokerLiveStates = new Set<WindowsNetworkBrokerState>();

export const WINDOWS_NETWORK_BROKER_IDLE_GRACE_MS = 1_000;

let windowsNetworkBrokerUseSequence = 0;

export function touchWindowsNetworkBroker(state: WindowsNetworkBrokerState): void {
  windowsNetworkBrokerUseSequence += 1;
  state.lastUsed = windowsNetworkBrokerUseSequence;
}

export const moduleRequire = createRequire(import.meta.url);

export const ASRT_MODULE_URL = process.env.KODAX_BUNDLED === 'true'
  ? undefined
  : pathToFileURL(moduleRequire.resolve('@anthropic-ai/sandbox-runtime')).href;

export const WORKSPACE_SHELL_LEGACY_HOME_DENY_PATHS = [
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.kodax', '.agents',
  '.codex', '.claude', '.gemini', '.direnv', '.terraform.d',
  path.join('.cargo', 'credentials.toml'),
  path.join('.config', 'gcloud'),
  path.join('.config', 'gh'),
  path.join('.config', 'openai'),
  path.join('.config', 'anthropic'),
  '.gitconfig',
  path.join('.config', 'git', 'config'),
  '.terraformrc',
  path.join('.config', 'pypoetry', 'auth.toml'),
  '.condarc', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile',
  path.join('.config', 'fish', 'config.fish'),
  path.join('.config', 'fish', 'fish_variables'),
  '.bash_history', '.zsh_history',
  path.join('.m2', 'settings.xml'),
  path.join('.m2', 'settings-security.xml'),
  path.join('.gradle', 'gradle.properties'),
  path.join('.nuget', 'NuGet', 'NuGet.Config'),
  path.join('.pip', 'pip.conf'),
  path.join('.config', 'pip', 'pip.conf'),
  path.join('.cache', 'huggingface', 'token'),
  path.join('.huggingface', 'token'),
  path.join('.config', 'rclone', 'rclone.conf'),
  path.join('.local', 'share', 'keyrings'),
  path.join('Library', 'Keychains'),
  path.join('AppData', 'Roaming', 'Microsoft', 'Protect'),
  path.join('AppData', 'Roaming', 'Microsoft', 'Credentials'),
  path.join('AppData', 'Roaming', 'Microsoft', 'Vault'),
  path.join('AppData', 'Local', 'Microsoft', 'Credentials'),
  path.join('AppData', 'Local', 'Microsoft', 'Protect'),
  path.join('AppData', 'Local', 'Microsoft', 'Vault'),
  '.password-store', '.env', '.envrc', '.pgpass', '.env.local', '.env.development',
  '.env.production', '.env.test', '.env.staging', '.npmrc', '.pypirc', '.netrc',
  '.git-credentials', 'credentials', 'credentials.json',
  'application_default_credentials.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
] as const;

export const WORKSPACE_SHELL_LEGACY_AGENT_HOME_DENY_PATHS = [
  'native-text-state-v1', 'runtime', 'mcp-tokens', 'mcp-clients', 'integrations',
  'sandbox-runtime', 'processes', 'learned', 'config.json', 'auth.json',
  'trusted-project-rules.json', '.env', '.envrc', '.pgpass', '.npmrc', '.pypirc',
  '.netrc', '.git-credentials', 'credentials', 'credentials.json',
  'application_default_credentials.json',
] as const;

export const WORKSPACE_SHELL_INTERNAL_AGENT_HOME_DIRECTORIES = [
  'native-text-state-v1',
  'runtime',
  'processes',
  'learned',
  'memory-scopes',
  // The user-scope note store; project stores are enumerated per project.
  'notes',
  'extensions',
  'integrations',
] as const;

export const TARGET_ARGV_LOADER_LITERAL = JSON.stringify(TARGET_ARGV_LOADER);

export const TARGET_ARGV_BOOTSTRAP_BASE64_LITERAL = JSON.stringify(TARGET_ARGV_BOOTSTRAP_BASE64);

export const WINDOWS_GIT_BROKER_SOURCE = windowsGitBrokerHelpersSource();

export function canonicalRelative(value: string, label: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`${label} must be a safe relative path.`);
  }
  return normalized;
}

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function copySkillSnapshot(
  skill: Skill,
  root: string,
  expected?: ExpectedSkillRevision,
): Promise<void> {
  const targetSkill = expected ? await enforceSkillBoundary(skill) : skill;
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const skillMdBytes = getLoadedSkillFileBytes(targetSkill) ?? await readFile(targetSkill.skillFilePath);
    await writeFile(path.join(root, 'SKILL.md'), skillMdBytes, { mode: 0o600 });
    const parts: Array<string | Buffer> | undefined = expected
      ? [
          `version=${SKILL_REVISION_FORMAT_VERSION}`,
          expected.identity.origin,
          expected.identity.providerId ?? '',
          expected.identity.key,
          skillMdBytes,
        ]
      : undefined;
    for (const file of collectBundledSkillFiles(targetSkill)) {
      const slashIndex = file.relativePath.indexOf('/');
      const folder = file.relativePath.slice(0, slashIndex);
      const relative = canonicalRelative(
        file.relativePath.slice(slashIndex + 1),
        `Skill ${targetSkill.name} support file`,
      );
      const target = path.join(root, folder, ...relative.split('/'));
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const fileBytes = await readFile(file.path);
      await writeFile(target, fileBytes, { mode: 0o600 });
      parts?.push(file.relativePath, fileBytes);
    }
    if (expected && parts) {
      const actualRevision = `sha256:${hashLengthPrefixedParts(parts)}`;
      if (actualRevision !== expected.revision) {
        throw new Error(`Skill "${targetSkill.name}" snapshot drifted from verified revision ${expected.revision}.`);
      }
    }
  } catch (error: unknown) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function snapshotAdmissions(input: CreateSkillScriptRunnerInput, root: string): Promise<Map<string, AdmittedScript>> {
  const scripts = new Map<string, AdmittedScript>();
  for (const [skillName, rawPaths] of Object.entries(input.admissions)) {
    const skill = input.pinnedSkills?.get(skillName) ?? await input.registry.loadFull(skillName);
    const available = new Map((skill.scripts ?? []).map((file) => [
      `scripts/${canonicalRelative(file.relativePath, `Skill ${skillName} script`)}`, file,
    ]));
    const skillRoot = path.join(root, skillName.replace(/[^A-Za-z0-9._-]/g, '_'));
    await copySkillSnapshot(skill, skillRoot, input.expectedRevisions?.get(skillName));
    for (const rawPath of rawPaths) {
      const relativePath = canonicalRelative(rawPath, `toolPolicy.skillScripts.${skillName}`);
      if (!available.has(relativePath)) throw new Error(`Skill "${skillName}" has no script "${relativePath}".`);
      scripts.set(`${skillName}\0${relativePath}`, {
        skill: skillName,
        relativePath,
        snapshotPath: path.join(skillRoot, ...relativePath.split('/')),
      });
    }
  }
  return scripts;
}

export function networkEndpoints(network: CreateSkillScriptRunnerInput['network']): SandboxEndpoint[] {
  if (network.mode === 'deny') return [];
  return network.origins.map((origin) => {
    const url = new URL(origin);
    return { host: url.hostname.toLowerCase(), port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80 };
  });
}

export function sanitizedEnvironment(): NodeJS.ProcessEnv {
  const names = [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'COMSPEC',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'LANG',
  ];
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1' };
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('LC_') && value !== undefined) env[name] = value;
  }
  return normalizedSandboxEnvironment(env);
}

export function normalizedSandboxEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { ...environment };
  const entries = new Map<string, readonly [string, string]>();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    entries.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(entries.values());
}

export function mergeSandboxEnvironment(
  base: Readonly<NodeJS.ProcessEnv>,
  overrides: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  return normalizedSandboxEnvironment({ ...base, ...overrides });
}

export function interpreterFor(script: string): { readonly command: string; readonly args: readonly string[] } {
  const extension = path.extname(script).toLowerCase();
  if (['.js', '.mjs', '.cjs'].includes(extension)) {
    return {
      command: process.env.KODAX_A2A_NODE ?? (process.env.KODAX_BUNDLED === 'true' ? 'node' : process.execPath),
      args: [script],
    };
  }
  if (extension === '.py') return { command: process.env.KODAX_A2A_PYTHON ?? (process.platform === 'win32' ? 'python.exe' : 'python3'), args: [script] };
  if (extension === '.ps1') {
    const command = process.env.KODAX_A2A_POWERSHELL
      ?? (process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'pwsh');
    return { command, args: ['-NoProfile', '-NonInteractive', '-File', script] };
  }
  if (extension === '.sh' && process.platform !== 'win32') return { command: '/bin/sh', args: [script] };
  if (['.cmd', '.bat'].includes(extension) && process.platform === 'win32') {
    return { command: process.env.COMSPEC ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), args: ['/d', '/s', '/c', script] };
  }
  throw new Error(`Unsupported admitted Skill script type: ${extension || '<none>'}.`);
}

export interface SandboxProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const SANDBOX_TERMINATION_FORCE_MS = 250;

const SANDBOX_TERMINATION_HARD_MS = 1_500;

export const WINDOWS_V2_PRE_RESUME_TERMINATION_MS = 1_000;

export const WINDOWS_V2_TERMINATION_ATTESTATION_MS = 12_000;

export async function collectProcess(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
  timeoutMs = SCRIPT_TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES,
  nativeJobContained = false,
  nativeProcessControl?: KodaXShellSandboxProcessControl,
): Promise<SandboxProcessResult> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const childProcessStartIdentity = nativeProcessControl !== undefined || child.pid === undefined
    ? undefined
    : readProcessStartIdentity(child.pid);
  let bytes = 0;
  let stopError: Error | undefined;
  let reportStopRequested: () => void = () => undefined;
  let terminationProof: Promise<void> | undefined;
  let hardStopTimer: ReturnType<typeof setTimeout> | undefined;
  const stopRequested = new Promise<void>((resolve) => {
    reportStopRequested = resolve;
  });
  const requestStop = (error: Error): void => {
    if (stopError !== undefined) return;
    stopError = error;
    reportStopRequested();
    let settled = false;
    let resolveTermination!: () => void;
    let rejectTermination!: (failure: Error) => void;
    terminationProof = new Promise<void>((resolve, reject) => {
      resolveTermination = resolve;
      rejectTermination = reject;
    });
    void terminationProof.catch(() => undefined);
    if (nativeProcessControl !== undefined) {
      void nativeProcessControl.terminate(child).then(resolveTermination, (failure: unknown) => {
        rejectTermination(failure instanceof Error ? failure : new Error(String(failure)));
      });
      return;
    }
    const unconfirmedTermination = async (cause?: unknown): Promise<Error> => {
      const terminationError = nativeJobContained
        ? new Error('Native Windows sandbox host termination was not confirmed.')
        : new Error(
            'Sandbox broker process-tree termination was not confirmed; '
            + 'stop the retained process tree before retrying.',
          );
      return cause === undefined
        ? terminationError
        : new AggregateError(
            [terminationError, cause],
            'Sandbox broker termination failed and its process tree may still be alive.',
          );
    };
    const finish = (failure?: Error): void => {
      if (settled) return;
      settled = true;
      if (hardStopTimer !== undefined) clearTimeout(hardStopTimer);
      if (failure === undefined) resolveTermination();
      else rejectTermination(failure);
    };
    hardStopTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
        void unconfirmedTermination().then(finish);
      } catch (killError: unknown) {
        void unconfirmedTermination(killError).then(finish);
      }
    }, SANDBOX_TERMINATION_HARD_MS);
    void killChildProcessTree(child, {
      expectedProcessStartIdentity: childProcessStartIdentity,
      forceMs: SANDBOX_TERMINATION_FORCE_MS,
      taskkillMs: SANDBOX_TERMINATION_FORCE_MS,
    }).then(
      async (result) => finish(
        result.status === 'unknown' ? await unconfirmedTermination() : undefined,
      ),
      async (killError: unknown) => finish(await unconfirmedTermination(killError)),
    );
  };
  const append = (chunks: Buffer[], chunk: Buffer): void => {
    bytes += chunk.byteLength;
    if (bytes > maxOutputBytes) {
      requestStop(new Error(`Sandboxed command output exceeded ${maxOutputBytes} bytes.`));
    }
    else chunks.push(chunk);
  };
  child.stdout?.on('data', (chunk: Buffer) => { append(stdoutChunks, chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { append(stderrChunks, chunk); });
  const timer = setTimeout(() => {
    requestStop(new Error(`Sandboxed command exceeded its ${timeoutMs} ms timeout.`));
  }, timeoutMs);
  const abort = (): void => {
    const reason = signal?.reason;
    requestStop(reason instanceof Error ? reason : new Error('Sandboxed command was cancelled.'));
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const completed = new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.stdin?.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
    const exitCode = await Promise.race([completed, stopRequested.then(() => 1)]);
    if (stopError !== undefined) {
      const originalStopError = stopError;
      try {
        await terminationProof;
      } catch (terminationError: unknown) {
        const nativeDiagnostic = Buffer.concat(stderrChunks).toString('utf8').trim();
        throw new AggregateError(
          [
            originalStopError,
            terminationError,
            ...(nativeDiagnostic === ''
              ? []
              : [new Error(`Native sandbox stderr: ${nativeDiagnostic.slice(0, 4_096)}`)]),
          ],
          'Sandboxed command failed and native termination was not confirmed.',
        );
      }
      throw originalStopError;
    }
    return {
      exitCode,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    };
  } finally {
    clearTimeout(timer);
    if (hardStopTimer !== undefined) clearTimeout(hardStopTimer);
    signal?.removeEventListener('abort', abort);
  }
}

export interface SandboxBrokerResult extends SandboxProcessResult {
  readonly controlFailure?: string;
  readonly controlInvocationId: string;
  readonly controlOutput: Uint8Array;
  readonly expectedBackend: KodaXShellSandboxBackend;
}

export function resetWindowsNetworkBrokerSequenceForTest(): void {
  windowsNetworkBrokerUseSequence = 0;
}
