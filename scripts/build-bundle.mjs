#!/usr/bin/env node
// FEATURE_150 (v0.7.37) — npm distribution bundle builder.
// ADR-024 (v0.7.39) — SDK subpath exports added (agent / llm / coding / repl / skills).
// Later releases added mcp / session / media subpaths.
//
// Produces the following artifacts under dist/:
//   1. dist/kodax_bootstrap.js — lightweight CLI entry (bin command runs this)
//   2. dist/kodax_resume.js  — bare-resume discovery and picker
//   3. dist/kodax_cli.js     — CLI core (optional commands load private SDK components)
//   4. dist/index.js         — SDK root entry (`@kodax-ai/kodax`)
//   5. dist/sdk-agent.js     — SDK subpath `@kodax-ai/kodax/agent`
//   6. dist/sdk-llm.js       — SDK subpath `@kodax-ai/kodax/llm`
//   7. dist/sdk-coding.js    — SDK subpath `@kodax-ai/kodax/coding`
//   8. dist/sdk-media.js     — SDK subpath `@kodax-ai/kodax/media`
//   9. dist/sdk-repl.js      — SDK subpath `@kodax-ai/kodax/repl`
//  10. dist/sdk-skills.js    — SDK subpath `@kodax-ai/kodax/skills`
//  11. dist/sdk-mcp.js       — SDK subpath `@kodax-ai/kodax/mcp` (v0.7.42)
//  12. dist/sdk-session.js   — SDK subpath `@kodax-ai/kodax/session`
//  13. dist/sdk-runtime.js   — SDK subpath `@kodax-ai/kodax/runtime`
//  14. dist/sdk-sandbox.js   — SDK subpath `@kodax-ai/kodax/sandbox`
//  15. dist/chunks/*.js      — shared chunks produced by ESM code-splitting
//                                across the SDK entries (avoids repeated bundle bloat).
//  15. dist/builtin/         — verbatim copy of
//                                packages/agent/dist/capabilities/skills/builtin/
//                                (FEATURE_194 v0.7.43; pre-v0.7.43 source was
//                                packages/skills/dist/builtin/).
//                                Path MUST stay 'dist/builtin/' (not 'builtin-skills/')
//                                because agent's resolveBuiltinPath() at
//                                packages/agent/src/capabilities/skills/types.ts
//                                computes `path.join(__dirname, 'builtin')` and esbuild
//                                rewrites __dirname to the bundled dist/ directory.
//
// All 4 internal @kodax-ai/* sub-packages (post-FEATURE_194 v0.7.43:
// llm + agent + coding + repl) are inlined into the bundles via
// esbuild's automatic transitive import tracking. All third-party packages
// (and node built-ins) stay external and are listed in root package.json#dependencies.
//
// The bootstrap imports the CLI core after optional bare-resume routing.
// Node auth/doctor/storage-maintenance/one-shot components load on demand;
// standalone Bun binaries embed their literal source imports instead.
// The SDK entries share code via `splitting: true`
// so re-exporting the same
// internal package from multiple subpaths doesn't multiply tarball size.
//
// See docs/ADR.md ADR-022 + ADR-024 + docs/HLD.md §12 for architecture rationale.
//
// CONTRACT: dist layout is the helper-script's load contract — DO NOT
// change without updating skills helper scripts that depend on
// '../../../index.js' relative resolution (3 levels up, not 4):
//   dist/builtin/<skill>/scripts/X.js  →  ../  ../  ../  → dist/  →  index.js
// See HLD §12.4 risk 3.

// Layout contract constant — used by sanity check below + helper scripts.
const HELPER_SCRIPT_DEPTH_TO_DIST = 3;

import { build } from 'esbuild';
import { sdkEntriesFromPackage } from './sdk-entrypoints.mjs';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAsrtWfp } from './prepare-asrt-wfp.mjs';

prepareAsrtWfp();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const productionPreloadSource = readFileSync(
  path.join(repoRoot, 'scripts', 'production-env.cjs'),
  'utf8',
);

// CLI flags
const argv = process.argv.slice(2);
const withSourcemap = argv.includes('--with-sourcemap');
const writeMetafile = argv.includes('--metafile');

// ---- helpers -------------------------------------------------------------

function log(msg) {
  console.log(`[build-bundle] ${msg}`);
}

