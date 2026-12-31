import { readRuntimeOwnerProcessStartIdentity } from '../runtime-daemon/state.js';
import { runtimeErrorCode, RuntimeStatusLockCleanupError, RuntimeStatusLockTimeoutError } from './errors.js';
import type {
  AbandonedRuntimeLockFile,
  RuntimeStatusLockFileIdentity,
  RuntimeStatusLockOwnerState,
  RuntimeStatusLockRecord,
} from './internal-types.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { writeRuntimeTextAtomic } from './atomic-writes.js';

const writers = new Map<string, Promise<void>>();
const activeAsyncLocks = new Set<string>();

function runtimeLockKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function withRuntimeStatusFileLockAsync<T>(
  file: string, operation: () => Promise<T>,
): Promise<T> {
  const key = runtimeLockKey(file);
  const previous = writers.get(key);
  let done!: () => void;
  const turn = new Promise<void>(resolve => { done = resolve; });
  writers.set(key, turn);
  try {
    await previous;
    const deadline = performance.now() + 2000;
    let release: () => void;
    for (let delay = 5;; delay = Math.min(100, delay * 2)) {
      try { release = acquireRuntimeStatusLock(file); break; }
      catch (error) {
        if (!(error instanceof RuntimeStatusLockTimeoutError) || performance.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    activeAsyncLocks.add(key);
    try { return await operation(); }
    finally {
      activeAsyncLocks.delete(key);
      release();
    }
  } finally {
    done();
    if (writers.get(key) === turn) writers.delete(key);
  }
}

// Legacy synchronous fences (including recovery and Stop) cannot yield. Fail
// closed on contention instead of freezing every Session waiting for the owner.
export function withRuntimeStatusFileLock<T>(
  statusFile: string,
  operation: () => T,
): T {
  if (activeAsyncLocks.has(runtimeLockKey(statusFile))) {
    const lockFile = `${statusFile}.lock`;
    emitKodaXDiagnostic({
      source: 'runtime.status.lock',
      level: 'error',
      message: 'Synchronous runtime status lock requested while an async lock is held in the same process.',
      detail: { statusFile, lockFile },
    });
    throw new RuntimeStatusLockTimeoutError(lockFile);
  }
  const release = acquireRuntimeStatusLock(statusFile);
  let result: T;
  try { result = operation(); }
  catch (error) {
    try { release(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Runtime status operation and cleanup both failed'); }
    throw error;
  }
  release();
  return result;
}

function acquireRuntimeStatusLock(statusFile: string): () => void {
  const lockFile = `${statusFile}.lock`;
  const deadline = performance.now() + 2_000;
  const token = randomUUID();
  retryAbandonedRuntimeLockCleanup(lockFile);
  reconcileRuntimeStatusLockCandidates(lockFile, deadline);
  let acquired = !hasRuntimeStatusAcquisitionGateFiles(lockFile)
    && createRuntimeStatusLockFile(lockFile, token);
  if (!acquired) {
    try {
      acquired = withRuntimeStatusAcquisitionGate(lockFile, deadline, () => {
        if (fs.existsSync(lockFile)) {
          if (
            runtimeStatusLockOwnerState(lockFile, runtimeLockProbeBudget(deadline))
              !== "gone"
          ) return false;
          const stale = readRuntimeStatusLockRecord(lockFile);
          if (stale === undefined) return false;
          tryRemoveRuntimeStatusLockOwnedBy(lockFile, stale.token);
          if (fs.existsSync(lockFile)) return false;
        }
        return createRuntimeStatusLockFile(lockFile, token);
      });
    } catch (error: unknown) {
      if (readRuntimeStatusLockRecord(lockFile)?.token === token) {
        try {
          removeRuntimeStatusLockOwnedBy(lockFile, token);
        } catch (cleanupError: unknown) {
          rememberAbandonedRuntimeLockFile(
            lockFile,
            lockFile,
            token,
            "blocking",
          );
          throw new AggregateError(
            [error, cleanupError],
            "Runtime status lock acquisition and cleanup both failed",
          );
        }
      }
      throw error;
    }
    if (!acquired) throw new RuntimeStatusLockTimeoutError(lockFile);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { removeRuntimeStatusLockOwnedBy(lockFile, token); }
    catch (error) {
      rememberAbandonedRuntimeLockFile(lockFile, lockFile, token, 'blocking');
      throw new RuntimeStatusLockCleanupError(error);
    }
  };
}

let runtimeProcessStartIdentity: string | undefined;

let runtimeProcessStartIdentityRead = false;

function currentRuntimeProcessStartIdentity(): string | undefined {
  if (!runtimeProcessStartIdentityRead) {
    const identity = readRuntimeOwnerProcessStartIdentity(process.pid);
    runtimeProcessStartIdentity = process.platform === 'win32'
      ? (identity !== undefined && /^\d+$/.test(identity)
          ? `windows:${BigInt(identity) - 11_644_473_600_000n}` : undefined)
      : identity;
    runtimeProcessStartIdentityRead = true;
  }
  return runtimeProcessStartIdentity;
}

const abandonedRuntimeLockFiles = new Map<string, AbandonedRuntimeLockFile>();

const runtimeStatusHardLinkDisabledFamilies = new Set<string>();

const runtimeStatusCandidateWarningFamilies = new Set<string>();

function rememberAbandonedRuntimeLockFile(
  file: string,
  family: string,
  token: string,
  kind: AbandonedRuntimeLockFile["kind"],
  fileIdentity?: RuntimeStatusLockFileIdentity,
): void {
  abandonedRuntimeLockFiles.set(file, {
    family,
    token,
    kind,
    ...(fileIdentity === undefined ? {} : { fileIdentity }),
  });
  if (kind === "candidate") runtimeStatusHardLinkDisabledFamilies.add(family);
}

function runtimeStatusLockRecord(
  token: string,
  ticket?: number,
): RuntimeStatusLockRecord {
  const processStartIdentity = currentRuntimeProcessStartIdentity();
  return {
    pid: process.pid,
    createdAt: Date.now(),
    token,
    ...(processStartIdentity === undefined
      ? {}
      : { processStartIdentity }),
    ...(ticket === undefined ? {} : { ticket }),
  };
}

function readRuntimeStatusLockRecord(
  file: string,
): RuntimeStatusLockRecord | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (
      !isRecord(value)
      || !Number.isSafeInteger(value.pid)
      || typeof value.pid !== "number"
      || value.pid <= 0
      || !Number.isFinite(value.createdAt)
      || typeof value.createdAt !== "number"
      || typeof value.token !== "string"
      || (
        value.processStartIdentity !== undefined
        && typeof value.processStartIdentity !== "string"
      )
      || (
        value.ticket !== undefined
        && (
          typeof value.ticket !== "number"
          || !Number.isSafeInteger(value.ticket)
          || value.ticket <= 0
        )
      )
    ) return undefined;
    return {
      pid: value.pid,
      createdAt: value.createdAt,
      token: value.token,
      ...(value.processStartIdentity === undefined
        ? {}
        : { processStartIdentity: value.processStartIdentity }),
      ...(value.ticket === undefined ? {} : { ticket: value.ticket }),
    };
  } catch {
    return undefined;
  }
}

function runtimeStatusLockOwnerState(
  lockFile: string,
  processProbeTimeoutMs = 1_000,
): RuntimeStatusLockOwnerState {
  const parsed = readRuntimeStatusLockRecord(lockFile);
  if (parsed === undefined) return "unknown";
  try {
    try {
      process.kill(parsed.pid, 0);
    } catch (error: unknown) {
      return runtimeErrorCode(error) === "ESRCH" ? "gone" : "unknown";
    }
    if (typeof parsed.processStartIdentity !== "string") return "alive";
    const currentIdentity = parsed.pid === process.pid
      ? currentRuntimeProcessStartIdentity()
      : readRuntimeProcessStartIdentity(parsed.pid, processProbeTimeoutMs);
    if (currentIdentity === undefined) return "unknown";
    return currentIdentity === parsed.processStartIdentity ? "alive" : "gone";
  } catch {
    return "unknown";
  }
}

function createRuntimeStatusLockFile(
  lockFile: string,
  token: string,
  ticket?: number,
): boolean {
  if (runtimeStatusHardLinkDisabledFamilies.has(lockFile)) {
    return createRuntimeStatusLockFileByExclusiveWrite(lockFile, token, ticket);
  }
  const candidate = `${lockFile}.candidate.${process.pid}.${randomUUID()}`;
  let descriptor: number | undefined;
  let operationCompleted = false;
  let operationError: unknown;
  let acquired = false;
  let fallbackToExclusiveWrite = false;
  try {
    descriptor = fs.openSync(candidate, "wx", 0o600);
    fs.writeFileSync(
      descriptor,
      JSON.stringify(runtimeStatusLockRecord(token, ticket)),
      "utf-8",
    );
    fs.closeSync(descriptor);
    descriptor = undefined;
    try {
      fs.linkSync(candidate, lockFile);
      acquired = true;
      operationCompleted = true;
    } catch (error: unknown) {
      const code = runtimeErrorCode(error);
      if (code === "EEXIST") {
        operationCompleted = true;
      } else if (runtimeStatusHardLinkUnavailable(code)) {
        operationCompleted = true;
        fallbackToExclusiveWrite = true;
      } else {
        throw error;
      }
    }
  } catch (error: unknown) {
    operationError = error;
  }
  const cleanupErrors: unknown[] = [];
  if (descriptor !== undefined) {
    try {
      fs.closeSync(descriptor);
    } catch (error: unknown) {
      cleanupErrors.push(error);
    }
  }
  try {
    fs.rmSync(candidate, { force: true });
  } catch (error: unknown) {
    rememberAbandonedRuntimeLockFile(
      candidate,
      lockFile,
      token,
      "candidate",
    );
    cleanupErrors.push(error);
  }
  if (!operationCompleted) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [operationError, ...cleanupErrors],
        `Runtime status lock publication and cleanup both failed: ${lockFile}`,
      );
    }
    throw operationError;
  }
  if (cleanupErrors.length > 0) {
    if (!runtimeStatusCandidateWarningFamilies.has(lockFile)) {
      runtimeStatusCandidateWarningFamilies.add(lockFile);
      emitKodaXDiagnostic({
        source: "runtime.status.lock",
        level: "warn",
        message: "Runtime status lock candidate cleanup was deferred; using exclusive creation for this lock family.",
        detail: { lockFile, cleanupErrors },
      });
    }
  }
  if (fallbackToExclusiveWrite) {
    return createRuntimeStatusLockFileByExclusiveWrite(lockFile, token, ticket);
  }
  return acquired;
}

