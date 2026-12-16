import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
const ALLOWED_LOCK_REGISTRIES = [
  'https://registry.npmjs.org/',
  'https://registry.npmmirror.com/',
];
const DISALLOWED_DEP_SPEC = /^(?:git(?:\+[^:]+)?:|https?:|github:|gitlab:|bitbucket:|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.*)?$)/i;

function readJson(relativePath) {
  return JSON.parse(readFileSync(path.join(ROOT, relativePath), 'utf8'));
}

function readWorkflow(name) {
  const filePath = path.join(ROOT, '.github', 'workflows', name);
  const raw = readFileSync(filePath, 'utf8');
  return { raw, parsed: parse(raw) };
}

function workspaceManifestPaths() {
  const manifests = ['package.json'];
  for (const dir of readdirSync(path.join(ROOT, 'packages'))) {
    const candidate = path.join('packages', dir, 'package.json');
    if (existsSync(path.join(ROOT, candidate))) manifests.push(candidate);
  }
  return manifests;
}

function packageNameFromLockKey(key) {
  const marker = 'node_modules/';
  const index = key.lastIndexOf(marker);
  return index === -1 ? key : key.slice(index + marker.length);
}

test('workspace manifests declare no install lifecycle scripts and no Git/remote dependency specs', () => {
  for (const manifestPath of workspaceManifestPaths()) {
    const pkg = readJson(manifestPath);
    const scripts = pkg.scripts ?? {};
    for (const lifecycle of INSTALL_LIFECYCLE_SCRIPTS) {
      assert.equal(
        Object.hasOwn(scripts, lifecycle),
        false,
        `${manifestPath} must not declare install lifecycle script "${lifecycle}"`,
      );
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dep, spec] of Object.entries(pkg[field] ?? {})) {
        assert.equal(
          typeof spec === 'string' && DISALLOWED_DEP_SPEC.test(spec.trim()),
          false,
          `${manifestPath}#${field}.${dep} uses a disallowed Git or remote spec: ${JSON.stringify(spec)}`,
        );
      }
    }
  }
});

test('root allowScripts explicitly denies every lockfile install script with no approvals or wildcards', () => {
  const pkg = readJson('package.json');
  const policy = pkg.allowScripts;
  assert.ok(policy && typeof policy === 'object' && !Array.isArray(policy), 'package.json must define an allowScripts policy object');
  const entries = Object.entries(policy);
  assert.ok(entries.length > 0, 'package.json#allowScripts must explicitly record reviewed denied packages');

  for (const [key, value] of entries) {
    assert.equal(key.includes('*'), false, `package.json#allowScripts must not use wildcards: ${key}`);
    assert.equal(value, false, `package.json#allowScripts[${JSON.stringify(key)}] must be false (no approved install scripts)`);
  }

  const lock = readJson('package-lock.json');
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (entry?.hasInstallScript) {
      const name = packageNameFromLockKey(key);
      const exactKey = typeof entry.version === 'string' ? `${name}@${entry.version}` : name;
      assert.equal(
        policy[name] === false || policy[exactKey] === false,
        true,
        `Lockfile package ${exactKey} (${key}) has an install script not explicitly denied in package.json#allowScripts`,
      );
    }
    if (typeof entry?.resolved === 'string' && entry.resolved.includes('://')) {
      assert.equal(
        ALLOWED_LOCK_REGISTRIES.some((prefix) => entry.resolved.startsWith(prefix)),
        true,
        `package-lock.json entry ${key} resolves from an unreviewed non-registry URL: ${entry.resolved}`,
      );
    }
  }
});

test('.npmrc does not enable install scripts or broad Git/remote exceptions', () => {
  const npmrcPath = path.join(ROOT, '.npmrc');
  if (!existsSync(npmrcPath)) return;
  const lines = readFileSync(npmrcPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith(';'));
  for (const line of lines) {
    assert.doesNotMatch(line, /^ignore-scripts\s*=\s*false$/i, '.npmrc must not set ignore-scripts=false');
    assert.doesNotMatch(line, /^allow-git\s*=/i, '.npmrc must not set allow-git');
    assert.doesNotMatch(line, /^allow-remote\s*=/i, '.npmrc must not set allow-remote');
    assert.doesNotMatch(line, /dangerously-allow-all-scripts/i, '.npmrc must not allow all scripts');
  }
});

