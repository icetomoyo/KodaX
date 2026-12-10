import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const npmCli = [
  process.env.npm_execpath,
  path.resolve(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
].find(file => file && existsSync(file));

test('the installed Host loads native bindings, serves a client and reads image attachments with its declared packages', { timeout: 120_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-packed-host-'));
  try {
    assert.ok(npmCli, 'npm CLI is required to pack the Host workspace');
    const env = { ...process.env };
    const lock = path.join(root, 'simulated-pack-lock');
    if (process.platform === 'win32') {
      const preload = new URL('./fixtures/host-pack-lock.mjs', import.meta.url).href;
      env.NODE_OPTIONS = [env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
      env.KODAX_TEST_HOST_PACK_LOCK = lock;
    }
    const packed = await run(process.execPath, [npmCli, 'pack', '--workspace=@kodax-ai/host', '--json', '--pack-destination', root],
      { cwd: repo, env, maxBuffer: 8 * 1024 * 1024 });
    if (process.platform === 'win32') assert.equal(await fs.readFile(lock, 'utf8'), 'EPERM');
    const [{ filename, files }] = JSON.parse(packed.stdout);
    // A consuming monorepo can have a packages/host directory without the product CLI.
    const packageRoot = path.join(root, 'packages/host');
    await fs.mkdir(packageRoot, { recursive: true });
    await run('tar', ['-xf', filename, '-C', 'packages/host', '--strip-components=1'], { cwd: root });
    const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    const paths = new Set(files.map(file => './' + file.path));
    for (const target of Object.values(manifest.exports)) {
      if (target.import.includes('*')) {
        const matches = [...paths].filter(file => file.startsWith(target.import.split('*')[0]) && file.endsWith('.js') && !file.includes('/node_modules/'));
        assert.ok(matches.length > 0);
        for (const match of matches) assert.ok(paths.has(match.slice(0, -3) + '.d.ts'), match);
      } else {
        assert.ok(paths.has(target.import), target.import);
        assert.ok(paths.has(target.types), target.types);
      }
    }
    assert.ok(paths.has('./dist/node_modules/@anthropic-ai/sandbox-runtime/LICENSE'));
    await assert.rejects(fs.access(path.join(repo, 'packages/host/dist/node_modules/@anthropic-ai/sandbox-runtime')));
    // Match a non-hoisted installation. Only direct dependencies and peers are visible to Host.
    const modules = path.join(root, 'node_modules');
    for (const name of [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies), manifest.name]) {
      const link = path.join(modules, name);
      await fs.mkdir(path.dirname(link), { recursive: true });
      const source = name === manifest.name ? packageRoot : await fs.realpath(path.join(repo, 'node_modules', name));
      await fs.symlink(source, link, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const hostEntry = path.join(packageRoot, 'dist/kodax-host.js');
    assert.equal(createRequire(hostEntry).resolve('@anthropic-ai/sandbox-runtime/package.json'),
      path.join(packageRoot, 'dist/node_modules/@anthropic-ai/sandbox-runtime/package.json'));
    await run(process.execPath, ['--test', path.join(repo, 'tests/asrt-wfp-probe.test.mjs')], {
      cwd: root, env: { ...process.env, KODAX_TEST_ASRT_PARENT: hostEntry },
    });
    await fs.copyFile(path.join(repo, 'tests/fixtures/images/valid-png.png'), path.join(root, 'image.png'));
    await fs.writeFile(path.join(root, 'consume.mjs'), `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import { createKodaXHost } from '@kodax-ai/host';
      import { readItemImage } from '@kodax-ai/host/internal/session-view-image';
      await Promise.all(['host-client','host-protocol','headless'].map(key => import('@kodax-ai/host/' + key)));
      const { probeTrustedTextNativeBinding, TRUSTED_TEXT_TRANSACTION_PROTOCOL } = await import('@kodax-ai/host/internal/windows-text-transaction');
      assert.deepEqual(probeTrustedTextNativeBinding(), { ready: true, protocol: TRUSTED_TEXT_TRANSACTION_PROTOCOL });
      if (process.platform === 'win32') {
        const { resolveWindowsSandboxV2Executable } = await import('@kodax-ai/host/internal/windows-sandbox-v2');
        const { path: executable } = resolveWindowsSandboxV2Executable({ provision: false });
        assert.equal(path.dirname(executable), path.resolve('packages/host/dist/native', process.platform + '-' + process.arch));
      }
      const image = await readItemImage({ attachments: [{path: 'image.png'}] }, { attachmentIndex: 0 });
      assert.deepEqual([image.mediaType, image.width, image.height], ['image/png', 160, 46]);
      const host = await createKodaXHost({ home: path.resolve('home') });
      try {
        const client = await host.connect({ client: { name: 'packed-host-test', version: '1' } });
        try { await client.call('session.list', {}); } finally { await client.close(); }
      } finally { await host.close(); }
    `);
    await run(process.execPath, ['consume.mjs'], { cwd: root, env: { ...process.env, KODAX_BUNDLED: 'false' }, timeout: 60_000 });
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
});
