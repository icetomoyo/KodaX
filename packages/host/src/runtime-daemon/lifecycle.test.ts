import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { HostRpcDial } from '../host-protocol/client.js';
import { HOST_PROTOCOL, HostProtocolError, hostRpcFailure } from '../host-protocol/codec.js';
import {
  observeRuntimeDaemonHealth,
  resolveRuntimeDaemonOwnership,
  runtimeDaemonEndpointFromState,
} from './lifecycle.js';
import {
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonState,
  resolveRuntimeDaemonPaths,
  tryAcquireRuntimeDaemonLock,
  writeRuntimeDaemonState,
  writeRuntimeDaemonToken,
  type RuntimeDaemonLockOwner,
  type RuntimeDaemonState,
} from './state.js';

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtime daemon lifecycle health checks', () => {
  it('asks the Host over v2 who it is while the probe holds the connection open', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state();
    writeRuntimeDaemonState(paths, current);
    writeRuntimeDaemonToken(paths, 'token-v2');
    expect(tryAcquireRuntimeDaemonLock(paths, owner(current.runtimeId, current.pid))).toBeDefined();
    const calls: string[] = [];
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => { calls.push('check:identity'); return true; },
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, { calls, retention: 'explicit' }),
    });
    expect(observation).toMatchObject({
      state: current, pidAlive: true, endpointReachable: true, identityMatches: true,
      host: { protocol: 'v2', revision: 2, id: current.runtimeId, profile: 'default', version: '9.9.9',
        build: { origin: '/kodax', fingerprint: 'f' }, retention: 'explicit' },
    });
    expect(calls).toEqual(['initialize probe token-v2', 'host.get', 'check:identity', 'close']);
  });

  it('takes who the Host is from its handshake, without asking for its status', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state();
    writeRuntimeDaemonState(paths, current);
    expect(tryAcquireRuntimeDaemonLock(paths, owner(current.runtimeId, current.pid))).toBeDefined();
    const calls: string[] = [];
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => { calls.push('check:identity'); return true; },
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, { calls, describedInHandshake: true }),
    });
    expect(observation).toMatchObject({
      identityMatches: true,
      host: { protocol: 'v2', id: current.runtimeId, profile: 'default', version: '9.9.9', build: { origin: '/kodax', fingerprint: 'f' } },
    });
    expect(calls).toEqual(['initialize probe -', 'check:identity', 'close']);
  });

  it('reports a v2 Host that is slow to describe itself as unverified', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state();
    writeRuntimeDaemonState(paths, current);
    const observation = await observeRuntimeDaemonHealth(paths, {
      handshakeTimeoutMs: 20,
      isPidAlive: () => true,
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, { silentHostGet: true }),
    });
    expect(observation.host).toBeUndefined();
    expect(observation.identityMatches).toBe(false);
  });

  it.each([
    ['startup', 'initialize startup -'],
    ['client', 'initialize client -'],
  ] as const)('opens a %s probe with the purpose it was given', async (connectionPurpose, expected) => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state();
    writeRuntimeDaemonState(paths, current);
    const calls: string[] = [];
    await observeRuntimeDaemonHealth(paths, {
      connectionPurpose,
      isPidAlive: () => true,
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, { calls }),
    });
    expect(calls[0]).toBe(expected);
  });

  it('takes a credential the v2 Host refuses as a reachable mismatch, without asking again over v1', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state();
    writeRuntimeDaemonState(paths, current);
    writeRuntimeDaemonToken(paths, 'stale');
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => true,
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, {
        refuse: new HostProtocolError('unauthorized', 'Not this Host credential.'),
      }),
    });
    expect(observation).toMatchObject({ endpointReachable: true, identityMatches: false });
  });

  it('marks a live pre-v2 Host answering in v1 as a reachable protocol mismatch without reclaiming ownership', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state({ version: '0.7.97-rc.10' });
    writeRuntimeDaemonState(paths, current);
    expect(tryAcquireRuntimeDaemonLock(paths, owner(current.runtimeId, current.pid))).toBeDefined();
    const v1Dial: HostRpcDial = async (events) => ({
      send() {
        queueMicrotask(() => events.frame(JSON.stringify({ type: 'error', error: { code: 'invalid_request' } })));
      },
      close() {
        events.end();
      },
    });
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => true,
      dial: () => v1Dial,
    });
    expect(observation).toMatchObject({
      state: current,
      pidAlive: true,
      endpointReachable: true,
      identityMatches: false,
      protocolMismatch: true,
    });
    expect(readRuntimeDaemonState(paths)).toEqual(current);
  });

  it('observes the same owner becoming ready during its authenticated probe without repeating OS identity inspection', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const starting = state({ status: 'starting' });
    writeRuntimeDaemonState(paths, starting);
    expect(tryAcquireRuntimeDaemonLock(paths, owner(starting.runtimeId, starting.pid))).toBeDefined();
    let inspections = 0;
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => { inspections += 1; return true; },
      dial: () => fakeHost({ id: starting.runtimeId, profile: starting.profile }, { onHandshake: () => {
        writeRuntimeDaemonState(paths, { ...starting, status: 'ready' });
      } }),
    });
    expect(observation).toMatchObject({ state: { ...starting, status: 'ready' }, identityMatches: true, pidAlive: true });
    expect(inspections).toBe(1);
  });

  it.each(['owner', 'process identity'] as const)('does not promote a replacement %s from an unauthenticated ready descriptor', async replacement => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const starting = state({ status: 'starting' });
    writeRuntimeDaemonState(paths, starting);
    const original = owner(starting.runtimeId, starting.pid);
    expect(tryAcquireRuntimeDaemonLock(paths, original)).toBeDefined();
    const observation = await observeRuntimeDaemonHealth(paths, {
      isPidAlive: () => true,
      dial: () => fakeHost({ id: starting.runtimeId, profile: starting.profile }, { onHandshake: () => {
        writeRuntimeDaemonState(paths, { ...starting, status: 'ready',
          ...(replacement === 'owner' ? { runtimeId: 'replacement' } : {}) });
        fs.writeFileSync(paths.lockFile, JSON.stringify({ ...original,
          ...(replacement === 'owner' ? { runtimeId: 'replacement' } : { processStartIdentity: 'reused-pid' }) }));
      } }),
    });
    expect(observation.state).toEqual(starting);
    expect(readRuntimeDaemonState(paths)?.status).toBe('ready');
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject(replacement === 'owner'
      ? { runtimeId: 'replacement' } : { processStartIdentity: 'reused-pid' });
  });

  it('marks endpoint identity mismatch without deleting ownership', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state({ runtimeId: 'runtime-expected' });
    writeRuntimeDaemonState(paths, current);

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => true,
      dial: () => fakeHost({ id: 'runtime-other', profile: current.profile }),
    });

    expect(decision).toMatchObject({ kind: 'unhealthy', health: 'mismatch' });
    expect(readRuntimeDaemonState(paths)).toEqual(current);
  });

  it('marks initialize token mismatch as a reachable daemon mismatch', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state({ runtimeId: 'runtime-expected', pid: 7070 });
    writeRuntimeDaemonState(paths, current);
    writeRuntimeDaemonToken(paths, 'stale-token');
    expect(tryAcquireRuntimeDaemonLock(paths, owner('runtime-expected', 7070))).toBeDefined();

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => true,
      dial: () => fakeHost({ id: current.runtimeId, profile: current.profile }, {
        refuse: new HostProtocolError('unauthorized', 'Not this Host credential.'),
      }),
    });

    expect(decision).toMatchObject({ kind: 'unhealthy', health: 'mismatch' });
    expect(readRuntimeDaemonState(paths)).toEqual(current);
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject({ runtimeId: 'runtime-expected' });
  });

  it('claims ownership when no daemon state exists', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => false,
    });

    expect(decision.kind).toBe('claim');
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject({ runtimeId: 'runtime-next' });
  });

  it('reclaims a missing-state lock when the lock owner process is gone', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    expect(tryAcquireRuntimeDaemonLock(paths, owner('runtime-stale', 9090))).toBeDefined();

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => false,
      dial: () => unreachable,
    });

    expect(decision.kind).toBe('claim');
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject({ runtimeId: 'runtime-next' });
  });

  it('cleans stale state only after pid and endpoint are both unavailable', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state({ runtimeId: 'runtime-stale', pid: 9090 });
    writeRuntimeDaemonState(paths, current);
    expect(tryAcquireRuntimeDaemonLock(paths, owner('runtime-stale', 9090))).toBeDefined();

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => false,
      dial: () => unreachable,
    });

    expect(decision.kind).toBe('claim');
    expect(readRuntimeDaemonState(paths)).toBeUndefined();
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject({ runtimeId: 'runtime-next' });
  });

  it('does not claim a live pid with an unreachable endpoint', async () => {
    const paths = resolveRuntimeDaemonPaths(tempHome(), 'default');
    const current = state({ runtimeId: 'runtime-live', pid: 8080 });
    writeRuntimeDaemonState(paths, current);
    expect(tryAcquireRuntimeDaemonLock(paths, owner('runtime-live', 8080))).toBeDefined();

    const decision = await resolveRuntimeDaemonOwnership(paths, owner('runtime-next'), {
      isPidAlive: () => true,
      dial: () => unreachable,
    });

    expect(decision).toMatchObject({ kind: 'unhealthy', health: 'unhealthy' });
    expect(readRuntimeDaemonState(paths)).toEqual(current);
    expect(readRuntimeDaemonLockOwner(paths.lockFile)).toMatchObject({ runtimeId: 'runtime-live' });
  });

  it('maps persisted endpoint paths back to transport endpoints', () => {
    expect(runtimeDaemonEndpointFromState({ endpoint: '\\\\.\\pipe\\kodax-runtime-default' })).toEqual({
      kind: 'pipe',
      path: '\\\\.\\pipe\\kodax-runtime-default',
    });
    expect(runtimeDaemonEndpointFromState({ endpoint: '/tmp/kodax-runtime-default.sock' })).toEqual({
      kind: process.platform === 'win32' ? 'pipe' : 'unix',
      path: '/tmp/kodax-runtime-default.sock',
    });
  });
});

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-lifecycle-'));
  tempRoots.push(dir);
  return dir;
}

