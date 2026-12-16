import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createMcpTestServerFixture } from '../../agent/src/capabilities/mcp/test-helpers.js';
import { HOST_PROTOCOL, HOST_PROTOCOL_REVISION, hostRpcRequest } from './host-protocol/codec.js';
import { createRequestId } from './host-protocol/host-client.js';
import { isRuntimeDaemonPidAlive } from './runtime-daemon/lifecycle.js';
import { readRuntimeDaemonLockOwner, resolveRuntimeDaemonPathsFromConfigHome } from './runtime-daemon/state.js';
import { spawnKodaXHostClient } from './stdio-host-client.js';

const CLI = path.resolve(import.meta.dirname, '../../../src/kodax_cli.ts');
const CLIENT = { name: 'stdio-test', version: '1.0.0' };
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
}, 90_000);

async function temporaryHome(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-stdio-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const home = path.join(root, 'home');
  mkdirSync(home, { recursive: true });
  return home;
}

function hostPid(home: string): number | undefined {
  return readRuntimeDaemonLockOwner(resolveRuntimeDaemonPathsFromConfigHome(home, 'default').lockFile)?.pid;
}

/** The PID of the child process the Host registered with `arg` among its arguments. */
async function waitForManagedChild(home: string, arg: string): Promise<number> {
  const registry = path.join(home, 'runtime', 'processes', 'children');
  let pid: number | undefined;
  await expect.poll(async () => {
    const entries = existsSync(registry) ? await readdir(registry) : [];
    for (const entry of entries.filter(name => name.endsWith('.json'))) {
      const record = JSON.parse(await readFile(path.join(registry, entry), 'utf8')) as { pid?: number; args?: unknown[] };
      if (record.args?.includes(arg)) pid = record.pid;
    }
    return pid;
  }, { timeout: 30_000 }).toBeTypeOf('number');
  return pid!;
}

/** Ends a child Host the test left running, so its home can be removed. */
function killOnCleanup(home: string): void {
  cleanup.push(async () => {
    const pid = hostPid(home);
    if (pid === undefined || pid === process.pid || !isRuntimeDaemonPidAlive(pid)) return;
    try { process.kill(pid); } catch { /* Already gone. */ }
    await expect.poll(() => isRuntimeDaemonPidAlive(pid), { timeout: 15_000 }).toBe(false);
  });
}

describe('kodax host serve --stdio', () => {
  it('writes only frames to stdout, also when an extension prints, and exits when stdin ends', async () => {
    const home = await temporaryHome();
    const extension = path.join(home, 'noisy.mjs');
    const marker = path.join(home, 'extension-ran');
    writeFileSync(extension, `import { writeFileSync } from 'node:fs';
      export default function() {
        console.log('console.log from an extension');
        console.info('console.info from an extension');
        process.stdout.write('process.stdout.write from an extension\\n');
        writeFileSync(${JSON.stringify(marker)}, '');
      }`, 'utf8');
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({ extensions: [extension] }), 'utf8');
    // A child process of the Host's own, which it must end before it exits.
    const mcp = await createMcpTestServerFixture(home);
    mkdirSync(path.join(home, 'integrations'), { recursive: true });
    writeFileSync(path.join(home, 'integrations', 'mcp.json'), JSON.stringify({ version: 1, servers: mcp.servers }), 'utf8');

    const child = spawn(process.execPath, ['--import', 'tsx', CLI, 'host', 'serve', '--stdio', '--config-home', home], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, KODAX_HOME: home },
      windowsHide: true,
    });
    killOnCleanup(home);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));

    child.stdin.write(`${JSON.stringify(hostRpcRequest(1, 'initialize', {
      protocol: HOST_PROTOCOL, revision: HOST_PROTOCOL_REVISION, client: { ...CLIENT, instanceId: 'stdio-test-raw' },
    }))}\n`);
    await expect.poll(() => stdout.includes('\n'), { timeout: 60_000 }).toBe(true);
    expect(existsSync(marker)).toBe(true);
    const mcpPid = await waitForManagedChild(home, mcp.scriptPath);

    const ending = Date.now();
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(Date.now() - ending).toBeLessThan(30_000);

    const lines = stdout.split('\n').filter(line => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 1, result: { role: 'owner' } });
    expect(stderr).toContain('console.log from an extension');
    expect(stderr).toContain('process.stdout.write from an extension');
    expect(hostPid(home)).toBeUndefined();
    expect(isRuntimeDaemonPidAlive(mcpPid)).toBe(false);
  }, 90_000);

  it('refuses options that have no meaning for one private connection', async () => {
    const home = await temporaryHome();
    const child = spawn(process.execPath, [
      '--import', 'tsx', CLI, 'host', 'serve', '--stdio', '--config-home', home, '--orphan-exit-ms', '1000',
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KODAX_HOME: home }, windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
    expect(code).not.toBe(0);
    expect(stderr).toContain('--orphan-exit-ms');
  }, 60_000);
});

describe('spawnKodaXHostClient', () => {
  it('serves its client from a child process, starts a new one when that one dies, and ends it on close', async () => {
    const home = await temporaryHome();
    killOnCleanup(home);
    const client = await spawnKodaXHostClient({ home, client: CLIENT });
    cleanup.push(() => client.close());
    expect(client.handshake.role).toBe('owner');
    const { session } = await client.call('session.create', { requestId: createRequestId(), title: 'Kept', projectRoot: home });

    const first = hostPid(home)!;
    expect(first).not.toBe(process.pid);
    process.kill(first, 'SIGKILL');
    await expect.poll(() => isRuntimeDaemonPidAlive(first), { timeout: 15_000 }).toBe(false);
    // The client starts another Host on the same home, which has the Session.
    const { items } = await client.call('session.list', {});
    expect(items.map(item => item.id)).toEqual([session.id]);
    const second = hostPid(home)!;
    expect(second).not.toBe(first);

    client.close();
    await expect.poll(() => isRuntimeDaemonPidAlive(second), { timeout: 30_000 }).toBe(false);
  }, 120_000);

  it('names the program a home is held for when another client asks for it', async () => {
    const home = await temporaryHome();
    killOnCleanup(home);
    const client = await spawnKodaXHostClient({ home, client: CLIENT });
    cleanup.push(() => client.close());

    await expect(spawnKodaXHostClient({ home, client: { name: 'second-app', version: '1.0.0' } }))
      .rejects.toThrow(/stdio-test/);
  }, 120_000);
});
