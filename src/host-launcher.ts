/**
 * Starts the Host of a home and connects to it over v2 (FEATURE_314 T13).
 *
 * The launcher finds the Host that owns the home's Sessions, starts one when
 * none runs, and decides by build identity and protocol what to do with the
 * one it found: use it, stop it for this build, or refuse with a reason. A
 * Host from before v2 is only ever stopped for a newer one, over the v1
 * adapter at the end of this file, which goes with v1 (T15).
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import { KODAX_DIR, KODAX_VERSION } from '@kodax-ai/repl/headless';

import { createClientStartupProgressReporter } from './client-startup-progress.js';
import { connectHostRpc, type HostRpcClient, type HostRpcClientOptions } from './host-protocol/client.js';
import { HostProtocolError } from './host-protocol/codec.js';
import { createRequestId } from './host-protocol/host-client.js';
import { LOCAL_RUNTIME_BUILD, readRuntimeBuildIdentity } from './runtime-build-identity.js';
import {
  ensureRuntimeDaemonProcess,
  waitForRuntimeDaemonOwnerExit,
  type RuntimeDaemonEnsuredProcess,
} from './runtime-daemon/process.js';
import {
  findRuntimeSessionStorageHost,
  prepareRuntimeDaemonOwner,
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonToken,
  resolveRuntimeDaemonPathsFromConfigHome,
  RUNTIME_HOST_SLOT,
  tryAcquireRuntimeSessionStorageStartup,
  type RuntimeDaemonLockOwner,
  type RuntimeDaemonProbedHost,
} from './runtime-daemon/state.js';
import { createRuntimeDaemonSocketClientTransport, dialRuntimeDaemonHostRpc } from './runtime-daemon/transport.js';
import { compareSemanticVersions } from './semantic-version.js';

export interface LaunchLocalHostOptions {
  /** Who connects once the Host runs. */
  readonly client: HostRpcClientOptions['client'];
  /** Base directory containing .kodax, matching CLI --home. */
  readonly homeDir?: string;
  /** Used only by a Host this call starts. */
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  /** How long a question to the person waits on a Host this call starts; 0 waits indefinitely. */
  readonly userInputTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /** A Host this call starts stops about 30 seconds after its last client leaves. */
  readonly exitWhenIdle?: boolean;
  /** The client asks the Host to keep running after it leaves. */
  readonly persistent?: boolean;
  readonly onStartupProgress?: (progress: ClientStartupProgress) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface LaunchedLocalHost {
  readonly rpc: HostRpcClient;
  /** The slot of the Host, which a Host from an older layout may keep under another name. */
  readonly profile: string;
}

/** This installation, as the launcher compares a Host against it. */
export interface LocalHostBuild {
  readonly version: string;
  readonly build: { readonly origin: string; readonly fingerprint: string };
  /** This process still runs the build that is installed. */
  readonly launcherCurrent: boolean;
}

export type HostChoice =
  | { readonly kind: 'use' }
  | { readonly kind: 'replace' }
  | { readonly kind: 'refuse'; readonly reason: 'client_too_old' | 'host_too_old' };

export type ReplacementStep =
  | { readonly kind: 'stop' }
  | { readonly kind: 'use' }
  | { readonly kind: 'retry'; readonly progress: ClientStartupProgress }
  | { readonly kind: 'refuse'; readonly reason: 'host_busy' };

const IDLE_EXIT_MS = 30_000;
/** Replacing the Host more often than this means something keeps starting an older one. */
const MAX_REPLACEMENTS = 2;

/**
 * What to do with the Host found. Only this installation's older builds are
 * replaced, and only by a process that runs the installed build. A Host from
 * before v2 cannot be spoken to, so it is replaced or refused.
 */
