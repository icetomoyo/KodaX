/**
 * The v2 launcher's flow (FEATURE_314 T13): it starts, uses or replaces the
 * Host of a home, and each failure carries a reason. The process layer is
 * faked; the files of the home are real.
 */
import { once } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostRpcDial } from './host-protocol/client.js';
import { HOST_PROTOCOL, HostProtocolError, hostRpcFailure } from './host-protocol/codec.js';
import { HOST_METHODS } from './host-protocol/methods.js';
import type { RuntimeDaemonEnsuredProcess } from './runtime-daemon/process.js';
import {
  ensureRuntimeDaemonDirectories,
  resolveRuntimeDaemonPathsFromConfigHome,
  writeRuntimeDaemonToken,
  type RuntimeDaemonLockOwner,
  type RuntimeDaemonPaths,
  type RuntimeDaemonProbedHost,
} from './runtime-daemon/state.js';
import { connectRuntimeDaemonSocket, createRuntimeDaemonSocketServer, defaultRuntimeDaemonEndpoint } from './runtime-daemon/transport.js';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  waitForExit: vi.fn(),
  dial: vi.fn(),
  build: { origin: '/install/a', fingerprint: 'a-new' },
  installed: undefined as { readonly origin: string; readonly fingerprint: string } | undefined,
}));

vi.mock('./runtime-build-identity.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./runtime-build-identity.js')>(),
  LOCAL_RUNTIME_BUILD: mocks.build,
  readRuntimeBuildIdentity: () => mocks.installed ?? mocks.build,
}));
vi.mock('./runtime-daemon/process.js', () => ({
  ensureRuntimeDaemonProcess: mocks.ensure,
  waitForRuntimeDaemonOwnerExit: mocks.waitForExit,
}));
vi.mock('./runtime-daemon/transport.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./runtime-daemon/transport.js')>(),
  dialRuntimeDaemonHostRpc: mocks.dial,
}));

const { ensureLocalHostEndpoint, launchLocalHost } = await import('./host-launcher.js');

const CLIENT = { name: 'my-app', version: '1.0.0', instanceId: 'app-instance-1' };
const OLDER_BUILD = { origin: '/install/a', fingerprint: 'a-old' };
const roots: string[] = [];
let homeDir: string;
let paths: RuntimeDaemonPaths;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.installed = undefined;
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-host-launcher-'));
  roots.push(homeDir);
  paths = resolveRuntimeDaemonPathsFromConfigHome(path.join(homeDir, '.kodax'), 'default');
  ensureRuntimeDaemonDirectories(paths);
  writeRuntimeDaemonToken(paths, 'token-1');
  mocks.waitForExit.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ensureLocalHostEndpoint', () => {
  it('returns the already running Host and its IPC credential without opening a logical client', async () => {
    const host = fakeHost('host-running');
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-running')));
    mocks.dial.mockReturnValue(host.dial);
    await expect(ensureLocalHostEndpoint({ homeDir })).resolves.toEqual({
      endpoint: { kind: 'pipe', path: 'fake-host-running' },
      token: 'token-1', hostId: 'host-running', profile: 'default', paths,
    });
    expect(host.calls).toEqual([]);
  });

  it('returns the replacement socket and fresh token after an idle upgrade, leaving the handshake to the caller', async () => {
    const older = fakeHost('host-old', { preflight: idlePreflight(writeLock('host-old')) });
    const endpoint = defaultRuntimeDaemonEndpoint('default', homeDir);
    const frames: string[] = [];
    const server = await createRuntimeDaemonSocketServer({
      endpoint,
      createHostRpcPeer: () => ({ receive: frame => { frames.push(frame); }, close() {} }),
    });
    try {
      mocks.ensure
        .mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })))
        .mockImplementationOnce(async () => {
          writeRuntimeDaemonToken(paths, 'token-2');
          return { ...ensured(probed('host-new'), { ownsHost: true }), endpoint };
        });
      mocks.dial.mockReturnValueOnce(older.dial);
      const target = await ensureLocalHostEndpoint({ homeDir });
      expect(older.calls).toEqual(['initialize kodax-host-launcher client token-1 -', 'host.preflight', 'host.stop']);
      expect(target).toMatchObject({ hostId: 'host-new', token: 'token-2' });
      const socket = await connectRuntimeDaemonSocket(target.endpoint);
      const closed = once(socket, 'close');
      socket.end('{"method":"initialize"}\n');
      await closed;
      expect(frames).toEqual(['{"method":"initialize"}']);
    } finally {
      await server.close();
    }
  });

  it('reports a private home without attempting a client handshake', async () => {
    mocks.ensure.mockRejectedValueOnce(Object.assign(new Error('Private Host.'), {
      code: 'daemon_startup_failed', reason: 'home_private',
    }));
    await expect(ensureLocalHostEndpoint({ homeDir }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'home_private', retryable: false });
    expect(mocks.dial).not.toHaveBeenCalled();
  });

  it.each([['host_too_old', false], ['host_busy', true]] as const)(
    'preserves a %s refusal from the older Host without stopping it', async (reason, retryable) => {
      writeLock('host-old');
      const older = fakeHost('host-old', { preflight: new HostProtocolError('unavailable', 'Cannot proceed.', { reason, retryable }) });
      mocks.ensure.mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
      mocks.dial.mockReturnValueOnce(older.dial);
      await expect(ensureLocalHostEndpoint({ homeDir }))
        .rejects.toMatchObject({ kodaxCode: 'unavailable', reason, retryable });
      expect(older.calls).toEqual(['initialize kodax-host-launcher client token-1 -', 'host.preflight']);
      expect(older.closed).toBe(true);
    },
  );
});

