import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../scripts/test-electron-daemon-smoke.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function verifyPackagedNativeArtifacts()');
const end = source.indexOf('async function verifyIndependentWindowsSandboxPolicySharing()', start);
const guard = source.slice(source.slice(0, start).endsWith('async ') ? start - 6 : start, end);
const windowsPath = path.win32;
const appDir = 'C:\\fixture\\app';
const archive = windowsPath.join(appDir, 'release', 'win-unpacked', 'resources', 'app.asar');
const installed = windowsPath.join(appDir, 'node_modules', '@kodax-ai', 'kodax', 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'package.json');
const topLevel = windowsPath.join('node_modules', '@anthropic-ai', 'sandbox-runtime');
const nested = windowsPath.join('node_modules', '@kodax-ai', 'kodax', topLevel);

function verify(resolvedPackage: string, physicalAsrt: string, missingNative = false) {
  const run = vi.fn(async (_command: string, _args: readonly string[], _cwd: string,
    _timeoutMs: number, _env: NodeJS.ProcessEnv) => JSON.stringify({ asrtPackagePath: resolvedPackage }));
  const native = windowsPath.join(`${archive}.unpacked`, 'node_modules', '@kodax-ai', 'kodax', 'dist', 'native', 'win32-x64');
  const existing = new Set([
    windowsPath.join(`${archive}.unpacked`, physicalAsrt, 'vendor', 'srt-win', 'x64', 'srt-win.exe'),
    ...['manifest.json', 'kodax-windows-sandbox.exe', 'kodax-windows-text-transaction.node']
      .filter((file) => !missingNative || file !== 'kodax-windows-sandbox.exe')
      .map((file) => windowsPath.join(native, file)),
  ]);
  const result = Promise.resolve().then(() => runInNewContext(`${guard}\nverifyPackagedNativeArtifacts()`, {
    appDir, path: windowsPath, assert, process: { env: {} }, run,
    existsSync: (file: string) => existing.has(file),
    createRequire: () => ({ resolve: () => installed }),
  }));
  return { result, run };
}

describe('packaged Electron native artifact guard', () => {
  it.each([topLevel, nested])('checks the ASRT copy actually resolved inside ASAR (%s)', async (layout) => {
    const { result, run } = verify(windowsPath.join(archive, layout, 'package.json'), layout);
    await expect(result).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toBe(windowsPath.join(appDir, 'release', 'win-unpacked', 'kodax-daemon-smoke.exe'));
    expect(run.mock.calls[0]?.[4]).toMatchObject({ ELECTRON_RUN_AS_NODE: '1' });
  });

  it('rejects resolution into the pre-packaging installation even when its mapped binary exists', async () => {
    await expect(verify(installed, nested).result).rejects.toThrow(/outside.*app\.asar/i);
  });

  it('rejects a missing resolved native file instead of accepting a different existing copy', async () => {
    await expect(verify(windowsPath.join(archive, nested, 'package.json'), topLevel).result)
      .rejects.toThrow(/not physical/);
  });

  it('retains physical checks for KodaX native helpers', async () => {
    await expect(verify(windowsPath.join(archive, nested, 'package.json'), nested, true).result)
      .rejects.toThrow(/kodax-windows-sandbox\.exe/);
  });
});

describe('packaged Electron public Host shutdown contract', () => {
  const owner = { runtimeId: 'rt_fixture', pid: 1234, processStartIdentity: '111',
    processContainment: 'windows-job', supervisorPid: 1235, supervisorProcessStartIdentity: '112' };

  function verifyRelease(status = 'succeeded', mode = 'daemon') {
    const verifyShutdown = vi.fn(async () => ({ status }));
    // Deliberately provide only the public read/verification surface: retired
    // inline/daemon policy mutators cannot be used by this release gate.
    const sdk = { waitForRuntimeDaemonShutdown: verifyShutdown,
      getKodaXRuntimeOwnerState: () => ({ ownerStatus: 'unowned', policy: { mode } }) };
    const result = Promise.resolve().then(() => {
      const first = source.indexOf('async function verifyDaemonOwnerReleased(');
      const last = source.indexOf('async function waitForJson(', first);
      assert.ok(first >= 0 && last > first, 'The packaged gate needs public exact-Host shutdown verification.');
      return runInNewContext(`${source.slice(first, last)}\nverifyDaemonOwnerReleased(sdk, owner)`, {
        sdk, owner, assert, path, homeDir: '/fixture-home',
      });
    });
    return { result, verifyShutdown };
  }

  it('waits for the exact Host and Job to exit without mutating owner policy', async () => {
    const { result, verifyShutdown } = verifyRelease();
    await expect(result).resolves.toBeUndefined();
    expect(verifyShutdown).toHaveBeenCalledExactlyOnceWith({ configHome: path.join('/fixture-home', '.kodax'),
      owner, timeoutMs: 300_000 });
  });

  it.each(['unverified', 'replacement_running', 'failed'])('rejects %s shutdown instead of claiming release', async (status) => {
    await expect(verifyRelease(status).result).rejects.toThrow();
  });

  it('rejects a return to inline owner policy', async () => {
    await expect(verifyRelease('succeeded', 'inline').result).rejects.toThrow();
  });
});

describe('packaged Electron Host client count contract', () => {
  function waitForClientCount(clients: unknown, expected: number) {
    const first = source.indexOf('async function waitForClientCount(');
    const last = source.indexOf('async function verifyDaemonOwnerReleased(', first);
    assert.ok(first >= 0 && last > first, 'The packaged gate waits for the Host client count.');
    // Protocol v2 lists the connected clients; it has no count field.
    const client = {
      call: async (method: string) => {
        assert.equal(method, 'host.preflight');
        return { clients };
      },
    };
    return runInNewContext(`${source.slice(first, last)}\nwaitForClientCount(client, ${expected})`, {
      client,
      waitUntil: async (predicate: () => Promise<boolean>, _timeoutMs: number, description: string) => {
        if (!(await predicate())) throw new Error(`Timed out waiting for ${description}.`);
      },
    });
  }

  it('counts the clients that host.preflight lists', async () => {
    const clients = [{ type: 'product', connectedAt: 1 }, { type: 'product', connectedAt: 2 }];
    await expect(waitForClientCount(clients, 2)).resolves.toBeUndefined();
    await expect(waitForClientCount(clients, 3)).rejects.toThrow(/clientCount=3/);
  });
});
