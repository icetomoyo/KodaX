import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { ensureKodaXHostClient } from '@kodax-ai/host/internal/local-host-client';
import {
  readRuntimeDaemonLockOwner, readRuntimeDaemonToken, resolveRuntimeDaemonEndpointScope, resolveRuntimeDaemonPaths,
} from '@kodax-ai/host/internal/runtime-daemon/state';
import { waitForRuntimeDaemonOwnerExit } from '@kodax-ai/host/internal/runtime-daemon/process';
import { defaultRuntimeDaemonEndpoint, dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';

const CLIENT = { name: 'product-startup-test', version: '1.0.0' };

/** Connects to the Host of the home without starting one, as a passive client does. */
function connectPassive(homeDir: string, token: string) {
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const endpoint = defaultRuntimeDaemonEndpoint(paths.profile, resolveRuntimeDaemonEndpointScope(homeDir, paths.configHome));
  return connectHostRpc(dialRuntimeDaemonHostRpc(endpoint), {
    client: { ...CLIENT, instanceId: `passive-${randomUUID()}` }, auth: { scheme: 'ipc', token },
  });
}

/** Stops the Host the client started and waits until its process is gone. */
async function stopHost(homeDir: string, client: KodaXHostClient<'local'>): Promise<void> {
  const owner = readRuntimeDaemonLockOwner(resolveRuntimeDaemonPaths(homeDir).lockFile);
  await client.call('host.stop', { requestId: createRequestId() });
  client.close();
  if (owner) await waitForRuntimeDaemonOwnerExit(owner, 30_000);
}

it('starts one Host through the product SDK and shares its Session with passive clients', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-startup-'));
  let client: KodaXHostClient<'local'> | undefined;
  try {
    // Without a Host there is nothing a passive client can reach.
    expect(readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir))).toBeUndefined();
    await expect(connectPassive(homeDir, 'no-host')).rejects.toThrow();
    const progress: ClientStartupProgress[] = [];
    client = await ensureKodaXHostClient({ client: CLIENT, homeDir, daemonStartupTimeoutMs: 60_000,
      onStartupProgress: (event) => { progress.push(event); } });
    expect(progress.some(event => event.stage === 'initializing')).toBe(true);
    expect(progress.filter(event => event.stage !== 'initializing')).toEqual([
      { stage: 'checking' }, { stage: 'starting' }, { stage: 'waiting', reason: 'host_starting' },
      { stage: 'connecting' }, { stage: 'ready' },
    ]);
    const { session } = await client.call('session.create', {
      requestId: createRequestId(), title: 'Shared product Session', projectRoot: homeDir,
    });
    const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
    if (token === undefined) throw new Error('The started Host published no token.');
    const passive = await connectPassive(homeDir, token);
    try {
      await expect(passive.request('session.get', { sessionId: session.id }))
        .resolves.toMatchObject({ session: { id: session.id, title: 'Shared product Session' } });
    } finally { passive.close(); }
    const ensuredProgress: ClientStartupProgress[] = [];
    const ensured = await ensureKodaXHostClient({ client: CLIENT, homeDir,
      onStartupProgress: (event) => { ensuredProgress.push(event); } });
    try {
      expect(ensuredProgress).toEqual([{ stage: 'checking' }, { stage: 'connecting' }, { stage: 'ready' }]);
      expect(ensured.handshake.host.id).toBe(client.handshake.host.id);
      await expect(ensured.call('session.get', { sessionId: session.id })).resolves.toMatchObject({ session: { id: session.id } });
    } finally { ensured.close(); }
  } finally {
    if (client) await stopHost(homeDir, client);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it('reports MCP initialization while a configured server is still starting', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-slow-startup-'));
  const script = path.join(homeDir, 'server.cjs');
  const release = path.join(homeDir, 'release');
  const entered = path.join(homeDir, 'entered');
  await writeFile(script, `const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  if (request.method === 'initialize') {
    fs.writeFileSync(process.argv[3], 'entered');
    while (!fs.existsSync(process.argv[2])) await new Promise(resolve => setTimeout(resolve, 10));
  }
  const result = request.method === 'initialize'
    ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`);
  await mkdir(path.join(homeDir, '.kodax', 'integrations'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'integrations', 'mcp.json'), JSON.stringify({
    version: 1, servers: { slow: { type: 'stdio', command: process.execPath, args: [script, release, entered],
      connect: 'prewarm', startupTimeoutMs: 20_000 } },
  }));
  const progress: ClientStartupProgress[] = [];
  const startup = ensureKodaXHostClient({ client: CLIENT, homeDir, daemonStartupTimeoutMs: 60_000,
    onStartupProgress: event => { progress.push(event); } });
  void startup.catch(() => undefined); // The finally block joins startup even if an assertion fails.
  try {
    await expect.poll(() => existsSync(entered), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => progress.at(-1), { timeout: 2_000 })
      .toEqual({ stage: 'initializing', phase: 'mcp' });
    expect(progress.some(event => event.stage === 'ready')).toBe(false);
    await writeFile(release, 'release');
    await expect(startup).resolves.toBeDefined();
    expect(progress.at(-1)?.stage).toBe('ready');
  } finally {
    await writeFile(release, 'release');
    const result = await Promise.allSettled([startup]);
    if (result[0]!.status === 'fulfilled') await stopHost(homeDir, result[0]!.value);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);
