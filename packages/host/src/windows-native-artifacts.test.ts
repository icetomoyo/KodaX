import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  _internalWindowsNativeArtifacts,
  NativeArtifactError,
  assertWindowsNativeArtifactStoreNotDirectlyWritable,
  assertWindowsSandboxControlStateNotDirectlyAccessible,
  ensureUnixTrustedTextStateRoot,
  nativeArtifactErrorCodeIn,
  provisionWindowsAsrtRunner,
  resolveWindowsAsrtRunnerArtifact,
  resolveWindowsNativeArtifact,
  unixTrustedTextCoordinationRoot,
  windowsNativeArtifactCacheRoot,
  windowsSandboxControlDirectory,
} from './windows-native-artifacts.js';

it.skipIf(process.platform !== 'win32')('anchors the cache at the physical folder behind a short name or a junction', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-short-root-'));
  try {
    const physicalCache = path.join(fs.realpathSync.native(root), 'KodaXNativeArtifactsV3');
    const short = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${root}") do @echo %~sI`],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
    expect(short.status).toBe(0);
    vi.stubEnv('LOCALAPPDATA', short.stdout.trim());
    expect(windowsNativeArtifactCacheRoot()).toBe(physicalCache);
    // A profile moved to another drive reaches %LOCALAPPDATA% this way.
    const alias = path.join(os.tmpdir(), `kodax-native-moved-profile-${process.pid}`);
    fs.symlinkSync(root, alias, 'junction');
    try {
      vi.stubEnv('LOCALAPPDATA', alias);
      expect(windowsNativeArtifactCacheRoot()).toBe(physicalCache);
    } finally { fs.unlinkSync(alias); }
  } finally { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('finds the native artifact code carried in error text', () => {
  expect(nativeArtifactErrorCodeIn('Cause: Error: [native_artifact_provision_access_denied] Windows denied'))
    .toBe('native_artifact_provision_access_denied');
  expect(nativeArtifactErrorCodeIn('native_artifact_missing without brackets')).toBeUndefined();
});

it('retains only the exact audited broker program after native provisioning replaced the scripts', () => {
  const scripts = JSON.parse(fs.readFileSync(new URL('./windows-native-scripts.json', import.meta.url), 'utf8')) as Record<string, string>;
  expect(Object.keys(scripts)).toEqual(['asrtBroker']);
  expect(createHash('sha256').update(scripts.asrtBroker!, 'utf8').digest('hex'))
    .toBe('b0ef25b6284fc6a7fcc57a6fea215e48e2554b6ba8e07c058f7d544224fe4d18');
  expect(Buffer.byteLength(scripts.asrtBroker!, 'utf16le')).toBe(22662);
});

it('fails before native execution when a packaged script is missing or changed, and retries valid data', () => {
  const missing = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('fixture resource missing'), { code: 'ENOENT' });
  });
  expect(() => _internalWindowsNativeArtifacts.nativeScript('asrtBroker')).toThrow('fixture resource missing');
  missing.mockRestore();
  const changed = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce(JSON.stringify({ asrtBroker: 'changed program' }));
  expect(() => _internalWindowsNativeArtifacts.nativeScript('asrtBroker')).toThrow(/audited program/);
  changed.mockRestore();
  expect(createHash('sha256').update(_internalWindowsNativeArtifacts.nativeScript('asrtBroker'), 'utf8').digest('hex'))
    .toBe('b0ef25b6284fc6a7fcc57a6fea215e48e2554b6ba8e07c058f7d544224fe4d18');
});

function windowsManifestText(
  asrtSha256: string,
  shellSha256 = 'b'.repeat(64),
): string {
  return JSON.stringify({
    version: 1,
    platform: 'win32',
    arch: process.arch,
    textTransaction: {
      file: 'kodax_windows_text_transaction.node',
      protocol: 1,
      sha256: 'a'.repeat(64),
    },
    shellSandbox: {
      file: 'kodax_windows_shell_sandbox.exe',
      protocol: 1,
      sha256: shellSha256,
    },
    asrtRunner: { file: 'srt-win.exe', version: '0.0.65', sha256: asrtSha256 },
  });
}

// Fixture manifests pin fake bytes, so provisioning runs through the helper
// that build:native produced for this checkout.
const builtShellSandbox = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..', 'dist', 'native', `win32-${process.arch}`, 'kodax-windows-sandbox.exe',
);