function runtimeStatusHardLinkUnavailable(code: string | undefined): boolean {
  return code === "EACCES"
    || code === "EPERM"
    || code === "ENOTSUP"
    || code === "EOPNOTSUPP"
    || code === "ENOSYS"
    || code === "EXDEV";
}

function createRuntimeStatusLockFileByExclusiveWrite(
  lockFile: string,
  token: string,
  ticket?: number,
): boolean {
  let descriptor: number | undefined;
  let created = false;
  let createdIdentity: RuntimeStatusLockFileIdentity | undefined;
  let operationError: unknown;
  try {
    descriptor = fs.openSync(lockFile, "wx", 0o600);
    created = true;
    createdIdentity = runtimeStatusLockDescriptorIdentity(descriptor);
    fs.writeFileSync(
      descriptor,
      JSON.stringify(runtimeStatusLockRecord(token, ticket)),
      "utf-8",
    );
    fs.closeSync(descriptor);
    descriptor = undefined;
    return true;
  } catch (error: unknown) {
    if (!created && runtimeErrorCode(error) === "EEXIST") return false;
    operationError = error;
  }
  const cleanupErrors: unknown[] = [];
  if (descriptor !== undefined) {
    try {
      fs.closeSync(descriptor);
    } catch (error: unknown) {
      cleanupErrors.push(error);
    }
  }
  if (created) {
    try {
      fs.rmSync(lockFile, { force: true });
    } catch (error: unknown) {
      rememberAbandonedRuntimeLockFile(
        lockFile,
        lockFile,
        token,
        "unpublished",
        createdIdentity,
      );
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [operationError, ...cleanupErrors],
      `Runtime fallback status lock creation and cleanup both failed: ${lockFile}`,
    );
  }
  throw operationError;
}

