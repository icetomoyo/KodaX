import { spawn, spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { windowsSandboxAclExclusions, windowsSandboxAclRoots, windowsSandboxSshCleanupRoots } from '../windows-sandbox-read-policy.js';
import { containWindowsEffectProcess, emitKodaXDiagnostic, getAgentConfigHome, killChildProcessTree, prepareInternalNodeLaunch, prepareJavaScriptChildLaunch, readProcessStartIdentity, rememberChildProcessTree, terminateWindowsEffectJob, type WindowsEffectJob, windowsSandboxSidHasOtherProcesses } from '@kodax-ai/agent';
import { KodaXShellSandboxBackend, KodaXShellSandboxObservation } from '@kodax-ai/coding';
import { KODAX_WINDOWS_PROXY_PORT_RANGE, resolveWindowsSandboxV2Executable, WINDOWS_SANDBOX_V2_PROTOCOL } from '../windows-sandbox-v2.js';
import { assertWindowsAsrtRunnerTrustOutsideWriteRoots, assertWindowsNativeArtifactStoreNotDirectlyWritable, ensureWindowsSandboxControlDirectory, loadAuditedRuntimeProgram, resolveWindowsAsrtRunnerArtifact, verifyProtectedWindowsNativeArtifactImage, verifyWindowsSandboxControlDirectory, windowsNativeArtifactCacheRoot, windowsSandboxControlDirectory } from '../windows-native-artifacts.js';
import { SandboxSetupError } from '../windows-elevated-setup.js';
import {
  ELECTRON_NODE_ENV_SCRUB_IMPORT_LITERAL,
  ELECTRON_RUN_AS_NODE_ENV_LITERAL,
  WINDOWS_STANDALONE_BROKER_GATE_SOURCE,
} from './child-scripts.js';
import {
  collectProcess,
  getSrtWinPath,
  getWindowsSandboxUserStatus,
  isInside,
  KODAX_ASRT_VERSION,
  moduleRequire,
  resolveSrtWin,
  SANDBOX_BROKER_CONTROL_MAX_BYTES,
  SANDBOX_BROKER_REQUEST_MAX_BYTES,
  SANDBOX_HOST_MODULE_URL,
  type SandboxBrokerControlObservation,
  type SandboxBrokerRequest,
  SandboxManager,
  type SandboxProcessResult,
  type SandboxRuntimeDoctorResult,
  sanitizedEnvironment,
  TARGET_ARGV_BOOTSTRAP_BASE64_LITERAL,
  TARGET_ARGV_LOADER_LITERAL,
  WINDOWS_GIT_BROKER_SOURCE,
  WINDOWS_V2_LAUNCH_TIMEOUT_MS,
} from './common.js';

let cachedBrokerSource: string | undefined;

export function asrtBrokerSource(): string {
  if (cachedBrokerSource !== undefined) return cachedBrokerSource;
  cachedBrokerSource = loadAuditedRuntimeProgram('asrtBroker')
    .replaceAll('{{KODAX_ASRT_SLOT_0}}', () => String(SANDBOX_BROKER_REQUEST_MAX_BYTES))
    .replaceAll('{{KODAX_ASRT_SLOT_1}}', () => String(WINDOWS_GIT_BROKER_SOURCE))
    .replaceAll('{{KODAX_ASRT_SLOT_2}}', () => String(SANDBOX_BROKER_CONTROL_MAX_BYTES))
    .replaceAll('{{KODAX_ASRT_SLOT_3}}', () => String(ELECTRON_NODE_ENV_SCRUB_IMPORT_LITERAL))
    .replaceAll('{{KODAX_ASRT_SLOT_4}}', () => String(TARGET_ARGV_LOADER_LITERAL))
    .replaceAll('{{KODAX_ASRT_SLOT_5}}', () => String(TARGET_ARGV_BOOTSTRAP_BASE64_LITERAL))
    .replaceAll('{{KODAX_ASRT_SLOT_6}}', () => String(ELECTRON_RUN_AS_NODE_ENV_LITERAL))
    .replaceAll('{{KODAX_ASRT_SLOT_7}}', () => String(ELECTRON_RUN_AS_NODE_ENV_LITERAL));
  return cachedBrokerSource;
}

let doctorPromise: Promise<SandboxRuntimeDoctorResult> | undefined;

let doctorExpiresAt = 0;

const SANDBOX_NOT_READY_RECHECK_MS = 30_000;

export interface PreparedWindowsSandboxRunner {
  readonly path: string;
  readonly directory: string;
  readonly sha256: string;
  readonly developmentTrustRoots: readonly string[];
  readonly srtWin: ReturnType<typeof resolveSrtWin>;
}

const preparedWindowsRunnerPromises = new Map<boolean, Promise<PreparedWindowsSandboxRunner>>();

let preparedWindowsRunner: PreparedWindowsSandboxRunner | undefined;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isFileSystemError(error: unknown, ...codes: readonly string[]): boolean {
  return error instanceof Error
    && 'code' in error
    && typeof error.code === 'string'
    && codes.includes(error.code);
}

const SRT_WIN_ARCH_DIRECTORIES: Readonly<Record<string, string>> = { x64: 'x64', arm64: 'arm64' };

/**
 * Sidecar `srt-win.exe` shipped next to a bundled (Bun `--compile`) Windows
 * executable. The ASRT library's own lookup is module-relative, which inside
 * a Bun binary resolves onto the virtual `B:\` drive and can never exist.
 */
export function bundledSrtWinSidecarPath(execDir: string): string | undefined {
  const archDirectory = SRT_WIN_ARCH_DIRECTORIES[process.arch];
  if (archDirectory === undefined) return undefined;
  const sidecar = path.join(execDir, 'vendor', 'srt-win', archDirectory, 'srt-win.exe');
  return existsSync(sidecar) ? sidecar : undefined;
}

/**
 * Source path for staging the Windows sandbox runner. Bundled builds prefer
 * the sidecar next to the real executable — inside a Bun `--compile` binary
 * the library's module-relative lookup resolves onto the virtual `B:\` drive
 * and can never exist. Every layout still falls back to the library lookup so
 * mocked and development trees keep working. The parameter exists so tests
 * can point at a temporary layout.
 */
export function resolveSrtWinSourcePath(
  execDir: string = path.dirname(process.execPath),
): string {
  if (process.env.KODAX_BUNDLED === 'true') {
    const sidecar = bundledSrtWinSidecarPath(execDir);
    if (sidecar !== undefined) return sidecar;
  }
  return getSrtWinPath();
}

export async function prepareWindowsSandboxRunner(
  untrustedWriteRoots: readonly string[] = [],
  provision = true,
): Promise<PreparedWindowsSandboxRunner> {
  const cachedPreparation = preparedWindowsRunnerPromises.get(provision);
  if (cachedPreparation !== undefined) {
    const cached = await cachedPreparation;
    try {
      verifyProtectedWindowsNativeArtifactImage(cached.path, cached.sha256);
      assertWindowsAsrtRunnerTrustOutsideWriteRoots(
        cached.developmentTrustRoots,
        untrustedWriteRoots,
      );
      return cached;
    } catch {
      if (preparedWindowsRunnerPromises.get(provision) === cachedPreparation) {
        preparedWindowsRunnerPromises.delete(provision);
        preparedWindowsRunner = undefined;
      }
      return prepareWindowsSandboxRunner(untrustedWriteRoots, provision);
    }
  }
  if (!preparedWindowsRunnerPromises.has(provision)) {
    const preparation = (async () => {
      const protectedRunner = resolveWindowsAsrtRunnerArtifact(
        SANDBOX_HOST_MODULE_URL,
        resolveSrtWinSourcePath(),
        KODAX_ASRT_VERSION,
        { untrustedWriteRoots, provision },
      );
      const directory = path.dirname(protectedRunner.path);
      await mkdir(windowsSandboxAclCoordinationDirectory(), { recursive: true, mode: 0o700 });
      const runner = {
        path: protectedRunner.path,
        directory,
        sha256: protectedRunner.sha256,
        developmentTrustRoots: protectedRunner.developmentTrustRoots,
        srtWin: resolveSrtWin({ path: protectedRunner.path }),
      };
      preparedWindowsRunner = runner;
      return runner;
    })();
    preparedWindowsRunnerPromises.set(provision, preparation);
    void preparation.catch(() => {
      if (preparedWindowsRunnerPromises.get(provision) === preparation) {
        preparedWindowsRunnerPromises.delete(provision);
        preparedWindowsRunner = undefined;
      }
    });
  }
  const runner = await preparedWindowsRunnerPromises.get(provision)!;
  assertWindowsAsrtRunnerTrustOutsideWriteRoots(
    runner.developmentTrustRoots,
    untrustedWriteRoots,
  );
  return runner;
}

export function requirePreparedWindowsRunner(): PreparedWindowsSandboxRunner {
  if (process.platform !== 'win32') {
    throw new Error('A prepared Windows sandbox runner was requested on a non-Windows platform.');
  }
  if (preparedWindowsRunner === undefined) {
    throw new Error('Windows sandbox runner is not prepared; run the sandbox readiness check first.');
  }
  return preparedWindowsRunner;
}

interface WindowsSandboxAclPoisonOwner {
  readonly version: 1 | 2 | 3;
  readonly state?: 'active' | 'unconfirmed' | 'recovery_pending';
  readonly ticketId?: string;
  readonly policyKey?: string;
  readonly holderPid?: number;
  readonly holderProcessStartIdentity?: string;
  readonly pid?: number;
  readonly processStartIdentity?: string;
  readonly windowsBootIdentity?: string;
  readonly containment?: {
    readonly kind: 'windows-job';
    readonly jobName: string;
    readonly sandboxSid?: string;
    readonly supervisorPid: number;
    readonly supervisorProcessStartIdentity?: string;
  };
}

let cachedWindowsBootIdentity: string | null | undefined;

export const WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC = '[acl_cleanup_unconfirmed]';

class WindowsSandboxAclAdmissionError extends Error {
  readonly recoveryAction?: 'automatic-retry';

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly recoveryAction?: 'automatic-retry';
    },
  ) {
    super(message, options);
    this.name = 'WindowsSandboxAclAdmissionError';
    this.recoveryAction = options?.recoveryAction;
  }
}