describe('Windows native artifact trust boundary', () => {
  beforeAll(() => {
    if (process.platform !== 'win32') return;
    if (!fs.existsSync(builtShellSandbox)) {
      throw new Error(`Run npm run build:native first; missing ${builtShellSandbox}`);
    }
    _internalWindowsNativeArtifacts.setNativeProvisionerForTests([builtShellSandbox]);
  });

  afterAll(() => {
    _internalWindowsNativeArtifacts.setNativeProvisionerForTests(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects a development artifact source that overlaps an untrusted write root', () => {
    const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

    expect(() => _internalWindowsNativeArtifacts.assertDevelopmentSourceIsOutsideWriteRoots(
      repositoryRoot,
      [repositoryRoot],
    )).toThrow(/native artifact source overlaps a writable Runtime root/);
  });

  it('validates only the requested artifact entry at runtime', () => {
    const parse = _internalWindowsNativeArtifacts.parseManifestEntryText;
    const text = JSON.stringify({
      version: 1,
      platform: 'win32',
      arch: process.arch,
      textTransaction: {
        file: 'kodax_windows_text_transaction.node',
        protocol: 1,
        sha256: 'a'.repeat(64),
      },
      shellSandbox: { file: '../broken.exe' },
    });

    expect(parse(text, 'textTransaction').entry.protocol).toBe(1);
    expect(() => parse(text, 'shellSandbox')).toThrow(/shellSandbox entry is invalid/);
  });

  it('rejects a write root on either side of the fixed artifact store boundary', () => {
    vi.stubEnv('LOCALAPPDATA', path.resolve('C:/kodax-artifact-test-local'));
    const cacheRoot = windowsNativeArtifactCacheRoot();

    expect(() => assertWindowsNativeArtifactStoreNotDirectlyWritable([
      path.dirname(cacheRoot),
    ])).toThrow(/targets protected native state/);
    expect(() => assertWindowsNativeArtifactStoreNotDirectlyWritable([
      path.join(cacheRoot, 'nested'),
    ])).toThrow(/targets protected native state/);
  });

  it('keeps development-source overlap checks bidirectional', () => {
    const source = path.resolve('C:/workspace/dist/native/win32-x64');
    const check = _internalWindowsNativeArtifacts.assertDevelopmentSourceIsOutsideWriteRoots;

    expect(() => check(source, [path.resolve('C:/workspace')])).toThrow(/overlaps/);
    expect(() => check(source, [path.join(source, 'nested')])).toThrow(/overlaps/);
    expect(() => check(source, [path.resolve('C:/other-workspace')])).not.toThrow();
  });

  it('prefers an existing physical app.asar.unpacked artifact without accepting a missing one', () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-electron-artifact-path-'));
    try {
      const virtualArtifact = path.join(
        temporary,
        'resources',
        'app.asar',
        'node_modules',
        'fixture',
        'native.exe',
      );
      const physicalArtifact = path.join(
        temporary,
        'resources',
        'app.asar.unpacked',
        'node_modules',
        'fixture',
        'native.exe',
      );
      fs.mkdirSync(path.dirname(physicalArtifact), { recursive: true });
      fs.writeFileSync(physicalArtifact, 'physical');

      expect(_internalWindowsNativeArtifacts.physicalElectronArtifactPath(virtualArtifact))
        .toBe(physicalArtifact);
      const missingPhysicalSibling = path.join(
        temporary,
        'other-resources',
        'app.asar',
        'native.exe',
      );
      expect(_internalWindowsNativeArtifacts.physicalElectronArtifactPath(
        missingPhysicalSibling,
      )).toBe(missingPhysicalSibling);

      const moduleUrl = pathToFileURL(path.join(
        temporary,
        'resources',
        'app.asar',
        'node_modules',
        '@kodax-ai',
        'kodax',
        'dist',
        'sdk-sandbox.js',
      )).href;
      fs.mkdirSync(path.join(
        temporary,
        'resources',
        'app.asar.unpacked',
        'node_modules',
        '@kodax-ai',
        'kodax',
        'dist',
        'native',
        `win32-${process.arch}`,
      ), { recursive: true });
      expect(_internalWindowsNativeArtifacts.artifactDirectories(moduleUrl)[0])
        .toContain(`${path.sep}app.asar${path.sep}`);
      expect(_internalWindowsNativeArtifacts.artifactDirectories(moduleUrl, true)[0])
        .toContain(`${path.sep}app.asar.unpacked${path.sep}`);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')(
    'rejects writable junctions into protected native and development state',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-alias-boundary-'));
      vi.stubEnv('LOCALAPPDATA', path.join(temporary, 'local'));
      try {
        const cacheRoot = windowsNativeArtifactCacheRoot();
        const developmentSource = path.join(temporary, 'development-source');
        const aliases = path.join(temporary, 'aliases');
        fs.mkdirSync(cacheRoot, { recursive: true });
        fs.mkdirSync(developmentSource, { recursive: true });
        fs.mkdirSync(aliases, { recursive: true });
        const cacheAlias = path.join(aliases, 'cache');
        const developmentAlias = path.join(aliases, 'development');
        fs.symlinkSync(cacheRoot, cacheAlias, 'junction');
        fs.symlinkSync(developmentSource, developmentAlias, 'junction');

        expect(() => assertWindowsNativeArtifactStoreNotDirectlyWritable([
          cacheAlias,
        ])).toThrow(/protected native state/);
        expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
          allowRead: [],
          allowWrite: [path.join(cacheAlias, 'control-v1')],
          denyRead: [],
          denyWrite: [],
        })).toThrow(/native shell control state/);
        expect(() => _internalWindowsNativeArtifacts.assertDevelopmentSourceIsOutsideWriteRoots(
          developmentSource,
          [developmentAlias],
        )).toThrow(/native artifact source overlaps/);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it('allows readable ancestors but rejects direct grants inside the native artifact boundary', () => {
    vi.stubEnv('LOCALAPPDATA', path.resolve('C:/kodax-control-test-local'));
    const cacheRoot = windowsNativeArtifactCacheRoot();
    const control = windowsSandboxControlDirectory();

    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [path.dirname(cacheRoot)],
      allowWrite: [],
      denyRead: [],
      denyWrite: [],
    })).not.toThrow();
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [cacheRoot],
      allowWrite: [],
      denyRead: [],
      denyWrite: [],
    })).toThrow(/native shell control state/);
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [control],
      allowWrite: [],
      denyRead: [],
      denyWrite: [],
    })).toThrow(/native shell control state/);
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [],
      allowWrite: [path.join(cacheRoot, 'artifact-sibling')],
      denyRead: [],
      denyWrite: [],
    })).toThrow(/native shell control state/);
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [],
      allowWrite: [],
      denyRead: [cacheRoot],
      denyWrite: [],
    })).toThrow(/deny policy targets protected native shell control state/);
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [],
      allowWrite: [],
      denyRead: [],
      denyWrite: [control],
    })).toThrow(/deny policy targets protected native shell control state/);
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [],
      allowWrite: [],
      denyRead: [path.dirname(cacheRoot)],
      denyWrite: [],
    })).not.toThrow();
    expect(() => assertWindowsSandboxControlStateNotDirectlyAccessible({
      allowRead: [path.resolve('C:/other-readable-root')],
      allowWrite: [path.resolve('C:/other-writable-root')],
      denyRead: [],
      denyWrite: [],
    })).not.toThrow();
  });

  it.runIf(process.platform === 'win32')(
    'imports a hash-pinned package-manager hardlink into a single-link protected cache',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-asrt-hardlink-source-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const manifestDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const packageStore = path.join(temporary, 'package-store');
      const sourcePath = path.join(temporary, 'node_modules', 'srt-win.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('hash-pinned package-manager runner');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
        fs.mkdirSync(manifestDirectory, { recursive: true });
        fs.mkdirSync(packageStore, { recursive: true });
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        fs.mkdirSync(localAppData, { recursive: true });
        const storedRunner = path.join(packageStore, 'srt-win.exe');
        fs.writeFileSync(storedRunner, bytes);
        fs.linkSync(storedRunner, sourcePath);
        const manifestText = windowsManifestText(sha256);
        fs.writeFileSync(path.join(manifestDirectory, 'manifest.json'), manifestText);
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', manifestText);

        expect(fs.lstatSync(sourcePath).nlink).toBeGreaterThan(1);
        const runner = resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        );

        expect(fs.readFileSync(runner.path)).toEqual(bytes);
        expect(fs.lstatSync(runner.path).nlink).toBe(1);
        expect(runner.sha256).toBe(sha256);

        fs.writeFileSync(sourcePath, Buffer.from('tampered package-manager runner'));
        const resumed = resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        );
        expect(resumed.path).toBe(runner.path);
        expect(fs.readFileSync(resumed.path)).toEqual(bytes);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'imports an embedded ASRT runner from its physical Electron unpacked path',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-electron-asrt-source-'));
      const moduleFile = path.join(
        temporary,
        'resources',
        'app.asar',
        'node_modules',
        '@kodax-ai',
        'kodax',
        'dist',
        'sdk-sandbox.js',
      );
      const sourcePath = path.join(
        temporary,
        'resources',
        'app.asar',
        'node_modules',
        '@anthropic-ai',
        'sandbox-runtime',
        'vendor',
        'srt-win',
        process.arch,
        'srt-win.exe',
      );
      const physicalSourcePath = sourcePath.replace(
        `${path.sep}app.asar${path.sep}`,
        `${path.sep}app.asar.unpacked${path.sep}`,
      );
      vi.stubEnv('LOCALAPPDATA', path.join(temporary, 'local-app-data'));
      try {
        const bytes = Buffer.from('electron unpacked runner');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(path.join(temporary, 'local-app-data'), { recursive: true });
        fs.mkdirSync(path.dirname(physicalSourcePath), { recursive: true });
        fs.writeFileSync(physicalSourcePath, bytes);
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText(sha256));

        const runner = resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        );

        expect(fs.readFileSync(runner.path)).toEqual(bytes);
        expect(runner.developmentTrustRoots).toEqual([]);
        fs.writeFileSync(physicalSourcePath, 'tampered');
        const resumed = resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        );
        expect(resumed.path).toBe(runner.path);
        expect(fs.readFileSync(resumed.path)).toEqual(bytes);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'runs the shipped image in place for the Host without touching %LOCALAPPDATA%',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-host-in-place-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(path.dirname(moduleFile), 'native', `win32-${process.arch}`);
      const sourcePath = path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe');
      // A file where the folder should be: any cache write would fail.
      const unusableLocalAppData = path.join(temporary, 'local-app-data-is-a-file');
      vi.stubEnv('LOCALAPPDATA', unusableLocalAppData);
      try {
        const bytes = Buffer.from('KodaX shell artifact run in place');
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        fs.writeFileSync(unusableLocalAppData, '');
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText(
          'a'.repeat(64), createHash('sha256').update(bytes).digest('hex'),
        ));
        const resolve = (): unknown => resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href, 'shellSandbox', 1, { provision: true },
        );

        expect(resolve()).toMatchObject({ path: sourcePath, developmentTrustRoots: [] });
        fs.writeFileSync(sourcePath, 'tampered');
        expect(resolve).toThrow(/native artifact hash mismatch/);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'names only the candidate that was found and rejected, or reports a missing image by code',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-candidates-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(path.dirname(moduleFile), 'native', `win32-${process.arch}`);
      vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText('a'.repeat(64)));
      const resolve = (): unknown => resolveWindowsNativeArtifact(
        pathToFileURL(moduleFile).href, 'shellSandbox', 1,
      );
      try {
        let failure: unknown;
        try { resolve(); } catch (error: unknown) { failure = error; }
        expect(failure).toBeInstanceOf(NativeArtifactError);
        expect(failure).toMatchObject({ code: 'native_artifact_missing', retryable: false });
        expect(String(failure)).toContain(nativeDirectory);

        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe'), 'other bytes');
        failure = undefined;
        try { resolve(); } catch (error: unknown) { failure = error; }
        expect(failure).not.toBeInstanceOf(NativeArtifactError);
        expect(String(failure)).toMatch(/hash mismatch/);
        const otherCandidates = _internalWindowsNativeArtifacts
          .artifactDirectories(pathToFileURL(moduleFile).href, true)
          .filter((directory) => directory !== nativeDirectory);
        for (const candidate of otherCandidates) expect(String(failure)).not.toContain(candidate);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'runs the Host image from the physical Electron unpacked directory and copies it for the sandbox',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-electron-native-source-'));
      const moduleFile = path.join(
        temporary,
        'resources',
        'app.asar',
        'node_modules',
        '@kodax-ai',
        'kodax',
        'dist',
        'sdk-sandbox.js',
      );
      const virtualDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const physicalDirectory = virtualDirectory.replace(
        `${path.sep}app.asar${path.sep}`,
        `${path.sep}app.asar.unpacked${path.sep}`,
      );
      const sourcePath = path.join(physicalDirectory, 'kodax_windows_shell_sandbox.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('electron unpacked KodaX shell runner');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(physicalDirectory, { recursive: true });
        fs.mkdirSync(localAppData, { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        vi.stubGlobal(
          'KODAX_WINDOWS_NATIVE_MANIFEST_JSON',
          windowsManifestText('a'.repeat(64), sha256),
        );

        const resolve = (options: { readonly sandboxReadSid?: string } = {}) => (
          resolveWindowsNativeArtifact(pathToFileURL(moduleFile).href, 'shellSandbox', 1, options)
        );
        expect(resolve().path).toBe(sourcePath);

        const sandboxReadSid = 'S-1-5-21-11-12-13-14';
        const copy = resolve({ sandboxReadSid });
        expect(fs.readFileSync(copy.path)).toEqual(bytes);
        fs.writeFileSync(sourcePath, 'tampered');
        expect(resolve({ sandboxReadSid }).path).toBe(copy.path);
        expect(fs.readFileSync(copy.path)).toEqual(bytes);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'publishes a missing content hash and reuses the warm artifact without PowerShell',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-self-heal-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const sourcePath = path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('self-healing KodaX shell artifact');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(localAppData, { recursive: true });
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        vi.stubGlobal(
          'KODAX_WINDOWS_NATIVE_MANIFEST_JSON',
          windowsManifestText('a'.repeat(64), sha256),
        );
        // A PowerShell launch resolves through SystemRoot and would fail here.
        vi.stubEnv('SystemRoot', path.join(temporary, 'missing-system-root'));

        const sandboxReadSid = 'S-1-5-21-11-12-13-14';
        const cold = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        );
        const warm = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        );
        expect(warm.path).toBe(cold.path);
        expect(fs.readFileSync(cold.path)).toEqual(bytes);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'reuses the embedded hash generation after a linked development source advances',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-linked-generation-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const sourcePath = path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      const sandboxReadSid = 'S-1-5-21-11-12-13-14';
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const original = Buffer.from('KodaX native generation alpha');
        const originalSha256 = createHash('sha256').update(original).digest('hex');
        fs.mkdirSync(localAppData, { recursive: true });
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(sourcePath, original);
        vi.stubGlobal(
          'KODAX_WINDOWS_NATIVE_MANIFEST_JSON',
          windowsManifestText('a'.repeat(64), originalSha256),
        );

        const first = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        );
        fs.writeFileSync(sourcePath, 'KodaX native generation beta');

        const resumed = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        );
        expect(resumed.path).toBe(first.path);
        expect(fs.readFileSync(resumed.path)).toEqual(original);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'fails closed when protected artifact bytes change after an ACL is externally weakened',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-acl-drift-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const sourcePath = path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe');
      vi.stubEnv('LOCALAPPDATA', path.join(temporary, 'local-app-data'));
      try {
        const bytes = Buffer.from('KodaX shell artifact with ACL drift');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(path.dirname(windowsNativeArtifactCacheRoot()), { recursive: true });
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        vi.stubGlobal(
          'KODAX_WINDOWS_NATIVE_MANIFEST_JSON',
          windowsManifestText('a'.repeat(64), sha256),
        );
        const sandboxReadSid = 'S-1-5-21-11-12-13-14';
        const artifact = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        );
        const script = String.raw`
$acl = [IO.File]::GetAccessControl($env:KODAX_TEST_ARTIFACT)
$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$rule = [Security.AccessControl.FileSystemAccessRule]::new($everyone, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
[void]$acl.AddAccessRule($rule)
[IO.File]::SetAccessControl($env:KODAX_TEST_ARTIFACT, $acl)
`;
        const powershell = path.join(
          process.env.SystemRoot ?? String.raw`C:\Windows`,
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
        );
        const mutation = spawnSync(powershell, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
        ], {
          env: { ...process.env, KODAX_TEST_ARTIFACT: artifact.path },
          encoding: 'utf8',
          windowsHide: true,
        });
        expect(mutation.status, mutation.stderr).toBe(0);
        fs.writeFileSync(artifact.path, Buffer.alloc(bytes.byteLength, 0x78));

        expect(() => resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href,
          'shellSandbox',
          1,
          { provision: true, sandboxReadSid },
        )).toThrow(/native artifact hash mismatch/i);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'atomically converges two processes publishing the same missing content hash',
    async () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-publish-race-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const sourcePath = path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      const gate = path.join(temporary, 'start');
      try {
        const bytes = Buffer.from('concurrent KodaX shell artifact publication');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const manifestText = windowsManifestText('a'.repeat(64), sha256);
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.mkdirSync(localAppData, { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        const implementation = pathToFileURL(path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          'windows-native-artifacts.ts',
        )).href;
        const script = String.raw`
import fs from 'node:fs';
const input = JSON.parse(process.argv[1]);
globalThis.KODAX_WINDOWS_NATIVE_MANIFEST_JSON = input.manifestText;
const api = await import(input.implementation);
api._internalWindowsNativeArtifacts.setNativeProvisionerForTests([input.provisioner]);
fs.writeFileSync(input.ready, 'ready', { flag: 'wx' });
while (!fs.existsSync(input.gate)) await new Promise((resolve) => setTimeout(resolve, 10));
const artifact = api.resolveWindowsNativeArtifact(input.moduleFileUrl, 'shellSandbox', 1, { provision: true, sandboxReadSid: 'S-1-5-21-11-12-13-14' });
process.stdout.write(JSON.stringify({ path: artifact.path, bytes: fs.readFileSync(artifact.path, 'utf8') }));
`;
        const children = [0, 1].map((index) => {
          const ready = path.join(temporary, `ready-${index}`);
          const child = spawn(process.execPath, [
            '--import', 'tsx', '--input-type=module', '-e', script,
            JSON.stringify({
              implementation,
              moduleFileUrl: pathToFileURL(moduleFile).href,
              sourcePath,
              manifestText,
              gate,
              ready,
              provisioner: builtShellSandbox,
            }),
          ], {
            cwd: path.resolve('.'),
            env: { ...process.env, LOCALAPPDATA: localAppData },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let stdout = '';
          let stderr = '';
          child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
          child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
          const completed = new Promise<{ readonly stdout: string; readonly stderr: string }>(
            (resolve, reject) => {
              child.once('error', reject);
              child.once('close', (code) => {
                if (code === 0) resolve({ stdout, stderr });
                else reject(new Error(`artifact publisher ${index} exited ${String(code)}: ${stderr}`));
              });
            },
          );
          return { ready, completed };
        });
        await vi.waitUntil(
          () => children.every(({ ready }) => fs.existsSync(ready)),
          { timeout: 10_000, interval: 20 },
        );
        fs.writeFileSync(gate, 'go', { flag: 'wx' });
        const outputs = await Promise.all(children.map(({ completed }) => completed));
        const artifacts = outputs.map(({ stdout }) => JSON.parse(stdout) as {
          readonly path: string;
          readonly bytes: string;
        });
        expect(artifacts[0]?.path.toLowerCase()).toBe(artifacts[1]?.path.toLowerCase());
        expect(artifacts.map(({ bytes: content }) => content)).toEqual([
          bytes.toString('utf8'),
          bytes.toString('utf8'),
        ]);
        const destinationDirectory = path.dirname(artifacts[0]!.path);
        expect(fs.readdirSync(destinationDirectory).filter((name) => name.endsWith('.tmp')))
          .toEqual([]);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'classifies provisioning failures by native exit status as non-retryable codes',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-quarantine-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(path.dirname(moduleFile), 'native', `win32-${process.arch}`);
      const fakeQuarantine = path.join(temporary, 'quarantine.mjs');
      vi.stubEnv('LOCALAPPDATA', path.join(temporary, 'local-app-data'));
      try {
        const bytes = Buffer.from('KodaX shell artifact quarantined by security software');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(path.join(temporary, 'local-app-data'), { recursive: true });
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.writeFileSync(path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe'), bytes);
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText('a'.repeat(64), sha256));
        // Mode "after" lets the real helper publish, then deletes the image the
        // way an antivirus quarantine does; the numeric modes replay the
        // helper's own exit status (3 vanished, 4 denied, 5 unsupported path).
        fs.writeFileSync(fakeQuarantine, [
          "import { spawnSync } from 'node:child_process';",
          "import fs from 'node:fs';",
          'const [mode, helper, ...args] = process.argv.slice(2);',
          "if (mode !== 'after') { process.stderr.write('protocol 10 failed: os error'); process.exit(Number(mode)); }",
          'const result = spawnSync(helper, args, { input: fs.readFileSync(0) });',
          'fs.rmSync(result.stdout.toString().trim());',
          'process.stdout.write(result.stdout);',
          'process.exit(result.status ?? 1);',
        ].join('\n'));
        const resolve = (): unknown => resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href, 'shellSandbox', 1,
          { provision: true, sandboxReadSid: 'S-1-5-21-11-12-13-14' },
        );
        const expected = [
          ['after', 'native_artifact_removed_after_provision'],
          ['3', 'native_artifact_removed_after_provision'],
          ['4', 'native_artifact_provision_access_denied'],
          ['5', 'native_artifact_cache_path_unsupported'],
        ] as const;
        for (const [mode, code] of expected) {
          _internalWindowsNativeArtifacts.setNativeProvisionerForTests(
            [process.execPath, fakeQuarantine, mode, builtShellSandbox],
          );
          let failure: unknown;
          try { resolve(); } catch (error: unknown) { failure = error; }
          expect(failure, mode).toBeInstanceOf(NativeArtifactError);
          expect(failure, mode).toMatchObject({ code, retryable: false });
          expect(nativeArtifactErrorCodeIn(String(failure)), mode).toBe(code);
          expect(String(failure), mode).not.toMatch(/native artifact is unavailable/);
        }
      } finally {
        _internalWindowsNativeArtifacts.setNativeProvisionerForTests([builtShellSandbox]);
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'provisions through a junctioned LOCALAPPDATA while rejecting a junction at the cache root',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-junction-provision-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(path.dirname(moduleFile), 'native', `win32-${process.arch}`);
      const physicalLocal = path.join(temporary, 'physical-local');
      const movedLocal = path.join(temporary, 'moved-local');
      const sandboxReadSid = 'S-1-5-21-11-12-13-14';
      try {
        const bytes = Buffer.from('KodaX shell artifact provisioned via moved profile');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.mkdirSync(physicalLocal, { recursive: true });
        fs.writeFileSync(path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe'), bytes);
        fs.symlinkSync(physicalLocal, movedLocal, 'junction');
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText('a'.repeat(64), sha256));
        vi.stubEnv('LOCALAPPDATA', movedLocal);

        const provisioned = resolveWindowsNativeArtifact(
          pathToFileURL(moduleFile).href, 'shellSandbox', 1, { provision: true, sandboxReadSid },
        );
        expect(provisioned.path.toLowerCase()).toContain(
          path.join(fs.realpathSync.native(physicalLocal), 'KodaXNativeArtifactsV3').toLowerCase(),
        );
        expect(fs.readFileSync(provisioned.path)).toEqual(bytes);

        // A junction placed at the cache root itself must still be rejected with exit 5.
        const secondLocal = path.join(temporary, 'second-local');
        const cacheLinkTarget = path.join(temporary, 'cache-link-target');
        fs.mkdirSync(secondLocal, { recursive: true });
        fs.mkdirSync(cacheLinkTarget, { recursive: true });
        const cacheLink = path.join(secondLocal, 'KodaXNativeArtifactsV3');
        fs.symlinkSync(cacheLinkTarget, cacheLink, 'junction');
        vi.stubEnv('LOCALAPPDATA', secondLocal);
        let failure: unknown;
        try {
          resolveWindowsNativeArtifact(
            pathToFileURL(moduleFile).href, 'shellSandbox', 1, { provision: true, sandboxReadSid },
          );
        } catch (error: unknown) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(NativeArtifactError);
        expect(failure).toMatchObject({
          code: 'native_artifact_cache_path_unsupported',
          retryable: false,
        });
        fs.unlinkSync(cacheLink);
        fs.unlinkSync(movedLocal);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'classifies EACCES/EPERM on protected cache reads as native_artifact_provision_access_denied',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-cache-eacces-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const nativeDirectory = path.join(path.dirname(moduleFile), 'native', `win32-${process.arch}`);
      const localAppData = path.join(temporary, 'local-app-data');
      const sandboxReadSid = 'S-1-5-21-11-12-13-14';
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('KodaX shell artifact with unreadable cache');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(nativeDirectory, { recursive: true });
        fs.mkdirSync(localAppData, { recursive: true });
        fs.writeFileSync(path.join(nativeDirectory, 'kodax_windows_shell_sandbox.exe'), bytes);
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText('a'.repeat(64), sha256));

        const cacheRoot = windowsNativeArtifactCacheRoot().toLowerCase();
        const realLstat = fs.lstatSync.bind(fs);
        vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
          if (String(target).toLowerCase().startsWith(cacheRoot)) {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          }
          return realLstat(target, options as Parameters<typeof fs.lstatSync>[1]);
        });

        for (const untrustedWriteRoots of [[], [path.join(temporary, 'workspace')]] as const) {
          let failure: unknown;
          try {
            resolveWindowsNativeArtifact(
              pathToFileURL(moduleFile).href, 'shellSandbox', 1,
              { provision: true, sandboxReadSid, untrustedWriteRoots },
            );
          } catch (error: unknown) {
            failure = error;
          }
          expect(failure).toBeInstanceOf(NativeArtifactError);
          expect(failure).toMatchObject({
            code: 'native_artifact_provision_access_denied',
            retryable: false,
          });
        }
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'keeps development manifests and ASRT sources single-link',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-asrt-dev-hardlink-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const manifestDirectory = path.join(
        path.dirname(moduleFile),
        'native',
        `win32-${process.arch}`,
      );
      const sourcePath = path.join(temporary, 'node_modules', 'srt-win.exe');
      const localAppData = path.join(temporary, 'local-app-data');
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('development hardlink runner');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(manifestDirectory, { recursive: true });
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        fs.mkdirSync(localAppData, { recursive: true });
        const writableAlias = path.join(temporary, 'writable-alias.exe');
        fs.writeFileSync(writableAlias, bytes);
        fs.linkSync(writableAlias, sourcePath);
        const manifestText = windowsManifestText(sha256);
        const manifestPath = path.join(manifestDirectory, 'manifest.json');
        const manifestAlias = path.join(temporary, 'writable-manifest-alias.json');
        fs.writeFileSync(manifestAlias, manifestText);
        fs.linkSync(manifestAlias, manifestPath);

        expect(() => resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        )).toThrow(/bounded ordinary file/);

        fs.unlinkSync(manifestPath);
        fs.writeFileSync(manifestPath, manifestText);
        expect(() => resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        )).toThrow(/bounded ordinary file/);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'rejects a package source that grows beyond the bound after path inspection',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-asrt-growing-source-'));
      const moduleFile = path.join(temporary, 'package', 'dist', 'sdk-sandbox.js');
      const sourcePath = path.join(temporary, 'node_modules', 'srt-win.exe');
      vi.stubEnv('LOCALAPPDATA', path.join(temporary, 'local-app-data'));
      try {
        const bytes = Buffer.from('initial bounded runner');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        fs.writeFileSync(sourcePath, bytes);
        vi.stubGlobal('KODAX_WINDOWS_NATIVE_MANIFEST_JSON', windowsManifestText(sha256));
        const lstat = fs.lstatSync.bind(fs);
        let grew = false;
        vi.spyOn(fs, 'lstatSync').mockImplementation((candidate) => {
          const stat = lstat(candidate);
          if (!grew && path.resolve(String(candidate)) === path.resolve(sourcePath)) {
            grew = true;
            fs.truncateSync(sourcePath, 64 * 1024 * 1024 + 1);
          }
          return stat;
        });

        expect(() => resolveWindowsAsrtRunnerArtifact(
          pathToFileURL(moduleFile).href,
          sourcePath,
          '0.0.65',
        )).toThrow(/bounded ordinary file/);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'provisions the ASRT runner outside Agent Home with local Users read-execute only',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-asrt-runner-artifact-'));
      const agentHome = path.join(temporary, 'private-agent-home');
      const localAppData = path.join(
        temporary,
        'local-app-data-path-length-regression',
      );
      fs.mkdirSync(localAppData, { recursive: true });
      vi.stubEnv('LOCALAPPDATA', localAppData);
      vi.stubEnv('KODAX_HOME', agentHome);
      try {
        const bytes = Buffer.from('bounded test executable');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const runner = provisionWindowsAsrtRunner(bytes, sha256);
        expect(runner.path.toLowerCase()).toContain(
          windowsNativeArtifactCacheRoot().toLowerCase(),
        );
        expect(runner.path.toLowerCase()).not.toContain(agentHome.toLowerCase());
        expect(runner.sha256).toMatch(/^[0-9a-f]{64}$/);

        const script = String.raw`
$acl = [IO.File]::GetAccessControl($env:KODAX_TEST_ARTIFACT)
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
  [pscustomobject]@{
    sid = $_.IdentityReference.Value
    type = [string]$_.AccessControlType
    mask = [int]$_.FileSystemRights
    inherited = $_.IsInherited
  }
})
[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Compress -Depth 4
`;
        const powershell = path.join(
          process.env.SystemRoot ?? String.raw`C:\Windows`,
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
        );
        const result = spawnSync(powershell, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
        ], {
          env: { ...process.env, KODAX_TEST_ARTIFACT: runner.path },
          encoding: 'utf8',
          windowsHide: true,
        });
        expect(result.status, result.stderr).toBe(0);
        const acl = JSON.parse(result.stdout.trim()) as {
          readonly protected: boolean;
          readonly rules: readonly {
            readonly sid: string;
            readonly type: string;
            readonly mask: number;
            readonly inherited: boolean;
          }[];
        };
        expect(acl.protected).toBe(true);
        expect(acl.rules).toEqual(expect.arrayContaining([
          expect.objectContaining({
            sid: 'S-1-5-32-545',
            type: 'Allow',
            inherited: false,
          }),
        ]));
        expect(acl.rules).toHaveLength(3);

        expect(() => provisionWindowsAsrtRunner(
          Buffer.from('tampered executable with the same package version'),
          sha256,
        )).toThrow(/trusted release digest/);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'preserves an administrator deny on the protected native cache',
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-native-admin-deny-'));
      const localAppData = path.join(temporary, 'local-app-data');
      fs.mkdirSync(localAppData, { recursive: true });
      vi.stubEnv('LOCALAPPDATA', localAppData);
      try {
        const bytes = Buffer.from('administrator deny preservation');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        provisionWindowsAsrtRunner(bytes, sha256);
        const cacheRoot = windowsNativeArtifactCacheRoot();
        const script = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:KODAX_TEST_CACHE
$sid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-11-12-13-14')
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$rights = [Security.AccessControl.FileSystemRights]::Write -bor [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles
$acl = [IO.Directory]::GetAccessControl($path)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Deny)
[void]$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($path, $acl)
`;
        const powershell = path.join(
          process.env.SystemRoot ?? String.raw`C:\Windows`,
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
        );
        const invoke = (source: string) => spawnSync(powershell, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64'),
        ], {
          env: { ...process.env, KODAX_TEST_CACHE: cacheRoot },
          encoding: 'utf8',
          windowsHide: true,
        });
        const added = invoke(script);
        expect(added.status, added.stderr).toBe(0);

        provisionWindowsAsrtRunner(bytes, sha256);

        const observed = invoke(String.raw`
$acl = [IO.Directory]::GetAccessControl($env:KODAX_TEST_CACHE)
@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
  $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny -and $_.IdentityReference.Value -eq 'S-1-5-21-11-12-13-14'
}).Count
`);
        expect(observed.status, observed.stderr).toBe(0);
        expect(observed.stdout.trim()).toBe('1');
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(process.platform === 'win32')('Unix native text state boundary', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects a symlinked KODAX_HOME before provisioning protected state', () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-state-symlink-'));
    const workspace = path.join(temporary, 'workspace');
    const alias = path.join(temporary, 'agent-home');
    fs.mkdirSync(workspace);
    fs.symlinkSync(workspace, alias, 'dir');
    vi.stubEnv('KODAX_HOME', alias);
    try {
      expect(() => ensureUnixTrustedTextStateRoot()).toThrow(/symbolic-link ancestor/);
      expect(fs.existsSync(path.join(workspace, 'native-text-state-v1'))).toBe(false);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it('uses one UID-scoped coordination root across different KODAX_HOME values', () => {
    vi.stubEnv('KODAX_HOME', path.join(os.tmpdir(), 'kodax-home-one'));
    vi.stubEnv('TMPDIR', path.join(os.tmpdir(), 'kodax-tmp-one'));
    const first = unixTrustedTextCoordinationRoot();
    vi.stubEnv('KODAX_HOME', path.join(os.tmpdir(), 'kodax-home-two'));
    vi.stubEnv('TMPDIR', path.join(os.tmpdir(), 'kodax-tmp-two'));
    expect(unixTrustedTextCoordinationRoot()).toBe(first);
  });
});
