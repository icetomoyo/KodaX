import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { waitForRuntimeDaemonOwnerExit } from './process.js';
import { waitForRuntimeDaemonShutdown } from './shutdown-verifier.js';
import { verifyExitReceipt } from './client-lifecycle.js';
import { observeRuntimeDaemonHealth, resolveRuntimeDaemonOwnership } from './lifecycle.js';
import { acquireRuntimeSessionStorageOwner, findRuntimeSessionStorageHost,
  readRuntimeDaemonLockOwner, resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock,
  writeRuntimeDaemonState, writeRuntimeDaemonShutdownOutcome,
  type RuntimeDaemonLockOwner, type RuntimeDaemonPaths } from './state.js';

const proc = vi.hoisted(() => new Map<string, string | Error>());
vi.mock('node:fs', async original => {
  const module = await original<typeof import('node:fs')>();
  return { ...module, readFileSync: (...args: Parameters<typeof module.readFileSync>) => {
    const value = typeof args[0] === 'string' ? proc.get(args[0]) : undefined;
    if (value instanceof Error) throw value;
    return value ?? module.readFileSync(...args);
  }, readlinkSync: (...args: Parameters<typeof module.readlinkSync>) => {
    const value = typeof args[0] === 'string' ? proc.get(args[0]) : undefined;
    if (value instanceof Error) throw value;
    return value ?? module.readlinkSync(...args);
  } };
});

let child: ChildProcess;
let exited: Promise<unknown>;
let homeDir: string;
let paths: RuntimeDaemonPaths;
let owner: RuntimeDaemonLockOwner;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(async () => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-identity-'));
  paths = resolveRuntimeDaemonPaths(homeDir);
  child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  exited = once(child, 'exit');
  await once(child.stdout!, 'data');
  owner = { runtimeId: 'sdk-host', pid: child.pid!, createdAt: new Date().toISOString(),
    kind: 'daemon', processStartIdentity: 'linux:42' };
  // Exercise Linux ownership policy on every test platform; the child really is alive.
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  proc.set(`/proc/${owner.pid}/stat`, `${owner.pid} (SDK Host) S ${'0 '.repeat(18)}42 0`);
  proc.set(`/proc/${owner.pid}/cmdline`, 'node\0vitest-worker\0');
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', platform);
  proc.clear();
  if (child?.exitCode === null && child.signalCode === null) child.kill();
  if (exited) await exited;
  if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true });
});

function publishOwner(record = owner): void {
  expect(tryAcquireRuntimeDaemonLock(paths, record)).toBeDefined();
  writeRuntimeDaemonState(paths, { runtimeId: record.runtimeId, profile: paths.profile,
    pid: record.pid, startedAt: record.createdAt, endpoint: '/tmp/sdk-host.sock', version: 'test', status: 'ready' });
}

const unreachable = { dial: () => async () => { throw new Error('Endpoint unavailable'); } };

function publishSharedOwner(): { sessionsDir: string; ownerFile: string } {
  publishOwner();
  const sessionsDir = path.join(paths.configHome, 'sessions');
  const ownerFile = path.join(sessionsDir, '.product-host', 'owner.lock');
  fs.mkdirSync(path.dirname(ownerFile), { recursive: true });
  fs.writeFileSync(ownerFile, JSON.stringify(owner));
  return { sessionsDir, ownerFile };
}

it.each(['Z', 'X', 'x'])('uses the same terminated-process semantics for %s owners across discovery, health, exit and reclamation', async state => {
  const { sessionsDir } = publishSharedOwner();
  proc.set(`/proc/${owner.pid}/stat`, `${owner.pid} (SDK ) Host) ${state} ${'0 '.repeat(18)}42 0`);
  expect(findRuntimeSessionStorageHost(paths.configHome, sessionsDir)).toBeUndefined();
  expect(await observeRuntimeDaemonHealth(paths, unreachable)).toMatchObject({ pidAlive: false });
  await expect(waitForRuntimeDaemonOwnerExit(owner, 100)).resolves.toBeUndefined();
  expect(acquireRuntimeSessionStorageOwner(sessionsDir, 'replacement').owner.runtimeId).toBe('replacement');
});

