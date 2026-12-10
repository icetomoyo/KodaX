import { existsSync, readdirSync } from 'node:fs';

/** Source revisions recorded by the Runtime fixtures, including older single-file checkouts. */
export function runtimeSourceFiles(): string[] {
  const entry = 'src/sdk-runtime.ts';
  const directory = new URL('../src/runtime/', import.meta.url);
  if (!existsSync(directory)) return [entry];
  return [entry, ...readdirSync(directory, { withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.ts') && !file.name.endsWith('.test.ts'))
    .map(file => `src/runtime/${file.name}`)
    .sort()];
}