describe('launchLocalHost', () => {
  it('starts a Host when none runs and connects the client to it', async () => {
    const host = fakeHost('host-new');
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(host.dial);
    const stages: string[] = [];
    const launched = await launchLocalHost({ client: CLIENT, homeDir, exitWhenIdle: true, onStartupProgress: p => { stages.push(p.stage); } });
    expect(launched.profile).toBe('default');
    expect(launched.rpc.handshake.host.id).toBe('host-new');
    expect(mocks.ensure).toHaveBeenCalledWith(expect.objectContaining({ profile: 'default', orphanExitMs: 30_000 }));
    expect(host.calls).toEqual(['initialize my-app client token-1 -']);
    await vi.waitFor(() => expect(stages.at(-1)).toBe('ready'));
    launched.rpc.close();
  });

  it('leaves Host startup progress off when the caller does not observe it', async () => {
    const host = fakeHost('host-new');
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(mocks.ensure).toHaveBeenCalledWith(expect.objectContaining({ onStartupProgress: undefined }));
    launched.rpc.close();
  });

  it.each([0, 300_000])('passes the question deadline (%s) to a Host it starts', async (userInputTimeoutMs) => {
    const host = fakeHost('host-new');
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir, userInputTimeoutMs });
    expect(mocks.ensure).toHaveBeenCalledWith(expect.objectContaining({ userInputTimeoutMs }));
    launched.rpc.close();
  });

  it('asks the Host to keep running for a persistent client, and never lets a Host it starts exit when idle', async () => {
    const host = fakeHost('host-new');
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir, exitWhenIdle: true, persistent: true });
    expect(mocks.ensure.mock.calls[0]![0]).toMatchObject({ orphanExitMs: undefined });
    expect(host.calls).toEqual(['initialize my-app client token-1 persistent']);
    launched.rpc.close();
  });

  it('stops an idle older Host of this installation, waits for its process, and keeps a retained Host retained', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: idlePreflight(lock) });
    const newer = fakeHost('host-new');
    mocks.ensure
      .mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD, retention: 'explicit' })))
      .mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValueOnce(older.dial).mockReturnValueOnce(newer.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir, exitWhenIdle: true });
    expect(older.calls).toEqual(['initialize kodax-host-launcher client token-1 -', 'host.preflight', 'host.stop']);
    expect(mocks.waitForExit).toHaveBeenCalledWith(expect.objectContaining({ pid: lock.pid, pidNamespace: 'ns-1' }), expect.any(Number), undefined);
    expect(mocks.ensure.mock.calls[1]![0]).toMatchObject({ orphanExitMs: undefined });
    expect(newer.calls).toEqual(['initialize my-app client token-1 persistent']);
    launched.rpc.close();
  });

  it('leaves the older Host running when the installation is updated while it checks', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: idlePreflight(lock), onPreflight: () => {
      mocks.installed = { origin: '/install/a', fingerprint: 'a-newer' };
    } });
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(older.calls).toEqual(['initialize kodax-host-launcher client token-1 -', 'host.preflight', 'initialize my-app client token-1 -']);
    expect(mocks.waitForExit).not.toHaveBeenCalled();
    expect(launched.rpc.handshake.host.id).toBe('host-old');
    launched.rpc.close();
  });

  it('uses a busy older Host as it is', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: { ...idlePreflight(lock), canStop: false, blockers: ['active_runs'] } });
    mocks.ensure.mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(older.calls).toEqual(['initialize kodax-host-launcher client token-1 -', 'host.preflight', 'initialize my-app client token-1 -']);
    expect(launched.rpc.handshake.host.id).toBe('host-old');
    launched.rpc.close();
  });

  it('never stops a Host whose process it cannot confirm, and says so when time runs out', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: { ...idlePreflight(lock), owner: { ...idlePreflight(lock).owner, pid: 999 } } });
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 300 }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true });
    expect(older.calls).not.toContain('host.stop');
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('looks again when the Host it reached is not the one it decided about', async () => {
    const swapped = fakeHost('host-other');
    const current = fakeHost('host-new');
    mocks.ensure.mockResolvedValue(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValueOnce(swapped.dial).mockReturnValueOnce(current.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(swapped.closed).toBe(true);
    expect(launched.rpc.handshake.host.id).toBe('host-new');
    launched.rpc.close();
  });

  it.each([
    ['timeout', true, 'startup_timeout', true],
    ['host_too_old', false, 'host_too_old', false],
    ['unhealthy', true, 'host_unhealthy', true],
    ['identity_mismatch', false, 'host_unhealthy', false],
    ['home_private', false, 'home_private', false],
    ['child_exit', true, 'startup_failed', true],
    ['native_artifact_removed', false, 'startup_failed', false],
  ] as const)('reports a startup that failed with %s', async (startupReason, startupRetryable, reason, retryable) => {
    mocks.ensure.mockRejectedValue(Object.assign(new Error('Startup failed.'), {
      code: 'daemon_startup_failed', reason: startupReason, retryable: startupRetryable,
    }));
    await expect(launchLocalHost({ client: CLIENT, homeDir }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason, retryable, message: 'Startup failed.' });
  });

  it('reports a cancelled startup as cancelled', async () => {
    const controller = new AbortController();
    mocks.ensure.mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('Startup cancelled.'), { code: 'daemon_startup_failed', reason: 'cancelled' });
    });
    await expect(launchLocalHost({ client: CLIENT, homeDir, signal: controller.signal }))
      .rejects.toMatchObject({ kodaxCode: 'cancelled' });
  });
});

