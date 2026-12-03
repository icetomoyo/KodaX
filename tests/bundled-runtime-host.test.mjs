import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const runtimeUrl = new URL('../dist/sdk-runtime.js', import.meta.url).href;
// Reports every terminal UI package the process asks for, from the loader thread.
const hooks = `
const UI = new Set(['ink', 'react', 'react-reconciler', 'ink-spinner', 'ink-text-input']);
export async function resolve(specifier, context, next) {
  const name = specifier.split('/')[0];
  if (UI.has(name)) process.stderr.write('ui-import ' + specifier + '\\n');
  return next(specifier, context);
}`;
const program = `
import { register } from 'node:module';
import { randomUUID } from 'node:crypto';
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hooks)}));
const { createKodaXHost } = await import(${JSON.stringify(runtimeUrl)});
const host = await createKodaXHost({ home: process.env.FIXTURE_HOME });
const client = await host.connect({ client: { name: 'bundled-runtime-host', version: '1.0.0' } });
const { session } = await client.call('session.create', { requestId: randomUUID(), title: 'Bundled', projectRoot: process.env.FIXTURE_HOME });
const { items } = await client.call('session.list', {});
client.close();
await host.close();
process.stdout.write(JSON.stringify({ created: session.id, listed: items.map(item => item.id) }));
`;

test('the bundled runtime entry runs a Host in this process without loading the terminal UI', { timeout: 120_000 }, async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-bundled-host-')));
  const home = path.join(root, '.kodax');
  try {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      env: { ...process.env, FIXTURE_HOME: home, KODAX_TRACING: '0' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.deepEqual(result.listed, [result.created]);
    assert.deepEqual(stderr.split('\n').filter(line => line.startsWith('ui-import ')), []);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