class UnreadableWindowsSandboxAclRecoveryTicketError extends WindowsSandboxAclAdmissionError {
  constructor(file: string, cause: unknown) {
    super(
      `Windows sandbox ACL recovery ticket is temporarily unreadable: ${file}. `
      + 'Sandbox admission will retry automatically; non-sandbox work remains available.',
      { cause, recoveryAction: 'automatic-retry' },
    );
    this.name = 'UnreadableWindowsSandboxAclRecoveryTicketError';
  }
}

function isCanonicalWindowsBootIdentity(value: string): boolean {
  return /^windows-boot-\d+$/.test(value);
}

export function doctorHasWindowsSandboxAclCleanupBlock(
  doctor: SandboxRuntimeDoctorResult,
): boolean {
  return doctor.diagnostics.some(
    (candidate) => candidate.startsWith(WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC),
  );
}

export function windowsSandboxAclPoisonDirectory(): string {
  const commonApplicationData = Object.entries(process.env).find(
    ([name, value]) => name.toUpperCase() === 'PROGRAMDATA' && value !== undefined,
  )?.[1] ?? 'C:\\ProgramData';
  return path.join(path.resolve(commonApplicationData), 'KodaX', 'sandbox-runtime', 'acl-poison');
}

export function windowsSandboxAclCoordinationDirectory(): string {
  return path.dirname(windowsSandboxAclPoisonDirectory());
}

export function legacyWindowsSandboxAclPoisonDirectory(configHome = getAgentConfigHome()): string {
  return path.join(path.resolve(configHome), 'sandbox-runtime', 'acl-poison');
}

export function windowsSandboxV2SetupLockFile(): string {
  return path.join(windowsSandboxAclCoordinationDirectory(), 'windows-v2-setup.lock');
}

const WINDOWS_SANDBOX_V2_CUTOVER_DIAGNOSTIC = '[windows_v2_acl_cutover_required]';

const WINDOWS_SETUP_INTERRUPTED_DIAGNOSTIC = '[windows_setup_interrupted]';

/** The marker still says "installing": a previous setup stopped part-way. */
class WindowsSetupInterruptedMarkerError extends Error {}

const WINDOWS_LEGACY_ACL_STATE_IGNORED_DIAGNOSTIC = '[legacy_acl_state_ignored]';

export const WINDOWS_SANDBOX_V2_CUTOVER_MARKER_MAX_BYTES = 1024 * 1024;

export const WINDOWS_SANDBOX_V2_SETUP_VERSION = 11 as const;

export const WINDOWS_LEGACY_ACL_MIGRATION_VERSION = 8 as const;

export interface WindowsSandboxV2CutoverMarker {
  readonly version: typeof WINDOWS_SANDBOX_V2_SETUP_VERSION;
  readonly protocol: typeof WINDOWS_SANDBOX_V2_PROTOCOL;
  readonly generationNonce: string;
  readonly filesystemCapabilityNonce: string;
  readonly hostUserSid: string;
  readonly sandboxUserSid: string;
  readonly sandboxGroupSid: string;
  readonly setupReadRoots: readonly string[];
}

export interface WindowsSandboxV2InstallingMarker extends WindowsSandboxV2CutoverMarker {
  readonly state: 'installing';
  readonly legacyAclCleanup?: WindowsLegacyAclCleanup;
}

export interface WindowsLegacyAclCleanup {
  readonly roots: readonly string[];
  readonly sandboxGroupSid: string;
  readonly filesystemCapabilityNonce: string;
}

export interface PreviousWindowsSandboxV2CutoverIdentity {
  readonly setupReadRoots: readonly string[];
  readonly installing: boolean;
  readonly legacyAclCleanup?: WindowsLegacyAclCleanup;
  readonly version: number;
  readonly hostUserSid: string;
  readonly sandboxUserSid: string;
  readonly sandboxGroupSid: string;
}

let cachedWindowsSandboxV2HostUserSid: string | undefined;

let windowsSandboxV2CutoverDirectory = windowsNativeArtifactCacheRoot;

let cachedWindowsSandboxV2Cutover: WindowsSandboxV2CutoverMarker | undefined;

const preparedWindowsShellArtifacts = new Map<
  string,
  Promise<ReturnType<typeof resolveWindowsSandboxV2Executable>>
>();

let preparedWindowsControlDirectoryPromise: Promise<string> | undefined;

export function windowsSandboxV2HostUserSid(): string {
  if (cachedWindowsSandboxV2HostUserSid !== undefined) {
    return cachedWindowsSandboxV2HostUserSid;
  }
  const artifact = resolveWindowsSandboxV2Executable({ provision: true });
  const result = spawnSync(artifact.path, ['__current-user-sid'], {
    env: sanitizedEnvironment(),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5_000,
  });
  const sid = result.status === 0 ? result.stdout.trim() : '';
  if (!/^S-\d+(?:-\d+)+$/i.test(sid)) {
    const reason = result.error?.message
      ?? (result.stderr.trim() || `exit ${String(result.status)}`);
    throw new Error(`cannot identify the Windows v2 setup owner SID: ${reason}`);
  }
  cachedWindowsSandboxV2HostUserSid = sid;
  return sid;
}

export function windowsSandboxV2CutoverMarkerFile(): string {
  return path.join(windowsSandboxV2CutoverDirectory(), 'windows-v2-cutover.json');
}

function windowsSandboxLegacyDrainMarkerFile(): string {
  return path.join(windowsSandboxV2CutoverDirectory(), 'windows-v2-legacy-drain.json');
}

export function overrideWindowsSandboxV2CutoverDirectoryForTest(
  resolveDirectory: () => string,
): () => void {
  const previous = windowsSandboxV2CutoverDirectory;
  windowsSandboxV2CutoverDirectory = resolveDirectory;
  return () => {
    windowsSandboxV2CutoverDirectory = previous;
  };
}

