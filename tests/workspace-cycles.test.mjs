import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('detects inline import types without treating deferred value imports as static', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'kodax-inline-cycles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'packages/coding');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@kodax-ai/coding' }));
  writeFileSync(path.join(dir, 'src/types.ts'), "export interface Context { run: import('./tool.js').Run }");
  const tool = path.join(dir, 'src/tool.ts');
  const check = () => spawnSync(process.execPath, [path.resolve('scripts/check-workspace-cycles.mjs')], { cwd: root, encoding: 'utf8' });
  writeFileSync(tool, "import type { Context } from './types.js'; export type Run = (ctx: Context) => void;");
  const cycle = check();
  assert.equal(cycle.status, 1);
  assert.match(cycle.stderr, /\[static\/type\]/);
  writeFileSync(tool, "export const load = () => import('./types.js');");
  assert.equal(check().status, 0);
});

test('checks manifest and eager import cycles across workspace and published SDK entries', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'kodax-cycles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['one', 'two']) {
    const dir = path.join(root, 'packages', name);
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, exports: { './*': { import: './dist/*.js' } } }));
  }
  const one = path.join(root, 'packages/one/src/index.ts');
  const two = path.join(root, 'packages/two/src/index.ts');
  const check = () => spawnSync(process.execPath, [path.resolve('scripts/check-workspace-cycles.mjs')], { cwd: root, encoding: 'utf8' });
  writeFileSync(one, "export { value } from 'two/index';");
  writeFileSync(two, "import type { value as X } from 'one/index'; export const value = () => import('one/index');");
  assert.equal(check().status, 0);
  writeFileSync(two, "export const value = (() => require('one/index'))();");
  const cycle = check();
  assert.equal(cycle.status, 1);
  assert.match(cycle.stdout + cycle.stderr, /packages\/one\/src\/index\.ts/);
  assert.match(cycle.stdout + cycle.stderr, /packages\/two\/src\/index\.ts/);

  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: '@kodax-ai/kodax', exports: { './client': { import: './dist/sdk-client.js', types: './dist/sdk-client.d.ts' } },
  }));
  writeFileSync(path.join(root, 'src/sdk-client.ts'), "export { value } from 'one/index';");
  writeFileSync(two, "export { value } from '@kodax-ai/kodax/client';");
  const rootCycle = check();
  assert.equal(rootCycle.status, 1);
  assert.match(rootCycle.stderr, /src\/sdk-client\.ts/);

  writeFileSync(one, '');
  writeFileSync(two, '');
  for (const [name, dependency] of [['one', 'two'], ['two', 'one']]) {
    writeFileSync(path.join(root, 'packages', name, 'package.json'), JSON.stringify({
      name, dependencies: { [dependency]: '*' },
    }));
  }
  const declaredCycle = check();
  assert.equal(declaredCycle.status, 1);
  assert.match(declaredCycle.stderr, /one -> two -> one|two -> one -> two/);
});

test('keeps the Host and its dependencies independent of the terminal and root SDK', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'kodax-host-layers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['host', 'coding', 'repl']) {
    const dir = path.join(root, 'packages', name);
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: '@kodax-ai/' + name, main: './dist/index.js',
    }));
    writeFileSync(path.join(dir, 'src/index.ts'), 'export type Config = string;');
  }
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/sdk-repl.ts'), "export * from '@kodax-ai/repl';");
  const host = path.join(root, 'packages/host/src/index.ts');
  const coding = path.join(root, 'packages/coding/src/index.ts');
  const check = () => spawnSync(process.execPath, [path.resolve('scripts/check-workspace-cycles.mjs')], {
    cwd: root, encoding: 'utf8',
  });
  for (const source of [
    "export * from '@kodax-ai/repl';",
    "export type { Config } from '@kodax-ai/repl';",
    "export const load = () => import('@kodax-ai/kodax/repl');",
    "export * from '../../../src/sdk-repl.js';",
  ]) {
    writeFileSync(host, source);
    const result = check();
    assert.equal(result.status, 1, source);
    assert.match(result.stderr, /host.*(?:repl|root)/i);
  }
  writeFileSync(host, "export * from '@kodax-ai/coding';");
  assert.equal(check().status, 0);
  writeFileSync(coding, "export const load = () => require('@kodax-ai/repl');");
  assert.equal(check().status, 1);
  writeFileSync(coding, '');
  writeFileSync(path.join(root, 'packages/host/package.json'), JSON.stringify({
    name: '@kodax-ai/host', dependencies: { '@kodax-ai/repl': '*' },
  }));
  assert.equal(check().status, 1);
});