export function chooseHost(found: RuntimeDaemonProbedHost, local: LocalHostBuild): HostChoice {
  const speaksV2 = found.protocol === 'v2';
  if (speaksV2 && found.build?.fingerprint === local.build.fingerprint) return { kind: 'use' };
  const order = versionOrder(found.version, local.version);
  const sameInstallation = found.build !== undefined && found.build.origin === local.build.origin;
  if (sameInstallation && local.launcherCurrent && (order === -1 || order === 0)) return { kind: 'replace' };
  if (speaksV2) return { kind: 'use' };
  return {
    kind: 'refuse',
    reason: sameInstallation && (order === 1 || !local.launcherCurrent) ? 'client_too_old' : 'host_too_old',
  };
}

/** The development version 0.0.0 has no order against a release, so it counts as equal. */
function versionOrder(host: string, local: string): -1 | 0 | 1 | undefined {
  if (host === '0.0.0' || local === '0.0.0') return 0;
  return compareSemanticVersions(host, local);
}

/**
 * Whether an older Host may be stopped now. Only an idle Host whose owner is
 * confirmed is stopped. A busy Host that speaks v2 is used as it is; a busy
 * Host from before v2 cannot be, so one that only has other clients is waited for.
 */
export function chooseReplacement(input: {
  readonly protocol: 'v1' | 'v2';
  readonly canStop: boolean;
  readonly blockers: readonly string[];
  readonly ownerConfirmed: boolean;
}): ReplacementStep {
  if (input.canStop) return input.ownerConfirmed ? { kind: 'stop' } : { kind: 'retry', progress: { stage: 'checking' } };
  if (input.protocol === 'v2') return { kind: 'use' };
  if (input.blockers.length === 1 && input.blockers[0] === 'connected_clients') {
    return { kind: 'retry', progress: { stage: 'waiting', reason: 'connected_clients' } };
  }
  return { kind: 'refuse', reason: 'host_busy' };
}

/** Starts the Host of the home when none runs, replaces an idle older one, and connects the client to it. */
export async function launchLocalHost(options: LaunchLocalHostOptions): Promise<LaunchedLocalHost> {
  const launch: Launch = {
    options,
    deadline: Date.now() + (options.startupTimeoutMs ?? 60_000),
    ...hostLocation(options.homeDir),
    progress: createClientStartupProgressReporter(options.onStartupProgress),
  };
  try {
    const release = await acquireStartupGate(launch);
    try {
      return await launchAdmitted(launch);
    } finally {
      release();
    }
  } catch (error: unknown) {
    throw launchFailure(error, options.signal);
  }
}

interface Launch {
  readonly options: LaunchLocalHostOptions;
  readonly deadline: number;
  readonly homeDir: string;
  readonly configHome: string;
  readonly sessionsDir: string;
  readonly progress: (progress: ClientStartupProgress) => void;
}

type SharedHost = ReturnType<typeof findRuntimeSessionStorageHost>;

function hostLocation(homeDir: string | undefined): Pick<Launch, 'homeDir' | 'configHome' | 'sessionsDir'> {
  const home = path.resolve(homeDir ?? os.homedir());
  const configHome = homeDir === undefined ? path.resolve(KODAX_DIR) : path.join(home, '.kodax');
  return { homeDir: home, configHome, sessionsDir: path.join(configHome, 'sessions') };
}

/** One launcher of this home at a time decides about its Host; the others wait their turn. */
async function acquireStartupGate(launch: Launch): Promise<() => void> {
  for (;;) {
    assertActive(launch);
    const release = tryAcquireRuntimeSessionStorageStartup(launch.sessionsDir);
    if (release !== undefined) return release;
    launch.progress({ stage: 'waiting', reason: 'host_starting' });
    await pause(Math.min(50, launch.deadline - Date.now()), launch.options.signal);
  }
}

