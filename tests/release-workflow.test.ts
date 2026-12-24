import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface WorkflowStep {
  readonly 'timeout-minutes'?: number;
  readonly name?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly uses?: string;
  readonly id?: string;
  readonly if?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, unknown>>;
}

interface WorkflowJob {
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly 'timeout-minutes'?: number;
  readonly name?: string;
  readonly 'runs-on'?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly strategy?: {
    readonly matrix?: {
      readonly include?: readonly Readonly<Record<string, unknown>>[];
    };
  };
  readonly steps?: readonly WorkflowStep[];
}

interface ReleaseWorkflow {
  readonly on?: Readonly<Record<string, unknown>>;
  readonly jobs?: Readonly<Record<string, WorkflowJob | undefined>>;
}

describe('GitHub release workflow', () => {
  it('builds candidates alongside CI but requires every gate before publishing', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    expect(workflow.jobs?.build?.needs).toBeUndefined();
    expect(workflow.jobs?.['npm-package']?.needs).toBe('build');
    expect(workflow.jobs?.release?.needs).toEqual(['ci', 'build', 'npm-package']);
    expect(workflow.jobs?.release?.if).toBe(
      "(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v'))"
      + " || (github.event_name == 'workflow_dispatch' && github.event.inputs.release_tag != '')",
    );
    expect(workflow.on?.push).toEqual({ tags: ['v*'] });
    const ci = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    expect(Object.keys(ci.on ?? {}).sort()).toEqual(['workflow_call', 'workflow_dispatch']);
  });

  it('publishes a dispatch release_tag from the same verified run without moving existing tags', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const dispatch = workflow.on?.workflow_dispatch as { inputs?: Record<string, { default?: string }> } | undefined;
    expect(dispatch?.inputs?.release_tag?.default).toBe('');

    const version = workflow.jobs?.build?.steps?.find(step => step.name === 'Determine version');
    expect(version?.env?.RELEASE_TAG).toBe('${{ github.event.inputs.release_tag }}');
    expect(version?.run).toContain('[ "$RELEASE_TAG" = "v$v" ]');
    expect(version?.run).toContain('[ "$TARGET" = "all" ]');

    const release = workflow.jobs?.release as (WorkflowJob & { env?: Record<string, string> }) | undefined;
    expect(release?.env?.RELEASE_TAG)
      .toBe("${{ github.event_name == 'push' && github.ref_name || github.event.inputs.release_tag }}");
    const steps = release?.steps ?? [];
    const guard = steps.findIndex(step => step.name === 'Refuse to move an existing tag');
    const publish = steps.findIndex(step => step.name === 'Create GitHub Release');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(publish);
    expect(steps[guard]?.run).toContain('git ls-remote --exit-code --tags origin "refs/tags/${RELEASE_TAG}"');
    expect(steps[publish]?.with?.tag_name).toBe('${{ env.RELEASE_TAG }}');
    expect(steps[publish]?.with?.target_commitish).toBe('${{ github.sha }}');
    expect(steps.find(step => step.id === 'notes')?.run).not.toContain('GITHUB_REF');

    // npm says why an OIDC token exchange failed only at this level.
    const publishNpm = workflow.jobs?.['publish-npm']?.steps
      ?.find(step => step.name === 'Publish verified universal tarball via OIDC Trusted Publishing');
    expect(publishNpm?.env?.npm_config_loglevel).toBe('verbose');

    // npm accepts a publish before it serves the version; that took 14 minutes once.
    const job = workflow.jobs?.['publish-npm'];
    const verify = job?.steps?.find(step => step.name === 'Verify published registry version, provenance, and consumer install');
    expect(verify?.run).toContain('sleep 30');
    expect(verify?.run).toContain('attempt ${attempt}/40)');
    expect(job?.['timeout-minutes']).toBeGreaterThanOrEqual(30);
  });

  it('fails archive checks before expensive Electron checks and bounds test processes', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const steps = workflow.jobs?.build?.steps ?? [];
    const gate = steps.findIndex(step => step.name === 'Offline work-mode archive gate');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(steps.findIndex(step => step.name === 'Bundled Provider credentials and daemon compaction'));
    expect(steps[gate]?.['timeout-minutes']).toBeLessThanOrEqual(5);
    for (const file of ['ci.yml', 'release.yml']) {
      const candidate = parse(readFileSync(resolve('.github/workflows', file), 'utf8')) as ReleaseWorkflow;
      for (const job of Object.values(candidate.jobs ?? {})) {
        if (!job?.steps) continue;
        expect(job['timeout-minutes'], `${file}: ${job.name}`).toBeGreaterThan(0);
        for (const step of job.steps.filter(step => step.run?.includes('npm run test:bundle'))) {
          expect(step['timeout-minutes']).toBeLessThanOrEqual(10);
        }
      }
    }
    // Per-test limits catch hangs; the step limit only bounds the whole suite.
    const scripts = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    const runs = scripts['test:bundle']?.split('&&') ?? [];
    expect(runs).toHaveLength(3);
    for (const run of runs.slice(0, 2)) expect(run).toContain('--test-timeout=180000');
    // The daemon help cases start the bundled CLI about sixty times; the Intel
    // macOS runner took three times longer for them in one dispatch than in another.
    expect(runs[2]).toContain('--test-timeout=420000 tests/bundled-daemon-help.test.mjs');
  });

  it('splits both Windows source tiers into two shards and runs the PTY gate once', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    const job = workflow.jobs?.['windows-source'];
    expect(job?.strategy?.matrix?.include).toEqual([
      { tier: 'portable', shard: '1/2' },
      { tier: 'portable', shard: '2/2' },
      { tier: 'system', shard: '1/2' },
      { tier: 'system', shard: '2/2' },
    ]);
    const steps = job?.steps ?? [];
    expect(steps.find(step => step.name === 'Windows recovery, credentials and permission contracts')?.run)
      .toBe("npm run test:windows -- ${{ matrix.shard && format('--shard={0}', matrix.shard) || '' }}");
    for (const name of ['Install isolated PTY acceptance tools', 'Windows real-terminal streaming history regression']) {
      expect(steps.find(step => step.name === name)?.if).toBe("matrix.tier == 'portable' && matrix.shard == '1/2'");
    }
  });

  it('runs the Node 22 unit and contract tiers beside the fast tier instead of after it', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    const job = workflow.jobs?.test;
    expect(job?.strategy?.matrix?.include).toEqual([
      { node: '22', suite: 'fast', gates: true },
      { node: '22', suite: 'unit' },
      { node: '24', suite: 'fast' },
    ]);
    const steps = job?.steps ?? [];
    const condition = (name: string) => steps.find(step => step.name === name)?.if;
    expect(condition('Fast tests')).toBe("matrix.suite == 'fast'");
    expect(condition('Unit tests')).toBe("matrix.suite == 'unit'");
    expect(condition('Contract tests')).toBe("matrix.suite == 'unit'");
    // Each Node version runs the bundle gate once, on its fast row.
    expect(condition('Bundled Provider credentials and daemon compaction')).toBe("matrix.suite == 'fast'");
  });

  it('runs the complete serial system suite on its own Node 22 runner', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    const system = workflow.jobs?.system;
    expect(system?.needs).toBeUndefined();
    expect(system?.steps?.find(step => step.uses === 'actions/setup-node@v6')?.with?.['node-version']).toBe('22');
    expect(system?.steps?.find(step => step.name === 'System tests')?.run)
      .toBe('npm run test:system -- --no-file-parallelism --maxWorkers=1');
    expect(workflow.jobs?.test?.steps?.some(step => step.name === 'System tests')).toBe(false);
    expect(Object.values(workflow.jobs ?? {}).flatMap(job => job?.steps ?? [])
      .filter(step => step.run?.includes('npm run test:system'))).toHaveLength(1);
  });

  it('checks modes and recovery from the actual archive on all five native release runners before upload', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const build = workflow.jobs?.build;
    expect(build?.strategy?.matrix?.include?.map(row => row.target)).toEqual([
      'win-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64',
    ]);
    const steps = build?.steps ?? [];
    const gate = steps.findIndex(step => step.name === 'Offline work-mode archive gate');
    expect(gate).toBeGreaterThan(steps.findIndex(step => step.name === 'Package archive'));
    expect(gate).toBeLessThan(steps.findIndex(step => step.name === 'Upload artifact'));
    expect(steps[gate]?.run).toBe('node --test tests/release-work-modes.test.mjs');
    expect(steps[gate]?.env?.KODAX_MODE_RELEASE_ARCHIVE).toBe('dist/release/${{ steps.package.outputs.archive_file }}');
    expect(steps[gate]?.if).toBe("steps.filter.outputs.skip == 'false' && matrix.smoke");
  });

  it('installs ripgrep on Intel macOS from the pinned official release in both workflows', () => {
    // Homebrew has built no Intel macOS bottle since September 2026: its formula
    // would compile ripgrep with LLVM and Rust from source and time out.
    const installs = ['ci.yml', 'release.yml'].map(file => {
      const workflow = parse(readFileSync(resolve('.github/workflows', file), 'utf8')) as ReleaseWorkflow;
      return Object.values(workflow.jobs ?? {}).flatMap(job => job?.steps ?? [])
        .filter(step => step.name === 'Install macOS sandbox dependencies');
    });
    for (const steps of installs) expect(steps).toHaveLength(1);
    const [ci, release] = installs.map(steps => steps[0]);
    expect(release?.run).toBe(ci?.run);
    for (const step of [ci, release]) expect(step?.shell).toBe('bash');
    expect(release?.run).toContain('if [ "$(uname -m)" != "x86_64" ]; then');
    expect(release?.run).toContain('brew install ripgrep socat');
    expect(release?.run).toContain('asset="ripgrep-16.0.0-x86_64-apple-darwin.tar.gz"');
    expect(release?.run).toContain('"https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/$asset"');
    expect(release?.run).toContain('aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa');
    expect(release?.run).toContain('| shasum -a 256 -c -');
    expect(release?.run).toContain('/usr/local/bin/rg');
    expect(release?.run).toMatch(/rg --version/);
  });

  it('delivers Artifact SDK subpaths inside the single core npm candidate', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const steps = workflow.jobs?.['npm-package']?.steps ?? [];
    const packIndex = steps.findIndex(step => step.name === 'Pack and audit universal npm package');
    const gateIndex = steps.findIndex(step => step.name === 'Installed Artifact SDK gate');
    const hashIndex = steps.findIndex(step => step.name === 'Hash npm package');
    expect(packIndex).toBeGreaterThan(-1);
    expect(steps[packIndex]?.run).toBe('node scripts/release.mjs --skip-build --pack-only');
    expect(gateIndex).toBeGreaterThan(packIndex);
    expect(steps[gateIndex]?.run).toBe('node --test tests/packed-artifacts.test.mjs');
    expect(hashIndex).toBeGreaterThan(gateIndex);
    expect(steps[hashIndex]?.run).toBe('sha256sum kodax-ai-kodax-*.tgz > kodax-ai-kodax-npm.sha256');
    const upload = steps.find(step => step.name === 'Upload universal npm package');
    expect(upload?.with?.path).not.toContain('kodax-ai-artifacts-');
    expect(steps.some(step => step.run?.includes('--artifacts'))).toBe(false);
  });

  it('stages both Host protocol files from the npm candidate and publishes their checksums', () => {
    const { jobs } = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const steps = jobs?.['npm-package']?.steps ?? [];
    const stage = steps.findIndex(step => step.name === 'Stage Host protocol assets');
    const upload = steps.findIndex(step => step.name === 'Upload universal npm package');
    expect(stage).toBeGreaterThan(steps.findIndex(step => step.name === 'Hash npm package'));
    expect(upload).toBeGreaterThan(stage);
    const script = steps[stage]?.run;
    expect(script).toContain('for kind in contract conformance');
    expect(script).toContain('tar -xOf kodax-ai-kodax-*.tgz "package/dist/$file"');
    expect(script).toContain('cmp "$asset" "packages/host/src/host-protocol/$file"');
    expect(script).toContain('sha256sum "$asset" > "$asset.sha256"');
    const paths = steps[upload]?.with?.path;
    expect(paths).toContain('kodax-host-protocol-*.json\n');
    expect(paths).toContain('kodax-host-protocol-*.json.sha256');
    const release = jobs?.release?.steps ?? [];
    const sums = release.findIndex(step => step.name === 'Aggregate SHA256SUMS');
    const publish = release.findIndex(step => step.name === 'Create GitHub Release');
    expect(publish).toBeGreaterThan(sums);
    expect(release[sums]?.run).toContain('sha256sum --check kodax-host-protocol-*.contract.json.sha256 kodax-host-protocol-*.conformance.json.sha256');
    expect(release[sums]?.run).toContain('for f in *.sha256');
    const files = release[publish]?.with?.files;
    expect(files).toContain('dist/release/kodax-host-protocol-*.json');
    expect(files).toContain('dist/release/*.sha256');
    expect(files).toContain('dist/release/SHA256SUMS');
  });

  it('publishes the exact Sidecar-audited npm tarball', () => {
    const source = readFileSync(resolve('scripts/release.mjs'), 'utf8');

    expect(source).toContain("import { auditRuntimeTarball } from './audit-runtime-tarball.mjs'");
    expect(source).toContain('auditRuntimeTarball(tarballPath, {');
    expect(source).toContain('package/dist/native/win32-x64/manifest.json');
    expect(source).toContain('package/dist/native/win32-x64/kodax-windows-text-transaction.node');
    expect(source).toContain('package/dist/native/win32-x64/kodax-windows-sandbox.exe');
    for (const platform of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
      expect(source).toContain(`package/dist/native/${platform}/manifest.json`);
      expect(source).toContain(`package/dist/native/${platform}/kodax-text-transaction.node`);
    }
    expect(source).toContain("'publish',");
    expect(source).toContain('tarballPath,');
  });

  it('publishes the CI-built universal tarball fetched from the GitHub Release', () => {
    const source = readFileSync(resolve('scripts/release.mjs'), 'utf8');

    expect(source).toContain('/releases/download/');
    expect(source).toContain('kodax-ai-kodax-npm.sha256');
    expect(source).toContain('sha256 checksum mismatch');
    expect(source).toContain('has no asset');
    expect(source).toContain('REQUIRED_NATIVE_TARBALL_ENTRIES');
  });

  it('downloads release assets through HTTPS_PROXY when one is configured', () => {
    const source = readFileSync(resolve('scripts/release.mjs'), 'utf8');

    expect(source).toContain('ProxyAgent');
    expect(source).toContain('HTTPS_PROXY');
    // undici must be imported lazily: proxy-free environments (CI) never
    // install it into the download path.
    expect(source).toContain("await import('undici')");
    // Network-layer failures must surface the underlying cause instead of a
    // bare "fetch failed".
    expect(source).toContain('failed at the network layer');
  });

  it('packs an unpublishable host-only test tarball when only the host authority exists', () => {
    const source = readFileSync(resolve('scripts/release.mjs'), 'utf8');

    expect(source).toContain('LOCAL TEST TARBALL');
    expect(source).toContain('hostNativeTarballEntries');
    expect(source).toContain('universalNativeAuthoritiesPresent');
    // The host-only branch must keep private:true: the publish toggle lives
    // only in the universal (CI) branch, so npm refuses the local tarball.
    const hostOnlyBranch = source.slice(
      source.indexOf('-- LOCAL TEST TARBALL'),
      source.indexOf('requiredEntries: hostNativeTarballEntries()'),
    );
    expect(hostOnlyBranch).not.toContain('toggleRootPackageJsonForPublish');
  });

  it('packages every runtime sidecar with the standalone binary', () => {
    const source = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    const workflow = parse(source) as ReleaseWorkflow;
    const packageScript = workflow.jobs?.build?.steps
      ?.find((step) => step.name === 'Package archive')
      ?.run;

    expect(packageScript).toBeTypeOf('string');
    for (const required of [
      'provider-capabilities.json',
      'semantic-worker.js',
      'constructed-handler-worker.js',
    ]) {
      expect(packageScript).toContain(required);
    }
  });

  it('stops the Windows archive step on a Compress-Archive error and waits for a held kodax.exe', () => {
    // Candidate dispatch 50648169405: Compress-Archive reported the freshly
    // built kodax.exe as in use without failing, the step exited 0, and the
    // archive gate met a zip without the binary.
    const workflow = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const packageScript = workflow.jobs?.build?.steps
      ?.find((step) => step.name === 'Package archive')
      ?.run ?? '';
    const zipBranch = packageScript.slice(
      packageScript.indexOf('if [ "${{ matrix.archive }}" = "zip" ]'),
      packageScript.indexOf('tar -czf'),
    );

    expect(zipBranch).toContain('-ErrorAction Stop');
    expect(zipBranch).toContain('exit 1');
    const command = zipBranch.indexOf('Compress-Archive -Path');
    expect(command).toBeGreaterThan(zipBranch.indexOf('for attempt in'));
    expect(zipBranch.indexOf('sleep')).toBeGreaterThan(command);
  });

  it('builds once before binary packaging', () => {
    const source = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    const workflow = parse(source) as ReleaseWorkflow;
    const steps = workflow.jobs?.build?.steps ?? [];
    const buildIndex = steps.findIndex((step) => step.name === 'Build');
    const binaryIndex = steps.findIndex((step) => step.name?.startsWith('Build binary'));
    const smokeIndex = steps.findIndex((step) => step.name === 'Smoke test');
    const packageIndex = steps.findIndex((step) => step.name === 'Package archive');

    expect(steps.filter((step) => step.name === 'Build')).toHaveLength(1);
    expect(steps.find((step) => step.name === 'Build')?.run).toBe('npm run build');
    expect(steps.find((step) => step.name?.startsWith('Build binary'))?.run)
      .toContain('--skip-tsc');
    expect(buildIndex).toBeGreaterThan(-1);
    expect(binaryIndex).toBeGreaterThan(buildIndex);
    expect(smokeIndex).toBeGreaterThan(binaryIndex);
    expect(packageIndex).toBeGreaterThan(smokeIndex);
  });

  it('runs the Windows source-build gates once, in CI, rather than again in the win-x64 build', () => {
    const release = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const ci = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    // The release job waits on Full CI, so these source-build gates still block every Release.
    expect(release.jobs?.release?.needs).toContain('ci');
    const build = release.jobs?.build?.steps ?? [];
    expect(build.some(step => /Electron|Windows v2|Windows trusted text/.test(step.name ?? ''))).toBe(false);
    for (const name of ['Bundled Provider credentials and daemon compaction', 'Native trusted text transaction tests']) {
      expect(build.find(step => step.name === name)?.if).toContain("matrix.target != 'win-x64'");
    }
    const electron = ci.jobs?.['packaged-electron-daemon']?.steps ?? [];
    for (const run of [
      'npm run test:bundle',
      'npm run test:native',
      'node scripts/prepare-windows-electron-sandbox.mjs',
      'npm run test:electron-daemon:built',
    ]) {
      expect(electron.some(step => step.run === run), run).toBe(true);
    }
    expect(electron.find(step => step.name === 'Windows v2 native policy concurrency gate'))
      .toMatchObject({
        env: { KODAX_REAL_WINDOWS_SANDBOX_V2: '1' },
        run: expect.stringContaining('feature-295-windows-v2-policy.test.ts'),
      });
  });

  it('points every direct vitest config reference at an existing file', () => {
    for (const file of ['ci.yml', 'release.yml']) {
      const source = readFileSync(resolve('.github/workflows', file), 'utf8');
      for (const [, config] of source.matchAll(/vitest\.mjs run -c (\S+)/g)) {
        expect(existsSync(resolve(config!)), `${file}: ${config}`).toBe(true);
      }
    }
  });

  it('pins the Bun compiler that produces the standalone binaries', () => {
    const release = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const bun = release.jobs?.build?.steps?.find(step => step.uses === 'oven-sh/setup-bun@v2');
    expect(bun?.with?.['bun-version']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('rejects standalone binaries that emit more than one A2A document', () => {
    const source = readFileSync(resolve('scripts/build-binary.mjs'), 'utf8');

    expect(source).toContain("['a2a', 'list', '--json']");
    expect(source).toContain('JSON.parse');
    expect(source).toContain('KODAX_HOME');
    expect(source).toContain('mkdtempSync');
    expect(source).toContain('verifyHostBinary(join(OUT_ROOT, hostTarget');
  });

  it('recognizes bundled provider packages in npm and nested node_modules layouts', () => {
    const source = readFileSync(resolve('scripts/build-binary.mjs'), 'utf8');

    expect(source).toContain('inputPath.startsWith(packagePath)');
    expect(source).toContain('inputPath.includes(`/${packagePath}`)');
  });

  it('caches the packaged Electron smoke toolchain in CI', () => {
    const ci = parse(
      readFileSync(resolve('.github/workflows/ci.yml'), 'utf8'),
    ) as ReleaseWorkflow;
    for (const steps of [ci.jobs?.['packaged-electron-daemon']?.steps ?? []]) {
      const cache = steps.find((step) => step.name === 'Cache packaged Electron smoke toolchain');
      const install = steps.find((step) => step.name === 'Install packaged Electron smoke toolchain');
      const ensureBinary = steps.find((step) => step.name === 'Ensure packaged Electron binary');
      const activation = steps.find((step) => step.name?.startsWith('Activate Windows v2 sandbox'));
      expect(cache).toMatchObject({
        uses: 'actions/cache@v5',
        id: 'electron-smoke-cache',
        with: { path: '.electron-smoke/node_modules' },
      });
      expect(install?.if).toContain("steps.electron-smoke-cache.outputs.cache-hit != 'true'");
      expect(ensureBinary?.run).toBe('node .electron-smoke/node_modules/electron/install.js');
      expect(activation?.run).toBe('node scripts/prepare-windows-electron-sandbox.mjs');
    }
  });

  it('keeps packaged Electron native authorities as physical unpacked files', () => {
    const source = readFileSync(resolve('scripts/test-electron-daemon-smoke.mjs'), 'utf8');

    expect(source).toContain('asarUnpack: [');
    expect(source).toContain('node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/**/*');
    expect(source).toContain('node_modules/@kodax-ai/kodax/dist/native/**/*');
    expect(source).toContain('await verifyPackagedNativeArtifacts();');
    expect(source).toContain("sdkRequire.resolve('@anthropic-ai/sandbox-runtime/package.json')");
    expect(source).toContain('path.relative(archive, resolution.asrtPackagePath)');
    expect(source).toContain('`${archive}.unpacked`');
    expect(source).toContain('assert.ok(existsSync(artifact)');
  });

  it('packages both verified Windows native authorities with standalone binaries', () => {
    const source = readFileSync(resolve('scripts/build-binary.mjs'), 'utf8');

    expect(source).toContain("'vendor', 'kodax-native'");
    expect(source).toContain("'dist', 'native'");
    expect(source).toContain('manifest.json');
    expect(source).toContain("['doctor', '--json', '--native-text']");
    expect(source).toContain('trustedTextNative');
  });

  it('anchors the pinned ASRT runner in every native build and release gate', () => {
    const buildNative = readFileSync(resolve('scripts/build-native.mjs'), 'utf8');
    const buildBinary = readFileSync(resolve('scripts/build-binary.mjs'), 'utf8');
    const testNative = readFileSync(resolve('scripts/test-native.mjs'), 'utf8');
    const release = readFileSync(resolve('scripts/release.mjs'), 'utf8');

    expect(buildNative).toContain('manifest.asrtRunner = {');
    expect(buildNative).toContain('protocol: 10');
    expect(buildNative).toContain("'LICENSE-APACHE.txt'");
    expect(buildNative).toContain("'NOTICE-windows-sandbox.txt'");
    expect(buildNative).toContain("file: 'srt-win.exe'");
    expect(buildNative).toContain('version: asrtVersion');
    expect(buildNative).toContain('sha256: sha256(asrtRunnerPath)');

    for (const source of [buildBinary, testNative, release]) {
      expect(source).toContain('manifest.asrtRunner');
      expect(source).toContain("'@anthropic-ai', 'sandbox-runtime'");
      expect(source).toContain("'srt-win.exe'");
      expect(source).toContain('asrtRunner.sha256');
      expect(source).toContain('asrtRunner.version');
    }
    expect(buildBinary).toContain('copied ASRT runner hash does not match its manifest');
    expect(release).toContain("['shellSandbox', 10, 'kodax-windows-sandbox.exe']");
    expect(release).not.toContain("['shellSandbox', 9, 'kodax-windows-sandbox.exe']");
    expect(release).toContain('ASRT runner hash does not match its manifest');
    expect(release).toContain('expectedLegalFiles');
  });

  it('runs the installed tarball gate through npm JavaScript on Windows', () => {
    const source = readFileSync(resolve('scripts/test-packed-native.mjs'), 'utf8');
    expect(source).toContain('process.env.npm_execpath');
    expect(source).toContain("'npm-cli.js'");
    expect(source).toContain("'lib',");
    expect(source).toContain('spawnSync(process.execPath, [npmCli,');
    expect(source).not.toContain("process.platform === 'win32' ? 'npm.cmd'");
  });

  it('aggregates every platform native authority before auditing the npm package', () => {
    const source = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    const workflow = parse(source) as ReleaseWorkflow;
    const steps = workflow.jobs?.['npm-package']?.steps ?? [];

    for (const target of [
      'win-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64',
    ]) {
      expect(steps).toContainEqual(expect.objectContaining({
        uses: 'actions/download-artifact@v7',
        with: expect.objectContaining({ name: `native-authority-${target}` }),
      }));
    }
    expect(steps.find((step) => step.name === 'Pack and audit universal npm package')?.run)
      .toBe('node scripts/release.mjs --skip-build --pack-only');
    expect(steps.find((step) => step.name === 'Installed npm trusted text native gate')?.run)
      .toBe('npm run test:packed-native');
  });

  it('executes every release artifact on a matching native architecture', () => {
    const workflow = parse(
      readFileSync(resolve('.github/workflows/release.yml'), 'utf8'),
    ) as ReleaseWorkflow;
    const build = workflow.jobs?.build;
    const include = build?.strategy?.matrix?.include ?? [];

    expect(include).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'win-x64', runner: 'windows-latest', smoke: true }),
      expect.objectContaining({ target: 'linux-x64', runner: 'ubuntu-24.04', smoke: true }),
      expect.objectContaining({ target: 'linux-arm64', runner: 'ubuntu-24.04-arm', smoke: true }),
      expect.objectContaining({ target: 'darwin-x64', runner: 'macos-15-intel', smoke: true }),
      expect.objectContaining({ target: 'darwin-arm64', runner: 'macos-26', smoke: true }),
    ]));
    expect(build?.steps?.some((step) => step.name === 'Install Linux ARM64 linker')).toBe(false);
    expect(build?.steps?.find(
      (step) => step.name === 'Real POSIX per-command sandbox concurrency gate',
    )).toMatchObject({
      if: expect.stringContaining("matrix.target != 'win-x64'"),
      env: { KODAX_REAL_POSIX_SANDBOX: '1' },
      run: expect.stringContaining('feature-295-posix-shell-policy.test.ts'),
    });
  });

  it('routes only macOS ARM64 checks to the temporary runner on explicit release dispatch', () => {
    const release = parse(readFileSync(resolve('.github/workflows/release.yml'), 'utf8')) as ReleaseWorkflow;
    const ci = parse(readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')) as ReleaseWorkflow;
    const optIn = "github.event_name == 'workflow_dispatch' && inputs.self_hosted_darwin_arm64";

    expect(release.on?.workflow_dispatch).toMatchObject({
      inputs: { self_hosted_darwin_arm64: { type: 'boolean', default: false } },
    });
    expect(ci.on?.workflow_call).toMatchObject({
      inputs: { self_hosted_darwin_arm64: { type: 'boolean', default: false } },
    });
    expect(release.jobs?.ci?.with?.self_hosted_darwin_arm64).toBe(`\${{ ${optIn} }}`);
    expect(release.jobs?.build?.['runs-on']).toBe(
      `\${{ matrix.target == 'darwin-arm64' && ${optIn} && 'kodax-release-darwin-arm64' || matrix.runner }}`,
    );
    expect(ci.jobs?.['trusted-text-native-platforms']?.['runs-on']).toBe(
      "${{ matrix.target == 'darwin-arm64' && inputs.self_hosted_darwin_arm64 && 'kodax-release-darwin-arm64' || matrix.runner }}",
    );
    expect(release.jobs?.release?.['runs-on']).toBe('ubuntu-latest');
    expect(release.jobs?.['publish-npm']?.['runs-on']).toBe('ubuntu-latest');
  });

  it('uses native Linux ARM64 and both macOS architectures in CI', () => {
    const workflow = parse(
      readFileSync(resolve('.github/workflows/ci.yml'), 'utf8'),
    ) as ReleaseWorkflow;
    const nativePlatforms = workflow.jobs?.['trusted-text-native-platforms'];
    const include = nativePlatforms?.strategy?.matrix?.include ?? [];

    expect(include).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'linux-arm64', runner: 'ubuntu-24.04-arm' }),
      expect.objectContaining({ target: 'darwin-x64', runner: 'macos-15-intel' }),
      expect.objectContaining({ target: 'darwin-arm64', runner: 'macos-26' }),
    ]));
    const realPosix = nativePlatforms?.steps?.find(
      (step) => step.name === 'Real POSIX per-command sandbox concurrency gate',
    );
    expect(realPosix).toMatchObject({
      env: { KODAX_REAL_POSIX_SANDBOX: '1' },
      run: expect.stringContaining('feature-295-posix-shell-policy.test.ts'),
    });
    const linuxX64 = workflow.jobs?.test;
    expect(linuxX64?.['runs-on']).toBe('ubuntu-24.04');
    expect(linuxX64?.steps?.find(
      (step) => step.name === 'Real POSIX per-command sandbox concurrency gate',
    )).toMatchObject({
      if: 'matrix.gates',
      env: { KODAX_REAL_POSIX_SANDBOX: '1' },
    });
  });

  it('builds and gates Linux native authorities at the glibc 2.17 ABI floor', () => {
    const builder = readFileSync(resolve('scripts/build-linux-native.mjs'), 'utf8');
    const stage = readFileSync(resolve('scripts/build-native.mjs'), 'utf8');
    expect(builder).toContain('manylinux2014_x86_64@sha256:');
    expect(builder).toContain('manylinux2014_aarch64@sha256:');
    expect(builder).toContain("const rustToolchain = '1.98.0'");
    expect(builder).toContain("const crates = ['windows-text-transaction', 'repo-intel']");
    expect(builder).toContain('CARGO_TARGET_DIR=/work/native/${crate}/target-manylinux-2.17');
    expect(stage).toContain("process.env.KODAX_NATIVE_PREBUILT === '1'");
    expect(stage).toContain("'target-manylinux-2.17'");

    const release = parse(
      readFileSync(resolve('.github/workflows/release.yml'), 'utf8'),
    ) as ReleaseWorkflow;
    const releaseSteps = release.jobs?.build?.steps ?? [];
    expect(releaseSteps.find(
      (step) => step.name === 'Compile Linux native authority for glibc 2.17',
    )).toMatchObject({
      if: expect.stringContaining("runner.os == 'Linux'"),
      run: 'node scripts/build-linux-native.mjs',
    });
    expect(releaseSteps.find(
      (step) => step.name === 'Install macOS Rust native target',
    )?.if).toContain("runner.os == 'macOS'");
    expect(releaseSteps.find((step) => step.name === 'Build')?.env)
      .toMatchObject({ KODAX_NATIVE_PREBUILT: expect.stringContaining("runner.os == 'Linux'") });
    expect(releaseSteps.find(
      (step) => step.name === 'Enforce Linux glibc 2.17 ABI',
    )?.run).toContain('node scripts/check-native-glibc.mjs --max 2.17');

    const ci = parse(
      readFileSync(resolve('.github/workflows/ci.yml'), 'utf8'),
    ) as ReleaseWorkflow;
    for (const job of [ci.jobs?.test, ci.jobs?.['trusted-text-native-platforms']]) {
      const steps = job?.steps ?? [];
      expect(steps.some(
        (step) => step.name === 'Compile Linux native authority for glibc 2.17',
      )).toBe(true);
      expect(steps.find(
        (step) => step.name === 'Enforce Linux glibc 2.17 ABI',
      )?.run).toContain('node scripts/check-native-glibc.mjs --max 2.17');
    }
  });

});

