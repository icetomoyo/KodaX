/**
 * Launcher rules the v1 launcher was tested for, held against the v2 launcher
 * (FEATURE_314 T14): waiting for another launcher or a publishing owner,
 * deadlines and cancellation across owner changes, legacy slots, and how an
 * older Host is stopped. The process layer is faked; the files of the home
 * are real. Rules that packages/host/src/host-launcher.test.ts or
 * packages/host/src/host-launcher.decisions.test.ts already hold are not repeated here.
 */
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';

import type { HostRpcDial } from '@kodax-ai/host/internal/host-protocol/client';
import { HOST_PROTOCOL, HostProtocolError, hostRpcFailure } from '@kodax-ai/host/host-protocol';
import type { RuntimeDaemonEnsuredProcess } from '@kodax-ai/host/internal/runtime-daemon/process';
import {
  ensureRuntimeDaemonDirectories,
  resolveRuntimeDaemonPathsFromConfigHome,
  writeRuntimeDaemonToken,
  type RuntimeDaemonLockOwner,
  type RuntimeDaemonPaths,
  type RuntimeDaemonProbedHost,
} from '@kodax-ai/host/internal/runtime-daemon/state';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  realEnsure: undefined as unknown as (options: unknown) => Promise<unknown>,
  waitForExit: vi.fn(),
  dial: vi.fn(),
  find: vi.fn(),
  gate: vi.fn(),
  prepare: vi.fn(),
  build: { origin: '/install/a', fingerprint: 'a-new' },
}));

vi.mock('@kodax-ai/host/internal/runtime-build-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/host/internal/runtime-build-identity')>(),
  LOCAL_RUNTIME_BUILD: mocks.build,
  readRuntimeBuildIdentity: () => mocks.build,
}));
vi.mock('@kodax-ai/host/internal/runtime-daemon/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/host/internal/runtime-daemon/process')>();
  mocks.realEnsure = actual.ensureRuntimeDaemonProcess as (options: unknown) => Promise<unknown>;
  return { ...actual, ensureRuntimeDaemonProcess: mocks.ensure, waitForRuntimeDaemonOwnerExit: mocks.waitForExit };
});
vi.mock('@kodax-ai/host/internal/runtime-daemon/state', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/host/internal/runtime-daemon/state')>(),
  findRuntimeSessionStorageHost: mocks.find,
  tryAcquireRuntimeSessionStorageStartup: mocks.gate,
  prepareRuntimeDaemonOwner: mocks.prepare,
}));
vi.mock('@kodax-ai/host/internal/runtime-daemon/transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/host/internal/runtime-daemon/transport')>(),
  dialRuntimeDaemonHostRpc: mocks.dial,
}));

const { launchLocalHost } = await import('@kodax-ai/host/internal/host-launcher');

const CLIENT = { name: 'my-app', version: '1.0.0', instanceId: 'app-instance-1' };
const OLDER_BUILD = { origin: '/install/a', fingerprint: 'a-old' };
const LEGACY_SLOT = 'coder';
const STORAGE_STARTING = (): Error => Object.assign(new Error('Shared owner is still starting'), {
  code: 'session_storage_owned', retryable: true,
});
const roots: string[] = [];
let homeDir: string;
let paths: RuntimeDaemonPaths;