function parseWindowsSandboxV2CutoverMarker(text: string): WindowsSandboxV2CutoverMarker {
  if (Buffer.byteLength(text, 'utf8') > WINDOWS_SANDBOX_V2_CUTOVER_MARKER_MAX_BYTES) {
    throw new Error('the cutover marker exceeds its size bound');
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('the cutover marker is not an object');
  }
  const marker = parsed as Readonly<Record<string, unknown>>;
  if (marker.state === 'installing') throw new WindowsSetupInterruptedMarkerError();
  const keys = Object.keys(marker).sort();
  if (
    keys.join(',') !== 'filesystemCapabilityNonce,generationNonce,hostUserSid,protocol,sandboxGroupSid,sandboxUserSid,setupReadRoots,version'
    || marker.version !== WINDOWS_SANDBOX_V2_SETUP_VERSION
    || marker.protocol !== WINDOWS_SANDBOX_V2_PROTOCOL
    || typeof marker.generationNonce !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(marker.generationNonce)
    || typeof marker.filesystemCapabilityNonce !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(marker.filesystemCapabilityNonce)
    || typeof marker.hostUserSid !== 'string'
    || typeof marker.sandboxUserSid !== 'string'
    || typeof marker.sandboxGroupSid !== 'string'
    || !Array.isArray(marker.setupReadRoots)
    || marker.setupReadRoots.length > 1_024
    || !marker.setupReadRoots.every((root: unknown) => (
      typeof root === 'string'
      && path.isAbsolute(root)
      && !root.includes('\0')
      && root.length <= 32_767
    ))
    || !/^S-\d+(?:-\d+)+$/i.test(marker.hostUserSid)
    || !/^S-\d+(?:-\d+)+$/i.test(marker.sandboxUserSid)
    || !/^S-\d+(?:-\d+)+$/i.test(marker.sandboxGroupSid)
  ) {
    throw new Error('the cutover marker has an incompatible schema or SID');
  }
  return {
    version: WINDOWS_SANDBOX_V2_SETUP_VERSION,
    protocol: WINDOWS_SANDBOX_V2_PROTOCOL,
    generationNonce: marker.generationNonce,
    filesystemCapabilityNonce: marker.filesystemCapabilityNonce,
    hostUserSid: marker.hostUserSid,
    sandboxUserSid: marker.sandboxUserSid,
    sandboxGroupSid: marker.sandboxGroupSid,
    setupReadRoots: marker.setupReadRoots as readonly string[],
  };
}

function readWindowsSandboxV2CutoverMarker(): WindowsSandboxV2CutoverMarker | undefined {
  const file = windowsSandboxV2CutoverMarkerFile();
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(file);
  } catch (error: unknown) {
    if (isFileSystemError(error, 'ENOENT')) return undefined;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error('the cutover marker is not a private regular file');
  }
  return parseWindowsSandboxV2CutoverMarker(readFileSync(file, 'utf8'));
}

/**
 * Read-only interactive-startup check. The durable setup marker survives a
 * reboot, but device/profile ACLs can differ from the recorded setup. Verify
 * NUL and setup filesystem capabilities in this process's view before skipping
 * setup; command admission still performs its own complete verification.
 */
export function isWindowsSandboxV2SetupCurrent(): boolean {
  if (process.platform !== 'win32') return true;
  try {
    const marker = readWindowsSandboxV2CutoverMarker();
    if (marker === undefined) return false;
    const artifact = resolveWindowsSandboxV2Executable({ provision: false });
    verifyWindowsV2AccountCompatibility(marker, artifact.path);
    return true;
  } catch {
    return false;
  }
}

export function readPreviousWindowsSandboxV2CutoverIdentity(
): PreviousWindowsSandboxV2CutoverIdentity | undefined {
  const file = windowsSandboxV2CutoverMarkerFile();
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(file);
  } catch (error: unknown) {
    if (isFileSystemError(error, 'ENOENT')) return undefined;
    throw error;
  }
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.size > WINDOWS_SANDBOX_V2_CUTOVER_MARKER_MAX_BYTES
  ) {
    throw new Error('the previous cutover marker is not a private bounded regular file');
  }
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('the previous cutover marker is not an object');
  }
  const marker = parsed as Readonly<Record<string, unknown>>;
  if (
    typeof marker.version !== 'number'
    || !Number.isSafeInteger(marker.version)
    || marker.version <= 0
    || typeof marker.hostUserSid !== 'string'
    || typeof marker.sandboxUserSid !== 'string'
    || typeof marker.sandboxGroupSid !== 'string'
    || !/^S-\d+(?:-\d+)+$/i.test(marker.hostUserSid)
    || !/^S-\d+(?:-\d+)+$/i.test(marker.sandboxUserSid)
    || !/^S-\d+(?:-\d+)+$/i.test(marker.sandboxGroupSid)
  ) {
    throw new Error('the previous cutover marker has an incompatible identity');
  }
  if (marker.setupReadRoots !== undefined && (!Array.isArray(marker.setupReadRoots)
    || marker.setupReadRoots.length > 1_024
    || !marker.setupReadRoots.every((root: unknown) => typeof root === 'string' && path.isAbsolute(root)))) {
    throw new Error('the previous cutover marker has invalid setup read roots');
  }
  return {
    version: marker.version,
    installing: marker.state === 'installing',
    setupReadRoots: marker.setupReadRoots as string[] | undefined ?? [],
    ...(marker.legacyAclCleanup === undefined ? {} : {
      legacyAclCleanup: parseWindowsLegacyAclCleanup(marker.legacyAclCleanup),
    }),
    hostUserSid: marker.hostUserSid,
    sandboxUserSid: marker.sandboxUserSid,
    sandboxGroupSid: marker.sandboxGroupSid,
  };
}

function parseWindowsLegacyAclCleanup(value: unknown): WindowsLegacyAclCleanup {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid pending Windows SSH ACL cleanup');
  }
  const pending = value as Record<string, unknown>;
  if (!Array.isArray(pending.roots) || pending.roots.length > 1_024
    || !pending.roots.every((root: unknown) => typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'))
    || typeof pending.sandboxGroupSid !== 'string' || !/^S-\d+(?:-\d+)+$/i.test(pending.sandboxGroupSid)
    || typeof pending.filesystemCapabilityNonce !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pending.filesystemCapabilityNonce)) {
    throw new Error('invalid pending Windows SSH ACL cleanup authority');
  }
  return { roots: pending.roots as string[], sandboxGroupSid: pending.sandboxGroupSid,
    filesystemCapabilityNonce: pending.filesystemCapabilityNonce };
}

function windowsSandboxV2MarkerReadError(error: unknown): Error {
  if (error instanceof WindowsSetupInterruptedMarkerError) {
    return new Error(
      `${WINDOWS_SETUP_INTERRUPTED_DIAGNOSTIC} The previous sandbox setup was interrupted. `
      + 'Run "kodax sandbox setup" again to finish it.',
    );
  }
  return windowsSandboxV2CutoverError(`The recorded migration state is invalid: ${errorText(error)}`);
}

export function windowsSandboxV2CutoverError(reason: string): Error {
  return new Error(
    `${WINDOWS_SANDBOX_V2_CUTOVER_DIAGNOSTIC} ${reason}. `
    + 'Run "kodax sandbox setup" to rotate the legacy sandbox account SID and activate Windows v2.',
  );
}

function assertWindowsSandboxV2Cutover(
  user: ReturnType<typeof getWindowsSandboxUserStatus>,
): WindowsSandboxV2CutoverMarker {
  let marker: WindowsSandboxV2CutoverMarker | undefined;
  try {
    marker = readWindowsSandboxV2CutoverMarker();
  } catch (error: unknown) {
    throw windowsSandboxV2MarkerReadError(error);
  }
  if (marker === undefined) {
    throw windowsSandboxV2CutoverError('The sandbox account has not completed the Windows v2 ACL cutover');
  }
  if (user.sid !== marker.sandboxUserSid || user.groupSid !== marker.sandboxGroupSid) {
    throw windowsSandboxV2CutoverError('The installed sandbox account identity does not match the recorded v2 generation');
  }
  return marker;
}