function readPkg(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function listJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

function assertNoRawAgentDynamicImport(dir) {
  const directAgentImportPattern = /\bimport\(\s*(['"])\.\/agent\.js\1\s*\)/;
  const computedAgentImportPattern =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])\.\/agent\.js\2[\s\S]{0,500}?\bimport\(\s*\1\s*\)/;
  const violations = [];

  for (const file of listJsFiles(dir)) {
    const source = readFileSync(file, 'utf8');
    if (directAgentImportPattern.test(source) || computedAgentImportPattern.test(source)) {
      violations.push(path.relative(repoRoot, file));
    }
  }

  if (violations.length > 0) {
    console.error(
      '[build-bundle] ERROR: bundle still contains a raw dynamic import of ./agent.js. ' +
      'Use a literal import that esbuild can rewrite into the bundled agent chunk.',
    );
    for (const file of violations) {
      console.error(`[build-bundle]   ${file}`);
    }
    process.exit(1);
  }
}

function assertSemanticWorkerSidecar(dir) {
  const workerPath = path.join(dir, 'semantic-worker.js');
  if (!existsSync(workerPath)) {
    console.error('[build-bundle] ERROR: dist/semantic-worker.js missing.');
    console.error('[build-bundle] The repo-intelligence worker must be emitted as a sidecar for full mode.');
    process.exit(1);
  }
}

const STARTUP_HEAVY_IMPORTS = [
  '@agentclientprotocol/sdk',
  '@anthropic-ai/sdk',
  'jimp',
  'openai',
  'typescript',
  '@anthropic-ai/sandbox-runtime',
  'tsx',
  'vscode-languageserver-protocol',
  '@aiden0z/pptx-renderer',
  'docx-renderer',
  'pdfjs-dist',
  'playwright-core',
  'pptxgenjs',
  // The v2 protocol schemas; only a process that serves v2 loads them (host-rpc-protocol.ts).
  'zod',
];
const RESUME_HEAVY_IMPORTS = [
  ...STARTUP_HEAVY_IMPORTS,
];

function packageImportMatches(specifier, packageName) {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function assertStartupImportBoundary(label, result, options = {}) {
  const forbidden = options.forbidden ?? STARTUP_HEAVY_IMPORTS;
  const imports = Object.values(result.metafile?.outputs ?? {})
    .flatMap((output) => output.imports ?? []);
  const violations = imports.filter((entry) =>
    (!options.eagerOnly || entry.kind !== 'dynamic-import')
    && (
      forbidden.some((packageName) => packageImportMatches(entry.path, packageName))
      || (options.exactForbidden ?? []).includes(entry.path)
    ));
  if (violations.length === 0) return;
  throw new Error(
    `${label} startup dependency boundary violated: `
    + violations.map((entry) => `${entry.path} (${entry.kind})`).join(', '),
  );
}

function assertStartupInputBoundary(label, result, forbiddenInputs, allowedInputs = []) {
  const inputs = Object.keys(result.metafile?.inputs ?? {})
    .map((input) => path.relative(repoRoot, path.resolve(repoRoot, input)).replaceAll('\\', '/'))
    .filter((input) => !allowedInputs.includes(input));
  const violations = forbiddenInputs.filter((forbidden) =>
    inputs.some((input) => forbidden.endsWith('/')
      ? input.includes(forbidden)
      : input.endsWith(forbidden)));
  if (violations.length === 0) return;
  throw new Error(`${label} startup input boundary violated: ${violations.join(', ')}`);
}

function assertBundleSize(label, bytes, maximumBytes) {
  if (bytes <= maximumBytes) return;
  throw new Error(
    `${label} bundle size ${Math.ceil(bytes / 1024)} kB exceeds the audited `
    + `${Math.ceil(maximumBytes / 1024)} kB startup budget`,
  );
}

function assertSingleProviderCredentialModule(label, result) {
  const modules = Object.keys(result.metafile.inputs)
    .map((input) => input.replaceAll('\\', '/'))
    .filter((input) => /(?:^|\/)packages\/llm\/(?:src|dist)\/provider-credential-context\.(?:js|ts)$/.test(input));
  if (modules.length !== 1) {
    throw new Error(`${label} must contain one Provider credential context; found ${modules.length}: ${modules.join(', ')}`);
  }
}

// ---- compute external list from root package.json ------------------------

// Everything in root deps stays external (npm installs them on the user
// machine). Only @kodax-ai/* internal sub-packages get inlined.
// Ink's dev-only shims are intercepted before the external check.
const rootPkg = readPkg(path.join(repoRoot, 'package.json'));
const STUBBED_PACKAGES = new Set(['react-devtools-core']);
const thirdPartyExternals = Object.keys(rootPkg.dependencies || {})
  .filter((name) => !STUBBED_PACKAGES.has(name));

// Node built-ins are always external by virtue of platform: 'node'.
// We DO NOT external @kodax-ai/* — esbuild will resolve them via
// workspace symlinks (root node_modules has them via npm workspaces)
// and inline transitively.

const external = [...thirdPartyExternals];

log(`External packages: ${external.length} third-party + node built-ins`);

// ---- pre-build prep ------------------------------------------------------

const distDir = path.join(repoRoot, 'dist');
log(`Cleaning ${path.relative(repoRoot, distDir)}`);
mkdirSync(distDir, { recursive: true });
// Native outputs are built by their own steps; `npm run build:binary` rebuilds
// the bundles after `npm run build:repo-intel` and must keep its engine.
for (const entry of readdirSync(distDir)) {
  if (entry === 'native' || entry === 'repo-intel') continue;
  rmSync(path.join(distDir, entry), { recursive: true, force: true });
}

const nativeBuildArch = process.env.KODAX_NATIVE_TARGET_ARCH ?? process.arch;
const nativeManifestPath = path.join(
  distDir,
  'native',
  `${process.platform}-${nativeBuildArch}`,
  'manifest.json',
);
const nativeManifestJson = existsSync(nativeManifestPath)
  ? readFileSync(nativeManifestPath, 'utf8')
  : undefined;
const nativeManifestMap = {};
const nativeRoot = path.join(distDir, 'native');
if (existsSync(nativeRoot)) {
  for (const entry of readdirSync(nativeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(nativeRoot, entry.name, 'manifest.json');
    if (existsSync(manifestPath)) {
      // The runtime JSON.parses embedded manifests but never reads their
      // `legal` entries (files stay beside manifest.json in the package);
      // strip them and pretty-printing to keep the audited CLI budget.
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      delete manifest.legal;
      nativeManifestMap[entry.name] = JSON.stringify(manifest);
    }
  }
}
const nativeManifestsJson = Object.keys(nativeManifestMap).length === 0
  ? undefined
  : JSON.stringify(nativeManifestMap);

// Sub-packages must be built first so esbuild can resolve their dist/.
// We rely on `npm run build:packages` having been run upstream; check
// for the canary file packages/coding/dist/index.js. A present but stale
// dist is not detected: after package source changes, rerun build:packages
// or the bundle silently ships the old package code.
const codingDistEntry = path.join(repoRoot, 'packages/coding/dist/index.js');
try {
  readFileSync(codingDistEntry);
} catch {
  console.error('[build-bundle] ERROR: packages/coding/dist/index.js missing.');
  console.error('[build-bundle] Run `npm run build:packages` first.');
  process.exit(1);
}

// ---- esbuild plugin: stub react-devtools-core ---------------------------
//
// Vendored ink fork's reconciler.js does:
//   if (isDev()) { await import('./devtools.js'); }
// where devtools.js does `import devtools from 'react-devtools-core'`.
// esbuild inlines the dynamic import target and hoists its react-devtools-core
// import to module top-level. react-devtools-core's CJS backend.js evaluates
// `self.X = ...` on load → ReferenceError: self is not defined under Node.js.
// `isDev()` is a runtime function call so define-based DCE can't eliminate
// the caller-site branch.
//
// Solution: redirect `react-devtools-core` to an empty stub. Production CLI
// path never enters isDev() branch (DEV env var unset), so the stub's
// initialize() / connectToDevTools() are never actually called — they exist
// only for module-load-time linkage.

const stubVendoredInkDevDepsPlugin = {
  name: 'stub-vendored-ink-dev-deps',
  setup(build) {
    // react-devtools-core: see docstring above.
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: 'react-devtools-core-stub',
      namespace: 'stub',
    }));
    build.onLoad({ filter: /^react-devtools-core-stub$/, namespace: 'stub' }, () => ({
      contents: `
        const noop = () => {};
        export default { initialize: noop, connectToDevTools: noop };
        export const initialize = noop;
        export const connectToDevTools = noop;
      `,
      loader: 'js',
    }));
    // ws: vendored ink fork's devtools-window-polyfill.js does
    //   import ws from 'ws'; customGlobal.WebSocket ||= ws;
    // — only used inside the dev-mode devtools branch (gated by isDev()).
    // Stub it so we don't drag the full ws ^8 surface into the bundle's
    // top-level static imports just for a dev-mode shim that production
    // CLI never enters. The stub is identity-shaped: WebSocket constructor.
    // Production Responses transports load real ws lazily. Keep that runtime
    // dependency external; only this Ink development polyfill receives a stub.
    build.onResolve({ filter: /^ws$/ }, args => /[/\\]ink[/\\].*devtools-window-polyfill\.js$/.test(args.importer)
      ? { path: 'ws-stub', namespace: 'stub' }
      : { path: 'ws', external: true });
    build.onLoad({ filter: /^ws-stub$/, namespace: 'stub' }, () => ({
      contents: `
        // Only Ink's development polyfill uses this stub. Provider transports load real ws.
        class WebSocketStub {}
        export default WebSocketStub;
        export { WebSocketStub as WebSocket };
      `,
      loader: 'js',
    }));
  },
};

// ---- esbuild common options ---------------------------------------------

const commonOptions = {
  // Package-local development paths (notably agent -> llm/src) must not
  // override workspace exports to dist: that duplicates credential ALS.
  tsconfig: path.join(repoRoot, 'tsconfig.json'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  external,
  // Minify: drop whitespace/identifiers; keep function names for readable
  // stacks. Reduces bundle ~30-40% per HLD §12.4 risk 5 mitigation.
  minify: true,
  keepNames: true,
  // Source map: opt-in via --with-sourcemap. Default off because:
  //   - source maps add ~13 MB unpacked (~3 MB gzipped) to tarball
  //   - path B SDK consumers (rare) can rebuild from GitHub source
  //   - dev mode and `npm run dev` use tsx which has its own source mapping
  // Per HLD §12.4 risk 4: source map is opt-in, not always-on.
  sourcemap: withSourcemap ? 'external' : false,
  // Static replace process.env values so esbuild's DCE eliminates the
  // dev-only `if (isDev())` branch in vendored ink fork. Without this:
  //   - vendored ink reconciler.js imports './devtools.js' (dynamic)
  //   - esbuild inlines the dynamic import → react-devtools-core
  //     becomes a top-level static import
  //   - react-devtools-core's CJS backend.js evaluates `self.X = ...` on
  //     load → ReferenceError: self is not defined under Node.js
  // By statically replacing process.env.DEV → "false" the entire if-branch
  // is dead-code-eliminated and react-devtools-core never enters the bundle.
  // (Production `kodax` always has DEV unset; dev mode runs via tsx not bundle.)
  //
  // KODAX_VERSION: bake the root package.json version into the bundle so
  // `getVersion()` in packages/repl/src/common/utils.ts hits the env-var
  // branch and never reaches the brittle filesystem lookup (which assumes
  // `../../package.json` from `import.meta.url`, true only for the dev
  // tsx path — after esbuild + npm install the bundle lives at
  // node_modules/@kodax-ai/kodax/dist/ and `../../` resolves to the
  // @kodax-ai/ scope dir, NOT the package root, so the lookup falls back
  // to '0.0.0' in the banner). Same mechanism Bun --compile uses for the
  // standalone binary build (see packages/repl/src/common/utils.ts:265).
  define: {
    KODAX_DAEMON_SCHEMA_RESOURCE: 'true',
    // The loader also keeps a runtime Bun gate: this Node distribution is fed
    // to Bun --compile later, after first-stage defines have already folded.
    KODAX_CLI_LAZY_COMPONENTS: 'true',
    KODAX_NATIVE_MANIFESTS_JSON: nativeManifestsJson === undefined
      ? 'undefined'
      : JSON.stringify(nativeManifestsJson),
    // The runtime reads the single-manifest constants only when no manifest
    // map is embedded; with a map they are unreachable copies of host data.
    KODAX_NATIVE_MANIFEST_JSON: nativeManifestJson === undefined || nativeManifestsJson !== undefined
      ? 'undefined'
      : JSON.stringify(nativeManifestJson),
    KODAX_WINDOWS_NATIVE_MANIFEST_JSON: nativeManifestJson === undefined || nativeManifestsJson !== undefined
      ? 'undefined'
      : JSON.stringify(nativeManifestJson),
    'process.env.DEV': '"false"',
    'process.env.NODE_ENV': '"production"',
    'process.env.KODAX_VERSION': JSON.stringify(rootPkg.version),
    'process.env.KODAX_MODULE_BUNDLE': '"true"',
  },
  // Output ESM with .js extensions in source — keep the import structure
  // that already works in dev (--import tsx).
  banner: {
    js: '// @kodax-ai/kodax — bundled distribution. See docs/ADR.md ADR-022 + ADR-024.',
  },
  // Metafile (opt-in via --metafile): bundle composition for CI inspection.
  // Default off because the file is ~1 MB and consumers don't need it.
  metafile: writeMetafile,
  plugins: [stubVendoredInkDevDepsPlugin],
  // Resolve workspace internals via symlinks under root node_modules (npm
  // workspaces creates symlinks for @kodax-ai/* into packages/*/dist).
  // The resolveExtensions order ensures we prefer compiled .js (faster build,
  // matches what consumers see).
  resolveExtensions: ['.js', '.mjs', '.cjs'],
  // Log level: warning to surface unresolved dynamic imports etc.
  logLevel: 'warning',
};

// ---- build CLI entry -----------------------------------------------------

// Generate the complete schema from its typed source. Production consumes the
// same data without carrying the schema-builder program in every CLI bundle.
const schemaBuild = await build({ ...commonOptions, entryPoints: [path.join(repoRoot, 'src/runtime-daemon/schema.ts')],
  write: false, metafile: false, sourcemap: false,
  define: { ...commonOptions.define, KODAX_DAEMON_SCHEMA_RESOURCE: 'false' } });
const schemaModule = await import(`data:text/javascript;base64,${Buffer.from(schemaBuild.outputFiles[0].text).toString('base64')}`);
writeFileSync(path.join(distDir, 'runtime-daemon-schema.json'), JSON.stringify(schemaModule.RUNTIME_DAEMON_PROTOCOL_SCHEMA));

log('Building dist/kodax_cli.js (CLI entry)…');
const cliResult = await build({
  ...commonOptions,
  // The CLI carries CJK UI text. The same strings take about half the bytes
  // as UTF-8 instead of six-byte \uXXXX escapes, and the startup budget below
  // counts bytes.
  charset: 'utf8',
  metafile: true,
  entryPoints: [path.join(repoRoot, 'src/kodax_cli.ts')],
  external: [...external, './provider-auth-cli.js', './storage-repair-cli.js', './kodax_doctor.js', './one-shot-task.js', './history-turn.js', './client-history.js', './maintenance-scheduler.js', './acp_server.js', './integration-cli.js', './host-rpc-protocol.js'],
  plugins: [...commonOptions.plugins, {
    name: 'lazy-cli-history-reader',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/a2a\/server\.js$/ }, () => ({ path: './sdk-a2a.js', external: true }));
      // client.ts is bundled into the root CLI, so its parent-relative import
      // must target the same private sibling as the Host-side import.
      builder.onResolve({ filter: /^\.\.\/client-history\.js$/ }, () => ({ path: './client-history.js', external: true }));
    },
  }],
  outfile: path.join(distDir, 'kodax_cli.js'),
});
assertStartupImportBoundary('CLI', cliResult, { eagerOnly: true });
assertSingleProviderCredentialModule('CLI', cliResult);