beforeEach(() => {
  vi.resetAllMocks();
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-launcher-rules-'));
  roots.push(homeDir);
  paths = slotPaths('default');
  mocks.gate.mockReturnValue(() => undefined);
  mocks.find.mockReturnValue(undefined);
  mocks.waitForExit.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('launchLocalHost waiting for others', () => {
  it.each(['timeout', 'cancel'] as const)('bounds waiting for another launcher by the original %s', async (mode) => {
    mocks.gate.mockReturnValue(undefined);
    const controller = new AbortController();
    const progress: ClientStartupProgress[] = [];
    const starting = launchLocalHost({
      client: CLIENT, homeDir, startupTimeoutMs: 30, signal: controller.signal, onStartupProgress: p => { progress.push(p); },
    });
    if (mode === 'cancel') controller.abort(new Error('cancel queued launcher'));
    await expect(starting).rejects.toMatchObject(mode === 'cancel'
      ? { kodaxCode: 'cancelled' }
      : { kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true });
    expect(progress).toContainEqual({ stage: 'waiting', reason: 'host_starting' });
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('waits for the Sessions owner to publish itself before starting anything', async () => {
    mocks.find.mockImplementationOnce(() => { throw STORAGE_STARTING(); }).mockReturnValue(undefined);
    mocks.ensure.mockResolvedValue(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(fakeHost('host-new').dial);
    const progress: ClientStartupProgress[] = [];
    const launched = await launchLocalHost({ client: CLIENT, homeDir, onStartupProgress: p => { progress.push(p); } });
    expect(progress).toContainEqual({ stage: 'waiting', reason: 'host_starting' });
    expect(mocks.ensure).toHaveBeenCalledOnce();
    expect(launched.rpc.handshake.host.id).toBe('host-new');
    launched.rpc.close();
  });

  it('bounds waiting for an owner that never publishes itself, and says the startup timed out', async () => {
    const startedAt = Date.now();
    mocks.find.mockImplementation(() => { throw STORAGE_STARTING(); });
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 30 }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true });
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15);
  });

  it.each(['throw', 'reject', 'pending'] as const)('starts regardless of a progress observer that %ss', async (mode) => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => {
      diagnostics.push(diagnostic);
      throw new Error('Diagnostic sink failure');
    });
    mocks.ensure.mockResolvedValue(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValue(fakeHost('host-new').dial);
    try {
      const launched = await launchLocalHost({ client: CLIENT, homeDir, onStartupProgress: () => {
        if (mode === 'throw') throw new Error('Observer failure');
        if (mode === 'reject') return Promise.reject(new Error('Observer failure'));
        return new Promise<void>(() => undefined);
      } });
      expect(launched.rpc.handshake.host.id).toBe('host-new');
      launched.rpc.close();
      if (mode !== 'pending') {
        await vi.waitFor(() => expect(diagnostics).toContainEqual(expect.objectContaining({ source: 'client.startup-progress', level: 'warn' })));
      }
    } finally { restore(); }
  });
});

describe('launchLocalHost following the Sessions owner', () => {
  it('uses the same build from another installation in a legacy slot as it is', async () => {
    const legacy = slotPaths(LEGACY_SLOT);
    const shared = sharedHost('host-same', LEGACY_SLOT);
    mocks.find.mockReturnValue(shared);
    const host = fakeHost('host-same');
    mocks.ensure.mockResolvedValue(ensured(probed('host-same', {
      profile: LEGACY_SLOT, build: { origin: '/desktop/sdk/dist/kodax_cli.js', fingerprint: mocks.build.fingerprint },
    }), { paths: legacy }));
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(launched.profile).toBe(LEGACY_SLOT);
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profile: 'default' }), path.join(homeDir, '.kodax', 'sessions'), shared);
    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profile: LEGACY_SLOT }));
    expect(host.calls).toEqual(['initialize my-app client token-1 -']);
    launched.rpc.close();
  });

  it('closes a connection whose Host lost the Sessions after it connected, and looks again', async () => {
    const host = fakeHost('host-new');
    mocks.find.mockReturnValueOnce(sharedHost('host-new')).mockReturnValueOnce(sharedHost('another-owner')).mockReturnValue(sharedHost('host-new'));
    mocks.ensure.mockResolvedValue(ensured(probed('host-new')));
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(host.calls).toEqual(['initialize my-app client token-1 -', 'close', 'initialize my-app client token-1 -']);
    expect(mocks.ensure).toHaveBeenCalledTimes(2);
    expect(mocks.waitForExit).not.toHaveBeenCalled();
    launched.rpc.close();
  });

  it('never settles on a Host while the Sessions owner keeps changing, and closes every connection it opened', async () => {
    const host = fakeHost('host-new');
    mocks.find.mockReturnValueOnce(sharedHost('host-new')).mockReturnValue(sharedHost('another-owner'));
    mocks.ensure.mockResolvedValue(ensured(probed('host-new')));
    mocks.dial.mockReturnValue(host.dial);
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 200 }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true });
    const opened = host.calls.filter(call => call.startsWith('initialize')).length;
    expect(opened).toBeGreaterThan(1);
    expect(host.calls.filter(call => call === 'close')).toHaveLength(opened);
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it.each([false, true])('follows a peer that won the Sessions while this launcher started a Host (owner still publishing: %s)', async (publishing) => {
    mocks.find.mockReturnValueOnce(undefined);
    if (publishing) mocks.find.mockImplementationOnce(() => { throw STORAGE_STARTING(); });
    mocks.find.mockReturnValue(sharedHost('host-peer'));
    mocks.ensure
      .mockRejectedValueOnce(new Error('Runtime daemon child exited before becoming healthy (code 1).'))
      .mockResolvedValueOnce(ensured(probed('host-peer')));
    const host = fakeHost('host-peer');
    mocks.dial.mockReturnValue(host.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(launched.rpc.handshake.host.id).toBe('host-peer');
    expect(mocks.ensure).toHaveBeenCalledTimes(2);
    expect(host.calls).toEqual(['initialize my-app client token-1 -']);
    launched.rpc.close();
  });

  it('moves to the canonical slot when the legacy-slot Host it found is gone', async () => {
    mocks.find.mockReturnValueOnce(sharedHost('host-legacy', LEGACY_SLOT)).mockReturnValue(sharedHost('host-new'));
    mocks.ensure
      .mockRejectedValueOnce(new Error('The legacy Host left.'))
      .mockResolvedValueOnce(ensured(probed('host-new')));
    mocks.dial.mockReturnValue(fakeHost('host-new').dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir });
    expect(mocks.ensure.mock.calls.map(([options]) => (options as { profile: string }).profile)).toEqual([LEGACY_SLOT, 'default']);
    expect(launched.profile).toBe('default');
    launched.rpc.close();
  });
});

