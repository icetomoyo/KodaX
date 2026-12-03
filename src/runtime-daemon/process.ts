import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { resolveDaemonCliEntry } from "../runtime-build-identity.js";
import os from "node:os";
import path from "node:path";

import {
  ELECTRON_RUN_AS_NODE_ENV,
  emitKodaXDiagnostic,
  killChildProcessTree,
  isChildProcessExited,
  prepareInternalNodeLaunch,
  rememberChildProcessTree,
} from "@kodax-ai/agent";
import {
  parseExecPolicy,
  type ExecPolicyRuleInput,
} from "@kodax-ai/coding";

import type { RuntimeDaemonClientTransport } from "./client.js";
import {
  observeRuntimeDaemonHealth,
  observeRuntimeDaemonHealthV1,
  privateHostHoldsHomeMessage,
  readLivePrivateHostOwner,
  runtimeDaemonEndpointFromState,
  type RuntimeDaemonHealthCheckOptions,
} from "./lifecycle.js";
import {
  prepareRuntimeDaemonOwner,
  classifyRuntimeDaemonHealth,
  ensureRuntimeDaemonDirectories,
  readRuntimeDaemonLockOwner,
  runtimeOwnerProcessState,
  resolveRuntimeDaemonEndpointScope,
  resolveRuntimeDaemonPathsFromConfigHome,
  RUNTIME_HOST_SLOT,
  type RuntimeDaemonHealthObservation,
  type RuntimeDaemonPaths,
} from "./state.js";
import {
  createRuntimeDaemonSocketClientTransport,
  defaultRuntimeDaemonEndpoint,
  type RuntimeDaemonEndpoint,
} from "./transport.js";
import { spawnWindowsJobContainedProcess, WindowsJobStartupCleanupError } from "./windows-job-supervisor.js";
import { NATIVE_ARTIFACT_REMOVED_CODE } from '../windows-native-artifacts.js';
import { createClientStartupProgressReporter } from '../client-startup-progress.js';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import { DAEMON_STARTUP_PROGRESS_ENV, readDaemonStartupPhase } from './startup-progress.js';

export interface RuntimeDaemonProcessLeaseOptions {
  readonly onStartupProgress?: (progress: ClientStartupProgress) => void | Promise<void>;
  readonly homeDir?: string;
  readonly configHome?: string;
  readonly profile?: string;
  readonly endpoint?: RuntimeDaemonEndpoint;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly sessionsDir?: string;
  readonly permissionTimeoutMs?: number;
  readonly userInputTimeoutMs?: number;
  /** Passed only to a newly spawned daemon; ignored when attaching an existing owner. */
  readonly orphanExitMs?: number;
  readonly connectTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly startupSignal?: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly healthCheck?: RuntimeDaemonHealthCheckOptions;
  /** Trusted host policy installed only while creating a new daemon owner. */
  readonly ownerBootstrap?: RuntimeDaemonOwnerBootstrap;
}

export interface RuntimeDaemonOwnerBootstrap {
  readonly execPolicy?: {
    readonly adminRules?: readonly ExecPolicyRuleInput[];
    readonly trustedProjectRoots?: readonly string[];
  };
  readonly autoReview?: {
    readonly administratorPolicy?: string;
    readonly modelGuidance?: string;
  };
}

export interface RuntimeDaemonProcessLease {
  readonly transport: RuntimeDaemonClientTransport;
  readonly endpoint: RuntimeDaemonEndpoint;
  readonly paths: RuntimeDaemonPaths;
  readonly ownsHost: boolean;
  /** Result of the read-only health probe performed before this lease attached. */
  readonly probeInitialization?: unknown;
  close(): Promise<void>;
  shutdown(): Promise<void>;
}

/** A Host that runs and answered healthy, either found or started. */
export interface RuntimeDaemonEnsuredProcess {
  readonly paths: RuntimeDaemonPaths;
  readonly endpoint: RuntimeDaemonEndpoint;
  /** This call started the Host. */
  readonly ownsHost: boolean;
  readonly observation: RuntimeDaemonHealthObservation & {
    readonly state: NonNullable<RuntimeDaemonHealthObservation["state"]>;
  };
}

export interface RuntimeDaemonStartupExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface RuntimeDaemonStartupProcess {
  readonly pid: number | undefined;
  readonly startupProgressId?: string;
  /** Size of bootstrap.log when this attempt opened it; earlier attempts' lines lie before it. */
  readonly bootstrapLogStart?: number;
  readonly exit: Promise<RuntimeDaemonStartupExit>;
  hasExited?(): boolean;
  unref(): void;
  terminate(): Promise<void | 'retained'>;
}

export class RuntimeDaemonProcessCleanupIncompleteError extends Error {
  readonly code = "process_tree_cleanup_incomplete" as const;

  constructor(readonly pid: number | undefined) {
    super(
      `Runtime daemon child ${pid ?? "unknown"} process-tree cleanup could not be verified.`,
    );
    this.name = "RuntimeDaemonProcessCleanupIncompleteError";
  }
}

const CLEAN_EXIT_OWNER_PUBLICATION_GRACE_MS = 1_000;
export const RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES = 256 * 1024;
export const RUNTIME_DAEMON_OWNER_BOOTSTRAP_ENV =
  "KODAX_INTERNAL_DAEMON_OWNER_BOOTSTRAP";
const RUNTIME_DAEMON_OWNER_BOOTSTRAP_MAX_BYTES = 1024 * 1024;
const RUNTIME_DAEMON_OWNER_BOOTSTRAP_BASENAME =
  /^owner-bootstrap-[0-9a-f-]{36}\.json$/u;