const cliBytes = statSync(path.join(distDir, 'kodax_cli.js')).size;
if (writeMetafile) writeFileSync(path.join(distDir, 'cli-meta.json'), JSON.stringify(cliResult.metafile));
// A regression tripwire, not a capacity cap: the measured CLI plus a 64 KiB
// reserve (ADR-086). Reset it under the DD "CLI bundle budget" rules.
assertBundleSize('CLI', cliBytes, 5 * 1024 * 1024 + 206 * 1024);
log(`  ✓ dist/kodax_cli.js (${(cliBytes / 1024).toFixed(0)} kB)`);

// Bare `-r` must show the picker without evaluating the full CLI graph.
log('Building dist/kodax_resume.js (bare-resume entry)…');
const resumeResult = await build({
  ...commonOptions,
  metafile: true,
  entryPoints: [path.join(repoRoot, 'src/kodax_resume.ts')],
  outfile: path.join(distDir, 'kodax_resume.js'),
});
assertStartupImportBoundary('Resume', resumeResult, {
  forbidden: RESUME_HEAVY_IMPORTS,
  exactForbidden: ['es-toolkit/compat'],
});
assertStartupInputBoundary('Resume', resumeResult, [
  'packages/agent/',
  'packages/coding/',
  'packages/llm/',
  'packages/repl/src/interactive/storage.ts',
  'packages/repl/src/session/conversation-page-cache.ts',
], [
  // These Node-only leaves serve resume discovery without loading the agent/LLM graph.
  'packages/agent/src/runtime/macos-git.ts',
  'packages/agent/dist/runtime/macos-git.js',
  'packages/agent/src/runtime/agent-home.ts',
  'packages/agent/dist/runtime/agent-home.js',
]);
const resumeBytes = statSync(path.join(distDir, 'kodax_resume.js')).size;
assertBundleSize('Resume', resumeBytes, 160 * 1024);
log(`  ✓ dist/kodax_resume.js (${(resumeBytes / 1024).toFixed(0)} kB)`);

