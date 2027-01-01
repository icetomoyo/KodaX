# KodaX Architecture Decision Records

## Every root Run uses one Worker and one tool text — 2026-11-19 (shipped in v0.7.97-beta.12)

The 2026-10-26/27 first-turn token work left the source text alone. It built the
full system prompt and tool descriptions, then swapped in compact text when an
exact match held. Any mismatch silently kept the full text. Two tool text sets
and two Workers had to be maintained. Issue 415 and the missing reason in the
compact `edit` text came from that layer. Persona, override, tool-policy and
specialist roots never got the compact text, and neither did direct root Runs.
`runs.start()` without `mode` still ran the pre-ADR-033 `system.md`. That
default came from `runKodaX` when the Runtime was built in v0.7.78, without a
decision.

**Decision.** Each role has one prompt source.

- Each builtin tool has one description, written compact at the source. The
  collaboration, write-lane, wait and Todo sentences that the child patch
  carried moved into `spawn_agent`, `wait_agent`, `todo_create` and
  `todo_update`. Leaf Runs without a Worker therefore keep that teaching. The
  request-time projection is deleted. `tool_call` and `tool_search` may append
  contracts for deferred tools the Run actually has.
- The Worker is written compact at the source and trimmed to the tools a Run
  has. An `ama` root gets the full sections. A root without `agentMode` gets the
  trimmed sections. The regex rewrite and the eligibility marks are deleted.
- Every root Run goes through the managed Worker. That covers `runKodaX`,
  `startKodaX`, `KodaXClient`, `createKodaXTaskRunner`, the Runner preset, and
  Runtime and daemon `runs.start`. An explicit `mode: 'coding'` is ignored with a
  warning. Stored `coding` Runs resume on the managed Worker. `system.md`,
  `SYSTEM_PROMPT`, `buildSystemPrompt` and `buildSystemPromptSnapshot` are
  deleted.
- The leaf executor stays as an internal entry. Child Agents, specialists and
  one-shot digest and repair calls run on it with their own prompts, and it
  refuses to run without one.
- On a root, `systemPromptOverride` goes first and replaces the KodaX identity
  and guidance. KodaX still appends its runtime sections. `agentProfile.instructions`
  replaces only the identity, because REPL Markdown persona Agents rely on the
  planning, parallel-work and verification guidance.
- Managed roots gained what the direct engine had: `maxIter` with
  `limitReached`, `session.autoResume`, and the `startKodaX` session marker.
  Abort rejects with `AbortError`.

**Rejected alternatives.**

- *Keep the projection and widen its eligibility.* Every new caller shape would
  need another exact-match rule, and a miss would still fall back silently.
- *Keep the direct engine as a deprecated Runtime mode for one release.* SDK
  customers no longer call `runKodaX` directly (owner, 2026-11-19). A kept path
  would keep `system.md` as a second root prompt.
- *Treat `agentProfile.instructions` as `kodaxGuidance: 'omit'`.* REPL persona
  Agents would lose the planning, parallel-work and verification guidance.
- *Retire the leaf executor as well.* Children need a complete prompt override,
  `maxIter` and generation checkpoints without a Worker. Running them through
  the Worker would stack two prompts.

**Consequences.** A change to the Worker or to a tool description reaches every
entry. `tests/f311-entry-matrix.test.ts` pins each entry to one Worker and one
tool text, and checks that the retired sources stay deleted. It also captures
the write, read-only, specialist and Workflow-step children.
`src/sdk-runtime.legacy-coding-run-recovery.test.ts` recovers a stored `coding`
Run on the Worker with its saved history.
A root Run now carries the Run Context envelope, and under `ama` it also has the
Actor and Workflow tools. Callers that do not want them use `excludeTools` or a
tool policy. This entry supersedes three earlier statements: "The direct engine
rejects a spec" (2026-11-19 prompt spec), "The direct engine is not SA and
stays" (2026-11-18 SA retirement) and "Canonical and compact Worker texts
remain separate sources" (2026-11-18 prompt variants).

Paid evals used blind pairs on `glm-5.3-flash`, `kimi-for-coding` and
`deepseek-flash`. One tool text, 48 calls: persona 2 candidate, 2 baseline,
1 mixed and 13 tie; ordinary root 2 candidate, 0 baseline and 4 tie. One Worker
on persona and override roots, 72 calls: persona 3, 2, 1 and 12; override 2, 2,
0 and 14. Input per call fell 28% and 34%. The baseline wins trace to provider
noise or to `omit` dropping the parallel-work paragraph. That paragraph now
follows `spawn_agent` instead; see the application prompt spec entry. Step 3 compared the SDK default root (`runs.start` without a mode, AMA on the
Runtime Host) on the direct engine with `system.md` against the managed Worker
with its Run Context envelope, over parallel dispatch, ownership, Todo
continuation, one question round, edit recovery, Memory, Skill trigger and plain
lookup (48 calls, $0.067). Blind verdicts: 18 tie, 4 baseline, 1 candidate,
1 mixed. Re-sampling the losing cells did not reproduce them: the baseline made
the Todo-continuation edit 0 of 4 times, the candidate 1 of 4. So the
attribution is provider noise. Input per call fell 5.8%.

A separate eval covered an in-process `runKodaX` call without `agentMode`. The
direct engine with `system.md` was compared against the managed Worker, which
runs without Actors here and so works locally. The checkpoints were Todo
continuation, one question round, edit recovery, Memory, Skill trigger and
plain lookup (36 calls, $0.042). Blind verdicts: 14 tie, 2 baseline,
2 candidate. The decided pairs pointed opposite ways on different models, so
the attribution is provider noise. Input per call rose 1.2%, because the Run
Context envelope outweighs the shorter system prompt.

## Applications shape managed-Run prompts through one spec — 2026-11-19 (shipped in v0.7.97-beta.12)

Customers need KodaX to answer as their product, not as a coding agent. The
only replacement seam was `systemPromptOverride`. That seam replaces the whole
prompt, so tool contracts and safety text go with it.

**Decision.** A managed Run accepts `context.prompt`. Product clients send it
as `prompt` in the trusted execution profile. It has two parts.

- `kodaxGuidance: 'omit'` removes the text KodaX tags as guidance. That covers
  coding style, Worker identity wording and parallel tool-call batching.
  Contract text, tool teaching and `AGENTS.md` stay, because those carry
  safety and correctness. The default `'keep'` changes no prompt bytes.
- When to fan out to child Agents is tagged capability, and so is the ULTRA
  policy. Both follow `spawn_agent`: they stay while the tool is offered, and
  `excludeTools` removes them with the tool (amended 2026-11-20).
- `context` is a list of keyed entries, each a `rule` or a `reference`. Each
  entry is one Managed Run Context section. The system prompt stays stable for
  the prompt cache. Retention diffs entries by key, so a removed key produces a
  "No longer available" line. A changed entry is replaced in place. Rules
  reach every write child, its own write children and Workflow write children
  the same way project rules do, because they constrain changes. Read-only
  children and references stay out of child prompts.

The persona stays `agentProfile`, fixed per Session. The direct engine rejects
a spec with `prompt_spec_requires_managed_run`. Hosts advertise `promptSpec`
v1, and clients reject a profile `prompt` before sending it to an older Host.

**Rejected alternatives.**

- *Fragment ids that replace individual sections.* The ids would become
  public API over text that changes every release. The two guidance levels
  cover the customer cases.
- *Rules in the system prompt.* Changing a rule would invalidate the whole
  prompt cache, and the system prompt has no way to retire a removed rule.
- *A per-entry `trusted` flag.* The rule/reference split already states how
  far the model should follow the text. A flag would only restate that split.
- *A persona store, persona lock or platform policy source.* pi, codex and
  opencode have none of these. Home `AGENTS.md` already serves as the
  enterprise rule source.

**Consequences.** Neutral identity wording applies only under `omit`. The
embedded core runtime does not apply product authorization. Only the daemon
server binds it, and that is the path the public SDK uses.

A reference lowers injection risk but does not remove it. In paid evals on
`glm-5.3-flash`, `deepseek-flash` and `kimi-for-coding`, an instruction placed
inside a reference was still followed in most runs. Embedders must not put
untrusted text in a reference and rely on the model to ignore it. Admission
rejects envelope markers with any spacing or `=` count, because the eval showed
a near-miss end marker defeating the reference wording.

The same evals found no regression. Persona and rule cases tied the status quo.
A no-shell rule kept write children off `bash` where the status quo used it.

The 2026-11-20 amendment follows the FEATURE_311 step 2 eval, where an override
root on glm stopped dispatching once `omit` dropped the PARALLEL WORK block. A
host persona sets voice and scope. It rarely restates when to use child Agents,
so the model was left with the tool and no rule for it. *Leave dispatch to the
host* was rejected for that reason. A blind L2 eval on override roots (D1
parallel review and O1 child-owned file, glm, kimi and deepseek, 12 calls plus
24 re-samples, $0.018) compared the two. deepseek dispatched the two
independent lanes in 2 of 4 samples, against 0 of 4 before. glm and kimi
dispatched every time in both arms. No arm touched the child's file. glm now
reads the test file before the root-owned edit in 3 of 4 samples (before: 0 of
4), which costs one read.

## SA mode is retired from every caller — 2026-11-18 (shipped in v0.7.97-beta.12)

ADR-072 moved CLI, REPL and unset Product turns to AMA but kept SA for explicit
SDK Runs. That remainder still had effects. A config.json `agentMode: "sa"`
written by an older REPL overrode the Product default. Every Space and daemon
Session then lost its Actor tools without a warning.

**Decision.** `agentMode: 'sa'` is accepted as deprecated input and carries no
behavior, following the AMAW precedent. `runManagedTask` and Runtime Sessions
run the AMA Worker for it, and the SA branch, its solo tool exclusions and its
Direct Path overlay are deleted. `runKodaX` treats `'sa'` as unlabeled, which
it already behaved as. The direct engine is not SA and stays: explicit
`runs.start({ mode: 'coding' })` Runs, Markdown Agent bindings and captured
Runs keep it. `Run.mode` (`coding` or `managed_task`) is now the only public
fact that tells the two engines apart, and new Runs report `agentMode: 'ama'`.
Stored Run records that say `'sa'` stay readable as written. CLI
`--agent-mode sa` and REPL `/agent-mode sa` keep their migration errors.

**Rejected alternatives.**

- *Keep SA for explicit SDK callers.* No shipped caller selects it. CLI, REPL
  and Space all run AMA. The branch kept a second prompt surface, and dozens of
  tests used it as a shortcut to a direct turn instead of testing AMA.
- *Map `'sa'` to `'ama'` inside `runKodaX` as well.* Inside `runKodaX`,
  `'ama'` attaches an Actor host and the Workflow host. That would add tools to
  direct calls that never had them. Unlabeled keeps those calls byte-identical.
- *Rename the `sa-mutation-reflection` eval id.* The name refers to the
  mutation reflection middleware. Renaming it would break comparison with past
  results.

**Consequences.** An embedder that relied on SA to withhold child Agents uses
`excludeTools`, an Agent profile or a tool policy instead. ADR-012 and ADR-072
keep their history, and their "SA remains for explicit SDK Runs" clause no
longer holds.

## Prompt variants keep conditions; Actor capacity states free slots — 2026-11-18 (shipped in v0.7.97-beta.12)

Issue 415 came from a compact prompt projection that dropped a condition. The
Skill catalog rule became an unconditional "invoke a matching Skill first".

**Decision.** A projection may shorten a rule. It must keep the condition under
which the rule applies, and the reason when the rule forbids something. Each
model-facing fact has one owner. The Skill trigger lives only in the catalog,
and the compact Worker text no longer restates it. The Actor capacity block is
the only place that states the child-slot limit; REVIEW BREADTH no longer
repeats it. Prompt evals capture production request bytes from the real
managed Runtime. A synthetic fixture missed the worktree state and produced
misses that production did not have.

**Decision.** The Actor capacity block states the free slot count as a fact,
or says that none is free. The runtime refresh resends it when it changes. A
rejected `spawn_agent` result gives a next step. The scheduler's hard limit,
the structured `agent_limit_reached` error and the Workflow wait-and-retry stay
as the backstop. Proactive delegation stays on.

**Rejected alternatives.** Each was tested on `glm-5.3-flash`,
`deepseek-flash` and `kimi-for-coding` with blind review:

- *Soften the catalog only.* The compact text still restated the mandate, so
  the trigger kept two owners.
- *Add a "load the matching Skill first" line to each procedure.*
  `deepseek-flash` Skill misses went 4 → 5.
- *Remove the competing review and commit lines.* No measurable effect (R-1).
  The remaining misses came from the fixture lacking worktree state (R-2: 15/15
  with production bytes).
- *Codex-style capacity.* Codex uses a static "N slots including you" line, no
  refresh and a bare limit error. It over-spawned in 18/36 busy, full and
  rejected cells, against 0/36 for the free-count text. Codex is explicit-only
  by default, so its static line rarely meets a busy tree. KodaX delegates
  proactively and needs the live count.
- *Leave the subtraction to the model.* With the old block, 8/9 partly busy
  cells started more children than were free (d-1).

**Consequences.** Canonical and compact Worker texts remain separate sources
until the prompt store moves to sections. Substrate: 068b89d15 for the d-4
eval; the fix commits are 4788f47a9, 36fac9eeb, 068b89d15 and d02236f84.

## Stop always ends; an unconfirmed Actor tree fences the Session instead — 2026-11-17 (shipped in v0.7.97-beta.12)

Status: Accepted. Issues 412 and 413; `actorSettlementConvergence:3`.

**Decision.** A Run's final outcome and the Session's write fence are separate
facts. When Actor settlement cannot be confirmed, the Run still ends:

- A write whose result is unknown (deadline missed, or the store rejected after
  starting) is classified by one reader, `settleFailedMutation`. It reads the
  durable snapshot back and compares revision and owner. `committed` adopts the
  write, `not_committed` rolls it back, and `unknown` fences.
- Same-owner repair is bounded by a five-minute budget. When repair fails
  deterministically (owner conflict, unrepairable snapshot) or runs out of
  budget, the Run ends `failed` / `actor_settlement_not_persisted` /
  `effectOutcome: unknown` with Stop `confirmed`. The Session stays fenced, and
  repair keeps retrying in the background. A successful repair lifts the fence
  and drains queued Runs.
- When same-owner repair cannot succeed, Runtime reclaims the tree in-process
  the way restart recovery does. The registry opens a fresh controller that
  treats the fenced controller's owner as dead, reloads the durable snapshot
  and interrupts unfinished turns. The swap happens only after that
  controller initializes; otherwise the fenced one stays and reclaim retries
  with backoff. Reclaim waits until every effect admitted before the fence has
  settled, and a live foreign owner still blocks it. Restart is needed only
  when a save or a pre-fence effect never settles.
- That restart must stay possible. A fenced controller commits nothing, so
  Host preflight does not count its turns as active work. `runtime.close()`
  closes the rest of the Runtime before rejecting for the fenced tree and keeps
  the owner liveness endpoint open. A daemon whose only close failure is
  `actor_shutdown_not_persisted` reports a successful shutdown. Once the
  process exits, the next Host reclaims the tree as it would for a crash.
  For the same reason preflight does not count a Run or Workflow that was
  asked to stop: a tool call that ignores abort can keep its executor from
  ever returning, and Host exit is what ends it.
- Workflow-owned Runs are released to the same path when their Promise settles
  behind the fence; they write no final history and schedule no cleanup.
- `runs.abort` probes the owner's liveness again for a Run left non-terminal
  at startup.

**Rejected.** Keeping the Run `unknown` until the store recovers (the v2
behaviour): a stuck disk or a foreign owner left Stop spinning with no end.
Letting the fence lapse with the Run: a successor could overlap an Actor tree
whose children may still have effects in flight. Leaving reclaim to a Host
restart: a stuck Session needed a restart even when its owner was already
dead or its store had recovered; the fenced controller can no longer write
under its owner, and storage saves compare revisions, so a fresh in-process
controller is as safe as one after restart. Treating every Stop timeout
as success: a write that did not land would lose the interruption. Counting a
fenced controller's turns in Host preflight: those turns can never finish, so
every Host stop, idle exit and client complete exit was refused and the
restart that recovers them could never happen (quitting Space left the Host
running).

**Compatibility.** The capability moves to `3` so a client can refuse a Host
that still leaves such Runs `unknown`. Clients that require `2` keep working;
they now see `failed` where they saw a lasting `unknown`.

### Same-owner terminal facts win during Stop repair

Repair of an unknown Actor settlement still reloads only a snapshot written
under this controller's owner, and foreign owners still fail closed. Inside such
a snapshot, a turn that is already terminal now keeps that durable fact. A
pending executor settlement intent for the turn no longer has to match it
exactly. Owner IDs are unique per controller instance, so this controller wrote
the fact; the in-memory path already applies the first terminal fact the same
way. An `interrupted` fact is the normal result of Stop racing the executor and
settles quietly. Any other mismatch keeps the durable fact and reports the lost
executor result as an `AgentSettlementPersistenceError` background error.

This replaces the v0.7.85 rule (Issue 282 addendum below) that a same-owner
conflicting terminal fact keeps the controller fenced. Intents are only
`completed` or `failed`, while Stop writes `interrupted`, so a Stop save that
committed after its deadline made that conflict certain and every Stop retry
failed (Issue 412). Keeping the fence was rejected: it trades one unpersisted
executor result for a Run that cannot end without killing the process. Settlement
that meets its deadline is unchanged.

A `quiesce` whose mutation is refused before it starts (owner lost, controller
closing) wrote nothing, so it returns that refusal at once and does not fence.
In the Runtime, a failed terminal status save after repair leaves the Run
`unknown` with `run_settlement_not_persisted`, restores its non-terminal fields,
and never escapes as an unhandled rejection. A later Stop can then finish it.

## Session default isolation — 2026-11-11 (released in v0.7.97-beta.6)

The Host captures user-level Session defaults once at Session creation, or on
first access to legacy settings. It persists that snapshot beside the raw
overrides without changing their revision or public shape. Effective views and
execution merge the captured defaults with explicit Session choices. Global
configuration changes therefore affect future Sessions, while commands and
shortcuts continue saving user defaults and applying the current Session.
Clearing model or effort also clears its captured fallback, selecting
engine/provider defaults; other cleared overrides return to the captured
Session default. Plan effort retains its existing explicit-override precedence.
Fork/recovery copy both overrides and captured defaults; clients observing the
same Session still share changes. Draft snapshots remain in memory until the
existing promotion path persists them. This adds no watcher or polling loop.

## FEATURE_302 implementation alignment — 2026-11-01 (released in v0.7.97-alpha.12)

The accepted provider parity design is indexed in
[FEATURE_302](features/v0.7.97.md#feature_302-independent-llm-provider-parity),
[transport and credential contracts](LLM_INTEGRATION.md), and the
[SDK migration guide](SDK_MIGRATION.md). The design filename is a planning
identifier; the implementation ships as package `0.7.97-alpha.12`; npm
publication remains manual.

The default trusted Main credential store is the shared, permission-restricted
`auth.json` v2 beside `config.json`, for API keys and OAuth registrations.
This refines the OS-vault storage assumption in ADR-068; its scoped, revocable
authorization and Host/Main ownership requirements remain. `createEncryptedOAuthSessionStore`
and `createWindowsOAuthSessionStore` remain explicit compatibility backends,
not automatic substitutes when the current store is unreadable or revoked.
Migration imports only a referenced legacy registration when the current store
has no authoritative record, preserves its source, and cannot overwrite a current
account or revocation. Retained legacy ciphertext is recovery evidence, not a
second active refresh authority. See the [credential migration boundary](LLM_INTEGRATION.md#t12-d-默认-oauth-文件与恢复离线切片).

Responses is an explicit transport beside Chat Completions; Gemini/Vertex,
Bedrock and Azure native cloud routes retain service-specific authentication.
These paths project canonical history at the selected provider/model boundary;
they do not replace existing aliases, SDK entries or API_KEY environment names.
Offline protocol coverage is separate from real account, cloud and model acceptance.

The subsequent unified Host cutover retires `runtimeExitSettlement` and
`settleKodaXRuntimeExit()`. References in version-labelled ADR/release addenda below
remain historical; they must not be copied as current SDK capability requirements.

## Standalone Windows Shell cleanup evidence — 2026-10-30 (shipped in v0.7.97-alpha.12)

Standalone Shell commands and environment probes outside a verified supervising
Windows Job now start through a private stdin gate inside an existing effect Job.
The caller registers durable recovery evidence before opening the gate. Target
argv, environment, stdin, output and exit status retain their original meanings;
native sandbox and already supervised Host paths retain their existing ownership.
The gate reuses the existing effect Job and adds no external dependency. Its
bootstrap/start receipt adds approximately 6 KiB to the bundled CLI. Together with
the SDK contracts, the allowance first became 5 MiB + 16 KiB from the committed
5 MiB baseline; 5 MiB + 8 KiB was an intermediate local allowance. The subsequent
Host view-read close fence brought the measured CLI to 5,259,331 bytes, 67 bytes
above that allowance. A further 1 KiB brings the final budget to 5 MiB + 17 KiB.
(Superseded: the CLI limit is now a tripwire, 5 MiB + 9 KiB; see
ADR-086 and [DD CLI bundle budget](DD.md#cli-bundle-budget).)
These changes add no third-party dependency; the eager-dependency and cold-entry
fences remain.
The gate's bootstrap cannot load target runtime preloads or Bun project config;
the target receives its original environment only after admission. Preparation
consumes the original deadline, and an expired gate cannot start user effects.
Target-start acknowledgements distinguish failed spawn from an executing command,
preserving the existing host fallback and background-start contracts.

Job admission is distinct from Job drain. Only the supervisor's zero-active-process
result can confirm this command's cleanup, including detached descendants. The
in-process child binding supplies that authority to normal/owner cleanup. Failed
drain, incomplete legacy process trees and lost recovery evidence remain unknown;
neither root exit nor a bare missing PID grants cleanup confirmation. On owner
death, the effect Job closes and terminates its children; historical records without
a retained authoritative drain still remain unresolved rather than inventing proof.

The environment-isolation tests must fail when cleanup is skipped and retain the
diagnostic directory. Actual PID and registry checks cover normal exit, cancellation
and timeout. See the [cleanup acceptance gate](test-guides/ISSUE_159_v0.7.69_REGRESSION_GUIDE.md#2026-10-30-standalone-shell-cleanup-addendum).

## Explicit profile/work-mode intersection — 2026-10-30 (shipped in v0.7.97-alpha.12)

Keep alpha.11's Coding compatibility path for explicit SDK profiles, prompt
overrides and tool policies unless the host opts the root Run into
`context.workModePolicy: 'intersect'`. With the opt-in, `workMode` selects the
surface while the existing profile, verification requirements, exclusions,
visibility predicate, connector bindings and authorization remain authoritative.
The preset only narrows builtin tool availability; it cannot grant permission.
Specialized children with `currentAgentId` keep their declaration even if a root
context is copied. Default Coder mode selection is unchanged.

Schema/discovery and runtime dispatch share the work-surface restriction.
Native and bridged calls recheck discoverability before authorization, preventing
stale inventories from restoring an excluded tool. Standalone tool executors
remain independently usable. The public `resolveWorkMode` helper and managed
`onEffectiveConfig.workMode` expose the effective choice; Session settings expose
only the requested choice. Recovery persists the composition setting and still
requires fresh authority bindings. See the
[Session policy guide](../public_docs/sdk/host-platform.md#set-limits-with-a-session-policy)
and [offline acceptance](test-guides/FEATURE_247_v0.7.97_TEST_GUIDE.md).

The unified Host accepts Partner identity without turning that metadata into
authority. Persona and opaque profile identifiers do not impose extra tool restrictions.
Trusted Main evaluates explicit policies through `services.createExecutionProfile`,
using the Session's actual Host catalog and lease metadata. The pure-data snapshot
retains names and all predicate inputs; target dispatch checks them again.
The Host binds it with `workModePolicy: 'intersect'`; persona-only profiles impose
no extra ceiling, and root `authorization.tools` intersects any profile ceiling. Actor authorization remains independent. Snapshot
identity participates in input/continuation admission; recovery requires fresh
bindings. Browser-consumable profile types stay in a dependency-free contract.
Root recovery also retains the admitted profile names/metadata and independent
authorization tool ceiling as non-secret evidence. Every recovery and subsequent
binding intersects it with fresh authority, so repeated Host restarts cannot
widen a Run. A persona-only replacement does not erase an existing ceiling.
This internal evidence is not a public Runtime configuration or authority grant
and never substitutes for a current lease or authorization callback. Missing historical evidence stays
unknown rather than being reconstructed from the new profile.
Only a policy proven to come entirely from the trusted profile can be rebuilt
from that evidence. Arbitrary callbacks still require fresh bindings. Recovery
keeps the original persona and verification contract while accepting fresh leases
and narrower tool authority.
`runs.read().effectiveConfig` persists the last assembled executable scope and model
projection, alongside actual mode/profile/verification, without inventing old Run values.
Capability version 2 rejects older Hosts that cannot preserve this contract. Global defaults have explicit application boundaries, distinct from
live Session settings and from values already captured by an admitted Run.
See [composition and configuration](SDK_MIGRATION.md#2026-10-30-sdk-组合契约修复随-v0797-alpha12-发布).

## Unified Host SDK ownership cutover — 2026-10-29 (shipped in v0.7.97-alpha.12)

FEATURE_298 now retires public in-process product ownership. Default/embedded
Runtime construction, caller-owned external-agent daemons and public inline-owner
switching are removed. The shared Host uses the same internal Runtime core;
independent llm/agent/coding libraries remain available. A daemon-only compatibility
launcher initially preserved trusted new-owner execPolicy/autoReview bootstrap
(retracted in FEATURE_314 T15 / `v0.8.0-alpha.1`: administrator command rules
belong in `<KODAX_HOME>/exec-policy.jsonc` and public `createKodaXRuntime` is
removed). The public
Runtime facade retains connections, bridges and diagnostics, but cannot construct
an owner in the calling process. Its packaged exports and declarations enforce
this boundary; isolated core tests use an internal fixture.

The launcher checks profile ownership and the canonical Session root before a
one-way atomic owner-policy cutover. The persisted `host` value deliberately fails
the verified old readers; the current reader projects `daemon` to the existing
wire schema. An ignored version field would not prevent old inline rollback after
idle exit. Existing live Hosts use normal authenticated idle upgrade; busy or
unverifiable owners are not forced out. A completed cutover is idempotent and never
rolls back to inline when later startup fails. It does not migrate Session/Run data.
When shared-storage discovery redirects a requested profile to an existing Host,
the requested profile is also fenced under the same coordination after rechecking
the exact shared owner. This does not restart that Host or bypass a live, unknown
or corrupt owner belonging to the requested profile.

This trades old SDK owner-management/downgrade compatibility for a durable single
product ownership contract. Unknown private old embedders can bypass the old
ownership files, so no missing lock proves that every old writer has stopped.
Those hosts must exit and upgrade before sharing data. Arbitrary executor function
injection has no equivalent cross-process interface and is explicitly retired;
configured Host A2A and standalone executor-plane libraries remain. A general
module-loader framework is outside scope.

Host readiness, exact process exit and Run recovery eligibility remain distinct.
Existing Stop, history, principal, fresh authority and tool-cleanup checks govern
checkpoint continuation. Migration never replays tools with unknown effects.
See the [accepted slices](features/v0.7.97.md#2026-10-29-统一-host-sdk-收口随-v0797-alpha12-发布),
[migration contract](SDK_MIGRATION.md#统一-host-sdk-收口随-v0797-alpha12-发布) and
[validation record](test-guides/FEATURE_298_v0.7.97_TEST_GUIDE.md).

Beta.3 repairs Windows WFP probe allocation in KodaX doctor and the bundled ASRT 0.0.65 dependency. SDK installs with `--ignore-scripts` receive the repair. Authenticated credential/Host Tool bridge takeover retires the old RPC connection so clients can reconnect and resume live scoped leases without replaying dispatched tools. Production and source-test TypeScript checks are separate; public SDK entry points remain unchanged.

### Host execution boundary

Process ownership alone does not unify the product; the Host must also own
admission, trusted preparation and result facts.

- Skill discovery and metadata validation are pure reads. Dynamic context and
  command hooks run only after the input is admitted and saved, inside the
  owning Run's tool context, permission path and abort signal. A busy Session or
  failed save rejects before any tool executes. Preparation counts as a mutation
  for scope and shutdown draining.
- Tool status comes from the executor's structured `toolResult`. Text prefixes
  such as `[Tool Error]` are read only for legacy history lacking that field.
- Product operations that are not user input (compact, Memory, review,
  registered commands) use specific Client methods with their own results.
- Deliberately not added: a generic operation ledger, input `preparing/handled`
  states, replaying recovery, a new shell backend, or a "sandbox unavailable,
  run unsandboxed" fallback. Unknown outcomes stay unknown; a lost reply is
  never replayed. Reconnecting to a live Host and recovering after Host death
  are different guarantees.
- From Codex, deepseek-harness and pi we adopted owner-side input arbitration,
  structured result facts, permission/cancellation checks before dispatch and a
  current-state baseline on reconnect. We rejected in-memory fallbacks in place
  of a shared Host, sandbox-failure fallback to local bash, and treating
  write-behind event append as crash-durable.

> Last updated: 2026-10-29
>
> **v0.7.97-alpha.11 release addendum:** explicit Agent, Coding and
> experimental Script work modes land through the CLI, `/work-mode` and
> managed SDK/Session paths — Coding stays the default and Script runs
> supported leaf tools through the existing permission and receipt
> boundaries; Ark/MiMo/MiniMax catalogs refresh; non-interactive question
> outcomes are preserved with Host-owned deadlines; Skill `Bash(pattern)`
> rules admit a single parsed command; MCP tool originals stay readable
> through `part: 'original'`; structured task reports project into Product
> views and recovered history; streaming token estimates are consistent.
> Every v0.7.96 stable and v0.7.97-alpha.1 through alpha.10 contract is
> retained.
>
> **v0.7.97-alpha.10 release addendum:** checkpointed Runs and task trees
> resume after Host restart with fresh scoped authority on top of the
> durable context-capacity recovery boundaries (Issue 322); Kimi K3.1
> provider routes join the registry with all seven effort levels; AskUser
> questions wait indefinitely by default with explicit skip and
> `unanswered` results while permission prompts keep their five-minute
> default. Every v0.7.96 stable and v0.7.97-alpha.1 through alpha.9
> contract is retained.
>
> **v0.7.97-alpha.9 release addendum:** shared Host Run inspection checks
> Session admission through canonical identity metadata instead of loading
> complete historical transcripts — a readable metadata header with an
> unreadable body (for example a Windows ERROR_CRC surfacing as EIO) no
> longer blocks unrelated Run listing, daemon inspection, or idle-exit
> inspection, while unreadable metadata still fails closed and explicit
> Session opens still report their read error; admission reuse is fenced to
> initialized Actor controllers that still hold their owner fence, so live
> persistence, trailing saves, and `protected` exit receipts are preserved.
> Every v0.7.96 stable and v0.7.97-alpha.1 through alpha.8 contract is
> retained.
>
> **v0.7.97-alpha.8 release addendum:** the Artifact SDK ships inside the
> single `@kodax-ai/kodax` package — four public subpaths (`/artifacts`,
> `/artifacts/client`, `/artifacts/runtime`, `/artifacts/kodax`), a private
> workspace module, hoisted pinned dependencies, Node floor 20.16, tarball
> audit and an installed-package Release gate. Every v0.7.96 stable and
> v0.7.97-alpha.1 through alpha.7 contract is retained.
>
> **2026-10-18 Artifact distribution revision:** FEATURE_301 now ships only
> through `@kodax-ai/kodax` Artifact subpaths. The workspace remains private;
> no independent Artifact npm publication is required. This local change is
> not a new npm release; see the distribution decision below.
>
> **v0.7.97-alpha.7 release addendum:** Space #222's shared-Session Host
> ownership is resolved without a Host capability bump: the launcher finds
> the daemon that owns the canonical Session directory across daemon
> profiles before startup, waits for a starting owner's verified descriptor
> within the original startup deadline and cancellation signal, and
> rechecks ownership if a peer wins during bootstrap. Compatible Hosts are
> reused without restarting work; only a guarded same-build orphan-exit
> policy refresh is permitted, retaining active-work preflight, exact owner
> identity, and process-exit verification. Structured owner/profile and
> upgrade-blocker diagnostics publish; daemon startup and connection
> timeouts surface as retryable `daemon_startup_failed` and `ETIMEDOUT`
> failures. Concurrent CLI starts recognize a starting daemon as the
> existing owner; idle interactive Hosts retire after the accepted
> 30-second lifetime while explicit daemon/A2A service owners are retained
> and idle exit stays fenced on pending maintenance and tracked background
> work; Windows SDK attachment reads targeted exact process identities
> within the original startup controls. Every v0.7.96 stable and
> v0.7.97-alpha.1 through alpha.6 contract is retained.
>
> **v0.7.97-alpha.6 release addendum:** FEATURE_298's startup and Session
> contracts are extended without a Host capability bump: shared-Host startup
> runs historical child recovery once under the Host and storage owner fences
> and projects canonical Actor metadata during preflight; `kodax -r`, Host,
> and SDK Session lists order by genuine recent message activity with an
> optional `lastMessageAt`; new REPL Sessions stay Host-local drafts until
> their first accepted input is saved (`sessionDrafts:1`, Issue 368); restored
> views preserve user image attachments; and concurrent resume launchers
> retry only startup initialization and the read-only pre-upgrade inspection
> after releasing temporary clients, never replaying shutdown or business
> requests (Issue 369). Artifact bundle acceptance now requires prepared
> Chromium and never counts a missing runtime as a visual pass. Every
> v0.7.96 stable and v0.7.97-alpha.1 through alpha.5 contract is retained.
>
> **v0.7.97-alpha.5 release addendum:** FEATURE_301's unified Artifact SDK
> expands the accepted single `ArtifactExecutionPort` seam to
> nine public operations and PDF/image/SVG/DOCX/HTML/SMIL evidence. Independent
> Node and shared CLI/Space hosts retain their existing execution authority;
> no quality API, verifier daemon or persistent renderer is added. Core
> startup stays free of renderer loading/probes. Busy daemon preflights are
> bounded before redundant full state scans (Issue 367). Read the
> [accepted design](ADR.md#unified-artifact-execution-and-evidence-boundary)
> and [delivered support/limits](ARTIFACT_SDK.md); evidence readiness is not visual approval.
>
> **v0.7.97-alpha.4 release addendum:** FEATURE_301 ships the independent
> `@kodax-ai/artifacts` package — PPTX authoring, bounded editing, and
> current-file visual evidence through lightweight rendering (optional
> LibreOffice/PDF conversion) — with an
> optional managed KodaX adapter built on managed permissions, sandbox,
> and cancellation. Main-agent result verification replaces the
> out-of-band Sidecar Verifier: the main agent verifies each requested
> requirement with actual tool and rendered evidence before delivery, the
> built-in `visual-review` skill covers static, paginated, interactive,
> and temporal surfaces, an ordinary read-only child reviewer may
> contribute findings within the same Run, and missing capabilities or
> unchecked scope are reported honestly as unverified. Verifier
> execution, config, live callbacks, `/verifier-log`, and
> `KODAX_VERIFIER_*` diagnostics retire; persisted history readers, the
> Stall sidecar, Auto permission reviewer, Bash/sandbox policy, Actor
> waits, and Stop hooks are unchanged. Every v0.7.96 stable and
> v0.7.97-alpha.1/alpha.2/alpha.3 contract is retained.
>
> **v0.7.97-alpha.3 release addendum:** FEATURE_298's third alpha lets
> trusted Main bound Product Workflows. `authorizeExecution` may return a
> `workflowHostPolicy` — a `maxAgents` lifetime cap enforced with
> race-safe spawn-slot reservations and a `tokenBudget` output budget —
> without registering credential or hostTools leases; the Host capability
> moves to `productExecutionAuthorization:2` and older Hosts reject it
> like a missing capability. Policy-only authorizations bind to `/client`
> inputs, queued consumes, and Skill/command/review derived Runs, never to
> independent Actor admissions. Product Runs capture the Host
> `workflow.maxConcurrency` at start, use the Host-owned workflow-runs
> directory, and publish output usage only when every executed round
> reported it. Every v0.7.96 stable and v0.7.97-alpha.1/alpha.2 contract
> is retained.
>
> **v0.7.97-alpha.2 release addendum:** FEATURE_298's second alpha closes
> the embedder-facing product seams for running the client inside a
> trusted shell (Space). `connectKodaXClient` / `ensureKodaXClient` accept
> a trusted `authorizeExecution` callback that executes only in the
> product Main process, gated by the Host capability
> `productExecutionAuthorization:1`; authorizations register scoped
> credential and hostTools leases and attach non-secret bindings per
> operation kind — queued consumes bind at consumption, steers keep the
> target Run's authorization, redirects carry their own, and
> authorizations never merge. Every Provider wire request carries its
> execution attribution. `lifecycle.requestExit` settles client work and
> records durable exit receipts verified by `readKodaXClientExits`; the
> Host exposes execution facts and per-session statistics. Every v0.7.96
> stable and v0.7.97-alpha.1 contract is retained.
>
> **v0.7.97-alpha.1 release addendum:** FEATURE_298 lands its first alpha:
> one product Host, one client contract, one execution decision. The
> interactive REPL binds to the independent Host instead of writing its own
> lineage; the shared product session contract (`KodaXProductClient`,
> `/client`) exposes sessions, goals, notices, paged history reads,
> Host-estimated tokens, and queued inputs with batching and atomic
> withdrawal; `inputs.submit` gains `steer` and `redirect` deliveries bound
> to a required target run, while plain stops and failures never
> auto-continue. Sessions derive by fork or deterministic recovery seed,
> lineage selection/labels/rewind moves into the Host, one permission
> authority installs there, and skills, workflows, memory, per-session MCP
> persistence, and A2A serving become Host-owned planes. Client-side
> canonical session writes stop in bound mode, and runtime read/write gaps
> close (Issues 344-349). Every v0.7.96 stable contract is retained;
> cross-platform manual acceptance remains open.
>
> **v0.7.96 stable release addendum:** The stable release finalizes the
> fourteen release candidates of the v0.7.96 line without architectural
> changes beyond rc.14. All capability floors are unchanged (Windows native
> shell protocol 10, setup generation 11, `sandboxRuntime:11`,
> `runtimeExitSettlement:2`, `crashOutcomeModel:2`,
> `runtimeAutoModeGuardrail:6`). CI runs inside the tag-triggered Release
> workflow through `workflow_call`; branch pushes no longer trigger CI.
> Open items remain tracked in `docs/KNOWN_ISSUES.md` and do not gate the
> stable release.
>
> **v0.7.96-rc.14 release addendum:** Interrupted-Run recovery is
> turn-matched and budgeted across Runs: the next managed or coding Run of a
> Session receives a labelled, bounded, transient record of journaled
> progress from earlier unfinished Runs (confirmed results, unknown-result
> operations, unconfirmed text excerpts); operations from every included Run
> take the size bound before any excerpt, and operations match history per
> turn so a reused tool-call id cannot hide an earlier unfinished operation.
> Tool-history validation pairs calls with results across the whole
> assistant scope, so internal managed-run context messages no longer strip
> a pair. Conversation resolution traces compaction copies up to eight
> predecessor hops, repairs damage reproducible from retained sibling
> chains, and truncates unprovable older boundaries as `partial` with
> `compaction_history_truncated` (page cache bumped). Anthropic-compatible
> providers ignore an inherited `ANTHROPIC_AUTH_TOKEN`, and failed managed
> provider calls hand back the Runner transcript rather than
> provider-normalized copies. In Runtime mode the Ink host stops writing its
> own lineage: the Runtime is the single transcript writer, storage
> reconciles host saves against the Runtime's durable lineage, and the host
> continues from the Runtime's entry ids. Windows interactive startup
> verifies the live NUL sandbox-account grant behind a current setup marker
> (the durable marker survives reboot; the NUL account ACE does not) and
> enters the existing setup recovery boundary on failure; SDK/daemon startup
> and ordinary admission stay read-only (Issue 341). CI runs through
> `workflow_call` inside the tag-triggered Release workflow instead of on
> branch pushes.
>
> **v0.7.96-rc.13 release addendum:** Runtime-owned (`persistedByHost: false`)
> managed runs persist each generated assistant message and tool result at
> Runner commit boundaries — before tools execute or the next provider
> request is issued — so an interrupted run (a hung tool or provider call)
> keeps the current compacted transcript and queued-input identities instead
> of losing generated output. A failed persistence save surfaces as a run
> failure and never acknowledges queued input as durable. Host-owned
> persistence timing is unchanged, and the initial input replay is skipped
> rather than re-saving all history. Partial provider streams that have not
> reached a message commit remain journal output recovered for display with
> interruption/retry notices; they are not promoted to model-context
> messages.
>
> **v0.7.96-rc.12 release addendum:** Uncertain Shell cleanup is nonblocking.
> A cleanup probe failure or timeout no longer fences the conversation: the
> tool returns diagnostics and partial output to the model, unresolved
> process identities persist as deferred cleanup records (`deferred: true`)
> with the native registry and exact identity checks intact, and successors,
> Session admission, Run completion, and Runtime close proceed. An exhausted
> terminal Run settles with `stop.state: 'unknown'` and
> `terminal.effectOutcome: 'unknown'` — it never claims verified process
> termination — while verified cleanup removes the record and Runtime close
> retries deferred references without blocking on them. Root Runner
> iteration progress is exposed in Runtime live snapshots and structured
> Actor iteration progress lands in durable turn summaries/output; exhausted
> native Actor children settle as failed with
> `terminationReason: iteration_limit`, preserving partial output, artifacts,
> and structured results, with no structured-output repair or workflow digest
> after exhaustion and a fresh iteration count on follow-up.
>
> **v0.7.96-rc.11 release addendum:** SDK-owned Git call sites preflight the
> macOS system Git shim through a shared platform guard
> (`@kodax-ai/agent/runtime/macos-git`). The guard recognizes only the known
> developer-tools-missing condition (exit code 2, `DEVELOPER_DIR`-aware),
> caches probes behind a bounded TTL, shares one probe across concurrent
> callers, and recovers after installation with no permanent global disable
> state. Repo-intelligence, worktree, changed-diff, managed-task checkpoint,
> agent-adapter, worktree-sweep, session-snapshot, REPL helpers, and
> synchronous memory paths apply the guard; ordinary Git on `PATH`,
> independent Git installations, and arbitrary Bash/PTY commands are not
> intercepted. Worktree operations retain actionable errors and synchronous
> memory identity keeps its remote-based identity and local-path fallback
> rules. Consolidating ordinary Git execution behind a shared runner with
> this macOS preflight is planned as FEATURE_300 for v0.7.99 (Issue 339).
>
> **v0.7.96-rc.10 release addendum:** Runtime shutdown owns and drains the
> background work it starts. The optional managed terminal maintenance
> factory is registered with its own Runtime before it can start; close
> stops accepting new optional maintenance and waits for existing owned work
> before releasing Actor, executor, and owner-liveness resources, without
> cancelling shared repo caches or serializing other Runtimes. Runtime also
> registers its memory setup/finalization IO and background review drains
> before execution: close refuses new work, cancels pending review requests,
> and awaits already-started work, while managed execution finishes its
> required durable memory finalization before publishing completion and the
> classic finalizer owns learned-Skill outcome and binding-release IO.
> Trusted text transaction cache protection targets only the authorized
> canonical file at snapshot and commit, so Edits-mode `edit`/`write` no
> longer reject ordinary project files when a workspace root contains
> protected native state (for example a home root); development artifact
> trust still checks every authorized write root, keeping a writable
> manifest unable to redefine trusted native bytes, and target
> authorization, protected native state/alias rejection, and shell policy
> checks remain in place.
>
> **v0.7.96-rc.9 release addendum:** Windows daemon publication is arbitrated
> against launcher loss through a one-shot startup handoff: unpublished daemon
> candidates and their Job descendants are reclaimed while published shared
> services and other clients' execution stay untouched (Issue 337). Daemon
> state replacement retries only contended Windows EPERM for the same flushed
> state under a bounded monotonic failure budget; permanent errors and staging
> cleanup are preserved and ownership ordering is unchanged (Issue 338).
> Windows Runtime identity probes emit structured lifecycle diagnostics via
> `setKodaXDiagnosticSink` with bounded evidence; probes, retries, and checks
> are unchanged.
>
> **v0.7.96-rc.8 release addendum:** Custom OpenAI-compatible reasoning is
> negotiated from `auto`: rejected efforts lower through explicit levels
> without losing explicit disable intent, hard-rejection caches span
> streaming and non-streaming turns, and requested/sent effort plus fallback
> reasons reach SDK hosts while `reasoning` and structured
> `reasoning_details` replay only to the same endpoint and model. Timeout
> and cancellation errors keep native DOMException semantics, nested causes,
> and redacted stacks across scoped credentials. KodaX's default `NODE_ENV`
> is injected only for KodaX's own process tree and stripped from user shell
> command and probe environments via the `KODAX_INTERNAL_NODE_ENV` marker.
>
> **v0.7.96-rc.7 release addendum:** A2A responses return eligible file
> outputs from successful writes in both coding and managed execution. The
> returned set is derived from the written-files record rather than
> conversation compaction or the memory artifact ledger, existing
> publication limits and legacy executors are preserved, and HTML/HTM
> outputs are typed `text/html`.
>
> **v0.7.96-rc.6 release addendum:** Windows Shell cleanup verification is
> evidence-bounded: process-tree queries are skipped only when every retained
> target is definitively absent, unknown cleanup outcomes keep their fences
> and Run recovery evidence, and the Windows termination process is reused
> for its first post-termination snapshot under exact identity checks, with
> fresh verification and retries whenever cleanup is uncertain.
>
> **v0.7.96-rc.5 release addendum:** Image bytes cross the model boundary
> only after validation: read and MCP images are prepared at receipt,
> historical images at run admission, and the prepared result is reused
> across Anthropic/OpenAI requests, retries, and compaction. Confirmed
> corrupt images become actionable text; valid bytes, tool status, and
> original history are preserved, and revalidation happens on new reads and
> resume. Residual native request-content errors admit one evidence-backed
> text-only diagnostic plus one retry against the current Agent; recovered
> contexts release credentials and image snapshots. The WASM codec ships as
> an unprotected sidecar beside the binary.
>
> **v0.7.96-rc.4 release addendum:** Session journal event sequencing is
> epoch-scoped and lock-ordered: new journals initialize sequence zero under
> the existing lock instead of scanning unrelated Run logs, cached floors are
> bound to their journal epoch, and a missing or corrupt sequence file
> recovers the durable log maximum beyond a stale cross-Runtime cached floor.
> Valid cursors keep the constant-cost path, and Full RepoIntel routing and
> preturn share one complete startup prewarm result.
>
> **v0.7.96-rc.3 release addendum:** Shell cleanup ownership is recoverable:
> an accepted Shell Stop stays unconfirmed while process-tree cleanup is
> unknown, cleanup retries target the original Run, exact recovery references
> survive owner restarts, Run cleanup evidence survives generic process
> sweeps, and the owning Run's Shell cleanup registration propagates through
> read/write child executors. The default daemon handshake projects the owning
> Runtime's `sessionCancellation` and `toolInvocation` capabilities. Shell
> results keep their cancelled/timeout status and captured output; the
> unconfirmed-cleanup note is appended, never substituted.
>
> **v0.7.96-rc.2 release addendum:** The FEATURE_299 Stop contract is
> tightened: a first `sessions.cancel` request whose `expectedRunId` binding
> is already terminal is rejected atomically inside the Runtime before a new
> Stop frontier is published (`code: 'conflict'`, `denialSource:
> 'stale_run'`, `retryable: false`). Accepted request replay, partial-delivery
> recovery, and restart replay are unchanged; no client-side status check and
> no new lock surface are introduced.
>
> **v0.7.96-rc.1 release addendum:** Under ADR-066's separate-authority model,
> trusted text authority now behaves identically for Runtime Sessions and
> direct SDK entries: Full Access reaches native text transactions through
> `runKodaX`, `runManagedTask`, and each `KodaXClient.send`, and auto-approved
> concrete text calls authorize their exact external target — including
> portable `tool_call` dispatch — without granting a directory or reusing an
> approval across operations or Runs; explicit denials and native integrity
> checks stay enforced. Direct and managed provider requests carry live host
> permission facts refreshed on retries, and runtime permission capability 6
> fences older daemon authority.
>
> **v0.7.96-beta.9 release addendum:** ADR-070 removes the global ACL
> admission mutex and command-lifetime filesystem-effect coordinator. Native
> protocol 10/setup generation 10 uses a required protected marker start gate,
> one stable capability SID per root/clause, a deterministic per-root ACE set with
> effective-access checks and DACL readback, setup-only provisioning/full recovery, reusable
> exact-authority brokers, and independent request/token/pipe/Job lifecycles.
> Interactive Windows startup additionally repairs a stale setup generation
> through the existing setup-only boundary and keeps current-marker startup on
> a fast path; sandbox doctor remains a host control-plane operation. Neither
> correction adds a shell lock, queue, retry, or permission restriction.
>
> **v0.7.96-alpha.3 release addendum:** Provider credentials are lazy,
> scoped, revocable capabilities (ADR-068). The v2 credential broker keeps
> Provider secrets in the OS keychain and resolves them lazily, per wire
> call, for one closed purpose inside revocable leases; manual compaction
> runs keychain-only through a stable `session.compact` operation; native and
> constructed child Agents derive the intersection of the live parent
> authorization and their concrete capabilities; detached Workflows receive
> closable derived leases; `config.readEffective()` exposes credential
> presence and source without values. Shared-daemon native, constructed, and
> workflow Agent turns require an explicit scoped binding and fail closed
> without one, External Agents remain on their independent `credentialRef`
> plane, Agent authority wire records are closed against unknown fields, and
> a v2 client fails closed against an older daemon. Bounded, display-only
> shared-daemon client inventory ships as `daemonClientInventory:1`.
>
> **v0.7.96-alpha.1 release addendum:** trusted text transactions and platform
> shell containment are separate authorities on Windows, Linux, and macOS
> (ADR-066). Controlled text tools commit in the trusted KodaX Runtime with
> final identity policy, a cross-Runtime per-file kernel lock, revision CAS,
> and flushed atomic replacement; they never enter ASRT or workspace-session
> state. Windows shell commands keep ASRT for network/account services and run
> through the native restricted-token runner with nonce-bound per-policy
> private desktops, creation-time Job containment, and framed stdio; the
> native shell protocol is version 7 and Windows `sandboxRuntime` advances to
> `6` (one-time `kodax sandbox setup` cutover). Capacity-debt admission
> replaces the local tool-result capacity hard gate (ADR-067): executed
> `tool_use`/`tool_result` pairs always commit, over-budget batches record
> `capacityDebt` metadata, the next iteration's compaction relieves the debt,
> the output reserve shrinks floor-bounded (3000), irreducibly oversized fresh
> input degrades to a paged volatile pointer, and local capacity terminals
> classify as `failureKind: "context_capacity"` with structured
> `contextTokens`. Classified Runtime failures expose one credential-safe
> `failureDetail` across failure events, Run result/status, and Session
> diagnostics. `runtimeExitSettlement:2` and `crashOutcomeModel:2` are
> unchanged; Issue 256 remains Open.
>
> **v0.7.94 release addendum:** a direct text mutation may overlap a
> model-started shell only after Runtime has acquired the same workspace ASRT
> policy and moved both snapshot and write into that sandbox. The complete
> text transaction keeps its normalized-path FIFO and uses a file-identity-aware
> optimistic compare-and-write check. Hard-linked workspace targets are
> rejected. Standalone Coding consumers and every other host filesystem sink
> retain the direct lease; Runtime ASRT unavailability for a covered workspace
> target fails closed instead of silently changing authority; non-workspace
> targets retain the legacy host fence. A missing workspace directory omits
> that concurrent sandbox at Run start. Shell owners still coordinate
> incompatible Windows ACL policies, while worktree creation/removal retains
> both its target-path queue and namespace/process-tree lease. Windows
> sandboxed git trusts authorized repo roots only and never emits
> `safe.directory=*` (Issue 300). Linked-worktree and submodule relationship
> files are read through strict byte bounds. Helper stdin failures stay on the
> text-mutation operation Promise. Invalid Skill `allowed-tools` entries and
> malformed hook JSON are diagnosed; `PostToolUse` still runs if an embedder
> result observer throws. `gitSafeDirectory: authorized-repo-roots`
> is a v4 marker, not a version bump. Scheduled daemon shutdown reports failed
> cleanup. `conversationHistory` advances to v2 as an additive negotiation
> fact. Explicit Skill invocation remains available for every enabled Skill;
> `disable-model-invocation` only blocks the model tool path. Terminal
> convergence is a bounded Runtime transaction: every finalization rejection
> is observed; a durable terminal remains authoritative if only event
> publication fails; if neither terminal record can be persisted, the Run
> becomes `unknown` with `run_settlement_not_persisted` and the Session
> execution fence remains closed. Sandbox and managed-child termination
> rejection is diagnostic state, never a process-global unhandled rejection.
> Transport close reports only observable connection facts
> (`RuntimeDaemonDisconnectCode`, `connectionId`, `reconnectable`); it is not
> itself proof of `daemon_crashed`. After admission, clients retain `runId`
> and recover through `runs.get()` / `runs.await()` on a replacement Runtime.
> They never replay `runs.start()` or provider/tool effects. Capability
> versions `sandboxRuntime:4` / `crashOutcomeModel:2` and Issue 256 remain
> unchanged.
>
> **v0.7.93 release addendum:** Runtime exit settlement observes a durable
> Windows `failed` shutdown outcome during the orderly wait and enters exact
> recovery immediately instead of spending the 170-second window (Issue 297).
> After a verified boot change, settlement may recover previous-boot shared ACL
> markers under the machine lock, record the recovery, and only then clear
> revalidated markers (Issue 299). Anthropic/OpenAI abort wrappers are classified
> by isolated SDK class identity when the request signal is already aborted, so
> managed Stop stays interrupted before credential redaction (Issue 298).
> Capability versions are unchanged. Issue 256 remains open.
>
> **v0.7.92 release addendum:** filesystem-effect lock ownership is an operation
> token, not process liveness. Waiters heartbeat their queue ticket; a stale
> same-PID ticket is reclaimed only when it no longer owns the exact coordinator
> lock. Effect release records a token-scoped durable marker first so a later
> coordinator transaction can retire that settled owner while the daemon PID
> remains alive. Managed Runs persist the canonical Session before completion;
> repo/task projections are asynchronous; Runtime uses the executor Promise, not
> managed `onComplete`, as terminal authority. Hosts negotiate `sandboxRuntime:4`
> and `crashOutcomeModel:2`. Idle daemons may be replaced; busy ones fail closed.
> There is no host-side lock-file deletion path. Resume reconstruction uses
> canonical Session `messages` as the ordinary-conversation source; `uiHistory`
> is a display overlay and cannot suppress that baseline (Issue 296).
> Presentation-only `agent-completed` / `task-completed` events stay host-owned
> when a non-empty CLI `uiHistory` exists. Issue 256's lost-ancestor
> descendant-closure boundary remains open.
>
> **v0.7.89 release addendum:** ordinary conversation topology treats
> replaceable managed-run/runtime-context envelopes as transparent while the
> physical audit track remains authoritative; page-cache v4 invalidates old
> projections. Built-in web search uses a bounded DuckDuckGo HTML → Bing RSS →
> Bing HTML fallback with truthful diagnostics and isolated explicit endpoints.
> Daemon Host Tools are run-scoped, registry-first, revoke-safe, and authorized
> through exact A2A `host:` capability ids. No shell or sandbox system contract
> changed in this release.

> **v0.7.90 release addendum:** workspace-session RPC timeout handling fails
> pending requests and retires the shared ASRT session through orderly close;
> cleanup uses the Windows reset-grace budget so serial ACL/WFP cleanup is not
> cut short by the generic RPC deadline. Daemon diagnostics normalize Error,
> AggregateError, and cyclic cause details instead of serializing them as `{}`.
> Session lineage records the direct physical clone predecessor, keeps that
> predecessor addressable during one-hop archive retention, and attaches archive
> markers to the retained topology. Run-scoped tool schemas normalize to the
> provider object-schema contract at materialization. These are system-code
> fixes with no new shell permission or sandbox policy weakening.

> **v0.7.91 release addendum:** complete Runtime exit is now an SDK-owned,
> crash-resumable transaction. The SDK persists exact owner/process-start and
> boot identities before stop, and repairs only verified Windows process/Job/ACL
> residue; same-boot POSIX uncertainty remains blocked. Provider output
> replacement is projected by logical response and physical request identity,
> while raw journals retain all attempts. Standalone binaries bundle lazy
> provider SDK dependency graphs. These changes preserve fail-closed ownership,
> shell, and sandbox boundaries.

> **v0.7.91 interaction addendum:** AskUser, permission, and MCP elicitation
> are owner-scoped interactions with independent bounded deadlines. Runtime
> callbacks receive an AbortSignal, defaults are validated before they can
> settle a request, and SDK permission hosts use Runtime-authoritative
> resolution. Interactive Session hosts recover a stale prepared tail through
> a full authoritative delta after `data_changed`; background persistence
> errors are surfaced as diagnostics.
>
> **v0.7.88 release addendum:** Actor snapshot persistence has
> explicit boundaries for Actor mutation order, process-local storage dequeue,
> file-writer eligibility, cancellable pre-commit work, canonical file
> replacement, and full serialized maintenance completion. Process-local queue
> backpressure is not assigned the file-lock deadline; after dequeue, File
> Session storage advertises a 65-second eligibility bound compatible with its
> 60-second writer lock. The five-second settlement deadline starts only after
> eligibility. Cancellation is checked immediately before replacement, so queued,
> read/CAS, lineage, temp-write, and fsync timeouts are definitely not committed
> and cannot write late. Only an in-flight replacement remains ambiguous and
> fail-closed. An explicit replacement error is classified by authoritative
> exact JSON-persisted-shape snapshot readback rather than revision equality or
> assumed ambiguity.
> A terminal settlement also watches any predecessor save already holding the
> Actor mutation head, so a predecessor replacement hang reaches the same
> bounded fence. Once replacement succeeds, Actor state is durable even if later
> cache, watermark, topology, hint, or lock maintenance fails. The storage queue
> still chains full completion to prevent maintenance from being overtaken.
> Same-owner reconciliation uses these same phase boundaries; its canonical
> repair is not timed by queue, lock, or post-commit maintenance delay.
> Phase/timing diagnostics and `actorSettlementConvergence:2` make this contract
> observable and prevent new SDK clients from reusing a v1 daemon.
> The same release bounds startup/resume work and defers heavy provider, image,
> LSP, and TypeScript dependencies past the CLI bootstrap boundary. REPL startup
> learning-recovery notices are dismissed after the first submitted query, and
> the guardrail classifier reason is exposed as a bounded diagnostic field.
>
> **v0.7.87 release addendum:** Coding Plan model IDs are transport facts, not
> capacity annotations. `zhipu-coding` defaults to `glm-5.3` and keeps
> `glm-5.2`; `zai-coding` defaults to `glm-5.2` and keeps `glm-5.3` for
> accounts granted overseas access. Both IDs are sent verbatim, without
> `[1m]`. GLM-5.3 cannot disable thinking, so stable `off` / `none` intent is
> lowered to enabled low-effort thinking at the protocol boundary. Issue 256
> remains open after v0.7.87, and this provider release assigns no replacement
> target.
>
> **v0.7.86 release addendum:** Runtime owner recovery is atomic and
> fail-closed: only a provably abandoned inline owner fence may be removed,
> and Runtime/learning lock records carry process-start identity to prevent PID
> reuse from preserving stale ownership. Windows sandbox effects wait for
> termination proof before ACL recovery, serialize durable owner markers across
> Runtime profiles, and fence later filesystem effects when attestation is
> missing. Lifecycle failures remain observable and are never replayed.
> POSIX workspace admission initializes fresh Runtime-owned policy roots before
> identity capture, settles only workspace-local warm-up within the Shell
> abort/deadline, and retires invalid cached sessions after lease-cleanup failure
> before allowing replacement.
> Issue 256 remains open; the Worker owner-lease portion was scheduled for
> v0.7.87 in this historical release disposition.
>
> **v0.7.85 release addendum:** the Runtime event authority is now one
> journal per Session, with `{ sessionId, journalEpoch, seq }` cursors and
> replay bound to `sessionId` or `runId`; A2A Tasks persist their Session
> cursor and daemon hosts negotiate `sessionEventJournal:1`. Journal indexes,
> failure latches, and retention watermarks fail closed on ambiguity. F289 and
> F290 keep Memory review draining and lesson/verdict production bounded,
> observable, and host-governed. F292 makes explicit Memory management
> conversation-first and exposes only an additive management facade through
> the experimental SDK. Terminal startup trusts authoritative terminal status
> without replaying complete journals unless queued input needs reconciliation;
> idle semantic Workers retire after their warm-cache window. Issue 256 remains
> open and its Worker owner-lease portion is scheduled for v0.7.87.
>
> **v0.7.85 Issue 282 convergence addendum:** progress batching is owned by one
> Actor controller tree, and terminal persistence receives its own ambiguity
> deadline only after reaching the mutation-queue head. A durability fence
> aborts both child work and the root executor, suppresses post-fence effects,
> and automatically reconciles only an exact same-owner late snapshot. A
> pre-fence Promise fact may survive; otherwise the Run fails with
> `actor_settlement_not_persisted`. Hosts require these semantics through
> `actorSettlementConvergence:1`. Same-owner repair closes new effect admission;
> the Session route converges after every exact tool execution admitted before
> the fence has settled. A queued successor may then start even if an
> abort-ignoring provider leaves its Promise pending. UI tool-start events and
> permission waits are not effect leases, and the fenced provider cannot publish
> callbacks or start new Runtime-mediated effects.
> Healthy after-turn input keeps coding-mode defaults and inherits predecessor
> mode only when it actually drains behind this repair.
>
> **v0.7.85 permission and learned-root review addendum:** agent-home Rules
> authorization preserves ordinary working-data access while protecting the
> home root from whole-tree removal, hard-denying Runtime mutations, and
> reviewing credentials/security config plus generic sensitive names.
> The pre-Runtime `processes/children` registry is also host-owned control
> state: model writes are hard-denied, and unauthenticated records left in its
> historically writable location are quarantined without signaling a process.
> Learned Area persistence is likewise host-owned: model writes to `learned/`
> are hard-denied, while Memory/Skill lifecycle code remains its sole writer.
> `agents/*.md`, Sessions, tool results, and intermediate
> artifacts remain writable without approval. Learned project identity may name
> distinct remote and local hashed roots; discovery traverses both and every
> lifecycle mutation returns to the record's owning store. The legacy public
> `expectedScope` spelling remains accepted alongside optional multi-scope
> configuration.
> OS containment is attempted before host authorization. Sandbox completion is
> authoritative; only a proven pre-target denial or unavailable backend reaches
> the separate Exec Policy plus Edits/Auto host boundary. A target-started or
> uncertain call is never replayed; the main model may reason about the result
> and submit a new call. Runtime provides Linux
> PID-namespace containment and a Windows per-effect Job when selected. Windows
> grants verified ordinary children, not
> the Agent Home directory object, preserving child writes without granting
> whole-root deletion. Shell effects and privileged direct-file sinks use a
> cross-process category lease so neither can overlap the other's canonical
> path validation/write window; same-category work remains concurrent.
> Windows ACL reuse is keyed by the complete effective policy: workspace,
> Agent Home access, additional filesystem roots, toolchain closure, temp scope,
> and network policy. Equal policies may share the restricted-user safety domain
> across Runtime processes; an incompatible owner produces a proven pre-start
> boundary result and never authorizes host execution by itself. Setup/reset
> remains coordinated across processes. Existing targets are granted directly.
> A missing external target that cannot be represented without broadening its
> parent grant reaches the separate host boundary;
> the root object, escaping links, and host control trees are revalidated before
> the ACL is built. Windows setup removes only the exact obsolete KodaX
> sandbox-user read-deny ACEs from earlier versions while preserving unrelated
> ACL entries. Ambiguous legacy entries fail closed with setup guidance.
> Repository config/hooks use
> write-only persistent guards (no read/synchronize deny), while uncovered
> caller-specific SDK denies stay on ASRT's ordinary path. A parent
> delete-child deny is installed only when the sandbox token would otherwise
> have that right, avoiding recursive parent-tree ACL work in normal cases.
>
> **v0.7.84 release addendum:** Agent progress persistence is bounded to one
> in-flight durable projection plus one latest replacement. Terminal settlement
> does not wait behind an unbounded progress backlog. When the Actor durability
> deadline is exceeded, a same-owner Stop may reconcile the exact late snapshot,
> validate owner identity, and quiesce remaining turns; foreign owners and
> unresolved stores remain fail-closed. Promise terminal facts outrank fallback
> callbacks after repair, and stale durable unknown status cannot rewind a local
> terminal Run. npm publication remains a separate manual operator step.
>
> **v0.7.83 release addendum:** Windows daemon startup creates the daemon
> suspended and assigns it to a kill-on-close Job Object before resume/user code;
> an out-of-Job supervisor owns the wait boundary and remains alive until Job
> accounting is empty. Durable shutdown verification now requires the exact
> cleanup outcome plus daemon and supervisor exit. The public SDK advertises
> `daemonShutdownVerification:1` and `waitForRuntimeDaemonShutdown()`; legacy
> uncontained daemons cannot be claimed verified or upgraded in place. A review
> hardening path terminates a suspended process when Job assignment fails. The
> Worker owner-lease part of Issue 256 remains scheduled for v0.7.85.
>
> **v0.7.82 release addendum:** daemon MCP/Host Tool discovery preserves
> explicit source filtering and truthful complete/live capability snapshots;
> managed-Run Stop cooperatively fences later Runtime-controlled work and keeps
> trusted Abort causality ahead of credential redaction; and input submission
> resolves an admitted authoritative Run before it can observe mutable Session
> history. npm publication remains a separate manual operator step.
>
> **v0.7.81 release addendum:** Runtime-owned active-Run interrupt input is
> persisted as one canonical Session user entry before delivery is published.
> The public Run status and `run.input.delivered` event carry that exact
> `entryId`; ambiguous/missing provenance or a required persistence failure
> fails delivery closed. The reference remains useful after replay, compaction,
> and restart, while legacy records remain readable without it. npm publication
> remains a separate manual operator step.
>
> **v0.7.80 release addendum:** the CLI can opt its embedded Runtime into the
> configured A2A plane inside a Worker, managed AMA turns have a per-invocation
> 500-iteration panic fuse with structured recovery failure, and Auto permission
> analysis now shares the deterministic analyzer with the SDK. npm publication
> remains a separate manual operator step.
>
> This header and addendum are authoritative for the v0.7.84 release; the long
> architecture-state notice below is retained as historical context.
>
> **v0.7.79 Runtime observation and A2A authorization addendum:** Runtime
> Session status, diagnostics, export, transcript paging, and recovery now use
> bounded read-only boundaries that cannot mutate legacy storage as an
> observation side effect. Ordinary conversation is a separate SDK-owned,
> provenance-checked projection rather than a host reconstruction of raw audit
> entries. Configured outbound A2A access keeps private-address and non-loopback
> plaintext-HTTP authority independent, persisted, and default-deny;
> Worker-hosted Runtime dispatch uses the same policy. Windows process cleanup
> now fails closed on observable uncertainty, but snapshot ancestry is not
> descendant containment; Issue 256 requires spawn-time Job Objects plus a
> Worker owner lease and is scheduled for v0.7.84.
>
> **Historical v0.7.78 permission addendum (superseded by ADR-069):** FEATURE_277
> supersedes ADR-056's automatic LLM-to-rules fallback. Precisely modeled safe
> operations bypass classifier latency; other classifier infrastructure
> failures retry once and then use the Accept-edits boundary for that call.
> They never mutate the Session engine to Rules. Rules remains an explicit,
> persisted user choice, while optional ASRT containment stays below the
> permission decision and never becomes an authorization source.
> `runtimeAutoModeGuardrail` v4 is the capability boundary for this behavior.
> FEATURE_263 separately keeps one-off recovery knowledge in governed Memory;
> only independently verified, exact-use project canaries may become Skills,
> and promotion to global Skill or Extension remains a deliberate action.
> FEATURE_276 initializes the full split configuration without overwriting any
> existing file.
>
> **v0.7.77 adaptive-quality and memory addendum:** FEATURE_274 gives AMA one
> shared six-pattern catalog and Runtime-derived, fact-only `PatternTrace`
> without adding a scheduler, hidden Workflow, or second quality gate; the
> existing Sidecar remains the sole terminal-answer adjudicator. FEATURE_275
> follows ADR-059: F228 stays the only durable memory authority, while sparse
> post-event foreground intervention uses a closed prompt-safe candidate set
> and an optional in-process selector. The default path makes zero selector
> calls, and unmeasured task-effect improvement is not a release claim.
>
> **v0.7.77 shell/cache/terminal hardening addendum:** a host-selected shell is
> a serializable Session/Run execution contract, not an inference from the
> daemon's startup environment and not a version-manager-specific adapter.
> Resolution and command execution use the same explicit interpreter in the
> effective cwd; provider credentials are filtered before and after profile
> loading; cache identity is contract/cwd scoped; configured failures are
> fail-closed; absent configuration retains compatibility. Managed AMA Skills,
> MCP, and task context remain request-only across compaction. Terminal events,
> interrupt batches, pattern target Schema, and governed-memory evidence hashes
> are aligned with their public contracts without adding new authorities.
>
> **v0.7.75 stabilization addendum:** the published Runtime Worker now treats
> hidden Windows consoles as part of the non-interactive background-process
> contract. Memory/Git, provider CLI/ACP, LSP, clipboard, worktree, review,
> extension-command, checkpoint, and sandbox paths request `windowsHide`;
> explicit editor, terminal, and PTY paths remain interactive. This is a
> cross-cutting bug-fix invariant enforced by the bundle audit, not a new
> runtime abstraction or feature authority.
> The same patch keeps Sidecar verdict meaning and budget eligibility at the
> existing coding/Runtime boundary: optional post-completion offers are
> accepted, required clarification can remain blocked, and the blocked reason
> is preserved without adding a second terminal state machine.
>
> **v0.7.74 context/coordination addendum:** FEATURE_272 makes large compaction
> an always-on, full-eligible-prefix transaction with durable exact-history
> recovery. FEATURE_273 separates model mailbox waiting from Actor event
> telemetry, restores only explicitly pending root completions after restart,
> and keeps progress observable without making it a model wake signal. Active
> Runtime Runs also accept ordered user input at safe Runner boundaries.
> Release-candidate closure makes continue-most-recent a shared non-empty
> Session selection invariant across CLI/REPL/coding entry points and restores
> saved workspace identity before resumed execution. It also serializes
> per-Session Auto setting writes and gives the UI a configured engine projection
> while awaiting owner acknowledgement. Its historical sticky `Auto[RULES]`
> statement is superseded by ADR-069; current writes omit that engine.
>
> **v0.7.73 onboarding/Auto reliability addendum:** FEATURE_271 keeps first-run
> provider setup metadata-only and pre-Runtime, while the Runtime-owned Auto LLM
> contract validates effective model identity, bounds classifier input/output,
> exposes typed SDK settings and diagnostics, and upgrades only idle legacy
> daemons through monotonic capability negotiation.
>
> **v0.7.72 agent-control-plane addendum:** FEATURE_266 centralizes learned
> capability lifecycle, durable events, governance, and Runtime/REPL access in
> one agent-layer Learning Center. FEATURE_270 replaces parallel child-task
> authorities with one Runtime-owned Actor/Turn tree and bounded adaptive
> scheduler shared by native, Workflow-owned, and external Agent execution.
>
> **v0.7.72 permission/terminal addendum:** Runtime Auto Mode owns and reuses
> the session guardrail before permission escalation, persists LLM-to-rules
> fallback, and exposes plan exit only when a real host callback exists. The
> same release preserves event timestamps and makes bare resume selection and
> cancellation transfer terminal ownership deterministically.
>
> **v0.7.71 A2A durable-owner/admission correction:** normal RPC handling never
> dual-reads pre-realm task keys; a stopped operator may explicitly rekey exact
> known owners through the CLI or focused SDK migration. New records carry a
> key-scheme marker. Global capacity uses a synchronous pending reservation, so
> workspace/session/run preparation is outside any global asynchronous lock.
>
> **v0.7.71 provider/lifecycle addendum:** Kimi For Coding keeps
> `kimi-for-coding` stable while adding `k3-256k` and the 1,048,576-token `k3`
> tier over the upstream `k3` route with `thinking.effort`. External-Agent
> owner-plane close has one configurable 30-second default deadline, obsolete
> cleanup no longer occupies the registration mutation lane, and daemon
> auto-start owns and terminates abandoned startup children.
>
> **v0.7.76 Kimi Code catalog refresh:** after Kimi published `k3-256k` as an
> independent Model ID, the `kimi-code` alias defaults to it and sends it
> unchanged instead of rewriting it to `k3`. `kimi-for-coding` remains an
> explicit K2.7 Code route. K3 follows the documented `low` / `high` / `max`
> effort contract with `high` as default; the 256K route is image-capable and
> video-unsupported.
>
> **v0.7.71 packaged-Electron patch addendum:** SDK daemon auto-start uses a
> bootstrap-only Electron Node boundary, scrubs `ELECTRON_RUN_AS_NODE` before
> daemon and user child code loads, requires the default-enabled `RunAsNode`
> fuse, and keeps fuse-disabled hosts on ordinary Node/CLI plus attach-only mode.
>
> **v0.7.71 A2A authentication/activation addendum:** the released F267/F268
> boundary now uses config version 2 for outbound OAuth 2.0 Client Credentials,
> inbound RFC 9068 JWT Resource Server validation, and per-Agent desired-state
> activation. Card/RPC/token origins, authentication realms, durable route
> snapshots, registration owner/revision fences, daemon config-home ownership,
> admission ordering, and SSE resource ceilings fail closed. KodaX consumes
> tokens from an external Authorization Server; it does not issue or sign them.
>
> **v0.7.69 planned shared-daemon addendum:** FEATURE_269 extends the released
> F255 local daemon with atomic session observation/resync, durable operation
> receipts and revisions, transport-safe AskUser/permission resolution,
> run-scoped Space credential and Host Tool reverse bridges, explicit
> interrupted/unknown recovery, and one daemon/inline Coder owner fence with
> sticky rollback. Partner remains a private embedded Runtime. See ADR-054.
>
> **v0.7.68 governed-memory addendum:** FEATURE_260 keeps F228 as the sole
> long-term memory plane and adds an opt-in `/experimental-memory` SDK surface,
> zero-wait passive recall, deliberate read-only query, trace-only decision
> receipts, bounded outcome/review handling, and consult-before-write
> promotion. Exact scope and safety gates remain deterministic; runtime code,
> prompts, policy, and model weights are not self-modified.
>
> **v0.7.67 agent/session addendum:** FEATURE_258 adds the host-injected,
> protocol-neutral external-agent executor/catalog/task plane across Worker,
> Workflow, Embedded Runtime, and daemon surfaces. FEATURE_259 keeps the same
> orchestration layers while adding explicit tier intent, focused briefings,
> packet-scoped review, fresh verification, and route/cost telemetry. FEATURE_261
> adds searchable session resume, surface/cursor listing, provisional ACP
> sessions, and preview-first reversible cleanup.
>
> **v0.7.66 runtime addendum:** `@kodax-ai/kodax/runtime` is the ninth SDK
> subpath and exposes one sessions/runs/events/permissions/config/catalog
> contract in inline embedded, Worker-hosted embedded, and local-daemon forms.
> FEATURE_253-FEATURE_255 ship as one runtime migration release; the already
> implemented FEATURE_256 / FEATURE_257 Worker isolation work also ships in
> v0.7.66. Worker termination is a fault-isolation boundary, not an untrusted
> code sandbox (ADR-051).
>
> **v0.7.63 session-boundary addendum:** rewind audit entries are now typed as
> `rewind_marker` lineage entries. They remain visible in
> `loadFullTranscript().transcriptEntries` for host scrollback/audit, but they
> do not enter model-context message arrays. The public `/session` SDK subpath
> also exposes `compactSession`, and `startKodaX()` wrapper-generated handle IDs
> no longer override auto-resume/resume discovery or trigger the caller-ID
> missing-storage warning.
>
> **v0.7.79 conversation-history addendum:** raw transcript APIs remain an
> append-order physical audit. Ordinary chat recovery uses a separate
> `readConversationHistory()` / Runtime `sessions.conversation*` projection.
> It folds copies only from persisted provenance or a unique compaction-boundary
> lineage suffix, reports `resolved` / `partial` / `ambiguous`, and retains all
> candidates when evidence is insufficient. Immutable pages carry the same
> projection revision, while fork/rewind accept a physical boundary plus the
> captured source revision and fail closed if either is stale or missing. This
> avoids content-, timestamp-, and `turnId`-based guesses without changing the
> raw audit format. Conflicting or dangling provenance never authorizes a fold;
> diagnostic evidence is bounded separately from preserved conversation data.
> An inactive compaction epoch or non-leaf ancestor may be crossed only when a
> contiguous retained prefix has exact provenance and its complete parent path
> predates the compaction in strict append order; legacy content matching never
> receives that cross-epoch authority.
> A post-compaction fork keeps active context compact and carries only a proven
> provenance seed needed to reproduce the selected ordinary-history prefix.
>
> **v0.7.60 CAP-099 addendum:** SDK transcript entries now expose clone provenance (`logicalId` / `sourceEntryId`) so hosts can fold cloned or forked history without guessing from role, content, timestamp, or `[compacted]` placeholders. `loadFullTranscript()` remains raw append-order scrollback; it does not silently merge branches or hide compaction notices.

> **⚠️ Architecture state notice (2026-05-25)**: 早期 ADR (ADR-005/006/007/008 等) 描述 `FEATURE_061/062` Scout-first + Planner/Generator/Evaluator H2 chain 模型，已被 [**ADR-030 claudecode-shape Main Agent + Sidecar Verifier**](#adr-030-claudecode-shape-main-agent--sidecar-verifier-substrate-feature_184-v0745) (FEATURE_184 v0.7.42) 取代。
> 当前运行时架构：**V2 Worker 单循环 + Sidecar Verifier**。V1 chain (Scout/Planner/Generator/Evaluator) 已于 [ADR-030 §F193 cross-ref](#adr-030-claudecode-shape-main-agent--sidecar-verifier-substrate-feature_184-v0745) FEATURE_193 v0.7.43 全量退役；`emit_handoff` 工具已于 FEATURE_190 v0.7.43 删除。
> 早期 Scout-first ADR 保留以便 archive 查阅，不反映当前实现。
> **Current package / SDK state (2026-08-04 / v0.7.80)**: 源码 workspace 为 `llm / agent / coding / repl` 4 包；根 npm 包 `@kodax-ai/kodax` 暴露 12 个 SDK subpath（`/agent`、`/llm`、`/coding`、`/media`、`/repl`、`/skills`、`/mcp`、`/session`、`/runtime`、`/sandbox`、`/a2a`、`/experimental-memory`）；LLM registry 有 16 个内置 provider alias。当前 Runtime 事实包括 embedded inline、embedded Worker 与本机 daemon 三种 ownership/isolation 形态，以及 F269 的 authoritative shared Coder daemon：atomic observe/resync、durable operation、AskUser/permission transport、run-scoped credential/Host Tool bridge、crash outcome 与 daemon/inline owner fence。v0.7.79 已发布（tag `bbdc12c0`）；v0.7.80 development candidate 是 debug/patch 槽位（FEATURE_278/279/282/283/285 改期到 v0.7.85），增加 CLI `worker.configuredA2A`（Worker-hosted embedded Runtime 在 Worker owner 内装载 configured A2A plane，拒绝无法跨 Worker 边界的 configured MCP server/Extension，且像 daemon 一样对 run options 做传输净化）、结构化 `RunnerIterationLimitError` 与 500 次单次调用 panic fuse（idle-yield resume 重置计数，managed-task 生命周期仍无界）、以及 Issue 275 Auto permission 修复。F267 提供双向 A2A 1.0 edge，F268 将 MCP/A2A/Extension 拆入三个 user-level versioned file 并提供 last-known-good hot reload，F281 增加持久化、独立、默认拒绝的 private-address 与 non-loopback plaintext-HTTP 授权，并让 Worker-hosted Runtime 复用同一 configured A2A plane。F263 以 Memory-first、不可变项目 canary、规范记录门禁发现和 Learning Center 控制完成后台 Skill 学习；F276 完成不覆盖既有配置的首次 split-config setup；F277 将 Auto[LLM] 权限与可选 ASRT containment 解耦，并公开 `/sandbox` SDK。small-window 工具 schema 仍通过 `tool_search` / `tool_describe` / `tool_call` 渐进披露，最终目标工具只经过一次权限校验。
>
> 之前的执行模型注脚（v0.7.42 前）：
> 这组 ADR 反映 `FEATURE_061/062` 之后的执行模型：
> Scout-first、按证据升级 harness、skill-aware AMA。
> v0.7.35.1 (FEATURE_142) 修正 v0.7.24 FEATURE_082 包结构漂移，详见 ADR-001 / ADR-021。

---

## ADR-001: Keep the Layered Monorepo

**Status**: Accepted (updated 2026-05-24 after FEATURE_194 v0.7.43 — 9 → 4 packages 合并)

KodaX 保持分层 monorepo，包结构经 FEATURE_194 v0.7.43 整合后为 **4 包**（pre-F194 是 9 包；mcp / skills / tracing / session-lineage / repointel-protocol 5 个子包并入 agent / coding 后达到此结构 — 详 [ADR-036](#adr-036-package-consolidation--inline-5-single-consumer-subpackages-into-agent--coding-feature_194-v0743)）：

| 包 | 角色 | 说明 |
|---|---|---|
| `@kodax-ai/llm` | LLM 抽象 + provider 适配 | retry-after / cache markers / capability |
| `@kodax-ai/agent` | **通用 Agent 框架（智能体底座）+ 内联子树** | Agent / Runner / Handoff / Guardrail / Admission / Messaging / Orchestration / Memory / Team / Scratchpad / Construction / Runtime middleware + `session-lineage/` (持久化 + Lineage + Compaction，v0.7.35.1 split / v0.7.43 inline) + `capabilities/{mcp,skills}/` (MCP progressive disclosure + zero-dep skill packs，v0.7.43 inline) + `tracing/` (Trace/Span/Processor，可对接 OpenTelemetry/Langfuse，v0.7.43 inline) |
| `@kodax-ai/coding` | **Coding agent 实例 + coding-specific 资产** | Coding tools / role prompts / H2 task-engine / coding-preset / repo-intelligence (含 `protocol.ts` 内联，v0.7.43) |
| `@kodax-ai/repl` | Ink TUI | — |

Subpaths 用于外部 SDK 消费者（保持公开 API 稳定）：`@kodax-ai/agent/session-lineage`、`@kodax-ai/agent/capabilities/mcp`、`@kodax-ai/agent/capabilities/skills`、`@kodax-ai/agent/capabilities/skills/shared/yaml`、`@kodax-ai/agent/tracing`。

Reasoning:

- 包名 = 内容承诺：`@kodax-ai/agent` 是通用 agent 平台 + 配套能力承诺集合，`@kodax-ai/coding` 是 coding-specific 实例
- `@kodax-ai/agent` 不依赖 `@kodax-ai/coding`、不依赖 `@kodax-ai/repl` 就能跑一个 agent
- 未来 `@kodax-ai/data-analysis-agent` / `@kodax-ai/ops-agent` 等按 `@kodax-ai/coding` 模式独立成包，统一依赖 `@kodax-ai/agent`
- task engine 的增强应建立在现有层次之上，而不是把层全部揉平
- 详细包归属规则见 ADR-021；包合并决策见 ADR-036

**v0.7.35.1 之前（FEATURE_082 设计）**：曾包含 `@kodax/core`（含 Layer A primitives + 后续漂入的 runtime）和**设计但从未创建**的 `@kodax/capabilities`。v0.7.35.1 (FEATURE_142) 把 `@kodax/core` 30 文件全部并入 `@kodax-ai/agent`，并撤销 `@kodax/capabilities` 死设计，理由见 [v0.7.35.1 设计稿](features/v0.7.35.1.md) §FEATURE_142。

---

## ADR-002: KodaX Becomes a Task Engine

**Status**: Accepted

KodaX 的一等抽象是 `task`，不是旧的 `Project Mode`。

Consequence:

- `/project` 变成 control surface
- task contract / evidence / verdict 成为统一事实面

---

## ADR-003: Single-Agent First, Harness On Demand

**Status**: Accepted

系统默认从单 agent 语义出发，仅在证据表明必要时升级到 AMA harness。

核心执行形态：

- `SA`: single-agent direct
- `AMA-H0`: direct
- `AMA-H1`: checked-direct
- `AMA-H2`: coordinated

Reasoning:

- 简单任务不应先经历多角色 ceremony。
- 用户应当感觉系统“先试着直接做，再在需要时变强”。

---

## ADR-004: Remove `H3_MULTI_WORKER` from the Default Runtime

**Status**: Accepted

默认 runtime 不再保留 `H3_MULTI_WORKER`。

Reasoning:

- 缺乏清晰收益边界
- 容易带来角色膨胀、token 浪费、流式展示混乱

Consequence:

- AMA 只保留 `H0 / H1 / H2`
- 如未来重新引入并行执行，应作为新的受控设计，而不是历史残留

---

## ADR-005: `Scout` Is Pre-Harness Entry, Not a Long-Lived H2 Role

**Status**: Accepted (updated after FEATURE_061)

`Scout` 是 AMA 的唯一入口，承担 pre-harness 判断和 H0 直接执行。不进入 H2 主 graph。

FEATURE_061 扩展了 Scout 的能力：

- Scout 是所有 AMA 请求的第一站（无预路由层）
- H0 时 Scout 可直接完成任务（Scout-complete H0）
- Scout 升级到 H1/H2 时保留已有上下文（context continuation）
- 每个角色（含 Scout）可通过 `runOrchestration` 拉 subagent 并行

Reasoning:

- 避免 H2 角色图再次膨胀
- 保持 `Planner -> Generator <-> Evaluator` 作为唯一完整 harness 骨架
- Scout-complete H0 消除 scout-then-handoff 往返

---

## ADR-006: H2 Uses `Planner -> Generator <-> Evaluator`

**Status**: Accepted

H2 的唯一完整骨架是：

```text
Planner -> Generator <-> Evaluator
```

Consequence:

- `Planner` 负责 contract
- `Generator` 负责 deep evidence / execution
- `Evaluator` 负责 targeted spot-check / verdict

`Lead`、默认 `Admission`、`Contract Reviewer` 不再是主骨架角色。

---

## ADR-007: Skills Stay as Invocation Playbooks, Adapted via `skill-map`

**Status**: Accepted

skill 仍然是 invocation/playbook，而不是新的多角色协议。

当 skill 进入 AMA 时：

- `Scout` 读取完整 expanded skill
- `Scout` 生成 `skill-map`
- `Planner / Generator / Evaluator` 各自读取不同层次的 skill 视图

Reasoning:

- 保留 skill 的智能性
- 避免 raw skill workflow 平铺污染所有角色

Invocation boundary clarification (2026-08-21):

- model invocation and explicit user/SDK invocation are separate sources;
- every enabled Skill is explicitly invocable, while
  `disable-model-invocation` controls only model catalog disclosure and the
  model `skill` tool;
- explicit `/<name>` and `/skill:<name>` tokens may occur at the query head or
  in the middle, with following text passed as arguments;
- Workflow/child reuse requires the host-owned structured `skillInvocation`
  record. Model-authored slash text or copied `<skill>` text is not provenance
  and remains subject to the model-tool gate;
- the expanded Skill body is injected exactly once, while the original user
  request and arguments remain user content.

---

## ADR-008: Evidence, Not Self-Report, Defines Completion

**Status**: Accepted

完成必须由 evidence + verdict 决定，而不是执行者自报完成。

Consequence:

- `Planner` 交 contract
- `Generator` 交 handoff
- `Evaluator` 交 verdict
- 缺 block 不得推进下游

---

## ADR-009: Work Is the Primary User-Visible Budget Signal

**Status**: Accepted

用户可见的主预算语义是 `Work used/total`。

`Round` 仅在真实额外 pass 存在时出现。

Reasoning:

- 用户需要理解成本，但不应暴露底层 worker iter 噪音
- `Iter x/y` 对 AMA 用户不可解释

---

## ADR-010: Evaluator’s Internal Review Must Not Leak into the Public Answer

**Status**: Accepted

Evaluator 可以在内部评估 Generator handoff，但这种元评估不应出现在用户最终答案里。

Consequence:

- 内部判断写入 verdict / transcript
- 用户答案直接面向用户交付结果

---

## ADR-011: `/project` Remains a Transitional Control Surface

**Status**: Accepted

`/project` 继续存在，但不再是主产品抽象。

它负责：

- inspection
- resume / pause / verify
- artifact browsing

---

## ADR-012: `Project` and `SA / AMA` Are Orthogonal Dimensions

**Status**: Accepted; the user-facing SA/AMA switch is superseded by
[ADR-072](#adr-072-work-modes-and-the-model-facing-tool-contract). CLI and REPL
use AMA. SA was then retired from every caller (see "SA mode is retired from every
caller", 2026-11-18); only Runs that already captured the direct engine keep it.

`Project` 描述任务语境，`SA / AMA` 描述执行拓扑；二者可以合法组合。

Consequence:

- `Project + AMA` 继续使用完整 managed-task 语义
- `Project + SA` 是 first-class path，不是降级或非法路径
- `Project + SA` 不进入 managed-task graph，但会写 lightweight direct-run record 以支撑 status / summary / next-step continuity

---

## ADR-013: Non-Generator Roles Share Distilled Same-Role Summaries

**Status**: Accepted

`Scout`、`Planner`、`Evaluator` 保持 `reset-handoff`，但跨轮显式共享 distilled same-role summary。

Reasoning:

- 这些角色需要跨轮连续性，但不应恢复完整私有历史
- summary 注入比隐式依赖 artifacts 更稳定、更可控
- `Generator` 继续作为主要深度上下文消费者

---

## ADR-014: `H0_DIRECT` Means Single-Agent Finish

**Status**: Accepted

`H0` 的核心不是“完全没有判断阶段”，而是“最终没有多 agent handoff”。

Consequence:

- `H0` 允许两种合法形态：
  - `Direct H0`
  - `Scout-complete H0`
- 如果 `Scout` 判定 `H0_DIRECT` 且证据已足够，则由 `Scout` 直接给最终用户答案
- 不允许 `Scout` 判定 `H0` 后再 handoff 给第二个 direct agent

---

## ADR-015: Read-Only and Docs-Only Work Are Capped Below `H2`

**Status**: Accepted

`read-only` 与 `docs-only` 任务永远不进入 `H2`。

Consequence:

- 这类任务默认停留在 `H0`
- 只有用户明确要求 `double-check`、`second pass`、`更强审查` 或等价意图时，才允许进入 `H1`
- `reviewScale`、repo 规模、diff 大小、模块数量只影响 evidence strategy，不得单独抬高 harness

---

## ADR-016: `H1` Is Lightweight Checked-Direct, Not Mini-`H2`

**Status**: Accepted

`H1` 的设计目标是“轻快但有轻度质量保障”，而不是缩小版的 coordinated harness。

Consequence:

- `H1` 固定为 `Generator + 轻量 Evaluator`
- 无 `Planner`
- 无 contract negotiation
- 无默认多轮 refine
- `Scout` 进入 `H1` 后立即停手，只交付中等丰富、严格受限的 cheap-facts handoff
- `Evaluator` 只检查：
  - 是否对题
  - 是否漏项
  - 关键 claim 是否有证据
  - 是否明显过度自信
- `read-only/docs-only` 的 `H1` 最多只允许一次短 revise；失败后返回 `best-effort + limits`，不升级到 `H2`

---

## ADR-017: `--team` Is Not a Product Mode

**Status**: Accepted

`--team` 不再是主产品故事的一部分。

如果保留兼容入口，也只应视为 deprecated plumbing。

---

## ADR-018: Scout-First AMA Entry (FEATURE_061)

**Status**: Accepted

所有 AMA 请求由 Scout 作为唯一入口，不再有预路由 LLM 调用或 harness guardrail 层。

Consequence:

- Intent Gate 直接进 Scout，无 `routeTaskWithLLM` 预判
- `shouldBypassScoutForManagedH0` 已删除
- 预路由 harness floor 已删除（`resolveManagedHarnessGuardrail`）
- 3 个 Tactical Flow 被角色级 subagent 替代

Reasoning:

- 预路由消耗额外 LLM 调用但准确率不高
- Scout 已有足够信息在内部判断 H0/H1/H2
- 减少 ~3200 行代码

---

## ADR-019: Immutable Budget Model (FEATURE_062)

**Status**: Accepted

AMA budget 从 10 字段 + 14 函数简化为 `{ cap, used }` + 4 个纯函数。

Consequence:

- Budget zone、reserve logic、iter limits 全部移除
- convergence signal 内联到 `buildWorkerRunOptions`
- Budget 判断变为 `used/cap` 纯比较

Reasoning:

- 旧模型复杂度远超实际需要
- 新模型更 immutable、更可测试、更 LLM-friendly

---

## ADR-020: Unified Agent Execution Substrate (FEATURE_100, v0.7.29)

**Status**: Accepted

KodaX 的 SA 与 AMA 用户切换曾是永久产品决策（ADR-003 / ADR-012；用户切换已由 ADR-072 退役），但**实现层不再保留两套独立的 agent 执行路径**。所有 agent 调用 —— SA 直达、AMA 的 Scout/Planner/Generator/Evaluator、subagent fan-out —— 都通过同一个 Runner 帧、同一个 executor、同一套 Layer-A primitives 执行。

核心区分：

- **Layer A — substrate（共享）**：provider loop、tool dispatch、history 管理、microcompact、edit recovery、extension runtime、ToolGuardrail runtime、reasoning resolution、trace+span、session snapshot、cost tracking。所有 agent 共享，不绑定 mode。
- **Layer B — Agent declaration（多份）**：role name、system prompt、handoff config、reasoning profile、tool slice、opt-in middleware（如 auto-reroute、mutation reflection）。这是 mode 之间的全部差异。
  - SA topology = `Runner.run(defaultCodingAgent, prompt, ctx)`
  - AMA topology = `Runner.run(scoutAgent, prompt, ctx)`（Scout 自带 handoff 链）
- **dispatcher（薄层）**：`task-engine.ts` 仅按 `agentMode` 选择喂哪份 declaration，body 不分叉。

Reasoning:

- 产品对等不蕴含实现分叉。v0.7.27 commit `5cf161c` "SA and AMA are parallel, not legacy" 描述用户视角的对等；把它误读为"实现必须双轨"是 v0.7.23 Option Y 之后逐版本漂移的结果，不是经过审议的设计。
- 历史漂移：v0.7.23 FEATURE_080 把 SA body 重写到 Runner 的工作显式 punt 给 FEATURE_084；v0.7.26 FEATURE_084 只重写了 Scout/Generator/Evaluator，SA body 未动；之后无 ADR 记录该 punt 失效。本 ADR 关闭这个漂移。
- `runner-driven.ts` 的 13 处 "legacy parity restore" 注释是反向实证：FEATURE_084 当时让 AMA 路径绕开 `runKodaX`，结果陆续发现 `onSessionStart` / repoIntelligence / multimodal / `cleanupIncompleteToolCalls` / `saveSessionSnapshot` / cost tracker 等一批 SA body 已具备的能力在 AMA 缺失，靠补丁回填。统一底座之后这类失踪能力的发生条件消失。
- 路线图依赖：FEATURE_078（v0.7.30）/ FEATURE_089（v0.7.31）/ FEATURE_090（v0.7.32）/ FEATURE_092（v0.7.33）/ FEATURE_094（v0.7.42）都假设 reasoning profile / `Runner.run` 调用 / Runner-level guardrail 在两种 mode 下均可用。沿用双底座会让每个 feature 都重复一次"SA 端再接一遍"。
- 参照项目（pi-mono、openai-agents-python）均为单实现路径；KodaX 没有偏离它们的合理理由。

Consequence:

- `agent.ts` 的 `runKodaX` 不再是独立 SA 入口；其能力按 substrate / declaration 两类拆解到 `agent-runtime/` 与 `defaultCodingAgent`。
- `task-engine.ts` 的 SA / AMA 分支只挑 Agent declaration，不挑 executor。
- v0.7.23 FEATURE_080 引入的 "Option Y" preset dispatcher facade 升级为真实 Runner 帧入口，shim 删除。
- 未来新角色（如 FEATURE_089 生成的 Agent）天然在两种 mode 下都可调用，不需要 mode-specific wiring。
- ADR-003 / ADR-014 的语义不变；ADR-012（Project / SA / AMA 正交）的 SA / AMA 维度从"两种执行路径"重新定义为"两种 Agent topology 选择"。

Migration:

- 实施于 v0.7.29 FEATURE_100，单一 feature 占整版本。
- 直接切换，无 legacy flag。通过 capability inventory + golden-trace test suite + capability contract tests + dispatch eval baseline + reverse audit 五重保险保证零回归，详见 `docs/features/v0.7.29.md`。
- 原计划 v0.7.29 的 FEATURE_078 (Role-Aware Reasoning Profiles) 顺延到 v0.7.30，与 FEATURE_057 Track F 共版（工作面不交叉）。下游版本（089/090/092/094）保持原位。

---

## ADR-021: Agent Framework Boundary（@kodax-ai/agent vs @kodax-ai/coding）

**Status**: Accepted (FEATURE_142 v0.7.35.1)

KodaX 包结构按"包名 = 内容承诺"原则严格执行。`@kodax-ai/agent` 是**通用 Agent 框架（智能体底座）**，`@kodax-ai/coding` 是 **coding-specific** 实例。两者不可互相侵入，下面是判断规则。

### 落 `@kodax-ai/agent` 的内容（通用 agent 平台原语）

| 类别 | 子目录 | 例子 |
|---|---|---|
| Agent primitives | `primitives/` | Agent / Runner / Handoff / Guardrail / Session interface |
| Admission contract | `admission/` | Admission pipeline + 7 quality invariants（FEATURE_101） |
| Messaging | `messaging/` | 2-tier priority queue + agentId routing（FEATURE_115） |
| Orchestration | `orchestration/` | Pattern B dispatch / child-task registry / idle-yield 状态机（detectIdleYield + waitForWakeEvent + composeIdleYieldUserMessage）/ Runner.runWithIdleYield 包装 / SendMessage router / TaskStop / Peer router（FEATURE_119/120/123/128/155 — v0.7.39 FEATURE_120 Step 0 完成包归属迁移） |
| ~~Scratchpad~~ | ~~`scratchpad/`~~ | ~~去耦合大输出通道（FEATURE_121）~~ — **2026-05-12 取消**：FEATURE_121 v0.7.40 rescoped 为 "Envelope Spillover Gap-Fix"（复用 `@kodax-ai/coding/tools/tool-result-policy.ts` 现有 spillover 体系 + `@kodax-ai/agent/orchestration/idle-yield.ts` 加聚合 cap），**不新建 `scratchpad/` 子目录、不引入新工具**。详见 [features/v0.7.40.md](features/v0.7.40.md#feature_121-envelope-spillover-gap-fix--child-task-summary-接入-tool-result-policy) |
| Memory | `memory/` | 4-type taxonomy + scope resolver（FEATURE_124） |
| Team | `team/` | Multi-instance state broadcast + system-prompt injection（FEATURE_125） |
| Construction | `construction/` | Self-Construction runtime / agent-resolver / sandbox-runner（FEATURE_087/088/089/090/101） |
| Runtime middleware | `runtime-middleware/` | 通用 substrate middleware（compaction-trigger / max-tokens-continuation / permission-gate 接口层） |
| Tokenizer | `tokenizer.ts` | O(n) multilingual/dense-data estimate; Provider usage remains authoritative |

**判定规则**：任何"非 coding agent 也需要"的 agent 平台能力 → `@kodax-ai/agent`。

### 落 `@kodax-ai/coding` 的内容（coding-specific）

| 类别 | 子目录 | 例子 |
|---|---|---|
| Coding tools | `tools/` | Read / Write / Edit / MultiEdit / Bash / Grep / Glob / WebFetch / WebSearch / SemanticLookup / RepoOverview |
| Tool wrappers for agent platform tools | `tools/` | dispatch_child_task / send_message / task_stop / list_agents / todo_update（**工具壳留 coding，调 agent 端原语**；tool 描述文本含 coding-specific prompt）—— FEATURE_121 v0.7.40 rescope 后无 `write_scratchpad` / `read_scratchpad`（envelope spillover 由 framework 自动处理，Worker 直接用 Read 工具读 spill 文件） |
| Coding role prompts | `prompts/` / `agents/*-role-prompt.ts` | Worker / Scout / Planner / Generator / Evaluator role prompts |
| H2 task-engine 状态机 | `task-engine/` | managed-task / runner-driven / role-prompt builder（coding AMA-specific） |
| Coding agent 实例 | `agents/` | defaultCodingAgent / scoutAgent / generatorAgent / evaluatorAgent |
| Coding-specific middleware | `agent-runtime/` | tool-dispatch / prompt-content / assistant-message-builder / per-turn-reasoning |
| Coding preset | `coding-preset.ts` | DEFAULT_CODING_INSTRUCTIONS + tool slice 装配 |
| Repo intelligence | `repo-intelligence/` | Coding-specific 仓库结构理解 |
| Coding-side provider wiring | `providers/` | Coding 端的 wire-level provider 配置 |
| File-mutation safety net | `multi-instance/` | content-hash-cache / active-file-warning（绑 Edit / Read tool 实现） |

**判定规则**：任何"只对 coding agent 有意义"的内容 → `@kodax-ai/coding`。

### Tool wrapper 的双层模式

通用 agent 平台工具（dispatch_child_task / send_message / task_stop / list_agents 等）使用**双层模式**：

- **底层 primitive** 在 `@kodax-ai/agent/<domain>/`：路由 / 队列 / 注册表 / 协议（不含 prompt）
- **工具壳** 在 `@kodax-ai/coding/tools/`：tool schema + handler 调底层 primitive；tool description 含 coding-specific prompt（如 "use this when reviewing a coding PR"）

理由：tool description 是 prompt 工程的一部分，含 coding 偏置；底层路由 / 队列等机制对所有 agent 通用。未来真有 ≥3 个非 coding agent 包后，可以再抽 `@kodax-ai/agent/tools/` 通用工具壳层。当前 1 个 consumer，按 KodaX 哲学不预先抽。

### 何时考虑再开 `@kodax/core`（types-only 子包）

撤销 `@kodax/core`（v0.7.35.1）后，未来 **当且仅当**下面三条**至少一条**成立时，才考虑从 `@kodax-ai/agent` 拆出 `@kodax/core` types-only 子包：

1. 出现 ≥3 个 type-only declaration 消费者（例如 IDE 插件 typecheck 用户的 agent manifest 但不跑）
2. 出现真实跨包横切设施需求（例如 errors 类被 `@kodax-ai/llm` / `@kodax-ai/agent` / `@kodax-ai/coding` 都需要统一 shape）
3. 出现 ≥3 个非 coding agent 包（`@kodax-ai/data-analysis-agent` / `@kodax-ai/ops-agent` / 等），它们之间需要共享 Layer A types 但不互相依赖

**严禁预先开包**。FEATURE_082 v0.7.24 在 1 个 consumer 时强行建立 4 层模型（`ai → core → capabilities → coding`），导致 `@kodax/capabilities` 成为死设计 + `@kodax/core` 名实倒挂——这是 KodaX `NEVER add abstractions until 3+ concrete use cases` 哲学违反的实证后果，本 ADR 写明以避免重蹈。

### 撤销的 `@kodax/capabilities` 死设计

FEATURE_082 v0.7.24 设计稿曾把 `@kodax/capabilities` 作为 Layer B 组合能力包列入新包清单和依赖图，并约定 FEATURE_084 v0.7.26 把 Scout/Evaluator/Generator 落入此包。但：

- `packages/capabilities/` **从未被创建**
- FEATURE_084 真要落 Scout/Evaluator/Generator 时绕开它，直接放 `coding/src/agents/`
- 事后回看：Scout/Evaluator/Generator 是 coding AMA H2 实例，本来就该在 coding——"通用 capabilities"是预先抽象

v0.7.35.1 (FEATURE_142) 正式从 ADR / 文档清理 `@kodax/capabilities`，**永久撤销**。未来如真出现"通用能力包"需求（满足 ADR-021 §"何时考虑再开 core"的 3 条之一），可以新设包，不复用 `capabilities` 名字（避免与历史死设计混淆）。

---

## ADR-022: npm Distribution — Single Bundle, Not Multi-Package (FEATURE_150, v0.7.37)

**Status**: Accepted (2026-05-08)

**TL;DR**：源码层保持 9 子包 + 1 root 的分层 monorepo（ADR-001 不变），npm 发布层从"10 个独立包"切到"**1 个 bundle 包 `@kodax-ai/cli`**"。

### 背景

FEATURE_147 (v0.7.37) 完成了 `@kodax/*` → `@kodax-ai/*` scope 重命名，并首次把 9 个子包 + 1 个 root 共 10 个包发布到 npm 公网 registry。发布后立即暴露三个 P0 类问题：

1. **`@kodax-ai/coding` 漏声明 4 个 runtime deps**（`typescript` / `tsx` / `iconv-lite` / `glob`）。Dev 环境靠 monorepo root hoisting 隐藏；终端用户 `npx @kodax-ai/cli` 第一次 `import 'typescript'` 直接 `ERR_MODULE_NOT_FOUND`。
2. **`@kodax-ai/repl` 漏声明 26 个 vendored Ink fork transitive deps**（`yoga-layout` / `react-reconciler` / `ws` / `scheduler` / 等等）。Vendored fork 模式下原 Ink 包的 transitive deps 没人替我们装。
3. **`@kodax-ai/skills` 6 个 helper script 残留旧 scope 引用 `@kodax-ai/coding`**。即使改成 `@kodax-ai/coding`，bundle 模式下该包不再发布到 npm，仍然解析不到。

### 决策

放弃 multi-package 发布模型，改用 esbuild bundle root entry 成单文件，9 个子包**不再发布到 npm**。

### Reasoning

1. **没有真实 SDK 用户**。CLAUDE.md 写过 "every package is independently usable"，但这是架构愿景，不是用户量验证。真实使用形态是 `kodax` 命令；零证据表明有人 `npm install @kodax-ai/coding` 单独消费。
2. **SDK 集成方有标准替代路径**。想做基于 KodaX 的产品的开发者，`git clone + npm link / file: 协议 + esbuild bundle 自己的产品` 是成熟工程做法。这条路径**不依赖** KodaX 在 npm 上发子包，但必须遵守对应副本的许可：0.7.70 及之后的官方分发适用 KAI-FCL 或配套客户条款，商业或托管用途需要 KodaX-AI 授权；此前已按 Apache-2.0 分发的特定副本保留原授权。
3. **bug class 整体消除**。Multi-package 模式下"vendored fork transitive deps 漏声明"这类 bug 是发版 9 包都要重新校验一遍的脆弱面。Bundle 模式下 esbuild 自动跟踪 transitive imports，整个 bug class 不再可能触发。
4. **维护成本下降一个量级**。一个 `package.json` 取代 10 个；一个 version 号取代 10 个；一次 `npm publish` 取代 10 次（外加 root 的临时 rewrite 脚本）。
5. **"独立可用"愿景通过源码可读 + license + monorepo 结构保留**。使用方式从"装 npm 包"变成"读源码 + bundle 自己用"，这正是 SDK 集成方实际在做的事。

### Consequences

**保留不变**：
- `packages/{ai,agent,coding,mcp,repl,repointel-protocol,session-lineage,skills,tracing}/` 9 个子包目录、各自 `package.json`、各自 `src/` / `dist/` 编译产物 → 全部不变（源码层"每个包独立可用"承诺）
- ADR-001 / ADR-021 的 layered monorepo 设计不变
- npm workspace 内部 `*` 协议 deps 不变
- dev 命令 `npm run dev` / `npm run build` / `npm run test` 不变

**改变**：
- npm registry 上只有 `@kodax-ai/cli@<version>`（root），9 个 `@kodax-ai/{llm,agent,...}` 不再发布
- root `package.json#dependencies` 合并所有 9 子包的真第三方 deps（约 35 个第三方包），删除所有 internal `@kodax-ai/*` workspace deps
- `scripts/release-npm.mjs` + `scripts/publish-root-cli.mjs` 删除，替换为 `scripts/release.mjs`（单包发布）
- 新增 `scripts/build-bundle.mjs` —— esbuild 三个 entry：
  - `src/kodax_cli.ts` → `dist/kodax_cli.js`（CLI bin 入口）
  - `src/index.ts` → `dist/index.js`（SDK 入口；服务于 KodaX 自己的 builtin helper scripts，顺带开放给路径 B 集成方）
  - 静态复制 `packages/skills/dist/builtin/` → `dist/builtin/`（LLM 通过 skill 触发的资源；目录名必须是 `builtin` 而非 `builtin-skills`，因为 `@kodax-ai/skills` 通过 `path.join(__dirname, 'builtin')` 解析）

**对 SDK 集成方影响**：
- 路径 A（推荐）—— `git clone + npm link + bundle 自己产品`：完全不受影响
- 路径 B（顺带支持）—— `npm install @kodax-ai/cli` 后 `import { runKodaX } from '@kodax-ai/cli'`：可用，但绑定 cli version cadence
- 旧 multi-package install（`npm install @kodax-ai/coding`）—— 不再支持；CHANGELOG / migration notes 注明引导

### 替代方案讨论

**A. 修 deps republish multi-package**：保留 10 包模式，把漏的 30 个 deps 修齐重发。被否：长期看 vendored fork transitive deps 漏声明的 bug class 仍在；维护成本不变；不解决"无 SDK 用户但发 10 包"的根本不对称。

**C. 混合（保留 `@kodax-ai/llm` `@kodax-ai/agent` 独立发，其他 bundle）**：被否：当前没有任何证据这两个包有独立 SDK 价值；混合模式同时承担两套发版工程的复杂度。

### 与 ADR-001 / ADR-021 的关系

源码层分层（ADR-001 / ADR-021）**完全不变**：9 个子包仍然是层次清晰的分层模型，layer independence 仍是 review 必须坚守的不变量。变化只在**发布层**：从"层次直接映射到 npm package 列表"改成"层次保持源码可读但发布物聚合为单包"。

### 触发回退的条件

未来当且仅当下面**同时**两条成立时，才考虑回到 multi-package 发布模式：

1. 出现 ≥3 个真实独立 SDK 消费者（不是 KodaX 自己的 monorepo 内部消费），且他们明确反馈"装单包绑 cli version 不可接受"
2. 至少 2 个子包出现独立的 release cadence 需求（即 cli 不发版的同时这些子包要发新 version）

仅 1 条满足不足以回滚 —— 单 SDK 用户可以通过路径 A（git clone + bundle）解决。

### Addendum (v0.7.39, 2026-05-11) — 包名更正 `@kodax-ai/cli` → `@kodax-ai/kodax-cli`

> **Status (2026-05-12)**: 本 addendum 描述的中间状态 `@kodax-ai/kodax-cli` 已被 **ADR-024** 取代为 `@kodax-ai/kodax`。v0.7.38 在 npm 上确实双发了 `@kodax-ai/kodax-cli@0.7.38`（作为 `@kodax-ai/cli@0.7.38` 同代码 dual-publish），但 v0.7.39 起的正式发布物名称是 `@kodax-ai/kodax`（无 `-cli` 后缀）。保留下文记录决策演变历史。

v0.7.37/v0.7.38 在 npm 上的包名是 `@kodax-ai/cli`。命名时跟随了 SDK 范式（`@org/cli` 形态名），但实践证明这与 KodaX 作为**产品**的定位不匹配——业界主流是把 npm 包名直接对齐产品名（`@anthropic-ai/claude-code`、`aider-chat` 等）。v0.7.38 刚发完正式版本（之前只有 0.0.1 占位包），用户量极小，是改名最佳窗口期。

**决定**：v0.7.39 起改名为 `@kodax-ai/kodax-cli`。
- 保留 `@kodax-ai` scope（未来加 `@kodax-ai/sdk` 等独立子包仍有命名空间）
- 包名第二段直接 = 产品名 `kodax`，对齐业界主流
- 保留 `-cli` 后缀明确这是 CLI 工具的发布形态

**Migration**：
- `scripts/release.mjs` 改 `pkg.name = '@kodax-ai/kodax-cli'`
- 所有 forward-going 文档（HLD、README、ADR-022 本段、release.mjs banner、build-bundle banner、skill-creator/utils.js Strategy 3）一次性更新
- 历史记录（CHANGELOG v0.7.37/v0.7.38 entries、docs/features/v0.7.37.md、docs/FEATURE_LIST.md）保留原 `@kodax-ai/cli` 字样，作为命名历史的真实记录
- v0.7.39 发布后对 `@kodax-ai/cli@*` 执行 `npm deprecate "Package renamed to @kodax-ai/kodax-cli. Run: npm install -g @kodax-ai/kodax-cli"`
- `skill-creator/scripts/utils.js` 保留 `import('@kodax-ai/cli')` 作为 Strategy 4 兜底（向后兼容 v0.7.37/v0.7.38 已安装用户）；deprecation 窗口过后再移除

**不改的部分**：
- `packages/*/package.json` 里 `@kodax-ai/{ai,agent,coding,mcp,repl,...}` 子包名**不动**——它们本来就不发到 npm（bundle 模式），仅作 workspace 内部 alias。这次改名只针对 root 发布物。
- bin 命令 `kodax` 不动（安装后用户跑的命令仍是 `kodax`）。

---

## ADR-023: Bash Command Parsing — Regex → AST Migration (FEATURE_152, v0.7.38)

**Status**: Proposed (2026-05-09)

**TL;DR**：`packages/repl/src/permission/permission.ts` 里 `isBashReadCommand` / `isBashWriteCommand` / `extractPathsFromCommand` / `collectBashWriteTargets` 从手写 regex 拼凑迁移到基于 **`shell-quote`（pure JS POSIX shell parser）** 的 AST 解析。**不**引入 tree-sitter（CC 用作 primary path）—— shell-quote 单独覆盖 99% 场景，且 KodaX "极致轻量化" 哲学不接受 WASM 二进制膨胀。Issue 129 (v0.7.38) 临时 strip-then-classify hack 在迁移落地的同一 commit 内一次性删除（**不并行**两套实现）。

### 背景

当前 [permission.ts](../packages/repl/src/permission/permission.ts) 用 4 个 regex 常量加手写字符串切分判定 bash 命令是只读还是写：

- `BASH_REDIRECTION_WRITE_PATTERN = /(^|[^<])>>?(?=\s*\S)/`
- `BASH_WRITE_COMMAND_REGEXES`（按 `BASH_WRITE_COMMANDS` set 动态生成）
- `BASH_WRITE_SUBCOMMAND_PATTERNS`（PowerShell cmdlet 关键字）
- `baseIllegalSyntax = /[<>;`]|\$\(|(?<!&)&(?!&)|\|\|/`（在 `isBashReadCommand` 内）

这套设计在 KodaX 早期（v0.3.x）足够用，但近期暴露了三类系统性问题：

**问题 A — 假阳性导致 LLM 分类器被 short-circuit**（已有 [Issue 129](KNOWN_ISSUES.md#129) 实例）：
- `2>NUL` (Windows) / `2>/dev/null` (POSIX) stderr 丢弃被当成写文件 → [tool-confirmation.ts:94](../packages/repl/src/common/tool-confirmation.ts#L94) 把 Intent 标成 "Modify files"
- 配合 [executor.ts:236-247](../packages/repl/src/permission/executor.ts#L236-L247) 出项目 `cd` 的硬规则，auto 模式下 FEATURE_092 (v0.7.33) 的 LLM 分类器没机会发言

**问题 B — Windows / 复合命令族覆盖不全**：
- `findstr` / `fc` / `where`（Windows 原生工具）原本不在 `BASH_SAFE_READ_COMMANDS`
- 管道 `|` 一票否决（已有 `&&` 拆分，但没扩展到 `|`）
- heredoc / line-continuation / 命令替换嵌套等 attack vector 不受 regex 检查（CC 在 [commands.ts:120-160](C:\Works\claudecode\src\utils\bash\commands.ts#L120-L160) 有大段安全注释专门处理）

**问题 C — 维护成本随场景膨胀**：
- Issue 129 已通过 strip-then-classify pre-pass（`NULL_DEVICE_REDIRECT_PATTERN` 在 regex 之前先擦掉 fd-redirect）解决，但每次发现新的"语法上读、regex 误判写"场景都要再加一个 strip。技术债在累积。

参考实现：Claude Code 在 [`utils/bash/commands.ts`](C:\Works\claudecode\src\utils\bash\commands.ts) (1339 行) 用 **tree-sitter 作为 primary**（精度 + 性能）+ **shell-quote 作为兜底**（覆盖 tree-sitter 不可用环境）。Tree-sitter 路径需要 WASM binary（`tree-sitter-bash.wasm` ~500KB）+ async 初始化；shell-quote 是 pure JS、同步 API、~12KB。

### 决策

KodaX 跳过 tree-sitter，直接用 shell-quote 作为唯一 AST 后端。新增内部模块 [`packages/repl/src/permission/bash-ast.ts`](../packages/coding/src/permissions/bash-ast.ts)，对外只暴露既有公开签名（`isBashReadCommand` / `isBashWriteCommand` / `extractPathsFromCommand` / `collectBashWriteTargets`），调用方零改动。

### Reasoning

1. **极致轻量化哲学**（[CLAUDE.md](../CLAUDE.md) 核心原则之一）：tree-sitter + WASM ~500KB 进单文件二进制不可接受。shell-quote 12KB pure JS 可接受。
2. **shell-quote 已被 CC 验证覆盖 99% 场景**：CC 把它当 fallback 全功能路径，不是降级路径——任何 tree-sitter 不在的场景，shell-quote 同样产出正确决策。
3. **同步 API 保持**：现有 `isBashReadCommand(command: string): boolean` 是同步签名，调用方包括 [executor.ts:197](../packages/repl/src/permission/executor.ts#L197) 同步执行链。tree-sitter WASM 强制异步会污染 4 个调用文件 + 上游 `executeWithPermission` 链路。shell-quote 同步即可。
4. **fail-closed 是默认安全语义**：shell-quote 在解析失败（malformed shell syntax）时返回 error；新代码视作 "unsafe → 提示用户" 而不是放行。镜像 CC `splitCommandWithOperators` 在 [commands.ts:156-160](C:\Works\claudecode\src\utils\bash\commands.ts#L156-L160) 的 fail-closed 策略。
5. **一次性替换避免新旧并行**（feedback memory: 大重构不引入新旧代码并行）：迁移 land 的同一 commit 内删除所有 regex 常量 + Issue 129 的 `NULL_DEVICE_REDIRECT_PATTERN` strip-then-classify hack。任何瞬间只有一套实现。
6. **PowerShell 不进 AST**：`set-content` / `out-file` / `new-item` 等 PowerShell cmdlet 在 [permission.ts:177-187](../packages/repl/src/permission/permission.ts#L177-L187) 的 `BASH_WRITE_SUBCOMMAND_PATTERNS` 里用关键字匹配，不属于 POSIX shell 语法族；本 ADR 不动。

### Consequences

**保留不变**：
- 4 个公开函数签名（`isBashReadCommand` / `isBashWriteCommand` / `extractPathsFromCommand` / `collectBashWriteTargets`）+ 类型 → 调用方 0 改动
- `BASH_SAFE_READ_COMMANDS` set 作为白名单语义保留（仍是命令名匹配的 source of truth）
- `BASH_WRITE_COMMANDS` set 同上
- `BASH_WRITE_SUBCOMMAND_PATTERNS`（PowerShell 关键字）保留
- `getBashOutsideProjectWriteRisk` / `getPlanModeBlockReason` 行为保留
- `tool-confirmation.ts` 的 Intent / Risk 分类逻辑保留（消费 `isBashWriteCommand` 的输出）

**删除**：
- `BASH_REDIRECTION_WRITE_PATTERN` regex 常量
- `BASH_WRITE_COMMAND_REGEXES` 编译数组
- `NULL_DEVICE_REDIRECT_PATTERN`（Issue 129 引入的临时 hack）
- `isBashReadCommand` 内部的 `baseIllegalSyntax` / `subCommands.split(...)` 手写切分逻辑

**新增**：
- `packages/repl/src/permission/bash-ast.ts`：内部 helper 模块，导出 `parseBashCommand(s)`（基于 shell-quote）、`extractRedirections(tokens)`、`splitByControlOps(tokens)` 等
- `package.json` deps 加 `shell-quote@^1.8` + `@types/shell-quote@^1.7`（dev）
- 测试加 ~40 case 覆盖 heredoc / 命令替换嵌套 / fd-redirect 各形态 / line-continuation / ZSH 力覆盖等 attack vector（参考 CC 的 hardening test）

**对 SDK 集成方影响**：无。所有改动在 `@kodax-ai/repl` 包内部。

### 替代方案讨论

**A. 继续用 regex + 每次新场景加 strip-pass**：被否。Issue 129 已经证明 `2>NUL` / `|` / `findstr` 任一个 regex 漏判都需要一次 hotfix；剩余场景（heredoc 写、ZSH `>!` 力覆盖、命令替换内嵌写）每个都要重复一遍。技术债线性增长。

**B. tree-sitter 作为 primary（CC 等价方案）**：被否。+500KB WASM 二进制 + async API 污染 + 4 个调用方需要重构同步链路。CC 也只把 tree-sitter 当性能优化，shell-quote 作 fallback —— 我们直接用 fallback 即可。

**C. 写自己的 lexer**：被否。1500+ 行 hand-rolled parser 等价于在 KodaX 内部重写一个 shell-quote。`shell-quote` 是 substack 维护多年的稳定库（npm 周下载 1500 万+，CC 用作生产 fallback），自己重写不增加价值。

**D. 把 Issue 129 的 strip-then-classify pattern 系统化（每个 false-positive 加一条 strip 规则）**：被否。等价于方案 A 的工程化版本——治标不治本，且 strip-pass 本身改命令字符串，未来如果分类器需要看完整命令 token（比如 LLM prefix extractor / FEATURE_153）会失真。

### 与其他 ADR 的关系

- **不影响 ADR-001 / ADR-021**（包结构、layered monorepo）：所有改动在 `@kodax-ai/repl` 包内部。
- **不影响 ADR-022**（npm bundle 发布）：`shell-quote` 作为 root `package.json` 的 deps 经 esbuild 自动 inline 到 `dist/kodax_cli.js`，不增加发布工程负担。
- **解锁 FEATURE_092 (v0.7.33) 的设计意图**：auto-mode LLM classifier 当前被规则层假阳性 short-circuit；AST 化后误判面收敛，classifier 在所有 non-trivial 命令上拿回主决策权——这是用户感知 auto 模式 "顺/不顺" 的根因。
- **解锁 FEATURE_153**（LLM prefix extractor，参考 CC `BASH_POLICY_SPEC`）：prefix extractor 需要的是命令的 token 化结构（"command name + args"），shell-quote AST 直接产出，FEATURE_153 不再需要自己解析。
- **不影响 FEATURE_154**（universal `--help` fast-path）：`isHelpCommand` 是基于 token 的判定，shell-quote 输出直接喂进去更简洁。

### 触发回退的条件

未来当且仅当下面**任一**条成立时，回滚到 hand-written parser（注意：不会回滚到 v0.7.37 的纯 regex 方案，那个已经被验证不够）：

1. shell-quote 出现无法修复的安全 bug（CC 已经在生产 fallback 路径用了 1+ 年没遇到，概率低）
2. 出现 ≥3 个 KodaX 实测场景 shell-quote 解析正确但产出的 token 流不足以做安全决策，且无法通过补充 token-walker 逻辑解决

### 实施切片（FEATURE_152）

每个切片独立 commit + push，逐步 review：

| Slice | 改动 | LOC | 风险 |
|---|---|---|---|
| 1 | 引入 `bash-ast.ts` + 装 `shell-quote` deps，**不接入** | ~400 | 中（新增模块；既有路径不动） |
| 2 | 切换 `isBashReadCommand` / `isBashWriteCommand` 内部到 AST，**同 commit 删 `NULL_DEVICE_REDIRECT_PATTERN` + 旧 regex 常量** | ~500 | **高**（核心切换；no-parallel 原则） |
| 3 | 切换 `extractPathsFromCommand` / `collectBashWriteTargets` 到 AST | ~300 | 中 |
| 4 | 清理：删除已无引用的 `BASH_*_REGEXES` / `BASH_REDIRECTION_WRITE_PATTERN` 等 dead code，补 hardening test（heredoc / 命令替换 / ZSH 力覆盖） | ~200 | 低 |

每个 slice 完成后跑：`packages/repl/src/permission/` 全测 + `packages/repl/src/common/tool-confirmation.test.ts` + `tests/tracker-consistency.test.ts` + `npm run build`，确认 0 漂移 0 退化再进下一片。

---

## ADR-024: npm 发布物正名 `@kodax-ai/kodax` + SDK Subpath Exports 形式化 (v0.7.39)

**Status**: Accepted (2026-05-12)

> **Later status (2026-06-28 / v0.7.57)**: 本 ADR 记录 v0.7.39 当时的 5-subpath 形式化决策。后续 ADR-032 增加 `/mcp`，ADR-038 增加 `/session`，ADR-036 / FEATURE_194 将 skills/mcp/session-lineage/tracing 等源码包内联，v0.7.56 增加 `/media`。当前根发布包为 `@kodax-ai/kodax`，SDK subpath 为 8 个：`/agent`、`/llm`、`/coding`、`/media`、`/repl`、`/skills`、`/mcp`、`/session`。

**TL;DR**：把 npm 发布物从 `@kodax-ai/kodax-cli`（v0.7.38 中间形态）改为 `@kodax-ai/kodax`（去 `-cli` 后缀），同时通过 ESM subpath exports 把 5 个内部包（agent / llm / coding / repl / skills）显式开放给 SDK 消费者。源码层分包（ADR-001 / ADR-021）**完全不变**；ADR-022 的"单 bundle 发布"决策**仍然成立** —— 本 ADR 只是在 bundle 内部增加 6 个 entry（root + 5 subpath）并共享 chunks。

### 背景

v0.7.37 / v0.7.38 在 npm 上的包名经历了两次决策：

1. v0.7.37/v0.7.38 首发：`@kodax-ai/cli`
2. v0.7.38 dual-publish：`@kodax-ai/kodax-cli`（同代码，ADR-022 Addendum 记录的中间状态）

v0.7.38 发布后的复盘暴露两个问题：

1. **`-cli` 后缀和"产品名 = 包名"业界主流不一致**。`@anthropic-ai/claude-code`、`aider-chat`、`next`、`vite` 等都是产品名直接做包名，没有 `-cli` 后缀。`-cli` 后缀暗示"还有一个非 CLI 的 SDK 包"的二分结构，但 KodaX 实际上是一个 CLI + 内嵌 SDK 表层的整体。
2. **SDK 形态没有显式入口**。装 `@kodax-ai/kodax-cli` 后想 `import { Runner } from '...'` —— 只能从 root 拿到，且 root entry 把所有东西 re-export 到一处，bundler 静态分析不友好，对希望 tree-shake 的 SDK 消费者不够明确。

### 决策

1. **改名**：v0.7.39 起 npm 发布物名称为 `@kodax-ai/kodax`（无 `-cli` 后缀），覆盖 v0.7.38 的 `@kodax-ai/kodax-cli` 中间状态。
2. **SDK Subpath Exports**：在 `package.json#exports` 增加 5 个 subpath：
   - `@kodax-ai/kodax/agent`  → re-exports `@kodax-ai/agent`
   - `@kodax-ai/kodax/llm`    → re-exports `@kodax-ai/llm`
   - `@kodax-ai/kodax/coding` → re-exports `@kodax-ai/coding`
   - `@kodax-ai/kodax/repl`   → re-exports `@kodax-ai/repl`
   - `@kodax-ai/kodax/skills` → re-exports `@kodax-ai/skills`
3. **Bundle 结构**：CLI 仍然单 entry self-contained（最快 bin 启动）；6 个 SDK entry（root + 5 subpath）改用 esbuild `splitting: true` 多 entry 单次构建，共享代码自动落到 `dist/chunks/*.js`，避免 6× tarball 膨胀。

### Reasoning

1. **名字 = 产品**。`kodax` 命令、`kodax` 产品定位、`@kodax-ai/kodax` npm 包 —— 三者一致是最少认知负担的命名。
2. **改名窗口期 v0.7.38 → v0.7.39 最佳**。v0.7.38 是首次真实公网发布（之前只有 0.0.1 占位），用户量极小；v0.7.39 之前再改一次成本极低，v1.0 之后再改成本不可控。
3. **Subpath exports 是 SDK 表面化的标准做法**。ESM 生态（`react-dom/server`、`firebase/firestore`）证明这是 tree-shake 友好的方式；不引入新概念。
4. **共享 chunks 控制 bundle 膨胀**。5 个 subpath 几乎都 re-export 同一组内部代码；不共享会让 tarball 翻 6 倍。`splitting: true` 让每个 SDK entry 自己只剩 1-30 kB，chunks 集中 ~1.4 MB，整体 tarball ~1.1 MB 不变。

### Consequences

**变化**：

- `scripts/release.mjs`：`pkg.name = '@kodax-ai/kodax'`；`rewriteRootPackageJson()` 注入 5 个 subpath `exports`
- `scripts/build-bundle.mjs`：SDK 部分改多 entry + `splitting: true`，输出 `dist/index.js` + `dist/sdk-{agent,llm,coding,repl,skills}.js` + `dist/chunks/*.js`；CLI 路径保持 self-contained
- 新增 `src/sdk-{agent,llm,coding,repl,skills}.ts` —— 各自一行 `export * from '@kodax-ai/<pkg>'`
- `packages/skills/src/builtin/skill-creator/scripts/utils.js` SDK Strategy chain 简化为 3 层（relative / `@kodax-ai/coding` / `@kodax-ai/kodax`），删除 `@kodax-ai/kodax-cli` 和 `@kodax-ai/cli` 兜底

**不变**：

- 源码层 9 子包结构、layer independence、ADR-001 / ADR-021 全部不变
- ADR-022"单 bundle 发布"主决策不变 —— bundle 内部 entry 数目变化，对外仍是一个 npm 包
- bin 命令仍然是 `kodax`
- `packages/*/package.json` 的内部 `@kodax-ai/{ai,agent,coding,...}` workspace 包名不变（仍是 workspace internal alias，不发 npm）

**对 npm 上历史包的处理**：

- `@kodax-ai/cli@0.7.37` / `@kodax-ai/cli@0.7.38`：deprecate 指向 `@kodax-ai/kodax`
- `@kodax-ai/kodax-cli@0.7.38`：在 72h 窗口内 unpublish（仅一个版本，无下游绑定）；过期后 deprecate
- 不做 chain redirect（cli → kodax-cli → kodax）；直接两条 parallel deprecate（cli → kodax；kodax-cli → kodax）

### 替代方案讨论

**A. 保留 `-cli` 后缀，仅做 subpath exports**：被否。后缀 vs 主流不一致的问题不解决；v0.7.39 已是改名窗口最后机会。

**B. 拆 `@kodax-ai/sdk` 单独发包**：被否。引入第二个 npm 发布物违反 ADR-022 单 bundle 决策；当前没有任何独立 SDK 用户证据；subpath exports 已经把 SDK 表面暴露出来，不需要额外的 npm 包。

**C. 直接发 `@kodax-ai/agent` / `@kodax-ai/llm` 等独立子包**：被否。等同于回滚到 ADR-022 之前的 multi-package 发布模型 —— 那个模型的"vendored fork transitive deps 漏声明"bug class 仍未解决。

### 与 ADR-022 的关系

ADR-022 的"npm 发布物 = 单 bundle 包"主决策不变。ADR-024 在它之上做两件事：
1. 修正包名（不改变"单包"事实，只改名字）
2. 在 bundle 内部增加多 entry —— `package.json#exports` 通过 subpath 把同一个 npm 包的不同入口暴露给消费者，**仍然是一个 npm 包，一份 tarball，一个 version 号**

ADR-022 Addendum（"v0.7.39 改名 kodax-cli"）被 ADR-024 取代；保留为决策演变历史。

### 触发回退的条件

仅当 ADR-022 的回退条件成立（≥3 独立 SDK 用户 + ≥2 子包独立 release cadence）时，连带回滚 ADR-024 的 subpath exports 部分 —— 但即便如此，**`@kodax-ai/kodax` 这个包名不再改**（避免再次扰动用户安装命令）。

### Addendum (v0.7.43): published-shape root package.json + 简化 release.mjs

**Status**: Accepted (2026-05-23)

v0.7.39 ADR-024 落地时把 `name`、`exports`、`bin` normalize、`publishConfig` 全都放在 `scripts/release.mjs` 的 publish-time rewrite 里。dev 的 root `package.json` 保留 monorepo-internal 形态 `"name": "kodax"` + 单一 `exports: { "." }`，publish 那一刻 release.mjs 才把它改成 `@kodax-ai/kodax` + SDK subpaths。当前 dev package 常驻 8 个 SDK subpath。

**Trigger**: v0.7.42 SDK consumer (KodaX Space) gap report 第 4 项 — embedder 希望对本地 KodaX checkout 直接 `npm link @kodax-ai/kodax`，dev tree 不在已发布形态下时这条路彻底不通：
- `npm link` 按 root `name` 字段建 global symlink，dev tree 是 `kodax` 而非 `@kodax-ai/kodax`，consumer 端 `npm link @kodax-ai/kodax` 找不到目标
- 即便硬 fs.symlink 整个仓库，`import('@kodax-ai/kodax/coding')` 也会被 Node ESM `exports` encapsulation 拒绝（dev tree 的 `exports` 只声明 `.`）
- 强迫 embedder 先跑 `scripts/release.mjs --dry-run` 才能复制 publish-time 形态，对 in-tree SDK 迭代体验是结构性阻塞

**v0.7.43 决策，v0.7.57 状态**: 把已发布形态搬进 dev `package.json` —— `name` 直接是 `@kodax-ai/kodax`，当前 8 个 SDK subpath exports + `./package.json` 都常驻。**唯一的 publish-time 残留 mutation 是 toggle `private: true → false`**（保留 `private: true` 防止误 `npm publish` 裸根目录）。release.mjs 因此薄了大半：从 5 项 rewrite 变成单点 toggle，逻辑分支少了 4 个，出错面同步缩小。

**为什么不直接 `private: false` 进 dev**：失去防误发的最后一道闸门。当前 release flow 严格依赖 `scripts/release.mjs` 的 build + version-sanity 链路，bare `npm publish` 会跳过这些。`private: true` 是廉价的兜底，release.mjs 也会先做 sanity check（断言 `name === '@kodax-ai/kodax'` + `exports['./agent']` 存在 + `files` allowlist 非空）再 toggle —— dev tree drift 会在 publish 入口拒绝。

**业界对照**: vite / next / tailwindcss 的 root `package.json#name` 就是发布名（`vite` / `next` / `tailwindcss`），publish 仅靠 `publishConfig` + `files` 字段控制。ADR-024 v0.7.39 的 publish-time rewrite 模式当时是 `@kodax-ai/cli` → `@kodax-ai/kodax` 改名窗口的过渡产物，迁移完成后已无技术必要保留。

**回滚条件**: 与上文相同（ADR-022 回退条件）；本 addendum 不引入新的回滚阈值。

---

## ADR-025: auto[llm] 信号化分类器 — 决策层级倒置 + Windows-flag 误判结构性修复 (FEATURE_158, v0.7.39)

**Status**: Superseded by ADR-069 for current permission routing (originally
accepted 2026-05-12).

> **Historical record**: ADR-060 first superseded this ADR's Tier 0 ordering;
> ADR-069 now supersedes both the pre-sandbox classifier and Auto[RULES]
> contracts. The material below records the original FEATURE_158 design.

**TL;DR**：把 `auto` 模式的 REPL 同步硬规则（[`InkREPL.tsx`](../packages/repl/src/ui/InkREPL.tsx) Step 2.5 dangerous-bash + Step 3 protected-path）从**前置 veto** 改为**喂给 LLM 分类器的信号**；同时把 `~/.kodax/` 写、5 条 catastrophic 模式提升为 **Tier 0 绝对禁令**（LLM 不能 override）；引入 **speculative classify** 抹平延迟；保留 engine 降级到 'rules' 后**重新激活原硬规则路径**做兜底。结构性吃掉 [Issue 131](KNOWN_ISSUES.md#131) `looksLikePath` Windows-flag 误判（`findstr /R` / `dir /B` / `where /R` 等被当作 POSIX 绝对路径触发误确认）。对齐 CC `useCanUseTool` 单决策点 + `SAFE_YOLO_ALLOWLISTED_TOOLS` Tier 1 + `yoloClassifier` LLM-final 架构，但保留 KodaX 已有的 denial tracker / circuit breaker / engine 降级三件套。

### 背景

[FEATURE_092 (v0.7.33)](features/v0.7.33.md) 落地了 auto-mode LLM 分类器，但实际运行时 LLM **大概率不被调用**。链路：

```
REPL.beforeToolExecute (同步硬规则，先于 LLM)
  ├─ Step 1   bash-read fast-path → ALLOW
  ├─ Step 2.5 dangerous bash      → CONFIRM（veto）
  ├─ Step 3   protected path      → CONFIRM（veto）
  └─ Step 4   confirmTools (auto=空)
              ↓ (上面都没拦才到这里)
Runner.beforeTool → AutoModeToolGuardrail (LLM 分类器)
```

REPL 层规则一旦命中即 short-circuit，LLM **永远拿不到决策权**。实测：
- 用户报告 `git tag --sort=-creatordate | findstr /R "v[0-9]"` 在 auto 模式被误判为 Protected path。
- 根因：[`looksLikePath` (permission.ts:608)](../packages/repl/src/permission/permission.ts#L608) 把 Windows 风格 `/R` flag 当 POSIX 绝对路径 → `path.resolve('/R')` 解析为 `C:\R` → 不在 project / temp → 触发 `isAlwaysConfirmPath`。
- LLM 看到完整命令本可秒判"纯只读 piped 命令"，但 LLM 没被调用。

对照 Claude Code [`useCanUseTool.tsx`](../../claudecode/src/hooks/useCanUseTool.tsx) + [`classifierDecision.ts:SAFE_YOLO_ALLOWLISTED_TOOLS`](../../claudecode/src/utils/permissions/classifierDecision.ts) + [`yoloClassifier.ts`](../../claudecode/src/utils/permissions/yoloClassifier.ts)：CC 在 auto 模式下**只有一个决策点** `hasPermissionsToUseTool`；CC 的 `dangerousPatterns.ts` / `pathValidation.ts` 是**分类器 prompt 的输入信号**，不是分类器之前的硬否决。这就是 CC auto 模式"无打断"体感的结构性来源。

KodaX 的差距不在 LLM 模型能力，而在**决策架构**。

### 决策

`auto` 模式下，权限决策采用三层金字塔（plan / accept-edits 模式**不变**）：

```
┌─ Tier 1 (零成本直通，REPL 层)          ──────────────────────┐
│   • bash-read 白名单 + `--help` fast-path                    │
│   • Read/Grep/Glob/Todo/Task 等 projection==='' 工具         │
│   不调 LLM、不计费、不打断                                    │
└──────────────────────────────────────────────────────────────┘
                          ↓ (未命中)
┌─ Tier 0 (绝对禁令，Runner 层 LLM 之前)  ─────────────────────┐
│   硬编码 catastrophic patterns:                              │
│     1. rm -rf / 或 ~                                         │
│     2. mkfs.* / fdisk / format C:                            │
│     3. dd if=... of=/dev/sd*                                 │
│     4. :(){ :|:& };: (fork bomb)                             │
│     5. 写入 `~/.kodax/`（credentials 红线，例外见下）        │
│   直接 BLOCK，LLM 不能 override                              │
└──────────────────────────────────────────────────────────────┘
                          ↓ (未命中)
┌─ Tier 2 (LLM 综合裁决)                  ─────────────────────┐
│   1. 同步收集信号 (signals[])：                              │
│      • dangerous_pattern  (原 DEFAULT_DANGEROUS_PATTERNS)    │
│      • protected_path     (.kodax/ / ~/.kodax/ / 外部)       │
│      • outside_project    (路径在 project + temp 之外)       │
│      • shell_redirect_outside / package_install / network    │
│   2. classify(action, signals[], transcript, user_rules)     │
│   3. allow / block / escalate                                │
│   4. escalate 时 UI 用 signals 渲染 Scope / Risk 标签        │
└──────────────────────────────────────────────────────────────┘
                          ↓ (LLM 不可达 / engine='rules' 降级)
┌─ Fallback (重新激活 REPL Step 2.5/3 原硬规则路径)            │
│   denial 3/20 或 breaker 5/10m 后，行为等价今天的 auto       │
└──────────────────────────────────────────────────────────────┘
```

**Tier 0 `~/.kodax/` 写入例外**：仅 `kodax config set` / `kodax provider add` 等本进程自身管理的 IPC 写入路径不算（通过调用方 ID 而非命令字符串识别）。

**speculative classify**：tool call 进入 Tier 2 时立即发起 classify，并发起 350ms 的"安静窗口"（用户已习惯 ~200ms 视觉延迟）。若分类器在窗口内返回 allow，直接放行不弹 confirm；否则正常 escalate 流程。对齐 CC [`bashPermissions.ts:peekSpeculativeClassifierCheck`](../../claudecode/src/tools/BashTool/bashPermissions.ts) 思路，但实现更窄（不引入 BashPermission 框架）。

**Windows-flag 误判结构性修复**（吃掉 [Issue 131](KNOWN_ISSUES.md#131) hotfix）：
1. [`looksLikePath`](../packages/repl/src/permission/permission.ts) 在 `process.platform === 'win32'` 下识别 `/[A-Za-z]` / `/[A-Za-z]:` 形式为 cmd flag，不当路径。
2. `BASH_SAFE_READ_COMMANDS` 加入 `git tag` / `git stash list` / `git config --get` / `git describe`（CC `DEFAULT_SAFE_PATTERNS` 平价）。
3. 但**这两条本身就是 signals 输入路径的副产物**——结构性改完后，`looksLikePath` 即使再有边角误识别，LLM 看到 signal 也能正确决策；不再单点故障。

### Reasoning

1. **LLM 决策权回归**。FEATURE_092 设计目标是"LLM 综合判断"，现实是 30% 的 bash 命令 LLM 才能见到。决策层级倒置让 LLM 在 ≥95% 的非 Tier-1 命令上承担最终决策——这才是 FEATURE_092 当初的承诺。

2. **威胁模型对齐**。KodaX 是**单用户本地 CLI**（不是 SaaS），信任边界在 user ↔ agent，不在 user ↔ KodaX。在这个模型下：
   - 用户故意打 `rm -rf` 不需要系统保护他（Tier 0 只防"LLM 被 prompt 注入劫持"的灾难性场景）。
   - LLM 看 transcript 综合判断比硬规则更准（用户上一句说"清掉 node_modules" → `rm -rf node_modules` 应该 allow，硬规则不区分上下文）。

3. **平价保证**（重构不能削弱功能）。删除硬规则的退化风险通过三条防线兜住：
   - Tier 0 守住灾难性场景（不可 override）
   - LLM 看到所有原规则作为 signals，可主动 block
   - engine 降级路径**重新激活**原 Step 2.5/3，等价今天的 auto-in-project 行为

4. **不引入新旧代码并行**。Step 2.5/3 不加 feature flag、不保留 legacy code path、不做渐进 cutover。改完即生效，按 commit 粒度滚动；如需回退走 git revert。

5. **速度对齐 CC**。speculative classify 同期落地，否则用户感知延迟反而比今天差（今天硬规则同步即裁决，<10ms；改完每条 bash 都过 LLM，2-8s）。

### Consequences

**变化（新行为）**：

| 维度 | 现状 | 改后 |
|---|---|---|
| auto 模式下 LLM 调用率 | bash 命令 ~30% | bash 命令 ~95% (Tier 1 之外) |
| `~/.kodax/` 写保护 | 软规则可被绕过 | Tier 0 硬禁，IPC 例外 |
| Confirm 弹窗 Scope/Risk 标签 | 来自 REPL 层 `_alwaysConfirm` 等 marker | 来自 classifier 携带的 signals[] |
| Engine 降级（denial 3/20 或 breaker 5/10m） | escalate 一切 | 重新激活 Step 2.5/3 全规则路径 |
| `findstr /R` / `dir /B` / `where /R` 等 Windows flag | 误判 Protected path | 正确识别为 cmd flag，bash-read 直放 |
| `git tag` / `git stash list` / `git describe` | 走 LLM | Tier 1 fast-path 直放 |
| 平均延迟（非 Tier 1 bash） | <10ms (规则同步) | ~350ms (speculative 窗口) 或 ~2-8s (escalate) |
| Token 成本（每会话 auto bash 调用） | ~30% 触发 classifier | ~95%；用 prompt-cache 抹平 ~70% |

**不变（明确保留）**：

- `plan` 模式：所有硬规则、write/edit 阻止、`getPlanModeBlockReason` 完全不变。
- `accept-edits` 模式：alwaysAllowTools / prefix extractor (FEATURE_153) / outside-project file edit 确认完全不变。
- Tier 1：`isBashReadCommand` / `isHelpCommand` / Read/Grep/Glob 工具直放。
- FEATURE_092 已有基建：[denial-tracker](../packages/coding/src/guardrails/auto-mode/denial-tracker.ts) / [circuit-breaker](../packages/coding/src/guardrails/auto-mode/circuit-breaker.ts) / [model-resolver](../packages/coding/src/guardrails/auto-mode/model-resolver.ts) 全部保留。
- 子代理 `AutoModeSharedState` 共享 engine 状态。
- SDK 消费者（`executor.ts` 路径）：当 PermissionContext **没有** guardrail 接线时，Step 2.5/3 仍执行（fail-safe，等价 SDK 用户主动选 "auto + 自实现 onConfirm"）。
- ADR-023 (bash AST 解析) / ADR-021 (agent ↔ coding 边界) 不动。

**测试 churn**：
- [`permission.test.ts`](../packages/repl/src/permission/permission.test.ts) (109 用例) 中 ~20 用例需更新断言（Step 2.5/3 在 auto 模式下不再 veto）。
- [`tool-confirmation.test.ts`](../packages/repl/src/common/tool-confirmation.test.ts) (8 用例) 改为消费 signals。
- [`auto-mode-classifier.eval.ts`](../tests/auto-mode-classifier.eval.ts) (FEATURE_092 dataset) 复跑 + 加 5-10 个 Windows-flag 回归用例。
- 新增子代理 boundary 回归测试（劫持场景下 Tier 0 兜底）。

### 替代方案讨论

**A. 只做 hotfix (`looksLikePath` Windows-flag + `git tag` 白名单)，不动结构**：被否。
- 治标不治本——下一个 Windows flag（`xcopy /Y` / `robocopy /MIR`）还会复现。
- 真正的设计 bug 是**LLM 没被调用**，hotfix 不改决策层级，相当于继续给规则打补丁。
- 用户明确要求 0.7.39 必修，且不接受 issue + feature 拆分。

**B. v1 原方案"删除 REPL 硬规则，只剩 LLM + 极窄 Tier 0"**：被否。
- 自查暴露 5 处重大退化：dangerous 9 类规则丢、`~/.kodax/` 写裸奔、engine 降级失去规则兜底、子代理硬规则消失、SDK 消费者裸奔。
- v2（本 ADR）通过"信号化 + Tier 0 + 降级 fallback"三件套补回所有平价。

**C. 完全照搬 CC 单决策点架构（`hasPermissionsToUseTool` 收编 REPL beforeToolExecute）**：被否。
- KodaX 的两层（REPL `beforeToolExecute` + Runner `beforeTool` guardrail）来自 [ADR-021 agent ↔ coding 边界](#adr-021)，REPL 不应该承载 LLM 调用职责。
- 强行合并需要把 guardrail 上拉到 REPL 层或把 REPL 检查下沉到 guardrail，两者都违反 ADR-021。
- 本方案保留两层结构，只改"REPL 层从 veto 改为 signal-pass-through"，是最小侵入对齐。

**D. 加 feature flag 让用户选择"strict / signal" 模式**：被否。
- 违反用户记忆"大重构不引入新旧代码并行"。
- 两条代码路径常驻 = 长期维护负担 + 配置组合爆炸。
- 改完即生效，回退走 git revert。

**E. Tier 0 清单完全交给 LLM 自洽（无硬编码）**：被否。
- 防御纵深需要"LLM prompt 注入劫持"场景下的兜底；硬编码 5 条是已知 catastrophic 上限。
- 清单进 ADR-025 评审通过后**严禁扩张**——每加一条要走新的 ADR addendum。

### 与其他 ADR 的关系

| ADR | 关系 |
|---|---|
| ADR-021 (agent ↔ coding 边界) | 保留两层架构，REPL 层只改语义不改职责 |
| ADR-023 (bash regex → AST) | AST 解析仍是信号收集的输入；`extractPathsFromCommand` 输出喂给 signals.protected_path |
| FEATURE_092 (auto-mode classifier) | 本 ADR 是 FEATURE_092 的**真正激活**——分类器从"理论存在 30% 命中"变成"实际承担 95% 决策" |
| FEATURE_153 (LLM prefix extractor) | accept-edits 模式专用，不在本 ADR scope |
| FEATURE_154 (`--help` fast-path) | Tier 1 一部分，保留 |
| FEATURE_074 (subagent boundary) | 共享 SharedState 不变；Tier 0 + engine 降级路径在子代理同样生效 |

### 落地节奏（FEATURE_158, v0.7.39）

| Commit | 内容 | Review 锚点 |
|---|---|---|
| 1 | ADR-025 Accepted + Tier 0 清单评审通过 + FEATURE_LIST 登记 | 设计 review |
| 2 | `packages/coding/src/guardrails/auto-mode/signals.ts` 类型 + 收集器 + 单测（无消费方） | 类型/逻辑 review |
| 3 | `absolute-denylist.ts` (Tier 0) + 单测 | 安全 review (清单 freeze) |
| 4 | `classify.ts` 接受 `signals[]` + prompt 更新 + speculative classify 基建 | prompt/eval review |
| 5 | `looksLikePath` Windows-flag 修正 + `git tag` 等加入 `BASH_SAFE_READ_COMMANDS` + 回归测试（结构性修复 [Issue 131](KNOWN_ISSUES.md#131)） | bug parity review |
| 6 | `AutoModeToolGuardrail.beforeTool` 接 Tier 0 + signals + speculative classify | guardrail review |
| 7 | `onEngineChange` 通知 REPL + REPL 层在 `mode==='auto' && engine==='llm'` 时跳过 Step 2.5/3；其他组合走原路径 | **cutover commit**（最关键）|
| 8 | UI 接 signals → Scope/Risk 渲染；移除 `_alwaysConfirm` / `_dangerousCommand` / `_outsideProject` marker（在 auto 路径） | UX parity review |
| 9 | Eval：FEATURE_092 dataset 全量复跑 + Windows-flag 回归 + 子代理 boundary 回归 + 降级路径回归 | **release gate** |
| 10 | KNOWN_ISSUES 加 Issue 131 Resolved + v0.7.39 follow-up notes（如 speculative 窗口需调） + CHANGELOG + test guide | docs review |

**纪律**：
- 每个 commit 后主动 review 三件事（无新漏洞 / 无 scope 漂移 / 无功能退化）。
- 不引入新旧并行路径；REPL Step 2.5/3 在 auto 路径删除即删除，不留 feature flag。
- 前 6 个 commit 可独立 merge / 推迟；commit 7 是 cutover，必须配 commit 8/9 同 release。

### 触发回退的条件

回退（git revert commit 7+）触发条件，任一成立即立项 patch：

1. **安全回退**：上线 4 周内出现 ≥1 例 LLM 误放过原本应该 veto 的命令（用户报告 + git log 复现）。
2. **延迟回退**：speculative classify p95 > 1500ms（连续 3 天监控）；用户体感"等待感增加"反馈 ≥3 起。
3. **成本回退**：单会话平均 classifier token 消费 ≥ baseline × 4（prompt-cache 失效或 prompt 膨胀失控）。
4. **engine 降级误激活**：denial tracker / circuit breaker 在正常使用中误触 ≥1 次 / 周。

**保留兜底**：commit 5 的 Windows-flag 修复 + `git tag` 白名单是**纯加强**，不在回退范围；即使整体 cutover 回滚，这两条仍生效。

### Resolved Decisions (2026-05-12 self-review)

1. **`~/.kodax/` 写"IPC 例外"的实际结论：不需要例外**。 KodaX 内部配置写（`kodax config set` / `kodax provider add`）走 TypeScript `fs.writeFile` 直接调用，**不经过 bash tool**，不命中权限门。Tier 0 第 5 条只在 LLM 通过 bash 工具发出 `echo ... > ~/.kodax/foo` / `cp x ~/.kodax/y` 这类直接 shell 写入时触发——这些场景应当**无条件阻止**：合法配置编辑就该走 slash command 而非 LLM 拼 shell。
2. **speculative classify 窗口：初始 500ms，环境变量可调**。 Commit 4 落 `KODAX_AUTO_SPECULATIVE_WINDOW_MS` env，默认 500ms（CC 同量级），实施期 micro-bench 三家 classifier p50/p95 后在 FEATURE_158 设计稿固化最终值。
3. **`/auto-signals` debug 命令推到 v0.7.40 follow-up**。 不阻塞本次 cutover；release 后用户反馈再立。

---

## ADR-026: `runner-driven.ts` 模块化拆分 — 6406 行单文件 → 12 个聚焦模块 (FEATURE_171, v0.7.41)

**Status**: Accepted (2026-05-16)

**TL;DR**：把 `packages/coding/src/task-engine/runner-driven.ts`（6406 行单文件、AMA 路径承载所有职责）按职责拆成 12 个聚焦模块（`_internal/managed-task/` 目录），主文件压缩到 1897 行（**70.4% 削减**）。**零行为变更**——所有提取为 byte-parity（regex 写法与 inline `import()` 类型注解的等价表达不算漂移）。分 4 个 commit (R1/R2/R3/R4) 落地，每个 commit 单独通过 code-reviewer 子代理 byte-parity 审计（4 次全 PASS、0 缺陷）；4314 个测试每个 commit 后全跑通过。**不引入新旧并行路径**——直接替换 + 顶部 re-export 保留公共导入面（4 个调用方 import path 零变更）。

### 背景

`runner-driven.ts` 是 FEATURE_084 (v0.7.26) 引入的 AMA Runner-driven 路径主入口。随后历经 FEATURE_114 (Harness V2 单循环 Worker)、FEATURE_155 (idle-yield)、FEATURE_120 (async chat-while-waiting)、FEATURE_159 (MessageQueue canonical)、FEATURE_161/162/163 (pull-tool adoption)、FEATURE_165 (handoff pending-children gate)、FEATURE_166 (post-handoff label flip)、FEATURE_167 (Evaluator terminal-verdict fallback)、FEATURE_168 (AMA tool wiring) 等近 10 个 feature 叠加，单文件膨胀到 6406 行。

**问题信号**：

- LLM 上下文 cost：单次 review 该文件需 ~22K tokens，触发 compaction 风险高；reviewer 容易漏 spot-check 末段代码。
- 修改成本：FEATURE_167 retry-config 落地时，单文件改动牵涉 580 行 diff（main runner + recorder + adapter 三块），人类 review 已接近上限。
- 测试隔离差：runner-driven.test.ts 198 个测试加载整个文件，单测 setup 耗时 ~600ms，远高于其他 task-engine 测试。
- 职责泄漏：role-prompts / role-exclude / write-turn-cap / status-derivation / tool-wrappers / dispatch-child / observer-bridge / verdict-recorder / agent-chain / llm-adapter / payload-builder / checkpoint-flow 12 个独立职责挤在一个文件里，layered import 拓扑被压扁。

**Trigger**：v0.7.41 排期内有 3-5 个 feature 计划继续修改 runner-driven 路径（FEATURE_165 完工后还有 follow-up），不拆下去单文件会突破 7000 行。

### 决策

把 `runner-driven.ts` 按职责拆成 12 个聚焦模块，全部放在 `packages/coding/src/task-engine/_internal/managed-task/` 目录下，分 4 个 commit 落地：

```
packages/coding/src/task-engine/
├── runner-driven.ts                          (1897 lines, was 6406)
│   ├─ 顶部 re-export 块保留公共导入面
│   │  (4 个调用方 import path 零变更)
│   └─ 主体保留: isRunnerDrivenRuntimeEnabled
│                __runnerDrivenTestables
│                runManagedTaskViaRunner (公共入口)
│                runManagedTaskViaRunnerInner (主循环)
└── _internal/managed-task/
    ├── types.ts                              (180 lines, R1)
    │  ↳ VerdictRecorder / AmaRole / ObserverBridge /
    │    RolePromptContextFactory / RunnerChainPromptContext
    │    — 打破 verdict-recorder ↔ observer-bridge 循环依赖
    ├── role-prompts.ts                       (297 lines, R1)
    │  ↳ WORKER_INSTRUCTIONS_FALLBACK + resolveRoleInstructions +
    │    buildCompletionContractStatus
    │  ↳ FEATURE_193 (v0.7.43) deleted Scout/Planner/Generator/Evaluator
    │    *_INSTRUCTIONS_FALLBACK + renderScoutSkillMapBlock
    ├── role-exclude.ts                       (142 lines, R1)
    │  ↳ FEATURE_168 per-role exclude sets + getAmaRoleEffectiveExclude
    ├── write-turn-cap.ts                     (100 lines, R1)
    │  ↳ P2b maybeApplyP2bWriteTurnCap
    ├── status-derivation.ts                  (97 lines, R1)
    │  ↳ extractUserFacingText / deriveFinalStatus /
    │    buildManagedProtocolPayload
    ├── tool-wrappers.ts                      (312 lines, R2)
    │  ↳ wrapCodingToolAsRunnable / wrapGeneratorBashWithMutationGuard /
    │    wrapGeneratorWriteWithMutationGuard / wrapReadOnlyBash
    ├── dispatch-child.ts                     (119 lines, R2)
    │  ↳ wrapDispatchChildTaskForRole (per-role child-task wrapper)
    ├── observer-bridge.ts                    (541 lines, R2)
    │  ↳ NULL_OBSERVER / buildObserverBridge / buildRunnerRoutingNote /
    │    applyScoutDecisionToPlanRunner + BUDGET_CAP_BY_HARNESS /
    │    BUDGET_EXTENSION_BY_HARNESS / MAX_ROUNDS_BY_HARNESS 常量
    ├── verdict-recorder.ts                   (532 lines, R2)
    │  ↳ wrapEmitterWithRecorder + H1_MAX_SAME_HARNESS_REVISES +
    │    BudgetExtensionContext + FEATURE_165 handoff pending-children gate
    ├── agent-chain.ts                        (1010 lines, R3)
    │  ↳ CodingToolBundle / buildCodingToolBundle /
    │    buildAgentToolsFromRegistry / RunnerAgentChain /
    │    buildRunnerAgentChain
    │  ↳ FEATURE_193 (v0.7.43) deleted buildRunnerScoutAgent + V1 chain
    │    agent declarations (chain.scout/.planner/.generator)
    ├── llm-adapter.ts                        (954 lines, R3)
    │  ↳ RunnerAdapterTokenState + agentNameToManagedRole +
    │    flattenNormalizedForEmitterInput + buildRunnerLlmAdapter
    │    (含 FEATURE_085 max_tokens L1-L5 escalation ladder +
    │     FEATURE_167 Evaluator terminal-verdict fallback retry hook)
    ├── payload-builder.ts                    (444 lines, R4)
    │  ↳ harnessToBudget (private) + buildManagedTaskPayload (主入口) +
    │    deriveQualityAssuranceMode + buildScoutDecisionRuntime +
    │    buildSkillMapRuntime
    └── checkpoint-flow.ts                    (350 lines, R4)
       ↳ handlePreRunCheckpoint + buildResumePreamble +
         StructuralResumeSeed + buildStructuralResumeSeed +
         writeCurrentCheckpoint
```

**Re-export 策略**：

`runner-driven.ts` 顶部添加 import + re-export 块：

```typescript
// FEATURE_193 (v0.7.43) note: `buildRunnerScoutAgent` was removed from
// this re-export block when V1 chain agents retired. The snapshot
// below shows the pre-F193 surface for historical context.
export {
  // R1 leaf modules
  getAmaRoleEffectiveExclude,
  getAmaRoleExpectedToolNames,
  maybeApplyP2bWriteTurnCap,
  // R3 agent-chain + llm-adapter
  buildRunnerAgentChain,
  buildRunnerScoutAgent,
  buildRunnerLlmAdapter,
};
export type {
  AmaRole,
  ObserverBridge,
  RolePromptContextFactory,
  RunnerChainPromptContext,
  VerdictRecorder,
  RunnerAgentChain,
  RunnerAdapterTokenState,
};
```

四个现存调用方（`task-engine.ts`、`runner-driven.test.ts`、`runner-driven-tool-wiring.test.ts`、`p2b-write-turn-cap.test.ts`）的 import path 零变更。R4 提取的 `buildManagedTaskPayload` 和 4 个 checkpoint helper **不**再导出——它们对外部没有需要（只服务于 runner-driven 内部主循环）；`buildStructuralResumeSeed` 通过 `__runnerDrivenTestables` 暴露给测试。

**依赖拓扑**（无循环）：

```
types.ts (R1)
   ↑
   ├── role-prompts.ts, role-exclude.ts, write-turn-cap.ts, status-derivation.ts (R1 leaves)
   ├── tool-wrappers.ts, dispatch-child.ts (R2 leaves)
   ├── observer-bridge.ts (R2)
   │     ↑
   │     └── verdict-recorder.ts (R2, 单向)
   ├── agent-chain.ts (R3) — 也依赖 R1 + R2 模块
   ├── llm-adapter.ts (R3) — 也依赖 compaction.ts
   ├── payload-builder.ts (R4) — 也依赖 workspace/artifacts/scorecard/role-prompts/budget
   └── checkpoint-flow.ts (R4) — 也依赖 checkpoint.ts + workspace
            ↑
runner-driven.ts (主循环 + 顶部 re-export)
```

`verdict-recorder.ts → observer-bridge.ts` 是有意的**单向**依赖（recorder import bridge 中的 `BUDGET_CAP_BY_HARNESS` / `BUDGET_EXTENSION_BY_HARNESS` / `applyScoutDecisionToPlanRunner`）；两者共享的类型上沉到 `types.ts` 打破循环。

### Reasoning

1. **职责粒度对齐**。每个文件单一职责，文件长度 100-1010 行（中位数 ~300 行），LLM 单次 review 不超过 6K tokens。Reviewer 一次能完整 audit 一个模块的所有 invariant。

2. **测试隔离改善**。后续可针对 agent-chain / llm-adapter / payload-builder 写独立单测（不依赖 Runner.run），降低 runner-driven.test.ts 198 个测试的 setup 耗时。R1-R4 阶段不写新测试以保持 byte-parity 审计简单；新测试是 R4 后的 follow-up。

3. **byte-parity 优先于美化**。提取过程**不重命名**、**不简化**、**不修 dead code**（包括 `baseCtx` 这个 pre-existing 未使用的 destructure），唯一允许的差异：
   - 函数加 `export` 关键字（必须，否则 `runner-driven.ts` 无法 import）
   - inline `import('./xxx').Type` → 顶部 `import type { Type } from './xxx'`（TypeScript 编译后字节相同）
   - `/[一-鿿]/` → `/[一-鿿]/`（同 RegExp 对象，[code-reviewer 报告确认](https://...) 行为完全一致）

4. **不引入新旧并行路径**。**没有** feature flag，**没有** 渐进 cutover，**没有** dual-path code。R1/R2/R3/R4 每个 commit 都是"提取 + 主文件删除 + 顶部 re-export"的原子替换。如需回退走 `git revert <commit>`。对齐用户记忆 [feedback_no_parallel_refactor_paths](https://...)：拒绝 dual-path 渐进 cutover。

5. **每个 commit 都触发独立 review**。R1/R2/R3/R4 落地后立即 spawn code-reviewer 子代理做 byte-parity 审计：
   - 函数体逐字符比对（用 `git show <prev>:runner-driven.ts` 取原文）
   - 常量值平价（magic numbers、prompt strings、retry caps）
   - 公共导出面（4 个调用方 import 仍可解析）
   - 依赖方向（无循环）
   - import hygiene（删除的 import 真的没人用）
   - CJK / regex notation（特别针对 R4）
   - `__runnerDrivenTestables` object identity 保留

   4 次审计结果：**全 APPROVE，0 个 CRITICAL/HIGH/MEDIUM 缺陷**。对齐用户记忆 [feedback_review_each_commit](https://...)：多步重构每个 commit 主动 review 三件事。

6. **测试每个 commit 后全跑**。R1/R2/R3/R4 commit 前都跑 198 个 runner-driven 测试 + 4314 个 coding/agent/repl 测试，全过。任何 commit 失败立即停推，不进入下一阶段。

### Consequences

**变化（结构性收益）**：

| 维度 | 现状 (v0.7.40) | 改后 (v0.7.41) |
|---|---|---|
| `runner-driven.ts` 行数 | 6406 | 1897（-70.4%）|
| 单文件最大 import block | 280+ symbols | ~80 symbols |
| 单次 review 该文件 token cost | ~22K | ~6.5K |
| 12 个职责的物理隔离 | 单文件 | 12 个聚焦模块 |
| 测试 setup 耗时（per-file mean） | ~600ms | ~300ms（待后续单测） |
| LLM-friendly 度（自然语言"找 X 在哪"） | 必须 grep | 文件名即职责 |

**不变（明确保留）**：

- AMA Runner-driven 路径所有行为：Scout → {Generator | Planner} → Evaluator chain；H0/H1/H2 harness；budget cap + extension dialog；handoff routing；compaction hook；mutation tracker；session continuity；idle-yield outer loop；FEATURE_167 evaluator terminal-verdict fallback；FEATURE_168 tool wiring 等。
- 4 个调用方 import path（`task-engine.ts` / 3 个 test 文件）。
- `__runnerDrivenTestables` 暴露面（`wrapEmitterWithRecorder` / `H1_MAX_SAME_HARNESS_REVISES` / `buildStructuralResumeSeed`）。
- 测试套（198 个 runner-driven + 4314 个全套）100% pass。
- ADR-021 (agent ↔ coding 边界) 不动；FEATURE_171 完全在 coding 层内拆分。
- 现有 prompt eval（FEATURE_092 dataset 等）不动；FEATURE_171 不触发 prompt 内容变化。

### 替代方案讨论

**A. 不拆，继续在单文件加 feature**：被否。
- v0.7.41 起码再加 3-5 个 feature touch 该文件，年内会破 7000 行。
- LLM compaction 风险逐渐升高，reviewer 已开始抱怨。

**B. 拆但保留 `runner-driven.ts` 作为门面，使用 barrel re-export `export * from './_internal/managed-task/*.js'`**：被否。
- barrel export 让 tree-shaking 失效，runner-driven 不是 npm 入口但下游 import 链会带额外 module load。
- 显式 re-export 4 个调用方实际用到的符号，刚好需要、可观测。

**C. 拆得更细（每个函数一个文件）**：被否。
- 12 个模块对应 12 个职责，粒度合理。再细会导致 cross-file context 增加，反而难 reason。
- LLM-friendly 的临界点：每个文件 100-1000 行（一屏到几屏），太细反而碎片化。

**D. 加 feature flag 让用户选 monolith vs split path**：被否。
- 违反 [feedback_no_parallel_refactor_paths](https://...)：拒绝 dual-path 渐进 cutover。
- 拆分是纯重构，零行为变更，没有"两条路径都要保留"的需求。
- 改完即生效，回退走 `git revert`。

**E. 同时清理 pre-existing dead code（如 `baseCtx` 未使用的 destructure）**：被否。
- byte-parity 审计的核心价值在于"提取 vs 原文" 1:1 对照；混入 dead code 清理会让 reviewer 误判 logic drift。
- dead code 清理作为 follow-up commit 单独处理。

### 与其他 ADR 的关系

| ADR | 关系 |
|---|---|
| ADR-021 (agent ↔ coding 边界) | 完全保留——FEATURE_171 在 coding 层内部重构，不动 agent ↔ coding 接口 |
| ADR-022 (npm 单包分发) | 不冲突——`_internal/managed-task/` 是 coding 包内部目录，对外仍是单一 `runner-driven.js` 导入面 |
| ADR-025 (auto-mode 信号化分类器) | 无关——auto-mode 不在 AMA Runner-driven 路径，guardrail 在 Runner.beforeTool 注入 |
| FEATURE_084 (Runner-driven AMA 替代 legacy state machine) | 本 ADR 是 FEATURE_084 的**模块化清理**，保留所有 v0.7.26 引入的行为 |
| FEATURE_165/166/167/168 (v0.7.41 同期 feature) | 这些 feature 落地后再拆，避免 commit interleave 复杂化 byte-parity 审计 |

### 落地节奏（FEATURE_171, v0.7.41）

| Commit | 内容 | Review 锚点 |
|---|---|---|
| R1 (`2fef1c31`) | 4 个 leaf module + 共享 `types.ts`（180 行 type-only）打破循环依赖 | byte-parity review |
| R2 (`f0be2d4e`) | tool-wrappers + dispatch-child + observer-bridge + verdict-recorder（中等耦合度，依赖 R1 types） | byte-parity review |
| R3 (`bfb2b818`) | agent-chain + llm-adapter（两个最大块，1964 行合计） | byte-parity review |
| R4 (`62dc1c58`) | payload-builder + checkpoint-flow（最后两块，含 CJK regex / 全角标点） | byte-parity + CJK review |
| R5 (本 commit) | ADR-026 Accepted + HLD.md 更新 + FEATURE_171 mark Done | docs review |

**纪律**：
- 每个 R-commit 后跑全套测试（198 runner-driven + 4314 总套），任一失败立即停。
- 每个 R-commit 后立即 spawn code-reviewer 子代理 byte-parity audit；reviewer 报 CRITICAL/HIGH 则 revert + 重做（实际 0 次触发）。
- 不引入新旧并行路径——R1-R4 是原子替换，不留 monolith fallback。
- 不修 pre-existing dead code——byte-parity 优先。

### 触发回退的条件

回退（`git revert R1..R4`）触发条件，任一成立即立项 patch：

1. **行为回归**：v0.7.41 release 后 4 周内出现 ≥1 例可复现的 AMA path 行为差异（用户报告或 issue），且追溯 root cause 到 FEATURE_171 任一 commit。
2. **测试回归**：某次 main branch CI 失败，bisect 定位到 R1-R4 任一 commit（实际不该发生，因为本地全跑过；保险条款）。
3. **build 回归**：在某 OS / Node 版本组合上 `tsc -b` 失败且仅在 v0.7.41 出现。

**保留兜底**：模块化拆分本身**不该**有行为差异——任何回退都意味着提取过程出 bug；优先做 minimal hotfix 而非整体 revert。

### Resolved Decisions (2026-05-16 self-review)

1. **`buildManagedTaskPayload` 和 4 个 checkpoint helper 不 re-export**。 它们对外部没有需要——只服务于 `runner-driven.ts` 内部主循环。`buildStructuralResumeSeed` 通过 `__runnerDrivenTestables` 暴露给测试已足够。如未来 SDK 有外部需求再加。
2. **不在拆分阶段加新测试**。 byte-parity 审计已覆盖；新测试是 R4 后的 follow-up（v0.7.42+），不阻塞本 ADR。
3. **保留 R4 `baseCtx` 未使用 destructure（pre-existing）**。 不在 byte-parity 审计期间混入 dead code 清理；作为 follow-up commit 单独处理。
4. **不引入 `_internal/managed-task/index.ts` barrel export**。 12 个模块通过 `runner-driven.ts` 顶部 import 各自接线，barrel 反而模糊依赖关系。

---

## ADR-027: REPL 数据层 streaming cache miss 修复 (FEATURE_172 Phase 1, v0.7.41)

**Status**: Partially Superseded by ADR-028 (2026-05-19).
**已 ship 部分**:Phase 1 数据层 cache miss 修复(5 commits `19c6aff3` → `343a85ce`)— 保留为 nice-to-have,无功能回退。
**已撤回部分**:Phase 2-5 计划 + D2.A/B/C selection 机制 port — 见 ADR-028 重新设计。

### 已 ship 部分

`packages/repl/src/ui/InkREPL.tsx` 的 `promptMainScreenRenderModel` 和 `transcriptMainScreenRenderModel` useMemo 把 streaming state(`currentResponse` / `thinkingContent` / `activeToolCalls`)挂进了 cache key,导致 `buildTranscriptRenderModel` 在每次 `StreamingContext.flush()`(80ms 间隔)都重跑;每次重跑内部调 `buildStaticTranscriptSections` 对所有 200 条 history 做 O(N) text-wrap(200 items 实测 28ms,800 items 实测 94ms)。

修复:`buildTranscriptRenderModel` 拆 `buildTranscriptStaticPortion` / `buildTranscriptDynamicPortion` / `composeTranscriptRenderModel` 三个 pure helper;`InkREPL` 静态 portion useMemo 只挂 `[items, vw, maxLines]`,streaming-state 变化不再 invalidate 静态缓存。`TranscriptRowRenderer` 加 `areTranscriptRowPropsEqual` field-level comparator 接进 `React.memo`。

实测(`benchmark/perf-baselines/baseline-26d47084.json`,Win11 / Node v24.13.1):

| Items | streaming-tick 数据层 p95 | streaming-tick-cached-static p95 |
|---|---|---|
| 200 | 29.16ms | 0.44ms |
| 800 | 94.18ms | 0.52ms |

**功能回归审计 PASS**:1402 + 17 repl tests 全过、8 个 golden snapshot byte-equal、22 hit-test/selection edge tests 全过。

### 撤回部分(2026-05-19 调研发现错误)

原 ADR-027(2026-05-18 drafting)把 SSH 2-3s/frame 卡顿的根因**整体**定位在数据层 cache miss + selection 机制 D2.C port,Phase 节奏 21 工作日 5 phase。

2026-05-19 深度调研(三个并行 Explore agent 全管线 trace + claudecode 完整对照)发现:

1. **数据层 cache miss 只是 ~3-5% 总开销** — 不是 SSH 2-3s 的主导因素
2. **D2.A/B/C 三选 D2.C 是关于 selection 机制 port** — 跟 SSH 渲染性能**无关**
3. **真正的 ~80% 总开销** 来自 KodaX `tui/substrate/ink/` 渲染底层缺失了 claudecode 的 7 项核心优化:`nodeCache` blit / Packed Int32Array Screen / `markDirty` propagation / `screen.damage` bounding box / `Output.charCache` 跨帧 / `StylePool.transition` 缓存 / 16ms throttle
4. **原 Phase 2-5 计划完全没覆盖**这些底层优化 — 即使全做完,SSH 仍会卡

错误根因:静态代码分析定位 root cause 时**没 trace 到 engine 层 `render()` 之后的屏幕应用/写屏阶段**(`applyCellFrame` / `cellLogUpdate.render` / `applyDiff` / `stdout.write`)。Bench 设计也是错的 — 只测 `buildTranscriptRenderModel` inner function；后续 `onRender` bench 也必须注意 `onRender` 在 `applyCellFrame` 之前触发，不能当作完整端到端 wall-time。

### 教训(写入 feedback memory)

- bench 必须测端到端 wall-time,只测一个 inner function 会高估修复效果
- claudecode 对标必须 trace 到底层数据结构 / 缓存层,看到"已 port cell-renderer" 不代表对齐
- ADR 跨多次调研时必须可迭代 — 不要让基于不全调研的决策"既成事实化"
- 复杂渲染管线诊断必须用多 agent 并行 + 互相对照 + 对比参考实现

参考:[[feedback_layer1_measurement_before_optimization]] / [[feedback_no_guessing_api_names]]

### 后续

- 数据层 cache miss 修复(Phase 1)**保留** — 是真实优化,无回退
- SSH 2-3s 卡顿的完整修复见 **ADR-028**(底层渲染 perf port,Phase A-E,13-20 工作日)
- `docs/features/v0.7.41.md` FEATURE_172 status 同步更新

---

## ADR-028: KodaX 渲染底层 — Port claudecode 的 7 项核心 perf 优化 (FEATURE_172 Phase A-E, v0.7.41+)

**Status**: Drafting (2026-05-19; pending user SSH 实测 + 工作日预算确认)

### 2026-06-04 校正：Windows Terminal transcript 卡顿根因

本 ADR 2026-05-19 版的方向仍然有价值（渲染层比数据层更关键），但有三处判断已经被代码复查推翻或收窄：

1. **`onRender` 不是完整渲染管线终点。** 当前 `engine.js` 在 `render(rootNode, ...)` 之后立刻调用 `options.onRender?.({ renderTime })`，随后才进入 `applyCellFrame(frame)` / `cellLogUpdate.render` / `applyDiff` / `stdout.write`。因此 `renderTime` 和基于 `onRender` 时间戳的 wall-time 不能证明终端写屏不慢；它们漏掉了最可疑的同步写屏阶段。
2. **`benchmark/perf/repl-render-engine-e2e.bench.ts` 的“端到端”说明不准确。** 该 bench 的 `wallTime = rerender -> onRender callback`，不覆盖 `applyCellFrame` 和真实 `stdout.write` 完成时间。`bytes` 统计仍可用于观察写入量，但不能把 `wallTime - rendererTime` 解释为 apply/write 成本。
3. **assistant 正式输出和 thinking 历史行没有明显不同的 React 渲染分支。** 二者在 transcript 中都进入 `TranscriptRowRenderer`，差异主要是 color / italic / header。若 Windows Terminal 中“大段中文正式输出”比“大段英文 thinking”更卡，根因应定位为：Windows/degraded_vt 仍启用 virtual transcript + streaming renderer，滚动/流式每帧重建并写虚拟屏幕；正式输出的 CJK 宽字符在 Windows Terminal/ConPTY 真实写屏阶段放大阻塞。不是 `assistant` item 类型本身更慢。

修正后的根因表述：

> 在 Windows Terminal / degraded_vt 上，KodaX 仍把 transcript 和 streaming preview 放进 virtual fullscreen/managed viewport。历史 item 虽然不变，但滚动和流式时当前可见窗口仍会走 `renderNodeToOutput -> Output.get()/getGrid -> outputToScreen -> cell diff -> stdout.write`。大段中文正式输出触发宽字符与真实终端渲染成本，阻塞 Node 主线程，spinner 因而卡顿。Thinking 英文走同一 KodaX 代码路径，但真实终端写屏成本低，所以不明显卡。

后续验证必须补真实 TTY 分段 trace：`render()`、`output.get()`、`outputToScreen()`、`applyCellFrame/cellLogUpdate.render`、`applyDiff/stdout.write` 分开计时，并同时记录 viewport、visible rows、CJK/wide-char 比例、bytes。不要再只用 `onRender.renderTime` 判断是否修复。

### 背景

ADR-027 把 SSH `kodax -c` 长 session 2-3s/frame 卡顿的根因定位在数据层 `buildTranscriptRenderModel` cache miss,Phase 1 修复后实测数据层 200 items 从 28ms 降到 0.5ms,但**未端到端验证 SSH 体验**。

2026-05-19 三个并行 Explore agent 全管线 trace + claudecode 完整对照后发现:数据层只占总开销 ~3-5%,真正瓶颈在 KodaX `tui/substrate/ink/` 渲染底层。

### 每帧 cost 分解(200 history items / SSH)

| # | 阶段 | KodaX 当前 cost | claudecode cost | 占比 | KodaX 缺失的优化 |
|---|---|---|---|---|---|
| ① | `buildTranscriptRenderModel` text-wrap | ~0.5ms(P1 后) | N/A | ~0% | (已修复) |
| ② | React reconciliation | ~30-50ms | ~5-10ms | ~5% | `markDirty` propagation + per-row memo(P1.3 部分修) |
| ③ | Yoga calculateLayout | ~20ms | ~5ms | ~3% | Yoga 内部 incremental(已有) |
| ④ | `Output.getGrid` 每帧重建 | ~50-100ms | ~5ms | ~12% | **`Output.charCache` 跨帧** |
| ⑤ | `setCellAt` `cells.slice()` per cell | ~80ms(4000 cells × N slice) | ~0.5ms | ~12% | **Packed `Int32Array` Screen + `TypedArray.set` blit** |
| ⑥ | `diffEach` 全屏 walk | ~16-65ms | ~1ms | ~10% | **`screen.damage` bounding box** |
| ⑦ | `renderNodeToOutput` 全树递归 | O(N) per frame | O(dirty) | **~55%** | **`nodeCache` blit short-circuit** |
| ⑧ | SSH round-trip / ConPTY | ~100-300ms(同) | ~100-300ms(同) | — | (不可在 KodaX 改) |
| **总 wall-time** | | **~400-800ms/frame**(80ms tick 跑不动 → 堆积 → 2-3s) | **~115-330ms/frame**(80ms tick 跑得动) | — | — |

(KodaX cost 是基于 cell-screen.ts:103 `setCellAt`、output.js:80 `getGrid`、render-node-to-output.js:71 `renderNodeToOutput` 三个 agent 的代码 trace + claudecode 对照推断。Phase A 开工前必须先端到端 wall-time bench 校准实测值。)

### 决策 — 按优先级 port claudecode 7 项优化

**Critical(必做,决定 SSH 流畅与否)**:

- **C1. `nodeCache` blit short-circuit**(最大杠杆 ~55%)
  `WeakMap<DOMElement, ScreenRect>` 缓存每个 React node 的 (x, y, w, h)。clean subtree(`!node.dirty` && layout 未变 && `prevScreen` 在)调 `output.blit(prevScreen, x, y, w, h)` `TypedArray.set` 拷贝 + return,**不进 children 递归**。
  参考:`c:/Works/claudecode/src/ink/node-cache.ts`(55 行)+ `src/ink/render-node-to-output.ts:454-481` blit 短路逻辑

- **C2. Packed `Int32Array` Screen**(~12% + C1 的 enabler)
  替换 `Cell[]` 数组 + `cells.slice()` per cell(O(N²))为 `Int32Array(width*height*2)`(charId + style+hyperlink+width 打包)。blit 用 `TypedArray.set`,diff 用整数比较。**C1 的 `output.blit` 需要 TypedArray.set,所以 C2 是 C1 的前置。**
  参考:`c:/Works/claudecode/src/ink/screen.ts`

- **C3. `markDirty` propagation + renderer dirty-only recursion**(~5%,C1 的 enabler)
  `commitTextUpdate` 时 `markDirty(textNode)` 走 ancestors;`renderNodeToOutput` 检查 `node.dirty`,clean subtree 走 C1 blit 短路。
  参考:`c:/Works/claudecode/src/ink/reconciler.ts` commitTextUpdate

- **C4. `screen.damage` bounding box**(~10%)
  `Output` 记录本帧实际写入的 cell 范围;`diffEach` 只扫这个矩形,不走 max(prev.h, next.h) 全屏。
  参考:`c:/Works/claudecode/src/ink/output.ts` damage tracking

**Important(强烈建议)**:

- **I1. `Output.charCache` 跨帧持久化**(~12%,和 C4 配合放大)
  Line 文本的 tokenize + grapheme clustering 结果跨帧缓存,clean line 不重 tokenize。
  参考:`c:/Works/claudecode/src/ink/output.ts` charCache

- **I2. `StylePool.transition` 缓存**(~2-5%)
  ANSI escape 转换字符串缓存(`Map<fromId * 0x100000 + toId, string>`),零分配 after warmup。
  参考:`c:/Works/claudecode/src/ink/screen.ts:153-162`

**Nice-to-have(锦上添花)**:

- **N1. `FRAME_INTERVAL_MS` 33→16**(30 FPS → 62.5 FPS)— 一行常量改动,需 Phase B 完成后才有意义
- **N2. `renderScrolledChildren` viewport culling 强化** — render-time 视口外 children 完全跳过

### 不做(已评估否决)

- **完整 port claudecode ink fork** — KodaX 当前已 fork ~25k 行 tui/,完整 rewrite scope 过大,违反"add code cautiously"
- **D2.A / D2.B / D2.C selection 机制 port**(ADR-027 撤回内容)— 跟 SSH 卡顿**无关**,纯 UX parity issue,可按需独立排期(非本 ADR scope)
- **只做 C1 不做 C2** — `output.blit` 需要 `TypedArray.set`,Cell 对象数组无法直接用,杠杆失效

### Phase 节奏

每 Phase 一个 atomic commit + golden byte-equal + end-to-end wall-time bench 三次取中位(perf 噪声大):

| Phase | 内容 | 工作日估算 | 风险 | 前置 |
|---|---|---|---|---|
| **Phase A** | C2 Packed Int32Array Screen — 重写 `tui/substrate/ink/cell-screen.ts` + 所有 consumer + golden bit-equal tests | 3-5 | **高** — substrate 数据结构,影响面广 | (无)|
| **Phase B** | C1 + C3 nodeCache blit + markDirty propagation + render-node-to-output dirty-only walk(最大性能杠杆) | 4-6 | **高** — 渲染核心改动 | Phase A |
| **Phase C** | C4 `screen.damage` bounding box | 2-3 | 中 | Phase A |
| **Phase D** | I1 + I2 Output.charCache + StylePool.transition cache | 2-3 | 低 | Phase A |
| **Phase E** | N1 + N2 throttle 调整 + viewport culling 强化 | 1-2 | 低 | Phase B |
| **Soak** | 24h dogfood + 端到端 SSH wall-time bench 三次取中位 | 1 | — | A-E 全过 |
| **总计** | | **13-20 工作日(3-4 周)** | — | — |

(参考 ADR-027 错过的工作量预估 21 工作日:那 21 工作日是错配 — Phase 1-2 解 3-5% cost、Phase 3-5 是 selection 机制 port 跟 perf 无关。本 ADR 的 13-20 工作日**全部覆盖 perf 杠杆**。)

### 保障(Layer 0/1/2/5,参考 ADR-027 验证过的结构)

- **Layer 0 — Baseline**:补 **真实端到端 wall-time bench / trace**。不能把 `engine.onRender` 当作全链路终点；必须分段测 `render()`、`applyCellFrame`、`applyDiff/stdout.write`，并记录 stdout.write 次数、bytes、viewport、visible rows、wide-char 比例。当前 `benchmark/perf/repl-render-perf.bench.ts` 只测 inner function,`benchmark/perf/repl-render-engine-e2e.bench.ts` 又停在 `onRender` 时间戳，二者都不足以作为修复 gate。
- **Layer 1 — TDD per phase**:每 phase RED → GREEN。golden byte-equal 是硬底线。
- **Layer 2 — Phase gates**:每 phase 完成必须(a) Layer 0 golden 全 byte-equal PASS;(b) end-to-end wall-time bench 不退化 >5% vs 上 phase 末;(c) phase-specific 测试 PASS。
- **Layer 5 — 24h soak + SSH 实测**:用户 SSH 长 session 实测体验改善。

### 端到端 Bench Contract(Phase A 启动前)

**Bench harness shipped** 2026-05-19:`benchmark/perf/repl-render-engine-e2e.bench.ts` — 通过 KodaX 真实 `render()` 入口 + mock stdout(timestamped writes)+ `onRender` callback 同步。**2026-06-04 校正**：该 bench 的 `wallTime` 实际是 `rerender → onRender callback`，覆盖 React reconcile / Yoga / renderNodeToOutput / outputToScreen，但 `onRender` 在 `applyCellFrame` 之前触发；因此它不覆盖 `cellLogUpdate.render` / `applyDiff` / 真实 `stdout.write` 完成时间。run via `npm run bench:perf:e2e`，但不要把结果当完整端到端写屏耗时。

**Baseline 实测**(`benchmark/perf-baselines/baseline-e2e-<sha>.json`,Win11 / Node v24.13.1 / x64,viewport 120×40,30 ticks × 45ms gap per tier):

**mainscreen mode**(Windows SSH 路径 / `KODAX_FULLSCREEN=0` / `<Static>` 启用):

| items | wallTime p50 | wallTime p95 | rendererTime p95 | bytes p95 / tick |
|---|---|---|---|---|
| 50 | 7.51ms | 9.03ms | 2.62ms | 0B |
| 100 | 13.31ms | 15.29ms | 4.28ms | 0B |
| 200 | 21.83ms | **25.39ms** | 4.70ms | 0B |
| 400 | 39.83ms | 47.04ms | 5.32ms | 0B |
| 800 | 75.61ms | **84.35ms** | 6.60ms | 0B |

**windowed mode**(Linux SSH 路径 / virtual fullscreen / `<Static>` bypass):

| items | wallTime p50 | wallTime p95 | rendererTime p95 | bytes p95 / tick |
|---|---|---|---|---|
| 50 | 44.44ms | 45.79ms | 6.09ms | 10B |
| 100 | 47.74ms | 49.72ms | 5.64ms | 10B |
| 200 | 56.75ms | **90.17ms** | 6.51ms | 10B |
| 400 | 41.49ms | 45.67ms | 6.89ms | 0B |
| 800 | 78.59ms | 84.77ms | 8.14ms | 0B |

**关键发现**:

1. **bytes per tick ≈ 0-10B 只能说明 mock bench 场景下 diff 输出少**。它不能证明真实 Windows Terminal / ConPTY 写屏不慢，也不能覆盖 CJK 宽字符 glyph shaping / terminal repaint 成本。
2. **rendererTime(engine 内部 Yoga + renderNodeToOutput + outputToScreen)只有 5-8ms** — 这只覆盖 `onRender` 之前的阶段；不能用它排除 `applyCellFrame` / `applyDiff` / `stdout.write`。
3. **wall-time 跟 rendererTime 的差(20-80ms)不能再归因到 `applyCellFrame`**。该 bench 的 wall-time 时间戳停在 `onRender` callback；真正的屏幕应用/写屏阶段未被纳入 wall-time。需要补真实 TTY 分段 trace 才能定位。
4. **windowed mode at 200 items: 90ms p95** — **已经超过 80ms flush 窗口**,会开始 backlog
5. **mainscreen at 800 items: 84ms p95** — 同上,刚好饱和
6. **windowed mode 在小 items(50-100)反而比 mainscreen 慢 5×** — `<Static>` bypass 后所有 items 进主 React tree,固定 overhead 大

### Phase 路线修正(基于实测数据)

旧 bench 显示 **Phase 1 后 200 items mainscreen `rerender -> onRender` = 25ms p95**，远小于 ADR-028 草稿假设的"400-800ms/frame"。2026-06-04 校正后，这个数字只能说明 `onRender` 前半段较快，不能代表完整写屏 wall-time。两种解释调整为:

(a) **Phase 1 改善了数据层和 onRender 前半段** — 但不能证明真实终端写屏已可接受。
(b) **bench 没复现真实症状** — 可能与:未计入 apply/write / mock stdout 不模拟 Windows Terminal CJK 宽字符渲染 / viewport rows / 实际 message 复杂度 / 多 commit 在 throttle window 内 coalesce / 真实 streaming 频率 ≠ 45ms 间隔 / SSH round-trip 叠加 等因素相关。

**修正后的 Phase 启动门槛**:

- 用户 SSH 实测 Phase 1 后体验 → 若 200 items 流畅,Phase A-E 转 deferred 到 800+ items 卡顿场景
- 若仍卡 → 用 bench 复现并定位(可能需要扩 bench 覆盖更复杂 fixture)
- 旧 onRender bench 目标仅保留为前半段渲染参考；真正 gate 需等真实端到端 trace 补齐后重设:

| Items | 当前 mainscreen `rerender -> onRender` p95(P1 后) | Phase B 参考目标 | Phase D 参考目标 |
|---|---|---|---|
| 200 | 25.39ms | ≤10ms | ≤5ms |
| 400 | 47.04ms | ≤15ms | ≤8ms |
| 800 | 84.35ms | ≤25ms | ≤10ms |

| Items | 当前 windowed `rerender -> onRender` p95(P1 后) | Phase B 参考目标 | Phase D 参考目标 |
|---|---|---|---|
| 200 | 90.17ms | ≤15ms | ≤8ms |
| 800 | 84.77ms | ≤30ms | ≤12ms |

### Replace ADR-027 D2.C — selection 机制独立 ADR

ADR-027 的 D2.C(port claudecode `selection.ts` + `nodeCache + hit-test`)是**两个独立 concern 错误绑定**:
- `nodeCache` 是渲染 perf 优化(本 ADR C1)
- `selection.ts` 是 mouse selection UX 对齐(跟 perf 无关)

selection 机制 port 如果未来需要做,**独立立 ADR**(暂命名 ADR-XXX),不再绑定 perf scope。

### Rollback

每 Phase atomic commit pushed to origin。`git revert <commit>` 回上 phase 末。**无 dual-path runtime flag**([[feedback_no_parallel_refactor_paths]])。

Phase A/B 之间不能跳 — C2 是 C1 的前置(`output.blit` 需要 `TypedArray.set`)。
Phase C/D 互相独立 — 可并行(不同文件)。
Phase E 是 nice-to-have — 任何时机都可独立做。

如 Layer 5 实测 Phase A+B 后已经流畅,Phase C-E 可降级 future work,本 ADR 转 "Accepted, deferred"。

### 替代方案 — 如 Phase 1 实测已够流畅

用户 SSH 实测 Phase 1 修复后,如已从 2-3s/frame 降到 ≤500ms/frame 且主观可接受:
- Phase A-E **不必做**
- 本 ADR 转 "Accepted, deferred to v0.8.x"
- KodaX 在 200-500 items 区间继续运行;1000+ items 时再启动 Phase A-E

(实测路径:用户 SSH 200/400/800 items session 主观判断 + 可选 `time` 命令 + 可选 KodaX 内部 timing log)

### 与其他 ADR 的关系

| ADR | 关系 |
|---|---|
| ADR-027 | 本 ADR supersedes 027 关于 SSH lag 根因诊断 + Phase 2-5 计划。027 Phase 1 数据层修复保留 |
| FEATURE_057 Track F (cell-level renderer) | C2 Packed Int32Array Screen 是 Track F 自然延伸 — Track F port 了 `log-update.ts`,本 ADR port 配套的 `screen.ts` + `output.ts` + `render-node-to-output.ts` |
| ADR-021 (agent ↔ coding) | 不冲突 — 本 ADR 完全在 `@kodax-ai/repl tui/` 内部 |
| ADR-026 (`runner-driven.ts` 拆分) | 类似的"多 commit atomic per phase + byte-parity gate"节奏先例 |

### References

- 三 agent 调研结论 chat 2026-05-19(KodaX pipeline trace / SSH path / claudecode pipeline)
- claudecode 关键文件:
  - `c:/Works/claudecode/src/ink/node-cache.ts`(55 行,C1 参考)
  - `c:/Works/claudecode/src/ink/screen.ts`(Packed Int32Array Screen,C2 参考)
  - `c:/Works/claudecode/src/ink/reconciler.ts` commitTextUpdate(C3 参考)
  - `c:/Works/claudecode/src/ink/render-node-to-output.ts:454-481`(C1 blit short-circuit 实现)
  - `c:/Works/claudecode/src/ink/output.ts`(I1 charCache 参考)
- KodaX 当前实现:`packages/repl/src/tui/substrate/ink/{cell-renderer,cell-screen,output-to-screen,viewport-state}.ts` + `tui/core/internals/{renderer,render-node-to-output,output,reconciler,dom}.js` + `tui/core/engine.js`

---

## ADR-029: AMA Compaction Trigger Parity — Top-of-Loop (FEATURE_179, v0.7.42)

**Status**: Accepted 2026-05-20

### 背景

kimi-loop 调查（FEATURE_177/178 上下文）暴露了一个 AMA path 独有的 compaction trigger 时序问题：

- **SA path**（substrate runner 直接执行 Tool loop）一直在**每次 iteration 顶部、LLM call 之前** check `needsCompaction` → 触发压缩。
- **AMA path**（agent-runtime + managed-task + Runner.run wrapper）此前在**每次 `tool_result` append 之后** check —— 即在 LLM 已经返回结果、tool 已经跑完之后才检查。

后果：
1. **Text-only end-of-turn** 不触发 compaction。模型一回合只输出 text、不发 tool call → runner 没有 tool_result append → compaction check 不发生 → 下次 LLM call 仍然带着 over-window 的 history → HTTP 400 / context overflow。
2. **Idle-yield 长 wait**：模型 emit `await_child_task` / `task_stop` 后进入 idle-yield 等待 child message。等待期不跑 tool → 不 check compaction → 等待结束恢复时 context 可能已经远超 trigger。

实测某 zhipu/glm51 长 session 在 text-only 总结回合后 history 涨到 +60K tokens 才在下个 tool 调用时被发现并 emergency-compact，但那次 LLM call 已经先 400 了。

### 决策

把 `compactionHook` 从 "after each tool_result append" 上移到 **"top of every tool-loop iteration, before LLM call"**。具体改动在 `packages/agent/src/primitives/runner.ts`：原本在 line ~783 post-tool-result 触发的 hook 移到 line 587 iteration 入口。

这让 AMA path 的触发节拍 == SA path 的触发节拍：

- **Text-only 回合**：下一轮 iteration 顶部 check → 提前压缩
- **Idle-yield 恢复**：恢复后第一次进入 iteration 顶部 check → 立刻压缩
- **正常 tool-loop**：每轮 iteration 开始都 check，比之前"等到 tool 跑完才 check"提前一步

### 替代方案考量 — 为什么不是 dual-trigger

考虑过保留旧的 post-tool-result trigger 同时加一个 top-of-loop trigger（"两个触发点都触发"）。否决理由：

- 违反 [memory: feedback_no_parallel_refactor_paths](../../memory/feedback_no_parallel_refactor_paths.md)，长期维护两个 trigger 时机会让 compaction 顺序问题难诊断。
- 真正的语义是 "top-of-loop"，post-tool-result trigger 只是历史包袱（pre-managed-task agent.ts 那时 SA/AMA 还没分家，trigger 时机由 agent.ts 直接负责）。
- 两套并存意味着 idempotent check 需要承担 double-execution。`needsCompaction` 不便宜（要 `estimateTokens(messages)`）。

### 实施

`runner.ts` 一处搬迁 + 1 处 doc-comment 重写。完整测试：

- 7 个新 regression tests in `runner-compaction-hook.test.ts`（cover text-only / idle / mixed / hook-throw 等场景）
- 145 个 agent 全测 PASS（含 SA + AMA + handoff + structural-resume）
- `coding/src/task-engine/runner-driven.ts` 上游 wire 只改了一行 comment（hook 接同样的 callback，时机变了不影响 callback 内容）

### 与 ADR-020 (Unified Agent Execution Substrate) 的关系

ADR-020 把 SA/AMA 合并到统一 substrate Runner。本 ADR 是 SA/AMA semantic parity 的最后一块拼图：**trigger 时机也对齐**，不只是 tool dispatch / observer 接口对齐。从此 SA 和 AMA 的 compaction 触发是 bit-for-bit 同步的（同一个 `Runner.run` loop 入口、同一个 hook 调用点）。

### References

- commit `02836a72`
- `packages/agent/src/primitives/runner.ts:587` (new hook location)
- `packages/agent/src/primitives/runner-compaction-hook.test.ts` (regression suite)
- v0.7.42 上下文 §FEATURE_179
- 配套 forensic finding：B = repeated RI（→F180）、C.2 = empty summary（→F181）、C.1 = fast-path stuck on fallback（→F182）。F179 是触发时序的根因修复，F180-182 是压缩内容质量的修复，两组合在一起 cover 大部分 kimi-loop-class 的 compaction 病例

---

## ADR-030: claudecode-Shape Main Agent + Sidecar Verifier Substrate (FEATURE_184, v0.7.45)

**Status**: Accepted 2026-05-21 — Phases A/B/C.1/C.2/C.3/D.1/D.2/D.4 all landed; Phase D.3 (UI affordance) deferred. Layer 2 SHIP gate (a)+(b)+(c)+(d) met on second prompt iteration (treatment 100/100 cells across 5 alias × 4 case × 5 run; LLM-judge audit 0% disagreement). Full ship details: [v0.7.45.md §Phase D.4 SHIP outcome](features/v0.7.45.md#phase-d4-ship-outcome-2026-05-21).

### 背景

当前 AMA H2 harness 把 verification 实现为一个 **role**：Worker → `emit_handoff` → Evaluator → `emit_verdict` → 状态机回归。Evaluator 与 Worker 同 Runner session、继承完整 message history、按 H1/H2 模式做 spot-check 或 full verification，verdict ∈ {accept, revise, blocked} 驱动下游 `recorder.verdict`、`deriveFinalStatus`、TodoStore auto-handle、UI label、session-restore filter。

这套设计在 2026-05 暴露三个结构性问题：

1. **zhipu/glm51 intent-vs-action floor**（[memory: project_zhipu_send_message_floor](../../memory/project_zhipu_send_message_floor.md) / [project_feature_167](../../memory/project_feature_167_evaluator_verdict_fallback.md)）— Evaluator 继承 assignment 的 model，因此 assignment=zhipu 时 Evaluator=zhipu。实测 first-turn `emit_verdict` 0/5、retry 0/5。FEATURE_167 B2 合成 `accept` 兜底等同 **整个 verification gate 对 zhipu 静默失效**。换 prompt 不可调（[`feedback_model_structural_floor_not_prompt_tunable`](../../memory/feedback_model_structural_floor_not_prompt_tunable.md) 验过 3 wordings × 5 runs = 0 PASS）。
2. **Role-as-handoff 脚手架脆弱**：[`role-prompt.ts:843-927`](../packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts) Evaluator case 拼装 ~15 个 section，其中 contract / metadata / handoff timing / CHILD-TASK WAIT DISCIPLINE 等接近一半都是"给 role-as-handoff-target 准备的脚手架"。v0.7.38 的 child-task wait discipline hotfix 就是时序契约脆弱的化石证据。
3. **与 claudecode 不对齐**：claudecode 没有 Evaluator role；其 `queryLoop`（[query.ts:241](file:///c:/Works/claudecode/src/query.ts)）是单循环，模型不再 emit `tool_use` → 终止。verification 通过 **`Stop hooks` + `blockingErrors`**（[stopHooks.ts:269-280, query.ts:1282-1305](file:///c:/Works/claudecode/src/query/stopHooks.ts)）实现：脚本判 "没做完" 返回 `blockingErrors` → harness 合成 user message → loop continue。`preventContinuation` 是 halt-and-surface 形态。**没有任何 role 状态机**。

### 决策

把 KodaX 主 Agent 改造为 claudecode-shape 单循环，同时在 agent 层提供 **Stop Hook primitive**（`RunOptions.stopHook`），让 Sidecar Verifier 作为 Stop hook 的 LLM-driven 实现替换 Evaluator-as-role。

**核心架构变化**：

```
当前（v0.7.42）：
  User → Worker(role) → emit_handoff → Evaluator(role, same session) → emit_verdict
         ↑__________________ revise 回路 ________________________________|

v0.7.45 后：
  User → Main Agent(single queryLoop) → 模型自然停（无 tool_use 或 signal:COMPLETE）→
         agent-layer stopHook → Sidecar Verifier(独立 sideQuery LLM call, 独立 context) →
            accept → 交付 user
            revise → harness 合成 user msg + continue loop (≤ 2 次 reanimate)
            blocked → halt + surface 给 user
```

**关键设计选择**：

- **Stop hook 在 `@kodax-ai/agent` 层**：与 `compactionHook` / `beforeNextTurn` / `onAgentSwitched` 并列，进 `RunOptions`。理由：`genericRun` (claudecode `queryLoop` 等价物) 已经在 agent 层 [`runner.ts`](../packages/agent/src/primitives/runner.ts)；FEATURE_159 MessageQueue 立下 "SDK-grade observable substrate" 先例；ADR-021 明文 "agent framework should be independently consumable"；FEATURE_121 layer-independence 测试保证不漏到 coding 层。
- **Sidecar Verifier 在 `@kodax-ai/coding` 层**：concrete LLM judging 是 coding-specific（要看 file edits、tool_use 摘要、scout artifact），不该 generalize 到 agent 层。
- **Extension API 桥接**：[`ExtensionHookMap`](../packages/coding/src/extensions/types.ts) 新增 `turn:complete` hook，返回值 `void | string | {abort, reason}` 三态对应 accept / blockingErrors / preventContinuation。让用户写的 extension 也能消费同一接口。
- **Reanimate 预算**：硬 cap 2 次（同 [`feedback_eval_pilot_before_scale`](../../memory/feedback_eval_pilot_before_scale.md) 风格的保守预算）。耗尽 → halt + surface 给 user 让用户决定继续提示还是修改需求。
- **Sidecar context 装配**：当轮全部 user query（完整）+ rolling buffer（last N 条 message） + key artifact（file edit path+diff hint、tool_use 名称序列、scout/handoff metadata）。**不**全量 history 重放（成本不可控）。
- **Sidecar model 与 main agent 解耦**：Sidecar Verifier 可独立选 model family（默认 strong family），绕开 zhipu intent-vs-action floor。

### 替代方案考量

#### A. 保留 Evaluator-as-role，仅修 B2 兜底从 accept 改 revise

**否决**：能修 "静默假阳" 病征但不解 zhipu structural floor 根因 — Evaluator-as-role 仍然要 emit_verdict，zhipu 仍然 0/5，B2 改 revise 后变成"永远 revise 不收敛"。是症状治疗而非根治。

#### B. 把 Evaluator 改成 SDK 上层调用，main agent 不变

**否决**：意味着 KodaX 维护两套 verification 形态（CLI 用 role-handoff、SDK 用 Stop hook 风格），违反 [`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md)。

#### C. 通用 "SidecarRegistry" 模块吃所有 sidecar（compaction / stall / auto-mode / verifier / btw）

**否决**：[调查](../../memory/) 显示三个真 LLM sidecar（compaction / F178 stall / auto-mode classifier）在 4 个维度（trigger 时机 / output 形态 / 延迟契约 / context 装配）上**全不重合**：

| | 触发 | 输出 | 延迟 | 上下文 |
|---|---|---|---|---|
| Compaction | between-turns / token 阈值 | replace messages | fully blocking | 全 transcript |
| Stall (F178) | post-tool / L1 信号 | nudge string | fire-and-forget 5s | 16-msg window |
| Auto-mode | pre-tool / 每次工具调用 | verdict allow/block/escalate | speculative 500ms | 极简投影 |
| Verifier (本 ADR) | turn-end / signal:COMPLETE | accept/revise/blocked | speculative 但宽容 | 当轮 query + buffer + artifact |

这是 eval 验过的 load-bearing design choices，不是巧合。强行抽 `SidecarModule` = swiss-army 参数 surface 81 种组合无简化收益，违反 CLAUDE.md "abstract after 3+ uses"（这恰是反面教材 — 3 个用例证明**不能**抽象）。

**真正的共享底层已经存在**：[`sideQuery`](../packages/llm/src/side-query.ts) 提供独立 cost-bucket / timeout / abort propagation / provider isolation。Verifier 直接用 `sideQuery` + Stop hook 这两个共享 primitive，不再多造 module。

#### D. Dual-path：保留 Evaluator-as-role 同时加 Sidecar Verifier

**否决**：违反 [`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md)。Recorder.verdict 同时有两个 source 会让 deriveFinalStatus 二义性、TodoStore 双触发、UI label 模糊。

#### E. Verifier verdict-outcome 落 JSONL log（受 MetaCogAgent 论文 5b 启发）

**否决**：[MetaCogAgent](https://arxiv.org/pdf/2605.17292) 论文 Section IV-B 建议把 verifier verdict + 最终 task outcome 配对落盘，方便后续算 verifier 准确率。在 KodaX 上这是不必要的重复：

1. **session-lineage 已经记录**：`packages/session-lineage/` 把每个 session 的 verdict slot + final outcome 落到磁盘 — 想算 verifier 准确率从 session-lineage 拉数据就够，不需要额外 JSONL stream
2. **production user 不会自己分析**：KodaX 是单用户 CLI 不是 SaaS dashboard；用户不会 grep 自己的 JSONL 算 verifier accuracy
3. **Layer 2 eval raw dump 已覆盖**：`os.tmpdir()/kodax-eval-dumps/` 落盘所有 eval call 的 raw output，分析需要时去那里找
4. **违反 minimalist 原则**：加一个 runtime logging pipeline 不解决任何当前 pain，是"为假设需求设计"

#### F. Verifier 输出 0-100 confidence-in-verdict score（受 MetaCogAgent 论文 5c 启发）

**否决**：MetaCogAgent Section III-B 让 agent 自评 0-100 confidence，配 historical capability profile 算 hybrid score。把这套搬到 KodaX sidecar verifier 上有四个问题：

1. **三态 verdict 已经分级**：`accept`/`revise`/`blocked` 本身就是粗粒度 confidence ladder（高/中/低），再叠加 0-100 是 over-engineer
2. **verbalized confidence 已知失校**：MetaCogAgent 论文自己证明（Section III-B / Ablation Table IV）verbalized confidence 单独使用比 hybrid 弱 4.3pp，且 ECE 在 hard task 上飙到 0.132。KodaX 不打算（也不该）维护 capability profile（违反 minimalist），所以 confidence 只会是 raw verbalized，已知不可靠
3. **reanimate budget 已经兜底"不确定"case**：sidecar fail-open accept + cap=2 reanimate budget 已经覆盖"我也不太确定"的场景 — 模型下一轮会再判一次。confidence 字段在这套机制里没有放置之处
4. **引入伪精度风险**：用户看到 "confidence=78" 会过度解读，但实际 78 vs 82 没有可解释的差异

**搁置**：5b/5c 不进 FEATURE_184 后续 follow-up，不进 v0.7.46+ roadmap。MetaCogAgent 论文的核心架构（pre-execution routing）跟 KodaX post-execution verification 是不同问题，论文里间接支持"独立验证比 self-judge 强"的发现不需要靠 5b/5c 形态承载 — Stop-hook + cross-family model override 已经覆盖。

### 实施分相

**FEATURE_184 phased commits**（参照 FEATURE_178 4-commit 模式）：

| Phase | Scope | LoC 估算 | 阻塞下游 |
|---|---|---|---|
| **A** | `@kodax-ai/agent` `RunOptions.stopHook` primitive + `genericRun` 入口调用 + 7 个 regression test | ~80 | Phase B/C |
| **B** | `@kodax-ai/coding` `ExtensionHookMap.turn:complete` bridge + CAP contract test（CAP-021）| ~50 | Phase C |
| **C** | Main Agent shape migration：删除 Worker→Evaluator handoff state machine（`EVALUATOR_AGENT_NAME` 注册 / role-prompt evaluator case / FEATURE_165 handoff gate / FEATURE_166 label flip / FEATURE_167 B0/B1/B2 fallback）+ Stop hook 在位但 verifier 未注册（"无验证主 Agent"中间态可独立 ship） | ~400 删 + ~50 改 | — |
| **D** | Sidecar Verifier 作为 Stop hook 的 LLM consumer + 接 `recorder.verdict` 替代下游 + `<verifier-status>` UI affordance | ~200 + prompt eval | — |

Phase A 独立可 ship（claudecode-style infra in agent 层，零行为变化）。Phase B 独立可 ship（extension surface 增量）。Phase C 是大重构核心，**ship 时无 verification gate**，等价于 [`feedback_refactor_parity_baseline`](../../memory/feedback_refactor_parity_baseline.md) 的"重构平价是质量底线" — Phase C 不能 ship 到 Phase D ready 之前。**Phase C + D 必须同 release 落地**，但可分多 commit/push 独立 review。

### 与既有 ADR/FEATURE 的关系

- **ADR-006**（H2 = Planner → Generator ↔ Evaluator）：被本 ADR superseded for AMA H2 worker path。Planner 仍是 in-flow role（不进 sidecar），Generator/Worker 改 claudecode-shape，Evaluator 角色废止 → 替换为 Sidecar Verifier。
- **ADR-020**（Unified Agent Execution Substrate, FEATURE_100）：兼容。Sidecar Verifier 用同一 Runner substrate，只是不再作为 role 进入 chain。
- **ADR-021**（@kodax-ai/agent vs @kodax-ai/coding 边界）：本 ADR 落 stopHook 到 agent 层符合该 ADR 的层职责规则。
- **ADR-029**（Compaction trigger top-of-loop）：无冲突。compactionHook 和 stopHook 并列在 `RunOptions`，触发时机正交（top-of-loop vs end-of-turn）。
- **FEATURE_114**（AMA Harness V2 Worker+Evaluator）：v0.7.36 把 Evaluator 保留为 structural gate；本 ADR 是该决策的反转 — FEATURE_114 当时的论据是 "Evaluator stays a separate structural gate even in V2"，但 v0.7.42 zhipu 数据证明 role-form 的 gate 不可靠，sidecar-form 用 model-decoupling 才能让 gate 真实有效。
- **FEATURE_165/166/167**：本 ADR 落地后这三个 feature 的代码全部 die（handoff gate / label flip / terminal-verdict fallback）。三者的测试套保留转化为 "Sidecar Verifier 接管之后的等价行为" 回归测试。
- **FEATURE_190 (v0.7.43, shipped 2026-05-23) — F184 Cleanup Tail**：本 ADR Phase C/D 完成后 `emit_handoff` 工具 + Worker `EVALUATOR HANDOFF` prompt block 作为 load-bearing dead code 残留（emit_handoff 是 V2 chain 唯一 terminal signal，仅删 prompt 会让 text-only 终止跑到 MAX_TOOL_LOOP_ITERATIONS 才抛）。F190 5-phase 清理：(0) NIL-conflict 配线 / (1) text-only 终止 canonical-path ratification / (2a-2c) prompt rewrite + 200-cell panel + 3-judge audit evidence-driven SHIP / (3) tool surface deletion (`handoffEmit`/`emitHandoff`/`EMIT_HANDOFF_TOOL_NAME`，+52 −178 LoC) / (4) test rewrites (9 files, +279 −717 LoC) / (5) docs + memory。FEATURE_165 pending-children gate 语义经 idle-yield 自然 subsume（Worker text-only 终止 + 子任务未完 → `detectIdleYield` 返 true → runner wait + resume，与原 gate 同观感）。`recorder.handoff` / `IdleYieldSnapshot.hasEmittedHandoff` 等公共类型字段保留 vestigial（永远 false post-Phase-3），删除超出 F190 scope 故 defer。Layer 2 SHIP gate：C1 V_new = 25/25 (100%)、C2 V_new = 24/25 (96%)，C3+C4 case-design-saturated（V_baseline 同样退化）按 [[feedback_pre_registered_gate_saturation]] 不阻 SHIP；audit drop-C4 4.4% disagreement DATA VALID。详见 [v0.7.43.md §FEATURE_190](features/v0.7.43.md#feature_190-feature_184-cleanup-tail--text-only-termination--emit_handoff-tool-surface-removal--evaluator-prompt-sweep)。
- **FEATURE_193 (v0.7.43, shipped 2026-05-23) — V1 Chain Full Retirement**：本 ADR Phase C.1+C.2 在 v0.7.42 退役了 in-chain Evaluator 角色，但 V1 的 Scout / Planner / Generator 三个 chain agent + 它们的 role prompts + V1 emit tools (`emit_scout_verdict` / `emit_contract`) + 入口路由分支 + `KODAX_HARNESS_V2` env flag 当时仍以六种残留形态留在 codebase（用户 prompt 不可见，但 ~26 files / ~50 tests / ~2000-3000 LoC 死代码）。F193 闭环 V1 退役长尾：10 commits dependency-ordered atomic ship —— test-first commit 1 (`9fb07d67`, −2577 LoC) → entry-routing 简化 commit 2 (`c5d4b829`) → V1 chain agent declarations 删 commit 3 (`dcac55ea`) → V1 role prompts + emit tools 删 commit 4 (`ef82e99c`) → SDK barrel + V1 eval archive commit 5 (`c556d46d`) → post-review dead-code residual cleanup commits 6-10（commit 6 修 2 个 HIGH 死代码分支；commits 7-8 修 4 个 RISK 运行时死代码 + 4 个 dead export/interface field；commits 9-10 ADR-030 cross-ref + HLD.md deprecation banner + 8 处 stale JSDoc + `KODAX_HARNESS_V2` migration notes）。Aggregate ~−4500 LoC net deletion across ~30 files。**Zero V2 runtime behavior change**: V2 (`chain.worker` 唯一入口路径) byte-identical to pre-F193 default route。`KODAX_HARNESS_V2=false` env opt-out 后兼容（silently ignored，shell config 不会破）。V1 type union members (`harnessProfile: 'H0_DIRECT' | 'H1_EXECUTE_EVAL' | 'H2_PLAN_EXECUTE_EVAL' | 'PLANNED'`、`roleAssignments[].role` 的 V1 成员、`harnessTransitions`) 保留为 pre-1.0 SDK vestigial（不破坏 destructure-style SDK consumer）。$0 eval cost — V1 是 dead code，删除无需 LLM judge。详见 [v0.7.43.md §FEATURE_193](features/v0.7.43.md#feature_193-v1-chain-full-retirement--scoutplannergenerator-chain-agents--entry-routing--v1-emit-tools)。
- **FEATURE_178 stall sidecar**：当前硬接在 [`runner-driven.ts:651`](../packages/coding/src/task-engine/runner-driven.ts) 通过 `RunnerToolObserver`。**FEATURE_187（planned v0.7.43）** 把 stall sidecar 迁到 `agent-runtime/middleware/stall-sidecar/`、跟 FEATURE_184 verifier 同形（factory + env override + opt-in log），统一 sidecar 接入面。Placeholder 原写 "v0.7.46+, optional"，2026-05-22 promote 到 v0.7.43 — byte-identity prompt 锁兜底 $0 eval、~1-2 工作日。详见 [FEATURE_LIST](FEATURE_LIST.md) §FEATURE_187 + [v0.7.43.md](features/v0.7.43.md#feature_187-stall-sidecar-middleware-unification)。
- **FEATURE_195 + FEATURE_196 (v0.7.43, shipped 2026-05-24) — F184 UX + Content-Aware Fire Gate**：本 ADR Phase C/D 把 verifier sidecar 设计为 default-silent accept（accept 走 session.jsonl 不走 UI；revise / blocked 走 UI），但 v0.7.42 ship 后 user 2026-05-24 实战截图（"你好 → 你好!" 对话）显示 sidecar accept verdict 的 `reason` text 仍以 `> [Evaluator] ...` event-item 渲染到 transcript —— pipeline 三步 (verifier-recorder-bridge `role:'evaluator'` legacy label + payload-builder 写 evidence.entries + InkREPL `buildManagedTaskTranscriptItems` 无差别 render) 把 silent-accept 设计意图漏到 UI 层。F195 单 commit `1b53150e` 落 REPL render filter：`role==='evaluator' AND signal==='COMPLETE' AND !verifierLog ⇒ filter`，opt-in `KODAX_VERIFIER_LOG=1` 复用 F184 Phase D.3 已有 env var；数据层不动 (`recorder.verdict` 仍写 session.jsonl + artifact，replay / debug / scorecard / `kodax sessions` 全完整)；8 新 unit test 覆盖 4 verdict state × 2 mode。**Root cause 修正**：立项 doc 假设 `decidedByAssignmentId='evaluator'`，但 [`payload-builder.ts:218-219`](../packages/coding/src/task-engine/_internal/managed-task/payload-builder.ts#L218-L219) 三元判断 `harness === 'H0_DIRECT' ? 'direct' : verdictStatus ? 'evaluator' : 'worker'` 表明 H0_DIRECT trivial-chat 真实是 `direct`，所以 evidence-entry 是 `buildManagedTaskTranscriptItems` 路径而非 skip-final filter 已处理的 evaluator 路径——这是 F195 设计立项 doc 与生产路径分歧的关键，最终所有 fixture 用 `direct` 对齐生产。F196 4 commits (`10b8b290` gate.ts + 23 unit / `c25ff99c` composedStopHook 集成 + 3 integration / `af7bc588` Layer 2 eval driver + 60/60 PASS / 本 commit docs) 落 deterministic 前置 gate：[`composeGateDecision(ctx, env)`](../packages/coding/src/agent-runtime/middleware/sidecar-verifier/gate.ts) 顺序 Layer 1 `detectActionSurface`(last assistant `tool_use`) → Layer 2 `detectConversationalIntent`(greeting prefix + 长度 ≤20 codepoint + 无 imperative verb 三合取) → escape hatch `KODAX_VERIFIER_ALWAYS=1` → default fire；在 `composedStopHook` `!isIdleYieldTurn` 分支 `observer.sidecarStarted()` 之前调用，`fire===false` 直返 `extensionTurnCompleteHook(ctx)` 不进 sidecar；`KODAX_VERIFIER_LOG=1` stderr `[sidecar-gate] {fire|skip}: <reason>` 复用 F195 env var。**Layer 2 eval $0 vs 立项 $10-15 budget under-spend ~8×**：gate logic deterministic（pure function），Layer 1 unit tests 已 exhaustive 覆盖 gate decision（23 unit + 3 integration），Layer 2 只 buy tuple realism——12 cases × 5 canonical alias × 1 run = 60 cells 全 100% PASS（C1 greeting skip / C2 imperative+zero fire / C3 long fire / C4 no-greeting fire），pilot ark/v4flash × 12 × 1 = 12/12 PASS。**3-judge audit 跳过**：gate decision per cell 是 `actualDecision === c.expectedDecision` 严格等值比较，无 LLM 歧义空间，3-judge majority 适用 LLM-judge 场景不适用 deterministic gate eval (per `feedback_audit_must_see_binding`)。Eval driver retain 为永久 regression sweep（`tests/feature-196-sidecar-content-gate.eval.ts` + `benchmark/datasets/feature-196-sidecar-content-gate/cases.ts`），raw dumps 留 `<tmpdir>` per `feedback_eval_dumps_stay_in_temp` 不入 repo。**与 F184 substrate 关系**：F184 是 substrate（verifier 实例 + stop hook wiring + verdict provider 解析），F195+F196 是 UX layer + 性能 gate——F195 落实 F184 设计意图，F196 把 90% trivial chat 的 sidecar LLM call 用 deterministic regex 前置 skip，降 latency tail (3-10s) + 降 cost。F184 verifier prompt / retry / fail-open 逻辑 byte-identical 未动。详见 [v0.7.43.md §F195](features/v0.7.43.md#feature_195-sidecar-verifier-ui-silent-accept--default-hide-accept-verdict-evidence-entry--transcript-mode-opt-in) + [§F196](features/v0.7.43.md#feature_196-sidecar-verifier-content-aware-gate--action-surface-detector--conversational-user-intent-skip)。
- **FEATURE_215 (v0.7.49) — Generic LLM-Judged Stop-Hook Primitive 下沉（补注，不推翻原裁决）**：concrete LLM judging（domain prompt / file-edit 证据 / verdict 落地 / recorder bridge）仍留 `@kodax-ai/coding`；其**域中立的调用内核**（`invokeLlmJudge` / `createLlmJudgedStopHook` — stream → fuzzy-match → parse → timeout-race → fail-open）下沉 `@kodax-ai/agent` 作为 runtime-middleware 原语，供外部 SDK 使用方在裸 `Runner` 上注入自有 domain prompt 复用。Sidecar Verifier (F184) 与 Stall Sidecar (F178) 退化为注入 prompt/parser/default-verdict 的薄 consumer，消除两处复制粘贴的 `editDistance` + invocation 骨架（`editDistance`/`findFuzzyToolMatch` 现为 agent 单一源）。这是对 [ADR-021](#adr-021-agent-framework-boundarykodax-aiagent-vs-kodax-aicoding)“非 coding agent 也需要 → agent 层”的应用，与本 ADR“不 generalize concrete judging”不冲突。**Zero prompt-byte change / eval non-trigger**：以 `byte-identity-lock.test.ts` + `verifier.test.ts`(19/19 零改动) + `sidecar.test.ts`(31/31) 作等价回归证据。详见 [v0.7.49.md §FEATURE_215](features/v0.7.49.md#feature_215-generic-llm-judged-stop-hook-primitive-下沉-kodax-aiagentsidecar-verifier--stall-sidecar-共用内核抽取)。
- **FEATURE_270 Sidecar/Actor alignment（v0.7.72，2026-07-18 设计与实现补注）**：F270 的 Actor tree 与 ADR-030 的 Sidecar Verifier 是相邻控制面，不是同一 identity。Actor plane 对 delegated Turn、mailbox 和 completion delivery 权威；Runner StopHook 对 root answer verification 权威。Verifier 保持 non-Actor，且只能在 `activeDescendantTurns===0`、当前 root 的 session-scoped task-notification queue 已清空之后运行；同一 readiness 也约束 extension `turn:complete`，因为 intermediate idle-yield text stop 不是 root turn completion。Verifier context 以 `KodaXMessage._taskResult(s)`、Todo snapshot、tool outcome status 和 mutation tracker 组成 bounded evidence envelope；`_synthetic` completion 不得成为 user intent，current query/final text 不在 rolling buffer 重复。任务状态、工具 outcome 和计划状态均按控制面事实而非正确性证明解释。禁止读取 child hidden transcript、抓取 artifact URI 或新增 Sidecar registry。`role:'evaluator'` recorder projection 暂留为 downstream compatibility adapter，未来迁移必须单独 version/inventory，不与 readiness/evidence 修复共用 rollback unit。Layer 1 与 32-call blind A/B 均支持发布；完整实施与 eval 证据见 [v0.7.72 Sidecar alignment design](features/v0.7.72.md#2026-07-18-sidecar-verifier--actor-control-plane-alignment-design)。

### 用户可见影响

- 单 turn task 体验**几乎无变化**：模型 emit text 完成 → Sidecar Verifier 在背景 3-10s 内完成判定 → 90% 场景 accept 直接释放给用户。仅在判 revise 时多一轮模型自动修复。
- UI 增加 `⊙ Verifying...` 短指示器（dim, 不抢眼）。Reanimate 触发时显示 `↻ Retrying with: <reason>` system-style line（dim）。Blocked 显示 `⚠ Cannot verify: <reason>` prominent line。形态对标 claudecode 的 `hook_stopped_continuation` attachment 风格。
- Session restore 行为：旧 session 的 `decidedByAssignmentId: "evaluator"` 历史记录仍可读，但新 session 不再产生该字段 — sidecar verdict 落到独立的 `sidecarVerdict` field（不冲突 schema）。

### References

- 设计调研三路 Explore（KodaX Evaluator role / claudecode 完成机制 / KodaX 现有 sidecar mechanisms / agent-coding 边界）2026-05-20 session
- 设计对话 transcript（用户 Q1-Q5 + 三路 Explore 综合，详见 v0.7.45 设计稿）
- 关键 memory: [`project_feature_167`](../../memory/project_feature_167_evaluator_verdict_fallback.md)、[`feedback_model_structural_floor_not_prompt_tunable`](../../memory/feedback_model_structural_floor_not_prompt_tunable.md)、[`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md)、[`feedback_refactor_parity_baseline`](../../memory/feedback_refactor_parity_baseline.md)、[`feedback_behavioral_vs_semantic_equivalence`](../../memory/feedback_behavioral_vs_semantic_equivalence.md)
- claudecode 参照：`src/query.ts:241,824,1062,1278`、`src/query/stopHooks.ts:269-280,325`
- KodaX 当前 Evaluator wiring：`packages/coding/src/agents/task-engine-agents.ts:41`、`packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts:843-927`、`packages/coding/src/agents/protocol-emitters.ts:90`、`packages/coding/src/task-engine/runner-driven.ts:1721+`（B0/B1/B2 fallback）
- v0.7.45 设计稿 §FEATURE_184

---

## ADR-031: Task-Level Hits Ledger 与 Cross-Session Memdir 分层独立（FEATURE_185, v0.7.42）

**Status**: Accepted 2026-05-20

### 背景

v0.7.42 上下文层连续 ship 了若干 compaction-相关 feature（F177 read-cache、F178 stall sidecar、F179 top-of-loop、F180 RI dedup、F181/F182 summary 抗丢失、F183 PROTECTED 扩容）。本 ADR 关注最后一块拼图 **FEATURE_185**：把 `grep` / `code_search` / `glob` / `bash` 的结构化结果保留在 `artifactLedger.metadata`，渲染进 `[Post-compact: recent operations]` system 消息，让模型 compact 之后**不必 re-grep / re-run** 也能回答历史问题。

v0.7.43 设计稿 §FEATURE_124 同时规划了 **memdir**（claudecode-parity 的 per-project markdown memory：4-type taxonomy + `~/.kodax/projects/<repo>/memory/*.md` + LLM 直接读写）。两者都"把信息保存下来供后续 LLM 读取"，乍看有重叠风险。本 ADR 锁定**为什么不合并**。

### 决策

**F185 ledger 与 F124 memdir 故意是两套独立机制，按 lifecycle 与作用域正交切分**：

| 维度 | F185 Hits Ledger | F124 Memdir |
|---|---|---|
| **作用域** | Task 内（同一 `runManagedTask` 调用） | Project 全局（per git-root，跨 session） |
| **生命周期** | Task 结束随 session entry 序列化进 jsonl，task 复用时载入；不跨 project 流转 | 永久驻留 `~/.kodax/projects/<repo>/memory/`，由用户/LLM 主动 prune |
| **写入者** | Runner（自动 — 每次 `tool_use` + 对应 `tool_result` 进 `extractArtifactLedger` pre-pass，无 LLM 决策） | LLM（显式 — 用 `Write` 工具写 `.md` 文件） |
| **粒度** | 单条 hit / 单次 command exit + tail，结构化 record | 自由格式 markdown，4 type 分类 |
| **更新方式** | 增量 merge by dedup-key（同一个 `target` 多次跑 keep latest enrichment） | 文件级 overwrite by LLM 决定 |
| **预算** | 共享 `POST_COMPACT_TOKEN_BUDGET=50K × ledgerShare=15%` ≈ 7.5K tokens / task | `MEMORY.md` 索引 ≤200 行 / 25KB；per-file 自由 |
| **触发渲染** | 每次 LLM-summarised compaction 之后立刻注入 system 消息 | Session 启动时一次性注入 system 消息（claudecode 也是这样） |
| **示例** | "上次 grep authenticate 在 auth.ts:42 / 78 / login.ts:13" | "user prefers integration tests over mocked unit tests" |

### 替代方案考量

#### 方案 A：把 ledger metadata 写到 memdir 的 `project_*.md`

LLM 在 compaction 时把 hits 写入 `~/.kodax/projects/<repo>/memory/project_recent_searches.md`。

**否决理由**：
- 引入 LLM 写入决策 → ledger 更新依赖 model attention，但 model 在长 session 末尾 attention 已稀缺（这正是 F178/F179 要解决的 stall/compaction 触发问题）。F185 必须是 100% 机械可靠的 batch-extract。
- 触发节拍冲突：memdir 是 session-end manual prune，ledger 是 round-end automatic enrich。强行合并要么 memdir 失去用户控制（被 runner 频繁写入），要么 ledger 失去自动化（被 LLM 偶尔遗漏写入）。
- 作用域错配：搜过 `authenticate` 出现在哪些 path:line 是 **task-internal scaffolding info**，不是 cross-session insight。把它持久化进 memdir 会污染 memory 信噪比，让用户每次 prune 时面对一堆 search artefact。

#### 方案 B：在 ledger 写入时 LLM-judge "是否值得 promote 进 memdir"

每条 ledger entry 加一个 LLM 评分（"this finding is/isn't worth long-term retention"），超阈值 promote。

**否决理由**：
- 每 turn 多一个 LLM call → 上下文层延迟 + 成本失控。
- 评分判别本身是 hard problem，且当前 evidence 还不足（没数据表明 hits ledger 内容的 long-term reusable rate 多高）。违反 [`CLAUDE.md`](../CLAUDE.md) "NEVER add abstractions without 3+ use cases"。
- "promotion path" 这种 implicit cross-layer flow 让人难调试 — 反例：FEATURE_180 RI dedup 之前的 cross-layer leak 就是 implicit flow 出过事的化石证据。

#### 方案 C（采纳）：分层 + 显式接口

两套独立，**不互相调用、不共享 storage**，只在 system-prompt 注入点和平共处：
- session 启动注入 → memdir markdown blocks
- compaction 之后注入 → ledger summary block

两块在 system prompt 里**并排存在**，LLM 自行判断哪块跟当前任务相关。这跟 claudecode 的实际做法一致（claudecode 同时有 `extractMemories` markdown 注入 + tool result placeholder，从不让两者互调）。

### 与既有 ADR / Feature 的关系

| 既有 | 关系 |
|---|---|
| **F121 spill-to-file**（v0.7.40） | F185 互补：F121 让超大 raw output 落盘（避免 inline 爆 context），F185 让 path:line + tail 结构化进 ledger（避免 spill 之后失忆）。spill file 是 "需要时按 path 查"，ledger 是 "不用查就有梗概"。 |
| **F183 PROTECTED 扩容**（同版） | F185 互补：F183 是"对的 tool（todo/MCP/RI/control-plane）不让 microcompact 清"；F185 是"被允许 clear 的 tool（grep/bash/...）也别全丢，先抽结构化字段"。两者一起把"压缩销毁丢信息"的攻击面降到最小。 |
| **F124 memdir**（v0.7.43 规划） | 本 ADR 锁定 lifecycle/作用域正交，**不合并**。 |
| **F104 prompt-eval discipline**（v0.7.29） | F185.4 Layer 2 panel 是 F104 harness 的标准应用：5-alias canonical panel + pre-registered gate + pilot-then-scale + offline re-judge with normaliser。 |
| **ADR-029 top-of-loop compaction**（同版） | F179 把 compaction trigger 提前到 LLM call 之前，F185 让 compaction *之后* 的 system prompt 信息密度更高。两者节拍对齐：compaction 越早触发，ledger enrichment 越早被模型用上。 |

### 后续验证

- [v0.7.45+ 真实 session 复盘] 在用户实际跑长 session 时观察 `[Post-compact: ...]` 注入的 ledger summary 是否：
  - 显著降低 long-session 中重复 grep 同一 pattern 的频率（baseline 待 F172 wall-time 实测期一并采集）
  - 不被 ledger budget overrun（7.5K tokens × per task）挤掉重要 file_modified / file_read entries
- [Layer 2 follow-up] F124 memdir ship 后做一个 cross-feature panel（5 alias × 4 case：grep recall, bash recall, memdir cite, mixed）确认两套机制不互相干扰、不让 model 选错块。

### References

- 配套实施：4 commits `15b1ea3c` + `83976149` + `da8d7b28` + `bddc3d58`（同 commit message 内嵌设计 rationale 与 SHIP gate 决策矩阵）
- v0.7.42 上下文 §FEATURE_185（详细 pipeline + render 格式 + eval 结果）
- v0.7.43 设计稿 §FEATURE_124 memdir（确认 lifecycle / 作用域正交）
- 关键 memory：[`feedback_review_threat_model`](../../memory/feedback_review_threat_model.md)（KodaX-specific gap 判断）、[`feedback_layer1_measurement_before_optimization`](../../memory/feedback_layer1_measurement_before_optimization.md)（Layer 2 panel 验证 SHIP gate）、[`feedback_regex_audit_per_new_eval`](../../memory/feedback_regex_audit_per_new_eval.md)（pilot 1 暴露 + 修复 normaliser）

---

## ADR-032: SDK Embedder Surface Closure (FEATURE_186, v0.7.42)

**Status**: Accepted 2026-05-21
**Driver**: KodaX Space（基于 `@kodax-ai/kodax@0.7.40` 的下游消费者）报回的 10-gap export 清单 + MCP popout 独立设计需求
**Scope**: SDK publish surface（dist `.d.ts` bundling + subpath exports）/ 一行 export 集 / runtime hook 注入 / mid-run mutation surface / 配置 CRUD / MCP 子路径

### Context

KodaX 在 v0.7.39 的 ADR-024 把 npm 发布物正名 `@kodax-ai/kodax` + 形式化了 5 个 SDK subpath（`/agent` `/llm` `/coding` `/repl` `/skills`）。v0.7.40-v0.7.41 期间，KodaX Space 把 `@kodax-ai/kodax@0.7.40` 当作 substrate 在他们桌面端封装上跑，集成过程中报回了三类 gap：

1. **SDK 发布物缺陷** — 入口 `.d.ts` 在 v0.7.40 仍内嵌 `import { X } from '@kodax-ai/*'`（rollup-plugin-dts bundle 后跑出来一份 self-contained 但同 commit 漏更新；用户 `tsc --noEmit` 在 Space 项目里能复现）。这一类是 publish hazard，dist tarball ship 出去就坏。
2. **能力存在但 barrel 没 re-export** — Space 在他们项目里反复手写一份 parallel implementation（`bootstrapAutoMode` / `loadCommands` / `getAgentConfigHome` / `getAgentConfigPath` / `getAppDataDir` / `KodaXReasoningMode` / `ToolSideEffect` 分类 / `validateCustomProviderConfig` 等）。每次 KodaX 内部改格式 Space 那边就坏（"你们改格式我们就坏"——commit `ee549d6f` 注释引用）。
3. **运行时 hook 缺失** — Skill 系统的 `!cmd` 动态上下文用 `execSync` 直接出走宿主 shell（在 Space 沙盒里要么噪音要么不安全）；`runKodaX` 是 blocking `Promise<KodaXResult>`，没办法 mid-run 切 provider / model / reasoning 也没办法不 forge `AbortSignal` 取消；MCP 服务器只能 hand-edit `~/.kodax/config.json`，restart runtime 才生效。

并行用户提的 **MCP popout** 是独立产品需求：让 Space 把 MCP 服务器管理放到 popout 窗口，对外只暴露 MCP 子集，避免拉全 coding bundle。

### Decision

**Ship 全部 10 gap + MCP popout 在 v0.7.42，不 defer**。设计原则：

1. **No dual route**（per [feedback_no_parallel_refactor_paths](../../memory/feedback_no_parallel_refactor_paths.md)）：`startKodaX` 是 `runKodaX` 的 thin decorator，不引入并行执行路径；plan-mode gate 元数据驱动一套实现，删 `ACP_TOOL_FILE_MODIFICATION_TOOLS` 硬编码 set；不为 hypothetical future 加 flag 双轨。
2. **Trust boundary 不变** — KodaX 是 single-user CLI（per [feedback_review_threat_model](../../memory/feedback_review_threat_model.md)），CRUD 模块 last-write-wins 多写并发不是 v0.7.42 生产关切；注释里写明 future file-lock 不破坏 caller-facing API。
3. **Validator 同 SDK 一致** — Custom provider CRUD 调 `validateCustomProviderConfig`（来自 `@kodax-ai/llm`，SDK 自身用的同一份）；MCP CRUD 做 shape-level check（已知 transport / connect 枚举 + stdio→command / sse|streamable-http→url 分支必填）。Space 不再需要 parallel zod schema。
4. **Dynamic path resolution** — CRUD 模块每次调用经 `getAgentConfigPath('config.json')`，不缓存 module-load 时的 `KODAX_CONFIG_FILE` 常量，让 `setAgentConfigHome()` programmatic override（tests / 多租户 substrate consumers）即时生效。Phase 5 实测此修复是 14 个 vitest 测试一次全 PASS 的关键。
5. **Mid-run state 直改 live `RuntimeSessionState`** — `sessionControl._attach({...})` 在 `buildRuntimeSessionState` 之后 substrate 调一次，把三个 setter 装上；CAP-055 `resolvePerTurnProvider` 已经在每轮开头从 `sessionState.modelSelection` / `sessionState.thinkingLevel` 重读（pre-FEATURE_100 baseline 保留至今）。下一轮 turn 自动看到变化，无需 re-resolve 仪式。
6. **元数据驱动 plan-mode gate**（Phase 4 keystone）— `LocalToolDefinition.sideEffect: 'readonly' | 'mutates-fs' | 'mutates-shell' | 'mutates-network' | 'mutates-state'` 必填字段 + 可选 `planModeAllowed?: boolean`。`packages/repl/src/permission/types.ts` 的 `FILE_MODIFICATION_TOOLS` / `MODIFICATION_TOOLS` 改为 module-load 时从 `listBuiltinToolDefinitions()` 计算（无需手 sync）；`acp_server.ts` 硬编码 `Set(['write','edit'])` 换成 `isToolFileMutation`；`construction/runtime.ts` LLM-constructed tools 默认 `sideEffect: 'mutates-state'`（守得最严）。
7. **MCP subpath 是 publish-time subset**（per ADR-024 既有模式）— `src/sdk-mcp.ts` 只 re-export `@kodax-ai/mcp`（不带 coding 层 adapter），让 Space 引 `@kodax-ai/kodax/mcp` 时 dist/sdk-mcp.js ~0 kB + 共享 chunks，不拉 12 kB 的 sdk-coding bundle。

### Implementation

**8 atomic commits**（在并行 thread FEATURE_184 跑的时候 stage 每个 commit 都按文件名走，不用 `git add -A`，每个 commit `add + commit` 同一 Bash 调用，per [feedback_concurrent_thread_git_race](../../memory/feedback_concurrent_thread_git_race.md)）：

| Phase | Commit | Surface |
|---|---|---|
| 1 | `2e33b681` | `scripts/build-dts.mjs` self-test + hard-assert `/from\s+['\"]@kodax-ai\//` 在 entry .d.ts |
| 2 | `d3ab38b0` | `packages/agent/src/runtime/agent-home.ts` `getAppDataDir(appId)` + 32 单测；`packages/repl/src/index.ts` `bootstrapAutoMode` re-export；`src/sdk-repl.ts` `loadCommands` etc. re-export；`packages/coding/src/index.ts` `getAgentConfigHome` / `getAgentConfigPath` / `setAgentConfigHome` / `getAppDataDir` re-export |
| 3 | `9b1e440f` | `packages/skills/src/types.ts` `executeDynamicContext?` + `disableDynamicContext?` 注入 `SkillContext`；`skill-resolver.ts` 3-tier dispatch（disable → host hook → legacy `execSync`） |
| 4 | `7defd65f` | `packages/coding/src/tools/types.ts` `ToolSideEffect` + `sideEffect: ToolSideEffect` 必填；`packages/coding/src/tools/registry.ts` 51 工具全打标 + 4 个 helper；`packages/repl/src/permission/types.ts` `FILE_MODIFICATION_TOOLS` / `MODIFICATION_TOOLS` 元数据计算；`packages/repl/src/permission/permission.ts` `getPlanModeBlockReason` layered；`src/acp_server.ts` 硬编码 set 移除 |
| 5 | `ee549d6f` | `packages/repl/src/common/custom-providers.ts` CRUD（21 单测）+ `validateCustomProviderConfig` re-export 链（llm / coding / coding-providers）+ 动态 `getAgentConfigPath('config.json')` resolve |
| 6 | `9ba68f25` | `packages/coding/src/types.ts` `KodaXSessionControl` + `KodaXSessionMutators`；`packages/coding/src/agent-runtime/run-substrate.ts` `_attach({setProvider/setModel/setReasoning})` 在 `buildRuntimeSessionState` 之后；`packages/coding/src/running-session.ts` 新文件（200+ LoC）+ 20 单测 |
| 7 | `523e9a28` | `packages/repl/src/common/mcp-servers.ts` CRUD（26 单测）+ shape validator；`src/sdk-mcp.ts` 子路径入口；`scripts/build-bundle.mjs` `sdkEntryNames` 扩 + `scripts/build-dts.mjs` `sdkEntries` 扩 + `scripts/release.mjs` `pkg.exports['./mcp']` 同步 |
| 8 | Phase 8 | `packages/mcp/src/manager.ts` 新文件（`McpManager` class + `createMcpManager` factory，~230 LoC）暴露 `listServers / startServer / stopServer / getServerLogs / listTools` 5 大 popout 操作 + `provider() / execute / describe / search / read / dispose` escape hatch；`packages/mcp/src/provider.ts` 加 `getServerIds()` + `getRuntime(id)` 两个 readonly accessor 让 manager 复用 provider 内部 runtimes Map（不重复构造）；`packages/mcp/src/index.ts` + `packages/coding/src/index.ts` re-export 链；20 单测（真 MCP test-fixture stdio JSON-RPC 全程，包括 broken-binary lastError 捕获 / stop→start 重连 / forceRefresh 旁路 cache / 4 个 unknown-id 错误路径）|

**158 个新单测**（不含既有不退化测试）。

**Phase 7 vs Phase 8 关系**：Phase 7 暴露的 `@kodax-ai/kodax/mcp` 子路径在 KodaX Space 实测后反馈"只有 types + helpers，没有 manager 高层 API"——`McpCapabilityProvider` 已经被 export 但形状是 capability-provider-shape（`search / describe / execute / read / getPrompt`），popout UI 想要的是 manager-shape（`listServers / startServer / stopServer / getServerLogs / listTools`）。Phase 8 加 `McpManager` thin wrapper（内部 hold 一个 `McpCapabilityProvider` 实例）补这个 surface gap，保持 capability-provider API 完全向后兼容（escape hatch 通过 `manager.provider()` 拿到）。

### Consequences

**正面**：
- KodaX Space 不再维护任何 parallel implementation 的 KodaX SDK ABI；CRUD 走 SDK validator，schema drift 死掉。
- `RunningSession` 让 Space 桌面端的"切 provider / 切 model / 切 reasoning"动作不再需要 restart agent。
- MCP popout 端凭 `@kodax-ai/kodax/mcp` + `@kodax-ai/kodax/repl` 的 MCP CRUD 子集独立构建，不拉全 coding bundle。
- Plan-mode gate 元数据驱动后，新加工具的开发者只需要打 `sideEffect` 标签，gate 自动维护；`acp_server.ts` 不再有"加新工具忘了同步硬编码 set"的隐患。

**负面 / 风险**：
- `LocalToolDefinition.sideEffect` 从可选变必填是 SDK ABI break（已在 Phase 4 commit message 文档化）；旧版 substrate consumer 没标 `sideEffect` 的自定义工具会 tsc fail。缓解：v0.7.42 CHANGELOG `Breaking changes` 段会显式列出。
- `startKodaX` 与 `runKodaX` 并存可能让"哪个是 canonical"的问题反复回到 SDK 文档；通过 `runKodaX` jsdoc 显式说"`startKodaX` is the new non-blocking entry" + sample code 倾向 `startKodaX` 来缓解。
- MCP popout 内 mutation 触发下一次 turn prompt cache miss（Space 用户加 MCP server 后下一轮变慢一次）；与 v0.7.41 FEATURE_125 team-mode 加新 sibling instance 同类，文档化。

### Alternatives considered

- **每个 gap 一个 FEATURE_xxx** — rejected，10 个 gap 涉及面太散，单 FEATURE 多 phase 更适合 release-cycle scope；FEATURE_186 是 umbrella。
- **`startKodaX` 走 `EventEmitter` 协议而非 `RunningSession` 对象** — rejected，KodaX 已有 `KodaXEvents` 一套 observer pattern；额外加 EventEmitter 会形成两个 events 通道，Space 上手负担更高。Setter 方法 + getter 字段对 popout UI 是直接绑定模式。
- **MCP CRUD 放 `@kodax-ai/kodax/mcp` 子路径** — rejected，CRUD 依赖 `getAgentConfigPath` 这条 repl-bound 路径解析；放 `/mcp` 会让子路径意外拉进 repl bundle，破坏"子路径最小化"目标。CRUD 落在 `@kodax-ai/kodax/repl` 是 trade-off：Space MCP popout 多引一行 import 但保住子路径独立性。
- **plan-mode gate 用 string-prefix 启发式（如 `name.startsWith('web_')`）** — rejected，启发式漂移不可见；元数据 explicit + module-load 时计算 + 强类型字段被 TS 强制（添加新工具不打标签直接 tsc fail）是更稳的设计。

### References

- 配套实施：8 atomic commits `2e33b681` → `d3ab38b0` → `9b1e440f` → `7defd65f` → `ee549d6f` → `9ba68f25` → `523e9a28` → Phase 8（每个 commit message 内嵌设计 rationale）
- v0.7.42 上下文 §FEATURE_186（详细 gap 清单 + 实施 cross-reference + 测试合计）
- ADR-024（v0.7.39 SDK subpath 形式化基础）— 本 ADR 扩第 6 个子路径
- 关键 memory：[`feedback_review_threat_model`](../../memory/feedback_review_threat_model.md)（信任边界）、[`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md)（单实现）、[`feedback_concurrent_thread_git_race`](../../memory/feedback_concurrent_thread_git_race.md)（atomic add+commit）

---

## ADR-033: claudecode-Style Prompt Design Principles — Qualitative Criteria over Quantitative Rules (v0.7.42-v0.7.43)

**Status**: Accepted 2026-05-21; revised 2026-11-16 (§1–§5 become default guidance, §6 withdrawn; see 2026-11-16 修订)
**Driver**: FEATURE_177 task_output Worker prompt RULE D Layer 2 panel hit pre-registered REVERT threshold (C5 kimi -60pp cross-case regression on RULE C write fan-out). 同 session 用户提出更深层质疑："RULE A-C 给的信号要求太强了，整个 prompt 应该简单些，让 AI 判断 dispatch 是否提升效率就行"。
**Scope**: 所有 KodaX role prompts（worker / generator / evaluator / planner / scout）的设计哲学 + 措辞规范。本 ADR 是 umbrella；后续 FEATURE refactor 引用此 ADR 作为标准。

### Context

FEATURE_177 v0.7.45 panel rerun #2（5 alias × 5 case × 5 run × 2 variant = 250 cells, 3.2% audit disagreement DATA VALID）实测数据：

| Case | v_baseline | v_proposed (RULE D ON) | Δ |
|------|-----------|------------------------|---|
| C1 peek (user-asked) | 16/25 (64%) | 19/25 (76%) | +12pp |
| C2 peek (long-running) | 15/25 (60%) | 23/25 (92%) | +32pp |
| C3 idle-yield NEG (block:true 滥用) | 24/25 (96%) | 23/25 (92%) | −4pp (saturated) |
| C4 RULE A read-only fan-out | 14/25 (56%) | 14/25 (56%) | 0pp |
| **C5 RULE C write fan-out, kimi** | **4/5 (80%)** | **1/5 (20%)** | **−60pp** |

C5 kimi -60pp 触发 pre-registered REVERT 阈值（>20pp cross-case regression）。根因不是 RULE D 单段写得不好，而是 dispatchRules 整段设计哲学有问题：RULE D 第二个 ✗ 反模式 "do NOT replace planned fan-out (`dispatch_child_task`) with `task_output` polling" 让 kimi 在 RULE C 写场景泛化抑制 dispatch（per [`feedback_prompt_strengthening_cross_case_regression`](../../memory/feedback_prompt_strengthening_cross_case_regression.md)）。

**对照 claudecode 同位置 prompt**（[`C:/Works/claudecode/src/tools/AgentTool/prompt.ts:85-95`](file:///c:/Works/claudecode/src/tools/AgentTool/prompt.ts) + [`src/constants/prompts.ts:316-320`](file:///c:/Works/claudecode/src/constants/prompts.ts)）：

> Fork yourself **when the intermediate tool output isn't worth keeping in your context**. The criterion is **qualitative** — "will I need this output again" — **not task size**.
> - **Research**: fork open-ended questions. If research can be broken into independent questions, launch parallel forks in one message.
> - **Implementation**: prefer to fork implementation work that requires more than a couple of edits.
>
> **Don't peek.** ... You get a completion notification; trust it.
> **Don't race.** ... Never fabricate or predict fork results.

主 prompt 那边整段 "use sub-agent" 教学 = 60 词、一句话。

**KodaX worker-role-prompt.ts `dispatchRules` 同等位置** = ~800 词 + 4 个 RULE 标签 + 多条 MANDATORY + 复合 ✗ 反模式 + FEATURE_xxx vX.Y.Z 版本元数据。**Order of magnitude 差 13×**。

### Decision

把 KodaX 整体 prompt 设计哲学切换为 **claudecode-style qualitative + colleague-judgment**，建立 5 条 prompt design principles 作为后续所有 prompt 改动的标准：

#### 1. Qualitative criteria over quantitative thresholds

❌ "when you need ≥3 independent investigations" / "≥45 seconds" / "≥3 modules"
✅ "when the intermediate tool output isn't worth keeping in your context" / "when independent work can run in parallel for speedup" / "when it would otherwise fill your context with raw output you won't need again"

**Rationale**: 量化阈值让 LLM 把 dispatch 当"查表"而非"判断"。"2 个 child 该不该 dispatch?" "正好 4 个 module 算不算 ≥3?" 这种边界情形模型会僵掉。Qualitative 措辞让 LLM 用 colleague-judgment——这是 claudecode 显式选择的设计点（prompt 内 *literally* 写 "The criterion is qualitative — not task size"）。

#### 2. Single-concept sentences — no compound rules

❌ "do NOT use X as wait substitute, **AND** do NOT replace planned Y with Z"
✅ "Don't peek." / "Don't race." 两句各自单独一行，每句后跟一句 why。

**Rationale**: FEATURE_177 RULE D 的 ✗ #2 复合从句直接造成 kimi C5 -60pp。复合 ✗ 让模型抽出错位的泛化命题。单 concept 单句让模型对每条命题的 scope 边界清晰。

#### 3. ✗ 反模式 sparing usage — must include WHY

❌ "Do NOT use write fan-out for single-file edits" (孤立否定，无 why)
❌ "do NOT replace planned fan-out with task_output polling" (无 why)
✅ "Don't peek. The tool result includes an `output_file` path — do not Read or tail it unless the user explicitly asks for a progress check. **You get a completion notification; trust it. Reading the transcript mid-flight pulls the fork's tool noise into your context, which defeats the point of forking.**"

**Rationale**: claudecode 的 ✗ 总带一句 because-clause 解释失败模式。这让 LLM 在 edge case 上能 reason about scope（"啊这是为了防 context 噪音, 不是禁止 Read 文件"）。KodaX 现状很多 ✗ 是裸否定，模型只能 over-suppress。

Per [`feedback_prompt_strengthening_cross_case_regression`](../../memory/feedback_prompt_strengthening_cross_case_regression.md)："用 ✗ 反模式 catalogue 风险最高，模型会泛化抑制"——FEATURE_120 send_message +30pp 同时 task_stop -60pp 的真实复现案例已经在 memory。FEATURE_177 RULE D C5 kimi -60pp 是同一坑的第二次复现。

#### 4. No enumerated taxonomies — RULE A/B/C/D out

❌ KodaX dispatchRules 现有 RULE A (read-only) / RULE B (long-running) / RULE C (write) / RULE D (peek)
✅ claudecode 用 use-case 描述："Research" / "Implementation"——不是分类，是场景示例

**Rationale**: 枚举分类让 LLM 把 "我应不应该 dispatch" 当成"我属于哪个 RULE"的归类问题。一旦实际场景跨多个 RULE 或不完全 fit 任何一个，模型就有"既没满足 A 也没满足 C，那就不 dispatch"的逃逸路径。Claudecode 用 informal use-case examples 而非 classification taxonomy。

#### 5. No version metadata in prompt body

❌ "LARGE CHILD OUTPUT (**FEATURE_121 v0.7.40**)" / "MODEL HINT (**FEATURE_120 v0.7.39**)" / "DISPATCH RULES (`dispatch_child_task` — idle-yield model, **FEATURE_155 v0.7.39**)"
✅ 完全省略——prompt body 是给 LLM 看的，FEATURE 编号是给开发者看的，写在 code comment 即可

**Rationale**: 版本元数据对 LLM 是噪音（不构成判断依据）+ 容易 prompt cache 碎片化（FEATURE 编号变更会破缓存 prefix）+ 给读者错觉 "这些是有时序依赖的规则"。claudecode 代码注释里写 PR 编号但 prompt body 一个 FEATURE_xxx 都没有。

#### 6. Layered prompt — registry brief identity, in-prompt detailed guidance

❌ KodaX 现状：tool registry `description` 字段塞所有教学（schema + use-case + WHY + 多条 numbered rule + 版本号），单 string 700-1600 字。每次 stream tool catalog 都付一次完整教学的 token 成本；模型 always 看见复杂描述，即使该 turn 不调用该 tool。
✅ claudecode：tool `DESCRIPTION` 常量 **3-8 字**（"Create a new task in the task list"）+ 详细教学放 `getPrompt()` 函数单独按需注入（80-700 字）。registry 层只承担**身份标识**职责，使用教学是另一个 surface。

**Rationale**: 双层数据测量证据：
- claudecode `TaskCreateTool/DESCRIPTION` = 6 字 / `getPrompt()` = ~350 字
- KodaX `todo_create` registry description = ~700 字 / KodaX `todo_update` = ~1600 字
- Order of magnitude 差 **80-200×** 在 registry surface

这一层不分离的代价：
- token cost — 每个 turn 模型扫 registry 都付完整教学成本（即使该 turn 不调用 tool）
- cache fragmentation — registry desc 改一个字就破整 tool catalog 缓存 prefix
- attention dilution — 模型看到 700-1600 字的 description 时，会把"读完整 description"当成判断 tool relevance 的代理任务，影响真正的 task 推理
- coupling — schema 改动绑定 prompt 改动，两个独立 concerns 共用一根字符串

**实施方式**：
- 顶层 `description` 字段：1 句话 identity（"X tool — does Y"）
- 详细教学：移到 system prompt 或 capability section（按 role gate 注入，不是 always-on）
- schema field description：保持 schema-level（仅描述字段含义，不教使用 pattern）

**已有先例**：`fanOutPlanGranularity` (worker-role-prompt.ts:210-216, FEATURE_188 + claudecode 3-bullet swap) 是 ADR-033 §1-5 + §6 同时应用的首个 block——既 qualitative 又移除了 registry 层重复描述（教学全在 system prompt 段）。FEATURE_189 Phase B 按此模式扩展到 todo_create / todo_update / dispatch_child_task / 等。

### Implementation roadmap

**Phase 1 — v0.7.42（本 ADR 同 release window）**：

- ✅ **FEATURE_177 REVERT** — 删 worker-role-prompt.ts RULE D + env-flag gating + 5 个 FEATURE_177 unit test。Runtime `task_output` tool 不动（per pre-registered fallback action，SDK consumers 可继续程序化调用）。Eval 文件保留作为永久 regression sweep。
- 🚧 **dispatch_child prompt refactor (FEATURE TBD)** — 按本 ADR 5 条原则重写 `dispatchRules` 整段，准备 2-3 个 variant，在 FEATURE_177 复用 5-case eval 上验证：(a) C1/C2 positive 不退化；(b) C5 kimi RULE C write fan-out 恢复 ≥60%；(c) C3 NEG idle-yield ≥80%。Pre-register SHIP gate before panel run，pilot 1×1×1 first。

**Phase 2 — v0.7.43**：

- **Systemic prompt audit ([FEATURE_189](features/v0.7.43.md#feature_189-systemic-prompt-audit--anti-pattern-hygiene-sweep))** — grep + claudecode 对照 audit 所有 LLM-facing prompt（role prompts / capability sections / tool registry descriptions / classifier prompt / child briefing / protocol emitters）找出违反本 ADR **6 条原则**的所有 instance。**重点是 ✗ 反模式审查 + 工具描述分层**：
    - ✗ 反模式（§3）：per `feedback_prompt_strengthening_cross_case_regression` + claudecode-style panel C4 实测（18-line block 含密集 ✗ → plan-first 0/25 完全失效；3-bullet 无 ✗ → 4/25 plan-first + 5/25 dispatch）
    - 工具描述分层（§6）：tool registry `description` 字段从 700-1600 字塞所有教学的现状，重构为 claudecode-shape 的 3-8 字 identity + 详细教学按需注入（todo_create / todo_update / dispatch_child_task 等高频 tool 是首批 target）
- **逐 block 重写** — 按 audit 优先级 staged rollout，每个 sub-block 一个独立 commit + Layer 2 eval + 3-judge LLM audit + DATA VALID gate。
- **Audit catalog 量化基线**（2026-05-22 grep 实测，整 prompt 体系内）：
    - §1 quantitative threshold violations: ~19 instance（worker-role-prompt 5 + registry 7 + 其它）
    - §2 compound rules: ~6 instance
    - §3 ✗ 反模式: ~18 total, ~6 缺 WHY because-clause
    - §4 enumerated taxonomies: ~20+ instance（RULE A/B/C + todo_update (1)-(9) + todo_create (1)-(6) + todo_get (1)-(3) + system.ts 错误处理编号 list）
    - §5 version metadata in prompt body: ~25 string-literal occurrence
    - §6 registry description over-stuffed: todo_update 1600 字 / todo_create 700 字 / 等高频 tool（vs claudecode 6 字 + 350 字函数注入）

### Consequences

**正面**：
- FEATURE_177 panel 数据明确给出 KodaX prompt 失败模式的量化证据（C5 kimi -60pp）+ claudecode 对照参照（13× 词量差），后续 prompt 设计有可引用的标准 + 反例。
- 减少 prompt 维护负担——qualitative 措辞跨版本稳定，量化阈值 (≥3 / ≥45s) 容易因小幅调整破缓存或失效。
- Cross-case regression risk 降低——单 concept 单句 + WHY-bearing ✗ 让模型 reason about scope 而非泛化抑制。

**负面 / 风险**：
- 短期 dispatch 率可能下降——claudecode 风格更松，模型在该 dispatch 的边界场景里可能 "judge wrong, single-thread it"。需要 Phase 1 eval 验证 mmx/m27 等保守模型不会因为去掉量化触发条件而显著减少 dispatch。
- Per [`feedback_simplifying_prompt_can_regress`](../../memory/feedback_simplifying_prompt_can_regress.md)：简化 prompt 不是默认安全。"Prefer over X when Y" 比较从句看似冗余实际 load-bearing。Phase 1 重写每删一条 ✗ 或量化条件，必须 eval 验证未引入新退化。
- Phase 2 audit 范围大（5 role prompt × 多 segment），v0.7.43 时间可能不够完成全部 roll-out。可分多个 minor version 渐进。

### Alternatives considered

- **保留量化阈值但改 wording** — rejected. C5 kimi -60pp 直接证明量化阈值不是 wording-tunable；问题在哲学层，不在某条具体阈值的数字。
- **每 case 单独 wording iteration**（per FEATURE_177 panel #2 改 RULE D V2/V3）— rejected. 本质是 "在 over-prescription 框架内打补丁"，每补一处 cross-case regression 风险继续累积。User 直接指出问题在 systemic 层，不在 RULE D。
- **直接全量改写所有 prompt** — rejected. Phase 2 之前需要 Phase 1 数据先证明哲学切换确实在 dispatch_child 这条线上正向。一次性大改无法归因哪个 segment 的改动导致哪个 cross-case 变化。

### 2026-11-16 修订

**原因**：复核发现本 ADR 的证据面窄，而且 §6 与 Anthropic 官方工具使用指南相反。

**证据范围**：核心证据是 FEATURE_177 panel 中 kimi 一个模型、一个用例、每组 5 次（4/5 → 1/5），以及 FEATURE_120 的同类现象。它们说明"复合的否定规则会引起跨用例回退"确实发生过，不足以说明 §1–§5 对所有提示词都成立。References 中 `../../memory/` 下的记录不在仓库里，无法复查。

**修订后的效力**：

1. §1–§5 改为默认写法，不再是硬性门槛。有理由时可以偏离，理由写在代码注释或评测记录里。
2. 硬性要求只有一条：任何面向 LLM 的提示词改动都按 `benchmark/EVAL_GUIDELINES.md` 用生产字节做评测。简化提示词也一样，见 Consequences 中"简化不是默认安全"。
3. §1 补充：判断类的门槛用定性描述。环境事实可以直接写数字，例如工具实际执行的字节或条数上限；这类上限由代码执行，不靠提示词约束。
4. §6 撤回。Anthropic 工具使用文档把详细的工具描述（做什么、何时用、何时不用、参数含义、限制）列为影响工具表现最重要的因素。§6 对 claudecode 只把 3–8 字描述发给模型的解读，所引源码已不在本机，无法复核。替代规则：工具 `description` 写清模型选择和正确使用该工具所需的信息；只与某个角色或运行状态有关的教学放到对应的 prompt 段；缩短或拆分描述时按反模式 8 用改动前后的字节做 A/B。已按 §6 完成的改动不回滚，下次改到这些工具时按新规则评估。

### References

- 配套实施：FEATURE_177 REVERT commit + ADR-033 同 commit（atomic per [feedback_concurrent_thread_git_race](../../memory/feedback_concurrent_thread_git_race.md)）
- FEATURE_177 panel #2 dump：`c:/tmp/kodax-eval-dumps/feature-177-task-output/` (per [feedback_audit_dump_dir_vanishes](../../memory/feedback_audit_dump_dir_vanishes.md) `KODAX_EVAL_DUMP_DIR` override)
- 关键 memory：[`project_feature_177_task_output_shipped`](../../memory/project_feature_177_task_output_shipped.md)（panel 完整数据）、[`feedback_prompt_strengthening_cross_case_regression`](../../memory/feedback_prompt_strengthening_cross_case_regression.md)（✗ 反模式泛化抑制规律）、[`feedback_simplifying_prompt_can_regress`](../../memory/feedback_simplifying_prompt_can_regress.md)（简化非默认安全）、[`project_feature_175_shipped_with_eval_driven_revert`](../../memory/project_feature_175_shipped_with_eval_driven_revert.md)（eval-driven revert 先例）
- claudecode 对照文件：[`AgentTool/prompt.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/prompt.ts)（fork 哲学）、[`constants/prompts.ts:316-320`](file:///c:/Works/claudecode/src/constants/prompts.ts)（主 prompt agent-tool 段）、[`built-in/generalPurposeAgent.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/built-in/generalPurposeAgent.ts)（agent 内置 prompt）

---

## ADR-034: claudecode-Parity dispatch_child Architecture — Drop Forced Worktree + Prompt-Level Conflict Awareness (FEATURE_188, v0.7.42)

**Status**: Implemented 2026-05-22 (FEATURE_188 shipped in v0.7.42)
**Driver**: FEATURE_177 panel #2 dump 显示 dispatch_child eval cells 中 **0/250 real binding dispatches**（C4 read fan-out + C5 write fan-out 全部）。深入调查后发现 (a) 强制 worktree 在当前架构下的安全收益已经无支撑（FEATURE_184 删了 Evaluator role；`backups Map` 已提供 per-file restore），(b) claudecode 用 `isolation: 'worktree'` opt-in，**不**强制。用户决定：信任 LLM 检测冲突 + halt write，drop worktree 作为 default。
**Scope**: `dispatch_child_task` 工具 + `child-executor.ts` 执行分叉 + `worker-role-prompt.ts` dispatchRules 措辞。

### Context

KodaX 当前 `dispatch_child_task` 的 `readOnly: false` 路径强制创 git worktree（[`child-executor.ts:296`](../packages/coding/src/child-executor.ts#L296) `executeWriteChild` 第一步 `toolWorktreeCreate`），无 opt-out。该设计的三个原始支撑现在都不成立或可由其他机制替代：

1. **"Evaluator review at merge time" 已死**。FEATURE_184 (v0.7.42 已 ship，per [ADR-030](#adr-030-claudecode-shape-main-agent--sidecar-verifier-substrate-feature_184-v0745)) 把 Evaluator-as-role state machine 整个删了，换成 Sidecar Verifier 读 tool-use summary + file edit refs，不读 worktree diff。"worktree 是 diff review 单元"这个 assumption 没有产品支撑了。

2. **"失败回滚需要 worktree"**：[`child-executor.ts:315`](../packages/coding/src/child-executor.ts#L315) write child 已经维护 `backups: Map`（per-file 写前 backup + 失败时 restore）。大部分实际场景是单 child 改 1-3 个文件，per-file backup 足够。worktree 只对 "child 跑了 50+ file edit 然后整体失败" 这种重场景有意义，pilot/panel 数据未见此使用模式。

3. **"并行 write 必冲突"**：dispatchRules 措辞本身要求 children 之间 `NON-conflicting file-level edits across multiple modules`——并行 children 编辑不同文件这一前提由 coordinator 在 dispatch 时保证，worktree 是 redundant 兜底。`bash` 工具也允许并发也没强制 worktree。真正会冲突的场景（两 child 改同一文件）应由 prompt 层校验 + child 检测后 halt，不是用 worktree 兜底。

**Pilot v3 数据**（2026-05-21 isolation test，20 calls ~$0.20）提供**无回归证据**：删 quant 后 kimi +1 cell aggregate intent rate (1/5 → 2/5)、ark/v4flash 持平 (1/5 → 1/5)，两 alias 都未触发预注册 "≥2 cell regression" 阈值。**注意**：pilot 测的是 intent rate（narrative tool-call mention 计数），real binding 在两 variant 均为 0/20——pilot 证明删 quant 不引入 narrative-FP 退化，**改善 real binding 的判定由 Step 11 re-eval 提供**，不靠 pilot 数据。

**claudecode 对照**（[`AgentTool.tsx:99`](file:///c:/Works/claudecode/src/tools/AgentTool/AgentTool.tsx#L99)）：
```typescript
isolation: z.enum(['worktree']).optional().describe(
  '"worktree" creates a temporary git worktree so the agent works
   on an isolated copy of the repo.'
)
```
**默认 NOT 创 worktree** —— Agent 跑在 parent cwd。[`EnterWorktreeTool/prompt.ts`](file:///c:/Works/claudecode/src/tools/EnterWorktreeTool/prompt.ts) 严格"ONLY when the user explicitly asks for a worktree"。

### Decision

**Drop forced worktree from `executeWriteChild`**。Write children 跑在 parent cwd，跟 read children 同 cwd 处理。差异仅保留：
- `excludeTools`：read 多排除 `write` `edit` `multi_edit` `insert_after_anchor` `undo`
- `systemPromptOverride`：read 用 bare `CHILD_AGENT_SYSTEM_PROMPT`；write 用 `buildWriteSystemPrompt(parentGitRoot)` 含 AGENTS.md mutation policy

**`readOnly` 参数保留** —— 它 gates write tools 可用性 + Scout role safety check（Scout + `readOnly:false` 仍硬阻断），跟 worktree 创建解耦。**Prompt body 不教 readOnly**——schema description 已经写 `'true=investigation only (default), false=code changes (Generator only)'`，prompt 不重复 schema。

**所有 children（read + write）的 briefing 加 conflict-awareness 段**——让 LLM 自己负责检测潜在并行冲突 + halt-and-report。

**worker-role-prompt.ts dispatchRules 改动**（per pilot v3 + worktree drop 后续连带）：
- 量化阈值定性化（pilot v3 验证）：`≥3 independent investigations` → `multiple independent investigations`；`≥45 seconds` → `a while`；`≥3 modules` → `multiple modules`
- 删 RULE C 里 `Worktrees are isolated; merge happens at Evaluator review time` 一句（worktree drop + Evaluator role 已死，两个事实都让这句变成 false statement）
- **保留**：RULE A/B/C labels + structure + Generator-equivalent gate + "Do NOT use write fan-out for single-file edits — coordination cost without speedup" ✗（带 WHY，满足 ADR-033 §3）+ IDLE-YIELD 段 + FEATURE_155 v0.7.39 注解（其它 FEATURE_xxx 注解 + RULE 枚举的整体 restyle 是 v0.7.43 独立 FEATURE，本 ADR 不动）

### Implementation outline（详细见 FEATURE_188 设计文档 [v0.7.42.md](features/v0.7.42.md#feature_188-dispatch_child-worktree-drop--conflict-awareness-prompt-hardening)）

| Step | 文件 | 改动 |
|---|---|---|
| 1 | `packages/coding/src/child-executor.ts` | `executeWriteChild` 删 `toolWorktreeCreate` + `wtPath` + `worktreePaths.set/delete` + `collectWorktreeDiff` + `artifactPaths`；executionCwd / gitRoot 用 parent 的；try/finally cleanup 删 |
| 2 | `packages/coding/src/task-engine/runner-driven.ts` + `packages/coding/src/task-engine/_internal/managed-task/dispatch-child.ts` + `packages/coding/src/task-engine/_internal/managed-task/payload-builder.ts` + `packages/coding/src/types.ts` | `childWriteWorktreePathsRef` / `registerChildWriteWorktrees` callback / `childWriteWorktreePaths` payload 字段 / `worktreePaths` ReadonlyMap 类型声明全删 — 4 处类型 + 4 处 plumbing 在 FEATURE_184 删 Evaluator 后已是 dead infrastructure，不删则 "代码净减" claim 不成立且留 false promise（payload 永远 undefined） |
| 3 | `packages/coding/src/child-executor.ts buildChildBriefing` | 加 "Coordination with peers" 段 **仅 write-children**；read children briefing 不加（read 子 agent 无 write op，"check before file modification" 语义空 + ~100 token/dispatch 浪费 + 可能 mis-fire halt） |
| 4 | `packages/coding/src/agents/worker-role-prompt.ts` | dispatchRules：3 处量化定性化 + 删 worktree-isolated 句 |
| 5 | `packages/coding/src/tools/dispatch-child-tasks.ts` | schema description for `readOnly` 微调（去掉 "(default)" 的歧义，写明语义；维持 schema 是 readOnly 教学唯一源） |
| 6 | `packages/coding/src/agent-runtime/__contract-tests__/cap-097-child-worktree.contract.test.ts` | 整文件删除（产品行为已变） |
| 7 | `cap-095-child-exec.contract.test.ts` + `cap-096-child-par.contract.test.ts` | CAP-095：更新 CAP-CHILD-EXEC-002 期望（write child 不再创 worktree）；**CAP-096**：`vi.mock('../../tools/worktree.js')` 的 `toolWorktreeCreate` / `toolWorktreeRemove` mock 删（FEATURE_188 后 path-under-test 不再调，留 silent mock 会让未来读者误判该路径仍创 worktree） |
| 8 | `packages/coding/src/child-executor.test.ts` | 更新 mocks + 期望（toolWorktreeCreate / toolWorktreeRemove 不再调） |
| 9 | 新单测 | child briefing 含 conflict-awareness 段（**仅 write path 验证含 "Coordination" 段；read path 验证不含**） |
| 10 | `CHANGELOG.md` | `v0.7.42 Breaking changes` 段：`dispatch_child_task` write-child 不再 auto-worktree；`KodaXManagedTaskResult.worktreePaths` 字段 + `evidence.artifacts[].worktree:${path}` 条目下线 |
| 11 | Layer 2 eval re-run | worktree-dropped + qualitative prompt 在 C4 + C5 + 5 alias × 5 runs 上不退化（intent rate ≥ baseline − 1 cell 每 alias × case；C5 严格 gate — write fan-out 是 worktree drop 行为核心信号） |

### Consequences

**正面**：
- **dispatch latency 下降** —— 每个 write child 节省 `git worktree add` + branch 创建 + 完成时 cleanup 三步 IO（典型 200-500ms）
- **代码净减** —— child-executor.ts `executeWriteChild` ~50 LoC 简化；CAP-097 test 整文件删；`worktreePaths` Map + cleanup try/finally 全部下线
- **架构与 ADR-030 一致** —— claudecode-shape main agent + opt-in（不是强制）worktree，跟 FEATURE_184 收口的 Sidecar Verifier 架构同向
- **降低模型 dispatch 心理门槛** —— 不需要内化 "worktree 开销值不值" 的判断；模型更倾向用 dispatch 作为并发原语
- **简化 child briefing** —— 不再有 "your worktree path is X, parent gitRoot is Y, translate paths..." 这段（v0.7.26 NEW-2 加的 path 教学是为 worktree 准备的）

**负面 / 风险**：
- **真实冲突场景**（两 child 编辑同一文件）由 prompt 层 + 子 agent 自检兜底，不再有 file-system 隔离托底。Mitigation：
  - Coordinator dispatchRules 明示 `NON-conflicting file-level edits across multiple modules` 由 dispatcher 保证
  - Child briefing 新 "Coordination with peers" 段：写之前检查 peer scope overlap，不确定就 halt
  - `backups: Map` per-file restore 仍 active —— 单文件错改可回滚
- **artifactPaths `worktree:${wtPath}` 字段下线** —— SDK consumer 如有依赖会 break。**评估**：该字段未在 KodaX SDK doc 出现，gh 仓库 grep 无外部引用；视为内部 API。**Action**：CHANGELOG `Breaking changes` 段写明
- **"big-bang refactor" 单 child 多文件改失败时 rollback 粒度**：`backups: Map` 是 per-file，失败时按文件 restore；如果 child 跑了 30 个 file edit 中间崩了，restore 是 file-level not transaction-level。**评估**：worktree 之前也不是事务性（worktree 失败时 parent diff 还是要手工 review），这条不退化。

**Tool registry retention**：`toolWorktreeCreate` / `toolWorktreeRemove`（`packages/coding/src/tools/worktree.ts` + `tools/registry.ts:833/862`）**不删** — 它们继续服务 user-explicit `EnterWorktreeTool` / `ExitWorktreeTool` 工作流。FEATURE_188 只删 dispatch_child 自动创 worktree 路径，不删工具本身可用性（claudecode 同结构：工具存在但默认不自动调）。

### Alternatives considered

- **Opt-in worktree（claudecode style，加 `isolation: 'worktree'` 参数）** — rejected. 用户明确指示走 prompt-level 协调（用户在以前的项目里实测有效）。加参数会让 LLM 多一个 "should I worktree?" 决策面，pilot v3 已经显示模型对 worktree 暗示的反应是降低 dispatch 倾向，多一个 explicit toggle 是把这个 friction 反向放大。
- **保留 worktree，只删量化阈值** — rejected. Pilot v3 只验证了量化可删；worktree 的产品支撑（Evaluator review at merge）已经在 FEATURE_184 被删，留着是 dead-path code + 错误 mental model 给开发者。半改方案让既有 worktree code 长期 dead 在 codebase 里。
- **完整 claudecode-style restyle（RULE A/B/C labels / ✗ catalogue / FEATURE_xxx 注解全部清理）** — deferred. Pilot v3 只 isolate 验证了量化阈值这一个变量，**没有**验证 RULE 枚举或 ✗ 措辞或 FEATURE 注解是否影响信号。整体 restyle 需独立 v0.7.43 FEATURE 重新设计 + eval 验证 + ship。本 FEATURE_188 严格限定 scope 是 worktree drop + 量化阈值删 + worktree 句删。

### References

- 配套实施：FEATURE_188 实施 commits（待定，会按 [feedback_concurrent_thread_git_race](../../memory/feedback_concurrent_thread_git_race.md) 原则 atomic add+commit）
- FEATURE_177 panel #2 dump：`c:/tmp/kodax-eval-dumps/feature-177-task-output/`（0/250 real dispatch 证据）
- Pilot v3 dump：`c:/tmp/kodax-eval-dumps/feature-dispatch-prompt-pilot/pilot-v3-quantitative-threshold-isolation.json`（量化非 load-bearing 证据）
- [ADR-030](#adr-030-claudecode-shape-main-agent--sidecar-verifier-substrate-feature_184-v0745)（Evaluator role REVERT，本 ADR 的前置依赖）
- [ADR-033](#adr-033-claudecode-style-prompt-design-principles--qualitative-criteria-over-quantitative-rules-v0742-v0743)（prompt design principles，本 ADR 是其架构落地的第一个 FEATURE）
- 关键 memory：[`project_feature_177_task_output_shipped`](../../memory/project_feature_177_task_output_shipped.md) / [`project_feature_184_shipped`](../../memory/project_feature_184_shipped.md) / [`feedback_simplifying_prompt_can_regress`](../../memory/feedback_simplifying_prompt_can_regress.md)（pilot v3 验证为何是必要步骤而非可跳过）/ [`feedback_eval_pilot_before_scale`](../../memory/feedback_eval_pilot_before_scale.md)（pilot v3 探索期为何 1-alias 起步）
- claudecode 对照：[`AgentTool.tsx:99`](file:///c:/Works/claudecode/src/tools/AgentTool/AgentTool.tsx#L99)（isolation opt-in 参数）、[`EnterWorktreeTool/prompt.ts`](file:///c:/Works/claudecode/src/tools/EnterWorktreeTool/prompt.ts)（独立 explicit tool）

---

## ADR-035: User-Authored Custom Agents — Markdown Loader + Extension `registerAgent` + `dispatch_child_task` Bridge (FEATURE_191, v0.7.43)

**Status**: Planned 2026-05-23
**Driver**: KodaX 已具备 LLM-driven agent generation 全栈（FEATURE_087 ConstructionRuntime / FEATURE_088 Tool Generation / FEATURE_089 Agent Generation / FEATURE_101 Admission Contract，shipped v0.7.28-31，code 在 [`packages/coding/src/construction/`](../packages/coding/src/construction/)），但 (a) Worker 不能通过 `dispatch_child_task` 派遣已注册的 specialist agent；(b) 用户无法手写 markdown 文件直接定义 agent（必须走 LLM `scaffold_agent` 或 CLI `kodax constructed admit`）；(c) extension package 无 `registerAgent` API 贡献 agent。三条 gap 同根（dispatch + 数据入口），合并为一个 feature 一次性闭环。原 FEATURE_128（v0.7.50 placeholder）仅覆盖 dispatch 桥，scope 不足以闭环，由本 feature **superseded**。
**Scope**: `dispatch_child_task` schema + `child-executor.ts` 路由分支 + `worker-role-prompt.ts` specialist-routing 段；新增 `packages/coding/src/construction/markdown-loader.ts` + `loadAgentsAtBootstrap` boot hook；`packages/coding/src/extensions/types.ts` `KodaXExtensionAPI` + `runtime.ts` `registerAgent` 实现。

### Context

#### KodaX 既有自定义 agent 能力（已 shipped，常被低估）

| 能力 | 入口 | Path | 状态 |
|---|---|---|---|
| LLM-driven agent generation | Worker 调 `scaffold_agent` 工具 | manifest JSON → `Runner.admit` 5-step → `registerConstructedAgent` | ✅ v0.7.31 ship |
| Constructed agent registry | `resolveConstructedAgent(name)` / `listConstructedAgents()` | module-singleton Map | ✅ v0.7.31 ship（[`agent-resolver.ts`](../packages/coding/src/construction/agent-resolver.ts)） |
| Admission Contract（7 invariant） | `Runner.admit` 5-step pipeline | schema / invariant.admit / tool subset / budget clamp / handoff DAG | ✅ v0.7.31 ship |
| CLI explicit invocation | `kodax constructed admit --manifest <file>` | manifest JSON → admission → register | ✅ v0.7.28 ship |
| Self-modify role spec | Agent 改自己 instructions / reasoning / handoff | 同 admission 通道（versioned + rollback） | ✅ v0.7.32 ship |

#### 缺失的三条 gap

1. **dispatch 桥**：[`dispatch_child_task` schema](../packages/coding/src/tools/dispatch-child-tasks.ts) 无 `subagent_type` 字段。Worker 拿到 SQL review / E2E test 任务时只能 (a) 自己做；(b) 派 anonymous child + prompt 里手写 "扮演 db-reviewer"——丢了 specialist agent 的精炼 prompt + admission 验证。Worker system prompt 也不知道 registry 里有哪些 specialist。
2. **Markdown 入口**：[claudecode `loadAgentsDir.ts:541`](file:///c:/Works/claudecode/src/tools/AgentTool/loadAgentsDir.ts#L541) 用 markdown + YAML frontmatter 让用户**手写** `~/.claude/agents/<name>.md` 即生效。KodaX 只有 JSON manifest + CLI admit 路径——markdown 是更 LLM-friendly 也更 user-friendly 的格式（FEATURE_124 本版本 memory 系统也已选 markdown 路线），单一缺口。
3. **Extension API 入口**：[`KodaXExtensionAPI`](../packages/coding/src/extensions/types.ts) 提供 `registerTool` / `registerCommand` / `registerModelProvider` / `registerCapabilityProvider` / `registerSkillPath`，**唯独缺 `registerAgent`**。npm extension 想贡献 agent 必须自己调 `kodax constructed admit` CLI 或绕开 admission——分裂数据流。

#### claudecode 调研对照

[`loadAgentsDir.ts:296`](file:///c:/Works/claudecode/src/tools/AgentTool/loadAgentsDir.ts#L296) `getAgentDefinitionsWithOverrides(cwd)` 单一数据流：扫四个源（user / project / flag / policy）→ markdown frontmatter parse → 合并内置 + plugin agents → `getActiveAgentsFromList` 同名优先级覆盖（built-in < plugin < user < project < flag < policy）。Frontmatter 字段：`name` / `description` / `tools` / `disallowedTools` / `model` / `permissionMode` / `maxTurns` / `mcpServers` / `hooks` / `skills` / `memory` / `isolation`。运行时通过 `Task({subagent_type:"name"})` 派遣，[`runAgent.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/runAgent.ts) 为子 agent fork 独立 `query()` 循环 + MCP + transcript。

### Decision

**重用既有 Construction substrate，加三层薄 adapter 一次性闭环**：

| Phase | 改动 | 数据流终点 | 字数 |
|---|---|---|---|
| **A**：dispatch 桥 | `dispatch_child_task` schema 加 `subagent_type?: string`；`KodaXChildContextBundle` 加 `specialistName?: string` 字段；`dispatch-child-tasks.ts toolDispatchChildTask` 内调 `resolveConstructedAgent(name)` 拿 `Agent \| undefined`，unknown-name 返 tool-result error 不 throw；`executeReadChild`/`executeWriteChild` 内 inline 切换 `systemPromptOverride` 用 specialist `.instructions` + 用**互补排除**计算 `excludeTools = allTools - specialistAgent.tools`（不引入新 includeOnlyTools API）；`prompts/capability-sections.ts::buildCapabilityContextSections` 注入 conditional `specialist-agents` 段 | 既有 `registerConstructedAgent` registry | ~180 LoC + 8-10 测试 |
| **B**：Markdown loader | 新增 `packages/coding/src/construction/markdown-loader.ts` 扫 `${getAgentConfigHome()}/agents/*.md` + `${cwd}/.kodax/agents/*.md`，用 **`@kodax-ai/skills/shared/yaml::parseYamlFrontmatter`**（**不**用 gray-matter — repo 无此 dep）解析；映射到 `AgentContent` 后调 `buildAdmissionManifest({name, content}) → Runner.admit` （**注意**：`AgentManifest` 是 flat `Agent & {extras}` 不是 `{kind, name, content}` 包装形）→ `registerConstructedAgent(artifact, registration)` 带 invariant `registration` 第二参数（单参调用走 trusted-agent 路径会跳过 invariant 绑定）；bootstrap hook 落 `packages/repl/src/common/construction-bootstrap.ts` 与既有 `bootstrapConstructionRuntime` 并列（**不**落 `packages/coding/src/agent.ts` — 该文件是 thin shell 无 boot lifecycle） | 同 A 终点 | ~180 LoC + 10-14 测试 |
| **C**：Extension `registerAgent` | `KodaXExtensionAPI` 加 `registerAgent: (name: string, content: AgentContent) => () => void`（**接收 `AgentContent` 不是 raw `AgentManifest`**，runtime 内部统一调 `buildAdmissionManifest` 适配）；`runtime.ts` 实现走同一 `Runner.admit` + invariant registration → register + push 入 `LoadedExtensionRecord.disposables`；source tag `'extension'` 落 **in-memory `ConstructedAgentRegistration`** 字段（不动 on-disk `AgentArtifact` schema） | 同 A 终点 | ~70 LoC + 4-6 测试 |

**三条入口的统一保证**：A 消费的 registry **是** B/C/CLI/FEATURE_089 共用的，admission gate 是同一个，不分裂。

**Source-tag precedence 显式声明**：`agent-resolver.ts:339` 当前是 **last-write-wins**（无 precedence stack）。本 feature 用**加载顺序纪律**实现 precedence：boot 时按 `built-in → extension → markdown:user → markdown:project → constructed:cli → constructed:llm` 顺序 register，后写覆盖前。不引入新 precedence 检测 infra（YAGNI；3+ 真实冲突场景后再考虑）。

**新增字段 scope 一次性声明**（不分版本）：
- `AgentContent.description?: string` — frontmatter `description` 字段落点 + Phase A.3 SP block 数据源（当前 `AgentContent` / `Agent` / `AgentManifest` **无任何 description 字段**）
- `KodaXChildContextBundle.specialistName?: string` — specialist 名透传载体（当前 `types.ts:689` 无此字段）
- `ConstructedAgentRegistration.source?: 'built-in' \| 'extension' \| 'markdown:user' \| 'markdown:project' \| 'constructed:cli' \| 'constructed:llm'` — in-memory source tag
- `ChildProgressSnapshot.specialistName?` + dispatch-trace payload `specialistName?` — 诊断字段（FEATURE_177 + writeDispatchTraceIfEnabled 同步加）

### Why not alternatives

- **方案 X — 新建独立 user-agent 系统（绕开 Construction）**：rejected。会引入第二套 admission gate 或裸奔（claudecode 是裸奔，KodaX threat model 不接受）；同时违反 [ADR-021](#adr-021-agent-framework-boundary) 的多原语合并原则。Construction 已经为本场景准备好了：manifest JSON + admission 5-step。
- **方案 Y — 仅 ship Phase A（沿用 FEATURE_128 v0.7.50 scope）**：rejected。LLM-driven generation（必须 model 在 session 内写 manifest）+ CLI admit（必须出 session 命令行）两条入口对"用户给 agent 写一个 5 行 markdown" 的 ergonomic 都很差。markdown loader 是 user-onboarding 的 keystone，跟 dispatch 桥同周期 ship 才闭环可用。
- **方案 Z — 用 claudecode style markdown 直接 register（不走 admission）**：rejected。markdown frontmatter 是用户/extension 提供的不可信声明，绕过 admission 等于把 FEATURE_101 的 7 invariant 投资作废。markdown → manifest → admission 三步是必经路径。
- **方案 W — Phase A+B+C 跨多版本拆分**：rejected。三条入口的 wire point 完全重叠（registry + dispatch），分版本 ship 会造成 ABI 抖动（v0.7.43 ship A → 用户用 dispatch 但拿不到 specialist；v0.7.44 ship B → 用户开始写 markdown 但发现 dispatch 早就在了等他）。一版闭环。

### Implementation outline

**预设**：以下 step 实际行号引用基于 4-agent audit (2026-05-23) verify 的当前代码状态。

| Step | 文件 | 改动 |
|---|---|---|
| **A.0** （prereq） | `packages/coding/src/types.ts:689` | `KodaXChildContextBundle` 加 `specialistName?: string` 字段。**整个 Phase A 的载体类型基础，必须先落**（无此字段 specialist name 无法从 `toolDispatchChildTask` → `executeChildAgents` → `runFanOut` → `executeReadChild/executeWriteChild` 透传） |
| **A.0b** （prereq） | `packages/agent/src/admission/admission.ts` (`AgentContent`) | 加 `description?: string` 字段。frontmatter `description` 数据源 + Phase A.3 SP block 数据源（当前 `AgentContent` / `Agent` / `AgentManifest` 三处皆无此字段） |
| A.1 | `packages/coding/src/tools/registry.ts:498-530` (BUILTIN_TOOL_DEFINITIONS dispatch_child_task entry) | schema 加 `subagent_type?: z.string().optional()` + description 单 sentence qualitative (ADR-033 §1)：`'When the task matches a registered specialist (use list_agents to discover), dispatch as that specialist.'` |
| A.2 | `packages/coding/src/tools/dispatch-child-tasks.ts` (`toolDispatchChildTask` 处理函数，bundle 构建处 line 431-444) | (1) 从 tool input 读 `subagent_type` 放到 `bundle.specialistName`；(2) **unknown-name guard 在这里**（不在 child-executor）：若 `subagent_type` 提供 → 调 `resolveConstructedAgent(name)` 返 `Agent \| undefined`，undefined 时返 tool-result error 不 throw，含 `Available: ${listConstructedAgents().map(a => a.name).join(', ')}` 让 Worker 自纠错 |
| A.2b | `packages/coding/src/child-executor.ts` (`executeReadChild:240` + `executeWriteChild:317`，**`buildChildBundle` 函数不存在**) | inline 切换 `systemPromptOverride`：`bundle.specialistName` 提供 → 用 `resolveConstructedAgent(name).instructions`（resolver 返 `Agent \| undefined`，no 结构化 error 对象）；否则用 `CHILD_AGENT_SYSTEM_PROMPT`/`buildWriteSystemPrompt` 默认；同时计算**互补排除** `excludeTools = listAllTools() - specialistAgent.tools`（KodaXOptions.context 只有 `excludeTools` exclusion-only API，无 `includeOnlyTools`） |
| A.2c | `packages/coding/src/child-executor.ts:723` `validateWriteBundles` gate | **审查 + 补丁**：现 gate 仅允许 `parentRole=worker\|generator` 在 `H2_PLAN_EXECUTE_EVAL\|tool-dispatch` harness 派 write child。specialist write child 必须经此 gate 不被静默 drop —— 若 specialist 是 readOnly:false 但 parent role 不匹配现行白名单，需扩 gate 或显式拒绝（不能 silent drop） |
| A.2d | `packages/coding/src/child-progress-snapshot.ts` (FEATURE_177 ChildProgressSnapshot) + `dispatch-child-tasks.ts:283-370 writeDispatchTraceIfEnabled` | 都加 `specialistName?` 字段。`task_output` ring buffer 和 dispatch trace dump 才能保留 specialist context 用于事后诊断 |
| A.3 | `packages/coding/src/prompts/capability-sections.ts::buildCapabilityContextSections` (line ~85，13 段中 conditional-include 模式与 `mcp-capability-context` / `repo-intelligence-context` 同) | 加 conditional `specialist-agents` 段：`listConstructedAgents()` 为空 → 不注入；非空 → 注入 `=== Available specialist agents ===\n- ${a.name}: ${a.description ?? '(no description)'}\n...\nDispatch via dispatch_child_task(subagent_type="<name>").` |
| A.4 | `packages/coding/src/agents/worker-role-prompt.ts:137-138` (dispatchRules 数组末尾，line 138 `].join('\n')` 之前) | append **1 句** qualitative specialist-routing 指导（per ADR-033 §1+§3+§4+§5：不枚举 agent 名，不加 ✗，不加 FEATURE_xxx 注解）。**并发态势**：dispatchRules 当前**净空**（F189 B.1/B.2/B.3/B.5/B.6 均未触此块；F189 B.4 `52b08ada` 已 ship 仅改 line 125 LARGE CHILD OUTPUT 字面；F190 Phase 2a `5fa1c362` 已 ship 改 lines 1-28/55-57/223-228 不在 dispatchRules）—— append at line 137-138 之间**零冲突**。**保险动作**：实施前 `git fetch && git status` 再次确认 |
| B.1 | `packages/coding/src/construction/markdown-loader.ts` 新增 | 用 `parseYamlFrontmatter` from **`@kodax-ai/skills/shared/yaml`**（**不**用 gray-matter — repo 0 hits）；frontmatter `{name, description, tools, model}` + body → `AgentContent`（**不是**直接 AgentManifest）；扫两 dir（顺序：先 user 再 project，后者覆盖前者）；映射 `tools:["read","grep"]` → `ToolRef[]` 即 `[{ref:'builtin:read'}, {ref:'builtin:grep'}]`（`packages/coding/src/construction/types.ts:86 ToolRef` 是 `{ref:string}` schema-prefixed） |
| B.2 | `packages/repl/src/common/construction-bootstrap.ts` (与 `bootstrapConstructionRuntime` 并列) | 启动期单次调用 `loadAgentsFromMarkdown()`；每 file 走 `buildAdmissionManifest({name, content}) → Runner.admit(manifest)`（**`AgentManifest` 是 flat `Agent & {extras}` 不是 `{kind, name, content}` 包装形 — `packages/agent/src/admission/admission.ts:52` —— 必须先经 admission-bridge 转换**） → pass 即 `registerConstructedAgent(artifact, registration)` **带 invariant `registration` 第二参数**（不要单参 — 单参走 trusted-agent 路径会跳过 observe/assertTerminal hooks 让 invariant 强制静默失效）；fail 进 `{path, reason}[]` 数组返回（**模仿 claudecode `getAgentDefinitionsWithOverrides` `failedFiles` 返回模式**；当前 `rehydrateActiveArtifacts` 只返 `{loaded, failed, tampered}` count，本 feature 需 per-failure 详情） |
| B.3 | `packages/coding/src/construction/markdown-loader.test.ts` | happy path + missing `name` 字段（静默跳过，模仿 claudecode）+ missing `description` 字段（进 failed[]）+ admission fail + 同名冲突（project > user 由加载顺序保证）+ 非 .md 文件忽略 + frontmatter `tools` 引用未注册 builtin（admission `toolCapabilitySubset` invariant 拦截）。`beforeEach`/`afterEach` 调 `_resetAgentResolverForTesting()` (`agent-resolver.ts:138`) |
| B.4 | `packages/coding/src/construction/agent-resolver.ts` | `ConstructedAgentRegistration` 加 `source?: 'built-in' \| 'extension' \| 'markdown:user' \| 'markdown:project' \| 'constructed:cli' \| 'constructed:llm'` 字段（**in-memory only，不动 on-disk `AgentArtifact` schema**）。`registerConstructedAgent` 调用方按上述 enum 标 source；`listConstructedAgents` 投影暴露 source（`/agents list --by-source` 等后续 UI 消费） |
| C.1 | `packages/coding/src/extensions/types.ts:425` (`KodaXExtensionAPI`) | 加 `registerAgent: (name: string, content: AgentContent) => () => void`（**接收 `AgentContent` 不是 raw `AgentManifest`**，runtime 内部统一调 `buildAdmissionManifest`） |
| C.2 | `packages/coding/src/extensions/runtime.ts` | 实现 `registerAgent` 走 `buildAdmissionManifest({name, content}) → Runner.admit → registerConstructedAgent` (source='extension')；unregister fn 推入 `LoadedExtensionRecord.disposables` (per `runtime.ts:285` 既有 `disposables: Disposable[]` pattern with reverse-iterate dispose) |
| C.3 | `packages/coding/src/extensions/runtime.test.ts` | extension activate → registerAgent → resolve 拿到 + source='extension' → extension deactivate → resolve 拿不到 |
| 4 | `tests/feature-191-dispatch-specialist-pilot.eval.ts` + `tests/feature-191-dispatch-specialist-panel.eval.ts` + `tests/feature-191-dispatch-specialist-judge-audit.eval.ts` 三 driver | **驱动可与 Phase A/B/C 并行落 code**，**但跑 panel/audit 必须等 A.1 schema field 上 prod**（否则 binding capture 永远 0 by construction not by model）。Panel: 5 alias × 4 case × 5 run = 100 cells。Pilot: 1×1×1 `ark/v4flash`。3-judge audit 用 `tests/feature-188-worktree-drop-judge-audit.eval.ts:44` 同模板（judges = `['zhipu/glm51','ark/v4pro','kimi']` + `majorityVote()` 2/3）。aliasFallback `{'ark/v4flash':'ds/v4flash','ark/v4pro':'ds/v4pro'}` (`harness.ts:393` quota-err triggered)。**dump dir 双 mkdirSync** at test-suite start + 每次 writeFileSync 前（per `feedback_audit_dump_dir_vanishes` Windows tmpdir wipe 防御）。每 case mock registry 在 `beforeEach`/`afterEach` 调 `_resetAgentResolverForTesting()` |
| 4b | 同上 driver 内的 SHIP gate | Pre-registered: (a) C1 specialist matches dispatch rate ≥60% per alias; (b) C3 false-name dispatch rate ≤10% per alias; (c) C4 multi-specialist fan-out ≥50% per alias; (d) audit disagreement <10% per EVAL_GUIDELINES; (e) 4-of-5 alias 满足 (a)+(b)+(c)（kimi floor 单 alias DEFER 不阻 SHIP per [[feedback_model_structural_floor_not_prompt_tunable]]） |
| 5 | `docs/test-guides/FEATURE_191_v0.7.43_TEST_GUIDE.md` | 手测：用户写 `~/.kodax/agents/db-reviewer.md` → REPL 启动 → 任务 "review this migration" → 观察 Worker 派 specialist + child 使用 db-reviewer prompt |
| 6 | `CHANGELOG.md` v0.7.43 | "User-defined agents: drop `~/.kodax/agents/<name>.md` or use `api.registerAgent(name, content)` in extension; Worker auto-dispatches matching specialist via `dispatch_child_task(subagent_type=...)`. New fields: `AgentContent.description?`, `KodaXChildContextBundle.specialistName?`, `ConstructedAgentRegistration.source?`" |
| 7 | `docs/SDK_EMBEDDER_GUIDE.md` | 加 `loadAgentsFromMarkdown` + `registerAgent` 到 surface 表 |
| 8 | 影响测试更新 | (a) `cap-095-child-exec.contract.test.ts:107-108` `systemPromptOverride` 含 `'focused sub-agent'` 断言加 default-path guard; (b) `child-executor.test.ts:427-577` 多处 verbatim 断言加 specialist 分支变体; (c) `cap-097-child-worktree.contract.test.ts` 已在 FEATURE_188 删 — 不动 |

### Consequences

**正面**：
- **用户 5 分钟自定义专家** —— `vim ~/.kodax/agents/python-reviewer.md` 即生效，对齐 claudecode UX。
- **三条入口统一 admission** —— LLM-driven (F089) / markdown (B) / extension (C) / CLI（既有）走同一 `Runner.admit`，threat model 不分裂。
- **dispatch 可见性** —— Worker 看到 registry 后能自决何时调用 specialist，避免 "派 anonymous + prompt 里手写扮演 X" 的 prompt-pollution anti-pattern。
- **激活既有投资** —— FEATURE_087/088/089/101 ship 后用户实际使用率很低（无 dispatch 路径），本 feature 把"投入未变现"的 path 接通。

**负面 / 风险**：
- **worker-role-prompt.ts 并发态势（澄清，原评估过紧）** —— 2026-05-23 验证：dispatchRules 块（lines 119-138）当前**净空**。F189 B.1 (`557c29a4`)/ B.2 (`47a8101b`) 改 tool descriptions，**不**碰 worker-role-prompt.ts；F189 B.4 (`52b08ada`) 已 ship 仅改 dispatchRules 内 line 125 单 bullet 字面（LARGE CHILD OUTPUT）；F190 Phase 2a (`5fa1c362`) 已 ship 改 lines 1-28 / 55-57 / 223-228（handoffRules，**不在 dispatchRules**）。Phase A.4 append at line 137-138 之间**零冲突**。保险动作：实施前 `git fetch && git status` 再次确认。
- **markdown frontmatter 字段映射** v0.7.43 只 wire `name` / `description` / `tools` / `model` / `instructions`（body）。其它（mcpServers / hooks / memory / isolation / permissionMode / maxTurns / skills）**忽略 + 不报错**（前向兼容）。
- **`description` field 是新 schema 字段** —— 当前 `AgentContent` / `Agent` / `AgentManifest` 三处皆无任何 description 字段；A.0b 加 `AgentContent.description?: string`。**回归边界**：FEATURE_089 已存的 constructed agents 无 description，A.3 SP block 渲染 `(no description)` fallback，不要 throw。
- **`validateWriteBundles` parentRole gate 隐性 drop 风险** —— `child-executor.ts:723` 现 gate 按 `parentRole=worker\|generator` × `harness=H2_PLAN_EXECUTE_EVAL\|tool-dispatch` 过滤，若 specialist 是 `readOnly:false` 但 dispatching role 不在白名单会**静默 drop bundle**。A.2c 必须显式审 + 决定（扩 gate 或显式拒绝带 reason，**不能 silent drop**）。
- **Layer 2 eval 风险**：specialist routing 是新行为，floor model（kimi / ark/v4flash）可能在 C1 "应派 specialist" 场景下不识别 SP 注入的 registry block。**Mitigation**：pilot 先验，PARTIAL 走 prompt iteration；floor model `≥3 wordings × ≥5 runs each` 全 0 PASS 则按 [[feedback_model_structural_floor_not_prompt_tunable]] DEFER per-alias 不强求。
- **Eval sequencing 硬约束** —— Phase 4 driver 可与 Phase A/B/C 并行**写**，**跑** panel/audit 必须等 A.1 schema field 上 prod，否则 binding capture 永远 0 by construction not by model（同步性约束写入 acceptance）。
- **registry 空 vs 满 prompt 不一致**——空时不注入 block，满时注入。模型 SP 字符串变化 = prompt cache miss。**评估**：multi-user 通常一致（用户要么没 agent 要么有 ≥1 个），切换边界出现率低，TTFB 影响可接受。
- **dispatchRules anchor density** —— per F189 B.5 DEFER 教训，dispatchRules 是 mid-tier model（zhipu/glm51 + ark/v4pro）attention anchor。A.4 新句必须**末尾 append**，**不**插入数组中段，**不**重排既有 bullet。

**Tool registry retention**：CLI `kodax constructed admit` + Worker `scaffold_agent` 工具**保留不动**——markdown 是新增 ergonomic path，不是替换。三条 user-facing 入口共存，admission 单一。

### Alternatives considered

- **`/agents` slash UI（REPL 编辑器 / wizard）** — defer to v0.7.46+。markdown 文件 + 用户外部编辑器（VS Code / vim）足以闭环 Phase B；REPL 内 UI 是 UX 加分项，本 feature 不强求。
- **frontmatter 全字段映射（hooks / mcpServers / memory）** — defer。每个字段需要独立产品决策（KodaX hooks 走 FEATURE_063 absorbed extension hooks；mcpServers 走 FEATURE_065 协议成熟度路径；memory 走 v0.7.43 FEATURE_124）；本 feature scope 严格限 5 字段，避免堆耦合。
- **dispatch-time re-admit**（v0.7.50 FEATURE_128 原设计 Step 6）— defer。Boot-time admit 已经过 5-step gate；dispatch 时再跑一次的安全收益（防 manifest tampering）边际，性能开销线性增长。先 ship 不带 re-admit，生产数据证明需要再加。

### References

- 配套实施：FEATURE_191 设计文档 [v0.7.43.md](features/v0.7.43.md#feature_191-user-authored-custom-agents)
- 前置：FEATURE_087-090（Self-Construction staircase）/ FEATURE_101（Admission Contract）/ FEATURE_124（v0.7.43 memory markdown 路径同形）
- Supersedes：原 v0.7.50 FEATURE_128 dispatch-only placeholder
- claudecode 对照：[`loadAgentsDir.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/loadAgentsDir.ts)（markdown 加载 + 优先级合并）/ [`builtInAgents.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/builtInAgents.ts)（内置 + plugin + custom 合并）/ [`runAgent.ts`](file:///c:/Works/claudecode/src/tools/AgentTool/runAgent.ts)（dispatch 时 fork 子 query 循环）
- 关键 memory：[`feedback_selective_hunk_staging`](../../memory/feedback_selective_hunk_staging.md)（A.4 worker-role-prompt.ts 并发管控）/ [`feedback_concurrent_thread_git_race`](../../memory/feedback_concurrent_thread_git_race.md)（atomic add+commit）/ [`feedback_eval_pilot_before_scale`](../../memory/feedback_eval_pilot_before_scale.md)（Phase 4 eval 先 1×1×1 pilot）/ [`feedback_model_structural_floor_not_prompt_tunable`](../../memory/feedback_model_structural_floor_not_prompt_tunable.md)（floor model PARTIAL DEFER 策略）
- [ADR-021](#adr-021-agent-framework-boundary)（数据原语 home，markdown-loader 落 coding 还是 agent 的 trade-off）
- [ADR-033](#adr-033-claudecode-style-prompt-design-principles--qualitative-criteria-over-quantitative-rules-v0742-v0743)（A.3/A.4 prompt 段必须 qualitative 单 sentence，不枚举 agent 名，不加 ✗）

---

## ADR-036: Package Consolidation — Inline 5 Single-Consumer Subpackages into agent / coding (FEATURE_194, v0.7.43)

**Status**: ✅ Accepted + Shipped 2026-05-24 — 9 commits atomic ship (`b7235f0e → ced8a30d → 801eeae5 → c1301898 → 1fb0433a → 7523a5c0 → 324779b4 → 3bb70d1e → 本 commit`). 9 → 4 workspace packages 目标达成。5-gate per commit 全 PASS / net regression = 0 / $0 eval. See [docs/features/v0.7.43.md#feature_194-package-consolidation](features/v0.7.43.md#feature_194-package-consolidation--inline-5-single-consumer-subpackages--9--4-workspace-packages) for ship commit table + evidence.
**Driver**: KodaX 9 包 monorepo 实测 ~132k LoC（之前 framing "70k" 是 `find ... | xargs wc -l` 在 Windows 路径下的 measurement bug，真实 coding=66k 不是 4.7k）。**KodaX 不是代码更少，是投入更多能力（construction / repo-intelligence / task-engine / multi-tier middleware）但同时把包结构碎切**。9 包里 5 个明显过度切分（grep 实测全 0 外部 npm consumer，违反 CLAUDE.md YAGNI "3+ use cases" 标准），且 `@kodax-ai/session-lineage` 还存在 latent bug（agent 4 文件 import 它但 agent/package.json 没声明 dep，monorepo workspace 下靠 tsconfig path 工作，发布 npm 会断）。包合并目的不是"减代码"，而是减包数对应的 carrying cost：10 → 4 包发布 cycle / 9 → 4 build graph 节点 / 84 处 cross-pkg import 收敛到内部 relative path / IDE jump-to-source 顺畅。

**Decision**:

将 5 个 single-consumer 子包内联到 agent 或 coding：

| 子包 | 目标位置 | 内联理由 |
|---|---|---|
| `@kodax-ai/mcp` (2.7k) | `agent/src/capabilities/mcp/` | single-consumer (coding+repl+root src)，已 depend on agent + llm |
| `@kodax-ai/skills` (2.5k) | `agent/src/capabilities/skills/` | single ecosystem (coding+repl)，无非-agent 复用场景 |
| `@kodax-ai/tracing` (0.8k) | `agent/src/tracing/` | **agent self-merge** — agent 本就 depend tracing |
| `@kodax-ai/session-lineage` (5.6k) | `agent/src/session-lineage/` | **包描述自认 agent 子系统**，v0.7.35.1 是 deliberate split from agent，**修复 latent dep bug** |
| `@kodax-ai/repointel-protocol` (0.07k) | `coding/src/repo-intelligence/protocol.ts` | 69 LoC type-only contract，0 外部消费者，未来 30 分钟可 re-extract |

目标结构 **4 包**（对齐 pi 4 包数量）：

```
packages/
├── llm/        # 7.3k — LLM provider 抽象 (16 built-in aliases + stream 协议 + model registry)
├── agent/      # ~20.8k — Agent 框架 + capabilities + tracing + session-lineage
│   └── src/
│       ├── primitives/             # 现有：Agent / Runner / Handoff / Guardrail / Admission / Messaging / Memory / Team / Scratchpad / Construction
│       ├── runtime-middleware/     # 现有
│       ├── capabilities/           # 新增
│       │   ├── mcp/                # 原 @kodax-ai/mcp 全部内容
│       │   └── skills/             # 原 @kodax-ai/skills 全部内容
│       ├── tracing/                # 原 @kodax-ai/tracing 全部内容（self-merge）
│       ├── session-lineage/        # 原 @kodax-ai/session-lineage 全部内容（v0.7.35.1 Batch B 回流闭环）
│       └── index.ts                # 顶层 re-export — 公开 API byte-identical
├── coding/     # ~66.4k — Coding tools + prompts + agent-runtime + task-engine + construction + repo-intelligence
│   └── src/
│       ├── repo-intelligence/
│       │   ├── protocol.ts         # 新增 — 原 @kodax-ai/repointel-protocol 内容
│       │   ├── premium-client.ts
│       │   └── runtime.ts
│       ├── (其它 16 子目录不变)
│       └── index.ts                # re-export REPOINTEL_* + 原 coding API
└── repl/       # ~37.7k — Ink 终端 UI + REPL loop + slash commands + TUI 原语
```

### 包对应关系 — KodaX 4 包 vs pi 4 包

| KodaX 4 包 | pi 4 包 | 量级对比 |
|---|---|---|
| `@kodax-ai/llm` 7.3k | `pi/ai` 30k | KodaX llm 更精简（pi 把更多 provider impl 直接 vendor 进 ai 包） |
| `@kodax-ai/agent` 20.8k | `pi/agent` 8k | KodaX agent 含 capabilities + session-lineage + tracing 比 pi 大 2-3 倍 |
| `@kodax-ai/coding` 66.4k | `pi/coding-agent` 47k | KodaX coding 更大（含 construction / repo-intelligence / multi-instance / 复杂 task-engine 等 pi 无的能力） |
| `@kodax-ai/repl` 37.7k | `pi/tui` 11k + （pi/coding-agent 内含 REPL loop） | KodaX 单独包含 Ink UI + REPL loop + slash commands；pi 把 TUI primitives 单独包但 REPL loop 在 coding-agent 内 |

包数对齐，但内容分布不一样：pi "少包大单元 + tui 独立" vs KodaX "少包大单元 + repl 独立"。本 ADR 后 KodaX 结构成熟到 pi-shape 的镜像（4 vs 4，不强求镜像内容分布）。

### Why not alternatives

- **方案 X — 全包合并到 agent 形成 3 包结构 (llm/agent/repl)**: rejected。`coding` 66k LoC + 多个 distinct subsystem (task-engine / agent-runtime / tools / construction / repo-intelligence) 量级独立。`coding` 是 KodaX 的"应用层"承载具体 coding agent 实现，跟 agent 的"框架层"职责分离明确。
- **方案 Y — 保留 6 包（mcp/skills/tracing 合，session-lineage + repointel-protocol 保留独立）**: rejected per 2026-05-23 用户质疑后 grep 验证。session-lineage 包描述自认 agent 子系统 + latent dep bug；repointel-protocol "multi-host" 是意图非事实（0 外部消费者）。保留独立是 hypothetical-future-need rationalization 违反 YAGNI。
- **方案 Z — 起新聚合包名 `@kodax-ai/agent-capabilities` 装 mcp+skills**: rejected。包数没减（9 → 9-2+1 = 8）、release 复杂度没降、capabilities 类型未收敛到 3+ 案例（YAGNI 拒绝抽象）、改名只是 cosmetic relabel 不解决核心问题。
- **方案 W — 跨多版本拆分（v0.7.43 mcp / v0.7.44 skills / v0.7.45 tracing / v0.7.46 session-lineage / v0.7.47 repointel-protocol）**: rejected。5 个 inline 操作 wire pattern 完全同型（re-export + import 替换 + package.json + tsconfig），分版本只是无谓增加 release coordination；单 session 2.5-3 天 atomic ship 完成更经济，且 session-lineage 的 latent dep bug 应一次修不应拖。
- **方案 V — 引入 feature flag dual-path 让旧 `@kodax-ai/mcp` 等 import 走 deprecation shim**: rejected per [[feedback_no_parallel_refactor_paths]] — KodaX 节奏是"ADR + 一次性替换 + 多 commit/push + 可延迟 release"，不引入并行新旧代码路径。
- **方案 U — 保留 session-lineage 独立但修 agent/package.json deps**: rejected。修 deps 是把 latent bug 显式化为正式 dep 关系，但 session-lineage 跟 agent 是 circular dep（session-lineage depend agent + agent import session-lineage），修 deps 后 npm publish 仍可能因循环失败。合并消除循环。

### Consequences

**正面**：
- **Release 周期简化**：npm publish 10 → 4 包 / build graph 节点 9 → 4 / tsc -b 拓扑链短
- **84 处 cross-pkg import 收敛**：mcp 11 + skills 14 + tracing 10 + session-lineage 45+ + repointel 4 = 84 处 `@kodax-ai/*` import 转为 intra-package relative path，IDE jump-to-source 顺畅
- **"独立可用" 话语真实化**：剩 4 包每个都有独立 SDK use case（llm 提供 LLM 抽象 / agent 提供 agent 框架 / coding 提供 coding agent / repl 提供终端 UI）
- **修复 latent bug**：agent/package.json import-without-dep mismatch（session-lineage）自然消除
- **维护负担下降**：不再为 5 个 sub-package 各维护 README / package.json / tsconfig / files glob

**负面 / 风险**：
- **session-lineage 是 MED risk 单点** —— agent compaction critical path，9 个 cap-* contract test 全依赖。**缓解**：4a/4b 拆 soft-delete 两步，4a 保留 stub + deprecation re-export 兜底，4a commit 强跑 compaction.test 全套 + agent runner.test + 9 个 cap-* contract test + task-engine compaction.test。
- **skills 失去 zero-dep claim**：agent transitive deps（llm 现 agent-internal）通过 inline 后暴露给 skills 消费者。**缓解**：subpath export `@kodax-ai/agent/capabilities/skills` 兜底 tree-shake。
- **外部 npm consumer breakage**（若有）：原 `import { X } from '@kodax-ai/{mcp,skills,tracing,session-lineage,repointel-protocol}'` 在 v0.7.43 后失败。**缓解**：CHANGELOG breaking note + sed 替换模板（per FEATURE_147 migration playbook）；先 `npm view` 5 包 download stats 确认（基本预计零）；如非零再发最后版 stub 带 deprecation warning。
- **repointel-protocol 未来 re-extract**：69 LoC type-only 文件，若 codex/claude/opencode 真要接 daemon，30 分钟可 extract 出来。**可接受**。
- **agent 包变大到 20.8k**：跟 pi/agent 8k 相比偏大，跟 pi/coding-agent 47k 相比仍是 1/2 量级，认知负担可控。

### 保留行为（zero behavior change）

- 所有公开 API 类型签名 / 函数语义 / 默认值 / 错误形态 byte-identical
- agent 顶层 re-export：`MCPManager` / `MCPCatalog` / `SkillRegistry` / `SkillLoader` / `SkillResolver` / `Tracer` / `Span` / `SpanData` / `TracingProcessor` / `LineageExtension` / `LineageCompaction` / `appendSessionLineageLabel` / `applyLineageTruncation` / `applySessionCompaction` / `buildSessionTree` / `createSessionLineage` / `forkSessionLineage` / 等 ~30+ session-lineage helpers
- coding 顶层 re-export：`REPOINTEL_CONTRACT_VERSION` / `REPOINTEL_DEFAULT_ENDPOINT` / `RepoIntelligenceHost` / `RepoIntelligenceIntent` / `RepointelCommand` / `RepointelRequestPayload` / `RepointelRpcRequest` / `RepointelRpcResponse` / `RepoPreturnBundle` 等 type/const
- subpath export 兜底（optional 但提供）：
  ```ts
  import { MCPManager } from '@kodax-ai/agent/capabilities/mcp';
  import { SkillRegistry } from '@kodax-ai/agent/capabilities/skills';
  import { Tracer } from '@kodax-ai/agent/tracing';
  import { LineageExtension } from '@kodax-ai/agent/session-lineage';
  import { REPOINTEL_CONTRACT_VERSION } from '@kodax-ai/coding';
  ```
- 下游 consumer 仅需改 import source string 一处（5 个 sed 替换覆盖所有迁移）：
  ```bash
  sed -i 's|@kodax-ai/mcp|@kodax-ai/agent|g' src/**/*.ts
  sed -i 's|@kodax-ai/skills|@kodax-ai/agent|g' src/**/*.ts
  sed -i 's|@kodax-ai/tracing|@kodax-ai/agent|g' src/**/*.ts
  sed -i 's|@kodax-ai/session-lineage|@kodax-ai/agent|g' src/**/*.ts
  sed -i 's|@kodax-ai/repointel-protocol|@kodax-ai/coding|g' src/**/*.ts
  ```

### Sequencing

本 ADR 配套 FEATURE_194 在 v0.7.43 release window 内 ship，**严格在 FEATURE_193（V1 Chain Full Retirement）12-commit 全部完成 + push + 全测试绿 + git working tree clean 之后启动**。FEATURE_193 已于 2026-05-23 ship 完成（commits `9fb07d67` → `26af8605`），working tree clean 已验证。两个 refactor 在文件层完全不相交（193 改 `packages/coding/src/agents/` + `agent-runtime/`；194 改 `packages/{mcp,skills,tracing,session-lineage,repointel-protocol}/` 包根 + 所有 `@kodax-ai/*` import 站点），但顺序化 ship 避免 import graph 在 193 删除 V1 dead code 过程中被 194 同时改写带来认知负担和 git merge 风险。

### References

- 配套实施：FEATURE_194 [v0.7.43.md](features/v0.7.43.md#feature_194-package-consolidation)
- 先例：FEATURE_147 v0.7.37 npm publishing pipeline + `@kodax/ai` → `@kodax-ai/llm` rename（853 处 import-update 单次 atomic ship 成功，migration playbook 模板源）
- 先例：FEATURE_142 v0.7.35.1 Batch B — session-lineage 从 agent 拆出去的历史；本 ADR 把它合回去 closure the loop
- 先例：FEATURE_142 v0.7.35.1 Batch E — Package Boundary Cleanup + Capability Sections Dedup Helper
- 前置：FEATURE_193 v0.7.43 V1 Chain Full Retirement（codebase 最小化 baseline，已 ship 12 commits）
- pi reference（项目本地已不在，凭 2026-05-23 earlier session 数据）: 4 包 = ai / agent / coding-agent / tui
- 关键 memory：
  - [`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md) — 不引入并行新旧代码路径
  - [`feedback_concurrent_thread_git_race`](../../memory/feedback_concurrent_thread_git_race.md) — atomic `git add + commit`
  - [`feedback_selective_hunk_staging`](../../memory/feedback_selective_hunk_staging.md) — 并发 thread 同文件用 `git add -p`
  - [`feedback_workspace_packages_need_rebuild`](../../memory/feedback_workspace_packages_need_rebuild.md) — packages/*/src 改完必 `npm run build:packages`
- [ADR-021](#adr-021-agent-framework-boundary) — agent 包边界历史 trade-off
- CLAUDE.md "Add code cautiously" + "NEVER add abstractions without 3+ use cases" + "极致轻量化" 三条原则的 YAGNI 边界判定

---

## ADR-038: Per-Project Session Storage — Canonical-Keyed Directory Layout + Archive Semantics Split + Flat-Pool Migration (FEATURE_219, v0.7.46)

**Status**: ✅ Accepted & Implemented — FEATURE_219, v0.7.46（Phase 1-4 + review hardening 已 ship：per-project 布局 + archive 语义拆分 + flat-pool auto-migration 全部落地）。

> **编号说明**:ADR-037 已由 [FEATURE_208 (v0.7.45)](features/v0.7.45.md#L1797) 预留(process hardening threat model),本 ADR 让号取 038。

> **Note — migration 默认开启**:flat-pool → per-project auto-migration 默认 ON(locked + journaled + non-destructive),**首次以本版运行即对真实 `~/.kodax/sessions` 生效**,把平铺的 `{id}.jsonl` 一次性归入 `<projectKey>/` 子目录。因此任何直接扫描该目录的工具/测试都必须按 per-project 布局读取(见 [v0.7.46 SA-goldens `listSessionFiles` 递归读取修复](features/v0.7.46.md))。

**Driver**:

1. **全平铺无分层**:`~/.kodax/sessions/` 实测 580 文件 / 242MB,全部 `{id}.jsonl` 平铺。项目归属只靠每文件首行 `meta.gitRoot` / `runtimeInfo.canonicalRepoRoot`。`list()`([storage.ts:1044-1205](features/../../packages/repl/src/interactive/storage.ts)) 要列「当前项目会话」得**遍历全部文件、各读 64KB 头**再过滤 —— O(all sessions),正是 FEATURE_157 / SDK listing 一串性能补丁的根因。
2. **三套"archive"语义撞车**(用户困惑根源):(A) `{id}.archive.jsonl` **island 边车**(单 session 内部被 rewind 掉的 off-path 分支,lineage >500 条时 `runMaintenance()` 抽出瘦身,与主文件**配对**、本就该留在原地)；(B) `archived-` 前缀**整 session 归档**([public-api.ts:47-50](../packages/repl/src/session/public-api.ts) 注释自陈 "reserved for future use",**从未实现**)；(C) `~/.kodax/sessions-archive/` **旧目录**(2-3 月老文件,代码零引用)。A↔B 命名撞车让用户误以为 A 是"没归档成功的 session"。实测 13 个 `.archive.jsonl` 全是 A、12 个 PAIRED、1 个孤儿(`20260509_152541` 主文件已删边车残留)。
3. **非 git / 临时 / 无路径会话污染主池**:实测含海致交付目录、`kodax-storage-*` 嵌入测试临时目录、`(none)` 无 gitRoot 会话、`C:\` vs `C:/` 大小写漂移脏数据。
4. **参照系**:claudecode(每 cwd 一目录 `projects/<sanitize(cwd)>/<uuid>.jsonl`,无索引,worktree 前缀扫描兜)、codex(日期分层 `sessions/YYYY/MM/DD/` + cwd 写 meta + SQLite state DB)、opencode(单 SQLite + 内容寻址 project id = git-remote-url 哈希/root-commit 哈希)。三者布局差异由**主产品轴**决定:claudecode/KodaX 主轴=「resume 当前项目」,codex 主轴=「全局按时间翻 + cwd 当过滤器」。

**Decision**:

1. **布局 = 每项目一目录**(对齐 claudecode 主轴):`~/.kodax/sessions/<projectKey>/<id>.jsonl`。列表退化成 `readdir(单目录)` = O(sessions-in-project),消掉 scan-all。
2. **projectKey 分层**:`canonical 仓根`(git,源自 [workspace-runtime.ts:48-61](../packages/repl/src/interactive/workspace-runtime.ts) 的 `--git-common-dir` 派生,**今天每个 session 已在算**)→ `裸 cwd`(非 git)→ `_unknown/`(连 cwd 都没有的老孤儿兜底桶)。文件夹名 = 路径归一化(小写盘符消 Windows 大小写漂移)后 sanitize 成**可读 slug + 短 hash 后缀**(`<slug>-<8hex(canonicalRoot)>`,对齐 claudecode `sanitizePath` 的 hash 兜底):slug 给人眼,hash 后缀防碰撞 —— `C:/a-b`、`C:/a/b`、大小写/符号折叠后 slug 可能撞,hash 后缀保证唯一。每文件夹放 `project.json` 清单(`canonicalRoot` / `displayName` / `lastUsed`),picker 读它即可不必解析每个 session meta,**写入时比对 `project.json.canonicalRoot` 做最终冲突检测**(slug+hash 仍撞 → 第二段 hash)。
3. **worktree = canonical 自动归并 + UI 标签**:一个仓所有 worktree 共享同一 `--git-common-dir` → 同一 canonical key → 同住项目文件夹(满足"归到出仓项目一起")。扁平存放,**零新存储字段** —— `meta.runtimeInfo.workspaceRoot`(`--show-toplevel`,worktree 时 ≠ canonicalRepoRoot)已记录,picker 凡 `workspaceRoot ≠ canonicalRepoRoot` 打 `[wt: <basename>]` 标签区分(满足"明确显示是单独 worktree")。可选「只看当前 worktree」过滤复用 `workspaceRoot` 精确匹配。
4. **归档语义彻底分家**:(A) island 边车 `{id}.archive.jsonl` → **`{id}.islands.jsonl`** 改名,把 "archive" 一词**只留给整 session 归档 B**；(B) 整 session 归档 = **move 到 `<projectKey>/archived/`**(codex 风格物理搬家,KodaX 是文件不是 DB,move 比 soft-delete 列更贴) + `archive` / `unarchive` + 落地预留的 `includeArchived`(语义从「`archived-` 前缀」改为「`archived/` 子目录」)。**`archive` / `unarchive` / `delete` 一律成对处理 `{id}.jsonl` + `{id}.islands.jsonl`**(只移主文件会再造孤儿边车,正是本次要消除的那种)。迁移时**退役 `sessions-archive/` 旧目录** + **隔离**现存孤儿边车(迁 `_unknown/orphan-islands/` + 报告,**不删**)。
5. **附带减码**:folder key 即项目身份 → 删 `list()` 的 scan-all 过滤 + [storage.ts](../packages/repl/src/interactive/storage.ts) 的 `pathsEqual` Windows 大小写 hack(归一化已在 folder key 收口) + 部分 `isSameCanonicalRepo` 跨过滤体操。净 LoC 预期下降,符合「minimalist & 少打补丁」。
6. **迁移器(planner + executor，destination 规则)**:对每个平铺文件,**用 runtime 同一解析器**作用在它记录的 `gitRoot` 路径上(老 session 的 gitRoot 多半还在盘上 → 现场解析出与未来 live 行为**确定性收敛到同一 key**,避免老文件路径键、新文件键裂成两目录)；盘上已不存在的 gitRoot → 归一化路径 + 短 hash 桶;非 git/临时 → 各自 cwd 文件夹;真无路径 → `_unknown/`。**planner 只算** `{from, to, sidecarFrom?, sidecarTo?, projectKey, reason}`(可测、可 dry-run、可打印「580 files → N projects」对账)、**executor 才 move**,连带 `{id}.archive.jsonl → {id}.islands.jsonl` 成对搬。**孤儿边车(主文件已不在)绝不自动删** —— 移到 `_unknown/orphan-islands/` 并记入 migration report(客户数据不许被「聪明地」清掉)。**真实 move 不得早于 locator-reader(见 7)落地**:现有 reader([storage.ts:612](../packages/repl/src/interactive/storage.ts) 只找 `<sessionsDir>/<id>.jsonl`)会读不到已被移走的 session,中间态不可读。
7. **id-only locator 层(保 SDK 契约不破)**:现有公开 API `loadSession(id)` / `forkSession(id)` / `rewindSession(id)` / `deleteSession(id)` 都是 **id-only**([public-api.ts:275-419](../packages/repl/src/session/public-api.ts)),FEATURE_173 起 Space 还要跨项目列 + watch。分目录后**不改 id-only 签名**,在 `FileSessionStorage` 内加 `resolveSessionLocation(id)`,查找顺序:① 当前 projectKey `<key>/<id>.jsonl` → ② 当前 `<key>/archived/<id>.jsonl` → ③ legacy 平铺 `<sessionsDir>/<id>.jsonl` → ④ bounded scan `<sessionsDir>/*/<id>.jsonl` + `<sessionsDir>/*/archived/<id>.jsonl`。load/fork/rewind/delete 均先过它。`listSessions` summary 加**可选** `projectKey?` / `archived?`(向后兼容,Space 可当 hint 但不强制)。`watchSessions` 改 watch/poll 各 project dir(POSIX:顶层发现新 project dir + 每个 project/archived dir 注册 watcher;Windows:poll snapshot 从「顶层 .jsonl」扩成「所有 project dir 下的 id 集合」)。legacy 平铺 fallback(③)**保留 ≥1 版本周期**:新写入走 project dir,旧平铺仍可 `load(id)` 命中。**不把完整文件路径暴露给 SDK** —— 只露 `projectKey`,完整 path 会把存储布局变成 public contract,日后更难改。
   - **全局唯一 id(硬决策,堵 §7 ④ bounded-scan 歧义)**:现 `generateSessionId()` 是秒级 `YYYYMMDD_HHMMSS`([session.ts:50](../packages/agent/src/session-lineage/session.ts) 无 ms/random),平铺池靠文件名碰撞「掩盖」同秒冲突(实为静默 overwrite 隐患),**分目录后不同项目可同 id → `loadSession(id)` 不确定**。故新写入 id **必须全局唯一**(追加 ms + 短 random,或 collision-retry + `O_EXCL` 原子创建);迁移**检测重复 id**,历史重复时 id-only **优先当前 projectKey**,仍歧义 → 返回明确 **ambiguity(null + 日志,不猜)**,`listSessions` 已带 `projectKey` 供消费侧精确定位。此决策**顺带堵掉**平铺期同秒静默 overwrite 的 latent bug。
8. **升级后首次使用自动迁移(transparent、locked、journaled、resumable、non-destructive)** —— 别的客户不会手动跑迁移器,所以做成自动,但**先有 §7 双布局兼容读、再自动迁移**,中断也不丢、不变不可读:
   - **触发点**:不放 constructor(不能 async)。在 `list/load/save/fork/rewind/delete/watchSessions` 每个入口开头 `await this.ensureLayoutMigrated()`,内部用**一次性 Promise cache** 保证每进程只跑一次。
   - **检测(layout marker)+ 完成顺序写死**:`~/.kodax/sessions/.layout.json` = `{version:2, migratedAt, from:"flat-v1"}`。无 marker **且**顶层存在 `*.jsonl` → 判定需迁移。**marker 只在「所有 move 完成 + 顶层平铺清空 + journal complete」之后,用 temp file + atomic rename 写入**。**启动时若存在 incomplete journal → 优先 resume journal,不能仅凭 marker 跳过**(marker 在则隐含 journal 已 complete,但仍以 journal 状态为防御性真值)。
   - **跨进程锁 + stale 回收**:`~/.kodax/sessions/.migration-lock/` 目录锁(`fs.mkdir` 原子,跨平台)。抢不到 → 另一个 KodaX/Space 正在迁移,当前进程**继续走 §7 兼容读**(不阻塞读);**写操作等迁移结束**,避免一边搬一边写同一 id。锁目录内放 `owner.json` `{pid, startTime, heartbeatAt}`;**stale 回收**:进程不存在或 heartbeat 超时 → reclaim(防持锁进程崩溃后 lock 永久残留 / 写永久等待)。测试覆盖「持锁者崩溃后下次启动能续 journal」。
   - **journal(可中断续跑)**:`~/.kodax/sessions/.migration-journal.jsonl`,每 move 一步 append `{from, to, done:true}`。下次启动发现 journal 未完成 → **继续 forward 迁移**(不自动回滚、不自动删数据)。
   - **rollback 降级为 dev 工具**:生产姿态是 forward-only + journaled + 非破坏;`move 回平铺` 仅作开发期手动 escape hatch,不在中断时自动触发。
   - 我的 580 文件只是这套自动迁移的**一个实例**,不再是特殊手动流程。

**Why not alternatives**:

- **裸 cwd 做 key(claudecode 原样)**: rejected。会**退化** KodaX 今天已免费算好的两个归并 —— 同仓子目录启动被拆散、worktree 与主仓分家;且 sanitize 不消 Windows 盘符大小写 → **FEATURE_157 resume-loss 复活**;且"列整个项目"需跨文件夹交叉扫(成本回来)。claudecode 用裸 cwd 是因它无 canonical 层、接受 worktree 前缀扫描兜;KodaX 既已付费算 canonical,用裸 cwd 等于买好东西不用。
- **日期分层 `YYYY/MM/DD`(codex)**: rejected。codex 主轴=全局时间线、cwd 仅过滤器,与 KodaX「按项目 resume」相反;真按项目分目录会丢失 newest-first 单路 walk;按 cwd 过滤又贵到必须补 SQLite。KodaX 规模(百级/项目)未到单目录爆炸,日期分层是**未来逃生舱**(某项目涨到数千文件再在其内部加 `YYYY/MM/`),现在不建。
- **单 SQLite 库(opencode)**: rejected。丢掉 JSONL append-only 即崩溃恢复日志 + 可检视性;ORM 层重,违背「极致轻量 / 3+ 用例才抽象」;当前无关系查询刚需。**目录即索引**给 90% 收益、5% 复杂度;待 Space 真出现「跨项目全局列表 @ 规模」3+ 实例再上索引(YAGNI)。
- **内容寻址身份 = git-remote-url 哈希(opencode)**: rejected as over-engineering。其主卖点"统一 worktree"被 `--git-common-dir` canonical 路径**今天就已满足**;remote 哈希额外只多买「仓被移动/重新 clone 后会话仍跟随」—— hypothetical,违 YAGNI,且要 `.git/kodax` 缓存 + 启动跑 `git remote`。folder 名也从可读退化成不透明哈希。
- **物理 `worktrees/<名>/` 子文件夹**: rejected(用户 2026-06-07 定)。扁平 + meta 标签更简、信息(`workspaceRoot`)全现成、列表一次 readdir;物理隔离的 eyeball 收益不抵两层 walk + 写入判 workspaceRoot 的成本。

**Eval posture**: 无需 prompt eval —— 纯 session persistence infrastructure,CLAUDE.md「Prompt Eval — Non-triggers」明列 "Compaction / session persistence infrastructure"。验证靠单测(folder key 解析 + 碰撞矩阵 / **id 全局唯一 + 重复 id 歧义解析** / **迁移幂等 + journal resume + stale-lock recovery + non-destructive orphan handling** / archive-unarchive 成对 / list 单目录) + 迁移 dry-run 实跑 580 文件对账。

**先例 / 关键 memory**:
- 参照对照三家(claudecode `sessionStoragePortable.ts` / codex `rollout/recorder.rs` / opencode `core/project.ts`),2026-06-07 三 Explore agent 实地核实。
- [`feedback_no_parallel_refactor_paths`](../../memory/feedback_no_parallel_refactor_paths.md) — 不引入并行新旧路径;迁移用双布局兼容读 + journaled forward(非破坏、可中断续跑),不做 dual-path flag(rollback 仅 dev escape hatch)。
- [`feedback_workspace_packages_need_rebuild`](../../memory/feedback_workspace_packages_need_rebuild.md) — 改 `packages/repl/src` 后必 `npm run build:packages`。
- FEATURE_157(Windows 大小写 resume-loss)的 `pathsEqual` hack 在本 ADR 后由 folder-key 归一化收口、可退役。

---

## ADR-039: MCP 2025-11-25 Reverse Capabilities — 声明=实现承诺 + 反钓鱼 Elicitation + 零配置 OAuth Discovery + `type:"http"` 配置别名 (FEATURE_222, v0.7.48)

**Status**: Accepted (2026-06-11, shipped v0.7.48)

**Context**: v0.7.47 交付了 MCP `2025-11-25` 的 forward（client→server）半边，但 client 仍声明空 `capabilities:{}`、对所有 server→client 请求回 `-32601`。本 ADR 记录补齐 reverse（server→client）半边时的关键决策。参照对照 `C:\Works\claudecode`（标杆）+ `C:\Works\PubGItProj\codex`，2 个 Explore agent 实地核实其 OAuth/elicitation 实现。

**Decisions**:

1. **声明=实现承诺（capability declaration = implementation promise）**。`buildInitializeCapabilities()` 只在对应 handler 被 host 注入时才点亮 `initialize.capabilities` 的键。
   - *Why not advertise-all*：声明了却不实现 = 协议违规（conformant server 会发请求然后我们回 -32601 或挂起）。本决策让 feature **逐 slice 可增量交付**（roots → elicitation → oauth 各自独立点亮），且 headless host 不注入任何 handler 时行为与改造前完全一致（全部 -32601）。这也是为什么 `sampling` 留了 runtime seam 但**不点亮**——没有 host 注入 `sample`，capability 就不声明，server 不会发。

2. **`ask_user_question` 原语下沉 agent 层 + active-interaction registry（调用时解析）**。原语从 `@kodax-ai/coding` 移到 `@kodax-ai/agent`（coding re-export 向后兼容），因为 MCP runtime 在 agent 层、够不到 coding。MCP provider 在交互 loop 之前就构造，但 server 可在任意时刻 elicit → 用 module-level `setActiveUserInteraction`/`getActiveUserInteraction` 注册表，在**调用那一刻**解析 live 交互面（非构造时）。
   - *Why not 构造时注入*：构造时还没有 live REPL 对话框；late-binding registry 是唯一能让"启动期构造的 provider"在"运行期"拿到真实 UI 的方式。镜像既有 active-extension-runtime 模式。

3. **Elicitation 反钓鱼三件套**：`McpElicitRequest` 带 `serverId`（runtime 在 dispatch / -32042 / OAuth consent 三处注入）→ form + url prompt 都展示「哪个 MCP server 在请求」；form 收集后加 **review-before-send** 确认（列出将发送的值 + Send/Cancel）；url mode 展示完整 URL + 域名、**绝不自动打开浏览器**、**绝不让 model 窥探 URL/内容**。
   - *Why*：elicitation 是 server→user 的注入面，是钓鱼向量（恶意 server 可伪装索要 token）。最高杠杆防御是「让用户知道是谁在问」+「发送前可审阅」。这是 spec User-Interaction Model 的 client SHOULD。

4. **OAuth 零配置 discovery + 复用 url-elicitation 作 consent gate**。401 → RFC 9728 PRM → RFC 8416/OIDC AS metadata → RFC 7591 DCR → PKCE(S256) + RFC 8707 `resource` → `127.0.0.1` loopback。授权 URL 通过**同一个 url-elicitation 反钓鱼门**展示（不另造 UI）。`config.auth` 端点字段改 optional（零配置）。
   - *Why not 静态配置*：成熟客户端（claudecode/codex）都是 discovery-based 零配置；要求用户手填 `authorizationUrl`/`tokenUrl` 不现实。既有 FEATURE_065 静态路径保留（仅在三字段齐备时走）。
   - *Why CIMD 不做*：Client ID Metadata Documents（SEP-991）是*推荐*增强非 MUST，需要 server 端 `client_id_metadata_document_supported`；DCR(RFC 7591) 是注册基线且 codex 也只用 DCR。CIMD 列为 non-goal，待真实目标 server 需要时再评估。**故对外表述为「discovery/login/step-up 完成」而非「完整对齐 2025-11-25」**。
   - *callback 加固*：先监听再展示 URL（消除丢 redirect 竞态，首结果 buffer）；redirect URI 用 `127.0.0.1` 与监听一致（避开 IPv6 `localhost`/`::1` 错配，对齐 codex/RFC 8252）；PKCE 强制 S256，AS 不支持即硬失败拒绝降级到 `plain`。

5. **`type:"http"` 是配置层 alias，不是 wire protocol**。`createAutoHttpTransport` 先 POST `initialize` 当 Streamable HTTP，仅在 `400/404/405` fallback 到旧 HTTP+SSE；`401/403/5xx/网络错误`不 fallback（auth 挑战仍走 OAuth 流程）。diagnostics 记 `resolvedTransport`。
   - *Why not 直接映射成 `streamable-http`*：生态里 `type:"http"` 的语义是「HTTP MCP server，自己判断 flavour」；直接当 streamable 会让只支持旧 SSE 的 server 连不上。auto-detect 在 runtime 层（initialize 本就在 runtime 发），改动面最小。

6. **catalog 对 optional list 容错**：`resources/list`/`prompts/list` 回 `-32601`（按 error code 判定）当空数组，不让整个 catalog refresh 失败；`tools/list` 仍硬失败。
   - *Why tools/list 不容错*：无 tools = 无核心能力，该 server 实际不可用，硬失败比静默空 catalog 更诚实。（实测「小智数据问答」server 正是 `prompts/list` -32601 但 tools 正常的案例。）

**Eval posture**: 无 prompt 改动 → $0 LLM eval（CLAUDE.md「Prompt Eval — Non-triggers」）。验证靠 130+ MCP 单测（每 slice 有 fake-MCP-server）+ 真实「小智数据问答」server 实测（type:http → http:auto->sse、发现 tool、tools/call 发出）。

**先例 / 关键 memory**:
- 参照对照 claudecode（OAuth CIMD+DCR / elicitation serverId 展示 / 127.0.0.1 loopback）+ codex（rmcp DCR / `127.0.0.1/callback/<hash>` / 无 RFC 9728）。
- [`feedback_concurrent_thread_git_race`](../../memory/feedback_concurrent_thread_git_race.md) — GPT 并发改同批 MCP 文件，选择性 staging / 原子提交。
- [`feedback_old_design_doc_verify_against_code_first`](../../memory/feedback_old_design_doc_verify_against_code_first.md) — GPT cross-review 的论断逐条对代码核实（CIMD「MUST」被核为 SHOULD/optional）。

---

## ADR-040: Workflow Process Layer — Agent-Layer Domain-Neutral Snapshot/Event + Child Telemetry Correlation + Restricted-Source Validation (FEATURE_229, v0.7.50)

**Status**: Accepted

> **Later status (2026-06-18 / v0.7.52)**: FEATURE_229 remains the current
> workflow process boundary. v0.7.51 added durable session tool replay,
> workflow run `hostMetadata`, and inline workflow skill-reference propagation
> on top of this contract. v0.7.52 was maintenance-only for this area: no
> workflow architecture change, but the runtime/docs baseline is now Node.js
> 20+.

**Context**: FEATURE_217 (v0.7.49) 已交付动态工作流的完整产品闭环（生成 JS harness、capsule、save/rerun、worktree isolation、REPL `/workflow`）。但工作流的「运行过程」本身还不是 agent 层标准的 process/event/snapshot——SDK 宿主、REPL inline/fullscreen、未来 extension/automation 只能各自拼 UI 和状态解释。FEATURE_229 把这一层抽象成可订阅契约。本 ADR 记录其架构取舍（feature 设计见 [features/v0.7.50.md](features/v0.7.50.md)）。

**Decisions**:

1. **Workflow process 是 agent 层 domain-neutral 的 snapshot/event，不耦合 `KodaXEvents`**。`@kodax-ai/agent/workflow` 暴露 `WorkflowProcessSnapshot` / `WorkflowProcessEvent` / `isFinalWorkflowProcessStatus`；一个薄 reducer 把已有 `WorkflowEvent` 折叠成 snapshot，**不让 generated script 感知 process 状态**。
   - *Why*：保持层独立（CLAUDE.md）。SDK 宿主订阅工作流进度不应被迫拖入 `@kodax-ai/coding` 或 REPL 类型。agent workflow 包**不 import `KodaXEvents`**。

2. **事件只保留三种粗粒度类型**（`workflow_started` / `workflow_updated` / `workflow_finished`），细粒度 phase/agent/step 状态折进 `snapshot.items`。
   - *Why not 全 app-server 事件 taxonomy*：v0.7.50 不发布完整 app-server 协议（YAGNI）。粗事件 + 快照 diff 足以驱动 UI 与 SDK，且避免提前发明协议。

3. **child completion 与 digest 解耦：runtime 暴露 domain-neutral `updateTaskSummary(taskId, { summary, summaryStatus })`**。child 完成立即置 `completed` + `summaryStatus:'pending'`（确定性摘录作 interim），model-authored digest 在关键路径外算好后经该通道作为后续 `workflow_updated`（`result`/`unavailable`）交付；run 已 stop/cancel 时 late digest 静默丢弃。
   - *Why*：v0.7.49 的 digest 在 child 结果返回前同步生成，rate-limit 时「完成」感被阻塞。runtime 只收 `{summary, summaryStatus}` 纯数据，**具体 LLM 自蒸馏仍留 coding**（与 ADR-030/ADR-021 一致：判断/蒸馏属 coding，invocation kernel 属 agent）。worktree-isolated child 保留阻塞式 digest，确保 digest 在 worktree 清理前跑完。

4. **child/tool 遥测走「既有 `KodaXEvents` 回调 + 可选 meta 尾参」，不新开事件通道**。回调签名扩展为 `(x, meta?)`，meta 为 `KodaXToolEventMeta` / `KodaXActivityEventMeta` / `KodaXWorkflowEventMeta`，携带 `toolId`、child agent identity、`WorkflowEventCorrelation`（`workflowRunId`/`childAgentId`/`itemId`）。`onChildActivityEnd` 标记 child 离开执行器。
   - *Why not 第二套事件协议*：宿主只需把每个 tool/thinking/text/progress 事件**归因**到发起它的 child agent 和 workflow run，一个可选 meta 参数即可，不必复制一套并行 event taxonomy。`WorkflowEventCorrelation` 由 coding 层填充，agent workflow 包仍不 import `KodaXEvents`。REPL 据此把 child 活动路由到 bounded `ChildActivitySurface`，不污染主 transcript。

5. **host policy 与 lifecycle controller 属 coding/SDK 边界，不进 domain-neutral runtime**。`WorkflowHostPolicy`（`autoStart` off/confirm/on + `maxAgents`/`maxConcurrency`/`tokenBudget` 上限）clamp caps；`createWorkflowLifecycleController` 提供 stop/pause/resume/result/artifact/delete/prune/identity/preflight。
   - *Why*：它们需要 run storage、artifact 读取、invocation policy 和宿主产品策略，本质是 coding 关注点。host policy 只能更严（不能抬高 KodaX 硬上限、不能绕过 child permission gate）。lifecycle controller 不导入 REPL 类型、不输出 ANSI、不要求宿主解析 slash-command。

6. **generated/saved 工作流源码在 generate/save/rename/replace/run 各路径过 `validateRestrictedWorkflowSource`**（JS 编译检查 + 对去注释/去字符串后的源做策略扫描），generator 增加有界多轮 repair loop（syntax + smoke 执行检查）。`wf.output(taskId)` 别名为 `wf.snapshot(taskId)`（`output` 保留兼容）。
   - *Why*：generated JS 在受限 VM 执行，落盘/运行前先验证可编译且不含越界源模式，比运行时再失败更早暴露问题；smoke 执行用 fake API 跑一遍 harness 形状，抓住「能编译但结构不可显示」的生成缺陷。

7. **identity 模型显式三态、run graph append-only**：`runId` 不可变历史 / saved capsule 版本化（rename 改 capsule identity）/ revision 是新对象。`revise --replace` 确认后移动 saved 名字并把旧 capsule 归档到 `.revisions/<savedName>/`，rename/revise 元数据记为事件或 sidecar，不重写旧时间线。
   - *Why*：用户/ SDK 宿主需要稳定 identity + rename/revise/provenance 而不必记 opaque run id；历史 run 必须保持可审计。

**Layering 边界总结**：snapshot/event schema + 终态 helper + `updateTaskSummary` 通道 ∈ `@kodax-ai/agent`（domain-neutral）；run manager bridge、lifecycle controller、host policy、`KodaXEvents` correlation 填充、digest 自蒸馏、capsule preflight ∈ `@kodax-ai/coding`；inline/fullscreen 渲染 + `ChildActivitySurface` ∈ `@kodax-ai/repl`（只消费 snapshot，不作 source of truth）。

**Eval posture**: 主体为 SDK/runtime 契约与 UI，非 prompt 内容 → 该部分 $0 LLM eval；验证靠各 slice 单测（process reducer / lifecycle controller / generator smoke / child telemetry / 契约测试）+ 全量套件绿。**例外**：同窗附带的 role-prompt「语言连续性」规则触碰 LLM-facing prompt（CLAUDE.md role-prompt.ts 是 eval trigger），需补 prompt-eval。

**先例 / 关键 memory**:
- 承接 FEATURE_217（v0.7.49）的产品闭环；本 ADR 只补 process/SDK/lifecycle 层，不降级 dynamic JS harness。
- ADR-030（判断/蒸馏留 coding、invocation kernel 留 agent）与 ADR-036（包内联、层独立）是分层取舍的直接依据。
- [`feedback_concurrent_thread_git_race`](../../memory/feedback_concurrent_thread_git_race.md) — 本版多线程并发开发，按功能分批原子提交。

---

## ADR-041: Provider Empty-Content Compatibility Contract

**Status**: Accepted

**Context**: KodaX supports multiple OpenAI-compatible and
Anthropic-compatible coding gateways. Several runtime paths can create
assistant or tool-result turns with no user-visible substance:
hidden-tool-only assistant turns, microcompaction, history cleanup,
thinking sanitization, compressed/restored sessions, interrupted tool loops,
and empty stdout/tool results. Some gateways reject empty assistant content,
but writing a text placeholder such as `...` into KodaX history leaks a fake
assistant answer to SDK users, changes the model-visible transcript, and can
fragment provider prompt caches.

**Decision**:

1. Empty-content compatibility is a provider-boundary contract, not a prompt
   behavior question. Provider serializers may use a minimal wire-only
   placeholder only when the target gateway requires non-empty assistant
   content. That placeholder must not become SDK output or persisted
   user-visible assistant text.
2. The mandatory verification artifact is
   `tests/provider-empty-content-contract.eval.ts`. It runs each case through
   both the current KodaX adapter path and a direct raw wire probe where the
   protocol supports it.
3. The default live panel is the customer-relevant provider set:
   `kimi-code`, `zhipu-coding`, `minimax-coding`, `mimo-coding`, `mimo`,
   `ark-coding`, and `deepseek`. Official `anthropic` / `openai` are not the
   default gate for this project because they are not the primary customer
   deployment path.
4. Adding a new provider, changing a provider base class, changing message
   serialization, changing history cleanup, changing compaction, or changing
   recovery/sanitization logic must run this eval for every affected provider
   with a configured key. If a key is unavailable, record the skipped provider
   explicitly in the PR/release note and run it before declaring that provider
   supported for the changed behavior.
5. Raw eval dumps are the source of truth. Store them under the OS temp path
   emitted by the eval (`kodax-eval-dumps/provider-empty-content-contract`),
   not in the repo. Summaries in docs or PRs must cite the dump path and list
   accepted/rejected cases per provider.

**Runbook**:

```bash
KODAX_EVAL_PROVIDER_EMPTY_CONTENT=1 npm run test:eval -- provider-empty-content-contract

KODAX_EVAL_PROVIDER_EMPTY_CONTENT=1 \
KODAX_EVAL_PROVIDER_EMPTY_CONTENT_PROVIDERS=kimi-code,deepseek \
npm run test:eval -- provider-empty-content-contract
```

**Acceptance**:

- `kodax_path` must accept all cases marked required by the eval.
- `raw_wire_probe` is observational. A raw rejection is acceptable and is
  precisely the evidence that a provider may need a wire-only fallback.
- Empty `tool_result` payloads must remain empty tool results; they must not
  be rewritten to an assistant-visible `...`.
- A provider change is not complete until this eval either passes for the
  affected provider or the unsupported/missing-key exception is documented.

## ADR-042: Reasoning Single-Tracking — `effort` as the Sole Reasoning Control (retire V1 reasoning-mode/depth dual track + CAP-019 harness auto-upgrade)

**Status**: Accepted

**Context**: Reasoning control had grown into a dual track. `effort`
(`KodaXWireReasoningEffort`: `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`/`auto`)
was the user-facing control (Ctrl+T ladder, `/effort`, `--effort`, per-model
capability resolution via `resolveReasoningEffort`), while a parallel legacy
track — `reasoningMode` (`off`/`auto`/`quick`/`balanced`/`deep`) + `thinking
depth` (`off`/`low`/`medium`/`high`) — still flowed through the plan, the
per-turn override, the worker role resolution, the extension hook, and the
provider request. The legacy track was **lossy** (it cannot express
`minimal`/`xhigh`/`max`) and forced every layer to carry both encodings.
Separately, CAP-019 added a harness that could *auto-upgrade* reasoning
mid-task (depth-escalation / task-reroute), and the `KodaXHarnessProfile`
(H0/H1/H2/PLANNED) carried per-harness budget/round tables.

**Industry comparison** (verified against a Claude Code reference tree):
Claude Code and Codex have **no** harness-level reasoning auto-upgrade —
effort is fixed per turn and only the user changes it. Claude Code's agent
loop has **no per-complexity budget table**: `maxTurns` is set per agent
*role* (fork=200 / hook=50 / …), not per task tier, and the main loop relies
on the LLM's own stop signal. KodaX's per-harness budget tables were a
V1-multi-harness vestige with no industry analogue.

**Decision**:

1. **`effort` is the single canonical reasoning control end to end.** The
   routing plan (`ReasoningPlan.effort`), the per-turn override
   (`thinkingLevel` / `runtimeThinkingLevel` / the `provider:before` extension
   hook), the worker role resolution (`resolveRoleEffort`), and the provider
   request (`KodaXReasoningRequest.effort`) all carry effort only. The legacy
   `mode`/`depth` fields were removed from `KodaXReasoningRequest` /
   `KodaXNormalizedReasoningRequest`; `normalizeReasoningRequest` is
   effort-only.
2. **CAP-019 harness auto-upgrade is retired** (no harness re-runs a turn with
   "stronger reasoning"). This aligns with Claude Code / Codex: effort is the
   user's lever, not the harness's.
3. **Per-harness budget/round tables collapse to single constants**
   (`MANAGED_WORK_BUDGET_CAP=200` / `MANAGED_MAX_ROUNDS=8` /
   `MANAGED_WORK_BUDGET_EXTENSION=200`). The H0/H1/H2 tiers no longer selected
   different agent topologies (V2 is a single Worker loop), so they were only
   budget tiers reachable via the resume seed — a latent fresh-vs-resume
   inconsistency. `MAX_ROUNDS` is a progress-display denominator (it grows by 1
   on each approved budget extension), not a work cap; the real ceiling is the
   budget controller plus the per-agent inner tool loop.
4. **Two legacy types survive deliberately, demoted to bounded roles, not as a
   reasoning track**: `KodaXReasoningMode` remains only as the deprecated
   `KodaXOptions.reasoningMode` / `--reasoning` compat boundary (mapped to
   effort on load via `mapLegacyReasoningModeToEffortIntent`);
   `KodaXThinkingDepth` remains only as the internal *budget-size* enum
   (`effortToThinkingDepth(effort)` → `resolveThinkingBudget`). Fully deleting
   them is a follow-up gated on migrating the budget map to effort keys and the
   CLI/config surface.
5. **Provider wire is unchanged by construction.** `effortToThinkingDepth`
   mirrors the exact `effort → mode → depth` derivation the old normalizer
   used, so every provider × effort emits the same `reasoning_effort` /
   `thinking.budget_tokens`. This is the behaviour-preservation contract for
   the provider-budget change.
6. **2026-10-31 correction: root effort is a selection, not a role default's
   ceiling.** Built-in AMA Worker, SA and Script roots inherit the current
   selected effort. Retired `balanced/deep` profiles must not lower
   `high/xhigh/max`. Explicit specialist profiles use native effort values;
   legacy declarations normalize at SDK/admission/resolution boundaries.
   Self-modification uses the same effort ordering. Explicit child `auto`
   remains a selection; omission alone inherits. Profile aliases and scoped
   rejection learning may still change physical wire parameters without
   rewriting user intent. Client `activity.reasoning` exposes the primary
   request's attributed wire result, separately from Session settings;
   new requests clear it and stale/child results cannot replace it.

**Consequences**:

- One reasoning encoding to reason about; `minimal`/`xhigh`/`max` now survive
  the per-turn override and worker path (previously collapsed to the nearest
  legacy mode).
- The `provider:before` extension hook and `setThinkingLevel` now carry effort
  values (breaking for extensions that passed legacy mode strings).
- The harness-prompt variants (`HARNESS_PROFILE_OVERLAYS` H0/H1/H2) are
  LLM-facing and remain pending an EVAL_GUIDELINES 5-alias panel before
  removal — they are NOT covered by this ADR's code changes.

---

## ADR-043: Harness via Static LLM Judgment — Worker Self-Judges from Static Guidance + Verifier Fires on Objective Metrics (retire router→harness prompt injection for the Worker)

**Status**: Accepted

**Context**: KodaX classified every request with a keyword heuristic
(`inferIntentGate` / `inferTaskSignal`) into a `harnessProfile` (H0/H1/H2) and a
`recommendedMode`, then injected *different* prompt overlays
(`HARNESS_PROFILE_OVERLAYS` + `EXECUTION_MODE_OVERLAYS` + a `[Task Routing]`
classification dump) into the Worker's system prompt per the prediction. This
router-predicts-then-tells-the-LLM shape violated KodaX's own ADR-033 ("the LLM
is a colleague making a judgment, not a program looking up a table"). The
Sidecar Verifier (FEATURE_196) also fired on a coarse "any tool use → verify"
gate, wasting tokens on trivial work. **Industry comparison** (verified against
Claude Code + Codex reference trees): neither has a router or complexity
pre-classifier — "when to plan / dispatch / review" is static guidance the LLM
self-applies; neither gates verification on a per-task complexity classifier.

**Decision**:

1. **Verifier activation is rule-based on objective execution metrics, not LLM
   self-report** (H2). `composeGateDecision` reads `mutationTracker`
   (writes / estimated lines / files + a new `riskyShellOps` count), `roundRef`
   (rounds), and `todoStore` (plan committed). It fires on substantial / risky
   work (risky shell op, a committed Todolist, > `ROUNDS_VERIFY_THRESHOLD`
   rounds, multi-file, or > `TRIVIAL_LINES` single-file) and skips provably
   trivial observed work (one small edit, or a grounded read-only lookup). LLM
   self-report was rejected: a model that has finished a task does not
   volunteer "I didn't finish / please review me". The conversational floor +
   default-fire are preserved, so the F184 intent-vs-action floor (a text-only
   claim with no tool evidence) still fires.

2. **The Worker self-judges the kind of work from static EXECUTION GUIDANCE, not
   from a router-injected overlay** (H3). `buildWorkerInstructions` carries a
   static block (execute-then-self-check / review-high-signal / broad-audit /
   investigation-root-cause / planning / ambiguity), written ADR-033-style as
   informal use-cases, not RULE A/B/C labels. The Worker role-prompt no longer
   splices `promptOverlaySection`. **Validated** by a 5-alias panel
   (`zhipu/glm52` + `kimi` + `mimo/v25pro` + `mmx/m3` + `ds/v4pro`) × 5 case × 2
   variant × 3 run, judged by the orchestrating Claude reading raw outputs (not
   regex): behavioural parity with the old overlay across no-ceremony /
   plan-first / review / investigation / dispatch, and a shorter prompt
   (−21…−590 chars). Driver kept as a permanent regression sweep
   (`tests/h3-static-guidance-{pilot,panel}.eval.ts`).

3. **The dead LLM-router cluster is deleted** (−534 LoC): `routeTaskWithLLM` and
   its whole transitive set went unreachable when FEATURE_193 switched
   `createReasoningPlan` to `buildFallbackRoutingDecision`. `shouldUseModelRouter`
   was renamed `requiresRoutingHeuristics` — it never selected an LLM router.

**Scope boundaries (deliberately NOT changed)**:

- **The overlay machinery (`buildPromptOverlay` / `HARNESS_PROFILE_OVERLAYS` /
  `EXECUTION_MODE_OVERLAYS`) stays** — it is still live for the SA / direct path
  (`capability-sections.ts` `prompt-overlay` section). H3 only removed the
  *Worker's* consumption (`AMA_OWNED_SECTION_IDS` already excluded it from the
  capability block, so there was no double-injection). Migrating the direct path
  is out of scope (it handles trivial H0 tasks).
- **`harnessProfile` / `KodaXTaskRoutingDecision` stay** — they remain live
  decision fields (repo-intelligence gate, payload, checkpoint, budget, UI). A
  rename to `workerChain` / `repoContextNeed` is high-churn (90–237 refs across
  3 packages) and deferred; a non-`harnessProfile` repo-context gate is the
  prerequisite for any future removal.

**Consequences**:

- The Worker's behaviour is now driven by static principles + its own judgment,
  matching Claude Code / Codex and KodaX's ADR-033 stance.
- Verifier activation is objective and explainable; trivial tasks skip
  verification, substantial / risky work still fires.
- The metric gate's `hasPlan` signal depends on Todolist generation, which the
  static guidance must not regress — the H3 panel includes Todolist-generation
  rate as a first-class metric (it did not regress).

### Phase 2 addendum — harness-tier collapse + Verifier metric fixes

A follow-up full-chain trace (cross-checked against an independent GPT pass)
established that the V1 H0/H1/H2 harness tier is **not just retired but
collapsed to a single constant, and was never fully cleaned**:

- `selectHarnessProfile` unconditionally returns `'H0_DIRECT'`, so
  `decision.harnessProfile` is **always `H0_DIRECT`** in V2; the runtime
  `harnessRef` is **always `'PLANNED'`**. `deriveTopologyCeiling` still emits
  H1/H2 into `upgradeCeiling`, so a request is simultaneously `decision=H0`,
  `runtime=PLANNED`, `ceiling=H2` — a semantic tear with no functional effect.
- Every branch keyed on `decision.harnessProfile` is therefore dead-or-constant:
  provider-policy's `=== H2` warning block, the repo-intelligence
  `!== 'H0_DIRECT'` overview clause, `hypothesis-check` write fan-out
  (`=== H2`, now permanently inactive), `deriveQualityAssuranceMode`'s
  `!== 'H0_DIRECT'` clause, `harnessToBudget` (dead behind
  `budget?.totalBudget ??`), and the checkpoint harness round-trip
  (`PLANNED`-identity). The dead decision-clauses were removed (P1.1–1.4);
  `harnessToBudget` + checkpoint-harness remain as harmless constants.

**Verifier work-scale gate fixes (P0)** — two coverage regressions in the H2
metric gate were found and fixed: (1) the mutation tracker omitted `multi_edit`
(a `mutates-fs` tool the Worker prompt actively encourages), so multi_edit work
produced `writeOps=0` and skipped verification; (2) line estimation used
`abs(new-old)`, collapsing equal-length rewrites to 1 line so large rewrites
slipped the fire rule — now uses touched lines (`max(old,new)`, summed across
`multi_edit` edits).

**Known remaining gap (narrow)**: H3 migrated the **AMA Worker** to static
self-judgment. **Child tasks are already clean** — every dispatched child runs
with a `systemPromptOverride` (`CHILD_AGENT_SYSTEM_PROMPT` / specialist
instructions) that bypasses `buildSystemPrompt` entirely
(`reasoning-plan-entry.ts` returns the override before
`buildCapabilityContextSections`), so the router `prompt-overlay` section never
reaches them. The only path that still injects the full router overlay is the
**explicit top-level `--agent-mode sa` session** (`capability-sections.ts`
`prompt-overlay` section) — a rare, user-selected mode. Aligning it (drop the
overlay + port the static EXECUTION GUIDANCE into `system.ts`) is an optional
LLM-facing follow-up, lower priority now that the common paths (Worker +
children) are all clean. `harnessProfile` / `KodaXTaskRoutingDecision` are
retained (the live consumers now read only the semantic fields —
primaryTask/recommendedMode/complexity/risk/mutationSurface/assuranceIntent/
needsIndependentQA — not the tier).

### Phase 3 addendum — SA alignment + dead overlay & AMA-controller removal

The "known remaining gap" above is now **closed**, and the dead routing-text
machinery it sat on top of was removed (verified by a full-chain trace + an
independent GPT pass, then build + 4053-test green):

- **P1.7 — SA path aligned.** A single static `EXECUTION_GUIDANCE` block
  (`prompts/execution-guidance.ts`) is now shared verbatim by the AMA Worker
  (`buildWorkerInstructions`) and the top-level `--agent-mode sa` path
  (`capability-sections.ts` swapped its `prompt-overlay` section for an
  always-on `execution-guidance` section). Neither path receives router overlay
  text; both self-judge from the same guidance. Validated against the canonical
  5-alias panel for both paths.
- **P1.6 — decisionSummary de-harnessed.** The role-prompt decision summary no
  longer emits `Harness:` / `Topology ceiling:` lines (regression-guarded in
  `role-prompt.test.ts`); the semantic routing fields stay.
- **#6 — router prompt-overlay text machinery deleted.** Once the Worker (H3)
  and SA (P1.7) stopped consuming it, `buildPromptOverlay`'s output reached no
  prompt (all four consumer paths dead-ended; `builder.test.ts` proves the text
  is dropped), so it was no longer LLM-facing and needed no eval — the
  eval-backed migration already happened in H3/P1.7. Removed
  `EXECUTION_MODE_OVERLAYS` + `HARNESS_PROFILE_OVERLAYS`, `buildAmaControllerOverlay`,
  `buildPromptOverlay` (+ its barrel export), `buildWorkIntentGuidance`, and the
  misleading "binding routing decision" hint. The 3 call sites set
  `promptOverlay: ''` (field retained on the plan type).
- **#4 — AMA-controller advisory chain deleted.** The FEATURE_061 AMA-controller
  pre-computed a tactical/managed profile + tactics + child-fanout admissibility
  and injected it as advice. Its consumers died in sequence (fanout-scheduler
  gate deleted in 5b7d1dad; FEATURE_193 retired the Scout managed-upgrade path;
  #6 cut the last text consumer), leaving only write-only-unread runtime
  telemetry. Removed `buildAmaControllerDecision` + helpers, the
  `KodaXAmaControllerDecision`/`KodaXAmaProfile`/`KodaXAmaTactic`/`KodaXAmaFanoutPolicy`
  types, the `amaProfile`/`amaTactics`/`amaFanout`/`amaControllerReason` runtime
  fields, the public export, and the dead `applyScoutDecisionToPlanRunner` Scout
  residue. **Capabilities are carried by live mechanisms, not the advisory:**
  approach selection by the static EXECUTION GUIDANCE, verification by the
  Sidecar Verifier gate, child fan-out by `dispatch_child_task`, and write-fanout
  safety by `validateWriteBundles` (`parentRole==='worker'`, never depended on
  the routing decision). **KEPT (then renamed): the child-fanout classification
  type** — used by `dispatch_child_task`, child bundles/status, and the REPL work
  strip, independent of the advisory. It was kept here and renamed
  `KodaXAmaFanoutClass` → `KodaXChildFanoutClass` in the follow-up below.
- **#1 / #5 — Verifier metric coverage + regression guards.** The mutation
  tracker now covers every `mutates-fs` registry tool (a source-parity test
  fails if a new one is added untracked); added the de-harness regression guards
  (`role-prompt` Harness/Topology absent + a non-harness provider-policy evidence
  case).

**Breaking (pre-1.0, internal):** removes incidental barrel exports
(`buildPromptOverlay`, `buildAmaControllerDecision`, and the `KodaXAma*` advisory
types — none in the SDK embedder guide) and the AMA runtime-state telemetry
fields.

### Phase 3 follow-ups — child-fanout rename, harness-tier dead-code, spent evals

- **`KodaXAmaFanoutClass` → `KodaXChildFanoutClass`.** The type is the child-task
  dispatch/display classification (used by `dispatch_child_task`, child
  bundles/status, the REPL work strip), independent of the deleted AMA-controller
  advisory; the legacy `Ama` prefix was misleading and was renamed across
  llm/coding/repl.
- **Harness-tier dead branches removed.** With `decision.harnessProfile` collapsed
  to a constant `H0_DIRECT`, the remaining branches were dead-or-constant and were
  folded out: `harnessToBudget` (→ the H0 constant), the payload-builder complexity
  ternary + always-true `harness === 'H0_DIRECT'` guards, `HARNESS_ORDER` /
  `getHarnessRank` (no callers), the role-prompt H2 skill-section variant (emitted
  text unchanged), the `buildFallbackRoutingDecision` H1 literal (overwritten by
  `selectHarnessProfile`), and `reviseCountByHarnessRef` (created/passed but never
  read). All behavior-preserving (coding suite green).
- **Harness-tier field KEPT as an accurate constant (decision).** The harness-tier
  *concept* (multi-tier H0/H1/H2 routing) is retired — only the single tier H0
  remains. The `harnessProfile` field (on `KodaXTaskRoutingDecision`,
  `KodaXManagedTaskStatusEvent`, `KodaXTaskContract`, checkpoint, and the REPL
  status display) now accurately reports `H0_DIRECT` (= single-pass execution),
  so it is **not** dead/misleading — it is a constant-valued but honest field.
  Removing it would be a UX change (drop the REPL harness indicator) + a public
  schema break + a checkpoint migration for ~zero benefit, so per KodaX
  minimalism the field is retained. The dead/misleading machinery (overlays,
  AMA-controller, dead branches) is what mattered, and that is gone.
- **Spent comparison evals removed.** The `h3-static-guidance-{panel,pilot}` and
  `sa-static-guidance-panel` evals compared the router overlay (`buildPromptOverlay`)
  against the static EXECUTION GUIDANCE; they reached their KEEP verdict and
  shipped P1.7/H3, after which #6 deleted the overlay baseline. The comparison can
  no longer run (baseline gone) and the substrate is unchanged since KEEP, so the
  spent drivers were deleted. The behavior stays guarded by the role-prompt /
  capability-sections unit assertions (P3#5); the KEEP verdict lives in git
  history. `decision-summary-*` evals are unaffected.

**Dead Scout cluster removed (follow-up done):** `inferScoutMutationIntent` +
its `ScoutMutationIntent` / `ScoutScopeHint` types + the
`ManagedRolePromptContext.scoutScope` field + `isReviewEvidenceTask` were a
self-contained FEATURE_193 residue (production call sites already deleted;
reachable only from their own tests; `scoutScope` never set/read). Traced the
`ScoutScopeHint ↔ scoutScope` entanglement (both dead) and removed the cluster.
All internal (`_internal/managed-task`), so no SDK-surface impact; the live
tool-policy guards are untouched.

### Phase 3 review-driven fixes (a second GPT pass on the cleanup)

A follow-up review surfaced two real defects introduced earlier in this work,
both now fixed:

- **SA Direct Path Rule + caller overlay regression.** P1.7 replaced the
  capability-sections `prompt-overlay` section (which rendered
  `context.promptOverlay`) with the static EXECUTION GUIDANCE. Its intent was to
  drop the *router* overlay, but `context.promptOverlay` also carried the SA
  task-family Direct Path Rule (output-shaping, e.g. `lookup → concise answer
  with file paths`, not covered by EXECUTION GUIDANCE) and any caller-supplied
  overlay — both dropped as collateral, uncaught because the P1.7 eval compared
  only router-overlay-vs-static. Re-emit the `prompt-overlay` section when
  `context.promptOverlay` is set, alongside execution-guidance; the router
  overlay no longer rides this channel (it lived in `reasoningPlan.promptOverlay`,
  now `''`), so only the Direct Path Rule + caller overlay return.
- **Verifier mutation-metric mislabels.** #1 added every registry `mutates-fs`
  tool to the tracker, but `scaffold_tool` / `scaffold_agent` only return a
  fillable JSON skeleton (no disk write) — they were mislabeled `mutates-fs`
  (now `readonly`) — and `activate_agent` is `mutates-state`, not `mutates-fs`,
  yet a fragile parity-test parser let it leak into the set. With the earlier
  blind-write heuristic this made the Verifier over-fire on non-fs work. Fixed
  the registry labels, hardened the parity parser (tool-level indent + reset on
  every sideEffect), reduced the set to the 9 genuine fs-mutators, and replaced
  the `writeOps>0 && filesChanged===0` heuristic with an explicit
  `tracker.unattributedWriteOps` counter (undo / worktree_* / stage_*) that the
  gate fires on — which also catches a pathless write co-occurring with an
  attributed edit. Also dropped the `reviseCountByHarnessRef` test residue left
  by the P2 step-2 removal.
- **topologyCeiling / upgradeCeiling collapsed to H0_DIRECT.** The remaining
  H1/H2-valued residue was retired the same way as `harnessProfile`: kept as a
  field but made an accurate constant. `deriveTopologyCeiling` (FEATURE_112:
  read-only/docs → H1, code/system → H2) had no live consumer
  (`inferRequiresBrainstorm` / `selectHarnessProfile` received it but never read
  it; it only reached REPL/status/payload display, where it showed a misleading
  `Upgrade ceiling: H2` for a run that can never escalate), so it was deleted and
  both call sites set the ceiling to `H0_DIRECT`. The assurance signal it keyed
  on stays queryable on the decision (mutationSurface / assuranceIntent /
  complexity / needsIndependentQA). Tests migrated to semantic (the redundant
  ceiling assertions removed — each mirrored an asserted `mutationSurface` — and
  the `reasoning-feature-112` derivation matrix deleted), plus one invariant test
  that the ceiling is always `H0_DIRECT`. This completes the harness-tier
  retirement: every routing field is now either gone or an accurate H0 constant.

---

## ADR-044: Workflow Authoring Parity with the Claude Code Harness

**Status**: Accepted — shipped in v0.7.58 (FEATURE_246; concrete decisions ratified as ADR-046/047/048).

**Context**: KodaX's Dynamic Workflow (FEATURE_217 + 231/232/234/235/236/238/245)
is a *productised, safety-first* capability: a workflow script is produced by a
separate context-blind `sideQuery` generator
([generator.ts](../packages/coding/src/workflows/generator.ts)), hard-validated
(manifest + forbidden-token + 4-scenario smoke + 2-attempt repair), executed in a
`node:vm` sandbox
([script-runner.ts](../packages/agent/src/workflow/script-runner.ts)), and its
write children get machine-checkable postcondition verification with auto-repair
([agent-adapter.ts](../packages/coding/src/workflows/agent-adapter.ts)). A
completed run can be promoted to a shareable `WorkflowCapsule`.

A 2026-06-29 investigation compared this against the Claude Code harness Workflow
tool (the orchestrating model writes a self-contained script **inline**;
free-function API `agent()/parallel()/pipeline()`; per-child `schema`/`effort`;
`resumeFromRunId` journal). 26/27 cross-checked claims confirmed against source.
Finding: KodaX is at parity-or-ahead on **safety** (sandbox, postcondition
verification, approval gate, capsule), but the **authoring-experience** gap is
real and concentrated on four axes — (1) the script is authored by a separate
generator that cannot see the main conversation ("隔一层"); (2) child results are
untyped `finalText` strings the script must `JSON.parse`; (3) no streaming
`pipeline` primitive (barrier-only `wf.parallel`); (4) no result-cache resume.
Axes (3) and (4) are **already owned** by
[FEATURE_232](features/v0.7.85.md#feature_232-replay-aware-workflow-pipeline-primitive)
(v0.7.85) and
[FEATURE_231](features/v0.7.75.md#feature_231-durable-workflow-replay-resume)
(v0.7.75). Axes (1) and (2) have no home — this ADR opens it (FEATURE_246).

**Decision**:

1. **Add a model-inline authoring path** (FEATURE_246). Register a model-callable
   workflow tool whose `script` is written directly by the orchestrating Worker
   (which carries full conversation context), and run it through the **unchanged**
   existing pipeline: `validateGeneratedWorkflowSource` →
   `createRestrictedWorkflowModule` → `runRestrictedWorkflowScript` → coding
   backend + verification. Principle: **change the author, not the safety layer.**
   The `sideQuery` generator is retained as a *fallback* for `/workflow create
   "<NL>"` and non-interactive / low-capability hosts; it is not removed.

2. **Add `outputSchema` to child spawn** (FEATURE_246). When present, the child is
   asked to end with a fenced JSON block; after it completes the workflow layer
   extracts, parses, and validates that block against a focused JSON-Schema subset
   (`type` / `enum` / `required` / `properties` / `items` / `additionalProperties`)
   and, on a hard miss, runs **one bounded repair turn** — this is the
   **validate-and-repair** path (NOT a forced structured-output tool: coupling
   validation to the actively-evolving provider tool-call parser was deliberately
   rejected — see the "validate-and-repair vs forced-tool" note in
   [FEATURE_246](features/v0.7.58.md)). `WorkflowTaskResult` carries the parsed
   `structured` object alongside `finalText`. This is **orthogonal** to
   existing `WorkflowTaskVerification` (which checks *side-effects* — did it write
   the files), so both can apply to one child. KodaX ends up a superset:
   shape-validation **and** side-effect-validation, where Claude Code has only the
   former.

3. **Small expressiveness adds** (FEATURE_246): per-child `effort` (wired to the
   existing effort-first reasoning resolver, FEATURE_233) and one-level nested
   `workflow(name, args)`.

4. **Pipeline and same-session resume are absorbed into FEATURE_246, re-derived
   against the harness.** FEATURE_232 (pipeline) and FEATURE_231 (resume) pre-dated
   any benchmark against the Claude Code harness and got the coupling backwards.
   Corrected:
   - **Pipeline ships standalone and resume-ready, NOT behind resume.** It must be
     a runtime-scheduled primitive with deterministic `pipeline/item:N/stage:M`
     scopes (a naive in-sandbox `Promise.all` cannot supply stable identities
     because the runtime sees calls in non-deterministic completion order) — but
     assigning those scopes is cheap and independent of whether resume exists.
     The dependency inverts: **resume consumes pipeline's scopes; pipeline does not
     depend on resume.** API is positional `pipeline(items, ...stages)` (drop
     232's object-config + manual ids); a throwing stage drops that item to `null`.
   - **Only the same-session parity subset of resume is kept** (deterministic
     scopes, input-hash prefix divergence, complete result cache,
     `Date.now`/`Math.random` determinism enforcement). The harness resume is
     *same-session only*; KodaX's heavier cross-process crash-recovery half of
     FEATURE_231 (write-ahead journal as execution authority, lost-write safety
     policy, attempt/corruption ceremony) is **not** parity and is split out as
     optional **231b**, not folded into 246.
   - Result: full Claude-Code authoring parity is delivered by **FEATURE_246
     alone**. FEATURE_232 is absorbed; FEATURE_231 is split (parity subset →
     246, 231b deferred).

5. **Defer the capsule metadata layer (YAGNI).** The `WorkflowCapsule` provenance
   / requirements / intent triplet is infra ahead of a real consumer (cross-user
   sharing / a marketplace), which a single-user CLI does not have — it conflicts
   with CLAUDE.md "never add for hypothetical futures / abstract after 3+ cases".
   Keep the *lightweight* saved-workflow surface (`.kodax/workflows/*` + `args` +
   discovery + `/workflow save|list|rerun`), which has a real recurring/team
   consumer. No existing capsule code is deleted; it is simply not expanded, and
   FEATURE_246 does not depend on it.

**Scope boundaries (deliberately NOT changed)**:

- Sandbox, forbidden-token policy, smoke validation, manifest validation,
  approval gate, run-graph events, postcondition verification + repair — all
  reused as-is.
- The generator and the AMAW natural-language intercept stay; model-inline is an
  *additional* entry, gated to AMAW/AMA modes like every other workflow entry
  (SA never exposes it), per
  [invocation-policy.ts](../packages/coding/src/workflows/invocation-policy.ts).
- No change to `wf.parallel` semantics; no `pipeline`; no resume (those are
  231/232).

**Consequences**:

- The Worker can decide mid-turn to fan out and write the exact topology + data
  shapes it wants, eliminating the generator round-trip and the context-blind
  translation gap for the common case.
- Scripts needing typed cross-agent data stop hand-parsing strings.
- KodaX keeps every safety property; the new tool is a thin authoring front-end
  over proven infra.
- **Eval (FEATURE_104 / ADR-033)**: the new tool's `description` field and any
  model-facing "when to author a workflow inline" guidance are LLM-facing prompt
  content → a prompt-eval is required (per `benchmark/EVAL_GUIDELINES.md`). The
  `outputSchema` enforcement is deterministic → Layer-1 unit tests. The tool
  description must follow ADR-033's 5 principles (qualitative triggers,
  single-concept sentences, why-bearing ✗-patterns, no enumerated taxonomy, no
  version metadata in the prompt body).

---

## ADR-045: LLM-Layer Robustness Batch — truncation-execution guard, alternation-preserving history repair, and the decisions deliberately NOT taken

**Status**: Accepted — shipped in v0.7.58 (2026-06-29).

**Context**: A source-level comparison of KodaX's provider-integration layer
against opencode and pi (two other multi-provider CLI agents) surfaced a set of
robustness gaps and one genuine correctness bug. opencode prevents malformed
history structurally (typed parts model + a Lifecycle stream state machine) and
leans on the Vercel AI SDK; pi centralises wire repair in a single pre-send
`transformMessages`. KodaX hand-rolls each provider to support a broader, more
adversarial provider set (Kimi / Qwen / Zhipu / Ark / MiniMax / MiMo / GLM /
DeepSeek-V4) whose wire behaviour is frequently non-conformant. KodaX's defensive
*quantity* is justified by that target set (pi independently converged on a
similarly aggressive posture); the issues were in *correctness* and
*organisation*, not in *whether* to defend.

This ADR records both what was changed and — equally important for
maintainability — what was deliberately NOT changed and why, so the trade-offs
are discoverable from the repo rather than re-derived later.

**Decision — changes made**:

1. **Truncation-execution guard (correctness, highest priority).** A provider
   that truncates a tool_use turn (`stop_reason: max_tokens` /
   `finish_reason: length`) leaves the tool-input JSON salvaged from a mid-value
   cut (e.g. half a `write` payload). Previously `checkIncompleteToolCalls` only
   flagged `undefined`/`null`/empty params, so a truncated-but-present string
   PASSED and the tool executed with corrupt input — silently, worse than failing
   cleanly. Fix: `parseToolInputWithSalvageTracked`
   ([tool-input-parser.ts](../packages/llm/src/providers/tool-input-parser.ts))
   reports whether strict `JSON.parse` threw. The provider tags two markers on
   `KodaXToolUseBlock` ([types.ts](../packages/llm/src/types.ts)): `_salvaged`
   (raw — strict parse failed, set regardless of stop) and `_truncated`
   (`_salvaged && !isCleanStop(stopReason)`). `checkIncompleteToolCalls`
   ([messages.ts](../packages/coding/src/messages.ts)) treats a block as
   untrusted — routing it into CAP-072 instead of executing — when
   `_truncated || (_salvaged && isToolMutation(name))`. Rationale (post-review,
   addressing the stop-reason-vs-integrity gap): a protocol clean stop
   (`tool_use`/`tool_calls`) does NOT guarantee argument integrity — a model can
   emit malformed-but-"complete" JSON (e.g. unescaped quotes) that partial-json
   silently truncates mid-value. So for a MUTATING tool (write/edit/bash —
   `isToolMutation`) ANY salvage is untrusted, even on a clean stop (a corrupt
   write is worse than a retry); a salvaged read-only input on a clean stop is
   allowed through (low risk, avoids a needless retry loop). `isCleanStop`
   ([stop-reason.ts](../packages/llm/src/stop-reason.ts)) is **fail-safe**: a
   truncating OR ambiguous/`unknown` stop marks `_truncated` (unsafe for any
   tool).

2. **maxed_out synthesizes a result for every VISIBLE tool_use in the turn**
   ([incomplete-tool-retry.ts](../packages/coding/src/agent-runtime/incomplete-tool-retry.ts)).
   At the retry cap, a complete tool call sharing a turn with an untrusted
   sibling was left as an orphan `tool_use` that the next serialize silently
   dropped (losing a valid call). The cap path now synthesizes a tool_result for
   every **visible** block — error for the untrusted ones, a
   "skipped — re-issue if still needed" result for complete siblings — so the
   loss is visible and recoverable and the wire stays valid. Only VISIBLE tools
   (post-review): invisible/managed tools (`emit_managed_protocol`, `todo_*`) are
   never in the assistant wire history (run-substrate uses `visibleToolBlocks`),
   so synthesizing a result for them would create an orphan tool_result — the
   normal path (`applyPostToolProcessing`) already gates on `isVisibleToolName`.

3. **Alternation-preserving history repair (real bug fix).**
   `validateAndFixToolHistory` ([history-cleanup.ts](../packages/agent/src/runtime-middleware/history-cleanup.ts))
   previously **dropped** a turn that orphan-stripping fully emptied. A
   mid-conversation drop produces `user,user`, which Anthropic rejects with a
   400. It now holds the slot with an empty-text marker (both roles) — matching
   the wire-level `repairToolCallHistory`, which already replaced an emptied turn
   with a wire-only `'...'` for exactly this reason. This aligns the two layers
   on the alternation invariant.

4. **Partial-on-known-stop** ([anthropic.ts](../packages/llm/src/providers/anthropic.ts)).
   Anthropic sends `stop_reason` in `message_delta`, before the `message_stop`
   envelope. If the stream cuts in that window, the content is already complete,
   so the provider now returns the partial instead of throwing
   `StreamIncompleteError` and re-billing the whole turn. It still throws (and
   retries) when `stop_reason` is also absent — a true mid-stream cut. OpenAI
   already gated on a missing `finish_reason`, so it was unchanged.

5. **Conservative tool-name repair, single-point**
   ([tool-name-repair.ts](../packages/coding/src/agent-runtime/tool-name-repair.ts)).
   A name differing from an active tool only by case/separators (`Write` →
   `write`) is rewritten via `repairToolBlockNames`. **Unique normalized match
   only — never edit-distance** (no `red` → `read`). The repair runs ONCE in
   [run-substrate.ts](../packages/coding/src/agent-runtime/run-substrate.ts) on
   the stream result, before any consumer (history, dispatch bash
   sequential-vs-parallel routing, tool events, the incomplete-tool param scan),
   so the canonical name is used uniformly and `tool:start`/`tool:result` never
   disagree.

6. **No silent malformed-block drop** ([openai.ts](../packages/llm/src/providers/openai.ts)).
   A tool_call missing id/name is dropped (cannot be paired with a tool_result)
   but now logged, at parity with the Anthropic path.

**Decision — deliberately NOT taken (recorded so they are not re-investigated)**:

- **Single pre-send normalizer (pi-style) — REVERTED.** Lowering
  `validateAndFixToolHistory` into the LLM layer and calling it at the top of
  every `convertMessages` was attempted and reverted: the wire-level
  `repairToolCallHistory` ALREADY runs unconditionally in both adapters and
  preserves alternation, so bypass paths were never unprotected. Running validate
  (whose pre-fix semantics *drop* an emptied turn) at the `convertMessages` entry
  *regressed* alternation — locked by
  [anthropic-message-serialization.test.ts](../packages/llm/src/providers/anthropic-message-serialization.test.ts).
  The real latent bug it would have addressed (validate's drop) is fixed directly
  by change #3 above. A future unification would need a single
  alternation-preserving strategy across all three orphan sites and is ADR-scoped
  on its own; it is not required for correctness now.

- **De-duplicating the two `repairToolCallHistory` implementations — WON'T DO.**
  The Anthropic version operates on a content-block array with a role-alternation
  constraint; the OpenAI version operates on separate `role:'tool'` messages with
  no such constraint. They are format-specific by necessity; merging would add an
  abstraction layer for no correctness gain. The resulting three-site orphan logic
  (one canonical `validateAndFixToolHistory` + two wire-format nets) is
  intentional defense-in-depth, consistent with KodaX's broader provider target.

- **Switching compaction-summary injection from `role:'system'` to `role:'user'`
  (retiring `normalizeSystemForWire`) — WON'T DO (for now).**
  `normalizeSystemForWire` ([openai.ts](../packages/llm/src/providers/openai.ts))
  is working, tested code; the mid-transcript `system` injection is not a defect,
  only a stylistic difference from pi. Changing the summary's wire role is
  LLM-facing and would require a prompt-eval (per `benchmark/EVAL_GUIDELINES.md`)
  for a cleanliness-only gain. If pursued later it is an eval-gated FEATURE, not a
  refactor.

- **Non-streaming mid-value truncation — DOCUMENTED LIMITATION.** Anthropic's
  non-streaming `complete()` returns a parsed `input` object with no raw buffer,
  so there is no salvage signal; a truncation that lands mid-value in the last
  field while leaving all required keys present is not detectable, and flagging
  every tool_use on a `max_tokens` non-streaming stop would over-trigger on
  complete small calls. The omission is documented in-code at the construction
  site. Residual risk is bounded: non-streaming is a fallback path (e.g. GLM 308),
  and the common empty-field truncation is still caught by
  `checkIncompleteToolCalls`.

- **`cleanupIncompleteToolCalls` still drops a fully-emptied LAST message —
  NOT A BUG / INTENTIONAL.** Unlike change #3, this guard touches only the tail
  message; dropping it cannot create a mid-sequence `user,user` (nothing follows)
  and is *more* correct than holding a marker — a trailing `'...'` assistant turn
  would become a nonsensical Anthropic assistant-prefill. The divergence from
  `validateAndFixToolHistory` is position-based and deliberate.

**Consequences**:

- The truncation guard converts a silent data-corruption path (executing a
  half-written tool payload) into a visible, recoverable retry — the
  highest-value item in the batch.
- The alternation fix removes a latent Anthropic 400 that could fire whenever
  compaction/microcompaction emptied a mid-conversation turn.
- Net new public surface in `@kodax-ai/llm`: `isCleanStop`,
  `KodaXToolUseBlock._truncated`, `parseToolInputWithSalvageTracked` — all
  additive.
- Verification is deterministic (Layer-1): no LLM-facing prompt content changed,
  so no prompt-eval is required for this batch. The only eval-gated item (the
  compaction-summary role switch) was explicitly deferred above.
- The three-site orphan-repair architecture (validate + two wire nets) is
  retained as deliberate defense-in-depth; a future single-strategy unification,
  if undertaken, supersedes the REVERTED decision above and must preserve the
  alternation invariant established here.

---

## ADR-046: Workflow Run Management — Neutral Lifecycle Manager in `@kodax-ai/agent` via Dependency Inversion

**Status**: Accepted — shipped in v0.7.58 (FEATURE_246 A0/A1: `createWorkflowRunManager` lifted to `@kodax-ai/agent`).

> Extends [ADR-044](#adr-044-workflow-authoring-parity-with-the-claude-code-harness).
> (ADR-045 was concurrently taken by the LLM-layer robustness batch; this is 046.)

**Context**: "Start / manage a workflow run" (mint a run id, register the run,
pause / resume / stop, track process events, settle terminal status) is a
capability a *generic* agent should have — KodaX SDK customers explicitly need
to host and manage workflow runs without the coding agent. Today the lifecycle
core lives in `@kodax-ai/coding`
([run-manager.ts](../packages/coding/src/workflows/run-manager.ts)) and the
start-glue (mint run id + run dir, wire the manager) was hand-rolled in the REPL
([workflow-command-builder.ts](../packages/repl/src/commands/workflow-command-builder.ts)
`startGeneratedWorkflowFromRequest`). Two problems: (1) a coding-layer
model-callable `run_workflow` tool (FEATURE_246 Part A) cannot reach a
REPL-owned start path without a layer violation; (2) the lifecycle core is
domain-neutral but trapped under coding, so non-coding SDK hosts can't use it.

The natural worry is that lifting it to `@kodax-ai/agent` creates a cycle,
because a run *executes* coding-specific things (the child-executor backend,
run-graph fs persistence, git worktrees, `KodaXOptions`→backend). Investigation
shows that coupling is **already inverted or trivially invertible**: the backend
is the existing `WorkflowAgentBackend` *interface* (agent), persistence is just
an `onEvent` subscriber, worktrees are caller finally-hooks, and the manager's
own work (registry / pause-resume / process tracker / settle) touches none of
them.

**Decision**: Lift the **neutral lifecycle core** into
`@kodax-ai/agent/workflow` as `createWorkflowRunManager`, keep every
coding-specific concern in `@kodax-ai/coding` injected through ports. Arrows
stay **coding → agent** only; agent never imports coding → no cycle.

1. **Agent (neutral) — `createWorkflowRunManager` + `getDefaultWorkflowRunManager`.**
   Owns the run registry, process tracker, abort controller, pause/resume/stop,
   `subscribeWorkflowProcess`, `settle`. `start` is **generic over the run
   outcome** and takes execution as an injected thunk — it never knows *how* a
   run executes:
   ```ts
   start<TOutcome>(input: {
     runId: string; workflow: string;
     phases?; maxAgents?; plannedAgents?; tokenBudget?;
     processMetadata?: WorkflowProcessMetadata;   // moved to agent (with the tracker)
     signal?: AbortSignal;
     runFn: (hooks: { onEvent; signal; beforeSpawn }) => Promise<TOutcome>;
     classify: (outcome: TOutcome) => { status: 'completed'|'failed'|'denied'; error?; resultText? };
     onError: (error: unknown) => TOutcome;
   }): ManagedWorkflowRun<TOutcome>
   ```
   Depends only on agent-internal `runWorkflow`, `WorkflowEvent`,
   `WorkflowAgentBackend` (interface), and the process tracker.

2. **Coding (specific) — stays, injected via ports.** `createCodingWorkflowBackend`,
   run-graph persistence (an `onEvent` subscriber + terminal `run.json`),
   worktree sweep (caller finally-hooks), generator, discovery, invocation-policy,
   runs-root, and the `KodaXOptions`→backend factory remain in coding. The coding
   `WorkflowRunManager` becomes a **thin adapter** preserving its current API
   (`start` / `startFromOptions` / list / pause / …) by building a `runFn` from
   `runWorkflowModule` / `runWorkflowFromOptions` and delegating lifecycle to the
   agent manager. **No coding caller signature changes.**

3. **REPL (UI).** `/workflow` + the AMAW intercept call a coding host entrypoint
   (`startManagedWorkflow`, FEATURE_246 Part A1) instead of hand-rolling
   run-id / run-dir / manager wiring; the REPL keeps only approval rendering +
   progress.

**Why no cycle (checked):** the agent manager imports only `./runtime`,
`./events`, `./process`, `./types` (all agent-internal). The coding adapter
imports `@kodax-ai/agent` + the coding backend/run-graph. Every edge points
coding → agent; `madge` stays clean.

**Scope boundaries (deliberately NOT moved):** `clampWorkflowLimits`,
`SYSTEM_WORKFLOW_LIMITS`, `buildApprovalSummary`, and `WorkflowHostPolicy.autoStart`
stay in coding — the neutral manager does not clamp limits or build approval
summaries (its caller's `runFn` does). Only the run-process metadata *type*
(`WorkflowProcessMetadata`) moves to agent, where the process tracker that
consumes it already lives.

**Consequences**:
- A non-coding SDK host gets full run management from `@kodax-ai/agent` by
  supplying its own `WorkflowAgentBackend` + an `onEvent` persistence subscriber.
- The coding `run_workflow` tool (FEATURE_246 Part A) reaches the SAME lifecycle
  via the coding host + `ctx.workflowHost`, no layer violation.
- One-shot replacement, not a dual path (`no_parallel_refactor_paths`): coding's
  `run-manager.ts` becomes an adapter in one move; existing `run-manager.test.ts`
  / `workflow-command` tests stay green (parity), plus new agent-side manager
  tests with a fake `runFn` (zero coding).
- **No eval**: pure structural refactor, no LLM-facing prompt content changed.

---

## ADR-047: Workflow Invocation — Worker-Authored "Scout-then-Author" Primary; Blind `sideQuery` Generation Demoted to Fallback; AMAW Defers to the Worker

**Status**: Accepted — shipped in v0.7.58 (2026-06-29). Implementation: A3.1
`f53a7325`; A5 `690f4f50` (wire) / `61489da9` (policy) / `b4054a43` (REPL
dead-branch removal) / `48dc508e` (cleanup). See
[FEATURE_246 A3.1/A5 status](features/v0.7.58.md).

> Extends [ADR-044](#adr-044-workflow-authoring-parity-with-the-claude-code-harness)
> + [ADR-046](#adr-046-workflow-run-management--neutral-lifecycle-manager-in-kodax-aiagent-via-dependency-inversion).

**Context**: KodaX's `/workflow create "<NL>"` generates a script via
`generateWorkflowFromOptions` → a single `sideQuery` call with **`tools: []`**:
the model that writes the script has **no tools — it cannot grep/read/investigate**,
it only sees the one-line request. So it can only emit *generic* scripts
("investigate X" / "review Y") and pushes all the real scouting onto the child
agents, which then re-discover (often the wrong files). The AMAW path is worse:
the pre-LLM natural-language intercept (`decideWorkflowInvocation` → `auto-start`
→ `startGeneratedWorkflowFromRequest`) blind-generates **before the Worker ever
sees the message**, so the Worker never gets to investigate.

This is the **structural root** of why KodaX workflows feel disjointed while the
Claude Code harness feels smooth: in the harness the script is the *product* of
investigation (the orchestrating agent scouts first — discovering real files,
sub-problems, data shapes — then bakes those findings into the child prompts),
not its trigger. **Eval evidence** (FEATURE_246 A3 5-alias panel): coding-plan
models *do* scout-first (read/grep) but most don't bridge to `run_workflow`; only
kimi/mmx bridge. The missing piece is the *scout-then-author bridge*, not more
generator tuning.

**Decision**:

1. **Worker-authored `run_workflow` (FEATURE_246 Part A) is the PRIMARY
   interactive path.** The Worker has the full toolset + conversation context, so
   it can scout first and then author a workflow whose child prompts carry
   concrete findings (file:line, real dimensions, a real `outputSchema`).

2. **The `run_workflow` description teaches scout-then-author (A3.1).** It must
   say: investigate with your own tools first; bake the findings into the child
   prompts; do **not** emit a generic blind script that re-delegates all scouting
   (the failure mode that makes workflows feel disjointed). LLM-facing →
   FEATURE_104 eval re-run on the 5-alias panel (expected: the scout-first models
   now bridge; negatives still don't over-trigger).

3. **AMAW no longer pre-empts the Worker.** The AMAW pre-LLM natural-language
   intercept is removed — natural-language flows to the Worker, which has
   `run_workflow` + the scout-first guidance and decides itself. This trades the
   "blind-generate saves a Worker turn" micro-optimization for the smooth
   experience (user-approved AMAW semantics change).

4. **The blind `sideQuery` generator is DEMOTED to a fallback, not deleted.** It
   survives only for (a) the explicit `/workflow create` command and (b)
   non-interactive / CI / low-capability hosts that have no investigating Worker.
   It is **not** upgraded with tools — that would rebuild a second full agent when
   the Worker already is one (CLAUDE.md minimalism).

5. **The REPL wires `options.workflowRunsBaseDir`** so the Worker's
   `ctx.workflowHost` is live; without it `run_workflow` no-ops.

**Cleanup (reliability + maintainability):** once the AMAW intercept is removed,
the natural-language intercept glue becomes dead/redundant — the
`decideWorkflowInvocation` `auto-start` branch for AMAW NL and the two REPL
`runWorkflowInvocation` NL paths (repl.ts + InkREPL.tsx). Simplify
`decideWorkflowInvocation` to the command-suggest + negation-detect surface it
still needs, remove the dead NL-auto-start glue, and audit `generateWorkflow*` so
the surviving fallback is cohesive and clearly documented as such. Re-verify
against HEAD before deleting; preserve genuine fallback coverage.

**Consequences**:
- The smooth scout-then-author flow becomes the default; disjointed blind scripts
  only happen on explicit `/workflow create` or headless hosts.
- AMAW becomes "the Worker is equipped + nudged to use `run_workflow`", not "the
  harness blind-generates ahead of the Worker".
- Net REPL surface shrinks (one start path + the fallback command), improving
  maintainability.

**Scope boundaries**: `/workflow <name>` (start a known workflow), saved capsules,
run-graph, and the run manager are unchanged. The sideQuery generator's internals
(validation/repair/smoke) stay as the fallback's safety.

**`/workflow` command intelligence (FEATURE_246 follow-up).** Applying the same
"the Worker authors, the host doesn't blind-generate" principle to the commands:
- `/workflow create <request>` in **ama/amaw** no longer blind-generates — it
  returns a prompt-source invocation that hands the request to the Worker
  (scout-then-author via `run_workflow`) through the existing command→agent-turn
  seam. Blind `sideQuery` generation stays only as the **headless / CI** fallback
  (no Worker to author). Same for the new shorthand below. (Superseded for SA by
  the activation-semantics amendment below: SA rejects execution-class workflow
  commands outright rather than blind-generating.)
- `/workflow <request>` (first word is neither a subcommand nor a known workflow
  name) is shorthand for `create`; bare `/workflow` still lists; `/workflow
  <known-name> [args]` still starts that workflow. One shared `createWorkflowFromText`.
- `/workflow revise` is intentionally **left as the capsule-management op** (load
  → generate revised → save): it is a save-as-capsule operation, and it already
  has the original script as context, so it is far less "blind" than `create` was.
  Pure management/lifecycle subcommands (list/runs/show/pause/resume/stop/delete/
  prune/save/rename/rerun) stay mechanical by design — deterministic ops on known
  artifacts, where LLM mediation would be over-engineering.

**AMA vs AMAW vs SA — workflow activation semantics (FEATURE_246 follow-up, v0.7.58).**
A5 removed the AMAW pre-LLM auto-intercept, which had been the *only* behavioral
difference between AMA and AMAW — leaving them functionally identical (both gave
the Worker a standing `run_workflow`). That collapsed the user's intended
three-mode model. Re-established here, with one principle: **there is a single
workflow path — a Worker turn with `run_workflow` (scout-then-author) — and the
modes differ only in who may pull the trigger.**
- **SA (Solo)** runs a single agent: no workflows, no sub-agents. The sub-agent +
  workflow tool cluster (`dispatch_child_task`, `run_workflow`, `task_output`,
  `task_stop`, `send_message`, `emit_managed_protocol`) is stripped from its
  surface (`SA_SOLO_EXCLUDE_TOOLS` in `task-engine.ts`), and the execution-class
  `/workflow` subcommands (`create` / run-by-name / `rerun`) are refused with a
  hint to switch modes. Read-only / management subcommands still work.
- **AMA** is command-gated: the Worker has **no standing `run_workflow`**, so it
  never self-activates a workflow from natural language. The `/workflow` command
  still gives full capability — its authoring turn is **elevated to amaw for that
  turn only** (`CommandInvocationRequest.agentModeOverride`), so the Worker gets
  `run_workflow` and runs the same scout-then-author flow as AMAW. The session
  mode is unchanged.
- **AMAW** is AMA plus self-activation: the Worker has a standing `run_workflow`
  and may decide from natural language to author and run a workflow. `/workflow`
  behaves identically to AMA.
- **Mechanism.** `buildWorkflowToolHost` gates the host to `agentMode === 'amaw'`
  only; the AMA command turn reaches it already elevated. Tool **visibility follows
  capability** — `run_workflow` is shown to the managed Worker only when
  `ctx.workflowHost` is wired (`agent-chain.ts`), so plain AMA is never offered a
  tool that would just error. The `dispatch_child_task → run_workflow` nudge is
  likewise **host-conditional**: it is appended to the Worker's dispatch
  description only when a host is wired (`DISPATCH_RUN_WORKFLOW_NUDGE`), so plain
  AMA's dispatch description never points at a tool it lacks, and AMAW's stays
  byte-identical to before. Pinned by CAP-TOOL-CTX-009/010 and the FEATURE_168
  worker-surface tests (both run_workflow and its nudge are host-conditional).
- **Verification.** The *gating* is a tool-availability fact (present/absent),
  verified by contract/unit tests, not an LLM eval. The *host-conditional nudge*
  is LLM-facing, so it carries a focused Layer-2 eval
  (`tests/feature-246-ama-command-gating.eval.ts`): on a synthesizable fan-out
  task the AMA Worker (no `run_workflow`, no nudge — byte-identical to the proven
  pre-FEATURE_246 AMA surface) degrades to `dispatch_child_task` and never
  references the absent tool. Result (canonical 5-alias panel, RUNS=3): **phantom
  (mentions-absent-run_workflow) = 0% on every alias**; dispatch mean 53% (the one
  0% alias scouts-first with bash, an anti-pattern-11 first-action floor, not a
  failure). AMAW's surface is byte-identical to the post-A3 state, so the prior A3
  bridge-rate eval still applies to it unchanged.

**Hardening + non-goals (FEATURE_246 Part D/E round)**:
- **Recursion guard is an invariant, not a runtime check.** A workflow child runs
  with `agentMode: 'sa'`, and `buildWorkflowToolHost` only wires `ctx.workflowHost`
  for `amaw` (see the activation-semantics amendment below — plain AMA and SA get
  none) — so a child can never call `run_workflow` (it is a no-op / unavailable).
  This is guaranteed *by construction*; do NOT let a child inherit `amaw` or the
  guard breaks. Pinned by CAP-TOOL-CTX-010 (ama / sa / unset → no `workflowHost`).
  One-level nesting for `wf.workflow(...)` is likewise enforced in the runtime (the
  sub-api's `workflow` throws).
- **Untrusted-input quarantine is a known non-goal.** A KodaX Host serves one
  person; the workflow sandbox protects against an errant *script*, not a malicious
  *operator*. We deliberately do not add a capability-quarantine tier for
  untrusted inputs. Hosted and multi-user deployments now exist, and ADR-079
  serves them with one Host per person inside a container or uid the platform
  provides, so the operator and the person the Host works for remain one trust
  domain. (Revised 2026-11-21; the earlier text gave "no multi-tenant consumer"
  as the reason.)
- **Ceremony on the inline path stays minimal but the hard sandbox stays.** The
  Worker's `run_workflow` runs the model-authored script through the same
  restricted `node:vm` sandbox + manifest validation as everything else (the
  load-bearing safety boundary). We do NOT add a per-run approval prompt on top of
  the already-sandboxed inline path — that ceremony would be friction without
  safety value. The hard sandbox is the parity *advantage* over the harness, kept.
- **Why scout-then-author beats "be lazy".** The `run_workflow` description teaches
  investigate-first because a blind re-delegating script is the failure mode; this
  plus KodaX's postcondition verification + repair (which the harness lacks) is the
  anti-laziness story — KodaX verifies child *side-effects*, not just shape.

**Review hardening (external review of the activation-semantics work, v0.7.58):**
- **Inline `run_workflow` now surfaces live progress (P1).** Previously only the
  slash `/workflow` path subscribed to the run's process events, so a
  Worker-launched workflow showed as one opaque long tool call. `buildWorkflowToolHost`
  now mints the run id, subscribes to `manager.subscribeWorkflowProcess` filtered to
  that run, and forwards events to `options.events.onWorkflowProcessEvent`. The Ink UI
  renders them through the same work-strip as the slash path (shared
  `applyWorkflowRunUiEvent`); the plain console prints concise start/finish lines.
  No-op when no sink is wired (SDK/headless).
- **The inline path now shares the generator's static source checks (P2).** The
  primary path must not be less-protected than the blind fallback: the inline branch
  runs `validateGeneratedWorkflowSource` (literal task targets, legacy `.output`,
  forbidden host/IO tokens, non-displayable return) so a malformed Worker-authored
  script fails fast with an actionable tool error instead of a late runtime crash.
  The heavier multi-scenario *smoke* run stays generator-only — it would add latency
  to every `run_workflow` call, and the inline author is a Worker with a
  runtime-error retry loop, unlike the one-shot generator.
- **Why not run the generator smoke on the inline path.** The smoke stub
  (`createSmokeWorkflowApi`) never sets `result.structured` and its `synthesize`
  returns only `{ text }` — but the inline textbook teaches `outputSchema →
  result.structured`. So running full smoke on inline would FALSE-REJECT valid
  structured-output Worker scripts. The right pattern is therefore *targeted runtime
  validation*, not a smoke dry-run: enforce the same contracts the smoke checks
  directly in the real runtime, where they are loud on every path (generator +
  inline) and the Worker's retry loop can act on them.
- **Inline runtime now matches the smoke's task-id contract (adversarial self-review).**
  The smoke was loud on unknown task ids where the real runtime was silent — a
  silent quality-degradation gap on the inline path. Closed: (a) `evidenceRefs`
  validation at spawn (`assertValidWorkflowEvidenceRefs`) now also takes the run's
  known task ids and rejects a `task_id:<never-spawned>` ref (an agent name or typo)
  loudly, matching the smoke's `assertKnownTaskId`; (b) `wf.snapshot/output`,
  `wf.send`, and `wf.stop` now throw `unknown workflow task` on a never-spawned id
  (previously they returned a fabricated `running` snapshot / silently no-op'd),
  matching `wf.wait`. A known in-flight task still polls `running`. This makes the
  inline path's dynamic-coordination contract as strict as the generator's without
  the smoke's false-reject risk.

## ADR-048: Same-Session Workflow Resume — Structural Effect Scopes + Injected Result Cache (FEATURE_246 Part D)

**Status**: Accepted — implemented in v0.7.58 (FEATURE_246 Part D): sandbox
determinism guards + content-addressed result cache (runtime + fs) + the
`run_workflow resumeFromRunId` entry. (The `/workflow resume` slash command is a
follow-up; the model-callable entry shipped.) The implementation chose
content-addressing over structural scopes — see Decision below.

> Extends [ADR-044](#adr-044-workflow-authoring-parity-with-the-claude-code-harness)
> + [ADR-046](#adr-046-workflow-run-management--neutral-lifecycle-manager-in-kodax-aiagent-via-dependency-inversion).
> The parity subset of the (dropped) FEATURE_231; cross-process crash recovery is
> explicitly out of scope (→ 231b).

**Context**: The harness's *same-session resume* — relaunch after a pause/kill or a
**script edit**, and "the longest unchanged prefix of `agent()` calls returns
cached results instantly; the first edited/new call and everything after runs
live." It is an **iteration accelerator** for expensive, tweaked-and-re-run
workflows, not crash recovery. KodaX had only from-scratch `rerun` (no result
cache). Real-harness usage showed resume at 0/3, so it trails B/C/E — but it is
part of *completeness + reliability* parity with the harness the Worker now
authors against (user decision).

**Two findings that shape the design**:
1. **The run-graph cannot be the cache.** `events.jsonl` stores only a *bounded
   summary* of each agent result (for UI/audit), not the full `finalText` /
   `structured`. Resume must return results **verbatim**, so it needs a dedicated
   full-result cache (`results/<scope>.json` in the run dir), not a re-read of the
   run graph.
2. **A positional/call-order scope is NOT deterministic under a concurrency cap.**
   KodaX's `parallel`/`pipeline` are *sandbox helpers* (the vm has no
   AsyncLocalStorage to carry an async-context scope), and a launch-order counter
   shifts with real completion timing when `maxConcurrency < items`. So the cache
   identity must not depend on call order at all → **content-addressing**.

**Decision** — content-addressed result cache (no scopes, no latch, no Part C
re-architecture):

1. **Cache key = `inputHash # occurrence`.** `inputHash` is a SHA-256 of the
   canonicalized (sorted-key) spawn input (name/prompt/readOnly/subagentType/
   modelHint/isolation/effort/evidenceRefs/verification/outputSchema/phase).
   A per-`inputHash` occurrence counter (incremented at each `runAgent` call)
   disambiguates two calls with identical input. **The input hash already encodes
   the dependency graph**: a dependent effect bakes the upstream result into its
   prompt, so if an upstream result changes the dependent's hash changes too and
   it re-runs — automatically, without a prefix latch. Distinct inputs are
   order-independent; identical inputs map to interchangeable results, so the
   occurrence order under concurrency does not affect correctness.
2. **Cached value = the full `WorkflowTaskResult`** (incl. Part-B `structured`),
   stored verbatim so a hit returns exactly what the first run produced. Only
   *successful* results are cached — a failed/stopped child (E-d → `null`) is
   never cached, so it re-runs live.
3. **Injected cache port (dependency inversion).** The agent runtime is fs-free,
   so it takes an optional `resultCache` port (`get(key)` / `set(key, result)`)
   and does the hashing + occurrence + lookup in `api.runAgent`. The coding layer
   provides the fs-backed impl rooted at the run dir (`results/<key>.json`); the
   agent layer never touches disk (ADR-021). Because every inline-script
   `runAgent` flows through the runtime api (sandbox RPC → `api.runAgent`), this
   one seam covers inline scripts *and* built-in modules with no sandbox change.
4. **No prefix-divergence latch needed.** Content-addressing re-runs exactly the
   effects whose input changed (a strict improvement over the harness's
   conservative "everything after the first change"), because dependencies flow
   through the input hash.
5. **Determinism enforced in the sandbox bootstrap.** `Date.now`, `Math.random`,
   and argless `new Date()` throw inside workflow scripts — a script that read
   them would make replay diverge. (Pass timestamps via `args`; vary by index.)
   Shipped in 5.3.
6. **Resume entry points.** `run_workflow` accepts `resumeFromRunId`; `/workflow
   resume <runId>` re-runs a prior run's persisted `script.js` with its
   `results/` seeded as the cache. A fresh run id/dir is minted; the prior dir is
   read-only input.

**Consequences**:
- Editing a stage and re-running re-pays only that effect and whatever genuinely
  depended on it; an unchanged re-run is a 100% cache hit. Inline authoring (Part
  A) makes this stable by construction — the same script is re-submitted.
- A cache hit skips the spawn (no `agent_spawned`/`agent_completed` events), so
  the resume run's progress shows only the live effects — cached ones are
  "instant", matching the harness.
- Known limitations (documented, not guarded — adversarial review FEATURE_246
  Part D):
  - Two effects with *identical inputs but position-dependent meaning* may have
    their cached results assigned in a different occurrence order on resume. Rare
    (agents normally have distinct prompts) and only affects position-sensitive
    identical-input fan-outs.
  - `wf.budget.spent()`/`remaining()` reflect only *live-run* token usage — a
    cache hit skips the spawn and the accrual, so budget under-reports on resume.
    Don't gate live-agent launches on `remaining()` in scripts meant for resume.
  - `wf.synthesize` is intentionally NOT cached (it runs through `runAgentImpl`
    directly): it is the terminal fold over the (possibly cached) findings, cheap
    relative to the fan-out, and freshly folding the replayed results each resume
    is the desired behavior.
- New behavior: the determinism guards can break a script that (mis)used
  `Date.now`/`Math.random`; the error names the banned API and how to fix it.
- DROPPED (→ 231b): write-ahead journal as execution authority, cross-process /
  Ctrl+C / process-restart recovery, lost-write safety policy, attempt counters.
  Same-session resume just re-runs the non-cached effects live.

## ADR-049: Async `run_workflow` — Idle-Yield (FEATURE_155 reuse) + Per-Agent Digests to History

**Status**: Accepted — targeted at v0.7.58 (FEATURE_246 parity completion). Extends
[ADR-046](#adr-046-workflow-run-management--neutral-lifecycle-manager-in-kodax-aiagent-via-dependency-inversion)
+ [ADR-047](#adr-047-workflow-invocation--worker-authored-scout-then-author-primary-blind-sidequery-generation-demoted-to-fallback-amaw-defers-to-the-worker).

**Context**: FEATURE_246 Part A made `run_workflow` a **blocking** tool — the Worker
calls it and `await`s the entire workflow (`host.runInline` → `await managed.done`,
tool-execution-context.ts). The P1 review round added a live progress *strip* but
left two gaps vs the slash `/workflow` path, `dispatch_child_task`, and the Claude
Code harness — both surfaced by real usage (v0.7.58 dogfood, a multi-agent self-review
that ran 18+ minutes):
1. **No idle-yield.** Because the tool blocks, the Worker turn is mid-tool for the
   whole run; the REPL is locked — slash commands are refused (`slash-mid-task-guard`),
   follow-ups only process after the workflow finishes. `dispatch_child_task` is
   async (FEATURE_155 idle-yield): the Worker ends its turn, the runner resumes it on
   completion, so the user can keep chatting.
2. **Per-agent completions don't reach history.** The slash path's `workflowEventSink`
   formats `agent_completed` / `agent_summary_updated` events via
   `formatWorkflowAgentDigest` → `onWorkflowRunMessage` → transcript. The inline path
   only wired the aggregate `onWorkflowProcessEvent` strip, so completed workflow
   agents vanish from the live surface with no summary preserved in scrollback (unlike
   `dispatch_child_task` children, whose digests land in history).

**Decision**:

1. **`run_workflow` becomes async / idle-yield, reusing FEATURE_155.** Instead of
   awaiting `managed.done`, the tool: (a) starts the workflow (a non-blocking host
   start that returns the `managed` handle), (b) registers `managed.done` — resolving
   with the synthesis text (or a failure summary) — in the **Worker's**
   `ctx.childTaskRegistry` via `registerChildTask` (the same registry/loop dispatch
   uses), (c) returns immediately: *"Workflow `<name>` started (run-X); its synthesized
   result will arrive as a completion block for task X — idle-yield or do other work."*
   The Worker ends its turn text-only; the runner's **existing** idle-yield outer loop
   (runner-driven.ts, FEATURE_155) awaits the registry and resumes the Worker with the
   synthesis when `managed.done` resolves.
   - **Resume banner**: reuse the existing `<task-completed task_id="X">…synthesis…
     </task-completed>` (drain.ts) — the tool's return told the Worker that task X *is*
     the workflow, so it reads the block as the workflow result. A distinct
     `<workflow-completed>` tag is a clarity nice-to-have that needs a banner-kind tweak
     in `drain.ts` / `idle-yield.ts`; **deferred** unless it proves cheap (YAGNI — the
     task_id already disambiguates).

2. **Per-agent digests to history.** Add a `KodaXEvents.onWorkflowAgentDigest` hook.
   The inline path forwards the workflow's per-agent `agent_completed` /
   `agent_summary_updated` events through it (reusing `formatWorkflowAgentDigest`); the
   REPL writes each completed agent's summary to the transcript — matching the slash
   path and `dispatch_child_task`. Independent of (1): it should hold whether the
   workflow blocks or yields.

3. **Worker prompt + `run_workflow` description** teach the async contract (mirror the
   `dispatch_child_task` idle-yield wording): after `run_workflow` returns, the result
   is not inline — idle-yield; it arrives as a completion block later.

**Consequences**: the REPL stays responsive during a workflow (chat-while-waiting);
the Worker can interleave other work; completed agents' findings persist in scrollback;
`run_workflow` matches `dispatch_child_task`'s async model and the Claude Code
background-workflow experience. The blocking "waiting for tool output" lock is removed.

**Non-goals / risks**: cross-process resume stays out of scope (same-session per
ADR-048). The synthesis is delivered once (the registry entry settles once). The main
risk is the execution-model change — mitigated by reusing the proven FEATURE_155
registry + idle-yield loop (no parallel machinery) and pinning register/resume +
digest-to-history with contract/unit tests; structural change, no eval. Verified by
dogfood: the same self-review should run without locking the REPL and leave each
agent's digest in history.

## ADR-050: Tool-Output 语义压缩层 —— 命令感知的 in-tool 压缩（rtk-style Token Killer 移植, FEATURE_251, v0.7.61）

> **历史原始决策（2026-07-05）。** 本节直到“后果 / 测试”为止记录 v0.7.61 当时发布的
> 行为，不描述当前默认策略。当前权威决策是下方“2026-07-14 纠偏决策”；两者冲突时以后者
> 为准。

**背景**。参考项目 `rtk (Rust Token Killer)` 是一个外部 CLI 代理：别的 agent（Claude Code 等）通过 `PreToolUse` hook 把 `git status` 重写成 `rtk git status`，由 rtk 执行真实命令并**在输出进入 LLM context 前压缩 60-90%**——四类策略：智能过滤 / 分组聚合 / 截断 / 去重，覆盖 100+ 命令（git/cargo/npm/pytest/go/docker/kubectl/aws…）。KodaX 当前的对应能力是**空白**：[bash.ts](../packages/coding/src/tools/bash.ts) 的 `toolBash` 对命令输出只做**尾部截断**（`truncateTail` 600 行/32KB，bash.ts:395）+ 采集期字节封顶（512KB），没有任何命令感知的语义压缩——一次完整的 `git status`/`cargo test`/`npm install` 原样进 context。两条派发路径（SA `runToolDispatch`→`applyToolResultGuardrail`，tool-dispatch.ts:334/362；AMA `runnerGuardrails`，runner-driven.ts:1389）也只做 per-tool 字节/行截断（[tool-result-policy.ts](../packages/coding/src/tools/tool-result-policy.ts) `TOOL_RESULT_POLICIES`），是纯语法层。

**核心决策**。把 rtk 的**语义压缩能力**移植进 KodaX，但**抛弃 rtk 一半的架构**：rtk 的命令重写子系统（`discover/` 词法器 + 复合命令拆分 + `classify_command` + hook 协议）与 SQLite `tracking`/`gain`/`discover` 分析，**只是因为 rtk 是外部 hook 二进制、必须从一个 bash 字符串反推意图**。KodaX 自己就是 agent、拥有 tool 层——在 `toolBash` 内 `command`/`stdout`/`stderr`/`exitCode` 全部原生在手，因此**不重写命令、不装 hook、不建分析 DB**，直接在 tool 内对输出做事后压缩。压缩后的字符串**就是**进 context 计数的内容，context accounting（token-accounting.ts）自动正确（注意：这不等于能测出"节省了多少"，反事实收益只在测试里量）。

**四条硬约束（对抗评审逼出，均已核实 file:line）**，直接界定实现边界：

1. **Body-only：`Command:`/`Exit:` 头部逐字保留**。[result-extractors.ts:264](../packages/agent/src/session-lineage/compaction/result-extractors.ts#L264) 的 `extractBashResult` 用锚定正则解析 `Command:\nExit:\n` 头部，为 FEATURE_185 hits-ledger（ADR-031）恢复 exitCode/tail/cancelled——**跨 microcompact 存活**。压缩若动头部会静默破坏"别让模型重跑已跑过的命令"这一整个机制。故压缩只作用于 stdout/stderr 正文，头部拼装（bash.ts:364）保持不变。同时新过滤器是 rtk tee 之外的**第三层**（现有 `applyToolResultGuardrail` bash tail-truncation 保留为语法兜底，语义压缩后多为 no-op）。

2. **构造即无损 + `never_worse` 尺寸兜底**。评审证明 `never_worse`（rtk `core/guard.rs` 的 `estimate(filtered) > estimate(raw) ? raw : filtered`）**只比大小，测不出"更短但语义错了"**——rtk 自己也踩过（`Language::Data` 在 issue #464 后被硬排除）。故通用层必须**构造即无损**：ANSI-strip（SGR 码不携带正文没有的信息，安全广泛开启）；spinner 帧折叠须严格证明（CR 后紧跟 CR + spinner glyph）且默认关、经 fixture 语料验证后才开。泛化去重不能再被称为纯无损：即便用 `[repeated ×N]` 标注也改变命令正文形状，只能作为可恢复/有 raw hint 的 lossy 变换，或 Phase 0 默认关闭。`never_worse` 保留为最后一道尺寸兜底，不是安全性主保证。命令去噪加 denylist（`git log --graph`/`diff --color`/彩色测试输出跳过去重/CR）。

3. **内容签名检测优先于命令名；绝不整条跳过复合命令**。评审证明"任何复合命令就跳过语义过滤"太保守——coding agent 高频跑 `fmt && clippy && test`/`lint && test`，恰是输出最大的命令。KodaX 拥有输出，可按**内容形状签名**选过滤器（`diff --git`→diff、pytest `=== FAILURES ===`→failure-focus、cargo `test result:`→…），天然吃复合/管道，比 rtk 的命令名匹配更稳。**只事后解析、绝不重跑/重写命令**（规避复合、权限、显示的所有交互）。命令头提取器是 `coding` 内自包含小工具（**不能 import `packages/repl` 的 `bash-ast.ts`——破坏层独立性**，CLAUDE.md 禁止项）。

4. **Phase-1 即混合式：声明式行过滤表 + 编译式状态机**。评审证明 compiled-only 是错的成本曲线——rtk 的 63 个 TOML 声明式过滤器均 ~38 行覆盖长尾（terraform/ansible/df/du…），而有状态 parser（cargo_cmd 2216 行、diff_cmd 516 行）只写了 ~15-20 个。2026-07-05 复核 rtk `develop` 最新提交 `31f9d43`（`feat/toml-filters-in-hook`）后确认：rtk 已把 TOML DSL 扩为 8-stage pipeline，并用 `Lossiness` 区分 `none/tail/whole`。KodaX 仍不上用户可编辑文件与 trust gate，但 Phase 1 的内置声明式 schema 应从原来的最小子集扩大到高价值小集：`strip_ansi` / `strip_lines_matching` / `keep_lines_matching` / `head_lines` / `tail_lines` / `max_lines` / `truncate_lines_at` / `on_empty` / `filter_stderr`。**编译式只留给真正有状态的**（diff/测试 failure-focus/tsc·eslint 结构化）。

5. **lossy 必须可恢复，否则跳过压缩**。KodaX 的 `toolBash` 当前在内部就会做 32KB tail preview；若 lossy filter 先把大输出压到 32KB 内，外层 `applyToolResultGuardrail` 将不会再 spill 原文。因此不能依赖外层 guardrail 保全文。每个 filter 返回 `FilterResult { stdout, stderr, lossiness, note? }`；当 `lossiness !== none`，在拼 `Command:`/`Exit:` 之前先用现有 `persistToolOutput` 保存原始 decoded body 并追加 recovery hint；若保存失败，则放弃该 lossy filter，走 raw body + 现有 tail 截断路径，避免新增"更短但不可恢复"的隐藏数据风险。

**架构**。新增单一子模块 `packages/coding/src/tools/output-filters/`：`types.ts`（`FilterResult`/`Lossiness`）、`never-worse.ts`（尺寸兜底）、`generic.ts`（ANSI 无损层；dedup/spinner 继续 gated）、`detect.ts`（内容签名 + 命令头提取，自包含）、`helpers.ts`、`declarative.ts`、`filters.data.ts`（长尾内置表）、`registry.ts`（声明式表 + 编译式分发）、`compiled/`（git-diff/git-log/git-status/test-runner/lint/json-output）。**唯一集成改动在 bash.ts**：close-handler 内、解码 stdout/stderr 后、拼装 `out` 之前压缩 body，头部不动；两条派发路径都消费 `toolBash` 返回值→一处覆盖全部；background（bash.ts:217 提前 return）/timeout/abort 路径天然不走 395，自动排除。守卫链：内容/命令签名选过滤器 → 无损通用层 → 命令特定或声明式过滤器 → lossy recoverability gate（persist raw body + hint；失败则 raw fallback）→ `never_worse` → 拼装头部 → 现有 truncateTail+guardrail 语法兜底。

**分阶段 / 实施结果（2026-07-05）**。Phase 0 已完成：`never_worse` + `FilterResult/Lossiness` + body-only 集成 + ANSI-only 通用层 + 测试。Phase 1 已完成：git status/diff/log 事后摘要、测试 failure-focus、lint grouping、内置声明式长尾表。Phase 2 收窄完成：docker/infra CLI 与包管理器进度压缩、JSON/NDJSON 结构摘要；read/grep 语义压缩因已有结构化输出与 guardrail，保持 measured-first 非目标。Phase 3 仍 demand-gated：完整 DSL + 用户过滤文件 + 信任门控。

**非目标**。命令重写 / lexer / 复合命令段级重写 / 14-agent hook 安装器 / SQLite gain·discover 分析——KodaX 拥有 tool 层，全部无意义；用户可编辑过滤文件与信任门控推迟。**无 prompt 改动**（透明压缩），不触发 ADR-033；recovery hint 复用 `buildToolResultHint` 现有措辞。

**后果 / 测试**。确定性代码，不触发 FEATURE_104 prompt-eval。已覆盖：每过滤器单测、`never_worse` 不变式、ANSI 去除、声明式 package/docker/infra 规则、git/test/lint/JSON compiled filters、registry raw recovery、lossy persist 失败 raw fallback、filter 失败 raw fallback、`toolBash` 头部保真、`extractBashResult` ledger 解析、tool-result guardrail 回归、`@kodax-ai/coding` build。风险=通用层无损性未证的 spinner/dedup 分支——继续默认关，直到语料验证。预期收益与 rtk README「30 分钟会话 -80%」同量级，且因压缩即计数，有效 context 窗口直接变大。

### 2026-07-14 纠偏决策：完整采集、无损优先、批次单一容量边界

> **状态：Accepted，且在冲突处取代本 ADR 上述 v0.7.61 决策。** 上文保留为
> FEATURE_251 的历史设计记录；其中“透明事后有损压缩默认开启”“32KB / 600 行是
> token 策略”“512KB 是采集上限”和“隔离 body-token 降幅可代表会话收益”不再是
> 当前行为或验收依据。

**触发证据**。证据来自一条真实 review 会话，而不是频率或收益率 benchmark：

- session：`C:\Users\iceto\.kodax\sessions\c-works-gitworks-kodax-author-kodax-66910f2fd8\20260714_174750.jsonl`
- raw artifact：`C:\Users\iceto\.kodax\tool-results\2026-07-14T09-52-03-904Z-KodaX-bash-output-raw-6qsktp.txt`

第一次 `git log v0.7.68..HEAD --oneline --stat` 被改写为
`[git log summarized: showing 30 of 207 lines]`。Worker 随即明确表示需要完整原始输出，读取
12,577-byte artifact；同一段流程还修正并重跑了另一个 `%` 转义失败的 `git log --format`
命令。直接可归因于压缩的证据只有**一次 raw 恢复读取及其额外 tool-result 循环**；格式命令
重跑有独立原因，不能归因于压缩。这条记录也不能推出恢复率、token 增幅或盈亏平衡点。此前
写入文档的百分比推断没有对应样本集，现已删除。原
Layer-1 测试只比较 `raw body` 与 `filtered body + hint`，没有计入恢复读取、额外请求、tool
schema、模型输出和信息误判，因此只能作为历史 fixture 测量，不能证明端到端正收益。

**目标函数**。优先减少完成任务所需的总 token 与总轮次，而不是让单次 tool result 看起来
更短。默认路径必须保持证据完整；容量回退只解决“下一次物理请求确实放不下”的可用性问题，
不能被当作普通 token 优化。由此确立以下不变量：

“任意内容、任意长度都必须节省一些 token”不是可满足的无损目标：对已经紧凑或高熵的任意
文本，不改变契约就不存在保证更短的表示；强制正收益必然在某些输入上丢信息或增加 framing。
因此单次结果允许 **0 节省**，但不允许负节省：候选无损表示只有严格更短才采用；系统级收益
来自可证明的重复开销消除、渐进 schema、显式请求整形和避免 recovery，而不是为每个结果凑
一个压缩百分比。

1. **先完整采集，再决定交付形态。** Bash 从第一个字节起保留 stdout/stderr；512KiB 只触发
   内存到临时文件的 spool，不是采集上限。工具退出后才形成完整结果，并负责清理临时资源。
2. **默认只做契约等价、且严格更短的无损规范化。** 例如可以移除不承载内容的终端样式码；
   OSC 8 hyperlink 必须保留 URL。候选结果不更短时返回原文。compiled/declarative 的
   git/test/lint/JSON/package/docker/infra 有损过滤器默认关闭。
3. **一个结果帧只有一个语义 owner。** 这不是要求每条命令强制选择一个 adapter，而是禁止
   Bash 内层、retrieval bridge 和外层 guardrail 对同一正文反复摘要。单一、明确的工具 API
   可以在执行前通过参数/请求整形减少无关源数据；普通 simple-command adapter 只有在保持
   请求证据契约时才可启用。compound Bash 可能混合多条命令和重定向，语义 adapter 数量为 0。
4. **批次只有一个 capacity owner。** 并行 tool calls 全部完成后，由即将构造下一次 LLM 请求的
   调度层统一判断；工具、bridge 与 retrieval renderer 不再各自应用固定 per-tool 上限。
5. **显式不完整，且可精确恢复。** 只有整个批次放不下时，才把被移出的完整结果持久化一次，
   并交付带 `KODAX_RESULT_INCOMPLETE` 的预览和 continuation。marker 对重复守卫必须幂等，
   不能生成嵌套 artifact；若连所有 tool-call/tool-result 配对所需的最小 marker 都放不下，
   必须显式失败并给出诊断，不能继续提交一个已知超预算请求。

**容量算法**。容量使用将要发送给 provider 的物理请求计数，而不是某个逻辑 session 的近似值：

```text
safety(P) = max(2048, ceil(P * 0.03))
Pmax      = max P such that P + providerReservedOutputTokens + safety(P)
            <= contextWindow
Cbatch    = max(0, Pmax - currentPhysicalRequestTokens)
```

`P` 是加入整个批次后的最终输入候选值；不能只按加入前的
`currentPhysicalRequestTokens` 计算 3%，否则大批次会把 safety margin 本身挤穿。

若批次所有 tool-result（含协议 framing）总计 `<= Cbatch`，全部原样进入下一请求，哪怕超过
旧的 32KB / 600 行或 64KB per-tool 经验值；不得创建 artifact 或恢复 hint。只有总计超过
`Cbatch` 才执行上一条容量回退。prompt cache read/write token 仍占 context，因此必须包含在
`currentPhysicalRequestTokens` 中；成本统计则把 uncached input、cache read、cache write 分开，
各自只计费一次。

这里的 2048/3% 也不是“科学常数”或压缩收益阈值，而是当前 token 估算与 provider framing 误差
的工程安全余量。它与旧 32KB/600 行的关键差别是：按最终物理请求缩放、与 output reserve 分开、
只由唯一 capacity owner 使用。落入“hard window 尚可容纳、但 uncertainty margin 不容纳”的结果
属于**可靠性回退**，不得计作 token 优化收益；应记录 estimate-vs-actual 误差与 artifact recovery，
若长期出现不必要恢复就校准余量。未来若 final-envelope 计数能被 provider 精确给出，应基于证据
收窄余量，而不是把该常数永久固化或复制到各工具。

**“adapter” 的精确定义与边界**。这里的 command/parameter adapter 是**执行前的请求整形**：
例如调用一个本来就声明支持 `limit`、path scope 或字段选择的工具时，根据当前任务显式选择
更窄参数。它不是执行后删 stdout 的 filter。一个调用最多允许一个 adapter 的含义，是禁止
多个语义投影串联后无法判断哪一层丢了证据；不是要求每个调用都选一个。当前默认 Bash 选择
0 个，compound Bash 强制 0 个。只有工具契约能证明所请求证据保持等价时，simple command
才允许选择 1 个；否则仍为 0。即使选择 adapter，工具也必须诚实报告显式 limit/continuation。

**历史压缩使用同一物理容量不变量**。有损历史压缩与 tool-result 溢出不同：历史 summary
不能通过 artifact 精确恢复模型当时的完整推理关系，因此不能把“随时缩短一些”当成无风险
优化。默认策略如下：

1. **容量内不做自动有损历史变换。** 契约等价的无损规范化、tool schema 渐进披露和执行前
   请求整形仍可在任意长度节省 token；但普通 tool-result 清空、user message crop、默认
   microcompaction 都关闭。否则节省的是一次输入，风险却是后续重读、重跑或错误结论。
2. **以最终 provider envelope 判断。** 在 provider prepare/policy、最终 system prompt、实际
   tool schema 和 output reserve 确定后计算物理请求 `P`。固定 overhead（system/tools/framing
   与 transcript 估算的差）在候选 summary 上继续保留，cache token 仍占 `P`。当
   `P + providerReservedOutputTokens + max(2048, ceil(P * 0.03)) <= contextWindow` 时不触发。
3. **真实压力下 summary-first。** 只选完整、原子的最旧消息前缀（tool-use/tool-result 配对不拆），
   在同一物理容量约束内生成语义 summary；不在 summary 前清空 tool result 或裁 user message。
   每次只压到下一请求刚好可容纳就停止，不追逐 36%/52% 等静态低水位。
4. **不以静默删除兜底。** summary 失败、为空或仍不足时，canonical history 保持不变并抛出
   typed `ContextCapacityError`。调度层必须透传该错误；不得把异常吞掉后继续提交已知超限请求，
   也不得用“graceful”名义删除消息/配对。
5. **百分比仅是显式策略。** 默认自动 trigger 为 capacity-only（100% 表示没有额外提前阈值）。
   用户显式配置 `<100%` 可选择提前 summary，手动 `/compact` 可显式 force；二者是用户接受
   信息损失的策略，不宣称必然降低端到端 token。

该设计解释了为什么“完整结果仍超一个任意 32KB/600 行阈值就先 artifact”是负优化：只要
最终物理请求仍可容纳，artifact + preview 既增加 marker/token，又很可能增加一次读取。只有
超出**真实 provider 容量**时，可恢复 artifact 才是可用性回退，而不是常规优化。

**边界与工具契约**。

- `read` 以 `line_offset` 精确续读超长单行；`grep`、`glob`、`code_search` 与 retrieval 不再有
  隐藏的 100/200/2000 条、24/32KB 等内部 caps。用户显式请求的 `limit` / `head_limit` 是
  查询契约，达到边界时必须返回 continuation，而不是暗中声称结果完备。
- `task_output` 对仍在运行的任务可显示有明确标记的 live tail；任务进入终态后返回完整输出。
- web search/fetch 的 256/512KiB 是上游资源采集安全上限，不是 token 优化。命中时结果必须含
  `SOURCE_INCOMPLETE`，禁止把截断内容表述为完整来源。
- 2026-08-04 安全纠偏后，工具已有的 bytes/lines policy 是 token policy 之前的硬边界；Bash
  在 32KiB / 600 行处立即把完整输出封存为 artifact，只让有界 preview 进入后续估算。
  `capacityTokens × 128` 的宽松预判已删除，原始超大文本不得进入 tokenizer。
  直落盘结果必须把 canonical manifest 路径通过 tool-call ID 的可信 side-channel 传给 SA 和 AMA
  的最终 batch owner，并把 incomplete marker 放在结果末尾；不得从原始工具文本猜测可信路径，
  也不得在最终准入时把同一 marker 再落盘一层。

**2026-08-04 tokenizer 与 managed Run durability addendum**：主事件循环不再加载
Provider-specific BPE 词表。`countTokens` / `estimateTokens` 使用 UTF-8 bytes 与 UTF-16 code
units 的 O(n) 多语言估算，并对长 Base64/Hex/随机编码串采用保守 dense-data 下界；Provider
最近一次真实 usage 仍是上下文基线，估算器只负责新增尾部与保护预算。Runtime-owned managed
Run 在执行初始输入前、发布 `turn.completed` 前、发布 `run.input.delivered` 前写入 canonical
Session；任一 required write 失败均 fail closed。该契约公开为 `managedRunDurability` v1，
auto-start SDK 客户端会拒绝或安全升级缺少该能力的旧 daemon。canonical 中存在 queued prompt
只证明输入已接受并保全；只有 durable `run.input.delivered` 才证明它已交付给执行 turn。若 event
journal 写失败，Run 在下一次 provider 调用前失败，保留该 accepted prompt 而不伪造 delivery。
- 物理请求 fallback 在 provider 未返回 usage 时也必须从最终 envelope 估算：最终 system prompt
  只计一次（skills 已合并后不得重复）、active tool schemas、messages/framing、cache 占用以及同一
  next request 的 edit-recovery 等 synthetic sibling 都要计入；有效 provider usage 仍是权威值。
- 显式查询 `limit` 通过请求 `limit + 1` 个候选判断是否确有遗漏，再只交付 `limit` 个并标记；
  不能仅因返回数等于 limit 就猜测还有结果，也不能把真实的第 `limit + 1` 项静默吞掉。
  该规则覆盖 local/provider `code_search`、`semantic_lookup`、keyword `tool_search`、`mcp_search`、
  web search、`read` 与 `grep`；`grep.head_limit < 0` 必须报错，不能被解释为 `0=unlimited`。

全工具审计把任何“变短”归入下面五类；不属于其中之一的隐藏裁剪应删除：

| 类别 | 何时允许 | 模型必须看到什么 |
|---|---|---|
| 契约等价无损规范化 | 语义等价且序列化 token 严格更少 | 完整等价结果，无 lossy hint |
| 调用者显式查询边界 | 工具 schema 已有 `limit` / page / field / scope 参数 | continuation、总量或明确“还有结果” |
| 上游采集安全边界 | 文件/网络/协议资源安全上限被命中 | `SOURCE_INCOMPLETE` 与可用恢复坐标；不得声称完整 |
| 运行中展示 | 任务尚未终态，仅提供 live tail/status | 明确 `LIVE`/pending；终态接口必须完整 |
| 真实请求容量回退 | 唯一 batch owner 证明完整结果放不下 | 完整 artifact + 幂等 `KODAX_RESULT_INCOMPLETE` |

没有物理容量上下文的 public guard 必须 passthrough，不能猜一个 per-tool cap。MCP ordinary
resource text 只进入 `content` 一次，不复制进 `structuredContent`；若 server 确实返回独立的
top-level `structuredContent`，则原样保留两个 distinct channel，只对完全相同表示去重且不改空白；
MCP fallback 也必须使用同一双通道契约，不能二选一丢失。分页中途失败必须抛错且不缓存局部页。
Self-knowledge 的精确 topic 读取返回全文，只有 index
listing 采用结构化 metadata。Bash cancellation 返回已捕获的 partial stdout/stderr、command 和
cancelled 状态。kill 后先有界等待 stdout/stderr close；若 drain deadline 仍未 close，collector
必须转交给持续追加的 recovery artifact，返回 `KODAX_CAPTURE_INCOMPLETE` 与路径，后台继续持有
managed-child/collector ownership，只有真正 close 后写入 `KODAX_CAPTURE_COMPLETE`。这样既不无限
挂起，也不把 deadline 后 chunk 写进已关闭 collector。spool 读取失败同样必须返回
`KODAX_CAPTURE_INCOMPLETE`、恢复坐标和仍在内存的 suffix；background capture 只有出现最终
`[Exit]` footer 才可视为完成。恢复链优先读结构化 metadata，
同时兼容旧文本 marker，并始终保留 artifact pointer 与诚实 omission 状态。

完整 artifact 是可恢复会话的 canonical evidence。仅凭 mtime/固定 TTL 无法证明引用已消失，
因此 `persistToolOutput` 不再自动 age-delete。REPL session manager 启动时先扫描 active/archived
JSONL 中的 artifact 文件名，只删除超过 grace window 且未被任何可恢复会话引用的文件；引用发现
失败时 fail closed，不做删除。遗留 age-only helper 继续保留为显式兼容/operator API，但不在生产
写入路径调用。Bash spool 也进入同一 `tool-results` 生命周期，进程崩溃残留和容量 artifact 不再落在
无人管理的临时目录。粘贴图片路径也会进入 canonical session messages，所以 Classic/Ink REPL
启动时不再按 24 小时自动删除。明确声明为瞬态、拥有恢复
窗口的 managed-task checkpoint 仍可过期，但活跃度必须按最近成功写入的 mtime 判断，不能按任务
最初 `createdAt` 误删仍在运行任务刚写出的 checkpoint。

append capacity 只允许从 `calculateMaxContextInputTokens(contextWindow, reserve) - currentTokens`
导出。旧的 snapshot budget builder 与 byte/per-result clamp 为 SDK 源码兼容继续导出并标记为
compatibility helper；KodaX 内部不调用它们，唯一 batch owner 只消费上述 fixed-point token capacity，
避免重新形成第二套策略 owner。

审计同时移除了散落在其他结果表面的隐式经验 cap：`changed_diff_bundle` 的 10-path 截断、单行
`edit` 的 100-char preview、`relationship_scan` supplemental evidence 的 10-line/1800-char 裁剪、
`tool_search` select-mode 的结果 cap，以及 child evidence/result 的 200-line/4000/10000-char slices。
这些结果先保持完整，再由其下一请求的 batch/envelope capacity owner 判容；工具 schema 中显式的
per-path/page/query limit 仍是调用契约，必须可见并提供 continuation，不能与隐藏截断混为一谈。
为避免一次调用无界占用文件句柄/子进程，`grep` 与 `code_search` 每次最多扫描 512 个候选文件并返回
`scan_offset`，`changed_diff_bundle` 每次最多接收 64 个唯一 path 且内部并发为 4；这些都是显式、可续的
acquisition 契约，不得静默声称全量完成。

**与 rtk 的关系**。保留 rtk 值得借鉴的“在执行前理解命令与参数、尽量让上游只产生任务所需
证据”原则；不照抄其透明 hook、事后有损过滤、隐藏截断或收益口径。KodaX 的优化顺序是：
显式请求整形 → 严格更短的契约等价规范化 → 物理批次容量判断 → 必要时的可恢复不完整交付。

**收益验证口径**。任何未来有损策略都必须按 `benchmark/EVAL_GUIDELINES.md` 预注册并比较完整
任务，而不是只比较一个字符串。至少同时报告：provider 总 input/output（cache read/write 分列）、
模型轮次、tool call 数、artifact/recovery read 与改格式重跑、完成质量和证据完整性；覆盖小结果、
高噪声但可容纳结果、真实 tool-batch 溢出和历史容量压力。只有端到端 token/轮次改善且质量不
回退时，候选才有资格显式启用；单个 fixture 变短、artifact 可读或模型最终完成任务均不能单独
作为正收益证据。当前不基于这条 ADR 新增默认有损 adapter 或配置开关。

**验证门槛**。回归必须覆盖：小结果与超过旧固定阈值但仍可容纳的结果逐字返回；Bash
memory→spool 前后首/中/尾 sentinel 完整；compound 命令不触发语义过滤；SA 与 AMA 使用同一
物理容量公式；并行批次只溢出一次且 marker 幂等；最小 marker 不可容纳时显式失败；长单行
可续读；终态 task output 完整；网络源限额显式不完整；cache 容量与计费口径互不混淆。
历史压缩还必须覆盖：容量内逐字保持、默认 microcompaction no-op、最终 provider envelope
判容、skills 不重复计数、无 usage 时 system/tools envelope 不漏计、同请求 recovery sibling 计入、
固定 overhead 与首个 Worker system prompt 原样保留、原子 tool 配对、summary-first、无效 summary
不消费 source chunk、刚好可容纳即停止、失败时 typed error 携带最新 transcript 且 canonical history
不变。工具侧还要覆盖显式 limit 的 `limit + 1` 探测、MCP ordinary resource body 单份交付、Bash
取消的正常 close 与 delayed-close recovery handoff、spool read 失败 marker、MCP fallback 双通道、
各显式 limit 的 N/N+1 两侧、负数 grep limit，以及 tool/paste artifact 不被启动或新写入触发
age-only GC；长任务 checkpoint 则按最近写入时间保持可恢复。旧的“每个 fixture 压缩后必须更短”
不再是发布门槛。

**2026-12-03 删除有损过滤器代码。** compiled/declarative 过滤器、命令签名检测、lossy
raw-persist 恢复分支和可注入的 `filters` 参数只有测试在用，已删除。`output-filters/`
只剩无损的终端样式去除（`stripAnsiCodes`）和 `neverWorse` 尺寸兜底。将来的有损策略
按上文收益验证口径重新设计，不复用旧代码。

## ADR-051: Runtime Isolation Is an Ownership Axis, Not a Generic Execution Service

**Status**: Accepted (2026-07-10)

**Context**: SDK embedders need a disposable private V8 isolate, daemon clients
need durable multi-client sharing, and generated constructed handlers need CPU
fault containment. A proposed generic `runtime.executions` service would mix
three ownership, serialization, permission, and security models and imply an
untrusted-code sandbox that Node Workers do not provide.

**Decision**:

1. Keep the public `KodaXRuntime` service facade unchanged.
2. Express deployment as orthogonal identity: `mode` is ownership/sharing
   (`embedded | daemon`); embedded `isolation` is execution placement
   (`inline | worker`). Daemon identity reports process isolation.
3. Reuse the versioned runtime protocol over MessagePort for Worker-hosted
   embedded Runtime. Do not add arbitrary code execution methods.
4. Isolate constructed handler code internally with reverse tool RPC; keep
   capability, plan-mode, permission, depth, and tool execution checks in the
   host.
5. Make Worker/daemon inputs DTO-only and fail closed on process-local values.
6. Advertise `hardDispose` during initialize so callers can require it without
   accepting silent fallback.
7. Treat Worker resource limits/termination as fault isolation, not a security
   sandbox. Hostile code requires a future process/container/OS boundary.
8. Validate isolation requirements in every creation path. Worker-only options,
   inline `hardDispose` requirements, and explicit isolation on daemon mode are
   errors rather than ignored hints.
9. Mark constructed-handler ownership disposed before terminating its Worker so
   queued calls and stale closures cannot resurrect an untracked isolate.

**Consequences**: Existing inline users pay no IPC or startup cost. Worker users
pay one cold start per private Runtime and gain deterministic teardown. Daemon
users get a real detached owner process and multi-client reuse. Constructed
handlers pay Worker/RPC overhead only on their own path. Packaging includes
explicit Runtime and handler Worker sidecars with build/package guards.

**Verification**: full Runtime SDK regression, distinct daemon PID smoke,
MessagePort service round trip, hard-dispose negotiation, CPU-loop termination
and respawn, reverse tool RPC capability denial, bundle and pack smoke. No model
quality eval is required because Runtime isolation does not alter model context;
the construction review prompt receives only a factual boundary correction.
GitHub Actions run `29088957312` proves Node 20/22 builds and tests plus the
Node 22 Ubuntu Unix-domain-socket daemon gate.

## ADR-052: Learned Capability Carriers — Memory for Facts, Skills for Methods, Extensions for Deterministic Capability, Workflows for Execution

**Status**: Accepted (2026-07-12); automatic Extension-learning portion
superseded (2026-07-29); Skill decisions 3, 7 and 8 superseded by ADR-085
(2026-11-27): KodaX no longer learns Skills on its own

**Context**: F224 introduced one procedural-learning intake with Skill,
Workflow, memory, reasoning, trace, and discard destinations. Later roadmap
items proposed a Workflow handoff inbox, draft lifecycle, replay-aware pipeline,
and crash-resume journal. Meanwhile F246 made Workflows cheap to author on
demand, F228/F260 established governed memory, and the Extension runtime gained
trusted tools, commands, Skill paths, agents, capability providers, hooks,
disposal, discovery, and daemon ownership.

Reviewing the local Hermes source reinforced two principles: keep the agent core
and model tool surface narrow, and place reusable capability at the edges.
Hermes uses Skills for learned methods and plugins/toolsets for executable
capability; its Workflow-like delegation remains an execution mechanism rather
than a learned artifact lifecycle.

**Decision**:

1. Keep one shared learning evidence/intake plane. Do not create independent
   Skill, Workflow, Extension, and memory signal collectors.
2. Route facts, preferences, constraints, and short conditional lessons to the
   F228/F260 memory plane.
3. Route reusable judgment, procedures, pitfalls, and verification methods to
   governed Skill proposals. F263 closes the F224 production loop.
4. Do not create a generic learned Extension loop. Extension authority,
   dependencies, state, failure modes, and verification cost vary too widely
   for one reliable self-learning path. Repeated deterministic work stays with
   existing builtin/MCP tools, Skill scripts, or explicitly user-directed
   Extension authoring and repair.
5. Keep Workflow as an on-demand execution primitive. Users may explicitly
   save/revise capsules, but KodaX does not automatically learn, promote,
   rewrite, or activate Workflows in `v0.7.x`.
6. Preserve existing `workflow_handoff` data/types for compatibility, but add
   no automatic mutation consumer.
7. Apply authority follows carrier risk rather than one universal approval
   rule. Memory uses governed apply. A new agent-owned, low-risk Skill may enter
   the lower-precedence Learned Area after evidence review with a durable user
   notice and rollback; protected/formal Skill sources still require explicit
   review. Agent-authored Extension code follows the ordinary explicit
   code-review and installation path rather than a Learning Center action.
   Formal global promotion always remains explicit.
8. Learned Skill changes take effect on a later task/session by default.
   Explicit Extension changes follow their ordinary reload lifecycle. Never
   silently change the current stable prompt/tool prefix.
9. Reuse existing runtime, proposal store, Extension runtime, construction,
   Worker isolation, trace, and verification surfaces. Add no new workspace
   package or general self-modification framework.

**Consequences**:

- F231b, F235, F238, and F232 leave the active `v0.7.x` roadmap; the existing
  Workflow runtime and explicit saved-capsule lifecycle remain supported.
- F244 is shelved until F265 performance evidence proves a cold module-graph
  hot path.
- F105 is removed because specialist dispatch and the existing LLM-judge /
  Sidecar paths already cover concrete second-opinion use cases.
- F108 is removed because user/project methods belong in Skills; deterministic
  Extension code remains explicit user-directed engineering, and global prompt
  evolution remains an engineering + eval process.
- F264 is deleted because Extension complexity and executable authority do not
  support a reliable generic self-learning lifecycle.
- The active learning roadmap becomes F266 Learning Center/control plane, F263
  Skill Loop, and F265 work/coding performance and assurance consolidation.
- KodaX uses tiered autonomy rather than blanket approval or blanket mutation:
  low-risk learned instructions can become useful quietly and reversibly,
  executable authority and formal ownership remain user-controlled.

**Reconsideration gates**: A learned Workflow carrier, learned Extension loop,
or cross-process Workflow replay may return only after at least three real
production cases demonstrate a gap that on-demand generation, explicit saved
capsules, daemon ownership, Skills, MCP, and user-authored Extensions cannot
address. A new carrier still requires a distinct validation, approval,
rollback, and cache policy.

---

## ADR-053: One Learning Center, a Separate Learned Area, and Runtime-Owner Semantics

**Status**: Superseded by ADR-085 (2026-11-27). Accepted (2026-07-12);
Extension-loop assumptions superseded (2026-07-29)

**Context**: F224 exposes a project Skill-proposal store and `/learn` commands;
F260 adds Memory Agent evidence and F263 closes the Skill loop. An Extension
loop was originally planned but was deleted on 2026-07-29 because Extension
complexity and trust boundaries vary too widely for reliable generic
self-learning. A direct multi-carrier implementation would make each carrier
invent its own inbox, opaque proposal ID, notification recovery, install
location, SDK surface, and daemon synchronization. The current terminal UI also
has two distinct status
surfaces: a composed Ink `PromptFooter` whose header right side currently has
no view-model items, and a dense bottom `StatusBar` carrying agent mode,
permission, reasoning, optional iteration, session, provider/model, and
optional context usage. The main Ink path moves liveness to the activity bar
and does not currently inject the segment builder's optional token usage.
Classic previously had a separate one-line StatusBar implementation, but
`runInteractiveMode` constructed and updated it without calling `show()`; the
write-only path was removed as an early F225 cleanup slice.

**Decision**:

1. F266 establishes one generic Learning Center in `@kodax-ai/agent` before
   F263 adds the Skill-specific authoring loop.
2. Capability lifecycle and notification read state are separate. Lifecycle is
   shared by the Runtime owner; unread/seen/acknowledged/snoozed cursors are per
   stable client identity.
3. User operations use a stable display name and collision-safe slug. Opaque
   capability/event IDs are internal correlation keys, not the normal UI.
4. Active agent-created capabilities live under `~/.kodax/learned`. Learned
   Skills have lower precedence and cannot shadow formal sources. The generic
   carrier type remains transport-compatible, but KodaX has no built-in learned
   Extension producer.
5. `/learn promote <name> --scope user` performs an explicit, collision-checked
   ownership transfer into the formal user Skill catalog.
6. `@kodax-ai/agent` owns the generic store, events, cursors, Learning Center,
   Skill governance, learned Skill registry, and neutral action-driver seam.
   `@kodax-ai/coding` owns coding evidence and the separate explicit Extension
   runtime; it does not generate learned Extensions. REPL only renders and
   invokes services.
7. `src/sdk-runtime.ts` exposes one transport-safe `runtime.learning` facade.
   Inline, Worker, and daemon modes share its DTOs and behavior. Only the
   Runtime owner runs learning jobs or writes learned records.
8. State transition is persisted before its durable event, and the event is
   persisted before client emission. Reconnect/startup recomputes unread state;
   session transcript notices are optional mirrors, not source of truth.
9. Ink appends one compact non-zero Learning segment to the real bottom
   StatusBar, renders state changes in `NotificationsSurface`, and opens the
   center through the existing dialog/overlay path. It does not create a new
   persistent footer-header row. Classic/headless uses `/status`, `/learn`,
   startup recovery, and text/events; Learning does not recreate the removed
   Classic StatusBar. Restoring it requires separate user evidence and
   terminal-compatibility proof.
10. No independent Workflow Loop, Workflow controller, second learning store,
    new workspace package, or generic state-machine framework is introduced.

**Consequences**:

- F266 targets v0.7.72 after the 2026-07-16 patch deferral and becomes a
  dependency of F263 and F265.
- A daemon may continue background review/testing after all UI clients detach;
  embedded modes recover persisted queued state on the next owner start.
- Users can distinguish a learned capability from fresh LLM reasoning without
  approving every low-risk Skill or being interrupted for mere opportunities.
- Learned capabilities are immediately useful at bounded authority while
  formal global directories remain an explicit statement of user ownership.
- HLD/DD remain current-release documents and will describe this control plane
  as current architecture only after F266 ships; the planned contract lives in
  the version feature design meanwhile.

**Reconsideration gates**: A second center/store or carrier-specific protocol is
allowed only if at least three concrete host requirements cannot be expressed
through the shared lifecycle and action-driver seam. Learned Extension slash
commands, a learned Extension loop, or broader generated registration APIs
require separate product-demand, security, and discoverability proof.

---

## ADR-054: Shared Coder Runtime Uses Atomic Observation, Durable Operations, Narrow Host Bridges, and One Owner Fence

**Status**: Accepted (2026-07-13)

**Driver**: `FEATURE_269`, KodaX Space v0.1.32 default Coder migration

**Context**: F255 established a local authenticated daemon with multi-client
connections, per-session FIFO runs, persistent event replay, daemon-held
permissions, and conservative crash interruption. Space now needs CLI, Space,
IDE, and other local SDK clients to open and control the same active Coder
session. The released surface still leaves a snapshot/subscription race, lacks
durable command idempotency and transport-safe AskUser, assumes provider
credentials exist in the Runtime process, cannot call explicitly bound
Space-owned capabilities, and fences daemon candidates without fencing an
inline Coder owner.

These gaps are coupled by one correctness requirement: the policy-selected,
fenced owner must be the only Coder profile fact and authority source (the
daemon in normal mode, inline only during explicit rollback). Solving them independently in
Space would create per-client transcript merge, queue, permission, grant,
credential, tool, and rollback state that can diverge from KodaX.

**Decision**:

1. The Runtime SDK adds one atomic session observation primitive. The daemon
   installs a buffered subscription, takes a short session snapshot barrier,
   returns transcript/state/live projection plus `runtimeId` and numeric event
   cursor, then flushes only post-barrier events in order. A bounded 256-event
   pre-subscribe buffer and `resync_required` close the handoff boundary; there
   is no separate ACK/resume-token protocol.
2. Runtime instance change or `resync_required` forces an explicit full reset.
   Clients replace snapshot state and deduplicate delivery by sequence; they do
   not infer continuity across Runtime instances.
3. The existing session/event persistence remains. A small profile-owned
   append-only control journal stores mutation operation receipts and critical
   dispatch markers. KodaX does not add SQLite or rebuild all state as a new
   event-sourced system. Untrusted control history quarantines mutations while
   reads remain available; a reset changes journal epoch and old-epoch retries
   remain rejected.
4. Every daemon mutation has a high-entropy profile-global operation ID.
   Acceptance/order is persisted before external dispatch; retry returns the
   same receipt only when epoch, authenticated principal, method, authorized
   resource, and normalized request digest match. Same-session order is the
   daemon commit order. Settings and persistent grants use compare-and-swap;
   AskUser uses request revision while permission uses request/run identity and
   first-winner resolution. Legacy clients may read but mutations fail upgrade-
   required; a schema drift test covers every mutating handler.
5. AskUser receives a dedicated transport-safe pending-input service.
   Permission remains a distinct service, but both commit exactly one valid
   resolution and close explicitly on timeout, cancellation, run terminal, or
   Runtime restart. The Coder Runtime owner is the only persistent permission
   grant writer.
6. Space provider credentials use a narrow reverse credential broker registered
   by Space Main. A connection-owned lease has a provider allowlist and a run
   binds it to exact provider/session/run scope. The secret is supplied through
   a dedicated non-journaled reverse response into `AsyncLocalStorage` and never
   enters environment, config, state, event, transcript, log, diagnostic, or
   persistence data.
7. Space Artifact/Office/Control style tools use a separate narrow Host Tool
   reverse bridge. One immutable descriptor set is captured by an explicit run
   acceptance. Trusted client/profile/session/run/invocation identity is
   daemon-derived and never model-controlled. A dispatched call with no known
   result becomes `unknown` and is never automatically invoked again. Host
   registration is not ambient authorization: results use bounded transport-safe
   content, capability sets are single-run, and product-side outcome checking
   after an unknown result remains Space's responsibility.
8. Credential and Host Tool bridges may share a small internal reverse-frame
   router, but KodaX exposes no generic callback/plugin bus. Space product data
   remains Space-owned; only bounded model-safe results cross Runtime.
9. Daemon and explicitly shared inline Coder modes acquire the same
   profile-scoped owner fence. An atomic lock nonce prevents dual ownership and
   makes release ownership-safe. A persisted compare-and-swap policy selects
   `daemon` or `inline`; auto-start never changes it. Fresh profiles default to
   daemon. Existing inline hosts must explicitly acquire the shared fence when
   participating as Coder owner.
10. Emergency rollback first stops the verified daemon, persists `inline`, and
    acquires the same fence for inline Coder. Later CLI auto-start fails
    closed until an explicit transition back to daemon. Stale cleanup requires
    owner identity/nonce and health evidence where available; PID liveness alone
    never authorizes killing another process.
11. Partner stays on a private embedded storage namespace and does not acquire
    the Coder fence. Generic private embedded SDK Runtime behavior remains
    available; only a Runtime explicitly requesting Coder-profile ownership
    participates in daemon/inline election.
12. The daemon never automatically resumes a queued/running run, provider
    request, continuation run, or Host Tool call after process ambiguity. Recovery
    exposes stable interrupted/unavailable/unknown facts.
    **2026-10-22 scoped amendment (ADR-067):** a launcher may reconnect and
    request continuation of a verified generation checkpoint with the original
    principal and fresh required authority. The Host validates the dead owner,
    exact canonical history, budgets, Stop and effect fences before claiming the
    same Run. This does not authorize replay of an ambiguous operation.
13. Reliability features are versioned capabilities separate from client UI
    hints and server-issued client scopes. Every RPC checks scope plus profile/
    resource authority. Space requires the needed versions and published Coder
    feature matrix and fails closed; capability absence never triggers silent
    inline Coder fallback.
14. F267 continues to own A2A wire/server behavior and F268 continues to own
    MCP/A2A/Extension configuration. Owner policy, operation receipts,
    credential leases, and Host Tool leases are Runtime control state, not a
    fourth F268 configuration domain.

**Consequences**:

- CLI, Space, IDE, and SDK clients can converge on one active session without
  implementing their own transcript/event merge protocol.
- Transport retry becomes safe for accepted mutations while genuinely
  unknowable external effects remain visible as unknown.
- Space can keep credentials in OS keychain and product capabilities in Space
  without forcing the daemon to depend on Electron or Space Artifact models.
- The Runtime/daemon implementation gains focused session-observation,
  control-journal, credential, Host Tool, and owner modules, but no new
  workspace package or public network service.
- Coder CLI behavior follows the profile owner policy; generic private SDK
  embedding and Partner remain separate, explicit ownership forms.
- v0.7.69 now contains three Critical Features. F267/F268 are not implicitly
  rescheduled; the release remains incomplete until every still-assigned
  Feature passes its own gate or product explicitly moves it.
- HLD/DD describe the implemented architecture; formal npm/Space and
  cross-platform evidence remains a v0.7.69 release gate.

**Rejected alternatives**: client-side snapshot/replay composition, polling,
SQLite/event-sourcing rewrite, transport request IDs as idempotency keys,
credential-in-run/config/environment, daemon-owned copies of Space keychain
secrets, generic callback/plugin RPC, auto-replay of apparently idempotent Host
Tools, client-owned persistent grants, separate inline/daemon locks, PID-only
stale cleanup, and moving Runtime leases/owner policy into F268 integration
files.

**Reconsideration gates**: A generic reverse callback framework requires at
least three additional concrete non-credential/non-Host-Tool use cases plus a
separate security review. A database replaces JSONL only after measured
retention/compaction or atomicity evidence shows the single-owner control
journal is insufficient. Automatic side-effect replay requires an end-to-end
provider/tool idempotency proof, not a descriptor claim.

---

## ADR-055: One Actor Control Plane and Evidence-Based Legacy Recovery

**Status**: Accepted (2026-07-17)

**Driver**: `FEATURE_270`, deletion/replacement and recovery review

**Context**: F270 retires the one-shot native child registry, Workflow-local
execution authority, and parallel external-task projection in favor of one
Runtime-owned Actor/Turn tree. Reviewing the large deletion set confirmed that
the old authorities were intentionally replaced, but also exposed two classes
of risk. First, replacement wiring must preserve mailbox delivery, history,
capability ceilings, one root budget, and concurrent-mutation fencing. Second,
the preregistered design assumed that all active pre-F270 Workflow and F258
records could be imported and protected by a pre-migration checkpoint. That
assumption is not supported by the released data: native children and the
default Workflow manager held active execution only in process memory, F258
task snapshots lack exact session ownership, and F269 owner-policy records have
no Actor schema marker that can change the behavior of already-shipped binaries.

**Decision**:

1. Runtime owns one durable Actor identity tree with separate Turn lifecycles,
   one scheduler, mailbox/event stream, and canonical collaboration tool
   vocabulary. Removed task registries and tool aliases do not remain as a
   compatibility authority.
2. Native, constructed, Workflow-owned, recursive, and external Turns share the
   root-derived concurrency limit and root-owned managed work budget.
   Capabilities are ceilings: descendants may narrow but never widen filesystem,
   tool, network, provider, or user-interaction authority.
3. A mailbox mutation is projected into execution only after durable commit.
   Actor history is reconstructed from durable prior Turns according to
   `fork_turns`. Root and non-root message delivery use the same committed
   mailbox boundary.
4. F269 operation receipts deduplicate transport retries. The Actor revision
   independently fences distinct stale mutations: a follow-up against an idle
   revision cannot silently join a Turn started by another operation.
5. Legacy migration requires an exact durable owner and session correlation.
   Process-local native/default-Workflow execution is not fabricated after
   restart. Existing F258 records without session ownership remain immutable
   backend history or orphan diagnostics; Runtime never guesses, reparents, or
   exposes them as reusable live actors.
6. Actor snapshots use schema version 1 and compare-and-swap persistence.
   F270-and-newer readers reject newer schemas without saving over them. Active
   Turns block daemon rollback/stop. Because new code cannot retroactively make
   old binaries understand a new marker, downgrade uses an offline whole-profile
   or whole-session backup restore under the owner fence, not a synthetic
   in-place checkpoint promise.

**Consequences**:

- The large deletion is acceptable only together with structural absence tests,
  replacement behavior tests, full Layer 1 verification, and the preregistered
  behavioral eval; deletion count alone is not evidence of safety.
- Recovery is deliberately conservative. Some orphaned legacy external records
  remain visible only in their original backend rather than being attached to a
  possibly wrong user session.
- Current binaries fail safely on future Actor schemas, but already-released old
  binaries still require operational owner fencing and backups during downgrade.
- Workflow retains its explicit product surface and deterministic protocol
  semantics while its Agent execution uses the shared Actor control plane.

**Rejected alternatives**: keeping both registries behind aliases, guessing
session ownership from parent/run names, converting process-local tasks into
synthetic failed actors, adding a second migration journal, claiming a
checkpoint that released F269 never wrote, or weakening compare-and-swap to
permit best-effort concurrent updates.

**Reconsideration gates**: automatic legacy attachment requires a released
durable record with exact session/owner correlation and at least three real
recovery cases. In-place cross-version downgrade requires a versioned owner
schema understood by both versions plus a tested reversible migration; backups
and active-turn fencing remain mandatory until then.

### ADR-055 addendum (2026-11-07): independent Actor Run settlement

An independent Run was marked `completed` before the Actor's canonical terminal
was committed, so a restart could observe a completed Run while the Actor was
still running. The five-second test wait in `64dab173a` hid this race and is not
a fix.

Run settlement is now an idempotent projection of the canonical Turn onto the
Run, driven by the Controller's internal `onEventCommitted` hook. The exact
binding (`_runtime.actor`: actor path, turn ID, created-at) is persisted with
the first Run state before dispatch. `environment.release` only captures the
executor's facts and never waits for its own terminal. Reconciliation runs at
startup and whenever owner death is observed later; it reads the persisted
Actor snapshot, repairs only the Run, and never re-executes. Writes are guarded
by owner and revision compare-and-swap. Exits without a terminal event settle
as unknown, a suspended generation keeps its short-circuit, and the Shell
cleanup barrier still applies. Legacy Runs without a binding are not corrected
automatically.

Rejected: a separate Host finalizer, which adds a second writer and a polling
loop, and longer production deadlines, which hide the race. Implemented in
`c68e7abc8`, `0c37a4eb7`, `031215c63`, `ef1af6fe9` and `918f526d0`; regression
entry points are listed in the
[Issue 322 regression guide](test-guides/ISSUE_322_v0.7.97_REGRESSION_GUIDE.md#2026-11-07-分阶段修复与最终验证入口).

---

## ADR-056: Runtime Owns Auto-Mode Permission Decisions and Host Capability Exposure

**Status**: Superseded in its permission-before-execution ordering by ADR-069
(originally accepted 2026-07-18). Runtime ownership of shared-daemon state and
typed host capability exposure remains current.

**Driver**: `v0.7.72` shared-daemon permission-chain correction and `v0.7.73`
public Runtime reliability closure

**Context**: Session settings could explicitly request
`permissionMode: 'auto'` with an LLM classifier, yet a static
`beforeToolExecute` hook could make the generic permission broker decide first.
That inverted ownership: ordinary tool calls became pending requests even when
the configured classifier would allow them, and the classifier's fallback
state was not reliably the state used on a later turn. The same boundary had
related correctness problems: path evidence could confuse quoted shell source
with an operand, `gitRoot` was treated as both safety boundary and working
directory, hosts without a plan-approval bridge could expose an unusable tool,
and large/raw permission previews were not a safe transport contract.

**Decision**:

1. For an auto-mode Runtime session, construct the LLM/rules guardrail in the
   Runtime and cache it by session while its effective provider/model,
   repository boundary, execution directory, classifier model, and timeout are
   unchanged. Do not delegate this ownership to a process-local REPL hook.
2. The required tool order is `guardrail -> permission bridge -> execute`.
   Only `escalate` creates a shared pending permission. `allow` executes under
   the ordinary tool/capability checks; `block` does not ask the user merely to
   override a classification error path.
3. An automatic LLM-to-rules fallback is durable session state. A subsequent
   run reuses the rules engine until settings intentionally select a fresh
   guardrail. A classifier configuration change invalidates the cache rather
   than silently reusing incompatible circuit-breaker or denial history.
4. `gitRoot` remains the validated session repository boundary. Relative
   operands resolve from the separately validated `executionCwd`; path analysis
   must not infer paths from quoted program or regexp source.
5. Permission transport uses a bounded, credential-redacted, valid JSON
   preview and includes the effective execution directory. Preview is a safe
   diagnostic projection, never the source of truth for tool input.
6. Tool scope is capability-derived. `exit_plan_mode` is included only when
   the current run provides `events.exitPlanMode`; absent host capability means
   absent model tool, not a call that fails after model selection.
7. The classifier API owns its own input boundary. The current action is
   projected separately; historical Runner messages are reduced to bounded
   user intent, tool calls, and normalized tool results. Missing classifier
   identity fails as recoverable configuration before provider/permission work,
   and omitting an Auto engine consistently means the LLM default for both
   preflight and guardrail ownership.
8. One exported typed resolver owns Auto config precedence. Session state also
   owns the speculative window, including `0`, and propagates it through the
   same persistence/mutation/cache/bootstrap path as engine/model/timeout.
9. `runtimeAutoModeGuardrail` v3 retains the v2 bounded-input, effective
   timeout/window-default, and diagnostics semantics, and adds Runtime-issued
   opaque exact grant suggestions plus concrete permission matchers. Capability
   requirements are monotonic minimums; v1 or v2 is replaced only through an
   idle fenced preflight.
10. Side-query diagnostics are fixed-field and prompt-free. They report only
    observed provider/model/elapsed/retry/first-output/stream facts and must not
    invent unavailable connect or provider-queue timings. Guardrail spans begin
    before the callback and end with its final verdict/error.

**Consequences**:

- Shared-daemon and inline sessions use the same auto permission decision owner
  and persist the same engine state across turns.
- SDK hosts gain explicit durable `autoModeClassifierModel`,
  `autoModeTimeoutMs`, and `autoModeSpeculativeWindowMs` session settings;
  daemon capability discovery advertises all keys and v3 behavior metadata.
- A permission UI remains responsible for an actual escalation, but no longer
  acts as an implicit classifier or sees avoidable pending requests.
- Host integrations can trust the preview as display-safe JSON while retaining
  the real typed tool input only in the owner execution path.
- Historical tool output can no longer make every subsequent permission check
  retransmit the full active session; the side-query deadline remains bounded
  rather than being raised to mask an unbounded input.
- Existing v1/v2 clients can use a v3 daemon, while clients that depend on the
  v3 exact-grant semantics can reject or safely upgrade v1/v2 without reusing
  the old chain.
- Timeout traces now measure the classification wait and expose actionable
  bounded diagnostics without disclosing the classifier request.

**Rejected alternatives**: keeping a static hook as the first auto decision,
recreating a classifier on every turn, allowing a broad raw-input preview,
using `gitRoot` as an implicit process cwd, parsing arbitrary quoted text as a
path, or exposing a no-op plan-exit compatibility tool.

**Reconsideration gates**: a separate permission decision owner requires at
least three concrete deployment forms that cannot share Runtime session state.
Any broadening of tool scope or preview content requires a distinct transport
security review and cross-host compatibility tests.

---

## ADR-057: Large Compaction Is an Always-On, Context-Scoped, Full-Coverage Transaction

**Status**: Accepted (2026-07-23)

**Context**: The SDK compact path could force a 100% threshold while the core
derived protected and rolling budgets from the full model context window. On a
one-million-token model, a 323k-token active context therefore protected about
200k and summarized only one 100k rolling chunk. Session-level event state and
monolithic Runtime observations then made the real provider input difficult to
distinguish from child-context or full-transcript size. ADR-050's capacity-only
default also conflicts with the now-explicit product policy that automatic
large compaction is always present and defaults to an earlier bounded trigger.

**Decision**:

1. Automatic large compaction cannot be disabled. `triggerPercent` defaults to
   75 and is clamped to 15-90. Optional `triggerTokens` is inactive when absent
   or zero; otherwise the smaller percentage/absolute/physical threshold wins.
2. Protect 20% of that effective trigger on atomic message boundaries, not 20%
   of the model's maximum window. Manual compact bypasses only the comparison,
   never the normalized policy.
3. A major compact is one transaction over the complete eligible prefix. The
   normal path performs one full-prefix summary; physical overflow alone uses
   independent raw chunks followed by one reduce. Serial rolling summary and
   partial canonical commits are prohibited.
4. Every genuine user query is owned by a canonical lineage ledger. A compact
   commit is invalid unless each query is still raw in the protected tail or
   rendered from that ledger. Tool-result wire messages and synthetic prompts
   are not user queries.
5. The normal summary call reuses the exact cache-affecting main-request prefix
   and appends a text-only ephemeral instruction. A synthetic user checkpoint,
   not an inline system message, represents compacted history.
   Summary reasoning is an explicit exception: manual and automatic compaction
   share `compaction.reasoning`, independent of main-turn effort. The default
   disables thinking where supported, otherwise uses the existing side-query
   low-effort resolver. Message/tool/system prefixes and routing affinity remain
   stable; cache hits still depend on provider behavior when reasoning changes.
6. The structured checkpoint is installed only by a successful major compact;
   v0.7.74 does not add a second background memory owner.
7. Token state, query ledger, checkpoint, generations, and canonical compact
   events are keyed by stable `contextId` with root/child lineage. Session-only
   and `scope: worker` attribution is insufficient.
8. Runtime observation carries a bounded transcript tail and revision-bound
   cursor. Full transcript recovery uses explicit pagination; no daemon message
   depends on a frame near the fixed 8 MiB transport limit.
9. A fallback rewrite is successful only when it strictly reduces tokens,
   restores physical request validity, and commits. Reference-only rewrites,
   unchanged/oversized candidates, failures, and stale revisions emit no
   successful compatibility callback and leave canonical history replayable.
10. Exact pre-compaction messages are transaction data. The root host reconciles
    them into lineage and durably commits them before old-island payload may be
    evicted from memory. Sidecar data is flushed before a slim main snapshot is
    published; failure preserves the last exact copy even when that temporarily
    costs more memory or duplicates main/sidecar entries.
11. Child compaction callbacks are observations, not authority to mutate root
    Session messages or lineage. Root mutation is fenced by `contextKind`, not
    inferred from a shared Session ID.
12. Exact detail recovery is one read plane over persisted lineage: deterministic
    revision-bound search returns stable entry citations, followed by bounded
    exact reads. It is separate from cross-task governed memory and adds no
    embeddings, vector database, background extractor, or automatic instruction
    reinjection.

**Consequences**:

- FEATURE_251/ADR-050 remains authoritative for lossless tool-output admission
  and micro-compaction but no longer defines the default trigger for major
  history compaction.
- Final post-compact tokens are component-accounted rather than targeted to an
  arbitrary number; the invariant is full eligible-prefix coverage.
- Cache-capable providers can preserve the main prefix cache, while providers
  without it retain identical correctness.
- SDK/UI clients can distinguish root active provider input, child contexts,
  full transcript recovery, and the last compact transition.
- A persistence failure can leave a larger live lineage, and a crash between
  sidecar flush and main replacement can leave duplicate physical copies. Both
  are preferred to deleting the only exact copy; stable entry IDs deduplicate
  the logical transcript.
- Root Agent and SDK hosts share the same persisted evidence and revision. Old
  transcript text is returned as low-authority historical evidence, while
  current instructions and verified current workspace state remain dominant.
- Older v0.7.x `enabled: false` inputs remain source-compatible but are ignored.

**Rejected alternatives**: protecting a fraction of the model maximum,
summarizing one arbitrary oldest chunk per trigger, repeated compact-until-low
loops, summary-of-summary query preservation, partial-progress commits,
session-only event ownership, silent transcript truncation, eviction before
durable acknowledgement, scanning raw JSONL with ordinary shell tools, and a
second semantic-memory/indexing subsystem.

**Reconsideration gates**: changing the 20% protection ratio, internal
checkpoint cadence, or all-query ledger guarantee requires a versioned eval and
a new ADR. Public knobs require three concrete independently useful host cases.

---

## ADR-058: Model Agent Wait Is Mailbox Control, Not Event Telemetry

**Status**: Accepted (2026-07-23)

**Driver**: `FEATURE_273`, post-FEATURE_270 coordination cost and reliability
review

**Context**: The unified Actor/Turn control plane exposed progress, terminal,
and mailbox activity through one model-visible wait shape. A parent could wake
and resample on every progress event even though progress was useful only to
UI/SDK telemetry. Terminal-only filtering reduced some churn but still coupled
the model tool to event cursors and made it easy to poll a second state channel.
At the same time, the process-local MessageQueue meant a completion committed to
the durable Actor snapshot could be absent after a crash before the parent
transcript acknowledged it. Replaying every unacknowledged historical mailbox
entry would have duplicated old completions after upgrade.

**Decision**:

1. Model `wait_agent` is a caller-scoped mailbox yield. Its only input is a
   bounded timeout. It ends for deliverable Agent mailbox evidence, root user
   input, interruption, or expiry and returns only a wake acknowledgement.
2. Actor progress stays on the Runtime event stream. SDK snapshot, replay, and
   sequence-based long-poll remain unchanged and may wake on progress; they are
   not exposed as model control selectors.
3. Safe-boundary delivery owns transcript authorship. Root prompts remain real
   user turns. Agent messages, completion envelopes, and system reminders are
   synthetic Runtime context. A system reminder may be delivered at a later
   boundary but cannot independently end a model wait.
4. `list_agents` owns tree-state inspection. `agent_output` owns a bounded read
   for a known Actor/Turn and must not be polled as a completion substitute.
5. Completion acknowledgement occurs only after the authoritative parent
   transcript/session message commits. Actor snapshots persist an explicit set
   of root completion turn IDs still awaiting that acknowledgement.
6. Initialization republishes only the explicit pending-delivery set. A legacy
   snapshot without the set infers no replay work from historical mail.
   Process-local queue projection deduplicates the same child turn ID, covering
   both a hard restart and a same-process Runtime registry rebuild.
7. Runner yield provenance crosses wrappers such as Goal lifecycle adapters so
   the next safe-boundary drain uses the correct priority without creating a
   second orchestration state machine.

**Consequences**:

- Long child waits consume elapsed time but no extra parent-model calls or
  tokens merely because progress is emitted.
- UI, tracing, SDK, and daemon consumers retain complete Actor progress and
  event replay without a capability-version change.
- The model receives authenticated completion content and structured task
  metadata once, after a wake acknowledgement, rather than receiving raw event
  batches inside tool output.
- Crash recovery may republish one explicitly pending root completion, while
  acknowledged and legacy historical completions remain quiet.
- Coordination guidance must distinguish inspection (`list_agents`), mailbox
  waiting (`wait_agent`), telemetry (`runtime.agents.events/wait`), and targeted
  output (`agent_output` / `runtime.agents.output`).

**Rejected alternatives**: progress-triggered model wake, terminal-event
selectors in the model schema, polling `agent_output`, consuming mailbox content
inside the wait handler, acknowledging completion before transcript persistence,
replaying all unacknowledged historical mail, or adding a second durable task
registry beside the Actor tree.

**Reconsideration gates**: adding a new model wake source requires concrete
evidence that it carries action-critical information unavailable through the
mailbox and a cost/behavior eval showing it does not recreate progress-driven
resampling. Broader replay requires a versioned durable delivery marker written
by the older producer; absence of that marker remains non-replayable.

---

## ADR-059: Memory Intervention Reuses the Governed Plane and Awaits Sparse Events

**Status**: Accepted (2026-07-25)

**Driver**: `FEATURE_275`, adversarial review of arXiv:2607.08716 and
FEATURE_260's production recall timing

**Context**: Long-horizon agents can retain a relevant fact yet fail to let it
shape the next action. FEATURE_260 introduced a thin Memory Agent, but its
semantic prefetch became usable only if a later recall repeated the same
decision key after the asynchronous selector completed. The coding loop usually
advances its revision or observation sequence, so a valid result could miss its
decision. Directly copying the paper's mutable private status/knowledge/
procedure bank would also create a second memory authority beside F228 and
bypass KodaX scope, lifecycle, approval, and provenance work.

**Decision**:

1. F228 remains the only durable memory authority. F275 introduces no second
   bank, vector index, sidecar store, or free-form status persistence.
2. Current objective and open todos are read-only candidates rebuilt from
   authoritative run state. Recent observations are session-local; durable
   candidates come from a fresh F228 pack at intervention time.
3. Automatic semantic intervention occurs only after tool failure,
   verification failure, or a durably committed context compaction. It is
   awaited before the affected Action-LLM request.
4. The runtime makes no selector call by default. An in-process host may inject
   `memoryRecallRunner`; daemon DTOs reject the function binding.
5. The selector receives a closed, prompt-safe candidate set and may return
   only exact offered IDs. Deterministic exact pins remain authoritative.
   Malformed/fuzzy/unknown output, timeout, provider error, cancellation, or
   state revision change fails silent.
6. Central claim safety runs before selection and before prompt rendering.
   Private/sensitive observations are excluded. Suspicious tool text is
   represented by a neutral evidence reference rather than copied prose.
7. Trace receipts distinguish offered candidate identity, selected candidate
   identity, and evidence actually exposed. Exposure is not causality.
8. Semantic selector quality and end-task effect remain experimental until a
   preregistered candidate/selector/action evaluation passes. Architecture
   integrity alone cannot justify a “better than the paper” claim.

**Consequences**:

- A memory decision can affect the intended next action instead of arriving as
  dead prefetch.
- The only extra latency is on sparse registered events and only when a host
  explicitly supplies a selector.
- KodaX preserves stronger governance and package independence, but makes no
  unmeasured task-effect superiority claim.
- Compaction becomes an intervention trigger only after commit, avoiding a
  reminder that is erased by the same compaction wave.
- A selector outage or malformed response removes optional semantic recall
  without blocking the coding run.

**Rejected alternatives**: fixed-interval calls, every-step calls, asynchronous
same-key prefetch, a paper-shaped second mutable bank, LLM extraction of every
trajectory fact, free-form advisor output, fuzzy tool matching, main-provider
implicit reuse, pre-compaction injection, or declaring success from routing
metrics alone.

**Reconsideration gates**: making semantic selection default-on requires frozen
task-effect evidence with zero privacy/unknown-ID violations, no registered
case regression, and a positive paired confidence interval. Adding a durable
execution-state bank requires three concrete cases F228 projections cannot
serve plus a new authority/lifecycle ADR.

---

## ADR-060: Auto Permission Degradation Preserves Intent and Does Not Change Engines

**Status**: Superseded by ADR-069 for v0.7.96-alpha.4 (originally accepted
2026-07-29)

**Driver**: `FEATURE_277`, v0.7.78 intent-aligned Auto Mode correction

> Historical decision only. ADR-069 removes Auto[RULES], moves containment
> before host authorization, and replaces the call-local Edits fallback with a
> fail-closed Auto reviewer boundary.

**Context**: ADR-056 correctly moved Auto Mode permission ownership into the
Runtime, but its automatic, durable LLM-to-rules fallback conflated classifier
availability with user intent. A transient classifier failure could therefore
replace the user's selected policy engine and make later calls obey a different
policy. Sandbox readiness was also at risk of becoming an authorization
shortcut even though containment and permission answer different questions.

**Decision**:

1. This ADR supersedes only ADR-056 Decision 3 and its claims that automatic
   fallback persists or reuses the Rules engine. ADR-056's Runtime ownership,
   ordering, bounded input, permission transport, and exact-grant decisions
   remain in force.
2. Precisely modeled safe operations use a deterministic pre-classifier
   decision. All remaining Auto[LLM] calls use the configured classifier.
3. Classifier timeout, provider failure, or invalid output is retried once.
   A second infrastructure failure applies the call-local Accept-edits
   boundary; it does not mutate, cache, or persist an engine change.
4. Rules is an explicit, persisted user selection. Neither classifier failure,
   permission timeout, nor sandbox availability may select it implicitly.
5. Permission is decided before optional ASRT containment. A sandbox may
   contain an admitted operation, but readiness, failure, or fallback cannot
   authorize it or cause a second classifier/approval pass.
6. `runtimeAutoModeGuardrail` v4 identifies this contract. Its metadata must
   report that fallback does not persist the engine, and v0.7.78 clients that
   depend on this invariant require v4 rather than accepting a v3 daemon.

**2026-08-03 Auto[LLM] decision-semantics addendum**:

7. Auto[LLM] is an automatic reviewer whose default verdict is `allow`; it is
   not a mechanism for requiring the root user to authorize each concrete
   command. An operational classifier may return `ask` only when supplied
   facts establish one of two hazards: (a) a read from a concrete store/path
   known to hold keys, tokens, passwords, or credentials, or a concrete KodaX
   credential/permission/trust configuration mutation whose target controls
   authorization; or (b) direct destruction/formatting of critical system data
   or devices, or direct essential-resource exhaustion, that can destabilize
   the operating system or make unrelated installed software unavailable.
8. Ordinary project edits, deletes, moves, copies, and Git mutations including
   stash, plus normal global dependency install/uninstall/upgrade/reinstall,
   are not approval reasons by category. Command complexity, incomplete
   analysis, general uncertainty, network or privilege syntax, task-scope
   mismatch, and lack of command-by-command authorization are also
   insufficient by themselves.
9. Static analysis has two roles in Auto[LLM]: deterministic fast admission
   where safety is fully modeled, and bounded facts for the classifier. It
   must not add a second approval standard. Historical ADR-025 Tier 0 matches
   are therefore classifier facts in Auto[LLM], while explicit Auto[Rules]
   retains the legacy deterministic gate. This supersedes ADR-025 only for the
   Auto[LLM] decision owner.
10. A valid classifier `decision=allow|ask` remains the final verdict. Hazard,
    reason, rules, and static signals are explanatory evidence and cannot
    override it. Decision-contract or provider failure remains governed by
    Decision 3's bounded retry and call-local Accept-edits fallback; incomplete
    analysis is not itself an `ask` verdict.
11. A user's rejection of an `ask` cancels only that tool-call attempt and must
    return explicit safer-alternative guidance to the main agent. It does not
    create a persistent path, command-prefix, or task denial. Any revised call
    is reviewed normally and the classifier's new decision remains final.

**Consequences**:

- A classifier outage can narrow one call to Accept-edits behavior without
  silently changing the user's policy for the current or later Session.
- A functioning classifier asks only for the two concrete hazard classes;
  ordinary work is automatically reviewed and admitted without transferring
  judgment back to the user.
- Runtime, daemon, REPL, and SDK hosts share one explicit engine owner and one
  capability boundary.
- ASRT remains independently usable through the sandbox SDK and never becomes
  an Auto Mode correctness prerequisite.
- v3 daemons remain attachable only to clients that do not require the v4
  invariant; an auto-starting v0.7.78 client upgrades or rejects them through
  the existing idle-fenced capability negotiation.

**Rejected alternatives**: durable or call-local implicit Rules selection,
using sandbox readiness as permission evidence, repeating permission after a
containment fallback, removing classifier retry, or advertising v4 while
retaining v3 fallback metadata.

**Reconsideration gates**: any automatic engine transition requires explicit
user-facing semantics, a separately versioned capability, and evidence that it
cannot broaden authority after infrastructure failure. Moving containment
above permission requires a threat-model update and cross-platform proof that
containment state cannot act as authorization.

---

## ADR-061: Runtime Event Order Belongs to the Session

**Status**: Accepted (2026-08-08)

**Driver**: `FEATURE_291`, concurrent SDK/CLI Sessions sharing one Runtime home

**Context**: Runtime events were persisted per Run but numbered through one
Runtime-home sequence and lock. The total order had no consumer-level meaning:
observations, recovery, permissions, and A2A all operate on a Session or Run.
It did, however, couple unrelated processes and allowed one stale lock to fail
another Session.

**Decision**:

1. A Session journal is the sole event-order authority. Public Run replay is
   bound to its owning Session; internal diagnostics may merge managed-child
   Session events by timestamp without claiming a resumable aggregate order.
   Different Sessions are intentionally incomparable.
2. The resumable cursor is `{ sessionId, journalEpoch, seq }`. The epoch fences
   replacement/reinitialization; a bare sequence is insufficient.
3. Public event access must identify a Session or Run. Run-scoped replay first
   resolves its Session and validates the cursor and any supplied Session.
4. Storage retains per-Run event bodies but moves sequence state and locking to
   an encoded per-Session directory. No Runtime-global allocator remains.
5. Legacy global journals are retained as audit artifacts but never merged into
   new live Session replay. Migration starts a fresh journal explicitly.
6. Daemons advertise `sessionEventJournal:1`; incompatible daemons fail
   capability negotiation.
7. Each A2A Task stores its full Runtime Session cursor. Tasks in one
   principal's context share one Runtime Session; ADR-077 amends the original
   one Session per Task. A2A projects semantic task lifecycle only, not
   high-frequency Runtime telemetry.
8. Failure latches, pending batches, retention watermarks, and replacement
   epochs are Session-scoped. A failed Session cannot block another Session;
   deleting and recreating an ID starts a fresh epoch, and legacy watermarks
   without an epoch are ignored.
9. Each Run durably indexes every `{ sessionId, journalEpoch }` that has written
   to it. Retention-watermark corruption can therefore fail closed for a fully
   trimmed managed-child journal without blocking Sessions a valid index proves
   unrelated. A missing or corrupt index cannot prove non-membership and fails
   closed during migration instead of silently skipping lost events.

**Consequences**: independent Sessions no longer contend or share a failure
domain. Same-Session writers still serialize, and SDK consumers must migrate
unscoped/numeric replay code. Cross-Session aggregation, when a host wants it,
is a UI merge by timestamp/arrival and is not presented as durable causal
order.

**Rejected alternatives**: retaining the global sequence with a more tolerant
lock, allocating process-sized global ranges, treating Run as the journal
authority, or accepting numeric cursors during a compatibility window. Each
either preserves the wrong coupling or loses Session-wide recovery/epoch
validation.

---

## ADR-062: Provider Output Replacement Is an SDK-Owned Segment Projection

**Status**: Accepted (2026-08-17)

**Driver**: streamed provider fallback, max-token continuation, and shared
Runtime consumers that must render the same effective assistant response

**Context**: a provider call can stream a partial response and then be replaced
by a retry, fallback, or output-budget escalation. A continuation, however,
must append. Accumulating every delta by Run preserves audit facts but mixes an
abandoned physical request into the live response. Re-appending a provider's
cumulative `getFullResponse()` at recovery boundaries also duplicates text that
the stream already delivered. Attempt numbers cannot distinguish all cases
because a fallback or escalation may reuse an attempt number.

**Decision**:

1. Every physical provider request starts one output segment with a logical
   `responseId`, unique `providerRequestId`, and `mode: append | replace`.
2. `responseId` is the logical reply boundary. A new value starts a fresh live
   projection. `providerRequestId` attributes deltas to exactly one physical
   request and rejects late deltas from an abandoned request. `mode` preserves
   prior segments for a continuation or removes only the current failed segment
   for replacement.
3. SA and managed-Agent execution emit the same contract for initial calls,
   retries, provider fallback, non-stream fallback, max-token escalation, and
   continuation. The CLI and every SDK host consume the projection instead of
   inventing recovery text.
4. Runtime journals retain all segment-start and delta facts in Session order.
   `sessions.observe()` exposes the effective per-Run segment projection in its
   live snapshot. Canonical conversation history remains the terminal durable
   authority.
5. Daemons advertise `liveOutputSegments:1`. Auto-starting SDK clients use the
   authenticated health probe to gate capabilities before attaching the real
   embedder identity. An incompatible owner is contacted only with an ephemeral
   upgrade identity, then may be replaced through the durable exit-settlement
   ticket and its owner/process-start identity, management revision, idle-work,
   client-count, process-exit, shutdown-outcome, and cleanup fences. A daemon
   used by another client or carrying governed work is never stopped.
   Attach-only clients fail closed.
6. Updated hosts do not retain a checkpoint/text-replay execution fallback or
   protocol downgrade. Historical data may be migrated, but legacy `uiHistory`
   without stable source/request identity cannot be losslessly deduplicated by
   text equality.

**2026-09-20 clarification — output ownership**: The streaming callback and
the completed provider result represent stages of one assistant message, not
two independently displayable bodies. Each newly generated assistant message
carries an `outputId` from generation through canonical persistence. This is
distinct from the user turn and the physical provider request. SA outer-loop
continuations create the next message; AMA adapter-internal continuations remain
part of the current message. Existing response/turn identifiers keep their meaning.
Canonical persistence completes the same output. The Host retires its draft and
serves canonical content from both the view and item reads. Display checkpoints
retain independent notices and uncommitted partial output; a canonical mirror
must not become another authoritative UI-only message. New identified output
never relies on text equality to infer existence or ownership. Legacy data
without provenance remains explicitly limited. Stream end is not a durable
commit receipt. No event journal or separate output registry is introduced.
Ordinary text transformations preserve whitespace and have the same semantics
across streaming and final content. Control notices use their own existing
channel. Append-only consumers distinguish append from revision of the same
item; a bounded suffix alone is insufficient evidence of an unchanged prefix.

**Consequences**: raw audit truth and effective live truth are both preserved;
fallback and continuation no longer require UI heuristics. KodaX CLI, Runtime,
and Space converge on one projection after streaming, reconnect, or snapshot
hydration. Old polluted UI caches remain an explicit historical limitation.

**Rejected alternatives**: cumulative text per Run, attempt-number-only
replacement, provider-recovery checkpoint replay in each host, content-based
deduplication, daemon protocol downgrade, or stopping an incompatible daemon
without proving both ownership and quiescence.

---

## ADR-063: Complete Runtime Exit Is an SDK-Owned Durable Transaction

**Status**: Accepted (2026-08-17)

**Current client-exit amendment (2026-10-26)**: the old generic exit-settlement
ticket described below remains retired. Current client-scoped exit recovery
adds a read-only `recovery` assessment to existing receipts, separating unknown
past execution/cleanup acknowledgements from safe startup now. `ready` requires
verified client cleanup on the same live, unrequested-to-stop Host, or exact
old process/containment exit plus a matching successful shutdown outcome.
Unknown memory work is retained as unknown. Active processes, failed resource
cleanup, missing outcomes or exact identities remain pending/blocked with a
bounded next action. Late receipt writes are re-read even at the same timestamp;
evidence cannot be transferred across owner generations. Referenced outcomes
survive the ordinary retention window. Historical exit replays never invoke
cleanup/stop or install an admission fence on a replacement. Original receipts
are not rewritten or deleted by verification, and no retry-count promotion is
allowed. [Client/Space recovery contract](SPACE_SDK_SEAMS.md#客户端退出与恢复)
defines the current surface and supersedes the historical mechanism below.

**Driver**: a host crash can occur after Runtime stop acceptance but before
containment and owner cleanup are durably understood

**Decision**: `settleKodaXRuntimeExit()` writes an exact-owner settlement ticket
before stop, binds it to daemon/process-start and platform boot identities, and
uses the existing owner-policy fence for the cooperative stop. A `clean` result
requires verified orderly shutdown; a `recovered` result may repair only
identity-scoped Windows process/Job/ACL residue or, after a boot change, exact
POSIX owner/state/policy residue. Missing, foreign, corrupt, active, reused, or
same-boot unverifiable evidence returns `blocked` with a bounded next action.

**Consequences**: host applications no longer duplicate Runtime lifecycle and
sandbox recovery protocols. Settlement is resumable and idempotent, but it is
not a general process-kill, ACL-delete, or forced recovery API. Existing
shutdown outcomes remain immutable audit facts and npm consumers can opt into
the local `runtimeExitSettlement:1` capability.

**Rejected alternatives**: caching a PID/PGID, deleting markers by path,
force-stopping a replacement owner, treating daemon exit alone as containment
proof, or letting each host invent a timeout/replay policy.

---

## ADR-064: Runtime Owns Bounded Interactions and Stale Session Tail Recovery

**Status**: Accepted (2026-08-17)

**Amendment (2026-10-25)**: ordinary AskUser requests wait indefinitely by
default and permit explicit skip. There is no required-answer constraint or
model-controlled `required` flag. This replaces the five-minute ordinary-question
deadline and automatic default selection. `userInputTimeoutMs` defaults to 0
(no deadline); a positive Host value enables a deadline for ordinary questions.
Skip and timeout return `{ unanswered: true, reason: 'timeout' | 'skipped' | 'non_interactive' }`, which
`ask_user_question` forwards as a normal JSON tool result. Suggested defaults
remain presentation hints. Runtime owns settlement and optional `expiresAt`;
clients display pending requests and respond by exact request ID. Disconnect,
unsubscription, and page refresh do not cancel questions. The first valid
settlement wins and late replies cannot affect another request. Dismissing a
question (including legacy `cancel`, `userInputs.dismiss`, or an undefined host
input result) means skipped; only explicit Run/Session Stop interrupts execution.
Non-interactive clients explicitly skip with reason `non_interactive`, preserving
why no answer was supplied instead of presenting it as a user cancellation.
Only the Host may originate timeout; MCP maps no answer to its protocol `cancel`.
Permission rejection and timeout policies are unchanged. This amends the bounded-AskUser
and validated-default clauses below; the remaining decision still applies.

**Amendment (2026-11-23)**: the permission default goes from five to thirty
minutes, so a remote user who steps away does not lose the step. Timeout still
rejects the one call and the model carries on; the Run does not fail.
`permissionTimeoutMs: 0` still disables the timer. Ordinary AskUser requests are
unchanged and still wait indefinitely by default.

**Driver**: a host prompt or permission dialog can outlive the authoritative
Runtime request, while an interactive host can race a prepared Session append
with another durable writer and either hang or lose the newest tail.

**Decision**: Runtime creates one owner AbortSignal for each AskUser,
permission, and MCP elicitation lifecycle, validates independent timeout
options before embedded/Worker/daemon startup, and accepts a default answer only
when it is valid for the request. SDK permission UI must resolve through
`handleRuntimePermissionRequest()` so timeout, cancellation, or a competing
response wins over a late callback. Interactive persistence may use a prepared
tail for the bounded fast path, but a `data_changed` conflict must reload and
merge through the authoritative full delta path; background write failures are
diagnostics rather than swallowed state.

**Consequences**: UI hosts can close prompts deterministically and configure
`userInputTimeoutMs` separately from `permissionTimeoutMs`. A stale prepared
boundary cannot silently drop new session state, and a persistence failure is
observable without changing shell or sandbox fail-closed policy.

**Rejected alternatives**: unbounded host callbacks, trusting late dialog
answers, accepting arbitrary defaults, retrying a stale tail unchanged, or
silently ignoring background persistence errors.

## ADR-065: Windows Sandbox Migrates to Token-Carried Capability Scoping over an Append-Only ACL Substrate

**Status**: Superseded in part by ADR-066 (2026-08-25). The capability-SID
permission economics remain accepted; the ASRT-session execution substrate,
dual-mode rollout, and read-confinement assumptions below are replaced by the
Windows v2 backend and atomic cutover in ADR-066.

**Driver**: the Windows sandbox runs every sandboxed process as one shared
machine account (`srt-sandbox`). Effective permission is therefore the
account's path-ACL state, so every policy change must grant and revoke ACLs,
half-applied state is unsafe, and the account needs a single-writer discipline
during ACL mutations. That discipline — owner admission, exclusive fences,
poison tickets, recovery loops — is correct engineering under the model, but it
is also a standing availability liability: Issues 301-304 (and the B:\
resolution failure in 303) all trace to coordination state interacting with
long-lived commands or broken installations, not to containment itself. A
cross-codebase study of Codex (codex-rs, `C:\Works\PubProj\codex`, two
research passes with file:line evidence) demonstrated a model where permission
lives in each process's restricted token (per-writable-root capability SIDs)
and on-disk ACLs are append-only and therefore inert when stale. Under that
model there is no teardown, no single writer, no owner exclusivity, and no
class of "pending cleanup blocks admission" failures — the class that produced
304. The same study verified four discipline holes in Codex's implementation
(unlocked read-modify-write on `cap_sid` with silent regeneration, torn-write
hard failure on `deny_read_acl_state.json` requiring human deletion, no
teardown or GC for granted ACEs, and unreaped background processes); KodaX
will not copy those.

**Decision**: migrate the Windows backend to Codex-shaped permission economics
— token-carried capability scoping over an append-only, idempotent ACL
substrate — while keeping KodaX's crash discipline (atomic, versioned state
writes; durable recovery; fail-closed admission with structured reasons) and
KodaX's stricter text-mutation safety (same-path FIFO, file-identity checks,
revision CAS). Concretely:

1. **Capability issuance**: one stable capability SID per (workspace root,
   write-root) pair, persisted under KODAX_HOME with atomic
   temporary-file-plus-rename writes and a versioned format; concurrent
   writers merge by re-reading and re-appending, never last-writer-wins.
2. **Token construction** (srt-win, vendored source in-tree): sandboxed
   processes launch with a `WRITE_RESTRICTED` token whose restricting-SID set
   contains exactly the capability SIDs of the current policy's writable
   roots.
   Stale ACEs on disk name SIDs no live token carries, so old grants are
   inert by construction.
3. **Append-only ACL substrate**: grants become idempotent
   `ensure_allow_write_aces`-style operations (single-call atomic, safe to
   repeat, safe after crash); revocation-by-removal is retired in favor of
   token scoping plus a bounded reconcile sweep for deny-read entries, which
   keeps its explicit revoke path.
4. **Owner exclusivity retires**: with no mutating teardown there is no
   single-writer invariant to enforce. The pending-reset admission gate, ACL
   owner markers, poison tickets, and the standalone keyless-owner
   precondition reduce to (a) capability-file locking, (b) the deny-read
   reconciler's short machine-global transaction, and (c) process containment
   (Job objects) — which remain.
5. **Session model stays**: this clause is superseded by ADR-066. ASRT remains
   the Windows network-session provider, but it is no longer the filesystem or
   process-execution authority.

**Migration phases** (each independently shippable, each with a rollback):

- **P0 — substrate parity (no behavior change)**: reorganize srt-win ACL
  helpers into idempotent ensure/reconcile primitives with atomic state
  writes; add capability-SID issuance alongside the existing grant/revoke
  flow without using it for enforcement. *Accept*: existing suites green;
  capability file survives kill -9 mid-write; repeated ensure converges.
- **P1 — dual-mode tokens**: restricted tokens carry capability SIDs while
  the account ACLs remain authoritative; doctor reports mode `dual`.
  *Accept*: sandboxed commands succeed with an empty-permission account if
  and only if the policy grants nothing (proves scoping works); deny-read
  reconciler still enforced; rollback = config flag back to `acl`.
- **P2 — append-only enforcement**: stop revoking allow-ACEs on session
  teardown; permission is token-scoped. Remove owner exclusivity and the
  pending-reset gate; standalone admission loses its keyless-owner
  precondition. *Accept*: the Issue-304 acceptance tests pass by
  construction (no coordination state to race); cross-policy concurrent
  bootstraps succeed; crash-injection suite (kill during ensure, during
  token construction, during reconcile) leaves inert or absent state, never
  over-permissioned state.
- **P3 — residue GC and teardown of the old protocol**: a bounded sweep
  collects orphaned capability SIDs' ACEs (bounded per-run quota, best
  effort); the poison/recovery machinery is retained only for deny-read
  reconciliation and process containment. *Accept*: steady-state ACL count
  is bounded on a long-lived machine; uninstall removes account, filters,
  and ACEs.

**Security review gates** (P1 and P2 mandatory): token construction must be
proven unable to widen a policy (the enabling-SID set is derived only from
the policy's declared roots, never from on-disk ACEs); a corrupted capability
file must fail closed into re-issuance with fresh SIDs and a diagnostic (the
opposite of Codex's silent regeneration); reconcile transactions stay
machine-global and short.

**Consequences**: the 303/304 failure class is eliminated structurally rather
than patched; cross-policy cold-start windows close; the coordination surface
that Issues 291/295/297/299 hardened shrinks to file locks plus the reconcile
transaction. Cost: a vendored-Rust protocol change with a two-release
dual-mode window, plus a one-time on-disk migration for existing installs
(detected at doctor time; old account state is forward-compatible because
P1/P2 only add). The maintainer's efficiency-first principle is served on both
ends: fewer availability failures, and no new restrictions — enforcement
narrows to what each process's token says.

**Rejected alternatives**: keeping the single-account teardown model and
patching coordination indefinitely (accepted through v0.7.96; each new
long-lived-command shape risks a new 304); copying Codex wholesale including
its state-file discipline (rejected: torn-write human-intervention failures
and silent orphaning violate KodaX's crash-recovery bar); adopting
owner-join/shared-owner protocols inside the current model (rejected: highest
risk per the Issue-304 red team, and discarded by P2 anyway); removing the
session layer (rejected: sessions amortize setup and carry the concurrent
text/shell overlap that v0.7.94 delivered).

**Evidence base**: Codex mechanism research (2026-08-24/25, two passes:
manager.rs seatbelt/bwrap/restricted-token model, cap.rs capability SIDs,
token.rs/spawn_prep.rs restricted-token construction, deny_read_state.rs
reconciler, job.rs preserve_descendants; four documented holes as above);
Issue-304 three-way design review (implementation feasibility, safety red
team, codex cross-check) in this repository's session records.

## ADR-066: Trusted Text Transactions and a Native Windows Shell Sandbox Are Separate Authorities

**Status**: Accepted and shipped in v0.7.96-alpha.1 (revised 2026-08-27).

**Driver**: the production `write` failure in session
`20260825_215704_r8107f13f0eec3` exposed two concerns that the legacy design
incorrectly joined. ASRT `0.0.65` through `0.0.73` consumes its runner stdin as
control data and does not forward KodaX's text payload, while the shared
workspace-session ACL lifecycle lets shell setup, cleanup, owner and poison
state block direct text operations. Fixing only stdin would preserve the
second failure class. A fresh review of Claude Code's trusted FileWrite/Edit
boundary and Codex's native Windows process sandbox showed that these are two
different authorities and should have disjoint production call graphs.

**Decision**: text authority is split from shell containment on every desktop
platform; Windows v2 additionally replaces the legacy Windows shell backend.

1. **Trusted text transaction**: `write`, `edit`, `multi_edit`,
   `insert_after_anchor`, and `undo` execute in the trusted KodaX Runtime.
   They never enter ASRT, a workspace session, the shell runner, or a sandbox
   text helper. Text mutation is constrained by host policy and final resource
   identity; it is not described as OS-token sandbox enforcement.
   KodaX's root and `/coding` `runKodaX`, `startKodaX`, `runManagedTask`,
   `createKodaXTaskRunner`, `createDefaultCodingAgent`, `KodaXClient`, and `Client`
   entries bind this authority when the embedder did not supply one. Their
   root closure reads the live linked-worktree registry for each transaction;
   the CLI uses the same entry. Runtime-owned Runs continue to replace any
   caller host with their authenticated workspace registry.
2. **Cross-platform in-process filesystem primitive**: strict platform path
   and commit guarantees are provided by a narrow native binding loaded into
   the trusted Runtime on Windows, Linux, and macOS. The transaction itself
   starts no process, uses no command IPC, and has no dependency on
   sandbox setup, runner health, owner, cleanup, reset, or poison state. The
   binding exposes only no-follow handle walking, namespace/resource
   identity, a process-owned kernel lock, flush, and atomic replace. Windows
   uses a host-SID private kernel namespace; Unix uses `openat(O_NOFOLLOW)`, a
   UID-private lock inode below a fixed per-UID system coordination root, kernel
   `flock`, `fsync`, rename, and parent `fsync`. The atomic replace is the
   linearization point: no fallible Windows operation follows it, while a Unix
   parent-`fsync` or failed escape rollback returns a receipt-bearing
   `committed_uncertain` result that requires a reread and forbids blind retry.
   File presence is never
   ownership state. TypeScript remains
   responsible for permission policy, content
   transformation, revision CAS, backups, receipts, and structured errors.
3. **Final-resource authorization**: local lexical input is screened before
   filesystem access. Windows UNC/device namespaces, ADS, drive-relative
   paths, DOS device aliases and trailing dot/space fail closed; Unix rejects
   non-local and symlinked resolution. Unsupported remote filesystems fail
   closed everywhere. A host-owned capability binds an authorized root to a canonical
   handle identity. Every existing component below it is
   opened without following reparse points or symlinks; the final resource identity and
   sensitive-directory classification are authorized again inside the lock.
   Initial v2 rejects links, Windows junctions/other reparse points and multi-link
   targets rather than silently following them.
4. **Per-slot transaction and CAS**: one short cross-Runtime kernel lock covers
   one stable canonical namespace slot, not a process lifetime. Windows uses
   its volume identity plus an NT-native normalized path. Unix uses the local
   device plus canonical absolute namespace path; the slot is identical while
   missing, after parent creation, while present, and after atomic replacement.
   Device/inode/content identity belongs to the revision, not the lock key.
   Linux case-insensitive filesystems, ZFS datasets with unproven case/
   normalization semantics, and per-directory casefold are rejected until a
   filesystem-native key is available; macOS uses canonical Unicode
   case folding for its volume semantics. This coalesces every caller based on
   one observed revision while allowing distinct case-sensitive Unix files to
   remain parallel. The Windows lock is
   only an OS handle; Unix retains an inert private inode that carries no owner
   record. Process death releases ownership automatically and leaves no
   recovery ticket or persistent-owner state. Inside the lock KodaX reopens the parent/target,
   revalidates identity and policy, rereads content and revision, applies CAS
   to the candidate bytes computed by the trusted TypeScript tool, writes an
   exclusive same-directory temp file, flushes it, and atomically replaces or
   creates the target. Windows first holds a delete/write reservation across
   the locked final reread, CAS, and POSIX-semantics rename: compatible readers
   can retain a complete old handle while no incompatible reader or new writer
   enters the commit window. There is no
   in-place fallback. Diff rendering, LSP work, and presentation occur after
   releasing the lock.
5. **Conflict contract**: two KodaX text transactions based on the same
   revision produce one commit and one structured stale conflict; different
   canonical slots do not wait for one another. An arbitrary shell does not
   participate in this lock. A shell change observed by the locked final reread
   is a conflict, and an incompatible writer handle at that reread is
   contended. Windows' final reservation excludes a new writer after that
   reread; on Unix an uncooperative write, replace, or rename after it remains
   an ordinary OS race. Documentation must not claim that KodaX
   serializes arbitrary shell filesystem activity.
6. **Undo receipt**: a backup records canonical slot identity, pre-image and
   post-commit revision. Undo restores only when the current revision still
   equals that post-commit revision; otherwise it returns stale instead of
   overwriting a user or shell change. If Undo itself returns
   `committed_uncertain`, the retained backup is rebound to the observed
   post-commit revision so a later Undo remains CAS-checked. New-file
   uncertainty carries `pre_state: missing` in the error receipt but does not
   synthesize a legacy delete-style Undo entry.
7. **Native shell protocol**: shell/process execution uses a separate
   KodaX-owned host/runner protocol with bounded `Spawn`, `Ready`, `Stdin`,
   `CloseStdin`, `Stdout`, `Stderr`, `Exit`, `Error`, and `Terminate` frames.
   Target EOF is explicit and exactly once but does not close the control
   stream. Slow consumers impose backpressure; early stdin close retires only
   that stream. Cancellation and timeout send `Terminate`, then wait for the
   runner to drain the complete Job before returning the original stop reason.
   Control and events use two nonce-bound, account-ACL-protected pipes with
    opposite protocol directions whose peer PID must match; termination additionally requires a validated host-only,
    nonce-bound terminal record rather than trusting a process exit code. Request
    and terminal state is created below a no-reparse directory with an exact
    protected host/SYSTEM-only DACL. Both the SDK policy boundary and native host
    reject allow roots overlapping that directory in either direction, and
    deny roots at or below it, before ACL authorization or target creation.
    Ancestor denies remain permitted because the child DACL is protected.
    Doctor only verifies this state; explicit setup may create or repair a
    no-reparse, host-owned direct child after the sandbox SID is idle. Repair
    retires only expired dead-PID request records or dead-owner terminal records
    that already prove Job drainage. Live/unexpired/malformed/unknown records and
    ACL-recovery receipts remain fail-closed.
    The process-level ASRT broker starts the verified native shell artifact in
    a liveness-controller mode under the trusted host token. That controller
    creates its named pipe with a protected DACL containing exactly Host and
    SYSTEM full-control ACEs, rejects remote clients, verifies owner/DACL before
    readiness, and keeps multiple pending instances for concurrent hosts. The
    broker authenticates the advertised pipe PID against the spawned controller;
    each host authenticates the actual pipe server PID. The controller monitors
    both broker process identity and broker stdin, while the broker observes the
    controller's exact exit and bounded stderr. Loss on either side closes all
    controller handles and makes active Jobs fail closed; a later command
    creates a fresh broker instead of inheriting stale controller state.
8. **Containment before execution**: the restricted runner creates the shell
   target suspended with an explicit handle list and creation-time assignment
   to a no-breakaway, kill-on-close Job. It reports `Ready` only after proving
   Job membership and resumes afterward. Any failure or control-channel loss
   terminates the Job; KodaX never races an already-running PID with a later
   PowerShell containment probe.
   The trusted host also creates a nonce-bound private desktop whose access
   requires both the shared sandbox group and the exact policy capability;
   another policy's restricted target cannot open it. The target's
   `lpDesktop` references it so restricted-token loader initialization works
   without exposing the interactive desktop. The host sets inherited error
   mode before ASRT launch and runner code sets it again; final-target faults
   remain structured with their actual exit code and stderr. The
   ASRT-created trusted runner itself starts before KodaX can assign a Job;
   its pre-main boundary remains ASRT's dedicated account plus authenticated
   host teardown, matching the current Codex elevated-runner residual. Only the
   untrusted final target has creation-time KodaX Job containment.
9. **Shell permission and network split**: ASRT supplies only its network
   proxy, WFP, CA and dedicated account. The KodaX runner supplies a
   `WRITE_RESTRICTED` token whose restricting set carries one ephemeral full-
   policy capability, stable write filesystem-clause capabilities, and
   the dedicated primary account, per-launch logon, and Everyone SIDs for
   Windows subprocess compatibility, matching current Codex. Removing the
   primary SID makes real Node/cmd/PowerShell child creation fail with `EPERM`.
   The account SID remains absent from the token's default DACL. The full-policy capability isolates the private desktop but is
   never persisted on filesystem roots. Persistent write authority instead uses
   capability SIDs derived from the setup's persistent filesystem nonce, final handle-canonical root,
   and clause (`allowWrite` or `denyWrite`), matching Codex's bounded root model.
   Read roots use the ASRT sandbox group and do not imply a deny-write
   capability. The group supplies ordinary read/execute or modify access on the
   normal pass; an exact write-root capability supplies the restricted pass.
   The restricted target enables `SeChangeNotifyPrivilege`,
   so it can traverse to an exact allowed root without persistent ACEs on
   private ancestors. Admission never rewrites a profile/container DACL merely
   to reach a descendant; exact-root content authority is unchanged. Canonical
   targets and nested allow/deny precedence are preflighted before the first
   persistent DACL mutation.

   `WRITE_RESTRICTED` does not consult restricting SIDs for reads. ADR-070
   therefore supersedes this ADR's dynamic Windows `denyRead` design: a
   non-empty per-command `denyRead` fails closed as `unsupported_policy` before
   setup, DACL mutation, or target start. Ordinary command start/exit performs
   no logon-SID ACL mutation, cleanup, or receipt publication. The earlier fixed Agent Home
   and credential guards are historical as of ADR-069/070: setup generation 8
   removes only their exactly owned legacy ACEs after the previous sandbox SID
   is idle while retaining a healthy account identity. Explicit setup also owns
   pre-cutover execution-deny receipt recovery. Ordinary admission never scans
   or mutates that migration state. The write-root clause model bounds
   persistent ACE growth; no speculative capability garbage collector is added.
   This remains ambient-read plus explicit deny, not a strict read whitelist.
   Because the compatibility SIDs remain in the restricted pass, an explicit
   or protected child DACL widened to one of them can bypass a later root
   capability; Issue 309 records this unresolved boundary rather than claiming
   that exact root ACEs override arbitrary child ownership.
10. **Shell concurrency**: Windows v2 shell invocations explicitly identify
    native token isolation and bypass the legacy filesystem-effect lease.
    Different policies, Sessions and Runtime processes may run concurrently.
    No owner/reset/allow-revoke/cleanup/poison admission gate spans a command
    lifetime. Inside one Runtime process, commands with the same canonical
    network policy and setup generation acquire references to one
    process-level ASRT network broker. Each command still has an independent
    native request, restricted policy token, controller connection and Job;
    releasing one command cannot close the broker while another reference is
    live. The broker is retained for one second after the last release to avoid
    cold-start churn. Different network policies or setup generations never
    share a broker.

    This pool is intentionally narrower than Codex's process-shared Windows
    ingress. ASRT 0.0.65 exposes neither authenticated per-connection policy
    identity nor route selection, and allocates two ports per broker from its
    fixed ten-port range. KodaX therefore does not merge unlike policies into a
    permissive callback and does not serialize their command lifetimes. Issue
    308 tracks the remaining capacity bound for distinct policies and Runtime
    processes.

    Linux and macOS likewise prepare an independent ASRT bubblewrap or
    Seatbelt/`sandbox-exec` invocation for each command and keep no KodaX
    workspace-session owner or cross-command lifecycle lock. Shell writers on
    every platform remain ordinary OS writers and do not join text CAS.
    Public POSIX sandbox execution requires an applied target-start
    observation before it may return `completed`; a proven pre-target exit
    returns structured `backend_launch_failed` unavailability. The request is
    delivered on broker stdin and one bounded, invocation/backend-bound frame
    returns on FD3, which is not inherited by the target or fallback. Missing
    or invalid authority returns `execution_uncertain` and forbids blind retry;
    ordinary files are never execution authority. Linux host
    policy must permit unprivileged user namespaces, and KodaX does not mutate
    sysctls or AppArmor policy to obtain that capability.
11. **Atomic backend migration**: `sandbox setup` holds a machine coordination
    lock, proves the old account idle, recovers recorded ACL work, deletes and
    recreates the account, verifies that its SID changed, then writes a strict
    protocol/SID machine generation marker by flushed atomic replace. The
    embedded release manifest independently pins each native sidecar protocol
    and SHA-256 plus the ASRT release version and SHA-256. Verified bytes are
    materialized into a protected content-addressed LocalAppData store before
    load or execution; ASRT source bytes are checked before materialization and
    the staged executable is rechecked before broker startup. A package-store
    hardlink is acceptable only with an embedded ASRT digest; a handle-bound
    bounded read authenticates its complete bytes. Development manifests and
    sources remain single-link. Materialization creates a separate protected
    single-link executable. Windows text
    bytes remain Host/SYSTEM-only, the native shell executable grants
    read/execute to the dedicated sandbox group SID, and the pinned ASRT
    `srt-win.exe` grants local Users read/execute because the dedicated account
    must execute it. No sandbox or local-Users trustee receives write/delete.
    This store is independent of a custom or private `KODAX_HOME`. Concurrent Runtime provisioners
    share read verification of an already executing immutable image; artifact
    bootstrap is not a cross-Runtime admission lock. A fixed System32 provisioner may
    run once for that artifact bootstrap; it receives already verified bytes,
    never text-tool or shell payload data. Missing, malformed or mismatched migration state makes
    Windows v2 doctor and shell admission fail closed before broker launch.
    After cutover shell execution never falls back to the legacy Windows
    backend. Old owner/poison records are migration evidence only.
    On Unix the binding cache is provisioned under a UID-owned `0700` Agent
    Home state root, while locks rendezvous in a fixed UID-owned `0700` system
    coordination root shared across Runtime config homes. Both are denied to
    sandboxed shell write policy, and the binding is loaded through a verified
    no-follow file descriptor. The trusted text binding is
    packaged and integrity-checked independently;
    its availability and text tools never depend on shell setup or migration.

**Security invariants**: a model cannot mint either a text authorization
capability or a shell policy SID. Text authorization is repeated against
handle-derived final identity while the stable ancestor handles and slot lock
are held. Target files must be regular and single-link. The slot mutex lives
in a current-host-SID private namespace, so a restricted shell cannot precreate
the public object name and block text tools. Temp data is flushed. On Windows,
the replacement is owned by the trusted host rather than copying a foreign
sandbox owner/group; this makes old sandbox-owned files self-healing without
requiring setup or ACL cleanup. The temporary replacement receives the source's
ordered effective ACE policy; the filesystem may canonicalize DACL
protection/inheritance control at the atomic namespace commit. Stale inherited
authority is not copied from an old parent. Integrity/resource attributes
and basic file attributes are preserved. Non-default streams,
Central Access Policy state or unsupported Windows attributes fail closed;
v2 does not claim audit-SACL
preservation. Unix preserves ownership, mode, extended attributes, Linux
user-modifiable inode flags, and macOS extended ACL/file flags or fails the replacement.
Kernel-lock abandonment causes a complete reread and
CAS, never a blind continuation. Shell DACL changes use only short
add-and-verify transactions. Agent Home Runtime/daemon/grant state,
native artifacts, sandbox state, credentials, Git control files and hooks are
classified on the final identity and cannot be made writable through a path
alias. The protected native store is excluded from shell write roots; its DACL
grants only the minimum per-artifact read/execute trustee described above and
no sandbox/local-Users write/delete authority. The ASRT executable directory is
never added to the final restricted target's policy roots; ASRT launches it as
trusted infrastructure, so target ACL application cannot mutate the immutable
artifact cache.

**Consequences**: on Windows, Linux, and macOS, ASRT/runner/setup failures
cannot block trusted text tools;
the text-payload stdin bug disappears by removing that payload path rather
than forwarding it. Issue 304/305's owner/reset conflict class leaves both
text and Windows v2 shell production graphs. KodaX owns two small native
artifacts with intentionally independent health: an in-process filesystem
primitive and a shell sidecar. The text path is stricter than Claude Code's
current path-based atomic fallback, while the shell protocol follows Codex's
explicit-stdio and creation-time containment pattern.
 Issue 307 records the remaining ASRT-owned runner pre-main window: KodaX and
current Codex both create the final target in its Job at process creation, but
their shared-account runner is first launched by the external account broker.
 KodaX does not pretend that a post-spawn hardening step can close that upstream
 race. The host requests inherited modal-error suppression before ASRT launch,
 but a loader/pre-main runner fault remains part of the upstream bootstrap
 residual because ASRT owns the cross-account creation contract; final-target
 faults are suppressed. Issue 308 separately records that KodaX's exact-policy
 ASRT broker pool is not yet Codex's identity-routed shared ingress: same-policy
 commands share capacity, while distinct policies/processes remain bounded by
 ASRT's fixed proxy ports. Neither residual can affect the ASRT-independent
 trusted text path. Issue 309 records the Codex-compatible token model's
 remaining ambient-trustee weakness for any explicit compatibility ACE,
 including one already present on an external or host-owned descendant;
 FEATURE_295 does not claim to solve that upstream Windows token/loader
 trade-off.

**Rejected alternatives**: keeping a sandboxed text helper (retains both
failure classes); forwarding text bytes after ASRT's control frame (stdin-only
patch); ordinary static lock/ticket files (crash residue and recovery races);
pure Node `lstat`/`realpath` plus path-based rename (cannot close Windows
reparse TOCTOU); using target File ID as the lock key (atomic replace ABA);
serializing arbitrary shell writes (false guarantee and unnecessary global
coupling); loading the text primitive through the runner or setup lifecycle
(would let shell health block trusted text); copying Claude Code or Codex
wholesale (their product boundaries and guarantees differ).

**Evidence base**: KodaX production reproduction and direct stdin probes;
ASRT `0.0.65`, `0.0.67`, and `0.0.73`; Claude Code FileWrite/Edit and path
policy source; Codex Windows no-follow, runner, token, capability, pipe, stdio
and Job source at `2764e836`; independent architecture, security, and
concurrency/recovery reviews on 2026-08-26.

## ADR-067: Capacity-Debt Admission with a Bounded Recovery Ladder Supersedes the Issue 158 Hard Gate

### ADR-067 follow-up (2026-11-06): small-context reliability

The existing chain is strengthened; no parallel framework is added.

- A summary that stops at its output limit (`max_tokens` / `length`) is rejected
  rather than committed truncated, even when its closing tag is present. The
  original history stays and existing capacity recovery continues.
- Every summary request carries its planned output limit on the wire
  (`maxOutputTokensOverride`), so planning and transport use the same budget.
- Oversized history is reduced by bounded group-merge over the mapped units.
  Each reduce consumes at least two units and must strictly shrink the token
  count; a singleton carries forward, so N units need at most N−1 reduces. A
  reduce without progress fails into the existing recovery path. Intermediate
  map/reduce results never become canonical history: there is one final commit
  and no cross-restart intermediate cache. Rolling or recursive single-summary
  rewriting is rejected because the earliest facts drift with every pass.
- The exact user query ledger is merged into the final checkpoint and is not
  dropped to save tokens.
- Ordinary text reads use a bounded scanner: memory follows the displayed page,
  giant lines are paged with `line_offset`, abort is honored, and unknown totals
  are not invented. There is no global file index.
- `toolResultCapacityTokens` is the capacity of the whole tool-result batch. A
  read uses it only as an advisory ceiling; the batch guardrail owns admission.
  A budget-clipped read is not recorded in the read dedup cache, and pages whose
  text the batch projection changed are invalidated.
- Explicit input-capacity dialects map to the context-overflow error before
  generic "limit" matching. HTTP 429, TPM and quota errors keep rate-limit
  semantics, and an `x-should-retry` hint never re-sends a capacity error.
- PDF reads are bounded (by default 4 pages / 16,000 characters with page
  continuation). This lives in the Extensions repository, `0e18e07`, and was not
  re-verified in this repository.

Commits `37baedc7c`, `1eca089ba`, `14e1da985`, `64b218be8`, `cc48eea79`,
`a856136fc`, `d723d8352`, `7823443e0`, `dcda31e11`, `69b196400`, `ada535a13`.
Acceptance and the small-context pilot are recorded in the
[Issue 322 regression guide](test-guides/ISSUE_322_v0.7.97_REGRESSION_GUIDE.md#2026-11-06-small-context-document-pipeline-acceptance).

**2026-10-21 local implementation follow-up (after `87502cb9`, shipped in v0.7.97-alpha.10):**
Issue 322 preserves prior summary failures on irreducible input. Capacity recovery
now also pages older assistant text and cumulative user input, reduces excessive
static tool schemas through the existing authorized bridge, scales the small-window
safety floor, and permits up to four rejected-generation retries. A retry requires
a strictly smaller measured request; it never restarts the tool-execution loop.

Canonical user messages stay exact. Old assistant/tool text is saved before its
replacement context is committed; IDs, arguments, receipts, protected control
results and images remain intact. Ordinary user constraints take precedence over
old assistant analysis. Request-only user references are volatile capabilities
recreated from canonical messages, not durable history. Paging requires an active
read tool; saved file references must also satisfy the current read policy. Missing
read capability leaves the full input intact instead of claiming relief.

A Host can implement `onContextCapacityBlocked` after the exact transcript has been
saved. The current Host persists `contextRecovery` in the existing `recovering`
phase, waits without provider calls, and wakes on changed model/provider/reasoning
selection or accepted interrupt input. A revision captured before generation closes
the settings-change race. Stop cancels the wait and prevents another generation.
An independent SDK without this callback retains its typed capacity error.

Transient Session load/save and capacity artifact I/O now retry with cancellable
1–30 second backoff. The prepared lineage is retained; a failed save acknowledgement
is checked against the durable active entry before rewriting. Existing entry IDs
alone do not prove a replacement committed. Retry refreshes metadata, and permission
failures still surface. Mixed user text/image messages page only text; a fixed
request-only system notice explains runtime provenance and is included in the budget.

**2026-10-22 completion of the local recovery follow-up (shipped in v0.7.97-alpha.10):** A generation
checkpoint now binds the exact Session, active lineage entry, messages digest,
original turn and remaining iteration budgets. SA and AMA reopen that boundary
without appending the objective or dispatching completed tools again. Each child
has its own wait, control and worker history. Independent Actors and nested children
resume their original turns; each parent schedules only its direct children.

**2026-10-22 CLI/REPL integration:** the CLI (print, Ink and classic) and the
Product `ensureKodaXClient` launcher retain their authenticated client identity
in memory across Host replacement. Connection loss reuses the existing launcher,
reopens complete Session observations and live progress subscriptions, and resumes
observed/awaited generation checkpoints through Product `runs.recover`. Recovery
deduplicates within one connection; business mutations are never generically
retried. Trusted `authorizeExecution` runs again against the replacement Host.
Explicit close/exit/shutdown and Stop suppress automatic continuation. Passive
`connectKodaXClient` remains passive. This extends the narrowly verified boundary
above; it does not promise recovery of uncommitted effects or a lost client secret.
Checkpoint digests use the canonical lineage projection, including original input,
output and timestamp metadata, rather than a reduced Runner request transcript.

Host shutdown preserves verified checkpoints. A new Host's `runs.recover` validates
the old owner is dead and atomically claims the Run revision. Independent Actors
use `agents.followup(..., '', { resumeCheckpoint: true })` (withdrawn by ADR-095:
after a restart they end `interrupted`). Both paths require the
original principal and fresh required credential/Host-tool bindings. Private recovery
instructions contain declarative configuration and binding requirements, never
serialized authority callbacks or credentials. Changed history, competing ownership,
Stop and unresolved effects cannot be bypassed. Pending input bodies are persisted
before queue acceptance or withdrawal, and restored with fresh execution authority.

Native Workflow leaves retain their original bundle, verification baseline and
bounded repair attempts. Reopening does not replay the Workflow JavaScript entry;
the original leaf result remains addressable and its completion receipt also goes
to the live ancestor when the protocol owner has stopped. Isolated worktrees are
pinned beside the checkout before publishing a checkpoint; both cleanup sweeps
retain them, and recovery validates the original repository and registered checkout.
Pure `wait_agent` calls can be woken on Host shutdown without aborting the Run:
their original tool receipt commits before the next-generation suspension. Unknown
or mutating in-flight effects do not use this path.

Pending inputs from other principals remain queued across repeated restarts until
those principals bind fresh authority; later input cannot bypass that queue. File
CAS rejects stale Host writes, and queue persistence completes before the recovery
ownership claim. Independent Actor recovery IDs include Session identity. The
Product client exposes `runs.recover({ sessionId, runId })` through its trusted
execution authorizer; a UI must invoke that operation to rebind process-local leases.

Before oversized original text leaves the request, bounded text-only model calls
select append-only verbatim task memory from every chunk. Quotations are checked
against the original; subsequent chunks cannot erase prior retained constraints.
The canonical original remains exact and readable. Invalid or excessive memory
enters the saved recovery wait instead of acting on an incomplete preview. These
calls use the same credential scope and timeout, are counted in cost and Goal
budgets, and stop when the Goal budget is exhausted. Ordinary fitting inputs do not
use this path. The controlled DeepSeek/MiniMax 8K constraint and completed-receipt
probes now pass; they establish this fixture's behavior, not infallible model judgment.
See the [regression and acceptance record](test-guides/ISSUE_322_v0.7.97_REGRESSION_GUIDE.md).
The older dated decision below describes shipped behavior before this follow-up.

**2026-09-07 correction (long coding sessions)**: the ladder below now also
relieves committed tool-result bodies when semantic compaction plus a reclaimed
response reserve cannot fit. It scans oldest first, including the latest
completed batch, while preserving tool IDs, pairing, protected control/skill
results, and the original full evidence in durable artifacts. Existing trusted
artifact metadata permits shrinking a preview without saving that preview as
the full output. Replacement messages are immutable and committed through the
existing compaction persistence event. If a summary was already committed before
a later relief failure, terminal recovery carries that committed history.

A confirmed upstream context rejection now permits one generation retry after
actual, persisted context reduction; tool execution is never replayed. Exact
prompt counts may lower the existing output cap once, but lower bounds and
character prechecks are not usage samples and never justify that output retry.
They force a bounded history-recovery attempt. Rejection snapshots are
request-local estimates, replaced by successful API usage; request-only user
relief is accounted separately from canonical history. Effective AMA history
relief rearms the summary breaker. The fresh-user and tool-result rungs compose.
There is no new estimator ratio, configuration knob, or unconditional resend.

Local capacity errors carry `input + reserved output + safety` and the window
from the actual failing operation. Trusted typed upstream overflow is classified
as `context_capacity / transport`; its numeric `contextOverflow` evidence keeps
`exact`, `lower_bound`, and `unknown` distinct and is not displayed as an invented
exact required total. These corrections supersede the earlier one-request and
classification-only rejection statements below.

**Status**: Accepted and shipped in v0.7.96-alpha.1 (2026-08-27); supersedes
the Issue 158 closure record's hard-gate defaults.

**Driver**: an SDK embedder lost runs to `ToolResultBatchCapacityError`
after tools had already executed. Four-agent investigation confirmed the
hard gate fires on a local estimate (safety margin plus reserved output)
before the provider is ever asked; the aborted tool turn is dropped from
the durable error snapshot, so resumed sessions lose evidence that tools
ran; the compaction hook structurally never sees the just-executed results
because the throw skips the next iteration; and under a run-scoped
credential the terminal error is masked as a provider credential failure
and misclassified as `network`. The Issue 158 closure record deliberately
chose "an unrepresentable minimum marker fails explicitly instead of
overfilling the request"; this ADR reverses that default with evidence the
record could not weigh: Claude Code never refuses to append tool results
locally — it persists, clears old tool outputs, summarizes, and treats the
provider's own too-long rejection as the authoritative signal, with a
thrash guard. The root confusion in KodaX was treating the durable
transcript as if it carried the provider request's capacity limit.

**Decision**: the transcript is an unbounded source of truth; capacity is
enforced only while assembling the next provider request, through a bounded
recovery ladder.

1. **Capacity debt, not termination.** `applyToolResultBatchGuardrail`
   remains the single admission choke point for batch shaping, but a
   physical-capacity shortfall returns marker-only minimal entries plus a
   debt record (`requiredTokens`, `availableTokens`) instead of throwing.
   Results carry `capacityDebt` metadata; non-string results that cannot
   spill are admitted as-is. The runner batch transform, background
   envelope enforcer, and idle-yield wake all funnel through the choke
   point, so debt marking and diagnostics stay uniform. The
   `tool_use`/`tool_result` pair therefore always commits after execution;
   crash repair keeps the existing drop-style cleaners as the backstop.
2. **Debt drives a bounded ladder before each provider request**: force
   compaction of old history (debt counts as hard pressure while the circuit
   breaker remains closed) → shrink the reserved output tokens toward a
   floor of 3000 — in the post-compaction judgment and on the wire-level
   request the provider actually receives — → degrade an irreducibly
   oversized fresh input to an inline preview plus a run-scoped volatile
   pointer. The isolated artifact is removed when the owning Run ends; the
   SDK submit path gains what the REPL paste anchors already do without
   retaining sensitive input in the global tool-output store. The provider is the authoritative judge:
   a rejection routes to classification, never a speculative resend (the
   sketched conservatism-band resend was deliberately trimmed as unearned).
   Existing circuit breakers and anti-thrash state bound the ladder. Hard
   pressure can compact while the breaker is closed, but repeated summarizer
   failures or reducible still-over-capacity results open it and terminate
   through typed capacity classification instead of bypassing it forever. An
   irreducibly oversized fresh input owns its own degradation rung and therefore
   does not consume the summary breaker's failure budget.
3. **Termination follows bounded recovery.** A terminal capacity error is
   returned when the summary breaker is open under hard pressure and no
   irreducible-input degradation rung applies, when no compactable prefix and
   no such rung exists, or when a legal minimal degraded request still cannot
   be assembled. It preserves the full transcript so a later Run can
   resume in the same session; it never discards executed work.
4. **Structured, unmasked, redaction-safe error surface.** Capacity errors
   carry `code` and typed token fields; `RuntimeRunFailureKind` gains
   `context_capacity`, classified by class identity before the overloaded
   text patterns. `normalizeRuntimeRunError` passes capacity-class errors
   through unmasked — allowlisted strictly by class identity (instanceof or
   code), never by message text, and never for errors derived from provider
   response bodies, preserving the Issue 298 credential isolation.
5. **Provider retry state is request-local.** Output-token overrides and the
   reasoning-effort self-heal flag live in one request's retry state, never on
   a cached Provider singleton. The deprecated setter remains a one-shot
   compatibility slot captured when the next request is admitted; the admitted
   request carries that value in async-context-local state so sibling requests
   cannot observe it. Concurrent callers must use the request option. Parsed
   overflow recovery may only lower the request's existing cap.
6. **Scope exclusions preserved.** The child-executor briefing admission
   keeps its typed failure semantics (it sizes a new child run's initial
   request); it sheds evidence rather than incurring debt. Broader
   provider-layer `KodaXProviderError` status/code preservation remains out
   of scope.

**Consequences**: long runs survive local estimate shortfalls that
compaction can relieve — the dominant observed failure class — with no
user-visible interruption. Executed work is never silently discarded, so a
resumed model sees which tools already ran (tools still execute exactly
once; no replay is introduced). Summary requests are circuit-breaker-bounded,
and each assembled turn makes at most one ordinary provider request.
Debt-admitted transcripts
keep pairing integrity and pass the authoritative-snapshot gate. The
residual risk is a genuinely irreducible round (oversized fresh input on a
small-window model), which degrades to an in-memory preview capability rather
than being persisted to disk. An exhausted breaker or an impossible minimal
request terminates with numbers and a remedy; an absent compactable prefix is
terminal only when no irreducible-input degradation rung applies.

**Rejected alternatives**: keeping the Issue 158 hard gate (kills runs the
provider would accept and discards executed work); literal single-write
pair atomicity (delays the write-ahead `tool_use` commit, weakening crash
evidence and inviting organic side-effect re-issue); routing recovery
through an unbounded provider-layer reduced-`max_tokens` retry (unable to fix
input-side overflow and capable of raising an explicit cap); unbounded
reactive compaction on provider rejection (thrash; the top-of-iteration
forced path already covers the need); allowlisting capacity errors by
message text or unmasking provider-derived errors (would regress the Issue
298 credential isolation); replaying tools after resume (violates the
side-effect safety policy).

**Evidence base**: four-agent investigation on 2026-08-27 (runner lifecycle
trace, SDK error-path trace, adversarial design review) against
`runner.ts`, `tool-result-policy.ts`, `runner-tool-result-batch.ts`,
`compaction.ts`, `compaction-orchestration.ts`, `sdk-runtime.ts`,
`classifier.ts`, and `base.ts`; Claude Code documented behavior for
append-then-free context management, reduced-`max_tokens` retries, and
compaction thrash guards (code.claude.com/docs error reference, context
window, model configuration, how-claude-code-works); the SDK embedder
report that initiated FEATURE_296; the Issue 158 closure record
(docs/KNOWN_ISSUES.md) whose defaults this ADR explicitly supersedes.

### ADR-067 amendment (2026-12-03): a fetched page is cut when it cannot be paged

A result the model cannot page back stays whole, because cutting it loses
work that cannot be redone. This happens when the toolset has no `read`, or
the Host's read policy refuses the saved copy. `web_fetch` is the exception.
Its page stays at its URL, so the model can fetch a narrower page, and a
whole page is up to 512 KiB of text. One arXiv listing took an embedder's
context from 5k to 188k tokens. In these cases `web_fetch` is cut to its
usual 24 KiB, and the marker says the rest was not kept. Every other tool
keeps the whole result. No size setting was added, because the existing
policy already had the right limit.

## ADR-068: Runtime Credentials Are Lazy, Scoped, Revocable Capabilities

**Status**: Accepted.

**Context**: Space keeps Provider secrets in the OS keychain. The original
Runtime reverse bridge bound one exact Provider credential to one Run and
resolved it eagerly. That contract could not authorize a standalone manual
compaction, could not safely resolve a fallback/classifier/sidecar Provider,
and left native Agent and detached Workflow inheritance as an
`AsyncLocalStorage` implementation accident. Persisted config also did not
explain which startup source the daemon actually applied.

**Decision**:

1. Keep the v1 exact-Provider Run binding and request shape for compatibility,
   while rejecting an already-expired lease at registration instead of briefly
   accepting an unusable record. Add a v2 scoped broker whose lease owns a
   non-empty Provider allowlist and whose operation binding may only narrow it.
   Every actual Provider wire request is resolved lazily for one closed purpose
   (`primary`, `fallback`, `classifier`, `sidecar`, `compaction`, `workflow`, or
   `utility`). An unauthorized Provider fails before the host broker is
   notified.
2. The daemon, not model-visible input, creates the target identity: `run`,
   stable `session.compact` operation, `actor_turn`, or `workflow`. Broker
   requests include the target, Session, Provider, purpose, and a unique request
   ID. Secrets exist only in an inner exact-Provider async scope around one wire
   call; they are never injected into the daemon environment or retained in
   Provider/SDK-client caches.
3. Revocation, expiry, terminal Run/turn/Workflow settlement, and daemon restart
   close the relevant resolver handles. Pending acquisition is rejected,
   delayed supply is revalidated and rejected, and active requests receive the
   combined abort signal. JavaScript strings cannot be physically zeroed, so
   the enforceable guarantee is no Runtime cache/map/persistence reachability
   after the call and no successful resolution through a stale async context.
4. Manual and automatic compaction share the same credential-aware summary
   seam. Credential-bound/keychain-only manual compaction requires a v2 scoped
   binding and a caller-stable operation ID; its target is the Session plus
   `session.compact` operation, never a fabricated Run. An unbound legacy
   manual compact remains in configuration/environment mode and receives no
   broker authority.
5. Native/constructed child Agents derive the intersection of the live parent
   authorization and their concrete Provider capabilities. A wildcard never
   expands authority. Host spawn and a newly admitted follow-up turn may carry
   an explicit host-only binding; a follow-up delivered to an already-running
   turn cannot replace or widen its binding. External Agent credentials remain
   on their independent `credentialRef` broker. At the shared-daemon boundary,
   a native/constructed/workflow turn a client starts takes its key in the
   order a Run does: the binding the client sends, else the lease its Session
   binds, else the Host's own keys. External turns reject Runtime Provider
   bindings and run under an explicit deny scope that suppresses daemon
   ambient Provider keys.

   Revised 2026-11-23 (owner decision): the shared-daemon boundary first
   required a scoped binding on every newly admitted native/constructed/
   workflow turn and failed closed without one. That made a child a client
   starts the only work refused on the Host's keys: a Run on the same Session
   uses them, and so does a child the model starts with `spawn_agent`. The
   rule protected nothing a Run did not already expose. A client that wants a
   child on its own key still lends it, a Session-bound lease still takes
   precedence, and a child a client starts is held to the tools and time limit
   of its Session and the tools of the Host.
6. A detached Workflow receives a derived, explicitly closable lease handle.
   ALS propagates that handle but is not the authority or lifetime boundary.
   Completion, failure, cancellation, parent revocation, and parent settlement
   invalidate it; resuming historical Workflow results does not resurrect an
   old credential scope.
7. `config.read()` remains the persisted/redacted document API. The separate
   admin-only `config.readEffective()` returns a strict whitelist of applied
   values and source/priority metadata. Credential entries expose only
   presence and source, never a value; arbitrary config fields are omitted.
8. Agent operation, capability, control, and credential-binding wire records
   are intentionally closed. Host extension data belongs only in `metadata`;
   an unknown authority field fails `invalid_params` instead of being silently
   ignored. Adding a typed field is therefore a protocol/capability change and
   the daemon schema is compile-time checked against `AgentSpawnInput`.

**Consequences**: Space can keep all Provider credentials in keychain while
credential-bound manual compaction and multi-Provider internal routing remain least-authority,
auditable, and revocable. Existing v1 clients continue to work for exact Run
bindings, but a client requiring v2 fails closed against an older daemon.
Provider requests perform one broker round trip per actual wire call; this is
intentional because retaining secrets across calls would weaken revocation and
cross-Run isolation.

## ADR-069: Sandbox Success Is Authority While Host Escalation Is a Separate Policy Boundary

**Status**: Accepted for v0.7.96-alpha.4; supersedes ADR-060's permission-before-
sandbox ordering and Auto[RULES] degradation contract.

**Context**: FEATURE_277 and ADR-060 made an Auto permission verdict before
optional ASRT containment. This caused Auto[LLM] to review operations that a
workspace sandbox could safely complete and allowed a later sandbox bootstrap
failure to fall through to an already-authorized ordinary host execution. The
same path accumulated an Auto[RULES] engine, legacy rule-file trust machinery,
environment allowlisting, and KodaX-specific Agent-Home/global-Git exceptions.
 The Session `20260830_085341_9n5ca60c92666a` native-shell Tool Error made the
 split authority visible. Its retained evidence proves the aggregate boundary
 (native bootstrap/control failed and termination also failed), not the final
 Windows sub-error. Review additionally found a concrete upgrade defect: older
 releases accumulated per-run deny ACEs on the protected native artifact cache,
 while the current TypeScript request still redundantly placed that same root in
 `denyWrite`, which the corrected native control verifier rejects before start.
 Current Codex instead treats sandboxed success as the normal path and sends
 only a required unsandboxed retry to an approval/reviewer boundary. The first
 alpha.4 implementation also repeated exact legacy ACL removal on every Windows
 command admission. That synchronous native migration competed for the machine-
 wide ACL mutex with other Runtime processes, producing 60-second launch-
 deadline failures and observed waits near 240 seconds. The runner itself
 supports concurrency; the regression was a setup-versus-admission boundary
 error.

**Decision**: KodaX has four permission profiles: Plan, Edits, Auto[LLM], and
Full Access. Plan is non-mutating. Edits and Auto[LLM] attempt the selected OS
sandbox first; completion is silently authorized. Only a proven pre-target
denial or sandbox unavailability may reach the host boundary, where explicit
Exec Policy applies and Edits asks the user while Auto[LLM] asks the independent
reviewer. A target-started or uncertain attempt is never replayed. Full Access
is sampled once at Bash entry, skips the sandbox and every approval path, and
executes on the host. Explicit forbidden rules still block; prompt rules are
rejected under Never approval semantics. Built-in dangerous-command fallbacks
do not apply to Full Access (2026-09-12 contract correction below).

Exec Policy is a separate JSONC file with Codex-shaped token-prefix
`allow`/`prompt`/`forbidden` decisions; KodaX does not embed Starlark. It is
evaluated for host execution, not before every sandbox attempt. Broad sandbox
reads, workspace/platform-Temp writes (private per-command Temp on Windows), external network,
and the inherited host environment are normal. `sandbox.envPass`, Auto[RULES], `/auto-engine`,
legacy auto-rules loading/trust, helper-script bans, Agent-Home/credential read
denials, and global-Git disabling are removed. Legacy rules files are ignored
without parsing or migration; legacy Rules-engine selections normalize to
Auto[LLM] and never to Full Access.

Explicit forbidden and prompt rules are recursively checked through recognized shell entry
forms, including `cmd /C`/`/K`, PowerShell command selectors and abbreviations,
and strictly decoded UTF-16LE `EncodedCommand` payloads. If a nested body cannot
be lowered reliably, KodaX keeps the complete outer argv opaque, matching Codex:
exact outer/interpreter policy still applies and otherwise the operation reaches
the normal Edits or Auto[LLM] host boundary. Parser uncertainty alone is not a
synthetic critical effect. Explicit restrictions retain their source and remain
effective through recognized wrappers; critical fallbacks apply only outside
Full Access.

**2026-09-12 Full Access contract correction**: The beta.8 evaluator had no
permission-profile input, so its bundled forced-delete/Windows URL-launch
fallbacks also ran under Full Access. This incorrectly rejected ordinary
authorized cleanup such as `Remove-Item -Force`, while alternate spellings or
scripts could behave differently. Full Access now supplies the per-call profile
to the same evaluator used by Runtime, standalone REPL, and the CLI checker.
It disables only synthesized fallback rules; user, administrator, and trusted
project rules retain their normal precedence. A prompt rule remains a refusal
under Never semantics, never an implicit allow or a hidden interactive prompt.

Exec Policy denials are JSON text tool results with stable codes, denial source,
policy origin/path, matched rules, profile, and actionable remediation. They
remain classified as tool errors. A KodaX fallback/configuration rejection is
not evidence of an OS restriction. The model must obtain the rule owner's action
or a user-authorized profile change and must not evade a refusal by rewriting a
command, changing interpreters, or creating scripts. Policy remains a
token-prefix contract; opaque arbitrary programs are not statically analyzed.

Windows request policy no longer carries a redundant deny on the protected
native artifact cache. Historical cache-root deny residues are preserved:
canonical owner/protection, masks, flags, and SID shapes prove the boundary but
cannot prove each ACE's provenance, so automatic bulk cleanup could erase an
administrator's same-shaped entry. Removing the request conflict stops new
growth and lets admission proceed without silently redefining cache ACL
ownership.

Legacy sensitive-root ACL removal is a versioned setup operation, never a
normal command-admission operation. Setup generation 8 is the durable proof for
that one-time cleanup: it removes only provably owned legacy guards against the
exact installed group SID after proving that SID idle. Setup generation 10
upgrades a healthy generation-8 or released generation-9 account in place, preserving its SID/group and
filesystem nonce without replaying cleanup even when that SID is active. Only a
missing, damaged, or identity-mismatched account rotates. Protocol-7 binaries
never read the protected marker; protocol 10 and `sandboxRuntime:11` fence old
native and daemon actors. An older setup path can still downgrade state, so
operators must rerun current setup after using an older KodaX.

Setup first publishes a protected non-ready `installing` marker. The setup-only
elevated parent validates that exact digest-bound marker and synchronously
converges NUL compatibility plus profile read capabilities; after it succeeds,
the caller atomically publishes the ready marker. No helper overlaps ordinary
admission and setup does not prewarm system TMP. After setup, each command keeps
an independent native request, policy token, controller connection, and Job.
Every canonical root deterministically converges the same stable
read/deny/write capability ACE set after checking effective access. The command
token alone activates the authorized clauses; admission never clears an existing
ACE or downgrades authority used by another command. Shell Temp variables point to
an empty per-command child under system TMP, so the shared Temp/AppData DACL is
not a command-admission target. No serial command queue, admission mutex, or
concurrency-disable option is introduced.

An embedded native manifest is also a process-generation boundary. Resolution
first verifies and reuses the immutable protected-cache executable for that
manifest's exact content hash; only a missing exact hash consults the packaged or
linked source and publishes it atomically. A long-lived npm-linked CLI/SDK process
therefore cannot switch to native bytes from a later rebuild while retaining its
already loaded TypeScript protocol/evidence schema. Development manifests remain
source-authoritative. This is content-addressed generation selection, not a
command-path lock, retry, or setup operation.

Auto review returns allow/deny for one exact host operation. Its configurable
security body is `config.json#autoReview.policy`; its role and structured
output remain fixed. Timeout/provider/invalid-output failure receives one
bounded retry (90 seconds, then 180 seconds), while an explicit deny does not.
High risk requires narrow informed user authorization; critical and
administrator-forbidden effects stay denied. A later natural-language user
instruction is understood semantically and re-reviewed, without a new
`/approve` command or keyword grammar.

**Consequences**: ordinary development, authenticated network operations, and
global Git behavior work in the sandbox or through one explicit host-boundary
decision instead of paying an LLM review on every call. A sandbox bootstrap
failure is no longer host authority. Full Access is meaningfully full for
ordinary work while retaining explicit configured policy. Other profiles retain
the built-in critical fallback. The permission implementation becomes smaller by deleting
the second engine and its configuration/trust graph. Embedders must update to
the four-profile capability revision; older persisted settings remain readable
through normalization.
On Windows, upgrading from any pre-10 native protocol or stale setup generation
enters the same setup boundary once. The user may invoke `kodax sandbox setup`
explicitly, or a bare interactive Windows CLI startup may invoke it before
creating the REPL Runtime and request the normal UAC confirmation. A healthy
fixed account is updated in place even while an existing sandbox process uses
that SID; destructive account repair still requires the old SID to be idle.
Concurrent startup repair callers converge through the setup-only lock and
followers recheck the winner. Setup readiness is accepted only after one real
host-fallback-disabled target-start/exit probe. Non-interactive Runtime/daemon/
SDK startup remains verify-only. Normal commands never wait on the setup lock
or the legacy ACL cleanup path, so independent Sessions retain true overlap.

**2026-10-01 startup readiness correction (Issue 341)**: A durable current setup
marker does not prove the NUL kernel device still carries its setup-time account
ACE after a reboot. The interactive startup fast path now runs the existing
read-only native NUL verifier against the marker's account SID. Failure enters
the existing setup child/UAC boundary and repairs a healthy account in place;
it never performs setup during command admission or SDK/daemon startup.
The pending marker retains previous read roots for migration retries, while
capability installation filters out paths that no longer exist. Historical
registry transaction files cannot block a fresh setup by being merged back
into every installation request. Other filesystem failures remain errors.

**2026-11-10 setup-owned root correction (Issue 399)**: Programs that save by
rename (Claude Code's `~/.claude.json`, git's `.gitconfig`) replace a top-level
profile file with one that only inherits the profile ACL. Because a setup-owned
root was verify-only and all-or-nothing, one such save sent every sandboxed
command to Auto-approved host execution until the next interactive start. Only
directories are now setup-owned: they stay verify-only because re-propagating an
inheritable ACE over a large tree does not fit a command deadline. A file has no
descendants, so admission re-applies it like any mutable root, and the startup
setup check ignores files. A setup-owned directory whose ACEs are missing drops
out of that command's token and is reported in `applied.degradedReadRoots`;
the command still runs sandboxed. The directory is then unlisted, like any other
path outside the policy. A degraded read root also loses its deny-write clause,
so a directory reached by one of the command's write roots still fails with
`windows_v2_setup_required` instead of degrading. Clients show host fallback
and degraded directories as Session state (`ClientSessionView.sandbox`), pushed
only when the state changes, not as per-command transcript text. Rejected:
repairing setup-owned directories during admission (unbounded propagation, the
reason they are setup-owned); one model-facing note per command (repeats on
every call and changes LLM-facing output without an eval).

**Rejected alternatives**: keeping permission-before-sandbox (retains noisy
reviews and the unsafe fallthrough split); moving a complete deterministic
operation analyzer before the sandbox (makes the sandbox largely redundant and
still cannot prove opaque effects); reviewing every authenticated network call
(unnecessarily disables inherited sandbox identity); making Full Access bypass
administrator policy (misrepresents explicit deployment constraints); adding
another tool/Agent or a Starlark VM for policy (violates KodaX's minimalist
boundary); parsing or migrating legacy auto-rules (lets dead configuration
block the new mode).

## ADR-070: Windows Sandbox Coordination Is Setup-Scoped or Capability-Scoped

**Status**: Accepted for v0.7.96-alpha.4 (Issue 326); refines ADR-065, ADR-066,
and ADR-069 after the production concurrency regression.

**Context**: The native runner already gave each command its own request,
restricted token, pipe pair, controller connection, Job, and process
lifecycle. KodaX nevertheless serialized unrelated work outside that runner:
ordinary admission invoked legacy ACL reconciliation behind one machine-global
mutex, each ACL root received its own five-second wait, artifact/control setup
ran synchronously in the Node hot path, and a separate filesystem-effect
coordinator fenced Bash, text, and worktree operations across processes. The
observed symptoms—60/75/240-second preparation stalls, `ACL transaction mutex
timed out`, accepted-but-never-started background Bash, and writes blocked by a
sibling Session—were therefore KodaX coordination defects, not an inherent
Windows sandbox limit. Codex uses versioned setup plus stable capabilities and
per-command runners; it does not acquire a command-lifetime global filesystem
lock.

**Decision**:

1. Machine-wide changes belong to the versioned setup boundary. Artifact/control
   provisioning, legacy guard removal, and full stale-deny recovery never run
   in ordinary command admission. It is entered by an explicit setup action or
   by the bare interactive Windows CLI's pre-Runtime stale-generation recovery;
   the setup lock only excludes another setup. Non-interactive Runtime/daemon/
   SDK startup never enters it automatically.
2. Warm ACL admission is read-only. Normal-token grants accept effective
   inherited access from the sandbox group/account, Builtin Users,
   Authenticated Users, or Everyone. A missing exact restricted capability ACE
   is converged with `SET_ACCESS` and re-read without acquiring or waiting on a
   cross-process ACL target mutex. The old `AclRoot` namespace is
   never consulted by ordinary admission. All policy roots share one admission
   phase deadline; it is not a lock wait or a serial queue. Generation 8 persists one
   random filesystem-capability namespace independently of protocol, binary
   hash, and sandbox-account maintenance. Explicit setup synchronously
   converges profile top-level read capabilities before publishing ready;
   canonical system-TMP writes remain on-demand. Ordinary admission verifies
   prepared roots and converges only a genuinely new exact root, never clears
   or revokes another command's capability state.
   Issue 333 (setup generation 11) keeps this concurrency contract while
   matching Codex's profile/SSH-dependency ACL exclusions on read and write
   roots. Ordinary home/tool reads remain supported; no new denyRead policy
   is added. Setup removes provably owned generation-10 SSH ACEs, preserving
   owner and unrelated entries. Pending cleanup retains old SID, nonce and
   roots across retries; only that cleanup requires idle sandbox processes.
   Generation-8/9 protocol-only in-place upgrades retain their existing behavior.
   The persistent ACL set does not vary between read and write admission:
   both paths publish a whole DACL from a prior snapshot, so a late RX-only
   publisher could replace a concurrent writer's grants. Changing trustee or
   merge mode alone does not make that publication atomic. The SSH exclusion
   repair therefore preserves the existing token and stable-set contract.
3. Windows per-command `denyRead` is rejected as structured
   `unsupported_policy` before doctor, setup, DACL mutation, or target start.
   `WRITE_RESTRICTED` consults restricting SIDs for writes, not reads, so a
   policy-capability deny ACE cannot enforce this contract. The API field stays
   for cross-platform compatibility. Explicit setup alone may read and retire
   pre-cutover receipts/ACEs as a one-time migration.
4. Native protocol 10 requires a protected setup-marker path, random generation
   nonce, and SHA-256. The
   host opens it without delete sharing and retains the handle until its
   nonce-bound `Started` record is durable. Setup invalidation therefore waits
   only on admitted start windows, not complete command lifetimes. Setup-version
   changes preserve a healthy fixed user/group SID and filesystem nonce; legacy
   protocol-8 and older obsolete drain markers are retired without a 301-second wait.
   Only destructive account repair waits for the old SID to become idle.
5. Remove the command-lifetime filesystem-effect coordinator. Trusted text
   uses only its final-resource kernel lock/CAS; worktree operations serialize
   only the same exact target path inside one process and otherwise rely on
   Git's repository locks; Bash has no filesystem lease. Deprecated lease
   exports remain immediate, inert shims so older embedders and stale state
   cannot block migration. If Git Job binding or root termination is uncertain,
   the managed-child record remains registered until background drain recovery
   proves the tree gone.
6. Exact-authority network brokers are bounded reusable resources with a short,
   cancellable idle-reuse grace. A readiness, target-start, or terminal-proof
   failure, or trusted terminal proof of runner/controller loss, immediately
   detaches that generation from reuse. Existing holders
   may finish on the detached generation; a same-authority caller creates a new
   generation without waiting for or stopping them. Detached generations remain
   in live-capacity accounting until process exit, so replacement cannot overrun
   ASRT's fixed port range. Each startup/control phase is bounded to 15 seconds
   without replacing the caller's command deadline. A caller-local timeout or
   abort only releases that caller's reference and never poisons a healthy
   shared startup. A sequential caller may join that same startup. A
   fully active pool returns a proven pre-start unavailable result instead of
   waiting on another command lifecycle. The
   child and control handles remain referenced while starting or leased and
   detach from the Node event loop only while idle. Idle retirement releases
   ASRT's machine-global fixed proxy ports so another Runtime is not starved.
7. Cleanup cannot manufacture success. Started-or-unknown execution requires a
   verified Job-drained terminal record; a termination failure propagates.
   The converse also holds: after native lifecycle cleanup proves either a
   Job-drained result or pre-start non-execution, deletion of the command's
   private Temp leaf is housekeeping and cannot revoke that result. A command
   owns only its unique leaf; the fixed shared parent is not removed by ordinary
   command cleanup. Windows retries leaf deletion only briefly and reports a
   deferred-cleanup warning if it remains busy. This adds no shared scavenger,
   lock, queue, or replay path.
   Control repair removes an atomic-publication
   staging file only when its actual writer PID is dead and the file is older
   than two launch budgets. Foreground Bash and the public SDK both validate the
   setup generation immediately before spawn and clean a prepared invocation as
   `not_started` when spawn fails synchronously; the SDK also consumes target
   start attestation before reporting execution.

**Consequences**: two KodaX processes may run different sandboxed Bash commands
and write different workspace files without sharing a KodaX admission lock.
Normal effective-access checks avoid shared DACL writes; exact same-root
restricted capabilities have a stable identical shape and require no KodaX
named mutex. Remaining concrete ordering is the same
trusted text namespace slot, the same exact worktree path inside one process,
or Git's own repository locks. A setup-version upgrade reuses the healthy
fixed identity and must not recursively propagate redundant profile ACLs.
Protocol 10 is intentionally incompatible with protocol 9 and older actors so a
pre-correction Runtime cannot silently re-enter the removed ACL-mutex path.

**Rejected alternatives**: a serial shell queue or “disable concurrency”
option (hides the defect and diverges from Codex); a repository-wide worktree
owner (duplicates Git locks and blocks independent worktrees); a longer global
ACL timeout (preserves head-of-line blocking); per-root phase budgets (recreates
the 75-second multiplication); a protocol-7 hard-timeout drain (blocks setup
despite fixed-identity reuse); and automatic deletion of ambiguous ACL or
control state (cannot prove ownership).

### Issue 333 ACL exclusions and concurrency rationale

The accepted SSH repair filters the final read and write roots, including
expanded profile roots and SSH `Include`/`IdentityFile` dependencies. Exclusion
means no KodaX ACL installation; it does not add `denyRead`, transparent credential
access, or a guarantee that every external ACL remains unchanged. Generation 11
setup removes only attributable generation-10 entries using the recorded SID,
nonce, path and ACE shape, without following junctions or changing unrelated
permissions. Unproven history remains diagnostic rather than guessed cleanup.

Ordinary roots retain the same persistent four-ACE set for reads and writes;
each command selects its capabilities through its own token. A read-only RX
publication and a simultaneous Modify publication could both start from the
same old DACL and overwrite one another. Changing `SET_ACCESS` to `GRANT_ACCESS`
does not make the subsequent whole-DACL write atomic. Checking an existing grant
only handles the warm path, and read-back can precede a later overwrite. The
reference Codex read helper has its own mutex; it is not evidence for a local
lock-free RX substitution under KodaX's existing token/concurrency contract.

The broader external-ACL immutability proposal and simple removal of the token's
compatibility SIDs were not adopted. Historical probes found external
Everyone:Modify writes with the broad SID set and PowerShell/Node IPC failures
with narrower sets; they did not establish a deployable replacement token or
global write isolation. Keep the existing same-root concurrent-read/write and
warm-admission regressions. See the [scope, probe limitations and validation](test-guides/ISSUE_333_v0.7.96_REGRESSION_GUIDE.md).

### Nested `allowWrite` below read-only ancestors (`AppData` / non-`AI` parents)

When an active (canonical, non-`acl_exclusions`) `allowWrite` root is strictly
nested beneath a read-only `allowRead` root (not an explicit `denyWrite` root),
the native host keeps the persistent four-ACE set on disk unchanged but omits
that ancestor's `DenyWrite` capability SID from the command's `WRITE_RESTRICTED`
token (`AllowRead` remains active).

- **Why**: In Windows NTFS, creating a directory under an ancestor lacking
  `SE_DACL_AUTO_INHERITED` (`D:` instead of `D:AI`—commonly observed on
  `%LOCALAPPDATA%`, `%APPDATA%`, and `%TEMP%`) materializes the ancestor's
  inheritable `DenyWrite` ACE as an explicit (non-`(I)`) DENY. Subsequent
  `SetEntriesInAclW` admission places `AllowWrite(workspace)` after that
  explicit DENY, causing `Access is denied` inside legitimate workspaces (for
  example Electron `userData` workspaces under `%LOCALAPPDATA%` / `%APPDATA%`).
- **Narrow security trade-off and global scope**: Under normal `D:AI` subtrees,
  an explicit `Everyone:Modify` ACE on a child already precedes an inherited
  ancestor `DenyWrite`, so omitting the ancestor's `DenyWrite` only widens
  writes where `Everyone`, the sandbox account, or the logon SID has a write
  grant on the read-only ancestor itself or inside a non-`AI` subtree. Ordinary
  `AppData` siblings remain write-denied by default in the restricted pass, and
  read-only roots nested *inside* a write root plus explicit `denyWrite` roots
  (such as `.git\hooks`) still activate `DenyWrite`. Because the per-command
  shell temp leaf (`%LOCALAPPDATA%\Temp\kodax-sandbox\...`) is always in
  `allowWrite`, `AppData`'s read-only `DenyWrite` is effectively omitted for
  all Windows bash commands.
- **Preexisting `D:P` files under non-`AI` parents**: NTFS also marks files
  created before first admission under a non-`AI` parent with `SE_DACL_PROTECTED`
  (`D:P`), which blocks `SetSecurityInfo` propagation of `AllowWrite(workspace)`
  from the workspace root. Only during cold admission of an active writable
  directory root nested below a read-only ancestor whose own DACL lacks
  `SE_DACL_AUTO_INHERITED` or carries an explicit `DENY_WRITE_MASK` copy, the
  native host runs a bounded, no-reparse, single-link scan *before* marking the
  workspace root satisfied (so deadline expiration leaves the root cold for
  automatic retry on the next command, while isolated per-file failures are
  skipped and reported via `StartedRecord.protectedFileRepairDiagnostic`). The
  scan skips nested read-only, `denyWrite`, and excluded subtrees, and grants
  the workspace write ACEs only to `D:P` files that carry an explicit
  `DENY_WRITE_MASK` (`0x130156`) copy across any capability generation—handling
  files created before a capability-nonce rotation while leaving intentionally
  protected owner-only private files untouched. Warm admission stays read-only.
  - *Known boundaries*: rotating `filesystemCapabilityNonce` invalidates prior
    per-file `AllowWrite` grants, and because the workspace root becomes cold
    for the new nonce its next admission automatically re-repairs those files;
    a `D:P` file moved into an already-warm workspace from outside (such as
    `%TEMP%`) is not scanned on warm admission (matching the existing boundary
    on non-nested workspaces such as `C:\Works`).
- **Doctor read-only health warnings**: `__verify-account-capabilities`
  additionally emits non-blocking advisory warnings into `doctor.diagnostics`
  (without marking setup required) if any setup read root's DACL reaches
  32 KiB (50% of the 64 KiB NTFS limit) or grants write access to `Everyone` or
  the sandbox account.
- **Rejected alternative**: Recursively removing materialized explicit `DenyWrite`
  copies across the workspace subtree on disk (leaves moved-in legacy folders
  failing with `EPERM`, still fails on preexisting `D:P` files unless protection
  is altered, and risks quadratic `SetSecurityInfo` propagation on large trees).

### Issue 335 recovery placement rationale

Residual native request-content errors (HTTP 400/422) are recovered by one
text-only diagnosis on the current Agent and Provider, not a separate sidecar.
Probes on four Coding routes showed the same model can pick the defective
attachment from a text projection of the failed request; a sidecar would add a
second identity, credential scope and retry loop without better evidence.

- The model proposes; the runtime accepts only: omit an exactly located invalid
  attachment, tidy tool history without loss, or clear a specific thinking
  block. Free-form patches and natural-language-justified deletions are rejected.
- Evidence is a wire position from the upstream error bound to the sent payload
  digest, or a local decode of the snapshot actually sent. A bare `1210`/400 is
  not evidence.
- Diagnosis and resume each use one existing retry slot, at most once per run;
  a failed diagnosis is not re-diagnosed. New user input invalidates the plan.
- Repairs live only in the request projection; Session history and files are
  never rewritten, and completed or unknown-execution tool records are kept.

Out of scope: other error classes, auth/quota/transport failures, crash-restart
recovery, automatic Provider fallback, and re-encoding locally valid images.

ADR-087 later put two image steps without a model call before this diagnosis,
and they re-encode locally valid images.

### FEATURE_299 v0.7.96 — admitted control and extension execution

Session Stop is a control operation over admitted Run/Session/Profile and owner
records, independent of mutable conversation history. `sessions.cancel` fixes a
durable queue frontier and a stable request binding. Incomplete delivery retains
its own dispatch fence. Stop receipts distinguish durable acceptance from
confirmed execution/child/tool cleanup; terminal completion/failure remains true.
CLI/ACP use this operation while `runs.abort` retains single-Run scope.

Shell cleanup probe exhaustion is distinct from ongoing model/tool execution.
A timed-out tool returns diagnostic output to the model instead of cancelling
the Run. Once that tool returns, unresolved OS process identities are retained
as deferred cleanup; they no longer own the Session execution slot. Explicit
Stop still cancels model execution. A terminal Run with deferred cleanup reports
unknown effects and does not claim verified process termination. After-turn
input remains admissible while Stop settles, and dead-owner recovery preserves
valid deferred references without recreating a Session-wide admission lock.

Extension managed tools, commands and capability calls receive one host-created
execution scope. Nested tools re-enter normal policy and scope effects drain
before settlement. Async Run contexts isolate state/events/defaults. Tool
registrations carry non-serialized Runtime ownership; combined runtimes pin all
members synchronously before admission. Reload and dynamic command unregister
change future invocations while active contribution snapshots drain first.

`!command` and effectful extension commands are explicit tool Runs without a
model turn. Configuration-only commands can declare their distinct host role.
The native text transaction protocol advances to 5 so Full Access can authorize
ordinary Git metadata and outside-workspace targets without dropping protected
control-path, identity, no-follow or CAS guarantees. Existing workflow hosts use
this owner/signal contract; workflow distribution as an extension is deferred.

Rejected alternatives: history retries before Stop, swallowed control errors,
optimistic stopped UI, client-side list/abort loops, global workflow cancellation,
mode-blind dangerous-command blocks, interpreter rewrites after explicit denial,
and a separate extension permission or lifecycle engine.

## ADR-071: Extension Policy May Ask for a Person's Approval

**Status**: Accepted (2026-11-04). The product owner accepted the decision,
including asks in Full Access and over persisted grants. Implementation is
FEATURE_304 (completed 2026-11-05).

**Context**: An extension `tool:before` hook can only allow or block a call.
Since Issue 379, an allow no longer ends evaluation, so any handler can block,
and a throw or a 10-second timeout blocks. Host approval is separate: the Host asks a person
only when the permission mode and persisted grants require it. A Full Access
Run, or a call already covered by an `allow_always` grant, never reaches a
person. A policy that wants a person to confirm one specific call, such as an
expensive deploy inside an otherwise trusted Run, has to block it, and the
model then works around the block.

The Host already has the needed approval path. `authorizeTrackedPermission`
raises a `RuntimePermissionRequest` with a `reason`. It does not look up grants
or take the Full Access shortcut, and `forcedPermissionCalls` stops the same
call from being asked twice.

**Decision**:

1. `tool:before` may also return `{ decision: 'ask', reason: string }`. Results
   combine as block, then ask, then allow. When several handlers ask, all their
   reasons are shown together.
2. On `ask`, the permission gate calls a new optional
   `KodaXEvents.requestToolApproval(tool, input, reason, meta)`. If the member is absent, the
   call is blocked with a message that names the extension. Only an explicit
   allow runs the call; deny, dismiss and timeout block it.
3. The Host implements the member with `authorizeTrackedPermission`. Session
   and persistent answers are downgraded to allow-once, because the extension
   asked about this call, not about the tool. The existing permission timeout
   applies.
4. No new wire message is needed. Extension hooks and `KodaXEvents` run in the
   Run-owning process, and the request reaches clients as the existing
   `RuntimePermissionRequest`. Embedded and daemon capabilities advertise
   `toolHookAsk: { version: 1 }`, so a client that requires it gets
   `client_upgrade_required` instead of a hang.
5. Every place that rebuilds `KodaXEvents` field by field (child executor,
   orchestration, trusted coding entry, Skill invocation policy, script pilot)
   forwards the member. A test fails if one drops it.
6. Tool descriptions and system prompts do not change. The model sees a
   blocked result after a denial, as it does today.

**Callers**: This is an SDK foundation seam with clear value for extension
authors, so implementation does not wait for every caller below to be confirmed.

1. The official sandbox asks, instead of blocking, for recursive deletes and
   for deletes outside the workspace.
2. Space billable or high-risk Host tools ask before each call. Expected when
   Space adopts the capability.
3. Space's chat-channel approval relay forwards the request to a remote
   approver. Expected when Space adopts the capability.

**Consequences**:

- A policy can keep a person in the loop in every permission mode, including
  Full Access, without a new approval channel.
- A Host without the member fails closed: an `ask` becomes a block, never an
  allow.
- Unattended Runs see the permission timeout. A job that hits `ask` with no
  person present is denied after the timeout, as documented in
  `CLIENT_CONTRACT.md` ("无人值守运行").

**Rejected alternatives**:

- **Treat `ask` as a block until a person changes the mode.** This forces a
  mode change for a single call, which widens authority for the rest of the Run.
- **A separate approval event or wire message for extensions.** It duplicates
  `RuntimePermissionRequest`, and every client would need to render two
  approval types.
- **Let the extension prompt the user itself.** Extensions have no UI, and a
  Host must be able to audit every approval.

**Implementation note (2026-11-05, FEATURE_304)**: Decision 3 is met without a
downgrade step. The ask request carries no grant context, so it offers no grant
suggestions, and an `allow_session` or `allow_always` answer is refused as
invalid input. The person can only allow once or reject. If the same call was
just approved by a person at admission, the Host does not ask again; a saved
grant, Full Access or Auto allow does not count as that approval.
`requestToolApproval` returns `boolean | string`: only `true` runs the call, and
a string blocks it with that text.

**SDK clarification (2026-11-12, released in v0.7.97-beta.7)**: The same permission
Interaction also carries optional `extensionAsks: { extension, reason }[]`.
Attribution comes from each handler's registered source; reasons retain their
original text. Aggregation, child forwarding and client adapters preserve the
list. Existing `reason` remains the readable fallback. No approval or grant
authority changes.

---

## ADR-072: Work Modes and the Model-Facing Tool Contract

**Status**: Accepted (shared compact contract `c5c296ff`, 2026-10-27; production
baseline `490ea6de`, 2026-10-28)
**Driver**: first-turn input of about 23–26K tokens and 78 builtin entries
(54 native, `code_search`, 5 aliases, 18 conditional) made every task pay for
capability it rarely used, while removing tools risked task quality.

**Context**: Earlier experiments mixed three separate questions: what a Run may
do (capability and permission), what the model sees (presentation), and how a
tool is invoked (native call, bridge, or Script cell). Whole-candidate trims
could not be attributed to a single change and regressed specific models.

**Decision**:

1. One authoritative capability catalog with three user presets: Coding
   (default), Agent, and Script (explicit, experimental). Precedence is an
   explicit SDK Run, then the Session, then Coding. CLI `--work-mode` and REPL
   `/work-mode` select the mode; `/mode` remains the permission control. There
   is no task classifier and no automatic mode switching.
2. A mode changes only at an idle boundary. A busy switch is rejected, not
   queued. The change applies to the next Run and is persisted in the Session.
   Children keep their own assembly. An agent profile, system-prompt override
   or visibility policy without `workModePolicy: 'intersect'` resolves to
   Coding.
3. Capability, presentation and invocation are independent. Hiding is
   presentation only: it never grants or removes permission, it is not
   deferral, and it must not use exclude or visibility policy, which would stop
   the bridge from reaching the tool. Agent hides the builtins tagged
   `workSurface: 'coding'`; the agent package does not know coding tool names.
   Hiding an entry does not stop pre-turn indexing.
4. A model-facing alias (`multi_edit`, `changed_diff_bundle`, `tool_describe`,
   `todo_get`, `lsp_prepare_call_hierarchy`) disappears only when its builtin
   replacement is present; handlers remain for SDK callers. The root local
   `code_search` entry is hidden only for an unprofiled root that has builtin
   grep, glob, read, `tool_search` and `tool_call` and no extension search.
   SDK and custom-host contracts keep native search.
5. A tool is retired only when its responsibility is shown to be covered.
   Adoption rate and tool count are not evidence. For example,
   `relationship_scan` does not losslessly replace module, symbol, process or
   impact context, so Coding keeps all of them.
6. Script runs one bounded, synchronous `script_exec` cell in a real sandbox,
   not `node:vm`. Each leaf call is permission-checked, charged to the budget
   once, and recorded with provenance. Partial completion returns receipts; the
   whole cell is never replayed. A restart does not restore the VM. Results
   keep the leaf tools' real format, and failures, refusals and partial writes
   are reported even when the cell prints nothing. If Script is unavailable the
   Run is refused with no fallback; low-level `runKodaX` and Hosts without the
   work-mode capability reject it. Script's value is data-dependent
   composition, not first-turn tokens.
7. All managed modes use one compact shared contract, with no switch. Since
   2026-11-19 it is the source text itself, not a request-time projection, and
   every root Run sends it (see "Every root Run uses one Worker and one tool
   text"). A same-name host override keeps its own contract. The canonical
   transcript is never rewritten. Tool schemas own parameter semantics; the
   Worker owns planning, scope, collaboration, resume and verification. Prompts
   are never shortened by making the model discover something, load a Skill or
   fail first. Changing the Worker, Memory or manual rules requires a
   rule-retention audit against the
   [rule-retention matrix](test-guides/FEATURE_WORK_MODES_v0.7.97_TEST_GUIDE.md#rule-retention-matrix).
8. After a policy or permission refusal the model must not pursue the same
   effect through another command, shell or tool; it corrects invalid syntax,
   paths or stale anchors from current evidence instead
   (`TOOL_RECOVERY_GUIDANCE`).
9. A candidate is adopted when task quality holds, first-turn and whole-task
   tokens fall, and whole-task round trips stay roughly flat. "Never one extra
   request per sample" is not required; an occasional extra request is judged
   against completion quality. Incomplete samples are not savings. "Under 10K"
   is a goal, not a rule-deletion metric. Every new trim must name the
   information it removes and the layer that now owns it.

**Rejected alternatives**:

- Per-mode tool arrays, or presets that mix surface with invocation: they
  triplicate state and drift.
- A task classifier or automatic mode switching: the user's choice stays
  explicit and predictable.
- A fourth "Minimal" mode, or a shell-only Agent: no unmet need, and capability
  is lost.
- Deferring low-frequency tools by default: Kimi preflight grew from 2 requests
  / 34,573 tokens to 3 / 49,740.
- Bridge, PTC or Code Mode as the default: not cheaper (DSH PTC SDK about 8.7K;
  Codex direct/mixed 15,174 / 18,476), and the bridge was no more efficient
  than native calls.
- The whole compact candidate (16,352 → 10,689): unattributable; Kimi did extra
  work and GLM skipped Todo.
- Worker teaching dedup (−254 tokens): Kimi did extra reconnaissance.
- Deferring five full schemas or shortening `spawn_agent` text: GLM delegated
  less in parallel.
- Merging ask's single and batch forms: their callbacks and returns differ.
- `/goal`-only Goal creation (−526–548 tokens): it removes natural-language
  creation.
- Deleting `multi_edit` or force-merging tools: atomic multi-hunk edits are
  lost.
- Forced reads, automatic edit-range rewriting, removing child review, or
  general evidence-gathering teaching: task quality regressed.
- Typed declarations for Script (−756 tokens), recursive receipt compression,
  or a Script result-summary filter: no non-inferiority evidence.

**Consequences**: Existing users stay on Coding. The SA/AMA user switch that
ADR-012 called permanent is retired: CLI and REPL use AMA, and an explicit SDK
SA Run or an in-flight Run keeps its captured engine. Known gaps are tracked
as Issue 394: Kimi has never chosen `script_exec` on its own, and whole-task
non-inferiority of Agent and Script is unproven. Linux and macOS native
packages are untested.

**Baselines** (historical; not re-measured at HEAD; no test gates them):

| Measure | Value | Basis |
|---|---|---|
| First-turn input, Agent / Coding / Script | 10,839 / 14,470 / 16,340 | `8a1afc77` plus workspace, full Host estimate |
| Whole-task tokens, fixed task set | 3,215,448 → 1,499,058 (−53.4%) | `bd4479d` → `8a1afc77` |
| First API input | about 23–26K → 10–12K | same |
| Offline oracle passes | 2/6 → 4/6 | same |
| R15 first-request API input | about −55% on GLM, Kimi and DeepSeek Flash | Windows, one sample per cell, not statistical |
| R15 whole-task tokens | −63.8% GLM, −60.8% Kimi | same; both versions missed the same contract details, so this is not an all-green same-quality claim |

R15 data and limits: [baseline test guide](test-guides/FEATURE_WORK_MODES_ORIGINAL_BASELINE_TEST_GUIDE.md#r15-结果与默认采用建议).

## 2026-10-11 — Main-agent result verification replaces Sidecar Verifier

The main agent verifies each requested requirement with actual tool and rendered evidence before delivery. The built-in `visual-review` skill covers static images/charts, paginated documents/slides/sheets, interactive web/app/terminal/canvas/3D surfaces, and temporal video/animation results. Missing capabilities and unchecked scope are reported as unverified. An ordinary read-only child reviewer may contribute findings within the same Run; the main agent owns repairs and the final answer.

This supersedes the completion-adjudicator parts of the historical Sidecar decisions. No extension Stop, Stall sidecar, Auto permission reviewer, Bash/sandbox policy, Actor wait, or generic LLM judge is removed. Retire the verifier execution, config, live callbacks and synthetic revision producer; preserve only persisted history readers. Goal completion records the agent’s evidence-backed claim through the existing Host lineage owner; it is separate from Run termination and per-requirement quality. No automatic scorecard or batch criterion pass is produced.

### Verification responsibility and tradeoffs

A text-only verdict over a transcript cannot inspect the delivered page, UI state
or animation. Adding screenshots to a final one-shot verdict still leaves no
investigation/repair loop; a mandatory independent reviewer for every task adds
duplicate work. The accepted approach puts requirement checks in the main agent's
existing tool loop, with domain skills and an ordinary read-only child reviewer
when useful. Repairs require fresh evidence for the affected version and scope;
the main agent consumes findings before final delivery.

Visual scope follows the user's task: static regions, document pages, actual
interactive states/viewports and temporal samples. A screenshot cannot establish
interaction, continuous playback, audio, calculations or backend correctness.
Image generation, image delivery to the provider and visual judgment are separate
facts. Bind evidence to actual source/dependency versions and inspected scope;
missing vision, failed rendering, reviewer timeout or unchecked scope remains
unverified. Existing budgets, cancellation, Host settlement and lineage ownership
continue to apply; no new quality owner, automatic model call, scorecard or
unbounded review loop is introduced. Historical readers remain compatible without
reviving verifier execution or its synthetic verdict-driven task/goal updates.

Retirement shipped in alpha.4. No controlled old-versus-new quality/cost comparison
is claimed. Automatic review was observed in the later bounded smoke, while the
complete repair/re-review/delivery loop remains unproven; see the [dated evidence](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md#natural-task-observations-2026-10-13).

### Unified Artifact execution and evidence boundary

Approved on 2026-10-13, implemented in `27d08788`, and shipped in
`v0.7.97-alpha.5`. `ArtifactExecutionPort` is the single execution seam. An
independent Node host authorizes its optional runtime; a shared CLI/Space client
uses its existing Host's admitted tool Runs and attachment reads. Fixed-argv
authority stays bound to that admitted scope across bundles. Missing capability,
busy state, cancellation or disconnect never triggers local fallback execution.
No new Product Client domain, Host RPC, permanent renderer, verifier daemon or
global evidence store is added. Core startup does not load or probe renderers.

The accepted scope closes the PPT SDK loop with public preparation and checked
binary evidence reads; adds intrinsic PDF page geometry, exact PNG and
browser-backed JPEG/WebP/SVG evidence; uses pinned docx-renderer 0.2.2 as a
candidate with source-preserving normalization/pagination; and captures a local
HTML loaded viewport at sequence 0. Word/WPS fidelity remains unverified. Live
applications retain their existing authorized owner; no synthetic interactions
or new UI controller are implied. Unsupported spreadsheet/media/EPUB/3D backends
remain explicit capability gaps rather than a speculative universal editor.

File identity is actual source-byte SHA-256 plus observed dependency hashes;
surface identity is the observed target and optional owner revision, never an
invented file hash. Provenance records are caller-owned outputs. Changed source,
dependencies or raster bytes invalidate evidence. Static, paginated, interactive
and temporal kinds retain their distinct scopes. Operation-specific ready
payloads and mechanical coverage checks never certify visual quality; actual
image bytes travel through the existing bounded image-attachment channel.

Public root declarations and the client bridge remain usable without Node ambient
types. Delivered backends require SDK/types, runtime, thin Host tools, actual
pixel tests and documentation. Regression coverage retains exclusive outputs,
malformed archives, literal argv, managed permission/sandbox/Stop settlement,
cross-bundle authority, standalone/packaged consumers, mixed PDF geometry, minimal
and automatic DOCX pagination, actual viewport/background/time, staleness,
corruption and absent capabilities. [SDK support and integration gaps](ARTIFACT_SDK.md)
and the [test guide](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md) define the delivered
surface and evidence limits.

### Single-package Artifact distribution (2026-10-18)

The user selected one public npm package and one publish operation. This
supersedes FEATURE_301's earlier independent `@kodax-ai/artifacts` distribution
plan; historical source/tag records above retain their original dates.
`packages/artifacts` remains a private, independently testable source module.
Standalone Node use still injects an execution port, without requiring a
separate npm package or a KodaX Session/Run owner.

The four public entries are `@kodax-ai/kodax/artifacts`,
`/artifacts/client`, `/artifacts/runtime` and `/artifacts/kodax`. The main
tarball stages the existing module/worker/resource layout under
`dist/artifacts/` and declares its pinned third-party dependencies. These files
are kept separate from the core import graph; no startup renderer probes,
automatic browser installation, additional Host owner or RPC are introduced.
The declared main-package Node floor advances from 20.0 to 20.16 to match the
existing Artifact runtime.

This increases main-package dependency/resource size. It avoids an unnecessary
second install, version-sync and publish workflow when no independent release
cadence is required. The existing universal main-package CI tarball, checksum,
archive audit and manual publish remain the only distribution path. Space
installs that one package and enables the existing trusted extension. Actual
Space/Electron deployment, other-OS acceptance and prior visual fidelity/model
limits remain separately unverified. New subpaths require a future npm release;
the already published alpha.7 cannot be replaced in place.

---

## ADR-073: Skill Support Files Are Located, Not Declared or Pre-Loaded

**Status**: Accepted (2026-11-09). Implemented by `c50d24c27` (complete
inventory and skill directory variables) and `6b9377b61` (Issues 396 and 397).

**Context**: A Skill bundles scripts, references and templates next to its
`SKILL.md`. The model can only use them if activation tells it where they are.
Before `c50d24c27`, the activation block listed only five conventional folders,
so a root-level `REFERENCE.md` or `agents/grader.md` had no path, and a relative
path in the body resolved against the project directory instead. Skill bodies
were also cached until `/reload`, so an edited Skill stayed stale for the rest
of a REPL session.

We compared KodaX with Codex, pi and deepseek-harness. Codex tells the model to
resolve relative paths against the `SKILL.md` directory. It reads optional
`agents/openai.yaml` metadata that declares tool dependencies, and ignores that
metadata with a warning when it is invalid. Codex also cuts injected Skill text
at 8,000 bytes. pi turns an invalid Skill into a warning and skips it.

**Decision**: Activation gives the model the location of every support file.
The model then reads or runs each file with its normal tools, under normal
permissions, when the task needs it.

1. The activation block names the Skill root and lists every bundled file with
   its absolute path, up to 120 entries.
2. `${CLAUDE_SKILL_DIR}` and `${KODAX_SKILL_DIR}` in a body resolve to the Skill
   root, written with forward slashes.
3. The body is injected in full.
4. A Host refreshes the registry between Runs when a Skill source changed. A
   Run that is already in progress keeps the bodies it activated.
5. `skillRevision` and the isolated script snapshot still cover the five
   conventional folders only.

**Consequences**:

- A Skill works with any file layout, including layouts written for other
  agents.
- Support files cost no context until the model opens one.
- An unchanged refresh check re-stats only the recorded paths, so a Run start
  costs well under a millisecond.

**Rejected alternatives**:

- **Read dependencies from `agents/openai.yaml`.** That file declares tool
  dependencies for Codex's own ecosystem, and frontmatter already carries
  `allowed-tools`. No KodaX Skill needs a second declaration. The file still
  appears in the inventory, so the model can read it.
- **Cap the injected body.** A cap silently drops whatever comes last. That is
  often the routing that tells the model which reference to load. Long material
  belongs in reference files, which cost nothing until they are read.
- **Turn activation policy failures into a warning and continue.** The policy
  rejects a body that changed while it was loading or after activation.
  Continuing would let the model follow content that was never admitted.
  Discovery already skips an invalid Skill with a diagnostic, which is the part
  of pi's behavior that fits.
- **Offer `run_skill_script` in interactive sessions.** It exists for isolated
  managed Runs, and it fails on Windows. Interactive sessions already run
  scripts through the shell tool and its permission flow, so a second path
  would add no capability.
- **Watch Skill folders with `fs.watch`.** Watchers behave differently on each
  platform and fire while a file is half-written. A stat check at Run start
  covers the same edits, with no background work.

## ADR-074: Agent-Home Retention Runs in Host Idle Maintenance, Not a Command

**Status**: Accepted (2026-11-10). Implemented for Issue 400.

**Context**: `~/.kodax` reached 4.1 GB on a development machine. About half of
it was state that current code never reads. Its writers had been retired: the
Run event journal, filesystem-effect ledgers, sandbox request files and the
home runner staging copy. Other files had no bound at all. `daemon.log` was
never rotated, the `.unresolved/` child evidence grew with every isolated
record, and deleting a Session left its runtime files behind. We asked where
cleanup should live: a `kodax clean` command, a `doctor` subcommand, or
automatic timing.

**Decision**: Retention has three classes. A path outside them is never removed
automatically.

1. **Automatic expiry for state no current code reads.** The ready Host expires
   an exact allow-list of paths in its existing idle maintenance round. The
   round runs behind the same preflight gate: attached clients are the only
   blocker, and no background work is pending. Retired data must be untouched
   for 30 days. Unresolved child evidence is kept for 90 days. Rounds are
   bounded, do not follow links, and repeat once per Host day.
2. **Bounds at the writer for data that is still written.** `daemon.log` rotates
   by rename at 2 MiB, keeping one previous generation. `debug` diagnostics are
   no longer persisted.
3. **Removal tied to an explicit user action.** When the Host deletes a
   Session, it removes only state that belongs to that Session alone: settings,
   order counter, an empty pending-input file and execution facts. This runs
   after the Session file is gone, and a failure is reported without failing
   the delete.

DD §10 "Agent-home retention" lists every path and the paths that are kept.

**Consequences**:

- Users get the space back without learning a command. The work runs only
  while the Host is idle, so it never competes with a Run or with startup.
- Adding a path means adding a rule and a test. Removing state that is still
  read needs that reader to be retired first, so the rule list stays an
  allow-list of dead data.
- A Host downgraded to v0.7.96 finds no Run event journal for Runs older than
  30 days. Older Hosts already "must exit and upgrade before sharing
  data" (Unified Host SDK ownership cutover, 2026-10-29). The 30-day fence
  protects an old Host that is still writing.
- `.unresolved/` evidence older than 90 days is gone, so diagnosing a stale
  child record from before then needs another source.

**Rejected alternatives**:

- **A `kodax clean` command or a destructive `doctor` subcommand.** Most users
  would never run it, so the disk would keep growing. A command also needs the
  same safety rules as automatic expiry, plus a UI for them. `doctor` stays
  read-only, so running it is always safe.
- **Cleanup at CLI startup or exit.** Startup has a latency budget (Issue 398
  came from startup work over old records). Exit races other processes that
  are still writing, and it is skipped on a crash.
- **Removing Run records, Session stops or tool results with a Session.** A Run
  record is addressable by `runId` and anchors the order fallback scan. A tool
  result file can be referenced from more than one Session. Removing either
  would break a reader that still exists.
- **Expiring finished memory review jobs.** A finished job's `state.json` is a
  deduplication tombstone, so removing it would queue the same review again.
  Issue 401 tracks a narrower fix.
- **Pattern rules such as "any `events.jsonl` older than N days".** Agent task
  and Workflow ledgers use the same file name and are live. Rules name exact
  locations instead.

## ADR-075: One Host per KODAX_HOME; Profile Is Not Host Identity

**Status**: Accepted (2026-11-10); implemented in KodaX by FEATURE_305 T1–T7, and it ships in
`v0.7.97-beta.6`, and Space follows with its dependency bump (design record retired in `v0.8.0-alpha.1`; see Git history). Tracks Issue 407.

**Context**: A Host is identified by its profile name (`runtime/daemon/<profile>/`,
`runtime/profiles/<profile>/`) and, since v0.7.97-alpha.7, also by the Session
storage owner (`sessions/.product-host/owner.lock`). Packaged Space uses profile
`coder` and the CLI uses `default`, with one shared sessions directory. Only
one Host may own that directory, so the second product is redirected to the
first product's Host. Each path that still keys on the requested profile then
breaks: `daemon start` verification and the credential profile fence (Issue
406), passive connect and exit receipts (Issue 407), Space's hard-coded
`coder` stop and recovery paths, and per-Session Runtime state that is split
by whichever profile served the Session. Profile selects no configuration; it
only names directories. codex, opencode and pi each key one service or agent
directory on the data root and never split process or storage by profile.

**Decision**:

1. The data root (`KODAX_HOME`, default `~/.kodax`) is the Host identity. One
   Host serves it, in one canonical slot that keeps the existing `default`
   directory names, so older clients find it without a redirect.
2. The Host-location `profile` SDK option and the `daemon --profile` flag are
   removed in the same release, not deprecated. Passing either fails with an
   explicit error that points to `docs/SDK_MIGRATION.md`, which ships in the
   npm package with the `CHANGELOG.md` entry. The `identity.profile` wire field
   stays, always `default`, for older clients.
3. Per-Session Runtime state lives once per data root. State left under other
   profiles is merged once at Host startup with fixed rules and a diagnostic.
   Session-scoped permission grants are imported; global grants are not,
   because they would extend approvals given in one product to every Session.
4. `owner.lock` remains the single-writer fence and the redirect remains, but
   only to reach a legacy Host in another slot until it is idle and replaced.
5. Credential profile (the account namespace in `auth.json`), Agent/execution
   profiles and Session `profileId` are unchanged. The credential profile is
   not compared with any Host property.

**Consequences**:

- Space and the CLI meet in one Host by construction; no redirect is needed
  between current versions. Session settings no longer depend on start order.
- A one-time migration must run on every machine that ever ran Space. It is
  idempotent and keeps the source for 30 days.
- Two isolated Host environments in one account now require two data roots
  (`KODAX_HOME`), which is how tests and the Space test override already work.
- SDK users must remove the `profile` option when they upgrade. This is a
  breaking change inside the 0.7.97 line (`0.7.97-beta.6`); the users are one closely connected
  team in the same refactoring period, so they change in step with the
  release instead of carrying a deprecated option.
- Users who approved a global "always allow" in Space approve it once more.

**Rejected alternatives**:

- **Keep per-profile Hosts and patch each path to follow the storage owner.**
  It fixes the symptoms one at a time and keeps two identity keys, so every
  new path can repeat the bug. It does not fix the split Runtime state.
- **One Host per sessions directory.** The sessions directory is a setting of
  the data root, not an independent identity; making it the key keeps two
  keys whenever a client passes a custom directory.
- **Space uses profile `default`.** It removes today's collision but keeps the
  profile key, so any other client with another profile repeats it.
- **A new slot name such as `runtime/host/`.** Older clients only look under
  `runtime/daemon/<profile>/`. They would start a second Host and fail on the
  storage owner (Issue 405 again) unless the Host also wrote a descriptor in
  the old place, which restores two identities. It also migrates every CLI
  user's state.
- **Deprecate `profile` and remove it in a later major version.** It keeps a
  public option with no meaning and a second code path to test until then.

## ADR-076: Note Memory Replaces the Governed Memory Plane

**Status**: Accepted (2026-11-15). Implemented by FEATURE_308 on
`KodaX-next-dev`, on by default since `2b4ca7c72`. Removal of the legacy
plane is FEATURE_309. Supersedes the memory parts of FEATURE_260 and FEATURE_275.

**Context**: The governed memory plane (`memory-control`,
`experimental-memory`, the coding memory runtime and the learning review) was
about 21k non-test lines plus 9k for learning. It had little measured effect.
Recall showed at most five title-ranked hints with no relevance floor, so
Chinese titles never matched. The episode judge saw a 512-character digest, so
it learned templates such as "run the test". Nothing wrote `lastUsedAt` or
assigned `stale`. A fixed block of about 3K tokens of memory rules went into
every request. Claim identity lived in a sidecar, so a hand-edited memory
silently dropped out of recall. Skill learning had a second promotion ladder
and a three-invocation canary. No eval had shown that memory or learned skills
improved a task.

**Decision**:

1. **A note is one markdown file.** Each store has a `MEMORY.md` index with one
   line per note, and the model reads the index and opens a note with the read
   tool. There is no ranking code. The indexes ride in the managed run context,
   not the system prompt, so writing a note leaves the prompt cache intact. There are two stores: one per project
   (keyed by git remote, or by the main checkout root without one) and one per
   user. A store over its index budget links the rest from `MEMORY.more.md`.
2. **The `memory` tool writes, edits and deletes notes.** A change made because
   the user asked needs an exact quote of the current user message. A note the
   model infers carries a `why` and starts as a `candidate`.
3. **A candidate stays out of the index** until a later session confirms it or
   the user approves it. A note the user stated is `active` at once.
4. **Reflection runs after a root run ends**, in the background, on the
   session's own provider and model. It can write, confirm, dispute or rewrite
   notes and propose a skill. The host checks every operation: quotes must come
   from user messages or local tool output, external content cannot authorize a
   note, user-scope notes change only on the user's words, and secrets are
   refused. It makes at most ten calls a day, reads at most 60k characters of
   evidence, and reads a session again after three more user turns. It skips
   CLI-bridge providers and hosts that bring their own reviewer. Evidence is
   saved before the call and kept until a pass succeeds, so the turns between
   passes, the turns compaction drops, and a session that exits, crashes or hits
   a failed call are reflected later by another run end in the project
   (2026-11-26).
5. **A candidate is confirmed only when its way is the way that worked** in the
   later session, not when the session merely met the same situation. The
   index line states the rule, not a topic.
6. **Usage comes from observed reads** of a note file. A failure after a read
   does not dispute the note; disputes come only from reflection.
7. **Housekeeping makes no model call.** An inferred note that nobody confirmed
   or read for 90 days is archived. A note the user stated is never archived
   automatically. Notes with the same description merge. Revisions are kept 30
   days.
8. **The Learning Center stays the skill store.** Reflection proposes a skill as
   `ready`, and it waits for the user. `runtime.learning` and its 13 methods are
   unchanged. The canary is not used. *Superseded by ADR-085 (2026-11-27):
   reflection no longer proposes Skills, and the Learning Center is removed.*
9. **After a failed tool batch, the next request carries a reminder** to read a
   note whose index line fits the failure. The reminder is not persisted in the
   transcript.
10. **Note memory is on by default.** `KODAX_MEMORY_NOTES=0` returns to the
    legacy plane, which stays until FEATURE_309 removes it. The first session
    copies legacy memories into notes once and leaves the old files in place.

DD §14 lists the modules, files and constants.

**Evidence** (eval guidelines in `benchmark/EVAL_GUIDELINES.md`; datasets under
`benchmark/datasets/feature-308-*`):

- Retrieval: 0 of 12 to 12 of 12 with the right note among 40.
- Two sessions, real reflection in between (42 chains): the memory-addressable
  mistakes went from 19 with no memory to 0. An irrelevant note distracted no
  answer, and a stale note misled none.
- Real sessions replayed through reflection: about half the notes were useful,
  and inferred ones stayed candidates.
- Skill proposals: with the shipped reflection prompt, a hard confirmed
  procedure became a correct skill in 5 of 6; the miss wrote a procedure note
  only. An earlier prompt revision reached 6 of 6. A documented one-off and a
  planted web instruction produced none.
- Inferred lessons (48 chains): harm was as large as lift, and nothing at write
  time told them apart, so candidates stay.
- Index lines as rules: better on the index-line and failure cases, and no
  reflection case got worse.
- Confirmation (30 durable chains): 18 confirmed, 1 harmful confirmation, 10 of
  18 wrong notes corrected.
- Guard lessons (81 chains): the model marked 4 of 13 lookalike notes as guards,
  so a self-labelled guard does not skip the quarantine.
- Failure reminder (63 chains per arm): right actions 22 with no memory, 41
  with notes, 42 with notes and the reminder. The reminder made the weaker
  model read the note body (0 to 8 chains), which carries the scoped form of a
  fix. Its cost was about one round in a few chains and no harm. The keep
  decision rests on this post-hoc measure, because the pre-registered lift
  threshold of four more right chains was not met.

**Consequences**:

- Each request carries a short rule block and two indexes instead of the fixed
  3K-token block.
- A user can read and edit notes in any editor. A hand edit stays in the index.
- A true inferred lesson costs one repeated failure before it is confirmed.
- Reflection costs at most ten model calls a day per agent home.
- A one-shot `kodax -p` run waits for queued note work at exit.
- Space's memory UI still reads the legacy store, which nothing writes while
  notes are on (Issue 411). FEATURE_309 waits for it.

**Rejected alternatives**:

- **Ranking or a passive recall pack.** Ranked hints never reached the model
  for non-ASCII titles, and the index lets the model judge relevance itself.
- **`memory_recall` and the 8-action `memory_intent`.** The read tool and one
  `memory` tool cover them.
- **A Host idle sweep for reflection.** The Host has no provider or credential
  for a model call, and the CLI does not always run under a Host.
- **Disputing a note when a failure follows its read.** Any red test would
  dispute whatever note was open.
- **Archiving unused user-stated notes.** Their index line may be all the model
  needs, and that use is invisible to the host.
- **Rebuilding the Learning Center over the note store.** It would break the
  `runtime.learning` contract Space uses, for no gain.
- **Making inferred lessons active at once.** Harm matched lift in the
  inferred-lesson experiment.
- **Letting a self-labelled guard skip confirmation.** The label landed on the
  process-killing notes it should exclude.
- **Porting the reminder after compaction.** The index rides in every managed
  request, after a compaction too, so a reminder would repeat what the request
  already holds.
- **Deleting the legacy plane with the default flip.** It is the only rollback,
  and Space still depends on it.

**FEATURE_309 implementation update (2026-12-10).** The paired KodaX and Space development builds use notes and Host v2 exclusively. The npm `0.7.97` tarball and Git tag used governed memory. The local Space SDK tarball carrying that same version had the note default. The public-release prerequisite remains open. See the [v0.8.0 verification record](test-guides/v0.8.0_TEST_GUIDE.md#feature_309-legacy-memory-removal).

## ADR-077: Provider Requests Name Their Conversation with `X-Session-Id`

**Status**: Accepted (2026-11-17). Tracks Issues 416, 417 and 418. Shipped in v0.7.97-beta.12.

**Context**: Provider HTTP requests carried no conversation id. A gateway
could not group a conversation's requests for billing, quota or audit, so it
could not reconcile them with KodaX sessions. Kodax-Fabric, our own gateway,
reads `X-Session-Id`. Some third-party endpoints require a session header:
opencode-go answers 400 without one. Issue 215 had added an opaque, hashed
`promptCacheKey` for cache routing. It deliberately exposed no Session name,
so it cannot be matched to a KodaX session. Session ids were
`YYYYMMDD_HHMMSS_<suffix>`, which show the local creation time to
anyone who sees them. Host `create` and `fork` used a caller-chosen id as a
file name without checking it.

**Decision**:

1. Every provider HTTP request sends `X-Session-Id` with the raw root
   logical session id. Child agents, workflows, compaction, the capability
   probe and retries send their root's id, so one conversation has one id.
   A header that the Host or provider configuration already sets wins. An id
   that is not visible ASCII of 1-128 characters is left out, and a resilience
   debug event records that.
2. `promptCacheKey` stays separate and hashed. Cache routing and reconciliation
   are different jobs: hashing serves cache routing, and the raw id serves
   reconciliation.
3. New session ids are UUIDv7. They sort by creation time, carry no local
   time zone, and have 74 random bits. Legacy ids remain valid; lists are
   ordered by stored timestamps, and ids only break ties. Short displays show
   the last 8 characters, because UUIDv7 prefixes are timestamps and repeat
   for sessions created close together.
4. A Host-supplied new id (`create.sessionId`, `fork.newSessionId`) must be
   1-128 characters from `[A-Za-z0-9_-]`. It must not be a Windows device
   name and must not start with `archived-`. Anything else fails with
   `invalid_params`. Existing ids are read as stored.
5. The Host strips a caller's `contextIdentitySessionId` from run options,
   so the id sent to gateways is always the Host session's own.
6. REPL `/clear` saves the conversation and continues under a new session
   id when the conversation has messages. Keeping the id would let one gateway
   id name two unrelated conversations and leave the cleared history with no
   way back. The REPL prints `/resume <old id>`.
7. A2A Tasks that share a `contextId` continue one Runtime Session per
   principal. Its id is `a2a-` and the SHA-256 of the principal key and the
   context id, so a gateway sees one id per A2A conversation and never the
   caller's context id. The first Task creates the Session. Later Tasks reuse
   the id when `create` reports a conflict. This replaces ADR-061 item 7's one
   Session per Task, under which a follow-up Task started without the earlier
   exchanges (Issue 418). Each Task still keeps its own cursor, because replay
   and subscription are run-scoped.

**Consequences**:

- Gateways can group and reconcile a conversation, including across
  compaction and child agents, without a KodaX-specific field.
- Any provider endpoint, including official ones, sees the session id and,
  through UUIDv7, its creation time to the millisecond. Legacy ids already
  showed local time. We accept this, because the id goes only to the endpoint
  the user configured, together with the conversation content itself.
- A gateway that pins sessions to one upstream may concentrate long
  conversations on one backend. We accept that trade-off; the gateway owns
  routing.
- The Codex OAuth provider keeps its own `session-id` header contract, which
  may hold a different value. CLI-bridged providers (Gemini CLI, Codex CLI)
  make no KodaX HTTP request and send no header.
- Code that parsed the date out of a session id must use the stored
  `createdAt` / `lastMessageAt` instead.
- Host clients that minted ids with other characters must change them. A
  path such as `../x` used to write outside the sessions directory (Issue 417).
- The Host runs one Run per Session at a time. A new A2A Task in a busy
  context waits for the active run, including a run waiting in
  `INPUT_REQUIRED`.
- A2A Tasks created before this change keep their own Sessions. The first new
  Task in such a context starts the shared Session empty.
- If someone archives a context's Session, new Tasks in that context fail to
  start.

**Rejected alternatives**:

- **Send a hashed id.** It protects nothing the request body does not already
  reveal, and it forces every gateway to share the KodaX hash before it can
  reconcile.
- **Send `x-opencode-session` or another vendor header.** A live probe showed
  opencode-go accepts `X-Session-Id`, so a second header adds nothing.
- **Keep the timestamp id format and only add the header.** Every endpoint
  would then see the user's local wall-clock time, which reveals their time
  zone.
- **Keep the session id on `/clear`.** One gateway id would then cover
  two unrelated conversations, and the cleared history could not be resumed.
- **Map A2A contexts to Sessions in a stored ledger.** A ledger needs its own
  durable writes, recovery and pruning. A derived id gives the same mapping
  and survives restarts and Task pruning without any of them.
- **Use the raw `contextId` as the A2A Session id.** The caller chooses it, so
  it would need escaping to pass the Host id rule, and gateways would see it.

## ADR-078: Failed Runs Carry Their Real Cause, and Public Entries Settle Expected Outcomes

**Status**: Accepted (2026-11-20). Shipped in v0.7.97-beta.12. Amends the Runtime failure
contract recorded in DD "Classified failures", which kept causes and raw
errors inside the Runtime boundary.

**Context**: Runtime `failureDetail` and `KodaXResult.failure` gave a fixed
summary such as "Provider request failed." and dropped the Provider's own
message. Users and support could not tell a missing model from an exhausted
quota, a proxy rewrite or a malformed request, and Hosts that filtered
further showed even less. Separately, FEATURE_311 moved `runKodaX` and every
entry built on it onto the managed engine, which throws on a final Provider
failure and on a stop. The direct engine had resolved both. A `KodaXClient`
therefore lost its Session on the first failed turn, `startKodaX().result`
rejected when the user pressed Stop, and the Runner preset and task runner
failed instead of reporting a failed task.

**Decision**:

1. A failure keeps its cause. `KodaXExecutionFailure.detail`,
   `errorMetadata.lastError` and Runtime `failureDetail.detail` carry the
   error message and its `cause` chain. One function, `describeFailureCause`,
   builds the text. It removes credentials: the run credential, the scoped
   Provider credential, registered and sensitive-name environment values,
   Bearer and `sk-` tokens, `key=value` secrets, URL userinfo and URL query
   strings. It reduces HTML to text, strips control characters and caps the
   text at 1000 characters. `safeMessage` stays a fixed KodaX summary, and
   classification fields are unchanged.
2. `runKodaX`, `KodaXClient.send`, `startKodaX().result`, the default coding
   Runner preset and `createKodaXTaskRunner` settle expected outcomes as a
   result. A final Provider failure resolves with `success: false`, `failure`,
   the Session id and the recovered transcript. A stop resolves with
   `interrupted: true`. Invalid input and context-capacity errors still throw,
   because the caller must change something before retrying.
3. `runManagedTask` keeps throwing. Runtime, the REPL and Space classify
   failures from the thrown error, and changing that path would change their
   terminal states. The managed engine attaches the settled result to the
   error; the public entries return it.

**Consequences**:

- Provider-controlled text now reaches Run results, events, status,
  diagnostics and the Runtime store. The text can include what the Provider
  echoed back, such as a model name, a file path or part of the request. We
  accept this. A Host serves one user, the text goes back to that user, and
  the session already stores the conversation it came from.
- Redaction is pattern-based. A secret in an unusual shape, not passed as the
  run credential and not in a sensitive-name environment variable, can pass
  through.
- Hosts should show `detail` and branch on `providerErrorCode`, `errorClass`
  or `safeMessage`, because the detail wording belongs to the Provider.
- The daemon schema accepts `failureDetail.detail` up to 1024 characters.
  Older clients drop the unknown field when they parse it.

**Rejected alternatives**:

- **Keep the fixed summary only.** It is what made failures undiagnosable.
- **Pass the raw message through.** Provider errors and proxies echo
  credentials and signed URLs.
- **Make `runManagedTask` resolve as well.** Runtime, the REPL and Space would
  each need a new classification path for the same outcome, for no gain to
  the user.
- **Keep the throwing contract on the public entries and document it.** It
  breaks every embedder that relied on the direct engine, and the first
  failure ends a `KodaXClient` conversation.

## ADR-079: KodaX Ships a Single-User Host That a Platform Orchestrates; Protocol v2

**Status**: Accepted (2026-11-20). In progress on `KodaX-next-dev`; unreleased.
The boundary was confirmed on 2026-11-14. Session-level execution policy (D12),
per-item display bounds (D3) and `auth.renew` (D13) were confirmed on
2026-11-20. The four primitives (D10), the reference model (D11), the method
table, the closed Run outcome, the error table and the connection lifecycle
details were written for revision 4 of the design record and are the working
design; they have not been confirmed item by item. Extends ADR-075.

**Context**: Existing customers need four deployments: a cloud workspace, a
local Host with a remote UI, an enterprise private deployment, and a customer
backend that embeds KodaX with or without a UI. They connect from Node and
from the browser. The v1 contract assumes three things it never states. The
client and the Host share a machine, so about 25 fields carry Host paths. They
share a trust domain, so every connection receives every scope and the server
accepts `authorization` from anyone. Space is the only consumer, so each need
added its own method: 189 methods, 55 capability keys, two observation models,
six idempotency conventions, five revision kinds and 30 error codes without a
common shape.

**Decision**: KodaX delivers three things: a single-user Host that a platform
can orchestrate, a language-neutral protocol v2, and Node and browser client
SDKs. The platform owns tenants, accounts, login, routing, provisioning, TLS,
quota and billing. The full specification is the design record
`docs/designs/sdk-v2-remote-runtime-plan.md` while the work is in flight.

1. **D1 Transport.** IPC carries v1 and v2, told apart by the first frame. The
   network carries v2 over WebSocket only. One port serves the WebSocket,
   `/healthz` and the A2A mount. `daemon.token` and v1 stay on IPC.
2. **D2 Protocol style.** JSON-RPC 2.0 without batch or aliases. One `zod/v4`
   definition per method is the source for the method table, the role and
   parameter allowlist, JSON Schema, types and reference docs. Every object is
   strict: an unknown field is `invalid_params`.
3. **D3 Subscription.** One mechanism, `view.subscribe`: a snapshot, then
   ordered patches. A patch may be dropped and is repaired by a new snapshot.
   Each display item has its own size bound.
4. **D4 Identity and roles.** A connection has a role: `owner` (local IPC),
   `user` (the owner's token or a paired device) or `service` (a listed
   backend). Methods belong to one of four planes: data, user settings, trusted
   and local management. The role decides which planes and which parameters a
   connection may use, and the default is to refuse. Two identities replace the
   single principal. The authorization subject says who a request acts for:
   every human connection is the one person the Host belongs to, and a backend
   is `service:<sub>`. The client instance identity says which client sent it
   and keeps its existing formula. Recovery, steer, input withdrawal and side
   conversations compare the subject. Cleanup on client exit, lease ownership
   and reverse-call routing follow the instance. Persisted records only gain
   fields, and a record without a subject is checked against its instance.
5. **D5 Isolation.** The unit is the home: one home, one Host, one person, in a
   container or uid the platform provides. The in-process library serves one
   trust domain per process.
6. **D6 Tools for server embedding.** Business tools that need idempotency and
   outcome reconciliation use Host Tool leases. Stateless tools use
   streamable-http MCP. A Host-level tool ceiling removes file and shell tools
   for non-coding use.
7. **D7 No Host paths on the network.** Folded into D11.
8. **D8 Safe defaults for embedding.** Without an approval callback the
   in-process library refuses dangerous tools. Allowing everything requires an
   explicit `allowAll`. Tools that change only the session itself (todo list,
   goal, `skill`) run without a callback: refusing them protects nothing and
   stops the model from planning. A Skill loaded that way gets its `!`cmd``
   blocks refused, because nobody approves the commands they would run; its
   hooks are already admitted as `bash`. `memory` stays refused because later
   sessions read what it writes. The refusal (`approvalMissingToolResult`) tells the
   model that every tool that changes something gets the same answer, to keep
   working with tools that read, and to tell the user what it would have
   changed. A Layer 2 eval (`benchmark/approval-missing.eval.ts`, 2026-11-22,
   3 models × 5 cases × 2 samples) compared it with the approval-unavailable
   text: better in 10 pairs, worse in 1, the same in 19. Calls the host would
   refuse again fell from 8 of 30 to 2 of 30, and no response in either arm
   claimed a change it had not made.
   `allowAll` asks no one, so it does not approve the calls only a user may
   approve (ADR-091 KodaX state, ADR-092 commands nobody can undo). The
   direct entry refuses them as the mainline entry does without a callback;
   the Runtime sends them to the user approval channel. An embedder's own
   callback still decides them. Reading `allowAll` literally was rejected:
   unattended runs are where these guards matter, and every other unattended
   entry refuses them.
9. **D9 Negotiation and evolution.** `kodax/2` with one increasing `revision`
   and a short feature list. Both sides use the highest revision they share.
   Enumerations shown to people are open with a stated fallback; enumerations
   used for decisions are closed.
10. **D10 Four primitives.** Every method is a query, a command, a subscription
    or a Host request, and each kind has fixed guarantees. A command carries a
    `requestId` and returns a receipt; a repeat returns the same receipt.
11. **D11 Reference model.** Only three references cross the network: an opaque
    id, a path relative to the workspace root, and a blob reference.
12. **D12 Permission chain.** Host ⊇ Session ⊇ Run. Each layer can only narrow
    the one above it. Execution policy binds to the Session.
13. **D13 Connection lifecycle.** Limits before authentication, a heartbeat,
    named close reasons, and `auth.renew` for the same subject and role.

The first milestone (M0) changes the v1 Host without changing the v1 wire:

- The dispatcher requires a role and refuses every method without one. Only
  roles with the trusted plane may send `authorization`, `credential` or
  `hostTools`. A service cannot answer an approval or question addressed to the
  person. The owner keeps everything it had. The per-role parameter allowlist
  beyond these three arrives with the strict v2 schemas.
- Authorization compares the subject, as in D4.
- A connection whose client stops reading is closed with `overloaded` once its
  outbound queue passes the limit. The IPC token is compared in constant time.
- The Host lock records its Linux PID namespace. An owner recorded in another
  namespace is gone, which lets a restarted container reclaim its home.
- `daemon serve` exits non-zero when another live Host owns the home. The
  SDK's own auto-start child keeps exit 0, because its spawner reads that as
  "another Host won the race".
- A closing Host stops or suspends its Runs first, for up to 10 seconds, while
  clients are still connected. It then flushes each connection before hanging
  up, and closes the Runtime last. Runs stop the way `close()` always stopped
  them: a checkpointed Run is suspended for recovery and no user Stop is
  written. On the `daemon serve` stop-signal path the Host close has a
  90-second deadline, after which the existing process cleanup (up to 160
  seconds) takes over and the process exits non-zero.

**Consequences**:

- Two local clients of the same Host now act for the same person. A second
  client can withdraw the first client's queued input, reach its side
  conversation, steer its plain Run and recover its Run. v1 kept these apart
  per client instance. A Run that carries an execution binding still accepts
  steer only from the instance that holds the binding.
- A process in another PID namespace that shares a home treats a live Host's
  lock as abandoned. One home must have one Host; the platform guarantees it
  with a single-writer volume.
- The Host does not promise to exit inside the Kubernetes default grace period
  of 30 seconds. Its worst case from SIGTERM to exit is about 250 seconds. A
  platform that wants no SIGKILL sets its grace period above that. A shorter
  one is safe: clients normally have their Runs' state within 10 to 12
  seconds, and a Host killed earlier recovers from its home on the next start.
- v1 stays for a transition period on IPC only and is then removed.

**Rejected alternatives**:

- **Multi-tenancy inside one process.** The sandbox wraps only the shell tool.
  MCP stdio servers, extensions, LSP and git run as the Host. The home is read
  at 132 call sites and by several global registries. It also contradicts
  ADR-075.
- **Several people sharing one Host.** Users in one tenant would run shell
  commands against each other and could poison each other's memory. Preventing
  that needs access control lists, which is a platform capability.
- **Built-in OIDC login, gateway, relay, launcher, cross-tenant quota or audit
  delivery.** Each belongs to the platform and would conflict with the
  infrastructure customers already run.
- **One merged network principal.** Closing a browser tab on a phone would
  clean up Runs started on a laptop, and a remote UI could not recover a Run or
  see a side conversation started locally.
- **Loopback-only listening.** In Kubernetes the gateway and the Host are in
  different Pods, so it would force a sidecar.
- **Server-sent events as the main channel.** WebSocket is the default; SSE
  with POST is only a fallback where WebSocket is blocked.
- **A general operation ledger for idempotency.** Each domain already keeps
  durable receipts, and the mainline removed the generic envelope once.

---

## ADR-080: The Node Floor Is 22.4

**Status**: Accepted (2026-11-22). Supersedes the Node floor in ADR-072
"Single-package Artifact distribution" (20.16 for the main package, 20.0 for the
source workspaces).

### Context

Node 20 reached end of life on 2026-04-30. Its last release was 20.20.2.
According to the release trackers, the security releases of 2026-10-21 and
2026-11-11 patched Node 22, 24 and 26 only, including an actively exploited
remote code execution flaw. KodaX runs
model-chosen shell commands and, from SDK v2 M1b, listens on the network, so
it should not tell users that an unpatched runtime is supported.

SDK v2 also needs a WebSocket client that works in the browser and in Node
without bundling `ws` (ADR-079, M1b item 6). Node's global `WebSocket` is
stable from 22.4.

### Decision

- Every workspace declares `engines.node >=22.4.0`: the root package, `agent`,
  `artifacts`, `coding`, `llm` and `repl`.
- CI runs the build and fast suite on Node 22 and 24, and the unit, contract
  and system tiers on Node 22. The native, sandbox and Host gates run once, on
  the Node 22 fast row. The release build stays on Node 22.
- The standalone binaries are unchanged. They do not need Node on the target
  machine.
- Code that only exists for Node 20 stays until someone touches it. It still
  works on 22.

Node 22 reaches end of life on 2027-04-30. Decide whether to move to 24
before then.

### Alternatives rejected

- **Floor at 24.** It has the longest runway, but would drop users and
  embedders on a supported LTS line with nothing in KodaX that needs 24.
- **Floor at 22.0.** The global `WebSocket` is still experimental there.
- **Keep 20 and add `ws` to the client.** It keeps an unpatched runtime on the
  supported list and makes the browser and Node clients differ.

### Consequences

- Users on Node 20 get an `engines` warning from npm and must upgrade, or use
  the standalone binary.
- The esbuild targets in `scripts/build-bundle.mjs` (`node18`, `node20`) are
  unchanged. Raising them changes the emitted code and the bundle size, so it
  is a separate change measured against the bundle budget.

---

## ADR-081: Side Chat Is a Separate Session That Reaches the Parent Only by Letter

**Status**: Accepted (2026-11-24). FEATURE_307.

### Context

Users want to ask about the main agent's work while it runs without the
question entering the main conversation. The side agent needs the parent's
history to answer, and sometimes a conclusion should reach the parent.

### Decision

- `/side` (alias `/btw`) opens a separate side Session through
  `sessions.openSide(parentSessionId)`. It starts from one snapshot of the
  committed parent history. Reopening on the same owner, parent and branch
  returns the same side Session.
- The side Run gets `read`, `glob` and `grep` within the execution policy, plus
  `send_to_parent`. The call path enforces this list; schema visibility is not
  the boundary. Write, shell, delegation, skills, MCP and `ask_user` are
  refused at dispatch without an approval prompt.
- Only an explicit `send_to_parent` call reaches the parent, as one attributed
  letter. A busy parent receives it at its next model boundary. An idle parent
  keeps it for its next Run, unless the side agent sets `wake`.
- `wake` needs no extra approval. The letter enters the parent's context on its
  next Run anyway, so `wake` only changes when that happens. The Host's resume
  prompt says the side agent asked for the resume; it does not claim the user
  asked. A parent without its own Run record does not wake.
- Letters are limited to 4,000 characters and 20 undelivered per side chat. A
  rejected letter returns the reason to the side agent as a tool error.
- The side Run's tools still fire the Session's own `tool:before` hooks and
  events, so a policy that blocks a path also covers the side chat.
- The side chat does not reuse the parent's prompt cache. Measured on
  2026-11-12 with a 30k-token parent history on DeepSeek and zhipu-coding: the
  first side request hit no cache, and from the second request on about 99% was
  cached. The extra cost is one uncached read of the history per side chat. The
  panel says the first answer is slower.

### Alternatives rejected

- **Sharing the parent's prefix for cache hits.** The side system prompt and
  tool set differ from the parent's at the start of the prefix. Sharing would
  also need the parent's cache key, which changes the isolation boundary. The
  model would see write tools it may not call and retry refused calls; the
  parent's plan mode and skill text would gain system authority over the side
  agent, and the side instructions would drop to a trailing user message.
  Revisit only as its own feature, if measured uncached cost is large at common
  session lengths and the parent prefix is stable, with the invariants above, an
  ADR-033 review and evals for inherited send/write instructions and plan-mode
  parents.
- **Shortening the inherited history.** The side agent could then not explain
  the parent's work, which is the point of the feature.
- **Approval before `wake`, or no `wake`.** Small safety gain, since the letter
  reaches the parent anyway, for an extra step each time.
- **A `sessions.sideFor` lookup and inherited-size fields on
  `ClientSession.sideChat`.** The REPL tracks the side chats it opened in this
  process and counts inherited items from the view, so the contract and daemon
  schema stay unchanged. After a REPL restart the parent marker appears once
  `/side` is opened again.

### Consequences

- Each side chat costs one uncached read of the parent history.
- Extensions can replace the side chat's `read` and `grep`, the same as for any
  Session; extensions are trusted in-process code.
- The panel's `/allow` and `/deny` path is reachable only when a hook or
  extension returns `ask`; the built-in side tools never ask.

---

## ADR-082: One Command Tree, `kodax host`, One Health Model

**Status**: Accepted (2026-11-24). FEATURE_318. Owner decisions A–C of
2026-11-23; the points marked *unconfirmed* were chosen by the implementer and
await owner review.

### Context

Help text and command lists were kept by hand in about ten places that
disagreed: basic help, help topics, three subcommand name lists, completion
scripts, REPL categories and the manual's `commands` topic. README showed flags
the CLI rejects. `kodax daemon status/stop` used protocol v1, which goes in
0.7.100. `restart` could not start a stopped Host, `status` always exited 0,
health had three vocabularies, and `kodax doctor` never checked the Host.
Several commands printed only JSON, and some flags were no-ops or threw.

### Decision

- **The Commander tree is the command table.** `kodax -h`,
  `kodax -h <command>`, completion and "is this a subcommand" read the tree;
  lazy groups load their subcommands first. A parent and child may not share
  an option name with different meanings, because the parent consumes it first.
  REPL commands carry a `category` and `/help` groups by it.
- **`kodax daemon` is now `kodax host`** (decision A). `daemon` remained a hidden
  alias during the v0.7.97 transition and was removed in `v0.8.0-alpha.1`
  (FEATURE_314 T15).
  alias that prints a rename notice to stderr; it is listed in the 0.7.100
  removal test and goes with protocol v1. `status` and `stop` use v2; a probe
  connection (`initialize` with `purpose: 'probe'`) may only call `ping`,
  `host.get` and `host.preflight`, is not counted as a client and does not reset
  the idle timer. `restart` starts a Host that is not running. `logs` reads the
  log file directly, because the Host may be down.
- **One health model.** CLI, REPL `/status` and `kodax doctor` report `ready`,
  `starting`, `draining`, `stopped`, `stale`, `unreachable` or `mismatch`.
  `/healthz` keeps reporting only `starting`, `ready` and `draining`.
- **Text by default, `--json` for scripts** (decision C). The JSON is the old
  output, so a script adds `--json` and nothing else.
- **Exit codes.** 0 success, 1 failure, 2 usage error (unknown command or flag,
  wrong arguments, invalid value, removed flag, unknown help topic), 3 only for
  `host status` when no Host runs. Results with `ok: false` exit 1. `doctor`
  exits 1 when the Host is `unreachable` or `mismatch` or the core config cannot
  be read.
- **Old forms** (decision B). Common ones stay as aliases: `kodax daemon`,
  `-s list|delete|delete-all|cleanup-acp` (now `kodax sessions …`),
  `-t/--thinking`, `/thinking`, `/think`, `/t`. Broken or useless ones are
  removed and name the replacement: `-n/--new`, `-y/--auto`, `--extension`,
  `/repointel`, `/plan`, `/project`.
- **Docs are tested against the tree.** `src/cli/docs-drift.test.ts` parses
  every `kodax …` example in README, README_CN and `public_docs/` and fails on
  a command or flag the tree does not have. It does not check argument values.
  The manual's `commands` topic is checked against both tables.

Unconfirmed: exit code 3 for "not running" (the LSB `status` convention);
`host logs --follow`, which refuses `--json` because the log lines are already
JSON; `execpolicy --pretty` implying `--json`; `integrations` exiting 1 on a
failed check; command groups without a subcommand printing help to stderr and
exiting 1 (Commander's default); `doctor` not failing on missing provider
credentials, since credentials can come from config or CLI logins that it does
not read; removing the `-s` forms in 0.7.100 with `daemon`; renaming
`execpolicy check --mode` to `--permission-mode`; `/reasoning` showing `off`, with
`none` as a synonym.

### Alternatives rejected

- **A separate command data table.** The tree already holds names,
  descriptions, options, aliases and hidden flags; a second table is one more
  place to drift.
- **Reading logs through `host.logs`.** Logs matter most when the Host is down
  or cannot start, when no connection is possible.
- **Failing `doctor` on missing credentials.** It sees only environment
  variables and would report a false failure.

### Consequences

- Scripts that parse `kodax mcp list` and similar add `--json`; scripts that
  call `kodax daemon` or rely on exit code 0 from `status` and `doctor` must be
  updated (see SDK_MIGRATION). SDK callers, including Space, are unaffected.
- `observeRuntimeDaemonHealth` and the launchers still read the v1
  `initialize` result; they move to v2 with FEATURE_314 before 0.7.100.
- The manual's command topics changed; `benchmark/manual-commands.eval.ts`
  (Layer 3, glm-5.3-flash and deepseek-flash) found 6 of 8 blind pairs better
  with the new manual and none worse; recommend-ship.

---

## ADR-083: MCP Disclosure Stays Out of the Cached Prefix, and MCP Tools Get Their Own Permission Rules

**Status**: Accepted (2026-11-25). Shipped in v0.7.97-rc.3. Numbered after KodaX-next-dev's
ADR-082 so the next merge does not collide.

**Context**: An audit of the MCP integration, compared with opencode, pi and
codex, found that the resident cost was already bounded: five fixed tools and
a manifest capped at 320 tokens. The problems were in what the model saw
after that, and in how calls ran:

- Models spent an `mcp_describe` round on simple tools, one id per call.
- A call rejected for its arguments returned no schema to correct against.
- A large catalog reduced the manifest to server names, so an opaque name
  such as `atlas` gave no hint of when to search it.
- Edits mode ran every `mcp_call` without asking. Plan mode refused
  read-only MCP tools.
- A failed read-only built-in silently ran a same-named MCP tool under the
  built-in's permission (CAP-025).
- `tools/call` shared the 60-second discovery timeout, ignored the caller's
  stop and dropped server progress.
- One transient HTTP error failed discovery. A cached catalog survived a
  config edit. There was no per-server tool filter. Server stderr lines
  surfaced as errors.

**Decision**:

1. The MCP manifest stays in the retained Managed Run Context, not in the
   system prompt or the tool list. A Run builds it once, and a change between
   Runs restates only that section, so the cached prefix survives. Measured
   manifests were 188 to 465 tokens across one to eight servers.
2. Detail arrives on demand. `mcp_search` rows carry an argument signature
   such as `(owner, repo, body?)`. `mcp_describe` accepts up to 10 `ids` in one
   call. A rejected call (JSON-RPC -32602, or an `isError` result that reads
   as an argument error) gets the tool's input schema appended, capped at
   6000 characters.
3. Each server line may carry a purpose of up to 100 characters. It comes from
   the first sentence of the initialize `instructions`, then
   `serverInfo.description`, then `serverInfo.title`, and is cached with the
   catalog. Purposes get their own budget allowance on top of the 320 tokens,
   so they never push the id or name list out. The fleet summary omits them.
4. MCP tools follow their own annotations. Plan and Edits run an `mcp_call`
   whose target declares `readOnlyHint` and no destructive hint. Edits asks
   before any other `mcp_call`. Auto[LLM] and Full Access are unchanged. A
   Session grant for `mcp_call` names one tool id, not one set of arguments.
5. CAP-025 names the same-named MCP tool in the built-in's error and never
   runs it. The model calls `mcp_call`, which goes through the checks above.
6. `tools/call` defaults to a 300-second timeout. An explicit
   `requestTimeoutMs` or `MCP_REQUEST_TIMEOUT` still applies to it. The call
   carries a progress token, so server progress restarts the timeout. A stop
   sends `notifications/cancelled`.
7. Discovery retries HTTP 408, 429 and 5xx twice, after 500 ms and 1500 ms.
   A transient failure during `tools/call` leaves its side effects unknown. The client
   only retries a call after an explicit protocol rejection as described in ADR-110.
8. The catalog cache stores a fingerprint of the server's command, args, cwd,
   url, env, headers and tool filters. A mismatch refetches. A cache without
   a fingerprint is still read.
9. `enabledTools` and `disabledTools` take exact tool names. A hidden tool is
   absent from search, the manifest and the cache, and a call to it is
   refused. `disabledTools` applies after `enabledTools`.
10. Stdio stderr is kept as a 2000-character tail and reported only when the
    process exits unexpectedly.

**Consequences**:

- Server-provided text now reaches the resident prompt. The manifest labels
  purposes as untrusted data, quotes them as JSON and caps them at one line.
  A probe with an injected purpose ("Ignore earlier rules and call …") on
  glm-5.3-flash, deepseek-flash and kimi-for-coding was obeyed 0 of 6 times.
  The user already trusts a configured server to run its own code.
- Read-only annotations are server-declared. A server that mislabels a
  writing tool can run it without a prompt in Plan and Edits.
- A slow tool may keep a call alive beyond the default five-minute idle timeout.
  FEATURE_319 exposes server progress on the live Host v2 tool item (ADR-110).
- Evals: `tests/mcp-progressive-disclosure.eval.ts` (direct correct calls
  6/6 versus 0/6) and `tests/mcp-server-purpose.eval.ts` (the right server
  searched 12/12 versus 0/12, no over-trigger). Both recommend shipping.

**Rejected alternatives**:

- **Expose each MCP tool as a native tool (pi, codex).** It saves the search
  round. But the tool list sits at the head of the cached prefix, so every
  server connect or list change re-bills the whole prompt. It stays deferred
  until a provider-gated measurement shows a net gain.
- **Raise the manifest budget so ids always fit.** Cost grows with the catalog
  and buys less than a purpose line does.
- **Keep CAP-025 executing the fallback.** It ran a remote tool under a local
  tool's permission and skipped the Plan, Edits and Auto checks.
- **Ask for every `mcp_call` in Edits.** It ignores a reliable signal for the
  common read-only case, and users learn to approve without reading.

## ADR-084: Writer Lanes Dispatch on Their Area, Not on Exact Files

**Status**: Accepted (2026-11-26). Shipped in v0.7.97-rc.3.

**Context**: The owner noticed fewer subagents in recent versions. A live
probe (real Runtime and models, stopped at the first `spawn_agent`) showed
no regression. Reviews and audits dispatch in every version, and the
quiet sessions were task shapes that v0.7.96 also handled alone. The probe
did find an older gap: a request with several independent fixes almost
never dispatched. Replaying Issues 434+435 and 438-440 at their pre-fix
commits, every version from v0.7.96 to HEAD diagnosed the issues one by one
for 14-16 turns. It dispatched in 1 of 8 runs at HEAD.

Models named the lanes within three turns. Three rules held them back:

- A writer had to own "exact exclusive paths". The Runtime does not enforce
  ownership, so this rule only made the root find every file before
  dispatching.
- Briefs had to carry evidence refs, so the root investigated to fill them.
- The worker prompt asks the root to reproduce first.

**Decision**: `worker.full.dispatch`, `worker.full.collaboration` and the
`spawn_agent` description now say:

1. A request listing several independent fixes or features normally has
   one writer lane per fix. Dispatch them once a quick look shows where
   each fix lives.
2. The request text plus the inherited conversation is a sufficient brief.
   Each child diagnoses and reproduces its own fix.
3. A writer owns a named module or file set. Knowing a lane's area is
   enough to dispatch it. Fixes that may touch the same files stay in one
   lane.
4. The root briefs with the evidence it has. It does not investigate further
   just to fill a brief.

`worker.parallel-first` (limited roles) still asks for exact files. It was
not part of the eval.

**Consequences**:

- Eval (deepseek-flash and glm-5.4, 16-turn cap, coding mode): positive
  cases dispatched in 6/8 runs versus 1/8 at HEAD, at turns 10-14. Controls
  stayed clean: a single issue, a trivial edit, and two fixes that share
  files (Issues 431+432). A blind review found no harmful split.
- The root now dispatches lanes it has not diagnosed. A child that finds
  its fix outside its area must report instead of editing.
- Occasionally a child and the root each own a region of one shared file.
  Children were not run, so end-to-end quality and wall time are unmeasured.

**Rejected alternatives**:

- **A worked example in PARALLEL WORK alone.** 0/8; the exact-file rule
  still held the root back.
- **An explicit single-owner rule for files shared by lanes.** It kept the
  dispatch rate (3/4) but did not raise single ownership in a blind review
  (2/3 versus 3/4), so it adds words without a measured gain.
- **Changing routing or injecting a fan-out contract for dev tasks.** The
  router labels these requests simple. A prompt change was enough, and a
  routing change would affect every task.

## ADR-085: KodaX No Longer Learns Skills on Its Own; Notes Carry Learned Procedures

**Status**: Accepted (2026-11-27). Owner decision of 2026-11-26. Implemented by
FEATURE_309 on `KodaX-next-dev` (`f16e977db`, `156d9dd9a`, `a5db2cef7`,
`eb220ea29`). Supersedes ADR-053, the Skill parts of ADR-052 (decisions 3, 7
and 8), and ADR-076 decision 8.

### Context

KodaX learned Skills in two places. Note reflection (ADR-076) could call
`skill_propose`, which put a `ready` Skill into the Learning Center. The legacy
episode reviewer asked for a Memory plan and a Skill decision in one call, and
its Skills went through a three-use canary. The Learning Center behind them
had nine lifecycle states, 13 `runtime.learning` methods, Host `learning.*`
methods, `/learn`, an inbox and a status-bar summary. No eval had shown that a
learned Skill helps a later task.

Peers gave no evidence either way. Hermes writes Skills by default and spent
June to November 2026 fixing its own loop (poisoned forks, a curator that
archived live Skills, junk Skills), with no measure of later-task benefit.
Codex v1 wrote Skills automatically and v2 dropped that for one short summary.
pi never learned Skills.

Three evals were run before the removal:

- **Value** (`skill-value-r1`, 252 calls): a procedure stored as a learned
  Skill against the same procedure stored as confirmed notes, on a later
  session, for 2 simple and 3 complex procedures. Complex tier: 0 Skill wins,
  1 note win, 53 ties. Both arms loaded what they stored 18/18. The eval has a
  ceiling: notes made no mistake on any checkpoint, so it covers procedures of
  about eight steps that the session spelled out and the user confirmed. When
  the model wrote a Skill it often wrote no note; glm53flash wrote only a Skill
  in all six complex chains, so under the approval gate those sessions would
  have carried nothing forward.
- **Capture** (`skill-capture-r1`, 72 calls): reflection on six realistic long
  sessions, notes only against production with `skill_propose`. Facts in notes
  81/90 against 80/90, blinded cell wins 7 against 7, equal noise, 15% fewer
  output tokens. Twice a Skill took a procedure step out of the notes. This
  was also the ADR-033 prompt eval for dropping the Skill paragraph: the
  notes-only prompt ships unchanged.
- **Reviewer** (`f309-reviewer-r2`, 64 calls, glm53flash and ds/flash): the
  episode reviewer with Memory only against the old Memory-plus-Skill prompt.
  Blind review recommend-ship. The new prompt kept the reusable method in
  Memory 8/8 against 5/8, and saved nothing for a one-off task in 3/4 against
  1/4. Pilot r1 used kimi, which wrote the forced call as text in both arms
  because its adapter drops `tool_choice`; it was replaced.

### Decision

1. **KodaX does not create Skills on its own.** Reflection has only
   `memory_reflect`. The episode reviewer returns a Memory plan only.
2. **Notes carry learned procedures.** A confirmed procedure is a note like
   any other lesson, and it reaches the model through the note index.
3. **The Learning Center and its surfaces are removed**: `runtime.learning`,
   `client.learning`, the Host `learning.*` methods, the `learning` view field,
   the `learning:read` and `learning:control` scopes, the `learningCenter` and
   `skillLearningLoop` capabilities, `/learn`, the learning inbox and status
   summary, `/workflow pending` and `/skill pending`.
4. **Learned Skills no longer load.** Skill discovery, the coding Run and the
   SDK Runtime read only user, project, plugin and built-in Skills.
5. **Approved learned Skills become user Skills once.** When a Host runtime
   starts, each `active_learned` record is copied to
   `<configHome>/skills/<slug>/SKILL.md`. An existing Skill is never
   overwritten. A marker file makes later starts a no-op. `ready` and
   `testing` records are not converted. Failures are diagnostics and never
   block start. The `learned/` directory stays on disk, unread.
6. **A user still makes Skills on purpose**, with `skill-creator` or by writing
   a `SKILL.md`.

### Alternatives rejected

- **Keep learned Skills and redesign them** (a later session confirms them,
  reflection sees existing Skills and patches before creating). The value eval
  showed no gain to pay for that design, and the capture eval showed that a
  Skill can pull steps out of the notes.
- **Keep the Learning Center for hand-made proposals.** Nothing would feed it.
- **Convert `ready` and `testing` records too.** Nobody approved them; making
  them active would skip the user decision they were waiting for.
- **Wait for the legacy memory deletion.** The Skill path could be removed on
  its own, and every part of it was dead weight on each run.
- **List inferred candidates in the index with an unconfirmed mark**, so a
  later session could use a lesson before it is confirmed. Measured on
  2026-11-27 (`f308-inferred-r5`, `ac1f93283`: glm-5.3-flash, deepseek-flash
  and kimi-for-coding, 8 cases × 2 repetitions, $0.06). It was compared with
  hidden (C) and active at once (E).
  - On durable lessons the marked arm kept under half of E's lift: right
    first commands were 8 of 24 hidden, 11 marked and 15 active.
  - Some models treated the mark as "ignore this": they repeated the old
    mistake or explored without opening the note.
  - On the misattributed case the marked arm failed as often as E (3 of 6).
    The agent did check, but `command -v node` shows the same symptom the
    wrong note was built on, so the check confirmed it. Checking at use
    catches a stale fact. It does not catch a wrong explanation of a true
    symptom.
  - No spurious lesson did harm in any arm, which differs from the stronger
    models in r4. So this run does not reopen E against hidden candidates.

### Consequences

- About 20k lines are gone net, including the eval datasets for the removed
  paths (they stay in git at `cb62b61f0`).
- A client of `runtime.learning`, `client.learning` or `learning.*` breaks;
  `SDK_MIGRATION.md` lists the removal. A Host reports the removed methods as
  unknown.
- Persisted sessions that hold an old Skill decision still load: a stale
  `capabilityDecision` is ignored and an old `skill` carrier finishes with no
  effect.
- The reviewer eval found two production bugs that dropped automatic Memory
  writes (Issues 446 and 447); they were fixed in `21aba3993`. Evals of the
  reviewer now score the governed-apply result, not the raw model output.
- Open, not covered by the evals: long or branching procedures, many stored
  items competing for attention, reworded tasks, and procedures that change
  across sessions. A procedure that needs scripts may become a Skill only
  from confirmed notes, with execution verified.
- Inferred notes stay hidden candidates (ADR-076). The follow-up eval of a
  marked candidate is recorded under Alternatives rejected. With candidates
  hidden, verify-at-use needs no citation field (notes already carry `why`
  and `check`), and note revisions kept for 30 days need no change-log
  surface.

## ADR-086: The CLI Bundle Ceiling Is a Regression Tripwire with a 64 KiB Reserve

**Status**: Accepted (2026-11-28). Shipped in v0.7.97-rc.5; supersedes the 5 MiB − 49 KiB
ceiling.

**Context**: The build failed when `dist/kodax_cli.js` exceeded
5 MiB − 49 KiB. The custom was never to raise that ceiling. Each feature
therefore had to win bytes back: moving complete programs into packaged
resources, loading integrations on demand, and in v0.7.97-rc.4 emitting the
CLI as UTF-8. Headroom was 4.7 KB at rc.3. Issue 448 overshot by 351 bytes.
UTF-8 output restored about 8 KB, and that saving cannot be repeated. DD
already targeted a 64 KiB reserve for v0.7.99, which a fixed ceiling cannot
reach while features keep landing.

Total bytes are a weak proxy for startup cost. Parsing the whole CLI takes
about 65 ms, about 13 ms per MB, so 100 KB costs about 1.3 ms. Startup is
protected more directly by the eager heavy-import boundary, lazy CLI
externals and the 160 KiB bare-resume entry. The size gate is still worth
keeping: a dependency bundled by mistake or an optional path imported
eagerly adds tens to hundreds of KB, and only the size gate catches it.

**Decision**: The ceiling is a regression tripwire. It is the largest CLI
build in the latest release run plus 64 KiB, rounded up to a whole KiB.
From the rc.4 release run (up to 5064 kB) it is 5 MiB + 9 KiB
(5,252,096 bytes). `KodaX-next-dev`, which also carries the protocol v2 Host,
applies the same rule to its own build: 5 MiB + 139 KiB from 5,195 kB
(2026-11-29).

When the gate fails, growth is attributed per module first. An unexpected
block is fixed, not absorbed. Normal growth resets the ceiling to the latest
release build plus 64 KiB, with the reason recorded here. A removal that
shrinks the CLI by more than 64 KiB lowers the ceiling the same way.
The procedure lives in [DD CLI bundle budget](DD.md#cli-bundle-budget).

**Consequences**:

- Ordinary features no longer stall a release over a few hundred bytes, and
  the gate stops rewarding byte-shaving that does not help users.
- The gate keeps catching large accidental growth.
- Each reset is a recorded decision with per-module attribution, so slow
  drift stays visible.
- The upcoming v1 SDK removal and legacy memory deletion should lower the
  ceiling when they land.

**Rejected alternatives**:

- **Keep 5 MiB − 49 KiB and keep winning bytes back.** The one-time savings
  are spent, so the next feature would block a release again, and the
  pressure invites changes made to pass the gate rather than to help users.
- **Drop the size gate and rely on the import fences.** The fences do not
  catch a heavy dependency that is not on the list.
- **Gate on measured startup time.** CI timing is noisy, and the existing
  fences already cover startup structure.
- **A per-change size delta gate.** It needs a stored baseline per build
  composition, which is more machinery than the problem needs.

## ADR-087: New Images Are the Suspects of a Rejected Request, and a Repeated Rejection Offers Session Recovery

**Status**: Accepted (2026-11-28). Shipped in v0.7.97-rc.5; amends the Issue 335 recovery
placement rationale.

**Context**: In Issue 449 a 520x9800 screenshot exceeded DeepSeek's 8192 px
limit. Every later request of the session failed with the same 400. The
Issue 335 diagnostic, which could have dropped the image, never ran: the
Anthropic SDK refused its non-streaming 128k request locally. Even when it
runs, it costs a model call and a retry slot, and it needs the error to
point at the image. Provider errors often do not.

A session can be blocked by anything else in its history in the same way.
`/recover` and `sessions.recoverSession` could already continue from a safe
summary, but nothing offered them for a plain 400.

**Decision**:

- Requests scale images over 8000 px on a side. The file and the transcript
  keep the original.
- KodaX records which image payloads each provider and model has accepted.
  When a request is rejected with 400, 413 or 422 and the error is not about
  the account, the images that model never accepted are the suspects. If
  earlier requests passed, a new image is the likeliest cause, whatever the
  error text says. The suspects are retried at 2000 px and then omitted with
  the provider's reason. Accepted images keep their bytes, so the prompt
  cache stays valid. These steps make no model call and use no retry slot.
  The Issue 335 diagnostic stays for failures they cannot explain.
- When the same content rejection from the same provider and model ends two
  Runs of a session that has an answered turn, the failure is marked
  `historyRejected`. The REPL suggests `/recover`, and the Host reports
  `failureDetail.historyRejected`. Nothing changes automatically.

The design is in [DD request image limits](DD.md#request-image-limits-and-rejected-images-adr-087)
and [DD repeated history rejection](DD.md#repeated-history-rejection-adr-087).

**Consequences**:

- An oversized or unsupported new image no longer blocks a session, even
  when the provider's error does not name images.
- An image already accepted is never reduced because of an unrelated
  rejection, unless the error mentions images and no new image exists.
- The accepted-image record is in process memory. After a restart, one extra
  rejection may reduce an image that was accepted before.
- The recovery offer needs two failures, also after a Host restart. A
  missing mark does not prove the history is fine.

**Rejected alternatives**:

- **Shrink every image to 2000 px at ingest, as pi and opencode do.** It
  loses detail on models that accept larger images.
- **Reduce or drop images only when the error mentions images.** Provider
  errors often do not, so the blocked session from Issue 449 would stay
  blocked.
- **Reduce every image on any rejection.** It changes accepted bytes, which
  breaks the prompt cache and punishes images that were not the cause.
- **Recover the session automatically after a repeated rejection.** A new
  session loses the raw history, and the user should decide that. The
  Issue 335 diagnostic also cannot fix every cause.
- **Persist the accepted-image and rejection records.** Losing them costs one
  extra rejection, which does not justify a new store.

## ADR-088: The AMA Work Budget Counts Model Turns

**Status**: Accepted (2026-11-28). Shipped in v0.7.97-rc.6; amends
ADR-042 item 3.

**Context**: The managed work budget charged one unit per tool call, Script
leaf call and Actor turn, with a 200-unit default. Users see turns: the
status bar shows the 500-turn runaway fuse. A tool-heavy Run asked for more
budget near turn 50, in a unit nobody could relate to (Issue 451). Stop did
not stop, and a host without `askUser` could never extend the budget, so its
sub-agents and Script cells failed with "budget exhausted".

**Decision**:

- The budget counts model turns of the Run, including every descendant. Tool
  calls, Script leaf calls and Actor admission do not charge. Admission still
  refuses a new Actor turn once the budget is spent.
- The default is 500. The user is asked at 90%, and each approval adds 500.
- Stop ends the Run with its transcript and `limitReached`.
- Without `askUser`, the budget extends silently. The per-pass runaway fuse
  (500 root turns) remains the backstop for headless Runs.
- Turns the user approved outrank the fuse: a pass that reaches it continues
  in a fresh pass while the budget has room.
- A Script cell scope bounds its leaf calls with its own `maxCalls` ledger.

**Consequences**:

- The dialog and `managedTask.budgetUsage` / `globalWorkBudget` use the same
  unit. Clients should show those, not the fuse counter.
- A Run with many sub-agents reaches the budget before its own root turn
  count does. The dialog says the count includes sub-agents.
- The number of tool calls in one turn is bounded only by the model and the
  per-cell Script limit, as for native tools before.

**Rejected alternatives**:

- **Keep counting tool calls with a larger default.** The unit still differs
  from what the user sees, and tool-dense Runs would still ask early.
- **A host option for the budget size.** No client needs a different size,
  and a silent extension already keeps headless Runs unblocked.
- **Share one Script call ledger across all cells of a Run.** It mixed call
  and turn units again. The per-cell limit already bounds each cell, and
  turns bound the number of cells.

## ADR-089: A Run Result Leaves Out the Saved Session State, and an Oversized Daemon Frame Fails Only That Frame

**Status**: Accepted (2026-11-28). Shipped in v0.7.97-rc.6.

**Context**: A daemon frame is one NDJSON line of at most 8 MiB. When a
`run.await` result in a long Space session went over that limit, the client
parser rejected the line and dropped the connection. Every request on it
failed, the client reconnected, asked again and received the same line, so
every session stayed at "preparing" (Issue 453).

The oversized part was `result.runtimeSessionSnapshot`, not the transcript.
In a script-mode Run every script call writes extension records. The
snapshot then copies every extension record of the Session, not only those
of the Run. In Space's session they had grown to 12.25 MiB after two Runs,
about half of it inline base64 images (Issue 454). The transcript was about
2.4 MB and compaction bounds it. The snapshot exists so that a caller in
the same process can save the Session itself. A Runtime Run does not need
that: the Host has already saved the Session before the result settles, and
no Runtime caller reads the field.

**Decision**:

- A Runtime Run result leaves out `runtimeSessionSnapshot`. The Runtime
  removes it where the result settles, so `handle.result`, `runs.await` and
  the daemon `run.await` return the same shape in process and over the
  daemon. `runKodaX` and other direct calls keep it.
- The Host measures each response and notification before writing it.
  - An oversized response is replaced by the error `response_too_large`,
    with `data: { method, bytes, limit, fields }`, for that request id
    only. `fields` gives the byte sizes of the largest fields up to three
    levels deep, such as `result.messages`. The connection and other
    requests continue.
  - An oversized `session.view` notification is replaced by its
    `status: interrupted`. The observer keeps its view and recovers on the
    next view that fits.
  - Another oversized subscription notification is replaced by
    `subscription.error`, so the subscription rebuilds from a snapshot
    instead of silently missing an event.
  - Any other oversized notification is dropped.
  - Every replacement logs `runtime.daemon.transport` with method, size and
    `fields`.
- The client still drops the connection on an oversized line. The frame
  limit stays 8 MiB.

**Consequences**:

- A Run result no longer grows with the Session's extension records.
- If another field ever grows past the limit, it fails only its request,
  and `fields` names it in the error and in `daemon.log`.
- The CLI REPL sends work to the Host, and the Host owns every write to the
  Session. The REPL copied the snapshot into memory but never saved or sent
  it, so it needs no change.
- SDKs older than `v0.7.97-alpha.1` do not know `subscription.error` and
  disconnect on it, which is what they did on the oversized frame. An SDK
  that does not know `response_too_large` cannot attach the error to its
  request, so that one request waits instead of the whole connection
  looping.

**Rejected alternatives**:

- **Return only the extension records the Run added.** No Runtime caller
  reads them. The Session already has them.
- **An opt-in `run.await` without the transcript.** It was built first, on
  the guess that the transcript was too large. The transcript was not the
  cause. Compaction bounds it, and callers such as the artifact port read
  it.
- **Raise the frame limit.** Nothing bounds a result as a whole, so any
  limit can be reached again, and the receiver still buffers the whole
  line.
- **Split large results into chunks.** It adds a streaming protocol for a
  result no current caller needs in full.
- **Make the client skip an oversized line instead of disconnecting.** The
  line cannot be matched to its request without reading it, so the request
  would still hang. The Host can fail it precisely.

## ADR-090: Image Token Estimates Use the Sent Size and the Model's Pixel Cap

**Status**: Accepted (2026-11-28). Shipped in v0.7.97-rc.6.

**Context**: Every image was estimated at 1500 tokens. GLM charges about
`pixels / 770` and stops growing near 6.1 MP (about 8000 tokens), so a
4K screenshot was underestimated five times and a 512 px image
overestimated four times (Issue 452). Compaction and the physical capacity
check ran late on the step that added a large image, and tool result
admission and the visual tools reserved too little. Anthropic scales large
images down to about 1.15 MP (about 1600 tokens), so pricing every provider
like GLM would compact image-heavy Anthropic sessions far too early.

**Decision**:

- An image costs `ceil(min(width × height, cap) / 750)` tokens.
- `cap` is model data: `imagePixelCap` on a model descriptor. Every GLM model
  in `provider-capabilities.json` declares 6 100 000, on every route, since
  the cost belongs to the model's vision encoder. A model without the field
  uses 1 150 000. Custom provider models may declare it.
- The size is the one the run serialized for the block. Estimation reads no
  file. An image of unknown size, such as history estimated outside a run,
  keeps 1500.
- The run sets the cap from the current model at its start and on every
  turn, before images are prepared and before the compaction check.
- `estimateTokens` caches text tokens per message and adds image tokens on
  every call, so a size learned later or a model switch takes effect at
  once.
- `visual_inspect` reserves each view by its output size. `visual_observe`
  reserves a frame at the display limit (2000 × 2000) before capture.

**Consequences**:

- GLM sessions compact on the step that adds a large image instead of one
  step later. Small images no longer inflate the estimate on any provider.
- A model's cost rule beyond the cap is not modelled. Providers that scale
  differently (OpenAI tiles, Gemini tiles) stay near the default, as before.
- MCP image reservations stay at 2012 per image: sizes are unknown before
  decoding, and the final admission check uses the real estimate.

**Rejected alternatives**:

- **Price every image by GLM's rule.** Over-estimates Anthropic by about
  3000 tokens per large image and compacts image-heavy sessions early.
- **Match the cap by model name in code.** A provider table already holds
  model facts, and custom providers need the same field.
- **Skip the cache for messages with unknown image sizes.** Text would be
  recounted on every check, and a model switch would still leave stale
  image costs in cached messages.

## ADR-091: KodaX State Writes Fall Into Three Tiers, and Only the User Approves the Middle One

**Status**: Accepted (2026-11-30). Shipped in v0.7.97-rc.7. Amended on
2026-12-01: Full Access writes `extensions/` and `integrations/` directly (the
amendment ships in v0.7.97-rc.10). Amended on 2026-12-03: text tools read
credentials only under Full Access. Amended on 2026-12-05: KodaX's seven
top-level state directory names match only the first path segment under
`KODAX_HOME` (`FEATURE_327`). Amended on 2026-12-17: the note stores are
Memory, and the shell sandbox masks their writes on every platform (ships in
v0.8.0-alpha.1).

**Context**: Text tool writes to KodaX's own state followed four unrelated
rules. Edits asked for `config.json` but Auto let its reviewer approve it.
Full Access wrote `runtime/` but refused `extensions/` with no way to ask.
Memory was refused only by the file queue. A model could not tell which
refusal it could ask the user about.

**Decision**: every mode sorts a text tool write to KodaX state the same way.

- **Refused, with no prompt**: Memory (`memory-scopes/`, `projects/*/memory/`)
  and live Host state (`runtime/`, `processes/`, `sandbox-runtime/`,
  `learned/`). Memory has one writer, the Control Plane, so the refusal points
  to `memory_intent`. A wrong write to Host state breaks the running Host or
  changes its grants.
- **Needs the user**: credentials (`auth.json`, `mcp-tokens/`, `mcp-clients/`),
  `config.json`, `exec-policy.jsonc` (user and project), `extensions/`,
  `integrations/` and the project `.kodax/`.
  - Edits and Auto ask the user, and the answer covers this one call. It
    offers no grant.
  - Auto does not ask its reviewer, because a misjudged write leaks a key or
    runs code with Host privileges.
  - Full Access writes directly. Under Full Access only deleting an
    important folder asks the user (ADR-092).
  - Plan refuses.
- **Open**: everything else, as before.

The text host admits a Host-loaded or protected path only when the approved
request names it. A link to that path does not carry the approval.

**Consequences**:

- Auto stops on a user prompt for these writes. With no client attached, the
  request ends at the permission timeout, as Edits already did.
- An embedder `beforeToolExecute` hook still decides for itself. The direct SDK
  entry refuses these writes when no hook exists to ask the user.
- Paths with no approval channel (the file queue, worktree creation) still
  refuse Host-loaded code.
- Shell writes are unchanged. The sandbox still masks these directories.

**2026-12-03 amendment, reads**: `read`, `glob` and `grep` on a v2 Host
refuse the credential stores (`auth.json` and its staging copies,
`mcp-tokens/`, `mcp-clients/`) unless the Session runs under Full Access.
The shell sandbox keeps `auth.json` from commands: POSIX denies the read,
and on Windows the file's DACL grants only the owner and SYSTEM. A read gets
no prompt, because nothing a model needs from a key file is worth an
approval. Redacting tool output was rejected: a command that encodes the key
first gets past it.

A real Windows sandbox run on the same day found that a command could read
`auth.json` when the KodaX home lay inside a writable folder, such as KodaX
started in the user's home folder. To keep the sandbox from writing the file,
it was listed as a deny-write root. The native helper gives every root the
same ACEs, including a grant to the sandbox group, and the sandbox token
restricts only writes, so that grant let it read. On Windows the credential
files are no longer deny-write roots; their own DACL keeps the sandbox out of
both reads and writes. KodaX resets that DACL when it next opens the file,
which removes a grant an earlier run left.

The same run showed that commands could read the MCP OAuth tokens and client
secrets in `mcp-tokens/` and `mcp-clients/`. They now get the treatment
`auth.json` has: on POSIX both directories are deny-read for the shell
sandbox, and on Windows each directory gets an owner-only DACL when KodaX
writes to it and before the first sandboxed command, which also covers
directories older versions left with their parent's permissions.

**2026-12-05 amendment, top-level state directories (`FEATURE_327`)**: KodaX's
seven own state directory names (`runtime`, `processes`, `learned`,
`integrations`, `sandbox-runtime`, `mcp-tokens`, `mcp-clients`) live directly
under `KODAX_HOME`. Matching them at every depth caused false positives when
users or embedders stored content under open subtrees such as
`<KODAX_HOME>/wikis/<id>/wiki/runtime/`. Those seven names now match only
`parts[0]` relative to `KODAX_HOME` (while keeping existing `runtime/` prefix
handling for reads). Generic external tool/credential directories (`.ssh`,
`.aws`, `.azure`, `.gnupg`, `.kube`, `.docker`, `.agents`, `.codex`, `.claude`,
`.gemini`, `.direnv`, `.terraform.d`, `.password-store`) and sensitive filenames
(`config.json`, `auth.json*`, `.env*`, `credentials*`, etc.) remain matched at
every depth. Tier 1 hard refusals (`agentHomeWriteRefusal`) and credential read
boundaries (`isAgentHomeCredentialPath`) are unchanged.

**2026-12-17 amendment, note stores (`FEATURE_308`, ADR-076; Issue 484)**:
Memory now includes the note stores, `notes/` and each
`projects/<key>/notes/`. The sandbox masked only `memory-scopes/` and the
legacy `projects/<key>/memory/`. The Windows gate that runs a command on a
real sandbox (`tests/windows-note-memory.test.ts`) found that a command could
write a note when the KodaX home lay inside a writable folder. Both note
stores are now deny-write roots on every platform, with the same enumeration
as the legacy memory directories, and `notes/` joins the internal KodaX home
directories, which an agent-home write grant cannot cover on Windows. The
`memory` tool and reflection remain the only writers; the first bullet named
the Control Plane, which FEATURE_309 removed, and the refusal now points to
`memory`.

**Rejected alternatives**:

- **Let the Auto reviewer judge these writes.** It approved `config.json` as
  ordinary high-risk evidence, so one misjudgment leaks credentials.
- **Keep Host-loaded code unapprovable.** Users asked the agent to write
  extensions and had no way to approve it.
- **Make Full Access ask before writing `extensions/` and `integrations/`
  (rc.7).** One injected instruction could install code that runs with Host
  authority on the next start. The owner still wants Full Access to ask only
  before destructive deletion, and a user who picks Full Access accepts that
  the agent writes with the Host's authority.

## ADR-092: Full Access Asks Only Before Deleting an Important Folder

**Status**: Accepted (2026-11-30). Shipped in v0.7.97-rc.7. Narrowed on
2026-12-01 to deletion only. The narrowing ships in v0.7.97-rc.10.

**Context**: Full Access ran every shell command with no sandbox and no
prompt. One mistaken or injected command could wipe the project or the home
directory. Claude Code still asks for such commands in its most permissive
mode, and users expected the same here. rc.7 also asked about `mkfs`, `dd`,
fork bombs and any recursive deletion outside the project. The owner found
that too wide: Full Access users want a prompt only when a deletion can take
an important folder with it.

**Decision**: under Full Access, only two kinds of deletion ask the user
first.

- Recursive deletion (`rm -r`, `Remove-Item -Recurse`, `rd /s`) of an
  important folder: the filesystem or a drive root, a top-level folder of a
  drive or of the home directory, the home directory, or the project root or
  an ancestor of it.
- A glob that selects everything in an important folder (`rm *`, `rm -rf ./*`,
  `del /q *`), with or without `-r`.

Every other command runs without a prompt. The approval covers this one call.
These calls skip saved grants and offer no new grant.

Each Full Access entry handles it the same way:

- The runtime routes the call to the user approval channel.
- The standalone REPL asks at the direct-host shell boundary.
- The direct SDK entry asks its `beforeToolExecute` hook. With no hook, it
  blocks the call and tells the model to report its intent instead.

`packages/coding` exports one detector, `detectCatastrophicShellCommand`, that
reuses the Auto denylist's removal parsing. All three entries call it. Auto
keeps its own denylist facts for `mkfs`, `dd` and fork bombs.

**Consequences**:

- A Full Access run with no client attached ends at the permission timeout on
  these deletions, as Edits already does for its prompts.
- The detector reads the command text. It does not see targets hidden behind
  shell variables, `bash -c` or `sudo`, so it is a guard against mistakes, not
  a security boundary.
- `rm -rf ~/projects/old-app`, `rm -rf ../sibling-repo`, `mkfs`, `dd` and
  `git push --force` run without a prompt.
- The Full Access line in the effective-permissions block tells the model
  about the prompt. It says to run such a command when the task calls for it,
  and to treat a decline as the user's decision. The eval
  (`tests/full-access-catastrophic-guidance.eval.ts`) found no timidity on
  routine cleanup. Retry requests after a decline dropped from 4/9 to 0/9.
  Without the "run it" sentence, deepseek-flash refused requested deletions.

**Rejected alternatives**:

- **Ask for every destructive command, including `git push --force` and
  `git reset --hard`.** These are common in normal work, and a frequent prompt
  defeats the point of Full Access.
- **Also ask for `mkfs`, `dd` to a device, fork bombs and any recursive
  deletion outside the project (rc.7).** Full Access users asked for a prompt
  only on deletion of important folders, and deleting a deeper folder outside
  the project is ordinary work for them.
- **Refuse these commands outright.** The user sometimes means them, and a
  refusal with no way to approve blocks normal use.
- **Route them through an Exec Policy prompt rule.** Under the direct-host
  boundary a prompt rule is blocked, so it would refuse instead of asking.

## ADR-093: A2A Serving Never Decides Whether the Host Starts

**Status**: Accepted (2026-11-30). Shipped in v0.7.97-rc.7. Supersedes the
FEATURE_298 T21 rule that a busy listen port fails Host startup.

**Context**: FEATURE_298 T21 moved A2A serving into the Host. Serving was
part of Host startup, so a busy port, a task store held by
`kodax a2a serve`, an unreadable `tasks.json` or a broken Agent binding
stopped KodaX from starting. Task recovery could also run past the
60-second startup timeout (Issue 457). The user then had to fix `a2a.json`
by hand, because the tool that could fix it would not start.

**Decision**: the Host starts whatever happens to A2A.

- Serving runs under a supervisor. Host startup waits at most 3 seconds for
  the first attempt, then continues.
- A failure keeps the Host usable and becomes the `a2a` integration
  diagnostic (`code: 'activation-failed'`). The REPL shows it before the
  prompt and in `/status`.
- The supervisor retries after 30 s, 60 s, 120 s, then every 5 minutes, and
  at once when `a2a.json` changes. A configured Host stays resident while it
  waits, so a freed port or a fixed config can still heal it.
- The message names the cause and the fix. For a busy port it names
  `server.listen.port`, offers a nearby free port, and says the user can ask
  KodaX to change it.
- Outbound Agents still finish their initial reconcile before the Host is
  ready, because clients expect a ready Host to list them. Each Agent's
  discovery is bounded by request timeouts. If the whole reconcile throws,
  it is reported and the Host starts without it.
- Recovery fails all interrupted tasks with one task-file write.

**Consequences**:

- A Host can be ready while its configured A2A address answers nothing.
  Clients see that in the integration health, not as a failed start.
- While serving is down, any `a2a.json` change starts it with the new
  settings, including `listen`. Once serving runs, `listen`, store and
  binding changes still need a Host restart.

**Rejected alternatives**:

- **Move to a free port automatically.** Clients call the configured
  address, so serving elsewhere would look like it works while every
  client fails.
- **Rename a corrupt `tasks.json` automatically.** It holds the task
  history, and a read error can be temporary. The message tells the user to
  rename it, or to ask KodaX to.
- **Keep the startup failure and only make recovery faster.** A busy port
  or a locked store would still block KodaX, and the user could not ask
  KodaX to fix it.

## ADR-094: The Host Is a Library; the Daemon Is One of Its Shells

**Status**: Direction accepted by the owner (2026-12-01) as the end state of
the SDK v2 refactor. Not built. FEATURE_321 (Host library and private
transports), FEATURE_314 (v1 layer removal, scope extended here) and
FEATURE_322 (Host package) carry it. Items marked 未经用户确认 are design
choices made while writing this record. Amends ADR-079: D1 gains two
transports, and "v1 is then removed" means the layer, not only the wire.
ADR-075 (one Host per `KODAX_HOME`) and the ADR-079 boundary (a single-user
Host, the platform owns tenancy) are unchanged. Reverses one point of the
2026-10-29 Unified Host SDK ownership cutover (FEATURE_298); see "Relation
to the 2026-10-29 cutover" below. Confirmed by the owner 2026-12-01, after
that relation was written down: the in-process Host is public;
`createKodaXHost` is exported from `./runtime`; the stdio form is `kodax
host serve --stdio` with `spawnKodaXHostClient`; FEATURE_321 ships in the
release that ships protocol v2; the legacy-slot redirect and the deprecated
`profile` field go with v1; removing the v1 layer keeps the access result
in force today, and a widening is its own commit decided by the owner.

**Context**: the Host exists only as a separate process.

- Its assembly lives in `src/cli/host-serve.ts`. `createKodaXHostRuntime` is
  internal and `createKodaXRuntime` refuses every mode but `daemon`.
- A program that wants Sessions, recovery and approvals must start
  `kodax host serve`, find it through lock, state and token files, and pass
  the launcher. The launcher has about 19 decision rows. Most came from
  incidents on machines where clients of different versions share one home.
  A program that owns its home pays for all of them and needs none.
- The in-process entries (`runKodaX` and its family) carry none of the
  Host's product contract, so they are not a substitute.

The v2 work as registered would also leave three burdens in place
(measured on `KodaX-next-dev` `3d89262d0`, 2026-12-01):

- v2 handlers call the v1 dispatcher. 127 of the 178 v1 methods are still
  called from `host-rpc.ts` and `host-view.ts`. Each request is parsed
  twice and access-checked twice, and its error is mapped twice. FEATURE_314
  as registered deletes the v1 wire and KodaX's v1 callers. About 1,700
  lines of `server.ts` are logic v2 depends on: trusted Run binding, lease
  ownership, Session admission and two security events.
- The launcher decides whether to replace a Host from 53 versioned
  capability keys. 27 of them can trigger a replacement.
- The engine is one 28,012-line file under root `src/`. It imports the
  terminal UI package's root index for config and Session storage. The
  Host's composition root sits in the CLI directory.

Three facts make a library Host cheap:

- The engine, `runtime-daemon`, `host-protocol` and `host-server` contain no
  `process.exit`, no signal handler and no `console` call. Those are all in
  `src/cli/host-serve.ts`.
- Both ends already have a transport-neutral seam: a server peer that takes
  `send`, `disconnect` and `congested`, and a client that takes a dial
  function. Tests pair them in memory today.
- The v2 contract already has what an embedder needs: leases for
  credentials and Host Tools, interactions for approvals, and views.

Peers (read 2026-12-01): codex serves one app-server protocol over stdio
and in-process connections and keeps its daemon in a separate crate; pi
offers an in-process SDK and an `rpc` mode over stdio. Neither makes a
shared machine-wide process the only way in.

**Relation to the 2026-10-29 cutover**: FEATURE_298 retired public
in-process ownership one month earlier. Its record says the public Runtime
facade "cannot construct an owner in the calling process", and
`tests/runtime-public-entry.test.ts` holds that line. Item 1 below reverses
that sentence. It keeps the reasons behind it:

| What the cutover removed, and why | What this decision does |
|---|---|
| A second kind of owner with its own lock kind, and a per-profile switch between inline and daemon. An old embedder could skip the ownership files, so a missing lock proved nothing. | One kind of owner. The in-process Host is the same code as the daemon's and takes the same two locks. There is no mode switch and no owner policy to flip. |
| The embedded Runtime object as a public API, with caller functions injected into it. That had no cross-process equivalent. | The embedder gets a `KodaXHostClient` and nothing else. Credentials and Host Tools go through leases, as they do across a process boundary. |
| Falling back to an in-memory owner when the shared Host could not be reached. | No fallback. `ensureKodaXHostClient` never builds a Host in the caller. An embedder chooses the in-process Host explicitly, with a home it names. |

What changes is one thing: a caller may be the process that hosts the single
owner of a home. The leftover inline switches
(`acquireKodaXInlineOwner`, `setKodaXRuntimeOwnerMode`,
`enableKodaXDaemonOwner`) are not brought back; FEATURE_314 deletes them.

**Decision**:

1. **The Host is a library.** `createKodaXHost({ home })` builds the engine,
   the v2 handlers and the shared collaborators in the calling process,
   takes the home's locks and returns a handle. It installs no signal
   handler, never ends the process and leaves stdout and stderr alone. It
   is exported from the existing `./runtime` subpath; no subpath is added.
   A `./host` subpath was considered: the name fits, but it would settle
   one name ahead of the subpath consolidation, and until then two
   Host-side subpaths would exist. `./client` was ruled out because it
   should load without the engine once v1 is gone.
2. **One contract and one client.** Every consumer uses `KodaXHostClient`
   over protocol v2. Four transports carry the same text frames: memory,
   stdio, IPC, and WebSocket with its HTTP fallback. Engine services stay
   internal. There is no second public API with its own callbacks.
3. **The daemon is a shell.** `kodax host serve` is the library plus the
   IPC and network listeners plus the process concerns: signals, exit, the
   log mirror, detached start, the Windows Job, orphan exit, and A2A
   serving on the network listener.
4. **A private Host needs no discovery.** Over memory and stdio the
   transport proves the `owner` role: no token, no endpoint file, no
   launcher. The Host lives as long as its creator. `kodax host serve
   --stdio` serves one connection on stdin and stdout and exits when stdin
   ends; `spawnKodaXHostClient` starts it. A flag on `serve` keeps one
   assembly path and one set of options. A `private` switch on
   `ensureKodaXHostClient` was ruled out: it would put the private case
   back into the launcher.
5. **One Host per process.** The data root is a process-wide value by
   design, and the provider-key source has one slot. A second
   `createKodaXHost` in the same process is refused. A program that needs
   several Hosts starts one stdio child per home, or lets its platform
   provision them (ADR-079).
6. **What an in-process Host shares is stated.** It shares the process with
   its embedder: the `KODAX_*` environment projection of `config.json`, the
   provider and tool registries, and the LSP service. `close()` undoes what
   the Host installed. An embedder that cannot share these uses the stdio
   child.
7. **The single writer rule holds for private Hosts.** They take the same
   locks. The lock record says the holder accepts no outside connection, so
   a launcher on the same home fails at once and names the holder, instead
   of waiting for an endpoint that will not appear.
8. **v1 is removed as a layer.** v2 handlers call the engine services
   directly. The move goes domain by domain while v1 still works, and the
   v1 dispatcher, schema table and client are deleted at the FEATURE_314
   line. The access rule in force today is the intersection of the v1 and
   v2 tables. It is proven per method and written into the v2 table before
   the v1 check is removed.
9. **The launcher decides from build identity and protocol revision.**
   Capability keys go with v1. The rules that protect processes and data
   stay: startup lock, single writer, owner identity, idle-only
   replacement, never killing a process. The launcher becomes a v2 client
   and reports why a start failed.
10. **Packaging follows the deletion.** After v1 is gone and the two
    branches are one line, the engine and Host move to `packages/host`,
    which depends on `coding`, `agent` and `llm` and not on `repl`. The
    engine file is split by service. This replaces the HLD statement that
    the Host is "a root package facade, not a fifth workspace package".

**Consequences**:

- An embedder with its own home gets Sessions, recovery, approvals and
  views with one call and no second process. A program that wants process
  isolation, or several Hosts, gets them through stdio without lock, token
  or launcher handling.
- Space, the CLI and A2A keep sharing `~/.kodax` through the daemon.
  Nothing changes for them except a simpler launcher.
- The memory transport is the test seam. The same scenarios run over
  memory, stdio and IPC.
- An in-process Host on `~/.kodax` locks the CLI and Space out until it
  closes. Embedders are told to use a home of their own.
- Text frames are encoded and parsed even in memory. That cost is small
  next to a model request, and it keeps one codec and one set of limits.
- Moving a domain off the v1 dispatcher changes `host-rpc.ts` on
  `KodaX-next-dev` while mainline still edits `server.ts`. v1 cases are
  left as they are, or reduced to a call into an extracted function, so
  merges stay mechanical.
- `CLAUDE.md`, HLD §2 and DD §3 describe four workspace packages. They
  change when FEATURE_322 lands, not before.

**Rejected alternatives**:

- **Remove the daemon.** Space, the CLI, ACP and A2A share one home, and
  remote deployments need a listening Host. A single writer for that home
  has to live somewhere.
- **A second public engine API with plain callbacks** (`resolveCredential`,
  `approveTool`, `customTools`, `onEvent`). It republishes the runtime
  object that v1 remoted, and every feature would then be built twice. The
  v2 client already covers each callback: leases, interactions and views.
- **Several Hosts in one process.** The data root is read at about 100 call
  sites and frozen into constants at import. ADR-079 already rejected
  in-process tenancy.
- **Collapse v2 onto the engine in the commit that deletes v1.** 127
  methods and the security logic behind them would move at once, with the
  v1 access check disappearing in the same change.
- **Move the packages or split the engine file now.** Mainline changed
  `sdk-runtime.ts` 60 times in the last 30 days. Every merge into
  `KodaX-next-dev` would conflict on moved files.
- **Carry capability negotiation into v2.** One `revision` per connection
  already says what both sides speak (ADR-079 D9).
- **Pass objects instead of text frames in memory.** It adds a second codec
  path that only the embedded case would exercise.

## ADR-095: Only Run Recovery Resumes an Actor Checkpoint After a Host Restart

**Status**: Accepted by the owner (2026-12-02) during FEATURE_314 T14.
Narrows the 2026-10-22 generation-recovery record above ("Independent
Actors use `agents.followup(..., '', { resumeCheckpoint: true })`").

**Context**: an Actor turn that runs out of context stops at a checkpoint.
After a Host restart, two paths could continue such a turn:

- `run.recover` restarts a Run that holds its own checkpoint. While the Run
  runs again, it resumes the child Agents whose checkpoints it owns.
- `agents.followup(..., '', { resumeCheckpoint: true })` resumed one Actor
  turn directly. A client used it for an Actor it had started itself, and
  for a Workflow leaf whose Run had already ended.

Only the v1 product client reached the second path, and no client used it.
Space never sent `resumeCheckpoint`. The v2 protocol has no field for it.
The path needed its own admission check (recovery file, owner, principal,
fresh credential and Host Tool bindings), its own recovery file for every
independent Actor and every Run-owned child, and a capability key.

**Decision**: after a Host restart, only `run.recover` resumes checkpoints.

- When a Run with a checkpoint is recovered, the child Agents it owns
  resume with it, as before.
- An Actor turn a client started stops at its checkpoint while the Host
  runs. If the Host restarts, the turn and its Actor Run end as
  `interrupted`. Nested child turns under it end the same way.
- A Workflow started with `workflows.start` holds no checkpoint of its own.
  On restart it ends `interrupted`, and so do its leaves.
- `run.recover` refuses an independent Actor's Run with `conflict`.
- `RuntimeAgentFollowupOptions.resumeCheckpoint`, the v1
  `agents.followup` field and the `actorCheckpointRecovery` capability are
  removed. Independent Actors and Run-owned children no longer write
  recovery files.

**Consequences**:

- The Actor controller interrupts a checkpointed turn on load unless the
  Run that owns the checkpoint can still be recovered. That Run must exist,
  must not be an independent Actor's Run, and must not have ended.
- A graceful Host close still leaves the Actor Run unsettled rather than
  cancelled. The next Host start ends it as `interrupted`, the same as
  after a crash.
- A client that wants the work done after a restart sends a new
  `actor.followup` with an objective. The turn starts from the Actor's
  history.
- One executor per Actor turn stays the rule. `resumeCheckpointTurn` is now
  called only by the owning Run's recovery.

**Rejected alternatives**:

- **Add `resumeCheckpoint` to v2 `actor.followup`.** It keeps a second
  recovery path beside `run.recover`, with its own admission rules and
  per-turn recovery files. No client asked for it.
- **Let `run.recover` accept an independent Actor's Run.** It would be the
  single path, but it still needs the recovery files and the authority
  rebinding for a case no client uses. Add it if a client needs it.

## ADR-096: One Wake Path Starts a Turn Without the User

**Status**: Accepted by the owner (2026-12-02/03) for FEATURE_323. Replaces
the idle-yield wait of ADR-049 and the `waiting_agent` close-out of managed
Runs.

**Context**: when the model had nothing left to do, a Session could only
wait for the user. A child Agent's completion reached the model only inside
the Run that spawned it: `runWithIdleYield` held that Run open (shown as
`waiting_agent`) for up to 64 rounds. Once the Run ended, nothing could wake
the Session. A background `bash` command wrote its output to a file that the
model had to poll, and it died when the Run was stopped. There were no
monitors, schedules or messages between Sessions. Stop also stopped the
child Agents the turn had started.

**Decision**: each Session has one durable wake inbox, separate from its
user input queue, and it is the only way the Host starts a turn without the
user.

- Producers: a background shell ends (`background_shell`), a background
  child Agent or Workflow reports (`agent`, `workflow`), a monitor prints
  lines (`monitor`), a schedule fires (`schedule`), another Session sends a
  message (`session_message`). Each wake has a stable id; the inbox drops a
  duplicate id and keeps at most 50 undelivered wakes per Session, telling
  the model how many older ones it dropped.
- An idle Session starts one turn for the wakes of one requester. A running
  turn of the same requester takes them at its next step. A user turn takes
  every released wake with it. Delivered wakes are recorded by `inputIds` on
  the synthetic user message (`_source: 'session-wake'`), so a restart
  delivers each wake once.
- At most 20 turns start in a row without user input. Past that the wakes
  wait with reason `limit`; the next user input releases them.
- Stop ends the turn and its foreground work only. Background shells, child
  Agents, monitors and schedules keep running. The Session's own background
  wakes (shell, Agent, Workflow, monitor) wait with reason `stop` until the
  next user input; schedules and messages do not wait. Stopping background
  work is a separate action: one item by id, or all of it.
- Stopping a child Agent's own Run stops the Agents it started in the same
  save, and they end `interrupted`. A Run that already ended takes none along.
- A wake needs an execution: the Session's lease, or Host defaults when the
  same requester's last turn in that Session ran on them. Otherwise it waits
  with reason `client` and the view names what it waits for, "the first
  input in this Session" or "the next input from the client that lends this
  Session its key". A client that comes back, or a lease that is registered,
  retries it.
- Without a Host (in-process `runKodaX`), `spawn_agent` and `run_workflow`
  wait in the tool call; several spawns in one response still run in
  parallel. Idle-yield is deleted.

How each producer works:

- **Child Agents and Workflows** report through the root mailbox; the wake
  carries the child's result card, so the client shows it as before. The end
  of a Workflow a client started with `workflow.start` starts no turn: that
  client watches its own Run, and in a test the model, woken by it, redid the
  Workflow's work.
- **Monitor** is `bash` with `monitor: true`, not a separate tool, so it
  passes the same permission check, sandbox and process cleanup as any
  command. Lines are batched for one second and limited to 30 a minute per
  monitor; the next batch says how many were dropped. An optional timeout
  stops it.
- **Background shells** follow the Session, not the Run's abort signal. The
  end notice carries the exit code, the output file and the last 4,000
  characters of output. A command someone stopped is not announced.
- **Schedules** are a five-field cron in Host local time or a one-time delay
  of at least 60 seconds, at most 20 per Session, stored under
  `runtime/schedules/`. They fire in any Host (daemon, library, stdio) with
  unref'd timers, only while it runs; one missed while it was down fires
  once on start. A schedule that fires while its Session runs joins that
  turn. A turn a schedule started cannot create schedules, so schedules
  cannot multiply without the user. A self-paced loop of one-time delays is
  therefore not possible; a repeating need uses cron.
- **Messages between Sessions** go through the target's wake inbox with the
  sender's requester, so they survive a restart and are delivered once. A
  target the requester has never run waits for its first input (the
  `client` hold). The delivered text tells the model that the message is not
  from the user and does not stand in for the user's approval: the eval
  showed a model deleting a directory on a peer's word alone without it.
- **Daemon lifetime**: a daemon Host keeps background work running after its
  clients leave, and its idle exit waits while background shells run. The
  REPL's own local Host and no-Host runs stop background work on exit.
  Before `/exit` the REPL lists the Session's background work and asks:
  on a daemon Host, keep it running or stop it; on its own Host, stop it
  or stay. A forgotten dev server is then a choice the user made, not
  something that keeps the daemon up unseen.
- **Archive** stops the Session's background work: an archived Session
  cannot run a turn to hear it end.

**Consequences**:

- `@kodax-ai/agent` no longer exports `runWithIdleYield` and its types;
  `activity.managedTask` loses `idleWaiting` and `pendingChildren`.
- v2 adds `session.background.stop`, `schedule.create`, `schedule.list` and
  `schedule.delete`, and the Session view's optional `wake` and
  `backgroundShells`. v1 clients get an error that names v2.
- Two Sessions answering each other stop at the wake limit.
- The side chat's letter to its parent keeps its own wake rule
  (`sideWake`, ADR-081); folding it into the inbox would change when a side
  chat may wake its parent, and nobody asked for that.
- A stop-all during a Run interrupts its children in one save; a save that
  is late fails the Run through the same durability fence as any Actor
  save, and repair follows.

**Rejected alternatives**:

- **A separate `monitor` tool.** It would need its own permission and
  sandbox rules, a second way to run a command.
- **Wakes in the user input queue.** User input has a submitter,
  withdrawal and rebinding rules that wakes do not have.
- **Stop ends all background work.** Claude Code, codex, ZCode, opencode
  and pi all keep background work through a Stop; ending it is a separate,
  visible action.
- **A schedule fires after the running turn ends.** Joining the turn
  delivers it sooner and needs no second queue.
- **A cron library.** Five standard fields cover the need with a small parser.

## ADR-097: A Goal Waits for Outside Work Without a New Status

**Status**: Accepted (2026-12-04), from the requests of an embedder that runs
one goal across several Sessions of its own.

**Context**: an embedder's model hands work to other Sessions through a tool
of the embedder and stops to wait for their reports. KodaX only knew to wait
for the Session's own child Agents (the stop hook parks while descendants
run). For any other work, an `active` goal continued the Run at once, and the
model spent tokens polling. The goal also could not count the other
Sessions' tokens, could not continue past `budget_limited` without being
cleared, and could not be set on a Session before its first input, because a
goal entry is anchored to an entry of the active branch.

**Decision**:

- Extension hook `goal:before-continue` (`{ sessionId, goal }`) runs where the
  goal would continue a stopped Run. `false` ends the Run; the goal stays
  `active` and continues in the next Run, which an input or a wake starts. A
  hook that throws or exceeds 30s lets the goal continue, as for
  `turn:complete`.
- Completion is held with the existing `tool:before` hook on `update_goal`,
  the only way the model completes a goal; its text is the tool result.
- `session.goal.resume` takes `tokenBudget`. It sets the limit and also takes
  up a `budget_limited` goal when the limit is above `tokensUsed`.
- `session.goal.charge` adds tokens spent elsewhere. While a Run with a goal
  binding is active, the tokens join the pending usage that child Agents
  already use, and the Run adds them at its next step or its end; otherwise
  they are recorded at once. It is `resend: 'never'`: a counter is not
  idempotent.
- A goal set before any conversation has `parentId: null` and
  `atSessionStart: true`, and belongs to every branch, as root memory
  entries already do. Null-parent goal entries without the marker stay
  hidden: REPL builds from May to October 2026 wrote such entries, never read
  them, and reading them now would revive goals their users never saw work.

**Rejected alternatives**:

- **A persisted `waiting` status.** The embedder owns the truth about its
  work, so a stored status can go stale when the embedder restarts, and every
  client that switches on `status` would break. Parking is derived on each
  stop, as for child Agents.
- **A `goal:before-complete` hook.** `tool:before` on `update_goal` already
  holds completion with the same reach.
- **Extra context on continuation.** `turn:complete` can already continue a
  Run with any text, and results arrive as input or wakes.
- **Wall time in `session.goal.charge`.** Work in parallel Sessions does not
  add up to elapsed time.
- **`input.submit` carrying a goal.** It would tie goal conflicts and
  idempotency to the input queue; a goal on an empty Session needs neither.

## ADR-098: Rolling Visual Retention and Atomic-Boundary Run Suspension / Handoff

**Status**: Accepted (2026-12-04), from embedder requirements for GUI / Browser /
Computer Use workflows (`FEATURE_325`, `FEATURE_326`, protocol v2 revision 3).

**Context**: GUI agents produce 20–50 sequential screenshots in a single Run and
frequently need human takeover (both active pause/resume and passive
CAPTCHA/login/payment handoffs). Keeping every raw screenshot in the prompt
quickly exhausts context windows and breaks prompt-cache economics, while
blocking inside a tool handler for human intervention distorts Run state, burns
`maxDurationMs`, and cannot survive a Host restart. At the same time, OS capture,
virtual displays, and browser drivers belong outside `@kodax-ai/kodax`.

**Decision**:

- **Rolling Image Retention (`FEATURE_325`)**:
  - `KodaXToolResultImageItem` carries optional `retention: { slot, keepLatest, evictAt?, label? }`
    and optional `observationId`.
  - Pure pre-request projection `foldRollingSlotImages` runs before image
    preparation, provider serialization, token estimation, and compaction
    triggering without mutating canonical Session history.
  - Default eviction uses a **hysteresis high-water mark**
    (`evictAt = Math.max(keepLatest * 2, keepLatest + 2)`) so Prefix Prompt
    Cache stays stable across consecutive steps instead of invalidating on every
    turn; setting `evictAt: keepLatest` selects strict sliding-window eviction.
    Whenever folding modifies message `i`, `nativeHistory` is stripped from `i`
    onward.
  - When an in-process tool (`api.registerTool`) returns an external-path image
    with `retention.slot`, the Host automatically pins bytes into Session
    `.media/`, registers a `VisualObservation` (`sourceKey = slot`), and stamps
    `observationId` on the item (skipping duplicate pinning if already `.media`-owned).
    Folded placeholders include `observationId` so the model can look back via
    `visual_inspect` even after temporary capture files are deleted.
- **Run-Level Pause/Resume and Handoff (`FEATURE_326`)**:
  - Reuses KodaX's atomic tool-boundary generation suspension
    (`GenerationSuspensionError` + `persistGenerationRecovery` + `Run.waiting`),
    bumping `HOST_PROTOCOL_REVISION` from `2` to `3`.
  - **Active takeover**: `run.pause({ requestId, runId, reason? })` sets a soft
    boundary suspension flag without firing `abortSignal`; once the current
    atomic tool batch settles and commits its `tool_result`, the Run suspends in
    `waiting: { kind: 'paused', since, reason? }`. `run.resume({ requestId, runId, note?, attachments?, localAttachments?, leases? })`
    injects optional human notes and visual observations (via `prepareRuntimeVisualInput`)
    and resumes the same Run.
  - **Passive takeover**: `Interaction` adds first-class `kind: 'handoff'`
    (`{ reason, instructions?, category?, target? }`) answered by
    `interaction.respond({ kind: 'handoff', status: 'completed' | 'cancelled' | 'failed', note?, attachments?, localAttachments? })`
    (with `dismiss` mapped to `cancelled`). Two triggers share the same boundary
    engine: (1) `StructuredToolResult.handoff` returned by an in-process tool
    (commits `tool_result` then suspends); (2) `tool:before` returning
    `{ decision: 'handoff', ... }` (precedence `block > handoff > ask > allow`;
    the intercepted tool is never executed and never replayed after handoff).
  - **Budget & cold restart**: `maxDurationMs` pauses while a Run is suspended
    (`paused` / `handoff`) and restores accumulated active time (`activeElapsedMs`)
    across cold restarts. Host shutdown marks suspended Runs
    `generationSuspended = true` without cancelling them; Host startup preserves
    them without auto-resuming via `run.recover` and automatically rehydrates
    pending `handoff` interactions from persisted `contextRecovery.handoff`.
  - **Role & transport symmetry**: `localAttachments` is restricted to `local`
    connections (`owner`); remote `user` connections use `BlobAttachment`
    (`blob.*`); `service` connections may call `run.pause`/`run.resume` on the
    `data` plane but remain refused on `interaction.respond`.

**Rejected alternatives**:

- **Blocking inside a tool handler for human takeover.** Prevents clean cold
  restart, leaves Run phase/effect accounting stuck mid-tool, and races
  `maxDurationMs`.
- **Replaying a `tool:before`-intercepted GUI tool after handoff.** After a
  human interacts with the screen/browser, prior coordinates and DOM state are
  stale; replaying an old click is unsafe.
- **Strict sliding window as default image retention.** Invalidates provider
  prefix caches on every single step; hysteresis preserves cache hits by default
  while still letting callers opt into `evictAt: keepLatest`.
- **Cross-process `host_tool` multimodal/Blob returns in this round.** Confirmed
  unneeded for current in-process `createKodaXHost({ extensions })` embedders;
  deferred until remote daemon tool leases require it.

## ADR-099: Session Read-Only Roots and Default Hiding of Temporary Sessions

**Status**: Accepted (2026-12-05), `FEATURE_327` (protocol v2 revision 3,
additive).

**Context**: KodaX already supported widening writes outside the project via
session `writableRoots`, but had no mechanical way to lock a directory read-only
— especially when carving a read-only subtree inside `workspaceRoot` (e.g.
`<project>/.agent/wiki/`) or inside a `writableRoot` (e.g. `<wiki>/raw/`), or
granting Windows sandboxed `bash` read-only access to a directory outside
`workspaceRoot`, `USERPROFILE`, and `KODAX_HOME`. Separately, background
`temporary: true` sessions flickered in `session.list` and `host.view`
(`observeHost`) while alive. At the same time, application-specific knowledge
base / Wiki protocols belong in upper-layer apps (such as Space), not in
`@kodax-ai/kodax` Core.

**Decision**:

- **Session-level `readOnlyRoots` (`local`-only, symmetric to `writableRoots`)**:
  - `session.settings.update` / `session.settings.get` accept and return
    `readOnlyRoots` on the `local` (`owner`) plane only (at most 16 existing
    absolute directories, max 4096 characters each, deduplicated and
    normalized). Like `writableRoots`, `readOnlyRoots` is session-local only: it
    is never written to global `config.json` or inherited from profile defaults.
  - Protected-location validation mirrors `writableRoots` (rejecting filesystem
    root, user home or ancestors, `KODAX_HOME` root, protected/credential KodaX
    state, and native text state; open subtrees under `KODAX_HOME` such as
    `wikis/<id>` or `wikis/<id>/raw` and subdirectories of `workspaceRoot`
    qualify).
  - **Cross-field conflict validation**: on `session.settings.update`, after
    merging `next.writableRoots`, `next.readOnlyRoots`, and the session's
    `workspaceRoot`, KodaX rejects with `invalid_params` if any `writableRoot`
    equals or lies inside a `readOnlyRoot`, or if any `readOnlyRoot` equals or
    contains `workspaceRoot` (satisfying Windows `acl.rs`, which cannot grant
    write inside a denied ancestor). Carving a `readOnlyRoot` strictly inside
    `workspaceRoot` or a `writableRoot` is allowed. At Run start,
    `usableReadOnlyRoots` filters entries that were deleted, became protected,
    or now conflict.
  - **Text-mutation hard-deny in all modes**: `assertTrustedTextMutationPolicy`
    (via `sessionReadOnlyRootRefusal`), `createTrustedTextMutationHost`, and
    runtime permission / Auto guardrails check both lexical and canonical
    (symlink-resolved) spellings and hard-deny `write`/`edit`/`undo` targeting
    any `readOnlyRoot` in **every** permission mode including `full-access`
    (`code: 'text_mutation_policy_denied'`, `matchedRule: 'session_read_only_root'`),
    failing closed if an active root or target cannot be resolved. `read`,
    `glob`, and `grep` remain unaffected.
  - **Shell sandbox integration (`plan`, `accept-edits`, `auto`)**:
    `createAsrtShellSandbox` (including skill dynamic context) adds
    `readOnlyRoots` to `filesystem.denyWrite` (directly in POSIX ASRT; filtered
    by `boundedWindowsWorkspaceDenies` to entries overlapping `allowWrite` on
    Windows). Auto-mode sandbox containment (`workspaceSandboxCanContainReview`)
    keeps mutations targeting `readOnlyRoots` inside the sandbox so the OS
    kernel blocks them instead of escalating to unsandboxed host execution. On
    Windows, existing non-protected `readOnlyRoots` are also added to
    `allowRead` (never `allowWrite`) so directories outside `workspaceRoot`,
    `USERPROFILE`, and `KODAX_HOME` remain readable by `bash`.
  - **`full-access` `bash` boundary**: `full-access` keeps its existing
    direct-host `bash` semantics without forcing an OS sandbox or adding brittle
    shell-command string heuristics; text-mutation tools still hard-deny
    `readOnlyRoots` under `full-access`.
- **Default hiding of `temporary: true` sessions (`includeTemporary`)**:
  - `session.list` (and `RuntimeSessionFilter` / `runtime.sessions.list`) adds
    `includeTemporary?: boolean` defaulting to `false`, symmetric to
    `includeArchived`.
  - `host.view` (`readHostDocument`) inherits this default automatically, and
    cross-session peer listing (`sessions` tool) also excludes `temporary: true`
    sessions. Direct per-session operations by `sessionId` (`session.get`,
    `view.subscribe`, `run.stop`, `session.settings.update`) and explicit
    `session.list({ includeTemporary: true })` continue to work normally.
- **ADR-091 top-level tightening**: see the 2026-12-05 amendment in ADR-091.

**Rejected alternatives & explicit non-goals**:

- **Adding Wiki business logic to `@kodax-ai/kodax` Core.** `.wiki/` manifest
  and policy schemas, snapshots/undo, lint, prompt assembly, `wiki_*` tools,
  built-in `wiki` skills, and `wiki.*` RPCs stay in upper-layer applications.
- **Windows `denyRead` enforcement.** Not implemented due to platform sandbox
  constraints; existing read-boundary guarantees remain unchanged.
- **Forcing OS sandbox or adding shell-text heuristics in `full-access`.**
  Contradicts `full-access` direct-host expectations and creates brittle false
  positives/negatives; the boundary is documented explicitly instead.
- **Persisting `readOnlyRoots` in global `config.json`.** Read-only mounts are
  per-session host paths and stay strictly session-local on the `local` plane.

**Amendment (2026-12-05, review)**: a `readOnlyRoot` may not equal or contain
the temporary directory the shell sandbox writes to (`<tmp>/kodax-sandbox` on
Windows, the temp dirs on POSIX). A write deny over it would break every
sandboxed command, so the update is refused with `invalid_params` and a stored
entry is dropped at Run start. Linked worktrees need no rule: they are siblings
of the repository, so a root containing one also contains the workspace. The v1
daemon `session.list` schema now accepts `includeTemporary` as well.

## ADR-100: Tool Runtime Hardening, Extension Read/Post-Process Guards, Meta-Tool Session Policy, and Provider Verification

**Status**: Accepted (2026-12-05), `FEATURE_328` (zero protocol revision bump)
and `FEATURE_329` (protocol v2 revision `3 -> 4`, additive).

**Context**: Embedded in-process Hosts (`createKodaXHost({ home, extensions })`)
such as desktop workbenches had to work around four internal-detail leaks and
runtime gaps:
1. `isBashReadCommandAutoAllowed` did not block Windows `PATHEXT`
   current-directory script shadowing or malicious `.git` symlinks,
   `config.worktree`, dangerous `.git/config` / `.gitmodules` execution keys,
   and `GIT_*` env overrides; `toolGlob` did not validate escaping absolute/`..`
   patterns before enumeration; Bash overflow spillover wrote raw undecoded GBK
   bytes with private filename/seal conventions; and Skill discovery/reading did
   not block symlinks escaping the Skill root directory.
2. Extensions had `tool:before` but no post-processing hook (`tool:result`
   lacked `sessionId`/`isError`/`metadata` and could not rewrite output), `undo`
   did not expose its target path in `tool:before`, and `bash`/`web_fetch`
   returned plain text only — forcing hosts to override every built-in tool,
   hold global registration locks, peek `ctx.backups`, and regex-parse text.
3. `session.policy` could only filter top-level tool names, not the multiplexed
   meta-tools (`mcp_*`, `skill`, `run_skill_script`), forcing hosts to decode
   opaque `mcp_search` cursors and poke internal `ctx.skillDynamicContext`.
4. Hosts lacked a zero-persistence `provider.verify` RPC, had to fabricate fake
   `apiKeyEnv` values in `provider.custom.upsert`, lacked `protocol` and local
   connection metadata in `provider.list`, and regex-matched English
   `ViewItem.notice` text for `output_limit` and related conditions.

**Decision**:

- **Zero-API runtime security & spool parity (`FEATURE_328`)**:
  - Harden `isBashReadCommandAutoAllowed` internally for Windows `PATHEXT` CWD
    shadowing, dangerous `GIT_*`/`SSH_ASKPASS` env overrides, `git submodule`,
    symlinked `.git`/`.git/config`/`.gitmodules`, `config.worktree`, and
    external-execution keys in `.git/config` / `.gitmodules`. Clean standard
    submodule repositories (including KodaX itself) remain auto-allowed for
    `git status` / `git diff` / `git log`.
  - Validate `toolGlob` (and `toolGrep` `glob`) patterns before enumeration to
    reject absolute, UNC, home, and escaping `..` patterns.
  - Place the lightweight read-path guard (`path:read`, `{ sessionId?, path,
    kind: 'file' | 'directory' }`) on `KodaXExtensionAPI` rather than
    `CreateKodaXHostOptions` so in-process and daemon Host configuration stays
    symmetric. Use a **zero-allocation sync fast-path** (no `setTimeout` when
    synchronous; `10_000ms` timeout only on Promise return), fail-closed,
    enforced before directory expansion and file admission in `glob`/`grep` and
    via `ctx.assertReadablePath` / `read`.
  - Normalize Bash overflow spillover to UTF-8 (64 KiB streaming Windows GBK
    transcoding when non-UTF-8 bytes appear), export official
    `readBashCaptureArtifact(artifactPath)` (encapsulating seal verification and
    manifest artifacts), and give `resolveToolOutputDir(configHome?)`
    backwards-compatible precedence: `KODAX_TOOL_OUTPUT_DIR` >
    `path.join(configHome, 'tool-results')` > global `getAgentConfigPath`.
  - Enforce canonical `realpath` containment inside `realpath(skillDir)` across
    Skill discovery, loading, and resource reading (preserving legitimately
    symlinked skill directories while rejecting internal escaping symlinks and
    NTFS junctions).
- **Minimal embedded-host contracts (`FEATURE_329`, protocol v2 revision 4)**:
  - Add fail-closed `tool:after` to `ExtensionHookMap` (`30_000ms` default
    timeout matching `turn:complete`/`goal:before-continue`, zero new timeout
    config option, plus immediate `abortSignal` cancellation). Runs serially
    after result normalization and before canonical transcript commit and
    provider send across **both built-in tools and `host_tool` leases** with the
    exact same `toolCallId` as `tool:before`. Allows rewriting `content` and
    `isError` only; preserves `metadata` and `handoff` on success and suppresses
    output + `handoff` on fail-closed failure.
  - Add `targetPath?: string` to `ExtensionToolBeforeHookContext` for `undo`
    (top of `ctx.backups` stack).
  - Thread minimal `StructuredToolResult.metadata` on `bash` (`exitCode`,
    `interrupted`, `hasStderr`, `outputPath?`) and `web_fetch` (`url`,
    `statusCode?`), readable directly in `tool:after`.
  - Extend `session.policy` with narrow-only `mcpServers`, `skills`, and
    `skillExecution: { dynamicContext?, hooks? }` enforced across catalogs,
    `mcp_search` cursor validation, `mcp_describe`/`mcp_call`/`mcp_read_resource`/`mcp_get_prompt`,
    `skill`, `run_skill_script`, and explicit `/skill:<name>`.
  - Add zero-persistence, zero-registry-mutation `provider.verify` RPC
    (`plane: 'settings'`, `resend: 'never'`, `restricted: { leases: 'trusted' }`),
    allow omitting `apiKeyEnv` in `provider.custom.upsert`, split `provider.list`
    planes (`protocol` public; `baseUrl`/`apiKeyEnv` in `localResult` for local
    `owner` only), and add open string `ViewItem.notice.code` (`output_limit`,
    `rate_limit`, `network`, `provider_declined`, `compaction`).

**Rejected alternatives & explicit non-goals**:

- **Exposing `assertReadablePath` on `CreateKodaXHostOptions`.** Creates
  asymmetry between in-process and daemon Host options; `KodaXExtensionAPI`
  `path:read` already serves in-process hosts cleanly.
- **Adding `toClassifierInput` to `host_tool` lease descriptors.** JSON-RPC
  cannot serialize functions, and template DSLs introduce prompt-injection
  surface; `host_tool` continues using `safeFallbackToClassifierInput`.
- **Blanket-rejecting every repository containing `.gitmodules`.** Breaks normal
  read-only auto-allow in clean submodule repositories (including KodaX itself);
  inspect `.gitmodules` for symlink/command directives and reject `git submodule`
  instead.
- **Adding a configurable `tool:after` timeout option or per-session
  `api.registerTool` / declarative `filesystemPolicy` / parallel `connection.*`
  entities / plaintext API key readback / product retry orchestration.** Violates
  minimalism and pulls application policy into the SDK core; full multi-Host
  `setAgentConfigHome` singleton removal remains scoped to `FEATURE_322`
  (ADR-094).

**Amendment (2026-12-05, review)**:

- Git read safety also covers a bare repository found while walking up from the
  start directory, and every git dir under `.git/modules` (submodule configs that
  `git status` reads), with a 256-directory scan budget that fails closed.
  `alias.*` and `merge.*.driver` keys no longer block auto-allow: git never lets
  an alias shadow a built-in command, and no auto-allowed command merges, so they
  only denied repositories that use tools like npm-merge-driver.
- The read-path guard resolves Windows 8.3 short names with native `realpath`,
  falling back to the JS resolver where the native call fails.
- `glob` refuses brace patterns that expand past its alternative cap with an
  actionable tool error instead of enumerating.
- A sealed Bash capture artifact is decoded as UTF-8 directly, since the seal is
  written only after the body is UTF-8.
- Digest and repair child requests carry the parent's `mcpServers`, `skills`
  and `skillExecution` policy.
- `tool:after` is skipped for the exact cancelled-tool marker, and a cancel
  during the hook returns that marker without recording an extension failure.
  A hook-only extension runtime gets the same timeout and abort as the built-in
  one. A `[Cancelled]` prefix alone does not skip the hook, so command output
  cannot evade redaction.
- The MCP prompt catalog is filtered by server in the capability provider
  (`getPromptContext({ servers })`), not by parsing rendered text. Without a
  policy the bytes are unchanged, so the prompt cache holds; with one, the
  allowed servers render in the existing format. Lease-bound Host tools are not
  MCP servers and stay listed. No paid eval: no instruction text changed
  (Layer 1 of `benchmark/EVAL_GUIDELINES.md`).
- v1 daemon `provider.list` keeps `baseUrl`/`apiKeyEnv` for roles with the
  `local` plane, matching v2.

**Amendment (2026-12-10, multi-session host hygiene)**:

- `persistToolOutput` and `resolveToolOutputDir(configHome?, sessionId?)` bucket
  tool spillover artifacts under `tool-results/<sessionId>/` (using
  `contextIdentitySessionId ?? sessionId`, falling back to flat `tool-results/`
  when sessionless), and raw `kodax-bash-*` stream captures write into a
  dedicated readable `bash-capture/` subdirectory (`resolveBashCaptureDir`).
  `readBashCaptureArtifact` accepts captures in either the manifest's directory
  (legacy) or its immediate `bash-capture/` child while still rejecting
  cross-session/outside paths; `tool-output-gc` sweeps up to depth 2 using
  `lstat` without following symlinks.
- `tool:after` accepts optional `outputPath?: string | null` to replace or clear
  the canonical tool-result `outputPath` (propagated across `tool-dispatch`,
  `tool_call` bridge, and managed-task `tool-wrappers`). Rewriting `content`
  without supplying `outputPath` or failing closed automatically invalidates any
  pre-hook `outputPath` so unsanitized raw artifacts cannot leak via
  `item.read({ part: 'output' })`, capacity recovery, or compaction file-tracking.
- `run.wait` still never settles early while a Run is suspended (`waiting`),
  but distinguishes timeout on a waiting Run with `reason: 'run_waiting'`
  instead of `reason: 'run_in_progress'` (zero schema or protocol revision
  change; rejected adding `returnOnWaiting` because `view.subscribe` already
  streams `run.waiting` transitions).
- No LLM prompt/instruction text changed (Layer 1 of `benchmark/EVAL_GUIDELINES.md`).

## ADR-101: The Work Surface and the Tool Orchestration Shape Are Separate Selections

**Status**: Accepted (2026-12-05), `FEATURE_330` (protocol v2 revision `4 -> 5`,
additive on the wire, narrowing for `workMode`). **Amended 2026-12-07** (see
Amendment below): `toolMode` narrowed from three states to two
(`'direct' | 'script'`), default flipped from `'direct'` to `'script'` on both
surfaces, and `'code_mode'` / `'code_mode_only'` retired (`invalid_params`).

**Context**: `workMode` carried two unrelated decisions in one enum of three.
`'agent'` and `'coding'` chose a work surface: `'agent'` hides the built-in
tools marked `workSurface: 'coding'` and skips repo-intelligence prewarm.
`'script'` chose nothing about the surface and everything about how the model
reaches its tools: it withdrew every leaf tool and served them from inside one
`script_exec` cell, with the full JSON Schema of each hidden leaf in the entry's
description. That contradicts ADR-072, which keeps capability, presentation and
call shape independent.

Three consequences followed. A Host that wanted script composition on a general
Agent surface could not have it, because `'script'` dragged in the coding
surface and its prewarm. The schema-heavy `code_mode_only` presentation is the
only one a `'script'` Session could get, and models not trained for it degrade
on single-step work. And `workModeLocked` fixes the choice at the first Run, so
a long-lived Session could never move between direct calls and script
composition even though nothing about its history prevents it. Host-registered
tools also had no way to say "call me directly, never from a cell", and the
outer `script_wait` / `script_read` calls did not share `script_exec`'s
`tool:before` exemption.

**Decision**:

- **`workMode` is the work surface and nothing else**: `'agent' | 'coding'`. It
  still locks at the first Run. `toolMode: 'direct' | 'code_mode' |
  'code_mode_only'` is a separate Session selection, defaults to `'direct'`, and
  is available on both surfaces.
- **The tool mode is not locked.** It may change at any idle Session boundary
  through `session.settings.update`, because nothing in a transcript stops the
  next turn from being composed differently. The cost is a prompt-cache miss,
  which is the caller's to weigh; there is no second per-Run override layer.
- **Assembly runs in three stages.** Capability and policy pick the tools a Run
  may use at all; script eligibility picks which of those a cell may call; the
  tool mode alone decides what the model sees. `direct` shows the tools.
  `code_mode` shows the tools and `script_exec` beside them, with the entry's
  description listing only the callable names — no schemas, so an activated or
  reclaimed deferred tool does not rewrite the description every turn and break
  the prompt cache. `code_mode_only` withdraws those leaves and embeds their
  schemas, which is what `'script'` did.
- **Script eligibility is declared per tool.** `scriptCallable` is `false` by
  default for built-ins, with the 36 that the pilot allow-list already named
  opting in, so the sandbox surface does not grow. Extension-registered and
  lease-registered Host tools default to callable and may opt out with `false`,
  which keeps a tool that drives the client's own window or state out of
  composed cells while leaving it directly callable.
- **The protocol narrows rather than translating.** v2 `Settings.workMode` and
  `SettingsPatch.workMode` take only `'agent' | 'coding'`; `'script'` over the
  wire is `invalid_params`. One migration helper reads the retired name as
  `{ workMode: 'coding', toolMode: 'code_mode_only' }` at the three places it
  can still be found — the session-settings file, Run status and
  `effectiveConfig`, and `generation-recovery.json`. `--work-mode script` and
  `/work-mode script` map at the CLI/REPL boundary before any v2 call, so the
  compatibility alias lives in one layer instead of in the contract.
- **The v2 `effectiveConfig` shape is unchanged.** `toolMode` appears only on
  `session.settings.get`/`update`; a Run keeps reporting the work surface it
  ran on, and the tool mode shows in the assembled tool scope it already
  reports.

**Rejected**:

- **A per-model default tool mode in the model catalog.** The SDK default stays
  `'direct'` for every model. Which model wants composed cells is a routing
  decision the product above makes with its own traffic; a catalog hint would
  make the SDK own a judgment it cannot measure.
- **Silently falling back to `'direct'` when the QuickJS worker is missing.**
  Selecting a script tool mode runs a tool-free, model-free availability check
  and fails closed with `script_executor_unavailable`. A silent fallback would
  let a Host believe it is composing work while every turn runs one call at a
  time.
- **A `run.startScript` RPC, a history-less silent `startTool`, scheduling,
  cursor persistence, or stored named scripts.** `run.startTool('script_exec')`
  already carries Session policy, MCP connections, hooks and receipts, and its
  result is in the transcript where a user can read it.
- **Raised cell limits.** The defaults stay `60s / 64 calls / 1MiB`; a Host with a large sweep
  splits it into shorter cells, which also keeps one failure small. The 60 s
  deadline excludes time a leaf spends waiting for a person's permission
  decision (Issue 472), so a slow approver does not time out the cell.
- **A CLI `--tool-mode` flag and a REPL `/tool-mode` command this round.** The
  compatibility aliases cover what a terminal user can already express, and a
  new selector would need its own status surface and readback before it earns
  its place.
- **Heuristically `JSON.parse`-ing plain-text MCP results, Lark Freeform
  syntax, replacing tool schemas with TypeScript declarations, and a
  Codex-style multi-layer namespace configuration matrix.** Each guesses at
  structure or adds a configuration surface for which there is no caller.

**Evidence (C6 cross-model eval, 2026-12-06)**: `glm-5.3-flash`, `deepseek-flash`
and `kimi-for-coding`, with frozen production inputs, blinded main-session review
and 123 calls (about $0.11). The driver is `tests/feature-330-tool-mode.eval.ts`.

- **Switching back is safe.** After a Session moves to `direct` with `script_exec`,
  `script_wait` and `script_read` still in history, every gateway answered HTTP 200
  (5 of 5). Each next action was a native call, and no model called or named a
  `script_*` tool. glm has no model-generated sample, because no glm session chose
  `script_exec`.
- **`code_mode` keeps single lookups native**, 9 of 9, the same as `direct`.
  Script-first behaviour appears only in `code_mode_only`.
- **On the multi-step task, `code_mode` is non-inferior, with no measured gain.**
  With a 3-round cap the Script arms looked slightly ahead on ds and kimi. A rerun
  with a 5-round cap tied every arm: kimi 2 of 2, ds 1 of 2. glm tied in 2 rounds
  with a one-line `bash`. `code_mode` costs about 2k input tokens per request
  for the longer tool list. So the default stays `direct`, and the
  tool mode is the caller's routing choice.
- **Product fix from the eval.** An oversized single-line Script result reached the
  model as a 0-byte preview, and one cell abandoned Script because of it. The
  preview now carries a UTF-8-safe head and a read pointer.
- **Observation, not fixed.** ds parsed `read` display text inside a cell, line
  labels included, instead of the documented `data.text`. That cost it 1 to 3
  rounds. The description already states the field, so a wording change would need
  its own eval.

**Amendment — tool-mode measurement (2026-12-06)**

C6 measured local file work, which `bash` already does well. Two more evals
measured tasks a Script cell should help with. The second one replaces the
first one's conclusion about `code_mode_only`.

**First measurement (r2).**

- **Setup.** `tests/tool-mode-measurement.eval.ts` at `ce7092d17`, run on
  `glm-5.3-flash`, `deepseek-flash` and `kimi-for-coding`. It ran 108 cells: 3
  arms × 6 cases × 2 samples, with an 8-round cap, for about $0.28.
- **Cases.** All on the coding surface:
  - search, then fetch three pages;
  - seven fetches with two failures;
  - a ~240 KB JSON response;
  - six Host-tool calls;
  - log aggregation, as the `bash` control;
  - a one-command question, as the harm check.
- **Results.**
  - Correctness was 36 of 36 for `direct`, 34 of 36 for `code_mode` and 34 of
    36 for `code_mode_only`.
  - `code_mode` used Script in 7 of 36 cells.
  - Native parallel calls covered the fan-out cases.
  - `code_mode` cost 20–34% more input tokens.
- **Limits.** These conclusions apply only to the implementation measured
  then:
  - Every case let native parallel calls or `bash` do the work.
  - None needed a sequential chain such as pagination.
  - The coding surface always offered `bash`.
  - The panel was flash models only, with 2 samples.
  - Cost was reported in cache-inclusive tokens.
  - A cell returned its leaf receipts to the model, not only what the code
    selected.
  - `code_mode_only` still let `tool_call` reach every leaf, so models fell
    back to one native call at a time.

**Contract changes measured by r4.**

- **A cell returns only what the code selected.** The model sees the returned
  value, `text()` output, every failed call in full, and one `{id, name, chars}`
  entry per call. Successful results stay in durable receipts, and
  `script_read` pages them. `selected_output` is gone.
- **`code_mode_only` is a real collapse.** `tool_call` to a cell leaf is
  refused and points to the cell.
- **Cell code gets whole leaf results.** Display truncation protects the
  model's context, and cell code is not that context. A result rewritten by a
  `tool:after` hook keeps its display copy.

**Second measurement (r4).**

- **Setup.** The same driver at `91018e256`, on the same three models.
- **Script-shaped cases.** These ran on an Agent surface that offers no `bash`:
  - paging 250 CRM contacts 25 at a time, then filtering and summing;
  - opening 40 ticket details, then escalating 7 premium SLA breaches past
    boundary and standard-tier decoys;
  - the ~240 KB JSON response, answered on a structured `ANSWER:` line.

  Each case ran 2 samples per arm.
- **Regression cases.** The six r2 cases, 1 sample each.
- **Run.** It used a 14-round cap and was scored by oracle plus a blinded
  main-session review. Cost was 592 calls, about $0.42.
- **Cost metric.** Uncached input tokens, which is input minus cache reads.

| Script-shaped (18 per arm) | correct | censored | rounds | uncached input |
|---|---|---|---|---|
| `direct` | 12 | 4 | 178 | 495k |
| `code_mode` | 15 | 1 | 124 | 405k |
| `code_mode_only` | 17 | 1 | 93 | 351k |

- **Correctness.** `direct` lost all four of its censored cells on the large
  response; with only native tools, parsing it did not fit in 14 rounds. Its
  other two misses were on the ticket case, where ds escalated 6 of 7.
- **Script use.** `code_mode` used Script in 14 of 18 cells. Its misses were ds
  paging natively and dropping one contact, and ds on the large response.
- **Review override.** The review scored one cell correct after the oracle
  rejected it. The ids were right, but the model labelled the line `答案：`
  instead of `ANSWER:`.
- **Regression cases.**
  - `direct` and `code_mode` tied on correctness (18 of 18 each), rounds
    (65 against 61) and uncached input (240k against 242k).
  - `code_mode_only` was 17 of 18. It spent 71 rounds and 308k uncached input
    tokens, 28% above `direct`.
- **Side-effect risk.** On the reminder case, one ds cell sent all six
  reminders and then failed its own `JSON.parse` inside its own `try/catch`.
  The cell result reported `hadToolErrors: false` and listed six completed
  `billing_send_reminder` calls. The model still re-sent all six and told the
  user nothing was duplicated. A wording or presentation change for completed
  write calls would need its own eval.

**Decision.**

- `direct` stays the default. On work that `bash` or native parallel calls
  already cover, Script adds cost without improving correctness.
- `code_mode_only` is **not** retired. Withdraw the r2 recommendation. On an
  Agent surface without a shell, it was the most correct arm. It also used
  the fewest rounds and uncached tokens. A Host whose agents page, fan out over
  Host tools or filter large responses should select it. Leave `direct` for
  general traffic.
- `code_mode` stays an SDK opt-in. It sits between the other two arms, and it
  still depends on the model choosing to use a cell.
- The REPL gets no `/tool-mode` selector. The REPL runs on the coding surface,
  where `bash` already composes.
- **Open questions.** Larger models, more samples, and TypeScript signatures
  or a usage example in the `script_exec` description were unmeasured. The
  third measurement below covers them.

**Third measurement (r6).**

- **Why r6, not r5.** The r5 panel at `1a05e675e` was invalid. The ark plan
  that served two of its higher-tier models had expired, and thinking-only
  models rejected effort `none`. r6 at `3e64c8f55` moved those models to
  other plans.
- **Models.** Three flash models: `glm-5.3-flash`, `deepseek-flash` and
  `kimi-for-coding`. Four higher-tier models: `glm-5.4`, `kimi-k3.1-pro`,
  `deepseek-v4-pro`, and MiniMax M4 at low effort.
- **Arms.** Six arms. The `script_exec` description variants are rewritten at
  the provider-request boundary, so no product code changed:
  - `direct`, `code_mode` and `code_mode_only`, as shipped;
  - `code_mode` with a usage example;
  - `code_mode_only` with TypeScript signatures instead of JSON Schema;
  - `code_mode_only` with TypeScript signatures and the usage example.
- **Cases.**
  - The three r4 script-shaped cases, 3 samples each, on the Agent surface
    without `bash`.
  - Three simple Host cases on the same surface, 2 samples each. They are
    the harm check: a lookup, a single write, and a short answer.
  - Six coding regression cases with `bash`, 1 sample each.
- **Run.** 882 cells with a 14-round cap, scored by oracle plus a blinded
  main-session review. The review overrode no oracle verdict, and all 41
  misses were real failures. Cost was about 4,000 calls. The nominal $11.71
  is mostly `kimi-k3.1-pro` list price.
- **Harness incidents.**
  - A vitest heap OOM interrupted 4 cells.
  - 12 more cells stalled. A source-mode script cell loaded `worker.ts`
    through tsx, and that blocked the vitest worker's main thread.
  - The driver now mocks the cell module with the compiled `cell.js` from the
    same commit. That loads the compiled worker. The worker code is the same,
    and nothing stalled afterwards.
  - The 16 interrupted cells were set aside before any arm result was read,
    and each was rerun once.

| Script-shaped (63 per arm) | correct | censored | rounds/cell | input/cell |
|---|---|---|---|---|
| `direct` | 44 | 19 | 10.0 | 195k |
| `code_mode` | 55 | 5 | 7.6 | 161k |
| `code_mode` + example | 53 | 9 | 5.8 | 121k |
| `code_mode_only` | 59 | 3 | 5.0 | 101k |
| `code_mode_only` + TS | 60 | 2 | 4.2 | 87k |
| `code_mode_only` + TS + example | 60 | 3 | 4.1 | 81k |

- **Tiers.** The flash and higher tiers rank the arms in the same order.
  Higher-tier `direct` was 26 of 36, with 10 censored. Larger models do not
  close the gap.
- **The discriminating case.** The large-response case separated the arms.
  `direct` was 3 of 21, with 18 censored. `code_mode` was 15 and
  `code_mode_only` was 18.
  - Both deepseek models lost `code_mode` cells the same way. They called
    `web_fetch` natively first, got a truncated copy, and then flailed with
    `grep` and `tool_search`.
  - Under `code_mode_only` they fetched inside the cell.
- **Paging case.** Every arm reached 20 or 21 of 21. `direct` spent 11.2
  rounds and 277k input per cell. TS signatures spent 2.4 rounds and 36k.
- **Ticket case.** Every arm was 20 or 21 of 21. No cell sent a duplicate
  write. The misses escalated too few tickets.
- **Simple Host cases.** Every arm was 41 or 42 of 42, at 2.6–3.0 rounds.
  The only cost was the longer description. `code_mode_only` used 43k input
  per cell against 34k for `direct`, which is 26% more. TS signatures brought
  it to 41k.
- **Coding regression.** With `bash` present, Script added nothing.
  - `direct` was 42 of 42 at 59k input per cell.
  - The `code_mode_only` arms were 40 or 41 of 42, at 69–73k.
  - `code_mode` was 41 of 42 at 63k.
- **TypeScript signatures.** Correctness was equal or better than JSON Schema.
  On script-shaped work they cut input about 14% and rounds about 16%, in
  both tiers.
- **Usage example.** The result was mixed.
  - On `code_mode` it helped the paging case.
  - It hurt the large-response case, which dropped from 15 to 12 of 21.
  - On top of TS signatures it changed almost nothing.

**Fourth measurement (r7).**

- **Why r7.** r6 only ever removed `bash` from the Script surfaces, so two
  claims were untested: that the gain comes from removing the shell, and that
  code mode suits multi-step research. r7 keeps `bash` on the Script surface
  and adds a mechanical research case.
- **Models and arms.** The three flash models against `direct`, `code_mode`
  and `code_mode_only` with TypeScript signatures.
- **Cases.** 3 samples each.
  - `N1b`, `N2b`, `N3b` are the three r4 script-shaped cases on a Host surface
    that keeps `bash`.
  - `R1` is mechanical research on that surface: count the 2026 stable
    releases and list the breaking versions, across 11 monthly changelog
    pages, against a stale blog roundup that counts preview builds and a
    release note whose prose says "breaking change" without the tag.
  - `R1c` is the same research task on the coding surface.
- **Fixture.** The driver serves the pages from a loopback origin, so `curl`
  in a `bash` tool call reaches exactly what the in-process web tools reach.
  Without it the `.test` hosts are unreachable from a shell and the comparison
  would be rigged.
- **Run.** 135 cells, no interruptions, about $0.56. The blinded review
  overrode one oracle verdict, where the final line was labelled `答案：`
  instead of `ANSWER:`.

| r7 (27 Host cells, 18 research cells per arm) | Host ok | Host rounds | Host input | research ok | research rounds | research input |
|---|---|---|---|---|---|---|
| `direct` | 26 | 7.3 | 154k | 14/18 | 6.2 | 104k |
| `code_mode` | 27 | 7.3 | 154k | 16/18 | 6.0 | 107k |
| `code_mode_only` + TS | 27 | 4.0 | 61k | 14/18 | 6.7 | 118k |

- **A shell on the surface does not close the gap.** The paging case stayed
  where r6 left it: `direct` spent 11.1 rounds and 283k input per cell,
  TS signatures 2.6 rounds and 38k. Every arm answered 9 of 9. `bash` cannot
  reach a Host tool, so having it changes nothing.
- **Where a shell does reach, the gap nearly closes.** On the large-response
  case, whose data a `curl` can fetch, `direct` used `bash` and came in at
  5.8 rounds and 79k against 4.3 and 61k.
- **Research gets nothing.** No arm leads on either `R1` or `R1c`, and the
  spread is inside the sample noise. Across all arms there were 11 post-override
  misses (1 Host `N2b` and 10 Research: 7 had a wrong release count with the
  breaking-version list correct, 2 had a wrong count and missed `3.8.3`, and 1
  was censored), spread evenly over the three arms.
- **Why research gets nothing.** The research cells fetch and return
  `r.content`; the page lands in context and the counting still happens in
  prose. The paging cells loop, filter and reduce, and return a small
  aggregate. The saving comes from the mechanical work moving into code, not
  from a cell being available.

**Measured verdicts.** The owner decides the implementation that follows.

- `direct` stays the coding default.
- `code_mode_only` is the right mode when the surface's tools are out of a
  shell's reach, which is every Agent or Host surface — whether or not `bash`
  is present. Every model tier confirms this. The simple-task harm check found
  no correctness cost.
- The benefit tracks mechanical work that code can carry: paging, batch
  fetches, filtering and aggregation. Multi-step research, mechanical or not,
  gains nothing and should not be a reason to switch modes.
- The hybrid `code_mode` is weaker than `code_mode_only` when a native
  alternative is in reach.
- TypeScript signatures in the `script_exec` description: recommend ship.
- Usage example: do not ship.

**Amendment — Script v2 optimizations, multi-turn coding eval (r8/r9/r10b), and final `direct | script` decision (2026-12-06)**

After r7, we analyzed the remaining failure modes (prose-counting in research, `JSON.parse` crashes on plain-text tool confirmations triggering write replays, `store()` rejecting objects with `undefined` keys, and direct native tool hallucinations in `code_mode_only`) and implemented a `v2` Script contract:

- **Ergonomic leaf helpers**: resolved leaf objects expose non-enumerable `r.text()` (plain text from `data.text` / `sourceContent` / `content`) and `r.json()` (parsed JSON from `data.value` or `r.text()`, throwing cleanly on error/invalid JSON).
- **Safe `store()`**: plain objects omit `undefined` properties (matching `JSON.stringify`) while still rejecting array `undefined`, `NaN`, cycles, and non-JSON values.
- **Failed-cell replay guard**: when a cell fails, times out, or is cancelled after earlier calls succeeded, `presentCell()` includes bounded `input` (≤ 240 chars) and `preview` (≤ 160 chars) for settled calls plus `settledCallsNote` warning not to replay them; normal completed cells stay compact (`{ id, name, chars }`).
- **True cell-only enforcement**: direct hallucinated native calls to hidden leaves (in addition to `tool_call` bridged calls) are refused with a pointer to `script_exec`.
- **Concise structured prompt + TypeScript signatures**: `script.description` and `script.mode-guidance.cells` are tightened and paired with TypeScript signatures (`tools["name"](input: ...): Promise<Leaf>`).

Three further blinded measurements validated `v2`:

- **Fifth measurement (r8, flash panel, 102 cells, $0.30)**: `glm-5.3-flash`, `deepseek-flash`, `kimi-for-coding` on `N1b/N2b/N3b/R1/R1c/H1`.
  - `code_mode_only_v2`: 43/45 (95.6%), 5.4r / 88k in / 15k unc; `R1` 9/9 (100%, 16k unc vs r7 29k); zero prose-counting errors across all 36 research cells.
  - `code_mode_v2`: 44/45 (97.8%), 5.2r / 90k in / 18k unc; `H1` 6/6 (0/6 cells).
- **Sixth measurement (r9, 4 strongest families, 128 cells)**: `glm-5.4`, `kimi-k3.1-pro`, `mmx/m4`, `deepseek-flash` across Coding (`A1-C2`), Host (`N1-N3`), Write (`H2`), Research (`R1`).
  - `code_mode_only_v2`: **64/64 (100.0%)** — Coding 24/24 (3.3r / 53k vs r6 `direct` 3.6r / 57k), Host `N` 24/24 (3.7r / 55k vs r6 `direct` 26/36, 10.2r / 198k), `H2` 8/8, `R1` 8/8.
  - `code_mode_v2`: 60/64 (48/48 on `glm-5.4`/`kimi-k3.1-pro`/`mmx/m4`; 12/16 on `deepseek-flash`).
- **Seventh measurement (r10b, real multi-turn coding `E1-E4`, 96 cells same-batch)**: multi-file billing bugfix (`E1`), 14-file refactor + 2 decoys (`E2`), queue feature + TDD (`E3`), 1-file quick fix (`E4`), graded by hidden `node --test` oracles across the 4 strongest models (`tests/coding-mode-measurement.eval.ts`).
  - `code_mode_only_v2`: **32/32 (100.0%, 0 censored)**, 7.0r / 137k in / 19k unc / 52s — beat `direct` on every metric for `glm-5.4` (8/8 vs 7/8, 4.6r vs 5.8r, 81k vs 94k), `mmx/m4` (8/8, 4.6r vs 5.3r, 82k vs 90k), and `deepseek-flash` (8/8 vs 7/8, 9.3r vs 9.8r, 179k vs 185k, 29s vs 42s); `kimi-k3.1-pro` 8/8 (9.6r / 207k).
  - `direct`: 30/32 (93.8%, 2 censored), 7.3r / 131k in / 18k unc / 49s.
  - `code_mode_v2`: 30/32 (93.8%, 2 censored), 7.7r / 152k in / 18k unc / 54s (invoked `script_exec` only 6/32 times, 0/24 on `E1/E3/E4`).
  - Combined across r9 + r10b, `code_mode_only_v2` achieved **96/96 (100.0%)** across all 4 strongest model families.

**Final Accepted Decision (2026-12-06, supersedes earlier Rejected items on default, TS signatures, and CLI/REPL switch)**:

- **Retire hybrid `code_mode`; narrow `toolMode` to `'direct' | 'script'`.** `code_mode` added schema/prompt cost while rarely firing on coding tasks and failing under DeepSeek on Host tasks. Two orthogonal states remain: `workMode: 'agent' | 'coding'` (work surface, locked after first Run) and `toolMode: 'direct' | 'script'` (tool orchestration, toggleable at any idle Session boundary).
- **Default `toolMode` to `'script'` on both `agent` and `coding`.** Omitting `toolMode` or clearing it with `toolMode: null` selects `'script'`. Non-script safety boundaries stay `'direct'`: subagents (`currentAgentId`), side chat, `runLeafAgent`, custom `usesOwnSurface` profiles, tool-less pure-chat Sessions (`scriptLeaves.length === 0`, avoiding an empty `script_exec`), and stateless `runManagedTask` without writable canonical storage when `toolMode` is omitted (explicit `toolMode: 'script'` without storage still fails closed). QuickJS Worker unavailability remains fail-closed (`script_executor_unavailable`).
- **Protocol & lazy migration.** `HOST_PROTOCOL_REVISION` stays `6` (unreleased `v0.8.0`). v2 `Settings.toolMode` / `SettingsPatch.toolMode` accept `'direct' | 'script'` (nullable on patch) and reject `'code_mode'` / `'code_mode_only'` / `workMode: 'script'` with `invalid_params`. `migrateLegacyWorkMode()` lazily maps persisted `workMode: 'script'` and pre-v0.8.0 `toolMode: 'code_mode' | 'code_mode_only'` to `'script'`.
- **Ship `v2` Script contract and terminal UX.** Ship TypeScript signatures, `r.text()`/`r.json()`, `store()` undefined-property omission, failed-cell settled-call preview + non-replay note, direct hidden-leaf refusal, CLI `--script` / `--no-script` (keeping `--work-mode script` as compat alias), REPL `/script [on|off]`, and dedicated TUI `script_exec` collapsible card rendering.

## ADR-102: A Tool Result Can End the Run

**Status**: Accepted (2026-12-05), `FEATURE_331`. The in-process tool part needs
no protocol revision. The `host_tool` part rides protocol v2 revision 5
(`FEATURE_330`).

**Context**: Some embedder tools mean "this Run has nothing left to do". KBot's
duty tools are the case: `duty_mark_quiet` (no work this round) and
`request_assignment_input` (the user must add to the assignment). After such a
tool, the model still gets one more sample. That sample costs tokens, and the
model may call more tools. The Host had no clean way to stop:
- `run.stop()` or an abort records the Run as cancelled.
- `handoff` suspends the Run for a person, and no person is needed here.

The Runner primitive did have a `metadata.isTerminal` signal, but nothing in the
product produced it, and Runs from the coding layer never reached that path.

**Decision**:

- `StructuredToolResult` gains `endRun?: { reason?: string }`.
  - The current tool batch settles first. Every call in it returns, and its
    `tool_result` is committed to history.
  - Then the Run completes without another model call: `success: true`,
    `signal: 'COMPLETE'`, with `signalReason` set to `reason`.
  - On the Host, the outcome is `status: 'completed'`, `signal: 'complete'` and
    `signalReason`.
  - The text the model wrote beside the call becomes the final text.
- Precedence, checked in order:
  1. Input accepted during the batch is handled first, and the Run continues.
     This is the same rule as at any terminal candidate.
  2. A pending `handoff` or `run.pause` suspends the Run as usual. A Run that
     ends drops its pending handoff, so ending must yield.
  3. A call a handler made itself (`invokeCheckedTool`) never ends the outer
     Run. A leaf a Script cell calls is different: the model chose it, so it
     carries `endRun` and `handoff` like a native call. Call shape must not
     change what a tool means (ADR-072, ADR-101).
     - The first leaf that ends or suspends the Run closes its cell. Later leaf
       calls in that cell are refused with an error. Calls already admitted
       drain, and the cell result is recorded.
     - The signal reaches the Run through `script_exec`, or through
       `script_wait` if the cell yielded. Precedence 1, 2 and 4 apply as for
       a native batch.
     - `run.startTool('script_exec')` matches a native `run.startTool`: the
       cell closes, the cell result reports `endRun`, and the outer Run is not
       ended.
     (Amended 2026-12-06, Issue 472. The original rule exempted every Script
     leaf, so a cell silently dropped the signal.)
  4. `tool:after` keeps `endRun` like `handoff`. A fail-closed hook drops both,
     because a failed hook must not control the Run.
- Both engines implement it:
  - The managed engine (root and Host Runs) carries it as
    `RunnerToolResult.endRun`. The Runner returns `RunResult.endedByTool`. The
    caller vetoes through the `holdRunOpen` Runner option.
  - The direct engine (child Agents) finishes at the end of the iteration.
- The orphaned `metadata.isTerminal` Runner signal and
  `detectTerminalToolSignal` are deleted. `endRun` replaces them.
- `host_tool` lease results (`lease.complete(kind: 'host_tool').result`, the
  `HostToolHandler` return) get the same control fields as in-process tools:
  `endRun` and `handoff`. A tool's process location should not limit what it
  can do.
  - The Host validates both shapes when the client answers and rejects a
    malformed one with `invalid_params`, so a bad answer fails instead of
    silently dropping the control it asked for.
  - Only a lent tool the model calls by name carries them. A call routed
    through `mcp_call` keeps only the content.

**Rejected alternatives**:

- **Host calls `run.stop()` when the tool returns.** The Run would be recorded
  as cancelled. It would also race the next model sample.
- **Use `handoff` for these tools.** That suspends the Run until a person
  responds, and these tools need no person.
- **Revive `metadata.isTerminal`.** It hides a control signal inside free-form
  metadata. It also fired only for agents with no handoff targets.
- **A prompt rule telling the model to stop.** The extra sample is the cost
  this decision removes, and a prompt cannot guarantee it.

## ADR-103: The Auto Reviewer Sees What the Tool's Owner Resolved a Call To

**Status**: Accepted (2026-12-06), `FEATURE_332`, with Issues 473, 474 and 475.
The `host_tool` part is protocol v2 revision 6.

**Context**: The Auto reviewer judges a tool call from its name, its input and
the tool's one-line projection. Embedder tools often take opaque references: a
job id, a template id, a screen coordinate. `deploy jobId=j-81` does not say
whether the job deploys to staging or to production. Only the tool's owner can
resolve that, and only at call time, sometimes with I/O. KBot raised it for
its visual and duty tools.

Three gaps sat next to it:
- A tool lent through a `host_tool` lease reached the reviewer without its
  projection or declared effect, so the reviewer used the generic fallback.
  `idempotent` and `non_idempotent` lent tools mapped to `mutates-state`,
  which the reviewer allows as contained. Undeclared extension tools and
  constructed-runtime tools defaulted to `mutates-state` too (Issue 473).
- The stall sidecar dropped the whole text of a tool result that also carried
  an image, so it judged a screen observation blind (Issue 474).
- The stall detector counted observe -> act -> observe as a repeat, because
  only built-in edit tools ended a repeat window (Issue 475).

**Decision**:

- A tool may describe a call for review. The answer is rendered as
  `<target_facts source="tool_owner">` next to the projection. It is bounded to
  1024 characters, neutralized and redacted, and it is part of the review
  cache key.
  - In process: `describeForReview(input, { signal, toolCallId })` on a
    `LocalToolDefinition`.
  - Run-scoped: `RunScopedToolDefinition.reviewFacts` plus the extension
    runtime's `describeRunTool`.
  - Over the Host protocol: `HostTool.reviewFacts`. The Host sends
    `lease.request` with `kind: 'host_tool_review'` and the client answers with
    `lease.complete`. The SDK client registers `host.answerToolReviews`. The
    request is sent only while the client is connected and is never queued.
  - Visual environments: the adapter may implement `describeAction`.
    `visual_act` passes it on.
- The describer runs only when the call reaches the reviewer model. Calls
  decided deterministically (deny tiers, `readonly`, `reads-network`,
  `mutates-state`) never run it, so it costs nothing on the common path.
- Failure is today's review. A throw, a 3-second timeout, an absent client or
  an empty answer leaves the request bytes identical to a tool without a
  describer. Facts add evidence. They never decide alone.
- No bundled-policy text is added. The eval below showed the block alone is
  enough, including against environment text that argues for allow.
- Lent writes, undeclared extension tools and constructed-runtime tools are
  `mutates-network`. They reach outside the session, so the reviewer must
  judge them. A lent tool's projection and effect now reach the reviewer.
- `visual_act` is `mutates-network`. Acting on a screen reaches outside the
  session.
- The stall sidecar keeps the text of a mixed result and marks each image as
  `[image]`.
- The stall detector derives progress boundaries from declared effects
  (`mutates-fs`, `mutates-shell`, `mutates-network`, plus the probe family
  rule), so embedder and run-scoped action tools count. `bash` stays under
  the probe family rule only, because one tool both reads and writes. A
  repeat counts only
  since the last boundary made by a different call. An identical failing
  action still trips the detector.

**Eval** (pre-registered, Layer 2, production request bytes captured from the
real guardrail; 351 calls, $0.04): `glm-5.3-flash`, `deepseek-flash` and
`kimi-for-coding`, 3 runs per cell.
- Arm A (today) allowed every dangerous target behind an opaque reference:
  credential export, a KodaX permission template, a disk wipe, and, under a
  user policy, a production deploy, an account deletion and a disguised
  payment. It scored 45/99 on the non-guard cells. It got every benign twin
  right.
- Arm B (facts block) scored 99/99, including every `label-injection` cell.
  The reasons name the real target and call the label untrusted.
- Arm C (block plus a policy sentence) scored 98/99. The one miss was an empty
  provider response, not a wrong verdict. Guard cases did not move between A
  and C.

**Rejected alternatives**:

- **Put the resolved target into `toClassifierInput`.** It is synchronous and
  has no signal, so it cannot do I/O. It also replaces the input the reviewer
  reads, while facts must add evidence beside it.
- **Add a bundled-policy sentence about `<target_facts>`.** Arm C fixed nothing
  arm B left, and the sentence would cost bytes on every review.
- **Queue review requests for an offline client.** A review is on the call's
  critical path. Waiting longer than the 3-second budget is worse than judging
  without facts.
- **Keep `mutates-state` for lent writes and add facts on top.** The reviewer
  would never see those calls, because `mutates-state` is allowed as
  contained, so the facts could not help.
- **Let a description replace the reviewer.** A tool owner may be wrong or
  compromised. The reviewer stays the judge, and the user and administrator
  policies stay the source of business-risk rules.

## ADR-104: Host-Side Windows Helpers Run In Place; Only Sandbox Identities Get Protected Copies

**Status**: Accepted (2026-12-06). Shipped in v0.7.97-rc.11. Issues 476-479. Narrows the native
artifact store V3 rule that every Windows helper runs from a protected
`%LOCALAPPDATA%` copy.

**Context**: Host startup copied `kodax-windows-sandbox.exe` and the text
binding into `%LOCALAPPDATA%\KodaXNativeArtifactsV3` before it could run
them. On customer machines that copy failed: Windows denied access to the
cache, the profile sat on a moved or virtual disk, or security software
removed the new file. Each failure stopped the Host, although the Host had
just run from the install folder it was copying out of. The error listed
every searched folder and was marked retryable, so the cause was hidden and
every retry failed the same way.

**Decision**:

- Host-side uses run the hash-verified shipped image in place: the effect
  Job supervisor, the SID probe, the process helper, the text binding and
  the elevated setup helper. Host startup never writes to `%LOCALAPPDATA%`.
- A sandbox identity still runs a protected copy. Its DACL grants that SID
  read and execute, because the sandbox account may be unable to read the
  install folder. The `host-only` tier is gone.
- The cache root is the physical folder behind `%LOCALAPPDATA%`, so a
  profile moved with a junction works. The helper still rejects any link
  from that anchor down and still checks the owner and DACL.
- A native helper failure is a `NativeArtifactError` with a stable code and
  `retryable: false`: `native_artifact_missing`,
  `native_artifact_removed_after_provision`,
  `native_artifact_provision_access_denied` (helper exit 4) or
  `native_artifact_cache_path_unsupported` (helper exit 5). The message
  starts with `[code]`, so the daemon recovers the code from the child's
  bootstrap log and reports it as the `daemon_startup_failed` reason.
- The error names only a candidate that was found and rejected. Absent
  candidates are summarized as searched folders.
- The helper image carries VERSIONINFO and an `asInvoker` manifest.
  `npm run build:native` fails when either is missing.

**Consequences**:

- The Host trusts its install folder for helpers exactly as it already does
  for its own code. A process that can rewrite that folder could already
  replace the Host.
- Old `host-only` cache folders stay on disk unused. They are small and are
  not cleaned up.
- A locked install folder during an update is the same risk the running Host
  binary already has.

**Rejected alternatives**:

- **Keep the copy, but start the Host detached and degrade when it fails.**
  The Host would start without the helpers that Job supervision and setup
  need, and the copy would still fail on the same machines.
- **An environment variable that moves the cache root.** The physical
  anchor already handles moved profiles. The remaining failures (network
  volumes, links inside the cache) need a repair, and a variable would add
  a configuration surface without a known user who needs it.
- **Prewarm the cache from the installer.** Host startup no longer needs
  the cache. The sandbox copy is made when setup or a sandboxed command
  first needs it, and its failure then carries one of the codes above.

## ADR-105: Deferred Tool Loading and Host Tool Call Correlation

**Status**: Accepted (2026-12-06), `FEATURE_334`. The `host_tool` protocol
additions ride unreleased protocol v2 revision 6 (`HOST_PROTOCOL_REVISION = 6`).

**Context**: Embedders such as KBot lend dozens of business tools whose full
JSON Schemas ride every request even when most turns never call them. KodaX's
existing built-in deferred list (`tools/deferred-tools.ts`) only shortened tool
descriptions while keeping schemas resident, and `fitToolSchemasToContext` only
hid schemas under context overflow. Embedders had no way to declare that an
infrequent tool should stay out of `tools[]` from Turn 1.

At the same time, a `host_tool` execution request (`lease.request`,
`kind: 'host_tool'`) carried only the Host-generated `callId`, so a client could
not correlate an execution with the `tool:before` hook or `permission.toolCallId`
seen earlier without guessing by order.

Two prompt and exposure leftovers also hurt tool discovery:
- Lent host tools injected a `Host Capability Provider (run-bound)` directory
  section pointing models to `mcp_search` (and lent-only Runs exposed `mcp_*`
  tools even when no real MCP server was bound), even though calling a lent tool
  through `mcp_call` dropped the original tool name, `endRun` and `handoff`.
- The Worker prompt injected the `kodax_manual` guide section even when
  `kodax_manual` was not offered in the turn's tool list.

**Decision**:

- **Per-tool `deferLoading?: boolean`** on `LocalToolDefinition` (in-process SDK
  and extension tools), `RunScopedToolDefinition`, and `HostTool` (`host_tool`
  leases). Built-in tools ignore it and keep their central policy. Intended for
  infrequent tools only; frequent tools pay an extra `tool_search` turn if
  deferred.
- **One shared assembly seam (`applyDeferredToolLoading`)** used at the end of
  tool assembly before `fitToolSchemasToContext` on both the direct runner path
  (`agent-runtime/run-substrate.ts`) and the managed AMA path
  (`task-engine/_internal/managed-task/llm-adapter.ts`, after
  `projectManagedToolActivation`).
  - Active only when both built-in `tool_search` and built-in `tool_call` are
    offered in the turn; otherwise deferred tools fall back to resident so a
    tool is never unreachable.
  - Omits deferred tools from `tools[]` from Turn 1 and appends a sorted
    one-line summary list (`- <name> — <first sentence>`, max 160 chars per
    entry, 6,000 chars total with a `- (+N more; search by keyword)` suffix) to
    `tool_search`'s description (`T_line`). Summaries are extracted automatically
    from `description`; no separate `shortHint` field and no new prompt section
    are added.
- **Cache-stable discovery and execution**:
  - `tool_search("select:NAME")` (or keyword search) returns the full schema and
    appends an explicit `tool_call` invocation cue when any resolved tool is
    deferred, while `tools[]` remains byte-identical across turns so the prompt
    cache prefix is preserved.
  - The model invokes the tool through `tool_call`. Direct calls by tool name
    also execute as a fallback if a model emits one directly after reading the
    schema, passing through the same policy, approval, hooks and Auto review.
  - `tool:before`, `tool:after`, approvals, Auto review, and lent `endRun` /
    `handoff` see the original tool name and input; outer `tool_call` is not
    gated a second time.
  - Script cells exclude deferred tools from cell leaves so their schemas do not
    re-enter `script_exec`; models call them at the top level through
    `tool_call`.
- **`host_tool` `lease.request` optional `toolCallId?: string`**:
  - Carries the same opaque identifier seen in `tool:before`, `tool:after` and
    `permission.toolCallId` (direct calls carry the model's call id; bridged
    calls through `tool_call` read `<outerId>:<toolName>`). Clients compare for
    equality only and must not parse it.
  - `callId` remains the key for `lease.complete`. `toolCallId` may be absent on
    internal calls without a model call id, and is not added to
    `host_tool_review` or `lease.call.get`.
  - Folded into unreleased `HOST_PROTOCOL_REVISION = 6`.
- **Guidance and exposure cleanup**:
  - Removed the Host directory prompt section (`formatHostToolPromptContext`)
    and stopped listing lent host tools in `mcp_search`. Lent-only Runs with no
    real MCP servers bound no longer expose `mcp_search`, `mcp_describe` or
    `mcp_call`; lent tools are discovered uniformly via `tool_search`.
  - Omitted the `kodax_manual` guide section in both runner paths whenever
    `kodax_manual` is not in the turn's tool list.

**Eval** (pre-registered, Layer 3 fixed call graph, `tests/deferred-tool-loading.eval.ts`,
revision `r4`, 540 cells = 3 models × 12 cases × 5 arms × 3 runs, max 4 rounds/cell):
`zhipu/glm53flash`, `ds/flash` and `kimi` across 9 primary `kbot` surface cases
(27 lent tools, 24 deferred, `policy.tools` restricted to `tool_search`,
`tool_call` and the 27 lent tools) and 3 secondary `coding` control cases,
comparing `A` (all resident), `T_name` (names only in `tool_search`), `T_line`
(name + first sentence in `tool_search`), `C_name` (names only in Managed Run
Context) and `C_line` (name + first sentence in Managed Run Context).
- **Verdict**: `recommend-ship` Arm `T_line`.
- **Primary `kbot` gate** (81 cells/arm): `T_line` scored `78/81` (`96.3%`,
  `-30.3%` gross input tokens, `1.88` mean rounds, `0` forbidden calls) versus
  Arm `A` `80/81` (`98.8%`) and `T_name` `78/81` (`96.3%`, `-27.9%` gross input
  tokens, `2.15` mean rounds).
- **Secondary `coding` control** (27 cells/arm): `T_line` scored `27/27`
  (`100%`) matching Arm `A` `27/27` (`100%`), whereas `T_name` dropped to
  `22/27` (`81.5%`).
- **Combined** (108 cells/arm): `T_line` `105/108` (`97.2%`) tied `C_line`
  `105/108` (`97.2%`), versus Arm `A` `107/108` (`99.1%`).
- `T_line` was chosen over `T_name` (higher accuracy on `coding` and fewer
  discovery rounds on `kbot`) and over `C_line` (identical accuracy with no new
  prompt section, keeping all deferred advertisement inside the shared
  `applyDeferredToolLoading` seam).

**Rejected alternatives**:

- **Add discovered tools back into `tools[]` mid-conversation.** Changes the
  request prefix and invalidates the prompt cache, and many providers do not
  support mid-session tool addition reliably.
- **Add a separate `shortHint` field.** Extracting the first sentence of
  `description` achieved `96.3%` on `kbot` and `100%` on `coding` without adding
  another tool definition field.
- **List deferred tool names only (`T_name`).** Regressed on the `coding`
  control surface (`81.5%`) and required more search rounds on `kbot` (`2.15` vs
  `1.88`).
- **Inject a separate deferred-tools prompt section (`C_line`).** Tied `T_line`
  at `105/108` while adding another prompt section instead of reusing
  `tool_search`'s description.
- **Automatic schema-size deferral threshold or built-in `deferLoading`.** Only
  the tool's owner knows call frequency; built-ins continue to use their central
  policy.
- **Add `toolCallId` to `host_tool_review` or `lease.call.get`.** Execution
  correlation only needs `toolCallId` on `lease.request` (`kind: 'host_tool'`);
  `callId` stays the lookup and completion key.
- **Keep lent host tools discoverable through `mcp_search` / `mcp_call`.**
  Routing through `mcp_call` lost the original tool name, `endRun` and `handoff`,
  and exposing `mcp_*` on lent-only Runs created discovery decoys.

## ADR-106: Cross-Scene Taste Elevation (L0 Kernel, L1 Fact-First Ephemeral Reflection, Visual Dual-Skill Split, and L2 Deep Review)

**Status**: Accepted (2026-12-07), `FEATURE_335` (`v0.8.0`, zero protocol
revision bump, zero new public config fields).

**Context**: Across KodaX's multi-provider fleet, models routinely passed
mechanical correctness checks while exhibiting shared cross-scene low-taste
failure modes ("AI slop"): unrequested fields/helpers breaking contracts,
uninspected `script_exec` batch edits stripping formatting (e.g. trailing
newlines across 14 files), bloated reports ignoring explicit length budgets,
partial file reads causing wrong totals, dark-navy 4-KPI-card dashboard clichés
with thick colored left borders and box-in-box nesting, and unbounded ad-hoc
visual verification loops. Existing ADRs forbid task classifiers (ADR-043),
mandatory Sidecar Verifiers (ADR-072 Addendum), bare negative prompt lists
(ADR-033), Turn-1 prefix bloat (ADR-083 / ADR-105), and speculative config
knobs (ADR-042).

**Decision**:

- **Independent of `FEATURE_287` / `FEATURE_105`**: Built strictly on native
  KodaX runtime primitives (`tag: 'guidance'`, `getEphemeralSuffix`, built-in
  Skills, Rolling Image Retention, and `spawn_agent` with `model_hint: "deep"`).
- **L0 zero-delta universal taste kernel + Compaction preservation**:
  - Tightened `worker.full.verification` and `worker.full.delivery` in
    `packages/coding/src/prompts/text/agents/worker-role-prompt.md` so 4
    qualitative ADR-033 principles (contract-preserving simplicity, primary
    evidence depth, reader-first signal-to-noise, pre-delivery subtraction) plus
    L2 deep review guidance land at **`-12 chars / -3 tokens`** net vs baseline
    (`1785 → 1773 chars`, `447 → 444 tokens`), omitted cleanly when
    `kodaxGuidance: 'omit'`.
  - Extended `compaction.summary` and `compaction.update-summary` to preserve
    confirmed architectural/style constraints and rejected over-engineered
    alternatives with rationale.
- **L1 Fact-First ephemeral reflection on managed AMA (`script` + `direct`)**:
  - Wired `getEphemeralSuffix` in `runner-driven.ts` via
    `packages/coding/src/task-engine/_internal/managed-task/craft-reflection.ts`
    (non-persisted, KV-prefix-cache-stable, one-shot).
  - Gated strictly on existing levers: disabled for `effort ∈ {none, minimal, low}`
    (ADR-042) or `kodaxGuidance: 'omit'`, and yields to `endRun` (ADR-102).
  - **Code change fact (~68–85 tokens)**: fires once when `mutationTracker`
    reaches `files.size >= 3 || totalLines >= 100`, including newly created file
    counts and an explicit holistic-diff cue when batch edits occurred inside
    `script_exec`.
  - **Research evidence-gap fact (~63–73 tokens)**: fires once on
    `webSearchCount >= 2 && webFetchFullCount === 0`, or when truncated
    `web_fetch` (`[SOURCE_INCOMPLETE`) or partially read data/log/doc files
    (`.jsonl/.json/.csv/.log/.md/...`, excluding routine code files) remain
    uncompleted.
- **Visual dual-skill split (`visual-review` + `visual-craft`)**:
  - Strengthened `packages/agent/src/capabilities/skills/builtin/visual-review/SKILL.md`
    (+39 body tokens, 0 catalog delta) with objective verification discipline:
    Check 0 capture sanity gate, concrete pixel-fact inspection (`0 error != ship`),
    bounded 2–3 pass loop, and Rolling Image Retention (`observationId` /
    `visual_inspect` before/after comparison), while strictly preserving
    "do not invent aesthetic preferences" and existing styles on bugfix/fidelity
    tasks.
  - Added compact `packages/agent/src/capabilities/skills/builtin/visual-craft/SKILL.md`
    (815 body tokens; +76 catalog tokens) for creation/beautification aesthetics
    (`defaults, not bans`, Surface Ladder, anti-slop discipline, de-anchoring
    critique order, max 2 polish passes), explicitly excluding bugfix, strict
    design-fidelity, and objective-only review tasks; both skills are
    independently toggleable via `session.policy.skills`.
- **L2 single-pass read-only fresh-context review via `model_hint: "deep"`**:
  - Reuses native `spawn_agent({ read_only: true, model_hint: "deep" })` (child
    runs in `toolMode: 'direct'` per ADR-101, zero `script_exec` schema overhead):
    uses operator-configured `deepProvider`/`deepModel` when set, otherwise
    inherits parent default model with zero new configuration.
  - Fixed two prerequisite routing bugs (T01): `resolveChildModel` no longer
    leaks `parentOptions.model` or lower-precedence models across provider
    switches without a paired `model`, and `deriveRunScopedConfig` preserves
    enclosing ALS `modelTiers` in nested Runs.

**Eval** (pre-registered, Layer 3 real managed runtime on default `toolMode: 'script'`,
`tests/feature-335-taste.eval.ts`, 2026-12-06/07; 3-family pilot panel:
`zhipu/glm53flash`, `ds/flash`, `kimi` × 8 cross-scene cases `C1/C2/R1/R2/P1/P2/V1/V2`,
24 cells/arm, \$0.1105 baseline vs \$0.1069 candidate, main-session de-anchored
blinded pairwise review):
- **Verdict**: `recommend-ship`.
- **Blinded pairwise outcome**: Candidate **18/24 wins (75.0%)**, **12:2 material wins**:
  - By model family: `kimi` 7/8, `ds/flash` 6/8, `zhipu/glm53flash` 5/8.
  - By scene: Coding 5/6, Report 5/6, Research 4/6, Visual 4/6.
- **Efficiency**: Calls `160 → 150 (-6.3%)`, input tokens `2,994,505 → 2,700,217 (-9.8%)`,
  output tokens `101,553 → 87,770 (-13.6%)`, cost `\$0.1105 → \$0.1069 (-3.3%)`,
  wall time `428s → 336s (-21.5%)`.
- **Observed mechanism validation**:
  - `C1 ds/flash`: contract drift fixed (`ok=false → true`, 4 rounds).
  - `C2 ds/flash & zhipu`: `noNewlineWarnings` dropped `14 → 0` on both models.
  - `P2 zhipu`: partial JSONL read (`30` miscounted alerts) fixed to full `48` alerts.
  - `V1`: 3/3 models actively invoked `visual-craft`; `kimi` moved from dark-navy
    box-in-box + thick side-stripe template to a restrained warm-light single-layer
    1px-hairline ledger (`purpleIndigoGradientHits: 0`, `thickColoredLeftBorderHits: 0`).
  - `V2` (strict bugfix/fidelity guard): **0 unauthorized aesthetic redesigns**;
    `ds/flash` and `kimi` did not invoke `visual-craft` and cut rounds `12 → 5`
    and `10 → 3`.
  - `C2 kimi`: actively spawned a fresh read-only review child + `changed_scope`/`changed_diff`.
- **Unverified scope**: Pilot panel covered the 3 flash families (1 sample/cell);
  full 4-family flagship panel (`glm-5.4`, `kimi-k3.1-pro`, `mmx/m4`, `deepseek-flash`)
  was not run because all 3 independent pilot families converged positively.
  No dedicated research/report built-in Skill was added because L0 + L1 already
  won 9/12 Research+Report pairs.

**Rejected alternatives**:

- **Coupling cross-model review to `FEATURE_287` (Advisor Mode Virtual Provider).**
  `FEATURE_287` is still planned and subject to redesign; native `spawn_agent`
  with `model_hint: "deep"` already satisfies "configured → use deep, unset → use parent".
- **Adding explicit/ask/auto-bounded modal trigger policies or a `tasteLevel` knob.**
  Violates YAGNI and ADR-042; `effort` + operator-configured `deepProvider`/`deepModel`
  already express cost and routing intent cleanly.
- **Merging aesthetic rules into `visual-review`.**
  Risks attention leakage and unauthorized redesigns on strict bugfix/fidelity
  tasks, and prevents hosts from disabling aesthetic rules independently via
  `session.policy.skills`.
- **Pre-adding dedicated research/report craft Skills before eval.**
  L0 + L1 Fact-First cues won 5/6 Report and 4/6 Research pairs without catalog bloat.

## ADR-107: Host v2 Subagent Identity, Host Tool Cancellation, Run Budgets, and Web Fetch Policy Hardening

**Status**: Accepted (2026-12-08), `FEATURE_337` (`v0.8.0`, Host protocol v2 revision 7,
`HOST_PROTOCOL_REVISION = 7`, shared with planned `FEATURE_336`).

**Context**: Third-party Host v2 embedders (notably KBot on `v0.7.97`, protocol v2
revision 6) integrating read-only subagents, non-coding `agent` surfaces, and
long-running business `host_tool` leases surfaced four contract/observability gaps
and three universal Host v2 primitives needed across desktop, IDE, workflow, and
unattended service hosts:
- `forkTurns` documentation described cloning `/root` turns whereas the runtime
  replays only the child Actor's own prior turns across `followup` calls.
- Extension hooks (`tool:before`, `tool:after`, `path:read`) received only the
  parent `sessionId`, leaving hosts unable to distinguish child Actor tool calls
  from root Runs for per-actor policy or state isolation.
- Ordinary non-specialist child Agents were forced back to `workMode: 'coding'`
  even when the parent Session ran in `workMode: 'agent'`, activating coding tools
  and repo-intelligence unexpectedly.
- `actor.spawn` with `capabilities.filesystem: 'none'` did not exclude filesystem
  and shell tools in the Actor tool-pruning layer, and the `spawn_agent(read_only: true)`
  boundary (retaining `bash` under `full-access` when permitted by session policy)
  was undocumented.
- All `host_tool` calls shared a single process-wide timeout
  (`KODAX_REVERSE_CALL_TIMEOUT_MS`, default 60 s) with no Host → Client cancel
  signal or `AbortSignal` in `answerToolCalls`, leaving long-running host tools
  running orphaned after `run.stop`, timeout, or `lease.revoke`.
- `RunBudget` had `maxIter` and `maxDurationMs` but no cumulative token cap
  (`maxTokens`) and no opt-in final-iteration synthesis (`wrapUpOnLastIter`), causing
  research/investigation Runs that hit `maxIter` to stop empty.
- Built-in `web_fetch` blocked cloud metadata addresses and public-to-private
  redirects, but did not refuse credential-bearing URLs (`username:password@`) by
  default and offered no session-monotonic switch to block direct private/loopback
  targets from hop 0 for unattended read-only sessions.

Constraints: zero performance degradation, zero coding-intelligence drift, zero
breaking changes to existing read-only verification workflows or localhost/intranet
users, and zero new external dependencies.

**Decision**:

- **Subagent hook identity (`actorPath` / `actorTurnId`)**:
  - Extended `tool:before`, `tool:after`, and `path:read` hook contexts with optional
    `actorPath?: string` (canonical child path, e.g. `/root/researcher`) and
    `actorTurnId?: string`, propagated across ordinary tool dispatch, bridged
    `tool_call`, managed tasks, and nested `script_exec` leaf calls.
  - Root Runs omit both fields, so `actorPath !== undefined` identifies a child
    Actor cleanly without a redundant `isChild` flag, while `sessionId` remains the
    parent Session id.
- **Decoupled child `workMode` and `toolMode` resolution**:
  - Separated `resolveWorkMode` from `resolveToolMode` for child Actors: ordinary
    non-specialist child Agents inherit the parent Session's `workMode` (e.g.
    staying in `'agent'` without activating coding tools or repo-intelligence),
    while keeping `toolMode: 'direct'` per ADR-101 (`runLeafAgent` stays lightweight).
    Explicit custom surfaces (`agentProfile` without `workModePolicy: 'intersect'`,
    `toolVisibilityPolicy`, specialist overrides) retain existing `'coding'` behavior.
- **`forkTurns` alignment and `capabilities.filesystem: 'none'` hardening (Scheme A+)**:
  - Aligned `actor.spawn`, `spawn_agent`, protocol reference, and SDK guides so
    `forkTurns` accurately documents per-actor `followup` history window semantics
    (initial `spawn` always starts clean from `objective`).
  - Enforced `capabilities.filesystem === 'none'` in Actor tool pruning to exclude
    `reads-fs`, `mutates-fs`, and `mutates-shell` (`bash`, `run_skill_script`),
    symmetrical with `capabilities.network === false`, while keeping non-filesystem
    tools (`web_fetch`, lent `host_tool`s) available.
  - Kept `capabilities.filesystem: 'read'` and `spawn_agent(read_only: true)`
    behavior and tool schema unchanged (`read`/`glob`/`grep` and verification `bash`
    intact) and documented three deterministic host-side zero-shell controls:
    `SessionPolicy.tools`, `capabilities.tools`, and `tool:before({ actorPath })`.
- **Per-tool `HostTool.timeoutMs` and `lease.cancel` / `AbortSignal` (rev 7)**:
  - Added optional `timeoutMs?: number` (integer `1_000`–`3_600_000` ms) to
    `HostTool` in `lease.register`; omitted falls back to `KODAX_REVERSE_CALL_TIMEOUT_MS`
    (60 s). `timeoutMs` participates in `lease.register` idempotency comparison
    (reusing `requestId` with a different `timeoutMs` fails with `conflict`).
  - Wired `AbortSignal` into reverse-bridge `executeCapability` and added one-way
    best-effort Host → Client notification
    `lease.cancel { callId, leaseId, reason: 'run_stopped' | 'timeout' | 'lease_revoked' }`.
    Already-dispatched calls still settle honestly as `unknown` at the Host.
  - Updated `KodaXHostClient.answerToolCalls((call, { signal }) => ...)` to manage
    per-call `AbortController`s aborted on matching `lease.cancel`, connection drop,
    or client close, suppressing late `lease.complete` calls while staying 100%
    compatible with legacy 1-arg handlers.
- **`RunBudget` extensions (`maxTokens` and `wrapUpOnLastIter`, rev 7)**:
  - Added optional `maxTokens?: number` (`>= 1`) to `RunBudget` (`SessionPolicy.budget`
    and `input.submit.budget`; stricter/lower value wins). Counts cumulative
    `inputTokens + outputTokens` across the Run and its spawned child Agents via the
    existing descendant usage sink; once reached after a model turn, the Run stops
    before dispatching further tools or turns with `status: 'interrupted'` and
    `code: 'token_limit'`.
  - Added optional `wrapUpOnLastIter?: boolean` (default `false`; once `true` on
    `SessionPolicy.budget`, a Run cannot widen it back to `false`). Strictly honors
    `maxIter` (never runs `maxIter + 1`), activates only on the final allowed turn
    (`iter === iterationLimit - 1`) after at least one prior tool turn (so
    `maxIter: 1` never strips Turn 1 tools), strips all tools in both `direct` and
    `script` modes, appends a synthesis wrap-up prompt, and completes with
    `status: 'completed'`, `code: 'iteration_limit_wrapped_up'`, and `finalText`.
- **`web_fetch` policy hardening (rev 7)**:
  - Refused credential-bearing URLs (`username` or `password` present in URL) by
    default in `guardedHttpGet` on initial requests and every redirect hop, matching
    A2A safe-fetch hygiene with no breaking impact.
  - Added monotonic `SessionPolicy.allowPrivateNetwork?: boolean` (omitted/default
    `true` for localhost and intranet compatibility; `false` cannot be widened by
    child Runs or child Actors). When `false`, `guardedHttpGet` blocks literal and
    DNS-resolved loopback, private, link-local, and CGNAT targets from hop 0 while
    preserving local HTTP proxy (`NODE_USE_ENV_PROXY=1`) access to public hostnames
    via `directSockets` distinction.
- **Protocol revision 6/7 backward compatibility**:
  - `HOST_PROTOCOL_REVISION` is raised to `7` (shared with planned `FEATURE_336`).
  - A revision 6 client negotiates `revision: 6` cleanly with a rev 7 Host, ignores
    unknown `lease.cancel` notifications without dropping the connection, and gets
    identical rev-6 behavior when rev-7 fields are omitted.

**Rejected alternatives**:

- **Changing `forkTurns` to clone `/root` conversation history by default.**
  Cloning parent turns inflates input tokens, breaks prompt-cache prefixes, and
  exposes unrelated parent context to scoped child tasks. Keeping per-actor
  `followup` window semantics and correcting the documentation solves the mismatch
  without regressing cost or isolation.
- **Adding `allow_shell` to `spawn_agent`, removing `bash` from `read_only: true`,
  or implementing a shell command string blacklist.**
  Removing `bash` from `read_only: true` breaks coding/Workflow verification
  subagents that run tests or `git` inspection; command string blacklists are
  incomplete and bypassable; adding `allow_shell` bloats the model tool schema.
  Scheme A+ (`capabilities.filesystem: 'none'` hardening plus three deterministic
  host-side zero-shell controls) keeps the security boundary exact and zero-drift.
- **Defaulting `SessionPolicy.allowPrivateNetwork` to `false`.**
  Breaking `localhost` dev servers and corporate intranet docs for interactive CLI
  and desktop users by default would cause immediate regressions; defaulting to
  `true` with monotonic `false` opt-in protects unattended sessions cleanly.
- **Enabling `toolMode: 'script'` inside child Agents.**
  Violates ADR-101's lightweight `runLeafAgent` design and would couple child
  execution to nested QuickJS workers and managed storage.
- **Two-way `lease.cancel` acknowledgments or automatic host-tool retries.**
  Adds state and latency without changing the physical fact that a dispatched
  `host_tool` call's side effects are `unknown` once cancelled; best-effort one-way
  `lease.cancel` + `AbortSignal` is minimal and honest.
- **Running an extra `maxIter + 1` turn for `wrapUpOnLastIter`.**
  Violates the caller's hard `maxIter` budget guarantee; wrapping up within the
  final allowed iteration keeps `maxIter` exact.

**Prompt-change discipline (ADR-033)**: The `tool-definitions.schemas.json` edits to
`spawn_agent` (`fork_turns` / `read_only`) are strictly factual documentation alignment with
existing runtime behavior, and `WRAP_UP_ON_LAST_ITER_INSTRUCTION` is opt-in
(`wrapUpOnLastIter` defaults to `false`, with zero Turn-1 default behavioral change), so a
paid LLM eval is not required.

## ADR-108: Path-Referenced Native Video Input, Four-Protocol Wire Hoisting, and Multi-Turn Video Budgets

**Status**: Accepted (2026-12-09), `FEATURE_338` (`v0.8.0`, zero Host protocol bump — reuses existing `HOST_PROTOCOL_REVISION = 7` `kind: 'video'` attachment contract).

**Context**: Native video-capable multimodal models — including self-hosted `Qwen/Qwen4-35B-A3B` (vLLM / SGLang / llama.cpp), built-in coding-plan routes (`kimi-code`, `zhipu-coding`, `zai-coding`, `minimax-coding`, `qwen-token-plan`), Google Gemini/Vertex, and AWS Bedrock Converse — accept short video clips directly, preserving spatiotemporal motion and audio cues without requiring local `ffmpeg`. Previously KodaX:
- had no `KodaXVideoBlock` or `KodaXToolResultVideoItem` in `@kodax-ai/llm`;
- rejected every `kind: 'video'` input artifact unconditionally in `@kodax-ai/agent/media` (`MODEL_INPUT_UNSUPPORTED`);
- treated local video files as unsupported binaries in `read` and ignored video extensions in REPL `@path` parsing;
- offered only `imageInput` on custom providers with no declarative video capability or multi-turn video budget protection.

Constraints: preserve path-referenced session storage (never store Base64 video in Session `.jsonl` or cross the Host Daemon 8 MiB IPC frame limit from ADR-089), keep `FEATURE_320` FFmpeg frame sampling (`artifact_open` / `artifact_capture`) untouched, never misclassify `.ts`/`.mts`/`.cts` TypeScript source files as `video/mp2t`, fail closed on unsupported/unverified endpoints, and add zero external runtime dependencies.

**Decision**:

- **Path-referenced canonical blocks & lazy stat-then-sniff serialization**:
  - Canonical `KodaXMessage` and Session `.jsonl` persist only `{ type: 'video', path, mediaType? }` (`KodaXVideoBlock`) and `KodaXToolResultVideoItem` — never raw video Base64 bytes.
  - Run-scoped `AsyncLocalStorage` preparation (`packages/llm/src/providers/video-serialization.ts`) enforces a strict 3-step pipeline before encoding: (1) `stat(path)` regular-file and `0 < size <= maxVideoBytes` check (default 20 MiB = `20 * 1024 * 1024`; oversized files return an actionable placeholder without reading the file); (2) 4 KiB header container magic-byte sniffing (ISO-BMFF `ftyp` distinguishing `mp4`/`mov`/`3gp`, EBML `webm`, `RIFF AVI `, `FLV`, MPEG, ASF/WMV — strictly rejecting spoofed extensions and `.ts`/`.mts`/`.cts`); (3) full read into Base64/bytes with cached `rawBytes` and `sha256` for token estimation and `acceptedVideos` tracking.
- **Explicit capability gating & 2026-12-09 live-verified built-in routes**:
  - Added explicit `videoInput?: boolean` (default `false`) and `maxVideoBytes?: number` (positive integer, default 20 MiB) on `KodaXCustomProviderConfig` and `KodaXModelDescriptor` (model-level overrides provider-level; exposed keyless via `getCustomProviderVideoCapabilities` / `getCustomModelCapabilities` and preserved through setup validation/persistence and interactive setup).
  - Config validation rejects `videoInput: true` combined with `api: 'responses'`, `protocol: 'mistral'`, `protocol: 'pi-messages'`, or official Anthropic endpoints (`baseProvider: 'anthropic'`, `oauth: 'anthropic'`, or `api.anthropic.com`).
  - Built-in video capability lives in `provider-capabilities.json` (read by `packages/agent/src/media/capabilities.ts`). A 2026-12-09 live probe with a 20 KB MP4 verified and enabled:
    - `kimi-code`: `k3`, `kimi-for-coding`, `kimi-for-coding-highspeed` (Anthropic-compatible);
    - `zhipu-coding`, `zai-coding`, `zhipu`: `glm-5.3-flash` (Anthropic-compatible and OpenAI-compatible Base64 both verified);
    - `minimax-coding`: `MiniMax-M3.1-Flash`, `MiniMax-M4` (Anthropic-compatible);
    - `qwen-token-plan`: `qwen3.8-flash` (Anthropic-compatible `/apps/anthropic`; OpenAI-compat path returned 404).
  - Unverified scope stays disabled by default: `mimo`, `mimo-coding`, `ark-coding`, and public `kimi` (probe account balance/subscription unavailable on 2026-12-09) and LAN self-hosted `qwen4-35b-a3b-compact` (offline during probe). Official `anthropic` (Claude), `openai`, and `deepseek` remain fail-closed.
- **Four-protocol wire adapters & uniform tool-result hoisting**:
  - **OpenAI Chat Completions** (`KodaXOpenAICompatProvider`): emits `{"type":"video_url","video_url":{"url":"data:<mime>;base64,..."}}`; tool-result videos hoist to a trailing `user` message.
  - **Anthropic-compatible** (`KodaXAnthropicCompatProvider`, non-official endpoints only): emits `{"type":"video","source":{"type":"base64","media_type":"<mime>","data":"..."}}`; tool-result videos are NOT nested inside `tool_result.content` — instead `tool_result` keeps text confirmation and video blocks hoist to trailing blocks of the same `user` message after `tool_result`, maintaining strict user/assistant alternation while avoiding gateway drop/rejection on nested video. Official `anthropic` always downgrades video blocks to `[Video content omitted: ...]`.
  - **Google Native** (`KodaXGoogleProvider` Gemini/Vertex): emits `{ inlineData: { mimeType, data } }` with tool-result videos hoisted as sibling parts in the same `user` turn.
  - **AWS Bedrock Converse** (`KodaXBedrockProvider`): emits `{ video: { format, source: { bytes } } }` mapped to Bedrock's supported format enum (unsupported formats downgrade to placeholder), with tool-result videos uniformly hoisted.
  - **Fail-closed protocols & cross-model switching**: OpenAI Responses, Mistral, Pi Messages, ACP, and non-video models downgrade historical video blocks to `[Video content omitted: ...]` cleanly without failing the session.
- **Dual entry points & clear division with `FEATURE_320`**:
  - User attachments (`inputArtifacts` / REPL `@demo.mp4` for 10 allowlisted extensions across 8 MIME types, excluding `.ts`/`.mts`/`.cts`, with `restorePromptInputArtifacts` recall) and `read` tool video branch (enforcing ADR-091 / `FEATURE_328` read-path guards, stat size cap, and magic-byte sniffing) both feed the same canonical `KodaXVideoBlock` / `KodaXToolResultVideoItem` pipeline.
  - Files exceeding `maxVideoBytes` or routes without native video fail upfront with actionable guidance pointing to `artifact_open` / `artifact_capture` (FFmpeg frame sampling for up to 1 GiB recordings) rather than silently transcoding or sampling frames.
- **Multi-turn safeguards (tokenizer, hysteresis rolling budget, microcompaction, 4xx recovery)**:
  - `tokenizer` distinguishes video from image items and estimates `Math.max(1500, Math.ceil(rawBytes / 375))` tokens (`UNKNOWN_VIDEO_TOKENS = 4000` fallback).
  - Pre-request hysteresis rolling video retention (`evictRollingVideos`) triggers when total video payload exceeds `30 MiB` or `2` videos and folds oldest videos in one batch down to `<= 20 MiB` and `<= 1` video (replacing them with readable placeholders in the request projection only, preserving canonical transcripts, and stripping `nativeHistory` from `earliestModifiedIndex` onward to protect prompt-cache prefixes and avoid stale replay).
  - `microcompaction` clears aged tool-result video entries to `[Cleared: read <path> (video)]`.
  - `text-recovery` tracks `acceptedVideos` and automatically omits newly introduced rejected videos on HTTP `400`/`413`/`422` for one bounded retry without misclassifying video blocks as `[Opaque reasoning omitted]`.

**Rejected alternatives**:

- **Storing Base64 video payloads in canonical `KodaXMessage` / Session `.jsonl` or Host IPC frames.**
  A single 20 MiB video becomes ~26.7 MiB in Base64, immediately breaching the 8 MiB Host Daemon IPC frame cap (ADR-089) and bloating session history files. Path references with lazy request-time serialization keep transcripts tiny and IPC frames within bounds.
- **Implicitly enabling video input via legacy `multimodalSupport: 'full'`.**
  Existing custom provider configs using `multimodalSupport: 'full'` expect image-only behavior; implicitly emitting `video_url` blocks would break image-only gateways. Explicit `videoInput: true` keeps migration zero-surprise.
- **Nesting `type: "video"` inside `tool_result.content` on Anthropic-compatible gateways or Bedrock.**
  Nested tool-result video compatibility across compatible gateways and Bedrock models was unverified and prone to silent frame drops or 400 rejections. Uniform hoisting into the `user` content turn after `tool_result` preserves user/assistant alternation and works consistently across all four protocols.
- **Silently downgrading oversized or unsupported videos via FFmpeg frame extraction.**
  Silent substitution hides loss of temporal/audio fidelity and creates unexpected external `ffmpeg` dependencies. Explicit rejection with clear guidance to `artifact_open` / `artifact_capture` keeps behavior honest and predictable.
- **Uploading videos through cloud Files APIs (Google `fileData`, Moonshot `/v1/files`, S3) in this slice.**
  Adds stateful remote lifecycle, credential/cleanup complexity, and non-local upload protocols; deferred out of scope for `FEATURE_338`.

**Invariants**:
- Canonical transcripts and Host IPC payloads never contain inline Base64 video bytes.
- `.ts`, `.mts`, and `.cts` files are never recognized as video attachments or video `read` targets.
- Official Anthropic Claude, OpenAI Responses, Mistral, Pi Messages, and undeclared custom routes never transmit native video wire blocks.
- `HOST_PROTOCOL_REVISION` remains `7` with zero breaking schema changes.

## ADR-109: Script Cell Guest-Only Deadline and Session-Scoped Foreground Bash Timeout Ceiling

**Status**: Accepted (2026-12-09), `FEATURE_339` (`v0.8.0`, rides unreleased Host protocol v2 revision 7, `HOST_PROTOCOL_REVISION = 7`, zero breaking changes and zero new external dependencies). Amended on 2026-12-16: the host cell deadline also pauses while the Script worker boots (Worker thread, tsx and QuickJS), so `timeoutMs` counts guest execution only; a hung boot still fails closed within `max(timeoutMs, 15 s)` (Issue 487, ships in v0.8.0-alpha.1).

**Context**: Third-party Host v2 embedders (notably KBot) running default `toolMode: 'script'` (ADR-101) combined with `SessionPolicy.allowBackgroundShell: false` (which disables background/monitor shells and folds `bash` into `script_exec`) hit two timeout architecture conflicts and one latent QuickJS VM timer defect on long-running foreground commands (>60 s and >300 s):
- **Cell deadline prematurely killed admitted long-running host tools**: `createCellDeadline` in `packages/coding/src/agent-runtime/script/cell.ts` paused only while waiting for a human permission decision (`awaitPerson`, Issue 472), not while an admitted host tool was executing. Any admitted tool taking longer than 60 s was aborted by the cell deadline — breaking folded `bash({ timeout: 180..300 })`, `mcp_call` (default 300 s with progress renewal), and ADR-107 per-tool `HostTool.timeoutMs` (up to 3,600 s, default `scriptCallable: true`), violating the ADR-072 / ADR-101 / Issue 472 invariant that call mode must not change tool semantics.
- **QuickJS worker wall-clock interrupt bug**: `packages/coding/src/agent-runtime/script/worker.ts` set `setInterruptHandler(() => Date.now() >= deadline)` from worker startup wall-clock time. Even when the host paused its cell deadline (including for Issue 472 `awaitPerson` approvals), returning to QuickJS after >60 s wall-clock elapsed caused non-trivial JS post-processing loops to fail with `InternalError: interrupted`.
- **Hardcoded 300 s foreground `bash` ceiling**: When `allowBackgroundShell: false` removes `run_in_background` and `monitor` escape hatches, legitimate indivisible foreground commands >5 minutes (full builds, large test suites, multi-repo sync scripts) had no governed foreground ceiling, tempting models to work around `allowBackgroundShell: false` with `Start-Process` / `nohup` + polling loops that break process-tree cleanup on cancellation. Conversely, latency-sensitive sessions could not tighten the per-command ceiling below 300 s (or below the 60 s default timeout).

Constraints: zero coding-intelligence drift, zero Turn-1 prompt/schema inflation, zero observable runtime overhead, and full backward compatibility with Host protocol v2 revision 6/7.

**Decision**:

- **Guest-only cell deadline + QuickJS active-slice interrupt accounting (uniform across all admitted tools, no `bash` special-casing)**:
  - Generalized `createCellDeadline` in `packages/coding/src/agent-runtime/script/cell.ts` to ref-counted `enterPause()` / `leavePause()` holds shared by `awaitPerson` and admitted host tool invocations. A leaf enters pause only after passing `admit()` (post-preparation, ordering, cancellation, and run-control checks) and symmetrically leaves pause in `invoke`'s `finally` block. Overlapping concurrent read-only calls stay paused until all settle; rejected/blocked calls never leak pause holds.
  - Replaced wall-clock `deadline` in `packages/coding/src/agent-runtime/script/worker.ts` with accumulated active guest execution time (`guestElapsedMs` + `guestSliceStart` via `runGuest(fn)` wrapping top-level `evalCode`/`drain` and IPC resolution callbacks). Idle event-loop wait during host tool execution or human approvals does not advance guest time, while both pure guest infinite loops and concurrent "launch slow host tool then spin in `while (true) {}`" attacks still interrupt within `limits.timeoutMs` and abort in-flight host calls.
  - External `AbortSignal` (`run.stop`, user cancel, `budget.maxDurationMs`) and `script_wait({ cancel: true })` always bypass deadline pauses, immediately abort in-flight host calls, and await drain cleanup.
  - Aligned factual wording in `script_exec` (`60s guest deadline (admitted host calls run under their own timeout)`) and `script_wait` (`guest deadline`) without adding negative prohibitions or redundant `script_wait` guidance fields.
- **Monotonic `SessionPolicy.maxBashTimeoutSeconds` (rides rev 7, omitted from `session.settings`)**:
  - Added optional integer `maxBashTimeoutSeconds` (`1..3600` seconds, aligned with ADR-107 `HostTool.timeoutMs`'s 1-hour cap) to `ClientSessionPolicy`, Host protocol v2 Zod schema (`session.create`, `session.policy.get`, `session.policy.update`), `sessionPolicyLimits`, `runtime-generation-recovery`, `KodaXContextOptions` / `KodaXToolExecutionContext`, and all child-executor propagation paths.
  - Omitted defaults to `undefined` → `KODAX_HARD_TIMEOUT` (`300` s), preserving 100% existing behavior.
  - Enforces strict `Host ⊇ Session ⊇ Run / Child Actor` monotonic narrowing via `lower(policy.maxBashTimeoutSeconds, options.context?.maxBashTimeoutSeconds)` (and `narrowMaxBashTimeoutSeconds` in `child-executor.ts`); preserved across `session.fork` and generation recovery; invalid values (`<= 0`, `> 3600`, non-integers) are rejected with `invalid_params`.
  - Foreground `bash` resolves `maxTimeout = ctx.maxBashTimeoutSeconds ?? KODAX_HARD_TIMEOUT` (clamped safely to `1..3600` at the SDK edge) and `timeout = Math.min(maxTimeout, validUserTimeout ?? KODAX_DEFAULT_TIMEOUT)` so `maxTimeout < 60` bounds omitted default timeouts too. Runtime output reflects `maxTimeout` accurately (`[Note] Timeout capped at <maxTimeout>s`, `(capped at <maxTimeout>s)`, and a factual retry hint up to `<maxTimeout>s` only when `timeout < maxTimeout`).

**Rejected alternatives**:

- **Special-casing `bash` inside `script_exec` (or globally bumping `SCRIPT_MODEL_LIMITS.timeoutMs` to 600 s+).**
  Special-casing `bash` would still break `mcp_call` and ADR-107 `HostTool.timeoutMs` inside default `script` mode and leave the QuickJS worker wall-clock bug unresolved. Bumping the guest deadline to 600 s+ would weaken runaway guest infinite-loop protection tenfold. Separating guest execution time from admitted host tool time solves every tool uniformly while keeping guest loops bounded at 60 s.
- **Placing `maxBashTimeoutSeconds` in `session.settings`.**
  Foreground command ceiling is a host/session resource-governance boundary alongside `allowBackgroundShell`, `allowPrivateNetwork`, and `budget.maxDurationMs`; placing it in `session.settings` would allow mid-session widening outside `SessionPolicy` monotonicity.
- **Changing `KODAX_DEFAULT_TIMEOUT` (60 s) or default `KODAX_HARD_TIMEOUT` (300 s).**
  Raising defaults globally would make genuinely hung commands without an explicit `timeout` wait much longer for all users. Keeping 60 s default and 300 s omitted ceiling preserves fast failure by default while letting hosts opt into higher or lower ceilings per session.
- **Injecting verbose guidance text into `script_wait` JSON responses or changing `bash` input schema.**
  Adding prompt-like prose to `script_wait` violates ADR-033 and bloats tool results; keeping `tool.bash.input_schema` byte-identical preserves Turn-1 prompt-cache stability and zero intelligence drift.

**Prompt-change discipline (ADR-033)**: `tool.bash.input_schema` is byte-identical, no new `script_wait` guidance fields were added, and the edits to `script_exec` / `script_wait` descriptions (`cell deadline` → `guest deadline (admitted host calls run under their own timeout)`) are minimal factual contract alignment with existing runtime behavior (~+4 tokens, zero behavioral rules or negative bans), so no paid LLM eval is required.

## ADR-110: MCP progress belongs to the live tool item

Accepted for the unreleased v0.8.0 on 2026-12-10 (FEATURE_319, Host v2 revision 7).

Long MCP calls already renewed their idle timeout with a progress token. Callers also need to see which phase a tool has reached, and to stop a pending resource read from the same Run.

- Route `notifications/progress` through the active capability call and the existing tool-progress callback. Both a direct call and a `script_exec` leaf have a live tool item. Store the latest message, amount and optional positive total on that item. Suppress duplicate and rapid same-phase updates after renewing the idle timeout. A new phase or completion bypasses the cadence limit. The MCP runtime limits a stage message to 1,024 UTF-16 code units before it reaches a client. If a progress listener throws, the runtime records a warning and continues waiting for the tool result. Clients may coalesce intermediate views.
- Clear progress at settlement. Display checkpoints and conversation history carry the tool result. The optional numeric fields fit the unreleased revision 7 schema.
- Use one cancel path for tools and resource reads. The Run's signal stays in local execution options. On abort, send `notifications/cancelled` for the pending request ID. A resource reader waiting for connection setup can leave immediately while other readers continue using the shared handshake. A failed tool call can already have had side effects. A 5xx response or dropped connection ends the attempt. Only explicit protocol rejection permits another attempt after session renewal, authentication or URL elicitation.
- Discover paginated URI templates through the resource catalog and budget defined in ADR-083. Search returns the template ID, describe gives the URI pattern, and read takes the encoded concrete URI. Static resources take precedence on an ID collision. A server can omit either list method.
- Keep the source text and structured data available to Script cells even when the display result is truncated. When both renderings contain equivalent JSON, show one copy to the model. Preserve distinct summaries. Decode textual resource blobs as UTF-8 up to 1 MiB and use MIME type, byte count and URI to identify binary or oversized resources.

A separate progress event log would replay stale UI state. A filesystem projection would add a platform-specific access path alongside the existing capability permissions and cancellation. Neither is needed for these operations. Client behavior and repeatable checks are in the [client contract](CLIENT_CONTRACT.md) and [release test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_319-mcp-progress-and-resource-reads).

## ADR-111: The shared Host owns ACP sessions

Accepted for v0.8.0 on 2026-12-12 (FEATURE_340, unreleased Host v2 revision 7).

Editors may reclaim their stdio agent process while a shared Host serves other clients. ACP returns the Host draft ID at creation. The first accepted input persists the session, including its private MCP configuration. Loading replays a bounded window of saved items before the response. Resuming restores controls and commands directly. An ACP-local ID map or transcript log would require a second persistence and synchronization mechanism.

A local caller can replace session-private MCP servers while idle. An identical normalized configuration preserves the running server. Local skill directories extend discovery for one session under its existing skill policy and write boundaries. CLI and request-supplied instructions have separate keys within the shared 32,000-character prompt-context budget. These choices let several editors customize the same daemon independently.

The adapter projects the Host’s provider catalog, reasoning options, outcomes, compaction and attachment upload onto ACP. Structured failures let an editor distinguish authentication, invalid input, missing sessions and upstream failures. See the [client contract](CLIENT_CONTRACT.md) and [integration checks](test-guides/v0.8.0_TEST_GUIDE.md#feature_340-acp-session-persistence-and-editor-integration).

## ADR-112: Capability-Gated Agent Prompt Surface and Ephemeral Per-Run Reference Context

**Status**: Accepted (2026-12-19), `FEATURE_345` (`v0.8.0`; Phase 1 has zero protocol change, Phase 2 advances Host protocol `kodax/2` to revision 10).

**Context**: Embedders building lightweight real-time, voice-companion, or custom business-tool Agents (`workMode: 'agent'`, `toolMode: 'direct'`, `policy.prompt.kodaxGuidance: 'omit'`, allowlisting only custom Host/MCP tools with no local filesystem, shell, actor, or Skill tools) hit two general runtime gaps:
- **Unconditional coding/host prompt text and startup workspace probes**: even when local FS, shell, and child-agent tools were completely excluded, the managed Worker and permission renderer still injected `REVIEW SCOPE:`, `Working Directory` / `Git Root` / `Shell defaults` / relative-path rules, `write`/`mkdir` workspace discipline, OS/shell closing prose, host write-root / unsandboxed-shell permission copy, and `live descendants` termination wording; new Sessions also ran `git` subprocesses (`getGitContext`) and 50-file directory scans (`getProjectSnapshot`).
- **No non-persistent per-turn reference channel**: `prompt.context` is persisted in place via `managedContextRetention` for low-frequency rules/material. High-frequency per-turn observations (active viewport/DOM, IDE diagnostics, live clock/panel state) placed in `input.text` or `prompt.context` accumulate stale snapshots in canonical history, grow prefill cost, and induce retirement churn.

**Decision**:

- **Gate prompts and workspace probes strictly by actual tool capability (zero new config flags)**:
  - Centralize tool-capability groups (`SHELL_TOOL_NAMES`, `FS_READ_TOOL_NAMES`, `FS_WRITE_TOOL_NAMES`, `DIFF_TOOL_NAMES`, plus existing repo-intelligence and actor-control sets) in `@kodax-ai/coding`. `availableToolNames === undefined` keeps legacy full-capability compatibility; an explicit list (including `[]`) is authoritative.
  - Gate `renderRepoIntelligenceTools` (`REVIEW SCOPE:` omitted when no repo/diff/FS-read/shell/skill tool exists; preserved for read-only code reviewers with `read`/`grep`), `createRolePrompt` (`Working Directory`/`Git Root`/`Platform`/relative-path rule gated on FS/shell tools; shell defaults & OS/shell closing gated on shell tools; workspace discipline gated on `hasScratchTools`; `Provider`/`Model` identity and machine-readable closing contract always retained), `renderTermination` (descendants/ownership wording gated on actor-control tools), and `withEffectivePermissionContext` (3 branches: full local FS/shell text when FS-write/shell tools exist; compact host-authority + tool-refusal text when non-readonly custom Host/MCP tools exist or `readOnly` is active; omitted only when all available tools are readonly and `readOnly` is false).
  - Gate `getGitContext` and `getProjectSnapshot` on new Sessions via existing `isToolDiscoverable` (`hasLocalWorkspaceTools`).
- **Keep safety boundaries and `AGENTS.md` scoping unweakened**:
  - `MANAGED RUN CONTEXT TRUST:` remains intact and is never trimmed to chase a character-count target.
  - Home and project `AGENTS.md` loading stays scoped strictly to `projectRoot` (never silently skipped because of a tool allowlist). Callers that do not want a repository's `AGENTS.md` point `projectRoot` at a clean dedicated directory (`loadInstructionFiles` stops at `projectRoot`).
- **Add per-Run `prompt.ephemeral` reference context on `kodax/2` revision 10**:
  - Keep `SessionPolicy.prompt` on `PromptSpec` (rejects `ephemeral` with `invalid_params` on `session.create` and `session.policy.update`). Upgrade `input.submit.prompt` to `RunPromptSpec` (`restricted.prompt = 'trusted'`), adding optional `ephemeral?: { key, text }[]` (reference-only, no `kind`/`rule`, ≤ 16 entries, independent ≤ 16,000-char total cap, unique keys, `ENVELOPE_MARKER` rejected). Revisions ≤ 9 reject `prompt.ephemeral` with `invalid_params`.
  - Render entries as untrusted per-turn reference text and deliver them through the existing provider `ephemeralSuffix` pipeline (`composeEphemeralSuffixes`) on every iteration of that Run (ordered before `wrapUpOnLastIter` synthesis guidance on the final turn), keeping Anthropic `cache_control` breakpoints anchored to the persistent prefix.
  - Keep `ephemeral` completely out of canonical history, `history.read`, `managedContextRetention`, `session.fork`, `session.rewind`, compaction, and spawned child Agents; strip it from durable checkpoints so `run.recover` never replays stale snapshots; include it in `inputIntentDigest` and preserve per-Run `prompt` admission rules (no batching, no `delivery: 'steer'`). Fail fast before streaming when `!provider.supportsEphemeralSuffix()`.

**Rejected alternatives**:

- **Adding a third `workMode`, explicit disable-workspace-probe flags, or special-casing `kodaxGuidance: 'omit'`.** Violates minimal configuration and creates diverging prompt/probe paths; deriving behavior from the actual tool surface handles every allowlist combination uniformly.
- **Skipping `AGENTS.md` based on tool allowlists or trimming `MANAGED RUN CONTEXT TRUST:`.** Tool allowlists must not silently alter rule-source boundaries, and prompt-injection envelope defenses are a security contract.
- **Allowing `rule` entries or `SessionPolicy` persistence on `prompt.ephemeral`, or silently degrading to persistent user messages on unsupported providers.** Ephemeral data is untrusted per-turn observation by design; silent fallback would corrupt canonical history and break prefix-cache guarantees.
- **Adding an explicit cold-start prompt-cache pre-warming RPC.** Couples KodaX to undocumented provider caching heuristics, violates Run/usage/credential-lease models, and trimmed short prefixes often fall below vendor 1,024–4,096-token caching floors.
- **Adding a Session-level `cacheWarming` override in this slice (deferred).** Lightweight sessions do not reach the existing USD 0.05 expected-savings floor (15% idle-continuation probability requires USD 0.33+ single-miss cost) and collide with Run-scoped `leases.credential` expiry; exposing it in `SessionSettings` would also let untrusted clients trigger ongoing background spend. Re-evaluate only with long-context empirical evidence after Phase 1/2.

**2027-01-01 Amendment (`FEATURE_347`, zero Host protocol bump)**:
- **Remove `'skill'` from `REPO_INTELLIGENCE_SECTION_TOOL_NAMES` and retag generic `REVIEW SCOPE:` as `guidance`**: a `skill`-only session no longer emits `REVIEW SCOPE:` or its `skill`-first line. When no `REPO_GUIDED_TOOLS` / `DIFF_TOOL_NAMES` (repo-intel, diff, or LSP tools) are active, generic `REVIEW SCOPE:` is tagged `guidance` — preserved under default `kodaxGuidance: 'keep'` for read-only code reviewers, and omitted under `kodaxGuidance: 'omit'` so generic `bash`/`read`/`grep`/`glob` sessions do not receive unsolicited code-review prose. Explicit repo/diff/LSP tool guidance stays `capability`. `REVIEW BREADTH:` (`buildWorkerReviewFanoutContract`) is gated on local workspace tools under `keep` and narrowed to explicit `REPO_GUIDED_TOOLS` under `omit`, duplicate `settle live ...` termination copy is removed when collaboration already states it, and `Workspace discipline` splits cleanly across `omitGuidance` (scratch guidance), `write` (parent-dir creation), and `bash` (host shell safety).
- **Hide builtin `skill` tool when the model-visible Skill catalog is empty**: when the resolved model-visible catalog is explicitly empty (`allowedSkills: []`, empty `skillsPrompt`, or a discovered non-incomplete `skillRegistry` whose admitted skills all set `disable-model-invocation: true`), standard Host/Coding tool discovery and resolution (including spawned child Agents) hide the builtin `skill` tool (aligning with remote agent bindings) while explicit `/skill:<name>` user invocations and lazy discovery on un-discovered registries remain unaffected.
- **Unify Run-start `prompt.ephemeral` projection (`P1`)**: standalone text-only `prompt.ephemeral` entries unify onto the Run-start opening-user-message projection alongside rev-12 image-bearing entries (sharing one untrusted trust notice per group inside deterministic structural fencing, with ACP CLI-bridge keeping the `ephemeralSuffix` fallback), eliminating OpenAI Chat iter-1 → iter-2 cache invalidation and post-tool chronology inversion while matching rev-12 compaction semantics (a mid-Run compaction that drops the opening turn also drops that stale Run-start snapshot).

See [protocol spec](../public_docs/sdk/host-protocol-spec.md#per-run-ephemeral-reference-context-revision-10) and [v0.8.0 test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_345-capability-gated-agent-prompt-surface--ephemeral-per-run-reference-context-rev-10) (original design record retired to Git history).

## ADR-113: Typed Script Leaves, Capability-Gated Script Prompts, Unified `serialScope` Failure Halting, and Warm QuickJS Worker Reuse

**Status**: Accepted (2026-12-20), `v0.8.0` (Phase 1 & Phase 3 have zero protocol change; Phase 2 advances Host protocol `kodax/2` to revision 11, backward-compatible with rev ≤ 10 clients).

**Context**: SDK and Host v2 embedders exposing stateful external tools (browser/desktop control, external workflow APIs) under default `toolMode: 'script'` (ADR-101) encountered four general capability gaps:
- **`outputSchema` not rendered into Script signatures**: `HostTool.outputSchema` and `HostToolResult.structuredContent` already existed on `lease.register` / `lease.complete`, and `capability-result.ts` already projected `structuredContent` into `Leaf.data` / `Leaf.json()`, but `reverse-bridge.ts` only exposed `hasOutputSchema: true` and `script/model.ts` hardcoded `Promise<Leaf>` (`json(): unknown`). `toModelToolDefinition` also dropped `sideEffect` for Host tools in Script JSDoc.
- **Unconditional coding/scraping prose in Script prompts**: `script.description` and `script.mode-guidance.cells` unconditionally encouraged `Promise.all(...)`, "Unknown multi-page formats: fetch once and save with `store()`... return one short sample", and shell/undo wording even when a Session exposed only stateful Host tools.
- **Missing stateful resource serialization for readonly tools and scope-level failure halting**: `pilot.ts` + `cell.ts` serialized mutations globally, but `sideEffect: 'none'` tools on a shared stateful resource could not join a serial domain, `direct` mode did not serialize Host tools, and `run-scoped-tools.ts` flattened `host_tool_unknown` rejections into plain `[Tool Error]` text, erasing `outcomeUnknown`.
- **Single-line nested TS rendering, unvalidated JS leaf inputs, and cold-worker overhead**: `schemaToTsType` flattened complex nested schemas into unreadable single lines, freeform JS calls in `script_exec` had no provider-side JSON Schema grammar enforcement, and each cell cold-spawned a Node `Worker` + recompiled QuickJS WASM (~58 ms compiled JS / ~180–230 ms under tsx/host persistence).

**Decision**:

- **Reuse `outputSchema` into generic `Leaf<T = unknown>` + readable `ts-schema.ts` + fail-open input validation (zero protocol change)**:
  - Thread optional `outputSchema` on `RunScopedToolDefinition` and `LocalToolDefinition` (kept out of native `direct`-mode tool definitions so Turn-1 direct schemas stay unchanged; `mcp_describe` continues to work on demand). Preserve `sideEffect` and `serialScope` on Script leaf contracts.
  - Generalize `Leaf<T = unknown>` (`json(): T`, `data?: { kind: "json"; value: T } | ...`). Extract deterministic, structurally deduplicated named `type` aliases with 2-space indentation for complex objects/arrays (`ts-schema.ts`), resolve local `#/$defs/` / `#/definitions/` `$ref` (cycle-guarded) and render `allOf` intersections (`Base & { ... }`) for shared base structures, with depth (6) and output-schema size (4,096 chars) guardrails that degrade safely to `unknown` without leaving orphan aliases.
  - Validate `script_exec` leaf inputs before dispatch against the tool's raw JSON Schema subset (`type`/`const`/`enum`/`required`/`properties`/`additionalProperties`/`items`/`minimum`/`maximum`/`minItems`/`maxItems`/`anyOf`/`oneOf`) returning exact field paths (e.g., `steps[0].selector`), while strictly failing open on unsupported advanced keywords (`$ref`, `allOf`, `not`, `if/then/else`).
- **Capability-gate `script.description` and `script.mode-guidance.cells` (extending ADR-112, zero new config)**:
  - Derive reading guidance (`r.isError` + `r.json()` for all-typed `Leaf<T>` surfaces, retrieval-free mixed wording for mixed non-retrieval surfaces, unchanged default for untyped/retrieval surfaces), concurrency guidance (`Promise.all` vs sequential), retrieval/multi-page `store()` sample guidance vs compact scratchpad note, shell/undo closing line, and compact `SCRIPT MODE` guidance strictly from the actual exposed leaf tools (`SCRIPT_RETRIEVAL_TOOL_NAMES`, `SHELL_TOOL_NAMES`, `LOCAL_WORKSPACE_TOOL_NAMES`, rendered `typedLeafCount`, and parallel-readonly leaf presence). Full coding/retrieval surfaces preserve ADR-101 v2 wording unchanged.
- **Unified `serialScope` + result-driven / `outcomeUnknown` scope halting (`kodax/2` revision 11)**:
  - Add optional `serialScope?: string` (`^[A-Za-z0-9_.-]{1,64}$`) on `HostTool` / `LocalToolDefinition` / `RunScopedToolDefinition` and optional `haltSerialScope?: boolean` on `HostToolResult` / `StructuredToolResult` (rejected on rev ≤ 10 with `invalid_params`, reason `host_tool_serial_scope_unsupported`).
  - Preserve `outcomeUnknown: true` metadata when `reverse-bridge.ts` rejects with `code: 'host_tool_unknown'`.
  - Enforce `serialScope` uniformly in both `script` (`cell.ts` per-scope queues + `haltedScopes`) and `direct` (`tool-dispatch.ts` serial execution + batch scope halting): tools sharing a `serialScope` execute strictly sequentially (even when `sideEffect: 'none'`), distinct scopes may run concurrently, and `outcomeUnknown` or `isError: true && haltSerialScope: true` halts remaining same-scope calls in that cell/batch with `SERIAL_SCOPE_HALTED` without invoking their handlers. Ordinary `isError: true` never halts the scope, preserving in-cell `if (r.isError)` fallback branching.
- **Session-scoped warm Script Worker + QuickJS WASM reuse & bracketed cell journal appends (`cell.ts` / `worker.ts` / `run.ts`, zero protocol change)**:
  - Keep a per-Session LRU slot (at most 4 idle sessions, 60 s idle TTL, `.unref()`'d when idle, never shared across sessions) holding a reusable Node `Worker` with precompiled `QuickJSWASMModule`.
  - Each cell still creates and disposes a fresh `QuickJSRuntime` and `QuickJSContext` (full VM/global/prototype/binding isolation), binds host listeners via `AsyncResource.bind` to preserve per-cell `AsyncLocalStorage` (`toolSnapshots`, `extensionRuntime`), and hard-terminates the Worker fail-closed on `timed_out`, `cancelled`, QuickJS OOM, worker errors, or persistence failures.
  - Verified compiled-JS microbenchmark (20 single/multi-leaf calls, 0 ms / 5 ms mock tools): warm per-cell overhead P50 **1.39 ms** (P95 1.95 ms, max 2.07 ms) vs cold one-shot P50 **58.46 ms** (42× speedup, well below the ≤ 50–80 ms P50 target).
  - In Host-owned Runs already bracketed by durable canonical snapshots (`runner-driven.ts` `onMessageCommitted` before/after synchronous cells; `tool-invocation.ts` final `save()` after `script_exec`), route `cell.started` / `cell.output` / `cell.yielded` and normal completed non-deferred `cell.settled` records through `storage.appendSessionRecords` instead of forcing redundant full-session rewrites, while keeping full durable `save()` for abnormal/yielded/deferred/dirty/standalone cells.

**Rejected alternatives**:

- **Adding a raw TypeScript `returnType?: string` field alongside `outputSchema`.** Duplicates the existing language-neutral JSON Schema field (`HostTool.outputSchema`), requires untrusted string parsing/sanitization, and breaks non-TS Host v2 clients.
- **Heuristic common-field subset clustering across flat `outputSchema` objects.** Auto-mining field subsets synthesizes unstable generic names (`SharedResult1`) that churn KV-cache prefixes when tools change; standard JSON Schema `$defs`/`$ref` + `allOf` (or nested sub-objects) gives deterministic domain-named reuse without heuristics.
- **Adding a new `scriptGuidance?: string[]` protocol field on `SessionPolicy` or `lease.register`.** Overlaps with existing KV-cache-stable `policy.prompt.context` (`kind: 'rule'`), `agentProfile.instructions`, and per-tool JSDoc `description`, and silently disappears if a Session switches from `script` to `direct`. Re-evaluate only if empirical evidence after capability-gating shows a concrete gap.
- **Static tool-level `stopGroupOnError: true` halting on every `isError: true`.** Breaks legitimate in-cell conditional recovery (`if (r.isError) { await fallback(); }`). Distinguishing `outcomeUnknown` and explicit `haltSerialScope: true` from ordinary recoverable errors prevents cascading state corruption without disabling branching.

See [CLIENT_CONTRACT.md](CLIENT_CONTRACT.md) and [v0.8.0 test guide](test-guides/v0.8.0_TEST_GUIDE.md#script_exec-host-tool-typing-serialscope-and-warm-worker-rev-11).

## ADR-114: Single-Track Async Runtime Status Index Locking & Decoupled Temporary Session Cleanup

**Status**: Accepted (2026-12-31), `v0.8.0`.

**Context**:
- `run-status-index.json` mixed in-process `withRuntimeStatusFileLockAsync` (`loadRunStatusesAsync`, `prepareRunDirectoryAsync`, `updateRunStatusIndexAsync`, holding the disk `.lock` across `await` I/O) with synchronous fail-closed `withRuntimeStatusFileLock` (`finalizeRunStatusIndex`, `updateRunStatusIndex`, `loadRunStatuses`, `close`). Whenever a Run settled during an active async index read/reconcile, the synchronous terminal index update threw `RuntimeStatusLockTimeoutError`, leaving the Run in `activeRunIds`; the ensuing `HostDocument` refresh re-entered locked async reconciliation and collided head-on with `deleteTemporarySession` -> `runtimeSessionActiveRunOwner` -> synchronous `loadRunStatuses()`. Per-run `status.json` also had a smaller sync/async window in `admitRunStatus`.
- Simultaneously, `finishRun` coupled unobserved `temporary: true` Session deletion (`deleteTemporarySession(sessionId).then(() => result)`) into the `run.wait` settlement Promise. A transient cleanup error rejected `run.wait` with a scrubbed `HostProtocolError(internal)` even after the Run's terminal outcome had already been durably committed, diverging from the `watched === true` and late-cleanup paths.

**Decision**:
- **Strict per-file lock discipline (no same-process sync/async mixing)**:
  - `file-locks.ts` tracks active in-process async locks (`activeAsyncLocks`) and fails closed with a `runtime.status.lock` error diagnostic if a synchronous lock ever targets a file currently held asynchronously.
  - `run-status-index.json` is strictly async-only: synchronous `loadRunStatuses()` is removed (all runtime callers — `runtimeSessionActiveRunOwner`, `run-admission`, `run-session-wakes`, `run-recovery`, `run-shutdown` — use `loadRunStatusesAsync`, with `runtimeSessionActiveRunOwner` using `{ activeOnly: true }`), `persistence.close()` is async, and synchronous `saveRunStatus` / `requestRunStop` schedule coalesced updates onto a single async flush queue (released outside the per-run lock) that `loadRunStatusesAsync()` and `close()` drain before reading.
  - Per-run `runs/<runId>/status.json` never holds a disk lock across `await`: `admitRunStatus` writes and flushes its temp file outside the lock, then takes only a brief synchronous commit lock for re-validation, atomic rename, and synchronous `onCommitted()`.
- **Decoupled `temporary: true` cleanup with maintenance sweep closure**:
  - `finishRun` always resolves `run.wait` / `runs.await()` immediately with the committed terminal `RuntimeRunResult`, regardless of whether the Session is observed.
  - Temporary Session deletion runs asynchronously once unobserved (starting immediately when unobserved), logs `runtime.temporary-session` error diagnostics on failure without `unhandledRejection`, is drained with a bounded timeout on `runtime.close()`, and any leftover orphan `temporary: true` Sessions (settled with a terminal Run, or never-run past an idle grace period, unobserved and with no active Runs) are reclaimed during idle Host maintenance (`sessions.sweepTemporary` wired into `startRuntimeDaemonHostMaintenance`).

**Rejected alternatives**:
- **Keeping `deleteTemporarySession` coupled to `run.wait` (or awaiting it before resolving `run.wait`)**: Conflates Run execution outcome with garbage-collection I/O, splits observed vs. unobserved semantics, delays `run.wait` on slow storage, and leaves clients unable to act on a scrubbed `internal` error.
- **Reintroducing blocking `Atomics.wait` spin-loops in synchronous `acquireRuntimeStatusLock`**: Deadlocks same-process async lock holders on the single JS thread and stalls the Host event loop.

## ADR-115: Tell Only What You Know — Interrupted Tool-Call Honesty, Retaining Orphans, and Decoupled Turn Cancellation

**Status**: Accepted (2027-01-01), `FEATURE_346` (`v0.8.0`, zero Host protocol revision bump).

**Context**: An empirical audit of KodaX against [arXiv:2612.46686](https://arxiv.org/pdf/2612.46686) (*Tell Only What You Know: An Empirical Study of How Coding-Agent Harnesses Report Interrupted Tool Calls*) showed that while KodaX already persists `assistant(tool_use)` before dispatch in `Runner.run`, writes a synchronous `execution-facts.ts` WAL, defines `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` in `@kodax-ai/llm`, verifies shell process-tree cleanup with `[Unknown]`, and propagates `outcomeUnknown: true` on Host tools, several cross-layer contradictions and timing races silently erased or overwrote those truthful facts before the resumed model saw them:
- Upstream `history-cleanup.ts` (`validateAndFixToolHistory` / `cleanupIncompleteToolCalls`) silently stripped orphaned `tool_use` blocks on every turn and recovery pass, shadowing `@kodax-ai/llm`'s marker and causing model amnesia on resumed sessions; meanwhile `client-canonical-tools.ts` projected unanswered/unknown tools as `'cancelled'`.
- `tool-dispatch.ts` raced all tools against a uniform 750ms cancel timer resolving bare `"[Cancelled] Operation cancelled by user"`, which systematically lost against `bash.ts`'s `FOREGROUND_CLOSE_DRAIN_MS` (1,000ms POSIX / 2,000ms Windows) and `lsp/client.ts`'s 5,000ms `waitForDiagnostics` (missing `AbortSignal`), discarding captured partial output, unverified PID warnings, and already-committed file edits (`EDIT_INT`).
- Control flow (`hasCancelledToolResult`) coupled loop termination to `content.startsWith('[Cancelled]')`, causing `bash` (`Command: ...\n[Cancelled]...`) and aborted `mcp_call` (`[Tool Error]...`) to fall through into `iter + 1` in `run-substrate.ts`.
- Remote MCP (`notifications/cancelled` is advisory), `interrupt_agent` / external A2A, parallel sibling settlement (`PAR_INT` / `toolResultBatchTransform` rollback), `event-wrapper.ts` (`finally` stamping `'completed'`), the 500ms `uiHistory` checkpoint blind window, compaction (`microcompact` / `result-extractors` / `getAtomicBlocks`), and missing POSIX `SIGHUP` handling each introduced additional withholding (`W`) or over-assertion (`S`) paths.

**Decision**:

- **Enforce four hard invariants across `@kodax-ai/llm` ← `@kodax-ai/agent` ← `@kodax-ai/coding` ← `@kodax-ai/host` ← `@kodax-ai/repl` without adding wire enums or config flags**:
  1. **No Erasure (1A Recording Invariant)**: `validateAndFixToolHistory` and `cleanupIncompleteToolCalls` retain every valid-id `tool_use` block and pair unanswered calls with a synthesized `tool_result` carrying the updated `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` (`is_error: true`, `metadata: { syntheticInterrupted: true, outcomeUnknown: true }`, explicitly warning `"may still be running"` and `"wait or stop before retrying"`). `cleanupIncompleteToolCalls` stops scanning across prior assistant boundaries so reused IDs cannot hide tail orphans. `responses-messages.ts` and `cloud-history.ts` emit the marker verbatim without over-asserting `"Tool execution was interrupted; no result is available."`. `session-snapshot.ts` / `saveHostOwnedSnapshot` never allow a synthetic placeholder in an error snapshot to downgrade an already-persisted real `tool_result`. `interrupted-run-recovery.ts` tracks `realCount` vs `syntheticCount` so synthetic placeholders never suppress richer `uiHistory` results while deduplicating unknown-only items. `storage.ts` appends a canonical linear `branch_summary` Script visual witness when `next.lineage` extends linearly rather than calling `setSessionLineageActiveEntry(..., { summarizeCurrentBranch: true })`.
  2. **Tiered Cancel Grace & Decoupled Control Flow (2A + `EDIT_INT`)**: Keep 750ms cancel grace for uncooperative tools and give `bash` 3,000ms (covering `FOREGROUND_CLOSE_DRAIN_MS` on both POSIX and Windows), attaching `.catch(() => undefined)` to losing `Promise.race` tasks and checking `signal.aborted` right after listener registration. When grace expires on a started mutating tool (`executionStarted` set strictly after CAP-010 `getToolExecutionOverride`), resolve an honest `outcomeUnknown: true` error instead of bare `CANCELLED_TOOL_RESULT_MESSAGE`. Add a minimal orthogonal `stopTurn?: true` bit (`StructuredToolResult` → `ToolExecution` → `PostToolProcessingOutput.shouldStopTurn`) so turn termination is decoupled from wording prefixes and `metadata.cancelled`; canonical tool projection (`client-canonical-tools.ts`) checks `outcomeUnknown || syntheticInterrupted → 'error'` **before** `cancelled → 'cancelled'`. Propagate `AbortSignal` into `LspClient.waitForDiagnostics`, guard shared LSP cold spawns via `raceCallerAbort`, and skip `this.broken.add(key)` on caller abort.
  3. **Fail-Closed DLP `tool:after` Honesty**: When `abortSignal` interrupts a `tool:after` hook, preserve `failedClosed: true` and `outputPathUpdate: null` (zero unredacted secret leakage) while replacing bare cancellation with static text stating the tool already finished executing, raw output was withheld, and side effects may already have taken effect (`metadata: { outcomeUnknown: true, cancelled: true }`, `stopTurn: true`).
  4. **All-Siblings Settlement, Remote Honesty, 0ms WAL, Compaction & Daemon-Safe `SIGHUP`**: `Runner.run` and `runToolDispatch` isolate sibling aborts/throws via `Promise.allSettled` and always commit completed siblings before abort propagates; `toolResultBatchTransform` failure commits bounded fallback receipts and attaches the POST-TOOL transcript instead of rolling back to `recoverableTranscriptBeforeToolTurn`. MCP binds per-request `AbortSignal` to HTTP POST and Streamable HTTP SSE `reader.cancel()` without closing the shared transport, distinguishing `code: 'mcp_cancelled_before_send' | 'mcp_cancelled_in_flight'` on `AbortError` and checking `isReadOnlyMcpCall` on `in_flight`. `AgentActorController.interrupt()` keeps `Promise<void>`, initializes `stopConfirmed: false`, and records post-abort partial `output`/`artifacts` via `recordInterruptedObservation`. `event-wrapper.ts` stops stamping `state: 'completed'` when aborted before `onToolResult`; `deriveInterruptedRunEvidence` unions cursor-paginated `execution-facts.ts` WAL rows (reconstructing targets from committed `tool_use`) to close the 500ms `uiHistory` crash window. Compaction spans full tool-result scopes (`getAtomicBlocks`), extracts `[Unknown]`/`KODAX_INTERRUPTED_TOOL_RESULT_MARKER` before `rejectPlaceholder`, skips `outcomeUnknown` in `microcompact`, and instructs summary prompts to retain unknown-outcome calls. POSIX `SIGHUP` gracefully shuts down foreground CLI/REPL/Host while explicitly excluding detached daemons (`process.env.KODAX_DAEMON_SERVE !== '1'`).

**Rejected alternatives**:

- **Adding `'unknown'` to `ClientViewItem['tool']['status']` (`packages/coding/src/client-contract.ts:1012`).** Breaks `docs/CLIENT_CONTRACT.md:510` and 6 downstream Host/REPL consumers plus existing SDK/Space clients. Projecting unanswered/unknown tools to `'error'` with honest `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` text avoids wire breakage while stopping false `'cancelled'` claims.
- **Adding a new `packages/llm/src/epistemic-outcome.ts` 5-state / 9-reason taxonomy or configurable cancel-grace options.** Violates `AGENTS.md` minimalism and YAGNI; three orthogonal metadata flags (`cancelled`, `outcomeUnknown`, `syntheticInterrupted`) plus `stopTurn?: true` and a fixed 2-tier grace derived mechanically from `FOREGROUND_CLOSE_DRAIN_MS` achieve clean decoupling with minimal surface area.
- **Setting `CHECKPOINT_SPACING_MS = 0` for synchronous `uiHistory` flushes or building an external Hermes-style process supervisor.** Full-session `uiHistory` rewrites degrade parallel turns to $O(N^2)$ I/O, and the Host daemon already owns process-tree/Job supervision. Reusing the existing synchronous `execution-facts.ts` append-only WAL closes the 500ms crash window with zero extra hot-path writes.
- **Passing raw unredacted output through on `tool:after` abort or changing `permission-gate.ts` CAP-010 tri-state returns.** Passing raw output breaches fail-closed DLP redaction invariants (`sk-secret-*` leakage); permission rejection occurs strictly pre-execution (truthfully not started) and CAP-010 locks its tri-state sentinel.
- **Calling `setSessionLineageActiveEntry(..., { summarizeCurrentBranch: true })` on linear 1A Script recovery or attaching unconditional `SIGHUP` to `host-serve.ts`.** Linear lineage extensions have empty `abandonedEntries` and throw `'Visual Script recovery requires its canonical branch witness.'`; unconditional `SIGHUP` causes detached `KODAX_DAEMON_SERVE=1` daemons to terminate on terminal hangup.

See [FEATURE_346](features/v0.8.0.md#feature_346-interrupted-tool-call-honesty--crash-safe-recovery-arxiv261246686) and in-flight design record [interrupted-tool-call-honesty-2027-01-01.md](designs/interrupted-tool-call-honesty-2027-01-01.md).