function withRuntimeStatusAcquisitionGate<T>(
  lockFile: string,
  deadline: number,
  operation: () => T,
): T {
  const token = randomUUID();
  const choosingFile = `${lockFile}.choosing.${token}`;
  const claimFile = `${lockFile}.claim.${token}`;
  let operationCompleted = false;
  let operationResult!: T;
  let operationError: unknown;
  try {
    writeRuntimeTextAtomic(
      choosingFile,
      JSON.stringify(runtimeStatusLockRecord(token)),
    );
    const existingClaims = runtimeStatusGateFiles(lockFile, "claim")
      .map((file) => readRuntimeStatusLockRecord(file)?.ticket)
      .filter((ticket): ticket is number => ticket !== undefined);
    const ticket = Math.max(0, ...existingClaims) + 1;
    if (!Number.isSafeInteger(ticket)) {
      throw new Error(`Runtime status lock ticket overflow: ${lockFile}`);
    }
    writeRuntimeTextAtomic(
      claimFile,
      JSON.stringify(runtimeStatusLockRecord(token, ticket)),
    );
    removeRuntimeStatusLockOwnedBy(choosingFile, token);
    waitForRuntimeStatusGateTurn(lockFile, claimFile, ticket, token, deadline);
    operationResult = operation();
    operationCompleted = true;
  } catch (error: unknown) {
    operationError = error;
  }
  const cleanupErrors: unknown[] = [];
  for (const ownedFile of [
    claimFile,
    choosingFile,
  ]) {
    if (!fs.existsSync(ownedFile)) continue;
    try {
      removeRuntimeStatusLockOwnedBy(ownedFile, token);
    } catch (error: unknown) {
      rememberAbandonedRuntimeLockFile(
        ownedFile,
        lockFile,
        token,
        "blocking",
      );
      cleanupErrors.push(error);
    }
  }
  if (!operationCompleted) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [operationError, ...cleanupErrors],
        "Runtime status acquisition and gate cleanup both failed",
      );
    }
    throw operationError;
  }
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(
      cleanupErrors,
      "Runtime status acquisition gate cleanup failed",
    );
  }
  return operationResult;
}