// Keep these imports external so the bootstrap remains genuinely lightweight.
// The preload is embedded for standalone binaries, which do not use the CJS shim.
log('Building dist/kodax_bootstrap.js (lightweight CLI entry)…');
const bootstrapResult = await build({
  ...commonOptions,
  entryPoints: [path.join(repoRoot, 'src/kodax_bootstrap.ts')],
  outfile: path.join(distDir, 'kodax_bootstrap.js'),
  external: [...external, './kodax_cli.js', './kodax_resume.js'],
  banner: {
    js: `${commonOptions.banner.js}\n${productionPreloadSource}`,
  },
});
const bootstrapBytes = statSync(path.join(distDir, 'kodax_bootstrap.js')).size;
log(`  ✓ dist/kodax_bootstrap.js (${(bootstrapBytes / 1024).toFixed(0)} kB)`);

// ---- build SDK entries (multi-entry + code-splitting) -------------------
//
// ADR-024: SDK entries (root + subpaths) share large internal
// packages (e.g. sdk-coding re-exports @kodax-ai/coding which also surfaces
// through the root index.ts). Without splitting, each entry would inline
// the same code across entries. With `splitting: true`, esbuild emits
// shared `dist/chunks/*.js` and each entry imports only what it needs.
//
// Helper scripts (`loadKodaXSDK()`) use `await import('../../../index.js')`
// — Node's ESM resolver follows chunk imports transparently, so splitting
// does not affect the helper-depth contract verified below.