function probed(id: string, overrides: Partial<RuntimeDaemonProbedHost> = {}): RuntimeDaemonProbedHost {
  return { protocol: 'v2', revision: 2, id, profile: 'default', version: '9.9.9', build: mocks.build, ...overrides };
}

function ensured(host: RuntimeDaemonProbedHost, options: { readonly ownsHost?: boolean } = {}): RuntimeDaemonEnsuredProcess {
  return {
    paths,
    endpoint: { kind: 'pipe', path: `fake-${host.id}` },
    ownsHost: options.ownsHost === true,
    observation: {
      state: { runtimeId: host.id, profile: 'default', pid: 4321, startedAt: '2026-12-02T00:00:00.000Z', endpoint: `fake-${host.id}`, version: host.version, status: 'ready' },
      host, pidAlive: true, endpointReachable: true, identityMatches: true,
    },
  };
}

function writeLock(runtimeId: string): RuntimeDaemonLockOwner {
  const lock: RuntimeDaemonLockOwner = {
    runtimeId, pid: 4321, createdAt: '2026-12-02T00:00:00.000Z', kind: 'daemon', processStartIdentity: 'start-1', pidNamespace: 'ns-1',
  };
  fs.writeFileSync(paths.lockFile, JSON.stringify(lock));
  return lock;
}