export function previousWindowsFilesystemCapabilityNonce(): string | undefined {
  const file = windowsSandboxV2CutoverMarkerFile();
  try {
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const nonce = Reflect.get(parsed, 'filesystemCapabilityNonce');
    return typeof nonce === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nonce)
      ? nonce.toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

export function currentWindowsSandboxV2Cutover(
  runner: PreparedWindowsSandboxRunner,
): WindowsSandboxV2CutoverMarker {
  let marker: WindowsSandboxV2CutoverMarker | undefined;
  try {
    marker = readWindowsSandboxV2CutoverMarker();
  } catch (error: unknown) {
    throw windowsSandboxV2MarkerReadError(error);
  }
  if (marker === undefined) {
    throw windowsSandboxV2CutoverError('The sandbox account has not completed the Windows v2 ACL cutover');
  }
  if (
    cachedWindowsSandboxV2Cutover !== undefined
    && JSON.stringify(cachedWindowsSandboxV2Cutover) === JSON.stringify(marker)
  ) {
    return cachedWindowsSandboxV2Cutover;
  }
  const verified = assertWindowsSandboxV2Cutover(
    getWindowsSandboxUserStatus({ srtWin: runner.srtWin }),
  );
  cachedWindowsSandboxV2Cutover = verified;
  return verified;
}

export function prepareWindowsShellArtifact(
  sandboxReadSid: string,
  untrustedWriteRoots: readonly string[],
  provision = true,
): Promise<ReturnType<typeof resolveWindowsSandboxV2Executable>> {
  const cacheKey = `${sandboxReadSid}\0${provision ? 'provision' : 'verify'}`;
  let prepared = preparedWindowsShellArtifacts.get(cacheKey);
  const cached = prepared !== undefined;
  if (prepared === undefined) {
    prepared = Promise.resolve().then(() => resolveWindowsSandboxV2Executable({
      sandboxReadSid,
      provision,
    }));
    preparedWindowsShellArtifacts.set(cacheKey, prepared);
    void prepared.catch(() => {
      if (preparedWindowsShellArtifacts.get(cacheKey) === prepared) {
        preparedWindowsShellArtifacts.delete(cacheKey);
      }
    });
  }
  assertWindowsNativeArtifactStoreNotDirectlyWritable(untrustedWriteRoots);
  return prepared.then(async (artifact) => {
    if (cached) {
      try {
        verifyProtectedWindowsNativeArtifactImage(artifact.path, artifact.sha256);
      } catch {
        if (preparedWindowsShellArtifacts.get(cacheKey) === prepared) {
          preparedWindowsShellArtifacts.delete(cacheKey);
        }
        return prepareWindowsShellArtifact(sandboxReadSid, untrustedWriteRoots, provision);
      }
    }
    assertWindowsAsrtRunnerTrustOutsideWriteRoots(
      artifact.developmentTrustRoots,
      untrustedWriteRoots,
    );
    return artifact;
  });
}

export function prepareWindowsControlDirectory(): Promise<string> {
  if (preparedWindowsControlDirectoryPromise === undefined) {
    const preparation = Promise.resolve().then(() => {
      const controlDirectory = windowsSandboxControlDirectory();
      const metadata = lstatSync(controlDirectory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error('Protected native shell control state is not a regular directory.');
      }
      const canonicalRoot = realpathSync.native(windowsNativeArtifactCacheRoot());
      const canonicalControl = realpathSync.native(controlDirectory);
      if (!isInside(canonicalRoot, canonicalControl)) {
        throw new Error('Protected native shell control state escaped its cache root.');
      }
      return canonicalControl;
    });
    preparedWindowsControlDirectoryPromise = preparation;
    void preparation.catch(() => {
      if (preparedWindowsControlDirectoryPromise === preparation) {
        preparedWindowsControlDirectoryPromise = undefined;
      }
    });
  }
  return preparedWindowsControlDirectoryPromise;
}

function writePrivateJsonFile(file: string, value: object): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(descriptor, payload, offset, payload.length - offset);
      if (written === 0) throw new Error('Windows sandbox private-state write made no progress.');
      offset += written;
    }
    fsyncSync(descriptor);
    const completedDescriptor = descriptor;
    descriptor = undefined;
    closeSync(completedDescriptor);
    renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
  }
}

async function removeWindowsSandboxCutoverMarkerForSetup(file: string): Promise<void> {
  const deadline = Date.now() + WINDOWS_V2_LAUNCH_TIMEOUT_MS;
  while (true) {
    try {
      rmSync(file, { force: true });
      return;
    } catch (error: unknown) {
      if (
        !isFileSystemError(error, 'EACCES', 'EBUSY', 'EPERM')
        || Date.now() >= deadline
      ) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }
}

export function writeWindowsSandboxV2CutoverMarker(
  marker: WindowsSandboxV2CutoverMarker,
): void {
  writePrivateJsonFile(windowsSandboxV2CutoverMarkerFile(), marker);
}

export function stageWindowsSandboxV2CutoverMarker(
  marker: WindowsSandboxV2CutoverMarker,
  previousCutover?: PreviousWindowsSandboxV2CutoverIdentity,
): WindowsSandboxV2InstallingMarker {
  const installing: WindowsSandboxV2InstallingMarker = {
    ...marker, state: 'installing',
    setupReadRoots: [...new Set([...marker.setupReadRoots, ...(previousCutover?.setupReadRoots ?? [])])],
    ...pendingWindowsSshAclCleanup(previousCutover, marker.filesystemCapabilityNonce),
  };
  cachedWindowsSandboxV2Cutover = undefined;
  writePrivateJsonFile(windowsSandboxV2CutoverMarkerFile(), installing);
  return installing;
}

export async function invalidateWindowsSandboxV2CutoverForSetup(): Promise<void> {
  cachedWindowsSandboxV2Cutover = undefined;
  await removeWindowsSandboxCutoverMarkerForSetup(windowsSandboxV2CutoverMarkerFile());
}

export async function retireLegacyWindowsSandboxCutoverForSetup(): Promise<void> {
  const file = path.join(windowsSandboxAclCoordinationDirectory(), 'windows-v2-cutover.json');
  await removeWindowsSandboxCutoverMarkerForSetup(file);
  await removeWindowsSandboxCutoverMarkerForSetup(windowsSandboxLegacyDrainMarkerFile());
}

export function recoverWindowsV2ExecutionDeniesForSetup(): void {
  const executable = resolveWindowsSandboxV2Executable({ provision: true }).path;
  const result = spawnSync(
    executable,
    ['__recover-execution-denies', windowsSandboxControlDirectory()],
    {
      env: sanitizedEnvironment(),
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15 * 60_000,
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error?.message
      ?? (result.stderr.trim() || `exit ${String(result.status)}`);
    throw new Error(`Windows v2 denyRead setup recovery failed: ${reason}`);
  }
}

function parseWindowsSandboxAclPoisonOwner(text: string): WindowsSandboxAclPoisonOwner {
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null) {
    throw new Error('Windows sandbox ACL poison marker is not an object.');
  }
  const owner = value as Readonly<Record<string, unknown>>;
  if (
    (owner.version !== 1 && owner.version !== 2 && owner.version !== 3)
    || (
      owner.state !== undefined
      && owner.state !== 'active'
      && owner.state !== 'unconfirmed'
      && owner.state !== 'recovery_pending'
    )
    || (owner.ticketId !== undefined && (
      typeof owner.ticketId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(owner.ticketId)
    ))
    || (owner.policyKey !== undefined && typeof owner.policyKey !== 'string')
    || (owner.holderPid !== undefined && (
      typeof owner.holderPid !== 'number'
      || !Number.isSafeInteger(owner.holderPid)
      || owner.holderPid <= 0
    ))
    || (
      owner.holderProcessStartIdentity !== undefined
      && typeof owner.holderProcessStartIdentity !== 'string'
    )
    || (owner.pid !== undefined && (
      typeof owner.pid !== 'number'
      || !Number.isSafeInteger(owner.pid)
      || owner.pid <= 0
    ))
    || (
      owner.processStartIdentity !== undefined
      && typeof owner.processStartIdentity !== 'string'
    )
    || (
      owner.windowsBootIdentity !== undefined
      && (
        typeof owner.windowsBootIdentity !== 'string'
        || !isCanonicalWindowsBootIdentity(owner.windowsBootIdentity)
      )
    )
    || (owner.containment !== undefined && (
      typeof owner.containment !== 'object'
      || owner.containment === null
      || (owner.containment as Readonly<Record<string, unknown>>).kind !== 'windows-job'
      || typeof (owner.containment as Readonly<Record<string, unknown>>).jobName !== 'string'
      || !/^(?:Global\\)?KodaXEffect-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        String((owner.containment as Readonly<Record<string, unknown>>).jobName),
      )
      || (
        (owner.containment as Readonly<Record<string, unknown>>).sandboxSid !== undefined
        && (
          typeof (owner.containment as Readonly<Record<string, unknown>>).sandboxSid !== 'string'
          || !/^S-1-(?:\d+-)+\d+$/i.test(
            String((owner.containment as Readonly<Record<string, unknown>>).sandboxSid),
          )
        )
      )
      || typeof (owner.containment as Readonly<Record<string, unknown>>).supervisorPid !== 'number'
      || !Number.isSafeInteger(
        (owner.containment as Readonly<Record<string, unknown>>).supervisorPid,
      )
      || Number((owner.containment as Readonly<Record<string, unknown>>).supervisorPid) <= 0
      || (
        (owner.containment as Readonly<Record<string, unknown>>).supervisorProcessStartIdentity !== undefined
        && typeof (owner.containment as Readonly<Record<string, unknown>>).supervisorProcessStartIdentity !== 'string'
      )
    ))
  ) {
    throw new Error('Windows sandbox ACL poison marker has an invalid owner identity.');
  }
  return {
    version: owner.version,
    ...(
      owner.state === 'active'
      || owner.state === 'unconfirmed'
      || owner.state === 'recovery_pending'
      ? { state: owner.state }
      : {}),
    ...(typeof owner.ticketId === 'string' ? { ticketId: owner.ticketId } : {}),
    ...(typeof owner.policyKey === 'string' ? { policyKey: owner.policyKey } : {}),
    ...(typeof owner.holderPid === 'number' ? { holderPid: owner.holderPid } : {}),
    ...(typeof owner.holderProcessStartIdentity === 'string'
      ? { holderProcessStartIdentity: owner.holderProcessStartIdentity }
      : {}),
    ...(typeof owner.pid === 'number' ? { pid: owner.pid } : {}),
    ...(typeof owner.processStartIdentity === 'string'
      ? { processStartIdentity: owner.processStartIdentity }
      : {}),
    ...(typeof owner.windowsBootIdentity === 'string'
      ? { windowsBootIdentity: owner.windowsBootIdentity }
      : {}),
    ...(owner.containment === undefined ? {} : {
      containment: {
        kind: 'windows-job' as const,
        jobName: String((owner.containment as Readonly<Record<string, unknown>>).jobName),
        ...(typeof (owner.containment as Readonly<Record<string, unknown>>).sandboxSid === 'string'
          ? { sandboxSid: String((owner.containment as Readonly<Record<string, unknown>>).sandboxSid) }
          : {}),
        supervisorPid: Number(
          (owner.containment as Readonly<Record<string, unknown>>).supervisorPid,
        ),
        ...(typeof (owner.containment as Readonly<Record<string, unknown>>).supervisorProcessStartIdentity === 'string'
          ? {
              supervisorProcessStartIdentity: String(
                (owner.containment as Readonly<Record<string, unknown>>).supervisorProcessStartIdentity,
              ),
            }
          : {}),
      },
    }),
  };
}