export function createRuntimeDaemonOwnerBootstrapFile(
  paths: RuntimeDaemonPaths,
  input: RuntimeDaemonOwnerBootstrap,
): string {
  ensureRuntimeDaemonDirectories(paths);
  const bootstrap = parseRuntimeDaemonOwnerBootstrap(
    JSON.parse(JSON.stringify(input)) as unknown,
  );
  const file = path.join(
    paths.rootDir,
    `owner-bootstrap-${randomUUID()}.json`,
  );
  writeFileSync(file, JSON.stringify(bootstrap), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  return file;
}

export function consumeRuntimeDaemonOwnerBootstrap(input: {
  readonly configHome: string;
  readonly profile: string;
  readonly environment: NodeJS.ProcessEnv;
}): RuntimeDaemonOwnerBootstrap | undefined {
  const configured = input.environment[RUNTIME_DAEMON_OWNER_BOOTSTRAP_ENV];
  delete input.environment[RUNTIME_DAEMON_OWNER_BOOTSTRAP_ENV];
  if (configured === undefined) return undefined;

  const paths = resolveRuntimeDaemonPathsFromConfigHome(
    path.resolve(input.configHome),
    input.profile,
  );
  const file = path.resolve(configured);
  const relative = path.relative(path.resolve(paths.rootDir), file);
  if (
    path.dirname(relative) !== "."
    || !RUNTIME_DAEMON_OWNER_BOOTSTRAP_BASENAME.test(path.basename(relative))
  ) {
    throw new Error(
      "Runtime daemon owner bootstrap must be a one-shot file in the selected daemon root.",
    );
  }

  try {
    const metadata = statSync(file);
    if (!metadata.isFile() || metadata.size > RUNTIME_DAEMON_OWNER_BOOTSTRAP_MAX_BYTES) {
      throw new Error("Runtime daemon owner bootstrap is not a bounded regular file.");
    }
    return parseRuntimeDaemonOwnerBootstrap(
      JSON.parse(readFileSync(file, "utf8")) as unknown,
    );
  } finally {
    if (existsSync(file)) unlinkSync(file);
  }
}

export function runtimeDaemonBootstrapLogPath(
  paths: RuntimeDaemonPaths,
): string {
  return path.join(paths.rootDir, "bootstrap.log");
}

export function openRuntimeDaemonBootstrapLog(
  paths: RuntimeDaemonPaths,
  maxBytes = RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
): number {
  ensureRuntimeDaemonDirectories(paths);
  const file = runtimeDaemonBootstrapLogPath(paths);
  const boundedMaxBytes = Math.max(1, maxBytes);
  const previous = `${file}.1`;
  capFileToTail(previous, boundedMaxBytes);
  if (existsSync(file) && statSync(file).size >= boundedMaxBytes) {
    capFileToTail(file, boundedMaxBytes);
    if (existsSync(previous)) unlinkSync(previous);
    renameSync(file, previous);
  }
  return openSync(file, "a", 0o600);
}

export function capRuntimeDaemonBootstrapLog(
  paths: RuntimeDaemonPaths,
  maxBytes = RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
): void {
  capFileToTail(runtimeDaemonBootstrapLogPath(paths), Math.max(1, maxBytes));
}

/**
 * The detached child inherits a file descriptor only for bootstrap. Once the
 * daemon is healthy, replace inherited raw writes with a bounded writer.
 * Governed runtime events continue in daemon.log while incidental process
 * output remains useful without allowing bootstrap.log to grow forever.
 */
export function detachRuntimeDaemonBootstrapOutput(
  paths: RuntimeDaemonPaths,
  maxBytes = RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
): void {
  const boundedWrite = ((
    chunk: unknown,
    encodingOrCallback?: unknown,
    callback?: unknown,
  ): boolean => {
    const completion =
      typeof callback === "function"
        ? (callback as () => void)
        : typeof encodingOrCallback === "function"
          ? (encodingOrCallback as () => void)
          : undefined;
    try {
      const encoding =
        typeof encodingOrCallback === "string"
          ? (encodingOrCallback as BufferEncoding)
          : undefined;
      const content = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : Buffer.from(String(chunk), encoding);
      appendFileSync(runtimeDaemonBootstrapLogPath(paths), content, {
        mode: 0o600,
      });
      capRuntimeDaemonBootstrapLog(paths, maxBytes);
    } catch {
      // Diagnostic output is best-effort and cannot define daemon health.
    }
    if (completion) queueMicrotask(completion);
    return true;
  }) as typeof process.stdout.write;
  try {
    Object.defineProperty(process.stdout, "write", {
      configurable: true,
      writable: true,
      value: boundedWrite,
    });
    Object.defineProperty(process.stderr, "write", {
      configurable: true,
      writable: true,
      value: boundedWrite,
    });
  } catch {
    // Startup has already succeeded. A stream that cannot be detached must
    // not make the otherwise healthy daemon unavailable.
  }
  try {
    capRuntimeDaemonBootstrapLog(paths, maxBytes);
  } catch {
    // Diagnostics retention is best-effort and never part of daemon health.
  }
}

function capFileToTail(file: string, maxBytes: number): void {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  if (size <= maxBytes) return;
  const descriptor = openSync(file, "r+");
  try {
    const retained = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < retained.length) {
      const count = readSync(
        descriptor,
        retained,
        offset,
        retained.length - offset,
        size - maxBytes + offset,
      );
      if (count === 0) break;
      offset += count;
    }
    ftruncateSync(descriptor, 0);
    if (offset > 0) writeSync(descriptor, retained, 0, offset, 0);
  } finally {
    closeSync(descriptor);
  }
}

export type RuntimeDaemonStartupFailureReason =
  | "cancelled"
  | "child_exit"
  | "identity_mismatch"
  // A Host serving only the program that made it holds the home. Retrying
  // waits for nothing: that program must close, or this client use another home.
  | "home_private"
  | "timeout"
  | "unhealthy"
  // Security software removed a native image KodaX just wrote. Retrying
  // rewrites it and gets it removed again, so the user must act first.
  | typeof NATIVE_ARTIFACT_REMOVED_CODE;

export class RuntimeDaemonStartupError extends Error {
  readonly code = 'daemon_startup_failed' as const;
  readonly retryable: boolean;

  constructor(
    message: string,
    readonly reason: RuntimeDaemonStartupFailureReason,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RuntimeDaemonStartupError";
    // Early exit is retryable only after waitForHealthyDaemonStartup verifies
    // cleanup. Unknown cleanup retains the exact child in the gate below.
    this.retryable = reason === 'timeout' || reason === 'unhealthy' || reason === 'child_exit';
  }
}

class RuntimeDaemonStartupCleanupError extends AggregateError {
  readonly code = 'daemon_startup_failed' as const;
  readonly reason = 'cleanup_incomplete' as const;
  readonly retryable = true;
  constructor(startupError: unknown, cleanupError: unknown) {
    super([startupError, cleanupError], 'Runtime daemon startup failed and its child process could not be reclaimed. Cleanup must finish before replacement startup; '
      + 'each retry tries it again, and restarting the application releases it.');
  }
}

