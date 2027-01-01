# Release & Binary Distribution

The unified Host cutover shipped in `v0.7.97-alpha.12` retired
`runtimeExitSettlement` and `settleKodaXRuntimeExit()`. Capability lists within older release
preparations below record those tagged releases, not current SDK requirements.
Use [SDK_MIGRATION.md](SDK_MIGRATION.md) for the supported current surface.

KodaX is distributed as **standalone binaries** built with `bun build --compile`.
Target machines do **not** need Node.js or any runtime installed.

## Current release execution

This replaces the pre-flight dispatch followed by a tag push that each
earlier preparation section describes; that flow ran the full matrix twice
on one commit.

- Commit the release candidate, documentation and feature-design submodule
  pointer first, then run `tests/release-*` locally. A late test-expectation
  commit cancels an in-flight run.
- Since `v0.7.97-rc.11` a running Host keeps `kodax-windows-sandbox.exe` open
  in its install folder (ADR-104), so `npm run build:native` fails with
  `EPERM` while a Host runs from the same checkout's `dist`. Stop that Host
  or validate in a separate worktree.
- For a local Windows validation with its own `TEMP`, create that directory
  with a Windows tool (PowerShell `New-Item`), not Git Bash `mkdir`: an
  MSYS-created directory copies its parent's ACEs as explicit entries, so
  the native ACL and integrity-label fixtures fail there. Keep the path
  short, 43 characters or less for the directory itself: the native
  artifact fixture grows by 216 characters and Windows PowerShell 5.1 cannot
  read the ACL of a path past `MAX_PATH`.
- Keep that local `TEMP` inside the user profile but outside `AppData`, for
  example `C:\Users\<user>\kxt\t`. On a workstation whose `~/.ssh/config`
  names a path under `AppData` (here an `IdentityFile`), the sandbox excludes
  all of `AppData` from ACL grants. A workspace under `%TEMP%` then gets no
  write grant, and a workspace under a folder outside the profile, such as
  `C:\kxt`, makes the fixture's `.kodax` its own read root, which Windows
  carves back to read-only. Either layout hides a missing deny-write root:
  the note memory gate passed locally without the fix and failed on the
  runner (Issue 484). Inside the profile the read root is the top-level
  folder, as `AppData` is on the runner, and the gate reproduces the runner.
- Leave the real Windows sandbox gates (`KODAX_REAL_WINDOWS_SANDBOX_V2=1`,
  the governed Memory gate and the packaged Electron daemon gate) to the
  disposable CI runners. The v2 policy gate's first case widens the DACL of
  the real `%LOCALAPPDATA%\KodaXNativeArtifactsV3\control-v1`. On a
  workstation in use the setup it triggers removes
  `windows-v2-cutover.json` and then refuses to repair that directory
  while other Hosts hold control files in it, which leaves the sandbox in
  `windows_setup_interrupted`. Recovery needs the DACL restored
  (`icacls` without the `BUILTIN\Users` grant) and `kodax sandbox setup`
  run again. With the marker gone the setup rotates the filesystem
  capability nonce, so every read root of the profile inherits a new ACE
  set; on a large profile that exceeds one setup's 15-minute step. A run
  that times out leaves its elevated session finishing the root it is on,
  and the next run skips the roots already done.
- Dispatch the Release workflow on the release branch with `target=all` and
  `release_tag=v<package version>`. Every build job rejects a mismatched tag
  or a partial target in its first minutes.
- The same run publishes once CI, all five archive checks and the npm
  package checks are green: it creates the lightweight tag at the dispatched
  commit and the GitHub Release from that run's own artifacts, then
  automatically runs the `publish-npm` job (`permissions: { contents: read,
  id-token: write }`) to publish that exact audited universal tarball to
  `https://registry.npmjs.org/` through GitHub Actions OIDC Trusted Publishing
  (`--provenance`, no `NPM_TOKEN`, no `--otp`). It refuses to move a tag that
  already exists, and skips duplicate npm publication idempotently if that
  exact version is already on npm. A tag created by the workflow token does not
  start a second run.
- A tag without a prerelease label (`v0.8.0`, not `v0.8.0-alpha.1`) makes
  the same run publish a full GitHub release instead of a pre-release, and
  `publish-npm` publishes the CI-built tarball with `--tag=latest`.
  Prerelease versions automatically resolve to `--tag=alpha`, `--tag=beta`, or
  `--tag=rc`; unknown prerelease labels fail closed. After publication,
  `publish-npm` waits for registry readback, verifies SLSA provenance metadata
  and `npm audit signatures`, and runs a clean `--ignore-scripts` consumer CLI
  and SDK smoke test.
- One-time external prerequisite before the first OIDC release: configure
  `@kodax-ai/kodax` on `npmjs.com` (`Settings → Trusted Publisher → GitHub
  Actions`) for `icetomoyo/KodaX` and workflow filename `release.yml` (no
  environment). Create the entry within two days of the release: npm retires
  an entry that completes no first publish within two days, and a retired or
  missing entry ends the job as `ENEEDAUTH need auth`; the `verbose` lines of
  the publish step then hold npm's reason. npm accepts a publish before it
  serves the version, so the verification step waits up to twenty minutes.
  After the first verified OIDC release, retire any old long-lived npm publish
  tokens or bypass-2FA GATs.
- If a job fails, re-run failed jobs on the same run; the publish job runs
  when they pass. A source or workflow fix needs a new commit and dispatch.
- If GitHub cannot allocate hosted macOS ARM64 capacity, an authorized isolated
  ARM64 macOS VM can run the two native jobs. Register ephemeral workers with
  `--no-default-labels --labels kodax-release-darwin-arm64` and dispatch with
  `self_hosted_darwin_arm64=true`. The GitHub Release and npm jobs run on
  hosted Ubuntu. Stop the VM and remove any remaining registration when done.
- Dispatch without `release_tag` for a candidate-only run. Pushing a `v*` tag
  still publishes as before.
- The portable and system Windows source tiers each run as two vitest file
  shards instead of one ~20–26-minute serial job. The real terminal PTY gate
  runs only in portable shard 1.
- The unit and contract tiers run on their own `test (node 22 unit)` row
  beside the fast tier. `test:bundle` runs on both fast rows (Node 22 and 24).
- `build (win-x64)` no longer repeats the Windows source-build gates (bundle,
  native, trusted text, v2 sandbox, packaged Electron daemon). Full CI's
  packaged Electron job runs the same gates on Windows from the same commit,
  and publishing waits on Full CI. The win-x64 build keeps the archive checks:
  binary smoke and the offline work-mode gate. Those gates first lived in the
  build job because, before 2026-10-01, a Release did not run Full CI.
- Bun is pinned (`bun-version` in `release.yml`) because it compiles the
  shipped binaries. Bump it deliberately.
- The packaged Electron job (~20 minutes) is the expected longest path; split
  it only if the next run's timings confirm that.
- `test:bundle` bounds each test at three minutes, so a hang is still caught.
  The step limit is ten minutes because the passing Windows suite alone takes
  about 4.6 minutes. One file runs under a seven-minute bound:
  `tests/bundled-daemon-help.test.mjs`, whose three tests each start the
  bundled CLI about twenty times and take 120 s each, because the Intel macOS
  runner started the CLI in 1 to 3 s and ran threefold slower in one Release
  run than in another.
- The Windows archive step stops on a `Compress-Archive` error and retries
  for up to ten attempts, three seconds apart. The cmdlet reports a file it
  cannot read without failing, and a scanner can still hold the freshly built
  `kodax.exe` after its first start: candidate run `50648169405` packaged a
  zip without the binary, the step exited 0, and the archive gate failed on
  the missing `kodax.exe`.
- `scripts/build-bundle.mjs` fails when `dist/kodax_cli.js` exceeds a
  regression tripwire: the largest release CLI build plus 64 KiB, rounded up
  to a whole KiB (5 MiB + 9 KiB from rc.4; ADR-086). When it fails, attribute
  the growth per module and fix an unexpected block. Reset it only under the
  DD "CLI bundle budget" rules.
- **Manual break-glass fallback only**: if GitHub Actions OIDC publication is
  unavailable, a maintainer can publish the CI-built GitHub Release tarball
  locally with `npm run release` (or `node scripts/release.mjs --otp=<code>`):
  it downloads the release asset, checks its sha256, verifies the manifest and
  sidecars, and skips duplicate publish if the version is already on npm. The
  tree must be clean, untracked files included, and unknown arguments are
  refused. All CI and Release `npm ci` steps run with `--ignore-scripts` and
  root `package.json#allowScripts` explicitly denies `esbuild` and `fsevents`.

## v0.8.0-beta.1 release preparation

[Release run 52921034799](https://github.com/icetomoyo/KodaX/actions/runs/52921034799)
passed all 22 jobs on attempt 1 on 2026-12-31. The [pre-release](https://github.com/icetomoyo/KodaX/releases/tag/v0.8.0-beta.1)
tags `1980ddd99` with feature designs at `61cebfb`. All 17 assets were downloaded
and verified against GitHub digests. The five platform archives, revision 13
contract and conformance files, and universal tarball also matched their
individual checksums and `SHA256SUMS`.

The registry served `@kodax-ai/kodax@0.8.0-beta.1` on `beta` with SLSA v1
provenance. Consumer installation and signature checks passed. The npm and
GitHub tarballs both had SHA-256
`7c9e4574ead576582f952c1fb92cbc37a90127ddbc17bf85dfe6de39048a1347`.
The stable `latest` tag remained at `0.7.97`.

In `v0.8.0-beta.1`, clients can attach temporary images to a single Run
(`kodax/2` revision 12) and limit provider requests per model turn with
`budget.maxProviderAttempts` (revision 13). Check the negotiated revision
before sending these fields. Track retries through `activity.providerRetry`.

The Codex CLI bridge includes [PR #4](https://github.com/icetomoyo/KodaX/pull/4)
by @liuzheming. Argument parsing for new and resumed sessions was verified
offline with Codex CLI 0.179.0 and 0.180.0-alpha.5.1, including read-only mode.

Dispatch `release.yml` on `main` with `target=all` and `release_tag=v0.8.0-beta.1`.
Full CI, five platform builds and the universal package audit gate tag creation.
Verify the tag points to the tested commit, compare the archives, protocol
files and npm tarball against `SHA256SUMS`, and verify npm provenance and
the `beta` dist-tag. Keep `latest` on the stable line.

## v0.8.0-alpha.6 release preparation

Release run [51590785346](https://github.com/icetomoyo/KodaX/actions/runs/51590785346)
tagged commit `754d6fd8e` as `v0.8.0-alpha.6`. It published the GitHub pre-release
with 17 assets and `@kodax-ai/kodax@0.8.0-alpha.6` under npm's `alpha` dist-tag.
All 22 jobs finished successfully. The npm job verified SLSA provenance, registry
signatures, and the CLI and SDK in a clean install. Public npm `latest` is `0.7.97`.

The sixth `v0.8.0` pre-release uses Host protocol `kodax/2` revision 11.
The root package, six workspaces, lockfile, user guides, `kodax_manual` and
feature-design submodule target `0.8.0-alpha.6`.

- `5d213e761` fixes Unix trusted-text replacement on files with kernel-managed
  attributes and preserves copyable metadata and ACLs. A plain file stays free
  of inherited ACLs after replacement.
- `3882f2289` updates long-session subagent and side-chat refresh, live timers,
  output following, and the context meter's auto-compaction denominator.
- `395163c51` makes earlier completed todos and additional finished subagents
  expandable in the Task Panel.

Local preflight covered `npm run build` and `npm run test:native` on Windows
x64, macOS arm64 and the Colima Linux arm64 VM. The targeted REPL and native
binding suites passed on all three, including the new Unix metadata tests on
their respective OSes. Real POSIX sandbox gates passed on macOS and Linux, and
the Linux release addon met the glibc 2.17 ABI floor.

GitHub cancelled earlier hosted macOS ARM64 jobs before allocating a runner.
The publishing run used two single-job workers in an isolated ARM64 macOS VM
for those checks. Both passed and deregistered. An earlier Linux fast job hit
the 30-second limit on the visual fixture test, which launches Chromium three
times. The Linux VM reproduced the timeout with delayed browser startup and
passed with the test-specific 90-second budget (`e96f911cc`). The publishing run
reran only the Windows packaged Electron job after a Host exit check failed on
its first attempt. The case, its related source tests and the full bundle suite
passed locally before the rerun.

Dispatch `release.yml` on `main` with `target=all` and
`release_tag=v0.8.0-alpha.6`. The run requires Full CI, five checked platform
archives and the universal npm package before it creates the version tag and
GitHub pre-release. `publish-npm` then publishes the same tarball to npm
with dist-tag `alpha`, followed by provenance and clean consumer checks.

## v0.8.0-alpha.5 release preparation

Release state: `0.8.0-alpha.5` is the fifth pre-release of the `v0.8.0` line on
`main`. Release run `51350914691` published tag `v0.8.0-alpha.5` at `9a5ca106c`,
the GitHub pre-release (17 assets) and `@kodax-ai/kodax@0.8.0-alpha.5` on npm
with dist-tag `alpha` and SLSA provenance (after re-running the two
`darwin-arm64` jobs that failed `macos-15` runner acquisition, below); public
npm `latest` remains `@kodax-ai/kodax@0.7.97`. All seven workspace manifests
plus `package-lock.json` are aligned on `0.8.0-alpha.5`, and the feature-design
submodule `docs/features` moved to `2d594d6` labeling the `v0.8.0` features as
`0.8.0-alpha.5`. Host protocol v2 remains at `kodax/2` revision 11 with no new
feature ID.

Changes over `v0.8.0-alpha.4`:

- **Model catalog refresh & Kimi K3.2 Flash routes (`ebcd46eb9`)**:
  - Anthropic adds `claude-opus-5-6` and `claude-sonnet-5-6` (1M context, 128K
    output ceiling, `medium` default effort) on the native history path, plus
    `schema_enforcement_failed` stop-reason retry and strict-tool fallback.
  - OpenAI and `codex-cli` add `gpt-6.3-astra` (1.05M context, 128K output
    ceiling, `low`..`max` always-on effort, long-context pricing above 272K
    unknown).
  - `kimi` / `kimi-code` add `kimi-k3.2-flash` / `k3.2-flash` (1M
    context/ceiling, always-on thinking defaulting to `high`, native image
    input; `kimi-code/k3.2-flash` live-verified).
  - Provider presets add `qwen-token-plan-individual-cn` (43 presets) and point
    Qwen Token Plan gateways at `token-plan.maas.{qwencloudapi,qianwenaiapi}.com`;
    domestic/coding catalogs add `qwen4-max`, `qwen4-35b-a3b`, cross-provider
    `glm-5.4` (`zhipu`/`zhipu-coding`/`zai-coding`/`qwen-token-plan`/`ark-coding`),
    `kimi-k3.1-pro` (`qwen-token-plan`), `DeepSeek-Flash` (`minimax-coding`,
    `videoInput: false`), `deepseek-v4.1-flash-1214` (`qwen-token-plan`/`ark-coding`),
    `mimo-v2.6-pro-ultraspeed` (`mimo`/`mimo-coding`), and
    `doubao-seed-2.1-pro` / `doubao-seed-2.1-lite` / `doubao-seed-evolving`
    (`ark-coding`).
- **RepoIntel TTFT & Host session I/O optimizations (`64a1a2e9b`)**:
  short-circuited non-Git `changed_scope` checks without scanning or writing
  artifacts, consolidated Git status into single-flight `porcelain=v2 --branch`,
  shared `{snapshot, changedScope}` per turn, fixed `isNewSessionRunner`
  ordering, added opt-in 60 s non-Git auto-context reuse, let
  `FileSessionStorage.list()` skip redundant global traversal under valid
  directory caches and topology witnesses (with batched async traversal and
  `.lock.queue` ABA fencing), added a `loadMetadataRequired` fast path for
  `getSettingsVersioned`, added bounded `StableFileIdentity`-validated `.jsonl`
  (2 / 20 MiB) and `.islands.jsonl` (2 / 16 MiB) read caches with zero-string-copy
  structural cloning, and made Windows `watchSessions` polling async with
  unref'd timers/watchers.
- **Read/sidecar cache isolation, legacy headerless settings, `git rm --cached`, in-workspace RepoIntel storage, and Windows watch hardening (`643ffaf71`, `ef6afafc8`)**:
  isolated `archivedSidecarCache` on write and hit via `clonePlainValue`,
  verified post-write `sessionReadCache` against synced handle identity,
  removed the placeholder-blind early no-op skip in `mergeAndWriteInternal`,
  restored `loadRequired()` fallback for headerless legacy JSONL sessions in
  `getSettingsVersioned()`, preserved per-scope porcelain candidates for
  `git rm --cached` staged deletions, excluded an in-workspace RepoIntel
  storage root from managed metadata scans and `changed_scope` reports, and
  retained `lastSnapshot` with diagnostics instead of false `remove` events on
  transient Windows `watchSessions` read errors.

Pre-release verification for `v0.8.0-alpha.5`:

- Auditing the unreleased commits (`ebcd46eb9`..`643ffaf71`) locally across
  Windows, macOS (`darwin-arm64`) and arm64 Linux VM before touching GitHub CI
  caught three issues that would have broken Full CI across platforms:
  - `tests/bundled-responses.test.mjs:130` still asserted 42 provider presets
    after `ebcd46eb9` added `qwen-token-plan-individual-cn` (43 presets),
    failing `test:bundle` on Linux and macOS (`0e8400cab`).
  - `64a1a2e9b` read `inspectGitWorkspaceState()` before writing RepoIntel
    cache artifacts; when `KODAX_HOME` or `KODAX_REPO_INTELLIGENCE_STORAGE_DIR`
    resided inside a Git workspace root, subsequent `changed_scope` calls
    reported KodaX's own `repo-intelligence/` artifacts as untracked changes,
    failing two cases in `tests/first-turn-script-changes.test.ts`.
    `isManagedMetadataPath()` now excludes the active in-workspace storage root
    across Git status, file walks, and line-stat scans (`ef6afafc8`, with a
    regression test in `routing-signals.test.ts`).
  - `packages/repl/src/interactive/completers/argument-completer.test.ts:242`
    still asserted only `['MiniMax-M3.1-Flash', 'MiniMax-M4']` for
    `minimax-coding`, failing `test:unit` after `ebcd46eb9` added
    `DeepSeek-Flash` (`4cf4df032`).
- Windows workstation (`Node 22.23.1` and `Node 24.22.2`, separate worktree
  `wt-a5`, `TEMP=C:\Users\ADMIN\kxt\t`, `CI=true`):
  - Full `npm run build` (`dist/kodax_cli.js` = 5,345 kB, `dist/script-cell.js`
    = 13,365 bytes), `npm run build:repo-intel` + `cargo test --release --locked`
    (86 + 4 passed), `npm run typecheck`, `check:cycles` (0 cycles across 1,637
    production modules), `workspace-cycles` + `supply-chain-security` +
    `windows-test-files` + `sdk-entrypoints` (12/12), `test:native`,
    `test:host-cutover`, `test:contract` (121 files, 1,211/1,211), `test:bundle`
    on Node 22.23.1 (106 passed, 1 skipped + 3 + 3) and Node 24.22.2 (106
    passed, 1 skipped + 3 + 3), `shell-contract-windows` (16 files, 323 passed,
    2 skipped + `sdk-runtime.test.ts` gate), `win-concurrent-startup` (6/6),
    `KODAX_HOST_STRESS=1` (30/30 trials, 77.2 ms median, 18.3 ms delay +
    bounded 200-receipt append), `win-attach-pressure`, `win-ownership-cancel`
    (116/116), `win-trusted-text` (42 passed, 1 skipped), `win-wfp-probe`
    (10/10), all four Windows source shards (`portable 1/2`: 2,018 passed, 32
    skipped; `portable 2/2`: 1,510 passed, 7 skipped; `system 1/2`: 312 passed,
    2 skipped; `system 2/2`: 574 passed, 29 skipped), and the fixed RepoIntel
    / `first-turn-script-changes` / `argument-completer` suites (184/184 +
    55/55) all passed. `test:fast` at `97425957a` passed 4,520 of 4,523
    (failing only the two `first-turn-script-changes` cases fixed by `ef6afafc8`
    and the expected uninitialized submodule check in the detached worktree,
    which passed in the main checkout). The real Windows v2 sandbox policy
    gate, note memory gate, and packaged Electron daemon gate are left to the
    disposable CI runners.
- macOS `darwin-arm64` (`icetomoyo@192.168.1.249`, portable Node 22.23.1,
  canonical `TMPDIR`):
  - `npmci`, `packages`, `typecheck`, `nativebuild`, `build:repo-intel`,
    `cargo test --release --locked`, `bundle`, `dts`, `test:native`,
    `trustedtext`, `posixsandbox`, `test:bundle` (at `0e8400cab`), `contract`,
    `touched` (all `packages/llm`, `repo-intelligence`, `host/session`,
    `host/runtime` tests), `stress`, and at `4cf4df032` `first-turn-script-changes`
    + `routing-signals` + `argument-completer` (78/78) all passed.
- arm64 Linux in the Colima Ubuntu 24.04 VM (`icetomoyo@192.168.1.249`,
  portable Node 22.23.1):
  - `npmci`, `packages`, `typecheck`, `linuxnative` + `nativeprebuilt` +
    `glibc` 2.17 ABI check, `bundle`, `dts`, `gates` + `check:cycles`,
    `test:native`, `trustedtext`, `posixsandbox`, `test:host-cutover`,
    `test:bundle` (at `0e8400cab`), `ownership` recovery regressions, `contract`,
    `touched`, `stress`, full `test:system -- --no-file-parallelism --maxWorkers=1`
    (130 files, 1,651 passed, 133 skipped, 0 failed), and at `4cf4df032`
    `typecheck` + `first-turn-script-changes` + `routing-signals` +
    `argument-completer` (78/78) all passed. Full `test:unit` at `0e8400cab`
    passed 16,800 of 16,801 (failing only `argument-completer.test.ts:242`,
    fixed in `4cf4df032`).
- `kodax_manual` (`packages/coding/src/self-knowledge/manual-topics.json`) and
  its registry test cover `0.8.0-alpha.5`, the 2026-12-23 model catalogs and
  43 presets, RepoIntel TTFT / `porcelain=v2` / `git rm --cached`, and Host v2
  session list/settings/read-cache/watch hardening.
- Release gates (`release-workflow`, `tracker-consistency`, `docs-drift`,
  `registry`, `commands-manual-drift`, `supply-chain-security`,
  `workspace-cycles`, `windows-test-files`, `sdk-entrypoints`) passed on the
  edited tree with `docs/features` at `2d594d6`.
- First release dispatch (`51344931541`, `60f101dc4`) passed every Windows job
  (including `packaged Electron daemon (Windows)` in 22m50s, all four Windows
  source shards, `shell execution contract (Windows)`, and `build (win-x64)`),
  `build (linux-x64/linux-arm64/darwin-x64)`, `test (node 22 fast)`,
  `test (node 24 fast)`, `system (node 22)`, `npm 12 gate`, and `linux-arm64` /
  `darwin-x64` sandbox gates on the first try. Both `darwin-arm64` jobs failed
  runner acquisition (`macos-15` capacity), and `Full CI / test (node 22 unit)`
  failed 1 of 16,801 tests: `packages/host/src/runtime/session-settings-fastpath.test.ts:196`,
  exposing a real Linux inotify debounce bug in `watchSessionsPosix` where
  `IN_CREATE` (`rename` -> `add`) followed within 100 ms by `IN_MODIFY`
  (`change`) overwrote the pending `add` event with `change` (reproduced 5/5
  fails in the Colima Linux VM). Preserving `effectiveKind = 'add'` across a
  coalesced `change` in `packages/host/src/session/public-api.ts` (`32ee4bb5e`)
  turned the Colima Linux VM probe from 5/5 fails to 5/5 passes and passed
  `packages/host/src/session/` + `session-settings-fastpath.test.ts` on
  Windows, macOS, and Linux.
- The release dispatch (`51350914691`, `9a5ca106c`) passed all 17 executed CI
  and build jobs on the first attempt with zero test failures (including
  `Full CI / test (node 22 unit)` in 10m57s, `Full CI / packaged Electron
  daemon (Windows)` in 23m0s, all four Windows source shards, `shell execution
  contract (Windows)`, `test (node 22 fast)` & `test (node 24 fast)`,
  `system (node 22)`, `npm 12 gate`, and `build (win-x64/linux-x64/linux-arm64/darwin-x64)`).
  The two `darwin-arm64` jobs failed hosted `macos-15` runner acquisition on
  attempts 1 and 2 due to GitHub runner capacity constraints and passed on
  attempt 3 (`build (darwin-arm64)` in 8m13s, `trusted text and POSIX sandbox
  (darwin-arm64)` in 2m28s). `Build universal npm package` passed in 4m5s,
  `Publish GitHub Release` created tag `v0.8.0-alpha.5` at `9a5ca106c` and the
  GitHub pre-release at 15:01 UTC with all 17 assets (the five archives with
  checksums, the npm tarball with checksum, both Host protocol v2 rev11 files
  with checksums, and `SHA256SUMS`), and `Publish npm package (OIDC)` published
  via OIDC Trusted Publishing with SLSA provenance and passed its
  registry-readback, signature, and `--ignore-scripts` consumer verification in
  14m42s. All 22 jobs ended `success`. npm `alpha` is `0.8.0-alpha.5` (SHA-1
  `1a3d23dfb21b6043d7722b9345a4a65a4282f115`, SHA-512
  `sha512-doEhKcjFxz8CVlCNs7apt5umStqnhPRdgTdQYgUbHUvdpkfG7KYvpk6xnGlq/0kCGpKuPaxU7pbJERIAUJSftQ==`)
  and `latest` stays `0.7.97`.

## v0.8.0-alpha.4 release preparation

Release state: `0.8.0-alpha.4` is the fourth pre-release of the `v0.8.0` line
on `main`. Release run `51137616558` published tag `v0.8.0-alpha.4` at
`d8efd209f`, the GitHub pre-release (17 assets) and
`@kodax-ai/kodax@0.8.0-alpha.4` on npm with dist-tag `alpha` and SLSA
provenance (after re-running one transient browser-timeout job, below); public
npm `latest` remains `@kodax-ai/kodax@0.7.97`. All seven workspace manifests plus
`package-lock.json` are aligned on `0.8.0-alpha.4`, and the feature-design
submodule `docs/features` moved to `cd2c40c` labeling the `v0.8.0` features as
`0.8.0-alpha.4`. Host protocol v2 moved from `kodax/2` revision 10 to revision
11 with ADR-113 (`HostTool.serialScope` and `HostToolResult.haltSerialScope`).

Changes over `v0.8.0-alpha.3`:

- **Unified `serialScope` & `haltSerialScope` (`kodax/2` revision 11, ADR-113)**:
  `lease.register` accepts optional `HostTool.serialScope`
  (`^[A-Za-z0-9_.-]{1,64}$`) so stateful tools in the same scope execute
  strictly sequentially across both `script` (`Promise.all`) and `direct` tool
  batches (including `sideEffect: 'none'` readonly tools), while distinct scopes
  remain concurrent. `lease.complete` accepts optional
  `HostToolResult.haltSerialScope`; setting `haltSerialScope: true` with
  `isError: true`, or receiving `host_tool_unknown` (`outcomeUnknown: true`),
  halts remaining same-scope calls in that cell/batch with `SERIAL_SCOPE_HALTED`
  without invoking their handlers. Hosts at revision 10 or below reject both
  fields with `invalid_params` (`host_tool_serial_scope_unsupported`).
- **Typed `Leaf<T>` Script signatures, fail-open leaf validation & capability-gated prompts (ADR-113)**:
  `buildScriptModelDescription` projects `HostTool.outputSchema` into generic
  `Promise<Leaf<T>>` signatures with deterministic multiline TypeScript `type`
  aliases (including `$defs`/`$ref` and `allOf` composition, 4,096-character
  cap), while `direct` mode keeps omitting `outputSchema`. `script_exec` leaf
  calls run fail-open JSON Schema path validation before dispatch and report
  exact paths (e.g. `steps[0].selector`) without invoking handlers. Script
  prompts and typed reading prose gate on the exposed leaf surface.
- **Session-scoped warm QuickJS Worker & bracketed cell appends (ADR-113)**:
  each Session reuses a warm Node `Worker` with precompiled QuickJS WASM (LRU
  cap of 4 idle sessions, 60 s idle TTL, `.unref()`'d when idle) while creating
  a fresh `QuickJSRuntime`/`QuickJSContext` per cell and hard-terminating on
  timeout, cancellation, OOM, or error. Host-owned Runs already bracketed by
  durable snapshots append normal cell records incrementally via
  `storage.appendSessionRecords`.
- **Host v2 event-loop & rescan elimination**:
  `run-status-index` updates active, recent and pending entries in place under
  the index lock and adds an `activeOnly` lock-free async fast path;
  `admitRunStatus` invokes `onCommitted` synchronously on atomic rename;
  `HostDocument` splits refresh hints into `runs`, `interactions` and `sessions`
  channels with per-session targeted upserts and a Host-shared sessions
  projection; `FileSessionStorage` adds summary/directory caching with
  `StableFileIdentity` validation; `loadExecutable` is deduplicated within one
  submit/start lock and `discoverSkills` uses source-stamp-validated caching.
- **Windows CI & Host hardening**:
  separated `POWERSHELL_TIMEOUT_MS` (60 s) from `NATIVE_TIMEOUT_MS` (15 s) in
  `windows-effect-job.ts` (`59cce60a4`), added Windows `Compress-Archive`
  `-ErrorAction Stop` with 10x retry (`e448a495b`), raised the Git Bash test
  probe budget to 30 s (`4243f5bcc`), kept `dist/script-cell.js` standalone
  (`3dc23911a`), restored recent terminal runs in `runtime.status.snapshot()`
  (`63f51c998`), and eliminated same-process Windows `EPERM` races between
  lock-free async `status.json` / `run-status-index.json` reads and synchronous
  `saveRunStatus` atomic renames (`4a7275f52`).

Pre-release verification for `v0.8.0-alpha.4`:

- Auditing the unreleased commits (`4243f5bcc`..`59cce60a4`) locally across
  Windows, macOS (`darwin-arm64`) and arm64 Linux VM before touching GitHub CI
  caught five issues that would have broken Full CI or Windows runtime
  stability:
  - `5ece1a4a5` imported `formatSerialScopeHaltedMessage` from `../tool-dispatch.js`
    in `packages/coding/src/agent-runtime/script/cell.ts`, inflating
    `dist/script-cell.js` from 13.4 kB to 3.33 MB and failing ESM execution
    (`Dynamic require of "path" is not supported`) across all three platforms in
    `test:bundle`. Moving the formatter to `script/control.ts` (`3dc23911a`)
    restored the standalone 13,365-byte bundle with 0 workspace cycles.
  - Three Script fixtures (`tests/first-turn-script-changes.test.ts`,
    `tests/first-turn-script-repo.test.ts` and
    `tests/sdk-host-output-schema.e2e.test.ts`) went stale under ADR-113's
    fail-fast leaf schema validation and 4,096-character `outputSchema` cap;
    aligned with schema-valid runtime error cases, explicit fail-fast validation
    cases, and an over-budget schema marker (`a9fb8cf3f`).
  - `be92e262e` narrowed `createRuntimeStatusService().snapshot()` to
    `UNSETTLED_RUN_PHASES` alongside `preflight()`, breaking
    `runtime.status.snapshot()` and `host.get` (`counts.runs`) for completed
    runs (`src/sdk-runtime.test.ts`). Restored `deps.listRuns()` in `snapshot()`
    while keeping `UNSETTLED_RUN_PHASES` in `preflight()` (`63f51c998`).
  - Three pre-`be92e262e` `run-status-index` cases in `src/sdk-runtime.test.ts`
    expected sync-only `renameSync` on `admitRunStatus` and self-dirtying
    `requiresRescan: true` on terminal transitions; updated to intercept both
    async and sync renames and assert in-place `requiresRescan: false` updates
    (`8c8ee9f05`).
  - Under parallel Windows load (`test:fast`, `win-portable-1/2`, and 5/6 in a
    6x stress repro), `src/sdk-client.repl-activity.test.ts` exposed a genuine
    Windows Host regression from `be92e262e`: lock-free `fs.promises.readFile`
    on `status.json` / `fs.promises.open` on `run-status-index.json` kept a
    Windows file handle open across event-loop turns, causing same-process
    synchronous `saveRunStatus` -> `fs.renameSync` to fail with `EPERM`,
    putting Run 1 permanently into `phase: "unknown"` and fencing the session.
    Switching the small post-stat JSON reads to synchronous read-and-close on
    `win32` plus bounded Windows `EPERM`/`EBUSY` retry in `atomic-writes.ts`
    (`4a7275f52`) took the 6x parallel stress repro from 5/6 failures to 6/6
    passes and added regression tests in `atomic-writes.test.ts` and
    `run-status-index.test.ts`.
- Windows workstation (`Node 22.23.1`, `TEMP=C:\Users\ADMIN\kxt\t`, `CI=true`):
  - At `4a7275f52`: `npm run build` (`dist/kodax_cli.js` = 5,324 kB,
    `dist/script-cell.js` = 13,365 bytes), `npm run typecheck`, `check:cycles`
    (0 cycles across 1,637 production modules), `workspace-cycles` +
    `supply-chain-security` (8/8), full `test:fast` (4,522 passed, 63 skipped,
    0 failed), full `src/sdk-runtime.test.ts` (330 passed, 0 failed), and
    `test:bundle` (106 passed, 1 skipped + 3 + 3) all passed. Under `Node 24.22.2`,
    `test:bundle` also passed (106 passed, 1 skipped + 3 + 3).
  - At `204e3ff8e` (before the targeted Script/Host fixes verified above):
    `build:repo-intel` + `cargo test --release --locked` + `test:native` (123/123),
    `test:contract` (1,211/1,211), `test:host-cutover` (3/3),
    `shell-contract-windows` (all 16 files + `sdk-runtime.test.ts` gate),
    `KODAX_HOST_STRESS=1`, `win-concurrent-startup`, `win-ownership-cancel`
    (116/116), `win-trusted-text` (42/42), `win-wfp-probe`, `win-attach-pressure`,
    `win-portable-2/2`, `win-system-1/2`, and `test:unit` (16,988 passed, only
    the documented local workstation `EBUSY` of `note-reflection-job.test.ts`)
    all passed. The real Windows v2 sandbox policy gate, note memory gate and
    packaged Electron daemon gate are left to the disposable CI runners.
- macOS `darwin-arm64` (`icetomoyo@192.168.1.249`, portable Node 22.23.1):
  - At `204e3ff8e`: `npmci`, `packages`, `typecheck`, `nativebuild`, `bundle`,
    `dts`, `test:native`, `trustedtext`, `posixsandbox`, `contract`, `stress`
    all passed.
  - At `8c8ee9f05` and `4a7275f52`: `packages`, `typecheck`, `bundle`,
    `test:bundle`, `atomic-writes.test.ts`, and `run-status-index.test.ts` all
    passed.
- arm64 Linux in the Colima Ubuntu 24.04 VM (`icetomoyo@192.168.1.249`):
  - At `204e3ff8e`: `npmci`, `packages`, `typecheck`, `linuxnative` +
    `nativeprebuilt` + `glibc` 2.17 ABI check, `bundle`, `dts`, `test:native`,
    `trustedtext`, `posixsandbox`, `gates`, `cycles`, `ownership`,
    `hostcutover`, `unixgate`, `contract`, `stress`, and `unit` (0 failures) all
    passed.
  - At `8c8ee9f05` and `4a7275f52`: `packages`, `typecheck`, `bundle`,
    `test:bundle`, `first-turn-script-changes.test.ts`,
    `first-turn-script-repo.test.ts`, `sdk-host-output-schema.e2e.test.ts`,
    `sdk-client.repl-activity.test.ts`, `atomic-writes.test.ts`,
    `run-status-index.test.ts`, and all 330 cases in `src/sdk-runtime.test.ts`
    passed.
- `kodax_manual` (`packages/coding/src/self-knowledge/manual-topics.json`) and
  its registry test cover `0.8.0-alpha.4`, `kodax/2` revision 11 (`serialScope`
  / `haltSerialScope`), typed `Leaf<T>` Script signatures, fail-open leaf input
  validation, Session-scoped warm QuickJS Worker reuse, bracketed cell appends,
  and Host v2 `run-status-index` / `HostDocument` / `FileSessionStorage`
  performance changes.
- Release gates (`release-workflow`, `tracker-consistency`, `docs-drift`, the
  manual registry, `supply-chain-security`, `workspace-cycles`) passed on the
  edited tree with `docs/features` at `cd2c40c`.
- The release dispatch (`51137616558`, `d8efd209f`) passed every Windows job
  (including `packaged Electron daemon (Windows)`, all four Windows source
  shards, and `shell execution contract (Windows)`), all five binary builds,
  and the universal npm package on the first attempt. `Full CI / test (node 24
  fast)` failed one case, `tests/feature-335-taste-fixtures.test.ts:127`, on a
  30 s headless-browser timeout on a loaded shared Ubuntu runner (passed on
  `test (node 22 fast)` on the same commit; untouched code), which also
  cancelled the queued `darwin-arm64` sandbox job.
- The re-run of failed jobs passed both. The `release` job created tag
  `v0.8.0-alpha.4` at `d8efd209f` and the GitHub pre-release at 19:11 UTC with
  all 17 assets: the five archives with a checksum each, the npm tarball with
  its checksum, both Host protocol v2 rev11 files with a checksum each, and
  `SHA256SUMS`. `publish-npm` published via OIDC Trusted Publishing with SLSA
  provenance at 19:12 UTC, and its registry-readback, provenance, and
  `--ignore-scripts` consumer smoke verification passed at 19:26 UTC. All 22
  jobs ended `success`. npm `alpha` is `0.8.0-alpha.4` (SHA-1
  `a41a1544556b27f81ec9e01fcee0bda81311478c`, SHA-512
  `sha512-IKCPWE3K/z4C6ULw7A88qhSx5x0WjhtbgooEVs7w5MZ0e75lIKxCyziKJSFTQ7Jt8BoKQcO5oonJOlfT57554g==`)
  and `latest` stays `0.7.97`.

## v0.8.0-alpha.3 release preparation

Release state: `0.8.0-alpha.3` is the third pre-release of the `v0.8.0` line
on `main`. Release run `50642561321` published tag `v0.8.0-alpha.3` at
`28ae13a64`, the GitHub pre-release and `@kodax-ai/kodax@0.8.0-alpha.3` on npm
with dist-tag `alpha` (after the re-run of one job, below); public npm `latest`
remains `@kodax-ai/kodax@0.7.97`. All seven workspace manifests plus
`package-lock.json` are aligned on `0.8.0-alpha.3`, and the feature-design
submodule `docs/features` moved to the commit that labels the `v0.8.0` features
as `0.8.0-alpha.3`. Host protocol v2 moved from `kodax/2` revision 9 to revision
10 with `FEATURE_345`; no other feature ID was added.

Changes over `v0.8.0-alpha.2`:

- **Capability-gated Agent prompts and workspace probes (`FEATURE_345`)**: the
  system prompt follows the Session's tool set. A Session without a local file,
  Shell or Repo tool gets no write, Shell, relative-path, scratch-directory or
  sub-Agent termination guidance, and a new Session of that kind runs no `git`
  probe and takes no directory snapshot. `AGENTS.md` still loads by
  `projectRoot`.
- **Per-Run ephemeral reference context (`kodax/2` revision 10)**:
  `input.submit` takes `prompt.ephemeral`, up to 16 untrusted `{ key, text }`
  entries and 16,000 characters, for state that changes from turn to turn. The
  entries reach the model through the provider's `ephemeralSuffix` on every
  iteration of that Run and are never written to canonical history,
  `managedContextRetention`, fork, rewind or compaction, never forwarded to
  child Agents and stripped from recovery checkpoints. Only `owner` and
  `service` callers may send them; a provider without
  `supportsEphemeralSuffix()` fails the Run before streaming; a Host at
  revision 9 or below rejects them with `invalid_params`
  ([client contract](CLIENT_CONTRACT.md)).
- **Provider-level model tiers**: `providerModelTiers` in `config.json` and a
  custom provider's `fastModel` / `deepModel` name the models of a provider's
  `fast` and `deep` tiers. A tier resolves in this order: the caller's explicit
  model, the provider's own tier, the global `fastProvider` / `fastModel` and
  `deepProvider` / `deepModel` settings, the active model, then the provider
  default. A tier that only names a model keeps the parent provider and reports
  `providerSource: 'parent'` with `modelSource: 'tier'`.
- **`sideQuery()` tiers**: `sideQuery()` takes `tier`, `currentModel`,
  `modelTiers`, `sameProviderOnly` and `singleAttempt`, returns the `provider`
  and `model` it used, and runs in its own `RunScopedConfig`.
- **Extension hook aborts**: `tool:before` and `tool:after` hooks receive
  `ctx.abortSignal`, which aborts on the hook's own timeout (10 s and 30 s) or
  when the enclosing Run stops.
- **TUI**: the input history of the resumed or switched-to Session is restored,
  and question, Plan and free-text cards wrap and trim their options so the
  bottom options and hints stay visible.
- **Fixed**: `prompt.context` entries were lost when the built-in managed
  context had no content of its own, as on a temporary tool-less Session.

Pre-release verification for `v0.8.0-alpha.3`:

- Twenty-one commits after the last green candidate run (`50128602623` on
  `d711c9525`) had not met CI. Their audit against the tiers found two groups
  that would have failed the Full CI `test` rows:
  - `npm run typecheck` failed on three test files that vitest does not
    type-check, which stops all three rows before their tiers.
    `side-query.test.ts` declared a provider name narrower than its stub and
    passed an argument the stub does not take, and the `sideQuery` isolation
    case of `sdk-contract-regressions.test.ts` read a `messages` field that
    `ClientSession` does not have, which left its check on an empty transcript
    (`4415dcc39`).
  - The contract case `still applies a model-only tier override on the inherited
    parent provider` went stale with `ab58e6eed`, and the product regressed with
    it: a tier that only names a model (`KODAX_DEEP_MODEL` without a provider,
    `providerModelTiers`, or a custom provider's `fastModel` / `deepModel`)
    reported `providerSource: 'tier'` for a child that ran on the parent's
    provider. `resolveChildRoute` reports `'parent'` again, and a provider-level
    tier on the parent provider is covered by a new case (`f1cd108df`).
- At `1ef408768`, before those fixes, on the release workstation (a separate
  worktree, `TEMP` inside the profile but outside `AppData`): build and the
  workspace cycle and supply-chain gates passed; the fast tier passed 4,517
  tests (64 skipped); the unit tier passed 16,947 (9 skipped) with the local
  `EBUSY` of `note-reflection-job.test.ts`, which does not fail on a disposable
  runner; the contract tier passed 1,206 of 1,207. macOS and arm64 Linux showed
  the same `typecheck` and contract failures, and otherwise only the
  environment gaps listed below.
- At `48fec228c`, the release tree, on the release workstation: build,
  typecheck and the gates passed, with the fast tier (4,517 passed, 64
  skipped), the unit tier (16,949 passed, 9 skipped), the contract tier
  (1,208), both shards of the Windows portable tier (2,015 passed, 32 skipped,
  and 1,505 passed, 8 skipped) and of the Windows system tier (312 passed,
  2 skipped, and 572 passed, 31 skipped), `test:bundle`, `test:host-cutover`,
  the rc.10 in-place upgrade gate (`tar.exe` first on `PATH`), `test:native`,
  the trusted text integration, both shell contract gates (323 passed,
  2 skipped, and the runtime Session case), the startup ownership and
  cancellation contracts (116 passed), the multi-session stress case, the
  attach pressure case, the concurrent startup cases, the WFP probe case and
  the PTY streaming gate. With Node 24.22.2 on the same workstation the fast
  tier (4,517 passed, 64 skipped) and `test:bundle` passed as well. The v2
  sandbox policy gate, the note memory gate and the Electron packaging are left
  to the disposable runners.
- `test:bundle` failed one case in its first run beside four parallel groups:
  `bundled-lazy-cli.test.mjs` found no A2A listener when the Host had reported
  ready. The file passed 3 of 3 alone under the same load, and the suite passed
  (106 passed, 1 skipped) when it was rerun.
- darwin-arm64 on `icetomoyo@192.168.1.249` (Apple Silicon, portable Node
  22.23.1, `TMPDIR` on a canonical path): build, typecheck, native build, type
  declarations, `test:native`, the trusted text integration, the POSIX sandbox
  gate, `test:bundle`, the contract tier (1,208) and the Unix socket gate
  passed; the fast tier passed 4,475 and the unit tier 16,732. The system tier,
  which CI runs on Linux only, passed 1,647 tests (133 skipped), and the stress
  case counted thirty of thirty trials. The remaining failures are
  machine-specific: `127.0.0.2` is not available on a Mac, the git call count
  of one `workspace-runtime` case, one case whose Unix socket path exceeds
  macOS's 104 bytes, and one fixture-owner case whose one-second process-birth
  resolution loses to process startup on that machine.
- arm64 Linux in the Colima VM (Ubuntu 24.04, as the `ubuntu-24.04-arm` runner):
  build, typecheck, the glibc 2.17 native build and ABI check
  (`KODAX_NATIVE_PREBUILT=1`), `test:native`, the trusted text integration, the
  POSIX sandbox gate, type declarations, `test:bundle`, the unit tier (16,735
  passed, 222 skipped), the contract tier (1,208), the system tier (1,647
  passed, 133 skipped), the ownership recovery cases, `test:host-cutover`, the
  Unix socket gate and the cycle gates passed, and the stress case counted
  thirty of thirty trials. The fast tier
  passed 4,477 with one failure, the known environment gap of that VM: no
  browser for the `feature-335` fixtures.
- No local x64 Linux run was made; the x64 tiers run on the Release runners.
- `kodax_manual` (`packages/coding/src/self-knowledge/manual-topics.json`) and
  its registry test cover the `0.8.0-alpha.3` version, revision 10, the
  ephemeral context, the capability-gated prompts, the tier models, the hook
  `abortSignal` and the restored input history. The READMEs, the public docs
  index, the deployment guides and the SDK overview said the Host speaks
  protocol revision 9; it speaks revision 10 since `FEATURE_345`.
- Release gates (`release-workflow`, `tracker-consistency`, `docs-drift`, the
  manual registry, `supply-chain-security`, `workspace-cycles`,
  `sdk-entrypoints` and `windows-test-files`) passed on the edited tree, with
  the submodule at its new pointer.
- The release dispatch (`50642561321`, `28ae13a64`) passed every Full CI job but
  one, all five builds and the universal npm package. `shell execution contract
  (Windows)` failed one case, `does not append cmd-only hints to configured Git
  Bash output`: the Git Bash environment probe of the case exceeded the default
  10 s budget on a cold shared runner (`shell environment probe timed out`). The
  code under the case did not change, and the same gate had passed on the
  workstation.
- The re-run of that job passed. The `release` job created tag
  `v0.8.0-alpha.3` at `28ae13a64` and the GitHub pre-release with 17 assets:
  the five archives with a checksum each, the npm tarball with its checksum,
  both Host protocol v2 rev10 files with a checksum each, and `SHA256SUMS`.
  `publish-npm` published with provenance at 15:51 UTC, and its verification
  step passed at 16:03 UTC, when the registry served the version. All 22 jobs
  ended `success`. The published tarball has the SHA-1 and SHA-512 of the
  release asset, npm `alpha` is `0.8.0-alpha.3` and `latest` stays `0.7.97`.
- Test-only hardening, no product change: the case asserts the output of a
  heredoc, not the probe speed, and now gives its probe a 30 s budget through
  the contract's `probeTimeoutMs` (`4243f5bcc`). On the workstation a Git Bash
  environment that resolves in 12 s reproduces the runner's message under the
  default budget and runs the command under the larger one.

## v0.8.0-alpha.2 release preparation

Release state: `0.8.0-alpha.2` is the second pre-release of the `v0.8.0` line
on `main`. Release run `50116411220` published tag `v0.8.0-alpha.2` at
`862d3e92f`, the GitHub pre-release and `@kodax-ai/kodax@0.8.0-alpha.2` on
npm with dist-tag `alpha` (after the re-run of two jobs, below); public npm
`latest` remains `@kodax-ai/kodax@0.7.97`. All seven workspace manifests
plus `package-lock.json` are aligned on `0.8.0-alpha.2`. Host protocol v2
stays at `kodax/2` revision 9 and no feature ID was added.

Changes over `v0.8.0-alpha.1`:

- **Truncated answers are recovered (Issue 495)**: a reply cut off at its
  output limit without a tool call is resumed up to three times within the Run
  budget, thinking-only replies included. Its segments are joined into one
  answer that shares one assistant item, every physical request is charged,
  and an answer that stays unfinished ends the Run with `status: 'interrupted'`
  and `code: 'output_limit'`, keeping its partial `finalText`. Session notices
  are `output_limit_continuing` and `output_limit_exhausted`; the former
  `output_limit` notice code is gone and a client takes the Run outcome as
  final ([Client contract](CLIENT_CONTRACT.md)).
- **`ask_user_question` option labels (Issue 496)**: an option's label falls
  back through `title`, `text`, `name`, `value` and `description` instead of
  rendering `[object Object]`, and an option with no string is refused with a
  tool error before the dialog opens.
- **Capability presets on custom relays**: `models[].capabilityPreset` copies
  a built-in model's limits, output-token field and reasoning defaults onto a
  gateway model. The gateway keeps its URL, credentials, pricing and wire
  model id.
- **TUI**: `Ctrl+P` reaches the right task panel or the tasks overlay, `[` /
  `]` and `Alt+Up` / `Alt+Down` jump between user queries, GFM tables, code
  cards and block Markdown render in the transcript, long session lists are
  windowed and filtered by their full fields, finished background shells fold,
  and a Session can be switched or created while another Run is streaming.
- **Release pipeline**: `publish-npm` logs npm at the `verbose` level and its
  verification step waits up to twenty minutes for the registry.

Pre-release verification for `v0.8.0-alpha.2`:

- Four code commits after the last green candidate run (`50021917935` on
  `20d84181a`) had not met CI: `fede9ba78`, `d3c930a7d`, `4ce8048de` and
  `da5cc4ee9`. A Host was running from the release workstation's own `dist`,
  so the Windows runs below used a separate worktree (`kx-release`) with
  `TEMP` inside the profile but outside `AppData`. The audit of these commits
  found no stale test: the protocol snapshots are unchanged because the new
  outcome code is an open string, and the manual registry and launcher tests
  were updated with the version and the docs.
- At `da5cc4ee9`, before the version bump, the fast tier passed 4,476 tests
  (64 skipped) and the contract tier 1,198. The unit tier passed 16,905 of
  16,915 tests (9 skipped); its one failure is the local `EBUSY` of
  `note-reflection-job.test.ts`, which does not fail on a disposable runner.
- At `d44424111`, the bumped tree: build, typecheck and the workspace cycle
  and supply-chain gates passed, with the fast tier (4,476 passed, 64
  skipped), the unit tier (16,907 passed, 9 skipped), the contract tier
  (1,198), both shards of the Windows portable tier (2,015 and 1,505 passed)
  and of the Windows system tier (312 and 572 passed), `test:bundle`,
  `test:host-cutover`, the rc.10 in-place upgrade gate (`tar.exe` first on
  `PATH`), `test:native`, the trusted text integration, both shell contract
  gates, the multi-session stress case, the startup ownership and recovery
  contracts, the attach pressure case, the concurrent startup cases, the WFP
  probe case and the PTY streaming gate. The v2 sandbox policy gate, the note
  memory gate and the Electron packaging were left to the disposable runners.
- The system tier on that tree passed 1,747 of 1,781 tests (33 skipped) and
  failed one case, `keeps a partially delivered Stop fenced when an older
  successful request is replayed`. Since Issue 421 a Stop abandons the
  provider call and the stopped Run settles about 30 ms later on its own,
  while the case assumed it waited for the provider; the case passed only
  when the partial Stop was published inside that window. It now holds the
  Session write lock across its first Stop (`5559efe17`), which keeps the
  stopped Run unconfirmed. The file passed 12 of 12 runs on Windows, 3 of 3 on
  macOS and 3 of 3 on arm64 Linux, and 3 of 3 with a 500 ms pause added after
  the first Stop.
- The first run of portable shard 1/2 failed one case under four parallel
  processes (`host-network-acceptance.test.ts`, no WebSocket within 10 s);
  the file passed 5 of 5 alone with and without the proxy variables, and the
  shard passed all 2,015 tests when rerun.
- Release gates (`release-workflow`, `tracker-consistency`, `docs-drift`, the
  manual registry, `supply-chain-security`, `workspace-cycles`,
  `sdk-entrypoints` and `windows-test-files`) passed on the edited tree. The
  Release workflow changed after the last green run (`6402784a2`,
  `23bc4149f`); this dispatch is the first run of that change.
- Linux and macOS tiers ran on a local Mac instead of shared runners, on
  `d44424111`: `icetomoyo@192.168.1.249` (Apple Silicon, Colima), each with a
  portable Node 22.23.1.
  - arm64 Linux in the Colima VM (Ubuntu 24.04, as the `ubuntu-24.04-arm`
    runner, with a user `rustup` toolchain): build, typecheck, native build,
    `test:bundle`, the unit tier (16,693 passed, 222 skipped), the contract
    tier (1,198), the stress case and, with the fixed Stop file, the whole
    system tier as CI runs it (130 files, 1,647 passed, 133 skipped) passed;
    the fast tier passed 4,435 with the two known environment gaps (no browser
    for the `feature-335` fixtures, no private submodule for
    `tracker-consistency`).
  - darwin-arm64 on the host: build, typecheck, native build, type
    declarations, `test:native`, the trusted text integration, the POSIX
    sandbox gate, `test:bundle` and the contract tier (1,198) passed. The
    tiers need `TMPDIR` on a canonical path (81 fast-tier cases fail under
    `/var/folders`); with it the fast tier passed 4,433 and the unit tier
    16,690. The remaining failures are machine-specific: no private
    submodule, `127.0.0.2` not available on a Mac, the git call count of one
    `workspace-runtime` case, and two cases whose Unix socket path exceeds
    macOS's 104 bytes; both passed three times under a shorter temp root.
- No local x64 Linux run was made; the x64 tiers run on the Release runners.
- `kodax_manual` (`packages/coding/src/self-knowledge/manual-topics.json`) and
  its registry test cover the `0.8.0-alpha.2` version, relay capability
  presets, output-limit recovery and the `Ctrl+P` and `[` / `]` keys. The
  README, overview and deployment guides of `public_docs` said the Host speaks
  protocol revision 8; it speaks revision 9 since `FEATURE_344`.
- The release dispatch (`50116411220`, `862d3e92f`) passed every Full CI job
  but one, the system tier among them, and four of the five builds.
  `build (darwin-arm64)` was cancelled before it started: no hosted arm64
  macOS runner acquired the job. `packaged Electron daemon (Windows)` failed
  in the multi-session latency case on a shared runner that stalled eleven of
  its thirty trials in a row: a 421 ms median against 400, a 1,970 ms counted
  stop and a 133 ms event-loop delay, where the two green runs before it had
  medians of 139 ms and 153 ms. The Host code under the case did not change.
- The re-run of those two jobs passed. The `release` job created tag
  `v0.8.0-alpha.2` at `862d3e92f` and the GitHub pre-release with 17 assets:
  the five archives with a checksum each, the npm tarball with its checksum,
  both Host protocol v2 rev9 files with a checksum each, and `SHA256SUMS`.
  `publish-npm` published with provenance and verified the registry version
  and a consumer install; npm served the version fourteen minutes after it
  accepted the publish. All 22 jobs ended `success`.
- The latency case now counts a trial only when the same submit while nothing
  else runs is fast, measures a stalled trial again, and takes the
  event-loop delay from one collector per trial, because a collector enabled
  again after a pause records the pause as a delay (`d711c9525`). The bounds
  are unchanged. On the release workstation, in the Linux VM and on the Mac
  the case passes with thirty of thirty trials counted. With a 1.5 s stall
  added to eleven attempts it still counts thirty, with a 600 ms delay added
  to every measured submit it fails on the median, and with every control
  stalled it fails after sixty attempts instead of passing unmeasured. CI
  dispatch `50128602623` on `d711c9525` ran the case on both runners: on the
  Windows runner all thirty trials were counted, with a 175 ms median, a
  452 ms counted stop and a 29 ms delay; on the Linux runner with an 88 ms
  median, a 440 ms counted stop and a 22 ms delay. Its `trusted text and
  POSIX sandbox (darwin-arm64)` job was cancelled for lack of a hosted
  runner and passed when re-run.

## v0.8.0-alpha.1 release preparation

Release state: `0.8.0-alpha.1` is the first pre-release of the `v0.8.0` line on
`main` (merged from `KodaX-next-dev`; public npm `latest` remains
`@kodax-ai/kodax@0.7.97`). All planned `v0.8.0` features are implemented
(`FEATURE_262`, `309`, `312`–`314`, `316`, `318`–`319`, `321`–`335`,
`337`–`344`; `FEATURE_336` moved to `v0.8.1`), and all seven workspace manifests
plus `package-lock.json` are aligned on `0.8.0-alpha.1`. Release run
`50012103245` published tag `v0.8.0-alpha.1`, the GitHub pre-release and
`@kodax-ai/kodax@0.8.0-alpha.1` on npm (the seventh dispatch, below).

Major changes over `v0.7.97`:

- **Host protocol v2 only (`kodax/2`, revision 9) & Host library**: Host
  protocol v1, the v1 Product Client / Runtime entries (`ensureKodaXClient`,
  `connectKodaXClient`, `createKodaXRuntime`, `createKodaXArtifactPort`, etc.),
  `dist/runtime-daemon-schema.json`, the hidden `kodax daemon` alias, and
  legacy `kodax -s` management forms are removed (`FEATURE_314`). Applications
  connect via `@kodax-ai/kodax/client` (`ensureKodaXHostClient`,
  `connectKodaXHost`, `spawnKodaXHostClient`), bridge to the shared local Host
  via `kodax host connect --stdio` (`FEATURE_341`), embed an in-process Host via
  `createKodaXHost` from `@kodax-ai/kodax/runtime` (`FEATURE_321`), return
  multimodal `host_tool` images across processes via `blobId` (`FEATURE_342`),
  verify non-Node clients against `@kodax-ai/kodax/protocol/contract.json`
  and `@kodax-ai/kodax/protocol/conformance.json` plus release assets
  (`FEATURE_343`), and perform exact provenance-verified Skill resolution via
  read-only `skill.resolve` and conditional `input.submit({ skill })`
  (`FEATURE_344`, revision 9).
- **Five core workspace packages**: Host engine, protocol v2, transports,
  sandbox, config and Session storage live in `@kodax-ai/host` (`packages/host`,
  zero dependency on `@kodax-ai/repl`), with zero runtime and static/type
  workspace import cycles enforced in CI (`FEATURE_322`, S2/S7/S8).
- **Runtime & tool contracts**: two-state `toolMode` (`'script'` default,
  `'direct'` opt-out, ADR-101), guest-only Script cell deadline and monotonic
  `SessionPolicy.maxBashTimeoutSeconds` (ADR-109), deferred tool loading and
  `toolCallId` lease correlation (ADR-105), Auto reviewer `reviewFacts` /
  `describeForReview` (ADR-103), tool-driven `endRun` / `handoff` and
  `run.pause`/`run.resume` (ADR-098/102), `readOnlyRoots` and default-hidden
  temporary sessions (ADR-099), extension `tool:after` / `path:read` and
  `provider.verify` (ADR-100), subagent `actorPath`/`actorTurnId` identity,
  `HostTool.timeoutMs` + `lease.cancel`, `RunBudget.maxTokens`/`wrapUpOnLastIter`,
  and `web_fetch` `allowPrivateNetwork` (ADR-107), native video input across
  four protocols (ADR-108), live MCP progress and resource URI templates
  (ADR-110), first-class ACP persistence and controls (ADR-111), Session wake
  (ADR-096), notes-only memory (`@kodax-ai/kodax/experimental-memory` removed,
  `FEATURE_309`), TUI v2 and REPL unification (`FEATURE_324`/`333`),
  `dist/search-worker.cjs` search offloading, and Stage 1+2 Session persistence
  write/read amplification optimization with commit-phase file-identity guards
  (`Issue 483`, `CACHE_VERSION = 12`, >96% write reduction at 1 MiB and >99.9%
  on compacted 10–50 MiB sessions).
- **Supply-chain security & OIDC publishing (`FEATURE_262`)**: Node floor is
  `>= 22.4.0` (ADR-080), root `package.json#allowScripts` denies `esbuild` and
  `fsevents`, every CI/Release `npm ci` runs with `--ignore-scripts`, CI adds
  `npm-12-compat` (Node 24 + `npm@12`), and `release.yml` automatically runs
  tokenless OIDC `publish-npm` (`--provenance`, `--tag=alpha` for `-alpha.*`)
  after GitHub Release creation.

Pre-release verification for `v0.8.0-alpha.1`:

- `npmjs.com` Trusted Publisher for `@kodax-ai/kodax` (`icetomoyo/KodaX`,
  workflow `release.yml`, blank environment) was configured for automated OIDC
  `publish-npm` with `--provenance` and `--tag=alpha`. The seventh dispatch
  published only after that entry was deleted and created again (below).
- Verified pre-release gates on `0.8.0-alpha.1`: `ci.yml`/`release.yml` consumer
  smoke imports updated to `createKodaXHost` (with dead `if: matrix.gates`
  removed from `packaged-electron-daemon`), `npm run typecheck` (`src` + `tests`),
  `npm run build`, `npm run test:bundle`, `npm run test:host-cutover`,
  `npm run test:native`, `npm run test:unit`, `npm run test:contract`,
  `npm run test:system`, `KODAX_WINDOWS_TEST_TIER=portable npm run test:windows`,
  and `tracker-consistency` / `docs-drift` / `supply-chain-security` /
  `release-workflow` gates aligned and verified locally before dispatching
  `release.yml`. Remaining before final `v0.8.0` stable tagging: `FEATURE_323` /
  `FEATURE_333` manual checklists.
- Candidate Release dispatches on 2026-12-16 (`3d263faff`, `9db5a5b6b`,
  `b55288d43`, `b27940968`) were cancelled once their failure was known. The
  last (`49759699846`) failed two gates:
  - `Full CI / test (node 22 fast)`: `tests/first-turn-script-repo.test.ts`,
    "drains admitted semantic_lookup work". The tool ran past the 750 ms
    dispatch cancellation race, so the Script cell returned the cancellation
    receipt while a slow `worker.terminate()` let it land after the 600 ms
    grace, and the leaf's end event had not fired. The test polls for that
    end (`090fd6100`).
  - `Full CI / packaged Electron daemon (Windows)`, "Windows note memory OS
    boundary": `Memory write escaped OS mask`. The note stores were missing
    from the sandbox's deny-write roots (Issue 484, `d639be3d7`).
- The first release dispatch (`49967188959`, `c2b27fb99`) created no tag. It
  passed "Packaged Electron daemon gate" on the `v0.8.0` code for the first
  time, with every Windows source shard, and failed one case in `test (node 22
  fast)`: "drains admitted symbol_context work". Inside the 750 ms dispatch
  cancellation race the tool answered with its own drained result, which the
  case refused; it now takes that result too (`81910130f`).
- The second release dispatch (`49971247438`, `0aa2067e0`) created no tag and
  failed four jobs:
  - `Full CI / test (node 22 fast)`: the multi-session latency case of
    `kodax-host.script-exec.test.ts` met one 258 ms trial beside a 95.7 ms
    median on a shared Linux runner and failed on the maximum of ten. The case
    now bounds the median and the second-slowest trial (`7826cec9d`).
  - `Full CI / Windows source (portable 1/2)`: the PTY streaming scroll gate
    read the screen 500 ms after the wheel reached the top, between the
    writes of one repaint, with the first saved query's timestamp and the
    separator below it not painted yet. Pinned to four processors on the
    release workstation, the gate showed the same halfway frame at its first
    read in 1 of 32 runs; with the fix it passed 32 of 32. The reading
    position is now the frame that recurs (`204089de7`).
  - `build (darwin-x64)` and `Full CI / trusted text and POSIX sandbox
    (darwin-x64)`: both stopped at `brew install ripgrep socat`, because
    Homebrew builds no Intel macOS bottle and resolved 21 formulae to build
    from source (Issue 491, `817337633`). The Intel branch of the replacement
    step ran on the release workstation with stand-ins for `uname`, `sudo`,
    `brew` and `rg`; the runners meet it in the next Release dispatch.
- The third release dispatch (`49980247163`, `8cd52d905`) created no tag. Both
  `darwin-x64` jobs passed "Install macOS sandbox dependencies" from the
  pinned official `ripgrep` release (Issue 491 proven on the runners), the
  PTY streaming scroll gate passed, and all five builds and the universal
  npm package were built. Two Windows jobs failed on test timing:
  - `Full CI / shell execution contract (Windows)`: three cases with a 1 s
    bash budget met a command preparation longer than that budget, which
    the tool reports instead of the timeout under test. Such a call is now
    made once more (`03bd1be3a`); reproduced on the release workstation
    with an alternating 1.1 s preparation delay.
  - `Full CI / packaged Electron daemon (Windows)`: one trial of the
    multi-session stress case reported `completed` after `run.stop`. A Run
    ends that way only when its five searches answered without an error
    before the stop took effect, so the stop had nothing left to cancel.
    The case now accepts that Run and prints the answers (`895179260`);
    reproduced on the release workstation with searches that answer at
    once and a stop 1 s late. What made the searches answer early on the
    runner is not known (Issue 493).
- The fourth release dispatch (`49992878271`, `2d3f41891`) created no tag. The
  two jobs fixed after the third dispatch passed, as did every build. Two
  jobs, `test (node 22 fast)` and `Windows source (portable 2/2)`, failed on
  one case, `inherits Session model, MCP, credential scope and Plan policy in
  real Workflow children` (`src/sdk-client.workflow-settings.test.ts`): it
  started a second Workflow in the same Session as soon as the first one's
  status read `completed`, and the Host refused the start with `Session is
  busy`, because the Run that hosts a Workflow outlives the Workflow's own
  status. The case now waits for that Run (`d21265bc1`). With a 1.5 s Run
  tail on the release workstation the case failed as on the runners before
  the change and passed three times after it; without the tail it passed 30
  times in a row, so the tail of that Run is what the loaded runners
  stretched.
- The fifth release dispatch (`49997979228`, `748dfcb17`) created no tag. The
  Workflow settings case passed in both tiers and every build passed. Two
  jobs failed:
  - `test (node 24 fast)`: the multi-session latency case met two stalled
    trials on one shared Linux runner, 230 ms and 357 ms beside a 46 ms
    median, where the bound allowed one. The case now runs thirty trials and
    leaves the slowest third of each series out of its per-trial bound
    (`3899e503a`); the median and event-loop delay bounds are unchanged.
  - `packaged Electron daemon (Windows)`: two Runtimes committed the same
    observed revision at once and the loser began while the winner was
    replacing the target, so its path failed to canonicalize for a moment
    (Issue 494). The case now demands exactly one writer and accepts that the
    loser reports `stale` or fails closed on that path (`ddec1edb3`).
- The sixth release dispatch (`50004811655`, `dbeb44bf2`) passed every Full CI
  job, among them both fast tiers, the packaged Electron daemon job and the
  shell execution contract, and four of the five builds. `build (darwin-x64)`
  failed twice, on the dispatch and again when only that job was re-run, in
  "Bundled Provider credentials and daemon compaction": in
  `tests/bundled-daemon-help.test.mjs` the absent-Host help case timed out at
  60 s and the file then at 180 s. The same case had taken 21 to 31 s in the
  third and fifth dispatches; on this day the Intel runner started the
  bundled CLI in about 3 s, and its informational case took 66 s of its 90 s.
  Each case now has 120 s and the file runs under a seven-minute bound
  (`052e15d85`).
- The seventh release dispatch (`50012103245`, `5441d1e74`) passed every Full CI
  job, all five builds and the universal npm package. Its `release` job created
  tag `v0.8.0-alpha.1` at `5441d1e74` and the GitHub pre-release with 17
  assets: the five archives with a checksum each, the npm tarball with its
  checksum, both Host protocol v2 rev9 files with a checksum each, and
  `SHA256SUMS`. `publish-npm` failed with `ENEEDAUTH need auth` and gave no
  reason, because npm reports a refused OIDC token exchange only at the
  `verbose` level. A temporary workflow asked the registry for the same
  exchange with a real Actions ID token and received `404 OIDC token
  exchange error - package not found`, before and after the trusted
  publisher entry was created again. Its token names its own workflow
  file, so its answer says nothing about an entry for `release.yml`; it
  was removed. npm retires an entry that completes no first publish within
  two days of its creation
  ([npm docs](https://docs.npmjs.com/trusted-publishers),
  [npm/cli#10265](https://github.com/npm/cli/issues/10265)). Whether the
  old entry had expired or never matched is not recorded. After the entry
  was deleted and created again on `npmjs.com`, the re-run of the job
  exchanged its token and npm accepted the publish, with the notice "Your
  package is being processed and may take a few minutes to become
  available". The verification step waited 90 s for the version and
  failed; the registry served `0.8.0-alpha.1` fourteen minutes after the
  publish. A second re-run (`gh run rerun 50012103245 --failed`) found the
  version published, skipped the duplicate publish and passed the
  verification: registry readback with SLSA provenance, `npm audit
  signatures`, a clean consumer install, the CLI version and the SDK
  exports. The run is green in its third attempt. The npm tarball is
  byte-identical to the Release asset (SHA-1
  `a08e6a0ad99ba3c6edaedef4de29749558cc9e88`), `alpha` points at it and
  `latest` stays at `0.7.97`. On `main` the publish step now runs npm at
  the `verbose` level (`700e79ee1`), so the next refusal names its reason,
  and the verification waits up to twenty minutes (`6402784a2`).
- The Linux tiers also ran on a local Mac instead of shared runners, on the
  release commit: `icetomoyo@192.168.1.249` (Apple Silicon, Colima).
  - arm64 runs directly in the Colima VM (Ubuntu 24.04, as the
    `ubuntu-24.04-arm` runner) with Node 22.23.1 and four of its six CPUs.
    The unit tier passed 16,649 tests and `test:bundle` passed. The stress
    case passed 4 of 4 rounds in the VM (median 38 ms, event-loop delay
    16 ms); in an arm64 container it passed 3 of 3 rounds at 4 CPUs and 6 of
    6 at 2 CPUs, and failed all 6 at 1 CPU with an 81 ms event-loop delay
    against the 50 ms bound. The fast tier passed 4,431 tests and failed 3:
    two environment gaps, no browser for the feature-335 taste fixtures and
    no private `docs/features` submodule for `tracker-consistency`, and one
    more test race (next bullet).
  - x64 runs in a Rosetta 2 container (`node:22-bookworm`,
    `--platform linux/amd64`, `--privileged`, four CPUs), because an x64
    binary cannot start in the VM and bubblewrap cannot create namespaces in
    an ordinary container on it. The stress case passed 4 of 4 rounds. The
    fast tier passed 4,424 tests and failed 10: the two gaps above and eight
    cases in `kodax-host.bash-timeout`, `sdk-client.read-only-roots` and
    `first-turn-script-cell`, whose process-tree and read-only boundary
    checks need a confined sandbox. CI's x64 runner passed all of them.
  - The VM needs `CI=true` rather than `1`, and
    `NODE_OPTIONS=--max-old-space-size=4096` for `npm run typecheck`: at the
    default heap it aborts and leaves a core dump of several GB in the tree,
    which then fails the unit tier's check of untracked files.
- The arm64 fast tier met one more race, in
  `packages/host/src/session-wake.schedules.test.ts`. The case counted every
  request that carried the wake message, and the wake's turn asks the model
  again about 60 ms after its first request, with the refusal of the schedule
  it tried to create. The poll has to land in that gap; under the load of the
  whole tier it skipped the gap and read two requests. The case now counts
  the requests the wake opened (`bd2e90ed8`). Polled every 250 ms, the former
  assertion failed as in the VM and the new one passed; with the default
  poll it passed nine more times on the release workstation. On `20d84181a`
  the arm64 fast tier passed 4,432 tests and failed only the two gaps.
- After the tag, `main` received that fix, the `verbose` publish step and
  these records (`20d84181a`). A candidate dispatch without `release_tag`
  (`50021917935`) passed every Full CI job, all five builds and the universal
  npm package. Its macOS arm64 sandbox job was cancelled first because no
  hosted runner acquired it, and passed when re-run.
- No candidate dispatch reached "Packaged Electron daemon gate", the last step
  of that job. A contract review before the release dispatch found that its
  2026-12-16 v2 migration left five v1-shaped calls (`session.create` with a
  `sessionId`, the retired `autoModeEngine`, `runId` on `stats.tools`, a 300 s
  `run.wait`, and a count compared with the `host.preflight` client list),
  each refused by the Host (Issue 490, `8f6946649`). The unit tier now runs
  the fixture's query loop and the gate's client count against
  `host-protocol.contract.json`.
- The same review found `tests/sdk-input-recovery.e2e.test.ts` stale after
  `d9deef7fe`: its two reconnect cases still expected the Host to end a stable
  client instance's lease with its connection. They now follow the contract
  (`lease.resume`, a fresh lease refused while the original is held,
  `988c6a958`). `47902bfb5` and `d9deef7fe` were committed after the last
  candidate dispatch and had not met CI.
- Before the release dispatch, `988c6a958` ran through the Windows steps of
  Full CI and the Release `packaged-electron-daemon` job in a separate
  worktree on the release workstation, with `TEMP` inside the profile:
  `npm run typecheck`, `check:cycles`, `workspace-cycles` and
  `supply-chain-security`, `test:bundle` (109), `test:host-cutover`,
  `test:host-upgrade` (Windows `tar.exe` first on `PATH`),
  `tests/windows-sdk-attach-pressure.mjs`, the startup ownership contracts
  (116), `test:native`, the trusted text pair, the WFP probe, the note memory
  gate on the real sandbox, the Windows portable tier (3,519 passed, 40
  skipped) and system tier (884 passed, 33 skipped), the PTY streaming gate,
  the Host stress and concurrent start cases, both shell contract gates (324),
  and the unit (16,862 passed), contract (1,194), fast (4,472 passed) and
  system (1,748 passed) tiers. One unit file fails only in that local run:
  `note-reflection-job.test.ts` removes its temporary folder while a reflection
  still holds it (`EBUSY` on Windows); the file is not in a Windows CI tier
  and the Linux unit tier cannot see it.
- The fixed packaged Electron gate also ran on this workstation under plain
  Node in place of Electron (an `electron` module shim, the Node-mode probes
  without `ELECTRON_RUN_AS_NODE`), from `npm pack` of the validated tree:
  independent sandbox policy sharing, cold Host start with the environment
  proof, 20 sandboxed queries in four Sessions, console probe, attach and
  detach, `host.stop`, owner release and the restart pass. What remains for
  Full CI is the Electron packaging itself and the Node-mode bootstrap switch.
- The fixes for Issues 484–491 and the release-gate tests are listed in the
  [v0.8.0 test guide](test-guides/v0.8.0_TEST_GUIDE.md#release-gate-regressions-v080-alpha1-issues-484491).
- Keep the published `0.7.97-rc.10` tarball pinned in the in-place upgrade gate
  (`tests/bundled-historical-host-upgrade.test.mjs`) to prove the v2 launcher
  refuses a live pre-v2 Host cleanly without killing it or losing its Session.
- `kodax_manual` (`packages/coding/src/self-knowledge/manual-topics.json`) and
  its drift/registry tests cover the `0.8.0-alpha.1` workspace layout, v2
  revision 9 contracts (`kodax host connect --stdio`, cross-process multimodal
  `host_tool` results, protocol contract/conformance JSON exports, read-only
  `skill.resolve` and conditional `input.submit({ skill })`), video input,
  MCP progress/resources, ACP flags, Session wake, `session.goal.update`,
  compaction `memorySeed`, A2A v1 in-place reads, and supply-chain security.

## v0.7.97 release preparation

Release state: `v0.7.97` is the stable release of the v0.7.97 line. It
finalizes the alpha, beta and rc candidates through rc.11 and carries three
groups of fixes backported from `KodaX-next-dev` after rc.11: the
credential, Skill and state-directory fixes (Issues 444-447, ADR-091
amended), the Windows shell, loop circuit-breaking, compaction, Script
folding and runaway-stream hardening (`792bf1483`), and the prompt-cache
stabilization (`0d3562fe8`, `f1e100be8`): a Session's tool list no longer
changes, a compaction summary request reuses the prefix the Provider has
already cached, and a custom provider entry can name a `baseProvider`. Two
Host fixes ship with it: a Session-view notice stays ahead of the output of
its attempt (`76218e8f3`, `f72a2c052`), and a redundant `kodax daemon serve`
loads no extension while the per-Session MCP servers of all Sessions
rebuild in parallel at startup. Beyond rc.11 the release adds only
optional, additive surface: the `context.allowBackgroundShell` Run option
and `cacheAffinityKey` on `session.create` for SDK hosts, and
`baseProvider` on a custom provider. The interface change on the command
line is `kodax execpolicy check --permission-mode` in place of `--mode`.
Every v0.7.96 stable and v0.7.97-alpha.1 through rc.11 client contract is
retained. Before the maintainer publishes this tarball, npm `latest` is
`0.7.96` and npm `rc` is `0.7.97-rc.11`; see
[v0.7.97-rc.11](#v0797-rc11-release-preparation) for that candidate.

Three items are open and are stated where users and embedders meet them.
Issue 480: a tripped loop breaker ends the managed Run with `COMPLETE` and
no signal reason; the reason is in `RunResult.endedByTool` only. Issue 481:
the breaker decides progress by tool name, so a tool that an embedder, an
extension or a Host lease adds never resets its count, and an agent that
repeats one action five times has the fifth call blocked.
`KODAX_STALL_DETECT=0` turns the detector off. Both are fixed on
`KodaX-next-dev` (FEATURE_331 and FEATURE_332) and were not backported: the
first changes the client-visible Run status and the second changes how the
Auto reviewer classifies lent, extension and visual tools. Issue 482: an
automatic compaction summary request carries its instruction only through
`ephemeralSuffix`, which every built-in Provider lowers onto the wire. A
Provider that an embedder registers at runtime and that does not lower the
suffix receives the conversation with no instruction. Manual compaction
(`sessions.compact()` and `/compact`) therefore reuses the recorded prefix
only for a Provider that lowers the suffix; automatic compaction is
unchanged in this release.

The CI/Release in-place upgrade gate keeps the published `0.7.97-rc.10`
tarball, as for rc.11. The gate upgrades a real old Host while it runs and
replaces `dist` to do so. Since rc.11 a running Host keeps
`kodax-windows-sandbox.exe` open inside `dist` on Windows, so no test can
upgrade a running rc.11 Host in place; rc.10 to stable is the path a gate
can exercise. Users update from rc.11 by exiting every running KodaX first,
as the install topic of `kodax_manual` says.

Local test runs after `792bf1483` found stale fixtures before dispatch:

- The Windows Worker root prompt snapshot (`rendered-prompts`, "system,
  win32") still carried the shell line that the backport changed.
- `runner-driven.work-budget` has its fake model read three missing files
  on every turn for up to 520 turns; the error limit ended the Run on the
  eighth failed read.
- `result-verification` sends 180 identical `todo_list` calls in one turn
  and checks that no budget ask follows; the third blocked call ended the
  Run before its second turn.
- `agent.written-files` sends 260 identical reads and expects automatic
  compaction; the ended Run never compacted.
- `next-dev-small-context-recovery` sends 24 identical `visual_inspect`
  calls, and the ended Run skipped the recovery it measures.
- `sdk-client-contract.e2e` denies five bridged calls in a row. The stall
  warning made the fixture provider spend its scripted steps on the sidecar
  call, so later steps went to the wrong request.

The snapshot is updated. The five tests set `KODAX_STALL_DETECT=0` for the
Run they measure, with a comment that says why; the Host of the e2e test
inherits it because `startHost` forwards the environment. Benchmark
datasets that quote the old shell line are recorded baselines and are not
regression tests.

The prompt-cache commits brought one regression and two stale tests to
light when the tiers ran again at `f72a2c052`; all three were fixed before
dispatch:

- Manual compaction reuse was a product regression. `sessions.compact()`
  and `/compact` sent the recorded prefix to any Provider, and three
  product-client tests whose Providers do not lower `ephemeralSuffix`
  never received their custom instructions. Reuse is now limited to a
  Provider that reports `supportsEphemeralSuffix()`; a regression test
  covers the other case.
- `sdk-client.live-settings` still expected a summary request to be
  independent of the main turn. Without `compaction.reasoning` it inherits
  the reasoning setting of the turn that triggered it.
- Six cases of the native visual harness
  (`benchmark/visual-harness/native-task-cell.test.ts`) told a summary
  request from a primary one by the absence of `todo_update` in `tools`.
  A summary request that reuses the recorded prefix carries the primary
  tools, so the fixture transports now also look for the compaction
  instruction on the wire.

One native fix ships with the release. On this workstation `test:native`
failed at random: `WTSEnumerateProcessesW` returns `ERROR_BAD_LENGTH` when
a process starts or exits between its internal sizing and its copy, and
the sandbox SID probe reported that error instead of asking again.
`processes_with_sid` now asks again up to eight times. After the change
`test:native` passed three times in a row and `build:native` still enforces
the helper's version resource and manifest.

Local Windows validation used separate worktrees and `TEMP` directories
created by PowerShell. The Node 20 and 22 builds, type checks, fast tests,
and bundle gates passed. The Node 20 unit and contract suites, the four
Windows portable and system shards, the native tests, the rc.10 upgrade,
the shell contract, and the real-terminal streaming regression also passed.
The Node 20 system run identified 14 outdated assertions across the visual
and explicit tool invocation fixtures. The updated fixtures passed all 16
cases on rerun. A bounded Windows cleanup retry was added for the slow MCP
startup fixture. The Bun 1.4.4 Windows archive reported version `0.7.97` and
passed the offline work-mode gate from the extracted archive.

The first publishing dispatch found two fixture problems. The Skill discovery
test scanned the link target as a separate project Skill. The Windows MCP
credential test used `Get-Acl`, which failed to load its module when Windows
PowerShell inherited a PowerShell 7 module path. The corrected tests isolate
the link target from discovery and read the Windows ACL through .NET. Both
failures were reproduced and the corrections verified locally before the
next dispatch.

`kodax_manual` follows the code for all three groups and the Host fixes,
and a registry test pins each new fact. Compaction: the protected tail is
the smaller of 20% of the effective trigger and clamp(2.5% of the model
context window, 12,000..25,000) tokens; at most 25,000 tokens of the
artifact ledger and recently edited files are attached again; a permanent
401, 402, 403 or quota error trips the compaction breaker at once; and the
summary request reuses what the Provider has already cached while
`compaction.reasoning` still overrides the reasoning setting. Tools: the
Windows shell hardening, the CRLF edit fix (Issue 444), `read` refusing an
image on a model without image input, `context.allowBackgroundShell: false`
and the spill hints; and the tool list that stays unchanged within a
Session: `worktree_create`, `worktree_remove` and `session_history_read`
always ride `tool_call`, `visual_inspect` and `visual_read_pixels` stay
behind `tool_search` (`select:NAME` returns their parameters), and
`exit_plan_mode` answers outside Plan mode that it is not. Agents: the
stall detector's thresholds, `RunResult.endedByTool`, `KODAX_STALL_DETECT=0`
and the by-name progress boundary rule, with `stall`, `loop breaker`,
`circuit breaker`, `卡死` and `死循环` as aliases. Commands: `kodax
execpolicy check --permission-mode` and that no chosen effort sends none.
Permissions: state names count only at the top level of the home. Sandbox:
sandboxed commands cannot read `auth.json`, `mcp-tokens/` or `mcp-clients/`.
Skills: a symlink cannot leave the Skill root. Extensions: they load once a
process owns the daemon slot. MCP: the Session-scoped servers of every
Session are rebuilt together at Host startup. Sessions: a retry or recovery
notice stays ahead of the output of its attempt. SDK:
`context.allowBackgroundShell`, `RunnerToolObserver.beforeTool`,
`RunawayStreamError`, the by-name rule for host tools, `cacheAffinityKey`
and `baseProvider`. Troubleshooting: `RUNAWAY_STREAM` and a Run that ends
right after repeated calls.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
full GitHub release from that run's artifacts. A tag without a
prerelease label makes `npm run release` publish with `--tag=latest`.
Ordinary branch pushes do not run CI. Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain separate maintainer steps.

## v0.7.97-rc.11 release preparation

Release state: `v0.7.97-rc.11` was published on 2026-12-06 (18:32 UTC) as a
GitHub prerelease from run 47683777762 at `309d6268a` (13 assets). The
maintainer published the CI-built tarball to npm as `rc` on 2026-12-06
(23:58 UTC; its sha256 `e195ff8f…879d0e` is the `kodax-ai-kodax-npm.sha256`
of that Release), so npm `rc` is `0.7.97-rc.11` and npm `latest` remains
`0.7.96` until the stable is published. The candidate
carried the Windows native helper repair of the v0.7.97 line (Issues 476-479,
ADR-104). On Windows the Host runs its native helpers in place from the
install folder and writes nothing to `%LOCALAPPDATA%` at startup; only the
copy a sandbox account runs stays in `%LOCALAPPDATA%\KodaXNativeArtifactsV3`,
and old `host-only` folders there are no longer used. A native helper
failure carries a non-retryable code instead of a generic "unavailable"
message that lists every folder searched: `native_artifact_missing`,
`native_artifact_removed_after_provision`,
`native_artifact_provision_access_denied` or
`native_artifact_cache_path_unsupported`. Host startup reports it as the
`daemon_startup_failed` reason and sandbox setup as its `code`. A Windows
profile moved to another disk with a junction works.
`kodax-windows-sandbox.exe` carries KodaX version information and an
`asInvoker` manifest, and `npm run build:native` fails without them. Every
v0.7.96 stable and v0.7.97-alpha.1 through rc.10 client contract is
retained; the `daemon_startup_failed` reason and the sandbox setup `code`
can now carry the four codes.

The CI/Release in-place upgrade gates now pin the published `0.7.97-rc.10`
tarball (published 2026-12-04T00:29:24.794Z; registry dist.integrity
sha512-tTh8RA9s…8CxQ== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.10.tgz asset of the v0.7.97-rc.10 GitHub
Release, sha256 cb205f9e…5392). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`. The gate upgrades a real
rc.10 Host, whose Job supervisor runs from the retired `host-only` cache
copy, to this candidate's in-place helpers.

Local candidate validation on Windows. A Host was running from the main
checkout's `dist`, which keeps `kodax-windows-sandbox.exe` open, so the
candidate was validated in a separate worktree at `4a9ad1eab` with the
version, workflow, manual and document changes of the dispatched commit.
With Node 22.23.1: full build (`dist` carries 0.7.97-rc.11; the CLI bundle
is 5,207,924 bytes, 44,172 bytes under the ADR-086 tripwire), source and
test typechecks, the fast tier (3,873 passed, 60 skipped), `test:bundle`
(110 passed), `test:native` (116 passed), the node half of `test:windows`
(4 passed), `test:host-cutover` (3 passed), the real published rc.10 Host
in-place upgrade against the integrity-pinned public tarball (1 passed),
the trusted text and native-artifact suites (60 passed, 3 skipped), the
daemon ownership-recovery suites (116 passed, 1 skipped), the Windows
portable tier (3,321 passed, 35 skipped across both shards), the two
Windows system shards (953 passed, 29 skipped), the shell-contract set
(303 passed, 2 skipped), the WFP probe allocation (10 passed), the
startup-ownership set (173 passed), the text boundary (42 passed, 1
skipped), the Host startup subset (6 passed, 25 skipped), the SDK
attach-pressure gate and the Windows real-terminal streaming history gate
(`--streaming-scroll-only`: startup, streaming-prompt-saved-history-scroll
and exit passed). One fast-tier run overlapped an Electron toolchain
install and timed out two `electron-daemon-smoke-fixture` cases at their
2 s wait; the rerun passed. With Node 20.20.2: full build, source and test typechecks,
`test:bundle` (110 passed), the fast tier (3,873 passed, 60 skipped), the
unit tier (14,360 passed, 9 skipped), the contract tier (1,058 passed) and
the system tier (121 files, 1,801 passed, 29 skipped). The first system run
failed one case: the fixture of `sdk-runtime.stop-admission`
(`shared=true`) met `EEXIST` when it created the Session write lock that
the real Host still held, while two elevated setup sessions were rewriting
security descriptors under the same Temp tree (see below). The file passed
alone three times, and the tier passed again with its temp directory
outside the profile.

`kodax_manual` now carries three facts of the fix, each with a registry
test: on Windows exit every running KodaX before an update, because a
running Host keeps its native helper open in the install folder; the
genuine `kodax-windows-sandbox.exe` is unsigned and shows KodaX as product
name and company and "KodaX Windows sandbox helper" as its description;
and a profile moved to another disk through a junction is fine. The
sandbox guide's two paragraphs on native manifests still described the
retired `host-only` copies; they now describe the in-place Host-side uses
and state that the text binding is never staged for the sandbox.

The real Windows sandbox gates were not reproduced locally and stay with
Full CI's disposable runners. Running the v2 policy gate
(`KODAX_REAL_WINDOWS_SANDBOX_V2=1`) against a workstation whose sandbox is
in use is what left the sandbox of that machine in
`windows_setup_interrupted`; see
[Current release execution](#current-release-execution).

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.11, the archive
carries all 14 sidecars, the helper reports ProductVersion 0.7.97-rc.11
with the description "KodaX Windows sandbox helper", and the offline
work-mode gate passed on that archive (19.6 s). The gate extracts the zip
with `tar`, so on this workstation Windows `tar.exe` must precede Git's GNU
`tar` on `PATH`. The local binary is a single-manifest host build; the
five-manifest universal build in Release CI is authoritative.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.11` runs Full CI, all five archive builds
and the npm package gates, then creates the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
separate maintainer steps.

## v0.7.97-rc.10 release preparation

Release state: `v0.7.97-rc.10` was published on 2026-12-03 (19:27 UTC) as a
GitHub prerelease from run 47181387395 at `9248db2f3` (13 assets). npm
publication followed on 2026-12-04T00:29:24Z (dist-tag `rc`). The universal
npm tarball asset is `kodax-ai-kodax-0.7.97-rc.10.tgz`, sha256
`cb205f9e…5392`. The candidate carries the rc.7 follow-ups of the v0.7.97
line. Full Access asks only before
deleting an important folder (ADR-092, narrowed): recursive deletion of
the filesystem or a drive root, a top-level folder of a drive or of the
home directory, the home directory, or the project root or an ancestor,
and a glob such as `rm *` that selects everything in one of them, with
or without `-r`. `mkfs`, `dd` to a device, fork bombs and deeper
deletions outside the project no longer ask, and routine cleanup still
runs without a prompt. Full Access writes `extensions/` and
`integrations/` directly (ADR-091, amended); Edits and Auto still ask the
user for them, one call at a time. `minimax-coding` adds `MiniMax-M4`
(1M context, always-on thinking, 262,144-token output ceiling, image
input) beside the default `MiniMax-M3.1-Flash`, and `MiniMax-M3`,
`MiniMax-M2.7` and `MiniMax-M2.7-highspeed` leave the catalog because M
Plan no longer lists them. An app that excludes `spawn_agent` is no
longer told that delegation is unavailable (Issue 458). A short provider
API key no longer splits a streamed reply into one message per token. An
approved `undo` of a change outside the workspace runs (Issue 463). The
Auto reviewer model in `config.json` reaches the reviewer, and
`KODAX_AUTO_MODE_CLASSIFIER_MODEL` counts only in the Host's environment
(Issue 469). `/model provider/` lists models in catalog order with the
provider default first, and a client that asked to exit can no longer
register a Host Tool lease. Every v0.7.96 stable and v0.7.97-alpha.1
through rc.7 client contract is retained; under Full Access the Runtime
and the direct SDK entry no longer route writes to `extensions/` and
`integrations/` to the user.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-rc.7` tarball (published 2026-11-30T13:45:04.946Z; registry
dist.integrity sha512-tOAQ…tHxQ== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.7.tgz asset of the v0.7.97-rc.7 GitHub
Release, sha256 1f18bdff…5926). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`.

Local candidate validation on Windows. With Node 22.23.1, on `69a3bb1ea`
with the description, manual and document changes of the dispatched
commit: full build (`dist` carries 0.7.97-rc.10; the CLI bundle is 5,206,903
bytes, 45,193 bytes under the ADR-086 tripwire), source and test
typechecks, the fast tier (3,868 passed, 60 skipped), `test:bundle` (110
passed under Node 22 and under Node 20), the node half of `test:windows`
(4 passed), `test:host-cutover` (3 passed), the real published rc.7 Host
in-place upgrade against the integrity-pinned public tarball (1 passed),
the Windows portable tier (3,313 passed, 35 skipped across both shards),
the two Windows system shards (949 passed, 29 skipped) and the Windows
real-terminal streaming history gate (`--streaming-scroll-only`: startup,
streaming-prompt-saved-history-scroll and exit passed in 33 s). With Node
20.20.2, on the same tree plus the benchmark pricing repair: the contract
tier (1,058 passed), the system tier (121 files, 1,797 passed, 29 skipped)
and the unit tier (14,357 passed, 9 skipped). The unit run exited 1 only
because the `afterAll` teardown of one test file met `ENOTEMPTY` while a
detached repo-intelligence cache writer was still creating its directory
under the test home. That file passes alone, the previous run met the same
race in another file, and none of the failed CI runs on record contains it.

Three descriptions still promised the rc.7 ask: the client contract's
one-call approval paragraph, the `config.example.jsonc` permission note
and the `/mode` and ACP mode descriptions. They now name the rc.10
scope. `kodax_manual` already described the narrowed ask and the direct
`extensions/` and `integrations/` writes; its providers topic still
called MiniMax-M4 document-backed, so it now records the 2026-12-03 live
check, and it gains the `/model provider/` order and the Host-side Auto
reviewer default, each with a registry test.

Tests in three places were stale on the ten commits since rc.7, which no
CI run had covered, and were repaired before the dispatch.
`tests/first-turn-compact-contract.ts` looked only for the
`REPO INTELLIGENCE TOOLS:` heading, which Issue 458 renames to
`REVIEW SCOPE:` when no repository tool is offered, so four fast-tier
tests threw "Missing capability guidance". The `KNOWN_ISSUES.md` summary
still counted 326 issues and 277 resolved after Issues 458, 463 and 469
joined the index, which fails `tracker-consistency.test.ts`; it now
reads 329 and 280. The frozen benchmark experiment contracts of
features 263, 270, 275 and 277 read their pre-call prices from the
product cost table, which no longer prices `minimax-coding/MiniMax-M3`,
so ten unit- and system-tier tests threw "pricing unavailable". The
benchmark alias map now records the nominal rate that route was last
listed with, and the four contracts keep its label and fall back to it.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.10, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (17.3 s). The gate extracts the zip with `tar`, so on this
workstation Windows `tar.exe` must precede Git's GNU `tar` on `PATH`. The
local binary is a single-manifest host build; the five-manifest universal
build in Release CI is authoritative.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.10` runs Full CI, all five archive builds
and the npm package gates, then creates the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
separate maintainer steps.

## v0.7.97-rc.7 release preparation

Release state: `v0.7.97-rc.7` was published on 2026-11-30 as a GitHub
prerelease from run 46417656832 at `d0ee8b0cd` (13 assets). The first
attempt failed `Windows source (system 2/2)` on `src/sdk-runtime.test.ts`
"bounds observation transcripts and pages oversized entries explicitly"
with `actor_shutdown_not_persisted`, an Actor settlement persistence
timeout on the loaded runner; the re-run of the failed job passed and
published. npm publication followed on 2026-11-30T13:45:04Z (dist-tag
`rc`). The universal npm tarball asset is
`kodax-ai-kodax-0.7.97-rc.7.tgz`, sha256 `1f18bdff…5926`. The candidate was the seventh
release candidate of the v0.7.97 line: permission tiers for KodaX state
writes and the Full Access ask before commands nobody can undo (ADR-091,
ADR-092), A2A serving that never holds Host startup (Issue 457, ADR-093) and
the Windows sandbox launch probe repair (Issue 456). Text tool writes to Memory
and live Host state are refused in every mode. Writes to credentials, `config.json`, Exec Policy,
`extensions/`, `integrations/` and the project `.kodax/` need the user:
Edits and Auto ask one call at a time and offer no grant, Auto skips its
reviewer, Full Access writes them directly except `extensions/` and
`integrations/`, and Plan refuses. Full Access asks before recursive
deletion of the root, home, the project root or an ancestor, or a path
outside the project; `mkfs`/`format`; `dd` to a device; and fork bombs.
The request carries a `reason` and no grant suggestions, saved grants do
not match it, and the answer covers that one call. The effective-permissions
prompt says so; `tests/full-access-catastrophic-guidance.eval.ts` (89
calls across glm-5.3-flash, deepseek-flash and kimi-for-coding) found no
hesitation on routine cleanup and cut retry requests after a decline from
4/9 to 0/9. Edits and Plan permission decisions issue the one-call text
write receipt Auto already issued, and `~` and temp aliases resolve once
for the permission check and the file tools. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.6 client contract is retained; the direct SDK
entry now blocks these writes and commands when no `beforeToolExecute`
hook is set, and Auto stops on a user prompt for the writes.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-rc.6` tarball (published 2026-11-29T01:20:35.517Z; registry
dist.integrity sha512-QAUc9sph…vnQ== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.6.tgz asset of the v0.7.97-rc.6 GitHub
Release, sha256 82a2f7a0…ac22e9). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`.

Local candidate validation on Windows with Node 22.23.1, on `47f5d947c`
with the manual, example-config and document changes of the dispatched
commit: full build (`dist` carries 0.7.97-rc.7; the CLI bundle is 5,205,316
bytes, 46,780 bytes under the ADR-086 tripwire), source and test
typechecks, the fast tier (3,861 passed, 60 skipped), `test:bundle` (110
passed under Node 22 and under Node 20), the node half of `test:windows`
(4 passed), `test:host-cutover` (3 passed) and the real published rc.6
Host in-place upgrade against the integrity-pinned public tarball (1
passed). Under Node 20.20.2 the unit tier passed (14,345 passed, 9
skipped; `read.test.ts` "reads a giant line and giant lookahead within a
bounded child heap", the one local failure of rc.3 through rc.6, passed
this time with the tiers running one after another) and the contract tier
passed (1,058). The system tier and the four Windows source shards were not
re-run locally: their inputs did not change, and Full CI run 46393507433
covers them on `47f5d947c`. One fast-tier flake,
`src/sdk-client.capabilities.test.ts` "probes and forgets capabilities in
the actual Host", answered its fake-provider probe with "Connection error."
once and passed in the clean re-run of the whole tier; the file is
unchanged since before rc.6 and passed both fast jobs of that CI run.

`kodax_manual` did not describe this candidate: the permission modes still
said Full Access has no approval prompt, and the A2A, sandbox and
troubleshooting topics predated ADR-093 and Issue 456. Seven topics now
carry the state write tiers, the Full Access ask, supervised A2A serving,
`launch_probe_failed` and the direct SDK entry without a hook, with a
registry test for each fact. The example config's permission note said
the same about Full Access and now matches ADR-091 and ADR-092.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.7, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (16.7 s). The local binary is a single-manifest host build;
the five-manifest universal build in Release CI is authoritative.

Full CI was dispatched by hand before the publishing dispatch. The run on the
release commit (46365233869) failed four
temp-write tests on the Windows runner, whose TEMP is the 8.3 short path
`C:\Users\RUNNER~1\...`: the trusted text host refuses short components,
and the temp alias resolved to that path. The tool path resolver now
replaces each short component of an existing entry that is not a link
with its long name, and the host still refuses any short component that
reaches it (336d00c26). The run on that fix (46375982081) failed
`tests/first-turn-script-repo.test.ts` "charges relationship scan internals
once under parent budget 4" on the loaded runners, and
`windows-job-supervisor.test.ts` once; the budget check is about accounting,
so its script now gets 60 s (47f5d947c), and the supervisor test is
unchanged. A third run was cancelled. Full CI on `47f5d947c` (46393507433)
passed every job.

Two fixes landed after the release commit and ship in this candidate.
Issue 456: the Windows sandbox launch probe starts in the shell's folder,
so a per-user install no longer reports setup required. Issue 457
(ADR-093): A2A serving no longer decides whether the Host starts. A user on
rc.5 and rc.6 hung at "Initializing Agent connections" because restart
recovery rewrote a large `tasks.json` twice per interrupted task. Recovery
now writes once, startup waits at most 3 seconds for A2A, and a serving
failure is shown with its fix and retried. A user who cannot upgrade yet
can rename `tasks.json` in the A2A task store, or start KodaX a second
time. Text tools also write under a Windows TEMP that uses 8.3 short
names.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.7` runs Full CI, all five archive builds
and the npm package gates, then creates the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
separate maintainer steps.

## v0.7.97-rc.6 release preparation

Release state: `v0.7.97-rc.6` was published on 2026-11-28 as a GitHub
prerelease from run 46170906954 at `e8c7da42f` (every job green on that
dispatch's first attempt; 13 assets) and to npm on 2026-11-29T01:20:35Z
(dist-tag `rc`). The universal npm tarball asset is
`kodax-ai-kodax-0.7.97-rc.6.tgz`, sha256 `82a2f7a0…ac22e9`. The candidate was the
sixth
release candidate of the v0.7.97 line: the work budget, image token
estimates, oversized daemon frames and Script call records (Issues 451-454,
ADR-088, ADR-089, ADR-090). The AMA work budget counts model turns of the
Run and its sub-agents; tool calls, Script leaf calls and Actor admission
no longer charge. It is 500 by default, the user is asked at 450, and each
approval adds 500. Stop ends the Run with its transcript and `limitReached`.
Without `askUser` the budget extends silently, and the 500-root-turn
runaway fuse remains the backstop for headless Runs. A Script cell bounds
its leaf calls with its own `maxCalls` ledger (Issue 451). An image costs
`ceil(min(width × height, cap) / 750)` tokens for the size the Run sent:
every GLM model declares a 6.1 MP cap, other models use 1.15 MP, custom
provider models may set `imagePixelCap`, and an image of unknown size keeps
1500. The cap follows the current model on every turn, and the compaction
notice reads "Context auto-compacted (was ~413k tokens, now ~119k)"
(Issue 452). A Runtime Run result leaves out `runtimeSessionSnapshot`,
which copied every extension record of the Session (12.25 MiB in Space's
script-mode session) and had pushed a `run.await` result past the 8 MiB
frame limit. The Host has already saved that state, and `handle.result`,
`runs.await` and the daemon `run.await` now agree. The Host measures each
frame before writing it: an oversized response becomes
`response_too_large` with `data: { method, bytes, limit, fields }` for
that request only, an oversized `session.view` becomes
`status: interrupted`, another subscription notification becomes
`subscription.error`, and any other oversized notification is dropped
(Issue 453). Before, the client dropped the connection and reconnected in
a loop. A Script call record keeps `[omitted image/jpeg;base64: <bytes>
bytes, sha256 <hex>]` in place of a string that is a whole base64 data
URL; the tool still receives the full data URL, and live events and the
returned receipt are unchanged. Existing session files are not rewritten,
and a data URL inside longer text stays as it is (Issue 454). The frame
limit stays 8 MiB, and the client still drops the connection on an
oversized line. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.5
client contract is retained; Runtime Run results drop
`runtimeSessionSnapshot`, and the public `degradedContinue` field is
deprecated and never set.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-rc.5` tarball (published 2026-11-28T09:05:43.131Z; registry
dist.integrity sha512-8KIYoiW1…Xlw== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.5.tgz asset of the v0.7.97-rc.5 GitHub
Release, sha256 1a3577b4…f8a72). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-rc.6; the CLI bundle is
5,194,437 bytes, 57,659 bytes under the ADR-086 tripwire), source and
test typechecks, the fast tier (3,829 passed, 60 skipped), `test:bundle`
(110 passed under Node 22 and under Node 20), `npm run test:native` (149
Rust tests), the installed Artifact SDK gate, `test:host-cutover` (3
passed), the real published rc.5 Host in-place upgrade against the
integrity-pinned public tarball (1 passed), the Windows portable tier
(3,213 passed, 35 skipped across both shards), the two Windows system
shards (945 passed, 29 skipped), the complete system tier (1,792 passed,
29 skipped), the shell execution contract gate (303 passed, 2 skipped),
the Runtime Session shell contract gate, the Shared Host ownership
regressions (116 passed, 1 skipped), the Windows real-terminal streaming
history regression, and the packaged Electron job's steps that need
neither Electron nor sandbox activation: concurrent Host startup and
rebuild refresh, the SDK attachment run under CPU contention, the startup
ownership and cancellation contracts (173 passed), the trusted text
integration and the WFP probe regression. Under Node 20.20.2 the
contract tier passed (1,058) and the unit tier had 14,293 passed and the
same one local failure as rc.3 through rc.5 (`read.test.ts` "reads a
giant line and giant lookahead within a bounded child heap": tsx alone
holds about 97 MB of live heap at startup on this workstation, above the
test's 96 MB child limit).

One fast-tier test was stale after Issue 452 and was fixed before the
dispatch; the fast tier runs in the Node 20 and Node 22 CI jobs.
`tests/next-dev-small-context-recovery.test.ts` expected 24 single-view
`visual_inspect` siblings to exhaust the shared visual batch bound
together, but a view is now reserved by its pixel size and the 2x2
fixture image costs 1 token instead of the flat 1500. The fixture image
is 1500x750, which estimates at the former 1500 tokens, so the scenario
keeps its calibration. Two load flakes passed when the queues ran alone:
`sdk-profile-contract.e2e.test.ts` could not acquire its fixture Host
while the unit tier ran beside it (13 passed alone), and
`sdk-runtime.test.ts` "honors timeout while the first snapshot waits on
slow global Temp cleanup" missed its 40 ms deadline under the same load.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.6, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (16.9 s). The local binary is a
single-manifest host build; the five-manifest universal build in Release
CI is authoritative.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.6` runs Full CI, all five archive builds
and the npm package gates, then creates the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication
remain separate maintainer steps.

## v0.7.97-rc.5 release preparation

Release state: `v0.7.97-rc.5` was published on 2026-11-28 as a GitHub
prerelease from run 46123199921 at `62cfbb8a4` (every job green on that
dispatch's first attempt; 13 assets) and to npm on 2026-11-28T09:05:43Z
(dist-tag `rc`). The universal npm tarball asset is
`kodax-ai-kodax-0.7.97-rc.5.tgz`, sha256 `1a3577b4…f8a72`, matching
`SHA256SUMS`. The candidate was the fifth
release candidate of the v0.7.97 line: request image limits and session
recovery for a rejected history (Issues 449, 450, ADR-087). Requests
scale images over 8000 px on a side while the file and the transcript
keep the original. KodaX records which image payloads each provider and
model accepted; on a 400, 413 or 422 that is not about the account, the
images that model never accepted are retried at 2000 px and then omitted
with the provider's reason, even when the error does not mention images.
Accepted images keep their bytes and the prompt cache, and these steps
make no model call and use no retry slot. The Anthropic-compatible client
sets a request timeout, so the non-streaming recovery request is no
longer refused locally, and a 4xx is classified by its status before its
text. When the same content rejection from the same provider and model
ends two Runs of a session that has an answered turn, the failure is
marked `historyRejected`: the REPL suggests `/recover` and the Host
reports `failureDetail.historyRejected`, also after a restart. Nothing
changes automatically. A live request with the real screenshot that
triggered Issue 449 has not been run; the 8192 px limit was measured
with a synthetic image. The release also ships KAI-FCL 1.1, with Wei
Zhang (icetomoyo) as the copyright owner and licensor, `npm run release`,
and ADR-086: the CLI bundle ceiling is a regression tripwire of the
largest release CLI build plus 64 KiB, 5 MiB + 9 KiB (5,252,096 bytes),
which replaces the 5 MiB − 49 KiB gate that rc.4 only passed through
UTF-8 output. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.4
client contract is retained; `failureDetail` gains the optional
`historyRejected`.

The CI/Release in-place upgrade gates pinned the published
`0.7.97-rc.4` tarball for this candidate (published
2026-11-28T01:10:35.739Z; registry dist.integrity
sha512-YtcHyh49…Lzg== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.4.tgz asset of the v0.7.97-rc.4 GitHub
Release, sha256 8aadb8fb…feb20c). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-rc.5; the CLI bundle is
5,191,201 bytes, 60,895 bytes under the ADR-086 tripwire), source and
test typechecks, the fast tier (3,820 passed, 60 skipped), `test:bundle`
(110 passed under Node 22 and under Node 20), `npm run test:native` (149
Rust tests), the installed Artifact SDK gate, `test:host-cutover` (3
passed), the real published rc.4 Host in-place upgrade against the
integrity-pinned public tarball (1 passed), the Windows portable tier
(3,210 passed, 35 skipped across both shards), the two Windows system
shards (944 passed, 29 skipped), the complete system tier (1,791 passed,
29 skipped), the shell execution contract gate (303 passed, 2 skipped),
the Runtime Session shell contract gate, and the packaged Electron job's
steps that need neither Electron nor sandbox activation: concurrent Host
startup and rebuild refresh, the SDK attachment run under CPU contention,
the startup ownership and cancellation contracts (173 passed), the trusted
text integration and the WFP probe regression. Under Node 20.20.2 the
contract tier passed (1,059) and the unit tier had 14,276 passed, the same
one local failure as rc.3 and rc.4 (`read.test.ts` "reads a giant line and
giant lookahead within a bounded child heap": tsx alone holds about 97 MB
of live heap at startup on this workstation, above the test's 96 MB child
limit) and one load flake, `pilot-runner.test.ts` "sends exactly the four
frozen bodies", which passed alone twice; it is unchanged since 2026-10-29
and failed the same way in the beta.8 preparation.

Two bundle gates were stale after Issue 449 and were fixed before the
dispatch; `test:bundle` runs in seven CI jobs. `validateImageBytes` now
reports the pixel size of a decoded image, so
`tests/bundled-image-validation.test.mjs` failed its deep-equality check on
every format. ADR-087 omits an image the model never accepted without the
Issue 335 diagnostic call, so `tests/bundled-text-recovery.test.mjs` saw
two requests instead of three; it now warms up with a turn that accepts
the image, as `src/sdk-client.text-recovery.test.ts` does, and then
exercises the diagnostic path it was written for. A third bundle failure
in the first run, `Product quit verifies exact process cleanup offline`,
also passed when the gate ran alone.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.5, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (17.8 s). The local binary is a single-manifest host build;
the five-manifest universal build in Release CI is authoritative.

This release followed the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.5` ran Full CI, all five archive builds
and the npm package gates, then created the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance, installed
Space/SDK acceptance and the Space dependency bump remain separate
maintainer steps.

## v0.7.97-rc.4 release preparation

Release state: `v0.7.97-rc.4` was published on 2026-11-27 as a GitHub
prerelease from run 46036007806 at `9e817facc` (every job green on that
dispatch's first attempt, including the packaged Electron job whose
`Activate Windows v2 sandbox` step ran the new elevated setup for real;
13 assets) and to npm on 2026-11-28T01:10:35Z (dist-tag `rc`). The universal
npm tarball asset is `kodax-ai-kodax-0.7.97-rc.4.tgz`, sha256
`8aadb8fb…feb20c`, matching `SHA256SUMS`. The candidate was the fourth
release candidate of the v0.7.97 line: the Windows sandbox setup consent
repair (Issue 448). `kodax-windows-sandbox.exe __elevated-setup` asks for
UAC consent once and starts an elevated session that connects back to a
named pipe served by the calling process; setup sends `srt-win uninstall`,
`srt-win install` and the account capability step over that pipe, so
replacing an old sandbox account shows one prompt instead of three and the
PowerShell `RunAs` script is gone. The session trusts only the sandbox
runner hash that `scripts/build-native.mjs` builds into the helper, opens
the runner so that it cannot be replaced, and refuses a wrong hash before
the prompt. The UAC wait has its own 10-minute clock; each step then has
its own limit (5 minutes for `srt-win`, 15 minutes for account
capabilities), and a prompt approved after the wait gave up finds no pipe
and runs nothing. `SandboxSetupOutcome.code` is one of `setup_lock_busy`,
`idle_probe_failed`, `sandbox_account_busy`, `elevation_timeout`,
`elevation_cancelled`, `elevated_step_failed`,
`native_artifact_unavailable` or `setup_failed`, and `status: 'cancelled'`
means exactly `elevation_cancelled`. `activateKodaXSandbox({ onProgress })`
and `setupKodaXSandbox({ onProgress })` report
`waiting-for-other-setup`, `awaiting-elevation` and `elevated`, a second
caller waits up to 45 minutes for a running setup and reuses it, and an
interrupted setup is reported as `[windows_setup_interrupted]`. Real-UAC
acceptance on the customer machine remains pending: the automated tests
use a stand-in helper, and the acceptance steps are in the
[Issue 448 regression guide](test-guides/ISSUE_448_v0.7.97_REGRESSION_GUIDE.md).
Every v0.7.96 stable and v0.7.97-alpha.1 through rc.3 client contract is
retained; `SandboxSetupOutcome` gains the optional `code`, and `/sandbox`
exports the `KodaXSandboxSetupErrorCode` and `KodaXSandboxSetupPhase`
types.

The Issue 448 change put the CLI bundle 351 bytes past the audited
5 MiB minus 49 KiB gate, so `build:bundle` failed at 5,193,055 bytes
(rc.3 had 4,698 bytes of headroom) and `npm run build` failed in every job
that runs it. The gate is unchanged and no behavior was trimmed: the CLI
entry now builds with esbuild's `utf8` charset, so its non-ASCII
characters (CJK UI text) are emitted as UTF-8 instead of six-byte
`\uXXXX` escapes. The local CLI is 5,184,510 bytes, 8,194 bytes under the
gate. The universal build in the npm package job carries all five native
manifests and runs about 1 KiB larger (the rc.3 asset held a 5,189,018-byte
CLI against 5,188,006 locally; the rc.4 asset holds 5,185,522 bytes).
ADR-086 replaced this gate with a regression tripwire in rc.5.

The CI/Release in-place upgrade gates pinned the published
`0.7.97-rc.3` tarball for this candidate (published
2026-11-27T02:57:57.463Z; registry dist.integrity
sha512-gNyTkhGT…Kn8A== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.3.tgz asset of the v0.7.97-rc.3 GitHub
Release, sha256 7b44c56e…f7d5f93). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-rc.4), source and
test typechecks, the fast tier (3,817 passed, 60 skipped), `test:bundle`
(110 passed under Node 22 and under Node 20), `npm run test:native` (149
Rust tests, including the `elevated_setup` session tests), the installed
Artifact SDK gate, `test:host-cutover` (3 passed), the real published rc.3
Host in-place upgrade against the integrity-pinned public tarball (1
passed), the Windows portable tier (3,207 passed, 35 skipped across both
shards), the two Windows system shards (943 passed, 29 skipped), the
complete system tier (1,790 passed, 29 skipped), the shell execution
contract gate (303 passed, 2 skipped), the Runtime Session shell contract
gate, and the packaged Electron job's steps that need neither Electron
nor sandbox activation: concurrent Host startup and rebuild refresh, the
SDK attachment run under CPU contention, the startup ownership and
cancellation contracts (173 passed), the trusted text integration and
the WFP probe regression. Under Node 20.20.2 the contract tier passed
(1,059) and the unit tier had 14,226 passed and the same one local
failure as rc.3, `read.test.ts` "reads a giant line and giant lookahead
within a bounded child heap": tsx alone holds about 97 MB of live heap at
startup on this workstation, above the test's 96 MB child limit. The
session half of the elevated setup was exercised against the real helper
without elevation: `__elevated-setup-session` connected to a local pipe
server, refused `srt-win --version`, `srt-win uninstall --keep-user` and
a malformed capability envelope, and exited cleanly on `exit`. Two load
flakes appeared only while two full bundle suites ran side by side (a
Host shutdown verification in `host-denied-ama` and an `ENOTEMPTY`
repo-intelligence cache cleanup in `image-admission.test.ts`); both
passed with one bundle suite per Node version.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.4, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (15.9 s). The local binary is a single-manifest host build;
the five-manifest universal build in Release CI is authoritative. The
release commit also adds the Issue 443 row that the Issue Index lacked.

This release followed the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.4` ran Full CI, all five archive builds
and the npm package gates, then created the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. The run's
`Activate Windows v2 sandbox for packaged Electron gate` step ran the new
elevated setup on a GitHub Windows runner, its first real execution.
Ordinary branch pushes do not run CI. Cross-platform manual acceptance,
the real-UAC acceptance run on the customer machine (a background
process and a late approval), installed Space/SDK acceptance and the
Space dependency bump remain separate maintainer steps.

## v0.7.97-rc.3 release preparation

Release state: `v0.7.97-rc.3` was published on 2026-11-27 as a GitHub
prerelease from run 45926154024 at `0f394af5d` (every job green on that
dispatch's first attempt: Full CI including the packaged Electron daemon
job, all five archive builds and the npm package gates; 13 assets) and to
npm on 2026-11-27T02:57:57Z (dist-tag `rc`). The universal npm tarball
asset is `kodax-ai-kodax-0.7.97-rc.3.tgz`, sha256 `7b44c56e…f7d5f93`,
matching `SHA256SUMS`. The candidate was the third
release candidate of the v0.7.97 line: MCP detail on demand (ADR-083),
the PowerShell-free Windows sandbox helper (Issue 443), one writer lane
per independent fix (ADR-084), temporal artifact evidence (FEATURE_320)
and unique memory tool-outcome ids. MCP keeps its resident manifest in
the retained Managed Run Context and discloses detail on demand:
`mcp_search` rows carry an argument signature, `mcp_describe` accepts up
to 10 ids, a call rejected for its arguments returns the tool's input
schema, and each server line can carry a cached one-line purpose from
the initialize result. `mcp_call` follows the target tool's annotations:
Plan and Edits run a tool marked `readOnlyHint` that is not destructive,
Edits asks before any other MCP tool, a Session grant binds the MCP tool
id rather than its arguments, and a failed read-only built-in names a
same-named MCP tool in its error and never runs it (CAP-025). Server
configs accept `enabledTools` and `disabledTools`, tool calls default to
a 300-second timeout restarted by server progress, a stop sends
`notifications/cancelled`, discovery retries HTTP 408/429/5xx twice, and
the catalog cache carries a config fingerprint. On Windows, KodaX no
longer uses PowerShell to write its sandbox helper into `%LOCALAPPDATA%`,
which Windows Defender had quarantined: the hash-verified helper writes
and verifies its own protected copy, a cold start launches no
`powershell.exe`, the effect Job supervisor, Job recovery and the sandbox
SID probe run as native subcommands with PowerShell only as a fallback,
and a helper that security software removes fails with
`daemon_startup_failed`, `reason: 'native_artifact_removed_after_provision'`
and `retryable: false` (Issue 443; quarantine on a customer machine is
not yet re-verified). A request listing several independent fixes now
normally dispatches one writer lane per fix once a quick look shows
where each fix lives, and fixes that may touch the same files stay in
one lane (ADR-084). `artifact_open` reports GIF, animated WebP and
MP4/MOV/WebM timelines, and temporal `artifact_capture` returns PNG
samples at the requested seconds: GIF and WebP decode in the prepared
Chromium, video needs the Host's absolute `ffmpegExecutable` and stays
unverified without it, and coverage is always `sampled` (FEATURE_320).
Memory keeps tool outcome observation ids unique when a provider reuses
a tool call id. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.2
client contract is retained; `ClientMcpServerConfig` gains the optional
`enabledTools` and `disabledTools`, and `CapabilityProvider.execute`
gains an optional options argument that carries `signal`.

The CI/Release in-place upgrade gates pinned the published
`0.7.97-rc.2` tarball for this candidate (published
2026-11-23T15:05:11.186Z; registry dist.integrity
sha512-Ix50r+zx…Op8Q== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.2.tgz asset of the v0.7.97-rc.2 GitHub
Release, sha256 5b7e96bf…1bab2e1). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-rc.3), source and
test typechecks, the fast tier (3,811 passed, 60 skipped), `test:bundle`
(110 passed), `npm run test:native`, the installed Artifact SDK gate,
`test:host-cutover` (3 passed), the real published rc.2 Host in-place
upgrade against the integrity-pinned public tarball (1 passed), the
Windows portable tier (3,201 passed, 35 skipped across both shards), the
two Windows system shards (937 passed, 29 skipped), the complete system
tier (1,784 passed, 29 skipped), the shell execution contract gate
(303 passed, 2 skipped), the Runtime Session shell contract gate, and
the packaged Electron job's steps that need neither Electron nor sandbox
activation: concurrent Host startup and rebuild refresh, the SDK
attachment run under CPU contention, the startup ownership and
cancellation contracts (173 passed), the trusted text integration and
the WFP probe regression. Under Node 20.20.2 the contract tier passed
(1,059) and the unit tier had 14,225 passed and one failure:
`read.test.ts` "reads a giant line and giant lookahead within a bounded
child heap". On this workstation tsx alone holds about 97 MB of live
heap at startup, above the test's 96 MB child limit, before any
repository module loads; the test is untouched by this candidate and
passed in the rc.2 Linux unit row.

The win-x64 build job's archive gates were reproduced locally with the
pinned bun 1.4.4: `kodax.exe --version` prints 0.7.97-rc.3, the archive
carries every required sidecar, and the offline work-mode gate passed on
that archive (20.6 s). The local binary is a single-manifest host build;
the five-manifest universal build in Release CI is authoritative.

Two breaks left by the pre-release commits were fixed before the
dispatch. The FEATURE_320 commit had added its Completed row without the
curated counters, so `tests/tracker-consistency.test.ts` failed in the
fast tier (Completed 68 to 69 live rows, Total 95 to 96). The two Edits
scenarios of `tests/bundled-mcp-output-recovery.test.mjs` call an MCP
tool with no annotation; ADR-083 makes Edits ask before such a call, the
fixture answers no prompt, and `host-denied-unlabeled` timed out, which
fails `test:bundle` in seven CI jobs: the fixture tool now declares
`readOnlyHint` (8/8 scenarios). The `kodax_manual` topics for MCP,
permissions, the Windows sandbox helper, writer lanes and temporal
artifact evidence were brought up to date in the same change set.

The first publishing dispatch (run 45921442058 at `29db344f9`) failed its
two attempts only on `test (node 22 fast)` and created no tag. Both
attempts ran on a slower runner than rc.2 (the fast step took 652 s and
702 s against 469 s; on the first attempt 53 heavy files unrelated to
this test slowed by a median 1.38 times): `tests/first-turn-script-repo.test.ts`
reached its 30-second test deadline in `charges relationship scan
internals once under parent budget 4` (23.7 s in the rc.2 run) on both
attempts, and in `projects the native contracts and preserves real
overview, symbol and cycle evidence` on the second. The file and the
repo-intelligence code are unchanged since rc.2; every other job passed on
the first attempt, including `test (node 20 fast)` with the same test at
24.5 s. `0f394af5d` gives the file's real-process tests a 60-second
deadline. The second dispatch (run 45926154024 at `0f394af5d`, again
with `target=all` and `release_tag=v0.7.97-rc.3`) passed every job on its
first attempt and published. Ordinary branch pushes do not run CI.
Cross-platform manual acceptance, installed Space/SDK acceptance and the
Space dependency bump remain separate maintainer steps.

## v0.7.97-rc.2 release preparation

Release state: `v0.7.97-rc.2` was published on 2026-11-23 as a GitHub
prerelease from run 45190653439 at `6a23e43c1` (every job green on that
dispatch's first attempt: Full CI including the packaged Electron daemon
job, all five archive builds and the npm package gates; 13 assets) and to
npm on 2026-11-23T15:05:11Z (dist-tag `rc`). The universal npm tarball
asset is `kodax-ai-kodax-0.7.97-rc.2.tgz`, sha256 `5b7e96bf…1bab2e1`,
matching `SHA256SUMS`. The candidate was the
second release candidate of the v0.7.97 line: RepoIntel phase 0, the
reasoning-replay repairs and the `glm-5.4` listing. RepoIntel keeps to
what git can answer by default (FEATURE_317): under the default `auto`
mode agents get `repo_overview`, `changed_scope` and `changed_diff`
while the semantic tools, the injected module/impact context and the
background index build need `repoIntelligenceMode` `full` or `light`
(or `KODAX_REPO_INTELLIGENCE=full|light`), truncated lists report how
many items were left out with no placeholder results and no fallback
to the largest module, `changed_scope` pages its file list and
injected context no longer carries timestamps, and the index is
stored under `<config home>/repo-intelligence/` instead of
`.agent/repo-intelligence/` in the workspace. Switching models no
longer teaches the new model to write its thinking into the reply:
readable reasoning replays only through the target's reasoning
channel (unsigned thinking on lenient Anthropic-compatible endpoints,
`reasoning_content` on OpenAI-compatible ones) and is dropped
elsewhere, signatures, redacted thinking and encrypted reasoning
still replay only to the endpoint that produced them, a lenient tool
turn without thinking carries an empty thinking block, and replay
removes a leading `<prior_reasoning>` segment from earlier replies so
already-polluted sessions recover (Issue 441). Gemini and pi-messages
endpoints replay tool calls from another model as real calls and
results instead of `<prior_tool_call>` text, using Google's documented
skip signature on Gemini and an `unknown` origin with zero usage on
pi-messages (Issue 442; pi-messages has not been tested live), and
Gemini no longer fails its next request after a reply that left an
empty text block. `zhipu-coding` lists `glm-5.4` with the
`glm-5.3-flash` settings; a live check confirmed the model ID exists
but the upstream was overloaded (error 1305), so effort, tools,
limits and image input are unverified and image input stays off.
Every v0.7.96 stable and v0.7.97-alpha.1 through rc.1 client contract
is retained.

The CI/Release in-place upgrade gates pinned the published
`0.7.97-rc.1` tarball for this candidate (published 2026-11-23T00:09:21.196Z; registry
dist.integrity sha512-gQRxS0S5…vI7QA== packs to the same bytes as the
kodax-ai-kodax-0.7.97-rc.1.tgz asset of the v0.7.97-rc.1 GitHub
Release, sha256 bfa64c8b…9afe17). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-rc.2), source and
test typechecks, the self-knowledge/`kodax_manual` registry suite,
`tests/release-workflow.test.ts`, `tests/tracker-consistency.test.ts`
and the Issue 441/442 regression suites, `test:host-cutover`, the real
published rc.1 Host in-place upgrade against the integrity-pinned
public tarball, `test:bundle` and the fast tier. The packaged Electron
daemon gate runs in Release CI.

This release followed the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.2` ran Full CI, all five archive builds
and the npm package gates, then created the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance,
installed Space/SDK acceptance and the Space dependency bump
remain separate maintainer steps.

## v0.7.97-rc.1 release preparation

Release state: `v0.7.97-rc.1` was published on 2026-11-22 as a GitHub
prerelease from run 45083896500 at `c9589bdc2` (every job green on
that dispatch's first attempt: Full CI including the packaged Electron
daemon job, all five archive builds and the npm package gates; 13
assets) and to npm on 2026-11-23T00:09:21Z (dist-tag `rc`). The
universal npm tarball asset is `kodax-ai-kodax-0.7.97-rc.1.tgz`,
sha256 `bfa64c8b…9afe17`, matching `SHA256SUMS`. The candidate was the first
release candidate of the v0.7.97 line: the model catalog refresh and
the late provider/Host/REPL repairs (Issues 431-440). The `anthropic`
provider lists Claude Fable 5.2 (1M context, 128K output, always-on
adaptive thinking) and the `openai` provider lists the GPT-6.x lineup
with per-model effort declarations; defaults move to
`claude-sonnet-5-5` and `gpt-6.2-sol`, and the Codex CLI bridge falls
back to `gpt-6.2-sol` while dropping GPT-5.3 Codex Spark. Native
Claude models no longer fail a forced-tool or legacy
`reasoning: false` request; OpenAI strict tool schemas fall back to
non-strict for untyped nodes and remember a strict-limit rejection for
the session (Issue 431); retry classification no longer treats any
message containing `limit`, `rate` or `503` as a rate limit and
retries mid-stream `api_error` events, `finish_reason: "error"`,
cut-off replies, gateway "temporarily unavailable" messages and
Cloudflare 520/524/525 (Issue 432). Tool calls an extension handler
makes through `scope.invokeTool`/`executeProcess` dispatch as nested
calls that keep their permission/sandbox checks but emit no view-level
start, each execution records the model-issued call that owns its
item, and the Session view settles a terminal Run's running and
`awaiting_approval` items as `cancelled` (Issue 433). Windows process
snapshots, start identities and exact termination read through new
native `__process-snapshot`/`__process-start-identities`/`__process-terminate-exact`
exports of `kodax-windows-sandbox` with PowerShell fallback, so a bash
call no longer blocks the Host event loop for about a second (Issue
434). The memory review inbox scan checks `processing/` without a
lock and locks only a stale-claimed session (Issue 435; reclamation
stays with open Issue 437). The Host and the CLI stop blocking on
repeated Git and PowerShell probes: `tryGitRemote` remembers
`git config --get remote.origin.url` per directory and refreshes it
asynchronously after ten seconds, `runCliMain` installs the native
Windows process helper for daemon discovery, and `@kodax-ai/llm`
exposes `installCliWindowsProcessHelper` so CLI providers no longer
take a PowerShell snapshot on every child start and exit — a scripted
first turn on a fresh Host replies in 3.9-4.2 s instead of 5.1-5.7 s
and an ordinary turn starts no synchronous process (Issue 439). The
memory review receipt fires `onMemoryReviewReceipt` only after its job
is durably completed and `pending/<job>.json` removed, with a notifier
a throwing one cannot reopen (Issue 440). The REPL no longer jumps
while a reply streams under "Thinking…" (ScrollBox computes its window
from the incoming geometry props, Issue 438) and echoes a submitted
input at once before the Host view shows it. Every v0.7.96 stable and
v0.7.97-alpha.1 through beta.13 client contract is retained.

The CI/Release in-place upgrade gates pinned the published
`0.7.97-beta.13` tarball for this candidate (published
2026-11-21T07:59:13.884Z; registry
dist.integrity sha512-4/dwRjmM…THnFwfA== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.13.tgz asset of the v0.7.97-beta.13 GitHub
Release, sha256 fd748c85…186bc). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 20.20.2: full build
(after the version bump, so `dist` carries 0.7.97-rc.1), source and
test typechecks, the self-knowledge/`kodax_manual` registry suite,
`tests/release-workflow.test.ts`, `tests/tracker-consistency.test.ts`
and the Issue 433-440 regression suites (299 passed across the
groups), `test:host-cutover` (3 passed), the real published beta.13
Host in-place upgrade (1 passed) against the integrity-pinned public
tarball, `test:bundle` (110 passed) and the fast tier (3,795 passed,
58 skipped). The packaged Electron daemon gate runs in Release CI.

This release followed the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-rc.1` ran Full CI, all five archive builds
and the npm package gates, then created the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI. Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain separate maintainer steps.

## v0.7.97-beta.13 release preparation

Release state: `v0.7.97-beta.13` is a candidate awaiting the publishing
dispatch. npm publication has not occurred. The candidate is the
thirteenth beta of the v0.7.97 line: the Space integration repairs
and Session-read cost fixes (Issues 424-430). A client exit whose
cleanup failed no longer blocks every later start once the old Host
process has exited (Issue 424): recovery waits only for processes
that still run, returns the surviving gap (cleanup_failed,
outcome_missing, containment_unavailable, owner_identity_unverified,
owner_identity_mismatch) as the reason of a ready/start_or_connect
result, and only `host_shutdown_verified` proves the old exit, while
a cleanup exception is recorded as `cleanup.state: 'unknown'` and
the requested Host stop still goes ahead. A managed Run started with
a prepared prompt and `context.rawUserInput` sends and saves the
user's exact words, and `runManagedTask` no longer appends a second
copy (Issue 426). `runs.start` returns `warnings` for retired inputs
(`mode: 'coding'`, `agentMode: 'sa'`) on the Run handle (Issue 427),
the daemon maps Runtime failure codes (Actor settlement, Actor,
owner, archived Session) to protocol codes with the original code in
`data.conflict`/`data.reason` instead of `internal_error` (Issue
428), and `runtime.daemon.integrations()` reads integration health
without the preflight (`daemon.integrations.get`,
`integrationConfigResilience.healthQuery`, Issue 429). The daemon
preflight reuses cached Session-list and Actor metadata with the
stat identity of their files, retries `data_changed` reads briefly
and skips a Session removed after the inventory — on 3230 Sessions,
preflight with no Run went from about 4.5s to about 39ms once warm
(Issue 430). Session first-line reads start at 4KB and grow only for
long lines, a conversation page reads each inline record with one
read (Issue 429), a Session's malformed-record warning logs once per
count per process (Issue 425), and display-history checkpoints
append one bounded `meta_update` delta while a Run is active instead
of rewriting the whole Session every 500ms, with the folded history
rewritten after the Run ends. FEATURE_312/313 register the SDK v2
contract decisions (stable history identity; queryable recovery
state with the stall cap landing on mainline first). Every v0.7.96
stable and v0.7.97-alpha.1 through beta.12 client contract is
retained.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.12` tarball (published 2026-11-21T01:22:25.391Z; registry
dist.integrity sha512-0sUrPqnK…v44pg== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.12.tgz asset of the v0.7.97-beta.12 GitHub
Release, sha256 a610657c…b248a). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 20.20.2: full build
(after the version bump, so `dist` carries 0.7.97-beta.13), source and
test typechecks, the self-knowledge/`kodax_manual` registry suite,
`tests/release-workflow.test.ts` and `tests/tracker-consistency.test.ts`
(131 passed across the three groups), `test:host-cutover` (3 passed),
the real published beta.12 Host in-place upgrade (1 passed) against
the integrity-pinned public tarball, `test:bundle` (110 passed) and
the fast tier (3,786 passed, 58 skipped). Two tracker
breaks from the pre-release commits were fixed before dispatch: the
FEATURE_312/313 planned rows use anchor-only `[Addition](#…)` links to
their in-file record sections, so `extractLinkPathOrSentinel` now
treats an anchor-only design link as `__pending__`, and their
registration had left the curated counters stale (Planned 17→19,
Total 92→94); the KNOWN_ISSUES summary's new `, 1 ready` bucket beside
the Open count is now parsed and checked against the `ready` rows.
The packaged Electron daemon gate runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-beta.13` runs Full CI, all five archive
builds and the npm package gates, then creates the tag at the
dispatched commit and the GitHub pre-release from that run's
artifacts. Ordinary branch pushes do not run CI. Cross-platform
manual acceptance, installed Space/SDK acceptance, the Space
dependency bump and npm publication remain separate maintainer steps.

## v0.7.97-beta.12 release preparation

Release state: `v0.7.97-beta.12` was published on 2026-11-20 as a GitHub
prerelease from run 44786158959 at `99e2e0178` (all 21 jobs green on
that dispatch's first attempt: Full CI including the packaged Electron
daemon job, all five archive builds and the npm package gates; 13
assets). npm publication has not occurred. The universal npm tarball
asset is `kodax-ai-kodax-0.7.97-beta.12.tgz`, sha256
`a610657c…b248a`, matching `SHA256SUMS`. The release is the twelfth
beta of the v0.7.97 line: one prompt chain for every root Run and a
final outcome for every Stop.
Every root Run — `runKodaX`, `startKodaX`, `KodaXClient`, the Runner
preset and `runs.start` without `mode` — now routes through the managed
Worker and sends the same tool descriptions as Space and the REPL
(FEATURE_311, about 28-34% smaller first-request input), SA mode is
retired (FEATURE_310), and applications shape the managed prompt
through `context.prompt` (`KodaXPromptSpec`) while `maxIter` bounds a
root Run. SDK capability `actorSettlementConvergence` is `3`: every
Stop settles (Issues 412-414) — a late save reconciles, an
unconfirmable Actor tree ends `failed` with
`actor_settlement_not_persisted`, and a fenced Session heals in the
background without a Host restart — a Run asked to stop no longer
blocks Host exit, and a failed Run reports its real cause in
`failure.detail` with credentials removed (ADR-078). Provider requests
send `X-Session-Id`, new session ids are UUIDv7, Host `create`/`fork`
reject unsafe session ids, A2A Tasks continue one Runtime Session per
principal context, and their Runs neither read nor write the Host
owner's memory (Issues 416-418, 423, ADR-077). Constructed artifacts
load only with a machine-local approval, and a directory alias no
longer exposes the trusted project Exec Policy (Issues 419, 422).
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.11 client
contract is retained.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.11` tarball (published 2026-11-16T13:38:37Z; registry
dist.integrity sha512-RDI+PRx3…oVow== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.11.tgz asset of the v0.7.97-beta.11 GitHub
Release, sha256 93ee716f…8b53c6). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host. The upgrade also exercises
the auto-start fix that keeps attaching a busy v2 Host
(`actorSettlementConvergence` defaults to 2 in auto-start; an explicit
requirement of 3 still replaces an idle v2 daemon).

Local candidate validation on Windows with Node 24.22.2: full build
(after the version bump, so `dist` carries 0.7.97-beta.12), source and
test typechecks, the self-knowledge/`kodax_manual` registry suite
(98 passed), `tests/release-workflow.test.ts` (28 passed),
`tests/tracker-consistency.test.ts` (4 passed), `test:host-cutover`
(3 passed; npm 11.19.1 emits the array `npm pack --json` manifest the
unified-release fixture parses), the real published beta.11 Host
in-place upgrade (1 passed) against the integrity-pinned public
tarball, and `test:bundle` (107 passed; one first full-suite run
failed `bundled-daemon-compaction` on a `protocol_closed` transport
close under parallel load — it passed on the re-run and three
isolated runs). The fast vitest tier was also run locally with Node
22.23.1, the CI baseline (3782 passed); do not judge it under Node 24,
whose `node --test` spec reporter (`ℹ pass 1`) breaks the four
scripted first-turn/contract suites that assert the Node 20/22 TAP
output (`# pass 1`) — no CI row runs Node 24. The unit tier ran on
Node 20 (14109 passed; one `oauth-connect` `bad port` flake under
parallel load passed twice in isolation) and the contract tier passed.
The packaged Electron daemon gate runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-beta.12` runs Full CI, all five archive
builds and the npm package gates, then creates the tag at the
dispatched commit and the GitHub pre-release from that run's
artifacts. Ordinary branch pushes do not run CI; the fifty-nine
commits between the beta.11 dispatch and this candidate first ran
through a candidate-only CI dispatch on the release commit
(44775672229). Every Linux row passed; the two Windows portable
shards first lost three tests to runner-class stalls (a 332 ms local
PowerShell cache test and two daemon tests at 3.7 s / 7.4 s local all
timed out at their 30–60 s budgets), and one re-run cleared shard 2
while `extensions/helpers.test.ts` kept timing out at 30 s on the
same runner. Its stubbed `LOCALAPPDATA` deliberately cold-starts
PowerShell's module analysis (~22 s per Issue 386), so runner image
drift had outgrown the default budget: the test now allows 120 s for
the command and 150 s for the test. The first publishing dispatch
(44784142654) then failed the offline work-mode archive gate on all
three POSIX builds: the coding-mode root no longer carries
`relationship_scan`, which is the documented beta.12 behavior — with
`repoIntelligenceMode: 'off'` the AMA Worker now offers no
repository-intelligence tools, and that gate fixture runs every mode
under 'off'. Reproduced locally against a locally built win-x64
archive (bun 1.4.4, as pinned) after updating the assertion to expect
the absence; the gate then passed in full (25 s). The dispatch was
cancelled and re-dispatched from the fix commit. The universal npm
tarball asset is `kodax-ai-kodax-0.7.97-beta.12.tgz` with its
`SHA256SUMS` checksum. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication
remain separate maintainer steps.

## v0.7.97-beta.11 release preparation

Release state: `v0.7.97-beta.11` was published on 2026-11-16 as a GitHub
prerelease from run 43850422130 at `b351ce378` (all five archive builds,
Full CI and the npm package gates green after three failed-job re-runs;
13 assets). npm publication has not occurred. The release is the
eleventh beta of the v0.7.97 line: readable
Session history during a busy Run and tool-neutral Skills. Older
Conversation cache pages, entry chunks and cursors stay readable and
valid while a Run writes: each cache keeps an append-only revision log
(cache format v11) with prefix-preserving full-save rebuilds, reads run
without the write boundary or the newest revision, checkpoint saves are
throttled to 500 ms, and a read blocked by another writer reports
`data.reason: 'writer_active'` instead of `source_changed`
(`ClientHistoryResyncReason` gains `'writer_active'`). `allowed-tools`
in a Skill or command no longer restricts tools, hooks or dynamic
context — every call follows the Host permission mode and sandbox — the
builtin Skills drop the field, and a packaged Electron app resolves
builtin Skills to the `app.asar.unpacked` copy. Session views retain a
failed Run's `type: 'error'` item with `sourceRunId` and the safe
failure message, and `ask_user_question` names skipped question texts
as `unanswered` in partial results while duplicate question texts in
one batch are rejected before asking. Every v0.7.96 stable and
v0.7.97-alpha.1 through beta.10 client contract is retained.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.10` tarball (published 2026-11-14T23:49:40Z; registry
dist.integrity sha512-33dnqhfD…gQLQ== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.10.tgz asset of the v0.7.97-beta.10 GitHub
Release, sha256 360498dc…b2e615). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 24.22.1: full build
(after the version bump, so `dist` carries 0.7.97-beta.11), source and
test typechecks, the self-knowledge/`kodax_manual` registry suite
(52 passed), `tests/release-workflow.test.ts` (28 passed),
`tests/tracker-consistency.test.ts` (4 passed), `test:host-cutover`
(3 passed; the unified-release fixture's `npm pack --json` parsing
needs npm 10 — the local run used npm 10.9.10 under Node 24 because
npm 12.2.0 emits a keyed object instead of the array manifest), the
real published beta.10 Host in-place upgrade (1 passed) against the
integrity-pinned public tarball, and `test:bundle` (106 passed; this
workstation has no npm on `PATH`, so the `npm pack` fixtures ran
through a temporary npm 10.9.10 `npm.cmd` shim). The packaged Electron
daemon gate runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-beta.11` runs Full CI, all five archive
builds and the npm package gates, then creates the tag at the dispatched
commit and the GitHub pre-release from that run's artifacts. Ordinary
branch pushes do not run CI; the thirteen commits between the beta.10
dispatch and this candidate first ran through a candidate-only CI
dispatch on the release commit (run 43846367041, every job green).
The publishing dispatch (run 43850422130 at `b351ce378`) then failed
`build (darwin-x64)` on three consecutive attempts, each time on a
different untouched bundled test with the same
`daemon_startup_failed` readiness timeout: `informational commands
remain available with corrupt core config` at its 90-second deadline,
then `shared Host retains a bounded Skill catalog: ama/profile` and
`bundled SDK preserves MCP output end to end: host-denied-sa` each at
about 61 seconds, while the identical bundle suite stayed green on
darwin-arm64, both Linux builds, Windows (packaged Electron job) and
in the candidate-only dispatch — runner-class slowness on
`macos-15-intel` during GitHub's 2026-11-16 partially degraded service
day. The fourth failed-job re-run on a fresh runner passed every job
and the run published. The universal npm tarball asset is
`kodax-ai-kodax-0.7.97-beta.11.tgz`, sha256 `93ee716f…8b53c6`,
matching `SHA256SUMS`. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication
remain separate maintainer steps.

## v0.7.97-beta.10 release preparation

Release state: `v0.7.97-beta.10` was published on 2026-11-15 as a GitHub
prerelease from run 43617234911 at `1c45ad53c` (all five archive builds,
Full CI and the npm package gates green after one failed-job re-run; 13
assets). npm `beta` points to `0.7.97-beta.10` (published
2026-11-14T23:49:40Z). The release is the tenth
beta of the v0.7.97 line: merged-input acknowledgement in the Space
client contract. When the Host merges queued `after_turn` inputs into
one canonical user message, `ClientViewItem.inputIds` names every
merged input, head (`inputId`) first, on live views, restored sessions
and read history alike (the REPL `HistoryItem` and restored-history seed
carry the same field), so a client retires each merged input's pending
bubble without per-input reads; the field is absent on unmerged
messages and legacy history, and acceptance confirmation still uses
`inputs.read`. A Host restart between saving a merged user message and
marking its batch submitted no longer restores the merged non-head
inputs as `queued`: every pending-input restore, `validateRestore`
filter and interrupt filter goes through one `messageConsumesInput`
check that treats `inputId` and every `inputIds` entry as consumed,
matching the merge acknowledgement path. Every v0.7.96 stable and
v0.7.97-alpha.1 through beta.9 client contract is retained; no Host
capability negotiation changed.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.9` tarball (published 2026-11-13T21:57:01.081Z; registry
dist.integrity sha512-eXjZoG+p…mj4Q== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.9.tgz asset of the v0.7.97-beta.9 GitHub
Release, sha256 65ec24d6…8dacb3). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-beta.10), source and
test typechecks, the fast tier (3,795 passed, 58 skipped), the unit tier
(14,030 passed, 7 skipped), the contract tier (1,072 passed),
`tests/release-workflow.test.ts` and `tests/tracker-consistency.test.ts`
(32 passed), the self-knowledge/`kodax_manual` suites (106 passed),
`test:bundle` (110 passed), `test:host-cutover` (3 passed), the real
published beta.9 Host in-place upgrade (1 passed) against the
integrity-pinned public tarball, the Windows startup ownership and
cancellation contracts (171 passed), `test:native`, the Windows portable
tier (3,223 passed, 34 skipped across both shards), the Windows system
tier (921 passed, 29 skipped across both shards) and the real-terminal
PTY streaming-scroll gate. The packaged Electron daemon gate runs in
Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all` with
`release_tag=v0.7.97-beta.10` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do
not run CI. The dispatch (run 43617234911 at `1c45ad53c`) failed its
first attempt only on `system (node 20)`, where the untouched
`keeps the session usable after stopped Shell cleanup remains unknown`
variant in `src/sdk-runtime.shell-timeout.test.ts` saw its successor Run
settle `failed` instead of `completed` (the suite's file has prior CI
budget evidence at `152ec646b`; the variant passes solo three-of-three
under the local Node 20.20.2 and the whole file under Node 22) — an
infrastructure flake covered by one failed-job re-run on the unchanged
candidate, after which every job passed and the run published. The
universal npm tarball asset is `kodax-ai-kodax-0.7.97-beta.10.tgz`,
sha256 `360498dc…b2e615`, matching `SHA256SUMS`. Cross-platform manual
acceptance, installed Space/SDK acceptance and the Space dependency bump
remain separate maintainer steps.

## v0.7.97-beta.9 release preparation

Release state: `v0.7.97-beta.9` was published on 2026-11-13 as a GitHub
prerelease from run 43469240727 at `71c3b033d` (all five archive builds,
Full CI and the npm package gates green; 13 assets) and to npm on
2026-11-13T21:57:01Z (dist-tag `beta`). The release is the ninth
beta of the v0.7.97 line: data root relocation for Space (FEATURE_306),
steer withdrawal, and two Host fixes from Space integration.
`resolveKodaXHome` resolves the data root without touching
`process.env` and ignores a relative `KODAX_HOME` with a warning;
`copyKodaXDataRoot` copies a data root into an empty target under an
incomplete marker, skips per-Host state, refuses a running Host and
rebases absolute paths into the old root in `.json` / `.jsonl` files.
`inputs.withdraw` takes back a `steer` input until its Run claims it. A
principal-scoped client exit stop is refused with `connected_clients`
before draining while a peer is attached (Issue 410), and a failed
Windows daemon launch names the cause its own attempt logged (Issue 409
follow-up). Every v0.7.96 stable and v0.7.97-alpha.1 through beta.8
client contract is retained.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.8` tarball (published 2026-11-12T15:43:35.104Z; registry
dist.integrity sha512-KCwvT9mu…Sptkw== packs to the same bytes as the
kodax-ai-kodax-0.7.97-beta.8.tgz asset of the v0.7.97-beta.8 GitHub
Release, sha256 ba00f68d…ad200c). The 1,005-run retention test in
`src/sdk-runtime.test.ts`, which timed out on the Windows system 2/2
shard in the beta.6 and beta.8 dispatches, now has a 300-second
deadline.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-beta.9), source and
test typechecks, the fast tier (3,795 passed, 58 skipped), the unit tier
(14,029 passed, 7 skipped), the contract tier (1,072 passed),
`tests/release-workflow.test.ts`, `tests/tracker-consistency.test.ts`
and the self-knowledge/`kodax_manual` suites (127 passed),
`test:bundle` (110 passed), `test:host-cutover`, the real published
beta.8 Host in-place upgrade (1 passed) against the integrity-pinned
public tarball, the Windows startup ownership and cancellation contracts
(171 passed), `test:native`, the Windows portable tier (3,223 passed,
34 skipped) and the Windows system tier (919 passed, 29 skipped). The
system tier's one failure, `rebuilds its snapshot directory after
external deletion`, finds its snapshot directory by diffing the shared
`%TEMP%` listing and picked up a directory created by a live KodaX Host
on the workstation; it passes solo, and CI runners have no such Host.
The packaged Electron daemon gate runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all` with
`release_tag=v0.7.97-beta.9` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do
not run CI. The first dispatch (run 43463795038 at `e2326a2f7`) failed
on the Node 20 unit row, where `src/runtime-daemon/maintenance.test.ts`
assumed `opendir` lists the denied candidate first (ext4 hash order
listed the later one first); `71c3b033d` makes that test
order-independent. That run's Windows jobs also hit runner-load
timeouts in unchanged code (PowerShell-backed OAuth sealing and
`exec`, a queue-boundary fixture and two bundled Electron-job tests).
The second dispatch (run 43469240727) failed its first attempt only on
two timing fixtures: the 150 ms parallel-read window in
`tests/first-turn-script-model.test.ts` (Node 20 fast) and the 40 ms
`honors timeout while the first snapshot waits on slow global Temp
cleanup` in `src/sdk-runtime.test.ts` (Windows system 2/2). One
failed-job re-run on the unchanged candidate passed and published. The
parallel-read window was widened to two seconds after the tag. The
universal npm tarball asset is `kodax-ai-kodax-0.7.97-beta.9.tgz`,
sha256 `65ec24d6…8dacb3`, matching `SHA256SUMS`. Cross-platform manual
acceptance, installed Space/SDK acceptance, and the Space dependency bump
(FEATURE_305 T6 and FEATURE_306 follow-ups) remain separate maintainer
steps.

## v0.7.97-beta.8 release preparation

Release state: `v0.7.97-beta.8` was published on 2026-11-12 as a GitHub
prerelease from run 43238905900 at `56dea3830` (all five archive builds,
Full CI and the npm package gates green; 13 assets) and published to npm
on 2026-11-12T15:43:35Z (dist-tag `beta`). The release is the eighth
beta of the v0.7.97 line: the Windows daemon startup reliability
repairs from the customer incident report (Issue 409). The fail-closed
startup path no longer compiles C# through PowerShell: Job membership,
kill-on-close and both process-creation identities are verified by the
bundled, hash-verified native `__daemon-job-identity`, and the startup
Job owner is the native `__daemon-job-supervise` helper (suspended
start, assignment before resume, atomic readiness publication, refusal
of a pre-existing same-name Job). A failed startup retains its exact
cleanup handles while admissions for the same home/slot serialize until
cleanup settles; `child_exit` is retryable, a competing startup owner
must be alive to matter, and the exited child's last `bootstrap.log`
`[Error]` line is surfaced. Every v0.7.96 stable and v0.7.97-alpha.1
through beta.7 client contract is retained; no SDK surface changes.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.7` tarball (published 2026-11-12T05:07:12.016Z; registry
dist.integrity sha512-GBEgt0X0…Offtw== equals the
kodax-ai-kodax-0.7.97-beta.7.tgz asset of the v0.7.97-beta.7 GitHub
Release, sha256 50c65ba0…1f414). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build
(after the version bump, so `dist` carries 0.7.97-beta.8), source and
test typechecks, the targeted daemon Job suites (149 passed across
`windows-job-identity*`, `windows-job-native-supervisor`,
`process-admission`, `process`, `windows-job-supervisor` and agent
`process-tree.windows`), the self-knowledge and manual-tool
(`kodax_manual`) suites (102 passed), `tests/release-workflow.test.ts`
(28 passed), `tests/tracker-consistency.test.ts` (4 passed),
`test:host-cutover` (3 passed), the contract tier (1,072 passed), the
unit tier (14,012 passed, 7 skipped), the fast tier (3,757 passed,
57 skipped), `test:bundle` (110 passed) and the real published beta.7
Host in-place upgrade (1 passed) against the integrity-pinned public
tarball. The first two full unit runs each failed one load-sensitive
real-process test (`benchmark/visual-harness/pilot-runner.test.ts`
fetch failures twice, then `deterministic-evaluator` exit codes; each
file passes solo) and the unchanged candidate's third full run passed
every test; the first bundle re-run on the rebuilt dist hit one
transient `EBUSY` temp-directory cleanup lock that passes solo. The
first upgrade-gate attempt ran against a `dist` built before the
version bump, so the same-version Host reported `runtimeBuild` instead
of `runtimeVersion`; the correctly versioned rebuild passes. The
system tier runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all` with
`release_tag=v0.7.97-beta.8` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do
not run CI. The dispatch (run 43238905900) failed its first attempt only
on `Windows source (system 2/2)`, where the untouched real-process test
`caps in-memory terminal run records while keeping persisted run lookup
available` in `src/sdk-runtime.test.ts` exceeded the 150-second test
deadline at 150,969 ms (the same file and deadline class as the beta.6
flake; the test passes locally in about 46 seconds) — an infrastructure
flake covered by one failed-job re-run on the unchanged candidate, after
which every job passed and the run published. The universal npm tarball
asset is `kodax-ai-kodax-0.7.97-beta.8.tgz`, sha256
`ba00f68d…ad200c`, matching `SHA256SUMS`. Cross-platform manual
acceptance, installed Space/SDK acceptance and the Space dependency bump
(FEATURE_305 T6 follow-up) remain separate maintainer steps.

## v0.7.97-beta.7 release preparation

Release state: `v0.7.97-beta.7` was published on 2026-11-12 as a GitHub
prerelease from run 43140277830 at `7e6b7d4c1` (all five archive builds,
Full CI and the npm package gates green on the first dispatch; 13
assets) and to npm on 2026-11-12T05:07:12Z (dist-tag `beta`). The release
is the seventh
beta of the v0.7.97 line: the Space SDK image projection, attachment and
approval-attribution repairs triaged from the Space integration report
(Issue 408). User image observation labels leave the current view,
canonical history and search, which return the user's original text;
image observations surface as optional attachment observation facts;
the Host attachment reader accepts PNG, JPEG, WebP and GIF with actual
byte validation and the actual `mediaType`, resolving history attachment
IDs as well as live view IDs; the read-only `visual_*` tools resolve to
the `read` capability beside an explicit built-in inventory with a
completeness test; and extension `tool:before` approvals carry structured
`extensionAsks` attribution that survives aggregation, child forwarding,
the Host registry and both client adapters. Every v0.7.96 stable and
v0.7.97-alpha.1 through beta.6 client contract is retained.

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.6` tarball (published 2026-11-11T14:00:50.591Z; registry
dist.integrity sha512-4SZmAXEg…T8zA== equals the
kodax-ai-kodax-0.7.97-beta.6.tgz asset of the v0.7.97-beta.6 GitHub
Release, sha256 5d2113ac…2502442). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build,
source and test typechecks, the self-knowledge and manual-tool
(`kodax_manual`) suites (101 passed), `tests/release-workflow.test.ts`
(28 passed), `tests/tracker-consistency.test.ts` (4 passed),
`test:host-cutover` (3 passed), the contract tier (1,072 passed), the
unit tier (13,982 passed, 7 skipped), the fast tier (3,757 passed,
57 skipped), `test:bundle` (110 passed) and the real published beta.6
Host in-place upgrade (1 passed) against the integrity-pinned public
tarball. The first two full fast runs each failed one
`src/sdk-client.crash.test.ts` scenario whose first provider request
hit a local transport failure under full-suite machine load
(`providerRequests: 0`, network before the first delta); the file
passes in isolation and the unchanged candidate's third full run passed
every test, matching the beta.6 preparation's load-flake pattern. The
system tier runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all` with
`release_tag=v0.7.97-beta.7` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do
not run CI. The dispatch (run 43140277830) passed every job and published.
The universal npm tarball asset is `kodax-ai-kodax-0.7.97-beta.7.tgz`,
sha256 `50c65ba0…1f414`, matching `SHA256SUMS`. Cross-platform manual
acceptance, installed Space/SDK acceptance and the Space dependency bump
(FEATURE_305 T6 follow-up) remain separate maintainer steps.

## v0.7.97-beta.6 release preparation

Release state: `v0.7.97-beta.6` was published on 2026-11-11 as a GitHub
prerelease from run 43018115059 at `367f5e752` (all five archive builds,
Full CI and the npm package gates green; 13 assets) and to npm on
2026-11-11T14:00:50Z (dist-tag `beta`). The release is the
sixth beta of the v0.7.97 line: one Host per `KODAX_HOME` (ADR-075,
FEATURE_305, designed under the `v0.7.98` planning identifier). The
breaking change removes the Host-location `profile` from the SDK entry
points and the `kodax daemon`/`a2a serve` commands; passing it fails with
`runtime_host_migration_required`. A legacy-slot Host that an older Space
started is still found through the storage-owner redirect, and its
profile-split Session settings, order, queued inputs and Session-scoped
permission grants merge once into the one Host's state; global grants
approved in such a Host are dropped (Issue 407). Space and the CLI share
one compatible Host across installations and versions (Issue 405), and a
CLI started beside Space's Host attaches to it and keeps provider
credentials (Issue 406). The standalone binary's Linux native text
authority builds in digest-pinned `manylinux2014` images and loads on
glibc 2.17 and on kernels before 5.8 (Issues 403–404; CI rejects any addon
needing a newer `GLIBC_*` symbol), a failed native text addon load no
longer crashes the next tracked write (Issue 402), and Session settings
capture user-level defaults once instead of drifting with shared
configuration. Acceptance is recorded in the
[FEATURE_305 test guide](test-guides/FEATURE_305_v0.7.97_TEST_GUIDE.md).

The CI/Release in-place upgrade gates now pin the published
`0.7.97-beta.5` tarball (published 2026-11-10T09:40:09.927Z; registry
dist.integrity sha512-QLU8cCBc…f20DwA== equals the
kodax-ai-kodax-0.7.97-beta.5.tgz asset of the v0.7.97-beta.5 GitHub
Release, sha256 0f5c154b…b0cefd6). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

Local candidate validation on Windows with Node 22.23.1: full build,
source and test typechecks, the registry (`kodax_manual`) suite
(47 passed), `tests/release-workflow.test.ts` (28 passed),
`tests/tracker-consistency.test.ts` (4 passed), `test:host-cutover`
(3 passed), the contract tier (1,072 passed), the unit tier
(13,977 passed), the fast tier (3,745 passed) — the unit and fast first
runs each had one failure that passed on an immediate unchanged-candidate
rerun — `test:bundle` (110 passed) and the real published beta.5 Host
in-place upgrade (1 passed) against the integrity-pinned public tarball.
The system tier runs in Release CI.

This release follows the single publishing dispatch described under
[Current release execution](#current-release-execution): `target=all` with
`release_tag=v0.7.97-beta.6` runs Full CI, all five archive builds and the
npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do
not run CI. Cross-platform manual acceptance, installed Space/SDK
acceptance and the Space dependency bump (FEATURE_305 T6 follow-up)
remain separate maintainer steps.

The first publishing dispatch (run 43011838267 at `f85af054a`) failed
three jobs and created no tag. The Runtime daemon Unix socket gate still
passed the `profile` option that FEATURE_305 removed and failed
deterministically; `4f40af145` points the gate at the fixed
`runtime/daemon/default` slot. The real-terminal PTY gate timed out on
"displayed Session identity": the Ink REPL renders in the alternate
screen buffer, so a restored fixture transcript drops the banner with the
session id from the emulator buffer and the viewport-only poll races the
restore (reproduced 2-of-3 locally before, 6-of-6 after the fix);
`10a0dd60f` reads the identity from the raw terminal stream. The third
failure was one Windows effect Job supervisor startup exceeding its
15-second budget on a slow runner — the sibling test in the same file
passed at 13.3s and the whole file passes locally in about 8 seconds —
an infrastructure flake covered by the re-run rule. The second dispatch
(run 43018115059 at `367f5e752`) passed every job except `Windows source
(system 2/2)`, where two untouched real-process tests in
`src/sdk-runtime.test.ts` exceeded Actor-settlement and 150-second test
deadlines (one recorded 158s; both pass locally) — an infrastructure
flake covered by one failed-job re-run, after which the run published.
The universal npm tarball asset is
`kodax-ai-kodax-0.7.97-beta.6.tgz`, sha256
`5d2113ac…2502442`, matching `SHA256SUMS`.

## v0.7.97-beta.5 release preparation

Historical preparation record: the upgrade baseline below reflects
preparation time. The CI/Release upgrade gates now pin `0.7.97-beta.5`.

Release state: `v0.7.97-beta.5` was published on 2026-11-10 as a
GitHub prerelease and as npm `beta`. The release is the
fifth beta of the v0.7.97 line: the `KodaX-next-dev` integration (SDK
foundation hardening for Issues 378–385, FEATURE_303 proxy and private CA
support, FEATURE_304 extension asks, durable visual observations, Managed
Run Context reuse, scoped tool contracts and the root goal budget for child
usage) plus post-integration repairs: Windows sandboxing after a profile
file is replaced (Issue 399), extinct Run child records at cold Host start
(Issue 398), idle agent-home retention with `daemon.log` rotation
(Issue 400), the PowerShell module cache in extension `exec` (Issue 386)
and Host-owned PNG evidence reads. Integration acceptance and its limits
are recorded in the
[next-dev integration record](designs/next-dev-integration-execution-2026-11-09.md);
the visual tools' whole-task value remains unproven.

Local candidate validation on Windows with Node 22.23.1: full build, source
and test typechecks, the unit (13,959 passed) and contract (1,072 passed)
tiers, the fast tier (3,734 passed; its one failure was the KNOWN_ISSUES
summary line that `371709bcf` wrote outside the tracker format, fixed in
`01e29b96e`), `tests/release-workflow.test.ts` (28 passed),
`test:bundle` (110 passed), `test:host-cutover` (3 passed) and the real
published beta.4 Host in-place upgrade (1 passed). The system tier runs in
Release CI. The local Windows CLI is
5,168,525 bytes, 24,179 bytes under the unchanged 5 MiB minus 49 KiB gate;
the five-manifest universal build in Release CI is authoritative. The
CI/Release upgrade gates now pin the published `0.7.97-beta.4` tarball
(published 2026-11-08T12:10:43.135Z; its registry integrity equals the
beta.4 GitHub Release asset). Run that fixture locally with Windows
`tar.exe` ahead of Git's GNU `tar` on `PATH`: GNU `tar` reads the `C:`
drive in the archive path as a remote host.

This is the first release through the single publishing dispatch described
under [Current release execution](#current-release-execution): `target=all`
with `release_tag=v0.7.97-beta.5` runs Full CI, all five archive builds and
the npm package gates, then creates the tag at the dispatched commit and the
GitHub pre-release from that run's artifacts. Ordinary branch pushes do not
run CI. Cross-platform manual acceptance and installed Space/SDK acceptance
remain separate maintainer steps.

The first publishing dispatch (run 42774928059 at `38a6c26f2`) passed every
job except `test (node 20 unit)`. `benchmark/visual-harness/native-task-cell.test.ts`
stubbed `KIMI_API_KEY`, but kimi-code reads `KIMI_CODE_API_KEY`, so the file
had passed only on machines holding a real key. That run skipped its publish
job and created no tag; `6a6fa5465` stubs the provider's variable. The
second dispatch (run 42779240164 at `a28bdb7f2`) then hit two Windows
runner flakes in the packaged Electron job across three attempts: the
hosted-A2A bundle test missed `daemon start`'s default 5-second readiness
wait (attempts 1 and 3; `913cd6d81` gives the fixture a 25-second budget),
and attempt 2 hit the documented host-recovery timing flake. No tag was
created; the release is dispatched again from the corrected commit.

## v0.7.97-beta.4 release preparation

Historical preparation record: the baseline and publication status below
reflect preparation time. beta.4 was published on 2026-11-08 and the
CI/Release upgrade gates now pin `0.7.97-beta.4`.

Release state: `v0.7.97-beta.4` was published as a GitHub prerelease and
to npm on 2026-11-08T12:10:43Z (dist-tag `beta`). It is the fourth beta of the
v0.7.97 line, repairing the Space SDK instruction and history client
contracts: AGENTS-only editor loading returns beside a tagged instruction
loader whose ordered sources carry `kind:'agents'|'rule'` with typed skip
diagnostics; complete Fork/Rewind/Retry turn targets validate
revision-fenced under the storage lock, `resync_required` replaces stale
results through the shared error contract, and history reading gains
bidirectional paging, cancellable budgeted reads and bounded source reuse
without extra Provider requests. The SDK negotiates history contract v2 on
the wire while strict beta.3 clients keep their original response shapes;
typed capability checks and optional Product launcher requirements add no
mandatory basic-startup gates, and model prompts are unchanged. Source
validation — full build, source/test typechecks, all four test tiers
(19,768 passed) and the real beta.2 in-place upgrade fixture — is recorded
in the SDK migration notes and the FEATURE_298 test guide; the CI/Release
upgrade gate now pins the published `0.7.97-beta.3` tarball (published
2026-11-08T00:12:56.388Z, confirmed in the public npm registry) and that
in-place upgrade passed locally against the real artifact. The CLI embeds
its native manifest map compactly, without the single-manifest copies and
`legal` entries the runtime never reads: the five-native universal build had
ended 1,948 bytes past the audited 49 KiB headroom and is now 356 bytes under
the unchanged gate; no reserve was lowered. The
tag-triggered Release workflow runs the reusable CI workflow alongside the
build matrix; ordinary branch pushes do not trigger it, while CI can also
be dispatched manually. The `-beta` tag suffix marks the release as a
GitHub pre-release automatically. npm registry publication remains a
separate maintainer step. Cross-platform manual acceptance and installed
Space/SDK acceptance remain separate from local evidence.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do not
  run CI. A `v*` tag starts Release, including the reusable full CI workflow.
- Full CI and all five native build jobs run concurrently. The GitHub Release
  requires successful CI, all platform archive checks, and the universal npm
  package checks. Manual dispatch builds candidates but never publishes a Release.
- Each build validates its actual archive before the longer Electron checks.
  Bundle and archive steps have five-minute process limits; the archive test
  has a three-minute test budget, aborts pending waits and retains failure
  evidence. Failed archive evidence is uploaded for seven days. No failed test
  is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an unchanged
  candidate. A source or workflow fix requires a new commit/run. Verify the
  final tag SHA and every required job; an earlier green branch run is not
  evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`.

## v0.7.97-beta.3 release preparation

Historical preparation record: the baseline and publication status below
reflect preparation time. beta.3 was published on 2026-11-08 and the
CI/Release upgrade gates now pin `0.7.97-beta.3`.

Release state: `v0.7.97-beta.3` is a candidate awaiting multi-platform CI.
npm publication has not occurred. The candidate is the third beta of the
v0.7.97 line, a repair release for long-context recovery, durable Actor
settlement and saved Session history. The release branch includes the
integration candidate and the upstream daemon maintenance change. Merge
`5057f7828` retains both saved-history entries and the idle maintenance
scheduler in the packaged CLI. The last published Host-upgrade baseline is
`0.7.97-beta.2`, confirmed in the public npm registry on 2026-11-07
(published 2026-11-04T23:47:39.827Z). Tagging beta.3 does not advance it;
bump the CI/Release upgrade gates only after the maintainer publishes beta.3
to npm. The CI/Release upgrade fixture pins that public tarball by SHA-512.

The candidate combines capacity recovery and complete-summary parsing,
durable independent Actor settlement/restart reconciliation, the first-root-Run
work-mode lock, and DOCX/LibreOffice evidence improvements. Mainline adds
scoped Markdown rule fragments (`~/.kodax/rules`, `.kodax/rules`), the
`productHistoryLocation` and `productHistoryTurnResolution` Host capabilities,
verified-containment recovery of interrupted Host exits, Host build sharing
across installations, bounded idle cleanup of abandoned daemon publications
and a narrower Windows boot-identity query. A paged original input page
replaced by capacity admission now stays unread. Complete audited
Windows programs move into packaged resources so the CLI again preserves
49 KiB beneath the unchanged 5 MiB limit. This remains below the 64 KiB
reserve targeted for v0.7.99. LibreOffice may recalculate fields;
conversion is not proof of Word/WPS pagination or current TOC values.

Joint regression, artifact and bounded real-model results are recorded in
[the FEATURE_302 T12-J integration acceptance](test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md#t12-j-local-main-integration--2026-10-31).
Real-model probes use a 64K application budget on models with larger native
windows; they do not validate native sub-100K models or arbitrary whole-document
reading quality. Cross-platform native release gates and installed Space/SDK
acceptance remain separate from local Windows candidate evidence. The remaining
next-dev feature merge is deferred until after this repair release. The
tag-triggered Release workflow runs the reusable CI workflow alongside the
build matrix; ordinary branch pushes do not trigger it, while CI can also be
dispatched manually. The `-beta` tag suffix marks the release as a GitHub
pre-release automatically. npm registry publication remains a separate
maintainer step.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do not
  run CI. A `v*` tag starts Release, including the reusable full CI workflow.
- Full CI and all five native build jobs run concurrently. The GitHub Release
  requires successful CI, all platform archive checks, and the universal npm
  package checks. Manual dispatch builds candidates but never publishes a Release.
- Each build validates its actual archive before the longer Electron checks.
  Bundle and archive steps have five-minute process limits; the archive test
  has a three-minute test budget, aborts pending waits and retains failure
  evidence. Failed archive evidence is uploaded for seven days. No failed test
  is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an unchanged
  candidate. A source or workflow fix requires a new commit/run. Verify the
  final tag SHA and every required job; an earlier green branch run is not
  evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`.

## v0.7.97-beta.2 release preparation

Historical preparation record: the publication status below predates the
beta.2 publication confirmed in the beta.3 section above.

Release state: `v0.7.97-beta.2` is a candidate awaiting multi-platform CI.
npm publication has not occurred. The candidate is the second beta of the
v0.7.97 line, hardening Script execution reliability: VM call paths expose
complete collision-safe tool aliases beside original names with typed
program data (normalized read windows and trusted structured JSON) and
duplicate model output projected only while original receipts stay fully
readable; native tool names are encoded at the Anthropic-compatible wire
boundary restoring canonical identity, arguments, permissions and deltas;
an isolated optional sourceContent view preserves original content beside
display output, and Host tools may declare outputSchema served on demand
through `mcp_describe` without enlarging default menus; missing Node
globals gain bounded contextual guidance without displacing original
QuickJS error JSON or settled receipts. Shared Host recovery refreshes
promoted observers, preserves owner-bound pending input recovery with
idempotent withdrawal receipts, reclaims proven dead history locks and
enforces trusted Agent mode before execution; Host-owned repo
diagnostics/prewarm and durable Workflow finalization with physical task
draining, protected project references and precise cleanup retry land.
Bounded real-model validation records Script model-facing reliability as
recommend-iterate; no efficiency or general intelligence improvement is
claimed. The published-alpha.12 in-place upgrade gates in CI and the
Release workflow now pin the last npm-published version (`0.7.97-beta.1`,
published 2026-11-02 under the `beta` dist-tag); bump them only after the
maintainer publishes beta.2 to npm. The tag-triggered Release workflow
runs the reusable CI workflow alongside the build matrix; ordinary branch
pushes do not trigger it, while CI can also be dispatched manually. The
eventual `-beta` tag suffix marks the release as a GitHub pre-release
automatically. npm registry publication remains a separate maintainer
step. Issue 371's remaining historical first-read latency, the fix list's
still-open findings, Script model-facing reliability acceptance and
cross-platform manual verification remain explicit. Existing dated
release records below describe their own artifacts.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do not
  run CI. A `v*` tag starts Release, including the reusable full CI workflow.
- Full CI and all five native build jobs run concurrently. The GitHub Release
  requires successful CI, all platform archive checks, and the universal npm
  package checks. Manual dispatch builds candidates but never publishes a Release.
- Each build validates its actual archive before the longer Electron checks.
  Bundle and archive steps have five-minute process limits; the archive test
  has a three-minute test budget, aborts pending waits and retains failure
  evidence. Failed archive evidence is uploaded for seven days. No failed test
  is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an unchanged
  candidate. A source or workflow fix requires a new commit/run. Verify the
  final tag SHA and every required job; an earlier green branch run is not
  evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`.

## v0.7.97-beta.1 release preparation

Release state: `v0.7.97-beta.1` is a candidate awaiting multi-platform CI.
npm publication has not occurred. The candidate is the first beta of the
v0.7.97 line, completing the Space-facing Host execution and Session seams:
Main-owned capability-gated default Skills with consumption-time execution
bindings over committed expert/connector state and fresh credential/tool
leases, Host-owned revision-checked Quick Ask Session promotion with durable
request-ID reconciliation, plain/explicit redirect Run-boundary persistence
through cold recovery with strict missing-method rejection, and steer-side
Main-binding resolution retaining the active Run's principal and leases.
Core configuration updates publish atomically under the shared lock with old
bytes retained on failed writes, damaged provider collections rejected before
mutation, secret-free errors and bounded Windows reader-denied replacement;
the complete daemon schema ships as packaged npm data within the existing CLI
size budget; owner-local temporary Run outcomes stay awaitable after Host
Session cleanup; the alpha.12 follow-up Windows short-name protected-path,
DACL and bootstrap-diagnostic hardening lands; and bare-resume `Finding
sessions` discovery feedback adds no startup work (Issue 371 stays open for
the un-attributed historical first-read latency). The published-alpha.11
in-place upgrade gates in CI and the Release workflow now pin the last
npm-published version (`0.7.97-alpha.12`, published 2026-11-02 under the
`alpha` dist-tag); bump them only after the maintainer publishes beta.1 to
npm. The tag-triggered Release workflow runs the reusable CI workflow
alongside the build matrix; ordinary branch pushes do not trigger it, while
CI can also be dispatched manually. The eventual `-beta` tag suffix marks
the release as a GitHub pre-release automatically. npm registry publication
remains a separate maintainer step. Issue 371's remaining historical
first-read latency, the fix list's still-open findings and Script
model-efficiency acceptance remain explicit. Existing dated release records
below describe their own artifacts.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do not
  run CI. A `v*` tag starts Release, including the reusable full CI workflow.
- Full CI and all five native build jobs run concurrently. The GitHub Release
  requires successful CI, all platform archive checks, and the universal npm
  package checks. Manual dispatch builds candidates but never publishes a Release.
- Each build validates its actual archive before the longer Electron checks.
  Bundle and archive steps have five-minute process limits; the archive test
  has a three-minute test budget, aborts pending waits and retains failure
  evidence. Failed archive evidence is uploaded for seven days. No failed test
  is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an unchanged
  candidate. A source or workflow fix requires a new commit/run. Verify the
  final tag SHA and every required job; an earlier green branch run is not
  evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`.

## v0.7.97-alpha.12 release preparation

Release state: `v0.7.97-alpha.12` is a candidate awaiting multi-platform CI.
The initial tag still identifies `220df4e9d`; run `41314703124` failed and
created no GitHub Release. npm publication has not occurred. The candidate
is the twelfth alpha of the v0.7.97 line, converging public
product execution on the independent shared Host (embedded/default Runtime
construction, inline owner switching and function-based in-process
external-agent Hosts are retired behind an explicit daemon launcher, with
one-way abandoned-owner policy migration), landing FEATURE_302
provider/OAuth credential parity (native Responses transport, ordered
history, native cloud protocols with scoped authentication, Mistral Pi,
native media classification, shared file credentials bound to actual
provider connections, hidden API-key setup through CLI and REPL with Host
scope fences), adding Claude 5.5 history fragments with per-message effort
controls, moving manual data out of the CLI JavaScript budget, and shipping
the 2026-11-01 full-chain audit's Windows recovery, credential and
permission hardening (Issue 376 in [KNOWN_ISSUES.md](KNOWN_ISSUES.md), including
the remaining audit findings). The tag-triggered
Release workflow runs the reusable CI workflow alongside the build matrix;
branch pushes do not trigger it, while CI can also be dispatched manually.
The eventual `-alpha` tag suffix marks the release as a GitHub pre-release
automatically. npm registry publication remains a separate maintainer step.
The published-alpha.11 in-place upgrade gates in CI and the Release
workflow intentionally pin the last npm-published version
(`0.7.97-alpha.11`) while alpha.12 is unpublished; bump them only after the
maintainer publishes alpha.12 to npm. This cycle also runs the new Windows
streaming-history PTY gate and the Windows source-regression discovery
gate for the first time on a tag. Issue 371's historical first-read
latency, the fix list's still-open findings (F-13 through F-46 except the
verified fixes) and Script model-efficiency acceptance remain explicit.
Existing dated release records below describe their own artifacts.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do
  not run CI. A `v*` tag starts Release, including the reusable full CI
  workflow.
- Full CI and all five native build jobs run concurrently. The GitHub
  Release requires successful CI, all platform archive checks, and the
  universal npm package checks. Manual dispatch builds candidates but never
  publishes a Release.
- Node 20 system tests run on a separate runner, retaining serial execution
  within the complete system suite. Node 20/22 fast tests, Node 20
  unit/contract tests, Windows Electron and shell contracts, and native
  platform checks remain.
- Each build validates its actual archive before the longer Electron
  checks. Bundle and archive steps have five-minute process limits; the
  archive test has a three-minute test budget, aborts pending waits and
  retains failure evidence. Failed archive evidence is uploaded for seven
  days. No failed test is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an
  unchanged candidate. A source or workflow fix requires a new commit/run.
  Verify the final tag SHA and every required job; an earlier green branch
  run is not evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`.
Local Windows verification on the tagged candidate: typecheck, the
self-knowledge/manual-budget suites and the fast suite passed on
2026-11-01; this does not substitute for the final tag's five-platform
Actions results or manual acceptance.

The first alpha.12 tag run (`41314703124`, candidate `220df4e9d`) failed the
two darwin trusted-text jobs and the darwin-arm64 build. This cycle's audit
hardening rejects agent homes and repair targets reachable through
symbolic-link ancestors, and macOS runner temporary roots live under the
`/var` symlink (`/private/var`), so every trusted-text integration test and
two bundled storage-repair tests failed on darwin only. Real macOS user
homes under `/Users` are unaffected; the failures came from test fixtures
built directly on `os.tmpdir()` — the default vitest config home, the
trusted-text integration roots, the POSIX sandbox policy fixtures and the
bundled storage-repair tests. Those fixtures now canonicalize their base
with `realpath`, matching the production constraint; Linux and Windows
runners are unaffected. Final acceptance still requires all five platform
gates on the re-tagged commit.

The follow-up fixes preserve lexical and physical protected-path checks,
canonicalize missing SSH-key ancestors and short-name native cache anchors
without accepting reparse anchors, and replace credential staging DACLs
without transient broad grants. Undo's canonical identity/CAS and native
short-name rejection remain intact; its fake canonical fixtures use real
canonical roots. The native background concurrency gate retains its original
assertions and deadlines, with bounded CI-only bootstrap-log diagnostics.
Candidate validation must use manual dispatch on the exact commit before
the release owner moves a tag. Neither tag movement nor publication is part
of the repair task; final results are recorded in the
[Issue 376 regression guide](test-guides/ISSUE_376_v0.7.97_REGRESSION_GUIDE.md).

## v0.7.97-alpha.11 release preparation

Release state: `v0.7.97-alpha.11` is the GitHub pre-release for the exact
tagged commit — the eleventh alpha of the v0.7.97 line, shipping the explicit
Agent/Coding/Script work modes, the Ark/MiMo/MiniMax catalog refresh,
question-outcome preservation with Host-owned deadlines, single-command Skill
`Bash(pattern)` rules, MCP tool originals through `part: 'original'`,
structured task reports in Product views, consistent streaming token
estimates, and the Windows stale-process recovery / history cursor / sandbox
startup capability fixes. The tag-triggered Release workflow runs the
reusable CI workflow alongside the build matrix; branch pushes do not trigger
it, while CI can also be dispatched manually. The eventual `-alpha` tag
suffix marks the release as a GitHub pre-release automatically. npm registry
publication remains a separate maintainer step. Issue 371's remaining
historical first-read latency and Script efficiency/model adoption limits
remain explicit. Existing dated release records below describe their own
artifacts.

### Release execution contract

- Push the version tag only after the release candidate, documentation and
  feature-design submodule commits are prepared. Ordinary branch pushes do not
  run CI. A `v*` tag starts Release, including the reusable full CI workflow.
- Full CI and all five native build jobs run concurrently. The GitHub Release
  requires successful CI, all platform archive checks, and the universal npm
  package checks. Manual dispatch builds candidates but never publishes a Release.
- Node 20 system tests run on a separate runner, retaining serial execution
  within the complete system suite. Node 20/22 fast tests, Node 20 unit/contract
  tests, Windows Electron and shell contracts, and native platform checks remain.
- Each build validates its actual archive before the longer Electron checks.
  Bundle and archive steps have five-minute process limits; the archive test
  has a three-minute test budget, aborts pending waits and retains failure
  evidence. Failed archive evidence is uploaded for seven days. No failed test
  is converted into success or automatically retried.
- Re-run failed jobs when diagnosing infrastructure failures on an unchanged
  candidate. A source or workflow fix requires a new commit/run. Verify the
  final tag SHA and every required job; an earlier green branch run is not
  evidence for a different tagged commit.
- Release assets comprise five platform archives and their checksums, one
  universal npm tarball and its checksum, plus aggregated `SHA256SUMS`.
  The maintainer publishes the audited tarball with `node scripts/release.mjs`;
  this workflow never performs `npm publish`.

The workflow contracts are covered by `tests/release-workflow.test.ts`. Local
Windows archive verification passed on 2026-10-29; this does not substitute for
the final tag's five-platform Actions results or manual acceptance.

The first parallel alpha.11 run (`40883484202`, candidate `2321291c`) exposed
Windows startup failures within about three minutes. Increasing the Job probe
budget from five to 15 seconds did not fix them (run `40886493253`). An isolated
runner comparison (`40890628978`) traced the stall to the archive fixture dropping
`PSModulePath`: PowerShell's `Add-Type` exceeded 15 seconds without it and
completed in 262 ms when only that OS variable was restored. The fixture now
preserves it while still excluding provider credentials, proxies and ambient
KodaX overrides. The probe retains its original five-second budget, and a
supervised Host whose OS containment cannot be verified is rejected before
publication. Process identities and the same-version upgrade fence are unchanged.
Final acceptance still requires all five platform gates on the tagged commit.

The bundled Host-recovery fixture waits for `status: 'ready'` before connecting
to either the initial or replacement Host. A `starting` descriptor is published
before its socket exists; run `40891653126` exposed that race on Linux ARM64.
A local 750 ms delay between descriptor publication and socket creation reproduced
the original `ENOENT`; both print and scoped recovery passed with the corrected
wait under the same injected delay. The replacement must still have a new runtime ID.

## Distribution layout

Each archive (`tar.gz` for Linux/macOS, `zip` for Windows) contains the
following side-by-side files. Extract it into a dedicated directory:

```
./
├── kodax                          # Bun-compiled executable (~60 MB)
├── builtin/                       # Built-in skills
│   ├── code-review/SKILL.md
│   ├── tdd/SKILL.md
│   └── ...
├── provider-capabilities.json     # Provider metadata
├── semantic-worker.js             # Repo-intelligence Worker
├── constructed-handler-worker.js  # Constructed-tool Worker
└── vendor/kodax-native/<platform-arch>/
    ├── manifest.json               # Protocol and SHA-256 manifest
    ├── LICENSE-APACHE.txt          # Native component license
    ├── kodax[-windows]-text-transaction.node  # Trusted text binding
    ├── kodax-repo-intel[.exe]      # RepoIntel engine (used with KODAX_REPO_INTELLIGENCE_ENGINE=v2)
    ├── LICENSE-APACHE-repo-intel.txt
    └── THIRD-PARTY-NOTICES-repo-intel.txt
```

The RepoIntel engine ships only in these archives, never in the npm package;
the npm tarball audit rejects it. npm users who turn the engine on point
`KODAX_REPO_INTELLIGENCE_ENGINE_PATH` at the program from an archive.

Windows archives additionally contain `kodax-windows-sandbox.exe` in the same
native directory and the pinned ASRT runner at
`vendor/srt-win/<arch>/srt-win.exe`. The native directory also carries
`NOTICE-windows-sandbox.txt`, including the Codex-informed attribution.

Run `./kodax` (or `kodax.exe`) from any working directory. The binary locates
all sidecars relative to `process.execPath`, so the extracted files must be
moved or archived as one unit.

## Supported targets

| Target          | OS / Arch                       | CI runner          |
| --------------- | ------------------------------- | ------------------ |
| `win-x64`       | Windows 10 1809+ / x64          | `windows-latest`   |
| `linux-x64`     | Linux glibc 2.17+ / x64         | `ubuntu-24.04`     |
| `linux-arm64`   | Linux glibc 2.17+ / aarch64     | `ubuntu-24.04-arm` |
| `darwin-x64`    | macOS 11+ / Intel               | `macos-15-intel`   |
| `darwin-arm64`  | macOS 11+ / Apple Silicon       | `macos-15`         |

The standalone binary's native text authority loads on glibc 2.17 and newer, so
RHEL/CentOS 7-family hosts such as Anolis 7 are supported (Issue 403). The npm
package still needs a Node build for the host; official Node 20 requires glibc
2.28. On kernels before 5.8 the authority reads mount identity from procfs
fdinfo instead of `statx` (Issue 404). Win7 and pre-glibc-2.17 distros (CentOS 6)
are **not supported**.
LoongArch64 / MIPS are **not supported** (Bun has no toolchain for them).

## Local builds (manual testing)

### Prerequisites

- Node.js 22.4+ (for build orchestration)
- Bun on PATH:
  ```
  Windows : scoop install bun       # or: npm i -g bun
  macOS   : brew install bun        # or: npm i -g bun
  Linux   : curl -fsSL https://bun.sh/install | bash
  ```
- `npm ci` at repo root

### Commands

```bash
# Current platform/architecture only
npm run build:native
npm run build:repo-intel   # optional: the RepoIntel engine (needs cargo)
npm run build:binary

# Explicit target on its matching native host
npm run build:native
node scripts/build-binary.mjs --target=linux-arm64

# Reuse existing dist/ (skip TypeScript rebuild)
node scripts/build-binary.mjs --skip-tsc

# Clean prior outputs first
node scripts/build-binary.mjs --clean
```

Output lives under `dist/binary/<target>/`. Native bindings built by the local
commands above are executed on a matching OS/architecture. Official Linux
artifacts are instead compiled by
`scripts/build-linux-native.mjs` in digest-pinned `manylinux2014` builders and
must pass the ELF glibc 2.17 ABI gate; the RepoIntel engine builds the same way
(`node scripts/build-linux-native.mjs repo-intel`). The release workflow's five native
runners aggregate the npm package afterward. The build runs the local artifact
with an isolated `KODAX_HOME` and requires `a2a list` to emit exactly one A2A
v2 JSON document. When the RepoIntel engine is packaged, the build also runs
`doctor --json` with the engine switched on and requires it to report its
version and background indexing. A supplementary manual version smoke is:

```bash
dist/binary/linux-x64/kodax --version
```

## v0.7.90 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.90`. This release is
prepared for the `v0.7.90` tag and GitHub Release; npm publication remains a
separate manual operator step. It includes every commit after `v0.7.89`:

- workspace-session RPC timeouts fail pending requests and retire the shared
  ASRT session through orderly close; cleanup uses the 130-second reset-grace
  budget instead of the generic RPC deadline;
- daemon diagnostics retain Error names/messages, AggregateError members, and
  cyclic cause chains rather than collapsing details to `{}`;
- chained-compaction clone provenance uses the direct physical predecessor,
  keeps a retained predecessor addressable during one-hop archive slimming,
  and attaches archive markers to the retained topology;
- run-scoped tool materialization normalizes open lease/embedder schemas to the
  provider object-schema contract and filters invalid `required` entries;
- all product, architecture, SDK, public guide, release, feature-tracker, and
  `kodax_manual` documentation is synchronized for this stabilization release.

The release intentionally contains Runtime/sandbox, Agent lineage, Coding
runtime, and REPL persistence system-code fixes. It does not weaken fail-closed
cleanup, permission, or sandbox fallback contracts.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public docs, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.90;
2. focused tests cover orderly workspace-session timeout retirement and
   diagnostics, direct clone provenance and archive topology, run-scoped schema
   normalization, and the existing v0.7.89 feature contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass;
4. the packed `kodax-ai-kodax-0.7.90.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.90`.

## v0.7.97-alpha.10 release preparation

Release state: `v0.7.97-alpha.10` is the GitHub pre-release for the exact
tagged commit — the tenth alpha of the v0.7.97 line, shipping the
Host-restart Run/task-tree resume, the durable context-capacity recovery
boundaries, Kimi K3.1 provider routes, and the answer-aware AskUser
policies. The tag-triggered Release workflow runs the reusable CI
workflow before the build matrix; branch pushes do not trigger it, while
CI can also be dispatched manually. The eventual `-alpha` tag suffix
marks the release as a GitHub pre-release automatically. npm registry
publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.9 it includes:

- Checkpoint resume after Host restart: original history, tool receipts,
  pending input intent and iteration budgets are preserved across
  independent child and Host recovery; scoped authority rebinds freshly,
  suspended worktrees stay protected, and bounded verbatim constraint
  memory retains oversized requests (Issue 322 follow-up).
- Durable context-capacity recovery: retrievable older assistant history,
  cumulative request-only user-text paging (including mixed image
  messages), budgeted runtime provenance, small-window safety accounting,
  emergency schema discovery through the existing tool bridge, at most four
  measured-reduction retries, and a `recovering` wait that continues the
  same execution when model settings change or corrective input arrives.
- Kimi K3.1 provider routes with all seven effort levels mapped exactly
  like the official Kimi client.
- Answer-aware AskUser policies: indefinite default wait (timeout 0) with
  explicit skip, `unanswered` results carrying their reason instead of Run
  cancellation, no automatic default submission; permission prompts keep
  their five-minute default and both timers accept 0 to disable.
- One-shot CLI questions return normal `unanswered/non_interactive` results,
  preserving the reason no answer was supplied without interrupting the Run.
  MCP protocol cancellation and permission rejection remain independent.
- SDK question bridges preserve initial UI failures for MCP protocol `cancel`,
  retain checkpoints on unanswered recovery prompts, and keep durable Session
  Stop frontiers isolated from later Runs across Host restart.
- New Host initialization phases reach SDK/CLI startup callbacks through
  bounded observation of the existing bootstrap log; no extra health probes,
  RPCs, timers or waits are introduced, and readiness authority is unchanged.
- Eval evidence preservation: orphan worktree cleanup keeps eval dump
  directories and unrelated `kodax-eval-*` directories, requiring a
  worktree gitfile and Git-owned removal.
- Client exit recovery convergence: startup readiness is separated from
  historical client cleanup acknowledgements; exact Host/process/Job
  shutdown evidence is reverified, referenced outcomes are retained with
  late cleanup results preserved, and old exit requests cannot fence or
  stop replacement Hosts.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.10`. The feature-design submodule, public guides,
architecture documents, and `kodax_manual` track this release.

## v0.7.97-alpha.9 release preparation

Release state: `v0.7.97-alpha.9` is the GitHub pre-release for the exact
tagged commit — the ninth alpha of the v0.7.97 line, shipping the
canonical-metadata Session admission fix. The tag-triggered Release
workflow runs the full reusable CI workflow before the build matrix; branch
pushes do not trigger CI, so the tag is the first and only remote validation
gate. The `-alpha` suffix marks the release as a GitHub pre-release
automatically. npm registry publication remains a separate manual maintainer
action.

On top of v0.7.97-alpha.8 it includes:

- Canonical-metadata Session admission: shared Host Run inspection checks
  admission through canonical identity metadata instead of loading complete
  historical transcripts. A readable metadata header with an unreadable body
  (for example a Windows ERROR_CRC surfacing as EIO on damaged storage) no
  longer blocks unrelated Run listing, daemon inspection, or idle-exit
  inspection. Unreadable metadata still fails closed, active/unknown Runs
  and Actor turns still block exit, and explicitly opening the affected
  Session still reports its read error. The fix isolates the software
  failure; it does not repair damaged storage or the affected Session.
- Fenced admission reuse: Session admission during shared Host inspection
  reuses controller state only for initialized Actor controllers that still
  hold their owner fence (matching Actor preflight), avoiding races with
  live persistence and trailing saves after Run completion while preserving
  `protected` exit receipts for other clients' work; unclaimed or released
  Sessions retain strict canonical metadata checks
  (`docs/test-guides/ISSUE_222_v0.7.97-alpha.9_REGRESSION_GUIDE.md`).

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.9`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.8 release preparation

Release state: `v0.7.97-alpha.8` is the GitHub pre-release for the exact
tagged commit — the eighth alpha of the v0.7.97 line, shipping the
single-package Artifact distribution revision. The tag-triggered Release
workflow runs the full reusable CI workflow before the build matrix; branch
pushes do not trigger CI, so the tag is the first and only remote validation
gate. The `-alpha` suffix marks the release as a GitHub pre-release
automatically. npm registry publication remains a separate manual maintainer
action.

On top of v0.7.97-alpha.7 it includes:

- Artifact SDK inside the single main package: `@kodax-ai/kodax` exposes
  `/artifacts`, `/artifacts/client`, `/artifacts/runtime` and
  `/artifacts/kodax`; `packages/artifacts` turns private with no separate
  npm publication, and `release.mjs` rejects `--artifacts`.
- Distribution integrity: the bundle build stages the existing
  module/worker/resource layout under `dist/artifacts/`; the tarball audit
  validates every export/entry/dependency; the Release workflow runs the
  installed-package Artifact gate (`tests/packed-artifacts.test.mjs`) on the
  packed candidate.
- Declared Node floor advances from 20.0 to 20.16 (the existing Artifact
  runtime floor); the CI matrix comment records that the core source
  workspaces retain 20.0 while the root/Artifact floor is 20.16.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.8`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.7 release preparation

Release state: `v0.7.97-alpha.7` is the GitHub pre-release for the exact
tagged commit — the seventh alpha of the v0.7.97 line, shipping the Space
#222 shared-Session Host ownership resolution and the structured retryable
daemon startup/connection timeouts. The tag-triggered Release workflow runs
the full reusable CI workflow before the build matrix; branch pushes do not
trigger CI, so the tag is the first and only remote validation gate. The
`-alpha` suffix marks the release as a GitHub pre-release automatically.
npm registry publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.6 it includes:

- Shared-Session Host ownership resolution: the launcher resolves the daemon
  that owns the canonical Session directory across daemon profiles before
  startup, waits for a starting owner's verified descriptor within the
  original startup deadline and cancellation signal, and rechecks ownership
  if a peer wins during bootstrap (`session_storage_owned` is retryable).
- Safe Host reuse and guarded policy refresh: compatible Hosts are reused
  without restarting work; only a same-build orphan-exit policy refresh is
  permitted, retaining active-work preflight, exact owner identity, and
  process-exit verification.
- Structured diagnostics and retryable timeouts: owner/profile and
  upgrade-blocker diagnostics publish; daemon startup failures expose
  retryable `daemon_startup_failed` (`timeout`/`unhealthy`) and daemon
  connection timeouts surface as `ETIMEDOUT`, so clients can retry without
  losing state.
- Bundle gate growth: `test:bundle` now includes bundled real-process
  shared-Host idle exit (`tests/bundled-shared-host-recovery.test.mjs`) and
  profile recovery (`tests/bundled-shared-profile-recovery.test.mjs`, now in
  the serial startup group with its original deadlines).
- Bounded Windows startup cleanup: the automatic historical child sweep keeps
  unverifiable incomplete Run trees `unknown` instead of launching a
  PowerShell termination helper per old record — a helper storm that
  invalidated the shared process snapshot and made startup cost grow with
  history (24-record fixture: 11,069ms/48 helpers before, 10ms/none after);
  exact-handle Run recovery and verified live-descendant cleanup are
  preserved (`9fd4f426`).
- Bounded Windows SDK attachment work: fresh PID identity checks read targeted
  exact FILETIME identities instead of full process-table scans, the original
  startup deadline passes through readiness and attachment, discovery past
  its boundary no longer opens leases, and a concurrent CLI start recognizes
  a starting daemon as the existing owner (`already_running`).
- Idle interactive Host lifetime: interactive Hosts retire after the accepted
  30-second idle window while explicit daemon `start` and A2A-serving owners
  are retained in place; idle exit is fenced on pending maintenance and
  tracked background work without breaking explicit shutdown contracts.
- Session/history repairs: restored Sessions keep the preceding turn visible
  across the display-window limit, and saved history with a pending final
  tool result reads without false history-change conflicts.
- Queued Run drainage: a Run admitted while its predecessor drains now starts
  exactly once instead of stranding after an empty-queue drain.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.7`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.6 release preparation

Release state: `v0.7.97-alpha.6` is the GitHub pre-release for the exact
tagged commit — the sixth alpha of the v0.7.97 line, shipping the Host
startup streamlining and Session recency ordering, REPL draft admission
(Issue 368), preserved user image attachments in restored views, and the
concurrent-launch Host-refresh recovery (Issue 369). The tag-triggered
Release workflow runs the full reusable CI workflow before the build matrix;
branch pushes do not trigger CI, so the tag is the first and only remote
validation gate. The `-alpha` suffix marks the release as a GitHub
pre-release automatically. npm registry publication remains a separate
manual maintainer action.

On top of v0.7.97-alpha.5 it includes:

- Streamlined shared-Host startup: historical child recovery runs once under
  the Host and storage owner fences with exact local-child cleanup retained,
  Windows identity queries batch, and preflight projects canonical Actor
  metadata for admitted active Sessions without loading transcripts or
  weakening owner and writer checks.
- Session recency ordering: `kodax -r`, Host, and SDK Session lists order by
  genuine recent message activity and expose an optional `lastMessageAt`;
  creation-time filters, compaction/fork provenance, and cursor boundaries
  are preserved.
- REPL draft admission (Issue 368): new Sessions stay Host-local drafts until
  the first accepted user input is saved; initial inputs and settings persist
  before Runs dispatch, restarts preserve settings, and failed promotion
  retries reuse the canonical input. The CLI requires `sessionDrafts:1`.
- Preserved user image attachments: restored views resolve attachments by the
  original inputId, retaining item identity, order, and text.
- Concurrent-launch Host-refresh recovery (Issue 369): initialization and the
  read-only pre-upgrade inspection retry after releasing temporary clients;
  randomized backoff accounts for the previous inspection duration under the
  original startup deadline; shutdown and business requests are never
  replayed, and corrupt data, invalid frames, passive connects, and unverified
  live owners keep their boundaries.
- `relationship_scan.depth` is declared as an integer range from 1 to 3 for
  cross-protocol tool schema compatibility.
- Artifact bundle acceptance requires prepared Chromium: PPT render/hash and
  AMA image assertions always run, and a missing or unusable runtime fails
  the gate instead of being skipped (`tests/bundled-artifacts.test.mjs`,
  `docs/test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md`).

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.6`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.5 release preparation

Release state: `v0.7.97-alpha.5` is the GitHub pre-release for the exact
tagged commit — the fifth alpha of the v0.7.97 line, shipping FEATURE_301's
unified Artifact SDK and format backends plus the bounded busy daemon
preflight (Issue 367). The tag-triggered Release workflow runs the full
reusable CI workflow before the build matrix; branch pushes do not trigger
CI, so the tag is the first and only remote validation gate. The `-alpha`
suffix marks the release as a GitHub pre-release automatically. npm
registry publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.4 it includes:

- Unified Artifact SDK and format backends (FEATURE_301 follow-through):
  the accepted single `ArtifactExecutionPort` seam grows to nine public
  operations — explicit `prepare`, `readEvidence`, and capability
  diagnostics — with native PDF, exact PNG/JPEG/WebP/SVG, candidate DOCX
  pagination, and local HTML loaded-view capture with SVG SMIL samples.
  One execution port serves independent Node and existing shared CLI/Space
  Host clients; rendering works headlessly and core startup stays free of
  renderer loading/probes (support and limits:
  `docs/ARTIFACT_SDK.md`; boundaries:
  `docs/test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md`).
- Bounded busy daemon preflight (Issue 367): preflight reads stop scanning
  and report the actual method/count through the existing shutdown fence
  when a mutation begins mid-read; busy work is never treated as safe to
  stop, keeping interactive startup recovery responsive.
- Workspace lockstep: `@kodax-ai/artifacts` now versions in lockstep with
  the release train, satisfying the release guard that every workspace
  entry in `package-lock.json` matches the release version.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.5`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.4 release preparation

Release state: `v0.7.97-alpha.4` is the GitHub pre-release for the exact
tagged commit — the fourth alpha of the v0.7.97 line, shipping FEATURE_301
(managed Artifact SDK and PPT review loop) and the Sidecar Verifier
retirement. The tag-triggered Release workflow runs the full reusable CI
workflow before the build matrix; branch pushes do not trigger CI, so the
tag is the first and only remote validation gate. The `-alpha` suffix
marks the release as a GitHub pre-release automatically. npm registry
publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.3 it includes:

- `@kodax-ai/artifacts`: a fifth, independent optional workspace package
  for PPTX authoring, bounded editing, and current-file visual evidence
  through lightweight rendering (optional LibreOffice/PDF conversion); its optional KodaX bridge uses
  managed permissions, sandbox, and cancellation (FEATURE_301; design:
  `docs/features/v0.7.97.md#feature_301-managed-artifact-sdk-and-ppt-review-loop`).
- Managed PPT review loop: native Office and autonomous non-Office PPT
  validation with rendered-page evidence and bounded edit cycles.
- Evidence-based result review: the Sidecar Verifier retires; the main
  agent verifies requested requirements with actual tool and rendered
  evidence before delivery, guided by the built-in `visual-review` skill
  (static, paginated, interactive, and temporal surfaces), with read-only
  child reviewers allowed inside the same Run and unverified scope
  reported honestly. Retired with it: verifier execution, config, live
  callbacks, `/verifier-log`, and `KODAX_VERIFIER_*` diagnostics;
  persisted history readers remain.
- Packaging fixes: bundled skill discovery resolves the packaged `builtin`
  layout, provider capability profiles reach managed task admission, and
  the release audit walks the runtime tarball
  (`scripts/audit-runtime-tarball.mjs`).
- Unified client startup progress: `/client` connections accept an
  `onStartupProgress` observer over the pure-data `ClientStartupProgress`
  contract (checking / starting / upgrading / connecting / ready, plus
  waiting reasons). Observation is local and never changes startup; the
  CLI drives its loading animation from the same notifications and the
  REPL clears the loading display via optional `onBeforeRender`
  (contract: `docs/CLIENT_CONTRACT.md`).

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.4`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.3 release preparation

Release state: `v0.7.97-alpha.3` is the GitHub pre-release for the exact
tagged commit — the third alpha of the v0.7.97 line, letting trusted Main
bound Product Workflows. The tag-triggered Release workflow runs the full
reusable CI workflow before the build matrix; branch pushes do not trigger
CI, so the tag is the first and only remote validation gate. The `-alpha`
suffix marks the release as a GitHub pre-release automatically. npm
registry publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.2 it includes:

- Trusted-Main Workflow ceilings: `authorizeExecution` may return a
  `workflowHostPolicy` (`maxAgents`, `tokenBudget`) without registering
  credential or hostTools leases; the Host capability moves to
  `productExecutionAuthorization:2` and older Hosts reject it like a
  missing capability (design: `docs/SPACE_SDK_SEAMS.md`).
- Policy binding: policy-only authorizations bind to `/client` inputs,
  queued consumes, and Skill/command/review derived Runs, never to
  independent Actor admissions; steer cannot replace an active Run's
  policy and different policies never merge into one Run. The client
  adapter strips forged `workflowHostPolicy` fields from Product payloads.
- Race-safe `maxAgents`: Workflow spawn slots are reserved synchronously
  across pending backend admissions, so concurrent requests cannot exceed
  the lifetime cap.
- Usage-truthful `tokenBudget`: finalized managed results carry aggregate
  input/output usage; `outputTokens` publishes only when every executed
  round (including verification repair) reported its output usage, with
  the conservative `totalTokens` fallback for legacy backends.
- Host-owned Workflow configuration: Product Runs capture the existing
  `workflow.maxConcurrency` at start and use the Host-owned workflow-runs
  directory; no new tunable concurrency field.
- Release-validation fixes shipped with the tag: scoped Memory review
  drains no longer reclaim an unavailable preferred job and steal startup
  recovery from the next Run (Issue 362); clipboard helper pipe failures
  fall back instead of crashing (Issue 363); MCP stdio sends observe
  asynchronous write failures (Issue 364); Workflow child budgets retain
  every reported Provider attempt before a thrown one (Issue 365); Host
  interrupt-fence and statistics fixtures wait for actual Provider entry
  (Issue 366). Regression guides: `docs/test-guides/ISSUE_362_0.7.97_REGRESSION_GUIDE.md`,
  `docs/test-guides/ISSUE_363_0.7.97_REGRESSION_GUIDE.md`.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.3`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.2 release preparation

Release state: `v0.7.97-alpha.2` is the GitHub pre-release for the exact
tagged commit — the second alpha of the v0.7.97 line, completing the
FEATURE_298 product seams embedders need to run the client inside a
trusted shell (Space). The tag-triggered Release workflow runs the full
reusable CI workflow before the build matrix; branch pushes do not trigger
CI, so the tag is the first and only remote validation gate. The `-alpha`
suffix marks the release as a GitHub pre-release automatically. npm
registry publication remains a separate manual maintainer action.

On top of v0.7.97-alpha.1 it includes:

- Trusted Main execution authorization: `connectKodaXClient` /
  `ensureKodaXClient` accept an `authorizeExecution` callback executed
  only in the trusted product Main process, gated by the Host capability
  `productExecutionAuthorization:1`. Authorizations register scoped
  credential and hostTools leases and attach non-secret bindings per
  operation kind — queued consumes bind at consumption, steers keep the
  target Run's authorization, redirects carry their own, and
  authorizations never merge (design: `docs/SPACE_SDK_SEAMS.md`).
- Provider request attribution: every Provider wire request carries its
  execution context so product backends can attribute calls.
- Client lifecycle exit receipts: `lifecycle.requestExit` settles client
  work and records durable receipts that `readKodaXClientExits` verifies
  after reconnect; a bundled product-exit smoke pins the flow.
- Host-side observability: execution facts and per-session statistics for
  product dashboards.

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.2`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

## v0.7.97-alpha.1 release preparation

Release state: `v0.7.97-alpha.1` is the GitHub pre-release for the exact
tagged commit — the first alpha of the v0.7.97 line, carrying FEATURE_298's
unified product Host and client contract (T01-T56) plus the runtime
read/write gap closures (Issues 344-349). The tag-triggered Release
workflow runs the full reusable CI workflow before the build matrix; branch
pushes do not trigger CI, so the tag is the first and only remote validation
gate. The `-alpha` suffix marks the release as a GitHub pre-release
automatically. npm registry publication remains a separate manual maintainer
action.

On top of v0.7.96 stable it includes:

- The unified product Host and one client contract: the REPL pins to the
  independent Host, `KodaXProductClient` ships through `/client`, and
  execution funnels through one prepared action (FEATURE_298, T01-T56;
  design: `docs/features/v0.7.97.md`).
- Host-owned planes: queued inputs with batching and withdrawal,
  steer/redirect/stop deliveries, one permission authority, skills,
  workflows, memory, per-session MCP persistence, A2A serving, session
  derivation by fork or recovery seed, lineage management, and RPC
  invocations preparation.
- Client/runtime gap closures: canonical history restoration, bounded
  browse waiting, partial-page ordering, quoted-marker truncation, visible
  Host command failures, and Host-estimated token accounting (Issues
  344-349).

All root/workspace package versions and lockfile entries are
`0.7.97-alpha.1`. The feature-design submodule, public guides, architecture
documents, and `kodax_manual` track this release.

Validation cycle: two earlier tag attempts failed inside `Full CI` and were
withdrawn before publication (a fixture using the nonexistent restricted-realm
`setTimeout`; a guard comparing a `WorkflowProcessStatus` against the
nonexistent `'pausing'`). Branch validation via `workflow_dispatch` then
surfaced 22 deterministic Linux failures: the hook `/bin/sh`-dash pairing
(Issue 354) and the zombie-pid crash-recovery wedge (Issue 355) were fixed in
product code, the interactive fixtures were corrected for CI static-output
mode and learning-review classification (Issues 356-357, test-environment
causes), and the long-line layout budget moved to 90s on CI evidence
(Issue 358, profiling open). The first release-tag build then failed its
standalone provider smoke on every Unix target: FEATURE_298 moved execution
into the Host daemon, so the second probe attached to a daemon whose
environment held only the first probe's key — the smoke now seeds every
provider's key env per probe. Only after a fully green branch validation run
was the release tag cut.

Release gates:

1. Local, before tagging (no branch CI exists): strict source/test
   typechecks, tracker consistency, registry (`kodax_manual`) tests,
   client/host suites, and package builds pass.
2. Push the reachable feature-design submodule commit before the parent commit.
3. Push the release commit, then tag the exact commit `v0.7.97-alpha.1`; the
   tag must trigger the Release workflow whose `Full CI` job must pass
   before the build matrix runs.
4. The Release workflow must produce five platform archives, the universal
   npm tarball, and SHA256SUMS (13 assets), with every job green, and
   auto-create the GitHub pre-release.
5. Leave npm publication to the maintainer: set `npm_config_tag=alpha` (or
   accept that `latest` moves if published without a tag override), then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96 release preparation

Release state: `v0.7.96` is the stable GitHub release for the exact tagged
commit — the final release of the v0.7.96 line, carrying every contract
stabilized through the fourteen release candidates. The tag has no
prerelease suffix, so the Release workflow publishes a full (non-prerelease)
GitHub release. As with rc.14, branch pushes do not trigger CI: the full
reusable CI workflow runs inside the tag-triggered Release workflow before
the build matrix, so the tag is the first and only remote validation gate.
Local gates below are mandatory before tagging.

Relative to rc.14 it includes no code changes beyond the stable bookkeeping:
package versions, guides, architecture documents, `kodax_manual`, and the
feature-design submodule move to the stable version, and the release record
finalizes the line. Open items (Issues 342, 344) remain tracked in
`docs/KNOWN_ISSUES.md` and do not gate the stable release.

All root/workspace package versions and lockfile entries are `0.7.96`.

Release gates:

1. Local, before tagging (no branch CI exists): strict source/test
   typechecks, tracker consistency, registry (`kodax_manual`) tests, and
   package builds pass. The rc.14 tag already validated the full CI matrix
   and platform archives on this codebase; the stable commit changes only
   versions and documentation.
2. Push the reachable feature-design submodule commit before the parent commit.
3. Push the release commit, then tag the exact commit `v0.7.96`; the tag
   must trigger the Release workflow whose `Full CI` job must pass before
   the build matrix runs.
4. The Release workflow must produce five platform archives, the universal
   npm tarball, and SHA256SUMS (13 assets), with every job green, and
   auto-create the GitHub release WITHOUT the prerelease flag.
5. Leave npm publication to the maintainer. With the stable tag, publishing
   without `npm_config_tag` moves `latest` to `0.7.96`, which is the
   intended outcome for the stable release. PowerShell:
   `node scripts/release.mjs` after downloading and verifying the exact
   universal tarball.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.14 release preparation

Release state: `v0.7.96-rc.14` is the GitHub pre-release for the exact
tagged commit — the fourteenth release candidate of the v0.7.96 line,
bringing turn-matched interrupted-Run recovery, provable history pairing
and compaction tracing, provider authentication isolation, single-writer
transcript ownership, and Windows NUL-ACE startup recovery (Issue 341).
Starting with this candidate, branch pushes no longer trigger CI: the full
reusable CI workflow (`workflow_call`) runs inside the tag-triggered
Release workflow before the build matrix, so the tag is the first and only
remote validation gate. Local gates below are mandatory before tagging.

On top of rc.13 it includes:

- Interrupted-Run recovery hands the next managed or coding Run a labelled,
  bounded, transient record of journaled progress from earlier unfinished
  Runs, matched per turn and budgeted across Runs (Issues 340; regression
  guide: `docs/test-guides/ISSUE_INTERRUPTED_HISTORY_v0.7.96_REGRESSION_GUIDE.md`).
- Tool-history validation pairs calls with results across the whole
  assistant scope; conversation resolution traces compaction copies to a
  provable root and truncates unprovable boundaries as `partial`.
- Anthropic-compatible providers ignore an inherited `ANTHROPIC_AUTH_TOKEN`.
- The Ink host defers to the Runtime as the single transcript writer in
  Runtime mode.
- Windows interactive startup re-verifies the live NUL sandbox-account grant
  behind a current setup marker and recovers through the existing setup
  boundary (Issue 341; sandbox unit fixtures moved to a private native
  cache, Issue 343).
- CI moved from branch-push/pull-request triggers to `workflow_call` +
  manual dispatch; tag pushes run full CI before the release build matrix
  (`55868a89`).

All root/workspace package versions and lockfile entries are `0.7.96-rc.14`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Local, before tagging (no branch CI exists anymore): strict source/test
   typechecks, tracker consistency, registry (`kodax_manual`) tests,
   sandbox-runtime regressions (`src/sandbox-runtime.test.ts`), interrupted
   recovery and transcript suites
   (`packages/coding/src/task-engine/runner-driven.test.ts`,
   `packages/agent/src/primitives/runner.test.ts`, REPL/session suites),
   provider suites (`packages/llm/src`), and package builds pass.
2. Push the reachable feature-design submodule commit before the parent commit.
3. Push the release commit, then tag the exact commit `v0.7.96-rc.14`; the
   tag must trigger the Release workflow whose `Full CI` job must pass
   before the build matrix runs.
4. The Release workflow must produce five platform archives, the universal
   npm tarball, and SHA256SUMS (13 assets), with every job green, and
   auto-create the GitHub pre-release.
5. Leave npm publication to the maintainer: set `npm_config_tag=rc` in the
   shell environment, then run `node scripts/release.mjs` to download and
   verify the exact universal tarball before publishing. PowerShell:
   `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.13 release preparation

Release state: `v0.7.96-rc.13` is the GitHub pre-release for the exact
tagged commit — the thirteenth release candidate of the v0.7.96 line,
persisting Runtime-owned managed-run output at Runner commit boundaries so
interrupted runs keep their transcripts. The tag-triggered Release workflow
builds every platform archive and the universal npm tarball, publishes
checksums, and creates the GitHub pre-release. npm registry publication
remains a separate manual maintainer action.

On top of rc.12 it includes:

- Runtime-owned (`persistedByHost: false`) managed runs persist generated
  assistant messages and tool results at Runner commit boundaries, before
  tools or subsequent provider calls can hang. The current compacted
  transcript and queued-input identities survive an interrupted run; a
  failed save surfaces as a run failure and never acknowledges queued input
  as durable; host-owned persistence timing is unchanged and initial input
  replay is skipped rather than re-saving all history. Regression guide:
  `docs/test-guides/ISSUE_INTERRUPTED_HISTORY_v0.7.96_REGRESSION_GUIDE.md`.

All root/workspace package versions and lockfile entries are `0.7.96-rc.13`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, interrupted managed-run history regressions
   (`packages/coding/src/task-engine/runner-driven.test.ts`, Runner
   primitive/compaction suites), and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.13`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.12 release preparation

Release state: `v0.7.96-rc.12` is the GitHub pre-release for the exact
tagged commit — the twelfth release candidate of the v0.7.96 line, making
uncertain Shell cleanup nonblocking for conversations, exposing Runner
iteration progress, and settling exhausted Actor children with honest
structured results. The tag-triggered Release workflow builds every platform
archive and the universal npm tarball, publishes checksums, and creates the
GitHub pre-release. npm registry publication remains a separate manual
maintainer action.

On top of rc.11 it includes:

- Exhausted Shell cleanup retries return diagnostics and partial output to
  the model without cancelling the Run; unresolved process identities persist
  as deferred cleanup records, and successors, Session admission, Run
  completion, and Runtime close proceed. An exhausted terminal Run settles
  with `stop.state: 'unknown'` and `terminal.effectOutcome: 'unknown'`.
  Regression guide:
  `docs/test-guides/ISSUE_SHELL_CLEANUP_v0.7.96-rc.11_REGRESSION_GUIDE.md`.
- Root Runner iteration progress is exposed in Runtime live snapshots and
  structured Actor iteration progress in durable turn summaries/output;
  exhausted native Actor children settle as failed with
  `terminationReason: iteration_limit`, preserving partial output, artifacts,
  and structured results. Regression guide:
  `docs/test-guides/ISSUE_RUNNER_ITERATION_v0.7.96-rc.11_REGRESSION_GUIDE.md`.
- The test toolchain upgrades to Vitest 4.1.11 (`@vitest/coverage-v8`
  4.1.11, pinned vite 7.3.3/vite-node) and fflate ^0.8.3, which fixes a ZIP64
  directory scan that never terminated without the required `0x0001` extra
  field (covered by `skill-archive-security.test.ts`).
- The embedder guide documents the Electron `safeStorage` `Local State`
  credential storage lifecycle on Windows.

All root/workspace package versions and lockfile entries are `0.7.96-rc.12`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, nonblocking Shell cleanup regressions
   (`src/sdk-runtime.shell-cleanup.test.ts`,
   `src/sdk-runtime.shell-timeout.test.ts`,
   `src/sdk-runtime.shell-recovery.test.ts`, bash/child-executor cleanup
   suites), Runner iteration regressions
   (`src/sdk-runtime.test.ts`,
   `packages/coding/src/child-executor.test.ts`), skill archive security
   (`packages/agent/src/capabilities/skills/skill-archive-security.test.ts`),
   and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.12`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.11 release preparation

Release state: `v0.7.96-rc.11` is the GitHub pre-release for the exact
tagged commit — the eleventh release candidate of the v0.7.96 line,
preflighting the macOS system Git shim before SDK-owned background Git calls
so machines without usable command-line developer tools stop receiving
repeated Apple installation prompts (Issue 339). The tag-triggered Release
workflow builds every platform archive and the universal npm tarball,
publishes checksums, and creates the GitHub pre-release. npm registry
publication remains a separate manual maintainer action.

On top of rc.10 it includes:

- A shared macOS platform guard (`@kodax-ai/agent/runtime/macos-git`)
  recognizes the known developer-tools-missing condition only (exit code 2,
  `DEVELOPER_DIR`-aware), TTL-caches probes, shares one probe across
  concurrent callers, and recovers after installation with no permanent
  disable state.
- Repo-intelligence, worktree, changed-diff, managed-task checkpoint,
  agent-adapter, worktree-sweep, session-snapshot, REPL helpers, and
  synchronous memory paths apply the guard; ordinary Git on `PATH`,
  independent Git, and arbitrary Bash/PTY commands are unchanged.
- Worktree operations keep actionable errors; synchronous memory identity
  keeps its remote-based identity and local-path fallback rules. Regression
  guide: `docs/test-guides/ISSUE_339_v0.7.96-rc.10_REGRESSION_GUIDE.md`.
- FEATURE_300 (v0.7.99) is added as planned design-only work: consolidate
  ordinary Git execution behind a shared runner with this macOS preflight.

All root/workspace package versions and lockfile entries are `0.7.96-rc.11`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, macOS Git preflight regressions
   (`packages/agent/src/runtime/macos-git.test.ts`,
   `packages/coding/src/macos-git-callers.test.ts`,
   `packages/coding/src/repo-intelligence/git-unavailable.test.ts`,
   `packages/repl/src/interactive/git-unavailable.test.ts`), tracker
   consistency, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.11`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.10 release preparation

Release state: `v0.7.96-rc.10` is the GitHub pre-release for the exact
tagged commit — the tenth release candidate of the v0.7.96 line, making
Runtime shutdown own and drain the background work it starts (managed
terminal maintenance, memory setup/finalization IO, background review
drains) and scoping trusted text transaction cache protection to the
authorized canonical target. The tag-triggered Release workflow builds every
platform archive and the universal npm tarball, publishes checksums, and
creates the GitHub pre-release. npm registry publication remains a separate
manual maintainer action.

On top of rc.9 it includes:

- Runtime close drains owned managed terminal maintenance: the optional
  repo-intelligence/artifact maintenance factory is registered with its own
  Runtime before it can start; close refuses new optional maintenance and
  waits for existing owned work before releasing resources, while Run
  completion, successor admission, and Stop stay independent of maintenance.
- Runtime owns and settles memory work on shutdown: close refuses new work,
  cancels pending review requests, and awaits already-started work; managed
  execution finishes its durable memory finalization before publishing
  completion, and the classic finalizer owns learned-Skill outcome and
  binding-release IO (test guide:
  `docs/test-guides/FEATURE_289_v0.7.85_TEST_GUIDE.md`).
- Trusted text transactions scope cache protection to the authorized
  canonical target at snapshot and commit, so Edits/Auto/Full Access no
  longer reject ordinary project files when a workspace root contains
  protected native state; development artifact trust still checks every
  authorized write root (test guide:
  `docs/test-guides/FEATURE_295_v0.7.96_TEST_GUIDE.md`).

All root/workspace package versions and lockfile entries are `0.7.96-rc.10`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, Windows text transaction regressions
   (`src/windows-text-transaction.test.ts`), Windows daemon state/handoff
   regressions, managed maintenance shutdown regressions
   (`packages/agent/src/sdk-runtime.maintenance.test.ts`), memory shutdown
   regressions (`packages/agent/src/memory-control/`), and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.10`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.9 release preparation

Release state: `v0.7.96-rc.9` is the GitHub pre-release for the exact
tagged commit — the ninth release candidate of the v0.7.96 line, hardening
the Windows daemon lifecycle (startup-tree reclamation, EPERM-bounded state
replacement, identity-probe lifecycle diagnostics). The tag-triggered
Release workflow builds every platform archive and the universal npm
tarball, publishes checksums, and creates the GitHub pre-release. npm
registry publication remains a separate manual maintainer action.

On top of rc.8 it includes:

- A one-shot startup handoff arbitrates Windows daemon publication against
  launcher loss: unpublished daemon startup trees and their Job descendants
  are reclaimed while published shared services and other clients' execution
  stay untouched (Issue 337,
  `docs/test-guides/ISSUE_337_v0.7.96_REGRESSION_GUIDE.md`).
- Daemon state replacement retries only contended Windows EPERM for the same
  flushed state under a bounded monotonic failure budget; permanent errors
  and staging cleanup are preserved (Issue 338,
  `docs/test-guides/ISSUE_338_v0.7.96_REGRESSION_GUIDE.md`).
- Windows Runtime identity probes emit structured lifecycle diagnostics via
  `setKodaXDiagnosticSink` (`source: 'runtime:windows'`), with bounded
  evidence and no commands, environment, output, or identity values; probes,
  retries, and checks are unchanged.

All root/workspace package versions and lockfile entries are `0.7.96-rc.9`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, Windows daemon state/handoff regressions
   (`src/runtime-daemon/state.test.ts`, `state.windows.test.ts`,
   `src/runtime-daemon/host.test.ts`), managed child-process run regressions,
   NODE_ENV shell environment regressions, reasoning negotiation regressions,
   Issue 335 image-validation regressions, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.9`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.8 release preparation

Release state: `v0.7.96-rc.8` was the GitHub pre-release for the exact
tagged commit — the eighth release candidate of the v0.7.96 line, negotiating
custom OpenAI-compatible reasoning from `auto` and keeping KodaX's default
`NODE_ENV` out of user shell commands. The tag-triggered Release workflow
builds every platform archive and the universal npm tarball, publishes
checksums, and creates the GitHub pre-release. npm registry publication
remains a separate manual maintainer action.

On top of rc.7 it includes:

- Custom OpenAI-compatible reasoning is negotiated from `auto`: rejected
  efforts lower through explicit levels without losing disable intent,
  hard-rejection caches span streaming and non-streaming turns, and
  requested/sent effort plus fallback reasons reach SDK hosts while
  `reasoning` and structured `reasoning_details` replay only to the same
  endpoint and model.
- Timeout and cancellation errors keep native DOMException semantics, nested
  causes, and redacted error stacks across scoped Provider credentials; typed
  timeouts stay recognizable through Provider wrapping and recovery.
- KodaX's default `NODE_ENV` is stripped from user shell command and probe
  environments, so `npm install` and `npm ci` no longer implicitly omit
  devDependencies; KodaX's own production mode and explicit user values stay
  authoritative.

All root/workspace package versions and lockfile entries are `0.7.96-rc.8`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, reasoning negotiation regressions
   (`packages/coding/src/agent-runtime/reasoning-fallback.test.ts`,
   repl effort label suites), NODE_ENV shell environment regressions
   (`packages/coding/src/shell-execution/environment.test.ts`,
   `packages/coding/src/tools/bash.node-env.test.ts`,
   `src/kodax_bootstrap.test.ts`), A2A file-output regressions, image
   validation regressions, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.8`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.7 release preparation

Release state: `v0.7.96-rc.7` was the GitHub pre-release for the exact
tagged commit — the seventh release candidate of the v0.7.96 line, returning
eligible A2A file outputs from successful writes. The tag-triggered Release
workflow builds every platform archive and the universal npm tarball,
publishes checksums, and creates the GitHub pre-release. npm registry
publication remains a separate manual maintainer action.

On top of rc.6 it includes:

- Eligible A2A file outputs are returned from successful writes in both
  coding and managed execution, independently of conversation compaction and
  the memory artifact ledger; existing publication limits and legacy
  executors are preserved, and HTML/HTM outputs are recognized as `text/html`.

All root/workspace package versions and lockfile entries are `0.7.96-rc.7`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, A2A file-output regressions (`src/a2a/file-outputs.test.ts`,
   `src/a2a/a2a.test.ts`, `packages/coding/src/agent.written-files.test.ts`,
   `src/runtime-daemon/server.test.ts`), Windows process-cleanup regressions,
   Issue 335 image-validation regressions, bundled archive probes, and
   package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.7`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.6 release preparation

Release state: `v0.7.96-rc.6` was the GitHub pre-release for the exact
tagged commit — the sixth release candidate of the v0.7.96 line, reducing
Windows exit delays from unresolved historical Shell records. The
tag-triggered Release workflow builds every platform archive and the
universal npm tarball, publishes checksums, and creates the GitHub
pre-release. npm registry publication remains a separate manual maintainer
action.

On top of rc.5 it includes:

- Windows process-tree queries during cleanup are skipped only when every
  retained target is definitively absent; unknown cleanup outcomes and Run
  recovery evidence are preserved.
- The Windows termination process is reused for its first post-termination
  snapshot, retaining exact process identity checks plus fresh verification
  and retries when cleanup is uncertain.

All root/workspace package versions and lockfile entries are `0.7.96-rc.6`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, Windows process-cleanup regressions
   (`packages/agent/src/runtime/process-cleanup.windows.integration.test.ts`,
   `process-tree.windows.test.ts`, `managed-child-processes.run.test.ts`,
   `packages/llm/src/cli-events/process-tree.windows.test.ts`),
   Issue 335 image-validation regressions, bundled archive probes, Issue 334
   session journal regressions, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.6`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.5 release preparation

Release state: `v0.7.96-rc.5` was the GitHub pre-release for the exact
tagged commit — the fifth release candidate of the v0.7.96 line, fixing
Issue 335 (corrupt extracted images poisoning model requests, plus
evidence-backed text recovery for residual native request-content errors).
The tag-triggered Release workflow builds every platform archive and the
universal npm tarball, publishes checksums, and creates the GitHub
pre-release. npm registry publication remains a separate manual maintainer
action.

On top of rc.4 it includes:

- Read and MCP image bytes are validated at receipt and historical images
  are prepared at run admission, reused across Anthropic/OpenAI requests,
  retries, and compaction; confirmed corrupt images become actionable text
  while valid bytes, tool status, and original history are preserved.
- `validateImageBytes` ships through the LLM and media SDK; the WASM codec
  (`image-codec/`) is included in Bun binaries and every release archive.
- Residual native request-content errors are diagnosed with the current
  Agent using one evidence-backed text-only request plus one retry, without
  retaining credentials or image snapshots.

All root/workspace package versions and lockfile entries are `0.7.96-rc.5`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, Issue 335 image-validation regressions (`packages/llm/src/image-validation*.test.ts`,
   `packages/llm/src/providers/rejected-image.test.ts`,
   `image-history-recovery.test.ts`, `prepared-image-history.test.ts`,
   `packages/coding/src/agent-runtime/image-admission.test.ts`,
   `packages/coding/src/resilience/text-recovery.test.ts`),
   bundled image/text-recovery and archive codec probes
   (`tests/bundled-image-validation.test.mjs`, `tests/bundled-text-recovery.test.mjs`,
   `tests/image-codec-release.test.mjs`), prompt-cache wire regressions,
   Issue 334 session journal regressions, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.5`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.4 release preparation

Release state: `v0.7.96-rc.4` was the GitHub pre-release for the exact
tagged commit — the fourth release candidate of the v0.7.96 line, fixing
Issue 334 (new Session startup scanning unrelated Run logs, and lost-cursor
recovery across stale cross-Runtime caches). The tag-triggered Release
workflow builds every platform archive and the universal npm tarball,
publishes checksums, and creates the GitHub pre-release. npm registry
publication remains a separate manual maintainer action.

On top of rc.3 it includes:

- New Session event journals initialize at sequence zero under the existing
  lock instead of scanning unrelated Run logs, removing a synchronous startup
  stall that could push concurrent Session history reads past their
  15-second timeout.
- Cached sequence floors are bound to their journal epoch; a missing or
  corrupt sequence file recovers the durable log maximum even when another
  live Runtime holds an older cached floor, preventing duplicate event
  sequences and lost replay progress. Valid cursors keep the constant-cost path.
- Startup prewarm serves both Full RepoIntel routing and preturn from the
  same complete result.

All root/workspace package versions and lockfile entries are `0.7.96-rc.4`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, Issue 334 session journal/sequence recovery regressions
   (`docs/test-guides/ISSUE_334_v0.7.96_REGRESSION_GUIDE.md`,
   `packages/coding/src/repo-intelligence/runtime-prewarm.test.ts`),
   shell cleanup and shared-probe cancellation regressions, trusted-text
   permission regressions, FEATURE_299 stop-admission regressions, and
   package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.4`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.3 release preparation

Release state: `v0.7.96-rc.3` was the GitHub pre-release for the exact
tagged commit — the third release candidate of the v0.7.96 line, aligning
daemon capabilities and making accepted Shell Stops recoverable while
process-tree cleanup is unknown. The tag-triggered Release workflow builds
every platform archive and the universal npm tarball, publishes checksums,
and creates the GitHub pre-release. npm registry publication remains a
separate manual maintainer action.

On top of rc.2 it includes:

- The owning Runtime's `sessionCancellation` and `toolInvocation` capabilities
  are projected through the default daemon handshake and capability query;
  explicit tool execution retains normal permissions, events, and persistence.
- An accepted Shell Stop stays unconfirmed while process-tree cleanup is
  unknown: cleanup retries target the original Run, exact recovery references
  survive owner restarts, known descendants are preserved when refreshing
  process identities, Run cleanup evidence survives generic process sweeps,
  and the Shell cleanup registration propagates through read/write child
  executors.
- Shell results keep their cancelled/timeout status and captured output; the
  unconfirmed-cleanup note is appended instead of replacing the outcome.

All root/workspace package versions and lockfile entries are `0.7.96-rc.3`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, shell cleanup regressions (`packages/coding/src/tools/bash-cleanup.test.ts`,
   `bash-registration-cleanup.test.ts`, `child-executor.shell-cleanup.test.ts`,
   `src/sdk-runtime.shell-cleanup.test.ts`, `shell-recovery.test.ts`,
   `child-shell-cleanup.test.ts`, `shell-registry-recovery.test.ts`),
   shared-probe cancellation (`packages/coding/src/shell-execution/resolver.test.ts`),
   trusted-text permission regressions, FEATURE_299 stop-admission regressions,
   and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.3`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.2 release preparation

Release state: `v0.7.96-rc.2` was the GitHub pre-release for the exact
tagged commit — the second release candidate of the v0.7.96 line, closing
the stale first Session Stop gap. The tag-triggered Release workflow builds
every platform archive and the universal npm tarball, publishes checksums,
and creates the GitHub pre-release. npm registry publication remains a
separate manual maintainer action.

On top of rc.1 it includes:

- A first `sessions.cancel` request whose `expectedRunId` binding is already
  terminal is rejected atomically inside the Runtime before a new Stop
  frontier is published — typed `code: 'conflict'`, `denialSource:
  'stale_run'`, `retryable: false` — so delayed requests cannot stop
  successor Runs. Accepted request replay, partial-delivery recovery, and
  restart replay are preserved.

All root/workspace package versions and lockfile entries are `0.7.96-rc.2`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, trusted-text permission regressions (`src/trusted-coding-permissions.test.ts`,
   `src/trusted-coding-entry.test.ts`), bundled text permissions
   (`tests/bundled-text-permissions.test.mjs`), FEATURE_299
   stop-admission/extension/text-transaction regressions
   (including `src/sdk-runtime.stop-admission.test.ts`), and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.2`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2`, `crashOutcomeModel:2`, and
`runtimeAutoModeGuardrail:6` remain unchanged.

## v0.7.96-rc.1 release preparation

Release state: `v0.7.96-rc.1` was the GitHub pre-release for the exact
tagged commit — the first release candidate of the v0.7.96 line, unifying
trusted text authority across Runtime Sessions and direct SDK entries. The
tag-triggered Release workflow builds every platform archive and the
universal npm tarball, publishes checksums, and creates the GitHub
pre-release. npm registry publication remains a separate manual maintainer
action.

On top of beta.9 it includes:

- Unified trusted text authority across Runtime Sessions and direct SDK
  entries: Full Access reaches native text transactions through `runKodaX`,
  `runManagedTask`, and each `KodaXClient.send`; auto-approved concrete text
  calls write their exact external target, including portable `tool_call`
  dispatch, without granting a directory or reusing approval across
  operations or Runs; explicit denials and native integrity checks remain
  enforced.
- Live host permission facts in direct and managed provider requests,
  including retries, independently of configuration defaults and prompt
  overrides; runtime permission capability 6 fences older daemon authority.

All root/workspace package versions and lockfile entries are `0.7.96-rc.1`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, trusted-text permission regressions (`src/trusted-coding-permissions.test.ts`,
   `src/trusted-coding-entry.test.ts`), bundled text permissions
   (`tests/bundled-text-permissions.test.mjs`), FEATURE_299
   stop-admission/extension/text-transaction regressions, and package builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-rc.1`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=rc` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "rc"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2` and `crashOutcomeModel:2`
remain unchanged; `runtimeAutoModeGuardrail` moves to 6.

## v0.7.96-beta.9 release preparation

Release state: `v0.7.96-beta.9` was the GitHub pre-release for the exact
tagged commit, shipping FEATURE_299 (unified Stop, Full Access and extension
execution contracts). The tag-triggered Release workflow builds every
platform archive and the universal npm tarball, publishes checksums, and
creates the GitHub pre-release. npm registry publication remains a separate
manual maintainer action.

On top of beta.8 it includes:

- FEATURE_299: owned Run controls and atomic Session Stop independent of
  file locks across CLI, SDK, daemon, and ACP hosts under one
  acceptance-versus-confirmation Stop contract; Full Access direct host
  execution without sandbox, approval prompts, or built-in
  dangerous-command fallbacks while explicit forbidden rules stay enforced;
  `kodax execpolicy check --mode full-access`; managed extension execution
  with reload isolation; legacy large `actorSnapshot` metadata paging.

All root/workspace package versions and lockfile entries are `0.7.96-beta.9`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, FEATURE_299 stop-admission/extension/text-transaction regressions,
   prompt-cache diagnostics/wire regressions, bundle/ASRT regressions, and
   package/declaration builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-beta.9`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=beta` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "beta"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2` and `crashOutcomeModel:2`
remain unchanged.

## v0.7.96-beta.8 release preparation

Release state: `v0.7.96-beta.8` was the GitHub pre-release for the exact
tagged commit. The tag-triggered Release workflow builds every platform
archive and the universal npm tarball, publishes checksums, and creates the
GitHub pre-release. npm registry publication remains a separate manual
maintainer action.

On top of beta.7 it adds `runtime.sessions.confirmIdentityAlias` for
explicitly confirmed legacy interrupt identities: registration verifies the
original delivery receipt and session revision, preserves an immutable
audit record, and rejects competing claims. The alias applies across
conversation, page, and chunk reads, saves, compaction, restart, and
pagination; older caches rebuild; original messages and journal events
remain intact; and unconfirmed historical identities are never inferred
from text, timestamps, or turn IDs. All beta.7 contracts are retained.

All root/workspace package versions and lockfile entries are `0.7.96-beta.8`.
The feature-design submodule, public guides, architecture documents, and
`kodax_manual` track this release. Historical release records retain their versions.

Release gates:

1. Config templates, strict source/test typechecks, manual documentation
   tests, identity-repair/confirm-alias regressions, prompt-cache
   diagnostics/wire regressions, bundle/ASRT regressions, and
   package/declaration builds pass.
2. GitHub CI passes on the exact release commit across Node 20/22, Windows
   packaged Electron, Windows shell contracts, and Linux/macOS native platforms.
3. Push the reachable feature-design submodule commit before the parent commit.
4. Tag the green commit `v0.7.96-beta.8`; the Release workflow must produce five
   platform archives, the universal npm tarball, and SHA256SUMS, with every job green.
5. Publish the GitHub pre-release with release notes. Leave npm publication
   to the maintainer: set `npm_config_tag=beta` in the shell environment, then
   run `node scripts/release.mjs` to download and verify the exact universal
   tarball before publishing. PowerShell: `$env:npm_config_tag = "beta"`.

Windows remains native shell protocol 10 with setup generation 11 and
`sandboxRuntime:11`; `runtimeExitSettlement:2` and `crashOutcomeModel:2`
remain unchanged.

## v0.7.96-beta.7 release preparation

Release state: `v0.7.96-beta.7` was the seventh beta pre-release of the v0.7.96 line,
tagged from the exact green commit. The tag-triggered Release workflow
builds every platform archive and the universal npm tarball, publishes
checksums, and creates the GitHub pre-release. npm registry publication
remains a separate manual maintainer action.

On top of beta.6 it includes the multimodal and interrupt-identity fixes:

- text/image tool results survive direct and managed dispatch, constructed
  Worker RPC, allowing guardrails, capacity recovery, and MCP tool/resource
  adapters; MCP images persist as attachments, and image-capable OpenAI
  providers receive tool images after valid paired responses with matching
  prompt-cache diagnostics;
- local execution failures and Worker error codes keep their typed
  classification through child results, Actor metadata, and Runtime/daemon
  status;
- delivered interrupt entry references stay valid across context rewrites,
  storage reads/saves, compaction, restart, and conversation pagination.
It predates beta.8's confirmed legacy interrupt identity alias.

## v0.7.96-beta.6 release preparation

Release state: `v0.7.96-beta.6` is the GitHub pre-release at `1d4a7a7d`,
with the diagnostics wire-fidelity work at `31eaa7e4`. Beta.6 is a
review-hardening pass over the beta.5 diagnostics. Prompt-cache
diagnostics now mirror the provider wire: the Anthropic diagnostic repair
mirrors the provider's pairing semantics (a retained orphan `tool_use` is
answered with the interrupted-tool marker inside its pairing scope, real
non-adjacent answers are hoisted, foreign and duplicate results are
dropped), the OpenAI diagnostic repair gains the same full pairing scope,
and assistant projection keeps source order to match the order-preserving
serialization. A 224-case wire contract suite proves the projected
diagnostic envelope equals the real provider request across every built-in
and custom Anthropic/OpenAI provider, including retained orphan calls that
must stay distinct from a thinking-only placeholder. The native SDDL
auto-inherited flag normalization parses the flag field instead of a blind
string replace, with its own regression test. `@kodax-ai/llm` exports
`KODAX_INTERRUPTED_TOOL_RESULT_MARKER` as the shared wire-contract
constant. All beta.5 contracts are retained. It predates the consolidated
`v0.7.96-beta.7` multimodal and interrupt-identity fixes.

## v0.7.96-beta.5 release preparation

Release state: `v0.7.96-beta.5` is the GitHub pre-release at `15a01cde`,
with the DeepSeek migration at `b25c5142` and the setup-generation-11 work
at `a5c23da1`. Beta.5 carries two change streams. First, the built-in `deepseek` provider
moves to DeepSeek's official `api.deepseek.com/anthropic` endpoint with the
`deepseek-v4-anthropic` reasoning preset, new default model `deepseek-flash`
(DeepSeek-V4.1-Flash, 1M context, native image input), converted official CNY
cost rates, and replayed-history repair: orphaned `tool_use` calls receive an
explicit interrupted-tool marker, Anthropic assistant blocks keep stored
order, and typed `AbortError` cancellation takes precedence over provider
message matching. Second, Windows sandbox setup advances to generation 11
(Issue 333): Codex-compatible profile and SSH dependency ACL exclusions on
read and write roots, setup-only ownership-exact generation-10 SSH ACE
cleanup that retains old SID/nonce/roots across interrupted retries, and
unchanged generation-8/9 in-place upgrades. The beta.4 compaction summary
policy and all earlier contracts are retained. It predates beta.6's
diagnostics wire-fidelity hardening.

## v0.7.96-beta.4 release preparation

Release state: `v0.7.96-beta.4` is the GitHub pre-release at `7b1d1ffb`, with
the compaction summary work at `1762a74d`. Beta.4 shares manual and automatic
compaction summary policy:
`compaction.reasoning` applies to both paths independent of the main turn's
effort, defaulting to disabled thinking where supported and using the existing
side-query low-effort resolver for always-thinking models. Manual compaction
honors the effective Session provider/model without carrying a switched
provider's model, records lineage `reason: 'manual'`, and REPL `/compact`
clears the UI only after a durable save. Successful compaction reports and
`context.compaction.finished` optionally carry bounded `summaryRequests` (one
record per physical summary call, including map/reduce) and `commitMs`;
recorded timings never include prompt or output text. Eligible-prefix
coverage, protected atomic groups, the query ledger, and the summary prompt
text remain unchanged. The beta.3 WFP probe repair and credential-bridge
retirement are retained.

It predates beta.5's DeepSeek endpoint migration and setup generation 11.

## v0.7.96-beta.3 release preparation

Release state: `v0.7.96-beta.3` is the GitHub pre-release at `fb6af970`, with
the linked-directory build/pack entry correction at `17474b64`. It repairs
Windows WFP probe allocation in KodaX doctor and the bundled ASRT 0.0.65
dependency (SDK installs with `--ignore-scripts` receive the repair), retires
superseded credential/Host Tool RPC connections, and separates production and
source-test TypeScript checks. It predates beta.4's compaction summary policy
and request metrics.

## v0.7.96-beta.2 release preparation

Release state: `v0.7.96-beta.2` is the GitHub pre-release for the exact tagged
commit. The tag-triggered Release workflow builds every platform archive and
the universal npm tarball, publishes checksums, and creates the GitHub Release.
npm registry publication remains a separate manual maintainer action.

This is the second beta pre-release of the v0.7.96 line. Compared with beta.1,
beta.2 additionally includes:

- long-session context-boundary recovery: vLLM prompt counts parse without
  confusing output tokens or bounds, the response reserve is reclaimed before
  terminal checks, recoverable tool-output previews persist as durable
  artifacts when protected recent history cannot fit, and a confirmed upstream
  overflow permits one generation retry after persisted history reduction
  without replaying tools (ADR-067 correction);
- Issue 332: bundled Provider credential scopes stay shared across SDK, Agent
  summaries, CLI, and Runtime Worker requests, restoring keychain-only manual
  and managed compaction; production build graphs reject duplicated credential
  modules;
- Issue 330: structured, credential-safe Child Agent Provider failures survive
  Actor settlement and SDK Runtime diagnostics; Issue 331: custom Provider
  credential verification honors exact and lazy run-scoped authority, fails
  closed for denied scopes, and redacts opaque scoped credentials; Issue 329:
  tool-free side queries omit empty `tools` arrays for strict vLLM gateways.

Release gates:

1. Every root/workspace package and lockfile entry is `0.7.96-beta.2`; public
   declarations, README/README_CN, PRD/HLD/DD/ADR, feature/release records,
   SDK/configuration guides, regression guides, changelog, known-issue records,
   and `kodax_manual` describe the same sandbox-first contract.
2. Recognized nested shell forms remain recursively inspectable; unlowerable
   bodies stay opaque for exact outer Exec Policy and the normal Edits/Auto[LLM]
   host-boundary decision. Only explicit matched forbids and concrete critical
   effects are non-bypassable.
3. A loaded embedded Windows native manifest resolves its exact verified
   protected-cache hash before mutable package/link source. A missing exact hash
   publishes atomically. Neither path adds a command lock, serial queue, or retry.
4. Linux release lanes build the native text authority in `manylinux_2_28`
   builders and pass the ELF glibc 2.28 ABI gate; Windows and macOS native
   lanes are unchanged.
5. Capacity-boundary recovery never replays tool execution: a rejected
   generation retries once only after actual, persisted history reduction, and
   committed summaries survive a later relief failure.
6. Bundled production build graphs reject duplicated credential modules; the
   keychain-only manual and managed compaction paths pass in CI and release
   gates with a real daemon broker.
7. Real Windows dual-Runtime, background-shell-plus-foreground, large-tree cold
   start, target-start, terminal-proof, and host-fallback gates overlap without
   a machine-global admission boundary.
8. Typecheck, native fmt/test/clippy, focused and full Vitest suites, build,
   declaration generation, package-independence checks, documentation links,
   and `git diff --check` pass on the exact commit. GitHub CI must be green before
   tagging or publishing.

The release commit is tagged only after these gates and branch CI pass. Pushing
the tag starts the Release workflow; that workflow must finish green and create
the GitHub pre-release before handoff. npm publication is intentionally left to
the maintainer.

## v0.7.96-beta.1 release preparation

Release state: `v0.7.96-beta.1` is the GitHub pre-release at `2bb3ac47`.
It is the first beta pre-release of the v0.7.96 line and adds the Issue 328
Linux glibc 2.28 native build fix (`manylinux_2_28` builders plus the
`GLIBC_2.28` ABI gate) on top of the alpha.7 sandbox-first contract. It
predates beta.2's context-boundary recovery and Provider correctness fixes.
npm publication remained a manual maintainer action.

## v0.7.96-alpha.7 release preparation

Release state: `v0.7.96-alpha.7` is the GitHub pre-release at `702866db`.
It completes the post-alpha.5 Windows/Bash recovery line: cold interactive
stale-setup self-healing, a marker-only fast path with live recovery status,
and explicit host-control-plane doctor guidance, on top of the alpha.6
protocol-10/setup-generation-10 admission and concurrency correction. It
predates beta.1's Linux glibc 2.28 native build fix. npm publication remained
a manual maintainer action.

## v0.7.96-alpha.6 release preparation

Release state: `v0.7.96-alpha.6` is the GitHub pre-release at `a71d2b98`.
It contains the protocol-10/setup-generation-10 Windows sandbox admission and
concurrency correction, exact native-generation pinning, explicit execution-
proving doctor, host-boundary authorization forwarding, and the bare
`kodax -r` terminal-input handoff fix. It predates alpha.7's interactive
stale-setup self-healing, responsive recovery status, and host-control-plane
doctor guidance. npm publication remained a manual maintainer action.

## v0.7.96-alpha.5 release preparation

Release state: `v0.7.96-alpha.5` is tagged and published as a GitHub
pre-release on the release-record commit. npm publication remains a manual
maintainer action. It
contains the alpha.4 permission-profile work and completes Issue 326 with
per-command runner/pipe/Job lifecycles, no machine-global command-hot-path
  mutex or queue, atomic native-artifact self-healing, subprocess-free warm
  path/identity/hash verification, and SemVer-bounded idle-daemon replacement.

Release gates:

1. Every root/workspace package and lockfile entry is `0.7.96-alpha.5`; an
   alpha.5 client replaces an idle older daemon, refuses to kill a busy older
   daemon, does not downgrade a newer daemon, and does not mutate an unknown
   version.
2. Native protocol/setup are generation 10. Independent sessions overlap;
   cancellation, timeout, controller loss, and target/runner/host termination
   produce durable per-command Job-drain evidence without a global queue. Warm
   admission changes no shared Temp/AppData ACL: each command receives an empty
   private Temp child. Every canonical root converges the same stable capability
   ACE set and the command token activates only its authorized clauses.
   A native controller/runner-path failure retires only that broker generation;
   existing holders continue and the next command starts a replacement.
3. Missing current-hash native artifacts self-heal on execution through atomic
   publication. Doctor is verify-only; publication owns owner/DACL construction,
   and every warm command performs local path/identity/hash verification without
   a PowerShell subprocess. Existing malformed content fails closed. Alpha.6
   later made a loaded embedded manifest prefer its exact protected-cache
   generation before mutable npm-link source.
4. Typecheck, native fmt/test/clippy, focused Vitest suites, real opt-in Windows
   dual-Runtime/background/termination gates, build, declaration generation,
   and `git diff --check` pass on the exact commit.
5. Tag or publish only after review and CI. This checklist does not push refs,
   create releases, or publish packages.

Only after these gates pass may the exact commit be tagged
`v0.7.96-alpha.5`.

## v0.7.96-alpha.4 release preparation (superseded)

Release state: `v0.7.96-alpha.4` was superseded before tagging by alpha.5 and
must not be tagged, released, or published. This historical checklist records
the permission-profile work now carried by alpha.5. It replaces the
permission-before-sandbox path with the FEATURE_297
sandbox-first route, four permission profiles, JSONC Exec Policy, fixed
90/180-second host-boundary review, broader sandbox reads/environment/network,
and normal global Git behavior.

Release gates:

1. Root/Worker/daemon capability metadata must advertise `sandboxRuntime:11`,
   `runtimeAutoModeGuardrail:5`, and `sharedSessionSettings:2`; an auto-starting
   alpha.4 client must safely replace an idle sandbox-v9-or-older, guardrail-v4, or shared-settings-v1 daemon,
   while attach-only clients fail closed.
2. Public declarations must expose exact canonical/input permission types,
   host-owned Exec Policy and Auto-review options, ACP mode identifiers, and
   the capability constant from the documented package entries.
3. Legacy `auto-in-project`, `permissionMode: "default"`, Rules-engine fields,
   and malformed auto-rules files must remain non-blocking compatibility input;
   none may become Full Access or be rewritten destructively.
4. README/README_CN, PRD/HLD/DD/ADR-070, Issue 326, feature tracker/design, public
   configuration and SDK guides, config templates, changelog, test guide, and
   `kodax_manual` must describe the same sandbox-first route.
5. Protocol 10/setup generation 10, the generation-8 one-time migration proof,
   released-generation-9 in-place startup recovery, one-install convergence for
   concurrent interactive clients, post-setup real target-start/exit proof,
   protected two-phase synchronous setup with no admission-overlapping helper,
   the native sidecar/hash manifest, receipt
   convergence, bounded-idle broker release, and the real opt-in Windows
   120-second dual-Runtime overlap must pass the Issue 326 regression guide. A
   fresh custom `KODAX_HOME` below system TMP must also launch without widening
   the shared Temp ACL or reporting a missing protected deny-root.
6. Focused permission/Runtime/daemon/ACP/manual tests, full typecheck, `git diff --check`,
   build, package contents, generated declarations, and an empty-consumer smoke
   of the root, `/runtime`, and `/repl` exports must pass. Root and
   `docs/features` must both be clean and the recorded submodule commit reachable.
7. Tag or publish only the exact reviewed commit after CI is green. Publishing
   packages, pushing Git refs, and creating releases remain explicit operator
   actions and are not performed by this checklist.

Do not tag `v0.7.96-alpha.4`; use the alpha.5 release gates above.

## v0.7.96-alpha.3 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.96-alpha.3`. This
pre-release is prepared for the `v0.7.96-alpha.3` tag and GitHub pre-release;
npm publication remains a separate manual operator step. It includes every
commit after `v0.7.96-alpha.2`:

- Scoped Provider credential leases (ADR-068, `9587ab29` + `141d2c1f`): the
  v2 broker keeps Provider secrets in the OS keychain and resolves them
  lazily, per wire call, for one closed purpose inside revocable leases;
  manual compaction runs keychain-only through a stable `session.compact`
  operation target; native/constructed child Agents derive the intersection
  of the live parent authorization and their concrete capabilities; detached
  Workflows receive closable derived leases; `config.readEffective()` exposes
  credential presence and source without values. Admission hardening makes
  shared-daemon native/constructed/workflow Agent turns require an explicit
  scoped binding and fail closed without one, closes Agent authority wire
  records against unknown fields, and keeps the v1 exact-Provider broker
  compatible.
- Bounded daemon client inventory (`d05f07e1`): daemons advertising
  `daemonClientInventory:1` return display-only connected-client diagnostics
  through `preflight.clients`.
- Docs: ADR-068, DD credential sections, embedder-guide binding/inventory
  contracts, and the self-knowledge manual topics (`sdk`, `agents`).

Gates:

1. Version agreement: root + 4 workspace packages + `package-lock.json`
   workspace entries are `0.7.96-alpha.3`, matching this document,
   `docs/features`, and the embedder guide.
2. Branch CI green on the release commit on Node 20/22 before tagging. The
   Release pipeline is unchanged, so the tag-triggered Release workflow
   reuses the validated alpha pipeline.
3. Tag `v0.7.96-alpha.3` on the release commit; the Release workflow
   publishes the GitHub pre-release with the npm tarball and `SHA256SUMS`.
   npm publication stays with the maintainer.

Only after these gates pass is the commit tagged `v0.7.96-alpha.3`.

## v0.7.96-alpha.2 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.96-alpha.2`. This is
a Windows-only hotfix pre-release for the `v0.7.96-alpha.2` tag and GitHub
pre-release; npm publication remains a separate manual operator step. It
includes every commit after `v0.7.96-alpha.1`:

- Issue 325 fix: restore `windowsAclPowerShellExecutable()` in
  `src/sandbox-runtime.ts` verbatim from the pre-cleanup implementation so the
  Windows boot-identity probe resolves PowerShell 7 / Windows PowerShell 5.1
  again, plus a win32-only regression test that reproduces the
  `ReferenceError` when the helper is missing.
- Docs: CHANGELOG alpha.2 entry, KNOWN_ISSUES Issue 325 record, this release
  checklist, README/README_CN hotfix notes, baseline pointers
  (PRD/HLD/DD/FEATURE_LIST/public_docs), the `alpha.1.1` version
  normalization in `docs/features/v0.7.96.md`, and the Issue 325 regression
  guide.

Gates:

1. Version agreement: root + 4 workspace packages + `package-lock.json`
   workspace entries are `0.7.96-alpha.2`, matching this document and
   `docs/features`.
2. Windows regression coverage: the Windows boot identity resolution test
   passes on real Windows (30 passed / 40 skipped in
   `src/sandbox-runtime.test.ts`) and fails with the exact `ReferenceError`
   when the fix is reverted (verified with a `git stash` RED check).
3. Branch CI green on the hotfix commit on Node 20/22 before tagging. The
   Release pipeline is unchanged by this hotfix, so the tag-triggered Release
   workflow reuses the alpha.1 pipeline.
4. Tag `v0.7.96-alpha.2` on the hotfix commit; the Release workflow publishes
   the GitHub pre-release with the npm tarball and `SHA256SUMS`. npm
   publication stays with the maintainer.

Only after these gates pass is the commit tagged `v0.7.96-alpha.2`.

## v0.7.96-alpha.1 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.96-alpha.1`. This
pre-release is prepared for the `v0.7.96-alpha.1` tag and GitHub Release (marked
as a pre-release); npm publication remains a separate manual operator step. It
includes every commit after `v0.7.95`:

- FEATURE_295 (ADR-066): trusted text transactions and platform shell
  containment are separate authorities on Windows, Linux, and macOS.
  `write`/`edit`/`multi_edit`/`insert_after_anchor`/`undo` commit in the
  trusted KodaX Runtime with final identity policy, a cross-Runtime per-file
  kernel lock, revision CAS, and flushed atomic replacement, never entering
  ASRT/workspace-session state. Windows shell keeps ASRT for network/account
  services and runs through the native restricted-token runner with
  nonce-bound per-policy private desktops and creation-time Job containment;
  the native shell protocol is version 7 and Windows `sandboxRuntime` advances
  `5 -> 6` (one-time `kodax sandbox setup` cutover), while
  `runtimeExitSettlement:2` and `crashOutcomeModel:2` are unchanged;
- FEATURE_296 (ADR-067): capacity-debt admission replaces the local
  tool-result capacity hard gate. Executed `tool_use`/`tool_result` pairs
  commit; an over-budget batch records `capacityDebt` metadata, the next
  iteration's compaction relieves the debt through a bounded recovery ladder,
  the output reserve shrinks floor-bounded (3000), an irreducibly oversized
  fresh user input degrades to a paged volatile pointer, and local capacity
  terminals classify as `failureKind: "context_capacity"` with structured
  `contextTokens`;
- classified Runtime failures expose one credential-safe `failureDetail`
  across failure events, Run result/status, and Session diagnostics;
- unified text diff rendering anchors LCS matches so unchanged regions render
  stably across sequential edits;
- Issue 303: the bundled `srt-win` sidecar is loaded from its physical
  packaged location; Issue 304: trusted-text targets are read under lock on
  Unix; Issue 305/306: controller pipe ownership and packaged Electron native
  artifact loading are pinned; Issue 317: ASRT package-store hardlinks are
  verified against the embedded release digest; Issue 318: traversal-named ACE
  entries are rejected; Issues 310-316/319/320: sandbox v2 hardening and
  review fixes recorded in `docs/KNOWN_ISSUES.md`;
- custom providers can opt into image input with `"imageInput": true`;
  `deepseek-v4-flash-vision-exp` and `glm-5.3-flash` are registered;
- synchronized product, architecture, detailed-design, public SDK, release
  checklist, feature index, known-issue, and `kodax_manual` content.

Issues 256, 307, 308, 309, and 321-324 remain open and documented; none block
this pre-release.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public docs, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.96-alpha.1;
2. focused tests cover the trusted-text/native-shell authority split, the
   `sandboxRuntime:6` cutover fencing, capacity-debt admission and the
   recovery ladder, `context_capacity` terminal classification,
   credential-safe `failureDetail`, anchored diff rendering, and the existing
   v0.7.95 regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass;
4. the packed tarball is inspected and smoke-installed into an empty consumer
   for the root package and all 12 SDK subpaths — locally, `node
   scripts/release.mjs --pack-only` produces a host-only LOCAL TEST TARBALL
   that keeps `private: true` (npm refuses to publish it) for `npm install
   <path>` consumer testing; the universal publish candidate is assembled,
   audited, and installed by the Release workflow's `npm-package` job from
   all five platform authorities;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; a manual `release.yml`
   `workflow_dispatch` for `target=all` (no release created) is green before
   tagging; the tag-triggered Release job produces all platform archives,
   sidecars, `SHA256SUMS`, and the CI-built universal npm tarball
   (`kodax-ai-kodax-0.7.96-alpha.1.tgz` + `kodax-ai-kodax-npm.sha256`) as
   GitHub pre-release assets. npm publication remains a manual maintainer
   step: `node scripts/release.mjs` downloads those exact Release assets,
   verifies the sha256 checksum and sidecar audit, and publishes those bytes.

Only after these gates pass may the exact commit be tagged `v0.7.96-alpha.1`.

## v0.7.95 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.95`. This maintenance
release is prepared for the `v0.7.95` tag and GitHub Release; npm publication
remains a separate manual operator step. It includes every commit after
`v0.7.94`:

- Windows sandbox cleanup is self-healing: the machine-global cleanup Job is
  recoverable across reboots, recovery tickets repair without operator input,
  and background retries observe the exact daemon and supervisor process
  generations before acting;
- same-boot `unconfirmed-owner` recovery retries automatically and clears only
  after an exact sandbox-user SID-idle proof, with text cleanup attestations
  retained across the retry;
- dynamic worktrees register their cleanup policy at creation instead of
  inheriting an implicit one;
- Issue 301: learning locks whose owner data is stale zero-byte, malformed, or
  truncated are reclaimed through unchanged bytes/stat verification; fullscreen
  TUI teardown restores the terminal; Explicit Skill execution separates exact
  canonical user input from execution overlays, rejects multiple active
  references, and treats `PreToolUse` failure as a denial; terminal Run
  persistence failure publishes `unknown` (or `run_settlement_not_persisted`)
  and invalidates live Session observations when no durable event can be
  committed, while a terminal status rename that commits before later cleanup
  throws is reread once and emitted exactly once;
- Issue 302: the coding runtime delays its public `onComplete` completion
  signal until extension completion and asynchronous result finalization have
  produced the authoritative `KodaXResult`, including the lost-executor-Promise
  fallback path, so A2A responses can no longer publish an empty successful
  answer;
- Windows `sandboxRuntime` advances `4 -> 5` and `runtimeExitSettlement`
  advances `1 -> 2`; `crashOutcomeModel:2` is unchanged;
- synchronized product, architecture, detailed-design, public SDK, release
  checklist, feature index, known-issue, regression-guide, and `kodax_manual`
  content.

The release does not add a Feature slot and does not close Issue 256's
lost-ancestor descendant-closure boundary. No system implementation is
silently changed by the release-documentation pass.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public SDK guide, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.95;
2. focused tests cover the recoverable cleanup Job, self-healing recovery
   tickets, generation-checked background retries, dynamic-worktree policy
   registration, same-boot SID-idle clearing, stale learning-lock reclamation,
   fullscreen TUI teardown, Explicit Skill exact-input / multi-reference /
   `PreToolUse` denial, terminal `unknown` / rename-reread settlement, the
   delayed `onComplete` finalization contract, and the existing v0.7.94
   regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass, with any host-only Windows sandbox
   limitation documented rather than silently changing system code;
4. the packed `kodax-ai-kodax-0.7.95.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.95`.

## v0.7.94 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.94`. This maintenance
release is prepared for the `v0.7.94` tag and GitHub Release; npm publication
remains a separate manual operator step. It includes every commit after
`v0.7.93`:

- Runtime text tools may overlap a compatible live Bash lease because snapshot
  and commit run through the same ASRT workspace policy, with same-path FIFO
  and fail-closed sandbox unavailability for covered workspace targets;
- sandboxed text mutations reject hard links, mint backup identity from the
  opened helper, and keep worktree Git drain fail-closed when process-tree
  completion is unprovable;
- Windows sandboxed git trusts authorized repo roots only, never
  `safe.directory=*`, and requires linked-worktree / submodule backlinks
  (Issue 300);
- scheduled daemon shutdown reports a failed cleanup instead of a safe stop;
- a missing workspace directory omits the concurrent text sandbox at Run start
  instead of aborting option construction;
- Runtime advertises `conversationHistory:2` so hosts can reject daemons that
  still expose the legacy ordinary-history projection;
- explicit Skill invocation (`/<name>`, `/skill:<name>`) is independent of
  model discovery; `disable-model-invocation` cannot be bypassed by a
  model-authored slash token, and structured `skillInvocation` provenance
  follows Workflow/child execution;
- invalid Skill `allowed-tools` entries and malformed hook JSON are diagnosed;
  `PostToolUse` still runs if an embedder result observer throws;
- sandboxed text-helper stdin failures stay on the operation Promise, and
  linked-worktree / submodule relationship files are read through strict byte
  bounds before git trust;
- Run terminal settlement observes every finalization rejection, reports
  `run_settlement_not_persisted` when durability is unknown, and recovers an
  admitted `runId` through `runs.get()` / `runs.await()` instead of
  replaying `runs.start()`;
- synchronized product, architecture, detailed-design, public SDK, release
  checklist, feature index, known-issue, regression-guide, and `kodax_manual`
  content.

The release does not add a Feature slot, does not change
`sandboxRuntime` / `crashOutcomeModel` versions, and does not close Issue 256's
lost-ancestor descendant-closure boundary. `gitSafeDirectory:
authorized-repo-roots` is a v4 marker field, not a capability bump. No system
implementation is silently changed by the release-documentation pass.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public SDK guide, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.94;
2. focused tests cover concurrent sandboxed text mutations, Issue 300 git
   trust, helper stdin observation, bounded git-metadata reads, scheduled
   shutdown failure reporting, missing-workspace Run start, explicit vs
   model Skill invocation, invalid `allowed-tools` / malformed hook
   diagnosis, Run-settlement / typed-disconnect recovery, and the existing
   v0.7.93 regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass, with any host-only Windows sandbox
   limitation documented rather than silently changing system code;
4. the packed `kodax-ai-kodax-0.7.94.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.94`.

## v0.7.93 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.93`. This maintenance
release is prepared for the `v0.7.93` tag and GitHub Release; npm publication
remains a separate manual operator step. It includes every commit after
`v0.7.92`:

- a durable Windows `failed` shutdown outcome ends the 170-second orderly
  daemon-exit wait and enters the existing exact recovery path immediately
  (Issue 297);
- after a verified Windows boot change, settlement may recover shared previous-
  boot ACL markers under the machine lock, records the recovery scope, and only
  then clears revalidated markers (Issue 299);
- Anthropic/OpenAI `APIUserAbortError` objects are classified by isolated SDK
  class identity when the request signal is already aborted, so managed Stop
  stays `interrupted` before credential redaction (Issue 298);
- synchronized product, architecture, detailed-design, public SDK, release
  checklist, feature index, known-issue, regression-guide, and `kodax_manual`
  content.

The release does not add a Feature slot, does not change
`sandboxRuntime` / `crashOutcomeModel` versions, and does not close Issue 256's
lost-ancestor descendant-closure boundary. Same-boot ACL and POSIX recovery
remain fail-closed. No system implementation is silently changed by the
release-documentation pass.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public SDK guide, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.93;
2. focused tests cover failed-outcome fast settlement, previous-boot ACL
   recovery, isolated provider abort classification (Issues 297/298/299), and
   the existing v0.7.92 regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass, with any host-only Windows sandbox
   limitation documented rather than silently changing system code;
4. the packed `kodax-ai-kodax-0.7.93.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.93`.

## v0.7.92 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.92`. This maintenance
release is prepared for the `v0.7.92` tag and GitHub Release; npm publication
remains a separate manual operator step. It includes every commit after
`v0.7.91`:

- filesystem-effect queue tickets share an operation token with the exact
  coordinator lock, heartbeat while waiting, and are reclaimed only when stale
  and no longer owning that lock;
- effect release records a token-scoped durable marker so a later coordinator
  transaction can retire the matching settled owner while the daemon PID remains
  alive;
- file-lock release handoff is retryable (single handle close; marker only after
  owner cleanup fails);
- managed Runs persist the canonical Session before completion; repo-intelligence
  and task-file projections are asynchronous maintenance; Runtime uses the
  executor Promise, not managed `onComplete`, as terminal authority;
- `sandboxRuntime:4` and `crashOutcomeModel:2` fence idle older daemons;
- resume reconstruction derives the TUI transcript from canonical Session
  `messages` first; a sparse or damaged `uiHistory` may overlay display
  metadata or append UI-only entries, but cannot hide ordinary conversation
  (Issue 296). Presentation-only `agent-completed` / `task-completed` events
  remain host-owned when a non-empty CLI `uiHistory` exists;
- synchronized product, architecture, detailed-design, public SDK, sandbox
  guide, release checklist, feature index, known-issue, regression-guide, and
  `kodax_manual` content.

The release intentionally contains Runtime/daemon, Agent lock, and Coding
runtime system-code changes. It does not weaken fail-closed ownership,
permission, shell, or sandbox contracts, and it does not close Issue 256's
lost-ancestor descendant-closure boundary. No system implementation is silently
changed by the release-documentation pass.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public SDK guide, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.92;
2. focused tests cover stale same-PID ticket reclaim with an exact-lock fence,
   recorded-release owner recovery, managed Session-before-completion ordering,
   non-authoritative managed `onComplete`, canonical-first resume restore
   (Issue 296), and the existing v0.7.91 regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass, with any host-only Windows sandbox
   limitation documented rather than silently changing system code;
4. the packed `kodax-ai-kodax-0.7.92.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.92`.

## v0.7.91 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.91`. This maintenance
release is prepared for the `v0.7.91` tag and GitHub Release; npm publication
remains a separate manual operator step. It includes every commit after
`v0.7.90`:

- the SDK-owned `runtimeExitSettlement:1` capability and
  `settleKodaXRuntimeExit()` transaction, including exact owner/process-start
  and boot identity persistence, crash-resumable settlement, verified Windows
  process/Job/ACL repair, and fail-closed POSIX same-boot ambiguity;
- the SDK-owned live output-segment projection for provider retry, fallback,
  non-stream fallback, max-token continuation, and recovery, with logical
  `responseId`, physical `providerRequestId`, append/replace mode, and raw
  journal retention;
- standalone Bun packaging of the lazy Anthropic/OpenAI SDK dependency graphs,
  including transitive provider packages previously resolved from filesystem
  `node_modules`;
- bounded AskUser and permission lifecycles with owner AbortSignals, validated
  Runtime defaults, timeout-aware MCP elicitation, and the public
  `handleRuntimePermissionRequest()` host helper;
- stale prepared Session tails now recover through an authoritative full delta
  after `data_changed`; background persistence failures become diagnostics, and
  CLI/SDK hosts can configure `userInputTimeoutMs` independently from
  `permissionTimeoutMs`;
- synchronized product, architecture, detailed-design, public SDK, release,
  feature-index, known-issue, regression-guide, and `kodax_manual` content.

The release intentionally contains Runtime/daemon, LLM packaging, Coding
runtime, and SDK system-code changes. It does not weaken fail-closed ownership,
permission, shell, or sandbox contracts. No system implementation is silently
changed by the release-documentation pass.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public SDK guide, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.91;
2. focused tests cover crash-resumable exit settlement, exact owner and ACL
   recovery, output-segment replacement/continuation, lazy provider loading,
   bounded user-input/permission lifecycles, stale prepared-session recovery,
   and the existing v0.7.90 regression contracts;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass, with any host-only Windows sandbox
   limitation documented rather than silently changing system code;
4. the packed `kodax-ai-kodax-0.7.91.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
6. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.91`.

## v0.7.89 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.89`. This release is
prepared for the `v0.7.89` tag and GitHub Release; npm publication remains a
separate manual operator step. It includes every commit after `v0.7.88`:

- Issue 293: managed-run and managed-runtime context envelopes are transparent
  to ordinary conversation topology and pagination, with v4 cache invalidation,
  physical-track boundaries, and fail-closed ambiguity for unverifiable branches.
- FEATURE_293: built-in zero-service `web_search` uses bounded DuckDuckGo HTML →
  Bing RSS → Bing HTML fallback, truthful attempt diagnostics, normalized direct
  URLs, freshness metadata, and isolated custom endpoint behavior.
- FEATURE_294: leased Host Tools materialize as run-scoped agent tools, publish a
  cache-stable host capability catalog line, dispatch registry-first, enforce
  conservative plan-mode metadata, revoke fail-closed, reject collisions, and
  support A2A `host:` authorization.
- Documentation, `kodax_manual`, and human regression coverage are synchronized
  for the two features and Issue 293.

The release changes coding, REPL conversation projection, Runtime daemon host
bridges, A2A authorization, and their tests. No shell or sandbox system code is
changed by this release preparation; existing shell/sandbox gates remain
mandatory and must pass on the exact release commit.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public docs, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.89;
2. focused tests cover Issue 293 topology-transparent history/cache behavior,
   FEATURE_293 fallback ordering and custom endpoint isolation, and FEATURE_294
   host-tool materialization, collision/revoke hardening, plan-mode policy,
   registry-first dispatch, and A2A authorization;
3. TypeScript, config-template checks, bundled SDK/Worker/sidecar builds, fast,
   unit, contract, and system suites pass;
4. the packed `kodax-ai-kodax-0.7.89.tgz` is inspected and smoke-installed into
   an empty consumer for the root package and all 12 SDK subpaths;
5. the human checks in `docs/test-guides/ISSUE_293_v0.7.89_REGRESSION_GUIDE.md`
   and `docs/test-guides/ISSUE_294_v0.7.89_REGRESSION_GUIDE.md` are available
   for release acceptance;
6. root and `docs/features` are clean, with the submodule commit reachable from
   its remote; `.codex*` local artifacts and alternate pnpm metadata are ignored
   and not tracked;
7. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell, and packaged Electron gates; the tag-triggered Release job
   produces all platform archives, sidecars, and `SHA256SUMS`. npm publication is
   left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.89`.

## v0.7.88 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.88`. This release is
prepared for the `v0.7.88` tag and GitHub Release; npm publication remains a
separate manual operator step. It includes every change after `v0.7.87`:

- Actor settlement convergence v2: mutation order, process-local queue
  dequeue, writer eligibility, cancellable pre-commit work, canonical
  replacement, and serialized maintenance are distinct durability phases;
  capability negotiation exposes `actorSettlementConvergence:2`;
- bounded startup/resume work and the CLI startup dependency audit, including
  deferred Anthropic SDK, image, LSP, TypeScript, and extension dependencies;
- bounded guardrail classifier-reason diagnostics and REPL dismissal of stale
  learning-recovery notices after a query is submitted;
- GLM-5.3 as the default for `zhipu-coding`, `zai-coding`, and `ark-coding`,
  with `glm-5.2` retained and Ark's `glm-latest` alias preserved; exact wire
  IDs remain `glm-5.3` / `glm-5.2`, and `off` / `none` lowers to `low` for the
  always-thinking GLM-5.3 route;
- synchronized all current documentation, public SDK guides, `kodax_manual`,
  the `docs/features` submodule, known-issue totals, and regression guides.

The Actor controller, Runtime/storage, startup/resume, provider registry and
capability metadata, REPL, and bundle-boundary changes are intentional system
code changes, not test-only or release-process changes. The shell/sandbox
contracts were not changed by the release preparation work; their existing
regression gates remain mandatory. Issue 256's remaining Worker owner-lease
boundary remains open after v0.7.88 and receives no replacement target here.

Before tagging, all of the following must be true:

1. all package versions, `CHANGELOG.md`, README/README_CN, PRD/HLD/DD/ADR,
   feature tracker, known-issue record, public docs, this checklist,
   `docs/features`, and `kodax_manual` agree on v0.7.88;
2. focused tests cover GLM-5.3/5.2 availability, exact wire IDs, GLM
   `off`/`none` lowering, lazy heavy imports, REPL recovery dismissal, and
   Actor settlement convergence;
3. the exact commit passes the deterministic gate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

4. the packed `kodax-ai-kodax-0.7.88.tgz` is inspected and smoke-installed
   into an empty consumer for the root package and all 12 SDK subpaths;
5. the human checks in
   `docs/test-guides/ISSUE_292_v0.7.88_REGRESSION_GUIDE.md` and
   `docs/test-guides/ISSUE_GLM53_v0.7.88_REGRESSION_GUIDE.md` pass;
6. root and `docs/features` are clean, with the submodule commit reachable
   from its remote; `.codex*` local artifacts are ignored and not tracked;
7. GitHub CI is green for the exact commit on Node 20/22, Unix Runtime,
   Windows Shell Contract, and packaged Electron jobs;
8. the tag-triggered Release workflow is green and publishes all expected
   archives, checksums, sidecars, and `SHA256SUMS`. npm publication is left to
   the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.88`.

## v0.7.87 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.87`. This release is
prepared for the `v0.7.87` tag and GitHub Release; npm publication remains a
separate manual operator step. It includes every commit after `v0.7.86`:

- GLM-5.3 capability, cost, context, output, and reasoning metadata for the
  public Zhipu and both Coding Plan aliases;
- `zhipu-coding` defaults to `glm-5.3` while retaining `glm-5.2` as an explicit
  rollback route;
- `zai-coding` defaults to `glm-5.2` while retaining `glm-5.3` for accounts
  granted overseas Coding Plan access;
- Coding Plan sends `glm-5.3` / `glm-5.2` verbatim, removing the invalid
  synthetic `[1m]` suffix;
- GLM-5.3 maps none/minimal/light/low to low, medium/high to high, and
  xhigh/max/ultra to max; `off` / `none` becomes enabled low-effort thinking
  because the upstream model does not support disabling thought. REPL controls
  hide the impossible off rung and report legacy saved intent as `off->low`;
- synchronized README/README_CN, package guide, PRD/HLD/DD/ADR, feature and
  issue records, public documentation, release checklist, feature-design
  submodule, regression guide, and `kodax_manual` content.

The provider registry, capability metadata, reasoning normalization, and
Anthropic/OpenAI-compatible serializers are intentional `packages/llm` system-
code changes, not test-only or release-process changes. Issue 256's remaining
Worker owner-lease boundary is not included and remains Open after v0.7.87;
this release assigns no replacement target.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, public SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.87 contract;
2. focused provider tests prove both models remain selectable, exact wire IDs
   contain no `[1m]` suffix, and GLM-5.3 off/none lowers to low for both
   Anthropic- and OpenAI-compatible transports;
3. minimal live probes confirm `zhipu-coding/glm-5.3`,
   `zhipu-coding/glm-5.2`, and `zai-coding/glm-5.2`; a
   `zai-coding/glm-5.3` 1220 response is recorded as account entitlement rather
   than model-ID failure;
4. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
5. the exact release commit passes the deterministic gate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

6. the exact `kodax-ai-kodax-0.7.87.tgz` is hashed, inspected, and installed
   into an empty consumer that imports the root plus all 12 SDK subpaths;
7. the human checks in
   `docs/test-guides/ISSUE_GLM53_v0.7.87_REGRESSION_GUIDE.md` pass;
8. GitHub `CI` is green for the exact commit on Node 20/22, Unix Runtime
   socket, Windows Shell Contract, and packaged Electron jobs;
9. the tag-triggered release workflow is green and the GitHub Release contains
   all five archives, their five `.sha256` files, and `SHA256SUMS`. npm
   publication is left to the maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.87`.

## v0.7.86 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry must be version `0.7.86`. This release is
prepared for the `v0.7.86` tag and GitHub Release; npm publication remains a
separate manual operator step. It is a non-Feature hardening release and
includes all commits after `v0.7.85`, including:

- atomic recovery of abandoned inline Runtime owner fences (Issue 291), with
  retryable close failures and fail-closed handling for ambiguous owners;
- process-start identities in Runtime owner records and learning-file locks,
  preventing PID reuse from preserving stale ownership;
- Windows sandbox lifecycle attestation, termination-proof-before-recovery,
  durable ACL owner markers, cross-profile recovery locking, and no-replay
  behavior when a Shell effect is not proven drained;
- Windows workspace Shell execution now preserves the case-insensitive
  `PATH`/`Path` environment contract, derives bounded read grants from the
  final shell PATH and executable, and carries quoted `cmd.exe` arguments
  through both broker layers without re-parsing them;
- exact Windows workspace, Agent Home, additional-filesystem, toolchain, and
  network policies now form a cross-process policy group. Compatible owners
  join without global ACL recovery and only the last owner performs recovery;
  incompatible policy or pre-start infrastructure failures return to the
  already-authorized normal permission path, while started/unknown commands
  are never replayed. Runtime sandbox capability v3 fences older daemon policy
  revisions;
- filesystem-effect coordinator handoff waits through the lock protocol's
  30-second stale-owner proof window, while incompatible effect categories
  retain the one-second fail-closed admission boundary;
- POSIX workspace-session safety latching, so an unconfirmed process-tree or
  cleanup failure blocks replacement sandbox sessions instead of allowing a
  stale owner to race a new one. Fresh `KODAX_HOME` policy roots are initialized
  before policy identity capture, concrete admission waits only for its
  workspace-local warm-up within the Shell abort/deadline, and failed lease
  cleanup retires the invalid cached session;
- explicit aggregation of spawn, lease-release, and sandbox-cleanup failures,
  with lifecycle safety diagnostics and retained recovery evidence;
- packaged Electron sandbox probes and regression coverage for all of the above.

These include intentional Runtime, agent, coding, and sandbox system-code
changes; they are not test-only or release-process changes. Issue 256 remains
Open: the Worker owner-lease portion needed to prove descendant closure after
an intermediate parent exits is not included in this release and is explicitly
rescheduled to `v0.7.87`.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, public SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.86 contract;
2. no incomplete Feature or known High release blocker is presented as
   shipped; Issue 256 remains explicitly Open and outside this release scope;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. the exact release commit passes the deterministic gate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused checks pass for Issue 291, Windows sandbox lifecycle/ACL behavior,
   Runtime owner recovery, process-start identity locks, `kodax_manual`, and
   the packaged Electron fixture;
6. the exact `kodax-ai-kodax-0.7.86.tgz` is hashed, inspected, and installed
   into an empty consumer that imports the root plus all 12 SDK subpaths;
7. GitHub `CI` is green for the exact commit on Node 20/22, Unix Runtime
   socket, Windows Shell Contract, and packaged Electron jobs;
8. the tag-triggered release workflow is green and the GitHub Release contains
   all five archives plus `SHA256SUMS`. npm publication is left to the
   maintainer.

Only after these gates pass may the exact commit be tagged `v0.7.86`.

## v0.7.85 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.85`. This release is
prepared for the `v0.7.85` tag and GitHub Release; npm publication remains a
separate manual operator step. The release includes all commits after
`v0.7.84`, including the following Feature and system-code scope:

- `FEATURE_289`: bounded Memory review draining, pipeline observability,
  startup/turn-end recovery, and the `memory doctor` surface;
- `FEATURE_290`: governed lesson/verdict production, `failedWithLesson`
  admission, and review safety boundaries;
- `FEATURE_291`: Session-scoped Runtime Event Journals, scoped replay cursors,
  A2A Session binding, and `sessionEventJournal:1` daemon negotiation;
- `FEATURE_292`: conversation-first Memory management, governed explicit
  remember/forget/recall/correction/decision handling, and the additive
  `MemoryManagementAgent` SDK facade;
- system-code fixes for Actor settlement convergence (Issue 282), Agent Home
  and learned-root guardrails (Issues 285/286), terminal Run startup replay
  avoidance (Issue 287), idle repo-intelligence Worker retirement (Issue 288),
  Windows sandbox/ACL containment, custom-provider completion, and their tests.

These are intentional runtime, agent, coding, REPL, SDK, and sandbox changes;
they are not test-only or release-process changes. Issue 256 remains Open: the
Worker owner-lease portion needed to prove descendant closure after an
intermediate parent exits is not included in this release and is explicitly
scheduled for `v0.7.86`.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, public SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.85 contract;
2. no incomplete Feature or known High release blocker is presented as
   shipped; Issue 256 remains explicitly Open and outside this release scope;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. the exact release commit passes the deterministic gate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused checks pass for F289/F290/F291/F292, Issues 282/287/288, the
   `kodax_manual` registry, Runtime session events, memory SDK, Agent Home
   guardrails, and repo-intelligence worker lifecycle;
6. the exact `kodax-ai-kodax-0.7.85.tgz` is hashed, inspected, and installed
   into an empty consumer that imports the root plus all 12 SDK subpaths.
   Runtime, semantic, sandbox, constructed-handler sidecars, provider
   capabilities, and built-in Skills must be present;
7. any benchmark/evaluation evidence follows
   `benchmark/EVAL_GUIDELINES.md` and remains supporting evidence rather than
   replacing correctness gates;
8. GitHub `CI` is green for the exact commit on Node 20/22, Unix Runtime
   socket, Windows Shell Contract, and packaged Electron jobs;
9. a manual `release.yml` `workflow_dispatch` with `target=all` is green
   before tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.85`. The tag-triggered
    workflow must finish green and the GitHub Release must contain all five
    archives plus `SHA256SUMS`. npm publication is left to the maintainer.

## v0.7.84 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.84`. This release is
prepared for the `v0.7.84` tag and GitHub Release; npm publication remains a
separate manual operator step. Its scope is a non-Feature Actor
settlement-recovery hardening patch for Issue 282:

- Agent progress persistence is bounded to one in-flight durable projection
  plus one latest replacement, so terminal settlement is not delayed by an
  unbounded progress backlog;
- a same-owner Stop can reconcile a late Actor snapshot after an unknown
  durability outcome, validate the owner fence, quiesce remaining turns, and
  retry repair;
- Promise terminal facts remain authoritative over fallback callbacks after
  repair, while foreign owners, missing snapshots, and persistent storage
  failures remain fail-closed;
- no-op quiescence avoids an unnecessary Session rewrite. These are intentional
  runtime system-code fixes, not a new Feature release.

Issue 256's Worker owner-lease portion remains scheduled for `v0.7.85` and
`FEATURE_287` remains planned for `v0.7.93`; neither is represented as shipped
by this release.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.84 contract;
2. no incomplete Feature or known High release blocker is presented as shipped;
   Issue 256 retains its v0.7.85 Worker owner-lease disposition;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact release
   commit:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused Issue 282 regression checks pass for the Agent controller, Actor
   runtime, SDK Stop/recovery paths, and `kodax_manual` registry;
6. the exact publish-shaped `kodax-ai-kodax-0.7.84.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;
7. any performance evidence follows `benchmark/EVAL_GUIDELINES.md` and is
   supporting evidence, not a substitute for correctness gates;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.84`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned manual step after
    the audited bytes are approved.

## v0.7.83 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.83`. This release is
prepared for the `v0.7.83` tag and GitHub Release; npm publication remains a
separate manual operator step. Its scope is a non-Feature Windows daemon
containment hardening patch:

- a new Windows daemon is created suspended, assigned to a kill-on-close Job
  Object before resume/user code, and watched by an out-of-Job supervisor until
  Job accounting reports zero active processes;
- `waitForRuntimeDaemonShutdown()` requires the exact durable cleanup outcome,
  daemon exit, and containment-supervisor exit; `daemonShutdownVerification:1`
  advertises this contract and CLI stop waits on the same boundary;
- legacy daemons without Job containment are not reported as verified and are
  not silently upgraded in place; explicit stop/relaunch is required before a
  host requires the capability;
- the review-found Job-assignment failure path terminates and waits for a
  still-suspended process before closing handles, preventing an uncontained
  orphan; this is an intentional runtime system-code fix;
- containment allows final cleanup to retire incomplete current-owner child
  records without redundant per-child synchronous exit hooks or repeated tree
  scans. The Worker owner-lease portion of Issue 256 remains scheduled for
  `v0.7.84`; `FEATURE_287` remains planned for `v0.7.93`.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.83 contract;
2. no incomplete Feature or known High release blocker is presented as shipped;
   Issue 256 retains its v0.7.84 Worker owner-lease disposition;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact release
   commit:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused verification covers Windows Job assignment before resume, supervisor
   exit after Job emptiness, exact shutdown verification, legacy-daemon refusal,
   managed-child containment pruning, CLI stop, and SDK upgrade behavior;
6. the exact publish-shaped `kodax-ai-kodax-0.7.83.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;
   Local `--pack-only` audit evidence: SHA-256
   `B4988DAD1B714A0C984B95E8BFA894E60FE6663A730486A26C340E32A5B1D71A`;
   consumer import evidence: root plus all 12 SDK subpaths.
7. any performance evidence follows `benchmark/EVAL_GUIDELINES.md` and is
   supporting evidence, not a substitute for correctness gates;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.83`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned manual step after
    the audited bytes are approved.

## v0.7.82 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.82`. This release is
prepared for the `v0.7.82` tag and GitHub Release; npm publication remains a
separate manual operator step. Its scope is a non-Feature runtime-causality
patch:

- unfiltered daemon discovery composes the active MCP and lease-scoped Host Tool
  snapshots as live/complete data; an explicit `server` filter selects only its
  source, and a legacy provider is uncapped then reported incomplete/unknown;
- an observed managed Run Stop cooperatively fences later Provider recovery and
  continuation, Runner guardrail/tool dispatch, and Run-admitted Actor work;
  trusted Stop/Abort is classified before credential redaction without changing
  a genuine completion or an independent failure;
- `runtime.runs.submitInput()` resolves its admitted authoritative Run before
  reading mutable Session history, avoiding transient `data_changed` during
  active interrupt and after-turn admission while preserving predecessor
  settlement and exact-operation idempotency.

`FEATURE_287` remains planned for `v0.7.93`; no incomplete Feature is
represented as shipped. Issue 256 remains scheduled for `v0.7.84` and is not a
v0.7.82 gate.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, known-issue record, this checklist, SDK/package guides,
   `docs/features`, and `kodax_manual` agree on the v0.7.82 contract;
2. no incomplete Feature or known High release blocker is presented as shipped;
   FEATURE_287 and Issue 256 retain the explicit dispositions above;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact release
   commit:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused verification covers MCP/Host Tool source filtering and legacy
   discovery truthfulness; managed Stop versus completion/independent-failure
   races and trusted Abort redaction; and active interrupt/after-turn admission,
   predecessor settlement, and exact-operation idempotency;
6. the exact publish-shaped `kodax-ai-kodax-0.7.82.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. The Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;

   Local `--pack-only` audit evidence: SHA-256
   `3530757F8B4A7084C056E2749BB6025904060D0E0A201715093EA337179E1C6D`;
   consumer import evidence: root plus all 12 SDK subpaths.
7. any performance evidence from `npm run bench:session-cold-open` follows
   `benchmark/EVAL_GUIDELINES.md` and is supporting evidence, not a substitute
   for correctness gates or a task-quality claim;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.82`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned
    `node scripts/release.mjs` step after the audited bytes are approved.

## v0.7.81 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.81`. This release is
prepared for the `v0.7.81` tag and GitHub Release; npm publication remains a
separate manual operator step. Its scope is a non-Feature runtime-integrity
patch:

- a Runtime-owned Session saves each accepted active-Run interrupt prompt as
  its own canonical user entry before publishing delivery;
- `RuntimeInterruptInputStatus` and every newly durable
  `run.input.delivered` item expose the exact physical Session-lineage `entryId`;
  a multi-input safe-boundary drain keeps every user prompt separate and maps
  each queue id to its own entry;
- required persistence, canonical-provenance ambiguity, or a missing entry
  reference fails delivery closed before a delivered status or durable event can
  be emitted; a newly recorded reference survives replay, Session compaction,
  and Runtime restart, while legacy records remain readable without `entryId`.

`FEATURE_287` was rescheduled from `v0.7.81` to `v0.7.88` before this cut, so no
incomplete feature is represented as shipped. Issue 256 remains scheduled for
`v0.7.84` and is not a v0.7.81 gate.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature
   tracker, this checklist, SDK/package guides, `docs/features`, and
   `kodax_manual` agree on the v0.7.81 contract;
2. no incomplete feature or known High release blocker is presented as shipped;
   FEATURE_287 has the explicit v0.7.88 disposition above and Issue 256 is not
   a v0.7.81 gate;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact release
   commit:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused verification covers a two-input active-Run interrupt batch, exact
   `entryId` correlation in Run status and `run.input.delivered`, storage
   failure before delivery publication, and the same reference after event
   replay, Session compaction, and Runtime restart;
6. the exact publish-shaped `kodax-ai-kodax-0.7.81.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. The Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;

   Local `--pack-only` audit evidence: SHA-256
   `07D746D19834D9C07DF1F4E4C345840485263E04EA9BDCD7D0595E49BEE66A13`;
   consumer import evidence: root plus all 12 SDK subpaths.
7. any performance evidence from `npm run bench:session-cold-open` follows
   `benchmark/EVAL_GUIDELINES.md` and is recorded as supporting evidence, not a
   substitute for correctness gates or a task-quality claim;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.81`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned
    `node scripts/release.mjs` step after the audited bytes are approved.

## v0.7.80 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.80`. This release is
prepared for the `v0.7.80` tag and GitHub Release; npm publication remains a
separate manual operator step. Its scope is:

- the CLI honors `worker.configuredA2A` in `~/.kodax/config.json`: the embedded
  Runtime becomes Worker-hosted and loads the configured A2A plane inside the
  Worker owner, so configured outbound Agents appear as `external:<name>` and
  can be dispatched with `spawn_agent`. The mode rejects configured MCP servers
  or Extensions (they cannot cross the Worker boundary); Worker-hosted embedded
  CLI sessions also reduce run options to the JSON-safe wire DTO exactly like
  daemon mode instead of crashing with `RuntimeTransportBoundaryError`;
- a structured `RunnerIterationLimitError` failure carrying the last legal
  transcript, plus a 500-iteration per-invocation panic fuse for one
  uninterrupted managed tool loop that resets on every idle-yield resume while
  the managed-task idle-yield lifecycle stays unbounded;
- Issue 275 Auto permission fix: ordinary search scopes, directory and Git
  reads, and trusted tool side-effect metadata stay on the deterministic read
  path, GET-only `web_fetch` is a network read, and a
  `max_tokens`-truncated classifier retry uses a 1024-token output budget;
- managed-run repetition-loop prevention with bounded managed-run/runtime
  context projections, stall detection, and verifier-recorder/LLM-judge
  convergence, restoring parallel review and tightening parallel delegation
  guidance.

FEATURE_278/279/282/283/285 were explicitly rescheduled to `v0.7.85` on
2026-08-04 per the
[roadmap reschedule](FEATURE_LIST.md#2026-08-04-v0780-roadmap-reschedule);
v0.7.80 is a debug/patch slot and none of the items above claim a feature
outcome. Issue 256 remains scheduled for `v0.7.84` and is not a v0.7.80 gate;
Issue 275 was resolved in this release.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature and
   issue trackers, this checklist, SDK/package guides, configuration examples,
   and `kodax_manual` agree on the 0.7.80 behavior;
2. no incomplete feature or known High release blocker is presented as shipped;
   FEATURE_278/279/282/283/285 have the explicit v0.7.85 disposition above, and
   Issue 256 is not a v0.7.80 gate;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact release
   commit:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused human verification covers
   [`ISSUE_243_v0.7.79_REGRESSION_GUIDE.md`](test-guides/ISSUE_243_v0.7.79_REGRESSION_GUIDE.md)
   (configured A2A in embedded/Worker/daemon modes, now including the CLI
   `worker.configuredA2A` opt-in) and
   [`ISSUE_274_v0.7.79_REGRESSION_GUIDE.md`](test-guides/ISSUE_274_v0.7.79_REGRESSION_GUIDE.md),
   plus standalone `--version`, exactly-one-command execution, an Auto[LLM]
   read-heavy session (Issue 275), and a managed task that completes across
   idle-yield child completions without repetition or a panic-fuse exit;
6. the exact publish-shaped `kodax-ai-kodax-0.7.80.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. The Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;

   Local `--pack-only` audit evidence: SHA-256
   `DF73C5256044043F16727688C9283D2596E2914A40789AEA1E3D8BC3EF58156A`.
7. any performance evidence from `npm run bench:session-cold-open` follows
   `benchmark/EVAL_GUIDELINES.md` and is recorded as supporting evidence, not a
   substitute for correctness gates or a task-quality claim;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.80`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned
    `node scripts/release.mjs` step after the audited bytes are approved.

## v0.7.79 release preparation

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.79`. v0.7.79 was tagged at
commit `bbdc12c0` on 2026-08-04 after the push CI run and the manual
`target=all` release run were green, and the audited bytes were published to
npm. The prepared scope below remains the record of that release gate:

- FEATURE_281 explicit configured-A2A network authorization, including the
  Worker-hosted configured plane and independent default-deny permissions for
  private addresses and non-loopback plaintext HTTP;
- authoritative Runtime Session status, bounded read-only diagnostics,
  byte-preserving bundle export, strict transcript/history observation, and
  cold-Session capture/location/materialization reuse;
- immutable ordinary-conversation projection through standalone
  `readConversationHistory()` and Runtime `sessions.conversation*`, with only
  provenance/topology-proven copies folded and ambiguity retained;
- bounded text/reasoning event coalescing with
  `runtimeEventCoalescing:1` capability negotiation and idle-only daemon
  upgrade;
- standalone/bundled child-process, Session-ID, shell-probe, sidecar-layout,
  Windows command-path, Actor admission, and lineage-reconciliation hardening
  recorded in the v0.7.79 changelog, including explicit `unknown` cleanup
  outcomes instead of false success;
- OpenAI-compatible `maxOutputTokensField`, corrected DeepSeek V4 Flash/Pro
  reasoning profiles, text-only capability metadata, and current cost rates;
- first-run credential guidance, MCP environment-reference expansion, and
  protected Windows global-install ASRT runner preparation.

FEATURE_280 was explicitly rescheduled to `v0.7.81` on 2026-08-03, then to
`v0.7.86` on 2026-08-04 per the
[roadmap reschedule](FEATURE_LIST.md#2026-08-04-v0780-roadmap-reschedule);
none of the items above claim its cache-stable prompt/tool-surface outcome.
`docs/features/v0.7.79.md`, `FEATURE_LIST.md`, the README/README_CN release
notes, and this checklist were updated together with that decision.

Issue 256 was explicitly rescheduled to `v0.7.84` on 2026-08-04 and is not a
v0.7.79 release blocker. Identity-checked Windows process snapshots prevent
PID-reuse mis-kills and expose observable uncertainty, but they cannot prove
descendant closure after an intermediate parent exits. The v0.7.84 resolution
requires spawn-time Job Object containment plus an independently invalidatable
Worker owner lease; post-spawn assignment or a bare-PID fallback does not
satisfy that gate. `docs/features/v0.7.79.md`, `KNOWN_ISSUES.md`, this
checklist, and the README/README_CN release notes were updated together with
that decision.

Before tagging, all of the following must be true:

1. version metadata, changelog, README/README_CN, PRD/HLD/DD/ADR, feature and
   issue trackers, this checklist, SDK/package guides, configuration examples,
   and `kodax_manual` agree on the 0.7.79 behavior;
2. FEATURE_280 and Issue 256 have the explicit dispositions described above, and
   no incomplete feature or known High release blocker is presented as shipped;
3. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
4. a clean-install-equivalent deterministic gate passes on the exact candidate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

5. focused human verification covers
   [`FEATURE_281_v0.7.79_TEST_GUIDE.md`](test-guides/FEATURE_281_v0.7.79_TEST_GUIDE.md)
   and
   [`ISSUE_243_v0.7.79_REGRESSION_GUIDE.md`](test-guides/ISSUE_243_v0.7.79_REGRESSION_GUIDE.md),
   plus standalone `--version`, exactly-one-command execution, configured A2A
   list/call, Session status/diagnostic/export/ordinary-conversation reads, and
   cancelled child cleanup. The v0.7.84 release gate separately requires
   Windows verification of descendant containment when an intermediate parent
   exits (Issue 256);
6. the exact publish-shaped `kodax-ai-kodax-0.7.79.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths. The Runtime, semantic, sandbox, and constructed-handler sidecars,
   provider capabilities, and built-in Skills must be present;
7. any performance evidence from `npm run bench:session-cold-open` follows
   `benchmark/EVAL_GUIDELINES.md` and is recorded as supporting evidence, not a
   substitute for correctness gates or a task-quality claim;
8. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
9. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
10. only then is that exact commit tagged `v0.7.79`. The tag-triggered workflow
    must finish green and the GitHub Release must contain all five archives plus
    `SHA256SUMS`. npm publication remains the maintainer-owned
    `node scripts/release.mjs` step after the audited bytes are approved.

## v0.7.78 release verification

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.78`. The release contains:

- FEATURE_263 evidence-gated background Skill learning: Memory-first review,
  immutable project-scoped canaries, canonical record-gated discovery,
  exact-revision outcome attribution, and Learning Center control;
- FEATURE_276 complete first-run split-configuration setup without overwriting
  existing core/MCP/Extensions/A2A configuration or collecting secrets;
- FEATURE_277 intent-aligned Auto[LLM] permission behavior, bounded
  classifier retry/Accept-edits fallback, optional ASRT containment, explicit
  `/sandbox` diagnostics, and the standalone `/sandbox` SDK subpath;
- Runtime Actor ownership, daemon lifecycle, integration resilience, and
  packaged shell/sandbox hardening recorded in the v0.7.78 changelog;
- release-candidate closure for Skill promotion, Edit/Plan Skill admission,
  governed AMA Memory intent, unbounded Workflow Actor polling, and the
  `runtimeAutoModeGuardrail` v4 non-persistent fallback contract.

The release must be cut from one integrated commit after concurrent fix tasks
have landed. Evidence produced against an earlier working tree is preliminary
and must not be reused as the final release decision.

Before tagging, all of the following must be true:

1. both the root repository and `docs/features` submodule are clean, and the
   parent points to a submodule commit reachable from its remote;
2. a clean-install-equivalent deterministic gate passes on the exact candidate:

   ```bash
   npm ci
   npm run config:templates:check
   npm run build:packages
   npm run build:bundle
   npm run build:dts
   npm run test:full
   npm run test:electron-daemon:built
   node scripts/release.mjs --pack-only
   ```

3. the exact publish-shaped `kodax-ai-kodax-0.7.78.tgz` is hashed, inspected,
   and installed into an empty consumer that imports the root plus all 12 SDK
   subpaths; `/sandbox` declarations and
   `dist/sandbox-workspace-session.js` must be present;
4. FEATURE_263's preregistered paid semantic gate runs only after explicit
   owner authorization. Frozen revision `f263-v0.7.78.4` uses a four-call
   reviewer pilot, an inclusive 54-cell safety panel, and a 24-cell blinded
   downstream comparison. Its ceiling is 78 calls, 850,000 tokens, estimated
   `$0.78-$7.80`, and a hard `$10` external-spend cap. Raw output and blind
   main-session review stay outside the repository as required by
   `benchmark/EVAL_GUIDELINES.md`; the owner records the final ship decision.
   The entry point is `tests/feature-263-learning-release.eval.ts`;
5. FEATURE_277's required classifier semantic eval has a frozen experiment
   revision `f277-v0.7.78.4`, production-byte fixtures, budgets, raw dump, and
   blind review contract before any provider call. It uses a four-call pilot
   and an inclusive 60-cell panel with a 300,000-token ceiling, estimated
   `$0.60-$6.00`, and hard `$6` external-spend cap. Existing v0.7.33/v0.7.73
   evals are regression evidence, not a substitute for the v0.7.78 permission
   policy. The entry point is
   `tests/feature-277-permission-policy.eval.ts`;
6. GitHub `CI` is green for the exact commit on Node 20/22, the Unix Runtime
   socket job, Windows Shell Contract, and packaged Electron;
7. a manual `release.yml` `workflow_dispatch` for `target=all` is green before
   tagging, proving all five binary targets without creating a release;
8. only then is that exact commit tagged `v0.7.78`. The tag-triggered workflow
   must finish green and the GitHub Release must contain all five archives plus
   `SHA256SUMS`.

npm publication is deliberately outside this checklist's automated actions.
The maintainer publishes the already audited bytes with:

```bash
node scripts/release.mjs
```

Use `--otp=<code>` when npm 2FA requires it. Do not use bare `npm publish`;
the development manifest intentionally remains `private: true`.

The human verification guides are
[`FEATURE_263_v0.7.78_TEST_GUIDE.md`](test-guides/FEATURE_263_v0.7.78_TEST_GUIDE.md),
[`FEATURE_276_v0.7.78_TEST_GUIDE.md`](test-guides/FEATURE_276_v0.7.78_TEST_GUIDE.md),
and
[`FEATURE_277_v0.7.78_TEST_GUIDE.md`](test-guides/FEATURE_277_v0.7.78_TEST_GUIDE.md).

## v0.7.77 release verification

Release state: the root package, all four workspace packages, and every
`package-lock.json` workspace entry are version `0.7.77`. The candidate adds
FEATURE_274 pattern-aware adaptive AMA, FEATURE_275 governed event-triggered
memory intervention, the public 1M `kimi-k3` route, prompt-cache diagnostics,
Runtime interrupt/default-model reliability fixes, and the final child-runtime
cache/context identity and Actor capability hardening. Release hardening also
adds the host-configurable Shell Execution Contract, compaction-safe
request-only managed context, stable logical-context Provider cache affinity,
official Codex/Gemini CLI cache-usage preservation, ACP/native-CLI session
isolation with restartable pseudo transports and fail-closed process exits, and
terminal/schema/memory integrity fixes.

The version was tagged, released on GitHub, and published to npm on
2026-07-27. Its completed pre-tag gates were:

1. the deterministic local gate and exact tarball audit pass from a clean
   install;
2. the candidate commit's GitHub `CI` workflow is green for Node 20, Node 22,
   the Unix Runtime socket gate, the dedicated Windows Shell Contract gate,
   and packaged Electron on Windows;
3. the `docs/features` submodule points at the reviewed v0.7.77 design commit
   and both repositories are clean;
4. the preregistered F274/F275 paid evaluation is run only after explicit owner
   authorization and a frozen pre-call manifest, the main-session review is
   recorded, and the owner makes the joint ship decision. This gate completed
   on 2026-07-27 with a joint `SHIP` decision.

No task-effect improvement is claimed from deterministic tests or the bounded
release pilots.

Run the same deterministic shape as GitHub CI, followed by the exact package
inspection:

```bash
npm ci
npm run config:templates:check
npm run build:packages
npm run build:bundle
npm run build:dts
npm run test:full
node scripts/release.mjs --pack-only
```

`--pack-only` runs the production build, temporarily applies the publishable
`private: false` metadata, creates the exact candidate archive, audits the
bundled Sidecar prompt and budget bridge, and restores the development
manifest. Use `kodax-ai-kodax-0.7.77.tgz` for consumer validation; a real npm
publication sends those same audited bytes.

Final local candidate evidence on 2026-07-27: the clean-install template,
package build, bundle, declaration, fast/unit/contract/system, packaged
Electron, and exact tarball audit gates passed. The final audited
`kodax-ai-kodax-0.7.77.tgz` is 4,144,186 bytes with SHA-256
`E30B447059F1C237B81E5896E51698D3FFD7987A8C5E1CF15F9F2354C846F63C`.
It was produced by `node scripts/release.mjs --pack-only`, including the
production build and exact Sidecar archive audit. Archive-level declaration
inspection confirmed `promptCacheKey`, `promptCacheAffinityHash`, and optional
cache read/write fields; production bundles retain the Kimi/OpenAI affinity and
Codex/Gemini cache-usage parser wire fields. The final release-evidence commit
passed Node 20, Node 22 (including the Unix Runtime socket gate), the dedicated
Windows Shell Contract job, and packaged Electron before tagging.

For a focused v0.7.77 rerun:

```bash
npx vitest run \
  benchmark/datasets/feature-274/experiment-contract.test.ts \
  benchmark/datasets/feature-275/experiment-contract.test.ts \
  packages/agent/src/experimental-memory/memory-agent.test.ts \
  packages/coding/src/memory/intervention-selector.test.ts \
  packages/coding/src/orchestration/pattern-catalog.test.ts \
  packages/coding/src/orchestration/pattern-strategy.test.ts \
  packages/coding/src/orchestration/pattern-trace.test.ts \
  packages/coding/src/agent-runtime/run-substrate.memory-intervention.test.ts \
  packages/coding/src/agent-runtime/run-substrate.terminal-interrupt.test.ts \
  packages/coding/src/child-executor.test.ts \
  packages/coding/src/orchestration/pattern-result.test.ts \
  packages/coding/src/shell-execution/contract.test.ts \
  packages/coding/src/shell-execution/environment.test.ts \
  packages/coding/src/shell-execution/resolver.test.ts \
  packages/coding/src/agent-runtime/prompt-cache-affinity.test.ts \
  packages/coding/src/agent-runtime/recursive-actor-integration.test.ts \
  packages/coding/src/agent-runtime/__contract-tests__/cap-071-non-streaming-fallback.contract.test.ts \
  packages/coding/src/agent-runtime/tool-execution-context.test.ts \
  packages/coding/src/task-engine/runner-driven.compaction-context.test.ts \
  packages/coding/src/task-engine/_internal/managed-task/llm-adapter.cache-affinity.test.ts \
  packages/coding/src/tools/bash.test.ts \
  packages/coding/src/workflows/structured-output.test.ts \
  packages/coding/src/self-knowledge/registry.test.ts \
  packages/coding/src/tools/manual.test.ts \
  packages/llm/src/providers/anthropic-message-serialization.test.ts \
  packages/llm/src/providers/openai-reasoning-capability.test.ts \
  packages/llm/src/providers/image-serialization.test.ts \
  packages/llm/src/cli-events/codex-parser.test.ts \
  packages/llm/src/cli-events/gemini-parser.test.ts \
  packages/llm/src/cli-events/executor.test.ts \
  packages/llm/src/cli-events/acp-client.test.ts \
  packages/llm/src/cli-events/pseudo-acp-server.test.ts \
  packages/llm/src/providers/acp-base.test.ts \
  packages/llm/src/providers/runtime-registry.test.ts \
  src/runtime-daemon/process.test.ts \
  src/runtime-permission-scope.test.ts \
  src/sdk-runtime.test.ts
```

The real concurrent-owner readiness boundary is covered separately:

```bash
npx vitest run src/kodax_cli.daemon-smoke.test.ts \
  -t "does not become ready before initial A2A reconciliation completes"
```

The focused human/host contracts are
[`ISSUE_212_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_212_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_213_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_213_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_214_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_214_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_215_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_215_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_216_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_216_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_217_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_217_v0.7.77_REGRESSION_GUIDE.md),
[`ISSUE_218_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_218_v0.7.77_REGRESSION_GUIDE.md),
and
[`ISSUE_219_v0.7.77_REGRESSION_GUIDE.md`](test-guides/ISSUE_219_v0.7.77_REGRESSION_GUIDE.md).

The paid runners require explicit authorization in addition to available
credentials and persist resumable raw cells outside the repository. The frozen
release runs completed against clean commit
`25d5521e3eadc20ff1da2bd69d171736724bbcba`:

- F274 `f274-v0.7.77.6`: 96 Layer 2 calls and 40 Layer 3 calls, 820,432 tokens,
  estimated `$0.02122291`; blinded recommendation `recommend-ship`.
- F275 `f275-v0.7.77.3`: 16 pilot calls, 7,113 tokens, estimated
  `$0.00022152`; blinded recommendation `recommend-ship`.
- Joint decision: `SHIP` deterministic F274/F275 behavior. F275 semantic
  selection remains experimental/host opt-in; the 144-call validation is not
  run because v0.7.77 makes no semantic default-on or task-effect claim.

Raw outputs and blinded reviews remain under the OS temp directory specified
by `benchmark/EVAL_GUIDELINES.md`, never in the repository.
The immutable review bindings and post-review count corrections are recorded
in `%TEMP%/kodax-eval-dumps/v0.7.77-review-integrity-addendum.json` (SHA-256
`7600C403CAF159B65528FDFCA01FF51ACFA33F3B806A47BDD00F072957E0EBF9`);
the original blinded review files were not rewritten.

With the relevant live credentials configured, the provider and cache probes
are optional operator checks:

```powershell
$env:KODAX_INTEGRATION_TEST = '1'
npm run test:integration -- packages/llm/src/providers/kimi-wire.integration.test.ts
npm run probe:prompt-cache
```

On Windows, after a successful build, run the packaged Electron boundary:

```bash
npm run test:electron-daemon:built
```

Packaged KodaX Space validation remains a non-blocking product follow-up. Install
the exact generated tarball and run
[`ISSUE_205_v0.7.75_REGRESSION_GUIDE.md`](test-guides/ISSUE_205_v0.7.75_REGRESSION_GUIDE.md)
on Windows 10 and Windows 11, recording the Space build, OS build, tarball hash,
tester, date, and outcome. Automated output must not pre-fill the human result.

After every gate above was satisfied, the complete candidate was tagged
`v0.7.77`; the five-platform GitHub Release workflow built its binaries. npm
publication was completed separately by the maintainer.

## Automated release (CI)

### Trigger paths

1. **Push a `v*` tag** → `release.yml` builds all 5 targets, creates a GitHub
   Release, and uploads archives + SHA256SUMS.

   ```bash
   # 1. Bump version in root package.json (and sync workspaces)
   # 2. Commit, then:
   git tag v<version>
   git push --tags
   ```

   Release notes are auto-generated from `git log <prev-tag>..<this-tag>`.
   Tags matching `*-rc*` / `*-beta*` / `*-alpha*` are flagged as pre-release.

2. **Manual via GitHub Actions UI** (`workflow_dispatch`) → builds without
   creating a release. Useful for testing the pipeline before tagging.

   - Repo → Actions → Release → Run workflow
   - Pick `target` (default `all`)
   - Artifacts available for 14 days under the workflow run

### Pipeline stages

```
on: push tag v*  ─┐
                  ├─→ build matrix (5 targets, native runners)
on: workflow_dispatch ─┘     │
                             ├─→ smoke test (--version)
                             ├─→ archive (tar.gz / zip + .sha256)
                             ├─→ upload native-authority-<target>
                             └─→ npm-package job
                                 ├─→ download all 5 native authorities
                                 ├─→ build neutral bundles
                                 ├─→ release.mjs --skip-build --pack-only
                                 ├─→ test:packed-native (empty-consumer install)
                                 └─→ sha256 + upload kodax-npm-package

                             [tag push only]
                             └─→ release job
                                 ├─→ download all artifacts
                                 ├─→ aggregate SHA256SUMS
                                 ├─→ generate notes from git log
                                 └─→ softprops/action-gh-release
                                     (archives + SHA256SUMS +
                                      kodax-ai-kodax-<version>.tgz +
                                      kodax-ai-kodax-npm.sha256)
```

### npm publication (maintainer step)

The npm package embeds prebuilt native authorities for five platforms, and
Rust artifacts must be compiled on their target OS/arch — a single machine
can never assemble the universal tarball. The publishable bytes therefore
come from the Release workflow's `npm-package` job and are attached to the
GitHub Release as `kodax-ai-kodax-<version>.tgz` plus
`kodax-ai-kodax-npm.sha256`.

After the tag-triggered Release workflow is green:

```bash
node scripts/release.mjs            # download + verify + publish CI bytes
```

The script refuses to proceed while the git tree is dirty or the lockfile is
out of sync, verifies the tarball sha256 against the checksum asset, re-runs
the sidecar audit on the downloaded bytes, and publishes exactly those bytes
to `registry.npmjs.org` (the CI pack already sets `private: false` inside the
tarball, so the local development manifest is never mutated). Use `--dry-run`
to rehearse and `--otp=<code>` for npm 2FA.

The asset download honors `HTTPS_PROXY` / `https_proxy` via undici's
`ProxyAgent` (Node's global fetch ignores proxy env vars, which would fail
with an opaque connect timeout on machines that reach github.com only
through a local proxy). Proxy-free environments never load undici.

`node scripts/release.mjs --pack-only` on a local machine now produces a
host-only LOCAL TEST TARBALL that keeps `private: true`, so npm physically
refuses to publish it; consumers can still `npm install <path>` it for SDK
testing. On CI (where all five authorities are staged) the same command packs
the audited universal publish candidate.

## Build-time defines

`scripts/build-binary.mjs` injects three constants via Bun `--define`,
substituted at compile time as string literals:

| Define                       | Value                  | Purpose                                          |
| ---------------------------- | ---------------------- | ------------------------------------------------ |
| `process.env.NODE_ENV`       | `"production"`         | React strips dev-only profiling code (saves ~100 MB/turn) |
| `process.env.KODAX_BUNDLED`  | `"true"`               | Selects sidecar paths and gives the bootstrap exclusive CLI startup ownership |
| `process.env.KODAX_VERSION`  | `<version>`            | Source of truth for `kodax --version` (no fs read) |

These flags only exist in compiled binaries. **npm install / `npm link` /
`npm run dev` paths are completely unaffected** — they fall through to the
existing `__dirname`-based resolution.

## Code signing

**Currently unsigned**, matching common unsigned CLI distribution practice (Bun, Deno,
ripgrep, fd). Users will see warnings on first run:

- **macOS**: `xattr -d com.apple.quarantine kodax` once after extraction.
- **Windows**: SmartScreen "More info → Run anyway" once.
- **Linux**: no warning.

If signing is added later, hooks would slot into the `release.yml` build job
between `Build binary` and `Package archive`, gated on platform:

- macOS: `codesign` + `xcrun notarytool` (requires Apple Developer Program $99/yr)
- Windows: `signtool` (requires OV/EV cert $80–500/yr)

## Troubleshooting

**`bun: command not found` from `npm run build:binary`** — Bun isn't on PATH.
The script prints install hints and exits with code 1. Install Bun and retry.

**`Missing packages/agent/dist/capabilities/skills/builtin`** — `npm run build`
did not run, or the agent package's `copy:builtin` step failed. Run
`npm run build` or `npm run copy:builtin -w @kodax-ai/agent` to verify, then
retry.

**Binary runs but reports `kodax 0.0.0`** — `KODAX_VERSION` define wasn't
injected. Check `scripts/build-binary.mjs` was used, not raw `bun build`.

**Skill discovery returns empty in compiled binary** — sidecar `builtin/`
directory is missing next to the executable. Verify the archive was extracted
intact; the binary alone is not enough.

**Worker, trusted text, or sandbox mode fails in a compiled binary** - verify
`semantic-worker.js` and `constructed-handler-worker.js` are next to the
executable, and verify the
matching `vendor/kodax-native/<platform-arch>` directory. Windows also requires
the pinned `vendor/srt-win/<arch>/srt-win.exe`.
`scripts/build-binary.mjs` fails the build when any source sidecar is missing,
but copying only the executable after extraction breaks sidecar resolution at
runtime.
