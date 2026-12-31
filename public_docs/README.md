# KodaX Documentation

Documentation for KodaX users, product-client integrators and trusted Host developers.

This pre-release tree (`v0.8.0-beta.1` on `main`) runs Host protocol
v2 exclusively (`kodax/2`, revision `13`; v1 removed in `FEATURE_314`) across
five core workspace packages (`@kodax-ai/host` extracted in `FEATURE_322`,
Node `>= 22.4.0`), with shared local Host stdio bridging (`kodax host connect --stdio`,
`FEATURE_341`), cross-process multimodal `host_tool` image results (`FEATURE_342`),
language-neutral Host protocol contract & conformance fixtures (`FEATURE_343`),
notes-only memory (`FEATURE_309`), Session wake
(`FEATURE_323`), TUI v2 & REPL unification (`FEATURE_324`/`333`), two-state
`toolMode` (`script` default, `direct` opt-out; `--script` / `--no-script`,
`/script [on|off]`, collapsible `script_exec` cards, ADR-101), deferred tool
loading with `toolCallId` lease correlation (ADR-105), Auto reviewer target
facts (`reviewFacts` / `describeForReview`, ADR-103), tool-driven `endRun` /
`handoff` and `run.pause`/`run.resume` (ADR-098/102), `readOnlyRoots` /
`writableRoots` (ADR-099), extension `tool:after` / `path:read` hooks and
`provider.verify` (ADR-100), Cross-Scene Taste Elevation with the built-in
`visual-craft` skill (ADR-106), subagent identity / long-running `host_tool`
cancellation / Run budgets / `allowPrivateNetwork` (ADR-107), native multimodal
video input (ADR-108), guest-only Script cell deadlines with session-scoped
`maxBashTimeoutSeconds` (ADR-109), live MCP progress & resource URI templates
(ADR-110), first-class ACP server persistence & controls (ADR-111), in-place
`session.goal.update`, and npm 12 supply-chain security with OIDC Trusted
Publishing (`FEATURE_262`). It includes all `v0.7.97` stable fixes (`v0.7.97`
remains public npm `latest`).

In `v0.8.0-beta.1`, clients can attach temporary images to a single Run
(`kodax/2` revision 12) and limit provider requests per model turn with
`budget.maxProviderAttempts` (revision 13). Check the negotiated revision
before sending these fields. Track retries through `activity.providerRetry`.

`v0.8.0-alpha.6` improves Unix text replacement and REPL live updates.
The Task Panel folds finished items, and the context meter shows usage against
the auto-compaction threshold. Host protocol `kodax/2` remains at revision 11.

`v0.8.0-alpha.5` keeps Host protocol `kodax/2` at revision 11, refreshes the
model catalogs and presets (Claude 5.6 with `schema_enforcement_failed`
retry/strict fallback, GPT-6.3 Astra, Kimi K3.2 Flash, Qwen 4 & 43 presets,
cross-provider GLM-5.4, MiniMax `DeepSeek-Flash`, MiMo
`mimo-v2.6-pro-ultraspeed`, Ark Doubao Seed 2.1), cuts first-turn RepoIntel
scans, `session.list` lock-queue stalls and large-session I/O, and hardens
session read/sidecar cache isolation, legacy headerless settings reads,
`git rm --cached` porcelain handling, and Windows async `watchSessions`
transient error resilience.

`v0.8.0-alpha.4` advances Host protocol `kodax/2` to revision 11 (ADR-113:
`HostTool.serialScope` and `HostToolResult.haltSerialScope`, typed
`Promise<Leaf<T>>` signatures with `$defs`/`$ref`/`allOf` TypeScript aliases,
capability-gated Script prompts, fail-open leaf input path validation,
Session-scoped warm QuickJS Worker reuse, and bracketed cell journal appends),
eliminates Host v2 event-loop stalls and full session/run rescans, and hardens
the Windows effect Job PowerShell supervisor startup budget and release archive
step.

`v0.8.0-alpha.3` adds capability-gated Agent prompts and workspace probes and
per-Run `prompt.ephemeral` reference context (`FEATURE_345`, protocol revision
10), provider-level model tiers (`providerModelTiers`, custom-provider `fastModel`
/ `deepModel`) for `sideQuery` and child `model_hint` routing, and `abortSignal` on
extension `tool:before` / `tool:after` hooks.