function waitForRuntimeStatusGateTurn(
  lockFile: string,
  claimFile: string,
  ticket: number,
  token: string,
  deadline: number,
): void {
  {
    let blocked = false;
    for (const choosing of runtimeStatusGateFiles(lockFile, "choosing")) {
      if (choosing === `${lockFile}.choosing.${token}`) continue;
      if (!removeGoneRuntimeStatusGateFile(choosing, deadline)) blocked = true;
    }
    for (const claim of runtimeStatusGateFiles(lockFile, "claim")) {
      if (claim === claimFile) continue;
      const record = readRuntimeStatusLockRecord(claim);
      if (record?.ticket === undefined) {
        blocked = true;
        continue;
      }
      if (
        record.ticket > ticket
        || (record.ticket === ticket && record.token.localeCompare(token) > 0)
      ) continue;
      if (!removeGoneRuntimeStatusGateFile(claim, deadline)) blocked = true;
    }
    if (!blocked) return;
    throw new RuntimeStatusLockTimeoutError(lockFile);
  }
}

function runtimeStatusGateFiles(
  lockFile: string,
  kind: "choosing" | "claim",
): string[] {
  const directory = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.${kind}.`;
  try {
    return fs.readdirSync(directory)
      .filter((name) => (
        name.startsWith(prefix)
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
          .test(name.slice(prefix.length))
      ))
      .map((name) => path.join(directory, name));
  } catch (error: unknown) {
    if (runtimeErrorCode(error) === "ENOENT") return [];
    throw error;
  }
}

function hasRuntimeStatusAcquisitionGateFiles(lockFile: string): boolean {
  const directory = path.dirname(lockFile);
  const basename = path.basename(lockFile);
  const prefixes = [`${basename}.choosing.`, `${basename}.claim.`];
  try {
    return fs.readdirSync(directory).some((name) => prefixes.some((prefix) => (
      name.startsWith(prefix)
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        .test(name.slice(prefix.length))
    )));
  } catch (error: unknown) {
    if (runtimeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function removeGoneRuntimeStatusGateFile(
  file: string,
  deadline: number,
): boolean {
  if (!fs.existsSync(file)) return true;
  if (
    runtimeStatusLockOwnerState(file, runtimeLockProbeBudget(deadline)) !== "gone"
  ) return false;
  const record = readRuntimeStatusLockRecord(file);
  if (record === undefined) return false;
  tryRemoveRuntimeStatusLockOwnedBy(file, record.token);
  return !fs.existsSync(file);
}

function retryAbandonedRuntimeLockCleanup(lockFile: string): void {
  for (const [file, abandoned] of [...abandonedRuntimeLockFiles]) {
    if (abandoned.family !== lockFile) continue;
    if (!fs.existsSync(file)) {
      abandonedRuntimeLockFiles.delete(file);
      continue;
    }
    if (abandoned.kind === "unpublished") {
      if (abandoned.fileIdentity === undefined) {
        throw new RuntimeStatusLockCleanupError(
          new Error(`Runtime unpublished lock identity is unavailable: ${file}`),
        );
      }
      const currentIdentity = runtimeStatusLockPathIdentity(file);
      if (!runtimeStatusLockFileIdentityEquals(
        currentIdentity,
        abandoned.fileIdentity,
      )) {
        abandonedRuntimeLockFiles.delete(file);
        continue;
      }
      try {
        fs.rmSync(file, { force: true });
        abandonedRuntimeLockFiles.delete(file);
      } catch (error: unknown) {
        throw new RuntimeStatusLockCleanupError(error);
      }
      continue;
    }
    const record = readRuntimeStatusLockRecord(file);
    if (record?.token !== abandoned.token) {
      abandonedRuntimeLockFiles.delete(file);
      continue;
    }
    try {
      removeRuntimeStatusLockOwnedBy(file, abandoned.token);
      abandonedRuntimeLockFiles.delete(file);
    } catch (error: unknown) {
      if (abandoned.kind === "blocking") throw error;
    }
  }
  const hasCandidate = [...abandonedRuntimeLockFiles.values()].some(
    (abandoned) => (
      abandoned.family === lockFile && abandoned.kind === "candidate"
    ),
  );
  if (!hasCandidate) {
    runtimeStatusHardLinkDisabledFamilies.delete(lockFile);
    runtimeStatusCandidateWarningFamilies.delete(lockFile);
  }
}

function reconcileRuntimeStatusLockCandidates(
  lockFile: string,
  deadline: number,
): void {
  const candidates = runtimeStatusLockCandidateFiles(lockFile);
  for (const candidate of candidates) {
    const record = readRuntimeStatusLockRecord(candidate);
    if (
      record === undefined
      || runtimeStatusLockOwnerState(
        candidate,
        runtimeLockProbeBudget(deadline),
      ) !== "gone"
    ) continue;
    try {
      tryRemoveRuntimeStatusLockOwnedBy(candidate, record.token);
    } catch (error: unknown) {
      rememberAbandonedRuntimeLockFile(
        candidate,
        lockFile,
        record.token,
        "candidate",
      );
      if (!runtimeStatusCandidateWarningFamilies.has(lockFile)) {
        runtimeStatusCandidateWarningFamilies.add(lockFile);
        emitKodaXDiagnostic({
          source: "runtime.status.lock",
          level: "warn",
          message: "A prior Runtime lock candidate could not be removed; using exclusive creation for this lock family.",
          detail: { lockFile, candidate, error },
        });
      }
    }
  }
  const candidateRemains = runtimeStatusLockCandidateFiles(lockFile).length > 0;
  if (candidateRemains) {
    runtimeStatusHardLinkDisabledFamilies.add(lockFile);
  } else if (![...abandonedRuntimeLockFiles.values()].some(
    (abandoned) => (
      abandoned.family === lockFile && abandoned.kind === "candidate"
    ),
  )) {
    runtimeStatusHardLinkDisabledFamilies.delete(lockFile);
    runtimeStatusCandidateWarningFamilies.delete(lockFile);
  }
}

function runtimeStatusLockCandidateFiles(lockFile: string): string[] {
  const directory = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.candidate.`;
  try {
    return fs.readdirSync(directory)
      .filter((name) => (
        name.startsWith(prefix)
        && /^\d+\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
          .test(name.slice(prefix.length))
      ))
      .map((name) => path.join(directory, name));
  } catch (error: unknown) {
    if (runtimeErrorCode(error) === "ENOENT") return [];
    throw error;
  }
}