it.each(['EACCES', 'ENOENT', 'malformed', 'EPERM', 'EINVAL'])('preserves shared and daemon ownership when evidence is %s', async evidence => {
  const { sessionsDir, ownerFile } = publishSharedOwner();
  if (evidence === 'EPERM' || evidence === 'EINVAL') {
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === owner.pid && signal === 0) throw Object.assign(new Error('Cannot probe owner'), { code: evidence });
      return kill(pid, signal);
    });
  } else {
    proc.set(`/proc/${owner.pid}/stat`, evidence === 'malformed' ? 'not a process stat'
      : Object.assign(new Error('Cannot read proc evidence'), { code: evidence }));
  }
  expect(findRuntimeSessionStorageHost(paths.configHome, sessionsDir)?.owner).toEqual(owner);
  expect(await observeRuntimeDaemonHealth(paths, unreachable)).toMatchObject({ pidAlive: true });
  await expect(waitForRuntimeDaemonOwnerExit(owner, 10)).rejects.toThrow(/Cannot verify/);
  expect(() => acquireRuntimeSessionStorageOwner(sessionsDir, 'replacement')).toThrow(expect.objectContaining({ code: 'session_storage_owned' }));
  expect(readRuntimeDaemonLockOwner(ownerFile)).toEqual(owner);
  expect(readRuntimeDaemonLockOwner(paths.lockFile)).toEqual(owner);
});

it('recognizes PID reuse in shared storage without killing the replacement process', async () => {
  const { sessionsDir } = publishSharedOwner();
  proc.set(`/proc/${owner.pid}/stat`, `${owner.pid} (different process) S ${'0 '.repeat(18)}43 0`);
  expect(findRuntimeSessionStorageHost(paths.configHome, sessionsDir)).toBeUndefined();
  expect(await observeRuntimeDaemonHealth(paths, unreachable)).toMatchObject({ pidAlive: false });
  await expect(waitForRuntimeDaemonOwnerExit(owner, 100)).resolves.toBeUndefined();
  expect(acquireRuntimeSessionStorageOwner(sessionsDir, 'replacement').owner.runtimeId).toBe('replacement');
  expect(() => process.kill(owner.pid, 0)).not.toThrow();
});

it('never reclaims or kills a live shared owner on timeout', async () => {
  const { sessionsDir, ownerFile } = publishSharedOwner();
  expect(findRuntimeSessionStorageHost(paths.configHome, sessionsDir)?.owner).toEqual(owner);
  await expect(waitForRuntimeDaemonOwnerExit(owner, 10)).rejects.toThrow('still running');
  expect(() => acquireRuntimeSessionStorageOwner(sessionsDir, 'replacement')).toThrow(expect.objectContaining({ code: 'session_storage_owned' }));
  expect(readRuntimeDaemonLockOwner(ownerFile)).toEqual(owner);
  expect(() => process.kill(owner.pid, 0)).not.toThrow();
});

it('keeps shutdown unverified when a denied PID probe cannot establish exit despite other identity evidence', async () => {
  publishOwner();
  writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: owner.runtimeId,
    pid: owner.pid, status: 'succeeded', completedAt: new Date().toISOString() });
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === owner.pid && signal === 0) throw Object.assign(new Error('Cannot probe owner'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  await expect(waitForRuntimeDaemonShutdown({ configHome: paths.configHome,
    owner: { ...owner, processStartIdentity: 'linux:41' }, timeoutMs: 10,
  })).resolves.toMatchObject({ status: 'unverified', reason: 'daemon_active' });
});

