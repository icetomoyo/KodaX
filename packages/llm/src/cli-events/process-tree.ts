import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  ALREADY_EXITED,
  buildWindowsTerminateExactScript,
  capturedWindowsProcessesGone,
  captureWindowsProcessTreeInSnapshot,
  collectDescendantIdentities,
  isChildProcessExited,
  mergeWindowsProcessTreeCaptures,
  parseWindowsNativeProcessRows,
  parseWindowsProcessSnapshotJson,
  parseWmicProcessSnapshot,
  readWindowsTerminationResult,
  signalPosixPidTree,
  TERMINATED,
  UNKNOWN,
  waitForCapturedWindowsProcessesExit,
  waitForChildProcessExit,
  waitForPosixPidTreeExit,
  WINDOWS_NATIVE_SNAPSHOT_SCRIPT,
  WINDOWS_PROCESS_SNAPSHOT_CIM_SCRIPT,
  type ProcessTreeKillResult,
  type ProcessTreeKillStatus,
  type WindowsProcessIdentity,
  type WindowsProcessTreeCapture,
  type WindowsTerminationResult,
} from '../process-tree-core.js';

export type { ProcessTreeKillResult, ProcessTreeKillStatus };

const TASKKILL_TIMEOUT_MS = 2_000;
const FORCE_WAIT_MS = 2_000;
const NATIVE_SNAPSHOT_TIMEOUT_MS = 5_000;