async function launchAdmitted(launch: Launch): Promise<LaunchedLocalHost> {
  let persistent = launch.options.persistent === true;
  let replacements = 0;
  let contention = 0;
  for (;;) {
    assertActive(launch);
    const shared = await waitForSessionStorageHost(launch);
    const ensured = await ensureHost(launch, shared, persistent);
    if (ensured === undefined) continue;
    const found = ensured.observation.host;
    if (found === undefined) throw new HostProtocolError('unavailable', 'The Host did not say what it is.', { reason: 'host_unhealthy' });
    const choice = chooseHost(found, localBuild());
    if (choice.kind === 'refuse') throw refusal(choice.reason, found);
    if (choice.kind === 'replace') {
      const step = await replaceHost(launch, ensured, shared, found);
      if (step.kind === 'stop') {
        if (++replacements > MAX_REPLACEMENTS) throw notConverging();
        // A Host kept running on purpose stays kept running after its replacement.
        if (found.retention === 'explicit') persistent = true;
        continue;
      }
      if (step.kind === 'retry') {
        launch.progress(step.progress);
        await pause(contentionBackoff(contention++, launch), launch.options.signal);
        continue;
      }
      if (step.kind === 'refuse') throw refusal(step.reason, found);
    }
    if (found.build?.fingerprint !== LOCAL_RUNTIME_BUILD.fingerprint) reportCompatibleHost(found);
    const rpc = await connectClient(launch, ensured, persistent);
    if (await sameHostStillServes(launch, rpc, found, shared)) {
      launch.progress({ stage: 'ready' });
      return { rpc, profile: ensured.paths.profile };
    }
    rpc.close();
  }
}

/** The owner of the home's Sessions, waiting while one is publishing itself. */
async function waitForSessionStorageHost(launch: Launch): Promise<SharedHost> {
  for (;;) {
    assertActive(launch);
    try {
      return findRuntimeSessionStorageHost(launch.configHome, launch.sessionsDir);
    } catch (error: unknown) {
      if (!isRetryableStorageOwner(error) || Date.now() >= launch.deadline) throw error;
      launch.progress({ stage: 'waiting', reason: 'host_starting' });
      await pause(Math.min(250, launch.deadline - Date.now()), launch.options.signal);
    }
  }
}

/**
 * The healthy Host of the slot that owns the Sessions, started when none
 * runs. `undefined` when another Host took the Sessions meanwhile, so the
 * caller looks again.
 */
async function ensureHost(
  launch: Launch,
  shared: SharedHost,
  persistent: boolean,
): Promise<RuntimeDaemonEnsuredProcess | undefined> {
  const profile = shared?.profile ?? RUNTIME_HOST_SLOT;
  if (shared !== undefined && profile !== RUNTIME_HOST_SLOT) {
    prepareRuntimeDaemonOwner(resolveRuntimeDaemonPathsFromConfigHome(launch.configHome, RUNTIME_HOST_SLOT), launch.sessionsDir, shared);
  }
  try {
    return await ensureRuntimeDaemonProcess({
      homeDir: launch.homeDir,
      configHome: launch.configHome,
      profile,
      sessionsDir: launch.sessionsDir,
      defaultProvider: launch.options.defaultProvider,
      defaultModel: launch.options.defaultModel,
      userInputTimeoutMs: launch.options.userInputTimeoutMs,
      orphanExitMs: launch.options.exitWhenIdle === true && !persistent ? IDLE_EXIT_MS : undefined,
      startupTimeoutMs: Math.max(1, launch.deadline - Date.now()),
      startupSignal: launch.options.signal,
      // A Host writes startup progress records only for a caller that observes them.
      onStartupProgress: launch.options.onStartupProgress === undefined ? undefined : launch.progress,
    });
  } catch (error: unknown) {
    // A legacy slot whose Host left, or a peer that won the Sessions first, is looked at again.
    if (launch.options.signal?.aborted || Date.now() >= launch.deadline) throw error;
    if (isRetryableStorageOwner(error)) return undefined;
    const winner = await waitForSessionStorageHost(launch);
    if (winner !== undefined && winner.owner.runtimeId !== shared?.owner.runtimeId) return undefined;
    throw error;
  }
}

