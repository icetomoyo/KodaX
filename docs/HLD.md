# KodaX High-Level Design

Node CLI optional components (`provider-auth-cli`, `kodax_doctor`,
`storage-repair-cli`, `one-shot-task`) ship as private distribution entries
sharing the SDK chunks. Normal interactive bootstrap does not statically load
them. Source execution keeps literal imports; standalone Bun builds embed them
through the build-time selector. This changes package layout, not public SDK
subpaths or the existing CLI size limit. Help resolves lazy auth subcommands
before printing and never dispatches management operations. See the
[Issue 376 acceptance contract](test-guides/ISSUE_376_v0.7.97_REGRESSION_GUIDE.md).

> Unified Host SDK cutover (shipped in v0.7.97-alpha.12): public product execution connects to one independent Host.
> Embedded/default owner construction, inline switching and caller-owned external-agent
> daemons are retired. Internal Runtime and independent libraries remain. See
> [migration and ownership limits](SDK_MIGRATION.md#统一-host-sdk-收口随-v0797-alpha12-发布).

Last updated: 2026-12-31. Current development / pre-release tree: `0.8.0-beta.1`
(Host protocol v2 `kodax/2` revision 13, v1 removed in `FEATURE_314`, five core
packages with `@kodax-ai/host` extracted in `FEATURE_322`, notes-only memory in
`FEATURE_309`, first-class ACP in `FEATURE_340`, shared stdio bridge /
multimodal `host_tool` / language-neutral protocol contract / exact Skill
resolution in `FEATURE_341`–`344`, capability-gated Agent prompts and per-Run
`prompt.ephemeral` reference context in `FEATURE_345`, typed `Leaf<T>` /
`serialScope` / warm QuickJS Worker reuse in ADR-113, run-scoped ephemeral
multimodal observations in rev 12, per-generation `budget.maxProviderAttempts`
and `View.activity.providerRetry` in rev 13, Host v2 incremental
index/cache & RepoIntel TTFT perf with read/sidecar cache isolation, 2026-12-23
model catalog refresh, and npm 12 / OIDC publishing in `FEATURE_262`;
public npm `latest` remains `0.7.97`).

RepoIntel status (2026-11-26): Phase 0 (`FEATURE_317`) is the default surface;
the Rust Host-supervised v2 engine (`find_symbol`, `file_outline`, Repository Map)
remains opt-in behind `KODAX_REPO_INTELLIGENCE_ENGINE=v2` with Phases 3–4 paused
pending stronger model-adoption evidence.

Product integrations use `KodaXHostClient` over `kodax/2` through `/client`
(or `createKodaXHost` from `/runtime`; legacy v1 `KodaXProductClient` was
removed in `0.8.0-alpha.1`). Read the [Host protocol reference](../public_docs/sdk/host-protocol-reference.md),
[Client contract](CLIENT_CONTRACT.md) and [SDK migration guide](SDK_MIGRATION.md)
for current guarantees. Version-labelled release paragraphs below are historical
context, not promises that retired Runtime surfaces still exist. Historical
ADRs remain records of their original decisions.

## Provider and credential architecture — FEATURE_302 (2026-11-01)

The standalone LLM layer selects explicit Chat Completions, Responses,
Anthropic, Gemini/Vertex, Bedrock or Azure transport and cloud authentication;
coding and product layers retain their existing entry points. The trusted Main
credential broker binds a provider connection, profile and selected account;
clients receive status and authorization handles, not secrets. Default storage
is shared `auth.json` v2, with explicit legacy encrypted backends and source-preserving
migration. Missing/revoked/invalid state cannot silently select an environment key
or another account. Canonical history remains intact across wire projections.
See [accepted storage alignment](ADR.md#feature_302-implementation-alignment--2026-11-01-unreleased),
[integration contracts](LLM_INTEGRATION.md), and [implementation acceptance](test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md).

## Current SDK alignment after alpha.10 (2026-10-29)

Product `workMode` is a persisted Session choice (`agent`, default `coding`,
experimental `script`), separate from permission and legacy execution mode.
The same settings owner gates ordinary/versioned updates on idle execution;
daemon capability keys prevent unsupported old Hosts from silently ignoring it.
Product presets do not replace explicit standalone SDK profiles or specialist
children. Script runs through the managed runtime and durable cell receipts;
low-level `runKodaX/startKodaX` cannot select it. The local VM availability probe
does not execute tools or contact a model. See [migration boundaries](SDK_MIGRATION.md).

Host projections expose original saved tool output, structured task reports and
stream token estimates through the existing Product contract. MCP invocation
keeps the owning Run's Session context and output metadata; clients recover
saved output through `part:'original'`, not direct filesystem access. Task
reports share live/history projection and preserve unknown state independently
of the main Run. Both thinking and identified tool input are estimated at the
coalesced Host view boundary; Provider usage and text offsets remain separate.
Skill loading, dynamic context and hooks use trusted registry policy;
constrained shell patterns also check cmd/PowerShell syntax before the ordinary
Host permission path. The latest [Client contract](CLIENT_CONTRACT.md) defines
these unreleased additions; source, publication and external-client adoption
are separate states.

## Startup recovery and conversation recency (2026-10-15 source)

The post-alpha.10 Windows recovery path verifies already-exited recorded PIDs
without starting a helper per tree. It keeps process/Job ownership evidence and
does not infer successful old task effects from process exit. Issue 371's
historical first-read latency remains open; startup readiness is not Session
read/render completion.

Shared-Host historical process recovery runs once under its exclusive Owner
and Session-storage fences, before readiness. Client connection and private
embedding do not repeat it. Final process cleanup retains exact local
registrations and the existing Job/supervisor/durable-outcome proof. Preflight
projects canonical Actor metadata across all admitted non-archived Sessions;
resume indexes are presentation caches, never liveness authority. Windows
identity batches share one OS observation without changing persisted encodings
or caching external PIDs across checks.

Canonical Session persistence maintains optional `lastMessageAt`. Storage,
read-only CLI discovery, Host, and SDK lists share message-recency ordering,
creation fallback, and deterministic ties. Metadata changes and compaction do
not manufacture activity. New cursors carry a live ordering boundary;
`before` remains a creation-time filter. See [Client contract](CLIENT_CONTRACT.md).

## 1. System Overview

KodaX is a TypeScript monorepo with five core workspace packages published as
one public npm package with multiple SDK subpaths. The optional Artifact API
is implemented in a private `artifacts` workspace and delivered in that same
`@kodax-ai/kodax` tarball:

```text
packages/
  llm/      provider abstraction, streaming, capability metadata
  agent/    generic Agent/Runner, orchestration, skills, MCP, tracing, workflow
  coding/   coding-agent preset, tools, prompts, sessions, workflows
  host/     engine, Host protocol v2, transports, sandbox, config and Session storage
  repl/     Ink terminal UI and interactive commands
  artifacts/ private file authoring/rendering and visual evidence source module
src/        CLI, ACP, bootstrap and public SDK entry points
benchmark/  eval harness, datasets, and prompt-change rules
```

The package is `@kodax-ai/kodax`. This tree exposes the root API plus seventeen
SDK subpaths: `/agent`, `/llm`, `/coding`, `/media`, `/repl`, `/skills`,
`/mcp`, `/session`, `/client`, `/browser`, `/runtime`, `/sandbox`, `/a2a`,
`/artifacts`, `/artifacts/client`, `/artifacts/runtime`
and `/artifacts/kodax`. Artifact resources are staged intact under `dist/artifacts/`;
core startup does not load renderers. This distribution change is local and
requires a future npm release.

The v0.7.89 coding plane keeps built-in web search local and bounded: the
default transport sequence is DuckDuckGo HTML, Bing RSS, then Bing HTML, while
an explicit endpoint remains isolated. Daemon host bridges expose leased Host
Tools through run-scoped definitions and a cache-stable capability catalog
block; registry-first dispatch, revoke handling, side-effect metadata, and A2A
authorization prevent cross-run or cross-provider leakage. Ordinary history
projection treats replaceable managed context as topology-transparent and
rebuilds pre-v4 page caches. Shell and sandbox boundaries are unchanged.

The v0.7.90 hardening keeps the same boundary while making failure recovery
explicit. A workspace session that times out fails its pending RPC and closes
orderly before replacement; cleanup receives the reset-grace budget, and daemon
diagnostics preserve Error causes. Lineage/archive maintenance retains direct
clone predecessors, while the coding materializer supplies provider-valid object
schemas for run-scoped tools.

Historically, v0.7.91 added a durable exit-settlement transaction at the SDK
boundary. It records the exact daemon owner and boot identity before stop,
reuses the existing owner-policy fence, and only repairs identity-scoped
process/Job/ACL residue after containment and shutdown evidence pass. A
same-boot POSIX ambiguity is retained as a blocked ticket rather than guessed
or force-signalled. The live output projection similarly separates logical
responses from physical provider requests, so Runtime snapshots and raw
journals served different authorities. That exit-settlement protocol and the
durable Runtime event journal are removed in the current development tree;
use the current Client/launcher lifecycle below.

The same Runtime owner also settles user interaction. AskUser and permission
callbacks receive an AbortSignal tied to the authoritative request; separate
`userInputTimeoutMs` and `permissionTimeoutMs` values are validated before
startup. Ordinary questions wait indefinitely by default and allow explicit
skip. A positive Host `userInputTimeoutMs` enables a deadline; 0 disables it.
Skip and timeout return a normal unanswered tool result. Dismissing a question
does not interrupt its Run; explicit Stop does. Defaults are never auto-submitted.
The SDK helper resolves permission UI through the Runtime rather
than trusting a late dialog result. Interactive hosts recover a stale prepared
Session tail with a full authoritative delta, while background persistence
errors remain visible diagnostics.

The v0.7.92 Runtime treats filesystem-effect coordination as an operation
lease, not a process-lifetime lock. Queue tickets share a token with the exact
coordinator lock and heartbeat while waiting. A stale same-process ticket is
reclaimed only when that token no longer owns the lock file. Effect release
writes a token-scoped marker first so a later transaction can drop the matching
settled owner while the shared daemon PID remains alive. An exact active lock
or an unproven process tree stays fail-closed. Managed Runs persist the
canonical Session before publishing completion; repo-intelligence and task-file
projections are asynchronous maintenance. Runtime uses the managed executor
Promise, not the legacy `onComplete` callback, as terminal authority. Hosts
require `sandboxRuntime:4` and `crashOutcomeModel:2`; an idle older daemon may
be replaced, and a busy one fails closed. Resume reconstruction derives the
TUI transcript from canonical Session `messages` first; `uiHistory` may overlay
display metadata or append UI-only entries, but cannot hide ordinary
conversation. Presentation-only synthetic completion events stay host-owned
when a non-empty CLI `uiHistory` exists. This slice does not close Issue 256's
lost-ancestor descendant-closure boundary.

The v0.7.93 Runtime keeps those contracts and closes three follow-up gaps.
A durable Windows `failed` shutdown outcome ends the orderly daemon-exit wait
and uses the existing exact recovery path immediately. After a verified boot
change, shared previous-boot ACL markers may be recovered under the machine
lock without entering Setup or elevation. Provider Stop classification uses
isolated Anthropic/OpenAI abort-class identity so a typed SDK abort is not
redacted as a credential failure. Same-boot ACL and POSIX recovery remain
fail-closed.

The v0.7.94 filesystem-effect refinement separates sandboxed text sinks from
host-privileged sinks. Runtime `write`, `edit`, `multi_edit`,
`insert_after_anchor`, and `undo` execute their snapshot and commit through the
same ASRT workspace policy, keep only a normalized-path FIFO, and may therefore
run while a compatible background shell remains alive. A standalone Coding
consumer with no Runtime capability retains the existing direct lease. A
covered workspace target fails closed when the Runtime capability is
unavailable; non-workspace targets and all other host sinks retain the direct
lease. Helper stdin failures stay on the text-mutation operation Promise.
Linked-worktree and submodule relationship files are read through strict byte
bounds before git trust. Shell policy owners and namespace owners remain in the
coordinator so incompatible Windows ACL transitions and worktree path-alias
changes are still fenced.
KodaX-created linked worktrees are added to the owning Session's exact sandbox
policy before their paths are returned to the model. The roots persist across
Runs, must still prove the same Git common-directory backlink when restored,
and are revoked after removal; unrelated sibling directories never inherit the
workspace policy from a naming convention alone. A Session rooted in a real
submodule derives that common directory only from a byte-bounded
`.git/modules/.../config` `core.worktree` backlink to the exact workspace;
candidate roots still have to prove linked-worktree `gitdir` and `commondir`
backlinks.

FEATURE_295 replaces that coupling in v0.7.96 on Windows, Linux, and macOS. Trusted `write`,
`edit`, `multi_edit`, `insert_after_anchor`, and `undo` execute in the KodaX
Runtime through a narrow in-process filesystem primitive. Final handle-derived
identity, no-follow traversal, a stable per-canonical-namespace kernel lock, locked
revision CAS, flush, and atomic replace constrain the write. The primitive has
no dependency on ASRT, shell setup, a runner, workspace sessions, cleanup,
reset, owner, or poison state; text-tool policy is a trusted-host boundary, not
OS-token sandbox enforcement. Windows shell/process execution is a separate
native host/runner protocol: ASRT provides network/account services, the
runner supplies a restricted policy-capability token (with exact write
capabilities plus shared-group read access and the dedicated account, per-launch logon, and Everyone
compatibility SIDs, matching current Codex), uses a nonce-bound policy-capability private desktop, and creates the target suspended
inside a no-breakaway, kill-on-close Job before `Ready` and resume. Linux and
macOS shell commands use per-command ASRT bubblewrap/Seatbelt preparation with
no KodaX workspace-session owner. Windows v2 setup reuses a healthy fixed
account SID across setup versions and records the protected protocol generation
before shell admission; only damaged identity state rotates.
The Windows private desktop uses a full-policy capability, while persistent
filesystem ACEs use the setup's stable filesystem nonce + canonical-root +
`allowRead`/`allowWrite`/`denyWrite` clause capabilities. Every canonical root
converges the same stable ACE set, and the command token activates only its
authorized clauses. The restricted target's enabled traverse privilege reaches exact
allowed roots without persistent private-ancestor ACEs or profile-DACL
propagation. Because `WRITE_RESTRICTED` does not enforce restricting SIDs for
reads, Windows per-command `denyRead` fails closed as `unsupported_policy`
before setup, DACL mutation, or target start. Windows setup generation 11
upgrades a healthy generation-8 or released generation-9 identity in place without replaying the
generation-8 legacy ACL migration proof. One setup-only elevated native parent
receives a small explicit base64 envelope, validates its versioned digest-bound
`installing` marker inside the protected control directory, and synchronously
converges NUL compatibility plus profile read capabilities. Profile and SSH
configuration dependency ACL exclusions match Codex; ordinary tool reads remain
supported. Generation-10 SSH ACL cleanup is setup-only and preserves exact old
SID/nonce/root ownership across retries. It does not change the fixed ACL or
per-command token/concurrency mechanism. The setup caller
atomically publishes the ready marker only after that parent succeeds; no helper
overlaps ordinary admission. The bare interactive Windows CLI verifies this
generation before creating its REPL Runtime. A stale generation reuses that
setup-only boundary; concurrent starters serialize only the repair and followers
recheck the completed state. One no-side-effect target start and exit proves the
new generation before startup reports ready. Non-interactive Runtime/daemon/SDK
startup remains verify-only. Only profile directories are setup-owned: admission
re-applies a replaced top-level profile file, and a setup-owned directory with
missing ACEs is left out of that command's token and reported as
`degradedReadRoots`. It fails instead when a write root of the command reaches it
(ADR Issue 399 note). Shell Temp variables use an empty per-command child
under system TMP, so command admission never rewrites the shared Temp/AppData root;
ordinary command admission never invokes UAC, that migration, or
revokes shared ACL state. New sandbox policy grants broad
 host reads instead. Native requests no
 longer add the protected artifact-cache root as a redundant `denyWrite` root,
 so upgrades neither grow those historical residues nor conflict with the
 control verifier. Existing cache denies remain unchanged: owner/protection,
 masks, flags, and SID shapes cannot prove individual ACE provenance.
This setup-10/setup-owned-root plus private-Temp/recovery boundary advances
`sandboxRuntime` to 11 so a newly linked client replaces an idle older daemon and
refuses to mix with a busy one.
If the resolved Agent Home is itself below an actual requested write root, the
Runtime creates the five fixed host-owned internal directories before adding
them to `denyWrite`. This is local directory materialization, not setup,
capability convergence, or a synchronization boundary; it prevents native root
validation from rejecting a non-existent deny root on first launch.
The protected control directory is doctor-verified and setup-repaired only
after the sandbox SID is idle. Repair can retire an expired dead-PID request or
a dead-owner terminal record that already proves Job drainage; live,
unexpired, malformed, unknown, and deny-recovery records remain fail-closed.
On Windows, an embedded release manifest pins the text/shell sidecar protocols
and hashes plus the ASRT release version and hash. Host-side uses (the text
binding, Job supervision, the SID probe and the elevated setup helper) run the
hash-verified shipped image in place from the install folder, which the Host
already trusts; Host startup therefore never writes to LocalAppData (ADR-104).
Only images a sandbox identity runs are staged in a protected content-addressed
LocalAppData store, anchored at the physical folder behind `%LOCALAPPDATA%`. A
loaded embedded manifest resolves its exact verified protected-cache hash before
consulting mutable package/link source; source verification and atomic
publication occur only when that exact generation is absent. The staged
executable is rechecked before broker startup. The shell artifact grants
read/execute to the dedicated sandbox group SID, and ASRT grants local Users
read/execute; none grants sandbox write/delete. Unix keeps its binding in a protected Agent
Home cache and loads it through a digest-verified no-follow descriptor below a
UID-owned mode-`0700` state root, which sandboxed shell policy cannot write. The
fixed bootstrap provisioner never receives model text or shell stdin.
Windows uses a host-SID private mutex; Unix uses a fixed per-UID system
coordination root and private inode carrying kernel `flock`, no-follow
descriptor walking, file/parent `fsync`, and rename. Atomic replacement is the
 commit point; any Unix-only durability/rollback uncertainty after it carries a
 complete receipt and is surfaced as `text_mutation_commit_uncertain`, never as
 an ordinary retryable I/O failure.
Neither platform treats an on-disk file as persistent lock ownership.
Windows v2 shell invocations do not own a command-lifetime filesystem-effect
lease. Arbitrary shell writes remain normal OS races and are not serialized by
the text CAS.
Protocol 10 binds every request to the protected setup marker's path and digest.
The native host holds a non-delete-sharing marker handle through durable target
`Started`, so setup rotation and command start are linearized without a global
admission lock. A warm exact ACL policy is read-only; effective inherited
normal-token grants are accepted, while a missing exact restricted capability
is converged using `SET_ACCESS` and DACL readback without a cross-process target
mutex. Setup alone provisions artifacts/control state and performs legacy or
full crash recovery. Unsupported Windows `denyRead` never reaches ordinary
command admission; setup alone may retire pre-cutover receipts.
Each command otherwise owns independent pipes, token, Job,
resume/started records, and terminal proof. Exact-authority
network brokers remain reusable and retire a failed readiness attempt.
When target-start or terminal proof fails, or trusted terminal proof reports
runner/controller loss, cleanup immediately detaches that broker generation
from reuse. Existing holders finish against the detached
generation, while new commands create a replacement without waiting or stopping
those holders. Detached generations remain in live-capacity accounting until
their processes exit, preventing rolling replacement from overcommitting ASRT's
fixed port pool. Each native startup/control phase is bounded to 15 seconds
without shortening the command deadline; caller-local abort or a shorter caller
deadline does not retire a healthy shared broker. A cleanup-proven pre-Resume failure may re-enter the existing
permission boundary, while started or uncertain work is never replayed.
The final Windows target is creation-time contained. Issue 307 separately
tracks the ASRT-owned shared-account runner's pre-main window, which also
exists in current Codex and requires an upstream spawn boundary to eliminate.

The v0.7.94 Runtime recovery boundary does not change
capability versions. Run finalization owns and observes
its complete persistence chain. A durable terminal status wins over a failed
event append; failure to persist either authority produces an explicit
`unknown` lifecycle error and keeps Session execution fenced. Sandbox and
managed-child cleanup errors are observed and recorded instead of escaping as
process-global Promise rejections. Skill `allowed-tools` does not restrict
tools; malformed hook JSON is diagnosed; `PostToolUse` still runs if an embedder
result observer throws. The v0.7.95 release additionally reconciles a
status-lock cleanup error after a terminal commit only when the reread status
exactly equals the local proposal; that path still emits one terminal event,
while any different authority wins.

Daemon transport reports connection facts independently from Run outcome.
Clients receive a close code, `connectionId`, and `reconnectable` marker, while
durable Run status remains the authority for `daemon_crashed`. A host that has
received a `runId` reconnects by creating/attaching a replacement Runtime and
querying then awaiting that exact Run. Reissuing `runs.start()` is forbidden
because it can duplicate provider and tool effects. Classified failures produce
one bounded `failureDetail` at the Runtime failure boundary. Terminal failure
events, settlement `run.updated`, result/status, and Session diagnostics reuse
that fact so classification cannot
drift. Stable KodaX codes are separate from optional upstream codes/request
IDs. Display text is generated from KodaX-owned templates, so provider response
bodies, credentials, prompts, raw header collections, URLs, local paths, stacks,
and raw errors are not copied across the boundary; only allowlisted metadata is
extracted.

For a Windows daemon Runtime, startup is a three-part process boundary: the
bundled native `__daemon-job-supervise` helper creates the daemon suspended,
assigns it to a kill-on-close Job Object, publishes readiness and resumes it;
the same out-of-Job helper then waits for daemon exit and for the Job's
active-process count to reach zero. The SDK and CLI consume that
boundary as a verified shutdown contract rather than treating PID exit alone as
completion.

Actor settlement is a separate durability boundary. Progress observations are
coalesced once across the complete controller tree. Terminal settlement starts
its five-second canonical deadline only after a phase-aware store admits the
save. Actor mutation order and process-local storage dequeue apply backpressure
without consuming the writer-lock budget; the store eligibility bound begins
only after dequeue, so either a long local queue or a legal Session writer-lock
wait cannot become commit ambiguity. Queued and
pre-commit work can be cancelled before file replacement and must not write
late; an in-flight canonical replacement remains fail-closed, while a returned
replacement error is resolved by authoritative persisted-shape snapshot readback. Canonical success
releases Actor state while cache, watermark, topology, and lock maintenance stay
serialized and surface only as degraded diagnostics if they later fail.
The readback compares the JSON-persisted Actor snapshot, not revision alone. A terminal
settlement also monitors the active predecessor save and fences a predecessor
whose canonical replacement remains unresolved. Same-owner repair reuses the
same phased boundary, so its queue, lock, and post-commit waits are not charged
to the five-second canonical deadline. On unknown durability, Runtime
fail-closes root and child work, suppresses later effects, and automatically
reloads only an exact same-owner snapshot before durably quiescing remaining
turns. A turn already terminal in that snapshot keeps its durable fact over a
pending executor intent; a non-`interrupted` mismatch is reported, not fenced.
A write whose result is unknown is read back by revision and owner before it
is adopted, rolled back, or fenced. Owner conflicts, unrepairable snapshots,
and repair past its five-minute budget are never treated as successful
cancellation: the Run ends `failed` with `effectOutcome: unknown`, while the
Session stays fenced until background repair succeeds or the Runtime reclaims
the tree in-process the way restart recovery does, once pre-fence effects have
settled and no live foreign owner holds it (`actorSettlementConvergence:3`). A fenced
Session never blocks Host stop: preflight skips the turns of a fenced controller, and
the daemon treats a close that failed only on such trees as a completed shutdown,
leaving the trees to the next Host. Same-owner repair and abort close effect
admission; the logical convergence boundary also waits for each exact tool
execution admitted before the fence. The Session route then releases without
waiting for the old executor Promise. An abort-ignoring provider remains unable
to publish callbacks or begin new Runtime-mediated effects. Ordinary healthy
after-turn input still defaults to coding mode; mode
inheritance is reserved for work that actually drains behind durability repair.

The workspace sandbox permits broad Agent Home reads, including credential,
security-config, and Runtime paths, without a preflight review. At a proven
host boundary, concrete credential reads and credential/security-control
mutations become Auto[LLM] reviewer facts; a generic sensitive label alone is
not a reason to deny. Ordinary Agent definitions, Sessions, tool results, and
intermediate artifacts remain working data. These concrete home-root and
Runtime-control-plane effects are evidence for Auto[LLM], not an Agent-Home
special hard boundary: Full Access skips that reviewer exactly as documented.
Explicit forbidden rules and the Codex dangerous-command policy remain
effective. Upgrade cleanup still quarantines legacy
unauthenticated `processes/children` records without signaling a process.
The v0.7.85 containment path used ASRT workspace sessions, a per-effect Job,
policy-owner fallback, and a cross-process filesystem-effect lease. FEATURE_295
supersedes that path for shell and controlled text tools; Issue 326 also removes
it from worktree lifecycle. Worktree calls retain only same-exact-path local
ordering and otherwise use Git's own cross-process locks. The current
v0.7.96 boundaries are defined above: trusted text is host-authorized and never
enters the shell graph, while Windows shell uses per-command native token/Job
containment and Linux/macOS use one ASRT command wrapper per invocation. Legacy
sensitive-root guards and pre-cutover execution-deny receipts are retired by
setup-only upgrade reconciliation. Dynamic Windows `denyRead` is reported as
unsupported before target start; POSIX keeps the ASRT policy field.

Since v0.7.97 the Runtime streams events live in-process instead of owning a
per-Session durable journal (the retired v0.7.85 design): events carry a
per-Session in-process `seq` ordering hint that never survives an owner
restart, observation snapshots record the seq high-water, and A2A maps each
Task to one Runtime Session. Stale observations are invalidated with reason
`runtime_changed` whenever a Session is deleted or recreated. The Memory
surface is likewise host-governed:
conversation-first explicit mutations use stable semantic claim keys and a
host-owned handled-operation marker, while exceptional inferred changes remain
reviewable. F289/F290 drain and lesson pipelines are bounded and observable;
the experimental SDK adds only the management facade supported by the supplied
controller.

The v0.7.86 hardening layer makes Runtime owner recovery atomic and
fail-closed: inline fences are removed only when process identity is proven
dead, and owner/learning locks carry an OS process-start identity so PID reuse
cannot preserve stale ownership. Windows sandbox effects now require a
termination proof before ACL recovery; durable owner markers and a shared
recovery lock serialize one active sandbox owner per KodaX home across Runtime
profiles. Missing termination proof fences later filesystem effects and never
replays a possibly side-effecting command. POSIX workspace admission initializes
fresh `KODAX_HOME` policy roots before identity capture, waits only for its
workspace-local warm-up within the Shell abort/deadline, and retires a cached
session when lease cleanup fails.

## 2. Layering

```text
CLI / REPL / Space / IDE / SDK / binary
          |
          v
src/sdk-client, src/sdk-runtime-public  - public SDK facades
          |
          v
packages/host    - Host protocol, runtime services and ownership
          |
          v
packages/coding  - KodaX coding preset and tool loop
          |
          v
packages/agent   - Runner, fan-out, stop hooks, skills, MCP
          |
          v
packages/llm     - provider registry, streaming, side queries
```

Layer rules:

- `llm` has no dependency on KodaX product logic.
- `agent` can be used without `coding`.
- `coding` builds the coding agent on top of `agent` and `llm`.
- `host` composes runtime services over `coding`, `agent` and `llm`. Its
  `host-protocol` and `host-client` entries supply the browser SDK.
- `repl` owns terminal UX and consumes the Host's headless config, command,
  permission and Session services. CI rejects Host dependencies on `repl`
  and the root CLI/SDK, and load-time cycles between modules or workspaces.
- Inline capabilities such as skills, MCP, tracing, session-lineage, memory,
  and workflow are subtrees, not separate workspace packages.

**The Host is a library (ADR-094, FEATURE_321).** One Host implementation
serves every transport:

```text
llm -> agent -> coding -> host
                      |
   packages/host/src/host-assembly  - Runtime + integrations + blobs + keys for one home
   runtime-daemon/host-core - v2 peers, management, close
                      |  one v2 contract, one KodaXHostClient
      +---------------+------------------+
   memory           stdio            IPC / WebSocket
 createKodaXHost  serve --stdio     kodax host serve (the daemon shell)
```

- `createKodaXHost({ home })` (`/runtime`) opens the core in the caller's
  process and hands out in-memory owner clients. `kodax host serve --stdio`
  opens the same core and attaches one stdin/stdout connection;
  `spawnKodaXHostClient` (`/client`) starts that child and dials it.
- `kodax host serve` without `--stdio` is the shell: it adds the endpoint,
  token, network listener, A2A, orphan/idle exit and signal handling around
  the same core.
- The local launcher (`packages/host/src/host-launcher.ts`, used by `ensureKodaXHostClient`
  and `kodax host start`) probes, checks and stops the Host over v2. It
  decides by build identity: an idle older build of the same installation is
  replaced, a newer or busy Host is used, and another installation's Host is
  never replaced. Every failure is `unavailable` with a `reason`. It keeps the
  process-safety rules: startup gate, single Session-storage writer, owner
  identity check against the lock, stop only when idle, never kill, wait for
  the old owner to exit. Any pre-v2 Host is refused with `host_too_old`
  without killing it. A daemon start that finds such a Host holding the home
  reports the same non-retryable reason, not an identity mismatch
  (Issue 485).
- FEATURE_314 completed in `v0.8.0-alpha.1`: v2 handlers call the engine
  directly and Host protocol v1 (including the v1 stop fallback) has been
  removed. FEATURE_322 split the engine into domain services in
  `packages/host/src/runtime/`. The root SDK facades preserve the public subpaths.
  The internal Host workspace tarball includes the compiled engine, protocol and
  native authorities available in the build. An embedder can serve a home with
  `createKodaXHost`. Starting a separate CLI Host process requires the full KodaX installation.

Design blocks and tickets: [v0.8.0](features/v0.8.0.md).

## 3. Runtime Shape

```text
TUI / desktop / IDE / automation product consumers
  -> KodaXHostClient (kodax/2 protocol v2)
  -> @kodax-ai/kodax/client (ensureKodaXHostClient / connectKodaXHost / spawnKodaXHostClient)
     or @kodax-ai/kodax/runtime (createKodaXHost)
  -> Host core (memory / stdio / IPC / WebSocket)
  -> coding -> agent -> llm
```

`ensureKodaXHostClient` uses the common local v2 launcher (`packages/host/src/host-launcher.ts`).
The Host owns Session storage,
input admission, Run outcomes, interactions, config and integrations. Clients
replace current views and explicitly page canonical history, rather than
building an authority from raw event deltas or writing Session files.

Both connection entries expose optional local `onStartupProgress` using the
shared pure `ClientStartupProgress` type. Launcher `ready` means Client APIs
are usable; REPL `onBeforeRender` handles the later terminal display handoff.
New Hosts report `initializing/phase` at actual module, extension, Runtime,
recovery, MCP, Session-resource, A2A and listener boundaries. The launcher reuses
its readiness poll and bounded bootstrap-log tail; these display observations
do not change readiness, ownership or startup deadlines.
See the [Client contract](CLIENT_CONTRACT.md#连接启动与所有权) for these boundaries.

An app that owns its agent runs a Host of its own (ADR-094): in its process
with `createKodaXHost`, or as a private child with `spawnKodaXHostClient`. Both
serve the full v2 contract on a home only that app uses; the home's lock names
the app (`privateTo`), so every other Host, CLI or launcher fails at once with
`home_private` instead of joining it. An in-process Host makes the data root,
the `KODAX_*` environment projection and the registries process-wide, allows
one Host per process, never exits the process or touches stdout, and on close
ends only the children it started under its home. `/runtime` loads no terminal
UI, because Host code imports the REPL package's `headless` subpath.
`createKodaXRuntime()` still throws `RuntimeHostMigrationRequiredError` unless
`mode` is `'daemon'`, and the in-process `runKodaX` family has no Host contract
(Sessions, recovery, approvals, views). The Worker-hosted embedded Runtime has
been removed; retained handler/semantic workers and the AMA Worker role are
separate concepts. Products do not silently fall back to another owner after a
failed connection.

A shared Host is located through home/profile identity, while storage ownership
also prevents two independent writers to the same actual Session root.
`disconnect()` releases one Client; `observation.close()` releases one observer.
Neither stops a Run. Session/Run Stop and explicit idle Host shutdown have
separate receipts and completion boundaries. Recovery of unknown external work
never means automatically executing it again.

CLI and SDK auto-start use the same candidate lifecycle: the spawned process
remains referenced until its own PID is healthy, and only that candidate process
tree is reclaimed on exit, timeout, identity mismatch, startup cancellation, or
loss of the owner race. Healthy daemons detach and remain available for later
clients; there is no production zero-client idle reaper.

Packaged Electron daemon auto-start uses the application executable only as a
bootstrap Node host. A preloaded scrub import removes `ELECTRON_RUN_AS_NODE`
before daemon application code loads, so ordinary children do not inherit it.
This requires Electron's default-enabled `RunAsNode` fuse; fuse-disabled hosts
must start an ordinary Node/CLI daemon and attach to it.

The Host's subprocess helpers own the Windows visibility boundary for
background subprocesses. Non-interactive memory/Git, provider CLI/ACP, LSP,
clipboard, worktree, review, extension-command, checkpoint, and sandbox child
processes request hidden consoles. Explicit editor, terminal, and PTY paths stay
interactive. Bundle validation audits the retained runtime subprocess paths;
there is no published `runtime-worker.js` sidecar in this tree.

Windows descendant cleanup is identity-checked and exposes observable
uncertainty instead of bare-PID success. Its current Toolhelp/CIM snapshot model
is still observation rather than containment: a descendant can become
unreachable after an intermediate parent exits. Issue 256 remains open after
v0.7.87; this provider release assigns no replacement target for the remaining
host-issued Worker owner lease. The v0.7.86 daemon/per-effect Job and sandbox owner
attestation slices narrow the risk but do not close that Worker-owned boundary.

The coding runtime preserves Sidecar terminal meaning end to end:
optional post-completion offers remain successful, required clarification can
produce a structured blocked terminal, and only an eligible revision can
publish budget-approval state. Embedded and daemon clients observe the same
blocked code and reason.

Shared Coder daemon control is fact-based rather than connection-owned. One
atomic `sessions.observe` call returns the authoritative transcript/settings/
run/interaction projection and installs the post-snapshot event stream without
a gap at the low-level Runtime boundary. Product `sessions.observe` publishes
complete current views without an event cursor. Mutations use domain identities;
same-session runs receive stable order and settings/grants use revision CAS.
There is no generic control receipt/journal. Unknown external effects are not
automatically replayed after a failed response or Runtime restart.
The packaged transport authenticates a single local OS-user/profile trust
domain with a random profile token and user-only pipe/socket access. Host-
granted scopes gate RPC families; stable client instance IDs provide
attribution and retry binding, not independent authentication. Per-application
credentials between mutually distrusting same-user processes are not part of
the current local-daemon contract.

Space-only integration stays behind two narrow reverse bridges. A keychain
broker supplies a provider/run-scoped credential directly into an in-memory
provider context; a Host Tool lease injects only the explicitly bound run's
capabilities. Both registrations are authenticated-client/connection owned,
never ambient profile capability. Dispatched Host Tool calls are never blindly
replayed. Daemon and inline Coder share one owner policy fence, including a
sticky inline rollback mode. Partner remains a private inline Runtime with a
distinct product data namespace and does not participate in the Coder fence.
An explicit daemon-enable command performs owner-policy reconciliation inside
the SDK coordination fence: it may remove only a parseable inline owner whose
process identity is proven gone. Live, unreadable, legacy-kind, daemon-kind,
and unverifiable owners remain fail-closed; embedders never delete owner files.

Daemon calls cross a typed DTO boundary. Process-local callbacks,
class instances, `AbortSignal`, cyclic values, and extension runtime objects do
not silently cross or execute in the client. Runtime methods bridge abort,
events, permissions, artifacts, config, and owner-loaded extensions instead.

Permission is an owner-plane concern with four canonical profiles: Plan,
Edits, Auto[LLM], and Full Access. Edits and Auto first run eligible shell calls
inside the OS sandbox. A completed invocation is authoritative and creates no
review. Only a proven pre-start denial/unavailability reaches Exec Policy and
then the user or LLM reviewer; a target-started/uncertain call is never replayed.
Full Access samples the profile once per Bash call, then skips sandbox and every
approval path, and asks only before deleting an important folder (ADR-092).
Explicit forbidden rules and Codex dangerous-command policy can still block.
Auto reviewer state is per turn;
infrastructure failure retries once (90s then 180s) and then blocks with a safer
route rather than widening authority.

The Runtime owner also owns interaction deadlines. Permission defaults to five
minutes and expires fail-closed. Ordinary AskUser defaults to no deadline
(`userInputTimeoutMs:0`); an explicit Host deadline returns `unanswered/timeout`,
never a recommended/default answer. User skip and non-interactive inability
remain distinct normal outcomes. Runtime resolution aborts host prompts through
SDK AbortSignals so a late answer cannot revive settled work. A local client
timeout does not settle the Host request. MCP elicitation shares cancellation
ownership and converts unanswered results to protocol `cancel`.

REPL-to-Runtime permission settings are serialized per Session. The UI projects
the selected canonical profile immediately, then reconciles owner acknowledgement.
Legacy `auto-in-project` and Auto[RULES] inputs normalize to Auto[LLM] and are
omitted from new writes and events.

The classifier input boundary is owned by `classify`, not by individual
guardrail callers. It projects the current action independently and sanitizes
the accumulated Runner transcript into a UTF-8-byte-bounded factual subset.
This prevents a prior multi-megabyte tool result from consuming the current
permission verdict's transport/inference deadline.

The public Runtime contract mirrors that boundary. REPL and root SDK entries
export the four canonical profiles plus the input-only `auto-in-project` alias.
Session state owns only the reviewer model; normal review deadlines are fixed
at 90 seconds plus one 180-second retry. Auto-started daemon clients require
`runtimeAutoModeGuardrail` v5 and `sharedSessionSettings` v2, preventing an
alpha.6 client from attaching to a daemon that still implements the earlier
permission-before-sandbox or three-profile settings contract. Version
negotiation treats requirements as minimums. Side-query diagnostics report
only coarse, observed timing/retry facts, while guardrail spans start before
and end after the awaited callback.

Runtime text and reasoning deltas are coalesced before sequence allocation
and live subscriber delivery. The source owner preserves
flush boundaries and an 8 KiB accumulated-merge limit. Clients that depend on
this behavior require `runtimeEventCoalescing:1`; daemon auto-start may replace
only an idle older owner and fails closed when preflight is unsafe.

Provider output is additionally projected by logical response and physical
request identity. Each request emits `responseId`, `providerRequestId`, and an
explicit append/replace mode. The observation snapshot exposes only effective
segments; the removed Runtime journal provides no replay of abandoned requests.
`liveOutputSegments:1` is mandatory for new SDK clients; an auto-start client
gates it from the authenticated read-only probe before attaching the embedder's
stable identity. It may replace an incompatible daemon only after the existing
management, client/work-idle, owner/process-start identity, process-exit, and
verified-shutdown fences pass.

Session read APIs expose three intentionally separate planes: active model
context, raw append-order transcript audit, and ordinary conversation. The
ordinary projection is owned by the Session implementation, folds only
provenance/topology-proven copies, preserves ambiguity, and carries immutable
revision-fenced boundaries through standalone and Runtime paging APIs.

First-run setup is a pre-Runtime CLI branch. One root-owned coordinator
validates and creates the core, MCP, Extensions, and A2A active files plus
annotated templates through shared lock/revision checks, preserving readable
legacy declarations and never overwriting existing files. Provider readiness
then consults the canonical catalog and environment; a standalone terminal
interaction produces a non-secret choice, and a revision-checked atomic
mutation writes only provider metadata. The CLI exits for terminal environment
refresh. This branch never initializes the daemon, Runtime, session,
extensions, or provider network client.

The main coding path is:

```text
user input
  -> CLI / REPL / SDK adapter
  -> KodaXOptions
  -> Runner.run(createDefaultCodingAgent(), prompt, presetOptions)
  -> coding substrate
  -> provider stream + tool loop
  -> main-agent checks of actual results; extension Stop / goal lifecycle
  -> KodaXResult + session updates + UI/events
```

The main agent uses a single Provider/tool loop. `ama` is the only agent mode:
the Runner-driven Worker can dispatch child Actors. `sa` and `amaw` are
deprecated inputs. Managed entries run AMA for them, and `runKodaX` treats `sa`
as unlabeled. Every root Run, from any SDK entry or Runtime `runs.start`, runs
the managed Worker; the direct root engine and `system.md` are retired, and an
explicit Runtime `mode: 'coding'` is ignored with a warning. A root without
`agentMode` gets the Worker trimmed to its tools. The internal leaf executor
runs child Agents, specialists and one-shot calls with their own prompts. Each
builtin tool has one description on every entry. The retired V1
Scout/Planner/Generator/Evaluator pipeline is not a current execution mode.
Optional reviewers are ordinary child Actors, using existing evidence and
artifact channels. The main agent checks actual results and owns the final
answer.

Artifact evidence uses one `ArtifactExecutionPort`: independent Node hosts use
the optional runtime; shared CLI/Space consumers use the existing Host's tool
Runs and PNG attachment reads. Nine SDK operations include explicit preparation
and checked binary evidence reading. PPTX authoring/limited edits and PDF,
image/SVG, candidate DOCX, local HTML/SMIL backends run on demand and headlessly;
core startup loads no renderers. The Agent reviews actual pixels and owns repairs;
mechanical readiness does not certify quality. See [support and integration](ARTIFACT_SDK.md)
and the [accepted design](ADR.md#unified-artifact-execution-and-evidence-boundary).

## 4. Provider Architecture

`packages/llm` provides:

- 16 built-in provider aliases,
- custom provider registration,
- OpenAI- and Anthropic-compatible protocols,
- CLI bridge providers for Gemini CLI and Codex CLI,
- stream normalization,
- lossless Provider-reported cache usage, including explicit-zero versus
  unreported semantics across CLI/ACP/Runtime boundaries,
- isolated ACP/native-CLI session namespaces with fresh stateless calls,
  native-ID-only resume, restartable pseudo transports, and process-exit
  validation after the terminal CLI event,
- effort-first reasoning and request-timeout config normalization,
- capability metadata and provider policy gates,
- side-query support for Stall detection, Auto permission review and other
  explicitly requested out-of-band LLM calls; the Sidecar Verifier is retired.

The 2026-07-25 Kimi snapshot makes `kimi-k2.7-code` the public default, keeps
HighSpeed/K2.6/K2.5 as explicit routes, and treats thinking support as a
route-specific wire contract rather than a generic compatible-provider toggle.
The separate `kimi-code` subscription alias defaults to the direct upstream
`k3-256k` Model ID, retains `kimi-for-coding` for K2.7 Code, and offers a
1,048,576-token `k3` tier. Both K3 routes use `thinking.effort` for reasoning
intent, defaulting to `high`.

K3.1 is separately selectable on both Kimi aliases: subscription IDs
`k3.1-pro` / `k3.1-pro-highspeed`, public IDs `kimi-k3.1-pro` /
`kimi-k3.1-pro-highspeed`. These routes always think and default to max
effort; their serializers use native `output_config.effort` (Messages) or
`reasoning_effort` (Chat Completions). See the
[provider contract and verification status](../public_docs/configuration/providers.md#kimi-k31-routes).

The v0.7.88 Zhipu Coding Plan routes keep logical model capacity separate from
the upstream model identifier. `zhipu-coding` defaults to `glm-5.3` and keeps
`glm-5.2`; `zai-coding` and `ark-coding` also default to `glm-5.3` while
keeping `glm-5.2` (Ark alias `glm-latest`). The compatible wires receive those
IDs verbatim, without a
synthetic `[1m]` suffix. GLM-5.3's always-thinking contract lowers `off` /
`none` to low effort at the provider boundary.

The 2026-10-28 Ark refresh adds six documented DeepSeek/GLM/Kimi routes on
the same Coding endpoint. Per-model capacity and media gates stay separate
from direct-provider metadata. Ark V4.1's effort requires adaptive thinking;
K3.1's forced-tool rejection falls back to automatic tool choice while
retaining thinking. See the
[Ark model contract and live verification](../public_docs/configuration/providers.md#ark-coding-catalog-refresh-2026-10-28).

MiMo Coding and its public mirror now select V2.6 Pro/Flash; retired V2.5
names leave the catalog. MiniMax Coding selects M3.1 Flash with native
five-level effort and always-on thinking; M4 is the other M Plan model. Provider metadata owns exact
capacities, the documented M Plan endpoint, and off rejection. These
updates have offline verification only; see the
[MiMo/MiniMax contract and sources](../public_docs/configuration/providers.md#mimo-and-minimax-coding-refresh-2026-10-28).

Provider-specific logic belongs at the provider boundary: request shape,
reasoning parameters, token caps, image support, forced tool choice support,
retry behavior, and stream watchdogs. Prompt prose should not fork by provider
family.

Main Runtime requests keep transport conversation identity independent from an
opaque `promptCacheKey` used only for explicitly supported cache-routing
fields. Coding derives the latter from the stable root/child context identity,
so retries, fallback, resume, and compaction reuse it without exposing Session
or Agent names or changing ACP conversation mapping. Kimi Code lowers it to
Anthropic-compatible `metadata.user_id`; public Kimi and official OpenAI lower
it to `prompt_cache_key`. Unverified compatible endpoints remain unchanged.
A host may pass `cacheAffinityKey` on `session.create` in place of the
Session identity, so one-off Sessions of one group chat or job share a cache
entry. The tool list of a managed Run does not change within a Session, and a
compaction summary request reuses the tools, system prompt and cache key of
the Session's last root model request with the cache breakpoint kept on the
cached messages.

Separately, every provider HTTP request carries `X-Session-Id` with the raw root
logical session id, so gateways can reconcile a conversation across child
agents, workflows and compaction (ADR-077). The id travels in run-scoped
configuration rather than in provider options. A header that is already
configured wins. New session ids are UUIDv7.

## 5. Coding Runtime

`packages/coding` owns KodaX-specific agent behavior:

- `runKodaX` and `KodaXClient`,
- default coding agent declaration,
- coding substrate and run loop,
- 50+ built-in tools from `tools/tool-definitions.ts`,
- Worker prompts and capability sections,
- permission and auto-mode integration,
- built-in full/light repo-intelligence context and semantic worker wiring,
- extension Stop and goal lifecycle integration,
- shared adaptive AMA pattern catalog and bounded `PatternTrace` projection,
- session snapshots and runtime state,
- construction and self-modification tools,
- workflow backend integration.

The coding runtime is the only layer that knows about KodaX's coding-product
tool bundle and user-facing task semantics.

The model-facing tool contract is smaller than the raw SDK registry. Models see
`edit(path, edits[])` and `changed_diff(paths[])` and a stable-id todo patch
interface. The legacy `multi_edit` and `changed_diff_bundle` names disappear only
when both builtin entries are present; their handlers and legacy parameters stay
executable for SDK callers and existing histories. A multi-item edit is applied
sequentially in memory: a match failure writes nothing, and success is one
trusted commit. Discovery, descriptions and tool tables share the executable
inventory and the host ceiling, and never grant execution permission. Lazy LSP
startup does not mean the capability is absent. `todo_get` returns existing
owner provenance without assigning owners. Tool schemas own parameter
semantics; Worker instructions keep planning, scope, collaboration, resume and
verification. Capability-aware guidance follows the executable tool set and
does not replace execution permissions. Work modes and the shared compact
contract are decided in
[ADR-072](ADR.md#adr-072-work-modes-and-the-model-facing-tool-contract).

Applications customize a managed Run's prompt through `context.prompt`; Product
clients set it as `prompt` in the trusted execution profile. `kodaxGuidance: 'omit'`
drops the Worker sections tagged as guidance and keeps contract text, tool
teaching and `AGENTS.md`. Context entries are application rules and references.
They travel as keyed Managed Run Context sections, not system prompt text, so the
system prompt stays cacheable and a removed key is retired by name. Rules also
reach every write descendant, including Workflow children. Only the internal
leaf executor rejects a spec. See the 2026-11-19 ADR entry on application prompt specs.

Generated constructed handlers are a narrower coding-layer isolation case.
Each active handler runs in a persistent Worker, while `ctx.tools.*` calls
return to the host through reverse RPC and still traverse capability,
plan-mode, recursion-depth, permission, tool-registry, truncation, and OS
sandbox checks. Handler Workers are fault boundaries, not security sandboxes.

## 6. Tool And Control Plane

Tools are data-defined and handler-backed. Each tool declares name, description,
JSON schema, side-effect class, handler, and optional classifier projection.
Major tool families include:

- file operations: `read`, `write`, `edit`, `multi_edit`, `insert_after_anchor`,
  `undo`;
- execution and search: `bash`, `glob`, `grep`, web search/fetch, code search,
  semantic lookup, LSP navigation;
- repo intelligence: overview, changed scope, diff bundles, module/symbol/
  process context, impact estimates, cyclic dependency checks;
- coordination: `spawn_agent`, `send_message`, `followup_task`, `wait_agent`,
  `interrupt_agent`, `list_agents`, `agent_output`;
- product state: goals, todos, sessions, manual lookup;
- extension capabilities: MCP calls, MCP resources, MCP prompts;
- construction: tool generation, agent generation, self-modify staging.

Permission modes and auto-mode guardrails must operate on tool side effects and
runtime context, not on prompt-only convention.

Configured shell execution is owned by the Runtime host and coding tool layer,
not by the daemon process environment. A normalized, JSON-only contract flows
from Session/Run settings into root and descendant tool contexts. The resolver
sanitizes bootstrap variables, loads the selected shell/profile in the real
execution cwd, captures and validates a framed environment, sanitizes again,
then uses the same explicit interpreter for the command. Cache identity binds
the contract, canonical cwd, Session scratch identity, the fixed internal
KodaX/Electron execution-control deny set, and refresh generation. Legacy
callers bypass this resolver.

ASRT containment is the first authority for Edits and Auto shell execution.
Sandbox completion returns directly; a failure proven before target spawn
reaches a new exact host-boundary decision, while a failure after spawn never
re-executes. The public `/sandbox` entry exposes capability/doctor/setup plus an
explicit host-owned executor that returns `unavailable` instead of applying
the local fallback. `/sandbox` and optional `tool.sandbox` events are diagnostic
surfaces; ordinary REPL history remains unchanged. KodaX's workspace-shell
policy allows broad reads, including Agent Home, credential locations, and
global Git configuration; writes stay within the workspace and platform Temp
roots, with a private per-command Temp child on Windows. The
generic SDK executor continues to apply its caller-owned policy.

The permission boundary treats `gitRoot` as an allowed repository boundary and
`executionCwd` as the base for relative operands. It never promotes quoted
script or regular-expression source into a filesystem path. Permission events
carry a bounded, credential-redacted JSON summary plus the effective execution
directory. `exit_plan_mode` is part of a tool scope only when a trusted host
has supplied its plan-approval callback. In the managed request view it stays
listed outside Plan mode and is refused when called there.

## 7. Child Tasks

Child work is explicit and tool-driven. The main Worker can dispatch a child,
send it follow-up messages, stop it, and inspect output. With a Host, a child
runs in the background and the spawning Run ends when the model ends its
response; the child's report reaches the running turn at its next step, or
starts a new turn through the Session's wake inbox. Without a Host,
`spawn_agent` waits in the tool call.

Coordination separates the model control plane from runtime telemetry:

- `wait_agent` suspends on the caller-scoped mailbox, root user input,
  interruption, or timeout and returns only a wake acknowledgement;
- authenticated Agent messages and completion envelopes are injected at the
  next safe model boundary as synthetic context;
- Actor progress remains on the event stream for UI, tracing, and SDK
  replay/long-poll consumers and never wakes the model;
- `agent_output` is a targeted structured/artifact read for a known Actor/Turn,
  not a completion polling loop.

Children are a coordination primitive, not a replacement for the main Worker.
The main Worker owns final synthesis and user communication.

Every persisted Actor Session has one exclusive Runtime owner. Current owners
publish a Runtime-scoped loopback identity challenge in addition to the PID, so
PID reuse cannot make an unrelated process look authoritative. A refused or
completed mismatched challenge proves stale; ambiguous failures and legacy
snapshots without identity evidence stay fail-closed.

FEATURE_274 gives the Worker a shared six-pattern decision catalog without
adding another scheduler. Existing Actor operations accept optional,
coding-owned `quality_strategy` metadata. The agent layer stores opaque turn
metadata and lifecycle facts; the coding layer validates pattern semantics,
derives the bounded `PatternTrace`, and projects it into the existing Sidecar
packet. Coverage, replication, and opposition remain distinct, and neither a
trace nor an Agent count proves correctness. The content-aware Sidecar gate
still decides whether verification runs, and Sidecar remains the single
terminal-answer quality adjudicator.

User follow-ups are routed with the session-root Actor queue id. Queue display
and prompt consumption use the same scope, preventing one
session or child actor from draining another session's pending input.
SDK/daemon hosts with `interruptInput:1` may also route ordered user input into
the current active root Run. Tool boundaries and terminal candidates drain the
accepted FIFO batch as separate user messages; a terminal candidate first
closes admission synchronously, then either continues the same Run with the
accepted batch (reserving one model turn at the iteration ceiling) or completes
with the window closed. Failure, cancellation, and
terminal cleanup close it before asynchronous teardown. Ordinary coding rotates
live-turn ownership when it consumes a queued prompt and persists the current
assistant response before a COMPLETE continuation. This is distinct from
`after_turn`, which creates a continuation Run.

## 8. Sessions

KodaX sessions are local JSONL records with branchable lineage. Session
requirements span both product and SDK:

- CLI and REPL resume/list/fork/rewind flows;
- SDK session APIs via `@kodax-ai/kodax/session`;
- session snapshots and runtime state persistence;
- durable terminal tool-card replay from sanitized `uiHistory`, with canonical
  `messages` / `lineage` remaining the source of truth;
- failed-turn `presentationOnly` text is the narrow display-authoritative
  exception: persist it exactly once and restore Assistant summary, Sidecar
  verifier, then terminal error without adding model-context messages;
- searchable bare-resume selection that defers the full CLI load until a
  selection, returns Esc directly to the invoking terminal, and hands stdin to
  the resumed REPL only after selection;
- interactive Windows startup uses a marker-only sandbox-generation fast path;
  an actually stale generation reuses setup in a child process while the parent
  terminal renders elapsed progress, without changing shell admission or adding
  a command-path lock;
- one shared continue-most-recent rule that scans a broad newest-first page,
  skips zero-message placeholders, preserves explicit IDs, and is used by Ink,
  classic, one-shot CLI, and coding-runtime auto-resume;
- interactive resume restores persisted workspace/runtime identity before
  shell execution, workflow project-key derivation, or the next model turn;
- original per-event history timestamps retained through replay rather than a
  render-time timestamp applied to every message;
- tags, filters, archive state, and project-aware storage evolution;
- compatibility with old session records where practical.

Session management is a product feature, not merely a debug log.

Major context compaction is an always-on, request-bound Session transaction.
One normalized policy takes the minimum of a 15-90% trigger (75% default), an
optional positive absolute token threshold, and physical provider capacity.
The protected recent tail is the smaller of 20% of that effective trigger and
clamp(2.5% of the model context window, 12,000..25,000) tokens. Everything older
is one complete eligible prefix: it is summarized once, or map/reduced only
when one summary request cannot physically fit. A synthetic user checkpoint
combines the semantic summary with an exact genuine-user-query ledger.

Compaction never partially replaces canonical history. A successful result
must reduce tokens, fit the complete provider request, and commit before
success callbacks/events fire. Canonical events are keyed by root/child
`contextId` and revision. Runtime observation carries bounded transcript
slices; revision-bound pages and lossless chunks recover data that cannot fit
inside one daemon frame.

Exact transcript persistence has a stricter boundary than semantic context
replacement. The compaction transaction supplies the root host with the exact
pre-compaction messages, including messages created in the active Run. The host
commits those entries to main JSONL or the island sidecar before it may reclaim
old payload from memory. Sidecar flush precedes slim-main publication; stable
entry IDs deduplicate the safe main/sidecar overlap after an interrupted write.
The commit callback is awaitable, so no next provider request or canonical
finished event can overtake durability. Runtime owns this boundary after a
client crosses into embedded or daemon execution. Child compaction cannot
mutate root Session lineage. Runtime-backed REPL projections are not additional
Session writers. A compact that occurs before the first routine snapshot creates
the Session from explicit Run metadata, while a failed durability callback
restores the tentative context revision and retains the exact payload.

Persisted transcript recovery is a read plane, not long-term semantic memory.
Runs backed by full-lineage storage receive the bounded
`session_history_search` and `session_history_read` pair. Root Runs bind their
root Session; persistent child Runs bind separately minted hidden worker
Sessions and cannot read root lineage. Search uses deterministic Unicode
lexical/metadata ranking and returns revision-bound entry citations; read
returns exact fixed-size chunks. Runtime and daemon hosts use the same evidence
identity through transcript search plus existing page/chunk transport. No
vector store, background extractor, or automatic old-instruction reinjection
is added. The evidence plane excludes system/control content, hidden-only
bodies, synthetic current/legacy compaction checkpoints, and raw payload
placeholders from search and direct read. History discarded by a legacy build
before exact sidecar persistence is not reconstructable.

### Side chat (FEATURE_307, ADR-081)

`/side` (alias `/btw`) opens a separate side Session bound to a parent Session
and branch. It starts from one snapshot of the committed parent history and
keeps its own turns out of the parent. The side Run reads (`read`, `glob`,
`grep`) and can send one attributed letter to the parent with
`send_to_parent`. A busy parent takes the letter at its next model boundary; an
idle parent keeps it for its next Run unless the letter asks to wake it. The
REPL shows the side chat in a panel, a one-line footer marker while the panel
is closed, and `/side end` to discard it. The classic renderer registers the
command and says the side chat needs the fullscreen UI.

### Session wake (FEATURE_323, ADR-096)

A Session can start a turn without the user only through its wake inbox.
Background shells that end, child Agents and Workflows that report, monitor
output, schedules and messages from other Sessions each add a wake. An idle
Session starts a turn; a running turn takes the wakes at its next step; a
user turn takes them with it. Twenty automatic turns in a row hold the rest
until the user speaks. Stop ends the turn only: background work keeps
running, and its wakes wait for the next user input. The model sees
background commands with `background_shells`, schedules with `schedule` and
`schedules`, and other Sessions with `list_sessions` and
`send_session_message`. Clients see `wake` and `backgroundShells` in the
Session view and stop background work with `session.background.stop`; the
REPL has `/bg` and `/tasks`.

### TUI v2 Interface (FEATURE_324)

The Ink REPL connects to the Host over protocol v2 through `InkClientPlane`
(`src/repl-host/`), keeping `packages/repl` decoupled from wire schemas.

- **Transcript & rendering**: Span-based row model with truecolor/256/16/NO_COLOR
  theme tokens, OSC 11 background adaptation, streaming Markdown (with OSC 8
  clickable links and cwd-relative paths), grouped `Explored` / `Edited` / `Ran`
  tool digests, timed `Thought` summaries, and fullscreen diff viewer (`DiffViewerOverlay`).
- **Chrome, focus & interaction**: Centered `WelcomeScreen` (with `/changelog`
  overlay), fullscreen `TopBar` + bordered composer + context-sensitive `HintLine`,
  unified `InteractionCard` (questions, permissions, plan approval, budget),
  and keyboard focus cycling (`composer → transcript → panel`) via `Tab`.
- **Task Panel, Subagents & Multi-session**: On fullscreen terminals >=120 cols,
  a fixed 36-col right `TaskPanel` merges retained todos, `actor.tree` subagents,
  and `backgroundShells` (with `ShellOutputOverlay` for local `outputFile` logs and
  `ActorConversationOverlay` over `view.subscribe` `{ kind: 'actor' }`). Narrow
  (<120 cols) and inline (`KODAX_FULLSCREEN=0`) terminals collapse to a 1-line
  summary + `/tasks` overlay. `Ctrl+\` / `Ctrl+G` opens `SessionListPane` (backed by
  `observeHost` and `lastRun.summary`) in the left main pane while keeping the right
  panel fixed; `/side` uses the same left-pane slot.
- **Host assistance & terminal signals**: Parallel first-turn auto-title +
  `/rename` (`session.rename`, `titleSource` CAS), prompt-cache-reusing next-step
  ghost suggestions (`suggestion`, `nextStepSuggestion`), and terminal title /
  OSC 7501 status / out-of-focus OSC 9 notifications (`KODAX_DISABLE_TERMINAL_TITLE=1`).

### REPL Interaction and Visual Rules (FEATURE_333)

One set of key, mouse and visual rules covers every REPL surface, in
fullscreen and inline alike.

- **Keys**: the shortcut registry is the only key entry. A binding has a scope
  (global, composer, transcript, panel, list overlay, card, text input); the
  focus and the top surface pick one binding per key, and surfaces declare
  their own keys as key layers. The Esc and Ctrl+C ladders are pure functions
  of the surface stack, selection, search, focus and input state. The `?` page
  and the hint line read the bindings active now, so a named key always works.
- **Lists and text**: one list-scroll reducer drives the diff viewer,
  changelog, subagent view, shell output, Session List and task overlay. Every
  typed field reuses the composer's text buffer.
- **Mouse**: surfaces register pointer regions at layout; an event lands on
  the top region under it, which maps the cell to a target. A click runs the
  same registry action as the key, and the wheel scrolls the region under the
  pointer.
- **Rendering**: terminal title and notification sequences go through a
  pass-through write that leaves the last frame valid, so an animated title
  does not repaint the screen. The parked input cursor carries its own resting
  spot, so the next inline frame starts from the right row even after a stray
  write reseeded the previous frame; a card that replaces the composer leaves
  no old rows behind.
- **Visuals**: theme colour roles (focus, four greys, link, status, band,
  diff), one symbol table, one overlay frame with a scrollbar, and spacing
  constants in one place. Motion is a block cursor on a growing answer and a
  one-beat band driven by the shared spinner clock; the `reduceMotion` user
  setting slows that clock and turns the band off.

## 9. Skills, MCP, And A2A

Skills are Markdown-based capabilities discovered from configured paths and
expanded for the LLM through `packages/agent/src/capabilities/skills`.
Every enabled Skill remains available through an explicit user `/<name>` or
`/skill:<name>` token at the head or in the middle of a query. The suffix after
the token is passed as Skill arguments and the host expands the Skill before
the model handles the request. `disable-model-invocation` controls only
model-visible discovery and the model `skill` tool path; it never blocks an
explicit user or SDK registry invocation. The legacy `user-invocable` field is
parsed for compatibility but is not an execution permission.
Structured `skillInvocation` is the provenance boundary for delegation. An
active explicit user Skill is inherited by Workflow and child execution even
when the generated child objective does not repeat the slash token. Text that
the model writes into a child objective is not provenance: a new reference
there remains a model invocation and must pass the model-tool gate.
Queued explicit Skill text is host-owned: runtime mid-turn and idle-resume
drains cannot expose it to the model before trusted expansion. The expanded
active Skill is then present exactly once in either the direct or AMA system
context. Daemon transports rehydrate tool and hook policy from their
local trusted registry and wait for PostToolUse completion rather than trusting
serialized client policy.
The F263 learning owner reuses the governed episode-review inbox and Learning
Center. It records an immutable decision, writes a project-scoped Skill
revision plus canonical capability record, and only then permits
fingerprint/lifecycle-gated discovery. One concurrent root binding and three
exact-revision uses bound testing; independent verified success is required
for project trust. Files alone are never activation authority. Formal sources,
global promotion, and Extension authoring remain explicit.

MCP integration lives under `packages/agent/src/capabilities/mcp` and includes
catalog/search, transport, runtime connection, OAuth helpers, protected-resource
discovery, prompts, resources, tools, and reverse capabilities.

Media/input artifact helpers live under `packages/agent/src/media`. The
published `/media` SDK subpath and `@kodax-ai/coding/media` compatibility
barrel both point at this agent-layer implementation.

Published SDK subpaths expose focused subsets:

- `@kodax-ai/kodax/media`
- `@kodax-ai/kodax/skills`
- `@kodax-ai/kodax/mcp`
- `@kodax-ai/kodax/sandbox`

A2A remains a root integration edge rather than an agent-layer wire concern.
`src/a2a` composes A2A 1.0 Card discovery, JSON-RPC/SSE execution, inbound
Runtime publication, configuration reconciliation, and the protocol-neutral
external-Agent plane. Version 2 configuration adds per-Agent desired-state
activation, outbound OAuth 2.0 Client Credentials, and inbound RFC 9068 JWT
Resource Server validation while retaining fixed Bearer compatibility. Its
per-Agent network block carries independent `allowPrivateAddresses` and
`allowInsecureHttp` booleans; both default false and participate in the
registration fingerprint so grants and revocations force reconciliation.

Trust is split by authority: Card, Agent RPC, and Authorization Server origins
are independently constrained; a stable authentication realm scopes durable
task ownership; registration revisions and management ownership fence hot
reloads; immutable internal route snapshots preserve admitted work after
registration changes. Inbound authentication precedes task/body disclosure,
and synchronous global capacity reservation plus bounded SSE resources prevent
one client from exhausting the server without serializing slow preparation for
other principals. Retained pre-realm tasks stay hidden unless a stopped
operator supplies an exact owner migration. KodaX consumes externally issued
tokens and never owns production signing or issuance. Owner-plane shutdown
uses one 30-second default deadline across admitted work and executor disposal;
obsolete cleanup runs after the serialized registration mutation lane. Daemon
auto-start retains ownership of startup children until readiness and terminates
abandoned children on timeout or cancellation.

A2A never decides whether the Host starts (ADR-093). Host-owned serving runs
under `src/a2a/serving-supervisor.ts`: startup waits at most 3 seconds for the
first attempt, a failure becomes the `a2a` integration diagnostic
(`activation-failed`) with the cause and the fix, and serving retries on a
backoff and at once when `a2a.json` changes. Initial outbound reconciliation
still completes before readiness; a failure of the whole reconcile is reported and
the Host starts without it.

## 10. Note Memory

Memory is a set of notes (ADR-076, FEATURE_308). Each note is one markdown
file with frontmatter. Each store has a `MEMORY.md` index with one line per
note. There is a project store per repository and a user store per agent home.
`packages/agent/src/memory-store` owns the store, the index, the host checks
and the reflection pass, and knows nothing about coding. `packages/coding`
owns the prompt section, the `memory` tool, the reflection request, the
follow-up after a run and the failure reminder. `packages/repl` owns `/memory`.

The read path has no ranking. Each managed request carries the note rules and
both indexes in the run context, outside the system prompt and the
compactable transcript. The model opens a note with the read tool when its
index line fits the task. A successful read of a note file counts as a use.
After a failed tool batch, the next request carries a short reminder to check
the index for a fitting note.

The write path has two entries:

- **The `memory` tool**, for the root agent only. A change the user asked for
  carries an exact quote of the current user message and makes the note
  `active`. A note the model infers carries a `why` and starts as a
  `candidate`, which the index leaves out.
- **Reflection after the run.** When a root run ends, a background job sends
  the finished session to the same provider and model with one
  `memory_reflect` tool. The host validates every operation against the
  session's user messages and local tool output, then applies it. A candidate
  becomes active when a later session confirms its way worked, or when the
  user approves it. A learned procedure is a note too; KodaX does not create
  Skills on its own (ADR-085).

Notes directories are governed paths: file and shell tools may read them but
not write them. The shell sandbox enforces that at the OS level: `notes/` and
each `projects/<key>/notes/` are deny-write roots beside `memory-scopes/` and
the legacy `projects/<key>/memory/` (Issue 484). A housekeeping pass after each
reflection archives stale
inferred notes, merges duplicates and prunes old revisions without a model
call.

The first eligible root Run converts legacy memories within its own scope and records a marker. The old files remain on disk. Both the CLI and Space use the note store. Space's Memory popout, `/memory` and IPC call the v2 Host using `memory.list`, `memory.get`, `memory.approve` and `memory.forget`. The coding SDK can disable reflection with `noteReflection: 'off'` while preserving read counts. Runs with `context.hostMemory: 'off'` or a tool policy that hides `memory` do not access the owner's notes.

## 11. Workflow Runtime

Workflow has two layers:

- `packages/agent/src/workflow`: domain-neutral runtime, events, types, caps,
  concurrency, abort, backend injection, and the generic workflow capsule
  contract.
- `packages/coding/src/workflows`: coding backend, built-in workflows,
  durable run graph, workflow capsule persistence/preflight, saved-workflow
  discovery, and REPL command integration.

FEATURE_217 is the v0.7.49 Dynamic Workflow feature. It provides the runtime
substrate, coding backend, durable run graph, on-the-fly JavaScript harness
generation, background management, pause/resume/stop/save, opt-in worktree
routing, hard budget checks, workflow capsules for reusable generated runs, and
reusable workflow pattern templates. The domain-neutral SDK surface lives in
`@kodax-ai/agent/workflow`; coding and REPL layers consume it rather than owning
the core runtime.

Generated workflow scripts keep the orchestration plan in JavaScript, matching
Claude-style dynamic workflows. They must not receive raw host authority:
filesystem, shell, process, environment, module import, and network effects stay
behind child agents and KodaX permission gates. Generated scripts run through a
capability runner that exposes only structured `wf.*` calls to the host. Pattern
templates are examples and scaffolds, not a replacement for dynamic harness
generation.

Saved generated workflows are persisted as lightweight workflow capsules:
source, manifest, intent, input examples, environment/tool/skill/MCP
requirements, and provenance. The capsule protocol belongs in `agent`; checks
that depend on the local repository, skills, MCPs, or `.kodax` paths belong in
`coding`; command help and approval text belong in `repl`.

FEATURE_229 (`v0.7.50`, released)
is the process layer on top of FEATURE_217. It standardizes workflow progress as
agent-layer snapshots and events so SDK embedders, coding commands, REPL
inline/fullscreen surfaces, and future system event bridges can subscribe to the
same source of truth. This follows the same boundary rule as the runtime itself:
`agent` owns process state and terminal status semantics; `coding` maps domain
workflow runs, host policy, lifecycle controls, source/provenance fields, final
result summaries, artifacts, and retention into that state; `repl` renders it.
Space-style hosts must consume the F229 snapshot/controller contract rather than
parsing terminal text, slash-command output, or Ink view models. The host
contract also preserves parent guardrails, existing SDK event callbacks,
workflow logs, capsule preflight, and provider/model policy when a workflow
spawns child agents; entering workflow mode must not weaken safety or
observability.

FEATURE_230 and FEATURE_234 (`v0.7.51`, released) close the host-read
persistence loop around sessions and workflow runs. Resumed TUI sessions replay
bounded terminal tool cards from sanitized `uiHistory` while headless hosts can
still reconstruct tool facts from canonical messages. Workflow process snapshots
also carry optional `hostMetadata`, a small string-only map persisted in
`run.json` and echoed after restart so hosts can attribute runs without a side
table.

CAP-099 extends the host transcript contract with clone provenance. Public
transcript entries include stable `logicalId` and optional `sourceEntryId` so
Space-style hosts can fold cloned or forked history precisely, without parsing
message text or relying on timestamp heuristics. The transcript API still
returns raw append-order scrollback.

FEATURE_246 (`v0.7.58`, released) is the largest workflow change since F229: the
Worker authors and runs workflows inline through a model-callable `run_workflow`
tool (scout-then-author), running generated scripts through the same sandbox +
static-validation + postcondition pipeline. It adds structured child output
(`outputSchema`), the no-barrier `wf.pipeline`, same-session resume
(`resumeFromRunId`), and nested workflows; the neutral run-lifecycle manager is
lifted to `@kodax-ai/agent` (ADR-046) and the inline run is async (ADR-049;
ADR-096 replaced its idle-yield wait). See ADR-044/046/047/048/049.

## 12. REPL And CLI

`packages/repl` owns terminal UX:

- Ink interactive mode,
- slash commands,
- config and custom provider CRUD,
- permissions UI,
- session list/resume/fork/rewind/archive surfaces,
- transcript rendering,
- status and progress surfaces,
- MCP and workflow command surfaces.

`src/kodax_cli.ts` is the product entry for command-line execution and binary
bootstrap. The CLI should stay thin and delegate product behavior to package
APIs.

The Commander tree built by `createKodaXProgram` (`src/cli/program.ts`) is the
CLI's single command table: help, completion and subcommand detection read it,
and `src/cli/docs-drift.test.ts` checks documented `kodax …` examples against
it. Each command group lives in `src/cli/` (`host.ts`, `sessions.ts`,
`run.ts`, `help.ts`, `completion.ts`, …); `src/kodax_cli.ts` only assembles
them. `kodax host` manages the Host over protocol v2 with probe connections,
and the CLI, REPL `/status` and `kodax doctor` report one health model:
`ready`, `starting`, `draining`, `stopped`, `stale`, `unreachable`, `mismatch`.
Commands print text by default and JSON with `--json`; usage errors exit 2
(ADR-082). REPL commands carry a `category` that groups `/help`.

## 13. Design Constraints

- Do not reintroduce retired V1 chain abstractions into current docs or prompts.
- Do not add a new workspace package unless there is a real independence need.
- Do not expose source-only subpaths as published root-package subpaths unless
  `package.json`, bundle build, and dts generation all support them.
- Do not make SDK consumers depend on REPL-only APIs for headless use cases.
- Do not make provider-specific behavior leak into generic prompt prose.
- Do not add a generic execution manager when a whole-Runtime ownership form or
  an existing typed tool/workflow service is the real contract.
- Do not describe Worker `resourceLimits` as hostile-code containment.

## 14. Related Documents

- Product requirements: [PRD.md](PRD.md)
- Detailed design: [DD.md](DD.md)
- Architecture decisions: [ADR.md](ADR.md)
- Active roadmap: [FEATURE_LIST.md](FEATURE_LIST.md)
- Feature index: [features/README.md](features/README.md)