function listWindowsSandboxAclPoisonFiles(configHome = getAgentConfigHome()): string[] {
  const directories = [...new Set([
    windowsSandboxAclPoisonDirectory(),
    legacyWindowsSandboxAclPoisonDirectory(configHome),
  ])];
  return directories.flatMap((directory) => {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch (error: unknown) {
      if (isFileSystemError(error, 'ENOENT')) return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(directory, name));
  });
}

function readWindowsSandboxAclPoisonOwners(configHome = getAgentConfigHome()): Array<{
  readonly file: string;
  readonly owner: WindowsSandboxAclPoisonOwner;
}> {
  return listWindowsSandboxAclPoisonFiles(configHome).map((file) => {
    try {
      const markerStat = lstatSync(file);
      if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
        throw new Error('Windows sandbox ACL poison marker is not a regular file.');
      }
      const owner = parseWindowsSandboxAclPoisonOwner(readFileSync(file, 'utf8'));
      return {
        file,
        owner: path.basename(file).startsWith('unconfirmed-')
          ? { ...owner, state: 'unconfirmed' }
          : path.basename(file).startsWith('recovery-')
            ? { ...owner, state: 'recovery_pending' }
            : owner,
      };
    } catch (error: unknown) {
      throw new UnreadableWindowsSandboxAclRecoveryTicketError(file, error);
    }
  });
}

function windowsAclPowerShellExecutable(): string {
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const pwsh = path.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
  if (existsSync(pwsh)) return pwsh;
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function readWindowsBootIdentity(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedWindowsBootIdentity !== undefined) {
    emitKodaXDiagnostic({
      source: 'runtime:windows', level: 'debug', message: 'Using cached Windows boot identity probe result.',
      detail: { stage: 'boot-identity', cached: true, available: cachedWindowsBootIdentity !== null },
    });
    return cachedWindowsBootIdentity ?? undefined;
  }
  const script = String.raw`
# KodaXWindowsBootIdentity-v1
$boot = (Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime -ErrorAction Stop).LastBootUpTime
[Console]::Out.Write($boot.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))
`;
  const executable = windowsAclPowerShellExecutable();
  const startedAt = Date.now();
  const result = spawnSync(
    executable,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    },
  );
  const ticks = result.status === 0 ? result.stdout.trim() : '';
  const identity = /^\d+$/.test(ticks) ? `windows-boot-${ticks}` : undefined;
  cachedWindowsBootIdentity = identity ?? null;
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  emitKodaXDiagnostic({
    source: 'runtime:windows', level: identity === undefined ? 'warn' : 'debug',
    message: 'Windows boot identity probe completed.',
    detail: {
      stage: 'boot-identity', cached: false, available: identity !== undefined,
      executableKind: path.basename(executable).toLowerCase() === 'pwsh.exe' ? 'pwsh' : 'powershell',
      durationMs: Date.now() - startedAt, timeoutMs: 5_000, exitCode: result.status,
      errorCode: code === undefined ? undefined
        : ['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ENOEXEC', 'ENOMEM', 'EIO'].includes(code) ? code : 'OTHER',
    },
  });
  return identity;
}

/** @internal Runtime lifecycle proof; not a general sandbox recovery surface. */
export function readWindowsSandboxBootIdentity(): string | undefined {
  return readWindowsBootIdentity();
}

function persistentWindowsSandboxAclPoisonError(
  owners: readonly WindowsSandboxAclPoisonOwner[],
  currentBootIdentity = readWindowsBootIdentity(),
): Error {
  const unverifiable = owners.find(({ windowsBootIdentity }) => (
    windowsBootIdentity === undefined || currentBootIdentity === undefined
  ));
  if (unverifiable !== undefined) {
    return new WindowsSandboxAclAdmissionError(
      'A legacy Windows sandbox recovery ticket has no verifiable boot identity. '
      + 'Sandbox admission will retry recovery automatically without blocking non-sandbox work.',
      { recoveryAction: 'automatic-retry' },
    );
  }
  const owner = owners[0];
  const detail = owner?.pid === undefined ? '' : ` (last root PID ${owner.pid})`;
  return new WindowsSandboxAclAdmissionError(
    `A legacy Windows sandbox recovery ticket${detail} from the current Windows boot `
    + 'does not contain safe process-containment proof. Sandbox admission will retry recovery '
    + 'automatically without blocking non-sandbox work.',
    { recoveryAction: 'automatic-retry' },
  );
}

type WindowsSandboxAclOwnerLiveness = 'live' | 'stale' | 'unknown';

function windowsSandboxAclOwnerLiveness(
  owner: WindowsSandboxAclPoisonOwner,
): WindowsSandboxAclOwnerLiveness {
  if (
    owner.holderPid === undefined
    || owner.holderProcessStartIdentity === undefined
  ) return 'stale';
  const identity = readProcessStartIdentity(owner.holderPid);
  if (identity !== undefined) {
    return identity === owner.holderProcessStartIdentity ? 'live' : 'stale';
  }
  try {
    process.kill(owner.holderPid, 0);
    return 'unknown';
  } catch (error: unknown) {
    return isFileSystemError(error, 'ESRCH') ? 'stale' : 'unknown';
  }
}

/**
 * The sandbox user's process probe runs the native helper from the copy its
 * group can read. Without that copy the probe still works through PowerShell,
 * so a missing copy must not block account rotation.
 */
async function sandboxReadableWindowsHelper(groupSid: string | undefined): Promise<string | undefined> {
  if (groupSid === undefined) return undefined;
  try {
    return (await prepareWindowsShellArtifact(groupSid, [], false)).path;
  } catch (error: unknown) {
    emitKodaXDiagnostic({
      source: 'runtime:sandbox-setup',
      level: 'debug',
      message: 'Sandbox-readable native helper is unavailable; the sandbox-user process probe uses PowerShell.',
      detail: error,
    });
    return undefined;
  }
}