// Keep exact owned handles, never a bare PID. Retrying this slot must settle
// those handles before health inspection or spawning a replacement candidate.
type StartupCleanupHandle = Pick<RuntimeDaemonStartupProcess, 'terminate'>;
const pendingStartupCleanup = new Map<string, Map<StartupCleanupHandle, unknown>>();
const cleanupAttempts = new Map<string, Promise<void>>();
const startupAdmissions = new Map<string, Promise<void>>();
function cleanupKey(paths: RuntimeDaemonPaths): string {
  const root = path.resolve(paths.rootDir);
  return process.platform === 'win32' ? root.toLowerCase() : root;
}
function settlePendingStartupCleanup(paths: RuntimeDaemonPaths): Promise<void> {
  const key = cleanupKey(paths);
  const existing = cleanupAttempts.get(key);
  if (existing) return existing;
  const attempt = (async () => {
    const pending = pendingStartupCleanup.get(key);
    if (!pending) return;
    for (const [child, startupError] of pending) {
      // 'retained' means the candidate committed ownership before abort. It is
      // not proof of exit: release this cleanup gate and inspect that owner's
      // health below, where a live/unverified owner still prevents replacement.
      try { await child.terminate(); }
      catch (error) { throw new RuntimeDaemonStartupCleanupError(startupError, error); }
      pending.delete(child);
    }
    pendingStartupCleanup.delete(key);
  })();
  cleanupAttempts.set(key, attempt);
  void attempt.finally(() => {
    if (cleanupAttempts.get(key) === attempt) cleanupAttempts.delete(key);
  }).catch(() => undefined);
  return attempt;
}

type RuntimeDaemonHealthObserver = (
  paths: RuntimeDaemonPaths,
  options?: RuntimeDaemonHealthCheckOptions,
) => Promise<RuntimeDaemonHealthObservation>;

/** A closed socket is not proof that the old Host has finished shutting down. */
export async function waitForRuntimeDaemonOwnerExit(
  owner: { readonly pid: number; readonly processStartIdentity?: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.processStartIdentity) {
    throw new Error('Cannot confirm Host exit without its exact process identity.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Host exit timeout must be a positive integer.');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) throw runtimeDaemonStartupCancelled();
    const state = runtimeOwnerProcessState(owner);
    if (state === 'gone') return;
    if (Date.now() >= deadline) {
      throw new Error(state === 'unknown'
        ? 'Cannot verify the original Host process identity; retry startup after it exits.'
        : 'The original Host is still running; retry startup after it exits.');
    }
    await raceRuntimeDaemonStartupStep(delay(Math.min(50, deadline - Date.now())), signal);
  }
}

/** Connects a v1 lease to the Host, starting one if none runs. Removed with v1. */
export function acquireRuntimeDaemonProcessLease(
  options: RuntimeDaemonProcessLeaseOptions,
): Promise<RuntimeDaemonProcessLease> {
  return admitRuntimeDaemonStartup(options, async (admitted) => {
    const deadline = Date.now() + (admitted.startupTimeoutMs ?? 60_000);
    const ensured = await ensureSerializedRuntimeDaemonProcess(admitted, observeRuntimeDaemonHealthV1);
    return connectProcessLease(
      ensured.paths, ensured.endpoint, ensured.ownsHost, admitted, deadline, ensured.observation.initialization,
    );
  });
}

/**
 * Finds the healthy Host of the slot, or starts one. Startups in this process
 * take turns per slot; `observe` is how each look at the slot is taken.
 */
export function ensureRuntimeDaemonProcess(
  options: RuntimeDaemonProcessLeaseOptions,
  observe: RuntimeDaemonHealthObserver = observeRuntimeDaemonHealth,
): Promise<RuntimeDaemonEnsuredProcess> {
  return admitRuntimeDaemonStartup(options, admitted => ensureSerializedRuntimeDaemonProcess(admitted, observe));
}

async function admitRuntimeDaemonStartup<T>(
  options: RuntimeDaemonProcessLeaseOptions,
  run: (admitted: RuntimeDaemonProcessLeaseOptions) => Promise<T>,
): Promise<T> {
  if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
  const configHome = path.resolve(options.configHome ?? path.join(options.homeDir ?? os.homedir(), '.kodax'));
  const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, options.profile ?? 'default');
  const key = cleanupKey(paths);
  const deadline = Date.now() + (options.startupTimeoutMs ?? 60_000);
  const previous = startupAdmissions.get(key);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  let cancelWaiting: (() => void) | undefined;
  const stopWaiting = () => {
    clearTimeout(timer);
    if (cancelWaiting) options.startupSignal?.removeEventListener('abort', cancelWaiting);
  };
  const waiting = new Promise<never>((_, reject) => {
    if (!previous) return;
    cancelWaiting = () => reject(runtimeDaemonStartupCancelled());
    options.startupSignal?.addEventListener('abort', cancelWaiting, { once: true });
    timer = setTimeout(() => {
      expired = true;
      reject(runtimeDaemonStartupTimeout(paths));
    }, Math.max(0, deadline - Date.now()));
  });
  const attempt = (previous ?? Promise.resolve()).then(() => {
    // This timer bounds queue admission only. Once admitted, the existing
    // startup path must finish verified cleanup before reporting its timeout.
    stopWaiting();
    if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
    if (previous && (expired || Date.now() >= deadline)) throw runtimeDaemonStartupTimeout(paths);
    return run({ ...options, startupTimeoutMs: Math.max(0, deadline - Date.now()) });
  });
  // A cancelled caller may stop waiting, but it cannot release the slot ahead
  // of an earlier admission or that admission's verified cleanup.
  const settled = attempt.then(() => undefined, () => undefined);
  startupAdmissions.set(key, settled);
  void settled.then(() => {
    if (startupAdmissions.get(key) === settled) startupAdmissions.delete(key);
  });
  return Promise.race([attempt, waiting]).finally(stopWaiting);
}

