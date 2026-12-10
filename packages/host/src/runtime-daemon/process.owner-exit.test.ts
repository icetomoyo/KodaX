import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import { connectHostRpc, type HostRpcClient, type HostRpcDial } from '../host-protocol/client.js';
import { HOST_PROTOCOL, HostProtocolError } from '../host-protocol/codec.js';
import {
  ensureRuntimeDaemonProcess, waitForRuntimeDaemonOwnerExit, type RuntimeDaemonEnsuredProcess,
} from './process.js';
import { observeRuntimeDaemonHealth } from './lifecycle.js';
import {
  acquireRuntimeSessionStorageOwner, findRuntimeSessionStorageHost,
  readRuntimeDaemonLockOwner, readRuntimeDaemonState, readRuntimeDaemonToken,
  readRuntimeOwnerProcessStartIdentity, resolveRuntimeDaemonEndpointScope,
  resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock, writeRuntimeDaemonState,
  tryAcquireRuntimeSessionStorageStartup,
} from './state.js';
import { defaultRuntimeDaemonEndpoint, dialRuntimeDaemonHostRpc } from './transport.js';

describe('Host launcher waits for the original process', () => {
  it.skipIf(process.platform !== 'linux')('recovers shared storage and confirms exit while the original PID is an unreaped zombie', async () => {
    // This parent deliberately waits for stdin before waitpid. Node never owns
    // the terminated child, so libuv cannot reap it before the assertions.
    const parent = spawn('python3', ['-c', [
      'import os, sys',
      'pid = os.fork()',
      'if pid == 0: os._exit(0)',
      'print(pid, flush=True)',
      'sys.stdin.readline()',
      'os.waitpid(pid, 0)',
    ].join('\n')], { stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(parent, 'exit');
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-zombie-owner-'));
    try {
      const [output] = await once(parent.stdout, 'data') as [Buffer];
      const pid = Number(output.toString().trim());
      expect(pid).toBeGreaterThan(0);
      const stat = (): string => readFileSync(`/proc/${pid}/stat`, 'utf8');
      await expect.poll(() => {
        const value = stat();
        return value.slice(value.lastIndexOf(') ') + 2).split(' ')[0];
      }).toBe('Z');
      expect(() => process.kill(pid, 0)).not.toThrow();
      const processStartIdentity = readRuntimeOwnerProcessStartIdentity(pid);
      expect(processStartIdentity).toBeDefined();
      const owner = { runtimeId: 'unreaped-host', pid, processStartIdentity,
        createdAt: new Date().toISOString(), kind: 'daemon' as const };
      const paths = resolveRuntimeDaemonPaths(homeDir);
      expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
      writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid, profile: paths.profile,
        startedAt: owner.createdAt, endpoint: '/tmp/terminated-host.sock', version: 'test', status: 'ready' });
      const sessionsDir = path.join(paths.configHome, 'sessions');
      const ownerFile = path.join(sessionsDir, '.product-host', 'owner.lock');
      mkdirSync(path.dirname(ownerFile), { recursive: true });
      writeFileSync(ownerFile, JSON.stringify(owner));
      const startupFile = path.join(path.dirname(ownerFile), 'startup.lock');
      writeFileSync(startupFile, JSON.stringify({ ...owner, runtimeId: 'owner-transition-zombie', nonce: 'zombie' }));
      const releaseStartup = tryAcquireRuntimeSessionStorageStartup(sessionsDir);
      expect(releaseStartup).toBeTypeOf('function');
      releaseStartup?.();

      expect(findRuntimeSessionStorageHost(paths.configHome, sessionsDir)).toBeUndefined();
      expect(await observeRuntimeDaemonHealth(paths, { dial: () => unreachable }))
        .toMatchObject({ pidAlive: false, endpointReachable: false });
      await expect(waitForRuntimeDaemonOwnerExit(owner, 100)).resolves.toBeUndefined();
      const replacement = acquireRuntimeSessionStorageOwner(sessionsDir, 'replacement-host');
      expect(readRuntimeDaemonLockOwner(replacement.file)?.runtimeId).toBe('replacement-host');
      // Reclamation and exit verification did not depend on reaping.
      expect(stat()).toContain(') Z ');
    } finally {
      parent.stdin.end('\n');
      await exited;
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    { status: 'stopping', reachable: true },
    { status: 'stopping', reachable: false },
    { status: 'draining', reachable: false },
  ] as const)('waits for a $status owner (reachable=$reachable) to exit before acquiring a replacement', async ({ status, reachable }) => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-transition-'));
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const endpoint = defaultRuntimeDaemonEndpoint(paths.profile,
      resolveRuntimeDaemonEndpointScope(homeDir, paths.configHome));
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const exited = once(child, 'exit');
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let ensured: RuntimeDaemonEnsuredProcess | undefined;
    const progress: ClientStartupProgress[] = [];
    try {
      await once(child.stdout, 'data');
      const pid = child.pid;
      if (pid === undefined) throw new Error('Child did not start');
      const processStartIdentity = readRuntimeOwnerProcessStartIdentity(pid);
      if (processStartIdentity === undefined) throw new Error('Child process identity unavailable');
      const owner = { runtimeId: 'exiting-owner', pid, processStartIdentity,
        createdAt: new Date().toISOString(), kind: 'daemon' as const };
      expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
      writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid, profile: paths.profile,
        startedAt: owner.createdAt, endpoint: endpoint.path, version: '0.0.1', status });
      let observedOldOwner = false;
      ensured = await ensureRuntimeDaemonProcess({ homeDir, profile: paths.profile,
        startupTimeoutMs: 30_000,
        onStartupProgress: (event) => {
          progress.push(event);
          if (event.stage === 'waiting' && event.reason === 'host_stopping') {
            releaseTimer = setTimeout(() => child.stdin.end(), 50);
          }
        },
        healthCheck: {
          dial(target) {
            if (observedOldOwner) return dialRuntimeDaemonHostRpc(target);
            observedOldOwner = true;
            return reachable ? fakeHost({ id: owner.runtimeId, profile: paths.profile }) : unreachable;
          },
        },
      });
      expect(child.exitCode).toBe(0);
      expect(ensured.ownsHost).toBe(true);
      expect(progress.some(event => event.stage === 'initializing')).toBe(true);
      expect(progress.filter(event => event.stage !== 'initializing')).toEqual([
        { stage: 'checking' }, { stage: 'waiting', reason: 'host_stopping' }, { stage: 'checking' },
        { stage: 'starting' }, { stage: 'waiting', reason: 'host_starting' },
      ]);
      expect(readRuntimeDaemonState(paths)?.status).toBe('ready');
      const replacementId = readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId;
      expect(replacementId).not.toBe(owner.runtimeId);
      const client = await connectOwner(ensured);
      try {
        expect(client.handshake.host.id).toBe(replacementId);
      } finally {
        client.close();
      }
    } finally {
      if (releaseTimer) clearTimeout(releaseTimer);
      if (ensured) {
        const replacementOwner = readRuntimeDaemonLockOwner(paths.lockFile);
        const client = await connectOwner(ensured);
        try {
          await client.request('host.stop', { requestId: randomUUID() });
        } finally {
          client.close();
        }
        if (replacementOwner) await waitForRuntimeDaemonOwnerExit(replacementOwner, 30_000);
      }
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      rmSync(homeDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('waits for actual process exit and does not kill a live owner on timeout or cancellation', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const exited = once(child, 'exit');
    try {
      await once(child.stdout, 'data');
      const pid = child.pid;
      if (pid === undefined) throw new Error('Child did not start');
      const processStartIdentity = readRuntimeOwnerProcessStartIdentity(pid);
      if (processStartIdentity === undefined) throw new Error('Child process identity unavailable');
      const owner = { pid, processStartIdentity };
      await expect(waitForRuntimeDaemonOwnerExit(owner, 30)).rejects.toThrow('still running');
      expect(child.exitCode).toBeNull();
      expect(() => process.kill(pid, 0)).not.toThrow();

      const controller = new AbortController();
      // Exercise cancellation independently of the short deadline above:
      // the real Windows identity probe can itself take more than a second.
      const cancelled = waitForRuntimeDaemonOwnerExit(owner, 30_000, controller.signal);
      controller.abort();
      await expect(cancelled).rejects.toThrow('startup cancelled');
      expect(child.exitCode).toBeNull();
      expect(() => process.kill(pid, 0)).not.toThrow();

      const waiting = waitForRuntimeDaemonOwnerExit(owner, 5_000);
      child.stdin.end();
      await exited;
      await expect(waiting).resolves.toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });

  it('re-observes an unhealthy owner instead of refusing on one failed probe', async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-recheck-'));
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const endpoint = defaultRuntimeDaemonEndpoint(paths.profile,
      resolveRuntimeDaemonEndpointScope(homeDir, paths.configHome));
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let probes = 0;
    try {
      await once(child.stdout, 'data');
      const pid = child.pid;
      if (pid === undefined) throw new Error('Child did not start');
      const processStartIdentity = readRuntimeOwnerProcessStartIdentity(pid);
      if (processStartIdentity === undefined) throw new Error('Child process identity unavailable');
      const owner = { runtimeId: 'slow-owner', pid, processStartIdentity,
        createdAt: new Date().toISOString(), kind: 'daemon' as const };
      expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
      writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid, profile: paths.profile,
        startedAt: owner.createdAt, endpoint: endpoint.path, version: '0.0.1', status: 'ready' });
      // The first probe misses the handshake window (a busy host can do this);
      // re-observing finds the owner and attaches instead of refusing forever.
      const ensured = await ensureRuntimeDaemonProcess({ homeDir, profile: paths.profile,
        startupTimeoutMs: 30_000,
        healthCheck: {
          dial() {
            probes += 1;
            return probes === 1 ? unreachable : fakeHost({ id: owner.runtimeId, profile: paths.profile });
          },
        },
      });
      expect(ensured).toMatchObject({ ownsHost: false, observation: { host: { id: owner.runtimeId } } });
      expect(probes).toBeGreaterThanOrEqual(2);
      expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      rmSync(homeDir, { recursive: true, force: true });
      try { await once(child, 'exit'); } catch { /* already gone */ }
    }
  }, 60_000);

  it('still refuses a persistently unreachable owner after the recheck budget', async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-hung-'));
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    try {
      await once(child.stdout, 'data');
      const pid = child.pid;
      if (pid === undefined) throw new Error('Child did not start');
      const processStartIdentity = readRuntimeOwnerProcessStartIdentity(pid);
      if (processStartIdentity === undefined) throw new Error('Child process identity unavailable');
      const owner = { runtimeId: 'hung-owner', pid, processStartIdentity,
        createdAt: new Date().toISOString(), kind: 'daemon' as const };
      expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
      writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid, profile: paths.profile,
        startedAt: owner.createdAt, endpoint: '\\\\.\\pipe\\kodax-owner-hung-missing', version: '0.0.1', status: 'ready' });
      await expect(ensureRuntimeDaemonProcess({ homeDir, profile: paths.profile,
        startupTimeoutMs: 30_000,
        healthCheck: { dial: () => unreachable },
      })).rejects.toThrow(/unhealthy; refusing to start a competing owner/);
      expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await once(child, 'exit');
      rmSync(homeDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('reports cancellation while re-observing an unreachable live owner', async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-recheck-cancel-'));
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const controller = new AbortController();
    const owner = { runtimeId: 'live-owner', pid: process.pid, createdAt: new Date().toISOString() };
    expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
    writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid: owner.pid, profile: paths.profile,
      startedAt: owner.createdAt, endpoint: '/missing-owner.sock', version: 'test', status: 'ready' });
    const probe = vi.fn((): HostRpcDial => unreachable);
    try {
      const opening = ensureRuntimeDaemonProcess({ homeDir, profile: paths.profile,
        startupSignal: controller.signal,
        healthCheck: { isPidAlive: () => true, dial: probe },
      });
      const cancelled = expect(opening).rejects.toMatchObject({ reason: 'cancelled' });
      await expect.poll(() => probe.mock.calls.length).toBeGreaterThan(0);
      await new Promise<void>(resolve => setImmediate(resolve));
      controller.abort();
      await cancelled;
      expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
    } finally {
      controller.abort();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each([0, 1])('cancels an in-flight probe after %i failed probes and closes it without replacing the owner', async failedProbes => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'kodax-owner-probe-cancel-'));
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const controller = new AbortController();
    const owner = { runtimeId: 'live-owner', pid: process.pid, createdAt: new Date().toISOString() };
    expect(tryAcquireRuntimeDaemonLock(paths, owner)).toBeDefined();
    writeRuntimeDaemonState(paths, { runtimeId: owner.runtimeId, pid: owner.pid, profile: paths.profile,
      startedAt: owner.createdAt, endpoint: '/missing-owner.sock', version: 'test', status: 'ready' });
    let releaseProbe!: () => void;
    let reachedProbe!: () => void;
    const entered = new Promise<void>(resolve => { reachedProbe = resolve; });
    const lateProbe = new Promise<void>(resolve => { releaseProbe = resolve; });
    const closeProbe = vi.fn();
    const answering = fakeHost({ id: owner.runtimeId, profile: paths.profile });
    let probes = 0;
    let settled = false;
    let cancellation: unknown;
    const opening = ensureRuntimeDaemonProcess({ homeDir, profile: paths.profile,
      startupSignal: controller.signal, healthCheck: { isPidAlive: () => true, dial: () => {
        if (probes++ < failedProbes) return unreachable;
        return async (events) => {
          reachedProbe();
          await lateProbe;
          const link = await answering(events);
          return { send: frame => link.send(frame), close() { closeProbe(); link.close(); } };
        };
      } },
    });
    const outcome = opening.then(() => { settled = true; },
      (error: unknown) => { settled = true; cancellation = error; });
    try {
      await entered;
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(true);
      expect(cancellation).toMatchObject({ reason: 'cancelled' });
      expect(readRuntimeDaemonLockOwner(paths.lockFile)?.runtimeId).toBe(owner.runtimeId);
    } finally {
      controller.abort();
      releaseProbe();
      await outcome;
      // The probe that answered after cancellation is still closed.
      await expect.poll(() => closeProbe.mock.calls.length).toBe(1);
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

/** A v2 client of the Host the launcher ensured, as the owner on this machine. */
async function connectOwner(ensured: RuntimeDaemonEnsuredProcess): Promise<HostRpcClient> {
  const token = readRuntimeDaemonToken(ensured.paths);
  if (token === undefined) throw new Error('The Host published no token.');
  return connectHostRpc(dialRuntimeDaemonHostRpc(ensured.endpoint), {
    client: { name: 'owner-exit-test', version: '1.0.0', instanceId: `owner-exit-${randomUUID()}` },
    auth: { scheme: 'ipc', token },
  });
}

/** A Host that answers the probe handshake and `host.get` as the given owner. */
function fakeHost(host: { readonly id: string; readonly profile: string }): HostRpcDial {
  return async (events) => {
    const reply = (frame: unknown): void => { queueMicrotask(() => events.frame(JSON.stringify(frame))); };
    return {
      send(frame) {
        const { id, method } = JSON.parse(frame) as { readonly id: number; readonly method: string };
        if (method === 'initialize') {
          reply({ jsonrpc: '2.0', id, result: {
            protocol: HOST_PROTOCOL, revision: 2, role: 'owner', subject: 'owner',
            host: { id: host.id, version: '9.9.9' }, methods: ['host.get'], features: [], locks: [],
            limits: { maxFrameBytes: 1 << 20 },
          } });
        } else if (method === 'host.get') {
          reply({ jsonrpc: '2.0', id, result: {
            host: { ...host, version: '9.9.9', mode: 'daemon', startedAt: 0, build: { origin: '/kodax', fingerprint: 'f' } },
            counts: { sessions: 0, runs: 0, activeRuns: 0, queuedRuns: 0, workflows: 0 },
          } });
        }
      },
      close() { events.end(); },
    };
  };
}

/**
 * A live owner whose endpoint does not answer in time. A silent Host ends the
 * probe without asking it again over v1.
 */
const unreachable: HostRpcDial = async () => {
  throw new HostProtocolError('timeout', 'The Host did not answer.');
};