/** Inconclusive inspection and a live process are different failures for the host. */
export async function requireWindowsSandboxSidIdle(expectedSid: string, busyMessage: string): Promise<void> {
  let busy: boolean;
  try {
    const runner = requirePreparedWindowsRunner();
    const status = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
    if (status.sid !== undefined && status.sid !== expectedSid) {
      throw new Error(`the installed sandbox account ${status.sid} is not the expected account ${expectedSid}`);
    }
    const nativeHelper = await sandboxReadableWindowsHelper(status.groupSid);
    busy = await windowsSandboxSidHasOtherProcesses(expectedSid, {
      executable: runner.srtWin.exe,
      prependArgs: runner.srtWin.prependArgs,
      ...(nativeHelper === undefined ? {} : { nativeHelper }),
    });
  } catch (error: unknown) {
    throw new SandboxSetupError(
      'idle_probe_failed',
      `Windows sandbox account process inspection failed, so setup cannot prove the account is idle: ${errorText(error)}`,
      { cause: error },
    );
  }
  if (busy) throw new SandboxSetupError('sandbox_account_busy', busyMessage);
}

export async function recoverWindowsSandboxAcls(timeoutMs = 30_000): Promise<void> {
  const runner = requirePreparedWindowsRunner();
  const launch = await prepareWindowsGatedLaunch({
    command: runner.srtWin.exe,
    args: [...runner.srtWin.prependArgs, 'acl', 'recover', '--json'],
    env: sanitizedEnvironment(),
    cwd: runner.directory,
    controlPipe: false,
  }, await sandboxControlDirectory());
  let child: ReturnType<typeof spawn> | undefined;
  let effectJob: WindowsEffectJob | undefined;
  let recoveryStartAttempted = false;
  let result: SandboxProcessResult;
  try {
    child = spawn(launch.command, [...launch.args], {
      cwd: runner.directory,
      env: launch.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rememberChildProcessTree(child);
    if (child.pid === undefined) throw new Error('Windows ACL recovery gate did not expose a PID.');
    const collected = collectProcess(
      child,
      undefined,
      Math.max(1, Math.min(30_000, timeoutMs)),
      1024 * 1024,
      true,
    );
    void collected.catch(() => undefined);
    effectJob = await containWindowsEffectProcess(child.pid);
    recoveryStartAttempted = true;
    await writeSandboxGate(child, true);
    result = await collected;
    await effectJob.drained;
  } catch (error: unknown) {
    const failures: unknown[] = [error];
    if (child !== undefined) {
      try {
        if (!recoveryStartAttempted) await closeSandboxGate(child);
        if (effectJob !== undefined) {
          await terminateWindowsEffectJob(effectJob.jobName);
          await effectJob.drained;
        } else {
          await killChildProcessTree(child);
        }
      } catch (cleanupError: unknown) {
        failures.push(cleanupError);
      }
    }
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, 'Windows sandbox ACL recovery helper cleanup failed.');
  } finally {
    await rm(launch.gateFile, { force: true });
  }
  const stderr = result.stderr.trim();
  let output: unknown;
  try {
    output = JSON.parse(result.stdout.trim()) as unknown;
  } catch (error: unknown) {
    throw new Error(
      `Windows sandbox ACL recovery failed with unparseable output `
      + `(exit ${String(result.exitCode)}): ${stderr || '(empty stderr)'}.`,
      { cause: error },
    );
  }
  const recovery = typeof output === 'object' && output !== null
    ? output as Readonly<Record<string, unknown>>
    : undefined;
  if (
    result.exitCode !== 0
    || typeof recovery?.deadBrokers !== 'number'
    || !Number.isSafeInteger(recovery.deadBrokers)
    || recovery.deadBrokers < 0
    || typeof recovery.acesRevoked !== 'number'
    || !Number.isSafeInteger(recovery.acesRevoked)
    || recovery.acesRevoked < 0
  ) {
    throw new Error(
      `Windows sandbox ACL recovery failed (exit ${String(result.exitCode)}): `
      + `${stderr || '(empty stderr)'}.`,
    );
  }
}

interface WindowsSandboxAclPoisonEntry {
  readonly file: string;
  readonly owner: WindowsSandboxAclPoisonOwner;
}

function windowsSandboxAclPoisonSnapshotError(
  poisoned: ReadonlyArray<WindowsSandboxAclPoisonEntry>,
  currentBootIdentity = readWindowsBootIdentity(),
): Error {
  return persistentWindowsSandboxAclPoisonError(
    poisoned.map(({ owner }) => owner),
    currentBootIdentity,
  );
}

export async function windowsSandboxAclSetupBlockWithLock(): Promise<Error | undefined> {
  const owners = readWindowsSandboxAclPoisonOwners();
  if (owners.length === 0) return undefined;
  const currentBootIdentity = readWindowsBootIdentity();
  const allFromEarlierBoot = currentBootIdentity !== undefined
    && owners.every(({ owner }) => (
      owner.windowsBootIdentity !== undefined
      && owner.windowsBootIdentity !== currentBootIdentity
  ));
  if (allFromEarlierBoot) {
    await recoverWindowsSandboxAcls();
    for (const marker of owners) rmSync(marker.file, { force: true });
    if (readWindowsSandboxAclPoisonOwners().length > 0) {
      throw new Error('Legacy Windows sandbox recovery tickets remained after ACL recovery.');
    }
    return undefined;
  }
  if (owners.every(({ owner }) => windowsSandboxAclOwnerLiveness(owner) !== 'stale')) {
    return new WindowsSandboxAclAdmissionError(
      'Windows sandbox setup cannot run while a sandbox owner is active for the shared Windows sandbox account; '
      + 'recovery is waiting and will retry automatically; non-sandbox work remains available.',
      { recoveryAction: 'automatic-retry' },
    );
  }
  return windowsSandboxAclPoisonSnapshotError(owners, currentBootIdentity);
}

export function withWindowsSandboxAclSetupBlock(
  doctor: SandboxRuntimeDoctorResult,
  error: Error,
): SandboxRuntimeDoctorResult {
  return {
    ...doctor,
    ready: false,
    diagnostics: [
      ...doctor.diagnostics.filter(
        (diagnostic) => !diagnostic.startsWith(WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC),
      ),
      `${WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC} ${error.message}`,
    ],
  };
}

async function bindWindowsWfpProbe(): Promise<{
  readonly server: ReturnType<typeof createServer>;
  readonly target: string;
}> {
  const [low, high] = KODAX_WINDOWS_PROXY_PORT_RANGE;
  // Port 0 can repeatedly land inside the WFP permit range. Bind only
  // unprivileged ports below it, retaining the listener through verification.
  const attemptedPorts = new Set<number>();
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let port = randomInt(1024, low);
    while (attemptedPorts.has(port)) port = port + 1 < low ? port + 1 : 1024;
    attemptedPorts.add(port);
    const server = createServer();
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return { server, target: `127.0.0.1:${port}` };
    } catch (error) {
      server.close();
      if (!isFileSystemError(error, 'EADDRINUSE', 'EACCES')) throw error;
      lastError = error;
    }
  }
  throw new Error(
    `[wfp_probe_bind_failed] Could not bind a loopback listener outside `
    + `the Windows sandbox proxy range [${low},${high}].`, { cause: lastError },
  );
}

function windowsRunnerFailureCode(stderr: string): string {
  if (/0x80070005|access (?:is )?denied|拒绝访问/i.test(stderr)) {
    return 'runner_launch_access_denied';
  }
  if (/seclogon|secondary logon/i.test(stderr)) return 'secondary_logon_unavailable';
  return 'wfp_probe_failed';
}

function windowsRunnerSpawnFailureCode(error: Error): string {
  if (isFileSystemError(error, 'ETIMEDOUT')) return 'wfp_probe_timeout';
  if (isFileSystemError(error, 'EACCES', 'EPERM')) return 'runner_launch_access_denied';
  return 'runner_spawn_failed';
}

export async function verifyPreparedWindowsWfp(
  runner: PreparedWindowsSandboxRunner,
): Promise<void> {
  const { server, target } = await bindWindowsWfpProbe();
  try {
    const result = spawnSync(
      runner.srtWin.exe,
      [...runner.srtWin.prependArgs, 'wfp', 'verify', '--target', target],
      {
        cwd: runner.directory,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      },
    );
    const stderr = (result.stderr ?? '').trim();
    if (result.error) {
      throw new Error(
        `[${windowsRunnerSpawnFailureCode(result.error)}] `
        + `Windows sandbox runner failed to start: ${result.error.message}`,
      );
    }
    let output: Readonly<Record<string, unknown>>;
    try {
      output = JSON.parse((result.stdout ?? '').trim()) as Readonly<Record<string, unknown>>;
    } catch {
      const code = result.status === null
        ? 'wfp_probe_timeout'
        : windowsRunnerFailureCode(stderr);
      throw new Error(
        `[${code}] Windows sandbox WFP probe exited ${String(result.status)}`
        + `${result.signal ? ` (signal ${result.signal})` : ''}`
        + ` with unparseable output; stderr: ${stderr || '(empty)'}.`,
      );
    }
    if (result.status === 3) {
      throw new Error(
        `[wfp_fence_inactive] Direct outbound access to ${String(output.target ?? target)} succeeded. `
        + 'Run "kodax sandbox setup" to reinstall the Windows network policy.',
      );
    }
    if (result.status !== 0 || output.egress_probe !== 'blocked') {
      throw new Error(
        `[${windowsRunnerFailureCode(stderr)}] Windows sandbox WFP probe to `
        + `${String(output.target ?? target)} was ${String(output.egress_probe)} `
        + `(exit ${String(result.status)}): ${stderr || '(empty stderr)'}.`,
      );
    }
  } finally {
    server.close();
  }
}