async function ensureSerializedRuntimeDaemonProcess(
  options: RuntimeDaemonProcessLeaseOptions,
  observe: RuntimeDaemonHealthObserver,
): Promise<RuntimeDaemonEnsuredProcess> {
  const startupDeadline = Date.now() + (options.startupTimeoutMs ?? 60_000);
  if (
    options.orphanExitMs !== undefined
    && (!Number.isSafeInteger(options.orphanExitMs) || options.orphanExitMs <= 0)
  ) {
    throw new Error("orphanExitMs must be a positive safe integer.");
  }
  const profile = options.profile ?? "default";
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const configHome = path.resolve(
    options.configHome ?? path.join(homeDir, ".kodax"),
  );
  const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, profile);
  await settlePendingStartupCleanup(paths);
  const expectedEndpoint = defaultRuntimeDaemonEndpoint(
    paths.profile,
    resolveRuntimeDaemonEndpointScope(homeDir, configHome),
  );
  if (options.endpoint && options.endpoint.path !== expectedEndpoint.path) {
    throw new Error(
      "SDK daemon auto-start only supports the profile default endpoint; use attach-only mode for custom endpoints.",
    );
  }

  if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
  prepareRuntimeDaemonOwner(paths, options.sessionsDir ?? path.join(configHome, 'sessions'));
  const reportProgress = createClientStartupProgressReporter(options.onStartupProgress);
  reportProgress({ stage: 'checking' });
  let initial = await raceRuntimeDaemonStartupStep(
    observe(paths, options.healthCheck), options.startupSignal,
  );
  let initialHealth = classifyRuntimeDaemonHealth(initial);
  // One failed probe is a weak basis for a permanent refusal: on a busy host a
  // live owner can miss the 1-second handshake window. Bounded re-observation
  // lets attach and stale outcomes emerge; a genuinely hung competitor still
  // ends in the same refusal.
  if (initialHealth === "unhealthy") {
    const recheckDeadline = Date.now()
      + Math.min(10_000, Math.max(0, startupDeadline - Date.now()));
    while (initialHealth === "unhealthy" && Date.now() < recheckDeadline
      && !options.startupSignal?.aborted) {
      await raceRuntimeDaemonStartupStep(
        delay(Math.max(0, Math.min(250, recheckDeadline - Date.now()))), options.startupSignal,
      );
      initial = await raceRuntimeDaemonStartupStep(
        observe(paths, options.healthCheck), options.startupSignal,
      );
      initialHealth = classifyRuntimeDaemonHealth(initial);
    }
  }
  if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
  if (initial.pidAlive && (initial.state?.status === 'stopping' || initial.state?.status === 'draining')) {
    const owner = initial.observedLockOwner;
    if (initialHealth === 'mismatch' || owner?.runtimeId !== initial.state.runtimeId
      || owner.pid !== initial.state.pid || owner.kind !== 'daemon') {
      throw new RuntimeDaemonStartupError(
        'Cannot confirm the stopping Runtime daemon owner identity.', 'identity_mismatch',
      );
    }
    const exitBudget = startupDeadline - Date.now();
    if (exitBudget <= 0) throw runtimeDaemonStartupTimeout(paths);
    reportProgress({ stage: 'waiting', reason: 'host_stopping' });
    await waitForRuntimeDaemonOwnerExit(owner, exitBudget, options.startupSignal);
    const remainingMs = startupDeadline - Date.now();
    if (remainingMs <= 0) throw runtimeDaemonStartupTimeout(paths);
    return ensureSerializedRuntimeDaemonProcess({ ...options, startupTimeoutMs: remainingMs }, observe);
  }
  if (initialHealth === "healthy" && initial.state) {
    if (Date.now() >= startupDeadline) throw runtimeDaemonStartupTimeout(paths);
    if (options.ownerBootstrap !== undefined) {
      throw new Error(
        "Trusted daemon owner policy cannot be applied to an existing daemon. Stop that owner and retry the bootstrap.",
      );
    }
    const observation =
      initial.state.status === "ready"
        ? { ...initial, state: initial.state }
        : await waitForReadyRuntimeDaemonOwner(paths, options, initial, observe, startupDeadline);
    return { paths, endpoint: runtimeDaemonEndpointFromState(observation.state), ownsHost: false, observation };
  }
  if (initialHealth === "unhealthy" || initialHealth === "mismatch") {
    const ownerPid = initial.state?.pid;
    throw new RuntimeDaemonStartupError(
      `Runtime daemon is ${initialHealth}; refusing to start a competing owner.`
      + ` [state pid=${ownerPid} status=${initial.state?.status} endpoint=${initial.state?.endpoint}`
      + ` pidAlive=${initial.pidAlive} reachable=${initial.endpointReachable}`
      + ` identityMatches=${initial.identityMatches}]`,
      initialHealth === 'unhealthy' ? 'unhealthy' : 'identity_mismatch',
    );
  }

  throwIfPrivateHostHoldsHome(paths);
  if (Date.now() >= startupDeadline) throw runtimeDaemonStartupTimeout(paths);
  if (paths.profile !== RUNTIME_HOST_SLOT) {
    // A legacy slot is only attached to; a new Host always uses the canonical slot.
    throw Object.assign(new Error(`The Host in legacy slot "${paths.profile}" is gone; retry to start the canonical Host.`), {
      code: 'session_storage_owned' as const, retryable: true,
    });
  }
  const ownerBootstrapFile = options.ownerBootstrap === undefined
    ? undefined
    : createRuntimeDaemonOwnerBootstrapFile(paths, options.ownerBootstrap);
  try {
    reportProgress({ stage: 'starting' });
    if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
    const child = await spawnRuntimeDaemonServeProcess({
      homeDir,
      configHome,
      defaultProvider: options.defaultProvider,
      defaultModel: options.defaultModel,
      sessionsDir: options.sessionsDir,
      permissionTimeoutMs: options.permissionTimeoutMs,
      userInputTimeoutMs: options.userInputTimeoutMs,
      orphanExitMs: options.orphanExitMs,
      startupTimeoutMs: Math.max(1, startupDeadline - Date.now()),
      startupSignal: options.startupSignal,
      ownerBootstrapFile,
      startupProgressId: options.onStartupProgress === undefined ? undefined : randomUUID(),
    });
    const observation = await waitForHealthyDaemonStartup(paths, options, child, observe, startupDeadline);
    const ownsHost = observation.state.pid === child.pid;
    if (options.ownerBootstrap !== undefined && !ownsHost) {
      throw new Error(
        "Trusted daemon owner policy lost a concurrent startup race and was not applied. Retry after the current owner stops.",
      );
    }
    return { paths, endpoint: runtimeDaemonEndpointFromState(observation.state), ownsHost, observation };
  } finally {
    if (ownerBootstrapFile !== undefined && existsSync(ownerBootstrapFile)) {
      unlinkSync(ownerBootstrapFile);
    }
  }
}

async function connectProcessLease(
  paths: RuntimeDaemonPaths,
  endpoint: RuntimeDaemonEndpoint,
  ownsHost: boolean,
  options: RuntimeDaemonProcessLeaseOptions,
  deadline: number,
  probeInitialization?: unknown,
): Promise<RuntimeDaemonProcessLease> {
  if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw runtimeDaemonStartupTimeout(paths);
  createClientStartupProgressReporter(options.onStartupProgress)({ stage: 'connecting' });
  const transport = await createRuntimeDaemonSocketClientTransport(endpoint, {
    connectTimeoutMs: Math.min(options.connectTimeoutMs ?? 2_000, remainingMs),
    signal: options.startupSignal,
  });
  if (options.startupSignal?.aborted || Date.now() >= deadline) {
    await transport.close?.();
    if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
    throw runtimeDaemonStartupTimeout(paths);
  }
  let transportClosed = false;
  let closeAttempt: Promise<void> | undefined;
  let shutdownRequested = false;
  let shutdownAttempt: Promise<void> | undefined;
  const closeTransport = (): Promise<void> => {
    if (transportClosed) return Promise.resolve();
    if (closeAttempt) return closeAttempt;
    const attempt = (async () => {
      await transport.close?.();
      transportClosed = true;
    })();
    closeAttempt = attempt;
    void attempt.finally(() => {
      if (closeAttempt === attempt) closeAttempt = undefined;
    }).catch(() => undefined);
    return attempt;
  };
  return {
    transport,
    endpoint,
    paths,
    ownsHost,
    ...(probeInitialization === undefined ? {} : { probeInitialization }),
    close: closeTransport,
    shutdown() {
      if (shutdownAttempt) return shutdownAttempt;
      const attempt = (async () => {
        if (!shutdownRequested) {
          // Keep the transport open when the request fails so a later close()
          // call can retry the owned-host shutdown.
          await transport.request("runtime.shutdown");
          shutdownRequested = true;
        }
        await closeTransport();
      })();
      shutdownAttempt = attempt;
      void attempt.finally(() => {
        if (shutdownAttempt === attempt) shutdownAttempt = undefined;
      }).catch(() => undefined);
      return attempt;
    },
  };
}

