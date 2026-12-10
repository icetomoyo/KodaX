import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(repo, 'dist/native');
const destination = path.join(repo, 'packages/host/dist/native');
const platform = process.platform + '-' + (process.env.KODAX_NATIVE_TARGET_ARCH ?? process.arch);

// A local pack can build its own authority. Release jobs have already collected
// the verified artifacts for all supported platforms in the same directory.
if (!existsSync(path.join(source, platform, 'manifest.json'))) {
  execFileSync(process.execPath, [path.join(repo, 'scripts/build-native.mjs')], { stdio: 'inherit' });
}
rmSync(destination, { recursive: true, force: true });
cpSync(source, destination, { recursive: true, dereference: true });