function localBuild(): LocalHostBuild {
  return {
    version: KODAX_VERSION,
    build: LOCAL_RUNTIME_BUILD,
    launcherCurrent: readRuntimeBuildIdentity().fingerprint === LOCAL_RUNTIME_BUILD.fingerprint,
  };
}

/** Connects the client to the Host the launcher settled on. */
async function connectClient(launch: Launch, ensured: RuntimeDaemonEnsuredProcess, persistent: boolean): Promise<HostRpcClient> {
  const token = readRuntimeDaemonToken(ensured.paths);
  if (token === undefined) {
    throw new HostProtocolError('unavailable', 'The Host of this home published no local credential.', {
      reason: 'connect_failed', retryable: false,
    });
  }
  launch.progress({ stage: 'connecting' });
  return connectHostRpc(dialRuntimeDaemonHostRpc(ensured.endpoint), {
    client: launch.options.client,
    auth: { scheme: 'ipc', token },
    ...(persistent ? { lifecycle: 'persistent' as const } : {}),
    handshakeTimeoutMs: remaining(launch),
    ...(launch.options.onError !== undefined ? { onError: launch.options.onError } : {}),
  });
}

/** The client reached the Host the launcher decided about, and that Host still owns the Sessions. */
async function sameHostStillServes(
  launch: Launch,
  rpc: HostRpcClient,
  found: RuntimeDaemonProbedHost,
  shared: SharedHost,
): Promise<boolean> {
  if (rpc.handshake.host.id !== found.id) return false;
  if (shared === undefined) return true;
  try {
    return (await waitForSessionStorageHost(launch))?.owner.runtimeId === found.id;
  } catch (error: unknown) {
    rpc.close();
    throw error;
  }
}

/** Stops an older Host once it is idle and its owner is confirmed, then waits for its process to exit. */
async function replaceHost(
  launch: Launch,
  ensured: RuntimeDaemonEnsuredProcess,
  shared: SharedHost,
  found: RuntimeDaemonProbedHost,
): Promise<ReplacementStep> {
  const lockOwner = readRuntimeDaemonLockOwner(ensured.paths.lockFile);
  // Without the lock owner there is no process to confirm or to wait for.
  if (lockOwner === undefined) return { kind: 'retry', progress: { stage: 'checking' } };
  // An update installed during the check makes this process the outdated one; it then must not stop the Host.
  const mayStop = (owner: ReportedOwner): boolean => localBuild().launcherCurrent && ownerConfirmed(lockOwner, shared, found.id, owner);
  const step = found.protocol === 'v2'
    ? await stopV2Host(launch, ensured, found, mayStop)
    : await stopV1Host(launch, ensured, found, mayStop);
  if (step.kind !== 'stop') return step;
  launch.progress({ stage: 'waiting', reason: 'host_stopping' });
  await waitForRuntimeDaemonOwnerExit(lockOwner, remaining(launch), launch.options.signal);
  return step;
}

/** The owner the Host reports, both as a number of milliseconds and as the ISO time an older Host uses. */
interface ReportedOwner {
  readonly runtimeId?: string;
  readonly pid: number;
  readonly createdAt: number | string;
  readonly kind?: string;
  readonly processStartIdentity?: string;
}

/** The Host to be stopped is the process holding the slot's lock, and the Sessions' owner. */
function ownerConfirmed(
  lock: RuntimeDaemonLockOwner,
  shared: SharedHost,
  hostId: string,
  owner: ReportedOwner,
): boolean {
  if (lock.runtimeId !== hostId || lock.kind !== 'daemon') return false;
  if (owner.runtimeId !== undefined && owner.runtimeId !== hostId) return false;
  if (owner.kind !== undefined && owner.kind !== 'daemon') return false;
  const createdAt = typeof owner.createdAt === 'number' ? Date.parse(lock.createdAt) : lock.createdAt;
  if (lock.pid !== owner.pid || createdAt !== owner.createdAt) return false;
  if (!owner.processStartIdentity || lock.processStartIdentity !== owner.processStartIdentity) return false;
  return shared === undefined || (shared.owner.runtimeId === hostId && shared.owner.pid === owner.pid
    && shared.owner.processStartIdentity === owner.processStartIdentity);
}