export async function waitForHealthyDaemonStartup(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonProcessLeaseOptions,
  child: RuntimeDaemonStartupProcess,
  observe: RuntimeDaemonHealthObserver = observeRuntimeDaemonHealth,
  deadline = Date.now() + (options.startupTimeoutMs ?? 60_000),
): Promise<
  RuntimeDaemonHealthObservation & {
    readonly state: NonNullable<RuntimeDaemonHealthObservation["state"]>;
  }
> {
  const reportProgress = createClientStartupProgressReporter(options.onStartupProgress);
  try {
    reportProgress({ stage: 'waiting', reason: 'host_starting' });
    let observeProgress = options.onStartupProgress !== undefined && child.startupProgressId !== undefined;
    while (true) {
      if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
      if (Date.now() >= deadline) throw runtimeDaemonStartupTimeout(paths);
      const observation = await observeStartupHealth(
        paths,
        options,
        child,
        observe,
        deadline,
      );
      if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
      if (Date.now() >= deadline) throw runtimeDaemonStartupTimeout(paths);
      if (observeProgress && child.pid !== undefined && child.startupProgressId !== undefined) {
        try {
          const phase = readDaemonStartupPhase(runtimeDaemonBootstrapLogPath(paths), child.startupProgressId, child.pid);
          if (phase) reportProgress({ stage: 'initializing', phase });
        } catch (error: unknown) {
          observeProgress = false;
          emitKodaXDiagnostic({ source: 'client.startup-progress', level: 'warn',
            message: 'Host startup progress could not be read.', detail: error });
        }
      }
      const health = classifyRuntimeDaemonHealth(observation);
      if (health === "healthy" && observation.state?.status === "ready") {
        if (observation.state.pid === child.pid) child.unref();
        else await terminateCompetingStartupChild(child);
        return { ...observation, state: observation.state };
      }
      if (health === "mismatch") {
        throw new RuntimeDaemonStartupError(
          "Runtime daemon endpoint identity does not match its persisted owner state.",
          "identity_mismatch",
        );
      }
      // A private Host that took the home after the check above leaves the child waiting for nothing.
      throwIfPrivateHostHoldsHome(paths);
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw runtimeDaemonStartupTimeout(paths);
      await waitForStartupPoll(
        Math.min(Math.max(1, options.pollIntervalMs ?? 100), remainingMs),
        paths,
        child,
        options.startupSignal,
      );
    }
  } catch (error: unknown) {
    try {
      await child.terminate();
    } catch (terminationError: unknown) {
      const key = cleanupKey(paths);
      const pending = pendingStartupCleanup.get(key) ?? new Map<StartupCleanupHandle, unknown>();
      pending.set(child, error);
      pendingStartupCleanup.set(key, pending);
      throw new RuntimeDaemonStartupCleanupError(error, terminationError);
    }
    try {
      capRuntimeDaemonBootstrapLog(paths);
    } catch {
      // Preserve the startup failure as the actionable error.
    }
    throw error;
  }
}

export async function waitForReadyRuntimeDaemonOwner(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonProcessLeaseOptions,
  initial: RuntimeDaemonHealthObservation,
  observe: RuntimeDaemonHealthObserver = observeRuntimeDaemonHealth,
  deadline = Date.now() + (options.startupTimeoutMs ?? 60_000),
): Promise<
  RuntimeDaemonHealthObservation & {
    readonly state: NonNullable<RuntimeDaemonHealthObservation["state"]>;
  }