export function windowsSandboxAccountDiagnostics(
  user: ReturnType<typeof getWindowsSandboxUserStatus>,
): string[] {
  const diagnostics: string[] = [];
  if (!user.provisioned) diagnostics.push('Windows sandbox account does not exist.');
  if (!user.sid) diagnostics.push('Windows sandbox account SID is unavailable.');
  if (!user.groupExists || !user.groupSid) diagnostics.push('Windows sandbox local group is unavailable.');
  if (!user.inBuiltinUsers) diagnostics.push('Windows sandbox account is not in the built-in Users group.');
  if (!user.inSandboxGroup) diagnostics.push('Windows sandbox account is not in the sandbox-runtime-users group.');
  if (!user.hiddenFromLogon) diagnostics.push('Windows sandbox account is not hidden from interactive logon.');
  if (!user.credPresent) diagnostics.push('Windows sandbox account credential is unavailable.');
  return diagnostics;
}

function parseBrokerObservation(
  text: string,
): KodaXShellSandboxObservation | undefined {
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null) return undefined;
  const observation = value as Readonly<Record<string, unknown>>;
  if (observation.version !== 1) return undefined;
  if (
    observation.state === 'applied'
    && observation.policyId === 'kodax-workspace-shell-v1'
    && (
      observation.backend === 'windows-restricted-user'
      || observation.backend === 'macos-seatbelt'
      || observation.backend === 'linux-bubblewrap'
      || observation.backend === 'unsupported'
    )
  ) {
    return observation as KodaXShellSandboxObservation;
  }
  if (
    observation.state === 'fallback'
    && observation.reason === 'backend_failed'
    && observation.execution === 'normal_permission_policy'
  ) {
    return observation as KodaXShellSandboxObservation;
  }
  return undefined;
}

export function encodeControlledBrokerRequest(
  request: SandboxBrokerRequest,
): {
  readonly invocationId: string;
  readonly payload: Uint8Array;
  readonly request: SandboxBrokerRequest;
} {
  const invocationId = randomUUID();
  const controlled = { ...request, controlInvocationId: invocationId };
  const payload = Buffer.from(JSON.stringify(controlled), 'utf8');
  if (payload.byteLength > SANDBOX_BROKER_REQUEST_MAX_BYTES) {
    throw new Error(
      `Sandbox broker request exceeded ${SANDBOX_BROKER_REQUEST_MAX_BYTES} bytes.`,
    );
  }
  return { invocationId, payload, request: controlled };
}

export function parseSandboxBrokerControl(
  bytes: Uint8Array,
  invocationId: string,
  expectedBackend: KodaXShellSandboxBackend,
): SandboxBrokerControlObservation | undefined {
  if (bytes.byteLength === 0) return undefined;
  if (bytes.byteLength > SANDBOX_BROKER_CONTROL_MAX_BYTES) {
    throw new Error('Sandbox broker control frame exceeded its byte limit.');
  }
  const payload = Buffer.from(bytes);
  const newline = payload.indexOf(0x0a);
  if (newline < 0 || payload.subarray(newline + 1).some((byte) => byte > 0x20)) {
    throw new Error('Sandbox broker control channel returned an invalid frame boundary.');
  }
  const value = JSON.parse(payload.subarray(0, newline).toString('utf8')) as unknown;
  if (typeof value !== 'object' || value === null) {
    throw new Error('Sandbox broker control channel returned a non-object frame.');
  }
  const frame = value as Readonly<Record<string, unknown>>;
  if (
    frame.version !== 1
    || frame.invocationId !== invocationId
    || typeof frame.observation !== 'object'
    || frame.observation === null
  ) {
    throw new Error('Sandbox broker control frame did not match this invocation.');
  }
  const observation = frame.observation as Readonly<Record<string, unknown>>;
  if (observation.version !== 1) {
    throw new Error('Sandbox broker control observation has an incompatible version.');
  }
  if (observation.state === 'not_started') {
    if (
      observation.diagnostic !== undefined
      && typeof observation.diagnostic !== 'string'
    ) {
      throw new Error('Sandbox broker pre-target diagnostic is invalid.');
    }
    return observation as SandboxBrokerControlObservation;
  }
  const parsed = parseBrokerObservation(JSON.stringify(observation));
  if (parsed === undefined) {
    throw new Error('Sandbox broker control observation is invalid.');
  }
  if (parsed.state === 'applied' && parsed.backend !== expectedBackend) {
    throw new Error('Sandbox broker control observation reported the wrong backend.');
  }
  return parsed;
}

export function collectSandboxBrokerControl(
  child: ReturnType<typeof spawn>,
): Promise<Uint8Array> {
  const control = child.stdio[3];
  if (control === null || control === undefined) {
    return Promise.reject(new Error('Sandbox broker control pipe was not created.'));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error === undefined) resolve(Buffer.concat(chunks));
      else reject(error);
    };
    control.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > SANDBOX_BROKER_CONTROL_MAX_BYTES) {
        finish(new Error('Sandbox broker control frame exceeded its byte limit.'));
        control.destroy();
        return;
      }
      chunks.push(chunk);
    });
    control.once('error', finish);
    control.once('end', () => finish());
  });
}

export function sandboxJavaScriptCommand(): string {
  if (process.env.KODAX_A2A_NODE !== undefined) return process.env.KODAX_A2A_NODE;
  if (process.versions.electron !== undefined) return process.execPath;
  return process.env.KODAX_BUNDLED === 'true' ? 'node' : process.execPath;
}

export async function doctorSandboxRuntime(options: { readonly refresh?: boolean } = {}): Promise<SandboxRuntimeDoctorResult> {
  if (
    options.refresh
    || doctorPromise === undefined
    || Date.now() >= doctorExpiresAt
  ) {
    const probe = inspectSandboxRuntime();
    doctorPromise = probe;
    doctorExpiresAt = Number.POSITIVE_INFINITY;
    void probe.then(
      (result) => {
        if (doctorPromise !== probe) return;
        doctorExpiresAt = result.ready
          ? Number.POSITIVE_INFINITY
          : Date.now() + SANDBOX_NOT_READY_RECHECK_MS;
      },
      () => {
        if (doctorPromise !== probe) return;
        doctorPromise = undefined;
        doctorExpiresAt = 0;
      },
    );
  }
  return doctorPromise;
}