it('preserves a pending client exit when owner liveness is unknown despite other identity evidence', async () => {
  publishOwner();
  proc.set(`/proc/${owner.pid}/stat`, `${owner.pid} (unconfirmed process) S ${'0 '.repeat(18)}43 0`);
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === owner.pid && signal === 0) throw Object.assign(new Error('Cannot probe owner'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  const timestamp = new Date().toISOString();
  expect(await verifyExitReceipt(paths, { requestId: 'pending-exit', clientId: 'client',
    runtimeId: owner.runtimeId, accepted: true, requestedAt: timestamp, updatedAt: timestamp,
    cleanup: { state: 'pending', runIds: [], operationIds: [], actorTurns: [], withdrawnInputs: [], issues: [] },
    host: { requested: true, state: 'pending', owner },
  })).toMatchObject({ cleanup: { state: 'pending' }, host: { state: 'pending' } });
});

it.each([true, false])('observes a live SDK Host without daemon serve argv (start identity=%s)', async identified => {
  publishOwner(identified ? owner : { ...owner, processStartIdentity: undefined });
  const observation = await observeRuntimeDaemonHealth(paths, {
    dial: () => async (events) => ({
      send(frame) {
        const message = JSON.parse(frame) as { id?: string; method?: string };
        if (message.method === 'initialize') {
          queueMicrotask(() => events.frame(JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocol: 'kodax/2',
              revision: 2,
              role: 'owner',
              subject: 'owner',
              host: { id: owner.runtimeId, profile: paths.profile, version: 'test' },
              methods: [],
              features: [],
              locks: [],
              limits: { maxFrameBytes: 8_388_608, maxRequestBytes: 1_048_576, maxViewItems: 500, heartbeatSeconds: 30, resumeWindowSeconds: 60 },
            },
          })));
        }
      },
      close() { events.end(); },
    }),
  });
  expect(observation).toMatchObject({ pidAlive: true, endpointReachable: true, identityMatches: true });
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
});

it.each(['daemon', 'inline'] as const)('preserves a live %s owner with missing daemon state', async kind => {
  expect(tryAcquireRuntimeDaemonLock(paths, { ...owner, kind })).toBeDefined();
  const decision = await resolveRuntimeDaemonOwnership(paths,
    { runtimeId: 'replacement', pid: process.pid, createdAt: new Date().toISOString() }, unreachable);
  expect(decision.kind).toBe('wait');
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
});

it('reclaims an original owner whose PID now names a different process, even with daemon serve argv', async () => {
  publishOwner({ ...owner, processStartIdentity: 'linux:41' });
  proc.set(`/proc/${owner.pid}/cmdline`, 'node\0kodax\0daemon\0serve\0');
  const decision = await resolveRuntimeDaemonOwnership(paths,
    { runtimeId: 'replacement', pid: process.pid, createdAt: new Date().toISOString() }, unreachable);
  expect(decision.kind).toBe('claim');
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe('replacement');
  expect(() => process.kill(owner.pid, 0)).not.toThrow();
});

it('preserves a live owner when its start identity cannot be read', async () => {
  publishOwner();
  proc.set(`/proc/${owner.pid}/stat`, Object.assign(new Error('Identity unavailable'), { code: 'EACCES' }));
  const decision = await resolveRuntimeDaemonOwnership(paths,
    { runtimeId: 'replacement', pid: process.pid, createdAt: new Date().toISOString() }, unreachable);
  expect(decision).toMatchObject({ kind: 'unhealthy', health: 'unhealthy' });
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
});

it('does not use a different lock owner as process identity evidence for the state', async () => {
  publishOwner();
  fs.writeFileSync(paths.lockFile, JSON.stringify({ ...owner, runtimeId: 'different-owner', processStartIdentity: 'linux:41' }));
  const observation = await observeRuntimeDaemonHealth(paths, unreachable);
  expect(observation).toMatchObject({ pidAlive: true, endpointReachable: false });
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe('different-owner');
});

// A restarted container keeps the home volume but gets a new PID namespace.
const previousContainer = 'pid:[4026531836]';
const thisContainer = 'pid:[4026532999]';
const replacement = (): RuntimeDaemonLockOwner => ({ runtimeId: 'replacement', pid: process.pid, createdAt: new Date().toISOString() });