> {
  const expectedOwner = initial.state;
  if (expectedOwner === undefined) {
    throw new RuntimeDaemonStartupError(
      "Runtime daemon owner state disappeared before it reached ready.",
      "identity_mismatch",
    );
  }
  createClientStartupProgressReporter(options.onStartupProgress)({ stage: 'waiting', reason: 'host_starting' });
  let observation = initial;
  while (true) {
    if (options.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
    if (Date.now() >= deadline) throw runtimeDaemonStartupTimeout(paths);
    const health = classifyRuntimeDaemonHealth(observation);
    if (
      observation.state !== undefined &&
      (observation.state.runtimeId !== expectedOwner.runtimeId ||
        observation.state.pid !== expectedOwner.pid ||
        observation.state.profile !== expectedOwner.profile ||
        observation.state.endpoint !== expectedOwner.endpoint)
    ) {
      throw new RuntimeDaemonStartupError(
        "Runtime daemon owner identity changed before it reached ready.",
        "identity_mismatch",
      );
    }
    if (health === "healthy" && observation.state?.status === "ready") {
      return { ...observation, state: observation.state };
    }
    if (health === "mismatch") {
      throw new RuntimeDaemonStartupError(
        "Runtime daemon endpoint identity does not match its persisted owner state.",
        "identity_mismatch",
      );
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw runtimeDaemonStartupTimeout(paths);
    await raceRuntimeDaemonStartupStep(
      delay(Math.min(Math.max(1, options.pollIntervalMs ?? 100), remainingMs)),
      options.startupSignal,
    );
    observation = await raceRuntimeDaemonStartupStep(
      observe(paths, options.healthCheck),
      options.startupSignal,
    );
  }
}

async function observeStartupHealth(
  paths: RuntimeDaemonPaths,
  options: RuntimeDaemonProcessLeaseOptions,
  child: RuntimeDaemonStartupProcess,
  observe: RuntimeDaemonHealthObserver,
  startupDeadline: number,
): Promise<RuntimeDaemonHealthObservation> {
  // Keep only a fresh startup candidate admitted during OS identity inspection.
  // Ordinary health probes remain passive and cannot keep an orphan alive.
  const healthCheck = { ...options.healthCheck, connectionPurpose: 'startup' as const };
  const outcome = await raceRuntimeDaemonStartupStep(
    Promise.race([
      observe(paths, healthCheck).then((observation) => ({
        kind: "health" as const,
        observation,
      })),
      child.exit.then((exit) => ({ kind: "exit" as const, exit })),
    ]),
    options.startupSignal,
  );
  if (outcome.kind === "exit") {
    if (hasCompetingStartupOwner(paths, child)) {
      return observe(paths, options.healthCheck);
    }
    if (outcome.exit.code === 0 && outcome.exit.signal === null) {
      const graceMs = Math.min(
        CLEAN_EXIT_OWNER_PUBLICATION_GRACE_MS,
        Math.max(0, startupDeadline - Date.now()),
      );
      const deadline = Date.now() + graceMs;
      while (Date.now() <= deadline) {
        const observation = await raceRuntimeDaemonStartupStep(
          observe(paths, options.healthCheck),
          options.startupSignal,
        );
        if (
          classifyRuntimeDaemonHealth(observation) !== "missing" ||
          hasCompetingStartupOwner(paths, child)
        ) {
          return observation;
        }
        await raceRuntimeDaemonStartupStep(
          delay(
            Math.min(
              options.pollIntervalMs ?? 100,
              Math.max(1, deadline - Date.now()),
            ),
          ),
          options.startupSignal,
        );
      }
    }
    throw runtimeDaemonExitedEarly(paths, outcome.exit, child);
  }
  return outcome.observation;
}

async function waitForStartupPoll(
  pollIntervalMs: number,
  paths: RuntimeDaemonPaths,
  child: RuntimeDaemonStartupProcess,
  signal?: AbortSignal,
): Promise<void> {
  const outcome = await raceRuntimeDaemonStartupStep(
    Promise.race([delay(pollIntervalMs).then(() => undefined), child.exit]),
    signal,
  );
  if (outcome === undefined) return;
  if (outcome.code === 0 && outcome.signal === null) return;
  if (hasCompetingStartupOwner(paths, child)) {
    await raceRuntimeDaemonStartupStep(delay(pollIntervalMs), signal);
    return;
  }
  throw runtimeDaemonExitedEarly(paths, outcome, child);
}

function throwIfPrivateHostHoldsHome(paths: RuntimeDaemonPaths): void {
  const owner = readLivePrivateHostOwner(paths);
  if (owner !== undefined) {
    throw new RuntimeDaemonStartupError(privateHostHoldsHomeMessage(paths.configHome, owner), 'home_private');
  }
}

function hasCompetingStartupOwner(
  paths: RuntimeDaemonPaths,
  child: RuntimeDaemonStartupProcess,
): boolean {
  const owner = readRuntimeDaemonLockOwner(paths.lockFile);
  // A dead owner left in the lock (crash, reboot) is not a competitor: counting it
  // hid the child's real exit behind a full startup timeout.
  return owner !== undefined
    && owner.pid !== child.pid
    && runtimeOwnerProcessState(owner) !== 'gone';
}

function runtimeDaemonExitedEarly(
  paths: RuntimeDaemonPaths,
  exit: RuntimeDaemonStartupExit,
  child: RuntimeDaemonStartupProcess,
): RuntimeDaemonStartupError {
  const status =
    exit.signal !== null
      ? `signal ${exit.signal}`
      : `code ${exit.code ?? "unknown"}`;
  const cause = readBootstrapLogLastError(paths, child.bootstrapLogStart);
  return new RuntimeDaemonStartupError(
    `Runtime daemon child exited before becoming healthy (${status}).` +
      (cause ? ` Cause: ${cause}.` : "") +
      ` See daemon bootstrap log: ${runtimeDaemonBootstrapLogPath(paths)}`,
    childFailureReason(cause ?? ''),
  );
}

function childFailureReason(text: string): RuntimeDaemonStartupFailureReason {
  return text.includes(`[${NATIVE_ARTIFACT_REMOVED_CODE}]`) ? NATIVE_ARTIFACT_REMOVED_CODE : 'child_exit';
}

/**
 * The last `[Error]` line this startup attempt wrote (from `start` on) is the most
 * direct cause we have. A log that cannot be read is named as such instead, since
 * it only adds to a failure that is reported either way.
 */
function readBootstrapLogLastError(paths: RuntimeDaemonPaths, start = 0): string | undefined {
  const file = runtimeDaemonBootstrapLogPath(paths);
  try {
    const size = statSync(file).size;
    const from = Math.max(start, size - 4096);
    if (from >= size) return undefined;
    const buffer = Buffer.alloc(size - from);
    const descriptor = openSync(file, "r");
    try {
      readSync(descriptor, buffer, 0, buffer.length, from);
    } finally {
      closeSync(descriptor);
    }
    const line = buffer.toString("utf8").split(/\r?\n/).reverse()
      .find((candidate) => candidate.startsWith("[Error] "));
    return line?.slice("[Error] ".length, 300).replace(/\.$/, "");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `the bootstrap log could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
}

function runtimeDaemonStartupTimeout(
  paths: RuntimeDaemonPaths,
): RuntimeDaemonStartupError {
  const electronHint =
    process.versions.electron === undefined
      ? ""
      : " Packaged Electron auto-start requires the RunAsNode fuse to remain enabled.";
  return new RuntimeDaemonStartupError(
    `Timed out waiting for runtime daemon profile "${paths.profile}" to become ready.${electronHint} ` +
      `See daemon bootstrap log: ${runtimeDaemonBootstrapLogPath(paths)}`,
    "timeout",
  );
}

/** A new Host always serves the canonical slot; `host serve` has no `--profile` (FEATURE_305). */
export interface RuntimeDaemonServeProcessInput {
  readonly startupProgressId?: string;
  readonly homeDir: string;
  readonly configHome: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly sessionsDir?: string;
  readonly permissionTimeoutMs?: number;
  readonly userInputTimeoutMs?: number;
  readonly orphanExitMs?: number;
  readonly startupTimeoutMs?: number;
  readonly startupSignal?: AbortSignal;
  /** @internal One-shot owner-only policy file; never emitted on the command line. */
  readonly ownerBootstrapFile?: string;
}

export function buildRuntimeDaemonServeArgs(
  input: RuntimeDaemonServeProcessInput,
  entry: string | undefined,
  execArgv: readonly string[] = process.execArgv,
): string[] {
  const args = [
    ...(entry !== undefined
      ? daemonServeExecArgv(execArgv, entry.endsWith(".ts"))
      : []),
    ...(entry !== undefined ? [entry] : []),
    "host",
    "serve",
    "--home",
    input.homeDir,
    "--config-home",
    input.configHome,
  ];
  if (input.defaultProvider !== undefined)
    args.push("--provider", input.defaultProvider);
  if (input.defaultModel !== undefined)
    args.push("--model", input.defaultModel);
  if (input.sessionsDir !== undefined)
    args.push("--sessions-dir", input.sessionsDir);
  if (input.permissionTimeoutMs !== undefined) {
    args.push("--permission-timeout-ms", String(input.permissionTimeoutMs));
  }
  if (input.userInputTimeoutMs !== undefined) {
    args.push("--user-input-timeout-ms", String(input.userInputTimeoutMs));
  }
  if (input.orphanExitMs !== undefined) {
    args.push("--orphan-exit-ms", String(input.orphanExitMs));
  }
  return args;
}

export async function spawnRuntimeDaemonServeProcess(
  input: RuntimeDaemonServeProcessInput,
): Promise<RuntimeDaemonStartupProcess> {
  const entry = resolveDaemonCliEntry();
  assertRuntimeDaemonCliEntryAvailable(entry);
  const args = buildRuntimeDaemonServeArgs(input, entry);
  const launch = prepareInternalNodeLaunch({
    args,
    env: createRuntimeDaemonServeEnvironment({
      homeDir: input.homeDir,
      configHome: input.configHome,
      parentEnv: process.env,
      ownerBootstrapFile: input.ownerBootstrapFile,
      startupProgressId: input.startupProgressId,
    }),
    isElectron: process.versions.electron !== undefined,
  });
  const paths = resolveRuntimeDaemonPathsFromConfigHome(input.configHome);
  const bootstrapLog = openRuntimeDaemonBootstrapLog(paths);
  const bootstrapLogStart = fstatSync(bootstrapLog).size;
  let child: ChildProcess;
  let daemonPid: number | undefined;
  let terminateContainedProcess: (() => Promise<void | 'retained'>) | undefined;
  let releaseContainedProcess: (() => void) | undefined;
  try {
    if (process.platform === "win32") {
      const contained = await spawnWindowsJobContainedProcess({
        executable: process.execPath,
        args: launch.args,
        cwd: process.cwd(),
        env: launch.env,
        logFile: runtimeDaemonBootstrapLogPath(paths),
        startupTimeoutMs: input.startupTimeoutMs,
        startupSignal: input.startupSignal,
        startupHandoff: true,
      });
      child = contained.supervisor;
      daemonPid = contained.processPid;
      terminateContainedProcess = contained.terminate;
      releaseContainedProcess = contained.release;
    } else {
      child = spawn(process.execPath, launch.args, {
        detached: true,
        stdio: ["ignore", bootstrapLog, bootstrapLog],
        windowsHide: true,
        env: launch.env,
      });
    }
  } catch (error) {
    if (error instanceof WindowsJobStartupCleanupError) {
      const key = cleanupKey(paths);
      const pending = pendingStartupCleanup.get(key) ?? new Map<StartupCleanupHandle, unknown>();
      pending.set({ terminate: error.cleanup }, error.errors[0]);
      pendingStartupCleanup.set(key, pending);
      throw new RuntimeDaemonStartupCleanupError(error.errors[0], error.errors[1]);
    }
    if (input.startupSignal?.aborted) throw runtimeDaemonStartupCancelled();
    const message = error instanceof Error ? error.message : String(error);
    // The launcher may have removed its own report; the cause it logged survives.
    const cause = readBootstrapLogLastError(paths, bootstrapLogStart);
    throw new RuntimeDaemonStartupError(
      `Runtime daemon launch failed: ${message}` +
        (cause && !message.includes(cause) ? ` Cause: ${cause}.` : ''),
      childFailureReason(`${message} ${cause ?? ''}`),
      { cause: error },
    );
  } finally {
    closeSync(bootstrapLog);
  }
  const exit = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve({ code: child.exitCode, signal: child.signalCode })
    : new Promise<RuntimeDaemonStartupExit>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
  if (daemonPid === undefined) {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }
  // The Windows startup supervisor owns the Job and its cleanup handle. Its
  // termination path never consumes a PID-tree snapshot of the wrapper.
  if (terminateContainedProcess === undefined) rememberChildProcessTree(child);
  return {
    ...createRuntimeDaemonStartupProcess(child, exit, daemonPid, terminateContainedProcess, releaseContainedProcess),
    startupProgressId: input.startupProgressId,
    bootstrapLogStart,
  };
}

async function terminateCompetingStartupChild(
  child: RuntimeDaemonStartupProcess,
): Promise<void> {
  if (child.hasExited?.() === true) return;
  try {
    if (await child.terminate() === 'retained') {
      throw new RuntimeDaemonStartupError(
        'Startup candidate already published a service while observing a competing owner.',
        'identity_mismatch',
      );
    }
  } catch (error: unknown) {
    // A lock loser exits before host initialization. On Windows, that exit can
    // land between the liveness check and exact process-tree capture.
    if (
      !(error instanceof RuntimeDaemonProcessCleanupIncompleteError)
      || !(await didExitWithin(child.exit, 1_000))
    ) throw error;
  }
}

export function createRuntimeDaemonStartupProcess(
  child: ChildProcess,
  exit: Promise<RuntimeDaemonStartupExit>,
  processPid = child.pid,
  terminateContainedProcess?: () => Promise<void | 'retained'>,
  releaseContainedProcess?: () => void,
): RuntimeDaemonStartupProcess {
  return {
    pid: processPid,
    exit,
    hasExited() {
      return isChildProcessExited(child);
    },
    unref() {
      if (releaseContainedProcess !== undefined) releaseContainedProcess();
      else child.unref();
    },
    async terminate() {
      if (terminateContainedProcess !== undefined) {
        if (await terminateContainedProcess() === 'retained') {
          releaseContainedProcess?.();
          return 'retained';
        }
        if (!(await didExitWithin(exit, 1_000))) {
          throw new Error(
            `Runtime daemon Job supervisor ${child.pid ?? "unknown"} did not exit after termination.`,
          );
        }
        return;
      }
      const rootAlreadyExited = isChildProcessExited(child);
      const result = await killChildProcessTree(child);
      if (result.status === "unknown" && !rootAlreadyExited) {
        throw new RuntimeDaemonProcessCleanupIncompleteError(processPid);
      }
      if (!(await didExitWithin(exit, 1_000))) {
        throw new Error(
          `Runtime daemon child ${processPid ?? "unknown"} did not exit after termination.`,
        );
      }
    },
  };
}

async function didExitWithin(
  exit: Promise<RuntimeDaemonStartupExit>,
  timeoutMs: number,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function assertRuntimeDaemonCliEntryAvailable(
  entry: string | undefined,
): void {
  if (entry !== undefined && !existsSync(entry)) {
    throw new Error(
      `Runtime daemon CLI entry is unavailable at "${entry}". ` +
        "Keep the published KodaX dist files external to the embedder bundle.",
    );
  }
}

export function createRuntimeDaemonServeEnvironment(input: {
  readonly homeDir: string;
  readonly configHome?: string;
  readonly parentEnv: NodeJS.ProcessEnv;
  readonly startupProgressId?: string;
  readonly ownerBootstrapFile?: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...input.parentEnv,
    KODAX_DAEMON_SERVE: "1",
    KODAX_HOME: input.configHome ?? path.join(input.homeDir, ".kodax"),
  };
  delete env[ELECTRON_RUN_AS_NODE_ENV];
  delete env[RUNTIME_DAEMON_OWNER_BOOTSTRAP_ENV];
  delete env[DAEMON_STARTUP_PROGRESS_ENV];
  if (input.startupProgressId !== undefined) env[DAEMON_STARTUP_PROGRESS_ENV] = input.startupProgressId;
  if (input.ownerBootstrapFile !== undefined) {
    env[RUNTIME_DAEMON_OWNER_BOOTSTRAP_ENV] = input.ownerBootstrapFile;
  }
  return env;
}

function parseRuntimeDaemonOwnerBootstrap(
  value: unknown,
): RuntimeDaemonOwnerBootstrap {
  if (!isRecord(value)) {
    throw new Error("Runtime daemon owner bootstrap must be an object.");
  }
  assertOnlyFields(value, ["execPolicy", "autoReview"], "owner bootstrap");
  return {
    ...(value.execPolicy === undefined
      ? {}
      : { execPolicy: parseRuntimeDaemonExecPolicy(value.execPolicy) }),
    ...(value.autoReview === undefined
      ? {}
      : { autoReview: parseRuntimeDaemonAutoReview(value.autoReview) }),
  };
}

function parseRuntimeDaemonExecPolicy(
  value: unknown,
): NonNullable<RuntimeDaemonOwnerBootstrap["execPolicy"]> {
  if (!isRecord(value)) {
    throw new Error("Runtime daemon owner execPolicy must be an object.");
  }
  assertOnlyFields(
    value,
    ["adminRules", "trustedProjectRoots"],
    "owner execPolicy",
  );
  const roots = value.trustedProjectRoots;
  if (
    roots !== undefined
    && (!Array.isArray(roots) || !roots.every((root) => typeof root === "string"))
  ) {
    throw new Error("Runtime daemon owner trustedProjectRoots must be strings.");
  }
  return {
    ...(value.adminRules === undefined
      ? {}
      : { adminRules: parseRuntimeDaemonAdminRules(value.adminRules) }),
    ...(roots === undefined ? {} : { trustedProjectRoots: roots as string[] }),
  };
}

function parseRuntimeDaemonAdminRules(value: unknown): readonly ExecPolicyRuleInput[] {
  if (!Array.isArray(value)) {
    throw new Error("Runtime daemon owner adminRules must be an array.");
  }
  return value.map((candidate, index) => {
    if (!isRecord(candidate)) {
      throw new Error(`Runtime daemon owner adminRules[${index}] must be an object.`);
    }
    assertOnlyFields(
      candidate,
      [
        "prefix",
        "decision",
        "justification",
        "match",
        "notMatch",
        "hostExecutable",
        "network",
        "compound",
      ],
      `owner adminRules[${index}]`,
    );
    const parsed = parseExecPolicy(JSON.stringify({
      rules: [{
        prefix: candidate.prefix,
        decision: candidate.decision,
        justification: candidate.justification,
        match: candidate.match,
        notMatch: candidate.notMatch,
        hostExecutable: candidate.hostExecutable,
        network: candidate.network,
        compound: candidate.compound,
      }],
    }), "host:admin", "admin");
    if (!parsed.ok || parsed.rules[0] === undefined) {
      throw new Error(
        `Invalid Runtime daemon owner adminRules[${index}]: ${parsed.ok ? "missing rule" : parsed.error}`,
      );
    }
    const { source, sourcePath, ...input } = parsed.rules[0];
    void source;
    void sourcePath;
    return input;
  });
}

function parseRuntimeDaemonAutoReview(
  value: unknown,
): NonNullable<RuntimeDaemonOwnerBootstrap["autoReview"]> {
  if (!isRecord(value)) {
    throw new Error("Runtime daemon owner autoReview must be an object.");
  }
  assertOnlyFields(
    value,
    ["administratorPolicy", "modelGuidance"],
    "owner autoReview",
  );
  if (
    value.administratorPolicy !== undefined
    && typeof value.administratorPolicy !== "string"
  ) {
    throw new Error("Runtime daemon owner administratorPolicy must be a string.");
  }
  if (value.modelGuidance !== undefined && typeof value.modelGuidance !== "string") {
    throw new Error("Runtime daemon owner modelGuidance must be a string.");
  }
  return {
    ...(typeof value.administratorPolicy === "string"
      ? { administratorPolicy: value.administratorPolicy }
      : {}),
    ...(typeof value.modelGuidance === "string"
      ? { modelGuidance: value.modelGuidance }
      : {}),
  };
}

function assertOnlyFields(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  label: string,
): void {
  const known = new Set(allowed);
  const unknownField = Object.keys(value).find((field) => !known.has(field));
  if (unknownField !== undefined) {
    throw new Error(`Runtime daemon ${label}.${unknownField} is not supported.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function daemonServeExecArgv(
  execArgv: readonly string[],
  needsTsx: boolean,
): string[] {
  const keep: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index] ?? "";
    const normalized = arg.toLowerCase();
    if (normalized === "--require" || normalized === "-r") {
      const value = execArgv[index + 1];
      if (value !== undefined) {
        if (isKodaXProductionEnvPreload(value)) keep.push(arg, value);
        index += 1;
      }
    } else if (normalized.startsWith("--require=")) {
      const value = arg.slice("--require=".length);
      if (isKodaXProductionEnvPreload(value)) keep.push(arg);
    } else if (
      normalized.startsWith("--max-old-space-size") ||
      normalized === "--enable-source-maps"
    ) {
      keep.push(arg);
    }
  }
  if (needsTsx) keep.push("--import", "tsx");
  return keep;
}

function isKodaXProductionEnvPreload(value: string): boolean {
  return path.resolve(value) === path.resolve("scripts", "production-env.cjs");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function raceRuntimeDaemonStartupStep<T>(
  step: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return step;
  if (signal.aborted) throw runtimeDaemonStartupCancelled();
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<never>((_, reject) => {
        cancel = () => reject(runtimeDaemonStartupCancelled());
        signal.addEventListener("abort", cancel, { once: true });
      }),
    ]);
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

function runtimeDaemonStartupCancelled(): RuntimeDaemonStartupError {
  return new RuntimeDaemonStartupError(
    "Runtime daemon startup cancelled.",
    "cancelled",
  );
}