function runtimeStatusLockDescriptorIdentity(
  descriptor: number,
): RuntimeStatusLockFileIdentity {
  const stat = fs.fstatSync(descriptor, { bigint: true });
  return { device: stat.dev, inode: stat.ino };
}

function runtimeStatusLockPathIdentity(
  file: string,
): RuntimeStatusLockFileIdentity | undefined {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return { device: stat.dev, inode: stat.ino };
  } catch (error: unknown) {
    if (runtimeErrorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function runtimeStatusLockFileIdentityEquals(
  left: RuntimeStatusLockFileIdentity | undefined,
  right: RuntimeStatusLockFileIdentity,
): boolean {
  return left !== undefined
    && left.device === right.device
    && left.inode === right.inode;
}

function runtimeLockProbeBudget(deadline: number): number {
  return Math.max(0, Math.min(1_000, Math.floor(deadline - performance.now())));
}

function tryRemoveRuntimeStatusLockOwnedBy(
  lockFile: string,
  token: string,
): boolean {
  if (!fs.existsSync(lockFile)) return false;
  const parsed = readRuntimeStatusLockRecord(lockFile);
  if (parsed?.token !== token) return false;
  fs.rmSync(lockFile, { force: true });
  return true;
}

function removeRuntimeStatusLockOwnedBy(lockFile: string, token: string): void {
  if (!fs.existsSync(lockFile)) {
    throw new Error(`Runtime status lock ownership disappeared: ${lockFile}`);
  }
  const parsed = readRuntimeStatusLockRecord(lockFile);
  if (parsed?.token !== token) {
    throw new Error(`Runtime status lock ownership changed: ${lockFile}`);
  }
  fs.rmSync(lockFile, { force: true });
}

function readRuntimeProcessStartIdentity(
  pid: number,
  timeoutMs = 1_000,
): string | undefined {
  if (timeoutMs <= 0) return undefined;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      return fields[19] === undefined ? undefined : `linux:${fields[19]}`;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") {
    const result = spawnSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`,
    ], { encoding: "utf-8", timeout: timeoutMs, windowsHide: true });
    const value = result.status === 0 ? result.stdout.trim() : "";
    return /^\d+$/.test(value) ? `windows:${value}` : undefined;
  }
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf-8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const value = result.status === 0 ? result.stdout.trim() : "";
  return value === "" ? undefined : `${process.platform}:${value}`;
}
export * from './atomic-writes.js';
