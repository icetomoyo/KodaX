import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { windowsSandboxAclExclusions, windowsSandboxAclRoots } from '../windows-sandbox-read-policy.js';
import { emitKodaXDiagnostic, KodaXFileLockTimeoutError, withKodaXFileLock } from '@kodax-ai/agent';
import { KODAX_WINDOWS_PROXY_PORT_RANGE, resolveWindowsSandboxV2Executable, WINDOWS_SANDBOX_V2_PROTOCOL } from '../windows-sandbox-v2.js';
import { NativeArtifactError, repairWindowsSandboxControlDirectory, verifyWindowsSandboxControlDirectory, windowsSandboxControlDirectory } from '../windows-native-artifacts.js';
import { openWindowsElevatedSession, SandboxSetupError, type SandboxSetupErrorCode, type SandboxSetupPhase, type WindowsElevatedSession } from '../windows-elevated-setup.js';
import {
  getWindowsSandboxUserStatus,
  type SandboxRuntimeDoctorResult,
  type SandboxSetupOutcome,
} from './common.js';
import {
  doctorHasWindowsSandboxAclCleanupBlock,
  doctorSandboxRuntime,
  errorText,
  existingMinimalWindowsAclGuardRoots,
  invalidateWindowsSandboxV2CutoverForSetup,
  type PreparedWindowsSandboxRunner,
  prepareWindowsSandboxRunner,
  previousWindowsFilesystemCapabilityNonce,
  type PreviousWindowsSandboxV2CutoverIdentity,
  readPreviousWindowsSandboxV2CutoverIdentity,
  recoverWindowsSandboxAcls,
  recoverWindowsV2ExecutionDeniesForSetup,
  requireWindowsSandboxSidIdle,
  retireLegacyWindowsSandboxCutoverForSetup,
  SRT_WIN_SETUP_FAILURES,
  stageWindowsSandboxV2CutoverMarker,
  verifyPreparedWindowsWfp,
  WINDOWS_LEGACY_ACL_MIGRATION_VERSION,
  WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC,
  WINDOWS_SANDBOX_V2_SETUP_VERSION,
  WINDOWS_SETUP_CAPABILITY_TIMEOUT_MS,
  WINDOWS_SETUP_ELEVATION_TIMEOUT_MS,
  WINDOWS_SETUP_LOCK_WAIT_MS,
  WINDOWS_SETUP_STEP_TIMEOUT_MS,
  type WindowsLegacyAclCleanup,
  windowsSandboxAccountDiagnostics,
  windowsSandboxAclSetupBlockWithLock,
  type WindowsSandboxV2CutoverMarker,
  windowsSandboxV2CutoverMarkerFile,
  windowsSandboxV2HostUserSid,
  type WindowsSandboxV2InstallingMarker,
  windowsSandboxV2SetupLockFile,
  withWindowsSandboxAclSetupBlock,
  writeWindowsSandboxV2CutoverMarker,
} from './windows-artifacts.js';
import {
  migrateWindowsLegacyAclGuardsForSetup,
  windowsLegacyAclMigrationIsCurrent,
  windowsSandboxSetupReadRoots,
} from './workspace-policy.js';
import {
  doctorSandboxExecution,
} from './windows-v2-runtime.js';

type WindowsElevatedSessionOpener = (
  runner: PreparedWindowsSandboxRunner,
  onPhase?: (phase: SandboxSetupPhase) => void,
) => Promise<WindowsElevatedSession>;

let openWindowsSetupSession: WindowsElevatedSessionOpener = (runner, onPhase) => (
  openWindowsElevatedSession({
    helper: { command: resolveWindowsSandboxV2Executable({ provision: true }).path },
    srtWin: {
      exe: runner.srtWin.exe,
      prependArgs: runner.srtWin.prependArgs,
      sha256: runner.sha256,
    },
    elevationTimeoutMs: WINDOWS_SETUP_ELEVATION_TIMEOUT_MS,
    ...(onPhase === undefined ? {} : { onPhase }),
  })
);

export function overrideWindowsElevatedSessionForTest(
  opener: WindowsElevatedSessionOpener,
): () => void {
  const previous = openWindowsSetupSession;
  openWindowsSetupSession = opener;
  return () => {
    openWindowsSetupSession = previous;
  };
}

