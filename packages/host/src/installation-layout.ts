import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Host workspace modules share the checkout's CLI and native assets. Installed bundles carry their own. */
export function hostWorkspaceRoot(moduleUrl: string): string | undefined {
  const directory = path.dirname(fileURLToPath(moduleUrl));
  const host = path.dirname(directory);
  const packages = path.dirname(host);
  if (['src', 'dist'].includes(path.basename(directory))
    && path.basename(host) === 'host' && path.basename(packages) === 'packages') return path.dirname(packages);
  return undefined;
}

export function hostAssetDirectory(moduleUrl: string): string {
  const root = hostWorkspaceRoot(moduleUrl);
  return root ? path.join(root, 'dist') : path.dirname(fileURLToPath(moduleUrl));
}