function state(overrides: Partial<RuntimeDaemonState> = {}): RuntimeDaemonState {
  return {
    runtimeId: 'runtime-1',
    profile: 'default',
    pid: 1234,
    startedAt: '2026-07-09T00:00:00.000Z',
    endpoint: process.platform === 'win32'
      ? '\\\\.\\pipe\\kodax-runtime-default'
      : '/tmp/kodax-runtime-default.sock',
    version: '0.7.66',
    status: 'ready',
    ...overrides,
  };
}

function owner(runtimeId: string, pid = 111): RuntimeDaemonLockOwner {
  return {
    runtimeId,
    pid,
    createdAt: '2026-07-09T00:00:00.000Z',
  };
}

/**
 * A Host on a fake v2 link. It answers the handshake and `host.get`, refuses
 * the handshake with `refuse`, and runs `onHandshake` before it answers one.
 * `describedInHandshake` names its profile and build in the handshake, as a
 * current Host does; `silentHostGet` never answers `host.get`.
 * Each call is recorded as its method, a handshake with its purpose and token.
 */
function fakeHost(
  host: { readonly id: string; readonly profile: string },
  options: {
    readonly calls?: string[];
    readonly retention?: 'explicit' | 'service';
    readonly refuse?: HostProtocolError;
    readonly onHandshake?: () => void;
    readonly describedInHandshake?: boolean;
    readonly silentHostGet?: boolean;
  } = {},
): HostRpcDial {
  const build = { origin: '/kodax', fingerprint: 'f' };
  return async (events) => {
    const reply = (frame: unknown): void => { queueMicrotask(() => events.frame(JSON.stringify(frame))); };
    return {
      send(frame) {
        const { id, method, params } = JSON.parse(frame) as {
          readonly id: number; readonly method: string;
          readonly params?: { readonly purpose?: string; readonly auth?: { readonly token: string } };
        };
        options.calls?.push(method === 'initialize'
          ? `initialize ${params?.purpose ?? 'client'} ${params?.auth?.token ?? '-'}` : method);
        if (method === 'initialize') options.onHandshake?.();
        if (method === 'initialize' && options.refuse) {
          reply(hostRpcFailure(id, options.refuse));
        } else if (method === 'initialize') {
          reply({ jsonrpc: '2.0', id, result: {
            protocol: HOST_PROTOCOL, revision: 2, role: 'owner', subject: 'owner',
            host: { id: host.id, version: '9.9.9', ...(options.describedInHandshake ? { profile: host.profile, build } : {}) },
            methods: ['host.get'], features: [], locks: [],
            limits: { maxFrameBytes: 1 << 20 }, ...(options.retention ? { retention: options.retention } : {}),
          } });
        } else if (method === 'host.get' && !options.silentHostGet) {
          reply({ jsonrpc: '2.0', id, result: {
            host: { ...host, version: '9.9.9', mode: 'daemon', startedAt: 0, build },
            counts: { sessions: 0, runs: 0, activeRuns: 0, queuedRuns: 0, workflows: 0 },
          } });
        }
      },
      close() {
        options.calls?.push('close');
        events.end();
      },
    };
  };
}

/** A Host whose endpoint does not answer. */
const unreachable: HostRpcDial = async () => { throw new Error('endpoint unavailable'); };
