import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shellCrate = path.join(root, 'native', 'windows-sandbox-v2');
const textCrate = path.join(root, 'native', 'windows-text-transaction');
const targetArch = process.env.KODAX_NATIVE_TARGET_ARCH ?? process.arch;
const usePrebuiltLinuxText = process.env.KODAX_NATIVE_PREBUILT === '1';
const rustTarget = process.platform === 'linux'
  ? targetArch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu'
  : process.platform === 'darwin'
    ? targetArch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
    : targetArch === process.arch ? undefined : null;
if (rustTarget === null) {
  throw new Error(`Unsupported Windows native target architecture: ${targetArch}`);
}
if (usePrebuiltLinuxText && process.platform !== 'linux') {
  throw new Error('KODAX_NATIVE_PREBUILT is only valid for Linux native builds.');
}

function runCargo(crate, args, env = {}) {
  const cargo = process.env.CARGO || 'cargo';
  const result = spawnSync(cargo, args, {
    cwd: crate,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`cargo ${args.join(' ')} failed in ${crate} with exit ${result.status}`);
  }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const productVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;

// The helper is unsigned; its version resource and asInvoker manifest are what
// identifies it to the user and to security software, so a build without them
// must not ship (build.rs embeds both).
function assertWindowsImageMetadata(image) {
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    '(Get-Item -LiteralPath $env:KODAX_IMAGE).VersionInfo | ConvertTo-Json -Compress',
  ], {
    encoding: 'utf8',
    env: { ...process.env, KODAX_IMAGE: image },
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Could not read the version resource of ${image}: ${result.stderr}`);
  }
  const info = JSON.parse(result.stdout);
  const expected = {
    CompanyName: 'KodaX',
    ProductName: 'KodaX',
    FileDescription: 'KodaX Windows sandbox helper',
    OriginalFilename: path.basename(image),
    FileVersion: productVersion,
    ProductVersion: productVersion,
    LegalCopyright: 'Copyright 2026 KodaX contributors',
  };
  for (const [field, value] of Object.entries(expected)) {
    if (info[field] !== value) {
      throw new Error(`${image} has ${field} ${JSON.stringify(info[field])}, expected ${JSON.stringify(value)}`);
    }
  }
  if (!readFileSync(image).includes('<requestedExecutionLevel level="asInvoker"')) {
    throw new Error(`${image} has no asInvoker manifest`);
  }
}

function pinnedAsrtRunner(arch) {
  const packageName = '@anthropic-ai/sandbox-runtime';
  const rootPackage = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const asrtVersion = rootPackage.dependencies?.[packageName];
  if (typeof asrtVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(asrtVersion)) {
    throw new Error(`${packageName} must be pinned to an exact release version`);
  }
  const asrtRoot = path.join(root, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
  const installed = JSON.parse(readFileSync(path.join(asrtRoot, 'package.json'), 'utf8'));
  if (installed.version !== asrtVersion) {
    throw new Error(
      `${packageName} ${String(installed.version)} does not match pinned version ${asrtVersion}`,
    );
  }
  const asrtRunnerPath = path.join(asrtRoot, 'vendor', 'srt-win', arch, 'srt-win.exe');
  if (!existsSync(asrtRunnerPath)) {
    throw new Error(`Missing pinned ASRT runner: ${asrtRunnerPath}`);
  }
  return { asrtRunnerPath, asrtVersion };
}

const targetArgs = rustTarget === undefined ? [] : ['--target', rustTarget];
if (!usePrebuiltLinuxText) {
  runCargo(textCrate, ['build', '--release', '--locked', ...targetArgs]);
}
if (process.platform === 'win32') {
  if (targetArch !== process.arch) {
    throw new Error('Windows shell sandbox artifacts must be built on their target architecture.');
  }
  // The elevated setup session trusts only this runner image, never the caller's hash.
  const { asrtRunnerPath } = pinnedAsrtRunner(targetArch);
  runCargo(shellCrate, ['build', '--release', '--locked'], {
    KODAX_ASRT_RUNNER_SHA256: sha256(asrtRunnerPath),
    KODAX_PRODUCT_VERSION: productVersion,
  });
}

const output = path.join(root, 'dist', 'native', `${process.platform}-${targetArch}`);
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });

const textOutput = path.join(
  output,
  process.platform === 'win32'
    ? 'kodax-windows-text-transaction.node'
    : 'kodax-text-transaction.node',
);
const textLibrary = process.platform === 'win32'
  ? 'kodax_windows_text_transaction.dll'
  : process.platform === 'darwin'
    ? 'libkodax_windows_text_transaction.dylib'
    : 'libkodax_windows_text_transaction.so';
const textTargetDirectory = usePrebuiltLinuxText ? 'target-manylinux-2.17' : 'target';
copyFileSync(
  path.join(
    textCrate,
    textTargetDirectory,
    ...(rustTarget === undefined ? [] : [rustTarget]),
    'release',
    textLibrary,
  ),
  textOutput,
);
const apacheLicenseOutput = path.join(output, 'LICENSE-APACHE.txt');
copyFileSync(path.join(textCrate, 'LICENSE-APACHE'), apacheLicenseOutput);

const manifest = {
  version: 1,
  platform: process.platform,
  arch: targetArch,
  textTransaction: {
    file: path.basename(textOutput),
    protocol: 5,
    sha256: sha256(textOutput),
  },
  legal: [{
    file: path.basename(apacheLicenseOutput),
    sha256: sha256(apacheLicenseOutput),
  }],
};
if (process.platform === 'win32') {
  const shellOutput = path.join(output, 'kodax-windows-sandbox.exe');
  copyFileSync(
    path.join(shellCrate, 'target', 'release', 'kodax-windows-sandbox.exe'),
    shellOutput,
  );
  assertWindowsImageMetadata(shellOutput);
  manifest.shellSandbox = {
    file: path.basename(shellOutput),
    protocol: 10,
    sha256: sha256(shellOutput),
  };
  const { asrtRunnerPath, asrtVersion } = pinnedAsrtRunner(targetArch);
  manifest.asrtRunner = {
    file: 'srt-win.exe',
    version: asrtVersion,
    sha256: sha256(asrtRunnerPath),
  };
  const noticeOutput = path.join(output, 'NOTICE-windows-sandbox.txt');
  copyFileSync(path.join(shellCrate, 'NOTICE'), noticeOutput);
  manifest.legal.push({
    file: path.basename(noticeOutput),
    sha256: sha256(noticeOutput),
  });
}
writeFileSync(
  path.join(output, 'manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
  'utf8',
);
process.stdout.write(`[build-native] staged ${path.relative(root, output)}\n`);
