# Session Persistence Write Amplification Stage 2 — Design & Execution Plan

- **Date**: 2026-12-14
- **Related Issue**: [Issue 483](../KNOWN_ISSUES.md#issue-483-host-session-turns-still-trigger-redundant-full-file-rewrites-and-large-cache-manifest-writes)
- **Baseline Commit**: `b13efc9d3` (Stage 1: linear snapshot append + torn-tail recovery + incremental Bloom filter on `FileSessionStorage`)
- **Status**: Batch 1 (`91e5095ee` + `432198cc4`), Batch 2 (`d49d3fd55`), Batch 3 (`910e825a0` + `088445cd3`), & Batch 4 (`ea10fccd1` + `dcd5839f5` + Batch 4.2) Completed (Batch 5 Planned)

---

## 1. End-to-End Evidence (Real `createKodaXHost`, ~1.00 MiB Session)

Stage 1 (`b13efc9d3`) reduced standalone `FileSessionStorage.save()` write amplification by ~90.4% (57.69 MB → 5.56 MB over 24 tool saves). However, full end-to-end Host runs (`input.submit` → `run-admission` → `runner-driven` → `session-views` → `FileSessionStorage` → `conversation-page-cache`) revealed three remaining amplification layers:

| Metric (1.00 MiB Session) | Scenario A: 1 Turn × 12 Tools | Scenario B: 3 Turns × 4 Tools |
|---|---:|---:|
| Total Written (excluding `host.close()` actor save) | 15.96 MiB (85 fsyncs) | 24.74 MiB (102 fsyncs) |
| `main.jsonl` full rewrites | 6.14 MiB (6×, 38.5%) | 12.85 MiB (12×, 52.0%) |
| `cache:manifest` rewrites (~207 KiB each) | 6.48 MiB (32×, 40.6%) | 8.35 MiB (41×, 33.7%) |
| `cache:data` full rebuilds | 3.05 MiB (3×, 19.1%) | 3.13 MiB (3×, 12.6%) |
| True incremental payload (`main` + `cache` append) | ~0.08 MiB (0.5%) | ~0.08 MiB (0.3%) |
| `main.jsonl` reads | 90.15 MiB (88 reads) | 137.33 MiB (128 reads) |

Root causes identified across both independent audits:

1. **Duplicate no-op lifecycle saves** (`runner-driven.ts:2073` immediately after `run-admission.ts:640`, and `runner-driven.ts:2826` after the final tool/answer boundary): zero new messages, rejected by `prepareSnapshotAppend` (`next.entries.length <= before.entries.length`), causing 2× full 1 MiB rewrites per turn.
2. **Explicit `lineage` on user input admission** (`run-admission.ts:640-647`): adds 1 user message, passes `lineage: createSessionLineage(...)`, bypassing `!data.lineage` in `storage.ts:1936`, causing 1× full 1 MiB `main.jsonl` rewrite + 1× full 1 MiB `cache:data` rebuild per turn.
3. **Large `conversation-cache.json` manifest (~207 KiB/append)**: 170.7 KiB base64 128 KiB Bloom filter + 0–85.3 KiB base64 `sourceRevisionState.files[].tail`.
4. **UI history checkpoints (`session-views.ts:214` & `hasUiHistoryUpdate`)**: mid-run `mutateUiHistory(append=true)` sets `hasUiHistoryUpdate`, forcing the next snapshot save to full-rewrite + rebuild cache; turn-end `mutateUiHistory(append=false)` forces another full rewrite.
5. **Read amplification**: `session-snapshot.ts:318` calls `storage.load()` right before `storage.save()` re-reads under lock.
6. **Actor snapshot full rewrite on `host.close()`**: tracked separately from per-turn interaction writes.

---

## 2. Phased Rollout Plan

| Batch | Priority | Scope | Risk | Status |
|---|---|---|---|---|
| **Batch 1** | **P0.1 + P0.2** | `mergeAndWriteInternal` no-op snapshot short-circuit + locked `appendInputMessage` linear admission append | Low / Medium-Low | **Completed (`91e5095ee`)** |
| **Batch 2** | **P0.3** | `conversation-page-cache` manifest lossless compression (`CACHE_VERSION = 12`, `deflateRawSync(level: 1)` for Filter + `tail`) | Medium-Low | **Completed** |
| Batch 3 | P1.1 | Eliminate duplicate pre-save full read in `session-snapshot.ts:318` and intra-lock `storage.ts` callers | Medium | Completed |
| Batch 4 | P1.2 + P1.3 | Continuous UI checkpoint + message append; cross-instance threshold compaction + durable turn-end sync | Medium / Medium-High | Completed |
| Batch 5 | P2.1 + P2.2 | `goal/session-binding.ts` duplicate read elimination; Actor snapshot & cache `fsync` audit | Medium / Medium-High | Planned |

---

## 3. Batch 1 Detailed Design (P0.1 + P0.2)

### 3.1 P0.1 — Unchanged Snapshot Short-Circuit (No-Op Skip)

**Where**: `FileSessionStorage.mergeAndWriteInternal` ([packages/host/src/session/storage.ts](../../packages/host/src/session/storage.ts)), after canonical merge and archive reconciliation (`persisted` computed), right before `prepareSnapshotAppend` / `writeSessionInternal`.

**Shared helper**: Extract `hasSameSnapshotMetadata(previous: SessionData, next: SessionData): boolean` shared between `canSkipUnchangedSnapshot` and `prepareSnapshotAppend` so metadata equality rules stay single-sourced:
- `previous.gitRoot === next.gitRoot`
- `previous.title === next.title`
- `previous.scope === next.scope`
- `previous.tag === next.tag`
- `isDeepStrictEqual` on `runtimeInfo`, `errorMetadata`, `uiHistory`, `extensionState`, `extensionRecords`, `artifactLedger`, `actorSnapshot`

**Safety guards for `canSkipUnchangedSnapshot`** (ALL must hold to skip):
1. `existing !== null`, `existing.mainIdentity !== undefined` (guarantees no torn/pending EOF, no malformed lines, no concurrent replacement during read).
2. `existing.lineageIdentityFilterHash !== undefined` (legacy sessions without filter hash still upgrade on save).
3. `!existing.hasUiHistoryUpdate` (pending UI delta still folds when needed).
4. `!this.isDraft(id)` (draft promotion always writes to disk).
5. `archivedRecords.length === 0 && archiveResult.archivedEntries.length === 0`.
6. `before && next && before.version === next.version && before.activeEntryId === next.activeEntryId && before.entries.length === next.entries.length && before.entries.every((entry, i) => entry === next.entries[i])` (strict object-reference prefix identity from the locked read; never trusts caller-cloned or mutated entries).
7. `hasSameSnapshotMetadata(previous, persisted)` AND `previous.lastMessageAt === persisted.lastMessageAt`.

**Post-skip state maintenance**:
- Do NOT call `writeSessionInternal`, do NOT touch `main.jsonl`, resume index, or conversation page cache.
- Preserve existing `this.appendState.get(id)` (including any valid `prepareSessionAppend` baseline!) when `cached?.filePath === existing.filePath && cached.mainIdentity && sameStableFileIdentity(cached.mainIdentity, existing.mainIdentity)`.
- Otherwise call `await this.syncAppendStateFromFile(id, { ...merged, lineage: reconciledLineage }, existing.filePath)` so `appendState` stays initialized.
- Keep `runner-driven.ts:2073` and `runner-driven.ts:2826` call sites intact (they preserve durability contracts for recovery/injected messages).

### 3.2 P0.2 — Locked Linear Append on User Input Admission

**Where**: `FileSessionStorage.appendInputMessage()` ([packages/host/src/session/storage.ts](../../packages/host/src/session/storage.ts)) called from `startRun()` ([packages/host/src/runtime/run-admission.ts](../../packages/host/src/runtime/run-admission.ts)).

**Why locked admission instead of passing pre-lock `messages` with `lineage: undefined`**:
- Omitting `lineage` while passing a stale pre-lock `messages[]` array into `storage.save()` allows a concurrent `rewind()` from another storage instance to be undone (`resolveSnapshotLineage()` matches the rewound active prefix against the stale `messages[]` and re-appends withdrawn turns on top of `rewind_marker`), and allows a concurrent same-content input with a different `inputId` to be dropped on admission when `sameMessageByContent()` treats it as unchanged.
- `appendInputMessage()` runs inside `this.serializedWrite(id, ...)`, reads the latest `existing = await this.readSession(id)` under lock, checks `matchesInput(m, inputId)` on the latest active messages (raising the conflict error on mismatched content), appends ONLY the new user message onto `existing.data.messages` (and merges any `visualInput.records` onto locked `existing.data.extensionRecords`), and calls `mergeAndWriteInternal(id, ..., false, existing)` without a redundant disk read:
  - Normal new user message → locked `resolveSnapshotLineage()` reuses `existing.data.lineage` entry references and appends 1 linear entry → hits `prepareSnapshotAppend()` (zero `main.jsonl` rewrite, zero `cache:data` rebuild).
  - Concurrent `rewind()` before lock → appends onto the post-rewind active path, preserving `rewind_marker` and never resurrecting withdrawn turns.
  - Concurrent same-content different-`inputId` before lock → `messages.length === existing.data.messages.length + 1`, so `createSessionLineage()` appends the new `inputId` after the concurrent one via linear append without touching `sameMessageByContent()`.
  - Saved-input retry (`matchesInput` hits with identical content) → hits P0.1 no-op skip when already durable, or promotes cleanly when still a draft.
  - Visual input (`extensionRecords` non-empty) → safely falls back to full canonical save.
  - Draft session (`this.isDraft(id)`) → promotes draft cleanly to disk.

---

## 4. Test Seams (TDD)

1. **`FileSessionStorage.save()` + `prepareSessionAppend()` + `appendInputMessage()` seam** (`packages/host/src/session/storage-append.test.ts`):
   - *Catches*: unchanged save skipping physical write (stat/identity unchanged), prepared baseline surviving a no-op save, 6 independent safety-guard exclusions (`errorMetadata` clear, `extensionRecords` change, pending `uiHistory` fold, torn EOF repair, cold `appendState` init, draft promotion), and `appendInputMessage` idempotent no-op retry / conflict rejection.
   - *Misses*: Host-level admission orchestration.
2. **Real `KodaXHost` `input.submit` / `run.wait` seam** (`packages/host/src/kodax-host.session-write.test.ts`):
   - *Catches*: explicit `draft: true` promotion + linear subsequent admission append (exact byte prefix, same inode, unchanged `.data` cache generation, observable `uiHistory` checkpoint polling), real `rewind()` topology (`rewind_marker`, abandoned branch entry ID, exact `parentId`), pre-persisted `inputId` admission retry hitting no-op skip, visual `localAttachments` admission, concurrent `rewind()` race between `startRun` read and locked append, and concurrent same-content different-`inputId` admission race.
   - *Misses*: multi-process lock contention across OS processes (covered by existing storage concurrency tests).

---

## 5. Verification Results (Batch 1)

### 5.1 Automated Tests & Static Checks
- `npm run build --workspace=@kodax-ai/host` (`tsc -b`) — passed.
- `npx tsc -p tsconfig.check.json --noEmit` — passed.
- `packages/host/src/session/storage-append.test.ts` — 26 passed, 1 stress skipped.
- `packages/host/src/kodax-host.session-write.test.ts` — 6 passed (draft promotion + linear admission, real `rewind()` topology, saved-input retry no-op, visual `localAttachments`, P1 concurrent `rewind()` race, P2 concurrent same-content `inputId` race).
- Broader 8-file regression suite (`storage-append.test.ts`, `kodax-host.session-write.test.ts`, `kodax-host.test.ts`, `kodax-host.script-exec.test.ts`, `kodax-host.visual-skills.test.ts`, `storage.test.ts`, `storage-dual-writer-resume.test.ts`, `storage-sdk-consumer.test.ts`) — **216 passed, 3 skipped, 0 failed**.

### 5.2 Real `createKodaXHost` End-to-End A/B Audit (~1.00 MiB Session)

| Metric | Scenario A Baseline (`b13efc9d3`) | Scenario A After Batch 1 | Scenario B Baseline (`b13efc9d3`) | Scenario B After Batch 1 |
|---|---:|---:|---:|---:|
| Total Written (turns only) | 15.96 MiB | **9.17 MiB (-42.5%)** | 24.74 MiB | **10.38 MiB (-58.0%)** |
| `main.jsonl` full rewrites | 6× (6.14 MiB) | **2× (2.03 MiB, -66.9%)** | 12× (12.85 MiB) | **3× (3.20 MiB, -75.1%)** |
| `cache:data` full rebuilds | 3× (3.05 MiB) | **1× (1.02 MiB, -66.6%)** | 3× (3.13 MiB) | **0× (0.00 MiB, -100%)** |
| `cache:manifest` writes | 32× (6.48 MiB) | 29× (5.83 MiB) | 41× (8.35 MiB) | 33× (6.78 MiB) |
| Wall Time | 1420 ms | **958 ms (-32.5%)** | 1766 ms | **1091 ms (-38.2%)** |

_Note: Scenario A single-run UI checkpoint timing varies between 1–2 mid-run checkpoints depending on wall-clock speed; Scenario B consistently shows 3/3 `appendInputMessage` hits and 0/3 `cache:data` rebuilds._

Separate shutdown measurement (`client.close() + host.close()`, ~1.10 MiB Session): **2.62 MiB** (final UI checkpoint + Actor snapshot release), tracked under Batch 4/5.

Remaining dominant writes after Batch 1:
- `cache:manifest` (~60%–65% of remaining turn writes) → addressed in **Batch 2 (P0.3)** below.
- Turn-end `mutateUiHistory(append=false)` + mid-run `hasUiHistoryUpdate` full-rewrite break → **Batch 4 (P1.2/P1.3)**.
- `main.jsonl` reads (85–126 MiB across turns) → **Batch 3 (P1.1 pre-save read elimination)**.

---

## 6. Batch 2 Design, Compression Experiment & Verification (P0.3)

### 6.1 Compression A/B Experiment (128 KiB Bloom Filter + 32 KiB Realistic JSONL Tail)

| Distinct IDs | Baseline JSON (KiB) | OptA: JSON Field Deflate L1 (KiB) | OptB: Whole-JSON Deflate L1 (KiB) | OptC: Binary+Deflate L1 (KiB) | Base W/R (ms) | OptA W/Rfull (ms) | OptB W/R (ms) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 30 | 214.4 | **4.9** (-97.7%) | 4.8 | 3.5 | 0.11 / 0.24 | **0.09 / 0.14** | 0.37 / 0.36 |
| 500 | 214.4 | **16.7** (-92.2%) | 14.4 | 12.7 | 0.10 / 0.25 | **0.20 / 0.17** | 0.45 / 0.37 |
| 1,000 | 214.4 | **25.2** (-88.2%) | 21.6 | 19.2 | 0.10 / 0.23 | **0.33 / 0.20** | 0.59 / 0.42 |
| 2,000 | 214.4 | **37.1** (-82.7%) | 31.5 | 28.2 | 0.11 / 0.27 | **0.49 / 0.25** | 0.73 / 0.51 |
| 5,000 | 214.4 | **59.9** (-72.1%) | 49.8 | 45.3 | 0.11 / 0.23 | **0.82 / 0.30** | 1.08 / 0.53 |
| 10,000 | 214.4 | **83.2** (-61.2%) | 68.6 | 62.7 | 0.10 / 0.24 | **1.13 / 0.41** | 1.37 / 0.69 |
| 20,000 | 214.4 | **111.1** (-48.2%) | 89.8 | 83.6 | 0.11 / 0.29 | **1.61 / 0.52** | 1.77 / 0.78 |

- 63 KiB realistic JSONL `tail` (84.0 KiB base64) shrinks to **3.2 KiB** base64 under `deflateRawSync(level: 1)` (-96.2%).
- **Decision**: Choose **OptA** (`CACHE_VERSION = 12`). Keeps `.conversation-cache.json` as valid UTF-8 JSON (matching existing file suffix and test/diagnostic expectations), faster read/write than OptB, zero new cache files, zero third-party deps, exact 128 KiB logical Bloom filter capacity and hash semantics preserved, with explicit `deflate:` prefix (only emitted when strictly shorter than uncompressed base64), pre-inflate `MAX_SOURCE_REVISION_FILES` (`<= 3`) bound, `SOURCE_CHUNK_BYTES - 1` tail cap / `128 KiB` filter cap via `inflateRawSync(..., { maxOutputLength })`, and narrowed zlib/`ERR_BUFFER_TOO_LARGE` error handling.

### 6.2 Automated Tests & Static Checks
- `npm run build --workspace=@kodax-ai/host` (`tsc -b`) — passed.
- `npx tsc -p tsconfig.check.json --noEmit` — passed.
- `packages/repl/src/session/conversation-page-cache.test.ts` — **33 passed** (including lossless compression round-trip across write/append/refresh, corrupt deflate rejection, >128 KiB filter & >64 KiB tail decompression-bomb rejection, `> 3` source files pre-inflate rejection, empty/non-canonical `deflate:` base64 rejection, tiny incompressible tail plain-base64 preservation, and v11 invalidation).
- `packages/repl/src/interactive/storage.test.ts` — **141 passed** (updated v12 version assertion at line 5847); full 9-file regression suite clean (0 failed).

### 6.3 Real `createKodaXHost` End-to-End A/B Audit (~1.00 MiB Session)

| Metric | Baseline (`b13efc9d3`) | After Batch 1 (`91e5095ee`) | After Batch 2 (`P0.3`) | Total Delta vs Baseline |
|---|---:|---:|---:|---:|
| **Scenario A (1 Turn × 12 Tools)** Total Written | 15.96 MiB | 9.17 MiB | **3.50 MiB** | **-78.1%** |
| Scenario A `cache:manifest` writes | 6.48 MiB (32×) | 5.83 MiB (29×) | **0.16 MiB (29×)** | **-97.5%** |
| Scenario A `cache:manifest` reads | 7.03 MiB (35×) | 5.99 MiB (30×) | **0.16 MiB (30×)** | **-97.7%** |
| Scenario A Wall Time | 1420 ms | 958 ms | **946 ms** | **-33.4%** |
| **Scenario B (3 Turns × 4 Tools)** Total Written | 24.74 MiB | 10.38 MiB | **3.82 MiB** | **-84.6%** |
| Scenario B `cache:manifest` writes | 8.35 MiB (41×) | 6.78 MiB (33×) | **0.23 MiB (33×)** | **-97.3%** |
| Scenario B `cache:manifest` reads | 8.98 MiB (44×) | 6.80 MiB (33×) | **0.23 MiB (33×)** | **-97.4%** |
| Scenario B Wall Time | 1766 ms | 1091 ms | **1248 ms** | **-29.3%** |
| Shutdown (`client.close() + host.close()`) | — | 2.62 MiB | **2.21 MiB** | manifest 436 → 17 KiB |

Remaining dominant costs after Batch 2:
- **Writes**: Turn-end `mutateUiHistory(append=false)` + mid-run `hasUiHistoryUpdate` full rewrites (~84%–87% of remaining turn writes) → **Batch 4 (P1.2/P1.3)**.
- **Reads**: `main.jsonl` reads (85–126 MiB across turns) → **Batch 3 (P1.1 pre-save read elimination)**.

---

## 7. Batch 1 Follow-Up Fix: No-Op `fsync` Durability Guard

- **Problem**: `appendSessionRecords` (Script `call.*` receipts) and `appendPreparedSessionTail` append via `fs.appendFile` without `fsync`, and a cold `FileSessionStorage` instance has no proof the bytes on disk were ever `fsync`'d. Previously `canSkipUnchangedSnapshot()` returned early without calling `handle.sync()`, allowing `save()` / `saveRequiredSessionSnapshot()` to resolve without durable flush or propagating `fsync` errors.
- **Fix (`packages/host/src/session/storage.ts`)**:
  - Added `syncedMainIdentities` per-instance map, populated only after `writeSessionInternal` (`write()` or `appendSnapshot()`) or `syncExistingSessionFile()` completes an `fsync`, and cleared before unsynced `appendSessionRecords` / `appendPreparedSessionTail` / `appendUiHistoryDelta` as well as on `confirmIdentityAlias` / `delete` / `cleanupOldSessions`.
  - In `mergeAndWriteInternal`'s unchanged-snapshot branch, when `syncedMainIdentities` does not match `(existing.filePath, existing.mainIdentity)`, `syncExistingSessionFile()` checks `lstat` (`isFile() && nlink === 1n`), opens `'r+'`, verifies `sameStableFileIdentity` (throwing `SessionReadError('data_changed', ...)` on concurrent replacement), runs `await handle.sync()`, and propagates any failure without rewriting `main.jsonl`. Non-regular/multi-link files return `undefined` and fall through to full atomic rewrite.
  - Same-instance hot-path no-ops where `syncedMainIdentities` already matches skip both rewrite and redundant `fsync`.
- **Verification**:
  - `packages/host/src/session/storage-append.test.ts` (**30 passed / 1 skipped**): 4 new TDD tests covering `saveRequiredSessionSnapshot` after Script receipt `appendSessionRecords`, `appendPreparedSessionTail` (with successor baseline preservation), cold-instance unchanged `save()`, and `fsync` failure propagation + clean retry, plus zero-`fsync` assertion on already-synced hot-path no-op.
  - Host `tsc -b`, root `tsc --noEmit`, 8-file regression suite (**244 passed / 3 skipped / 0 failed**), and real-Host E2E audit (`3.50 MiB` Scenario A, zero extra hot-path `fsync`s).

---

## 8. Batch 3 Design & Verification (P1.1 Pre-Save Duplicate Read Elimination)

### 8.1 Changes
- **`packages/agent/src/types.ts`**: Added optional `saveHostOwnedSnapshot?(id: string, data: KodaXSessionData): Promise<boolean>` on `KodaXSessionStorage` (backwards-compatible with custom/mock storages).
- **`packages/coding/src/agent-runtime/middleware/session-snapshot.ts`**: When `hostOwnsIdentity` (`persistedByHost === false`) and `storage.saveHostOwnedSnapshot` is available, calls `storage.saveHostOwnedSnapshot(sessionId, ...)` directly without a separate pre-save `storage.load(sessionId)` and throws `Session <id> was removed before its snapshot could be saved.` when it returns `false`. Keeps exact `load()` + `save()` fallback when `saveHostOwnedSnapshot` is absent.
- **`packages/host/src/session/storage.ts`**:
  - Implemented `FileSessionStorage.saveHostOwnedSnapshot()` under `serializedWrite(id)`: resolves an in-memory draft or a single locked `readSession(id)`, preserves `title || data.title`, `gitRoot`, `runtimeInfo`, and atomic non-recreation, and passes `existing` into `mergeAndWriteInternal(..., preloadedExisting)`.
  - Threaded `preloadedExisting` through `mutateUiHistory` (when read from disk, cloning `uiHistory` before callback), `appendSessionRecords` fallback, `mutateRuntimeInfo`, `mutateTitle`, `promoteOwned`, and `appendSessionDelta` (when `latest !== null`).

### 8.2 Automated Tests & Static Checks
- `@kodax-ai/agent`, `@kodax-ai/coding`, `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` — passed.
- 10-file cross-package regression suite (`session-snapshot.test.ts`, `runner-driven.test.ts`, `conversation-page-cache.test.ts`, `storage-append.test.ts`, `kodax-host.session-write.test.ts`, `kodax-host.script-exec.test.ts`, `kodax-host.visual-skills.test.ts`, `storage-dual-writer-resume.test.ts`, `storage-sdk-consumer.test.ts`, `storage.test.ts`) — **380 passed, 3 skipped, 0 failed**.

### 8.3 Real `createKodaXHost` End-to-End Read/Write Audit (~1.00 MiB Session)

| Metric | After Batch 2 (`432198cc4`) | After Batch 3 (`P1.1`) | Delta |
|---|---:|---:|---:|
| **Scenario A (1 Turn × 12 Tools)** `main.jsonl` reads | 87.13 MiB (85 ops) | **57.43 MiB (56 ops)** | **-34.1%** (-29 reads) |
| Scenario A `session-snapshot` pre-save `load()` | 28.71 MiB (28 ops) | **0.00 MiB (0 ops)** | **-100%** |
| **Scenario B (3 Turns × 4 Tools)** `main.jsonl` reads | ~126 MiB (119 ops) | **89.14 MiB (83 ops)** | **-29.3%** (-36 reads) |
| Scenario B `session-snapshot` pre-save `load()` | 35.43 MiB (33 ops) | **0.00 MiB (0 ops)** | **-100%** |
| Scenario B Total Written | 3.82 MiB (3 FULL) | **2.81 MiB (2 FULL)** | **-26.4%** (-88.6% vs baseline) |
| **Shutdown (`client.close() + host.close()`)** Total Written | 2.22 MiB (2 FULL, 2 fsyncs) | **1.11 MiB (1 FULL, 1 fsync)** | **-50.0%** |
| Shutdown `main.jsonl` reads | 5.50 MiB (5 ops) | **3.30 MiB (3 ops)** | **-40.0%** |

_Note: Profiling also identified `packages/coding/src/goal/session-binding.ts` (`refresh()` calling `storage.load()` on every turn/stop hook: 17.5 MiB / 17 ops in Scenario A, 29.1 MiB / 27 ops in Scenario B) as the next largest read-amplification contributor outside storage saves; scheduled as an independent Batch 5 after Batch 4._

### 8.4 Batch 3.1 Correctness Hardening & Cleanups
- **Interrupted tool-call recovery parity (P1)**: Extracted `recoverIncompleteToolCallsLocked()` in `packages/host/src/session/storage.ts` and shared it between `load()` and `saveHostOwnedSnapshot()` so Host-owned saves with `consecutiveErrors > 0` (and no active durable Actor owner or accepted/running turn) execute `cleanupIncompleteToolCalls()` and Visual Script recovery before merging; normal saves with `consecutiveErrors` unset/0 remain 1 read.
- **Locked unsafe error snapshots (P2)**: Extended `KodaXSessionStorage.saveHostOwnedSnapshot()` with optional `{ preserveAuthoritativeHistory?: boolean }` so `session-snapshot.ts` no longer runs a pre-save `storage.load()` for unsafe error fragments on Host-owned sessions, closing the TOCTOU window where concurrent appends could be dropped.
- **Post-sync path identity check (P2)**: Updated `syncExistingSessionFile()` to verify `fs.lstat(filePath)` after closing the synced handle and throw `SessionReadError('data_changed', ...)` if the target path was replaced or unlinked during no-op `fsync`.
- **`mutateUiHistory` baseline isolation (P2)**: Passed the cloned `uiHistory` array via both callback arguments (`history` and `session.uiHistory`) so callback mutations through `session.uiHistory` never corrupt `existing.data.uiHistory`.
- **Standards & test honesty**: Centralized unsynced appends via `appendUnsyncedMainFile()`, replaced positional boolean/preloaded arguments on `mergeAndWriteInternal()` with a named options object, extracted `spyMainFileSyncs` and `spyMainFileReads` (measuring both `fs.readFile` and `handle.readFile`) in `storage-append.test.ts`, and confirmed `measure-host-writes.mts` already instruments both read paths.
- **Verification**: `@kodax-ai/agent` + `@kodax-ai/coding` + `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, and 10-file regression suite **384 passed / 3 skipped / 0 failed**.

---

## 9. Batch 4 Design & Verification (P1.2 + P1.3 UI Checkpoint Chaining & Threshold Compaction)

### 9.1 Consistency & Durability Changes
- **Fast-list / discovery parity (`resumable-session.ts`, `storage-types.ts`, `resume-discovery.ts`, `storage.ts`)**:
  - Added lightweight `presentationOnlyHistoryCount` and cumulative `uiHistoryAppendBytes` fields to `PersistedMetaUpdateLine` and propagated them across all 4 append producers (`appendUiHistoryDelta`, `appendSnapshot`, `appendPreparedSessionTail`, `appendSessionRecords`).
  - Added `countEffectiveResumableSessionItems()` for `resume-discovery.ts` and `storage.list()`, and updated `resume-index` inside `appendUiHistoryDelta()` whenever `presentationOnlyHistoryCount` changes.
- **UI delta → linear message chaining (P1.2)**:
  - Separated `hasFullUiHistoryUpdate` (from full `uiHistory` prepared tails) from `uiHistoryTail` deltas in `lineage-merge.ts`, allowing `prepareSnapshotAppend()` and lineage-less `canSkipUnchangedSnapshot()` to continue appending/skipping as long as `uiHistoryAppendBytes <= UI_HISTORY_APPEND_LIMIT_BYTES` (1 MiB). Explicit-lineage saves and `mutateUiHistory(append=false)` still fold deltas via full rewrite.
- **Cross-instance threshold budget & durable turn-end sync (P1.3)**:
  - Parsed and accumulated `uiHistoryAppendBytes` in `readPersistedSessionFile()` (with line-byte fallback for older files) and preserved it through `syncAppendState()` / `load()` / `appendSnapshot()` until a full rewrite compacts the file and resets it to `0`.
  - Extended `mutateUiHistory()` with `{ append?: boolean; sync?: boolean }` and switched `session-views.ts` turn-end checkpoints to `{ append: true, sync: !hasActiveRun }`: durable appends use `appendSyncedMainFile()` (`writeSnapshotBytes` + rollback + post-close `lstat`), unchanged turn-end checkpoints flush unsynced mid-run deltas via `syncExistingSessionFile()`, and `syncExistingSessionFile()` now also checks `expectedIdentity` vs post-sync handle stat to reject concurrent in-place appends during `fsync`.

### 9.2 Automated Tests & Static Checks
- `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` — passed.
- 15-file regression suite (11 cross-package storage/runner/cache/host files + 4 `session-view*.test.ts` files, including 5 new Batch 4 TDD tests covering unfolded UI delta `load`/`readEffectiveSessionMetadata`/`list`/`listCliResumeSessions` parity, linear chaining + page cache + torn-tail recovery, cross-instance 1 MiB compaction, durable turn-end sync + rollback, and in-place append during no-op `fsync`) — **450 passed, 3 skipped, 0 failed**.

### 9.3 Real `createKodaXHost` End-to-End Audit (~1.00 MiB Uncompacted Session)

| Metric | Stage 1 Baseline (`b13efc9d3`, Sec 1) | After Batch 3 (`088445cd3`) | After Batch 4.1 (`P1.2 + P1.3`) | Total Delta vs Baseline |
|---|---:|---:|---:|---:|
| **Scenario A (1 Turn × 12 Tools)** Total Written | 15.96 MiB | 5.59 MiB | **0.47 MiB** | **-97.1%** |
| Scenario A `main.jsonl` FULL rewrites / cache rebuilds | 6× / 3× | 3× / 2× | **0× / 0×** (`append=27`) | **-100%** |
| Scenario A `main.jsonl` Reads | 90.15 MiB (88 ops) | 57.43 MiB (56 ops) | **53.47 MiB (52 ops)** | **-40.7%** |
| **Scenario B (3 Turns × 4 Tools)** Total Written | 24.74 MiB | 2.81 MiB | **0.67 MiB** | **-97.3%** |
| Scenario B `main.jsonl` FULL rewrites / cache rebuilds | 12× / 3× | 2× / 0× | **0× / 0×** (`append=30`) | **-100%** |
| Scenario B `main.jsonl` Reads | 137.33 MiB (128 ops) | 89.14 MiB (83 ops) | **84.89 MiB (78 ops)** | **-38.2%** |
| **Shutdown (`client.close() + host.close()`)** Total Written | 2.62 MiB (Batch 1) | 1.11 MiB | **1.12 MiB** | **-57.3%** |

### 9.4 Batch 4.1 Correctness Hardening & Multi-Size Scaling Audit

- **Torn EOF UI delta recovery under strict reads (P1)**: Added `encodeUiHistoryDeltaLine()` in `packages/host/src/session/snapshot-tail.ts` (`{"_type":"meta_update","uiHistorySkip":...}` wire prefix) and extended `isTornSnapshotLine()` so torn EOF UI deltas recover at every byte cut under strict `read()` / `readFullSnapshot()` while still rejecting interior or non-UI malformed lines (`data_corrupt`).
- **Exact cumulative threshold budget & prepared-tail cap (P2)**: Replaced single-pass estimation with fixed-point `encodeStabilizedUiHistoryDelta()` and disk-line accumulation in `applyMetaUpdateToSnapshot()` (keeping nesting depth `<= 3`); propagated `latest.uiHistoryAppendBytes` in `load()`'s `consecutiveErrors > 0` branch and enforced `UI_HISTORY_APPEND_LIMIT_BYTES` in `appendPreparedSessionTail()` (rejecting over-limit UI tails with `SessionReadError('data_changed')`).
- **Durable append size verification & unified sync helper (P2)**: Extracted shared `verifySyncedMainFilePath()` for `syncExistingSessionFile()` and `appendSyncedMainFile()`, verified post-append handle `size === expectedSize` in `appendSyncedMainFile()` (invalidating `syncedMainIdentities` + `appendState` on error), and standardized `Number.isSafeInteger` checks.
- **Turn-end `resume-index` preservation (P2)**: Extracted `refreshUiDeltaResumeIndex()` and refreshed the session marker on durable turn-end UI checkpoints (`sync: true`, including unchanged-UI flushes after prior mid-run deltas) so `listCliResumeSessions()` opens **0** `.jsonl` files.
- **Verification**: `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, and 15-file regression suite **454 passed / 3 skipped / 0 failed**.

#### Multi-Size Real `createKodaXHost` Scaling Audit (After Batch 4.1)

| Seed Size | Scenario A Write (FULL / append) | Scenario A Read (`main.jsonl`) | Scenario B Write (FULL / append) | Scenario B Read (`main.jsonl`) | Shutdown Write | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|
| **1.01 MiB** (uncompacted) | **0.47 MiB** (0 / 27, 82 fsyncs, 0.99s) | 53.47 MiB (52 ops) | **0.67 MiB** (0 / 30, 96 fsyncs, 1.28s) | 84.89 MiB (78 ops) | 1.12 MiB | 475 MiB |
| **9.02 MiB** (compacted, `.islands.jsonl` present) | **380.60 MiB** (21 / 0, 60 fsyncs, 4.98s) | 1173.38 MiB (130 ops) | **398.81 MiB** (24 / 0, 63 fsyncs, 6.45s) | 1492.21 MiB (165 ops) | 9.09 MiB | 1225 MiB |
| **49.30 MiB** (compacted, `.islands.jsonl` present) | **1987.38 MiB** (21 / 0, 60 fsyncs, 21.98s) | 7036.54 MiB (143 ops) | **2086.42 MiB** (24 / 0, 63 fsyncs, 26.55s) | 8862.03 MiB (180 ops) | 49.37 MiB | 3194 MiB |

**Critical scaling finding**: Uncompacted sessions now write ~0.47–0.67 MiB with 0 full rewrites. However, once a long session compacts and populates `.islands.jsonl` (`archivedRecords.length > 0`), the `archivedRecords.length === 0` guard in `mergeAndWriteInternal` (`storage.ts:2108` & `2139`) permanently disables both `canSkipUnchangedSnapshot` and `prepareSnapshotAppend`, causing every turn boundary on 10 MiB / 50 MiB compacted sessions to fall back to full `main.jsonl` rewrites + full `rebuildConversationCache()` reads/writes.

Next priorities:
- **Compacted-session linear append / no-op** → completed in **Batch 4.2** below.
- **Batch 5**: `.islands.jsonl` repeated-read avoidance in `mergeAndWriteInternal` + `goal/session-binding.ts` `refresh()` duplicate `storage.load()` elimination.

---

## 10. Batch 4.2 Design & Verification (Compacted Session Incremental Persistence + 4.1 Polish)

### 10.1 Changes
- **P0 — Unified complete-lineage Bloom Filter invariant (`packages/host/src/session/storage.ts`)**:
  - In `mergeAndWriteInternal()`, full rewrites construct `completeLineage` from `allArchivedRecords` (reusing `archivedRecords` when no new islands were archived, or re-reading after `appendIslandArchive` when new islands were appended) merged with `archiveResult.slimmedLineage` (which includes any newly generated `archive_marker`).
  - Threaded `conversationLineageIsComplete: true` into `writeSessionInternal()` and `rebuildConversationCache()`, guaranteeing `main.lineageIdentityFilterHash === hash(manifest.identityFilter)` over the exact union of `main.jsonl + archive_marker + .islands.jsonl + .archive.jsonl`, rejecting duplicate `archive_marker` IDs on `appendPreparedSessionTail()`, and eliminating a redundant `readArchivedEntries()` read during cache rebuild.
- **P1 — Compacted-session no-op & linear append (`packages/host/src/session/storage.ts`)**:
  - Lifted the blanket `archivedRecords.length === 0` gate on `canSkipUnchangedSnapshot()` and `prepareSnapshotAppend()` while preserving `archiveResult.archivedEntries.length === 0`, full filter hash verification, and bundle `boundaryRevision` sidecar checks (pre-Batch-4.2 compacted sessions with stale hashes heal cleanly in one full rewrite, then resume linear appends).
- **Batch 4.1 Polish & Standards (`storage.ts`, `lineage-merge.ts`, `storage-append.test.ts`)**:
  - Legacy sessions lacking `lineageIdentityFilterHash` now fall back once to full rewrite before appending UI deltas so subsequent torn EOF deltas always recover under strict reads.
  - Added `staleResumeIndexSessions` tracking so interleaved `mid-run UI delta → unchanged save (fsync) → unchanged turn-end UI checkpoint` still refreshes `resume-index` (0 `.jsonl` opens on `listCliResumeSessions()`).
  - Extracted shared `serializeWithExactByteLength()`, switched `refreshUiDeltaResumeIndex()` to named options, deduplicated `applyMetaUpdateToSnapshot()`, tightened the `600 KiB + 600 KiB` prepared-tail cap test, and extracted `countJsonlOpensDuring()`.

### 10.2 Automated Tests & Multi-Size Real `createKodaXHost` Scaling Audit (Before vs After Batch 4.2)
- `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` — passed.
- 15-file regression suite — **456 passed, 3 skipped, 0 failed**.

| Seed Size | Scenario A Write (4.1 → 4.2) | Scenario A Wall | Scenario A Reads (`main` + `islands`) | Scenario B Write (4.1 → 4.2) | Scenario B Wall | Shutdown Write |
|---|---:|---:|---:|---:|---:|---:|
| **1.01 MiB** (uncompacted) | 0.47 → **0.47 MiB** (`0 FULL / 27 append`) | 0.99s | 53.47 + 0.00 MiB | 0.67 → **0.67 MiB** (`0 FULL / 30 append`) | 1.39s | 1.12 MiB |
| **9.02 MiB** (compacted) | 380.60 → **0.40 MiB (-99.90%)** (`0 FULL / 19 append`) | 4.98s → **2.12s** | 379.73 + 189.26 MiB | 398.81 → **0.47 MiB (-99.88%)** (`0 FULL / 18 append`) | 6.45s → **2.87s** | 9.09 MiB |
| **49.30 MiB** (compacted) | 1987.38 → **0.58 MiB (-99.97%)** (`0 FULL / 19 append`) | 21.98s → **8.48s** | 2416.45 + 1030.55 MiB | 2086.42 → **0.72 MiB (-99.97%)** (`0 FULL / 18 append`) | 26.55s → **11.64s** | 49.37 MiB |

Remaining dominant costs at 50 MiB:
- `.islands.jsonl` reads (**1.03–1.18 GiB**, 21–24 ops) from `readArchivedEntries()` at the start of `mergeAndWriteInternal()`.
- `main.jsonl` reads (**2.42–3.55 GiB**) from `goal/session-binding.ts` per-turn `refresh()` + `saveHostOwnedSnapshot` locked reads.

### 10.3 Batch 4.2.1 Archive-Identity Hardening & Provider-Equivalence Regression
- **First-save compacted sessions (`storage.ts`)**: `mergeAndWriteInternal()` computes `writeTargetPath = existing?.filePath ?? this.writeFilePath(id, persisted)` and passes it to `readArchivedEntries(id, writeTargetPath, true)` so a first-ever save via `persistCompactedSessionHistory()` (`existing === null`) includes all newly archived entries in both `conversationPageCache` and `manifest.identityFilter`.
- **Legacy Batch 4.1 missing-`archive_marker` filter healing (`storage.ts`)**: Added `archiveMarkerIds` to `appendState` (populated from `persisted.lineage` on write and `main.jsonl` on load) and required every `archive_marker` ID to be present in `manifest.identityFilter` in both `prepareSessionAppend()` and `prepareSnapshotAppend()`, denying prepared appends and triggering one-time canonical healing even when legacy main/cache filter hashes match.
- **Strict sidecar certification (`storage.ts`)**: Full rewrites strictly validate archived sidecars via `readArchivedEntries(id, writeTargetPath, true)` before certifying `conversationLineageIsComplete = true`. On `SessionReadError('version_incompatible' | 'data_corrupt')`, a warning diagnostic is logged, lenient `main.jsonl` persistence still succeeds, and `conversationLineage = undefined` withholds `lineageIdentityFilterHash` and removes the conversation page cache (`removeConversationPageCache()`).
- **Permanent Provider-request equivalence regression (`kodax-host.session-write.test.ts`)**: Added an end-to-end `createKodaXHost` test capturing all 8 scripted Provider `stream()` calls across user fact + paired `tool_use`/`tool_result`, linear follow-up, cold Host restart #1, abandoned branch + real `rewind()`, real `persistCompactedSessionHistory()` compaction + `.islands.jsonl` archival, post-compaction tool call, cold Host restart #2, and full historical/paged-cache recall — verifying exact message continuity, system prompt & tool-count invariance, zero rewound leakage, and complete pre-compaction recall.
- **Standards cleanup**: Deduplicated `resumeIndexBase` across all 3 `refreshUiDeltaResumeIndex` call sites in `appendUiHistoryDelta()`; extracted `patchSessionHead()` and `createCompactedFixture()` in `storage-append.test.ts` and split compacted-session coverage into 4 focused independent tests.
- **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` clean; 42-file cross-package regression suite **604 passed, 3 skipped, 0 failed**.

Next:
- **Batch 5.1**: Completed below.
- **Batch 5.2**: Optimize `packages/coding/src/goal/session-binding.ts` `refresh()` repeated `storage.load()` reads while strictly preserving logical check frequency, read-only projection freshness, and full-read fallback on invalidation.

---

## 11. Batch 5.1 Design & Verification (Eliminating Repeated `.islands.jsonl` Reads)

### 11.1 Design
- Exported `isCompactedPlaceholder()` from `packages/host/src/session/lineage-merge.ts` and added `isLinearLineageExtension()` + `cleanArchiveBoundaries` (`Map<sessionId, { filePath, boundaryRevision }>`) in `packages/host/src/session/storage.ts`.
- Whenever `mergeAndWriteInternal()` runs on a non-draft Session with `data.lineage === undefined`, an exact reference-prefix linear extension of `existing.data.lineage`, zero `isCompactedPlaceholder` entries, a `cleanArchiveBoundaries` match on the current `boundaryRevision` (`lstat` only, 0 bytes read), and `archiveOldIslands(next).archivedEntries.length === 0`, `reconcileCompactionLineage()` is proven invariant to `.islands.jsonl` and `readArchivedEntries()` is skipped (and the precomputed boundary is reused in `prepareSnapshotAppend()`).
- Any external modification to `main.jsonl`, `.islands.jsonl`, or `.archive.jsonl` changes `boundaryRevision` and forces a fresh archive read; any full-write fallback (`append === undefined`) still strictly reads `.islands.jsonl` (`strict = true`) before certifying the page cache.

### 11.2 Verification & Real-Host Scaling Audit (Batch 4.2 → Batch 5.1)
- `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` — passed.
- 42-file regression suite — **605 passed, 3 skipped, 0 failed**.

| Seed Size | Scenario | `.islands.jsonl` Reads (4.2 → 5.1) | `main.jsonl` Reads | Total Written | Wall Time (4.2 → 5.1) | RSS |
|---|---|---:|---:|---:|---:|---:|
| **9.02 MiB** (compacted) | A | 189.26 MiB → **0.00 MiB (0 ops)** | 379.73 MiB (42 ops) | 0.41 MiB | 2.12s → **1.94s** | 857 MiB |
| **9.02 MiB** (compacted) | B | ~216 MiB → **0.00 MiB (0 ops)** | 571.97 MiB (63 ops) | 0.47 MiB | 2.87s → **2.77s** | 629 MiB |
| **49.30 MiB** (compacted) | A | 1,030.55 MiB → **0.00 MiB (0 ops)** | 2,317.78 MiB (47 ops) | 0.57 MiB | 8.48s → **6.61s (-22.1%)** | 3,037 MiB |
| **49.30 MiB** (compacted) | B | ~1,180 MiB → **0.00 MiB (0 ops)** | 3,405.27 MiB (69 ops) | 0.72 MiB | 11.64s → **9.69s (-16.8%)** | 2,659 MiB |

---

## 12. Batch 5.2 Design & Verification (Verified Read-Only Goal Projection)

### 12.1 Design (Zero Decision Semantics Change)
- **Three invariants enforced**:
  1. *Reduce physical reads, keep logical checks*: `runner-goal-adapter.ts` (`beforeNextTurn`, `stopHook`) and all `goalContext` / `flushDescendantUsage` calls retain their exact `refresh()` cadence.
  2. *Read-only Goal projection*: Added optional `KodaXSessionStorage.readGoalState(id)` in `packages/agent/src/types.ts`, `getGoal` mode in `buildGoalRuntimeBinding()` (`packages/coding/src/goal/runtime-wiring.ts`), projection consumption in `buildSessionGoalRuntimeBinding()` (`packages/coding/src/goal/session-binding.ts`), and forwarding in `packages/host/src/runtime/run-admission.ts` (falling back to full `load()` for custom storages without `readGoalState`).
  3. *File-identity freshness & full-read fallback*: `FileSessionStorage.readGoalState(id)` validates `statStableFileIdentity(filePath)` against `goalStateCache` (zero TTL). Cache entries are populated on `load()` and `mergeAndWriteInternal()`, advanced across zero-goal-change appends (`appendUiHistoryDelta`, non-goal `appendPreparedSessionTail`, `appendSessionRecords`), and immediately fall back to full `readSession()` (or `load()` when `consecutiveErrors > 0`) on any external write, Goal change, `rewind()`, move/archive, or deletion.

### 12.2 Verification & Full Multi-Size Real-Host Audit (Batch 5.1 → Batch 5.2)
- `@kodax-ai/agent`, `@kodax-ai/coding`, `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` — passed.
- 51-file Goal + storage + session-view regression suite — **737 passed, 3 skipped, 0 failed**.

| Seed Size | Scenario | `main.jsonl` Reads (5.1 → 5.2) | `.islands.jsonl` Reads | Total Written | Wall Time (4.1 → 5.2) | Peak RSS (4.1 → 5.2) |
|---|---|---:|---:|---:|---:|---:|
| **1.01 MiB** (uncompacted) | A | 53.47 → **35.90 MiB (-32.9%, 35 ops)** | 0.00 MiB | 0.47 MiB | 0.99s → **1.02s** | 475 → **413 MiB** |
| **1.01 MiB** (uncompacted) | B | 84.89 → **55.41 MiB (-34.7%, 51 ops)** | 0.00 MiB | 0.67 MiB | 1.28s → **1.34s** | 520 MiB |
| **9.02 MiB** (compacted) | A | 379.73 → **244.03 MiB (-35.7%, 27 ops)** | 0.00 MiB | 0.40 MiB | 4.98s → **1.62s (-67.5%)** | 1,225 → **834 MiB** |
| **9.02 MiB** (compacted) | B | 571.97 → **381.24 MiB (-33.3%, 42 ops)** | 0.00 MiB | 0.48 MiB | 6.45s → **2.47s (-61.7%)** | 825 MiB |
| **49.30 MiB** (compacted) | A | 2,317.78 → **1,577.96 MiB (-31.9%, 32 ops)** | 0.00 MiB | 0.55 MiB | 21.98s → **5.18s (-76.4%)** | 3,194 → **1,048 MiB (-67.2%)** |
| **49.30 MiB** (compacted) | B | 3,405.27 → **2,220.73 MiB (-34.8%, 45 ops)** | 0.00 MiB | 0.70 MiB | 26.55s → **7.10s (-73.3%)** | 3,194 → **1,864 MiB (-41.6%)** |

Remaining dominant `main.jsonl` reads at 50 MiB are single locked `readSession()` reads inside `saveHostOwnedSnapshot()` (~20–33 ops), `mutateUiHistory()` (~2–4 ops), and per-turn `loadAdmitted()` / `resolveInitialMessages()` (3 ops/turn); `host.close()` retains 1 Actor Snapshot rewrite (`49.37 MiB`).

### 12.3 Batch 5.2.1 Review Hardening (Goal Recovery Parity, Reference Isolation, Sidecar Certification Gate)
- **Goal hot-cache recovery parity (P1)**: `recordGoalStateCache()` clears `goalStateCache` whenever `errorMetadata.consecutiveErrors > 0` (non-legacy sessions), guaranteeing hot `readGoalState()` never bypasses incomplete tool-call recovery.
- **Goal cache caller-mutation isolation (P2)**: `cloneGoalFromLineage()` deep-clones Goal state on write into `goalStateCache` as well as on read, isolating the cache from post-`save()` or post-`load()` caller mutations.
- **End-to-end sidecar certification gate (P1)**: `statArchiveSidecarIdentities()` witnesses `[.islands.jsonl, .archive.jsonl]` before & after strict `readArchivedEntries()` and threads `expectedArchiveSidecars` through `writeSessionInternal()` into `rebuildConversationCache()`. Any external sidecar mutation during validation or between `main.jsonl` commit and page-cache rebuild removes the page cache and clears `lineageIdentityFilterHashes` + `cleanArchiveBoundaries`, preventing stale caches or duplicate-ID `prepareSessionAppend()` authorization (verified for both race windows in `storage-append.test.ts`).
- **Strengthened Provider equivalence test & Standards**: Upgraded `kodax-host.session-write.test.ts` to assert full deep equality on `system`, `tools`, `thinking`, `reasoningMode`, `ephemeralSuffix`, exact `[2, 4, 7, 8, 8, 5, 7, 9]` message counts, exact persisted prefix invariance across cold restarts + `rewind()`, and verbatim recall of archive-only user/tool facts never included in the compaction summary; replaced silent boundary catches with diagnostic `readBundleBoundaryOrWarn()`, and extracted `hasCompleteIdentityFilterWitness()`, `cloneGoalFromLineage()`, and `expectDuplicatePreparedIdRejected()`.
- **Verification**: `@kodax-ai/host` `tsc -b` + root `tsc -p tsconfig.check.json --noEmit` clean; 51-file regression suite **740 passed, 3 skipped, 0 failed**.

### 12.4 Batch 5.2.2 & 5.2.3 Review Hardening (Unified Cache Certification, Transient Stat Fallback, Move Invalidation, Provider Test Strict Fix)
- **Unified archive cache certification (P1)**: Collapsed `conversationLineageIsComplete` + `expectedArchiveSidecars` into `verifiedArchiveSidecars?: ArchiveSidecarIdentities` on `SessionWriteOptions` and unified certification inside `rebuildConversationCache()`. Unverified callers (`setLabel`, `rewind`, `setActiveEntry`, `saveActorSnapshot`, `archive`, `unarchive`) parse sidecar bytes directly from `readStableSessionBundleAtPath()`'s atomic `bundle.files` via `contentOverrides` (eliminating a redundant `.islands.jsonl` read) and verify `actualFilterHash === expectedFilterHash`. This guarantees page-cache content parity with the atomic stable bundle and append-identity filter parity (note: the Bloom Filter witnesses the entry-ID set rather than same-ID body edits, while `bundle.files` ensures published pages reflect the exact bundle bytes).
- **Unified transient sidecar-stat fallback (P2)**: Routed all optimization-only boundary/sidecar probes (`tryStatArchiveSidecarIdentities()` and `readBundleBoundaryOrWarn()` in `mergeAndWriteInternal()` and `prepareSnapshotAppend()`) to log a diagnostic warning and degrade cleanly (skipping the optimization / withholding cache certification) instead of failing an otherwise valid `main.jsonl` save on transient `EBUSY` errors (verified across all 5 warm/cold `stat()` call sites).
- **Moved-session state invalidation (P2)**: Extracted `finishMovedSessionPath()` for `archive()` and `unarchive()`, clearing `appendState`, `syncedMainIdentities`, `staleResumeIndexSessions`, `cleanArchiveBoundaries`, `goalStateCache`, and `lineageIdentityFilterHashes` before rebuilding the cache and restoring `lineageIdentityFilterHashes` only when `rebuildConversationCache()` succeeds.
- **Provider equivalence test & strict test typecheck (P2 + Standards)**: Corrected `streamAgent` capture to `KodaXBaseProvider.stream`'s real 6-parameter signature (`reasoning`, `streamOptions?.ephemeralSuffix`) and `m._synthetic`, added direct Call #3 vs Call #4 cold-restart #1 assertions, tightened `stripRoutingEnvelope()`, extracted `hasPendingErrorRecovery()` / `appendExternalArchivedEntry()`, and verified **0 TS errors** under `tsc --noEmit --strict` on both test files.
- **Verification**: `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, strict test-file typecheck clean; 51-file regression suite **743 passed, 3 skipped, 0 failed**.

- **Batch 5.2.4 — Concurrent Main-File Conflict Rejection & Post-Move Main-Byte Parity**:
  - **Narrow transient boundary fallback (P1)**: Added `isTransientBoundaryProbeError()` (`EBUSY`, `EAGAIN`, `EMFILE`, `ENFILE`, `EPERM`, `EACCES`, `ETIMEDOUT`) so `readBundleBoundaryOrWarn()` and `tryStatArchiveSidecarIdentities()` only degrade on transient OS errors; pre-write `SessionReadError('data_changed')` always propagates (only post-write cache warmup `captureCleanArchiveBoundary()` opts into `allowDataChanged = true`).
  - **Main-file removal/replacement conflict checks (P1)**: Threaded `fileChangedDuringRead` from `readPersistedSessionFile()` → `buildSessionData()` so `mergeAndWriteInternal()` rejects reads crossed by an external replacement, verified `boundary.identities[0]` against `existing.mainIdentity` in both `clean archive skip` and `prepareSnapshotAppend()`, and checked `statStableFileIdentity(existing.filePath)` before full-snapshot `writeSessionInternal()` so external removal/replacement never recreates or overwrites a concurrent writer's file.
  - **Post-move main-byte page cache rebuild (P1)**: Extended `rebuildConversationCache()` to parse `main.jsonl` directly from the atomic post-move `bundle.files` when `lineage === undefined` (used by `finishMovedSessionPath()` on `archive()` and `unarchive()`), preventing same-ID same-length in-place body edits after `movePair()` from publishing stale text in the page cache.
  - **Tests & Standards (P2/P3)**: Refactored the 5-case `EBUSY` test to `it.each()`, added strict-archive `EBUSY` on `mutateTitle`, added 4-case `warm/cold × removed/replaced` conflict regression (`data_changed`), extracted `runMoveSidecarRace()`, and added post-move `main.jsonl` body-edit parity test for both `archive()` and `unarchive()`.
  - **Verification**: `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, and `--strict --lib es2022` test-file typecheck clean; 74-file regression suite (`host/session*`, `storage-repair`, `src/*session*`, `coding/goal`, `session-snapshot`, `agent/session-lineage`) **1,106 passed, 1 skipped, 0 failed**.

### §12.5 Batch 5.3 — Single-Slot Private `hotReadSnapshot` for `saveHostOwnedSnapshot()`

- **Scope & Isolation**: Added a single-slot `hotReadSnapshot` on `FileSessionStorage` consumed **exclusively** by `saveHostOwnedSnapshot()` when `!draft && !options?.preserveAuthoritativeHistory`. `load()`, `read()`, `readSession()`, `mutateUiHistory()`, and error snapshots never read from it, ensuring zero reference leakage to callers or callbacks.
- **Validation & Invalidation**: Every lookup checks `!isDraft(id)`, `!fileChangedDuringRead`, `!hasPendingErrorRecovery()`, and `sameStableFileIdentity(await statStableFileIdentity(snap.filePath), snap.mainIdentity)`. Any full rewrite (`writeSessionInternal` without `append`), `appendUnsyncedMainFile`, `appendPreparedSessionTail`, `confirmIdentityAlias`, `finishMovedSessionPath` (`archive`/`unarchive`), `deleteWithActorOwner`, mismatch, or session switch immediately clears/evicts the single slot.
- **Exact Committed-Bytes Advancement (`applyPersistedDeltaToSnapshot`)**:
  - `appendSnapshot()` witnesses `afterStat.size === stat.size + bytes.length` on the open handle and compares against post-close `statStableFileIdentity(targetPath)`.
  - `applyPersistedDeltaToSnapshot()` in `lineage-merge.ts` purely parses the exact committed incremental JSONL bytes (for both `appendSnapshot` and verified `appendUiHistoryDelta` writes, including `appendInputMessage` linear appends chaining on an existing hot slot) without mutating the base snapshot or retaining caller-owned object references, maintaining `isDeepStrictEqual` parity with cold `readPersistedSessionFile()` + `buildSessionData()`.
- **Real-Host E2E Multi-Scale Benchmark (compacted sessions)**:

| Scale | Scenario | Batch 4.1 Wall | Batch 5.2 (Reads / Wall / RSS) | Batch 5.3 (Reads / Wall / RSS) | Delta vs 5.2 |
|---|---|---:|---|---|---|
| **1.01 MiB** | A (1×12) | 0.99s | 36.1 MiB / 1.02s | **7.28 MiB / 0.71s / 446 MiB** | -79.8% reads, -30.7% wall |
| **1.01 MiB** | B (3×4) | 1.28s | 52.8 MiB / 1.34s | **19.89 MiB / 0.99s / 503 MiB** | -62.3% reads, -26.3% wall |
| **9.02 MiB** | A (1×12) | 4.98s | 244.03 MiB / 1.62s | **54.33 MiB / 0.90s / 620 MiB** | -77.7% reads, -44.2% wall |
| **9.02 MiB** | B (3×4) | 6.45s | 381.24 MiB / 2.47s | **163.58 MiB / 1.52s / 476 MiB** | -57.1% reads, -38.3% wall |
| **49.30 MiB** | A (1×12) | 21.98s | 1,577.96 MiB / 5.18s / 1,048 MiB | **394.66 MiB / 2.07s / 1,065 MiB** | -75.0% reads, -60.0% wall (-90.6% vs 4.1) |
| **49.30 MiB** | B (3×4) | 26.55s | 2,220.73 MiB / 7.10s / 1,864 MiB | **1,036.70 MiB / 3.87s / 1,091 MiB** | -53.3% reads, -45.5% wall, -41.5% RSS |

- **Verification**: `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, and `--strict --lib es2022` test-file typecheck clean; 74-file regression suite (including `applyPersistedDeltaToSnapshot` `isDeepStrictEqual` parity, caller/callback mutation isolation, external edit/`rewind()`/delete invalidation, `consecutiveErrors` recovery parity, single-slot eviction, and Provider request equivalence) **1,110 passed, 1 skipped, 0 failed**.

### §12.6 Batch 5.3.1 — Commit-Phase Conflict Hardening, Equal-Length Edit Parity & Unified Metadata Reducer

- **Commit-phase deletion/replacement rejection (P1)**:
  - Threaded `expectedMainIdentity` into `writeSessionInternal()`: existing non-draft sessions whose `targetPath` disappears before append or write reject with `SessionReadError('data_changed')` instead of recreating the file; full writes re-check `statStableFileIdentity(targetPath)` after temp-file `fsync` and right before `replaceFileWithRetry()`.
  - `writeSnapshotBytes()` now returns `afterSyncIdentity` after asserting `afterWriteStat.size === expectedSize`, `afterSyncStat.size === expectedSize`, and `sameStableFileIdentity(afterWriteIdentity, afterSyncIdentity)` (without truncating on `data_changed`). Both `appendSnapshot()` and `appendSyncedMainFile()` follow handle close with `verifySyncedMainFilePath()`, rejecting external removal, replacement, or mid-fsync in-place modification with `data_changed` and clearing `hotReadSnapshot`.
- **Equal-length in-place edit parity & explicit concurrency boundary (P1)**:
  - Unsynced `appendUiHistoryDelta(sync: false)` always invalidates `hotReadSnapshot` rather than advancing on `dev/ino/size`.
  - Concurrency boundary: `hotReadSnapshot` relies on cooperative per-session locking (`serializedWrite`) plus `statStableFileIdentity()` (`dev/ino/size/mtimeNs/ctimeNs`) to detect external writes; lock-bypassing equal-length in-place edits that land within the exact same filesystem timestamp tick without altering `stat` fields cannot be detected without full-file hashing and are explicitly outside stat-witnessed cache guarantees.
- **Eviction, naming & Standards (P2/P3)**:
  - `tryReadHotSnapshotForHostSave()` clears the single slot immediately whenever `cached.id !== id` (even if the new session performs a full rewrite).
  - Renamed `readBundleBoundaryOrWarn()`'s post-write parameter from `allowDataChanged` to `bestEffortPostWrite`.
  - Unified cold (`applyMetaUpdateToSnapshot`) and hot (`applyPersistedDeltaToSnapshot`) `meta_update` folding onto a single `applyMetaUpdateFields()` reducer in `lineage-merge.ts`; extracted `matchingHotReadSnapshot()`, optional `rebuildConversationCache()` defaults, and `spySidecarEbusy()` / `spyMainReads()` test helpers.
- **Verification**: `@kodax-ai/host` `tsc -b`, root `tsc --noEmit`, and `--strict --lib es2022` test-file typecheck clean; 74-file regression suite **1,116 passed, 1 skipped, 0 failed**; 50 MiB compacted E2E sanity check measured Scenario A **2.61s / 542.6 MiB reads / 968 MiB RSS** (-88.1% wall vs Batch 4.1) and Scenario B **4.20s / 1,036.7 MiB reads / 948 MiB RSS** (-84.2% wall vs Batch 4.1).

### §12.7 Stage 2 Final Architecture Simplification & Wrap-Up

After reviewing the cumulative maintenance cost and consistency surface across Batches 5.1–5.3.1, we intentionally reverted full-history in-memory caching and cross-write cache advancement while keeping the independent commit-phase correctness protections:

- **Removed (~380 net production lines deleted)**:
  - Batch 5.3 `hotReadSnapshot` and `applyPersistedDeltaToSnapshot()` (single canonical disk parser path restored in `lineage-merge.ts`).
  - Pre-existing `appendState.checkpoint` (`WeakRef<ResolvedSessionSnapshot>`) and `refreshCellStartedCheckpoint()` — closes a pre-existing bug where retaining and mutating `session.messages` from a `mutateUiHistory()` callback could poison a later > 1 MiB UI fold.
  - `advanceGoalStateCache()` and `advanceCleanArchiveBoundary()` — local partial appends (`appendUiHistoryDelta`, `appendSessionRecords`, `appendPreparedSessionTail`) now directly invalidate `goalStateCache` and `cleanArchiveBoundaries` instead of re-binding stale projections to new file identities.
- **Retained & Completed**:
  - Batch 1–4.2.1 write-amplification eliminations, manifest deflate (`CACHE_VERSION = 12`), UI delta chaining + 1 MiB threshold + torn EOF recovery, compacted-session complete Bloom Filter + linear appends.
  - Batch 5.1 `cleanArchiveBoundaries` (re-witnessed on authoritative saves) and Batch 5.2 `readGoalState` read-only projection (populated on authoritative reads/merges).
  - `syncedMainIdentities`, `staleResumeIndexSessions`, unified post-move bundle-byte cache rebuild, `writeSnapshotBytes()` (`afterWriteStat === afterSyncStat`) + `verifySyncedMainFilePath()`, `ENOENT → SessionReadError('data_changed')`, `expectedMainIdentity` across all 6 existing-session full-write paths (`mergeAndWriteInternal`, `recoverIncompleteToolCallsLocked`, `saveActorSnapshot`, `setActiveEntry`, `rewind`, `setLabel`), and `replaceFileWithRetry(..., beforeRetry)` identity re-verification.
- **Architectural Invariant**: *Disk is the single authoritative source of persisted conversation history. Only small derived witnesses and append watermarks are cached; full mutable conversation history is never cached across operations.*
- **Final Multi-Scale Real-Host E2E Ledger (compacted sessions, single run per scale)**:

| Scale | Scenario | Batch 4.1 Wall / Write | Final Wall | Final Write (FULL) | Final Reads (main / islands) | Peak RSS | Shutdown |
|---|---|---|---:|---:|---|---:|---:|
| **1.01 MiB** | A (1×12) | 0.99s / ~14 MiB | **0.80s** | **0.48 MiB (0)** | 36.1 MiB (35 / 0 ops) | 487 MiB | 73.7 ms |
| **1.01 MiB** | B (3×4) | 1.28s / ~24 MiB | **1.05s** | **0.67 MiB (0)** | 55.8 MiB (51 / 0 ops) | 526 MiB | — |
| **9.02 MiB** | A (1×12) | 4.98s | **1.48s** | **0.40 MiB (0)** | 271.3 MiB (28 / 2 ops) | 775 MiB | 183.7 ms |
| **9.02 MiB** | B (3×4) | 6.45s | **2.34s** | **0.48 MiB (0)** | 417.6 MiB (42 / 4 ops) | 669 MiB | — |
| **49.30 MiB** | A (1×12) | 21.98s / 1,987 MiB | **5.64s** | **0.57 MiB (0)** | 1,922 MiB (33 / 6 ops) | 1,852 MiB | 1.41s |
| **49.30 MiB** | B (3×4) | 26.55s | **14.25s*** | **0.70 MiB (0)** | 2,763 MiB (51 / 5 ops) | 1,511 MiB | — |

  *\*Single-run Scenario B at 50 MiB included a 3.28s OS write-flush latency spike; write bytes remained 0.70 MiB with 0 full rewrites. Accepting the higher 50 MiB read time vs Batch 5.3 (5.64s vs 2.61s) is an explicit trade-off to eliminate full-history in-memory caching.*
- **Final Verification**: `@kodax-ai/host` `tsc -b`, root `tsconfig.check.json --noEmit`, and `--strict --lib es2022` test typechecks clean; 74-file cross-package regression suite **1,123 passed, 1 skipped, 0 failed**; `KODAX_HOST_STRESS=1` 200-script-receipts benchmark passed (`early = 1.48 ms`, `late = 1.48 ms`, `p99 = 1.77 ms`, `489 KiB`). Stage 2 is now closed; Batch 5.4 and 5.5 are not pursued.