const sdkSources = sdkEntriesFromPackage(rootPkg);
// The browser entry runs in a web page, so it is built on its own below, not into the Node chunks.
const browserSdkSource = sdkSources['sdk-browser'];
delete sdkSources['sdk-browser'];
const sdkEntryNames = Object.keys(sdkSources);
const sdkEntryPoints = Object.fromEntries(Object.entries(sdkSources).map(([name, source]) => [name, path.join(repoRoot, source)]));
// Internal CLI component, sharing the SDK chunks; not a new public package export.
sdkEntryPoints['provider-auth-cli'] = path.join(repoRoot, 'src/provider-auth-cli.ts');
sdkEntryPoints['storage-repair-cli'] = path.join(repoRoot, 'src/storage-repair-cli.ts');
sdkEntryPoints.kodax_doctor = path.join(repoRoot, 'src/kodax_doctor.ts');
sdkEntryPoints['one-shot-task'] = path.join(repoRoot, 'src/one-shot-task.ts');
sdkEntryPoints['history-turn'] = path.join(repoRoot, 'src/history-turn.ts');
sdkEntryPoints['client-history'] = path.join(repoRoot, 'src/client-history.ts');
sdkEntryPoints['maintenance-scheduler'] = path.join(repoRoot, 'src/runtime-daemon/maintenance-scheduler.ts');
sdkEntryPoints['host-rpc-protocol'] = path.join(repoRoot, 'src/runtime-daemon/host-rpc-protocol.ts');
sdkEntryPoints.acp_server = path.join(repoRoot, 'src/acp_server.ts');
sdkEntryPoints['integration-cli'] = path.join(repoRoot, 'src/integration-cli.ts');