/** Asks a v2 Host whether it can stop, as an owner connection of its own, and stops it. */
async function stopV2Host(
  launch: Launch,
  ensured: RuntimeDaemonEnsuredProcess,
  found: RuntimeDaemonProbedHost,
  confirm: (owner: ReportedOwner) => boolean,
): Promise<ReplacementStep> {
  const token = readRuntimeDaemonToken(ensured.paths);
  const rpc = await connectHostRpc(dialRuntimeDaemonHostRpc(ensured.endpoint), {
    client: { name: 'kodax-host-launcher', version: KODAX_VERSION, instanceId: `launcher_${randomUUID().replace(/-/g, '')}` },
    ...(token !== undefined ? { auth: { scheme: 'ipc' as const, token } } : {}),
    handshakeTimeoutMs: remaining(launch),
  });
  try {
    const preflight = await rpc.request('host.preflight') as unknown as {
      readonly canStop: boolean; readonly blockers: readonly string[]; readonly owner: ReportedOwner;
    };
    const step = chooseReplacement({ protocol: 'v2', ...preflight, ownerConfirmed: confirm(preflight.owner) });
    if (step.kind !== 'stop') return step;
    assertActive(launch);
    launch.progress({ stage: 'upgrading' });
    try {
      await rpc.request('host.stop', { requestId: createRequestId() });
    } catch (error: unknown) {
      // Work arrived between the check and the stop; look again.
      if (error instanceof HostProtocolError && error.kodaxCode === 'conflict') return { kind: 'retry', progress: { stage: 'checking' } };
      throw error;
    }
    return step;
  } finally {
    rpc.close();
  }
}

function launchFailure(error: unknown, signal: AbortSignal | undefined): HostProtocolError {
  if (error instanceof HostProtocolError) return error;
  if (signal?.aborted) return new HostProtocolError('cancelled', 'Host startup was cancelled.', { cause: error });
  const message = error instanceof Error ? error.message : 'The local Host could not be started or reached.';
  const { reason, retryable } = failureReason(error);
  return new HostProtocolError('unavailable', message, { reason, retryable, cause: error });
}

