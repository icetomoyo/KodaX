import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('checks eager runtime imports across workspace exports and ignores erased and deferred edges', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'kodax-cycles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['one', 'two']) {
    const dir = path.join(root, 'packages', name);
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, exports: { './entry': { import: './dist/index.js' } } }));
  }
  const one = path.join(root, 'packages/one/src/index.ts');
  const two = path.join(root, 'packages/two/src/index.ts');
  const check = () => spawnSync(process.execPath, [path.resolve('scripts/check-workspace-cycles.mjs')], { cwd: root, encoding: 'utf8' });
  writeFileSync(one, "export { value } from 'two/entry';");
  writeFileSync(two, "import type { value as X } from 'one/entry'; export const value = () => import('one/entry');");
  assert.equal(check().status, 0);
  writeFileSync(two, "export const value = (() => require('one/entry'))();");
  const cycle = check();
  assert.equal(cycle.status, 1);
  assert.match(cycle.stdout + cycle.stderr, /packages\/one\/src\/index\.ts/);
  assert.match(cycle.stdout + cycle.stderr, /packages\/two\/src\/index\.ts/);
});