log(`Building ${sdkEntryNames.length} SDK entries (splitting on)…`);
const sdkResult = await build({
  ...commonOptions,
  metafile: true,
  entryPoints: sdkEntryPoints,
  outdir: distDir,
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
});
assertSingleProviderCredentialModule('SDK', sdkResult);

const sdkBytesByEntry = Object.fromEntries(
  sdkEntryNames.map((name) => {
    const outPath = path.join(distDir, `${name}.js`);
    return [name, statSync(outPath).size];
  }),
);
for (const name of sdkEntryNames) {
  log(`  ✓ dist/${name}.js (${(sdkBytesByEntry[name] / 1024).toFixed(0)} kB)`);
}
const sdkBytes = sdkBytesByEntry.index;

// ---- build the browser SDK entry ------------------------------------------
//
// One self-contained file for a web page: no externals, no Node built-ins, and
// nothing outside the protocol client (the Host validates requests, so the
// schema library stays out).
log('Building dist/sdk-browser.js (browser SDK, standalone)…');
const browserResult = await build({
  absWorkingDir: repoRoot,
  entryPoints: [path.join(repoRoot, browserSdkSource)],
  outfile: path.join(distDir, 'sdk-browser.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  keepNames: true,
  metafile: true,
  logLevel: 'warning',
  banner: commonOptions.banner,
});
const strayBrowserInputs = Object.keys(browserResult.metafile.inputs)
  .filter((input) => input !== 'src/sdk-browser.ts' && !input.startsWith('src/host-protocol/'));
if (strayBrowserInputs.length > 0) {
  throw new Error(`The browser SDK pulled in more than the protocol client: ${strayBrowserInputs.join(', ')}`);
}
const browserSdkBytes = statSync(path.join(distDir, 'sdk-browser.js')).size;

// ---- build repo-intelligence worker sidecar -----------------------------
//
// semantic-worker-client starts a Node worker by URL at runtime. The main CLI
// and SDK entries are bundled, so esbuild cannot discover that sidecar from a
// computed `new Worker(resolveWorkerUrl())` call. Build it explicitly and keep
// it next to the bundled entries/chunks.
log('Building dist/semantic-worker.js (repo-intelligence worker sidecar)...');
const workerResult = await build({
  ...commonOptions,
  metafile: true,
  entryPoints: [path.join(repoRoot, 'packages/coding/dist/repo-intelligence/semantic-worker.js')],
  outfile: path.join(distDir, 'semantic-worker.js'),
});
assertSingleProviderCredentialModule('Semantic Worker', workerResult);
const workerBytes = statSync(path.join(distDir, 'semantic-worker.js')).size;
log(`  OK dist/semantic-worker.js (${(workerBytes / 1024).toFixed(0)} kB)`);

log('Building dist/sandbox-network-broker.js (Windows ASRT network sidecar)...');
await build({
  ...commonOptions,
  entryPoints: [path.join(repoRoot, 'src/sandbox-network-broker-entry.ts')],
  outfile: path.join(distDir, 'sandbox-network-broker.js'),
});
const sandboxNetworkBrokerBytes = statSync(
  path.join(distDir, 'sandbox-network-broker.js'),
).size;
log(
  `  OK dist/sandbox-network-broker.js `
  + `(${(sandboxNetworkBrokerBytes / 1024).toFixed(0)} kB)`,
);

log('Building dist/constructed-handler-worker.js (constructed tool sidecar)...');
const constructedHandlerWorkerResult = await build({
  ...commonOptions,
  entryPoints: [path.join(repoRoot, 'packages/coding/dist/construction/handler-worker.js')],
  outfile: path.join(distDir, 'constructed-handler-worker.js'),
});
const constructedHandlerWorkerBytes = statSync(path.join(distDir, 'constructed-handler-worker.js')).size;
log(`  OK dist/constructed-handler-worker.js (${(constructedHandlerWorkerBytes / 1024).toFixed(0)} kB)`);

// Internal Script executor assets, not a public SDK export or a model-visible mode.
// Bundle QuickJS and its embedded WASM completely: no runtime node_modules lookup.
for (const [source, output, format] of [
  ['cell', 'script-cell.js', 'esm'],
  ['worker', 'script-worker.cjs', 'cjs'],
]) {
  await build({
    entryPoints: [path.join(repoRoot, `packages/coding/dist/agent-runtime/script/${source}.js`)],
    outfile: path.join(distDir, output), bundle: true, platform: 'node', target: 'node20',
    format, minify: true, keepNames: true,
  });
  log(`  OK dist/${output} (${statSync(path.join(distDir, output)).size} bytes)`);
}

// ---- copy builtin skill resources ---------------------------------------

// Layout contract (see HLD §12.4 risk 3):
//   dist/builtin/<skill-name>/{SKILL.md, scripts/, references/, agents/}
// Helper scripts compute SDK path as path.resolve(here, '../../../index.js')
// so the depth must stay at HELPER_SCRIPT_DEPTH_TO_DIST levels:
//   here = dist/builtin/<skill>/scripts → SDK = dist/index.js
//   relative depth: scripts (1) → <skill> (2) → builtin (3) → dist (root)
//
// CRITICAL: directory MUST be 'builtin' (not 'builtin-skills') because
// agent's `resolveBuiltinPath()` at
// packages/agent/src/capabilities/skills/types.ts computes
// `path.join(__dirname, 'builtin')`. esbuild rewrites __dirname to the
// runtime bundled dist/ location, so we must mirror that name here.
//
// FEATURE_194 (v0.7.43): skills inlined into agent at
// `packages/agent/src/capabilities/skills/`; bundled builtin output now
// lives at `packages/agent/dist/capabilities/skills/builtin` (produced by
// `npm run copy:builtin -w @kodax-ai/agent` during `build:packages`).
const skillsBuiltinSrc = path.join(repoRoot, 'packages/agent/dist/capabilities/skills/builtin');
const skillsBuiltinDst = path.join(distDir, 'builtin');
log(`Copying builtin skills: ${path.relative(repoRoot, skillsBuiltinSrc)} → ${path.relative(repoRoot, skillsBuiltinDst)}`);
cpSync(skillsBuiltinSrc, skillsBuiltinDst, { recursive: true });
log(`  ✓ dist/builtin/ copied`);

// ---- copy provider-capabilities.json (FEATURE_198 v0.7.44) --------------
//
// The loader reads this JSON at runtime via `fs.readFileSync(__dirname +
// 'provider-capabilities.json')`. In the bundled output the loader is
// inlined into dist/index.js, so `import.meta.url` resolves to dist/ —
// we copy the JSON to dist/ root so the lookup hits.
//
// Hot-update path: SDK consumers can edit dist/provider-capabilities.json
// in-place and restart their process to see new capability values
// without waiting for a KodaX release.
//
// esbuild's default JSON loader would INLINE the import — we avoid that
// by reading via `fs.readFileSync` (string, not `import`), keeping the
// JSON external and patchable.
const capJsonSrc = path.join(repoRoot, 'packages/llm/src/providers/provider-capabilities.json');
const capJsonDst = path.join(distDir, 'provider-capabilities.json');
log(`Copying provider-capabilities.json → ${path.relative(repoRoot, capJsonDst)}`);
cpSync(capJsonSrc, capJsonDst);
cpSync(path.join(repoRoot, 'packages/coding/src/self-knowledge/manual-topics.json'), path.join(distDir, 'manual-topics.json'));
cpSync(path.join(repoRoot, 'packages/coding/src/prompts/static-text.json'), path.join(distDir, 'static-text.json'));
cpSync(path.join(repoRoot, 'src/windows-native-scripts.json'), path.join(distDir, 'windows-native-scripts.json'));
cpSync(path.join(repoRoot, 'packages/agent/src/runtime/windows-effect-job-programs.json'), path.join(distDir, 'windows-effect-job-programs.json'));
cpSync(path.join(repoRoot, 'packages/repl/src/common/generated-config-templates.json'), path.join(distDir, 'generated-config-templates.json'));
log(`  ✓ dist/provider-capabilities.json copied`);

// ---- sanity check: helper script depth contract -------------------------

// Verify the layout contract: a known helper script must be exactly
// HELPER_SCRIPT_DEPTH_TO_DIST levels below dist/. If a future refactor
// adds an intermediate directory, this fails the build instead of
// silently breaking loadKodaXSDK() at runtime in user installs.
const sampleHelper = path.join(distDir, 'builtin/skill-creator/scripts/utils.js');
if (!existsSync(sampleHelper)) {
  console.error('[build-bundle] ERROR: sample helper script missing at expected path:', sampleHelper);
  process.exit(1);
}
const distRelativeDepth = path
  .relative(distDir, path.dirname(sampleHelper))
  .split(/[\\/]/)
  .filter(Boolean).length;
if (distRelativeDepth !== HELPER_SCRIPT_DEPTH_TO_DIST) {
  console.error(
    `[build-bundle] ERROR: helper script depth contract violated. ` +
    `Expected ${HELPER_SCRIPT_DEPTH_TO_DIST} levels, got ${distRelativeDepth}. ` +
    `Update HELPER_SCRIPT_DEPTH_TO_DIST + utils.js loadKodaXSDK() relative path.`,
  );
  process.exit(1);
}
log(`  ✓ helper depth contract: ${distRelativeDepth} levels (matches HELPER_SCRIPT_DEPTH_TO_DIST)`);

// ---- copy other dist artifacts that bin uses -----------------------------

// Root tsconfig produces dist/cli_commands.js etc. that kodax_cli.ts imports
// via "./cli_commands.js". Now that kodax_cli is a single bundle, those
// files are inlined and the per-file dist artifacts are not needed in the
// published tarball. But ACP server type declarations and SDK .d.ts may
// still be useful — generate them via tsc separately if needed (out of scope
// for this script).

// ---- write esbuild metafile (opt-in) -----------------------------------

// Preserve the workspace's module/worker/resource-relative layout. Artifact
// subpaths stay separate from the core graph and never load renderers at startup.
const artifactRoot = path.join(repoRoot, 'packages', 'artifacts');
const artifactPkg = readPkg(path.join(artifactRoot, 'package.json'));
for (const [name, version] of Object.entries(artifactPkg.dependencies)) {
  if (rootPkg.dependencies[name] !== version) {
    throw new Error(`Root dependency ${name} must match the Artifact workspace (${version}).`);
  }
}
const artifactOutput = path.join(distDir, 'artifacts');
cpSync(path.join(artifactRoot, 'dist'), path.join(artifactOutput, 'dist'), {
  recursive: true, filter: (source) => !source.endsWith('.tsbuildinfo'),
});
cpSync(path.join(artifactRoot, 'skills'), path.join(artifactOutput, 'skills'), { recursive: true });
cpSync(path.join(artifactRoot, 'LICENSE'), path.join(artifactOutput, 'LICENSE'));
log('  OK Artifact subpaths/resources staged: dist/artifacts/{dist,skills,LICENSE}');

if (writeMetafile) {
  const meta = {
    bootstrap: bootstrapResult.metafile,
    resume: resumeResult.metafile,
    cli: cliResult.metafile,
    sdk: sdkResult.metafile,
    worker: workerResult.metafile,
    constructedHandlerWorker: constructedHandlerWorkerResult.metafile,
    generatedAt: new Date().toISOString(),
  };
  writeFileSync(
    path.join(distDir, 'bundle-meta.json'),
    JSON.stringify(meta, null, 2),
    'utf8',
  );
  log(`  ✓ dist/bundle-meta.json (esbuild analysis)`);
}

assertNoRawAgentDynamicImport(distDir);
log(`  OK bundle import guard: no raw ./agent.js dynamic import`);
assertSemanticWorkerSidecar(distDir);
log(`  OK worker sidecar guard: dist/semantic-worker.js present`);
if (!existsSync(path.join(distDir, 'sandbox-network-broker.js'))) {
  throw new Error('[build-bundle] sandbox-network-broker.js sidecar is missing.');
}
log('  OK worker sidecar guard: dist/sandbox-network-broker.js present');
if (!existsSync(path.join(distDir, 'constructed-handler-worker.js'))) {
  throw new Error('[build-bundle] constructed-handler-worker.js sidecar is missing.');
}
log(`  OK worker sidecar guard: dist/constructed-handler-worker.js present`);

// ---- summary -------------------------------------------------------------

log('');
log('Bundle complete:');
log(`  Bootstrap: ${(bootstrapBytes / 1024).toFixed(0)} kB → dist/kodax_bootstrap.js`);
log(`  Resume:    ${(resumeBytes / 1024).toFixed(0)} kB → dist/kodax_resume.js`);
log(`  CLI:  ${(cliBytes / 1024).toFixed(0)} kB → dist/kodax_cli.js`);
for (const name of sdkEntryNames) {
  const label = name === 'index' ? 'SDK (root) ' : `SDK ${name.replace('sdk-', '/')}`.padEnd(11);
  log(`  ${label}:  ${(sdkBytesByEntry[name] / 1024).toFixed(0)} kB → dist/${name}.js`);
}
log(`  SDK /browser:  ${(browserSdkBytes / 1024).toFixed(0)} kB → dist/sdk-browser.js`);
log(`  Builtin skills: dist/builtin/`);
log(`  Worker:         dist/semantic-worker.js`);
log(`  Handler worker: dist/constructed-handler-worker.js`);
log(`  Shared chunks:  dist/chunks/`);
log('');
log('Next: `npm pack` to produce the publish-ready tarball.');