async function inspectSandboxRuntime(): Promise<SandboxRuntimeDoctorResult> {
  const diagnostics: string[] = [];
  if (!SandboxManager.isSupportedPlatform()) diagnostics.push(`Unsupported platform: ${process.platform}.`);
  // ASRT's Windows dependency probe resolves its vendor executable before
  // KodaX can stage that executable outside Electron ASAR. The staged-runner
  // account and WFP checks below are the authoritative Windows readiness test.
  const dependencies = process.platform === 'win32'
    ? { errors: [], warnings: [] }
    : SandboxManager.checkDependencies();
  diagnostics.push(...dependencies.warnings, ...dependencies.errors);
  let setupRequired = dependencies.errors.length > 0;
  if (process.env.KODAX_BUNDLED !== 'true') {
    try {
      const manifest = JSON.parse(
        await readFile(moduleRequire.resolve('@anthropic-ai/sandbox-runtime/package.json'), 'utf8'),
      ) as { readonly version?: unknown };
      if (manifest.version !== KODAX_ASRT_VERSION) {
        setupRequired = true;
        diagnostics.push(`ASRT package version mismatch: expected ${KODAX_ASRT_VERSION}, found ${String(manifest.version)}.`);
      }
    } catch (error: unknown) {
      setupRequired = true;
      diagnostics.push(`ASRT package provenance check failed: ${errorText(error)}`);
    }
  }
  const nodeCommand = sandboxJavaScriptCommand();
  const nodeProbeLaunch = prepareInternalNodeLaunch({
    args: ['--version'],
    env: sanitizedEnvironment(),
    isElectron: nodeCommand === process.execPath && process.versions.electron !== undefined,
  });
  const nodeProbe = spawnSync(nodeCommand, nodeProbeLaunch.args, {
    env: nodeProbeLaunch.env, shell: false, encoding: 'utf8', windowsHide: true, timeout: 5_000,
  });
  if (nodeProbe.status !== 0) {
    setupRequired = true;
    const reason = nodeProbe.error?.message ?? (nodeProbe.stderr.trim() || nodeCommand);
    diagnostics.push(`JavaScript Skill interpreter is unavailable: ${reason}.`);
  }
  if (process.platform === 'win32') {
    try {
      const runner = await prepareWindowsSandboxRunner([], false);
      const user = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
      const accountDiagnostics = windowsSandboxAccountDiagnostics(user);
      if (accountDiagnostics.length > 0 || !user.sid || !user.groupSid) {
        setupRequired = true;
        diagnostics.push(...accountDiagnostics);
      } else {
        const controller = await prepareWindowsShellArtifact(user.groupSid, [], false);
        verifyWindowsSandboxControlDirectory();
        try {
          cachedWindowsSandboxV2Cutover = assertWindowsSandboxV2Cutover(user);
          const readRootWarnings = verifyWindowsV2AccountCompatibility(
            cachedWindowsSandboxV2Cutover,
            controller.path,
          );
          diagnostics.push(...readRootWarnings);
          await verifyPreparedWindowsWfp(runner);
        } catch (error: unknown) {
          setupRequired = true;
          diagnostics.push(errorText(error));
        }
      }
    } catch (error: unknown) {
      setupRequired = true;
      diagnostics.push(errorText(error));
    }
    const legacyTickets = listWindowsSandboxAclPoisonFiles();
    if (legacyTickets.length > 0) {
      diagnostics.push(
        `${WINDOWS_LEGACY_ACL_STATE_IGNORED_DIAGNOSTIC} ${legacyTickets.length} pre-v2 ACL recovery record(s) `
        + 'remain for migration diagnosis; Windows v2 shell admission does not read them.',
      );
    }
  }
  return {
    ready: SandboxManager.isSupportedPlatform() && !setupRequired,
    platform: process.platform,
    version: KODAX_ASRT_VERSION,
    diagnostics,
    setupRequired,
  };
}

export const WINDOWS_SETUP_LOCK_WAIT_MS = 45 * 60_000;

export const WINDOWS_SETUP_ELEVATION_TIMEOUT_MS = 10 * 60_000;

export const WINDOWS_SETUP_STEP_TIMEOUT_MS = 5 * 60_000;

export const WINDOWS_SETUP_CAPABILITY_TIMEOUT_MS = 15 * 60_000;

export const SRT_WIN_SETUP_FAILURES: Readonly<Record<number, string>> = {
  12: 'WFP filter install failed',
  13: 'filters already exist with a different configuration',
  14: 'sandbox user provisioning failed',
};

function pendingWindowsSshAclCleanup(
  previous: PreviousWindowsSandboxV2CutoverIdentity | undefined, nonce: string,
): { readonly legacyAclCleanup?: WindowsLegacyAclCleanup } {
  if (previous?.legacyAclCleanup !== undefined) return { legacyAclCleanup: previous.legacyAclCleanup };
  if (previous === undefined || previous.version < 10
    || (previous.version >= WINDOWS_SANDBOX_V2_SETUP_VERSION && !previous.installing)) return {};
  const home = path.resolve(process.env.USERPROFILE ?? os.homedir());
  const excluded = windowsSandboxAclExclusions(home);
  const oldRoots = previous.setupReadRoots.filter((root) => excluded.some((entry) => (
    isInside(root, entry) || isInside(entry, root)
  )));
  return { legacyAclCleanup: {
    roots: [...new Set([...oldRoots, ...excluded, ...windowsSandboxSshCleanupRoots(home)])],
    sandboxGroupSid: previous.sandboxGroupSid, filesystemCapabilityNonce: nonce,
  } };
}

function verifyWindowsV2AccountCompatibility(
  marker: WindowsSandboxV2CutoverMarker,
  executable: string,
): readonly string[] {
  const result = spawnSync(
    executable,
    ['__verify-null-device', marker.sandboxUserSid],
    {
      env: sanitizedEnvironment(),
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 5_000,
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr.trim() || `exit ${String(result.status)}`);
    throw windowsSandboxV2CutoverError(
      `The sandbox account NUL-device compatibility ACE is missing or unsafe: ${reason}`,
    );
  }
  const home = path.resolve(process.env.USERPROFILE ?? os.homedir());
  const readRoots = existingMinimalWindowsAclGuardRoots(windowsSandboxAclRoots(
    marker.setupReadRoots, home, windowsSandboxAclExclusions(home),
  ));
  if (readRoots.length === 0) return [];
  const readProof = spawnSync(executable, ['__verify-account-capabilities'], {
    env: sanitizedEnvironment(), encoding: 'utf8', shell: false, windowsHide: true, timeout: 5_000,
    input: JSON.stringify({ sandboxSid: marker.sandboxUserSid, sandboxGroupSid: marker.sandboxGroupSid,
      filesystemCapabilityNonce: marker.filesystemCapabilityNonce, readRoots }),
  });
  if (readProof.error !== undefined || readProof.status !== 0) {
    const reason = readProof.error?.message ?? (readProof.stderr.trim() || `exit ${String(readProof.status)}`);
    throw new Error(`Windows sandbox setup filesystem capabilities are missing or unsafe: ${reason}`);
  }
  return readProof.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

interface StandaloneBrokerLaunch {
  readonly args: readonly string[];
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly gateFile?: string;
}

interface WindowsGatedLaunchTarget {
  readonly args: readonly string[];
  readonly command: string;
  readonly controlPipe: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

async function prepareWindowsGatedLaunch(
  target: WindowsGatedLaunchTarget,
  requestDirectory: string,
): Promise<Required<StandaloneBrokerLaunch>> {
  const gateFile = path.join(
    requestDirectory,
    `kodax-asrt-gate-${process.pid}-${randomUUID()}.json`,
  );
  await writeFile(gateFile, JSON.stringify(target), { mode: 0o600 });
  const gateLaunch = prepareJavaScriptChildLaunch({
    args: ['-e', WINDOWS_STANDALONE_BROKER_GATE_SOURCE, gateFile],
    env: sanitizedEnvironment(),
    isElectron: process.versions.electron !== undefined,
  });
  return { ...gateLaunch, gateFile };
}

function writeSandboxGate(
  child: ReturnType<typeof spawn>,
  closeAfterWrite: boolean,
): Promise<void> {
  const input = child.stdin;
  if (input === null) return Promise.reject(new Error('Sandbox gate stdin is unavailable.'));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => { input.removeListener('error', onError); };
    const settle = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => settle(error);
    input.once('error', onError);
    if (closeAfterWrite) input.end('go\n', settle);
    else input.write('go\n', settle);
  });
}

function closeSandboxGate(child: ReturnType<typeof spawn>): Promise<void> {
  const input = child.stdin;
  if (input === null || input.destroyed || input.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => { input.removeListener('error', onError); };
    const settle = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => settle(error);
    input.once('error', onError);
    input.end(settle);
  });
}

export function existingMinimalWindowsAclGuardRoots(
  candidates: readonly string[],
): string[] {
  const existing = [...new Set(candidates.map((candidate) => path.resolve(candidate)))]
    .filter((candidate) => statSync(candidate, { throwIfNoEntry: false }) !== undefined)
    .sort((left, right) => left.length - right.length);
  const roots: string[] = [];
  for (const candidate of existing) {
    if (!roots.some((root) => isInside(root, candidate))) roots.push(candidate);
  }
  return roots;
}

async function sandboxControlDirectory(): Promise<string> {
  return ensureWindowsSandboxControlDirectory();
}

export function resetWindowsArtifactsStateForTest(): void {
  cachedWindowsBootIdentity = undefined;
  doctorPromise = undefined;
  doctorExpiresAt = 0;
  preparedWindowsRunnerPromises.clear();
  preparedWindowsRunner = undefined;
  cachedWindowsSandboxV2Cutover = undefined;
  preparedWindowsShellArtifacts.clear();
  preparedWindowsControlDirectoryPromise = undefined;
}