/** Opens the elevated session on first use, so one setup asks for consent at most once. */
function lazyWindowsSetupElevation(
  runner: PreparedWindowsSandboxRunner,
  onPhase?: (phase: SandboxSetupPhase) => void,
) {
  let session: Promise<WindowsElevatedSession> | undefined;
  return {
    session: () => (session ??= openWindowsSetupSession(runner, onPhase)),
    close: async (): Promise<void> => {
      const opened = await session?.catch(() => undefined);
      await opened?.close();
    },
  };
}

type WindowsSetupElevation = ReturnType<typeof lazyWindowsSetupElevation>;

async function runElevatedSrtWin(
  elevation: WindowsSetupElevation,
  args: readonly string[],
): Promise<void> {
  const session = await elevation.session();
  const reply = await session.request({ op: 'srt-win', args }, WINDOWS_SETUP_STEP_TIMEOUT_MS);
  if (reply.exitCode === 0) return;
  const reason = SRT_WIN_SETUP_FAILURES[reply.exitCode] ?? `exit ${reply.exitCode}`;
  throw new SandboxSetupError(
    'elevated_step_failed',
    `srt-win ${args[0] ?? ''} failed (${reason}): ${reply.output}`,
  );
}

function installWindowsSandboxElevated(elevation: WindowsSetupElevation): Promise<void> {
  const [low, high] = KODAX_WINDOWS_PROXY_PORT_RANGE;
  return runElevatedSrtWin(elevation, ['install', '--proxy-port-range', `${low}-${high}`, '--force']);
}

interface WindowsSetupCapabilityRequest {
  readonly aclExclusions: readonly string[];
  readonly legacyAclCleanup?: WindowsLegacyAclCleanup;
  readonly version: 2;
  readonly sandboxSid: string;
  readonly sandboxGroupSid: string;
  readonly filesystemCapabilityNonce: string;
  readonly setupMarkerPath: string;
  readonly setupMarkerSha256: string;
  readonly readRoots: readonly string[];
  readonly writeRoots: readonly string[];
}

type WindowsSetupCapabilityInstaller = (
  request: WindowsSetupCapabilityRequest,
  elevation: WindowsSetupElevation,
) => Promise<void> | void;

const installWindowsSetupCapabilities: WindowsSetupCapabilityInstaller = async (request, elevation) => {
  if (
    !/^S-1-5-21(?:-\d+)+$/i.test(request.sandboxSid)
    || !/^S-1-5-21(?:-\d+)+$/i.test(request.sandboxGroupSid)
    || request.sandboxSid.toLowerCase() === request.sandboxGroupSid.toLowerCase()
    || !path.isAbsolute(request.setupMarkerPath)
    || !/^[0-9a-f]{64}$/i.test(request.setupMarkerSha256)
  ) {
    throw new Error('Windows sandbox account authority is invalid for capability setup.');
  }
  if (request.readRoots.length + request.writeRoots.length > 1_024) {
    throw new Error('Windows sandbox setup capability request exceeds 1024 roots.');
  }
  const session = await elevation.session();
  const controlDirectory = verifyWindowsSandboxControlDirectory();
  const requestFile = path.join(
    controlDirectory,
    `windows-setup-${process.pid}-${randomUUID()}.json`,
  );
  const payload = Buffer.from(JSON.stringify(request), 'utf8');
  if (payload.byteLength > 1024 * 1024) {
    throw new Error('Windows sandbox setup capability request exceeds 1 MiB.');
  }
  const requestSha256 = createHash('sha256').update(payload).digest('hex');
  const envelope = Buffer.from(JSON.stringify({
    version: 1,
    requestPath: requestFile,
    sha256: requestSha256,
  }), 'utf8').toString('base64');
  writeFileSync(requestFile, payload, { flag: 'wx', mode: 0o600 });
  try {
    const reply = await session.request(
      { op: 'account-capabilities', envelope },
      WINDOWS_SETUP_CAPABILITY_TIMEOUT_MS,
    );
    if (reply.exitCode !== 0) {
      throw new SandboxSetupError(
        'elevated_step_failed',
        `Windows sandbox account capability setup failed: ${reply.output || `exit ${reply.exitCode}`}`,
      );
    }
  } finally {
    rmSync(requestFile, { force: true });
  }
};