describe('launchLocalHost deadlines and cancellation', () => {
  it('does not extend the original deadline across owner changes', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const host = fakeHost('host-new');
    mocks.find.mockReturnValue(sharedHost('previous-owner'));
    mocks.ensure.mockImplementation(async () => {
      now += 10;
      return ensured(probed('host-new'));
    });
    mocks.dial.mockReturnValue(host.dial);
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 15 }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'startup_timeout' });
    expect(mocks.ensure.mock.calls.map(([options]) => (options as { startupTimeoutMs: number }).startupTimeoutMs)).toEqual([15, 5]);
    expect(host.calls).toEqual(['initialize my-app client token-1 -', 'close', 'initialize my-app client token-1 -', 'close']);
  });

  it('keeps a startup failure that used up the deadline instead of taking its own new Host for a competitor', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const failure = new Error('Timed out waiting for the new Host to become ready.');
    mocks.find.mockReturnValueOnce(undefined).mockReturnValue(sharedHost('our-new-host'));
    mocks.ensure.mockImplementation(async () => {
      clock.mockReturnValue(1_101);
      throw failure;
    });
    const error = await launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 100 }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kodaxCode: 'unavailable', message: failure.message, cause: failure });
    expect(mocks.find).toHaveBeenCalledOnce();
    expect(mocks.ensure).toHaveBeenCalledOnce();
  });

  it.each(['timeout', 'cancel'] as const)('closes the connection when the last owner check crosses the %s', async (mode) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const controller = new AbortController();
    const progress: ClientStartupProgress[] = [];
    const host = fakeHost('host-new', { onInitialize: () => {
      if (mode === 'cancel') controller.abort(new Error('cancel final owner check'));
      else clock.mockReturnValue(1_101);
    } });
    mocks.find.mockReturnValue(sharedHost('host-new'));
    mocks.ensure.mockResolvedValue(ensured(probed('host-new')));
    mocks.dial.mockReturnValue(host.dial);
    await expect(launchLocalHost({
      client: CLIENT, homeDir, startupTimeoutMs: 100, signal: controller.signal, onStartupProgress: p => { progress.push(p); },
    })).rejects.toMatchObject(mode === 'cancel' ? { kodaxCode: 'cancelled' } : { kodaxCode: 'unavailable', reason: 'startup_timeout' });
    expect(host.calls).toEqual(['initialize my-app client token-1 -', 'close']);
    expect(progress).not.toContainEqual({ stage: 'ready' });
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('stops after closing a connection to a Host that lost the Sessions when it is cancelled meanwhile', async () => {
    const controller = new AbortController();
    const host = fakeHost('host-new', { onClose: () => controller.abort(new Error('cancel owner handoff')) });
    mocks.find.mockReturnValue(sharedHost('previous-owner'));
    mocks.ensure.mockResolvedValue(ensured(probed('host-new')));
    mocks.dial.mockReturnValue(host.dial);
    await expect(launchLocalHost({ client: CLIENT, homeDir, signal: controller.signal })).rejects.toMatchObject({ kodaxCode: 'cancelled' });
    expect(mocks.ensure).toHaveBeenCalledOnce();
    expect(host.calls).toEqual(['initialize my-app client token-1 -', 'close']);
  });

  it('reaches no Host when cancelled while it looks for the Sessions owner', async () => {
    const controller = new AbortController();
    mocks.find.mockImplementation(() => {
      controller.abort(new Error('cancel shared-owner discovery'));
      return sharedHost('host-new');
    });
    // The process layer is the real one here: it refuses a cancelled startup before touching the slot.
    mocks.ensure.mockImplementation(options => mocks.realEnsure(options));
    await expect(launchLocalHost({ client: CLIENT, homeDir, signal: controller.signal })).rejects.toMatchObject({ kodaxCode: 'cancelled' });
    expect(mocks.dial).not.toHaveBeenCalled();
  });

  it('bounds a replacement handshake that never answers by the original deadline', async () => {
    const first = fakeHost('host-new');
    const hanging = fakeHost('host-new', { hangInitialize: true });
    mocks.find.mockReturnValueOnce(sharedHost('host-new')).mockReturnValueOnce(sharedHost('previous-owner')).mockReturnValue(sharedHost('host-new'));
    mocks.ensure.mockResolvedValue(ensured(probed('host-new')));
    mocks.dial.mockReturnValueOnce(first.dial).mockReturnValueOnce(hanging.dial);
    const startedAt = Date.now();
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 200 })).rejects.toMatchObject({ kodaxCode: 'timeout' });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(first.calls).toEqual(['initialize my-app client token-1 -', 'close']);
    expect(hanging.calls).toEqual(['initialize my-app client token-1 -', 'close']);
  });
});