describe('release command line', () => {
  // Flags npm itself would read must not leak in from the shell running the tests.
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^npm_config_(dry_run|skip_build|pack_only|artifacts|provenance|otp|tarball_dir|expected_tag)$/i.test(key)),
  );
  const release = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [resolve('scripts/release.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...baseEnv, ...env },
      timeout: 30_000,
    });

  it('refuses arguments it does not know before doing anything', () => {
    for (const args of [['--dryrun'], ['beta'], ['--dry-run', 'rc']]) {
      const result = release(args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toMatch(/unknown argument/);
      expect(result.stdout).not.toContain('Version:');
    }
  });

  it('refuses combining OIDC --provenance with manual --otp', () => {
    const result = release(['--dry-run', '--provenance', '--otp=123456']);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--provenance.*--otp/);
  });

  it('refuses publishing when --expected-tag disagrees with package.json version', () => {
    const result = release(['--dry-run', '--expected-tag=v0.0.0-mismatch']);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Expected tag v0\.0\.0-mismatch does not match/);
  });

  it('reads the flags npm keeps for itself when `npm run release` is called without --', () => {
    const result = release([], { npm_config_artifacts: 'true' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Artifact SDK ships inside @kodax-ai/kodax');
  });

  it('keeps those npm flags away from the npm commands it runs', () => {
    const source = readFileSync(resolve('scripts/release.mjs'), 'utf8');
    expect(source).toContain('env: childEnv');
    expect(source).not.toContain('env: process.env');
  });
});