let windowsSetupCapabilityInstaller: WindowsSetupCapabilityInstaller = installWindowsSetupCapabilities;

export function overrideWindowsSetupCapabilityInstallerForTest(
  installer: WindowsSetupCapabilityInstaller,
): () => void {
  const previous = windowsSetupCapabilityInstaller;
  windowsSetupCapabilityInstaller = installer;
  return () => {
    windowsSetupCapabilityInstaller = previous;
  };
}

async function installWindowsV2AccountCapabilities(
  elevation: WindowsSetupElevation,
  sandboxSid: string,
  sandboxGroupSid: string,
  filesystemCapabilityNonce: string,
  marker: WindowsSandboxV2CutoverMarker | WindowsSandboxV2InstallingMarker,
): Promise<void> {
  const home = path.resolve(process.env.USERPROFILE ?? os.homedir());
  const aclExclusions = windowsSandboxAclExclusions(home);
  await windowsSetupCapabilityInstaller(
    {
      version: 2,
      sandboxSid,
      sandboxGroupSid,
      filesystemCapabilityNonce,
      setupMarkerPath: windowsSandboxV2CutoverMarkerFile(),
      setupMarkerSha256: createHash('sha256')
        .update(JSON.stringify(marker), 'utf8')
        .digest('hex'),
      // The installing marker retains historical roots for migration retries;
      // retired files must not become new ACL installation targets.
      readRoots: existingMinimalWindowsAclGuardRoots(
        windowsSandboxAclRoots(marker.setupReadRoots, home, aclExclusions),
      ),
      writeRoots: [],
      aclExclusions,
      ...('legacyAclCleanup' in marker ? { legacyAclCleanup: marker.legacyAclCleanup } : {}),
    },
    elevation,
  );
}

/**
 * `always` reinstalls a ready generation (explicit CLI setup). `when-launch-fails`
 * rechecks a ready generation inside the lock, so a caller that queued behind a
 * completed setup reuses it instead of asking for consent again.
 */
type WindowsSetupForce = 'never' | 'when-launch-fails' | 'always';

async function setupWindowsSandboxRuntimeWithLock(
  force: WindowsSetupForce,
  onPhase?: (phase: SandboxSetupPhase) => void,
): Promise<SandboxRuntimeDoctorResult> {
  const initial = await doctorSandboxRuntime({ refresh: true });
  if (!initial.ready && !initial.setupRequired) return initial;
  if (initial.ready && force === 'never') return initial;
  if (initial.ready && force === 'when-launch-fails') {
    const executed = await doctorSandboxExecution({ refresh: true });
    if (executed.ready) return executed;
  }
  let runner: PreparedWindowsSandboxRunner;
  try {
    // Migration state lives in the protected native cache. Provisioning the
    // runner creates that cache before a legacy drain marker is published; a
    // normal mkdir would inherit a weaker parent DACL and make later artifact
    // verification fail closed.
    runner = await prepareWindowsSandboxRunner([], true);
  } catch (error: unknown) {
    throw error instanceof NativeArtifactError
      ? new SandboxSetupError(error.code, error.detail, { cause: error })
      : new SandboxSetupError(
        'native_artifact_unavailable',
        `KodaX native sandbox components are unavailable: ${errorText(error)}`,
        { cause: error },
      );
  }
  const elevation = lazyWindowsSetupElevation(runner, onPhase);
  try {
    return await installWindowsSandboxGeneration(initial, runner, elevation);
  } finally {
    await elevation.close();
  }
}

