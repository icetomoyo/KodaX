import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { auditRuntimeTarball } from '../scripts/audit-runtime-tarball.mjs';

const exec = promisify(execFile);
const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const required = ['provider-capabilities.json', 'manual-topics.json', 'static-text.json', 'windows-native-scripts.json', 'windows-effect-job-programs.json', 'generated-config-templates.json'];

test('Host protocol JSON exports resolve to the exact source bytes', async () => {
  for (const kind of ['contract', 'conformance']) {
    const file = `host-protocol.${kind}.json`;
    const url = import.meta.resolve(`@kodax-ai/kodax/protocol/${kind}.json`);
    assert.equal(url, new URL('../dist/' + file, import.meta.url).href);
    const source = await readFile(new URL('../packages/host/src/host-protocol/' + file, import.meta.url));
    assert.ok(source.equals(await readFile(new URL(url))), `Built ${file} differs from source`);
  }
});

test('the npm tarball audit rejects a misdirected Host protocol export', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-protocol-'));
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    pkg.exports['./protocol/contract.json'] = './dist/host-protocol.conformance.json';
    const builtin = path.join(root, 'package/dist/builtin/visual-review');
    await mkdir(builtin, { recursive: true });
    await writeFile(path.join(builtin, 'SKILL.md'), 'fixture');
    await writeFile(path.join(root, 'package/package.json'), JSON.stringify(pkg));
    await exec('tar', ['-czf', 'broken.tgz', 'package'], { cwd: root, windowsHide: true });
    assert.throws(() => auditRuntimeTarball(path.join(root, 'broken.tgz')), /invalid.*protocol\/contract.json/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the actual npm pack inventory includes runtime data sidecars and lazy history modules', async () => {
  const npm = [process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.join(path.dirname(path.dirname(process.execPath)), 'lib/node_modules/npm/bin/npm-cli.js'),
  ].find(candidate => candidate?.endsWith('npm-cli.js') && existsSync(candidate));
  assert.ok(npm, 'Cannot locate npm CLI for package inventory verification.');
  const packed = await exec(process.execPath, [npm, 'pack', '--dry-run', '--ignore-scripts', '--json'],
    { cwd: path.resolve(import.meta.dirname, '..'), windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  const [manifest] = JSON.parse(packed.stdout);
  const files = new Set(manifest.files.map(entry => entry.path));
  for (const name of [...required, 'host-protocol.contract.json', 'host-protocol.conformance.json', 'client-history.js', 'history-turn.js', 'acp_server.js', 'integration-cli.js', 'sdk-a2a.js', 'host-rpc-protocol.js']) {
    assert.ok(files.has(`dist/${name}`), `npm package omitted ${name}`);
  }
});

test('the real tar release inventory includes every runtime data sidecar', async () => {
  const names = workflow.match(/sidecars=\(([\s\S]*?)\n\s*\)/)?.[1].trim().split(/\s+/);
  assert.ok(names);
  await verifyArchive(names, false);
});

test('the real Windows zip release inventory includes every runtime data sidecar', { skip: process.platform !== 'win32' }, async () => {
  const names = workflow.match(/Compress-Archive -Path ([\w.,/-]+) -DestinationPath/)?.[1].split(',');
  assert.ok(names);
  await verifyArchive(names, true);
});

async function verifyArchive(names, zip) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-release-sidecars-'));
  try {
    for (const name of new Set([...names, ...required])) {
      assert.match(name, /^[\w.-]+$/);
      if (path.extname(name)) await writeFile(path.join(root, name), 'inert release fixture');
      else { await mkdir(path.join(root, name)); await writeFile(path.join(root, name, 'fixture.txt'), 'inert fixture'); }
    }
    let entries;
    if (zip) {
      const script = '$items=$env:KODAX_RELEASE_FIXTURE_ITEMS.Split(","); Compress-Archive -LiteralPath $items -DestinationPath fixture.zip -Force; Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::OpenRead((Join-Path (Get-Location) "fixture.zip")); try { $zip.Entries | ForEach-Object { $_.FullName } } finally { $zip.Dispose() }';
      entries = (await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { cwd: root, windowsHide: true, env: { ...process.env, KODAX_RELEASE_FIXTURE_ITEMS: names.join(',') } })).stdout.split(/\r?\n/);
    } else {
      await exec('tar', ['-czf', 'fixture.tar.gz', ...names], { cwd: root, windowsHide: true });
      entries = (await exec('tar', ['-tf', 'fixture.tar.gz'], { cwd: root, windowsHide: true })).stdout.split(/\r?\n/);
    }
    for (const name of required) assert.ok(entries.includes(name), `Release archive omitted ${name}`);
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
}