describe('launchLocalHost replacing an older Host', () => {
  it('reports the stages of a replacement in order and starts the new Host only after the old process exited', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: () => idlePreflight(lock) });
    mocks.ensure
      .mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })))
      .mockImplementationOnce(async () => {
        expect(mocks.waitForExit).toHaveBeenCalledOnce();
        return ensured(probed('host-new'), { ownsHost: true });
      });
    mocks.dial.mockReturnValueOnce(older.dial).mockReturnValueOnce(fakeHost('host-new').dial);
    const progress: ClientStartupProgress[] = [];
    const launched = await launchLocalHost({ client: CLIENT, homeDir, onStartupProgress: p => { progress.push(p); } });
    expect(progress).toEqual([
      { stage: 'upgrading' }, { stage: 'waiting', reason: 'host_stopping' }, { stage: 'connecting' }, { stage: 'ready' },
    ]);
    launched.rpc.close();
  });

  it('gives the wait for the old process only what remains of the deadline', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: () => idlePreflight(lock), onStop: () => { clock.mockReturnValue(1_500); } });
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    mocks.waitForExit.mockRejectedValue(new Error('The original Host is still running; retry startup after it exits.'));
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 500 }))
      .rejects.toThrow('The original Host is still running');
    expect(mocks.waitForExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: lock.pid }), 1, undefined);
    expect(mocks.ensure).toHaveBeenCalledOnce();
  });

  it('starts nothing when the old Host process has not exited', async () => {
    const lock = writeLock('host-old');
    const older = fakeHost('host-old', { preflight: () => idlePreflight(lock) });
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    mocks.waitForExit.mockRejectedValue(new Error('The original Host is still running; retry startup after it exits.'));
    await expect(launchLocalHost({ client: CLIENT, homeDir })).rejects.toThrow('still running');
    expect(older.calls).toContain('host.stop');
    expect(mocks.ensure).toHaveBeenCalledOnce();
  });

  it('looks again when work reaches the old Host between its check and its stop, and uses it while busy', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const lock = writeLock('host-old');
    let checks = 0;
    const older = fakeHost('host-old', {
      preflight: () => (++checks === 1 ? idlePreflight(lock) : { ...idlePreflight(lock), canStop: false, blockers: ['active_runs'] }),
      stopError: new HostProtocolError('conflict', 'Host became busy'),
    });
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    mocks.dial.mockReturnValue(older.dial);
    const progress: ClientStartupProgress[] = [];
    const launched = await launchLocalHost({ client: CLIENT, homeDir, onStartupProgress: p => { progress.push(p); } });
    expect(older.calls).toEqual([
      'initialize kodax-host-launcher client token-1 -', 'host.preflight', 'host.stop', 'close',
      'initialize kodax-host-launcher client token-1 -', 'host.preflight', 'close',
      'initialize my-app client token-1 -',
    ]);
    expect(progress).toContainEqual({ stage: 'checking' });
    expect(mocks.waitForExit).not.toHaveBeenCalled();
    expect(launched.rpc.handshake.host.id).toBe('host-old');
    launched.rpc.close();
  });

  it('never stops an older Host whose lock names no owner, and says so when time runs out', async () => {
    mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
    const progress: ClientStartupProgress[] = [];
    await expect(launchLocalHost({ client: CLIENT, homeDir, startupTimeoutMs: 300, onStartupProgress: p => { progress.push(p); } }))
      .rejects.toMatchObject({ kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true });
    expect(progress).toContainEqual({ stage: 'checking' });
    expect(mocks.dial).not.toHaveBeenCalled();
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('cancels its wait between checks of an older Host without looking again', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, 'random').mockReturnValue(0.99);
      const controller = new AbortController();
      mocks.ensure.mockResolvedValue(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD })));
      let settled = false;
      const starting = launchLocalHost({ client: CLIENT, homeDir, signal: controller.signal, onStartupProgress: (p) => {
        if (p.stage === 'checking') setTimeout(() => controller.abort(new Error('cancel backoff')), 10);
      } }).finally(() => { settled = true; });
      const outcome = expect(starting).rejects.toMatchObject({ kodaxCode: 'cancelled' });
      await vi.advanceTimersByTimeAsync(20);
      // The backoff is about 150 ms here; a wait that ignored the signal would still be pending.
      expect(settled).toBe(true);
      await outcome;
      expect(mocks.ensure).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { name: 'an interactive Host for an idle-exit client', retention: undefined, exitWhenIdle: true, orphanExitMs: 30_000 },
    { name: 'a Host retained only as a service', retention: 'service' as const, exitWhenIdle: true, orphanExitMs: 30_000 },
    { name: 'an interactive Host for a default client', retention: undefined, exitWhenIdle: false, orphanExitMs: undefined },
  ])('gives the replacement of $name the lifecycle the client asked for', async ({ retention, exitWhenIdle, orphanExitMs }) => {
    const lock = writeLock('host-old');
    const newer = fakeHost('host-new');
    mocks.ensure
      .mockResolvedValueOnce(ensured(probed('host-old', { version: '0.1.0', build: OLDER_BUILD, ...(retention ? { retention } : {}) })))
      .mockResolvedValueOnce(ensured(probed('host-new'), { ownsHost: true }));
    mocks.dial.mockReturnValueOnce(fakeHost('host-old', { preflight: () => idlePreflight(lock) }).dial).mockReturnValueOnce(newer.dial);
    const launched = await launchLocalHost({ client: CLIENT, homeDir, exitWhenIdle });
    expect(mocks.ensure.mock.calls[1]![0]).toMatchObject({ orphanExitMs });
    expect(newer.calls).toEqual(['initialize my-app client token-1 -']);
    launched.rpc.close();
  });

  it('uses a Host of another installation as it is and reports that it does', async () => {
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((diagnostic) => { diagnostics.push(diagnostic); });
    const foreign = { origin: '/other/kodax_cli.js', fingerprint: 'b' };
    const host = fakeHost('host-other');
    mocks.ensure.mockResolvedValue(ensured(probed('host-other', { build: foreign })));
    mocks.dial.mockReturnValue(host.dial);
    try {
      const launched = await launchLocalHost({ client: CLIENT, homeDir });
      expect(host.calls).toEqual(['initialize my-app client token-1 -']);
      const reports = diagnostics.filter(item => item.source === 'runtime.daemon.compatible-host');
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ detail: expect.objectContaining({ hostBuild: foreign }) });
      launched.rpc.close();
    } finally { restore(); }
  });
});