function idlePreflight(lock: RuntimeDaemonLockOwner): Readonly<Record<string, unknown>> & { readonly owner: Readonly<Record<string, unknown>> } {
  return {
    canStop: true, blockers: [], clients: [],
    owner: { pid: lock.pid, createdAt: Date.parse(lock.createdAt), processStartIdentity: lock.processStartIdentity },
  };
}

/**
 * A v2 Host on a fake link. Each call is recorded as its method; a handshake
 * also records the client name, purpose, token and lifecycle.
 */
function fakeHost(id: string, options: {
  readonly preflight?: Readonly<Record<string, unknown>> | HostProtocolError;
  readonly onPreflight?: () => void;
} = {}): {
  readonly dial: HostRpcDial; readonly calls: string[]; readonly closed: boolean;
} {
  const calls: string[] = [];
  let closed = false;
  const dial: HostRpcDial = async (events) => {
    const reply = (frame: unknown): void => { queueMicrotask(() => events.frame(JSON.stringify(frame))); };
    return {
      send(frame) {
        const { id: requestId, method, params } = JSON.parse(frame) as {
          readonly id: number; readonly method: string;
          readonly params?: {
            readonly client?: { readonly name: string }; readonly purpose?: string;
            readonly auth?: { readonly token: string }; readonly lifecycle?: string;
          };
        };
        calls.push(method === 'initialize'
          ? `initialize ${params?.client?.name} ${params?.purpose ?? 'client'} ${params?.auth?.token ?? '-'} ${params?.lifecycle ?? '-'}`
          : method);
        if (method === 'initialize') {
          reply({ jsonrpc: '2.0', id: requestId, result: {
            protocol: HOST_PROTOCOL, revision: 2, role: 'owner', subject: 'owner', host: { id, version: '9.9.9' },
            methods: ['host.preflight', 'host.stop'], features: [], locks: [], limits: { maxFrameBytes: 1 << 20 },
          } });
        } else if (Object.hasOwn(HOST_METHODS, method)
          && !HOST_METHODS[method as keyof typeof HOST_METHODS].params.safeParse(params ?? {}).success) {
          // A real Host refuses a call its contract does not allow, so the fake does too.
          reply(hostRpcFailure(requestId, new HostProtocolError('invalid_params', `${method} params break the contract.`)));
        } else if (method === 'host.preflight' && options.preflight !== undefined) {
          options.onPreflight?.();
          reply(options.preflight instanceof HostProtocolError
            ? hostRpcFailure(requestId, options.preflight)
            : { jsonrpc: '2.0', id: requestId, result: options.preflight });
        } else if (method === 'host.stop') {
          reply({ jsonrpc: '2.0', id: requestId, result: {} });
        } else {
          reply(hostRpcFailure(requestId, new HostProtocolError('method_not_found', `No ${method} here.`)));
        }
      },
      close() {
        closed = true;
        events.end();
      },
    };
  };
  return { dial, calls, get closed() { return closed; } };
}
