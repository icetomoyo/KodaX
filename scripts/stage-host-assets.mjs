import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { prepareAsrtWfp } from './prepare-asrt-wfp.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(repo, 'packages/host/dist');
const vendor = path.join(dist, 'node_modules');

function stageNative() {
  const source = path.join(repo, 'dist/native');
  const platform = process.platform + '-' + (process.env.KODAX_NATIVE_TARGET_ARCH ?? process.arch);
  // Release jobs have already collected every supported platform here.
  if (!existsSync(path.join(source, platform, 'manifest.json'))) {
    execFileSync(process.execPath, [path.join(repo, 'scripts/build-native.mjs')], { stdio: 'inherit' });
  }
  const destination = path.join(dist, 'native');
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true, dereference: true });
}

async function publishSandboxRuntime(source) {
  // A temporary Windows file lock can delay publishing the staged directory.
  for (let retry = 0; ; retry++) {
    try {
      renameSync(source, vendor);
      return;
    } catch (error) {
      const transientLock = ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code);
      if (process.platform !== 'win32' || retry >= 4 || !transientLock) throw error;
      await delay(50 * 2 ** retry);
    }
  }
}

async function stageSandboxRuntime() {
  // npm excludes peers from bundleDependencies. Reuse the product SDK's npm
  // inventory to ship the same ASRT files, transitive packages and licenses.
  const inventory = execFileSync(process.execPath, [process.env.npm_execpath,
    'pack', '--dry-run', '--json', '--ignore-scripts', '--workspaces=false'], {
    cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  const [{ files }] = JSON.parse(inventory);
  const staging = mkdtempSync(path.join(dist, '.pack-host-'));
  try {
    for (const file of files) {
      if (!file.path.startsWith('node_modules/')) continue;
      if (file.path.split('/').includes('..')) throw new Error('Invalid bundled dependency path: ' + file.path);
      const destination = path.join(staging, file.path);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(path.join(repo, file.path), destination);
    }
    prepareAsrtWfp(path.join(staging, 'node_modules/@anthropic-ai/sandbox-runtime/package.json'));
    rmSync(vendor, { recursive: true, force: true });
    await publishSandboxRuntime(path.join(staging, 'node_modules'));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv.includes('--clean')) {
  // Workspace imports should continue to resolve the common dependency after packing.
  rmSync(vendor, { recursive: true, force: true });
} else {
  stageNative();
  await stageSandboxRuntime();
}