function slotPaths(profile: string): RuntimeDaemonPaths {
  const slot = resolveRuntimeDaemonPathsFromConfigHome(path.join(homeDir, '.kodax'), profile);
  ensureRuntimeDaemonDirectories(slot);
  writeRuntimeDaemonToken(slot, 'token-1');
  return slot;
}

function sharedHost(runtimeId: string, profile = 'default'): {
  readonly profile: string; readonly ownerFile: string; readonly owner: RuntimeDaemonLockOwner;
} {
  return {
    profile, ownerFile: path.join(homeDir, '.kodax', 'sessions', '.product-host', 'owner.lock'),
    owner: { runtimeId, pid: 4321, createdAt: '2026-12-02T00:00:00.000Z', kind: 'daemon', processStartIdentity: 'start-1' },
  };
}

function probed(id: string, overrides: Partial<RuntimeDaemonProbedHost> = {}): RuntimeDaemonProbedHost {
  return { protocol: 'v2', revision: 2, id, profile: 'default', version: '9.9.9', build: mocks.build, ...overrides };
}

function ensured(
  host: RuntimeDaemonProbedHost,
  options: { readonly ownsHost?: boolean; readonly paths?: RuntimeDaemonPaths } = {},
): RuntimeDaemonEnsuredProcess {
  return {
    paths: options.paths ?? paths,
    endpoint: { kind: 'pipe', path: `fake-${host.id}` },
    ownsHost: options.ownsHost === true,
    observation: {
      state: { runtimeId: host.id, profile: host.profile, pid: 4321, startedAt: '2026-12-02T00:00:00.000Z', endpoint: `fake-${host.id}`, version: host.version, status: 'ready' },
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

function idlePreflight(lock: RuntimeDaemonLockOwner): Readonly<Record<string, unknown>> {
  return {
    canStop: true, blockers: [], clients: [],
    owner: { pid: lock.pid, createdAt: Date.parse(lock.createdAt), processStartIdentity: lock.processStartIdentity },
  };
}

/**
 * A v2 Host on a fake link. Each call is recorded as its method, a closed
 * link as `close`; a handshake also records the client name, purpose, token
 * and lifecycle.
 */
function fakeHost(id: string, options: {
  readonly preflight?: () => Readonly<Record<string, unknown>>;
  readonly stopError?: HostProtocolError;
  readonly hangInitialize?: boolean;
  readonly onInitialize?: () => void;
  readonly onStop?: () => void;
  readonly onClose?: () => void;
} = {}): { readonly dial: HostRpcDial; readonly calls: string[] } {
  const calls: string[] = [];
  let stopFailed = false;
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
          if (options.hangInitialize) return;
          options.onInitialize?.();
          reply({ jsonrpc: '2.0', id: requestId, result: {
            protocol: HOST_PROTOCOL, revision: 2, role: 'owner', subject: 'owner', host: { id, version: '9.9.9' },
            methods: ['host.preflight', 'host.stop'], features: [], locks: [], limits: { maxFrameBytes: 1 << 20 },
          } });
        } else if (method === 'host.preflight' && options.preflight !== undefined) {
          reply({ jsonrpc: '2.0', id: requestId, result: options.preflight() });
        } else if (method === 'host.stop' && options.stopError !== undefined && !stopFailed) {
          stopFailed = true;
          reply(hostRpcFailure(requestId, options.stopError));
        } else if (method === 'host.stop') {
          options.onStop?.();
          reply({ jsonrpc: '2.0', id: requestId, result: {} });
        } else {
          reply(hostRpcFailure(requestId, new HostProtocolError('method_not_found', `No ${method} here.`)));
        }
      },
      close() {
        calls.push('close');
        options.onClose?.();
        events.end();
      },
    };
  };
  return { dial, calls };
}
