import { existsSync, readdirSync } from 'node:fs';

/** Source revisions recorded by the Runtime fixtures, including older single-file checkouts. */
export function runtimeSourceFiles(): string[] {
  const entry = 'src/sdk-runtime.ts';
  const root = existsSync(new URL('../packages/host/src/runtime/', import.meta.url)) ? 'packages/host/src' : 'src';
  const directory = new URL('../' + root + '/runtime/', import.meta.url);
  if (!existsSync(directory)) return [entry];
  const entries = root === 'src' ? [entry] : [entry, root + '/embedded-runtime.ts'];
  return [...entries, ...readdirSync(directory, { withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.ts') && !file.name.endsWith('.test.ts'))
    .map(file => `${root}/runtime/${file.name}`)
    .sort()];
}
