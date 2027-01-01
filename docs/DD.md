# KodaX Detailed Design

> Unified Host SDK cutover (shipped in v0.7.97-alpha.12): public product execution connects to one independent Host.
> Embedded/default owner construction, inline switching and caller-owned external-agent
> daemons are retired. Internal Runtime and independent libraries remain. See
> [migration and ownership limits](SDK_MIGRATION.md#统一-host-sdk-收口随-v0797-alpha12-发布).

Last updated: 2026-12-31. Current development / pre-release tree: `0.8.0-beta.1`
(`kodax/2` revision 13, v1 removed in `FEATURE_314`, `@kodax-ai/host` workspace
in `FEATURE_322`, notes-only memory in `FEATURE_309`, ACP in `FEATURE_340`,
shared stdio bridge / multimodal `host_tool` / protocol contract & fixtures /
exact Skill resolution in `FEATURE_341`–`344`, capability-gated Agent prompts and
per-Run `prompt.ephemeral` reference context in `FEATURE_345`, ADR-113 typed
`Leaf<T>` / `serialScope` / warm QuickJS Worker reuse, run-scoped ephemeral
multimodal observations in rev 12, per-generation `budget.maxProviderAttempts` &
`View.activity.providerRetry` in rev 13, Host v2 incremental
index/cache & RepoIntel TTFT perf with read/sidecar cache isolation, 2026-12-23
model catalog refresh, Node `>= 22.4.0`; public npm
`latest` remains `0.7.97`).

The [Host protocol reference](../public_docs/sdk/host-protocol-reference.md),
[Client contract](CLIENT_CONTRACT.md) and [SDK migration guide](SDK_MIGRATION.md)
define current product integration. Version-labelled release context below does
not restore removed APIs. Host protocol v1 and `KodaXProductClient` were removed
in `0.8.0-alpha.1`; current clients use `KodaXHostClient` over `kodax/2`.

## FEATURE_302 provider implementation index (2026-11-01)

`packages/llm/src/providers/openai-responses.ts` owns Responses independently
of the existing Chat path. `google-native.ts`, `bedrock-native.ts` and cloud
credentials keep Gemini/Vertex, Bedrock and Azure service authentication explicit.
`src/provider-credential-manager.ts` mediates trusted Main status/CAS updates;
`src/provider-oauth-store.ts` selects the default shared auth file and imports
only linked missing legacy registrations. `src/oauth-session-store.ts` retains
`createEncryptedOAuthSessionStore(directory, sealer)` and the Windows DPAPI
adapter for explicit compatibility use. It requires an absolute trusted directory
and a supplied authenticated sealer, serializes refresh/commit, and has no
plaintext fallback. The default store does not require DPAPI or a system vault.

Model-level modality overrides affect provider wire serialization and cache
diagnostics together; stored history stays canonical. Cost estimates retain
unknown/nominal distinctions and measured cache-write lifetime partitions.
The detailed [protocol/storage boundaries](LLM_INTEGRATION.md) and
[Root/Space handoff](SDK_MIGRATION.md#feature_302-t12-h账号保持与可重试升级随-v0797-alpha12-发布)
are authoritative for integration, with real-service limits kept explicit.

## Post-alpha.10 SDK implementation alignment (2026-10-29)

`KodaXOptions.workMode`, Runtime settings/patch/options serialization,
`ClientSessionSettings` and daemon `sharedSessionSettings.keys` carry the same
`agent | coding | script` choice. The Host validates values and rejects active-Run
changes for both ordinary and CAS mutations. `null` removes the Session override;
stale profile config does not set a global work mode. `assertWorkModeAvailable`
checks an empty Script VM at selection/admission. Explicit profiles, children,
prompt overrides and tool-visibility policies retain their declared contracts.
Standalone Script uses `runManagedTask` and writable Session storage;
Host-persisted storage requires `appendSessionRecords` for atomic append, with
failure stopping the cell flow and no automatic side-effect replay.

`ClientItemReadOptions.part` includes `original`. Live items and canonical
history retain a saved tool `outputPath`; daemon history-original reads route
through `session.view.item`, then the owning Session reader. Host
`readSavedToolOutput` paginates 65,536 UTF-16 units while preserving the separate
display `text` offsets. Missing saved files reject, rather than succeeding with
a preview. Without a saved original reference, the normal body is returned.

`ClientViewItem.taskResult` omits the report's `summary` because the body is
already in `text`/full reads. `/session` transcript entries use
`KodaXTaskResultReport[]`, including optional identities and `unknown` status.
Live and restored paths share projection; independent notices are preserved.
A UI-only item (a retry, recovery, rate-limit or auto-compact notice) records
`beforeOutputId` or `afterOutputId` on the Host-internal `SessionViewItem`;
`boundedViewItems` strips both before a public `ClientViewItem` leaves the
Host. The anchors keep a notice ahead of the thinking and answer of its
attempt when in-page drafts are aligned with canonical history, when the live
view is merged and when history is restored. A full `mode: 'replace'` retry
that wipes the partial output of a failed attempt re-anchors that attempt's
recovery notices to `beforeOutputId`.
`SessionViewOwner` estimates complete thinking and identified tool-argument
text once per coalesced view. Partial arguments are transient memory, omitted
from public/persisted views and released at their lifecycle boundary.

Skill `allowed-tools` is parsed but does not restrict tools, hooks or dynamic
context; every call uses the Host permission mode, authorization and sandbox.

## Startup and resume projections (2026-10-15 source)

`FileSessionStorage.readActorSnapshot()` waits for its own queued writes and
reads the complete canonical metadata line in chunks under location/topology
and stable bundle boundaries. It does not migrate, repair, rebuild lineage, or
clone transcript bodies. Unknown Actor schemas and invalid metadata reject;
Runtime preflight retains its admitted Session coverage and Owner liveness
checks. Claimed live Actor controllers remain authoritative while their saves
are pending; admission is checked explicitly before a controller claims its
durable fence. Unclaimed Actors use the strict metadata projection. The Actor
section is replaced by its existing CAS writer and cannot be
changed by append-only `meta_update` records.

Display-history checkpoints taken while a Session has an active Run append
one `meta_update` with `uiHistorySkip`, `uiHistoryKeep` and `uiHistoryTail`.
A reader keeps `uiHistoryKeep` items of the history folded so far, starting at
`uiHistorySkip`, then adds the normalized tail. Item IDs and `outputId`s pass
through unchanged, so restore and draft marking behave as after a full save.
The record also repeats the effective title, `activeMessageCount`,
`lastMessageAt` and scope, because discovery reads only the last line. The
append happens only while the main file still has the identity this process
last wrote and fewer than 1MB of deltas are pending; otherwise the Session is
rewritten. The checkpoint after the last Run ends, and every full save,
rewrites the file with the folded history, so Sessions at rest carry no
deltas. Older readers ignore the new fields and see the history of the last
full save. The 150-item cap is unchanged.

Full Session saves and prepared tail appends maintain `lastMessageAt`; tail
metadata and source-verified resume index v8 carry the same fact. Message
provenance preserves time across compaction copies and forks. The shared
metadata projection and comparator serve storage, CLI, and SDK lists. Old
records use a reliable final persisted message timestamp when available,
otherwise creation time; list discovery does not backfill entire transcripts.
New list cursors encode the returned recency/creation/ID boundary, while prior
ID-only cursors retain their existing anchor behavior. Pagination is live,
not a retained snapshot.

**Session persistence architectural invariant (Issue 483 Stage 2, closed 2026-12-16):**
Disk is the single authoritative source of persisted conversation history; full
mutable conversation history is never cached across operations. `FileSessionStorage`
eliminates redundant full-file rewrites through no-op snapshot short-circuits
(`canSkipUnchangedSnapshot` + `syncedMainIdentities`), linear user-input and
compacted-session appends (`appendInputMessage`, complete Bloom Filter with
`archive_marker` verification), deflate-compressed conversation page cache
manifests (`CACHE_VERSION = 12`), bounded UI-delta chaining (1 MiB cap + torn
EOF recovery), and small file-identity-validated witnesses (`goalStateCache`,
`cleanArchiveBoundaries`, `staleResumeIndexSessions`, `expectedMainIdentity`
commit-phase verification). All local partial appends invalidate derived
witnesses rather than re-binding stale projections.

Agent cleanup defaults to its explicit global recovery API. Product exit uses
`scope: 'current-owner'`, backed by exact process-local registration references,
including incomplete records retained after root exit. A cleanup-local config
home scope binds filesystem operations and registration callbacks; it does not
mutate the Agent home singleton. Shared Runtime construction recovers history
after the Session-storage owner fence. Bounded process-identity batches share
the existing OS probe and preserve FILETIME/raw/Unix identity encodings; only
the current process's immutable identity is cached.

The existing Runtime `context.configHome` passes through tool execution into
the Agent registration scope, including nested constructed Bash invocations.
Run-specific recovery and its release callback bind that same home explicitly.
MCP providers capture the Host home separately from their cache directory and
pass it to each stdio transport, covering prewarm, lazy connect, reload, and
reconnect. Direct Skill Bash and frontmatter hooks use the same registry scope.
Preflight enumeration is unbounded by presentation page size and includes all
admitted scopes in batches of 48; unreadable active metadata fails the control
read instead of inheriting the display list's skip behavior. Product list
admission precedes its page limit.

## 1. Scope

This document maps product behavior to current code ownership. It is not an API
reference and does not duplicate every type. It should answer three questions:

- Where does this behavior live?
- Which package owns the contract?
- What must not be coupled across package boundaries?

## 2. Published Package And Build Entries

The development package version is `@kodax-ai/kodax@0.7.97`, which includes the v2
scoped Provider credential broker (ADR-068) and bounded daemon client
inventory on top of the v0.7.96-alpha.1 feature set and the v0.7.96-alpha.2
Windows boot-identity hotfix. The v0.7.96-alpha.1
pre-release separates trusted text transactions from platform shell
containment (FEATURE_295, Windows `sandboxRuntime:6`) and replaces the local
tool-result capacity hard gate with capacity-debt admission and a bounded
recovery ladder (FEATURE_296). The v0.7.95 maintenance
release makes Windows sandbox cleanup self-healing: the machine-global cleanup
Job is recoverable across reboots, recovery tickets repair without operator
input, background retries observe the exact daemon and supervisor process
generations, and dynamic worktrees register their cleanup policy at creation.
Stale learning locks and fullscreen terminal teardown are reclaimed safely
(Issue 301), and the coding runtime defers its completion signal until the
authoritative `KodaXResult` is finalized so A2A answers can no longer publish
an empty success (Issue 302). The v0.7.94 maintenance
slice lets Runtime text tools overlap a compatible live Bash lease through
the same ASRT workspace policy, rejects hard-linked sandboxed targets, trusts
Windows git `safe.directory` for authorized repo roots only (Issue 300), reads
linked-worktree / submodule relationship files through strict byte bounds,
observes text-helper stdin failures on the operation Promise, and
reports scheduled shutdown cleanup failures. A missing workspace directory
omits the concurrent text sandbox at Run start. Runtime advertises
`conversationHistory:2`. Explicit Skill invocation is independent of model
discovery. Skill `allowed-tools` does not restrict tools; malformed hook JSON is diagnosed;
`PostToolUse` still runs if an embedder result observer throws. Run settlement
observes finalization rejections and recovers an admitted `runId` without
replaying `runs.start()`. The v0.7.95 maintenance release
automatically retries same-boot Windows `unconfirmed-owner` recovery and clears
it only after an exact sandbox-user SID-idle proof. Learning locks with stale
zero-byte, malformed, or truncated owner data are reclaimed through unchanged
bytes/stat verification. Explicit Skill execution separates exact canonical
user input from execution overlays, rejects multiple active references, and
makes `PreToolUse` failure a denial. Terminal Run persistence failure publishes
`unknown`, or invalidates live Session observations when no durable event can be
committed. The v0.7.93 maintenance
slice observes a durable Windows `failed` shutdown outcome during orderly
exit wait, recovers previous-boot shared ACL markers only after a verified
boot change, and classifies Anthropic/OpenAI abort wrappers by isolated SDK
class identity. The v0.7.85 release
established
controller-wide bounded Actor progress
persistence, queue-aware terminal deadlines, root fail-closed fencing, and
automatic same-owner settlement recovery after an unknown durability boundary.
The v2 settlement contract separates Actor mutation order, process-local
storage dequeue, writer eligibility, cancellable pre-commit work, canonical
replacement, and full maintenance completion. Local storage queue backpressure
is unbounded by the file-lock contract; after dequeue, File Session storage
declares a 65-second eligibility bound around its 60-second writer-lock
contract. The five-second deadline begins only after eligibility. Actor state
commits at canonical replacement while the storage queue continues to serialize
cache, watermark, topology, hint, and lock maintenance. Same-owner repair uses
the same phased save contract, and terminal settlement observes an active
predecessor's canonical phase rather than waiting forever behind a hung rename.
Repair keeps a terminal turn already in the same-owner snapshot and verifies
only that it stays terminal; other intents must still match exactly
(`performUnknownSettlementReconciliation`, Issue 412).
A failed mutation goes through `settleFailedMutation`, which classifies a
started write as `committed`, `not_committed`, or `unknown` by reading back
revision and owner. An owner-takeover reload is bounded by the settlement
deadline. In the Runtime, `recoverActorDurability` gives the Run its failed
outcome through `finishUnrepairedActorRun` after a deterministic repair error
or the `RUNTIME_ACTOR_REPAIR_BUDGET_MS` budget, then keeps retrying until the
Runtime closes. After a deterministic error each retry is
`rebuildActorController`: once `activeEffectCount` is zero and the Run is no
longer Workflow-owned, it calls the Actor registry's `rebuild`. That opens a
fresh `CodingActorSession` whose `isOwnerAlive` reports the fenced
controller's owner as dead, and registers it only after `initialize`
succeeds; the fenced controller is then disposed without a write, only the
registered controller forwards health, and Runs queued on the old controller
are rebound to the new one. Workflow-owned Runs are handed over
by `releaseFencedWorkflow` (Issue 413).
The registry's `activeTurns` skips a claimed controller whose health is
`unknown`, so Host preflight does not count fenced turns. `closeRuntime` records
an Actor registry close failure, closes the remaining components, keeps the
owner liveness endpoint open, and rethrows. The daemon host's
`leavesOnlyActorTreesForRecovery` accepts a Runtime close that failed only with
`actor_shutdown_not_persisted`: it logs a warning, releases the profile lock, and
the shutdown outcome is `succeeded`.
Host preflight also skips a Run with a Stop request and a Workflow whose
snapshot carries `stop`. The agent loop awaits a tool or child agent that
ignores abort, so such work may never settle; `closeAll` does not await it, and
restart recovery interrupts the Run.
Same-owner repair and root abort close effect admission; the logical convergence
boundary also requires every exact tool execution admitted before the fence to
settle. The Session route then releases without waiting for the old root executor Promise.
An abort-ignoring provider cannot publish callbacks or start a new Runtime-
mediated effect after its fence.
The versioned `actorSettlementConvergence:2` capability lets new SDK hosts reject
older monolithic-save semantics while remaining backward compatible with hosts
that require v1. It keeps
Windows daemon containment before user code
can create descendants: the daemon is created suspended, assigned to a
kill-on-close Job Object, and resumed only after assignment succeeds. An
out-of-Job supervisor waits for daemon exit and Job emptiness. The public
`waitForRuntimeDaemonShutdown()` verifier requires that boundary plus the exact
durable cleanup outcome, while the `daemonShutdownVerification:1` capability
lets hosts require it. Legacy daemons are deliberately not upgraded in place
for this contract. The patch retains v0.7.82's causality and input-admission
contracts; FEATURE_287 remains planned for v0.7.93 and the Worker owner-lease
portion of Issue 256 remains open after v0.7.89 without a replacement target
assigned by this release.

The v0.7.94 source hardening keeps Run convergence inside
`src/sdk-runtime.ts`: successful and failed executor callbacks feed one
observed settlement chain, durable status outranks event-publication failure,
and total terminal persistence failure records
`run_settlement_not_persisted` while retaining the Session fence. The
v0.7.95 source additionally handles a terminal status rename that commits
before later status-lock cleanup throws: one retry may treat the reread record
as the local commit only when the complete public status is deeply equal; it
then emits the terminal event exactly once. A different terminal record
remains authoritative and is not republished.
`src/sandbox-runtime.ts` and Agent managed-child event handlers terminate
through rejection-observed cleanup paths. `src/runtime-daemon/transport.ts`
publishes the same typed disconnect facts to pending RPCs and lifecycle
subscribers and rejects oversized outbound frames before socket write.
Classified failures are normalized once into `failureDetail` and projected
unchanged through terminal failure events (or settlement `run.updated`), Run
result/status, and Session diagnostics when that fact exists.
The existing terminal `failureKind` remains the coarse compatibility field;
`providerErrorCode` is the stable KodaX classification, while
`upstreamErrorCode` is explicitly provider-controlled. `safeMessage` comes
from a bounded KodaX-owned template rather than provider response text;
provider-controlled identifiers are allowlisted and dropped if they contain a
run credential, a nontrivial prompt, or a registered/sensitive-name environment
secret. Header collections, response objects and stacks never cross the
Runtime boundary. The cause does, as `detail` (ADR-078): the error message and
its `cause` chain, built by `describeFailureCause` in `@kodax-ai/coding`. It
removes the run credential, the scoped Provider credential, registered and
sensitive-name environment values, Bearer/`sk-` tokens, `key=value` secrets,
URL userinfo and URL query strings. It reduces HTML to text, strips control
characters and caps the text at 1000 characters. The managed engine builds the
same text into `KodaXExecutionFailure.detail` and `message` when it ends a Run
on a final Provider failure.

Reconnect recovery belongs to the SDK host adapter, not the transport. After
admission returns `runId`, an adapter may create a replacement Runtime, verify
`runs.get(runId)` still identifies the same Session, and call
`runs.await(runId)`. It must not call `runs.start()` again. Transient connection
or daemon-health failures share one host backoff authority; permanent
initialization failure and host close settle all waiting result observers.

The v0.7.89 implementation adds `conversationHistory` projection rules that
hide replaceable managed context from ordinary topology while retaining the
physical audit track and fail-closed ambiguity. `web-search.ts` owns the
DuckDuckGo HTML → Bing RSS → Bing HTML bounded fallback and custom-endpoint
isolation. The coding runtime owns `RunScopedToolDefinition` materialization,
registry-first dispatch, permission predicates, and AMA/direct-engine tool wiring; the
Runtime daemon reverse bridge owns lease binding, revocation, catalog context,
and `host:` authorization. These are additive to MCP and do not modify Shell
or sandbox implementations.

The v0.7.90 patch extends the implementation boundaries without changing their
authority: `src/sandbox-runtime.ts` retires timed-out workspace sessions through
orderly close and gives cleanup its reset-grace deadline; the daemon host
serializes Error/aggregate/cause diagnostics; Agent lineage writes
`sourceEntryId` as the direct physical predecessor and preserves referenced
predecessors during archive slimming; and Coding's shared run-scoped tool
materializer normalizes open schemas to `{ type: 'object', properties, required? }`.

The v0.7.86 hardening adds atomic abandoned-inline-owner recovery, process-start
identity records for Runtime and learning locks, and a Windows sandbox owner
protocol. Sandbox effects acquire one durable owner marker per KodaX home,
serialize recovery across Runtime profiles, wait for process-tree termination
proof before ACL recovery, and fence later filesystem effects when attestation
is missing. Spawn, lease-release, and cleanup failures are preserved together
as lifecycle safety errors instead of being collapsed or triggering a replay.
POSIX workspace admission initializes Runtime-owned `KODAX_HOME` policy roots
before hashing the policy, waits only for workspace-local warm-up within the
Shell abort/deadline, and asynchronously retires a cached session after lease-cleanup failure; later
admission waits for that reset and remains fail-closed if reset is unconfirmed.

The v0.7.92 filesystem-effect coordinator lives in
`packages/agent/src/learning/store-lock.ts` (generic ticket queue) and
`packages/coding/src/tools/_internal/file-mutation-queue.ts` (direct / shell /
namespace leases). Queue tickets reuse the coordinator-lock token and heartbeat
while waiting; stale same-PID tickets are reclaimed only when they do not own
the exact lock file. Effect release writes a token-scoped `.released` marker
before the coordinator transaction that drops that owner. Managed terminal
ordering is owned by `packages/coding/src/task-engine/runner-driven.ts`:
`saveManagedRunBoundary` precedes `observer.completed`, and
`scheduleManagedTaskMaintenance` projects repo-intelligence and task artifacts
after the Run is no longer active. `src/sdk-runtime.ts` keeps managed
`onComplete` non-authoritative and requires `sandboxRuntime:5` plus
`crashOutcomeModel:2` so idle older daemons are replaced.

The v0.7.94 direct-text path used the coordinator plus an ASRT helper. That
historical path is superseded on all desktop platforms by FEATURE_295 and is not reachable
from controlled text tools. `withFileMutation()` remains only for legacy and
non-text filesystem effects; it is not the trusted-text transaction
primitive.

The v0.7.96 FEATURE_295 path supersedes that implementation on Windows, Linux,
and macOS. The
five controlled text tools no longer construct or receive a text sandbox
capability. Their shared transaction seam performs a preflight, acquires a
process-death-released kernel lock for one stable canonical namespace slot, reopens
and reauthorizes the target under that guard, reruns revision/identity CAS,
checks the candidate content computed by TypeScript, flushes a same-directory temporary file,
and atomically replaces or creates the target. Diff/LSP/presentation work is
outside the guard. A receipt carries the complete preimage and post-commit
revision so undo cannot overwrite an intervening user or shell write. A text
transaction starts no process and is packaged independently from shell
doctor/setup. Before first load, the Windows binding is hash-checked against the
embedded manifest and loaded in place from the install folder (ADR-104); no
text payload enters that check. The Windows slot mutex is inside a current-host-SID private namespace;
the restricted account cannot squat its public name, and process death leaves
no lockfile or recovery ticket. Unix uses a fixed per-UID system coordination
 root and private per-slot inode carrying kernel `flock`; the inode is inert
state, process death releases ownership,
 and native commit uses `openat(O_NOFOLLOW)`, `fsync`, rename, and parent `fsync`.
 Rename is the commit point. A later parent-directory flush failure or an
 unprovable rollback is surfaced as `committed_uncertain` with the complete
 pre/post receipt; callers reread and never retry blindly. Existing-file edits
 retain an Undo backup, and an uncertain Undo rebinds its receipt to the
 observed post-commit revision. New-file uncertainty exposes its missing
 pre-state in the structured error but creates no legacy delete-style Undo entry.
Its mode-`0700` Agent Home state root contains content-addressed artifact state;
the addon is loaded from a verified descriptor, and sandboxed shell policy
denies writes to both artifact and coordination roots. Unix replacement
preserves owner, mode, copyable extended attributes, ACLs, and user-modifiable
file flags or fails closed. Linux skips kernel-managed `security.*` attributes
while retaining `security.capability`, `user.*`, `trusted.*`, and POSIX ACLs.
macOS leaves kernel-managed attributes and storage flags such as `UF_COMPRESSED`
to the filesystem. Both platforms clear inherited ACLs on replacements when
the original had no ACL.
On Windows, commit holds a target delete/write reservation across the locked
final reread, revision CAS, and `FileRenameInformationEx` commit. POSIX rename
semantics keep compatible readers open while preventing a non-delete-sharing
reader or new writer from entering that narrow window. Legacy low-integrity
sandbox labels normalize to the destination's ordinary host integrity; higher
or unknown labels remain fail-closed.

Windows v2 Bash uses a different native sidecar. Bounded frames separate
control from target stdin and carry explicit close, output, error, terminate,
ready, and exit events. The runner verifies its host, constructs the restricted
policy token, creates the target suspended with explicit inherited handles,
assigns it to the Job before execution, then reports Ready and resumes. The
trusted host holds a nonce-bound private desktop whose DACL requires the exact
policy capability, so restricted targets initialize without using the
interactive desktop or opening a sibling policy's desktop. The
prepared invocation identifies native token isolation so Coding bypasses the
legacy effect gate and lease; no owner/reset/cleanup/poison transition spans a
command lifetime. The restricting set carries exact write policy capabilities,
shared-group read access, plus the dedicated account, per-launch logon, and Everyone
compatibility SIDs. Real nested Node/cmd/PowerShell probes require the account
SID, matching current Codex; Issue 309 records that an ambient-trustee child
DACL can therefore bypass a later root capability. The token default DACL still
excludes the account. Pre-alpha.4 exact sensitive-root denies are removed only
by the generation-8 legacy migration proof. Setup generation 10 preserves a
healthy fixed account identity and upgrades healthy generation 8 or released
generation 9 in place without
replaying that destructive cleanup. Setup writes a protected non-ready
`installing` marker, its elevated parent synchronously converges NUL compatibility
and profile read capabilities, and the caller then publishes the ready marker;
it does not prewarm system TMP. Ordinary command admission converges the same
stable read/deny/write capability ACE set for every canonical root; the command
token alone activates its authorized clauses. Admission never runs legacy ACL
cleanup or revokes another Session's shared ACL state. Windows shell Temp variables point to an
empty per-command directory under system TMP, preventing recursive writes to
the shared Temp/AppData DACL. Ordinary command cleanup removes only that unique
leaf, never the shared hashed parent. Native lifecycle/Job-drain proof settles
first; after that proof, Windows performs only a short bounded leaf-removal
retry and reports a warning if the leaf remains busy instead of changing the
command result. Before lifecycle proof, cleanup and terminal failures remain
fail-closed and cannot authorize host replay. Linux and
macOS prepare one
ASRT bubblewrap or Seatbelt/`sandbox-exec` command per invocation and keep no
KodaX workspace-session owner or filesystem-effect lease across its lifetime.
Protocol 10 requires a marker path and SHA-256 on every request. The native host
holds that marker without delete sharing until its resume/started proof is
durable. Warm ACL verification is read-only; effective inherited normal-token
access is accepted, while a missing exact restricted capability uses
`SET_ACCESS` and DACL readback without a cross-process target mutex.
Control-directory provisioning and migration are setup-only. Bare interactive
Windows CLI startup calls that existing boundary once when its pre-Runtime
generation check is stale. Concurrent callers share only the setup lock; after
the winner publishes generation 10, each follower rechecks and returns without
a second install. The caller then runs one host-fallback-disabled identity
command and reports ready only after target-start and exit proof. Print-mode,
daemon, SDK, and ordinary command admission never activate setup. A missing
content-addressed executable image may be atomically published by the first
execution; an existing image is never repaired by admission. Ordinary admission
performs local path/identity/hash verification and starts an independent
request/token/pipe/Job lifecycle. Windows `denyRead`
returns structured `unsupported_policy` before setup, DACL mutation, or target
start; ordinary start/exit creates no execution receipt. Setup alone retires legacy
receipts and their pre-cutover ACEs.
Before selecting Windows shell policy, `workspaceShellSandboxConfig()` creates
fixed host-owned Agent Home deny-write directories only when an actual requested
write root contains them. Merely placing `KODAX_HOME` below the system Temp path
does not widen that write policy because the shell receives a separate private
Temp child. This avoids both an `ENOENT` denial-root failure and a broad shared
Temp grant without introducing a mutex/queue.
The same policy masks every memory store a shell may read but not write:
`memory-scopes/`, each legacy `projects/<key>/memory/`, and since
v0.8.0-alpha.1 (Issue 484) the note stores `notes/` and each
`projects/<key>/notes/`. `notes/` is one of the internal Agent Home directories;
the per-project stores are enumerated when a write root overlaps `projects/`.
Setup generation 10 invokes one elevated native parent with a versioned,
digest-bound, single-use request below the protected control directory. It
synchronously converges NUL compatibility and profile top-level read
capabilities before publishing ready; no detached prewarm helper overlaps
ordinary admission. A target-start or terminal-proof failure, or trusted
terminal proof of runner/controller loss, immediately detaches that broker
generation from reuse. Existing holders may finish on the
detached generation, while new same-authority commands create a replacement;
detached processes still count against the fixed ASRT port capacity until they
actually exit. Each startup/control phase has its own 15-second bound without
shortening the caller's command deadline, and a caller-local abort or shorter
deadline does not retire a healthy shared broker.
Windows allow-root ACL changes are exact-root only. The target's enabled
traverse privilege reaches private descendant roots without rewriting ancestor
container DACLs, avoiding inheritance propagation through unrelated profile
trees.
Only the final Windows target is creation-time contained by KodaX. Issue 307
records the external ASRT runner's shared-account pre-main creation window;
post-spawn DACL hardening cannot close it, and current Codex retains the same
`CreateProcessWithLogonW` residual.
The following v0.7.95 helper lifecycle is historical and does not apply to
FEATURE_295 trusted text transactions. Sandbox backups used a canonical path minted from the opened helper identity;
undo rejects a subsequently changed canonical identity. Worktree create/remove
keep a process-local queue only for the same exact target path until the managed
Git process tree is proven drained; different paths and processes rely on Git's
own locks and do not acquire a KodaX namespace lease.
Historical text cleanup recovery was phase-idempotent. It applied to both ordinarily
drained and delayed-drain paths, caches a successfully read execution
attestation before deleting the broker file, retries a transient
workspace cleanup or policy reset, and does not repeat finished process-drain,
effect-process, or outer lease-release phases.
After `git worktree add` succeeds, the worktree tool validates and canonicalizes
the exact root, atomically persists it through the Runtime-owned Session
registry, and only then returns it. A persistence failure rolls the Git
worktree and branch back instead of exposing an uncovered path. Both shell and
trusted-text authority construction read that same live registry, so their
authorized roots remain compatible in the creating Run and later Runs. On load, each
root must again prove bounded `.git`, `gitdir`, `commondir`, `HEAD`, and backlink
records that resolve to the Session repository's common Git directory. Removal
captures the canonical root before Git deletes the directory, then removes and
atomically revokes it; an unregister failure makes the tool fail rather than
reporting a successful policy transition. When the Session root is a Git
submodule, its main common directory is accepted only if the canonical gitdir
is under `.git/modules/` and a byte-bounded `core.worktree` value points back to
that exact Session root; the newly registered candidate must still satisfy the
ordinary linked-worktree backlink checks. For a pre-correction Session with no
registry field, migration considers only an exact successful `worktree_create`
tool result retained in canonical messages or UI history and repeats the full
Git validation before persisting it. A successful retained `worktree_remove`
acts as a conservative tombstone across both evidence sources. Roots are never
inferred from directory names. If the create evidence is unavailable, the
background process must be stopped and the worktree removed/recreated through
KodaX once; an unregistered pre-correction root remains removable.

That historical release implemented Session-scoped event journals and cursor-bound
replay, the F289/F290 Memory review and lesson pipelines, and F292's
conversation-first Memory management. Terminal startup restores terminal Runs
from authoritative status records without replaying their complete event
journals unless queued interrupt input requires reconciliation. The semantic
repo-intelligence Worker retires after its warm cache becomes idle, while
Agent Home, learned-root, and Windows sandbox enforcement remain host-owned and
fail closed.

`package.json` exposes:

| Export | Build artifact | Source intent |
|---|---|---|
| `.` | `dist/index.js` | Root SDK and CLI-facing helpers. |
| `./agent` | `dist/sdk-agent.js` | Generic agent framework. |
| `./llm` | `dist/sdk-llm.js` | Provider abstraction. |
| `./coding` | `dist/sdk-coding.js` | Coding agent SDK. |
| `./media` | `dist/sdk-media.js` | Agent-layer media/input artifact helpers. |
| `./repl` | `dist/sdk-repl.js` | REPL/config/session helpers. |
| `./skills` | `dist/sdk-skills.js` | Focused skills subset. |
| `./mcp` | `dist/sdk-mcp.js` | Focused MCP subset. |
| `./session` | `dist/sdk-session.js` | Public session-management subset. |
| `./client` | `dist/sdk-client.js` | Product Client connect/ensure and data contract types; default for shared product integrations. |
| `./runtime` | `dist/sdk-runtime.js` | Stable host Runtime facade and daemon protocol/schema exports. |
| `./sandbox` | `dist/sdk-sandbox.js` | Explicit ASRT capability, setup/doctor, and host-owned contained execution. |
| `./a2a` | `dist/sdk-a2a.js` | Bidirectional A2A 1.0 client/server integration edge. |

The build path is:

```text
npm run build
  -> tsc -b tsconfig.build.json
  -> copy built-in skills and provider capabilities
  -> scripts/build-bundle.mjs
  -> scripts/build-dts.mjs
```

The bundle build also emits `dist/semantic-worker.js`,
and `dist/constructed-handler-worker.js`. These are explicit npm/binary
sidecars; CI builds them before tests so clean checkouts do not depend on
source-only Worker fallback resolution.

Only `llm`, `agent`, `coding`, and `repl` are workspace package build roots.

### CLI bundle budget

`scripts/build-bundle.mjs` fails the build when `dist/kodax_cli.js` exceeds
`5 * 1024 * 1024 + 380 * 1024` bytes (5,500 KiB = 5,632,000 bytes). The builder
and `tests/bundled-manual-budget.test.mjs` use the same expression. There is no
environment override and no automatic growth. The ceiling is a regression
tripwire, not a capacity cap ([ADR-086](ADR.md#adr-086-the-cli-bundle-ceiling-is-a-regression-tripwire-with-a-64-kib-reserve)):
it is the largest release CLI build plus a 64 KiB reserve, rounded up to a
whole KiB. The CLI is emitted as UTF-8 (`charset: 'utf8'`), so non-ASCII text
is not escaped; lone surrogates stay escaped. The bare-resume entry (`dist/kodax_resume.js`) is limited to 160 KiB and has its own
heavy-import and input boundaries.

Checks that run before the size check: the eager heavy-import boundary
(`STARTUP_HEAVY_IMPORTS`), exactly one provider-credential module, and lazy CLI
externals.

The size limit is a tripwire on growth, not a startup measure. Startup cost
comes from what the CLI evaluates when it loads, and the import boundary guards
that. Measured on 2026-11-22 (Windows, Node 22.23.1, median of 21 runs of
`kodax --version`): 69 KiB of bundled code added about 0 to 5 ms, while one
eager `zod/v4` import with the v2 method schemas added about 80 ms at 51 KiB.
`zod` is therefore in `STARTUP_HEAVY_IMPORTS`. The v2 protocol definitions load
through `src/runtime-daemon/host-rpc-protocol.ts`, a lazy CLI component that a
Host process imports once before it accepts connections, the same way it loads
`maintenance-scheduler.js`.

`KodaX-next-dev` ceiling, set 2026-11-29 when rc.3 to rc.5 were merged in.
Mainline's ADR-086 ceiling (5 MiB + 9 KiB) is measured on a CLI without the
protocol v2 Host, side chat and the FEATURE_318 CLI. This line has no release
run yet, so the measurement is the local Windows build after the merge: 5,319,202
bytes (5,195 kB), against 5,194,437 bytes for mainline `c8805cee4` built the
same way (+122 KiB). On mainline the local build was 9 KiB above the rc.4
release run, so a local measurement does not understate a release build. The
ceiling is 5,195 + 64 KiB. It resets to the first `KodaX-next-dev` release
run plus 64 KiB, and drops when the cuts below land.

On 2026-12-04 (after FEATURE_324 U01–U15/U14, FEATURE_325, FEATURE_326 and
ADR-097 landed on `KodaX-next-dev`), the local Windows CLI build measured
5,387,771 bytes (5,262 KiB, +67 KiB over the 2026-11-29 baseline: TUI v2
markdown/transcript/shell/interaction/focus/diff/welcome/terminal/session-title
modules plus rolling-image and pause/handoff runtime support). Per ADR-086,
the tripwire was reset to 5,262 + 64 = 5,326 KiB (`5 * 1024 * 1024 + 206 * 1024`).
After FEATURE_324 U16, U12, U13, U17 and U18 landed, the CLI bundle measures
5,309 kB (17 KiB free under the 5,326 KiB tripwire), to be lowered again when
FEATURE_314 T15 removes Host Protocol v1.

On 2026-12-05 (after FEATURE_327, FEATURE_328 S1–S4, and FEATURE_329 E1–E5
landed on `KodaX-next-dev`), the local Windows CLI build measured
5,496,362 bytes (5,368 KiB, +59 KiB over the post-U18 baseline: session
`readOnlyRoots` & `includeTemporary`, bash/glob/skill security hardening &
`path:read` hook, fail-closed `tool:after` hook, meta-tool `session.policy`
scoping, `provider.verify` / plane-split `provider.list`, and structured
`ViewItem.notice.code`; heavy-import and single-credential boundaries pass).
Per ADR-086, the tripwire was reset to 5,368 + 64 = 5,432 KiB
(`5 * 1024 * 1024 + 312 * 1024`).

On 2026-12-06, with FEATURE_333 V01–V19 on top of `KodaX-next-dev`
`0ae393598`, the local Windows CLI build measured 5,503,435 bytes (5,374 KiB),
58 KiB under the tripwire, which stays where it is.

On 2026-12-08 (after FEATURE_334, FEATURE_335, and FEATURE_337 landed on
`KodaX-next-dev`), the local Windows CLI build measured 5,565,922 bytes
(5,436 KiB, +62 KiB over the post-FEATURE_333 baseline: Host v2 rev 7 subagent
hook identity, `host_tool` per-tool timeouts and `lease.cancel`/`AbortSignal`,
`RunBudget` `maxTokens` and `wrapUpOnLastIter`, and `web_fetch` policy
hardening; heavy-import and single-credential boundaries pass). Per ADR-086,
the tripwire was reset to 5,436 + 64 = 5,500 KiB (`5 * 1024 * 1024 + 380 * 1024`).

History of this line's growth. On 2026-11-22 the outer limit was raised from
5 MiB to 5.25 MiB, with 49 KiB kept free below it; ADR-086 replaces that rule.
Measured CLI sizes: mainline `790eb3eb9` 5,170,933 bytes; `KodaX-next-dev` at
`e41739c03` 5,241,918 bytes (+69 KiB, mostly the FEATURE_308 memory store and
FEATURE_307 side chat); the protocol v2 work 5,411,581 bytes (+166 KiB:
the Host's v2 server about 125 KiB, the REPL's v2 client about 25 KiB). Cuts
made: the v2 protocol definitions became the lazy component above (-51 KiB),
and the v1 auto-mode settings helper moved from `kodax_cli.ts` into a test
helper. Result 5,358,395 bytes, with 94 KiB of reserve under the new limit.
Cuts rejected: loading `host-rpc.ts` and `host-view.ts` lazily as well (about
45 KiB) would put a second copy of `runtime-daemon/server.ts` and its module
state in the lazy component. Cuts still to come: removing the legacy memory
plane (FEATURE_309, about 115 KiB) and removing protocol v1 after its
deprecation window.

Complete static data stays in packaged, hash-verified resources rather than JS
literals. The Windows Effect Job and Sandbox SID probe programs live in
`packages/agent/src/runtime/windows-effect-job-programs.json`, unchanged byte
for byte with unchanged argv. They are loaded lazily on first Windows use and
checked against `WINDOWS_PROGRAM_HASHES`. A missing or modified file throws
before any process starts, and non-Windows entry points never read it. The pack
test checks the resource whitelist, that the root and standalone Agent copies
are identical, and both hashes.

Prompt text is packaged the same way, in
`packages/coding/src/prompts/static-text.json`, but that file is generated.
Authors edit `.md` sources under `packages/coding/src/prompts/text/`: the text
for a consumer `X.ts` lives in `text/X.md` as `<!-- @key name -->` entries,
and tool input schemas live in `text/tools/tool-definitions.schemas.json`.
`npm run prompts:text` regenerates the store, and `tests/prompt-text.test.ts` and
`npm run build` fail when the two drift. Keys name the surface and section
(`worker.plan-hygiene`, `tool.read.description`). Bodies are byte-exact and never
start or end with whitespace: separators between pieces live in the consumer's
join, so an editor cannot change them unseen. `packages/coding/src/prompts/rendered-prompts.test.ts`
snapshots the assembled Worker, child and tool text in `prompts/expected/`.

Each role has one prompt source. Every root entry (`runKodaX`, `startKodaX`,
`KodaXClient`, `createKodaXTaskRunner`, the Runner preset in
`default-coding-agent.ts`, Runtime `runs.start`) reaches `runManagedTask`, and
`task-engine/runner-driven.ts` renders the Worker from
`agents/worker-role-prompt.ts`. With the full Todo and collaboration tools (an
`ama` root) the Worker emits its full sections; otherwise it emits the trimmed
sections. No regex rewrite or second Worker exists. Each builtin tool has one
description, in `text/tools/tool-definitions.md`. `projectManagedToolActivation`
keeps that list the same for the whole Session: `worktree_create`,
`worktree_remove` and `session_history_read` always ride `tool_call` as direct
contracts written into its description, `visual_inspect` and
`visual_read_pixels` always stay behind `tool_search`, and `exit_plan_mode`
stays listed and is refused when called outside Plan mode. Nothing is added
to or removed from `tools[]` mid-Session; `tool_search` returns a selected
tool's full schema in its result. The direct Agent path follows the same
rule: `run-substrate.ts` passes no unlocked set to the exposure planner. The leaf
executor (`runLeafAgent` in `agent.ts`) runs child Agents, specialists and
one-shot digest or repair calls. It has no Worker and throws without
`systemPromptOverride` or `agentProfile.instructions`. `tests/f311-entry-matrix.test.ts`
pins every entry and both child kinds to one Worker and one tool text.

Application prompt specs (`context.prompt`, `KodaXPromptSpec` in
`execution-profile-contract.ts`) are admitted by `assertKodaXPromptSpec` in
`prompts/prompt-spec.ts` at `runManagedTask` (which `runKodaX` delegates to) and
Runtime `startRun`. Only the internal leaf executor rejects a spec, through
`assertPromptSpecOnManagedRun`. Under `omit`, `createRolePrompt` filters the
Worker section table by its guidance tag and drops the routing decision
summary. The `## Session Environment` block is emitted only when the agent
has a tool that uses the scratch directory.
`parallel-work` is tagged capability in both section tables, and the ULTRA policy
line is gated on `spawn_agent` alone, so both survive `omit` while the tool is offered.
`renderApplicationContextSections` emits one
`app-rule:KEY` or `app-reference:KEY` section per entry.
`managed-run-context-retention.ts` diffs those sections like any other and labels a
retired one "application rule KEY". The write-child system prompt appends
`renderApplicationRules` after project rules (`child-executor.ts`). The rendered rules
ride `parentAgentConfig.applicationRules` on the root tool context. Every Actor
turn runs against that context, so a child's own children inherit them.
`workflow-runner.ts` and `resumeWorkflowGenerationTurn` copy the same value into
Workflow child options. The profile reaches
the Run through `RuntimeExecutionProfile.prompt` and the daemon server's
`bindTrustedRunInput`. Generation recovery keeps `prompt` as declarative
context (`runtime-generation-recovery.ts`). Capability `promptSpec` v1 is checked
in `client-runtime-adapter.ts`, `execution-services.ts` and
`runtime-daemon/client.ts`. Tests: `prompts/prompt-spec.test.ts`, the
`worker.omit.*` snapshots, `runner-driven.compaction-context.test.ts`,
`workflows/workflow-runner.test.ts`, `tests/prompt-spec-descendants.test.ts`
and `src/sdk-prompt-spec.test.ts`.

Reset the ceiling when the build fails:

1. Reproduce the failure on the real builder.
2. Build a paired baseline that differs only in the changed modules, with the
   same esbuild options, input count and external import set.
3. Attribute the growth per module. A single unexpected block, such as a
   dependency bundled by mistake or an optional path imported eagerly, is the
   regression the tripwire exists for. Fix it rather than reset.
4. Move what can load on demand, and move complete data to packaged resources.
   Do not trim behavior to pass the gate.
5. If the rest is normal growth, set the ceiling to the largest CLI build in
   the latest release run plus 64 KiB, rounded up to a whole KiB, and record
   the reason in ADR-086.

Lower the ceiling the same way when a removal shrinks the CLI by more than
64 KiB, such as the v1 SDK removal or the legacy memory deletion, so the
freed space does not drift back unnoticed.

The release CI gate on the real universal artifact is authoritative. The
v0.7.97-rc.4 release run built the CLI at up to 5064 kB, which sets the
current ceiling.

## 3. Main Entry Points

| Area | Current file(s) | Notes |
|---|---|---|
| CLI bootstrap | `src/kodax_bootstrap.ts`, `src/kodax_resume.ts`, `src/kodax_cli.ts` | The bootstrap handles bare `-r` with a lightweight picker, then loads the full CLI only after selection. |
| Product SDK | `src/sdk-client.ts`, `packages/host/src/local-host-client.ts` | Node connect, ensure and spawn return a v2 `KodaXHostClient`. |
| Product data contract | `packages/coding/src/client-contract.ts`, `client-domains.ts` | Data-only business methods and view/history/interaction types; no Host instances. |
| Session display | `packages/host/src/session-view.ts`, `packages/host/src/client-history.ts` | Host-owned bounded views, complete canonical reads, identity and history projection. |
| Coding SDK | `packages/coding/src/agent.ts` | `runKodaX(options, prompt)` delegates through `Runner.run`. |
| Coding preset | `packages/coding/src/coding-preset.ts` | Declares the default coding agent and substrate executor. |
| Continuous SDK | `packages/coding/src/client.ts`, `running-session.ts` | `KodaXClient` and non-blocking session handle. |
| Runtime SDK | `src/sdk-runtime-public.ts`, `packages/host/src/runtime/assembly.ts` | The public facade exposes the embedded Host and owner helpers. Assembly wires the Session and Run services in the Host workspace. |
| Durable state lock primitive | `packages/agent/src/learning/store-lock.ts` | Exact state-file ownership where a subsystem still needs it; not part of shell/write/worktree admission. |
| File mutation ordering | `packages/coding/src/tools/_internal/file-mutation-queue.ts` | Same-path process-local ordering and inert compatibility lease exports; no cross-process command-lifetime fence. |
| Managed terminal commit | `packages/coding/src/task-engine/runner-driven.ts` | Session snapshot before completion; repo/task projection is asynchronous. |
| Runtime daemon | `packages/host/src/runtime-daemon/` | Versioned protocol/schema, socket transport, owner state/lock, host, client, and process launcher. |
| Generic agent | `packages/agent/src/primitives/runner.ts`, `agent.ts` | Layer-A Runner and Agent primitives. |
| REPL | `packages/repl/src/index.ts` | `runInkInteractiveMode`, classic mode, config/session exports. |
| First-run setup | `packages/repl/src/common/provider-setup.ts`, `packages/repl/src/interactive/provider-setup.ts`, `src/provider-setup-cli.ts` | Catalog-backed readiness inspection + revision-checked non-secret persistence, standalone pre-Runtime terminal flow, and CLI eligibility gate. |
| LLM providers | `packages/llm/src/providers/registry.ts` | Built-in aliases and custom provider registration. |

### 3.1 Runtime Host Facade

This is the Host runtime layer. Product and SDK callers use `src/sdk-client.ts`
(`ensureKodaXHostClient`, `connectKodaXHost`, `spawnKodaXHostClient`) and
`src/sdk-runtime-public.ts` (`createKodaXHost`) speaking Host protocol v2 (`kodax/2`). Host protocol v1
(`ensureKodaXClient`, `connectKodaXClient`, `createKodaXRuntime`,
`ensureKodaXRuntime`, `connectKodaXRuntime`, and `toKodaXProductClient`) was
removed in `v0.8.0-alpha.1` (FEATURE_314 T15). `SessionViewOwner` supplies
replacement views; complete history/item reads remain separate from display
limits.

`onStartupProgress` on local launcher entries observes the same
local launcher facts without new Host RPCs or polling. Observer work is not
awaited; failures use existing diagnostics and leave startup's result intact.
`initializing` carries one of modules/extensions/runtime/recovery/mcp/sessions/a2a/listener.
The child writes fixed display records into the existing bootstrap log; the parent
matches launch ID/PID and reads at most 4 KiB during an existing startup poll.
Absent observers disable the channel; no new RPC, health probe, timer or owner state is added.
Client `ready` and REPL `onBeforeRender` are separate connection/display boundaries;
see the [Client contract](CLIENT_CONTRACT.md#连接启动与所有权).

**Host library (ADR-094, FEATURE_321).** One Host, three ways to serve it:

| Module | Role |
|---|---|
| `packages/host/src/host-assembly.ts` `assembleHost` | Runtime (`createKodaXHostRuntime`), integrations, blob store and provider keys for one home; one `close()`. |
| `packages/host/src/runtime-daemon/host-core.ts` `createRuntimeHostCore` | Per-connection v2 peers, management, client lifecycle, the bounded close, daemon.log through a stacked diagnostic sink. Transports attach as `RuntimeHostListener`s. |
| `packages/host/src/runtime-daemon/host.ts` | The daemon shell for `kodax host serve`: endpoint, token, network listener, A2A, orphan/idle exit. |
| `packages/host/src/kodax-host.ts` `createKodaXHost` / `openKodaXHost` | The library Host: claims the home, assembles, starts the core, adds the memory transport (`host-memory.ts`). `openKodaXHost(options, { holder, serve })` is the internal form `--stdio` uses. |
| `packages/host/src/runtime-daemon/host-stdio.ts` | `attachHostStdio` (Host side) and `dialHostStdio` (client side): one frame per line, owner by `transportProvesOwner`, a malformed message → one failure with `id: null`, link stays; a line over the frame limit → one `limit_exceeded`/`invalid_frame` and end. |
| `src/cli/host-serve-stdio.ts` | `kodax host serve --stdio`: stdout carries only frames (other writes go to stderr), end of stdin closes the Host within the daemon close deadline, then exits. Refuses `--orphan-exit-ms` and `--sessions-dir`. |
| `packages/host/src/stdio-host-client.ts` `spawnKodaXHostClient` | Spawns `host serve --stdio --config-home <home> --held-for <client name>` with the loading Node and KodaX; 60 s first handshake; respawns on the same home only after a child once served; `detached` off on Windows so the child keeps the console. |

Rules the library Host keeps:

- `home` is an absolute data root. `claimRuntimePrivateHostHome` takes the
  daemon lock with `privateTo` = holder (the client name for `--held-for`,
  else this process). Launchers, `kodax host serve` and other private Hosts
  read it and fail with `home_private` (`privateHostHoldsHomeMessage`).
- One Host per process (`runningHome`). `setAgentConfigHome(home)` while it
  runs; close restores the previous value.
- Close order (`undo`, reversed): core close (bounded Run quiesce), assembly
  close, release the lock, `endHostWork` (bounded wait for queued note work, LSP
  shutdown, managed children under this home with `requireCurrentOwnerCleanup`),
  restore the data root, clear `runningHome`. A step that fails still lets the
  rest run and fails `closed`.
- No `process.exit`, signal handler or stdout write in the library path.
- `packages/host/src/headless.ts` exposes shared config, integrations, Session
  storage, permissions, commands and history projections to REPL.
  `tests/bundled-runtime-host.test.mjs` runs a Host
  from `dist/sdk-runtime.js` with a resolve hook and fails on any UI import.

**Host layout (ADR-075).** One Host serves each agent home (`homeDir` or
`KODAX_HOME`). It always uses the slot `RUNTIME_HOST_SLOT = 'default'`
(`packages/host/src/runtime-daemon/state.ts`): `runtime/daemon/default/` holds the lock,
`daemon.json`, token, log, owner policy, exit receipts and shutdown outcomes;
`runtime/profiles/default/` holds Runtime state (`runs/`, `session-settings/`,
`session-orders/`, `pending-inputs/`, `session-stops/`, `session-mcp/`,
`permission-grants.json`, `run-status-index.json`).
`sessions/.product-host/owner.lock` is the single-writer fence for the Session
storage root. Older clients may still run a Host in another slot (older Space:
`coder`); while it owns Session storage, `resolveRuntimeHostSlot` returns its
slot so passive connect and `kodax host stop|status|logs|restart` act on it,
and `readKodaXClientExits` reads every slot listed by `listRuntimeDaemonSlots`.
At startup the canonical Host merges each legacy `runtime/profiles/<p>/` into
`default` once and renames it to `<p>.merged-<YYYYMMDD>`
(`packages/host/src/runtime-daemon/profile-state-merge.ts`, ADR-075).

When the host is packaged Electron, daemon auto-start launches through an
internal Node bootstrap and scrubs `ELECTRON_RUN_AS_NODE` before loading the
daemon entry. Ordinary user children inherit the scrubbed environment. The
path requires Electron's `RunAsNode` fuse; disabling it requires an ordinary
Node/CLI-started daemon and attach-only SDK mode.

All forms expose `identity`, `sessions`, `runs`, `events`, `permissions`,
`workflows`, `config`, `catalog`, `mcp`, `artifacts`, and `status`. The
deployment-specific close contract is intentional:

| Form | `close()` | Sharing |
|---|---|---|
| inline embedded | closes private Runtime state cooperatively | no |
| daemon client | closes only that transport | yes |


Extension loading waits for ownership: `serveDaemonCommand` creates the
daemon-owned extension runtime inside the lease's `createRuntime`, after
`acquireRuntimeDaemonLease` has made this process the owner. A second
`kodax host serve` that finds the slot owned exits without creating one. At
Runtime creation the persisted per-Session MCP servers of every known,
unarchived Session are rebuilt together, not one Session after another.

`RuntimeSessionSettings.permissionMode` persists one of four profiles:
`plan`, `accept-edits`, `auto`, or `full-access`. `auto-in-project` is accepted
only at read boundaries and immediately canonicalized to `auto`. Legacy Auto
engine fields are ignored on input and omitted from new writes; Auto is always
Auto[LLM]. The optional `autoModeClassifierModel` remains a reviewer-model
override, while `config.json#autoReview.policy` supplies only the configurable
security-policy body.

Plan rejects mutations. Edits and Auto attempt the Runtime-owned workspace
sandbox first, with broad reads, workspace/platform-Temp writes (a private
per-command Temp child on Windows), external network,
and the inherited host environment. A completed sandbox execution is final and
silent. Only a proven pre-start denial or unavailable backend reaches Exec
Policy and then the Edits user boundary or Auto reviewer. A started or uncertain
target is never replayed. Full Access skips sandbox and Auto review and runs on
the host after Exec Policy; it asks only before deleting an important folder
(ADR-092).

Auto review is lazy and run-owned: sandbox success does not require a reviewer
model. Host-boundary review uses fixed role/schema and bounded input, a 90-second
attempt, and one 180-second retry only for timeout, provider, or invalid-output
failure. Explicit deny is terminal. Three consecutive denies, or ten of the
last fifty completed reviews in one turn, stop that turn without changing mode.
Infrastructure failure blocks the boundary and tells the Agent to choose a
safer route; it never opens an automatic permission prompt, falls back to Edits,
or switches to Auto[RULES]. A later informed natural-language instruction is
part of a fresh semantic review.

Daemon and embedded capability metadata advertise the same four canonical
profiles, the `auto-in-project` input alias, fixed reviewer attempts, and the
Runtime-owned boundary route. Capability checks accept `advertised >= required`;
auto-start may fence and replace an idle older daemon, but attach-only/busy paths
return a recoverable error without mutation. Version comparison follows SemVer:
an older idle owner is replaced, an active older owner is never force-killed,
and an older client does not downgrade a newer owner.
An invalid or otherwise non-comparable daemon version is a recoverable,
zero-mutation boundary; only a version proven older may trigger version
self-healing.

`sideQuery()` owns a fixed-field `SideQueryDiagnostics` envelope: provider,
model, effective timeout, elapsed time, retry count/wait, optional first-output
and stream durations, and a coarse terminal phase. It copies no prompt or
response content and does not invent connect/queue timings unavailable from
provider adapters. Guardrail tracing creates a pending child span before the
callback and finalizes its verdict/error after the await.

On a bare TTY launch, `src/kodax_cli.ts` runs the root-owned setup coordinator
before Runtime/extension/session creation. It validates every existing
core/MCP/Extensions/A2A active file, preserves readable legacy integration
declarations, and creates only missing active files/templates while holding
the shared configuration lock and rechecking revisions. Any invalid active
file fails before all writes and before the provider wizard. Only
`needs-provider` enters the non-secret provider interaction; selected providers
missing credentials preserve their existing error path. `kodax setup` invokes
the same coordinator explicitly, while `setup --help` returns before side
effects. Writers use SHA-256 revisions, same-directory temporary files,
restrictive modes, and atomic rename while preserving unrelated keys.

The embedded and daemon-owner hosts reuse the same service implementation in
`packages/host/src/runtime/`. Assembly supplies named dependencies to
`session-service.ts` and `run-service.ts`. The daemon attaches the transport
to that engine in `packages/host/src/runtime-daemon/host-core.ts`.
Protocol methods are schema-validated, run results preserve serialized errors,
and pending event notifications are bounded while a remote subscription id is
being established. Non-terminal persisted runs become `interrupted` after an
owner restart. Reconnection is explicit; automatic replay of an unknown
in-flight operation is forbidden.

Runtime events are a live in-process stream, not a persistence surface
(retired in v0.7.97, replacing the v0.7.85 per-Session journal). Each event
envelope carries `{ id, seq, time, sessionId, runId, turnId?, type, payload }`,
where `seq` is a per-Session monotonic ordering hint that starts at 1 in the
current process and resets when a Session is deleted and recreated; it is not
comparable across owner restarts. Emission is synchronous through an in-memory
bus with a short merge window, and committed events fire after the run-state
change they describe, preserving `run.input.delivered` ordering. Observation
snapshots record the current `seq` high-water: events with `seq <= snapshot.seq`
are already reflected in the snapshot, and live notifications carry strictly
greater values. Deleting or recreating a Session invalidates outstanding
observations with reason `runtime_changed`, so a consumer can never read a
stale snapshot against a recycled ID. Wire-level `event.subscribe` and
`event.replay` are gone; remote event consumption reuses the `session.observe`
notification stream and closes through the shared `subscription.close` channel.

Live provider output is not reconstructed from Run-wide cumulative text.
`output.segment.started` records `{ responseId, providerRequestId, mode }`
before the corresponding text or reasoning deltas. The shared reducer keeps
completed append segments, replaces only the active segment of the same
logical response, resets on a new `responseId`, and ignores stale deltas whose
`providerRequestId` is no longer active. Runtime events are live, with no durable
replay surface; `RuntimeSessionLiveProjection.outputSegmentsByRun` is the
effective reconnect/snapshot authority. New clients require
`liveOutputSegments:1`, so hosts do not need a checkpoint replay state machine.

The former exit-settlement ticket/rollback protocol is removed. Product clients
request explicit idle `host.shutdown()` and disconnect independently. Acceptance
is not proof of process exit; the local launcher performs existing exit and
ownership verification before replacement. It does not force-stop a busy owner.

#### 3.1.1 Shared Coder daemon consistency (FEATURE_269)

Low-level Runtime `sessions.observe(sessionId, listener)` installs a server subscription first,
takes a stable snapshot, and returns its `runtimeId` plus cursor. The daemon
client buffers at most 256 handshake notifications; overflow returns
`resync_required`. Consumers replace their derived projection on reconnect or
Runtime change instead of merging two authority epochs.

Product `sessions.observe` wraps this ownership boundary with replacement
`ClientSessionView` values and `onStatus`; it exposes no runtimeId/event cursor
and requires no client event reducer or replay log.

The former generic operation envelope/control journal is removed. Mutations
use their domain identities and concurrency guards: inputId, runId, Session
order, requestId and settings/grant revisions. A lost response does not permit
transparent mutation replay; clients query known facts and preserve uncertain
outcomes. Product input acceptance is Host-local, not a cross-restart global
exactly-once receipt. Existing atomic persistence remains owned by each domain.

The packaged daemon has one random token per `homeDir + profile`, protected by
the local OS-user filesystem boundary. Its host grants the advertised scope
set to token-authenticated connections. `clientInfo.instanceId` is stable
attribution; it is not an operation receipt or a per-application secret.
Renderer/model surfaces must therefore remain behind a trusted host such as
Electron Main and never receive the profile token.

Same-session run creation allocates a monotonic `sessionOrder`. `after_turn`
input is a real queued continuation run and accepts the same operation
contract. `interruptInput:1` routes input into the current active Actor Run's
process-local queue. A tool boundary drains accumulated interrupt inputs FIFO,
preserves their separate user-message boundaries, and emits one ordered
`run.input.delivered` batch before the next LLM request. When a managed Runner
or ordinary coding loop recognizes a terminal candidate, it synchronously
closes admission before any asynchronous finalization, drains every input
accepted before that line, and continues the same Run when the batch is
non-empty. If that batch arrives at the configured iteration ceiling, the loop
reserves exactly one additional generation turn so delivery cannot be recorded
without model consumption. Admission reopens only after the batch is committed.
Both the managed Runner and ordinary coding substrate permit only a fixed
internal number of lifecycle-reserved iterations beyond the configured ceiling
and close admission before the final absolute generation starts. An admitted
manifest's `maxIterations` remains a non-expandable governance cap. Failure,
cancellation, and terminal cleanup close admission before asynchronous teardown.
Ordinary coding rotates live-turn attribution for the queued prompt and commits
the preceding assistant response before continuing a COMPLETE signal. The
mechanism creates no continuation Run.
Run status exposes queued/delivered/terminal input state; terminal cleanup
removes undelivered queue entries. Runs without a same-Run safe Actor boundary
return `unsupported_capability`, while queued or terminal targets return
`stale_run`. Submissions after the atomic terminal boundary return
`interrupt_window_closed`; clients must restore the unsent input for retry
rather than silently converting it to `after_turn`. External aborts and
terminal errors also close the window. Non-terminal observer diagnostics do not
close a still-consumable window. AskUser and permission
registries expose pending lists and first-winner responses over transport.
They have independent owner deadlines. Permission defaults to five minutes;
expiry resolves as a typed `reject` with `cause: approval_timeout`; an SDK host
uses `handleRuntimePermissionRequest()` so owner resolution aborts its UI
prompt and a late answer cannot hold or revive the event chain. AskUser defaults
to no deadline (`userInputTimeoutMs:0`); explicit Host expiry produces
`{unanswered:true, reason:'timeout'}`, never a default answer. User skip and
non-interactive inability preserve their separate reasons. The same AbortSignal
linkage is used for embedded callbacks. A local UI timeout sends no answer;
Runtime `userInputs.respond` rejects a client timeout object as `invalid_input`
after validating request/Run/revision bindings. Stale bindings remain
`already_resolved`; rejecting an answer does not settle a valid question.
Permission request timeout overrides are non-negative safe integers bounded by
the Node timer maximum; explicit absolute deadlines must also fit that horizon.
MCP reverse elicitation carries the agent-layer AbortSignal through the same UI
surface and converts unanswered results to protocol `cancel`. Both user-input
and permission timeout overrides are non-negative safe integers no greater
than 2,147,483,647; `0` disables the respective timer.
Invalid values are rejected before embedded or daemon startup.
Persistent permission grants have one daemon-owned revisioned store. A concrete
permission request may expose opaque
Runtime-issued Session and persistent grant suggestions. Clients can select a
suggestion id but cannot submit or widen its hidden matcher. Command matchers
bind the normalized shell command fingerprint, effective cwd, shell family,
background mode, executable, and argv fingerprint; quoting or wrapper changes
remain distinct. Path matchers are limited to known built-in file tools and
bind one tool to one normalized absolute path, not to one Write/Edit body.
Extension, MCP, and other unknown tool shapes use an exact-call matcher even
when their input happens to contain a field named `path`, and are eligible only
for an in-memory Session grant. An `mcp_call` matcher binds the MCP tool id
only, because the arguments change on every call. High-risk, absolute-deny,
dangerous-pattern, and dynamically expanded shell calls never receive a
persistent suggestion. New grants are revisioned and audited; legacy
`toolName`/`sessionId` grants remain listable, matchable, and revocable but are
never created by the new flow.

The credential reverse bridge stores only lease metadata. It requests the
secret from the registering connection for a bound provider/session/run and
places it in `AsyncLocalStorage` only for provider execution. An active scoped
credential never falls back to daemon environment on provider mismatch. The
Host Tool bridge creates an extension runtime only for the bound run, bounds
result size/time, memoizes invocation handling client-side, and classifies a
lost dispatched result as `host_outcome_unknown` without replay.

`homeDir + profile` has one Coder owner-policy file and one cross-process fence
shared by daemon and inline ownership. CAS policy changes make rollback to
inline sticky. Partner compatibility depends on the embedder retaining its
existing distinct inline data/sessions root; Partner does not acquire or write
the Coder owner fence.

The SDK no longer writes an inline owner or changes the owner policy. A live
inline owner left by a KodaX from before `0.7.97-beta.6` fences daemon start
until it exits. Owner records include an optional process-start identity so PID
reuse cannot be mistaken for the original owner.

Actor Session snapshots separately persist one exclusive Runtime owner.
Current owners expose a Runtime-scoped loopback liveness challenge, so a
contender can distinguish that exact owner from an unrelated process that
reused its PID. A refused or completed mismatched challenge proves stale;
timeouts, unknown failures, and legacy owners without challenge evidence remain
fail-closed.

`runs.start({ options })` is transport-safe data across the daemon transport. The
client rejects functions, symbols, bigint, cycles, non-finite numbers, and
class instances. CLI integration additionally rejects known process-local host
bindings rather than deleting them. Host-specific callbacks/extensions must be
configured in the Runtime owner or use inline mode.

## 4. Coding Run Sequence

```text
runKodaX(options, prompt)
  -> applyFollowupEscalationToOptions
  -> Runner.run(createDefaultCodingAgent(), prompt, presetOptions)
  -> Agent.substrateExecutor
  -> runSubstrate
  -> provider stream + tool loop
  -> sidecar stop hooks as needed
  -> KodaXResult
```

Important contracts:

- `runKodaX` must return the full `KodaXResult` lifted through
  `RunResult.data`.
- `Runner.run` remains generic and cannot depend on coding-specific modules.
- Coding-specific state travels through `presetOptions`, not through global
  Runner configuration.
- The Worker checks current evidence, repairs findings, and owns final delivery.
- AMA strategy is selected stage by stage from the shared pattern catalog.
  Actor turns store validated opaque metadata; coding derives a bounded,
  fact-only `PatternTrace` for the existing Sidecar rather than adding a
  scheduler or quality gate.
- The tool loop is guarded deterministically (v0.7.97).
  `multi-instance/stall-detector.ts` keeps a 32-call window per task. An
  identical call (tool name plus input with volatile keys stripped) repeated
  since the last progress boundary raises a signal at 3 and blocks at 5; an
  alternating cycle of period 2-4 raises at 3 rounds and blocks at 5; one tool
  failing in a row warns after 4 errors, and a call to it after 8 ends the
  loop. A failed call never counts as progress, and read-only shell probes are
  one inspection family. The stall orchestrator turns a deterministic action
  into a `beforeTool` verdict at once, without the sidecar model, and three
  interventions in a row without progress escalate to
  `endRun: { reason: 'stall_circuit_breaker' }`. `KODAX_STALL_DETECT=0`
  disables the detector.
- `RunnerToolObserver.beforeTool` may return `{ block, endRun? }`. The Runner
  writes `block` as the tool result, does not execute the call, and with
  `endRun` returns after the batch settles with `RunResult.endedByTool` and no
  further model call, unless a handoff or terminal continuation applies. A tool
  result carries `endRun` the same way; a Script cell lifts a leaf's `endRun`
  into the cell result. On this line the managed engine does not read
  `endedByTool`: the Run reports `COMPLETE` without a signal reason (Issue 480).
  A progress boundary is decided by tool name: a tool that an embedder, an
  extension or a Host lease adds is never one (Issue 481, open).

## 5. Provider Design

`packages/llm` owns provider concerns:

- `providers/registry.ts`: built-in alias registry and custom provider loading.
- `providers/provider-capabilities.json`: capability metadata snapshot.
- provider implementations: Anthropic, OpenAI, compatible providers, CLI
  bridges.
- `side-query.ts`: out-of-band provider calls for verifier-style use.
- shared stream/result types and error normalization.
- `agent-runtime/stream-handler-wiring.ts`: stream timers and the
  runaway-stream guard (v0.7.97). `RunawayStreamWatch` aborts a channel that
  repeats, once it has streamed 16,384 characters: a period of at most 512
  characters over the last 2,048, or at most four distinct 64-character chunks
  in the last 4,096. `RunawayStreamError` (`RUNAWAY_STREAM`) passes through
  the recovery pipeline without a stalled-stream retry or non-streaming
  fallback.

Built-in aliases are:

```text
anthropic, openai, deepseek, kimi, kimi-code, qwen, zhipu,
zhipu-coding, zai-coding, minimax-coding, mimo-coding, mimo, ark-coding,
gemini-cli, codex-cli
```

For `kimi`, `providers/provider-capabilities.json`, `cost-rates.ts`, and the
OpenAI-compatible request serializer jointly define the public K2.7
Code/HighSpeed and K2.6/K2.5 contract. K2.7 rejects thinking-disable requests;
K2.6 emits the required wire toggle. Optional live-key tests are gated and do
not run during the default offline suite.

For `kimi-code`, the default is the direct upstream `k3-256k` Model ID.
`kimi-for-coding` remains available for K2.7 Code beside the 1,048,576-token
`k3` tier and `kimi-for-coding-highspeed`. The Anthropic- and OpenAI-compatible
serializers carry K3 reasoning through `thinking.effort`, default omitted
effort to `high`, and preserve explicit disable semantics. Media capability
metadata keeps `k3-256k` image-capable and video-unsupported. Public Kimi and
Kimi For Coding credentials remain separate.

The 2026-10-24 K3.1 additions use a separate `kimi-k3.1` reasoning preset:
`kimi-code/k3.1-pro` and `k3.1-pro-highspeed` emit native Messages
`thinking: {type: 'enabled'}` plus `output_config.effort`;
`kimi/kimi-k3.1-pro` and
`kimi-k3.1-pro-highspeed` emit top-level Chat Completions `reasoning_effort`.
Both always think, default to `max`, support low/high/max, reject explicit
`none`, and omit legacy nested `thinking.effort`. Existing defaults and K3
contracts are retained. Capability metadata exposes up to 1M context
(subscription plan permissions still apply); public K3.1 requests 131,072
output tokens and subscription K3.1 retains the 32,000 per-turn cap. The
[provider guide](../public_docs/configuration/providers.md#kimi-k31-routes)
records official sources, the successful subscription stream/tool replay,
the seven user-level request matrix, the unconfirmed high self-report,
and the public-account balance limitation on live verification.

For the Zhipu Coding Plan aliases, `provider-capabilities.json` defines both
`glm-5.3` and `glm-5.2` as 1M-context routes. `zhipu-coding` and
`zai-coding` and `ark-coding` all default to 5.3 while keeping `glm-5.2`;
`ark-coding` retains the `glm-latest` alias. `registry.ts` sends
the chosen ID verbatim. The GLM-5.3 reasoning preset maps none/minimal/light/low to low,
medium/high to high, and xhigh/max/ultra to max. Its Anthropic-compatible
serializer emits adaptive thinking plus `output_config.effort`; an attempted
disable is normalized to low because this model does not support disabled
thinking.

The 2026-10-28 Ark catalog adds DeepSeek V4.1 Flash/Economy, GLM-5.3 Flash,
and Kimi K3.1 Pro/K3/K2.8 Preview without changing the Coding endpoint or
default model. Model capacities follow Ark's exact integers, not direct-provider
limits; image admission is enabled per route in the Agent media registry.
DeepSeek V4.1 overrides the existing Anthropic preset's thinking strategy to
adaptive, which Ark requires for effort. Its low/high/max mapping differs
from the old direct-DeepSeek profile (xhigh maps to high on Ark V4.1).
The existing forced-tool fallback also recognizes Ark's "does not support"
rejection so K3.1 can recover without disabling thinking. The
[Ark provider contract](../public_docs/configuration/providers.md#ark-coding-catalog-refresh-2026-10-28)
records capacity sources, live text/image/tool acceptance, Kimi toggle
differences, and legacy model retirement limits.

The same-date MiMo/MiniMax refresh is documentation-based only. MiMo Coding
and its existing public mirror replace retired V2.5 IDs with V2.6 Pro/Flash,
using exact 1,048,576 context / 131,072 output limits and the generic thinking
toggle. MiniMax Coding defaults to M3.1 Flash at the documented `.cn`
Anthropic endpoint: native five-level output effort, always-on adaptive
thinking, server-default max for auto, and local rejection of explicit off.
Its 524,288 output ceiling is distinct from the recommended 131,072 budget.
On 2026-12-03 MiniMax Coding added M4 (same profile, 262,144 output
ceiling, live-verified) and dropped M3/M2.7/M2.7-highspeed, which M Plan no
longer lists.
The [provider contract](../public_docs/configuration/providers.md#mimo-and-minimax-coding-refresh-2026-10-28)
records official sources and offline verification; no credential or model
request was made for these changes.

OpenAI-compatible provider configuration carries
`maxOutputTokensField: 'max_tokens' | 'max_completion_tokens'`. A model
descriptor overrides the provider value; absent configuration uses
`max_completion_tokens`. DeepSeek V4 Flash and Pro use separate reasoning
presets so their effort aliases do not drift, while legacy
`deepseek-v4-openai` configuration migrates by known model ID and preserves
Pro-like behavior for unknown IDs. Capability metadata marks both routes
text-only, and cost tracking keeps their base/cache rates separate.

`KodaXProviderStreamOptions.promptCacheKey` is separate from the transport
`sessionId`. Coding derives a domain-separated SHA-256 value from the stable
logical context ID: the root uses its resumable Session identity and a child
uses `${root}/agent/${encodeURIComponent(canonicalAgentId)}`. The managed Worker, the leaf executor, retry,
max-token continuation, non-streaming fallback, and compaction reuse the same
value. `disablePromptCache` omits it. Anthropic- and OpenAI-compatible
serializers emit the protocol field only when `promptCacheAffinity` is enabled;
built-in Kimi Code, public Kimi, and official OpenAI are verified opt-ins, while
custom gateways default off. `provider.cache.diagnostics` reports a separate
`promptCacheAffinityHash` only when the configured Provider applies the key;
the hash does not enter `requestEnvelopeHash` because routing metadata does not
change prompt bytes.

`context.cacheAffinityKey` replaces the Session identity in that derivation.
A host passes it on `session.create` for one-off Sessions that share one
system prompt and tool list (a group chat or a scheduled job). The Host keeps
it in the Session runtime info, the root key is derived from it, and a child
Agent's key from it plus the Agent id. A temporary Session (`temporary: true`)
gets no scratch directory, so its prompt has no `## Session Environment`
block. A `customProviders` entry may declare `baseProvider` to inherit a
built-in provider's model list, limits, reasoning settings, cost rates and
wire details; `builtin-base-provider.ts` honors it only while the protocol
and the normalized `baseUrl` are the official ones.

The Session's last completed root model request is recorded in
`prompt-cache-warmer.ts` (bounded to 16 Sessions). A compaction summary
request reuses its tools, system prompt, reasoning setting and
`promptCacheKey`, projects the current messages with the wire projection of
the main turn (`resolveManagedWireTools`, `buildManagedWireSystem`,
`projectManagedWireMessages`), and sets `messageCacheBreakpoint` to the
recorded message count, so the provider reads the cached prefix and writes
only the new tail. The record is used only while it is from the same provider
and model and its boundary still matches the stored transcript
(`recordedMatchesStoredTranscript` for `/compact`, a role check for
automatic compaction); a compaction commit clears it. Without
`compaction.reasoning` the summary request inherits the recorded reasoning
setting. Side queries (`sideQuery`, the LLM judge, the blob summarizer) pass
`messageCacheBreakpoint: 'none'`.

`KodaXRunScopedConfig.sessionId` names the conversation; it is not a provider
option. Coding's `deriveRunScopedConfig` sets it from
`contextIdentitySessionId ?? session.id ?? enclosing scope`, so a child agent
uses its root's id and a nested run without a session keeps the enclosing one.
`runInSessionScope(id, fn)` covers paths outside `runKodaX`: Host workflows,
REPL `/compact`, the runner-driven managed task (its id is generated before the
first request) and the provider capability probe. `requestHeaders()` in the LLM
package adds `X-Session-Id` when the id passes `isWireSessionId` (visible
ASCII, 1-128 characters) and no `x-session-id` header is already set. Every
HTTP provider sends requests through `requestExtensionFetch` or calls
`requestHeaders` directly. The Host removes a caller's
`contextIdentitySessionId` from run options.

`generateSessionIdSync()` returns UUIDv7: a 48-bit Unix millisecond timestamp,
then version and variant bits, with the remaining bits from `randomBytes`.
Host `create` and `fork` accept a caller id only if it is 1-128 characters
from `[A-Za-z0-9_-]`, is not a Windows device name, and does not start with
`archived-`. Session scratch directories truncate ids at 128 characters. REPL
`/clear` with messages calls the same save-then-`startNewSession` helper as
`/new`.

Codex CLI `turn.completed` usage maps `cached_input_tokens` and
`cache_write_input_tokens`; Gemini CLI `result.stats.cached` maps cache reads.
The shared CLI event and pseudo-ACP path preserve those optional counters
without adding them to input totals. Parsers retain explicit zero, omit invalid
or absent counters, and reject malformed required core usage instead of
manufacturing all-zero records. Runtime realtime/latest diagnostics preserve
the same property-presence contract through JSON persistence and daemon
transport.

ACP conversation IDs and native CLI resume IDs are distinct namespaces. The
pseudo-ACP bridge starts a new ACP conversation with no CLI resume argument,
binds that ACP ID only after a `session_start` event reports a non-empty native
ID, and uses the native ID on later prompts in that same explicit
conversation. `KodaXAcpProvider` caches ACP sessions only for an explicit
transport `sessionId`; stateless calls create and release a fresh ACP session
and cannot share a process-global default. A non-zero CLI process exit rejects
the ACP prompt instead of becoming an empty successful completion. Provider
singletons share one in-flight connection promise and clear it after failure;
overlapping prompts for one explicit conversation are rejected before they can
replace active stream routing. Normalized CLI error/failed-completion events
and pre-aborted requests fail closed. Reconnects obtain a newly constructed
pseudo transport rather than reusing closed streams, abort operates through
the bridge-held reader/writer endpoints, and disconnect closes a pending
handshake immediately. A transport closure invalidates the connected client
and its ACP-session map before retry. A successful completion event is not
returned until the CLI generator has been exhausted and its process exit
validated; normal exhaustion without a completion event is rejected.

Custom provider design must remain data-driven: protocol, base URL, API key env
var, default model, reasoning preset/profile, multimodal support, forced tool
support, timeout normalization, and session semantics belong in provider
config/capabilities.

## 6. Tool Registry

Built-in tools are declared in
`packages/coding/src/tools/tool-definitions.ts`.

Each definition carries:

- `name`,
- human-readable LLM description,
- JSON input schema,
- handler function,
- side-effect classification,
- optional classifier projection.

Tool handlers live beside their definitions under `packages/coding/src/tools`.
The registry consumes flat data; avoid hidden factory layers or circular
dependencies.

Current tool families:

- file: read/write/edit/multi-edit/insert/undo;
- shell and search: bash/glob/grep/web/code/semantic/LSP;
- repo intelligence: overview, changed scope/diff, module/symbol/process
  context, impact estimate, cyclic dependency checks;
- MCP: search/describe/call/resource/prompt;
- child tasks: dispatch/send/stop/output;
- product state: goals and todos;
- construction: tool generation, agent generation, self-modify staging.

`bash` on Windows is hardened (v0.7.97). `shell-execution/resolver.ts` passes
a `powershell` / `pwsh` command as a UTF-16LE Base64 `-EncodedCommand` with a
UTF-8 output preamble and, on Windows PowerShell 5.1, an exit epilogue, and
refuses before spawn when the encoded command line would exceed 32,767
characters. `tools/bash.ts` fails closed before spawn when `cmd.exe` would
receive a heredoc, a multi-line inline interpreter script or a raw newline,
which cmd used to truncate silently. `context.allowBackgroundShell: false`
rejects `run_in_background`, and in Script mode folds `bash` into
`script_exec`. The role prompt's `## Environment` block names the active
shell through `formatShellDefaultHint`.

## 7. Permissions And Guardrails

Permission enforcement is runtime behavior, not just prompt text.

Key concepts:

- permission modes come from REPL/CLI options and config;
- tools declare side-effect class;
- Plan rejects mutations; Edits and Auto[LLM] first attempt the OS sandbox;
- sandbox completion is final authority, while only a proven pre-start
  denial/unavailability reaches host Exec Policy and the profile boundary;
- Auto review returns allow/deny only at that exact host boundary and never
  manufactures a shared permission request; an allow produces one host attempt;
- Full Access samples the profile once at Bash entry and skips sandbox, Auto
  review, and approval prompts, and asks only before deleting an important
  folder (ADR-092); explicit forbidden rules and Codex dangerous-command
  policy can still block;
- trusted-local workflow scripts require explicit confirmation;
- extension Stop decisions are respected; missing result evidence is reported as unverified.

`gitRoot` constrains the session repository boundary. `executionCwd` is the
working directory used to resolve relative operands and is independently
validated to remain inside that boundary. Path extraction must not treat quoted
Python, JavaScript, or regular-expression source inside a shell command as a
path. Permission `inputPreview` is a bounded, credential-redacted JSON object
that remains parseable even for a large write input and records the effective
execution directory. Tool exposure removes `exit_plan_mode` unless an
`events.exitPlanMode` approval bridge exists for the active run.

When `context.shellExecution` is present, `normalizeShellExecutionContract()`
admits only version 1 and the bounded `pwsh` / `powershell` / `cmd` / `bash` /
`zsh` forms. Host arguments cannot override KodaX command, persistence,
profile, server, or working-directory flags. `resolveShellExecution()`:

1. canonicalizes the effective cwd;
2. inherits the host bootstrap environment while removing only the fixed
   KodaX/Electron execution-control variables;
3. loads the selected profile and trusted setup in that cwd;
4. captures the environment through a random framed payload with timeout and
   output bounds;
5. validates and filters it again before explicit-interpreter execution.

The in-memory cache key includes normalized contract bytes, canonical cwd,
Session scratch identity, and a generation. TTL is capped;
`refreshToken`, daemon restart, or `clearShellExecutionEnvironmentCache()`
invalidates the result. In-flight probes are waiter-counted: one cancelled
caller does not kill another caller's shared probe, while the last waiter
terminates it and cannot populate the cache. Native children, nested Actors,
Workflow leaves, and deterministic evaluators inherit the contract. Exact
command permission matchers bind the interpreter family and contract SHA-256.
No contract keeps `shell: true` plus the legacy process environment.

Shell command targets inherit the host environment, including ordinary
development identity. A fixed internal deny set removes KodaX/Electron
execution-control variables. The legacy `sandbox.envPass` config, environment,
and SDK input is inert and is not written or advertised by new clients.

The default terminal bindings keep Shift-Tab for the four permission profiles
and Shift+Enter for newline input. Rapid changes enter the per-Session Runtime
settings queue in input order, so the final visible mode is also the final
persisted mode. `auto-in-project` and legacy Auto[RULES] inputs normalize to
Auto[LLM]; `/auto-engine` no longer exists.

Shell containment is the first authority for Edits and Auto[LLM]. Windows uses
the native v2 runner and Linux/macOS prepare one ASRT invocation per command.
A completed sandbox invocation returns its result without permission or LLM
review. A proven pre-start denial/unavailability reaches Exec Policy and the
profile-specific host boundary; an allow can start the host target once.
Post-start or uncertain failure never retries the target. Full Access skips the
sandbox and reviewer, goes directly through Exec Policy, and asks only before
deleting an important folder (ADR-092). The `/sandbox` command and
`tool.sandbox` events expose diagnostics without entering ordinary history.
The separate `src/sdk-sandbox.ts` API deliberately has no such fallback:
`runKodaXSandboxed()` returns a typed `unavailable` result when containment
cannot run. POSIX completion additionally requires an applied target-start
observation; only a proven wrapper spawn failure returns `backend_launch_failed`
with bounded diagnostics. A spawned wrapper without target-start authority is
`execution_uncertain`. Request authority travels on
broker stdin and target-start/fallback authority returns through a bounded FD3
frame bound to the invocation and expected backend; the target never inherits
that descriptor. Missing or invalid authority is `execution_uncertain`, not a
retryable not-started result. Broker-control collection and request cleanup
settle independently, so a control close/error/overflow cannot bypass cleanup.
Background execution is acknowledged only after the wrapper exposes an OS PID;
asynchronous spawn rejection is handled by the same proven pre-start boundary
and is never rendered as `PID: undefined`. Per-command settlement and output
capture attach immediately after spawn, before start attestation, so a fast
target cannot exit through an unobserved lifecycle window. The internal
workspace-shell adapter allows broad
host reads, including Agent Home, credential locations, and global Git
 configuration. Writes remain bound to canonical workspace roots and system
 temporary directories. The standalone SDK executor keeps its caller-owned
 filesystem boundary.

Windows v2 no longer injects the protected native artifact-cache root into each
request's `denyWrite`: the native control boundary already prevents direct
sandbox access, and the redundant deny collided with that verifier. Historical
cache-root deny ACEs are not automatically removed: SID shape, mask, owner, and
the surrounding canonical boundary still cannot prove whether an individual
entry came from KodaX or an administrator. Provisioning preserves such denies,
and ordinary admission no longer treats their presence as a request-policy
conflict.

Do not add a new permission bypass path for convenience. Route effects through
the tool layer or an existing capability API.

## 8. Child Task Coordination

Child Agents are controlled through one Runtime-owned Actor/Turn tree:

- `spawn_agent`, `send_message`, and `followup_task` start or steer work;
- `wait_agent` yields for scoped mailbox activity; `list_agents` observes the
  current tree; `agent_output` reads a known Actor/Turn result;
- `interrupt_agent` requests active-turn cancellation;
- one scheduler, mailbox, event stream, and root-owned work budget cover native,
  constructed, Workflow-owned, and external turns.

The work budget (ADR-088) counts model turns of the root Run and every
descendant. The managed adapter charges each root turn, and `run-substrate`
charges a descendant's turn to `context.managedWorkBudget`. Tool calls, Script
leaf calls and Actor admission are free; admission refuses a new Actor turn once
the budget is spent. The default is 500. Before the next root turn,
`needsMoreWorkBudget` asks at 90%. Each approval adds 500, and Stop throws
`WorkBudgetStop`, which ends the Run with its transcript and `limitReached`.
Without `askUser` the budget extends silently. Turns the user approved outrank
the 500-turn runaway fuse: a pass that reaches the fuse continues in a fresh pass
while the budget has room. A Script cell bounds its leaf calls with its own
`maxCalls` ledger.

The model sees child capacity as a fact, not as arithmetic. The ACTOR CAPACITY
block in the first request states how many child Agents the session runs at
once, and either how many are free now or that none is. The runtime refresh
resends that line when the free count changes. A single-slot session gets one
line saying `spawn_agent` is rejected. `AgentTurnScheduler.reserve` remains the
backstop. It counts active turns only, so idle Actors hold no slot. When none is
free it throws `AgentLimitReachedError`, and `spawn_agent` returns a structured
`agent_limit_reached` result with the limit, the active count and a next-step
hint. Workflows wait on `waitForAgentCapacity` and retry instead.

The model-visible `wait_agent` schema contains only `timeout_ms` (10 seconds to
1 hour, default 2 minutes). The handler subscribes to the caller's MessageQueue
with read-register-recheck, does not consume the wake message, and returns one
of `mailbox`, `user_input_pending`, `wait_expired`, or `interrupted`. The
Runner's next-turn hook drains background priority only when the previous tool
set included `wait_agent`. Ordinary tools drain user-priority traffic: real
user prompts remain real turns, while urgent Actor follow-ups remain synthetic.

Message mode determines transcript authorship. `prompt` becomes a real user
turn. `agent-message`, `task-notification`, and `system-reminder` become
synthetic Runtime context; completion metadata is preserved for deterministic
Todo/receipt handling. Actor event snapshots and long-poll remain separate SDK
and daemon APIs, so removing raw-event selectors from the model tool does not
remove SDK telemetry capability or require a control-plane version bump.

Completion delivery is crash-recoverable. Actor snapshots persist completion
messages, acknowledgement IDs, and an explicit pending-root-delivery set;
initialization republishes only completions in that set. Legacy snapshots lack
the set and do not infer replayability from historical mail. The Coding
projection deduplicates by scoped child-task
`turnId`, so a hard restart restores a missing process queue while a same-process
Runtime rebuild does not duplicate an entry that is already pending.

Actor identity outlives an individual Turn. Capability ceilings are inherited,
concurrency and budget admission are atomic, and stale mutations conflict on
the Actor revision instead of silently joining newer work. The main Worker uses
children for bounded parallel investigation or specialist work. Children do
not own final response. With a Host, a child's report reaches the running
turn at its next step or starts a turn through the Session wake inbox;
without a Host, `spawn_agent` waits in the tool call.

The full Actor revision remains the persistence and general mutation fence.
Strategy admission uses a separate admission revision that advances only for
Actor/Turn state relevant to accepting work; progress and mailbox updates do
not invalidate it. Coding serializes only the brief admission section, keyed by
a stable identity shared by every client bound to the same Actor tree, so
validation and mutation are ordered while admitted child Turns continue to
execute concurrently. Legacy snapshots and custom clients fall back to the
full revision and per-client admission identity.

`packages/coding/src/orchestration/pattern-catalog.ts` is the shared semantic
source for the six AMA/Workflow pattern names.
`pattern-strategy.ts` validates optional `quality_strategy` metadata at the
coding boundary, while `pattern-trace.ts` derives delegated-stage facts from
trusted Actor Turn metadata and result envelopes. The agent controller stores
the metadata opaquely and prevents a running Turn from switching strategy.
Root-only work creates no synthetic stage; old or unsupported paths carry no
fabricated trace.

The queue routing key for user follow-ups is derived from the session and root
Actor. MessageQueue, StreamingContext, and the
Ink queued-input view all filter by that same key; a process-global
`agentId: undefined` bucket is not a REPL session contract.

## 9. Stop Hooks And Result Review

The main agent verifies each requested requirement with actual tool and rendered evidence before delivery. The built-in `visual-review` skill covers static images/charts, paginated documents/slides/sheets, interactive web/app/terminal/canvas/3D surfaces, and temporal video/animation results. Missing capabilities and unchecked scope are reported as unverified. An ordinary read-only child reviewer may contribute findings within the same Run; the main agent owns repairs and the final answer.

Generic Stop hooks remain in `packages/agent`. The coding runner composes extension `turn:complete`, goal accounting/continuation, and child/mailbox waiting without a completion judge. Host goal tools mutate the existing lineage atomically; clients never save a replacement journal. Goal tools belong to the root Run and are hidden from every child. Each descendant provider call reports its net tokens to the root binding, which folds them into the next root settlement instead of writing the journal concurrently. Run terminal status does not certify quality. Historical verifier messages remain display-only and never replay tools.

The optional Artifact API is delivered through the main package's four
`/artifacts` subpaths; its private workspace is not published independently.
The main tarball preserves `dist/artifacts/{dist,skills,LICENSE}` so worker,
DOCX browser and skill-relative paths remain valid. Renderer dependencies are
root dependencies, and core startup does not import those modules.
`ArtifactExecutionPort` is shared by standalone Node
and existing-Host consumers. File `VisualSource` records actual source/dependency
hashes; surface provenance records its target/observation without inventing a
file hash. PNG evidence records hash, dimensions and a kind-matched locator;
paginated batches also record actual total pages and page geometry. DOCX page
count is render output, with native Word/WPS fidelity unverified. `readEvidence`
validates provenance and current bytes. Host images stay in existing attachment
channels and bounded `sessions.readItem` byte chunks, outside stdout/history text.
Managed fixed argv remains bound to the admitted Host even across bundles;
permissions, sandbox and Stop settlement keep their existing owner. Detailed
operations, unsupported formats and pre-release migration are defined in
[Artifact SDK](ARTIFACT_SDK.md); no quality API or renderer owner is added.

## 10. Sessions And Storage

Session behavior spans agent, coding, and repl:

- `packages/agent/src/session-lineage`: lineage model and compaction helpers.
- `packages/repl/src/session/public-api.ts`: public session SDK.
- `packages/repl/src/interactive/storage.ts`: file-backed storage behavior.
- coding runtime records snapshots, runtime session state, and result metadata.
- `SessionData.uiHistory`: optional bounded replay cache for sanitized terminal
  tool groups. It is a display projection, not the canonical model transcript.
  Resume must first derive and bound visible history from canonical `messages`;
  a non-empty, sparse, or damaged `uiHistory` may enrich that baseline or add
  explicitly display-only entries, but must never suppress canonical
  conversation items or create ordinary user/assistant/thinking conversation.
  Presentation-only synthetic completion events (`agent-completed` and legacy
  `task-completed`) are the exception: a non-empty `uiHistory` owns whether the
  CLI displayed them, while headless/no-cache restore derives them from messages.
  Failed-turn Assistant summaries, historical sidecar feedback, and terminal
  errors may also be marked `presentationOnly: true`; valid text items make an
  otherwise context-empty Session resumable, persist exactly once across write
  retries, and replay in that order without entering canonical model context.

Public session APIs should preserve id-based usage while allowing storage layout
to evolve. New storage features must be backward-compatible with old JSONL
records whenever practical. Host code should treat `loadSession()` as active
model context, `loadFullTranscript()` as append-order scrollback, and
`uiHistory` as an optional replay hint. Ordinary chat uses
`readConversationHistory()` or Runtime `sessions.conversation*`; it is neither
the active model context nor the raw audit stream.

Transcript entries expose both physical and logical identity. `entryId`
identifies the persisted lineage node; `logicalId` is stable across cloned or
forked copies; `sourceEntryId` points at the direct physical predecessor copy when an entry
is a clone, so every chained-compaction generation stays addressable (until
v0.7.89 it addressed the transitive root source). These fields support audit inspection but do not authorize a host
to fold by `logicalId` alone. The Session-owned ordinary-conversation projection
validates provenance and topology, reports unresolved ambiguity, and supplies
revision-fenced physical boundaries; `loadFullTranscript()` continues to return
raw append-order scrollback.

`FileSessionStorage.loadFullLineage()` is the storage-owned merge of the main
JSONL and island sidecar. Sidecar entries win for the same stable physical ID
because they carry the exact pre-eviction payload. Public transcript projection,
Runtime search, and model-facing history recovery all consume this one merged
lineage rather than independently guessing from `[compacted]` placeholders.
One shared evidence predicate excludes system/control entries, hidden-only
content, current and legacy synthetic history checkpoints, and compacted-body
placeholders from both search and direct read. Metadata ID ranking activates
only for a sufficiently specific direct identifier query, avoiding accidental
matches from short terms embedded in random IDs.

Rewind audit markers are stored as `rewind_marker` lineage entries. They are
visible through `loadFullTranscript().transcriptEntries` for host UI/audit, but
they are context-silent: `loadSession()` and `loadFullTranscript().messages`
exclude them. The public `/session` subpath also exposes `compactSession` for
host-triggered imperative compaction.

### Agent-home retention (ADR-074, Issue 400)

Agent-home state is removed in only three ways. Any path not listed here is
never removed automatically.

**Automatic expiry** (`src/runtime-daemon/home-retention.ts`,
`HOME_RETENTION_RULES`). The ready Host runs it in its idle maintenance round,
after the abandoned-publication sweep and behind the same preflight gate. The
round runs only when attached clients are the only blocker and no background
work is pending. Paths are relative to the agent home (`~/.kodax`); `*` is any
real child directory.

| Path | Kind | Untouched for | Why nothing reads it |
|---|---|---|---|
| `runtime/profiles/*/runs/*/events.jsonl` | file | 30 days | Run event journal retired by `01d8a487d` |
| `runtime/profiles/*/runs/*/event-journals.json` | file | 30 days | same |
| `runtime/profiles/*/runs/*/events.watermark` | file | 30 days | same |
| `runtime/profiles/*/session-events/` | directory | 30 days | same |
| `runtime/profiles/*/event-sequence` | file | 30 days | same |
| `runtime/profiles/<p>.merged-<YYYYMMDD>[-n]/` | directory | 30 days after the merge | legacy profile state already merged into `default` (ADR-075) |
| `runtime/test-filesystem-effects-*/` | directory | 30 days | filesystem-effect ledger retired by `2f6751d19` |
| `runtime/model-filesystem-effects.json` | file | 30 days | same |
| `runtime/model-filesystem-effects.lock.queue/`, `runtime/model-filesystem-effect.lock.queue/` | directory | 30 days | same |
| `sandbox-runtime/kodax-asrt-{observation,shell}-<pid>-<uuid>.json` | file | 30 days | writers removed by `c7d31f954` |
| `sandbox-runtime/workspace-<pid>-<uuid>.json` | file | 30 days | writer removed by `80a205022` |
| `sandbox-runtime/runner/` | directory | 30 days | runner moved to `%LOCALAPPDATA%\KodaXNativeArtifactsV3` (`27bb8536e`) |
| `runtime/processes/children/.unresolved/<pid>.<uuid>.json` | file | 90 days | evidence only; no code reads it back (Issue 398) |

- Age is the newest modification time anywhere in the target. A rename keeps
  the mtime, so an `.unresolved` record ages from when its child was registered.
- The walk uses `lstat` and never follows a link or junction. A target of the
  wrong kind is skipped.
- Each round examines at most 256 targets and resumes the walk in the next
  round. A completed pass starts again after 24 hours of Host time.
- Several profile Hosts may expire the same target. `ENOENT` counts as already
  done; `EBUSY`, `EPERM`, `EACCES` and `ENOTEMPTY` are counted as `retained` and
  retried on the next pass. Any other error ends the pass, is reported, and the
  next round starts a fresh walk.
- Never matched, even beside an expired path: `status.json`,
  `generation-recovery.json` and the Run directories themselves,
  `agents/tasks/*/events.jsonl`, `workflow-runs/*/events.jsonl`,
  `sandbox-runtime/kodax-asrt-gate-*`, `acl-poison*`, `acl-recovery.lock.queue`,
  `recovered-markers`, `read-policy-v2.json` and active `children/*.json`
  registrations.

**Writer bounds** (`src/runtime-daemon/state.ts`, `host.ts`). `daemon.log` is
renamed to `daemon.log.1` once it reaches `RUNTIME_DAEMON_LOG_MAX_BYTES`
(2 MiB). The active file is never truncated, because several serve processes
append to it. A Windows sharing denial leaves the cap soft for one append.
`readRuntimeDaemonLogLines` reads `.1` and then the active file. The Host
persists `info` and above; `debug` goes to stderr only with
`KODAX_DIAGNOSTICS_STDERR=1`.

**Explicit Session delete** (`removeDeletedSessionRuntimeState` in
`src/sdk-runtime.ts`). This applies only to the Host's `sessions.delete` path,
after the Session file is gone and `onSessionDeleted` has released the input
queue. It removes the following in the Host's runtime directory and storage
root:

- `session-settings/<id>.json`;
- `session-orders/<id>.json`;
- `pending-inputs/<id>.json`, only if its list is empty, so inputs another Host
  queued are kept for it to report;
- the Session's execution-fact folder. On the default storage root this
  includes the legacy v1 file.

It keeps:

- `runs/<runId>`: Run records are addressable by `runId`, and they anchor the
  order fallback scan, so a recreated Session id keeps numbering monotonic;
- `session-stops`;
- tool results: a file name cannot prove which Sessions reference it, and the
  REPL already removes unreferenced artifacts after a reference scan;
- `media/mcp` and `.traces`: not keyed by Session;
- the historical memory review inbox (writer retired under FEATURE_309, Issue 401);
- every other profile and storage root.

Each step that fails emits a `warn` diagnostic and the delete still succeeds.
Other delete paths keep their existing behavior: `kodax -s delete`, the public
`deleteSession`, the REPL fallback, retention and dedupe.

### Side chat (FEATURE_307, ADR-081)

Code: `src/side-chat.ts` (bindings, letters, tool runtime), `src/sdk-runtime.ts`
(`sessions.openSide`, side Run setup, delivery and wake),
`packages/repl/src/interactive/storage.ts` (`saveSideSnapshot`),
`packages/repl/src/ui/components/SideChatPanel.tsx`.

- **Identity.** A side Session id is `side_<parent key>_<32 hex>`, where the
  parent key is a hash of the parent id. Orphans stay findable by the prefix
  when the binding file cannot be read.
- **Bindings.** `<runtime dir>/side-chats/<parent key>.json` lists the
  bindings of one parent: owner principal, branch, boundary and letters.
  `openSide` reuses the binding for the same owner, parent and branch.
  It first discards `preparing` bindings left by a crash (calls run inside the
  parent's gate). A failed open discards the half-made Session and still
  removes the binding, then rethrows the original error.
- **Snapshot.** `saveSideSnapshot` copies the committed parent prefix. A
  dangling `tool_use` falls back to the last complete round. A duplicate
  `tool_use` or an orphan `tool_result` throws. Goal and label entries are
  dropped, thinking blocks are removed (a thinking-only message becomes
  `[Earlier reasoning omitted]`), and parent `system` messages become `user`
  reference material. A synthetic boundary message (`SIDE_BOUNDARY_TEXT`)
  ends the snapshot. The side Run's system prompt is `SIDE_INSTRUCTIONS`.
- **Tools.** The side Run's registry is `read`, `glob`, `grep` (within the
  execution policy) plus `send_to_parent({ text, wake? })`. `sideToolRuntime`
  forwards the Session's `emit` and `runHook` so `tool:before` policy hooks
  still run, but not its tools.
- **Letters.** At most 4,000 characters (`MAX_SIDE_LETTER_CHARS`) and 20
  undelivered (`MAX_QUEUED_SIDE_LETTERS`); `sideLetterRejection` returns the
  reason as a tool error. A letter enters the parent as a synthetic user message
  (`_synthetic: true`, `_source: 'side-chat'`) with sender, letter id and text.
  The Host reconciles by side Run id plus tool call id, so a retried call keeps
  one receipt. A letter whose parent branch changed is not delivered; its
  receipt says so.
- **Wake.** `wake: true` starts one parent Run with a Host prompt saying the
  side agent asked for the resume. A parent with no Run record of its own does
  not wake and the tool returns `Waiting for the next authorized parent run.`
- **Visibility.** A parent view lists receipts only for bindings its requester
  owns (`SideChats.visibleTo`). A caller without a principal is an embedded
  caller and sees all bindings, the same rule as `admits()`.
- **Delete.** Deleting the parent deletes its side Sessions. A corrupt binding
  file is renamed `.corrupt-<timestamp>` with a diagnostic, and the orphan side
  Sessions are found by id prefix and removed with their settings, MCP storage
  and run state.
- **REPL.** The panel renders through the live transcript row model
  (`visibleSideItems` → `clientViewToHistoryItems` →
  `buildHistoryItemTranscriptSections` → `TranscriptRowRenderer`), keeping the
  newest `terminalRows − 10` rows (at least 5). A `send_to_parent` tool row is hidden once its
  receipt exists. The footer marker (`running`, `needs approval`, `new reply`)
  covers side chats opened in this REPL process and never enters the transcript
  or a request. `/side end` stops a running side Run, then deletes the side
  Session; with unread letters to the parent the first `/side end` only reports
  the count and a second one with the same count discards them.

### Session wake (FEATURE_323, ADR-096)

- **Inbox.** `src/session-wake.ts` keeps one `SessionWakeState` per Session
  (pending wakes, delivered ids, the automatic-turn count and the hold) and
  persists it under `runtime/pending-wakes/`, apart from pending user input.
  `add` drops a known id and keeps the newest 50. `hold` records `stop`,
  `limit` or `client` with `waitingFor`. User input clears the count and
  the hold.
- **Delivery.** `sdk-runtime.ts` starts a wake Run when the Session has no
  active Run and no queued user input; its id derives from the Session and
  the first wake. A running Run takes its requester's wakes through the side
  message hook. History messages with `_source: 'session-wake'` carry
  `inputIds`; on load those ids count as delivered.
- **Child reports.** `moveRootMailToWakes` turns `/root` mailbox reports
  into wakes once no Run is active, keeping each report's `taskResult`;
  `wakeTaskResultFields` puts them on the message as `_taskResult(s)`.
  A Workflow started by `workflow.start` (its Run is known to the Host) is
  acknowledged without a wake.
- **Outliving the Run.** A Run binds its Provider requests to its abort
  signal through async context, which a spawned child would inherit. The
  coding Actor executor rebinds each turn's requests to the turn's own
  signal, so Stop does not cut a background child's request. A child
  interrupted by any other abort fails instead of completing empty.
- **Execution.** `resolveWakeExecution` (registered by the Host core) picks
  the Session's lease or Host defaults when the requester's last Run there
  ran on them (`sameRequester`: subject when both have one, otherwise
  principal). Otherwise the wake waits with `client`.
- **Background shells.** `packages/coding/src/tools/background-shells.ts`
  keeps a `SessionBackgroundShells` per Session: register, list, stop,
  stop all, monitor batching (one second, 30 lines a minute) and the end
  notice. `runService.runningBackgroundShells()` feeds the daemon's
  `pendingBackgroundWork`, so idle exit waits. `archive` calls
  `stopBackground` first. The REPL's `/exit` asks through
  `confirmBackgroundExit` (`packages/repl/src/commands/background-command.ts`).
- **Schedules.** `src/session-schedules.ts` parses five-field cron, stores
  each Session's schedules as JSON under `runtime/schedules/`, arms one
  unref'd timer for the nearest firing and fires missed ones once on start.
  A turn whose first input is a schedule wake gets `schedules` that refuse
  `create`.
- **Messages.** `sessionMessagesFor(record)` lists admitted, non-side
  Sessions (at most 50) and adds a `session_message` wake to the target with
  the sender's requester. Errors name the reason: the Session itself, a side
  chat, empty, over 10,000 characters, closing Host, unknown target.

## 11. Skills

Skills live under `packages/agent/src/capabilities/skills`.

Invocation has two distinct trust paths:

- model invocation sees only metadata whose `disableModelInvocation` is false
  and the model `skill` tool rejects disabled entries;
- explicit user or SDK invocation can load every enabled Skill. REPL head
  commands (`/<name>`, `/skill:<name>`) and in-query slash tokens use the text
  after the token as `$ARGUMENTS`, then inject the expanded Skill for that turn.

Busy Ink follow-ups that resolve to a known Skill remain raw, user-authored
queue entries with `delivery: host`. Worker mid-turn drain and leaf-executor interrupt drain
never splice those entries directly into model context;
the next host round performs the same resolve, expand, policy, hook, and
finalize pipeline as an immediate invocation. Built-in and extension slash
commands keep their existing mid-task guard. Both the managed Worker and the leaf executor inject the active
Skill's full expanded content exactly once, including Workflow children
that use a specialist `systemPromptOverride`.

Child delegation trusts only the structured `skillInvocation` supplied by the
host. That active Skill and its resource roots propagate to read/write children
even if the objective does not repeat its name. A slash token or `<skill>` block
present only in a model-authored child objective cannot manufacture user
provenance; it remains a model-tool request and therefore still observes
`disableModelInvocation`.

Tool policy is runtime-owned. Isolated transports carry only an enforcement
marker and rehydrate the Skill policy plus Pre/Post hooks from the runtime's
trusted registry; a bound registry is authoritative and absence fails closed.
Host registry objects and hook command strings never cross the JSON boundary.
Hook shell commands still require the runtime permission broker, and runtime
completion waits for all admitted `PostToolUse` hooks to settle.

Model `skill` loads use this same policy/hook lifecycle within their owning Run.
The public `Runner.run(createDefaultCodingAgent())` substrate entry installs
and settles that lifecycle too, without duplicating a `runKodaX` owner.
Static instruction loading remains available under action restrictions and
still passes Host authorization. Activated action policies compose by
intersection; fully substituted inline dynamic commands pass the same Skill
restrictions before either the Host executor or the standalone safe executor.
Repeated loads of the same revision do not restart hooks. A changed active
Skill requires a new Run, preventing new instructions from using old authority.
When a tool batch contains Skill loading, its other actions are deferred until
the next batch, including when loading was denied or cancelled. The model must
read the instruction or failure result before planning those actions.
Model preferences apply to the next Provider request. `context: fork` requires
explicit Host invocation and is rejected before model-side dynamic expansion;
the model tool does not create a second execution boundary.
Skill tool results include only the Skill expansion and newly supplied Skill
guidance; existing Host prompt overlays remain in system context.

Formal discovery uses `gitRoot` when supplied, independently of execution cwd
and Learned Area identity. Root and leaf Runs omit the model catalog when the Skill loader
is unavailable; an already expanded explicit invocation remains usable.
Rediscovery invalidates full-body caches, including loads still in flight.

Markdown Agent bindings pass their behavior instructions through `agentProfile`
instead of converting them into a complete prompt override. The managed Worker
replaces only its identity with the profile instructions and keeps its working
guidance, the admitted model catalog and any explicit active Skill. SDK entries
and the public Runner preset share that composition, because every root Run is
managed. A caller's explicit `systemPromptOverride` goes first and replaces the
KodaX identity and guidance; KodaX still appends its runtime sections
(environment, Memory, Run Context trust). Root and leaf prompts use the same
loader-visibility check before disclosing a catalog.
Profile verification defaults, per-task verification overrides and execution
guidance reach root requests through the Run Context envelope;
retaining the Skill catalog does not drop those existing obligations.

The Skill trigger has one owner: the model catalog section. It asks for a Skill
only when a description clearly covers the request. It also gives the no-match
path and the slash/args handling, and says that guessed names fail. Worker
texts do not restate it. Routing labels are
marked as a keyword guess the request overrides, so they cannot imply a Skill
either. `tests/skill-trigger-surface.test.ts` pins these conditions on the
assembled first-turn request.

Runtime default and Markdown bindings use the common bounded formatter over
their admitted Registry entries. Catalog omission never changes the binding's
authorized names or revisions; the pinned Registry still rejects rediscovery
and requires a new binding to adopt changes. Caller-supplied opaque Skill prompt
contracts retain their existing semantics, including the formal/learned
composition path; this fix does not silently rewrite those Host instructions.

Explicit Skill preparation and queued Skill references use the executing Host's
config home for user Skills, matching the model-loading root. Host-scoped reads
build a fresh Registry rather than sharing the process-global project singleton;
two Hosts using one project cannot reuse each other's user Skill bodies. Project,
shared `.agents`, plugin and built-in precedence remain in effect.

Project discovery checks `.kodax/skills` before `.agents/skills`, then the
existing user/plugin/built-in roots. Formal roots are scanned recursively in
stable name order, stopping at each `SKILL.md` directory so support files do
not become separate Skills. Hidden directories and `node_modules` are skipped;
physical-directory tracking prevents symlink/junction cycles. Same-name
precedence emits a `skill_shadowed` diagnostic with both source paths without
marking discovery incomplete.

The model catalog, including its instructions and notices, is bounded to
8,000 UTF-16 code units. Single-line descriptions use at most 500 units and
argument hints 80; complete entries are included in discovery priority order.
Shortening or omission is reported both in the prompt and through the
`skill_catalog_shortened` diagnostic. Omitted entries remain registered and
explicitly invocable. This bounds disclosure; it does not rank Skills for a
particular natural-language request or add automatic filesystem watching.
Unknown-Skill errors refer callers to that disclosed catalog, without repeating
registered names (including disabled and budget-omitted entries). The requested
name is JSON-escaped and bounded before it is echoed.

Recoverable result truncation also observes the active invocation's read
policy. If any matching `PreToolUse` hook could refuse a read, results
remain complete inline. This check is conservative,
including hooks that might ultimately allow the read; it never runs a hook
speculatively or bypasses Host/Skill authorization. Explicit and model-loaded
Skills share this rule, and multiple active policies intersect. Existing
capacity-debt handling remains responsible when an intact result cannot fit.
AMA input paging uses the same live policy and restores canonical input before
reusing a cached page when recovery authority changes.

Arbitrary Host callbacks are evaluated only for real calls. A Run retains
snapshots of its already-authorized spilled results. If an actual `read` of an
owned locator is refused or fails, the next Provider request restores the
matching prior result from memory, including native images, while retaining the
read failure unchanged. Both direct and bridged calls use this rule; unrelated
paths and modified receipts cannot restore content. This grants no filesystem
authority and works even after the saved file disappears. Further spills in
that Run remain inline, and cached user-input pages return to canonical input.
Canonical history stays unchanged; snapshots are cleared when the Run settles
and are not durable across Runs or Host restart. Normal capacity handling still
applies to the restored request; restoration does not promise that arbitrarily
large originals fit a model context or survive transcript compaction verbatim.

`user-invocable` remains parse-compatible with existing `SKILL.md` files, but
enabled Skills always report as user-invocable and the field is not used as an
execution gate.

Core modules:

- discovery and plugin paths,
- skill loader and frontmatter parsing,
- skill registry and resolver,
- LLM expansion,
- built-in skills copied during build,
- `packages/agent/src/learning/learned-skill-driver.ts`:
  `importApprovedLearnedSkills`, which a Host runtime calls at start to copy
  each approved (`active_learned`) learned Skill into
  `<configHome>/skills/<slug>/SKILL.md` once. It never overwrites a Skill,
  only reads `learned/`, and writes `.learned-skills-imported.json` in the
  Skills root so later starts do nothing. Its record reader and the shared
  filesystem locks in `runtime/file-lock.ts` remain in use.

KodaX does not create Skills on its own (ADR-085). Learned Skills do not load:
discovery reads user, project, plugin and built-in Skills only.

The published `@kodax-ai/kodax/skills` subpath is a focused subset of agent
capabilities. It should not require importing the full coding package.

Host-owned file mutation sinks keep their own namespace-integrity checks.
Ordinary Agent Home descendants, including `agents/*.md`, Sessions, tool
results, and intermediate artifacts, remain working data. Controlled file
sinks do not replace the Runtime, legacy `processes/children`, or `learned/`
lifecycle APIs; this is a non-shell host-namespace invariant, not a permission
profile or Full Access shell restriction. Legacy unauthenticated process records
are quarantined for diagnosis and never used as process-signal authority.
Shell reads are broadly available inside the workspace sandbox, including the
Runtime tree, Agent Home, credential locations, and global Git configuration.
Concrete Runtime, credential, security-control, and whole-home mutations become
reviewer facts only if execution reaches the Auto[LLM] host boundary; ancestor
traversal never inherits a child mutation exemption.

File mutation sinks recheck their host-owned namespace invariants immediately
before execution. Undo records context-local canonical path identities and
refuses restore after retargeting. Model-facing worktree creation ignores any
undeclared base path; only the workflow controller can supply its Runtime-owned
worktree base through trusted execution context. Since FEATURE_295, controlled
text sinks use the native trusted-text transaction described in section 3 and
never acquire the legacy cross-process filesystem-effect lease. Issue 326
removes that coordinator from worktree lifecycle as well; old state and lease
exports are migration-only inert data/API and cannot block current work.
Recognized shell mutations of the Agent Home root, Runtime, credentials, and
security configuration remain on the reviewable branch. Full Access skips this
reviewer and every approval path; explicit forbidden rules and Codex
dangerous-command policy remain effective.
Shell authorization remains independent from containment. Windows v2 uses ASRT
only for the network/account launch and the native host/runner path described in
section 3 for per-command restricted token, private desktop, framed stdio, and
creation-time Job containment. Different policies, Sessions, and Runtime
processes do not share a command-lifetime filesystem-effect lease. The
generation-8 migration proof records removal of exact obsolete KodaX
sandbox-account read-deny ACEs. Setup generation 10/protocol 10 reuses a healthy
fixed SID and filesystem nonce, upgrades healthy generation 8 or released
generation 9 without replaying cleanup,
and publishes a protected marker whose handle gates target start. Ordinary
admission performs zero legacy cleanup or setup provisioning. The elevated
setup parent receives only an explicit base64 envelope naming a digest-bound
`installing` marker in protected control state and synchronously converges NUL
compatibility plus profile read capabilities; the caller publishes the ready
marker only after the parent succeeds, with no detached helper.
Native executable publication is separate from setup migration. Publication
uses the fixed System32 boundary to construct and verify owner/DACL state. Every
ordinary admission then verifies stable single-link file identity, physical
cache containment, and the content hash locally; it launches no PowerShell
verifier and treats no mutable timestamp as authority. For an embedded manifest,
the already verified protected executable for its exact hash is resolved before
the mutable package/link source. If that exact generation is absent, the source
is verified and the first caller publishes it through an atomic,
content-addressed operation; concurrent callers share the immutable winner and
no command-lifetime or global mutex is introduced. Existing malformed content
fails closed instead of being repaired on admission. Filesystem development
manifests remain source-first. This prevents a long-lived npm-linked process
from retaining one TypeScript evidence schema while loading a helper from a
later rebuild.
The native host observes termination immediately after consuming bootstrap,
before synchronous pre-launch preparation. A per-command abort completion
boundary keeps the process alive until Job-drain evidence is durable. Node treats
an absent nonce-bound Resume record only after confirmed host-tree death as
proof that the target never ran; once Resume exists, terminal Job-drain evidence
remains mandatory.
The public/daemon capability is `sandboxRuntime:11`; SemVer is also part of the
execution contract. An idle older daemon is replaced, a busy older daemon is
rejected before sandbox execution, a newer daemon is never downgraded, and an
unknown/non-SemVer owner is never mutated.
When multiple new clients encounter the same idle older daemon together, their
token-authenticated temporary upgrade identities elect one inventory leader.
Followers detach and reconnect after the existing fenced replacement; this is
a bounded upgrade-only convergence path, not a command-path lock or queue. If
a peer attaches after the durable prepared-exit ticket but before the revision
CAS, one authenticated follower resumes the exact durable ticket after
detaching, while the original client and any other followers wait only for the
already elected replacement owner.
Caller-supplied
dynamic Windows `denyRead` roots in the standalone sandbox API fail closed as
`unsupported_policy` before target start; ordinary start/exit creates no
execution receipt or ACL cleanup transaction. Foreground Bash and the SDK validate setup state
immediately before spawn and release prepared state on a synchronous pre-start
failure. Caller-local broker deadlines release only their reference, while a
fully active broker pool fails before target start rather than waiting for a
command lifecycle. Linux and macOS use one ASRT bubblewrap or Seatbelt wrapper per command
without a KodaX workspace-session owner. A pre-target-start sandbox preparation
failure may create an exact host-boundary decision;
it never redirects through trusted text or replays a target whose start is
committed or unknown.

## 12. Media Input Artifacts

Media/input artifacts are agent-layer primitives under `packages/agent/src/media`.
The public `@kodax-ai/kodax/media` SDK entry and the legacy
`@kodax-ai/coding/media` source-side path both re-export that implementation.
Coding consumes validation/enqueue helpers from this layer; file and video
artifact contracts remain stable even when a provider route is not wired for
send.

### Tool-result images and error state

Tool results may be text or text/image arrays. Every boundary preserves both
the content structure and the error state: Worker RPC, MCP adaptation,
dispatch, guardrails, capacity admission, history capacity recovery, compaction
and provider serialization. Text summaries are only for classification, metrics
and display.

- MCP `data/mimeType` images are persisted as internal image paths; upstream
  `isError` travels as a structured flag, never inferred from text.
- History capacity recovery reclaims text and keeps images, reporting image
  capacity debt. The legacy opt-in microcompaction keeps nested images.
- OpenAI-compatible models with image input get the tool reply as text and its
  images in a following user image message, after complete tool-call pairing;
  orphan or duplicate results drop their images. Text-only models get an
  explicit unsupported-image placeholder. This exists only in the request.
- Explicit local execution failures are classified as `local_execution`, not
  provider failures.

### Request image limits and rejected images (ADR-087)

`image-serialization.ts` in `@kodax-ai/llm` scales any image over 8000 px on
a side when the request is prepared. The file and the transcript keep the
original, and the sent image carries a notice with both sizes.

After each successful response, `acceptRequestImages`
(`coding/src/resilience/text-recovery.ts`) records `provider\0model\0sha256`
of every image payload sent. The record is process memory, capped at 4096
entries. Scaling is deterministic, so a later Run sends the same bytes and
still finds them.

On a provider 400, 413 or 422 that does not match `ACCOUNT_FAILURE`,
`tryTextRecovery` tries these steps in order:

1. `reducePreparedImages` caps the images that model never accepted at
   2000 px. If every image was accepted and the error mentions images, it
   caps all of them. Each image is reduced at most once per Run.
2. `unacceptedPreparedImages` lists the images still never accepted, and
   they are omitted with the provider's reason in the placeholder.
3. The Issue 335 diagnostic runs as before.

Steps 1 and 2 make no model call, so the call sites give the retry slot
back (`attempt += used ? 1 : -1`). The run substrate and the managed-task
adapter share this order.

### Repeated history rejection (ADR-087)

`resilience/history-rejection.ts` keeps one record per session in process
memory, capped at 256: `provider\0model\0httpStatus\0upstreamCode` of the
last failure that was a 400, 413 or 422 outside `ACCOUNT_FAILURE`.
`runManagedTask` calls `recordRunResult` for each result and `recordRunError`
for each thrown error. When the key repeats and the messages already hold an
assistant turn, the failure gets `historyRejected: true`. On a thrown error
the mark goes on both carriers it may have: the provider failure and the
failure result. A success clears the record. A failure without a key (5xx,
network, local) leaves it as it is.

`isHistoryRejected` reads every carrier. `isSessionRecoveryCandidateError`
accepts it, which shows the REPL `/recover` hint. The Host copies it into
`failureDetail.historyRejected` and keeps it when it reloads a settled Run.
The REPL client plane puts the flag on the error it throws for a failed
round.

### Image token estimate (ADR-090)

`image-serialization.ts` prices an image at `ceil(min(width × height, cap) / 750)`
tokens, using the size the run serialized for that block. Estimation reads no
file; an image of unknown size counts 1500. `cap` is `imagePixelCap` on the model
descriptor. Every GLM model in `provider-capabilities.json` declares 6 100 000, a
model without it uses 1 150 000, and custom provider models may set it.

The cap lives in the run's prepared-image scope. `run-substrate` sets it at run
start and on each turn. AMA sets it at the start of each turn's context check,
after a provider or model switch is resolved, and on each model call in the
managed adapter. `estimateTokens` caches text tokens per
message and adds image tokens on every call, so a size learned later or a model
switch takes effect at once.

## 13. MCP And A2A

MCP lives under `packages/agent/src/capabilities/mcp`.

Core modules:

- catalog/search,
- config,
- transport/runtime/manager,
- OAuth and protected-resource discovery,
- reverse capabilities,
- prompt/resource/tool bridging.

The published `@kodax-ai/kodax/mcp` subpath exposes a focused MCP surface.
Coding tools consume MCP through capability providers rather than duplicating
connection logic.

MCP disclosure and calls (ADR-083):

- The resident manifest lives in the retained Managed Run Context. It lists
  exact ids, then names, then per-server summaries, then a fleet summary,
  whichever fits 320 tokens. Each server line can add a cached purpose of up
  to 100 characters, with its own budget allowance.
- `mcp_search` rows carry an argument signature. `mcp_describe` takes `id` or
  up to 10 `ids`. A call rejected for its arguments returns the input schema.
- In Plan and Edits, an `mcp_call` to a tool annotated `readOnlyHint` and not
  destructive runs like a read. Edits asks before any other `mcp_call`.
- A failed read-only built-in names a same-named MCP tool in its error; it
  never runs it (CAP-025).
- `tools/call` defaults to 300 seconds, restarted by server progress, and a
  stop sends `notifications/cancelled`. Discovery requests keep 60 seconds and
  retry HTTP 408, 429 and 5xx twice; `tools/call` never retries.
- The catalog cache carries a config fingerprint; a mismatch refetches.
  `enabledTools` / `disabledTools` hide tools from search, the manifest and
  the cache, and refuse calls to them.

MCP tool-output recovery keeps the model preview separate from SDK full reads.
Direct MCP provider calls return complete normalized content and structured
content. Coding results exceeding byte, line, attention, or request budgets
save their complete formatted text before exposing an incomplete preview.
MCP previews retain both ends, including long single-line JSON, on UTF-8
boundaries. Saving failure, a denied recovery path, or an active tool set without
`read` keeps the complete result inline; an oversized batch remains capacity
debt for the existing recovery ladder.

`ClientViewItem.tool.outputPath` carries the structured saved-original path;
text markers alone never authorize a file read. With `part: 'original'`,
`sessions.readItem` and tool items returned by `sessions.readHistoryEntry` read originals on the Host in
65,536-character pages with UTF-16 offsets. The same item-read IPC route is used
after reconnect or Host restart. Views and canonical model history retain their
bounded previews, and default `text` reads retain their existing lengths and
offsets. A missing original rejects explicitly instead of returning a
preview as if complete. Request-only input capabilities are not durable original
files and retain their existing page content.

Session managers never automatically sweep the shared tool-output directory:
one `sessionsDir` cannot establish references held by other SDK storage roots or
processes. Saved originals remain until explicit operator cleanup. The existing
reference-aware cleanup API requires a complete live-reference set, including
recovery-manifest dependencies; discovery failure cancels cleanup.

`tests/bundled-mcp-output-recovery.test.mjs` exercises the built SDK against a
local scripted OpenAI HTTP endpoint, an independent daemon, and a stdio MCP
process. It verifies recovery of omitted middle evidence through the actual
`read` tool, structured-content retention, SDK original paging after Host
restart without repeating the MCP operation, and complete inline delivery when
`read` is excluded or artifact persistence fails. It runs with `npm run
test:bundle` after `npm run build`; no live provider credentials are needed.

A2A lives under `src/a2a` and is published through `@kodax-ai/kodax/a2a`:

- `config.ts` reads version 1 compatibility input and writes version 2; a
  non-empty legacy file needs an explicit stopped-daemon migration.
- `client-auth.ts`, `security.ts`, and `client-executor.ts` select one complete
  advertised security alternative, resolve fixed Bearer or OAuth 2.0 Client
  Credentials just in time, and keep Card/RPC/token origins separate.
- `server-auth.ts` validates external-issuer RFC 9068 JWT access tokens/JWKS;
  the compatibility Bearer profile and custom authentication adapters expose a
  stable `securityRealm` for task ownership.
- `task-migration.ts` provides an explicit offline exact-owner rekey for
  retained pre-realm tasks. Normal serving never dual-reads the legacy key.
- `runtime-config.ts` applies disables/removals before discovery and mutates
  only source-owned registrations with revision/owner preconditions.
- Each configured outbound Agent may persist a strict `network` block with
  `allowPrivateAddresses` and `allowInsecureHttp`. CLI one-shot overrides and
  persisted Runtime execution feed the same safe-fetch policy; private HTTP
  requires both permissions, while exact loopback HTTP requires neither.
- `server.ts` authenticates before body/task lookup, reserves global capacity
  synchronously before slow preparation, replays after subscription, drains
  admitted handlers on close, and enforces fixed per-task/per-server/per-stream
  SSE limits. Its loopback listener rejects explicit Fetch-blocked ports and
  retries ephemeral allocation until the returned URL is Fetch-compatible.
- Tasks in one principal's context continue one Runtime Session,
  `a2a-<sha256(principal key, contextId)>` (ADR-077). The first Task creates
  it. Later Tasks get `conflict` from `create` and reuse the id, so no ledger
  is kept. The Host queues a run behind the Session's active run. Each Task
  stores its own cursor. High-frequency Runtime progress updates a
  small per-Task cursor checkpoint under `runtime-cursors/`; semantic Task
  transitions still atomically rewrite `tasks.json`. Restart overlays the
  checkpoint before replay, avoiding full-store writes for every token/tool
  event without weakening recovery.

The external-Agent plane persists an internal immutable registration snapshot
for each admitted route. It is not part of the public task DTO and contains no
resolved credential; it keeps input/cancel/reconcile routing stable across
registration replacement/removal and Runtime restart. `closeTimeoutMs` is a
positive finite owner-plane override with a 30-second default shared by admitted
work and executor disposal. Obsolete executor cleanup happens after the
serialized persistence/publication lane, while daemon auto-start waits on and
terminates abandoned child process trees. CLI and SDK callers share that exact
candidate lifecycle; detachment occurs only after the candidate PID is healthy.
The repository test harness may additionally bind a daemon to its Vitest worker
for abnormal worker-loss cleanup, but production daemon lifetime remains
explicitly administered rather than client- or idle-owned.

## 14. Note Memory

ADR-076 records the decision. HLD §10 describes the store and its clients.
`noteMemoryAppliesTo` delegates to `usesHostMemory`: only root Runs with access
through `context.hostMemory` and the `memory` tool policy use the stores.

**Store layout.** For the local CLI, under the run's `configHome`:

- `projects/<key>/notes/` for the project store. `<key>` comes from the git
  remote, or from the main checkout root (`git rev-parse --show-toplevel
  --git-common-dir`) when there is no remote, so subdirectories and linked
  worktrees share one store. Outside git it is the directory.
- `notes/` for the user store.
- A host that names a `memoryIdentity` gets the tenant's own stores under
  `memory-scopes/`. An identity the runner derives (`tenantId` of
  `local:<configHome>`) keeps the local layout. Child agents inherit the root
  run's `configHome`, so a root run and its children share one store.

Each store holds `<id>.md` notes, `MEMORY.md` (index budget: project 1600
tokens, user 800; notes past the budget are linked from `MEMORY.more.md`),
`.revisions/` (kept 30 days) and `.legacy-converted.json` once a conversion
finished. The user store also holds the reflection cursor (`.reflected.json`),
the evidence still owed a pass (`.pending-reflection/`), the daily call counter (`.reflection-budget.json`) and `.memory-stats.json`
(reads, reflections, applied and rejected operations). State files are written
atomically.

**`packages/agent/src/memory-store`** (no coding knowledge):

| Module | Role |
|---|---|
| `record`, `store`, `fs-util`, `state-file` | Note frontmatter (scope, type, state, source, `used`, `lastUsedAt`), one write queue per note directory, atomic writes, corrupt-file reporting |
| `index-builder` | `MEMORY.md` and `MEMORY.more.md`; candidates and archived notes are left out |
| `memory-op` | The `memory` tool's write/edit/delete; an inferred write needs a `why` |
| `quote`, `secrets` | Exact-quote checks (pieces split at line breaks, ellipses and result heads; ten characters of weight for reflection, six for the tool) and the secret scan |
| `reflection-op` | Host checks for reflection: write, confirm, dispute and rewrite; the job sees a note body up to 1500 characters (`NOTE_VIEW_CHARS`, head and end), and a rewrite cannot replace a longer body; a disputed note rewritten from local output becomes a candidate, from the user's words active |
| `reflection-gate`, `reflection-cursor`, `reflection-budget`, `reflect-session` | Skip sessions with one user turn and no recovered failure; read a session again after 3 more user turns (`REFLECT_AGAIN_AFTER_TURNS`); 10 calls per UTC day (`DAILY_REFLECTION_CALLS`), taken before the call |
| `reflection-pending` | Every run end that passes the gate saves the session's evidence before any call, and a successful pass removes it. When compaction drops turns, the saved copy is frozen and the session's count starts over. After its own pass, a run end reflects the project's frozen copies and other sessions quiet for 30 minutes (`PENDING_IDLE_MS`), so the turns before an exit, a crash or a failed call are not lost |
| `evidence` | The session as evidence, capped at 60k characters (`EVIDENCE_BUDGET_CHARS`); network shell output counts as external |
| `usage`, `stats` | Observed note reads and counters |
| `organizer`, `revisions` | Archive inferred notes untouched for 90 days (`STALE_AFTER_DAYS`); never archive a user-stated note; merge equal descriptions; prune revisions after 30 days |
| `converter`, `paths` | Legacy memdir and `memory-scopes/` conversion; store roots |

**`packages/coding`**:

- `memory/note-memory.ts`: `resolveNotePlace`, `noteStoresFor`,
  `projectKeyOf`, `convertLegacyMemory` (once per store, retried after a day
  on failure), `renderNoteMemorySection` (the `memory-notes` prompt section),
  `createNoteMemoryBinding` (passes the current user message for quote checks),
  `toolBatchFailed` and `noteFailureReminder`.
- `memory/note-reflection.ts`: the reflection request (system prompt, current
  notes, evidence and `memory_reflect`).
- `memory/note-reflection-job.ts`: `scheduleNoteRunFinish` (not awaited),
  `finishNoteRun` (count reads, reflect, organize both stores, prune
  revisions; it also reflects saved evidence that is still owed a pass) and
  `createProviderJudge`.
- `memory/note-work-queue.ts`: runs passes one at a time; the exit drain waits
  for it, so `kodax -p` finishes its writes.
- `tools/memory.ts`: the `memory` tool, `mutates-state`, refused in plan mode,
  root agent only.
- `agent-runtime/run-substrate.ts` and `task-engine/runner-driven.ts` (SA and
  AMA) wire the binding and the follow-up. After a batch where
  `toolBatchFailed` holds, the next request appends `noteFailureReminder` to
  its last user message only; the transcript keeps no copy.

Reflection is skipped for CLI-bridge providers, which drop the request's tools.
`noteReflection: 'off'` also limits the follow-up to counting reads. Older
JavaScript embedders that supply `memoryReviewer` or `learningReviewer`
still suppress reflection. The retired callbacks are never invoked. Failures go to a diagnostic, never to the run.

**`packages/repl`**: `/memory` lists notes, `candidates`, `show`, `approve` and
`forget` (`project:` or `user:` prefixes an ambiguous id).

**Host v2.** The Runtime resolves note stores under its `configHome`. `memory.list`
reads summaries across both scopes. `memory.get`, `memory.approve` and
`memory.forget` act on the selected scope and ID. Clients can fence mutations
with the last observed `ifRevision`. The one-time legacy converter and approved
Skill import only read historical sources. There is no inbox writer or automatic
cleanup of the old files.

## 15. Workflow Runtime

Workflow runtime has a strict boundary:

- `packages/agent/src/workflow`: domain-neutral runtime, event recorder,
  concurrency/cap accounting, abort, limit validation, public SDK types,
  workflow capsule validation/factory helpers, and backend injection.
- `packages/coding/src/workflows`: coding backend, built-ins, durable run graph,
  workflow capsule persistence/preflight, saved workflow discovery, and
  `/workflow` command integration.

FEATURE_217 is the v0.7.49 Dynamic Workflow product feature. The implementation
provides the substrate, JavaScript harness generation, background manager
behavior, pause/resume/stop/save, workflow-level worktree wiring, hard budget
checks, workflow capsule reuse, and advanced workflow pattern templates.

Generated workflows remain dynamic JavaScript, but the runner boundary is a
capability boundary: the script may hold loops, branches, intermediate results,
model routing, and calls to `wf.*`; it must not receive direct host access to
filesystem, shell, process, environment, module import, or network APIs. The
host handles `wf.*` as structured commands and applies existing permission gates
through child agents. `node:vm` with host objects is not a valid trust boundary
for generated workflows.

Saved generated workflows use a small capsule contract rather than a bare script
file. A capsule stores the generated source, validated manifest, task intent,
input examples, lightweight requirements (`git-repo`, `worktree-capable`,
tools, MCPs, skills, model tiers), and provenance. Full JSON Schema is deferred
until KodaX needs third-party generation, marketplace-style distribution, or
complex cross-tool requirement validation; v0.7.49 uses TypeScript contracts and
runtime validation to stay minimal.

FEATURE_229 (`v0.7.50`, released)
adds the process contract without changing the dynamic harness model. The agent
workflow package exposes `WorkflowProcessSnapshot`, `WorkflowProcessEvent`, and
`isFinalWorkflowProcessStatus`; the event model stays intentionally small:
`workflow_started`, `workflow_updated`, and `workflow_finished`, each carrying a
snapshot with phase/agent/item status. `WorkflowRunManager` updates and emits
snapshots after runtime events, while `createWorkflowLifecycleController`
provides host-owned stop/pause/resume, result/artifact reads, terminal-run
delete/prune, identity, and preflight controls. Coding commands and SDK callers
share the same process callbacks/read APIs; REPL inline/fullscreen surfaces
render snapshots only. KodaX Space and other SDK hosts configure invocation
policy, subscribe to process snapshots, and control runs through the SDK
controller instead of replaying slash commands or depending on REPL callback
text. This keeps progress semantics reusable and prevents terminal UI state from
becoming the hidden source of truth. F229 also preserves workflow source and
revision provenance (`source`, `sourceRunId`, `sourceWorkflowName`,
`savedWorkflowName`, `revisionOf`) plus `resultSummary` in the durable run graph.
Workflow child agents inherit or fail closed on parent guardrails, existing SDK
event callbacks, workflow logs, capsule preflight, and provider/model policy.
Durable run graphs remain audit/result records in this slice; they are not
cross-process executable checkpoints.

FEATURE_230 / FEATURE_234 (`v0.7.51`, released) add persistence readback on top
of that process contract. TUI sessions persist sanitized terminal tool groups in
`uiHistory`, with malformed siblings filtered rather than dropping the full
array. Workflow process metadata accepts optional `hostMetadata`, normalizes it
to a small string-only map, persists it in `run.json`, and echoes it through
`WorkflowProcessSnapshot` / process events after restart.

FEATURE_246 (`v0.7.58`, released) adds inline workflow authoring: a
model-callable `run_workflow` tool lets the Worker scout the codebase and author
+ run a workflow script in-chat (`packages/coding/src/workflows/`
author-via-worker / host / invocation-policy), routed through the unchanged
sandbox + static-validation + postcondition pipeline. It carries structured
child output (`outputSchema`), the no-barrier `wf.pipeline`, same-session resume
(`resumeFromRunId`), and nested `wf.workflow(...)`; the neutral run-lifecycle
manager moves to `@kodax-ai/agent` (ADR-046). ADR-044/046/047/048/049.

## 16. REPL Detail

`packages/repl` owns:

- `runInkInteractiveMode`,
- classic `runInteractiveMode`,
- config load/save and custom provider CRUD,
- permission helpers,
- command registry and slash commands,
- transcript rendering,
- session list/resume/fork/rewind/archive/tag flows,
- UI bridge for confirmations and prompts.

The REPL should not become the owner of core agent semantics. Product behavior
belongs in `coding`, reusable primitives in `agent`, and provider behavior in
`llm`.

The bare resume path follows the same separation: `src/kodax_bootstrap.ts`
starts the picker without importing the complete CLI, pauses/references stdin
only for a selected-session handoff, and pauses/unreferences it on Esc. Session
replay uses the persisted event timestamp for each message/tool record instead
of one `Date.now()` value at render time.

After the picker handoff, `src/kodax_cli.ts` performs only a coarse current-
generation marker check on healthy Windows installations. If the marker is
missing, malformed, or stale, the parent terminal renders an elapsed setup
status while a child CLI process runs the existing setup/UAC boundary and its
post-repair target-start proof. New sessions use the same path. This moves
synchronous setup work off the rendering event loop; it does not alter sandbox
policy, Bash routing, ACL ownership, setup locking, or command concurrency.

`findMostRecentResumableSession()` is the shared REPL/CLI selector. It requests
up to 1000 newest summaries and returns the first `msgCount > 0` record. The
coding-layer CAP-043 middleware mirrors that rule without depending on REPL.
Classic startup now restores the same messages, UI history, lineage, artifact
ledger, extension state, title, tag, Session ID, and normalized runtime/workspace
identity as Ink. Explicit IDs short-circuit discovery in both layers.

### Ink REPL interaction rules (FEATURE_333)

All paths below are under `packages/repl/src/`.

- Keys: `ui/shortcuts/defaultShortcuts.ts` holds the global bindings. A surface
  adds its own keys with `useKeyLayer({ scope, surface, entries, hints })`;
  `ui/shortcuts/key-layers.ts` orders layers by `SURFACE_ORDER`, and
  `dispatchKey` gives a key to the first layer that takes it. `layerHints`
  feeds the hint line, so a hint exists only for a live binding. The `?` page
  (`ui/components/HelpOverlay.tsx`, `help-page-model.ts`) groups the bindings
  of the current mode by scope.
- Ladders: `resolveEscStep` (`ui/utils/focus-model.ts`) and `resolveCtrlCStep`
  (`ui/utils/ctrl-c-ladder.ts`) are pure. The double-Esc stop counts only when
  Esc has nothing to back out of and the composer has focus. An armed Esc or
  Ctrl+C swaps the hint line for `ESC_ARMED_HINTS` / `EXIT_ARMED_HINTS`
  (`ui/view-models/shell-chrome.ts`); any other key disarms it.
- Lists: `ui/components/list-scroll.ts` holds `resolveListKey` (↑↓ j/k,
  PgUp/PgDn, g/G Home/End, wheel, `q`/Esc) and `reduceListScroll`, shared by
  the diff viewer, changelog, subagent view, shell output, Session List and
  task overlay. `ui/components/OverlayFrame.tsx` draws their title row, rule
  and scrollbar; inline sessions open it in an alternate-screen popup.
- Text: `ui/hooks/useTextBuffer.ts` is the composer's buffer, reused with one
  line by card custom answers, Session List replies, search and deny reasons.
- Mouse: `tui/core/pointer-regions.ts` and `tui/components/PointerRegion.tsx`
  register each region's screen rectangle at layout; `resolvePointerRegion`
  picks the topmost region under the event. A click target runs the same
  action as its key; the hint line maps a column to a key with
  `hintAtColumn`. The transcript detaches only when its content is taller
  than the viewport and the scroll position leaves the bottom.
- Rendering: `writeOutOfBand` (`tui/core/engine.js`, exposed through
  `tui/core/renderer.ts`) writes title, OSC 7501 and notification bytes
  without tripping the external-write guard, so the previous frame stays
  valid. `displayCursor` records the parked cursor's resting spot itself;
  the return trip no longer reads `prevFrame`, which a stray write can
  reseed, and that misplaced return was what left old rows under an inline
  card.
- Motion: `withStreamingCursor` adds `▌` to a growing answer.
  `findFlashItemIds` (`ui/utils/transcript-layout.ts`) names the rows to
  flash: a tool group whose finished calls rose during a Run, and a user
  message that arrived during one. `useOneFrameFlash`
  (`ui/components/LoadingIndicator.tsx`) holds a flash until the second tick
  of the shared spinner clock, so it adds no timer. `countNewTranscriptRows`
  counts the rows added since the browse view detached
  (`detachedItems` in `ui/hooks/usePromptHistoryBrowse.ts`) for
  `Back to live · N new lines`. `reduceMotion` from `config.json` calls
  `setReducedMotion` at startup: the clock ticks once a second and flashes
  stop.

## 17. Construction And Self-Modification

Construction tools allow staged creation and admission of tools and agents.
Self-modification tools stage proposed changes through explicit runtime paths.

Design constraints:

- staged artifacts must be validated before activation;
- admission invariants live in `packages/agent/src/admission`;
- construction runtime lives under `packages/coding/src/construction`;
- user approval remains required for irreversible or high-risk changes;
- generated capabilities should not bypass normal tool permissions.

Activated JavaScript handlers are materialized as immutable `.mjs` files and
loaded into a persistent per-handler Worker. Calls for one handler are FIFO.
`ctx.tools.*` is reverse RPC: the parent creates `CtxProxy` from the live tool
context and calls `executeTool`, preserving capability, live plan-mode,
constructed-depth, permission, and tool sandbox behavior. The Worker receives
only cloneable informational context plus a bridged `AbortSignal`; host
callbacks and mutable services remain in the parent.

Timeout awaits `Worker.terminate()` before rejecting. Revoke/dispose marks the
handler entry dead before terminating it, so active, queued, and future calls
cannot recreate an untracked Worker. Direct Node imports inside generated code
remain possible at runtime, so admission checks and approval still matter.

## 18. Observability And Eval

Behavior-affecting prompt changes must follow
`benchmark/EVAL_GUIDELINES.md`. Runtime changes should add focused Vitest
coverage near the source file. Eval outputs belong under benchmark result
locations, not in active docs.

Tracing lives under `packages/agent/src/tracing` and is inline after package
consolidation. It is reusable infrastructure, not a separate workspace package.

## 19. Current Anti-Patterns

Do not introduce:

- V1 role names as current runtime concepts;
- prompt-only permission rules without runtime checks;
- provider-specific prompt prose;
- SDK exports not backed by `package.json`, bundle entries, and dts output;
- new workspace packages for code that is only used by one package;
- REPL-only state as a dependency of headless SDK operation.
- ignored Runtime isolation/capability options that silently select a weaker
  ownership form;
- Worker or daemon boundaries described as a security sandbox.

## 20. v0.7.74 Large Compaction Chain

The agent layer owns one normalized policy:

```text
percent = clamp(triggerPercent ?? 75, 15, 90)
effective = min(contextWindow * percent, positive(triggerTokens), physicalCapacity)
windowTail  = clamp(floor(contextWindow * 0.025), 12_000, 25_000)
protectedTail = min(windowTail, floor(effective * 0.20))
```

Automatic triggering is request-bound and cannot be disabled. One major wave
partitions atomic tool groups into the complete eligible prefix and protected
raw tail. It summarizes the full eligible prefix once, using map/reduce only
when that request cannot physically fit. Temporary summaries never mutate
canonical history. The committed synthetic user checkpoint combines the
structured semantic summary with an exact JSONL ledger of genuine user queries,
and its recovery note tells the model to prioritize the latest request and keep
taking tool actions. Emergency fallback returns the original array when mandatory content cannot be
reduced. Its gate accepts a candidate only when token count strictly decreases
and the full request fits physical capacity; only then may success stats fire.

Coding owns per-context anti-thrash and stable root/child attribution. The
canonical post-commit callback increments `contextRevision`; Runtime projects it
as `context.compaction.finished`. KodaX Space updates its Session meter only for
root facts.

Manual and automatic summary requests share `compaction.reasoning`; main-turn
`effort`/`reasoningMode` never implicitly selects summary effort. The default
disables thinking where supported; always-on models use the existing side-query
low-effort resolver. In-process callers can set
`KodaXOptions.compaction.reasoning`. Runtime hosts persist the same policy for
both `runs.start()` and `sessions.compact()`:

```ts
await runtime.sessions.updateSettings(sessionId, {
  compactionReasoning: { effort: 'low' },
});
```

`compactionReasoning: false` explicitly requests disabled thinking (subject to
provider capability); `null` removes the Session override. Manual compaction
uses the effective Session provider/model unless explicitly overridden, restores
the same budgeted ledger/file attachments, and records lineage `reason: 'manual'`.
Switching provider does not carry the previous provider's model into the request.
REPL `/compact` publishes success and clears the UI only after saving; a failed
save restores the previous live context. Complete eligible-prefix coverage,
protected atomic groups, query ledger and summary prompt text remain unchanged.

Successful compaction reports and `context.compaction.finished` optionally carry
`summaryRequests` (one record per physical summary call, including map/reduce)
and `commitMs` (durable save/callback duration). Each request records provider,
model, requested reasoning, `prepareMs`, `credentialMs`, `providerMs`, optional
`firstDeltaMs`, adapter-reported retries/wait, usage and stop reason. `providerMs`
includes retries and their waits; `firstDeltaMs` is the offset of the first
non-empty text or thinking delta within it, not a separately additive duration.
It is absent when the adapter exposes no deltas. These measurements do not
separate network setup from remote queueing, and never include prompt/output
text. `summaryTokens` remains the estimated retained summary size; actual
completion usage, including text later stripped from the summary, belongs in
the provider's `usage`. No asynchronous operation protocol or new rolling
summary algorithm is introduced by this repair; real latency and summary
quality still require provider-backed evaluation.

Runtime observations carry a bounded `RuntimeTranscriptSlice`. Older pages use
opaque revision-bound cursors; a single oversized entry uses bounded
`base64-json` chunks. The legacy daemon full-transcript method is capped at 512
KiB and points callers to page/chunk recovery before the transport's 8 MiB
frame can be approached.

The Host measures each response and notification before writing it (ADR-089,
`runtime-daemon/oversize-frame.ts`). A response over 8 MiB becomes a
`response_too_large` error for its own request with
`{ method, bytes, limit, fields }`; `fields` lists the largest fields up to three
levels deep. An oversized `session.view` becomes `status: interrupted`, another
subscription notification becomes `subscription.error`, and any other
notification is dropped. Each case logs `runtime.daemon.transport`. Transport
errors that answer no request carry only a short message and are not measured.
Runtime Run results leave out `runtimeSessionSnapshot`
(`withoutRuntimeSessionSnapshot`), because the Host saved that state to the
Session before the Run settled.

The compaction update carries `preCompactionMessages` only to the in-process
host callback. It never enters the replacement provider input or a serialized
live event. The root host first reconciles those messages into lineage, then
adds the compaction island. `applySessionCompaction()` no longer performs
payload eviction itself. After `appendSessionDelta()`/`save()` acknowledges the
exact snapshot, the host may call `evictOldIslandMessageContent()` on the live
lineage. `onCompactedMessages` is awaitable: the next provider request and
`context.compaction.finished` both wait for that acknowledgement. Failure keeps
the exact live payload, emits a diagnostic, and rejects the compact commit.
Headless core Runs write through their injected storage; Runtime overrides a
client-carried `persistedByHost` flag because the Runtime is the canonical
Session owner on both embedded and daemon paths. Runtime-backed Ink/classic
hosts update only their live projection after acknowledgement and never become
a second canonical transcript writer. Ink's presentation-state tail may still
race an owner-written Actor snapshot: a stale prepared append catches only
`SessionReadError(data_changed)`, reloads through `appendSessionDelta()`, and
merges the UI tail without replacing the newer Actor snapshot. Background
persistence failures become diagnostics rather than unhandled promise
rejections. A first-run compact seeds a missing Session from explicit Run
metadata before persistence; a rejected async compact callback restores the
tentative context revision as well as leaving the exact payload intact.

Full rewrites run the same archive-first transaction as maintenance: reconcile
legacy placeholders against exact persisted entries, append and `sync()` new
sidecar records, atomically replace the slim main file, then update storage
state. A main-write failure after sidecar success is safe duplication. Storage
maintenance resets only its rewrite counter; it retains the live caller's
lineage append watermark until restart so delta slicing cannot reappend an old
placeholder range.

The agent-layer transcript retrieval primitive computes a content revision over
the merged lineage. `searchSessionHistory()` excludes system/control entries by
default, searches compacted entries with exact phrase, logical-ID, Unicode term
coverage, and inverse-document-frequency signals, and returns bounded snippets.
`readSessionHistoryEntry()` requires a stable entry ID, optionally fences the
revision, and returns a fixed character chunk plus `nextOffset`. Coding exposes
the `session_history_search` / `session_history_read` pair when the current Run
owns full-lineage-capable storage. Root Runs bind the root Session. Persistent
child Runs bind a separately minted hidden `managed-task-worker` Session, so a
child can recover its own compacted detail without reading or mutating root
lineage. Storage-less Runs and partial visibility of the pair expose neither
tool. The embedded Runtime/daemon projects the same search hits; bulk and
oversized exact reads continue through transcript page/chunk APIs.

As of 2026-10-31, search hits and successful/stale primitive reads also expose an
optional `entryRevision` (`entry:sha256:…`). Pass the selected hit's version into
the existing `readSessionHistoryEntry({ entryId, revision })` input, or use
`hit.entryId` as `entry_id` and `hit.entryRevision` as `revision` in the Coding
tool. Continue bounded reads using the returned `entryRevision` and `nextOffset`.
This version binds readable evidence and
entry identity/provenance, so normal tail appends do not invalidate it. Target
changes still return `stale` without content; a fresh version requires a new
explicit read. Removed or hidden entries cannot be recovered by an old version.
The existing top-level `revision` remains the strict whole-lineage SHA snapshot;
its algorithm, optional-input behavior, and mismatch rejection are unchanged.
Runtime/daemon search permits the additive hit field, but transcript page/chunk
APIs continue to require their own snapshot `revision`, not `entryRevision`.
Versions confer no authority: root/child Session binding and visibility checks
still precede retrieval. No persistent token registry or new discovery step is used.

## 21. v0.7.75 Stabilization Boundaries

Every Runtime Worker-reachable non-interactive `child_process` call must either
request `windowsHide: true` or be an explicit reviewed exception. The covered
surface includes memory and Git metadata probes, provider CLI/ACP execution,
LSP acquisition and servers, clipboard helpers, worktrees, review commands,
extension commands, managed-task checkpoints, and sandbox helpers.

Interactive external editors, explicit terminal commands, PTY sessions, and
POSIX-only process-management branches remain exceptions because hiding or
changing their process contract would alter user-visible behavior. The bundle
build inspects the Runtime Worker esbuild metafile and fails when a statically
identifiable reachable call lacks the required option or a named exception.
The packaged Electron smoke separately executes 20 ordinary queries and checks
Win32 console visibility at the actual SDK/daemon boundary.

The release candidate also retains the Sidecar/Runtime completion boundary:

- optional follow-up offered after the request is complete is an accepted
  completion, while clarification required to finish the request is blocked;
- the budget bridge publishes approval state only immediately before an
  eligible `revise` request;
- live results and persisted/daemon projections retain the blocked code and
  reason, including after restart recovery;
- the release script audits those prompt and budget guards in the exact
  tarball it can publish.

## 22. Scoped Provider Credential Runtime

The Runtime credential bridge has two additive protocol versions. V1 keeps the
legacy exact binding `{ leaseId, provider }` for one Run. V2 uses
`registerScoped()` / `resumeScoped()` and binds
`{ leaseId, mode: 'scoped', providers }`; the binding Provider set must be a
non-empty subset of the registered lease allowlist.

V1 keeps its exact Run request shape, but registration rejects a lease whose
`expiresAt` is already past. This prevents a transient unusable record without
changing v1 acquisition or binding semantics.

The daemon mints every trusted target and asks the host separately for every
actual Provider wire request:

```text
lease allowlist
  └─ operation binding intersection
       └─ run | session.compact | actor_turn | workflow target
            └─ provider + closed purpose
                 └─ one transient exact-secret wire scope
```

The outer async context contains a revocable resolver handle, not a secret.
While it is active, Provider discovery is fail-closed: an unauthorized Provider
does not fall back to process environment. Built-in Provider instances and
Anthropic/OpenAI SDK clients bypass credential-bearing global caches. All
production request seams—primary, fallback, continuation, classifier,
compaction, sidecar judgment, and utility summarization—enter the transient
scope before calling a Provider.

Lease revoke/expiry aborts related pending acquisition and active request
signals. Credential supply checks the original lease record again, so a host
reply arriving after revoke cannot revive the request. Run, Actor-turn, and
Workflow handles are closed at their terminal boundary; derived handles also
check the live parent. A stale async resource can retain the inert handle but
cannot resolve a credential.

`sessions.compact()` sends its optional `operation` in the RPC envelope and
uses a stable `operationId`. The daemon validates lease, Provider, Session, and
the `session.compact` operation target before the shared compaction summarizer
requests a credential. Agent credentials live only in host operation options,
never `AgentSpawnInput`; internal child authority is an intersection and a
current-turn follow-up cannot replace it. Detached Workflow execution derives
a Workflow-targeted handle and closes it on success, failure, cancellation, or
parent closure.

Shared-daemon `agents.spawn` and newly admitted internal `agents.followup`
turns take their key in the order a Run does: the binding the client sends,
else the lease the Session binds, else the Host's own keys (ADR-068, revised
2026-11-23). They run in their own environment, held to the Session policy
and the Host tool ceiling. External turns
use only their independent `credentialRef` plane and reject a Runtime Provider
binding; their executor scope also suppresses daemon ambient Provider keys.
Embedded/local Agent calls retain their existing configuration model.

`config.readEffective()` is a separate `integration:admin` operation. Its
snapshot contains only whitelisted effective keys with `present`, `applied`,
`source`, and `priority`; credential environment names contain only
`present/source`. Persisted config state is `loaded`, `missing`, or `invalid`,
and no arbitrary persisted object or credential value is serialized.

Agent operation, capability, control, and credential-binding records are
closed wire objects. Unknown authority fields fail validation; `metadata` is
the sole open host-extension field. Compile-time key guards keep the daemon
spawn schema aligned with `AgentSpawnInput`, including required control keys.

## 23. Custom OpenAI-Compatible Reasoning

Missing custom OpenAI reasoning metadata selects a compatible effort wire strategy
without asserting supported levels. Explicit `reasoning: "none"`, the `none` preset,
or `supportsThinking: false` still suppress control parameters. Provider-level profiles
remain inherited by models without their own reasoning declaration.

`auto` prefers `defaultEffort` or a preset marked `isDefault`; otherwise its candidate
ladder starts at `max`. Explicit effort starts at that value, honors declared aliases,
and descends through `max`, `xhigh`, `high`, `medium`, `low`, and `minimal`, restricted
to declared levels when present and excluding aliases that disable thinking. `none` first sends a disable control unless metadata
explicitly excludes it, then tries enabled levels from lowest to highest. Only after
all candidates are rejected, or the control parameter itself is rejected, is the
request sent without that control. Friendly OpenAI configurations use `reasoning_effort`;
the `openai-responses-effort` profile selects nested `reasoning.effort` on the configured
compatible endpoint. Explicit provider presets retain their native thinking dialects.

Only HTTP 400/422 errors explicitly rejecting a reasoning control or value teach a
capability rejection. Authentication, rate limiting, unrelated validation failures,
missing visible thinking, and successful requests do not establish effort support.
The provider records rejections before compatibility retries, including `singleAttempt`
failures. Its instance cache is keyed by wire model. The coding runtime persists events
in the existing provider/model capability cache and supplies `rejectedReasoningEfforts`
to each new provider instance, including non-streaming recovery. Standalone LLM hosts
can supply the same option when recreating instances. Cache strings are rejected wire
efforts, `*` for rejected reasoning control, or `parameter:<name>` for a rejected budget
or toggle parameter. No positive-support cache is inferred from success.

Routing gateways can accept a reasoning control without applying it. With
OpenRouter's default `provider.require_parameters: false`, a route without
reasoning support ignores `reasoning_effort` and still returns 200; with `true`,
such routes fail with a generic 404 "No endpoints found", which is not a
capability rejection. `reasoning.exclude: true` / `include_reasoning: false`
hide reasoning output; they do not disable it. `effort: "none"` is intent only.
Missing reasoning fields or `reasoning_tokens: 0` do not prove no reasoning.

`KodaXStreamResult.reasoningResolution` and `onReasoningResolved` report `provider`,
`model`, `requestedEffort`, optional `sentEffort`, and `fallbacks` (`profile`,
`unsupported-effort`, `unsupported-parameter`, or `cached-rejection`). `sentEffort`
describes the actual request value; `verified` remains `false`. Host cache application
does not replace the user's original intent on the compatible provider path.

Streaming and complete responses share one accumulator for `reasoning_content`,
`reasoning`, and `reasoning_details`. Detail text/summary takes display precedence over
duplicate aliases. Only streamed text/summary continuations with matching IDs or
indices and compatible signatures/formats are joined; complete response blocks keep
their original boundaries. Encrypted blocks,
signatures, IDs, format and additional structured fields survive as opaque data in
`KodaXThinkingBlock.openaiReasoning`, including encrypted-only replies. This metadata
survives JSON history storage and is replayed only to the same provider, endpoint and
wire model. Existing `replayReasoningContent` continues to control legacy
`reasoning_content` echo. The detail shapes follow the
[OpenRouter reasoning contract](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).

Regression commands:

```sh
npx vitest run packages/llm/src
npx vitest run packages/coding/src/agent-runtime/reasoning-fallback.test.ts packages/coding/src/agent-runtime/__contract-tests__/cap-067-stream-handlers.contract.test.ts packages/coding/src/agent-runtime/__contract-tests__/cap-071-non-streaming-fallback.contract.test.ts
npm run build:packages
npm run typecheck
```

Run the offline reasoning replay cases, including OpenRouter history:

```sh
npx vitest run packages/llm/src/providers/reasoning-replay.test.ts
```

For the billed provider handoff matrix, set `KODAX_INTEGRATION_TEST=1` and supply the credentials for the selected endpoints. The suite documents its source and target filters and writes raw results to the OS temporary directory.

```sh
npm run test:integration -- packages/llm/src/providers/reasoning-handoff.integration.test.ts
```

## 24. Related Documents

- Product requirements: [PRD.md](PRD.md)
- High-level design: [HLD.md](HLD.md)
- Architecture decisions: [ADR.md](ADR.md)
- SDK guides: start at [overview.md](../public_docs/sdk/overview.md)
- Release process: [release.md](release.md)
