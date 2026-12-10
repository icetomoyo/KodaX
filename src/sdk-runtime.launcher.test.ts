/**
 * The v2 launcher against real Host processes: one Host per home whatever the
 * number of launchers, the one-way cutover of the old inline slot, and two
 * launchers refreshing an idle older Host without losing its Sessions.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';

const identity = vi.hoisted(() => ({ local: { origin: '', fingerprint: '' }, installed: '' }));

// The launcher only replaces a Host whose build differs from its own. A Host
// started from this checkout has the same build, so the test makes this
// process look newer while it decides, and the real build again afterwards.
vi.mock('@kodax-ai/host/internal/runtime-build-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/host/internal/runtime-build-identity')>();
  Object.assign(identity.local, actual.LOCAL_RUNTIME_BUILD);
  identity.installed = actual.LOCAL_RUNTIME_BUILD.fingerprint;
  return {
    ...actual,
    LOCAL_RUNTIME_BUILD: identity.local,
    readRuntimeBuildIdentity: (...args: Parameters<typeof actual.readRuntimeBuildIdentity>) => (
      args.length === 0 ? identity.local : actual.readRuntimeBuildIdentity(...args)
    ),
  };
});

import { launchLocalHost, type LaunchedLocalHost } from '@kodax-ai/host/internal/host-launcher';
import { connectHostRpc, type HostRpcClient } from '@kodax-ai/host/internal/host-protocol/client';
import { createRequestId } from '@kodax-ai/host/host-client';
import { observeRuntimeDaemonHealth } from '@kodax-ai/host/internal/runtime-daemon/lifecycle';
import { waitForRuntimeDaemonOwnerExit } from '@kodax-ai/host/internal/runtime-daemon/process';
import {
  readRuntimeDaemonLockOwner, readRuntimeDaemonState, readRuntimeDaemonToken,
  resolveRuntimeDaemonPaths, readRuntimeOwnerPolicy, updateRuntimeOwnerPolicy,
  tryAcquireRuntimeDaemonLock, releaseRuntimeDaemonLock, type RuntimeDaemonPaths,
} from '@kodax-ai/host/internal/runtime-daemon/state';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';

const CLIENT = { name: 'launcher-test', version: '1.0.0' };

it('reuses the canonical Host for every launcher and cuts its slot over to the shared Host', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-host-reuse-'));
  const hostPaths = resolveRuntimeDaemonPaths(homeDir);
  updateRuntimeOwnerPolicy(hostPaths, 'inline', 0);
  const launched: LaunchedLocalHost[] = [];
  try {
    for (let launch = 0; launch < 3; launch += 1) {
      launched.push(await launchLocalHost({ client: { ...CLIENT, instanceId: `app_${launch}` }, homeDir, startupTimeoutMs: 60_000 }));
    }
    const hostId = launched[0]!.rpc.handshake.host.id;
    expect(new Set(launched.map(item => item.rpc.handshake.host.id)).size).toBe(1);
    expect(launched[0]!.profile).toBe('default');
    expect(readRuntimeOwnerPolicy(hostPaths)).toMatchObject({ unified: true });
    expect((await observeRuntimeDaemonHealth(hostPaths)).identityMatches).toBe(true);
    expect(readRuntimeDaemonLockOwner(hostPaths.lockFile)?.runtimeId).toBe(hostId);
  } finally {
    for (const item of launched) item.rpc.close();
    await stopHost(hostPaths);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}, 120_000);

it('preserves a live old inline owner of the canonical slot', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-host-inline-owner-'));
  const paths = resolveRuntimeDaemonPaths(homeDir);
  updateRuntimeOwnerPolicy(paths, 'inline', 0);
  const owner = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: 'live-old-inline', pid: process.pid, createdAt: new Date().toISOString(), kind: 'inline',
  });
  try {
    await expect(launchLocalHost({ client: { ...CLIENT, instanceId: 'app_inline' }, homeDir, startupTimeoutMs: 60_000 }))
      .rejects.toThrow(/owner.*active|liveness/i);
    expect(readRuntimeOwnerPolicy(paths)).toMatchObject({ mode: 'inline', revision: 1 });
  } finally {
    if (owner) releaseRuntimeDaemonLock(owner);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}, 120_000);

it('concurrent launchers refresh a real idle older Host and keep its saved Session available', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-host-refresh-'));
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/kodax_cli.ts', 'host', 'serve',
    '--home', homeDir, '--config-home', paths.configHome,
  ], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, KODAX_HOME: paths.configHome, KODAX_VERSION: '0.0.1', KODAX_INTERNAL_DAEMON_TEST_PARENT_PID: String(process.pid) },
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const cancellation = new AbortController();
  const pending: Array<Promise<LaunchedLocalHost>> = [];
  try {
    await waitForHost(paths, () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Old Host startup failed: ${output}`);
    });
    const old = await connectTestHost(paths);
    const oldId = old.handshake.host.id;
    const { session: saved } = await old.request('session.create', { requestId: createRequestId(), title: 'Keep across Host refresh' }) as {
      readonly session: { readonly id: string };
    };
    old.close();

    identity.local.fingerprint = `${identity.installed}-newer`;
    const firstStages: ClientStartupProgress[] = [];
    let firstDeciding!: () => void;
    const deciding = new Promise<void>(resolve => { firstDeciding = resolve; });
    pending.push(launchLocalHost({
      client: { ...CLIENT, instanceId: 'app_first' }, homeDir, startupTimeoutMs: 60_000, signal: cancellation.signal,
      onStartupProgress(progress) {
        firstStages.push(progress);
        firstDeciding();
        // The old Host is stopping; the Host started next runs this checkout's real build.
        if (progress.stage === 'waiting' && progress.reason === 'host_stopping') identity.local.fingerprint = identity.installed;
      },
    }));
    await Promise.race([deciding, pending[0]!.then(() => { throw new Error('The first launcher reported no progress'); })]);
    const queued = new Promise<string>(resolve => {
      pending.push(launchLocalHost({
        client: { ...CLIENT, instanceId: 'app_peer' }, homeDir, startupTimeoutMs: 60_000, signal: cancellation.signal,
        onStartupProgress(progress) {
          if (progress.stage === 'waiting' && progress.reason === 'host_starting') resolve('queued');
        },
      }));
    });
    // The peer waits its turn instead of judging the old Host while the first launcher replaces it.
    await expect(Promise.race([queued, pending[1]!.then(() => 'peer finished without queueing')])).resolves.toBe('queued');

    const connections = await Promise.allSettled(pending);
    const rejected = connections.filter(result => result.status === 'rejected');
    expect(rejected, rejected.map(result => String(result.reason)).join('\n')).toEqual([]);
    const [current, peer] = connections.flatMap(result => result.status === 'fulfilled' ? [result.value.rpc] : []);
    expect(firstStages).toContainEqual({ stage: 'upgrading' });
    expect(current!.handshake.host.id).not.toBe(oldId);
    expect(peer!.handshake.host.id).toBe(current!.handshake.host.id);
    await exited;
    expect(child.exitCode).toBe(0);
    await expect(current!.request('session.get', { sessionId: saved.id }))
      .resolves.toMatchObject({ session: { title: 'Keep across Host refresh' } });
  } finally {
    identity.local.fingerprint = identity.installed;
    cancellation.abort(new Error('Launcher fixture cleanup'));
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === 'fulfilled') result.value.rpc.close();
    }
    await stopHost(paths);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}, 120_000);

async function waitForHost(paths: RuntimeDaemonPaths, checkChild: () => void): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    checkChild();
    const observed = await observeRuntimeDaemonHealth(paths);
    if (observed.state?.status === 'ready' && observed.identityMatches) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Host did not become ready');
}

async function connectTestHost(paths: RuntimeDaemonPaths): Promise<HostRpcClient> {
  const state = readRuntimeDaemonState(paths);
  const token = readRuntimeDaemonToken(paths);
  if (!state || token === undefined) throw new Error('The Host published no endpoint or credential.');
  return connectHostRpc(dialRuntimeDaemonHostRpc({
    kind: process.platform === 'win32' ? 'pipe' : 'unix', path: state.endpoint,
  }), { client: { ...CLIENT, instanceId: `test_${randomUUID().replace(/-/g, '')}` }, auth: { scheme: 'ipc', token } });
}

async function stopHost(paths: RuntimeDaemonPaths): Promise<void> {
  const owner = readRuntimeDaemonLockOwner(paths.lockFile);
  if (!readRuntimeDaemonState(paths) || !owner) return;
  const rpc = await connectTestHost(paths);
  try {
    await rpc.request('host.stop', { requestId: createRequestId() });
  } finally {
    rpc.close();
  }
  await waitForRuntimeDaemonOwnerExit(owner, 30_000);
}