async function installWindowsSandboxGeneration(
  initial: SandboxRuntimeDoctorResult,
  runner: PreparedWindowsSandboxRunner,
  elevation: WindowsSetupElevation,
): Promise<SandboxRuntimeDoctorResult> {
  const filesystemCapabilityNonce = previousWindowsFilesystemCapabilityNonce() ?? randomUUID();
  let previousCutover: PreviousWindowsSandboxV2CutoverIdentity | undefined;
  let previousCutoverInvalid = false;
  try {
    previousCutover = readPreviousWindowsSandboxV2CutoverIdentity();
  } catch (error: unknown) {
    previousCutoverInvalid = true;
    emitKodaXDiagnostic({
      source: 'sandbox:windows-v2-setup',
      level: 'warn',
      message: 'The previous Windows sandbox generation marker is invalid and will be rotated.',
      detail: error,
    });
  }
  const needsSshAclMigration = previousCutover !== undefined && previousCutover.version >= 10
    && (previousCutover.version < WINDOWS_SANDBOX_V2_SETUP_VERSION || previousCutover.installing);
  if (needsSshAclMigration && previousCutover !== undefined) {
    await requireWindowsSandboxSidIdle(
      previousCutover.sandboxUserSid,
      'Windows sandbox SSH ACL migration requires idle sandbox processes; close sandboxed shells and retry "kodax sandbox setup".',
    );
  }
  // Versioned setup owns migration. Retire legacy markers without placing a
  // hard-timeout delay in front of every upgrade; a healthy fixed account is
  // updated in place, as in Codex, so existing sessions keep their identity.
  await retireLegacyWindowsSandboxCutoverForSetup();
  // Keep the old roots/nonce available if elevation is cancelled or cleanup fails.
  if (!needsSshAclMigration) await invalidateWindowsSandboxV2CutoverForSetup();
  const oldUser = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
  const oldSid = oldUser.sid;
  const accountIsHealthy = windowsSandboxAccountDiagnostics(oldUser).length === 0
    && oldUser.sid !== undefined
    && oldUser.groupSid !== undefined;
  const previousIdentityMatches = previousCutover === undefined || (
    oldUser.sid === previousCutover.sandboxUserSid
    && oldUser.groupSid === previousCutover.sandboxGroupSid
    && windowsSandboxV2HostUserSid() === previousCutover.hostUserSid
  );
  const canReuseCurrentAccount = accountIsHealthy
    && !previousCutoverInvalid
    && previousIdentityMatches;
  recoverWindowsV2ExecutionDeniesForSetup();
  let controlStateFailure: unknown;
  try {
    verifyWindowsSandboxControlDirectory();
  } catch (error: unknown) {
    controlStateFailure = error;
  }
  if (controlStateFailure !== undefined) {
    if (existsSync(windowsSandboxControlDirectory())) {
      if (oldUser.sid === undefined && oldUser.provisioned !== false) {
        throw new Error(
          '[windows_control_repair_sid_unavailable] The native shell control directory needs '
          + 'repair, but the provisioned sandbox account SID is unavailable; repair cannot '
          + 'safely prove that no sandbox process still holds a control-state handle.',
        );
      }
      if (oldSid !== undefined) {
        await requireWindowsSandboxSidIdle(
          oldSid,
          'The native shell control directory needs repair while the sandbox account still has '
          + 'a live process; close sandboxed shells and retry "kodax sandbox setup".',
        );
      }
    }
    try {
      repairWindowsSandboxControlDirectory();
    } catch (repairError: unknown) {
      throw new AggregateError(
        [controlStateFailure, repairError],
        'Windows native shell control state verification and setup repair both failed.',
      );
    }
    const repaired = await doctorSandboxRuntime({ refresh: true });
    if (repaired.ready) return repaired;
  }
  if (canReuseCurrentAccount) {
    const needsLegacyAclMigration = (previousCutover?.version ?? 0)
      < WINDOWS_LEGACY_ACL_MIGRATION_VERSION
      && !windowsLegacyAclMigrationIsCurrent(oldUser.groupSid!);
    if (needsLegacyAclMigration) {
      await requireWindowsSandboxSidIdle(
        oldUser.sid!,
        'Legacy Windows sandbox ACL migration requires the sandbox account to be idle; '
        + 'close sandboxed shells and retry "kodax sandbox setup".',
      );
      migrateWindowsLegacyAclGuardsForSetup(oldUser.sid!, oldUser.groupSid!);
    }
    await installWindowsSandboxElevated(elevation);
    const installedUser = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
    if (installedUser.sid === undefined || installedUser.groupSid === undefined) {
      throw new Error('Windows sandbox setup did not return complete account SIDs.');
    }
    if (installedUser.sid !== oldUser.sid || installedUser.groupSid !== oldUser.groupSid) {
      throw new Error('Windows sandbox in-place setup unexpectedly changed its account identity.');
    }
    resolveWindowsSandboxV2Executable({
      sandboxReadSid: installedUser.groupSid,
      provision: true,
    });
    const nextCutover: WindowsSandboxV2CutoverMarker = {
      version: WINDOWS_SANDBOX_V2_SETUP_VERSION,
      protocol: WINDOWS_SANDBOX_V2_PROTOCOL,
      generationNonce: randomUUID(),
      filesystemCapabilityNonce,
      hostUserSid: windowsSandboxV2HostUserSid(),
      sandboxUserSid: installedUser.sid,
      sandboxGroupSid: installedUser.groupSid,
      setupReadRoots: windowsSandboxSetupReadRoots(),
    };
    const installingCutover = stageWindowsSandboxV2CutoverMarker(nextCutover, previousCutover);
    await installWindowsV2AccountCapabilities(
      elevation,
      installedUser.sid,
      installedUser.groupSid,
      filesystemCapabilityNonce,
      installingCutover,
    );
    await verifyPreparedWindowsWfp(runner);
    writeWindowsSandboxV2CutoverMarker(nextCutover);
    return doctorSandboxRuntime({ refresh: true });
  }

  if (oldSid !== undefined) {
    await requireWindowsSandboxSidIdle(
      oldSid,
      'The Windows sandbox account still has a live process; '
      + 'close sandboxed shells and retry "kodax sandbox setup".',
    );
  }

  const setupBlock = await windowsSandboxAclSetupBlockWithLock();
  if (setupBlock !== undefined) return withWindowsSandboxAclSetupBlock(initial, setupBlock);
  if (oldSid !== undefined) {
    await recoverWindowsSandboxAcls();
    if (oldUser.groupSid === undefined) {
      throw new Error(
        'The legacy Windows sandbox group SID is unavailable; exact ACL migration cannot proceed.',
      );
    }
    migrateWindowsLegacyAclGuardsForSetup(oldSid, oldUser.groupSid);
    await runElevatedSrtWin(elevation, ['uninstall']);
  }

  await installWindowsSandboxElevated(elevation);
  const installedUser = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
  const installedDiagnostics = windowsSandboxAccountDiagnostics(installedUser);
  if (installedDiagnostics.length > 0 || installedUser.sid === undefined || installedUser.groupSid === undefined) {
    throw new Error(`Windows sandbox setup remained incomplete: ${installedDiagnostics.join(' ')}`);
  }
  if (oldSid !== undefined && installedUser.sid === oldSid) {
    throw new Error('Windows sandbox account rotation did not produce a new SID; v2 remains fail-closed.');
  }
  resolveWindowsSandboxV2Executable({
    sandboxReadSid: installedUser.groupSid,
    provision: true,
  });
  const nextCutover: WindowsSandboxV2CutoverMarker = {
    version: WINDOWS_SANDBOX_V2_SETUP_VERSION,
    protocol: WINDOWS_SANDBOX_V2_PROTOCOL,
    generationNonce: randomUUID(),
    filesystemCapabilityNonce,
    hostUserSid: windowsSandboxV2HostUserSid(),
    sandboxUserSid: installedUser.sid,
    sandboxGroupSid: installedUser.groupSid,
    setupReadRoots: windowsSandboxSetupReadRoots(),
  };
  const installingCutover = stageWindowsSandboxV2CutoverMarker(nextCutover, previousCutover);
  await installWindowsV2AccountCapabilities(
    elevation,
    installedUser.sid,
    installedUser.groupSid,
    filesystemCapabilityNonce,
    installingCutover,
  );
  await verifyPreparedWindowsWfp(runner);
  writeWindowsSandboxV2CutoverMarker(nextCutover);
  return doctorSandboxRuntime({ refresh: true });
}