function readWindowsProcessSnapshotFallback(): WindowsProcessIdentity[] | undefined {
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    WINDOWS_PROCESS_SNAPSHOT_CIM_SCRIPT,
  ], {
    encoding: 'utf8',
    timeout: NATIVE_SNAPSHOT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (!result.error && result.status === 0) {
    const snapshot = parseWindowsProcessSnapshotJson(result.stdout);
    if (snapshot.length > 0) return snapshot;
  }

  const cutoffUnixMs = Date.now();
  const wmic = spawnSync('wmic', [
    'process',
    'get',
    'CreationDate,ParentProcessId,ProcessId',
    '/format:list',
  ], {
    encoding: 'utf8',
    timeout: NATIVE_SNAPSHOT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (wmic.error || wmic.status !== 0) return undefined;
  return parseWmicProcessSnapshot(wmic.stdout, cutoffUnixMs);
}

// CLI providers snapshot the process table when their child starts and exits.
// A PowerShell probe compiles C# and blocks the event loop for about a second,
// which stalls every session of a shared Host. The Host installs the same
// native helper the agent runtime uses; standalone consumers keep PowerShell.
let windowsProcessHelperResolver: (() => string) | undefined;
let windowsProcessHelper: string | null | undefined;

export function installCliWindowsProcessHelper(resolve: (() => string) | undefined): void {
  windowsProcessHelperResolver = resolve;
  windowsProcessHelper = undefined;
}

function readWindowsProcessSnapshotFromHelper(): WindowsProcessIdentity[] | undefined {
  if (windowsProcessHelper === undefined) {
    try {
      windowsProcessHelper = windowsProcessHelperResolver?.() ?? null;
    } catch {
      // The PowerShell probe below is the documented fallback.
      windowsProcessHelper = null;
    }
  }
  if (windowsProcessHelper === null) return undefined;
  const result = spawnSync(windowsProcessHelper, ['__process-snapshot'], {
    encoding: 'utf8',
    timeout: NATIVE_SNAPSHOT_TIMEOUT_MS,
    windowsHide: true,
  });
  // A helper that cannot start will not start next time either.
  if (result.error && (result.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') windowsProcessHelper = null;
  if (result.error || result.status !== 0) return undefined;
  return parseWindowsNativeProcessRows(result.stdout);
}

function readWindowsProcessSnapshotNative(): WindowsProcessIdentity[] | undefined {
  const helped = readWindowsProcessSnapshotFromHelper();
  if (helped !== undefined) return helped;
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    WINDOWS_NATIVE_SNAPSHOT_SCRIPT,
  ], {
    encoding: 'utf8',
    timeout: NATIVE_SNAPSHOT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return undefined;
  return parseWindowsNativeProcessRows(result.stdout);
}

function readWindowsProcessSnapshot(): WindowsProcessIdentity[] | undefined {
  const nativeSnapshot = readWindowsProcessSnapshotNative();
  return nativeSnapshot ?? readWindowsProcessSnapshotFallback();
}

function terminateCapturedWindowsProcesses(
  captured: readonly WindowsProcessIdentity[],
  includeSnapshot = false,
): WindowsTerminationResult {
  const targets = [...captured].reverse().filter((identity) => /^\d+$/.test(identity.creationTime));
  if (targets.length === 0) return { terminationAttempted: false };
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    buildWindowsTerminateExactScript(targets, includeSnapshot),
  ], {
    encoding: 'utf8',
    timeout: TASKKILL_TIMEOUT_MS,
    windowsHide: true,
  });
  return readWindowsTerminationResult(result.stdout ?? '', !result.error && result.status === 0);
}

const windowsCaptureByChild = new WeakMap<ChildProcess, WindowsProcessTreeCapture>();

export function rememberChildProcessTree(child: ChildProcess): string | undefined {
  if (
    process.platform !== 'win32'
    || child.pid === undefined
  ) return undefined;
  const tracked = windowsCaptureByChild.get(child);
  if (tracked !== undefined && !isChildProcessExited(child)) {
    const refreshed = captureWindowsProcessTreeInSnapshot(
      child.pid,
      tracked.root.creationTime,
      readWindowsProcessSnapshot(),
    );
    windowsCaptureByChild.set(child, mergeWindowsProcessTreeCaptures(refreshed, tracked) ?? tracked);
    return tracked.root.creationTime;
  }
  const snapshot = readWindowsProcessSnapshot();
  if (tracked !== undefined && isChildProcessExited(child)) {
    if (snapshot === undefined) return tracked.root.creationTime;
    const currentRoot = snapshot.find((identity) => identity.pid === child.pid);
    if (
      currentRoot !== undefined
      && currentRoot.creationTime !== tracked.root.creationTime
    ) return tracked.root.creationTime;
    const descendants = collectDescendantIdentities(
      snapshot,
      tracked.root.pid,
      tracked.root.creationTime,
    );
    windowsCaptureByChild.set(child, mergeWindowsProcessTreeCaptures({
      root: tracked.root,
      descendants: descendants.filter((identity) => identity.creationTime !== '0'),
      uncertainDescendantPids: descendants
        .filter((identity) => identity.creationTime === '0')
        .map((identity) => identity.pid),
      completeTree: tracked.completeTree,
    }, tracked) ?? tracked);
    return tracked.root.creationTime;
  }
  let root = snapshot?.find((identity) => (
    identity.pid === child.pid && identity.creationTime !== '0'
  ));
  if (root === undefined && snapshot !== undefined && !isChildProcessExited(child)) {
    root = readWindowsProcessSnapshot()?.find((identity) => (
      identity.pid === child.pid && identity.creationTime !== '0'
    ));
  }
  if (root === undefined || isChildProcessExited(child)) return undefined;
  windowsCaptureByChild.set(child, {
    root,
    descendants: [],
    uncertainDescendantPids: [],
    completeTree: false,
  });
  return root.creationTime;
}

async function killCapturedWindowsTree(
  capture: WindowsProcessTreeCapture,
): Promise<ProcessTreeKillResult> {
  const captured = [capture.root, ...capture.descendants];
  const termination = terminateCapturedWindowsProcesses(captured, capture.completeTree);
  if (!capture.completeTree) return UNKNOWN;
  if (termination.snapshot !== undefined
    && capturedWindowsProcessesGone(capture, termination.snapshot) === true) return TERMINATED;
  if (await waitForCapturedWindowsProcessesExit(capture, FORCE_WAIT_MS, readWindowsProcessSnapshot)) {
    return TERMINATED;
  }
  if (!termination.terminationAttempted) return UNKNOWN;
  terminateCapturedWindowsProcesses(captured);
  return await waitForCapturedWindowsProcessesExit(capture, FORCE_WAIT_MS, readWindowsProcessSnapshot)
    ? TERMINATED
    : UNKNOWN;
}

export async function killChildProcessTree(child: ChildProcess): Promise<ProcessTreeKillResult> {
  let windowsTreeResult: ProcessTreeKillResult | undefined;
  if (process.platform === 'win32' && child.pid !== undefined) {
    const tracked = windowsCaptureByChild.get(child);
    const capture = tracked === undefined
      ? undefined
      : captureWindowsProcessTreeInSnapshot(child.pid, tracked.root.creationTime, readWindowsProcessSnapshot());
    const reusable = mergeWindowsProcessTreeCaptures(capture, tracked);
    if (reusable !== undefined) windowsCaptureByChild.set(child, reusable);
    if (capture === undefined && reusable === undefined) return UNKNOWN;
    if (
      isChildProcessExited(child)
      && reusable !== undefined
      && !reusable.completeTree
      && reusable.descendants.length === 0
    ) {
      return UNKNOWN;
    }
    windowsTreeResult = capture === undefined
      ? (reusable === undefined
          ? UNKNOWN
          : await killCapturedWindowsTree(reusable))
      : capture === null
        ? (reusable === undefined
            ? UNKNOWN
            : await killCapturedWindowsTree(reusable))
        : await killCapturedWindowsTree(reusable ?? capture);
    if (await waitForChildProcessExit(child, FORCE_WAIT_MS)) {
      return windowsTreeResult.status === 'unknown' ? UNKNOWN : TERMINATED;
    }
    return UNKNOWN;
  }

  if (child.pid !== undefined && process.platform !== 'win32') {
    if (!signalPosixPidTree(child.pid, 'SIGTERM')) {
      return ALREADY_EXITED;
    }
    if (await waitForPosixPidTreeExit(child.pid, FORCE_WAIT_MS)) {
      return TERMINATED;
    }
    signalPosixPidTree(child.pid, 'SIGKILL');
    return await waitForPosixPidTreeExit(child.pid, FORCE_WAIT_MS)
      ? TERMINATED
      : UNKNOWN;
  }

  if (isChildProcessExited(child)) {
    return process.platform === 'win32' && child.pid !== undefined
      ? UNKNOWN
      : ALREADY_EXITED;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    return isChildProcessExited(child) && windowsTreeResult?.status !== 'unknown'
      ? TERMINATED
      : UNKNOWN;
  }
  if (await waitForChildProcessExit(child, FORCE_WAIT_MS)) {
    return windowsTreeResult?.status === 'unknown' ? UNKNOWN : TERMINATED;
  }

  try {
    child.kill('SIGKILL');
  } catch {
    // Best-effort cleanup.
  }
  if (!await waitForChildProcessExit(child, FORCE_WAIT_MS)) return UNKNOWN;
  return windowsTreeResult?.status === 'unknown' ? UNKNOWN : TERMINATED;
}