/** Failures of reaching a Host that a later attempt can get past: one that is starting, stopping or being replaced. */
const TRANSIENT_CODES = new Set(['protocol_closed', 'transport_error', 'ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'ETIMEDOUT']);

function failureReason(error: unknown): { readonly reason: string; readonly retryable: boolean } {
  const fields = isRecord(error) ? error : {};
  if (fields.code === 'daemon_startup_failed') {
    switch (fields.reason) {
      case 'timeout': return { reason: 'startup_timeout', retryable: true };
      case 'unhealthy': return { reason: 'host_unhealthy', retryable: true };
      case 'identity_mismatch': return { reason: 'host_unhealthy', retryable: false };
      case 'home_private': return { reason: 'home_private', retryable: false };
      case 'cancelled': return { reason: 'cancelled', retryable: false };
      default: return { reason: 'startup_failed', retryable: fields.retryable === true };
    }
  }
  if (fields.code === 'session_storage_owned') return { reason: 'startup_timeout', retryable: true };
  const transient = fields.retryable === true || (typeof fields.code === 'string' && TRANSIENT_CODES.has(fields.code));
  return { reason: 'connect_failed', retryable: transient };
}

function refusal(reason: 'client_too_old' | 'host_too_old' | 'host_busy', found: RuntimeDaemonProbedHost): HostProtocolError {
  const messages = {
    client_too_old: 'The Host of this home runs a KodaX build this process cannot replace or use. Restart this process so it loads the installed KodaX.',
    host_too_old: `The Host of this home runs KodaX ${found.version || 'of an unknown version'} from another installation, which speaks only the older protocol. `
      + 'Stop it with `kodax daemon stop` from that installation, or update that installation.',
    host_busy: 'The older Host of this home is busy, and this client cannot use it. Finish or stop its work, then retry.',
  } as const;
  return new HostProtocolError('unavailable', messages[reason], { reason, retryable: reason === 'host_busy' });
}

function notConverging(): HostProtocolError {
  return new HostProtocolError('unavailable', 'Host startup did not converge on the installed build. Retry after the installation finishes updating.', {
    reason: 'startup_failed', retryable: true,
  });
}

function reportCompatibleHost(found: RuntimeDaemonProbedHost): void {
  emitKodaXDiagnostic({
    source: 'runtime.daemon.compatible-host', level: 'warn',
    message: 'Using a Host from a different KodaX version or build without replacing it.',
    detail: { hostVersion: found.version, localVersion: KODAX_VERSION, hostBuild: found.build, localBuild: LOCAL_RUNTIME_BUILD },
  });
}

/** A fixed short retry could keep breaking a peer's slower read, so the wait grows and is jittered. */
function contentionBackoff(attempt: number, launch: Launch): number {
  const window = Math.min(950, 100 * 2 ** Math.min(attempt, 4));
  return Math.min(50 + Math.floor(Math.random() * window), Math.max(0, launch.deadline - Date.now()));
}

function isRetryableStorageOwner(error: unknown): boolean {
  return isRecord(error) && error.code === 'session_storage_owned' && error.retryable === true;
}

function assertActive(launch: Launch): void {
  launch.options.signal?.throwIfAborted();
  if (Date.now() >= launch.deadline) {
    throw new HostProtocolError('unavailable', 'The Host of this home did not become ready in time.', {
      reason: 'startup_timeout', retryable: true,
    });
  }
}

function remaining(launch: Launch): number {
  return Math.max(1, launch.deadline - Date.now());
}

function pause(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, Math.max(0, milliseconds));
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Stops a Host from before v2 the way a v1 launcher did: a client connection
 * of its own, the management check, then a shutdown. Removed with v1.
 */
async function stopV1Host(
  launch: Launch,
  ensured: RuntimeDaemonEnsuredProcess,
  found: RuntimeDaemonProbedHost,
  confirm: (owner: ReportedOwner) => boolean,
): Promise<ReplacementStep> {
  const transport = await createRuntimeDaemonSocketClientTransport(ensured.endpoint, {
    connectTimeoutMs: Math.min(2_000, remaining(launch)), signal: launch.options.signal,
  });
  try {
    const token = readRuntimeDaemonToken(ensured.paths);
    await transport.request('initialize', {
      profile: ensured.paths.profile, connectionPurpose: 'client', autoStart: true,
      ...(token !== undefined ? { token } : {}),
      clientInfo: { name: 'kodax-host-launcher', instanceId: `sdk_launcher_${randomUUID().replace(/-/g, '')}`, clientType: 'automation' },
      capabilities: {}, endpoint: ensured.endpoint.path,
    });
    const management = await transport.request('daemon.management.get') as {
      readonly runtimeId?: string;
      readonly owner: ReportedOwner;
      readonly preflight: { readonly canStop: boolean; readonly blockers: readonly string[] };
    };
    const confirmed = management.runtimeId === found.id && confirm(management.owner);
    const step = chooseReplacement({ protocol: 'v1', ...management.preflight, ownerConfirmed: confirmed });
    if (step.kind !== 'stop') return step;
    assertActive(launch);
    launch.progress({ stage: 'upgrading' });
    try {
      await transport.request('runtime.shutdown');
    } catch (error: unknown) {
      if (isRecord(error) && error.code === 'conflict') return { kind: 'retry', progress: { stage: 'checking' } };
      throw error;
    }
    return step;
  } finally {
    await transport.close?.();
  }
}