/**
 * A caller that finds another setup running waits for it, then rechecks the
 * finished state inside the lock. The wait outlasts one complete setup,
 * including a slow UAC approval.
 */
async function runWindowsSandboxSetup(
  force: WindowsSetupForce,
  onPhase?: (phase: SandboxSetupPhase) => void,
): Promise<SandboxRuntimeDoctorResult> {
  await mkdir(path.dirname(windowsSandboxV2SetupLockFile()), { recursive: true, mode: 0o700 });
  const waiting = setTimeout(() => onPhase?.('waiting-for-other-setup'), 1_000);
  try {
    return await withKodaXFileLock(
      windowsSandboxV2SetupLockFile(),
      () => {
        clearTimeout(waiting);
        return setupWindowsSandboxRuntimeWithLock(force, onPhase);
      },
      WINDOWS_SETUP_LOCK_WAIT_MS,
    );
  } catch (error: unknown) {
    if (error instanceof KodaXFileLockTimeoutError) {
      throw new SandboxSetupError(
        'setup_lock_busy',
        `Another sandbox setup is still running after ${WINDOWS_SETUP_LOCK_WAIT_MS / 60_000} minutes.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    clearTimeout(waiting);
  }
}

/**
 * Explicit setup: always reinstalls the current generation. Blocks until setup
 * finishes, including the wait for UAC consent (up to 10 minutes).
 */
export async function setupSandboxRuntime(
  options: { readonly onProgress?: (phase: SandboxSetupPhase) => void } = {},
): Promise<SandboxRuntimeDoctorResult> {
  if (process.platform !== 'win32') return doctorSandboxRuntime({ refresh: true });
  return runWindowsSandboxSetup('always', options.onProgress);
}

function sandboxSetupErrorCode(error: unknown): SandboxSetupErrorCode {
  if (error instanceof SandboxSetupError) return error.code;
  if (error instanceof NativeArtifactError) return error.code;
  return 'setup_failed';
}

export function sandboxSetupGuidance(
  doctor: SandboxRuntimeDoctorResult,
): readonly string[] {
  if (doctor.platform === 'linux' || doctor.platform === 'darwin') {
    return posixSandboxSetupGuidance(doctor);
  }
  if (doctor.ready) {
    return [
      `KodaX sandbox is active (${doctor.platform}, ASRT ${doctor.version}).`,
    ];
  }
  if (doctor.platform === 'win32') {
    const cleanupDiagnostic = doctor.diagnostics.find(
      (diagnostic) => diagnostic.startsWith(WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC),
    );
    if (cleanupDiagnostic !== undefined) {
      return [cleanupDiagnostic.slice(WINDOWS_SANDBOX_ACL_CLEANUP_DIAGNOSTIC.length).trim()];
    }
    return [
      'Run "kodax sandbox setup". Windows will show a UAC prompt for the one-time sandbox account and network policy setup.',
      'The terminal itself does not need to be started as Administrator; approve the UAC prompt when it appears.',
    ];
  }
  return [
    `KodaX sandbox is not supported on ${doctor.platform}.`,
  ];
}

function posixSandboxSetupGuidance(doctor: SandboxRuntimeDoctorResult): readonly string[] {
  const lines = [doctor.ready
    ? `KodaX sandbox is active (${doctor.platform}, ASRT ${doctor.version}).`
    : `KodaX sandbox is unavailable (${doctor.platform}, ASRT ${doctor.version}).`];
  // ASRT reports warning and error text together in the public doctor result.
  // Preserve the evidence; do not infer missing packages from readiness alone.
  lines.push(...doctor.diagnostics);
  if (doctor.diagnostics.some((line) => (
    /^(?:seccomp(?:[- ]helper)?|apply-seccomp)\b.*(?:not available|unavailable|not found|missing)/i.test(line)
  ))) {
    lines.push('Warning: the ASRT seccomp helper (apply-seccomp) is unavailable or degraded; Unix socket restrictions may be unavailable. This warning alone does not make doctor unready. Optional repair: restore the ASRT helper for this platform and architecture in the application distribution.');
  }
  if (doctor.ready) return lines;
  if (doctor.diagnostics.some((line) => (
    /JavaScript Skill interpreter is unavailable|\bnode(?:\.exe)?\b.*\bENOENT\b|\bENOENT\b.*\bnode(?:\.exe)?\b/i.test(line)
  ))) {
    lines.push(
      'Optional interpreter repair: KodaX reuses KODAX_A2A_NODE when provided, or Electron\'s own executable in Node mode (ELECTRON_RUN_AS_NODE). Check that this executable can run; Electron does not require Node.js on PATH.',
      'For a standalone bundled CLI without an available interpreter, optionally install Node.js (>=22.4.0) on PATH or set KODAX_A2A_NODE to an existing Node.js executable.',
    );
  }
  const missing = doctor.diagnostics.filter((line) => /not installed|not found|missing|ENOENT/i.test(line));
  const packages = [
    ...(doctor.platform === 'linux' ? [
      ['bubblewrap', /\b(?:bubblewrap|bwrap)\b/i],
      ['socat', /\bsocat\b/i],
    ] as const : []),
    ['ripgrep', /\b(?:ripgrep|rg)\b/i],
  ] as const;
  const dependencies = packages.filter(([, pattern]) => missing.some((line) => pattern.test(line)))
    .map(([name]) => name).join(' ');
  if (dependencies) {
    lines.push('Optional sandbox backend repair: install only the dependencies reported missing.');
    if (doctor.platform === 'linux') {
      lines.push(
        `Debian/Ubuntu: sudo apt install ${dependencies}`,
        `Fedora/RHEL: sudo dnf install ${dependencies}`,
        `Arch Linux: sudo pacman -S ${dependencies}`,
      );
    } else {
      lines.push(`Homebrew: brew install ${dependencies}`);
    }
  }
  lines.push(
    'Ordinary tools continue under the normal permission policy when the sandbox is unavailable; installing dependencies is not a prerequisite. Explicit sandbox-only calls do not execute without isolation.',
    'After optional repair, rerun "kodax sandbox doctor".',
  );
  return lines;
}

/**
 * Setup/onboarding helper. It may trigger the Windows UAC installer, but never
 * invokes a macOS/Linux package manager or silently widens execution.
 */
export async function prepareSandboxRuntimeForSetup(
  options: {
    readonly allowElevation?: boolean;
    readonly initialDoctor?: SandboxRuntimeDoctorResult;
    /** Setup blocks, including the wait for UAC consent; this reports where it is. */
    readonly onProgress?: (phase: SandboxSetupPhase) => void;
  } = {},
): Promise<SandboxSetupOutcome> {
  const initial = options.initialDoctor ?? await doctorSandboxRuntime({ refresh: true });
  if (initial.ready) {
    return {
      status: 'ready',
      attempted: false,
      doctor: initial,
      guidance: sandboxSetupGuidance(initial),
    };
  }
  if (doctorHasWindowsSandboxAclCleanupBlock(initial)) {
    return {
      status: 'unavailable',
      attempted: false,
      doctor: initial,
      guidance: sandboxSetupGuidance(initial),
    };
  }
  if (!initial.setupRequired) {
    return {
      status: 'unavailable',
      attempted: false,
      doctor: initial,
      guidance: sandboxSetupGuidance(initial),
    };
  }
  if (initial.platform !== 'win32' || options.allowElevation === false) {
    return {
      status: 'unavailable',
      attempted: false,
      doctor: initial,
      guidance: sandboxSetupGuidance(initial),
    };
  }
  try {
    const launchFailed = initial.diagnostics.some((diagnostic) => (
      diagnostic.startsWith('Sandbox launch probe failed:')
    ));
    await runWindowsSandboxSetup(launchFailed ? 'when-launch-fails' : 'never', options.onProgress);
    const doctor = await doctorSandboxExecution({ refresh: true });
    if (doctor.ready) {
      return { status: 'ready', attempted: true, doctor, guidance: sandboxSetupGuidance(doctor) };
    }
    const launchFailure = doctor.diagnostics.find((diagnostic) => (
      diagnostic.startsWith('Sandbox launch probe failed:')
    ));
    return {
      status: 'unavailable',
      attempted: true,
      doctor,
      guidance: sandboxSetupGuidance(doctor),
      error: launchFailure ?? (doctor.diagnostics.join(' ') || 'Sandbox setup finished without a ready sandbox.'),
      code: launchFailure === undefined ? 'setup_failed' : 'launch_probe_failed',
    };
  } catch (error: unknown) {
    const doctor = await doctorSandboxRuntime({ refresh: true });
    const code = sandboxSetupErrorCode(error);
    return {
      status: code === 'elevation_cancelled' ? 'cancelled' : 'unavailable',
      attempted: true,
      doctor,
      guidance: sandboxSetupGuidance(doctor),
      error: errorText(error),
      code,
    };
  }
}