test('CI and Release workflows disable dependency install scripts on every npm ci and include an npm 12 gate', () => {
  for (const name of ['ci.yml', 'release.yml']) {
    const { raw, parsed } = readWorkflow(name);
    assert.doesNotMatch(raw, /--dangerously-allow-all-scripts/i, `${name} must not pass --dangerously-allow-all-scripts`);
    assert.doesNotMatch(raw, /--allow-git(?:=|\s+)all\b/i, `${name} must not pass --allow-git=all`);
    assert.doesNotMatch(raw, /--allow-remote(?:=|\s+)all\b/i, `${name} must not pass --allow-remote=all`);

    let npmCiCount = 0;
    for (const [jobId, job] of Object.entries(parsed.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        if (typeof step?.run !== 'string') continue;
        for (const line of step.run.split(/\r?\n/)) {
          if (!/\bnpm\s+ci\b/.test(line)) continue;
          npmCiCount += 1;
          assert.match(
            line,
            /\bnpm\s+ci\b[^\n]*--ignore-scripts\b/,
            `${name} job "${jobId}" step "${step.name ?? '(unnamed)'}" runs npm ci without --ignore-scripts`,
          );
        }
      }
    }
    assert.ok(npmCiCount > 0, `${name} should contain at least one npm ci command`);
  }

  const { parsed: ci } = readWorkflow('ci.yml');
  const npm12Job = ci.jobs?.['npm-12-compat'];
  assert.ok(npm12Job, 'ci.yml must define an npm-12-compat job');
  assert.ok((npm12Job['timeout-minutes'] ?? 0) > 0, 'npm-12-compat job must set timeout-minutes');
  const allRuns = (npm12Job.steps ?? []).map((step) => step?.run ?? '').join('\n');
  assert.match(allRuns, /npm@12/, 'npm-12-compat job must install npm@12');
  assert.match(allRuns, /npm approve-scripts --allow-scripts-pending/, 'npm-12-compat job must assert empty pending install scripts');
  assert.match(allRuns, /scripts\/release\.mjs --skip-build --pack-only/, 'npm-12-compat job must pack the tarball via scripts/release.mjs');
  assert.match(allRuns, /npm install[^\n]*--ignore-scripts/, 'npm-12-compat job must test clean consumer install with --ignore-scripts');
  assert.match(allRuns, /createKodaXHost/, 'npm-12-compat consumer smoke must verify v2 createKodaXHost export');
  assert.doesNotMatch(allRuns, /createKodaXRuntime/, 'npm-12-compat consumer smoke must not import removed createKodaXRuntime');
  const electronStress = (ci.jobs?.['packaged-electron-daemon']?.steps ?? [])
    .find((step) => step?.name === 'Multi-session Host latency and Script journal regression');
  assert.ok(electronStress, 'packaged-electron-daemon must keep the multi-session stress regression step');
  assert.equal(electronStress.if, undefined, 'non-matrix packaged-electron-daemon step must not guard on matrix.gates');
});

test('OIDC npm publication permissions and guards are strictly job-scoped and tokenless', () => {
  const { parsed: ci } = readWorkflow('ci.yml');
  assert.notEqual(ci.permissions?.['id-token'], 'write', 'ci.yml must not request top-level id-token: write');
  for (const [jobId, job] of Object.entries(ci.jobs ?? {})) {
    assert.notEqual(job?.permissions?.['id-token'], 'write', `ci.yml job "${jobId}" must not request id-token: write`);
  }

  const { parsed: release } = readWorkflow('release.yml');
  assert.notEqual(release.permissions?.['id-token'], 'write', 'release.yml must not request top-level id-token: write');
  for (const [jobId, job] of Object.entries(release.jobs ?? {})) {
    if (jobId === 'publish-npm') continue;
    assert.notEqual(job?.permissions?.['id-token'], 'write', `release.yml job "${jobId}" must not request id-token: write`);
  }

  const publishJob = release.jobs?.['publish-npm'];
  assert.ok(publishJob, 'release.yml must define a publish-npm job');
  assert.deepEqual(publishJob.permissions, { contents: 'read', 'id-token': 'write' });
  const needs = Array.isArray(publishJob.needs) ? publishJob.needs : [publishJob.needs];
  assert.equal(needs.includes('release'), true, 'publish-npm must wait for the release job');
  assert.equal(
    publishJob.if,
    "(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v'))"
    + " || (github.event_name == 'workflow_dispatch' && github.event.inputs.release_tag != '')",
  );

  const serializedPublish = JSON.stringify(publishJob);
  assert.doesNotMatch(serializedPublish, /NPM_TOKEN|NODE_AUTH_TOKEN/, 'publish-npm must never reference NPM_TOKEN or NODE_AUTH_TOKEN');
  assert.doesNotMatch(serializedPublish, /--otp\b/, 'publish-npm must never pass --otp');
  assert.doesNotMatch(serializedPublish, /registry-url/, 'publish-npm must not let setup-node inject an authToken stub into .npmrc');

  const publishRuns = (publishJob.steps ?? []).map((step) => step?.run ?? '').join('\n');
  assert.match(publishRuns, /node scripts\/release\.mjs[^\n]*--provenance/, 'publish-npm must publish via scripts/release.mjs --provenance');
  assert.match(publishRuns, /--expected-tag=/, 'publish-npm must verify tag/version equality via --expected-tag');
  assert.match(publishRuns, /--tarball-dir=/, 'publish-npm must publish the verified npm-package artifact via --tarball-dir');
  assert.match(publishRuns, /npm audit signatures/, 'publish-npm must verify published signatures/provenance after publish');
  assert.match(publishRuns, /createKodaXHost/, 'publish-npm consumer smoke must verify v2 createKodaXHost export');
  assert.doesNotMatch(publishRuns, /createKodaXRuntime/, 'publish-npm consumer smoke must not import removed createKodaXRuntime');
});
