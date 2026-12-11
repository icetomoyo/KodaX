import type { ChildProcess } from 'node:child_process';

/**
 * Shared OS process-tree primitives used by both `@kodax-ai/llm` (CLI provider
 * child cleanup) and `@kodax-ai/agent` (managed process runtime).
 *
 * Intentionally pure / child_process-free at runtime so each consumer owns its
 * own subprocess invocation, helper caching, and diagnostic reporting.
 */

export type ProcessTreeKillStatus = 'terminated' | 'already-exited' | 'unknown';

export interface ProcessTreeKillResult {
  readonly status: ProcessTreeKillStatus;
}

export const TERMINATED: ProcessTreeKillResult = Object.freeze({ status: 'terminated' });
export const ALREADY_EXITED: ProcessTreeKillResult = Object.freeze({ status: 'already-exited' });
export const UNKNOWN: ProcessTreeKillResult = Object.freeze({ status: 'unknown' });

export const NATIVE_PARENT_PROCESS_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class KodaXNativeProcessSnapshot {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
  private struct ProcessEntry32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry32 entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry32 entry);
  [StructLayout(LayoutKind.Sequential)]
  private struct FileTime {
    public uint Low;
    public uint High;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr process, out FileTime creation, out FileTime exit, out FileTime kernel, out FileTime user);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll")]
  private static extern void GetSystemTimeAsFileTime(out FileTime systemTime);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);
  private static ulong ReadCreationTime(uint processId) {
    var process = OpenProcess(0x1000, false, processId);
    if (process == IntPtr.Zero) return 0;
    try {
      FileTime creation, exit, kernel, user;
      if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return 0;
      return ((ulong)creation.High << 32) | creation.Low;
    } finally {
      CloseHandle(process);
    }
  }
  public static int TerminateExact(uint processId, ulong expectedCreationTime) {
    var process = OpenProcess(0x1001, false, processId);
    if (process == IntPtr.Zero) return 0;
    try {
      FileTime creation, exit, kernel, user;
      if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return 0;
      var actual = (((ulong)creation.High << 32) | creation.Low) / 10000;
      if (actual != expectedCreationTime) return 2;
      return TerminateProcess(process, 1) ? 1 : 0;
    } finally {
      CloseHandle(process);
    }
  }
  public static string ReadRows() {
    FileTime cutoffTime;
    GetSystemTimeAsFileTime(out cutoffTime);
    var cutoff = (((ulong)cutoffTime.High << 32) | cutoffTime.Low) / 10000;
    var snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) return string.Empty;
    var rows = new StringBuilder();
    var entry = new ProcessEntry32();
    entry.dwSize = (uint)Marshal.SizeOf(entry);
    try {
      if (!Process32First(snapshot, ref entry)) return string.Empty;
      do {
        var creationTime = ReadCreationTime(entry.th32ProcessID) / 10000;
        if (creationTime == 0 || creationTime <= cutoff) {
          rows.Append(entry.th32ProcessID).Append(',').Append(entry.th32ParentProcessID).Append(',').Append(creationTime).Append('\n');
        }
        entry.dwSize = (uint)Marshal.SizeOf(entry);
      } while (Process32Next(snapshot, ref entry));
      return rows.ToString();
    } finally {
      CloseHandle(snapshot);
    }
  }
}`;

export const WINDOWS_PROCESS_SNAPSHOT_CIM_SCRIPT = [
  '$cutoff = [DateTime]::UtcNow',
  '$items = try { @(Get-CimInstance Win32_Process -ErrorAction Stop) } catch { @(Get-WmiObject Win32_Process -ErrorAction Stop) }',
  '$rows = @($items | ForEach-Object {',
  "  $creationTime = '0'",
  '  try {',
  '    $created = $_.CreationDate',
  '    if ($created -isnot [DateTime]) { $created = [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$created) }',
  '    $created = $created.ToUniversalTime()',
  '    if ($created -le $cutoff) { $creationTime = ([long][Math]::Floor($created.ToFileTimeUtc() / 10000)).ToString() }',
  '  } catch {}',
  '  [PSCustomObject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; creationTime = $creationTime }',
  '})',
  '$rows | ConvertTo-Json -Compress',
].join('\n');

export const WINDOWS_NATIVE_SNAPSHOT_SCRIPT = [
  "$source = @'",
  NATIVE_PARENT_PROCESS_SOURCE,
  "'@",
  'Add-Type -TypeDefinition $source',
  '[KodaXNativeProcessSnapshot]::ReadRows()',
].join('\n');

export const WINDOWS_TERMINATION_COMPLETED = 'KODAX_TERMINATION_COMPLETED';
export const WINDOWS_SNAPSHOT_COMPLETED = 'KODAX_SNAPSHOT_COMPLETED';

export function isChildProcessExited(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function waitForChildProcessExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (isChildProcessExited(child)) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('error', onExit);
  });
}

export function signalPosixPidTree(pid: number, signal: NodeJS.Signals): boolean {
  let signaled = false;
  try {
    process.kill(-pid, signal);
    signaled = true;
  } catch {
    // The child may not be a process-group leader (older registrations or
    // callers that did not use detached:true). Fall back to direct PID below.
  }

  try {
    process.kill(pid, signal);
    signaled = true;
  } catch {
    // If the group signal succeeded, the direct PID may already be gone.
  }
  return signaled;
}

export function signalTargetExists(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function isPosixPidTreeAlive(pid: number): boolean {
  return signalTargetExists(-pid) || signalTargetExists(pid);
}

export async function waitForPosixPidTreeExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPosixPidTreeAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isPosixPidTreeAlive(pid);
}

export interface WindowsProcessIdentity {
  readonly pid: number;
  readonly parentPid: number;
  readonly creationTime: string;
}

export interface WindowsProcessTreeCapture {
  readonly root: WindowsProcessIdentity;
  readonly descendants: readonly WindowsProcessIdentity[];
  readonly uncertainDescendantPids: readonly number[];
  readonly completeTree: boolean;
}

export interface WindowsTerminationResult {
  readonly terminationAttempted: boolean;
  readonly snapshot?: readonly WindowsProcessIdentity[];
}

export function parseWindowsProcessSnapshotJson(stdout: string): WindowsProcessIdentity[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.flatMap((row) => {
      if (typeof row !== 'object' || row === null) return [];
      const record = row as Record<string, unknown>;
      const pid = Number(record.pid);
      const parentPid = Number(record.parentPid);
      const creationTime = typeof record.creationTime === 'string'
        ? record.creationTime
        : String(record.creationTime ?? '0');
      if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(parentPid)) return [];
      return [{
        pid,
        parentPid,
        creationTime: /^\d+$/.test(creationTime) ? creationTime : '0',
      }];
    });
  } catch {
    return [];
  }
}

export function parseWmicCreationTime(
  value: string,
): { readonly identity: string; readonly unixMs: number } | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-])(\d{3})$/.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, fraction, sign, offset] = match;
  const localMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.slice(0, 3)),
  );
  const offsetMs = Number(offset) * 60_000 * (sign === '+' ? 1 : -1);
  const unixMs = localMs - offsetMs;
  if (!Number.isFinite(unixMs)) return undefined;
  return {
    identity: (BigInt(unixMs) + 11_644_473_600_000n).toString(),
    unixMs,
  };
}

export function parseWmicProcessSnapshot(
  stdout: string,
  cutoffUnixMs: number,
): WindowsProcessIdentity[] | undefined {
  const snapshot = stdout.split(/\r?\n\s*\r?\n/).flatMap((block) => {
    const values = new Map(
      block.split(/\r?\n/).flatMap((line): Array<[string, string]> => {
        const separator = line.indexOf('=');
        return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)]];
      }),
    );
    const pid = Number(values.get('ProcessId'));
    const parentPid = Number(values.get('ParentProcessId'));
    const creationTime = values.get('CreationDate');
    const parsedCreationTime = creationTime === undefined
      ? undefined
      : parseWmicCreationTime(creationTime);
    if (
      !Number.isFinite(pid)
      || pid <= 0
      || !Number.isFinite(parentPid)
      || parsedCreationTime === undefined
      || parsedCreationTime.unixMs > cutoffUnixMs
    ) return [];
    return [{ pid, parentPid, creationTime: parsedCreationTime.identity }];
  });
  return snapshot.length > 0 ? snapshot : undefined;
}

export function parseWindowsNativeProcessRows(stdout: string): WindowsProcessIdentity[] | undefined {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.some((line) => !/^\d+,\d+,\d+$/.test(line))) return undefined;
  const snapshot = lines.flatMap((line) => {
    const [pidText, parentText, creationTime = '0'] = line.split(',', 3);
    const pid = Number(pidText);
    const parentPid = Number(parentText);
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(parentPid)) return [];
    return [{ pid, parentPid, creationTime }];
  });
  return snapshot.length > 0 ? snapshot : undefined;
}

export function windowsCreationAtLeast(
  childCreationTime: string,
  parentCreationTime: string | undefined,
): boolean {
  if (
    childCreationTime === '0'
    || parentCreationTime === undefined
    || parentCreationTime === '0'
  ) return true;
  try {
    return BigInt(childCreationTime) >= BigInt(parentCreationTime);
  } catch {
    return false;
  }
}

export function collectDescendantIdentities(
  snapshot: readonly WindowsProcessIdentity[],
  parentPid: number,
  parentCreationTime?: string,
): WindowsProcessIdentity[] {
  const children = new Map<number, WindowsProcessIdentity[]>();
  for (const identity of snapshot) {
    children.set(identity.parentPid, [
      ...(children.get(identity.parentPid) ?? []),
      identity,
    ]);
  }

  const descendants: WindowsProcessIdentity[] = [];
  const pending: Array<{
    readonly pid: number;
    readonly creationTime?: string;
    readonly ancestryVerified: boolean;
  }> = [{
    pid: parentPid,
    ...(parentCreationTime === undefined ? {} : { creationTime: parentCreationTime }),
    ancestryVerified: parentCreationTime !== undefined && parentCreationTime !== '0',
  }];
  const seen = new Set<number>([parentPid]);
  while (pending.length > 0) {
    const parent = pending.shift();
    if (parent === undefined) break;
    for (const child of children.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      if (!windowsCreationAtLeast(child.creationTime, parent.creationTime)) continue;
      seen.add(child.pid);
      const ancestryVerified = parent.ancestryVerified
        && child.creationTime !== '0';
      descendants.push(ancestryVerified
        ? child
        : { ...child, creationTime: '0' });
      pending.push({
        pid: child.pid,
        creationTime: child.creationTime,
        ancestryVerified,
      });
    }
  }
  return descendants;
}

export function captureWindowsProcessTreeInSnapshot(
  pid: number,
  expectedProcessStartIdentity: string,
  snapshot: readonly WindowsProcessIdentity[] | undefined,
): WindowsProcessTreeCapture | null | undefined {
  if (snapshot === undefined) return undefined;
  const root = snapshot.find((identity) => identity.pid === pid);
  if (root === undefined) return null;
  if (
    root.creationTime === '0'
    || root.creationTime !== expectedProcessStartIdentity
  ) return null;
  const descendants = collectDescendantIdentities(
    snapshot,
    pid,
    root.creationTime,
  );
  return {
    root,
    descendants: descendants.filter((identity) => identity.creationTime !== '0'),
    uncertainDescendantPids: descendants
      .filter((identity) => identity.creationTime === '0')
      .map((identity) => identity.pid),
    completeTree: true,
  };
}

export function currentCapturedWindowsPids(
  captured: readonly WindowsProcessIdentity[],
  snapshot: readonly WindowsProcessIdentity[] | undefined,
): Set<number> | undefined {
  if (snapshot === undefined) return undefined;
  const uncertainPids = new Set(
    snapshot
      .filter((identity) => identity.creationTime === '0')
      .map((identity) => identity.pid),
  );
  if (captured.some((identity) => uncertainPids.has(identity.pid))) return undefined;
  const currentKeys = new Set(
    snapshot
      .filter((identity) => identity.creationTime !== '0')
      .map((identity) => `${identity.pid}:${identity.creationTime}`),
  );
  return new Set(
    captured
      .filter((identity) => identity.creationTime !== '0')
      .filter((identity) => currentKeys.has(`${identity.pid}:${identity.creationTime}`))
      .map((identity) => identity.pid),
  );
}

export function capturedWindowsProcessesGone(
  capture: WindowsProcessTreeCapture,
  snapshot: readonly WindowsProcessIdentity[] | undefined,
): boolean | undefined {
  if (snapshot === undefined) return undefined;
  const known = currentCapturedWindowsPids(
    [capture.root, ...capture.descendants],
    snapshot,
  );
  if (known === undefined) return undefined;
  if (known.size > 0) return false;
  if (capture.completeTree) {
    return capture.uncertainDescendantPids.every((pid) => (
      !snapshot.some((identity) => identity.pid === pid)
    ))
      ? true
      : undefined;
  }
  // A userspace capture that lost its root cannot prove that an exited
  // intermediate did not leave a detached descendant behind.
  return undefined;
}

export function capturedWindowsPidMayBeAlive(capture: WindowsProcessTreeCapture): boolean {
  return [
    capture.root.pid,
    ...capture.descendants.map((identity) => identity.pid),
    ...capture.uncertainDescendantPids,
  ].some(signalTargetExists);
}

export async function waitForCapturedWindowsProcessesExit(
  capture: WindowsProcessTreeCapture,
  timeoutMs: number,
  readSnapshot: () => readonly WindowsProcessIdentity[] | undefined,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!capturedWindowsPidMayBeAlive(capture)) {
      return capturedWindowsProcessesGone(capture, readSnapshot()) === true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return capturedWindowsProcessesGone(capture, readSnapshot()) === true;
}

export function readWindowsTerminationResult(
  stdout: string,
  succeeded: boolean,
): WindowsTerminationResult {
  const lines = stdout.trim().split(/\r?\n/);
  const terminated = lines.indexOf(WINDOWS_TERMINATION_COMPLETED);
  const completed = lines.indexOf(WINDOWS_SNAPSHOT_COMPLETED);
  return {
    // Snapshot failure must not erase a completed termination or suppress retry.
    terminationAttempted: succeeded || terminated >= 0,
    snapshot: succeeded && terminated >= 0 && completed > terminated
      ? parseWindowsNativeProcessRows(lines.slice(terminated + 1, completed).join('\n'))
      : undefined,
  };
}

export function buildWindowsTerminateExactScript(
  targets: readonly WindowsProcessIdentity[],
  includeSnapshot: boolean,
): string {
  const commands = targets.map((identity) => (
    `[KodaXNativeProcessSnapshot]::TerminateExact(${identity.pid}, [UInt64]${identity.creationTime}) | Out-Null`
  ));
  return [
    "$source = @'",
    NATIVE_PARENT_PROCESS_SOURCE,
    "'@",
    'Add-Type -TypeDefinition $source',
    ...commands,
    ...(includeSnapshot ? [
      `[Console]::Out.WriteLine('${WINDOWS_TERMINATION_COMPLETED}')`,
      '[Console]::Out.Flush()',
      '[Console]::Out.Write([KodaXNativeProcessSnapshot]::ReadRows())',
      `[Console]::Out.WriteLine('${WINDOWS_SNAPSHOT_COMPLETED}')`,
      '[Console]::Out.Flush()',
    ] : []),
  ].join('\n');
}

/** Preserve exact identities even after an exited intermediate breaks ancestry. */
export function mergeWindowsProcessTreeCaptures(
  current: WindowsProcessTreeCapture | null | undefined,
  retained: WindowsProcessTreeCapture | undefined,
): WindowsProcessTreeCapture | undefined {
  if (current === undefined || current === null) return retained;
  if (retained === undefined) return current;
  if (current.root.pid !== retained.root.pid
    || current.root.creationTime !== retained.root.creationTime) return retained;
  const descendants = new Map<string, WindowsProcessIdentity>();
  for (const identity of [...retained.descendants, ...current.descendants]) {
    descendants.set(`${identity.pid}:${identity.creationTime}`, identity);
  }
  return {
    root: current.root,
    descendants: [...descendants.values()],
    uncertainDescendantPids: [...new Set([...retained.uncertainDescendantPids, ...current.uncertainDescendantPids])],
    completeTree: current.completeTree || retained.completeTree,
  };
}