`v0.7.97` stable (beyond rc.11) hardens the Windows shell (`powershell` and
`pwsh` commands run as a UTF-16LE Base64 `-EncodedCommand`; `cmd.exe` fails
closed on a heredoc, a multi-line inline script or a raw newline instead of
truncating it silently), breaks tool-call loops deterministically, bounds the
compaction tail to at most 25,000 tokens, aborts a runaway repetitive provider
stream (`RUNAWAY_STREAM`), adds `context.allowBackgroundShell`, stabilizes the
prompt cache (fixed per-Session tool list, cached-prefix compaction reuse,
`baseProvider`, and `cacheAffinityKey`), fixes CRLF normalized edits (Issue
444), unset-reasoning on always-thinking models (Issue 445), image `read` on
non-vision models, escaping Skill symlinks, MCP credential directory protection,
top-level KodaX state-directory matching, `kodax execpolicy check
--permission-mode`, Session-view retry/recovery notice ordering, and parallel
per-Session MCP startup rebuilds. `v0.7.97-rc.11` runs the Windows
native helpers in place from the install folder, so Host startup writes
nothing to `%LOCALAPPDATA%`, and a native helper failure names its cause
with a non-retryable code (Issues 476-479, ADR-104). `v0.7.97-rc.10` narrows
the Full Access ask to the deletion of an important folder (ADR-092), writes
`extensions/` and `integrations/` directly under Full Access (ADR-091), adds
`MiniMax-M4` to `minimax-coding`, stops telling an app that excludes
`spawn_agent` that delegation is unavailable (Issue 458), runs an approved
`undo` of a change outside the workspace (Issue 463) and reads the Auto
reviewer model from the Host config (Issue 469). `v0.7.97-rc.7` sorts text tool
writes to KodaX state into refused, user-approved and open tiers (ADR-091),
asks under Full Access only before deleting an important folder (ADR-092),
lets Edits and Plan permission decisions authorize the exact text write
they admit, and resolves `~` and temp aliases once for the permission check
and the file tools; A2A serving no longer holds Host startup, and its
failures are shown with the fix and retried (Issue 457, ADR-093); the
Windows sandbox launch probe starts in the shell's folder, so a per-user
install no longer reports setup required (Issue 456).
`v0.7.97-rc.6` counts the work
budget in model turns, prices images by the size sent and the model's
pixel cap, leaves the saved Session state out of a Run result, fails only
the request whose daemon frame exceeds 8 MiB (`response_too_large`), and
keeps a size and hash in place of an inline base64 image in Script call
records (Issues 451-454, ADR-088, ADR-089, ADR-090). `v0.7.97-rc.5` handles request
image limits and offers recovery for a rejected history (Issues 449-450:
images over 8000 px are scaled for the request, images a model never
accepted are retried smaller and then omitted on a 400, 413 or 422, and a
session that keeps failing the same way points to `/recover`); the CLI
bundle ceiling is a regression tripwire (ADR-086), and the licence is
KAI-FCL 1.1. `v0.7.97-rc.4` repairs Windows
sandbox setup consent (Issue 448: one UAC prompt per setup, a separate 10-minute
consent wait, stable failure codes and setup progress phases);
`v0.7.97-rc.3` discloses MCP
detail on demand (`mcp_search` rows carry an argument signature,
`mcp_describe` accepts up to 10 ids, a rejected call returns the input
schema, and a server line can carry a cached purpose), gates `mcp_call` by
the target tool's annotations (Plan and Edits run read-only non-destructive
tools; Edits asks before any other; `enabledTools`/`disabledTools` hide
tools), provisions the Windows sandbox helper without PowerShell (Issue 443),
dispatches one writer lane per independent fix (ADR-084), and samples GIF,
animated WebP and video frames as temporal evidence (FEATURE_320);
`v0.7.97-rc.2` lands RepoIntel
phase 0 (the default tool surface keeps to what git can answer: `repo_overview`,
`changed_scope` and `changed_diff` under `auto`; the semantic tools and the
background index need `repoIntelligenceMode` `full`/`light`; the index moves
under `<config home>/repo-intelligence/`), repairs the reasoning-replay
defects (Issues 441-442: reasoning from another model never becomes reply
text and Gemini/pi-messages replay foreign tool calls as real calls instead
of `<prior_tool_call>` text), and lists `glm-5.4` on `zhipu-coding`;
`v0.7.97-rc.1` refreshes the
model catalogs (Claude Fable 5.2, the GPT-6.x lineup with per-model effort
declarations, defaults on `claude-sonnet-5-5` and `gpt-6.2-sol`) and
repairs the late provider, Host and REPL issues (Issues 431-440): native
Claude models accept forced-tool requests, OpenAI strict tool schemas fall
back to non-strict, retry classification retries the real transient shapes,
extension internal tool calls stay out of the Session view, Windows
process trees read through the native sandbox helper so bash no longer
blocks the Host event loop, the memory review scan locks only a
stale-claimed session and its receipt is announced only after the job
completes, the Host and CLI stop blocking on repeated Git and PowerShell
probes, and the REPL neither jumps while a reply streams nor loses a
submitted input before the Host view shows it; `v0.7.97-beta.13` repairs the
Space integration and Session-read costs (Issues 424-430): a client exit
whose cleanup failed no longer blocks later starts once the old Host has
exited, a managed Run saves the user's exact words even with a prepared
prompt, `runs.start` warns about retired inputs, the daemon maps Runtime
failure codes onto protocol codes, integration health reads without the
preflight, the preflight reuses cached Session metadata, and display-history
checkpoints append a bounded delta during a Run;
`v0.7.97-beta.12` gives every root
Run the managed Worker and the same tool text as Space and the REPL
(FEATURE_311, SA mode retired), settles every Stop under
`actorSettlementConvergence:3`, reports a failure's real cause in
`failure.detail`, sends `X-Session-Id` with UUIDv7 session ids, and isolates
A2A Tasks from the Host owner's memory; `v0.7.97-beta.11` keeps Session
history readable during a busy Run (older cache pages, entry chunks and cursors
stay valid while a Run writes; a blocked read reports `writer_active`) and makes
Skills tool-neutral (`allowed-tools` no longer restricts tools, hooks or dynamic
context), retains a failed Run's error item in session views and names skipped
`ask_user_question` texts as `unanswered`; `v0.7.97-beta.10` adds merged-input
acknowledgement (`ClientViewItem.inputIds` names every input the Host merged
into one canonical user message, head first, so a client retires each merged
input's pending bubble) and stops a Host restart from restoring merged
non-head inputs as `queued`; `v0.7.97-beta.9` adds data root relocation (FEATURE_306: `resolveKodaXHome` and `copyKodaXDataRoot`), lets `inputs.withdraw` take back an undelivered `steer` input, refuses a client exit stop at once while a peer is attached (Issue 410) and ignores a relative `KODAX_HOME` with a warning; `v0.7.97-beta.8` repairs Windows daemon startup reliability (Issue 409): the fail-closed startup path verifies and supervises the kill-on-close Job with the bundled native helper instead of compiling C# in PowerShell, failed starts retain cleanup handles with serialized admissions, and `child_exit` is retryable; `v0.7.97-beta.7` repairs the
Space SDK image projection, attachment reads and extension approval
attribution from the Space integration report (Issue 408): user image
observation labels leave the view, history and search, Host attachment reads
cover PNG, JPEG, WebP and GIF with the actual mediaType, the read-only visual
tools resolve to the `read` capability, and extension approvals carry
structured per-extension attribution; `v0.7.97-beta.6` moves to one
Host per `KODAX_HOME`: the Host-location `profile` is removed from the SDK
entry points and the `kodax host` (then named `daemon`) and `a2a serve` commands (breaking), Space
and the CLI share one compatible Host across installations, the standalone
binary's Linux floor drops to glibc 2.17, and Session settings no longer
drift with shared user defaults; `v0.7.97-beta.5` integrates the
SDK foundation hardening (extension `tool:before` on every dispatch path and
failing closed, agent-home extension/integration write protection,
`web_fetch` metadata and private-redirect refusal), proxy and private CA
support, extension asks for one-call human approval, durable visual
observations and Managed Run Context reuse, with Windows sandbox, cold-start
and agent-home retention repairs; `v0.7.97-beta.4` repairs the
Space SDK instruction and history client contracts (AGENTS-only editor
loading beside a tagged instruction loader, history contract v2 with
revision-fenced Fork/Rewind/Retry turn targets, bidirectional paging and
cancellable reads, typed capability checks and optional launcher
requirements); `v0.7.97-beta.3` repairs
long-context recovery (bounded reads, adaptive compaction budgets and strict
complete-summary parsing), durable independent Actor settlement, the
first-Run work-mode lock and saved Session history (`productHistoryLocation`
and `productHistoryTurnResolution`), with verified interrupted-exit recovery
and DOCX/LibreOffice evidence; `v0.7.97-beta.2` hardens Script
execution reliability (collision-safe VM call paths with typed program data,
native tool-name wire fidelity, optional sourceContent and on-demand
outputSchema, missing-Node-global contextual guidance) with shared Host
recovery and Workflow finalization fixes; `v0.7.97-beta.1` completes the
Space-facing Host execution and Session seams (Main default Skills with
consumption-time execution bindings, Quick Ask Session promotion,
redirect-boundary recovery and atomic core-config publication);
`v0.7.97-alpha.12` converges public
product execution on the independent shared Host and lands the FEATURE_302
provider/OAuth credential parity stack with Claude 5.5 history support;
`v0.7.97-alpha.11` adds explicit Agent/Coding/Script work modes and refreshes Ark, MiMo and MiniMax catalogs; `v0.7.97-alpha.10` resumes checkpointed Runs after Host restart with fresh authority, extends live context-capacity recovery, adds Kimi K3.1 provider routes and answer-aware AskUser skip policies; `v0.7.97-alpha.9` isolated unreadable Session transcript bodies from Run listing/daemon inspection via canonical-metadata admission checks; `v0.7.97-alpha.8` shipped the
Artifact SDK inside the single main package (`/artifacts*` subpaths, Node
floor 20.16, no separate artifacts npm package); `v0.7.97-alpha.7` resolved
shared-Session Host ownership across daemon profiles with retryable
startup/connection timeouts, idle Host retirement and bounded Windows
attachment; npm publication is a separate maintainer
action. Historical release
notes do not override the current Client contract or establish that a package
has been published.

For TUI, desktop/IDE clients and shared-Session automation, start with
`@kodax-ai/kodax/client`. The Host owns execution, settings and persistence.
Independent library and trusted Host APIs remain separate integration layers.
SDK and CLI startup share `onStartupProgress`, including actual Host
`initializing/phase` observations; these do not establish readiness or add probes.
## Getting Started

Session work modes (Agent, default Coding and experimental Script), consistent
question outcomes, saved original tool reads, structured task reports and
estimated-token streaming progress shipped in `v0.7.97-alpha.11`; the unified
Host cutover and provider/OAuth credential parity shipped in
`v0.7.97-alpha.12`; the Space execution and session seams completed in
`v0.7.97-beta.1`; Script execution reliability hardening and shared Host
recovery fixes shipped in `v0.7.97-beta.2`; long-context recovery, durable
Actor settlement and saved-history location/turn resolution shipped in
`v0.7.97-beta.3`; the instruction and history contract v2 repairs shipped in
`v0.7.97-beta.4`; extension policy hardening and asks, proxy/private CA
support and durable visual observations shipped in `v0.7.97-beta.5`; one
Host per `KODAX_HOME` with the Host-location `profile` removed shipped in
`v0.7.97-beta.6`; the Space SDK image projection, attachment and
approval-attribution corrections shipped in `v0.7.97-beta.7`; the Windows daemon native Job startup repairs shipped in `v0.7.97-beta.8`; data root relocation and steer withdrawal shipped in `v0.7.97-beta.9`; merged-input acknowledgement shipped in `v0.7.97-beta.10`; readable history during a busy Run and tool-neutral Skills shipped in `v0.7.97-beta.11`; one prompt chain for every root Run and final Stop outcomes shipped in `v0.7.97-beta.12`; the Space integration repairs and Session-read cost fixes shipped in `v0.7.97-beta.13`; the model catalog refresh and late provider/Host repairs shipped in `v0.7.97-rc.1`; the RepoIntel phase 0 default surface, reasoning-replay repairs and the `glm-5.4` listing shipped in `v0.7.97-rc.2`; MCP on-demand disclosure and annotation-gated calls, the PowerShell-free Windows sandbox helper, per-fix writer lanes and temporal artifact evidence shipped in `v0.7.97-rc.3`; the Windows sandbox setup consent repair shipped in `v0.7.97-rc.4`; request image limits and session recovery for a rejected history shipped in `v0.7.97-rc.5`; the model-turn work budget, size-based image estimates, per-request oversized-frame errors and hashed Script call records shipped in `v0.7.97-rc.6`; KodaX state write tiers and the Full Access ask before commands nobody can undo shipped in `v0.7.97-rc.7`; the Full Access ask narrowed to important-folder deletions, direct Full Access `extensions/` and `integrations/` writes, the `MiniMax-M4` route and the Issue 458, 463 and 469 repairs shipped in `v0.7.97-rc.10`; in-place Windows Host helpers and classified native helper failures shipped in `v0.7.97-rc.11`. Read the
[SDK overview](sdk/overview.md), the [SDK migration guide](../docs/SDK_MIGRATION.md)
and [one Host per KODAX_HOME](../docs/SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed)
for compatibility and standalone-library boundaries. Historical first-read
latency remains tracked in Issue 371.

- [Overview](./getting-started/overview.md) — What KodaX is and how it compares
- [Installation](./getting-started/installation.md) — npm, single binary, build from source
- [Quickstart](./getting-started/quickstart.md) — Your first session

## Configuration

- [Providers & API Keys](./configuration/providers.md) — 16 built-in provider aliases
- [Custom Providers](./configuration/custom-providers.md) — OpenAI/Anthropic-compatible endpoints
- [Configuration Files](./configuration/config-files.md) — config.json, split files, env vars
- [Permission Modes](./configuration/permissions.md) — Plan / Edits / Auto[LLM] / Full Access + Exec Policy
- [Sandbox](./configuration/sandbox.md) — Optional OS-level containment (ASRT)
- [Memory](./configuration/memory.md) — Notes across sessions, background learning, `/memory`

## SDK

- [SDK overview](./sdk/overview.md) — install, package entries, v2 Host client versus in-process use, where data lives.
- [Host client](./sdk/host-client.md) — connect to a Host, follow Sessions, submit input, answer interactions.
- [Host platform](./sdk/host-platform.md) — roles, Session policy, leases, child Agents, A2A and ACP.
- [In-process](./sdk/in-process.md) — run KodaX inside your own Node process.
- [Optional modules](./sdk/optional-modules.md) — Artifact SDK, sandbox and media input.
- [Host protocol v2 reference](./sdk/host-protocol-reference.md) — every method, generated from the code.
- [SDK migration](../docs/SDK_MIGRATION.md) — old-to-new calls, lifecycle and migration acceptance (Chinese).
- [Client contract](../docs/CLIENT_CONTRACT.md) — complete Product method inventory, observation, history and error semantics.
- [Artifact SDK](../docs/ARTIFACT_SDK.md) — optional independent package, shared-Host/Node setup, nine operations, format support, evidence and visual-review limits.

## Deployment

- [Run a KodaX Host](./deployment/host.md) — host.json, tokens, lifecycle, health, containers and services, web UI safety (`v0.8.0-alpha.2`).
- [Remote access](./deployment/remote-access.md) — reach your own Host from a phone through a tunnel and device pairing (`v0.8.0-alpha.2`).

## Guides

*(More standalone guides coming soon: CLI reference, REPL commands, sessions, multi-agent, skills, extensions, MCP, A2A, repo intelligence, memory, workflows, compaction, doctor, tools reference. Current Skill SDK semantics are documented in the Embedder Guide.)*

## Reference

*(Coming soon: troubleshooting, FAQ, comparison, license.)*