function denyOwnerProbe(): void {
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === owner.pid && signal === 0) throw Object.assign(new Error('Cannot probe owner'), { code: 'EPERM' });
    return kill(pid, signal);
  });
}

it.each([
  { descriptor: true, probe: 'alive' }, { descriptor: true, probe: 'EPERM' },
  { descriptor: false, probe: 'alive' }, { descriptor: false, probe: 'EPERM' },
])('starts over a Host lock left in another PID namespace (descriptor=$descriptor, PID $probe here)', async ({ descriptor, probe }) => {
  const previous = { ...owner, pidNamespace: previousContainer };
  if (descriptor) publishOwner(previous);
  else expect(tryAcquireRuntimeDaemonLock(paths, previous)).toBeDefined();
  proc.set('/proc/self/ns/pid', thisContainer);
  if (probe === 'EPERM') denyOwnerProbe();
  const decision = await resolveRuntimeDaemonOwnership(paths, replacement(), unreachable);
  expect(decision.kind).toBe('claim');
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe('replacement');
});

it.each([
  { evidence: 'no recorded namespace', recorded: undefined, current: thisContainer },
  { evidence: 'the same namespace', recorded: thisContainer, current: thisContainer },
  { evidence: 'an unreadable current namespace', recorded: previousContainer,
    current: Object.assign(new Error('Namespace unavailable'), { code: 'EACCES' }) },
])('preserves an unverified Host lock with $evidence', async ({ recorded, current }) => {
  publishOwner({ ...owner, ...(recorded === undefined ? {} : { pidNamespace: recorded }) });
  proc.set('/proc/self/ns/pid', current);
  denyOwnerProbe();
  const decision = await resolveRuntimeDaemonOwnership(paths, replacement(), unreachable);
  expect(decision).toMatchObject({ kind: 'unhealthy', health: 'unhealthy' });
  expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
});

it('verifies a shutdown whose owner lock was left in another PID namespace', async () => {
  publishOwner({ ...owner, pidNamespace: previousContainer });
  writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: owner.runtimeId,
    pid: owner.pid, status: 'succeeded', completedAt: new Date().toISOString() });
  proc.set('/proc/self/ns/pid', thisContainer);
  denyOwnerProbe();
  await expect(waitForRuntimeDaemonShutdown({ configHome: paths.configHome, owner, timeoutMs: 10,
  })).resolves.toMatchObject({ status: 'succeeded' });
});

it('does not report a lock left in another PID namespace as a running replacement', async () => {
  publishOwner({ ...owner, pidNamespace: previousContainer });
  const stopped = { runtimeId: 'stopped-host', pid: owner.pid, processStartIdentity: 'linux:41' };
  writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: stopped.runtimeId,
    pid: stopped.pid, status: 'succeeded', completedAt: new Date().toISOString() });
  proc.set('/proc/self/ns/pid', thisContainer);
  await expect(waitForRuntimeDaemonShutdown({ configHome: paths.configHome, owner: stopped, timeoutMs: 10,
  })).resolves.toMatchObject({ status: 'succeeded' });
});

it('recovers a client exit whose Host lock was left in another PID namespace', async () => {
  publishOwner({ ...owner, pidNamespace: previousContainer });
  writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: owner.runtimeId,
    pid: owner.pid, status: 'succeeded', completedAt: new Date().toISOString() });
  proc.set('/proc/self/ns/pid', thisContainer);
  denyOwnerProbe();
  const timestamp = new Date().toISOString();
  expect(await verifyExitReceipt(paths, { requestId: 'restart-exit', clientId: 'client',
    runtimeId: owner.runtimeId, accepted: true, requestedAt: timestamp, updatedAt: timestamp,
    cleanup: { state: 'pending', runIds: [], operationIds: [], actorTurns: [], withdrawnInputs: [], issues: [] },
    host: { requested: true, state: 'pending', owner },
  })).toMatchObject({ cleanup: { state: 'unknown' }, host: { state: 'succeeded' },
    recovery: { state: 'ready', reason: 'host_shutdown_verified' } });
});
