import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sdkEntriesFromPackage } from './sdk-entrypoints.mjs';

test('builds every published JS and type entry from the same manifest', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const entries = sdkEntriesFromPackage(pkg);
  const modules = ['agent', 'llm', 'coding', 'media', 'repl', 'skills', 'mcp', 'session', 'client', 'browser', 'runtime', 'sandbox', 'a2a'];
  const artifacts = ['index', 'client', 'runtime', 'kodax'];
  const expected = {
    '.': 'index',
    ...Object.fromEntries(modules.map(name => ['./' + name, 'sdk-' + name])),
    ...Object.fromEntries(artifacts.map(name => [name === 'index' ? './artifacts' : './artifacts/' + name, 'artifacts/dist/' + name])),
  };
  const protocol = ['contract', 'conformance'];
  const data = protocol.map(name => `./protocol/${name}.json`);
  assert.deepEqual(Object.keys(pkg.exports).sort(), [...Object.keys(expected), ...data, './package.json'].sort());
  for (const name of protocol) {
    const file = `dist/host-protocol.${name}.json`;
    assert.equal(pkg.exports[`./protocol/${name}.json`], './' + file);
    assert.ok(pkg.files.includes(file));
  }
  for (const [subpath, name] of Object.entries(expected)) {
    assert.deepEqual(pkg.exports[subpath], { import: `./dist/${name}.js`, types: `./dist/${name}.d.ts` });
  }
  assert.deepEqual(Object.keys(entries).sort(), ['index', ...modules.map(name => 'sdk-' + name)].sort());
  assert.equal(entries['sdk-browser'], 'src/sdk-browser.ts');
  assert.equal(entries['sdk-runtime'], 'src/sdk-runtime-public.ts');
  for (const source of Object.values(entries)) assert.ok(readFileSync(new URL(`../${source}`, import.meta.url)).length > 0);
});

test('rejects type/JS drift and duplicate or escaping entry targets', () => {
  const valid = { types: './dist/sdk-client.d.ts', import: './dist/sdk-client.js' };
  for (const exports of [
    { './client': { ...valid, types: './dist/sdk-runtime.d.ts' } },
    { './client': valid, './second': valid },
    { './protocol/contract.json': './dist/host-protocol.conformance.json' },
    { './client': { ...valid, import: '../../other.js' } },
  ]) assert.throws(() => sdkEntriesFromPackage({ exports }), /Invalid or duplicate SDK export/);
});
